// covers: chat.order, chat.paired.send, chat.paired.receipts
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotSent, Outbox, type Resender } from "../src/engine/outbox";
import type { StoredMessage } from "../src/shared/types";

/**
 * A bot that asks a CLI daemon for a few hundred texts at once. Each text's turn in the chat's outbox read every row
 * the outbox held (the texts still awaiting a receipt, and every text asked for after it), and while the contact's
 * windows were full each one walked every text waiting before it again: about n² row reads and checks for n texts, all
 * in one chain of microtasks on a store that answers at once, which held the daemon's thread for seconds (a call on it
 * went silent). Counted here in rows read and checks made, never in milliseconds.
 */
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Delivery = NonNullable<StoredMessage["delivery"]>;
const wire = (i: number) => `b${String(i).padStart(21, "0")}`;
const PACED = "Your contact takes a limited number of texts at a time.";

/** What an outbox does, counted: rows read (one by one or in one go), whole-chat reads, and looks at one message. */
function counting() {
  const counts = { rows: 0, whole: 0, attempt: 0, waitsOn: 0 };
  // The counts of the chat made last: a second spy on the same method would call itself.
  vi.restoreAllMocks();
  const proto = Outbox.prototype as unknown as Record<"attempt" | "waitsOn", (...args: unknown[]) => unknown>;
  for (const name of ["attempt", "waitsOn"] as const) {
    const original = proto[name];
    vi.spyOn(proto, name).mockImplementation(function (this: unknown, ...args: unknown[]) { counts[name]++; return original.apply(this, args); });
  }
  return counts;
}

/**
 * A chat on a store that answers in a microtask, as the CLI's does. `room`: the texts the contact's windows take before
 * the link refuses one (`NotSent`, as `MESSAGE_PACED`); `receiptMs`: when each receipt comes (none: never).
 */
function chat({ room = Infinity, receiptMs = 1 as number | null, fail = new Set<string>(), policy = {}, stopAt = 0 } = {}) {
  const rows = new Map<string, StoredMessage>();
  const counts = counting();
  const store = {
    read: async () => { counts.whole++; return [...rows.values()].map(row => ({ ...row })); },
    get: async (id: string) => { counts.rows++; const row = rows.get(id); return row && { ...row }; },
    getMany: async (ids: string[]) => { counts.rows += ids.length; return ids.map(id => { const row = rows.get(id); return row && { ...row }; }); },
    update: async (id: string, delivery: Delivery, error?: string, extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>) => {
      const row = rows.get(id);
      if (row && row.delivery !== "delivered") Object.assign(row, extra, { delivery, deliveryError: error });
    },
  };
  const room$ = { left: room };
  const arrived: string[] = [], stopped: Promise<void>[] = [];
  const resender: Resender = { ready: () => room$.left > 0, via: () => "datalink" };
  const make = () => new Outbox(store, async message => {
    if (fail.has(message.text)) return "The link refused it.";
    if (room$.left <= 0) return new NotSent(PACED, PACED);
    room$.left--;
    arrived.push(message.text);
    // The daemon stops as this text goes.
    if (arrived.length === stopAt) stopped.push(box.stop());
    if (receiptMs !== null) setTimeout(() => void box.received(message.wireId!), receiptMs);
    return null;
  }, 60_000, undefined, { resender, policy });
  let box = make();
  /** Text `i`, asked for as the engine does: its row is being stored as it is handed over. */
  const send = (i: number, { stored = Promise.resolve() } = {}) => {
    const id = `me_${wire(i)}`;
    rows.set(id, { linkId: "burst", id, wireId: wire(i), text: `m${i}`, sender: "me", timestamp: 1_000 + i, via: "datalink", delivery: "sending" });
    return box.transmit(id, { storing: stored.then(() => {}) });
  };
  const restart = () => { box = make(); return box; };
  return { rows, counts, arrived, stopped, room: room$, send, restart, get box() { return box; } };
}

/** `n` texts asked for at once, on fake timers, run to the end; what it cost. */
async function burst(n: number, options: Parameters<typeof chat>[0] = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const c = chat(options);
  await c.box.recover([]);
  const sends = Array.from({ length: n }, (_, i) => c.send(i));
  await vi.advanceTimersByTimeAsync(1_000);
  await Promise.all(sends);
  const counts = { ...c.counts };
  vi.restoreAllMocks();
  return { ...c, counts };
}

const texts = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `m${from + i}`);

