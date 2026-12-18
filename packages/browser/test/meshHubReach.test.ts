import { describe, expect, it } from "vitest";
import { DiscoveryBudgetError, GroupSession, beaconKeys, beaconRecords, createIdentity, identityFromSeedB64, lobbyKeys, type GhostRecord } from "@ghostly/core";
import type { GroupsHost } from "../src/engine/groups";
import { MeshHubs, STAND_INS, STAND_IN_MAX, UNREACHED_SAID, standInDuty } from "../src/engine/meshHubs";
import type { StoredGroup } from "../src/shared/types";

/**
 * Whom a private group's member keeps edges with on hubs, after `group-reach` frames (WISP 902 · Group Mesh § Hubs).
 * A real `MeshHubs` over the admin's real session of 20 members; the host stands in for the edges: the admin's hub `H`,
 * in the beacon it read, has its edge up.
 */

const NOW = 1_000_000;

async function adminOf20() {
  const state = GroupSession.create("Ghosts", NOW);
  const session = new GroupSession(state, { save: async () => {}, send: () => false, message: () => {}, edit: () => {}, changed: () => {} } as never);
  const keys: string[] = [];
  for (let i = 0; i < 19; i++) {
    const key = identityFromSeedB64(createIdentity().seedB64).pubKeyZ32;
    await session.admit(key);
    keys.push(key);
  }
  expect(session.roster.length).toBe(20);
  const [hub, mallory, ...members] = keys;
  const edges = new Map<string, string>([[hub, "e-hub"]]);
  const sent: { to: string; frame: { t: string; k: string[]; l?: string[] } }[] = [];
  // Edges still opening (or gone down): every other edge is up.
  const down = new Set<string>();
  const host = { edges: () => edges, linkReady: (id: string) => !down.has(id), sendOnLink: (id: string, frame: never) => { sent.push({ to: id, frame }); } } as unknown as GroupsHost;
  const group: StoredGroup = { id: session.groupId, createdAt: NOW, state: session.state } as unknown as StoredGroup;
  let saves = 0;
  const mesh = new MeshHubs(host, { stored: () => group, save: () => { saves++; } });
  // The admin read this epoch's beacon: `H` is its only hub, and its edge is up.
  const live = (mesh as unknown as { get(groupId: string, now: number): { beacon: unknown[]; firstRead: boolean; epochRead: boolean; myHubs: string[]; hub: boolean } }).get(session.groupId, NOW);
  Object.assign(live, { beacon: [{ key: hub, ts: NOW, load: 18, since: NOW - 60_000 }], firstRead: true, epochRead: true, myHubs: [hub] });
  const wanted = (now = NOW) => [...mesh.wanted(session.groupId, session, group, now) ?? new Set(session.others)].sort();
  const reach = (from: string, k: string[], l?: string[], now = NOW) => mesh.reached(session.groupId, session, from, { t: "group-reach", g: session.groupId, k, ...(l && { l }) }, now);
  return { session, group, mesh, live, hub, mallory, members, edges, down, sent, wanted, reach, saves: () => saves };
}

