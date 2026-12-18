// covers: groups.catch-up, groups.link.join
import { afterEach, describe, expect, it } from "vitest";
import { CommunityWorld, sameRun, seededRandom, type Peer } from "./communityWorld";
import { MESH_GAP_AGAIN_MS } from "../src/engine/groups";

/**
 * A private group's tick paces what it does again by when it last did it, on the device's wall clock: the gossip turn
 * that asks a member for another's messages, the quicker looks for gaps, the asks of a member that handed some of them
 * on, the edges reconciled, the `group-here` hint, and the admin's knock reads on the group's link. Set back (an NTP
 * step, a wrong date put right), each of those last times lay "in the future" and the action stopped for as long as the
 * clock went back: a member cut off from another got none of its messages, and nobody got in by the link. A step back
 * now changes nothing; a step forward neither (no flood). All on each engine's own clock (`tick(now)`), never real time.
 */
const MIN = 60_000, H = 60 * MIN, D = 24 * H;
/** Each step as [the clock before it, after it]: "back" = a clock that ran ahead, then was put right. */
const STEPS: [string, number, number][] = [["no step", 0, 0], ["back 1 h", H, 0], ["back 1 day", D, 0], ["forward 1 h", 0, H]];

async function meshOf(names: string[], seed: number) {
  const world = new CommunityWorld(undefined, null, seededRandom(seed));
  const restore = sameRun(world, seed);
  const [admin, ...rest] = names.map(name => world.add(name));
  const id = await admin.groups.create("Clock", "mesh");
  const link = await admin.groups.enableLink(id);
  for (const p of rest) await p.groups.joinByLink(link);
  const peers = [admin, ...rest];
  await world.until(() => peers.every(p => world.view(p, id)?.members.length === peers.length && world.view(p, id)!.members.every(m => m.online)), 20 * MIN, 1000);
  return { world, peers, id, restore };
}

type GapAsk = { mark: string; of: Set<string>; at?: number; noticed?: number; last?: { via: string; at: number; asked: Record<string, number[]> }; own?: { at: number; asked: Record<string, number[]> } };
interface Session { others: string[]; myKey: string; mayHold(member: string, sender: string): boolean; filledSince(sender: string, asked: Record<string, number[]>): boolean; lacking(): Map<string, string> }
interface Inner {
  tickNow: number;
  sessions: Map<string, Session>;
  lastGossip: Map<string, number>;
  gapsLooked: Map<string, number>;
  lastReconcile: number;
  relayAsked: Map<string, Map<string, { via: string; at: number }>>;
  gapsAsked: Map<string, Map<string, GapAsk>>;
  gapsGone: Map<string, Map<string, Record<string, number>>>;
  lastHanded: Map<string, Map<string, number>>;
  hereHeard: Map<string, Map<string, number>>;
  hereActed: Map<string, number[]>;
  downSince: Map<string, Map<string, number>>;
  askOf(groupId: string, session: Session, via: string): string[];
  gapsOf(groupId: string, session: Session, via: string, lacking: Map<string, string>): string[];
  gapsSettle(groupId: string, session: Session, now: number, connected: readonly string[], lacking: Map<string, string>): void;
  gapsAgain(groupId: string, session: Session, now: number, connected: readonly string[]): void;
  answering(groupId: string, asked: { via: string; at: number }, now: number): boolean;
  announceHere(groupId: string, session: Session, key: string): void;
  heardHere(groupId: string, session: Session, from: string, frame: Record<string, unknown>): void;
  pollKnocks(group: { id: string }, session: Session, now: number): Promise<void>;
}
const inner = (peer: Peer) => peer.groups as unknown as Inner;

