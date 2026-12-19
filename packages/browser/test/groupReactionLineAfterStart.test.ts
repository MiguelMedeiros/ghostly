import "fake-indexeddb/auto";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GroupState } from "@ghostly/core";
import { GROUP_BOOT_WINDOW, type GroupStore } from "../src/engine/groups";
import { GroupRows } from "../src/engine/groupRows";
import { EngineServer } from "../src/engine/server";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { GroupLight, GroupLive, StoredGroup } from "../src/shared/types";
// covers: groups.protocol.reactions

/**
 * A group's chat list reaction line across a start. A start reads a long group's newest messages only: a reaction to
 * an older message, the line before the stop, was not in them, so the line went back to the last message (the
 * extension's peer starts again under its open tabs, a web tab on each reload).
 */
const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const servers: EngineServer[] = [];

async function start() {
  const server = new EngineServer({ automaticWallets: false, transport: fixture });
  servers.push(server);
  await server.ready;
  return server.node;
}
async function stop() { for (const server of servers.splice(0)) await server.node.shutdown(); }

beforeEach(async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await transact([STORES.links, STORES.messages, STORES.groups], (s) => { for (const n of [STORES.links, STORES.messages, STORES.groups]) s[n].clear(); });
});
afterEach(async () => {
  await stop();
  vi.restoreAllMocks();
});

for (const profile of ["mesh", "community"] as const) {
  it(`a ${profile} group shows the reaction to an older message it showed before a start, and the one before it once that is taken back`, async () => {
    const count = GROUP_BOOT_WINDOW + 44;
    let node = await start();
    const { groupId } = await node.createGroup({ name: "Plaza", profile });
    const chat = `group:${groupId}`;
    const at = Date.now() - 86_400_000;
    for (let i = 0; i < count; i++) {
      // Bia's 👍 on the newest message, an hour after it was sent.
      const newest = i === count - 1 ? { reactions: { bia: { e: "👍", n: 1, at: at + 3_600_000 } } } : {};
      await db.putMessage({ linkId: chat, id: `ana:${i}`, text: `hello ${i}`, sender: "peer", member: "ana", timestamp: at + i * 1000, via: "datalink", ...newest });
    }
    await stop();
    const line = (n: typeof node) => n.getState().groups.find((group) => group.id === groupId)?.lastReaction;

    // My ❤️ on the first message, the oldest, now: the chat list's line.
    node = await start();
    // What the start itself wrote (the list marks read from the rows put above) is written first.
    await node.groups.flush();
    const whole = vi.spyOn(db, "putGroup");
    expect(await node.react({ linkId: chat, messageId: "ana:0", emoji: "❤️" })).toMatchObject({ error: null });
    expect(line(node)).toMatchObject({ emoji: "❤️", by: "me", message: "ana:0", snippet: "hello 0" });
    await stop();
    // A group keeps it in its record's small row (`GroupLight`), a private group's or a community's: its whole record is
    // not written for it.
    expect(whole).not.toHaveBeenCalled();
    whole.mockRestore();

    // After a start, the same line, though the newest messages read hold only the 👍.
    node = await start();
    expect(line(node)).toMatchObject({ emoji: "❤️", by: "me", message: "ana:0", snippet: "hello 0" });

    // Taken back: the reaction before it that stands, Bia's 👍; and so after the next start too.
    expect(await node.react({ linkId: chat, messageId: "ana:0", emoji: "" })).toMatchObject({ error: null });
    expect(line(node)).toMatchObject({ emoji: "👍", by: "bia", message: `ana:${count - 1}` });
    await stop();
    node = await start();
    expect(line(node)).toMatchObject({ emoji: "👍", by: "bia", message: `ana:${count - 1}` });
  }, 60_000);
}

