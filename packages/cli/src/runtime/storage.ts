import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DefaultSerializer, deserialize, serialize } from "node:v8";
import { IDBFactory, IDBKeyRange, IDBTransaction } from "fake-indexeddb";
import { importLegacyCliMessages } from "./messageStoreLegacy";
import type { SqliteMessageStore } from "./messageStoreSqlite";
import { loadSqlite, openRowFile, rowRecords, type RowFile } from "./rows";
import { handOut, openTreeFile, openTreeReader, rollback, SqlTree, type TreeFile } from "./sqlTree";

/**
 * IndexedDB for the engine on Node, kept on disk.
 *
 * The engine (and the wallet SDKs under it) speak IndexedDB. fake-indexeddb gives the exact semantics in memory;
 * this module makes it durable with a snapshot and an append-only journal in the profile's folder:
 *
 * - every committed read-write transaction appends its puts, deletes and clears to `journal.bin` and is fsynced
 *   before the transaction's `complete` event reaches the engine (a Cashu proof saved is a proof on disk); one opened
 *   with `durability: "relaxed"` is appended at once and synced with the next one, or within a second. The sync runs
 *   off the thread, and the transactions that commit while one runs share the next (`shareSync`). One that commits
 *   while a fold or a Blob's entry waits in the store's queue is written behind it, and completes with the sync after;
 * - a schema change (an upgrade, a deleted database) writes a whole new `snapshot.bin` instead;
 * - at start the snapshot is loaded and the journal replayed. A short journal that is whole stays as it is, and so
 *   does the snapshot; a long one, or one whose last entry was cut short, is folded into a fresh snapshot first;
 * - a close leaves a short journal too, with a mark at its end that says the store was closed: the rows are on disk
 *   already, and writing the whole snapshot again for them would add megabytes of disk writes to every command;
 * - a chat's ratchet keys are forgotten as they are used (WISP 4xx), and an append-only journal would keep each one: a
 *   journal that holds a ratchet state is folded once the snapshot is an hour old, at a write, a close or a start;
 * - a chat, a message or a service deleted stays readable in an append-only journal, which has what was written before,
 *   and so does a secret a settings row is written again without (an x401 credential, a link's or a wallet's seed, a
 *   TURN password): a journal that holds such a delete or a settings write is folded once the snapshot is an hour old,
 *   at a write, a close or a start;
 * - a journal begins by naming the snapshot it follows: one found beside another snapshot is in that snapshot already
 *   (the process died between writing the snapshot and removing the journal), and is not replayed over it; and rows.db
 *   names the snapshot a fold took its transactions there with: one found whole beside the old one (the process died
 *   before it took its place) takes it at the next start;
 * - the engine's messages and file states, and their indexes, are kept in `rows.db` (SQLite: ./sqlTree.ts), not in memory: their
 *   store's tree and its indexes' are SQL trees in place of fake-indexeddb's, and the snapshot (format 3) says only that
 *   they are there. A transaction's writes go to SQLite once the journal has them (each entry is numbered, and SQLite
 *   says which it holds: a replay skips those). A profile's snapshot of format 1 (every value inline) or 2 (values in
 *   rows) is moved at its first open; a Node without `node:sqlite` keeps format 1.
 *
 * Only one process may hold a profile's store: the caller takes the profile lock first (see `profiles.ts`).
 * fake-indexeddb is pinned: this reaches into its raw classes, and `storage.test.ts` checks them.
 */

type Key = unknown;
type Op =
  | { db: string; store: string; kind: "put"; key: Key; value: unknown }
  | { db: string; store: string; kind: "delete"; key: Key }
  | { db: string; store: string; kind: "clear"; seq?: number };

interface RawRecord { key: Key; value: unknown }
interface RawIndex {
  name: string; rawObjectStore: RawStore; initialize(transaction: unknown): void; keyPath: string | string[]; multiEntry: boolean; unique: boolean; initialized: boolean; deleted: boolean;
  records: RawRecordStore; storeRecord(record: RawRecord): void;
  getAllValues(range: unknown, count: number | undefined, direction: string | undefined): unknown[];
}
interface RawNode { record: RawRecord; left: RawNode | undefined; right: RawNode | undefined; parent: RawNode | undefined; deleted: boolean; red: boolean }
interface RawRecordStore {
  values(range?: unknown, direction?: string): Iterable<RawRecord>; clear(): unknown;
  get(key: Key): RawRecord | undefined;
  put(record: RawRecord, noOverwrite?: boolean): RawRecord | undefined;
  delete(key: Key): RawRecord[];
  deleteByValue(key: Key): RawRecord[];
  records: { _root: RawNode | undefined; _numNodes: number; _numTombstones: number; delete(record: RawRecord): void };
  keysAreUnique: boolean;
}
interface RawStore {
  name: string; keyPath: string | string[] | null; autoIncrement: boolean; deleted: boolean;
  keyGenerator: { num: number } | null; rawIndexes: Map<string, RawIndex>; records: RawRecordStore; rawDatabase: RawDatabase;
  storeRecord(record: { key: Key; value: unknown }, noOverwrite: boolean, rollbackLog?: unknown[]): Key;
  deleteRecord(key: Key, rollbackLog?: unknown[]): void;
  clear(rollbackLog?: unknown[]): void;
  getValue(key: Key): unknown;
  getAllValues(range: unknown, count: number | undefined, direction: string | undefined): unknown[];
}
interface RawDatabase { name: string; version: number; rawObjectStores: Map<string, RawStore>; transactions: unknown[] }
/** A transaction as fake-indexeddb's scheduler sees it. */
interface RawScheduled { _started: boolean; _state: string; mode: IDBTransactionMode; _scope: Set<string>; _start(): void; addEventListener(type: string, listener: () => void): void }
interface SchedulingDatabase { transactions: RawScheduled[]; processTransactions(event?: unknown): void }
interface SchedulingConnection { _rawDatabase: SchedulingDatabase; transaction(names: string | string[], mode?: IDBTransactionMode, options?: unknown): RawScheduled }
type RawTransaction = IDBTransaction & { durability?: string; _rollbackLog: unknown[]; _state: string; db: { _rawDatabase: RawDatabase } };
interface RawClasses {
  Database: new (name: string, version: number) => RawDatabase;
  ObjectStore: new (db: RawDatabase, name: string, keyPath: string | string[] | null, autoIncrement: boolean) => RawStore;
  Index: new (store: RawStore, name: string, keyPath: string | string[], multiEntry: boolean, unique: boolean) => RawIndex;
  RecordStore: new (keysAreUnique: boolean) => RawRecordStore;
  /** fake-indexeddb's IDBDatabase (a connection). */
  Connection: { prototype: IDBDatabase };
  /** fake-indexeddb's ConstraintError, which a tree throws for a key already there. */
  constraintError: new () => Error;
}

interface SnapshotIndex { name: string; keyPath: string | string[]; multiEntry: boolean; unique: boolean }
/**
 * A store kept on disk (format 2): its records' keys in key order, each one's row (-1 for one kept inline: a value with
 * a Blob), the inline values by position, and each index's entries in its own order, as [index key, record position].
 */
interface SnapshotRows { keys: Key[]; ids: number[]; inline: [number, unknown][]; indexes: Record<string, [Key, number][]> }
/** `onDisk`: its records and its indexes' entries are in rows.db (format 3). */
interface SnapshotStore { name: string; keyPath: string | string[] | null; autoIncrement: boolean; keyGenerator: number | null; indexes: SnapshotIndex[]; records: [Key, unknown][]; rows?: SnapshotRows; onDisk?: true }
/**
 * `journal`: the name a journal that follows this snapshot begins with (absent in one an older version wrote).
 * `format`: 1, every value inline; 2, the stores kept on disk have their values in `rows.db`; 3, their records and index
 * entries too. An older ghostly refuses 2 and 3.
 * `messagesSqlite`: set once this profile's messages live in `messages.sqlite` so a missing or empty file is refused.
 */
interface Snapshot { format: 1 | 2 | 3; journal?: string; messagesSqlite?: true; databases: { name: string; version: number; stores: SnapshotStore[] }[] }

const SNAPSHOT = "snapshot.bin";
const JOURNAL = "journal.bin";
const ROWS = "rows.db";
/**
 * The stores kept in `rows.db` by default: the engine's messages, and each file's state (its transfer and files/3
 * record), which grew the heap by every file ever sent or received. Not the files store: a file small enough to hold
 * whole is a Blob in its record, which SQLite does not take.
 */
const ON_DISK = new Set(["messages", "fileState"]);
/** A journal past this is folded into the snapshot at the next quiet moment. */
const COMPACT_BYTES = 32 * 1024 * 1024;
/** A journal up to this is kept at close and at start: replaying it costs less than writing the snapshot again. */
const KEEP_BYTES = 1024 * 1024;
/** The chat row's field that holds its ratchet, as a journal's bytes spell it. Another row that says the word only folds early. */
const RATCHET = "ratchetState";
/**
 * How long a used ratchet state may stay on the disk while the store is in use, so a profile folder copied later opens
 * nothing older. The time a fold blocks does not set this (tens of milliseconds at 100,000 messages, which are not in
 * the snapshot); its disk writes do: 4 MB on that profile, so about 100 MB a day at this hour and 600 MB at 10 minutes.
 */
const RATCHET_FOLD_MS = 60 * 60_000;
/** The stores whose rows a delete means gone from the disk: the chats (their seed, their ratchet), their messages, the services. */
const FORGOTTEN = new Set(["links", "messages", "services"]);
/**
 * The stores whose rows a write means gone from the disk as they were: the settings, where every secret the profile
 * seals is kept (an x401 credential and its key, a contact link's, a DID's or an identity proof's seed, a wallet's or a
 * card's) and the TURN password, each removed by writing its row again without it.
 */
const REWRITTEN = new Set(["settings"]);
/**
 * How long what a delete of a chat or a message (or a settings write) took may stay in the journal while the store is
 * in use, so a profile folder copied later holds nothing older. The hour is the ratchet's, for the same reason.
 */
const DELETE_FOLD_MS = 60 * 60_000;
/**
 * The database a journal's close mark names. No profile has it, so a replay skips the mark (an older version's too:
 * it skips an op whose store it does not find).
 */
const CLOSED = "__ghostly_closed__";
/** The database a journal's first entry names, with the snapshot the journal follows: skipped by a replay as the mark is. */
const FOLLOWS = "__ghostly_journal__";
/** The database an entry's first op names, with the entry's number (`seq`): SQLite's trees hold the entries up to theirs. */
const SEQ = "__ghostly_entry__";
/** How many times `peekStores` reads a store that a fold changed under it. */
const PEEK_TRIES = 5;
/** How long `close` waits for the transactions still running: one left open for good does not keep the process. */
const CLOSE_WAIT_MS = 5_000;
/** Records an export reads and serializes in one turn of the event loop, then writes: a few milliseconds' worth. */
const EXPORT_PAGE = 256;
/** How long a fold's snapshot serializes records before it writes them and lets the daemon's other work run. */
const PAGE_MS = 5;
/** How long a relaxed transaction's entry may wait for a sync when no other transaction brings one. */
const RELAXED_SYNC_MS = 1_000;
/**
 * How long the trees' layers wait for the ones after them before they go to SQLite, all in one SQLite transaction. One
 * per journal entry (a message's send, each of its delivery steps, its read) rewrote the pages each touched: ~80 KB of
 * rows.db's WAL per message, and a checkpoint on the daemon's thread (30-150 ms) every ~50 messages. The journal holds
 * them meanwhile, and reads find them in their layers.
 */
const APPLY_MS = 250;
const BLOB = "__ghostlyBlob";
const RANGE = "__ghostlyRange";
const PROBE = "__ghostly_storage_probe__";

