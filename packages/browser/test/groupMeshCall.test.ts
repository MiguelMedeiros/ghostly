import { describe, expect, it } from "vitest";
import { GROUP_CALL_P2P_FRAME, createIdentity, sealGroupCallP2P } from "@ghostly/core";
import type { GroupP2PCallSignalIn } from "../src/shared/types";
import { CommunityWorld } from "./communityWorld";
// covers: calls.group.p2p

const FP = "4A:AD:B9:B1:3F:82:18:3B:54:02:12:DF:3E:5D:49:6B:19:E5:7C:AB:3C:9E:9E:2D:3A:6E:8B:7F:1D:C0:A1:FF";
const HOST = "candidate:1467250027 1 udp 2122260223 192.168.1.20 46243 typ host generation 0";
const RELAY = "candidate:3 1 udp 41885439 198.51.100.9 3478 typ relay raddr 203.0.113.7 rport 46243 generation 0";

/** A browser's offer of one audio section, with a key line (`k=`) when `bad`: the sanitizer refuses that one whole. */
function offer({ bad = false } = {}): string {
  return ["v=0", "o=- 46117314 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0", "m=audio 46243 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 203.0.113.7",
    `a=${HOST}`, `a=${RELAY}`, "a=ice-ufrag:Kq9x", "a=ice-pwd:Q2m1yU7tX8nB4vL0pR6sZ3aW", `a=fingerprint:sha-256 ${FP}`, "a=setup:actpass", "a=mid:0",
    "a=sendrecv", "a=rtcp-mux", "a=rtpmap:111 opus/48000/2", "a=x-secret:hidden", ...(bad ? ["k=clear:key"] : [])].join("\r\n") + "\r\n";
}

const presence = (action: "join" | "heartbeat" | "leave", sessionId: string, mic = true) => ({ action, sessionId, mic, camera: false, screen: false });

/**
 * A private group's call without a call node (WISP 603) on headless peers running the real group engine: presences
 * make every member's view of who is in the call, a signal goes to its member alone with its SDP and candidates
 * checked both ways, a member the chain takes out is out of the call, and nothing outside the roster is heard.
 */
