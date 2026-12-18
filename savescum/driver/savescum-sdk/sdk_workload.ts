import { sanitizeToken } from "./detail.js";
import { STRING_AMOUNT_EDGE_CASES } from "./sdk_choices.js";
import {
  lookupWorkloadOpWeight,
  readFeatureOverrides,
  readWorkloadOpSequence,
  readWorkloadOpWeights,
} from "./transport.js";
import type {
  AssertionDetail,
  DrawAmountOptions,
  DrawStringOptions,
  HegelGeneratorsLike,
  HegelModuleLike,
  HegelTestCaseLike,
  PreparedWorkload,
  PrepareWorkloadOptions,
  RunWorkloadOptions,
  SwarmFeaturesOptions,
  WorkloadEngine,
  WorkloadInvariant,
  WorkloadRule,
  WorkloadRuleContext,
} from "./types.js";

export interface WorkloadSdk {
  always(id: string, ok: boolean, detail?: AssertionDetail): void;
  explore(id: string, key: string): void;
  op(name: string, detail?: AssertionDetail): void;
  hostConfig(): Record<string, string>;
  drawBool(trueProbability?: number): boolean;
  drawInt(min: number, max: number): number;
  drawChoice<T>(items: readonly T[]): T;
  drawWeighted<T>(entries: ReadonlyArray<readonly [weight: number, value: T]>): T;
  drawString(options?: DrawStringOptions): string;
  drawAmount(options?: DrawAmountOptions): number | string;
  swarmFeatures<T extends string>(
    features: readonly T[],
    options?: SwarmFeaturesOptions
  ): Record<T, boolean>;
  reportSwarmFeatures(
    enabled: readonly string[],
    omitted: readonly string[],
    telemetryId?: string
  ): void;
  flush?: () => Promise<void>;
  pauseFaults?: () => Promise<boolean>;
  unpauseFaults?: () => Promise<boolean>;
}

const HEGEL_DYNAMIC_MODULE = "@hegeldev/hegel";
const HEGEL_DYNAMIC_GENERATORS = "@hegeldev/hegel/generators";

class AssumeRejectedError extends Error {
  constructor() {
    super("workload rule assumption rejected");
  }
}

export function resolveWorkloadEngine(
  defaultEngine: WorkloadEngine = "swarm",
  envValue?: string | null
): WorkloadEngine {
  const raw = (envValue ?? process.env.SAVESCUM_WORKLOAD_ENGINE ?? "").trim().toLowerCase();
  if (raw === "swarm") {
    return "swarm";
  }
  if (raw === "hegel" || raw === "libhegel") {
    return "libhegel";
  }
  return defaultEngine;
}

async function loadHegelModules(
  options?: Pick<PrepareWorkloadOptions, "hegel" | "generators">
): Promise<{ hegel: HegelModuleLike; generators: HegelGeneratorsLike }> {
  if (options?.hegel && options?.generators) {
    return { hegel: options.hegel, generators: options.generators };
  }
  const hegelMod = options?.hegel ?? ((await import(HEGEL_DYNAMIC_MODULE)) as HegelModuleLike);
  const genMod =
    options?.generators ?? ((await import(HEGEL_DYNAMIC_GENERATORS)) as HegelGeneratorsLike);
  return { hegel: hegelMod, generators: genMod };
}

export async function warmupHegelEngine(
  hegel: HegelModuleLike,
  generators: HegelGeneratorsLike
): Promise<string | null> {
  try {
    await hegel.testAsync(
      async (tc) => {
        await hegel.stateful.runAsync(
          tc,
          {
            rules: {
              warmup: async (t: HegelTestCaseLike, s: { n: number }) => {
                s.n += t.draw<number>(generators.integers({ minValue: 1, maxValue: 2 }));
                const flag = t.draw<boolean>(generators.booleans());
                const pick = t.draw<string>(generators.sampledFrom(["a", "b"]));
                if (!flag && pick === "z") {
                  t.assume(false);
                }
              },
              rejected: async (t: HegelTestCaseLike, s: { n: number }) => {
                t.assume(s.n > 100);
              },
            },
          },
          { n: 0 },
          { stepCount: 2 }
        );
      },
      {
        profile: "workload",
        seed: 1,
        testCases: 1,
        unboundedChoices: true,
        database: hegel.Database.disabled,
        phases: [hegel.Phase.Generate],
        verbosity: hegel.Verbosity.Quiet,
      }
    );
    return typeof hegel.engineVersion === "function" ? hegel.engineVersion() : null;
  } catch {
    return null;
  }
}

