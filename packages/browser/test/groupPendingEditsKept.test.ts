import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { expect, it } from "vitest";
import type { GroupState } from "@ghostly/core";
import type { GroupStore } from "../src/engine/groups";
import { GroupRows } from "../src/engine/groupRows";
import type { GroupLight, GroupLive, StoredGroup } from "../src/shared/types";
import { CommunityWorld } from "./communityWorld";
// covers: groups.edit

/**
 * A private group keeps the ids of my rows with an edit to say (`StoredGroup.pendingEdits`), so a run's first edit reads
 * those rows and not the group's whole history: in its `GroupLight` row, believed from that row alone.
 */
function memory() {
  const groups = new Map<string, StoredGroup>(), live = new Map<string, GroupLive>(), light = new Map<string, GroupLight>(), writes = { record: 0 };
  const store: GroupStore = {
    getGroups: async () => [...groups.values()].map(g => structuredClone(g)),
    putGroup: async (g, row) => { writes.record++; groups.set(g.id, structuredClone(g)); if (row !== undefined) light.delete(g.id); if (row) live.set(g.id, structuredClone(row)); else if (row === null) live.delete(g.id); },
    deleteGroup: async id => { groups.delete(id); },
    getMessages: async () => [],
    getGroupLive: async () => structuredClone(live),
    putGroupLive: async (id, row) => { live.set(id, structuredClone(row)); },
    getGroupLight: async () => structuredClone(light),
    putGroupLight: async (id, row) => { light.set(id, structuredClone(row)); },
  };
  return { store, groups, live, light, writes };
}

const state = () => ({ seq: 3, seqEpoch: 1, seen: {}, sent: [], nicks: {}, chain: [{ sig: "top" }], secrets: {} }) as unknown as GroupState;
const loaded = async (store: GroupStore) => { const back = await store.getGroups(); await new GroupRows(store).load(back); return back[0]; };

it("an edit of mine left to say writes the group's light row alone, and a start reads the list back from it", async () => {
  const { store, light, writes } = memory();
  const rows = new GroupRows(store);
  const group = { id: "g", name: "Plaza", state: state() } as unknown as StoredGroup;
  await rows.store.putGroup(group);
  expect((await loaded(store)).pendingEdits).toBeUndefined();
  group.pendingEdits = ["me:1:4"];
  await rows.store.putGroup(group);
  expect([writes.record, light.get("g")?.pendingEdits]).toEqual([1, ["me:1:4"]]);
  expect((await loaded(store)).pendingEdits).toEqual(["me:1:4"]);
  // None left: kept as none, not as unknown.
  group.pendingEdits = [];
  await rows.store.putGroup(group);
  expect([writes.record, (await loaded(store)).pendingEdits]).toEqual([1, []]);
});

it("a record written whole keeps the list in its light row", async () => {
  const { store, light } = memory();
  const rows = new GroupRows(store);
  const group = { id: "g", name: "Plaza", state: state(), pendingEdits: ["me:1:4"] } as unknown as StoredGroup;
  await rows.store.putGroup(group);
  expect(light.get("g")?.pendingEdits).toEqual(["me:1:4"]);
  // A commit (the name changed): the record is written whole again.
  group.name = "Plaza 2";
  await rows.store.putGroup(group);
  expect((await loaded(store)).pendingEdits).toEqual(["me:1:4"]);
});

it("from a build before, or a record an app from before wrote since: none kept, the history is read once", async () => {
  const { store, groups, live, light } = memory();
  const rows = new GroupRows(store);
  const reactionShown = { message: "ana:0", by: "me", emoji: "❤️", at: 5 };
  const group = { id: "g", name: "Plaza", state: state(), reactionShown, pendingEdits: ["me:1:4"] } as unknown as StoredGroup;
  await rows.store.putGroup(group);
  // A pin's row the build before wrote: its mark over the record's fields as it knew them, with no list of mine. The
  // row stands (its pin), the list is not believed: that build edited without noting it.
  const of = bytesToHex(sha256(utf8ToBytes(JSON.stringify({ removedIds: [], removals: [], relayEdits: [], reactionShown })))).slice(0, 32);
  light.set("g", { pin: { id: "ana:7" } as unknown as GroupLight["pin"], removedIds: [], removals: [], relayEdits: [], reactionShown, of });
  groups.set("g", { ...groups.get("g")!, pendingEdits: ["me:1:4"] });
  let back = await loaded(store);
  expect([back.pin, back.pendingEdits]).toEqual([{ id: "ana:7" }, undefined]);
  // The record written by an app from before the small rows: its list is the one it read, not what it edited since.
  const row = live.get("g")!;
  live.delete("g");
  light.set("g", { removedIds: [], removals: [], relayEdits: [], reactionShown, pendingEdits: ["me:1:4"] });
  back = await loaded(store);
  expect(back.pendingEdits).toBeUndefined();
  // Or by an app from before that knew the small rows, sending since: its counter is past the one reserved.
  live.set("g", row);
  groups.set("g", { ...groups.get("g")!, state: { ...groups.get("g")!.state!, seq: groups.get("g")!.state!.seq + 1 } });
  back = await loaded(store);
  expect(back.pendingEdits).toBeUndefined();
});

it("a light row of the build that kept my highest reaction number, but no list: the row stands, the list is unknown", async () => {
  const { store, groups, light } = memory();
  const rows = new GroupRows(store);
  const group = { id: "g", name: "Plaza", state: state(), reactionsLast: 9, pendingEdits: ["me:1:4"] } as unknown as StoredGroup;
  await rows.store.putGroup(group);
  const of = bytesToHex(sha256(utf8ToBytes(JSON.stringify({ removedIds: [], removals: [], relayEdits: [], reactionsLast: 9 })))).slice(0, 32);
  light.set("g", { pin: { id: "ana:7" } as unknown as GroupLight["pin"], removedIds: [], removals: [], relayEdits: [], reactionsLast: 12, of });
  expect(groups.get("g")?.pendingEdits).toEqual(["me:1:4"]);
  const back = await loaded(store);
  expect([back.pin, back.reactionsLast, back.pendingEdits]).toEqual([{ id: "ana:7" }, 12, undefined]);
});

it("Groups writes the list at once when it gains an id or goes unknown, and with the next save when ids only go", async () => {
  const world = new CommunityWorld();
  const alice = world.add("alice");
  const id = await alice.groups.create("Mesh crew", "mesh");
  await world.run(2_000);
  const lightOf = async () => (await alice.store.getGroupLight!()).get(id)?.pendingEdits;
  await alice.groups.keepPendingEdits(id, ["a"]);
  expect(await lightOf()).toEqual(["a"]);
  await alice.groups.keepPendingEdits(id, ["a", "b"]);
  expect(await lightOf()).toEqual(["a", "b"]);
  await alice.groups.keepPendingEdits(id, ["b"]);
  expect(await lightOf()).toEqual(["a", "b"]);
  // The next save (within a second, or the stop's).
  await alice.groups.flush();
  expect(await lightOf()).toEqual(["b"]);
  await alice.groups.keepPendingEdits(id, undefined);
  expect(await lightOf()).toBeUndefined();
  expect(alice.groups.pendingEdits(id)).toBeUndefined();
});
