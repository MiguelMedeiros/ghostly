import { fromBase64, utf8Decode } from "./bytes";
import { parseRelayPayload, RELAY_PAYLOAD_MAX_BYTES, type SignedPacket } from "./pkarr";

/** Maximum number of keys coalesced into one `POST <relay>/batch` request. */
export const BATCH_MAX_KEYS = 64;
/** How long a relay's batch capability (`supported` or `unsupported`) is cached before re-checking. */
export const BATCH_CAPABILITY_TTL_MS = 60 * 60_000;
/** Default coalescing window in ms: 0 flushes on the next microtask with zero timer delay. */
export const BATCH_WINDOW_MS = 0;
/** Per-key response byte budget: a 1,072-byte payload encodes to 1,432 base64 bytes plus key and JSON framing. */
export const BATCH_PER_KEY_MAX_BYTES = 2_048;
/** Fixed envelope byte budget for a batch JSON response. */
export const BATCH_RESPONSE_OVERHEAD_BYTES = 4_096;
/** HTTP statuses showing a relay does not implement `POST /batch` and should fall back to `GET /<key>`. */
export const BATCH_UNSUPPORTED_STATUSES = [404, 405, 501] as const;
/** Allowed per-key error codes in `POST <relay>/batch` `errors` maps; any other relay-supplied text maps to `upstream_error`. */
export const BATCH_ERROR_CODES = new Set([
  "upstream_overloaded",
  "upstream_circuit_open",
  "upstream_unavailable",
]);

const MAX_PACKET_BASE64_LENGTH = Math.ceil(RELAY_PAYLOAD_MAX_BYTES / 3) * 4;
const STANDARD_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export type BatchCapabilityState = "supported" | "unsupported" | "unknown";

export type BatchKeyResult =
  | { kind: "packet"; packet: SignedPacket }
  | { kind: "missing" }
  | { kind: "error"; code: string }
  | { kind: "invalid" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/** Maximum response size accepted for a batch of `keyCount` keys (`readRelayBody`). */
export function batchResponseMaxBytes(keyCount: number): number {
  return BATCH_RESPONSE_OVERHEAD_BYTES + Math.max(1, keyCount) * BATCH_PER_KEY_MAX_BYTES;
}

/** Whether `status` on `POST <relay>/batch` means the relay only supports single `GET /<key>`. */
export function isBatchUnsupportedStatus(status: number): boolean {
  return (BATCH_UNSUPPORTED_STATUSES as readonly number[]).includes(status);
}

/**
 * Encodes a batch GET request body for `POST <relay>/batch`:
 * `{"keys":["<z32>",...]}`.
 */
export function encodeBatchRequest(keys: readonly string[]): string {
  return JSON.stringify({ keys });
}

/**
 * Parses and verifies a `POST <relay>/batch` JSON response body:
 * `{"packets":{"<z32>":"<base64>"|null,...},"errors":{"<z32>":"<code>",...}}` (`errors` optional).
 *
 * Throws on malformed JSON or an invalid outer envelope (so the caller treats the relay response as failed).
 * Inside a valid envelope, each requested key is verified independently with `parseRelayPayload`:
 * a key listed in `errors` yields `error` (never misread as `missing`), a missing or `null` entry in `packets`
 * yields `missing`, a forged/corrupt entry yields `invalid` without poisoning valid siblings, and extra
 * unrequested keys are ignored.
 */
export function parseBatchResponse(keys: readonly string[], body: Uint8Array): Map<string, BatchKeyResult> {
  const parsed: unknown = JSON.parse(utf8Decode(body));
  if (!isPlainObject(parsed) || !hasOwn(parsed, "packets") || !isPlainObject(parsed.packets)) {
    throw new Error("Malformed batch response");
  }
  const packets = parsed.packets;
  const errors = hasOwn(parsed, "errors") && isPlainObject(parsed.errors) ? parsed.errors : null;
  const results = new Map<string, BatchKeyResult>();
  for (const key of keys) {
    if (errors && hasOwn(errors, key)) {
      const rawErr = errors[key];
      const code = typeof rawErr === "string" && BATCH_ERROR_CODES.has(rawErr) ? rawErr : "upstream_error";
      results.set(key, { kind: "error", code });
      continue;
    }
    if (!hasOwn(packets, key) || packets[key] === null) {
      results.set(key, { kind: "missing" });
      continue;
    }
    const raw = packets[key];
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PACKET_BASE64_LENGTH || raw.length % 4 === 1 || !STANDARD_BASE64.test(raw)) {
      results.set(key, { kind: "invalid" });
      continue;
    }
    try {
      const bytes = fromBase64(raw);
      results.set(key, { kind: "packet", packet: parseRelayPayload(key, bytes) });
    } catch {
      results.set(key, { kind: "invalid" });
    }
  }
  return results;
}

