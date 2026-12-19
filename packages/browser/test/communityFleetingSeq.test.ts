// covers: calls.group.p2p, groups.community.send
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GROUP_HAVE_FRAME } from "@ghostly/core";
import { db } from "../src/engine/db";
import type { GroupStore } from "../src/engine/groups";
import { STORES, clearProfileStores, communitySeqKey, store, wrap } from "../src/shared/idb";
import { CommunityWorld } from "./communityWorld";

/*
 * A call in a community with no call node sends its presence every 10 s and its signals as fleeting frames (WISP 603),
 * as a member that fetched a photo says so (`group-have`). Each wrote the whole community record (its chain, up to
 * ~0.9 MB at 1,900 commits) before it went. Now the counter's row alone, read back when the app opens.
 */
describe("a community's fleeting frames write its counter's row, not the record", { timeout: 120_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("50 fleeting frames write the record at most once, and an app killed after them sends its next text above them", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const alice = world.add("alice"), bob = world.add("bob");
    const id = await alice.groups.create("Calls");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id), 5 * 60_000);
    await world.run(60_000);
    await alice.groups.send(id, "before the call");
    await world.until(() => world.texts(bob, id).includes("before the call"), 60_000);
    await alice.groups.flush();

    const raw = alice.store as Required<GroupStore>;
    const records = vi.spyOn(raw, "putGroup"), counters = vi.spyOn(raw, "putCommunitySeq");
    const before = alice.groups.communities.session(id)!.state.seq;
    const recorded = (await raw.getGroups()).find(g => g.id === id)!.community!;
    for (let i = 0; i < 50; i++) await alice.groups.communities.sendApp(id, { t: GROUP_HAVE_FRAME, ids: [`photo-${i}`] });
    expect(records.mock.calls.filter(([g]) => g.id === id).length).toBeLessThanOrEqual(1);
    expect(counters.mock.calls.filter(([g]) => g === id).length).toBeGreaterThanOrEqual(49);
    const spent = alice.groups.communities.session(id)!.state.seq;
    expect(spent).toBe(before + 50);
    expect(counters.mock.calls.at(-1)![1].seq).toBe(spent);
    // The record is as it was (its counter the numbers it reserves, `groupRows.ts`): what the frames spent is in the
    // counter's row alone.
    expect((await raw.getGroups()).find(g => g.id === id)!.community!).toEqual(recorded);

    // Killed: nothing more is written; the next run reads the record and the row.
    await world.restart(alice, true);
    expect(alice.groups.communities.session(id)!.state.seq).toBe(spent);
    await alice.groups.send(id, "after the kill");
    await world.until(() => world.texts(bob, id).includes("after the kill"), 60_000);
    expect(world.texts(bob, id)).toEqual(["before the call", "after the kill"]);
  });

  it("a member who hears 30 fleeting frames (a call's presence, photo hints) writes the record for none of them, one with a new name once, and after a kill still takes the next text", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const alice = world.add("alice"), bob = world.add("bob"), carol = world.add("carol");
    const id = await alice.groups.create("Calls");
    const link = await alice.groups.enableLink(id);
    for (const p of [bob, carol]) { await p.groups.joinByLink(link); await world.until(() => world.member(p, id), 5 * 60_000); }
    await world.run(60_000);
    await alice.groups.send(id, "before the call");
    await world.until(() => world.texts(carol, id).includes("before the call"), 60_000);
    await carol.groups.flush();

    // A call's heartbeat every 10 s: carol hears each one, in the call or not. What she would save within a second
    // (`persistSoon`, on a real timer the world's clock does not move) is written by the flush after each.
    const records = vi.spyOn(carol.store as Required<GroupStore>, "putGroup");
    const rows = vi.spyOn(carol.store as Required<GroupStore>, "putGroupLive");
    const saves = () => records.mock.calls.filter(([g]) => g.id === id).length;
    const rowSaves = () => rows.mock.calls.filter(([groupId]) => groupId === id).length;
    // Both kinds of hint: the call's presence (a join, then heartbeats) and a member saying which photos it holds.
    for (let i = 0; i < 30; i++) {
      if (i % 2) expect(alice.groups.sendP2PCallPresence(id, { action: i === 1 ? "join" : "heartbeat", sessionId: "alice-call", mic: true, camera: false, screen: false })).toBe(true);
      else await alice.groups.communities.sendApp(id, { t: GROUP_HAVE_FRAME, ids: [`photo-${i}`] });
      await world.run(10_000);
      await carol.groups.flush();
    }
    expect(saves()).toBe(0);
    expect(rowSaves()).toBe(0);

    // A hint that brings a new name for its sender is saved, in the small row with the time it came from: the name
    // stays across the kill.
    alice.nick = "Alice Lima";
    await alice.groups.communities.sendApp(id, { t: GROUP_HAVE_FRAME, ids: ["photo-named"] });
    await world.run(10_000);
    await carol.groups.flush();
    expect(saves()).toBe(0);
    expect(rowSaves()).toBe(1);

    // Killed: the numbers those frames spent were never written here, like those of a member away during the call.
    await world.restart(carol, true);
    await alice.groups.send(id, "after the call");
    await world.until(() => world.texts(carol, id).includes("after the call"), 60_000);
    expect(world.texts(carol, id)).toEqual(["before the call", "after the call"]);
    const aliceKey = world.view(alice, id)!.myKey!;
    await world.until(() => world.view(carol, id)!.members.find(m => m.key === aliceKey)!.missing === 0, 10 * 60_000);
    expect(carol.groups.communities.session(id)!.state.nicks[aliceKey]).toBe("Alice Lima");
  });

  it("the database keeps the row in the settings store, and drops it with the group and with the profile", async () => {
    await clearProfileStores();
    await db.putCommunitySeq("g1", { seq: 42, seqH: "aa" });
    await db.putCommunitySeq("g2", { seq: 7, seqH: "bb" });
    await db.putCommunitySeq("g1", { seq: 43, seqH: "aa" });
    expect(await db.getCommunitySeqs()).toEqual(new Map([["g1", { seq: 43, seqH: "aa" }], ["g2", { seq: 7, seqH: "bb" }]]));
    expect(await wrap((await store(STORES.settings, "readonly")).get(communitySeqKey("g1")))).toEqual({ seq: 43, seqH: "aa" });
    await db.deleteGroup("g1");
    expect([...(await db.getCommunitySeqs()).keys()]).toEqual(["g2"]);
    await clearProfileStores();
    expect((await db.getCommunitySeqs()).size).toBe(0);
  });
});
