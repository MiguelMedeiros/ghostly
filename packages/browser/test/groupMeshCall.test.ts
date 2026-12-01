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
    expect(call(alice)).toEqual({ occupants: [], full: false });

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
    expect(call(alice)).toEqual({ occupants: [], full: false });

    // Alice leaves: nobody is in the call.
    alice.groups.sendP2PCallPresence(id, presence("leave", "alice-session-1"));
    await world.settle();
    expect(call(carol)).toBeUndefined();
    expect(call(alice)).toBeUndefined();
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
});
