import { describe, expect, it } from "vitest";
import { CommunityWorld, type Peer } from "./communityWorld";
// covers: groups.admin-change

/**
 * A community's admin handing the role on while no edge to a member is ready: the hand-over was taken, this device
 * said I was no longer the admin (my own rename refused), and the `role` commit waited here until I next had an edge.
 * Meanwhile every other member still listed me as the admin and the new one could do nothing an admin does. It is
 * refused now as the leave is, and nothing changes here.
 */
async function town(world: CommunityWorld, names: string[]): Promise<{ id: string; peers: Peer[] }> {
  const peers = names.map(n => world.add(n));
  const [admin, ...rest] = peers;
  const id = await admin.groups.create("Town");
  const link = await admin.groups.enableLink(id);
  for (const p of rest) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
  await world.run(60_000);
  return { id, peers };
}
const keyOf = (p: Peer, id: string) => p.groups.communities.session(id)!.myKey;

describe("a community admin who makes a member the admin", { timeout: 120_000 }, () => {
  it("with nobody in the group connected, is refused and stays the admin, with nothing waiting to go", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    const top = carol.groups.communities.session(id)!.topHash;
    bob.online = false; dave.online = false;
    await expect(carol.groups.makeAdmin(id, keyOf(dave, id))).rejects.toThrow("Nobody in the group is connected right now to take the hand-over. Try again in a moment.");
    // No `role` commit kept here for later: the chain is as it was, and Carol still acts as the admin.
    expect(carol.groups.communities.session(id)!.topHash).toBe(top);
    expect(world.view(carol, id)?.isAdmin).toBe(true);
    await carol.groups.rename(id, "Town square");
    expect(world.view(carol, id)?.name).toBe("Town square");
    // Back online, the others still take her for the admin (her rename reaches them), and her hand-over now goes.
    bob.online = true; dave.online = true;
    await world.until(() => world.view(dave, id)?.name === "Town square" && world.view(bob, id)?.name === "Town square", 3 * 60_000);
    expect(world.view(dave, id)?.isAdmin).toBe(false);
    await world.until(() => (world.view(carol, id)?.community?.connected ?? 0) > 0, 3 * 60_000);
    await carol.groups.makeAdmin(id, keyOf(dave, id));
    await world.until(() => !!world.view(dave, id)?.isAdmin, 3 * 60_000);
    expect(world.view(carol, id)?.isAdmin).toBe(false);
    await world.until(() => bob.groups.communities.session(id)?.admin === keyOf(dave, id), 3 * 60_000);
  });

  it("with only one member connected, hands the role to another member, who gets it through that one", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    // Carol reaches Bob only: the rule is the leave's, an edge to anyone still in the group, not to the new admin.
    world.cut = (a, b) => (a === carol && b === dave) || (a === dave && b === carol);
    await world.run(10_000);
    await carol.groups.makeAdmin(id, keyOf(dave, id));
    expect(world.view(carol, id)?.isAdmin).toBe(false);
    await world.until(() => !!world.view(dave, id)?.isAdmin && bob.groups.communities.session(id)?.admin === keyOf(dave, id), 3 * 60_000);
  });

  it("to a member who has left, with nobody else connected, keeps the refusal that names the leave", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    const bobKey = keyOf(bob, id);
    await bob.groups.leave(id);
    await world.settle();
    expect(carol.groups.communities.session(id)!.state.pendingLeaves.map(r => r.s)).toContain(bobKey);
    dave.online = false;
    // No edge would make that hand-over go: the admin is told to pick someone else, not to wait for a member.
    await expect(carol.groups.makeAdmin(id, bobKey)).rejects.toThrow("This member has left the group. Make someone else the admin.");
    await expect(carol.groups.makeAdmin(id, keyOf(dave, id))).rejects.toThrow("Nobody in the group is connected right now to take the hand-over.");
    expect(world.view(carol, id)?.isAdmin).toBe(true);
  });
});
