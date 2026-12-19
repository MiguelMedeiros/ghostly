import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GROUP_HAVE_FRAME, REMOVED_TEXT, createIdentity, type GroupSession } from "@ghostly/core";
import { db } from "../src/engine/db";
import { Groups, type GroupStore, type GroupsHost } from "../src/engine/groups";
import { GroupRows, SEQ_BLOCK } from "../src/engine/groupRows";
import { openRows } from "../src/engine/sealedRows";
import { STORES, clearProfileStores, committed, groupLightKey, groupLiveKey, store, wrap } from "../src/shared/idb";
import type { CommunitySeq, GroupLight, GroupLive, StoredGroup, StoredMessage } from "../src/shared/types";
import { CommunityWorld } from "./communityWorld";
// covers: groups.send

/*
 * A message sent in a private group wrote the group's whole record: its membership chain, which carries the whole
 * roster at each commit and grows with every join and leave for good (50 KB a message in a group of 32 just made,
 * 800 KB after 150 joins and leaves). Now it writes the group's small row; the record is written when a commit lands.
 * An app from before reads the record alone and must never send at a number already used.
 */

/** Characters written per store from here on, by `put`. */
function writes(): Record<string, number> {
  const written: Record<string, number> = {};
  const real = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
    written[this.name] = (written[this.name] ?? 0) + JSON.stringify(args[0]).length;
    return real.apply(this, args);
  });
  return written;
}

