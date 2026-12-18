import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  messageMatchesSearch,
  normalizeSearchQuery,
  type ChatMessageSummary,
  type FindByPaymentOptions,
  type MessageCursor,
  type MessagePageAfterQuery,
  type MessagePageQuery,
  type MessageSearchCursor,
  type MessageSearchPage,
  type MessageSummaryOptions,
  type SearchMessagesOptions,
  type StoragePort,
} from "@ghostly/browser/engine/storagePort";
import { foldText } from "@ghostly/browser/shared/fold";
import { withoutFrame } from "@ghostly/browser/shared/messageChanges";
import { carriesEscrowBlock, ESCROW_BLOCK_INDEX_VERSION, isHiddenPlsEscrowProtocolMessage } from "@ghostly/browser/shared/plsEscrowFilter";
import { isSealedField } from "@ghostly/browser/shared/profileKey";
import { isSystemLine } from "@ghostly/browser/shared/systemLines";
import type { MessagePage, StoredMessage } from "@ghostly/browser/shared/types";
import { KEY_CHECK_NAME, MessageStoreSeal } from "./messageStoreSeal";
import { loadSqlite } from "./rows";
import { rollback } from "./sqlTree";

export {
  importLegacyCliMessages,
  type LegacyImportOptions,
  type LegacyImportResult,
  type LegacyImportTarget,
} from "./messageStoreLegacy";

/**
 * Native `node:sqlite` + FTS5 message and index store for CLI profiles (`SqliteMessageStore` and `SqliteStoragePort`):
 * - `(link_id, sort_ts, id)` composite index serves `getMessagePage` and `getMessagePageAfter` in O(log N + limit);
 * - partial secondary indexes serve `findByFileId`, `findByPaymentId`, `findByWireId`, `findByReplyTo`, `getCardMessages`,
 *   `getFileMessages`, and `getFramedMessages` without scanning chat history;
 * - `chat_summaries` maintains per-chat/group counts and newest timestamps in step with writes;
 * - `escrow_block_rows` lists the rows `carriesEscrowBlock` accepts, for `getEscrowBlockMessages`: derived data only.
 *   Triggers on `messages` queue every inserted or rewritten row in `escrow_block_pending` (and drop deleted ones from
 *   both), whichever build or code path wrote it, and a read first sorts the queued rows into the index. A missing table
 *   or trigger, or a `meta` stamp other than `ESCROW_BLOCK_INDEX_VERSION`, empties the index and queues every row again;
 *   builds that predate it open the store unchanged and their writes are queued by the same triggers;
 * - `messages_fts` (`trigram` FTS5 over `(scope_tok, body)`, `contentless_delete = 1`) bounds both rare and common
 *   substring searches of 3+ characters on unsealed profiles (`<=256` FTS matches probe by rowid, while dense terms stream
 *   newest-first on `idx_messages_link_time` stopping at `limit`/`maxScan`); `<3`-character queries use bounded index scans;
 * - sealed mode (`sealed: true`, `./messageStoreSeal.ts`) keeps `messages_fts` strictly empty, encrypts row payloads and
 *   summary labels with AES-256-GCM, and blinds string lookup columns with deterministic per-scope HMAC-SHA256 tags while
 *   keeping numeric timestamps, delivery flags, and summary counts in cleartext columns for indexed reads.
 */

