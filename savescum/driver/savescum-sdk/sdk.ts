import * as childProcess from "node:child_process";
import { formatDetailSuffix, formatSignatureSuffix, sanitizeToken, toWireI64 } from "./detail.js";
import { createChoiceGenerators } from "./sdk_choices.js";
import {
  prepareWorkloadForSdk,
  resolveWorkloadEngine,
  runWorkloadForSdk,
} from "./sdk_workload.js";
import {
  createTransport,
  lookupWorkloadOpWeight,
  readFeatureOverrides,
  readWorkloadOpSequence,
  readWorkloadOpWeights,
} from "./transport.js";
export { readWorkloadOpSequence, readWorkloadOpWeights } from "./transport.js";
import type {
  AfterHealInvariantOptions,
  AssertionDetail,
  AssertionOptionInput,
  EventuallyWithinOptions,
  FaultState,
  KvCompleteResult,
  KvOpKind,
  KvOpOutcome,
  KvOpRecord,
  PreparedWorkload,
  PrepareWorkloadOptions,
  RunWorkloadFn,
  RunWorkloadOptions,
  ScopedErrorOptions,
  SdkOptions,
  SwarmFeaturesOptions,
  TxOpEntry,
  WipeRestartOptions,
  WorkloadEngine,
  WorkloadOpGuide,
  WorkloadOpGuideOptions,
} from "./types.js";

