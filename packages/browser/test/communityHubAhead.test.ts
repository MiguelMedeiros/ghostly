import { describe, expect, it } from "vitest";
import { beaconKeys, beaconRecords, createIdentity, readBeacon } from "@ghostly/core";
import type { Groups } from "../src/engine/groups";
import { CommunityWorld, sameRun, seededRandom, type Peer } from "./communityWorld";
// covers: groups.community.join, groups.leave, groups.protocol.community-topology

/**
 * A hub listed in the beacon that no commit a hub holds names (WISP 903 · Group Community § A key no commit names): a
 * member let in by another member while the admin's app was closed, then alone once the members who knew it left,
 * steps up as a hub. A hub asks no hub's lobby, and the admin's hub, back, took no hub its roster lacks: the two never
 * met, each saying what it said to nobody, and the leaves the newcomer's app committed never reached the admin.
 */
const session = (peer: Peer, id: string) => peer.groups.communities.session(id)!;
const keyOf = (peer: Peer, id: string) => session(peer, id).myKey;
const edgeTo = (peer: Peer, key: string) => [...peer.links.values()].find(e => e.kind === "edge" && e.peer === key);
const membersOf = (hub: Peer, id: string) => [...(hub.groups.communities as unknown as { live: Map<string, { members: Map<string, number> }> }).live.get(id)!.members.keys()];

