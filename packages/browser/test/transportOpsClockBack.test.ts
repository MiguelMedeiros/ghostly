// covers: transport.native-pool, transport.hyperdht, transport.iroh
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeEndpoint, NativeTransport } from "@ghostly/core";
import { TransportOps } from "../src/engine/transportOps";
import type { GhostlyNode } from "../src/engine/node";
import { GROUP_ANCHOR_ANSWER_MS, GROUP_ANCHOR_PASSED_MS, NATIVE_GONE_MS, NATIVE_HOLD_MS, NATIVE_RETRY_MS, NATIVE_SLOTS, PAIRED_TAKES_MS, RELAY_HOLD_MS, RTT_SAVE_MS, type LiveLink } from "../src/engine/nodeTypes";

/**
 * The engine's native listener upkeep (restarts of a listener that failed to start, group edges waiting for a slot, a
 * gone contact's HyperDHT listener let go, a relay hold, the RTT save, which chat may take a quiet chat's listener)
 * keeps wall-clock waits and stamps. A device clock set back (NTP after a sleep, a user fixing the time) must not stop
 * them for the length of the step, and a clock set forward must not make them run in a burst. Only `Date` is faked;
 * the methods are driven tick by tick as the engine's timers would.
 */

afterEach(() => vi.useRealTimers());

const T0 = Date.UTC(2026, 11, 17, 12);
const HOUR = 3_600_000, DAY = 86_400_000, MINUTE = 60_000;
const STEPS: [string, number][] = [["no step", 0], ["back 1 h", -HOUR], ["back 1 day", -DAY], ["forward 1 h", HOUR]];

function clock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  return {
    step: (ms: number) => vi.setSystemTime(Date.now() + ms),
  };
}

type FakeLink = {
  availableTransports: string[]; isDataLinkOpen: boolean; takenFromUs: boolean; lastActivityAt: number;
  canReleaseEndpoint: ReturnType<typeof vi.fn>; releaseEndpoint: ReturnType<typeof vi.fn>; registerEndpoint: ReturnType<typeof vi.fn>;
  canYieldEndpoint: ReturnType<typeof vi.fn>; yieldEndpoint: ReturnType<typeof vi.fn>; knockOnReturn: ReturnType<typeof vi.fn>;
};

function fakeLink(transports: string[] = []): FakeLink {
  const link: FakeLink = {
    availableTransports: [...transports], isDataLinkOpen: false, takenFromUs: false, lastActivityAt: 0,
    canReleaseEndpoint: vi.fn(() => true),
    releaseEndpoint: vi.fn(async (t: string) => { link.availableTransports = link.availableTransports.filter(x => x !== t); }),
    registerEndpoint: vi.fn((e: { transport: string }) => { link.availableTransports = [...link.availableTransports, e.transport]; }),
    canYieldEndpoint: vi.fn(() => false), yieldEndpoint: vi.fn(async () => false), knockOnReturn: vi.fn(),
  };
  return link;
}

function liveOf(id: string, link: FakeLink | null, extra: Record<string, unknown> = {}): LiveLink {
  return {
    stored: { id, profile: "contact", transportSeeds: { "iroh/1": "seed", "hyperdht/1": "seed" } },
    link, presence: { online: false }, lastMessageAt: 0, lastSyncAt: 0, myPubKeyZ32: "me".padEnd(52, "y"), ...extra,
  } as unknown as LiveLink;
}

function engine() {
  const links = new Map<string, LiveLink>();
  const ensure = vi.fn(async (_id: string) => {});
  const factory = vi.fn(async () => ({ transport: "iroh/1", close: async () => {} }) as unknown as NativeEndpoint);
  const node = {
    links, onScreen: new Set<string>(), openedAt: new Map<string, number>(), shuttingDown: false,
    options: { nativeTransports: { "iroh/1": factory, "hyperdht/1": factory } }, settings: {},
    ensureNativeEndpoints: ensure, chatChanged() {}, capsChanged() {}, metaChanged() {}, contactRtc: () => false,
    groups: { view: () => undefined, meshOrder: () => undefined },
    fileDesk: { moving: () => false }, storage: { patchLink: async () => {} }, stopping: new Promise(() => {}),
  };
  const ops = new TransportOps(node as unknown as GhostlyNode);
  return { node, ops, links, ensure, factory };
}

