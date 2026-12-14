import { describe, expect, it } from "vitest";
import { CommunityWorld } from "./communityWorld";
// covers: groups.community.join

/**
 * The admin replaces a community's link (or turns it off) while no member's edge is up: the change is made here, but
 * until an edge takes the `link` commit every member still lets people in with the old link. The engine says how many
 * edges took it (`linkTaken`, what `group link --reset` waits for) and which communities still wait for one
 * (`linksUntaken`, what the app's stop waits for). Before, nothing said it, and the app stopped with it unsent.
 */
describe("a community's link replaced with no edge up", { timeout: 120_000 }, () => {
  async function town() {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob"), carol = world.add("carol");
    const id = await alice.groups.create("Town");
    const link = await alice.groups.enableLink(id);
    for (const p of [bob, carol]) {
      await p.groups.joinByLink(link);
      await world.until(() => world.member(p, id), 120_000);
    }
    await world.run(5_000);
    return { world, alice, bob, carol, id, link };
  }

  for (const off of [false, true]) {
    it(off ? "turned off: counts no edge until a member is back, then the one that took it" : "replaced: counts no edge until a member is back, then the one that took it", async () => {
      const { world, alice, bob, carol, id, link } = await town();
      expect(alice.groups.linkTaken(id)).toBeNull();
      bob.online = false; carol.online = false;
      await world.run(2_000);

      const fresh = off ? (await alice.groups.disableLink(id), "") : await alice.groups.enableLink(id, true);
      expect(fresh).not.toBe(link);
      await world.settle();
      expect(alice.groups.linkTaken(id)).toBe(0);
      expect(alice.groups.linksUntaken()).toEqual([id]);
      // Nobody else has it yet: the old link still lets people in through them.
      expect(world.view(bob, id)?.entryLink).toBe(link);

      world.reopen(bob);
      await world.until(() => (alice.groups.linkTaken(id) ?? 0) > 0, 120_000);
      expect(alice.groups.linksUntaken()).toEqual([]);
      await world.until(() => world.view(bob, id)?.entryLink !== link, 60_000);
      expect(world.view(bob, id)?.entryLink ?? "").toBe(fresh);
    });
  }

  it("a link shown again (not replaced) waits for nothing", async () => {
    const { alice, id } = await town();
    await alice.groups.enableLink(id);
    expect(alice.groups.linkTaken(id)).toBeNull();
    expect(alice.groups.linksUntaken()).toEqual([]);
  });

  it("with the members' edges up, the replaced link is taken at once", async () => {
    const { world, alice, id } = await town();
    await alice.groups.enableLink(id, true);
    await world.settle();
    expect(alice.groups.linkTaken(id)).toBeGreaterThan(0);
    expect(alice.groups.linksUntaken()).toEqual([]);
  });
});
