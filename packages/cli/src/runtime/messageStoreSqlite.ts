import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { deserialize, serialize } from "node:v8";
import { foldText } from "@ghostly/browser/shared/fold";
import { isSystemLine } from "@ghostly/browser/shared/systemLines";
import type { MessagePage, StoredMessage } from "@ghostly/browser/shared/types";
import { AFTER, keyBytes } from "./keyBytes";
import { loadSqlite } from "./rows";
import { rollback } from "./sqlTree";

/**
 * Native `node:sqlite` + FTS5 message and index store for CLI profiles:
 * - `(link_id, sort_ts, id)` composite index serves `getMessagePage` and `getMessagePageAfter` in O(log N + limit);
 * - partial secondary indexes serve `findByFileId`, `findByPaymentId`, `findByWireId`, `findByReplyTo`, `getCardMessages`,
 *   `getFileMessages`, and `getFramedMessages` without scanning chat history;
 * - `chat_summaries` keeps per-chat and per-group counts and newest timestamps in step with writes for O(1) boot reads;
 * - `messages_fts` (FTS5) indexes folded tokens on unsealed profiles, while sealed profiles keep `messages_fts` strictly
 *   empty, blind every lookup column with HMAC-SHA256, and encrypt row payloads and summary labels with AES-256-GCM.
 */

const SCHEMA_VERSION = 1, SEAL_VERSION = 1, IV_BYTES = 12, TAG_BYTES = 16, KEY_BYTES = 32;
const READ_MANY = 256, IMPORT_BATCH = 2_000;
const LOCKED_ERROR = "This profile is locked. Enter its passphrase first.";
const KEY_CHECK_NAME = "key_check", KEY_CHECK_AAD = "ghostly-msg-sqlite/key-check/v1";
const KEY_CHECK_VALUE = Buffer.from("ghostly-ok", "utf8");
const CARD_KINDS = ["task", "routine", "usage"] as const;
const MARKS = /[*_~|`[\]]/g, LINK = /\]\([^)\s]*\)/g;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const FTS_TOKENS = /[\p{L}\p{N}\p{Co}\p{So}]+/gu;
const SNAPSHOT = "snapshot.bin", JOURNAL = "journal.bin", ROWS = "rows.db";
const FOLLOWS = "__ghostly_journal__", SEQ = "__ghostly_entry__", BLOB = "__ghostlyBlob", RANGE = "__ghostlyRange";

export interface SqliteMessageStoreOptions {
  /** Seals row payloads and labels with AES-256-GCM, blinds lookup columns with HMAC-SHA256, and disables `messages_fts`. */
  sealed?: boolean;
  /** 32-byte profile master key for a sealed store; omit to open locked until `unlock(key)` is called. */
  key?: Uint8Array;
  /** SQLite busy timeout in milliseconds (default 5000). */
  busyTimeoutMs?: number;
}

export interface SearchMessagesOptions {
  limit?: number;
  direction?: "asc" | "desc";
  mode?: "tokens" | "phrase";
  before?: { timestamp: number; id?: string };
}

export interface ChatSummary {
  linkId: string;
  messageCount: number;
  fileCount: number;
  framedCount: number;
  waitingSendCount: number;
  cardDueCount: number;
  undeliveredCount: number;
  lastMessageAt: number;
  lastSaidAt: number;
  lastPeerAt: number;
  lastMentionAt: number;
}

export interface LegacyImportOptions { dbName?: string; batchSize?: number; force?: boolean }
export interface LegacyImportResult { imported: number; chats: number; skippedAlreadyMigrated: boolean; sourceFormat: 0 | 1 | 2 | 3 }

interface RowFlags {
  ts: number; hasFile: number; hasFrame: number; waitingSend: number; cardDue: number;
  undelivered: number; saidAt: number; peerAt: number; mentionAt: number;
}
interface SummaryRow {
  link_id: string; link_label: Uint8Array; message_count: number; file_count: number; framed_count: number;
  waiting_send_count: number; card_due_count: number; undelivered_count: number;
  last_message_at: number; last_said_at: number; last_peer_at: number; last_mention_at: number;
}
interface SummaryAcc {
  linkId: string; linkCol: string; dCount: number; dFile: number; dFrame: number; dWaiting: number;
  dCardDue: number; dUndelivered: number; maxMessageAt: number; maxSaidAt: number; maxPeerAt: number;
  maxMentionAt: number; recomputeTs: boolean;
}

const loose = (folded: string): string => folded.replace(MARKS, "");
const sortMessagesAsc = (a: StoredMessage, b: StoredMessage): number =>
  a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const sortMessagesDesc = (a: StoredMessage, b: StoredMessage): number => sortMessagesAsc(b, a);
const ftsLinkToken = (linkId: string): string => createHash("sha256").update(linkId).digest("hex").slice(0, 24);
const ftsSpaceCjk = (text: string): string => text.replace(CJK_CHAR, " $& ");

/** Folded text variants offered to search, matching `ChatTextSearch` (`engine/chatSearch.ts`). */
export function searchableMessageTexts(message: StoredMessage): string[] {
  if (message.paymentId || isSystemLine(message)) return [];
  if (message.file) return [loose(foldText(message.file.name))];
  if (!message.text) return [];
  const folded = foldText(message.text);
  const shown = loose(folded.replace(LINK, "]"));
  const withLinks = loose(folded);
  return shown === withLinks ? [shown] : [shown, withLinks];
}

function ftsBodyOf(message: StoredMessage): string {
  const parts = searchableMessageTexts(message);
  return parts.length ? ftsSpaceCjk(parts.join("\n")).trim() : "";
}

function ftsBodyMatch(foldedLooseQuery: string, mode: "tokens" | "phrase"): string | null {
  const tokens = ftsSpaceCjk(foldedLooseQuery).match(FTS_TOKENS);
  if (!tokens?.length) return null;
  if (mode === "phrase") {
    return tokens.length === 1 ? `"${tokens[0]}"*` : `${tokens.slice(0, -1).map((t) => `"${t}"`).join(" + ")} + "${tokens.at(-1)!}"*`;
  }
  return tokens.map((t) => `"${t}"*`).join(" AND ");
}

function rowFlags(m: StoredMessage): RowFlags {
  const ts = Number.isFinite(m.timestamp) ? m.timestamp : 0;
  const isSaid = !m.event && !m.groupPay;
  return {
    ts,
    hasFile: m.file !== undefined ? 1 : 0,
    hasFrame: m.frame !== undefined ? 1 : 0,
    waitingSend: m.sender === "me" && m.delivery === "waiting" && (!!m.file || !!m.paymentId) ? 1 : 0,
    cardDue: m.sender === "me" && (m.cardRestore === "due" || (m.cardRestore === undefined && m.buttonsRestore === "due")) ? 1 : 0,
    undelivered: m.sender === "me" && !!m.delivery && m.delivery !== "delivered" ? 1 : 0,
    saidAt: isSaid ? ts : 0,
    peerAt: isSaid && m.sender !== "me" ? ts : 0,
    mentionAt: m.mentioned && !m.mentionedByEdit ? ts : 0,
  };
}

function deriveSubkeys(masterKey: Uint8Array): { encKey: Buffer; macKey: Buffer } {
  if (!(masterKey instanceof Uint8Array) || masterKey.byteLength !== KEY_BYTES) {
    throw new Error(`Sealed SQLite message store requires a ${KEY_BYTES}-byte key`);
  }
  return {
    encKey: Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), Buffer.from("ghostly-msg-sqlite/enc/v1"), KEY_BYTES)),
    macKey: Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), Buffer.from("ghostly-msg-sqlite/mac/v1"), KEY_BYTES)),
  };
}

function sealBlob(encKey: Buffer, aad: string, plain: Uint8Array): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", encKey, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const out = Buffer.allocUnsafe(1 + IV_BYTES + TAG_BYTES + ct.length);
  out[0] = SEAL_VERSION;
  iv.copy(out, 1);
  cipher.getAuthTag().copy(out, 1 + IV_BYTES);
  ct.copy(out, 1 + IV_BYTES + TAG_BYTES);
  return out;
}

function openBlob(encKey: Buffer, aad: string, sealed: Uint8Array, failureMessage: string): Buffer {
  if (sealed.byteLength < 1 + IV_BYTES + TAG_BYTES || sealed[0] !== SEAL_VERSION) throw new Error(failureMessage);
  const buf = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  try {
    const decipher = createDecipheriv("aes-256-gcm", encKey, buf.subarray(1, 1 + IV_BYTES));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(buf.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(buf.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    throw new Error(failureMessage);
  }
}

function tightenFileModes(path: string): void {
  if (path === ":memory:") return;
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) try { chmodSync(file, 0o600); } catch { /* gone or unsupported */ }
  }
}

export async function openSqliteMessageStore(path: string, options: SqliteMessageStoreOptions = {}): Promise<SqliteMessageStore> {
  const sqlite = await loadSqlite();
  if (!sqlite) throw new Error(`SQLite message store requires Node 22.13 or newer (this is ${process.version})`);
  return openSqliteMessageStoreSync(sqlite, path, options);
}

export function openSqliteMessageStoreSync(
  sqlite: typeof import("node:sqlite"),
  path: string,
  options: SqliteMessageStoreOptions = {},
): SqliteMessageStore {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, "a", 0o600);
    try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  }
  const db = new sqlite.DatabaseSync(path);
  try {
    const busy = Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5_000));
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA busy_timeout = ${busy}`);
    tightenFileModes(path);
    return new SqliteMessageStore(db, path, options);
  } catch (error) {
    db.close();
    throw error;
  }
}

