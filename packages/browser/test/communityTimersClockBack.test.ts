import { afterEach, describe, expect, it } from "vitest";
import { createIdentity, decodeCommunityLink, knockIdentity, knockRecords } from "@ghostly/core";
import { Communities, KNOCK_SHARDS } from "../src/engine/community";
import { CommunityWorld, RELAY_NETWORK, sameRun, seededRandom } from "./communityWorld";
// covers: groups.community.leave, groups.protocol.community-topology, groups.community.remove, groups.link.join

/**
 * A community's engine paces what it does again by when it last did it, read on the device's wall clock: my leave said
 * again while no commit took it (`leftMoved`), the fast looks of an admission's links (`keepLooking`), the look at
 * another hub past one that may not pass the chain on (`lookPast`), the farewell to a member the chain took out
 * (`sayFarewell`), a hub's readings of its beacon and its lobby and its own entry there (`topology`), a knock's turn at
 * the door (`answerKnocks`). Set back (an automatic time correction, a wrong date put right), that last time was "in
 * the future": each stayed shut for as long as the clock went back. All on the engine's own clock (`tick(now)`), never
 * real time.
 */
const HOUR = 60 * 60_000;
const T0 = Date.UTC(2026, 11, 12, 12);

interface Inner {
  time: number;
  leftBehind: Map<string, object>;
  leftMoved(groupId: string, now: number): Promise<void>;
  handOn(groupId: string, now: number): Promise<void>;
  keepLooking(groupId: string, live: object, now: number): Promise<void>;
  lookPast(groupId: string, live: object, others: object[], kept: string[], now: number): Promise<void>;
  sayFarewell(groupId: string, live: object, key: string, sync: Record<string, unknown>): void;
  endFarewells(live: object, now: number): void;
  endAhead(groupId: string, live: object, now: number): void;
  answerKnocks(groupId: string, live: object, now: number, busy: boolean): Promise<void>;
}
const engine = (host: object): Inner => new Communities({ edges: () => new Map(), entries: () => new Map(), linkReady: () => false, ...host } as never, {} as never) as unknown as Inner;

