import { isZ32Key, toBase64, utf8Decode } from "./bytes";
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
/** Initial reconnect delay in ms before jittered exponential backoff. */
export const PUSH_RECONNECT_BASE_MS = 500;
/** Maximum reconnect backoff cap in ms before jitter. */
export const PUSH_RECONNECT_MAX_MS = 30_000;
/** Maximum incoming WebSocket text frame or SSE event size in bytes (matches pkarr-relay `wsMaxPayloadBytes`). */
export const PUSH_MAX_FRAME_BYTES = 32 * 1024;
/** Maximum buffered incomplete SSE stream bytes before aborting an oversize stream. */
const MAX_SSE_BUFFER_BYTES = 64 * 1024;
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
  futureSkewMs?: number;
  pingIntervalMs?: number;
  /** Custom WebSocket factory; pass `null` to disable WebSocket and use SSE directly. */
  createWebSocket?: ((url: string) => RelayWebSocketLike) | null;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  onRelayState?: (event: RelayPushStateEvent) => void;
}

/** Whether `status` on `/subscribe` indicates a standard Pkarr relay without push support. */
export function isPushUnsupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501 || status === 426;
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

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null): void {
  if (timer && typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
        | "invalid_signature";
    };

/**
 * Validates an incoming untrusted push update payload before delivery:
 * canonical 52-char z-base-32 key, active subscription membership, canonical u64 `seq`,
 * BEP44 size bounds (84..1,072 bytes), envelope-to-payload `seq` match, future-skew bound,
 * strict monotonic `seq > highestSeq` guard, and Ed25519 signature + DNS TXT verification.
 */
export function verifyPushUpdate(input: VerifyPushFrameInput): VerifyPushFrameResult {
  const { key, seq, packet, watchedKeys, highestSeq, nowMs = Date.now(), futureSkewMs = PKARR_FUTURE_SKEW_MS } = input;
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

  try {
    const verified = parseRelayPayload(key, raw);
    return { ok: true, key, packet: verified, raw };
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
}

interface RelayConn {
  readonly relay: string;
  state: RelayPushConnectionState;
  transport: RelayPushTransportKind | null;
  ws: RelayWebSocketLike | null;
  wsOpened: boolean;
  sseAbort: AbortController | null;
  readonly syncedKeys: Set<string>;
  connectTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  awaitingPong: boolean;
  attempt: number;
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
  private relays: string[] = [];
  private readonly watched = new Map<string, Set<RelayPushCallback>>();
  private readonly highestSeq = new Map<string, bigint>();
  private readonly connections = new Map<string, RelayConn>();
  private readonly capability: PushCapabilityCache;
  private readonly maxKeysPerConnection: number;
  private readonly coalesceMs: number;
  private readonly connectTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly futureSkewMs: number;
  private readonly pingIntervalMs: number;
  private readonly createWebSocket: ((url: string) => RelayWebSocketLike) | null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly onRelayState?: (event: RelayPushStateEvent) => void;
  private syncScheduled = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(options: RelayPushSubscriberOptions = {}) {
    this.maxKeysPerConnection = Math.max(1, Math.floor(options.maxKeysPerConnection ?? PUSH_MAX_KEYS_PER_CONNECTION));
    this.coalesceMs = Math.max(0, options.coalesceMs ?? PUSH_COALESCE_MS);
    this.connectTimeoutMs = Math.max(50, options.connectTimeoutMs ?? PUSH_CONNECT_TIMEOUT_MS);
    this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? PUSH_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? PUSH_RECONNECT_MAX_MS);
    this.futureSkewMs = Math.max(0, options.futureSkewMs ?? PKARR_FUTURE_SKEW_MS);
    this.pingIntervalMs = Math.max(0, options.pingIntervalMs ?? 0);
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.capability = new PushCapabilityCache(options.capabilityTtlMs ?? PUSH_CAPABILITY_TTL_MS);
    this.fetchFn = options.fetch ?? ((...args) => fetch(...args));
    this.createWebSocket = options.createWebSocket === undefined
      ? (typeof globalThis.WebSocket === "function" ? (url) => new globalThis.WebSocket(url) as RelayWebSocketLike : null)
      : options.createWebSocket;
    this.onRelayState = options.onRelayState;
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
    if (this.closed) {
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
    if (!this.closed) {
      this.scheduleSync();
    }
  }

  /** Clears negative/transport capability caches, resets backoff, and immediately reconnects active subscriptions. */
  networkChanged(): void {
    if (this.closed) return;
    this.capability.clear();
    for (const conn of this.connections.values()) {
      conn.attempt = 0;
      conn.serverMaxKeys = null;
      this.teardownConn(conn, this.watched.size > 0 ? "reconnecting" : "idle");
    }
    if (this.watched.size > 0) {
      this.flushSync();
    }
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
      conn = {
        relay,
        state: "idle",
        transport: null,
        ws: null,
        wsOpened: false,
        sseAbort: null,
        syncedKeys: new Set(),
        connectTimer: null,
        reconnectTimer: null,
        pingTimer: null,
        awaitingPong: false,
        attempt: 0,
        serverMaxKeys: null,
        generation: 0,
      };
      this.connections.set(relay, conn);
    }
    return conn;
  }

  private setConnState(conn: RelayConn, state: RelayPushConnectionState, transport: RelayPushTransportKind | null): void {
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

  private flushSync(): void {
    if (this.closed) return;
    if (this.watched.size === 0) {
      for (const conn of this.connections.values()) {
        conn.attempt = 0;
        this.teardownConn(conn, "idle");
      }
      return;
    }

    const now = this.now();
    for (const relay of this.relays) {
      const conn = this.ensureConn(relay);
      const capState = this.capability.get(relay, now);
      if (capState === "unsupported") {
        this.teardownConn(conn, "unsupported");
        continue;
      }

      if (conn.ws && conn.wsOpened && conn.ws.readyState === 1) {
        this.flushWsDiff(conn);
        continue;
      }

      if (conn.sseAbort && conn.state === "connected") {
        const desired = this.desiredKeysFor(conn);
        let needsAddedKey = false;
        for (const k of desired) {
          if (!conn.syncedKeys.has(k)) {
            needsAddedKey = true;
            break;
          }
        }
        if (needsAddedKey) {
          this.teardownConn(conn, "connecting");
          this.connectSse(conn);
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
    if (capState === "unsupported") {
      this.setConnState(conn, "unsupported", null);
      return;
    }
    if (capState === "sse" || !this.createWebSocket) {
      this.connectSse(conn);
      return;
    }
    this.connectWs(conn, capState === "unknown" || conn.attempt >= 1);
  }

  private connectWs(conn: RelayConn, trySseOnHandshakeFailure: boolean): void {
    const gen = ++conn.generation;
    conn.syncedKeys.clear();
    conn.wsOpened = false;
    conn.awaitingPong = false;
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
      this.startWsPing(conn, gen);
      this.flushWsDiff(conn);
    });

    socket.addEventListener("message", (event) => {
      if (conn.generation !== gen || this.closed) return;
      if (typeof event.data !== "string" || event.data.length > PUSH_MAX_FRAME_BYTES) return;
      this.handleWsTextFrame(conn, event.data);
    });

    socket.addEventListener("error", () => {
      // Modern runtimes emit `close` after `error`, but custom/mock sockets may only emit `error`.
      if (conn.generation !== gen) return;
      if (socket.readyState === 3) onHandshakeOrDrop();
    });

    socket.addEventListener("close", () => {
      onHandshakeOrDrop();
    });
  }

  private startWsPing(conn: RelayConn, gen: number): void {
    if (this.pingIntervalMs <= 0) return;
    conn.pingTimer = setInterval(() => {
      if (conn.generation !== gen || !conn.ws || conn.ws.readyState !== 1) return;
      if (conn.awaitingPong) {
        this.teardownSocketOnly(conn);
        this.scheduleReconnect(conn);
        return;
      }
      conn.awaitingPong = true;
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

    const toRemove: string[] = [];
    for (const key of conn.syncedKeys) {
      if (!desired.has(key)) toRemove.push(key);
    }
    const toAdd: string[] = [];
    for (const key of desired) {
      if (!conn.syncedKeys.has(key)) toAdd.push(key);
    }

    try {
      // Always send `unsubscribe` before `subscribe` so freed slots count before adding replacements at cap.
      if (toRemove.length > 0) {
        for (const key of toRemove) conn.syncedKeys.delete(key);
        conn.ws.send(encodeUnsubscribeFrame(toRemove));
      }
      if (toAdd.length > 0) {
        for (const key of toAdd) conn.syncedKeys.add(key);
        conn.ws.send(encodeSubscribeFrame(toAdd, true));
      }
    } catch {
      this.teardownSocketOnly(conn);
      this.scheduleReconnect(conn);
    }
  }

  private handleWsTextFrame(conn: RelayConn, text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!isPlainObject(msg) || typeof msg.op !== "string") return;
    conn.awaitingPong = false;

    if (msg.op === "subscribed") {
      conn.attempt = 0;
      return;
    }
    if (msg.op === "unsubscribed" || msg.op === "pong") {
      return;
    }
    if (msg.op === "error") {
      if (msg.code === "max_keys_per_connection") {
        const match = typeof msg.error === "string" ? /At most (\d+) keys per connection/.exec(msg.error) : null;
        const reported = match ? Number(match[1]) : Math.max(1, Math.floor(conn.syncedKeys.size / 2));
        if (Number.isInteger(reported) && reported >= 1) {
          const prevCap = conn.serverMaxKeys;
          conn.serverMaxKeys = prevCap === null ? reported : Math.min(prevCap, reported);
          this.teardownSocketOnly(conn);
          if (prevCap === null || reported < prevCap) {
            // The rejected `subscribe` batch was not added on the server; reconnect once with the lower cap.
            this.openConnection(conn, "ws");
          } else {
            this.scheduleReconnect(conn);
          }
        }
      }
      return;
    }
    if (msg.op === "update") {
      this.deliverIfValid(conn.relay, "ws", msg.key, msg.seq, msg.packet);
    }
  }

  private connectSse(conn: RelayConn): void {
    const desired = [...this.desiredKeysFor(conn)];
    if (desired.length === 0 || this.closed) {
      this.setConnState(conn, this.closed ? "closed" : "idle", null);
      return;
    }

    const gen = ++conn.generation;
    conn.syncedKeys.clear();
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
        this.setConnState(conn, "unsupported", null);
        return;
      }

      if (response.status !== 200) {
        retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.now());
        if (response.status === 429) {
          await this.inspectSse429Cap(conn, response);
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
        this.setConnState(conn, "unsupported", null);
        return;
      }

      this.capability.mark(conn.relay, "sse", this.now());
      conn.attempt = 0;
      for (const k of requestedKeys) conn.syncedKeys.add(k);
      this.setConnState(conn, "connected", "sse");

      // If more keys arrived while the SSE handshake was in flight, reopen once with the coalesced key set.
      const latestDesired = this.desiredKeysFor(conn);
      for (const k of latestDesired) {
        if (!conn.syncedKeys.has(k)) {
          this.teardownSocketOnly(conn);
          this.connectSse(conn);
          return;
        }
      }

      await this.consumeSseBody(conn, gen, response.body, abort);
    } catch {
      // Handled below if this generation is still active.
    }

    if (conn.generation !== gen || this.closed) return;
    if (conn.connectTimer !== null) {
      clearTimeout(conn.connectTimer);
      conn.connectTimer = null;
    }
    conn.sseAbort = null;
    conn.syncedKeys.clear();
    if (this.watched.size === 0) {
      this.setConnState(conn, "idle", null);
      return;
    }
    this.scheduleReconnect(conn, retryAfterMs);
  }

  private async inspectSse429Cap(conn: RelayConn, response: Response): Promise<void> {
    try {
      if (!response.body) return;
      const reader = response.body.getReader();
      const { value } = await reader.read();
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
    let eventType = "";
    let dataLines: string[] = [];

    const dispatchEvent = () => {
      if (dataLines.length === 0) {
        eventType = "";
        return;
      }
      const data = dataLines.join("\n");
      const kind = eventType || "message";
      eventType = "";
      dataLines = [];
      if (data.length > PUSH_MAX_FRAME_BYTES) return;
      this.handleSseEvent(conn.relay, kind, data);
    };

    const drainLines = (final: boolean) => {
      let newlineIdx: number;
      while ((newlineIdx = findLineBreak(buffer)) >= 0) {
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
        } else if (field === "data") {
          dataLines.push(val);
        }
      }
    };

    try {
      while (!abort.signal.aborted && conn.generation === gen && !this.closed) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          drainLines(true);
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("SSE frame buffer exceeded limit");
        }
        drainLines(false);
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  private handleSseEvent(relay: string, eventType: string, data: string): void {
    if (eventType === "subscribed") return;
    if (eventType !== "update" && eventType !== "message") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    if (eventType === "message" && parsed.op !== "update") return;
    this.deliverIfValid(relay, "sse", parsed.key, parsed.seq, parsed.packet);
  }

  private deliverIfValid(
    relay: string,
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
    });
    if (!check.ok) return;

    this.touchHighestSeq(check.key, check.packet.timestampMicros);
    const callbacks = this.watched.get(check.key);
    if (!callbacks || callbacks.size === 0) return;

    const meta: RelayPushDeliveryMeta = { relay, transport, raw: check.raw };
    for (const cb of [...callbacks]) {
      if (!this.watched.get(check.key)?.has(cb)) continue;
      try {
        cb(check.packet, meta);
      } catch {
        // Isolate listener errors from sibling subscribers.
      }
    }
  }

  private scheduleReconnect(conn: RelayConn, retryAfterMs?: number): void {
    if (this.closed || this.watched.size === 0) {
      this.setConnState(conn, this.closed ? "closed" : "idle", null);
      return;
    }
    if (conn.reconnectTimer !== null) return;
    const capState = this.capability.get(conn.relay, this.now());
    if (capState === "unsupported") {
      this.setConnState(conn, "unsupported", null);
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

  private teardownSocketOnly(conn: RelayConn): void {
    conn.generation++;
    if (conn.connectTimer !== null) {
      clearTimeout(conn.connectTimer);
      conn.connectTimer = null;
    }
    if (conn.pingTimer !== null) {
      clearInterval(conn.pingTimer);
      conn.pingTimer = null;
    }
    conn.awaitingPong = false;
    conn.wsOpened = false;
    conn.syncedKeys.clear();
    const ws = conn.ws;
    conn.ws = null;
    if (ws) {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000);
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
    this.teardownSocketOnly(conn);
    this.setConnState(conn, nextState, null);
  }
}

function findLineBreak(str: string): number {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 10 || code === 13) return i;
  }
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