describe("a private group's `group-reach` is taken from its hubs, and only about their own edges", () => {
  it("a member that is no hub in the beacon moves no edge of the admin's, and is no hub for it", async () => {
    const { session, group, mesh, hub, mallory, members, wanted, reach, saves } = await adminOf20();
    expect(wanted()).toEqual([hub]);
    // Mallory says she reaches everyone and that every other member's app takes no hubs.
    reach(mallory, session.others, session.others.filter(key => key !== mallory));
    expect(wanted()).toEqual([hub]);
    expect(group.legacy ?? []).toEqual([]);
    expect(saves()).toBe(0);
    expect(mesh.hubs(session.groupId, session, NOW)).toEqual([hub]);
    // Said again a while later, it is still nobody's word.
    reach(mallory, session.others, members, NOW + 30_000);
    expect(wanted(NOW + 30_000)).toEqual([hub]);
  });

  it("a hub of the beacon names only members on its own edges, and none whose own edge said it takes hubs", async () => {
    const { session, group, hub, members: [legacy, honest, far, ...rest], wanted, reach, mesh, edges } = await adminOf20();
    // `honest`'s edge came up here once, its app announcing hubs.
    edges.set(honest, "e-honest");
    mesh.edgeReady(session.groupId, session, group, honest, true, NOW);
    edges.delete(honest);
    reach(hub, [legacy, honest, ...rest], [legacy, honest, far]);
    expect(wanted()).toEqual([hub, legacy].sort());
    // Not saved: the hub's word holds while it counts as one.
    expect(group.legacy ?? []).toEqual([]);
  });

  it("a hub says of its edges' apps only those on edges it holds", async () => {
    const { session, group, mesh, live, members: [up, away], edges, sent } = await adminOf20();
    live.hub = true;
    edges.set(up, "e-up");
    group.legacy = [up, away];
    (mesh as unknown as { sayReach(groupId: string, session: GroupSession, live: unknown, now: number): void }).sayReach(session.groupId, session, live, NOW);
    expect(sent.length).toBeGreaterThan(0);
    for (const { frame } of sent) expect(frame.l).toEqual([up]);
  });

  it("before any reading of the beacon, a member that says it is a hub is one only until the reading", async () => {
    const { session, mesh, live, hub, mallory, members, wanted, reach } = await adminOf20();
    Object.assign(live, { epochRead: false });
    reach(mallory, session.others, members);
    expect(mesh.hubs(session.groupId, session, NOW)).toContain(mallory);
    // Her word on other members' apps is not taken meanwhile.
    expect(wanted()).toEqual([hub]);
    // The reading does not list her: no hub.
    (mesh as unknown as { noteHubs(live: unknown, session: GroupSession, now: number): void }).noteHubs(Object.assign(live, { epochRead: true }), session, NOW + 1);
    expect(mesh.hubs(session.groupId, session, NOW + 1)).toEqual([hub]);
    reach(mallory, session.others, members, NOW + 5_000);
    expect(mesh.hubs(session.groupId, session, NOW + 5_000)).toEqual([hub]);
  });
});

describe("members on other hubs' edges show reachable through mine (`v`, WISP 902 · Group Mesh § Hubs, Presence)", () => {
  it("whom a hub of the beacon says the hubs it hears reach is reachable through it, and moves no edge", async () => {
    const { session, mesh, hub, mallory, members: [other, far, near, stranger], wanted } = await adminOf20();
    const via = (key: string, now = NOW) => mesh.viaHub(session.groupId, session, key, now);
    // My hub holds edges with me and another hub; that hub holds `far`'s. Every frame `far` says reaches me through both.
    mesh.reached(session.groupId, session, hub, { t: "group-reach", g: session.groupId, k: [session.myKey, other, near], v: [far, near] }, NOW);
    expect(via(near)).toBe(true);
    expect(via(far)).toBe(true);
    expect(via(stranger)).toBe(false);
    // Shown only: my edges are as they were.
    expect(wanted()).toEqual([hub]);
    // Mallory is no hub in the beacon: whom she says she reaches through others shows nobody.
    mesh.reached(session.groupId, session, mallory, { t: "group-reach", g: session.groupId, k: [session.myKey], v: [stranger] }, NOW + 2_000);
    expect(via(stranger, NOW + 2_000)).toBe(false);
    // Said again without `v`: `far` is not reachable through it any more.
    mesh.reached(session.groupId, session, hub, { t: "group-reach", g: session.groupId, k: [session.myKey, other] }, NOW + 4_000);
    expect(via(far, NOW + 4_000)).toBe(false);
    // Longer than the roster: not taken.
    mesh.reached(session.groupId, session, hub, { t: "group-reach", g: session.groupId, k: [session.myKey], v: [...session.others, ...session.others] }, NOW + 6_000);
    expect(via(far, NOW + 6_000)).toBe(false);
  });

  it("a hub says in `v` whom the hubs it hears reach, but those on its own edges and itself", async () => {
    const { session, mesh, live, hub, members: [up, far], edges, sent } = await adminOf20();
    live.hub = true;
    edges.set(up, "e-up");
    // The other hub, on its edge with me, reaches `far`, `up` and me.
    mesh.reached(session.groupId, session, hub, { t: "group-reach", g: session.groupId, k: [session.myKey, up, far] }, NOW);
    (mesh as unknown as { sayReach(groupId: string, session: GroupSession, live: unknown, now: number): void }).sayReach(session.groupId, session, live, NOW);
    expect(sent.length).toBeGreaterThan(0);
    for (const { frame } of sent) {
      expect(frame.k).toEqual([hub, up].sort());
      expect((frame as { v?: string[] }).v).toEqual([far]);
    }
  });
});