export class SqliteMessageStore {
  readonly sealed: boolean;
  private encKey: Buffer | null = null;
  private macKey: Buffer | null = null;
  private closed = false;
  private readonly statements = new Map<string, StatementSync>();

  constructor(readonly db: DatabaseSync, readonly path: string, options: SqliteMessageStoreOptions = {}) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS messages (
        rowid INTEGER PRIMARY KEY, link_id TEXT NOT NULL, scope_id TEXT NOT NULL, id TEXT NOT NULL,
        sort_ts REAL NOT NULL, sender TEXT, file_id TEXT, payment_id TEXT, wire_id TEXT,
        reply_to TEXT, reply_ref TEXT, card_kind TEXT, frame_t TEXT,
        waiting_send INTEGER NOT NULL DEFAULT 0, card_due INTEGER NOT NULL DEFAULT 0,
        payload BLOB NOT NULL, UNIQUE (link_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_link_time ON messages (link_id, sort_ts, id);
      CREATE INDEX IF NOT EXISTS idx_messages_link_file ON messages (link_id, file_id, sort_ts, id) WHERE file_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_link_payment ON messages (link_id, payment_id, sort_ts, id) WHERE payment_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_scope_wire ON messages (scope_id, wire_id, sort_ts, id) WHERE wire_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_link_reply ON messages (link_id, reply_to, sort_ts, id) WHERE reply_to IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_link_reply_ref ON messages (link_id, reply_ref, sort_ts, id) WHERE reply_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_card_kind ON messages (card_kind, sort_ts, id) WHERE card_kind IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_link_frame ON messages (link_id, frame_t, sort_ts, id) WHERE frame_t IS NOT NULL;
      CREATE TABLE IF NOT EXISTS chat_summaries (
        link_id TEXT PRIMARY KEY, link_label BLOB NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0, file_count INTEGER NOT NULL DEFAULT 0,
        framed_count INTEGER NOT NULL DEFAULT 0, waiting_send_count INTEGER NOT NULL DEFAULT 0,
        card_due_count INTEGER NOT NULL DEFAULT 0, undelivered_count INTEGER NOT NULL DEFAULT 0,
        last_message_at REAL NOT NULL DEFAULT 0, last_said_at REAL NOT NULL DEFAULT 0,
        last_peer_at REAL NOT NULL DEFAULT 0, last_mention_at REAL NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        link_token, body, tokenize = 'unicode61 remove_diacritics 2 categories ''L* N* Co So''',
        content = '', contentless_delete = 1
      );
    `);

    const storedVersion = this.getMetaNumber("schema_version");
    if (storedVersion !== undefined && storedVersion > SCHEMA_VERSION) {
      throw new Error(`This profile's SQLite message store is version ${storedVersion}; this build reads up to ${SCHEMA_VERSION}`);
    }
    const storedSealed = this.getMetaNumber("sealed");
    const wantSealed = options.sealed === true;
    if (storedSealed === 1 && !wantSealed) throw new Error("This profile's SQLite message store is sealed; open it with sealed: true");
    if (storedSealed === 0 && wantSealed) {
      const existing = Number((this.stmt("SELECT count(*) AS n FROM messages").get() as { n: number }).n);
      if (existing > 0) throw new Error("Cannot open a non-empty unsealed message store as sealed without migrating its rows");
    }
    this.sealed = wantSealed;
    this.setMeta("schema_version", SCHEMA_VERSION);
    this.setMeta("sealed", this.sealed ? 1 : 0);
    if (this.sealed) {
      if (this.ftsRowCount() > 0) db.exec("DELETE FROM messages_fts");
      if (options.key !== undefined) this.unlock(options.key);
    }
    tightenFileModes(path);
  }

  get locked(): boolean { return this.sealed && (this.encKey === null || this.macKey === null); }

  unlock(masterKey: Uint8Array): void {
    if (!this.sealed) return;
    const { encKey, macKey } = deriveSubkeys(masterKey);
    const checkRow = this.stmt("SELECT value FROM meta WHERE name = ?").get(KEY_CHECK_NAME) as { value: Uint8Array } | undefined;
    if (checkRow) {
      try {
        if (!openBlob(encKey, KEY_CHECK_AAD, checkRow.value, "Wrong profile key").equals(KEY_CHECK_VALUE)) throw new Error("Wrong profile key");
      } catch (error) {
        encKey.fill(0); macKey.fill(0);
        throw error;
      }
    } else {
      this.setMeta(KEY_CHECK_NAME, sealBlob(encKey, KEY_CHECK_AAD, KEY_CHECK_VALUE));
    }
    this.lock();
    this.encKey = encKey;
    this.macKey = macKey;
  }

  lock(): void {
    if (this.encKey) { this.encKey.fill(0); this.encKey = null; }
    if (this.macKey) { this.macKey.fill(0); this.macKey = null; }
  }

  ftsRowCount(): number { return Number((this.stmt("SELECT count(*) AS n FROM messages_fts").get() as { n: number }).n); }
  isMigratedFromLegacy(): boolean { return this.getMetaNumber("migrated_from_legacy") === 1; }
  markMigratedFromLegacy(): void { this.setMeta("migrated_from_legacy", 1); }
  asStoragePort(): SqliteStoragePort { return new SqliteStoragePort(this); }

  hasMessage(linkId: string, id: string): boolean {
    this.ensureReady();
    return this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND id = ?").get(this.linkCol(linkId), this.idCol(linkId, id)) !== undefined;
  }

