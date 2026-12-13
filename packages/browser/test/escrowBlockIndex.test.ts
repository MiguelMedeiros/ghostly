// covers: storage.indexeddb, payments.escrow.engine
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLS_MARKET_KIND,
  checkStatusCard,
  createIdentity,
  formatPlsMarketBlock,
  randomBytes,
  signPlsMarketListing,
} from "@ghostly/core";
import { createDatabase, putRows, restoreDatabase, snapshotDatabase } from "../src/backup/database";
import { ESCROW_INDEX_BUILD, db } from "../src/engine/db";
import { ESCROW_MARKET_SEED_KEY, ESCROW_MASTER_SEED_KEY, EscrowOps } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import type { StoragePort } from "../src/engine/storagePort";
import { DB_VERSION, ESCROW_BLOCK_STAMP, STORES, clearProfileStores, openDb, setDatabaseName, transact, wrap } from "../src/shared/idb";
import { ESCROW_BLOCK_INDEX_VERSION, carriesEscrowBlock } from "../src/shared/plsEscrowFilter";
import type { GroupView, Settings, StoredMessage } from "../src/shared/types";

/**
 * The escrow index of the IndexedDB message store (`db.getEscrowBlockMessages`, `STORES.escrowBlocks`): an escrow list
 * without a chat, a market list and an unknown escrow id read the rows that carry an escrow or a listing, never a chat
 * whole, and answer exactly what whole-chat reads answer, whichever write path put the rows there; the index is built
 * again from the messages when it is missing, of another index version, cleared, or comes from a backup.
 */

const ops: EscrowOps[] = [];

afterEach(async () => {
  for (const o of ops.splice(0)) o.stop();
  ESCROW_INDEX_BUILD.step = 2_000;
  vi.restoreAllMocks();
  await clearProfileStores();
});

const GROUP_ID = "grp_escrow_index";
const GROUP = `group:${GROUP_ID}`;
const noFetch = async (): Promise<Response> => new Response("Not found", { status: 404 });

function settingsFor(nick: string): Settings {
  return {
    online: true, nick, relays: [], iceServers: [], mints: [], mintsInitialized: false, escrowAutoApproveSats: 1_000_000,
  } as Settings;
}

function groupViewFor(keys: Record<string, string>, me: string): GroupView {
  return {
    id: GROUP_ID, name: "Escrow desk", createdAt: 1_000, profile: "mesh", status: "active", myKey: keys[me], isAdmin: me === "buyer",
    canSend: true, lastMessageAt: 1_000, invited: [], memberLinks: {},
    members: Object.entries(keys).map(([role, key]) => ({ key, role: role === "buyer" ? "admin" : "member", me: role === me, nick: role, online: true, missing: 0 })),
  } as unknown as GroupView;
}

/**
 * Buyer, seller and arbitrator EscrowOps that trade in one group for real (signed frames, cards, listings); every group
 * row as a watcher (a fourth member who takes no part) would get it, latest version per id.
 */
