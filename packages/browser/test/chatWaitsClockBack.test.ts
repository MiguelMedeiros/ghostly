// covers: chat.edit.wire, chat.status-cards.wire, chat.paired.delete-message
import { afterEach, describe, expect, it, vi } from "vitest";
import { CARD_RESTORE_GAP_MS, EditQueue } from "../src/engine/edits";
import { RESEND_POLICY } from "../src/engine/outbox";
import { QUOTE_SWEEP_MS, QuoteSweeps } from "../src/engine/removals";
import { ChatOps } from "../src/engine/chatOps";
import { CARD_RESTORE_EVERY_MS } from "../src/engine/nodeTypes";
import { waitLeft } from "../src/engine/clockWait";
import type { StoredMessage } from "../src/shared/types";

/**
 * 1:1 chat waits that store a `Date.now()` and wait until it plus a gap: an edit said again, the quotes of a message
 * deleted for everyone, the look for cards to send again. After the device clock is
 * set back (an NTP step, a clock that ran ahead set right), each still goes on its own cadence, not the gap plus the
 * whole step; a clock set forward ends a wait early, never late. Each scenario runs with no step (the control), the
 * clock set back an hour, and set forward an hour, on fake timers.
 */

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-12-10T12:00:00Z");
/** How far the clock moves at the marked point: 0 for the control. */
type Step = number;
const STEPS = [["no step", 0], ["set back 1 h", -HOUR], ["set forward 1 h", HOUR]] as const;

afterEach(() => { vi.useRealTimers(); });

async function scenario<T>(step: Step, run: (move: () => void) => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  try { return await run(() => vi.setSystemTime(Date.now() + step)); } finally { vi.useRealTimers(); }
}

describe("waitLeft", () => {
  it("is what is left of the wait, 0 once over, and 0 for a start later than now", () => {
    expect(waitLeft(1_000, 500, 1_200)).toBe(300);
    expect(waitLeft(1_000, 500, 1_500)).toBe(0);
    expect(waitLeft(1_000, 500, 9_000)).toBe(0);
    expect(waitLeft(-Infinity, 500, 1_000)).toBe(0);
    // Stored before the clock went back an hour: over, not an hour and a half off.
    expect(waitLeft(T0, 500, T0 - HOUR)).toBe(0);
  });
});

describe("an edit said once with no confirmation (its frame lost)", () => {
  const row = (): StoredMessage => ({ id: "me_1", linkId: "l", sender: "me", text: "v2", timestamp: T0 - 60_000, via: "datalink", delivery: "delivered", wireId: "W".repeat(22), edit: { seq: 1, at: T0, history: [], pending: true } });

  async function sendsIn10Min(step: Step): Promise<number> {
    return scenario(step, async move => {
      const message = row(), sends: number[] = [];
      const queue = new EditQueue({ read: async () => [message], send: () => { sends.push(Date.now()); return null; }, ready: () => true, settle: async () => {}, receiptMs: 20_000 });
      await queue.flush();
      move();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      queue.stop();
      return sends.length;
    });
  }

  it("is said again on its usual cadence after the clock is set back an hour, as with no step", async () => {
    const control = await sendsIn10Min(0);
    // The first send, then 20 s, 35 s, 50 s, 80 s, 140 s, 320 s later (the receipt wait, then the backoff).
    expect(control).toBe(7);
    expect(await sendsIn10Min(-HOUR)).toBe(control);
  });

  it("set forward an hour, on the same cadence too", async () => {
    expect(await sendsIn10Min(HOUR)).toBe(7);
  });

  it("a card going again still waits its gap after the clock is set back, the next one is not held the whole step", async () => {
    for (const [, step] of STEPS) {
      const sends = await scenario(step, async move => {
        const cards = [1, 2].map(n => ({ ...row(), id: `me_${n}`, wireId: String(n).repeat(22), timestamp: T0 - n * 1_000, card: { kind: "task", id: `card-${n}` }, edit: { seq: 1, at: T0, history: [], pending: true as const, restore: true as const } }) as unknown as StoredMessage);
        const sent: string[] = [];
        const queue = new EditQueue({ read: async () => cards, send: (_edit, m) => { sent.push(m.id); return null; }, ready: () => true, settle: async () => {}, receiptMs: 20_000 });
        await queue.flush();
        const first = [...sent];
        move();
        await vi.advanceTimersByTimeAsync(CARD_RESTORE_GAP_MS - 1);
        const beforeGap = [...sent];
        await vi.advanceTimersByTimeAsync(1);
        queue.stop();
        return { first, beforeGap, atGap: [...new Set(sent)] };
      });
      expect(sends).toEqual({ first: ["me_1"], beforeGap: ["me_1"], atGap: ["me_1", "me_2"] });
    }
  });
});

