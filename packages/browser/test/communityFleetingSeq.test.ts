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
    for (let i = 0; i < 50; i++) await alice.groups.communities.sendApp(id, { t: GROUP_HAVE_FRAME, ids: [`photo-${i}`] });
    expect(records.mock.calls.filter(([g]) => g.id === id).length).toBeLessThanOrEqual(1);
    expect(counters.mock.calls.filter(([g]) => g === id).length).toBeGreaterThanOrEqual(49);
    const spent = alice.groups.communities.session(id)!.state.seq;
    expect(spent).toBe(before + 50);
    expect(counters.mock.calls.at(-1)![1].seq).toBe(spent);
    // The record is behind: what the frames spent is in the counter's row alone.
    expect((await raw.getGroups()).find(g => g.id === id)!.community!.seq).toBeLessThan(spent);

    // Killed: nothing more is written; the next run reads the record and the row.
    await world.restart(alice, true);
    expect(alice.groups.communities.session(id)!.state.seq).toBe(spent);
    await alice.groups.send(id, "after the kill");
    await world.until(() => world.texts(bob, id).includes("after the kill"), 60_000);
    expect(world.texts(bob, id)).toEqual(["before the call", "after the kill"]);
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
