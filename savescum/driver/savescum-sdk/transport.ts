import * as fs from "node:fs";
import { sanitizeToken } from "./detail.js";
import type { FetchLike, SdkOptions } from "./types.js";

const DEFAULT_CHANNEL_PATH = "/dev/savescum";
const DEFAULT_CHOICE_PATH = "/dev/savescum-choice";
const DEFAULT_FAULT_RNG_PATH = "/dev/savescum-fault-rng";
const DEFAULT_CONFIG_PATH = "/dev/savescum-config";
const DEFAULT_URANDOM_PATH = "/dev/urandom";
const DEFAULT_BRIDGE_TIMEOUT_MS = 5000;
const MAX_HOST_CONFIG_BYTES = 65536;
const MAX_WORKLOAD_OP_WEIGHT = 10000;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface FeatureOverrides {
  disabled: Set<string>;
  enabled: Set<string>;
}

export interface BuggifyOverrides {
  disabled: Set<string>;
  enabled: Set<string>;
  suppressAll: boolean;
}

function parseFeatureOverrideList(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) {
    return out;
  }
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      out.add(trimmed);
      out.add(sanitizeToken(trimmed));
    }
  }
  return out;
}

export function readFeatureOverrides(cfg: Record<string, string>): FeatureOverrides {
  return {
    disabled: parseFeatureOverrideList(
      cfg.disable_features ?? process.env.SAVESCUM_DISABLE_FEATURES
    ),
    enabled: parseFeatureOverrideList(cfg.enable_features ?? process.env.SAVESCUM_ENABLE_FEATURES),
  };
}

function isTruthyConfigValue(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on";
}

export function readBuggifyOverrides(cfg: Record<string, string>): BuggifyOverrides {
  return {
    disabled: parseFeatureOverrideList(
      cfg.buggify_disable ?? process.env.SAVESCUM_BUGGIFY_DISABLE
    ),
    enabled: parseFeatureOverrideList(cfg.buggify_enable ?? process.env.SAVESCUM_BUGGIFY_ENABLE),
    suppressAll: isTruthyConfigValue(cfg.fault_suppress_all),
  };
}

export function readWorkloadOpWeights(hostConfig: Record<string, string>): Record<string, number> {
  const raw = hostConfig.workload_op_weights;
  const out: Record<string, number> = {};
  if (!raw) {
    return out;
  }
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const colon = trimmed.lastIndexOf(":");
    if (colon <= 0) {
      continue;
    }
    const name = trimmed.slice(0, colon).trim();
    const weightRaw = trimmed.slice(colon + 1).trim();
    if (name.length === 0 || !/^\d+$/.test(weightRaw)) {
      continue;
    }
    const weight = Number(weightRaw);
    if (!Number.isSafeInteger(weight) || weight < 1 || weight > MAX_WORKLOAD_OP_WEIGHT) {
      continue;
    }
    if (FORBIDDEN_RECORD_KEYS.has(name)) {
      continue;
    }
    out[name] = weight;
    const clean = sanitizeToken(name);
    if (
      clean !== name &&
      !FORBIDDEN_RECORD_KEYS.has(clean) &&
      !Object.prototype.hasOwnProperty.call(out, clean)
    ) {
      out[clean] = weight;
    }
  }
  return out;
}

export function lookupWorkloadOpWeight(
  weights: Readonly<Record<string, number>>,
  opName: string
): number | undefined {
  if (Object.prototype.hasOwnProperty.call(weights, opName)) {
    return weights[opName];
  }
  const clean = sanitizeToken(opName);
  if (Object.prototype.hasOwnProperty.call(weights, clean)) {
    return weights[clean];
  }
  return undefined;
}

export function readWorkloadOpSequence(hostConfig: Record<string, string>): string[] {
  const raw = hostConfig.workload_op_sequence;
  if (!raw) {
    return [];
  }
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      out.push(trimmed);
    }
  }
  return out;
}

function tryOpen(path: string, flags: number): number | null {
  try {
    return fs.openSync(path, flags, 0o666);
  } catch {
    return null;
  }
}

function parseHostConfigText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key.length > 0) {
      out[key] = value;
    }
  }
  return out;
}