describe("stand-ins for the members no hub reaches (`u`, WISP 902 · Group Mesh § Hubs, Stand-ins)", () => {
  const keys = (n: number) => Array.from({ length: n }, () => identityFromSeedB64(createIdentity().seedB64).pubKeyZ32);

  it("each lost member gets its stand-ins by rank, and no member stands in for more than four", () => {
    const [lost, standing] = [keys(6), keys(4)];
    const duty = standInDuty(lost, standing);
    for (const mine of duty.values()) expect(mine.length).toBeLessThanOrEqual(STAND_IN_MAX);
    // Room for all: 6 lost by 2 stand-ins, 4 members by 4 (the last lost one still finds two members with room).
    for (const key of lost) expect([...duty.values()].filter(mine => mine.includes(key))).toHaveLength(STAND_INS);
    // More lost than the members' room: what is left goes unanswered, nobody takes more.
    const more = keys(10), crowded = standInDuty(more, standing);
    for (const mine of crowded.values()) expect(mine.length).toBe(STAND_IN_MAX);
    // Every member works out the same, whatever order it holds them in.
    expect(standInDuty([...more].reverse(), [...standing].reverse())).toEqual(crowded);
  });

  it("a member ranked for six lost members keeps an edge for four of them only", async () => {
    const { session, group, hub, mallory, members, wanted, mesh } = await adminOf20();
    // Six members nobody reaches; besides the admin, only `other` can stand in (the rest are apps without hubs).
    const lost = members.slice(0, 6), other = members[6], old = [mallory, ...members.slice(7)];
    group.legacy = old;
    mesh.reached(session.groupId, session, hub, { t: "group-reach", g: session.groupId, k: [session.myKey, other, ...old], u: lost }, NOW);
    const standing = wanted().filter(key => lost.includes(key));
    expect(standing).toHaveLength(STAND_IN_MAX);
    expect(standing).toEqual([...standInDuty(lost, [session.myKey, other]).get(session.myKey)!].sort());
    // Nothing else moved: its hub and the apps without hubs, as before.
    expect(wanted().filter(key => !lost.includes(key))).toEqual([hub, ...old].sort());
  });

  it("`u` is taken from a hub of the beacon only, about members it does not reach, and not when longer than a hub says", async () => {
    const { session, hub, mallory, members, wanted, mesh } = await adminOf20();
    const say = (from: string, k: string[], u: string[], now: number) => mesh.reached(session.groupId, session, from, { t: "group-reach", g: session.groupId, k, u }, now);
    const lost = members.slice(0, 3);
    // Mallory is no hub in the beacon: her word moves no edge.
    say(mallory, [session.myKey], members, NOW);
    expect(wanted()).toEqual([hub]);
    // The hub says it reaches them itself: nobody is lost.
    say(hub, [session.myKey, ...members], members, NOW);
    expect(wanted()).toEqual([hub]);
    // Longer than a hub ever says: not taken.
    say(hub, [session.myKey], [...lost, ...Array.from({ length: UNREACHED_SAID }, () => lost[0])], NOW + 10_000);
    expect(wanted(NOW + 10_000)).toEqual([hub]);
    // Said right, the admin stands in for those it is ranked for.
    say(hub, [session.myKey], lost, NOW + 20_000);
    const standing = session.roster.map(([key]) => key).filter(key => key !== hub && !lost.includes(key));
    const mine = standInDuty(lost, standing).get(session.myKey) ?? [];
    expect(wanted(NOW + 20_000)).toEqual([hub, ...mine].sort());
  });
});

