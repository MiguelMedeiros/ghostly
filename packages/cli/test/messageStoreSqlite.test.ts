import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { refusedRow } from "@ghostly/browser/shared/refusals";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import {
  importLegacyCliMessages,
  openSqliteMessageStore,
  type SqliteMessageStore,
} from "../src/runtime/messageStoreSqlite";
import { openPersistentIndexedDb, type PersistentIndexedDb } from "../src/runtime/storage";
// covers: headless.storage

const dirs: string[] = [];
const stores: SqliteMessageStore[] = [];
const legacyStores: PersistentIndexedDb[] = [];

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
    if (statSync(full).isFile()) {
      out[name] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  }
  return out;
}

describe("SqliteMessageStore schema, permissions, and query plans", () => {
  it("enforces 0600 file mode, WAL pragmas, and B-tree / FTS5 query plans", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "nested", "messages.db");
    // Pre-create with overly permissive mode to verify open tightens it to 0600.
    mkdirSyncWithFile(dbPath, 0o644);
    const store = await openStore(dbPath, { busyTimeoutMs: 7_500 });
    store.putMessage(makeMsg({ linkId: "chat-1", id: "m1", text: "hello world" }));

    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    if (existsSync(`${dbPath}-wal`)) expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
    if (existsSync(`${dbPath}-shm`)) expect(statSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);

    const journalMode = (store.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
    const synchronous = (store.db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous;
    const foreignKeys = (store.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys;
    const secureDelete = (store.db.prepare("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete;
    const busyTimeout = (store.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;

    expect(journalMode.toLowerCase()).toBe("wal");
    expect(Number(synchronous)).toBe(1); // NORMAL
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
      explain("SELECT m.id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?", 'body:("hello"*)'),
    ).toContain("VIRTUAL TABLE INDEX");
  });
});

function mkdirSyncWithFile(filePath: string, mode: number): void {
  mkdirSync(join(filePath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, "", { mode });
  chmodSync(filePath, mode);
}

describe("SqliteMessageStore CRUD, cursor pagination, secondary indexes, and summaries", () => {
  it("supports StoragePort queries, tie-broken pagination, delivery rules, patches, and summary counters", async () => {
    const dir = tempDir();
    const store = await openStore(join(dir, "messages.db"));
    const port = store.asStoragePort();

    // Insert messages with files, payments, wireIds, replies, cards, frames, and same-timestamp ties.
    expect(await port.addMessage(makeMsg({ linkId: "c1", id: "m1", timestamp: 100, text: "first", wireId: "w-shared" }))).toBe(true);
    expect(await port.addMessage(makeMsg({ linkId: "c1", id: "m1", timestamp: 999, text: "ignored duplicate" }))).toBe(false);
    expect((await port.getMessage("c1", "m1"))?.text).toBe("first");

    await port.putMessages([
      makeMsg({ linkId: "c1", id: "m2_a", timestamp: 200, text: "tie A", wireId: "w-shared" }),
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
      makeMsg({
        linkId: "group:g1", id: "gm1", timestamp: 250, text: "hello @all", sender: "peer", mentioned: true,
        frame: { t: "group-msg", g: "g1", e: 1, n: 1 } as unknown as StoredMessage["frame"],
        card: { kind: "usage", id: "u1", title: "Quota", status: "done" } as StoredMessage["card"],
      }),
      makeMsg({
        linkId: "group:g1", id: "gm2", timestamp: 500, text: "", sender: "me", event: "joined",
      }),
    ]);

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

    // Batch getMessagesById (>256 ids, duplicates, missing).
    const manyIds = ["m4", "missing", "m1", "m4", ...Array.from({ length: 270 }, (_, i) => `none_${i}`), "m3"];
    const many = await port.getMessagesById("c1", manyIds);
    expect(many[0]?.id).toBe("m4");
    expect(many[1]).toBeUndefined();
    expect(many[2]?.id).toBe("m1");
    expect(many[3]?.id).toBe("m4");
    expect(many[3]).not.toBe(many[0]); // independent copy
    expect(many.at(-1)?.id).toBe("m3");

    // Cursor pagination (newest first sliced, oldest-first within page) including tie-breaking at timestamp=200.
    const p1 = await port.getMessagePage("c1", { limit: 2 });
    expect(p1.messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(p1.more).toBe(true);

    const p2 = await port.getMessagePage("c1", { limit: 2, before: { timestamp: p1.messages[0]!.timestamp, id: p1.messages[0]!.id } });
    expect(p2.messages.map((m) => m.id)).toEqual(["m2_b", "m2_c"]);
    expect(p2.more).toBe(true);

    const p3 = await port.getMessagePage("c1", { limit: 2, before: { timestamp: p2.messages[0]!.timestamp, id: p2.messages[0]!.id } });
    expect(p3.messages.map((m) => m.id)).toEqual(["m1", "m2_a"]);
    expect(p3.more).toBe(false);

    // Timestamp-only `before` excludes all rows at timestamp=200.
    const beforeTs = await port.getMessagePage("c1", { limit: 10, before: { timestamp: 200 } });
    expect(beforeTs.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(beforeTs.more).toBe(false);

    // Forward cursor pagination `getMessagePageAfter`.
    const f1 = await port.getMessagePageAfter("c1", { limit: 2, after: { timestamp: 200, id: "m2_a" }, before: { timestamp: 400 } });
    expect(f1.messages.map((m) => m.id)).toEqual(["m2_b", "m2_c"]);
    expect(f1.more).toBe(true);
    const f2 = await port.getMessagePageAfter("c1", { limit: 2, after: { timestamp: 200, id: "m2_c" }, before: { timestamp: 400 } });
    expect(f2.messages.map((m) => m.id)).toEqual(["m3"]);
    expect(f2.more).toBe(false);

    // Summary counters eliminate boot full-history scans.
    expect(await port.getChatSummary("c1")).toEqual({
      linkId: "c1",
      messageCount: 6,
      fileCount: 1,
      framedCount: 0,
      waitingSendCount: 1,
      cardDueCount: 1,
      undeliveredCount: 2,
      lastMessageAt: 400,
      lastSaidAt: 400,
      lastPeerAt: 200,
      lastMentionAt: 0,
    });
    expect(await port.getChatSummary("group:g1")).toEqual({
      linkId: "group:g1",
      messageCount: 2,
      fileCount: 0,
      framedCount: 1,
      waitingSendCount: 0,
      cardDueCount: 0,
      undeliveredCount: 0,
      lastMessageAt: 500,
      lastSaidAt: 250,
      lastPeerAt: 250,
      lastMentionAt: 250,
    });

    // Delivery receipt transitions: `delivered` is terminal.
    await port.updateDelivery("c1", "m3", "delivered", undefined, { via: "datalink" });
    await port.updateDelivery("c1", "m3", "failed", "late timeout");
    expect((await port.getMessage("c1", "m3"))?.delivery).toBe("delivered");
    expect((await port.getMessage("c1", "m3"))?.deliveryError).toBeUndefined();

    // Patching cardRestore and deleting newest message updates summary counters and steps back timestamps.
    await port.patchMessage("c1", "m4", () => ({ cardRestore: "sent" }));
    await port.deleteMessage("c1", "m4");
    expect(await port.getChatSummary("c1")).toEqual({
      linkId: "c1",
      messageCount: 5,
      fileCount: 1,
      framedCount: 0,
      waitingSendCount: 1,
      cardDueCount: 0,
      undeliveredCount: 1, // m2_b still waiting; m3 is delivered
      lastMessageAt: 300,
      lastSaidAt: 300,
      lastPeerAt: 200,
      lastMentionAt: 0,
    });

    await port.deleteMessagesForLink("c1");
    expect(await port.getMessages("c1")).toEqual([]);
    expect(await port.getChatSummary("c1")).toBeUndefined();
    expect((await port.getAllChatSummaries()).map((s) => s.linkId)).toEqual(["group:g1"]);
  });
});

describe("SqliteMessageStore FTS5 search and ChatTextSearch parity", () => {
  it("matches ChatTextSearch across diacritics, CJK, emojis, markdown links, and excluded system/payment rows", async () => {
    const dir = tempDir();
    const store = await openStore(join(dir, "fts.db"));

    const reason = "Ecash from 127.0.0.1 is not accepted";
    const wire = { wire: { frame: "paired-message", protocol: "chat/1", plaintextBytes: 1 } } as StoredMessage["details"];
    const rows: StoredMessage[] = [
      { ...makeMsg({ linkId: "peer_1", id: "peer_1", text: "👋 Alice joined" }), joinLine: true },
      makeMsg({ linkId: "me_1", id: "me_1", text: "👋 joined", sender: "me" }),
      makeMsg({ linkId: "me_2", id: "me_2", text: "👋 Bob joined", sender: "me" }),
      makeMsg({ linkId: "peer_2", id: "peer_2", text: "👋 Mallory joined" }),
      { ...makeMsg({ linkId: "peer_3_refused", id: "peer_3_refused", text: "" }), ...refusedRow({ amount: 21, network: "mainnet", reason }) },
      { ...makeMsg({ linkId: "peer_6_refused", id: "peer_6_refused", text: "Could not receive 9 sats: send the phrase" }), details: wire },
      makeMsg({ linkId: "peer_7", id: "peer_7", text: "Ação rápida com [docs](https://ghostly.tools/spec)" }),
      { ...makeMsg({ linkId: "peer_9", id: "peer_9", text: "" }), file: { id: "f", name: "joined-sats report.pdf", size: 1, mime: "application/pdf" } as StoredMessage["file"] },
      { ...makeMsg({ linkId: "peer_10", id: "peer_10", text: "Payment of 21 sats" }), paymentId: "p1" },
      makeMsg({ linkId: "peer_11", id: "peer_11", text: "日本語のｶﾞｲﾄﾞを読んで" }),
    ];
    store.putMessages(rows);
    const ids = rows.map((r) => r.linkId);

    // System join lines, refused payment notices, and paymentId rows are excluded from FTS5.
    expect(store.searchChats(ids, "joined")).toEqual(["peer_2", "peer_9"]);
    expect(store.searchChats(ids, "👋")).toEqual(["peer_2"]);
    expect(store.searchChats(ids, "127.0.0.1")).toEqual([]);
    expect(store.searchChats(ids, "payment of")).toEqual([]);
    expect(store.searchChats(ids, "could not receive")).toEqual(["peer_6_refused"]);
    expect(store.searchChats(ids, "acao rapida")).toEqual(["peer_7"]);
    expect(store.searchChats(ids, "ghostly.tools")).toEqual(["peer_7"]);
    expect(store.searchChats(ids, "ＰＤＦ")).toEqual(["peer_9"]);
    expect(store.searchChats(ids, "ガイド")).toEqual(["peer_11"]);

    // Tokenized search handles FTS5 operator characters safely without syntax errors.
    expect(store.searchMessages("peer_7", 'AND OR NOT "acao" (rapida)* : ^').map((m) => m.id)).toEqual([]);
    expect(store.searchMessages("peer_7", "acao spec").map((m) => m.id)).toEqual(["peer_7"]);

    // Updating or deleting a message updates FTS5 immediately.
    store.patchMessage("peer_2", "peer_2", () => ({ text: "completely replaced words" }));
    expect(store.searchMessages("peer_2", "mallory")).toEqual([]);
    expect(store.searchMessages("peer_2", "replaced").map((m) => m.id)).toEqual(["peer_2"]);
    store.deleteMessage("peer_2", "peer_2");
    expect(store.searchMessages("peer_2", "replaced")).toEqual([]);
  });
});

describe("SqliteMessageStore sealed profile security", () => {
  it("writes zero plaintext bytes to .db, .db-wal, or .db-shm and keeps messages_fts strictly empty", async () => {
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
      // Same-timestamp rows to verify sealed cursor pagination tie-breaking.
      makeMsg({ linkId: secrets.linkId, id: "row_a", timestamp: 600, text: "alpha sealed row" }),
      makeMsg({ linkId: secrets.linkId, id: "row_b", timestamp: 600, text: "beta sealed row" }),
      makeMsg({ linkId: secrets.linkId, id: "row_c", timestamp: 600, text: "gamma sealed row" }),
    ]);

    expect(store.ftsRowCount()).toBe(0);

    const assertZeroPlaintextOnDisk = () => {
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

    // Check while dirty pages sit in the WAL, and again after a full checkpoint.
    assertZeroPlaintextOnDisk();
    store.sync();
    assertZeroPlaintextOnDisk();

    // Every HMAC blind-index point lookup and decrypted query works while unlocked.
    expect(store.getMessage(secrets.linkId, secrets.id)?.text).toBe(secrets.text);
    expect(store.findByFileId(secrets.linkId, secrets.fileId)?.id).toBe(secrets.id);
    expect(store.findByPaymentId(secrets.linkId, secrets.paymentId, { sender: "me" })?.id).toBe(secrets.id);
    expect(store.findByWireId(secrets.linkId, secrets.wireId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.findByReplyTo(secrets.linkId, secrets.replyMsgId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getCardMessages().map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getFileMessages(secrets.linkId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getFramedMessages(secrets.linkId).map((m) => m.id)).toEqual([secrets.id]);
    expect(store.getChatSummary(secrets.linkId)?.linkId).toBe(secrets.linkId);

    // Sealed search works in memory while unlocked and still leaves messages_fts at 0 rows.
    expect(store.searchMessages(secrets.linkId, "gamma sealed").map((m) => m.id)).toEqual(["row_c"]);
    expect(store.ftsRowCount()).toBe(0);

    // Sealed pagination tie-breaks identical timestamps accurately.
    const page1 = store.getMessagePage(secrets.linkId, { limit: 2 });
    expect(page1.messages.map((m) => m.id)).toEqual(["row_b", "row_c"]);
    expect(page1.more).toBe(true);
    const page2 = store.getMessagePage(secrets.linkId, { limit: 2, before: { timestamp: 600, id: "row_b" } });
    expect(page2.messages.map((m) => m.id)).toEqual([secrets.id, "row_a"]);
    expect(page2.more).toBe(false);

    // Locking wipes in-memory keys and blocks reads, writes, and searches.
    store.lock();
    expect(store.locked).toBe(true);
    expect(() => store.getMessage(secrets.linkId, secrets.id)).toThrow(/locked/i);
    expect(() => store.searchMessages(secrets.linkId, "alpha")).toThrow(/locked/i);
    expect(() => store.unlock(randomBytes(32))).toThrow(/Wrong profile key/);
    store.unlock(key);
    expect(store.getMessage(secrets.linkId, secrets.id)?.nick).toBe(secrets.nick);

    // Swapping encrypted payloads between two rows fails AAD binding verification.
    const rowsInDb = store.db.prepare("SELECT rowid, payload FROM messages ORDER BY rowid ASC LIMIT 2").all() as { rowid: number; payload: Uint8Array }[];
    store.db.prepare("UPDATE messages SET payload = ? WHERE rowid = ?").run(rowsInDb[1]!.payload, rowsInDb[0]!.rowid);
    expect(() => store.getMessages(secrets.linkId)).toThrow(/could not be opened/);

    store.close();
    // Reopening a sealed DB without `sealed: true` is refused.
    await expect(openSqliteMessageStore(dbPath, { sealed: false })).rejects.toThrow(/sealed/);
  });
});

describe("importLegacyCliMessages non-destructive migration", () => {
  it("imports Format 3 (rows.db + journal.bin with range deletes) and Format 1 snapshots without touching legacy files", async () => {
    const legacyDir = tempDir("ghostly-legacy-db-");
    const legacy = await openPersistentIndexedDb(legacyDir);
    legacyStores.push(legacy);

    const idb = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = legacy.factory.open("ghostly", 17);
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
    // Fold into Format 3 (`snapshot.bin` + `rows.db`).
    await legacy.compact();

    // Export a Format 1 inline snapshot before journaling more ops, so we test Format 1 too.
    const format1Dir = tempDir("ghostly-legacy-fmt1-");
    await legacy.exportSnapshot(join(format1Dir, "snapshot.bin"));

    // Write uncompacted journal entries: edit k2, delete k3, add k4 with file, and range-delete chat-gone!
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

    // Append a simulated torn tail to Format 1's journal to prove crash-tail resilience.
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
    expect(hashDirFiles(legacyDir)).toEqual(hashesBefore); // 100% non-destructive!

    expect(target.getMessages("chat-keep").map((m) => [m.id, m.text])).toEqual([
      ["k1", "folded message one"],
      ["k2", "edited via journal"],
      ["k4", "added in journal"],
    ]);
    expect(target.getMessages("chat-gone")).toEqual([]);
    expect(target.findByWireId("chat-keep", "w1").map((m) => m.id)).toEqual(["k1"]);
    expect(target.findByFileId("chat-keep", "chat-keep-in-f9")?.id).toBe("k4");
    expect(target.searchMessages("chat-keep", "migrated.txt").map((m) => m.id)).toEqual(["k4"]);
    expect(target.getChatSummary("chat-keep")?.messageCount).toBe(3);

    // Second run is a clean idempotent skip.
    expect(await importLegacyCliMessages(legacyDir, target)).toEqual({
      imported: 0, chats: 0, skippedAlreadyMigrated: true, sourceFormat: 0,
    });

    // Also verify Format 1 + torn-journal import into a sealed SQLite store.
    const sealedTarget = await openStore(join(targetDir, "migrated-sealed.db"), { sealed: true, key: randomBytes(32) });
    const resFmt1 = await importLegacyCliMessages(format1Dir, sealedTarget);
    expect(resFmt1).toEqual({ imported: 6, chats: 2, skippedAlreadyMigrated: false, sourceFormat: 1 });
    expect(sealedTarget.getMessage("chat-keep", "k5")?.text).toBe("journaled on fmt1");
    expect(sealedTarget.ftsRowCount()).toBe(0);
  });
});

describe("SqliteMessageStore 50,000-message performance", () => {
  it("runs getMessagePage < 2ms, findByFileId < 1ms, and FTS5 search < 10ms at 50,000 rows", async () => {
    const dir = tempDir("ghostly-perf-50k-");
    const store = await openStore(join(dir, "perf50k.db"));

    const TOTAL = 50_000;
    const CHATS = 25; // 2,000 messages per chat, plus a heavy chat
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
      if (batch.length === 5_000) {
        store.putMessages(batch.splice(0));
      }
    }
    if (batch.length) store.putMessages(batch);

    const medianMs = (runs: number, fn: () => void): number => {
      fn(); // warm prepared statement
      const times: number[] = [];
      for (let r = 0; r < runs; r++) {
        const t0 = performance.now();
        fn();
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      return times[times.length >> 1]!;
    };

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

    let ftsHits: StoredMessage[] = [];
    const ftsSearchMs = medianMs(15, () => {
      ftsHits = store.searchMessages(null, "UniqueNeedleToken7749", { limit: 20 });
    });
    expect(ftsHits.map((m) => m.id)).toEqual(["msg_048901", "msg_034567", "msg_012345"]);

    let summariesCount = 0;
    const summaryBootMs = medianMs(15, () => {
      summariesCount = store.getAllChatSummaries().reduce((sum, s) => sum + s.messageCount, 0);
    });
    expect(summariesCount).toBe(TOTAL);

    expect(latestPageMs).toBeLessThan(2);
    expect(cursorPageMs).toBeLessThan(2);
    expect(fileLookupMs).toBeLessThan(1);
    expect(ftsSearchMs).toBeLessThan(10);
    expect(summaryBootMs).toBeLessThan(2);
  });
});