function normalizeBridgeUrl(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

export interface SdkTransport {
  isActive(): boolean;
  emitLine(line: string, preferBridge?: boolean): void;
  flush(): Promise<void>;
  close(): void;
  randomU32(): number;
  faultRandomU32(): number;
  readHostConfig(): Record<string, string>;
  readBuggifyOverrides(): BuggifyOverrides;
  queryBridgeJson(path: string): Promise<unknown | null>;
  postBridge(path: string, body?: string): Promise<boolean>;
}

export function createTransport(options: SdkOptions): SdkTransport {
  const envChannel = process.env.SAVESCUM_CHANNEL_PATH?.trim() || null;
  const resolvedChannelPath =
    options.channelPath === undefined
      ? (envChannel ?? DEFAULT_CHANNEL_PATH)
      : options.channelPath;
  const shouldCreateChannel =
    options.createChannel ??
    (options.channelPath !== undefined
      ? options.channelPath !== null && options.channelPath !== DEFAULT_CHANNEL_PATH
      : envChannel !== null && envChannel !== DEFAULT_CHANNEL_PATH);
  const channelFlags = shouldCreateChannel
    ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND
    : fs.constants.O_WRONLY;

  let channelFd =
    resolvedChannelPath !== null ? tryOpen(resolvedChannelPath, channelFlags) : null;

  const bridgeUrl =
    options.bridgeUrl === undefined
      ? normalizeBridgeUrl(process.env.SAVESCUM_BRIDGE_URL)
      : normalizeBridgeUrl(options.bridgeUrl);
  const bridgeTimeoutMs =
    typeof options.bridgeTimeoutMs === "number" &&
    Number.isFinite(options.bridgeTimeoutMs) &&
    options.bridgeTimeoutMs > 0
      ? Math.trunc(options.bridgeTimeoutMs)
      : DEFAULT_BRIDGE_TIMEOUT_MS;

  const envChoice = process.env.SAVESCUM_CHOICE_PATH?.trim() || null;
  const explicitUrandom = options.urandomPath !== undefined;
  let randomFd: number | null = null;
  if (options.choicePath !== undefined) {
    if (options.choicePath !== null) {
      randomFd = tryOpen(options.choicePath, fs.constants.O_RDONLY);
    }
  } else if (!explicitUrandom) {
    const choiceCandidate = envChoice ?? DEFAULT_CHOICE_PATH;
    randomFd = tryOpen(choiceCandidate, fs.constants.O_RDONLY);
  }
  if (randomFd === null) {
    const resolvedUrandomPath =
      options.urandomPath === undefined ? DEFAULT_URANDOM_PATH : options.urandomPath;
    if (resolvedUrandomPath !== null) {
      randomFd = tryOpen(resolvedUrandomPath, fs.constants.O_RDONLY);
    }
  }

  const envFaultRng = process.env.SAVESCUM_FAULT_RNG_PATH?.trim() || null;
  const resolvedFaultRngPath =
    options.faultRngPath === undefined
      ? (envFaultRng ?? DEFAULT_FAULT_RNG_PATH)
      : options.faultRngPath;
  let faultRngFd =
    resolvedFaultRngPath !== null ? tryOpen(resolvedFaultRngPath, fs.constants.O_RDONLY) : null;

  const envConfig = process.env.SAVESCUM_CONFIG_PATH?.trim() || null;
  const resolvedConfigPath =
    options.configPath === undefined ? (envConfig ?? DEFAULT_CONFIG_PATH) : options.configPath;
  let configFd =
    resolvedConfigPath !== null ? tryOpen(resolvedConfigPath, fs.constants.O_RDONLY) : null;

  const fetchFn: FetchLike | null =
    options.fetchImpl ??
    (typeof globalThis.fetch === "function"
      ? (input, init) => (globalThis.fetch as unknown as FetchLike)(input, init)
      : null);

  const randBuf = Buffer.allocUnsafe(4);
  const configBuf = Buffer.allocUnsafe(MAX_HOST_CONFIG_BYTES);
  const emptyBuf = Buffer.alloc(0);
  let lastConfigBytes: Buffer | null = null;
  let cachedHostConfig: Record<string, string> = {};
  let cachedBuggifyEnvDisable: string | undefined;
  let cachedBuggifyEnvEnable: string | undefined;
  let cachedBuggifyOverrides: BuggifyOverrides | null = null;
  let pendingBridge: Promise<void> = Promise.resolve();
  let closed = false;

  function isActive(): boolean {
    return !closed && (channelFd !== null || bridgeUrl !== null);
  }

  function readConfigRawSlice(): Buffer {
    if (closed || resolvedConfigPath === null) {
      return emptyBuf;
    }
    if (configFd !== null) {
      try {
        let total = 0;
        while (total < configBuf.length) {
          const n = fs.readSync(configFd, configBuf, total, configBuf.length - total, total);
          if (n <= 0) {
            break;
          }
          total += n;
        }
        return total === 0 ? emptyBuf : configBuf.subarray(0, total);
      } catch {
        return emptyBuf;
      }
    }
    try {
      return fs.readFileSync(resolvedConfigPath);
    } catch {
      return emptyBuf;
    }
  }

  function refreshHostConfig(): Record<string, string> {
    const raw = readConfigRawSlice();
    if (
      lastConfigBytes !== null &&
      lastConfigBytes.length === raw.length &&
      lastConfigBytes.equals(raw)
    ) {
      return cachedHostConfig;
    }
    lastConfigBytes = raw.length === 0 ? emptyBuf : Buffer.from(raw);
    cachedHostConfig = raw.length === 0 ? {} : parseHostConfigText(raw.toString("utf8"));
    cachedBuggifyOverrides = null;
    return cachedHostConfig;
  }

  function readHostConfig(): Record<string, string> {
    return { ...refreshHostConfig() };
  }

  function readCachedBuggifyOverrides(): BuggifyOverrides {
    const cfg = refreshHostConfig();
    const envDisable = process.env.SAVESCUM_BUGGIFY_DISABLE;
    const envEnable = process.env.SAVESCUM_BUGGIFY_ENABLE;
    if (
      cachedBuggifyOverrides !== null &&
      envDisable === cachedBuggifyEnvDisable &&
      envEnable === cachedBuggifyEnvEnable
    ) {
      return cachedBuggifyOverrides;
    }
    cachedBuggifyEnvDisable = envDisable;
    cachedBuggifyEnvEnable = envEnable;
    cachedBuggifyOverrides = readBuggifyOverrides(cfg);
    return cachedBuggifyOverrides;
  }

  function writeChannelSync(line: string): void {
    if (channelFd === null) {
      return;
    }
    try {
      fs.writeSync(channelFd, `${line}\n`);
    } catch {
      // Never crash the program under test if the channel disappears.
    }
  }

  function bridgeEndpoint(path: string): string {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    return `${bridgeUrl}${normalizedPath}`;
  }

  function createBridgeSignal(): AbortSignal | undefined {
    return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(bridgeTimeoutMs)
      : undefined;
  }

  async function cancelResponseBody(response: {
    body?: { cancel?: () => Promise<unknown> } | null;
  }): Promise<void> {
    if (response.body && typeof response.body.cancel === "function") {
      await response.body.cancel().catch(() => {});
    }
  }

  function postToBridge(line: string): void {
    if (closed || !bridgeUrl) {
      return;
    }
    if (!fetchFn) {
      writeChannelSync(line);
      return;
    }
    const url = bridgeEndpoint("/sdk");
    pendingBridge = pendingBridge
      .then(async () => {
        if (closed) {
          return;
        }
        try {
          const signal = createBridgeSignal();
          const response = await fetchFn(url, {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: `${line}\n`,
            ...(signal ? { signal } : {}),
          });
          await cancelResponseBody(response);
          if (!response.ok) {
            throw new Error(`bridge returned HTTP ${response.status}`);
          }
        } catch {
          writeChannelSync(line);
        }
      })
      .catch(() => {});
  }

  function emitLine(line: string, preferBridge = false): void {
    if (closed) {
      return;
    }
    if (preferBridge && bridgeUrl) {
      postToBridge(line);
      return;
    }
    if (channelFd !== null) {
      writeChannelSync(line);
      return;
    }
    if (bridgeUrl) {
      postToBridge(line);
    }
  }

  async function flush(): Promise<void> {
    await pendingBridge;
  }

  function closeFd(fd: number | null): null {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore already-closed descriptors.
      }
    }
    return null;
  }

  function close(): void {
    closed = true;
    channelFd = closeFd(channelFd);
    randomFd = closeFd(randomFd);
    faultRngFd = closeFd(faultRngFd);
    configFd = closeFd(configFd);
    lastConfigBytes = null;
    cachedHostConfig = {};
    cachedBuggifyOverrides = null;
  }

  function readU32FromFd(fd: number | null): number | null {
    if (fd === null) {
      return null;
    }
    let offset = 0;
    try {
      while (offset < 4) {
        const n = fs.readSync(fd, randBuf, offset, 4 - offset, null);
        if (n <= 0) {
          break;
        }
        offset += n;
      }
    } catch {
      offset = 0;
    }
    return offset === 4 ? randBuf.readUInt32LE(0) : null;
  }

  function randomU32(): number {
    return readU32FromFd(randomFd) ?? Math.floor(Math.random() * 0x1_0000_0000) >>> 0;
  }

  function faultRandomU32(): number {
    return readU32FromFd(faultRngFd) ?? randomU32();
  }

  async function queryBridgeJson(path: string): Promise<unknown | null> {
    if (closed || !bridgeUrl || !fetchFn) {
      return null;
    }
    const url = bridgeEndpoint(path);
    try {
      const signal = createBridgeSignal();
      const response = await fetchFn(url, {
        method: "GET",
        headers: {},
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) {
        await cancelResponseBody(response);
        return null;
      }
      if (typeof response.json === "function") {
        return await response.json();
      }
      if (typeof response.text === "function") {
        const text = await response.text();
        return text.length > 0 ? (JSON.parse(text) as unknown) : null;
      }
      await cancelResponseBody(response);
      return null;
    } catch {
      return null;
    }
  }

  async function postBridge(path: string, body = ""): Promise<boolean> {
    if (closed || !bridgeUrl || !fetchFn) {
      return false;
    }
    const url = bridgeEndpoint(path);
    try {
      const signal = createBridgeSignal();
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body,
        ...(signal ? { signal } : {}),
      });
      await cancelResponseBody(response);
      return response.ok;
    } catch {
      return false;
    }
  }

  return {
    isActive,
    emitLine,
    flush,
    close,
    randomU32,
    faultRandomU32,
    readHostConfig,
    readBuggifyOverrides: readCachedBuggifyOverrides,
    queryBridgeJson,
    postBridge,
  };
}
