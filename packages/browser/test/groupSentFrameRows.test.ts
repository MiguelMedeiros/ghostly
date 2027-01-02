// covers: groups.send
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity, type GroupMessageFrame, type GroupSession } from "@ghostly/core";
import { db } from "../src/engine/db";
import { Groups, type GroupsHost } from "../src/engine/groups";
import { STORES, clearProfileStores, committed, groupLiveKey, store, wrap } from "../src/shared/idb";
import type { GroupLive } from "../src/shared/types";

/*
 * A private group's log of my last frames (`GroupState.sent`, up to 32 and 128 KB) and the ones members may not have
 * taken (`owed`) were in its small row, and each message I sent wrote all of them again: 22 KB for a text of 100 B once
 * the log was full, up to 640 KB in a burst of long ones. Now each frame has a row of its own, written once.
 */

function engine(): Groups {
  const edges = new Map<string, Map<string, string>>();
  const host = {
    sendOnLink: () => {},
    linkReady: () => true,
    contactName: () => undefined,
    edges: (groupId: string) => edges.get(groupId) ?? new Map(),
    openEdge: async (state: { id: string }, peer: string) => {
      const id = `edge:${peer}`;
      if (!edges.has(state.id)) edges.set(state.id, new Map());
      edges.get(state.id)!.set(peer, id);
      return id;
    },
    closeEdge: async () => {},
    edgeNick: () => undefined,
    openEntry: async () => "entry",
    entries: () => new Map(),
    publish: async () => {},
    resolve: async () => null,
    storeMessage: async () => true,
    emit: () => {},
  } as unknown as GroupsHost;
  return new Groups(host, db);
}

const sessionOf = (groups: Groups, id: string) => (groups as unknown as { sessions: Map<string, GroupSession> }).sessions.get(id)!;

async function made(groups: Groups): Promise<string> {
  const id = await groups.create("Ghosts", "mesh");
  for (let i = 0; i < 2; i++) await sessionOf(groups, id).admit(createIdentity().pubKeyZ32);
  return id;
}

const isRowOf = (id: string, key: unknown) => key === groupLiveKey(id) || (typeof key === "string" && key.startsWith(`groupFrame:${id}:`));

/** The characters written from here on to the group's small row and its frames' rows. */
function writes(id: string): { chars: number } {
  const written = { chars: 0 };
  const real = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
    if (isRowOf(id, args[1])) written.chars += JSON.stringify(args[0]).length;
    return real.apply(this, args);
  });
  return written;
}

const liveRow = async (id: string) => wrap((await store(STORES.settings, "readonly")).get(groupLiveKey(id))) as Promise<GroupLive>;
/** Every row of the settings store this group's frames are in. */
async function frameRows(id: string): Promise<GroupMessageFrame[]> {
  const settings = await store(STORES.settings, "readonly");
  const range = IDBKeyRange.bound(`groupFrame:${id}:`, `groupFrame:${id}:￿`);
  return wrap(settings.getAll(range)) as Promise<GroupMessageFrame[]>;
}
const text = (i: number) => `${i} `.padEnd(100, "x");

afterEach(() => { vi.restoreAllMocks(); });

