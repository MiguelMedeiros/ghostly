// covers: groups.reactions, groups.hubs
import { afterEach, describe, expect, it, vi } from "vitest";
import { MESH_HUBS } from "@ghostly/core";
import { CommunityWorld, sameRun, type Peer } from "./communityWorld";
vi.mock("../../core/src/identity", async importOriginal => (await import("../../core/test/support/verifyOnce")).verifyOnce(await importOriginal()));

/**
 * A hub passes on each member's signed reactions at most `REACTION_LIMITS.receive` a window, as a member would take them
 * (WISP 902 · Group Mesh § Hubs). Old copies of a member's reactions said to a hub again (any member got them from the
 * hubs) filled that member's window there, and the member's new reaction that came next was dropped: members it reaches
 * only through hubs never got it. Past the window, the highest numbers now wait and go first, so a newer one always
 * goes on. On headless engines (the real `Groups`, `MeshHubs` and `GroupSession`; links in memory, simulated clock).
 */

type Took = { member: string; id: string; e: string; n: number };
const reactions = new Map<Peer, Took[]>();
let restore = () => {};

afterEach(() => { restore(); restore = () => {}; vi.restoreAllMocks(); reactions.clear(); });

describe("a member's reactions on hubs", () => {
  it("a new one goes on though another member says that member's old ones to the hubs again, a window's worth at a time", async () => {
    const world = new CommunityWorld();
    restore = sameRun(world, 7);
    const hooks = (p: Peer) => ({ groupReaction: (_g: string, member: string, r: { id: string; e: string; n: number }) => { reactions.set(p, [...reactions.get(p) ?? [], { member, ...r }]); } });
    const admin = world.add("admin", hooks);
    const id = await admin.groups.create("Reactions", "mesh");
    const link = await admin.groups.enableLink(id);
    const peers = [admin];
    for (let i = 1; i < 20; i++) {
      const p = world.add(`p${i}`, hooks, { staysOnline: i === 2 || i === 5 });
      await p.groups.joinByLink(link);
      await world.until(() => world.member(p, id), 5 * 60_000, 500);
      peers.push(p);
    }
    const view = (p: Peer) => world.view(p, id)!, keyOf = (p: Peer) => view(p).myKey!;
    const edgesOf = (p: Peer) => [...p.links.values()].filter(e => e.kind === "edge" && e.g === id);
    const hubs = [peers[2], peers[5]], others = peers.filter(p => !hubs.includes(p));
    await world.until(() => others.every(p => !!view(p).hubs) && others.every(p => edgesOf(p).length <= MESH_HUBS.hubsPerMember + (p === admin ? 1 : 0)), 10 * 60_000, 1000);

    const reactor = others[3], other = others[7], reactorKey = keyOf(reactor), otherKey = keyOf(other);
    const message = (i: number) => `${keyOf(others[4])}:0:${i}`;
    // Members that reach the reactor only through the hubs.
    const watchers = others.filter(p => p !== reactor && p !== other && !edgesOf(p).some(e => e.peer === reactorKey));
    expect(watchers.length).toBeGreaterThanOrEqual(5);
    const say = async (from: Peer, frame: Record<string, unknown>) => { for (const hub of hubs) await hub.groups.handleEdgeFrame(id, keyOf(from), structuredClone(frame)); };

    // The reactor's 30 reactions, which every member takes from the hubs.
    const old: Record<string, unknown>[] = [];
    for (let i = 0; i < 30; i++) {
      const wire = { id: message(i), e: "👍", n: Date.now() + i };
      const signed = { g: id, ...wire, ...reactor.groups.signReaction(id, wire) };
      old.push(signed);
      await say(reactor, { t: "group-react", ...signed });
    }
    await world.run(11_000);
    for (const p of watchers) expect(reactions.get(p)?.filter(r => r.member === reactorKey).length, p.name).toBe(30);

    // Another member's own reactions on made-up messages, a window's worth at a time: the hubs forget what they took.
    for (let round = 0; round < 9; round++) {
      for (let i = 0; i < 30; i++) {
        const wire = { id: `${otherKey}:9:${round * 30 + i}`, e: "😂", n: Date.now() + i };
        await say(other, { t: "group-react", g: id, ...wire, ...other.groups.signReaction(id, wire) });
      }
      await world.run(10_500);
    }

    // It says the reactor's old ones to the hubs again, as a hub's copies; then the reactor reacts anew.
    for (const signed of old) await say(other, { t: "group-reacted", ...signed });
    const wire = { id: message(0), e: "❤️", n: Date.now() + 1_000 };
    await say(reactor, { t: "group-react", g: id, ...wire, ...reactor.groups.signReaction(id, wire) });
    await world.run(11_000);
    // Before: none of them (each hub had passed on 30 of the reactor's that window, and dropped its new one).
    const missing = watchers.filter(p => !reactions.get(p)?.some(r => r.member === reactorKey && r.id === wire.id && r.n === wire.n));
    expect(missing.map(p => p.name)).toEqual([]);
  }, 600_000);
});
