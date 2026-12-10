// covers: chat.reactions
import { afterEach, describe, expect, it, vi } from "vitest";
import { REACTION_LIMITS, type WireReaction } from "@ghostly/core";
import { ChatOps } from "../src/engine/chatOps";

// This side's unconfirmed reactions on a live session when the device clock is set back: a send dated later than now
// is due again, so they keep their usual cadence instead of waiting for the clock to catch up.
const STEP = 60 * 60_000;
const T0 = Date.parse("2026-12-10T12:00:00Z");

afterEach(() => { vi.useRealTimers(); });

type Fake = { reactionTimers: Map<string, ReturnType<typeof setTimeout>>; flushReactions(id: string): void };

/** The part of ChatOps `flushReactions` reads, over a link that counts what it says and never gets a receipt. */
function chat(reactionsOut: WireReaction[]) {
  const sends: number[] = [];
  const link = { supportsReactions: true, sendReaction: () => { sends.push(Date.now()); return null; }, reactionsPending() {} };
  const live = { link, stored: { id: "l", reactionsOut } };
  const fake = { node: { links: new Map([["l", live]]) }, reactionsSent: new Map(), reactionPace: new Map(), reactionTimers: new Map() } as unknown as Fake;
  const flush = (ChatOps.prototype as unknown as { flushReactions(this: Fake, id: string): void }).flushReactions;
  fake.flushReactions = (id: string) => flush.call(fake, id);
  return { sends, live, fake };
}

const reactions = (count: number): WireReaction[] => Array.from({ length: count }, (_, i) => ({ id: String(i).padStart(22, "W"), e: "👍", n: i + 1 }));

/** Sends in the 10 minutes after one reaction is said and the clock moves by `step` (no receipt ever comes). */
async function resendsIn10Min(step: number): Promise<number> {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const { sends, fake } = chat(reactions(1));
  fake.flushReactions("l");
  vi.setSystemTime(Date.now() + step);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  clearTimeout(fake.reactionTimers.get("l"));
  return sends.length;
}

/** 25 reactions in a burst, receipts for those that went, then the clock moves by `step`: how many of the rest go in 11 s. */
async function restAfterBurst(step: number): Promise<{ first: number; rest: number }> {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const all = reactions(25);
  const { sends, live, fake } = chat(all);
  fake.flushReactions("l");
  const first = sends.length;
  vi.setSystemTime(Date.now() + step);
  live.stored.reactionsOut = all.slice(first);
  await vi.advanceTimersByTimeAsync(11_000);
  clearTimeout(fake.reactionTimers.get("l"));
  return { first, rest: sends.length - first };
}

describe("flushReactions and a clock that moves", () => {
  it("says an unconfirmed reaction again every 30 s without a step", async () => {
    // Once at first, then once per 30 s for 10 minutes.
    expect(await resendsIn10Min(0)).toBe(21);
  });

  it("keeps saying it every 30 s after the clock is set back 1 h", async () => {
    expect(await resendsIn10Min(-STEP)).toBe(21);
  });

  it("is unchanged by a step forward", async () => {
    expect(await resendsIn10Min(STEP)).toBe(21);
  });

  it("sends the ones the pace held back within the window after the clock is set back 1 h", async () => {
    expect(await restAfterBurst(0)).toEqual({ first: REACTION_LIMITS.send, rest: 25 - REACTION_LIMITS.send });
    expect(await restAfterBurst(-STEP)).toEqual({ first: REACTION_LIMITS.send, rest: 25 - REACTION_LIMITS.send });
    expect(await restAfterBurst(STEP)).toEqual({ first: REACTION_LIMITS.send, rest: 25 - REACTION_LIMITS.send });
  });
});
