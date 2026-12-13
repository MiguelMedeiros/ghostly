// covers: groups.send
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity, type GroupSession } from "@ghostly/core";
import { db } from "../src/engine/db";
import { Groups, type GroupsHost } from "../src/engine/groups";
import { STORES, clearProfileStores, committed, groupLiveKey, store, wrap } from "../src/shared/idb";
import type { GroupLive } from "../src/shared/types";

/*
 * A private group keeps every name it ever had (an old line keeps its author's name; a member invited again comes back
 * under a new key). Its small row, written at each message, held all of them, so each save grew with everyone who was
 * ever in the group, not with its roster. Now it holds the roster's names; the others are the record's.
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

/** A group of `size`, me included: the keys of the others. */
async function made(groups: Groups, size: number): Promise<{ id: string; keys: string[] }> {
  const id = await groups.create("Ghosts", "mesh");
  const keys = Array.from({ length: size - 1 }, () => createIdentity().pubKeyZ32);
  for (const key of keys) await sessionOf(groups, id).admit(key);
  return { id, keys };
}

/** A member invited, named and removed: its name stays, its key never comes back. */
async function cycle(groups: Groups, id: string, nick: string): Promise<string> {
  const session = sessionOf(groups, id), key = createIdentity().pubKeyZ32;
  await session.admit(key);
  await session.setNick(key, nick);
  await session.remove(key);
  return key;
}

/** The characters of each group's small row written from here on, by group id. */
function liveWrites(ids: string[]): Record<string, number> {
  const written: Record<string, number> = {};
  const real = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
    const id = ids.find(g => args[1] === groupLiveKey(g));
    if (id) written[id] = (written[id] ?? 0) + JSON.stringify(args[0]).length;
    return real.apply(this, args);
  });
  return written;
}

const liveRow = async (id: string) => wrap((await store(STORES.settings, "readonly")).get(groupLiveKey(id))) as Promise<GroupLive>;
const putLiveRow = async (id: string, live: GroupLive) => committed((await store(STORES.settings, "readwrite")).put(live, groupLiveKey(id)));

afterEach(() => { vi.restoreAllMocks(); });

describe("a private group's small row and its members' names", () => {
  it("a message writes as much after many members came and went as in a group none left", async () => {
    await clearProfileStores();
    const groups = engine();
    await groups.load();
    const calm = (await made(groups, 4)).id, churned = (await made(groups, 4)).id;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 20; i++) await cycle(groups, churned, `Someone who left ${round}-${i}`);
      // As many commits in the other, none of them a member who leaves.
      for (let i = 0; i < 40; i++) await sessionOf(groups, calm).rotate();
      await groups.flush();
      const written = liveWrites([calm, churned]);
      for (const id of [calm, churned]) expect((await groups.send(id, `hello ${round}`)).error).toBeNull();
      await groups.flush();
      expect(written[calm], "the small row is written").toBeGreaterThan(0);
      // The same counters, frames and roster: only their numbers' digits differ.
      expect(Math.abs(written[churned] - written[calm]), `round ${round}: ${JSON.stringify(written)}`).toBeLessThan(100);
      vi.restoreAllMocks();
    }
    expect(Object.keys(sessionOf(groups, churned).state.nicks)).toHaveLength(60);
    expect(Object.keys((await liveRow(churned)).state.nicks), "the small row names nobody out of the roster").toHaveLength(0);
  }, 30_000);

  it("a member's new name and a former member's, taken after the record was written, are there when the app starts again", async () => {
    await clearProfileStores();
    const first = engine();
    await first.load();
    const { id, keys: [alice, bob, carol] } = await made(first, 4);
    const session = sessionOf(first, id);
    await session.setNick(bob, "Bob");
    await session.setNick(carol, "Carol");
    const gone = await cycle(first, id, "Gone");
    await first.flush();

    // A member's name, said again or taken away: the small row alone.
    const record = vi.spyOn(db, "putGroup");
    await session.setNick(alice, "Alice");
    await session.setNick(alice, "Alice again");
    await session.setNick(carol, undefined);
    await first.flush();
    expect(record, "the record is not written").not.toHaveBeenCalled();
    // A former member's, from a line of its that comes late: the record.
    await session.setNick(gone, "Gone, renamed");
    await first.flush();
    expect(record.mock.calls.filter(([group]) => group.id === id)).toHaveLength(1);
    record.mockRestore();
    expect(Object.keys((await liveRow(id)).state.nicks).sort()).toEqual([alice, bob].sort());

    const again = engine();
    await again.load();
    const nicks = sessionOf(again, id).state.nicks;
    expect(nicks).toMatchObject({ [alice]: "Alice again", [bob]: "Bob", [gone]: "Gone, renamed" });
    expect(nicks[carol], "a name taken away stays away").toBeUndefined();

    // A message and a commit later, the same.
    await again.send(id, "hi");
    await sessionOf(again, id).rotate();
    await again.flush();
    const third = engine();
    await third.load();
    expect(sessionOf(third, id).state.nicks).toEqual(nicks);
  }, 30_000);

  it("a small row a build from before wrote, with every name in it, loads them all, and the next save keeps them", async () => {
    await clearProfileStores();
    const first = engine();
    await first.load();
    const { id, keys: [alice] } = await made(first, 3);
    await sessionOf(first, id).setNick(alice, "Alice");
    const gone = await cycle(first, id, "Gone");
    await first.flush();
    // As those builds wrote it, after the record: every name, a former member's newer than the record's, one it never held.
    const heard = createIdentity().pubKeyZ32;
    const row = await liveRow(id);
    await putLiveRow(id, { ...row, state: { ...row.state, nicks: { ...sessionOf(first, id).state.nicks, [gone]: "Gone, renamed", [heard]: "Heard late" } } });

    const again = engine();
    await again.load();
    const nicks = sessionOf(again, id).state.nicks;
    expect(nicks).toMatchObject({ [alice]: "Alice", [gone]: "Gone, renamed", [heard]: "Heard late" });
    await again.send(id, "hi");
    await again.flush();

    const third = engine();
    await third.load();
    expect(sessionOf(third, id).state.nicks).toEqual(nicks);
    expect(Object.keys((await liveRow(id)).state.nicks), "the small row now holds the roster's").toEqual([alice]);
  }, 30_000);
});
