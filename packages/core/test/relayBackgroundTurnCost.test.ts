import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayTransport } from "../src/relay";

// covers: core.relay-client

/**
 * Each background read the relays' budget held back counted the keys ahead of it in turn by walking every key's turn:
 * with 2,000 chats whose contacts were away, ~4,000 held reads a minute each walked ~2,000 turns, half of an idle CLI
 * daemon's CPU (bug hunt, 2026-12-08), growing with the square of the chats. The turns are kept in order now, as they
 * change, and a held read looks only at the keys ahead of it, up to the most its wait can grow (`BACKGROUND_TURN_MAX_MS`).
 */

const NOW = 1_800_000_000_000;
type Asker = Record<"background" | "group" | "urgent" | "door" | "write" | "signal" | "watch" | "watchWrite" | "departed" | "resume" | "back", boolean>;
type Turn = { servedAt: number; askedAt: number; waiting: boolean; who: Asker };
type Inside = {
  keyTurns: Map<string, Turn>;
  heldBack: Map<string, { until: number; times: number; since: number }>;
  relays: string[];
  backgroundPerMinute: number;
  limitOf(relay: string): number;
  turnAsked(key: string, who: Asker, now: number): void;
  heldBackUntil(key: string, until: number): void;
  answeredRead(key: string): void;
  markBatchTurnsServed(active: Map<string, { who: Asker }[]>, now: number): void;
  take(relay: string, who: Asker, key: string, refunds?: (() => void)[]): boolean;
  backgroundTurnIn(key: string, who: Asker, now: number): number;
  keyOrder: { never: unknown[]; read: unknown[] };
  keyPlace: Map<string, unknown>;
  heldOrder: { places: unknown[] };
  heldPlace: Map<string, unknown>;
};

const asker = (over: Partial<Asker> = {}): Asker => ({
  background: true, group: false, urgent: false, door: false, write: false, signal: false, watch: false, watchWrite: false, departed: false, resume: false, back: false, ...over,
});

const RELAYS = ["https://a.test", "https://b.test"];
const inside = () => new RelayTransport({ relays: RELAYS, log: () => {} }) as unknown as Inside;

/** The turn a held background read waits for, counted as before: every key's turn walked. */
function walkedTurnIn(t: Inside, key: string, now: number): number {
  const mine = t.keyTurns.get(key);
  if (!mine) return 0;
  const since = (k: string) => t.heldBack.get(k)?.since ?? now;
  const mineSince = since(key);
  let ahead = 0, read = 0;
  for (const [other, turn] of t.keyTurns) {
    if (other !== key && turn.who.background && now - turn.servedAt < 60_000) read++;
    if (other === key || !turn.waiting || !turn.who.background || now - Math.max(turn.askedAt, turn.servedAt) >= 60_000) continue;
    if (turn.servedAt < mine.servedAt || (turn.servedAt === mine.servedAt && (since(other) < mineSince || (since(other) === mineSince && other < key)))) ahead++;
  }
  if (ahead === 0) return 0;
  const perMinute = t.relays.reduce((sum, relay) => sum + Math.min(t.backgroundPerMinute, Math.ceil(t.limitOf(relay) * 2 / 3)), 0);
  return Math.min(15_000, Math.ceil(ahead * 60_000 / Math.max(1, perMinute, read)));
}

/** Counts the turns looked at: walked, or looked up by key. */
function counted(turns: Map<string, Turn>): { looked: () => number } {
  let looked = 0;
  const walk = turns[Symbol.iterator].bind(turns), get = turns.get.bind(turns);
  (turns as { [Symbol.iterator]: () => Iterator<[string, Turn]> })[Symbol.iterator] = function* () { for (const entry of walk()) { looked++; yield entry; } };
  turns.get = (key: string) => { looked++; return get(key); };
  return { looked: () => looked };
}

/** Each held read's turn, as the walk counts it, and the turns looked at for it. */
function heldReads(t: Inside) {
  const turns = counted(t.keyTurns);
  let looked = 0, reads = 0;
  return {
    held(key: string, now: number) {
      const before = turns.looked(), got = t.backgroundTurnIn(key, asker(), now);
      looked += turns.looked() - before;
      reads++;
      expect(got, key).toBe(walkedTurnIn(t, key, now));
    },
    perRead: () => looked / reads,
  };
}

