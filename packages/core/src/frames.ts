import { utf8Encode } from "./bytes";
import { sanitizeNick } from "./text";

/**
 * Framing on the `ghostly/1` DataChannel (ordered, reliable).
 *
 * - Text messages are control frames: compact JSON with a `t` discriminator,
 *   the same shape Ghostly already uses for `_msgs` and `_call`.
 * - Binary messages are body chunks that belong to a stream opened by a
 *   control frame: `<kind u8><stream id u32 BE><flags u8><payload>`.
 *
 * Everything here handles data from the remote peer and must never trust it.
 */
export const LIMITS = {
  /** Largest control frame accepted, headers included. */
  maxControlFrameBytes: 60 * 1024,
  /** Longest payment endpoint value (a Cashu token, an invoice) a payment frame may carry; a longer one is dropped. */
  maxPaymentEndpointChars: 32 * 1024,
  /** Largest DataChannel message sent. 16 KiB is safe across WebRTC stacks. */
  maxChunkMessageBytes: 16 * 1024,
  maxRequestBodyBytes: 8 * 1024 * 1024,
  maxResponseBodyBytes: 64 * 1024 * 1024,
  maxHeaderCount: 128,
  maxHeaderValueBytes: 16 * 1024,
  maxPathBytes: 8 * 1024,
  /** Requests a host serves at once for one peer. */
  maxConcurrentRequestsPerPeer: 32,
  /**
   * Request-body bytes a host holds for one peer at once, from a body's first chunk until its local fetch settles.
   * Past it a request is refused (`busy`). As much as a client's in-flight requests can carry, so only a peer that
   * ignores that limit reaches it.
   */
  maxHostBodyBytesPerPeer: 16 * 8 * 1024 * 1024,
  /** Requests a client keeps in flight; the rest wait in a queue. */
  maxClientInFlight: 16,
  /**
   * Requests, and their bodies' bytes, a client keeps waiting for a slot: past either, a request is refused at once
   * (`busy`), so whatever asks (a contact's app in a viewer) cannot make it hold unbounded memory.
   */
  maxClientWaiting: 64,
  maxClientWaitingBodyBytes: 64 * 1024 * 1024,
  /**
   * Response-body bytes a client holds for one response before whatever reads it took them. Past it, a response its
   * reader takes nothing of for `unreadStallMs` is reset: its reader stalled. Four times what a host keeps buffered on
   * the link (`sendHighWaterMark`), so a reader that keeps up never reaches it.
   */
  maxUnreadResponseBytes: 4 * 1024 * 1024,
  /**
   * How long a reader past `maxUnreadResponseBytes` may take nothing before its response is reset. One that keeps
   * reading, only slower than the link (a video playing as it arrives, a contact's app read through the web's services
   * worker), is not cut: it holds up to the response's own bound.
   */
  unreadStallMs: 2_000,
  /**
   * Response-body bytes a client holds for all its responses before their readers took them. Past it, a response over
   * `maxUnreadResponseBytes` is reset at once, its reader's pace aside: one slow reader keeps its whole response (as
   * much as `maxResponseBodyBytes`), but many cannot add up (a contact's app reading each answer a chunk at a time).
   * One under its own bound is given `unreadStallMs` then, so many answers that arrive whole and unread cannot either.
   */
  maxClientUnreadResponseBytes: 64 * 1024 * 1024,
  /**
   * What a queued response chunk counts toward the two unread bounds at least, its payload however small: keeping one
   * costs a few hundred bytes of heap, so an answer in 1-byte chunks counted by payload would hold ~250 times its bound.
   */
  minUnreadChunkBytes: 256,
  maxChatMessageBytes: 16 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
  /** Files a peer may be sending us at once. */
  maxIncomingFilesPerPeer: 3,
  /** Received bytes kept for one peer, in flight included. Past it new files are refused. */
  maxStoredIncomingBytesPerPeer: 500 * 1024 * 1024,
  requestTimeoutMs: 60_000,
  bodyIdleTimeoutMs: 30_000,
  /**
   * How long a `text/event-stream` response asked for as a stream (`ClientRequest.stream`) may bring nothing while its
   * reader waits, in place of `bodyIdleTimeoutMs`: an event server sends a heartbeat well within it.
   */
  eventStreamIdleTimeoutMs: 10 * 60_000,
  /**
   * What a request body must bring in each `bodyIdleTimeoutMs` (unless it ends) to count as moving: a peer that sends a
   * few bytes at a time is let go like one that stalls.
   */
  minRequestBodyBytesPerIdle: 16 * 1024,
  /**
   * The same for a response body its reader takes whole (`bytes()`): one that trickles would hold its in-flight slot
   * for as long as it does. A body read as it arrives (a stream the page reads) has no floor.
   */
  minResponseBodyBytesPerIdle: 16 * 1024,
  /** Stop writing to the channel above this many buffered bytes. */
  sendHighWaterMark: 1024 * 1024,
  sendLowWaterMark: 256 * 1024,
} as const;

