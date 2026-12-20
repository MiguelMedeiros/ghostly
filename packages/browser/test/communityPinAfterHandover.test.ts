import { afterEach, describe, expect, it } from "vitest";
import { COMMUNITY_PIN_FRAME, CommunitySession, PIN_CLOCK_SKEW_MS, createIdentity, pinIsNewer, readPin, type CommunityFrame, type CommunityState, type WirePin } from "@ghostly/core";
import { pinKey } from "../src/engine/groups";
import { GroupOps } from "../src/engine/groupOps";
import { CommunityWorld, sameRun, seededRandom, type Peer } from "./communityWorld";
// covers: groups.pins, groups.admin-change, groups.catch-up

/*
 * WISP 903 § Pinned message: a member takes a pin when its author was the admin at the frame's epoch, said before the
 * role moved away from them (its number at most the time of that commit plus the clock skew). The admin pins while a
 * member's app is closed, then makes another member the admin: the member back from away is handed the pin like
 * everyone, and must keep and show it as the others do, not refuse it because its author is no longer the admin. An
 * unpin said before the hand-over the same. A pin the former admin seals later under an epoch from before is refused.
 * Each app shows a pin as the engine does (`GroupOps.receiveGroupPin`): with the engine's word on whether its author
 * said it as the admin, or, without one, when its author is the admin now.
 */

interface Handed { sender: string; frame: Record<string, unknown>; admin?: boolean }

const handed = new Map<Peer, Handed[]>();
const shown = new Map<Peer, WirePin>();
let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; handed.clear(); shown.clear(); });

function addPeer(world: CommunityWorld, name: string): Peer {
  const peer: Peer = world.add(name, p => ({
    communityApp: (groupId: string, sender: string, frame: Record<string, unknown>, admin?: boolean) => {
      if (frame.t !== COMMUNITY_PIN_FRAME) return;
      handed.get(p)!.push({ sender, frame, ...(admin !== undefined && { admin }) });
      const pin = readPin(frame), now = world.view(p, groupId)?.members.find(m => m.role === "admin")?.key;
      if (pin && (admin ?? sender === now) && pinIsNewer(shown.get(p), pin)) shown.set(p, pin);
    },
  }));
  handed.set(peer, []);
  return peer;
}

/** Alice (the admin), Bob and Carol in a community, and the members named in `more`, everyone online. */
async function community(seed: number, more: string[] = []) {
  const world = new CommunityWorld(undefined, null, seededRandom(seed));
  restore = sameRun(world, seed);
  const [alice, bob, carol, ...others] = ["alice", "bob", "carol", ...more].map(name => addPeer(world, name));
  const id = await alice.groups.create("Pins");
  const link = await alice.groups.enableLink(id);
  await world.run(5_000);
  for (const p of [bob, carol, ...others]) await p.groups.joinByLink(link);
  await world.until(() => [bob, carol, ...others].every(p => world.member(p, id)), 10 * 60_000);
  await world.run(60_000);
  const session = (p: Peer) => p.groups.communities.session(id)!;
  const key = (p: Peer) => session(p).myKey;
  const pin = async (p: Peer, pinned: string) => {
    const n = Math.max(world.now, (shown.get(p)?.n ?? 0) + 1);
    await p.groups.sendCommunityApp(id, { t: COMMUNITY_PIN_FRAME, id: pinned, n }, pinKey(n));
    shown.set(p, { id: pinned, n });
    return n;
  };
  const handOver = async (from: Peer, to: Peer) => {
    await from.groups.makeAdmin(id, key(to));
    await world.until(() => session(to).isAdmin, 5 * 60_000);
    await world.run(10_000);
  };
  const back = async (p: Peer, done: () => boolean) => {
    world.reopen(p);
    await world.until(done, 10 * 60_000);
    await world.run(30_000);
  };
  const kept = (p: Peer) => session(p).state.lasting?.[COMMUNITY_PIN_FRAME];
  /** The kept pin's number (its rank), not its frame's counter. */
  const keptPin = (p: Peer) => session(p).state.lastingRank?.[COMMUNITY_PIN_FRAME];
  return { world, id, alice, bob, carol, others, session, key, pin, handOver, back, kept, keptPin };
}

