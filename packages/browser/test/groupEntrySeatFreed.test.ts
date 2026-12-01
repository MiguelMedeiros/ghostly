// covers: groups.link.join, groups.protocol.entry
import { afterEach, describe, expect, it } from "vitest";
import { GROUP_MEMBER_CAP } from "@ghostly/core";
import { CommunityWorld, type Peer } from "./communityWorld";

/**
 * A private group's admin invites a link joiner over its entry session, and holds it a seat until it answers. An entry
 * session that closes with no answer (the joiner's app closed under it and the session timed out, its accept refused,
 * its welcome asked for again too soon) takes that seat with it: the next joiner is not told the group is full, the
 * admin's invite has its room, and the group's view lists nobody as invited.
 */
const CAP = GROUP_MEMBER_CAP.max;
afterEach(() => { GROUP_MEMBER_CAP.max = CAP; });

type Internals = { sessions: Map<string, { admit(key: string): Promise<unknown> }>; noteRewelcome(g: string, key: string): void };

/** Alice's group of two (Bob in it), three at most: one seat free. */
async function oneSeatFree(world: CommunityWorld): Promise<{ id: string; link: string; alice: Peer }> {
  const alice = world.add("alice"), bob = world.add("bob");
  const id = await alice.groups.create("Seats", "mesh");
  const link = await alice.groups.enableLink(id);
  await bob.groups.joinByLink(link);
  await world.until(() => world.member(bob, id), 3 * 60_000);
  await world.run(20_000);
  GROUP_MEMBER_CAP.max = 3;
  return { id, link, alice };
}

/** Erin opens the link: she gets in, and is never told the group is full. */
async function erinJoins(world: CommunityWorld, id: string, link: string): Promise<void> {
  let full = 0;
  const drop = world.drop;
  world.drop = (from, to, frame) => { if (to.name === "erin" && frame.t === "group-full") full++; return drop?.(from, to, frame) ?? false; };
  const erin = world.add("erin");
  await erin.groups.joinByLink(link);
  await world.until(() => world.member(erin, id), 5 * 60_000, 1000, () => `erin at stage ${world.view(erin, id)?.invitation?.stage}`);
  expect(full).toBe(0);
}

describe("a link joiner's entry session closed with no answer", { timeout: 120_000 }, () => {
  it("timed out (the joiner's app closed after the invitation): its seat is free again", async () => {
    const world = new CommunityWorld(undefined, null);
    const { id, link, alice } = await oneSeatFree(world);
    // Dave's accept never reaches Alice's app, and his app closes.
    world.drop = (from, _to, frame) => from.name === "dave" && frame.t === "group-accept";
    const dave = world.add("dave");
    await dave.groups.joinByLink(link);
    await world.until(() => world.view(alice, id)!.invited.length === 1, 2 * 60_000);
    dave.online = false;
    await world.run(5 * 60_000, 1_000);
    expect(world.view(alice, id)!.invited).toEqual([]);
    world.drop = null;
    await erinJoins(world, id, link);
    expect(world.view(alice, id)!.members).toHaveLength(3);
  });

  it("whose accept the admin's app could not let in: its seat is free again", async () => {
    const world = new CommunityWorld(undefined, null);
    const { id, link, alice } = await oneSeatFree(world);
    // The admission fails (as a commit this device may not sign, or a chain at its limit, would), and Dave's app closes.
    const session = (alice.groups as unknown as Internals).sessions.get(id)!;
    let refused = 0;
    session.admit = async () => { refused++; throw new Error("not now"); };
    const dave = world.add("dave");
    await dave.groups.joinByLink(link);
    await world.until(() => refused > 0, 2 * 60_000);
    dave.online = false;
    delete (session as Partial<typeof session>).admit;
    await world.run(5 * 60_000, 1_000);
    expect(world.view(alice, id)!.invited).toEqual([]);
    await erinJoins(world, id, link);
    expect(world.view(alice, id)!.members).toHaveLength(3);
  });

  it("closed because its welcome was asked for again too soon: nobody stays invited", async () => {
    const world = new CommunityWorld(undefined, null);
    const alice = world.add("alice"), carol = world.add("carol"), mallory = world.add("mallory");
    const id = await alice.groups.create("Ghosts", "mesh");
    const link = await alice.groups.enableLink(id);
    await carol.groups.joinByLink(link);
    await world.until(() => world.view(alice, id)?.members.length === 2 && world.view(carol, id)?.status === "active", 10 * 60_000);
    // Mallory's first welcome is lost, and the admin's app closes her entry session under it: she knocks again and is
    // invited over a new one. Her welcome was just sent again another way (an accept said twice, answered first) when
    // her accept comes: the admin's app closes the session for asking too soon. Then Mallory's app closes.
    const internals = alice.groups as unknown as Internals;
    let lost = 0, invites = 0, tooSoon = false;
    world.drop = (from, to, f) => {
      if (from === alice && to === mallory && (f.t === "group-welcome" || f.t === "group-chain")) return lost++ < 1;
      if (from === alice && to === mallory && f.t === "group-invite") invites++;
      if (from === mallory && to === alice && f.t === "group-accept" && invites === 2 && !tooSoon) {
        tooSoon = true;
        internals.noteRewelcome(id, f.key as string);
        mallory.online = false;
      }
      return false;
    };
    await mallory.groups.joinByLink(link);
    await world.until(() => world.view(alice, id)!.members.length === 3, 5 * 60_000);
    for (const [linkId, e] of alice.links) if (e.kind === "host" && e.g === id) alice.links.delete(linkId);
    await world.until(() => tooSoon, 10 * 60_000, 1000, () => `mallory at stage ${world.view(mallory, id)?.invitation?.stage}, ${invites} invites`);
    await world.run(1000);
    expect([...alice.links.values()].some(e => e.kind === "host" && e.g === id)).toBe(false);
    await world.run(5 * 60_000, 1_000);
    expect(world.view(alice, id)!.invited).toEqual([]);
    expect(world.view(alice, id)!.members).toHaveLength(3);
  });

  it("a joiner whose first accept was lost knocks again and gets in, counted once", async () => {
    const world = new CommunityWorld(undefined, null);
    const { id, link, alice } = await oneSeatFree(world);
    let lost = 0;
    world.drop = (from, _to, frame) => from.name === "dave" && frame.t === "group-accept" && lost++ < 1;
    const dave = world.add("dave");
    await dave.groups.joinByLink(link);
    await world.until(() => world.member(dave, id), 30 * 60_000, 1000, () => `dave at stage ${world.view(dave, id)?.invitation?.stage}`);
    expect(lost).toBeGreaterThanOrEqual(1);
    await world.run(5 * 60_000, 1_000);
    expect(world.view(alice, id)!.invited).toEqual([]);
    expect(world.view(alice, id)!.members).toHaveLength(3);
  });
});