it("a private group's GroupLight row from a build before the reaction was kept there is still read", async () => {
  const groups = new Map<string, StoredGroup>(), live = new Map<string, GroupLive>(), light = new Map<string, GroupLight>();
  const store: GroupStore = {
    getGroups: async () => [...groups.values()].map(g => structuredClone(g)),
    putGroup: async (g, row) => { groups.set(g.id, structuredClone(g)); if (row !== undefined) light.delete(g.id); if (row) live.set(g.id, structuredClone(row)); },
    deleteGroup: async id => { groups.delete(id); },
    getMessages: async () => [],
    getGroupLive: async () => structuredClone(live),
    putGroupLive: async (id, row) => { live.set(id, structuredClone(row)); },
    getGroupLight: async () => structuredClone(light),
    putGroupLight: async (id, row) => { light.set(id, structuredClone(row)); },
  };
  const state = { seq: 3, seqEpoch: 1, seen: {}, sent: [], nicks: {}, chain: [{ sig: "top" }], secrets: {} } as unknown as GroupState;
  const reactionShown = { message: "ana:0", by: "me", emoji: "❤️", at: 5 };
  await new GroupRows(store).store.putGroup({ id: "g", name: "Plaza", state, quotesIndexed: true, reactionShown } as unknown as StoredGroup);
  // A pin's row that build wrote: its mark over the record's fields as it knew them, with no reaction.
  const of = bytesToHex(sha256(utf8ToBytes(JSON.stringify({ removedIds: [], removals: [], relayEdits: [], quotesIndexed: true })))).slice(0, 32);
  light.set("g", { pin: { id: "ana:7" } as unknown as GroupLight["pin"], removedIds: [], removals: [], relayEdits: [], quotesIndexed: true, of });
  const back = await store.getGroups();
  await new GroupRows(store).load(back);
  expect(back[0].pin).toEqual({ id: "ana:7" });
  // Not in that row: the reaction stays out, as the light row from before had none to say.
  expect(back[0].reactionShown).toBeUndefined();
});

it("a private group's GroupLight row keeps my highest reaction number, and one from a build before it was kept there is still read", async () => {
  const groups = new Map<string, StoredGroup>(), live = new Map<string, GroupLive>(), light = new Map<string, GroupLight>();
  const store: GroupStore = {
    getGroups: async () => [...groups.values()].map(g => structuredClone(g)),
    putGroup: async (g, row) => { groups.set(g.id, structuredClone(g)); if (row !== undefined) light.delete(g.id); if (row) live.set(g.id, structuredClone(row)); },
    deleteGroup: async id => { groups.delete(id); },
    getMessages: async () => [],
    getGroupLive: async () => structuredClone(live),
    putGroupLive: async (id, row) => { live.set(id, structuredClone(row)); },
    getGroupLight: async () => structuredClone(light),
    putGroupLight: async (id, row) => { light.set(id, structuredClone(row)); },
  };
  const state = { seq: 3, seqEpoch: 1, seen: {}, sent: [], nicks: {}, chain: [{ sig: "top" }], secrets: {} } as unknown as GroupState;
  const reactionShown = { message: "ana:0", by: "me", emoji: "❤️", at: 5 };
  const rows = new GroupRows(store);
  const group = { id: "g", name: "Plaza", state, reactionShown, reactionsLast: 9 } as unknown as StoredGroup;
  await rows.store.putGroup(group);
  // A reaction of mine: its number goes to the small row, the record is not written again for it.
  group.reactionsLast = 12;
  await rows.store.putGroup(group);
  expect([groups.get("g")?.reactionsLast, light.get("g")?.reactionsLast]).toEqual([9, 12]);
  let back = await store.getGroups();
  await new GroupRows(store).load(back);
  expect(back[0].reactionsLast).toBe(12);

  // A pin's row the build before wrote: its mark over the record's fields as it knew them, with no number of mine.
  const of = bytesToHex(sha256(utf8ToBytes(JSON.stringify({ removedIds: [], removals: [], relayEdits: [], reactionShown })))).slice(0, 32);
  light.set("g", { pin: { id: "ana:7" } as unknown as GroupLight["pin"], removedIds: [], removals: [], relayEdits: [], reactionShown, of });
  back = await store.getGroups();
  await new GroupRows(store).load(back);
  expect(back[0].pin).toEqual({ id: "ana:7" });
  // Not in that row: the record's stands, as it only has to grow.
  expect(back[0].reactionsLast).toBe(9);
});

