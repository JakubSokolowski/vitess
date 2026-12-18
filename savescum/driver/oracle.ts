// Pure deterministic oracle state machine for Vitess VReplication (Reshard),
// TwoPC distributed transactions, and live replica removal/rejoin testing.
// Zero network, DB, or SDK dependencies so it can be unit-tested directly with `bun test`.

export interface AccountRow {
  accountId: number;
  balance: number;
  version: number;
}

export interface LedgerEntryRow {
  accountId: number;
  txId: string;
  delta: number;
}

export interface KvRow {
  k: number;
  v: number;
  rev: number;
}

export interface TransferRecord {
  txId: string;
  fromId: number;
  toId: number;
  amount: number;
}

export interface KvWriteRecord {
  k: number;
  rev: number;
  v: number;
}

export interface ShardSnapshot {
  shard: string;
  accounts: AccountRow[];
  entries: LedgerEntryRow[];
  kvRows: KvRow[];
  pendingDtStates: number;
}

export interface VdiffSummaryJson {
  State?: string;
  HasMismatch?: boolean;
  TableSummary?: Record<
    string,
    {
      TableName?: string;
      State?: string;
      RowsCompared?: number;
      MatchingRows?: number;
      MismatchedRows?: number;
      ExtraRowsSource?: number;
      ExtraRowsTarget?: number;
      HasMismatch?: boolean;
    }
  >;
  Errors?: Record<string, string>;
}

export type Verdict =
  | { status: "pass"; details?: Record<string, unknown> }
  | { status: "postponed"; reason: string; details?: Record<string, unknown> }
  | { status: "fail"; id: string; reason: string; details: Record<string, unknown> };

export class VitessOracle {
  readonly numAccounts: number;
  readonly initialBalance: number;
  readonly totalBalance: number;
  readonly numKvKeys: number;

  // KV tracking
  readonly confirmedKv = new Map<number, KvWriteRecord>();
  readonly inFlightKv = new Map<number, Map<number, KvWriteRecord>>();
  readonly indeterminateKv = new Map<number, Map<number, KvWriteRecord>>();
  readonly knownKvValues = new Map<number, Map<number, number>>();

  // Ledger transfer tracking
  readonly confirmedTransfers = new Map<string, TransferRecord>();
  readonly inFlightTransfers = new Map<string, TransferRecord>();
  readonly indeterminateTransfers = new Map<string, TransferRecord>();

  // Shard ownership stability tracking (account_id / kv key -> "-80" | "80-")
  readonly observedAccountShard = new Map<number, string>();
  readonly observedKvShard = new Map<number, string>();

  // Replica membership churn tracking
  readonly removedTablets = new Set<string>();
  readonly rejoinedTablets = new Set<string>();

  constructor(numAccounts = 16, initialBalance = 1000, numKvKeys = 12) {
    this.numAccounts = numAccounts;
    this.initialBalance = initialBalance;
    this.totalBalance = numAccounts * initialBalance;
    this.numKvKeys = numKvKeys;
    for (let k = 1; k <= numKvKeys; k++) {
      this.confirmedKv.set(k, { k, rev: 0, v: k * 10 });
      const known = new Map<number, number>();
      known.set(0, k * 10);
      this.knownKvValues.set(k, known);
    }
  }

  recordKvAttempt(k: number, rev: number, v: number): void {
    let inflight = this.inFlightKv.get(k);
    if (!inflight) {
      inflight = new Map();
      this.inFlightKv.set(k, inflight);
    }
    inflight.set(rev, { k, rev, v });
    let known = this.knownKvValues.get(k);
    if (!known) {
      known = new Map();
      this.knownKvValues.set(k, known);
    }
    known.set(rev, v);
  }

  confirmKv(k: number, rev: number, v: number): void {
    this.inFlightKv.get(k)?.delete(rev);
    this.indeterminateKv.get(k)?.delete(rev);
    const prev = this.confirmedKv.get(k);
    if (!prev || rev >= prev.rev) {
      this.confirmedKv.set(k, { k, rev, v });
    }
  }