describe("a private group's log of my last frames, saved", () => {
  it("a message I send writes its own frame, not the whole log again", async () => {
    await clearProfileStores();
    const groups = engine();
    await groups.load();
    const id = await made(groups);
    // The log full: 32 frames.
    for (let i = 0; i < 40; i++) expect((await groups.send(id, text(i))).error).toBeNull();
    await groups.flush();
    expect(sessionOf(groups, id).state.sent).toHaveLength(32);
    const per: number[] = [];
    for (let i = 40; i < 60; i++) {
      const written = writes(id);
      expect((await groups.send(id, text(i))).error).toBeNull();
      await groups.flush();
      per.push(written.chars);
      vi.restoreAllMocks();
    }
    // Before: 34 KB each, the 32 frames of the log again. Now 2.6 KB: the new frame in the small row, the one before in its own.
    for (const chars of per) expect(chars, per.join(", ")).toBeLessThan(4_000);
    expect(Math.min(...per)).toBeGreaterThan(0);
  }, 60_000);

  it("the next start has my whole log back, the ones members may not have taken too, in their order", async () => {
    await clearProfileStores();
    const first = engine();
    await first.load();
    const id = await made(first);
    for (let i = 0; i < 40; i++) await first.send(id, text(i));
    await first.flush();
    // The 8 oldest past the log, as frames said past the pace members apply are.
    const session = sessionOf(first, id);
    session.state.owed = session.state.sent.splice(0, 8);
    await first.send(id, text(40));
    await first.flush();
    const { sent, owed } = session.state;
    expect(owed).toHaveLength(8);

    const row = await liveRow(id);
    // An app from before reads the small row's log alone: my newest frame is there.
    expect(row.state.sent).toEqual([sent[sent.length - 1]]);
    expect("owed" in row.state).toBe(false);

    const again = engine();
    await again.load();
    expect(sessionOf(again, id).state.sent).toEqual(sent);
    expect(sessionOf(again, id).state.owed).toEqual(owed);
    // And goes on from there.
    expect((await again.send(id, text(41))).error).toBeNull();
    await again.flush();
    const third = engine();
    await third.load();
    expect(sessionOf(third, id).state.sent).toEqual(sessionOf(again, id).state.sent);
  }, 60_000);

  it("a message of mine deleted for everyone leaves its frame's row too", async () => {
    await clearProfileStores();
    const groups = engine();
    await groups.load();
    const id = await made(groups);
    for (let i = 0; i < 5; i++) await groups.send(id, text(i));
    await groups.flush();
    const session = sessionOf(groups, id), gone = session.state.sent[1];
    expect((await frameRows(id)).find(f => f.n === gone.n)?.c).toBe(gone.c);
    session.forget(session.messageIdOf(gone));
    await groups.flush();
    const rows = await frameRows(id);
    expect(rows).toHaveLength(4);
    expect(rows.find(f => f.n === gone.n)?.c).toBe("");
    for (const f of rows) if (f.n !== gone.n) expect(f.c).not.toBe("");
  }, 60_000);

  it("a small row a build from before wrote, its whole log in it, loads that log; the next save puts its frames in their rows", async () => {
    await clearProfileStores();
    const first = engine();
    await first.load();
    const id = await made(first);
    for (let i = 0; i < 10; i++) await first.send(id, text(i));
    await first.flush();
    const sent = sessionOf(first, id).state.sent;
    // As those builds wrote it: the whole log, no order, no frames' rows.
    const { frames: _frames, ...row } = await liveRow(id) as GroupLive & { frames?: unknown };
    await committed((await store(STORES.settings, "readwrite")).put({ ...row, state: { ...row.state, sent } }, groupLiveKey(id)));
    for (const f of await frameRows(id)) await committed((await store(STORES.settings, "readwrite")).delete(`groupFrame:${id}:${f.e}:${f.n}`));

    const again = engine();
    await again.load();
    expect(sessionOf(again, id).state.sent).toEqual(sent);
    await again.send(id, text(10));
    await again.flush();
    expect(await frameRows(id)).toHaveLength(10);
    const third = engine();
    await third.load();
    expect(sessionOf(third, id).state.sent).toEqual(sessionOf(again, id).state.sent);
  }, 60_000);

  it("the group deleted takes its frames' rows with it", async () => {
    await clearProfileStores();
    const groups = engine();
    await groups.load();
    const id = await made(groups);
    for (let i = 0; i < 5; i++) await groups.send(id, text(i));
    await groups.flush();
    expect(await frameRows(id)).toHaveLength(4);
    await db.deleteGroup(id);
    expect(await frameRows(id)).toHaveLength(0);
  }, 60_000);
});
