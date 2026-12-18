/**
 * Reusable domain oracle libraries for Savescum drivers:
 * - Quiescent replica convergence (`checkConvergence`)
 * - Queue / stream / broker semantics (`QueueOracle`, `checkQueueHistory`)
 * - Distributed lock / lease & fencing-token safety (`LockOracle`, `checkLockHistory`)
 * - Post-recovery native storage integrity probes (`parseStorageIntegrity`, `checkStorageIntegrity`)
 * - Entity lifecycle, bounded tail-window, and HTTP keep-alive retry helpers (`LifecycleTracker`,
 *   `TailWindowTracker`, `noKeepAliveRetryHeaders`)
 *
 * Every oracle follows `docs/driver-oracles.md`: missing/unavailable telemetry postpones verdicts
 * (`inconclusive: true`) rather than emitting false positives.
 */

import type { AssertionDetail, AssertionOptions } from "./types.js";

export interface OracleSdkLike {
  always(
    id: string,
    ok: boolean,
    detail?: AssertionDetail,
    options?: AssertionOptions
  ): boolean;
}

export interface OracleViolation {
  id: string;
  signature: string;
  detail: string;
}

/* -------------------------------------------------------------------------- */
/* 1. Quiescent Convergence Oracle                                            */
/* -------------------------------------------------------------------------- */

export interface ReplicaProbe<T> {
  replica: string;
  probe: () => T | null | undefined | Promise<T | null | undefined>;
}

export interface ConvergenceOptions<T> {
  /** Minimum replicas that must respond before asserting convergence (default: 2). */
  minAvailable?: number;
  /** Maximum monotonic time to keep polling for convergence (default: 0 = single check). */
  timeoutMs?: number;
  /** Delay between polls when `timeoutMs > 0` (default: 100ms). */
  pollMs?: number;
  /** Canonicalizer for replica states (default: deterministic sorted JSON). */
  canonicalize?: (value: T) => string;
}

export interface ConvergenceResult {
  converged: boolean;
  inconclusive: boolean;
  respondedReplicas: string[];
  digests: Record<string, string>;
  detail: string;
}

