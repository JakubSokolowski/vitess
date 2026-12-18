import type { AssertionDetail, AssertionOptionInput } from "./types.js";

const MAX_TOKEN_LENGTH = 120;
const MAX_SIGNATURE_LENGTH = 64;
const MAX_DETAIL_LENGTH = 2048;
const MAX_DETAIL_DEPTH = 6;
const TRUNCATED_KEY = "_truncated";
const OMIT = Symbol("omit");
const WIRE_I64_MIN = -(1n << 63n);
const WIRE_I64_MAX = (1n << 63n) - 1n;
const WIRE_I64_UPPER_EXCLUSIVE = 9223372036854775808;
const WIRE_I64_LOWER_INCLUSIVE = -9223372036854775808;

export function toWireI64(value: number): bigint {
  const truncated = Math.trunc(value);
  if (truncated >= WIRE_I64_UPPER_EXCLUSIVE) {
    return WIRE_I64_MAX;
  }
  if (truncated <= WIRE_I64_LOWER_INCLUSIVE) {
    return WIRE_I64_MIN;
  }
  return BigInt(truncated);
}

function sanitizeWireIdentifier(value: string, maxLength: number): string | undefined {
  const cleaned = value
    .replace(/[^A-Za-z0-9_.:/-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (cleaned.length === 0) {
    return undefined;
  }
  const truncated = cleaned.slice(0, maxLength).replace(/_+$/g, "");
  return truncated.length > 0 ? truncated : undefined;
}

export function sanitizeToken(value: string): string {
  return sanitizeWireIdentifier(value, MAX_TOKEN_LENGTH) ?? "empty";
}

export function sanitizeSignature(value: string): string | undefined {
  return sanitizeWireIdentifier(value, MAX_SIGNATURE_LENGTH);
}

export function formatSignatureSuffix(options: AssertionOptionInput | undefined): string {
  if (options === undefined || options === null) {
    return "";
  }
  const raw = typeof options === "string" ? options : options.signature;
  if (typeof raw !== "string") {
    return "";
  }
  const clean = sanitizeSignature(raw);
  return clean === undefined ? "" : ` sig=${clean}`;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeJsonWhitespace(json: string): string {
  return json.replace(/[\s\u0085\u007f-\u009f]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

function encodeJson(value: unknown): string {
  return escapeJsonWhitespace(JSON.stringify(value));
}

function normalizeDetailValue(
  value: unknown,
  depth: number,
  seen: Set<object>
): unknown {
  if (value === undefined) {
    return OMIT;
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return String(value);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return OMIT;
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  if (depth >= MAX_DETAIL_DEPTH) {
    return "[MaxDepth]";
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }

  if (Array.isArray(value) || value instanceof Set) {
    seen.add(value);
    const out: unknown[] = [];
    for (const item of value) {
      const normalized = normalizeDetailValue(item, depth + 1, seen);
      out.push(normalized === OMIT ? null : normalized);
    }
    seen.delete(value);
    return out;
  }

  if (value instanceof Map) {
    seen.add(value);
    const entries: Array<[string, unknown]> = [];
    for (const [k, v] of value.entries()) {
      entries.push([String(k), v]);
    }
    entries.sort(([a], [b]) => compareLex(a, b));
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      const normalized = normalizeDetailValue(v, depth + 1, seen);
      if (normalized !== OMIT) {
        out[k] = normalized;
      }
    }
    seen.delete(value);
    return out;
  }

  if (value instanceof Error) {
    const raw: Record<string, unknown> = {
      name: value.name,
      message: value.message,
    };
    for (const key of Object.keys(value)) {
      raw[key] = (value as unknown as Record<string, unknown>)[key];
    }
    return normalizeRecordEntries(value, raw, depth, seen, false);
  }

  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === "function") {
    seen.add(value);
    try {
      const converted = (maybeToJson as () => unknown).call(value);
      return normalizeDetailValue(converted, depth + 1, seen);
    } catch {
      return "[Unserializable]";
    } finally {
      seen.delete(value);
    }
  }

  return normalizeRecordEntries(value, value as Record<string, unknown>, depth, seen, true);
}

function normalizeRecordEntries(
  tracked: object,
  record: Record<string, unknown>,
  depth: number,
  seen: Set<object>,
  guardGetters: boolean
): Record<string, unknown> {
  seen.add(tracked);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort(compareLex)) {
    let prop: unknown;
    if (guardGetters) {
      try {
        prop = record[key];
      } catch {
        prop = "[Unreadable]";
      }
    } else {
      prop = record[key];
    }
    const normalized = normalizeDetailValue(prop, depth + 1, seen);
    if (normalized !== OMIT) {
      out[key] = normalized;
    }
  }
  seen.delete(tracked);
  return out;
}

function truncateJsonString(raw: string, maxEncodedLen: number): string | null {
  if (maxEncodedLen < 5) {
    return null;
  }
  const chars = Array.from(raw);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const candidate = encodeJson(`${chars.slice(0, mid).join("")}...`);
    if (candidate.length <= maxEncodedLen) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const result = encodeJson(`${chars.slice(0, lo).join("")}...`);
  return result.length <= maxEncodedLen ? result : null;
}

function serializeStructuredDetail(detail: Record<string, unknown>): string | null {
  const normalized = normalizeDetailValue(detail, 0, new Set());
  if (normalized === null || typeof normalized !== "object" || Array.isArray(normalized)) {
    return null;
  }
  const record = normalized as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) {
    return null;
  }

  const full = encodeJson(record);
  if (full.length <= MAX_DETAIL_LENGTH) {
    return full;
  }

  const kept = new Map<string, string>();
  kept.set(TRUNCATED_KEY, "true");
  let currentLen = 2 + encodeJson(TRUNCATED_KEY).length + 1 + 4;
  const skipped: string[] = [];

  for (const key of keys) {
    if (key === TRUNCATED_KEY) {
      continue;
    }
    const encKey = encodeJson(key);
    const encVal = encodeJson(record[key]);
    const delta = 1 + encKey.length + 1 + encVal.length;
    if (currentLen + delta <= MAX_DETAIL_LENGTH) {
      kept.set(key, encVal);
      currentLen += delta;
    } else {
      skipped.push(key);
    }
  }

  for (const key of skipped) {
    const val = record[key];
    if (typeof val !== "string") {
      continue;
    }
    const encKey = encodeJson(key);
    const overhead = 1 + encKey.length + 1;
    const availForVal = MAX_DETAIL_LENGTH - currentLen - overhead;
    if (availForVal < 12) {
      continue;
    }
    const truncatedVal = truncateJsonString(val, availForVal);
    if (truncatedVal !== null) {
      kept.set(key, truncatedVal);
      currentLen += overhead + truncatedVal.length;
    }
  }

  const sortedKeptKeys = Array.from(kept.keys()).sort(compareLex);
  const body = sortedKeptKeys
    .map((key) => `${encodeJson(key)}:${kept.get(key)}`)
    .join(",");
  return `{${body}}`;
}

function isSimpleDetailToken(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_TOKEN_LENGTH &&
    /^[A-Za-z0-9_.:/-]+$/.test(value) &&
    !value.startsWith("_") &&
    !value.endsWith("_")
  );
}

export function formatDetailSuffix(detail: AssertionDetail | undefined): string {
  if (detail === undefined || detail === null) {
    return "";
  }
  if (typeof detail === "string") {
    const trimmed = detail.trim();
    if (trimmed.length === 0) {
      return "";
    }
    if (isSimpleDetailToken(trimmed)) {
      return ` detail=${trimmed}`;
    }
    const serialized = serializeStructuredDetail({ message: trimmed });
    return serialized === null ? "" : ` detail=${serialized}`;
  }
  if (typeof detail === "object") {
    const serialized = serializeStructuredDetail(detail);
    return serialized === null ? "" : ` detail=${serialized}`;
  }
  return "";
}