async function tradedGroupRows(keys: Record<"buyer" | "seller" | "arbitrator" | "watcher", string>): Promise<StoredMessage[]> {
  const roles = ["buyer", "seller", "arbitrator"] as const;
  const peers = {} as Record<(typeof roles)[number], { ops: EscrowOps; messages: Map<string, StoredMessage[]> }>;
  const log = new Map<string, StoredMessage>();
  let seq = 0;
  for (const role of roles) {
    const messages = new Map<string, StoredMessage[]>();
    const node = {
      options: { lnurlFetch: noFetch }, settings: settingsFor(role), networkOn: true, links: new Map(), bitcoins: { testnet: { sources: { active: undefined } } },
      groups: { view: (id: string) => (id === GROUP_ID ? groupViewFor(keys, role) : undefined), views: () => [groupViewFor(keys, role)] },
      storage: {
        getMessages: async (scope: string) => [...(messages.get(scope) ?? [])],
        getMessage: async (scope: string, id: string) => (messages.get(scope) ?? []).find((m) => m.id === id),
      },
      metaChanged: () => {},
      sendMessage: async () => ({ error: "no 1:1 chats here", messageId: undefined }),
      sendGroupMessage: async (params: { groupId: string; text: string; card?: unknown }) => {
        const id = `${keys[role]}:${++seq}`;
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        const row = (sender: "me" | "peer"): StoredMessage => ({
          id, linkId: GROUP, sender, member: keys[role], nick: role, text: params.text, timestamp: Date.now() + seq,
          ...(card ? { card: structuredClone(card) } : {}),
        }) as StoredMessage;
        log.set(id, row("peer"));
        for (const target of roles) {
          const list = peers[target].messages.get(GROUP) ?? [];
          list.push(row(target === role ? "me" : "peer"));
          peers[target].messages.set(GROUP, list);
        }
        for (const target of [role, ...roles.filter((r) => r !== role)]) {
          await peers[target].ops.onStoredMessage(peers[target].messages.get(GROUP)!.find((m) => m.id === id)!);
        }
        return { error: null, messageId: id };
      },
      editMessage: async (params: { linkId: string; messageId: string; text: string; card?: unknown }) => {
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        const edit = (m: StoredMessage): StoredMessage => ({ ...m, text: params.text, ...(card ? { card: structuredClone(card) } : {}) });
        for (const target of roles) {
          const list = peers[target].messages.get(params.linkId) ?? [];
          const at = list.findIndex((m) => m.id === params.messageId);
          if (at >= 0) list[at] = edit(list[at]!);
        }
        const logged = log.get(params.messageId);
        if (logged) log.set(params.messageId, edit(logged));
        return { error: null, messageId: params.messageId };
      },
    };
    const o = new EscrowOps(node as unknown as GhostlyNode);
    ops.push(o);
    peers[role] = { ops: o, messages };
  }

  const joined = await peers.buyer.ops.escrowPropose({
    linkId: GROUP, title: "Icon pack", network: "mutinynet", amountSats: 85_000, terms: "12 SVG icons, MIT.",
  });
  await peers.seller.ops.escrowJoin({ linkId: GROUP, id: joined.escrow.id, role: "seller" });
  await peers.arbitrator.ops.escrowJoin({ linkId: GROUP, id: joined.escrow.id, role: "arbitrator" });
  await peers.buyer.ops.escrowPropose({
    linkId: GROUP, title: "Logo", network: "mutinynet", amountSats: 40_000, terms: "One logo, three rounds.",
  });
  await peers.arbitrator.ops.escrowMarketPost({
    linkId: GROUP, id: "pls-arb-1", listingType: "arbitrator", title: "Tapscript referee", summary: "1% fee", description: "2-of-3 referee", priceSats: 1_500,
  });
  await peers.seller.ops.escrowMarketPost({ linkId: GROUP, id: "pls-offer-1", listingType: "offer", title: "SVG design", priceSats: 25_000 });
  await peers.arbitrator.ops.escrowMarketPost({ linkId: GROUP, id: "pls-arb-2", listingType: "arbitrator", title: "Second referee", priceSats: 900 });
  await peers.arbitrator.ops.escrowMarketClose({ linkId: GROUP, id: "pls-arb-2" });
  for (const role of roles) peers[role].ops.stop();
  // The watcher holds no escrow seed of its own: forget the ones the three traders made in the shared test database.
  await transact([STORES.settings], (s) => {
    s[STORES.settings].delete(ESCROW_MASTER_SEED_KEY);
    s[STORES.settings].delete(ESCROW_MARKET_SEED_KEY);
  });
  return [...log.values()];
}