export function createSdk(options: SdkOptions = {}) {
  const transport = createTransport(options);
  const { swarmProfile: rawSwarmProfile, swarmFeaturesMask, ...publicChoices } =
    createChoiceGenerators(transport.randomU32);

  const seenReachable = new Set<string>();
  const seenExplore = new Set<string>();
  const seenCov = new Set<string>();
  const seenAlwaysOk = new Set<string>();
  const seenSometimes = new Set<string>();
  const seenAlwaysSomeBits = new Set<string>();
  const seenSometimesAllBits = new Set<string>();
  const localMaxima = new Map<string, bigint>();
  const localMinima = new Map<string, bigint>();
  const localLteMargin = new Map<string, bigint>();
  const localGteMargin = new Map<string, bigint>();
  const localSometimesGteMargin = new Map<string, bigint>();
  const localSometimesLteMargin = new Map<string, bigint>();
  const buggifySwarmEnabled = new Map<string, boolean>();

  function setupComplete(): void {
    const covClear = (globalThis as Record<string, unknown>).__savescumCovClear;
    if (typeof covClear === "function") {
      (covClear as () => void)();
    }
    if (!transport.isActive()) {
      return;
    }
    transport.emitLine("sdk setup_complete", true);
  }

  /**
   * Asserts a safety invariant that must hold on every evaluation.
   *
   * When writing fault-tolerant driver oracles or triaging failures, follow `docs/driver-oracles.md`:
   * keep ambiguous outcomes indeterminate, postpone verdicts on missing telemetry, and read
   * multi-key invariants from a consistent snapshot.
   */
  function always(
    id: string,
    ok: boolean,
    detail?: AssertionDetail,
    options?: AssertionOptionInput
  ): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanId = sanitizeToken(id);
    if (!ok) {
      transport.emitLine(
        `sdk always id=${cleanId} ok=false${formatSignatureSuffix(options)}${formatDetailSuffix(detail)}`,
        true
      );
      return;
    }
    if (!seenAlwaysOk.has(cleanId)) {
      seenAlwaysOk.add(cleanId);
      transport.emitLine(`sdk always id=${cleanId} ok=true`);
    }
  }

  function emitBoundAssertion(
    kind: "always_lte" | "always_gte",
    id: string,
    left: number,
    right: number,
    margins: Map<string, bigint>,
    detail?: AssertionDetail,
    options?: AssertionOptionInput
  ): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const sigSuffix = formatSignatureSuffix(options);
    if (!Number.isFinite(left) || !Number.isFinite(right)) {
      const nonFiniteDetail =
        detail === undefined ? `non_finite_left_${left}_right_${right}` : detail;
      transport.emitLine(
        `sdk always id=${cleanId} ok=false${sigSuffix}${formatDetailSuffix(nonFiniteDetail)}`,
        true
      );
      return;
    }
    const rawLhs = Math.trunc(left);
    const rawRhs = Math.trunc(right);
    const violated = kind === "always_lte" ? rawLhs > rawRhs : rawLhs < rawRhs;
    const lhs = toWireI64(rawLhs);
    const rhs = toWireI64(rawRhs);
    if (violated) {
      const wireViolated = kind === "always_lte" ? lhs > rhs : lhs < rhs;
      if (wireViolated) {
        transport.emitLine(
          `sdk ${kind} id=${cleanId} left=${lhs} right=${rhs}${sigSuffix}${formatDetailSuffix(detail)}`,
          true
        );
      } else {
        const overflowDetail =
          detail === undefined ? `i64_overflow_left_${rawLhs}_right_${rawRhs}` : detail;
        transport.emitLine(
          `sdk always id=${cleanId} ok=false${sigSuffix}${formatDetailSuffix(overflowDetail)}`,
          true
        );
      }
      return;
    }
    const margin = kind === "always_lte" ? lhs - rhs : rhs - lhs;
    const prev = margins.get(cleanId);
    if (prev === undefined || margin > prev) {
      margins.set(cleanId, margin);
      transport.emitLine(`sdk ${kind} id=${cleanId} left=${lhs} right=${rhs}`);
    }
  }

  function alwaysLte(
    id: string,
    left: number,
    right: number,
    detail?: AssertionDetail,
    options?: AssertionOptionInput
  ): void {
    emitBoundAssertion("always_lte", id, left, right, localLteMargin, detail, options);
  }

  function alwaysGte(
    id: string,
    left: number,
    right: number,
    detail?: AssertionDetail,
    options?: AssertionOptionInput
  ): void {
    emitBoundAssertion("always_gte", id, left, right, localGteMargin, detail, options);
  }

  const MAX_CONDITION_BITS = 256;

  function encodeConditionBits(
    conditions: Readonly<Record<string, boolean>>,
    overflowMode: "some" | "all"
  ): {
    bits: string;
    trueCount: number;
    total: number;
  } {
    const keys = Object.keys(conditions).sort();
    let bits = "";
    let trueCount = 0;
    const directLimit = keys.length > MAX_CONDITION_BITS ? MAX_CONDITION_BITS - 1 : keys.length;
    for (let i = 0; i < directLimit; i += 1) {
      if (conditions[keys[i]!]) {
        bits += "1";
        trueCount += 1;
      } else {
        bits += "0";
      }
    }
    if (keys.length > MAX_CONDITION_BITS) {
      let overflowTrue = 0;
      const overflowCount = keys.length - directLimit;
      for (let i = directLimit; i < keys.length; i += 1) {
        if (conditions[keys[i]!]) {
          overflowTrue += 1;
        }
      }
      trueCount += overflowTrue;
      const foldedBit =
        overflowMode === "some" ? overflowTrue > 0 : overflowTrue === overflowCount;
      bits += foldedBit ? "1" : "0";
    }
    return { bits, trueCount, total: keys.length };
  }

  function alwaysSome(
    id: string,
    conditions: Readonly<Record<string, boolean>>,
    detail?: AssertionDetail,
    options?: AssertionOptionInput
  ): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const { bits, trueCount } = encodeConditionBits(conditions, "some");
    const ok = trueCount > 0;
    if (!ok) {
      const failureDetail: AssertionDetail =
        detail !== undefined ? detail : { ...conditions };
      transport.emitLine(
        `sdk always_some id=${cleanId} ok=false bits=${bits}${formatSignatureSuffix(options)}${formatDetailSuffix(failureDetail)}`,
        true
      );
      return;
    }
    const frontierKey = `${cleanId}:${bits}`;
    if (!seenAlwaysSomeBits.has(frontierKey)) {
      seenAlwaysSomeBits.add(frontierKey);
      transport.emitLine(`sdk always_some id=${cleanId} ok=true bits=${bits}`);
    }
  }

  function sometimes(id: string, ok: boolean): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const key = `${cleanId}:${ok ? "1" : "0"}`;
    if (!seenSometimes.has(key)) {
      seenSometimes.add(key);
      transport.emitLine(`sdk sometimes id=${cleanId} ok=${ok ? "true" : "false"}`);
    }
  }

  function sometimesAll(id: string, conditions: Readonly<Record<string, boolean>>): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const { bits, trueCount, total } = encodeConditionBits(conditions, "all");
    const ok = total > 0 && trueCount === total;
    const frontierKey = `${cleanId}:${bits}`;
    if (!seenSometimesAllBits.has(frontierKey)) {
      seenSometimesAllBits.add(frontierKey);
      transport.emitLine(`sdk sometimes_all id=${cleanId} ok=${ok ? "true" : "false"} bits=${bits}`);
    }
  }

  function emitSometimesBound(
    kind: "sometimes_gte" | "sometimes_lte",
    id: string,
    left: number,
    right: number,
    margins: Map<string, bigint>
  ): void {
    if (!transport.isActive() || !Number.isFinite(left) || !Number.isFinite(right)) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const rawLhs = Math.trunc(left);
    const rawRhs = Math.trunc(right);
    const rawSatisfied = kind === "sometimes_gte" ? rawLhs >= rawRhs : rawLhs <= rawRhs;
    const lhs = toWireI64(rawLhs);
    const rhs = toWireI64(rawRhs);
    const wireSatisfied = kind === "sometimes_gte" ? lhs >= rhs : lhs <= rhs;
    if (rawSatisfied !== wireSatisfied) {
      sometimes(id, rawSatisfied);
      return;
    }
    const margin = kind === "sometimes_gte" ? lhs - rhs : rhs - lhs;
    const prev = margins.get(cleanId);
    if (prev === undefined || margin > prev) {
      margins.set(cleanId, margin);
      transport.emitLine(`sdk ${kind} id=${cleanId} left=${lhs} right=${rhs}`);
    }
  }

  function sometimesGte(id: string, left: number, right: number): void {
    emitSometimesBound("sometimes_gte", id, left, right, localSometimesGteMargin);
  }

  function sometimesLte(id: string, left: number, right: number): void {
    emitSometimesBound("sometimes_lte", id, left, right, localSometimesLteMargin);
  }

  function reachable(id: string): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanId = sanitizeToken(id);
    if (!seenReachable.has(cleanId)) {
      seenReachable.add(cleanId);
      transport.emitLine(`sdk reachable id=${cleanId}`);
    }
  }

  function explore(id: string, key: string): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const cleanKey = sanitizeToken(key);
    const composite = `${cleanId}=${cleanKey}`;
    if (!seenExplore.has(composite)) {
      seenExplore.add(composite);
      transport.emitLine(`sdk explore id=${cleanId} key=${cleanKey}`);
    }
  }

  function maximize(id: string, value: number): void {
    if (!transport.isActive() || !Number.isFinite(value)) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const intVal = toWireI64(value);
    const prev = localMaxima.get(cleanId);
    if (prev === undefined || intVal > prev) {
      localMaxima.set(cleanId, intVal);
      transport.emitLine(`sdk maximize id=${cleanId} value=${intVal}`);
    }
  }

  function minimize(id: string, value: number): void {
    if (!transport.isActive() || !Number.isFinite(value)) {
      return;
    }
    const cleanId = sanitizeToken(id);
    const intVal = toWireI64(value);
    const prev = localMinima.get(cleanId);
    if (prev === undefined || intVal < prev) {
      localMinima.set(cleanId, intVal);
      transport.emitLine(`sdk minimize id=${cleanId} value=${intVal}`);
    }
  }

  function cov(edge: string): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanEdge = sanitizeToken(edge);
    if (!seenCov.has(cleanEdge)) {
      seenCov.add(cleanEdge);
      transport.emitLine(`sdk cov edge=${cleanEdge}`);
    }
  }

  function op(name: string, detail?: AssertionDetail): void {
    if (!transport.isActive()) {
      return;
    }
    const cleanName = sanitizeToken(name);
    transport.emitLine(`sdk op name=${cleanName}${formatDetailSuffix(detail)}`);
  }

  function kvInvoke(
    client: string,
    id: string,
    opKind: KvOpKind,
    key: string,
    value?: string | number | boolean | null,
    expected?: string | number | boolean | null
  ): void {
    const payload: Record<string, unknown> = { client, id, op: opKind, key };
    if (value !== undefined) {
      payload.value = value;
    }
    if (expected !== undefined) {
      payload.expected = expected;
    }
    op("kv_invoke", payload);
  }

  function kvComplete(
    client: string,
    id: string,
    outcome: KvOpOutcome,
    result?: KvCompleteResult
  ): void {
    if (outcome === "fail") {
      op("kv_fail", { client, id });
      return;
    }
    if (outcome === "timeout" || outcome === "info") {
      op("kv_info", { client, id });
      return;
    }
    const payload: Record<string, unknown> = { client, id };
    if (outcome === "not_found") {
      payload.found = false;
      payload.existed = false;
    } else if (outcome === "deleted") {
      payload.existed = true;
    } else if (outcome === "false") {
      payload.swapped = false;
    }
    if (result) {
      if (result.value !== undefined) payload.value = result.value;
      if (result.found !== undefined) payload.found = result.found;
      if (result.existed !== undefined) payload.existed = result.existed;
      if (result.swapped !== undefined) payload.swapped = result.swapped;
    }
    op("kv_ok", payload);
  }

  function kvOp(record: KvOpRecord): void {
    const payload: Record<string, unknown> = {
      op: record.op,
      key: record.key,
    };
    if (record.client !== undefined) payload.client = record.client;
    if (record.id !== undefined) payload.id = record.id;
    if (record.value !== undefined) payload.value = record.value;
    if (record.expected !== undefined) payload.expected = record.expected;
    if (record.outcome !== undefined) payload.outcome = record.outcome;
    if (record.swapped !== undefined) payload.swapped = record.swapped;
    if (record.existed !== undefined) payload.existed = record.existed;
    if (record.invoke !== undefined) payload.invoke = record.invoke;
    if (record.complete !== undefined) payload.complete = record.complete;
    op("kv_op", payload);
  }

  function txRecord(
    txId: string,
    status: "ok" | "fail" | "info",
    ops: readonly TxOpEntry[],
    timestamps?: { invoke?: number; complete?: number }
  ): void {
    const payload: Record<string, unknown> = {
      tx: txId,
      status,
      ops,
    };
    if (timestamps?.invoke !== undefined) payload.invoke = timestamps.invoke;
    if (timestamps?.complete !== undefined) payload.complete = timestamps.complete;
    op("tx", payload);
  }

  function hostConfig(): Record<string, string> {
    return transport.readHostConfig();
  }

  function workloadOpWeights(): Record<string, number> {
    return readWorkloadOpWeights(transport.readHostConfig());
  }

  function workloadOpSequence(): string[] {
    return readWorkloadOpSequence(transport.readHostConfig());
  }

  function applyOpWeights<T extends string>(
    entries: ReadonlyArray<readonly [weight: number, op: T]>
  ): Array<readonly [number, T]> {
    const weights = readWorkloadOpWeights(transport.readHostConfig());
    if (Object.keys(weights).length === 0) {
      return entries.map(([weight, opName]) => [weight, opName] as const);
    }
    let applied = false;
    const out = entries.map(([weight, opName]) => {
      const override = lookupWorkloadOpWeight(weights, opName);
      if (override !== undefined) {
        applied = true;
        return [override, opName] as const;
      }
      return [weight, opName] as const;
    });
    if (applied) {
      explore("workload_op_guided", "weights");
    }
    return out;
  }

  function createOpGuide(guideOptions: WorkloadOpGuideOptions = {}): WorkloadOpGuide {
    const maxMisses = Math.max(1, Math.trunc(guideOptions.maxMisses ?? 3));
    let sequence = readWorkloadOpSequence(transport.readHostConfig());
    let index = 0;
    let misses = 0;

    function findAvailable<T extends string>(available: readonly T[], target: string): T | undefined {
      for (const candidate of available) {
        if (candidate === target) {
          return candidate;
        }
      }
      const cleanTarget = sanitizeToken(target);
      for (const candidate of available) {
        if (sanitizeToken(candidate) === cleanTarget) {
          return candidate;
        }
      }
      return undefined;
    }

    return {
      nextOp<T extends string>(available: readonly T[]): T | null {
        if (index >= sequence.length || available.length === 0) {
          return null;
        }
        while (index < sequence.length) {
          const target = sequence[index]!;
          const matched = findAvailable(available, target);
          if (matched !== undefined) {
            index += 1;
            misses = 0;
            explore("workload_op_guided", "sequence");
            return matched;
          }
          misses += 1;
          if (misses >= maxMisses) {
            index += 1;
            misses = 0;
            continue;
          }
          return null;
        }
        return null;
      },
      get remaining(): number {
        return Math.max(0, sequence.length - index);
      },
      get exhausted(): boolean {
        return index >= sequence.length;
      },
      reset(): void {
        sequence = readWorkloadOpSequence(transport.readHostConfig());
        index = 0;
        misses = 0;
      },
    };
  }

  function parseStringList(raw: unknown): readonly string[] {
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.filter((item): item is string => typeof item === "string");
  }

  function parseServiceFaultMap(raw: unknown): Readonly<Record<string, readonly string[]>> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return {};
    }
    const out: Record<string, readonly string[]> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      out[k] = parseStringList(v);
    }
    return out;
  }

  function buildFaultState(
    available: boolean,
    active: Readonly<Record<string, readonly string[]>>,
    everInjectedMap: Readonly<Record<string, readonly string[]>>,
    globalActive: readonly string[],
    globalEverInjected: readonly string[]
  ): FaultState {
    function hasKind(list: readonly string[] | undefined, kind?: string): boolean {
      if (!list || list.length === 0) {
        return false;
      }
      return kind === undefined ? true : list.includes(kind);
    }
    return {
      available,
      active,
      everInjectedMap,
      globalActive,
      globalEverInjected,
      isActive(service: string, kind?: string): boolean {
        return hasKind(active[service], kind) || hasKind(globalActive, kind);
      },
      everInjected(service: string, kind?: string): boolean {
        return hasKind(everInjectedMap[service], kind) || hasKind(globalEverInjected, kind);
      },
      anyEverInjected(kind: string): boolean {
        if (globalEverInjected.includes(kind)) {
          return true;
        }
        return Object.values(everInjectedMap).some((list) => list.includes(kind));
      },
    };
  }

  async function faultState(): Promise<FaultState> {
    const raw = await transport.queryBridgeJson("/sdk/faults");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return buildFaultState(false, {}, {}, [], []);
    }
    const obj = raw as Record<string, unknown>;
    return buildFaultState(
      true,
      parseServiceFaultMap(obj.active),
      parseServiceFaultMap(obj.ever_injected),
      parseStringList(obj.global_active),
      parseStringList(obj.global_ever_injected)
    );
  }

  function buggify(id: string, probability = 0.25): boolean {
    if (!transport.isActive()) {
      return false;
    }
    const p = Number.isFinite(probability) ? Math.min(1, Math.max(0, probability)) : 0.25;
    const safeId = sanitizeToken(id);

    let enabledBySwarm = buggifySwarmEnabled.get(safeId);
    if (enabledBySwarm === undefined) {
      const swarmDraw = transport.faultRandomU32();
      enabledBySwarm = swarmDraw % 100 < 50;
      buggifySwarmEnabled.set(safeId, enabledBySwarm);
      explore(enabledBySwarm ? "swarm_buggify_on" : "swarm_buggify_off", safeId);
    }

    // Consume FAULT_RANDOM unconditionally before override checks so snapshot minimization stays in phase.
    const roll = transport.faultRandomU32();

    const { disabled, enabled, suppressAll } = transport.readBuggifyOverrides();
    let siteOn: boolean;
    if (enabled.has(id) || enabled.has(safeId) || enabled.has("*")) {
      siteOn = true;
    } else if (disabled.has(id) || disabled.has(safeId) || disabled.has("*")) {
      return false;
    } else if (suppressAll) {
      return false;
    } else {
      siteOn = enabledBySwarm;
    }

    if (!siteOn) {
      return false;
    }

    const fired = p >= 1 || (p > 0 && roll / 0x1_0000_0000 < p);
    if (fired) {
      reachable(`buggify_${safeId}`);
      explore("buggify_fired", safeId);
    }
    return fired;
  }

  function reportSwarmFeatures(
    enabled: readonly string[],
    omitted: readonly string[],
    telemetryId = "workload_swarm"
  ): void {
    const cleanEnabled = [...new Set(enabled.map(sanitizeToken))].sort();
    const cleanOmitted = [...new Set(omitted.map(sanitizeToken))].sort();
    const summaryKey = cleanEnabled.length > 0 ? cleanEnabled.join("+") : "none";
    explore(telemetryId, summaryKey);
    for (const feature of cleanEnabled) {
      explore("swarm_feature_on", feature);
    }
    for (const feature of cleanOmitted) {
      explore("swarm_feature_off", feature);
    }
  }

  function swarmProfile(featureCount: number, minActive = 1): boolean[] {
    const mask = rawSwarmProfile(featureCount, minActive);
    if (mask.length > 0) {
      const enabled: string[] = [];
      const omitted: string[] = [];
      for (let i = 0; i < mask.length; i++) {
        const label = `f${i}`;
        if (mask[i]) {
          enabled.push(label);
        } else {
          omitted.push(label);
        }
      }
      reportSwarmFeatures(enabled, omitted);
    }
    return mask;
  }

  function swarmFeatures<T extends string>(
    features: readonly T[],
    options: SwarmFeaturesOptions = {}
  ): Record<T, boolean> {
    const mask = swarmFeaturesMask(features, options);
    const { disabled, enabled: enabledOverride } = readFeatureOverrides(transport.readHostConfig());
    const result = {} as Record<T, boolean>;
    const enabled: string[] = [];
    const omitted: string[] = [];
    for (let i = 0; i < features.length; i++) {
      const name = features[i]!;
      const cleanName = sanitizeToken(name);
      let active = mask[i] ?? false;
      if (enabledOverride.size > 0) {
        active = enabledOverride.has(name) || enabledOverride.has(cleanName);
      }
      if (disabled.has(name) || disabled.has(cleanName)) {
        active = false;
      }
      result[name] = active;
      if (active) {
        enabled.push(name);
      } else {
        omitted.push(name);
      }
    }
    if (features.length > 0) {
      reportSwarmFeatures(enabled, omitted, options.telemetryId ?? "workload_swarm");
    }
    return result;
  }

  function isScopedTransientError(err: unknown, options: ScopedErrorOptions): boolean {
    const obj = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : null;
    const code = obj?.code;
    const rawMsg =
      (typeof obj?.details === "string" && obj.details) ||
      (typeof obj?.message === "string" && obj.message) ||
      String(err ?? "");
    const lowerMsg = rawMsg.toLowerCase();

    if (code !== undefined && options.baseCodes && options.baseCodes.includes(code as number | string)) {
      return true;
    }
    if (options.basePatterns && options.basePatterns.some((p) => lowerMsg.includes(p.toLowerCase()))) {
      return true;
    }
    if (options.scoped) {
      for (const rule of options.scoped) {
        if (!rule.when) {
          continue;
        }
        if (code !== undefined && rule.codes && rule.codes.includes(code as number | string)) {
          return true;
        }
        if (rule.patterns.some((p) => lowerMsg.includes(p.toLowerCase()))) {
          return true;
        }
      }
    }
    return false;
  }

  function mergeFailureDetail(
    detail: AssertionDetail | undefined,
    extra: Record<string, unknown>
  ): Record<string, unknown> {
    if (typeof detail === "object" && detail !== null) {
      return { ...detail, ...extra };
    }
    if (typeof detail === "string" && detail.length > 0) {
      return { message: detail, ...extra };
    }
    return extra;
  }

  async function eventuallyWithin(
    id: string,
    timeoutMs: number,
    probe: () => boolean | Promise<boolean>,
    options: EventuallyWithinOptions = {}
  ): Promise<boolean> {
    const budgetMs = Math.max(0, Math.trunc(timeoutMs));
    const pollMs = Math.max(1, Math.trunc(options.pollIntervalMs ?? 25));
    const startedAt = performance.now();
    let attempts = 0;

    while (true) {
      attempts += 1;
      if (await probe()) {
        always(id, true);
        return true;
      }
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (elapsedMs >= budgetMs) {
        always(
          id,
          false,
          mergeFailureDetail(options.detail, { timeoutMs: budgetMs, elapsedMs, attempts }),
          options.signature !== undefined ? { signature: options.signature } : undefined
        );
        return false;
      }
      const remaining = budgetMs - elapsedMs;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
    }
  }

  async function runFaultControl(
    flag: "--pause" | "--unpause" | "--heal",
    faultControlPath?: string | null
  ): Promise<boolean> {
    const resolvedPath =
      faultControlPath === undefined
        ? process.env.ANTITHESIS_FAULT_CONTROL?.trim() || null
        : faultControlPath;
    if (resolvedPath) {
      const ok = await new Promise<boolean>((resolve) => {
        try {
          childProcess.execFile(resolvedPath, [flag], { timeout: 5000 }, (err) => {
            resolve(err === null);
          });
        } catch {
          resolve(false);
        }
      });
      if (ok) {
        return true;
      }
    }
    const bridgePath =
      flag === "--pause"
        ? "/faults/pause"
        : flag === "--unpause"
          ? "/faults/unpause"
          : "/faults/heal";
    return transport.postBridge(bridgePath);
  }

  async function wipeRestart(
    service: string,
    options: WipeRestartOptions = {}
  ): Promise<boolean> {
    const trimmed = service.trim();
    if (
      trimmed.length === 0 ||
      trimmed.includes("/") ||
      trimmed.includes("..") ||
      /\s/.test(trimmed)
    ) {
      return false;
    }
    const resolvedPath =
      options.faultControlPath === undefined
        ? process.env.ANTITHESIS_FAULT_CONTROL?.trim() || null
        : options.faultControlPath;
    if (resolvedPath) {
      const ok = await new Promise<boolean>((resolve) => {
        try {
          childProcess.execFile(
            resolvedPath,
            ["--wipe-restart", trimmed],
            { timeout: 10_000 },
            (err) => {
              resolve(err === null);
            }
          );
        } catch {
          resolve(false);
        }
      });
      if (ok) {
        return true;
      }
    }
    return transport.postBridge(`/faults/wipe_restart/${encodeURIComponent(trimmed)}`);
  }

  /**
   * Dispatches any supervisor `FaultCommand` deterministically over the SDK HTTP bridge
   * (e.g. `sdk.fault("kill db2 200")`, `sdk.fault("partition node1")`, `sdk.fault("heal")`).
   */
  async function fault(command: string): Promise<boolean> {
    const trimmed = command.trim();
    if (trimmed.length === 0) {
      return false;
    }
    return transport.postBridge("/faults/command", trimmed);
  }

  async function afterHealInvariant(
    id: string,
    checkFn: () => boolean | void | Promise<boolean | void>,
    options: AfterHealInvariantOptions = {}
  ): Promise<boolean> {
    const shouldHeal = options.heal ?? true;
    const settleMs = Math.max(0, Math.trunc(options.settleMs ?? 0));
    const timeoutMs =
      options.timeoutMs !== undefined ? Math.max(0, Math.trunc(options.timeoutMs)) : 0;

    await runFaultControl("--pause", options.faultControlPath);
    try {
      if (shouldHeal) {
        await runFaultControl("--heal", options.faultControlPath);
      }
      if (settleMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, settleMs));
      }
      if (timeoutMs > 0) {
        const pollOptions: EventuallyWithinOptions = {
          pollIntervalMs: options.pollIntervalMs,
          detail: options.detail,
          signature: options.signature,
        };
        return await eventuallyWithin(
          id,
          timeoutMs,
          async () => {
            try {
              const res = await checkFn();
              pollOptions.detail = options.detail;
              return res !== false;
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              pollOptions.detail = mergeFailureDetail(options.detail, { error: errMsg });
              return false;
            }
          },
          pollOptions
        );
      }

      try {
        const res = await checkFn();
        if (res !== false) {
          always(id, true);
          return true;
        }
        always(
          id,
          false,
          options.detail,
          options.signature !== undefined ? { signature: options.signature } : undefined
        );
        return false;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        always(
          id,
          false,
          mergeFailureDetail(options.detail, { error: errMsg }),
          options.signature !== undefined ? { signature: options.signature } : undefined
        );
        return false;
      }
    } finally {
      await transport.flush();
      await runFaultControl("--unpause", options.faultControlPath);
    }
  }

  const sdkBase = {
    isActive: transport.isActive,
    flush: transport.flush,
    close: transport.close,
    randomU32: transport.randomU32,
    ...publicChoices,
    eventuallyWithin,
    afterHealInvariant,
    isScopedTransientError,
    swarmProfile,
    swarmFeatures,
    reportSwarmFeatures,
    workloadEngine: (defaultEngine?: WorkloadEngine): WorkloadEngine =>
      resolveWorkloadEngine(defaultEngine),
    buggify,
    setupComplete,
    always,
    alwaysLte,
    alwaysGte,
    alwaysSome,
    sometimes,
    sometimesAll,
    sometimesGte,
    sometimesLte,
    reachable,
    explore,
    maximize,
    minimize,
    cov,
    op,
    kvInvoke,
    kvComplete,
    kvOp,
    txRecord,
    hostConfig,
    workloadOpWeights,
    workloadOpSequence,
    applyOpWeights,
    createOpGuide,
    faultState,
    wipeRestart,
    fault,
  };

  const workloadSdk = {
    ...sdkBase,
    pauseFaults: () => runFaultControl("--pause"),
    unpauseFaults: () => runFaultControl("--unpause"),
  };

  const runWorkload: RunWorkloadFn = <S>(opts: RunWorkloadOptions<S>): Promise<void> =>
    runWorkloadForSdk(workloadSdk, opts);

  return {
    ...sdkBase,
    prepareWorkload: (opts?: PrepareWorkloadOptions): Promise<PreparedWorkload> =>
      prepareWorkloadForSdk(workloadSdk, opts),
    runWorkload,
  };
}