  getMessage(linkId: string, id: string): StoredMessage | undefined {
    this.ensureReady();
    const lCol = this.linkCol(linkId), iCol = this.idCol(linkId, id);
    const row = this.stmt("SELECT payload FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { payload: Uint8Array } | undefined;
    return row ? this.decodeRow(lCol, iCol, row.payload) : undefined;
  }

  getMessagesById(linkId: string, ids: readonly string[]): (StoredMessage | undefined)[] {
    this.ensureReady();
    if (!ids.length) return [];
    const lCol = this.linkCol(linkId), out = new Array<StoredMessage | undefined>(ids.length);
    const positions = new Map<string, number[]>();
    ids.forEach((id, at) => {
      const iCol = this.idCol(linkId, id), list = positions.get(iCol);
      if (list) list.push(at); else positions.set(iCol, [at]);
    });
    const unique = [...positions.keys()];
    for (let at = 0; at < unique.length; at += READ_MANY) {
      const chunk = unique.slice(at, at + READ_MANY);
      const rows = this.stmt(`SELECT id, payload FROM messages WHERE link_id = ? AND id IN (${Array(chunk.length).fill("?").join(", ")})`)
        .all(lCol, ...chunk) as { id: string; payload: Uint8Array }[];
      for (const row of rows) {
        const decoded = this.decodeRow(lCol, row.id, row.payload);
        positions.get(row.id)!.forEach((slot, idx) => { out[slot] = idx === 0 ? decoded : structuredClone(decoded); });
      }
    }
    return out;
  }

  getMessages(linkId: string): StoredMessage[] {
    this.ensureReady();
    const lCol = this.linkCol(linkId);
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts ASC, id ASC").all(lCol) as { id: string; payload: Uint8Array }[];
    const messages = rows.map((row) => this.decodeRow(lCol, row.id, row.payload));
    return this.sealed ? messages.sort(sortMessagesAsc) : messages;
  }

  getMessagePage(linkId: string, { limit, before }: { limit: number; before?: { timestamp: number; id?: string } }): MessagePage {
    this.ensureReady();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
    const lCol = this.linkCol(linkId);
    if (this.sealed) return this.sealedMessagePage(lCol, limit, before);
    const want = limit + 1;
    const rows = (before === undefined
      ? this.stmt("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC, id DESC LIMIT ?").all(lCol, want)
      : before.id === undefined
        ? this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts < ? ORDER BY sort_ts DESC, id DESC LIMIT ?").all(lCol, before.timestamp, want)
        : this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND (sort_ts, id) < (?, ?) ORDER BY sort_ts DESC, id DESC LIMIT ?").all(lCol, before.timestamp, before.id, want)
    ) as { id: string; payload: Uint8Array }[];
    return { messages: rows.slice(0, limit).map((row) => this.decodeRow(lCol, row.id, row.payload)).reverse(), more: rows.length > limit };
  }

  getMessagePageAfter(
    linkId: string,
    { limit, before, after }: { limit: number; before?: { timestamp: number; id?: string }; after: { timestamp: number; id?: string } },
  ): MessagePage {
    this.ensureReady();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
    const upper = before?.timestamp ?? Infinity;
    if (after.timestamp > upper || (after.timestamp === upper && (after.id === undefined || before?.id === undefined || after.id >= before.id))) {
      return { messages: [], more: false };
    }
    const lCol = this.linkCol(linkId);
    if (this.sealed) return this.sealedMessagePageAfter(lCol, limit, after, before);
    const where = ["link_id = ?"], args: (string | number)[] = [lCol];
    if (after.id === undefined) { where.push("sort_ts > ?"); args.push(after.timestamp); }
    else { where.push("(sort_ts, id) > (?, ?)"); args.push(after.timestamp, after.id); }
    if (before !== undefined) {
      if (before.id === undefined) { where.push("sort_ts < ?"); args.push(before.timestamp); }
      else { where.push("(sort_ts, id) < (?, ?)"); args.push(before.timestamp, before.id); }
    }
    args.push(limit + 1);
    const rows = this.stmt(`SELECT id, payload FROM messages WHERE ${where.join(" AND ")} ORDER BY sort_ts ASC, id ASC LIMIT ?`).all(...args) as { id: string; payload: Uint8Array }[];
    return { messages: rows.slice(0, limit).map((row) => this.decodeRow(lCol, row.id, row.payload)), more: rows.length > limit };
  }

  findByFileId(linkId: string, fileId: string): StoredMessage | undefined {
    this.ensureReady();
    const lCol = this.linkCol(linkId), fCol = this.optTag(`file:${linkId}`, fileId)!;
    if (!this.sealed) {
      const row = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND file_id = ? ORDER BY sort_ts ASC, id ASC LIMIT 1").get(lCol, fCol) as { id: string; payload: Uint8Array } | undefined;
      return row ? this.decodeRow(lCol, row.id, row.payload) : undefined;
    }
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND file_id = ?").all(lCol, fCol) as { id: string; payload: Uint8Array }[];
    return rows.map((row) => this.decodeRow(lCol, row.id, row.payload)).sort(sortMessagesAsc)[0];
  }

  findByPaymentId(linkId: string, paymentId: string, options?: { sender?: "me" | "peer" }): StoredMessage | undefined {
    this.ensureReady();
    const lCol = this.linkCol(linkId), pCol = this.optTag(`pay:${linkId}`, paymentId)!;
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND payment_id = ? ORDER BY sort_ts ASC, id ASC").all(lCol, pCol) as { id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.decodeRow(lCol, row.id, row.payload));
    if (this.sealed) decoded.sort(sortMessagesAsc);
    return options?.sender ? decoded.find((m) => m.sender === options.sender) : decoded[0];
  }

  findByWireId(scopeId: string, wireId: string): StoredMessage[] {
    this.ensureReady();
    const sCol = this.scopeCol(scopeId), wCol = this.optTag(`wire:${scopeId}`, wireId)!;
    const rows = this.stmt("SELECT link_id, id, payload FROM messages WHERE scope_id = ? AND wire_id = ? ORDER BY sort_ts ASC, id ASC").all(sCol, wCol) as { link_id: string; id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.decodeRow(row.link_id, row.id, row.payload));
    return this.sealed ? decoded.sort(sortMessagesAsc) : decoded;
  }

  findByReplyTo(linkId: string, messageId: string): StoredMessage[] {
    this.ensureReady();
    const lCol = this.linkCol(linkId), rCol = this.optTag(`reply:${linkId}`, messageId)!;
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND reply_to = ? ORDER BY sort_ts ASC, id ASC").all(lCol, rCol) as { id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.decodeRow(lCol, row.id, row.payload));
    return this.sealed ? decoded.sort(sortMessagesAsc) : decoded;
  }

  findByReplyRef(linkId: string, replyRef: string): StoredMessage[] {
    this.ensureReady();
    const lCol = this.linkCol(linkId), rCol = this.optTag(`replyRef:${linkId}`, replyRef)!;
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND reply_ref = ? ORDER BY sort_ts ASC, id ASC").all(lCol, rCol) as { id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.decodeRow(lCol, row.id, row.payload));
    return this.sealed ? decoded.sort(sortMessagesAsc) : decoded;
  }

  getCardMessages(): StoredMessage[] {
    this.ensureReady();
    const kinds = CARD_KINDS.map((k) => this.optTag("cardKind", k)!);
    const rows = this.stmt("SELECT link_id, id, payload FROM messages WHERE card_kind IN (?, ?, ?) ORDER BY sort_ts ASC, id ASC").all(...kinds) as { link_id: string; id: string; payload: Uint8Array }[];
    return rows.map((row) => this.decodeRow(row.link_id, row.id, row.payload)).sort(sortMessagesAsc);
  }

  getFileMessages(linkId: string): StoredMessage[] {
    this.ensureReady();
    const lCol = this.linkCol(linkId);
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND file_id IS NOT NULL").all(lCol) as { id: string; payload: Uint8Array }[];
    return rows.map((row) => this.decodeRow(lCol, row.id, row.payload)).sort(sortMessagesAsc);
  }

  getFramedMessages(linkId: string): StoredMessage[] {
    this.ensureReady();
    const lCol = this.linkCol(linkId);
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND frame_t IS NOT NULL").all(lCol) as { id: string; payload: Uint8Array }[];
    return rows.map((row) => this.decodeRow(lCol, row.id, row.payload)).sort(sortMessagesAsc);
  }

  searchMessages(linkId: string | null, query: string, options: SearchMessagesOptions = {}): StoredMessage[] {
    this.ensureReady();
    const limit = Math.max(1, Math.trunc(options.limit ?? 100));
    const direction = options.direction ?? "desc", mode = options.mode ?? "tokens";
    const q = loose(foldText(query));
    if (!q) return [];
    const tokens = ftsSpaceCjk(q).match(FTS_TOKENS);
    if (!tokens?.length) return [];

    const matchesMessage = (m: StoredMessage): boolean => {
      if (options.before) {
        const { timestamp, id } = options.before;
        if (id === undefined ? m.timestamp >= timestamp : m.timestamp > timestamp || (m.timestamp === timestamp && m.id >= id)) return false;
      }
      const texts = searchableMessageTexts(m);
      if (!texts.length) return false;
      if (mode === "phrase") return texts.some((t) => t.includes(q));
      return texts.some((t) => {
        const hay = ftsSpaceCjk(t).match(FTS_TOKENS) ?? [];
        return tokens.every((tok) => hay.some((word) => word.startsWith(tok)));
      });
    };

    if (this.sealed) {
      const candidates = linkId !== null
        ? this.getMessages(linkId)
        : (this.stmt("SELECT link_id, id, payload FROM messages").all() as { link_id: string; id: string; payload: Uint8Array }[])
            .map((row) => this.decodeRow(row.link_id, row.id, row.payload));
      return candidates.filter(matchesMessage).sort(direction === "asc" ? sortMessagesAsc : sortMessagesDesc).slice(0, limit);
    }

    const bodyExpr = ftsBodyMatch(q, mode);
    if (!bodyExpr) return [];
    const matchExpr = linkId !== null ? `link_token:"${ftsLinkToken(linkId)}" AND body:(${bodyExpr})` : `body:(${bodyExpr})`;
    const order = direction === "asc" ? "ASC" : "DESC";

    if (mode === "tokens" && !options.before) {
      const rows = (linkId !== null
        ? this.stmt(`SELECT m.link_id, m.id, m.payload FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? AND m.link_id = ? ORDER BY m.sort_ts ${order}, m.id ${order} LIMIT ?`).all(matchExpr, linkId, limit)
        : this.stmt(`SELECT m.link_id, m.id, m.payload FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? ORDER BY m.sort_ts ${order}, m.id ${order} LIMIT ?`).all(matchExpr, limit)
      ) as { link_id: string; id: string; payload: Uint8Array }[];
      return rows.map((row) => this.decodeRow(row.link_id, row.id, row.payload));
    }

    const rows = (linkId !== null
      ? this.stmt(`SELECT m.link_id, m.id, m.payload FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? AND m.link_id = ? ORDER BY m.sort_ts ${order}, m.id ${order}`).all(matchExpr, linkId)
      : this.stmt(`SELECT m.link_id, m.id, m.payload FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? ORDER BY m.sort_ts ${order}, m.id ${order}`).all(matchExpr)
    ) as { link_id: string; id: string; payload: Uint8Array }[];
    const out: StoredMessage[] = [];
    for (const row of rows) {
      const msg = this.decodeRow(row.link_id, row.id, row.payload);
      if (matchesMessage(msg) && out.push(msg) >= limit) break;
    }
    return out;
  }

  /** Chats among `linkIds` with a message matching `query` (`ChatTextSearch.found` parity), in `linkIds` order. */
  searchChats(linkIds: readonly string[], query: string): string[] {
    this.ensureReady();
    if (!linkIds.length) return [];
    const q = loose(foldText(query));
    if (!q) return [];
    if (this.sealed) return linkIds.filter((linkId) => this.getMessages(linkId).some((m) => searchableMessageTexts(m).some((t) => t.includes(q))));
    const bodyExpr = ftsBodyMatch(q, "phrase");
    if (!bodyExpr) return [];
    const wanted = new Set(linkIds), hits = new Set<string>();
    const rows = this.stmt("SELECT m.link_id, m.id, m.payload FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?")
      .all(`body:(${bodyExpr})`) as { link_id: string; id: string; payload: Uint8Array }[];
    for (const row of rows) {
      if (!wanted.has(row.link_id) || hits.has(row.link_id)) continue;
      if (searchableMessageTexts(this.decodeRow(row.link_id, row.id, row.payload)).some((t) => t.includes(q))) hits.add(row.link_id);
      if (hits.size === wanted.size) break;
    }
    return linkIds.filter((id) => hits.has(id));
  }

  getChatSummary(linkId: string): ChatSummary | undefined {
    this.ensureReady();
    const row = this.stmt("SELECT * FROM chat_summaries WHERE link_id = ?").get(this.linkCol(linkId)) as SummaryRow | undefined;
    return row ? this.decodeSummary(row) : undefined;
  }

  getAllChatSummaries(): ChatSummary[] {
    this.ensureReady();
    const rows = this.stmt("SELECT * FROM chat_summaries").all() as unknown as SummaryRow[];
    return rows.map((row) => this.decodeSummary(row)).sort((a, b) => (a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0));
  }

  addMessage(message: StoredMessage): boolean {
    this.ensureReady();
    return this.inTx(() => {
      if (this.hasMessage(message.linkId, message.id)) return false;
      this.writeBatch([message]);
      return true;
    });
  }

  putMessage(message: StoredMessage): void { this.putMessages([message]); }

  putMessages(messages: readonly StoredMessage[]): void {
    this.ensureReady();
    if (messages.length) this.inTx(() => this.writeBatch(messages));
  }

  updateDelivery(
    linkId: string,
    id: string,
    delivery: NonNullable<StoredMessage["delivery"]>,
    deliveryError?: string,
    extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>,
  ): void {
    this.ensureReady();
    this.inTx(() => {
      const current = this.getMessage(linkId, id);
      if (!current?.delivery || current.delivery === "delivered") return;
      const same = current.delivery === delivery && current.deliveryError === deliveryError
        && Object.entries(extra ?? {}).every(([k, v]) => current[k as keyof StoredMessage] === v);
      if (!same) this.writeBatch([{ ...current, ...extra, delivery, deliveryError }]);
    });
  }

  patchMessage(linkId: string, id: string, change: (message: StoredMessage) => Partial<StoredMessage> | null): StoredMessage | undefined {
    this.ensureReady();
    return this.inTx(() => {
      const current = this.getMessage(linkId, id);
      const patch = current && change(current);
      if (!current || !patch) return undefined;
      const updated: StoredMessage = { ...current, ...patch, linkId: current.linkId, id: current.id };
      this.writeBatch([updated]);
      return structuredClone(updated);
    });
  }

  patchMessages(linkId: string, ids: readonly string[], change: (message: StoredMessage) => Partial<StoredMessage> | null): StoredMessage[] {
    this.ensureReady();
    if (!ids.length) return [];
    return this.inTx(() => {
      const updated: StoredMessage[] = [];
      for (const message of this.getMessagesById(linkId, ids)) {
        const patch = message && change(message);
        if (message && patch) updated.push({ ...message, ...patch, linkId: message.linkId, id: message.id });
      }
      if (updated.length) this.writeBatch(updated);
      return updated.map((m) => structuredClone(m));
    });
  }

  deleteMessage(linkId: string, messageId: string): void {
    this.ensureReady();
    this.inTx(() => {
      const lCol = this.linkCol(linkId), iCol = this.idCol(linkId, messageId);
      const found = this.stmt("SELECT rowid, payload FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { rowid: number | bigint; payload: Uint8Array } | undefined;
      if (!found) return;
      const rowid = Number(found.rowid), prev = this.decodeRow(lCol, iCol, found.payload);
      if (!this.sealed && ftsBodyOf(prev)) this.stmt("DELETE FROM messages_fts WHERE rowid = ?").run(rowid);
      this.stmt("DELETE FROM messages WHERE rowid = ?").run(rowid);
      this.applySummaryDelete(linkId, lCol, rowFlags(prev));
    });
  }

  deleteMessagesForLink(linkId: string): void {
    this.ensureReady();
    this.inTx(() => {
      const lCol = this.linkCol(linkId);
      if (!this.sealed) this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE link_id = ?)").run(lCol);
      this.stmt("DELETE FROM messages WHERE link_id = ?").run(lCol);
      this.stmt("DELETE FROM chat_summaries WHERE link_id = ?").run(lCol);
    });
  }

  sync(): void {
    const { busy } = this.stmt("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
    if (!busy || this.path === ":memory:" || !existsSync(`${this.path}-wal`)) return;
    const fd = openSync(`${this.path}-wal`, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  scrub(): void { this.db.exec("VACUUM"); this.sync(); }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lock();
    this.statements.clear();
    this.db.close();
  }

  private ensureReady(): void {
    if (this.closed) throw new Error("SQLite message store is closed");
    if (this.locked) throw new Error(LOCKED_ERROR);
  }

  private stmt(sql: string): StatementSync {
    let prepared = this.statements.get(sql);
    if (!prepared) this.statements.set(sql, (prepared = this.db.prepare(sql)));
    return prepared;
  }

  private inTx<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const out = work(); this.db.exec("COMMIT"); return out; } catch (error) { rollback(this.db); throw error; }
  }

  private getMetaNumber(name: string): number | undefined {
    const row = this.stmt("SELECT value FROM meta WHERE name = ?").get(name) as { value: number } | undefined;
    return row === undefined ? undefined : Number(row.value);
  }
  private setMeta(name: string, value: number | string | Uint8Array): void {
    this.stmt("INSERT OR REPLACE INTO meta (name, value) VALUES (?, ?)").run(name, value);
  }
  private tag(domain: string, value: string): string {
    return createHmac("sha256", this.macKey!).update(domain).update("\0").update(value).digest("base64url");
  }
  private linkCol(linkId: string): string { return this.sealed ? this.tag("link", linkId) : linkId; }
  private scopeCol(scopeId: string): string { return this.sealed ? this.tag("scope", scopeId) : scopeId; }
  private idCol(linkId: string, id: string): string { return this.sealed ? this.tag(`id:${linkId}`, id) : id; }
  private optTag(domain: string, value: string | undefined): string | null {
    return value === undefined ? null : this.sealed ? this.tag(domain, value) : value;
  }

  private encodeRow(linkCol: string, idCol: string, message: StoredMessage): Buffer {
    const raw = serialize(message);
    return this.sealed ? sealBlob(this.encKey!, `ghostly-msg-sqlite/row/v1\n${linkCol}\n${idCol}`, raw) : raw;
  }

  private decodeRow(linkCol: string, idCol: string, payload: Uint8Array): StoredMessage {
    if (!this.sealed) return deserialize(payload) as StoredMessage;
    const raw = openBlob(this.encKey!, `ghostly-msg-sqlite/row/v1\n${linkCol}\n${idCol}`, payload,
      "A sealed message row could not be opened: it was changed, or it belongs to another record");
    return deserialize(raw) as StoredMessage;
  }

  private encodeSummaryLabel(linkCol: string, linkId: string): Buffer {
    const plain = Buffer.from(linkId, "utf8");
    return this.sealed ? sealBlob(this.encKey!, `ghostly-msg-sqlite/summary/v1\n${linkCol}`, plain) : plain;
  }

  private decodeSummary(row: SummaryRow): ChatSummary {
    const linkId = this.sealed
      ? openBlob(this.encKey!, `ghostly-msg-sqlite/summary/v1\n${row.link_id}`, row.link_label, "A sealed chat summary could not be opened").toString("utf8")
      : Buffer.from(row.link_label).toString("utf8");
    return {
      linkId,
      messageCount: Number(row.message_count), fileCount: Number(row.file_count), framedCount: Number(row.framed_count),
      waitingSendCount: Number(row.waiting_send_count), cardDueCount: Number(row.card_due_count), undeliveredCount: Number(row.undelivered_count),
      lastMessageAt: Number(row.last_message_at), lastSaidAt: Number(row.last_said_at), lastPeerAt: Number(row.last_peer_at), lastMentionAt: Number(row.last_mention_at),
    };
  }

  private writeBatch(messages: readonly StoredMessage[]): void {
    const dedup = new Map<string, StoredMessage>();
    for (const m of messages) dedup.set(`${m.linkId.length}:${m.linkId}:${m.id}`, m);

    const findExisting = this.stmt("SELECT rowid, payload FROM messages WHERE link_id = ? AND id = ?");
    const insertRow = this.stmt(`INSERT INTO messages (link_id, scope_id, id, sort_ts, sender, file_id, payment_id, wire_id, reply_to, reply_ref, card_kind, frame_t, waiting_send, card_due, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const updateRow = this.stmt(`UPDATE messages SET scope_id = ?, sort_ts = ?, sender = ?, file_id = ?, payment_id = ?, wire_id = ?, reply_to = ?, reply_ref = ?, card_kind = ?, frame_t = ?, waiting_send = ?, card_due = ?, payload = ? WHERE rowid = ?`);
    const deleteFts = this.stmt("DELETE FROM messages_fts WHERE rowid = ?");
    const insertFts = this.stmt("INSERT INTO messages_fts (rowid, link_token, body) VALUES (?, ?, ?)");

    const summaries = new Map<string, SummaryAcc>();
    for (const message of dedup.values()) {
      const { linkId, id } = message;
      const lCol = this.linkCol(linkId), sCol = this.scopeCol(linkId), iCol = this.idCol(linkId, id);
      const flags = rowFlags(message), senderCol = this.sealed ? null : message.sender;
      const fileCol = this.optTag(`file:${linkId}`, message.file?.id);
      const payCol = this.optTag(`pay:${linkId}`, message.paymentId);
      const wireCol = this.optTag(`wire:${linkId}`, message.wireId);
      const replyCol = this.optTag(`reply:${linkId}`, message.replyTo?.messageId);
      const replyRefCol = this.optTag(`replyRef:${linkId}`, message.replyTo?.id);
      const cardCol = this.optTag("cardKind", message.card?.kind);
      const frameCol = this.optTag(`frame:${linkId}`, message.frame?.t);
      const payload = this.encodeRow(lCol, iCol, message);

      let acc = summaries.get(lCol);
      if (!acc) {
        acc = { linkId, linkCol: lCol, dCount: 0, dFile: 0, dFrame: 0, dWaiting: 0, dCardDue: 0, dUndelivered: 0, maxMessageAt: 0, maxSaidAt: 0, maxPeerAt: 0, maxMentionAt: 0, recomputeTs: false };
        summaries.set(lCol, acc);
      }

      const existing = findExisting.get(lCol, iCol) as { rowid: number | bigint; payload: Uint8Array } | undefined;
      if (!existing) {
        const res = insertRow.run(lCol, sCol, iCol, flags.ts, senderCol, fileCol, payCol, wireCol, replyCol, replyRefCol, cardCol, frameCol, flags.waitingSend, flags.cardDue, payload);
        if (!this.sealed) { const body = ftsBodyOf(message); if (body) insertFts.run(Number(res.lastInsertRowid), ftsLinkToken(linkId), body); }
        acc.dCount += 1; acc.dFile += flags.hasFile; acc.dFrame += flags.hasFrame;
        acc.dWaiting += flags.waitingSend; acc.dCardDue += flags.cardDue; acc.dUndelivered += flags.undelivered;
      } else {
        const rowid = Number(existing.rowid), prev = this.decodeRow(lCol, iCol, existing.payload), prevFlags = rowFlags(prev);
        updateRow.run(sCol, flags.ts, senderCol, fileCol, payCol, wireCol, replyCol, replyRefCol, cardCol, frameCol, flags.waitingSend, flags.cardDue, payload, rowid);
        if (!this.sealed) {
          const prevBody = ftsBodyOf(prev), nextBody = ftsBodyOf(message);
          if (prevBody !== nextBody) { if (prevBody) deleteFts.run(rowid); if (nextBody) insertFts.run(rowid, ftsLinkToken(linkId), nextBody); }
        }
        acc.dFile += flags.hasFile - prevFlags.hasFile; acc.dFrame += flags.hasFrame - prevFlags.hasFrame;
        acc.dWaiting += flags.waitingSend - prevFlags.waitingSend; acc.dCardDue += flags.cardDue - prevFlags.cardDue;
        acc.dUndelivered += flags.undelivered - prevFlags.undelivered;
        if (flags.ts < prevFlags.ts || flags.saidAt < prevFlags.saidAt || flags.peerAt < prevFlags.peerAt || flags.mentionAt < prevFlags.mentionAt) acc.recomputeTs = true;
      }
      if (flags.ts > acc.maxMessageAt) acc.maxMessageAt = flags.ts;
      if (flags.saidAt > acc.maxSaidAt) acc.maxSaidAt = flags.saidAt;
      if (flags.peerAt > acc.maxPeerAt) acc.maxPeerAt = flags.peerAt;
      if (flags.mentionAt > acc.maxMentionAt) acc.maxMentionAt = flags.mentionAt;
    }

    for (const acc of summaries.values()) this.flushSummaryAcc(acc);
  }

  private flushSummaryAcc(acc: SummaryAcc): void {
    const cur = this.stmt("SELECT * FROM chat_summaries WHERE link_id = ?").get(acc.linkCol) as SummaryRow | undefined;
    if (!cur) {
      const ts = acc.recomputeTs ? this.scanSummaryTimestamps(acc.linkCol) : {
        lastMessageAt: acc.maxMessageAt, lastSaidAt: acc.maxSaidAt, lastPeerAt: acc.maxPeerAt, lastMentionAt: acc.maxMentionAt,
      };
      this.stmt(`INSERT INTO chat_summaries (link_id, link_label, message_count, file_count, framed_count, waiting_send_count, card_due_count, undelivered_count, last_message_at, last_said_at, last_peer_at, last_mention_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(acc.linkCol, this.encodeSummaryLabel(acc.linkCol, acc.linkId), acc.dCount, acc.dFile, acc.dFrame, acc.dWaiting, acc.dCardDue, acc.dUndelivered, ts.lastMessageAt, ts.lastSaidAt, ts.lastPeerAt, ts.lastMentionAt);
      return;
    }
    const nextCount = Number(cur.message_count) + acc.dCount;
    if (nextCount <= 0) { this.stmt("DELETE FROM chat_summaries WHERE link_id = ?").run(acc.linkCol); return; }
    const ts = acc.recomputeTs ? this.scanSummaryTimestamps(acc.linkCol) : {
      lastMessageAt: Math.max(Number(cur.last_message_at), acc.maxMessageAt),
      lastSaidAt: Math.max(Number(cur.last_said_at), acc.maxSaidAt),
      lastPeerAt: Math.max(Number(cur.last_peer_at), acc.maxPeerAt),
      lastMentionAt: Math.max(Number(cur.last_mention_at), acc.maxMentionAt),
    };
    this.stmt(`UPDATE chat_summaries SET message_count = ?, file_count = ?, framed_count = ?, waiting_send_count = ?, card_due_count = ?, undelivered_count = ?, last_message_at = ?, last_said_at = ?, last_peer_at = ?, last_mention_at = ? WHERE link_id = ?`)
      .run(nextCount, Math.max(0, Number(cur.file_count) + acc.dFile), Math.max(0, Number(cur.framed_count) + acc.dFrame), Math.max(0, Number(cur.waiting_send_count) + acc.dWaiting), Math.max(0, Number(cur.card_due_count) + acc.dCardDue), Math.max(0, Number(cur.undelivered_count) + acc.dUndelivered), ts.lastMessageAt, ts.lastSaidAt, ts.lastPeerAt, ts.lastMentionAt, acc.linkCol);
  }

  private applySummaryDelete(linkId: string, linkCol: string, prev: RowFlags): void {
    const cur = this.stmt("SELECT * FROM chat_summaries WHERE link_id = ?").get(linkCol) as SummaryRow | undefined;
    if (!cur) return;
    if (Number(cur.message_count) <= 1) { this.stmt("DELETE FROM chat_summaries WHERE link_id = ?").run(linkCol); return; }
    const recomputeTs = prev.ts >= Number(cur.last_message_at) || (prev.saidAt > 0 && prev.saidAt >= Number(cur.last_said_at))
      || (prev.peerAt > 0 && prev.peerAt >= Number(cur.last_peer_at)) || (prev.mentionAt > 0 && prev.mentionAt >= Number(cur.last_mention_at));
    this.flushSummaryAcc({
      linkId, linkCol, dCount: -1, dFile: -prev.hasFile, dFrame: -prev.hasFrame, dWaiting: -prev.waitingSend,
      dCardDue: -prev.cardDue, dUndelivered: -prev.undelivered, maxMessageAt: 0, maxSaidAt: 0, maxPeerAt: 0, maxMentionAt: 0, recomputeTs,
    });
  }

  private scanSummaryTimestamps(linkCol: string): { lastMessageAt: number; lastSaidAt: number; lastPeerAt: number; lastMentionAt: number } {
    let lastMessageAt: number | undefined, lastSaidAt: number | undefined, lastPeerAt: number | undefined, lastMentionAt: number | undefined;
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC, id DESC").all(linkCol) as { id: string; payload: Uint8Array }[];
    for (const row of rows) {
      const f = rowFlags(this.decodeRow(linkCol, row.id, row.payload));
      lastMessageAt ??= f.ts;
      if (f.saidAt > 0) lastSaidAt ??= f.saidAt;
      if (f.peerAt > 0) lastPeerAt ??= f.peerAt;
      if (f.mentionAt > 0) lastMentionAt ??= f.mentionAt;
      if (lastMessageAt !== undefined && lastSaidAt !== undefined && lastPeerAt !== undefined && lastMentionAt !== undefined) break;
    }
    return { lastMessageAt: lastMessageAt ?? 0, lastSaidAt: lastSaidAt ?? 0, lastPeerAt: lastPeerAt ?? 0, lastMentionAt: lastMentionAt ?? 0 };
  }

  private sealedMessagePage(linkCol: string, limit: number, before?: { timestamp: number; id?: string }): MessagePage {
    const collected: StoredMessage[] = [];
    if (before?.id !== undefined) {
      const beforeId = before.id;
      const ties = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, before.timestamp) as { id: string; payload: Uint8Array }[];
      collected.push(...ties.map((r) => this.decodeRow(linkCol, r.id, r.payload)).filter((m) => m.id < beforeId).sort(sortMessagesDesc));
      if (collected.length > limit) return { messages: collected.slice(0, limit).reverse(), more: true };
    }
    const need = limit + 1 - collected.length;
    const below = (before === undefined
      ? this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC LIMIT ?").all(linkCol, need)
      : this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? AND sort_ts < ? ORDER BY sort_ts DESC LIMIT ?").all(linkCol, before.timestamp, need)
    ) as { sort_ts: number; id: string; payload: Uint8Array }[];
    if (!below.length) return { messages: collected.slice(0, limit).reverse(), more: false };
    const cutTs = Number(below.at(-1)!.sort_ts);
    const aboveCut = below.filter((r) => Number(r.sort_ts) > cutTs).map((r) => this.decodeRow(linkCol, r.id, r.payload)).sort(sortMessagesDesc);
    const atCut = (this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, cutTs) as { id: string; payload: Uint8Array }[])
      .map((r) => this.decodeRow(linkCol, r.id, r.payload)).sort(sortMessagesDesc);
    const merged = [...collected, ...aboveCut, ...atCut];
    const more = merged.length > limit || this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND sort_ts < ? LIMIT 1").get(linkCol, cutTs) !== undefined;
    return { messages: merged.slice(0, limit).reverse(), more };
  }

