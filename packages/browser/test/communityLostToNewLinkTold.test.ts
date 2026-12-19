import { describe, expect, it } from "vitest";
import { CommunityWorld, sameRun, seededRandom } from "./communityWorld";
// covers: groups.community.join

/**
 * The admin, with no edge up, makes a new link while Bob lets Dave in through the old one. Once the admin is back, the
 * `link` commit wins and Dave's admission loses (WISP 903 § Races and forks), but that commit carries the new link, so no
 * member sends it to him. Dave stayed active for good, in nobody's roster, the hub and door of his own copy of the group
 * on the old entry key: Erin, opening the old link, was let in by him into a group only the two of them were in. A
 * member answering his sync now tells him his admission lost to a new link (`group-lost`), without the link: he leaves,
 * is told the link was replaced, and lets nobody in by it.
 */
describe("a newcomer let in by the old link while the admin's new link reached nobody", { timeout: 600_000 }, () => {
  for (let seed = 1; seed <= 8; seed++) it(`is told it lost and is no door on the old link (seed ${seed})`, async () => {
    const world = new CommunityWorld(undefined, null, seededRandom(seed));
    const restore = sameRun(world, seed);
    try {
      const [alice, bob, carol] = ["alice", "bob", "carol"].map(n => world.add(n));
      const id = await alice.groups.create("Door");
      const link = await alice.groups.enableLink(id);
      for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
      await world.run(120_000);
      world.cut = (a, b) => a === alice || b === alice;
      await world.run(90_000);
      await alice.groups.enableLink(id, true);
      const dave = world.add("dave");
      await dave.groups.joinByLink(link);
      await world.until(() => world.member(dave, id), 5 * 60_000);
      const daveKey = dave.groups.communities.session(id)!.myKey;

      world.cut = null;
      await world.run(5 * 60_000);
      const entry = alice.groups.communities.session(id)!.entryKey;
      for (const p of [alice, bob, carol]) {
        expect(p.groups.communities.session(id)!.entryKey).toBe(entry);
        expect(p.groups.communities.session(id)!.role(daveKey)).toBeUndefined();
      }
      expect(world.member(dave, id)).toBe(false);
      expect(world.view(dave, id)?.invitation?.stage).toBe("replaced");
      // Told without the new link: nothing he holds names it.
      expect(JSON.stringify(dave.groups.communities.session(id)?.state ?? {})).not.toContain(entry);
      // Opened again, his app still knows.
      await world.restart(dave);
      await world.run(60_000);
      expect(world.member(dave, id)).toBe(false);
      expect(world.view(dave, id)?.invitation?.stage).toBe("replaced");

      // The old link lets nobody in any more, Dave's copy included.
      const erin = world.add("erin");
      await erin.groups.joinByLink(link);
      await world.run(2 * 60_000);
      expect(world.member(erin, id)).toBe(false);
    } finally { restore(); }
  });
});