describe("a private group after its device clock is set back", { timeout: 300_000 }, () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  it.each(STEPS)("%s: a member cut off from an author still gets each message through the others within seconds, at the usual pace", async (_step, before, after) => {
    const mesh = await meshOf(["alice", "bob", "carol", "dave"], 21);
    restore = mesh.restore;
    const { world, peers: [alice, bob], id } = mesh;
    world.cut = (a, b) => (a === alice && b === bob) || (a === bob && b === alice);
    bob.clock = before;
    await world.run(2 * MIN);
    bob.clock = after;
    let syncs = 0;
    world.drop = (from, _to, frame) => { if (from === bob && frame.t === "group-sync") syncs++; return false; };
    const g = inner(bob);
    const seen = { gossip: new Set<number>(), looked: new Set<number>(), reconcile: new Set<number>() };
    const sentAt = new Map<string, number>(), gotAt = new Map<string, number>();
    for (let i = 0; i < 10; i++) {
      const text = `m${i}`;
      await alice.groups.send(id, text);
      sentAt.set(text, world.now);
      for (let t = 0; t < MIN; t += 1000) {
        await world.run(1000);
        const gossip = g.lastGossip.get(id), looked = g.gapsLooked.get(id);
        if (gossip !== undefined) seen.gossip.add(gossip);
        if (looked !== undefined) seen.looked.add(looked);
        seen.reconcile.add(g.lastReconcile);
        for (const sent of sentAt.keys()) if (!gotAt.has(sent) && world.texts(bob, id).includes(sent)) gotAt.set(sent, world.now);
      }
    }
    const late = [...sentAt].map(([text, at]) => gotAt.has(text) ? (gotAt.get(text)! - at) / 1000 : null);
    const what = `late (s) ${JSON.stringify(late)}, syncs ${syncs}, gossip ${seen.gossip.size}, looks ${seen.looked.size}, reconciles ${seen.reconcile.size}`;
    expect(late.every(s => s !== null && s <= 5), what).toBe(true);
    // One gossip turn a minute, a gap look every 5 s, a reconcile every 30 s over these 10 minutes: none stops, none floods.
    expect(syncs, what).toBeGreaterThanOrEqual(9);
    expect(syncs, what).toBeLessThanOrEqual(12);
    expect(seen.gossip.size, what).toBeGreaterThanOrEqual(9);
    expect(seen.gossip.size, what).toBeLessThanOrEqual(11);
    expect(seen.looked.size, what).toBeGreaterThanOrEqual(110);
    expect(seen.looked.size, what).toBeLessThanOrEqual(121);
    expect(seen.reconcile.size, what).toBeGreaterThanOrEqual(19);
    expect(seen.reconcile.size, what).toBeLessThanOrEqual(22);
  });

  it.each(STEPS)("%s: the admin reads the link's knocks at the usual pace, and a joiner by the link is let in within a minute", async (step, before, after) => {
    const world = new CommunityWorld(undefined, null, seededRandom(22));
    restore = sameRun(world, 22);
    const alice = world.add("alice");
    const id = await alice.groups.create("Knock", "mesh");
    alice.clock = before;
    const link = await alice.groups.enableLink(id);
    // The link was shown 3 minutes ago: its warm window is over.
    await world.run(3 * MIN);
    alice.clock = after;
    const g = inner(alice), read = g.pollKnocks.bind(g);
    let reads = 0;
    g.pollKnocks = (...args) => { reads++; return read(...args); };
    await world.run(MIN);
    expect(reads, step).toBeGreaterThanOrEqual(10);
    expect(reads, step).toBeLessThanOrEqual(13);
    // A joiner whose clock is not the admin's (forward 1 h) is a difference of two clocks, not this step.
    if (after > before) return;
    const bob = world.add("bob");
    await bob.groups.joinByLink(link);
    await world.until(() => world.member(bob, id), MIN, 1000);
  });

  it.each(STEPS)("%s: an admin of two private groups with links reads the knocks of both, in turn", async (step, before, after) => {
    const world = new CommunityWorld(undefined, null, seededRandom(23));
    restore = sameRun(world, 23);
    const alice = world.add("alice");
    alice.clock = before;
    const ids = [await alice.groups.create("One", "mesh"), await alice.groups.create("Two", "mesh")];
    for (const id of ids) await alice.groups.enableLink(id);
    await world.run(3 * MIN);
    alice.clock = after;
    const g = inner(alice), read = g.pollKnocks.bind(g);
    const reads = new Map<string, number>();
    g.pollKnocks = (group, ...rest) => { reads.set(group.id, (reads.get(group.id) ?? 0) + 1); return read(group, ...rest); };
    await world.run(2 * MIN);
    const counts = ids.map(id => reads.get(id) ?? 0);
    for (const n of counts) expect(n, `${step}: ${counts}`).toBeGreaterThanOrEqual(4);
  });
});

/**
 * Each paced site on its own, on a member's engine as it stands after a step back: a stamp it took dated an hour after
 * now (the clock was put right since). Each counts as long ago, so the action goes now.
 */