  private sealedMessagePageAfter(
    linkCol: string,
    limit: number,
    after: { timestamp: number; id?: string },
    before?: { timestamp: number; id?: string },
  ): MessagePage {
    const withinBefore = (m: StoredMessage): boolean =>
      before === undefined || (before.id === undefined ? m.timestamp < before.timestamp : m.timestamp < before.timestamp || (m.timestamp === before.timestamp && m.id < before.id));
    const collected: StoredMessage[] = [];
    if (after.id !== undefined) {
      const afterId = after.id;
      const ties = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, after.timestamp) as { id: string; payload: Uint8Array }[];
      collected.push(...ties.map((r) => this.decodeRow(linkCol, r.id, r.payload)).filter((m) => m.id > afterId && withinBefore(m)).sort(sortMessagesAsc));
      if (collected.length > limit) return { messages: collected.slice(0, limit), more: true };
    }
    const need = limit + 1 - collected.length;
    const belowRows = (before === undefined
      ? this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? AND sort_ts > ? ORDER BY sort_ts ASC LIMIT ?").all(linkCol, after.timestamp, need)
      : before.id === undefined
        ? this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? AND sort_ts > ? AND sort_ts < ? ORDER BY sort_ts ASC LIMIT ?").all(linkCol, after.timestamp, before.timestamp, need)
        : this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? AND sort_ts > ? AND sort_ts <= ? ORDER BY sort_ts ASC LIMIT ?").all(linkCol, after.timestamp, before.timestamp, need)
    ) as { sort_ts: number; id: string; payload: Uint8Array }[];
    if (!belowRows.length) return { messages: collected.slice(0, limit), more: false };
    const cutTs = Number(belowRows.at(-1)!.sort_ts);
    const beforeCut = belowRows.filter((r) => Number(r.sort_ts) < cutTs).map((r) => this.decodeRow(linkCol, r.id, r.payload)).sort(sortMessagesAsc);
    const atCut = (this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, cutTs) as { id: string; payload: Uint8Array }[])
      .map((r) => this.decodeRow(linkCol, r.id, r.payload)).filter(withinBefore).sort(sortMessagesAsc);
    const merged = [...collected, ...beforeCut, ...atCut];
    const hasMoreAbove = before === undefined
      ? this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND sort_ts > ? LIMIT 1").get(linkCol, cutTs) !== undefined
      : this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND sort_ts > ? AND sort_ts < ? LIMIT 1").get(linkCol, cutTs, before.timestamp) !== undefined
        || (before.id !== undefined && cutTs < before.timestamp && (this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, before.timestamp) as { id: string; payload: Uint8Array }[])
          .some((r) => withinBefore(this.decodeRow(linkCol, r.id, r.payload))));
    return { messages: merged.slice(0, limit), more: merged.length > limit || hasMoreAbove };
  }
}

