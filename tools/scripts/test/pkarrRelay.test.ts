import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { subscribe as subscribeChannel } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, type Socket } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

// covers: transport.pkarr-relay
import { createIdentity } from "../../../packages/core/src/identity";
import { createRelayPayload, parseRelayPayload } from "../../../packages/core/src/pkarr";
import { RelayPool } from "../../../packages/core/src/relay";
import { parseBatchResponse } from "../../../packages/core/src/relayBatch";
import {
  batchResponseMaxBytes,
  comparePacketSeq,
  decodeZ32PublicKey,
  DEFAULT_LIMITS,
  encodeZ32,
  forwardWallClock,
  isValidZ32,
  limitVariable,
  listenProblem,
  rateKey,
  readSettings,
  RELAY_PAYLOAD_MAX_BYTES,
  startRelay,
  verifyPkarrPacket,
  WALL_CLOCK_CARRY_MAX_MS,
} from "../../../infra/services/pkarr-relay/relay.mjs";

type RelayHandle = Awaited<ReturnType<typeof startRelay>>;

/** The turn record's test vectors (WISP 06): real relay payloads under one turn address, sequences as devices make them. */
const TURN_VECTORS = JSON.parse(readFileSync(new URL("../../../packages/core/test/vectors/turn-record.json", import.meta.url), "utf8")) as {
  addressZ32: string;
  records: Array<{ name: string; sequence: string; payload: string }>;
};

/** Mock upstream Pkarr relay for integration tests. */
async function startMockUpstream(handler?: (req: IncomingMessage, res: ServerResponse, store: Map<string, Buffer>) => void | Promise<void>) {
  const store = new Map<string, Buffer>();
  const stats = { gets: 0, puts: 0, paths: [] as string[] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://upstream");
    const key = url.pathname.slice(1);
    stats.paths.push(req.url ?? "/");
    if (handler) {
      await handler(req, res, store);
      return;
    }
    if (req.method === "PUT") {
      stats.puts++;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const existing = store.get(key);
      if (existing && body.readBigUInt64BE(64) < existing.readBigUInt64BE(64)) {
        res.writeHead(409);
        res.end();
        return;
      }
      store.set(key, body);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET") {
      stats.gets++;
      const packet = store.get(key);
      if (!packet) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(packet);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    store,
    stats,
    close: () => new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

function makePacket(identity = createIdentity(), value = "hello", seq?: bigint) {
  const ts = seq ?? BigInt(Date.now()) * 1000n;
  const payload = Buffer.from(createRelayPayload(identity, [{ label: "_ghostly", value }], ts));
  return { identity, key: identity.pubKeyZ32, seq: ts, payload };
}

async function openWs(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  const messages: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else messages.push(msg);
  });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", rejectOpen);
  });
  const nextMessage = (timeoutMs = 3000) => {
    if (messages.length > 0) return Promise.resolve(messages.shift()!);
    return new Promise<Record<string, unknown>>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("Timed out waiting for WS message")), timeoutMs);
      waiters.push((msg) => { clearTimeout(timer); res(msg); });
    });
  };
  return { ws, nextMessage };
}

/** About 930 B signed records (RELAY_PAYLOAD_MAX_BYTES is 1072): an SSE update frame for one is about 1.5 KB. */
const LARGE_RECORD_VALUE = "r".repeat(800);
/** Per-IP byte and new-key budgets roomy enough to seed and subscribe to 256 large records from one test address. */
const ROOMY_BYTE_BUDGET = {
  bytesPerSecondPerIp: 64 * 1024 * 1024,
  burstBytesPerIp: 64 * 1024 * 1024,
  newKeysPerMinutePerIp: 1024,
};

/** The relay's side of every connection accepted in this process (diagnostics channel `net.server.socket`). */
const acceptedSockets = new Set<Socket>();
subscribeChannel("net.server.socket", (message) => {
  const { socket } = message as { socket: Socket };
  acceptedSockets.add(socket);
  socket.once("close", () => acceptedSockets.delete(socket));
});

/**
 * Makes the relay's socket for `client` keep what the relay writes, as it does once a peer stops reading and the kernel
 * buffers between them are full: frames stay in the relay's stream (`ws.bufferedAmount`) and their write callbacks wait
 * until `release()`. Pausing the client's reader is not enough: Linux loopback autotunes its socket buffers to several
 * MB, so the kernel takes a whole snapshot, every write callback fires and the relay never waits (macOS takes ~0.9 MB).
 * Corking the accepted socket holds the bytes in Node at any kernel buffer size.
 */
function holdRelayWrites(relayPort: number, client: Awaited<ReturnType<typeof openWs>>) {
  const clientPort = (client.ws as unknown as { _socket: Socket })._socket.localPort;
  const socket = [...acceptedSockets].find((s) => s.localPort === relayPort && s.remotePort === clientPort);
  if (!socket) throw new Error(`holdRelayWrites: no relay socket for client port ${clientPort}`);
  socket.cork();
  return {
    /** Bytes the relay wrote that the held socket kept. */
    held: () => socket.writableLength,
    release: () => { while (socket.writableCorked > 0) socket.uncork(); },
  };
}

/** Stores `count` large records on the relay with Batch PUT (64 keys per request) and returns them in order. */
async function seedLargeRecords(base: string, count: number) {
  const packets = Array.from({ length: count }, () => makePacket(createIdentity(), LARGE_RECORD_VALUE));
  expect(packets[0].payload.length).toBeGreaterThan(900);
  for (let i = 0; i < packets.length; i += 64) {
    const slice = packets.slice(i, i + 64);
    const res = await fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packets: Object.fromEntries(slice.map((p) => [p.key, p.payload.toString("base64")])) }),
    });
    expect(res.status).toBe(200);
    const { results } = await res.json() as { results: Record<string, { status: string }> };
    expect(Object.values(results).every((r) => r.status === "ok")).toBe(true);
  }
  return packets;
}

type PushUpdate = { key: string; seq: string; packet: string };

/** Reads SSE `update` events until `done(updates)` holds; rejects when the stream ends or `timeoutMs` passes. */
async function readSseUpdates(res: Response, done: (updates: PushUpdate[]) => boolean, timeoutMs = 15_000) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const updates: PushUpdate[] = [];
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`Timed out after ${updates.length} SSE updates`)), timeoutMs);
  });
  try {
    while (!done(updates)) {
      const { done: ended, value } = await Promise.race([reader.read(), timeout]);
      if (ended) throw new Error(`SSE stream closed after ${updates.length} updates`);
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event.split("\n").find((line) => line.startsWith("data: "));
        if (event.startsWith("event: update\n") && data) updates.push(JSON.parse(data.slice(6)) as PushUpdate);
      }
    }
    return updates;
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

/** Collects WebSocket `update` messages until there are `count`; rejects when the socket closes first. */
async function readWsUpdates(client: Awaited<ReturnType<typeof openWs>>, count: number, timeoutMs = 15_000) {
  const closed = new Promise<never>((_, fail) => {
    client.ws.once("close", (code, reason) => fail(new Error(`WebSocket closed (${code} ${reason.toString("utf8")})`)));
  });
  closed.catch(() => {});
  const updates: PushUpdate[] = [];
  while (updates.length < count) {
    const msg = await Promise.race([client.nextMessage(timeoutMs), closed]);
    if (msg.op === "update") updates.push(msg as unknown as PushUpdate);
  }
  return updates;
}

/** Polls `check` every 25 ms; throws once `timeoutMs` passes. */
async function waitFor(check: () => boolean, timeoutMs: number, what: string) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("Pkarr relay validation helpers (infra/services/pkarr-relay)", () => {
  it("validates canonical 52-char z-base32 keys and rejects malformed or non-canonical keys", () => {
    const id = createIdentity();
    expect(isValidZ32(id.pubKeyZ32)).toBe(true);
    const decoded = decodeZ32PublicKey(id.pubKeyZ32);
    expect(decoded).not.toBeNull();
    expect(Buffer.from(id.publicKey).equals(decoded!)).toBe(true);
    expect(encodeZ32(decoded!)).toBe(id.pubKeyZ32);

    // Wrong length, uppercase, invalid alphabet chars
    expect(isValidZ32("")).toBe(false);
    expect(isValidZ32(id.pubKeyZ32.slice(0, 51))).toBe(false);
    expect(isValidZ32(`${id.pubKeyZ32}y`)).toBe(false);
    expect(isValidZ32(id.pubKeyZ32.toUpperCase())).toBe(false);
    expect(isValidZ32("l".repeat(52))).toBe(false);
    expect(isValidZ32("__proto__")).toBe(false);

    // Non-canonical trailing 4 bits: replace final char with one whose lower 4 bits are non-zero (index 1 = 'b')
    const nonCanonical = `${id.pubKeyZ32.slice(0, 51)}b`;
    expect(isValidZ32(nonCanonical)).toBe(false);
  });

  it("verifies signed Pkarr packets and rejects tampered, oversize, short, or small-order packets", () => {
    const pkt = makePacket();
    const ok = verifyPkarrPacket(pkt.key, pkt.payload);
    expect(ok.ok).toBe(true);
    expect(ok.seq).toBe(pkt.seq);

    // Tampered signature byte
    const badSig = Buffer.from(pkt.payload);
    badSig[0] ^= 0x01;
    expect(verifyPkarrPacket(pkt.key, badSig)).toMatchObject({ ok: false, code: "invalid_signature" });

    // Tampered timestamp
    const badSeq = Buffer.from(pkt.payload);
    badSeq[71] ^= 0x01;
    expect(verifyPkarrPacket(pkt.key, badSeq)).toMatchObject({ ok: false, code: "invalid_signature" });

    // Wrong key
    const other = createIdentity();
    expect(verifyPkarrPacket(other.pubKeyZ32, pkt.payload)).toMatchObject({ ok: false, code: "invalid_signature" });

    // Too short / too large
    expect(verifyPkarrPacket(pkt.key, Buffer.alloc(83))).toMatchObject({ ok: false, code: "packet_too_short" });
    expect(verifyPkarrPacket(pkt.key, Buffer.alloc(RELAY_PAYLOAD_MAX_BYTES + 1))).toMatchObject({ ok: false, code: "packet_too_large" });

    // Small-order Ed25519 key (all zeros)
    const zeroKeyZ32 = encodeZ32(Buffer.alloc(32));
    expect(verifyPkarrPacket(zeroKeyZ32, pkt.payload)).toMatchObject({ ok: false, code: "invalid_key" });
  });

  it("reads a wall clock for packet dates that follows the host forward and never runs back while the relay runs", () => {
    let wall = 1_750_000_000_000;
    let mono = 5_000.25;
    const now = forwardWallClock(() => wall, () => mono);
    expect(now()).toBe(wall);
    // Set back by an hour 2.5 s later: the latest wall time read, carried on by the monotonic clock (whole ms).
    mono += 2_500;
    wall -= 60 * 60_000;
    expect(now()).toBe(1_750_000_002_500);
    mono += 1_000;
    wall += 1_000;
    expect(now()).toBe(1_750_000_003_500);
    // Set right again (or stepped forward): the host's clock.
    wall = 1_750_000_009_000;
    expect(now()).toBe(1_750_000_009_000);
    mono += 500;
    wall += 500;
    expect(now()).toBe(1_750_000_009_500);
  });

  it("follows the host again within a bounded span after its clock ran ahead and was set right", () => {
    let wall = 1_750_000_000_000;
    let mono = 5_000;
    const now = forwardWallClock(() => wall, () => mono);
    expect(now()).toBe(wall);
    // One reading an hour ahead, then set right 2 s later: still carried while the span lasts.
    mono += 1_000;
    wall += 1_000 + 60 * 60_000;
    expect(now()).toBe(wall);
    mono += 2_000;
    wall = 1_750_000_003_000;
    expect(now()).toBe(1_750_000_003_000 + 60 * 60_000);
    // Past the span the host's clock again, and it stays there (no lead held until a restart).
    mono += WALL_CLOCK_CARRY_MAX_MS;
    wall += WALL_CLOCK_CARRY_MAX_MS;
    expect(now()).toBe(wall);
    mono += 5_000;
    wall += 5_000;
    expect(now()).toBe(wall);
    // A later step back is carried again from the host's latest reading.
    mono += 1_000;
    wall -= 60 * 60_000;
    expect(now()).toBe(wall + 60 * 60_000 + 1_000);
  });

  it("carries a host clock set back after a long idle span from when it fell behind, not from the last reading", () => {
    let wall = 1_750_000_000_000;
    let mono = 5_000;
    const now = forwardWallClock(() => wall, () => mono);
    expect(now()).toBe(wall);
    // No reading for 15 minutes, longer than the carry, then the host is set an hour back.
    mono += 15 * 60_000;
    wall += 15 * 60_000;
    const before = wall;
    mono += 1_000;
    wall -= 60 * 60_000;
    expect(now()).toBe(before + 1_000);
    // Still carried just inside the span counted from that reading, the host's clock once it ends.
    mono += WALL_CLOCK_CARRY_MAX_MS - 1;
    wall += WALL_CLOCK_CARRY_MAX_MS - 1;
    expect(now()).toBe(before + 1_000 + WALL_CLOCK_CARRY_MAX_MS - 1);
    mono += 1;
    wall += 1;
    expect(now()).toBe(wall);
  });

  it("does not start the carry span on a lag under a millisecond, so a later step back is still carried", () => {
    // Date.now() counts whole milliseconds and performance.now() has a fraction: a PUT reads the clock twice in the
    // same millisecond, and the second reading is a fraction behind the carried one.
    let t = 1_750_000_000_000.3;
    let shift = 0;
    const now = forwardWallClock(() => Math.floor(t + shift), () => t - 1_749_999_000_000);
    now();
    t += 0.2;
    now();
    t += 15 * 60_000;
    const before = Math.floor(t);
    t += 1_000;
    shift = -60 * 60_000;
    expect(now()).toBeGreaterThanOrEqual(before + 1_000 - 1);
  });

  it("enforces monotonic timestamps with future-skew protection", () => {
    const nowMs = 1_750_000_000_000;
    const base = { seq: BigInt(nowMs) * 1000n, payload: Buffer.from("a") };
    const newer = { seq: BigInt(nowMs + 1000) * 1000n, payload: Buffer.from("b") };
    const older = { seq: BigInt(nowMs - 1000) * 1000n, payload: Buffer.from("c") };
    const farFuture = { seq: BigInt(nowMs + 60 * 60_000) * 1000n, payload: Buffer.from("d") };

    expect(comparePacketSeq(null, base, nowMs)).toBe("newer");
    expect(comparePacketSeq(base, { ...base }, nowMs)).toBe("same");
    expect(comparePacketSeq(base, newer, nowMs)).toBe("newer");
    expect(comparePacketSeq(base, older, nowMs)).toBe("stale");
    // A far-future packet does not overwrite a current-time packet, and a current-time packet replaces a far-future one.
    expect(comparePacketSeq(base, farFuture, nowMs)).toBe("stale");
    expect(comparePacketSeq(farFuture, base, nowMs)).toBe("newer");
  });

  it("orders the turn record's counter sequences by plain sequence, the tombstone and anything above it on top", () => {
    const nowMs = 1_750_000_000_000;
    const at = (seq: bigint | string, tag: string) => ({ seq: BigInt(seq), payload: Buffer.from(tag) });
    const [first, , handoff] = TURN_VECTORS.records.map((r) => at(r.sequence, r.name));
    const highest = at(TURN_VECTORS.records[5].sequence, "highest");
    const tombstone = at(TURN_VECTORS.records[6].sequence, "tombstone");
    const closed = at(2n ** 52n, "closed");

    expect(comparePacketSeq(first, handoff, nowMs)).toBe("newer");
    expect(comparePacketSeq(handoff, tombstone, nowMs)).toBe("newer");
    expect(comparePacketSeq(tombstone, handoff, nowMs)).toBe("stale");
    expect(comparePacketSeq(highest, tombstone, nowMs)).toBe("newer");
    expect(comparePacketSeq(tombstone, highest, nowMs)).toBe("stale");
    expect(comparePacketSeq(handoff, closed, nowMs)).toBe("newer");
    expect(comparePacketSeq(closed, handoff, nowMs)).toBe("stale");
    // A dated packet still takes a far-ahead packet's place, whatever its sequence.
    expect(comparePacketSeq(tombstone, at(BigInt(nowMs) * 1000n, "now"), nowMs)).toBe("newer");
  });
});