const settle = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

describe("native listener upkeep across a clock step", () => {
  for (const [label, step] of STEPS) {
    it(`a listener that failed to start, and a group edge waiting for a slot, are retried at their pace (${label})`, async () => {
      const time = clock();
      const { ops, links, ensure } = engine();
      links.set("chat", liveOf("chat", fakeLink()));
      links.set("edge", liveOf("edge", fakeLink()));
      ops.nativeFailed.set("chat", { at: Date.now() + NATIVE_RETRY_MS, wait: NATIVE_RETRY_MS });
      ops.groupNativeWaiting.add("edge");
      ops.retryNative();
      await settle();
      time.step(5_000 + step);
      ensure.mockClear();
      for (let s = 0; s < 600; s++) { time.step(1_000); ops.retryNative(); await settle(); }
      const chat = ensure.mock.calls.filter(([id]) => id === "chat").length, edge = ensure.mock.calls.filter(([id]) => id === "edge").length;
      // One every 15 s over 10 minutes, as with no step: neither stopped for the step nor run in a burst.
      expect(chat).toBeGreaterThanOrEqual(39);
      expect(chat).toBeLessThanOrEqual(41);
      expect(edge).toBeGreaterThanOrEqual(39);
      expect(edge).toBeLessThanOrEqual(41);
    });

    it(`group anchor checks keep their pace (${label})`, () => {
      const time = clock();
      const { ops } = engine();
      ops.groupAnchorsAnswered();
      time.step(1_000 + step);
      let checks = 0;
      for (let s = 0; s < 600; s++) {
        time.step(1_000);
        const before = ops.anchorCheckAt;
        ops.groupAnchorsAnswered();
        if (ops.anchorCheckAt !== before) checks++;
      }
      // Every 5 s: 120 in 10 minutes.
      expect(checks).toBeGreaterThanOrEqual(119);
      expect(checks).toBeLessThanOrEqual(121);
    });

    it(`a contact gone lets its HyperDHT listener go within the gone wait, never the step (${label})`, async () => {
      const time = clock();
      const { ops, links } = engine();
      const link = fakeLink(["hyperdht/1"]);
      // Last seen online 9 minutes ago: with no step its listener goes about a minute later.
      links.set("chat", liveOf("chat", link, { onlineSeenAt: T0 - 9 * MINUTE }));
      ops.releaseGoneListeners();
      time.step(5_000 + step);
      let goneAfter = -1, checks = 0;
      for (let t = 1; t <= 70 * 60; t++) {
        time.step(1_000);
        const before = ops.goneCheckAt;
        ops.releaseGoneListeners();
        if (ops.goneCheckAt !== before && t <= 600) checks++;
        await settle();
        if (goneAfter < 0 && link.releaseEndpoint.mock.calls.length) goneAfter = t;
      }
      expect(link.releaseEndpoint).toHaveBeenCalledTimes(1);
      if (step === 0) expect(goneAfter).toBeLessThanOrEqual(75);
      if (step > 0) expect(goneAfter).toBeLessThanOrEqual(15);
      // Seen after now: it counts as seen when first read so, and goes the gone wait later (not an hour or a day).
      if (step < 0) {
        expect(goneAfter).toBeGreaterThanOrEqual(NATIVE_GONE_MS / 1_000 - 15);
        expect(goneAfter).toBeLessThanOrEqual(NATIVE_GONE_MS / 1_000 + 20);
      }
      // A check every 15 s, step or not.
      expect(checks).toBeGreaterThanOrEqual(39);
      expect(checks).toBeLessThanOrEqual(41);
    });

    it(`a relay hold keeps its slot at most its own length (${label})`, () => {
      const time = clock();
      const { ops } = engine();
      ops.relayHolds.set("chat", Date.now() + RELAY_HOLD_MS);
      time.step(5_000 + step);
      let held = 0;
      for (let s = 0; s < 3 * HOUR / 1_000; s++) { time.step(1_000); if (ops.relayHeld("chat", Date.now())) held++; else break; }
      if (step === 0) expect(held).toBe(RELAY_HOLD_MS / 1_000 - 6);
      if (step > 0) expect(held).toBe(0);
      if (step < 0) {
        expect(held).toBeGreaterThanOrEqual(RELAY_HOLD_MS / 1_000 - 6);
        expect(held).toBeLessThanOrEqual(RELAY_HOLD_MS / 1_000);
      }
      expect(ops.relayHolds.has("chat")).toBe(false);
    });

    it(`the round trip is written to disk at its pace (${label})`, () => {
      const time = clock();
      const { ops } = engine();
      let toDisk = 0;
      vi.spyOn(ops, "transportLogOf").mockReturnValue({ rtt: () => true } as unknown as ReturnType<TransportOps["transportLogOf"]>);
      vi.spyOn(ops, "saveTransportLog").mockImplementation((live, _log, o = {}) => { if (o.toDisk !== false) { toDisk++; live.rttUnsaved = false; } });
      const live = liveOf("chat", null);
      ops.noteRtt(live, 40);
      time.step(5_000 + step);
      toDisk = 0;
      for (let s = 0; s < 720; s++) { time.step(5_000); ops.noteRtt(live, 40 + (s % 7) * 20); }
      expect(toDisk).toBe(60 * MINUTE / RTT_SAVE_MS);
    });

    it(`a group edge passed over comes back within its window (${label})`, () => {
      const time = clock();
      const { ops } = engine();
      const edge = liveOf("edge", fakeLink(), { stored: { id: "edge", group: "g" } });
      ops.anchorPassedOver.set("edge", Date.now());
      time.step(5_000 + step);
      let passed = 0;
      for (let s = 0; s < 3 * HOUR / 1_000; s++) { time.step(1_000); if (ops.anchorPassed(edge, Date.now())) passed++; else break; }
      if (step === 0) expect(passed).toBe(GROUP_ANCHOR_PASSED_MS / 1_000 - 6);
      if (step > 0) expect(passed).toBe(0);
      if (step < 0) expect(passed).toBeLessThanOrEqual(GROUP_ANCHOR_PASSED_MS / 1_000);
    });

    it(`a group edge's listener nobody answers counts as unanswered after its wait (${label})`, () => {
      const time = clock();
      const { ops } = engine();
      const edge = liveOf("edge", fakeLink(["iroh/1"]), { stored: { id: "edge", group: "g" }, presence: { online: true }, nativeUpAt: { "iroh/1": Date.now() } });
      time.step(5_000 + step);
      let waited = 0;
      for (let s = 0; s < 3 * HOUR / 1_000; s++) { time.step(1_000); if (!ops.unanswered(edge, Date.now())) waited++; else break; }
      if (step === 0) expect(waited).toBe(GROUP_ANCHOR_ANSWER_MS / 1_000 - 6);
      if (step > 0) expect(waited).toBe(0);
      if (step < 0) expect(waited).toBeLessThanOrEqual(GROUP_ANCHOR_ANSWER_MS / 1_000);
    });
  }
});

