// covers: calls.group.p2p
import { describe, expect, it, vi } from "vitest";
import { GROUP_CALL_P2P_FRAME } from "@ghostly/core";
import { CommunityWorld, type Peer } from "./communityWorld";
vi.mock("../../core/src/identity", async importOriginal => (await import("../../core/test/support/verifyOnce")).verifyOnce(await importOriginal()));

const presence = (action: "join" | "heartbeat" | "leave", sessionId: string) => ({ action, sessionId, mic: true, camera: false, screen: false });

/**
 * A member joins a private group's call of 8 while one of the 8 has not reached it yet (WISP 603 § The call): it sees 7
 * and joins, and every one of the 8 refuses it. Once it hears the 8th, its own app gives its place away too: it says
 * it left, and its page's next heartbeat is refused, so the page leaves as from a full call.
 */
describe("P2P group call: a join into a call of 8 by an app that heard only 7 of them", { timeout: 600_000 }, () => {
  it("is out on its own app once it hears the 8th, and every member lists the same 8", async () => {
    const world = new CommunityWorld();
    const admin = world.add("p0");
    const id = await admin.groups.create("Call", "mesh");
    const link = await admin.groups.enableLink(id);
    const peers = [admin];
    for (let n = 1; n < 9; n++) {
      const p = world.add(`p${n}`);
      await p.groups.joinByLink(link);
      await world.until(() => world.member(p, id), 5 * 60_000, 500);
      peers.push(p);
    }
    await world.until(() => peers.every(p => world.view(p, id)!.members.length === 9 && world.view(p, id)!.members.filter(m => !m.me).every(m => m.online)), 10 * 60_000);
    const key = (p: Peer) => world.view(p, id)!.myKey!;
    const call = (p: Peer) => world.view(p, id)!.p2pCall;
    const session = (p: Peer) => `${p.name}-session-1`;

    // `n` sorts first, so no crossing join it weighs keys against gives way to it; `m` is one of the 8 it has not heard.
    const [n, ...eight] = [...peers].sort((a, b) => (key(a) < key(b) ? -1 : 1));
    const m = eight[3];
    world.drop = (from, to, frame) => frame.t === GROUP_CALL_P2P_FRAME && from === m && to === n;
    for (const p of eight) expect(p.groups.sendP2PCallPresence(id, presence("join", session(p)))).toBe(true);
    await world.settle();
    for (let t = 0; t < 3; t++) {
      for (const p of eight) p.groups.sendP2PCallPresence(id, presence("heartbeat", session(p)));
      await world.run(10_000);
    }
    expect(call(n)).toMatchObject({ full: false });
    expect(call(n)!.occupants).toHaveLength(7);

    // n sees 7 and joins: its own app takes it, every one of the 8 refuses it.
    expect(n.groups.sendP2PCallPresence(id, presence("join", session(n)))).toBe(true);
    await world.settle();
    for (const p of eight) expect(call(p)!.occupants.map(o => o.key)).not.toContain(key(n));
    expect(call(n)!.here).toEqual({ sessionId: session(n) });

    // m's frames reach n from now on: a minute of heartbeats, n's page saying its own until it hears it is out.
    world.drop = null;
    const nSaid: boolean[] = [];
    for (let t = 0; t < 6; t++) {
      for (const p of eight) expect(p.groups.sendP2PCallPresence(id, presence("heartbeat", session(p)))).toBe(true);
      await world.settle();
      nSaid.push(n.groups.sendP2PCallPresence(id, presence("heartbeat", session(n))));
      await world.run(10_000);
    }
    expect(nSaid).toEqual([false, false, false, false, false, false]);

    const all8 = eight.map(key).sort();
    for (const p of eight) expect([...call(p)!.occupants.map(o => o.key), key(p)].sort()).toEqual(all8);
    // n holds no place: the 8 are the others, and the call is full.
    expect(call(n)).toMatchObject({ full: true });
    expect(call(n)!.here).toBeUndefined();
    expect(call(n)!.occupants.map(o => o.key).sort()).toEqual(all8);
  });
});
