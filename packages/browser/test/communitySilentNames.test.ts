import { describe, expect, it } from "vitest";
import { CommunityWorld, type Peer } from "./communityWorld";
// covers: groups.community.join, groups.hubs

/*
 * In a community a member keeps edges with its hubs only: a member that never writes has no message to carry its name,
 * so its name record does (WISP 903 § Messages and catch-up, "The name record"). Here no edge says a name at all, so
 * every name a member shows came that way.
 */

describe("a member that never writes, in a community", () => {
  it("shows by its name to every member, those with no edge to it too, with no message from anyone", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice");
    const id = await alice.groups.create("Quiet");
    const link = await alice.groups.enableLink(id);
    const peers: Peer[] = [alice];
    for (const name of ["bob", "carol"]) {
      const p = world.add(name);
      await p.groups.joinByLink(link);
      await world.until(() => world.member(p, id), 5 * 60_000, 500);
      peers.push(p);
    }
    const view = (p: Peer) => world.view(p, id)!;
    await world.until(() => peers.every(p => view(p).members.length === peers.length), 5 * 60_000, 1000);
    expect(peers.every(p => world.texts(p, id).length === 0)).toBe(true);
    const keyOf = (p: Peer) => view(p).myKey!;
    const unnamed = (p: Peer) => view(p).members.filter(m => !m.me && m.nick !== peers.find(q => keyOf(q) === m.key)?.name);
    await world.until(() => peers.every(p => unnamed(p).length === 0), 5 * 60_000, 1000,
      () => peers.filter(p => unnamed(p).length).map(p => `${p.name}: ${unnamed(p).map(m => m.nick ?? m.key.slice(0, 8)).join(" ")}`).join(", "));
    // Bob and Carol through no edge of their own.
    const unlinked = peers.flatMap(p => view(p).members.filter(m => !m.me && !m.online).map(m => `${p.name}→${m.nick}`));
    expect(unlinked.sort()).toEqual(["bob→carol", "carol→bob"]);
  }, 300_000);
});
