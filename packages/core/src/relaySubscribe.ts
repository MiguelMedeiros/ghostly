import { ed25519 } from "@noble/curves/ed25519.js";
import { fromZ32, isZ32Key, toBase64, utf8Decode } from "./bytes";
import { parseRelayPayload, PKARR_FUTURE_SKEW_MS, RELAY_PAYLOAD_MAX_BYTES, type SignedPacket } from "./pkarr";
import { DEFAULT_RELAYS, normalizeRelayUrl } from "./relay";

/** Smallest valid signed Pkarr relay payload: 64B signature + 8B timestamp + 12B DNS header (84 bytes). */
export const RELAY_PAYLOAD_MIN_BYTES = 64 + 8 + 12;
/** Default maximum subscribed z-base-32 keys per push connection (`DEFAULT_LIMITS.maxKeysPerConnection` in pkarr-relay). */
export const PUSH_MAX_KEYS_PER_CONNECTION = 256;
/** Default TTL (1 hour) for caching a relay's push capability or non-push fallback status. */
export const PUSH_CAPABILITY_TTL_MS = 60 * 60_000;
/** Default coalescing window in ms for `watch`/`unwatch` updates (0 = microtask batching). */
export const PUSH_COALESCE_MS = 0;
/** Default WebSocket / SSE handshake timeout in ms before falling back or reconnecting. */
export const PUSH_CONNECT_TIMEOUT_MS = 5_000;
/** Default client WebSocket `{"op":"ping"}` interval in ms (matches pkarr-relay `DEFAULT_LIMITS.pingMs`). */
export const PUSH_PING_INTERVAL_MS = 30_000;
/** Default stream liveness timeout in ms (2.5x the 30s relay keepalive interval) before reconnecting a silent stream. */
export const PUSH_IDLE_TIMEOUT_MS = 75_000;
/**
 * How long a WebSocket stream kept across a return to the app (`networkChanged({ returned: true })`) has to answer the
 * ping sent then before it is taken as dead: one whose path died silently meanwhile (no close) looked up for a minute.
 */
export const PUSH_RETURN_PONG_TIMEOUT_MS = 5_000;
/**
 * How often a relay writes its keepalive comment on an SSE stream (pkarr-relay `DEFAULT_LIMITS.pingMs`). An SSE stream
 * kept across a return cannot be pinged: it has until this past its last byte, plus `PUSH_RETURN_PONG_TIMEOUT_MS`, and
 * at least `PUSH_RETURN_PONG_TIMEOUT_MS` from the return, to deliver a byte before it is taken as dead.
 */
export const PUSH_SSE_KEEPALIVE_MS = 30_000;
/** Initial reconnect delay in ms before jittered exponential backoff. */
export const PUSH_RECONNECT_BASE_MS = 500;
/** Maximum reconnect backoff cap in ms before jitter. */
export const PUSH_RECONNECT_MAX_MS = 30_000;
/** Minimum continuous connected duration in ms before resetting reconnect backoff (`conn.attempt = 0`). */
export const PUSH_HEALTHY_SESSION_MS = 30_000;
/**
 * WebSocket `subscribe` frames one connection sends at once; past them, one a second (`PUSH_SUBSCRIBE_GAP_MS`) with
 * every key added meanwhile. At most 70 in a minute: pkarr-relay refuses those past 120 (`DEFAULT_LIMITS.wsOpsPerMinute`).
 */
export const PUSH_SUBSCRIBE_BURST = 10;
export const PUSH_SUBSCRIBE_GAP_MS = 1_000;
/**
 * An SSE stream carries its keys in its URL: keys watched later open it again, with every key added meanwhile, no
 * sooner than this after its last opening. Each opening is one of the relay's connects (30 a minute from one address,
 * `DEFAULT_LIMITS.connectsPerMinutePerIp`) and brings every key's snapshot again: 40 chats starting 100 ms apart opened
 * it 31 times, took 505 snapshot frames for 40 keys, and the relay refused the stream for a minute.
 */
export const PUSH_SSE_REOPEN_GAP_MS = 5_000;
/** Maximum invalid packet or signature frames accepted per push connection within `PUSH_INVALID_FRAME_WINDOW_MS`. */
export const MAX_INVALID_FRAMES_PER_CONN = 5;
/** Sliding window in ms for counting invalid inbound frames on a push connection before reconnecting with backoff. */
export const PUSH_INVALID_FRAME_WINDOW_MS = 60_000;
/** Default per-connection Ed25519 signature verification burst capacity (covers a full 256-key initial snapshot plus live updates). */
export const PUSH_VERIFY_BURST_PER_CONN = 512;
/** Default sustained per-connection Ed25519 signature verifications per second. */
export const PUSH_VERIFY_RATE_PER_SEC = 512;
/** Default per-connection inbound message/event burst capacity before reconnecting with backoff. */
export const PUSH_FRAME_BURST_PER_CONN = 1_024;
/** Default sustained per-connection inbound messages/events processed per second. */
export const PUSH_FRAME_RATE_PER_SEC = 1_024;
/** Default per-connection inbound byte burst capacity (covers a 256-key initial snapshot plus live updates). */
export const PUSH_MAX_INBOUND_BURST_BYTES = 512 * 1024;
/** Default sustained per-connection inbound byte refill rate per second. */
export const PUSH_MAX_INBOUND_BYTES_PER_SEC = 64 * 1024;
/** Consecutive WebSocket connection budget trips before demoting the relay transport to SSE for its capability TTL. */
export const PUSH_WS_BUDGET_TRIPS_BEFORE_SSE = 2;
/** Maximum incoming WebSocket text frame or SSE event size in bytes (matches pkarr-relay `wsMaxPayloadBytes`). */
export const PUSH_MAX_FRAME_BYTES = 32 * 1024;
/** Maximum buffered incomplete SSE line bytes (after draining complete lines) before aborting an oversize stream. */
const MAX_SSE_BUFFER_BYTES = 64 * 1024;
/** Slice size when decoding SSE byte chunks so large multi-event snapshot bursts drain incrementally. */
const SSE_DECODE_SLICE_BYTES = 32 * 1024;
/** Maximum distinct z-base-32 keys retained in the monotonic `seq` high-water table across unwatch/rewatch cycles. */
const MAX_TRACKED_SEQS = 4_096;
/** Maximum base64 length accepted before decoding (`ceil((1072 + 16) / 3) * 4 = 1452`), so oversize packets report `packet_size`. */
const MAX_PACKET_BASE64_CHECK = Math.ceil((RELAY_PAYLOAD_MAX_BYTES + 16) / 3) * 4;
const MAX_UINT64 = (1n << 64n) - 1n;
const CANONICAL_UINT64 = /^(?:0|[1-9]\d{0,19})$/;
const BASE64_ANY = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** HTTP statuses indicating a relay does not implement `GET /subscribe` push streaming. */
export const PUSH_UNSUPPORTED_STATUSES = [404, 405, 501, 426] as const;

export type PushCapabilityState = "ws" | "sse" | "unsupported" | "unknown";
export type RelayPushTransportKind = "ws" | "sse";
export type RelayPushConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "unsupported" | "closed";

export interface RelayPushDeliveryMeta {
  readonly relay: string;
  readonly transport: RelayPushTransportKind;
  readonly raw: Uint8Array;
}

export type RelayPushCallback = (packet: SignedPacket, meta: RelayPushDeliveryMeta) => void;

export interface WatchKeyOptions {
  /** Highest verified `seq` already known by the caller for this key; pushed packets `<= knownSeq` are dropped. */
  knownSeq?: bigint;
}

export interface RelayPushStateEvent {
  readonly relay: string;
  readonly state: RelayPushConnectionState;
  readonly transport: RelayPushTransportKind | null;
}

/** Minimal WebSocket contract compatible with browser `WebSocket`, Node global `WebSocket`, and `ws`. */
export interface RelayWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
}

export interface RelayPushSubscriberOptions {
  relays?: readonly string[];
  maxKeysPerConnection?: number;
  coalesceMs?: number;
  capabilityTtlMs?: number;
  connectTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Minimum continuous connected duration in ms before resetting reconnect backoff (`PUSH_HEALTHY_SESSION_MS` = 30s). */
  healthySessionMs?: number;
  futureSkewMs?: number;
  /** Client WebSocket `{"op":"ping"}` interval in ms (`PUSH_PING_INTERVAL_MS` = 30s by default; `0` disables). */
  pingIntervalMs?: number;
  /** Stream idle timeout in ms on WebSocket and SSE (`PUSH_IDLE_TIMEOUT_MS` = 75s by default; `0` disables). */
  idleTimeoutMs?: number;
  /** How long a stream kept across a return has to answer its ping (`PUSH_RETURN_PONG_TIMEOUT_MS` = 5s). */
  returnPongTimeoutMs?: number;
  /** Least time between two openings of an SSE stream for keys watched later (`PUSH_SSE_REOPEN_GAP_MS` = 5s). */
  sseReopenGapMs?: number;
  /** Maximum invalid inbound frames per connection within `invalidFrameWindowMs` (`MAX_INVALID_FRAMES_PER_CONN` = 5). */
  maxInvalidFramesPerConn?: number;
  /** Sliding window in ms for counting invalid inbound frames (`PUSH_INVALID_FRAME_WINDOW_MS` = 60s). */
  invalidFrameWindowMs?: number;
  /** Per-connection signature verification burst token capacity (`PUSH_VERIFY_BURST_PER_CONN` = 512). */
  verifyBurstPerConn?: number;
  /** Sustained per-connection signature verifications per second (`PUSH_VERIFY_RATE_PER_SEC` = 512). */
  verifyRatePerSec?: number;
  /** Per-connection inbound frame burst token capacity (`PUSH_FRAME_BURST_PER_CONN` = 1,024). */
  frameBurstPerConn?: number;
  /** Sustained per-connection inbound frames per second (`PUSH_FRAME_RATE_PER_SEC` = 1,024). */
  frameRatePerSec?: number;
  /** Per-connection inbound byte burst token capacity (`PUSH_MAX_INBOUND_BURST_BYTES` = 512 KiB). */
  maxInboundBurstBytes?: number;
  /** Sustained per-connection inbound bytes per second (`PUSH_MAX_INBOUND_BYTES_PER_SEC` = 64 KiB/s). */
  maxInboundBytesPerSec?: number;
  /** Custom WebSocket factory; pass `null` to disable WebSocket and use SSE directly. */
  createWebSocket?: ((url: string) => RelayWebSocketLike) | null;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  onRelayState?: (event: RelayPushStateEvent) => void;
  /** Returns remaining circuit-breaker hold duration in ms (`> 0` while `relay` is tripped open). */
  blockedFor?: (relay: string) => number;
}