describe("a community's timers after the device clock is set back", { timeout: 300_000 }, () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  it.each([0, HOUR])("set back %i ms: a leave lost on the wire is said again, and the member is out within a minute", async back => {
    const world = new CommunityWorld(undefined, null, seededRandom(11));
    restore = sameRun(world, 11);
    const peers = ["admin", "bob", "carol", "dave"].map(n => world.add(n));
    const [admin, bob] = peers, stay = peers.filter(p => p !== bob);
    const id = await admin.groups.create("Leave");
    const link = await admin.groups.enableLink(id);
    for (const p of peers.slice(1)) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.until(() => peers.every(p => world.view(p, id)?.members.length === 4), 5 * 60_000);
    await world.run(20_000);
    const bobKey = world.view(bob, id)!.myKey!;
    let said = 0;
    // Bob's leave, said as he presses Leave, is lost on the wire; what he says after goes through.
    world.drop = (from, _to, frame) => {
      if (from !== bob || (frame.t !== "group-leave" && frame.t !== "group-bye") || (frame.s !== undefined && frame.s !== bobKey)) return false;
      return !said++;
    };
    await bob.groups.leave(id);
    bob.clock = (bob.clock ?? 0) - back;
    await world.run(60_000);
    const what = stay.map(p => `${p.name}: n=${world.view(p, id)?.members.length}`).join(" | ") + ` said=${said}`;
    expect(said, what).toBeGreaterThanOrEqual(2);
    for (const p of stay) expect(world.view(p, id)!.members.map(m => m.key), what).not.toContain(bobKey);
  });

  it.each([0, HOUR])("set back %i ms: an admission's link not up yet is told to look fast again every 20 s", async back => {
    let t = 0;
    const at: number[] = [];
    const c = engine({ expectPeer: () => at.push(t), entries: () => new Map([["joiner", "entry:1"]]) });
    const live = { lastRearm: 0, awaited: new Map(), pendingEntries: new Map([["joiner", T0]]) };
    await c.keepLooking("g", live, T0);
    for (t = 1; t <= 60; t++) await c.keepLooking("g", live, T0 - back + t * 1_000);
    expect(at).toEqual(back ? [0, 1, 21, 41] : [0, 20, 40, 60]);
  });

  it.each([0, HOUR])("set back %i ms: a member whose head is ahead of its hub looks at another hub once that lasts", async back => {
    const c = engine({});
    const [me, mine, other] = [0, 1, 2].map(() => createIdentity().pubKeyZ32);
    const live: { tipCheck?: unknown; head: { e: number } } & Record<string, unknown> = {
      session: { myKey: me, epoch: 1, admin: mine, wasRemoved: () => false, state: { pendingLeaves: [] } },
      head: { e: 1 }, beaconAt: 0, tipCheckedAt: T0, hubsAvoided: new Map(),
    };
    // Its last look ended at T0; then the head names a newer epoch than mine, which my hub does not pass on.
    live.head = { e: 2 };
    let first = 0;
    for (let t = 1; t <= 400 && !first; t++) {
      const now = T0 - back + t * 1_000;
      await c.lookPast("g", live, [{ key: other, ts: now, load: 0 }], [mine], now);
      if (live.tipCheck) first = t;
    }
    // Ahead for 45 s; and not again within 5 minutes of the last look, which was before the clock went back.
    expect(first).toBe(back ? 46 : 300);
  });

  it.each([0, HOUR])("set back %i ms: a member the chain took out, asking every second, is told every 10 s", async back => {
    let t = 0;
    const sent: number[] = [];
    const c = engine({ edges: () => new Map([["gone", "edge:1"]]), sendOnLink: () => sent.push(t) });
    const live = { session: { farewell: () => [{ t: "group-commit" }], wasRemoved: () => true }, hub: true, farewells: new Map(), farewellQuiet: new Map(), farewellSaid: new Map() };
    c.time = T0;
    c.sayFarewell("g", live, "gone", {});
    for (t = 1; t <= 25; t++) {
      c.time = T0 - back + t * 1_000;
      c.endFarewells(live, c.time);
      c.sayFarewell("g", live, "gone", {});
    }
    expect(sent).toEqual(back ? [0, 1, 11, 21] : [0, 10, 20]);
    expect(live.farewellSaid.size).toBe(1);
  });

  it.each([0, HOUR])("set back %i ms: a leaver still in, missing its tip's secret, asks where the chain stands every 5 s", async back => {
    let t = 0;
    const asked: number[] = [];
    const c = engine({ edges: () => new Map([["bob", "edge:1"]]), linkReady: () => true, sendOnLink: () => {} });
    const session = { myKey: "me", admin: "admin", roster: [["me"], ["bob"], ["admin"]], leftWaitsForSecret: true, catchUp: () => asked.push(t) };
    c.leftBehind.set("g", { session, frame: { t: "group-leave" }, since: T0, heard: new Set(), saidAt: T0 });
    await c.leftMoved("g", T0);
    for (t = 1; t <= 60; t++) await c.leftMoved("g", T0 - back + t * 1_000);
    const every5 = (from: number) => Array.from({ length: Math.floor((60 - from) / 5) + 1 }, (_, i) => from + 5 * i);
    expect(asked).toEqual(back ? [0, ...every5(1)] : every5(0));
  });

  it.each([0, HOUR])("set back %i ms: a role that reached my leave goes on within a second or two", async back => {
    let t = 0;
    const on: number[] = [];
    // An edge up to bob: a hand-on said with none reaches nobody, so it waits for one.
    const c = engine({ edges: () => new Map([["bob", "l-bob"]]), linkReady: () => true, sendOnLink: () => {} });
    c.handOn = async () => { on.push(t); };
    const session = { myKey: "me", admin: "me", roster: [["me"], ["bob"]], leftWaitsForSecret: false, catchUp: () => {} };
    c.leftBehind.set("g", { session, frame: {}, since: T0, heard: new Set(), saidAt: T0, askedAt: T0 });
    await c.leftMoved("g", T0);
    for (t = 1; t <= 60 && !on.length; t++) await c.leftMoved("g", T0 - back + t * 1_000);
    // Its wait (a second) was set before the clock went back: one second from the first look after, not an hour more.
    expect(on).toEqual(back ? [2] : [1]);
  });

  it("set back an hour: a hub's farewell and ahead edges end, and their quiet holds at most its longest span from now", () => {
    const c = engine({});
    const told = T0 + 60_000, now = T0 - HOUR;
    const live = {
      session: { wasRemoved: (key: string) => key !== "stranger", roster: [] }, hub: true,
      farewells: new Map([["old", { since: T0 }]]), farewellQuiet: new Map([["gone", told]]), farewellSaid: new Map(),
      ahead: new Map([["stranger", { since: T0 }]]), aheadQuiet: new Map([["other", T0 + 10 * 60_000]]), members: new Map(),
    };
    c.endFarewells(live, now);
    c.endAhead("g", live, now);
    expect([...live.farewells.keys()], "a farewell edge opened before the step ends").toEqual([]);
    expect(Object.fromEntries(live.farewellQuiet)).toEqual({ gone: now + 10 * 60_000, old: now + 60_000 });
    expect([...live.ahead.keys()], "an ahead edge opened before the step ends").toEqual([]);
    expect(Object.fromEntries(live.aheadQuiet)).toEqual({ other: now + 10 * 60_000, stranger: now + 60_000 });
    // No step: what was set stays as it was.
    c.endFarewells(live, now + 1_000);
    c.endAhead("g", live, now + 1_000);
    expect(Object.fromEntries(live.farewellQuiet)).toEqual({ gone: now + 10 * 60_000, old: now + 60_000 });
    expect(Object.fromEntries(live.aheadQuiet)).toEqual({ other: now + 10 * 60_000, stranger: now + 60_000 });
  });

  // Two hubs at the door of a long-lived community (both hubs for a day, so a 10-minute step keeps the same door set).
  it.each([[true, 0], [true, 10 * 60_000], [false, 0], [false, 10 * 60_000]] as const)("door %s, set back %i ms: a knock first seen before the step is answered at its turn", async (door, back) => {
    const [a, b] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32].sort();
    const me = door ? a : b, other = door ? b : a, joiner = createIdentity().pubKeyZ32, entryKey = createIdentity().pubKeyZ32;
    const bell = { g: "g.0", host: entryKey };
    let t = 0, turnOk = !door;
    const opened: number[] = [];
    // The door's first sighting falls on a stale read of the device's turn (`adminTurn`): it waits, and is answered next tick.
    const c = engine({
      resolve: async (key: string) => key === knockIdentity(bell).pubKeyZ32 ? knockRecords(bell, [{ key: joiner, ts: T0 + t * 1_000 }]) : null,
      openEntry: async () => { opened.push(t); },
      ...(door ? { adminTurn: async () => turnOk } : {}),
    });
    let hubs: object[] = [];
    Object.assign(c, { hubs: () => hubs, doorHeld: () => false, knockRecordsToRead: () => [0], room: () => 100 });
    const s = { myKey: me, admin: me, isAdmin: true, adminWork: true, entryKey, state: { entry: { seedB64: "seed" }, chain: [] }, roster: [[me], [other]], wasRemoved: () => false };
    const live = { session: s, fullTold: new Map(), seenHubs: new Map(), hubSince: T0 - 24 * HOUR, doors: "", knocksSeen: new Map(), pendingEntries: new Map(), members: new Map(), crowdUntil: 0, knocksScanned: true };
    const at = async (now: number) => {
      hubs = [a, b].map(key => ({ key, ts: now, load: 0, since: T0 - 24 * HOUR }));
      c.time = now;
      await c.answerKnocks("g", live, now, false);
    };
    await at(T0);
    turnOk = true;
    for (t = 1; t <= 150 && !opened.length; t++) await at(T0 - back + t * 1_000);
    // The door answers on the next tick; the other hub at its own turn, two minutes after the knock was first seen (set
    // back, it counts as first seen at the first look after the step: one second later).
    expect(opened).toEqual(door ? [1] : [back ? 121 : 120]);
  });
});