const SCHEMA_VERSION = 3;
const READ_MANY = 256;
const FTS_SELECTIVE_CAP = 256;
const FTS_PROBE_LIMIT = FTS_SELECTIVE_CAP + 1;
const DEFAULT_SUMMARY_SCAN = 256;
const CARD_KINDS = ["task", "routine", "usage"] as const;
const MARKS = /[*_~|`[\]]/g;
const LINK = /\]\([^)\s]*\)/g;

export type MessageStoragePort = Pick<
  StoragePort,
  | "getMessages"
  | "keepNewest"
  | "takeNewest"
  | "hasMessage"
  | "getMessage"
  | "getMessagesById"
  | "getMessagePage"
  | "getMessagePageAfter"
  | "getCardMessages"
  | "getFileMessages"
  | "getFramedMessages"
  | "findByFileId"
  | "findByPaymentId"
  | "findByWireId"
  | "findByReplyTo"
  | "searchMessages"
  | "getMessageSummary"
  | "getEscrowBlockMessages"
  | "addMessage"
  | "putMessage"
  | "updateDelivery"
  | "patchMessage"
  | "patchMessages"
  | "deleteMessage"
>;

export interface SqliteMessageStoreOptions {
  /**
   * Encrypts row payloads and chat summary labels with AES-256-GCM, blinds string lookup columns with deterministic
   * HMAC-SHA256 tags, and keeps `messages_fts` empty. Numeric timestamps (`sort_ts`), delivery flags (`waiting_send`,
   * `card_due`), and `chat_summaries` counts/timestamps remain unencrypted for indexed queries.
   */
  sealed?: boolean;
  /** 32-byte profile master key for a sealed store; omit to open locked until `unlock(key)` is called. */
  key?: Uint8Array;
  /** SQLite busy timeout in milliseconds (default 5000). */
  busyTimeoutMs?: number;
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

interface RowFlags {
  ts: number; hasFile: number; hasFrame: number; waitingSend: number; cardDue: number;
  undelivered: number; saidAt: number; peerAt: number; mentionAt: number;
}
interface SummaryRow {
  link_id: string; link_label: Uint8Array; message_count: number | bigint; file_count: number | bigint;
  framed_count: number | bigint; waiting_send_count: number | bigint; card_due_count: number | bigint;
  undelivered_count: number | bigint; last_message_at: number; last_said_at: number;
  last_peer_at: number; last_mention_at: number;
}
interface SummaryAcc {
  linkId: string; linkCol: string; dCount: number; dFile: number; dFrame: number; dWaiting: number;
  dCardDue: number; dUndelivered: number; maxMessageAt: number; maxSaidAt: number; maxPeerAt: number;
  maxMentionAt: number; recompute: SummaryRecompute;
}
interface SummaryTimestamps { lastMessageAt: number; lastSaidAt: number; lastPeerAt: number; lastMentionAt: number }
/** The summary timestamps a write or a delete can have dropped: only those are read back from the rows. */
type SummaryRecompute = { [K in keyof SummaryTimestamps]: boolean };
const RECOMPUTE_NONE: Readonly<SummaryRecompute> = { lastMessageAt: false, lastSaidAt: false, lastPeerAt: false, lastMentionAt: false };
const RECOMPUTE_ALL: Readonly<SummaryRecompute> = { lastMessageAt: true, lastSaidAt: true, lastPeerAt: true, lastMentionAt: true };
interface CandidateMeta {
  rowid: bigint;
  link_id: string;
  sort_ts: number;
  id: string;
}

const sortMessagesAsc = (a: StoredMessage, b: StoredMessage): number =>
  a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const sortMessagesDesc = (a: StoredMessage, b: StoredMessage): number => sortMessagesAsc(b, a);
const sortMetaDesc = (a: CandidateMeta, b: CandidateMeta): number =>
  b.sort_ts - a.sort_ts || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);
/**
 * Ids are UTF-16 strings (`MessageCursor` orders them by code unit), but SQLite binds TEXT as UTF-8: a lone surrogate
 * turns into U+FFFD (so `"x\uD800"` and `"x"` + U+FFFD would share a row), and BINARY collation orders by code point,
 * which only disagrees with UTF-16 order when two non-ASCII ids meet (U+E000..U+FFFF against an astral character).
 */
const LONE_SURROGATE = /\p{Cs}/u;
const NON_ASCII = /[^\0-\x7F]/;
const META_FTS_DELETED_SINCE = "fts_deleted_since";
const META_ESCROW_BLOCK_INDEX = "escrow_block_index";
// A trigger's own `OR IGNORE` gives way to the firing statement's conflict clause (a writer's `OR REPLACE` or `OR FAIL`),
// so the queue insert skips a queued row with `WHERE NOT EXISTS` instead.
const QUEUE_NEW_ROW = "INSERT INTO escrow_block_pending (rowid) SELECT new.rowid WHERE NOT EXISTS (SELECT 1 FROM escrow_block_pending WHERE rowid = new.rowid)";
const ESCROW_BLOCK_SCHEMA = [
  ["table", "escrow_block_rows", "CREATE TABLE IF NOT EXISTS escrow_block_rows (rowid INTEGER PRIMARY KEY, link_id TEXT NOT NULL)"],
  ["index", "idx_escrow_block_rows_link", "CREATE INDEX IF NOT EXISTS idx_escrow_block_rows_link ON escrow_block_rows (link_id)"],
  ["table", "escrow_block_pending", "CREATE TABLE IF NOT EXISTS escrow_block_pending (rowid INTEGER PRIMARY KEY)"],
  ["trigger", "escrow_block_inserted", `CREATE TRIGGER IF NOT EXISTS escrow_block_inserted AFTER INSERT ON messages BEGIN ${QUEUE_NEW_ROW}; END`],
  ["trigger", "escrow_block_rewritten", `CREATE TRIGGER IF NOT EXISTS escrow_block_rewritten AFTER UPDATE OF link_id, payload ON messages BEGIN ${QUEUE_NEW_ROW}; END`],
  ["trigger", "escrow_block_deleted", "CREATE TRIGGER IF NOT EXISTS escrow_block_deleted AFTER DELETE ON messages BEGIN DELETE FROM escrow_block_rows WHERE rowid = old.rowid; DELETE FROM escrow_block_pending WHERE rowid = old.rowid; END"],
] as const;
const wellFormed = (...keys: string[]): boolean => keys.every((key) => !LONE_SURROGATE.test(key));
const nonAscii = (id: string | undefined): boolean => id !== undefined && NON_ASCII.test(id);
const codePointCount = (text: string): number => [...text].length;
const ftsTrigramPhrase = (q: string): string => `"${q.replaceAll('"', '""')}"`;
const ftsScopeToken = (linkId: string): string => createHash("sha256").update(linkId).digest("hex").slice(0, 12);

/** Folded text variants offered to search, matching `messageMatchesSearch` (`engine/storagePort.ts`). */
export function searchableMessageTexts(message: StoredMessage): string[] {
  if (message.paymentId || message.event || message.groupPay || isSystemLine(message)) return [];
  if (message.file) {
    const name: unknown = message.file.name;
    return typeof name === "string" ? [foldText(name).replace(MARKS, "")] : [];
  }
  const text: unknown = message.text;
  if (!text || typeof text !== "string" || isSealedField(text)) return [];
  const folded = foldText(text);
  const shown = folded.replace(LINK, "]").replace(MARKS, "");
  const withLinks = folded.replace(MARKS, "");
  return shown === withLinks ? [shown] : [shown, withLinks];
}

function ftsBodyOf(message: StoredMessage): string {
  const parts = searchableMessageTexts(message).map((p) => p.replaceAll("\0", "")).filter(Boolean);
  return parts.length ? parts.join("\n\n") : "";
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
  // `readBigInts: true` avoids `RangeError` on Node 26 / SQLite 3.54+, where contentless-delete FTS5 writes leave an
  // internal rowid above 2^53 in `sqlite3_last_insert_rowid()` that every later `.run()` reads back.
  const db = new sqlite.DatabaseSync(path, { readBigInts: true });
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
  /** Whether `messages.sqlite` already held an initialized schema (`schema_version`) before this instance opened. */
  readonly existedAtOpen: boolean;
  /** Whether `migrated_from_legacy` was already set in `meta` before this `SqliteMessageStore` instance opened. */
  readonly wasMigratedAtOpen: boolean;
  private readonly seal: MessageStoreSeal;
  private closed = false;
  private keepLimit = 0;
  private ftsDeletedSince: number | undefined;
  private deletedTextListener: (() => void) | null = null;
  private readonly keptNewest = new Map<string, MessagePage>();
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
        scope_tok, body, tokenize = 'trigram', content = '', contentless_delete = 1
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
      const existing = Number((this.stmt("SELECT count(*) AS n FROM messages").get() as { n: number | bigint }).n);
      if (existing > 0) throw new Error("Cannot open a non-empty unsealed message store as sealed without migrating its rows");
    }
    this.sealed = wantSealed;
    this.seal = new MessageStoreSeal(this.sealed);
    this.existedAtOpen = storedVersion !== undefined;
    this.wasMigratedAtOpen = this.isMigratedFromLegacy();

    if (storedVersion !== undefined && storedVersion < SCHEMA_VERSION) {
      this.statements.clear();
      this.inTx(() => {
        db.exec("DROP TABLE IF EXISTS messages_fts; CREATE VIRTUAL TABLE messages_fts USING fts5(scope_tok, body, tokenize = 'trigram', content = '', contentless_delete = 1);");
        if (!this.sealed) {
          const all = this.stmt("SELECT rowid, link_id, id, payload FROM messages").iterate() as Iterable<{ rowid: bigint; link_id: string; id: string; payload: Uint8Array }>;
          const ins = this.stmt("INSERT INTO messages_fts (rowid, scope_tok, body) VALUES (?, ?, ?)");
          for (const r of all) {
            const body = ftsBodyOf(this.seal.decodeRow(r.link_id, r.id, r.payload));
            if (body) ins.run(r.rowid, ftsScopeToken(r.link_id), body);
          }
        }
        this.deleteMeta(META_FTS_DELETED_SINCE);
        this.setMeta("schema_version", SCHEMA_VERSION);
      });
    } else {
      this.setMeta("schema_version", SCHEMA_VERSION);
    }
    this.setMeta("sealed", this.sealed ? 1 : 0);
    this.openEscrowBlockIndex();
    if (this.sealed) {
      if (this.ftsRowCount() > 0) db.exec("DELETE FROM messages_fts");
      this.deleteMeta(META_FTS_DELETED_SINCE);
      this.ftsDeletedSince = undefined;
      if (options.key !== undefined) this.unlock(options.key);
    } else {
      this.ftsDeletedSince = this.getMetaNumber(META_FTS_DELETED_SINCE);
    }
    tightenFileModes(path);
  }

  get locked(): boolean { return this.seal.locked; }

  unlock(masterKey: Uint8Array): void {
    this.seal.unlock(
      masterKey,
      () => (this.stmt("SELECT value FROM meta WHERE name = ?").get(KEY_CHECK_NAME) as { value: Uint8Array } | undefined)?.value,
      (sealed) => this.setMeta(KEY_CHECK_NAME, sealed),
    );
  }

  lock(): void { this.seal.lock(); }

  ftsRowCount(): number {
    return Number((this.stmt("SELECT count(*) AS n FROM messages_fts").get() as { n: number | bigint }).n);
  }
  isMigratedFromLegacy(): boolean { return this.getMetaNumber("migrated_from_legacy") === 1; }
  markMigratedFromLegacy(): void { this.setMeta("migrated_from_legacy", 1); }
  asStoragePort(): SqliteStoragePort { return new SqliteStoragePort(this); }

  keepNewest(limit: number): void {
    this.keepLimit = Math.max(0, Math.trunc(limit));
    this.keptNewest.clear();
  }

  takeNewest(): Map<string, MessagePage> {
    const kept = new Map(this.keptNewest);
    this.keepLimit = 0;
    this.keptNewest.clear();
    return kept;
  }

  hasMessage(linkId: string, id: string): boolean {
    this.ensureReady();
    return wellFormed(linkId, id) && this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND id = ?")
      .get(this.seal.linkCol(linkId), this.seal.idCol(linkId, id)) !== undefined;
  }

  getMessage(linkId: string, id: string): StoredMessage | undefined {
    this.ensureReady();
    if (!wellFormed(linkId, id)) return undefined;
    const lCol = this.seal.linkCol(linkId), iCol = this.seal.idCol(linkId, id);
    const row = this.stmt("SELECT payload FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { payload: Uint8Array } | undefined;
    return row ? this.seal.decodeRow(lCol, iCol, row.payload) : undefined;
  }

  getMessagesById(linkId: string, ids: readonly string[]): (StoredMessage | undefined)[] {
    this.ensureReady();
    if (!ids.length) return [];
    const lCol = this.seal.linkCol(linkId), out = new Array<StoredMessage | undefined>(ids.length).fill(undefined);
    if (!wellFormed(linkId)) return out;
    const positions = new Map<string, number[]>();
    ids.forEach((id, at) => {
      if (!wellFormed(id)) return;
      const iCol = this.seal.idCol(linkId, id), list = positions.get(iCol);
      if (list) list.push(at); else positions.set(iCol, [at]);
    });
    const unique = [...positions.keys()];
    for (let at = 0; at < unique.length; at += READ_MANY) {
      const chunk = unique.slice(at, at + READ_MANY);
      const rows = this.stmt(`SELECT id, payload FROM messages WHERE link_id = ? AND id IN (${Array(chunk.length).fill("?").join(", ")})`)
        .all(lCol, ...chunk) as { id: string; payload: Uint8Array }[];
      for (const row of rows) {
        const decoded = this.seal.decodeRow(lCol, row.id, row.payload);
        positions.get(row.id)!.forEach((slot, idx) => { out[slot] = idx === 0 ? decoded : structuredClone(decoded); });
      }
    }
    return out;
  }

  getMessages(linkId: string): StoredMessage[] {
    this.ensureReady();
    if (!wellFormed(linkId)) return [];
    const lCol = this.seal.linkCol(linkId);
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts ASC, id ASC").all(lCol) as { id: string; payload: Uint8Array }[];
    const messages = rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload));
    if (this.sealed || rows.some((row) => nonAscii(row.id))) messages.sort(sortMessagesAsc);
    if (this.keepLimit > 0) {
      if (messages.every((m) => Number.isFinite(m.timestamp))) {
        this.keptNewest.set(linkId, {
          messages: structuredClone(messages.slice(-this.keepLimit).map(withoutFrame)),
          more: messages.length > this.keepLimit,
        });
      } else {
        this.keptNewest.delete(linkId);
      }
    }
    return messages;
  }

  getMessagePage(linkId: string, { limit, before, after }: MessagePageQuery): MessagePage {
    if (after !== undefined) return this.getMessagePageAfter(linkId, { limit, before, after });
    this.ensureReady();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
    if (!wellFormed(linkId)) return { messages: [], more: false };
    const lCol = this.seal.linkCol(linkId);
    const page = (this.sealed || nonAscii(before?.id))
      ? this.messagePageInJsOrder(lCol, limit, before)
      : (() => {
          const want = limit + 1;
          const rows = (before === undefined
            ? this.stmt("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC, id DESC LIMIT ?").all(lCol, want)
            : before.id === undefined
              ? this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts < ? ORDER BY sort_ts DESC, id DESC LIMIT ?").all(lCol, before.timestamp, want)
              : this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND (sort_ts, id) < (?, ?) ORDER BY sort_ts DESC, id DESC LIMIT ?").all(lCol, before.timestamp, before.id, want)
          ) as { id: string; payload: Uint8Array }[];
          // An ASCII id sorts the same in UTF-8 and UTF-16, so the page only differs when one of its own ids is not ASCII.
          if (rows.some((row) => nonAscii(row.id))) return this.messagePageInJsOrder(lCol, limit, before);
          return { messages: rows.slice(0, limit).map((row) => this.seal.decodeRow(lCol, row.id, row.payload)).reverse(), more: rows.length > limit };
        })();
    if (this.keepLimit > 0 && before === undefined && limit >= this.keepLimit) {
      if (page.messages.every((m) => Number.isFinite(m.timestamp))) {
        this.keptNewest.set(linkId, {
          messages: structuredClone(page.messages.slice(-this.keepLimit).map(withoutFrame)),
          more: page.more || page.messages.length > this.keepLimit,
        });
      } else {
        this.keptNewest.delete(linkId);
      }
    }
    return page;
  }

  getMessagePageAfter(linkId: string, { limit, before, after }: MessagePageAfterQuery): MessagePage {
    this.ensureReady();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
    const upper = before?.timestamp ?? Infinity;
    if (after.timestamp > upper || (after.timestamp === upper && (after.id === undefined || before?.id === undefined || after.id >= before.id))) {
      return { messages: [], more: false };
    }
    if (!wellFormed(linkId)) return { messages: [], more: false };
    const lCol = this.seal.linkCol(linkId);
    if (this.sealed || nonAscii(after.id) || nonAscii(before?.id)) return this.messagePageAfterInJsOrder(lCol, limit, after, before);
    const where = ["link_id = ?"], args: (string | number)[] = [lCol];
    if (after.id === undefined) { where.push("sort_ts > ?"); args.push(after.timestamp); }
    else { where.push("(sort_ts, id) > (?, ?)"); args.push(after.timestamp, after.id); }
    if (before !== undefined) {
      if (before.id === undefined) { where.push("sort_ts < ?"); args.push(before.timestamp); }
      else { where.push("(sort_ts, id) < (?, ?)"); args.push(before.timestamp, before.id); }
    }
    args.push(limit + 1);
    const rows = this.stmt(`SELECT id, payload FROM messages WHERE ${where.join(" AND ")} ORDER BY sort_ts ASC, id ASC LIMIT ?`).all(...args) as { id: string; payload: Uint8Array }[];
    if (rows.some((row) => nonAscii(row.id))) return this.messagePageAfterInJsOrder(lCol, limit, after, before);
    return { messages: rows.slice(0, limit).map((row) => this.seal.decodeRow(lCol, row.id, row.payload)), more: rows.length > limit };
  }

  findByFileId(linkId: string, fileId: string): StoredMessage | undefined {
    this.ensureReady();
    if (!wellFormed(linkId)) return undefined;
    const lCol = this.seal.linkCol(linkId), fCol = this.seal.optTag(`file:${linkId}`, fileId);
    if (fCol === null) return undefined;
    if (!this.sealed) {
      const row = this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? AND file_id = ? ORDER BY sort_ts ASC, id ASC LIMIT 1").get(lCol, fCol) as { sort_ts: number; id: string; payload: Uint8Array } | undefined;
      // An ASCII id comes first in UTF-8 and UTF-16 alike; a non-ASCII one may not, so its tied rows are ordered in JS.
      if (!row || !nonAscii(row.id)) return row ? this.seal.decodeRow(lCol, row.id, row.payload) : undefined;
      const ties = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND file_id = ? AND sort_ts = ?").all(lCol, fCol, row.sort_ts) as { id: string; payload: Uint8Array }[];
      return ties.map((tie) => this.seal.decodeRow(lCol, tie.id, tie.payload)).sort(sortMessagesAsc)[0];
    }
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND file_id = ?").all(lCol, fCol) as { id: string; payload: Uint8Array }[];
    return rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload)).sort(sortMessagesAsc)[0];
  }

  findByPaymentId(linkId: string, paymentId: string, options?: FindByPaymentOptions): StoredMessage | undefined {
    this.ensureReady();
    if (!wellFormed(linkId)) return undefined;
    const lCol = this.seal.linkCol(linkId), pCol = this.seal.optTag(`pay:${linkId}`, paymentId);
    if (pCol === null) return undefined;
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND payment_id = ? ORDER BY sort_ts ASC, id ASC").all(lCol, pCol) as { id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload));
    if (this.sealed || rows.some((row) => nonAscii(row.id))) decoded.sort(sortMessagesAsc);
    return options?.sender ? decoded.find((m) => m.sender === options.sender) : decoded[0];
  }

  findByWireId(scopeId: string, wireId: string): StoredMessage[] {
    this.ensureReady();
    if (!wellFormed(scopeId)) return [];
    const sCol = this.seal.scopeCol(scopeId), wCol = this.seal.optTag(`wire:${scopeId}`, wireId);
    if (wCol === null) return [];
    const rows = this.stmt("SELECT link_id, id, payload FROM messages WHERE scope_id = ? AND wire_id = ? ORDER BY sort_ts ASC, id ASC").all(sCol, wCol) as { link_id: string; id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.seal.decodeRow(row.link_id, row.id, row.payload));
    return this.sealed || rows.some((row) => nonAscii(row.id)) ? decoded.sort(sortMessagesAsc) : decoded;
  }

  findByReplyTo(linkId: string, targetMessageId: string): StoredMessage[] {
    this.ensureReady();
    if (!wellFormed(linkId)) return [];
    const lCol = this.seal.linkCol(linkId), rCol = this.seal.optTag(`reply:${linkId}`, targetMessageId);
    if (rCol === null) return [];
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND reply_to = ? ORDER BY sort_ts ASC, id ASC").all(lCol, rCol) as { id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload));
    return this.sealed || rows.some((row) => nonAscii(row.id)) ? decoded.sort(sortMessagesAsc) : decoded;
  }

  findByReplyRef(linkId: string, replyRef: string): StoredMessage[] {
    this.ensureReady();
    if (!wellFormed(linkId)) return [];
    const lCol = this.seal.linkCol(linkId), rCol = this.seal.optTag(`replyRef:${linkId}`, replyRef);
    if (rCol === null) return [];
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND reply_ref = ? ORDER BY sort_ts ASC, id ASC").all(lCol, rCol) as { id: string; payload: Uint8Array }[];
    const decoded = rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload));
    return this.sealed || rows.some((row) => nonAscii(row.id)) ? decoded.sort(sortMessagesAsc) : decoded;
  }

  getCardMessages(): StoredMessage[] {
    this.ensureReady();
    const kinds = CARD_KINDS.map((k) => this.seal.optTag("cardKind", k)!);
    const rows = this.stmt("SELECT link_id, id, payload FROM messages WHERE card_kind IN (?, ?, ?) ORDER BY sort_ts ASC, id ASC").all(...kinds) as { link_id: string; id: string; payload: Uint8Array }[];
    return rows.map((row) => this.seal.decodeRow(row.link_id, row.id, row.payload)).sort(sortMessagesAsc);
  }

  getFileMessages(linkId: string): StoredMessage[] {
    this.ensureReady();
    if (!wellFormed(linkId)) return [];
    const lCol = this.seal.linkCol(linkId);
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND file_id IS NOT NULL").all(lCol) as { id: string; payload: Uint8Array }[];
    return rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload)).sort(sortMessagesAsc);
  }

  getFramedMessages(linkId: string): StoredMessage[] {
    this.ensureReady();
    if (!wellFormed(linkId)) return [];
    const lCol = this.seal.linkCol(linkId);
    const rows = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND frame_t IS NOT NULL").all(lCol) as { id: string; payload: Uint8Array }[];
    return rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload)).sort(sortMessagesAsc);
  }

  /** The rows of `linkId` that `carriesEscrowBlock` accepts, oldest first, from `escrow_block_rows` (no whole-chat read). */
  getEscrowBlockMessages(linkId: string): StoredMessage[] {
    this.ensureReady();
    if (!wellFormed(linkId)) return [];
    this.indexPendingEscrowBlocks();
    const lCol = this.seal.linkCol(linkId);
    const rows = this.stmt("SELECT m.id, m.payload FROM escrow_block_rows e JOIN messages m ON m.rowid = e.rowid WHERE e.link_id = ?").all(lCol) as { id: string; payload: Uint8Array }[];
    return rows.map((row) => this.seal.decodeRow(lCol, row.id, row.payload)).sort(sortMessagesAsc);
  }

  /** Bounded newest-back summary read matching `StoragePort.getMessageSummary`. */
  getMessageSummary(linkId: string, options?: MessageSummaryOptions): ChatMessageSummary {
    this.ensureReady();
    const needMention = options?.needMention ?? linkId.startsWith("group:");
    const skipId = options?.skipId;
    const scanLimit = options?.scanLimit ?? DEFAULT_SUMMARY_SCAN;
    let newestRow: StoredMessage | undefined;
    let lastMessage: StoredMessage | undefined;
    let lastPeerMessage: StoredMessage | undefined;
    let lastMentionMessage: StoredMessage | undefined;
    let scanned = 0;
    let truncated = false;

    const allFound = () =>
      newestRow !== undefined && lastMessage !== undefined && lastPeerMessage !== undefined && (!needMention || lastMentionMessage !== undefined);

    const step = Math.max(1, Math.min(Math.max(1, Math.trunc(scanLimit)) + 4, 64));
    let before: MessageCursor | undefined;
    outer: for (;;) {
      const page = this.getMessagePage(linkId, { limit: step, before });
      if (!page.messages.length) break;
      for (let i = page.messages.length - 1; i >= 0; i--) {
        const row = page.messages[i]!;
        if (skipId !== undefined && row.id === skipId) continue;
        if (allFound()) break outer;
        if (scanned >= scanLimit) { truncated = true; break outer; }
        scanned++;
        newestRow ??= row;
        if (!row.event && !row.groupPay && !isHiddenPlsEscrowProtocolMessage(row)) {
          lastMessage ??= row;
          if (row.sender !== "me") lastPeerMessage ??= row;
        }
        if (needMention && row.mentioned && !row.mentionedByEdit && !isHiddenPlsEscrowProtocolMessage(row)) {
          lastMentionMessage ??= row;
        }
        if (allFound()) break outer;
      }
      if (!page.more) break;
      const oldest = page.messages[0]!;
      before = { timestamp: oldest.timestamp, id: oldest.id };
    }

    return {
      linkId,
      ...(newestRow && { newestRow }),
      ...(lastMessage && { lastMessage }),
      ...(lastPeerMessage && { lastPeerMessage }),
      ...(lastMentionMessage && { lastMentionMessage }),
      truncated,
    };
  }

  /** Bounded, cursor-paginated substring search matching `StoragePort.searchMessages`. */
  searchMessages(query: string, options: SearchMessagesOptions): MessageSearchPage {
    this.ensureReady();
    const normalized = normalizeSearchQuery(query);
    const { limit, cursor, maxScan } = options;
    if (!normalized || !Number.isFinite(limit) || limit < 1 || (maxScan !== undefined && (!Number.isFinite(maxScan) || maxScan < 1))) {
      return { messages: [] };
    }

    const scopes = this.resolveSearchScopes(options).filter((linkId) => wellFormed(linkId));
    if (!scopes.length) return { messages: [] };

    const lim = Math.trunc(limit);
    const cap = maxScan !== undefined ? Math.trunc(maxScan) : undefined;
    const useFts = !this.sealed && codePointCount(normalized) >= 3 && !normalized.includes("\0");
    if (useFts) return this.searchViaBoundedFts(normalized, scopes, lim, cursor, cap);
    return this.searchViaScan(normalized, scopes, lim, cursor, cap);
  }

  /** Chats among `linkIds` with a message matching `query` (`ChatTextSearch.found` parity), in `linkIds` order. */
  searchChats(linkIds: readonly string[], query: string): string[] {
    this.ensureReady();
    if (!linkIds.length) return [];
    const normalized = normalizeSearchQuery(query);
    if (!normalized) return [];
    const unique = [...new Set(linkIds)].filter((linkId) => wellFormed(linkId));
    if (!unique.length) return [];
    const useFts = !this.sealed && codePointCount(normalized) >= 3 && !normalized.includes("\0");
    if (!useFts) {
      const hits = new Set(unique.filter((linkId) => this.searchViaScan(normalized, [linkId], 1).messages.length > 0));
      return linkIds.filter((id) => hits.has(id));
    }

    const phrase = ftsTrigramPhrase(normalized);
    const probe = this.stmt(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT ${FTS_PROBE_LIMIT}`)
      .all(`body : ${phrase}`) as { rowid: bigint }[];
    if (!probe.length) return [];

    const wanted = new Set(unique), hits = new Set<string>();
    if (probe.length <= FTS_SELECTIVE_CAP) {
      for (const meta of this.readCandidateMeta(probe.map((r) => r.rowid))) {
        if (!wanted.has(meta.link_id) || hits.has(meta.link_id)) continue;
        if (messageMatchesSearch(this.readCandidateMessage(meta), normalized)) hits.add(meta.link_id);
        if (hits.size === wanted.size) break;
      }
      return linkIds.filter((id) => hits.has(id));
    }

    // High-frequency query: check each requested chat individually without materializing the global posting list.
    const iterNewest = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC, id DESC");
    const getByRowid = this.stmt("SELECT link_id, id, payload FROM messages WHERE rowid = ?");
    for (const linkId of unique) {
      const sProbe = this.stmt(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT ${FTS_PROBE_LIMIT}`)
        .all(`scope_tok : "${ftsScopeToken(linkId)}" AND body : ${phrase}`) as { rowid: bigint }[];
      if (!sProbe.length) continue;
      let matched = false;
      for (const { rowid } of sProbe) {
        const row = getByRowid.get(rowid) as { link_id: string; id: string; payload: Uint8Array } | undefined;
        if (row && row.link_id === linkId && messageMatchesSearch(this.seal.decodeRow(linkId, row.id, row.payload), normalized)) {
          hits.add(linkId);
          matched = true;
          break;
        }
      }
      if (!matched && sProbe.length > FTS_SELECTIVE_CAP) {
        for (const row of iterNewest.iterate(linkId) as Iterable<{ id: string; payload: Uint8Array }>) {
          if (messageMatchesSearch(this.seal.decodeRow(linkId, row.id, row.payload), normalized)) {
            hits.add(linkId);
            break;
          }
        }
      }
    }
    return linkIds.filter((id) => hits.has(id));
  }

  getChatSummary(linkId: string): ChatSummary | undefined {
    this.ensureReady();
    if (!wellFormed(linkId)) return undefined;
    const row = this.stmt("SELECT * FROM chat_summaries WHERE link_id = ?").get(this.seal.linkCol(linkId)) as SummaryRow | undefined;
    return row ? this.decodeSummary(row) : undefined;
  }

  getAllChatSummaries(): ChatSummary[] {
    this.ensureReady();
    const rows = this.stmt("SELECT * FROM chat_summaries").all() as unknown as SummaryRow[];
    return rows.map((row) => this.decodeSummary(row)).sort((a, b) => (a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0));
  }

  addMessage(message: StoredMessage): boolean {
    this.ensureReady();
    this.keptNewest.delete(message.linkId);
    return this.inTx(() => {
      if (this.hasMessage(message.linkId, message.id)) return false;
      this.writeBatch([message]);
      return true;
    });
  }

  putMessage(message: StoredMessage): void { this.putMessages([message]); }

  putMessages(messages: readonly StoredMessage[]): void {
    this.ensureReady();
    for (const m of messages) this.keptNewest.delete(m.linkId);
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
    this.keptNewest.delete(linkId);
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
    this.keptNewest.delete(linkId);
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
    this.keptNewest.delete(linkId);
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
    if (!wellFormed(linkId, messageId)) return;
    this.keptNewest.delete(linkId);
    this.inTx(() => {
      const lCol = this.seal.linkCol(linkId), iCol = this.seal.idCol(linkId, messageId);
      const found = this.stmt("SELECT rowid, payload FROM messages WHERE link_id = ? AND id = ?").get(lCol, iCol) as { rowid: bigint; payload: Uint8Array } | undefined;
      if (!found) return;
      const prev = this.seal.decodeRow(lCol, iCol, found.payload);
      if (!this.sealed && ftsBodyOf(prev)) this.stmt("DELETE FROM messages_fts WHERE rowid = ?").run(found.rowid);
      this.stmt("DELETE FROM messages WHERE rowid = ?").run(found.rowid);
      this.applySummaryDelete(linkId, lCol, rowFlags(prev));
      if (!this.sealed) this.noteDeletedText();
    });
  }

  deleteMessagesForLink(linkId: string): void {
    this.ensureReady();
    if (!wellFormed(linkId)) return;
    this.keptNewest.delete(linkId);
    this.inTx(() => {
      const lCol = this.seal.linkCol(linkId);
      if (!this.sealed) this.stmt("DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE link_id = ?)").run(lCol);
      const res = this.stmt("DELETE FROM messages WHERE link_id = ?").run(lCol);
      this.stmt("DELETE FROM chat_summaries WHERE link_id = ?").run(lCol);
      if (!this.sealed && Number(res.changes) > 0) this.noteDeletedText();
    });
  }

  clearAllMessages(): void {
    this.ensureReady();
    this.keptNewest.clear();
    this.inTx(() => {
      if (!this.sealed) this.stmt("DELETE FROM messages_fts").run();
      const res = this.stmt("DELETE FROM messages").run();
      this.stmt("DELETE FROM chat_summaries").run();
      if (!this.sealed && Number(res.changes) > 0) this.noteDeletedText();
    });
  }

  /**
   * Opens a point-in-time WAL read snapshot for `exportSnapshot` (`profile backup`), streaming `[ [linkId, id], message ]`
   * in IndexedDB key `order` without holding all chats' payloads in memory or blocking concurrent daemon writes.
   */
  exportSnapshotRecords(
    sqlite: typeof import("node:sqlite"),
    order: (a: unknown, b: unknown) => number,
  ): { count: number; iterate(): Generator<[[string, string], StoredMessage]>; close(): void } {
    this.ensureReady();
    const ownReader = this.path !== ":memory:";
    const readerDb = ownReader ? new sqlite.DatabaseSync(this.path, { readOnly: true, readBigInts: true }) : this.db;
    let open = true;
    try {
      if (ownReader) readerDb.exec("BEGIN DEFERRED");
      const count = Number((readerDb.prepare("SELECT count(*) AS n FROM messages").get() as { n: number | bigint }).n);
      const seal = this.seal;
      const sealed = this.sealed;
      return {
        count,
        *iterate() {
          if (!count) return;
          const distinct = readerDb.prepare("SELECT DISTINCT link_id FROM messages").all() as { link_id: string }[];
          const sampleStmt = sealed ? readerDb.prepare("SELECT id, payload FROM messages WHERE link_id = ? LIMIT 1") : null;
          const links = distinct
            .map(({ link_id }) => {
              if (!sealed) return { linkCol: link_id, plainLinkId: link_id };
              const sample = sampleStmt!.get(link_id) as { id: string; payload: Uint8Array };
              return { linkCol: link_id, plainLinkId: seal.decodeRow(link_id, sample.id, sample.payload).linkId };
            })
            .sort((a, b) => order(a.plainLinkId, b.plainLinkId));

          if (!sealed) {
            const headersStmt = readerDb.prepare("SELECT rowid, id FROM messages WHERE link_id = ?");
            const payloadStmt = readerDb.prepare("SELECT payload FROM messages WHERE rowid = ?");
            for (const { linkCol } of links) {
              const headers = (headersStmt.all(linkCol) as { rowid: bigint; id: string }[]).sort((a, b) => order(a.id, b.id));
              for (const h of headers) {
                const row = payloadStmt.get(h.rowid) as { payload: Uint8Array };
                const msg = seal.decodeRow(linkCol, h.id, row.payload);
                yield [[msg.linkId, msg.id], msg];
              }
            }
            return;
          }

          const sealedRowsStmt = readerDb.prepare("SELECT id, payload FROM messages WHERE link_id = ?");
          for (const { linkCol } of links) {
            const decoded = (sealedRowsStmt.all(linkCol) as { id: string; payload: Uint8Array }[])
              .map((r) => seal.decodeRow(linkCol, r.id, r.payload))
              .sort((a, b) => order(a.id, b.id));
            for (const msg of decoded) yield [[msg.linkId, msg.id], msg];
          }
        },
        close() {
          if (!open) return;
          open = false;
          if (ownReader) {
            try { rollback(readerDb); } finally { readerDb.close(); }
          }
        },
      };
    } catch (error) {
      if (ownReader) {
        try { rollback(readerDb); } finally { readerDb.close(); }
      }
      throw error;
    }
  }

  deletedTextSince(): number | undefined {
    return this.ftsDeletedSince;
  }

  onDeletedText(listener: (() => void) | null): void {
    this.deletedTextListener = listener;
  }

  optimizeFts(): void {
    if (this.closed) throw new Error("SQLite message store is closed");
    if (!this.sealed) this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
    this.clearDeletedText();
  }

  sync(): void {
    const { busy } = this.stmt("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number | bigint };
    if (!Number(busy) || this.path === ":memory:" || !existsSync(`${this.path}-wal`)) return;
    const fd = openSync(`${this.path}-wal`, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  scrub(): void {
    if (this.closed) throw new Error("SQLite message store is closed");
    if (!this.sealed) this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
    this.clearDeletedText();
    this.db.exec("VACUUM");
    this.sync();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.deletedTextListener = null;
    this.lock();
    this.keptNewest.clear();
    this.statements.clear();
    this.db.close();
  }

  private ensureReady(): void {
    if (this.closed) throw new Error("SQLite message store is closed");
    this.seal.ensureUnlocked();
  }

  private stmt(sql: string): StatementSync {
    let prepared = this.statements.get(sql);
    if (!prepared) this.statements.set(sql, (prepared = this.db.prepare(sql)));
    return prepared;
  }

  private inTx<T>(work: () => T): T {
    const prevDeletedSince = this.ftsDeletedSince;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = work();
      this.db.exec("COMMIT");
      if (prevDeletedSince === undefined && this.ftsDeletedSince !== undefined) {
        this.deletedTextListener?.();
      }
      return out;
    } catch (error) {
      this.ftsDeletedSince = prevDeletedSince;
      rollback(this.db);
      throw error;
    }
  }

  private getMetaNumber(name: string): number | undefined {
    const row = this.stmt("SELECT value FROM meta WHERE name = ?").get(name) as { value: number | bigint } | undefined;
    return row === undefined ? undefined : Number(row.value);
  }
  private setMeta(name: string, value: number | string | Uint8Array): void {
    this.stmt("INSERT OR REPLACE INTO meta (name, value) VALUES (?, ?)").run(name, value);
  }
  private deleteMeta(name: string): void {
    this.stmt("DELETE FROM meta WHERE name = ?").run(name);
  }
  private noteDeletedText(at = Date.now()): void {
    if (this.sealed || this.ftsDeletedSince !== undefined) return;
    const ts = Math.trunc(at);
    this.setMeta(META_FTS_DELETED_SINCE, ts);
    this.ftsDeletedSince = ts;
  }
  private clearDeletedText(): void {
    if (this.ftsDeletedSince === undefined && this.getMetaNumber(META_FTS_DELETED_SINCE) === undefined) return;
    this.deleteMeta(META_FTS_DELETED_SINCE);
    this.ftsDeletedSince = undefined;
  }

  /**
   * Creates the escrow index's tables and triggers where absent. When one was missing (a store from before them, or one
   * a tool stripped) or `meta` carries another `ESCROW_BLOCK_INDEX_VERSION`, the index is emptied and every row queued,
   * so the next `getEscrowBlockMessages` reads them all once: only the index is rebuilt, the messages stay as they are.
   */
  private openEscrowBlockIndex(): void {
    const present = new Set((this.stmt("SELECT name FROM sqlite_master WHERE name LIKE '%escrow_block%'").all() as { name: string }[]).map((r) => r.name));
    const complete = ESCROW_BLOCK_SCHEMA.every(([, name]) => present.has(name));
    if (complete && this.getMetaNumber(META_ESCROW_BLOCK_INDEX) === ESCROW_BLOCK_INDEX_VERSION) return;
    this.inTx(() => {
      for (const [, , sql] of ESCROW_BLOCK_SCHEMA) this.db.exec(sql);
      this.db.exec("DELETE FROM escrow_block_rows; INSERT OR IGNORE INTO escrow_block_pending (rowid) SELECT rowid FROM messages");
      this.setMeta(META_ESCROW_BLOCK_INDEX, ESCROW_BLOCK_INDEX_VERSION);
    });
  }

  /** Sorts the rows the triggers queued since the last read into `escrow_block_rows`, by `carriesEscrowBlock`. */
  private indexPendingEscrowBlocks(): void {
    if (this.stmt("SELECT 1 FROM escrow_block_pending LIMIT 1").get() === undefined) return;
    this.inTx(() => {
      const keep = this.stmt("INSERT OR REPLACE INTO escrow_block_rows (rowid, link_id) VALUES (?, ?)");
      const drop = this.stmt("DELETE FROM escrow_block_rows WHERE rowid = ?");
      const queued = this.stmt("SELECT m.rowid, m.link_id, m.id, m.payload FROM escrow_block_pending p JOIN messages m ON m.rowid = p.rowid")
        .iterate() as Iterable<{ rowid: bigint; link_id: string; id: string; payload: Uint8Array }>;
      for (const row of queued) {
        let carries = true; // A row that does not decode stays listed, so its chat's read fails as a whole-chat read would.
        try { carries = carriesEscrowBlock(this.seal.decodeRow(row.link_id, row.id, row.payload)); } catch { /* kept */ }
        if (carries) keep.run(row.rowid, row.link_id); else drop.run(row.rowid);
      }
      this.stmt("DELETE FROM escrow_block_pending").run();
    });
  }

  private decodeSummary(row: SummaryRow): ChatSummary {
    return {
      linkId: this.seal.decodeSummaryLabel(row.link_id, row.link_label),
      messageCount: Number(row.message_count), fileCount: Number(row.file_count), framedCount: Number(row.framed_count),
      waitingSendCount: Number(row.waiting_send_count), cardDueCount: Number(row.card_due_count), undeliveredCount: Number(row.undelivered_count),
      lastMessageAt: Number(row.last_message_at), lastSaidAt: Number(row.last_said_at), lastPeerAt: Number(row.last_peer_at), lastMentionAt: Number(row.last_mention_at),
    };
  }

  private resolveSearchScopes(options: SearchMessagesOptions): string[] {
    const { cursor } = options;
    if (options.linkId !== undefined) {
      return cursor && cursor.linkId !== options.linkId ? [] : [options.linkId];
    }
    if (options.linkIds !== undefined) {
      const unique = [...new Set(options.linkIds)];
      if (!cursor) return unique;
      const start = unique.indexOf(cursor.linkId);
      return start < 0 ? [] : unique.slice(start);
    }
    const all = this.getAllChatSummaries().map((s) => s.linkId);
    return cursor ? all.filter((id) => id >= cursor.linkId) : all;
  }

  /** Reads lightweight candidate headers without deserializing row payloads until each candidate is inspected. */
  private readCandidateMeta(rowids: readonly bigint[]): CandidateMeta[] {
    if (!rowids.length) return [];
    const sql = `SELECT rowid, link_id, sort_ts, id FROM messages WHERE rowid IN (${Array(rowids.length).fill("?").join(", ")})`;
    return (this.stmt(sql).all(...rowids) as unknown as CandidateMeta[]).map((r) => ({
      rowid: r.rowid,
      link_id: r.link_id,
      sort_ts: Number(r.sort_ts),
      id: r.id,
    }));
  }

  private readCandidateMessage(meta: CandidateMeta): StoredMessage {
    const row = this.stmt("SELECT payload FROM messages WHERE rowid = ?").get(meta.rowid) as { payload: Uint8Array };
    return this.seal.decodeRow(meta.link_id, meta.id, row.payload);
  }

  /**
   * Bounded trigram search:
   * - Probes `messages_fts` up to `FTS_PROBE_LIMIT` (`257` rowids) first: 0 matches returns at once; `<=256` matches
   *   sorts lightweight row headers and decodes payloads lazily up to `limit` / `maxScan`.
   * - When a term is globally frequent (`>256` matches), each scope probes its scoped FTS list (`<=256` -> lazy header
   *   walk; `>256` -> lazy newest-first `StatementSync.iterate` over `idx_messages_link_time`), so `limit` and `maxScan`
   *   bound both rare and common queries without loading all matches.
   */
  private searchViaBoundedFts(
    normalized: string,
    scopes: readonly string[],
    limit: number,
    cursor?: MessageSearchCursor,
    maxScan?: number,
  ): MessageSearchPage {
    const phrase = ftsTrigramPhrase(normalized);
    const probeStmt = this.stmt(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT ${FTS_PROBE_LIMIT}`);
    const globalProbe = probeStmt.all(`body : ${phrase}`) as { rowid: bigint }[];
    if (!globalProbe.length) return { messages: [] };

    const matches: StoredMessage[] = [];
    let scanned = 0;
    let lastInspected: MessageSearchCursor | undefined;
    let stopped = false;

    const inspectMetaList = (scopeId: string, list: CandidateMeta[], bound?: MessageSearchCursor): boolean => {
      list.sort(sortMetaDesc);
      for (const meta of list) {
        if (bound && (meta.sort_ts > bound.timestamp || (meta.sort_ts === bound.timestamp && meta.id >= bound.id))) continue;
        if (matches.length >= limit || (maxScan !== undefined && scanned >= maxScan)) {
          stopped = true;
          return false;
        }
        scanned++;
        lastInspected = { linkId: scopeId, timestamp: meta.sort_ts, id: meta.id };
        const msg = this.readCandidateMessage(meta);
        if (messageMatchesSearch(msg, normalized)) matches.push(msg);
      }
      return true;
    };

    if (globalProbe.length <= FTS_SELECTIVE_CAP) {
      const wanted = new Set(scopes);
      const byScope = new Map<string, CandidateMeta[]>();
      for (const meta of this.readCandidateMeta(globalProbe.map((r) => r.rowid))) {
        if (!wanted.has(meta.link_id)) continue;
        const list = byScope.get(meta.link_id);
        if (list) list.push(meta); else byScope.set(meta.link_id, [meta]);
      }
      for (let at = 0; at < scopes.length; at++) {
        const scopeId = scopes[at]!;
        const bound = cursor && at === 0 && cursor.linkId === scopeId ? cursor : undefined;
        if (!inspectMetaList(scopeId, byScope.get(scopeId) ?? [], bound)) break;
      }
      return stopped && lastInspected ? { messages: matches, nextCursor: lastInspected } : { messages: matches };
    }

    outer: for (let at = 0; at < scopes.length; at++) {
      const scopeId = scopes[at]!;
      const bound = cursor && at === 0 && cursor.linkId === scopeId ? cursor : undefined;
      const sProbe = probeStmt.all(`scope_tok : "${ftsScopeToken(scopeId)}" AND body : ${phrase}`) as { rowid: bigint }[];
      if (!sProbe.length) continue;
      if (sProbe.length <= FTS_SELECTIVE_CAP) {
        const metas = this.readCandidateMeta(sProbe.map((r) => r.rowid)).filter((m) => m.link_id === scopeId);
        if (!inspectMetaList(scopeId, metas, bound)) break;
        continue;
      }
      const stream = this.rowsNewestFirst(scopeId, bound);
      let misses = 0;
      let switchedToFts = false;
      for (const row of stream) {
        if (matches.length >= limit || (maxScan !== undefined && scanned >= maxScan)) {
          stopped = true;
          break outer;
        }
        scanned++;
        const ts = Number(row.sort_ts);
        lastInspected = { linkId: scopeId, timestamp: ts, id: row.id };
        const msg = this.seal.decodeRow(scopeId, row.id, row.payload);
        if (messageMatchesSearch(msg, normalized)) {
          matches.push(msg);
          misses = 0;
        } else if (++misses >= FTS_SELECTIVE_CAP) {
          // With a `maxScan` too: the rows the index names after the switch count toward it, and a word found only
          // far back is not walked to 512 rows a call (the chat list's search).
          switchedToFts = true;
          break;
        }
      }
      if (switchedToFts) {
        const scopedRows = this.stmt(
          "SELECT m.rowid, m.link_id, m.sort_ts, m.id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?",
        ).all(`scope_tok : "${ftsScopeToken(scopeId)}" AND body : ${phrase}`) as unknown as CandidateMeta[];
        const metas = scopedRows
          .filter((m) => m.link_id === scopeId)
          .map((r) => ({ rowid: r.rowid, link_id: r.link_id, sort_ts: Number(r.sort_ts), id: r.id }));
        if (!inspectMetaList(scopeId, metas, lastInspected)) break outer;
      }
    }
    return stopped && lastInspected ? { messages: matches, nextCursor: lastInspected } : { messages: matches };
  }

  private searchViaScan(
    normalized: string,
    scopes: readonly string[],
    limit: number,
    cursor?: MessageSearchCursor,
    maxScan?: number,
  ): MessageSearchPage {
    const matches: StoredMessage[] = [];
    let scanned = 0;
    let lastInspected: MessageSearchCursor | undefined;
    let stopped = false;

    if (!this.sealed) {
      outerUnsealed: for (let at = 0; at < scopes.length; at++) {
        const scopeId = scopes[at]!;
        const bound = cursor && at === 0 && cursor.linkId === scopeId ? cursor : undefined;
        for (const row of this.rowsNewestFirst(scopeId, bound)) {
          if (matches.length >= limit || (maxScan !== undefined && scanned >= maxScan)) {
            stopped = true;
            break outerUnsealed;
          }
          scanned++;
          const ts = Number(row.sort_ts);
          lastInspected = { linkId: scopeId, timestamp: ts, id: row.id };
          const msg = this.seal.decodeRow(scopeId, row.id, row.payload);
          if (messageMatchesSearch(msg, normalized)) matches.push(msg);
        }
      }
      return stopped && lastInspected ? { messages: matches, nextCursor: lastInspected } : { messages: matches };
    }

    const step = maxScan !== undefined ? Math.max(1, Math.min(64, maxScan + 1)) : 64;
    outerSealed: for (let at = 0; at < scopes.length; at++) {
      const scopeId = scopes[at]!;
      let before: MessageCursor | undefined = cursor && at === 0 && cursor.linkId === scopeId
        ? { timestamp: cursor.timestamp, id: cursor.id }
        : undefined;
      for (;;) {
        const page = this.getMessagePage(scopeId, { limit: step, before });
        if (!page.messages.length) break;
        for (let i = page.messages.length - 1; i >= 0; i--) {
          const row = page.messages[i]!;
          if (matches.length >= limit || (maxScan !== undefined && scanned >= maxScan)) {
            stopped = true;
            break outerSealed;
          }
          scanned++;
          lastInspected = { linkId: scopeId, timestamp: row.timestamp, id: row.id };
          if (messageMatchesSearch(row, normalized)) matches.push(row);
        }
        if (!page.more) break;
        const oldest = page.messages[0]!;
        before = { timestamp: oldest.timestamp, id: oldest.id };
      }
    }
    return stopped && lastInspected ? { messages: matches, nextCursor: lastInspected } : { messages: matches };
  }

  private writeBatch(messages: readonly StoredMessage[]): void {
    const dedup = new Map<string, StoredMessage>();
    for (const m of messages) {
      if (!wellFormed(m.linkId, m.id)) throw new Error("A message id or chat id has a lone surrogate: the SQLite message store keeps well-formed UTF-16 ids only");
      dedup.set(`${m.linkId.length}:${m.linkId}:${m.id}`, m);
    }

    const findExisting = this.stmt("SELECT rowid, payload FROM messages WHERE link_id = ? AND id = ?");
    const insertRow = this.stmt(`INSERT INTO messages (link_id, scope_id, id, sort_ts, sender, file_id, payment_id, wire_id, reply_to, reply_ref, card_kind, frame_t, waiting_send, card_due, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const updateRow = this.stmt(`UPDATE messages SET scope_id = ?, sort_ts = ?, sender = ?, file_id = ?, payment_id = ?, wire_id = ?, reply_to = ?, reply_ref = ?, card_kind = ?, frame_t = ?, waiting_send = ?, card_due = ?, payload = ? WHERE rowid = ?`);
    const deleteFts = this.stmt("DELETE FROM messages_fts WHERE rowid = ?");
    const insertFts = this.stmt("INSERT INTO messages_fts (rowid, scope_tok, body) VALUES (?, ?, ?)");
    // The batch's FTS writes run after all of its `messages` writes. A write that fires the `escrow_block_*` triggers
    // opens a statement journal (on SQLite 3.54 even under `OR FAIL`), whose savepoint makes FTS5 flush its pending terms
    // into a new segment: interleaved, that is one segment per row and an automerge every few rows (bulk writes 3x
    // slower, and the segments of edited or deleted text merged before the fold that scrubs them). In order, a batch
    // flushes once. `[rowid, scope token, body]`; a `null` body deletes the row's terms.
    const ftsWrites: [rowid: number | bigint, scopeTok: string, body: string | null][] = [];

    const summaries = new Map<string, SummaryAcc>();
    for (const message of dedup.values()) {
      const { linkId, id } = message;
      const lCol = this.seal.linkCol(linkId), sCol = this.seal.scopeCol(linkId), iCol = this.seal.idCol(linkId, id);
      const flags = rowFlags(message), senderCol = this.sealed ? null : message.sender;
      const fileCol = this.seal.optTag(`file:${linkId}`, message.file?.id);
      const payCol = this.seal.optTag(`pay:${linkId}`, message.paymentId);
      const wireCol = this.seal.optTag(`wire:${linkId}`, message.wireId);
      const replyCol = this.seal.optTag(`reply:${linkId}`, message.replyTo?.messageId);
      const replyRefCol = this.seal.optTag(`replyRef:${linkId}`, message.replyTo?.id);
      const cardCol = this.seal.optTag("cardKind", message.card?.kind);
      const frameCol = this.seal.optTag(`frame:${linkId}`, message.frame?.t);
      const payload = this.seal.encodeRow(lCol, iCol, message);

      let acc = summaries.get(lCol);
      if (!acc) {
        acc = { linkId, linkCol: lCol, dCount: 0, dFile: 0, dFrame: 0, dWaiting: 0, dCardDue: 0, dUndelivered: 0, maxMessageAt: 0, maxSaidAt: 0, maxPeerAt: 0, maxMentionAt: 0, recompute: { ...RECOMPUTE_NONE } };
        summaries.set(lCol, acc);
      }

      const existing = findExisting.get(lCol, iCol) as { rowid: bigint; payload: Uint8Array } | undefined;
      if (!existing) {
        const res = insertRow.run(lCol, sCol, iCol, flags.ts, senderCol, fileCol, payCol, wireCol, replyCol, replyRefCol, cardCol, frameCol, flags.waitingSend, flags.cardDue, payload);
        if (!this.sealed) { const body = ftsBodyOf(message); if (body) ftsWrites.push([res.lastInsertRowid, ftsScopeToken(linkId), body]); }
        acc.dCount += 1; acc.dFile += flags.hasFile; acc.dFrame += flags.hasFrame;
        acc.dWaiting += flags.waitingSend; acc.dCardDue += flags.cardDue; acc.dUndelivered += flags.undelivered;
      } else {
        const prev = this.seal.decodeRow(lCol, iCol, existing.payload), prevFlags = rowFlags(prev);
        updateRow.run(sCol, flags.ts, senderCol, fileCol, payCol, wireCol, replyCol, replyRefCol, cardCol, frameCol, flags.waitingSend, flags.cardDue, payload, existing.rowid);
        if (!this.sealed) {
          const prevBody = ftsBodyOf(prev), nextBody = ftsBodyOf(message);
          if (prevBody !== nextBody) {
            if (prevBody) {
              ftsWrites.push([existing.rowid, "", null]);
              this.noteDeletedText();
            }
            if (nextBody) ftsWrites.push([existing.rowid, ftsScopeToken(linkId), nextBody]);
          } else if (
            (prev.text && prev.text !== message.text)
            || (prev.replyTo?.snippet && prev.replyTo.snippet !== message.replyTo?.snippet)
          ) {
            this.noteDeletedText();
          }
        }
        acc.dFile += flags.hasFile - prevFlags.hasFile; acc.dFrame += flags.hasFrame - prevFlags.hasFrame;
        acc.dWaiting += flags.waitingSend - prevFlags.waitingSend; acc.dCardDue += flags.cardDue - prevFlags.cardDue;
        acc.dUndelivered += flags.undelivered - prevFlags.undelivered;
        if (flags.ts < prevFlags.ts) acc.recompute.lastMessageAt = true;
        if (flags.saidAt < prevFlags.saidAt) acc.recompute.lastSaidAt = true;
        if (flags.peerAt < prevFlags.peerAt) acc.recompute.lastPeerAt = true;
        if (flags.mentionAt < prevFlags.mentionAt) acc.recompute.lastMentionAt = true;
      }
      if (flags.ts > acc.maxMessageAt) acc.maxMessageAt = flags.ts;
      if (flags.saidAt > acc.maxSaidAt) acc.maxSaidAt = flags.saidAt;
      if (flags.peerAt > acc.maxPeerAt) acc.maxPeerAt = flags.peerAt;
      if (flags.mentionAt > acc.maxMentionAt) acc.maxMentionAt = flags.mentionAt;
    }
    for (const [rowid, scopeTok, body] of ftsWrites) {
      if (body === null) deleteFts.run(rowid);
      else insertFts.run(rowid, scopeTok, body);
    }

    for (const acc of summaries.values()) this.flushSummaryAcc(acc);
  }

  private flushSummaryAcc(acc: SummaryAcc): void {
    const cur = this.stmt("SELECT * FROM chat_summaries WHERE link_id = ?").get(acc.linkCol) as SummaryRow | undefined;
    const recomputing = Object.values(acc.recompute).some(Boolean);
    if (!cur) {
      const batched: SummaryTimestamps = {
        lastMessageAt: acc.maxMessageAt, lastSaidAt: acc.maxSaidAt, lastPeerAt: acc.maxPeerAt, lastMentionAt: acc.maxMentionAt,
      };
      const ts = recomputing ? this.scanSummaryTimestamps(acc.linkCol, RECOMPUTE_ALL, batched) : batched;
      this.stmt(`INSERT INTO chat_summaries (link_id, link_label, message_count, file_count, framed_count, waiting_send_count, card_due_count, undelivered_count, last_message_at, last_said_at, last_peer_at, last_mention_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(acc.linkCol, this.seal.encodeSummaryLabel(acc.linkCol, acc.linkId), acc.dCount, acc.dFile, acc.dFrame, acc.dWaiting, acc.dCardDue, acc.dUndelivered, ts.lastMessageAt, ts.lastSaidAt, ts.lastPeerAt, ts.lastMentionAt);
      return;
    }
    const nextCount = Number(cur.message_count) + acc.dCount;
    if (nextCount <= 0) { this.stmt("DELETE FROM chat_summaries WHERE link_id = ?").run(acc.linkCol); return; }
    const kept: SummaryTimestamps = {
      lastMessageAt: Math.max(Number(cur.last_message_at), acc.maxMessageAt),
      lastSaidAt: Math.max(Number(cur.last_said_at), acc.maxSaidAt),
      lastPeerAt: Math.max(Number(cur.last_peer_at), acc.maxPeerAt),
      lastMentionAt: Math.max(Number(cur.last_mention_at), acc.maxMentionAt),
    };
    const ts = recomputing ? this.scanSummaryTimestamps(acc.linkCol, acc.recompute, kept) : kept;
    this.stmt(`UPDATE chat_summaries SET message_count = ?, file_count = ?, framed_count = ?, waiting_send_count = ?, card_due_count = ?, undelivered_count = ?, last_message_at = ?, last_said_at = ?, last_peer_at = ?, last_mention_at = ? WHERE link_id = ?`)
      .run(nextCount, Math.max(0, Number(cur.file_count) + acc.dFile), Math.max(0, Number(cur.framed_count) + acc.dFrame), Math.max(0, Number(cur.waiting_send_count) + acc.dWaiting), Math.max(0, Number(cur.card_due_count) + acc.dCardDue), Math.max(0, Number(cur.undelivered_count) + acc.dUndelivered), ts.lastMessageAt, ts.lastSaidAt, ts.lastPeerAt, ts.lastMentionAt, acc.linkCol);
  }

  private applySummaryDelete(linkId: string, linkCol: string, prev: RowFlags): void {
    const cur = this.stmt("SELECT * FROM chat_summaries WHERE link_id = ?").get(linkCol) as SummaryRow | undefined;
    if (!cur) return;
    if (Number(cur.message_count) <= 1) { this.stmt("DELETE FROM chat_summaries WHERE link_id = ?").run(linkCol); return; }
    const recompute: SummaryRecompute = {
      lastMessageAt: prev.ts >= Number(cur.last_message_at),
      lastSaidAt: prev.saidAt > 0 && prev.saidAt >= Number(cur.last_said_at),
      lastPeerAt: prev.peerAt > 0 && prev.peerAt >= Number(cur.last_peer_at),
      lastMentionAt: prev.mentionAt > 0 && prev.mentionAt >= Number(cur.last_mention_at),
    };
    this.flushSummaryAcc({
      linkId, linkCol, dCount: -1, dFile: -prev.hasFile, dFrame: -prev.hasFrame, dWaiting: -prev.waitingSend,
      dCardDue: -prev.cardDue, dUndelivered: -prev.undelivered, maxMessageAt: 0, maxSaidAt: 0, maxPeerAt: 0, maxMentionAt: 0, recompute,
    });
  }

  /**
   * Reads the timestamps in `recompute` back from the chat's rows, newest first, and stops once each is found; the
   * others keep their `kept` value. A 1:1 chat has no mention, so scanning for one would decode every row.
   */
  private scanSummaryTimestamps(linkCol: string, recompute: Readonly<SummaryRecompute>, kept: SummaryTimestamps): SummaryTimestamps {
    let lastMessageAt = recompute.lastMessageAt ? undefined : kept.lastMessageAt;
    let lastSaidAt = recompute.lastSaidAt ? undefined : kept.lastSaidAt;
    let lastPeerAt = recompute.lastPeerAt ? undefined : kept.lastPeerAt;
    let lastMentionAt = recompute.lastMentionAt ? undefined : kept.lastMentionAt;
    for (const row of this.stmt("SELECT id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC, id DESC").iterate(linkCol) as Iterable<{ id: string; payload: Uint8Array }>) {
      if (lastMessageAt !== undefined && lastSaidAt !== undefined && lastPeerAt !== undefined && lastMentionAt !== undefined) break;
      const f = rowFlags(this.seal.decodeRow(linkCol, row.id, row.payload));
      lastMessageAt ??= f.ts;
      if (f.saidAt > 0) lastSaidAt ??= f.saidAt;
      if (f.peerAt > 0) lastPeerAt ??= f.peerAt;
      if (f.mentionAt > 0) lastMentionAt ??= f.mentionAt;
    }
    return { lastMessageAt: lastMessageAt ?? 0, lastSaidAt: lastSaidAt ?? 0, lastPeerAt: lastPeerAt ?? 0, lastMentionAt: lastMentionAt ?? 0 };
  }

  /**
   * An unsealed chat's rows newest first, strictly below `bound` when given, streamed lazily. Each `sort_ts` tie group is
   * held until the next row shows it complete and is ordered in JS (UTF-16) when one of its ids is non-ASCII.
   */
  private *rowsNewestFirst(linkCol: string, bound?: MessageCursor): Generator<{ sort_ts: number; id: string; payload: Uint8Array }> {
    type Row = { sort_ts: number; id: string; payload: Uint8Array };
    const stream = (bound
      ? this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? AND sort_ts <= ? ORDER BY sort_ts DESC, id DESC").iterate(linkCol, bound.timestamp)
      : this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC, id DESC").iterate(linkCol)
    ) as Iterable<Row>;
    const settle = (ties: Row[]): Row[] => {
      const kept = bound?.id === undefined ? ties
        : ties.filter((row) => Number(row.sort_ts) < bound.timestamp || row.id < bound.id!);
      return kept.some((row) => nonAscii(row.id)) ? kept.sort((a, b) => (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)) : kept;
    };
    let ties: Row[] = [];
    for (const row of stream) {
      if (ties.length && Number(ties[0]!.sort_ts) !== Number(row.sort_ts)) {
        yield* settle(ties);
        ties = [];
      }
      ties.push(row);
    }
    yield* settle(ties);
  }

  /** A page whose ties at one `sort_ts` are ordered in JS (UTF-16), as sealed id tags and non-ASCII ids need. */
  private messagePageInJsOrder(linkCol: string, limit: number, before?: MessageCursor): MessagePage {
    const collected: StoredMessage[] = [];
    if (before?.id !== undefined) {
      const beforeId = before.id;
      const ties = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, before.timestamp) as { id: string; payload: Uint8Array }[];
      collected.push(...ties.map((r) => this.seal.decodeRow(linkCol, r.id, r.payload)).filter((m) => m.id < beforeId).sort(sortMessagesDesc));
      if (collected.length > limit) return { messages: collected.slice(0, limit).reverse(), more: true };
    }
    const need = limit + 1 - collected.length;
    const below = (before === undefined
      ? this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? ORDER BY sort_ts DESC LIMIT ?").all(linkCol, need)
      : this.stmt("SELECT sort_ts, id, payload FROM messages WHERE link_id = ? AND sort_ts < ? ORDER BY sort_ts DESC LIMIT ?").all(linkCol, before.timestamp, need)
    ) as { sort_ts: number; id: string; payload: Uint8Array }[];
    if (!below.length) return { messages: collected.slice(0, limit).reverse(), more: false };
    const cutTs = Number(below.at(-1)!.sort_ts);
    const aboveCut = below.filter((r) => Number(r.sort_ts) > cutTs).map((r) => this.seal.decodeRow(linkCol, r.id, r.payload)).sort(sortMessagesDesc);
    const atCut = (this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, cutTs) as { id: string; payload: Uint8Array }[])
      .map((r) => this.seal.decodeRow(linkCol, r.id, r.payload)).sort(sortMessagesDesc);
    const merged = [...collected, ...aboveCut, ...atCut];
    const more = merged.length > limit || this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND sort_ts < ? LIMIT 1").get(linkCol, cutTs) !== undefined;
    return { messages: merged.slice(0, limit).reverse(), more };
  }

  private messagePageAfterInJsOrder(linkCol: string, limit: number, after: MessageCursor, before?: MessageCursor): MessagePage {
    const withinBefore = (m: StoredMessage): boolean =>
      before === undefined || (before.id === undefined ? m.timestamp < before.timestamp : m.timestamp < before.timestamp || (m.timestamp === before.timestamp && m.id < before.id));
    const collected: StoredMessage[] = [];
    if (after.id !== undefined) {
      const afterId = after.id;
      const ties = this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, after.timestamp) as { id: string; payload: Uint8Array }[];
      collected.push(...ties.map((r) => this.seal.decodeRow(linkCol, r.id, r.payload)).filter((m) => m.id > afterId && withinBefore(m)).sort(sortMessagesAsc));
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
    const beforeCut = belowRows.filter((r) => Number(r.sort_ts) < cutTs).map((r) => this.seal.decodeRow(linkCol, r.id, r.payload)).sort(sortMessagesAsc);
    const atCut = (this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, cutTs) as { id: string; payload: Uint8Array }[])
      .map((r) => this.seal.decodeRow(linkCol, r.id, r.payload)).filter(withinBefore).sort(sortMessagesAsc);
    const merged = [...collected, ...beforeCut, ...atCut];
    const hasMoreAbove = before === undefined
      ? this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND sort_ts > ? LIMIT 1").get(linkCol, cutTs) !== undefined
      : this.stmt("SELECT 1 FROM messages WHERE link_id = ? AND sort_ts > ? AND sort_ts < ? LIMIT 1").get(linkCol, cutTs, before.timestamp) !== undefined
        || (before.id !== undefined && cutTs < before.timestamp && (this.stmt("SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts = ?").all(linkCol, before.timestamp) as { id: string; payload: Uint8Array }[])
          .some((r) => withinBefore(this.seal.decodeRow(linkCol, r.id, r.payload))));
    return { messages: merged.slice(0, limit), more: merged.length > limit || hasMoreAbove };
  }
}

/** Async `StoragePort` message adapter checked against `StoragePort` by TypeScript. */
export class SqliteStoragePort implements MessageStoragePort {
  constructor(readonly store: SqliteMessageStore) {}
  keepNewest(limit: number): void { this.store.keepNewest(limit); }
  takeNewest(): Map<string, MessagePage> { return this.store.takeNewest(); }
  async getMessages(linkId: string): Promise<StoredMessage[]> { return this.store.getMessages(linkId); }
  async hasMessage(linkId: string, id: string): Promise<boolean> { return this.store.hasMessage(linkId, id); }
  async getMessage(linkId: string, id: string): Promise<StoredMessage | undefined> { return this.store.getMessage(linkId, id); }
  async getMessagesById(linkId: string, ids: readonly string[]): Promise<(StoredMessage | undefined)[]> { return this.store.getMessagesById(linkId, ids); }
  async getMessagePage(linkId: string, options: MessagePageQuery): Promise<MessagePage> { return this.store.getMessagePage(linkId, options); }
  async getMessagePageAfter(linkId: string, options: MessagePageAfterQuery): Promise<MessagePage> { return this.store.getMessagePageAfter(linkId, options); }
  async getCardMessages(): Promise<StoredMessage[]> { return this.store.getCardMessages(); }
  async getFileMessages(linkId: string): Promise<StoredMessage[]> { return this.store.getFileMessages(linkId); }
  async getFramedMessages(linkId: string): Promise<StoredMessage[]> { return this.store.getFramedMessages(linkId); }
  async getEscrowBlockMessages(linkId: string): Promise<StoredMessage[]> { return this.store.getEscrowBlockMessages(linkId); }
  async findByFileId(linkId: string, fileId: string): Promise<StoredMessage | undefined> { return this.store.findByFileId(linkId, fileId); }
  async findByPaymentId(linkId: string, paymentId: string, options?: FindByPaymentOptions): Promise<StoredMessage | undefined> { return this.store.findByPaymentId(linkId, paymentId, options); }
  async findByWireId(linkId: string, wireId: string): Promise<StoredMessage[]> { return this.store.findByWireId(linkId, wireId); }
  async findByReplyTo(linkId: string, targetMessageId: string): Promise<StoredMessage[]> { return this.store.findByReplyTo(linkId, targetMessageId); }
  async searchMessages(query: string, options: SearchMessagesOptions): Promise<MessageSearchPage> { return this.store.searchMessages(query, options); }
  async getMessageSummary(linkId: string, options?: MessageSummaryOptions): Promise<ChatMessageSummary> { return this.store.getMessageSummary(linkId, options); }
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

/** Composes `SqliteMessageStore` with a delegate for links, groups, services, and settings to form a full `StoragePort`. */
export function createSqliteStoragePort(
  store: SqliteMessageStore,
  delegate: Omit<StoragePort, keyof MessageStoragePort>,
): StoragePort {
  const msgPort = store.asStoragePort();
  return {
    ...delegate,
    async deleteLink(linkId: string): Promise<void> {
      await delegate.deleteLink(linkId);
      store.deleteMessagesForLink(linkId);
    },
    async deleteGroup(groupId: string): Promise<void> {
      await delegate.deleteGroup(groupId);
      store.deleteMessagesForLink(`group:${groupId}`);
    },
    getMessages: (linkId) => msgPort.getMessages(linkId),
    keepNewest: (limit) => msgPort.keepNewest(limit),
    takeNewest: () => msgPort.takeNewest(),
    hasMessage: (linkId, id) => msgPort.hasMessage(linkId, id),
    getMessage: (linkId, id) => msgPort.getMessage(linkId, id),
    getMessagesById: (linkId, ids) => msgPort.getMessagesById(linkId, ids),
    getMessagePage: (linkId, options) => msgPort.getMessagePage(linkId, options),
    getMessagePageAfter: (linkId, options) => msgPort.getMessagePageAfter(linkId, options),
    getCardMessages: () => msgPort.getCardMessages(),
    getFileMessages: (linkId) => msgPort.getFileMessages(linkId),
    getFramedMessages: (linkId) => msgPort.getFramedMessages(linkId),
    getEscrowBlockMessages: (linkId) => msgPort.getEscrowBlockMessages(linkId),
    findByFileId: (linkId, fileId) => msgPort.findByFileId(linkId, fileId),
    findByPaymentId: (linkId, paymentId, options) => msgPort.findByPaymentId(linkId, paymentId, options),
    findByWireId: (linkId, wireId) => msgPort.findByWireId(linkId, wireId),
    findByReplyTo: (linkId, targetMessageId) => msgPort.findByReplyTo(linkId, targetMessageId),
    searchMessages: (query, options) => msgPort.searchMessages(query, options),
    getMessageSummary: (linkId, options) => msgPort.getMessageSummary(linkId, options),
    addMessage: (message) => msgPort.addMessage(message),
    putMessage: (message) => msgPort.putMessage(message),
    updateDelivery: (linkId, id, delivery, deliveryError, extra) => msgPort.updateDelivery(linkId, id, delivery, deliveryError, extra),
    patchMessage: (linkId, id, change, relaxed) => msgPort.patchMessage(linkId, id, change, relaxed),
    patchMessages: (linkId, ids, change) => msgPort.patchMessages(linkId, ids, change),
    deleteMessage: (linkId, messageId) => msgPort.deleteMessage(linkId, messageId),
  };
}