it("a second step back while a stamp is still ahead of the clock holds no state for that step either", async () => {
  const time = clock();
  const { ops, links } = engine();
  const link = fakeLink(["hyperdht/1"]);
  links.set("chat", liveOf("chat", link, { onlineSeenAt: T0 - 9 * MINUTE }));
  const edge = liveOf("edge", fakeLink(), { stored: { id: "edge", group: "g" } });
  ops.anchorPassedOver.set("edge", T0);
  time.step(-HOUR);
  let goneAfter = -1, passed = 0;
  for (let t = 1; t <= 70 * 60; t++) {
    // Set back an hour again two minutes after the first step.
    time.step(t === 120 ? 1_000 - HOUR : 1_000);
    ops.releaseGoneListeners();
    if (ops.anchorPassed(edge, Date.now())) passed++;
    await settle();
    if (goneAfter < 0 && link.releaseEndpoint.mock.calls.length) goneAfter = t;
  }
  // Each counts from the read after the second step at the latest: the gone wait and the passed-over window.
  expect(goneAfter).toBeGreaterThan(0);
  expect(goneAfter).toBeLessThanOrEqual(120 + NATIVE_GONE_MS / 1_000 + 20);
  expect(passed).toBeLessThanOrEqual(120 + GROUP_ANCHOR_PASSED_MS / 1_000);
});

