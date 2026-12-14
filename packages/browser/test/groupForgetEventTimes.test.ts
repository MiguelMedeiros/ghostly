import { afterEach, describe, expect, it } from "vitest";
import { CommunityWorld, sameRun, seededRandom, type Peer } from "./communityWorld";
// covers: groups.forget, groups.leave

/**
 * The engine keeps the times a group's history lines were written under (`eventTime`, up to 1,024 a group), so two
 * lines at the same moment get distinct ids. Every other thing it kept of a group went when its history did, but not
 * these: each private group or community deleted or left here stayed in memory for the rest of the run.
 */
describe("the history lines' times of a group whose history went from this device", { timeout: 300_000 }, () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  type Times = { eventTimes: Map<string, Set<number>> };
  const meshTimes = (p: Peer) => (p.groups as unknown as Times).eventTimes;
  const communityTimes = (p: Peer) => (p.groups.communities as unknown as Times).eventTimes;

  async function group(kind: "mesh" | "community") {
    const world = new CommunityWorld(undefined, null, seededRandom(11));
    restore = sameRun(world, 11);
    const peers = ["admin", "bob", "carol"].map(n => world.add(n));
    const [admin, bob, carol] = peers;
    const id = kind === "mesh" ? await admin.groups.create("Times", "mesh") : await admin.groups.create("Times");
    const link = await admin.groups.enableLink(id);
    for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.until(() => peers.every(p => world.view(p, id)?.members.length === 3), 2 * 60_000);
    await world.run(20_000);
    const times = kind === "mesh" ? meshTimes(carol) : communityTimes(carol);
    // Carol's history has its lines ("Bob joined"), each under a time kept here.
    expect(times.get(id)?.size ?? 0).toBeGreaterThan(0);
    return { world, id, admin, carol, times };
  }

  it("a private group I was removed from, then deleted here", async () => {
    const { world, id, admin, carol, times } = await group("mesh");
    await admin.groups.remove(id, world.view(carol, id)!.myKey!);
    await world.until(() => world.view(carol, id)?.status === "removed", 5 * 60_000);
    await carol.groups.forget(id);
    expect(world.view(carol, id)).toBeUndefined();
    expect(times.has(id)).toBe(false);
  });

  it("a private group I left", async () => {
    const { world, id, carol, times } = await group("mesh");
    await carol.groups.leave(id);
    expect(world.view(carol, id)).toBeUndefined();
    expect(times.has(id)).toBe(false);
  });

  it("a community deleted here", async () => {
    const { world, id, carol, times } = await group("community");
    await carol.groups.forget(id);
    expect(world.view(carol, id)).toBeUndefined();
    expect(times.has(id)).toBe(false);
  });
});
