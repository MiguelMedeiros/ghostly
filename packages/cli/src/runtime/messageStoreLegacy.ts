import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { deserialize } from "node:v8";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { AFTER, keyBytes } from "./keyBytes";
import { loadSqlite } from "./rows";

const SNAPSHOT = "snapshot.bin";
const JOURNAL = "journal.bin";
const ROWS = "rows.db";
const FOLLOWS = "__ghostly_journal__";
const SEQ = "__ghostly_entry__";
const BLOB = "__ghostlyBlob";
const RANGE = "__ghostlyRange";
const IMPORT_BATCH = 2_000;
const LONE_SURROGATE = /\p{Cs}/u;

export interface LegacyImportTarget {
  isMigratedFromLegacy(): boolean;
  markMigratedFromLegacy(): void;
  putMessages(messages: readonly StoredMessage[]): void;
}

export interface LegacyImportOptions {
  dbName?: string;
  batchSize?: number;
  force?: boolean;
}

export interface LegacyImportResult {
  imported: number;
  chats: number;
  skippedAlreadyMigrated: boolean;
  sourceFormat: 0 | 1 | 2 | 3;
}

interface LegacySnapshotStore {
  name: string;
  records: [unknown, unknown][];
  rows?: { keys: unknown[]; ids: number[]; inline: [number, unknown][] };
  onDisk?: true;
}

interface LegacySnapshot {
  format: 1 | 2 | 3;
  journal?: string;
  databases: { name: string; stores: LegacySnapshotStore[] }[];
}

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
  target: LegacyImportTarget,
  options: LegacyImportOptions = {},
): Promise<LegacyImportResult> {
  if (target.isMigratedFromLegacy() && !options.force) {
    return { imported: 0, chats: 0, skippedAlreadyMigrated: true, sourceFormat: 0 };
  }
  const dbName = options.dbName ?? "ghostly";
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? IMPORT_BATCH));
  const snapshotPath = join(legacyDbDir, SNAPSHOT);
  const temporaryPath = `${snapshotPath}.tmp`;
  const journalPath = join(legacyDbDir, JOURNAL);
  const rowsPath = join(legacyDbDir, ROWS);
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
  const rowsDb = sqlite && existsSync(rowsPath)
    ? new sqlite.DatabaseSync(openRowsLocation(), { readOnly: true, readBigInts: true })
    : null;
  try {
    let applied = 0;
    let foldedTo: string | undefined;
    if (rowsDb && hasTable(rowsDb, "meta")) {
      const appRow = rowsDb.prepare("SELECT value FROM meta WHERE name = 'applied'").get() as { value: number | bigint } | undefined;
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
      // The SQLite store refuses ids with a lone surrogate (UTF-8 would fold them into U+FFFD): skip such rows, not the import.
      if (msg && typeof msg === "object" && typeof msg.linkId === "string" && typeof msg.id === "string" && !LONE_SURROGATE.test(msg.linkId) && !LONE_SURROGATE.test(msg.id)) {
        rows.set(keyBytes([msg.linkId, msg.id]), msg);
      }
    };

    if (store?.onDisk) {
      if (!rowsDb || !hasTable(rowsDb, "trees") || !hasTable(rowsDb, "entries")) {
        throw new Error("Legacy store format 3 requires rows.db beside snapshot.bin");
      }
      const tree = rowsDb.prepare("SELECT id FROM trees WHERE db = ? AND store = ? AND idx = ''").get(dbName, "messages") as { id: number | bigint } | undefined;
      if (tree) {
        const treeId = tree.id;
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
      const selectRow = rowsDb.prepare("SELECT value FROM rows WHERE id = ?");
      const inline = new Map(store.rows.inline);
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
      const journal = readFileSync(journalPath);
      const named = legacyFollows(journal);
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

    const all = [...rows.values()];
    const chats = new Set<string>();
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
