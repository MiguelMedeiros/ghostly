import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOVED_TEXT } from "@ghostly/core";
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

    // Messages Bob has, so a removal of each has a member to go to.
    const [one, two, three] = await Promise.all(["one", "two", "three"].map(async text => (await alice.groups.send(id, text)).messageId!));
    const { messageId: bobs } = await bob.groups.send(id, "mine");
    const waiting: Removal = { id: one, e: 1, at: world.now, pending: true }, said: Removal = { id: two, e: 1, at: world.now };
    await alice.groups.setRemovals(id, [waiting, said, { ...waiting, id: three }]);
    expect(alice.groups.view(id)?.removalsPending).toBe(2);
    expect(alice.groups.views().find(g => g.id === id)?.removalsPending).toBe(2);

    await alice.groups.setRemovals(id, [said, { ...said, id: one }, { ...said, id: three }]);
    expect(alice.groups.view(id)?.removalsPending).toBeUndefined();

    // Out of the group (removed), nothing of mine is said any more: Delete group has no such line to show.
    await bob.groups.setRemovals(id, [{ ...waiting, id: bobs! }]);
    expect(bob.groups.view(id)?.removalsPending).toBe(1);
    await alice.groups.remove(id, world.view(bob, id)!.myKey!);
    await world.until(() => world.view(bob, id)?.status === "removed", 5 * 60_000);
    expect(bob.groups.removals(id)).toHaveLength(1);
    expect(bob.groups.view(id)?.removalsPending).toBeUndefined();
  });

  it.each(["mesh", "community"] as const)("in a %s group: said with nobody taking it, counted until an edge takes it", async (kind) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob] = ["alice", "bob"].map(name => world.add(name));
    const id = kind === "mesh" ? await alice.groups.create("Club", "mesh") : await alice.groups.create("Club");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id), 5 * 60_000);
    const { messageId } = await alice.groups.send(id, "oops");
    await world.until(() => bob.messages.some(m => m.id === messageId), 60_000);

    // Handed to the group (no longer pending) while no edge took it yet; a removal kept before the flag is not counted.
    await alice.groups.setRemovals(id, [{ id: messageId!, e: 1, at: world.now, reached: false }, { id: "mine:old", e: 1, at: world.now }]);
    expect(alice.groups.view(id)?.removalsPending).toBe(1);
    expect(await alice.groups.sendEdit(id, { id: messageId!, e: 1, ts: world.now, m: REMOVED_TEXT, rm: true })).toBeNull();
    await world.until(() => alice.groups.view(id)?.removalsPending === undefined, 60_000);
    expect(alice.groups.removals(id).find(r => r.id === messageId)).not.toHaveProperty("reached");
  });

  /*
   * A private group's removal goes to the members who can open the message, those of its epoch still in the group. With
   * none of them left (I deleted it alone in the group, or they all left), no member will ever take it: Leave and the
   * CLI's leave have nothing to wait for.
   */
  it.each(["alone when deleted", "its readers left"] as const)("in a mesh group: not counted once no member can take it (%s)", async (how) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob, carol] = ["alice", "bob", "carol"].map(name => world.add(name));
    const id = await alice.groups.create("Club", "mesh");
    if (how === "its readers left") {
      await bob.groups.joinByLink(await alice.groups.enableLink(id));
      await world.until(() => world.member(bob, id), 5 * 60_000);
    }
    const { messageId } = await alice.groups.send(id, "oops");
    if (how === "its readers left") {
      await world.until(() => bob.messages.some(m => m.id === messageId), 60_000);
      bob.online = false;
    }
    await alice.groups.setRemovals(id, [{ id: messageId!, e: 1, at: world.now, reached: false }]);
    expect(await alice.groups.sendEdit(id, { id: messageId!, e: 1, ts: world.now, m: REMOVED_TEXT, rm: true })).toBeNull();
    if (how === "its readers left") {
      world.reopen(bob);
      await bob.groups.leave(id);
      await world.until(() => !world.view(alice, id)?.members.some(m => !m.me), 5 * 60_000);
    }

    await carol.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(carol, id), 5 * 60_000);
    await world.run(60_000);
    expect(alice.groups.removals(id).find(r => r.id === messageId)).toHaveProperty("reached", false);
    expect(alice.groups.removalIdsPending(id)).toEqual([]);
    expect(alice.groups.view(id)?.removalsPending).toBeUndefined();
  });

  /*
   * A community hands edits on to no edge as it opens: its members catch up from each other. So a removal said while
   * nobody was online reaches the group when a member's catch-up takes the frame that carries it, also after a restart
   * that forgot which frame that was.
   */
  it.each([false, true])("in a community: said with nobody online, counted until a member catches up (restart between: %s)", async (restart) => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob] = ["alice", "bob"].map(name => world.add(name));
    const id = await alice.groups.create("Club");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id), 5 * 60_000);
    const { messageId } = await alice.groups.send(id, "oops");
    await world.until(() => bob.messages.some(m => m.id === messageId), 60_000);

    bob.online = false;
    await alice.groups.setRemovals(id, [{ id: messageId!, e: 1, at: world.now, reached: false }]);
    expect(await alice.groups.sendEdit(id, { id: messageId!, e: 1, ts: world.now, m: REMOVED_TEXT, rm: true })).toBeNull();
    await world.run(5_000);
    expect(alice.groups.view(id)?.removalsPending).toBe(1);
    if (restart) {
      await world.restart(alice);
      expect(alice.groups.view(id)?.removalsPending).toBe(1);
    }

    world.reopen(bob);
    await world.until(() => alice.groups.view(id)?.removalsPending === undefined, 5 * 60_000);
    expect(alice.groups.removals(id).find(r => r.id === messageId)).toEqual({ id: messageId, e: 1, at: expect.any(Number) });
  });
});
