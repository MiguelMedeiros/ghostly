import { describe, expect, it, vi } from "vitest";
import { GROUP_CALL_P2P_FRAME } from "@ghostly/core";
import { CommunityWorld, type Peer } from "./communityWorld";
vi.mock("../../core/src/identity", async importOriginal => (await import("../../core/test/support/verifyOnce")).verifyOnce(await importOriginal()));
// covers: calls.group.p2p, groups.hubs

const presence = (action: "join" | "heartbeat" | "leave", sessionId: string) => ({ action, sessionId, mic: true, camera: false, screen: false });

/**
 * A private group's call without a call node (WISP 603) when the group runs on hubs (WISP 902 § Hubs, past 16
 * members): a member keeps edges with its hubs alone and the call's frames go on edges only, so two members that are
 * not hubs would never hear each other. The engine keeps every member out of the call there (`p2pCallRefusal`), ends
 * a place held from before the group moved onto hubs with a leave, and lets the call be joined again once the group
 * is back to 16. Headless engines: the real `Groups`, `MeshHubs` and `GroupMeshCalls`, links in memory, a simulated clock.
 */
describe("a P2P group call in a private group on hubs", () => {
  it("is refused on hubs, ends a call joined before the group moved onto them, and is joined again back at 16", async () => {
    const world = new CommunityWorld();
    const hubAt = [2, 5];
    const admin = world.add("admin");
    const id = await admin.groups.create("Big call", "mesh");
    const link = await admin.groups.enableLink(id);
    const peers: Peer[] = [admin];
    const join = async (i: number) => {
      const p = world.add(`p${i}`, undefined, { staysOnline: hubAt.includes(i) });
      await p.groups.joinByLink(link);
      await world.until(() => world.member(p, id), 5 * 60_000, 500);
      return p;
    };
    for (let i = 1; i < 16; i++) peers.push(await join(i));
    const view = (p: Peer) => world.view(p, id)!;
    const keyOf = (p: Peer) => view(p).myKey!;
    const inCall = (p: Peer) => (view(p).p2pCall?.occupants ?? []).map(o => o.key);
    await world.until(() => peers.every(p => view(p).members.length === 16 && view(p).members.every(m => m.online) && view(p).canSend && view(p).epoch === view(admin).epoch), 10 * 60_000);
    const [a, b, c] = [peers[7], peers[9], peers[11]], hubs = hubAt.map(i => peers[i]);

    // 16 members, a full mesh: the call is joined, and everyone sees who is in it.
    expect(peers.some(p => view(p).hubs)).toBe(false);
    expect(a.groups.p2pCallRefusal(id)).toBeUndefined();
    expect(a.groups.sendP2PCallPresence(id, presence("join", "a-session-1"))).toBe(true);
    expect(b.groups.sendP2PCallPresence(id, presence("join", "b-session-1"))).toBe(true);
    await world.settle();
    expect(inCall(c).sort()).toEqual([keyOf(a), keyOf(b)].sort());
    for (const h of hubs) expect(inCall(h)).toContain(keyOf(a));

    // A 17th member: the group moves onto hubs while A and B are in the call, saying a heartbeat every 10 s.
    peers.push(await join(16));
    let refused: number | undefined;
    for (let s = 0; s < 15 * 60 && refused === undefined; s++) {
      await world.run(1_000);
      if (s % 10 !== 0) continue;
      const took = a.groups.sendP2PCallPresence(id, presence("heartbeat", "a-session-1"));
      b.groups.sendP2PCallPresence(id, presence("heartbeat", "b-session-1"));
      if (!took) refused = s;
      // Its call goes on as long as the engine takes A's heartbeat: the group is still a full mesh for A.
      else expect(view(a).hubs).toBeUndefined();
    }
    // The heartbeat after the move is refused, for the reason the view shows: A's place went, said to its hubs.
    expect(refused).toBeDefined();
    expect(view(a).hubs).toEqual({ hub: false });
    expect(a.groups.p2pCallRefusal(id)).toBe("hubs");
    expect(view(a).p2pCall?.here).toBeUndefined();
    await world.settle();
    for (const h of hubs) expect(inCall(h)).not.toContain(keyOf(a));

    // On hubs, nothing of a join goes out, for a member or a hub, nor a signal.
    const wire: string[] = [];
    world.drop = (from, _to, frame) => { if (frame.t === GROUP_CALL_P2P_FRAME) wire.push(from.name); return false; };
    expect(a.groups.sendP2PCallPresence(id, presence("join", "a-session-2"))).toBe(false);
    expect(view(a).p2pCall?.here).toBeUndefined();
    expect(a.groups.sendP2PCallSignal(id, { to: keyOf(b), fromSessionId: "a-session-2", signalType: "bye" })).toBe(false);
    expect(hubs[0].groups.p2pCallRefusal(id)).toBe("hubs");
    expect(hubs[0].groups.sendP2PCallPresence(id, presence("join", "hub-session-1"))).toBe(false);
    expect(view(hubs[0]).p2pCall?.here).toBeUndefined();
    await world.settle();
    expect(wire).toEqual([]);
    // A leave is still taken: it gives nobody a place.
    expect(a.groups.sendP2PCallPresence(id, presence("leave", "a-session-2"))).toBe(true);
    world.drop = null;

    // The 17th member is removed: back to 16, a full mesh, and the call is joined again.
    await admin.groups.remove(id, keyOf(peers[16]));
    await world.until(() => peers.slice(0, 16).every(p => !view(p).hubs && view(p).members.length === 16), 10 * 60_000);
    expect(a.groups.p2pCallRefusal(id)).toBeUndefined();
    expect(a.groups.sendP2PCallPresence(id, presence("join", "a-session-3"))).toBe(true);
    expect(view(a).p2pCall?.here).toEqual({ sessionId: "a-session-3" });
  }, 300_000);
});