export interface PersistentIndexedDb {
  readonly factory: IDBFactory;
  /** The journal found at open did not end with a close mark: the process before this one did not close the store (killed, a power cut). */
  readonly recovered: boolean;
  /** Waits for writes that carried a Blob (read asynchronously) to reach the disk. */
  flush(): Promise<void>;
  /**
   * Folds the journal into a fresh snapshot. `scrub`: rows.db is written again whole first, so that nothing deleted is
   * left in its pages (`TreeFile.scrub`).
   */
  compact(options?: { scrub?: boolean }): Promise<void>;
  /** Flushes, marks the journal closed (or folds it, once it is long), and stops writing: the process is about to leave. */
  close(): Promise<void>;
  /** Bytes of the journal now, for tests and `ghostly status`. */
  journalBytes(): number;
  /**
   * The whole store as one snapshot of format 1 (every value inline, `rows.db` read), written to `path`: a backup's
   * store, which any ghostly can restore.
   */
  exportSnapshot(path: string): Promise<void>;
}

export interface StoreOptions {
  /** The stores kept in `rows.db`, records and indexes: by default the engine's messages and file states (`ON_DISK`). */
  rowsOnDisk?: (db: string, store: string) => boolean;
  /** Native SQLite message store owning `"ghostly"`/`"messages"`; when set, IndexedDB stops mirroring or journaling messages. */
  messageStore?: SqliteMessageStore;
  /** True on the first start of a profile just unpacked by `profile restore` (`RESTORED_MARK`), before its `messages.sqlite` exists. */
  restored?: boolean;
}

/**
 * Opens the store in `dir` (created 0700; files 0600) and installs it as this process's `indexedDB` and
 * `IDBKeyRange`. Call once, before anything touches IndexedDB.
 */
