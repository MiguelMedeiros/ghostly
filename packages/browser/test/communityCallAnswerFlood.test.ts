// covers: calls.group.p2p
import { afterEach, describe, expect, it, vi } from "vitest";
import { GROUP_CALL_P2P_FRAME } from "@ghostly/core";
import type { GroupP2PCallSignalIn } from "../src/shared/types";
import { CommunityWorld, type Peer } from "./communityWorld";

const presence = (action: "join" | "heartbeat" | "leave", sessionId: string) => ({ action, sessionId, mic: true, camera: false, screen: false });

/**
 * In a community a call's presence goes to every member, the heartbeat a member in the call answers someone new with
 * too. A receiver takes 10 frames a second from each member (WISP 603 § Rate): "a member flooding frames is held, and
 * nobody else". Answered one by one, a member flooding joins of made-up sessions had every member in the call send
 * the whole community a heartbeat for each, over that member's own rate, and their offers, answers and candidates
 * were dropped.
 */
describe("a community member flooding a call's joins is held alone", { timeout: 300_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("two members flooding 10 joins a second each cost Bob none of his signals to Carol", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const heard = new Map<string, GroupP2PCallSignalIn[]>();
    const add = (name: string) => world.add(name, () => ({ groupCallSignal: (_g, s) => heard.set(name, [...(heard.get(name) ?? []), s]) }));
    const alice = add("alice"), bob = add("bob"), carol = add("carol"), dave = add("dave");
    const id = await alice.groups.create("Town");
    const link = await alice.groups.enableLink(id);
    for (const p of [bob, carol, dave]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.until(() => [alice, bob, carol, dave].every(p => world.view(p, id)!.members.length === 4), 10 * 60_000);
    await world.run(60_000);
    const key = (p: Peer) => world.view(p, id)!.myKey!;
    // Carol is no hub here: every frame she sends is her own.
    expect(carol.groups.communities.isHub(id)).toBe(false);
    let carolSent = 0;
    world.drop = (from, _to, frame) => { if (from === carol && frame.t === "group-msg") carolSent++; return false; };

    const flooders = [alice, dave].map(p => ({ name: p.name, session: p.groups.communities.session(id)! }));
    let seq = 1_000, n = 0, asked = 0;
    for (let s = 0; s < 30; s++) {
      if (s % 10 === 0) for (const p of [bob, carol]) {
        expect(p.groups.sendP2PCallPresence(id, presence(s ? "heartbeat" : "join", `${p.name}-session-1`))).toBe(true);
      }
      seq++;
      for (let j = 0; j < 10; j++) {
        n++;
        for (const f of flooders) {
          const sent = await f.session.sendApp({ t: GROUP_CALL_P2P_FRAME, m: { kind: "presence", seq: seq * 100 + j, ...presence("join", `${f.name}-made-up-${n}`) } }, f.name, world.now);
          expect("error" in sent).toBe(false);
        }
      }
      await world.settle();
      expect(bob.groups.sendP2PCallSignal(id, { to: key(carol), fromSessionId: "bob-session-1", toSessionId: "carol-session-1", signalType: "candidates",
        candidates: ["candidate:1 1 udp 2122260223 192.0.2.7 50000 typ host"] })).toBe(true);
      asked++;
      await world.run(1_000);
    }
    await world.settle();

    expect((heard.get(carol.name) ?? []).filter(s => s.from === key(bob))).toHaveLength(asked);
    // Her three heartbeats and an answer a second, not one for each of the 600 joins: someone new is still answered.
    expect(carolSent).toBeLessThanOrEqual(3 + 31);
    expect(carolSent).toBeGreaterThanOrEqual(3 + 27);
    // Both still in the call for everyone.
    for (const p of [alice, dave]) expect(world.view(p, id)!.p2pCall!.occupants.map(o => o.sessionId)).toEqual(expect.arrayContaining(["bob-session-1", "carol-session-1"]));
  });
});