describe("an edit not confirmed within the resend window", () => {
  const DAY = 24 * HOUR, WINDOW = RESEND_POLICY.windowMs;
  const row = (at = T0): StoredMessage => ({ id: "me_1", linkId: "l", sender: "me", text: "v2", timestamp: at - 60_000, via: "datalink", delivery: "delivered", wireId: "W".repeat(22), edit: { seq: 1, at, history: [], pending: true } });

  /** A queue on the default clocks, Date and performance faked: the contact away until `ready.now` is set. */
  function edits(message: StoredMessage) {
    const sent: number[] = [], settled: string[] = [], ready = { now: false };
    const queue = new EditQueue({ read: async () => [message], send: () => { sent.push(Date.now()); return null; }, ready: () => ready.now, settle: async id => { settled.push(id); message.edit = { ...message.edit!, pending: undefined }; }, receiptMs: 20_000 });
    return { queue, sent, settled, ready };
  }

  it("made just before the clock jumped ahead past the window, still goes, and is given up a window later", async () => {
    await scenario(0, async () => {
      const { queue, sent, settled, ready } = edits(row());
      vi.setSystemTime(Date.now() + WINDOW + DAY);
      ready.now = true;
      await queue.flush();
      expect([sent.length, settled]).toEqual([1, []]);
      ready.now = false;
      await vi.advanceTimersByTimeAsync(WINDOW);
      ready.now = true;
      await queue.flush();
      queue.stop();
      expect(settled).toEqual(["me_1"]);
    });
  });

  it("is given up a window after it was made when the clock was set back meanwhile, not the window plus the step", async () => {
    await scenario(0, async () => {
      const { queue, settled, ready } = edits(row());
      ready.now = true;
      await queue.flush();
      ready.now = false;
      vi.setSystemTime(Date.now() - 3 * DAY);
      await vi.advanceTimersByTimeAsync(WINDOW - 60_000);
      ready.now = true;
      await queue.flush();
      expect(settled).toEqual([]);
      ready.now = false;
      await vi.advanceTimersByTimeAsync(60_000);
      ready.now = true;
      await queue.flush();
      queue.stop();
      expect(settled).toEqual(["me_1"]);
    });
  });

  it("is given up a window after it was made when the clock was set back before the queue first looked at it", async () => {
    await scenario(0, async () => {
      const { queue, sent, settled, ready } = edits(row());
      await vi.advanceTimersByTimeAsync(DAY);
      vi.setSystemTime(Date.now() - 3 * DAY);
      ready.now = true;
      await queue.flush();
      expect([sent.length, settled]).toEqual([1, []]);
      ready.now = false;
      await vi.advanceTimersByTimeAsync(WINDOW - DAY - 60_000);
      ready.now = true;
      await queue.flush();
      expect(settled).toEqual([]);
      ready.now = false;
      await vi.advanceTimersByTimeAsync(60_000);
      ready.now = true;
      await queue.flush();
      queue.stop();
      expect(settled).toEqual(["me_1"]);
    });
  });

  for (const [name, back] of [["3 days", 3 * DAY], ["a window and a day", WINDOW + DAY]] as const) {
    it(`made after the clock was set back ${name} in this session, goes, and is given up a window after it was made`, async () => {
      await scenario(0, async () => {
        const message = row(), { queue, sent, settled, ready } = edits(message);
        message.edit = { ...message.edit!, pending: undefined };
        await queue.flush();
        vi.setSystemTime(Date.now() - back);
        await vi.advanceTimersByTimeAsync(HOUR);
        Object.assign(message, row(Date.now()));
        queue.edited(message.id, message.edit!.at);
        ready.now = true;
        await queue.flush();
        expect([sent.length, settled]).toEqual([1, []]);
        ready.now = false;
        await vi.advanceTimersByTimeAsync(WINDOW - 60_000);
        ready.now = true;
        await queue.flush();
        expect(settled).toEqual([]);
        ready.now = false;
        await vi.advanceTimersByTimeAsync(60_000);
        ready.now = true;
        await queue.flush();
        queue.stop();
        expect(settled).toEqual(["me_1"]);
      });
    });
  }

  for (const [name, step] of [["jumped a window and a day ahead", WINDOW + DAY], ["set back 3 days", -3 * DAY]] as const) {
    it(`told again (a delete here, a card look) after the clock ${name}, is still given up a window after it was made`, async () => {
      await scenario(0, async () => {
        const message = row(), { queue, sent, settled, ready } = edits(message);
        queue.edited(message.id, message.edit!.at);
        await vi.advanceTimersByTimeAsync(DAY);
        vi.setSystemTime(Date.now() + step);
        queue.edited(message.id);
        ready.now = true;
        await queue.flush();
        expect([sent.length, settled]).toEqual([1, []]);
        ready.now = false;
        await vi.advanceTimersByTimeAsync(WINDOW - DAY - 60_000);
        ready.now = true;
        await queue.flush();
        expect(settled).toEqual([]);
        ready.now = false;
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        ready.now = true;
        await queue.flush();
        queue.stop();
        expect(settled).toEqual(["me_1"]);
      });
    });
  }

  it("one made longer ago than the window is given up at once, the clock not stepped", async () => {
    await scenario(0, async () => {
      const { queue, sent, settled, ready } = edits(row(T0 - WINDOW - 1));
      ready.now = true;
      await queue.flush();
      queue.stop();
      expect([sent, settled]).toEqual([[], ["me_1"]]);
    });
  });
});