/** An engine whose every member's edge is up: the numbers of the messages it sent, in order. */
function engine(groupStore: GroupStore = db): { groups: Groups; said: number[]; host: GroupsHost } {
  const edges = new Map<string, Map<string, string>>(), said: number[] = [];
  const host = {
    // One frame per member: a number once.
    sendOnLink: (_linkId: string, frame: { t?: string; n?: number }) => { if (frame.t === "group-msg" && said.at(-1) !== frame.n) said.push(frame.n!); },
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
  return { groups: new Groups(host, groupStore), said, host };
}

const sessionOf = (groups: Groups, id: string) => (groups as unknown as { sessions: Map<string, GroupSession> }).sessions.get(id)!;

/** A group of `size` (me included) after `cycles` members joined and left. */
async function grown(groups: Groups, size: number, cycles: number): Promise<string> {
  const id = await groups.create("Ghosts", "mesh");
  const session = sessionOf(groups, id);
  for (let i = 1; i < size; i++) await session.admit(createIdentity().pubKeyZ32);
  for (let i = 0; i < cycles; i++) {
    const key = createIdentity().pubKeyZ32;
    await session.admit(key);
    await session.remove(key);
  }
  return id;
}

const record = async (id: string) => wrap((await store(STORES.groups, "readonly")).get(id)) as Promise<StoredGroup>;

afterEach(() => { vi.restoreAllMocks(); });

describe("a private group's saves", () => {
  it("a message writes a few KB, however long the group's membership history", async () => {
    const { groups, said } = engine();
    await groups.load();
    const id = await grown(groups, 31, 20);
    expect(JSON.stringify(await record(id)).length, "the record holds the chain").toBeGreaterThan(100_000);
    for (let i = 0; i < 3; i++) {
      const written = writes();
      expect((await groups.send(id, `hello ${i}`)).error).toBeNull();
      const total = Object.values(written).reduce((sum, n) => sum + n, 0);
      expect(total, `message ${i}: ${JSON.stringify(written)}`).toBeLessThan(8_000);
      expect(written[STORES.groups] ?? 0, "the record is not written").toBe(0);
      vi.restoreAllMocks();
    }
    expect(said).toEqual([0, 1, 2]);
    // A commit writes the record, and the next message is small again.
    await sessionOf(groups, id).rotate();
    const written = writes();
    await groups.send(id, "after the rotate");
    expect(written[STORES.groups] ?? 0).toBe(0);
    // Growing the history is the slow part (50 commits, each writing a record of up to 100 KB): 2 s on a quiet machine,
    // past the default 5 s on a busy CI runner.
  }, 30_000);

  it("a pin and a deletion for everyone, mine or a member's, write the small row, and are there when the app starts again", async () => {
    await clearProfileStores();
    const first = engine();
    await first.groups.load();
    const id = await grown(first.groups, 31, 20);
    const sent = await first.groups.send(id, "pin me");
    await first.groups.flush();
    const now = Date.now();
    const actions: Array<[string, () => Promise<unknown>]> = [
      ["a pin", () => first.groups.setPin(id, { id: sent.messageId!, n: now, by: "me", at: now })],
      ["a member's deletion", async () => { await first.groups.removed(id, "member:0:1"); await first.groups.flush(); }],
      ["my deletion", () => first.groups.setRemovals(id, [{ id: sent.messageId!, e: 1, at: now, pending: true }])],
      ["my deletion said", async () => { await first.groups.setRemovals(id, [{ id: sent.messageId!, e: 1, at: now }]); await first.groups.flush(); }],
    ];
    for (const [action, act] of actions) {
      const written = writes();
      await act();
      const total = Object.values(written).reduce((sum, n) => sum + n, 0);
      expect(total, `${action}: ${JSON.stringify(written)}`).toBeLessThan(8_000);
      expect(written[STORES.groups] ?? 0, `${action}: the record is not written`).toBe(0);
      vi.restoreAllMocks();
    }

    // Many deletions kept: a message does not write them again.
    for (let i = 2; i < 200; i++) await first.groups.removed(id, `member:0:${i}`);
    await first.groups.flush();
    const written = writes();
    await first.groups.send(id, "still small");
    expect(Object.values(written).reduce((sum, n) => sum + n, 0)).toBeLessThan(2_000);
    vi.restoreAllMocks();

    const again = engine();
    await again.groups.load();
    expect(again.groups.pinOf(id)).toMatchObject({ id: sent.messageId, n: now });
    expect(again.groups.isRemoved(id, "member:0:1")).toBe(true);
    expect(again.groups.isRemoved(id, "member:0:199")).toBe(true);
    expect(again.groups.removals(id)).toEqual([{ id: sent.messageId, e: 1, at: now }]);
    // A commit writes the record whole, with them in it: they are still there after the next start.
    await sessionOf(again.groups, id).rotate();
    await again.groups.flush();
    const third = engine();
    await third.groups.load();
    expect(third.groups.pinOf(id)).toMatchObject({ id: sent.messageId, n: now });
    expect(third.groups.isRemoved(id, "member:0:199")).toBe(true);
  }, 30_000);

  it("a member's message synced from my other device writes the small row, not the deletions kept, and its mark is there when the app starts again", async () => {
    await clearProfileStores();
    const first = engine();
    await first.groups.load();
    const id = await grown(first.groups, 5, 0);
    const bob = sessionOf(first.groups, id).others[0];
    for (let i = 0; i < 300; i++) await first.groups.removed(id, `${bob}:1:${i}`);
    await first.groups.flush();
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) {
      const written = writes();
      await first.groups.noteSyncedMessage(id, { linkId: `group:${id}`, id: `${bob}:1:${1000 + i}`, text: `hi ${i}`, sender: "peer", member: bob, timestamp: t0 + i } as StoredMessage);
      // The small row alone: the 300 deletions are ~18 KB more.
      expect(written[STORES.settings] ?? 0, `message ${i}: ${JSON.stringify(written)}`).toBeLessThan(2_000);
      expect(written[STORES.groups] ?? 0, `message ${i}: the record is not written`).toBe(0);
      vi.restoreAllMocks();
    }
    const came = first.groups.record(id)?.came;
    expect(came?.peer).toBeDefined();

    const again = engine();
    await again.groups.load();
    // When it came (its row is not stored here: its id is read again from the history).
    expect(again.groups.record(id)?.came?.peer).toBe(came!.peer);
    expect(again.groups.isRemoved(id, `${bob}:1:299`)).toBe(true);
  }, 30_000);

  it("two saves of a group at once, the second taking back what the first wrote to the small row: what is there when the app starts again is the second", async () => {
    await clearProfileStores();
    // A store whose small-row writes wait while `gate` is closed.
    let gate: Promise<void> | undefined;
    const slow: GroupStore = { ...(db as GroupStore), putGroupLight: async (groupId, light) => { if (gate) await gate; return db.putGroupLight!(groupId, light); } };
    const { groups, host } = engine(slow);
    await groups.load();
    const id = await grown(groups, 4, 0);
    await groups.removed(id, "x:1:1");
    await groups.flush();
    const store = (groups as unknown as { store: GroupStore }).store;
    const group = groups.record(id)!;
    let open!: () => void;
    gate = new Promise(resolve => { open = resolve; });
    group.reactionShown = { message: "m1", by: "peer", emoji: "👍", at: 1 };
    const shown = store.putGroup(group);
    await new Promise(resolve => setTimeout(resolve, 5));
    // Taken back while the first write is on its way.
    delete group.reactionShown;
    const back = store.putGroup(group);
    await new Promise(resolve => setTimeout(resolve, 5));
    open();
    await Promise.all([shown, back]);
    gate = undefined;
    await groups.flush();

    const again = new Groups(host, db);
    await again.load();
    expect(again.record(id)?.reactionShown, "the reaction taken back stays back after a restart").toBeUndefined();
  }, 30_000);

  it("a member's edit or deletion for everyone that comes in writes the edits it keeps to hand on, not the whole record, and they are there when the app starts again", async () => {
    const world = new CommunityWorld();
    vi.spyOn(Date, "now").mockImplementation(() => world.now);
    const [alice, bob] = ["alice", "bob"].map(name => world.add(name));
    const id = await alice.groups.create("Ghosts", "mesh");
    await bob.groups.joinByLink(await alice.groups.enableLink(id));
    await world.until(() => world.member(bob, id), 5 * 60_000);
    for (let i = 0; i < 40; i++) {
      const key = createIdentity().pubKeyZ32;
      await sessionOf(alice.groups, id).admit(key);
      await sessionOf(alice.groups, id).remove(key);
    }
    await world.run(60_000);
    const { messageId } = await bob.groups.send(id, "hello");
    await world.until(() => alice.messages.some(m => m.id === messageId), 60_000);
    await alice.groups.flush();
    const raw = alice.store as Required<GroupStore>;
    expect(JSON.stringify((await raw.getGroups()).find(g => g.id === id)).length, "the record holds the chain").toBeGreaterThan(40_000);
    const edits: Array<[string, { e: number; m: string; rm?: true }]> = [["an edit", { e: 1, m: "hello again" }], ["another", { e: 2, m: "hello, all" }], ["a deletion for everyone", { e: 3, m: REMOVED_TEXT, rm: true }]];
    for (const [action, edit] of edits) {
      const record = vi.spyOn(raw, "putGroup");
      expect(await bob.groups.sendEdit(id, { id: messageId!, ts: world.now, ...edit })).toBeNull();
      await world.run(5_000);
      await alice.groups.flush();
      expect(record.mock.calls.filter(([g]) => g.id === id).length, `${action}: the record is not written`).toBe(0);
      record.mockRestore();
    }
    const kept = sessionOf(alice.groups, id).state.relayEdits!.map(f => f.v);
    expect(kept).toEqual([3]);
    await world.restart(alice);
    expect(sessionOf(alice.groups, id).state.relayEdits!.map(f => f.v), "kept to hand on after a restart").toEqual(kept);
  }, 60_000);

  it("started again, the group goes on from its last number, without a gap or a number used twice", async () => {
    const first = engine();
    await first.groups.load();
    const id = await grown(first.groups, 3, 0);
    for (const text of ["one", "two", "three"]) await first.groups.send(id, text);
    await first.groups.flush();
    expect(first.said).toEqual([0, 1, 2]);
    expect((await record(id)).state!.seq, "the record reserves numbers above them").toBe(SEQ_BLOCK);

    const again = engine();
    await again.groups.load();
    await again.groups.send(id, "four");
    expect(again.said).toEqual([3]);
  });

  it("an app from before, reading the record alone, sends above every number used; back here, so does this one", async () => {
    const now = engine();
    await now.groups.load();
    const id = await grown(now.groups, 3, 2);
    for (let i = 0; i < 5; i++) await now.groups.send(id, `new ${i}`);
    await now.groups.flush();
    expect(now.said).toEqual([0, 1, 2, 3, 4]);

    // As the apps from before do: the groups' records, no small rows.
    const before: GroupStore = { getGroups: () => db.getGroups(), putGroup: group => db.putGroup(group), deleteGroup: groupId => db.deleteGroup(groupId), getMessages: linkId => db.getMessages(linkId) };
    const old = engine(before);
    await old.groups.load();
    for (let i = 0; i < 2; i++) await old.groups.send(id, `old ${i}`);
    await old.groups.flush();
    expect(Math.min(...old.said)).toBeGreaterThan(Math.max(...now.said));
    // Its small row is still there, from before the old app ran: the record it wrote since counts.
    expect(await wrap((await store(STORES.settings, "readonly")).get(groupLiveKey(id)))).toBeDefined();

    const back = engine();
    await back.groups.load();
    await back.groups.send(id, "back");
    expect(back.said[0]).toBeGreaterThan(Math.max(...old.said));
    expect(new Set([...now.said, ...old.said, ...back.said]).size).toBe(now.said.length + old.said.length + back.said.length);
  });

  it("a pin, an unpin or a member's deletion for everyone taken by an app from before is not undone back here by the row of their own", async () => {
    await clearProfileStores();
    const now = engine();
    await now.groups.load();
    const [one, two] = [await grown(now.groups, 3, 0), await grown(now.groups, 3, 0)];
    const m1 = (await now.groups.send(one, "m1")).messageId!, m2 = (await now.groups.send(one, "m2")).messageId!;
    const at = Date.now();
    // Group two: its record holds a pin (a commit wrote it whole), then a newer one goes to their row.
    await now.groups.setPin(two, { id: "first", n: at, by: "me", at });
    await sessionOf(now.groups, two).rotate();
    await now.groups.setPin(two, { id: "second", n: at + 1, by: "me", at });
    // Group one: a pin and a member's deletion in their row alone.
    await now.groups.setPin(one, { id: m1, n: at, by: "me", at });
    await now.groups.removed(one, "member:0:1");
    await now.groups.flush();

    // As the apps from before do: the groups' records, no small rows, no row for the pin and the deletions.
    const before: GroupStore = { getGroups: () => db.getGroups(), putGroup: group => db.putGroup(group), deleteGroup: groupId => db.deleteGroup(groupId), getMessages: linkId => db.getMessages(linkId) };
    const old = engine(before);
    await old.groups.load();
    expect(old.groups.pinOf(one)).toBeUndefined();
    expect(old.groups.pinOf(two)).toMatchObject({ id: "first" });
    // It pins, unpins and hears a deletion; it sends nothing and takes no commit.
    await old.groups.setPin(one, { id: m2, n: at + 2, by: "me", at });
    await old.groups.setPin(two, { id: "", n: at + 2, by: "me", at });
    await old.groups.removed(one, "member:0:2");
    await old.groups.flush();

    const back = engine();
    await back.groups.load();
    expect(back.groups.pinOf(one)).toMatchObject({ id: m2 });
    expect(back.groups.pinOf(two)).toMatchObject({ id: "" });
    expect(back.groups.isRemoved(one, "member:0:2")).toBe(true);
    // What the app from before never saw is lost with its row, as when it sends.
    expect(back.groups.isRemoved(one, "member:0:1")).toBe(false);

    // What this app takes from here on goes to their row again, and counts at the next start.
    await back.groups.removed(one, "member:0:3");
    await back.groups.setPin(one, { id: m1, n: at + 3, by: "me", at });
    await back.groups.flush();
    const third = engine();
    await third.groups.load();
    expect(third.groups.pinOf(one)).toMatchObject({ id: m1, n: at + 3 });
    expect(third.groups.isRemoved(one, "member:0:2")).toBe(true);
    expect(third.groups.isRemoved(one, "member:0:3")).toBe(true);
  });

  it("v1.10.1 loads a group whose small row carries `of` as if the row were not there; a row without `of`, from builds before, still counts here", async () => {
    await clearProfileStores();
    const now = engine();
    await now.groups.load();
    const id = await grown(now.groups, 3, 0);
    const sent = (await now.groups.send(id, "pin me")).messageId!;
    const at = Date.now();
    await now.groups.setPin(id, { id: sent, n: at, by: "me", at });
    await now.groups.removed(id, "member:0:1");
    await now.groups.flush();
    const getLight = async () => wrap((await store(STORES.settings, "readonly")).get(groupLightKey(id))) as Promise<GroupLight>;
    const putLight = async (light: GroupLight) => committed((await store(STORES.settings, "readwrite")).put(light, groupLightKey(id)));
    const light = await getLight();
    expect(light.of, "the row carries `of`").toEqual(expect.any(String));
    expect(light).toMatchObject({ pin: { id: sent }, removedIds: ["member:0:1"] });

    // v1.10.1's db.getGroups (`git show v1.10.1:packages/browser/src/engine/db.ts`): the groups store alone.
    const getGroupsV1101 = async () => openRows(STORES.groups, await wrap((await store(STORES.groups, "readonly")).getAll()) as StoredGroup[]);
    const read = await getGroupsV1101();
    await committed((await store(STORES.settings, "readwrite")).delete(groupLightKey(id)));
    expect(await getGroupsV1101(), "the row and its `of` change nothing it reads").toEqual(read);
    await putLight(light);

    // A row as builds before `of` wrote it: this one takes its pin and deletion, as it did.
    const { of: _, ...withoutOf } = light;
    await putLight(withoutOf);
    const back = engine();
    await back.groups.load();
    expect(back.groups.pinOf(id)).toMatchObject({ id: sent, n: at });
    expect(back.groups.isRemoved(id, "member:0:1")).toBe(true);
    await putLight(light);

    // v1.10.1 itself: the group loads, without the pin and deletion it never saw, and goes on sending.
    const v1101: GroupStore = { getGroups: getGroupsV1101, putGroup: group => db.putGroup(group), deleteGroup: groupId => db.deleteGroup(groupId), getMessages: linkId => db.getMessages(linkId) };
    const old = engine(v1101);
    await old.groups.load();
    expect(old.groups.pinOf(id)).toBeUndefined();
    expect(old.groups.isRemoved(id, "member:0:1")).toBe(false);
    await old.groups.send(id, "from 1.10.1");
    expect(old.said[0]).toBeGreaterThan(Math.max(...now.said));
  });

  it("killed right after a send saved its counter and frame: that save went to the small row, and opened again the text is stored and said", async () => {
    // The other tests' groups would be opened again too.
    await clearProfileStores();
    let dead = false;
    const die = () => { dead = true; throw new Error("killed"); };
    // A killed app writes nothing more.
    const disk: GroupStore = { getGroups: () => db.getGroups(), deleteGroup: groupId => db.deleteGroup(groupId), getMessages: linkId => db.getMessages(linkId),
      getGroupLive: () => db.getGroupLive(), putGroup: (group, live) => dead ? die() : db.putGroup(group, live), putGroupLive: (groupId, live) => dead ? die() : db.putGroupLive(groupId, live) };
    const first = engine(disk);
    await first.groups.load();
    const id = await grown(first.groups, 3, 0);
    await first.groups.send(id, "one");
    await first.groups.flush();
    // The kill: once the send saved, as its row is stored.
    first.host.storeMessage = async () => die();
    const written = writes();
    await first.groups.send(id, "two").catch(() => {});
    expect(dead).toBe(true);
    expect(written[STORES.groups] ?? 0, "the record is not written").toBe(0);
    expect(first.said).toEqual([0]);
    vi.restoreAllMocks();

    const again = engine(), stored: string[] = [];
    again.host.storeMessage = async message => { stored.push(message.text); return true; };
    await again.groups.load();
    await again.groups.tick();
    await vi.waitFor(() => expect(again.said).toEqual([1]));
    expect(stored).toEqual(["two"]);
    await again.groups.send(id, "three");
    expect(again.said).toEqual([1, 2]);
  });

  it("forgetting a group, or clearing the profile's data, deletes its small row", async () => {
    const { groups } = engine();
    await groups.load();
    const live = async (id: string) => wrap((await store(STORES.settings, "readonly")).get(groupLiveKey(id)));
    const [one, two] = [await grown(groups, 2, 0), await grown(groups, 2, 0)];
    for (const id of [one, two]) await groups.send(id, "hi");
    expect(await live(one)).toBeDefined();
    await db.deleteGroup(one);
    expect(await live(one)).toBeUndefined();
    expect(await live(two)).toBeDefined();
    await clearProfileStores();
    expect(await live(two)).toBeUndefined();
  });
});

