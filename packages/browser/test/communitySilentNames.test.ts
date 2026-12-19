import { describe, expect, it, vi } from "vitest";
import type { GroupStore } from "../src/engine/groups";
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

  it("a new name record writes the small row, not the whole record, and is there after a kill", async () => {
    const world = new CommunityWorld();
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Quiet");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id), 5 * 60_000, 500);
    const aliceKey = world.view(alice, id)!.myKey!;
    const nickOf = () => world.view(bob, id)!.members.find(m => m.key === aliceKey)?.nick;
    await world.until(() => nickOf() === "alice", 5 * 60_000, 1000);
    await bob.groups.flush();

    const raw = bob.store as Required<GroupStore>;
    const records = vi.spyOn(raw, "putGroup"), rows = vi.spyOn(raw, "putGroupLive");
    alice.nick = "Alice Lima";
    await world.until(() => nickOf() === "Alice Lima", 5 * 60_000, 1000);
    await bob.groups.flush();
    // The record (its chain, up to ~1 MB) was written whole for each new name a member signed.
    expect(records.mock.calls.filter(([g]) => g.id === id)).toHaveLength(0);
    expect(rows.mock.calls.filter(([groupId]) => groupId === id).length).toBeGreaterThan(0);
    expect(world.texts(bob, id)).toEqual([]);
    vi.restoreAllMocks();

    await world.restart(bob, true);
    expect(bob.groups.communities.session(id)!.state.names?.[aliceKey]?.nm).toBe("Alice Lima");
    expect(nickOf()).toBe("Alice Lima");
  }, 300_000);
});