describe("taking a quiet chat's listener across a clock step", () => {
  /** Eight chats hold every Iroh listener; `ask` (with no listener) asks for one. */
  function full(holder: (i: number) => Record<string, unknown>, ask: Record<string, unknown> = {}) {
    const e = engine();
    const holders: FakeLink[] = [];
    for (let i = 0; i < NATIVE_SLOTS; i++) {
      const link = fakeLink(["iroh/1"]);
      holders.push(link);
      e.links.set(`held${i}`, liveOf(`held${i}`, link, holder(i)));
    }
    const askLink = fakeLink();
    e.links.set("ask", liveOf("ask", askLink, ask));
    const start = (inUse: boolean) => e.ops.startNativeEndpoint("ask", askLink as never, "iroh/1" as NativeTransport, e.factory, inUse);
    const taken = () => holders.reduce((n, l) => n + l.releaseEndpoint.mock.calls.length, 0);
    return { ...e, holders, askLink, start, taken };
  }

  for (const [label, step] of STEPS) {
    it(`a chat in use takes the listener of one quiet since before the step within the quiet wait (${label})`, async () => {
      const time = clock();
      // Each holder last written in 5 minutes before the step: quiet (NATIVE_HOLD_MS is 2 minutes).
      const pool = full(() => ({ lastMessageAt: T0 - 5 * MINUTE }));
      time.step(step);
      let tookAfter = -1;
      for (let t = 0; t <= 70 * 60; t += 10) {
        if (t) time.step(10_000);
        await pool.start(true);
        if (pool.taken()) { tookAfter = t; break; }
      }
      expect(tookAfter).toBeGreaterThanOrEqual(0);
      if (step >= 0) expect(tookAfter).toBe(0);
      else expect(tookAfter).toBeLessThanOrEqual(NATIVE_HOLD_MS / 1_000 + 10);
      expect(pool.taken()).toBe(1);
    });

    it(`a listener taken just before the step can be taken again within the hold (${label})`, async () => {
      const time = clock();
      // Each holder took its listener 30 s before the step and has not been used for days.
      const pool = full(() => ({ lastMessageAt: T0 - 3 * DAY, nativeTakenAt: { "iroh/1": T0 - 30_000 } }));
      time.step(step);
      let tookAfter = -1;
      for (let t = 0; t <= 70 * 60; t += 10) {
        if (t) time.step(10_000);
        await pool.start(true);
        if (pool.taken()) { tookAfter = t; break; }
      }
      expect(tookAfter).toBeGreaterThanOrEqual(0);
      expect(tookAfter).toBeLessThanOrEqual(NATIVE_HOLD_MS / 1_000);
      if (step === 0) expect(tookAfter).toBe(NATIVE_HOLD_MS / 1_000 - 30);
    });

    it(`a chat paired just before the step takes a held listener only within its window (${label})`, async () => {
      for (const [at, takes] of [[5 * MINUTE, step <= 0], [PAIRED_TAKES_MS + MINUTE, false]] as const) {
        const time = clock();
        const pool = full(() => ({ lastMessageAt: T0 - 3 * DAY }), { pairedAt: T0 - MINUTE });
        time.step(step);
        // Read once right after the step while no listener can be let go, then again later with one free to take.
        for (const l of pool.holders) l.canReleaseEndpoint.mockReturnValue(false);
        expect(await pool.start(false)).toBe("failed");
        for (const l of pool.holders) l.canReleaseEndpoint.mockReturnValue(true);
        time.step(at);
        await pool.start(false);
        expect(pool.taken(), `${at / MINUTE} min after the step`).toBe(takes ? 1 : 0);
        vi.useRealTimers();
      }
    });
  }
});
