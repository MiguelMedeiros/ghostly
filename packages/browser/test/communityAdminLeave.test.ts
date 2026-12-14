import { describe, expect, it } from "vitest";
import { CommunityWorld, type Peer } from "./communityWorld";
// covers: groups.community.leave

/**
 * agents#1664: a community admin removed the other member and left right after. Its leave counted any ready edge,
 * there the farewell edge to the member just removed, and handed the role to a member it had no edge to. The last
 * member never got the role commit nor the removal's secret: it listed the departed admin, could not write, and
 * everyone opening the link stayed "admitted".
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

describe("an admin who leaves a community", { timeout: 120_000 }, () => {
  it("with its only ready edge the one to a member it just removed, is refused, and the last member still can write", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    // Carol has no way to Dave now; Bob is the one she reaches.
    world.cut = (a, b) => (a === carol && b === dave) || (a === dave && b === carol);
    await world.run(10_000);
    await carol.groups.remove(id, keyOf(bob, id));
    // Right after: the edge to Bob is still up (it carries his farewell).
    await expect(carol.groups.leave(id)).rejects.toThrow("Nobody in the group is connected right now to take your leave");
    // Still the admin, still in the group: once she reaches Dave, the role goes to someone who hears it.
    expect(world.view(carol, id)?.isAdmin).toBe(true);
    world.cut = null;
    await world.until(() => (world.view(carol, id)?.community?.connected ?? 0) > 0 && !!world.view(dave, id)?.canSend, 3 * 60_000);
    expect(await carol.groups.leave(id)).toBe(keyOf(dave, id));
    await world.until(() => !!world.view(dave, id)?.isAdmin, 3 * 60_000);
    expect(world.view(dave, id)?.canSend).toBe(true);
  });

  it("skips a member whose signed leave it holds, hands the role to one who stays, and shows the leaver offline", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    // The one earlier in the sorted roster leaves first: before, its `leftBehind` edge still looked ready and took the role.
    const [leaver, stayer] = keyOf(bob, id) < keyOf(dave, id) ? [bob, dave] : [dave, bob];
    const leaverKey = keyOf(leaver, id), stayerKey = keyOf(stayer, id);
    await leaver.groups.leave(id);
    await world.settle();
    expect(carol.groups.communities.session(id)!.state.pendingLeaves.map(r => r.s)).toContain(leaverKey);
    expect(world.view(carol, id)?.members.find(m => m.key === leaverKey)?.online).toBe(false);
    expect(carol.groups.successor(id)).toBe(stayerKey);
    expect(await carol.groups.leave(id)).toBe(stayerKey);
    await world.until(() => !!world.view(stayer, id)?.isAdmin && world.view(stayer, id)?.members.length === 1, 3 * 60_000);
    expect(world.view(stayer, id)?.canSend).toBe(true);
  });

  it("with its only ready edge the `leftBehind` one of a member who just left, refuses both an admin's and a member's leave", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    // Dave is away when Bob leaves: only Bob's `leftBehind` edge is open, and it reaches nobody who stays.
    dave.online = false;
    await world.run(5_000);
    await bob.groups.leave(id);
    await world.settle();
    await expect(carol.groups.leave(id)).rejects.toThrow("Nobody in the group is connected right now to take your leave");
    expect(world.view(carol, id)?.isAdmin).toBe(true);

    // A non-admin member too: in a fresh group where Carol (admin) goes away, Bob leaves over his edge to Dave, and Dave
    // cannot leave onto Bob's `leftBehind` edge alone (Bob has forgotten the group, so Dave's leave would never reach Carol).
    const second = new CommunityWorld();
    const { id: id2, peers: [carol2, bob2, dave2] } = await town(second, ["carol", "bob", "dave"]);
    carol2.online = false;
    await second.until(() => (second.view(bob2, id2)?.community?.connected ?? 0) > 0 && (second.view(dave2, id2)?.community?.connected ?? 0) > 0, 2 * 60_000);
    await bob2.groups.leave(id2);
    await second.settle();
    await expect(dave2.groups.leave(id2)).rejects.toThrow("Nobody in the group is connected right now to take your leave");
    expect(second.view(dave2, id2)?.status).toBe("active");
  });

  it("forgets the group when every other member's signed leave is already held", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob"]);
    const [carol, bob] = peers;
    await bob.groups.leave(id);
    await world.settle();
    bob.online = false;
    expect(await carol.groups.leave(id)).toBeUndefined();
    expect(world.view(carol, id)).toBeUndefined();
  });

  // The admin role is not handed to a member whose signed leave the admin holds, yet that member was listed like any
  // member offline: nothing told a person or a bot which member to leave out of `makeAdmin`.
  it("lists the member whose signed leave it holds as leaving, until a commit takes that member out", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    const bobKey = keyOf(bob, id), daveKey = keyOf(dave, id);
    expect(world.view(carol, id)!.members.some(m => m.leaving)).toBe(false);
    await bob.groups.leave(id);
    await world.settle();
    expect(carol.groups.communities.session(id)!.state.pendingLeaves.map(r => r.s)).toEqual([bobKey]);
    const members = world.view(carol, id)!.members;
    expect(members.find(m => m.key === bobKey)).toMatchObject({ online: false, leaving: true });
    expect(members.filter(m => m.leaving).map(m => m.key)).toEqual([bobKey]);
    await expect(carol.groups.makeAdmin(id, bobKey)).rejects.toThrow("This member has left the group");
    expect(world.view(carol, id)!.members.find(m => m.key === daveKey)?.leaving).toBeUndefined();
    await world.until(() => world.view(carol, id)?.members.length === 2, 2 * 60_000);
    expect(world.view(carol, id)!.members.some(m => m.leaving)).toBe(false);
  });

  it("drops a held leave from an earlier admission when catching up past that leave and a re-admission under the same key", async () => {
    const world = new CommunityWorld();
    const { id, peers } = await town(world, ["carol", "bob", "dave"]);
    const [carol, bob, dave] = peers;
    const carolKey = keyOf(carol, id), bobKey = keyOf(bob, id), daveKey = keyOf(dave, id);
    const daveSession = dave.groups.communities.session(id)!;
    const carolSession = carol.groups.communities.session(id)!;
    await bob.groups.leave(id);
    await world.settle();
    expect(daveSession.state.pendingLeaves.map(r => r.s)).toContain(bobKey);

    // Dave closes before Bob's leave is committed; meanwhile Carol commits the leave and re-admits Bob's key.
    dave.online = false;
    const beforeLen = carolSession.state.chain.length;
    await world.until(() => world.view(carol, id)?.members.length === 2, 2 * 60_000);
    await carolSession.admit(bobKey, world.now);
    expect(carolSession.state.chain.slice(beforeLen).map(c => c.k)).toEqual(["leave", "add"]);

    // Dave catches up from Carol's sync answer without ticking `commitPendingLeaves`: `chooseBranch` drops the old leave.
    const frames: unknown[] = [];
    world.drop = (from, to, frame) => { if (from === carol && to === dave) frames.push(frame); return true; };
    dave.online = true;
    await carolSession.handle(daveKey, daveSession.syncFrame(carolKey));
    await world.settle();
    world.drop = null;
    for (const frame of frames) await daveSession.handle(carolKey, frame);
    expect(daveSession.epoch).toBe(carolSession.epoch);
    expect(daveSession.state.pendingLeaves).toEqual([]);
  });
});