export async function prepareWorkloadForSdk(
  sdk: WorkloadSdk,
  options: PrepareWorkloadOptions = {}
): Promise<PreparedWorkload> {
  const engine = resolveWorkloadEngine(options.defaultEngine ?? "swarm", options.engine);
  if (engine !== "libhegel") {
    return { engine, hegelVersion: null };
  }
  const { hegel, generators } = await loadHegelModules(options);
  const hegelVersion = await warmupHegelEngine(hegel, generators);
  if (hegelVersion) {
    sdk.explore("hegel_engine", hegelVersion);
  }
  return { engine, hegelVersion, hegel, generators };
}

function createSdkRuleContext(sdk: WorkloadSdk): WorkloadRuleContext {
  return {
    assume(condition: boolean): void {
      if (!condition) {
        throw new AssumeRejectedError();
      }
    },
    op(name: string, detail?: AssertionDetail): void {
      sdk.op(name, detail);
    },
    drawBool(trueProbability?: number): boolean {
      return sdk.drawBool(trueProbability);
    },
    drawInt(min: number, max: number): number {
      return sdk.drawInt(min, max);
    },
    drawChoice<T>(items: readonly T[]): T {
      return sdk.drawChoice(items);
    },
    drawString(options?: DrawStringOptions): string {
      return sdk.drawString(options);
    },
    drawAmount(options?: DrawAmountOptions): number | string {
      return sdk.drawAmount(options);
    },
  };
}

function createHegelRuleContext(
  sdk: WorkloadSdk,
  tc: HegelTestCaseLike,
  gs: HegelGeneratorsLike
): WorkloadRuleContext {
  return {
    tc,
    assume(condition: boolean): void {
      tc.assume(condition);
    },
    op(name: string, detail?: AssertionDetail): void {
      sdk.op(name, detail);
    },
    drawBool(trueProbability?: number): boolean {
      if (trueProbability === undefined || trueProbability === 0.5) {
        return tc.draw(gs.booleans());
      }
      const p = Math.max(0, Math.min(1, trueProbability));
      if (p <= 0) return false;
      if (p >= 1) return true;
      return tc.draw<number>(gs.integers({ minValue: 0, maxValue: 9999 })) < Math.round(p * 10000);
    },
    drawInt(min: number, max: number): number {
      const lo = Math.trunc(min);
      const hi = Math.trunc(max);
      if (lo >= hi) {
        return lo;
      }
      return tc.draw(gs.integers({ minValue: lo, maxValue: hi }));
    },
    drawChoice<T>(items: readonly T[]): T {
      if (items.length === 0) {
        throw new RangeError("drawChoice requires a non-empty array");
      }
      return tc.draw(gs.sampledFrom(items));
    },
    drawString(options?: DrawStringOptions): string {
      if (typeof gs.text === "function") {
        return tc.draw(
          gs.text({
            minSize: options?.minLength ?? 0,
            maxSize: options?.maxLength ?? 16,
          })
        );
      }
      return sdk.drawString(options);
    },
    drawAmount(options?: DrawAmountOptions): number | string {
      if (options?.allowStrings) {
        const mode = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
        if (mode === 0) {
          return tc.draw(gs.sampledFrom(STRING_AMOUNT_EDGE_CASES));
        }
      }
      const min = Math.trunc(options?.min ?? 1);
      const max = Math.trunc(options?.max ?? 200);
      return tc.draw(gs.integers({ minValue: min, maxValue: max }));
    },
  };
}

function normalizeRule<S>(
  rule: WorkloadRule<S> | ((ctx: WorkloadRuleContext, state: S) => void | Promise<void>)
): WorkloadRule<S> {
  return typeof rule === "function" ? { apply: rule } : rule;
}

