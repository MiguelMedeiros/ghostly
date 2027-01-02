import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { ChatTextSearch } from "@ghostly/browser/engine/chatSearch";
import type { MessageSearchCursor, StoragePort } from "@ghostly/browser/engine/storagePort";
import { refusedRow } from "@ghostly/browser/shared/refusals";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import {
  createSqliteStoragePort,
  importLegacyCliMessages,
  openSqliteMessageStore,
  searchableMessageTexts,
  type MessageStoragePort,
  type SqliteMessageStore,
} from "../src/runtime/messageStoreSqlite";
import { openPersistentIndexedDb, type PersistentIndexedDb } from "../src/runtime/storage";
// covers: headless.storage

const dirs: string[] = [];
const stores: SqliteMessageStore[] = [];
const legacyStores: PersistentIndexedDb[] = [];
const FFFD = String.fromCharCode(0xfffd), HIGH = String.fromCharCode(0xd800), LOW = String.fromCharCode(0xdc00);

function tempDir(prefix = "ghostly-msg-sqlite-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function openStore(path: string, options?: Parameters<typeof openSqliteMessageStore>[1]): Promise<SqliteMessageStore> {
  const store = await openSqliteMessageStore(path, options);
  stores.push(store);
  return store;
}

afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  await Promise.all(legacyStores.splice(0).map((s) => s.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeMsg(overrides: Partial<StoredMessage> & Pick<StoredMessage, "linkId" | "id">): StoredMessage {
  return {
    text: `Message ${overrides.id}`,
    sender: "peer",
    timestamp: 1_700_000_000_000,
    via: "datalink",
    ...overrides,
  };
}

function hashDirFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isFile()) out[name] = createHash("sha256").update(readFileSync(full)).digest("hex");
  }
  return out;
}

function mkdirSyncWithFile(filePath: string, mode: number): void {
  mkdirSync(join(filePath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, "", { mode });
  chmodSync(filePath, mode);
}

describe("SqliteMessageStore schema, permissions, query plans, and >2^53 lastInsertRowid safety", () => {
  it("enforces 0600 file mode, WAL pragmas, and B-tree / trigram FTS5 query plans", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "nested", "messages.db");
    mkdirSyncWithFile(dbPath, 0o644);
    const store = await openStore(dbPath, { busyTimeoutMs: 7_500 });
    store.putMessage(makeMsg({ linkId: "chat-1", id: "m1", text: "hello world" }));

    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    if (existsSync(`${dbPath}-wal`)) expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
    if (existsSync(`${dbPath}-shm`)) expect(statSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);

    const journalMode = (store.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
    const synchronous = (store.db.prepare("PRAGMA synchronous").get() as { synchronous: number | bigint }).synchronous;
    const foreignKeys = (store.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number | bigint }).foreign_keys;
    const secureDelete = (store.db.prepare("PRAGMA secure_delete").get() as { secure_delete: number | bigint }).secure_delete;
    const busyTimeout = (store.db.prepare("PRAGMA busy_timeout").get() as { timeout: number | bigint }).timeout;

    expect(journalMode.toLowerCase()).toBe("wal");
    expect(Number(synchronous)).toBe(1);
    expect(Number(foreignKeys)).toBe(1);
    expect(Number(secureDelete)).toBe(1);
    expect(Number(busyTimeout)).toBe(7_500);

    const explain = (sql: string, ...args: (string | number)[]) =>
      (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
        .map((r) => r.detail)
        .join("\n");

    const pagePlan = explain(
      "SELECT id, payload FROM messages WHERE link_id = ? AND (sort_ts, id) < (?, ?) ORDER BY sort_ts DESC, id DESC LIMIT ?",
      "chat-1", 1_700_000_000_000, "m9", 50,
    );
    expect(pagePlan).toContain("idx_messages_link_time");
    expect(pagePlan).not.toContain("TEMP B-TREE");

    expect(
      explain("SELECT id, payload FROM messages WHERE link_id = ? AND file_id = ? ORDER BY sort_ts ASC, id ASC LIMIT 1", "chat-1", "f1"),
    ).toContain("idx_messages_link_file");
    expect(
      explain("SELECT id, payload FROM messages WHERE link_id = ? AND payment_id = ? ORDER BY sort_ts ASC, id ASC", "chat-1", "p1"),
    ).toContain("idx_messages_link_payment");
    expect(
      explain("SELECT link_id, id, payload FROM messages WHERE scope_id = ? AND wire_id = ? ORDER BY sort_ts ASC, id ASC", "chat-1", "w1"),
    ).toContain("idx_messages_scope_wire");
    expect(
      explain("SELECT id, payload FROM messages WHERE link_id = ? AND reply_to = ? ORDER BY sort_ts ASC, id ASC", "chat-1", "m0"),
    ).toContain("idx_messages_link_reply");
    expect(
      explain("SELECT m.id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?", '"ello"'),
    ).toContain("VIRTUAL TABLE INDEX");
  });

  it("handles lastInsertRowid values above 2^53 after FTS5 contentless deletes without RangeError (Node 26 / SQLite 3.54)", async () => {
    const dir = tempDir();
    const store = await openStore(join(dir, "bigint-rowid.db"));
    store.putMessages([
      makeMsg({ linkId: "c1", id: "m1", text: "first searchable text" }),
      makeMsg({ linkId: "c1", id: "m2", text: "second searchable text" }),
      makeMsg({ linkId: "c2", id: "m3", text: "survivor chat text" }),
    ]);

    // Reproduce SQLite 3.54's contentless-delete internal rowid > Number.MAX_SAFE_INTEGER on every Node version.
    store.db.exec("CREATE TEMP TABLE _fts_shadow_probe (id INTEGER PRIMARY KEY)");
    store.db.prepare("INSERT INTO _fts_shadow_probe (id) VALUES (?)").run(9_007_474_132_647_936n);

    expect(() => store.deleteMessage("c1", "m1")).not.toThrow();
    store.db.prepare("INSERT INTO _fts_shadow_probe (id) VALUES (?)").run(9_007_474_132_647_937n);
    expect(() => store.deleteMessagesForLink("c1")).not.toThrow();
    expect(() => store.patchMessage("c2", "m3", () => ({ text: "updated survivor text" }))).not.toThrow();
    expect(() => store.putMessage(makeMsg({ linkId: "c2", id: "m4", text: "added after contentless delete" }))).not.toThrow();
    expect(store.searchMessages("survivor", { limit: 10 }).messages.map((m) => m.id)).toEqual(["m3"]);
  });

  it("upgrades schema_version 2 single-column messages_fts to schema_version 3 scoped trigram FTS5", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "upgrade-v2.db");
    const store = await openStore(dbPath);
    store.putMessages([
      makeMsg({ linkId: "c1", id: "m1", timestamp: 10, text: "routine check in c1" }),
      makeMsg({ linkId: "c2", id: "m2", timestamp: 20, text: "unique payload in c2" }),
    ]);
    // Downgrade on-disk FTS layout to v2 (`messages_fts(body)`) and verify reopen rebuilds `(scope_tok, body)`.
    store.db.exec("DROP TABLE messages_fts; CREATE VIRTUAL TABLE messages_fts USING fts5(body, tokenize = 'trigram', content = '', contentless_delete = 1);");
    store.db.prepare("INSERT OR REPLACE INTO meta (name, value) VALUES ('schema_version', 2)").run();
    store.close();

    const upgraded = await openStore(dbPath);
    expect(Number((upgraded.db.prepare("SELECT value FROM meta WHERE name = 'schema_version'").get() as { value: bigint }).value)).toBe(3);
    expect(upgraded.searchMessages("routine", { linkId: "c1", limit: 10 }).messages.map((m) => m.id)).toEqual(["m1"]);
    expect(upgraded.searchChats(["c1", "c2"], "unique")).toEqual(["c2"]);
  });
});

