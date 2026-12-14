// covers: devices.companion.app
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, fromZ32, toBase64Url, type CompanionSyncEngine, type PollIntervals } from "@ghostly/core";
import { COMPANION_SYNC_STORE_KEY, CompanionPeerManager, type CompanionPeerHost } from "../src/engine/companionPeer";
import { db } from "../src/engine/db";
import {
  COMPANION_SYNC_META_KEY,
  COMPANION_SYNC_RANGE,
  COMPANION_SYNC_SCOPE_RANGE,
  STORES,
  clearProfileStores,
  companionSyncScopeKey,
  setDatabaseName,
  store,
  transact,
  wrap,
} from "../src/shared/idb";
import type { EngineState, Settings } from "../src/shared/types";

/*
 * Companion sync keeps its state as a small row plus one row per scope (chat, group, contacts, settings), and a save
 * writes the small row and the rows of the scopes that changed: one message no longer rewrites every chat's log. The
 * single record earlier versions kept loads as before and is converted by the next save in one transaction; a read
 * that fails refuses (never "nothing stored"), and "Clear all data" removes every row.
 */

const FAST_POLL: PollIntervals = { active: 30, idle: 60, fast: 20, background: 80, connected: 200 };
const CHATS = Array.from({ length: 10 }, (_, i) => `chat${i}`);
const TEXT = "A short line of chat text, about as long as people usually type them. ok";

let state: EngineState;
const host = (): CompanionPeerHost => ({
  getState: () => state,
  getSettings: () => ({ online: false, nick: "Me" }) as Settings,
  online: () => false,
  ownName: () => "Desktop",
  transport: () => ({ publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "mem", relays: [] }) }),
  pollIntervals: () => FAST_POLL,
  createPeerConnection: () => undefined,
  nativeTransports: () => ({}),
  storage: () => db,
  hasChat: (id) => state.links.some((link) => link.id === id),
  isMessageDeleted: () => false,
  applyContactDelta: async () => false,
  applyChatPinDelta: async () => false,
  applySafeSettings: async () => false,
  noteSyncedMessage: async () => {},
  noteSyncedDelete: async () => {},
  notifyMessagesChanged: async () => {},
  emitState: () => {},
  // Saves only when the test asks (`flushSave`), as after a batch.
  saveDebounceMs: 3_600_000,
});

const managers: CompanionPeerManager[] = [];
function manager(): CompanionPeerManager {
  const made = new CompanionPeerManager(host());
  managers.push(made);
  return made;
}
const engineOf = (m: CompanionPeerManager) => (m as unknown as { engine: CompanionSyncEngine }).engine;
// In key order: a restart reads them back sorted, as the single record did.
const revisionsOf = (m: CompanionPeerManager) =>
  [...(m as unknown as { revisions: Map<string, number> }).revisions].sort((a, b) => (a[0] < b[0] ? -1 : 1));

let seq = 0;
function addMessages(m: CompanionPeerManager, chat: string, count: number): void {
  for (let i = 0; i < count; i++) {
    const id = `m${++seq}`;
    const res = m.recordDelta({
      scope: `chat:${chat}`,
      itemId: id,
      revision: 1,
      kind: "chat.message",
      timestamp: 1_700_000_000_000 + seq,
      payload: { id, from: "me", text: TEXT, timestamp: 1_700_000_000_000 + seq },
    });
    expect(res.ok).toBe(true);
  }
}

/** Bytes (as JSON) of every value put in the settings store while it runs. */
async function bytesPut(work: () => Promise<void>): Promise<{ bytes: number; keys: IDBValidKey[] }> {
  const keys: IDBValidKey[] = [];
  let bytes = 0;
  const original = IDBObjectStore.prototype.put;
  const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
    if (this.name === STORES.settings) {
      bytes += JSON.stringify(value)?.length ?? 0;
      if (key !== undefined) keys.push(key);
    }
    return original.call(this, value, key);
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return { bytes, keys };
}