function normalizeInvariant<S>(
  inv: WorkloadInvariant<S> | ((ctx: WorkloadRuleContext, state: S) => void | Promise<void>)
): WorkloadInvariant<S> {
  return typeof inv === "function" ? { check: inv } : inv;
}

function filterRulesByHostConfig<S>(
  hostCfg: Record<string, string>,
  entries: ReadonlyArray<readonly [string, WorkloadRule<S>]>
): ReadonlyArray<readonly [string, WorkloadRule<S>]> {
  const { disabled, enabled } = readFeatureOverrides(hostCfg);
  if (disabled.size === 0 && enabled.size === 0) {
    return entries;
  }
  const filtered = entries.filter(([name]) => {
    const clean = sanitizeToken(name);
    if (enabled.size > 0 && !enabled.has(name) && !enabled.has(clean)) {
      return false;
    }
    if (disabled.has(name) || disabled.has(clean)) {
      return false;
    }
    return true;
  });
  return filtered.length > 0 ? filtered : entries;
}

function findMatchingEntry<S>(
  entries: ReadonlyArray<readonly [string, WorkloadRule<S>]>,
  target: string
): readonly [string, WorkloadRule<S>] | undefined {
  for (const entry of entries) {
    if (entry[0] === target) {
      return entry;
    }
  }
  const cleanTarget = sanitizeToken(target);
  for (const entry of entries) {
    if (sanitizeToken(entry[0]) === cleanTarget) {
      return entry;
    }
  }
  return undefined;
}

function findMatchingPoolEntry<S>(
  pool: ReadonlyArray<readonly [number, readonly [string, WorkloadRule<S>]]>,
  target: string
): readonly [string, WorkloadRule<S>] | undefined {
  for (const [, entry] of pool) {
    if (entry[0] === target) {
      return entry;
    }
  }
  const cleanTarget = sanitizeToken(target);
  for (const [, entry] of pool) {
    if (sanitizeToken(entry[0]) === cleanTarget) {
      return entry;
    }
  }
  return undefined;
}

async function runInvariantCheck<S>(
  sdk: WorkloadSdk,
  invName: string,
  inv: WorkloadInvariant<S>,
  ctx: WorkloadRuleContext,
  state: S,
  rethrowInvariantErrors: boolean | undefined
): Promise<void> {
  const shouldPause = Boolean(inv.pauseFaults && sdk.pauseFaults && sdk.unpauseFaults);
  if (shouldPause) {
    try {
      await sdk.pauseFaults!();
    } catch {
      // Best-effort fault pause before running the invariant check.
    }
  }
  try {
    await inv.check(ctx, state);
  } catch (err) {
    sdk.always(invName, false, err instanceof Error ? err.message : String(err));
    if (rethrowInvariantErrors) {
      throw err;
    }
  } finally {
    if (shouldPause) {
      try {
        await sdk.flush?.();
      } catch {
        // Best-effort flush before unpausing faults.
      }
      try {
        await sdk.unpauseFaults!();
      } catch {
        // Best-effort unpause so invariant errors are never masked.
      }
    }
  }
}