describe("P2P group calls on headless peers", { timeout: 120_000 }, () => {
  it("shows who is in the call, carries checked signals to one member, and drops a removed member", async () => {
    const world = new CommunityWorld();
    const heard = new Map<string, GroupP2PCallSignalIn[]>();
    let hideIp = false;
    const add = (name: string) => world.add(name, () => ({
      groupCallSignal: (_g, signal) => heard.set(name, [...(heard.get(name) ?? []), signal]),
      relayOnly: () => name === "alice" && hideIp,
    }));
    const alice = add("alice"), bob = add("bob"), carol = add("carol");
    const id = await alice.groups.create("Call crew", "mesh");
    const link = await alice.groups.enableLink(id);
    for (const m of [bob, carol]) await m.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m, id) && world.view(m, id)!.members.length === 3), 10 * 60_000);
    await world.until(() => [alice, bob, carol].every(m => world.view(m, id)!.members.filter(x => !x.me).every(x => x.online)), 5 * 60_000);
    const key = (p: typeof alice) => world.view(p, id)!.myKey!;
    const call = (p: typeof alice) => world.view(p, id)!.p2pCall;
    expect(call(bob)).toBeUndefined();

    // Alice joins: everyone sees her, sealed on the wire (what she sends is not in the clear).
    const wire: Record<string, unknown>[] = [];
    world.drop = (_from, _to, frame) => { if (frame.t === GROUP_CALL_P2P_FRAME) wire.push(frame); return false; };
    expect(alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-1"))).toBe(true);
    await world.settle();
    expect(wire.length).toBe(2);
    expect(JSON.stringify(wire)).not.toContain("alice-session-1");
    for (const m of [bob, carol]) expect(call(m)).toEqual({ occupants: [{ key: key(alice), sessionId: "alice-session-1", mic: true, camera: false, screen: false }], full: false });
    expect(call(alice)).toEqual({ occupants: [], full: false, here: { sessionId: "alice-session-1" } });

    // Bob joins: Alice answers his join with a heartbeat at once, so he sees her without waiting 10 s.
    wire.length = 0;
    bob.groups.sendP2PCallPresence(id, presence("join", "bob-session-1"));
    await world.settle();
    expect(call(alice)!.occupants.map(o => o.key)).toEqual([key(bob)]);
    expect(call(carol)!.occupants.map(o => o.key).sort()).toEqual([key(alice), key(bob)].sort());

    // An offer goes on the edge to Bob alone, cleaned: no key line, no unknown attribute, the o= address gone.
    wire.length = 0;
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", toSessionId: "bob-session-1", signalType: "offer", sdp: offer() })).toBe(true);
    await world.settle();
    expect(wire.length).toBe(1);
    const got = heard.get("bob")!;
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ from: key(alice), fromSessionId: "alice-session-1", toSessionId: "bob-session-1", signalType: "offer" });
    expect(got[0].sdp).toContain("a=candidate:1467250027");
    expect(got[0].sdp).not.toContain("x-secret");
    expect(got[0].sdp).not.toContain("127.0.0.1");
    expect(heard.get("carol")).toBeUndefined();

    // An SDP the sanitizer refuses never leaves; with Hide my IP, only relay candidates do.
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", signalType: "offer", sdp: offer({ bad: true }) })).toBe(false);
    hideIp = true;
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", signalType: "candidates", candidates: [HOST] })).toBe(false);
    alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", signalType: "candidates", candidates: [HOST, RELAY] });
    await world.settle();
    expect(heard.get("bob")!.at(-1)!.candidates).toEqual(["candidate:3 1 udp 41885439 198.51.100.9 3478 typ relay generation 0"]);
    // A signal for a session that is not this side's is not handed to the page.
    alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", toSessionId: "bob-session-0", signalType: "candidates", candidates: [RELAY] });
    await world.settle();
    expect(heard.get("bob")).toHaveLength(2);

    // An answerer's restart request (no SDP) goes through even under Hide my IP; a restart with a bad SDP is refused.
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", toSessionId: "bob-session-1", signalType: "restart" })).toBe(true);
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", toSessionId: "bob-session-1", signalType: "restart", sdp: offer({ bad: true }) })).toBe(false);
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-1", toSessionId: "bob-session-1", signalType: "restart", sdp: "" })).toBe(false);
    await world.settle();
    expect(heard.get("bob")!.at(-1)).toEqual({ from: key(alice), fromSessionId: "alice-session-1", toSessionId: "bob-session-1", signalType: "restart" });

    // Someone outside the group, even with a frame sealed right: never in the call.
    const stranger = createIdentity().pubKeyZ32;
    const epoch = world.view(carol, id)!.epoch!;
    const secret = (await carol.store.getGroups()).find(g => g.id === id)!.state!.secrets[epoch];
    await carol.groups.handleEdgeFrame(id, stranger, sealGroupCallP2P(id, epoch, secret, stranger, { kind: "presence", action: "join", sessionId: "stranger-01", seq: 1, mic: true, camera: false, screen: false }));
    expect(call(carol)!.occupants.map(o => o.key)).not.toContain(stranger);

    // Bob is removed from the group: out of everyone's call at once.
    await alice.groups.remove(id, key(bob));
    await world.until(() => !world.view(carol, id)!.members.some(m => m.key === key(bob)), 5 * 60_000);
    expect(call(carol)!.occupants.map(o => o.key)).toEqual([key(alice)]);
    expect(call(alice)).toEqual({ occupants: [], full: false, here: { sessionId: "alice-session-1" } });

    // Alice leaves: nobody is in the call.
    alice.groups.sendP2PCallPresence(id, presence("leave", "alice-session-1"));
    await world.settle();
    expect(call(carol)).toBeUndefined();
    expect(call(alice)).toBeUndefined();
  });

  it("drops a signal for the session this side left, and a late leave of it keeps the session after", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Again", "mesh");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id) && [alice, bob].every(p => world.view(p, id)!.members.filter(x => !x.me).every(x => x.online)), 10 * 60_000);
    const key = (p: typeof alice) => world.view(p, id)!.myKey!;
    alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-1"));
    bob.groups.sendP2PCallPresence(id, presence("join", "bob-session-1"));
    await world.settle();
    expect(world.view(alice, id)!.p2pCall!.occupants.map(o => o.key)).toEqual([key(bob)]);

    // Alice leaves and comes back as a new session; Bob's goodbye to her first session comes after: she is still in
    // the call with him (before, it took Bob out of her call).
    alice.groups.sendP2PCallPresence(id, presence("leave", "alice-session-1"));
    alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-2"));
    expect(bob.groups.sendP2PCallSignal(id, { to: key(alice), fromSessionId: "bob-session-1", toSessionId: "alice-session-1", signalType: "bye" })).toBe(true);
    await world.settle();
    expect(world.view(alice, id)!.p2pCall!.occupants.map(o => o.key)).toEqual([key(bob)]);

    // A leave of her first session said late (out of order with the join): her second session stays hers, and Bob,
    // who does not hold that session, sends nothing back (a leave gets no answer). A second later, so its seq is new.
    await world.run(1_000);
    const fromBob: unknown[] = [];
    world.drop = (from, _to, frame) => { if (from === bob && frame.t === GROUP_CALL_P2P_FRAME) fromBob.push(frame); return false; };
    alice.groups.sendP2PCallPresence(id, presence("leave", "alice-session-1"));
    await world.settle();
    expect(fromBob).toEqual([]);
    expect(alice.groups.sendP2PCallSignal(id, { to: key(bob), fromSessionId: "alice-session-2", toSessionId: "bob-session-1", signalType: "offer", sdp: offer() })).toBe(true);
  });

  it("carries a community's call through its hub while its admin names no call node, and keeps none of it", async () => {
    const world = new CommunityWorld();
    const heard = new Map<string, GroupP2PCallSignalIn[]>();
    const add = (name: string) => world.add(name, () => ({ groupCallSignal: (_g, signal) => heard.set(name, [...(heard.get(name) ?? []), signal]) }));
    const alice = add("alice"), bob = add("bob"), carol = add("carol");
    const id = await alice.groups.create("Town");
    const link = await alice.groups.enableLink(id);
    for (const m of [bob, carol]) await m.groups.joinByLink(link);
    await world.until(() => [bob, carol].every(m => world.member(m, id) && world.view(m, id)!.members.length === 3), 10 * 60_000);
    await world.run(60_000);
    const everyone = [alice, bob, carol];
    const hub = everyone.find(p => p.groups.communities.isHub(id))!;
    expect(hub, "a hub carries the others").toBeDefined();
    const [x, y] = everyone.filter(p => p !== hub);
    const key = (p: typeof alice) => world.view(p, id)!.myKey!;
    const call = (p: typeof alice) => world.view(p, id)!.p2pCall;
    const rows = await Promise.all(everyone.map(p => p.groups.messages(id).then(m => m.length)));
    const kept = () => everyone.map(p => p.groups.communities.session(id)!.state.store.length);
    const keptBefore = kept();

    // Nothing goes between x and y but through the hub.
    world.drop = (from, to) => (from === x && to === y) || (from === y && to === x);
    expect(x.groups.sendP2PCallPresence(id, presence("join", "x-session-1"))).toBe(true);
    await world.settle();
    for (const p of [hub, y]) expect(call(p)).toEqual({ occupants: [{ key: key(x), sessionId: "x-session-1", mic: true, camera: false, screen: false }], full: false });
    expect(y.groups.sendP2PCallPresence(id, presence("join", "y-session-1"))).toBe(true);
    await world.settle();
    expect(call(x)!.occupants.map(o => o.key)).toEqual([key(y)]);

    // A signal reaches its member alone, cleaned, through the hub, which carries it without opening it.
    expect(x.groups.sendP2PCallSignal(id, { to: key(y), fromSessionId: "x-session-1", toSessionId: "y-session-1", signalType: "offer", sdp: offer() })).toBe(true);
    await world.settle();
    const got = heard.get(y.name)!;
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ from: key(x), fromSessionId: "x-session-1", toSessionId: "y-session-1", signalType: "offer" });
    expect(got[0].sdp).not.toContain("x-secret");
    expect(heard.get(hub.name)).toBeUndefined();
    expect(y.groups.sendP2PCallSignal(id, { to: key(x), fromSessionId: "y-session-1", toSessionId: "x-session-1", signalType: "restart" })).toBe(true);
    await world.settle();
    expect(heard.get(x.name)).toEqual([{ from: key(y), fromSessionId: "y-session-1", toSessionId: "x-session-1", signalType: "restart" }]);

    // Nothing of the call is in anyone's history, nor among the frames a member back from away is handed.
    expect(await Promise.all(everyone.map(p => p.groups.messages(id).then(m => m.length)))).toEqual(rows);
    expect(kept()).toEqual(keptBefore);

    // The admin names a call node: calls go through it, and nothing of this one stands.
    world.drop = null;
    await alice.groups.setCall(id, "https://sfu.example.com");
    await world.until(() => everyone.every(p => world.view(p, id)!.call?.sfu === "https://sfu.example.com"), 5 * 60_000);
    for (const p of everyone) expect(call(p)).toBeUndefined();
    expect(x.groups.sendP2PCallPresence(id, presence("heartbeat", "x-session-1"))).toBe(false);
  });

  it("takes a member out after 30 s without a word", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Quiet", "mesh");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id) && world.view(alice, id)!.members.filter(x => !x.me).every(x => x.online), 10 * 60_000);
    bob.groups.sendP2PCallPresence(id, presence("join", "bob-session-1"));
    await world.settle();
    expect(world.view(alice, id)!.p2pCall?.occupants).toHaveLength(1);
    await world.run(31_000);
    expect(world.view(alice, id)!.p2pCall).toBeUndefined();
  });

  it("lets this side's own place go after 30 s without a word from its page", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Closed tab", "mesh");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id) && [alice, bob].every(p => world.view(p, id)!.members.filter(x => !x.me).every(x => x.online)), 10 * 60_000);
    // Alice's page joins, then goes without a leave (the extension's tab closed: its engine runs on without it).
    alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-1"));
    await world.settle();
    expect(world.view(alice, id)!.p2pCall).toEqual({ occupants: [], full: false, here: { sessionId: "alice-session-1" } });
    await world.run(31_000);
    expect(world.view(alice, id)!.p2pCall).toBeUndefined();

    // Bob comes in later: Alice's engine no longer answers for a call nobody on her side is in.
    bob.groups.sendP2PCallPresence(id, presence("join", "bob-session-1"));
    await world.settle();
    expect(world.view(bob, id)!.p2pCall).toEqual({ occupants: [], full: false, here: { sessionId: "bob-session-1" } });
    expect(alice.groups.sendP2PCallSignal(id, { to: world.view(bob, id)!.myKey!, fromSessionId: "alice-session-1", toSessionId: "bob-session-1", signalType: "bye" })).toBe(false);

    // Her page heard again (a heartbeat of that session) takes the place back.
    expect(alice.groups.sendP2PCallPresence(id, presence("heartbeat", "alice-session-1"))).toBe(true);
    await world.settle();
    expect(world.view(bob, id)!.p2pCall!.occupants.map(o => o.sessionId)).toEqual(["alice-session-1"]);
  });

  it("tells a member back on a heartbeat after 30 s asleep who is in the call at once", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Asleep", "mesh");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id) && [alice, bob].every(p => world.view(p, id)!.members.filter(x => !x.me).every(x => x.online)), 10 * 60_000);
    const key = (p: typeof alice) => world.view(p, id)!.myKey!;
    alice.groups.sendP2PCallPresence(id, presence("join", "alice-session-1"));
    bob.groups.sendP2PCallPresence(id, presence("join", "bob-session-1"));
    await world.settle();
    expect(world.view(bob, id)!.p2pCall!.occupants.map(o => o.key)).toEqual([key(alice)]);

    // Bob's device sleeps 35 s: his page says nothing and hears none of the call, while Alice beats every 10 s.
    world.drop = (from, to, frame) => frame.t === GROUP_CALL_P2P_FRAME && (from === bob || to === bob);
    for (let beat = 0; beat < 3; beat++) {
      await world.run(10_000);
      expect(alice.groups.sendP2PCallPresence(id, presence("heartbeat", "alice-session-1"))).toBe(true);
    }
    await world.run(5_000);
    await world.settle();
    expect(world.view(alice, id)!.p2pCall!.occupants).toEqual([]);
    expect(world.view(bob, id)!.p2pCall).toBeUndefined();

    // He wakes and his page beats again for the same session: Alice takes him back and answers at once, so he sees her
    // before her next heartbeat.
    world.drop = null;
    expect(bob.groups.sendP2PCallPresence(id, presence("heartbeat", "bob-session-1"))).toBe(true);
    await world.settle();
    expect(world.view(alice, id)!.p2pCall!.occupants.map(o => o.key)).toEqual([key(bob)]);
    expect(world.view(bob, id)!.p2pCall!.occupants.map(o => o.key)).toEqual([key(alice)]);
  });
});
