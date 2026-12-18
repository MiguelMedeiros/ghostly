import { afterEach, describe, expect, it, vi } from "vitest";
import { CommunityWorld } from "./communityWorld";
import type { Removal } from "../src/engine/removals";
// covers: groups.leave, groups.forget

/*
 * A message I deleted for everyone that no member was told of yet (nobody online) goes with the group's record when I
 * leave it or delete it here, and the members keep the message. The group's view counts those removals, so the app's
 * Leave and Delete can say so, while I am in the group: out of it, nothing of mine is said any more.
 */
describe("a group's view counts my removals not said yet", { timeout: 120_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(["mesh", "community"] as const)("in a %s group: counted while waiting, not once said", async (kind) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob] = ["alice", "bob"].map(name => world.add(name));
    const id = kind === "mesh" ? await alice.groups.create("Club", "mesh") : await alice.groups.create("Club");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id), 5 * 60_000);
    expect(alice.groups.view(id)?.removalsPending).toBeUndefined();

    const waiting: Removal = { id: "mine:1", e: 1, at: world.now, pending: true }, said: Removal = { id: "mine:2", e: 1, at: world.now };
    await alice.groups.setRemovals(id, [waiting, said, { ...waiting, id: "mine:3" }]);
    expect(alice.groups.view(id)?.removalsPending).toBe(2);
    expect(alice.groups.views().find(g => g.id === id)?.removalsPending).toBe(2);

    await alice.groups.setRemovals(id, [said, { ...said, id: "mine:1" }, { ...said, id: "mine:3" }]);
    expect(alice.groups.view(id)?.removalsPending).toBeUndefined();
  });
});