/** The watcher's engine over `storage`: what a fresh engine answers, from history alone. */
function watcher(storage: Partial<StoragePort>, keys: Record<string, string>, chats: Record<string, string>): EscrowOps {
  const links = new Map(Object.entries(chats).map(([id, peer]) => [id, { myPubKeyZ32: keys.watcher, stored: { id, peerPubKeyZ32: peer, label: id } }]));
  const node = {
    options: { lnurlFetch: noFetch }, settings: settingsFor("watcher"), networkOn: true, links, bitcoins: { testnet: { sources: { active: undefined } } },
    groups: { view: (id: string) => (id === GROUP_ID ? groupViewFor(keys, "watcher") : undefined), views: () => [groupViewFor(keys, "watcher")] },
    storage,
    metaChanged: () => {},
    sendMessage: async () => ({ error: "read only", messageId: undefined }),
    sendGroupMessage: async () => ({ error: "read only", messageId: undefined }),
    editMessage: async () => ({ error: "read only", messageId: undefined }),
  };
  const o = new EscrowOps(node as unknown as GhostlyNode);
  ops.push(o);
  return o;
}

/** The IndexedDB store as the engine gets it, with or without its escrow index (`getEscrowBlockMessages`). */
function port(withIndex: boolean): Partial<StoragePort> {
  return {
    getMessages: (linkId) => db.getMessages(linkId),
    getMessage: (linkId, id) => db.getMessage(linkId, id),
    patchMessage: (linkId, id, change) => db.patchMessage(linkId, id, change),
    ...(withIndex && db.getEscrowBlockMessages && {
      getEscrowBlockMessages: (linkId: string) => db.getEscrowBlockMessages!(linkId),
      findByReplyTo: (linkId: string, messageId: string) => db.findByReplyTo(linkId, messageId),
    }),
  };
}

/** `escrow list` and `escrow market list` (all scopes and per scope) through the index and through whole-chat reads. */
async function answers(keys: Record<string, string>, chats: Record<string, string>, withIndex: boolean) {
  const whole = vi.spyOn(db, "getMessages");
  try {
    const w = watcher(port(withIndex), keys, chats);
    // An approval waiting for the owner's press in the owner chat, as `start` loads it.
    const approvals = (w as unknown as { approvals: Map<string, { status: string }> }).approvals;
    approvals.set("ap_1", {
      approvalId: "ap_1", nonce: "n", commitment: "c", escrowId: "esc_x", escrowLinkId: GROUP, ownerLinkId: "c_owner", messageId: "f_c_owner_5",
      action: "release", network: "mutinynet", amountSats: 1, feeSats: 1, outputs: [], status: "pending", consumed: false, createdAt: 0, expiresAt: Date.now() + 60_000,
    } as { status: string });
    const listAll = await w.escrowList();
    const approval = approvals.get("ap_1")!.status;
    const listGroup = await w.escrowList({ linkId: GROUP });
    const marketAll = await w.escrowMarketList();
    const marketGroup = await w.escrowMarketList({ linkId: GROUP });
    const marketChats = await Promise.all(Object.keys(chats).map((id) => w.escrowMarketList({ linkId: id })));
    w.stop();
    const shown = (views: { updatedAt?: number }[]) => views.map(({ updatedAt: _u, ...rest }) => rest);
    return { listAll: shown(listAll), approval, listGroup: shown(listGroup), marketAll, marketGroup, marketChats, wholeReads: whole.mock.calls.map(([linkId]) => linkId) };
  } finally {
    whole.mockRestore();
  }
}

function filler(linkId: string, n: number, i: number, keys: Record<string, string>): StoredMessage {
  const group = linkId.startsWith("group:");
  const sender = i % 3 === 0 ? "me" : "peer";
  return {
    id: `f_${linkId}_${i}`, linkId, sender, timestamp: 1_700_000_000_000 + n * 1_000 + i,
    text: i % 17 === 0 ? `talking about pls-escrow and pls-market, no block ${i}` : `message ${i} in ${linkId}`,
    ...(group && sender === "peer" ? { member: keys.seller } : {}),
    ...(i % 11 === 0 ? { replyTo: { id: `w${i - 1}`, messageId: `f_${linkId}_${i - 1}`, snippet: "earlier", from: "me" } } : {}),
  } as StoredMessage;
}

const listing = (id: string, peer: string, title = id) => formatPlsMarketBlock(signPlsMarketListing(randomBytes(32), {
  kind: PLS_MARKET_KIND, id, listingType: "offer", title, summary: "", description: "", priceSats: 7_000, status: "active",
  ghostlyPeer: peer, createdAt: Math.floor(Date.now() / 1000),
}));

