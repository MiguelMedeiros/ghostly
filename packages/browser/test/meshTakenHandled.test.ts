import { describe, expect, it } from "vitest";
import { CommunityWorld, type Peer } from "./communityWorld";
// covers: groups.files, headless.one-shot

/**
 * What `group send` and `file send <group>` wait for (`--wait sent`, a one-shot's default): an edge that took my message.
 * It was counted once the edge's channel took the frame, not once the member's app had it: a one-shot leaves right
 * then, and a frame its transport had not yet had acknowledged (UDX, SCTP and QUIC resend from the process itself) left
 * with it. It answered `sent: true` with `edges: 1`, and the member never heard of it (a CI run, 2026-12-19). It counts
 * now once the member's app said it handled what came before a ping (`linkHandled`), as a catch-up's slices do.
 * On headless engines (`CommunityWorld`): `linkHandled` answers when the test says.
 */
async function pair() {
  const world = new CommunityWorld(undefined, null);
  const asks: { linkId: string; answer: (v: boolean | "late") => void }[] = [];
  const handled = (peer: Peer) => ({ linkHandled: (linkId: string) => new Promise<boolean | "late">(answer => { if (peer.name === "bob") asks.push({ linkId, answer }); else answer(true); }) });
  const alice = world.add("alice", handled), bob = world.add("bob", handled);
  const id = await alice.groups.create("Crew", "mesh");
  await bob.groups.joinByLink(await alice.groups.enableLink(id));
  await world.until(() => [alice, bob].every(p => world.view(p, id)?.members.length === 2 && world.view(p, id)!.members.every(m => m.online)), 10 * 60_000, 1000);
  await world.run(2_000);
  // What bob's app asked before (catch-up slices): answered.
  for (const ask of asks.splice(0)) ask.answer(true);
  await world.settle();
  return { world, alice, bob, id, asks };
}

describe("a group message counts as taken once a member's app handled it", { timeout: 120_000 }, () => {
  it("not while the frame is only on its way: lost there, it is never counted", async () => {
    const { world, alice, bob, id, asks } = await pair();
    world.drop = (from, _to, frame) => from === bob && frame.t === "group-msg";
    const sent = await bob.groups.send(id, "lost on the way");
    expect(sent.error).toBeNull();
    await world.settle();
    expect(world.texts(alice, id)).not.toContain("lost on the way");
    expect(bob.groups.taken(id, sent.messageId!)).toBe(0);
    // Its ping never comes back: the session ends (bob's one-shot leaves), and that says nothing was handled.
    for (const ask of asks.splice(0)) ask.answer(false);
    await world.settle();
    expect(bob.groups.taken(id, sent.messageId!)).toBe(0);
  });

  it("once the member's app answered the ping that went after it, and a late answer asks again", async () => {
    const { world, alice, bob, id, asks } = await pair();
    const sent = await bob.groups.send(id, "heard");
    await world.settle();
    expect(world.texts(alice, id)).toContain("heard");
    expect(bob.groups.taken(id, sent.messageId!)).toBe(0);
    expect(asks).toHaveLength(1);
    // Still handling what came before: not yet, and asked again.
    asks.shift()!.answer("late");
    await world.settle();
    expect(bob.groups.taken(id, sent.messageId!)).toBe(0);
    expect(asks).toHaveLength(1);
    asks.shift()!.answer(true);
    await world.settle();
    expect(bob.groups.taken(id, sent.messageId!)).toBe(1);
  });

  it("frames said while a ping is out wait for the next one, which covers them all", async () => {
    const { world, bob, id, asks } = await pair();
    const first = await bob.groups.send(id, "one");
    const second = await bob.groups.send(id, "two");
    const third = await bob.groups.send(id, "three");
    await world.settle();
    expect(asks).toHaveLength(1);
    asks.shift()!.answer(true);
    await world.settle();
    expect(bob.groups.taken(id, first.messageId!)).toBe(1);
    expect(bob.groups.taken(id, third.messageId!)).toBe(0);
    expect(asks).toHaveLength(1);
    asks.shift()!.answer(true);
    await world.settle();
    expect([second, third].map(s => bob.groups.taken(id, s.messageId!))).toEqual([1, 1]);
  });
});