export const PROTOCOL_VERSION = 1;

export const CHUNK_KIND = { requestBody: 1, responseBody: 2, fileBody: 3 } as const;
export type ChunkKind = (typeof CHUNK_KIND)[keyof typeof CHUNK_KIND];

export const CHUNK_FLAG_END = 1;
const CHUNK_HEADER_BYTES = 6;
export const MAX_CHUNK_PAYLOAD_BYTES = LIMITS.maxChunkMessageBytes - CHUNK_HEADER_BYTES;

export type HeaderList = [string, string][];

/** First frame in each direction once the channel opens. */
export interface HelloFrame {
  t: "hello";
  v: number;
  /** Authoritative service list, same wire shape as the `_svc` record. */
  svc: unknown;
  nick?: string;
}

/** Chat message. Used instead of `_msgs` while the data link is up. */
export interface ChatFrame {
  t: "m";
  ts: number;
  m: string;
}

/** A `_call` signal, sent here as well so a connected peer rings without waiting for its next poll. */
export interface CallFrame {
  t: "call";
  s: string;
}

/** Updated service list while connected. */
export interface ServicesFrame {
  t: "svc";
  svc: unknown;
}

export interface HttpRequestFrame {
  t: "req";
  id: number;
  /** Service id. The host maps it to a target; the peer never names a URL. */
  s: string;
  m: string;
  /** Origin-form path with query, e.g. `/api/items?page=2` */
  p: string;
  h: HeaderList;
  /** True when request body chunks follow. */
  b: boolean;
}

export interface HttpResponseFrame {
  t: "res";
  id: number;
  st: number;
  h: HeaderList;
  /** True when response body chunks follow. */
  b: boolean;
}

/** Announces a file; its bytes follow as `fileBody` chunks on stream `id`. */
export interface FileFrame {
  t: "file";
  id: number;
  /** File id chosen by the sender, unique within the link. */
  f: string;
  ts: number;
  n: string;
  /** Size in bytes. The transfer fails unless exactly this many arrive. */
  s: number;
  m: string;
}

/**
 * A way to get paid, in Paykit's terms: a Payment Endpoint Identifier
 * (`btc-lightning-bolt11`, `cashu`, …) and its payload (an invoice, the mints
 * accepted, …). See `payments.ts`.
 */
export type WireEndpoint = [identifier: string, payload: string];

/** Payment Request: the sender asks to be paid. */
export interface PayRequestFrame {
  t: "pay-req";
  /** Request id, chosen by the payee. */
  id: string;
  ts: number;
  /** Decimal amount as text, and its asset (`sat`). */
  v: string;
  u: string;
  memo?: string;
  e: WireEndpoint[];
  /** The `pay-ask` this answers, if any. */
  a?: string;
  /**
   * `mainnet` (real money) or `testnet` (test coins): what pays it. Absent from apps before wallets had their own
   * network; the endpoints tell then (a test mint, a test chain).
   */
  n?: "mainnet" | "testnet";
}

/** A payer asking to pay: the payee answers with a `pay-req` whose `a` is this id. */
export interface PayAskFrame {
  t: "pay-ask";
  id: string;
  ts: number;
  v: string;
  u: string;
  m: "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark";
  memo?: string;
  /** The network the payer will pay from: the payee answers from its wallet of that network. */
  n?: "mainnet" | "testnet";
}

/** A payment that travels in band, such as an ecash token. */
export interface PayFrame {
  t: "pay";
  id: string;
  ts: number;
  /** The request this settles, if any. */
  rid?: string;
  v: string;
  u: string;
  memo?: string;
  /** The endpoint used and the payment itself. */
  e: WireEndpoint;
}