describe("Pkarr relay HTTP, batch, push, and limits (infra/services/pkarr-relay)", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length) {
      await closers.pop()!();
    }
  });

  async function boot(opts: Parameters<typeof startRelay>[0] = {}): Promise<RelayHandle> {
    const relay = await startRelay(opts);
    closers.push(() => relay.close());
    return relay;
  }

  it("serves /healthz with capabilities (no user counts) and standard security/CORS headers", async () => {
    const relay = await boot({ origins: ["https://app.example"] });
    const base = `http://127.0.0.1:${relay.port}`;

    const health = await fetch(`${base}/healthz?probe=1`);
    expect(health.status).toBe(200);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("referrer-policy")).toBe("no-referrer");
    expect(health.headers.get("cache-control")).toBe("no-store");
    const body = await health.json();
    expect(body).toEqual({
      ok: true,
      capabilities: {
        batchGet: true,
        batchPut: true,
        pushWs: true,
        pushSse: true,
        maxBatchKeys: DEFAULT_LIMITS.maxBatchKeys,
        maxSubscribeKeys: DEFAULT_LIMITS.maxKeysPerConnection,
      },
    });
    expect(body.subscribers).toBeUndefined();

    const head = await fetch(`${base}/healthz`, { method: "HEAD" });
    expect(head.status).toBe(200);

    // CORS preflight + origin check
    const preflight = await fetch(`${base}/batch`, { method: "OPTIONS", headers: { Origin: "https://app.example" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect(preflight.headers.get("access-control-expose-headers")).toContain("Date");

    const forbidden = await fetch(`${base}/batch`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [] }),
    });
    expect(forbidden.status).toBe(403);
  });

  it("passes an upstream's pkarr-invalid-signed-packet-seq on a 404 through to the client and exposes it to browsers", async () => {
    // A Pkarr relay answers 404 with this header for an item under the key that is no signed packet (core reads
    // INVALID_PACKET_SEQ_HEADER in packages/core/src/relay.ts).
    let upstreamGets = 0;
    const upstream = await startMockUpstream((_req, res) => {
      upstreamGets++;
      res.writeHead(404, { "pkarr-invalid-signed-packet-seq": "5242895" });
      res.end();
    });
    closers.push(() => upstream.close());
    const relay = await boot({ upstreams: [upstream.url], origins: ["https://app.example"], limits: { upstreamRefreshMs: 0 } });
    const base = `http://127.0.0.1:${relay.port}`;
    const key = createIdentity().pubKeyZ32;

    const miss = await fetch(`${base}/${key}`, { headers: { Origin: "https://app.example" } });
    expect(miss.status).toBe(404);
    expect(miss.headers.get("pkarr-invalid-signed-packet-seq")).toBe("5242895");
    expect(miss.headers.get("x-pkarr-invalid-packet-seq")).toBeNull();
    const exposed = (miss.headers.get("access-control-expose-headers") ?? "").toLowerCase().split(/\s*,\s*/);
    expect(exposed).toContain("pkarr-invalid-signed-packet-seq");
    expect(upstreamGets).toBe(1);

    // The negative-cache answer names the same sequence without asking the upstream again.
    const cached = await fetch(`${base}/${key}`, { headers: { Origin: "https://app.example" } });
    expect(cached.status).toBe(404);
    expect(cached.headers.get("pkarr-invalid-signed-packet-seq")).toBe("5242895");
    expect(upstreamGets).toBe(1);
  });

  it("proxies legacy single-key GET /:z32 and PUT /:z32 with caching, NetworkOnly, and validation", async () => {
    const upstream = await startMockUpstream();
    closers.push(() => upstream.close());
    const relay = await boot({ upstreams: [upstream.url], limits: { upstreamRefreshMs: 0 } });
    const base = `http://127.0.0.1:${relay.port}`;

    const id = createIdentity();
    const t1 = BigInt(Date.now()) * 1000n;
    const p1 = makePacket(id, "v1", t1);

    // Miss before PUT
    expect((await fetch(`${base}/${id.pubKeyZ32}`)).status).toBe(404);
    expect(upstream.stats.gets).toBe(1);

    // Invalid key / bad signature / oversize rejected before touching upstream
    expect((await fetch(`${base}/not-a-valid-z32-key`)).status).toBe(400);
    const badSig = Buffer.from(p1.payload);
    badSig[0] ^= 0xff;
    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: badSig })).status).toBe(400);
    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: Buffer.alloc(RELAY_PAYLOAD_MAX_BYTES + 1) })).status).toBe(413);
    expect(upstream.stats.puts).toBe(0);

    // Valid PUT caches and forwards upstream
    const put1 = await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: p1.payload });
    expect(put1.status).toBe(204);
    expect(upstream.stats.puts).toBe(1);

    // GET hits local cache without hitting upstream again
    const get1 = await fetch(`${base}/${id.pubKeyZ32}`);
    expect(get1.status).toBe(200);
    const raw1 = Buffer.from(await get1.arrayBuffer());
    expect(raw1.equals(p1.payload)).toBe(true);
    expect(parseRelayPayload(id.pubKeyZ32, raw1).records[0].value).toBe("v1");
    expect(upstream.stats.gets).toBe(1);

    // Older PUT is rejected with 409
    const pOld = makePacket(id, "old", t1 - 5000n);
    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: pOld.payload })).status).toBe(409);

    // Update directly on upstream, then NetworkOnly bypasses cache
    const p2 = makePacket(id, "v2", t1 + 5000n);
    upstream.store.set(id.pubKeyZ32, p2.payload);
    const getFresh = await fetch(`${base}/${id.pubKeyZ32}?policy=NetworkOnly`);
    expect(getFresh.status).toBe(200);
    const raw2 = Buffer.from(await getFresh.arrayBuffer());
    expect(parseRelayPayload(id.pubKeyZ32, raw2).records[0].value).toBe("v2");
    expect(upstream.stats.gets).toBe(2);
  });

  it("keeps the turn record's tombstone on top of every ordinary turn, standalone and as a proxy", async () => {
    const key = TURN_VECTORS.addressZ32;
    const turns = TURN_VECTORS.records.map((r) => ({ seq: r.sequence, payload: Buffer.from(r.payload, "hex") }));
    const [first, , handoff, nextTurn] = turns;
    const tombstone = turns[6];
    const put = (base: string, body: Buffer, ifMatch?: string) =>
      fetch(`${base}/${key}`, { method: "PUT", body, headers: ifMatch ? { "If-Match": ifMatch } : {} });
    const held = async (base: string, query = "") => {
      const res = await fetch(`${base}/${key}${query}`);
      return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
    };

    // Standalone: the tombstone lands over an ordinary turn, and an older turn's bytes put again do not undo it.
    const standalone = await boot();
    const sBase = `http://127.0.0.1:${standalone.port}`;
    expect((await put(sBase, first.payload)).status).toBe(204);
    expect((await put(sBase, handoff.payload, first.seq)).status).toBe(204);
    expect((await put(sBase, tombstone.payload, handoff.seq)).status).toBe(204);
    expect((await put(sBase, nextTurn.payload)).status).toBe(409);
    expect((await put(sBase, handoff.payload)).status).toBe(409);
    expect((await held(sBase, "?policy=NetworkOnly")).body.equals(tombstone.payload)).toBe(true);

    // A packet above the tombstone (the address closed) lands too.
    const closer = createIdentity();
    const closerBase = makePacket(closer, "turn", BigInt(handoff.seq));
    expect((await fetch(`${sBase}/${closer.pubKeyZ32}`, { method: "PUT", body: closerBase.payload })).status).toBe(204);
    expect((await fetch(`${sBase}/${closer.pubKeyZ32}`, { method: "PUT", body: makePacket(closer, "closed", 2n ** 52n).payload })).status).toBe(204);
    expect((await fetch(`${sBase}/${closer.pubKeyZ32}`, { method: "PUT", body: closerBase.payload })).status).toBe(409);

    // Proxy: once it saw an ordinary turn, it passes the upstream's tombstone on, and forwards a tombstone put.
    const upstream = await startMockUpstream();
    closers.push(() => upstream.close());
    const proxy = await boot({ upstreams: [upstream.url], limits: { upstreamRefreshMs: 0 } });
    const pBase = `http://127.0.0.1:${proxy.port}`;
    upstream.store.set(key, nextTurn.payload);
    expect((await held(pBase, "?policy=NetworkOnly")).body.equals(nextTurn.payload)).toBe(true);
    upstream.store.set(key, tombstone.payload);
    const fresh = await held(pBase, "?policy=NetworkOnly");
    expect(fresh.status).toBe(200);
    expect(fresh.body.equals(tombstone.payload)).toBe(true);
    expect((await held(pBase)).body.equals(tombstone.payload)).toBe(true);
    expect((await put(pBase, nextTurn.payload)).status).toBe(409);
    expect(upstream.store.get(key)?.equals(tombstone.payload)).toBe(true);

    const proxy2 = await boot({ upstreams: [upstream.url], limits: { upstreamRefreshMs: 0 } });
    const p2Base = `http://127.0.0.1:${proxy2.port}`;
    upstream.store.set(key, nextTurn.payload);
    expect((await held(p2Base, "?policy=NetworkOnly")).body.equals(nextTurn.payload)).toBe(true);
    expect((await put(p2Base, tombstone.payload)).status).toBe(204);
    expect(upstream.store.get(key)?.equals(tombstone.payload)).toBe(true);
  });

  it("resolves Batch GET via POST /batch and GET /batch with cache hits, upstream fetches, misses, and upstream signature verification", async () => {
    const idCached = createIdentity();
    const idUpstream = createIdentity();
    const idTampered = createIdentity();
    const idMissing = createIdentity();
    const pCached = makePacket(idCached, "cached");
    const pUpstream = makePacket(idUpstream, "upstream");
    const pTampered = makePacket(idTampered, "tampered");
    pTampered.payload[10] ^= 0xff; // corrupted upstream bytes

    const upstream = await startMockUpstream();
    closers.push(() => upstream.close());
    upstream.store.set(idUpstream.pubKeyZ32, pUpstream.payload);
    upstream.store.set(idTampered.pubKeyZ32, pTampered.payload);

    const relay = await boot({ upstreams: [upstream.url], limits: { maxBatchKeys: 4, upstreamRefreshMs: 0 } });
    const base = `http://127.0.0.1:${relay.port}`;

    // Seed one key locally
    expect((await fetch(`${base}/${idCached.pubKeyZ32}`, { method: "PUT", body: pCached.payload })).status).toBe(204);

    // POST /batch with duplicate key + cache hit + upstream hit + miss
    const reqKeys = [idCached.pubKeyZ32, idCached.pubKeyZ32, idUpstream.pubKeyZ32, idMissing.pubKeyZ32];
    const res = await fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: reqKeys }),
    });
    expect(res.status).toBe(200);
    const rawBody = Buffer.from(await res.arrayBuffer());
    expect(rawBody.byteLength).toBeLessThanOrEqual(batchResponseMaxBytes(3));
    const { packets } = JSON.parse(rawBody.toString("utf8")) as { packets: Record<string, string | null> };
    expect(packets[idCached.pubKeyZ32]).toBe(pCached.payload.toString("base64"));
    expect(packets[idUpstream.pubKeyZ32]).toBe(pUpstream.payload.toString("base64"));
    expect(packets[idMissing.pubKeyZ32]).toBeNull();
    expect(relay.stats().cacheHits).toBe(1);

    // Verify returned standard base64 bytes pass @ghostly/core parseRelayPayload verbatim
    const decoded = Buffer.from(packets[idUpstream.pubKeyZ32]!, "base64");
    expect(parseRelayPayload(idUpstream.pubKeyZ32, decoded).records[0].value).toBe("upstream");

    // GET /batch?keys=... serves cached idUpstream and reports tampered upstream packet in `errors` (never as null)
    const upstreamGetsBefore = upstream.stats.gets;
    const res2 = await fetch(`${base}/batch?keys=${idUpstream.pubKeyZ32},${idTampered.pubKeyZ32}`);
    expect(res2.status).toBe(200);
    const body2 = await res2.json() as { packets: Record<string, string | null>; errors?: Record<string, string> };
    expect(body2.packets[idUpstream.pubKeyZ32]).toBe(pUpstream.payload.toString("base64"));
    expect(body2.packets[idTampered.pubKeyZ32]).toBeUndefined();
    expect(body2.errors?.[idTampered.pubKeyZ32]).toBe("upstream_unavailable");
    // Only idTampered hit upstream; idUpstream was served from cache
    expect(upstream.stats.gets).toBe(upstreamGetsBefore + 1);

    // Batch where every key fails upstream (corrupted packet only) returns 502 instead of false 200 all-null
    const allErr = await fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [idTampered.pubKeyZ32] }),
    });
    expect(allErr.status).toBe(502);

    // Enforces maxBatchKeys and invalid key validation
    const tooMany = await fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: Array.from({ length: 5 }, () => createIdentity().pubKeyZ32) }),
    });
    expect(tooMany.status).toBe(400);

    const badKey = await fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["invalid"] }),
    });
    expect(badKey.status).toBe(400);
  });

  it("validates every item independently on Batch PUT (PUT /batch) and blocks invalid or stale packets", async () => {
    const upstream = await startMockUpstream();
    closers.push(() => upstream.close());
    const relay = await boot({ upstreams: [upstream.url], limits: { upstreamRefreshMs: 0 } });
    const base = `http://127.0.0.1:${relay.port}`;

    const id1 = createIdentity();
    const id2 = createIdentity();
    const id3 = createIdentity();
    const now = BigInt(Date.now()) * 1000n;
    const p1 = makePacket(id1, "one", now);
    const p2Fresh = makePacket(id2, "two-fresh", now + 5000n);
    const p2Stale = makePacket(id2, "two-stale", now);
    const p3Bad = makePacket(id3, "bad", now);
    p3Bad.payload[5] ^= 0x80;

    // Pre-seed id2 with newer timestamp
    expect((await fetch(`${base}/${id2.pubKeyZ32}`, { method: "PUT", body: p2Fresh.payload })).status).toBe(204);

    // Send mixed batch (p1 uses base64url, p2 is stale, p3 has invalid sig, __proto__ is invalid key)
    const res = await fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packets: {
          [id1.pubKeyZ32]: p1.payload.toString("base64url"),
          [id2.pubKeyZ32]: p2Stale.payload.toString("base64"),
          [id3.pubKeyZ32]: p3Bad.payload.toString("base64"),
          __proto__: "AAAA",
        },
      }),
    });
    expect(res.status).toBe(200);
    const { results } = await res.json();
    expect(results[id1.pubKeyZ32]).toEqual({ status: "ok", seq: p1.seq.toString() });
    expect(results[id2.pubKeyZ32]).toEqual({ status: "stale" });
    expect(results[id3.pubKeyZ32]).toMatchObject({ status: "invalid_signature" });
    expect(upstream.store.has(id1.pubKeyZ32)).toBe(true);
    expect(upstream.store.has(id3.pubKeyZ32)).toBe(false);
  });

  it("delivers WebSocket push updates with strict client isolation, subscribe/unsubscribe, and upstream refresh", async () => {
    const upstream = await startMockUpstream();
    closers.push(() => upstream.close());
    const relay = await boot({ upstreams: [upstream.url], limits: { upstreamRefreshMs: 120 } });
    const base = `http://127.0.0.1:${relay.port}`;

    const idA = createIdentity();
    const idB = createIdentity();
    const t1 = BigInt(Date.now()) * 1000n;
    const pA1 = makePacket(idA, "a1", t1);

    // Pre-populate idA so subscribe returns cached snapshot
    expect((await fetch(`${base}/${idA.pubKeyZ32}`, { method: "PUT", body: pA1.payload })).status).toBe(204);

    const clientA = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`);
    const clientB = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`);
    closers.push(async () => { clientA.ws.close(); clientB.ws.close(); });

    // Subscribe clientA to idA, clientB to idB
    clientA.ws.send(JSON.stringify({ op: "subscribe", keys: [idA.pubKeyZ32] }));
    expect(await clientA.nextMessage()).toEqual({ op: "subscribed", keys: [idA.pubKeyZ32], count: 1 });
    // Immediate cached snapshot for idA
    const snap = await clientA.nextMessage();
    expect(snap).toMatchObject({ op: "update", key: idA.pubKeyZ32, seq: t1.toString() });

    clientB.ws.send(JSON.stringify({ op: "subscribe", keys: [idB.pubKeyZ32] }));
    expect(await clientB.nextMessage()).toEqual({ op: "subscribed", keys: [idB.pubKeyZ32], count: 1 });

    // Ping/pong
    clientB.ws.send(JSON.stringify({ op: "ping" }));
    expect(await clientB.nextMessage()).toEqual({ op: "pong" });

    // Publish newer packet for idB via Batch PUT -> clientB gets update, clientA does not
    const pB1 = makePacket(idB, "b1", t1 + 1000n);
    await fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packets: { [idB.pubKeyZ32]: pB1.payload.toString("base64") } }),
    });
    const updB = await clientB.nextMessage();
    expect(updB).toMatchObject({ op: "update", key: idB.pubKeyZ32, seq: pB1.seq.toString() });
    const parsedB = parseRelayPayload(idB.pubKeyZ32, Buffer.from(updB.packet as string, "base64"));
    expect(parsedB.records[0].value).toBe("b1");

    // Verify clientA got no leaked event for idB by sending a ping and checking next message is pong
    clientA.ws.send(JSON.stringify({ op: "ping" }));
    expect(await clientA.nextMessage()).toEqual({ op: "pong" });

    // Write newer packet for idA directly to upstream -> background refresh pushes it to clientA!
    const pA2 = makePacket(idA, "a2-upstream", t1 + 5000n);
    upstream.store.set(idA.pubKeyZ32, pA2.payload);
    const updA = await clientA.nextMessage(3000);
    expect(updA).toMatchObject({ op: "update", key: idA.pubKeyZ32, seq: pA2.seq.toString() });
    expect(parseRelayPayload(idA.pubKeyZ32, Buffer.from(updA.packet as string, "base64")).records[0].value).toBe("a2-upstream");

    // Unsubscribe idA
    clientA.ws.send(JSON.stringify({ op: "unsubscribe", keys: [idA.pubKeyZ32] }));
    expect(await clientA.nextMessage()).toEqual({ op: "unsubscribed", keys: [idA.pubKeyZ32], count: 0 });
  });

  it("delivers SSE push updates on GET /subscribe and cleans up on disconnect", async () => {
    const relay = await boot();
    const base = `http://127.0.0.1:${relay.port}`;
    const id = createIdentity();
    const controller = new AbortController();
    closers.push(async () => controller.abort());

    const res = await fetch(`${base}/subscribe?keys=${id.pubKeyZ32}&initial=0`, { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle: string) => {
      while (!buffer.includes(needle)) {
        const { done, value } = await reader.read();
        if (done) throw new Error("SSE stream closed early");
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    };

    await readUntil("event: subscribed");
    expect(relay.stats().subscribers).toBe(1);

    const pkt = makePacket(id, "sse-msg");
    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: pkt.payload })).status).toBe(204);

    await readUntil("event: update");
    expect(buffer).toContain(id.pubKeyZ32);
    expect(buffer).toContain(pkt.payload.toString("base64"));

    await reader.cancel().catch(() => {});
    controller.abort();
    await new Promise((r) => setTimeout(r, 80));
    expect(relay.stats().subscribers).toBe(0);
    expect(relay.stats().subscribedKeys).toBe(0);
  });

  it("enforces per-IP request rate limits, Cloudflare IP header, and connection/key caps", async () => {
    const relay = await boot({
      proxies: 1,
      limits: {
        requestsPerMinute: 2,
        connectsPerMinutePerIp: 10,
        maxConnectionsPerIp: 2,
        maxConnections: 3,
        maxKeysPerConnection: 2,
        maxKeysPerIp: 3,
      },
    });
    const base = `http://127.0.0.1:${relay.port}`;
    const id1 = createIdentity();
    const id2 = createIdentity();
    const id3 = createIdentity();
    const id4 = createIdentity();

    // 1. Per-IP HTTP rate limit with X-Forwarded-For isolation (IPv6 /64 grouped together)
    const getAs = (ip: string) => fetch(`${base}/${id1.pubKeyZ32}`, { headers: { "X-Forwarded-For": ip } });
    expect((await getAs("2001:db8:1:2::1")).status).toBe(404);
    expect((await getAs("2001:db8:1:2::9999")).status).toBe(404);
    const limited = await getAs("2001:db8:1:2::abcd");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    // Different IP still allowed
    expect((await getAs("203.0.113.10")).status).toBe(404);

    // 2. Per-IP concurrent connections & per-connection/per-IP key caps
    const ws1 = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.1" });
    const ws2 = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.1" });
    closers.push(async () => { ws1.ws.close(); ws2.ws.close(); });

    // 3rd connection from same IP rejected with 429
    await expect(openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.1" })).rejects.toThrow(/429/);

    // Subscribe 2 keys on ws1 (hits maxKeysPerConnection=2), 3rd key on ws1 rejected
    ws1.ws.send(JSON.stringify({ op: "subscribe", keys: [id1.pubKeyZ32, id2.pubKeyZ32] }));
    expect(await ws1.nextMessage()).toMatchObject({ op: "subscribed", count: 2 });
    ws1.ws.send(JSON.stringify({ op: "subscribe", keys: [id3.pubKeyZ32] }));
    expect(await ws1.nextMessage()).toMatchObject({ op: "error", code: "max_keys_per_connection" });

    // ws2 from same IP can add 1 more key (total 3 = maxKeysPerIp), adding 2nd on ws2 hits maxKeysPerIp
    ws2.ws.send(JSON.stringify({ op: "subscribe", keys: [id3.pubKeyZ32] }));
    expect(await ws2.nextMessage()).toMatchObject({ op: "subscribed", count: 1 });
    ws2.ws.send(JSON.stringify({ op: "subscribe", keys: [id4.pubKeyZ32] }));
    expect(await ws2.nextMessage()).toMatchObject({ op: "error", code: "max_keys_per_ip" });

    // Global maxConnections=3: IP .2 takes the 3rd slot; IP .3 gets fair share by evicting IP .1's oldest socket;
    // once every connected IP holds only 1 socket, IP .4 is rejected with 503.
    const ws3 = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.2" });
    closers.push(async () => ws3.ws.close());
    const ws1Closed = new Promise<number>((done) => ws1.ws.once("close", (code) => done(code)));
    const ws4 = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.3" });
    closers.push(async () => ws4.ws.close());
    expect(await ws1Closed).toBe(1013);
    await expect(openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.4" })).rejects.toThrow(/503/);
  });

  it("persists shared per-IP byte budget across disconnects/reconnects and throttles connect loops", async () => {
    const relay = await boot({
      cloudflare: true,
      limits: {
        connectsPerMinutePerIp: 2,
        bytesPerSecondPerIp: 1,
        burstBytesPerIp: 220,
      },
    });

    // Exhaust burst on IP .4, close socket, reconnect immediately -> still throttled (no fresh burst!)
    const ws1 = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "CF-Connecting-IP": "198.51.100.4" });
    ws1.ws.send(JSON.stringify({ op: "ping", pad: "x".repeat(80) }));
    expect(await ws1.nextMessage()).toEqual({ op: "pong" });
    ws1.ws.send(JSON.stringify({ op: "ping", pad: "x".repeat(80) }));
    expect(await ws1.nextMessage()).toMatchObject({ op: "error", code: "rate_limited" });
    ws1.ws.close();
    await new Promise((r) => setTimeout(r, 40));
    await expect(openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "CF-Connecting-IP": "198.51.100.4" })).rejects.toThrow(/429/);

    // Connect-rate cap per IP: 2 connects succeed on IP .5, 3rd within the minute returns 429
    const wsA = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "CF-Connecting-IP": "198.51.100.5" });
    wsA.ws.close();
    const wsB = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "CF-Connecting-IP": "198.51.100.5" });
    wsB.ws.close();
    await new Promise((r) => setTimeout(r, 40));
    await expect(openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "CF-Connecting-IP": "198.51.100.5" })).rejects.toThrow(/429/);
  });

  it("lets a 64-key batch heavier than the per-IP burst through once the budget is full, then holds the address for as long as its Retry-After says", async () => {
    const burst = 64 * 1024;
    const rate = 64 * 1024;
    // The relay's monotonic clock stands still between requests, so a slow host never pays a debt off early:
    // time passes only where the test steps it.
    let mono = performance.now();
    const clock = vi.spyOn(performance, "now").mockImplementation(() => mono);
    closers.push(async () => { clock.mockRestore(); });
    const relay = await boot({
      proxies: 1,
      limits: { burstBytesPerIp: burst, bytesPerSecondPerIp: rate, newKeysPerMinutePerIp: 1024 },
    });
    const base = `http://127.0.0.1:${relay.port}`;
    const batchBody = (packets: ReturnType<typeof makePacket>[]) =>
      JSON.stringify({ packets: Object.fromEntries(packets.map((p) => [p.key, p.payload.toString("base64")])) });
    const putBatch = (from: string, body: string) => fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": from },
      body,
    });
    const largeBatch = () => Array.from({ length: 64 }, () => makePacket(createIdentity(), LARGE_RECORD_VALUE));
    // The seconds a full bucket needs to pay off `bytes` spent past the burst and hold a full burst again.
    const payOff = (bytes: number) => Math.ceil(bytes / rate);

    // Batch write: the body weighs more than the whole burst.
    const writer = "198.51.100.30";
    const first = batchBody(largeBatch());
    expect(Buffer.byteLength(first)).toBeGreaterThan(burst);
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(DEFAULT_LIMITS.maxBatchBodyBytes);
    const wrote = await putBatch(writer, first);
    expect(wrote.status).toBe(200);
    const { results } = await wrote.json() as { results: Record<string, { status: string }> };
    expect(Object.values(results).every((r) => r.status === "ok")).toBe(true);
    // The address is now in debt: the next batch and even a single small record wait for it to be paid off.
    const again = await putBatch(writer, batchBody(largeBatch()));
    expect(again.status).toBe(429);
    const wait = Number(again.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(payOff(Buffer.byteLength(first)) - 1);
    expect(wait).toBeLessThanOrEqual(payOff(Buffer.byteLength(first)));
    const single = makePacket();
    expect((await fetch(`${base}/${single.key}`, { method: "PUT", body: single.payload, headers: { "X-Forwarded-For": writer } })).status).toBe(429);
    // Its Retry-After comes true: a second short of it the address is still held, once it has passed the next batch goes through.
    mono += (wait - 1) * 1000;
    expect((await putBatch(writer, batchBody(largeBatch()))).status).toBe(429);
    mono += 1000;
    expect((await putBatch(writer, batchBody(largeBatch()))).status).toBe(200);

    // Batch read: the answer for 64 large records weighs more than the burst too.
    const records = largeBatch();
    for (let i = 0; i < 64; i += 32) {
      expect((await putBatch(`198.51.100.${31 + i / 32}`, batchBody(records.slice(i, i + 32)))).status).toBe(200);
    }
    const readBatch = () => fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.33" },
      body: JSON.stringify({ keys: records.map((p) => p.key) }),
    });
    const read = await readBatch();
    expect(read.status).toBe(200);
    const answer = await read.text();
    expect(Buffer.byteLength(answer)).toBeGreaterThan(burst);
    const { packets: answered } = JSON.parse(answer) as { packets: Record<string, string> };
    expect(Object.keys(answered).sort()).toEqual(records.map((p) => p.key).sort());
    const reread = await readBatch();
    expect(reread.status).toBe(429);
    expect(Number(reread.headers.get("retry-after"))).toBeGreaterThanOrEqual(payOff(Buffer.byteLength(answer)) - 1);
    expect(Number(reread.headers.get("retry-after"))).toBeLessThanOrEqual(payOff(Buffer.byteLength(answer)));
  }, 15_000);

  it("still turns away a flood of batches that each fit the burst once the address has spent it", async () => {
    expect(DEFAULT_LIMITS.burstBytesPerIp).toBe(256 * 1024);
    const relay = await boot({ proxies: 1, limits: { burstBytesPerIp: 64 * 1024, bytesPerSecondPerIp: 1 } });
    const base = `http://127.0.0.1:${relay.port}`;
    const packets = Array.from({ length: 8 }, () => makePacket(createIdentity(), LARGE_RECORD_VALUE));
    const body = JSON.stringify({ packets: Object.fromEntries(packets.map((p) => [p.key, p.payload.toString("base64")])) });
    expect(Buffer.byteLength(body)).toBeLessThan(64 * 1024 / 4);
    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let i = 0; i < 20 && !refused; i++) {
      const res = await fetch(`${base}/batch`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.34" },
        body,
      });
      statuses.push(res.status);
      if (res.status === 429) refused = res;
      else await res.arrayBuffer();
    }
    expect(refused).toBeDefined();
    expect(statuses.filter((s) => s === 200).length).toBe(Math.floor(64 * 1024 / Buffer.byteLength(body)));
    // At 1 byte a second the honest wait is long, not the old flat second.
    expect(Number(refused!.headers.get("retry-after"))).toBeGreaterThan(60);
  });

  it("lets go of a subscriber over its byte budget at once, even one that never answers the close", async () => {
    const relay = await boot({ limits: { bytesPerSecondPerIp: 1, burstBytesPerIp: 220 } });

    // A bare WebSocket peer that writes masked text frames and never reads or answers what the relay sends.
    const peer = createConnection({ host: "127.0.0.1", port: relay.port });
    closers.push(async () => { peer.destroy(); });
    const peerClosed = new Promise<void>((done) => peer.once("close", () => done()));
    let received = "";
    peer.on("data", (chunk: Buffer) => { received += chunk.toString("latin1"); });
    await new Promise<void>((done) => peer.once("connect", () => done()));
    peer.write([
      "GET /subscribe HTTP/1.1",
      `Host: 127.0.0.1:${relay.port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n"));
    const textFrame = (text: string) => {
      const body = Buffer.from(text, "utf8");
      const mask = randomBytes(4);
      return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, body.map((b, i) => b ^ mask[i % 4])]);
    };
    await waitFor(() => received.includes("\r\n\r\n") && relay.stats().subscribers === 1, 3000, "the peer to subscribe");
    expect(received.startsWith("HTTP/1.1 101")).toBe(true);

    peer.write(textFrame(JSON.stringify({ op: "ping", pad: "x".repeat(80) })));
    await waitFor(() => received.includes('"op":"pong"'), 3000, "pong");
    peer.write(textFrame(JSON.stringify({ op: "ping", pad: "x".repeat(80) })));

    // Refused: no longer a subscriber of its address, and the relay drops the socket rather than wait for a close reply.
    await waitFor(() => relay.stats().subscribers === 0, 2000, "the refused subscriber to be let go");
    await Promise.race([
      peerClosed,
      new Promise((_, fail) => setTimeout(() => fail(new Error("the relay kept the refused socket open")), 2000)),
    ]);
  });

  it("evicts least-recently-used entries when cache exceeds maxCacheEntries", async () => {
    const relay = await boot({ limits: { maxCacheEntries: 2 } });
    const base = `http://127.0.0.1:${relay.port}`;
    const p1 = makePacket();
    const p2 = makePacket();
    const p3 = makePacket();

    expect((await fetch(`${base}/${p1.key}`, { method: "PUT", body: p1.payload })).status).toBe(204);
    expect((await fetch(`${base}/${p2.key}`, { method: "PUT", body: p2.payload })).status).toBe(204);
    // Touch p1 so p2 becomes LRU
    expect((await fetch(`${base}/${p1.key}`)).status).toBe(200);
    // Insert p3 -> evicts p2
    expect((await fetch(`${base}/${p3.key}`, { method: "PUT", body: p3.payload })).status).toBe(204);

    expect(relay.stats().cached).toBe(2);
    expect((await fetch(`${base}/${p1.key}`)).status).toBe(200);
    expect((await fetch(`${base}/${p3.key}`)).status).toBe(200);
    expect((await fetch(`${base}/${p2.key}`)).status).toBe(404);
  });

  it("applies upstream timeout and circuit breaker, then recovers after cooldown", async () => {
    let mode: "slow" | "fail" | "ok" = "slow";
    let upstreamHits = 0;
    const pkt = makePacket();

    const upstream = await startMockUpstream(async (_req, res) => {
      upstreamHits++;
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 300));
        if (!res.writableEnded) { res.writeHead(200); res.end(pkt.payload); }
        return;
      }
      if (mode === "fail") {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(pkt.payload);
    });
    closers.push(() => upstream.close());

    const relay = await boot({
      upstreams: [upstream.url],
      limits: {
        upstreamTimeoutMs: 80,
        upstreamBreakerThreshold: 2,
        upstreamBreakerCooldownMs: 150,
        upstreamRefreshMs: 0,
      },
    });
    const base = `http://127.0.0.1:${relay.port}`;

    // Failure 1: timeout
    expect((await fetch(`${base}/${pkt.key}`)).status).toBe(502);
    // Failure 2: HTTP 500 -> trips circuit breaker
    mode = "fail";
    expect((await fetch(`${base}/${pkt.key}`)).status).toBe(502);
    expect(upstreamHits).toBe(2);

    // While breaker is open, request returns 503 immediately without hitting upstream
    mode = "ok";
    const duringOpen = await fetch(`${base}/${pkt.key}`);
    expect(duringOpen.status).toBe(503);
    expect(upstreamHits).toBe(2);

    // After cooldown, half-open probe succeeds and closes circuit
    await new Promise((r) => setTimeout(r, 180));
    const recovered = await fetch(`${base}/${pkt.key}`);
    expect(recovered.status).toBe(200);
    expect(upstreamHits).toBe(3);
  });

  it("keeps standalone records and monotonic high-water marks past cacheTtlMs so older packets cannot roll back state", async () => {
    // 1. Standalone mode: records do not expire by cacheTtlMs and older packets are never accepted or pushed.
    const standalone = await boot({ limits: { cacheTtlMs: 60 } });
    const base = `http://127.0.0.1:${standalone.port}`;
    const id = createIdentity();
    const tNew = BigInt(Date.now()) * 1000n;
    const pNew = makePacket(id, "newer", tNew);
    const pOld = makePacket(id, "older", tNew - 5000n);

    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: pNew.payload })).status).toBe(204);
    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: pOld.payload })).status).toBe(409);

    const sub = await openWs(`ws://127.0.0.1:${standalone.port}/subscribe?keys=${id.pubKeyZ32}&initial=0`);
    closers.push(async () => sub.ws.close());
    expect(await sub.nextMessage()).toMatchObject({ op: "subscribed", count: 1 });

    // Wait well past cacheTtlMs
    await new Promise((r) => setTimeout(r, 120));

    // Standalone GET still serves the newer record, and PUT older is still rejected with 409 and no push.
    const getAfter = await fetch(`${base}/${id.pubKeyZ32}`);
    expect(getAfter.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await getAfter.arrayBuffer())).records[0].value).toBe("newer");
    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: pOld.payload })).status).toBe(409);
    sub.ws.send(JSON.stringify({ op: "ping" }));
    expect(await sub.nextMessage()).toEqual({ op: "pong" });

    // 2. Proxy mode: even after cacheTtlMs expires a cached packet, the monotonic high-water mark still rejects older PUTs.
    const upstream = await startMockUpstream();
    closers.push(() => upstream.close());
    const proxy = await boot({ upstreams: [upstream.url], limits: { cacheTtlMs: 60, upstreamRefreshMs: 0 } });
    const proxyBase = `http://127.0.0.1:${proxy.port}`;
    expect((await fetch(`${proxyBase}/${id.pubKeyZ32}`, { method: "PUT", body: pNew.payload })).status).toBe(204);
    await new Promise((r) => setTimeout(r, 120));
    // Trigger cache expiry via a read (re-fetched from upstream) and also drop upstream copy so only high-water mark remembers it
    upstream.store.clear();
    expect((await fetch(`${proxyBase}/${id.pubKeyZ32}`)).status).toBe(404);
    expect((await fetch(`${proxyBase}/${id.pubKeyZ32}`, { method: "PUT", body: pOld.payload })).status).toBe(409);
  });

  it("takes a packet dated by a right clock over the one it holds after its host clock is set back, and still refuses older or far-ahead ones", async () => {
    const realNow = Date.now.bind(Date);
    let shift = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
    const MIN = 60_000;
    const dated = (ms: number) => BigInt(ms) * 1000n;
    const valueOf = async (res: Response, key: string) => parseRelayPayload(key, Buffer.from(await res.arrayBuffer())).records[0].value;
    try {
      // Host clock set back `step` minutes while the relay holds a packet dated `heldMin` minutes ago.
      for (const [step, heldMin] of [[60, 55], [0, 55], [15, 6], [15, 4], [11, 2]]) {
        shift = 0;
        const relay = await boot();
        const base = `http://127.0.0.1:${relay.port}`;
        const id = createIdentity();
        const held = makePacket(id, "held", dated(realNow() - heldMin * MIN));
        expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: held.payload })).status).toBe(204);
        shift = -step * MIN;
        const current = makePacket(id, "current", dated(realNow()));
        expect({ step, heldMin, status: (await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: current.payload })).status }).toEqual({ step, heldMin, status: 204 });
        expect(await valueOf(await fetch(`${base}/${id.pubKeyZ32}`), id.pubKeyZ32)).toBe("current");
        // The older packet put again, and one dated a day ahead of a right clock, are still refused.
        expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: held.payload })).status).toBe(409);
        const farAhead = makePacket(id, "far", dated(realNow() + 24 * 60 * MIN));
        expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: farAhead.payload })).status).toBe(409);
        expect(await valueOf(await fetch(`${base}/${id.pubKeyZ32}`), id.pubKeyZ32)).toBe("current");
      }

      // Batch PUT takes the same order.
      shift = 0;
      const batchRelay = await boot();
      const batchBase = `http://127.0.0.1:${batchRelay.port}`;
      const bid = createIdentity();
      const batchPut = async (payload: Buffer) => {
        const res = await fetch(`${batchBase}/batch`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ packets: { [bid.pubKeyZ32]: payload.toString("base64") } }),
        });
        return ((await res.json()) as { results: Record<string, { status: string }> }).results[bid.pubKeyZ32].status;
      };
      const bHeld = makePacket(bid, "held", dated(realNow() - 55 * MIN));
      expect(await batchPut(bHeld.payload)).toBe("ok");
      shift = -60 * MIN;
      expect(await batchPut(makePacket(bid, "current", dated(realNow())).payload)).toBe("ok");
      expect(await batchPut(bHeld.payload)).toBe("stale");

      // Proxy: the upstream holds the key's newer packet; the proxy's host clock is set back an hour.
      shift = 0;
      const upstream = await startMockUpstream();
      closers.push(() => upstream.close());
      const pid = createIdentity();
      upstream.store.set(pid.pubKeyZ32, makePacket(pid, "held", dated(realNow() - 55 * MIN)).payload);
      const proxy = await boot({ upstreams: [upstream.url], limits: { cacheTtlMs: 60, upstreamRefreshMs: 0 } });
      const proxyBase = `http://127.0.0.1:${proxy.port}`;
      expect(await valueOf(await fetch(`${proxyBase}/${pid.pubKeyZ32}`), pid.pubKeyZ32)).toBe("held");
      upstream.store.set(pid.pubKeyZ32, makePacket(pid, "current", dated(realNow())).payload);
      shift = -60 * MIN;
      await new Promise((r) => setTimeout(r, 120));
      const networkOnly = await fetch(`${proxyBase}/${pid.pubKeyZ32}?policy=NetworkOnly`);
      expect(networkOnly.status).toBe(200);
      expect(await valueOf(networkOnly, pid.pubKeyZ32)).toBe("current");
      expect(await valueOf(await fetch(`${proxyBase}/${pid.pubKeyZ32}`), pid.pubKeyZ32)).toBe("current");
    } finally {
      clock.mockRestore();
    }
  });

  it("reads the host's time again a bounded span after its clock ran an hour ahead and was set right, so a device running ahead stops holding the key", async () => {
    const realNow = Date.now.bind(Date);
    const realMono = performance.now.bind(performance);
    let shift = 0;
    let elapsed = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift + elapsed);
    const mono = vi.spyOn(performance, "now").mockImplementation(() => realMono() + elapsed);
    const MIN = 60_000;
    const dated = (ms: number) => BigInt(ms) * 1000n;
    const right = () => realNow() + elapsed;
    const valueOf = async (res: Response, key: string) => parseRelayPayload(key, Buffer.from(await res.arrayBuffer())).records[0].value;
    try {
      const relay = await boot();
      const base = `http://127.0.0.1:${relay.port}`;
      const id = createIdentity();
      const put = async (payload: Buffer) => (await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: payload })).status;
      // The host runs an hour ahead for one PUT, then is set right.
      shift = 60 * MIN;
      expect(await put(makePacket(id, "first", dated(right() - MIN)).payload)).toBe(204);
      shift = 0;
      // A device running 40 min ahead puts the key while the relay still carries that reading.
      expect(await put(makePacket(id, "ahead", dated(right() + 40 * MIN)).payload)).toBe(204);
      // Past the carry span the far-ahead rule reads the host's time: a device with a right clock takes the key.
      elapsed = WALL_CLOCK_CARRY_MAX_MS + MIN;
      expect(await put(makePacket(id, "current", dated(right())).payload)).toBe(204);
      expect(await valueOf(await fetch(`${base}/${id.pubKeyZ32}`), id.pubKeyZ32)).toBe("current");
    } finally {
      clock.mockRestore();
      mono.mockRestore();
    }
  });

  it("isolates upstream pool from batch floods via per-miss IP budget, bounded queue, negative 404 cache, and post-slot breaker check", async () => {
    // Part A: Address A floods NetworkOnly batches while Address B still gets fast answers.
    let slowUpstreamHits = 0;
    const upstream = await startMockUpstream(async (_req, res) => {
      slowUpstreamHits++;
      await new Promise((r) => setTimeout(r, 40));
      if (!res.writableEnded) { res.writeHead(404); res.end(); }
    });
    closers.push(() => upstream.close());

    const relay = await boot({
      upstreams: [upstream.url],
      proxies: 1,
      limits: {
        requestsPerMinute: 120,
        upstreamFetchesPerMinutePerIp: 16,
        upstreamConcurrency: 4,
        upstreamQueueMax: 16,
        negativeCacheTtlMs: 5_000,
        upstreamRefreshMs: 0,
      },
    });
    const base = `http://127.0.0.1:${relay.port}`;

    // Address A sends 10 NetworkOnly batches of 8 random keys (80 keys total, well above its 16/min upstream budget)
    const floodStatuses: number[] = [];
    const flood = Promise.all(
      Array.from({ length: 10 }, async () => {
        const keys = Array.from({ length: 8 }, () => createIdentity().pubKeyZ32);
        const res = await fetch(`${base}/batch`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.10" },
          body: JSON.stringify({ keys, policy: "NetworkOnly" }),
        });
        floodStatuses.push(res.status);
        if (res.status === 429) expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      }),
    );

    // Concurrent GET from Address B completes quickly without waiting behind an unbounded flood
    const victimKey = createIdentity().pubKeyZ32;
    const t0 = performance.now();
    const victim = await fetch(`${base}/${victimKey}`, { headers: { "X-Forwarded-For": "198.51.100.20" } });
    const victimMs = performance.now() - t0;
    await flood;

    expect(victim.status).toBe(404);
    expect(victimMs).toBeLessThan(1500);
    // Only 2 batches of 8 (= 16 misses) from Address A were allowed; the other 8 got 429
    expect(floodStatuses.filter((s) => s === 429).length).toBe(8);
    expect(slowUpstreamHits).toBeLessThanOrEqual(17);

    // Negative 404 cache: repeating victimKey from Address B serves cached 404 without hitting upstream again
    const hitsBeforeNeg = slowUpstreamHits;
    const victimCached = await fetch(`${base}/${victimKey}`, { headers: { "X-Forwarded-For": "198.51.100.20" } });
    expect(victimCached.status).toBe(404);
    expect(slowUpstreamHits).toBe(hitsBeforeNeg);

    // Part B: Bounded semaphore queue returns 503 + Retry-After when full, and queued requests re-check tripped breaker.
    let failHits = 0;
    const failingUpstream = await startMockUpstream(async (_req, res) => {
      failHits++;
      await new Promise((r) => setTimeout(r, 80));
      if (!res.writableEnded) { res.writeHead(500); res.end(); }
    });
    closers.push(() => failingUpstream.close());

    const tightRelay = await boot({
      upstreams: [failingUpstream.url],
      limits: {
        upstreamConcurrency: 1,
        upstreamQueueMax: 1,
        upstreamBreakerThreshold: 1,
        upstreamBreakerCooldownMs: 5_000,
        upstreamRefreshMs: 0,
      },
    });
    const tightBase = `http://127.0.0.1:${tightRelay.port}`;
    const [k1, k2, k3] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];

    // 1st takes the single slot, 2nd waits in queue (maxQueue=1), 3rd overflows queue immediately -> 503 + Retry-After.
    // When 1st fails (500) and trips breaker (threshold=1), 2nd re-checks breaker after taking the slot and bails out as 503
    // WITHOUT firing a 2nd upstream request!
    const [r1, r2, r3] = await Promise.all([
      fetch(`${tightBase}/${k1}`),
      fetch(`${tightBase}/${k2}`),
      fetch(`${tightBase}/${k3}`),
    ]);
    expect(r1.status).toBe(502);
    expect(r2.status).toBe(503);
    expect(r3.status).toBe(503);
    expect(r3.headers.get("retry-after")).toBe("1");
    expect(failHits).toBe(1);
  });

  it("writes a full 256-key snapshot of ~1 KB records over SSE without dropping the subscriber", async () => {
    const relay = await boot({ limits: ROOMY_BYTE_BUDGET });
    const base = `http://127.0.0.1:${relay.port}`;
    const packets = await seedLargeRecords(base, DEFAULT_LIMITS.maxKeysPerConnection);
    const keys = packets.map((p) => p.key);

    // About 390 KB of update frames, past wsQueuedBytes (256 KiB), all arrive on the first connection.
    const controller = new AbortController();
    closers.push(async () => controller.abort());
    const res = await fetch(`${base}/subscribe?keys=${keys.join(",")}`, { signal: controller.signal });
    expect(res.status).toBe(200);
    const sse = await readSseUpdates(res, (updates) => updates.length >= keys.length);
    expect(sse).toHaveLength(keys.length);
    expect(new Map(sse.map((u) => [u.key, u.seq]))).toEqual(new Map(packets.map((p) => [p.key, p.seq.toString()])));
    expect(relay.stats().refused).toBe(0);
  }, 30_000);

  it("writes a full 256-key snapshot of ~1 KB records over WebSocket without dropping the subscriber", async () => {
    const relay = await boot({ limits: ROOMY_BYTE_BUDGET });
    const base = `http://127.0.0.1:${relay.port}`;
    const packets = await seedLargeRecords(base, DEFAULT_LIMITS.maxKeysPerConnection);
    const keys = packets.map((p) => p.key);

    const client = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`);
    closers.push(async () => client.ws.close());
    client.ws.send(JSON.stringify({ op: "subscribe", keys }));
    expect(await client.nextMessage()).toMatchObject({ op: "subscribed", count: keys.length });
    const updates = await readWsUpdates(client, keys.length);
    expect(new Map(updates.map((u) => [u.key, u.seq]))).toEqual(new Map(packets.map((p) => [p.key, p.seq.toString()])));
    // The socket stays subscribed and usable afterwards.
    client.ws.send(JSON.stringify({ op: "ping" }));
    expect(await client.nextMessage()).toEqual({ op: "pong" });
    expect(relay.stats().subscribers).toBe(1);
    expect(relay.stats().refused).toBe(0);
  }, 30_000);

  it("never lets a snapshot frame overtake a live update for its key while a large snapshot is being written", async () => {
    const relay = await boot({ limits: ROOMY_BYTE_BUDGET });
    const base = `http://127.0.0.1:${relay.port}`;
    const packets = await seedLargeRecords(base, DEFAULT_LIMITS.maxKeysPerConnection);
    const keys = packets.map((p) => p.key);

    const client = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`);
    closers.push(async () => client.ws.close());
    // From here on nothing the relay writes reaches the client until release(), whatever the kernel buffers hold.
    const relaySide = holdRelayWrites(relay.port, client);
    client.ws.send(JSON.stringify({ op: "subscribe", keys }));
    await waitFor(() => relay.stats().subscribedKeys === keys.length, 5_000, "the subscription");
    // The relay wrote the first 64 KiB of the ~350 KB snapshot and waits for the client, under the slow-consumer limit.
    const sentWhileHeld = relay.stats().pushEventsSent;
    expect(sentWhileHeld).toBeGreaterThan(0);
    expect(sentWhileHeld).toBeLessThan(keys.length);
    expect(relaySide.held()).toBeGreaterThanOrEqual(64 * 1024);
    expect(relaySide.held()).toBeLessThan(DEFAULT_LIMITS.wsQueuedBytes);

    // Newer records for the first key (its snapshot frame is already written) and the last one (still queued).
    const first = packets[0];
    const last = packets.at(-1)!;
    const newer = [first, last].map((p) => makePacket(p.identity, "newer", p.seq + 1_000n));
    const put = await fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packets: Object.fromEntries(newer.map((p) => [p.key, p.payload.toString("base64")])) }),
    });
    expect(put.status).toBe(200);
    // Both live updates went out while the snapshot was still held mid-way, and it has not moved since.
    expect(relay.stats().pushEventsSent).toBe(sentWhileHeld + 2);
    relaySide.release();

    // Every key once from the snapshot, plus the newer record of the first key; the last key only once, newer.
    const updates = await readWsUpdates(client, keys.length + 1);
    const seqsByKey = new Map<string, bigint[]>();
    for (const u of updates) seqsByKey.set(u.key, [...(seqsByKey.get(u.key) ?? []), BigInt(u.seq)]);
    expect(seqsByKey.size).toBe(keys.length);
    expect(seqsByKey.get(first.key)).toEqual([first.seq, newer[0].seq]);
    expect(seqsByKey.get(last.key)).toEqual([newer[1].seq]);
    for (const p of packets.slice(1, -1)) expect(seqsByKey.get(p.key)).toEqual([p.seq]);
    expect(relay.stats().pushEventsSent).toBe(keys.length + 1);
    client.ws.send(JSON.stringify({ op: "ping" }));
    expect(await client.nextMessage()).toEqual({ op: "pong" });
    expect(relay.stats().refused).toBe(0);
  }, 30_000);

  it("drops a subscriber that never reads its snapshot after a ping interval without progress, and stops on disconnect", async () => {
    const relay = await boot({ limits: { ...ROOMY_BYTE_BUDGET, pingMs: 100 } });
    const base = `http://127.0.0.1:${relay.port}`;
    const keys = (await seedLargeRecords(base, DEFAULT_LIMITS.maxKeysPerConnection)).map((p) => p.key);

    // A client that subscribes to ~350 KB of records and never reads a byte of them.
    const stuck = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`);
    closers.push(async () => stuck.ws.terminate());
    const stuckSide = holdRelayWrites(relay.port, stuck);
    stuck.ws.send(JSON.stringify({ op: "subscribe", keys }));
    // It keeps sending pings, which count as signs of life, so only the snapshot stall check can drop it.
    const keepAlive = setInterval(() => {
      if (stuck.ws.readyState === WebSocket.OPEN) stuck.ws.send(JSON.stringify({ op: "ping" }));
    }, 30);
    closers.push(async () => clearInterval(keepAlive));
    await waitFor(() => relay.stats().subscribedKeys === keys.length, 5_000, "the never-reading subscription");
    expect(relay.stats().pushEventsSent).toBeLessThan(keys.length);
    expect(stuckSide.held()).toBeLessThan(DEFAULT_LIMITS.wsQueuedBytes);
    await waitFor(() => relay.stats().subscribers === 0, 5_000, "the never-reading subscriber to be dropped");
    clearInterval(keepAlive);
    expect(relay.stats().refused).toBe(1);
    expect(relay.stats().pushEventsSent).toBeLessThan(keys.length);
    expect(relay.stats().subscribedKeys).toBe(0);

    // A client that goes away in the middle of its snapshot: the relay stops writing and keeps serving. Its own relay
    // pings every 30 s, so the stall check cannot be what removes it.
    const calm = await boot({ limits: ROOMY_BYTE_BUDGET });
    const calmBase = `http://127.0.0.1:${calm.port}`;
    const calmKeys = (await seedLargeRecords(calmBase, DEFAULT_LIMITS.maxKeysPerConnection)).map((p) => p.key);
    const client = await openWs(`ws://127.0.0.1:${calm.port}/subscribe`);
    holdRelayWrites(calm.port, client);
    client.ws.send(JSON.stringify({ op: "subscribe", keys: calmKeys }));
    await waitFor(() => calm.stats().subscribedKeys === calmKeys.length, 5_000, "the second subscription");
    const sentBeforeClose = calm.stats().pushEventsSent;
    expect(sentBeforeClose).toBeLessThan(calmKeys.length);
    client.ws.terminate();
    await waitFor(() => calm.stats().subscribers === 0, 5_000, "the closed subscriber to be removed");
    const sentAtClose = calm.stats().pushEventsSent;
    await new Promise((r) => setTimeout(r, 300));
    expect(sentAtClose).toBe(sentBeforeClose);
    expect(calm.stats().pushEventsSent).toBe(sentAtClose);
    expect(calm.stats().subscribedKeys).toBe(0);
    expect(calm.stats().refused).toBe(0);
    expect((await fetch(`${calmBase}/healthz`)).status).toBe(200);
  }, 30_000);

  it("defends standalone records and monotonic high-water marks via SLRU without locking out honest new users", async () => {
    const relay = await boot({
      proxies: 1,
      limits: {
        maxCacheEntries: 50,
        maxHighWaterEntries: 200,
        newKeysPerMinutePerIp: 64,
        bytesPerSecondPerIp: 64 * 1024 * 1024,
        burstBytesPerIp: 64 * 1024 * 1024,
      },
    });
    const base = `http://127.0.0.1:${relay.port}`;

    // Victim publishes seq T-60s then seq T (writes = 2 -> promoted to SLRU protected segment); replay of T-60s is 409.
    const victim = createIdentity();
    const nowUs = BigInt(Date.now()) * 1000n;
    const pOld = makePacket(victim, "old-value", nowUs - 60_000_000n);
    const pCur = makePacket(victim, "current-value", nowUs);
    const putAs = (ip: string, key: string, body: Buffer) =>
      fetch(`${base}/${key}`, { method: "PUT", headers: { "X-Forwarded-For": ip }, body });

    expect((await putAs("198.51.100.1", victim.pubKeyZ32, pOld.payload)).status).toBe(204);
    expect((await putAs("198.51.100.1", victim.pubKeyZ32, pCur.payload)).status).toBe(204);
    expect((await putAs("198.51.100.1", victim.pubKeyZ32, pOld.payload)).status).toBe(409);

    // Single IP cannot introduce more than newKeysPerMinutePerIp (64) unseen keys via PUT /batch.
    const batch64 = Object.fromEntries(
      Array.from({ length: 64 }, () => {
        const pkt = makePacket();
        return [pkt.key, pkt.payload.toString("base64")];
      }),
    );
    expect((await fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.2" },
      body: JSON.stringify({ packets: batch64 }),
    })).status).toBe(200);
    const extra1 = makePacket();
    const limited = await putAs("198.51.100.2", extra1.key, extra1.payload);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Distributed flood of 384 one-shot fresh keys across 6 IPs (past maxCacheEntries 50 AND maxHighWaterEntries 200)
    // churns only SLRU probation: no global 503 lockout, and established keys stay protected.
    for (let i = 3; i <= 8; i++) {
      const floodPackets = Object.fromEntries(
        Array.from({ length: 64 }, () => {
          const pkt = makePacket();
          return [pkt.key, pkt.payload.toString("base64")];
        }),
      );
      const res = await fetch(`${base}/batch`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${i}` },
        body: JSON.stringify({ packets: floodPackets }),
      });
      expect(res.status).toBe(200);
    }

    // Honest brand-new user from a fresh IP MUST still succeed with 204 (never locked out by 503!).
    const honestNew = makePacket(createIdentity(), "honest-first-publish");
    expect((await putAs("198.51.100.90", honestNew.key, honestNew.payload)).status).toBe(204);

    // Victim's established standalone record survives AND replay of seq T-60s STILL returns 409!
    const gotVictim = await fetch(`${base}/${victim.pubKeyZ32}`, { headers: { "X-Forwarded-For": "198.51.100.1" } });
    expect(gotVictim.status).toBe(200);
    expect(parseRelayPayload(victim.pubKeyZ32, Buffer.from(await gotVictim.arrayBuffer())).records[0].value).toBe("current-value");
    expect((await putAs("198.51.100.99", victim.pubKeyZ32, pOld.payload)).status).toBe(409);

    // Victim's newer update continues to succeed.
    const pNewer = makePacket(victim, "newer-value", nowUs + 5_000_000n);
    expect((await putAs("198.51.100.1", victim.pubKeyZ32, pNewer.payload)).status).toBe(204);
  }, 30_000);

  it("paces full 256-record snapshots on DEFAULT_LIMITS without drops, bounds churn egress, and never blocks unsubscribe", async () => {
    const relay = await boot({
      proxies: 1,
      limits: {
        // Default per-IP byte budget (128 KiB/s, 256 KiB burst), tight wsOpsPerMinute to test subscribe-only cap.
        wsOpsPerMinute: 4,
      },
    });
    const base = `http://127.0.0.1:${relay.port}`;

    // Seed 256 large (~930 B) records from separate seeder IPs so client IPs start with a fresh DEFAULT_LIMITS bucket.
    const packets = Array.from({ length: 256 }, () => makePacket(createIdentity(), LARGE_RECORD_VALUE));
    for (let i = 0; i < packets.length; i += 64) {
      const slice = packets.slice(i, i + 64);
      const res = await fetch(`${base}/batch`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${10 + i / 64}` },
        body: JSON.stringify({ packets: Object.fromEntries(slice.map((p) => [p.key, p.payload.toString("base64")])) }),
      });
      expect(res.status).toBe(200);
    }
    const keys = packets.map((p) => p.key);

    // Part A: Normal client subscribing to all 256 large records in 4 batches of 64 on DEFAULT_LIMITS receives ALL 256
    // updates paced smoothly on the outbound byte bucket with zero dropped keys and zero unsolicited error frames.
    const normalIp = "198.51.100.40";
    const normalWs = new WebSocket(`ws://127.0.0.1:${relay.port}/subscribe`, { headers: { "X-Forwarded-For": normalIp } });
    closers.push(async () => normalWs.close());
    const normalReceived = new Map<string, string>();
    const normalErrors: unknown[] = [];
    let normalSubscribedCount = 0;
    normalWs.on("message", (data) => {
      const msg = JSON.parse(data.toString("utf8")) as { op?: string; key?: string; seq?: string };
      if (msg.op === "subscribed") normalSubscribedCount++;
      else if (msg.op === "update" && msg.key && msg.seq) normalReceived.set(msg.key, msg.seq);
      else if (msg.op === "error") normalErrors.push(msg);
    });
    await new Promise<void>((res, rej) => { normalWs.once("open", () => res()); normalWs.once("error", rej); });

    for (let i = 0; i < 256; i += 64) {
      normalWs.send(JSON.stringify({ op: "subscribe", keys: keys.slice(i, i + 64) }));
    }
    await waitFor(() => normalSubscribedCount === 4 && normalReceived.size === 256, 8_000, "all 256 paced snapshots");
    expect(normalErrors).toEqual([]);
    expect(normalReceived.size).toBe(256);

    // Part B: Subscribe/unsubscribe churn stays strictly within the per-IP outbound byte budget, subscribe spam hits
    // wsOpsPerMinute, AND unsubscribe STILL succeeds even after wsOpsPerMinute is exhausted!
    const churnIp = "198.51.100.50";
    const churnWs = new WebSocket(`ws://127.0.0.1:${relay.port}/subscribe`, { headers: { "X-Forwarded-For": churnIp } });
    closers.push(async () => churnWs.close());
    let receivedUpdateBytes = 0;
    let sawRateLimited = false;
    let lastUnsubCount = -1;
    churnWs.on("message", (data) => {
      const text = data.toString("utf8");
      const msg = JSON.parse(text) as { op?: string; code?: string; count?: number };
      if (msg.op === "update") receivedUpdateBytes += Buffer.byteLength(text, "utf8");
      if (msg.op === "error" && msg.code === "rate_limited") sawRateLimited = true;
      if (msg.op === "unsubscribed" && typeof msg.count === "number") lastUnsubCount = msg.count;
    });
    await new Promise<void>((res, rej) => { churnWs.once("open", () => res()); churnWs.once("error", rej); });

    const started = performance.now();
    // 5 subscribe calls exceed wsOpsPerMinute (4); 5th subscribe gets rate_limited.
    for (let round = 0; round < 5; round++) {
      churnWs.send(JSON.stringify({ op: "subscribe", keys }));
      await new Promise((r) => setTimeout(r, 80));
      if (round < 4) {
        churnWs.send(JSON.stringify({ op: "unsubscribe", keys }));
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    await waitFor(() => sawRateLimited, 2_000, "subscribe rate_limited");
    const elapsedSec = (performance.now() - started) / 1000;
    const maxAllowedBytes = 256 * 1024 + 128 * 1024 * Math.ceil(elapsedSec + 0.5);
    expect(receivedUpdateBytes).toBeLessThanOrEqual(maxAllowedBytes);

    // Unsubscribe MUST still work immediately after wsOpsPerMinute is exhausted by subscribe spam (no leaked keys!).
    lastUnsubCount = -1;
    churnWs.send(JSON.stringify({ op: "unsubscribe", keys }));
    await waitFor(() => lastUnsubCount === 0, 2_000, "unsubscribe succeeds despite exhausted subscribe op limit");
    expect(lastUnsubCount).toBe(0);

    // Part C: Outbound POST /batch responses also charge the per-IP outbound byte budget.
    const batchIp = "198.51.100.51";
    const batch64Keys = keys.slice(0, 64);
    const statuses: number[] = [];
    for (let n = 0; n < 6; n++) {
      const r = await fetch(`${base}/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": batchIp },
        body: JSON.stringify({ keys: batch64Keys }),
      });
      statuses.push(r.status);
    }
    expect(statuses).toContain(200);
    expect(statuses).toContain(429);
  }, 30_000);

  it("refreshes all 640 subscribed keys in one cycle, schedules fairly across IPs, and charges subscriber upstream budget", async () => {
    // Part A: One's 640-key probe over 4 WebSockets with upstreamRefreshMs: 500.
    const fetchedKeys = new Map<string, number>();
    const upstream = await startMockUpstream((req, res) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      fetchedKeys.set(key, (fetchedKeys.get(key) ?? 0) + 1);
      res.writeHead(404);
      res.end();
    });
    closers.push(() => upstream.close());

    const relay = await boot({
      upstreams: [upstream.url],
      proxies: 1,
      limits: {
        upstreamRefreshMs: 500,
        upstreamConcurrency: 8,
        upstreamRefreshMaxKeysPerCycle: 1024,
        maxKeysPerConnection: 256,
        maxKeysPerIp: 512,
        bytesPerSecondPerIp: 64 * 1024 * 1024,
        burstBytesPerIp: 64 * 1024 * 1024,
      },
    });

    // 4 WebSockets across 4 IPs subscribing to 160 keys each = 640 unique keys.
    const allKeys = Array.from({ length: 640 }, () => createIdentity().pubKeyZ32);
    for (let w = 0; w < 4; w++) {
      const ip = `198.51.100.${60 + w}`;
      const client = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": ip });
      closers.push(async () => client.ws.close());
      client.ws.send(JSON.stringify({ op: "subscribe", keys: allKeys.slice(w * 160, (w + 1) * 160), initial: false }));
      expect(await client.nextMessage()).toMatchObject({ op: "subscribed", count: 160 });
    }

    // All 640 keys must be refreshed within ~1 interval (not 10 intervals = 5 s).
    await waitFor(() => fetchedKeys.size === 640, 2_500, "all 640 subscribed keys refreshed");
    expect(fetchedKeys.size).toBe(640);

    // Part B: Per-IP fairness when total subscribed keys exceed upstreamRefreshMaxKeysPerCycle.
    const fairFetched = new Set<string>();
    const fairUpstream = await startMockUpstream((req, res) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      fairFetched.add(key);
      res.writeHead(404);
      res.end();
    });
    closers.push(() => fairUpstream.close());

    const fairRelay = await boot({
      upstreams: [fairUpstream.url],
      proxies: 1,
      limits: {
        upstreamRefreshMs: 200,
        upstreamConcurrency: 4,
        upstreamRefreshMaxKeysPerCycle: 16,
        bytesPerSecondPerIp: 64 * 1024 * 1024,
        burstBytesPerIp: 64 * 1024 * 1024,
      },
    });

    const heavyKeys = Array.from({ length: 128 }, () => createIdentity().pubKeyZ32);
    const lightKeys = Array.from({ length: 4 }, () => createIdentity().pubKeyZ32);
    const heavyWs = await openWs(`ws://127.0.0.1:${fairRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.70" });
    const lightWs = await openWs(`ws://127.0.0.1:${fairRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.71" });
    closers.push(async () => { heavyWs.ws.close(); lightWs.ws.close(); });

    heavyWs.ws.send(JSON.stringify({ op: "subscribe", keys: heavyKeys, initial: false }));
    expect(await heavyWs.nextMessage()).toMatchObject({ op: "subscribed", count: 128 });
    lightWs.ws.send(JSON.stringify({ op: "subscribe", keys: lightKeys, initial: false }));
    expect(await lightWs.nextMessage()).toMatchObject({ op: "subscribed", count: 4 });

    // Even with cycle cap 16 and heavy IP holding 128 keys, all 4 light IP keys refresh in the very first cycle!
    await waitFor(() => lightKeys.every((k) => fairFetched.has(k)), 1_500, "all 4 light-IP keys refreshed fairly");
    for (const k of lightKeys) expect(fairFetched.has(k)).toBe(true);

    // Part C: Background refresh uses its own per-IP upstreamRefreshPerMinutePerIp counter, never starving interactive PUT/GET.
    let budgetedHits = 0;
    const budgetUpstream = await startMockUpstream((_req, res) => {
      budgetedHits++;
      res.writeHead(404);
      res.end();
    });
    closers.push(() => budgetUpstream.close());
    const budgetRelay = await boot({
      upstreams: [budgetUpstream.url],
      proxies: 1,
      limits: {
        upstreamRefreshMs: 120,
        upstreamConcurrency: 4,
        upstreamRefreshPerMinutePerIp: 4,
      },
    });
    const budgetKeys = Array.from({ length: 20 }, () => createIdentity().pubKeyZ32);
    const budgetWs = await openWs(`ws://127.0.0.1:${budgetRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.80" });
    closers.push(async () => budgetWs.ws.close());
    budgetWs.ws.send(JSON.stringify({ op: "subscribe", keys: budgetKeys, initial: false }));
    expect(await budgetWs.nextMessage()).toMatchObject({ op: "subscribed", count: 20 });
    await new Promise((r) => setTimeout(r, 400));
    expect(budgetedHits).toBe(4);

    // Part D: On DEFAULT_LIMITS (only upstreamRefreshMs shortened), one address subscribed to 200 keys whose
    // background refresh runs >120 upstream fetches can STILL PUT its own record (204) and GET a missing key (404).
    const defaultUpstream = await startMockUpstream();
    closers.push(() => defaultUpstream.close());
    const defaultRelay = await boot({
      upstreams: [defaultUpstream.url],
      proxies: 1,
      limits: { upstreamRefreshMs: 150 },
    });
    const defaultBase = `http://127.0.0.1:${defaultRelay.port}`;
    const userIp = "198.51.100.85";
    const watched200 = Array.from({ length: 200 }, () => createIdentity().pubKeyZ32);
    const userWs = await openWs(`ws://127.0.0.1:${defaultRelay.port}/subscribe`, { "X-Forwarded-For": userIp });
    closers.push(async () => userWs.ws.close());
    userWs.ws.send(JSON.stringify({ op: "subscribe", keys: watched200, initial: false }));
    expect(await userWs.nextMessage()).toMatchObject({ op: "subscribed", count: 200 });

    await waitFor(() => defaultUpstream.stats.gets >= 200, 3_000, "200 background refreshes to complete");

    const ownPkt = makePacket(createIdentity(), "interactive-publish");
    const putOwn = await fetch(`${defaultBase}/${ownPkt.key}`, {
      method: "PUT",
      headers: { "X-Forwarded-For": userIp },
      body: ownPkt.payload,
    });
    expect(putOwn.status).toBe(204);
    const getMissing = await fetch(`${defaultBase}/${createIdentity().pubKeyZ32}`, {
      headers: { "X-Forwarded-For": userIp },
    });
    expect(getMissing.status).toBe(404);
  }, 30_000);

  it("bounds per-request batch concurrency, coalesces concurrent cold GETs, and reports partial overload in errors instead of null", async () => {
    // Part A & B: On DEFAULT_LIMITS (refresh off, 150ms mock upstream), two concurrent 64-key cold Batch GETs
    // AND a 64-key batch followed 20ms later by a 10-key batch all resolve 100% with zero queuedOut drops.
    const slowUpstream = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      await new Promise((r) => setTimeout(r, 150));
      const payload = store.get(key);
      if (!payload) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    closers.push(() => slowUpstream.close());

    const makeStored = (count: number, tag: string) =>
      Array.from({ length: count }, (_, i) => {
        const pkt = makePacket(createIdentity(), `${tag}-${i}`);
        slowUpstream.store.set(pkt.key, pkt.payload);
        return pkt;
      });
    const batchA = makeStored(64, "a");
    const batchB = makeStored(64, "b");
    const batchC = makeStored(64, "c");
    const batchD = makeStored(10, "d");

    const relay = await boot({
      upstreams: [slowUpstream.url],
      proxies: 1,
      limits: { upstreamRefreshMs: 0 },
    });
    const base = `http://127.0.0.1:${relay.port}`;

    // Two concurrent clients requesting 64 distinct cold keys each: both get 64/64 found.
    const [resA, resB] = await Promise.all([
      fetch(`${base}/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.11" },
        body: JSON.stringify({ keys: batchA.map((p) => p.key) }),
      }),
      fetch(`${base}/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.12" },
        body: JSON.stringify({ keys: batchB.map((p) => p.key) }),
      }),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.json() as { packets: Record<string, string | null>; errors?: Record<string, string> };
    const bodyB = await resB.json() as { packets: Record<string, string | null>; errors?: Record<string, string> };
    expect(bodyA.errors).toBeUndefined();
    expect(bodyB.errors).toBeUndefined();
    expect(batchA.filter((p) => bodyA.packets[p.key] === p.payload.toString("base64")).length).toBe(64);
    expect(batchB.filter((p) => bodyB.packets[p.key] === p.payload.toString("base64")).length).toBe(64);

    // One 64-key batch followed 20ms later by a 10-key batch from another client: both get 100% found.
    const reqC = fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.13" },
      body: JSON.stringify({ keys: batchC.map((p) => p.key) }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const reqD = fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.14" },
      body: JSON.stringify({ keys: batchD.map((p) => p.key) }),
    });
    const [resC, resD] = await Promise.all([reqC, reqD]);
    expect(resC.status).toBe(200);
    expect(resD.status).toBe(200);
    const bodyC = await resC.json() as { packets: Record<string, string | null>; errors?: Record<string, string> };
    const bodyD = await resD.json() as { packets: Record<string, string | null>; errors?: Record<string, string> };
    expect(bodyC.errors).toBeUndefined();
    expect(bodyD.errors).toBeUndefined();
    expect(batchC.filter((p) => bodyC.packets[p.key] === p.payload.toString("base64")).length).toBe(64);
    expect(batchD.filter((p) => bodyD.packets[p.key] === p.payload.toString("base64")).length).toBe(10);

    // Part C: One client sending 64-entry PUT /batch across TWO upstreams completes 64/64 ok (0 upstream_overloaded).
    const makeSlowPutUpstream = () => startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      await new Promise((r) => setTimeout(r, 40));
      store.set(key, Buffer.concat(chunks));
      res.writeHead(204);
      res.end();
    });
    const up1 = await makeSlowPutUpstream();
    const up2 = await makeSlowPutUpstream();
    closers.push(() => up1.close(), () => up2.close());

    const putRelay = await boot({
      upstreams: [up1.url, up2.url],
      proxies: 1,
      limits: { upstreamRefreshMs: 0 },
    });
    const putEntries = Array.from({ length: 64 }, (_, i) => makePacket(createIdentity(), `put-${i}`));
    const putPayload: Record<string, string> = {};
    for (const p of putEntries) putPayload[p.key] = p.payload.toString("base64");
    const putRes = await fetch(`http://127.0.0.1:${putRelay.port}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.15" },
      body: JSON.stringify({ packets: putPayload }),
    });
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json() as { results: Record<string, { status: string; error?: string }> };
    const putOk = putEntries.filter((p) => putBody.results[p.key]?.status === "ok").length;
    expect(putOk).toBe(64);
    expect(up1.store.size).toBe(64);
    expect(up2.store.size).toBe(64);

    // Part D: Concurrent duplicate cold misses coalesce into a single upstream GET per key.
    let coalescedUpstreamGets = 0;
    const coalUpstream = await startMockUpstream(async (req, res, store) => {
      coalescedUpstreamGets++;
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      await new Promise((r) => setTimeout(r, 80));
      const payload = store.get(key);
      if (!payload) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    closers.push(() => coalUpstream.close());
    const singleHot = makePacket(createIdentity(), "single-coalesced");
    coalUpstream.store.set(singleHot.key, singleHot.payload);
    const sharedBatch = Array.from({ length: 16 }, (_, i) => {
      const pkt = makePacket(createIdentity(), `shared-${i}`);
      coalUpstream.store.set(pkt.key, pkt.payload);
      return pkt;
    });

    const coalRelay = await boot({
      upstreams: [coalUpstream.url],
      proxies: 1,
      limits: { upstreamRefreshMs: 0 },
    });
    const coalBase = `http://127.0.0.1:${coalRelay.port}`;

    // 10 concurrent GETs for the same cold key -> 1 upstream fetch.
    const singleResponses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetch(`${coalBase}/${singleHot.key}`, { headers: { "X-Forwarded-For": `198.51.100.${30 + i}` } }),
      ),
    );
    for (const r of singleResponses) {
      expect(r.status).toBe(200);
      expect(Buffer.from(await r.arrayBuffer())).toEqual(singleHot.payload);
    }
    expect(coalescedUpstreamGets).toBe(1);

    // 2 concurrent POST /batch requests for the exact same 16 cold keys -> 16 upstream fetches (1 per key).
    coalescedUpstreamGets = 0;
    const [sb1, sb2] = await Promise.all([
      fetch(`${coalBase}/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.51" },
        body: JSON.stringify({ keys: sharedBatch.map((p) => p.key) }),
      }),
      fetch(`${coalBase}/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.52" },
        body: JSON.stringify({ keys: sharedBatch.map((p) => p.key) }),
      }),
    ]);
    expect(sb1.status).toBe(200);
    expect(sb2.status).toBe(200);
    const sb1Json = await sb1.json() as { packets: Record<string, string | null> };
    const sb2Json = await sb2.json() as { packets: Record<string, string | null> };
    expect(sharedBatch.every((p) => sb1Json.packets[p.key] === p.payload.toString("base64"))).toBe(true);
    expect(sharedBatch.every((p) => sb2Json.packets[p.key] === p.payload.toString("base64"))).toBe(true);
    expect(coalescedUpstreamGets).toBe(16);

    // Part E: Genuine partial upstream queue overload reports failed keys in `errors` (NEVER as `null` in `packets`)
    // and `@ghostly/core` parseBatchResponse distinguishes them as `{ kind: "error", code: "upstream_overloaded" }`.
    let releaseBlocker: (() => void) | null = null;
    let onBlockerStart: (() => void) | null = null;
    const waitBlocker = new Promise<void>((r) => { onBlockerStart = r; });
    const overloadUpstream = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      if (key === blockerKey) {
        onBlockerStart?.();
        await new Promise<void>((r) => { releaseBlocker = r; });
      }
      const payload = store.get(key);
      if (!payload) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    closers.push(() => overloadUpstream.close());

    const blockerKey = createIdentity().pubKeyZ32;
    const cachedPkt = makePacket(createIdentity(), "cached-ok");
    const missingKey = createIdentity().pubKeyZ32;
    const overloadedKey = createIdentity().pubKeyZ32;
    overloadUpstream.store.set(cachedPkt.key, cachedPkt.payload);

    const tinyRelay = await boot({
      upstreams: [overloadUpstream.url],
      proxies: 1,
      limits: { upstreamConcurrency: 1, upstreamQueueMax: 0, upstreamRefreshMs: 0 },
    });
    const tinyBase = `http://127.0.0.1:${tinyRelay.port}`;

    // Warm one cached hit and one cached 404 before saturating the single upstream slot.
    expect((await fetch(`${tinyBase}/${cachedPkt.key}`)).status).toBe(200);
    expect((await fetch(`${tinyBase}/${missingKey}`)).status).toBe(404);

    // Hold the sole upstream slot with blockerKey (queue max is 0, so any new upstream miss gets queuedOut).
    const blockerReq = fetch(`${tinyBase}/${blockerKey}`, { headers: { "X-Forwarded-For": "198.51.100.61" } });
    await waitBlocker;

    const partialRes = await fetch(`${tinyBase}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.62" },
      body: JSON.stringify({ keys: [cachedPkt.key, missingKey, overloadedKey] }),
    });
    expect(partialRes.status).toBe(200);
    const partialBytes = new Uint8Array(await partialRes.arrayBuffer());
    const partialJson = JSON.parse(Buffer.from(partialBytes).toString("utf8")) as {
      packets: Record<string, string | null>;
      errors?: Record<string, string>;
    };
    expect(partialJson.packets[cachedPkt.key]).toBe(cachedPkt.payload.toString("base64"));
    expect(partialJson.packets[missingKey]).toBeNull();
    expect(partialJson.packets[overloadedKey]).toBeUndefined();
    expect(partialJson.errors?.[overloadedKey]).toBe("upstream_overloaded");

    // Verify @ghostly/core parseBatchResponse agrees 100%.
    const parsedCore = parseBatchResponse([cachedPkt.key, missingKey, overloadedKey], partialBytes);
    expect(parsedCore.get(cachedPkt.key)?.kind).toBe("packet");
    expect(parsedCore.get(missingKey)).toEqual({ kind: "missing" });
    expect(parsedCore.get(overloadedKey)).toEqual({ kind: "error", code: "upstream_overloaded" });

    // Release blocker so cleanup finishes cleanly.
    releaseBlocker?.();
    await blockerReq;

    // Part F: Client disconnecting mid-batch (`res.destroyed`) stops workers from fetching remaining cold keys.
    let abortUpstreamGets = 0;
    let onTwoStarted: (() => void) | null = null;
    const twoStarted = new Promise<void>((r) => { onTwoStarted = r; });
    const abortUpstream = await startMockUpstream(async (req, res, store) => {
      abortUpstreamGets++;
      if (abortUpstreamGets === 2) onTwoStarted?.();
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      await new Promise((r) => setTimeout(r, 120));
      const payload = store.get(key);
      if (!payload) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    closers.push(() => abortUpstream.close());
    const abortKeys = Array.from({ length: 64 }, () => createIdentity().pubKeyZ32);
    const abortRelay = await boot({
      upstreams: [abortUpstream.url],
      limits: { upstreamConcurrency: 2, upstreamRefreshMs: 0 },
    });
    const ac = new AbortController();
    const abortedFetch = fetch(`http://127.0.0.1:${abortRelay.port}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: abortKeys }),
      signal: ac.signal,
    }).catch(() => null);
    await twoStarted;
    ac.abort();
    await abortedFetch;
    await new Promise((r) => setTimeout(r, 1000));
    expect(abortUpstreamGets).toBe(2);

    // Part G: Shutdown (`stopping`) mid-batch marks unfilled GET misses as `upstream_unavailable` instead of omitting them.
    let stopHits = 0;
    let onFirstTwoDone: (() => void) | null = null;
    const firstTwoDone = new Promise<void>((r) => { onFirstTwoDone = r; });
    const stopUpstream = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      await new Promise((r) => setTimeout(r, 80));
      const payload = store.get(key);
      if (!payload) { res.writeHead(404); res.end(); } else {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(payload);
      }
      stopHits++;
      if (stopHits === 2) onFirstTwoDone?.();
    });
    closers.push(() => stopUpstream.close());
    const stopPkts = Array.from({ length: 12 }, (_, i) => {
      const pkt = makePacket(createIdentity(), `stop-${i}`);
      stopUpstream.store.set(pkt.key, pkt.payload);
      return pkt;
    });
    const stopRelay = await startRelay({
      port: 0,
      host: "127.0.0.1",
      upstreams: [stopUpstream.url],
      limits: { upstreamConcurrency: 2, upstreamRefreshMs: 0 },
      log: () => {},
    });
    const stopBatchReq = fetch(`http://127.0.0.1:${stopRelay.port}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: stopPkts.map((p) => p.key) }),
    });
    await firstTwoDone;
    const closingPromise = stopRelay.close({ stopMs: 2000 });
    const stopRes = await stopBatchReq;
    await closingPromise;
    expect(stopRes.status).toBe(200);
    const stopJson = await stopRes.json() as {
      packets: Record<string, string | null>;
      errors?: Record<string, string>;
    };
    const resolvedKeys = Object.keys(stopJson.packets);
    const errorKeys = Object.keys(stopJson.errors ?? {});
    expect(resolvedKeys.length).toBeGreaterThanOrEqual(2);
    expect(errorKeys.length).toBeGreaterThan(0);
    expect(resolvedKeys.length + errorKeys.length).toBe(12);
    for (const k of errorKeys) {
      expect(stopJson.packets[k]).toBeUndefined();
      expect(stopJson.errors?.[k]).toBe("upstream_unavailable");
    }

    // Part H: Shutdown (`stopping`) mid-PUT /batch marks every unforwarded entry as `upstream_unavailable`.
    let stopPutHits = 0;
    let onFirstTwoPutsDone: (() => void) | null = null;
    const firstTwoPutsDone = new Promise<void>((r) => { onFirstTwoPutsDone = r; });
    const stopPutUpstream = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      await new Promise((r) => setTimeout(r, 80));
      store.set(key, Buffer.concat(chunks));
      res.writeHead(204);
      res.end();
      stopPutHits++;
      if (stopPutHits === 2) onFirstTwoPutsDone?.();
    });
    closers.push(() => stopPutUpstream.close());
    const stopPutPkts = Array.from({ length: 12 }, (_, i) => makePacket(createIdentity(), `stop-put-${i}`));
    const stopPutPayload: Record<string, string> = {};
    for (const p of stopPutPkts) stopPutPayload[p.key] = p.payload.toString("base64");
    const stopPutRelay = await startRelay({
      port: 0,
      host: "127.0.0.1",
      upstreams: [stopPutUpstream.url],
      limits: { upstreamConcurrency: 2, upstreamRefreshMs: 0 },
      log: () => {},
    });
    const stopPutReq = fetch(`http://127.0.0.1:${stopPutRelay.port}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packets: stopPutPayload }),
    });
    await firstTwoPutsDone;
    const closingPutPromise = stopPutRelay.close({ stopMs: 2000 });
    const stopPutRes = await stopPutReq;
    await closingPutPromise;
    expect(stopPutRes.status).toBe(200);
    const stopPutJson = await stopPutRes.json() as {
      results: Record<string, { status: string; seq?: string; error?: string }>;
    };
    const putOkKeys = Object.entries(stopPutJson.results).filter(([, r]) => r.status === "ok").map(([k]) => k);
    const putErrKeys = Object.entries(stopPutJson.results).filter(([, r]) => r.status === "error").map(([k]) => k);
    expect(putOkKeys.length).toBeGreaterThanOrEqual(2);
    expect(putErrKeys.length).toBeGreaterThan(0);
    expect(putOkKeys.length + putErrKeys.length).toBe(12);
    for (const p of stopPutPkts) {
      expect(stopPutJson.results[p.key]).toBeDefined();
    }
    for (const k of putErrKeys) {
      expect(stopPutJson.results[k]).toEqual({ status: "error", error: "upstream_unavailable" });
    }
  }, 30_000);

  it("never serves stale upstream packets older than highWater after cacheTtlMs expiry across GET, Batch GET, and single-upstream rollbacks", async () => {
    const id = createIdentity();
    const seqNew = BigInt(Date.now()) * 1000n;
    const seqOld = seqNew - 60_000_000n;
    const pOld = makePacket(id, "old-seq", seqOld);
    const pNew = makePacket(id, "new-seq", seqNew);

    // Part A: Two upstreams; upstream 1 holds N-1 and fails PUT with 500, upstream 2 accepts PUT of N.
    let up1Gets = 0;
    let up2Gets = 0;
    const up1 = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      if (req.method === "PUT") {
        for await (const _ of req) { /* drain */ }
        res.writeHead(500);
        res.end();
        return;
      }
      up1Gets++;
      const payload = store.get(key);
      if (!payload) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    const up2 = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        store.set(key, Buffer.concat(chunks));
        res.writeHead(204);
        res.end();
        return;
      }
      up2Gets++;
      const payload = store.get(key);
      if (!payload) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    closers.push(() => up1.close(), () => up2.close());
    up1.store.set(id.pubKeyZ32, pOld.payload);

    const relay = await boot({
      upstreams: [up1.url, up2.url],
      limits: { cacheTtlMs: 50, upstreamRefreshMs: 0 },
    });
    const base = `http://127.0.0.1:${relay.port}`;

    // PUT of seq N succeeds via upstream 2 while upstream 1 stays at N-1.
    expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: pNew.payload })).status).toBe(204);
    const firstGet = await fetch(`${base}/${id.pubKeyZ32}`);
    expect(firstGet.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await firstGet.arrayBuffer())).timestampMicros).toBe(seqNew);

    // After cacheTtlMs expires, GET asks upstream 1 first (gets stale N-1), rejects it, falls through to upstream 2,
    // serves seq N, and re-caches seq N so the next read hits cache.
    await new Promise((r) => setTimeout(r, 90));
    const afterTtl = await fetch(`${base}/${id.pubKeyZ32}`);
    expect(afterTtl.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await afterTtl.arrayBuffer())).timestampMicros).toBe(seqNew);
    expect(up1Gets).toBe(1);
    expect(up2Gets).toBe(1);

    // Re-cached immediately: zero additional upstream GETs.
    const cachedAgain = await fetch(`${base}/${id.pubKeyZ32}`);
    expect(cachedAgain.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await cachedAgain.arrayBuffer())).timestampMicros).toBe(seqNew);
    expect(up1Gets).toBe(1);
    expect(up2Gets).toBe(1);

    // After cacheTtlMs expires again, POST /batch also skips upstream 1's stale N-1 and returns seq N from upstream 2.
    await new Promise((r) => setTimeout(r, 90));
    const missingKey = createIdentity().pubKeyZ32;
    const batchRes = await fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [id.pubKeyZ32, missingKey] }),
    });
    expect(batchRes.status).toBe(200);
    const batchBody = await batchRes.json() as { packets: Record<string, string | null>; errors?: Record<string, string> };
    expect(batchBody.errors).toBeUndefined();
    expect(batchBody.packets[missingKey]).toBeNull();
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(batchBody.packets[id.pubKeyZ32]!, "base64")).timestampMicros).toBe(seqNew);

    // NetworkOnly also skips upstream 1's stale N-1 and returns seq N from upstream 2.
    const netOnlyRes = await fetch(`${base}/${id.pubKeyZ32}?policy=NetworkOnly`);
    expect(netOnlyRes.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await netOnlyRes.arrayBuffer())).timestampMicros).toBe(seqNew);

    // Part B: Single upstream rolls back to N-1 while expired payload is still retained in cache.
    const singleUp = await startMockUpstream();
    closers.push(() => singleUp.close());
    const singleRelay = await boot({
      upstreams: [singleUp.url],
      limits: { cacheTtlMs: 50, maxCacheEntries: 2, maxHighWaterEntries: 64, upstreamRefreshMs: 0 },
    });
    const singleBase = `http://127.0.0.1:${singleRelay.port}`;
    expect((await fetch(`${singleBase}/${id.pubKeyZ32}`, { method: "PUT", body: pNew.payload })).status).toBe(204);
    // Upstream silently rolls back to seq N-1.
    singleUp.store.set(id.pubKeyZ32, pOld.payload);
    await new Promise((r) => setTimeout(r, 90));

    // Normal GET falls back to the retained accepted seq N payload (never rolls back to N-1).
    const fallbackGet = await fetch(`${singleBase}/${id.pubKeyZ32}`);
    expect(fallbackGet.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await fallbackGet.arrayBuffer())).timestampMicros).toBe(seqNew);

    // NetworkOnly refuses stale N-1 with 502 instead of serving cached fallback or rolling back.
    const netOnlyStale = await fetch(`${singleBase}/${id.pubKeyZ32}?policy=NetworkOnly`);
    expect(netOnlyStale.status).toBe(502);

    // Part C: After cache LRU eviction (only compact highWater remembers seq N), GET refuses N-1 with 502
    // and POST /batch reports errors[key] = "upstream_unavailable" (never N-1 and never null).
    const filler1 = makePacket(createIdentity(), "filler-1");
    const filler2 = makePacket(createIdentity(), "filler-2");
    const filler3 = makePacket(createIdentity(), "filler-3");
    for (const f of [filler1, filler2, filler3]) {
      expect((await fetch(`${singleBase}/${f.key}`, { method: "PUT", body: f.payload })).status).toBe(204);
    }
    const evictedGet = await fetch(`${singleBase}/${id.pubKeyZ32}`);
    expect(evictedGet.status).toBe(502);

    const evictedBatch = await fetch(`${singleBase}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [id.pubKeyZ32, filler3.key] }),
    });
    expect(evictedBatch.status).toBe(200);
    const evictedBatchJson = await evictedBatch.json() as {
      packets: Record<string, string | null>;
      errors?: Record<string, string>;
    };
    expect(evictedBatchJson.packets[filler3.key]).toBe(filler3.payload.toString("base64"));
    expect(evictedBatchJson.packets[id.pubKeyZ32]).toBeUndefined();
    expect(evictedBatchJson.errors?.[id.pubKeyZ32]).toBe("upstream_unavailable");

    // Part D: Two upstreams where upstream 1 has stale N-1 and upstream 2 has 404 after cache eviction:
    // refuses with 502 instead of rolling back or negative-caching 404.
    const staleUp = await startMockUpstream();
    const emptyUp = await startMockUpstream();
    closers.push(() => staleUp.close(), () => emptyUp.close());
    const mixRelay = await boot({
      upstreams: [staleUp.url, emptyUp.url],
      limits: { cacheTtlMs: 50, maxCacheEntries: 2, maxHighWaterEntries: 64, upstreamRefreshMs: 0 },
    });
    const mixBase = `http://127.0.0.1:${mixRelay.port}`;
    expect((await fetch(`${mixBase}/${id.pubKeyZ32}`, { method: "PUT", body: pNew.payload })).status).toBe(204);
    staleUp.store.set(id.pubKeyZ32, pOld.payload);
    emptyUp.store.clear();
    for (const f of [filler1, filler2, filler3]) {
      expect((await fetch(`${mixBase}/${f.key}`, { method: "PUT", body: f.payload })).status).toBe(204);
    }
    const mixGet = await fetch(`${mixBase}/${id.pubKeyZ32}`);
    expect(mixGet.status).toBe(502);
    // When upstream 2 later receives seq N, it is NOT blocked by a false negative 404 cache entry.
    emptyUp.store.set(id.pubKeyZ32, pNew.payload);
    const recoveredMix = await fetch(`${mixBase}/${id.pubKeyZ32}`);
    expect(recoveredMix.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await recoveredMix.arrayBuffer())).timestampMicros).toBe(seqNew);

    // Part E: Plain GET joining an in-flight NetworkOnly fetch (or background refresh) in the all-upstreams-stale
    // state still gets 200 with retained seq N while the NetworkOnly caller gets 502, coalesced to 1 upstream GET.
    let slowStaleGets = 0;
    const slowStaleUp = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        store.set(key, Buffer.concat(chunks));
        res.writeHead(204);
        res.end();
        return;
      }
      slowStaleGets++;
      await new Promise((r) => setTimeout(r, 200));
      const payload = store.get(key);
      if (!payload) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    closers.push(() => slowStaleUp.close());
    const coalStaleRelay = await boot({
      upstreams: [slowStaleUp.url],
      limits: { cacheTtlMs: 50, upstreamRefreshMs: 0 },
    });
    const coalStaleBase = `http://127.0.0.1:${coalStaleRelay.port}`;
    expect((await fetch(`${coalStaleBase}/${id.pubKeyZ32}`, { method: "PUT", body: pNew.payload })).status).toBe(204);
    slowStaleUp.store.set(id.pubKeyZ32, pOld.payload);
    await new Promise((r) => setTimeout(r, 90));

    const netOnlyReq = fetch(`${coalStaleBase}/${id.pubKeyZ32}?policy=NetworkOnly`);
    await new Promise((r) => setTimeout(r, 50));
    const plainJoinedReq = fetch(`${coalStaleBase}/${id.pubKeyZ32}`);
    const [netOnlyJoinedRes, plainJoinedRes] = await Promise.all([netOnlyReq, plainJoinedReq]);
    expect(netOnlyJoinedRes.status).toBe(502);
    expect(plainJoinedRes.status).toBe(200);
    expect(parseRelayPayload(id.pubKeyZ32, Buffer.from(await plainJoinedRes.arrayBuffer())).timestampMicros).toBe(seqNew);
    expect(slowStaleGets).toBe(1);

    // Part F: Confirmed upstream 404 deletes the expired cache entry so a later stale N-1 from one upstream
    // returns 502 instead of resurrecting N from the stale retained cache.
    const goneUp1 = await startMockUpstream();
    const goneUp2 = await startMockUpstream();
    closers.push(() => goneUp1.close(), () => goneUp2.close());
    const goneRelay = await boot({
      upstreams: [goneUp1.url, goneUp2.url],
      limits: { cacheTtlMs: 50, negativeCacheTtlMs: 50, upstreamRefreshMs: 0 },
    });
    const goneBase = `http://127.0.0.1:${goneRelay.port}`;
    expect((await fetch(`${goneBase}/${id.pubKeyZ32}`, { method: "PUT", body: pNew.payload })).status).toBe(204);
    goneUp1.store.clear();
    goneUp2.store.clear();
    await new Promise((r) => setTimeout(r, 90));
    expect((await fetch(`${goneBase}/${id.pubKeyZ32}`)).status).toBe(404);

    goneUp1.store.set(id.pubKeyZ32, pOld.payload);
    await new Promise((r) => setTimeout(r, 90));
    expect((await fetch(`${goneBase}/${id.pubKeyZ32}`)).status).toBe(502);
  }, 20_000);

  it("validates Ed25519 curve points locally and does not count upstream 4xx client refusals against the shared circuit breaker", async () => {
    // Part A: isValidZ32 rejects off-curve points, y >= p, non-canonical x=0/sign=1, and small-order keys.
    const offCurveBuf = Buffer.alloc(32, 0);
    offCurveBuf[0] = 2; // y = 2 has no square root for x^2 = (y^2 - 1)/(d*y^2 + 1) mod p
    const offCurveZ32 = encodeZ32(offCurveBuf);
    const yEqPBuf = Buffer.alloc(32, 0xff);
    yEqPBuf[0] = 0xed;
    yEqPBuf[31] = 0x7f;
    const nonCanonZeroBuf = Buffer.alloc(32, 0);
    nonCanonZeroBuf[0] = 1;
    nonCanonZeroBuf[31] = 0x80;
    const smallOrderBuf = Buffer.alloc(32, 0);

    expect(isValidZ32(offCurveZ32)).toBe(false);
    expect(isValidZ32(encodeZ32(yEqPBuf))).toBe(false);
    expect(isValidZ32(encodeZ32(nonCanonZeroBuf))).toBe(false);
    expect(isValidZ32(encodeZ32(smallOrderBuf))).toBe(false);
    expect(isValidZ32(createIdentity().pubKeyZ32)).toBe(true);

    // Part B: Off-curve key is rejected locally with 400 across GET, PUT, Batch GET, Batch PUT, WS, and SSE with 0 upstream calls.
    const goodPkt = makePacket(createIdentity(), "healthy-record");
    const putOkPkt = makePacket(createIdentity(), "put-ok");
    const badUpstreamKeys = new Set(Array.from({ length: 8 }, () => createIdentity().pubKeyZ32));
    const badPutPkts = Array.from({ length: 8 }, (_, i) => makePacket(createIdentity(), `bad-put-${i}`));
    const badPutKeys = new Set(badPutPkts.map((p) => p.key));
    let upstreamMode: "normal" | "429" | "408" = "normal";
    let upstreamHits = 0;

    const upstream = await startMockUpstream(async (req, res, store) => {
      upstreamHits++;
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      if (upstreamMode === "429") {
        for await (const _ of req) { /* drain */ }
        res.writeHead(429);
        res.end();
        return;
      }
      if (upstreamMode === "408") {
        for await (const _ of req) { /* drain */ }
        res.writeHead(408);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        if (badPutKeys.has(key)) {
          res.writeHead(400);
          res.end("invalid dns");
          return;
        }
        store.set(key, Buffer.concat(chunks));
        res.writeHead(204);
        res.end();
        return;
      }
      if (badUpstreamKeys.has(key)) {
        res.writeHead(400);
        res.end("rejected key");
        return;
      }
      const payload = store.get(key);
      if (!payload) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    closers.push(() => upstream.close());
    upstream.store.set(goodPkt.key, goodPkt.payload);

    const relay = await boot({
      upstreams: [upstream.url],
      proxies: 1,
      limits: {
        upstreamBreakerThreshold: 3,
        upstreamBreakerCooldownMs: 30_000,
        upstreamRefreshMs: 0,
      },
    });
    const base = `http://127.0.0.1:${relay.port}`;

    // Off-curve key returns 400 locally without calling upstream.
    expect((await fetch(`${base}/${offCurveZ32}`)).status).toBe(400);
    expect((await fetch(`${base}/${offCurveZ32}`, { method: "PUT", body: goodPkt.payload })).status).toBe(400);
    expect((await fetch(`${base}/batch?keys=${offCurveZ32}`)).status).toBe(400);
    expect((await fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [offCurveZ32] }),
    })).status).toBe(400);
    const batchPutOffCurve = await fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packets: { [offCurveZ32]: goodPkt.payload.toString("base64") } }),
    });
    expect(batchPutOffCurve.status).toBe(200);
    expect(await batchPutOffCurve.json()).toEqual({
      results: { [offCurveZ32]: { status: "invalid_key", error: "Invalid public key" } },
    });
    expect((await fetch(`${base}/subscribe?keys=${offCurveZ32}`)).status).toBe(400);
    await expect(openWs(`ws://127.0.0.1:${relay.port}/subscribe?keys=${offCurveZ32}`)).rejects.toThrow(/400/);
    expect(upstreamHits).toBe(0);

    // Part C: Upstream 400 responses on GET, Batch GET, and PUT (well past breaker threshold 3) never trip the breaker.
    const badList = [...badUpstreamKeys];
    const batchBad = await fetch(`${base}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.10" },
      body: JSON.stringify({ keys: badList }),
    });
    expect(batchBad.status).toBe(502);
    for (const p of badPutPkts) {
      const r = await fetch(`${base}/${p.key}`, {
        method: "PUT",
        headers: { "X-Forwarded-For": "198.51.100.11" },
        body: p.payload,
      });
      expect(r.status).toBe(502);
    }

    // Another client's GET and PUT still succeed immediately (breaker remained closed, never 503).
    const healthyGet = await fetch(`${base}/${goodPkt.key}`, { headers: { "X-Forwarded-For": "198.51.100.12" } });
    expect(healthyGet.status).toBe(200);
    expect(Buffer.from(await healthyGet.arrayBuffer())).toEqual(goodPkt.payload);
    const healthyPut = await fetch(`${base}/${putOkPkt.key}`, {
      method: "PUT",
      headers: { "X-Forwarded-For": "198.51.100.12" },
      body: putOkPkt.payload,
    });
    expect(healthyPut.status).toBe(204);

    // Part D: Upstream 429 and 408 DO still count as upstream health failures and open the breaker at threshold 3.
    upstreamMode = "429";
    for (let i = 0; i < 2; i++) {
      expect((await fetch(`${base}/${createIdentity().pubKeyZ32}`, { headers: { "X-Forwarded-For": "198.51.100.13" } })).status).toBe(502);
    }
    upstreamMode = "408";
    expect((await fetch(`${base}/${createIdentity().pubKeyZ32}`, { headers: { "X-Forwarded-For": "198.51.100.13" } })).status).toBe(502);
    // 4th request sees the open circuit breaker (503).
    upstreamMode = "normal";
    expect((await fetch(`${base}/${createIdentity().pubKeyZ32}`, { headers: { "X-Forwarded-For": "198.51.100.14" } })).status).toBe(503);

    // Part E: Cheap spelling and key-count caps run before Ed25519 curve math, and uncached curve checks are
    // bounded per IP by keyChecksPerMinutePerIp (default 1024) without affecting cached keys or other addresses.
    const cpuRelay = await boot({
      proxies: 1,
      limits: {
        unsubscribedIdleMs: 0,
        bytesPerSecondPerIp: 4 * 1024 * 1024,
        burstBytesPerIp: 4 * 1024 * 1024,
      },
    });
    const cpuBase = `http://127.0.0.1:${cpuRelay.port}`;
    const wsCpu1 = await openWs(`ws://127.0.0.1:${cpuRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.41" });
    closers.push(async () => wsCpu1.ws.close());

    // 20 frames of 255 fresh valid keys + one malformed key ("!") perform zero curve checks.
    const makeFreshKeys = (n: number) => Array.from({ length: n }, () => createIdentity().pubKeyZ32);
    for (let round = 0; round < 20; round++) {
      wsCpu1.ws.send(JSON.stringify({ op: "subscribe", keys: [...makeFreshKeys(255), "!"], initial: false }));
      expect(await wsCpu1.nextMessage()).toMatchObject({ op: "error", code: "invalid_key" });
    }
    expect(cpuRelay.stats().curveChecks).toBe(0);

    // Fill wsCpu1 (256 keys) and wsCpu2 (256 keys = 512 maxKeysPerIp).
    const first256 = makeFreshKeys(256);
    wsCpu1.ws.send(JSON.stringify({ op: "subscribe", keys: first256, initial: false }));
    expect(await wsCpu1.nextMessage()).toMatchObject({ op: "subscribed", count: 256 });
    expect(cpuRelay.stats().curveChecks).toBe(256);

    // Exceeding maxKeysPerConnection performs zero curve checks.
    for (let round = 0; round < 3; round++) {
      wsCpu1.ws.send(JSON.stringify({ op: "subscribe", keys: makeFreshKeys(256), initial: false }));
      expect(await wsCpu1.nextMessage()).toMatchObject({ op: "error", code: "max_keys_per_connection" });
    }
    expect(cpuRelay.stats().curveChecks).toBe(256);

    const wsCpu2 = await openWs(`ws://127.0.0.1:${cpuRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.41" });
    closers.push(async () => wsCpu2.ws.close());
    wsCpu2.ws.send(JSON.stringify({ op: "subscribe", keys: makeFreshKeys(256), initial: false }));
    expect(await wsCpu2.nextMessage()).toMatchObject({ op: "subscribed", count: 256 });
    expect(cpuRelay.stats().curveChecks).toBe(512);

    // Exceeding maxKeysPerIp on a 3rd connection performs zero curve checks.
    const wsCpu3 = await openWs(`ws://127.0.0.1:${cpuRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.41" });
    closers.push(async () => wsCpu3.ws.close());
    for (let round = 0; round < 3; round++) {
      wsCpu3.ws.send(JSON.stringify({ op: "subscribe", keys: makeFreshKeys(256), initial: false }));
      expect(await wsCpu3.nextMessage()).toMatchObject({ op: "error", code: "max_keys_per_ip" });
    }
    expect(cpuRelay.stats().curveChecks).toBe(512);

    // Cycling unsubscribe + subscribe with fresh keys caps at keyChecksPerMinutePerIp (1024), then returns rate_limited.
    let current = first256;
    for (let round = 0; round < 2; round++) {
      wsCpu1.ws.send(JSON.stringify({ op: "unsubscribe", keys: current }));
      expect(await wsCpu1.nextMessage()).toMatchObject({ op: "unsubscribed", count: 0 });
      current = makeFreshKeys(256);
      wsCpu1.ws.send(JSON.stringify({ op: "subscribe", keys: current, initial: false }));
      expect(await wsCpu1.nextMessage()).toMatchObject({ op: "subscribed", count: 256 });
    }
    expect(cpuRelay.stats().curveChecks).toBe(1024);

    wsCpu1.ws.send(JSON.stringify({ op: "unsubscribe", keys: current }));
    expect(await wsCpu1.nextMessage()).toMatchObject({ op: "unsubscribed", count: 0 });
    wsCpu1.ws.send(JSON.stringify({ op: "subscribe", keys: makeFreshKeys(256), initial: false }));
    expect(await wsCpu1.nextMessage()).toMatchObject({ op: "error", code: "rate_limited" });
    expect(cpuRelay.stats().curveChecks).toBe(1024);

    // HTTP GET on an uncached key from the same IP is also bounded (429 + Retry-After).
    const httpLimited = await fetch(`${cpuBase}/${createIdentity().pubKeyZ32}`, {
      headers: { "X-Forwarded-For": "198.51.100.41" },
    });
    expect(httpLimited.status).toBe(429);
    expect(Number(httpLimited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(cpuRelay.stats().curveChecks).toBe(1024);

    // Cached keys from the same IP and fresh keys from another IP still work immediately.
    wsCpu1.ws.send(JSON.stringify({ op: "subscribe", keys: [first256[0]], initial: false }));
    expect(await wsCpu1.nextMessage()).toMatchObject({ op: "subscribed", count: 1 });
    expect(cpuRelay.stats().curveChecks).toBe(1024);

    const wsOther = await openWs(`ws://127.0.0.1:${cpuRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.42" });
    closers.push(async () => wsOther.ws.close());
    wsOther.ws.send(JSON.stringify({ op: "subscribe", keys: makeFreshKeys(4), initial: false }));
    expect(await wsOther.nextMessage()).toMatchObject({ op: "subscribed", count: 4 });
    expect(cpuRelay.stats().curveChecks).toBe(1028);
  }, 20_000);

  it("enforces per-address fairness at maxConnections and closes idle unsubscribed WebSockets after unsubscribedIdleMs", async () => {
    // Part A: When maxConnections is full across multi-connection addresses, a fresh address evicts the oldest
    // connection from the heaviest holder (code 1013) and connects cleanly; an invalid upgrade never evicts anyone.
    const relay = await boot({
      proxies: 1,
      limits: {
        maxConnections: 6,
        maxConnectionsPerIp: 4,
        connectsPerMinutePerIp: 30,
        unsubscribedIdleMs: 0,
      },
    });

    const keyA = createIdentity().pubKeyZ32;
    const heldA: Array<{ ws: WebSocket; closed: Promise<number> }> = [];
    const heldB: Array<{ ws: WebSocket; closed: Promise<number> }> = [];
    for (let i = 0; i < 3; i++) {
      const cA = await openWs(`ws://127.0.0.1:${relay.port}/subscribe?keys=${keyA}&initial=0`, { "X-Forwarded-For": "198.51.100.21" });
      await cA.nextMessage();
      heldA.push({ ws: cA.ws, closed: new Promise<number>((done) => cA.ws.once("close", (code) => done(code))) });
      closers.push(async () => cA.ws.close());

      const cB = await openWs(`ws://127.0.0.1:${relay.port}/subscribe?keys=${keyA}&initial=0`, { "X-Forwarded-For": "198.51.100.22" });
      await cB.nextMessage();
      heldB.push({ ws: cB.ws, closed: new Promise<number>((done) => cB.ws.once("close", (code) => done(code))) });
      closers.push(async () => cB.ws.close());
    }
    expect(relay.stats().subscribers).toBe(6);

    // Invalid upgrade query key must NOT evict any existing subscriber.
    await expect(openWs(`ws://127.0.0.1:${relay.port}/subscribe?keys=badkey`, { "X-Forwarded-For": "198.51.100.23" })).rejects.toThrow(/400/);
    expect(relay.stats().subscribers).toBe(6);
    expect(heldA[0].ws.readyState).toBe(WebSocket.OPEN);

    // Fresh address .23 connects cleanly by evicting oldest socket of heaviest holder (.21).
    const fresh1 = await openWs(`ws://127.0.0.1:${relay.port}/subscribe?keys=${keyA}&initial=0`, { "X-Forwarded-For": "198.51.100.23" });
    closers.push(async () => fresh1.ws.close());
    expect(await fresh1.nextMessage()).toMatchObject({ op: "subscribed", count: 1 });
    expect(await heldA[0].closed).toBe(1013);
    expect(relay.stats().subscribers).toBe(6);

    // Next fresh address .24 evicts oldest socket of .22 (now the heaviest holder with 3).
    const fresh2 = await openWs(`ws://127.0.0.1:${relay.port}/subscribe?keys=${keyA}&initial=0`, { "X-Forwarded-For": "198.51.100.24" });
    closers.push(async () => fresh2.ws.close());
    expect(await fresh2.nextMessage()).toMatchObject({ op: "subscribed", count: 1 });
    expect(await heldB[0].closed).toBe(1013);
    expect(relay.stats().subscribers).toBe(6);

    // Part B: Unsubscribed WebSocket closes after unsubscribedIdleMs even when pinging; subscribed sockets stay open;
    // unsubscribing down to 0 keys arms the idle timer again.
    const idleRelay = await boot({
      proxies: 1,
      limits: { unsubscribedIdleMs: 140, pingMs: 5_000 },
    });

    const idleClient = await openWs(`ws://127.0.0.1:${idleRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.31" });
    closers.push(async () => idleClient.ws.close());
    const idleClosed = new Promise<{ code: number; reason: string }>((done) => {
      idleClient.ws.once("close", (code, reason) => done({ code, reason: reason.toString("utf8") }));
    });
    // Sending op:ping does not satisfy the subscription requirement.
    idleClient.ws.send(JSON.stringify({ op: "ping" }));
    expect(await idleClient.nextMessage()).toEqual({ op: "pong" });

    // Subscribed client stays open well past unsubscribedIdleMs.
    const subClient = await openWs(`ws://127.0.0.1:${idleRelay.port}/subscribe`, { "X-Forwarded-For": "198.51.100.32" });
    closers.push(async () => subClient.ws.close());
    subClient.ws.send(JSON.stringify({ op: "subscribe", keys: [keyA], initial: false }));
    expect(await subClient.nextMessage()).toMatchObject({ op: "subscribed", count: 1 });

    expect(await idleClosed).toEqual({ code: 1000, reason: "Idle without subscriptions" });
    await new Promise((r) => setTimeout(r, 120));
    expect(subClient.ws.readyState).toBe(WebSocket.OPEN);
    expect(idleRelay.stats().subscribers).toBe(1);

    // Unsubscribing down to 0 keys closes subClient after unsubscribedIdleMs.
    const subClosed = new Promise<{ code: number; reason: string }>((done) => {
      subClient.ws.once("close", (code, reason) => done({ code, reason: reason.toString("utf8") }));
    });
    subClient.ws.send(JSON.stringify({ op: "unsubscribe", keys: [keyA] }));
    expect(await subClient.nextMessage()).toMatchObject({ op: "unsubscribed", count: 0 });
    expect(await subClosed).toEqual({ code: 1000, reason: "Idle without subscriptions" });
    expect(idleRelay.stats().subscribers).toBe(0);
  }, 20_000);

  it("a subscribe the relay reads after closing an idle WebSocket holds no keys for that address", async () => {
    const relay = await boot({ proxies: 1, limits: { unsubscribedIdleMs: 50, maxKeysPerIp: 2 } });
    const url = `ws://127.0.0.1:${relay.port}/subscribe`;
    const late = await openWs(url, { "X-Forwarded-For": "198.51.100.41" });
    closers.push(async () => late.ws.close());
    const lateClosed = new Promise<number>((done) => late.ws.once("close", (code) => done(code)));
    // A busy relay (here, this process blocked) reads the subscribe only after its idle timer has closed the socket.
    late.ws.send(JSON.stringify({ op: "subscribe", keys: [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32], initial: false }));
    const until = Date.now() + 120;
    while (Date.now() < until) { /* hold the event loop past unsubscribedIdleMs */ }
    expect(await lateClosed).toBe(1000);
    await waitFor(() => relay.stats().subscribers === 0, 2000, "the idle socket to go");
    expect(relay.stats().subscribedKeys).toBe(0);

    // The same address subscribes its full share again on a new connection.
    const again = await openWs(url, { "X-Forwarded-For": "198.51.100.41" });
    closers.push(async () => again.ws.close());
    again.ws.send(JSON.stringify({ op: "subscribe", keys: [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32], initial: false }));
    expect(await again.nextMessage()).toMatchObject({ op: "subscribed", count: 2 });
  }, 10_000);

  it("bounds uncached key checks over all addresses by keyChecksPerMinute and keeps serving held keys", async () => {
    const relay = await boot({
      proxies: 1,
      limits: { keyChecksPerMinute: 512, bytesPerSecondPerIp: 4 * 1024 * 1024, burstBytesPerIp: 4 * 1024 * 1024 },
    });
    const base = `http://127.0.0.1:${relay.port}`;
    const held = makePacket();
    expect((await fetch(`${base}/${held.key}`, { method: "PUT", body: held.payload, headers: { "X-Forwarded-For": "198.51.100.60" } })).status).toBe(204);

    // 16 addresses (one /64 each) send one 64-key batch of fresh keys: each stays under keyChecksPerMinutePerIp.
    const statuses: number[] = [];
    let retryAfter = 0;
    for (let n = 0; n < 16; n++) {
      const keys = Array.from({ length: 64 }, () => createIdentity().pubKeyZ32);
      const res = await fetch(`${base}/batch?keys=${keys.join(",")}`, { headers: { "X-Forwarded-For": `2001:db8:0:${n}::1` } });
      statuses.push(res.status);
      if (res.status === 503) retryAfter = Number(res.headers.get("retry-after"));
      await res.arrayBuffer();
    }
    expect(relay.stats().curveChecks).toBeLessThanOrEqual(512);
    expect(statuses.filter((s) => s === 200).length).toBe(7);
    expect(statuses.filter((s) => s === 503).length).toBe(9);
    expect(retryAfter).toBeGreaterThanOrEqual(1);

    // What is left of the minute's total (1 + 7 * 64 spent) still goes, to the last check.
    const rest = Array.from({ length: 63 }, () => createIdentity().pubKeyZ32);
    expect((await fetch(`${base}/batch?keys=${rest.join(",")}`, { headers: { "X-Forwarded-For": "2001:db8:0:16::1" } })).status).toBe(200);
    expect(relay.stats().curveChecks).toBe(512);

    // An uncached single key is refused the same way from a fresh address, on HTTP and on a push subscribe.
    const single = await fetch(`${base}/${createIdentity().pubKeyZ32}`, { headers: { "X-Forwarded-For": "2001:db8:0:99::1" } });
    expect(single.status).toBe(503);
    const ws = await openWs(`ws://127.0.0.1:${relay.port}/subscribe`, { "X-Forwarded-For": "2001:db8:0:98::1" });
    closers.push(async () => ws.ws.close());
    ws.ws.send(JSON.stringify({ op: "subscribe", keys: [createIdentity().pubKeyZ32], initial: false }));
    expect(await ws.nextMessage()).toMatchObject({ op: "error", code: "rate_limited" });
    expect(relay.stats().curveChecks).toBeLessThanOrEqual(512);

    // A held key costs no check and is still served, to anyone.
    const get = await fetch(`${base}/${held.key}`, { headers: { "X-Forwarded-For": "2001:db8:0:97::1" } });
    expect(get.status).toBe(200);
    expect(Buffer.from(await get.arrayBuffer()).equals(held.payload)).toBe(true);
    ws.ws.send(JSON.stringify({ op: "subscribe", keys: [held.key], initial: false }));
    expect(await ws.nextMessage()).toMatchObject({ op: "subscribed", count: 1 });
  }, 20_000);

  it("parses settings, flags typos, formats listenProblem, and shuts down server.mjs cleanly on SIGTERM", async () => {
    expect(readSettings({})).toEqual({
      port: 49490,
      host: "0.0.0.0",
      upstreams: [],
      origins: [],
      proxies: 0,
      cloudflare: false,
      limits: {},
      ignored: [],
    });
    expect(readSettings({
      PORT: "8080",
      GHOSTLY_PKARR_UPSTREAMS: "https://relay-a.example/, https://relay-b.example",
      GHOSTLY_RELAY_PROXIES: "1",
      GHOSTLY_RELAY_MAX_BATCH_KEYS: "32",
      GHOSTLY_RELAY_UPSTREAM_REFRESH_MS: "0",
      GHOSTLY_RELAY_ORIGIN: "https://app.example",
    })).toEqual({
      port: 8080,
      host: "127.0.0.1",
      upstreams: ["https://relay-a.example", "https://relay-b.example"],
      origins: [],
      proxies: 1,
      cloudflare: false,
      limits: { maxBatchKeys: 32, upstreamRefreshMs: 0 },
      ignored: ["GHOSTLY_RELAY_ORIGIN (GHOSTLY_RELAY_ORIGINS?)"],
    });
    expect(() => readSettings({ GHOSTLY_RELAY_PROXIES: "1", GHOSTLY_RELAY_CLOUDFLARE: "1" })).toThrow(/GHOSTLY_RELAY_CLOUDFLARE=1/);
    expect(() => readSettings({ GHOSTLY_PKARR_UPSTREAMS: "ftp://bad.example" })).toThrow(/HTTP\(S\) upstream/);
    expect(limitVariable("maxBatchKeys")).toBe("GHOSTLY_RELAY_MAX_BATCH_KEYS");
    expect(rateKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(listenProblem(Object.assign(new Error("in use"), { code: "EADDRINUSE" }), { port: 49490, host: "127.0.0.1" }))
      .toBe("port 49490 on 127.0.0.1 is already in use (PORT)");

    // Spawn server.mjs, open a WS client, send SIGTERM, verify 1001 close and clean exit 0
    const serviceDir = resolve(import.meta.dirname, "../../../infra/services/pkarr-relay");
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GHOSTLY_|PORT$|HOST$)/.test(k)));
    const testPort = 49591;
    const child: ChildProcess = spawn(process.execPath, ["server.mjs"], {
      cwd: serviceDir,
      env: { ...cleanEnv, HOST: "127.0.0.1", PORT: String(testPort) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    closers.push(async () => { child.kill("SIGKILL"); });

    const lines: string[] = [];
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    await new Promise<void>((ready, fail) => {
      const poll = setInterval(() => { if (lines.some((l) => l.includes(`on port ${testPort}`))) { clearInterval(poll); ready(); } }, 40);
      void exited.then(() => { clearInterval(poll); fail(new Error(`pkarr-relay exited early: ${lines.join("\n")}`)); });
    });

    const { ws } = await openWs(`ws://127.0.0.1:${testPort}/subscribe`);
    const closed = new Promise<{ code: number; reason: string }>((done) => {
      ws.once("close", (code, reason) => done({ code, reason: reason.toString("utf8") }));
    });
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(await closed).toEqual({ code: 1001, reason: "The relay is stopping" });
    expect(lines.some((l) => l.includes("Ghostly Pkarr relay stopping (1 subscriber)"))).toBe(true);
    expect(lines.at(-1)).toMatch(/Ghostly Pkarr relay stopped$/);
  }, 20_000);

  it("allows If-Match in CORS preflight, enforces If-Match CAS in standalone mode, and forwards If-Match + 412/428 in proxy mode", async () => {
    const id = createIdentity();
    const absentId = createIdentity();
    const baseSeq = BigInt(Date.now()) * 1000n;
    const p1 = makePacket(id, "v1", baseSeq);
    const p2 = makePacket(id, "v2", baseSeq + 1_000n);
    const p3 = makePacket(id, "v3", baseSeq + 2_000n);
    const p4 = makePacket(id, "v4", baseSeq + 3_000n);

    // 1. Standalone relay: CORS preflight + If-Match CAS + RelayPool.turnPut
    const standalone = await boot();
    const sBase = `http://127.0.0.1:${standalone.port}`;

    // CORS preflight for PUT with If-Match must advertise If-Match in Access-Control-Allow-Headers.
    const preflight = await fetch(`${sBase}/${id.pubKeyZ32}`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://ghostly.example",
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "if-match",
      },
    });
    expect(preflight.status).toBe(204);
    const allowHeaders = (preflight.headers.get("access-control-allow-headers") ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase());
    expect(allowHeaders).toContain("if-match");

    // Absent key with If-Match fails 412 (both specific seq and wildcard *).
    expect((await fetch(`${sBase}/${absentId.pubKeyZ32}`, {
      method: "PUT",
      headers: { "If-Match": baseSeq.toString() },
      body: makePacket(absentId, "nope", baseSeq + 10n).payload,
    })).status).toBe(412);
    expect((await fetch(`${sBase}/${absentId.pubKeyZ32}`, {
      method: "PUT",
      headers: { "If-Match": "*" },
      body: makePacket(absentId, "nope", baseSeq + 20n).payload,
    })).status).toBe(412);

    // Malformed If-Match headers are rejected with 400.
    for (const bad of ["not-a-seq", "", "-1", "18446744073709551616", "123\r\nX-Inject: 1"]) {
      const badRes = await fetch(`${sBase}/${id.pubKeyZ32}`, {
        method: "PUT",
        headers: { "If-Match": bad.replace(/\r|\n/g, " ") },
        body: p1.payload,
      });
      expect(badRes.status).toBe(400);
    }

    // Seed S1 unconditionally -> 204, subscribe via WS to ensure rejected 412 puts never fan out.
    expect((await fetch(`${sBase}/${id.pubKeyZ32}`, { method: "PUT", body: p1.payload })).status).toBe(204);
    const { ws, nextMessage } = await openWs(`ws://127.0.0.1:${standalone.port}/subscribe`);
    ws.send(JSON.stringify({ op: "subscribe", keys: [id.pubKeyZ32] }));
    expect((await nextMessage()).op).toBe("subscribed");
    expect((await nextMessage()).seq).toBe(p1.seq.toString());

    // Device A puts S2 with matching If-Match: S1 -> 204.
    expect((await fetch(`${sBase}/${id.pubKeyZ32}`, {
      method: "PUT",
      headers: { "If-Match": p1.seq.toString() },
      body: p2.payload,
    })).status).toBe(204);
    expect((await nextMessage()).seq).toBe(p2.seq.toString());

    // Racing Device B puts S3 with stale If-Match: S1 -> 412, relay keeps S2!
    expect((await fetch(`${sBase}/${id.pubKeyZ32}`, {
      method: "PUT",
      headers: { "If-Match": p1.seq.toString() },
      body: p3.payload,
    })).status).toBe(412);
    const stillS2 = Buffer.from(await (await fetch(`${sBase}/${id.pubKeyZ32}`)).arrayBuffer());
    expect(parseRelayPayload(id.pubKeyZ32, stillS2).timestampMicros).toBe(p2.seq);

    // Quoted If-Match and wildcard * both succeed against S2.
    expect((await fetch(`${sBase}/${id.pubKeyZ32}`, {
      method: "PUT",
      headers: { "If-Match": `"${p2.seq.toString()}"` },
      body: p3.payload,
    })).status).toBe(204);
    expect((await nextMessage()).seq).toBe(p3.seq.toString());
    ws.close();

    // RelayPool.turnPut against loopback standalone relay enforces CAS.
    const pool = new RelayPool({ relays: [sBase], log: () => {} });
    const staleTurn = await pool.turnPut(id.pubKeyZ32, p4.payload, { [sBase]: p1.seq.toString() });
    expect(staleTurn).toEqual([{ source: sBase, outcome: "refused", detail: "HTTP 412" }]);
    const okTurn = await pool.turnPut(id.pubKeyZ32, p4.payload, { [sBase]: p3.seq.toString() });
    expect(okTurn).toEqual([{ source: sBase, outcome: "stored", detail: "HTTP 204" }]);

    // Batch PUT with optional per-key conditions enforces CAS in standalone mode.
    const p5 = makePacket(id, "v5", baseSeq + 4_000n);
    const batchStale = await fetch(`${sBase}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packets: { [id.pubKeyZ32]: p5.payload.toString("base64") },
        conditions: { [id.pubKeyZ32]: p2.seq.toString() },
      }),
    });
    expect(batchStale.status).toBe(200);
    expect((await batchStale.json() as { results: Record<string, { status: string }> }).results[id.pubKeyZ32].status).toBe("precondition_failed");
    const batchOk = await fetch(`${sBase}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packets: { [id.pubKeyZ32]: p5.payload.toString("base64") },
        conditions: { [id.pubKeyZ32]: p4.seq.toString() },
      }),
    });
    expect(batchOk.status).toBe(200);
    expect((await batchOk.json() as { results: Record<string, { status: string }> }).results[id.pubKeyZ32].status).toBe("ok");

    // 2. Proxy relay: forwards If-Match upstream, propagates 412 and 428 without caching or tripping breaker.
    const seenIfMatch: Array<string | undefined> = [];
    let force428 = false;
    const upstream = await startMockUpstream(async (req, res, store) => {
      const key = new URL(req.url ?? "/", "http://upstream").pathname.slice(1);
      if (req.method === "PUT") {
        const cond = req.headers["if-match"] as string | undefined;
        seenIfMatch.push(cond);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = Buffer.concat(chunks);
        if (force428) {
          res.writeHead(428);
          res.end();
          return;
        }
        const held = store.get(key);
        if (cond !== undefined) {
          const heldSeq = held ? held.readBigUInt64BE(64).toString() : null;
          if (cond === "*" ? !held : heldSeq !== cond) {
            res.writeHead(412);
            res.end();
            return;
          }
        }
        store.set(key, body);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const held = store.get(key);
        res.writeHead(held ? 200 : 404, held ? { "Content-Type": "application/octet-stream" } : undefined);
        res.end(held);
        return;
      }
      res.writeHead(405);
      res.end();
    });
    closers.push(upstream.close);

    // Seed upstream directly with p1 so the proxy starts with an empty cache (like after a restart).
    upstream.store.set(id.pubKeyZ32, p1.payload);
    const proxy = await boot({
      upstreams: [upstream.url],
      limits: { upstreamBreakerThreshold: 2, upstreamRefreshMs: 0 },
    });
    const pBase = `http://127.0.0.1:${proxy.port}`;

    // Proxy forwards If-Match to upstream even when local cache is empty -> 204!
    expect((await fetch(`${pBase}/${id.pubKeyZ32}`, {
      method: "PUT",
      headers: { "If-Match": p1.seq.toString() },
      body: p2.payload,
    })).status).toBe(204);
    expect(seenIfMatch).toEqual([p1.seq.toString()]);

    // Repeated 412s (> upstreamBreakerThreshold) must propagate 412, NOT overwrite cache, and NOT trip breaker!
    const proxyPool = new RelayPool({ relays: [pBase], log: () => {} });
    for (let i = 0; i < 4; i++) {
      const res = await proxyPool.turnPut(id.pubKeyZ32, p3.payload, { [pBase]: p1.seq.toString() });
      expect(res).toEqual([{ source: pBase, outcome: "refused", detail: "HTTP 412" }]);
    }
    const cachedAfter412 = Buffer.from(await (await fetch(`${pBase}/${id.pubKeyZ32}`)).arrayBuffer());
    expect(parseRelayPayload(id.pubKeyZ32, cachedAfter412).timestampMicros).toBe(p2.seq);

    // Repeated 428s (> upstreamBreakerThreshold) must propagate 428, NOT overwrite cache, and NOT trip breaker!
    force428 = true;
    for (let i = 0; i < 3; i++) {
      const res = await proxyPool.turnPut(id.pubKeyZ32, p3.payload, { [pBase]: p2.seq.toString() });
      expect(res).toEqual([{ source: pBase, outcome: "refused", detail: "HTTP 428" }]);
    }
    force428 = false;

    // Upstream breaker is still closed: valid conditional PUT p3 succeeds!
    const afterRes = await proxyPool.turnPut(id.pubKeyZ32, p3.payload, { [pBase]: p2.seq.toString() });
    expect(afterRes).toEqual([{ source: pBase, outcome: "stored", detail: "HTTP 204" }]);
    expect(upstream.store.get(id.pubKeyZ32)?.equals(p3.payload)).toBe(true);
  });

  it("answers NetworkOnly single, batch, turnRead, and chained proxy reads from the standalone store", async () => {
    const id = createIdentity();
    const missing = createIdentity();
    const baseSeq = BigInt(Date.now()) * 1000n;
    const p1 = makePacket(id, "turn-1", baseSeq);
    const p2 = makePacket(id, "turn-2", baseSeq + 1_000n);

    const standalone = await boot();
    const sBase = `http://127.0.0.1:${standalone.port}`;

    // Before PUT, NetworkOnly returns 404.
    expect((await fetch(`${sBase}/${id.pubKeyZ32}?policy=NetworkOnly`)).status).toBe(404);

    // Seed standalone store.
    expect((await fetch(`${sBase}/${id.pubKeyZ32}`, { method: "PUT", body: p1.payload })).status).toBe(204);

    // Single GET ?policy=NetworkOnly returns 200 with stored packet.
    const singleNet = await fetch(`${sBase}/${id.pubKeyZ32}?policy=NetworkOnly`);
    expect(singleNet.status).toBe(200);
    expect(Buffer.from(await singleNet.arrayBuffer()).equals(p1.payload)).toBe(true);

    // GET /batch?keys=...&policy=NetworkOnly returns stored packet.
    const batchGetNet = await fetch(`${sBase}/batch?keys=${id.pubKeyZ32},${missing.pubKeyZ32}&policy=NetworkOnly`);
    expect(batchGetNet.status).toBe(200);
    const batchGetBody = await batchGetNet.json() as { packets: Record<string, string | null> };
    expect(batchGetBody.packets[id.pubKeyZ32]).toBe(p1.payload.toString("base64"));
    expect(batchGetBody.packets[missing.pubKeyZ32]).toBeNull();

    // POST /batch { policy: "NetworkOnly" } returns stored packet.
    const batchPostNet = await fetch(`${sBase}/batch`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ keys: [id.pubKeyZ32, missing.pubKeyZ32], policy: "NetworkOnly" }),
    });
    expect(batchPostNet.status).toBe(200);
    const batchPostBody = await batchPostNet.json() as { packets: Record<string, string | null> };
    expect(batchPostBody.packets[id.pubKeyZ32]).toBe(p1.payload.toString("base64"));
    expect(batchPostBody.packets[missing.pubKeyZ32]).toBeNull();

    // RelayPool.turnRead against loopback standalone relay finds the stored record, enabling CAS turnPut.
    const pool = new RelayPool({ relays: [sBase], log: () => {} });
    const turn = await pool.turnRead(id.pubKeyZ32);
    expect(turn).toHaveLength(1);
    expect(turn[0].answered).toBe(true);
    expect(turn[0].payloads).toHaveLength(1);
    expect(parseRelayPayload(id.pubKeyZ32, turn[0].payloads[0]).timestampMicros).toBe(p1.seq);
    const casPut = await pool.turnPut(id.pubKeyZ32, p2.payload, { [sBase]: p1.seq.toString() });
    expect(casPut).toEqual([{ source: sBase, outcome: "stored", detail: "HTTP 204" }]);

    // Chained proxy in front of standalone relay: NetworkOnly and plain GET both see p2 (no negative 404 caching).
    const chainedProxy = await boot({ upstreams: [sBase], limits: { upstreamRefreshMs: 0 } });
    const cBase = `http://127.0.0.1:${chainedProxy.port}`;
    const cNet = await fetch(`${cBase}/${id.pubKeyZ32}?policy=NetworkOnly`);
    expect(cNet.status).toBe(200);
    expect(Buffer.from(await cNet.arrayBuffer()).equals(p2.payload)).toBe(true);
    const cPlain = await fetch(`${cBase}/${id.pubKeyZ32}`);
    expect(cPlain.status).toBe(200);
    expect(Buffer.from(await cPlain.arrayBuffer()).equals(p2.payload)).toBe(true);
  });
});
