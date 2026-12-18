/**
 * Pure state-tracking and HTTP probe helpers for distributed simulation drivers:
 * - 3-state entity lifecycle tracking (`LifecycleTracker`) with HTTP/1.1 keep-alive retry reconciliation
 * - Bounded tail-window completeness tracking (`TailWindowTracker`) under ambiguous writes and resets
 * - Non-retry-safe HTTP probe headers (`noKeepAliveRetryHeaders`)
 *
 * Follows `docs/driver-oracles.md`: ambiguous network outcomes and unavailable change logs
 * transition to indeterminate states rather than emitting false-positive durability violations.
 */

/* -------------------------------------------------------------------------- */
/* 1. Three-State Entity Lifecycle Tracker                                    */
/* -------------------------------------------------------------------------- */

export type LifecycleState = "active" | "pendingDelete" | "deleted";

export type DeleteLogVerdict = "deleted" | "not_deleted" | "unknown";

export type Delete404Classification = "reconciled_deleted" | "ambiguous" | "possible_loss";

export interface LifecycleEntry<T extends { id?: number | string }> {
  readonly key: string;
  readonly value: T;
  readonly createFloor?: bigint;
  readonly deleteFloor?: bigint;
}

function buildEntry<T extends { id?: number | string }>(
  key: string,
  value: T,
  createFloor?: bigint,
  deleteFloor?: bigint
): LifecycleEntry<T> {
  return {
    key,
    value,
    ...(createFloor !== undefined ? { createFloor } : {}),
    ...(deleteFloor !== undefined ? { deleteFloor } : {}),
  };
}

/**
 * Tracks created entities across three mutually exclusive states:
 * - `active`: confirmed created and not known to have a delete in flight.
 * - `pendingDelete`: a delete attempt had an ambiguous outcome (timeout, reset, 502/504, or
 *   unreconciled `404` under keep-alive retry); skip durability loss checks until reconciled.
 * - `deleted`: confirmed deleted (directly or via committed change-log reconciliation).
 */
export class LifecycleTracker<
  T extends { id?: number | string } = { id?: number | string },