describe("a community's pin said before the admin role moved", { timeout: 600_000 }, () => {
  it("reaches a member who was away, with no hand-over (control)", async () => {
    const { alice, bob, carol, pin, back, kept, key } = await community(11);
    carol.online = false;
    const n = await pin(alice, "somebody:1");
    await back(carol, () => !!kept(carol));
    expect(kept(carol)?.s).toBe(key(alice));
    expect(shown.get(carol)).toEqual({ id: "somebody:1", n });
    expect(shown.get(bob)).toEqual({ id: "somebody:1", n });
  });

  it("is kept and shown by the member who was away as by the others, once the admin made another member the admin", async () => {
    const { world, alice, bob, carol, pin, handOver, back, kept, keptPin, key } = await community(11);
    carol.online = false;
    await world.run(5_000);
    const n = await pin(alice, "somebody:1");
    await world.run(10_000);
    await handOver(alice, bob);
    expect(kept(bob)?.s).toBe(key(alice));
    await back(carol, () => handed.get(carol)!.length > 0);
    expect(handed.get(carol)!.map(h => [h.sender, h.frame.id, h.admin])).toEqual([[key(alice), "somebody:1", true]]);
    // Carol keeps the frame Bob keeps, so she hands it on to whoever is away after her.
    expect(kept(carol)?.s).toBe(key(alice));
    expect([kept(carol)?.e, kept(carol)?.n, keptPin(carol)]).toEqual([kept(bob)?.e, kept(bob)?.n, n]);
    for (const p of [alice, bob, carol]) expect(shown.get(p)).toEqual({ id: "somebody:1", n });
  });

  it("an unpin said before the hand-over reaches the member who was away, who shows no pin then", async () => {
    const { world, alice, bob, carol, pin, handOver, back, kept, keptPin, key } = await community(22);
    await pin(alice, "somebody:1");
    await world.run(10_000);
    expect(shown.get(carol)?.id).toBe("somebody:1");
    carol.online = false;
    await world.run(5_000);
    const n = await pin(alice, "");
    await world.run(10_000);
    await handOver(alice, bob);
    await back(carol, () => handed.get(carol)!.length > 1);
    expect(kept(carol)?.s).toBe(key(alice));
    expect([kept(carol)?.n, keptPin(carol)]).toEqual([kept(bob)?.n, n]);
    for (const p of [alice, bob, carol]) expect(shown.get(p)).toEqual({ id: "", n });
  });

  it("a pin the former admin seals later under an epoch from before the hand-over is refused; one sealed before it, on its way, is taken", async () => {
    const { world, id, alice, bob, carol, session, pin, handOver, kept, keptPin, key } = await community(11);
    const first = await pin(alice, "somebody:1");
    await world.run(10_000);
    // What Alice's app held before the hand-over: the epoch's secret, the admin's role.
    const before: CommunityState = structuredClone(session(alice).state);
    await handOver(alice, bob);
    const role = session(bob).state.chain.find(c => c.k === "role")!;
    for (const p of [bob, carol]) expect(keptPin(p)).toBe(first);
    // One app holding what Alice's held then, its counter going on from there.
    const said: CommunityFrame[] = [];
    const copy = new CommunitySession(structuredClone(before), {
      save: async () => {}, broadcast: frame => { said.push(frame); }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {}, clock: () => world.now,
    });
    const stale = async (pinned: string, n: number) => {
      said.length = 0;
      const sent = await copy.sendApp({ t: COMMUNITY_PIN_FRAME, id: pinned, n }, "alice", n);
      if ("error" in sent) throw new Error(sent.error);
      for (const p of [bob, carol]) for (const frame of said) await session(p).handle(key(alice), structuredClone(frame));
      await world.run(5_000);
    };
    // Said past the hand-over's time and the skew: neither Bob nor Carol takes it, kept or shown.
    await world.run(PIN_CLOCK_SKEW_MS + 60_000);
    await stale("somebody:2", world.now);
    for (const p of [bob, carol]) {
      expect(keptPin(p)).toBe(first);
      expect(shown.get(p)).toEqual({ id: "somebody:1", n: first });
      expect(handed.get(p)!.filter(h => h.frame.id === "somebody:2").map(h => h.admin)).toEqual([false]);
    }
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, role.ts + PIN_CLOCK_SKEW_MS)).toBe(true);
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, role.ts + PIN_CLOCK_SKEW_MS + 1)).toBe(false);
    expect(session(bob).saidAsAdmin(key(alice), role.e, role.ts)).toBe(false);
    // One dated before the hand-over (it was on its way): taken by both, as the admin's then.
    const third = role.ts - 1_000 > first ? role.ts - 1_000 : first + 1;
    await stale("somebody:3", third);
    for (const p of [bob, carol]) expect([shown.get(p)?.id, keptPin(p)]).toEqual(["somebody:3", third]);
    expect(kept(carol)?.n).toBe(kept(bob)?.n);
    expect(world.view(carol, id)?.members.find(m => m.role === "admin")?.key).toBe(key(bob));
  });

  it("a hand-over dated a day ahead does not keep the window open: the former admin's pin an hour later is refused by the new admin and by a member back from away", async () => {
    const { world, id, alice, bob, carol, session, pin, back, kept, keptPin, key } = await community(11);
    const first = await pin(alice, "somebody:1");
    await world.run(10_000);
    expect(shown.get(carol)?.id).toBe("somebody:1");
    carol.online = false;
    await world.run(5_000);
    const before: CommunityState = structuredClone(session(alice).state);
    // The role handed on with the device's clock a day fast: the commit is dated a day ahead.
    await session(alice).transferAdmin(key(bob), world.now + 24 * 3_600_000);
    await world.until(() => session(bob).isAdmin, 5 * 60_000);
    const role = session(bob).state.chain.find(c => c.k === "role")!;
    await world.run(3_600_000);
    const said: CommunityFrame[] = [];
    const copy = new CommunitySession(structuredClone(before), {
      save: async () => {}, broadcast: frame => { said.push(frame); }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {}, clock: () => world.now,
    });
    const sent = await copy.sendApp({ t: COMMUNITY_PIN_FRAME, id: "somebody:2", n: world.now }, "alice", world.now);
    if ("error" in sent) throw new Error(sent.error);
    const stale = [...said];
    for (const frame of stale) await session(bob).handle(key(alice), structuredClone(frame));
    await world.run(5_000);
    await back(carol, () => session(carol).admin === key(bob));
    for (const frame of stale) await session(carol).handle(key(alice), structuredClone(frame));
    await world.run(5_000);
    for (const p of [bob, carol]) {
      expect(shown.get(p)).toEqual({ id: "somebody:1", n: first });
      expect(keptPin(p)).toBe(first);
      expect(kept(p)?.s).toBe(key(alice));
      expect(handed.get(p)!.filter(h => h.frame.id === "somebody:2").map(h => h.admin)).not.toContain(true);
    }
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, first)).toBe(false);
    // Once another member signs a commit after it, that commit's time bounds the hand-over's.
    await bob.groups.makeAdmin(id, key(carol));
    await world.until(() => session(carol).isAdmin, 5 * 60_000);
    const next = session(bob).state.chain.filter(c => c.k === "role").at(-1)!;
    expect(next.by).toBe(key(bob));
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, first)).toBe(true);
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, next.ts + PIN_CLOCK_SKEW_MS)).toBe(true);
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, next.ts + PIN_CLOCK_SKEW_MS + 1)).toBe(false);
  });

  it("a commit dated as far ahead by another member key does not keep the window open either: only one by the member the role went to bounds the hand-over", async () => {
    const { world, alice, bob, carol, others: [dave], session, pin, back, kept, keptPin, key } = await community(11, ["dave"]);
    const first = await pin(alice, "somebody:1");
    await world.run(10_000);
    expect(shown.get(carol)?.id).toBe("somebody:1");
    carol.online = false;
    await world.run(5_000);
    const before: CommunityState = structuredClone(session(alice).state);
    // The role handed on dated a day ahead, and Dave (a second key of the former admin's, already a member) lets a
    // key nobody holds in, its commit dated just as far ahead.
    const ahead = world.now + 24 * 3_600_000;
    await session(alice).transferAdmin(key(bob), ahead);
    await world.until(() => session(bob).isAdmin && session(dave).admin === key(bob), 5 * 60_000);
    await session(dave).admit(createIdentity().pubKeyZ32, ahead);
    await world.until(() => session(bob).state.chain.at(-1)?.by === key(dave), 5 * 60_000);
    const role = session(bob).state.chain.find(c => c.k === "role")!;
    expect(session(bob).state.chain.slice(-2).map(c => [c.k, c.by, c.ts])).toEqual([["role", key(alice), ahead], ["add", key(dave), ahead]]);
    await world.run(3_600_000);
    const said: CommunityFrame[] = [];
    const copy = new CommunitySession(structuredClone(before), {
      save: async () => {}, broadcast: frame => { said.push(frame); }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {}, clock: () => world.now,
    });
    const sent = await copy.sendApp({ t: COMMUNITY_PIN_FRAME, id: "somebody:2", n: world.now }, "alice", world.now);
    if ("error" in sent) throw new Error(sent.error);
    const stale = [...said];
    for (const frame of stale) await session(bob).handle(key(alice), structuredClone(frame));
    await world.run(5_000);
    await back(carol, () => session(carol).admin === key(bob) && session(carol).state.chain.at(-1)?.by === key(dave));
    for (const frame of stale) await session(carol).handle(key(alice), structuredClone(frame));
    await world.run(5_000);
    for (const p of [bob, carol]) {
      expect(shown.get(p)).toEqual({ id: "somebody:1", n: first });
      expect(keptPin(p)).toBe(first);
      expect(kept(p)?.s).toBe(key(alice));
      expect(handed.get(p)!.filter(h => h.frame.id === "somebody:2").map(h => h.admin)).not.toContain(true);
      expect(session(p).saidAsAdmin(key(alice), role.e - 1, first)).toBe(false);
    }
    // A commit Bob signs (an admission of his) is one the former admin does not date: its time bounds the hand-over's.
    await session(bob).admit(createIdentity().pubKeyZ32, world.now);
    const add = session(bob).state.chain.at(-1)!;
    expect([add.k, add.by]).toEqual(["add", key(bob)]);
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, first)).toBe(true);
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, add.ts + PIN_CLOCK_SKEW_MS)).toBe(true);
    expect(session(bob).saidAsAdmin(key(alice), role.e - 1, add.ts + PIN_CLOCK_SKEW_MS + 1)).toBe(false);
  });
});