  abortKv(k: number, rev: number): void {
    this.inFlightKv.get(k)?.delete(rev);
  }

  markKvIndeterminate(k: number, rev: number, v: number): void {
    this.inFlightKv.get(k)?.delete(rev);
    let ind = this.indeterminateKv.get(k);
    if (!ind) {
      ind = new Map();
      this.indeterminateKv.set(k, ind);
    }
    ind.set(rev, { k, rev, v });
  }

  recordTransferAttempt(tx: TransferRecord): void {
    this.inFlightTransfers.set(tx.txId, tx);
  }

  confirmTransfer(tx: TransferRecord): void {
    this.inFlightTransfers.delete(tx.txId);
    this.indeterminateTransfers.delete(tx.txId);
    this.confirmedTransfers.set(tx.txId, tx);
  }

  abortTransfer(txId: string): void {
    this.inFlightTransfers.delete(txId);
  }

  markTransferIndeterminate(tx: TransferRecord): void {
    this.inFlightTransfers.delete(tx.txId);
    this.indeterminateTransfers.set(tx.txId, tx);
  }

  recordReplicaRemoved(alias: string): void {
    this.removedTablets.add(alias);
  }

  recordReplicaRejoined(alias: string): void {
    if (this.removedTablets.has(alias)) {
      this.rejoinedTablets.add(alias);
    }
  }

  /**
   * Audits a single-shard REPEATABLE READ snapshot on a reachable serving primary.
   * Checks:
   * 1. No negative account balances.
   * 2. Per-account balance == INITIAL_BALANCE + SUM(ledger_entries.delta).
   * 3. No lost confirmed ledger entries for accounts present on this shard.
   * 4. Monotonic KV revisions, no lost confirmed KV writes, no corrupted values.
   */
  auditShardSnapshot(snapshot: ShardSnapshot | null): Verdict[] {
    if (snapshot === null) {
      return [{ status: "postponed", reason: "shard snapshot unreachable" }];
    }

    const verdicts: Verdict[] = [];
    const { shard, accounts, entries, kvRows } = snapshot;

    // 1 & 2. Account non-negativity + per-account ledger sum integrity
    const deltaByAccount = new Map<number, number>();
    const entryKeys = new Set<string>();
    for (const e of entries) {
      deltaByAccount.set(e.accountId, (deltaByAccount.get(e.accountId) ?? 0) + e.delta);
      entryKeys.add(`${e.accountId}:${e.txId}:${e.delta}`);
    }

    const presentAccounts = new Set<number>();
    for (const acc of accounts) {
      presentAccounts.add(acc.accountId);
      if (acc.balance < 0) {
        verdicts.push({
          status: "fail",
          id: "vitess_non_negative_balance",
          reason: `negative balance on ${shard} account ${acc.accountId}: ${acc.balance}`,
          details: { shard, accountId: acc.accountId, balance: acc.balance },
        });
      }
      const expectedBalance = this.initialBalance + (deltaByAccount.get(acc.accountId) ?? 0);
      if (acc.balance !== expectedBalance) {
        verdicts.push({
          status: "fail",
          id: "vitess_account_ledger_integrity",
          reason: `account ${acc.accountId} on ${shard} balance=${acc.balance} != expected ${expectedBalance}`,
          details: {
            shard,
            accountId: acc.accountId,
            observedBalance: acc.balance,
            expectedBalance,
            deltaSum: deltaByAccount.get(acc.accountId) ?? 0,
          },
        });
      }
    }

    // 3. No lost confirmed ledger transfers for accounts hosted on this shard
    for (const tx of this.confirmedTransfers.values()) {
      if (presentAccounts.has(tx.fromId)) {
        const key = `${tx.fromId}:${tx.txId}:${-tx.amount}`;
        if (!entryKeys.has(key)) {
          verdicts.push({
            status: "fail",
            id: "vitess_no_lost_confirmed_transfer",
            reason: `lost confirmed debit ${tx.txId} for account ${tx.fromId} on ${shard}`,
            details: { shard, tx, leg: "debit" },
          });
        }
      }
      if (presentAccounts.has(tx.toId)) {
        const key = `${tx.toId}:${tx.txId}:${tx.amount}`;
        if (!entryKeys.has(key)) {
          verdicts.push({
            status: "fail",
            id: "vitess_no_lost_confirmed_transfer",
            reason: `lost confirmed credit ${tx.txId} for account ${tx.toId} on ${shard}`,
            details: { shard, tx, leg: "credit" },
          });
        }
      }
    }

    // 4. KV monotonic revision, value integrity, and indeterminate resolution
    for (const row of kvRows) {
      const confirmed = this.confirmedKv.get(row.k);
      if (confirmed && row.rev < confirmed.rev) {
        verdicts.push({
          status: "fail",
          id: "vitess_kv_monotonic_revision",
          reason: `kv key ${row.k} on ${shard} regressed from rev ${confirmed.rev} to ${row.rev}`,
          details: { shard, k: row.k, confirmedRev: confirmed.rev, observedRev: row.rev },
        });
      }
      const known = this.knownKvValues.get(row.k);
      if (known && (!known.has(row.rev) || known.get(row.rev) !== row.v)) {
        verdicts.push({
          status: "fail",
          id: "vitess_kv_value_integrity",
          reason: `kv key ${row.k} on ${shard} has unknown/corrupted (rev=${row.rev}, v=${row.v})`,
          details: {
            shard,
            k: row.k,
            observedRev: row.rev,
            observedV: row.v,
            expectedV: known.get(row.rev) ?? null,
          },
        });
      } else if (confirmed && row.rev > confirmed.rev) {
        // An indeterminate or concurrent write became durable on primary: advance watermark
        this.confirmedKv.set(row.k, { k: row.k, rev: row.rev, v: row.v });
        const ind = this.indeterminateKv.get(row.k);
        if (ind) {
          for (const rev of [...ind.keys()]) {
            if (rev <= row.rev) ind.delete(rev);
          }
        }
      }
    }

    if (verdicts.length === 0) {
      verdicts.push({
        status: "pass",
        details: { shard, accounts: accounts.length, entries: entries.length, kvRows: kvRows.length },
      });
    }
    return verdicts;
  }