describe("the quotes of a message deleted for everyone", () => {
  async function sweeps(step: Step) {
    return scenario(step, async move => {
      const swept: string[][] = [];
      const quotes = new QuoteSweeps(async (_chat, removed) => { swept.push([...removed.keys()]); });
      quotes.add("l", "m1", undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      move();
      quotes.add("l", "m2", undefined);
      await vi.advanceTimersByTimeAsync(0);
      const after2 = swept.map(ids => ids.join());
      // One more right after it waits the sweep's gap, as with no step.
      quotes.add("l", "m3", undefined);
      await vi.advanceTimersByTimeAsync(QUOTE_SWEEP_MS - 1);
      const beforeGap = swept.map(ids => ids.join());
      await vi.advanceTimersByTimeAsync(1);
      const atGap = swept.map(ids => ids.join());
      await quotes.stop();
      return { after2, beforeGap, atGap };
    });
  }

  for (const [name, step] of STEPS) {
    it(`are swept at once, then one sweep per gap, the clock ${name}`, async () => {
      expect(await sweeps(step)).toEqual({ after2: ["m1", "m2"], beforeGap: ["m1", "m2"], atGap: ["m1", "m2", "m3"] });
    });
  }
});

describe("the look for cards to send again", () => {
  async function looks(step: Step) {
    return scenario(step, async move => {
      let count = 0;
      const restoreCardsSoon = (ChatOps.prototype as unknown as { restoreCardsSoon(this: unknown, linkId: string): void }).restoreCardsSoon;
      const ops = {
        cardRestores: new Map(),
        node: { editsFor: () => ({ flush: async () => {} }), restoreCards: async () => { count++; } },
        restoreCardsSoon(linkId: string) { restoreCardsSoon.call(this, linkId); },
      };
      ops.restoreCardsSoon("l");
      await vi.advanceTimersByTimeAsync(1_000);
      move();
      ops.restoreCardsSoon("l");
      await vi.advanceTimersByTimeAsync(0);
      const after2 = count;
      ops.restoreCardsSoon("l");
      await vi.advanceTimersByTimeAsync(CARD_RESTORE_EVERY_MS - 1);
      const beforeGap = count;
      await vi.advanceTimersByTimeAsync(1);
      const atGap = count;
      for (const state of ops.cardRestores.values()) clearTimeout((state as { timer?: ReturnType<typeof setTimeout> }).timer);
      return { after2, beforeGap, atGap };
    });
  }

  it("runs at once after the clock is set back an hour, then keeps its gap", async () => {
    expect(await looks(-HOUR)).toEqual({ after2: 2, beforeGap: 2, atGap: 3 });
  });

  it("with no step, the second waits the gap", async () => {
    // The second ask 1 s after the first waits the rest of the gap; the third shares it.
    expect(await looks(0)).toEqual({ after2: 1, beforeGap: 2, atGap: 2 });
  });

  it("set forward an hour, the gap is over at once", async () => {
    expect(await looks(HOUR)).toEqual({ after2: 2, beforeGap: 2, atGap: 3 });
  });
});