export type SavescumSdk = ReturnType<typeof createSdk>;

let cachedDefaultSdk: SavescumSdk | null = null;
let defaultSdkClosed = false;

function getDefaultSdk(): SavescumSdk {
  if (cachedDefaultSdk === null) {
    cachedDefaultSdk = createSdk();
    if (defaultSdkClosed) {
      cachedDefaultSdk.close();
    }
  }
  return cachedDefaultSdk;
}

export const isActive: SavescumSdk["isActive"] = () =>
  defaultSdkClosed ? false : getDefaultSdk().isActive();
export const flush: SavescumSdk["flush"] = () =>
  cachedDefaultSdk === null ? Promise.resolve() : cachedDefaultSdk.flush();
export const close: SavescumSdk["close"] = () => {
  defaultSdkClosed = true;
  if (cachedDefaultSdk !== null) {
    cachedDefaultSdk.close();
  }
};
export const randomU32: SavescumSdk["randomU32"] = () => getDefaultSdk().randomU32();
export const randomInt: SavescumSdk["randomInt"] = (maxExclusive) =>
  getDefaultSdk().randomInt(maxExclusive);
export const randomChoice: SavescumSdk["randomChoice"] = (items) =>
  getDefaultSdk().randomChoice(items);
export const drawBool: SavescumSdk["drawBool"] = (trueProbability) =>
  getDefaultSdk().drawBool(trueProbability);
