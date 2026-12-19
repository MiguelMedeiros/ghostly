import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createIdentity,
  createLink,
  createRelayPayload,
  LinkSession,
  RELAY_POLL_INTERVALS,
  RelayPool,
  type RelayPushDeliveryMeta,
  type RelayWebSocketLike,
  type SignedPacket,
  toZ32,
} from "../src";

// covers: core.relay-client

interface StartedPkarrRelay {
  readonly port: number;
  stats(): {
    gets: number;
    puts: number;
    batchGets: number;
    batchPuts: number;
    cacheHits: number;
    upstreamFetches: number;
    pushEventsSent: number;
    refused: number;
    upstreamErrors: number;
    cached: number;
    subscribers: number;
    subscribedKeys: number;
    trackedIps: number;
  };
  clients(): Promise<number>;
  close(options?: { stopMs?: number }): Promise<void>;
}

interface PkarrRelayModule {
  startRelay(options?: {
    port?: number;
    host?: string;
    upstreams?: string[];
    origins?: string[];
    limits?: Record<string, number>;
    log?: (...args: unknown[]) => void;
  }): Promise<StartedPkarrRelay>;
}

const pkarrRelayModulePath = new URL("../../../infra/services/pkarr-relay/relay.mjs", import.meta.url).href;
const { startRelay } = (await import(/* @vite-ignore */ pkarrRelayModulePath)) as PkarrRelayModule;