it("a private group's GroupLight row keeps when I joined under my key, and one from a build before it was kept there is still read", async () => {
  const groups = new Map<string, StoredGroup>(), live = new Map<string, GroupLive>(), light = new Map<string, GroupLight>();
  const store: GroupStore = {
    getGroups: async () => [...groups.values()].map(g => structuredClone(g)),
    putGroup: async (g, row) => { groups.set(g.id, structuredClone(g)); if (row !== undefined) light.delete(g.id); if (row) live.set(g.id, structuredClone(row)); },
    deleteGroup: async id => { groups.delete(id); },
    getMessages: async () => [],
    getGroupLive: async () => structuredClone(live),
    putGroupLive: async (id, row) => { live.set(id, structuredClone(row)); },
    getGroupLight: async () => structuredClone(light),
    putGroupLight: async (id, row) => { light.set(id, structuredClone(row)); },
  };
  const state = { seq: 3, seqEpoch: 1, seen: {}, sent: [], nicks: {}, chain: [{ sig: "top" }], secrets: {} } as unknown as GroupState;
  const rows = new GroupRows(store);
  const group = { id: "g", name: "Plaza", state, reactionsLast: 9, joinedUnder: { key: "me-1", at: 100 } } as unknown as StoredGroup;
  await rows.store.putGroup(group);
  // Read from the history at a reaction's change: the small row keeps it, the record is not written again for it.
  group.joinedUnder = { key: "me-2", at: 300 };
  await rows.store.putGroup(group);
  expect([groups.get("g")?.joinedUnder, light.get("g")?.joinedUnder]).toEqual([{ key: "me-1", at: 100 }, { key: "me-2", at: 300 }]);
  let back = await store.getGroups();
  await new GroupRows(store).load(back);
  expect(back[0].joinedUnder).toEqual({ key: "me-2", at: 300 });

  // A pin's row a build from before wrote: its mark over the record's fields as it knew them, with no join time.
  const of = bytesToHex(sha256(utf8ToBytes(JSON.stringify({ removedIds: [], removals: [], relayEdits: [], reactionsLast: 9 })))).slice(0, 32);
  light.set("g", { pin: { id: "ana:7" } as unknown as GroupLight["pin"], removedIds: [], removals: [], relayEdits: [], reactionsLast: 9, of });
  back = await store.getGroups();
  await new GroupRows(store).load(back);
  expect(back[0].pin).toEqual({ id: "ana:7" });
  // Not in that row: the record's stands (`Reactions.mine` reads the history again when its key is not mine now).
  expect(back[0].joinedUnder).toEqual({ key: "me-1", at: 100 });

  // A pin's row the build that kept my rows with an edit to say wrote: its mark over the record's fields with that list
  // and no join time. The row stands (its pin and its list), the join time is the record's.
  groups.set("g", { ...groups.get("g")!, pendingEdits: ["me:1:4"] });
  const ofEdits = bytesToHex(sha256(utf8ToBytes(JSON.stringify({ removedIds: [], removals: [], relayEdits: [], reactionsLast: 9, pendingEdits: ["me:1:4"] })))).slice(0, 32);
  light.set("g", { pin: { id: "ana:8" } as unknown as GroupLight["pin"], removedIds: [], removals: [], relayEdits: [], reactionsLast: 9, pendingEdits: ["me:1:4"], of: ofEdits });
  back = await store.getGroups();
  await new GroupRows(store).load(back);
  expect([back[0].pin, back[0].pendingEdits, back[0].joinedUnder]).toEqual([{ id: "ana:8" }, ["me:1:4"], { key: "me-1", at: 100 }]);
});
