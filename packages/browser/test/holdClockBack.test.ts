// covers: delivery.hold.text, delivery.hold.protocol
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity, createLink } from "@ghostly/core";
import { HoldEngine, emptyHoldState, type HoldHost } from "../src/engine/hold";
import type { HeldEntry, HoldState, StoredLink } from "../src/shared/types";

/**
 * The background reads of the contact's pointer, the reads the contact's word asks for and the hourly repeat of this
 * side's pointer, with the device clock stepped right after the start (set by hand, or by NTP). The timers run on as
 * before; only `Date.now()` moves. Every time is counted from the start on the timers' clock, so a run with the step and
 * one without it compare directly.
 */
const HOUR = 60 * 60_000;
const MIN = 60_000;
const T0 = Date.parse("2026-12-10T12:00:00Z");

afterEach(() => { vi.useRealTimers(); });

/** An engine on a fake host, the chat's Hold on, the contact's pointer read and this side's pointer published. */
function engineFor(options: { held?: boolean } = {}) {
  const link = createLink();
  const alice = createIdentity(), bob = createIdentity();
  const held: HeldEntry[] = options.held
    ? [{ seq: 1, id: "wire-m1-item", messageId: "m1", kind: "text", name: "space/hold/m1", bytes: 3, ts: T0, expires: T0 + 6 * 24 * HOUR, state: "held" } as HeldEntry]
    : [];
  let stored = {
    id: "link-b", ...link.invite, profile: "paired-chat/1", participationSeed: bob.seedB64, pairedPeerKey: alice.pubKeyZ32, createdAt: 0,
    hold: { ...emptyHoldState(), enabled: true, peerAllows: true, outSeq: held.length, outbox: held },
  } as unknown as StoredLink;
  /** How far the clock was stepped, so each time below is on the timers' clock. */
  let shift = 0;
  const reads: number[] = [], publishes: number[] = [];
  const host = {
    transport: {
      async resolve() { reads.push(Date.now() - T0 - shift); return null; },
      async publish() { publishes.push(Date.now() - T0 - shift); },
      describe: () => ({ protocol: "memory", relays: [] }),
    },
    storage: () => null,
    link: () => ({ stored, open: false }),
    linkIds: () => ["link-b"],
    saveHold: async (_id: string, hold: HoldState) => { stored = { ...stored, hold }; },
    delivery: async () => {}, text: async () => null, file: async () => null, paymentRequest: () => null,
    receiveText: async () => {}, receiveFile: async () => null, receivePaymentRequest: async () => {}, changed: () => {},
  } as unknown as HoldHost;
  const engine = new HoldEngine(host);
  const step = (ms: number) => { shift += ms; vi.setSystemTime(Date.now() + ms); };
  return { engine, reads, publishes, step };
}

/** Starts it, steps the clock by `stepMs` a second later, and runs it `forMs` more. */
async function run(stepMs: number, forMs: number, options: { held?: boolean; then?: (engine: HoldEngine) => Promise<void> } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const side = engineFor(options);
  side.engine.start();
  await vi.advanceTimersByTimeAsync(1_000);
  side.step(stepMs);
  await options.then?.(side.engine);
  await vi.advanceTimersByTimeAsync(forMs);
  await side.engine.stop();
  vi.useRealTimers();
  const after = (times: number[]) => times.filter((t) => t > 1_000);
  return { reads: after(side.reads), publishes: after(side.publishes), readsAtStart: side.reads.filter((t) => t <= 1_000).length };
}

describe("Hold: the device clock steps while the app runs in the background", () => {
  it("an idle chat reads the contact's pointer every 5 min after the clock goes back an hour, as without the step", async () => {
    const control = await run(0, 90 * MIN);
    const back = await run(-HOUR, 90 * MIN);
    const forward = await run(HOUR, 90 * MIN);
    for (const r of [control, back, forward]) expect(r.readsAtStart).toBe(1);
    const in30 = (r: { reads: number[] }) => r.reads.filter((t) => t <= 30 * MIN + 1_000).length;
    expect(in30(control)).toBe(6);
    // Before, none in these 30 min: the reads waited until the clock was past the last one again, about 65 min.
    expect(in30(back)).toBe(6);
    expect(back.reads[0], "the first read once the step is seen, at the next look (30 s)").toBeLessThanOrEqual(30_000);
    expect(back.reads.length).toBe(control.reads.length);
    // A clock set forward reads at the next look and keeps the pace, as before.
    expect(in30(forward)).toBe(6);
    expect(forward.reads.length).toBe(control.reads.length);
  });

  it("the contact's word that it holds items is read within seconds after the clock went back an hour", async () => {
    const said = async (engine: HoldEngine) => {
      await vi.advanceTimersByTimeAsync(1_000);
      await engine.peerSaid("link-b", { peerAllows: true, peerTop: 1 });
    };
    // 10 s: short of the next look (30 s), so only the read the contact asked for counts.
    const control = await run(0, 10_000, { then: said });
    const back = await run(-HOUR, 10_000, { then: said });
    expect(control.reads).toHaveLength(1);
    // Before, its timer was set an hour out: the last read looked an hour ahead.
    expect(back.reads).toHaveLength(1);
  });

  it("a held pointer is still repeated hourly after the clock goes back an hour", async () => {
    const control = await run(0, 2 * HOUR, { held: true });
    const back = await run(-HOUR, 2 * HOUR, { held: true });
    const forward = await run(HOUR, 2 * HOUR, { held: true });
    expect(control.publishes).toEqual([HOUR, 2 * HOUR]);
    // Before, one in these 2 h: the repeat waited out the step as well as its hour.
    expect(back.publishes).toEqual([30_000, HOUR + 30_000]);
    expect(forward.publishes).toEqual([30_000, HOUR + 30_000]);
  });
});