interface LegacyRelayHandle {
  readonly url: string;
  readonly stored: Map<string, Uint8Array>;
  readonly getRequests: string[];
  readonly putRequests: string[];
  readonly subscribeHits: string[];
  setSubscribeBehavior(subscribeStatus: number): void;
  setErrorStatus(status: number | null): void;
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function spawnPushRelay(limits?: Record<string, number>): Promise<{ url: string; relay: StartedPkarrRelay }> {
  const relay = await startRelay({
    port: 0,
    host: "127.0.0.1",
    limits: {
      requestsPerMinute: 5_000,
      connectsPerMinutePerIp: 500,
      bytesPerSecondPerIp: 16 * 1024 * 1024,
      burstBytesPerIp: 32 * 1024 * 1024,
      ...limits,
    },
  });
  cleanups.push(() => relay.close({ stopMs: 500 }));
  return { url: `http://127.0.0.1:${relay.port}`, relay };
}

async function spawnLegacyRelay(initialSubscribeStatus = 404): Promise<LegacyRelayHandle> {
  let subscribeStatus = initialSubscribeStatus;
  let errorStatus: number | null = null;
  const stored = new Map<string, Uint8Array>();
  const getRequests: string[] = [];
  const putRequests: string[] = [];
  const subscribeHits: string[] = [];
  const sockets = new Set<Duplex>();

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/subscribe") {
      subscribeHits.push(`HTTP ${url.pathname}${url.search}`);
      res.writeHead(errorStatus ?? subscribeStatus, { "Content-Type": "text/plain" });
      res.end("Not supported");
      return;
    }
    if (errorStatus !== null) {
      req.resume();
      res.writeHead(errorStatus, { "Content-Type": "text/plain" });
      res.end("Service Unavailable");
      return;
    }
    if (url.pathname === "/batch") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const key = url.pathname.slice(1);
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const bytes = new Uint8Array(Buffer.concat(chunks));
        const prev = stored.get(key);
        const nextSeq = bytes.byteLength >= 72 ? new DataView(bytes.buffer, bytes.byteOffset + 64, 8).getBigUint64(0) : 0n;
        const prevSeq = prev && prev.byteLength >= 72 ? new DataView(prev.buffer, prev.byteOffset + 64, 8).getBigUint64(0) : -1n;
        if (!prev || nextSeq >= prevSeq) stored.set(key, bytes);
        putRequests.push(key);
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (req.method === "GET") {
      getRequests.push(key);
      const hit = stored.get(key);
      if (!hit) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(hit.byteLength) });
      res.end(Buffer.from(hit));
      return;
    }
    res.writeHead(405);
    res.end();
  });

  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    subscribeHits.push(`WS ${url.pathname}${url.search}`);
    const reason = subscribeStatus === 426 ? "Upgrade Required" : "Not Found";
    socket.write(`HTTP/1.1 ${subscribeStatus} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    socket.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const handle: LegacyRelayHandle = {
    url: `http://127.0.0.1:${port}`,
    stored,
    getRequests,
    putRequests,
    subscribeHits,
    setSubscribeBehavior(next: number) {
      subscribeStatus = next;
    },
    setErrorStatus(next: number | null) {
      errorStatus = next;
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  cleanups.push(() => handle.close());
  return handle;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000, stepMs = 5): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition did not hold within ${timeoutMs} ms`);
}

describe("RelayPool live push integration with pkarr-relay", () => {
  it("delivers verified peer records over live WebSocket push with zero HTTP GETs and updates monotonic cache", async () => {
    const { url, relay } = await spawnPushRelay();
    const alice = createIdentity();
    const bob = createIdentity();

    const poolA = new RelayPool({ relays: [url], requestsPerMinute: Infinity, log: () => {} });
    const poolB = new RelayPool({ relays: [url], requestsPerMinute: Infinity, log: () => {} });
    cleanups.push(() => poolA.close(), () => poolB.close());

    // A pool reads nothing by itself and calls a `subscribeKey` listener only for a pushed frame; the relay counts
    // every GET. So a delivery with the GET count still at 0 came by push, however long the busy host took to bring it.
    const receivedAtA: Array<{ packet: SignedPacket; meta: RelayPushDeliveryMeta }> = [];
    const receivedAtB: Array<{ packet: SignedPacket; meta: RelayPushDeliveryMeta }> = [];

    poolA.subscribeKey(bob.pubKeyZ32, (packet, meta) => {
      receivedAtA.push({ packet, meta });
    });
    poolB.subscribeKey(alice.pubKeyZ32, (packet, meta) => {
      receivedAtB.push({ packet, meta });
    });

    await waitFor(() => poolA.isPushed(bob.pubKeyZ32) && poolB.isPushed(alice.pubKeyZ32));
    expect(poolA.pushSupport(url)).toBe("ws");
    expect(poolB.pushSupport(url)).toBe("ws");

    for (let i = 1; i <= 3; i++) {
      const bobPayload = createRelayPayload(bob, [{ label: "_msg", value: `ping-${i}` }], poolB.nextTimestamp(bob.pubKeyZ32));
      await poolB.publishPayload(bob.pubKeyZ32, bobPayload);
      await waitFor(() => receivedAtA.length === i, 2_000, 1);
    }

    expect(receivedAtA.map((r) => r.meta.transport)).toEqual(["ws", "ws", "ws"]);
    const latestForward = receivedAtA[receivedAtA.length - 1];
    expect(latestForward.meta.relay).toBe(url);
    expect(latestForward.meta.transport).toBe("ws");
    expect(latestForward.packet.records).toEqual([{ label: "_msg", value: "ping-3", ttl: 300 }]);

    // Cache and monotonic state are updated immediately with zero HTTP GETs.
    const cachedBob = await poolA.resolve(bob.pubKeyZ32);
    expect(cachedBob?.timestampMicros).toBe(latestForward.packet.timestampMicros);
    expect(poolA.nextTimestamp(bob.pubKeyZ32) > latestForward.packet.timestampMicros).toBe(true);
    expect(relay.stats().gets).toBe(0);
    expect(relay.stats().batchGets).toBe(0);

    // Reverse direction and sequential monotonic updates.
    for (let i = 1; i <= 3; i++) {
      const nextPayload = createRelayPayload(alice, [{ label: "_msg", value: `pong-${i}` }], poolA.nextTimestamp(alice.pubKeyZ32));
      await poolA.publishPayload(alice.pubKeyZ32, nextPayload);
      await waitFor(() => receivedAtB.length === i, 2_000, 1);
      expect((await poolB.resolve(alice.pubKeyZ32))?.records[0]?.value).toBe(`pong-${i}`);
    }
    expect(receivedAtB.map((r) => r.meta.transport)).toEqual(["ws", "ws", "ws"]);
    expect(relay.stats().gets).toBe(0);
    expect(relay.stats().batchGets).toBe(0);
  });

  it("wires LinkSession automatically so two peers exchange Pkarr messages and RTC signals by push, before any timed poll", async () => {
    const { url } = await spawnPushRelay();
    const { mine, invite } = createLink();

    const poolA = new RelayPool({ relays: [url], requestsPerMinute: Infinity, log: () => {} });
    const poolB = new RelayPool({ relays: [url], requestsPerMinute: Infinity, log: () => {} });
    cleanups.push(() => poolA.close(), () => poolB.close());

    const messagesAtB: string[] = [];
    const signalsAtA: string[] = [];

    // Every pace far past the test, so after its first read neither link polls on a timer here: what reaches a link
    // came by the push it subscribed (`subscribeKey` -> `lookNow`), whatever the host's load. `onPoll` keeps the
    // waits each link set for its next timed poll, to show none fell within the test.
    const NO_TIMED_POLL_MS = 10 * 60_000;
    const noTimedPoll: typeof RELAY_POLL_INTERVALS = {
      active: NO_TIMED_POLL_MS,
      idle: NO_TIMED_POLL_MS,
      fast: NO_TIMED_POLL_MS,
      background: NO_TIMED_POLL_MS,
      connected: NO_TIMED_POLL_MS,
    };
    const timedPollWaits: number[] = [];
    const onPoll = ({ polling, nextInMs }: { polling: boolean; nextInMs: number }) => {
      if (!polling) timedPollWaits.push(nextInMs);
    };

    const linkA = new LinkSession({
      params: mine,
      transport: poolA,
      pollIntervals: noTimedPoll,
      getServices: () => [{ id: "chat", type: "chat" }],
      events: {
        onPoll,
        onRtcSignal: (sig) => {
          signalsAtA.push(sig);
        },
      },
    });
    const linkB = new LinkSession({
      params: invite,
      transport: poolB,
      pollIntervals: noTimedPoll,
      getServices: () => [{ id: "chat", type: "chat" }],
      events: {
        onPoll,
        onMessages: (msgs) => {
          for (const m of msgs) messagesAtB.push(m.text);
        },
      },
    });
    cleanups.push(() => linkA.stop(false), () => linkB.stop(false));

    linkA.start();
    linkB.start();

    await waitFor(() => poolA.isPushed(mine.peerPubKeyZ32) && poolB.isPushed(invite.peerPubKeyZ32));
    // Wait for initial startup presence publishes to settle.
    await waitFor(() => linkA.lastPublishedAt > 0 && linkB.lastPublishedAt > 0);

    for (let i = 1; i <= 3; i++) {
      const text = `instant over push ${i}`;
      expect(await linkA.sendMessage(text, Date.now() + i)).toBeNull();
      await waitFor(() => messagesAtB.includes(text), 2_000, 1);
    }

    for (let i = 1; i <= 3; i++) {
      const sig = `rtc-answer-fast-${i}`;
      await linkB.setRtcSignal(sig);
      await waitFor(() => signalsAtA.includes(sig), 2_000, 1);
    }
    expect(timedPollWaits.length).toBeGreaterThan(0);
    expect(Math.min(...timedPollWaits)).toBeGreaterThan(NO_TIMED_POLL_MS / 2);
  });

  it("reduces HTTP GET requests by >80% across 30 watched keys while delivering live updates immediately", { timeout: 20_000 }, async () => {
    const KEYS_COUNT = 30;
    const POLL_ROUNDS = 10;
    const identities = Array.from({ length: KEYS_COUNT }, () => createIdentity());

    // Baselines on one relay holding all 30 keys, read without push: every round reads every key again, one GET per key
    // (or one batch GET per round). Two rounds show the second reads as much as the first; the push pool below is
    // compared with that per-round cost over POLL_ROUNDS.
    const BASELINE_ROUNDS = 2;
    const { url: baselineUrl, relay: baselineRelay } = await spawnPushRelay();
    const httpReads = (r: StartedPkarrRelay) => r.stats().gets + r.stats().batchGets;
    const baselineWriter = new RelayPool({ relays: [baselineUrl], push: false, requestsPerMinute: Infinity, log: () => {} });
    const baselineReader = new RelayPool({
      relays: [baselineUrl],
      push: false,
      batch: false,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    const batchReader = new RelayPool({
      relays: [baselineUrl],
      push: false,
      batch: true,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => baselineWriter.close(), () => baselineReader.close(), () => batchReader.close());

    for (const id of identities) {
      await baselineWriter.publish(id, [{ label: "_v", value: "v1" }]);
    }
    // Baseline 1: standard single-GET polling without push.
    const singleReadsPerRound: number[] = [];
    for (let round = 0; round < BASELINE_ROUNDS; round++) {
      const before = httpReads(baselineRelay);
      await Promise.all(identities.map((id) => baselineReader.resolve(id.pubKeyZ32, { background: true })));
      singleReadsPerRound.push(httpReads(baselineRelay) - before);
    }
    expect(singleReadsPerRound).toEqual(Array(BASELINE_ROUNDS).fill(KEYS_COUNT));
    const baselineHttpGets = KEYS_COUNT * POLL_ROUNDS;

    // Baseline 2: batch-GET polling without push (1 batch request a round, 10 across 10 rounds).
    const batchReadsPerRound: number[] = [];
    for (let round = 0; round < BASELINE_ROUNDS; round++) {
      const before = httpReads(baselineRelay);
      await Promise.all(identities.map((id) => batchReader.resolve(id.pubKeyZ32, { background: true })));
      batchReadsPerRound.push(httpReads(baselineRelay) - before);
    }
    expect(batchReadsPerRound).toEqual(Array(BASELINE_ROUNDS).fill(1));
    const batchOnlyHttpReads = POLL_ROUNDS;

    // Live Push pool: watches all 30 keys over 1 multiplexed WebSocket and coalesces polls.
    const { url: pushUrl, relay: pushRelay } = await spawnPushRelay();
    const pushWriter = new RelayPool({ relays: [pushUrl], push: false, requestsPerMinute: Infinity, log: () => {} });
    const pushReader = new RelayPool({
      relays: [pushUrl],
      batch: false,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => pushWriter.close(), () => pushReader.close());

    // Start with half the keys already published and half empty so Round 1 exercises both snapshot hits and initial 404 reads.
    for (let i = 0; i < KEYS_COUNT / 2; i++) {
      await pushWriter.publish(identities[i], [{ label: "_v", value: "v1" }]);
    }

    const pushDelivered = new Map<string, string>();
    for (const id of identities) {
      pushReader.subscribeKey(id.pubKeyZ32, (packet) => {
        pushDelivered.set(id.pubKeyZ32, packet.records[0]?.value ?? "");
      });
    }
    await waitFor(() => identities.every((id) => pushReader.isPushed(id.pubKeyZ32)));
    await waitFor(() => pushDelivered.size === KEYS_COUNT / 2);

    for (let round = 0; round < POLL_ROUNDS; round++) {
      if (round === 4) {
        // Live updates between two polling rounds, one key three times then a 10-key burst: each lands without a
        // read (the listener hears only pushed frames, and the relay's GET count stays where it was).
        const readsBeforeLive = httpReads(pushRelay);
        for (let step = 1; step <= 3; step++) {
          const probeId = identities[15];
          const val = `v2-step-${step}`;
          const probePayload = createRelayPayload(probeId, [{ label: "_v", value: val }], pushWriter.nextTimestamp(probeId.pubKeyZ32));
          await pushWriter.publishPayload(probeId.pubKeyZ32, probePayload);
          await waitFor(() => pushDelivered.get(probeId.pubKeyZ32) === val, 2_000, 1);
        }

        await Promise.all(identities.slice(15, 25).map((id) => pushWriter.publish(id, [{ label: "_v", value: "v2-live" }])));
        await waitFor(() => identities.slice(15, 25).every((id) => pushDelivered.get(id.pubKeyZ32) === "v2-live"), 2_000, 1);
        expect(httpReads(pushRelay)).toBe(readsBeforeLive);
      }
      await Promise.all(identities.map((id) => pushReader.resolve(id.pubKeyZ32, { background: true })));
    }

    const pushHttpGets = httpReads(pushRelay);
    // Only the 15 initially-empty keys required 1 initial GET in Round 1; Rounds 2..10 sent 0 GETs (15 vs 300 = 95% reduction).
    expect(pushHttpGets).toBeLessThanOrEqual(KEYS_COUNT);
    const reductionVsSingleGet = 1 - pushHttpGets / baselineHttpGets;
    expect(reductionVsSingleGet).toBeGreaterThan(0.8);

    // Also verify push + batch together achieves >80% reduction even compared to batch-only polling (1 batch vs 10 batches = 90% reduction).
    const { url: comboUrl, relay: comboRelay } = await spawnPushRelay();
    const comboReader = new RelayPool({
      relays: [comboUrl],
      batch: true,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => comboReader.close());

    for (const id of identities) {
      comboReader.subscribeKey(id.pubKeyZ32, () => {});
    }
    await waitFor(() => identities.every((id) => comboReader.isPushed(id.pubKeyZ32)));
    for (let round = 0; round < POLL_ROUNDS; round++) {
      await Promise.all(identities.map((id) => comboReader.resolve(id.pubKeyZ32, { background: true })));
    }
    const comboHttpReads = comboRelay.stats().gets + comboRelay.stats().batchGets;
    expect(comboHttpReads).toBeLessThanOrEqual(1);
    expect(1 - comboHttpReads / batchOnlyHttpReads).toBeGreaterThan(0.8);
  });

  it("handles a mixed pool (1 push relay + 2 legacy 404/426 relays) with zero breaker strikes, live push, and per-relay poll coalescing", async () => {
    const legacy404 = await spawnLegacyRelay(404);
    const legacy426 = await spawnLegacyRelay(426);
    const { url: pushUrl, relay: pushRelay } = await spawnPushRelay();

    let breakerTrips = 0;
    const pool = new RelayPool({
      relays: [legacy404.url, pushUrl, legacy426.url],
      batch: false,
      pushPollIntervalMs: 60_000,
      freshReadMs: 25,
      requestsPerMinute: Infinity,
      breaker: { onTrip: () => { breakerTrips++; } },
      log: () => {},
    });
    const writer = new RelayPool({
      relays: [legacy404.url, pushUrl, legacy426.url],
      push: false,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => pool.close(), () => writer.close());

    const target = createIdentity();
    const pushedValues: string[] = [];
    const pushedBy: string[] = [];
    pool.subscribeKey(target.pubKeyZ32, (packet, meta) => {
      pushedBy.push(`${meta.transport} ${meta.relay}`);
      pushedValues.push(packet.records[0]?.value ?? "");
    });

    await waitFor(() =>
      pool.isPushed(target.pubKeyZ32) &&
      pool.pushSupport(legacy404.url) === "unsupported" &&
      pool.pushSupport(legacy426.url) === "unsupported",
    );
    expect(pool.pushSupport(pushUrl)).toBe("ws");
    expect(pool.isPushedOn(pushUrl, target.pubKeyZ32)).toBe(true);
    expect(pool.isPushedOn(legacy404.url, target.pubKeyZ32)).toBe(false);
    expect(pool.isPushedOn(legacy426.url, target.pubKeyZ32)).toBe(false);

    // Zero circuit breaker strikes on any relay.
    expect(breakerTrips).toBe(0);
    expect(pool.discovery().relays.map((r) => r.state)).toEqual(["ok", "ok", "ok"]);

    // Negative capability cache holds for 1h: subscribing 10 more keys never hits legacy /subscribe again.
    const hits404AfterFirst = legacy404.subscribeHits.length;
    const hits426AfterFirst = legacy426.subscribeHits.length;
    for (let i = 0; i < 10; i++) {
      pool.subscribeKey(createIdentity().pubKeyZ32, () => {});
    }
    await new Promise((r) => setTimeout(r, 40));
    expect(legacy404.subscribeHits.length).toBe(hits404AfterFirst);
    expect(legacy426.subscribeHits.length).toBe(hits426AfterFirst);

    // Live push updates through the mixed pool come over the push relay's WebSocket, with no GET to it.
    for (const label of ["mixed-a", "mixed-b", "mixed-v1"]) {
      const mixedPayload = createRelayPayload(target, [{ label: "_v", value: label }], writer.nextTimestamp(target.pubKeyZ32));
      await writer.publishPayload(target.pubKeyZ32, mixedPayload);
      await waitFor(() => pushedValues.includes(label), 2_000, 1);
    }
    expect(pushedBy).toEqual(Array(3).fill(`ws ${pushUrl}`));
    expect(pushRelay.stats().gets).toBe(0);
    expect((await pool.resolve(target.pubKeyZ32))?.records[0]?.value).toBe("mixed-v1");

    // Simulate an external peer publishing a newer record ONLY to legacy426 (next after pushUrl in readOrder).
    const newerTs = pool.nextTimestamp(target.pubKeyZ32) + 1_000n;
    const legacyOnlyPayload = createRelayPayload(target, [{ label: "_v", value: "legacy-only-v2" }], newerTs);
    legacy426.stored.set(target.pubKeyZ32, legacyOnlyPayload);

    // Within freshReadMs (25 ms), resolve serves cached "mixed-v1" without hitting HTTP.
    expect((await pool.resolve(target.pubKeyZ32))?.records[0]?.value).toBe("mixed-v1");
    expect(pushRelay.stats().gets).toBe(0);

    // Once freshReadMs (25 ms) elapses (without waiting 60s pushPollIntervalMs!), resolve skips pushUrl (0 GETs)
    // and reads non-push legacy426 at normal pace.
    await new Promise((r) => setTimeout(r, 35));
    const refreshed = await pool.resolve(target.pubKeyZ32, { background: true });
    expect(refreshed?.records[0]?.value).toBe("legacy-only-v2");
    expect(pushRelay.stats().gets).toBe(0);

    // Next normal poll cycle rotates past pushUrl (still 0 GETs) to legacy404 and picks up v3 written only there.
    const newestTs = pool.nextTimestamp(target.pubKeyZ32) + 1_000n;
    legacy404.stored.set(target.pubKeyZ32, createRelayPayload(target, [{ label: "_v", value: "legacy-only-v3" }], newestTs));
    await new Promise((r) => setTimeout(r, 35));
    expect((await pool.resolve(target.pubKeyZ32, { background: true }))?.records[0]?.value).toBe("legacy-only-v3");
    expect(pushRelay.stats().gets).toBe(0);
  });

  it("falls back immediately to HTTP polling when the push WebSocket drops mid-session and resumes live push on reconnect", async () => {
    const legacy = await spawnLegacyRelay(404);
    const { url: pushUrl, relay: pushRelay } = await spawnPushRelay();

    const activeSockets = new Set<WebSocket>();
    let blockWs = false;
    const pool = new RelayPool({
      relays: [pushUrl, legacy.url],
      freshReadMs: 0,
      pushPollIntervalMs: 60_000,
      pushReconnectBaseMs: 60,
      pushReconnectMaxMs: 120,
      requestsPerMinute: Infinity,
      createWebSocket: (wsUrl) => {
        if (blockWs) {
          throw new Error("Simulated mid-session WebSocket outage");
        }
        const ws = new WebSocket(wsUrl);
        activeSockets.add(ws);
        ws.addEventListener("close", () => activeSockets.delete(ws));
        return ws as unknown as RelayWebSocketLike;
      },
      log: () => {},
    });
    const writer = new RelayPool({
      relays: [pushUrl, legacy.url],
      push: false,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => pool.close(), () => writer.close());

    const peer = createIdentity();
    const pushed: string[] = [];
    const pushedOver: string[] = [];
    pool.subscribeKey(peer.pubKeyZ32, (packet, meta) => {
      pushedOver.push(meta.transport);
      pushed.push(packet.records[0]?.value ?? "");
    });

    await waitFor(() => pool.isPushed(peer.pubKeyZ32));

    // Phase 1: live push works before drop (also warms writer HTTP keep-alive sockets).
    await writer.publish(peer, [{ label: "_v", value: "before-drop" }]);
    await waitFor(() => pushed.includes("before-drop"));
    const getsBeforeDrop = pushRelay.stats().gets + legacy.getRequests.length;

    // Phase 2: sever active WebSocket mid-session and block immediate WS creation (SSE also blocked by temporarily closing or holding).
    // Close active WS while blocking new WS; blockWs throws, and since capability is already cached as "ws", connectWs schedules reconnect!
    blockWs = true;
    for (const ws of [...activeSockets]) ws.close(1000, "Simulated network drop");
    await waitFor(() => !pool.isPushed(peer.pubKeyZ32));

    // Publish while push WS is disconnected: resolve immediately falls back to HTTP GET without waiting 60s!
    await writer.publish(peer, [{ label: "_v", value: "during-drop" }]);
    const resolvedDuringDrop = await pool.resolve(peer.pubKeyZ32);
    expect(resolvedDuringDrop?.records[0]?.value).toBe("during-drop");
    expect(pushRelay.stats().gets + legacy.getRequests.length).toBeGreaterThan(getsBeforeDrop);

    // Phase 3: restore WebSocket connectivity; subscriber reconnects automatically and resumes live push: the updates
    // come over the new WebSocket while no relay is read.
    blockWs = false;
    await waitFor(() => pool.isPushed(peer.pubKeyZ32));

    const getsAfterReconnect = pushRelay.stats().gets + legacy.getRequests.length;
    const pushesBeforeResume = pushedOver.length;
    for (const label of ["after-1", "after-2", "after-reconnect"]) {
      const resumePayload = createRelayPayload(peer, [{ label: "_v", value: label }], writer.nextTimestamp(peer.pubKeyZ32));
      await writer.publishPayload(peer.pubKeyZ32, resumePayload);
      await waitFor(() => pushed.includes(label), 2_000, 1);
    }
    expect(pushedOver.slice(pushesBeforeResume)).toEqual(["ws", "ws", "ws"]);
    expect(pushRelay.stats().gets + legacy.getRequests.length).toBe(getsAfterReconnect);
    expect((await pool.resolve(peer.pubKeyZ32))?.records[0]?.value).toBe("after-reconnect");
  });

  it("supports SSE fallback (createWebSocket: null), dynamic setRelays(), networkChanged(), forget(), and close()", async () => {
    const { url: relay1Url, relay: relay1 } = await spawnPushRelay();
    const { url: relay2Url, relay: relay2 } = await spawnPushRelay();
    const upgradableLegacy = await spawnLegacyRelay(404);

    // 1. SSE-only mode (`createWebSocket: null`) against real pkarr-relay.
    const ssePool = new RelayPool({
      relays: [relay1Url],
      createWebSocket: null,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    const writer1 = new RelayPool({ relays: [relay1Url], push: false, requestsPerMinute: Infinity, log: () => {} });
    const writer2 = new RelayPool({ relays: [relay2Url], push: false, requestsPerMinute: Infinity, log: () => {} });
    cleanups.push(() => ssePool.close(), () => writer1.close(), () => writer2.close());

    const target = createIdentity();
    const sseUpdates: string[] = [];
    const sseTransports: string[] = [];
    const unsubTarget = ssePool.subscribeKey(target.pubKeyZ32, (packet, meta) => {
      sseTransports.push(meta.transport);
      sseUpdates.push(packet.records[0]?.value ?? "");
    });

    await waitFor(() => ssePool.isPushed(target.pubKeyZ32));
    expect(ssePool.pushSupport(relay1Url)).toBe("sse");

    // Live updates come over the SSE stream, with no GET to the relay.
    for (const label of ["sse-a", "sse-b", "sse-live-1"]) {
      const ssePayload = createRelayPayload(target, [{ label: "_v", value: label }], writer1.nextTimestamp(target.pubKeyZ32));
      await writer1.publishPayload(target.pubKeyZ32, ssePayload);
      await waitFor(() => sseUpdates.includes(label), 2_000, 1);
    }
    expect(sseTransports).toEqual(["sse", "sse", "sse"]);
    expect(relay1.stats().gets + relay1.stats().batchGets).toBe(0);

    // 2. Dynamic setRelays(): switch ssePool from relay1 to relay2; relay1 stream closes and relay2 stream opens.
    ssePool.setRelays([relay2Url]);
    await waitFor(() => relay1.stats().subscribers === 0 && ssePool.pushSupport(relay2Url) === "sse" && ssePool.isPushed(target.pubKeyZ32));

    await writer2.publish(target, [{ label: "_v", value: "sse-live-2" }]);
    await waitFor(() => sseUpdates.includes("sse-live-2"));

    // 3. networkChanged() clears cached "unsupported" state and re-probes immediately.
    ssePool.setRelays([upgradableLegacy.url]);
    await waitFor(() => ssePool.pushSupport(upgradableLegacy.url) === "unsupported");
    const hitsBeforeNetworkChange = upgradableLegacy.subscribeHits.length;
    ssePool.networkChanged();
    expect(ssePool.pushSupport(upgradableLegacy.url)).toBe("unknown");
    await waitFor(() => upgradableLegacy.subscribeHits.length > hitsBeforeNetworkChange);

    // 4. Unsubscribe + forget() + close() release all resources cleanly.
    ssePool.setRelays([relay2Url]);
    await waitFor(() => relay2.stats().subscribers === 1);
    unsubTarget();
    ssePool.forget([target.pubKeyZ32]);
    ssePool.close();
    await waitFor(() => relay2.stats().subscribers === 0);
    expect(ssePool.isPushed(target.pubKeyZ32)).toBe(false);
  });

  it("retains the 60s push poll-coalescing window past 64 watched keys (80 keys send 0 HTTP GETs across spaced rounds)", async () => {
    const KEYS_COUNT = 80;
    const { url, relay } = await spawnPushRelay();
    const identities = Array.from({ length: KEYS_COUNT }, () => createIdentity());

    const writer = new RelayPool({ relays: [url], push: false, requestsPerMinute: Infinity, log: () => {} });
    const reader = new RelayPool({
      relays: [url],
      batch: false,
      freshReadMs: 500,
      pushPollIntervalMs: 60_000,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => writer.close(), () => reader.close());

    await Promise.all(identities.map((id, idx) => writer.publish(id, [{ label: "_v", value: `init-${idx}` }])));

    let snapshotsSeen = 0;
    for (const id of identities) {
      reader.subscribeKey(id.pubKeyZ32, () => {
        snapshotsSeen++;
      });
    }
    await waitFor(() => identities.every((id) => reader.isPushed(id.pubKeyZ32)) && snapshotsSeen === KEYS_COUNT);

    // First round consumes initial pushed snapshots across all 80 keys (> 64 cap in answeredRead).
    const firstRound = await Promise.all(identities.map((id) => reader.resolve(id.pubKeyZ32, { background: true })));
    expect(firstRound.every((pkt, idx) => pkt?.records[0]?.value === `init-${idx}`)).toBe(true);

    // Three subsequent rounds spaced > freshReadMs (600 ms > 500 ms), each preceded by a live push
    // that triggers answeredRead() while readAt.size > 64, must send 0 HTTP GETs.
    for (let round = 0; round < 3; round++) {
      await new Promise((r) => setTimeout(r, 600));
      const before = snapshotsSeen;
      await writer.publish(identities[0]!, [{ label: "_v", value: `tick-${round}` }]);
      await waitFor(() => snapshotsSeen > before);
      const results = await Promise.all(identities.map((id) => reader.resolve(id.pubKeyZ32, { background: true })));
      expect(results[0]?.records[0]?.value).toBe(`tick-${round}`);
      expect(results.every((pkt) => pkt !== null)).toBe(true);
    }

    expect(relay.stats().gets).toBe(0);
    expect(relay.stats().batchGets).toBe(0);
  });

  // The relay's default 120 subscribes a minute per connection (`wsOpsPerMinute`) is left as it is. Before: a subscribe
  // for nearly every key; the relay refused those past 120 and 77 of 200 keys waited ~70 s for push.
  for (const [count, gapMs, what] of [[200, 0, "one a tick (a daemon starting its chats)"], [130, 10, "10 ms apart"]] as const) {
    it(`${count} keys watched ${what} are all pushed within seconds, none refused for the relay's subscribe rate`, async () => {
      const { url, relay } = await spawnPushRelay();
      const reader = new RelayPool({ relays: [url], requestsPerMinute: Infinity, log: () => {} });
      cleanups.push(() => reader.close());
      const keys = Array.from({ length: count }, () => createIdentity().pubKeyZ32);
      for (const key of keys) {
        reader.subscribeKey(key, () => {}, { automatic: true });
        await new Promise((r) => (gapMs ? setTimeout(r, gapMs) : setImmediate(r)));
      }
      await waitFor(() => keys.every((key) => reader.isPushed(key)), 5_000, 20);
      expect(relay.stats().refused).toBe(0);
    }, 15_000);
  }

  // Every return to the app reset the relays as a network change does: the pushed streams opened again and the relay
  // sent a snapshot of every chat's key each time (200 chats: 200 snapshots, ~150 KB of the address's byte budget).
  it("a return to the app keeps the pushed stream: the relay sends no snapshot of its keys again, and pushes still come", async () => {
    const { url, relay } = await spawnPushRelay();
    const writer = new RelayPool({ relays: [url], push: false, requestsPerMinute: Infinity, log: () => {} });
    const reader = new RelayPool({ relays: [url], requestsPerMinute: Infinity, log: () => {} });
    cleanups.push(() => writer.close(), () => reader.close());
    const identities = Array.from({ length: 20 }, () => createIdentity());
    await Promise.all(identities.map((id, idx) => writer.publish(id, [{ label: "_v", value: `v-${idx}` }])));
    const got: string[] = [];
    for (const id of identities) reader.subscribeKey(id.pubKeyZ32, (packet) => { got.push(String(packet.records[0]?.value)); }, { automatic: true });
    await waitFor(() => identities.every((id) => reader.isPushed(id.pubKeyZ32)) && relay.stats().pushEventsSent === identities.length);

    for (let i = 0; i < 3; i++) reader.networkChanged({ returned: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(relay.stats().pushEventsSent).toBe(identities.length);
    expect(identities.every((id) => reader.isPushed(id.pubKeyZ32))).toBe(true);

    await writer.publish(identities[0]!, [{ label: "_v", value: "after-return" }]);
    await waitFor(() => got.includes("after-return"));
  });

  it("keeps freshReadMs for signal, awaited, and resume reads even on all-push pools", async () => {
    const { url: pushUrl, relay: pushRelay } = await spawnPushRelay();

    const pool = new RelayPool({
      relays: [pushUrl],
      batch: false,
      freshReadMs: 25,
      pushPollIntervalMs: 60_000,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    const writer = new RelayPool({
      relays: [pushUrl],
      push: false,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => pool.close(), () => writer.close());

    const cases = [
      { id: createIdentity(), flag: { signal: true } as const, name: "signal" },
      { id: createIdentity(), flag: { awaited: true } as const, name: "awaited" },
      { id: createIdentity(), flag: { resume: true } as const, name: "resume" },
    ];

    let initialPushes = 0;
    for (const c of cases) {
      await writer.publish(c.id, [{ label: "_v", value: `${c.name}-v1` }]);
      pool.subscribeKey(c.id.pubKeyZ32, () => {
        initialPushes++;
      });
    }
    await waitFor(() => cases.every((c) => pool.isPushedOn(pushUrl, c.id.pubKeyZ32)) && initialPushes === cases.length);

    for (const c of cases) {
      expect((await pool.resolve(c.id.pubKeyZ32))?.records[0]?.value).toBe(`${c.name}-v1`);
    }
    await new Promise((r) => setTimeout(r, 40));

    // Background polls stay coalesced on the 60s push window (0 HTTP GETs).
    for (const c of cases) {
      expect((await pool.resolve(c.id.pubKeyZ32, { background: true }))?.records[0]?.value).toBe(`${c.name}-v1`);
    }
    expect(pushRelay.stats().gets).toBe(0);

    // Urgent signal / awaited / resume reads bypass the 60s push window after freshReadMs and verify over HTTP.
    for (const c of cases) {
      expect((await pool.resolve(c.id.pubKeyZ32, c.flag))?.records[0]?.value).toBe(`${c.name}-v1`);
    }
    expect(pushRelay.stats().gets).toBe(cases.length);
  });

  it("delivers updates at normal poll pace when a peer writes only to a legacy relay in a mixed pool while sending 0 HTTP GETs to pushRelay", async () => {
    const legacy = await spawnLegacyRelay(404);
    const { url: pushUrl, relay: pushRelay } = await spawnPushRelay();

    // Peer A has [pushUrl, legacy.url]; Peer B has ONLY [legacy.url] (asymmetric relay lists).
    const poolA = new RelayPool({
      relays: [pushUrl, legacy.url],
      batch: false,
      freshReadMs: 20,
      pushPollIntervalMs: 60_000,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    const poolB = new RelayPool({
      relays: [legacy.url],
      push: false,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => poolA.close(), () => poolB.close());

    const bob = createIdentity();
    poolA.subscribeKey(bob.pubKeyZ32, () => {});
    await waitFor(() => poolA.isPushedOn(pushUrl, bob.pubKeyZ32) && poolA.pushSupport(legacy.url) === "unsupported");

    // Seed initial state on pushUrl so pushUrl is marked push-fresh for 60s.
    const seedWriter = new RelayPool({ relays: [pushUrl], push: false, requestsPerMinute: Infinity, log: () => {} });
    cleanups.push(() => seedWriter.close());
    let seedSeen = false;
    poolA.subscribeKey(bob.pubKeyZ32, () => { seedSeen = true; });
    await seedWriter.publish(bob, [{ label: "_v", value: "seed-0" }]);
    await waitFor(() => seedSeen);
    expect((await poolA.resolve(bob.pubKeyZ32, { background: true }))?.records[0]?.value).toBe("seed-0");
    expect(pushRelay.stats().gets).toBe(0);

    // Peer B now publishes 3 sequential updates ONLY to legacy.url (pushUrl never receives them).
    for (const step of ["legacy-1", "legacy-2", "legacy-3"]) {
      const ts = poolA.nextTimestamp(bob.pubKeyZ32) + 1_000n;
      await poolB.publishPayload(bob.pubKeyZ32, createRelayPayload(bob, [{ label: "_v", value: step }], ts));
      await new Promise((r) => setTimeout(r, 30));
      const pkt = await poolA.resolve(bob.pubKeyZ32, { background: true });
      expect(pkt?.records[0]?.value).toBe(step);
      expect(pushRelay.stats().gets).toBe(0);
    }
    expect(legacy.getRequests.length).toBe(3);

    // If legacy.url goes offline while pushUrl remains live-pushed, resolve() still succeeds cleanly without throwing.
    await legacy.close();
    await new Promise((r) => setTimeout(r, 30));
    const afterLegacyDown = await poolA.resolve(bob.pubKeyZ32, { background: true }, false);
    expect(afterLegacyDown?.records[0]?.value).toBe("legacy-3");
    expect(pushRelay.stats().gets).toBe(0);
  });

  it("delivers missed updates and refreshes resolve() when an SSE-watched key is unwatched and watched again while another key keeps the stream open", async () => {
    const { url } = await spawnPushRelay();
    const writer = new RelayPool({ relays: [url], push: false, requestsPerMinute: Infinity, log: () => {} });
    const ssePool = new RelayPool({
      relays: [url],
      createWebSocket: null,
      pushSseReopenGapMs: 0,
      freshReadMs: 500,
      pushPollIntervalMs: 60_000,
      requestsPerMinute: Infinity,
      log: () => {},
    });
    cleanups.push(() => writer.close(), () => ssePool.close());

    const k1 = createIdentity();
    const k2 = createIdentity();
    await writer.publish(k1, [{ label: "_v", value: "s1" }]);
    await writer.publish(k2, [{ label: "_v", value: "anchor" }]);

    const seen1: string[] = [];
    const seenAnchor: string[] = [];
    const unsub1 = ssePool.subscribeKey(k1.pubKeyZ32, (pkt) => {
      seen1.push(pkt.records[0]?.value ?? "");
    });
    ssePool.subscribeKey(k2.pubKeyZ32, (pkt) => {
      seenAnchor.push(pkt.records[0]?.value ?? "");
    });

    await waitFor(() => seen1.includes("s1") && seenAnchor.includes("anchor") && ssePool.isPushedOn(url, k1.pubKeyZ32));
    expect((await ssePool.resolve(k1.pubKeyZ32))?.records[0]?.value).toBe("s1");

    // Unwatch k1 while k2 keeps the SSE stream open; publish s2 while k1 is unwatched.
    unsub1();
    expect(ssePool.isPushedOn(url, k1.pubKeyZ32)).toBe(false);

    const ts2 = writer.nextTimestamp(k1.pubKeyZ32) + 1_000n;
    await writer.publishPayload(k1.pubKeyZ32, createRelayPayload(k1, [{ label: "_v", value: "s2" }], ts2));
    await new Promise((r) => setTimeout(r, 40));

    // Re-watch k1: SSE reconnects with initial=true, delivers s2 to the new callback without duplicating k2,
    // and resolve() returns s2 immediately instead of serving stale s1 for 60s.
    const seen2: string[] = [];
    const unsub2 = ssePool.subscribeKey(k1.pubKeyZ32, (pkt) => {
      seen2.push(pkt.records[0]?.value ?? "");
    });
    await waitFor(() => seen2.includes("s2") && ssePool.isPushedOn(url, k1.pubKeyZ32));
    expect((await ssePool.resolve(k1.pubKeyZ32))?.records[0]?.value).toBe("s2");
    expect(seenAnchor).toEqual(["anchor"]);

    // Also verify immediate resolve() right after unwatch (before re-watch) never serves a stale push-coalesced copy.
    unsub2();
    const ts3 = writer.nextTimestamp(k1.pubKeyZ32) + 1_000n;
    await writer.publishPayload(k1.pubKeyZ32, createRelayPayload(k1, [{ label: "_v", value: "s3" }], ts3));
    expect((await ssePool.resolve(k1.pubKeyZ32))?.records[0]?.value).toBe("s3");
  });

  it("learns a relay's lower maxBatchKeys cap on 400 without tripping its breaker or failing concurrent/subsequent reads", async () => {
    const { url, relay } = await spawnPushRelay({ maxBatchKeys: 2 });
    const writer = new RelayPool({ relays: [url], push: false, requestsPerMinute: Infinity, log: () => {} });
    let breakerTrips = 0;
    const reader = new RelayPool({
      relays: [url],
      push: false,
      batch: true,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      breaker: { onTrip: () => { breakerTrips++; } },
      log: () => {},
    });
    cleanups.push(() => writer.close(), () => reader.close());

    const keys = Array.from({ length: 10 }, () => createIdentity());
    await Promise.all(keys.map((id, idx) => writer.publish(id, [{ label: "_v", value: `val-${idx}` }])));

    // 1. 2-key batch succeeds and marks batch support "supported".
    const first = await Promise.all([reader.resolve(keys[0]!.pubKeyZ32), reader.resolve(keys[1]!.pubKeyZ32)]);
    expect(first.map((p) => p?.records[0]?.value)).toEqual(["val-0", "val-1"]);
    expect(reader.batchSupport(url)).toBe("supported");

    // 2. 3-key batch exceeds relay's maxBatchKeys=2 (HTTP 400): learns cap=2, falls back cleanly to single GETs,
    // settles all 3 reads without error, and leaves zero breaker strikes or GET cooldown.
    const second = await Promise.all([
      reader.resolve(keys[2]!.pubKeyZ32),
      reader.resolve(keys[3]!.pubKeyZ32),
      reader.resolve(keys[4]!.pubKeyZ32),
    ]);
    expect(second.map((p) => p?.records[0]?.value)).toEqual(["val-2", "val-3", "val-4"]);
    expect(breakerTrips).toBe(0);
    expect(reader.discovery().relays[0]?.state).toBe("ok");

    // 3. Subsequent lone single-key read succeeds immediately.
    const loneAfter = await reader.resolve(keys[5]!.pubKeyZ32);
    expect(loneAfter?.records[0]?.value).toBe("val-5");

    // 4. Subsequent 4-key burst automatically splits into two 2-key POST /batch calls with zero 400s or single GETs.
    const batchGetsBefore = relay.stats().batchGets;
    const getsBefore = relay.stats().gets;
    const fourth = await Promise.all([
      reader.resolve(keys[6]!.pubKeyZ32),
      reader.resolve(keys[7]!.pubKeyZ32),
      reader.resolve(keys[8]!.pubKeyZ32),
      reader.resolve(keys[9]!.pubKeyZ32),
    ]);
    expect(fourth.map((p) => p?.records[0]?.value)).toEqual(["val-6", "val-7", "val-8", "val-9"]);
    expect(relay.stats().batchGets - batchGetsBefore).toBe(2);
    expect(relay.stats().gets - getsBefore).toBe(0);
    expect(breakerTrips).toBe(0);
  });

  it("keeps live connected SSE and WebSocket push streams delivering when HTTP 5xx errors trip the circuit breaker", async () => {
    for (const mode of ["sse", "ws"] as const) {
      const { url } = await spawnPushRelay();
      const writer = new RelayPool({ relays: [url], push: false, requestsPerMinute: Infinity, log: () => {} });

      let failHttp502 = false;
      const trips: string[] = [];
      let recoveries = 0;
      const pool = new RelayPool({
        relays: [url],
        push: true,
        createWebSocket: mode === "sse" ? null : undefined,
        freshReadMs: 0,
        requestsPerMinute: Infinity,
        breaker: {
          onTrip: (_relay, reason) => { trips.push(reason); },
          onRecover: () => { recoveries++; },
        },
        fetch: (async (input, init) => {
          const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (failHttp502 && !reqUrl.includes("/subscribe")) {
            return new Response(JSON.stringify({ error: "Upstream relay unavailable" }), {
              status: 502,
              headers: { "content-type": "application/json" },
            });
          }
          return fetch(input, init);
        }) as typeof fetch,
        log: () => {},
      });
      cleanups.push(() => pool.close(), () => writer.close());

      const target = createIdentity();
      const received: string[] = [];
      await writer.publish(target, [{ label: "_v", value: `${mode}-m1` }]);
      pool.subscribeKey(target.pubKeyZ32, (pkt) => {
        received.push(pkt.records[0]?.value ?? "");
      });
      await waitFor(() => pool.isPushedOn(url, target.pubKeyZ32) && received.includes(`${mode}-m1`));

      // Make cold HTTP GET/PUT return 502 three times to trip RelayBreaker while push stream is already connected.
      failHttp502 = true;
      for (let i = 0; i < 3; i++) {
        await pool.publish(createIdentity(), [{ label: "_v", value: `trip-${i}` }]).catch(() => {});
      }
      expect(trips).toEqual(["HTTP 502"]);
      expect(pool.discovery().relays[0]?.state).toBe("failing");
      expect(pool.isPushedOn(url, target.pubKeyZ32)).toBe(true);

      // Watching another key while tripped must not tear down the live push stream either.
      pool.subscribeKey(createIdentity().pubKeyZ32, () => {});
      await new Promise((r) => setTimeout(r, 25));
      expect(pool.isPushedOn(url, target.pubKeyZ32)).toBe(true);

      // Publish m2 via writer: the already-connected push stream delivers m2 in <500 ms despite the HTTP breaker hold,
      // and the pushed packet does NOT falsely close the failing HTTP circuit breaker.
      const ts2 = writer.nextTimestamp(target.pubKeyZ32) + 1_000n;
      const t0 = performance.now();
      await writer.publishPayload(target.pubKeyZ32, createRelayPayload(target, [{ label: "_v", value: `${mode}-m2` }], ts2));
      await waitFor(() => received.includes(`${mode}-m2`), 500, 5);
      expect(performance.now() - t0).toBeLessThan(500);
      expect(pool.discovery().relays[0]?.state).toBe("failing");
      expect(recoveries).toBe(0);
    }
  });

  it("suspends /subscribe reconnect probes while disconnected and tripped, then resumes on both onRecover and hold expiry", async () => {
    // 1. Recovery via onRecover (half-open HTTP probe succeeds long before the 60s hold timer expires).
    const { url: pushUrl1 } = await spawnPushRelay();
    const writer1 = new RelayPool({ relays: [pushUrl1], push: false, requestsPerMinute: Infinity, log: () => {} });
    let failAll1 = true;
    let subscribeAttempts1 = 0;
    const pool1 = new RelayPool({
      relays: [pushUrl1],
      push: true,
      createWebSocket: null,
      pushReconnectBaseMs: 30,
      pushReconnectMaxMs: 60,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      breaker: { baseMs: 60_000, allDownProbeMs: 60 },
      fetch: (async (input, init) => {
        const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (reqUrl.includes("/subscribe")) subscribeAttempts1++;
        if (failAll1) return new Response("Service Unavailable", { status: 503 });
        return fetch(input, init);
      }) as typeof fetch,
      log: () => {},
    });
    cleanups.push(() => pool1.close(), () => writer1.close());

    const target1 = createIdentity();
    const received1: string[] = [];
    await writer1.publish(target1, [{ label: "_v", value: "recover-1" }]);
    pool1.subscribeKey(target1.pubKeyZ32, (pkt) => {
      received1.push(pkt.records[0]?.value ?? "");
    });

    for (let i = 0; i < 3; i++) {
      await pool1.publish(createIdentity(), [{ label: "_v", value: `trip-${i}` }]).catch(() => {});
    }
    expect(pool1.discovery().relays[0]?.state).toBe("failing");

    // Zero /subscribe probes fire during the 60s breaker hold.
    const hitsDuringHold1 = subscribeAttempts1;
    pool1.subscribeKey(createIdentity().pubKeyZ32, () => {});
    await new Promise((r) => setTimeout(r, 120));
    expect(subscribeAttempts1).toBe(hitsDuringHold1);

    // Relay recovers: one successful all-down probe triggers onRecover -> resumeRelay immediately (without waiting 60s).
    failAll1 = false;
    await pool1.publish(createIdentity(), [{ label: "_v", value: "probe-ok" }]);
    expect(pool1.discovery().relays[0]?.state).toBe("ok");
    await waitFor(() => pool1.isPushedOn(pushUrl1, target1.pubKeyZ32) && received1.includes("recover-1"), 1_000, 5);
    expect(subscribeAttempts1).toBeGreaterThan(hitsDuringHold1);

    // 2. Recovery via deferWhileBlocked hold-expiry timer (no HTTP calls made after hold expires).
    const { url: pushUrl2 } = await spawnPushRelay();
    const { url: healthyUrl } = await spawnPushRelay();
    const writer2 = new RelayPool({ relays: [pushUrl2], push: false, requestsPerMinute: Infinity, log: () => {} });
    let failPushRelay2 = true;
    let subscribeAttempts2 = 0;
    const pool2 = new RelayPool({
      relays: [pushUrl2, healthyUrl],
      push: true,
      createWebSocket: null,
      pushReconnectBaseMs: 30,
      pushReconnectMaxMs: 60,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      breaker: { baseMs: 180 },
      fetch: (async (input, init) => {
        const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (reqUrl.startsWith(pushUrl2)) {
          if (reqUrl.includes("/subscribe")) subscribeAttempts2++;
          if (failPushRelay2) return new Response("Service Unavailable", { status: 503 });
        }
        return fetch(input, init);
      }) as typeof fetch,
      log: () => {},
    });
    cleanups.push(() => pool2.close(), () => writer2.close());

    const target2 = createIdentity();
    const received2: string[] = [];
    await writer2.publish(target2, [{ label: "_v", value: "timer-reopen" }]);
    pool2.subscribeKey(target2.pubKeyZ32, (pkt) => {
      received2.push(pkt.records[0]?.value ?? "");
    });

    for (let i = 0; i < 3; i++) {
      await pool2.publish(createIdentity(), [{ label: "_v", value: `trip2-${i}` }]).catch(() => {});
    }
    expect(pool2.discovery().relays.find((r) => r.relay === pushUrl2)?.state).toBe("failing");

    const hitsAtTrip2 = subscribeAttempts2;
    await new Promise((r) => setTimeout(r, 90));
    expect(subscribeAttempts2).toBe(hitsAtTrip2);

    // Clear relay outage before the 180ms hold ends; when the hold timer expires on its own, push reconnects and delivers.
    failPushRelay2 = false;
    await waitFor(() => pool2.isPushedOn(pushUrl2, target2.pubKeyZ32) && received2.includes("timer-reopen"), 1_500, 10);
    expect(subscribeAttempts2).toBeGreaterThan(hitsAtTrip2);
  });

  it("never resets HTTP failure streaks or reopens a tripped HTTP breaker when live push frames arrive in between", async () => {
    const { url: relayA } = await spawnPushRelay();
    const { url: relayB } = await spawnPushRelay();
    const writerA = new RelayPool({ relays: [relayA], push: false, requestsPerMinute: Infinity, log: () => {} });
    const writerB = new RelayPool({ relays: [relayB], push: false, requestsPerMinute: Infinity, log: () => {} });

    let failHttpOnA = false;
    let coldGetsToA = 0;
    const tripsOnA: string[] = [];
    let recoveriesOnA = 0;
    const pool = new RelayPool({
      relays: [relayA, relayB],
      push: true,
      batch: false,
      freshReadMs: 0,
      requestsPerMinute: Infinity,
      breaker: {
        onTrip: (relay, reason) => { if (relay === relayA) tripsOnA.push(reason); },
        onRecover: (relay) => { if (relay === relayA) recoveriesOnA++; },
      },
      fetch: (async (input, init) => {
        const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (failHttpOnA && reqUrl.startsWith(relayA) && !reqUrl.includes("/subscribe")) {
          coldGetsToA++;
          throw new TypeError("Failed to fetch");
        }
        return fetch(input, init);
      }) as typeof fetch,
      log: () => {},
    });
    cleanups.push(() => pool.close(), () => writerA.close(), () => writerB.close());

    const pushedPeer = createIdentity();
    const pushedValues: string[] = [];
    await writerA.publish(pushedPeer, [{ label: "_v", value: "p0" }]);
    pool.subscribeKey(pushedPeer.pubKeyZ32, (pkt) => {
      pushedValues.push(pkt.records[0]?.value ?? "");
    });
    await waitFor(() => pool.isPushedOn(relayA, pushedPeer.pubKeyZ32) && pushedValues.includes("p0"));

    const coldPeers = Array.from({ length: 6 }, () => createIdentity());
    await Promise.all(coldPeers.map((id, idx) => writerB.publish(id, [{ label: "_v", value: `cold-${idx}` }])));

    // Force cold reads to try relayA first by marking relayB as lastReadFrom, and interleave a live push on relayA
    // after each HTTP failure on relayA: relayA must STILL trip after 3 HTTP failures!
    const lastReadFrom = (pool as unknown as { lastReadFrom: Map<string, string> }).lastReadFrom;
    const networkCooldown = (pool as unknown as { networkCooldown: Map<string, number> }).networkCooldown;
    failHttpOnA = true;

    for (let i = 0; i < 3; i++) {
      networkCooldown.delete(`GET ${relayA}`);
      lastReadFrom.set(coldPeers[i]!.pubKeyZ32, relayB);
      const res = await pool.resolve(coldPeers[i]!.pubKeyZ32);
      expect(res?.records[0]?.value).toBe(`cold-${i}`);

      if (i < 2) {
        expect(tripsOnA).toHaveLength(0);
        // Deliver a live push from relayA between HTTP failures: must NOT wipe relayA's HTTP failure count.
        const ts = writerA.nextTimestamp(pushedPeer.pubKeyZ32) + 1_000n;
        await writerA.publishPayload(pushedPeer.pubKeyZ32, createRelayPayload(pushedPeer, [{ label: "_v", value: `interleaved-${i}` }], ts));
        await waitFor(() => pushedValues.includes(`interleaved-${i}`));
      }
    }

    expect(tripsOnA).toHaveLength(1);
    expect(pool.discovery().relays.find((r) => r.relay === relayA)?.state).toBe("failing");

    // Deliver another live push from relayA AFTER its breaker tripped: breaker must stay "failing" (0 recoveries),
    // and cold HTTP reads for other keys must skip relayA completely (0 additional HTTP requests to relayA).
    const tsAfterTrip = writerA.nextTimestamp(pushedPeer.pubKeyZ32) + 1_000n;
    await writerA.publishPayload(pushedPeer.pubKeyZ32, createRelayPayload(pushedPeer, [{ label: "_v", value: "after-trip" }], tsAfterTrip));
    await waitFor(() => pushedValues.includes("after-trip"));

    expect(recoveriesOnA).toBe(0);
    expect(pool.discovery().relays.find((r) => r.relay === relayA)?.state).toBe("failing");

    const coldGetsAtTrip = coldGetsToA;
    for (let i = 3; i < 6; i++) {
      lastReadFrom.set(coldPeers[i]!.pubKeyZ32, relayB);
      const res = await pool.resolve(coldPeers[i]!.pubKeyZ32);
      expect(res?.records[0]?.value).toBe(`cold-${i}`);
    }
    expect(coldGetsToA).toBe(coldGetsAtTrip);
  });

  it("drops a relay's push freshness marks on disconnect so reconnecting to a restarted proxy relay fetches cold upstream updates on the very next read", async () => {
    for (const mode of ["ws", "sse"] as const) {
      const upstream = await spawnLegacyRelay(404);
      const proxyLimits = {
        requestsPerMinute: 5_000,
        connectsPerMinutePerIp: 500,
        bytesPerSecondPerIp: 16 * 1024 * 1024,
        burstBytesPerIp: 32 * 1024 * 1024,
        upstreamRefreshMs: 60_000,
      };

      const proxy1 = await startRelay({
        port: 0,
        host: "127.0.0.1",
        upstreams: [upstream.url],
        limits: proxyLimits,
      });
      let proxyClosed = false;
      cleanups.push(async () => {
        if (!proxyClosed) await proxy1.close({ stopMs: 200 });
      });

      const proxyPort = proxy1.port;
      const proxyUrl = `http://127.0.0.1:${proxyPort}`;

      const writerViaProxy = new RelayPool({ relays: [proxyUrl], push: false, requestsPerMinute: Infinity, log: () => {} });
      const upstreamWriter = new RelayPool({ relays: [upstream.url], push: false, requestsPerMinute: Infinity, log: () => {} });
      const reader = new RelayPool({
        relays: [proxyUrl],
        batch: false,
        createWebSocket: mode === "sse" ? null : undefined,
        freshReadMs: 500,
        pushPollIntervalMs: 60_000,
        pushReconnectBaseMs: 30,
        pushReconnectMaxMs: 60,
        requestsPerMinute: Infinity,
        log: () => {},
      });
      cleanups.push(() => writerViaProxy.close(), () => upstreamWriter.close(), () => reader.close());

      const contact = createIdentity();
      const pushed: string[] = [];
      await writerViaProxy.publish(contact, [{ label: "_v", value: `${mode}-v1` }]);
      reader.subscribeKey(contact.pubKeyZ32, (pkt) => {
        pushed.push(pkt.records[0]?.value ?? "");
      });

      await waitFor(() => reader.isPushedOn(proxyUrl, contact.pubKeyZ32) && pushed.includes(`${mode}-v1`));
      expect((await reader.resolve(contact.pubKeyZ32, { background: true }))?.records[0]?.value).toBe(`${mode}-v1`);
      expect(proxy1.stats().gets).toBe(0);

      // Restart the proxy relay on the same loopback port (cold in-memory cache) while v2 lands upstream.
      await proxy1.close({ stopMs: 200 });
      proxyClosed = true;
      await waitFor(() => !reader.isPushedOn(proxyUrl, contact.pubKeyZ32));

      const ts2 = writerViaProxy.nextTimestamp(contact.pubKeyZ32) + 1_000n;
      await upstreamWriter.publishPayload(contact.pubKeyZ32, createRelayPayload(contact, [{ label: "_v", value: `${mode}-v2` }], ts2));

      const proxy2 = await startRelay({
        port: proxyPort,
        host: "127.0.0.1",
        upstreams: [upstream.url],
        limits: proxyLimits,
      });
      cleanups.push(() => proxy2.close({ stopMs: 200 }));

      // Wait until push reconnects to the restarted proxy (whose cache is cold, so no reconnect snapshot is pushed).
      await waitFor(() => reader.isPushedOn(proxyUrl, contact.pubKeyZ32));

      // Very first background read after reconnect queries proxy2 immediately (<3s, no 30-60s stale window),
      // triggering proxy2's cold upstream fetch of v2.
      const tRead = performance.now();
      const afterRestart = await reader.resolve(contact.pubKeyZ32, { background: true });
      expect(afterRestart?.records[0]?.value).toBe(`${mode}-v2`);
      expect(performance.now() - tRead).toBeLessThan(3_000);
      expect(proxy2.stats().gets).toBe(1);

      // Subsequent background read after freshReadMs stays coalesced on the new connection's fresh mark (0 extra GETs).
      await new Promise((r) => setTimeout(r, 550));
      expect((await reader.resolve(contact.pubKeyZ32, { background: true }))?.records[0]?.value).toBe(`${mode}-v2`);
      expect(proxy2.stats().gets).toBe(1);
    }
  });

  it("ignores in-flight HTTP reads started before a push disconnect when marking post-reconnect push freshness", async () => {
    const upstream = await spawnLegacyRelay(404);
    const proxyLimits = {
      requestsPerMinute: 5_000,
      connectsPerMinutePerIp: 500,
      bytesPerSecondPerIp: 16 * 1024 * 1024,
      burstBytesPerIp: 32 * 1024 * 1024,
      upstreamRefreshMs: 60_000,
    };

    const proxy1 = await startRelay({
      port: 0,
      host: "127.0.0.1",
      upstreams: [upstream.url],
      limits: proxyLimits,
    });
    let proxy1Closed = false;
    cleanups.push(async () => {
      if (!proxy1Closed) await proxy1.close({ stopMs: 200 });
    });

    const proxyPort = proxy1.port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    const contact = createIdentity();
    let holdNextGet = false;
    let gateEntered = false;
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const writerViaProxy = new RelayPool({ relays: [proxyUrl], push: false, requestsPerMinute: Infinity, log: () => {} });
    const upstreamWriter = new RelayPool({ relays: [upstream.url], push: false, requestsPerMinute: Infinity, log: () => {} });
    const reader = new RelayPool({
      relays: [proxyUrl],
      push: true,
      batch: false,
      freshReadMs: 25,
      pushPollIntervalMs: 60_000,
      pushReconnectBaseMs: 30,
      pushReconnectMaxMs: 60,
      requestsPerMinute: Infinity,
      fetch: (async (input, init) => {
        const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (holdNextGet && reqUrl === `${proxyUrl}/${contact.pubKeyZ32}`) {
          holdNextGet = false;
          const res = await fetch(input, init);
          const buf = await res.arrayBuffer();
          gateEntered = true;
          await gatePromise;
          return new Response(buf, { status: res.status, headers: res.headers });
        }
        return fetch(input, init);
      }) as typeof fetch,
      log: () => {},
    });
    cleanups.push(() => writerViaProxy.close(), () => upstreamWriter.close(), () => reader.close());

    const pushed: string[] = [];
    await writerViaProxy.publish(contact, [{ label: "_v", value: "v1" }]);
    reader.subscribeKey(contact.pubKeyZ32, (pkt) => {
      pushed.push(pkt.records[0]?.value ?? "");
    });
    await waitFor(() => reader.isPushedOn(proxyUrl, contact.pubKeyZ32) && pushed.includes("v1"));
    await new Promise((r) => setTimeout(r, 35));

    // Start an HTTP GET before the push stream disconnects, and hold its response at the gate.
    holdNextGet = true;
    const inFlightRead = reader.resolve(contact.pubKeyZ32, { signal: true });
    await waitFor(() => gateEntered);

    // Ensure Date.now() moves past attempt.started, then restart the proxy while v2 lands upstream.
    await new Promise((r) => setTimeout(r, 5));
    await proxy1.close({ stopMs: 200 });
    proxy1Closed = true;
    await waitFor(() => !reader.isPushedOn(proxyUrl, contact.pubKeyZ32));

    const ts2 = writerViaProxy.nextTimestamp(contact.pubKeyZ32) + 1_000n;
    await upstreamWriter.publishPayload(contact.pubKeyZ32, createRelayPayload(contact, [{ label: "_v", value: "v2" }], ts2));

    const proxy2 = await startRelay({
      port: proxyPort,
      host: "127.0.0.1",
      upstreams: [upstream.url],
      limits: proxyLimits,
    });
    cleanups.push(() => proxy2.close({ stopMs: 200 }));

    // Release the pre-disconnect GET so it settles AFTER dropRelayPushFreshness ran.
    releaseGate();
    expect((await inFlightRead)?.records[0]?.value).toBe("v1");

    // Wait for push to reconnect to proxy2 (cold cache) and for the 25ms freshReadMs dedup window to pass.
    await waitFor(() => reader.isPushedOn(proxyUrl, contact.pubKeyZ32));
    await new Promise((r) => setTimeout(r, 35));

    // Next background read must still send a GET to proxy2 and return v2 rather than skipping proxy2 for 60s.
    const nextRead = await reader.resolve(contact.pubKeyZ32, { background: true });
    expect(nextRead?.records[0]?.value).toBe("v2");
    expect(proxy2.stats().gets).toBe(1);
  });

  it("keeps every other chat pushed when one watched key is canonical z-base-32 but no Ed25519 point", async () => {
    const { url, relay } = await spawnPushRelay();
    const pool = new RelayPool({ relays: [url], requestsPerMinute: Infinity, log: () => {} });
    cleanups.push(() => pool.close());

    let offCurve = "";
    for (let i = 0; !offCurve; i++) {
      const bytes = new Uint8Array(32).fill(i % 256);
      bytes[0] = i >> 8;
      try { ed25519.Point.fromBytes(bytes, false); } catch { offCurve = toZ32(bytes); }
    }
    const good = Array.from({ length: 5 }, () => createIdentity().pubKeyZ32);
    for (const key of [...good, offCurve]) pool.subscribeKey(key, () => {});

    await waitFor(() => good.every((key) => pool.isPushed(key)), 3_000);
    expect(relay.stats().subscribedKeys).toBe(5);
    expect(pool.isPushed(offCurve)).toBe(false);

    // A chat watched later on the same socket is pushed too.
    const late = createIdentity().pubKeyZ32;
    pool.subscribeKey(late, () => {});
    await waitFor(() => pool.isPushed(late), 3_000);
    expect(relay.stats().subscribedKeys).toBe(6);
  });
});
