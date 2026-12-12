import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLS_MARKET_KIND, createIdentity, formatPlsMarketBlock, fromBase64Url, signPlsMarketListing } from "@ghostly/core";
import { formatPlsEscrowBlock } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import {
  messageMatchesSearch,
  normalizeSearchQuery,
  type ChatMessageSummary,
  type MessageCursor,
  type MessageSearchCursor,
  type MessageSearchPage,
} from "../src/engine/storagePort";
import { foldText } from "../src/shared/fold";
import { carriesEscrowBlock } from "../src/shared/plsEscrowFilter";
import { isSealedField } from "../src/shared/profileKey";
import { refusedRow } from "../src/shared/refusals";
import { isSystemLine } from "../src/shared/systemLines";
import type { MessagePage, StoredGroup, StoredLink, StoredMessage } from "../src/shared/types";
import type { DesktopChatSummary, DesktopSqliteInvoke } from "../src/platform/desktopSqliteStorage";
// covers: storage.indexeddb, desktop.boot

const nodeSqlite = await import("node:sqlite").catch(() => null);
const describeSqlite = nodeSqlite ? describe : describe.skip;

type DatabaseSync = import("node:sqlite").DatabaseSync;

const SPACE_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const MARKS = /[*_~|`[\]]/g;
const LINK = /\]\([^)\s]*\)/g;
const FTS_SELECTIVE_CAP = 256;
const FTS_PROBE_LIMIT = FTS_SELECTIVE_CAP + 1;
const LOCKED_ERROR = "This profile is locked. Enter its passphrase first.";

/**
 * In-process harness speaking the exact `message_store_*` Tauri IPC contract of `apps/desktop/src/message_store.rs`
 * over `node:sqlite` + trigram FTS5 + HKDF/AES-256-GCM/HMAC-SHA256 sealing, so `createDesktopSqliteStoragePort` is
 * exercised end to end against real SQLite + FTS5 tables on disk.
 */
function createMockTauriSqliteBridge(baseDir: string): {
  invoke: DesktopSqliteInvoke;
  calls: { cmd: string; args?: Record<string, unknown> }[];
  dbPath(space: string): string;
  closeAll(): void;
} {
  const sqlite = nodeSqlite!;
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];

  interface Handle {
    db: DatabaseSync;
    path: string;
    sealed: boolean;
    encKey: Buffer | null;
    macKey: Buffer | null;
  }

  const openHandles = new Map<string, Handle>();

  const checkSpace = (space: unknown): string => {
    if (typeof space !== "string" || !SPACE_RE.test(space) || space.startsWith(".")) {
      throw new Error("Invalid profile space");
    }
    return space;
  };

  const dbPath = (space: string): string => join(baseDir, checkSpace(space), "messages.sqlite");

  const deriveKeys = (raw: Uint8Array): { encKey: Buffer; macKey: Buffer } => {
    if (raw.byteLength !== 32) throw new Error("Sealed SQLite message store requires a 32-byte key");
    return {
      encKey: Buffer.from(hkdfSync("sha256", raw, Buffer.alloc(0), Buffer.from("ghostly-msg-sqlite/enc/v1"), 32)),
      macKey: Buffer.from(hkdfSync("sha256", raw, Buffer.alloc(0), Buffer.from("ghostly-msg-sqlite/mac/v1"), 32)),
    };
  };

  const sealBlob = (encKey: Buffer, aad: string, plain: Buffer): Buffer => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encKey, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ct]);
  };

  const openBlob = (encKey: Buffer, aad: string, blob: Uint8Array, failMsg: string): Buffer => {
    const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    if (buf.length < 29 || buf[0] !== 1) throw new Error(failMsg);
    try {
      const decipher = createDecipheriv("aes-256-gcm", encKey, buf.subarray(1, 13));
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(buf.subarray(13, 29));
      return Buffer.concat([decipher.update(buf.subarray(29)), decipher.final()]);
    } catch {
      throw new Error(failMsg);
    }
  };

  const hmacTag = (h: Handle, domain: string, val: string): string =>
    createHmac("sha256", h.macKey!).update(domain).update("\0").update(val).digest("base64url");

  const linkCol = (h: Handle, linkId: string): string => (h.sealed ? hmacTag(h, "link", linkId) : linkId);
  const scopeCol = (h: Handle, scopeId: string): string => (h.sealed ? hmacTag(h, "scope", scopeId) : scopeId);
  const idCol = (h: Handle, linkId: string, id: string): string => (h.sealed ? hmacTag(h, `id:${linkId}`, id) : id);
  const optCol = (h: Handle, domain: string, v: unknown): string | null =>
    typeof v === "string" ? (h.sealed ? hmacTag(h, domain, v) : v) : null;

  const encodeRow = (h: Handle, lCol: string, iCol: string, msg: StoredMessage): Buffer => {
    const raw = Buffer.from(JSON.stringify(msg), "utf8");
    return h.sealed ? sealBlob(h.encKey!, `ghostly-msg-sqlite/row/v1\n${lCol}\n${iCol}`, raw) : raw;
  };

  const decodeRow = (h: Handle, lCol: string, iCol: string, payload: Uint8Array): StoredMessage => {
    const raw = h.sealed
      ? openBlob(h.encKey!, `ghostly-msg-sqlite/row/v1\n${lCol}\n${iCol}`, payload, "Tampered row")
      : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
    return JSON.parse(raw.toString("utf8")) as StoredMessage;
  };

  const ensureUnlocked = (h: Handle): void => {
    if (h.sealed && (!h.encKey || !h.macKey)) throw new Error(LOCKED_ERROR);
  };

  const ftsBody = (m: StoredMessage): string => {
    if (m.paymentId || m.event || m.groupPay || isSystemLine(m)) return "";
    if (m.file) return typeof m.file.name === "string" ? foldText(m.file.name).replace(MARKS, "") : "";
    const text: unknown = m.text;
    if (!text || typeof text !== "string" || isSealedField(text)) return "";
    const folded = foldText(text);
    const shown = folded.replace(LINK, "]").replace(MARKS, "");
    const withLinks = folded.replace(MARKS, "");
    return shown === withLinks ? shown : `${shown}\n\n${withLinks}`;
  };

  const scopeTok = (linkId: string): string => createHash("sha256").update(linkId).digest("hex").slice(0, 12);

  const initHandle = (space: string, wantSealed: boolean): Handle => {
    const existing = openHandles.get(space);
    if (existing) return existing;
    const path = dbPath(space);
    mkdirSync(join(baseDir, space), { recursive: true });
    const db = new sqlite.DatabaseSync(path, { readBigInts: true });
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS messages (
        rowid INTEGER PRIMARY KEY, link_id TEXT NOT NULL, scope_id TEXT NOT NULL, id TEXT NOT NULL,
        sort_ts REAL NOT NULL, sender TEXT, file_id TEXT, payment_id TEXT, wire_id TEXT,
        reply_to TEXT, reply_ref TEXT, card_kind TEXT, frame_t TEXT,
        waiting_send INTEGER NOT NULL DEFAULT 0, card_due INTEGER NOT NULL DEFAULT 0,
        payload BLOB NOT NULL, UNIQUE (link_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_link_time ON messages (link_id, sort_ts, id);
      CREATE TABLE IF NOT EXISTS chat_summaries (
        link_id TEXT PRIMARY KEY, link_label BLOB NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0, file_count INTEGER NOT NULL DEFAULT 0,
        framed_count INTEGER NOT NULL DEFAULT 0, waiting_send_count INTEGER NOT NULL DEFAULT 0,
        card_due_count INTEGER NOT NULL DEFAULT 0, undelivered_count INTEGER NOT NULL DEFAULT 0,
        last_message_at REAL NOT NULL DEFAULT 0, last_said_at REAL NOT NULL DEFAULT 0,
        last_peer_at REAL NOT NULL DEFAULT 0, last_mention_at REAL NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        scope_tok, body, tokenize = 'trigram', content = '', contentless_delete = 1
      );
    `);
    const storedSealed = db.prepare("SELECT value FROM meta WHERE name = 'sealed'").get() as { value: bigint | number } | undefined;
    const isSealed = storedSealed !== undefined ? Number(storedSealed.value) === 1 : wantSealed;
    if (storedSealed !== undefined && Number(storedSealed.value) === 1 && !wantSealed) {
      db.close();
      throw new Error("This profile's SQLite message store is sealed; open it with sealed: true");
    }
    db.prepare("INSERT OR REPLACE INTO meta (name, value) VALUES ('sealed', ?)").run(isSealed ? 1 : 0);
    const handle: Handle = { db, path, sealed: isSealed, encKey: null, macKey: null };
    openHandles.set(space, handle);
    return handle;
  };

  const unlockHandle = (h: Handle, keyB64: string): void => {
    const raw = fromBase64Url(keyB64);
    const { encKey, macKey } = deriveKeys(raw);
    const check = h.db.prepare("SELECT value FROM meta WHERE name = 'key_check'").get() as { value: Uint8Array } | undefined;
    if (check) {
      const opened = openBlob(encKey, "ghostly-msg-sqlite/key-check/v1", check.value, "Wrong profile key");
      if (!opened.equals(Buffer.from("ghostly-ok", "utf8"))) throw new Error("Wrong profile key");
    } else {
      h.db
        .prepare("INSERT OR REPLACE INTO meta (name, value) VALUES ('key_check', ?)")
        .run(sealBlob(encKey, "ghostly-msg-sqlite/key-check/v1", Buffer.from("ghostly-ok", "utf8")));
    }
    h.encKey = encKey;
    h.macKey = macKey;
  };

  const writeMessages = (h: Handle, list: StoredMessage[]): void => {
    ensureUnlocked(h);
    h.db.exec("BEGIN IMMEDIATE");
    try {
      for (const m of list) {
        const lCol = linkCol(h, m.linkId);
        const sCol = scopeCol(h, m.linkId);
        const iCol = idCol(h, m.linkId, m.id);
        const ts = Number.isFinite(m.timestamp) ? m.timestamp : 0;
        const payload = encodeRow(h, lCol, iCol, m);
        const existing = h.db
          .prepare("SELECT rowid FROM messages WHERE link_id = ? AND id = ?")
          .get(lCol, iCol) as { rowid: bigint } | undefined;
        const sender = h.sealed ? null : m.sender;
        const fCol = optCol(h, `file:${m.linkId}`, m.file?.id);
        const pCol = optCol(h, `pay:${m.linkId}`, m.paymentId);
        const wCol = optCol(h, `wire:${m.linkId}`, m.wireId);
        const rCol = optCol(h, `reply:${m.linkId}`, m.replyTo?.messageId);
        const rrCol = optCol(h, `replyRef:${m.linkId}`, m.replyTo?.id);
        const cCol = optCol(h, "cardKind", m.card?.kind);
        const frCol = optCol(h, `frame:${m.linkId}`, m.frame?.t);

        if (existing) {
          h.db
            .prepare(
              "UPDATE messages SET scope_id=?, sort_ts=?, sender=?, file_id=?, payment_id=?, wire_id=?, reply_to=?, reply_ref=?, card_kind=?, frame_t=?, payload=? WHERE rowid=?",
            )
            .run(sCol, ts, sender, fCol, pCol, wCol, rCol, rrCol, cCol, frCol, payload, existing.rowid);
          if (!h.sealed) {
            h.db.prepare("DELETE FROM messages_fts WHERE rowid = ?").run(existing.rowid);
            const body = ftsBody(m);
            if (body) h.db.prepare("INSERT INTO messages_fts (rowid, scope_tok, body) VALUES (?, ?, ?)").run(existing.rowid, scopeTok(m.linkId), body);
          }
        } else {
          const res = h.db
            .prepare(
              "INSERT INTO messages (link_id, scope_id, id, sort_ts, sender, file_id, payment_id, wire_id, reply_to, reply_ref, card_kind, frame_t, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(lCol, sCol, iCol, ts, sender, fCol, pCol, wCol, rCol, rrCol, cCol, frCol, payload);
          if (!h.sealed) {
            const body = ftsBody(m);
            if (body) h.db.prepare("INSERT INTO messages_fts (rowid, scope_tok, body) VALUES (?, ?, ?)").run(res.lastInsertRowid, scopeTok(m.linkId), body);
          }
          const label = h.sealed
            ? sealBlob(h.encKey!, `ghostly-msg-sqlite/summary/v1\n${lCol}`, Buffer.from(m.linkId, "utf8"))
            : Buffer.from(m.linkId, "utf8");
          h.db
            .prepare(
              "INSERT INTO chat_summaries (link_id, link_label, message_count, last_message_at) VALUES (?, ?, 1, ?) ON CONFLICT(link_id) DO UPDATE SET message_count = message_count + 1, last_message_at = MAX(last_message_at, excluded.last_message_at)",
            )
            .run(lCol, label, ts);
        }
      }
      h.db.exec("COMMIT");
    } catch (e) {
      h.db.exec("ROLLBACK");
      throw e;
    }
  };

  const sortAsc = (a: StoredMessage, b: StoredMessage): number =>
    a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const readMessagesForLink = (h: Handle, linkId: string): StoredMessage[] => {
    ensureUnlocked(h);
    const lCol = linkCol(h, linkId);
    const rows = h.db
      .prepare("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts ASC, id ASC")
      .all(lCol) as { id: string; payload: Uint8Array }[];
    const decoded = rows.map((r) => decodeRow(h, lCol, r.id, r.payload));
    return h.sealed ? decoded.sort(sortAsc) : decoded;
  };

  const allSummaries = (h: Handle): DesktopChatSummary[] => {
    ensureUnlocked(h);
    const rows = h.db.prepare("SELECT link_id, link_label, message_count, last_message_at FROM chat_summaries").all() as {
      link_id: string;
      link_label: Uint8Array;
      message_count: bigint | number;
      last_message_at: number;
    }[];
    return rows
      .map((r) => ({
        linkId: h.sealed
          ? openBlob(h.encKey!, `ghostly-msg-sqlite/summary/v1\n${r.link_id}`, r.link_label, "Bad summary").toString("utf8")
          : Buffer.from(r.link_label).toString("utf8"),
        messageCount: Number(r.message_count),
        fileCount: 0,
        framedCount: 0,
        waitingSendCount: 0,
        cardDueCount: 0,
        undeliveredCount: 0,
        lastMessageAt: Number(r.last_message_at),
        lastSaidAt: 0,
        lastPeerAt: 0,
        lastMentionAt: 0,
      }))
      .sort((a, b) => (a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0));
  };

  const invoke: DesktopSqliteInvoke = async (cmd, args = {}) => {
    calls.push({ cmd, args });
    const space = checkSpace(args.space);

    if (cmd === "message_store_close") {
      const h = openHandles.get(space);
      if (h) {
        h.encKey?.fill(0);
        h.macKey?.fill(0);
        h.db.close();
        openHandles.delete(space);
      }
      return null;
    }

    if (cmd === "message_store_drop") {
      const h = openHandles.get(space);
      if (h) {
        h.encKey?.fill(0);
        h.macKey?.fill(0);
        h.db.close();
        openHandles.delete(space);
      }
      rmSync(join(baseDir, space), { recursive: true, force: true });
      return null;
    }

    if (cmd === "message_store_open") {
      const wantSealed = args.sealed === true || typeof args.keyB64 === "string";
      const h = initHandle(space, wantSealed);
      if (typeof args.keyB64 === "string") unlockHandle(h, args.keyB64);
      if (args.markMigrated === true) {
        h.db.prepare("INSERT OR REPLACE INTO meta (name, value) VALUES ('migrated_from_legacy', 1)").run();
      }
      if (args.lock === true) {
        h.encKey?.fill(0);
        h.macKey?.fill(0);
        h.encKey = null;
        h.macKey = null;
      }
      const mig = h.db.prepare("SELECT value FROM meta WHERE name = 'migrated_from_legacy'").get() as { value: bigint | number } | undefined;
      const cnt = h.db.prepare("SELECT count(*) AS n FROM messages").get() as { n: bigint | number };
      return {
        migratedFromLegacy: mig !== undefined && Number(mig.value) === 1,
        sealed: h.sealed,
        locked: h.sealed && (!h.encKey || !h.macKey),
        messageCount: Number(cnt.n),
      };
    }

    if (cmd === "message_store_write") {
      const h = initHandle(space, false);
      if (args.deliveryUpdate) {
        ensureUnlocked(h);
        const u = args.deliveryUpdate as {
          linkId: string;
          id: string;
          delivery: StoredMessage["delivery"];
          deliveryError?: string;
          via?: StoredMessage["via"];
          resendUntil?: number | null;
          hasResendUntil?: boolean;
        };
        const lCol = linkCol(h, u.linkId);
        const iCol = idCol(h, u.linkId, u.id);
        const row = h.db.prepare("SELECT payload FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { payload: Uint8Array } | undefined;
        if (!row) return { added: false, count: 0 };
        const cur = decodeRow(h, lCol, iCol, row.payload);
        if (!cur.delivery || cur.delivery === "delivered") return { added: false, count: 0 };
        const next: StoredMessage = { ...cur, delivery: u.delivery, ...(u.via ? { via: u.via } : {}) };
        if (u.deliveryError !== undefined) next.deliveryError = u.deliveryError;
        else delete next.deliveryError;
        if (u.hasResendUntil) {
          if (typeof u.resendUntil === "number") next.resendUntil = u.resendUntil;
          else delete next.resendUntil;
        }
        writeMessages(h, [next]);
        return { added: true, count: 1 };
      }
      const list = (args.messages as StoredMessage[] | undefined) ?? [];
      if (args.onlyIfAbsent === true) {
        ensureUnlocked(h);
        const m = list[0]!;
        const exists = h.db
          .prepare("SELECT 1 FROM messages WHERE link_id = ? AND id = ?")
          .get(linkCol(h, m.linkId), idCol(h, m.linkId, m.id));
        if (exists) return { added: false, count: 0 };
        writeMessages(h, [m]);
        return { added: true, count: 1 };
      }
      writeMessages(h, list);
      return { added: list.length > 0, count: list.length };
    }

    if (cmd === "message_store_delete") {
      const h = initHandle(space, false);
      ensureUnlocked(h);
      const linkId = String(args.linkId);
      const lCol = linkCol(h, linkId);
      if (typeof args.messageId === "string") {
        const iCol = idCol(h, linkId, args.messageId);
        const found = h.db.prepare("SELECT rowid FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { rowid: bigint } | undefined;
        if (found) {
          if (!h.sealed) h.db.prepare("DELETE FROM messages_fts WHERE rowid = ?").run(found.rowid);
          h.db.prepare("DELETE FROM messages WHERE rowid = ?").run(found.rowid);
          const rem = h.db.prepare("SELECT count(*) AS n FROM messages WHERE link_id = ?").get(lCol) as { n: bigint | number };
          if (Number(rem.n) === 0) h.db.prepare("DELETE FROM chat_summaries WHERE link_id = ?").run(lCol);
          else h.db.prepare("UPDATE chat_summaries SET message_count = ? WHERE link_id = ?").run(Number(rem.n), lCol);
        }
      } else {
        if (!h.sealed) h.db.prepare("DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE link_id = ?)").run(lCol);
        h.db.prepare("DELETE FROM messages WHERE link_id = ?").run(lCol);
        h.db.prepare("DELETE FROM chat_summaries WHERE link_id = ?").run(lCol);
      }
      return null;
    }

    if (cmd === "message_store_query") {
      if (args.onlyIfExists === true && !openHandles.has(space) && !existsSync(dbPath(space))) {
        return null;
      }
      const h = initHandle(space, false);
      ensureUnlocked(h);
      const q = args.query as Record<string, unknown>;
      const op = String(q.op);
      const linkId = typeof q.linkId === "string" ? q.linkId : "";

      if (op === "hasMessage") {
        return h.db.prepare("SELECT 1 FROM messages WHERE link_id = ? AND id = ?").get(linkCol(h, linkId), idCol(h, linkId, String(q.id))) !== undefined;
      }
      if (op === "getMessage") {
        const lCol = linkCol(h, linkId);
        const iCol = idCol(h, linkId, String(q.id));
        const r = h.db.prepare("SELECT payload FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { payload: Uint8Array } | undefined;
        return r ? decodeRow(h, lCol, iCol, r.payload) : null;
      }
      if (op === "getMessagesById") {
        const lCol = linkCol(h, linkId);
        return (q.ids as string[]).map((id) => {
          const iCol = idCol(h, linkId, id);
          const r = h.db.prepare("SELECT payload FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { payload: Uint8Array } | undefined;
          return r ? decodeRow(h, lCol, iCol, r.payload) : null;
        });
      }
      if (op === "getMessages") return readMessagesForLink(h, linkId);
      if (op === "getAllChatSummaries") return allSummaries(h);
      if (op === "getChatSummary") return allSummaries(h).find((s) => s.linkId === linkId) ?? null;
      if (op === "getMessagePage") {
        const all = readMessagesForLink(h, linkId);
        const limit = Number(q.limit);
        const before = q.before as MessageCursor | undefined;
        const after = q.after as MessageCursor | undefined;
        const afterFilter = (m: StoredMessage): boolean =>
          !after || (after.id === undefined ? m.timestamp > after.timestamp : m.timestamp > after.timestamp || (m.timestamp === after.timestamp && m.id > after.id));
        const beforeFilter = (m: StoredMessage): boolean =>
          !before || (before.id === undefined ? m.timestamp < before.timestamp : m.timestamp < before.timestamp || (m.timestamp === before.timestamp && m.id < before.id));
        const windowRows = all.filter((m) => afterFilter(m) && beforeFilter(m));
        if (after) return { messages: windowRows.slice(0, limit), more: windowRows.length > limit } satisfies MessagePage;
        return { messages: windowRows.slice(-limit), more: windowRows.length > limit } satisfies MessagePage;
      }
      if (op === "findByFileId") {
        const lCol = linkCol(h, linkId);
        const fCol = optCol(h, `file:${linkId}`, q.fileId);
        const rows = h.db.prepare("SELECT id, payload FROM messages WHERE link_id = ? AND file_id = ?").all(lCol, fCol) as { id: string; payload: Uint8Array }[];
        return rows.map((r) => decodeRow(h, lCol, r.id, r.payload)).sort(sortAsc)[0] ?? null;
      }
      if (op === "findByPaymentId") {
        const lCol = linkCol(h, linkId);
        const pCol = optCol(h, `pay:${linkId}`, q.paymentId);
        const rows = h.db.prepare("SELECT id, payload FROM messages WHERE link_id = ? AND payment_id = ?").all(lCol, pCol) as { id: string; payload: Uint8Array }[];
        const decoded = rows.map((r) => decodeRow(h, lCol, r.id, r.payload)).sort(sortAsc);
        return (typeof q.sender === "string" ? decoded.find((m) => m.sender === q.sender) : decoded[0]) ?? null;
      }
      if (op === "findByWireId") {
        const sCol = scopeCol(h, linkId);
        const wCol = optCol(h, `wire:${linkId}`, q.wireId);
        const rows = h.db.prepare("SELECT link_id, id, payload FROM messages WHERE scope_id = ? AND wire_id = ?").all(sCol, wCol) as { link_id: string; id: string; payload: Uint8Array }[];
        return rows.map((r) => decodeRow(h, r.link_id, r.id, r.payload)).sort(sortAsc);
      }
      if (op === "findByReplyTo") {
        const lCol = linkCol(h, linkId);
        const rCol = optCol(h, `reply:${linkId}`, q.targetMessageId);
        const rows = h.db.prepare("SELECT id, payload FROM messages WHERE link_id = ? AND reply_to = ?").all(lCol, rCol) as { id: string; payload: Uint8Array }[];
        return rows.map((r) => decodeRow(h, lCol, r.id, r.payload)).sort(sortAsc);
      }
      if (op === "getCardMessages") {
        const kinds = ["task", "routine", "usage"].map((k) => optCol(h, "cardKind", k)!);
        const rows = h.db.prepare("SELECT link_id, id, payload FROM messages WHERE card_kind IN (?, ?, ?)").all(...kinds) as { link_id: string; id: string; payload: Uint8Array }[];
        return rows.map((r) => decodeRow(h, r.link_id, r.id, r.payload)).sort(sortAsc);
      }
      if (op === "getFileMessages") {
        const lCol = linkCol(h, linkId);
        const rows = h.db.prepare("SELECT id, payload FROM messages WHERE link_id = ? AND file_id IS NOT NULL").all(lCol) as { id: string; payload: Uint8Array }[];
        return rows.map((r) => decodeRow(h, lCol, r.id, r.payload)).sort(sortAsc);
      }
      if (op === "getFramedMessages") {
        const lCol = linkCol(h, linkId);
        const rows = h.db.prepare("SELECT id, payload FROM messages WHERE link_id = ? AND frame_t IS NOT NULL").all(lCol) as { id: string; payload: Uint8Array }[];
        return rows.map((r) => decodeRow(h, lCol, r.id, r.payload)).sort(sortAsc);
      }
      // The Rust store answers from its trigger-fed `escrow_block_rows` (tested against whole-chat reads in
      // message_store.rs); the same rows, without counting as a whole-chat read here.
      if (op === "getEscrowBlockMessages") return readMessagesForLink(h, linkId).filter(carriesEscrowBlock);
      if (op === "getMessageSummary") {
        const all = readMessagesForLink(h, linkId);
        const needMention = typeof q.needMention === "boolean" ? q.needMention : linkId.startsWith("group:");
        const skipId = typeof q.skipId === "string" ? q.skipId : undefined;
        const scanLimit = typeof q.scanLimit === "number" ? q.scanLimit : 256;
        let newestRow: StoredMessage | undefined;
        let lastMessage: StoredMessage | undefined;
        let lastPeerMessage: StoredMessage | undefined;
        let lastMentionMessage: StoredMessage | undefined;
        let scanned = 0;
        let truncated = false;
        const done = () =>
          newestRow !== undefined && lastMessage !== undefined && lastPeerMessage !== undefined && (!needMention || lastMentionMessage !== undefined);
        for (let i = all.length - 1; i >= 0; i--) {
          const row = all[i]!;
          if (skipId !== undefined && row.id === skipId) continue;
          if (done()) break;
          if (scanned >= scanLimit) {
            truncated = true;
            break;
          }
          scanned++;
          newestRow ??= row;
          if (!row.event && !row.groupPay) {
            lastMessage ??= row;
            if (row.sender !== "me") lastPeerMessage ??= row;
          }
          if (needMention && row.mentioned && !row.mentionedByEdit) lastMentionMessage ??= row;
        }
        return {
          linkId,
          ...(newestRow ? { newestRow } : {}),
          ...(lastMessage ? { lastMessage } : {}),
          ...(lastPeerMessage ? { lastPeerMessage } : {}),
          ...(lastMentionMessage ? { lastMentionMessage } : {}),
          truncated,
        } satisfies ChatMessageSummary;
      }
      if (op === "searchMessages") {
        const norm = normalizeSearchQuery(String(q.query));
        const limit = Number(q.limit);
        const maxScan = typeof q.maxScan === "number" ? q.maxScan : undefined;
        const cursor = q.cursor as MessageSearchCursor | undefined;
        if (!norm) return { messages: [] } satisfies MessageSearchPage;
        const scopes = typeof q.linkId === "string"
          ? cursor && cursor.linkId !== q.linkId ? [] : [q.linkId]
          : Array.isArray(q.linkIds)
            ? (() => {
                const uniq = [...new Set(q.linkIds as string[])];
                if (!cursor) return uniq;
                const idx = uniq.indexOf(cursor.linkId);
                return idx < 0 ? [] : uniq.slice(idx);
              })()
            : allSummaries(h).map((s) => s.linkId).filter((id) => !cursor || id >= cursor.linkId);

        if (!h.sealed && [...norm].length >= 3) {
          const phrase = `"${norm.replaceAll('"', '""')}"`;
          const probe = h.db
            .prepare(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT ${FTS_PROBE_LIMIT}`)
            .all(`body : ${phrase}`) as { rowid: bigint }[];
          if (!probe.length) return { messages: [] };
        }

        const matches: StoredMessage[] = [];
        let scanned = 0;
        let lastInspected: MessageSearchCursor | undefined;
        let stopped = false;
        outer: for (let at = 0; at < scopes.length; at++) {
          const scope = scopes[at]!;
          const bound = cursor && at === 0 && cursor.linkId === scope ? cursor : undefined;
          const desc = readMessagesForLink(h, scope).reverse();
          for (const row of desc) {
            if (bound && (row.timestamp > bound.timestamp || (row.timestamp === bound.timestamp && row.id >= bound.id))) continue;
            if (matches.length >= limit || (maxScan !== undefined && scanned >= maxScan)) {
              stopped = true;
              break outer;
            }
            scanned++;
            lastInspected = { linkId: scope, timestamp: row.timestamp, id: row.id };
            // Rust's `searchable_message_texts` has no escrow rule: a hidden escrow protocol line matches by its words.
            const { escrowProtocol: _escrowProtocol, ...words } = row;
            if (messageMatchesSearch(words, norm)) matches.push(row);
          }
        }
        return stopped && lastInspected ? { messages: matches, nextCursor: lastInspected, scanned } : { messages: matches, scanned };
      }
      if (op === "searchChats") {
        const norm = normalizeSearchQuery(String(q.query));
        const linkIds = (q.linkIds as string[] | undefined) ?? [];
        if (!norm || !linkIds.length) return [];
        if (!h.sealed && [...norm].length >= 3) {
          const phrase = `"${norm.replaceAll('"', '""')}"`;
          const probe = h.db
            .prepare(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT ${FTS_PROBE_LIMIT}`)
            .all(`body : ${phrase}`) as { rowid: bigint }[];
          if (!probe.length) return [];
        }
        const hits = new Set<string>();
        for (const scope of new Set(linkIds)) {
          const matched = readMessagesForLink(h, scope).some((row) => {
            const { escrowProtocol: _escrowProtocol, ...words } = row;
            return messageMatchesSearch(words, norm);
          });
          if (matched) hits.add(scope);
        }
        return linkIds.filter((id) => hits.has(id));
      }
    }

    throw new Error(`Unexpected command ${cmd}`);
  };

  return {
    invoke,
    calls,
    dbPath,
    closeAll() {
      for (const h of openHandles.values()) {
        h.encKey?.fill(0);
        h.macKey?.fill(0);
        h.db.close();
      }
      openHandles.clear();
    },
  };
}

let seq = 0;
const msg = (linkId: string, patch: Partial<StoredMessage> = {}): StoredMessage => {
  const n = ++seq;
  return {
    linkId,
    id: `m${String(n).padStart(4, "0")}`,
    text: `message ${n}`,
    sender: "peer",
    timestamp: 1_700_000_000_000 + n,
    via: "datalink",
    ...patch,
  };
};

describeSqlite("DesktopSqliteStoragePort contract, migration, sealing and fallback", () => {
  let tempDir: string;
  let bridge: ReturnType<typeof createMockTauriSqliteBridge>;
  let idb: typeof import("../src/shared/idb");
  let dbModule: typeof import("../src/engine/db");
  let dataKey: typeof import("../src/engine/dataKey");
  let fileBytes: typeof import("../src/shared/fileBytes");
  let desktopSqlite: typeof import("../src/platform/desktopSqliteStorage");

  beforeEach(async () => {
    seq = 0;
    tempDir = join(tmpdir(), `ghostly-desktop-sqlite-ts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempDir, { recursive: true });
    bridge = createMockTauriSqliteBridge(tempDir);
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.resetModules();
    idb = await import("../src/shared/idb");
    dbModule = await import("../src/engine/db");
    dataKey = await import("../src/engine/dataKey");
    fileBytes = await import("../src/shared/fileBytes");
    desktopSqlite = await import("../src/platform/desktopSqliteStorage");
  });

  afterEach(() => {
    dataKey?.dropDataKey();
    bridge?.closeAll();
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("satisfies StoragePort CRUD, pagination, secondary index lookups, FTS5 search, delivery, patches, keepNewest and non-message delegation", async () => {
    const port = desktopSqlite.createDesktopSqliteStoragePort({ invoke: bridge.invoke });

    // Non-message stores continue delegating to idbStoragePort.
    const link: StoredLink = { id: "chat-1", seedB64: "s1", encKeyB64: "e1", peerPubKeyZ32: "p1", createdAt: 1 };
    const group = { id: "team", createdAt: 2 } as StoredGroup;
    await port.putLink(link);
    await port.putGroup(group);
    await port.putSettings({ nick: "Miguel" });
    expect((await port.getLinks()).map((l) => l.id)).toEqual(["chat-1"]);
    expect((await port.getGroups()).map((g) => g.id)).toEqual(["team"]);
    expect((await port.getSettings()).nick).toBe("Miguel");

    // CRUD & duplicate rejection.
    const f = msg("chat-1", {
      id: "me_file",
      sender: "me",
      timestamp: 10,
      text: "",
      file: { id: "chat-1-out-f1", name: "ＣＡＦＥ-spec.pdf", size: 42, mime: "application/pdf" },
    });
    const pPeer = msg("chat-1", { id: "peer_pay", sender: "peer", timestamp: 20, text: "21 sats", paymentId: "pay-1" });
    const pMe = msg("chat-1", {
      id: "me_pay",
      sender: "me",
      timestamp: 30,
      text: "21 sats",
      paymentId: "pay-1",
      delivery: "sending",
      resendUntil: 99_000,
    });
    const w = msg("chat-1", { id: "peer_wire", sender: "peer", timestamp: 40, text: "First **Café** hello", wireId: "wire-1" });
    const r = msg("chat-1", {
      id: "peer_reply",
      sender: "peer",
      timestamp: 50,
      text: "Quoting [cAfE](https://example.test/path)",
      wireId: "wire-2",
      replyTo: { id: "wire-1", snippet: "hello" },
    });
    const gFramed = msg("group:team", {
      id: "mem:0:1",
      timestamp: 60,
      text: "Cafe in team",
      mentioned: true,
      card: { kind: "task", id: "t-1", title: "Ship", status: "running" } as StoredMessage["card"],
      frame: { t: "group-msg", g: "team", e: 0, s: "mem", n: 1, ts: 60, nn: "n", c: "c", sig: "sig" },
    });

    expect(await port.addMessage(f)).toBe(true);
    expect(await port.addMessage(f)).toBe(false);
    for (const row of [pPeer, pMe, w, r, gFramed]) await port.putMessage(row);

    // WebView IndexedDB STORES.messages stays completely empty for new messages.
    const idbMsgCount = await idb.wrap((await idb.store(idb.STORES.messages, "readonly")).count());
    expect(idbMsgCount).toBe(0);

    expect(await port.hasMessage("chat-1", "peer_wire")).toBe(true);
    expect(await port.hasMessage("chat-1", "missing")).toBe(false);
    expect((await port.getMessage("chat-1", "peer_wire"))?.text).toBe("First **Café** hello");
    expect((await port.getMessagesById("chat-1", ["peer_reply", "missing", "me_file"])).map((m) => m?.id)).toEqual([
      "peer_reply",
      undefined,
      "me_file",
    ]);

    // Cursor pagination (before + after).
    const tail = await port.getMessagePage("chat-1", { limit: 2 });
    expect(tail.messages.map((m) => m.id)).toEqual(["peer_wire", "peer_reply"]);
    expect(tail.more).toBe(true);
    const mid = await port.getMessagePageAfter("chat-1", {
      limit: 2,
      after: { timestamp: 10, id: "me_file" },
      before: { timestamp: 50, id: "peer_reply" },
    });
    expect(mid.messages.map((m) => m.id)).toEqual(["peer_pay", "me_pay"]);
    expect(mid.more).toBe(true);

    // Indexed point lookups & resolving replyTo via patchMessages.
    expect((await port.findByFileId("chat-1", "chat-1-out-f1"))?.id).toBe("me_file");
    expect((await port.findByPaymentId("chat-1", "pay-1"))?.id).toBe("peer_pay");
    expect((await port.findByPaymentId("chat-1", "pay-1", { sender: "me" }))?.id).toBe("me_pay");
    expect((await port.findByWireId("chat-1", "wire-1")).map((m) => m.id)).toEqual(["peer_wire"]);
    expect(await port.findByReplyTo("chat-1", "peer_wire")).toEqual([]);

    const patched = await port.patchMessages("chat-1", ["peer_reply"], (m) => ({
      replyTo: { ...m.replyTo!, messageId: "peer_wire" },
    }));
    expect(patched).toHaveLength(1);
    expect((await port.findByReplyTo("chat-1", "peer_wire")).map((m) => m.id)).toEqual(["peer_reply"]);
    expect((await port.getCardMessages()).map((m) => m.id)).toEqual(["mem:0:1"]);
    expect((await port.getFileMessages("chat-1")).map((m) => m.id)).toEqual(["me_file"]);
    expect((await port.getFramedMessages("group:team")).map((m) => m.id)).toEqual(["mem:0:1"]);

    // Delivery clears resendUntil when passed `{ resendUntil: undefined }` and respects terminal `delivered`.
    await port.updateDelivery("chat-1", "me_pay", "delivered", undefined, { via: "hold", resendUntil: undefined });
    await port.updateDelivery("chat-1", "me_pay", "failed", "too late");
    const afterDelivery = await port.getMessage("chat-1", "me_pay");
    expect(afterDelivery?.delivery).toBe("delivered");
    expect(afterDelivery?.via).toBe("hold");
    expect(afterDelivery?.resendUntil).toBeUndefined();

    // Summary & bounded search with maxScan + cursor.
    const summary = await port.getMessageSummary("group:team");
    expect(summary.lastMentionMessage?.id).toBe("mem:0:1");

    // System lines are skipped by search.
    await port.addMessage(msg("chat-1", { id: "join_1", timestamp: 5, text: "👋 Cafe joined", joinLine: true }));
    await port.addMessage(msg("chat-1", { id: "peer_1_refused", timestamp: 6, ...refusedRow({ amount: 21, reason: "Cafe refused" }) }));

    const found: string[] = [];
    let cursor: MessageSearchCursor | undefined;
    for (let step = 0; step < 10; step++) {
      const page = await port.searchMessages("  *cafe*  ", {
        linkIds: ["group:team", "chat-1"],
        limit: 1,
        maxScan: 2,
        cursor,
      });
      found.push(...page.messages.map((m) => `${m.linkId}/${m.id}`));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(found).toEqual(["group:team/mem:0:1", "chat-1/peer_reply", "chat-1/peer_wire", "chat-1/me_file"]);

    // keepNewest / takeNewest strips frames and invalidates on write.
    port.keepNewest(2);
    await port.getMessages("group:team");
    await port.getMessages("chat-1");
    await port.patchMessage("chat-1", "peer_wire", () => ({ forwarded: 1 }));
    const kept = port.takeNewest();
    expect(kept.has("chat-1")).toBe(false);
    expect(kept.get("group:team")?.messages[0]?.frame).toBeUndefined();

    // deleteLink and deleteGroup remove SQLite messages alongside IDB records.
    await port.deleteMessage("chat-1", "me_file");
    expect(await port.findByFileId("chat-1", "chat-1-out-f1")).toBeUndefined();
    await port.deleteLink("chat-1");
    expect(await port.getMessages("chat-1")).toEqual([]);
    await port.deleteGroup("team");
    expect(await port.getMessages("group:team")).toEqual([]);
  });

  it("leaves the escrow protocol lines a chat hides out of its search and its group's last, unread and mention marks", async () => {
    const port = desktopSqlite.createDesktopSqliteStoragePort({ invoke: bridge.invoke });
    const id = "esc_valid01abcde";
    const frame = { t: "escrow", v: 1, op: "escrow.cancel", id, ts: 1_760_000_000_000, by: "buyer" } as const;
    const line = formatPlsEscrowBlock(frame, `🚫 Cancelled Taproot escrow ${id}`);
    await port.addMessage(msg("group:team", { id: "peer_said", text: "see you tomorrow", mentioned: true }));
    await port.addMessage(msg("group:team", { id: "me_said", text: "cancelled the call", sender: "me" }));
    await port.addMessage(msg("group:team", { id: "peer_escrow", text: line, escrowProtocol: true, mentioned: true }));
    // The same line a contact sent with words of their own around it shows, so it is found and counts.
    await port.addMessage(msg("chat-1", { id: "peer_prose", text: `terms: cancelled, the escrow is off\n${line}`, escrowProtocol: true }));
    await port.addMessage(msg("chat-2", { id: "peer_escrow", text: line, escrowProtocol: true }));

    const found = async (query: string, options: { linkId?: string; limit: number; maxScan?: number }) => {
      const ids: string[] = [];
      let cursor: MessageSearchCursor | undefined;
      for (let step = 0; step < 20; step++) {
        const page = await port.searchMessages(query, { ...options, ...(cursor && { cursor }) });
        ids.push(...page.messages.map((m) => `${m.linkId}/${m.id}`));
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return ids;
    };
    expect(await found("cancelled", { limit: 10 })).toEqual(["chat-1/peer_prose", "group:team/me_said"]);
    expect(await found("taproot escrow", { limit: 10 })).toEqual(["chat-1/peer_prose"]);
    expect(await found(id, { linkId: "chat-2", limit: 1 })).toEqual([]);
    // Single-page calls refill `limit` past hidden escrow protocol lines without underfilling or returning empty.
    expect((await port.searchMessages("cancelled", { linkId: "group:team", limit: 1 })).messages.map((m) => m.id)).toEqual([
      "me_said",
    ]);
    expect((await port.searchMessages("cancelled", { limit: 2 })).messages.map((m) => `${m.linkId}/${m.id}`)).toEqual([
      "chat-1/peer_prose",
      "group:team/me_said",
    ]);
    expect(
      (await port.searchMessages("cancelled", { linkId: "group:team", limit: 1, maxScan: 50 })).messages.map((m) => m.id),
    ).toEqual(["me_said"]);
    // `maxScan: 1` still respects the 1-row scan budget on the first slice and reaches `me_said` on the next cursor step.
    const firstSlice = await port.searchMessages("cancelled", { linkId: "group:team", limit: 1, maxScan: 1 });
    expect(firstSlice.messages).toEqual([]);
    expect(firstSlice.nextCursor?.id).toBe("peer_escrow");
    expect(await found("cancelled", { linkId: "group:team", limit: 1, maxScan: 1 })).toEqual(["group:team/me_said"]);
    expect(await port.messageStore.searchChats(["chat-1", "chat-2", "group:team"], id)).toEqual(["chat-1"]);
    expect(await port.messageStore.searchChats(["group:team", "chat-2", "chat-1"], "cancelled")).toEqual([
      "group:team",
      "chat-1",
    ]);

    const summary = await port.getMessageSummary("group:team");
    expect(summary.newestRow?.id).toBe("peer_escrow");
    expect(summary.lastMessage?.id).toBe("me_said");
    expect(summary.lastPeerMessage?.id).toBe("peer_said");
    expect(summary.lastMentionMessage?.id).toBe("peer_said");
    expect(summary.truncated).toBe(false);
    // As the other stores read it: skipping a row, and stopping at the scan limit.
    expect(await port.getMessageSummary("group:team", { skipId: "me_said" })).toMatchObject({ lastMessage: { id: "peer_said" } });
    const short = await port.getMessageSummary("group:team", { scanLimit: 2 });
    expect([short.lastMessage?.id, short.lastPeerMessage?.id, short.truncated]).toEqual(["me_said", undefined, true]);
    expect((await port.getMessageSummary("chat-1")).lastPeerMessage?.id).toBe("peer_prose");
    const alone = await port.getMessageSummary("chat-2");
    expect([alone.newestRow?.id, alone.lastMessage, alone.lastPeerMessage]).toEqual(["peer_escrow", undefined, undefined]);
  });

  it("keeps one search call within maxScan rows when hidden escrow lines fill its pages", async () => {
    let scanned = 0;
    const port = desktopSqlite.createDesktopSqliteStoragePort({
      invoke: async (cmd, args) => {
        const out = await bridge.invoke(cmd, args);
        if ((args?.query as { op?: string } | undefined)?.op === "searchMessages") scanned += (out as { scanned: number }).scanned;
        return out;
      },
    });
    const id = "esc_valid01abcde";
    const line = formatPlsEscrowBlock(
      { t: "escrow", v: 1, op: "escrow.cancel", id, ts: 1_760_000_000_000, by: "buyer" },
      `🚫 Cancelled Taproot escrow ${id}`,
    );
    // Newest first: 30 rows that don't match, a hidden escrow line, 30 more, another hidden line, 30 more, then the answer.
    const rows = [msg("chat-1", { id: "me_said", text: "cancelled the call", sender: "me" })];
    for (const block of [0, 1, 2]) {
      for (let i = 0; i < 30; i++) rows.push(msg("chat-1", { id: `filler_${block}_${i}`, text: "see you" }));
      if (block < 2) rows.push(msg("chat-1", { id: `peer_escrow_${block}`, text: line, escrowProtocol: true }));
    }
    await port.messageStore.putMessages(rows);

    const page = await port.searchMessages("cancelled", { linkId: "chat-1", limit: 1, maxScan: 50 });
    expect(page.messages).toEqual([]);
    expect(scanned).toBe(50);
    // The rest is reached on the next cursor step, so results don't change.
    expect((await port.searchMessages("cancelled", { linkId: "chat-1", limit: 1, cursor: page.nextCursor! })).messages.map((m) => m.id)).toEqual([
      "me_said",
    ]);
  });
  it("migrates existing IndexedDB STORES.messages idempotently in batches on first boot and scrubs IDB once committed", async () => {
    // Seed 25 legacy messages directly into WebView IndexedDB before Desktop SQLite has ever opened.
    for (let i = 1; i <= 20; i++) {
      await dbModule.idbStoragePort.addMessage(
        msg("legacy-chat", { id: `leg_${String(i).padStart(2, "0")}`, timestamp: i * 100, text: `Legacy note ${i} café` }),
      );
    }
    for (let i = 1; i <= 5; i++) {
      await dbModule.idbStoragePort.addMessage(
        msg("group:legacy-grp", { id: `g_${i}`, timestamp: i * 50, text: `Group legacy ${i}` }),
      );
    }
    expect(await idb.wrap((await idb.store(idb.STORES.messages, "readonly")).count())).toBe(25);

    const port1 = desktopSqlite.createDesktopSqliteStoragePort({
      invoke: bridge.invoke,
      migrationBatchSize: 7,
    });
    const migratedChat = await port1.getMessages("legacy-chat");
    expect(migratedChat).toHaveLength(20);
    expect(migratedChat[0]?.id).toBe("leg_01");
    expect(migratedChat[19]?.id).toBe("leg_20");
    expect(await port1.getMessages("group:legacy-grp")).toHaveLength(5);
    expect((await port1.searchMessages("cafe", { linkId: "legacy-chat", limit: 5 })).messages).toHaveLength(5);

    // Migrated rows were scrubbed from WebView IndexedDB after SQLite committed `migrated_from_legacy = 1`.
    expect(await idb.wrap((await idb.store(idb.STORES.messages, "readonly")).count())).toBe(0);

    // Second boot is idempotent, writes no migration batches again, and preserves all rows.
    await port1.messageStore.close();
    bridge.calls.length = 0;
    const port2 = desktopSqlite.createDesktopSqliteStoragePort({ invoke: bridge.invoke });
    expect(await port2.getMessages("legacy-chat")).toHaveLength(20);
    expect(bridge.calls.filter((c) => c.cmd === "message_store_write")).toHaveLength(0);

    //Backup/handoff external reader returns all migrated SQLite messages when IDB STORES.messages is empty.
    const backedUp = await desktopSqlite.readDesktopSqliteMessagesIfPresent(bridge.invoke, "ghostly");
    expect(backedUp).toHaveLength(25);
    expect(await desktopSqlite.readDesktopSqliteMessagesIfPresent(bridge.invoke, "ghostly_unused")).toBeNull();
  });

  it("supports sealed/encrypted mode, locks automatically on dropDataKey, and wipes cleanly on clearProfileStores and dropFileSpace", async () => {
    idb.registerMessageSpaceDropper((space) => desktopSqlite.dropDesktopSqliteSpace(bridge.invoke, space));
    const key = new Uint8Array(32).fill(0x5a);
    const port = desktopSqlite.createDesktopSqliteStoragePort({
      invoke: bridge.invoke,
      sealed: true,
      key,
    });

    await port.addMessage(msg("vault-chat", { id: "v1", timestamp: 100, text: "encrypted desktop message" }));
    expect((await port.getMessage("vault-chat", "v1"))?.text).toBe("encrypted desktop message");

    // Dropping the profile data key locks the SQLite store; reads fail until unlocked again.
    const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    dataKey.setDataKey(cryptoKey);
    dataKey.dropDataKey();
    await new Promise((r) => setTimeout(r, 10));
    await expect(port.getMessages("vault-chat")).rejects.toThrow(LOCKED_ERROR);

    await port.messageStore.unlock(key);
    expect(await port.getMessages("vault-chat")).toHaveLength(1);

    // Clear all data (`clearProfileStores`) wipes the profile's SQLite directory on disk.
    expect(existsSync(bridge.dbPath("ghostly"))).toBe(true);
    await idb.clearProfileStores();
    expect(existsSync(bridge.dbPath("ghostly"))).toBe(false);

    // Secondary profile deletion (`dropFileSpace`) wipes that profile's SQLite directory too.
    const otherPort = desktopSqlite.createDesktopSqliteStoragePort({
      invoke: bridge.invoke,
      space: "ghostly_work",
    });
    await otherPort.addMessage(msg("w-chat", { id: "w1", timestamp: 1, text: "work" }));
    expect(existsSync(bridge.dbPath("ghostly_work"))).toBe(true);
    await fileBytes.dropFileSpace("ghostly_work");
    expect(existsSync(bridge.dbPath("ghostly_work"))).toBe(false);
  });

  it("lists escrows and market listings of every chat and group from the store's escrow index, reading none of them whole", async () => {
    const { EscrowOps } = await import("../src/engine/escrowOps");
    const port = desktopSqlite.createDesktopSqliteStoragePort({ invoke: bridge.invoke });
    const seller = createIdentity().pubKeyZ32;
    const chats = Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`c_${n}`, createIdentity().pubKeyZ32]));
    chats.c_seller = seller;
    for (const scope of ["group:desk", ...Object.keys(chats)]) {
      for (let i = 0; i < 40; i++) {
        await port.putMessage(
          msg(scope, { id: `f_${scope}_${i}`, timestamp: 1_000 + i, text: i % 7 ? `message ${i}` : `pls-escrow and pls-market, no block ${i}` }),
        );
      }
    }
    const listing = signPlsMarketListing(randomBytes(32), {
      kind: PLS_MARKET_KIND, id: "pls-1to1", listingType: "offer", title: "Private offer", summary: "", description: "", priceSats: 7_000,
      status: "active", ghostlyPeer: seller, createdAt: Math.floor(Date.now() / 1000),
    });
    await port.putMessage(msg("c_seller", { id: "l_1to1", timestamp: 2_000, text: `🛒 Listing\n${formatPlsMarketBlock(listing)}` }));
    await port.putMessage(msg("group:desk", { id: "card", timestamp: 2_001, text: "", card: { kind: "escrow", id: "esc_gone" } as StoredMessage["card"] }));
    const links = new Map(Object.entries(chats).map(([id, peer]) => [id, { stored: { id, peerPubKeyZ32: peer, label: id } }]));
    const node = {
      options: {}, settings: { online: true, nick: "watcher", relays: [], mints: [] }, networkOn: true, links,
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: { view: () => undefined, views: () => [{ id: "desk", members: [] }] },
      storage: port, metaChanged: () => {},
    };
    const ops = new EscrowOps(node as unknown as GhostlyNode);
    bridge.calls.length = 0;
    try {
      expect(await ops.escrowList()).toEqual([]);
      expect((await ops.escrowMarketList()).map((l) => l.id)).toEqual(["pls-1to1"]);
      await expect(ops.escrowStatus({ id: "esc_notheld0000" })).rejects.toThrow(/not found/);
    } finally {
      ops.stop();
    }
    const queryOps = bridge.calls.filter((c) => c.cmd === "message_store_query").map((c) => (c.args?.query as { op: string }).op);
    expect(queryOps).not.toContain("getMessages");
    expect(queryOps.filter((op) => op === "getEscrowBlockMessages").length).toBeGreaterThanOrEqual(8);
    expect((await port.getEscrowBlockMessages!("c_seller")).map((m) => m.id)).toEqual(["l_1to1"]);
    expect((await port.getEscrowBlockMessages!("group:desk")).map((m) => m.id)).toEqual(["card"]);
  });

  it("answers getEscrowBlockMessages from the whole chat outside Tauri Desktop", async () => {
    const stubTauri = await import("../src/platform/tauri");
    const browserFallback = desktopSqlite.createDesktopSqliteStoragePort({ invoke: stubTauri.invoke });
    for (const row of [
      msg("web-chat", { id: "a", timestamp: 2, text: "```pls-market\n{}\n```" }),
      msg("web-chat", { id: "b", timestamp: 1, text: "plain" }),
      msg("web-chat", { id: "c", timestamp: 0, text: "", card: { kind: "escrow", id: "esc_x" } as StoredMessage["card"] }),
    ]) {
      await browserFallback.putMessage(row);
    }
    expect((await browserFallback.getEscrowBlockMessages!("web-chat")).map((m) => m.id)).toEqual(["c", "a"]);
    expect(browserFallback.messageStore.usingFallback).toBe(true);
  });

  it("falls back cleanly to idbStoragePort outside Tauri Desktop without masking real SQLite errors", async () => {
    const stubTauri = await import("../src/platform/tauri");
    const browserFallback = desktopSqlite.createDesktopSqliteStoragePort({
      invoke: stubTauri.invoke,
    });
    await browserFallback.addMessage(msg("web-chat", { id: "w1", timestamp: 10, text: "stored in idb" }));
    const hiddenId = "esc_fallback01ab";
    const hiddenLine = formatPlsEscrowBlock(
      { t: "escrow", v: 1, op: "escrow.cancel", id: hiddenId, ts: 1_760_000_000_000, by: "buyer" },
      `🚫 Cancelled Taproot escrow ${hiddenId}`,
    );
    await browserFallback.addMessage(msg("escrow-chat", { id: "e1", timestamp: 20, text: hiddenLine, escrowProtocol: true }));
    expect(browserFallback.messageStore.usingFallback).toBe(true);
    expect((await browserFallback.getMessage("web-chat", "w1"))?.text).toBe("stored in idb");
    expect(await browserFallback.messageStore.searchChats(["escrow-chat", "web-chat"], "stored")).toEqual(["web-chat"]);
    expect(await browserFallback.messageStore.searchChats(["escrow-chat", "web-chat"], hiddenId)).toEqual([]);
    expect(await idb.wrap((await idb.store(idb.STORES.messages, "readonly")).count())).toBe(2);

    // Real errors (locked store, corrupt DB, disk full) are never masked by fallback.
    const failingPort = desktopSqlite.createDesktopSqliteStoragePort({
      invoke: async () => {
        throw new Error(LOCKED_ERROR);
      },
    });
    await expect(failingPort.getMessages("web-chat")).rejects.toThrow(LOCKED_ERROR);
    expect(failingPort.messageStore.usingFallback).toBe(false);
  });

  it("round-trips SavedMessages, profile backups, restores and device handoff bundles when WebView IndexedDB STORES.messages is empty", async () => {
    const entries = new Map<string, string>();
    const fakeLocalStorage = {
      get length() {
        return entries.size;
      },
      key: (i: number) => [...entries.keys()][i] ?? null,
      getItem: (k: string) => entries.get(k) ?? null,
      setItem: (k: string, v: string) => {
        entries.set(k, v);
      },
      removeItem: (k: string) => {
        entries.delete(k);
      },
    };
    vi.stubGlobal("localStorage", fakeLocalStorage);
    vi.stubGlobal("window", { dispatchEvent: vi.fn(), location: { hash: "", reload: vi.fn() } });

    const { SavedMessages } = await import("../src/engine/saved");
    const { memorySink } = await import("../src/backup/stream");
    const { setStorageProfile } = await import("../../../apps/ui/src/lib/storage");
    const { createProfileBackup, restoreProfileBackup, writeProfileBackup } = await import(
      "../../../apps/ui/src/lib/profileBackup"
    );

    setStorageProfile("");
    desktopSqlite.registerExternalMessagesReader((space) =>
      desktopSqlite.readDesktopSqliteMessagesIfPresent(bridge.invoke, space),
    );

    const port = desktopSqlite.createDesktopSqliteStoragePort({ invoke: bridge.invoke });
    await port.putLink({ id: "chat-bk", seedB64: "s1", encKeyB64: "e1", peerPubKeyZ32: "p1", createdAt: 1 });
    await port.putSettings({ nick: "Desktop Backup User" });
    await port.addMessage(msg("chat-bk", { id: "peer_b1", sender: "peer", timestamp: 100, text: "First SQLite-only msg" }));
    await port.addMessage(msg("chat-bk", { id: "me_b2", sender: "me", timestamp: 200, text: "Second SQLite-only msg" }));
    await port.addMessage(msg("group:team-bk", { id: "m:0:1", timestamp: 300, text: "Group SQLite-only msg" }));

    // Confirm WebView IndexedDB STORES.messages is completely empty.
    expect(await idb.wrap((await idb.store(idb.STORES.messages, "readonly")).count())).toBe(0);

    // SavedMessages resolves chat and group rows directly through StoragePort.getMessagesById.
    const saved = new SavedMessages(() => {}, port);
    expect(await saved.save({ linkId: "chat-bk", messageId: "b1" })).toEqual({ error: null });
    expect(await saved.save({ linkId: "group:team-bk", messageId: "m:0:1" })).toEqual({ error: null });
    expect((await saved.list()).map((s) => `${s.message.linkId}/${s.message.id}`)).toEqual([
      "group:team-bk/m:0:1",
      "chat-bk/peer_b1",
    ]);

    // Full unencrypted profile backup + restore carries all Desktop SQLite messages into the restored profile.
    const bundle = await createProfileBackup(null);
    const restored = await restoreProfileBackup(bundle);
    const restoredDb = await idb.wrap(indexedDB.open(`ghostly_${restored.id}`));
    try {
      const restoredMsgs = (await idb.wrap(
        restoredDb.transaction(idb.STORES.messages, "readonly").objectStore(idb.STORES.messages).getAll(),
      )) as StoredMessage[];
      expect(restoredMsgs.map((m) => `${m.linkId}/${m.id}`).sort()).toEqual([
        "chat-bk/me_b2",
        "chat-bk/peer_b1",
        "group:team-bk/m:0:1",
      ]);
    } finally {
      restoredDb.close();
    }

    // Device handoff bundle (`handoff: true`) also carries all Desktop SQLite messages.
    const handoffSink = memorySink();
    await writeProfileBackup(handoffSink, { passphrase: null, handoff: true });
    const handoffRestored = await restoreProfileBackup(handoffSink.bytes());
    const handoffDb = await idb.wrap(indexedDB.open(`ghostly_${handoffRestored.id}`));
    try {
      const handoffMsgs = (await idb.wrap(
        handoffDb.transaction(idb.STORES.messages, "readonly").objectStore(idb.STORES.messages).getAll(),
      )) as StoredMessage[];
      expect(handoffMsgs).toHaveLength(3);
    } finally {
      handoffDb.close();
    }
  });
});