/** Async `StoragePort`-compatible message adapter backed by `SqliteMessageStore`. */
export class SqliteStoragePort {
  constructor(readonly store: SqliteMessageStore) {}
  async getMessages(linkId: string): Promise<StoredMessage[]> { return this.store.getMessages(linkId); }
  async hasMessage(linkId: string, id: string): Promise<boolean> { return this.store.hasMessage(linkId, id); }
  async getMessage(linkId: string, id: string): Promise<StoredMessage | undefined> { return this.store.getMessage(linkId, id); }
  async getMessagesById(linkId: string, ids: readonly string[]): Promise<(StoredMessage | undefined)[]> { return this.store.getMessagesById(linkId, ids); }
  async getMessagePage(linkId: string, options: { limit: number; before?: { timestamp: number; id?: string } }): Promise<MessagePage> { return this.store.getMessagePage(linkId, options); }
  async getMessagePageAfter(linkId: string, options: { limit: number; before?: { timestamp: number; id?: string }; after: { timestamp: number; id?: string } }): Promise<MessagePage> { return this.store.getMessagePageAfter(linkId, options); }
  async getCardMessages(): Promise<StoredMessage[]> { return this.store.getCardMessages(); }
  async getFileMessages(linkId: string): Promise<StoredMessage[]> { return this.store.getFileMessages(linkId); }
  async getFramedMessages(linkId: string): Promise<StoredMessage[]> { return this.store.getFramedMessages(linkId); }
  async findByFileId(linkId: string, fileId: string): Promise<StoredMessage | undefined> { return this.store.findByFileId(linkId, fileId); }
  async findByPaymentId(linkId: string, paymentId: string, options?: { sender?: "me" | "peer" }): Promise<StoredMessage | undefined> { return this.store.findByPaymentId(linkId, paymentId, options); }
  async findByWireId(scopeId: string, wireId: string): Promise<StoredMessage[]> { return this.store.findByWireId(scopeId, wireId); }
  async findByReplyTo(linkId: string, messageId: string): Promise<StoredMessage[]> { return this.store.findByReplyTo(linkId, messageId); }
  async searchMessages(linkId: string | null, query: string, options?: SearchMessagesOptions): Promise<StoredMessage[]> { return this.store.searchMessages(linkId, query, options); }
  async searchChats(linkIds: readonly string[], query: string): Promise<string[]> { return this.store.searchChats(linkIds, query); }
  async getChatSummary(linkId: string): Promise<ChatSummary | undefined> { return this.store.getChatSummary(linkId); }
  async getAllChatSummaries(): Promise<ChatSummary[]> { return this.store.getAllChatSummaries(); }
  async addMessage(message: StoredMessage): Promise<boolean> { return this.store.addMessage(message); }
  async putMessage(message: StoredMessage): Promise<void> { this.store.putMessage(message); }
  async putMessages(messages: readonly StoredMessage[]): Promise<void> { this.store.putMessages(messages); }
  async updateDelivery(linkId: string, id: string, delivery: NonNullable<StoredMessage["delivery"]>, deliveryError?: string, extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>): Promise<void> {
    this.store.updateDelivery(linkId, id, delivery, deliveryError, extra);
  }
  async patchMessage(linkId: string, id: string, change: (message: StoredMessage) => Partial<StoredMessage> | null, _relaxed?: boolean): Promise<StoredMessage | undefined> {
    return this.store.patchMessage(linkId, id, change);
  }
  async patchMessages(linkId: string, ids: readonly string[], change: (message: StoredMessage) => Partial<StoredMessage> | null): Promise<StoredMessage[]> {
    return this.store.patchMessages(linkId, ids, change);
  }
  async deleteMessage(linkId: string, messageId: string): Promise<void> { this.store.deleteMessage(linkId, messageId); }
  async deleteMessagesForLink(linkId: string): Promise<void> { this.store.deleteMessagesForLink(linkId); }
}

