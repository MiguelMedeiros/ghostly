// covers: chat.reactions
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REACTION_LIMITS, type WireReaction } from "@ghostly/core";
import { REACTION_LOOKUP_MS, Reactions } from "../src/engine/reactions";
import type { StoredMessage } from "../src/shared/types";

/**
 * A contact's reaction to a row found only by reading the 1:1 chat whole (a file of mine named by its wire id) reads it
 * at most once a `REACTION_LOOKUP_MS`; one that comes meanwhile waits for the next read, five minutes at most. The
 * device clock stepped since the last read (an NTP step, a clock that ran ahead set right) must not move either span.
 */

const MIN = 60_000, H = 60 * MIN, D = 24 * H;
const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: "chat", id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
const never = (i: number): WireReaction => ({ id: `neverHere${i}`.padEnd(16, "x"), e: "👍", n: 100 + i });

function chat() {
  const rows = [
    row({ id: "me_1", sender: "me", text: "a file", wireId: "fileWireId01" }),
    row({ id: "me_2", sender: "me", text: "another file", wireId: "fileWireId02" }),
  ];
  let now = 1_000_000_000;
  let reads = 0;
  const host = {
    messages: async (chat: string) => { reads++; return rows.filter(r => r.linkId === chat); },
    message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id),
    patch: async (chat: string, id: string, change: (m: StoredMessage) => Partial<StoredMessage> | null) => {
      const i = rows.findIndex(r => r.linkId === chat && r.id === id);
      if (i < 0) return undefined;
      const patch = change(rows[i]);
      if (patch) rows[i] = { ...rows[i], ...patch };
      return rows[i];
    },
    changed: () => {},
    now: () => now,
  };
  const reactions = new Reactions(host);
  return {
    reactions, rows,
    reads: () => reads,
    /** The device clock set by `ms` (negative: back), no time passing. */
    step: (ms: number) => { now += ms; },
    /** `ms` passing, the clock and the timers alike. */
    pass: async (ms: number) => { now += ms; await vi.advanceTimersByTimeAsync(ms); },
  };
}

describe("a 1:1 reaction found by reading the chat whole, with the device clock stepped", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([["an hour", H], ["a day", D]])("shows at once after the clock went back %s, and the reads keep their spacing", async (_label, back) => {
    const c = chat();
    // While the clock is ahead: a reaction read the chat whole.
    expect(await c.reactions.receive("chat", "peer", { id: "fileWireId01", e: "👍", n: 1 })).toBe("applied");
    await c.pass(MIN);
    c.step(-back);
    // The last read is dated after now: long over, so this one reads the chat now and lands.
    const outcome = await c.reactions.receive("chat", "peer", { id: "fileWireId02", e: "❤️", n: 2 });
    await c.pass(1_000);
    expect(outcome).toBe("applied");
    expect(c.rows[1].reactions?.peer).toMatchObject({ e: "❤️", n: 2 });
    expect(c.reads()).toBe(2);
    // That read is the new mark: one more right after waits the ten seconds, not the step, and lands with the next read.
    expect(await c.reactions.receive("chat", "peer", never(1))).toBe("waiting");
    expect(c.reads()).toBe(2);
    await c.pass(REACTION_LOOKUP_MS - 2_000);
    expect(c.reads()).toBe(2);
    await c.pass(1_000);
    expect(c.reads()).toBe(3);
    expect(c.reactions.waits("chat", "peer", never(1))).toBe(true);
  });

  it("with no step, one that comes within ten seconds of a read waits for the next read, ten seconds after the last", async () => {
    const c = chat();
    expect(await c.reactions.receive("chat", "peer", { id: "fileWireId01", e: "👍", n: 1 })).toBe("applied");
    await c.pass(2_000);
    expect(await c.reactions.receive("chat", "peer", { id: "fileWireId02", e: "❤️", n: 2 })).toBe("waiting");
    await c.pass(REACTION_LOOKUP_MS - 2_000 - 1);
    expect(c.rows[1].reactions?.peer).toBeUndefined();
    expect(c.reads()).toBe(1);
    await c.pass(1);
    expect(c.rows[1].reactions?.peer).toMatchObject({ e: "❤️", n: 2 });
    expect(c.reads()).toBe(2);
  });

  it("after the clock went forward an hour, reads stay one per ten seconds and a reaction still waits its five minutes", async () => {
    const c = chat();
    expect(await c.reactions.receive("chat", "peer", { id: "fileWireId01", e: "👍", n: 1 })).toBe("applied");
    await c.pass(2_000);
    c.step(H);
    // A burst naming ids that never were: one read for the first, the rest wait for the next.
    for (let i = 0; i < 20; i++) expect(await c.reactions.receive("chat", "peer", never(i))).toBe("waiting");
    expect(c.reads()).toBe(2);
    await c.pass(REACTION_LOOKUP_MS);
    expect(c.reads()).toBe(3);
    // Nothing new: no more reads, and each waits its whole five minutes from when it came.
    await c.pass(REACTION_LIMITS.bufferMs - REACTION_LOOKUP_MS - 1);
    expect(c.reads()).toBe(3);
    expect(c.reactions.waits("chat", "peer", never(0))).toBe(true);
    await c.pass(1);
    expect(c.reactions.waits("chat", "peer", never(0))).toBe(false);
  });

  it("one that waited when the clock went back an hour gives up five minutes after, not the whole step later, and frees the sender's room", async () => {
    const c = chat();
    for (let i = 0; i < REACTION_LIMITS.buffer; i++) expect(await c.reactions.receive("chat", "peer", never(i))).toBe("waiting");
    // The sender's room is full.
    expect(await c.reactions.receive("chat", "peer", never(REACTION_LIMITS.buffer))).toBe("dropped");
    await c.pass(MIN);
    c.step(-H);
    // Looked at right after the step (the contact's next reaction asks the same): it ends five minutes from now at most.
    expect(c.reactions.waits("chat", "peer", never(0))).toBe(true);
    await c.pass(REACTION_LIMITS.bufferMs - 1);
    expect(c.reactions.waits("chat", "peer", never(0))).toBe(true);
    await c.pass(1);
    expect(c.reactions.waits("chat", "peer", never(0))).toBe(false);
    expect(await c.reactions.receive("chat", "peer", never(REACTION_LIMITS.buffer + 1))).toBe("waiting");
  });
});
