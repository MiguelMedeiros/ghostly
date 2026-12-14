import { describe, expect, it } from "vitest";
import { CommunityWorld } from "./communityWorld";
// covers: groups.community.join

/**
 * The admin turns off a community's link that is off already (`ghostly group link --on false` run again, a script that
 * makes sure it is off). As for a private group, that changes nothing: before, each one signed another `link` commit
 * that every member took, saved and kept in its chain.
 */
describe("a community link turned off again", { timeout: 120_000 }, () => {
  it("signs no other commit: the chain every member keeps stays as it was", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Door");
    const link = await alice.groups.enableLink(id);
    await bob.groups.joinByLink(link);
    await world.until(() => world.member(bob, id), 60_000);
    await alice.groups.disableLink(id);
    await world.until(() => bob.groups.communities.entryLink(id) === "", 60_000);
    await world.run(5_000);
    const chain = (name: "alice" | "bob") => (name === "alice" ? alice : bob).groups.communities.session(id)!.state.chain.length;
    const before = { alice: chain("alice"), bob: chain("bob") };

    for (let i = 0; i < 3; i++) await alice.groups.disableLink(id);
    await world.run(30_000);
    expect({ alice: chain("alice"), bob: chain("bob") }).toEqual(before);
    expect(alice.groups.communities.entryLink(id)).toBe("");
    // Not the admin: still refused, as a private group's member is.
    await expect(bob.groups.disableLink(id)).rejects.toThrow("Only the admin can replace or turn off the group's link");
  });
});