export async function runWorkloadForSdk<S>(
  sdk: WorkloadSdk,
  options: RunWorkloadOptions<S>
): Promise<void> {
  const engine =
    options.prepared?.engine ??
    resolveWorkloadEngine(options.defaultEngine ?? "swarm", options.engine);
  sdk.explore("workload_engine", engine);

  const hostCfg = sdk.hostConfig();
  const opWeights = readWorkloadOpWeights(hostCfg);
  const opSequence = readWorkloadOpSequence(hostCfg);

  const allRuleEntries = Object.entries(options.rules).map(
    ([name, raw]) => [name, normalizeRule(raw)] as const
  );
  if (allRuleEntries.length === 0) {
    throw new RangeError("runWorkload requires at least one rule");
  }
  const ruleEntries = filterRulesByHostConfig(hostCfg, allRuleEntries);
  const invariantEntries = Object.entries(options.invariants ?? {}).map(
    ([name, raw]) => [name, normalizeInvariant(raw)] as const
  );

  const hasGuidedWeights = ruleEntries.some(
    ([name]) => lookupWorkloadOpWeight(opWeights, name) !== undefined
  );
  if (hasGuidedWeights) {
    sdk.explore("workload_op_guided", "weights");
  }

  if (engine === "libhegel") {
    const loaded =
      options.prepared?.hegel && options.prepared?.generators
        ? { hegel: options.prepared.hegel, generators: options.prepared.generators }
        : await loadHegelModules(options);
    const { hegel, generators } = loaded;
    const stepCount = Math.max(1, Math.trunc(options.stepCount ?? 2000));
    const maxEpisodes = options.maxEpisodes ?? Number.POSITIVE_INFINITY;
    const allRuleNames = allRuleEntries.map(([name]) => name);

    let episode = 0;
    while (episode < maxEpisodes) {
      episode += 1;
      const seenRules = new Set<string>();
      let stepsInEpisode = 0;
      let reportedMidEpisode = false;

      const reportObservedFeatures = (): void => {
        const enabled = allRuleNames.filter((n) => seenRules.has(n));
        const omitted = allRuleNames.filter((n) => !seenRules.has(n));
        sdk.reportSwarmFeatures(enabled, omitted);
      };

      const hegelRules: Record<
        string,
        { apply: (tc: HegelTestCaseLike, state: S) => Promise<void>; weight?: number }
      > = {};
      for (const [name, rule] of ruleEntries) {
        hegelRules[name] = {
          weight: lookupWorkloadOpWeight(opWeights, name) ?? rule.weight,
          apply: async (tc: HegelTestCaseLike, state: S) => {
            if (rule.when && !rule.when(state)) {
              tc.assume(false);
              return;
            }
            const ctx = createHegelRuleContext(sdk, tc, generators);
            sdk.op(name);
            await rule.apply(ctx, state);
            seenRules.add(name);
            stepsInEpisode += 1;
            if (!reportedMidEpisode && stepsInEpisode >= 24) {
              reportedMidEpisode = true;
              reportObservedFeatures();
            }
          },
        };
      }

      const hegelInvariants: Record<
        string,
        {
          check: (tc: HegelTestCaseLike, state: S) => Promise<void>;
          alwaysCheck?: boolean;
          pauseFaults?: boolean;
        }
      > = {};
      for (const [name, inv] of invariantEntries) {
        hegelInvariants[name] = {
          alwaysCheck: inv.alwaysCheck,
          pauseFaults: inv.pauseFaults,
          check: async (tc: HegelTestCaseLike, state: S) => {
            const ctx = createHegelRuleContext(sdk, tc, generators);
            await runInvariantCheck(sdk, name, inv, ctx, state, options.rethrowInvariantErrors);
          },
        };
      }

      await hegel.testAsync(
        async (tc) => {
          const state = options.initialState();
          await hegel.stateful.runAsync(
            tc,
            { rules: hegelRules, invariants: hegelInvariants },
            state,
            { stepCount }
          );
          reportObservedFeatures();
        },
        {
          profile: "workload",
          testCases: 1,
          unboundedChoices: true,
          phases: [hegel.Phase.Generate],
          verbosity: hegel.Verbosity.Quiet,
        }
      );
    }
    return;
  }

  // "swarm" (per-run feature omission via sdk.swarmFeatures)
  const ruleEntryNames = new Set(ruleEntries.map(([name]) => name));
  const guidedRuleNames = new Set<string>();
  for (const [name] of ruleEntries) {
    if (lookupWorkloadOpWeight(opWeights, name) !== undefined) {
      guidedRuleNames.add(name);
    }
  }
  let hasGuidedSequence = false;
  for (const target of opSequence) {
    const matched = findMatchingEntry(ruleEntries, target);
    if (matched) {
      guidedRuleNames.add(matched[0]);
      hasGuidedSequence = true;
    }
  }
  if (hasGuidedSequence) {
    sdk.explore("workload_op_guided", "sequence");
  }

  const probabilities: Record<string, number> = {};
  for (const [name, rule] of allRuleEntries) {
    if (rule.probability !== undefined) {
      probabilities[name] = rule.probability;
    }
  }
  const mask = sdk.swarmFeatures(
    allRuleEntries.map(([name]) => name),
    { minActive: 1, allOnProbability: 0.1, probabilities }
  );
  const picked = allRuleEntries.filter(
    ([name]) => mask[name] || (ruleEntryNames.has(name) && guidedRuleNames.has(name))
  );
  const activeRuleEntries = picked.length > 0 ? picked : ruleEntries;
  for (const [name] of activeRuleEntries) {
    if (!mask[name]) {
      sdk.explore("swarm_feature_on", name);
    }
  }

  const ctx = createSdkRuleContext(sdk);
  const state = options.initialState();
  const maxSteps =
    options.maxEpisodes !== undefined
      ? Math.max(1, Math.trunc(options.maxEpisodes * (options.stepCount ?? 200)))
      : Number.POSITIVE_INFINITY;

  const applicablePool = (
    entries: ReadonlyArray<readonly [string, WorkloadRule<S>]>
  ): ReadonlyArray<readonly [number, readonly [string, WorkloadRule<S>]]> => {
    const out: Array<readonly [number, readonly [string, WorkloadRule<S>]]> = [];
    for (const entry of entries) {
      const [name, rule] = entry;
      if (!rule.when || rule.when(state)) {
        const weight = lookupWorkloadOpWeight(opWeights, name) ?? rule.weight ?? 1;
        out.push([weight, entry] as const);
      }
    }
    return out;
  };

  const activeRuleNames = new Set(activeRuleEntries.map(([name]) => name));
  let step = 0;
  let consecutiveRejects = 0;
  const maxConsecutiveRejects = Math.max(64, activeRuleEntries.length * 16);
  let seqIndex = 0;
  let seqMisses = 0;
  const maxSeqMisses = 3;
  let deferredRuleName: string | null = null;

  while (step < maxSteps) {
    let pool =
      consecutiveRejects >= maxConsecutiveRejects
        ? applicablePool(ruleEntries)
        : applicablePool(activeRuleEntries);
    if (pool.length === 0) {
      pool = applicablePool(ruleEntries);
    }
    if (pool.length === 0) {
      break;
    }

    let chosen: readonly [string, WorkloadRule<S>] | undefined;
    let usedGuidedSequence = false;

    if (deferredRuleName === null && seqIndex < opSequence.length) {
      while (seqIndex < opSequence.length) {
        const target = opSequence[seqIndex]!;
        if (!findMatchingEntry(ruleEntries, target)) {
          seqIndex += 1;
          seqMisses = 0;
          continue;
        }
        const matchedInPool = findMatchingPoolEntry(pool, target);
        if (matchedInPool) {
          chosen = matchedInPool;
          usedGuidedSequence = true;
          break;
        }
        seqMisses += 1;
        if (seqMisses >= maxSeqMisses) {
          seqIndex += 1;
          seqMisses = 0;
          continue;
        }
        break;
      }
    }

    if (!chosen) {
      if (deferredRuleName !== null) {
        const altPool = pool.filter(([, [name]]) => name !== deferredRuleName);
        chosen = sdk.drawWeighted(altPool.length > 0 ? altPool : pool);
      } else {
        chosen = sdk.drawWeighted(pool);
      }
    }

    const [ruleName, rule] = chosen;
    try {
      if (!activeRuleNames.has(ruleName)) {
        activeRuleNames.add(ruleName);
        sdk.explore("swarm_feature_on", ruleName);
      }
      sdk.op(ruleName);
      await rule.apply(ctx, state);
      consecutiveRejects = 0;
      deferredRuleName = null;
      if (usedGuidedSequence) {
        seqIndex += 1;
        seqMisses = 0;
      }
    } catch (err) {
      if (err instanceof AssumeRejectedError) {
        consecutiveRejects += 1;
        if (usedGuidedSequence) {
          seqMisses += 1;
          if (seqMisses >= maxSeqMisses) {
            seqIndex += 1;
            seqMisses = 0;
            deferredRuleName = null;
          } else {
            deferredRuleName = ruleName;
          }
        }
        if (consecutiveRejects > maxConsecutiveRejects * 2) {
          break;
        }
        continue;
      }
      throw err;
    }
    step += 1;
    for (const [invName, inv] of invariantEntries) {
      if (inv.alwaysCheck || step % 5 === 0) {
        await runInvariantCheck(sdk, invName, inv, ctx, state, options.rethrowInvariantErrors);
      }
    }
  }
}
