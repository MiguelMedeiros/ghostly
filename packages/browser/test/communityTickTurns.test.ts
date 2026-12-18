import { afterEach, describe, expect, it, vi } from "vitest";
import type { Communities } from "../src/engine/community";
import { CommunityWorld } from "./communityWorld";
// covers: groups.protocol.community-topology

type Turns = { turnOf: (group: { id: string }, now: number) => Promise<void> };

/** An app holding `n` communities, alone in each, whose turns of `tick` are stubbed by `turn`. */
async function communities(n: number, turn: Turns["turnOf"]) {
  const world = new CommunityWorld();
  const alice = world.add("alice");
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await alice.groups.create(`Community ${i}`));
  const c: Communities = alice.groups.communities;
  (c as unknown as Turns).turnOf = turn;
  return { world, c, ids };
}

/** A tick whose turns may hang: it is cut off after its wait (fake timers). */
async function tick(c: Communities, now: number) {
  const done = c.tick(now);
  await vi.advanceTimersByTimeAsync(2_000);
  await done;
}

/** Turns that wait until `release`, recording which groups had one. */
function hanging() {
  const started: string[] = [];
  const held: Array<() => void> = [];
  const turnOf = (group: { id: string }) => { started.push(group.id); return new Promise<void>(r => { held.push(r); }); };
  const release = async (count = Infinity) => { const now = held.splice(0, count); for (const r of now) r(); await vi.advanceTimersByTimeAsync(0); };
  return { started, turnOf, release, held: () => held.length };
}

/**
 * A device with many communities runs their turns of `tick` side by side, but only so many at once (the beacon lookups
 * the relays' budget sends to the DHT are not all asked at once), and one turn that fails holds none of the others.
 */
describe("Communities.tick's turns", { timeout: 60_000 }, () => {
  afterEach(() => { vi.useRealTimers(); });

  it("starts at most 16 at once, counting those still going from an earlier tick", async () => {
    const h = hanging();
    const { world, c } = await communities(40, h.turnOf);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await tick(c, world.now += 1000);
    expect(h.started).toHaveLength(16);
    await tick(c, world.now += 1000);
    expect(h.started).toHaveLength(16);
    await h.release(3);
    await tick(c, world.now += 1000);
    expect(h.started).toHaveLength(19);
    expect(new Set(h.started).size).toBe(19);
    await h.release();
  });

  it("gives every community its turn after the clock goes back an hour", async () => {
    const h = hanging();
    const { world, c, ids } = await communities(40, h.turnOf);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (let t = 0; t < 3; t++) { await tick(c, world.now += 1000); await h.release(); }
    expect(new Set(h.started).size).toBe(40);
    h.started.length = 0;
    world.now -= 60 * 60_000;
    for (let t = 0; t < 3; t++) { await tick(c, world.now += 1000); await h.release(); }
    expect(new Set(h.started)).toEqual(new Set(ids));
  });

  it("gives the other communities their turn when one community's turn fails", async () => {
    const started: string[] = [];
    const { world, c, ids } = await communities(40, async group => {
      started.push(group.id);
      if (group.id === ids[0]) throw new Error("turn failed");
    });
    await expect(c.tick(world.now += 1000)).rejects.toThrow("turn failed");
    expect(new Set(started)).toEqual(new Set(ids));
  });
});