/** Whether `status` on `/subscribe` indicates a standard Pkarr relay without push support. */
export function isPushUnsupportedStatus(status: number): boolean {
  return (PUSH_UNSUPPORTED_STATUSES as readonly number[]).includes(status);
}

/** Builds the `ws:` or `wss:` `/subscribe` URL for a normalized HTTP(S) relay base URL. */
export function toRelayWebSocketUrl(relayUrl: string): string {
  const normalized = normalizeRelayUrl(relayUrl);
  if (!normalized) throw new Error(`Invalid relay URL: ${relayUrl}`);
  const wsBase = normalized.startsWith("https://")
    ? `wss://${normalized.slice("https://".length)}`
    : `ws://${normalized.slice("http://".length)}`;
  return `${wsBase}/subscribe`;
}

/** Builds the `GET <relay>/subscribe?keys=...` SSE URL for a normalized HTTP(S) relay base URL. */
export function toRelaySseUrl(relayUrl: string, keys: readonly string[], initial = true): string {
  const normalized = normalizeRelayUrl(relayUrl);
  if (!normalized) throw new Error(`Invalid relay URL: ${relayUrl}`);
  const suffix = initial ? "" : "&initial=0";
  return `${normalized}/subscribe?keys=${keys.join(",")}${suffix}`;
}

export function encodeSubscribeFrame(keys: readonly string[], initial = true): string {
  return JSON.stringify({ op: "subscribe", keys, initial });
}

export function encodeUnsubscribeFrame(keys: readonly string[]): string {
  return JSON.stringify({ op: "unsubscribe", keys });
}

export function encodePingFrame(): string {
  return JSON.stringify({ op: "ping" });
}

function unrefTimer(timer: unknown): void {
  const handle = timer as { unref?: () => void } | null;
  if (handle && typeof handle === "object" && typeof handle.unref === "function") {
    handle.unref();
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utf8ByteLength(str: string): number {
  let bytes = str.length;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) {
      bytes += 1;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 2;
        i++;
      } else {
        bytes += 2;
      }
    } else {
      bytes += 2;
    }
  }
  return bytes;
}

function nonTextFrameByteLength(data: unknown): number | null {
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.size;
  return null;
}

function parseCanonicalUint64(value: unknown): bigint | null {
  if (typeof value !== "string" || !CANONICAL_UINT64.test(value)) return null;
  const n = BigInt(value);
  return n >= 0n && n <= MAX_UINT64 ? n : null;
}

function decodeStrictBase64(raw: unknown): Uint8Array | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PACKET_BASE64_CHECK) {
    return null;
  }
  if (!BASE64_ANY.test(raw)) return null;
  let normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
  const rem = normalized.length % 4;
  if (rem === 1) return null;
  if (rem > 0) normalized += "=".repeat(4 - rem);
  let binary: string;
  try {
    binary = atob(normalized);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (toBase64(bytes) !== normalized) return null;
  return bytes;
}

interface PushCapabilityEntry {
  mode: Exclude<PushCapabilityState, "unknown">;
  recordedAt: number;
  expiresAt: number;
}

