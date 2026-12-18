import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromZ32, toBase64, toZ32, utf8Encode } from "../src/bytes";
import * as identityModule from "../src/identity";
import { createIdentity, type Identity } from "../src/identity";
import { createRelayPayload, PKARR_FUTURE_SKEW_MS, RELAY_PAYLOAD_MAX_BYTES, signRelayPayload } from "../src/pkarr";
import {
  encodePingFrame,
  encodeSubscribeFrame,
  encodeUnsubscribeFrame,
  isPushUnsupportedStatus,
  MAX_INVALID_FRAMES_PER_CONN,
  PUSH_CAPABILITY_TTL_MS,
  PUSH_HEALTHY_SESSION_MS,
  PUSH_IDLE_TIMEOUT_MS,
  PUSH_INVALID_FRAME_WINDOW_MS,
  PUSH_MAX_FRAME_BYTES,
  PUSH_MAX_INBOUND_BURST_BYTES,
  PUSH_MAX_INBOUND_BYTES_PER_SEC,
  PUSH_MAX_KEYS_PER_CONNECTION,
  PUSH_PING_INTERVAL_MS,
  PUSH_RECONNECT_BASE_MS,
  PUSH_SSE_REOPEN_GAP_MS,
  PUSH_UNSUPPORTED_STATUSES,
  PUSH_WS_BUDGET_TRIPS_BEFORE_SSE,
  PushCapabilityCache,
  RELAY_PAYLOAD_MIN_BYTES,
  RelayPushSubscriber,
  type RelayPushStateEvent,
  type RelayWebSocketLike,
  toRelaySseUrl,
  toRelayWebSocketUrl,
  verifyPushUpdate,
} from "../src/relaySubscribe";
// covers: core.relay-client

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface ParsedWsFrame {
  opcode: number;
  payload: Buffer;
}

function drainWsFrames(state: { buf: Buffer }): ParsedWsFrame[] {
  const out: ParsedWsFrame[] = [];
  while (state.buf.length >= 2) {
    const b0 = state.buf[0];
    const b1 = state.buf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let offset = 2;
    let len = b1 & 0x7f;
    if (len === 126) {
      if (state.buf.length < 4) break;
      len = state.buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (state.buf.length < 10) break;
      len = Number(state.buf.readBigUInt64BE(2));
      offset = 10;
    }
    const maskBytes = masked ? 4 : 0;
    if (state.buf.length < offset + maskBytes + len) break;
    const mask = masked ? state.buf.subarray(offset, offset + 4) : null;
    offset += maskBytes;
    const payload = Buffer.from(state.buf.subarray(offset, offset + len));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    state.buf = state.buf.subarray(offset + len);
    out.push({ opcode, payload });
  }
  return out;
}

interface MockWsClient {
  readonly keys: Set<string>;
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

interface MockSseClient {
  readonly keys: Set<string>;
  writeRaw(chunk: string): void;
  close(): void;
}

interface LivePushRelayOptions {
  wsUpgradeStatus?: number;
  sseStatus?: number;
  sseHeaders?: Record<string, string>;
  sseBodyJson?: unknown;
  maxKeysPerConnection?: number;
  maxKeysPerIp?: number;
  rejectSubscribesLeft?: { code: string; error: string; count: number };
  splitSseCrLf?: boolean;
  /** The path of every stream open now died with no close (a NAT drop): their frames go unanswered; new ones pass. */
  silent?: boolean;
}

interface LivePushRelay {
  readonly url: string;
  readonly wsUpgrades: string[];
  readonly sseRequests: string[];
  readonly wsMessagesReceived: Array<Record<string, unknown>>;
  readonly wsClients: Set<MockWsClient>;
  readonly sseClients: Set<MockSseClient>;
  readonly cached: Map<string, { seq: bigint; payload: Uint8Array }>;
  putAndFanout(key: string, seq: bigint, payload: Uint8Array): void;
  pushRawUpdate(key: string, seq: string, packetB64: string): void;
  dropAllConnections(code?: number): void;
  setBehavior(patch: Partial<LivePushRelayOptions>): void;
  close(): Promise<void>;
}

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
});