describe("a private group's catch-up stamps dated after now", { timeout: 300_000 }, () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  async function engine(cut = true) {
    const mesh = await meshOf(["alice", "bob", "carol", "dave"], 24);
    restore = mesh.restore;
    const { world, peers: [alice, bob, carol, dave], id } = mesh;
    const keyOf = (p: Peer) => world.view(p, id)!.myKey!;
    if (cut) world.cut = (a, b) => (a === alice && b === bob) || (a === bob && b === alice);
    await world.run(3_000);
    const g = inner(bob), session = g.sessions.get(id)!;
    const now = g.tickNow;
    return { world, id, g, session, now, alice: keyOf(alice), carol: keyOf(carol), dave: keyOf(dave) };
  }

  it("a member asked for another's messages an hour 'ahead' is asked again (askOf)", async () => {
    const { id, g, session, now, alice, carol, dave } = await engine();
    g.relayAsked.get(id)!.set(alice, { via: carol, at: now + H });
    expect(g.askOf(id, session, dave)).toContain(alice);
    expect(g.relayAsked.get(id)!.get(alice)).toEqual({ via: dave, at: now });
  });

  it("a gap asked of another member an hour 'ahead' is asked of this one (gapsOf)", async () => {
    const { id, g, session, now, alice, carol, dave } = await engine(false);
    session.mayHold = () => true;
    g.gapsAsked.set(id, new Map());
    let asked = g.relayAsked.get(id);
    if (!asked) g.relayAsked.set(id, (asked = new Map()));
    asked.set(carol, { via: alice, at: now + H });
    expect(g.gapsOf(id, session, dave, new Map([[carol, "m"]]))).toEqual([carol]);
    expect(asked.get(carol)).toEqual({ via: dave, at: now });
  });

  it("a gap every member was asked for an hour 'ahead' is counted gone (gapsSettle)", async () => {
    const { id, g, session, now, carol, dave } = await engine();
    let tried = g.gapsAsked.get(id);
    if (!tried) g.gapsAsked.set(id, (tried = new Map()));
    tried.set(carol, { mark: "m", of: new Set([carol, dave]), at: now + H });
    g.gapsSettle(id, session, now, [carol, dave], new Map([[carol, "m"]]));
    expect(g.gapsGone.get(id)?.has(carol)).toBe(true);
  });

  it("an author that handed on part of what it was asked an hour 'ahead' is asked for the rest (gapsAgain, own)", async () => {
    const { id, g, session, now, carol, dave } = await engine();
    session.lacking = () => new Map([[carol, "m"]]);
    session.filledSince = () => true;
    g.gapsLooked.delete(id);
    g.gapsAsked.set(id, new Map([[carol, { mark: "m", of: new Set<string>(), noticed: now, own: { at: now + H, asked: {} } }]]));
    g.gapsAgain(id, session, now, [carol, dave]);
    expect(g.gapsAsked.get(id)!.get(carol)!.own!.at).toBe(now);
  });

  it("a member that handed on part of a gap it was asked for an hour 'ahead' is asked for the rest (gapsAgain, last)", async () => {
    const { id, g, session, now, carol, dave } = await engine();
    session.lacking = () => new Map([[carol, "m"]]);
    session.filledSince = () => true;
    session.mayHold = () => true;
    g.gapsLooked.delete(id);
    g.gapsAsked.set(id, new Map([[carol, { mark: "m", of: new Set([dave]), last: { via: dave, at: now + H, asked: {} } }]]));
    g.gapsAgain(id, session, now, [carol, dave]);
    expect(g.gapsAsked.get(id)!.get(carol)!.last).toMatchObject({ via: dave, at: now });
  });

  it("a gap noticed an hour 'ahead' is asked for `MESH_GAP_AGAIN_MS` later, not after the hour (gapsAgain, noticed)", async () => {
    const { id, g, session, now, carol, dave } = await engine();
    session.lacking = () => new Map([[carol, "m"]]);
    session.mayHold = () => true;
    g.gapsLooked.delete(id);
    g.relayAsked.get(id)?.delete(carol);
    g.gapsAsked.set(id, new Map([[carol, { mark: "m", of: new Set<string>(), noticed: now + H }]]));
    g.gapsAgain(id, session, now, [carol, dave]);
    expect(g.gapsAsked.get(id)!.get(carol)!.last).toBeUndefined();
    const later = now + MESH_GAP_AGAIN_MS;
    g.tickNow = later;
    g.gapsAgain(id, session, later, [carol, dave]);
    expect(g.gapsAsked.get(id)!.get(carol)!.last).toMatchObject({ via: dave, at: later });
  });

  it("a sync held for an answer asked an hour 'ahead' is sent (answering)", async () => {
    const { id, g, now, carol } = await engine();
    expect(g.answering(id, { via: carol, at: now + H }, now)).toBe(false);
    let handed = g.lastHanded.get(id);
    if (!handed) g.lastHanded.set(id, (handed = new Map()));
    handed.set(carol, now + H);
    expect(g.answering(id, { via: carol, at: now - MIN }, now)).toBe(false);
    handed.set(carol, now - 500);
    expect(g.answering(id, { via: carol, at: now - MIN }, now)).toBe(true);
  });

  it("a member back is announced though it was last announced an hour 'ahead' (announceHere)", async () => {
    const { world, id, g, session, now, alice } = await engine();
    let down = g.downSince.get(id);
    if (!down) g.downSince.set(id, (down = new Map()));
    down.set(alice, now - 2 * MIN);
    let heard = g.hereHeard.get(id);
    if (!heard) g.hereHeard.set(id, (heard = new Map()));
    heard.set(alice, now + H);
    let said = 0;
    world.drop = (_from, _to, frame) => { if (frame.t === "group-here") said++; return false; };
    g.announceHere(id, session, alice);
    expect(said).toBeGreaterThan(0);
  });

  it("a `group-here` is taken though the last was an hour 'ahead', within the minute's count (heardHere)", async () => {
    const { id, g, session, now, alice, carol } = await engine();
    g.hereHeard.set(id, new Map([[alice, now + H]]));
    g.heardHere(id, session, carol, { k: alice });
    expect(g.hereHeard.get(id)!.get(alice)).toBe(now);
    expect(g.hereActed.get(id)).toEqual([now]);
    g.hereHeard.set(id, new Map());
    g.hereActed.set(id, [now + H, now + H, now + H, now + H]);
    g.heardHere(id, session, carol, { k: alice });
    expect(g.hereActed.get(id)).toEqual([now]);
  });
});