export const drawInt: SavescumSdk["drawInt"] = (min, max) => getDefaultSdk().drawInt(min, max);
export const drawBoundaryInt: SavescumSdk["drawBoundaryInt"] = (min, max, extra) =>
  getDefaultSdk().drawBoundaryInt(min, max, extra);
export const drawFloat: SavescumSdk["drawFloat"] = (options) => getDefaultSdk().drawFloat(options);
export const drawAmount: SavescumSdk["drawAmount"] = ((
  options?: Parameters<SavescumSdk["drawAmount"]>[0]
) => getDefaultSdk().drawAmount(options)) as SavescumSdk["drawAmount"];
export const drawString: SavescumSdk["drawString"] = (options) =>
  getDefaultSdk().drawString(options);
export const drawKeyPath: SavescumSdk["drawKeyPath"] = (options) =>
  getDefaultSdk().drawKeyPath(options);
export const drawChoice: SavescumSdk["drawChoice"] = (items) => getDefaultSdk().drawChoice(items);
export const drawWeighted: SavescumSdk["drawWeighted"] = (entries) =>
  getDefaultSdk().drawWeighted(entries);
export const drawArray: SavescumSdk["drawArray"] = (drawItem, options) =>
  getDefaultSdk().drawArray(drawItem, options);
export const eventuallyWithin: SavescumSdk["eventuallyWithin"] = (id, timeoutMs, probe, options) =>
  getDefaultSdk().eventuallyWithin(id, timeoutMs, probe, options);