describe("a hub's beacon, lobby and `group-reach` keep their pace after its device clock is set back", () => {
  /**
   * The admin of 20 on an app that stays online steps up as the only hub. Its clock ran `ahead` for two minutes (a tick
   * every 5 s) and is then set back by that; counted are its beacon reads and writes, its lobby reads and its `group-reach`
   * frames over the ten minutes after. `held`: the relays' budget refused its beacon writes for the last 30 s before the
   * step (a hold of 30 s each), so a hold is on when the clock goes back.
   */
  async function hubAfterStep(ahead: number, held = false) {
    const { session, group, members: [up] } = await adminOf20();
    const rv = session.rendezvous!;
    const beacon = beaconKeys(rv, session.groupId).identity.pubKeyZ32, lobby = lobbyKeys(rv, session.groupId, session.myKey).identity.pubKeyZ32;
    const records = new Map<string, GhostRecord[]>();
    const counts = { beaconReads: 0, beaconWrites: 0, lobbyReads: 0, reach: 0 };
    let counting = false, refusing = false;
    const edges = new Map<string, string>([[up, "e-up"]]);
    const host = {
      edges: () => edges, linkReady: () => true, staysOnline: () => true,
      sendOnLink: (_id: string, frame: { t: string }) => { if (counting && frame.t === "group-reach") counts.reach++; },
      resolve: async (key: string) => {
        if (counting && key === beacon) counts.beaconReads++;
        if (counting && key === lobby) counts.lobbyReads++;
        return records.get(key) ?? null;
      },
      publish: async (identity: { pubKeyZ32: string }, written: GhostRecord[]) => {
        if (refusing && identity.pubKeyZ32 === beacon) throw new DiscoveryBudgetError(30_000);
        if (counting && identity.pubKeyZ32 === beacon) counts.beaconWrites++;
        records.set(identity.pubKeyZ32, written);
      },
    } as unknown as GroupsHost;
    const mesh = new MeshHubs(host, { stored: () => group, save: () => {} });
    const live = (mesh as unknown as { live: Map<string, { hub: boolean; publishAfter: number }> }).live;
    // Two days on, so that a day back is still after the group was made.
    const start = NOW + 2 * 24 * 60 * 60_000;
    for (let at = start; at <= start + 120_000; at += 5_000) {
      refusing = held && at > start + 90_000;
      await mesh.tick(session.groupId, session, group, at);
    }
    refusing = false;
    expect(live.get(session.groupId)!.hub).toBe(true);
    const from = start + 120_000 + 5_000 - ahead;
    if (held) expect(live.get(session.groupId)!.publishAfter).toBeGreaterThan(from);
    counting = true;
    for (let at = from; at <= from + 10 * 60_000; at += 5_000) await mesh.tick(session.groupId, session, group, at);
    return counts;
  }

  /**
   * The admin of 20 as a member on an app that may not be a hub, whose one hub `H` is in the beacon but its edge is down:
   * its clock ran `ahead` for two minutes and is set back by that. Counted are its beacon reads and its requests in `H`'s
   * lobby over the ten minutes after.
   */
  async function memberAfterStep(ahead: number) {
    const { session, group, hub } = await adminOf20();
    const rv = session.rendezvous!;
    const keys = beaconKeys(rv, session.groupId), lobby = lobbyKeys(rv, session.groupId, hub).identity.pubKeyZ32;
    const counts = { beaconReads: 0, lobbyWrites: 0 };
    let counting = false, clock = 0;
    const edges = new Map<string, string>([[hub, "e-hub"]]);
    const host = {
      edges: () => edges, linkReady: () => false, staysOnline: () => false, sendOnLink: () => {},
      resolve: async (key: string) => {
        if (key !== keys.identity.pubKeyZ32) return null;
        if (counting) counts.beaconReads++;
        // `H` renews its entry, by a clock that moved with mine.
        return beaconRecords(keys, [{ key: hub, ts: clock - 1_000, load: 18, since: clock - 60 * 60_000 }]);
      },
      publish: async (identity: { pubKeyZ32: string }) => { if (counting && identity.pubKeyZ32 === lobby) counts.lobbyWrites++; },
    } as unknown as GroupsHost;
    const mesh = new MeshHubs(host, { stored: () => group, save: () => {} });
    const start = NOW + 2 * 24 * 60 * 60_000;
    for (clock = start; clock <= start + 120_000; clock += 5_000) await mesh.tick(session.groupId, session, group, clock);
    counting = true;
    const from = start + 120_000 + 5_000 - ahead;
    for (clock = from; clock <= from + 10 * 60_000; clock += 5_000) await mesh.tick(session.groupId, session, group, clock);
    return counts;
  }

  /** Every count `back` at least `none`'s, and at most one more: the first tick after the step acts at once. */
  function asBefore<T extends Record<string, number>>(none: T, back: T, label: string) {
    for (const what of Object.keys(none)) {
      expect(none[what], what).toBeGreaterThan(0);
      expect(back[what], `${what}, ${label}`).toBeGreaterThanOrEqual(none[what]);
      expect(back[what], `${what}, ${label}`).toBeLessThanOrEqual(none[what] + 1);
    }
  }

  const steps = [60 * 60_000, 24 * 60 * 60_000];

  it("set back an hour or a day, it reads and writes the beacon, reads its lobby and says whom it reaches as it did", async () => {
    const none = await hubAfterStep(0);
    for (const ahead of steps) asBefore(none, await hubAfterStep(ahead), `back ${ahead / 60_000} min`);
  });

  it("set back while the relays' budget holds its beacon write back, it writes the beacon again once the hold is over", async () => {
    const none = await hubAfterStep(0, true);
    for (const ahead of steps) asBefore(none, await hubAfterStep(ahead, true), `held, back ${ahead / 60_000} min`);
  });

  it("a member set back an hour or a day reads the beacon and asks in its hub's lobby as it did", async () => {
    const none = await memberAfterStep(0);
    for (const ahead of steps) asBefore(none, await memberAfterStep(ahead), `back ${ahead / 60_000} min`);
  });

  it("a member set back takes a hub's `group-reach` at once, not after the step", async () => {
    const { hub, members, reach } = await adminOf20();
    const later = NOW + 2 * 24 * 60 * 60_000;
    expect(reach(hub, members, undefined, later)).toBe(true);
    for (const ahead of steps) expect(reach(hub, members, undefined, later + 2_000 - ahead), `back ${ahead / 60_000} min`).toBe(true);
  });
});