async function startMockPushRelay(initialOptions: LivePushRelayOptions = {}): Promise<LivePushRelay> {
  const opts: LivePushRelayOptions = { maxKeysPerConnection: 256, ...initialOptions };
  const wsUpgrades: string[] = [];
  const sseRequests: string[] = [];
  const wsMessagesReceived: Array<Record<string, unknown>> = [];
  const wsClients = new Set<MockWsClient>();
  const sseClients = new Set<MockSseClient>();
  const cached = new Map<string, { seq: bigint; payload: Uint8Array }>();
  const rawSockets = new Set<Duplex>();
  const silentClients = new WeakSet<MockWsClient>();

  const sendUpdateToSse = (client: MockSseClient, key: string, seqStr: string, packetB64: string) => {
    const dataLine = JSON.stringify({ key, seq: seqStr, packet: packetB64 });
    if (opts.splitSseCrLf) {
      client.writeRaw(`: ping\r`);
      client.writeRaw(`\nevent: update\r`);
      client.writeRaw(`\nid: ${seqStr}\r`);
      client.writeRaw(`\ndata: ${dataLine}\r`);
      client.writeRaw(`\n\r`);
      client.writeRaw(`\n`);
    } else {
      client.writeRaw(`event: update\nid: ${seqStr}\ndata: ${dataLine}\n\n`);
    }
  };

  const handleHttp = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/subscribe") {
      sseRequests.push(`${url.pathname}${url.search}`);
      if (opts.sseStatus && opts.sseStatus !== 200) {
        const headers: Record<string, string> = { "Content-Type": "application/json", ...opts.sseHeaders };
        res.writeHead(opts.sseStatus, headers);
        res.end(JSON.stringify(opts.sseBodyJson ?? { error: `HTTP ${opts.sseStatus}` }));
        return;
      }
      const param = url.searchParams.get("keys") ?? "";
      const keys = param.split(",").map((k) => k.trim()).filter(Boolean);
      if (keys.length === 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "At least one key is required" }));
        return;
      }
      const maxCap = opts.maxKeysPerConnection ?? 256;
      if (keys.length > maxCap) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          code: "max_keys_per_connection",
          error: `At most ${maxCap} keys per connection`,
        }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        ...opts.sseHeaders,
      });
      const client: MockSseClient = {
        keys: new Set(keys),
        writeRaw: (chunk) => {
          if (!res.writableEnded && !res.destroyed) res.write(chunk);
        },
        close: () => {
          sseClients.delete(client);
          if (!res.writableEnded && !res.destroyed) res.end();
        },
      };
      sseClients.add(client);
      const cleanup = () => { sseClients.delete(client); };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.write(`event: subscribed\ndata: ${JSON.stringify({ keys, count: keys.length })}\n\n`);
      if (url.searchParams.get("initial") !== "0") {
        for (const k of keys) {
          const hit = cached.get(k);
          if (hit) sendUpdateToSse(client, k, hit.seq.toString(), toBase64(hit.payload));
        }
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  };

  const server: Server = createServer(handleHttp);
  server.on("connection", (sock) => {
    rawSockets.add(sock);
    sock.on("close", () => rawSockets.delete(sock));
  });

  server.on("upgrade", (req, socket) => {
    rawSockets.add(socket);
    socket.on("close", () => rawSockets.delete(socket));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    wsUpgrades.push(`${url.pathname}${url.search}`);

    if (opts.wsUpgradeStatus && opts.wsUpgradeStatus !== 101) {
      socket.write(`HTTP/1.1 ${opts.wsUpgradeStatus} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      socket.end();
      return;
    }
    if (url.pathname !== "/subscribe" && url.pathname !== "/") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const wsKey = req.headers["sec-websocket-key"];
    if (typeof wsKey !== "string") {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const client: MockWsClient = {
      keys: new Set(),
      sendText: (text) => {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
      },
      sendBinary: (bytes) => {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x2, Buffer.from(bytes)));
      },
      close: (code = 1001, reason = "Closing") => {
        wsClients.delete(client);
        if (!socket.destroyed) {
          const reasonBytes = Buffer.from(reason, "utf8");
          const body = Buffer.alloc(2 + reasonBytes.length);
          body.writeUInt16BE(code, 0);
          reasonBytes.copy(body, 2);
          socket.write(encodeWsFrame(0x8, body));
          socket.end();
        }
      },
      terminate: () => {
        wsClients.delete(client);
        socket.destroy();
      },
    };
    wsClients.add(client);
    const frameBuf = { buf: Buffer.alloc(0) };

    socket.on("data", (chunk: Buffer) => {
      frameBuf.buf = Buffer.concat([frameBuf.buf, chunk]);
      for (const frame of drainWsFrames(frameBuf)) {
        if (frame.opcode === 0x8) {
          wsClients.delete(client);
          if (!socket.destroyed) {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.end();
          }
          return;
        }
        if (frame.opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0xa, frame.payload));
          continue;
        }
        if (frame.opcode !== 0x1 || silentClients.has(client)) continue;
        const msg = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        wsMessagesReceived.push(msg);
        if (msg.op === "ping") {
          client.sendText(JSON.stringify({ op: "pong" }));
          continue;
        }
        if (msg.op === "subscribe" && Array.isArray(msg.keys)) {
          if (opts.rejectSubscribesLeft && opts.rejectSubscribesLeft.count > 0) {
            opts.rejectSubscribesLeft.count--;
            client.sendText(JSON.stringify({
              op: "error",
              code: opts.rejectSubscribesLeft.code,
              error: opts.rejectSubscribesLeft.error,
            }));
            continue;
          }
          const added: string[] = [];
          for (const k of msg.keys) {
            if (typeof k === "string" && !client.keys.has(k)) added.push(k);
          }
          const maxCap = opts.maxKeysPerConnection ?? 256;
          if (client.keys.size + added.length > maxCap) {
            client.sendText(JSON.stringify({
              op: "error",
              code: "max_keys_per_connection",
              error: `At most ${maxCap} keys per connection`,
            }));
            continue;
          }
          if (opts.maxKeysPerIp !== undefined) {
            let ipTotal = 0;
            for (const c of wsClients) ipTotal += c.keys.size;
            for (const c of sseClients) ipTotal += c.keys.size;
            if (ipTotal + added.length > opts.maxKeysPerIp) {
              client.sendText(JSON.stringify({
                op: "error",
                code: "max_keys_per_ip",
                error: `At most ${opts.maxKeysPerIp} keys per address`,
              }));
              continue;
            }
          }
          for (const k of added) client.keys.add(k);
          client.sendText(JSON.stringify({ op: "subscribed", keys: added, count: client.keys.size }));
          if (msg.initial !== false) {
            for (const k of added) {
              const hit = cached.get(k);
              if (hit) {
                client.sendText(JSON.stringify({
                  op: "update",
                  key: k,
                  seq: hit.seq.toString(),
                  packet: toBase64(hit.payload),
                }));
              }
            }
          }
          continue;
        }
        if (msg.op === "unsubscribe" && Array.isArray(msg.keys)) {
          const removed: string[] = [];
          for (const k of msg.keys) {
            if (typeof k === "string" && client.keys.delete(k)) removed.push(k);
          }
          client.sendText(JSON.stringify({ op: "unsubscribed", keys: removed, count: client.keys.size }));
        }
      }
    });
    socket.on("close", () => wsClients.delete(client));
    socket.on("error", () => wsClients.delete(client));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const relay: LivePushRelay = {
    url: `http://127.0.0.1:${port}`,
    wsUpgrades,
    sseRequests,
    wsMessagesReceived,
    wsClients,
    sseClients,
    cached,
    putAndFanout(key, seq, payload) {
      cached.set(key, { seq, payload });
      relay.pushRawUpdate(key, seq.toString(), toBase64(payload));
    },
    pushRawUpdate(key, seq, packetB64) {
      const wsFrame = JSON.stringify({ op: "update", key, seq, packet: packetB64 });
      for (const client of [...wsClients]) {
        if (client.keys.has(key)) client.sendText(wsFrame);
      }
      for (const client of [...sseClients]) {
        if (client.keys.has(key)) sendUpdateToSse(client, key, seq, packetB64);
      }
    },
    dropAllConnections(code = 1001) {
      for (const client of [...wsClients]) client.close(code, "The relay is stopping");
      for (const client of [...sseClients]) client.close();
    },
    setBehavior(patch) {
      Object.assign(opts, patch);
      if (patch.silent) for (const client of wsClients) silentClients.add(client);
    },
    async close() {
      for (const client of [...wsClients]) client.terminate();
      for (const client of [...sseClients]) client.close();
      for (const sock of [...rawSockets]) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  activeCleanups.push(() => relay.close());
  return relay;
}

function makePacket(identity: Identity, seq: bigint, value = `v-${seq}`): Uint8Array {
  return createRelayPayload(identity, [{ label: "_msg", value, ttl: 60 }], seq);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("RelayPushSubscriber wire helpers and verifyPushUpdate", () => {
  it("formats WebSocket and SSE /subscribe URLs and JSON wire frames matching pkarr-relay", () => {
    expect(toRelayWebSocketUrl("https://pkarr.miguelmedeiros.dev/")).toBe("wss://pkarr.miguelmedeiros.dev/subscribe");
    expect(toRelayWebSocketUrl("http://127.0.0.1:49490/pkarr/")).toBe("ws://127.0.0.1:49490/pkarr/subscribe");
    const id = createIdentity();
    expect(toRelaySseUrl("https://relay.example", [id.pubKeyZ32], true)).toBe(
      `https://relay.example/subscribe?keys=${id.pubKeyZ32}`,
    );
    expect(toRelaySseUrl("https://relay.example", [id.pubKeyZ32], false)).toBe(
      `https://relay.example/subscribe?keys=${id.pubKeyZ32}&initial=0`,
    );
    expect(JSON.parse(encodeSubscribeFrame([id.pubKeyZ32], true))).toEqual({
      op: "subscribe",
      keys: [id.pubKeyZ32],
      initial: true,
    });
    expect(JSON.parse(encodeUnsubscribeFrame([id.pubKeyZ32]))).toEqual({
      op: "unsubscribe",
      keys: [id.pubKeyZ32],
    });
    expect(JSON.parse(encodePingFrame())).toEqual({ op: "ping" });
    for (const status of [404, 405, 501, 426]) {
      expect(isPushUnsupportedStatus(status)).toBe(true);
    }
    expect(isPushUnsupportedStatus(429)).toBe(false);
    expect(isPushUnsupportedStatus(503)).toBe(false);
    expect(PUSH_UNSUPPORTED_STATUSES).toEqual([404, 405, 501, 426]);
    for (const status of PUSH_UNSUPPORTED_STATUSES) expect(isPushUnsupportedStatus(status)).toBe(true);
  });

  it("enforces canonical z32, BEP44 size bounds (84..1072 B), seq matching, future skew, monotonic guard, and Ed25519 signature", () => {
    const nowMs = 1_800_000_000_000;
    const alice = createIdentity();
    const attacker = createIdentity();
    const watched = new Set([alice.pubKeyZ32]);

    const validBytes = makePacket(alice, 500n, "hello");
    const ok = verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "500",
      packet: toBase64(validBytes),
      watchedKeys: watched,
      nowMs,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.packet.timestampMicros).toBe(500n);
      expect(ok.packet.records[0]?.value).toBe("hello");
    }

    // Non-canonical 52-char z32 (flipped trailing padding bits that still decode to the same 32 bytes).
    const rawKey = fromZ32(alice.pubKeyZ32);
    const alphabet = "ybndrfg8ejkmcpqxot1uwisza345h769";
    const lastIdx = alphabet.indexOf(alice.pubKeyZ32[51]);
    const nonCanonical = alice.pubKeyZ32.slice(0, 51) + alphabet[lastIdx ^ 1];
    expect(toZ32(rawKey)).toBe(alice.pubKeyZ32);
    expect(verifyPushUpdate({
      key: nonCanonical,
      seq: "500",
      packet: toBase64(validBytes),
      watchedKeys: new Set([nonCanonical, alice.pubKeyZ32]),
      nowMs,
    })).toEqual({ ok: false, reason: "invalid_key" });

    // Unsubscribed key.
    expect(verifyPushUpdate({
      key: attacker.pubKeyZ32,
      seq: "500",
      packet: toBase64(makePacket(attacker, 500n)),
      watchedKeys: watched,
      nowMs,
    })).toEqual({ ok: false, reason: "unsubscribed_key" });

    // Invalid seq encodings (leading zero, negative, non-string) and envelope/payload seq mismatch.
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "0500",
      packet: toBase64(validBytes),
      watchedKeys: watched,
      nowMs,
    })).toEqual({ ok: false, reason: "invalid_seq" });
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "501",
      packet: toBase64(validBytes),
      watchedKeys: watched,
      nowMs,
    })).toEqual({ ok: false, reason: "seq_mismatch" });

    // BEP44 size bounds: < 84 bytes and > 1,072 bytes, plus malformed base64.
    const shortDns = new Uint8Array(11); // 64 + 8 + 11 = 83 bytes (< RELAY_PAYLOAD_MIN_BYTES)
    const shortPayload = signRelayPayload(alice, shortDns, 501n);
    expect(shortPayload.length).toBe(RELAY_PAYLOAD_MIN_BYTES - 1);
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "501",
      packet: toBase64(shortPayload),
      watchedKeys: watched,
      nowMs,
    })).toEqual({ ok: false, reason: "packet_size" });

    const oversizeRaw = new Uint8Array(RELAY_PAYLOAD_MAX_BYTES + 1);
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "501",
      packet: toBase64(oversizeRaw),
      watchedKeys: watched,
      nowMs,
    })).toEqual({ ok: false, reason: "packet_size" });

    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "501",
      packet: "not valid base64!!!",
      watchedKeys: watched,
      nowMs,
    })).toEqual({ ok: false, reason: "invalid_packet" });

    // Future-skew rejection (> nowMs + PKARR_FUTURE_SKEW_MS).
    const farFutureSeq = BigInt(nowMs + PKARR_FUTURE_SKEW_MS + 60_000) * 1000n;
    const futureBytes = makePacket(alice, farFutureSeq, "future");
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: farFutureSeq.toString(),
      packet: toBase64(futureBytes),
      watchedKeys: watched,
      nowMs,
    })).toEqual({ ok: false, reason: "future_skew" });

    // Strict monotonic seq guard: equal and older seq rejected.
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "500",
      packet: toBase64(validBytes),
      watchedKeys: watched,
      highestSeq: 500n,
      nowMs,
    })).toEqual({ ok: false, reason: "stale_seq" });
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "500",
      packet: toBase64(validBytes),
      watchedKeys: watched,
      highestSeq: 600n,
      nowMs,
    })).toEqual({ ok: false, reason: "stale_seq" });

    // Forged signature (signed by attacker, pushed as alice).
    const forged = makePacket(attacker, 700n, "pwn");
    expect(verifyPushUpdate({
      key: alice.pubKeyZ32,
      seq: "700",
      packet: toBase64(forged),
      watchedKeys: watched,
      highestSeq: 500n,
      nowMs,
    })).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("expires PushCapabilityCache entries after TTL and on backward clock jumps", () => {
    const cache = new PushCapabilityCache(PUSH_CAPABILITY_TTL_MS);
    cache.mark("https://relay.example", "unsupported", 1_000);
    expect(cache.get("https://relay.example", 1_000 + PUSH_CAPABILITY_TTL_MS - 1)).toBe("unsupported");
    expect(cache.get("https://relay.example", 1_000 + PUSH_CAPABILITY_TTL_MS)).toBe("unknown");

    cache.mark("https://relay.example", "ws", 50_000);
    // Backward clock jump invalidates stale clock entry safely.
    expect(cache.get("https://relay.example", 49_999)).toBe("unknown");
  });
});

