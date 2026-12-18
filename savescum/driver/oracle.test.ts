import { describe, expect, test } from "bun:test";
import { VitessOracle, type ShardSnapshot } from "./oracle.ts";

function makeFullShard0(numAccounts = 4, initialBalance = 1000, numKvKeys = 4): ShardSnapshot {
  return {
    shard: "0",
    accounts: Array.from({ length: numAccounts }, (_, i) => ({
      accountId: i + 1,
      balance: initialBalance,
      version: 0,
    })),
    entries: [],
    kvRows: Array.from({ length: numKvKeys }, (_, i) => ({
      k: i + 1,
      v: (i + 1) * 10,
      rev: 0,
    })),
    pendingDtStates: 0,
  };
}

describe("VitessOracle", () => {
  test("postpones audits when shard snapshot or telemetry is unreachable", () => {
    const oracle = new VitessOracle(4, 1000, 4);
    expect(oracle.auditShardSnapshot(null)[0]?.status).toBe("postponed");
    expect(oracle.auditShardDistribution(null, makeFullShard0()).status).toBe("postponed");
    expect(oracle.auditGlobalConservation([makeFullShard0(), null]).status).toBe("postponed");
    expect(oracle.classifyVdiffReport(null).status).toBe("postponed");
    expect(oracle.classifyVdiffReport({ State: "started", HasMismatch: false }).status).toBe(
      "postponed"
    );
  });

  test("postpones global conservation when 2PC dt_state rows are still resolving", () => {
    const oracle = new VitessOracle(4, 1000, 4);
    const s1: ShardSnapshot = {
      shard: "-80",
      accounts: [
        { accountId: 1, balance: 900, version: 1 },
        { accountId: 2, balance: 1000, version: 0 },
      ],
      entries: [{ accountId: 1, txId: "tx-1", delta: -100 }],
      kvRows: [],
      pendingDtStates: 1,
    };
    const s2: ShardSnapshot = {
      shard: "80-",
      accounts: [
        { accountId: 3, balance: 1000, version: 0 },
        { accountId: 4, balance: 1000, version: 0 },
      ],
      entries: [],
      kvRows: [],
      pendingDtStates: 0,
    };
    const verdict = oracle.auditGlobalConservation([s1, s2]);
    expect(verdict.status).toBe("postponed");
  });

  test("detects torn cross-shard 2PC transfer when dt_state is empty", () => {
    const oracle = new VitessOracle(4, 1000, 4);
    const s1: ShardSnapshot = {
      shard: "-80",
      accounts: [
        { accountId: 1, balance: 900, version: 1 },
        { accountId: 2, balance: 1000, version: 0 },
      ],
      entries: [{ accountId: 1, txId: "tx-torn", delta: -100 }],
      kvRows: [],
      pendingDtStates: 0,
    };
    const s2: ShardSnapshot = {
      shard: "80-",
      accounts: [
        { accountId: 3, balance: 1000, version: 0 },
        { accountId: 4, balance: 1000, version: 0 },
      ],
      entries: [],
      kvRows: [],
      pendingDtStates: 0,
    };
    const verdict = oracle.auditGlobalConservation([s1, s2]);
    expect(verdict.status).toBe("fail");
    if (verdict.status === "fail") {
      expect(verdict.id).toBe("vitess_global_balance_conservation");
    }
  });

  test("tracks indeterminate KV writes without false positives and promotes once observed", () => {
    const oracle = new VitessOracle(4, 1000, 4);
    oracle.recordKvAttempt(1, 1, 999);
    oracle.markKvIndeterminate(1, 1, 999);

    // Reading old rev 0 while indeterminate is allowed
    const snapOld = makeFullShard0();
    expect(oracle.auditShardSnapshot(snapOld)[0]?.status).toBe("pass");

    // Observing rev 1 promotes it to confirmed
    const snapNew = makeFullShard0();
    snapNew.kvRows[0] = { k: 1, rev: 1, v: 999 };
    expect(oracle.auditShardSnapshot(snapNew)[0]?.status).toBe("pass");
    expect(oracle.confirmedKv.get(1)?.rev).toBe(1);

    // Regressing back to rev 0 after observing rev 1 MUST fail
    const regression = oracle.auditShardSnapshot(snapOld);
    expect(regression.some((v) => v.status === "fail" && v.id === "vitess_kv_monotonic_revision")).toBe(
      true
    );
  });

  test("detects lost confirmed transfer on shard snapshot", () => {
    const oracle = new VitessOracle(4, 1000, 4);
    const tx = { txId: "tx-42", fromId: 1, toId: 2, amount: 50 };
    oracle.recordTransferAttempt(tx);
    oracle.confirmTransfer(tx);

    const snap = makeFullShard0();
    const verdicts = oracle.auditShardSnapshot(snap);
    expect(
      verdicts.some((v) => v.status === "fail" && v.id === "vitess_no_lost_confirmed_transfer")
    ).toBe(true);
  });

  test("detects duplicate account across -80 and 80- shards", () => {
    const oracle = new VitessOracle(4, 1000, 4);
    const neg80: ShardSnapshot = {
      shard: "-80",
      accounts: [
        { accountId: 1, balance: 1000, version: 0 },
        { accountId: 2, balance: 1000, version: 0 },
      ],
      entries: [],
      kvRows: [
        { k: 1, v: 10, rev: 0 },
        { k: 2, v: 20, rev: 0 },
      ],
      pendingDtStates: 0,
    };
    const pos80: ShardSnapshot = {
      shard: "80-",
      accounts: [
        { accountId: 2, balance: 1000, version: 0 },
        { accountId: 3, balance: 1000, version: 0 },
        { accountId: 4, balance: 1000, version: 0 },
      ],
      entries: [],
      kvRows: [
        { k: 3, v: 30, rev: 0 },
        { k: 4, v: 40, rev: 0 },
      ],
      pendingDtStates: 0,
    };
    const verdict = oracle.auditShardDistribution(neg80, pos80);
    expect(verdict.status).toBe("fail");
    if (verdict.status === "fail") {
      expect(verdict.id).toBe("vitess_shard_disjoint_accounts");
    }
  });

  test("classifies VDiff completed reports accurately", () => {
    const oracle = new VitessOracle(4, 1000, 4);
    expect(oracle.classifyVdiffReport({ State: "completed", HasMismatch: false }).status).toBe(
      "pass"
    );
    const fail = oracle.classifyVdiffReport({ State: "completed", HasMismatch: true });
    expect(fail.status).toBe("fail");
    if (fail.status === "fail") {
      expect(fail.id).toBe("vitess_vdiff_zero_mismatch");
    }
  });
});