export type SqliteMessageStoragePort = SqliteStoragePort;

interface LegacySnapshotStore { name: string; records: [unknown, unknown][]; rows?: { keys: unknown[]; ids: number[]; inline: [number, unknown][] }; onDisk?: true }
interface LegacySnapshot { format: 1 | 2 | 3; journal?: string; databases: { name: string; stores: LegacySnapshotStore[] }[] }
type LegacyOp =
  | { db: string; store: string; kind: "put"; key: unknown; value: unknown }
  | { db: string; store: string; kind: "delete"; key: unknown }
  | { db: string; store: string; kind: "clear"; seq?: number; snapshot?: string };

/**
 * Non-destructively imports message rows from an existing CLI profile store (`snapshot.bin`, `snapshot.bin.tmp`,
 * `rows.db`, and `journal.bin`) into `target`. Source files are opened read-only and never modified or removed.
 */
export async function importLegacyCliMessages(
  legacyDbDir: string,
  target: SqliteMessageStore,
  options: LegacyImportOptions = {},
): Promise<LegacyImportResult> {
  if (target.isMigratedFromLegacy() && !options.force) return { imported: 0, chats: 0, skippedAlreadyMigrated: true, sourceFormat: 0 };
  const dbName = options.dbName ?? "ghostly", batchSize = Math.max(1, Math.trunc(options.batchSize ?? IMPORT_BATCH));
  const snapshotPath = join(legacyDbDir, SNAPSHOT), temporaryPath = `${snapshotPath}.tmp`;
  const journalPath = join(legacyDbDir, JOURNAL), rowsPath = join(legacyDbDir, ROWS);
  if (!existsSync(legacyDbDir) || (!existsSync(snapshotPath) && !existsSync(temporaryPath) && !existsSync(journalPath))) {
    return { imported: 0, chats: 0, skippedAlreadyMigrated: false, sourceFormat: 0 };
  }

  const sqlite = await loadSqlite();
  const openRowsLocation = () => {
    if (existsSync(`${rowsPath}-wal`)) return rowsPath;
    const url = pathToFileURL(rowsPath);
    url.searchParams.set("immutable", "1");
    return url;
  };
  const rowsDb = sqlite && existsSync(rowsPath) ? new sqlite.DatabaseSync(openRowsLocation(), { readOnly: true }) : null;
  try {
    let applied = 0, foldedTo: string | undefined;
    if (rowsDb && hasTable(rowsDb, "meta")) {
      const appRow = rowsDb.prepare("SELECT value FROM meta WHERE name = 'applied'").get() as { value: number } | undefined;
      if (appRow !== undefined) applied = Number(appRow.value) || 0;
      const snapRow = rowsDb.prepare("SELECT value FROM meta WHERE name = 'snapshot'").get() as { value: string } | undefined;
      if (snapRow !== undefined) foldedTo = String(snapRow.value);
    }

    const useTemp = foldedTo !== undefined && existsSync(temporaryPath) && legacyJournalNamed(temporaryPath) === foldedTo;
    const activeSnapshotPath = useTemp ? temporaryPath : existsSync(snapshotPath) ? snapshotPath : null;
    const saved = activeSnapshotPath ? (deserialize(readFileSync(activeSnapshotPath)) as LegacySnapshot) : null;
    const sourceFormat: 0 | 1 | 2 | 3 = saved?.format ?? 0;
    const store = saved?.databases.find((d) => d.name === dbName)?.stores.find((s) => s.name === "messages");

    const rows = new Map<string, StoredMessage>();
    const putRecord = (val: unknown) => {
      const msg = legacyBlobsFromDisk(val) as StoredMessage | undefined;
      if (msg && typeof msg === "object" && typeof msg.linkId === "string" && typeof msg.id === "string") rows.set(keyBytes([msg.linkId, msg.id]), msg);
    };

    if (store?.onDisk) {
      if (!rowsDb || !hasTable(rowsDb, "trees") || !hasTable(rowsDb, "entries")) throw new Error("Legacy store format 3 requires rows.db beside snapshot.bin");
      const tree = rowsDb.prepare("SELECT id FROM trees WHERE db = ? AND store = ? AND idx = ''").get(dbName, "messages") as { id: number } | undefined;
      if (tree) {
        const treeId = Number(tree.id);
        const firstPage = rowsDb.prepare("SELECT id, value FROM entries WHERE tree = ? ORDER BY id ASC LIMIT 2048");
        const nextPage = rowsDb.prepare("SELECT id, value FROM entries WHERE tree = ? AND id > ? ORDER BY id ASC LIMIT 2048");
        for (let cursor: Uint8Array | undefined; ;) {
          const page = (cursor === undefined ? firstPage.all(treeId) : nextPage.all(treeId, cursor)) as { id: Uint8Array; value: Uint8Array }[];
          for (const entry of page) putRecord(deserialize(entry.value));
          if (page.length < 2048) break;
          cursor = page.at(-1)!.id;
        }
      }
    } else if (store?.rows) {
      if (!rowsDb || !hasTable(rowsDb, "rows")) throw new Error("Legacy store format 2 requires rows.db beside snapshot.bin");
      const selectRow = rowsDb.prepare("SELECT value FROM rows WHERE id = ?"), inline = new Map(store.rows.inline);
      store.rows.ids.forEach((rowId, at) => {
        if (inline.has(at)) { putRecord(inline.get(at)); return; }
        if (rowId < 0) return;
        const found = selectRow.get(rowId) as { value: Uint8Array } | undefined;
        if (!found) throw new Error(`Legacy rows.db is missing row ${rowId}`);
        putRecord(deserialize(found.value));
      });
    } else if (store?.records) {
      for (const [, val] of store.records) putRecord(val);
    }

    if (!useTemp && existsSync(journalPath)) {
      const journal = readFileSync(journalPath), named = legacyFollows(journal);
      if (!(named !== undefined && saved?.journal !== undefined && named !== saved.journal)) {
        for (let offset = 0; offset + 4 <= journal.length;) {
          const length = journal.readUInt32BE(offset);
          if (offset + 4 + length > journal.length) break;
          let ops: LegacyOp[];
          try { ops = deserialize(journal.subarray(offset + 4, offset + 4 + length)) as LegacyOp[]; } catch { break; }
          offset += 4 + length;
          const marker = ops.find((op) => op.db === SEQ);
          const entrySeq = marker?.kind === "clear" ? marker.seq : undefined;
          if (store?.onDisk && entrySeq !== undefined && entrySeq <= applied) continue;
          for (const op of ops) {
            if (op.db !== dbName || op.store !== "messages") continue;
            if (op.kind === "clear") rows.clear();
            else if (op.kind === "put") putRecord(op.value);
            else applyLegacyDelete(rows, op.key);
          }
        }
      }
    }

    const all = [...rows.values()], chats = new Set<string>();
    for (let at = 0; at < all.length; at += batchSize) {
      const slice = all.slice(at, at + batchSize);
      for (const msg of slice) chats.add(msg.linkId);
      target.putMessages(slice);
    }
    target.markMigratedFromLegacy();
    return { imported: all.length, chats: chats.size, skippedAlreadyMigrated: false, sourceFormat };
  } finally {
    rowsDb?.close();
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}
function legacyJournalNamed(path: string): string | undefined {
  try { return (deserialize(readFileSync(path)) as LegacySnapshot).journal; } catch { return undefined; }
}
function legacyFollows(journal: Buffer): string | undefined {
  if (journal.length < 4 || 4 + journal.readUInt32BE(0) > journal.length) return undefined;
  try {
    const [op] = deserialize(journal.subarray(4, 4 + journal.readUInt32BE(0))) as LegacyOp[];
    return op?.db === FOLLOWS && op.kind === "clear" ? op.snapshot : undefined;
  } catch { return undefined; }
}
function applyLegacyDelete(rows: Map<string, StoredMessage>, rawKey: unknown): void {
  const range = (rawKey as Record<string, { lower?: unknown; upper?: unknown; lowerOpen?: boolean; upperOpen?: boolean }> | null)?.[RANGE];
  if (!range) { try { rows.delete(keyBytes(rawKey)); } catch { /* non-key */ } return; }
  const low = range.lower === undefined ? undefined : keyBytes(range.lower) + (range.lowerOpen ? AFTER : "");
  const high = range.upper === undefined ? undefined : keyBytes(range.upper) + (range.upperOpen ? "" : AFTER);
  for (const encoded of [...rows.keys()]) {
    if ((low === undefined || encoded >= low) && (high === undefined || encoded < high)) rows.delete(encoded);
  }
}
function legacyBlobsFromDisk(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== "object" || depth > 32 || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (Array.isArray(value)) return value.map((item) => legacyBlobsFromDisk(item, depth + 1));
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, legacyBlobsFromDisk(v, depth + 1)]));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const marker = Object.keys(value).length === 1 ? (value as Record<string, unknown>)[BLOB] : undefined;
  const { type, bytes, kept } = (marker && typeof marker === "object" ? marker : {}) as { type?: unknown; bytes?: unknown; kept?: unknown };
  if (bytes instanceof Uint8Array && typeof type === "string") return new Blob([bytes as BlobPart], { type });
  const fields = kept && typeof kept === "object" && Object.getPrototypeOf(kept) === Object.prototype ? kept : value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) out[k] = legacyBlobsFromDisk(v, depth + 1);
  return out;
}