/** Per-relay push capability cache with TTL and backward-clock-jump protection. */
export class PushCapabilityCache {
  private readonly entries = new Map<string, PushCapabilityEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs = PUSH_CAPABILITY_TTL_MS) {
    this.ttlMs = Math.max(0, ttlMs);
  }

  get(relay: string, now = Date.now()): PushCapabilityState {
    const entry = this.entries.get(relay);
    if (!entry) return "unknown";
    if (now >= entry.expiresAt || now < entry.recordedAt) {
      this.entries.delete(relay);
      return "unknown";
    }
    return entry.mode;
  }

  remainingMs(relay: string, now = Date.now()): number | null {
    const entry = this.entries.get(relay);
    if (!entry) return null;
    if (now >= entry.expiresAt || now < entry.recordedAt) {
      this.entries.delete(relay);
      return null;
    }
    return entry.expiresAt - now;
  }

  mark(relay: string, mode: Exclude<PushCapabilityState, "unknown">, now = Date.now()): void {
    if (this.ttlMs === 0) return;
    this.entries.set(relay, { mode, recordedAt: now, expiresAt: now + this.ttlMs });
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

export interface VerifyPushFrameInput {
  readonly key: unknown;
  readonly seq: unknown;
  readonly packet: unknown;
  readonly watchedKeys: ReadonlySet<string> | ReadonlyMap<string, unknown>;
  readonly highestSeq?: bigint;
  readonly nowMs?: number;
  readonly futureSkewMs?: number;
  /** Optional per-connection verification budget gate invoked right before Ed25519 verification. */
  readonly allowVerify?: () => boolean;
}

export type VerifyPushFrameResult =
  | { ok: true; key: string; packet: SignedPacket; raw: Uint8Array }
  | {
      ok: false;
      reason:
        | "invalid_key"
        | "unsubscribed_key"
        | "invalid_seq"
        | "invalid_packet"
        | "packet_size"
        | "seq_mismatch"
        | "future_skew"
        | "stale_seq"
        | "verify_budget"
        | "invalid_signature";
    };

const pushableKeys = new Map<string, boolean>();
const PUSHABLE_KEYS_MAX = 4_096;

/** Whether a relay takes `pubKeyZ32` in a `subscribe`: a canonical Ed25519 point (y < p) not of small order. */
function isPushableKey(pubKeyZ32: string): boolean {
  let fit = pushableKeys.get(pubKeyZ32);
  if (fit === undefined) {
    try { fit = !ed25519.Point.fromBytes(fromZ32(pubKeyZ32), false).isSmallOrder(); } catch { fit = false; }
    if (pushableKeys.size >= PUSHABLE_KEYS_MAX) pushableKeys.clear();
    pushableKeys.set(pubKeyZ32, fit);
  }
  return fit;
}

/**
 * Validates an incoming untrusted push update payload before delivery:
 * canonical 52-char z-base-32 key, active subscription membership, canonical u64 `seq`,
 * BEP44 size bounds (84..1,072 bytes), envelope-to-payload `seq` match, future-skew bound,
 * strict monotonic `seq > highestSeq` guard, and Ed25519 signature + DNS TXT verification.
 */
export function verifyPushUpdate(input: VerifyPushFrameInput): VerifyPushFrameResult {
  const {
    key,
    seq,
    packet,
    watchedKeys,
    highestSeq,
    nowMs = Date.now(),
    futureSkewMs = PKARR_FUTURE_SKEW_MS,
    allowVerify,
  } = input;
  if (!isZ32Key(key)) return { ok: false, reason: "invalid_key" };
  if (!watchedKeys.has(key)) return { ok: false, reason: "unsubscribed_key" };

  const envelopeSeq = parseCanonicalUint64(seq);
  if (envelopeSeq === null) return { ok: false, reason: "invalid_seq" };

  const raw = decodeStrictBase64(packet);
  if (!raw) return { ok: false, reason: "invalid_packet" };
  if (raw.length < RELAY_PAYLOAD_MIN_BYTES || raw.length > RELAY_PAYLOAD_MAX_BYTES) {
    return { ok: false, reason: "packet_size" };
  }

  const payloadSeq = new DataView(raw.buffer, raw.byteOffset + 64, 8).getBigUint64(0);
  if (envelopeSeq !== payloadSeq) return { ok: false, reason: "seq_mismatch" };

  const maxAllowedSeq = BigInt(nowMs + Math.max(0, futureSkewMs)) * 1000n;
  if (payloadSeq > maxAllowedSeq) return { ok: false, reason: "future_skew" };

  if (highestSeq !== undefined && payloadSeq <= highestSeq) {
    return { ok: false, reason: "stale_seq" };
  }

  if (allowVerify && !allowVerify()) {
    return { ok: false, reason: "verify_budget" };
  }

  try {
    const verified = parseRelayPayload(key, raw);
    return { ok: true, key, packet: verified, raw };
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
}

interface TokenBucketState {
  tokens: number;
  lastRefillMs: number;
}

function takeTokens(bucket: TokenBucketState, burst: number, ratePerSec: number, nowMs: number, cost = 1): boolean {
  if (burst <= 0 || ratePerSec <= 0) return true;
  if (nowMs > bucket.lastRefillMs) {
    const elapsedSec = (nowMs - bucket.lastRefillMs) / 1000;
    bucket.tokens = Math.min(burst, bucket.tokens + elapsedSec * ratePerSec);
    bucket.lastRefillMs = nowMs;
  } else if (nowMs < bucket.lastRefillMs) {
    bucket.lastRefillMs = nowMs;
  }
  if (cost <= 0) return true;
  if (bucket.tokens < cost) return false;
  bucket.tokens -= cost;
  return true;
}

interface RelayConn {
  readonly relay: string;
  state: RelayPushConnectionState;
  transport: RelayPushTransportKind | null;
  ws: RelayWebSocketLike | null;
  wsOpened: boolean;
  sseAbort: AbortController | null;
  /** Keys confirmed subscribed by the relay on the current active stream. */
  readonly syncedKeys: Set<string>;
  /** FIFO queue of in-flight WebSocket `subscribe` key batches awaiting `subscribed` or `error`. */
  pendingSubscribes: string[][];
  /** When each `subscribe` frame went on the current socket, the last minute's (`PUSH_SUBSCRIBE_BURST`). */
  subscribesSentAt: number[];
  /** When this SSE stream was last asked for (`PUSH_SSE_REOPEN_GAP_MS`). */
  sseOpenedAt: number;
  /** Timestamps of invalid frames received on the current connection within `invalidFrameWindowMs`. */
  invalidFramesAt: number[];
  /** Per-connection inbound frame rate token bucket. */
  frameBucket: TokenBucketState;
  /** Per-relay inbound byte rate token bucket (retained across reconnects). */
  byteBucket: TokenBucketState;
  /** Per-connection signature verification rate token bucket. */
  verifyBucket: TokenBucketState;
  /** True after closing due to connection validation or rate limits so `attempt` escalates across reconnects. */
  budgetTripped: boolean;
  /** Consecutive WebSocket connection budget trips since the last healthy session or `networkChanged()`. */
  wsBudgetTrips: number;
  connectTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  subscribeRetryTimer: ReturnType<typeof setTimeout> | null;
  unsupportedTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /**
   * The wait for an answer to the ping sent at a return to the app (`PUSH_RETURN_PONG_TIMEOUT_MS`), or on SSE for any
   * byte by the keepalive's turn (`PUSH_SSE_KEEPALIVE_MS`).
   */
  returnPongTimer: ReturnType<typeof setTimeout> | null;
  /** When the current SSE stream opened or last delivered a byte, keepalive comments included. */
  sseLastByteAt: number;
  cleanSessionTimer: ReturnType<typeof setTimeout> | null;
  awaitingPong: boolean;
  /** `{"op":"ping"}` frames sent and `pong` frames heard on the current socket: a pong answers the ping of its rank. */
  pingsSent: number;
  pongsSeen: number;
  attempt: number;
  subscribeAttempt: number;
  serverMaxKeys: number | null;
  generation: number;
}

/**
 * Client-side multiplexed Pkarr relay push subscriber (`GET /subscribe` over WebSocket with SSE fallback).
 *
 * Multiplexes up to `maxKeysPerConnection` watched z-base-32 keys onto a single persistent stream per push-capable
 * relay, coalesces dynamic `watch`/`unwatch` changes, verifies every pushed packet cryptographically, enforces a
 * strict per-key monotonic `seq` guard, and caches non-push relays (`404`/`405`/`501`/`426`) without tripping breakers.
 */
export class RelayPushSubscriber {
  /** @internal Total characters scanned by `findLineBreak`, used by tests to assert `O(n)` SSE line assembly without wall-clock flakes. */
  static sseLineScanChars = 0;

  private relays: string[] = [];
  private readonly watched = new Map<string, Set<RelayPushCallback>>();
  private readonly highestSeq = new Map<string, bigint>();
  private readonly connections = new Map<string, RelayConn>();
  private readonly capability: PushCapabilityCache;
  private readonly capabilityTtlMs: number;
  private readonly maxKeysPerConnection: number;
  private readonly coalesceMs: number;
  private readonly connectTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly healthySessionMs: number;
  private readonly futureSkewMs: number;
  private readonly pingIntervalMs: number;
  private readonly idleTimeoutMs: number;
  private readonly returnPongTimeoutMs: number;
  private readonly sseReopenGapMs: number;
  private readonly maxInvalidFramesPerConn: number;
  private readonly invalidFrameWindowMs: number;
  private readonly verifyBurstPerConn: number;
  private readonly verifyRatePerSec: number;
  private readonly frameBurstPerConn: number;
  private readonly frameRatePerSec: number;
  private readonly maxInboundBurstBytes: number;
  private readonly maxInboundBytesPerSec: number;
  private readonly createWebSocket: ((url: string) => RelayWebSocketLike) | null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly onRelayState?: (event: RelayPushStateEvent) => void;
  private readonly blockedFor?: (relay: string) => number;
  private syncScheduled = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(options: RelayPushSubscriberOptions = {}) {
    this.maxKeysPerConnection = Math.max(1, Math.floor(options.maxKeysPerConnection ?? PUSH_MAX_KEYS_PER_CONNECTION));
    this.coalesceMs = Math.max(0, options.coalesceMs ?? PUSH_COALESCE_MS);
    this.capabilityTtlMs = Math.max(0, options.capabilityTtlMs ?? PUSH_CAPABILITY_TTL_MS);
    this.connectTimeoutMs = Math.max(50, options.connectTimeoutMs ?? PUSH_CONNECT_TIMEOUT_MS);
    this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? PUSH_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? PUSH_RECONNECT_MAX_MS);
    this.healthySessionMs = Math.max(0, options.healthySessionMs ?? PUSH_HEALTHY_SESSION_MS);
    this.futureSkewMs = Math.max(0, options.futureSkewMs ?? PKARR_FUTURE_SKEW_MS);
    this.pingIntervalMs = Math.max(0, options.pingIntervalMs ?? PUSH_PING_INTERVAL_MS);
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? PUSH_IDLE_TIMEOUT_MS);
    this.returnPongTimeoutMs = Math.max(1, options.returnPongTimeoutMs ?? PUSH_RETURN_PONG_TIMEOUT_MS);
    this.sseReopenGapMs = Math.max(0, options.sseReopenGapMs ?? PUSH_SSE_REOPEN_GAP_MS);
    this.maxInvalidFramesPerConn = Math.max(
      1,
      Math.floor(options.maxInvalidFramesPerConn ?? MAX_INVALID_FRAMES_PER_CONN),
    );
    this.invalidFrameWindowMs = Math.max(1_000, options.invalidFrameWindowMs ?? PUSH_INVALID_FRAME_WINDOW_MS);
    const defaultVerifyBurst = Math.max(PUSH_VERIFY_BURST_PER_CONN, this.maxKeysPerConnection * 2);
    this.verifyBurstPerConn = Math.max(1, Math.floor(options.verifyBurstPerConn ?? defaultVerifyBurst));
    this.verifyRatePerSec = Math.max(1, options.verifyRatePerSec ?? PUSH_VERIFY_RATE_PER_SEC);
    const defaultFrameBurst = Math.max(PUSH_FRAME_BURST_PER_CONN, this.verifyBurstPerConn * 2);
    this.frameBurstPerConn = Math.max(1, Math.floor(options.frameBurstPerConn ?? defaultFrameBurst));
    this.frameRatePerSec = Math.max(1, options.frameRatePerSec ?? PUSH_FRAME_RATE_PER_SEC);
    const defaultByteBurst = Math.max(PUSH_MAX_INBOUND_BURST_BYTES, this.maxKeysPerConnection * 2_048);
    this.maxInboundBurstBytes = Math.max(1, Math.floor(options.maxInboundBurstBytes ?? defaultByteBurst));
    this.maxInboundBytesPerSec = Math.max(1, options.maxInboundBytesPerSec ?? PUSH_MAX_INBOUND_BYTES_PER_SEC);
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.capability = new PushCapabilityCache(this.capabilityTtlMs);
    this.fetchFn = options.fetch ?? ((...args) => fetch(...args));
    this.createWebSocket = options.createWebSocket === undefined
      ? (typeof globalThis.WebSocket === "function" ? (url) => new globalThis.WebSocket(url) as RelayWebSocketLike : null)
      : options.createWebSocket;
    this.onRelayState = options.onRelayState;
    this.blockedFor = options.blockedFor;
    this.setRelays(options.relays ?? DEFAULT_RELAYS);
  }

  /** Updates the active relay list, closing removed relays and opening newly added ones as needed. */
  setRelays(relays: readonly string[]): void {
    const normalized = [...new Set(relays.map(normalizeRelayUrl).filter((r): r is string => r !== null))];
    const keep = new Set(normalized);
    this.relays = normalized;
    this.capability.prune(keep);
    for (const [relay, conn] of this.connections) {
      if (!keep.has(relay)) {
        this.teardownConn(conn, "closed");
        this.connections.delete(relay);
      }
    }
    if (!this.closed && this.watched.size > 0) {
      this.scheduleSync();
    }
  }

  /** Cached push support state for `relay` (`ws`, `sse`, `unsupported`, or `unknown`). */
  pushSupport(relay: string): PushCapabilityState {
    const normalized = normalizeRelayUrl(relay);
    return normalized ? this.capability.get(normalized, this.now()) : "unknown";
  }

  /** Whether `pubKeyZ32` is currently watched and confirmed subscribed on at least one live push connection. */
  isPushed(pubKeyZ32: string): boolean {
    if (!this.watched.has(pubKeyZ32)) return false;
    for (const conn of this.connections.values()) {
      if (conn.state === "connected" && conn.syncedKeys.has(pubKeyZ32)) return true;
    }
    return false;
  }

  /** Whether `pubKeyZ32` is currently watched and confirmed subscribed on `relay`'s live push connection. */
  isPushedOn(relay: string, pubKeyZ32: string): boolean {
    if (!this.watched.has(pubKeyZ32)) return false;
    let conn = this.connections.get(relay);
    if (!conn) {
      const normalized = normalizeRelayUrl(relay);
      if (!normalized) return false;
      conn = this.connections.get(normalized);
    }
    return !!conn && conn.state === "connected" && conn.syncedKeys.has(pubKeyZ32);
  }

  /** Highest verified `seq` seen (or seeded) for `pubKeyZ32`, if any. */
  highestVerifiedSeq(pubKeyZ32: string): bigint | undefined {
    return this.highestSeq.get(pubKeyZ32);
  }

  /** Number of distinct z-base-32 keys currently watched. */
  get watchedCount(): number {
    return this.watched.size;
  }

  /** Seeds a known verified `seq` for `pubKeyZ32` (for example from a prior HTTP read or local publish). */
  recordKnownSeq(pubKeyZ32: string, seq: bigint): void {
    if (!isZ32Key(pubKeyZ32) || seq < 0n || seq > MAX_UINT64) return;
    const prev = this.highestSeq.get(pubKeyZ32);
    if (prev === undefined || seq > prev) {
      this.touchHighestSeq(pubKeyZ32, seq);
    }
  }

  /** Drops stored monotonic `seq` watermarks for ephemeral keys that are no longer watched (`PkarrTransport.forget`). */
  forget(keys: Iterable<string>): void {
    for (const key of keys) {
      if (!this.watched.has(key)) {
        this.highestSeq.delete(key);
      }
    }
  }

  /**
   * Subscribes `onRecord` to verified push updates for `pubKeyZ32`.
   * Returns an `unwatch` function that removes this specific callback.
   */
  watch(pubKeyZ32: string, onRecord: RelayPushCallback, options?: WatchKeyOptions): () => void {
    if (!isZ32Key(pubKeyZ32)) {
      throw new Error("Invalid public key: expected canonical 52-char z-base-32");
    }
    if (options?.knownSeq !== undefined) {
      this.recordKnownSeq(pubKeyZ32, options.knownSeq);
    }
    // A key no relay accepts (not an Ed25519 point, small order, y >= p) can't be pushed, and a relay refuses the whole
    // `subscribe` it comes in: sent with the others, it kept every key of the socket unpushed. It is read by polling.
    if (this.closed || !isPushableKey(pubKeyZ32)) {
      return () => {};
    }
    let callbacks = this.watched.get(pubKeyZ32);
    const isNewKey = !callbacks;
    if (!callbacks) {
      callbacks = new Set();
      this.watched.set(pubKeyZ32, callbacks);
    }
    callbacks.add(onRecord);
    if (isNewKey) {
      this.scheduleSync();
    }
    return () => {
      this.unwatch(pubKeyZ32, onRecord);
    };
  }

  /** Removes `onRecord` (or all callbacks when omitted) for `pubKeyZ32` and coalesces an `unsubscribe` update. */
  unwatch(pubKeyZ32: string, onRecord?: RelayPushCallback): void {
    const callbacks = this.watched.get(pubKeyZ32);
    if (!callbacks) return;
    if (onRecord) {
      callbacks.delete(onRecord);
      if (callbacks.size > 0) return;
    } else {
      callbacks.clear();
    }
    this.watched.delete(pubKeyZ32);
    for (const conn of this.connections.values()) {
      if (conn.transport === "sse") conn.syncedKeys.delete(pubKeyZ32);
    }
    if (!this.closed) {
      this.scheduleSync();
    }
  }

  /**
   * Clears negative/transport capability caches, resets backoff, and immediately reconnects active subscriptions.
   * `returned` (the app back in front on the same network): a stream still connected stays as it is, so the relay sends
   * no snapshot of its keys again (each return to the app did, one per chat); only one down or waiting reconnects now.
   * A kept WebSocket is pinged at once: one whose path died silently while away (no close came) reconnects when it does
   * not answer within `returnPongTimeoutMs`, rather than passing for up for a minute with its keys unread. A kept SSE
   * stream, which cannot be pinged, reopens when no byte (a keepalive comment counts) comes by its keepalive's turn.
   */
  networkChanged(params: { returned?: boolean } = {}): void {
    if (this.closed) return;
    if (!params.returned) this.capability.clear();
    for (const conn of this.connections.values()) {
      if (params.returned && this.isLiveConnected(conn)) {
        this.checkKeptStream(conn);
        continue;
      }
      this.reconnectNow(conn);
    }
    if (this.watched.size > 0) {
      this.flushSync();
    }
  }

  /** Pings a WebSocket stream kept across a return; no frame back within `returnPongTimeoutMs` reconnects it. */
  private checkKeptStream(conn: RelayConn): void {
    const ws = conn.ws;
    if (!ws) {
      this.checkKeptSseStream(conn);
      return;
    }
    if (conn.returnPongTimer !== null) return;
    const gen = conn.generation;
    // Only the pong to this ping ends the wait (the relay answers in order): a frame the socket held from before the
    // return, such as the pong to the last interval ping, says nothing about the path now.
    const answeredAt = ++conn.pingsSent;
    try {
      ws.send(encodePingFrame());
    } catch {
      this.reconnectNow(conn);
      if (this.watched.size > 0) this.flushSync();
      return;
    }
    conn.returnPongTimer = setTimeout(() => {
      conn.returnPongTimer = null;
      if (conn.generation !== gen || this.closed || conn.pongsSeen >= answeredAt) return;
      this.reconnectNow(conn);
      if (this.watched.size > 0) this.flushSync();
    }, this.returnPongTimeoutMs);
    unrefTimer(conn.returnPongTimer);
  }

  /**
   * An SSE stream kept across a return cannot be pinged, but its relay writes a keepalive every `PUSH_SSE_KEEPALIVE_MS`:
   * no byte by `returnPongTimeoutMs` past that turn (and past the return) reopens it. After an absence longer than the
   * keepalive, the usual one and the one where a path dies, that is `returnPongTimeoutMs`, as on WebSocket; a stream
   * still up delivers the keepalive it holds at once, and one heard from just before the return waits its keepalive.
   */
  private checkKeptSseStream(conn: RelayConn): void {
    if (conn.sseAbort === null || conn.returnPongTimer !== null) return;
    const gen = conn.generation;
    const now = this.now();
    // The clock gone back since the last byte: no longer than a full keepalive turn.
    const sinceByte = Math.max(0, now - conn.sseLastByteAt);
    const waitMs = Math.max(this.returnPongTimeoutMs, PUSH_SSE_KEEPALIVE_MS - sinceByte + this.returnPongTimeoutMs);
    conn.returnPongTimer = setTimeout(() => {
      conn.returnPongTimer = null;
      if (conn.generation !== gen || this.closed) return;
      this.reconnectNow(conn);
      if (this.watched.size > 0) this.flushSync();
    }, waitMs);
    unrefTimer(conn.returnPongTimer);
  }

  /** Any byte on an SSE stream, a keepalive comment included, says its path is up and ends a return's wait. */
  private sseBytesArrived(conn: RelayConn): void {
    conn.sseLastByteAt = this.now();
    if (conn.returnPongTimer !== null) {
      clearTimeout(conn.returnPongTimer);
      conn.returnPongTimer = null;
    }
  }

  /** Forgets `conn`'s backoff and budgets and closes its stream, to open again at the next sync. */
  private reconnectNow(conn: RelayConn): void {
    const now = this.now();
    conn.attempt = 0;
    conn.subscribeAttempt = 0;
    conn.budgetTripped = false;
    conn.wsBudgetTrips = 0;
    conn.byteBucket = { tokens: this.maxInboundBurstBytes, lastRefillMs: now };
    conn.serverMaxKeys = null;
    this.teardownConn(conn, this.watched.size > 0 ? "reconnecting" : "idle");
  }

  /**
   * Suspends pending push reconnect probes on `relay` while its HTTP circuit breaker is tripped open (`forMs`).
   * An already-connected WebSocket or SSE stream stays open so live pushed updates keep arriving even when cold HTTP
   * requests hit upstream `5xx` errors; if that stream later drops while `blockedFor > 0`, `scheduleReconnect` waits.
   */
  suspendRelay(relay: string, forMs: number): void {
    if (this.closed) return;
    const normalized = normalizeRelayUrl(relay);
    if (!normalized) return;
    const conn = this.connections.get(normalized);
    if (!conn) return;
    if (this.watched.size === 0) {
      this.teardownConn(conn, "idle");
      return;
    }
    if (this.isLiveConnected(conn)) return;
    this.deferWhileBlocked(conn, Math.max(1, forMs));
  }

  /** Resumes push streams or reconciles pending keys on `relay` once its circuit breaker recovers. */
  resumeRelay(relay: string): void {
    if (this.closed || this.watched.size === 0) return;
    const normalized = normalizeRelayUrl(relay);
    if (!normalized || !this.relays.includes(normalized)) return;
    const conn = this.ensureConn(normalized);
    if (this.isLiveConnected(conn)) {
      this.flushSync();
      return;
    }
    if (conn.ws || conn.sseAbort) return;
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    if (!conn.budgetTripped) {
      conn.attempt = 0;
    }
    this.openConnection(conn);
  }

  private isLiveConnected(conn: RelayConn): boolean {
    if (conn.state !== "connected") return false;
    if (conn.ws !== null && conn.wsOpened && conn.ws.readyState === 1) return true;
    return conn.sseAbort !== null;
  }

  /** Permanently closes all active WebSocket and SSE streams and cancels all timers. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.syncScheduled = false;
    this.watched.clear();
    for (const conn of this.connections.values()) {
      this.teardownConn(conn, "closed");
    }
    this.connections.clear();
  }

  private touchHighestSeq(key: string, seq: bigint): void {
    if (this.highestSeq.has(key)) {
      this.highestSeq.delete(key);
    } else if (this.highestSeq.size >= MAX_TRACKED_SEQS) {
      for (const candidate of this.highestSeq.keys()) {
        if (!this.watched.has(candidate)) {
          this.highestSeq.delete(candidate);
          break;
        }
      }
      if (this.highestSeq.size >= MAX_TRACKED_SEQS) {
        const oldest = this.highestSeq.keys().next().value;
        if (oldest !== undefined) this.highestSeq.delete(oldest);
      }
    }
    this.highestSeq.set(key, seq);
  }

  private desiredKeysFor(conn: RelayConn): Set<string> {
    const cap = conn.serverMaxKeys !== null
      ? Math.min(this.maxKeysPerConnection, conn.serverMaxKeys)
      : this.maxKeysPerConnection;
    const out = new Set<string>();
    if (cap <= 0) return out;
    for (const key of this.watched.keys()) {
      out.add(key);
      if (out.size >= cap) break;
    }
    return out;
  }

  private scheduleSync(): void {
    if (this.closed || this.syncScheduled) return;
    this.syncScheduled = true;
    if (this.coalesceMs === 0) {
      queueMicrotask(() => {
        if (!this.syncScheduled || this.closed) return;
        this.syncScheduled = false;
        this.flushSync();
      });
    } else {
      this.syncTimer = setTimeout(() => {
        this.syncTimer = null;
        if (!this.syncScheduled || this.closed) return;
        this.syncScheduled = false;
        this.flushSync();
      }, this.coalesceMs);
      unrefTimer(this.syncTimer);
    }
  }

  private ensureConn(relay: string): RelayConn {
    let conn = this.connections.get(relay);
    if (!conn) {
      const now = this.now();
      conn = {
        relay,
        state: "idle",
        transport: null,
        ws: null,
        wsOpened: false,
        sseAbort: null,
        syncedKeys: new Set(),
        pendingSubscribes: [],
        subscribesSentAt: [],
        sseOpenedAt: 0,
        invalidFramesAt: [],
        frameBucket: { tokens: this.frameBurstPerConn, lastRefillMs: now },
        byteBucket: { tokens: this.maxInboundBurstBytes, lastRefillMs: now },
        verifyBucket: { tokens: this.verifyBurstPerConn, lastRefillMs: now },
        budgetTripped: false,
        wsBudgetTrips: 0,
        connectTimer: null,
        reconnectTimer: null,
        subscribeRetryTimer: null,
        unsupportedTimer: null,
        pingTimer: null,
        idleTimer: null,
        returnPongTimer: null,
        sseLastByteAt: now,
        cleanSessionTimer: null,
        awaitingPong: false,
        pingsSent: 0,
        pongsSeen: 0,
        attempt: 0,
        subscribeAttempt: 0,
        serverMaxKeys: null,
        generation: 0,
      };
      this.connections.set(relay, conn);
    }
    return conn;
  }

  private resetConnectionBudgets(conn: RelayConn): void {
    const now = this.now();
    conn.invalidFramesAt = [];
    conn.frameBucket = { tokens: this.frameBurstPerConn, lastRefillMs: now };
    conn.verifyBucket = { tokens: this.verifyBurstPerConn, lastRefillMs: now };
  }

  private spendInboundFrame(conn: RelayConn): boolean {
    if (takeTokens(conn.frameBucket, this.frameBurstPerConn, this.frameRatePerSec, this.now())) {
      return true;
    }
    this.tripConnectionBudget(conn);
    return false;
  }

  private spendInboundBytes(conn: RelayConn, byteCount: number): boolean {
    if (takeTokens(conn.byteBucket, this.maxInboundBurstBytes, this.maxInboundBytesPerSec, this.now(), byteCount)) {
      return true;
    }
    conn.byteBucket.tokens = 0;
    this.tripConnectionBudget(conn);
    return false;
  }

  private spendVerification(conn: RelayConn): boolean {
    return takeTokens(conn.verifyBucket, this.verifyBurstPerConn, this.verifyRatePerSec, this.now());
  }

  private recordInvalidFrame(conn: RelayConn): void {
    const now = this.now();
    const list = conn.invalidFramesAt;
    if (list.length > 0 && now < list[list.length - 1]) list.length = 0;
    while (list.length > 0 && now - list[0] >= this.invalidFrameWindowMs) list.shift();
    list.push(now);
    if (list.length >= this.maxInvalidFramesPerConn) {
      this.tripConnectionBudget(conn);
    }
  }

  private tripConnectionBudget(conn: RelayConn): void {
    const wasWs = conn.transport === "ws" || conn.ws !== null;
    conn.budgetTripped = true;
    if (wasWs) {
      conn.wsBudgetTrips++;
      if (conn.wsBudgetTrips >= PUSH_WS_BUDGET_TRIPS_BEFORE_SSE) {
        this.capability.mark(conn.relay, "sse", this.now());
      }
    }
    this.teardownSocketOnly(conn, 1008);
    this.scheduleReconnect(conn);
  }

  private markHandshakeHealthy(conn: RelayConn, gen: number): void {
    if (conn.attempt === 0 && !conn.budgetTripped && conn.wsBudgetTrips === 0) {
      return;
    }
    const holdMs = conn.budgetTripped
      ? Math.max(this.healthySessionMs, this.invalidFrameWindowMs)
      : this.healthySessionMs;
    if (holdMs <= 0) {
      conn.budgetTripped = false;
      conn.wsBudgetTrips = 0;
      conn.attempt = 0;
      return;
    }
    if (conn.cleanSessionTimer !== null) {
      return;
    }
    conn.cleanSessionTimer = setTimeout(() => {
      conn.cleanSessionTimer = null;
      if (conn.generation !== gen || this.closed || !this.isLiveConnected(conn)) return;
      conn.budgetTripped = false;
      conn.wsBudgetTrips = 0;
      conn.attempt = 0;
    }, holdMs);
    unrefTimer(conn.cleanSessionTimer);
  }

  private setConnState(conn: RelayConn, state: RelayPushConnectionState, transport: RelayPushTransportKind | null): void {
    if (state !== "unsupported" && conn.unsupportedTimer !== null) {
      clearTimeout(conn.unsupportedTimer);
      conn.unsupportedTimer = null;
    }
    if (conn.state === state && conn.transport === transport) return;
    conn.state = state;
    conn.transport = transport;
    if (this.onRelayState) {
      try {
        this.onRelayState({ relay: conn.relay, state, transport });
      } catch {
        // Ignore observer callback errors.
      }
    }
  }

  private markConnUnsupported(conn: RelayConn): void {
    this.setConnState(conn, "unsupported", null);
    this.armUnsupportedReprobe(conn);
  }

  private armUnsupportedReprobe(conn: RelayConn): void {
    if (this.closed || this.watched.size === 0 || this.capabilityTtlMs <= 0) return;
    if (conn.unsupportedTimer !== null) return;
    const waitMs = this.capability.remainingMs(conn.relay, this.now());
    if (waitMs === null) return;
    conn.unsupportedTimer = setTimeout(() => {
      conn.unsupportedTimer = null;
      if (this.closed || this.watched.size === 0) return;
      if (this.capability.get(conn.relay, this.now()) === "unknown") {
        this.openConnection(conn, "unknown");
      }
    }, Math.max(1, waitMs));
    unrefTimer(conn.unsupportedTimer);
  }

  private resetIdleTimer(conn: RelayConn, gen: number): void {
    if (conn.idleTimer !== null) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }
    if (this.idleTimeoutMs <= 0) return;
    conn.idleTimer = setTimeout(() => {
      conn.idleTimer = null;
      if (conn.generation !== gen || this.closed) return;
      this.teardownSocketOnly(conn);
      this.scheduleReconnect(conn);
    }, this.idleTimeoutMs);
    unrefTimer(conn.idleTimer);
  }

  private flushSync(): void {
    if (this.closed) return;
    if (this.watched.size === 0) {
      for (const conn of this.connections.values()) {
        if (!conn.budgetTripped) conn.attempt = 0;
        conn.subscribeAttempt = 0;
        this.teardownConn(conn, "idle");
      }
      return;
    }

    const now = this.now();
    for (const relay of this.relays) {
      const conn = this.ensureConn(relay);
      const capState = this.capability.get(relay, now);
      if (capState === "unsupported") {
        this.teardownSocketOnly(conn);
        this.markConnUnsupported(conn);
        continue;
      }

      if (conn.ws && conn.wsOpened && conn.ws.readyState === 1) {
        this.flushWsDiff(conn);
        continue;
      }

      const blockedMs = this.blockedFor?.(relay) ?? 0;

      if (conn.sseAbort && conn.state === "connected") {
        const desired = this.desiredKeysFor(conn);
        for (const k of conn.syncedKeys) {
          if (!desired.has(k)) conn.syncedKeys.delete(k);
        }
        // Keep a live SSE stream delivering already-synced keys while HTTP is held by the circuit breaker.
        if (blockedMs > 0) {
          continue;
        }
        let needsAddedKey = false;
        for (const k of desired) {
          if (!conn.syncedKeys.has(k)) {
            needsAddedKey = true;
            break;
          }
        }
        if (needsAddedKey) this.reopenSseForAddedKeys(conn);
        continue;
      }

      if (blockedMs > 0) {
        if (conn.ws || conn.sseAbort || conn.reconnectTimer === null) {
          this.deferWhileBlocked(conn, blockedMs);
        }
        continue;
      }

      if (conn.ws || conn.sseAbort || conn.reconnectTimer !== null) {
        continue;
      }

      this.openConnection(conn, capState);
    }
  }

  private openConnection(conn: RelayConn, capState = this.capability.get(conn.relay, this.now())): void {
    if (this.closed || this.watched.size === 0) return;
    const blockedMs = this.blockedFor?.(conn.relay) ?? 0;
    if (blockedMs > 0) {
      this.deferWhileBlocked(conn, blockedMs);
      return;
    }
    if (capState === "unsupported") {
      this.markConnUnsupported(conn);
      return;
    }
    if (
      capState === "sse"
      || (this.capabilityTtlMs === 0 && conn.wsBudgetTrips >= PUSH_WS_BUDGET_TRIPS_BEFORE_SSE)
      || !this.createWebSocket
    ) {
      this.connectSse(conn);
      return;
    }
    this.connectWs(conn, capState === "unknown" || conn.attempt >= 1);
  }

  private connectWs(conn: RelayConn, trySseOnHandshakeFailure: boolean): void {
    const gen = ++conn.generation;
    conn.syncedKeys.clear();
    conn.pendingSubscribes = [];
    conn.subscribesSentAt = [];
    conn.subscribeAttempt = 0;
    conn.wsOpened = false;
    conn.awaitingPong = false;
    this.resetConnectionBudgets(conn);
    this.setConnState(conn, conn.attempt > 0 ? "reconnecting" : "connecting", "ws");

    let socket: RelayWebSocketLike;
    try {
      socket = this.createWebSocket!(toRelayWebSocketUrl(conn.relay));
    } catch {
      if (trySseOnHandshakeFailure) {
        this.connectSse(conn);
      } else {
        this.scheduleReconnect(conn);
      }
      return;
    }
    conn.ws = socket;

    conn.connectTimer = setTimeout(() => {
      if (conn.generation !== gen || conn.wsOpened) return;
      this.teardownSocketOnly(conn);
      if (trySseOnHandshakeFailure) {
        this.connectSse(conn);
      } else {
        this.scheduleReconnect(conn);
      }
    }, this.connectTimeoutMs);
    unrefTimer(conn.connectTimer);

    const onHandshakeOrDrop = () => {
      if (conn.generation !== gen) return;
      const hadOpened = conn.wsOpened;
      this.teardownSocketOnly(conn);
      if (this.closed || this.watched.size === 0) {
        this.setConnState(conn, this.closed ? "closed" : "idle", null);
        return;
      }
      if (!hadOpened && trySseOnHandshakeFailure) {
        this.connectSse(conn);
        return;
      }
      this.scheduleReconnect(conn);
    };

    socket.addEventListener("open", () => {
      if (conn.generation !== gen || this.closed) return;
      if (conn.connectTimer !== null) {
        clearTimeout(conn.connectTimer);
        conn.connectTimer = null;
      }
      conn.wsOpened = true;
      this.capability.mark(conn.relay, "ws", this.now());
      this.setConnState(conn, "connected", "ws");
      this.resetIdleTimer(conn, gen);
      this.startWsPing(conn, gen);
      this.flushWsDiff(conn);
    });

    socket.addEventListener("message", (event) => {
      if (conn.generation !== gen || this.closed) return;
      this.resetIdleTimer(conn, gen);
      const data = event.data;
      if (typeof data !== "string") {
        const binBytes = nonTextFrameByteLength(data);
        if (binBytes === null || binBytes > PUSH_MAX_FRAME_BYTES) {
          conn.byteBucket.tokens = 0;
          this.tripConnectionBudget(conn);
          return;
        }
        if (!this.spendInboundFrame(conn)) return;
        if (!this.spendInboundBytes(conn, binBytes)) return;
        this.recordInvalidFrame(conn);
        return;
      }
      if (data.length > PUSH_MAX_FRAME_BYTES) {
        conn.byteBucket.tokens = 0;
        this.tripConnectionBudget(conn);
        return;
      }
      const byteLen = utf8ByteLength(data);
      if (byteLen > PUSH_MAX_FRAME_BYTES) {
        conn.byteBucket.tokens = 0;
        this.tripConnectionBudget(conn);
        return;
      }
      if (!this.spendInboundFrame(conn)) return;
      if (!this.spendInboundBytes(conn, byteLen)) return;
      this.handleWsTextFrame(conn, gen, data);
    });

    socket.addEventListener("error", () => {
      // An error on a WebSocket is always terminal; Node 22 Undici does not emit `close` after a failed HTTP upgrade.
      onHandshakeOrDrop();
    });

    socket.addEventListener("close", () => {
      onHandshakeOrDrop();
    });
  }

  private startWsPing(conn: RelayConn, gen: number): void {
    if (this.pingIntervalMs <= 0) return;
    conn.pingTimer = setInterval(() => {
      if (conn.generation !== gen || !conn.ws || conn.ws.readyState !== 1) return;
      // The return's own ping is out and waited on (`checkKeptStream`).
      if (conn.returnPongTimer !== null) return;
      if (conn.awaitingPong) {
        this.teardownSocketOnly(conn);
        this.scheduleReconnect(conn);
        return;
      }
      conn.awaitingPong = true;
      conn.pingsSent++;
      try {
        conn.ws.send(encodePingFrame());
      } catch {
        this.teardownSocketOnly(conn);
        this.scheduleReconnect(conn);
      }
    }, this.pingIntervalMs);
    unrefTimer(conn.pingTimer);
  }

  private flushWsDiff(conn: RelayConn): void {
    if (!conn.ws || !conn.wsOpened || conn.ws.readyState !== 1) return;
    const desired = this.desiredKeysFor(conn);
    if (desired.size === 0) {
      this.teardownConn(conn, "idle");
      return;
    }

    const inFlight = new Set<string>();
    for (const batch of conn.pendingSubscribes) {
      for (const key of batch) inFlight.add(key);
    }

    const toRemove: string[] = [];
    for (const key of conn.syncedKeys) {
      if (!desired.has(key)) toRemove.push(key);
    }
    for (const key of inFlight) {
      if (!desired.has(key)) toRemove.push(key);
    }

    if (toRemove.length > 0) {
      const removedSet = new Set(toRemove);
      for (const key of toRemove) conn.syncedKeys.delete(key);
      for (let i = 0; i < conn.pendingSubscribes.length; i++) {
        conn.pendingSubscribes[i] = conn.pendingSubscribes[i].filter((k) => !removedSet.has(k));
      }
      // Freeing subscribed keys may open room under per-IP or per-connection caps, so retry pending keys immediately.
      if (conn.subscribeRetryTimer !== null) {
        clearTimeout(conn.subscribeRetryTimer);
        conn.subscribeRetryTimer = null;
      }
      for (const key of toRemove) inFlight.delete(key);
    }

    // Keys added while a `subscribe` waits for its answer go together once it comes: a daemon starting 200 chats one
    // after another sent a frame for nearly every one, and the relay refused those past its 120 a minute, so 68 of its
    // contacts went unpushed for 77 s. Past `PUSH_SUBSCRIBE_BURST` in a minute on this socket, one a second.
    const toAdd: string[] = [];
    if (conn.subscribeRetryTimer === null && conn.pendingSubscribes.length === 0) {
      for (const key of desired) {
        if (!conn.syncedKeys.has(key) && !inFlight.has(key)) {
          toAdd.push(key);
        }
      }
    }
    if (toAdd.length > 0) {
      const now = this.now();
      const sent = conn.subscribesSentAt;
      // The clock gone back: the turn would wait as long.
      if (sent.length > 0 && now < sent[sent.length - 1]) sent.length = 0;
      while (sent.length > 0 && now - sent[0] >= 60_000) sent.shift();
      const last = sent[sent.length - 1];
      if (sent.length >= PUSH_SUBSCRIBE_BURST && now - last < PUSH_SUBSCRIBE_GAP_MS) {
        toAdd.length = 0;
        this.armSubscribeTurn(conn, last + PUSH_SUBSCRIBE_GAP_MS - now);
      } else {
        sent.push(now);
      }
    }

    try {
      // Always send `unsubscribe` before `subscribe` so freed slots count before adding replacements at cap.
      if (toRemove.length > 0) {
        conn.ws.send(encodeUnsubscribeFrame(toRemove));
      }
      if (toAdd.length > 0) {
        conn.pendingSubscribes.push(toAdd);
        conn.ws.send(encodeSubscribeFrame(toAdd, true));
      }
    } catch {
      this.teardownSocketOnly(conn);
      this.scheduleReconnect(conn);
    }
  }

  /** `flushWsDiff` again in `delayMs`, when this socket may send its next `subscribe` (`PUSH_SUBSCRIBE_GAP_MS`). */
  private armSubscribeTurn(conn: RelayConn, delayMs: number): void {
    if (conn.subscribeRetryTimer !== null) return;
    const gen = conn.generation;
    conn.subscribeRetryTimer = setTimeout(() => {
      conn.subscribeRetryTimer = null;
      if (conn.generation !== gen || this.closed) return;
      this.flushWsDiff(conn);
    }, Math.max(1, delayMs));
    unrefTimer(conn.subscribeRetryTimer);
  }

  private scheduleSubscribeRetry(conn: RelayConn): void {
    if (this.closed || !conn.ws || !conn.wsOpened || conn.ws.readyState !== 1) return;
    if (conn.subscribeRetryTimer !== null) return;
    const desired = this.desiredKeysFor(conn);
    let hasUnsynced = false;
    for (const k of desired) {
      if (!conn.syncedKeys.has(k)) {
        hasUnsynced = true;
        break;
      }
    }
    if (!hasUnsynced) return;

    const exp = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(conn.subscribeAttempt, 10));
    const delay = Math.max(1, Math.round(exp * (0.5 + 0.5 * this.random())));
    conn.subscribeAttempt++;
    const gen = conn.generation;

    conn.subscribeRetryTimer = setTimeout(() => {
      conn.subscribeRetryTimer = null;
      if (conn.generation !== gen || this.closed) return;
      this.flushWsDiff(conn);
    }, delay);
    unrefTimer(conn.subscribeRetryTimer);
  }

  private handleWsTextFrame(conn: RelayConn, gen: number, text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      this.recordInvalidFrame(conn);
      return;
    }
    if (!isPlainObject(msg) || typeof msg.op !== "string") {
      this.recordInvalidFrame(conn);
      return;
    }
    conn.awaitingPong = false;

    if (msg.op === "subscribed") {
      const batch = conn.pendingSubscribes.shift();
      const desired = this.desiredKeysFor(conn);
      if (batch) {
        for (const key of batch) {
          if (desired.has(key)) conn.syncedKeys.add(key);
        }
      } else if (Array.isArray(msg.keys)) {
        for (const key of msg.keys) {
          if (typeof key === "string" && desired.has(key)) conn.syncedKeys.add(key);
        }
      }
      this.markHandshakeHealthy(conn, gen);
      conn.subscribeAttempt = 0;
      if (conn.subscribeRetryTimer === null) {
        this.flushWsDiff(conn);
      }
      return;
    }
    if (msg.op === "pong") conn.pongsSeen++;
    if (msg.op === "unsubscribed" || msg.op === "pong") {
      return;
    }
    if (msg.op === "error") {
      const failedBatch = conn.pendingSubscribes.shift();
      if (msg.code === "max_keys_per_connection") {
        const match = typeof msg.error === "string" ? /At most (\d+) keys per connection/.exec(msg.error) : null;
        const attemptedCount = conn.syncedKeys.size + (failedBatch?.length ?? 0);
        const reported = match ? Number(match[1]) : Math.max(1, Math.floor(attemptedCount / 2));
        if (Number.isInteger(reported) && reported >= 1) {
          const prevCap = conn.serverMaxKeys;
          conn.serverMaxKeys = prevCap === null ? reported : Math.min(prevCap, reported);
          if (prevCap === null || reported < prevCap) {
            if (conn.syncedKeys.size <= conn.serverMaxKeys) {
              conn.pendingSubscribes = [];
              this.flushWsDiff(conn);
            } else {
              this.teardownSocketOnly(conn);
              this.openConnection(conn, "ws");
            }
          } else {
            this.teardownSocketOnly(conn);
            this.scheduleReconnect(conn);
          }
        }
        return;
      }
      // Refused subscribe (`max_keys_per_ip`, `rate_limited`, etc.): keys stay out of `syncedKeys` and retry with backoff.
      if (
        msg.code !== "invalid_key"
        && msg.code !== "invalid_request"
        && msg.code !== "invalid_json"
        && msg.code !== "invalid_message"
        && msg.code !== "unknown_op"
      ) {
        this.scheduleSubscribeRetry(conn);
      }
      return;
    }
    if (msg.op === "update") {
      this.deliverIfValid(conn, "ws", msg.key, msg.seq, msg.packet);
      return;
    }
    this.recordInvalidFrame(conn);
  }

  private connectSse(conn: RelayConn): void {
    const desired = [...this.desiredKeysFor(conn)];
    if (desired.length === 0 || this.closed) {
      this.setConnState(conn, this.closed ? "closed" : "idle", null);
      return;
    }
    const blockedMs = this.blockedFor?.(conn.relay) ?? 0;
    if (blockedMs > 0) {
      this.deferWhileBlocked(conn, blockedMs);
      return;
    }

    const gen = ++conn.generation;
    conn.syncedKeys.clear();
    this.resetConnectionBudgets(conn);
    conn.sseOpenedAt = this.now();
    const abort = new AbortController();
    conn.sseAbort = abort;
    this.setConnState(conn, conn.attempt > 0 ? "reconnecting" : "connecting", "sse");

    conn.connectTimer = setTimeout(() => {
      if (conn.generation !== gen) return;
      abort.abort();
    }, this.connectTimeoutMs);
    unrefTimer(conn.connectTimer);

    const url = toRelaySseUrl(conn.relay, desired, true);
    void this.runSseLoop(conn, gen, url, desired, abort);
  }

  /**
   * Opens a live SSE stream again for keys it lacks, at once when it last opened `sseReopenGapMs` ago or more, else at
   * that turn with every key added meanwhile; the keys it carries stay pushed until then.
   */
  private reopenSseForAddedKeys(conn: RelayConn): void {
    if (conn.subscribeRetryTimer !== null) return;
    // The clock gone back: the turn would wait as long.
    const wait = Math.min(this.sseReopenGapMs, conn.sseOpenedAt + this.sseReopenGapMs - this.now());
    if (wait <= 0) {
      this.teardownConn(conn, "connecting");
      this.connectSse(conn);
      return;
    }
    const gen = conn.generation;
    conn.subscribeRetryTimer = setTimeout(() => {
      conn.subscribeRetryTimer = null;
      if (conn.generation !== gen || this.closed) return;
      this.flushSync();
    }, wait);
    unrefTimer(conn.subscribeRetryTimer);
  }

  private async runSseLoop(
    conn: RelayConn,
    gen: number,
    url: string,
    requestedKeys: readonly string[],
    abort: AbortController,
  ): Promise<void> {
    let retryAfterMs: number | undefined;
    try {
      const response = await this.fetchFn(url, {
        method: "GET",
        headers: { Accept: "text/event-stream" },
        redirect: "error",
        cache: "no-store",
        signal: abort.signal,
      });
      if (conn.generation !== gen || this.closed) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      if (conn.connectTimer !== null) {
        clearTimeout(conn.connectTimer);
        conn.connectTimer = null;
      }

      // Standard non-push relays answer 404/405/501/426 (or 400/403 when `/subscribe` is parsed as `:z32` or blocked).
      if (isPushUnsupportedStatus(response.status) || response.status === 400 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        this.capability.mark(conn.relay, "unsupported", this.now());
        conn.sseAbort = null;
        this.markConnUnsupported(conn);
        return;
      }

      if (response.status !== 200) {
        retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.now());
        if (response.status === 429) {
          await this.inspectSse429Cap(conn, response, abort.signal);
          if (conn.generation !== gen || this.closed) return;
        } else {
          void response.body?.cancel().catch(() => {});
        }
        conn.sseAbort = null;
        this.scheduleReconnect(conn, retryAfterMs);
        return;
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!contentType.includes("text/event-stream") || !response.body) {
        void response.body?.cancel().catch(() => {});
        this.capability.mark(conn.relay, "unsupported", this.now());
        conn.sseAbort = null;
        this.markConnUnsupported(conn);
        return;
      }

      this.capability.mark(conn.relay, "sse", this.now());
      for (const k of requestedKeys) {
        if (this.watched.has(k)) conn.syncedKeys.add(k);
      }
      this.setConnState(conn, "connected", "sse");

      // Keys that came while the SSE handshake was in flight: the stream opens again for them at its next turn.
      const latestDesired = this.desiredKeysFor(conn);
      for (const k of latestDesired) {
        if (!conn.syncedKeys.has(k)) {
          this.reopenSseForAddedKeys(conn);
          break;
        }
      }

      this.markHandshakeHealthy(conn, gen);
      await this.consumeSseBody(conn, gen, response.body, abort);
    } catch {
      // Handled below if this generation is still active.
    }

    if (conn.generation !== gen || this.closed) return;
    conn.sseAbort = null;
    this.teardownSocketOnly(conn);
    if (this.watched.size === 0) {
      this.setConnState(conn, "idle", null);
      return;
    }
    this.scheduleReconnect(conn, retryAfterMs);
  }

  private async inspectSse429Cap(conn: RelayConn, response: Response, signal: AbortSignal): Promise<void> {
    try {
      if (!response.body) return;
      const reader = response.body.getReader();
      // The connect timer is already cleared here: a body that never comes must not hold the stream open.
      const value = await firstChunkWithin(reader, signal, this.connectTimeoutMs);
      void reader.cancel().catch(() => {});
      if (!value || value.byteLength > 4_096) return;
      const parsed: unknown = JSON.parse(utf8Decode(value));
      if (isPlainObject(parsed) && parsed.code === "max_keys_per_connection" && typeof parsed.error === "string") {
        const match = /At most (\d+) keys per connection/.exec(parsed.error);
        if (match) {
          const cap = Number(match[1]);
          if (Number.isInteger(cap) && cap >= 1) conn.serverMaxKeys = cap;
        }
      }
    } catch {
      // Ignore malformed error bodies.
    }
  }

  private async consumeSseBody(
    conn: RelayConn,
    gen: number,
    body: ReadableStream<Uint8Array>,
    abort: AbortController,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    // Pieces of a line whose break hasn't arrived yet, kept apart so each piece is scanned once
    // instead of the whole open line again at every chunk.
    let openLine: string[] = [];
    let openLineLength = 0;
    let eventType = "";
    let dataLines: string[] = [];
    let pendingDataBytes = 0;

    const dispatchEvent = () => {
      if (dataLines.length === 0) {
        eventType = "";
        pendingDataBytes = 0;
        return;
      }
      const data = dataLines.join("\n");
      const kind = eventType || "message";
      eventType = "";
      dataLines = [];
      pendingDataBytes = 0;
      if (!this.spendInboundFrame(conn)) return;
      if (data.length > PUSH_MAX_FRAME_BYTES || utf8ByteLength(data) > PUSH_MAX_FRAME_BYTES) {
        conn.byteBucket.tokens = 0;
        this.tripConnectionBudget(conn);
        return;
      }
      this.handleSseEvent(conn, kind, data);
    };

    const drainLines = (final: boolean) => {
      let newlineIdx: number;
      while (conn.generation === gen && !this.closed && (newlineIdx = findLineBreak(buffer)) >= 0) {
        if (!final && buffer.charCodeAt(newlineIdx) === 13 && newlineIdx === buffer.length - 1) {
          // Wait for the next chunk in case `\r\n` was split across chunk boundaries.
          break;
        }
        const line = buffer.slice(0, newlineIdx);
        const skip = buffer.charCodeAt(newlineIdx) === 13 && buffer.charCodeAt(newlineIdx + 1) === 10 ? 2 : 1;
        buffer = buffer.slice(newlineIdx + skip);
        if (line.length === 0) {
          dispatchEvent();
          continue;
        }
        if (line.charCodeAt(0) === 58) {
          // Comment line (for example `: ping`).
          continue;
        }
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let val = colon < 0 ? "" : line.slice(colon + 1);
        if (val.charCodeAt(0) === 32) val = val.slice(1);
        if (field === "event") {
          eventType = val;
          if (eventType.length > 256) {
            conn.byteBucket.tokens = 0;
            this.tripConnectionBudget(conn);
            return;
          }
        } else if (field === "data") {
          pendingDataBytes += val.length + (dataLines.length > 0 ? 1 : 0);
          if (pendingDataBytes > PUSH_MAX_FRAME_BYTES) {
            conn.byteBucket.tokens = 0;
            this.tripConnectionBudget(conn);
            return;
          }
          dataLines.push(val);
        }
      }
    };

    const feed = (text: string, final: boolean) => {
      if (!final) {
        if (text.length === 0) return;
        if (buffer.length === 0 && findLineBreak(text) < 0) {
          openLine.push(text);
          openLineLength += text.length;
          return;
        }
      }
      // `buffer` is empty whenever `openLine` holds pieces.
      buffer = openLine.length > 0 ? openLine.join("") + text : buffer + text;
      openLine = [];
      openLineLength = 0;
      drainLines(final);
      // What is left after the last break came with `text`, so this scan stays within the chunk.
      if (!final && buffer.length > 0 && findLineBreak(buffer) < 0) {
        openLine.push(buffer);
        openLineLength = buffer.length;
        buffer = "";
      }
    };

    try {
      this.resetIdleTimer(conn, gen);
      conn.sseLastByteAt = this.now();
      while (!abort.signal.aborted && conn.generation === gen && !this.closed) {
        const { done, value } = await reader.read();
        if (done) {
          feed(decoder.decode(), true);
          break;
        }
        if (value.byteLength > 0) {
          this.resetIdleTimer(conn, gen);
          this.sseBytesArrived(conn);
        }
        for (
          let offset = 0;
          offset < value.byteLength && conn.generation === gen && !this.closed;
          offset += SSE_DECODE_SLICE_BYTES
        ) {
          const slice = value.subarray(offset, Math.min(value.byteLength, offset + SSE_DECODE_SLICE_BYTES));
          if (!this.spendInboundBytes(conn, slice.byteLength)) {
            await reader.cancel().catch(() => {});
            return;
          }
          feed(decoder.decode(slice, { stream: true }), false);
          if (conn.generation !== gen || this.closed) break;
          if (buffer.length + openLineLength > MAX_SSE_BUFFER_BYTES || pendingDataBytes > PUSH_MAX_FRAME_BYTES) {
            conn.byteBucket.tokens = 0;
            this.tripConnectionBudget(conn);
            await reader.cancel().catch(() => {});
            return;
          }
        }
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  private handleSseEvent(conn: RelayConn, eventType: string, data: string): void {
    if (eventType === "subscribed") return;
    if (eventType !== "update" && eventType !== "message") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      this.recordInvalidFrame(conn);
      return;
    }
    if (!isPlainObject(parsed)) {
      this.recordInvalidFrame(conn);
      return;
    }
    if (eventType === "message" && parsed.op !== "update") return;
    this.deliverIfValid(conn, "sse", parsed.key, parsed.seq, parsed.packet);
  }

  private deliverIfValid(
    conn: RelayConn,
    transport: RelayPushTransportKind,
    rawKey: unknown,
    rawSeq: unknown,
    rawPacket: unknown,
  ): void {
    const prevSeq = typeof rawKey === "string" ? this.highestSeq.get(rawKey) : undefined;
    const check = verifyPushUpdate({
      key: rawKey,
      seq: rawSeq,
      packet: rawPacket,
      watchedKeys: this.watched,
      highestSeq: prevSeq,
      nowMs: this.now(),
      futureSkewMs: this.futureSkewMs,
      allowVerify: () => this.spendVerification(conn),
    });
    if (!check.ok) {
      if (check.reason === "verify_budget") {
        this.tripConnectionBudget(conn);
      } else if (
        check.reason === "invalid_key"
        || check.reason === "invalid_seq"
        || check.reason === "invalid_packet"
        || check.reason === "packet_size"
        || check.reason === "seq_mismatch"
        || check.reason === "invalid_signature"
      ) {
        this.recordInvalidFrame(conn);
      }
      return;
    }

    this.touchHighestSeq(check.key, check.packet.timestampMicros);
    const callbacks = this.watched.get(check.key);
    if (!callbacks || callbacks.size === 0) return;

    const meta: RelayPushDeliveryMeta = { relay: conn.relay, transport, raw: check.raw };
    for (const cb of [...callbacks]) {
      if (!this.watched.get(check.key)?.has(cb)) continue;
      try {
        cb(check.packet, meta);
      } catch {
        // Isolate listener errors from sibling subscribers.
      }
    }
  }

  private deferWhileBlocked(conn: RelayConn, waitMs: number): void {
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    this.teardownSocketOnly(conn);
    if (this.closed || this.watched.size === 0) {
      this.setConnState(conn, this.closed ? "closed" : "idle", null);
      return;
    }
    this.setConnState(conn, "reconnecting", null);
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      if (this.closed || this.watched.size === 0) return;
      this.openConnection(conn);
    }, Math.max(50, waitMs));
    unrefTimer(conn.reconnectTimer);
  }

  private scheduleReconnect(conn: RelayConn, retryAfterMs?: number): void {
    if (this.closed || this.watched.size === 0) {
      this.setConnState(conn, this.closed ? "closed" : "idle", null);
      return;
    }
    const blockedMs = this.blockedFor?.(conn.relay) ?? 0;
    if (blockedMs > 0) {
      this.deferWhileBlocked(conn, retryAfterMs !== undefined ? Math.max(blockedMs, retryAfterMs) : blockedMs);
      return;
    }
    if (conn.reconnectTimer !== null) return;
    const capState = this.capability.get(conn.relay, this.now());
    if (capState === "unsupported") {
      this.markConnUnsupported(conn);
      return;
    }

    const exp = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(conn.attempt, 10));
    const jittered = Math.max(1, Math.round(exp * (0.5 + 0.5 * this.random())));
    const delay = retryAfterMs !== undefined
      ? Math.min(this.reconnectMaxMs * 2, Math.max(jittered, retryAfterMs))
      : jittered;
    conn.attempt++;
    this.setConnState(conn, "reconnecting", null);

    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      if (this.closed || this.watched.size === 0) return;
      this.openConnection(conn);
    }, delay);
    unrefTimer(conn.reconnectTimer);
  }

  private teardownSocketOnly(conn: RelayConn, wsCloseCode = 1000): void {
    conn.generation++;
    if (conn.connectTimer !== null) {
      clearTimeout(conn.connectTimer);
      conn.connectTimer = null;
    }
    if (conn.subscribeRetryTimer !== null) {
      clearTimeout(conn.subscribeRetryTimer);
      conn.subscribeRetryTimer = null;
    }
    if (conn.pingTimer !== null) {
      clearInterval(conn.pingTimer);
      conn.pingTimer = null;
    }
    if (conn.idleTimer !== null) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }
    if (conn.returnPongTimer !== null) {
      clearTimeout(conn.returnPongTimer);
      conn.returnPongTimer = null;
    }
    if (conn.cleanSessionTimer !== null) {
      clearTimeout(conn.cleanSessionTimer);
      conn.cleanSessionTimer = null;
    }
    conn.awaitingPong = false;
    conn.pingsSent = 0;
    conn.pongsSeen = 0;
    conn.wsOpened = false;
    conn.syncedKeys.clear();
    conn.pendingSubscribes = [];
    conn.invalidFramesAt = [];
    const ws = conn.ws;
    conn.ws = null;
    if (ws) {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close(wsCloseCode);
      } catch {
        // Ignore close errors on torn-down sockets.
      }
    }
    const sse = conn.sseAbort;
    conn.sseAbort = null;
    if (sse) {
      sse.abort();
    }
  }

  private teardownConn(conn: RelayConn, nextState: RelayPushConnectionState): void {
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    if (conn.unsupportedTimer !== null) {
      clearTimeout(conn.unsupportedTimer);
      conn.unsupportedTimer = null;
    }
    this.teardownSocketOnly(conn);
    this.setConnState(conn, nextState, null);
  }
}

function findLineBreak(str: string): number {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 10 || code === 13) {
      RelayPushSubscriber.sseLineScanChars += i + 1;
      return i;
    }
  }
  RelayPushSubscriber.sseLineScanChars += str.length;
  return -1;
}

function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

/**
 * The first chunk `reader` gives, or `undefined` when none came within `ms` or `signal` aborted first. The caller
 * cancels the reader, which settles a read left pending.
 */
async function firstChunkWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  ms: number,
): Promise<Uint8Array | undefined> {
  if (signal.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  const late = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    timer = setTimeout(onAbort, ms);
    unrefTimer(timer);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read().then(({ value }) => value), late]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