describe("a burst of texts in one chat", () => {
  it("reads about one row per text, not every row the outbox holds per text", async () => {
    const small = await burst(100), large = await burst(400);
    for (const c of [small, large]) {
      expect(c.arrived, "all of them, oldest first").toEqual(texts(0, c.rows.size));
      expect([...c.rows.values()].every(row => row.delivery === "delivered")).toBe(true);
      await c.box.stop();
    }
    expect(large.counts.whole).toBe(0);
    // Each text read every text asked for after it and every one still awaiting a receipt: 160,000 rows for 400.
    expect(large.counts.rows, "rows read for 400 texts").toBeLessThanOrEqual(4 * small.counts.rows * 1.5);
    expect(large.counts.rows, "rows read for 400 texts").toBeLessThanOrEqual(400 * 4);
  }, 20_000);

  it("with no receipt back during it, still reads about one row per text", async () => {
    const small = await burst(100, { receiptMs: null }), large = await burst(400, { receiptMs: null });
    expect(large.arrived).toEqual(texts(0, 400));
    expect(large.counts.rows, "rows read for 400 texts").toBeLessThanOrEqual(4 * small.counts.rows * 1.5);
    expect(large.counts.rows, "rows read for 400 texts").toBeLessThanOrEqual(400 * 4);
    await small.box.stop();
    await large.box.stop();
  }, 20_000);

  it("past the contact's windows, the texts that wait cost about one check each, and go in order once there is room", async () => {
    const small = await burst(100, { room: 50 }), large = await burst(400, { room: 200 });
    for (const [c, half] of [[small, 50], [large, 200]] as const) {
      expect(c.arrived, "the ones the windows took, oldest first").toEqual(texts(0, half));
      const waiting = [...c.rows.values()].slice(half);
      expect(waiting.every(row => row.delivery === "waiting"), "the others wait in their place").toBe(true);
      expect(waiting[0].deliveryError).toBe(PACED);
    }
    // Each text past the windows walked every text waiting before it again: about 60,000 checks for 400.
    for (const name of ["rows", "attempt", "waitsOn"] as const) {
      expect(large.counts[name], `${name} for 400 texts`).toBeLessThanOrEqual(4 * Math.max(small.counts[name], 1) * 1.5);
    }
    expect(large.counts.attempt, "looks at one waiting text, for 200 of them").toBeLessThanOrEqual(200 * 3);
    // The contact takes more: the link says so (`onTextRoom`), and the look then sends them all, oldest first.
    large.room.left = Infinity;
    const look = large.box.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await look;
    expect(large.arrived).toEqual(texts(0, 400));
    expect([...large.rows.values()].every(row => row.delivery === "delivered")).toBe(true);
    await small.box.stop();
    await large.box.stop();
  }, 20_000);

  it("gives the event loop a turn while it goes: a timer due at its start fires before its end", async () => {
    for (const room of [Infinity, 0]) {
      // Room: each text is handed to the link. None: past the first, each waits in its place and nothing is sent.
      const c = chat({ room });
      await c.box.recover([]);
      let fired = false, firedBeforeEnd = false;
      setTimeout(() => { fired = true; }, 0);
      const sends = Array.from({ length: 400 }, (_, i) => c.send(i));
      await Promise.all(sends).then(() => { firedBeforeEnd = fired; });
      expect(firedBeforeEnd, `a timer ran during the burst, room ${room}`).toBe(true);
      expect(c.arrived).toEqual(room ? texts(0, 400) : []);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect([...c.rows.values()].every(row => row.delivery === (room ? "delivered" : "waiting"))).toBe(true);
      await c.box.stop();
    }
  }, 20_000);

  it("the look that sends a few hundred texts that waited gives the event loop a turn while it goes", async () => {
    const c = chat({ receiptMs: null });
    for (let i = 0; i < 400; i++) {
      const id = `me_${wire(i)}`;
      c.rows.set(id, { linkId: "burst", id, wireId: wire(i), text: `m${i}`, sender: "me", timestamp: 1_000 + i, via: "datalink", delivery: "queued" });
    }
    await c.box.recover([...c.rows.values()].map(row => ({ ...row })));
    let fired = false, firedBeforeEnd = false;
    setTimeout(() => { fired = true; }, 0);
    await c.box.flush({ reopened: true }).then(() => { firedBeforeEnd = fired; });
    expect(firedBeforeEnd, "a timer ran during the look").toBe(true);
    expect(c.arrived).toEqual(texts(0, 400));
    await c.box.stop();
  }, 20_000);

  it("a text the link refuses mid-burst is the only one marked failed", async () => {
    const c = await burst(200, { fail: new Set(["m77"]), policy: { maxAttempts: 1 } });
    expect(c.arrived).toEqual(texts(0, 200).filter(text => text !== "m77"));
    const failed = [...c.rows.values()].filter(row => row.delivery === "failed");
    expect(failed.map(row => row.text)).toEqual(["m77"]);
    expect(failed[0].deliveryError).toContain("The link refused it.");
    expect([...c.rows.values()].filter(row => row.delivery === "delivered")).toHaveLength(199);
    await c.box.stop();
  }, 20_000);

  it("a daemon stopped mid-burst sends the rest at its next start, oldest first", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    // Stopped as its 60th text goes, before any receipt came.
    const c = chat({ receiptMs: null, stopAt: 60 });
    await c.box.recover([]);
    const sends = Array.from({ length: 200 }, (_, i) => c.send(i));
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([...sends, ...c.stopped]);
    expect(c.arrived, "nothing goes after the stop").toEqual(texts(0, 60));
    expect([...c.rows.values()].some(row => row.delivery === "delivered" || row.delivery === "failed")).toBe(false);
    // The next start reads the chat and sends again what is not confirmed, under the same ids, oldest first.
    const again = c.restart();
    await again.recover([...c.rows.values()].map(row => ({ ...row })));
    const opened = again.flush({ reopened: true });
    await vi.advanceTimersByTimeAsync(1_000);
    await opened;
    expect(c.arrived.slice(60), "everything not confirmed, oldest first").toEqual(texts(0, 200));
    expect([...c.rows.values()].every(row => row.delivery === "sent")).toBe(true);
    await again.stop();
  }, 20_000);

  it("a text whose row was stored after later ones' still goes before them", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const c = chat();
    await c.box.recover([]);
    let late!: () => void;
    const held = new Promise<void>(resolve => { late = resolve; });
    // The writes of texts 10 and 39 are slow: their turns come after the ones asked for after them.
    const sends = Array.from({ length: 40 }, (_, i) => c.send(i, i === 10 || i === 39 ? { stored: held } : {}));
    await vi.advanceTimersByTimeAsync(100);
    expect(c.arrived).toEqual(texts(0, 39));
    // One more, asked for alone while text 39 is still being stored.
    const last = c.send(40);
    await vi.advanceTimersByTimeAsync(100);
    late();
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([...sends, last]);
    expect(c.arrived).toEqual(texts(0, 41));
    await c.box.stop();
  }, 20_000);

  it("on a store that reads rows only one by one, reads the chat's history once for a burst, not once per text", async () => {
    const rows = new Map<string, StoredMessage>(), sent: string[] = [];
    const counts = { whole: 0, gets: 0 };
    const store = {
      read: async () => { counts.whole++; return [...rows.values()].map(row => ({ ...row })); },
      get: async (id: string) => { counts.gets++; const row = rows.get(id); return row && { ...row }; },
      update: async (id: string, delivery: Delivery, error?: string, extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>) => {
        const row = rows.get(id);
        if (row && row.delivery !== "delivered") Object.assign(row, extra, { delivery, deliveryError: error });
      },
    };
    const box = new Outbox(store, async m => { sent.push(m.text); return null; }, 60_000);
    await box.recover([]);
    const add = (i: number) => {
      const id = `me_${wire(i)}`;
      rows.set(id, { linkId: "burst", id, wireId: wire(i), text: `m${i}`, sender: "me", timestamp: 1_000 + i, via: "datalink", delivery: "sending" });
      return id;
    };
    // Thirty asked for while their rows are still being written: more than a look reads one by one.
    let stored!: () => void;
    const storing = new Promise<void>(resolve => { stored = resolve; });
    const sends = Array.from({ length: 30 }, (_, i) => box.transmit(add(i), { storing }));
    stored();
    await Promise.all(sends);
    expect(sent).toEqual(texts(0, 30));
    // Each text read the whole chat: 30 reads.
    expect(counts.whole, "whole-chat reads for 30 texts").toBeLessThanOrEqual(2);
    expect(counts.gets, "rows read one by one for 30 texts").toBeLessThanOrEqual(30 * 3);
    await box.stop();
  });

  it("a text sent on the DHT and awaiting its receipt goes again on the live link before a new one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    let path: "pkarr" | "datalink" = "pkarr";
    const rows = new Map<string, StoredMessage>(), sent: string[] = [];
    const store = {
      read: async () => [...rows.values()].map(row => ({ ...row })),
      get: async (id: string) => { const row = rows.get(id); return row && { ...row }; },
      getMany: async (ids: string[]) => ids.map(id => { const row = rows.get(id); return row && { ...row }; }),
      update: async (id: string, delivery: Delivery, error?: string, extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>) => {
        const row = rows.get(id);
        if (row && row.delivery !== "delivered") Object.assign(row, extra, { delivery, deliveryError: error });
      },
    };
    const box = new Outbox(store, async m => { sent.push(`${m.text}@${m.via}`); return null; }, 600_000, undefined,
      { resender: { ready: () => true, via: () => path } });
    await box.recover([]);
    const add = (i: number) => {
      const id = `me_${wire(i)}`;
      rows.set(id, { linkId: "burst", id, wireId: wire(i), text: `m${i}`, sender: "me", timestamp: 1_000 + i, via: path, delivery: "sending" });
      return id;
    };
    await Promise.all([0, 1, 2].map(i => box.transmit(add(i))));
    // The chat goes live; the link's opening look has not come yet when the next text is asked for.
    path = "datalink";
    await Promise.all([3, 4].map(i => box.transmit(add(i))));
    expect(sent).toEqual(["m0@pkarr", "m1@pkarr", "m2@pkarr", "m0@datalink", "m1@datalink", "m2@datalink", "m3@datalink", "m4@datalink"]);
    await box.stop();
  });
});
