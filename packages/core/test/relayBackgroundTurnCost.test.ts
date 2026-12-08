import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayTransport } from "../src/relay";

// covers: core.relay-client

/**
 * Each background read the relays' budget held back counted the keys ahead of it in turn by walking every key's turn:
 * with 2,000 chats whose contacts were away, ~4,000 held reads a minute each walked ~2,000 turns, half of an idle CLI
 * daemon's CPU (bug hunt, 2026-12-08), growing with the square of the chats. The turns are kept in order now, and a
 * held read looks only at the keys ahead of it, up to the most its wait can grow (`BACKGROUND_TURN_MAX_MS`).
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
  backgroundTurnIn(key: string, who: Asker, now: number): number;
};

const asker = (over: Partial<Asker> = {}): Asker => ({
  background: true, group: false, urgent: false, door: false, write: false, signal: false, watch: false, watchWrite: false, departed: false, resume: false, back: false, ...over,
});

const inside = () => new RelayTransport({ relays: ["https://a.test", "https://b.test"], log: () => {} }) as unknown as Inside;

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

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => void vi.useRealTimers());

describe("relay transport: a held background read's turn", () => {
  it("does not walk every key's turn for each held read of 2,000 chats", () => {
    const t = inside();
    const KEYS = 2_000, keys = Array.from({ length: KEYS }, (_, i) => `key${String(i).padStart(4, "0")}`);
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
});
