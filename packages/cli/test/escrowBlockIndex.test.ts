// covers: payments.escrow.cli, payments.escrow.engine, headless.storage
import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLS_MARKET_KIND,
  checkStatusCard,
  createIdentity,
  formatPlsMarketBlock,
  randomBytes,
  signPlsMarketListing,
} from "@ghostly/core";
import { ESCROW_MARKET_SEED_KEY, ESCROW_MASTER_SEED_KEY, EscrowOps } from "@ghostly/browser/engine/escrowOps";
import type { GhostlyNode } from "@ghostly/browser/engine/node";
import type { StoragePort } from "@ghostly/browser/engine/storagePort";
import { STORES, transact } from "@ghostly/browser/shared/idb";
import { carriesEscrowBlock } from "@ghostly/browser/shared/plsEscrowFilter";
import type { GroupView, Settings, StoredMessage } from "@ghostly/browser/shared/types";
import { openSqliteMessageStore, type SqliteMessageStore, type SqliteStoragePort } from "../src/runtime/messageStoreSqlite";

const dirs: string[] = [];
const stores: SqliteMessageStore[] = [];
const ops: EscrowOps[] = [];

afterEach(() => {
  for (const o of ops.splice(0)) o.stop();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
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
 * row as the watcher (a fourth member who takes no part) would get it, latest version per id, in `log`.
 */
async function tradedGroupRows(keys: Record<"buyer" | "seller" | "arbitrator" | "watcher", string>): Promise<StoredMessage[]> {
  const roles = ["buyer", "seller", "arbitrator"] as const;
  const peers = {} as Record<(typeof roles)[number], { ops: EscrowOps; messages: Map<string, StoredMessage[]> }>;
  const log = new Map<string, StoredMessage>();
  let seq = 0;
  for (const role of roles) {
    const messages = new Map<string, StoredMessage[]>();
    const settings = settingsFor(role);
    const node = {
      options: { lnurlFetch: noFetch }, settings, networkOn: true, links: new Map(), bitcoins: { testnet: { sources: { active: undefined } } },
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

/** The watcher's engine over `storage`: what a fresh CLI daemon would answer, from history alone. */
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

/** `port` with its whole-chat reads counted, with or without the escrow index (`getEscrowBlockMessages`). */
function counted(port: SqliteStoragePort, withIndex: boolean): { storage: Partial<StoragePort>; wholeReads: string[] } {
  const wholeReads: string[] = [];
  const storage: Partial<StoragePort> = {
    getMessages: async (linkId) => { wholeReads.push(linkId); return port.getMessages(linkId); },
    getMessage: (linkId, id) => port.getMessage(linkId, id),
    patchMessage: (linkId, id, change) => port.patchMessage(linkId, id, change),
    ...(withIndex && {
      getEscrowBlockMessages: (linkId: string) => port.getEscrowBlockMessages(linkId),
      findByReplyTo: (linkId: string, messageId: string) => port.findByReplyTo(linkId, messageId),
    }),
  };
  return { storage, wholeReads };
}

/** `escrow list` and `escrow market list` (all scopes and per scope) through the index and through whole-chat reads. */
async function answers(port: SqliteStoragePort, keys: Record<string, string>, chats: Record<string, string>, withIndex: boolean) {
  const c = counted(port, withIndex);
  const w = watcher(c.storage, keys, chats);
  // An approval waiting for the owner's press in the owner chat (`escrowOwnerChat`), as `start` loads it.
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
  return { listAll: shown(listAll), approval, listGroup: shown(listGroup), marketAll, marketGroup, marketChats, wholeReads: c.wholeReads };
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

describe("escrow index of the CLI SQLite message store (escrow list without --chat)", () => {
  it("lists escrows and market listings of every chat and group without reading any of them whole", async () => {
    const keys = { buyer: createIdentity().pubKeyZ32, seller: createIdentity().pubKeyZ32, arbitrator: createIdentity().pubKeyZ32, watcher: createIdentity().pubKeyZ32 };
    const store = await openSqliteMessageStore(":memory:");
    stores.push(store);
    const port = store.asStoragePort();
    const chats = Object.fromEntries(Array.from({ length: 19 }, (_, n) => [`c_${n}`, createIdentity().pubKeyZ32]));
    for (const [n, scope] of [GROUP, ...Object.keys(chats)].entries()) store.putMessages(Array.from({ length: 50 }, (_, i) => filler(scope, n, i, keys)));
    const read = vi.spyOn(port, "getMessages");
    const w = watcher(port, keys, chats);
    expect(await w.escrowList()).toEqual([]);
    expect(await w.escrowMarketList()).toEqual([]);
    await expect(w.escrowStatus({ id: "esc_notheld0000" })).rejects.toThrow(/not found/);
    expect(read.mock.calls.map(([linkId]) => linkId)).toEqual([]);
  });

  it("answers escrow list and market list exactly as whole-chat reads do, over every write path, edits, deletes and rebuilds, without reading any chat whole", { timeout: 120_000 }, async () => {
    const keys = { buyer: createIdentity().pubKeyZ32, seller: createIdentity().pubKeyZ32, arbitrator: createIdentity().pubKeyZ32, watcher: createIdentity().pubKeyZ32 };
    const traded = await tradedGroupRows(keys);
    expect(traded.filter((m) => carriesEscrowBlock(m)).length).toBeGreaterThanOrEqual(8);

    const dir = mkdtempSync(join(tmpdir(), "ghostly-escrow-index-"));
    dirs.push(dir);
    const path = join(dir, "messages.sqlite");
    let store = await openSqliteMessageStore(path);
    stores.push(store);
    let port = store.asStoragePort();

    // Chats with the seller and the arbitrator, a forgotten chat and an owner chat, beside the group; filler in each.
    const chats = { c_seller: keys.seller, c_arb: keys.arbitrator, c_gone: keys.buyer, c_owner: createIdentity().pubKeyZ32 };
    const scopes = [GROUP, ...Object.keys(chats)];
    for (const [n, scope] of scopes.entries()) store.putMessages(Array.from({ length: 120 }, (_, i) => filler(scope, n, i, keys)));

    // The traders' group rows reach the watcher's store by every path that writes without the escrow engine:
    // the engine's own (addMessage), device sync (`noteSyncedMessage`: putMessage), the companion/bulk store
    // (putMessages), a group payment note re-placed (`paymentsHost.putMessage`: getMessage, then putMessage keeping
    // the stored timestamp), and an older build that knows nothing of the index (a raw row INSERT).
    const bulk: StoredMessage[] = [];
    for (const [i, m] of traded.entries()) {
      if (i % 4 === 0) await port.addMessage(m);
      else if (i % 4 === 1) await port.putMessage(m);
      else if (i % 4 === 2) bulk.push(m);
      else store.db.prepare("INSERT INTO messages (link_id, scope_id, id, sort_ts, sender, payload) VALUES (?, ?, ?, ?, ?, ?)")
        .run(m.linkId, m.linkId, m.id, m.timestamp, m.sender, serialize(m));
    }
    await port.putMessages(bulk);
    for (const m of traded.filter((r) => r.card)) {
      const kept = await port.getMessage(m.linkId, m.id);
      await port.putMessage(kept ? { ...m, timestamp: kept.timestamp } : m);
    }

    // A listing the seller posted in our 1:1 chat, one in a chat later forgotten, and an owner's Approve press.
    const sellerListing = signPlsMarketListing(randomBytes(32), {
      kind: PLS_MARKET_KIND, id: "pls-1to1", listingType: "offer", title: "Private offer", summary: "", description: "", priceSats: 7_000,
      status: "active", ghostlyPeer: keys.seller, createdAt: Math.floor(Date.now() / 1000),
    });
    await port.putMessage({ id: "l_1to1", linkId: "c_seller", sender: "peer", timestamp: 1_700_000_500_000, text: `🛒 Listing\n${formatPlsMarketBlock(sellerListing)}` } as StoredMessage);
    const goneListing = signPlsMarketListing(randomBytes(32), {
      kind: PLS_MARKET_KIND, id: "pls-gone", listingType: "offer", title: "Gone", summary: "", description: "", status: "active",
      ghostlyPeer: keys.buyer, createdAt: Math.floor(Date.now() / 1000),
    });
    await port.addMessage({ id: "l_gone", linkId: "c_gone", sender: "peer", timestamp: 1_700_000_500_001, text: formatPlsMarketBlock(goneListing) } as StoredMessage);
    await port.addMessage({
      id: "press", linkId: "c_owner", sender: "peer", timestamp: 1_700_000_500_002, text: "Approve",
      replyTo: { id: "w", messageId: "f_c_owner_5", snippet: "?", from: "me" }, press: { messageId: "f_c_owner_5", button: "approve", label: "Approve" },
    } as StoredMessage);

    const compare = async (label: string) => {
      const indexed = await answers(port, keys, chats, true);
      const scanned = await answers(port, keys, chats, false);
      expect(indexed.wholeReads, label).toEqual([]);
      expect(scanned.wholeReads.length, label).toBeGreaterThan(0);
      const { wholeReads: _a, ...fromIndex } = indexed;
      const { wholeReads: _b, ...fromScan } = scanned;
      expect(fromIndex, label).toEqual(fromScan);
      return fromIndex;
    };

    const first = await compare("after every write path");
    expect(first.listAll.length).toBe(2);
    expect(first.approval).toBe("approved");
    expect(first.marketAll.map((l) => l.id).sort()).toEqual(["pls-1to1", "pls-arb-1", "pls-gone", "pls-offer-1"]);

    // Edits: a filler row gains a market block (an older build's raw UPDATE), the seller's group listing loses its block
    // (patchMessage), and a delivery update rewrites a carrying row unchanged.
    const arb3 = signPlsMarketListing(randomBytes(32), {
      kind: PLS_MARKET_KIND, id: "pls-added", listingType: "arbitrator", title: "Added by edit", summary: "", description: "", status: "active",
      ghostlyPeer: keys.arbitrator, createdAt: Math.floor(Date.now() / 1000),
    });
    const edited = { ...filler("c_arb", 2, 7, keys), sender: "peer", text: formatPlsMarketBlock(arb3) } as StoredMessage;
    store.db.prepare("UPDATE messages SET payload = ? WHERE link_id = ? AND id = ?").run(serialize(edited), "c_arb", edited.id);
    const offerRow = traded.find((m) => typeof m.text === "string" && m.text.includes("pls-offer-1"))!;
    await port.patchMessage(GROUP, offerRow.id, () => ({ text: "never mind" }));
    await port.updateDelivery("c_seller", "l_1to1", "delivered");
    const afterEdits = await compare("after edits");
    expect(afterEdits.marketAll.map((l) => l.id).sort()).toEqual(["pls-1to1", "pls-added", "pls-arb-1", "pls-gone"]);

    // Deletes: one listing row, then a whole chat forgotten.
    await port.deleteMessage("c_seller", "l_1to1");
    await port.deleteMessagesForLink("c_gone");
    const afterDeletes = await compare("after deletes");
    expect(afterDeletes.marketAll.map((l) => l.id).sort()).toEqual(["pls-added", "pls-arb-1"]);

    // Rebuilds: the stamp of an older index version, then the index table and a trigger gone (a downgrade or a tool).
    const rows = () => store.db.prepare("SELECT count(*) AS n FROM escrow_block_rows").get() as { n: bigint };
    const indexedRows = rows().n;
    expect(Number(indexedRows)).toBeGreaterThan(0);
    for (const damage of [
      "UPDATE meta SET value = 0 WHERE name = 'escrow_block_index'",
      "DROP TABLE escrow_block_rows; DROP TRIGGER escrow_block_inserted",
      "DELETE FROM meta WHERE name = 'escrow_block_index'",
    ]) {
      store.db.exec(damage);
      store.close();
      stores.splice(stores.indexOf(store), 1);
      store = await openSqliteMessageStore(path);
      stores.push(store);
      port = store.asStoragePort();
      expect(rows().n, damage).toBe(0n);
      expect(await compare(`rebuilt after: ${damage}`)).toEqual(afterDeletes);
      expect(rows().n, damage).toBe(indexedRows);
    }
  });

  it("keeps the escrow index of a sealed store, which opens locked and is read only once unlocked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-escrow-index-sealed-"));
    dirs.push(dir);
    const key = randomBytes(32);
    const path = join(dir, "sealed.sqlite");
    let store = await openSqliteMessageStore(path, { sealed: true, key });
    stores.push(store);
    const listing = (id: string) => `\`\`\`pls-market\n{"id":"${id}"}\n\`\`\``;
    store.putMessages([
      { id: "a", linkId: "c1", sender: "peer", timestamp: 2, text: listing("a") },
      { id: "b", linkId: "c1", sender: "peer", timestamp: 1, text: "plain" },
      { id: "c", linkId: "group:g", sender: "peer", member: "k", timestamp: 3, text: "reply", replyTo: { id: "x", messageId: "b", snippet: "", from: "me" } },
      { id: "d", linkId: "c1", sender: "peer", timestamp: 0, text: "Approve", replyTo: { id: "x", messageId: "b", snippet: "", from: "me" } },
      { id: "e", linkId: "group:g", sender: "me", timestamp: 4, text: "", card: { kind: "escrow", id: "esc_x" } },
    ] as StoredMessage[]);
    expect(store.getEscrowBlockMessages("c1").map((m) => m.id)).toEqual(["a"]);
    expect(store.getEscrowBlockMessages("group:g").map((m) => m.id)).toEqual(["e"]);
    store.db.exec("DELETE FROM meta WHERE name = 'escrow_block_index'");
    store.close();
    stores.splice(0);
    store = await openSqliteMessageStore(path, { sealed: true });
    stores.push(store);
    expect(() => store.getEscrowBlockMessages("c1")).toThrow();
    store.unlock(key);
    expect(store.getEscrowBlockMessages("c1").map((m) => m.id)).toEqual(["a"]);
  });
});