describe("SqliteStoragePort contract, cursor pagination, secondary indexes, and summaries", () => {
  it("implements StoragePort message methods, keepNewest/takeNewest, getMessageSummary, and createSqliteStoragePort", async () => {
    const dir = tempDir();
    const store = await openStore(join(dir, "messages.db"));
    // Compile-time check that SqliteStoragePort satisfies MessageStoragePort from packages/browser/src/engine/storagePort.ts.
    const port: MessageStoragePort = store.asStoragePort();

    expect(await port.addMessage(makeMsg({ linkId: "c1", id: "m1", timestamp: 100, text: "first", wireId: "w-shared" }))).toBe(true);
    expect(await port.addMessage(makeMsg({ linkId: "c1", id: "m1", timestamp: 999, text: "ignored duplicate" }))).toBe(false);
    expect((await port.getMessage("c1", "m1"))?.text).toBe("first");
    const batch = await port.getMessagesById("c1", ["missing_before", "m1", "missing_after"]);
    expect(0 in batch && 2 in batch).toBe(true);
    expect(batch.map((m) => m?.id ?? "none")).toEqual(["none", "m1", "none"]);

    await port.putMessage(makeMsg({ linkId: "c1", id: "m2_a", timestamp: 200, text: "tie A", wireId: "w-shared" }));
    store.putMessages([
      makeMsg({
        linkId: "c1", id: "m2_b", timestamp: 200, text: "tie B file", sender: "me", delivery: "waiting",
        file: { id: "c1-out-f1", name: "spec.pdf", size: 42, mime: "application/pdf" } as StoredMessage["file"],
      }),
      makeMsg({
        linkId: "c1", id: "m2_c", timestamp: 200, text: "tie C reply",
        replyTo: { id: "w-shared", messageId: "m1", snippet: "first", from: "peer" },
      }),
      makeMsg({
        linkId: "c1", id: "m3", timestamp: 300, text: "payment row", sender: "me", delivery: "sending", paymentId: "pay-99",
      }),
      makeMsg({
        linkId: "c1", id: "m4", timestamp: 400, text: "card row", sender: "me", cardRestore: "due",
        card: { kind: "task", id: "t1", title: "Deploy relay", status: "running" } as StoredMessage["card"],
        replyTo: { id: "w-shared", messageId: "m1", snippet: "first", from: "peer" },
      }),
      makeMsg({ linkId: "group:g1", id: "gm0", timestamp: 150, text: "early @me", sender: "peer", mentioned: true }),
      makeMsg({ linkId: "group:g1", id: "gm1", timestamp: 250, text: "edit @me", sender: "peer", mentioned: true, mentionedByEdit: true,
        frame: { t: "group-msg", g: "g1", e: 1, n: 1 } as unknown as StoredMessage["frame"],
        card: { kind: "usage", id: "u1", title: "Quota", status: "done" } as StoredMessage["card"],
      }),
      makeMsg({ linkId: "group:g1", id: "gm2", timestamp: 350, text: "from me", sender: "me" }),
      makeMsg({ linkId: "group:g1", id: "gm3", timestamp: 500, text: "ok", sender: "peer", event: "joined" }),
    ]);

    // keepNewest / takeNewest strips frames and invalidates on writes.
    port.keepNewest(2);
    await port.getMessages("group:g1");
    await port.getMessages("c1");
    await port.putMessage(makeMsg({ linkId: "c1", id: "m5", timestamp: 450, text: "invalidates c1 cache" }));
    const kept = port.takeNewest();
    expect([...kept.keys()]).toEqual(["group:g1"]);
    expect(kept.get("group:g1")?.messages.map((m) => m.id)).toEqual(["gm2", "gm3"]);
    expect(kept.get("group:g1")?.more).toBe(true);
    await port.deleteMessage("c1", "m5");

    // Secondary index lookups.
    expect((await port.findByFileId("c1", "c1-out-f1"))?.id).toBe("m2_b");
    expect(await port.findByFileId("c1", "missing")).toBeUndefined();
    expect((await port.findByPaymentId("c1", "pay-99", { sender: "me" }))?.id).toBe("m3");
    expect(await port.findByPaymentId("c1", "pay-99", { sender: "peer" })).toBeUndefined();
    expect((await port.findByWireId("c1", "w-shared")).map((m) => m.id)).toEqual(["m1", "m2_a"]);
    expect((await port.findByReplyTo("c1", "m1")).map((m) => m.id)).toEqual(["m2_c", "m4"]);
    expect(store.findByReplyRef("c1", "w-shared").map((m) => m.id)).toEqual(["m2_c", "m4"]);
    expect((await port.getCardMessages()).map((m) => m.id)).toEqual(["gm1", "m4"]);
    expect((await port.getFileMessages("c1")).map((m) => m.id)).toEqual(["m2_b"]);
    expect((await port.getFramedMessages("group:g1")).map((m) => m.id)).toEqual(["gm1"]);

    // Cursor pagination (before, after via getMessagePage, and getMessagePageAfter).
    const p1 = await port.getMessagePage("c1", { limit: 2 });
    expect(p1.messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(p1.more).toBe(true);
    const p2 = await port.getMessagePage("c1", { limit: 2, before: { timestamp: p1.messages[0]!.timestamp, id: p1.messages[0]!.id } });
    expect(p2.messages.map((m) => m.id)).toEqual(["m2_b", "m2_c"]);
    expect(p2.more).toBe(true);
    const p3 = await port.getMessagePage("c1", { limit: 2, before: { timestamp: p2.messages[0]!.timestamp, id: p2.messages[0]!.id } });
    expect(p3.messages.map((m) => m.id)).toEqual(["m1", "m2_a"]);
    expect(p3.more).toBe(false);

    // `getMessagePage` forwards `{ after, before }` to `getMessagePageAfter`, matching `StoragePort`.
    const f1 = await port.getMessagePage("c1", { limit: 2, after: { timestamp: 200, id: "m2_a" }, before: { timestamp: 400 } });
    expect(f1.messages.map((m) => m.id)).toEqual(["m2_b", "m2_c"]);
    expect(f1.more).toBe(true);

    // `StoragePort.getMessageSummary` matches `idbStoragePort` (`newestRow`, `lastMessage`, `lastPeerMessage`, `lastMentionMessage`, `skipId`, `scanLimit`).
    const gSummary = await port.getMessageSummary("group:g1");
    expect(gSummary.newestRow?.id).toBe("gm3");
    expect(gSummary.lastMessage?.id).toBe("gm2");
    expect(gSummary.lastPeerMessage?.id).toBe("gm1");
    expect(gSummary.lastMentionMessage?.id).toBe("gm0"); // gm1 was mentionedByEdit, so gm0 holds the "@" mark
    expect(gSummary.truncated).toBe(false);

    const skippedSummary = await port.getMessageSummary("group:g1", { skipId: "gm1" });
    expect(skippedSummary.lastPeerMessage?.id).toBe("gm0");

    const cappedSummary = await port.getMessageSummary("group:g1", { scanLimit: 2 });
    expect(cappedSummary.newestRow?.id).toBe("gm3");
    expect(cappedSummary.lastMessage?.id).toBe("gm2");
    expect(cappedSummary.lastPeerMessage).toBeUndefined();
    expect(cappedSummary.truncated).toBe(true);

    // Delivery receipt transitions: `delivered` is terminal.
    await port.updateDelivery("c1", "m3", "delivered", undefined, { via: "datalink" });
    await port.updateDelivery("c1", "m3", "failed", "late timeout");
    expect((await port.getMessage("c1", "m3"))?.delivery).toBe("delivered");

    // Full `StoragePort` composition via `createSqliteStoragePort` deletes chat and group histories on link/group removal.
    const deletedLinks: string[] = [];
    const deletedGroups: string[] = [];
    const stubDelegate = {
      getLinks: async () => [],
      putLink: async () => {},
      patchLink: async () => {},
      updatePeerProofs: async () => ({ version: 1, proofs: {} }) as never,
      updateIdentities: async () => ({ version: 1, own: [], peer: [] }) as never,
      pinPeer: async () => {},
      verifyPeer: async () => {},
      deleteLink: async (linkId: string) => { deletedLinks.push(linkId); },
      getGroups: async () => [],
      putGroup: async () => {},
      getGroupLive: async () => new Map(),
      putGroupLive: async () => {},
      getGroupLight: async () => new Map(),
      putGroupLight: async () => {},
      getGroupFrames: async () => new Map(),
      putGroupFrames: async () => {},
      getCommunitySeqs: async () => new Map(),
      putCommunitySeq: async () => {},
      getGroupsLeft: async () => [],
      putGroupLeft: async () => {},
      deleteGroupLeft: async () => {},
      deleteGroup: async (groupId: string) => { deletedGroups.push(groupId); },
      getServices: async () => [],
      putService: async () => {},
      deleteService: async () => {},
      getSettings: async () => ({}),
      putSettings: async () => {},
    };
    const fullPort: StoragePort = createSqliteStoragePort(store, stubDelegate);
    await fullPort.deleteLink("c1");
    await fullPort.deleteGroup("g1");
    expect(deletedLinks).toEqual(["c1"]);
    expect(deletedGroups).toEqual(["g1"]);
    expect(await fullPort.getMessages("c1")).toEqual([]);
    expect(await fullPort.getMessages("group:g1")).toEqual([]);
  });

  it("recomputes only the summary timestamps a delete or a lowering write can have dropped, without decoding the whole chat", async () => {
    for (const sealed of [false, true]) {
      const dir = tempDir();
      const store = await openStore(join(dir, "messages.db"), sealed ? { sealed: true, key: randomBytes(32) } : undefined);
      const decodes = <T>(fn: () => T): number => {
        const seal = (store as unknown as { seal: { decodeRow: (l: string, id: string, p: Uint8Array) => StoredMessage } }).seal;
        const orig = seal.decodeRow.bind(seal);
        let decoded = 0;
        seal.decodeRow = (l, id, p) => { decoded++; return orig(l, id, p); };
        try { fn(); } finally { seal.decodeRow = orig; }
        return decoded;
      };
      const ROWS = 500;
      store.putMessages(Array.from({ length: ROWS }, (_, i) =>
        makeMsg({ linkId: "c1", id: `m${String(i).padStart(4, "0")}`, timestamp: 1_000 + i, sender: i % 2 ? "peer" : "me" })));
      expect(store.getChatSummary("c1")).toMatchObject({ lastMessageAt: 1_499, lastSaidAt: 1_499, lastPeerAt: 1_499, lastMentionAt: 0 });

      // A 1:1 chat has no mention: deleting its newest message (from the peer) decodes that row and the next two only.
      expect(decodes(() => store.deleteMessage("c1", "m0499"))).toBeLessThanOrEqual(3);
      expect(store.getChatSummary("c1")).toMatchObject({ messageCount: ROWS - 1, lastMessageAt: 1_498, lastSaidAt: 1_498, lastPeerAt: 1_497, lastMentionAt: 0 });

      // A write that moves the newest message back recomputes from the rows, still without reading the whole chat.
      expect(decodes(() => store.putMessages([makeMsg({ linkId: "c1", id: "m0498", timestamp: 500, sender: "me" })]))).toBeLessThanOrEqual(4);
      expect(store.getChatSummary("c1")).toMatchObject({ lastMessageAt: 1_497, lastSaidAt: 1_497, lastPeerAt: 1_497, lastMentionAt: 0 });

      // Deleting the newest mention still finds the older one.
      store.putMessages([
        makeMsg({ linkId: "c1", id: "x1", timestamp: 1_100, text: "@me early", mentioned: true }),
        makeMsg({ linkId: "c1", id: "x2", timestamp: 1_200, text: "@me late", mentioned: true }),
      ]);
      expect(store.getChatSummary("c1")?.lastMentionAt).toBe(1_200);
      store.deleteMessage("c1", "x2");
      expect(store.getChatSummary("c1")).toMatchObject({ lastMessageAt: 1_497, lastPeerAt: 1_497, lastMentionAt: 1_100 });
      store.deleteMessage("c1", "x1");
      expect(store.getChatSummary("c1")).toMatchObject({ lastMessageAt: 1_497, lastSaidAt: 1_497, lastMentionAt: 0 });
    }
  });
});

describe("SqliteMessageStore trigram FTS5 substring search and ChatTextSearch / StoragePort parity", () => {
  it("matches mid-word substrings (ello, 234), short <3-char queries, CJK, emojis, and excludes system/event/payment rows across unsealed and sealed stores", async () => {
    const dir = tempDir();
    const unsealed = await openStore(join(dir, "unsealed.db"));
    const sealed = await openStore(join(dir, "sealed.db"), { sealed: true, key: randomBytes(32) });

    const reason = "Ecash from 127.0.0.1 is not accepted";
    const wire = { wire: { frame: "paired-message", protocol: "chat/1", plaintextBytes: 1 } } as StoredMessage["details"];
    const rows: StoredMessage[] = [
      makeMsg({ linkId: "chat_a", id: "a1", timestamp: 10, text: "hello world" }),
      makeMsg({ linkId: "chat_b", id: "b1", timestamp: 20, text: "order 12345 shipped" }),
      { ...makeMsg({ linkId: "peer_1", id: "peer_1", timestamp: 30, text: "👋 Alice joined" }), joinLine: true },
      makeMsg({ linkId: "me_1", id: "me_1", timestamp: 40, text: "👋 joined", sender: "me" }),
      makeMsg({ linkId: "peer_2", id: "peer_2", timestamp: 50, text: "👋 Mallory joined" }),
      { ...makeMsg({ linkId: "peer_3_refused", id: "peer_3_refused", timestamp: 60, text: "" }), ...refusedRow({ amount: 21, network: "mainnet", reason }) },
      { ...makeMsg({ linkId: "peer_6_refused", id: "peer_6_refused", timestamp: 70, text: "Could not receive 9 sats: send the phrase" }), details: wire },
      makeMsg({ linkId: "peer_7", id: "peer_7", timestamp: 80, text: "Ação rápida com [docs](https://ghostly.tools/spec)" }),
      { ...makeMsg({ linkId: "peer_9", id: "peer_9", timestamp: 90, text: "" }), file: { id: "f", name: "joined-sats report.pdf", size: 1, mime: "application/pdf" } as StoredMessage["file"] },
      { ...makeMsg({ linkId: "peer_10", id: "peer_10", timestamp: 100, text: "Payment of 21 sats" }), paymentId: "p1" },
      makeMsg({ linkId: "peer_11", id: "peer_11", timestamp: 110, text: "日本語のｶﾞｲﾄﾞを読んで" }),
      makeMsg({ linkId: "group:evt", id: "ge1", timestamp: 120, text: "ok joined event", event: "joined" }),
      makeMsg({ linkId: "group:pay", id: "gp1", timestamp: 130, text: "ok group payment", groupPay: { amount: 10, unit: "sat" } as unknown as StoredMessage["groupPay"] }),
      makeMsg({ linkId: "chat_short", id: "s1", timestamp: 140, text: "ok 👍" }),
    ];

    unsealed.putMessages(rows);
    sealed.putMessages(rows);

    const byChat = new Map<string, StoredMessage[]>();
    for (const r of rows) byChat.set(r.linkId, [...(byChat.get(r.linkId) ?? []), r]);
    // Note: ChatTextSearch is scoped to 1:1 chats (`chatsFound`, non-group rows).
    const chatIds = ["chat_a", "chat_b", "peer_1", "me_1", "peer_2", "peer_3_refused", "peer_6_refused", "peer_7", "peer_9", "peer_10", "peer_11", "chat_short"];
    const oracle = new ChatTextSearch(async (id) => byChat.get(id) ?? [], async () => []);

    const queries = [
      "ello",
      "234",
      "llo wor",
      "ok",
      "👋",
      "👍",
      "joined",
      "127.0.0.1",
      "payment of",
      "could not receive",
      "acao rapida",
      "ghostly.tools",
      "ort.pdf",
      "ＰＤＦ",
      "ガイド",
      'AND OR NOT "acao" (rapida)* : ^',
    ];

    for (const q of queries) {
      const expected = await oracle.found(chatIds, q);
      expect(unsealed.searchChats(chatIds, q), `unsealed searchChats(${q})`).toEqual(expected);
      expect(sealed.searchChats(chatIds, q), `sealed searchChats(${q})`).toEqual(expected);
    }

    // Explicit check of the reviewer's mid-word cases and event/groupPay exclusion.
    expect(unsealed.searchChats(["chat_a", "chat_b"], "ello")).toEqual(["chat_a"]);
    expect(unsealed.searchChats(["chat_a", "chat_b"], "234")).toEqual(["chat_b"]);
    expect(unsealed.searchMessages("ello", { limit: 10 }).messages.map((m) => m.id)).toEqual(["a1"]);
    expect(unsealed.searchMessages("234", { limit: 10 }).messages.map((m) => m.id)).toEqual(["b1"]);
    expect(unsealed.searchMessages("ok", { limit: 10 }).messages.map((m) => m.id)).toEqual(["s1"]);
    expect(sealed.searchMessages("ok", { limit: 10 }).messages.map((m) => m.id)).toEqual(["s1"]);

    // Cursor pagination & `maxScan` across `linkIds` and profile-wide discovery (`StoragePort.searchMessages`).
    unsealed.putMessages([
      makeMsg({ linkId: "walk-1", id: "hit_a", timestamp: 40, text: "First **Café** note" }),
      makeMsg({ linkId: "walk-1", id: "hit_b", timestamp: 40, text: "Second [cAfE](https://example.test)" }),
      makeMsg({ linkId: "walk-1", id: "hit_file", timestamp: 60, text: "", file: { id: "fc", name: "ＣＡＦＥ-menu.pdf", size: 5, mime: "application/pdf" } as StoredMessage["file"] }),
      makeMsg({ linkId: "walk-2", id: "grp_evt", timestamp: 70, text: "cafe", event: "renamed" }),
      makeMsg({ linkId: "walk-2", id: "hit_c2", timestamp: 80, text: "Another cafe in walk 2" }),
    ]);

    const walked: string[] = [];
    let cursor: MessageSearchCursor | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = unsealed.searchMessages("  *cafe*  ", {
        linkIds: ["walk-2", "walk-1", "walk-2"],
        limit: 1,
        maxScan: 2,
        cursor,
      });
      walked.push(...page.messages.map((m) => m.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(walked).toEqual(["hit_c2", "hit_file", "hit_b", "hit_a"]);

    // Updating or deleting a message updates trigram FTS5 immediately.
    unsealed.patchMessage("chat_a", "a1", () => ({ text: "completely replaced words" }));
    expect(unsealed.searchMessages("ello", { linkId: "chat_a", limit: 10 }).messages).toEqual([]);
    expect(unsealed.searchMessages("placed", { linkId: "chat_a", limit: 10 }).messages.map((m) => m.id)).toEqual(["a1"]);
    unsealed.deleteMessage("chat_a", "a1");
    expect(unsealed.searchMessages("placed", { linkId: "chat_a", limit: 10 }).messages).toEqual([]);
  });

  it("finds a longer word typed after a shorter one found on a row with no usable time, as a fresh search does", async () => {
    // The store keeps a row whose timestamp is not a number at 0: the longer word goes on from the store's own cursor
    // after the shorter one's row, not from one made of that row's NaN, which read nothing older.
    const store = await openStore(join(tempDir(), "nan.db"));
    store.putMessages([makeMsg({ linkId: "n", id: "old", timestamp: -5, text: "ab" }), makeMsg({ linkId: "n", id: "nan", timestamp: NaN, text: "a" })]);
    const port = { searchMessages: async (query: string, options: Parameters<SqliteMessageStore["searchMessages"]>[1]) => store.searchMessages(query, options) };
    const typed = new ChatTextSearch(port);
    expect(await typed.found(["n"], "a")).toEqual(["n"]);
    expect(await typed.found(["n"], "ab")).toEqual(["n"]);
    expect(await new ChatTextSearch(port).found(["n"], "ab")).toEqual(["n"]);
  });

  it("finds a word common in a chat only far back in one store call of the chat list's search, not 512 rows a call", async () => {
    // Over 256 rows hold it, all older than the chat's newest 3,000: the walk under `maxScan` goes to the index after
    // 256 misses, as it does without one.
    const store = await openStore(join(tempDir(), "deep.db"));
    store.putMessages(Array.from({ length: 3_300 }, (_, i) =>
      makeMsg({ linkId: "deep", id: `r_${String(i).padStart(4, "0")}`, timestamp: 1_000 + i, text: i < 300 ? `farneedle ${i}` : `nothing here ${i}` })));
    const calls: (number | undefined)[] = [];
    const port = {
      searchMessages: async (query: string, options: Parameters<SqliteMessageStore["searchMessages"]>[1]) => {
        calls.push(options.maxScan);
        return store.searchMessages(query, options);
      },
    };
    expect(await new ChatTextSearch(port).found(["deep"], "farneedle")).toEqual(["deep"]);
    expect(calls).toEqual([512]);
    // The budget still holds: under 256 rows, nothing is found and the cursor goes on from the last row looked at.
    const short = store.searchMessages("farneedle", { linkId: "deep", limit: 1, maxScan: 100 });
    expect(short).toEqual({ messages: [], nextCursor: { linkId: "deep", timestamp: 4_200, id: "r_3200" } });
  });

  it("finds my group message in join words, which the group page shows as mine (its joined line is the event row)", async () => {
    const dir = tempDir();
    const unsealed = await openStore(join(dir, "unsealed.db"));
    const sealed = await openStore(join(dir, "sealed.db"), { sealed: true, key: randomBytes(32) });
    const mine = makeMsg({ linkId: "group:g1", id: "gm1", timestamp: 10, text: "👋 Bob joined", sender: "me" });
    expect(searchableMessageTexts(mine)).toEqual(["👋 bob joined"]);
    for (const store of [unsealed, sealed]) {
      store.putMessages([mine]);
      expect(store.searchMessages("bob", { limit: 10 }).messages.map((m) => m.id)).toEqual(["gm1"]);
    }
  });
});

describe("SqliteMessageStore sealed profile security", () => {
  it("keeps sensitive strings out of .db, .db-wal, and .db-shm and keeps messages_fts strictly empty", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "sealed.db");
    const key = randomBytes(32);
    const store = await openStore(dbPath, { sealed: true, key });

    const secrets = {
      linkId: "secret-link-id-alpha-9001",
      id: "me_secret_row_id_7788",
      text: "ultra-confidential-nuclear-launch-phrase-zebra",
      fileId: "secret-file-id-4455",
      fileName: "secret-payroll-q4.xlsx",
      paymentId: "secret-payment-id-3322",
      wireId: "secret-wire-id-1100",
      replyId: "secret-reply-wire-6677",
      replyMsgId: "peer_secret_orig_8899",
      replySnippet: "secret-quoted-snippet-flamingo",
      nick: "SecretContactAlias",
      member: "secret-member-pubkey-z32",
      cardTitle: "SecretOperationCardTitle",
      frameTag: "group-secret-frame-tag",
    };

    store.putMessages([
      makeMsg({
        linkId: secrets.linkId,
        id: secrets.id,
        timestamp: 500,
        sender: "me",
        text: secrets.text,
        nick: secrets.nick,
        member: secrets.member,
        wireId: secrets.wireId,
        paymentId: secrets.paymentId,
        file: { id: secrets.fileId, name: secrets.fileName, size: 128, mime: "application/octet-stream" } as StoredMessage["file"],
        replyTo: { id: secrets.replyId, messageId: secrets.replyMsgId, snippet: secrets.replySnippet, from: "peer" },
        card: { kind: "task", id: "c-id", title: secrets.cardTitle, status: "running" } as StoredMessage["card"],
        frame: { t: secrets.frameTag } as unknown as StoredMessage["frame"],
      }),
      makeMsg({ linkId: secrets.linkId, id: "row_a", timestamp: 600, text: "alpha sealed row" }),
      makeMsg({ linkId: secrets.linkId, id: "row_b", timestamp: 600, text: "beta sealed row" }),
      makeMsg({ linkId: secrets.linkId, id: "row_c", timestamp: 600, text: "gamma sealed row" }),
    ]);

    expect(store.ftsRowCount()).toBe(0);

    const assertNoSecretsOnDisk = () => {
      const files = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const raw = readFileSync(file);
        for (const [label, needle] of Object.entries(secrets)) {
          expect(raw.includes(Buffer.from(needle, "utf8")), `${label} UTF-8 leaked in ${file}`).toBe(false);
          expect(raw.includes(Buffer.from(needle, "utf16le")), `${label} UTF-16LE leaked in ${file}`).toBe(false);
        }
        expect(raw.includes(Buffer.from("alpha sealed row", "utf8"))).toBe(false);
      }
    };

    assertNoSecretsOnDisk();
    store.sync();
    assertNoSecretsOnDisk();

    expect(store.getMessage(secrets.linkId, secrets.id)?.text).toBe(secrets.text);
    expect(store.findByFileId(secrets.linkId, secrets.fileId)?.id).toBe(secrets.id);
    expect(store.findByPaymentId(secrets.linkId, secrets.paymentId, { sender: "me" })?.id).toBe(secrets.id);
    expect(store.findByWireId(secrets.linkId, secrets.wireId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.findByReplyTo(secrets.linkId, secrets.replyMsgId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getCardMessages().map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getFileMessages(secrets.linkId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getFramedMessages(secrets.linkId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getChatSummary(secrets.linkId)?.linkId).toBe(secrets.linkId);

    // Substring search works on unlocked sealed profiles without populating messages_fts.
    expect(store.searchMessages("mma sea", { linkId: secrets.linkId, limit: 10 }).messages.map((m) => m.id)).toEqual(["row_c"]);
    expect(store.ftsRowCount()).toBe(0);

    // Defensive check for Phase 2 SealedField objects on unsealed/sealed rows.
    const sealedEnvelope = { v: 2 as const, iv: "aXYxMjM0NTY3ODkw", ct: "Y2lwaGVydGV4dA" };
    store.putMessage({
      ...makeMsg({ linkId: secrets.linkId, id: "phase2_row", timestamp: 700 }),
      text: sealedEnvelope as unknown as string,
      paymentId: sealedEnvelope as unknown as string,
      wireId: sealedEnvelope as unknown as string,
    });
    expect(store.searchMessages("Y2lwaGVydGV4dA", { linkId: secrets.linkId, limit: 10 })).toEqual({ messages: [] });

    // Sealed pagination tie-breaks identical timestamps accurately.
    const page1 = store.getMessagePage(secrets.linkId, { limit: 2 });
    expect(page1.messages.map((m) => m.id)).toEqual(["row_c", "phase2_row"]);
    expect(page1.more).toBe(true);
    const page2 = store.getMessagePage(secrets.linkId, { limit: 2, before: { timestamp: 600, id: "row_c" } });
    expect(page2.messages.map((m) => m.id)).toEqual(["row_a", "row_b"]);
    expect(page2.more).toBe(true);

    // Locking wipes in-memory keys and blocks reads, writes, and searches.
    store.lock();
    expect(store.locked).toBe(true);
    expect(() => store.getMessage(secrets.linkId, secrets.id)).toThrow(/locked/i);
    expect(() => store.searchMessages("alpha", { linkId: secrets.linkId, limit: 10 })).toThrow(/locked/i);
    expect(() => store.unlock(randomBytes(32))).toThrow(/Wrong profile key/);
    store.unlock(key);
    expect(store.getMessage(secrets.linkId, secrets.id)?.nick).toBe(secrets.nick);

    // Swapping encrypted payloads between two rows fails AAD binding verification.
    const rowsInDb = store.db.prepare("SELECT rowid, payload FROM messages ORDER BY rowid ASC LIMIT 2").all() as { rowid: bigint; payload: Uint8Array }[];
    store.db.prepare("UPDATE messages SET payload = ? WHERE rowid = ?").run(rowsInDb[1]!.payload, rowsInDb[0]!.rowid);
    expect(() => store.getMessages(secrets.linkId)).toThrow(/could not be opened/);

    store.close();
    await expect(openSqliteMessageStore(dbPath, { sealed: false })).rejects.toThrow(/sealed/);
  });
});

describe("importLegacyCliMessages non-destructive migration", () => {
  it("imports Format 3 (rows.db + journal.bin with range deletes) and Format 1 snapshots without touching legacy files", async () => {
    const legacyDir = tempDir("ghostly-legacy-db-");
    const legacy = await openPersistentIndexedDb(legacyDir);
    legacyStores.push(legacy);

    const idb = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = legacy.factory.open("ghostly", 18);
      req.onupgradeneeded = () => {
        const d = req.result;
        const m = d.createObjectStore("messages", { keyPath: ["linkId", "id"] });
        m.createIndex("byLink", "linkId");
        m.createIndex("byLinkTime", ["linkId", "timestamp"]);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    const runTx = (work: (store: IDBObjectStore) => void) =>
      new Promise<void>((resolve, reject) => {
        const t = idb.transaction("messages", "readwrite");
        work(t.objectStore("messages"));
        t.oncomplete = () => resolve();
        t.onerror = t.onabort = () => reject(t.error);
      });

    await runTx((s) => {
      s.put(makeMsg({ linkId: "chat-keep", id: "k1", timestamp: 100, text: "folded message one", wireId: "w1" }));
      s.put(makeMsg({ linkId: "chat-keep", id: "k2", timestamp: 200, text: "will be edited in journal" }));
      s.put(makeMsg({ linkId: "chat-keep", id: "k3", timestamp: 300, text: "will be deleted in journal" }));
      s.put(makeMsg({ linkId: "chat-gone", id: "g1", timestamp: 150, text: "removed chat message 1" }));
      s.put(makeMsg({ linkId: "chat-gone", id: "g2", timestamp: 160, text: "removed chat message 2" }));
    });
    await legacy.compact();

    const format1Dir = tempDir("ghostly-legacy-fmt1-");
    await legacy.exportSnapshot(join(format1Dir, "snapshot.bin"));

    await runTx((s) => {
      s.put(makeMsg({ linkId: "chat-keep", id: "k2", timestamp: 200, text: "edited via journal" }));
      s.delete(["chat-keep", "k3"]);
      s.put(makeMsg({
        linkId: "chat-keep", id: "k4", timestamp: 400, text: "added in journal",
        file: { id: "chat-keep-in-f9", name: "migrated.txt", size: 12, mime: "text/plain" } as StoredMessage["file"],
      }));
      s.delete(IDBKeyRange.bound(["chat-gone"], ["chat-gone", []]));
    });
    idb.close();
    await legacy.close();
    legacyStores.length = 0;

    const fmt1JournalOps = [
      { db: "ghostly", store: "messages", kind: "put", key: ["chat-keep", "k5"], value: makeMsg({ linkId: "chat-keep", id: "k5", timestamp: 500, text: "journaled on fmt1" }) },
    ];
    const fmt1Payload = serialize(fmt1JournalOps);
    const fmt1Header = Buffer.alloc(4);
    fmt1Header.writeUInt32BE(fmt1Payload.length);
    const tornHeader = Buffer.alloc(4);
    tornHeader.writeUInt32BE(9999);
    writeFileSync(join(format1Dir, "journal.bin"), Buffer.concat([fmt1Header, fmt1Payload, tornHeader, Buffer.from("torn")]));

    const hashesBefore = hashDirFiles(legacyDir);
    const targetDir = tempDir();
    const target = await openStore(join(targetDir, "migrated.db"));

    const res = await importLegacyCliMessages(legacyDir, target);
    expect(res).toEqual({ imported: 3, chats: 1, skippedAlreadyMigrated: false, sourceFormat: 3 });
    expect(hashDirFiles(legacyDir)).toEqual(hashesBefore);

    expect(target.getMessages("chat-keep").map((m) => [m.id, m.text])).toEqual([
      ["k1", "folded message one"],
      ["k2", "edited via journal"],
      ["k4", "added in journal"],
    ]);
    expect(target.getMessages("chat-gone")).toEqual([]);
    expect(target.findByWireId("chat-keep", "w1").map((m) => m.id)).toEqual(["k1"]);
    expect(target.findByFileId("chat-keep", "chat-keep-in-f9")?.id).toBe("k4");
    expect(target.searchMessages("grated.tx", { linkId: "chat-keep", limit: 10 }).messages.map((m) => m.id)).toEqual(["k4"]);
    expect(target.getChatSummary("chat-keep")?.messageCount).toBe(3);

    expect(await importLegacyCliMessages(legacyDir, target)).toEqual({
      imported: 0, chats: 0, skippedAlreadyMigrated: true, sourceFormat: 0,
    });

    const sealedTarget = await openStore(join(targetDir, "migrated-sealed.db"), { sealed: true, key: randomBytes(32) });
    const resFmt1 = await importLegacyCliMessages(format1Dir, sealedTarget);
    expect(resFmt1).toEqual({ imported: 6, chats: 2, skippedAlreadyMigrated: false, sourceFormat: 1 });
    expect(sealedTarget.getMessage("chat-keep", "k5")?.text).toBe("journaled on fmt1");
    expect(sealedTarget.ftsRowCount()).toBe(0);
  });

  it("skips legacy rows whose id or chat id has a lone surrogate and still imports the rest and marks the store migrated", async () => {
    const legacyDir = tempDir();
    const ops = [["a", "chat"], [`x${HIGH}`, "chat"], ["y", `chat${LOW}`], ["b", "chat"]].map(([id, linkId]) => ({
      db: "ghostly", store: "messages", kind: "put", key: [linkId, id], value: makeMsg({ linkId: linkId!, id: id!, text: `t-${id}` }),
    }));
    const payload = serialize(ops);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    writeFileSync(join(legacyDir, "journal.bin"), Buffer.concat([header, payload]));

    const target = await openStore(join(tempDir(), "migrated.db"));
    expect(await importLegacyCliMessages(legacyDir, target, { batchSize: 1 })).toEqual({ imported: 2, chats: 1, skippedAlreadyMigrated: false, sourceFormat: 0 });
    expect(target.getMessages("chat").map((m) => m.id)).toEqual(["a", "b"]);
    expect(target.getMessages(`chat${FFFD}`)).toEqual([]);
    expect(target.isMigratedFromLegacy()).toBe(true);
  });
});

describe("SqliteMessageStore ids are UTF-16 strings, as in the browser store", () => {
  const FF10 = String.fromCharCode(0xff10), GRIN = String.fromCodePoint(0x1f600);
  const openBoth = async () => {
    const dir = tempDir();
    return [await openStore(join(dir, "plain.db")), await openStore(join(dir, "sealed.db"), { sealed: true, key: randomBytes(32) })];
  };

  it("refuses ids with a lone surrogate instead of folding them into the U+FFFD row", async () => {
    const chat = `chat${FFFD}`;
    for (const store of await openBoth()) {
      const kept = makeMsg({
        linkId: chat, id: `x${FFFD}`, text: "kept", paymentId: "p1", wireId: "w1",
        file: { id: "file1" } as StoredMessage["file"], replyTo: { messageId: "t1", id: "r1" } as StoredMessage["replyTo"], frame: { t: "f1" } as unknown as StoredMessage["frame"],
      });
      store.putMessage(kept);
      expect(() => store.putMessage(makeMsg({ linkId: chat, id: `x${HIGH}`, text: "high" }))).toThrow(/lone surrogate/);
      expect(() => store.putMessages([makeMsg({ linkId: chat, id: `x${LOW}`, text: "low" })])).toThrow(/lone surrogate/);
      expect(() => store.addMessage(makeMsg({ linkId: `chat${HIGH}`, id: "y", text: "chat" }))).toThrow(/lone surrogate/);

      expect(store.getMessages(chat).map((m) => m.text)).toEqual(["kept"]);
      expect(store.getMessage(chat, `x${HIGH}`)).toBeUndefined();
      expect(store.hasMessage(chat, `x${LOW}`)).toBe(false);
      expect(store.getMessagesById(chat, [`x${HIGH}`, `x${FFFD}`]).map((m) => m?.text)).toEqual([undefined, "kept"]);
      expect(store.getFileMessages(chat).map((m) => m.text)).toEqual(["kept"]);
      expect(store.findByFileId(chat, "file1")?.text).toBe("kept");
      expect(store.findByReplyTo(chat, "t1").map((m) => m.text)).toEqual(["kept"]);

      const lone = `chat${HIGH}`;
      expect(store.getMessages(lone)).toEqual([]);
      expect(store.getMessagePage(lone, { limit: 5 })).toEqual({ messages: [], more: false });
      expect(store.getChatSummary(lone)).toBeUndefined();
      expect(store.getFileMessages(lone)).toEqual([]);
      expect(store.getFramedMessages(lone)).toEqual([]);
      expect(store.findByFileId(lone, "file1")).toBeUndefined();
      expect(store.findByPaymentId(lone, "p1")).toBeUndefined();
      expect(store.findByReplyTo(lone, "t1")).toEqual([]);
      expect(store.findByReplyRef(lone, "r1")).toEqual([]);
      expect(store.findByWireId(lone, "w1")).toEqual([]);
      expect(store.getMessageSummary(lone).newestRow).toBeUndefined();
      store.deleteMessage(chat, `x${HIGH}`);
      store.deleteMessagesForLink(`chat${LOW}`);
      expect(store.getChatSummary(chat)?.messageCount).toBe(1);

      store.putMessage(makeMsg({ linkId: chat, id: "y", text: "plain" }));
      expect(store.searchChats([chat], "pl")).toEqual([chat]);
      expect(store.searchChats([lone], "pl")).toEqual([]);
      expect(store.searchMessages("pl", { linkId: lone, limit: 5 }).messages).toEqual([]);
      expect(store.searchMessages("pl", { linkIds: [lone], limit: 5 }).messages).toEqual([]);
    }
  });

  it("orders ties at one timestamp by UTF-16 code unit, astral ids before U+FFxx ones", async () => {
    const ts = 1_700_000_000_000;
    const ids = ["a", FF10, GRIN, `b${FFFD}`, `b${GRIN}`];
    const asc = [...ids].sort();
    expect(asc).toEqual(["a", `b${GRIN}`, `b${FFFD}`, GRIN, FF10]);
    for (const store of await openBoth()) {
      store.putMessages([...ids.map((id) => makeMsg({ linkId: "L", id, timestamp: ts })), makeMsg({ linkId: "L", id: "z", timestamp: ts + 1 })]);
      expect(store.getMessages("L").map((m) => m.id)).toEqual([...asc, "z"]);
      expect(store.getMessagePage("L", { limit: 2 })).toMatchObject({ messages: [{ id: FF10 }, { id: "z" }], more: true });
      for (let at = 1; at < asc.length; at++) {
        expect(store.getMessagePage("L", { limit: 1, before: { timestamp: ts, id: asc[at]! } }).messages.map((m) => m.id)).toEqual([asc[at - 1]]);
        expect(store.getMessagePageAfter("L", { limit: 1, after: { timestamp: ts, id: asc[at - 1]! } }).messages.map((m) => m.id)).toEqual([asc[at]]);
      }
      expect(store.getMessagePageAfter("L", { limit: 10, after: { timestamp: ts, id: "a" }, before: { timestamp: ts, id: FF10 } }).messages.map((m) => m.id))
        .toEqual(asc.slice(1, -1));
    }
  });

  it("lookups and searches order ties by UTF-16 code unit too, and page through them once each", async () => {
    const ts = 1_700_000_000_000;
    const [first, second] = [`b${GRIN}`, `b${FFFD}`];
    expect([second, first].sort()).toEqual([first, second]);
    const tie = (id: string) => makeMsg({
      linkId: "L", id, timestamp: ts, wireId: "w1", paymentId: "p1",
      file: { id: "f1" } as StoredMessage["file"], replyTo: { messageId: "t1", id: "r1" } as StoredMessage["replyTo"],
    });
    // Search skips payment and file rows, so it walks chat S; 300 older matches make the 3+ character search stream it.
    const older = Array.from({ length: 300 }, (_, i) => makeMsg({ linkId: "S", id: `o${String(i).padStart(3, "0")}`, timestamp: ts - 1 - i, text: `xyz ${i}` }));
    const walk = (store: SqliteMessageStore, query: string): string[] => {
      const seen: string[] = [];
      let cursor: MessageSearchCursor | undefined;
      for (;;) {
        const page = store.searchMessages(query, { linkId: "S", limit: 1, cursor });
        seen.push(...page.messages.map((m) => m.id));
        if (!page.nextCursor) return seen;
        cursor = page.nextCursor;
      }
    };
    for (const store of await openBoth()) {
      store.putMessages([tie(second), tie(first), ...[second, first].map((id) => makeMsg({ linkId: "S", id, timestamp: ts, text: `xyz ${id}` })), ...older]);
      expect(store.findByWireId("L", "w1").map((m) => m.id)).toEqual([first, second]);
      expect(store.findByReplyTo("L", "t1").map((m) => m.id)).toEqual([first, second]);
      expect(store.findByReplyRef("L", "r1").map((m) => m.id)).toEqual([first, second]);
      expect(store.findByFileId("L", "f1")?.id).toBe(first);
      expect(store.findByPaymentId("L", "p1")?.id).toBe(first);
      const newest = [second, first, ...older.map((m) => m.id)];
      for (const query of ["xy", "xyz"]) {
        expect(store.searchMessages(query, { linkId: "S", limit: 2 }).messages.map((m) => m.id)).toEqual([second, first]);
        expect(walk(store, query)).toEqual(newest);
      }
    }
  });
});

describe("SqliteMessageStore 50,000-message performance", () => {
  it("keeps rare, missing, and common-word trigram searches bounded (< 15ms) with exact scan/cursor parity at 50,000 rows", async () => {
    const dir = tempDir("ghostly-perf-50k-");
    const store = await openStore(join(dir, "perf50k.db"));

    const TOTAL = 50_000;
    const CHATS = 25;
    const batch: StoredMessage[] = [];
    for (let i = 0; i < TOTAL; i++) {
      const linkId = i < 15_000 ? "heavy-chat" : `chat-${i % CHATS}`;
      const id = `msg_${String(i).padStart(6, "0")}`;
      const isTargetNeedle = i === 12_345 || i === 34_567 || i === 48_901;
      const hasFile = i % 500 === 0;
      batch.push({
        linkId,
        id,
        text: isTargetNeedle
          ? `UniqueNeedleToken7749 deployment checkpoint ${i}`
          : `Routine conversation line ${i} discussing distributed p2p relays topic_${i % 200}`,
        sender: i % 2 === 0 ? "me" : "peer",
        timestamp: 1_700_000_000_000 + i * 100,
        via: "datalink",
        ...(i % 10 === 0 ? { wireId: `wire_${i}` } : {}),
        ...(hasFile
          ? { file: { id: `${linkId}-file-${i}`, name: `archive_${i}.tar.gz`, size: 1024, mime: "application/gzip" } as StoredMessage["file"] }
          : {}),
      });
      if (batch.length === 5_000) store.putMessages(batch.splice(0));
    }
    if (batch.length) store.putMessages(batch);

    const medianMs = (runs: number, fn: () => void): number => {
      fn();
      const times: number[] = [];
      for (let r = 0; r < runs; r++) {
        const t0 = performance.now();
        fn();
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      return times[times.length >> 1]!;
    };

    const countDecodedRows = <T>(fn: () => T): { result: T; decoded: number } => {
      const seal = (store as unknown as { seal: { decodeRow: (l: string, id: string, p: Uint8Array) => StoredMessage } }).seal;
      const orig = seal.decodeRow.bind(seal);
      let decoded = 0;
      seal.decodeRow = (l: string, id: string, p: Uint8Array) => {
        decoded++;
        return orig(l, id, p);
      };
      try {
        return { result: fn(), decoded };
      } finally {
        seal.decodeRow = orig;
      }
    };

    const scanOracle = (
      query: string,
      scopes: readonly string[],
      limit: number,
      cursor?: MessageSearchCursor,
      maxScan?: number,
    ) => (
      store as unknown as {
        searchViaScan: (
          normalized: string,
          scopes: readonly string[],
          limit: number,
          cursor?: MessageSearchCursor,
          maxScan?: number,
        ) => ReturnType<typeof store.searchMessages>;
      }
    ).searchViaScan(query.toLowerCase(), scopes, limit, cursor, maxScan);

    let page: ReturnType<typeof store.getMessagePage> | undefined;
    const latestPageMs = medianMs(15, () => {
      page = store.getMessagePage("heavy-chat", { limit: 50 });
    });
    expect(page!.messages).toHaveLength(50);
    expect(page!.more).toBe(true);

    const midCursor = { timestamp: 1_700_000_000_000 + 7_500 * 100, id: "msg_007500" };
    const cursorPageMs = medianMs(15, () => {
      page = store.getMessagePage("heavy-chat", { limit: 50, before: midCursor });
    });
    expect(page!.messages).toHaveLength(50);
    expect(page!.messages.at(-1)!.id).toBe("msg_007499");

    let fileHit: StoredMessage | undefined;
    const fileLookupMs = medianMs(15, () => {
      fileHit = store.findByFileId("heavy-chat", "heavy-chat-file-10500");
    });
    expect(fileHit?.id).toBe("msg_010500");

    // 1. Rare substring at 50k rows: < 10ms, exact hits, exhausted (`nextCursor === undefined`), 3 rows decoded.
    let rarePage: ReturnType<typeof store.searchMessages> | undefined;
    const ftsRareMs = medianMs(15, () => {
      rarePage = store.searchMessages("eedleToken774", { limit: 20 });
    });
    expect(rarePage!.messages.map((m) => m.id)).toEqual(["msg_048901", "msg_034567", "msg_012345"]);
    expect(rarePage!.nextCursor).toBeUndefined();
    expect(countDecodedRows(() => store.searchMessages("eedleToken774", { limit: 20, maxScan: 50 })).decoded).toBe(3);

    // 2. Missing substring at 50k rows: < 5ms, exhausted immediately, 0 rows decoded.
    let missingPage: ReturnType<typeof store.searchMessages> | undefined;
    const ftsMissingMs = medianMs(15, () => {
      missingPage = store.searchMessages("zzzzzz", { limit: 20 });
    });
    expect(missingPage).toEqual({ messages: [] });
    expect(countDecodedRows(() => store.searchMessages("zzzzzz", { limit: 20 })).decoded).toBe(0);

    // 3. Common word ("routine", ~49,997 matches) profile-wide, scoped with maxScan, cursor continuation, and exhaustion.
    const allScopes = store.getAllChatSummaries().map((s) => s.linkId);
    let commonGlobalPage: ReturnType<typeof store.searchMessages> | undefined;
    const ftsCommonGlobalMs = medianMs(15, () => {
      commonGlobalPage = store.searchMessages("routine", { limit: 20 });
    });
    const expectedCommonGlobal = scanOracle("routine", allScopes, 20);
    expect(commonGlobalPage!.messages.map((m) => m.id)).toEqual(expectedCommonGlobal.messages.map((m) => m.id));
    expect(commonGlobalPage!.nextCursor).toEqual(expectedCommonGlobal.nextCursor);
    expect(commonGlobalPage!.nextCursor).toBeDefined();

    let commonScopedPage1: ReturnType<typeof store.searchMessages> | undefined;
    const ftsCommonMaxScanMs = medianMs(15, () => {
      commonScopedPage1 = store.searchMessages("routine", { linkId: "heavy-chat", limit: 20, maxScan: 50 });
    });
    const expectedScopedPage1 = scanOracle("routine", ["heavy-chat"], 20, undefined, 50);
    expect(commonScopedPage1!.messages.map((m) => m.id)).toEqual(expectedScopedPage1.messages.map((m) => m.id));
    expect(commonScopedPage1!.nextCursor).toEqual(expectedScopedPage1.nextCursor);

    // Verify `scanned <= maxScan` when bounded by `limit` (20 <= 50) and when bounded by `maxScan` itself (50 <= 50).
    const boundedByLimit = countDecodedRows(() => store.searchMessages("routine", { linkId: "heavy-chat", limit: 20, maxScan: 50 }));
    expect(boundedByLimit.decoded).toBeLessThanOrEqual(50);
    expect(boundedByLimit.decoded).toBe(20);
    const boundedByMaxScan = countDecodedRows(() => store.searchMessages("routine", { linkId: "heavy-chat", limit: 100, maxScan: 50 }));
    expect(boundedByMaxScan.decoded).toBeLessThanOrEqual(50);
    expect(boundedByMaxScan.decoded).toBe(50);
    expect(boundedByMaxScan.result.nextCursor).toEqual(scanOracle("routine", ["heavy-chat"], 100, undefined, 50).nextCursor);

    // Cursor continuation & tail exhaustion parity against `searchViaScan`.
    const commonScopedPage2 = store.searchMessages("routine", {
      linkId: "heavy-chat",
      limit: 20,
      maxScan: 50,
      cursor: commonScopedPage1!.nextCursor,
    });
    const expectedScopedPage2 = scanOracle("routine", ["heavy-chat"], 20, expectedScopedPage1.nextCursor, 50);
    expect(commonScopedPage2.messages.map((m) => m.id)).toEqual(expectedScopedPage2.messages.map((m) => m.id));
    expect(commonScopedPage2.nextCursor).toEqual(expectedScopedPage2.nextCursor);

    const tailCursor: MessageSearchCursor = { linkId: "heavy-chat", timestamp: 1_700_000_000_000 + 5 * 100, id: "msg_000005" };
    const tailPage = store.searchMessages("routine", { linkId: "heavy-chat", limit: 20, maxScan: 50, cursor: tailCursor });
    const expectedTail = scanOracle("routine", ["heavy-chat"], 20, tailCursor, 50);
    expect(tailPage.messages.map((m) => m.id)).toEqual(expectedTail.messages.map((m) => m.id));
    expect(tailPage.nextCursor).toBeUndefined();
    expect(expectedTail.nextCursor).toBeUndefined();

    // 4. `searchChats` on a common word ("routine") stays bounded (< 15ms) and decodes only 1 candidate per chat.
    let chatHits: string[] = [];
    const searchChatsCommonMs = medianMs(15, () => {
      chatHits = store.searchChats(["heavy-chat", "chat-1", "chat-2"], "routine");
    });
    expect(chatHits).toEqual(["heavy-chat", "chat-1", "chat-2"]);
    expect(countDecodedRows(() => store.searchChats(["heavy-chat", "chat-1", "chat-2"], "routine")).decoded).toBe(3);

    let summariesCount = 0;
    const summaryBootMs = medianMs(15, () => {
      summariesCount = store.getAllChatSummaries().reduce((sum, s) => sum + s.messageCount, 0);
    });
    expect(summariesCount).toBe(TOTAL);

    expect(latestPageMs).toBeLessThan(2);
    expect(cursorPageMs).toBeLessThan(2);
    expect(fileLookupMs).toBeLessThan(1);
    expect(ftsRareMs).toBeLessThan(10);
    expect(ftsMissingMs).toBeLessThan(5);
    expect(ftsCommonGlobalMs).toBeLessThan(15);
    expect(ftsCommonMaxScanMs).toBeLessThan(15);
    expect(searchChatsCommonMs).toBeLessThan(15);
    expect(summaryBootMs).toBeLessThan(2);
  });
});
