// covers: calls.group.p2p
import { describe, expect, it } from "vitest";
import { CommunityWorld } from "./communityWorld";

const presence = (action: "join" | "heartbeat" | "leave", sessionId: string) => ({ action, sessionId, mic: true, camera: false, screen: false });

/**
 * One engine serving several pages (the extension's tabs) in a group's call without a call node (WISP 603): the page
 * in the call keeps it while it is heard, another page's session is refused instead of taking the place in turns,
 * and the view says which session of this side is in the call.
 */
describe("P2P group calls from two pages on one engine", { timeout: 120_000 }, () => {
  async function inCall() {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Two tabs", "mesh");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id) && [alice, bob].every(p => world.view(p, id)!.members.filter(x => !x.me).every(x => x.online)), 10 * 60_000);
    const key = (p: typeof alice) => world.view(p, id)!.myKey!;
    const call = (p: typeof alice) => world.view(p, id)!.p2pCall;
    const aliceSessions = () => call(bob)?.occupants.filter(o => o.key === key(alice)).map(o => o.sessionId) ?? [];
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-tab-a"))).toBe(true);
    expect(bob.groups.sendP2PCallPresence(id, presence("join", "bob-1"))).toBe(true);
    await world.settle();
    expect(aliceSessions()).toEqual(["alice-tab-a"]);
    return { world, alice, bob, id, key, call, aliceSessions };
  }

  it("refuses a second page's session while the first is heard, so heartbeats never flip it", async () => {
    const { world, alice, bob, id, key, call, aliceSessions } = await inCall();

    // Tab B joins the same group's call: refused, and Bob still sees tab A's session alone.
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-tab-b"))).toBe(false);
    await world.settle();
    expect(aliceSessions()).toEqual(["alice-tab-a"]);
    // Tab A's signals still go, tab B's do not.
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-tab-a", toSessionId: "bob-1", signalType: "restart" })).toBe(true);
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-tab-b", toSessionId: "bob-1", signalType: "restart" })).toBe(false);

    // Both tabs keep beating every 10 s: tab A's place never moves.
    for (let beat = 0; beat < 3; beat++) {
      await world.run(5_000);
      expect(alice.groups.sendP2PCallPresence(id, presence("heartbeat", "alice-tab-b"))).toBe(false);
      await world.run(5_000);
      expect(alice.groups.sendP2PCallPresence(id, presence("heartbeat", "alice-tab-a"))).toBe(true);
      expect(bob.groups.sendP2PCallPresence(id, presence("heartbeat", "bob-1"))).toBe(true);
      await world.settle();
      expect(aliceSessions()).toEqual(["alice-tab-a"]);
    }
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-tab-a", toSessionId: "bob-1", signalType: "restart" })).toBe(true);
    // Every tab reads which session of this side is in the call: tab B's button says so instead of Join call.
    expect(call(alice)!.here).toEqual({ sessionId: "alice-tab-a" });
  });

  it("lets one page leave and join again at once, and another page in once the first left", async () => {
    const { world, alice, id, call, aliceSessions } = await inCall();

    // A quick leave and join in the same tab (Hide my IP turned on): the new session takes the place.
    expect(alice.groups.sendP2PCallPresence(id, presence("leave", "alice-tab-a"))).toBe(true);
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-tab-a2"))).toBe(true);
    await world.settle();
    expect(aliceSessions()).toEqual(["alice-tab-a2"]);
    expect(call(alice)!.here).toEqual({ sessionId: "alice-tab-a2" });

    // Tab A leaves: tab B joins.
    alice.groups.sendP2PCallPresence(id, presence("leave", "alice-tab-a2"));
    expect(call(alice)?.here).toBeUndefined();
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-tab-b"))).toBe(true);
    await world.settle();
    expect(aliceSessions()).toEqual(["alice-tab-b"]);
    expect(call(alice)!.here).toEqual({ sessionId: "alice-tab-b" });
  });

  it("lets another page in 30 s after the one in the call closed without a word", async () => {
    const { world, alice, bob, id, call, aliceSessions } = await inCall();
    // Tab A closes (no leave). Within 30 s of its last word, tab B is still refused.
    await world.run(20_000);
    expect(bob.groups.sendP2PCallPresence(id, presence("heartbeat", "bob-1"))).toBe(true);
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-tab-b"))).toBe(false);
    await world.run(11_000);
    expect(bob.groups.sendP2PCallPresence(id, presence("heartbeat", "bob-1"))).toBe(true);
    await world.settle();
    // Gone from the view, so no tab reads the call as held elsewhere, and tab B joins.
    expect(call(alice)?.here).toBeUndefined();
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-tab-b"))).toBe(true);
    await world.settle();
    expect(aliceSessions()).toEqual(["alice-tab-b"]);
  });
});
