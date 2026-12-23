import { afterEach, describe, expect, it } from "vitest";
import { CommunityWorld, sameRun, seededRandom, type Peer } from "./communityWorld";
// covers: groups.leave

/**
 * A member of a private group without hubs left while the admin's app was closed, then closed its own: its leave went
 * only over its own edge to the admin, so it stayed in every roster until both apps happened to be open at once (for
 * good, if it never opened the app again). The members online when it left now keep its signed leave and hand it to the
 * admin when their edge opens, as members on hubs do (WISP 902 § Hubs, Leaving). A member the role reached while it
 * kept one takes the leaver out, and tells the leaver's app when it opens again, so its tombstone goes.
 */
describe("a private group's member that leaves while the admin is away, then closes the app", { timeout: 300_000 }, () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  async function group(seed: number) {
    const world = new CommunityWorld(undefined, null, seededRandom(seed));
    restore = sameRun(world, seed);
    const peers = ["alice", "bob", "carol", "dave"].map(n => world.add(n));
    const [alice, ...rest] = peers;
    const id = await alice.groups.create("Away", "mesh");
    const link = await alice.groups.enableLink(id);
    for (const p of rest) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.until(() => peers.every(p => world.view(p, id)?.members.length === 4), 5 * 60_000);
    await world.run(20_000);
    const key = (p: Peer) => world.view(p, id)!.myKey!;
    return { world, id, peers, key };
  }

  const stored = (p: Peer, id: string) => (p.groups as unknown as { stored: Map<string, unknown> }).stored.get(id);

  /**
   * The leaver is out of every roster without its app. `told`: once that app opens again, the admin that took it out
   * tells it, and its tombstone goes.
   */
  async function out(world: CommunityWorld, id: string, stay: Peer[], leaver: Peer, gone: string, told = false): Promise<void> {
    const what = () => stay.map(p => `${p.name}: n=${world.view(p, id)?.members.length} admin=${world.view(p, id)?.isAdmin}`).join(" | ") + ` | ${leaver.name}: ${stored(leaver, id) ? "tombstone" : "none"}`;
    await world.until(() => stay.every(p => world.view(p, id)?.members.length === 3), 3 * 60_000, 1000, what);
    for (const p of stay) expect(world.view(p, id)!.members.map(m => m.key), p.name).not.toContain(gone);
    if (!told) return;
    await world.restart(leaver);
    await world.until(() => !stored(leaver, id), 3 * 60_000, 1000, what);
  }

  for (const seed of [11, 22]) {
    it(`seed ${seed}: the admin hands the role to an away member and leaves`, async () => {
      const { world, id, peers, key } = await group(seed);
      const [alice, bob, carol, dave] = peers;
      const gone = key(alice);
      carol.online = false;
      await world.run(5_000);
      await alice.groups.makeAdmin(id, key(carol));
      await world.until(() => [bob, dave].every(p => world.view(p, id)?.members.find(m => m.role === "admin")?.key === key(carol)), 60_000);
      await alice.groups.leave(id);
      await world.run(5_000);
      alice.online = false;
      await world.restart(carol);
      await out(world, id, [bob, carol, dave], alice, gone, true);
      expect(world.view(carol, id)!.isAdmin).toBe(true);
    });

    it(`seed ${seed}: a member leaves while the admin is away`, async () => {
      const { world, id, peers, key } = await group(seed);
      const [alice, bob, carol, dave] = peers;
      const gone = key(bob);
      alice.online = false;
      await world.run(5_000);
      await bob.groups.leave(id);
      await world.run(5_000);
      bob.online = false;
      await world.restart(alice);
      await out(world, id, [alice, carol, dave], bob, gone);
    });
  }
});