async function rowKeys(): Promise<IDBValidKey[]> {
  return wrap((await store(STORES.settings, "readonly")).getAllKeys(COMPANION_SYNC_RANGE()));
}
async function getKey(key: string): Promise<unknown> {
  return wrap((await store(STORES.settings, "readonly")).get(key));
}

/** The single record a version before the per-scope rows kept under `companionSync`, made from the saved rows. */
async function asEarlierRecord(): Promise<Record<string, unknown>> {
  const s = await store(STORES.settings, "readonly");
  const [meta, rows] = await Promise.all([
    wrap(s.get(COMPANION_SYNC_META_KEY)) as Promise<Record<string, unknown> & { engine: Record<string, unknown> }>,
    wrap(s.getAll(COMPANION_SYNC_SCOPE_RANGE())) as Promise<{ scope: string; engine?: unknown; revisions?: [string, number][] }[]>,
  ]);
  const { engine, scopes: _scopes, saveId: _saveId, ...rest } = meta;
  const revisions = Object.fromEntries(
    rows.flatMap((row) => (row.revisions ?? []).map(([item, rev]) => [`${row.scope}\0${item}`, rev] as const)).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
  );
  const scopes = Object.fromEntries(rows.filter((row) => row.engine).map((row) => [row.scope, row.engine]));
  return { ...rest, revisions, snapshot: { ...engine, scopes } };
}

async function storeAsEarlierVersion(record: Record<string, unknown>): Promise<void> {
  await transact([STORES.settings], (s) => {
    s[STORES.settings]!.delete(COMPANION_SYNC_RANGE());
    s[STORES.settings]!.put(record, COMPANION_SYNC_STORE_KEY);
  });
}

async function pairedWithMessages(perChat: number): Promise<CompanionPeerManager> {
  const m = manager();
  await m.load();
  await m.pair({ peerKey: `${createIdentity().pubKeyZ32}:Pi` });
  for (const chat of CHATS) addMessages(m, chat, perChat);
  await m.markRead({ scope: "chat:chat3", upToTimestamp: 1_700_000_000_500, messageId: "m3" });
  await m.flushSave();
  return m;
}

/** Everything a restart has to bring back the same. */
const saved = (m: CompanionPeerManager) => {
  const status = m.status();
  return {
    snapshot: engineOf(m).exportSnapshot(),
    revisions: revisionsOf(m),
    deviceId: status.deviceId,
    enabled: status.enabled,
    companions: status.companions.map((c) => [c.deviceId, c.name]),
    scopeCounts: status.scopeCounts,
    readCursors: status.readCursors,
  };
};

let profileSeq = 0;
beforeEach(() => {
  setDatabaseName(`companion-store-per-scope-${++profileSeq}`);
  state = {
    links: CHATS.map((id) => ({ id, peerPubKeyZ32: createIdentity().pubKeyZ32, label: id, peerNick: id, peerVerified: false })),
    groups: [],
    settings: { online: false, nick: "Me" },
    transport: { protocol: "mem", relays: [] },
  } as unknown as EngineState;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const m of managers.splice(0)) await m.stop().catch(() => {});
  await clearProfileStores();
});