export const afterHealInvariant: SavescumSdk["afterHealInvariant"] = (id, checkFn, options) =>
  getDefaultSdk().afterHealInvariant(id, checkFn, options);
export const isScopedTransientError: SavescumSdk["isScopedTransientError"] = (err, options) =>
  getDefaultSdk().isScopedTransientError(err, options);
export const swarmProfile: SavescumSdk["swarmProfile"] = (featureCount, minActive) =>
  getDefaultSdk().swarmProfile(featureCount, minActive);
export const swarmFeatures: SavescumSdk["swarmFeatures"] = (features, options) =>
  getDefaultSdk().swarmFeatures(features, options);
export const reportSwarmFeatures: SavescumSdk["reportSwarmFeatures"] = (
  enabled,
  omitted,
  telemetryId
) => getDefaultSdk().reportSwarmFeatures(enabled, omitted, telemetryId);
export const workloadEngine: SavescumSdk["workloadEngine"] = (defaultEngine) =>
  resolveWorkloadEngine(defaultEngine);
export const prepareWorkload: SavescumSdk["prepareWorkload"] = (opts) =>
  getDefaultSdk().prepareWorkload(opts);
export const runWorkload: SavescumSdk["runWorkload"] = <S>(opts: RunWorkloadOptions<S>) =>
  getDefaultSdk().runWorkload(opts);