/** What became of a payment or a request: the payee's receipt, or a refusal. */
export interface PayResultFrame {
  t: "pay-res";
  /** Id of the `pay` or `pay-req` frame this answers. */
  id: string;
  ok: boolean;
  /** Amount credited, when it differs from what was sent (fees). */
  v?: string;
  err?: string;
  /** On the payee's own `pay-req`: closed for good, never to be paid (its wallet was removed). */
  c?: true;
}

/** Aborts a stream in either direction. */
export interface ResetFrame {
  t: "rst";
  id: number;
  /** Which stream: `q` a request I sent, `s` a response I am sending, `f` a file (either side). */
  d: "q" | "s" | "f";
  e: string;
}

export interface PingFrame {
  t: "ping" | "pong";
  ts: number;
}

export type ControlFrame =
  | PayAskFrame
  | HelloFrame
  | ChatFrame
  | CallFrame
  | ServicesFrame
  | HttpRequestFrame
  | HttpResponseFrame
  | FileFrame
  | PayRequestFrame
  | PayFrame
  | PayResultFrame
  | ResetFrame
  | PingFrame;

export interface ChunkFrame {
  kind: ChunkKind;
  id: number;
  end: boolean;
  payload: Uint8Array;
}

export function encodeControl(frame: ControlFrame): string {
  const json = JSON.stringify(frame);
  if (utf8Encode(json).length > LIMITS.maxControlFrameBytes) throw new Error("Control frame too large");
  return json;
}

/**
 * A `req` or `res` header list the link takes: at most `maxHeaderCount` headers, names of 256 characters and values of
 * `maxHeaderValueBytes` at most. A frame past it is dropped by the receiver, so a sender checks first.
 */
export function isHeaderList(value: unknown): value is HeaderList {
  if (!Array.isArray(value) || value.length > LIMITS.maxHeaderCount) return false;
  return value.every(
    (h) =>
      Array.isArray(h) &&
      h.length === 2 &&
      typeof h[0] === "string" &&
      typeof h[1] === "string" &&
      h[0].length <= 256 &&
      h[1].length <= LIMITS.maxHeaderValueBytes,
  );
}

function isStreamId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isPayId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

/** Decimal text, as in Paykit's Payment Amount: no floats on the wire. */
function isAmount(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,15})(\.\d{1,8})?$/.test(value);
}

function isUnit(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]{1,12}$/.test(value);
}

function isEndpoint(value: unknown): value is WireEndpoint {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "string" &&
    value[0].length <= 64 &&
    /^[a-z0-9][a-z0-9-]*(?:\/[1-9][0-9]*)?$/.test(value[0]) &&
    typeof value[1] === "string" &&
    value[1].length <= LIMITS.maxPaymentEndpointChars
  );
}

