import { describe, expect, it } from "vitest";
import { createIdentity, decodeCommunityLink, encodeCommunityLink, knockIdentity } from "@ghostly/core";
import { CommunityWorld, sameRun, seededRandom, type Peer } from "./communityWorld";
// covers: groups.community.remove, groups.community.join, groups.community.link

const session = (peer: Peer, id: string) => peer.groups.communities.session(id)!;

describe("a community member whose last known link was off, removed while away", { timeout: 120_000 }, () => {
  for (const seed of [11, 22]) it(`knocks at the new link opened before being told, without dialling it while active (seed ${seed})`, async () => {
    const world = new CommunityWorld(undefined, null, seededRandom(seed));
    const restore = sameRun(world, seed);
    try {
      const admin = world.add("admin"), bob = world.add("bob"), carol = world.add("carol");
      const id = await admin.groups.create("Closed door");
      const first = await admin.groups.enableLink(id);
      for (const p of [bob, carol]) await p.groups.joinByLink(first);
      await world.until(() => [bob, carol].every(p => world.member(p, id)), 10 * 60_000);
      await world.run(20_000);

      // The admin turns the link off while Carol is a member, so Carol holds `entryKey === ""`.
      await admin.groups.disableLink(id);
      await world.until(() => session(carol, id).entryKey === "", 2 * 60_000);
      const carolKey = world.view(carol, id)!.myKey!;

      // While Carol's app is closed, the admin removes her and turns a new link on to let her back in.
      carol.online = false;
      await world.run(5_000);
      await admin.groups.remove(id, carolKey);
      const newest = await admin.groups.enableLink(id);
      const newEntry = decodeCommunityLink(newest)!.host;
      await world.run(10_000);

      await world.restart(carol);
      expect(world.view(carol, id)?.status).toBe("active");
      expect(session(carol, id).entryKey).toBe("");
      await carol.groups.joinByLink(newest);

      // While her app still believes she is in, no entry session opens toward an unverified link host.
      expect([...carol.links.values()].filter(e => e.kind === "guest")).toEqual([]);
      expect(world.view(carol, id)?.invitation).toBeUndefined();

      await world.until(() => world.view(carol, id)?.status === "removed", 90_000);
      const took = await world.until(() => world.member(carol, id) && world.view(admin, id)!.members.length === 3, 5 * 60_000);
      expect(took).toBeLessThanOrEqual(2 * 60_000);
      expect(world.view(carol, id)?.myKey).not.toBe(carolKey);
      expect(session(carol, id).entryKey).toBe(newEntry);
      await world.run(15_000);
      expect((await carol.groups.send(id, "back in")).error).toBeNull();
      await world.until(() => world.texts(admin, id).includes("back in"), 60_000);
    } finally { restore(); }
  });

  it("an active member still in a link-off community never knocks at an untrusted link and drops the kept link after the check window", async () => {
    const world = new CommunityWorld();
    const admin = world.add("admin"), carol = world.add("carol");
    const id = await admin.groups.create("Quiet room");
    const first = await admin.groups.enableLink(id);
    await carol.groups.joinByLink(first);
    await world.until(() => world.member(carol, id), 5 * 60_000);
    await world.run(20_000);
    await admin.groups.disableLink(id);
    await world.until(() => session(carol, id).entryKey === "", 2 * 60_000);

    const strangerHost = createIdentity().pubKeyZ32;
    const forged = encodeCommunityLink({ g: id, host: strangerHost });
    const knockKeys = new Set([0, 1, 2, 3].map(n => knockIdentity({ g: `${id}.${n}`, host: strangerHost }).pubKeyZ32));

    await carol.groups.joinByLink(forged);
    expect([...carol.links.values()].filter(e => e.kind === "guest")).toEqual([]);
    expect((await carol.store.getGroups())[0].joining).toMatchObject({ host: "", check: true, opened: strangerHost });

    await world.run(4 * 60_000);
    expect([...carol.links.values()].filter(e => e.kind === "guest")).toEqual([]);
    for (const k of knockKeys) expect(world.pkarr.get(k)).toBeUndefined();
    expect((await carol.store.getGroups())[0].joining).toBeUndefined();
    expect(world.member(carol, id)).toBe(true);
  });
});
