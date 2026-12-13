// covers: calls.group.p2p
import { afterEach, describe, expect, it, vi } from "vitest";
import { GROUP_CALL_P2P_FRAME } from "@ghostly/core";
import { CommunityWorld, type Peer } from "./communityWorld";

const presence = (action: "join" | "heartbeat" | "leave", sessionId: string) => ({ action, sessionId, mic: true, camera: false, screen: false });

/** A community of three whose admin names no call node, its links up, on the world's clock. */
async function town(): Promise<{ world: CommunityWorld; id: string; alice: Peer; bob: Peer; carol: Peer }> {
  const world = new CommunityWorld();
  vi.spyOn(Date, "now").mockImplementation(() => world.now);
  const alice = world.add("alice"), bob = world.add("bob"), carol = world.add("carol");
  const id = await alice.groups.create("Town");
  const link = await alice.groups.enableLink(id);
  for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
  await world.until(() => [alice, bob, carol].every(p => world.view(p, id)!.members.length === 3), 10 * 60_000);
  await world.run(60_000);
  return { world, id, alice, bob, carol };
}

const key = (world: CommunityWorld, p: Peer, id: string) => world.view(p, id)!.myKey!;
const inCall = (world: CommunityWorld, p: Peer, id: string) => world.view(p, id)!.p2pCall?.occupants.map(o => o.sessionId) ?? [];

/**
 * A community's call frames (WISP 603) are fleeting: hearing one saves nothing, so a member that restarts takes again
 * every one it heard since its last whole save, and one away when it was said never had it. Each is taken only within
 * the call's quiet window and the clocks' allowance of the time its author signed, so a member who kept another's
 * frame cannot show that member in the call by handing it on later.
 */
describe("a community's call frame is taken only while its call may be on", { timeout: 300_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("a frame handed again after a restart, minutes on, shows nobody in the call", async () => {
    const { world, id, alice, bob, carol } = await town();
    // What reaches Bob while Alice joins: a member could keep any of it.
    const kept: Record<string, unknown>[] = [];
    world.drop = (_from, to, frame) => { if (to === bob && frame.t === "group-msg") kept.push(JSON.parse(JSON.stringify(frame)) as Record<string, unknown>); return false; };
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-1"))).toBe(true);
    await world.settle();
    world.drop = null;
    expect(inCall(world, bob, id)).toEqual(["alice-session-1"]);
    expect(kept.length).toBeGreaterThan(0);

    // Alice's page goes; two minutes on, Bob's app is killed and opens again on what it saved.
    await world.run(120_000);
    expect(inCall(world, bob, id)).toEqual([]);
    await world.restart(bob, true);
    await world.run(5_000);

    // Carol hands Bob what she kept of Alice's join: new to him, and too old for a call.
    for (const frame of kept) await bob.groups.handleEdgeFrame(id, key(world, carol, id), JSON.parse(JSON.stringify(frame)));
    await world.settle();
    expect(inCall(world, bob, id)).toEqual([]);
    // Alice's next join is heard as ever.
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-2"))).toBe(true);
    await world.settle();
    expect(inCall(world, bob, id)).toEqual(["alice-session-2"]);
  });

  it("a frame a hub passes on 40 s late is taken: its call may still be on", async () => {
    const { world, id, alice, bob } = await town();
    const held: { from: Peer; frame: Record<string, unknown> }[] = [];
    world.drop = (from, to, frame) => {
      if (to !== bob || frame.t !== "group-msg") return false;
      held.push({ from, frame: JSON.parse(JSON.stringify(frame)) as Record<string, unknown> });
      return true;
    };
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-1"))).toBe(true);
    await world.settle();
    world.drop = null;
    expect(inCall(world, bob, id)).toEqual([]);
    expect(held.length).toBeGreaterThan(0);
    await world.run(40_000);
    for (const { from, frame } of held) await bob.groups.handleEdgeFrame(id, key(world, from, id), frame);
    await world.settle();
    expect(inCall(world, bob, id)).toEqual(["alice-session-1"]);
  });

  it("a frame dated past the clocks' allowance, ahead or behind, is not taken; a clock half a minute off is", async () => {
    const { world, id, alice, bob, carol } = await town();
    const session = alice.groups.communities.session(id)!;
    let seq = 0;
    // Alice's own app signs and sends a join at the time it is given.
    const join = async (sessionId: string, at: number) => {
      const sent = await session.sendApp({ t: GROUP_CALL_P2P_FRAME, m: { kind: "presence", seq: ++seq, ...presence("join", sessionId) } }, "alice", at);
      expect("error" in sent).toBe(false);
      await world.settle();
    };
    // Two minutes ahead: it would stay fresh, handed on, for two minutes more than one said now.
    await join("alice-ahead-1", world.now + 120_000);
    // Five minutes behind: one a member away when it was said is handed later.
    await join("alice-behind-1", world.now - 5 * 60_000);
    for (const p of [bob, carol]) expect(inCall(world, p, id)).toEqual([]);
    await join("alice-fast-1", world.now + 30_000);
    for (const p of [bob, carol]) expect(inCall(world, p, id)).toEqual(["alice-fast-1"]);
    await join("alice-slow-1", world.now - 30_000);
    for (const p of [bob, carol]) expect(inCall(world, p, id)).toEqual(["alice-slow-1"]);
  });
});