/** Returns null for anything malformed; callers drop the frame. */
export function decodeControl(text: string): ControlFrame | null {
  // A character is at least one byte: the cheap check first, then the real one.
  if (text.length > LIMITS.maxControlFrameBytes || utf8Encode(text).length > LIMITS.maxControlFrameBytes) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;

  switch (f.t) {
    case "hello":
      if (typeof f.v !== "number") return null;
      return { t: "hello", v: f.v, svc: f.svc, nick: sanitizeNick(f.nick) };
    case "m":
      if (typeof f.ts !== "number" || typeof f.m !== "string") return null;
      if (utf8Encode(f.m).length > LIMITS.maxChatMessageBytes) return null;
      return { t: "m", ts: f.ts, m: f.m };
    case "call":
      if (typeof f.s !== "string" || utf8Encode(f.s).length > LIMITS.maxChatMessageBytes) return null;
      return { t: "call", s: f.s };
    case "svc":
      return { t: "svc", svc: f.svc };
    case "req":
      if (!isStreamId(f.id) || typeof f.s !== "string" || typeof f.m !== "string") return null;
      if (typeof f.p !== "string" || f.p.length > LIMITS.maxPathBytes || !isHeaderList(f.h)) return null;
      return { t: "req", id: f.id, s: f.s, m: f.m, p: f.p, h: f.h, b: f.b === true };
    case "res":
      if (!isStreamId(f.id) || typeof f.st !== "number" || !Number.isInteger(f.st)) return null;
      if (f.st < 100 || f.st > 599 || !isHeaderList(f.h)) return null;
      return { t: "res", id: f.id, st: f.st, h: f.h, b: f.b === true };
    case "file":
      if (!isStreamId(f.id) || typeof f.f !== "string" || typeof f.ts !== "number") return null;
      if (typeof f.n !== "string" || typeof f.m !== "string") return null;
      if (typeof f.s !== "number" || !Number.isSafeInteger(f.s) || f.s < 0) return null;
      return { t: "file", id: f.id, f: f.f, ts: f.ts, n: f.n, s: f.s, m: f.m };
    case "pay-req":
    case "pay": {
      if (!isPayId(f.id) || typeof f.ts !== "number" || !isAmount(f.v) || !isUnit(f.u)) return null;
      const memo = typeof f.memo === "string" ? f.memo.slice(0, 140) : undefined;
      if (f.t === "pay-req") {
        if (!Array.isArray(f.e) || f.e.length === 0 || f.e.length > 8 || !f.e.every(isEndpoint)) return null;
        return { t: "pay-req", id: f.id, ts: f.ts, v: f.v, u: f.u, memo, e: f.e, a: isPayId(f.a) ? f.a : undefined, n: f.n === "mainnet" || f.n === "testnet" ? f.n : undefined };
      }
      if (!isEndpoint(f.e) || (f.rid !== undefined && !isPayId(f.rid))) return null;
      return { t: "pay", id: f.id, ts: f.ts, rid: f.rid, v: f.v, u: f.u, memo, e: f.e };
    }
    case "pay-ask": {
      if (!isPayId(f.id) || typeof f.ts !== "number" || !isAmount(f.v) || !isUnit(f.u)) return null;
      if (f.m !== "arkade" && f.m !== "usdt" && f.m !== "bark" && f.m !== "bitcoin" && f.m !== "fedimint" && f.m !== "spark") return null;
      return { t: "pay-ask", id: f.id, ts: f.ts, v: f.v, u: f.u, m: f.m, memo: typeof f.memo === "string" ? f.memo.slice(0, 140) : undefined, n: f.n === "mainnet" || f.n === "testnet" ? f.n : undefined };
    }
    case "pay-res":
      if (!isPayId(f.id) || typeof f.ok !== "boolean") return null;
      if (f.v !== undefined && !isAmount(f.v)) return null;
      return { t: "pay-res", id: f.id, ok: f.ok, v: f.v, err: typeof f.err === "string" ? f.err.slice(0, 200) : undefined, ...(f.c === true && !f.ok ? { c: true as const } : {}) };
    case "rst":
      if (!isStreamId(f.id) || (f.d !== "q" && f.d !== "s" && f.d !== "f")) return null;
      return { t: "rst", id: f.id, d: f.d, e: typeof f.e === "string" ? f.e.slice(0, 256) : "" };
    case "ping":
    case "pong":
      if (typeof f.ts !== "number") return null;
      return { t: f.t, ts: f.ts };
    default:
      return null;
  }
}

export function encodeChunk(chunk: ChunkFrame): Uint8Array {
  if (chunk.payload.length > MAX_CHUNK_PAYLOAD_BYTES) throw new Error("Chunk payload too large");
  const out = new Uint8Array(CHUNK_HEADER_BYTES + chunk.payload.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, chunk.kind);
  view.setUint32(1, chunk.id);
  view.setUint8(5, chunk.end ? CHUNK_FLAG_END : 0);
  out.set(chunk.payload, CHUNK_HEADER_BYTES);
  return out;
}

export function decodeChunk(data: Uint8Array): ChunkFrame | null {
  if (data.length < CHUNK_HEADER_BYTES || data.length > LIMITS.maxChunkMessageBytes) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const kind = view.getUint8(0);
  if (kind !== CHUNK_KIND.requestBody && kind !== CHUNK_KIND.responseBody && kind !== CHUNK_KIND.fileBody) return null;
  return {
    kind,
    id: view.getUint32(1),
    end: (view.getUint8(5) & CHUNK_FLAG_END) !== 0,
    payload: data.subarray(CHUNK_HEADER_BYTES),
  };
}

/**
 * The slice of RTCDataChannel the protocol needs. Tests use an in-memory pair,
 * platforms wrap a real channel with `wrapDataChannel`.
 */