export async function openPersistentIndexedDb(dir: string, options: StoreOptions = {}): Promise<PersistentIndexedDb> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const factory = new IDBFactory();
  const raw = factory as unknown as { _databases: Map<string, RawDatabase> };
  const classes = await probeClasses(factory);
  dropIndexEntriesByRecord(classes, (a, b) => factory.cmp(a, b));
  readWithoutCopy(classes);
  startInOnePass(classes);
  const order = keyOrder((a, b) => factory.cmp(a, b));

  // Found before it is opened: opening makes it, and a snapshot that names it needs the file it named.
  const rowsPath = join(dir, ROWS);
  const rowsFound = existsSync(rowsPath);
  const sqlite = await loadSqlite();
  const trees: TreeFile | null = sqlite ? openTreeFile(sqlite, rowsPath, classes.constraintError) : null;
  const messageStore = options.messageStore;
  const delegated = (dbName: string, storeName: string) => messageStore !== undefined && dbName === "ghostly" && storeName === "messages";
  const baseOnDisk = options.rowsOnDisk ?? ((_db: string, store: string) => ON_DISK.has(store));
  const onDisk = (dbName: string, storeName: string) => !delegated(dbName, storeName) && baseOnDisk(dbName, storeName);
  // This store's own databases only: the hooks are on fake-indexeddb's shared classes, and another store opened in the
  // process (a test's) must not move this one's records into its rows.db.
  const ownsStore = (store: RawStore) => raw._databases.get(store.rawDatabase.name) === store.rawDatabase;
  const disk = (store: RawStore) => trees !== null && ownsStore(store) && onDisk(store.rawDatabase.name, store.name);
  const ownedMessages = (store: RawStore) => writing && ownsStore(store) && delegated(store.rawDatabase.name, store.name);
  /** The number of the last journal entry made: SQLite says which ones its trees hold (`TreeFile.applied`). */
  let seq = trees?.applied() ?? 0;

  let writing = true;
  let restoring = true;
  let journalFd: number | null = null;
  let queue: Promise<void> = Promise.resolve();
  let queued = 0;
  let schemaDirty = false;
  /** A write to the journal or the snapshot failed: what is held is not all on disk, and only a whole snapshot makes it so. */
  let unsaved = false;
  /** Set while the journal holds relaxed entries no sync has covered yet. */
  let relaxed: ReturnType<typeof setTimeout> | null = null;
  /** The `complete`s of transactions whose entries the running sync does not cover: the next one does. */
  let unsynced: (() => void)[] = [];
  /** The syncs running off the thread, one after another, until no `complete` waits for one. */
  let syncing: Promise<void> | null = null;
  /** The `complete`s of transactions whose entries wait in the queue (`append`). */
  let held = 0;
  /** The last journal entry whose layers wait for `applying` to take them to SQLite. */
  let applyUpTo = 0;
  let applying: ReturnType<typeof setTimeout> | null = null;
  let messageDeleteFold: ReturnType<typeof setTimeout> | null = null;
  /** The journal holds a chat's ratchet state, and with the next one it holds a key already used. */
  let holdsRatchet = false;
  /** The journal holds a delete of a chat or a message (or a settings write), and what came before it with it. */
  let holdsDelete = false;
  /** The exports under way (a backup's), each holding rows.db as it was when it began (`openTreeReader`). */
  const exporting = new Set<Promise<void>>();
  /** The scrubs' folds queued or under way: an export begins after them (`exportSnapshot`). */
  const scrubbing = new Set<Promise<void>>();
  /** The scrub's fold asked for that has not begun yet: a scrub asked meanwhile is that one (`compact`). */
  let nextScrub: Promise<void> | null = null;
  const pending = new WeakMap<unknown[], Op[]>();

  const snapshotPath = join(dir, SNAPSHOT);
  const journalPath = join(dir, JOURNAL);
  const temporaryPath = snapshotPath + ".tmp";
  /** The last entry the snapshot on disk holds: one that waited behind its fold is not written to the journal after it. */
  let foldedUpTo = 0;
  const snapshotAge = () => Date.now() - (statSync(snapshotPath, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  const ratchetDue = () => holdsRatchet && snapshotAge() >= RATCHET_FOLD_MS;
  const messageDeleteDue = () => {
    const since = messageStore?.deletedTextSince();
    return since !== undefined && Date.now() - since >= DELETE_FOLD_MS;
  };
  const deleteDue = () => (holdsDelete && snapshotAge() >= DELETE_FOLD_MS) || messageDeleteDue();
  const scheduleMessageDeleteFold = () => {
    if (messageDeleteFold) { clearTimeout(messageDeleteFold); messageDeleteFold = null; }
    if (!writing || !messageStore) return;
    const since = messageStore.deletedTextSince();
    if (since === undefined) return;
    const wait = Math.max(0, DELETE_FOLD_MS - (Date.now() - since));
    messageDeleteFold = setTimeout(() => {
      messageDeleteFold = null;
      if (writing && messageDeleteDue()) void enqueue(writeSnapshot);
      else scheduleMessageDeleteFold();
    }, wait).unref();
  };

  // A process killed in a fold after rows.db took its transactions, before its snapshot (written whole and synced) took
  // the old one's place: rows.db names that snapshot. It is what the store is, and the old journal is in it; the old
  // snapshot and journal brought those transactions back half (their writes in rows.db, not the rest).
  const foldedTo = trees?.snapshot();
  if (foldedTo !== undefined && existsSync(temporaryPath) && journalNamed(temporaryPath) === foldedTo) {
    renameSync(temporaryPath, snapshotPath);
    rmSync(journalPath, { force: true });
  }

  // Load what the disk holds before any connection opens; a snapshot with no journal after it is already what is held.
  const snapshotFound = existsSync(snapshotPath), journalFound = existsSync(journalPath);
  const saved = snapshotFound ? (deserialize(readFileSync(snapshotPath)) as Snapshot) : null;
  let journal = journalFound ? readFileSync(journalPath) : null;
  /** The name of the snapshot on disk, which its journal begins with. */
  let snapshotName = saved?.journal;
  const named = journal ? follows(journal) : undefined;
  // A journal that names another snapshot is in this one already: replayed, it would put back rows as they were before
  // what came between (an upgrade that rewrote them). The process that left it died while it folded.
  const folded = named !== undefined && snapshotName !== undefined && named !== snapshotName;
  if (folded) { rmSync(journalPath, { force: true }); journal = null; }

  const savedMessagesStore = saved?.databases.find((d) => d.name === "ghostly")?.stores.find((s) => s.name === "messages");
  if (!options.restored && saved?.messagesSqlite && messageStore && !messageStore.existedAtOpen) {
    trees?.db.close();
    if (!rowsFound) for (const file of [rowsPath, `${rowsPath}-wal`, `${rowsPath}-shm`]) rmSync(file, { force: true });
    throw new Error("This profile's store is missing messages.sqlite (beside snapshot.bin): its messages cannot be read. Restore the profile from a backup.");
  }
  const holdsMessagesSqlite = Boolean(messageStore || saved?.messagesSqlite);
  const hadLegacyMessages = messageStore !== undefined && (
    Boolean(savedMessagesStore && (savedMessagesStore.onDisk || savedMessagesStore.rows || savedMessagesStore.records.length > 0))
    || Boolean(journal && journalTouchesStore(journal, "ghostly", "messages"))
  );
  if (hadLegacyMessages && !messageStore!.isMigratedFromLegacy()) {
    await importLegacyCliMessages(dir, messageStore!);
    messageStore!.markMigratedFromLegacy();
    messageStore!.sync();
  } else if (hadLegacyMessages && messageStore!.wasMigratedAtOpen) {
    // Re-import any rows written to legacy files after initial migration (e.g. a temporary CLI downgrade or direct fixture).
    await importLegacyCliMessages(dir, messageStore!, { force: true });
    messageStore!.sync();
  }

  // A snapshot of format 2 reads its values from the rows it names, once: they move into the trees at this open.
  const rows: RowFile | null = sqlite && saved?.format === 2 && rowsFound ? openRowFile(sqlite, rowsPath) : null;
  /** Stores kept on disk that a snapshot of format 1 had inline, written straight into rows.db by `restore`. */
  let restoredToDisk = false;
  try {
    if (saved) restoredToDisk = restore(classes, raw._databases, saved, order, { trees, rows, made: rows ? rowRecords(rows) : null, rowsFound, attach: attachTrees, onDisk, delegated });
  } catch (error) {
    rows?.close();
    trees?.db.close();
    // Made by this open: a second one must refuse as this one did, not find an empty file and read nothing.
    if (!rowsFound) for (const file of [rowsPath, `${rowsPath}-wal`, `${rowsPath}-shm`]) rmSync(file, { force: true });
    throw error;
  }
  // Trees just written from a snapshot of format 1 hold that snapshot and nothing after it: the whole journal replays.
  const replayed = journal ? replay(raw._databases, journal, order, { applied: restoredToDisk ? 0 : seq, onTrees, delegated }) : { end: 0, closed: !folded, seq: 0, deletes: false };
  // What the journal had for the trees and SQLite did not: written now, numbered as its last entry.
  seq = Math.max(seq, replayed.seq);
  if (trees) { trees.complete(null, seq); trees.apply(seq); }
  // Stores kept on disk still in memory (a snapshot of format 1 or 2, and the journal replayed over it): moved now.
  let moved = restoredToDisk;
  if (trees) for (const db of raw._databases.values()) for (const store of db.rawObjectStores.values()) if (!store.deleted && disk(store) && !onTrees(store)) { toDisk(store); moved = true; }
  restoring = false;
  /** Whether the journal on disk says the store is closed: nothing was written since its mark, or there is none. */
  let marked = replayed.closed;
  // A journal cut short is never appended to: what came after the torn bytes could not be read back. Nor one that
  // does not name this snapshot (an older version's).
  holdsRatchet = !!journal?.includes(RATCHET);
  holdsDelete = replayed.deletes;
  const kept = !!journal && named !== undefined && named === snapshotName && replayed.end === journal.length && journal.length <= KEEP_BYTES && !ratchetDue() && !deleteDue();
  const needsSqliteMark = messageStore !== undefined && !saved?.messagesSqlite;
  const rewrite = (journal && !kept) || !snapshotFound || moved || hadLegacyMessages || needsSqliteMark || messageDeleteDue();
  if (rewrite) await writeSnapshot(hadLegacyMessages);
  rows?.close();
  // Format 2's rows: in the trees now, and the snapshot that named them is gone.
  if (rows && rewrite) {
    trees!.db.exec("DROP TABLE IF EXISTS rows");
    if (hadLegacyMessages) { trees!.scrub(); trees!.sync(); }
  }
  messageStore?.onDeletedText(scheduleMessageDeleteFold);
  scheduleMessageDeleteFold();

  // Record what each read-write transaction does, keyed by its rollback log (one array per transaction).
  const storeProto = classes.ObjectStore.prototype as RawStore;
  const storeRecord = storeProto.storeRecord;
  const deleteRecord = storeProto.deleteRecord;
  const clear = storeProto.clear;
  const opsOf = (log: unknown[]) => {
    let ops = pending.get(log);
    if (!ops) pending.set(log, (ops = []));
    return ops;
  };
  /**
   * A write to a store kept on disk goes to its trees' layer of this transaction (its rollback log names it): a store
   * made since the open (an upgrade) moves to the trees at its first write.
   */
  function owned<T>(store: RawStore, rollbackLog: unknown[] | undefined, work: () => T): T {
    if (!disk(store)) return work();
    if (!onTrees(store)) toDisk(store);
    if (!rollbackLog) return work();
    trees!.owner = rollbackLog;
    try { return work(); } finally { trees!.owner = null; }
  }
  storeProto.storeRecord = function (this: RawStore, record, noOverwrite, rollbackLog) {
    const key = owned(this, rollbackLog, () => storeRecord.call(this, record, noOverwrite, rollbackLog));
    if (rollbackLog && !restoring && !ownedMessages(this)) opsOf(rollbackLog).push({ db: this.rawDatabase.name, store: this.name, kind: "put", key, value: record.value });
    return key;
  };
  storeProto.deleteRecord = function (this: RawStore, key, rollbackLog) {
    owned(this, rollbackLog, () => deleteRecord.call(this, key, rollbackLog));
    if (rollbackLog && !restoring && !ownedMessages(this)) opsOf(rollbackLog).push({ db: this.rawDatabase.name, store: this.name, kind: "delete", key: keyToDisk(key) });
  };
  storeProto.clear = function (this: RawStore, rollbackLog) {
    owned(this, rollbackLog, () => clear.call(this, rollbackLog));
    if (ownedMessages(this)) {
      if (!restoring) messageStore!.clearAllMessages();
      return;
    }
    if (rollbackLog && !restoring) opsOf(rollbackLog).push({ db: this.rawDatabase.name, store: this.name, kind: "clear" });
  };
  // An index made on a store kept on disk (an upgrade) is a tree there too, emptied of what an earlier one of its name left.
  const indexProto = classes.Index.prototype as RawIndex;
  const initialize = indexProto.initialize;
  indexProto.initialize = function (this: RawIndex, transaction: unknown) {
    const store = this.rawObjectStore;
    if (disk(store) && onTrees(store) && !(this.records.records instanceof SqlTree)) {
      const tree = trees!.tree(trees!.treeId(store.rawDatabase.name, store.name, this.name), this.records.keysAreUnique, true);
      tree.clear();
      attachTree(this.records, tree, true);
    }
    return initialize.call(this, transaction);
  };

  // The transaction's `complete` is where it becomes durable: written before the engine hears of it.
  const txProto = IDBTransaction.prototype as unknown as { dispatchEvent(event: Event): boolean };
  const dispatch = txProto.dispatchEvent;
  txProto.dispatchEvent = function (this: RawTransaction, event: Event) {
    if (event.type === "complete" && writing) {
      let entry = 0, waits = false;
      if (this.mode === "versionchange") {
        schemaDirty = true;
        // A schema change goes to a snapshot, not the journal: what it wrote in the trees (an index filled) goes now.
        if (trees) { trees.complete(this._rollbackLog, ++seq); written(seq); }
      } else {
        const ops = pending.get(this._rollbackLog);
        // Nothing journaled, yet its trees' layer may be open: a put a unique index refused, written and undone. Left
        // open, it stays this transaction's, and every later write to the store would throw.
        if (!ops?.length) trees?.abort(this._rollbackLog);
        if (ops?.length) entry = ++seq;
        const appended = ops?.length ? append(ops, this.durability === "relaxed", entry, this._rollbackLog, () => dispatch.call(this, event)) : null;
        if (appended && typeof appended === "object") return refuse(this, appended.error, event);
        waits = appended !== null;
        if (appended === "unsynced") shareSync(() => { written(entry); dispatch.call(this, event); });
      }
      pending.delete(this._rollbackLog);
      if (schemaDirty) void enqueue(writeSnapshot);
      if (waits) {
        // Its entry is not on the disk yet: in the journal, until a sync covers it, or in the queue, behind a fold or
        // a Blob's write. The engine hears `complete` once it is. The store has its writes already, so the transactions
        // waiting for this one start now.
        (this.db._rawDatabase as unknown as SchedulingDatabase).processTransactions(event);
        return true;
      }
    } else if (event.type === "abort") {
      pending.delete(this._rollbackLog);
      trees?.abort(this._rollbackLog);
    }
    // A finished transaction leaves its database's list by fake-indexeddb itself (6.2.7 on): kept, each held its
    // requests, results and rollback log, and a daemon's heap grew by about 100 KB a message (storage.test.ts).
    return dispatch.call(this, event);
  };
  const deleteDatabase = factory.deleteDatabase.bind(factory);
  factory.deleteDatabase = (name: string) => {
    const request = deleteDatabase(name);
    request.addEventListener("success", () => { schemaDirty = true; void enqueue(writeSnapshot); });
    return request;
  };

  /**
   * A committed transaction's entry, numbered `entry` (its first op says so, where there are trees), from the
   * transaction whose rollback log is `owner`. Written at once, it may fail (a full disk): the reason is given back,
   * and the transaction is to be refused, not completed. "unsynced": written, and its `complete` waits for a sync.
   * "queued": written behind what the queue holds (a fold, a Blob's entry), and `complete` called once a sync covers it: what
   * completed before was on no disk while the fold waited for the sync in flight, and a process killed then lost a
   * text the engine had told the contact it held.
   */
  function append(ops: Op[], lazy: boolean, entry: number, owner: unknown[], complete: () => void): { error: unknown } | "unsynced" | "queued" | null {
    const deleting = ops.some(deletes);
    holdsDelete ||= deleting;
    if (trees) ops = [{ db: SEQ, store: "", kind: "clear", seq: entry }, ...ops];
    if (queued === 0 && !ops.some((op) => op.kind === "put" && hasBlob(op.value))) {
      let done: boolean;
      try { done = writeEntry(serialize(ops), lazy ? "lazy" : "shared"); } catch (error) { return { error }; }
      trees?.complete(owner, entry);
      // SQLite takes its writes once the journal's sync covers them (`shareSync`).
      if (done && !lazy) return "unsynced";
      if (done) written(entry);
      return null;
    }
    trees?.complete(owner, entry);
    held++;
    const done = () => { held--; complete(); };
    let sharing = false;
    void enqueue(async () => {
      try {
        // In the snapshot of the fold it waited behind, and in rows.db: replayed over that snapshot, which holds the
        // transactions after it too, it brought back what they changed (a file's record, renamed, without its state).
        if (entry <= foldedUpTo) return;
        if (writeEntry(serialize(await Promise.all(ops.map(async (op) => (op.kind === "put" ? { ...op, value: await blobsToDisk(op.value) } : op)))), lazy ? "lazy" : "shared")) {
          // A fold it waited behind cleared the mark, with a snapshot taken before it: the new journal holds its delete.
          holdsDelete ||= deleting;
          // Synced off the thread with the entries written behind it: synced in place, one by one, 800 writes that
          // committed during a fold held the daemon 2.9 s (3.4 s in all, 0.2 s with no fold).
          if (!lazy) { sharing = true; shareSync(() => { written(entry); done(); }); return; }
          written(entry);
        }
      } catch (error) {
        // Too late to refuse it (the transactions after it ran on what it wrote): the store is folded into a whole
        // snapshot before its `complete` goes, as when a sync fails.
        failed(error);
        await writeSnapshot().catch(failed);
      }
    }).then(() => { if (!sharing) done(); });
    return "queued";
  }

  /**
   * A transaction whose entry the disk did not take: what it wrote is undone (as fake-indexeddb's own abort does), and
   * it ends with an `abort` in place of its `complete`, with a QuotaExceededError, as a browser's out of room does. It
   * completed, before: the engine answered done for a change that was held but not on disk (a full disk under a
   * daemon), and a restart lost it.
   */
  function refuse(transaction: RawTransaction, error: unknown, complete: Event): boolean {
    failed(error);
    for (const undo of transaction._rollbackLog.reverse()) (undo as () => void)();
    const reason = (error as { code?: unknown } | null)?.code === "ENOSPC" ? `No room left on the disk of ${dir}: free some space, then try again` : `This change could not be saved in ${dir}`;
    (transaction as { error: DOMException }).error = Object.assign(new DOMException(reason, "QuotaExceededError"), { cause: error });
    const abort = new (complete.constructor as new (type: string, init: EventInit) => Event)("abort", { bubbles: true, cancelable: false });
    (abort as unknown as { eventPath: unknown[] }).eventPath = [transaction.db];
    return transaction.dispatchEvent(abort);
  }

  /**
   * The journal has entry `entry`: the trees' layers up to it go to SQLite within `APPLY_MS`, with the entries written
   * meanwhile. One that fails stays in memory, where reads find it, and goes with the next entry, or before the next
   * snapshot (which fails without it). A process that dies first replays them from the journal.
   */
  function written(entry: number) {
    if (!trees || !writing) return;
    applyUpTo = Math.max(applyUpTo, entry);
    applying ??= setTimeout(applyNow, APPLY_MS).unref();
  }

  function applyNow() {
    if (applying) { clearTimeout(applying); applying = null; }
    if (!trees || !writing) return;
    try { trees.apply(applyUpTo); } catch (error) { failed(error); }
  }

  /** Whether a store's records are in the trees already. */
  function onTrees(store: RawStore): boolean {
    return store.records.records instanceof SqlTree;
  }

  /** A tree in place of fake-indexeddb's in a record store; its `clear` and (an index's) `deleteByValue` with it. */
  function attachTree(records: RawRecordStore, tree: SqlTree, index: boolean) {
    (records as unknown as { records: unknown }).records = tree;
    records.clear = () => { const deleted = [...tree.getAllRecords()]; tree.clear(); return deleted; };
    if (index) records.deleteByValue = (key: Key) => tree.deleteByValue((key instanceof IDBKeyRange ? key : IDBKeyRange.only(key)) as never);
  }

  /** A store whose records and index entries are in rows.db already (a snapshot of format 3): its trees attached. */
  function attachTrees(store: RawStore) {
    const db = store.rawDatabase.name;
    attachTree(store.records, trees!.tree(trees!.treeId(db, store.name), true, false), false);
    for (const index of store.rawIndexes.values()) if (!index.deleted) attachTree(index.records, trees!.tree(trees!.treeId(db, store.name, index.name), index.records.keysAreUnique, true), true);
  }

  /** A store kept on disk, held in memory: its records and index entries written to rows.db, its trees in place. */
  function toDisk(store: RawStore) {
    const db = store.rawDatabase.name;
    const indexes = [...store.rawIndexes.values()].filter((index) => !index.deleted);
    const id = trees!.treeId(db, store.name), ids = indexes.map((index) => trees!.treeId(db, store.name, index.name));
    trees!.db.exec("BEGIN");
    try {
      trees!.load(id, store.records.values(), false, true);
      indexes.forEach((index, at) => trees!.load(ids[at]!, index.records.values(), true, index.records.keysAreUnique));
      trees!.db.exec("COMMIT");
    } catch (error) { rollback(trees!.db); throw error; }
    attachTree(store.records, trees!.tree(id, true, false), false);
    indexes.forEach((index, at) => attachTree(index.records, trees!.tree(ids[at]!, index.records.keysAreUnique, true), true));
  }

  /** The trees of the stores and indexes the schema has now: the others are swept after a snapshot. */
  function liveTrees(): Set<number> {
    const keep = new Set<number>();
    for (const db of raw._databases.values()) for (const store of db.rawObjectStores.values()) {
      if (store.deleted || !onTrees(store)) continue;
      keep.add((store.records.records as unknown as SqlTree).id);
      for (const index of store.rawIndexes.values()) if (!index.deleted && index.records.records instanceof SqlTree) keep.add((index.records.records as unknown as SqlTree).id);
    }
    return keep;
  }

  function enqueue(work: () => Promise<void> | void): Promise<void> {
    queued++;
    queue = queue.then(work).catch(failed).finally(() => { queued--; });
    return queue;
  }

  function failed(error: unknown) {
    unsaved = true;
    process.stderr.write(`ghostly: storage write failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }

  /**
   * `sync`: "now", synced before this returns; "shared", synced by the caller through `shareSync`; "lazy", a relaxed
   * transaction's entry. A sync blocks the whole process for milliseconds, and what such a transaction wrote can be
   * made again (the event set's note of a message it already reported): written, it outlives the process; a power cut
   * may take its last second. Its sync, a second later, runs off the thread as a shared one does.
   */
  function writeEntry(entry: Buffer, sync: "now" | "shared" | "lazy" = "now"): boolean {
    const lazy = sync === "lazy";
    if (!writing) return false;
    let whole = -1;
    try {
      if (journalFd === null) journalFd = openSync(journalPath, "a", 0o600);
      whole = fstatSync(journalFd).size;
      if (snapshotName !== undefined && whole === 0) writeAll(journalFd, framed(serialize([{ db: FOLLOWS, store: "", kind: "clear", snapshot: snapshotName }])));
      marked = false;
      writeAll(journalFd, framed(entry));
      if (sync === "now") syncNow();
    } catch (error) {
      // What this entry said is not on disk. The part of it that is goes: what is appended behind a cut entry is not
      // read back, and the next entry (once there is room) must be.
      unsaved = true;
      if (journalFd !== null && whole >= 0) try { ftruncateSync(journalFd, whole); } catch { /* the snapshot at close makes it whole */ }
      throw error;
    }
    // Off the thread too: synced in place, the second's relaxed entries held the whole daemon for as long as a busy
    // disk took to take them, 1 to 2 s at a time while a file came in, and texts, one-shots and the links waited.
    if (lazy) relaxed ??= setTimeout(() => { relaxed = null; shareSync(() => {}); }, RELAXED_SYNC_MS).unref();
    holdsRatchet ||= entry.includes(RATCHET);
    if (statSync(journalPath).size > COMPACT_BYTES || ratchetDue() || deleteDue()) void enqueue(writeSnapshot);
    return true;
  }

  function syncNow() {
    if (relaxed) { clearTimeout(relaxed); relaxed = null; }
    if (journalFd !== null) fsyncSync(journalFd);
  }

  /**
   * `done` (a transaction's `complete`) once a sync covers what the journal has now. A sync blocked the whole process
   * (5 ms on a Mac's SSD, where it flushes the drive's cache), one per transaction: 8 sends at once went no faster than
   * 1, and every other call waited behind them. It runs off the thread now, and every entry written while it runs
   * goes with the next one. One that fails leaves what the journal has unsure: the store is folded into a whole
   * snapshot before the `complete`s go (they go even if that fails, as a queued entry's does).
   */
  function shareSync(done: () => void) {
    unsynced.push(done);
    syncing ??= (async () => {
      while (unsynced.length) {
        const batch = unsynced;
        unsynced = [];
        if (relaxed) { clearTimeout(relaxed); relaxed = null; }
        const fd = journalFd;
        try {
          if (fd !== null) await new Promise<void>((resolve, reject) => fsync(fd, (error) => (error ? reject(error) : resolve())));
        } catch (error) {
          failed(error);
          // The entries written while it ran are no surer: they go with the fold too. None is written straight to the
          // journal while the fold waits in the queue, so none is left for another sync.
          const folded = [...batch, ...unsynced.splice(0)];
          void enqueue(writeSnapshot).then(() => { for (const complete of folded) complete(); });
          continue;
        }
        for (const complete of batch) complete();
      }
      syncing = null;
    })();
  }

  /** Resolves once no sync runs: a snapshot or a close may take the journal's place. */
  async function synced() {
    while (syncing) await syncing;
  }

  async function writeSnapshot(scrub = false) {
    const dirty = schemaDirty;
    schemaDirty = false;
    try { await snapshotToDisk(scrub); } catch (error) {
      schemaDirty ||= dirty;
      throw error;
    }
  }

  /** A store's part of a snapshot, all but its records. */
  function storeMeta(store: RawStore): Omit<SnapshotStore, "records"> {
    const live = [...store.rawIndexes.values()].filter((index) => !index.deleted);
    return {
      name: store.name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, keyGenerator: store.keyGenerator?.num ?? null,
      indexes: live.map(({ name, keyPath, multiEntry, unique }) => ({ name, keyPath, multiEntry, unique })),
    };
  }

  /**
   * What is held, as a snapshot of format 3: the stores kept on disk say only that they are. `upTo`: the last entry it
   * holds, the transactions whose layers go to the trees with it.
   */
  async function capture(journalName: string): Promise<{ snapshot: Snapshot; upTo: number }> {
    await unwritten();
    const snapshot: Snapshot = {
      format: 1,
      journal: journalName,
      ...(holdsMessagesSqlite ? { messagesSqlite: true } : {}),
      databases: [],
    };
    const held: SnapshotStore[] = [];
    for (const db of raw._databases.values()) {
      if (db.name === PROBE) continue;
      const stores: SnapshotStore[] = [];
      for (const store of db.rawObjectStores.values()) {
        if (store.deleted) continue;
        if (disk(store)) {
          if (!onTrees(store)) toDisk(store);
          stores.push({ ...storeMeta(store), records: [], onDisk: true });
          snapshot.format = 3;
          continue;
        }
        const saved: SnapshotStore = { ...storeMeta(store), records: treeRecords(store.records).map(({ key, value }) => [key, value]) };
        stores.push(saved);
        held.push(saved);
      }
      snapshot.databases.push({ name: db.name, version: db.version, stores });
    }
    // The records were read in this turn: a transaction that commits while their Blobs are written is not in them.
    const upTo = seq;
    // Only a value that holds a Blob waits for it: an await for each of 300,000 notes held the thread 130 ms.
    for (const store of held) for (const record of store.records) if (hasBlob(record[1])) record[1] = await blobsToDisk(record[1]);
    return { snapshot, upTo };
  }

  /**
   * The whole store as a snapshot of format 1 (every value inline, `rows.db` read), written to `file` as it is read: a
   * page of records serialized and written at a time. Built whole and serialized in one turn, an export of 400,000
   * messages held the store as objects and its serialized copy at once (+340 MB) and the daemon for 390 ms.
   */
  async function exportTo(file: FileHandle) {
    // Everything is taken in this turn, one point in time: the records held in memory (their Blobs read after), and
    // the stores in rows.db as a reader of it now with their finished transactions' layers, read a page at a time after.
    // An export of 100,000 messages read them all in one turn: the daemon answered nothing for 1.1-1.7 s.
    type SqliteMsgExport = ReturnType<SqliteMessageStore["exportSnapshotRecords"]>;
    const databases: { name: string; version: number; stores: { meta: Omit<SnapshotStore, "records">; records: RawRecord[] | SqlTree | SqliteMsgExport }[] }[] = [];
    let reader: TreeFile | null = null;
    let msgReader: SqliteMsgExport | null = null;
    await unwritten();
    try {
      const [{ hasDataKey }, { openRow }] = await Promise.all([
        import("@ghostly/browser/engine/dataKey"),
        import("@ghostly/browser/engine/sealedRows"),
      ]);
      const decryptRows = hasDataKey();
      for (const db of raw._databases.values()) {
        if (db.name === PROBE) continue;
        const stores: (typeof databases)[number]["stores"] = [];
        for (const store of db.rawObjectStores.values()) {
          if (store.deleted) continue;
          if (delegated(db.name, store.name) && sqlite) {
            msgReader = messageStore!.exportSnapshotRecords(sqlite, order);
            stores.push({ meta: storeMeta(store), records: msgReader });
            continue;
          }
          if (!onTrees(store)) { stores.push({ meta: storeMeta(store), records: Array.from(store.records.values(), ({ key, value }) => ({ key, value })) }); continue; }
          reader ??= openTreeReader(sqlite!, rowsPath, classes.constraintError);
          stores.push({ meta: storeMeta(store), records: (store.records.records as unknown as SqlTree).at(reader) });
        }
        databases.push({ name: db.name, version: db.version, stores });
      }
      const out = new SnapshotWriter(file);
      out.begin("o");
      out.value("format", 1);
      out.key("databases");
      out.begin("A", databases.length);
      for (const db of databases) {
        out.begin("o");
        out.value("name", db.name);
        out.value("version", db.version);
        out.key("stores");
        out.begin("A", db.stores.length);
        for (const { meta, records } of db.stores) {
          out.begin("o");
          for (const [key, value] of Object.entries(meta)) out.value(key, value);
          out.key("records");
          if ("iterate" in records) {
            const count = records.count;
            out.begin("A", count);
            let written = 0;
            for (const [key, rawMsg] of records.iterate()) {
              const opened = decryptRows && db.name === "ghostly" ? await openRow(meta.name, rawMsg) : rawMsg;
              const value = hasBlob(opened) ? await blobsToDisk(opened) : opened;
              out.item([key, value]);
              if (++written % EXPORT_PAGE === 0) await out.flush();
            }
            if (written !== count) throw new Error("The store changed while it was exported: try again");
            out.end("A", count);
            out.end("o", Object.keys(meta).length + 1);
            continue;
          }
          // The count first, as v8 writes an array: a tree's from the same reader, at the same point in time.
          const count = Array.isArray(records) ? records.length : records.size();
          out.begin("A", count);
          let written = 0;
          for (const record of Array.isArray(records) ? records : records.getAllRecords()) {
            const rawValue = decryptRows && db.name === "ghostly" && record.value && typeof record.value === "object"
              ? await openRow(meta.name, record.value as Record<string, unknown>)
              : record.value;
            // rows.db holds no Blob, but may hold an object with the marker's key: it goes out in a marker too.
            let value = Array.isArray(records) || hasBlob(rawValue) ? await blobsToDisk(rawValue) : rawValue;
            // A chat's ratchet (WISP 4xx) is this profile's alone, here: a backup never carries it, so a restored copy
            // seals with keys of its own, never the ones this profile goes on using.
            if (meta.name === "links" && value && typeof value === "object" && "ratchetState" in value) {
              const { ratchetState: _ratchet, ...link } = value as Record<string, unknown>;
              value = link;
            }
            out.item([record.key, value]);
            if (++written % EXPORT_PAGE === 0) await out.flush();
          }
          if (written !== count) throw new Error("The store changed while it was exported: try again");
          out.end("A", count);
          out.end("o", Object.keys(meta).length + 1);
        }
        out.end("A", db.stores.length);
        out.end("o", 3);
      }
      out.end("A", databases.length);
      out.end("o", 2);
      await out.flush();
    } finally {
      msgReader?.close();
      reader?.db.close();
    }
  }

  async function snapshotToDisk(scrub = false) {
    // The journal is closed and removed below: not while a sync runs on it.
    await synced();
    // The snapshot holds what the journal's entries said, the relaxed ones too: no sync of them runs while it is written.
    if (relaxed) { clearTimeout(relaxed); relaxed = null; }
    if (messageDeleteFold) { clearTimeout(messageDeleteFold); messageDeleteFold = null; }
    const name = randomBytes(8).toString("hex");
    const { snapshot, upTo } = await capture(name);
    // The trees the schema has at this point in time, as the snapshot names them.
    const live = trees ? liveTrees() : null;
    // What is held now is in this snapshot: a write that fails while it is written says so again (one that fails it, too).
    unsaved = false;
    // A page at a time, and synced off the thread: serialized whole and synced in place, the hourly fold of a profile
    // with 100,000 notes in the event hub's seen set held the daemon 218 ms (835 ms at 300,000). The transactions that
    // commit meanwhile wait behind it in the queue (`append`), so the journal it replaces gets none of them.
    const file = await open(temporaryPath, "w", 0o600);
    try { await writeSnapshotTo(file, snapshot); await file.sync(); } finally { await file.close(); }
    if (trees) {
      // Every transaction the snapshot holds goes to the trees, and to the disk, in the turn the snapshot takes the
      // journal's place: also one whose entry waits behind this snapshot in the queue (the snapshot holds what it did
      // elsewhere). Its entry, written after, is then one SQLite holds, which a replay skips. Not before the snapshot is
      // written: a process killed meanwhile came back to the old snapshot and journal, without such a transaction, and
      // to rows.db with it, half of it (a file's state deleted, its record kept). rows.db names this snapshot with
      // them: a process killed before the rename below comes back to it (at open).
      trees.apply(upTo, name);
    }
    try {
      if (scrub) {
        trees?.scrub();
        messageStore?.scrub();
      } else {
        if (messageStore?.deletedTextSince() !== undefined) messageStore.optimizeFts();
        messageStore?.sync();
      }
      trees?.sync();
      renameSync(temporaryPath, snapshotPath);
    } catch (error) {
      // The fold did not take the journal's place: the store goes on writing to it. Left on disk, that snapshot is the
      // one rows.db names, and a process killed later came back to it, the journal dropped: every transaction completed
      // since the failure lost its writes outside rows.db (a purge's VACUUM with no room for its copy, a rename refused).
      rmSync(temporaryPath, { force: true });
      throw error;
    }
    foldedUpTo = upTo;
    // Trees of stores and indexes gone from the schema: once no snapshot on disk names them, nor the schema now.
    try {
      if (live) {
        const keep = new Set([...live, ...liveTrees()]);
        if (trees!.sweep(keep) && scrub) { trees!.scrub(); trees!.sync(); }
      }
    } catch (error) { process.stderr.write(`ghostly: storage: old trees not removed: ${error instanceof Error ? error.message : String(error)}\n`); }
    snapshotName = name;
    if (relaxed) { clearTimeout(relaxed); relaxed = null; }
    if (messageDeleteFold) { clearTimeout(messageDeleteFold); messageDeleteFold = null; }
    if (journalFd !== null) { closeSync(journalFd); journalFd = null; }
    rmSync(journalPath, { force: true });
    marked = true;
    holdsRatchet = false;
    holdsDelete = false;
    scheduleMessageDeleteFold();
  }

  /** What `close` leaves: a short journal with the mark at its end, synced (its relaxed entries too), or a fresh snapshot. */
  async function leave() {
    await synced();
    if (schemaDirty || unsaved || journalBytes() > KEEP_BYTES || ratchetDue() || deleteDue()) return writeSnapshot();
    if (marked) return;
    writeEntry(serialize([{ db: CLOSED, store: "", kind: "clear" }] satisfies Op[]));
    marked = true;
  }

  function journalBytes() {
    return existsSync(journalPath) ? statSync(journalPath).size : 0;
  }

  /**
   * Resolves once no transaction is left to run. The engine does not wait for every write (`void db.deleteLink(…)`),
   * and fake-indexeddb runs a transaction on a later turn of the event loop: a command that closed in the turn it wrote
   * in (no chat to say goodbye to) took its last snapshot before the write, and answered done for what was not on disk.
   * Two quiet turns in a row: a write that begins when another ends (a chat's messages after its row) is seen too.
   */
  async function settled() {
    const until = Date.now() + CLOSE_WAIT_MS;
    for (let quiet = 0; quiet < 2 && Date.now() < until; ) {
      await new Promise((resolve) => setImmediate(resolve));
      quiet = busy() ? 0 : quiet + 1;
    }
  }

  /**
   * Resolves in a turn where no running transaction has written to a store held in memory (or after `CLOSE_WAIT_MS`):
   * fake-indexeddb puts its writes in the records at once and takes them back if it aborts. A fold read them meanwhile,
   * and its snapshot kept what the transaction never committed (a refused write, after a restart), or a part of what it
   * did (its other part in the journal entry a process killed then never wrote). One that commits meanwhile waits behind
   * the fold in the queue (`append`): the snapshot holds it, whole.
   */
  async function unwritten() {
    const until = Date.now() + CLOSE_WAIT_MS;
    while (Date.now() < until && writesHeld()) await new Promise((resolve) => setImmediate(resolve));
  }

  function writesHeld() {
    return [...raw._databases.values()].some((db) => db.transactions.some((transaction) => {
      const { _state, _rollbackLog } = transaction as RawTransaction;
      return _state !== "finished" && !!pending.get(_rollbackLog)?.some((op) => { const store = db.rawObjectStores.get(op.store); return !store || !disk(store); });
    }));
  }

  /** Whether a transaction is running or waiting to, or for the sync or the queued write that tells the engine it completed. */
  function busy() {
    return syncing !== null || held > 0 || [...raw._databases.values()].some((db) => db.transactions.some((transaction) => (transaction as RawTransaction)._state !== "finished"));
  }

  const installed = globalThis as unknown as Record<string, unknown>;
  installed.indexedDB = factory;
  installed.IDBKeyRange = IDBKeyRange;

  return {
    factory,
    recovered: !replayed.closed,
    flush: () => queue,
    async compact(options) {
      // After the transactions running now: the fold is whole.
      await settled();
      const scrub = options?.scrub === true;
      // A scrub asked while another waits to begin is that one: it captures the store after this caller's writes. Each
      // `message delete --purge` wrote rows.db again whole, the thread held: ten sent at once held the daemon 15 s at
      // 100,000 messages, 4.6 s of it in one stretch.
      if (scrub && nextScrub) return nextScrub;
      const fold = (async () => {
        // A scrub's checkpoint stops at an export's reader: rows.db kept the pages from before it, a purged text in them,
        // after `message delete --purge` answered. It waits for the exports under way here, out of the queue: the writes
        // meanwhile do not wait with it. One that begins later waits for the fold (`scrubbing`, set in this same turn):
        // waited for in the queue, a backup begun while the fold was written held every write for its whole export.
        while (scrub && exporting.size) await Promise.allSettled(exporting);
        // The caller reads the snapshot next (a backup): a fold that failed is its failure, not a line on stderr.
        let thrown: { error: unknown } | null = null;
        const queued = enqueue(() => {
          // Begun: a scrub asked from now on may come after what this one captures.
          if (scrub) nextScrub = null;
          return writeSnapshot(scrub).catch((error: unknown) => { thrown = { error }; throw error; });
        });
        if (scrub) scrubbing.add(queued);
        try { await queued; } finally { scrubbing.delete(queued); }
        if (thrown) throw (thrown as { error: unknown }).error;
      })();
      if (scrub) nextScrub = fold;
      return fold;
    },
    async close() {
      // Once: what comes after (a second close) finds the rows closed, and nothing left to write.
      if (!writing) return;
      if (messageDeleteFold) { clearTimeout(messageDeleteFold); messageDeleteFold = null; }
      messageStore?.onDeletedText(null);
      await settled();
      await enqueue(leave);
      // rows.db up to date at close: the next start has nothing of the journal to put in it again.
      applyNow();
      writing = false;
      if (journalFd !== null) { closeSync(journalFd); journalFd = null; }
      trees?.db.close();
      messageStore?.close();
    },
    journalBytes,
    async exportSnapshot(path: string) {
      await settled();
      // Not before a scrub's fold: it reads rows.db once the purged text is out of it. None begins between this wait
      // and the export's reader (`exporting`, below): no turn passes.
      while (scrubbing.size) await Promise.allSettled(scrubbing);
      // Written and synced off the thread: 215 ms of the export of 100,000 messages, in one turn when it was sync.
      const run = (async () => {
        const file = await open(path, "w", 0o600);
        try { await exportTo(file); await file.sync(); } finally { await file.close(); }
      })();
      exporting.add(run);
      try { await run; } finally { exporting.delete(run); }
    },
  };
}

/** Writes every byte: one write may take only a part (a disk nearly full). */
function writeAll(fd: number, bytes: Buffer) {
  for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
}

/**
 * A snapshot to `file`, its records `EXPORT_PAGE` at a time (or fewer, large ones: `PAGE_MS` of the thread) with a write
 * between: what `serialize(snapshot)` would write.
 */
async function writeSnapshotTo(file: FileHandle, snapshot: Snapshot) {
  const out = new SnapshotWriter(file);
  const { databases, ...head } = snapshot;
  out.begin("o");
  for (const [key, value] of Object.entries(head)) out.value(key, value);
  out.key("databases");
  out.begin("A", databases.length);
  for (const { stores, ...db } of databases) {
    out.begin("o");
    for (const [key, value] of Object.entries(db)) out.value(key, value);
    out.key("stores");
    out.begin("A", stores.length);
    for (const { records, ...meta } of stores) {
      out.begin("o");
      for (const [key, value] of Object.entries(meta)) out.value(key, value);
      out.key("records");
      out.begin("A", records.length);
      let due = performance.now() + PAGE_MS;
      for (let at = 0; at < records.length; at++) {
        out.item(records[at]);
        if ((at + 1) % EXPORT_PAGE !== 0 && performance.now() < due) continue;
        await out.flush();
        due = performance.now() + PAGE_MS;
      }
      out.end("A", records.length);
      out.end("o", Object.keys(meta).length + 1);
    }
    out.end("A", stores.length);
    out.end("o", Object.keys(db).length + 1);
  }
  out.end("A", databases.length);
  out.end("o", Object.keys(head).length + 1);
  await out.flush();
}

/**
 * A value v8 would serialize whole, written in pieces: the objects and arrays around the records begun and ended here
 * by hand, as v8 itself writes them, and the records serialized a page at a time, each page's bytes to `file`. A reader
 * gets what `deserialize` of `serialize(value)` gives (the bytes differ at most by v8's alignment padding before a
 * two-byte string, which it skips): any ghostly reads it.
 *
 * A serializer keeps every object it wrote (an object met again is written as the number it had): one for the whole
 * export held every record of it, as the snapshot built whole did. Each page has its own, so a reader's numbers are not
 * its numbers, and no value it writes may meet an object twice: one that would (`meetsTwice`, rare in a store's records)
 * is written as a copy in which each meeting is an object of its own (`unshared`).
 */
class SnapshotWriter {
  private serializer = new DefaultSerializer();
  private seen = new Set<object>();

  constructor(private readonly file: FileHandle) { this.serializer.writeHeader(); }

  /** An object ("o") or an array ("A", of `length` items). */
  begin(tag: "o" | "A", length?: number) {
    this.tag(tag);
    if (length !== undefined) this.serializer.writeUint32(length);
  }

  /** An object's end, with how many properties it has; an array's, with no other property and its length. */
  end(tag: "o" | "A", count: number) {
    this.tag(tag === "o" ? "{" : "$");
    if (tag === "A") this.serializer.writeUint32(0);
    this.serializer.writeUint32(count);
  }

  key(name: string) { this.serializer.writeValue(name); }

  value(name: string, value: unknown) {
    this.key(name);
    this.item(value);
  }

  /** An array's item (a record), or an object's value. */
  item(value: unknown) {
    if (meetsTwice(value, this.seen)) {
      value = unshared(value);
      // Never written with a number this page's reader does not have: a wrong object, read back without a word.
      if (meetsTwice(value, this.seen)) throw new Error("A record of the store could not be written to a backup");
    }
    this.serializer.writeValue(value);
  }

  /** What is serialized so far, to the file; the next page has a serializer of its own. */
  async flush() {
    const bytes = this.serializer.releaseBuffer();
    this.serializer = new DefaultSerializer();
    this.seen = new Set();
    // Every byte: one write may take only a part (a disk nearly full).
    for (let at = 0; at < bytes.length; ) at += (await this.file.write(bytes, at)).bytesWritten;
  }

  private tag(tag: string) { this.serializer.writeRawBytes(Buffer.from(tag, "latin1")); }
}

/**
 * Whether serializing `value` meets an object twice, or one in `seen` (met before by the same serializer): within a
 * value, an object held in two places, or in itself. Every object v8 walks into is walked here (an object's or an
 * array's own enumerable properties, a Map's and a Set's entries, an error's cause); the others hold none.
 */
function meetsTwice(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return true;
  seen.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) return false;
  if (value instanceof Map) { for (const [k, v] of value) if (meetsTwice(k, seen) || meetsTwice(v, seen)) return true; return false; }
  if (value instanceof Set) { for (const item of value) if (meetsTwice(item, seen)) return true; return false; }
  if (value instanceof Error && meetsTwice((value as { cause?: unknown }).cause, seen)) return true;
  for (const key of Object.keys(value)) if (meetsTwice((value as Record<string, unknown>)[key], seen)) return true;
  return false;
}

/**
 * `value` with each place that holds an object holding a copy of its own: what a reader of it gets is the same, but for
 * which of its parts are one object. One that holds itself has no such copy, and is refused.
 */
function unshared(value: unknown, path = new Set<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (path.has(value)) throw new Error("A record of the store holds itself: it cannot be written to a backup");
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof DataView) return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (ArrayBuffer.isView(value)) return (value as Uint8Array).slice();
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (value instanceof Date) return new Date(value);
  if (value instanceof RegExp) return new RegExp(value);
  if (value instanceof Error) return structuredClone(value);
  path.add(value);
  try {
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [unshared(k, path), unshared(v, path)]));
    if (value instanceof Set) return new Set([...value].map((item) => unshared(item, path)));
    const out: Record<string, unknown> = Array.isArray(value) ? new Array(value.length) as never : {};
    for (const key of Object.keys(value)) out[key] = unshared((value as Record<string, unknown>)[key], path);
    return out;
  } finally { path.delete(value); }
}

/** A journal entry as it is on disk: its length, then its bytes. */
function framed(entry: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(entry.length);
  return Buffer.concat([header, entry]);
}

/** The snapshot a journal says it follows, in its first entry; none in an older version's journal, or an empty one. */
function follows(journal: Buffer): string | undefined {
  if (journal.length < 4 || 4 + journal.readUInt32BE(0) > journal.length) return undefined;
  try {
    const [op] = deserialize(journal.subarray(4, 4 + journal.readUInt32BE(0))) as (Op & { snapshot?: string })[];
    return op?.db === FOLLOWS ? op.snapshot : undefined;
  } catch { return undefined; }
}

/** The name a snapshot file gives the journal after it; undefined for one cut short (a fold killed while it wrote it). */
function journalNamed(path: string): string | undefined {
  try { return (deserialize(readFileSync(path)) as Snapshot).journal; } catch { return undefined; }
}

/** fake-indexeddb's raw classes, from a throwaway database (they are not exported). */
async function probeClasses(factory: IDBFactory): Promise<RawClasses> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(PROBE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("s", { autoIncrement: true }).createIndex("i", "x");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const rawDb = (db as unknown as { _rawDatabase: RawDatabase })._rawDatabase;
  const rawStore = rawDb.rawObjectStores.get("s")!;
  const classes: RawClasses = {
    Database: rawDb.constructor as RawClasses["Database"],
    ObjectStore: rawStore.constructor as RawClasses["ObjectStore"],
    Index: rawStore.rawIndexes.get("i")!.constructor as RawClasses["Index"],
    RecordStore: rawStore.records.constructor as RawClasses["RecordStore"],
    Connection: db.constructor as RawClasses["Connection"],
    constraintError: Error,
  };
  // The error a tree throws for a put with no overwrite on a key it has: fake-indexeddb's own (not exported).
  const probe = new classes.RecordStore(true);
  probe.put({ key: 1, value: 1 });
  try { probe.put({ key: 1, value: 2 }, true); } catch (error) { classes.constraintError = (error as Error).constructor as new () => Error; }
  db.close();
  await new Promise<void>((resolve) => { const request = factory.deleteDatabase(PROBE); request.onsuccess = request.onerror = () => resolve(); });
  return classes;
}

/** The classes whose index upkeep is already by record: they are fake-indexeddb's own, shared by every store opened. */
const byRecord = new WeakSet<object>();

/**
 * fake-indexeddb drops an overwritten or deleted record from an index by walking every entry of it (an index is in
 * its own key's order, not the record's): each delivery mark, edit or reaction cost time with every message of the
 * profile, 170 ms at 10,000, and a long chat slowed every other one. The store has the records it just replaced or
 * removed in hand, and they say which entries to drop; a call that comes any other way still walks.
 */
function dropIndexEntriesByRecord(classes: RawClasses, cmp: (a: Key, b: Key) => number) {
  const storeProto = classes.ObjectStore.prototype as RawStore;
  const recordsProto = classes.RecordStore.prototype as RawRecordStore;
  if (byRecord.has(storeProto)) return;
  byRecord.add(storeProto);
  const { storeRecord, deleteRecord } = storeProto;
  const { put, delete: remove, deleteByValue } = recordsProto;
  let gone: { indexes: Map<string, RawIndex>; records: RawRecord[] } | null = null;

  storeProto.storeRecord = function (this: RawStore, record, noOverwrite, rollbackLog) {
    if (!this.rawIndexes.size) return storeRecord.call(this, record, noOverwrite, rollbackLog);
    const records: Partial<RawRecordStore> = this.records, indexes = this.rawIndexes, outer = gone;
    records.put = (next, keep) => {
      const replaced = put.call(this.records, next, keep);
      gone = { indexes, records: replaced ? [replaced] : [] };
      return replaced;
    };
    try { return storeRecord.call(this, record, noOverwrite, rollbackLog); } finally { delete records.put; gone = outer; }
  };
  storeProto.deleteRecord = function (this: RawStore, key, rollbackLog) {
    if (!this.rawIndexes.size) return deleteRecord.call(this, key, rollbackLog);
    const records: Partial<RawRecordStore> = this.records, indexes = this.rawIndexes, outer = gone;
    records.delete = (range) => {
      const removed = remove.call(this.records, range);
      gone = { indexes, records: removed };
      return removed;
    };
    try { deleteRecord.call(this, key, rollbackLog); } finally { delete records.delete; gone = outer; }
  };
  recordsProto.deleteByValue = function (this: RawRecordStore, key) {
    let index: RawIndex | undefined;
    if (gone) for (const candidate of gone.indexes.values()) if (candidate.records === this) index = candidate;
    if (!gone || !index) return deleteByValue.call(this, key);
    return dropEntries(index, gone.records, cmp);
  };
}

/** The classes whose reads of a store kept on disk hand out what rows.db gave: shared by every store opened. */
const uncopied = new WeakSet<object>();

/**
 * fake-indexeddb copies every value a read hands out (`structuredClone`), as it must for its tree, which keeps the
 * values. A store kept on disk read its values from rows.db just now (v8 made them), and copying them again made a
 * whole-chat read 1.6 times the cost of one in memory. Its `get` and `getAll`, and an index's, hand those out as they
 * are (`handOut`).
 *
 * An index's `getAll` read each record it names through the store's `getValue`, one rows.db read each: `file list` in
 * a chat of 1,600 files held a daemon 155 ms. It takes the record keys off the index first, in its order and up to
 * its count, then reads them all in a few (`SqlTree.getMany`), the transaction's own writes over rows.db as `get` has.
 */
function readWithoutCopy(classes: RawClasses) {
  const storeProto = classes.ObjectStore.prototype as RawStore;
  if (uncopied.has(storeProto)) return;
  uncopied.add(storeProto);
  const { getValue, getAllValues } = storeProto;
  storeProto.getValue = function (this: RawStore, key) {
    if (!(this.records.records instanceof SqlTree)) return getValue.call(this, key);
    const record = this.records.get(key);
    return record === undefined ? undefined : handOut(record.value);
  };
  storeProto.getAllValues = function (this: RawStore, range, count, direction) {
    if (!(this.records.records instanceof SqlTree)) return getAllValues.call(this, range, count, direction);
    const values: unknown[] = [], most = count || Infinity;
    for (const record of this.records.values(range, direction)) {
      values.push(handOut(record.value));
      if (values.length >= most) break;
    }
    return values;
  };
  const indexProto = classes.Index.prototype as RawIndex;
  const indexGetAllValues = indexProto.getAllValues;
  indexProto.getAllValues = function (this: RawIndex, range, count, direction) {
    const tree = this.rawObjectStore.records.records;
    if (!(tree instanceof SqlTree)) return indexGetAllValues.call(this, range, count, direction);
    const keys: Key[] = [], most = count || Infinity;
    for (const entry of this.records.values(range, direction)) {
      keys.push(entry.value);
      if (keys.length >= most) break;
    }
    return tree.getMany(keys).map((record) => (record === undefined ? undefined : handOut(record.value)));
  };
}

/** The classes whose scheduler starts every transaction it can in one pass: shared by every store opened. */
const onePass = new WeakSet<object>();

/** A database's scheduling: a pass asked for, and how many transactions the last one left waiting. */
interface Scheduling { asked: boolean; blocked: number }

/**
 * fake-indexeddb's scheduler runs at every transaction's start and end, checks each waiting transaction against every
 * running one and every one waiting before it, and starts one per pass; and each transaction made looks through every
 * other one for an upgrade running. A burst of reads (a look at each queued text) cost the square of their number, the
 * cube with a write waiting among them, and held the event loop all along (2,000 reads around a write: 19 s).
 *
 * A pass here walks the transactions once, in order, and starts each one that may run: a write once no running
 * transaction shares a store with it, a read once no running write does, neither behind a waiting one that shares a
 * store with it (the order IndexedDB keeps). The passes asked for before one runs are that one, and a transaction's end
 * asks for none while nothing waits. A transaction made while no upgrade of its database runs skips the look for one.
 * Databases made before this (the probe's) keep fake-indexeddb's scheduler: each binds the one it is made with.
 */
function startInOnePass(classes: RawClasses) {
  const proto = classes.Database.prototype as unknown as SchedulingDatabase;
  if (onePass.has(proto)) return;
  onePass.add(proto);
  const scheduling = new WeakMap<SchedulingDatabase, Scheduling>();
  // Called with no event when a transaction is made, with its `complete` or `abort` when one ends.
  proto.processTransactions = function (this: SchedulingDatabase, event?: unknown) {
    let state = scheduling.get(this);
    if (!state) scheduling.set(this, (state = { asked: false, blocked: 0 }));
    if (state.asked || (event !== undefined && !state.blocked)) return;
    state.asked = true;
    setImmediate(() => { state.asked = false; startRunnable(this, state); });
  };

  const connection = classes.Connection.prototype as unknown as SchedulingConnection;
  const { transaction } = connection;
  const upgrades = new WeakMap<SchedulingDatabase, number>();
  connection.transaction = function (this: SchedulingConnection, names, mode, options) {
    const raw = this._rawDatabase;
    if (mode === "versionchange") {
      const made = transaction.call(this, names, mode, options);
      upgrades.set(raw, (upgrades.get(raw) ?? 0) + 1);
      const done = () => { upgrades.set(raw, upgrades.get(raw)! - 1); };
      made.addEventListener("complete", done);
      made.addEventListener("abort", done);
      return made;
    }
    if (upgrades.get(raw)) return transaction.call(this, names, mode, options);
    // No upgrade runs: the look for one finds nothing in an empty list as in the whole one. The new transaction joins it.
    const list = raw.transactions;
    raw.transactions = [];
    try { return transaction.call(this, names, mode, options); } finally { list.push(...raw.transactions); raw.transactions = list; }
  };
}

function startRunnable(db: SchedulingDatabase, state: Scheduling) {
  state.blocked = 0;
  const writing = new Set<string>(), reading = new Set<string>(), blocked = new Set<string>();
  const holds = (scope: Set<string>, stores: Set<string>) => { for (const store of scope) if (stores.has(store)) return true; return false; };
  const take = (transaction: RawScheduled) => { for (const store of transaction._scope) (transaction.mode === "readonly" ? reading : writing).add(store); };
  // A copy: a transaction that ends as it starts (no request) leaves the list at once (see `dispatchEvent`).
  const list = db.transactions.filter((transaction) => transaction._state !== "finished");
  for (const transaction of list) if (transaction._started) take(transaction);
  for (const transaction of list) {
    // Started above, or ended since (aborted by what an earlier one's start ran).
    if (transaction._started || transaction._state === "finished") continue;
    const free = !holds(transaction._scope, blocked) && !holds(transaction._scope, writing) && (transaction.mode === "readonly" || !holds(transaction._scope, reading));
    if (!free) { for (const store of transaction._scope) blocked.add(store); state.blocked++; continue; }
    transaction.addEventListener("complete", db.processTransactions);
    transaction.addEventListener("abort", db.processTransactions);
    // One with no request completes inside its start, its `complete` gone while nothing was blocked yet: its stores are
    // free for the ones after it. Taken, a write after it waited for an end that had come (a one-shot's last write, the
    // engine's stop, waited for its close's 5 s). One that aborts there keeps them: its layer on a store kept on disk
    // only goes with its `abort` event, a task later, and that event starts the ones after it.
    let completed = false;
    transaction.addEventListener("complete", () => { completed = true; });
    transaction._start();
    if (!completed) take(transaction);
  }
}

/** Drops from an index the entries of records that left its store, and gives back the ones it dropped. */
function dropEntries(index: RawIndex, records: RawRecord[], cmp: (a: Key, b: Key) => number): RawRecord[] {
  const dropped: RawRecord[] = [];
  for (const entry of indexEntries(index, records, cmp)) {
    // A unique index finds an entry by its key alone: it may be another record's (a put the index refused).
    if (index.records.keysAreUnique) {
      const held = index.records.get(entry.key);
      if (!held || cmp(held.value, entry.value) !== 0) continue;
    }
    index.records.records.delete(entry);
    dropped.push(entry);
  }
  return dropped;
}

/**
 * `cmp` for keys that are stored already (a record's, an index entry's): numbers, strings and arrays of them are
 * ordered here, as IndexedDB orders them (a number before a string before an array; strings by code unit; arrays item
 * by item, then the shorter first). Anything else (a date, bytes, a value that is no key) is left to `cmp`, which
 * checks and copies both keys at every call: on the way back from a snapshot that was a third of a large store's time.
 */
export function keyOrder(cmp: (a: Key, b: Key) => number): (a: Key, b: Key) => number {
  const order = (a: Key, b: Key): number => {
    const first = typeof a, second = typeof b;
    if (first === "number" && second === "number") return a === b ? 0 : (a as number) > (b as number) ? 1 : (a as number) < (b as number) ? -1 : cmp(a, b);
    if (first === "string" && second === "string") return a === b ? 0 : (a as string) > (b as string) ? 1 : -1;
    if (first === "number" && second === "string") return -1;
    if (first === "string" && second === "number") return 1;
    if (Array.isArray(a)) {
      if (second === "number" || second === "string") return 1;
      if (!Array.isArray(b)) return cmp(a, b);
      const length = Math.min(a.length, b.length);
      for (let at = 0; at < length; at++) {
        const item = order(a[at], b[at]);
        if (item !== 0) return item;
      }
      return a.length === b.length ? 0 : a.length > b.length ? 1 : -1;
    }
    if (Array.isArray(b) && (first === "number" || first === "string")) return -1;
    return cmp(a, b);
  };
  return order;
}

/**
 * A few small stores of the store in `dir`, read from its files without opening it and never written: the snapshot,
 * then the whole entries of the journal after it. The process that holds the store (a daemon) may fold meanwhile: it
 * renames a new snapshot in, then removes the journal, so a snapshot read before a fold and a journal read after it
 * miss what the journal held. The two are read again until the snapshot is the same file before and after both reads,
 * and the journal follows it. Only stores kept inline and their string keys; a store kept in rows.db reads as empty,
 * and so does one the files do not have.
 */
export function peekStores(dir: string, db: string, names: string[]): Map<string, Map<string, unknown>> {
  const snapshotPath = join(dir, SNAPSHOT);
  /** Which file the snapshot is: a fold's rename puts another one (another inode) there. */
  const which = () => { const found = statSync(snapshotPath, { throwIfNoEntry: false }); return found ? `${found.ino}:${found.size}:${found.mtimeMs}` : ""; };
  for (let attempt = 1; ; attempt++) {
    const found = new Map(names.map((name) => [name, new Map<string, unknown>()]));
    const before = which();
    const saved = before ? (deserialize(readFileSync(snapshotPath)) as Snapshot) : null;
    for (const store of saved?.databases.find((one) => one.name === db)?.stores ?? []) {
      const into = found.get(store.name);
      if (!into || store.onDisk || store.rows) continue;
      for (const [key, value] of store.records) if (typeof key === "string") into.set(key, value);
    }
    let journal: Buffer | null = null;
    try { journal = readFileSync(join(dir, JOURNAL)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const named = journal ? follows(journal) : undefined;
    if (which() !== before) {
      if (attempt < PEEK_TRIES) continue;
      throw new Error("The store was folded again at each read");
    }
    // One that follows another snapshot is in this one already (its fold died before removing it), as an open reads it.
    if (!journal || (named !== undefined && saved?.journal !== undefined && named !== saved.journal)) return found;
    for (let offset = 0; offset + 4 <= journal.length;) {
      const length = journal.readUInt32BE(offset);
      if (offset + 4 + length > journal.length) break;
      let ops: Op[];
      try { ops = deserialize(journal.subarray(offset + 4, offset + 4 + length)) as Op[]; } catch { break; }
      offset += 4 + length;
      for (const op of ops) {
        const into = op.db === db ? found.get(op.store) : undefined;
        if (!into) continue;
        if (op.kind === "clear") into.clear();
        else if (op.kind === "put") { if (typeof op.key === "string") into.set(op.key, op.value); }
        else {
          const key = keyFromDisk(op.key);
          if (key instanceof IDBKeyRange) { for (const held of [...into.keys()]) if (key.includes(held)) into.delete(held); }
          else if (typeof key === "string") into.delete(key);
        }
      }
    }
    return found;
  }
}

/**
 * The snapshot's records come in key order (as `writeSnapshot` walks them), so each store's tree and each index's are
 * built whole from sorted arrays: storing record by record compared every key down the tree, a 70,000-message profile
 * took seconds. A snapshot not in order (never written so) is stored record by record.
 */
interface RestoreDisk {
  trees: TreeFile | null; rows: RowFile | null; made: ReturnType<typeof rowRecords> | null; rowsFound: boolean; attach: (store: RawStore) => void;
  /** The stores kept in rows.db: one a snapshot of format 1 has inline is written there at once, never into memory. */
  onDisk: (db: string, store: string) => boolean;
  /** Stores owned by an external backend (`SqliteMessageStore`), whose schema stays in IndexedDB with zero records here. */
  delegated?: (db: string, store: string) => boolean;
}

/** Whether it wrote a store of format 1 into rows.db (the snapshot is to be written again, of format 3). */
function restore(classes: RawClasses, databases: Map<string, RawDatabase>, snapshot: Snapshot, cmp: (a: Key, b: Key) => number, disk: RestoreDisk): boolean {
  if (snapshot?.format !== 1 && snapshot?.format !== 2 && snapshot?.format !== 3) throw new Error("This profile was last used by a newer version of ghostly (its store has a format this version does not read). Update ghostly to open it.");
  if (snapshot.format !== 1 && !disk.trees) throw new Error(`This profile keeps its messages in rows.db, which needs Node 22.13 or newer (this is ${process.version}). Update Node to open it.`);
  // Gone, or without what the snapshot names (made empty by an open that failed): the same, and never read as no messages.
  const missing = new Error("This profile's store is missing rows.db (beside snapshot.bin): its messages cannot be read. Restore the profile from a backup.");
  const named = snapshot.format === 2 && snapshot.databases.some((db) => db.stores.some((store) => !disk.delegated?.(db.name, store.name) && store.rows?.ids.some((id) => id >= 0)));
  if (snapshot.format === 2 && (!disk.rowsFound || !disk.rows || (named && disk.rows.count() === 0))) throw missing;
  const kept = (db: string, store: SnapshotStore) => disk.trees!.has(db, store.name) && store.indexes.every((index) => disk.trees!.has(db, store.name, index.name));
  if (snapshot.format === 3 && (!disk.rowsFound || snapshot.databases.some((db) => db.stores.some((store) => !disk.delegated?.(db.name, store.name) && store.onDisk && !kept(db.name, store))))) throw missing;
  const intern = interner();
  let written = false;
  for (const saved of snapshot.databases) {
    const db = new classes.Database(saved.name, saved.version);
    for (const s of saved.stores) {
      const store = new classes.ObjectStore(db, s.name, s.keyPath, s.autoIncrement);
      if (store.keyGenerator && s.keyGenerator !== null) store.keyGenerator.num = s.keyGenerator;
      for (const i of s.indexes) {
        const index = new classes.Index(store, i.name, i.keyPath, i.multiEntry, i.unique);
        index.initialized = true;
        store.rawIndexes.set(i.name, index);
      }
      db.rawObjectStores.set(s.name, store);
      if (disk.delegated?.(saved.name, s.name)) continue;
      if (s.onDisk) { disk.attach(store); continue; }
      if (s.rows) {
        const kept = s.rows;
        const records: RawRecord[] = kept.keys.map((key, at) => (kept.ids[at] >= 0 ? disk.made!.make(intern(key), kept.ids[at]) : { key: intern(key), value: undefined }));
        for (const [at, value] of kept.inline) records[at] = { key: records[at].key, value: blobsFromDisk(value) };
        fill(store.records, records);
        for (const index of store.rawIndexes.values()) {
          const entries = kept.indexes[index.name];
          fill(index.records, entries ? entries.map(([key, at]): RawRecord => ({ key: intern(key), value: records[at].key })) : indexEntries(index, records, cmp));
        }
        continue;
      }
      const ordered = s.records.every(([key], at) => at === 0 || cmp(s.records[at - 1][0], key) < 0);
      if (ordered && disk.trees && disk.onDisk(saved.name, s.name)) {
        recordsToDisk(disk.trees, saved.name, store, s.records, cmp);
        s.records = [];
        disk.attach(store);
        written = true;
        continue;
      }
      const records = s.records.map(([key, value]): RawRecord => ({ key, value: blobsFromDisk(value) }));
      if (!ordered) {
        for (const record of records) store.storeRecord(record, false);
        continue;
      }
      fill(store.records, records);
      for (const index of store.rawIndexes.values()) fill(index.records, indexEntries(index, records, cmp));
    }
    databases.set(saved.name, db);
  }
  return written;
}

/** How many of a snapshot's records go to rows.db at a time, each with its index entries. */
const MOVE_BATCH = 2048;

/**
 * A store of a snapshot of format 1 that is kept on disk, written into rows.db from the snapshot's records (in key
 * order), a batch at a time with its index entries, in one SQLite transaction: building fake-indexeddb's trees first and
 * copying them out held every message in those trees beside the snapshot at the update's first start (1.1 GB at
 * 175,000, where the released start took 720 MB). Each batch's values are let go of in the snapshot once written.
 */
function recordsToDisk(trees: TreeFile, db: string, store: RawStore, saved: [Key, unknown][], cmp: (a: Key, b: Key) => number) {
  const indexes = [...store.rawIndexes.values()];
  const id = trees.treeId(db, store.name), ids = indexes.map((index) => trees.treeId(db, store.name, index.name));
  trees.db.exec("BEGIN");
  try {
    for (const tree of [id, ...ids]) trees.clearRows(tree);
    for (let from = 0; from < saved.length; from += MOVE_BATCH) {
      const batch = saved.slice(from, from + MOVE_BATCH).map(([key, value]): RawRecord => ({ key, value: blobsFromDisk(value) }));
      saved.fill(undefined as never, from, from + MOVE_BATCH);
      for (const record of batch) trees.row(id, record, false, true);
      indexes.forEach((index, at) => { for (const entry of indexEntries(index, batch, cmp)) trees.row(ids[at]!, entry, true, index.records.keysAreUnique); });
    }
    trees.db.exec("COMMIT");
  } catch (error) { rollback(trees.db); throw error; }
}

/**
 * One string for every copy of a chat's id among the keys (a message's key and its index entries each name its chat):
 * a snapshot read back gives each its own.
 */
function interner(): (key: Key) => Key {
  const pool = new Map<string, string>();
  const one = (text: string) => { const held = pool.get(text); if (held !== undefined) return held; pool.set(text, text); return text; };
  return (key) => {
    if (typeof key === "string") return key.length <= 64 ? one(key) : key;
    if (Array.isArray(key) && typeof key[0] === "string" && key[0].length <= 64) key[0] = one(key[0]);
    return key;
  };
}

/**
 * An index's entries for records in key order, sorted by the index's key: the index derives them itself (key path,
 * multi-entry, invalid keys skipped) into a list instead of its tree. A stable sort keeps equal index keys in the
 * records' key order, the tree's own tie-break.
 */
function indexEntries(index: RawIndex, records: RawRecord[], cmp: (a: Key, b: Key) => number): RawRecord[] {
  const entries: RawRecord[] = [];
  const tree = index.records;
  index.records = { get: () => undefined, put: (entry: RawRecord) => { entries.push(entry); } } as unknown as RawRecordStore;
  try {
    for (const record of records) if (!absent(index.keyPath, record.value)) index.storeRecord(record);
  } finally { index.records = tree; }
  return entries.sort((a, b) => cmp(a.key, b.key));
}

/**
 * Whether a key path surely finds nothing in a value: a plain object along it lacks the step (most messages have no
 * `card` for the card index). The index would throw and catch a DataError for each of those; anything else it judges.
 */
function absent(keyPath: string | string[], value: unknown): boolean {
  if (typeof keyPath !== "string" || keyPath === "") return false;
  let object = value;
  for (const step of keyPath.split(".")) {
    if (object === null || typeof object !== "object" || Array.isArray(object) || object instanceof Blob) return false;
    if (!Object.hasOwn(object, step)) return true;
    object = (object as Record<string, unknown>)[step];
  }
  return false;
}

/**
 * A store's records in key order, read off fake-indexeddb's red-black tree node by node: its own iterator nests a
 * generator per level and checks the range at each node, 360 ms of the daemon's thread for a seen set of 300,000 notes.
 */
function treeRecords(store: RawRecordStore): RawRecord[] {
  const records: RawRecord[] = [], above: RawNode[] = [];
  for (let node = store.records._root; node || above.length; ) {
    if (node) { above.push(node); node = node.left; continue; }
    node = above.pop()!;
    if (!node.deleted) records.push(node.record);
    node = node.right;
  }
  return records;
}

/**
 * fake-indexeddb's red-black tree, built balanced from sorted records: every level full but the last, whose nodes
 * are red, so each path holds the same number of black nodes and later inserts rebalance as usual.
 */
function fill(store: RawRecordStore, sorted: RawRecord[]) {
  const deepest = sorted.length ? Math.floor(Math.log2(sorted.length)) : 0;
  const build = (low: number, high: number, parent: RawNode | undefined, depth: number): RawNode | undefined => {
    if (low > high) return undefined;
    const middle = (low + high) >>> 1;
    const node: RawNode = { record: sorted[middle], left: undefined, right: undefined, parent, deleted: false, red: depth > 0 && depth === deepest };
    node.left = build(low, middle - 1, node, depth + 1);
    node.right = build(middle + 1, high, node, depth + 1);
    return node;
  };
  store.records._root = build(0, sorted.length - 1, undefined, 0);
  store.records._numNodes = sorted.length;
  store.records._numTombstones = 0;
}

/**
 * What a journal's replay changed in a store: its indexes, set aside, the records that left it (the ones the indexes
 * know; `null` once it was cleared: all of them) and the records that came and stayed.
 */
interface Touched { indexes: Map<string, RawIndex>; was: Set<RawRecord> | null; now: Set<RawRecord> }

/** Where the journal's whole entries end, whether the last thing in it is a close mark, and its last entry's number. */
/** `deletes`: an entry takes a chat, a message or a setting away, one SQLite holds already too (the journal still has the rest). */
interface Replayed { end: number; closed: boolean; seq: number; deletes: boolean }

/** Whether an op takes a chat, a message or a service away (a delete, or a clear of their store), or writes a setting over. */
function deletes(op: Op): boolean {
  return REWRITTEN.has(op.store) || (op.kind !== "put" && FORGOTTEN.has(op.store));
}

/** The trees' part of a replay: entries up to `applied` are in SQLite already, and a store on trees keeps its indexes. */
interface ReplayTrees { applied: number; onTrees: (store: RawStore) => boolean; delegated?: (db: string, store: string) => boolean }

function journalTouchesStore(journal: Buffer, dbName: string, storeName: string): boolean {
  for (let offset = 0; offset + 4 <= journal.length;) {
    const length = journal.readUInt32BE(offset);
    if (offset + 4 + length > journal.length) break;
    let ops: Op[];
    try { ops = deserialize(journal.subarray(offset + 4, offset + 4 + length)) as Op[]; } catch { break; }
    offset += 4 + length;
    if (ops.some((op) => op.db === dbName && op.store === storeName)) return true;
  }
  return false;
}

/**
 * Replays whole entries; a torn last entry (the process died mid-write) was never acknowledged and is dropped.
 *
 * A store's indexes are set aside while its ops replay and brought in step once at the end: fake-indexeddb drops an
 * overwritten or deleted record from an index by walking every record of it, so a crash after a busy chat took
 * tens of seconds to minutes to start, one write at a time against the whole profile. Only the rows the journal
 * touched change in an index (what each was before goes, what it is now comes in): a journal of one message costs one
 * message, not the profile's history once per index. A store the journal cleared has its indexes built again whole.
 */
function replay(databases: Map<string, RawDatabase>, journal: Buffer, cmp: (a: Key, b: Key) => number, trees: ReplayTrees): Replayed {
  const touched = new Map<RawStore, Touched>();
  try { return replayEntries(databases, journal, touched, trees); } finally {
    for (const [store, { indexes, was, now }] of touched) {
      const records: Partial<RawRecordStore> = store.records;
      delete records.put;
      delete records.delete;
      store.rawIndexes = indexes;
      for (const index of indexes.values()) {
        if (!was) index.records.clear();
        if (!index.initialized) continue;
        if (was) dropEntries(index, [...was], cmp);
        for (const record of was ? now : store.records.values()) if (!absent(index.keyPath, record.value)) index.storeRecord(record);
      }
    }
  }
}

function replayEntries(databases: Map<string, RawDatabase>, journal: Buffer, touched: Map<RawStore, Touched>, trees: ReplayTrees): Replayed {
  let offset = 0, closed = false, last = 0, deleted = false;
  while (offset + 4 <= journal.length) {
    const length = journal.readUInt32BE(offset);
    if (offset + 4 + length > journal.length) break;
    let ops: Op[];
    try { ops = deserialize(journal.subarray(offset + 4, offset + 4 + length)) as Op[]; } catch { break; }
    offset += 4 + length;
    closed = ops.some((op) => op.db === CLOSED);
    const marker = ops.find((op) => op.db === SEQ);
    const entry = marker?.kind === "clear" ? marker.seq : undefined;
    if (entry !== undefined) last = Math.max(last, entry);
    deleted ||= ops.some(deletes);
    for (const op of ops) {
      if (trees.delegated?.(op.db, op.store)) continue;
      const store = databases.get(op.db)?.rawObjectStores.get(op.store);
      if (!store) continue;
      const onTrees = trees.onTrees(store);
      // In SQLite already: the trees took this entry before the process stopped.
      if (onTrees && entry !== undefined && entry <= trees.applied) continue;
      // A store on trees keeps its indexes in step as it goes: each write costs a few rows, never a walk.
      let change = onTrees ? undefined : touched.get(store);
      if (!onTrees && !change) touched.set(store, (change = watch(store)));
      if (op.kind === "put") store.storeRecord({ key: op.key, value: blobsFromDisk(op.value) }, false);
      else if (op.kind === "delete") store.deleteRecord(keyFromDisk(op.key));
      else {
        if (change) change.was = null;
        store.clear();
      }
    }
  }
  return { end: offset, closed: closed && offset === journal.length, seq: last, deletes: deleted };
}

/**
 * Sets a store's indexes aside and notes, as its records are written over and removed, which ones left and which
 * ones came: the record store hands back what a put replaced and what a delete removed, so a row costs no lookup.
 * A record that came and left again was never in an index.
 */
function watch(store: RawStore): Touched {
  const change: Touched = { indexes: store.rawIndexes, was: store.rawIndexes.size ? new Set() : null, now: new Set() };
  store.rawIndexes = new Map();
  if (!change.was) return change;
  const { put, delete: remove } = store.records;
  const left = (record: RawRecord) => { if (!change.now.delete(record)) change.was?.add(record); };
  store.records.put = (next, keep) => {
    const replaced = put.call(store.records, next, keep);
    if (replaced) left(replaced);
    change.now.add(next);
    return replaced;
  };
  store.records.delete = (key) => {
    const removed = remove.call(store.records, key);
    removed.forEach(left);
    return removed;
  };
  return change;
}

function keyToDisk(key: Key): Key {
  if (key instanceof IDBKeyRange) return { [RANGE]: { lower: key.lower, upper: key.upper, lowerOpen: key.lowerOpen, upperOpen: key.upperOpen } };
  return key;
}
function keyFromDisk(key: Key): Key {
  const range = (key as Record<string, { lower: unknown; upper: unknown; lowerOpen: boolean; upperOpen: boolean }> | null)?.[RANGE];
  if (!range) return key;
  if (range.lower === undefined) return IDBKeyRange.upperBound(range.upper, range.upperOpen);
  if (range.upper === undefined) return IDBKeyRange.lowerBound(range.lower, range.lowerOpen);
  return IDBKeyRange.bound(range.lower, range.upper, range.lowerOpen, range.upperOpen);
}

/** A Blob, or an object of the app's that has the marker's key itself (`blobsToDisk`): what goes to disk changed. */
function hasBlob(value: unknown, depth = 0): boolean {
  if (value instanceof Blob) return true;
  if (!value || typeof value !== "object" || depth > 32 || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
  if (value instanceof Map) { for (const [k, v] of value) if (hasBlob(k, depth + 1) || hasBlob(v, depth + 1)) return true; return false; }
  if (Object.hasOwn(value, BLOB)) return true;
  for (const item of Object.values(value)) if (hasBlob(item, depth + 1)) return true;
  return false;
}

/**
 * v8 cannot serialize a Blob: it goes to disk as its bytes and type, and comes back a Blob. An object of the app's
 * that has the marker's key itself (a contact's data can) goes in a marker too, as it is, so it never comes back a Blob.
 */
async function blobsToDisk(value: unknown, depth = 0): Promise<unknown> {
  if (!hasBlob(value, depth)) return value;
  if (value instanceof Blob) return { [BLOB]: { type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) } };
  if (Array.isArray(value)) return Promise.all(value.map((item) => blobsToDisk(item, depth + 1)));
  if (value instanceof Map) return new Map(await Promise.all([...value].map(async ([k, v]) => [k, await blobsToDisk(v, depth + 1)] as const)));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as object)) out[k] = await blobsToDisk(v, depth + 1);
  return Object.hasOwn(out, BLOB) ? { [BLOB]: { kept: out } } : out;
}
/** Only a marker this store wrote is one: its key alone, holding bytes (which no JSON makes) or an object it kept. */
function blobsFromDisk(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== "object" || depth > 32 || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (Array.isArray(value)) return value.map((item) => blobsFromDisk(item, depth + 1));
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, blobsFromDisk(v, depth + 1)]));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const marker = Object.keys(value).length === 1 ? (value as Record<string, unknown>)[BLOB] : undefined;
  const { type, bytes, kept } = (marker && typeof marker === "object" ? marker : {}) as { type?: unknown; bytes?: unknown; kept?: unknown };
  if (bytes instanceof Uint8Array && typeof type === "string") return new Blob([bytes as BlobPart], { type });
  const fields = kept && typeof kept === "object" && Object.getPrototypeOf(kept) === Object.prototype ? kept : value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) out[k] = blobsFromDisk(v, depth + 1);
  return out;
}