  /**
   * Audits that sharded data across `-80` and `80-` is strictly partitioned:
   * - zero duplicate keys across shards
   * - union covers every seeded account and KV key
   * - both shards hold at least one row
   * - shard assignment for any key never flips across audits
   */
  auditShardDistribution(
    neg80: ShardSnapshot | null,
    pos80: ShardSnapshot | null
  ): Verdict {
    if (neg80 === null || pos80 === null) {
      return {
        status: "postponed",
        reason: "one or both target shards unreachable for distribution audit",
      };
    }

    const accNeg = new Set(neg80.accounts.map((a) => a.accountId));
    const accPos = new Set(pos80.accounts.map((a) => a.accountId));

    const dupAccounts: number[] = [];
    for (const id of accNeg) {
      if (accPos.has(id)) dupAccounts.push(id);
    }
    if (dupAccounts.length > 0) {
      return {
        status: "fail",
        id: "vitess_shard_disjoint_accounts",
        reason: `duplicate account_id(s) present on both -80 and 80-: ${dupAccounts.join(",")}`,
        details: { dupAccounts },
      };
    }

    const missingAccounts: number[] = [];
    for (let id = 1; id <= this.numAccounts; id++) {
      if (!accNeg.has(id) && !accPos.has(id)) missingAccounts.push(id);
    }
    if (missingAccounts.length > 0) {
      return {
        status: "fail",
        id: "vitess_shard_complete_accounts",
        reason: `missing account_id(s) across -80 and 80-: ${missingAccounts.join(",")}`,
        details: { missingAccounts, neg80Count: accNeg.size, pos80Count: accPos.size },
      };
    }

    if (accNeg.size === 0 || accPos.size === 0) {
      return {
        status: "fail",
        id: "vitess_shard_non_empty",
        reason: `expected both -80 and 80- to hold accounts, got -80=${accNeg.size}, 80-=${accPos.size}`,
        details: { neg80Count: accNeg.size, pos80Count: accPos.size },
      };
    }

    // Check shard assignment stability for accounts
    for (const id of accNeg) {
      const prev = this.observedAccountShard.get(id);
      if (prev && prev !== "-80") {
        return {
          status: "fail",
          id: "vitess_shard_assignment_stable",
          reason: `account ${id} moved from ${prev} to -80`,
          details: { accountId: id, previousShard: prev, currentShard: "-80" },
        };
      }
      this.observedAccountShard.set(id, "-80");
    }
    for (const id of accPos) {
      const prev = this.observedAccountShard.get(id);
      if (prev && prev !== "80-") {
        return {
          status: "fail",
          id: "vitess_shard_assignment_stable",
          reason: `account ${id} moved from ${prev} to 80-`,
          details: { accountId: id, previousShard: prev, currentShard: "80-" },
        };
      }
      this.observedAccountShard.set(id, "80-");
    }

    // Check KV disjointness & completeness
    const kvNeg = new Set(neg80.kvRows.map((r) => r.k));
    const kvPos = new Set(pos80.kvRows.map((r) => r.k));
    const dupKv: number[] = [];
    for (const k of kvNeg) {
      if (kvPos.has(k)) dupKv.push(k);
    }
    if (dupKv.length > 0) {
      return {
        status: "fail",
        id: "vitess_shard_disjoint_kv",
        reason: `duplicate kv key(s) present on both -80 and 80-: ${dupKv.join(",")}`,
        details: { dupKv },
      };
    }

    const missingKv: number[] = [];
    for (let k = 1; k <= this.numKvKeys; k++) {
      if (!kvNeg.has(k) && !kvPos.has(k)) missingKv.push(k);
    }
    if (missingKv.length > 0) {
      return {
        status: "fail",
        id: "vitess_shard_complete_kv",
        reason: `missing kv key(s) across -80 and 80-: ${missingKv.join(",")}`,
        details: { missingKv, neg80Count: kvNeg.size, pos80Count: kvPos.size },
      };
    }

    for (const k of kvNeg) {
      const prev = this.observedKvShard.get(k);
      if (prev && prev !== "-80") {
        return {
          status: "fail",
          id: "vitess_shard_assignment_stable",
          reason: `kv key ${k} moved from ${prev} to -80`,
          details: { k, previousShard: prev, currentShard: "-80" },
        };
      }
      this.observedKvShard.set(k, "-80");
    }
    for (const k of kvPos) {
      const prev = this.observedKvShard.get(k);
      if (prev && prev !== "80-") {
        return {
          status: "fail",
          id: "vitess_shard_assignment_stable",
          reason: `kv key ${k} moved from ${prev} to 80-`,
          details: { k, previousShard: prev, currentShard: "80-" },
        };
      }
      this.observedKvShard.set(k, "80-");
    }

    return {
      status: "pass",
      details: {
        accountsNeg80: accNeg.size,
        accountsPos80: accPos.size,
        kvNeg80: kvNeg.size,
        kvPos80: kvPos.size,
      },
    };
  }