describe("the engine showing a community's pin (`GroupOps.receiveGroupPin`)", () => {
  /** A community whose admin now is `bob`; what `setPin` was given. */
  const engine = (profile: "community" | "mesh" = "community") => {
    const set: WirePin[] = [];
    const view = { myKey: "me", status: "active", profile, members: [{ key: "alice", role: "member" }, { key: "bob", role: "admin" }, { key: "me", role: "member" }] };
    const self = {
      groups: { view: () => view, pinOf: () => undefined, setPin: async (_g: string, pin: WirePin) => { set.push(pin); return true; } },
      node: { pinCame: async (_chat: string, by: string, pin: WirePin) => ({ ...pin, by, at: 1 }) },
    };
    const receive = (member: string, admin?: boolean) => GroupOps.prototype.receiveGroupPin.call(self as never, "g", member, { id: "somebody:1", n: 5 }, undefined, admin);
    return { set, receive };
  };

  it("takes the engine's word on whether its author said it as the admin then, over the admin now", async () => {
    const { set, receive } = engine();
    await receive("alice", true);
    expect(set.map(p => p.id)).toEqual(["somebody:1"]);
    const refused = engine();
    await refused.receive("bob", false);
    expect(refused.set).toEqual([]);
  });

  it("without it, as before: the admin now (and a private group's rule is the mesh's)", async () => {
    const a = engine(), b = engine(), mesh = engine("mesh");
    await a.receive("alice");
    await b.receive("bob");
    await mesh.receive("alice", false);
    expect([a.set.length, b.set.length, mesh.set.length]).toEqual([0, 1, 1]);
  });
});