describe("companion sync store, one row per scope", { timeout: 60_000 }, () => {
  it("one more message after 10,000 writes its chat's row and the small row, not every chat's", async () => {
    const m = manager();
    await m.load();
    await m.pair({ peerKey: `${createIdentity().pubKeyZ32}:Pi` });
    // 20 batches of 500 messages across 10 chats, each batch saved as an inbound batch is.
    for (let batch = 0; batch < 20; batch++) {
      addMessages(m, CHATS[batch % CHATS.length]!, 500);
      await m.flushSave();
    }
    const whole = JSON.stringify(engineOf(m).exportSnapshot()).length;
    const chatRow = JSON.stringify(engineOf(m).exportSnapshot().scopes["chat:chat4"]).length;

    const one = await bytesPut(async () => {
      addMessages(m, "chat4", 1);
      await m.flushSave();
    });

    // Its own chat's row (1,000 messages) plus the small row: about a tenth of the whole state, never all of it.
    expect(one.bytes).toBeLessThan(whole / 5);
    expect(one.bytes).toBeLessThan(chatRow + 16_384);
    expect(one.keys.sort()).toEqual([COMPANION_SYNC_META_KEY, companionSyncScopeKey("chat:chat4")].sort());
  });

  it("a restart reads back the same state: items, evicted winners, revisions, read cursors, status", async () => {
    const m = await pairedWithMessages(40);
    // Past the 4,096-entry log of one chat: its oldest winners are kept as evicted ones.
    addMessages(m, "chat7", 4_200);
    await m.setEnabled(false);
    const before = saved(m);
    expect(before.snapshot.scopes["chat:chat7"]?.evicted?.length).toBeGreaterThan(0);
    expect(Object.keys(before.readCursors)).toEqual(["chat:chat3"]);
    await m.stop();

    const again = manager();
    await again.load();
    expect(saved(again)).toEqual(before);
    expect(await getKey(COMPANION_SYNC_STORE_KEY)).toBeUndefined();
    const meta = (await getKey(COMPANION_SYNC_META_KEY)) as { scopes: string[] };
    expect((await rowKeys()).filter((key) => key !== COMPANION_SYNC_META_KEY).sort()).toEqual(meta.scopes.map(companionSyncScopeKey).sort());
  });

  it("a removed chat's row goes with it", async () => {
    const m = await pairedWithMessages(5);
    expect(await getKey(companionSyncScopeKey("chat:chat2"))).toBeDefined();
    state = { ...state, links: state.links.filter((link) => link.id !== "chat2") };
    m.onStateEmitted(state);
    await m.flushSave();
    expect(await getKey(companionSyncScopeKey("chat:chat2"))).toBeUndefined();
    const meta = (await getKey(COMPANION_SYNC_META_KEY)) as { scopes: string[] };
    expect(meta.scopes).not.toContain("chat:chat2");
    const again = manager();
    await again.load();
    expect(saved(again)).toEqual(saved(m));
  });

  it("the single record of an earlier version loads as before and the next save converts it in one transaction", async () => {
    const m = await pairedWithMessages(30);
    const before = saved(m);
    const earlier = await asEarlierRecord();
    await m.stop();
    await storeAsEarlierVersion(earlier);
    expect(await rowKeys()).toEqual([]);

    const loaded = manager();
    const reads = await bytesPut(() => loaded.load());
    expect(saved(loaded)).toEqual(before);
    // Reading writes nothing: the record stays as it is until something changes.
    expect(reads.keys).toEqual([]);
    expect(await getKey(COMPANION_SYNC_STORE_KEY)).toEqual(earlier);

    // A crash in the middle of the conversion (the transaction aborts): the earlier record is left whole, no row.
    const original = IDBObjectStore.prototype.put;
    const failing = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (typeof key === "string" && key.startsWith(companionSyncScopeKey("chat:chat5"))) throw new DOMException("crashed", "UnknownError");
      return original.call(this, value, key);
    });
    addMessages(loaded, "chat1", 1);
    await loaded.flushSave();
    failing.mockRestore();
    expect(await getKey(COMPANION_SYNC_STORE_KEY)).toEqual(earlier);
    expect(await rowKeys()).toEqual([]);
    const fromEarlier = manager();
    await fromEarlier.load();
    expect(saved(fromEarlier)).toEqual(before);

    // The next save converts it whole: the rows, the small row, and the earlier record gone.
    addMessages(loaded, "chat1", 1);
    await loaded.flushSave();
    expect(await getKey(COMPANION_SYNC_STORE_KEY)).toBeUndefined();
    const meta = (await getKey(COMPANION_SYNC_META_KEY)) as { scopes: string[] };
    expect(meta.scopes).toEqual(expect.arrayContaining(CHATS.map((chat) => `chat:${chat}`)));
    const converted = manager();
    await converted.load();
    expect(saved(converted)).toEqual(saved(loaded));
  });

  it("rows next to an earlier version's record are older than it: the record wins and the rows are replaced", async () => {
    const m = await pairedWithMessages(5);
    const rowsBefore = await rowKeys();
    // An earlier version, run after this one (a downgrade), saved its own record with another companion.
    const earlier = await asEarlierRecord();
    const other = createIdentity();
    const { devices: _devices, ...rest } = earlier;
    await m.stop();
    await transact([STORES.settings], (s) => {
      s[STORES.settings]!.put({ ...rest, devices: [{ key: toBase64Url(fromZ32(other.pubKeyZ32)), role: "companion", name: "Laptop" }] }, COMPANION_SYNC_STORE_KEY);
    });

    const loaded = manager();
    await loaded.load();
    expect(loaded.status().companions.map((c) => c.name)).toEqual(["Laptop"]);
    addMessages(loaded, "chat0", 1);
    await loaded.flushSave();
    expect(await getKey(COMPANION_SYNC_STORE_KEY)).toBeUndefined();
    expect((await rowKeys()).length).toBe(rowsBefore.length);
    const again = manager();
    await again.load();
    expect(again.status().companions.map((c) => c.name)).toEqual(["Laptop"]);
  });

  it("a saved scope whose row is missing refuses the state, and nothing is written over it", async () => {
    const m = await pairedWithMessages(5);
    await m.stop();
    await transact([STORES.settings], (s) => { s[STORES.settings]!.delete(companionSyncScopeKey("chat:chat6")); });
    const meta = await getKey(COMPANION_SYNC_META_KEY);

    const loaded = manager();
    const writes = await bytesPut(async () => {
      await loaded.load();
      expect(loaded.status().error).toBe("corrupt");
      await expect(loaded.pair({ peerKey: `${createIdentity().pubKeyZ32}:Other` })).rejects.toThrow("companion-corrupt");
      await loaded.flushSave();
    });
    expect(writes.keys).toEqual([]);
    expect(await getKey(COMPANION_SYNC_META_KEY)).toEqual(meta);
  });

  it("a scope row that cannot be read refuses (companion-storeUnavailable) and writes nothing; the next read loads it", async () => {
    const m = await pairedWithMessages(5);
    const before = saved(m);
    await m.stop();
    const keysBefore = await rowKeys();

    const loaded = manager();
    const original = IDBObjectStore.prototype.getAll;
    const failing = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, query?: IDBValidKey | IDBKeyRange | null, count?: number) {
      if (query instanceof IDBKeyRange) throw new DOMException("The read failed", "UnknownError");
      return original.call(this, query, count);
    });
    const writes = await bytesPut(async () => {
      await expect(loaded.load()).rejects.toThrow("companion-storeUnavailable");
      await expect(loaded.pair({ peerKey: `${createIdentity().pubKeyZ32}:Other` })).rejects.toThrow("companion-storeUnavailable");
      await expect(loaded.setEnabled(true)).rejects.toThrow("companion-storeUnavailable");
    });
    failing.mockRestore();
    expect(writes.keys).toEqual([]);
    expect(await rowKeys()).toEqual(keysBefore);

    await loaded.load();
    expect(saved(loaded)).toEqual(before);
  });

  it("turning it off and revoking a companion keep the rows whole; Clear all data removes every row", async () => {
    const m = await pairedWithMessages(5);
    const second = createIdentity().pubKeyZ32;
    await m.pair({ peerKey: `${second}:Laptop` });
    await m.revoke({ device: second, rotateSecret: false });
    await m.setEnabled(false);
    const before = saved(m);
    await m.stop();
    const again = manager();
    await again.load();
    expect(saved(again)).toEqual(before);
    expect(again.status().enabled).toBe(false);
    await again.stop();

    // A stray row and an earlier version's record go too.
    await transact([STORES.settings], (s) => {
      s[STORES.settings]!.put({ scope: "chat:gone" }, companionSyncScopeKey("chat:gone"));
      s[STORES.settings]!.put({ version: 1 }, COMPANION_SYNC_STORE_KEY);
    });
    expect((await rowKeys()).length).toBeGreaterThan(CHATS.length);
    await clearProfileStores();
    expect(await rowKeys()).toEqual([]);
    expect(await getKey(COMPANION_SYNC_STORE_KEY)).toBeUndefined();
  });
});
