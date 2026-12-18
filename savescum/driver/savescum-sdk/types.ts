export type AssertionDetail = string | Record<string, unknown>;

export interface AssertionOptions {
  signature?: string;
}

export type AssertionOptionInput = AssertionOptions | string;

export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: { cancel?: () => Promise<unknown> } | null;
  json?(): Promise<unknown>;
  text?(): Promise<string>;
}

export type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<FetchResponseLike>;

export interface FaultState {
  readonly available: boolean;
  readonly active: Readonly<Record<string, readonly string[]>>;
  readonly everInjectedMap: Readonly<Record<string, readonly string[]>>;
  readonly globalActive: readonly string[];
  readonly globalEverInjected: readonly string[];
  isActive(service: string, kind?: string): boolean;
  everInjected(service: string, kind?: string): boolean;
  anyEverInjected(kind: string): boolean;
}

export interface SdkOptions {
  channelPath?: string | null;
  choicePath?: string | null;
  faultRngPath?: string | null;
  configPath?: string | null;
  bridgeUrl?: string | null;
  bridgeTimeoutMs?: number;
  urandomPath?: string | null;
  createChannel?: boolean;
  fetchImpl?: FetchLike;
}

export interface DrawFloatOptions {
  min?: number;
  max?: number;
  allowNan?: boolean;
  allowInfinity?: boolean;
  allowNegativeZero?: boolean;
}

export interface DrawStringOptions {
  minLength?: number;
  maxLength?: number;
  alphabet?: string;
  allowEdgeCases?: boolean;
}

export interface DrawAmountOptions {
  min?: number;
  max?: number;
  decimals?: number;
  allowStrings?: boolean;
  allowEdgeCases?: boolean;
}

export interface DrawArrayOptions {
  minLength?: number;
  maxLength?: number;
}

export interface DrawBoundaryIntOptions {
  outOfRangeValues?: readonly number[];
  outOfRangeProbability?: number;
}

export interface DrawKeyPathOptions {
  prefix?: string;
  segments?: readonly string[];
  minDepth?: number;
  maxDepth?: number;
  allowTrailingSlash?: boolean;
  allowTrailingNull?: boolean;
  allowMetacharacters?: boolean;
}

export interface EventuallyWithinOptions {
  pollIntervalMs?: number;
  detail?: AssertionDetail;
  signature?: string;
}

export interface AfterHealInvariantOptions {
  settleMs?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  heal?: boolean;
  detail?: AssertionDetail;
  signature?: string;
  faultControlPath?: string | null;
}

export interface WipeRestartOptions {
  faultControlPath?: string | null;
}

export type KvOpKind = "get" | "put" | "delete" | "cas";

export type KvOpOutcome =
  | "ok"
  | "not_found"
  | "deleted"
  | "false"
  | "timeout"
  | "info"
  | "fail";

export interface KvOpRecord {
  client?: string;
  id?: string;
  op: KvOpKind;
  key: string;
  value?: string | number | boolean | null;
  expected?: string | number | boolean | null;
  outcome?: KvOpOutcome;
  swapped?: boolean;
  existed?: boolean;
  invoke?: number;
  complete?: number;
}

export interface KvCompleteResult {
  value?: string | number | boolean | null;
  found?: boolean;
  existed?: boolean;
  swapped?: boolean;
}

export type TxOpEntry =
  | readonly ["append" | "a", string, string | number]
  | readonly ["r" | "read_list", string, readonly (string | number)[]]
  | readonly ["write" | "w", string, string | number]
  | readonly ["read", string, string | number | null];

export interface ScopedErrorRule {
  when: boolean;
  patterns: readonly string[];
  codes?: readonly (number | string)[];
}

export interface ScopedErrorOptions {
  basePatterns?: readonly string[];
  baseCodes?: readonly (number | string)[];
  scoped?: readonly ScopedErrorRule[];
}

export interface SwarmFeaturesOptions {
  minActive?: number;
  defaultProbability?: number;
  allOnProbability?: number;
  probabilities?: Readonly<Record<string, number>>;
  telemetryId?: string;
}

export type WorkloadEngine = "swarm" | "libhegel";

export interface WorkloadOpGuideOptions {
  maxMisses?: number;
}