describe("RelayPushSubscriber live WebSocket and SSE integration", () => {
  it("multiplexes watched keys onto 1 WebSocket and delivers verified push updates over it", async () => {
    const relay = await startMockPushRelay();
    const sub = new RelayPushSubscriber({ relays: [relay.url] });
    activeCleanups.push(() => sub.close());

    const alice = createIdentity();
    const bob = createIdentity();
    const received: Array<{ key: string; value: string; transport: string }> = [];

    sub.watch(alice.pubKeyZ32, (pkt, meta) => {
      received.push({ key: pkt.pubKeyZ32, value: pkt.records[0]?.value ?? "", transport: meta.transport });
    });
    sub.watch(bob.pubKeyZ32, (pkt, meta) => {
      received.push({ key: pkt.pubKeyZ32, value: pkt.records[0]?.value ?? "", transport: meta.transport });
    });

    await waitFor(() => relay.wsClients.size === 1 && [...relay.wsClients][0].keys.size === 2);
    expect(relay.wsUpgrades).toHaveLength(1);
    expect(sub.pushSupport(relay.url)).toBe("ws");

    // The subscriber never reads a relay: an update its listeners hear came over the one WebSocket, however long the
    // host took to bring it.
    relay.putAndFanout(alice.pubKeyZ32, 1_000n, makePacket(alice, 1_000n, "instant-push"));

    await waitFor(() => received.length > 0);
    expect(received).toEqual([{ key: alice.pubKeyZ32, value: "instant-push", transport: "ws" }]);
    expect(relay.wsUpgrades).toHaveLength(1);
  });

  it("coalesces dynamic watch/unwatch bursts and respects per-connection key caps with slot promotion", async () => {
    const relay = await startMockPushRelay();
    const sub = new RelayPushSubscriber({ relays: [relay.url], maxKeysPerConnection: 2 });
    activeCleanups.push(() => sub.close());

    const k1 = createIdentity();
    const k2 = createIdentity();
    const k3 = createIdentity();
    const k4 = createIdentity();
    const hits: string[] = [];

    // Synchronous burst: k2 is watched and immediately unwatched in the same tick; k4 exceeds cap=2.
    const unwatch1 = sub.watch(k1.pubKeyZ32, () => hits.push("k1"));
    const unwatch2 = sub.watch(k2.pubKeyZ32, () => hits.push("k2"));
    sub.watch(k3.pubKeyZ32, () => hits.push("k3"));
    sub.watch(k4.pubKeyZ32, () => hits.push("k4"));
    unwatch2();

    await waitFor(() => relay.wsMessagesReceived.length >= 1);
    expect(relay.wsMessagesReceived).toEqual([
      { op: "subscribe", keys: [k1.pubKeyZ32, k3.pubKeyZ32], initial: true },
    ]);

    // Unwatching k1 frees a slot on the connection: `unsubscribe [k1]` is sent before `subscribe [k4]`.
    unwatch1();
    await waitFor(() => relay.wsMessagesReceived.length >= 3);
    expect(relay.wsMessagesReceived.slice(1)).toEqual([
      { op: "unsubscribe", keys: [k1.pubKeyZ32] },
      { op: "subscribe", keys: [k4.pubKeyZ32], initial: true },
    ]);

    relay.putAndFanout(k4.pubKeyZ32, 10n, makePacket(k4, 10n));
    await waitFor(() => hits.includes("k4"));
    expect(hits).toEqual(["k4"]);
  });

  it("rejects forged signatures without poisoning monotonic seq, ignores unsubscribed keys, and drops replays/older seq", async () => {
    const relay = await startMockPushRelay();
    const sub = new RelayPushSubscriber({ relays: [relay.url] });
    activeCleanups.push(() => sub.close());

    const victim = createIdentity();
    const attacker = createIdentity();
    const unsubscribed = createIdentity();
    const acceptedSeqs: bigint[] = [];

    sub.watch(victim.pubKeyZ32, (pkt) => {
      acceptedSeqs.push(pkt.timestampMicros);
    });
    await waitFor(() => relay.wsClients.size === 1 && [...relay.wsClients][0].keys.has(victim.pubKeyZ32));
    const wsClient = [...relay.wsClients][0];

    // 1. Adversarial forged packet with a huge seq (999_999n) must be rejected and MUST NOT advance highestVerifiedSeq.
    const forgedHighSeq = makePacket(attacker, 999_999n, "forged");
    wsClient.sendText(JSON.stringify({
      op: "update",
      key: victim.pubKeyZ32,
      seq: "999999",
      packet: toBase64(forgedHighSeq),
    }));

    // 2. Unsolicited update for an unsubscribed key sent directly down the open socket must be ignored.
    wsClient.sendText(JSON.stringify({
      op: "update",
      key: unsubscribed.pubKeyZ32,
      seq: "500",
      packet: toBase64(makePacket(unsubscribed, 500n, "unsolicited")),
    }));

    // 3. Small binary frame and malformed JSON text frame are ignored without tearing down the connection.
    wsClient.sendBinary(new Uint8Array([1, 2, 3, 4]));
    wsClient.sendText("not-json");

    // 4. Legitimate packet at seq=200n succeeds (proving forged 999_999n did not poison monotonic state).
    const p200 = makePacket(victim, 200n, "v200");
    relay.putAndFanout(victim.pubKeyZ32, 200n, p200);
    await waitFor(() => acceptedSeqs.length === 1);
    expect(acceptedSeqs).toEqual([200n]);

    // 5. Replay of seq=200n and stale seq=199n are silently dropped; seq=201n is delivered.
    wsClient.sendText(JSON.stringify({
      op: "update",
      key: victim.pubKeyZ32,
      seq: "200",
      packet: toBase64(p200),
    }));
    wsClient.sendText(JSON.stringify({
      op: "update",
      key: victim.pubKeyZ32,
      seq: "199",
      packet: toBase64(makePacket(victim, 199n, "v199")),
    }));
    relay.putAndFanout(victim.pubKeyZ32, 201n, makePacket(victim, 201n, "v201"));

    await waitFor(() => acceptedSeqs.length === 2);
    expect(acceptedSeqs).toEqual([200n, 201n]);
    expect(sub.highestVerifiedSeq(victim.pubKeyZ32)).toBe(201n);
  });

  it("falls back automatically to SSE when WebSocket upgrade is blocked and handles split CRLF chunks", async () => {
    const relay = await startMockPushRelay({ wsUpgradeStatus: 403, splitSseCrLf: true });
    const sub = new RelayPushSubscriber({ relays: [relay.url], sseReopenGapMs: 0 });
    activeCleanups.push(() => sub.close());

    const alice = createIdentity();
    const bob = createIdentity();
    const delivered: Array<{ key: string; seq: bigint; transport: string }> = [];

    sub.watch(alice.pubKeyZ32, (pkt, meta) => {
      delivered.push({ key: pkt.pubKeyZ32, seq: pkt.timestampMicros, transport: meta.transport });
    });

    await waitFor(() => relay.sseClients.size === 1 && sub.pushSupport(relay.url) === "sse");
    expect(sub.pushSupport(relay.url)).toBe("sse");

    relay.putAndFanout(alice.pubKeyZ32, 42n, makePacket(alice, 42n, "over-sse"));
    await waitFor(() => delivered.length === 1);
    expect(delivered[0]).toEqual({ key: alice.pubKeyZ32, seq: 42n, transport: "sse" });

    // Watching a second key reopens SSE with both keys without re-delivering alice's seq=42n snapshot.
    sub.watch(bob.pubKeyZ32, (pkt, meta) => {
      delivered.push({ key: pkt.pubKeyZ32, seq: pkt.timestampMicros, transport: meta.transport });
    });
    await waitFor(() => relay.sseClients.size === 1 && [...relay.sseClients][0].keys.has(bob.pubKeyZ32));

    relay.putAndFanout(bob.pubKeyZ32, 77n, makePacket(bob, 77n, "bob-sse"));
    await waitFor(() => delivered.length === 2);
    expect(delivered).toEqual([
      { key: alice.pubKeyZ32, seq: 42n, transport: "sse" },
      { key: bob.pubKeyZ32, seq: 77n, transport: "sse" },
    ]);

    // Also verify Node 22 Undici behavior where a failed HTTP upgrade emits `error` while `readyState === 0`
    // and never emits `close`: SSE fallback must start immediately without waiting for `connectTimeoutMs`.
    const node22Sub = new RelayPushSubscriber({
      relays: [relay.url],
      connectTimeoutMs: 10_000,
      createWebSocket: () => ({
        readyState: 0,
        send: () => {},
        close: () => {},
        addEventListener: (type, listener) => {
          if (type === "error") queueMicrotask(() => (listener as () => void)());
        },
      }),
    });
    activeCleanups.push(() => node22Sub.close());
    const carol = createIdentity();
    let carolDelivered = false;
    node22Sub.watch(carol.pubKeyZ32, () => { carolDelivered = true; });
    await waitFor(() => node22Sub.pushSupport(relay.url) === "sse", 500);
    relay.putAndFanout(carol.pubKeyZ32, 99n, makePacket(carol, 99n, "carol-node22"));
    await waitFor(() => carolDelivered, 500);
    expect(carolDelivered).toBe(true);
  });

  it("caches 404/405/501/426 non-push relays for 1h TTL without retrying until TTL expiry or networkChanged()", async () => {
    for (const status of [404, 405, 501, 426]) {
      let fakeNow = 1_000_000;
      const states: RelayPushStateEvent[] = [];
      const relay = await startMockPushRelay({ wsUpgradeStatus: status, sseStatus: status });
      const sub = new RelayPushSubscriber({
        relays: [relay.url],
        now: () => fakeNow,
        onRelayState: (ev) => states.push(ev),
      });
      activeCleanups.push(() => sub.close());

      const k1 = createIdentity();
      const k2 = createIdentity();
      sub.watch(k1.pubKeyZ32, () => {});

      await waitFor(() => sub.pushSupport(relay.url) === "unsupported");
      expect(states.at(-1)?.state).toBe("unsupported");
      const upgradesAfterProbe = relay.wsUpgrades.length;
      const sseAfterProbe = relay.sseRequests.length;

      // Watching another key 30 minutes later hits zero network requests while cached as unsupported.
      fakeNow += 30 * 60_000;
      sub.watch(k2.pubKeyZ32, () => {});
      await new Promise((r) => setTimeout(r, 25));
      expect(relay.wsUpgrades.length).toBe(upgradesAfterProbe);
      expect(relay.sseRequests.length).toBe(sseAfterProbe);

      // Once the relay upgrades to push-capable and networkChanged() fires, it probes again and connects.
      relay.setBehavior({ wsUpgradeStatus: 101, sseStatus: 200 });
      sub.networkChanged();
      await waitFor(() => sub.pushSupport(relay.url) === "ws" && relay.wsClients.size === 1);
      // Open comes before the relay reads the `subscribe` frame: under load, its keys were still empty here.
      await waitFor(() => [...relay.wsClients][0].keys.size === 2);
      expect([...relay.wsClients][0].keys).toEqual(new Set([k1.pubKeyZ32, k2.pubKeyZ32]));

      sub.close();
      await relay.close();
    }
  });

  it("reconnects with backoff on transient drop, re-subscribes active keys, deduplicates snapshots, and closes cleanly", async () => {
    const relay = await startMockPushRelay();
    const sub = new RelayPushSubscriber({
      relays: [relay.url],
      reconnectBaseMs: 25,
      reconnectMaxMs: 100,
      random: () => 0.5,
    });
    activeCleanups.push(() => sub.close());

    const alice = createIdentity();
    const bob = createIdentity();
    const seen: Array<{ key: string; seq: bigint }> = [];

    sub.watch(alice.pubKeyZ32, (pkt) => seen.push({ key: pkt.pubKeyZ32, seq: pkt.timestampMicros }));
    sub.watch(bob.pubKeyZ32, (pkt) => seen.push({ key: pkt.pubKeyZ32, seq: pkt.timestampMicros }));

    await waitFor(() => relay.wsClients.size === 1 && [...relay.wsClients][0].keys.size === 2);

    // Deliver initial update for alice before drop.
    relay.putAndFanout(alice.pubKeyZ32, 100n, makePacket(alice, 100n, "before-drop"));
    await waitFor(() => seen.length === 1);

    // Drop server connection and publish a newer record for bob while disconnected.
    relay.dropAllConnections(1001);
    relay.cached.set(bob.pubKeyZ32, { seq: 300n, payload: makePacket(bob, 300n, "during-drop") });

    // Client reconnects, re-subscribes both keys, drops duplicate alice seq=100n snapshot, and delivers bob seq=300n.
    await waitFor(() => seen.length === 2);
    expect(seen).toEqual([
      { key: alice.pubKeyZ32, seq: 100n },
      { key: bob.pubKeyZ32, seq: 300n },
    ]);

    sub.close();
    await waitFor(() => relay.wsClients.size === 0);
  });

  it("a return to the app keeps a connected stream as it is, and a network change opens it again", async () => {
    const relay = await startMockPushRelay();
    const sub = new RelayPushSubscriber({ relays: [relay.url] });
    activeCleanups.push(() => sub.close());
    const alice = createIdentity();
    const bob = createIdentity();
    sub.watch(alice.pubKeyZ32, () => {});
    sub.watch(bob.pubKeyZ32, () => {});
    await waitFor(() => relay.wsClients.size === 1 && [...relay.wsClients][0].keys.size === 2);
    const [client] = [...relay.wsClients];
    const upgrades = relay.wsUpgrades.length;

    // The stream still up: no new connection, so the relay sends no snapshot of its keys again.
    sub.networkChanged({ returned: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(relay.wsUpgrades.length).toBe(upgrades);
    expect([...relay.wsClients]).toEqual([client]);
    expect(sub.isPushed(alice.pubKeyZ32) && sub.isPushed(bob.pubKeyZ32)).toBe(true);

    // Another network: the old stream may be gone without a word, so it is opened again.
    sub.networkChanged();
    await waitFor(() => relay.wsUpgrades.length === upgrades + 1 && relay.wsClients.size === 1 && [...relay.wsClients][0].keys.size === 2);
    expect([...relay.wsClients][0]).not.toBe(client);
  });

  it("a return to the app pings the stream it keeps, and one that does not answer is opened again", async () => {
    const relay = await startMockPushRelay();
    const sub = new RelayPushSubscriber({ relays: [relay.url], returnPongTimeoutMs: 1_000 });
    activeCleanups.push(() => sub.close());
    const alice = createIdentity();
    sub.watch(alice.pubKeyZ32, () => {});
    await waitFor(() => relay.wsClients.size === 1 && [...relay.wsClients][0].keys.size === 1);
    const upgrades = relay.wsUpgrades.length;

    // It answers: kept as it is.
    sub.networkChanged({ returned: true });
    await waitFor(() => relay.wsMessagesReceived.some((m) => m.op === "ping"));
    await new Promise((r) => setTimeout(r, 1_200));
    expect(relay.wsUpgrades.length).toBe(upgrades);

    // Its path died while away with no close: before, it passed for up until the next pings (a minute), its key unread.
    relay.setBehavior({ silent: true });
    sub.networkChanged({ returned: true });
    await waitFor(() => relay.wsUpgrades.length > upgrades && sub.isPushed(alice.pubKeyZ32), 10_000);
  }, 20_000);

  it("a return to the app reconnects a dropped stream now, not after its wait between attempts", async () => {
    const relay = await startMockPushRelay();
    const sub = new RelayPushSubscriber({ relays: [relay.url], reconnectBaseMs: 60_000, reconnectMaxMs: 60_000, random: () => 0.5 });
    activeCleanups.push(() => sub.close());
    const alice = createIdentity();
    sub.watch(alice.pubKeyZ32, () => {});
    // Pushed first, so that not pushed after the drop means this side read the close: the relay forgets its client at
    // once, and a return before the close arrives keeps the socket (a ping), then backs off the full wait when it closes.
    await waitFor(() => relay.wsClients.size === 1 && [...relay.wsClients][0].keys.size === 1 && sub.isPushed(alice.pubKeyZ32));
    const upgrades = relay.wsUpgrades.length;
    relay.dropAllConnections(1001);
    await waitFor(() => !sub.isPushed(alice.pubKeyZ32) && relay.wsClients.size === 0);

    // Well under the 60 s wait between attempts, so only a reconnect held for that wait fails; a loaded runner can take
    // over a second to reopen the socket.
    sub.networkChanged({ returned: true });
    await waitFor(() => relay.wsUpgrades.length === upgrades + 1 && sub.isPushed(alice.pubKeyZ32), 10_000);
  }, 20_000);

  it("adapts when a relay enforces a smaller server-side max_keys_per_connection", async () => {
    const relay = await startMockPushRelay({ maxKeysPerConnection: 2 });
    const sub = new RelayPushSubscriber({ relays: [relay.url], maxKeysPerConnection: 10 });
    activeCleanups.push(() => sub.close());

    const k1 = createIdentity();
    const k2 = createIdentity();
    const k3 = createIdentity();
    const got: string[] = [];

    sub.watch(k1.pubKeyZ32, () => got.push("k1"));
    sub.watch(k2.pubKeyZ32, () => got.push("k2"));
    sub.watch(k3.pubKeyZ32, () => got.push("k3"));

    await waitFor(() => relay.wsClients.size === 1 && [...relay.wsClients][0].keys.size === 2);
    expect([...relay.wsClients][0].keys).toEqual(new Set([k1.pubKeyZ32, k2.pubKeyZ32]));

    relay.putAndFanout(k1.pubKeyZ32, 1n, makePacket(k1, 1n));
    await waitFor(() => got.length === 1);
    expect(got).toEqual(["k1"]);
    expect(sub.isPushed(k1.pubKeyZ32)).toBe(true);
    expect(sub.isPushed(k2.pubKeyZ32)).toBe(true);
    expect(sub.isPushed(k3.pubKeyZ32)).toBe(false);
  });

  it("delivers an entire >64 KiB SSE snapshot burst on a single fetch while aborting >64 KiB incomplete lines", async () => {
    const identities = Array.from({ length: 80 }, () => createIdentity());
    const pad = "x".repeat(750);
    let burstText = `event: subscribed\ndata: ${JSON.stringify({ keys: identities.map((i) => i.pubKeyZ32), count: 80 })}\n\n`;
    for (let i = 0; i < identities.length; i++) {
      const id = identities[i];
      const seq = BigInt(100 + i);
      const pktB64 = toBase64(makePacket(id, seq, `${pad}-${i}`));
      burstText += `event: update\nid: ${seq}\ndata: ${JSON.stringify({ key: id.pubKeyZ32, seq: seq.toString(), packet: pktB64 })}\n\n`;
    }
    const singleChunk = utf8Encode(burstText);
    expect(singleChunk.byteLength).toBeGreaterThan(100 * 1024);

    let fetchCount = 0;
    const sub = new RelayPushSubscriber({
      relays: ["https://sse-burst.test"],
      createWebSocket: null,
      fetch: (async (_url, init) => {
        fetchCount++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(singleChunk);
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* already closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sub.close());

    const delivered = new Set<string>();
    for (const id of identities) {
      sub.watch(id.pubKeyZ32, (pkt) => { delivered.add(pkt.pubKeyZ32); });
    }

    await waitFor(() => delivered.size === identities.length);
    expect(delivered.size).toBe(80);
    expect(fetchCount).toBe(1);
    expect(sub.isPushed(identities[0].pubKeyZ32)).toBe(true);
    sub.close();

    // Adversarial companion: a single >64 KiB incomplete line with no newline must abort and schedule reconnect.
    let rogueFetches = 0;
    const rogueStates: RelayPushStateEvent[] = [];
    const rogueSub = new RelayPushSubscriber({
      relays: ["https://sse-rogue.test"],
      createWebSocket: null,
      reconnectBaseMs: 500,
      onRelayState: (ev) => rogueStates.push(ev),
      fetch: (async () => {
        rogueFetches++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(utf8Encode("data: " + "a".repeat(70 * 1024)));
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => rogueSub.close());
    rogueSub.watch(identities[0].pubKeyZ32, () => {});
    await waitFor(() => rogueStates.some((s) => s.state === "reconnecting"));
    expect(rogueFetches).toBe(1);
  });

  it("retries WS subscribe batches refused with max_keys_per_ip or rate_limited without leaving keys stuck", async () => {
    const relay = await startMockPushRelay({ maxKeysPerIp: 2 });
    const sub = new RelayPushSubscriber({
      relays: [relay.url],
      reconnectBaseMs: 30,
      reconnectMaxMs: 80,
      random: () => 0.5,
    });
    activeCleanups.push(() => sub.close());

    const k0 = createIdentity();
    const k1 = createIdentity();
    const k2 = createIdentity();
    const k3 = createIdentity();
    const delivered: string[] = [];

    const unwatch0 = sub.watch(k0.pubKeyZ32, () => delivered.push("k0"));
    const unwatch1 = sub.watch(k1.pubKeyZ32, () => delivered.push("k1"));
    await waitFor(() => sub.isPushed(k0.pubKeyZ32) && sub.isPushed(k1.pubKeyZ32));

    // Watching k2 exceeds maxKeysPerIp=2: server refuses with `max_keys_per_ip` without closing.
    sub.watch(k2.pubKeyZ32, () => delivered.push("k2"));
    await waitFor(() => relay.wsMessagesReceived.length >= 2);
    await new Promise((r) => setTimeout(r, 15));
    expect(sub.isPushed(k2.pubKeyZ32)).toBe(false);
    expect(sub.isPushed(k0.pubKeyZ32)).toBe(true);

    // Unwatching k0 and k1 frees IP quota: client sends unsubscribe [k0, k1] and immediately subscribes [k2].
    unwatch0();
    unwatch1();
    await waitFor(() => sub.isPushed(k2.pubKeyZ32));
    relay.putAndFanout(k2.pubKeyZ32, 50n, makePacket(k2, 50n, "k2-after-free"));
    await waitFor(() => delivered.includes("k2"));
    expect(delivered).toEqual(["k2"]);

    // Transient `rate_limited` error without unwatching retries via backoff and delivers once accepted.
    relay.setBehavior({ rejectSubscribesLeft: { code: "rate_limited", error: "Rate limit exceeded", count: 1 } });
    sub.watch(k3.pubKeyZ32, () => delivered.push("k3"));
    await waitFor(() => sub.isPushed(k3.pubKeyZ32));
    relay.putAndFanout(k3.pubKeyZ32, 60n, makePacket(k3, 60n, "k3-after-backoff"));
    await waitFor(() => delivered.includes("k3"));
    expect(delivered).toEqual(["k2", "k3"]);
  });

  it("reconnects silent half-open SSE streams after PUSH_IDLE_TIMEOUT_MS while keeping streams with : ping comments open", async () => {
    vi.useFakeTimers();
    const alice = createIdentity();
    let fetches = 0;
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];

    const sub = new RelayPushSubscriber({
      relays: ["https://sse-idle.test"],
      createWebSocket: null,
      reconnectBaseMs: 100,
      random: () => 0,
      fetch: (async (_url, init) => {
        fetches++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
            controller.enqueue(utf8Encode(`event: subscribed\ndata: {"keys":["${alice.pubKeyZ32}"],"count":1}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* already closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sub.close());

    const got: bigint[] = [];
    sub.watch(alice.pubKeyZ32, (pkt) => got.push(pkt.timestampMicros));
    await vi.advanceTimersByTimeAsync(1);
    expect(fetches).toBe(1);
    expect(sub.isPushed(alice.pubKeyZ32)).toBe(true);

    // Relay `: ping` every 30 s keeps the stream alive well past 75 s without reconnecting.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      controllers[0].enqueue(utf8Encode(": ping\n\n"));
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(fetches).toBe(1);

    // Now the stream goes completely silent (half-open NAT drop): at 75 s it aborts and reconnects.
    await vi.advanceTimersByTimeAsync(PUSH_IDLE_TIMEOUT_MS + 200);
    expect(fetches).toBe(2);

    const pkt = makePacket(alice, 88n, "after-sse-idle-reconnect");
    controllers[1].enqueue(utf8Encode(
      `event: update\nid: 88\ndata: ${JSON.stringify({ key: alice.pubKeyZ32, seq: "88", packet: toBase64(pkt) })}\n\n`,
    ));
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual([88n]);
  });

  it("opens an SSE stream again for keys watched one after another once per PUSH_SSE_REOPEN_GAP_MS, with every key added meanwhile", async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 10 }, () => createIdentity());
    const urls: string[] = [];

    const sub = new RelayPushSubscriber({
      relays: ["https://sse-adds.test"],
      createWebSocket: null,
      fetch: (async (url, init) => {
        urls.push(String(url));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* already closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sub.close());

    sub.watch(ids[0].pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(urls).toHaveLength(1);
    expect(sub.isPushed(ids[0].pubKeyZ32)).toBe(true);

    // Chats starting one after another: each key reopened the stream at once, the relay sent every key's snapshot
    // again each time, and past its 30 connects a minute it refused the stream for a minute (40 keys 100 ms apart:
    // 31 opens, 505 snapshot frames, the last keys pushed after 60 s).
    for (const id of ids.slice(1)) {
      sub.watch(id.pubKeyZ32, () => {});
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(urls).toHaveLength(1);
    // The keys already pushed stay pushed while the others wait for the stream's next opening.
    expect(sub.isPushed(ids[0].pubKeyZ32)).toBe(true);
    expect(sub.isPushed(ids[9].pubKeyZ32)).toBe(false);

    await vi.advanceTimersByTimeAsync(PUSH_SSE_REOPEN_GAP_MS - 900);
    expect(urls).toHaveLength(2);
    expect(new URL(urls[1]).searchParams.get("keys")!.split(",").sort()).toEqual(ids.map((id) => id.pubKeyZ32).sort());
    expect(ids.every((id) => sub.isPushed(id.pubKeyZ32))).toBe(true);

    // A key added after a quiet spell opens the stream again at once.
    await vi.advanceTimersByTimeAsync(PUSH_SSE_REOPEN_GAP_MS);
    const late = createIdentity();
    sub.watch(late.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(urls).toHaveLength(3);
    expect(sub.isPushed(late.pubKeyZ32)).toBe(true);
  });

  it("keys watched while the SSE handshake is in flight wait for the stream's next turn too", async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 40 }, () => createIdentity());
    const urls: string[] = [];
    const sub = new RelayPushSubscriber({
      relays: ["https://sse-slow-handshake.test"],
      createWebSocket: null,
      fetch: (async (url, init) => {
        urls.push(String(url));
        // On a real network keys keep arriving while the relay answers the stream request.
        await new Promise((r) => setTimeout(r, 250));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* already closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sub.close());

    for (const id of ids) {
      sub.watch(id.pubKeyZ32, () => {});
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(PUSH_SSE_REOPEN_GAP_MS + 500);
    expect(urls.length).toBeLessThanOrEqual(3);
    expect(ids.every((id) => sub.isPushed(id.pubKeyZ32))).toBe(true);
  });

  it("a key watched during the SSE handshake, with nothing watched after it, is pushed at the stream's next turn", async () => {
    // No later `watch` comes along to notice the key, so the handshake itself must schedule the
    // stream's next turn: not reopen at once (one extra stream per key), and not forget the key.
    vi.useFakeTimers();
    const urls: string[] = [];
    const sub = new RelayPushSubscriber({
      relays: ["https://sse-handshake-last.test"],
      createWebSocket: null,
      fetch: (async (url, init) => {
        urls.push(String(url));
        await new Promise((r) => setTimeout(r, 250));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* already closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sub.close());
    const a = createIdentity();
    const b = createIdentity();

    sub.watch(a.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(100);
    sub.watch(b.pubKeyZ32, () => {}); // while the stream request is still being answered
    await vi.advanceTimersByTimeAsync(400);
    expect(urls).toHaveLength(1);
    expect(sub.isPushed(a.pubKeyZ32)).toBe(true);
    expect(sub.isPushed(b.pubKeyZ32)).toBe(false);

    await vi.advanceTimersByTimeAsync(PUSH_SSE_REOPEN_GAP_MS + 500);
    expect(urls).toHaveLength(2);
    expect(sub.isPushed(b.pubKeyZ32)).toBe(true);
  });

  it("sends default 30s WebSocket pings and reconnects silent half-open WebSockets on pong or idle timeout", async () => {
    vi.useFakeTimers();
    const alice = createIdentity();
    interface MockSock {
      sent: Array<Record<string, unknown>>;
      closed: boolean;
      answerPing: boolean;
      emitMessage: (obj: unknown) => void;
    }
    const sockets: MockSock[] = [];

    const sub = new RelayPushSubscriber({
      relays: ["https://ws-idle.test"],
      reconnectBaseMs: 100,
      random: () => 0,
      createWebSocket: () => {
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        const mock: MockSock = {
          sent: [],
          closed: false,
          answerPing: true,
          emitMessage: (obj) => {
            for (const fn of listeners.message) fn({ data: JSON.stringify(obj) });
          },
        };
        sockets.push(mock);
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            mock.sent.push(parsed);
            const keys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(keys)) {
              queueMicrotask(() => mock.emitMessage({ op: "subscribed", keys, count: keys.length }));
            } else if (parsed.op === "ping" && mock.answerPing) {
              queueMicrotask(() => mock.emitMessage({ op: "pong" }));
            }
          },
          close: () => {
            mock.closed = true;
            ws.readyState = 3;
          },
          addEventListener: (type, fn) => {
            listeners[type]?.push(fn as (ev?: unknown) => void);
          },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => sub.close());

    sub.watch(alice.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(1);
    expect(sub.isPushed(alice.pubKeyZ32)).toBe(true);

    // At 30 s (`PUSH_PING_INTERVAL_MS`), client sends `{"op":"ping"}` and server answers `{"op":"pong"}`.
    await vi.advanceTimersByTimeAsync(PUSH_PING_INTERVAL_MS);
    expect(sockets[0].sent.some((m) => m.op === "ping")).toBe(true);
    expect(sockets).toHaveLength(1);

    // Simulate half-open drop: server stops answering `ping`. Next two ticks send ping, detect missing pong, and reconnect.
    sockets[0].answerPing = false;
    await vi.advanceTimersByTimeAsync(PUSH_PING_INTERVAL_MS * 2 + 200);
    expect(sockets[0].closed).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(sub.isPushed(alice.pubKeyZ32)).toBe(true);

    // Even when client pings are disabled (`pingIntervalMs: 0`), `PUSH_IDLE_TIMEOUT_MS` (75 s) reconnects a silent WS.
    let noPingOpens = 0;
    const noPingSub = new RelayPushSubscriber({
      relays: ["https://ws-noping.test"],
      pingIntervalMs: 0,
      reconnectBaseMs: 100,
      random: () => 0,
      createWebSocket: () => {
        noPingOpens++;
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const keys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(keys)) {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys, count: keys.length }) });
                }
              });
            } else if (parsed.op === "ping") {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "pong" }) });
                }
              });
            }
          },
          close: () => { ws.readyState = 3; },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => noPingSub.close());
    noPingSub.watch(alice.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(noPingOpens).toBe(1);
    await vi.advanceTimersByTimeAsync(PUSH_IDLE_TIMEOUT_MS + 200);
    expect(noPingOpens).toBe(2);
  });

  it("automatically re-probes an unsupported relay when the 1h capability TTL expires without new watch calls", async () => {
    vi.useFakeTimers();
    const alice = createIdentity();
    let pushEnabled = false;
    let sseCalls = 0;

    const sub = new RelayPushSubscriber({
      relays: ["https://upgrade-later.test"],
      createWebSocket: null,
      fetch: (async (_url, init) => {
        sseCalls++;
        if (!pushEnabled) {
          return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(utf8Encode(`event: subscribed\ndata: {"keys":["${alice.pubKeyZ32}"],"count":1}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sub.close());

    sub.watch(alice.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(sseCalls).toBe(1);
    expect(sub.pushSupport("https://upgrade-later.test")).toBe("unsupported");
    expect(sub.isPushed(alice.pubKeyZ32)).toBe(false);

    // Relay deploys push support mid-hour; when the 1h TTL expires, the subscriber re-probes on its own.
    pushEnabled = true;
    await vi.advanceTimersByTimeAsync(PUSH_CAPABILITY_TTL_MS + 5);
    expect(sseCalls).toBe(2);
    expect(sub.pushSupport("https://upgrade-later.test")).toBe("sse");
    expect(sub.isPushed(alice.pubKeyZ32)).toBe(true);
  });

  it("closes WebSocket and SSE streams after MAX_INVALID_FRAMES_PER_CONN invalid signatures and escalates backoff", async () => {
    vi.useFakeTimers();
    const alice = createIdentity();
    const otherSigner = createIdentity();
    const mismatchedB64 = toBase64(makePacket(otherSigner, 500n, "wrong-key"));
    const verifySpy = vi.spyOn(identityModule, "verify");

    interface MockConn {
      closedWith: number | null;
      emitUpdateBatch: (count: number) => void;
    }
    const wsConns: MockConn[] = [];
    let fallbackSseCalls = 0;

    const sub = new RelayPushSubscriber({
      relays: ["https://bad-sig-ws.test"],
      reconnectBaseMs: 500,
      reconnectMaxMs: 8_000,
      random: () => 1, // deterministic delay = exp * 1.0 (500ms, 1000ms, 2000ms)
      fetch: (async (_url, init) => {
        fallbackSseCalls++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(utf8Encode(`event: subscribed\ndata: {"keys":["${alice.pubKeyZ32}"],"count":1}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
      createWebSocket: () => {
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        const entry: MockConn = {
          closedWith: null,
          emitUpdateBatch: (count) => {
            const frame = JSON.stringify({ op: "update", key: alice.pubKeyZ32, seq: "500", packet: mismatchedB64 });
            for (let i = 0; i < count; i++) {
              for (const fn of listeners.message) fn({ data: frame });
            }
          },
        };
        wsConns.push(entry);
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const keys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(keys)) {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys, count: keys.length }) });
                }
              });
            } else if (parsed.op === "ping") {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "pong" }) });
                }
              });
            }
          },
          close: (code?: number) => {
            entry.closedWith = code ?? 1000;
            ws.readyState = 3;
          },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => sub.close());

    let delivered = 0;
    sub.watch(alice.pubKeyZ32, () => { delivered++; });
    await vi.advanceTimersByTimeAsync(1);
    expect(wsConns).toHaveLength(1);

    // Invalid frames older than `PUSH_INVALID_FRAME_WINDOW_MS` age out without closing a healthy socket.
    wsConns[0].emitUpdateBatch(MAX_INVALID_FRAMES_PER_CONN - 1);
    expect(wsConns[0].closedWith).toBeNull();
    await vi.advanceTimersByTimeAsync(PUSH_INVALID_FRAME_WINDOW_MS + 10);
    wsConns[0].emitUpdateBatch(MAX_INVALID_FRAMES_PER_CONN - 1);
    expect(wsConns[0].closedWith).toBeNull();
    await vi.advanceTimersByTimeAsync(PUSH_INVALID_FRAME_WINDOW_MS + 10);
    verifySpy.mockClear();

    // Streaming 200 invalid-signature frames closes immediately at frame 5 instead of verifying all 200.
    wsConns[0].emitUpdateBatch(200);
    expect(verifySpy).toHaveBeenCalledTimes(MAX_INVALID_FRAMES_PER_CONN);
    expect(wsConns[0].closedWith).toBe(1008);
    expect(delivered).toBe(0);

    // First reconnect waits 500 ms (`attempt` 0 -> 1).
    await vi.advanceTimersByTimeAsync(499);
    expect(wsConns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(wsConns).toHaveLength(2);

    // Second WS budget trip escalates backoff to 1,000 ms (`attempt` 1 -> 2) and demotes transport to SSE.
    verifySpy.mockClear();
    wsConns[1].emitUpdateBatch(50);
    expect(verifySpy).toHaveBeenCalledTimes(MAX_INVALID_FRAMES_PER_CONN);
    expect(wsConns[1].closedWith).toBe(1008);
    expect(sub.pushSupport("https://bad-sig-ws.test")).toBe("sse");
    await vi.advanceTimersByTimeAsync(999);
    expect(fallbackSseCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(wsConns).toHaveLength(2);
    expect(fallbackSseCalls).toBe(1);

    // SSE stream with 100 invalid-signature events in one chunk also stops at 5 verifications and aborts.
    verifySpy.mockClear();
    let sseAborted = false;
    const sseSub = new RelayPushSubscriber({
      relays: ["https://bad-sig-sse.test"],
      createWebSocket: null,
      reconnectBaseMs: 500,
      random: () => 1,
      fetch: (async (_url, init) => {
        let bodyText = `event: subscribed\ndata: {"keys":["${alice.pubKeyZ32}"],"count":1}\n\n`;
        const line = JSON.stringify({ key: alice.pubKeyZ32, seq: "500", packet: mismatchedB64 });
        for (let i = 0; i < 100; i++) {
          bodyText += `event: update\nid: 500\ndata: ${line}\n\n`;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => { sseAborted = true; });
            controller.enqueue(utf8Encode(bodyText));
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sseSub.close());
    sseSub.watch(alice.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(verifySpy).toHaveBeenCalledTimes(MAX_INVALID_FRAMES_PER_CONN);
    expect(sseAborted).toBe(true);
  });

  it("caps per-connection verification burst rate while delivering full 256-key initial snapshots plus live updates", async () => {
    // 1. Tight custom `verifyBurstPerConn: 8` stops a 100-packet burst at 8 verifications and closes with 1008.
    vi.useFakeTimers();
    const alice = createIdentity();
    const prebuiltFrames: string[] = [];
    for (let i = 1; i <= 40; i++) {
      const seq = BigInt(i);
      prebuiltFrames.push(JSON.stringify({
        op: "update",
        key: alice.pubKeyZ32,
        seq: seq.toString(),
        packet: toBase64(makePacket(alice, seq, `m-${i}`)),
      }));
    }

    const verifySpy = vi.spyOn(identityModule, "verify");
    let burstClosedCode: number | null = null;
    let sendBurst: (() => void) | null = null;

    const cappedSub = new RelayPushSubscriber({
      relays: ["https://verify-cap.test"],
      verifyBurstPerConn: 8,
      verifyRatePerSec: 8,
      reconnectBaseMs: 500,
      random: () => 1,
      createWebSocket: () => {
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        sendBurst = () => {
          for (const frame of prebuiltFrames) {
            for (const fn of listeners.message) fn({ data: frame });
          }
        };
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const keys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(keys)) {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys, count: keys.length }) });
                }
              });
            } else if (parsed.op === "ping") {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "pong" }) });
                }
              });
            }
          },
          close: (code?: number) => {
            burstClosedCode = code ?? 1000;
            ws.readyState = 3;
          },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => cappedSub.close());

    const cappedDelivered: bigint[] = [];
    cappedSub.watch(alice.pubKeyZ32, (pkt) => cappedDelivered.push(pkt.timestampMicros));
    await vi.advanceTimersByTimeAsync(1);
    verifySpy.mockClear();

    sendBurst!();
    expect(verifySpy).toHaveBeenCalledTimes(8);
    expect(cappedDelivered).toHaveLength(8);
    expect(burstClosedCode).toBe(1008);
    cappedSub.close();
    verifySpy.mockRestore();

    // 2. Default limits: a full 256-key initial snapshot + 128 immediate live updates (384 verifications at t=0)
    // deliver 100% of records with zero drops and zero reconnects.
    const keys = Array.from({ length: PUSH_MAX_KEYS_PER_CONNECTION }, () => createIdentity());
    const initialFrames = keys.map((id) => JSON.stringify({
      op: "update",
      key: id.pubKeyZ32,
      seq: "1",
      packet: toBase64(makePacket(id, 1n, "snap")),
    }));
    const liveFrames = keys.slice(0, 128).map((id) => JSON.stringify({
      op: "update",
      key: id.pubKeyZ32,
      seq: "2",
      packet: toBase64(makePacket(id, 2n, "live")),
    }));

    let socketOpens = 0;
    let triggerTraffic: (() => void) | null = null;
    const fullSub = new RelayPushSubscriber({
      relays: ["https://full-snapshot.test"],
      createWebSocket: () => {
        socketOpens++;
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        triggerTraffic = () => {
          for (const frame of initialFrames) {
            for (const fn of listeners.message) fn({ data: frame });
          }
          for (const frame of liveFrames) {
            for (const fn of listeners.message) fn({ data: frame });
          }
        };
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const reqKeys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(reqKeys)) {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys: reqKeys, count: reqKeys.length }) });
                }
              });
            }
          },
          close: () => { ws.readyState = 3; },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => fullSub.close());

    let totalDelivered = 0;
    for (const id of keys) {
      fullSub.watch(id.pubKeyZ32, () => { totalDelivered++; });
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(socketOpens).toBe(1);
    expect(fullSub.isPushed(keys[255].pubKeyZ32)).toBe(true);

    triggerTraffic!();
    expect(totalDelivered).toBe(PUSH_MAX_KEYS_PER_CONNECTION + 128);
    expect(socketOpens).toBe(1);
  });

  it("backs off exponentially when a WebSocket or SSE relay accepts the handshake and drops the stream shortly after, then resets after healthySessionMs", async () => {
    vi.useFakeTimers();
    const alice = createIdentity();
    const bob = createIdentity();

    // 1. WebSocket relay accepts upgrade, answers `subscribed`, and drops 50 ms later.
    let wsOpens = 0;
    let stayOpenWs = false;
    let dropActiveWs: (() => void) | null = null;

    const wsSub = new RelayPushSubscriber({
      relays: ["https://flapping-ws.test"],
      random: () => 0.5,
      createWebSocket: () => {
        wsOpens++;
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        const closeFromServer = () => {
          if (ws.readyState === 3) return;
          ws.readyState = 3;
          for (const fn of listeners.close) fn({ code: 1001, reason: "Upstream drop" });
        };
        dropActiveWs = closeFromServer;
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const reqKeys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(reqKeys)) {
              queueMicrotask(() => {
                if (ws.readyState !== 1) return;
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys: reqKeys, count: reqKeys.length }) });
                }
                if (!stayOpenWs) {
                  setTimeout(closeFromServer, 50);
                }
              });
            } else if (parsed.op === "ping") {
              queueMicrotask(() => {
                if (ws.readyState !== 1) return;
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "pong" }) });
                }
              });
            }
          },
          close: () => {
            ws.readyState = 3;
          },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => wsSub.close());

    wsSub.watch(alice.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(60_000);
    // Bounded by exponential backoff (`375 -> 750 -> 1500 -> 3000 -> 6000 -> 12000 -> 22500 ms`): <= 8 opens over 60s.
    expect(wsOpens).toBeGreaterThanOrEqual(6);
    expect(wsOpens).toBeLessThanOrEqual(8);

    // Relay stabilizes: let the pending backoff timer fire, watch a second key mid-window (must not postpone reset),
    // stay open past `PUSH_HEALTHY_SESSION_MS`, then verify a single drop reconnects at base delay (`<= 500 ms`).
    stayOpenWs = true;
    const opensBeforeStable = wsOpens;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(wsOpens).toBe(opensBeforeStable + 1);
    expect(wsSub.isPushed(alice.pubKeyZ32)).toBe(true);

    // Mid-session `subscribe` / `subscribed` for another key at +15s must not push the 30s healthy timer out to +45s.
    await vi.advanceTimersByTimeAsync(15_000);
    wsSub.watch(bob.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(wsSub.isPushed(bob.pubKeyZ32)).toBe(true);

    await vi.advanceTimersByTimeAsync(PUSH_HEALTHY_SESSION_MS - 15_000 + 50);
    const opensWhenHealthy = wsOpens;
    dropActiveWs!();
    await vi.advanceTimersByTimeAsync(PUSH_RECONNECT_BASE_MS);
    expect(wsOpens).toBe(opensWhenHealthy + 1);
    wsSub.close();

    // 2. SSE relay returns `200 text/event-stream` (`event: subscribed`) and closes the stream 50 ms later.
    let sseFetches = 0;
    let stayOpenSse = false;
    let activeSseController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const sseSub = new RelayPushSubscriber({
      relays: ["https://flapping-sse.test"],
      createWebSocket: null,
      random: () => 0.5,
      fetch: (async (_url, init) => {
        sseFetches++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            activeSseController = controller;
            controller.enqueue(utf8Encode(`event: subscribed\ndata: {"keys":["${alice.pubKeyZ32}"],"count":1}\n\n`));
            if (!stayOpenSse) {
              setTimeout(() => {
                try { controller.close(); } catch { /* already closed */ }
              }, 50);
            }
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* already closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    activeCleanups.push(() => sseSub.close());

    sseSub.watch(alice.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sseFetches).toBeGreaterThanOrEqual(6);
    expect(sseFetches).toBeLessThanOrEqual(8);

    // Once SSE stays open past `PUSH_HEALTHY_SESSION_MS`, `attempt` resets cleanly so a subsequent drop redials in <= 500 ms.
    stayOpenSse = true;
    const fetchesBeforeStable = sseFetches;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sseFetches).toBe(fetchesBeforeStable + 1);
    expect(sseSub.isPushed(alice.pubKeyZ32)).toBe(true);

    activeSseController!.enqueue(utf8Encode(": ping\n\n"));
    await vi.advanceTimersByTimeAsync(PUSH_HEALTHY_SESSION_MS + 50);
    const fetchesWhenHealthy = sseFetches;
    activeSseController!.close();
    await vi.advanceTimersByTimeAsync(PUSH_RECONNECT_BASE_MS);
    expect(sseFetches).toBe(fetchesWhenHealthy + 1);
  });

  it("enforces the per-connection inbound byte budget on pong and unwatched update frames while allowing full 256-key snapshots", async () => {
    vi.useFakeTimers();
    const alice = createIdentity();
    const unwatched = createIdentity();
    const unwatchedPktB64 = toBase64(makePacket(unwatched, 1n, "u".repeat(800)));

    interface ByteMockWs {
      closedWith: number | null;
      emitRaw: (frame: string) => void;
    }
    const sockets: ByteMockWs[] = [];
    let sseFallbackCalls = 0;

    const sub = new RelayPushSubscriber({
      relays: ["https://byte-budget.test"],
      reconnectBaseMs: 500,
      random: () => 1,
      fetch: (async (_url, init) => {
        sseFallbackCalls++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(utf8Encode(`event: subscribed\ndata: {"keys":["${alice.pubKeyZ32}"],"count":1}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
      createWebSocket: () => {
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        const entry: ByteMockWs = {
          closedWith: null,
          emitRaw: (frame) => {
            if (ws.readyState !== 1) return;
            for (const fn of listeners.message) fn({ data: frame });
          },
        };
        sockets.push(entry);
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const reqKeys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(reqKeys)) {
              queueMicrotask(() => {
                if (ws.readyState !== 1) return;
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys: reqKeys, count: reqKeys.length }) });
                }
              });
            }
          },
          close: (code?: number) => {
            entry.closedWith = code ?? 1000;
            ws.readyState = 3;
          },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => sub.close());

    sub.watch(alice.pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(1);

    // 16 KiB `pong` and unwatched-key `update` frames are valid wire frames, but must still spend `byteBucket`.
    const largePong = JSON.stringify({ op: "pong", pad: "p".repeat(16_000) });
    const largeUnwatched = JSON.stringify({
      op: "update",
      key: unwatched.pubKeyZ32,
      seq: "1",
      packet: unwatchedPktB64,
      pad: "u".repeat(14_500),
    });
    expect(largePong.length).toBeLessThan(PUSH_MAX_FRAME_BYTES);
    expect(largeUnwatched.length).toBeLessThan(PUSH_MAX_FRAME_BYTES);

    let framesAcceptedOnFirst = 0;
    for (let i = 0; i < 80; i++) {
      if (sockets[0].closedWith !== null) break;
      sockets[0].emitRaw(i % 2 === 0 ? largePong : largeUnwatched);
      if (sockets[0].closedWith === null) framesAcceptedOnFirst++;
    }
    // `PUSH_MAX_INBOUND_BURST_BYTES` (512 KiB) caps ~16 KiB frames around 32 frames and closes with 1008.
    expect(framesAcceptedOnFirst).toBeGreaterThanOrEqual(28);
    expect(framesAcceptedOnFirst).toBeLessThanOrEqual(34);
    expect(sockets[0].closedWith).toBe(1008);

    // After 500 ms reconnect delay, `byteBucket` refills only `0.5s * 64 KiB/s = 32 KiB` (not reset to 512 KiB),
    // so 3 more 16 KiB frames trip the second socket immediately and demote the relay to SSE.
    await vi.advanceTimersByTimeAsync(501);
    expect(sockets).toHaveLength(2);
    for (let i = 0; i < 4; i++) {
      sockets[1].emitRaw(largePong);
    }
    expect(sockets[1].closedWith).toBe(1008);
    expect(sub.pushSupport("https://byte-budget.test")).toBe("sse");

    await vi.advanceTimersByTimeAsync(1_001);
    expect(sockets).toHaveLength(2);
    expect(sseFallbackCalls).toBe(1);
    sub.close();

    // Companion check: a full 256-key initial snapshot of near-max-size packets plus sustained updates <= 64 KiB/s
    // stays within `PUSH_MAX_INBOUND_BURST_BYTES` and `PUSH_MAX_INBOUND_BYTES_PER_SEC` with zero disconnects.
    const snapshotKeys = Array.from({ length: PUSH_MAX_KEYS_PER_CONNECTION }, () => createIdentity());
    const maxPad = "m".repeat(900);
    const snapshotFrames = snapshotKeys.map((id) => JSON.stringify({
      op: "update",
      key: id.pubKeyZ32,
      seq: "1",
      packet: toBase64(makePacket(id, 1n, maxPad)),
    }));
    const snapshotBytes = snapshotFrames.reduce((sum, f) => sum + f.length, 0);
    expect(snapshotBytes).toBeLessThan(PUSH_MAX_INBOUND_BURST_BYTES);
    expect(PUSH_MAX_INBOUND_BYTES_PER_SEC).toBe(64 * 1024);

    let healthyOpens = 0;
    let pushSnapshot: (() => void) | null = null;
    let pushFollowUp: (() => void) | null = null;
    const followUpFrames = snapshotKeys.slice(0, 40).map((id) => JSON.stringify({
      op: "update",
      key: id.pubKeyZ32,
      seq: "2",
      packet: toBase64(makePacket(id, 2n, maxPad)),
    }));

    const snapSub = new RelayPushSubscriber({
      relays: ["https://snapshot-budget.test"],
      createWebSocket: () => {
        healthyOpens++;
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        pushSnapshot = () => {
          for (const frame of snapshotFrames) {
            for (const fn of listeners.message) fn({ data: frame });
          }
        };
        pushFollowUp = () => {
          for (const frame of followUpFrames) {
            for (const fn of listeners.message) fn({ data: frame });
          }
        };
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const reqKeys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(reqKeys)) {
              queueMicrotask(() => {
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys: reqKeys, count: reqKeys.length }) });
                }
              });
            }
          },
          close: () => { ws.readyState = 3; },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => snapSub.close());

    let deliveredCount = 0;
    for (const id of snapshotKeys) {
      snapSub.watch(id.pubKeyZ32, () => { deliveredCount++; });
    }
    await vi.advanceTimersByTimeAsync(1);
    pushSnapshot!();
    expect(deliveredCount).toBe(PUSH_MAX_KEYS_PER_CONNECTION);
    expect(healthyOpens).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    pushFollowUp!();
    expect(deliveredCount).toBe(PUSH_MAX_KEYS_PER_CONNECTION + 40);
    expect(healthyOpens).toBe(1);
  });

  it("trips immediately on the first oversized WebSocket message and falls back to SSE after two WebSocket budget trips", async () => {
    vi.useFakeTimers();
    const alice = createIdentity();
    expect(PUSH_WS_BUDGET_TRIPS_BEFORE_SSE).toBe(2);

    interface OversizeMockWs {
      closedWith: number | null;
      emitMessage: (data: unknown) => void;
    }
    const wsOpened: OversizeMockWs[] = [];
    let sseOpens = 0;
    let sseAborted = false;
    let activeSseCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;

    const sub = new RelayPushSubscriber({
      relays: ["https://oversize-ws.test"],
      reconnectBaseMs: 500,
      random: () => 1,
      fetch: (async (_url, init) => {
        sseOpens++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            activeSseCtrl = controller;
            controller.enqueue(utf8Encode(`event: subscribed\ndata: {"keys":["${alice.pubKeyZ32}"],"count":1}\n\n`));
            init?.signal?.addEventListener("abort", () => {
              sseAborted = true;
              try { controller.close(); } catch { /* closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
      createWebSocket: () => {
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        const entry: OversizeMockWs = {
          closedWith: null,
          emitMessage: (data) => {
            if (ws.readyState !== 1) return;
            for (const fn of listeners.message) fn({ data });
          },
        };
        wsOpened.push(entry);
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const reqKeys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(reqKeys)) {
              queueMicrotask(() => {
                if (ws.readyState !== 1) return;
                for (const fn of listeners.message) {
                  fn({ data: JSON.stringify({ op: "subscribed", keys: reqKeys, count: reqKeys.length }) });
                }
              });
            }
          },
          close: (code?: number) => {
            entry.closedWith = code ?? 1000;
            ws.readyState = 3;
          },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => {
          ws.readyState = 1;
          for (const fn of listeners.open) fn();
        });
        return ws;
      },
    });
    activeCleanups.push(() => sub.close());

    const sseDelivered: Array<{ seq: bigint; transport: string }> = [];
    sub.watch(alice.pubKeyZ32, (pkt, meta) => {
      sseDelivered.push({ seq: pkt.timestampMicros, transport: meta.transport });
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(wsOpened).toHaveLength(1);
    expect(sub.pushSupport("https://oversize-ws.test")).toBe("ws");

    // 1. First single oversized text message (> PUSH_MAX_FRAME_BYTES) closes immediately with 1008 on frame #1.
    wsOpened[0].emitMessage("x".repeat(PUSH_MAX_FRAME_BYTES + 1));
    expect(wsOpened[0].closedWith).toBe(1008);

    // Reconnect #1 waits 500 ms and opens a second WebSocket.
    await vi.advanceTimersByTimeAsync(499);
    expect(wsOpened).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(wsOpened).toHaveLength(2);

    // 2. Multi-byte UTF-8 message whose code-unit length is <= 32 KiB (15,000 chars) but UTF-8 byte length is 45,000 B
    // also trips immediately on frame #1, escalates backoff to 1,000 ms, and demotes capability to `"sse"`.
    wsOpened[1].emitMessage("\u20ac".repeat(15_000));
    expect(wsOpened[1].closedWith).toBe(1008);
    expect(sub.pushSupport("https://oversize-ws.test")).toBe("sse");

    // 3. Reconnect #2 waits 1,000 ms and opens SSE (`GET /subscribe`) instead of creating a third WebSocket.
    await vi.advanceTimersByTimeAsync(999);
    expect(sseOpens).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(wsOpened).toHaveLength(2);
    expect(sseOpens).toBe(1);
    expect(sub.isPushed(alice.pubKeyZ32)).toBe(true);

    // Valid update over the SSE fallback stream is verified and delivered.
    const validPkt = makePacket(alice, 77n, "via-sse-fallback");
    activeSseCtrl!.enqueue(utf8Encode(
      `event: update\nid: 77\ndata: ${JSON.stringify({ key: alice.pubKeyZ32, seq: "77", packet: toBase64(validPkt) })}\n\n`,
    ));
    await vi.advanceTimersByTimeAsync(1);
    expect(sseDelivered).toEqual([{ seq: 77n, transport: "sse" }]);

    // Streaming SSE line exceeding 64 KiB aborts the reader immediately while keeping transport pinned to SSE.
    activeSseCtrl!.enqueue(utf8Encode("data: " + "z".repeat(70 * 1024)));
    await vi.advanceTimersByTimeAsync(1);
    expect(sseAborted).toBe(true);
    expect(sub.pushSupport("https://oversize-ws.test")).toBe("sse");
  });
});

describe("RelayPushSubscriber: the ping a return to the app sends on the stream it keeps", () => {
  const RETURN_WAIT_MS = 5_000;
  interface FakeSock { sent: Array<Record<string, unknown>>; closed: boolean; emit: (obj: unknown) => void }

  /** A push relay on a fake socket: `pong` says when each ping is answered (ms), or `null` for never. */
  function fakeRelay(pong: () => number | null) {
    const sockets: FakeSock[] = [];
    const sub = new RelayPushSubscriber({
      relays: ["https://ws-return.test"],
      returnPongTimeoutMs: RETURN_WAIT_MS,
      reconnectBaseMs: 100,
      random: () => 0,
      createWebSocket: () => {
        const listeners: Record<string, Array<(ev?: unknown) => void>> = { open: [], message: [], error: [], close: [] };
        const sock: FakeSock = { sent: [], closed: false, emit: (obj) => { if (!sock.closed) for (const fn of listeners.message) fn({ data: JSON.stringify(obj) }); } };
        sockets.push(sock);
        const ws: RelayWebSocketLike & { readyState: number } = {
          readyState: 0,
          send: (data: string) => {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            sock.sent.push(parsed);
            const keys = parsed.keys;
            if (parsed.op === "subscribe" && Array.isArray(keys)) queueMicrotask(() => sock.emit({ op: "subscribed", keys, count: keys.length }));
            if (parsed.op === "ping") {
              const after = pong();
              if (after !== null) setTimeout(() => sock.emit({ op: "pong" }), after);
            }
          },
          close: () => { sock.closed = true; ws.readyState = 3; },
          addEventListener: (type, fn) => { listeners[type]?.push(fn as (ev?: unknown) => void); },
        };
        queueMicrotask(() => { ws.readyState = 1; for (const fn of listeners.open) fn(); });
        return ws;
      },
    });
    activeCleanups.push(() => sub.close());
    return { sub, sockets };
  }

  it("a pong to an earlier ping, heard just after the return, does not pass for its answer: a silent path reopens within the wait", async () => {
    vi.useFakeTimers();
    let answer: number | null = 0;
    const { sub, sockets } = fakeRelay(() => answer);
    sub.watch(createIdentity().pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    // The interval ping goes out just before the app is put away; its pong sits in the socket, the path then dies.
    answer = null;
    await vi.advanceTimersByTimeAsync(PUSH_PING_INTERVAL_MS);
    sub.networkChanged({ returned: true });
    sockets[0].emit({ op: "pong" });
    await vi.advanceTimersByTimeAsync(RETURN_WAIT_MS + 50);
    expect(sockets[0].closed).toBe(true);
    expect(sockets).toHaveLength(2);
  });

  it("a return just before the interval ping keeps a stream that answers a little later", async () => {
    vi.useFakeTimers();
    const { sub, sockets } = fakeRelay(() => 300);
    sub.watch(createIdentity().pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(PUSH_PING_INTERVAL_MS - 100);
    sub.networkChanged({ returned: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].closed).toBe(false);
  });

  it("closing during the wait leaves no timer behind", async () => {
    vi.useFakeTimers();
    const { sub, sockets } = fakeRelay(() => null);
    sub.watch(createIdentity().pubKeyZ32, () => {});
    await vi.advanceTimersByTimeAsync(1);
    sub.networkChanged({ returned: true });
    expect(sockets[0].sent.filter((m) => m.op === "ping")).toHaveLength(1);
    sub.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