describe("a hub no commit names, listed in the beacon", { timeout: 300_000 }, () => {
  for (const seed of [1, 2, 3]) {
    it(`seed ${seed}: the admin back meets the newcomer let in while it was away, after those who let it in left`, async () => {
      const world = new CommunityWorld(undefined, null, seededRandom(seed));
      const restore = sameRun(world, seed);
      try {
        const [alice, bob, carol] = ["alice", "bob", "carol"].map(n => world.add(n));
        const id = await alice.groups.create("Away");
        const link = await alice.groups.enableLink(id);
        for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 3 * 60_000); }
        await world.until(() => [alice, bob, carol].every(p => world.view(p, id)?.members.length === 3), 2 * 60_000);
        await world.run(30_000);

        // The admin's app closes; carol leaves (bob's app commits it), nina joins at bob's door, and bob leaves (nina's).
        alice.online = false;
        await world.run(5_000);
        // Its hub was the admin's app: it waits for an edge to bob to take its leave.
        for (let i = 0; ; i++) {
          try { await carol.groups.leave(id); break; } catch (error) { if (i >= 18) throw error; await world.run(10_000); }
        }
        await world.until(() => world.view(bob, id)?.members.length === 2, 3 * 60_000);
        await world.run(10_000);
        const nina = world.add("nina");
        await nina.groups.joinByLink(link);
        await world.until(() => world.member(nina, id) && world.view(nina, id)?.members.length === 3, 3 * 60_000);
        await world.run(20_000);
        await bob.groups.leave(id);
        await world.run(30_000);
        expect(world.view(nina, id)?.members.map(m => m.key).sort()).toEqual([keyOf(alice, id), keyOf(nina, id)].sort());

        world.reopen(alice);
        const what = () => [alice, nina].map(p => { const v = world.view(p, id); return `${p.name}: e${v?.epoch} n${v?.members.length} hub=${v?.community?.hub}`; }).join(" | ");
        await world.until(() => JSON.stringify(world.view(alice, id)?.members.map(m => m.key).sort()) === JSON.stringify([keyOf(alice, id), keyOf(nina, id)].sort()), 3 * 60_000, 1000, what);
        await alice.groups.send(id, "back");
        await nina.groups.send(id, "hello, admin");
        await world.until(() => world.texts(nina, id).includes("back") && world.texts(alice, id).includes("hello, admin"), 2 * 60_000, 1000, what);
      } finally { restore(); }
    });
  }

  it("a hub keeps a few edges at a time to keys listed there that no commit names, and none among its members", async () => {
    const world = new CommunityWorld();
    const admin = world.add("admin"), bob = world.add("bob"), carol = world.add("carol");
    const id = await admin.groups.create("Listed");
    const link = await admin.groups.enableLink(id);
    for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.run(2 * 60_000);
    const hubs = [admin, bob, carol].filter(p => p.groups.communities.isHub(id));
    expect(hubs.length).toBeGreaterThan(0);
    const keys = beaconKeys(session(admin, id).state.rv, id), made = new Set<string>();
    for (let i = 0; i < 12; i++) {
      // Six keys nobody holds, listed fresh beside the hubs, every 10 s.
      const strangers = Array.from({ length: 6 }, () => createIdentity().pubKeyZ32);
      for (const k of strangers) made.add(k);
      const listed = readBeacon(keys, world.pkarr.get(keys.identity.pubKeyZ32) ?? []).filter(h => !made.has(h.key));
      world.pkarr.set(keys.identity.pubKeyZ32, beaconRecords(keys, [...listed, ...strangers.map(key => ({ key, ts: world.now, load: 0 }))]));
      await world.run(10_000);
      for (const hub of hubs) {
        expect([...hub.links.values()].filter(e => e.kind === "edge" && made.has(e.peer)).length, hub.name).toBeLessThanOrEqual(4);
        expect(membersOf(hub, id).filter(k => made.has(k)), hub.name).toEqual([]);
      }
    }
    // The group still talks.
    await bob.groups.send(id, "still here");
    await world.until(() => [admin, carol].every(p => world.texts(p, id).includes("still here")), 60_000);
  });
  it("a key listed there hears nothing the group says, and its edge ends", async () => {
    const world = new CommunityWorld();
    const admin = world.add("admin"), bob = world.add("bob"), carol = world.add("carol");
    const id = await admin.groups.create("Heard");
    const link = await admin.groups.enableLink(id);
    for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.run(2 * 60_000);
    const hub = [admin, bob, carol].find(p => p.groups.communities.isHub(id))!, others = [admin, bob, carol].filter(p => p !== hub);
    await bob.groups.send(id, "before");
    await world.until(() => world.texts(hub, id).includes("before"), 60_000);
    // An app that holds the group's rendezvous secret and a key of its own making lists itself as a hub, and keeps what comes.
    const key = createIdentity().pubKeyZ32, heard: Record<string, unknown>[] = [];
    const groups = {
      tick: async () => {}, communityIdle: async () => {}, isCommunityGroup: () => true, meshSize: () => 0,
      fileSession: () => {}, edgeReady: () => {}, filesFrame: async () => {},
      handleEdgeFrame: async (_g: string, _from: string, frame: Record<string, unknown>) => { heard.push(frame); },
    } as unknown as Groups;
    const stranger = { name: "stranger", groups, links: new Map(), online: true, nick: "stranger", sent: { frames: 0, bytes: 0 }, spent: [], spentBackground: [], refused: 0, messages: [] } as unknown as Peer;
    stranger.links.set("edge:stranger", { g: id, me: key, peer: keyOf(hub, id), kind: "edge", announced: false, openedAt: world.now, fastUntil: 0, lastPoll: -Infinity, polls: 0 });
    world.peers.set("stranger", stranger);
    const keys = beaconKeys(session(admin, id).state.rv, id);
    const list = () => {
      const listed = readBeacon(keys, world.pkarr.get(keys.identity.pubKeyZ32) ?? []).filter(h => h.key !== key);
      world.pkarr.set(keys.identity.pubKeyZ32, beaconRecords(keys, [...listed, { key, ts: world.now, load: 0 }]));
    };
    list();
    await world.until(() => { list(); return !!edgeTo(hub, key); }, 60_000, 5_000);
    for (let i = 0; i < 4; i++) {
      list();
      for (const p of others) await p.groups.send(id, `${p.name} says ${i}`);
      await hub.groups.send(id, `the hub says ${i}`);
      await world.run(5_000);
      expect(membersOf(hub, id)).not.toContain(key);
    }
    for (const p of [admin, bob, carol]) expect(world.texts(p, id)).toContain("the hub says 3");
    // Where the hub is, and nothing else: no member it heard, nor how much, nor the commits before its tip.
    expect(new Set(heard.map(f => f.t))).toEqual(new Set(["group-sync"]));
    for (const f of heard) expect({ have: f.have, loc: f.loc, secrets: f.secrets, mt: f.mt }).toEqual({ have: {}, loc: undefined, secrets: [], mt: undefined });
    for (let s = 0; s < 4 * 60; s += 5) { list(); await world.run(5_000); if (!edgeTo(hub, key)) break; }
    expect(edgeTo(hub, key), "the hub's edge to the key").toBeUndefined();
    expect(new Set(heard.map(f => f.t))).toEqual(new Set(["group-sync"]));
  });
});