  /**
   * Audits global balance conservation and cross-shard TwoPC atomicity across all
   * currently serving shards. Must be called while driver writers are quiesced
   * (`inFlightTransfers.size === 0`). Postpones if any serving shard failed to answer
   * or still has unresolved 2PC coordinator entries (`pendingDtStates > 0`).
   */
  auditGlobalConservation(servingSnapshots: Array<ShardSnapshot | null>): Verdict {
    if (this.inFlightTransfers.size > 0) {
      return {
        status: "postponed",
        reason: "transfers still in flight; writers not quiesced",
        details: { inFlight: this.inFlightTransfers.size },
      };
    }
    if (servingSnapshots.length === 0 || servingSnapshots.some((s) => s === null)) {
      return {
        status: "postponed",
        reason: "one or more serving shards unreachable",
      };
    }

    const snapshots = servingSnapshots as ShardSnapshot[];
    const totalPendingDt = snapshots.reduce((sum, s) => sum + s.pendingDtStates, 0);
    if (totalPendingDt > 0) {
      return {
        status: "postponed",
        reason: "in-doubt 2PC transactions still resolving in _vt.dt_state",
        details: { totalPendingDt },
      };
    }

    const allAccounts = snapshots.flatMap((s) => s.accounts);
    const allEntries = snapshots.flatMap((s) => s.entries);

    if (allAccounts.length !== this.numAccounts) {
      return {
        status: "fail",
        id: "vitess_global_account_count",
        reason: `expected ${this.numAccounts} accounts across serving shards, found ${allAccounts.length}`,
        details: {
          expected: this.numAccounts,
          observed: allAccounts.length,
          shards: snapshots.map((s) => ({ shard: s.shard, count: s.accounts.length })),
        },
      };
    }

    const sumBalance = allAccounts.reduce((sum, a) => sum + a.balance, 0);
    if (sumBalance !== this.totalBalance) {
      return {
        status: "fail",
        id: "vitess_global_balance_conservation",
        reason: `global SUM(balance)=${sumBalance} != expected ${this.totalBalance}`,
        details: {
          observedSum: sumBalance,
          expectedSum: this.totalBalance,
          shards: snapshots.map((s) => s.shard),
        },
      };
    }

    // Per-transaction atomicity check: every txId present in ledger_entries must sum to 0!
    const deltaByTx = new Map<string, number>();
    for (const e of allEntries) {
      deltaByTx.set(e.txId, (deltaByTx.get(e.txId) ?? 0) + e.delta);
    }

    const tornTxs: Array<{ txId: string; netDelta: number }> = [];
    for (const [txId, netDelta] of deltaByTx.entries()) {
      if (netDelta !== 0) {
        tornTxs.push({ txId, netDelta });
      }
    }
    if (tornTxs.length > 0) {
      return {
        status: "fail",
        id: "vitess_twopc_transfer_atomicity",
        reason: `torn/half-committed transfer(s) detected with no pending dt_state: ${tornTxs.map((t) => `${t.txId}(${t.netDelta})`).join(", ")}`,
        details: { tornTxs },
      };
    }

    // Resolve any indeterminate transfers now observed cleanly on both legs
    for (const [txId, tx] of [...this.indeterminateTransfers.entries()]) {
      if (deltaByTx.has(txId)) {
        this.confirmedTransfers.set(txId, tx);
        this.indeterminateTransfers.delete(txId);
      }
    }

    return {
      status: "pass",
      details: {
        sumBalance,
        txCount: deltaByTx.size,
        shards: snapshots.map((s) => s.shard),
      },
    };
  }

  /**
   * Classifies a `vtctldclient vdiff show last --format json` payload.
   * Postpones when VDiff is null, still pending/started, or errored transiently;
   * fails only when VDiff completes cleanly and reports HasMismatch === true.
   */
  classifyVdiffReport(report: VdiffSummaryJson | null): Verdict {
    if (!report || !report.State) {
      return { status: "postponed", reason: "vdiff report unavailable" };
    }
    const state = report.State.toLowerCase();
    if (state !== "completed") {
      return {
        status: "postponed",
        reason: `vdiff not completed (state=${report.State})`,
        details: { state: report.State, errors: report.Errors ?? null },
      };
    }
    if (report.HasMismatch === true) {
      return {
        status: "fail",
        id: "vitess_vdiff_zero_mismatch",
        reason: "VDiff completed with data mismatch between source shard 0 and target shards -80,80-",
        details: {
          state: report.State,
          hasMismatch: report.HasMismatch,
          tableSummary: report.TableSummary ?? null,
        },
      };
    }
    return {
      status: "pass",
      details: {
        state: report.State,
        tableSummary: report.TableSummary ?? null,
      },
    };
  }
}