export interface FrameChannel {
  send(data: string | Uint8Array): void;
  readonly bufferedAmount: number;
  /** Resolves once the send buffer has drained below the low water mark. */
  drained(): Promise<void>;
  /**
   * Bytes the channel queues before `send` throws (the native and iroh channels). Absent: it buffers freely, as a
   * WebRTC data channel does, and a sender only keeps under `LIMITS.sendHighWaterMark`.
   */
  readonly sendBudget?: number;
  /**
   * It carries binary messages as well as text (WISP 100 § Text and binary messages): a WebRTC data channel does, and
   * the HyperDHT and Iroh channels. Absent: text only, and nothing binary is offered or sent on it.
   */
  readonly binary?: boolean;
  /**
   * A frame the transport sends on this connection by itself as the app exits, should the page not be there to say it
   * (the Desktop's native channels: a logout ends the WebView's processes with the app); null takes it back. Absent:
   * whatever the page does not say on its way out is not said.
   */
  parting?(frame: string | null): void;
  close(): void;
  onMessage: ((data: string | Uint8Array) => void) | null;
  onClose: (() => void) | null;
}

/**
 * `ended`: its connection was torn down. The channel closes then as if the data channel had said so, and lets go of
 * the data channel's events: node-datachannel does not always report a channel of a closed connection closed, and its
 * native handle would hold whatever listens to it (the session, the link) for good.
 */
export function wrapDataChannel(dc: RTCDataChannel, ended?: AbortSignal): FrameChannel {
  dc.binaryType = "arraybuffer";
  dc.bufferedAmountLowThreshold = LIMITS.sendLowWaterMark;
  const listening = new AbortController();
  const closed = () => {
    if (listening.signal.aborted) return;
    listening.abort();
    channel.onClose?.();
  };

  const channel: FrameChannel = {
    send(data) {
      if (dc.readyState !== "open") throw new Error("Data link is not open");
      if (typeof data === "string") dc.send(data);
      else dc.send(data as unknown as ArrayBuffer);
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    drained() {
      if (dc.bufferedAmount <= LIMITS.sendLowWaterMark || dc.readyState !== "open" || listening.signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          dc.removeEventListener("bufferedamountlow", done);
          listening.signal.removeEventListener("abort", done);
          resolve();
        };
        dc.addEventListener("bufferedamountlow", done);
        listening.signal.addEventListener("abort", done);
      });
    },
    close() {
      dc.close();
    },
    binary: true,
    onMessage: null,
    onClose: null,
  };

  const { signal } = listening;
  dc.addEventListener("message", (event) => {
    const data = event.data;
    if (typeof data === "string") channel.onMessage?.(data);
    else if (data instanceof ArrayBuffer) channel.onMessage?.(new Uint8Array(data));
  }, { signal });
  dc.addEventListener("close", closed, { signal });
  ended?.addEventListener("abort", closed, { signal });
  return channel;
}

/**
 * Resolves once the channel has room for a body's next chunk; undefined when it has now. A channel with a send budget
 * (native and iroh ones throw past 120 KiB) gives a body a quarter of it, as files/3 keeps to, so a ping or a message
 * still fits beside it; others keep under the high water mark.
 */
function bodyRoom(channel: FrameChannel, isCancelled: () => boolean): Promise<void> | undefined {
  if (!channel.sendBudget) return channel.bufferedAmount > LIMITS.sendHighWaterMark ? channel.drained() : undefined;
  const line = channel.sendBudget / 4;
  if (channel.bufferedAmount < line) return;
  return (async () => {
    while (!isCancelled() && channel.bufferedAmount >= line) {
      await channel.drained().catch(() => {});
      // A drain that resolved above the line (a low water mark higher than it) is not waited on in a loop of promises.
      if (!isCancelled() && channel.bufferedAmount >= line) await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
}

/** Writes a body as chunks, honouring backpressure. Always ends with an END chunk. */
export async function sendBody(
  channel: FrameChannel,
  kind: ChunkKind,
  id: number,
  body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  for await (const part of body) {
    for (let offset = 0; offset < part.length; offset += MAX_CHUNK_PAYLOAD_BYTES) {
      if (isCancelled()) return;
      const room = bodyRoom(channel, isCancelled);
      if (room) {
        await room;
        if (isCancelled()) return;
      }
      const payload = part.subarray(offset, offset + MAX_CHUNK_PAYLOAD_BYTES);
      channel.send(encodeChunk({ kind, id, end: false, payload }));
    }
  }
  if (isCancelled()) return;
  channel.send(encodeChunk({ kind, id, end: true, payload: new Uint8Array(0) }));
}