describe("a community hub's reads after the device clock is set back", { timeout: 300_000 }, () => {
  // A hub alone in its community with the link shown reads its beacon and its lobby twice a minute each, and writes its
  // own beacon entry twice a minute; set back, each waited for as long as the clock went back.
  it.each([0, 10 * 60_000, HOUR])("set back %i ms: the beacon and the lobby are read, and the hub's entry written, as before", async back => {
    const world = new CommunityWorld(undefined, RELAY_NETWORK);
    const alice = world.add("alice");
    const id = await alice.groups.create("Hub");
    const entry = decodeCommunityLink(await alice.groups.enableLink(id))!;
    const knocks = Array.from({ length: KNOCK_SHARDS }, (_, n) => knockIdentity({ g: `${entry.g}.${n}`, host: entry.host }).pubKeyZ32);
    await world.run(3 * 60_000);
    alice.clock = (alice.clock ?? 0) - back;
    const minutes: string[] = [];
    for (let m = 0; m < 3; m++) {
      const reads = new Map<string, number>();
      let writes = 0;
      world.onPkarr = (p, op, key) => {
        if (p !== alice || knocks.includes(key)) return;
        if (op === "publish") writes++;
        else reads.set(key, (reads.get(key) ?? 0) + 1);
      };
      await world.run(60_000, 500);
      minutes.push(`reads=${JSON.stringify([...reads.values()].sort())} writes=${writes}`);
    }
    world.onPkarr = null;
    // Two records read (beacon, lobby) twice each, and the beacon written twice, every minute from the first one on.
    expect(minutes).toEqual(Array(3).fill("reads=[2,2] writes=2"));
  });
});