/**
 * Extracts a server-advertised `maxBatchKeys` cap from a `400`/`413` `POST /batch` error body
 * (for example `{"error":"Batch size must be between 1 and 2"}` or `{"maxBatchKeys":2}`), or `null` when absent.
 */
export function parseBatchMaxKeysError(body: Uint8Array | undefined): number | null {
  if (!body || body.byteLength === 0) return null;
  try {
    const parsed: unknown = JSON.parse(utf8Decode(body));
    if (!isPlainObject(parsed)) return null;
    if (typeof parsed.maxBatchKeys === "number" && Number.isInteger(parsed.maxBatchKeys) && parsed.maxBatchKeys >= 1) {
      return parsed.maxBatchKeys;
    }
    if (typeof parsed.error === "string") {
      const match = /between 1 and (\d+)\b/i.exec(parsed.error) ?? /at most (\d+) keys\b/i.exec(parsed.error);
      if (match) {
        const cap = Number(match[1]);
        if (Number.isInteger(cap) && cap >= 1) return cap;
      }
    }
  } catch {
    // Non-JSON error bodies carry no structured cap.
  }
  return null;
}

/**
 * Whether a `400` `POST /batch` body says one of the batch's keys is not a valid public key (`{"error":"Invalid public
 * key"}`, as the self-hosted relay answers a well-formed key off the Ed25519 curve): an answer about that key, not about
 * the relay's batch or its cap.
 */
export function isBatchKeyRefusal(body: Uint8Array | undefined): boolean {
  if (!body || body.byteLength === 0) return false;
  try {
    const parsed: unknown = JSON.parse(utf8Decode(body));
    return isPlainObject(parsed) && typeof parsed.error === "string" && /^invalid public key$/i.test(parsed.error.trim());
  } catch {
    return false;
  }
}

interface CapabilityEntry {
  supported: boolean;
  maxKeys?: number;
  /** When the learned cap lapses: a later successful batch keeps the cap but not past the TTL it was learned with. */
  maxKeysUntil?: number;
  recordedAt: number;
  expiresAt: number;
}

/**
 * Per-relay batch capability cache with TTL and optional learned `maxBatchKeys` cap.
 * Handles backward clock jumps safely by expiring entries recorded after `now`.
 */
export class BatchCapabilityCache {
  private readonly entries = new Map<string, CapabilityEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs = BATCH_CAPABILITY_TTL_MS) {
    this.ttlMs = Math.max(0, ttlMs);
  }

  get(relay: string, now = Date.now()): BatchCapabilityState {
    const entry = this.entries.get(relay);
    if (!entry) return "unknown";
    if (now >= entry.expiresAt || now < entry.recordedAt) {
      this.entries.delete(relay);
      return "unknown";
    }
    return entry.supported ? "supported" : "unsupported";
  }

  maxKeys(relay: string, now = Date.now()): number | undefined {
    const entry = this.entries.get(relay);
    if (!entry) return undefined;
    if (now >= entry.expiresAt || now < entry.recordedAt) {
      this.entries.delete(relay);
      return undefined;
    }
    if (!entry.supported || entry.maxKeysUntil === undefined || now >= entry.maxKeysUntil) return undefined;
    return entry.maxKeys;
  }

  mark(relay: string, supported: boolean, now = Date.now(), maxKeys?: number): void {
    if (this.ttlMs === 0) return;
    const prev = this.entries.get(relay);
    const prevValid = !!prev && now >= prev.recordedAt && now < prev.expiresAt;
    const kept = !supported ? undefined
      : maxKeys !== undefined ? { maxKeys, maxKeysUntil: now + this.ttlMs }
      : prevValid && prev.maxKeys !== undefined && prev.maxKeysUntil !== undefined && now < prev.maxKeysUntil
        ? { maxKeys: prev.maxKeys, maxKeysUntil: prev.maxKeysUntil }
        : undefined;
    this.entries.set(relay, {
      supported,
      ...kept,
      recordedAt: now,
      expiresAt: now + this.ttlMs,
    });
  }

  clear(): void {
    this.entries.clear();
  }

  prune(keep: ReadonlySet<string>): void {
    for (const relay of this.entries.keys()) {
      if (!keep.has(relay)) this.entries.delete(relay);
    }
  }
}