/** Every row the index lists, by scope, against what a whole read of each scope filters. */
async function indexMatchesScan(scopes: readonly string[]): Promise<void> {
  for (const scope of scopes) {
    const scanned = (await db.getMessages(scope)).filter((m) => carriesEscrowBlock(m));
    expect(await db.getEscrowBlockMessages!(scope), scope).toEqual(scanned);
  }
}

const stampOf = async () => wrap((await openDb()).transaction(STORES.escrowBlocks, "readonly").objectStore(STORES.escrowBlocks).get(ESCROW_BLOCK_STAMP)) as Promise<{ version: number; built: boolean } | undefined>;
const listed = async () => (await wrap((await openDb()).transaction(STORES.escrowBlocks, "readonly").objectStore(STORES.escrowBlocks).getAllKeys())).filter((key) => Array.isArray(key));

describe("escrow index of the IndexedDB message store (escrow list without a chat)", () => {
  it("lists escrows and market listings of every chat and group without reading any of them whole", async () => {
    const keys = { buyer: createIdentity().pubKeyZ32, seller: createIdentity().pubKeyZ32, arbitrator: createIdentity().pubKeyZ32, watcher: createIdentity().pubKeyZ32 };
    const chats = Object.fromEntries(Array.from({ length: 19 }, (_, n) => [`c_${n}`, createIdentity().pubKeyZ32]));
    await transact([STORES.messages], (s) => {
      for (const [n, scope] of [GROUP, ...Object.keys(chats)].entries()) for (let i = 0; i < 50; i++) s[STORES.messages].put(filler(scope, n, i, keys));
    });
    const read = vi.spyOn(db, "getMessages");
    const w = watcher(db, keys, chats);
    expect(await w.escrowList()).toEqual([]);
    expect(await w.escrowMarketList()).toEqual([]);
    await expect(w.escrowStatus({ id: "esc_notheld0000" })).rejects.toThrow(/not found/);
    expect(read.mock.calls.map(([linkId]) => linkId)).toEqual([]);
  });

  it("answers escrow list and market list exactly as whole-chat reads do, over every write path, edits, deletes and rebuilds, without reading any chat whole", { timeout: 120_000 }, async () => {
    const keys = { buyer: createIdentity().pubKeyZ32, seller: createIdentity().pubKeyZ32, arbitrator: createIdentity().pubKeyZ32, watcher: createIdentity().pubKeyZ32 };
    const traded = await tradedGroupRows(keys);
    expect(traded.filter((m) => carriesEscrowBlock(m)).length).toBeGreaterThanOrEqual(8);

    // Chats with the seller and the arbitrator, a forgotten chat and an owner chat, beside the group; filler in each.
    const chats = { c_seller: keys.seller, c_arb: keys.arbitrator, c_gone: keys.buyer, c_owner: createIdentity().pubKeyZ32 };
    const scopes = [GROUP, ...Object.keys(chats)];
    for (const [n, scope] of scopes.entries()) for (let i = 0; i < 120; i++) await db.addMessage(filler(scope, n, i, keys));

    // The traders' group rows reach the watcher's store by every path that writes without the escrow engine: the
    // engine's own (addMessage); device sync and the companion (`noteSyncedMessage`: putMessage); an edit that brings the
    // block to a row stored before it (patchMessage, as `chat.edit`); a group payment note re-placed
    // (`paymentsHost.putMessage`: getMessage, then putMessage keeping the stored timestamp).
    for (const [i, m] of traded.entries()) {
      if (i % 4 === 0) await db.addMessage(m);
      else if (i % 4 === 1) await db.putMessage(m);
      else if (i % 4 === 2) {
        await db.addMessage({ ...m, text: "…", card: undefined });
        await db.patchMessage(m.linkId, m.id, () => ({ text: m.text, ...(m.card && { card: m.card }) }));
      } else {
        const kept = await db.getMessage(m.linkId, m.id);
        await db.putMessage(kept ? { ...m, timestamp: kept.timestamp } : { ...m, timestamp: m.timestamp - 1 });
      }
    }
    for (const m of traded.filter((r) => r.card)) {
      const kept = await db.getMessage(m.linkId, m.id);
      await db.putMessage(kept ? { ...m, timestamp: kept.timestamp } : m);
    }

    // A listing the seller posted in our 1:1 chat, one in a chat later forgotten, and an owner's Approve press.
    await db.putMessage({ id: "l_1to1", linkId: "c_seller", sender: "peer", timestamp: 1_700_000_500_000, text: `🛒 Listing\n${listing("pls-1to1", keys.seller)}`, delivery: "sent" } as StoredMessage);
    await db.addMessage({ id: "l_gone", linkId: "c_gone", sender: "peer", timestamp: 1_700_000_500_001, text: listing("pls-gone", keys.buyer) } as StoredMessage);
    await db.addMessage({
      id: "press", linkId: "c_owner", sender: "peer", timestamp: 1_700_000_500_002, text: "Approve",
      replyTo: { id: "w", messageId: "f_c_owner_5", snippet: "?", from: "me" }, press: { messageId: "f_c_owner_5", button: "approve", label: "Approve" },
    } as StoredMessage);

    const compare = async (label: string) => {
      const indexed = await answers(keys, chats, true);
      const scanned = await answers(keys, chats, false);
      expect(indexed.wholeReads, label).toEqual([]);
      expect(scanned.wholeReads.length, label).toBeGreaterThan(0);
      const { wholeReads: _a, ...fromIndex } = indexed;
      const { wholeReads: _b, ...fromScan } = scanned;
      expect(fromIndex, label).toEqual(fromScan);
      await indexMatchesScan(scopes);
      return fromIndex;
    };

    const first = await compare("after every write path");
    expect(first.listAll.length).toBe(2);
    expect(first.approval).toBe("approved");
    expect(first.marketAll.map((l) => l.id).sort()).toEqual(["pls-1to1", "pls-arb-1", "pls-gone", "pls-offer-1"]);

    // New rows on the index the reads above built, by the engine (addMessage) and by device sync (putMessage): the
    // everyday case, a listing or an escrow that arrives after the list was first read.
    await db.addMessage({ id: "l_new_add", linkId: "c_arb", sender: "peer", timestamp: 1_700_000_600_000, text: listing("pls-new-add", keys.arbitrator) } as StoredMessage);
    await db.putMessage({ id: "l_new_put", linkId: "c_seller", sender: "peer", timestamp: 1_700_000_600_001, text: listing("pls-new-put", keys.seller) } as StoredMessage);
    const afterNew = await compare("after new rows on a built index");
    expect(afterNew.marketAll.map((l) => l.id)).toEqual(expect.arrayContaining(["pls-new-add", "pls-new-put"]));
    await db.deleteMessage("c_arb", "l_new_add");
    await db.deleteMessage("c_seller", "l_new_put");

    // Edits: a filler row gains a market block (patchMessage), the seller's group listing loses its block (patchMessages,
    // as a bulk edit), a delivery update rewrites a carrying row, and a reaction from the companion patches another.
    const edited = filler("c_arb", 2, 7, keys);
    await db.patchMessage("c_arb", edited.id, () => ({ sender: "peer", text: listing("pls-added", keys.arbitrator) }));
    const offerRow = traded.find((m) => typeof m.text === "string" && m.text.includes("pls-offer-1"))!;
    expect(await db.patchMessages(GROUP, [offerRow.id, "missing"], () => ({ text: "never mind" }))).toHaveLength(1);
    await db.updateDelivery("c_seller", "l_1to1", "delivered");
    await db.patchMessage("c_gone", "l_gone", (stored) => ({ reactions: { ...(stored.reactions ?? {}), me: { e: "👍", n: 1, at: 1 } } }));
    const afterEdits = await compare("after edits");
    expect(afterEdits.marketAll.map((l) => l.id).sort()).toEqual(["pls-1to1", "pls-added", "pls-arb-1", "pls-gone"]);

    // Deletes: one listing row (device sync's `noteSyncedDelete`), then a whole chat forgotten.
    await db.deleteMessage("c_seller", "l_1to1");
    await db.deleteLink("c_gone");
    const afterDeletes = await compare("after deletes");
    expect(afterDeletes.marketAll.map((l) => l.id).sort()).toEqual(["pls-added", "pls-arb-1"]);

    // Rebuilds: the stamp of an older index version over a wrong index, then no stamp at all (a database from before the
    // index), each built again from the messages alone, in steps of a few rows.
    const indexedRows = (await listed()).length;
    expect(indexedRows).toBeGreaterThan(0);
    ESCROW_INDEX_BUILD.step = 7;
    for (const [label, damage] of [
      ["an older index version", (s: IDBObjectStore) => { s.put({ version: ESCROW_BLOCK_INDEX_VERSION - 1, built: true, run: "old" }, ESCROW_BLOCK_STAMP); s.put(1, ["c_seller", "f_c_seller_3"]); s.delete(IDBKeyRange.bound([GROUP], [GROUP, []])); }],
      ["no stamp", (s: IDBObjectStore) => { s.delete(ESCROW_BLOCK_STAMP); s.delete(IDBKeyRange.bound([""], [[]])); }],
    ] as const) {
      await transact([STORES.escrowBlocks], (s) => damage(s[STORES.escrowBlocks]));
      expect(await compare(`rebuilt after: ${label}`)).toEqual(afterDeletes);
      expect(await stampOf(), label).toMatchObject({ version: ESCROW_BLOCK_INDEX_VERSION, built: true });
      expect((await listed()).length, label).toBe(indexedRows);
    }
  });

  it("builds in steps while messages are written, and stays in step with them", async () => {
    const keys = { seller: createIdentity().pubKeyZ32 };
    const scopes = ["c_a", "c_b", "group:g"];
    await transact([STORES.messages], (s) => {
      for (const [n, scope] of scopes.entries()) for (let i = 0; i < 200; i++) {
        s[STORES.messages].put({ ...filler(scope, n, i, keys), ...(i % 25 === 0 && { text: listing(`pls-l${n}-${i}`, keys.seller) }) });
      }
    });
    ESCROW_INDEX_BUILD.step = 16;
    // Writes in flight while the index is built: a listing added, one taken out by an edit, one deleted, a chat deleted.
    const build = db.getEscrowBlockMessages!("c_a");
    const writes = Promise.all([
      db.addMessage({ id: "zz_new", linkId: "c_a", sender: "peer", timestamp: 1, text: listing("pls-late", keys.seller) } as StoredMessage),
      db.addMessage({ id: "aa_new", linkId: "c_b", sender: "peer", timestamp: 2, text: listing("pls-early", keys.seller) } as StoredMessage),
      db.patchMessage("c_a", "f_c_a_25", () => ({ text: "no longer" })),
      db.patchMessage("group:g", "f_group:g_199", () => ({ text: listing("pls-edited-in", keys.seller) })),
      db.deleteMessage("c_b", "f_c_b_50"),
      db.deleteLink("c_b"),
    ]);
    await Promise.all([build, writes]);
    await indexMatchesScan([...scopes, "c_none"]);
    expect(await stampOf()).toMatchObject({ version: ESCROW_BLOCK_INDEX_VERSION, built: true });
  });

  it("is built again after Clear all data, and reads whole only a store whose index a clear took away mid-build", async () => {
    await db.addMessage({ id: "a", linkId: "c1", sender: "peer", timestamp: 2, text: "```pls-market\n{}\n```" } as StoredMessage);
    await db.addMessage({ id: "b", linkId: "c1", sender: "me", timestamp: 1, text: "", card: { kind: "escrow", id: "esc_x" } } as unknown as StoredMessage);
    expect((await db.getEscrowBlockMessages!("c1")).map((m) => m.id)).toEqual(["b", "a"]);
    await clearProfileStores();
    expect(await stampOf()).toBeUndefined();
    await db.putMessage({ id: "c", linkId: "c1", sender: "peer", timestamp: 3, text: "```pls-escrow\n{}\n```" } as StoredMessage);
    expect((await db.getEscrowBlockMessages!("c1")).map((m) => m.id)).toEqual(["c"]);

    // A clear between the build's steps (as its first step reads the messages): the build stops unstamped, and this read
    // falls back to the chat's history.
    await transact([STORES.messages], (s) => { for (let i = 0; i < 40; i++) s[STORES.messages].put({ id: `m${i}`, linkId: "c2", sender: "peer", timestamp: i, text: i === 30 ? "```pls-market\n{}\n```" : "x" }); });
    await transact([STORES.escrowBlocks], (s) => s[STORES.escrowBlocks].delete(ESCROW_BLOCK_STAMP));
    ESCROW_INDEX_BUILD.step = 4;
    const getAll = IDBObjectStore.prototype.getAll;
    let cleared = false;
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["getAll"]>) {
      if (!cleared && this.name === STORES.messages) { cleared = true; void transact([STORES.escrowBlocks], (s) => s[STORES.escrowBlocks].clear()); }
      return getAll.apply(this, args);
    });
    const read = vi.spyOn(db, "getMessages");
    expect((await db.getEscrowBlockMessages!("c2")).map((m) => m.id)).toEqual(["m30"]);
    expect(cleared).toBe(true);
    expect(read.mock.calls.map(([linkId]) => linkId)).toEqual(["c2"]);
    read.mockClear();
    expect((await db.getEscrowBlockMessages!("c2")).map((m) => m.id)).toEqual(["m30"]);
    expect(read).not.toHaveBeenCalled();
  });

  it("builds again an index whose build never finished (the tab closed between its steps)", async () => {
    await transact([STORES.messages], (s) => {
      for (const [id, timestamp] of [["a", 1], ["b", 2]] as const) s[STORES.messages].put({ id, linkId: "c1", sender: "peer", timestamp, text: "```pls-market\n{}\n```" });
    });
    await transact([STORES.escrowBlocks], (s) => {
      s[STORES.escrowBlocks].put({ version: ESCROW_BLOCK_INDEX_VERSION, built: false, run: "closed" }, ESCROW_BLOCK_STAMP);
      s[STORES.escrowBlocks].put(1, ["c1", "a"]);
    });
    expect((await db.getEscrowBlockMessages!("c1")).map((m) => m.id)).toEqual(["a", "b"]);
    expect(await stampOf()).toMatchObject({ version: ESCROW_BLOCK_INDEX_VERSION, built: true });
  });

  it("takes a deleted group's rows out", async () => {
    await db.addMessage({ id: "a", linkId: "group:g", sender: "peer", timestamp: 1, text: "```pls-market\n{}\n```", member: "k" } as StoredMessage);
    await db.addMessage({ id: "a", linkId: "group:g2", sender: "peer", timestamp: 1, text: "```pls-market\n{}\n```", member: "k" } as StoredMessage);
    expect(await db.getEscrowBlockMessages!("group:g")).toHaveLength(1);
    await db.deleteGroup("g");
    expect(await db.getEscrowBlockMessages!("group:g")).toEqual([]);
    expect(await db.getEscrowBlockMessages!("group:g2")).toHaveLength(1);
    expect(await listed()).toEqual([["group:g2", "a"]]);
  });
});