export function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (typeof value === "bigint") {
    return JSON.stringify({ $bigint: value.toString() });
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    throw new TypeError("Cannot canonicalize circular structure");
  }
  if (value instanceof Date) {
    return JSON.stringify({ $date: value.toISOString() });
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item, seen)).join(",")}]`;
    }
    if (value instanceof Map) {
      const entries = Array.from(value.entries())
        .map(([k, v]) => [canonicalJson(k, seen), canonicalJson(v, seen)] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{"$map":[${entries.map(([k, v]) => `[${k},${v}]`).join(",")}]}`;
    }
    if (value instanceof Set) {
      const items = Array.from(value.values())
        .map((v) => canonicalJson(v, seen))
        .sort();
      return `{"$set":[${items.join(",")}]}`;
    }
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, seen)}`)
      .join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function monotonicNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Checks whether all responding replicas converge to the exact same canonical state digest.
 * If fewer than `minAvailable` replicas respond (e.g. mid-restart or unavailable), returns
 * `inconclusive: true` and does NOT emit a failing `sdk.always` assertion.
 */
export async function checkConvergence<T>(
  probes: readonly ReplicaProbe<T>[],
  options: ConvergenceOptions<T> = {},
  sdk?: OracleSdkLike,
  assertionId = "replicas_converged"
): Promise<ConvergenceResult> {
  const minAvailable = Math.max(2, Math.trunc(options.minAvailable ?? 2));
  const timeoutMs = Math.max(0, Math.trunc(options.timeoutMs ?? 0));
  const pollMs = Math.max(10, Math.trunc(options.pollMs ?? 100));
  const canonicalize = options.canonicalize ?? ((v: T) => canonicalJson(v));

  const deadline = monotonicNowMs() + timeoutMs;
  let lastResult: ConvergenceResult = {
    converged: false,
    inconclusive: true,
    respondedReplicas: [],
    digests: {},
    detail: "no replicas probed",
  };

  while (true) {
    const digests: Record<string, string> = {};
    const respondedReplicas: string[] = [];

    for (const entry of probes) {
      try {
        const val = await entry.probe();
        if (val !== null && val !== undefined) {
          // Canonicalize BEFORE recording the replica so throwing values never inflate respondedReplicas.
          const digest = canonicalize(val);
          digests[entry.replica] = digest;
          respondedReplicas.push(entry.replica);
        }
      } catch {
        // Unavailable or unreadable replica: postpone if fewer than minAvailable respond.
      }
    }

    if (respondedReplicas.length < minAvailable) {
      lastResult = {
        converged: false,
        inconclusive: true,
        respondedReplicas,
        digests,
        detail: `only ${respondedReplicas.length}/${minAvailable} replicas responded; postponing convergence verdict`,
      };
    } else {
      const uniqueDigests = new Set(Object.values(digests));
      if (uniqueDigests.size === 1) {
        const okResult: ConvergenceResult = {
          converged: true,
          inconclusive: false,
          respondedReplicas,
          digests,
          detail: `${respondedReplicas.length} replicas converged`,
        };
        sdk?.always(assertionId, true, okResult.detail);
        return okResult;
      }
      lastResult = {
        converged: false,
        inconclusive: false,
        respondedReplicas,
        digests,
        detail: `replica state divergence across ${respondedReplicas.join(",")}: ${uniqueDigests.size} distinct digests`,
      };
    }

    if (monotonicNowMs() >= deadline) {
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }

  if (!lastResult.inconclusive) {
    sdk?.always(assertionId, false, lastResult.detail, { signature: "replica_divergence" });
  }
  return lastResult;
}

/* -------------------------------------------------------------------------- */
/* 2. Queue / Stream / Broker Checker                                         */
/* -------------------------------------------------------------------------- */

export type ProduceOutcome = "acked" | "indeterminate" | "failed";
export type QueueDeliveryMode = "at_least_once" | "exactly_once";

export interface QueueProduceEvent {
  partition: string;
  id: string;
  seq: number;
  outcome: ProduceOutcome;
  /** Optional producer identifier for per-producer FIFO ordering checks. */
  producer?: string;
  /** Optional transaction ID for transactional brokers (Kafka EOS, etc.). */
  txId?: string;
  /** Logical/monotonic invoke and complete timestamps required for strict FIFO checks. */
  invokeAt?: number;
  completeAt?: number;
}

export interface QueueConsumeEvent {
  partition: string;
  id: string;
  offset?: number;
  consumerGroup?: string;
}

export interface QueueCheckOptions {
  deliveryMode?: QueueDeliveryMode;
  /** When true (e.g. after heal + full drain), assert all durable acked messages were observed. */
  checkCompleteness?: boolean;
  /** Map of txId -> "committed" | "aborted" for read-committed visibility checking. */
  transactions?: Readonly<Record<string, "committed" | "aborted">>;
  /** Check strict real-time FIFO order between non-overlapping acked produces with timestamps. */
  checkFifo?: boolean;
}

export interface QueueCheckReport {
  ok: boolean;
  violations: OracleViolation[];
  ackedCount: number;
  consumedCount: number;
}

export function checkQueueHistory(
  produces: readonly QueueProduceEvent[],
  consumes: readonly QueueConsumeEvent[],
  options: QueueCheckOptions = {},
  sdk?: OracleSdkLike
): QueueCheckReport {
  const deliveryMode = options.deliveryMode ?? "at_least_once";
  const checkCompleteness = options.checkCompleteness ?? false;
  const checkFifo = options.checkFifo ?? true;
  const transactions = options.transactions ?? {};
  const violations: OracleViolation[] = [];

  const durableAckedByKey = new Map<string, QueueProduceEvent>();
  const abortedOnlyKeys = new Set<string>();
  const nonAbortedKeys = new Set<string>();

  for (const p of produces) {
    const key = `${p.partition}\0${p.id}`;
    const txStatus = p.txId !== undefined ? transactions[p.txId] : undefined;
    if (txStatus === "aborted") {
      abortedOnlyKeys.add(key);
      continue;
    }
    // Non-aborted attempt (plain produce, committed tx, or unknown/pending tx).
    if (p.outcome !== "failed") {
      nonAbortedKeys.add(key);
    }
    // Require confirmed commit when a produce belongs to a transaction.
    const txDurable = p.txId === undefined || txStatus === "committed";
    if (p.outcome === "acked" && txDurable) {
      durableAckedByKey.set(key, p);
    }
  }
  // If an id was retried in a committed/non-aborted produce after an earlier abort, it is valid.
  for (const key of nonAbortedKeys) {
    abortedOnlyKeys.delete(key);
  }

  const seenPerGroup = new Map<string, Set<string>>();
  const lastOffsetByGroupPartition = new Map<string, number>();
  const consumedKeySet = new Set<string>();
  const firstConsumeIndexByKey = new Map<string, number>();

  for (let idx = 0; idx < consumes.length; idx++) {
    const c = consumes[idx]!;
    const key = `${c.partition}\0${c.id}`;
    const group = c.consumerGroup ?? "default";
    const gpKey = `${group}\0${c.partition}`;
    consumedKeySet.add(key);
    if (!firstConsumeIndexByKey.has(key)) {
      firstConsumeIndexByKey.set(key, idx);
    }

    // 1. Aborted transactional record must never be visible to read_committed consumers.
    if (abortedOnlyKeys.has(key)) {
      violations.push({
        id: "queue_no_aborted_visibility",
        signature: "aborted_record_visible",
        detail: `aborted message id=${c.id} in partition=${c.partition} was delivered to group=${group}`,
      });
    }

    // 2. Offset monotonicity only applies under exactly_once (at_least_once legitimately redelivers).
    if (deliveryMode === "exactly_once" && c.offset !== undefined) {
      const prev = lastOffsetByGroupPartition.get(gpKey);
      if (prev !== undefined && c.offset < prev) {
        violations.push({
          id: "queue_offset_monotonic",
          signature: "offset_regression",
          detail: `partition=${c.partition} group=${group} offset regressed from ${prev} to ${c.offset} on id=${c.id}`,
        });
      }
      lastOffsetByGroupPartition.set(gpKey, c.offset);
    }

    // 3. Duplicate delivery check under exactly_once mode.
    let groupSeen = seenPerGroup.get(gpKey);
    if (!groupSeen) {
      groupSeen = new Set<string>();
      seenPerGroup.set(gpKey, groupSeen);
    }
    if (deliveryMode === "exactly_once" && groupSeen.has(c.id)) {
      violations.push({
        id: "queue_no_duplicate_delivery",
        signature: "duplicate_delivery",
        detail: `message id=${c.id} in partition=${c.partition} delivered multiple times to group=${group}`,
      });
    }
    groupSeen.add(c.id);
  }

  // 4. Acked durability check on drained/healed histories.
  if (checkCompleteness) {
    for (const [key, p] of durableAckedByKey) {
      if (!consumedKeySet.has(key)) {
        violations.push({
          id: "queue_acked_durable",
          signature: "lost_acked_message",
          detail: `acknowledged message id=${p.id} in partition=${p.partition} missing after drain`,
        });
      }
    }
  }

  // 5. Per-partition FIFO check over strictly non-overlapping acked produces with explicit timestamps.
  if (checkFifo) {
    const producesByPart = new Map<string, QueueProduceEvent[]>();
    for (const p of durableAckedByKey.values()) {
      if (p.invokeAt === undefined || p.completeAt === undefined) continue;
      const arr = producesByPart.get(p.partition) ?? [];
      arr.push(p);
      producesByPart.set(p.partition, arr);
    }
    for (const [partition, partProduces] of producesByPart) {
      const observed = partProduces
        .map((p) => ({
          produce: p,
          pos: firstConsumeIndexByKey.get(`${partition}\0${p.id}`),
        }))
        .filter((x): x is { produce: QueueProduceEvent; pos: number } => x.pos !== undefined);

      for (let i = 0; i < observed.length; i++) {
        for (let j = i + 1; j < observed.length; j++) {
          const a = observed[i]!;
          const b = observed[j]!;
          if (
            a.produce.producer !== undefined &&
            b.produce.producer !== undefined &&
            a.produce.producer !== b.produce.producer
          ) {
            continue;
          }
          if (a.produce.completeAt! < b.produce.invokeAt! && a.pos > b.pos) {
            violations.push({
              id: "queue_fifo_order",
              signature: "fifo_inversion",
              detail: `partition=${partition}: earlier acked msg id=${a.produce.id} consumed after later msg id=${b.produce.id}`,
            });
            break;
          }
          if (b.produce.completeAt! < a.produce.invokeAt! && b.pos > a.pos) {
            violations.push({
              id: "queue_fifo_order",
              signature: "fifo_inversion",
              detail: `partition=${partition}: earlier acked msg id=${b.produce.id} consumed after later msg id=${a.produce.id}`,
            });
            break;
          }
        }
      }
    }
  }

  if (sdk) {
    if (violations.length === 0) {
      sdk.always(
        "queue_semantics",
        true,
        `checked ${durableAckedByKey.size} acked / ${consumes.length} consumed`
      );
    } else {
      for (const v of violations) {
        sdk.always(v.id, false, v.detail, { signature: v.signature });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    ackedCount: durableAckedByKey.size,
    consumedCount: consumes.length,
  };
}

export class QueueOracle {
  private readonly produces: QueueProduceEvent[] = [];
  private readonly consumes: QueueConsumeEvent[] = [];
  private readonly transactions: Record<string, "committed" | "aborted"> = {};
  private nextSeq = 1;

  recordProduce(event: Omit<QueueProduceEvent, "seq"> & { seq?: number }): void {
    this.produces.push({ ...event, seq: event.seq ?? this.nextSeq++ });
  }

  recordConsume(event: QueueConsumeEvent): void {
    this.consumes.push(event);
  }

  recordTransaction(txId: string, status: "committed" | "aborted"): void {
    this.transactions[txId] = status;
  }

  check(
    options: Omit<QueueCheckOptions, "transactions"> = {},
    sdk?: OracleSdkLike
  ): QueueCheckReport {
    return checkQueueHistory(
      this.produces,
      this.consumes,
      { ...options, transactions: this.transactions },
      sdk
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Distributed Lock / Lease & Fencing-Token Checker                        */
/* -------------------------------------------------------------------------- */

export interface LockHoldEvent {
  resource: string;
  holder: string;
  /** Synchronized/server-side timestamp when acquisition request started. */
  acquireStartMs: number;
  /** Synchronized/server-side timestamp when acquisition succeeded. */
  acquireEndMs: number;
  /** Synchronized/server-side timestamp when lease was released or expired. */
  releaseMs: number;
  /** Optional monotonic fencing token issued with this lease. */
  fencingToken?: number;
}

export interface FencedWriteEvent {
  resource: string;
  holder: string;
  fencingToken: number;
  accepted: boolean;
  /** Optional invoke/complete timestamps; when provided, only strictly non-overlapping writes are compared. */
  invokeMs?: number;
  completeMs?: number;
}

export interface LockCheckOptions {
  /** Tolerance for clock uncertainty between holders when checking overlap (default: 0ms). */
  clockSkewBoundMs?: number;
  /**
   * Check real-time mutual exclusion overlap across holds (default: true).
   * Requires synchronized/server-side hold timestamps; set `false` when only testing fencing
   * tokens with client-side timestamps under process pauses.
   */
  checkMutualExclusion?: boolean;
}

export interface LockCheckReport {
  ok: boolean;
  violations: OracleViolation[];
  holdsChecked: number;
  fencedWritesChecked: number;
}

export function checkLockHistory(
  holds: readonly LockHoldEvent[],
  fencedWrites: readonly FencedWriteEvent[] = [],
  options: LockCheckOptions = {},
  sdk?: OracleSdkLike
): LockCheckReport {
  const skew = Math.max(0, options.clockSkewBoundMs ?? 0);
  const checkMutualExclusion = options.checkMutualExclusion ?? true;
  const violations: OracleViolation[] = [];

  const byResource = new Map<string, LockHoldEvent[]>();
  for (const h of holds) {
    const arr = byResource.get(h.resource) ?? [];
    arr.push(h);
    byResource.set(h.resource, arr);
  }

  for (const [resource, list] of byResource) {
    // Allow same-holder lease renewal with the same fencing token; only flag distinct holders sharing a token.
    const seenTokens = new Map<number, string>();
    for (const h of list) {
      if (h.fencingToken !== undefined) {
        const prevHolder = seenTokens.get(h.fencingToken);
        if (prevHolder !== undefined && prevHolder !== h.holder) {
          violations.push({
            id: "lock_fencing_monotonic",
            signature: "duplicate_fencing_token",
            detail: `resource=${resource}: fencing token ${h.fencingToken} issued to both ${prevHolder} and ${h.holder}`,
          });
        } else if (prevHolder === undefined) {
          seenTokens.set(h.fencingToken, h.holder);
        }
      }
    }

    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!;
        const b = list[j]!;
        if (checkMutualExclusion && a.holder !== b.holder) {
          const overlapStart = Math.max(a.acquireEndMs, b.acquireEndMs);
          const overlapEnd = Math.min(a.releaseMs, b.releaseMs);
          if (overlapStart + skew < overlapEnd) {
            violations.push({
              id: "lock_mutual_exclusion",
              signature: "dual_lock_holders",
              detail: `resource=${resource}: ${a.holder} [${a.acquireEndMs},${a.releaseMs}] and ${b.holder} [${b.acquireEndMs},${b.releaseMs}] overlapped by ${overlapEnd - overlapStart}ms`,
            });
          }
        }
        if (a.fencingToken !== undefined && b.fencingToken !== undefined) {
          // Same-holder renewal retaining the same fencing token is valid.
          const sameRenewal = a.holder === b.holder && a.fencingToken === b.fencingToken;
          if (!sameRenewal) {
            if (a.acquireEndMs + skew < b.acquireStartMs && b.fencingToken <= a.fencingToken) {
              violations.push({
                id: "lock_fencing_monotonic",
                signature: "fencing_token_regression",
                detail: `resource=${resource}: later holder ${b.holder} received token ${b.fencingToken} <= earlier ${a.holder} token ${a.fencingToken}`,
              });
            } else if (
              b.acquireEndMs + skew < a.acquireStartMs &&
              a.fencingToken <= b.fencingToken
            ) {
              violations.push({
                id: "lock_fencing_monotonic",
                signature: "fencing_token_regression",
                detail: `resource=${resource}: later holder ${a.holder} received token ${a.fencingToken} <= earlier ${b.holder} token ${b.fencingToken}`,
              });
            }
          }
        }
      }
    }
  }

  // Fenced write check: if an accepted write with higher token strictly completed before a lower-token
  // write was invoked (or in server-order when timestamps are omitted), the stale write must be rejected.
  const writesByResource = new Map<string, FencedWriteEvent[]>();
  for (const w of fencedWrites) {
    const arr = writesByResource.get(w.resource) ?? [];
    arr.push(w);
    writesByResource.set(w.resource, arr);
  }
  for (const [resource, writes] of writesByResource) {
    const hasTimestamps = writes.every(
      (w) => w.invokeMs !== undefined && w.completeMs !== undefined
    );
    if (hasTimestamps) {
      for (const w of writes) {
        if (!w.accepted) continue;
        let maxPreceding: number | undefined;
        for (const prev of writes) {
          if (prev.accepted && prev.completeMs! + skew < w.invokeMs!) {
            maxPreceding =
              maxPreceding === undefined
                ? prev.fencingToken
                : Math.max(maxPreceding, prev.fencingToken);
          }
        }
        if (maxPreceding !== undefined && w.fencingToken < maxPreceding) {
          violations.push({
            id: "lock_fencing_rejected",
            signature: "stale_fencing_write_accepted",
            detail: `resource=${resource}: stale holder ${w.holder} write with token=${w.fencingToken} accepted after completed higher token=${maxPreceding}`,
          });
        }
      }
    } else {
      let maxAccepted: number | undefined;
      for (const w of writes) {
        if (!w.accepted) continue;
        if (maxAccepted !== undefined && w.fencingToken < maxAccepted) {
          violations.push({
            id: "lock_fencing_rejected",
            signature: "stale_fencing_write_accepted",
            detail: `resource=${resource}: stale holder ${w.holder} write with token=${w.fencingToken} accepted after higher token=${maxAccepted}`,
          });
        } else {
          maxAccepted =
            maxAccepted === undefined ? w.fencingToken : Math.max(maxAccepted, w.fencingToken);
        }
      }
    }
  }

  if (sdk) {
    if (violations.length === 0) {
      sdk.always(
        "lock_safety",
        true,
        `checked ${holds.length} holds / ${fencedWrites.length} fenced writes`
      );
    } else {
      for (const v of violations) {
        sdk.always(v.id, false, v.detail, { signature: v.signature });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    holdsChecked: holds.length,
    fencedWritesChecked: fencedWrites.length,
  };
}

export class LockOracle {
  private readonly holds: LockHoldEvent[] = [];
  private readonly fencedWrites: FencedWriteEvent[] = [];

  recordHold(event: LockHoldEvent): void {
    this.holds.push(event);
  }

  recordFencedWrite(event: FencedWriteEvent): void {
    this.fencedWrites.push(event);
  }

  check(options: LockCheckOptions = {}, sdk?: OracleSdkLike): LockCheckReport {
    return checkLockHistory(this.holds, this.fencedWrites, options, sdk);
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Post-Recovery Native Storage Integrity Helper                           */
/* -------------------------------------------------------------------------- */

export type StorageIntegrityEngine = "sqlite" | "mysql" | "postgres_amcheck" | "bbolt";

export interface StorageIntegrityResult {
  ok: boolean;
  inconclusive: boolean;
  signature: string;
  detail: string;
}

/**
 * Parses output from native storage integrity checkers (`PRAGMA integrity_check`, `CHECK TABLE`,
 * `pg_amcheck`, `bbolt check`) into a structured verdict.
 *
 * Follows `docs/driver-oracles.md`: only confirmed tool-specific corruption markers/exit codes
 * report `ok: false, inconclusive: false`; unknown connectivity/startup/tooling failures default
 * to `inconclusive: true` to prevent false positives.
 */
export function parseStorageIntegrity(
  engine: StorageIntegrityEngine,
  rawOutput: string | null | undefined,
  exitCode = 0
): StorageIntegrityResult {
  if (rawOutput === null || rawOutput === undefined) {
    return {
      ok: false,
      inconclusive: true,
      signature: "integrity_probe_unavailable",
      detail: `${engine} integrity probe returned no output`,
    };
  }
  const trimmed = rawOutput.trim();
  const lower = trimmed.toLowerCase();

  switch (engine) {
    case "sqlite": {
      const lines = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      if (exitCode === 0 && lines.length === 1 && lines[0]!.toLowerCase() === "ok") {
        return {
          ok: true,
          inconclusive: false,
          signature: "ok",
          detail: "sqlite integrity_check ok",
        };
      }
      const explicitCorrupt =
        lower.includes("database disk image is malformed") ||
        lower.includes("in database ") ||
        lower.includes("corrupt");
      if (exitCode === 0 || explicitCorrupt) {
        return {
          ok: false,
          inconclusive: false,
          signature: "sqlite_integrity_corruption",
          detail: `PRAGMA integrity_check failed (exit=${exitCode}): ${trimmed.slice(0, 240)}`,
        };
      }
      return {
        ok: false,
        inconclusive: true,
        signature: "integrity_probe_inconclusive",
        detail: `sqlite integrity probe exited ${exitCode}: ${trimmed.slice(0, 160)}`,
      };
    }
    case "mysql": {
      if (exitCode !== 0) {
        if (lower.includes("is marked as crashed") || lower.includes("corrupt")) {
          return {
            ok: false,
            inconclusive: false,
            signature: "mysql_check_table_corruption",
            detail: `CHECK TABLE reported corruption (exit=${exitCode}): ${trimmed.slice(0, 240)}`,
          };
        }
        return {
          ok: false,
          inconclusive: true,
          signature: "integrity_probe_inconclusive",
          detail: `mysql CHECK TABLE exited ${exitCode}: ${trimmed.slice(0, 160)}`,
        };
      }
      // Parse tab-separated `Table\tOp\tMsg_type\tMsg_text` rows so table names like `error_log`
      // or benign `note` rows never false-positive.
      const rows = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      let sawOkStatus = false;
      for (const row of rows) {
        const cols = row.split("\t");
        if (cols.length >= 4) {
          const msgType = cols[2]!.trim().toLowerCase();
          const msgText = cols.slice(3).join("\t").trim().toLowerCase();
          if (msgType === "note") continue;
          if (msgType === "status" && msgText === "ok") {
            sawOkStatus = true;
            continue;
          }
          if (msgType === "error" || msgText.includes("corrupt") || msgText.includes("crashed")) {
            return {
              ok: false,
              inconclusive: false,
              signature: "mysql_check_table_corruption",
              detail: `CHECK TABLE failed: ${row.slice(0, 240)}`,
            };
          }
        }
      }
      if (sawOkStatus) {
        return { ok: true, inconclusive: false, signature: "ok", detail: "mysql CHECK TABLE ok" };
      }
      return {
        ok: false,
        inconclusive: true,
        signature: "integrity_probe_inconclusive",
        detail: `mysql CHECK TABLE output unrecognized: ${trimmed.slice(0, 160)}`,
      };
    }
    case "postgres_amcheck": {
      if (exitCode === 0 && trimmed.length === 0) {
        return { ok: true, inconclusive: false, signature: "ok", detail: "pg_amcheck clean" };
      }
      // Per PostgreSQL pg_amcheck docs: exit code 2 specifically signals detected corruption.
      const explicitCorrupt =
        exitCode === 2 ||
        /corrupt|heap tuple|index .* inconsistent|block \d+.*invalid/i.test(trimmed);
      if (explicitCorrupt) {
        return {
          ok: false,
          inconclusive: false,
          signature: "postgres_amcheck_corruption",
          detail: `pg_amcheck reported corruption (exit=${exitCode}): ${trimmed.slice(0, 240)}`,
        };
      }
      return {
        ok: false,
        inconclusive: true,
        signature: "integrity_probe_inconclusive",
        detail: `pg_amcheck did not complete cleanly (exit=${exitCode}): ${trimmed.slice(0, 160)}`,
      };
    }
    case "bbolt": {
      const hasNonZeroErrors = /\b[1-9]\d*\s+errors?\b/i.test(trimmed) || lower.includes("corrupt");
      if (hasNonZeroErrors) {
        return {
          ok: false,
          inconclusive: false,
          signature: "bbolt_integrity_corruption",
          detail: `bbolt check reported corruption (exit=${exitCode}): ${trimmed.slice(0, 240)}`,
        };
      }
      if (
        exitCode === 0 &&
        (lower === "ok" || /\b0\s+errors?\b/i.test(trimmed) || trimmed.length === 0)
      ) {
        return { ok: true, inconclusive: false, signature: "ok", detail: "bbolt check ok" };
      }
      return {
        ok: false,
        inconclusive: true,
        signature: "integrity_probe_inconclusive",
        detail: `bbolt check inconclusive (exit=${exitCode}): ${trimmed.slice(0, 160)}`,
      };
    }
  }
}

export function checkStorageIntegrity(
  engine: StorageIntegrityEngine,
  rawOutput: string | null | undefined,
  exitCode = 0,
  sdk?: OracleSdkLike,
  assertionId = "storage_integrity"
): StorageIntegrityResult {
  const result = parseStorageIntegrity(engine, rawOutput, exitCode);
  if (!result.inconclusive) {
    sdk?.always(assertionId, result.ok, result.detail, {
      signature: result.ok ? undefined : result.signature,
    });
  }
  return result;
}

export * from "./lifecycle.js";