describe("a member that picks its hubs keeps the edges it had until they reach those members", () => {
  it("an edge that is up closes only once a hub whose edge is up says it reaches that member", async () => {
    const { session, hub, members: [a, b, opening], edges, down, wanted, reach } = await adminOf20();
    // The group just grew past 16 members: the full mesh's edges, one of them still opening.
    for (const [key, id] of [[a, "e-a"], [b, "e-b"], [opening, "e-opening"]]) edges.set(key, id);
    down.add("e-opening");
    expect(wanted()).toEqual([hub, a, b].sort());
    // The hub's edge is up and it reaches `a`: that one closes, `b` waits.
    reach(hub, [session.myKey, a]);
    expect(wanted()).toEqual([hub, b].sort());
    reach(hub, [session.myKey, a, b], undefined, NOW + 5_000);
    expect(wanted(NOW + 5_000)).toEqual([hub]);
  });

  it("an edge to a member on another hub closes once my hub says it reaches that member through the hubs it hears (`v`)", async () => {
    const { session, mesh, hub, members: [other, far], edges, wanted } = await adminOf20();
    edges.set(far, "e-far");
    expect(wanted()).toEqual([hub, far].sort());
    mesh.reached(session.groupId, session, hub, { t: "group-reach", g: session.groupId, k: [session.myKey, other], v: [far] }, NOW);
    expect(mesh.viaHub(session.groupId, session, far, NOW)).toBe(true);
    expect(wanted()).toEqual([hub]);
  });

  it("the edges kept until a hub reaches their members count in the member's edge load", async () => {
    const { session, mesh, hub, members: [a, b], edges, wanted } = await adminOf20();
    edges.set(a, "e-a"); edges.set(b, "e-b");
    expect(wanted()).toEqual([hub, a, b].sort());
    // Me and three edges, not me and the hub alone: they are polled at the pace of four.
    expect(mesh.edgeLoad(session.groupId, session)).toBe(4);
  });

  it("a hub's word counts only while its edge to me is up", async () => {
    const { session, hub, members: [a], edges, down, wanted, reach } = await adminOf20();
    edges.set(a, "e-a");
    reach(hub, [session.myKey, a]);
    expect(wanted()).toEqual([hub]);
    down.add("e-hub");
    expect(wanted()).toEqual([hub, a].sort());
  });

  it("a member taken out keeps no edge by this rule once the commit's linger is over", async () => {
    const { session, mesh, hub, members: [a, b], edges, wanted } = await adminOf20();
    edges.set(a, "e-a"); edges.set(b, "e-b");
    expect(wanted()).toEqual([hub, a, b].sort());
    await session.remove(a, NOW + 1);
    mesh.removed(session.groupId, [a], NOW + 1);
    // The commit's 15 s linger, then only `b` is kept.
    expect(wanted(NOW + 2)).toContain(a);
    expect(wanted(NOW + 20_000)).toEqual([hub, b].sort());
  });
});
