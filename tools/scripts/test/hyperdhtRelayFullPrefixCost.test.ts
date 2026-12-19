import { expect, it } from "vitest";
import { prefixKey, prefixShares, prefixesOf } from "../../../infra/services/hyperdht-relay/relay.mjs";

// covers: transport.hyperdht-relay

/**
 * On a full relay every upgrade looks for the prefix holding the most, refused ones too: the counts per /48 and /56
 * are kept as clients come and go, so that look costs about what the per-/64 one did, and finds what grouping every
 * holder anew does.
 */

type Held = Map<object, () => void>;

/** One client more in `perAddress` and `shares`. */
function add(perAddress: Map<string, Held>, shares: ReturnType<typeof prefixShares>, key: string) {
  if (!perAddress.has(key)) perAddress.set(key, new Map());
  const held = perAddress.get(key)!;
  held.set({}, () => {});
  shares.gain(prefixesOf(key), held);
}

/** A full relay of 32 /48s × 16 /64s, or of one /48 holding all 512 over its /64s (256 of them in one /56). */
function full(spread: boolean) {
  const perAddress = new Map<string, Held>();
  const shares = prefixShares();
  for (let i = 0; i < 512; i++) {
    add(perAddress, shares, spread ? `2001:db8:${(i >> 4).toString(16)}:${((i & 15) + 1).toString(16)}::/64` : `2001:db8:77:${(i + 1).toString(16)}::/64`);
  }
  return { perAddress, shares };
}

/** The per-/64 look: the address holding the most, if it would still hold more than the newcomer's after. */
function perSixtyFour(perAddress: Map<string, Held>, key: string) {
  const own = perAddress.get(key)?.size ?? 0;
  let most: Held | null = null;
  for (const held of perAddress.values()) if (!most || held.size > most.size) most = held;
  return !most || most.size <= own + 1 ? null : most;
}

/**
 * The same look by /48, /56 and /64, grouping every holder anew at each width: null, or how many the /64 to take from
 * may hold (any of the prefixes holding the most, which one first depends on the order they came in).
 */
function regrouped(perAddress: Map<string, Held>, key: string) {
  let inside = [...perAddress];
  for (const bits of [48, 56, 64]) {
    const groups = new Map<string, { size: number; keys: [string, Held][] }>();
    for (const [holder, held] of inside) {
      const prefix = prefixKey(holder, bits);
      const group = groups.get(prefix) ?? { size: 0, keys: [] };
      group.size += held.size;
      group.keys.push([holder, held]);
      groups.set(prefix, group);
    }
    const own = groups.get(prefixKey(key, bits));
    let most: { size: number; keys: [string, Held][] } | null = null;
    for (const group of groups.values()) if (!most || group.size > most.size) most = group;
    if (most && most.size > (own?.size ?? 0) + 1) {
      const top = most.size;
      const tied = [...groups.values()].filter(group => group.size === top);
      return tied.map(group => Math.max(...group.keys.map(([, held]) => held.size)));
    }
    inside = own?.keys ?? [];
  }
  return null;
}

/** The fastest of a few rounds of `calls` calls, in ms. */
function timed(calls: number, call: () => unknown) {
  for (let i = 0; i < calls; i++) call();
  let best = Infinity;
  for (let round = 0; round < 7; round++) {
    const start = performance.now();
    for (let i = 0; i < calls; i++) call();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

it("finds what grouping every holder anew finds, as clients come and go", () => {
  // A small space, so prefixes collide at every width: 2 /48s, 3 /56s in each, 3 /64s in each, and two IPv4 addresses.
  const keys = [0x77, 0x78].flatMap(a => [0x0, 0x100, 0x200].flatMap(b => [1, 2, 3].map(c => `2001:db8:${a.toString(16)}:${(b + c).toString(16)}::/64`)));
  keys.push("198.51.100.7", "203.0.113.9");
  let seed = 1;
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const perAddress = new Map<string, Held>();
  const shares = prefixShares();
  for (let step = 0; step < 4000; step++) {
    const key = keys[random(keys.length)];
    const held = perAddress.get(key);
    if (held && random(2)) {
      held.delete(held.keys().next().value!);
      if (!held.size) perAddress.delete(key);
      shares.lose(prefixesOf(key));
    } else add(perAddress, shares, key);
    const newcomer = keys[random(keys.length)];
    const found = shares.heaviest(prefixesOf(newcomer));
    const sizes = regrouped(perAddress, newcomer);
    if (sizes === null) expect(found).toBeNull();
    else expect(sizes).toContain(found?.size);
    // What it found is one of the relay's own, so taking its oldest client takes one the relay holds.
    if (found) expect([...perAddress.values()]).toContain(found);
  }
});

it("costs an upgrade on a full relay about what the per-/64 look did, refused or making room", () => {
  // Refused: the newcomer's own /48 (or /64) already holds its share. Making room: one /48 holds the relay and the
  // newcomer is from elsewhere, so the look takes from that /48's 512 /64s.
  for (const [spread, newcomer, room] of [
    [true, "2001:db8:5:ff::/64", false],
    [false, "2001:db8:77:1ff::/64", false],
    [false, "198.51.100.7", true],
    [false, "2001:db8:78:1::/64", true],
  ] as const) {
    const { perAddress, shares } = full(spread);
    expect(shares.heaviest(prefixesOf(newcomer)) !== null).toBe(room);
    expect(perSixtyFour(perAddress, newcomer)).toBeNull();
    const calls = 5000;
    const now = timed(calls, () => shares.heaviest(prefixesOf(newcomer)));
    const before = timed(calls, () => perSixtyFour(perAddress, newcomer));
    // Grouping every holder anew was about a hundred times the per-/64 look; counted as they come, it is about the same.
    expect(now).toBeLessThan(before * 4);
  }
});
