// covers: calls.group.p2p
import { describe, expect, it, vi } from "vitest";
import { GROUP_CALL_P2P_FRAME } from "@ghostly/core";
import type { GroupP2PCallSignalIn } from "../src/shared/types";
import { CommunityWorld, type Peer } from "./communityWorld";
vi.mock("../../core/src/identity", async importOriginal => (await import("../../core/test/support/verifyOnce")).verifyOnce(await importOriginal()));

const FP = "4A:AD:B9:B1:3F:82:18:3B:54:02:12:DF:3E:5D:49:6B:19:E5:7C:AB:3C:9E:9E:2D:3A:6E:8B:7F:1D:C0:A1:FF";
const offer = () => ["v=0", "o=- 46117314 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:Kq9x", "a=ice-pwd:Q2m1yU7tX8nB4vL0pR6sZ3aW", `a=fingerprint:sha-256 ${FP}`, "a=setup:actpass", "a=mid:0",
  "a=sendrecv", "a=rtcp-mux", "a=rtpmap:111 opus/48000/2"].join("\r\n") + "\r\n";
const presence = (action: "join" | "heartbeat" | "leave", sessionId: string) => ({ action, sessionId, mic: true, camera: false, screen: false });

/**
 * Two members press Join at the same moment in a private group's call of 7 (WISP 603 § The call): their joins cross,
 * so some members hear one first and the others the other. Every member still works out the same 8, and the one whose
 * key sorts last is out on its own app too, its page's next presence refused.
 */
describe("P2P group call: two joins that cross into a call of 7", { timeout: 600_000 }, () => {
  it("every member lists the same 8, and the ninth is out of the call", async () => {
    const world = new CommunityWorld();
    const heard = new Map<string, GroupP2PCallSignalIn[]>();
    const add = (name: string) => world.add(name, () => ({ groupCallSignal: (_g: string, s: GroupP2PCallSignalIn) => heard.set(name, [...(heard.get(name) ?? []), s]) }));
    const admin = add("p0");
    const id = await admin.groups.create("Call", "mesh");
    const link = await admin.groups.enableLink(id);
    const peers = [admin];
    for (let n = 1; n < 9; n++) {
      const p = add(`p${n}`);
      await p.groups.joinByLink(link);
      await world.until(() => world.member(p, id), 5 * 60_000, 500);
      peers.push(p);
    }
    await world.until(() => peers.every(p => world.view(p, id)!.members.length === 9 && world.view(p, id)!.members.filter(m => !m.me).every(m => m.online)), 10 * 60_000);
    const key = (p: Peer) => world.view(p, id)!.myKey!;
    const call = (p: Peer) => world.view(p, id)!.p2pCall;
    const session = (p: Peer) => `${p.name}-session-1`;

    // The 7 in the call hold the keys that sort first; of the two who join, the first (`h`) stays and `i` gives way.
    const sorted = [...peers].sort((a, b) => (key(a) < key(b) ? -1 : 1));
    const inCall = sorted.slice(0, 7), [h, i] = sorted.slice(7);
    for (const p of inCall) expect(p.groups.sendP2PCallPresence(id, presence("join", session(p)))).toBe(true);
    await world.settle();
    for (const p of [h, i]) expect(call(p)).toMatchObject({ full: false });

    // Both join, each seeing 7; their frames are held and handed over crossed: the even ones of the 7 hear h first.
    const held: { from: Peer; to: Peer; frame: Record<string, unknown> }[] = [];
    world.drop = (from, to, frame) => { if (frame.t === GROUP_CALL_P2P_FRAME && (from === h || from === i)) { held.push({ from, to, frame }); return true; } return false; };
    expect(h.groups.sendP2PCallPresence(id, presence("join", session(h)))).toBe(true);
    expect(i.groups.sendP2PCallPresence(id, presence("join", session(i)))).toBe(true);
    await world.settle();
    world.drop = null;
    for (const r of peers) {
      const order = r === h || r === i || inCall.indexOf(r) % 2 === 0 ? [h, i] : [i, h];
      for (const f of order) for (const item of held.filter(x => x.from === f && x.to === r)) await r.groups.handleEdgeFrame(id, key(f), item.frame);
    }
    await world.settle();

    // A minute of heartbeats: the page of `i` still says them until it hears it is out, and each is refused.
    const iSaid: boolean[] = [];
    for (let t = 0; t < 6; t++) {
      for (const p of [...inCall, h]) expect(p.groups.sendP2PCallPresence(id, presence("heartbeat", session(p)))).toBe(true);
      iSaid.push(i.groups.sendP2PCallPresence(id, presence("heartbeat", session(i))));
      await world.run(10_000);
    }
    expect(iSaid).toEqual([false, false, false, false, false, false]);

    const eight = [...inCall, h].map(key).sort();
    for (const p of [...inCall, h]) expect([...call(p)!.occupants.map(o => o.key), key(p)].sort()).toEqual(eight);
    // `i` holds no place: the 8 are the others, and the call is full.
    expect(call(i)).toMatchObject({ full: true });
    expect(call(i)!.occupants.map(o => o.key).sort()).toEqual(eight);

    // A member that heard `i` first takes `h`'s signal now.
    const target = inCall[1];
    const before = (heard.get(target.name) ?? []).filter(s => s.from === key(h)).length;
    expect(h.groups.sendP2PCallSignal(id, { to: key(target), fromSessionId: session(h), toSessionId: session(target), signalType: key(h) < key(target) ? "offer" : "answer", sdp: offer() })).toBe(true);
    await world.settle();
    expect((heard.get(target.name) ?? []).filter(s => s.from === key(h)).length).toBe(before + 1);
    // And `i` signals nobody: its session is out of the call.
    expect(i.groups.sendP2PCallSignal(id, { to: key(target), fromSessionId: session(i), toSessionId: session(target), signalType: key(i) < key(target) ? "offer" : "answer", sdp: offer() })).toBe(false);
  });
});