/** Groups kept in memory as the engine's database keeps them, and the characters each write took. `old`: as apps from before, records alone. */
function counted(old = false) {
  const groups = new Map<string, StoredGroup>(), live = new Map<string, GroupLive>(), light = new Map<string, GroupLight>(), seqs = new Map<string, CommunitySeq>(), counts = { records: 0, chars: 0, lights: 0 };
  const memory: Required<Pick<GroupStore, "getGroups" | "putGroup" | "deleteGroup" | "getMessages" | "getGroupLive" | "putGroupLive" | "getGroupLight" | "putGroupLight" | "getCommunitySeqs" | "putCommunitySeq">> = {
    getGroups: async () => [...groups.values()].map(g => structuredClone(g)),
    putGroup: async (g, row) => {
      counts.records++; counts.chars += JSON.stringify(g).length + (row ? JSON.stringify(row).length : 0);
      groups.set(g.id, structuredClone(g));
      if (row !== undefined) light.delete(g.id);
      if (row) live.set(g.id, structuredClone(row)); else if (row === null) live.delete(g.id);
    },
    deleteGroup: async id => { groups.delete(id); live.delete(id); light.delete(id); seqs.delete(id); },
    getMessages: async () => [],
    getGroupLive: async () => structuredClone(live),
    putGroupLive: async (id, row) => { counts.chars += JSON.stringify(row).length; live.set(id, structuredClone(row)); },
    getGroupLight: async () => structuredClone(light),
    putGroupLight: async (id, row) => { counts.lights++; counts.chars += JSON.stringify(row).length; light.set(id, structuredClone(row)); },
    getCommunitySeqs: async () => structuredClone(seqs),
    putCommunitySeq: async (id, counter) => { counts.chars += JSON.stringify(counter).length; seqs.set(id, { ...counter }); },
  };
  const as = (before: boolean): GroupStore => before ? { getGroups: memory.getGroups, putGroup: g => memory.putGroup(g), deleteGroup: memory.deleteGroup, getMessages: memory.getMessages } : memory;
  return { store: as(old), as, groups, live, light, seqs, counts };
}

