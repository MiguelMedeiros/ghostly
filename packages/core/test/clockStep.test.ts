// covers: chat.edit.wire, devices.handoff, devices.turn.read, chat.paired.reconnect
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sinceRepeat, sinceState, waitLeft } from "../src/clockStep";
import * as core from "../src/index";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;
const WAIT = 2_000;

/**
 * A stamp taken at T0 on the wall clock, then `moves`: each one lets `elapsed` ms pass and steps the device clock by
 * `step` (negative = set back). The wall clock reads T0 plus every elapsed and every step.
 */
const rows: { name: string; moves: { elapsed: number; step: number }[]; repeat: number; wait: number; state: number }[] = [
  { name: "no step", moves: [{ elapsed: 500, step: 0 }], repeat: 500, wait: 1_500, state: 500 },
  { name: "no step, the wait over", moves: [{ elapsed: 5_000, step: 0 }], repeat: 5_000, wait: 0, state: 5_000 },
  { name: "back 1 h", moves: [{ elapsed: 500, step: -HOUR }], repeat: Infinity, wait: 0, state: 0 },
  { name: "back 3 days", moves: [{ elapsed: 500, step: -3 * DAY }], repeat: Infinity, wait: 0, state: 0 },
  { name: "forward 1 h", moves: [{ elapsed: 500, step: HOUR }], repeat: HOUR + 500, wait: 0, state: HOUR + 500 },
  {
    name: "small repeated steps back, still ahead of the stamp",
    moves: Array.from({ length: 5 }, () => ({ elapsed: 200, step: -100 })),
    repeat: 500, wait: 1_500, state: 500,
  },
  {
    name: "small repeated steps back, behind the stamp",
    moves: Array.from({ length: 5 }, () => ({ elapsed: 100, step: -150 })),
    repeat: Infinity, wait: 0, state: 0,
  },
  {
    name: "small repeated steps forward",
    moves: Array.from({ length: 5 }, () => ({ elapsed: 100, step: 150 })),
    repeat: 1_250, wait: 750, state: 1_250,
  },
];

describe("clock-step rules", () => {
  it.each(rows)("$name", ({ moves, repeat, wait, state }) => {
    const now = moves.reduce((at, move) => at + move.elapsed + move.step, T0);
    expect(sinceRepeat(T0, now)).toBe(repeat);
    expect(waitLeft(T0, WAIT, now)).toBe(wait);
    expect(sinceState(T0, now)).toBe(state);
  });

  it("is what @ghostly/core exports", () => {
    expect(core.sinceRepeat).toBe(sinceRepeat);
    expect(core.sinceState).toBe(sinceState);
    expect(core.waitLeft).toBe(waitLeft);
  });
});

/** The copies the helpers replace, as they read before the move. */
const copies = {
  sinceStamp: (stamp: number, now: number): number => (stamp > now ? Infinity : now - stamp),
  sinceRead: (at: number, now: number): number => (at > now ? Infinity : now - at),
  sinceLast: (last: number, now: number): number => { const since = now - last; return since < 0 ? Infinity : since; },
  waitLeft: (at: number, ms: number, now: number): number => (at > now ? 0 : Math.max(0, at + ms - now)),
};

describe("the moved copies agree with the helpers", () => {
  const stamp = fc.oneof(fc.integer({ min: 0, max: 2 * T0 }), fc.constant(0), fc.constant(T0));
  const span = fc.integer({ min: -4 * DAY, max: 4 * DAY });

  it("sinceRepeat = sinceStamp = sinceRead = sinceLast", async () => {
    await fc.assert(fc.property(stamp, span, (at, delta) => {
      const now = at + delta;
      const want = sinceRepeat(at, now);
      expect(copies.sinceStamp(at, now)).toBe(want);
      expect(copies.sinceRead(at, now)).toBe(want);
      expect(copies.sinceLast(at, now)).toBe(want);
    }), { seed: 7, numRuns: 2_000 });
  });

  it("waitLeft reads as before", async () => {
    await fc.assert(fc.property(stamp, fc.integer({ min: 0, max: DAY }), span, (at, ms, delta) => {
      expect(waitLeft(at, ms, at + delta)).toBe(copies.waitLeft(at, ms, at + delta));
    }), { seed: 7, numRuns: 2_000 });
  });
});