export interface WorkloadOpGuide {
  nextOp<T extends string>(available: readonly T[]): T | null;
  readonly remaining: number;
  readonly exhausted: boolean;
  reset(): void;
}

export interface HegelTestCaseLike {
  draw<T>(generator: unknown): T;
  assume(condition: boolean): void;
}

export interface HegelGeneratorsLike {
  integers(options?: { minValue?: number; maxValue?: number }): unknown;
  booleans(): unknown;
  sampledFrom<T>(elements: readonly T[]): unknown;
  text?(options?: { minSize?: number; maxSize?: number }): unknown;
}

export interface HegelModuleLike {
  engineVersion?: () => string;
  Database: { disabled: unknown };
  Phase: { Generate: unknown };
  Verbosity: { Quiet: unknown };
  test(fn: (tc: HegelTestCaseLike) => void, settings?: Record<string, unknown>): void;
  testAsync(
    fn: (tc: HegelTestCaseLike) => Promise<void>,
    settings?: Record<string, unknown>
  ): Promise<void>;
  stateful: {
    run<S>(
      tc: HegelTestCaseLike,
      machine: Record<string, unknown>,
      state: S,
      options?: { stepCount?: number }
    ): void;
    runAsync<S>(
      tc: HegelTestCaseLike,
      machine: Record<string, unknown>,
      state: S,
      options?: { stepCount?: number }
    ): Promise<void>;
  };
}

export interface WorkloadRuleContext {
  readonly tc?: HegelTestCaseLike;
  assume(condition: boolean): void;
  op(name: string, detail?: AssertionDetail): void;
  drawBool(trueProbability?: number): boolean;
  drawInt(min: number, max: number): number;
  drawChoice<T>(items: readonly T[]): T;
  drawString(options?: DrawStringOptions): string;
  drawAmount(options?: DrawAmountOptions): number | string;
}

export interface WorkloadRule<S> {
  apply: (ctx: WorkloadRuleContext, state: S) => void | Promise<void>;
  when?: (state: S) => boolean;
  weight?: number;
  probability?: number;
}

export interface WorkloadInvariant<S> {
  check: (ctx: WorkloadRuleContext, state: S) => void | Promise<void>;
  alwaysCheck?: boolean;
  pauseFaults?: boolean;
}

export interface PrepareWorkloadOptions {
  engine?: WorkloadEngine;
  defaultEngine?: WorkloadEngine;
  hegel?: HegelModuleLike;
  generators?: HegelGeneratorsLike;
}

export interface PreparedWorkload {
  readonly engine: WorkloadEngine;
  readonly hegelVersion: string | null;
  readonly hegel?: HegelModuleLike;
  readonly generators?: HegelGeneratorsLike;
}

export type WorkloadRuleFn<S> = (ctx: WorkloadRuleContext, state: S) => void | Promise<void>;

export interface RunWorkloadOptions<S> {
  engine?: WorkloadEngine;
  defaultEngine?: WorkloadEngine;
  prepared?: PreparedWorkload;
  hegel?: HegelModuleLike;
  generators?: HegelGeneratorsLike;
  initialState: () => S;
  rules: Readonly<Record<string, WorkloadRule<S> | WorkloadRuleFn<S>>>;
  invariants?: Readonly<Record<string, WorkloadInvariant<S> | WorkloadRuleFn<S>>>;
  stepCount?: number;
  maxEpisodes?: number;
  rethrowInvariantErrors?: boolean;
}

export interface RunWorkloadFn {
  <S>(
    opts: Omit<RunWorkloadOptions<S>, "rules"> & {
      rules: Readonly<Record<string, WorkloadRule<S>>>;
    }
  ): Promise<void>;
  <S, R extends Readonly<Record<string, { apply: unknown } | ((...args: never[]) => unknown)>>>(
    opts: Omit<RunWorkloadOptions<S>, "rules"> & {
      rules: R & {
        [K in keyof R]: R[K] extends (...args: never[]) => unknown
          ? WorkloadRuleFn<S>
          : WorkloadRule<S>;
      };
    }
  ): Promise<void>;
  <S>(opts: RunWorkloadOptions<S>): Promise<void>;
}
