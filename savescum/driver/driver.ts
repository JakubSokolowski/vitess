import { execFile } from "node:child_process";
import mysql from "mysql2/promise";
import * as sdk from "@jakubsokolowski/savescum";
import {
  VitessOracle,
  type AccountRow,
  type KvRow,
  type LedgerEntryRow,
  type ShardSnapshot,
  type VdiffSummaryJson,
  type Verdict,
} from "./oracle.ts";

const VTGATE_HOST = process.env.VTGATE_HOST ?? "vtgate";
const VTGATE_PORT = Number(process.env.VTGATE_PORT ?? "15306");
const VTCTLD_ADDR = process.env.VTCTLD_ADDR ?? "vtctld:15999";
const KEYSPACE = process.env.KEYSPACE ?? "ledger";
const CELL = process.env.CELL ?? "zone1";
const WORKFLOW = "ledger_split";

const NUM_ACCOUNTS = 16;
const INITIAL_BALANCE = 1000;
const NUM_KV_KEYS = 12;

const SHARDS = ["0", "-80", "80-"] as const;
type ShardName = (typeof SHARDS)[number];

const UID_TO_SERVICE: Record<number, string> = {
  100: "vt100",
  101: "vt101",
  200: "vt200",
  201: "vt201",
  300: "vt300",
  301: "vt301",
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  account_id BIGINT NOT NULL,
  balance BIGINT NOT NULL,
  version BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ledger_entries (
  account_id BIGINT NOT NULL,
  tx_id VARCHAR(64) NOT NULL,
  delta BIGINT NOT NULL,
  PRIMARY KEY (account_id, tx_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS kv_items (
  k BIGINT NOT NULL,
  v BIGINT NOT NULL,
  rev BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (k)
) ENGINE=InnoDB;
`;

const VSCHEMA_JSON = JSON.stringify({
  sharded: true,
  vindexes: {
    xxhash: { type: "xxhash" },
  },
  tables: {
    accounts: {
      column_vindexes: [{ column: "account_id", name: "xxhash" }],
    },
    ledger_entries: {
      column_vindexes: [{ column: "account_id", name: "xxhash" }],
    },
    kv_items: {
      column_vindexes: [{ column: "k", name: "xxhash" }],
    },
  },
});

const oracle = new VitessOracle(NUM_ACCOUNTS, INITIAL_BALANCE, NUM_KV_KEYS);

type ReshardPhase =
  | "idle"
  | "created"
  | "streaming"
  | "vdiff_running"
  | "vdiff_clean"
  | "reads_switched"
  | "writes_switched"
  | "reversed";

let reshardPhase: ReshardPhase = "idle";
let txSeq = 1;
const kvNextRev = new Map<number, number>();
for (let k = 1; k <= NUM_KV_KEYS; k++) {
  kvNextRev.set(k, 1);
}

let shardedTransfersConfirmed = 0;
let reverseCount = 0;
let lastWipedAtTick = -100;
let currentTick = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(msg: string): void {
  console.log(`[vitess-driver] ${msg}`);
}

interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runVtctld(args: string[], timeoutMs = 15_000): Promise<CmdResult> {
  const fullArgs = [
    "--server",
    VTCTLD_ADDR,
    "--action-timeout",
    `${Math.max(5, Math.floor(timeoutMs / 1000) - 2)}s`,
    "--log-format",
    "text",
    ...args,
  ];
  return new Promise((resolve) => {
    execFile(
      "/usr/local/bin/vtctldclient",
      fullArgs,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, stdout: stdout ?? "", stderr: stderr || err.message });
        } else {
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "" });
        }
      }
    );
  });
}

function isTransientSqlError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string; errno?: number } | null)?.code ?? "";
  return (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|PROTOCOL_CONNECTION_LOST|PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR|ER_LOCK_DEADLOCK|ER_LOCK_WAIT_TIMEOUT|ER_SERVER_SHUTDOWN|ER_QUERY_INTERRUPTED|CR_SERVER_GONE_ERROR|CR_SERVER_LOST/i.test(
      code
    ) ||
    /Connection lost|closed state|timeout|deadlock|shutdown|aborted|ECONN|ETIMEDOUT|socket|handshake|Unavailable|FailedPrecondition|DeadlineExceeded|Canceled|not serving|not_serving|read-only|read only|no healthy tablet|buffer full|VT090|VT130|vttablet|EOF|broken pipe|connection refused|denied tables|keyspace .* is not serving|tablet .* is not|reparen|context canceled|exceeded|unknown transaction|transaction not found|not found|retry/i.test(
      msg
    )
  );
}

async function withVtgate<T>(
  database: string,
  fn: (conn: mysql.Connection) => Promise<T>,
  timeoutMs = 5_000
): Promise<{ ok: true; value: T } | { ok: false; transient: boolean; error: string }> {
  let conn: mysql.Connection | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const work = (async () => {
      conn = await mysql.createConnection({
        host: VTGATE_HOST,
        port: VTGATE_PORT,
        user: "root",
        database,
        connectTimeout: Math.min(timeoutMs, 3_000),
        enableKeepAlive: false,
      });
      return await fn(conn);
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (conn) {
          try {
            conn.destroy();
          } catch {
            // ignore
          }
        }
        reject(new Error(`vtgate timeout (${timeoutMs}ms) on ${database}`));
      }, timeoutMs);
    });
    const value = await Promise.race([work, timeout]);
    return { ok: true, value };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, transient: isTransientSqlError(err), error: msg };
  } finally {
    if (timer) clearTimeout(timer);
    if (conn) {
      try {
        await conn.end();
      } catch {
        try {
          conn.destroy();
        } catch {
          // ignore
        }
      }
    }
  }
}

interface TabletInfo {
  alias: string;
  uid: number;
  service: string;
  shard: string;
  type: "PRIMARY" | "REPLICA" | "RDONLY" | "OTHER";
}

async function listTablets(): Promise<TabletInfo[] | null> {
  const res = await runVtctld(["GetTablets", "--keyspace", KEYSPACE, "--format", "json"], 8_000);
  if (!res.ok) return null;
  const trimmed = res.stdout.trim();
  if (!trimmed) return [];
  const tablets: TabletInfo[] = [];
  // GetTablets --format json outputs newline-delimited JSON objects or a JSON array.
  const lines = trimmed.startsWith("[")
    ? (JSON.parse(trimmed) as Array<Record<string, unknown>>)
    : trimmed
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);

  for (const obj of lines) {
    const aliasObj = obj.alias as { cell?: string; uid?: number } | undefined;
    const uid = Number(aliasObj?.uid ?? 0);
    const cell = aliasObj?.cell ?? CELL;
    const shard = String(obj.shard ?? "");
    const rawType = obj.type;
    let type: TabletInfo["type"] = "OTHER";
    if (rawType === 1 || rawType === "PRIMARY") type = "PRIMARY";
    else if (rawType === 2 || rawType === "REPLICA") type = "REPLICA";
    else if (rawType === 3 || rawType === "RDONLY") type = "RDONLY";
    const service = UID_TO_SERVICE[uid] ?? `vt${uid}`;
    const alias = `${cell}-${String(uid).padStart(10, "0")}`;
    tablets.push({ alias, uid, service, shard, type });
  }
  return tablets;
}

interface ShardTopoInfo {
  shard: ShardName;
  primaryAlias: string | null;
  isPrimaryServing: boolean;
}

async function getShardInfo(shard: ShardName): Promise<ShardTopoInfo | null> {
  const res = await runVtctld(["GetShard", `${KEYSPACE}/${shard}`], 8_000);
  if (!res.ok) return null;
  try {
    const parsed = JSON.parse(res.stdout) as {
      shard?: {
        primary_alias?: { cell?: string; uid?: number } | null;
        is_primary_serving?: boolean;
      };
    };
    const s = parsed.shard;
    if (!s) return null;
    const pa = s.primary_alias;
    const primaryAlias =
      pa && pa.uid ? `${pa.cell ?? CELL}-${String(pa.uid).padStart(10, "0")}` : null;
    return {
      shard,
      primaryAlias,
      isPrimaryServing: Boolean(s.is_primary_serving),
    };
  } catch {
    return null;
  }
}

async function getPendingDtStates(primaryAlias: string): Promise<number | null> {
  const res = await runVtctld(
    [
      "ExecuteFetchAsDBA",
      "--json",
      primaryAlias,
      "SELECT (SELECT COUNT(*) FROM _vt.dt_state) + (SELECT COUNT(*) FROM _vt.redo_state) AS cnt",
    ],
    8_000
  );
  if (!res.ok) return null;
  try {
    const parsed = JSON.parse(res.stdout) as {
      rows?: Array<Array<{ value?: string } | string | number>>;
    };
    const cell = parsed.rows?.[0]?.[0];
    if (cell === undefined) return 0;
    const raw = typeof cell === "object" && cell !== null ? cell.value : cell;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

async function fetchShardSnapshot(
  shard: ShardName,
  primaryAlias: string | null
): Promise<ShardSnapshot | null> {
  const pendingDtStates = primaryAlias ? await getPendingDtStates(primaryAlias) : null;
  if (primaryAlias && pendingDtStates === null) {
    return null;
  }

  const res = await withVtgate(
    `${KEYSPACE}/${shard}`,
    async (conn) => {
      await conn.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await conn.beginTransaction();
      try {
        const [accRows] = await conn.query(
          "SELECT account_id, balance, version FROM accounts ORDER BY account_id"
        );
        const [entryRows] = await conn.query(
          "SELECT account_id, tx_id, delta FROM ledger_entries"
        );
        const [kvRows] = await conn.query("SELECT k, v, rev FROM kv_items ORDER BY k");
        await conn.commit();

        const accounts: AccountRow[] = (accRows as Array<Record<string, unknown>>).map((r) => ({
          accountId: Number(r.account_id),
          balance: Number(r.balance),
          version: Number(r.version),
        }));
        const entries: LedgerEntryRow[] = (entryRows as Array<Record<string, unknown>>).map(
          (r) => ({
            accountId: Number(r.account_id),
            txId: String(r.tx_id),
            delta: Number(r.delta),
          })
        );
        const kv: KvRow[] = (kvRows as Array<Record<string, unknown>>).map((r) => ({
          k: Number(r.k),
          v: Number(r.v),
          rev: Number(r.rev),
        }));
        return {
          shard,
          accounts,
          entries,
          kvRows: kv,
          pendingDtStates: pendingDtStates ?? 0,
        };
      } catch (err) {
        try {
          await conn.rollback();
        } catch {
          // ignore
        }
        throw err;
      }
    },
    6_000
  );

  if (!res.ok) return null;
  return res.value;
}

function emitVerdicts(verdicts: Verdict[]): void {
  for (const v of verdicts) {
    if (v.status === "fail") {
      sdk.always(v.id, false, { reason: v.reason, ...v.details });
    }
  }
}

async function waitForClusterReady(): Promise<void> {
  log("Waiting for all 3 shards (0, -80, 80-) to have 2 tablets and writable primaries...");
  for (let attempt = 0; attempt < 240; attempt++) {
    const tablets = await listTablets();
    if (tablets && tablets.length >= 6) {
      let allReady = true;
      for (const shard of SHARDS) {
        const shardTablets = tablets.filter((t) => t.shard === shard);
        const primary = shardTablets.find((t) => t.type === "PRIMARY");
        const replica = shardTablets.find((t) => t.type === "REPLICA");
        if (!primary || !replica) {
          allReady = false;
          break;
        }
        const statusRes = await runVtctld(["GetFullStatus", primary.alias], 6_000);
        if (!statusRes.ok || !statusRes.stdout.includes('"super_read_only": false')) {
          allReady = false;
          break;
        }
      }
      if (allReady) {
        log("All 3 shards have writable primaries and replicas.");
        break;
      }
    }
    await sleep(500);
  }

  // Verify shard 0 is serving and -80 / 80- are non-serving
  const s0 = await getShardInfo("0");
  const sNeg = await getShardInfo("-80");
  const sPos = await getShardInfo("80-");
  if (!s0?.isPrimaryServing || sNeg?.isPrimaryServing || sPos?.isPrimaryServing) {
    throw new Error(
      `Unexpected initial shard serving state: 0=${s0?.isPrimaryServing}, -80=${sNeg?.isPrimaryServing}, 80-=${sPos?.isPrimaryServing}`
    );
  }

  log("Applying schema and sharded VSchema to keyspace ledger...");
  let schemaOk = false;
  let lastSchemaErr = "";
  for (let i = 0; i < 20; i++) {
    const schemaRes = await runVtctld(["ApplySchema", "--sql", SCHEMA_SQL, KEYSPACE], 20_000);
    if (schemaRes.ok) {
      schemaOk = true;
      break;
    }
    lastSchemaErr = schemaRes.stderr.trim() || schemaRes.stdout.trim();
    log(`ApplySchema retry ${i + 1}: ${lastSchemaErr}`);
    await sleep(500);
  }
  if (!schemaOk) {
    throw new Error(`ApplySchema failed: ${lastSchemaErr}`);
  }

  let vschemaOk = false;
  let lastVschemaErr = "";
  for (let i = 0; i < 20; i++) {
    const vschemaRes = await runVtctld(
      ["ApplyVSchema", "--vschema", VSCHEMA_JSON, KEYSPACE],
      15_000
    );
    if (vschemaRes.ok) {
      vschemaOk = true;
      break;
    }
    lastVschemaErr = vschemaRes.stderr.trim() || vschemaRes.stdout.trim();
    log(`ApplyVSchema retry ${i + 1}: ${lastVschemaErr}`);
    await sleep(500);
  }
  if (!vschemaOk) {
    throw new Error(`ApplyVSchema failed: ${lastVschemaErr}`);
  }

  const rebuildRes = await runVtctld(["RebuildKeyspaceGraph", KEYSPACE], 15_000);
  if (!rebuildRes.ok) {
    log(`RebuildKeyspaceGraph warning: ${rebuildRes.stderr.trim()}`);
  }

  // Wait for vtgate to route queries to shard 0 and seed initial rows
  log("Seeding initial accounts and kv_items through vtgate...");
  let seeded = false;
  let lastSeedErr = "";
  for (let i = 0; i < 40; i++) {
    const res = await withVtgate(
      KEYSPACE,
      async (conn) => {
        await conn.beginTransaction();
        for (let id = 1; id <= NUM_ACCOUNTS; id++) {
          await conn.query(
            "INSERT IGNORE INTO accounts (account_id, balance, version) VALUES (?, ?, 0)",
            [id, INITIAL_BALANCE]
          );
        }
        for (let k = 1; k <= NUM_KV_KEYS; k++) {
          await conn.query("INSERT IGNORE INTO kv_items (k, v, rev) VALUES (?, ?, 0)", [
            k,
            k * 10,
          ]);
        }
        await conn.commit();
        const [rows] = await conn.query(
          "SELECT COUNT(*) AS cnt, SUM(balance) AS total FROM accounts"
        );
        const r = (rows as Array<Record<string, unknown>>)[0];
        return { cnt: Number(r?.cnt ?? 0), total: Number(r?.total ?? 0) };
      },
      8_000
    );
    if (res.ok && res.value.cnt === NUM_ACCOUNTS && res.value.total === oracle.totalBalance) {
      seeded = true;
      log(`Seeded ${res.value.cnt} accounts (total=${res.value.total}) and ${NUM_KV_KEYS} kv_items.`);
      break;
    }
    lastSeedErr = res.ok
      ? `unexpected seed totals: cnt=${res.value.cnt}, total=${res.value.total}`
      : res.error;
    if (i === 0 || i % 5 === 0) {
      log(`Seed retry ${i + 1}: ${lastSeedErr}`);
    }
    await sleep(500);
  }
  if (!seeded) {
    throw new Error(`Failed to seed initial rows through vtgate: ${lastSeedErr}`);
  }

  // Wait briefly so replicas catch up with seeded schema & rows before setupComplete
  await sleep(1_000);
  sdk.reachable("cluster_ready", { shards: SHARDS.length, accounts: NUM_ACCOUNTS });
  sdk.setupComplete();
  log("setupComplete() signaled — starting fault-injected VReplication & membership simulation.");
}

async function opKvUpsert(): Promise<void> {
  const k = sdk.drawInt(1, NUM_KV_KEYS);
  const nextRev = kvNextRev.get(k) ?? 1;
  kvNextRev.set(k, nextRev + 1);
  const v = sdk.drawInt(1, 100_000) * 100 + k;

  oracle.recordKvAttempt(k, nextRev, v);

  const res = await withVtgate(
    KEYSPACE,
    async (conn) => {
      await conn.beginTransaction();
      const [result] = await conn.query(
        "UPDATE kv_items SET v = ?, rev = ? WHERE k = ? AND rev < ?",
        [v, nextRev, k, nextRev]
      );
      await conn.commit();
      return (result as { affectedRows?: number }).affectedRows ?? 0;
    },
    5_000
  );

  if (res.ok) {
    if (res.value > 0) {
      oracle.confirmKv(k, nextRev, v);
      sdk.reachable("kv_write_ok", { phase: reshardPhase });
    } else {
      oracle.abortKv(k, nextRev);
    }
  } else {
    oracle.markKvIndeterminate(k, nextRev, v);
  }
}

async function opLedgerTransfer(): Promise<void> {
  const fromId = sdk.drawInt(1, NUM_ACCOUNTS);
  let toId = sdk.drawInt(1, NUM_ACCOUNTS - 1);
  if (toId >= fromId) toId += 1;
  const amount = sdk.drawInt(1, 50);
  const txId = `tx-${txSeq++}`;
  const tx = { txId, fromId, toId, amount };

  oracle.recordTransferAttempt(tx);

  const res = await withVtgate(
    KEYSPACE,
    async (conn) => {
      await conn.beginTransaction();
      try {
        const [debitRes] = await conn.query(
          "UPDATE accounts SET balance = balance - ?, version = version + 1 WHERE account_id = ? AND balance >= ?",
          [amount, fromId, amount]
        );
        const affected = (debitRes as { affectedRows?: number }).affectedRows ?? 0;
        if (affected !== 1) {
          await conn.rollback();
          return "insufficient";
        }
        await conn.query(
          "UPDATE accounts SET balance = balance + ?, version = version + 1 WHERE account_id = ?",
          [amount, toId]
        );
        await conn.query(
          "INSERT INTO ledger_entries (account_id, tx_id, delta) VALUES (?, ?, ?)",
          [fromId, txId, -amount]
        );
        await conn.query(
          "INSERT INTO ledger_entries (account_id, tx_id, delta) VALUES (?, ?, ?)",
          [toId, txId, amount]
        );
        await conn.commit();
        return "committed";
      } catch (err) {
        try {
          await conn.rollback();
        } catch {
          // ignore
        }
        throw err;
      }
    },
    6_000
  );

  if (res.ok) {
    if (res.value === "committed") {
      oracle.confirmTransfer(tx);
      sdk.reachable("transfer_ok", { phase: reshardPhase });
      if (reshardPhase === "writes_switched") {
        shardedTransfersConfirmed++;
        const fromShard = oracle.observedAccountShard.get(fromId);
        const toShard = oracle.observedAccountShard.get(toId);
        if (fromShard && toShard && fromShard !== toShard) {
          sdk.reachable("sharded_twopc_transfer_ok", { fromShard, toShard });
        }
      }
    } else {
      oracle.abortTransfer(txId);
    }
  } else {
    oracle.markTransferIndeterminate(tx);
  }
}

async function getServingShards(): Promise<ShardTopoInfo[] | null> {
  const infos = await Promise.all(SHARDS.map((s) => getShardInfo(s)));
  if (infos.some((i) => i === null)) return null;
  const serving = (infos as ShardTopoInfo[]).filter((i) => i.isPrimaryServing);
  if (serving.length === 0) return null;
  return serving;
}

async function opAuditPrimary(): Promise<void> {
  if (oracle.removedTablets.size > oracle.rejoinedTablets.size) {
    const tablets = await listTablets();
    if (tablets) checkRejoinedTablets(tablets);
  }
  const serving = await getServingShards();
  if (!serving) return;

  const snapshots = new Map<ShardName, ShardSnapshot | null>();
  for (const s of serving) {
    const snap = await fetchShardSnapshot(s.shard, s.primaryAlias);
    snapshots.set(s.shard, snap);
    const verdicts = oracle.auditShardSnapshot(snap);
    emitVerdicts(verdicts);
    if (verdicts.every((v) => v.status === "pass")) {
      sdk.always("vitess_non_negative_balance", true, { shard: s.shard });
      sdk.always("vitess_account_ledger_integrity", true, { shard: s.shard });
      sdk.always("vitess_no_lost_confirmed_transfer", true, { shard: s.shard });
      sdk.always("vitess_kv_monotonic_revision", true, { shard: s.shard });
      sdk.always("vitess_kv_value_integrity", true, { shard: s.shard });
      sdk.reachable("primary_audit_ok", { shard: s.shard });
    }
  }

  // If currently serving on sharded (-80 and 80-), verify strict disjointness & completeness
  const isShardedServing =
    serving.length === 2 &&
    serving.some((s) => s.shard === "-80") &&
    serving.some((s) => s.shard === "80-");
  if (isShardedServing) {
    const distVerdict = oracle.auditShardDistribution(
      snapshots.get("-80") ?? null,
      snapshots.get("80-") ?? null
    );
    emitVerdicts([distVerdict]);
    if (distVerdict.status === "pass") {
      sdk.always("vitess_shard_disjoint_accounts", true, distVerdict.details);
      sdk.always("vitess_shard_complete_accounts", true, distVerdict.details);
      sdk.always("vitess_shard_assignment_stable", true, distVerdict.details);
      sdk.reachable("sharded_distribution_ok", distVerdict.details);
    }
  }
}

async function opAuditReplica(): Promise<void> {
  const res = await withVtgate(
    `${KEYSPACE}@replica`,
    async (conn) => {
      const [rows] = await conn.query("SELECT account_id, balance FROM accounts");
      return (rows as Array<Record<string, unknown>>).map((r) => ({
        accountId: Number(r.account_id),
        balance: Number(r.balance),
      }));
    },
    5_000
  );
  if (!res.ok) return;
  for (const row of res.value) {
    if (row.balance < 0) {
      sdk.always("vitess_replica_non_negative_balance", false, {
        accountId: row.accountId,
        balance: row.balance,
      });
      return;
    }
  }
  sdk.always("vitess_replica_non_negative_balance", true, { rows: res.value.length });
  sdk.reachable("replica_read_ok", { phase: reshardPhase });
}

async function opAuditGlobalConservation(): Promise<void> {
  // Driver executes one op at a time in the main loop (and awaits burst completion),
  // so inFlightTransfers.size === 0 here — writers are quiesced.
  const serving = await getServingShards();
  if (!serving) return;

  // Must be either strictly ["0"] or strictly ["-80", "80-"] (not mid-cutover transition)
  const shardSet = serving.map((s) => s.shard).sort().join(",");
  if (shardSet !== "0" && shardSet !== "-80,80-") {
    return;
  }

  const snapshots = await Promise.all(
    serving.map((s) => fetchShardSnapshot(s.shard, s.primaryAlias))
  );
  const verdict = oracle.auditGlobalConservation(snapshots);
  emitVerdicts([verdict]);
  if (verdict.status === "pass") {
    sdk.always("vitess_global_balance_conservation", true, verdict.details);
    sdk.always("vitess_twopc_transfer_atomicity", true, verdict.details);
    sdk.reachable("global_conservation_ok", { shards: shardSet });
  }
}

async function opReshardAdvance(): Promise<void> {
  switch (reshardPhase) {
    case "idle": {
      log("Starting VReplication Reshard workflow (0 -> -80,80-)...");
      const res = await runVtctld(
        [
          "Reshard",
          "--workflow",
          WORKFLOW,
          "--target-keyspace",
          KEYSPACE,
          "create",
          "--source-shards",
          "0",
          "--target-shards",
          "-80,80-",
          "--tablet-types",
          "PRIMARY,REPLICA",
        ],
        20_000
      );
      if (res.ok || /already exists/i.test(res.stderr)) {
        reshardPhase = "created";
        sdk.reachable("reshard_created");
        log("Reshard workflow created.");
      } else {
        log(`Reshard create deferred: ${res.stderr.trim().slice(0, 200)}`);
      }
      break;
    }
    case "created": {
      const res = await runVtctld(
        ["Reshard", "--workflow", WORKFLOW, "--target-keyspace", KEYSPACE, "show"],
        12_000
      );
      if (!res.ok) return;
      try {
        const parsed = JSON.parse(res.stdout) as {
          workflows?: Array<{
            shard_streams?: Record<
              string,
              { streams?: Array<{ state?: string }> }
            >;
          }>;
        };
        const wf = parsed.workflows?.[0];
        const shardStreams = wf?.shard_streams ?? {};
        const allStreams = Object.values(shardStreams).flatMap((s) => s.streams ?? []);
        if (allStreams.length >= 2 && allStreams.every((st) => st.state === "Running")) {
          reshardPhase = "streaming";
          sdk.reachable("reshard_running", { streamCount: allStreams.length });
          log(`Reshard workflow streaming cleanly (${allStreams.length} streams Running).`);
        }
      } catch {
        // ignore transient JSON parse failure
      }
      break;
    }
    case "streaming": {
      log("Starting VDiff on ledger_split workflow...");
      const res = await runVtctld(
        [
          "VDiff",
          "--workflow",
          WORKFLOW,
          "--target-keyspace",
          KEYSPACE,
          "create",
          "--wait=false",
        ],
        15_000
      );
      if (res.ok || /already/i.test(res.stderr)) {
        reshardPhase = "vdiff_running";
        sdk.reachable("vdiff_started");
      }
      break;
    }
    case "vdiff_running": {
      const res = await runVtctld(
        [
          "VDiff",
          "--workflow",
          WORKFLOW,
          "--target-keyspace",
          KEYSPACE,
          "show",
          "last",
          "--format",
          "json",
        ],
        12_000
      );
      if (!res.ok) return;
      try {
        const report = JSON.parse(res.stdout) as VdiffSummaryJson;
        const verdict = oracle.classifyVdiffReport(report);
        emitVerdicts([verdict]);
        if (verdict.status === "pass") {
          sdk.always("vitess_vdiff_zero_mismatch", true, verdict.details);
          sdk.reachable("vdiff_clean");
          reshardPhase = "vdiff_clean";
          log("VDiff completed with zero mismatches!");
        }
      } catch {
        // ignore transient output parse
      }
      break;
    }
    case "vdiff_clean": {
      log("Switching REPLICA/RDONLY traffic to sharded (-80, 80-)...");
      const res = await runVtctld(
        [
          "Reshard",
          "--workflow",
          WORKFLOW,
          "--target-keyspace",
          KEYSPACE,
          "switchtraffic",
          "--tablet-types",
          "REPLICA,RDONLY",
          "--timeout",
          "10s",
        ],
        20_000
      );
      if (res.ok) {
        reshardPhase = "reads_switched";
        sdk.reachable("reads_switched");
        log("Replica/rdonly traffic switched to -80,80-.");
      } else {
        log(`SwitchTraffic REPLICA,RDONLY deferred: ${res.stderr.trim().slice(0, 200)}`);
      }
      break;
    }
    case "reads_switched": {
      log("Switching PRIMARY write traffic to sharded (-80, 80-)...");
      const res = await runVtctld(
        [
          "Reshard",
          "--workflow",
          WORKFLOW,
          "--target-keyspace",
          KEYSPACE,
          "switchtraffic",
          "--tablet-types",
          "PRIMARY",
          "--timeout",
          "10s",
        ],
        20_000
      );
      if (res.ok) {
        reshardPhase = "writes_switched";
        sdk.reachable("writes_switched");
        log("PRIMARY traffic switched to -80,80- (TwoPC sharded mode active)!");
      } else {
        log(`SwitchTraffic PRIMARY deferred: ${res.stderr.trim().slice(0, 200)}`);
      }
      break;
    }
    case "writes_switched": {
      // Once sharded writes have run for a bit, test ReverseTraffic back to shard 0
      if (shardedTransfersConfirmed >= 4 && reverseCount < 2) {
        log("Reversing PRIMARY traffic back to shard 0 (reverse VReplication test)...");
        const res = await runVtctld(
          [
            "Reshard",
            "--workflow",
            WORKFLOW,
            "--target-keyspace",
            KEYSPACE,
            "reversetraffic",
            "--tablet-types",
            "PRIMARY",
            "--timeout",
            "10s",
          ],
          20_000
        );
        if (res.ok) {
          reshardPhase = "reversed";
          reverseCount++;
          sdk.reachable("writes_reversed", { reverseCount });
          log("PRIMARY traffic reversed back to shard 0.");
        } else {
          log(`ReverseTraffic PRIMARY deferred: ${res.stderr.trim().slice(0, 200)}`);
        }
      }
      break;
    }
    case "reversed": {
      log("Re-switching PRIMARY traffic forward to sharded (-80, 80-)...");
      const res = await runVtctld(
        [
          "Reshard",
          "--workflow",
          WORKFLOW,
          "--target-keyspace",
          KEYSPACE,
          "switchtraffic",
          "--tablet-types",
          "PRIMARY",
          "--timeout",
          "10s",
        ],
        20_000
      );
      if (res.ok) {
        reshardPhase = "writes_switched";
        sdk.reachable("writes_reswitched_forward");
        log("PRIMARY traffic switched forward to -80,80- again.");
      } else {
        log(`Reswitch PRIMARY deferred: ${res.stderr.trim().slice(0, 200)}`);
      }
      break;
    }
  }
}

function checkRejoinedTablets(tablets: TabletInfo[]): void {
  for (const t of tablets) {
    if (oracle.removedTablets.has(t.alias) && !oracle.rejoinedTablets.has(t.alias)) {
      oracle.recordReplicaRejoined(t.alias);
      sdk.reachable("replica_wiped_and_rejoined", { alias: t.alias, shard: t.shard });
      log(`Wiped tablet ${t.alias} (${t.shard}) successfully rejoined topology!`);
    }
  }
}

async function opRemoveAndRejoinReplica(): Promise<void> {
  const tablets = await listTablets();
  if (!tablets) return;

  // Always check whether a previously wiped tablet rejoined before applying wipe cooldown
  checkRejoinedTablets(tablets);

  // Cooldown so we don't thrash wipes back-to-back before VTOrc finishes GTID catch-up
  if (currentTick - lastWipedAtTick < 6) return;

  // Find shards that currently have both a PRIMARY and a REPLICA
  const candidates: TabletInfo[] = [];
  for (const shard of SHARDS) {
    const inShard = tablets.filter((t) => t.shard === shard);
    const hasPrimary = inShard.some((t) => t.type === "PRIMARY");
    const replicas = inShard.filter((t) => t.type === "REPLICA");
    if (hasPrimary && replicas.length > 0) {
      candidates.push(...replicas);
    }
  }
  if (candidates.length === 0) return;

  const victim = candidates[sdk.drawInt(0, candidates.length - 1)]!;
  log(`Removing replica ${victim.alias} (${victim.service} in ${victim.shard}) and wipeRestarting...`);

  const delRes = await runVtctld(
    ["DeleteTablets", "--allow-primary=false", victim.alias],
    10_000
  );
  if (!delRes.ok) {
    return;
  }

  oracle.recordReplicaRemoved(victim.alias);
  lastWipedAtTick = currentTick;
  const wiped = await sdk.wipeRestart(victim.service);
  if (wiped) {
    sdk.reachable("replica_removed_and_wiped", {
      alias: victim.alias,
      service: victim.service,
      shard: victim.shard,
    });
  }
}

async function opPlannedReparent(): Promise<void> {
  const tablets = await listTablets();
  if (!tablets) return;

  // Track rejoined tablets whenever we inspect topology
  checkRejoinedTablets(tablets);

  const eligible: Array<{ shard: string; newPrimary: TabletInfo }> = [];
  for (const shard of SHARDS) {
    const inShard = tablets.filter((t) => t.shard === shard);
    const hasPrimary = inShard.some((t) => t.type === "PRIMARY");
    const replicas = inShard.filter((t) => t.type === "REPLICA");
    if (hasPrimary && replicas.length > 0) {
      for (const r of replicas) {
        eligible.push({ shard, newPrimary: r });
      }
    }
  }
  if (eligible.length === 0) return;

  // Prefer promoting a freshly rejoined tablet if one is ready
  const rejoinedTarget = eligible.find((e) => oracle.rejoinedTablets.has(e.newPrimary.alias));
  const choice = rejoinedTarget ?? eligible[sdk.drawInt(0, eligible.length - 1)]!;

  log(
    `Running PlannedReparentShard ${KEYSPACE}/${choice.shard} -> ${choice.newPrimary.alias}...`
  );
  const res = await runVtctld(
    [
      "PlannedReparentShard",
      `${KEYSPACE}/${choice.shard}`,
      "--new-primary",
      choice.newPrimary.alias,
      "--wait-replicas-timeout",
      "8s",
    ],
    18_000
  );
  if (res.ok) {
    const wasRejoined = oracle.rejoinedTablets.has(choice.newPrimary.alias);
    sdk.reachable("planned_reparent_ok", {
      shard: choice.shard,
      newPrimary: choice.newPrimary.alias,
      wasRejoined,
    });
    if (wasRejoined) {
      sdk.reachable("rejoined_tablet_promoted", {
        shard: choice.shard,
        newPrimary: choice.newPrimary.alias,
      });
    }
  }
}

async function opConcurrentBurst(): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  for (let i = 0; i < 4; i++) {
    if (sdk.drawInt(0, 1) === 0) {
      tasks.push(opKvUpsert());
    } else {
      tasks.push(opLedgerTransfer());
    }
  }
  await Promise.allSettled(tasks);
}

async function main(): Promise<void> {
  await waitForClusterReady();

  const guide = sdk.createOpGuide();
  const baseWeights: ReadonlyArray<readonly [number, string]> = [
    [20, "kv_upsert"],
    [28, "ledger_transfer"],
    [10, "concurrent_burst"],
    [14, "audit_primary"],
    [6, "audit_replica"],
    [12, "audit_global_conservation"],
    [32, "reshard_advance"],
    [10, "remove_and_rejoin_replica"],
    [10, "planned_reparent"],
  ];

  const availableOps = baseWeights.map(([, name]) => name);

  while (true) {
    currentTick++;
    const op = guide.nextOp(availableOps) ?? sdk.drawWeighted(sdk.applyOpWeights(baseWeights));

    try {
      switch (op) {
        case "kv_upsert":
          await opKvUpsert();
          break;
        case "ledger_transfer":
          await opLedgerTransfer();
          break;
        case "concurrent_burst":
          await opConcurrentBurst();
          break;
        case "audit_primary":
          await opAuditPrimary();
          break;
        case "audit_replica":
          await opAuditReplica();
          break;
        case "audit_global_conservation":
          await opAuditGlobalConservation();
          break;
        case "reshard_advance":
          await opReshardAdvance();
          break;
        case "remove_and_rejoin_replica":
          await opRemoveAndRejoinReplica();
          break;
        case "planned_reparent":
          await opPlannedReparent();
          break;
      }
    } catch (err) {
      log(`Unexpected error in op ${op}: ${err instanceof Error ? err.message : String(err)}`);
    }

    await sleep(sdk.drawInt(15, 60));
  }
}

main().catch((err) => {
  console.error("[vitess-driver] fatal startup error:", err);
  process.exit(1);
});