const communityOf = (groups: Groups, id: string) => groups.communities.session(id)!;
/** The number a community message was sent at: the last part of its id. */
const numberOf = (messageId: string | undefined) => Number(messageId!.split(":").at(-1));

describe("a community's saves", () => {
  it("a message writes a few KB, however long the community's membership history", async () => {
    const memory = counted();
    const { groups } = engine(memory.store);
    await groups.load();
    const id = await groups.create("Ghosts", "community");
    const session = communityOf(groups, id);
    for (let i = 1; i < 32; i++) await session.admit(createIdentity().pubKeyZ32);
    const grow = async (cycles: number) => {
      for (let i = 0; i < cycles; i++) {
        const key = createIdentity().pubKeyZ32;
        await session.admit(key);
        await session.remove(key);
      }
    };
    const measure = async (label: string) => {
      const record = JSON.stringify(memory.groups.get(id)).length;
      const { chars, records } = memory.counts;
      for (let i = 0; i < 50; i++) expect((await groups.send(id, `${label} ${i} `.padEnd(200, "x"))).error).toBeNull();
      await groups.flush();
      return { record, perMessage: (memory.counts.chars - chars) / 50, records: memory.counts.records - records };
    };
    const fresh = await measure("32 members");
    await grow(60);
    const grown = await measure("after 60 joins and removals");
    expect(grown.record, "the record holds the chain").toBeGreaterThan(2 * fresh.record);
    for (const { perMessage, records, record } of [fresh, grown]) {
      // A message writes a small part of the record, not the record.
      expect(perMessage).toBeLessThan(record / 4);
      // One whole write each `SEQ_BLOCK` numbers at most.
      expect(records).toBeLessThanOrEqual(1);
    }
    // A commit writes the record, and the next message is small again.
    await session.rotate();
    const { records } = memory.counts;
    await groups.send(id, "after the rotate");
    await groups.send(id, "and again");
    expect(memory.counts.records - records).toBeLessThanOrEqual(1);
  }, 300_000);

  it("a reaction I send or the chat list's reaction line, or a pin, writes their row, not the whole record, and they are there when the app starts again", async () => {
    const memory = counted();
    const now = engine(memory.store);
    await now.groups.load();
    const id = await now.groups.create("Ghosts", "community");
    const session = communityOf(now.groups, id);
    for (let i = 1; i < 250; i++) await session.admit(createIdentity().pubKeyZ32);
    await now.groups.send(id, "hi");
    await now.groups.flush();
    const { records, lights } = memory.counts;
    for (let i = 1; i <= 20; i++) {
      // Mine: my highest reaction number goes up.
      now.groups.keepReactionsLast(id, i);
      await now.groups.flush();
      // A member's to a line of mine: the chat list's line changes.
      now.groups.record(id)!.reactionShown = { message: `m${i}`, by: "ana", emoji: "👍", at: 1_000 + i };
      now.groups.saveGroupLight(id);
      await now.groups.flush();
    }
    now.groups.record(id)!.pin = { id: "ana:7", by: "ana", at: 5 } as unknown as StoredGroup["pin"];
    now.groups.saveGroupLight(id);
    await now.groups.flush();
    expect(memory.counts.records - records, "the whole record").toBe(0);
    expect(memory.counts.lights - lights, "their row").toBe(41);
    expect(memory.groups.get(id)!.reactionsLast, "the record is behind").toBeUndefined();

    const again = engine(memory.store);
    await again.groups.load();
    const group = again.groups.record(id)!;
    expect(group.reactionsLast).toBe(20);
    expect(group.reactionShown).toEqual({ message: "m20", by: "ana", emoji: "👍", at: 1_020 });
    expect(group.pin).toMatchObject({ id: "ana:7" });
    // A message writes the small row alone, not their row again.
    const before = memory.counts.lights;
    await again.groups.send(id, "after the restart");
    await again.groups.flush();
    expect(memory.counts.lights).toBe(before);

    // An app from before reads the record alone: a reaction it takes writes the record, and back here the record counts.
    const old = engine(memory.as(true));
    await old.groups.load();
    old.groups.keepReactionsLast(id, 30);
    await old.groups.flush();
    const back = engine(memory.store);
    await back.groups.load();
    expect(back.groups.record(id)!.reactionsLast).toBe(30);
    expect(back.groups.record(id)!.reactionShown, "the record's: the row is not what it went with").toBeUndefined();

    // A delete for everyone still writes the record whole: its copy of the messages must lose the deleted text.
    const whole = memory.counts.records;
    back.groups.record(id)!.removedIds = ["ana:3"];
    back.groups.saveGroupLight(id);
    await back.groups.flush();
    expect(memory.counts.records - whole, "a delete for everyone").toBe(1);
    expect(memory.groups.get(id)!.removedIds).toEqual(["ana:3"]);
  }, 300_000);

  it("two saves on their way at once, the second taking back the reaction line or the pin the first set: their row ends as the second says, after a start too", async () => {
    const set = { reactionShown: { message: "m1", by: "ana", emoji: "👍", at: 1_001 }, pin: { id: "ana:7", by: "ana", at: 5 } };
    for (const field of ["reactionShown", "pin"] as const) {
      const memory = counted();
      const now = engine(memory.store);
      await now.groups.load();
      const id = await now.groups.create("Ghosts", "community");
      await now.groups.send(id, "hi");
      await now.groups.flush();
      // Their row's writes wait until both saves are on their way, as two frames handled at once.
      const put = memory.store.putGroupLight!;
      let open!: () => void;
      const gate = new Promise<void>(resolve => { open = resolve; });
      memory.store.putGroupLight = async (groupId, row) => { await gate; await put(groupId, row); };
      const save = (now.groups as unknown as { store: GroupStore }).store;
      const group = now.groups.record(id)!;
      (group as Record<string, unknown>)[field] = set[field];
      const first = save.putGroup(group);
      delete group[field];
      const second = save.putGroup(group);
      open();
      await Promise.all([first, second]);
      await now.groups.flush();
      expect(memory.light.get(id)?.[field], field).toBeUndefined();

      const again = engine(memory.store);
      await again.groups.load();
      expect(again.groups.record(id)![field], field).toBeUndefined();
    }
  }, 60_000);

  it("started again, an app from before reading the record alone sends above every number used; back here, so does this one", async () => {
    const memory = counted();
    const now = engine(memory.store);
    await now.groups.load();
    const id = await now.groups.create("Ghosts", "community");
    for (let i = 0; i < 2; i++) await communityOf(now.groups, id).admit(createIdentity().pubKeyZ32);
    const said: number[] = [];
    for (let i = 0; i < 5; i++) said.push(numberOf((await now.groups.send(id, `new ${i}`)).messageId));
    await now.groups.flush();
    expect(said).toEqual([0, 1, 2, 3, 4]);
    expect(memory.groups.get(id)!.community!.seq, "the record reserves numbers above them").toBe(SEQ_BLOCK);

    const again = engine(memory.store);
    await again.groups.load();
    said.push(numberOf((await again.groups.send(id, "five")).messageId));
    await again.groups.flush();
    expect(said.at(-1), "no gap, no number used twice").toBe(5);

    const old = engine(memory.as(true));
    await old.groups.load();
    const oldSaid: number[] = [];
    for (let i = 0; i < 2; i++) oldSaid.push(numberOf((await old.groups.send(id, `old ${i}`)).messageId));
    await old.groups.flush();
    expect(Math.min(...oldSaid)).toBeGreaterThan(Math.max(...said));
    expect(memory.live.has(id), "its small row is still there, from before the old app ran").toBe(true);

    const back = engine(memory.store);
    await back.groups.load();
    const last = numberOf((await back.groups.send(id, "back")).messageId);
    expect(last).toBeGreaterThan(Math.max(...oldSaid));
  });

  it("past the numbers its record reserves under one commit, a message writes the record again, so a restart and an app from before send above them", async () => {
    const memory = counted();
    const now = engine(memory.store);
    await now.groups.load();
    const id = await now.groups.create("Ghosts", "community");
    await communityOf(now.groups, id).admit(createIdentity().pubKeyZ32);
    let last = -1;
    for (let i = 0; i <= SEQ_BLOCK; i++) last = numberOf((await now.groups.send(id, `line ${i}`)).messageId);
    await now.groups.flush();
    expect(last).toBe(SEQ_BLOCK);
    expect(memory.groups.get(id)!.community!.seq, "the next block").toBeGreaterThan(SEQ_BLOCK + 1);

    const again = engine(memory.store);
    await again.groups.load();
    const next = numberOf((await again.groups.send(id, "after the restart")).messageId);
    expect(next).toBe(SEQ_BLOCK + 1);
    await again.groups.flush();

    const old = engine(memory.as(true));
    await old.groups.load();
    expect(numberOf((await old.groups.send(id, "old app")).messageId)).toBeGreaterThan(next);
  }, 120_000);

  it("past the numbers its record reserves under one commit, fleeting frames write the record again, so a restart and an app from before send above them", async () => {
    const memory = counted();
    const now = engine(memory.store);
    await now.groups.load();
    const id = await now.groups.create("Ghosts", "community");
    await communityOf(now.groups, id).admit(createIdentity().pubKeyZ32);
    await now.groups.send(id, "before the call");
    await now.groups.flush();
    const { records } = memory.counts;
    for (let i = 0; i <= SEQ_BLOCK + 4; i++) await now.groups.communities.sendApp(id, { t: GROUP_HAVE_FRAME, ids: [`photo-${i}`] });
    const spent = communityOf(now.groups, id).state.seq;
    expect(spent).toBeGreaterThan(SEQ_BLOCK + 1);
    expect(memory.counts.records - records, "the record once, past its block; the counter's row for the others").toBe(1);
    expect(memory.seqs.get(id)!.seq).toBe(spent);

    // Killed: nothing more is written.
    const again = engine(memory.store);
    await again.groups.load();
    const next = numberOf((await again.groups.send(id, "after the restart")).messageId);
    expect(next).toBeGreaterThanOrEqual(spent);
    await again.groups.flush();

    const old = engine(memory.as(true));
    await old.groups.load();
    expect(numberOf((await old.groups.send(id, "old app")).messageId)).toBeGreaterThan(next);
  }, 120_000);

  it("a community record written whole by an app from before, with no small row, loads as it is", async () => {
    const memory = counted(true);
    const old = engine(memory.store);
    await old.groups.load();
    const id = await old.groups.create("Ghosts", "community");
    await communityOf(old.groups, id).admit(createIdentity().pubKeyZ32);
    for (let i = 0; i < 3; i++) await old.groups.send(id, `old ${i}`);
    await old.groups.flush();
    const before = memory.groups.get(id)!;
    expect(before.seqReserved).toBeUndefined();

    const now = engine(memory.as(false));
    await now.groups.load();
    const session = communityOf(now.groups, id);
    expect(session.state.chain.length).toBe(before.community!.chain.length);
    expect(session.state.seq).toBe(before.community!.seq);
    expect(numberOf((await now.groups.send(id, "new")).messageId)).toBe(3);
  });

  it("every other read and write of the database reaches it through the store the communities are given", async () => {
    // Required: a member added to `GroupStore` has to be named here, and is then checked to come through.
    const calls: string[] = [];
    const stub = (name: string) => async () => { calls.push(name); return undefined as never; };
    const raw: Required<GroupStore> = {
      getGroups: stub("getGroups"), putGroup: stub("putGroup"), deleteGroup: stub("deleteGroup"), getMessages: stub("getMessages"),
      getMessage: stub("getMessage"), getMessagePage: stub("getMessagePage"), getFramedMessages: stub("getFramedMessages"),
      getMessageSummary: stub("getMessageSummary"), getGroupLive: stub("getGroupLive"), putGroupLive: stub("putGroupLive"),
      getGroupLight: stub("getGroupLight"), putGroupLight: stub("putGroupLight"), getCommunitySeqs: stub("getCommunitySeqs"),
      putCommunitySeq: stub("putCommunitySeq"), getGroupsLeft: stub("getGroupsLeft"), putGroupLeft: stub("putGroupLeft"),
      deleteGroupLeft: stub("deleteGroupLeft"),
    };
    // The small rows are the rows' own (`GroupRows`): what a session saves goes through `putGroup`.
    const own = ["getGroupLive", "putGroupLive", "getGroupLight", "putGroupLight"];
    const given = new GroupRows(raw).store as unknown as Record<string, unknown>;
    for (const name of Object.keys(raw).filter(name => !own.includes(name))) {
      expect(given[name], name).toBeTypeOf("function");
      calls.length = 0;
      await (given[name] as (...args: unknown[]) => Promise<unknown>)({ id: "g" }, { id: "g", seq: 1, seqH: "h" });
      expect(calls, name).toContain(name);
    }
  });
});