export const buggify: SavescumSdk["buggify"] = (id, probability) =>
  getDefaultSdk().buggify(id, probability);
export const setupComplete: SavescumSdk["setupComplete"] = () => getDefaultSdk().setupComplete();
/**
 * Asserts a safety invariant that must hold on every evaluation.
 *
 * When writing fault-tolerant driver oracles or triaging failures, follow `docs/driver-oracles.md`:
 * keep ambiguous outcomes indeterminate, postpone verdicts on missing telemetry, and read
 * multi-key invariants from a consistent snapshot.
 */
export const always: SavescumSdk["always"] = (id, ok, detail, options) =>
  getDefaultSdk().always(id, ok, detail, options);
export const alwaysLte: SavescumSdk["alwaysLte"] = (id, left, right, detail, options) =>
  getDefaultSdk().alwaysLte(id, left, right, detail, options);
export const alwaysGte: SavescumSdk["alwaysGte"] = (id, left, right, detail, options) =>
  getDefaultSdk().alwaysGte(id, left, right, detail, options);
export const alwaysSome: SavescumSdk["alwaysSome"] = (id, conditions, detail, options) =>
  getDefaultSdk().alwaysSome(id, conditions, detail, options);
export const sometimes: SavescumSdk["sometimes"] = (id, ok) => getDefaultSdk().sometimes(id, ok);
export const sometimesAll: SavescumSdk["sometimesAll"] = (id, conditions) =>
  getDefaultSdk().sometimesAll(id, conditions);
