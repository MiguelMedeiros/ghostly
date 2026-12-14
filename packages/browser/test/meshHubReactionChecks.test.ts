// covers: groups.reactions, groups.hubs
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupSession, MESH_HUBS } from "@ghostly/core";
import { CommunityWorld, type Peer } from "./communityWorld";
vi.mock("../../core/src/identity", async importOriginal => (await import("../../core/test/support/verifyOnce")).verifyOnce(await importOriginal()));

/**
 * What a received reaction costs in a private group (WISP 902 · Group Mesh § Hubs): its member's signature is read only
 * when this device passes it on as a hub (or holds a copy kept from when it was one), and a hub's copy of a reaction
 * already taken is dropped before its signature is checked. A copy that counts is still checked: one forged is refused.
 * On headless engines (the real `Groups`, `MeshHubs` and `GroupSession`; links in memory, simulated clock).
 */

interface Built { world: CommunityWorld; id: string; peers: Peer[] }
type Took = { member: string; id: string; e: string; n: number };
const reactions = new Map<Peer, Took[]>();

async function build(n: number, hubs: number[] = []): Promise<Built> {
  const world = new CommunityWorld();
  const hooks = (p: Peer) => ({ groupReaction: (_g: string, member: string, r: { id: string; e: string; n: number }) => { reactions.set(p, [...reactions.get(p) ?? [], { member, ...r }]); } });
  const admin = world.add("admin", hooks, { staysOnline: hubs.includes(0) });
  const id = await admin.groups.create("Reactions", "mesh");
  const link = await admin.groups.enableLink(id);
  const peers = [admin];
  for (let i = 1; i < n; i++) {
    const p = world.add(`p${i}`, hooks, { staysOnline: hubs.includes(i) });
    await p.groups.joinByLink(link);
    await world.until(() => world.member(p, id), 5 * 60_000, 500);
    peers.push(p);
  }
  return { world, id, peers };
}

const view = (b: Built, p: Peer) => b.world.view(p, b.id)!;
const keyOf = (b: Built, p: Peer) => view(b, p).myKey!;
const edgesOf = (b: Built, p: Peer) => [...p.links.values()].filter(e => e.kind === "edge" && e.g === b.id);
const took = (p: Peer, member: string, id: string) => (reactions.get(p) ?? []).filter(r => r.member === member && r.id === id);

/** Every `signedReaction` call (each an Ed25519 check of a signed reaction), by the key of the member whose app made it. */
function countChecks() {
  const spy = vi.spyOn(GroupSession.prototype, "signedReaction");
  return {
    total: () => spy.mock.calls.length,
    by: (key: string) => spy.mock.contexts.filter(s => (s as GroupSession).myKey === key).length,
    reset: () => spy.mockClear(),
  };
}

afterEach(() => { vi.restoreAllMocks(); reactions.clear(); });

describe("the signature of a reaction in a private group", () => {
  it("in a group without hubs, is never checked: each reaction over its member's edge is taken as that member's", async () => {
    const b = await build(3);
    const { world, id, peers } = b;
    await world.until(() => peers.every(p => view(b, p).members.length === 3 && view(b, p).members.every(m => m.online)), 5 * 60_000, 1000);
    const [, reactor, taker] = peers, reactorKey = keyOf(b, reactor), message = `${keyOf(b, peers[0])}:0:0`;
    const checks = countChecks();
    for (let n = 1; n <= 30; n++) {
      const wire = { id: message, e: n % 2 ? "👍" : "❤️", n };
      await taker.groups.handleEdgeFrame(id, reactorKey, { t: "group-react", g: id, ...wire, ...reactor.groups.signReaction(id, wire) });
    }
    // Before: 30 checks, each thrown away (only a hub passes a reaction on).
    expect(checks.total()).toBe(0);
    expect(took(taker, reactorKey, message).map(r => r.n)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  }, 180_000);

  it("on hubs, is checked by the hub that passes it on, and once by each member whichever hubs' copies reach it; a forged copy is refused", async () => {
    const b = await build(20, [2, 5]);
    const { world, id, peers } = b;
    const hubs = [peers[2], peers[5]], others = peers.filter(p => !hubs.includes(p));
    await world.until(() => others.every(p => !!view(b, p).hubs) && others.every(p => edgesOf(b, p).length <= MESH_HUBS.hubsPerMember + (p === peers[0] ? 1 : 0)), 10 * 60_000, 1000);
    const reactor = others[3], reactorKey = keyOf(b, reactor), message = `${keyOf(b, others[4])}:0:0`;
    const checks = countChecks();
    // As the app says it: on each of the reactor's edges (to both hubs).
    const wire = { id: message, e: "👍", n: 1 };
    const frame = { t: "group-react", g: id, ...wire, ...reactor.groups.signReaction(id, wire) };
    for (const hub of hubs) await hub.groups.handleEdgeFrame(id, reactorKey, structuredClone(frame));
    await world.run(2_000);
    // Each hub checked it to pass it on (over the reactor's edge, or the other hub's copy, whichever came first).
    for (const hub of hubs) expect(checks.by(keyOf(b, hub))).toBeGreaterThanOrEqual(1);
    const members = peers.filter(p => p !== reactor);
    // Every member took it; those that are no hub, from whichever hub's copy came first, once (a hub may take it
    // both over the reactor's edge and from the other hub: the reactions store finds the second stale).
    for (const p of members) expect(took(p, reactorKey, message).map(r => r.n), p.name).toEqual(hubs.includes(p) ? expect.arrayContaining([1]) : [1]);
    // Before: each member on both hubs checked both copies (37 checks); now each app checks it at most once.
    for (const p of members) expect(checks.by(keyOf(b, p)), p.name).toBeLessThanOrEqual(1);
    expect(checks.total()).toBeLessThanOrEqual(members.length);

    const member = others[6], hub = hubs.find(h => edgesOf(b, member).some(e => e.peer === keyOf(b, h)))!, hubKey = keyOf(b, hub);
    const copy = { ...frame, t: "group-reacted" };
    checks.reset();
    // Another copy of the reaction it took: dropped unchecked, and not taken again.
    await member.groups.handleEdgeFrame(id, hubKey, structuredClone(copy));
    expect(checks.by(keyOf(b, member))).toBe(0);
    expect(took(member, reactorKey, message)).toHaveLength(1);
    // Forged: a newer number under the reactor's name, with the signature of its n=1 (not of this). Checked, and refused.
    const forged = { ...copy, e: "❤️", n: 2 };
    await member.groups.handleEdgeFrame(id, hubKey, structuredClone(forged));
    expect(checks.by(keyOf(b, member))).toBe(1);
    expect(took(member, reactorKey, message).map(r => r.n)).toEqual([1]);
    // The forged one took nothing's place: the reactor's real n=2 still counts.
    const real = { id: message, e: "❤️", n: 2 };
    await member.groups.handleEdgeFrame(id, hubKey, { t: "group-reacted", g: id, ...real, ...reactor.groups.signReaction(id, real) });
    expect(took(member, reactorKey, message).map(r => `${r.e}#${r.n}`)).toEqual(["👍#1", "❤️#2"]);
    expect(checks.by(keyOf(b, member))).toBe(2);
  }, 300_000);
});