const keysOf = (n: number) => Array.from({ length: n }, (_, i) => `key${String(i).padStart(4, "0")}`);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => void vi.useRealTimers());

describe("relay transport: a held background read's turn", () => {
  it("does not walk every key's turn for each held read of 2,000 chats", () => {
    const t = inside();
    const KEYS = 2_000, keys = keysOf(KEYS);
    // Every chat asked; a few hundred were held back before, and 30 were read in the last minute.
    for (const key of keys) t.turnAsked(key, asker(), NOW - 30_000);
    for (const key of keys.slice(0, 400)) t.heldBackUntil(key, NOW);
    vi.setSystemTime(NOW - 20_000);
    for (const key of keys.slice(1_970)) t.markBatchTurnsServed(new Map([[key, [{ who: asker() }]]]), NOW - 20_000);
    vi.setSystemTime(NOW);
    for (const key of keys) t.turnAsked(key, asker(), NOW);
    const walked = keys.map((key) => walkedTurnIn(t, key, NOW));
    const turns = counted(t.keyTurns);
    // Each chat's poll held back once.
    expect(keys.map((key) => t.backgroundTurnIn(key, asker(), NOW))).toEqual(walked);
    // Before: 4 million turns looked at (each of the 2,000 reads walked all 2,000). Now about 50 a read: the 30 read in
    // the last minute and the ones ahead, up to the wait's cap, whatever the chats.
    expect(turns.looked()).toBeLessThan(60 * KEYS);
  });

  it("does not look at every key's turn for each held read as 2,000 chats start, one after the other", () => {
    const t = inside(), reads = heldReads(t);
    let now = NOW;
    // Each chat's first poll asks, is held back, and the next one asks: every one a key new to the turns.
    for (const key of keysOf(2_000)) {
      vi.setSystemTime((now += 5));
      t.turnAsked(key, asker(), now);
      reads.held(key, now);
      t.heldBackUntil(key, now + 1_000);
    }
    // Walked, or sorted again for each new key: ~1,000 turns a read, half the chats on average.
    expect(reads.perRead()).toBeLessThan(60);
  });

  it("does not look at every key's turn for each held read of 2,000 chats read every 90 s", () => {
    const t = inside(), reads = heldReads(t), keys = keysOf(2_000), waiting: string[] = [];
    let now = NOW;
    // Each chat asks every 90 s, so its turn lapsed (over a minute) and is new each time; the relays read 40 a minute,
    // the one held back longest first.
    for (let step = 0; step < 4_000; step++) {
      vi.setSystemTime((now += 45));
      const key = keys[step % keys.length]!;
      t.turnAsked(key, asker(), now);
      reads.held(key, now);
      t.heldBackUntil(key, now + 1_000);
      if (!waiting.includes(key)) waiting.push(key);
      if (step % 33 === 0 && waiting.length > 0) {
        const served = waiting.shift()!;
        t.markBatchTurnsServed(new Map([[served, [{ who: asker() }]]]), now);
        t.answeredRead(served);
      }
    }
    // Walked, or sorted again for each turn that came back: ~1,100 turns a read.
    expect(reads.perRead()).toBeLessThan(60);
  });

  it("keeps the keys' order within its turns for a day of 50 chats read every 30 s, no background read held back", () => {
    const t = inside(), keys = keysOf(50);
    let now = NOW;
    // Each chat's read asks and is read at once (a chat's own read, and a background one the budget has room for); a
    // chat's read now and then held back and answered. Places were dropped only when a held background read counted.
    for (let step = 0; step < 2 * 60 * 24; step++) {
      vi.setSystemTime((now += 30_000));
      for (const key of keys) {
        const who = asker({ background: step % 2 === 0 });
        t.turnAsked(key, who, now);
        if (!who.background && step % 4 === 1) t.heldBackUntil(key, now + 1_000);
        t.markBatchTurnsServed(new Map([[key, [{ who }]]]), now);
        t.answeredRead(key);
      }
      // Within twice the turns (or keys held back) when a place was added, and 64.
      expect(t.keyOrder.never.length + t.keyOrder.read.length, `step ${step}`).toBeLessThanOrEqual(2 * keys.length + 64);
      expect(t.heldOrder.places.length, `step ${step}`).toBeLessThanOrEqual(2 * keys.length + 64);
    }
    // Before: 144,050 places in the keys' order and 36,000 held for 50 keys after a day, growing.
    expect(t.keyPlace.size).toBeLessThanOrEqual(keys.length);
    expect(t.heldPlace.size).toBeLessThanOrEqual(keys.length);
  });

  it("is the turn the walk of every key counted, as turns are asked, held, read and the clock moves", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const t = inside();
    const keys = Array.from({ length: 60 }, (_, i) => `k${i % 7}${i}`);
    let now = NOW;
    for (let step = 0; step < 1_500; step++) {
      // Mostly the same millisecond or a few seconds on; now and then over a minute on, or the clock set back.
      const r = random();
      now += r < 0.3 ? 0 : r < 0.95 ? Math.floor(random() * 3_000) : r < 0.98 ? 61_000 : -Math.floor(random() * 120_000);
      vi.setSystemTime(now);
      const key = keys[Math.floor(random() * keys.length)]!, who = asker({ background: random() < 0.8 });
      const op = random();
      if (op < 0.45) t.turnAsked(key, who, now);
      else if (op < 0.7) t.heldBackUntil(key, now + 1_000);
      else if (op < 0.85) t.markBatchTurnsServed(new Map([[key, [{ who }]]]), now);
      else t.answeredRead(key);
      for (const other of keys) expect(t.backgroundTurnIn(other, asker(), now), `step ${step}, ${other}`).toBe(walkedTurnIn(t, other, now));
    }
  });

  it("is the turn the walk counted, with 700 keys, refunds run later, batches read in the same millisecond and reads past the share", () => {
    let seed = 11;
    const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const t = inside();
    const keys = Array.from({ length: 700 }, (_, i) => `k${i % 13}${i}`);
    const askers = [asker(), asker(), asker(), asker({ background: false }), asker({ door: true }), asker({ background: false, group: true }), asker({ background: false, signal: true })];
    const refunds: (() => void)[][] = [];
    let now = NOW;
    for (let step = 0; step < 3_000; step++) {
      // Mostly the same millisecond or a few seconds on; now and then over a minute on, or the clock set back by up to
      // two minutes or by an hour (then pruned on the next ask).
      const r = random();
      now += r < 0.3 ? 0 : r < 0.94 ? Math.floor(random() * 3_000) : r < 0.97 ? 61_000 : r < 0.99 ? -Math.floor(random() * 120_000) : -3_600_000;
      vi.setSystemTime(now);
      const key = pick(keys), who = pick(askers), op = random();
      if (op < 0.35) t.turnAsked(key, who, now);
      // Up to 40 keys held back at once: past the 512 kept, the ones held back first are let go.
      else if (op < 0.5) for (let i = Math.floor(random() * 40); i >= 0; i--) t.heldBackUntil(i === 0 ? key : pick(keys), now + 1_000);
      // Several keys read in one batch, in the same millisecond: past the background share in a minute of them.
      else if (op < 0.6) t.markBatchTurnsServed(new Map(Array.from({ length: 1 + Math.floor(random() * 30) }, () => [pick(keys), [{ who: pick(askers) }]])), now);
      else if (op < 0.75) {
        const given: (() => void)[] = [];
        if (t.take(pick(RELAYS), who, key, given)) refunds.push(given);
      } else if (op < 0.85 && refunds.length > 0) for (const refund of refunds.splice(Math.floor(random() * refunds.length), 1)[0]!) refund();
      else t.answeredRead(key);
      const looked = step % 300 === 0 ? keys : Array.from({ length: 10 }, () => pick(keys));
      for (const other of looked) expect(t.backgroundTurnIn(other, asker(), now), `step ${step}, ${other}`).toBe(walkedTurnIn(t, other, now));
    }
  });
});