export const sometimesGte: SavescumSdk["sometimesGte"] = (id, left, right) =>
  getDefaultSdk().sometimesGte(id, left, right);
export const sometimesLte: SavescumSdk["sometimesLte"] = (id, left, right) =>
  getDefaultSdk().sometimesLte(id, left, right);
export const reachable: SavescumSdk["reachable"] = (id) => getDefaultSdk().reachable(id);
export const explore: SavescumSdk["explore"] = (id, key) => getDefaultSdk().explore(id, key);
export const maximize: SavescumSdk["maximize"] = (id, value) => getDefaultSdk().maximize(id, value);
export const minimize: SavescumSdk["minimize"] = (id, value) => getDefaultSdk().minimize(id, value);
export const cov: SavescumSdk["cov"] = (edge) => getDefaultSdk().cov(edge);
export const op: SavescumSdk["op"] = (name, detail) => getDefaultSdk().op(name, detail);
export const kvInvoke: SavescumSdk["kvInvoke"] = (client, id, opKind, key, value, expected) =>
  getDefaultSdk().kvInvoke(client, id, opKind, key, value, expected);
export const kvComplete: SavescumSdk["kvComplete"] = (client, id, outcome, result) =>
  getDefaultSdk().kvComplete(client, id, outcome, result);
export const kvOp: SavescumSdk["kvOp"] = (record) => getDefaultSdk().kvOp(record);
export const txRecord: SavescumSdk["txRecord"] = (txId, status, ops, timestamps) =>
  getDefaultSdk().txRecord(txId, status, ops, timestamps);
export const hostConfig: SavescumSdk["hostConfig"] = () => getDefaultSdk().hostConfig();
export const workloadOpWeights: SavescumSdk["workloadOpWeights"] = () =>
  getDefaultSdk().workloadOpWeights();
export const workloadOpSequence: SavescumSdk["workloadOpSequence"] = () =>
  getDefaultSdk().workloadOpSequence();
export const applyOpWeights: SavescumSdk["applyOpWeights"] = (entries) =>
  getDefaultSdk().applyOpWeights(entries);
export const createOpGuide: SavescumSdk["createOpGuide"] = (options) =>
  getDefaultSdk().createOpGuide(options);
export const faultState: SavescumSdk["faultState"] = () => getDefaultSdk().faultState();
export const wipeRestart: SavescumSdk["wipeRestart"] = (service, options) =>
  getDefaultSdk().wipeRestart(service, options);
export const fault: SavescumSdk["fault"] = (command) => getDefaultSdk().fault(command);
