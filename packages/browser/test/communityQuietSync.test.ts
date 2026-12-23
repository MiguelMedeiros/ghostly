import { describe, expect, it } from "vitest";
import { CommunityWorld, type Peer } from "./communityWorld";
// covers: groups.protocol.community-topology, groups.community.send

/**
 * The safety-net sync (WISP 903 § Messages and catch-up) on an edge that stays up and quiet backs off: 30 s, then 1, 2
 * and 5 minutes, back to 30 s on anything new that edge carries. An idle member sent its hub a full `group-sync`
 * every 30 s, whose `have` grows with the members who wrote: 163 MB an idle hour at 96 members.
 */
describe("the periodic community sync on a quiet edge", { timeout: 240_000 }, () => {
  async function idleGroup(n: number) {
    const world = new CommunityWorld();
    const peers = Array.from({ length: n }, (_, i) => world.add(`p${i}`));
    const [admin, ...rest] = peers;
    const id = await admin.groups.create("Quiet");
    const link = await admin.groups.enableLink(id);
    for (const p of rest) await p.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    await world.until(() => rest.every(p => world.member(p, id)), 15 * 60_000);
    for (const p of peers) await p.groups.send(id, `hello from ${p.name}`);
    await world.run(10 * 60_000);
    const hubs = new Set(peers.filter(p => p.groups.communities.isHub(id)));
    return { world, peers, id, hubs };
  }

  it("goes less often on an idle edge to the hub, and a message lost on its way still comes", async () => {
    const { world, peers, id, hubs } = await idleGroup(8);
    expect(hubs.size).toBeGreaterThan(0);
    const members = peers.filter(p => !hubs.has(p));
    expect(members.length).toBeGreaterThan(0);
    const syncs = new Map<Peer, number>();
    world.drop = (from, to, frame) => {
      if (frame.t === "group-sync" && !hubs.has(from) && hubs.has(to)) syncs.set(from, (syncs.get(from) ?? 0) + 1);
      return false;
    };
    await world.run(60 * 60_000);
    // 120 an hour per edge at 30 s; backed off (30 s, 1, 2, then 5 min), about 14.
    for (const m of members) expect(syncs.get(m) ?? 0, m.name).toBeLessThanOrEqual(30);

    // Backed off, a member's message whose every copy to its hubs is lost still reaches everyone, at the 30 s pace.
    const author = members[0];
    // Right after its backed-off sync to a hub went: the next is minutes away unless the lost copy brings it back.
    let synced = false;
    world.drop = (from, to, frame) => { if (frame.t === "group-sync" && from === author && hubs.has(to)) synced = true; return false; };
    await world.until(() => synced, 6 * 60_000);
    // Its live copies only: the first seconds.
    let lost = 0;
    const until = world.now + 3_000;
    world.drop = (from, to, frame) => {
      if (frame.t !== "group-msg" || from !== author || !hubs.has(to) || world.now > until) return false;
      lost++;
      return true;
    };
    await author.groups.send(id, "lost on the way");
    const took = await world.until(() => peers.every(p => world.texts(p, id).includes("lost on the way")), 3 * 60_000);
    expect(lost).toBeGreaterThan(0);
    expect(took).toBeLessThanOrEqual(90_000);

    // And one a hub relays that is lost on the way to a member.
    const hub = [...hubs][0], writer = peers.find(p => p !== hub && p !== members.at(-1))!, reader = members.at(-1)!;
    await world.run(15 * 60_000);
    // Right after the hub's backed-off sync to the reader went, as above.
    let hubSynced = false;
    world.drop = (from, to, frame) => { if (frame.t === "group-sync" && from === hub && to === reader) hubSynced = true; return false; };
    await world.until(() => hubSynced, 6 * 60_000);
    let gone = 0;
    world.drop = (_from, to, frame) => frame.t === "group-msg" && to === reader && gone++ === 0;
    await writer.groups.send(id, "lost on the last hop");
    const tookToo = await world.until(() => world.texts(reader, id).includes("lost on the last hop"), 6 * 60_000);
    expect(gone).toBeGreaterThan(0);
    expect(tookToo).toBeLessThanOrEqual(90_000);
  });

  it("brings a hub's members the copies it relayed and lost, more than three of them, at the 30 s pace", async () => {
    const { world, peers, id, hubs } = await idleGroup(24);
    await world.run(15 * 60_000);
    const hub = [...hubs][0], writer = peers.find(p => !hubs.has(p))!;
    // The hub relays to each member edge at once, and every one of those copies is lost: each edge it stirred syncs
    // again within the 30 s round, not three a round.
    const lost = new Set<Peer>();
    const until = world.now + 3_000;
    world.drop = (from, to, frame) => {
      if (frame.t !== "group-msg" || from !== hub || to === writer || hubs.has(to) || lost.has(to) || world.now > until) return false;
      lost.add(to);
      return true;
    };
    await writer.groups.send(id, "lost on the last hops");
    const sent = world.now;
    await world.run(3_000);
    expect(lost.size).toBeGreaterThan(3);
    await world.until(() => [...lost].every(p => world.texts(p, id).includes("lost on the last hops")), 6 * 60_000);
    expect(world.now - sent).toBeLessThanOrEqual(90_000);
  });
});
