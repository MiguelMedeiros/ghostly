// covers: chat.reactions.wire, chat.pins.wire
import { describe, expect, it } from "vitest";
import { PIN_LIMITS, REACTION_LIMITS, RateWindow, ReactionWindow } from "../src";

// The reaction and pin windows when the device clock moves: a time later than now counts as long gone, as in the
// edits' window, so a step back neither holds this side's sends nor refuses the contact's frames for the whole step.
const STEP = 60 * 60_000;
const T0 = 1_000_000_000_000;

/** A window filled to its limit, one take every `gap` ms, on a clock the test moves. */
function filled(limit: number, windowMs: number, gap: number) {
  const clock = { now: T0 };
  const window = new ReactionWindow(limit, windowMs, () => clock.now);
  for (let i = 0; i < limit; i++) { expect(window.take()).toBe(true); clock.now += gap; }
  return { clock, window };
}

/** How many of `limit + 1` takes in a row the window allows right now. */
function takesNow(window: ReactionWindow, limit: number): number {
  let taken = 0;
  for (let i = 0; i <= limit; i++) if (window.take()) taken++;
  return taken;
}

describe("reaction window and a clock that moves", () => {
  it("keeps its pace without a step: full until the oldest leaves the window", () => {
    const { clock, window } = filled(REACTION_LIMITS.send, REACTION_LIMITS.windowMs, 100);
    expect(window.take()).toBe(false);
    expect(window.wait()).toBe(REACTION_LIMITS.windowMs - REACTION_LIMITS.send * 100);
    clock.now = T0 + REACTION_LIMITS.windowMs - 1;
    expect(window.take()).toBe(false);
    clock.now = T0 + REACTION_LIMITS.windowMs;
    expect(window.wait()).toBe(0);
    expect(window.take()).toBe(true);
  });

  it("sends at once after the clock is set back 1 h, and still keeps its pace from there", () => {
    const { clock, window } = filled(REACTION_LIMITS.send, REACTION_LIMITS.windowMs, 100);
    clock.now -= STEP;
    expect(window.wait()).toBe(0);
    expect(takesNow(window, REACTION_LIMITS.send)).toBe(REACTION_LIMITS.send);
    expect(window.wait()).toBe(REACTION_LIMITS.windowMs);
    clock.now += REACTION_LIMITS.windowMs;
    expect(window.take()).toBe(true);
  });

  it("agrees with the edits' window after a step back", () => {
    const clock = { now: T0 };
    const reactions = new ReactionWindow(REACTION_LIMITS.send, REACTION_LIMITS.windowMs, () => clock.now);
    const edits = new RateWindow(REACTION_LIMITS.send, REACTION_LIMITS.windowMs, () => clock.now);
    const trace: [boolean, number, boolean, number][] = [];
    for (let i = 0; i < 200; i++) {
      if (i === 60) clock.now -= STEP;
      if (i === 140) clock.now -= 5_000;
      trace.push([reactions.take(), reactions.wait(), edits.take(), edits.wait()]);
      clock.now += 250;
    }
    for (const [taken, wait, editTaken, editWait] of trace) expect([taken, wait]).toEqual([editTaken, editWait]);
  });

  it("is unchanged by a step forward", () => {
    const { clock, window } = filled(REACTION_LIMITS.send, REACTION_LIMITS.windowMs, 100);
    clock.now += STEP;
    expect(takesNow(window, REACTION_LIMITS.send)).toBe(REACTION_LIMITS.send);
    expect(window.take()).toBe(false);
  });

  for (const [name, limit, windowMs] of [["reactions", REACTION_LIMITS.receive, REACTION_LIMITS.windowMs], ["pins", PIN_LIMITS.receive, PIN_LIMITS.windowMs]] as const) {
    it(`takes the contact's ${name} again after the clock is set back 1 h`, () => {
      const { clock, window } = filled(limit, windowMs, 50);
      expect(window.take()).toBe(false);
      clock.now -= STEP;
      // The contact says a refused frame again every 30 s for 20 min.
      let refused = 0;
      for (let t = 0; t < 20 * 60_000; t += 30_000) { if (window.take()) window.giveBack(); else refused++; clock.now += 30_000; }
      expect(refused).toBe(0);
      // The limit still holds after the step.
      expect(takesNow(window, limit)).toBe(limit);
    });

    it(`holds the contact's ${name} to the limit without a step`, () => {
      const { clock, window } = filled(limit, windowMs, 50);
      let refused = 0;
      for (let t = 0; t < 30_000; t += 1_000) { if (window.take()) window.giveBack(); else refused++; clock.now += 1_000; }
      expect(refused).toBe(Math.ceil((windowMs - limit * 50) / 1_000));
    });
  }
});