> {
  private readonly active = new Map<string, LifecycleEntry<T>>();
  private readonly pendingDelete = new Map<string, LifecycleEntry<T>>();
  private readonly deleted = new Map<string, LifecycleEntry<T>>();

  markCreated(key: string, value: T, createFloor?: bigint): void {
    this.pendingDelete.delete(key);
    this.deleted.delete(key);
    this.active.set(key, buildEntry(key, value, createFloor));
  }

  markDeleted(key: string, deleteFloor?: bigint): void {
    const existing =
      this.active.get(key) ?? this.pendingDelete.get(key) ?? this.deleted.get(key);
    if (!existing) {
      return;
    }
    this.active.delete(key);
    this.pendingDelete.delete(key);
    const nextDeleteFloor = deleteFloor ?? existing.deleteFloor;
    this.deleted.set(key, buildEntry(existing.key, existing.value, existing.createFloor, nextDeleteFloor));
  }

  /**
   * Moves an `active` entry to `pendingDelete` after an ambiguous delete response
   * (timeout, connection reset, 502/504) so durability checks do not false-positive
   * before reconciliation completes. Already-`deleted` entries are never regressed.
   */
  markDeleteAmbiguous(key: string): void {
    const existing = this.active.get(key);
    if (!existing) {
      return;
    }
    this.active.delete(key);
    this.pendingDelete.set(key, existing);
  }

  /**
   * Resolves a `pendingDelete` or `active` entry into `deleted`.
   * Returns `true` if a state transition occurred, or `false` if the key is unknown
   * or already `deleted`.
   */
  reconcileDeleted(key: string, deleteFloor?: bigint): boolean {
    const existing = this.pendingDelete.get(key) ?? this.active.get(key);
    if (!existing) {
      return false;
    }
    this.active.delete(key);
    this.pendingDelete.delete(key);
    this.deleted.set(key, buildEntry(existing.key, existing.value, existing.createFloor, deleteFloor));
    return true;
  }

  /**
   * Classifies a `404` returned by an idempotent `DELETE` request against a committed change log.
   *
   * Under `tcp_rst`, HTTP/1.1 clients (e.g. Bun `fetch()`) can silently retry `DELETE` on a reset
   * keep-alive socket after the server already committed (`204`), surfacing `404` to the caller:
   * - `logVerdict === "deleted"` -> moves entry to `deleted` and returns `"reconciled_deleted"`.
   * - `logVerdict === "unknown"` -> moves `active` entry to `pendingDelete` and returns `"ambiguous"`.
   * - `logVerdict === "not_deleted"` -> keeps tracked `active`/`pendingDelete` entry in place and
   *   returns `"possible_loss"`.
   */
  classifyDelete404(
    key: string,
    logVerdict: DeleteLogVerdict,
    deleteFloor?: bigint
  ): Delete404Classification {
    const existingDeleted = this.deleted.get(key);
    if (existingDeleted) {
      if (logVerdict === "deleted" && deleteFloor !== undefined) {
        this.deleted.set(
          key,
          buildEntry(
            existingDeleted.key,
            existingDeleted.value,
            existingDeleted.createFloor,
            deleteFloor
          )
        );
      }
      return "reconciled_deleted";
    }

    const existingActive = this.active.get(key);
    const existingPending = this.pendingDelete.get(key);
    if (!existingActive && !existingPending) {
      return logVerdict === "deleted" ? "reconciled_deleted" : "ambiguous";
    }

    if (logVerdict === "deleted") {
      this.reconcileDeleted(key, deleteFloor);
      return "reconciled_deleted";
    }
    if (logVerdict === "unknown") {
      if (existingActive) {
        this.markDeleteAmbiguous(key);
      }
      return "ambiguous";
    }
    return "possible_loss";
  }

  activeValues(): readonly LifecycleEntry<T>[] {
    return Array.from(this.active.values());
  }

  pendingDeletes(): readonly LifecycleEntry<T>[] {
    return Array.from(this.pendingDelete.values());
  }

  deletedValues(): readonly LifecycleEntry<T>[] {
    return Array.from(this.deleted.values());
  }

  stateOf(key: string): LifecycleState | undefined {
    if (this.active.has(key)) return "active";
    if (this.pendingDelete.has(key)) return "pendingDelete";
    if (this.deleted.has(key)) return "deleted";
    return undefined;
  }

  get(key: string): LifecycleEntry<T> | undefined {
    return this.active.get(key) ?? this.pendingDelete.get(key) ?? this.deleted.get(key);
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Bounded Tail-Window Audit Helper                                        */
/* -------------------------------------------------------------------------- */

/**
 * Tracks acknowledged message tags and upper-bound potential appends since the last
 * prefix/segment reset so bounded tail queries (e.g. `kind=last&count=N`) only assert
 * completeness when ambiguous writes could not have pushed acknowledged tags out of the window.
 */
export class TailWindowTracker {
  private readonly _ackedTags = new Set<string>();
  private _maxPotentialSinceReset = 0;

  get ackedTags(): ReadonlySet<string> {
    return this._ackedTags;
  }

  get maxPotentialSinceReset(): number {
    return this._maxPotentialSinceReset;
  }

  recordSendOk(tags: readonly string[]): void {
    for (const tag of tags) {
      this._ackedTags.add(tag);
    }
    this._maxPotentialSinceReset += tags.length;
  }

  recordSendAmbiguous(count: number): void {
    if (!Number.isFinite(count)) {
      if (count === Number.POSITIVE_INFINITY) {
        this._maxPotentialSinceReset = Number.POSITIVE_INFINITY;
      }
      return;
    }
    const n = Math.trunc(count);
    if (n > 0) {
      this._maxPotentialSinceReset += n;
    }
  }

  recordReset(): void {
    this._ackedTags.clear();
    this._maxPotentialSinceReset = 0;
  }

  canAssertCompleteInTail(windowSize: number): boolean {
    return this._ackedTags.size > 0 && this._maxPotentialSinceReset <= windowSize;
  }

  missingFromTail(seenTags: ReadonlySet<string>): string[] {
    const missing: string[] = [];
    for (const tag of this._ackedTags) {
      if (!seenTags.has(tag)) {
        missing.push(tag);
      }
    }
    return missing;
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Non-Retry-Safe HTTP Probe Headers                                       */
/* -------------------------------------------------------------------------- */

/**
 * Returns a shallow copy of `headers` with `"connection": "close"`, removing any existing
 * case-insensitive `connection` header to avoid conflicting duplicates while preserving
 * all other headers verbatim.
 *
 * Use on non-retry-safe HTTP probes (`DELETE`/`PUT`) to prevent HTTP/1.1 clients from
 * transparently retrying an already-committed request on a reset keep-alive socket.
 */
export function noKeepAliveRetryHeaders(
  headers?: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "connection") {
        continue;
      }
      out[key] = value;
    }
  }
  out.connection = "close";
  return out;
}