describe("a profile the escrow index did not come with", () => {
  /** A fresh copy of the storage modules over the database `name`, as the next start of the app opens it. */
  async function opened(name: string) {
    vi.resetModules();
    const idb = await import("../src/shared/idb");
    idb.setDatabaseName(name);
    const fresh = await import("../src/engine/db");
    return { idb, db: fresh.db };
  }

  it("has the rows an older build wrote indexed when its database is upgraded", async () => {
    const name = `ghostly-before-escrow-index-${crypto.randomUUID()}`;
    const rows: StoredMessage[] = [
      { id: "a", linkId: "c1", sender: "peer", timestamp: 2, text: "```pls-market\n{}\n```" },
      { id: "b", linkId: "c1", sender: "peer", timestamp: 1, text: "plain" },
      { id: "c", linkId: "group:g", sender: "me", timestamp: 3, text: "", card: { kind: "escrow", id: "esc_x" } },
    ] as unknown as StoredMessage[];
    // The messages store as version 18 left it, its rows written by a build that knows nothing of the index.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 18);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORES.messages, { keyPath: ["linkId", "id"] });
        store.createIndex("byLink", "linkId");
        store.createIndex("byLinkTime", ["linkId", "timestamp"]);
        for (const row of rows) store.put(row);
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
    const { idb, db: upgraded } = await opened(name);
    try {
      const read = vi.spyOn(upgraded, "getMessages");
      expect((await upgraded.getEscrowBlockMessages!("c1")).map((m) => m.id)).toEqual(["a"]);
      expect((await upgraded.getEscrowBlockMessages!("group:g")).map((m) => m.id)).toEqual(["c"]);
      expect(read).not.toHaveBeenCalled();
      expect((await idb.openDb()).version).toBe(DB_VERSION);
    } finally {
      (await idb.openDb()).close();
      setDatabaseName("ghostly");
    }
  });

  it("leaves the index out of a backup and builds it again for the restored profile, whatever a bundle carries", async () => {
    await db.addMessage({ id: "a", linkId: "c1", sender: "peer", timestamp: 2, text: "```pls-market\n{}\n```" } as StoredMessage);
    await db.addMessage({ id: "b", linkId: "c1", sender: "peer", timestamp: 1, text: "plain" } as StoredMessage);
    expect(await db.getEscrowBlockMessages!("c1")).toHaveLength(1);
    const snapshot = (await snapshotDatabase("ghostly"))!;
    const index = snapshot.stores.find((s) => s.name === STORES.escrowBlocks)!;
    expect(index).toMatchObject({ keys: [], values: [] });
    // A bundle whose messages came from elsewhere (Desktop's message store) and that carries a stale built index.
    const messages = snapshot.stores.find((s) => s.name === STORES.messages)!;
    const extra = { id: "z", linkId: "c1", sender: "peer", timestamp: 3, text: "```pls-escrow\n{}\n```" };
    messages.keys.push(["c1", "z"]);
    messages.values.push(extra);
    index.keys.push(ESCROW_BLOCK_STAMP, ["c1", "b"]);
    index.values.push({ version: ESCROW_BLOCK_INDEX_VERSION, built: true, run: "bundled" }, 1);
    const name = `ghostly-restored-${crypto.randomUUID()}`;
    await restoreDatabase(name, snapshot);
    const { idb, db: restored } = await opened(name);
    try {
      expect((await restored.getEscrowBlockMessages!("c1")).map((m) => m.id)).toEqual(["a", "z"]);
    } finally {
      (await idb.openDb()).close();
      setDatabaseName("ghostly");
    }

    // The streaming restore backups and handoffs use (`createDatabase`, then `putRows` per store) takes no index rows either.
    const streamed = `ghostly-streamed-${crypto.randomUUID()}`;
    const target = await createDatabase(streamed, snapshot.version, snapshot.stores.map(({ keys: _k, values: _v, ...shape }) => shape));
    try {
      for (const store of snapshot.stores) await putRows(target, store.name, store.keys, store.values);
      await putRows(target, STORES.escrowBlocks, [ESCROW_BLOCK_STAMP, [GROUP, "stale"]], [{ version: ESCROW_BLOCK_INDEX_VERSION, built: true, run: "x" }, 1]);
      expect(await wrap(target.transaction(STORES.escrowBlocks).objectStore(STORES.escrowBlocks).count())).toBe(0);
    } finally {
      target.close();
    }
    const again = await opened(streamed);
    try {
      expect((await again.db.getEscrowBlockMessages!("c1")).map((m) => m.id)).toEqual(["a", "z"]);
    } finally {
      (await again.idb.openDb()).close();
      setDatabaseName("ghostly");
    }
  });
});
