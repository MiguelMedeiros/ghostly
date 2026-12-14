import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deserialize } from "node:v8";
import { fromBase64Url } from "@ghostly/core";
import { dropDataKey, setDataKey, whenDataKeyDropped } from "@ghostly/browser/engine/dataKey";
import type { ProfileKeyRecord } from "@ghostly/browser/shared/profileKey";
import { CliError } from "../errors";
import { DEFAULT_PROFILE, RESTORED_MARK } from "../profiles";
import { importLegacyCliMessages } from "./messageStoreLegacy";
import { eventsJournalKey, LOCKED_ERROR, SEAL_KEY_BYTES } from "./messageStoreSeal";
import { openSqliteMessageStoreSync, type SqliteMessageStore } from "./messageStoreSqlite";
import { loadSqlite } from "./rows";

export const MESSAGES_SQLITE = "messages.sqlite";
export const PROFILE_KEY_FILE = "profile-key.json";
export const MISSING_MESSAGES_SQLITE_ERROR =
  "This profile's store is missing messages.sqlite (beside snapshot.bin): its messages cannot be read. Restore the profile from a backup.";

const MIN_PBKDF2_ITERATIONS = 600_000;
const MAX_PBKDF2_ITERATIONS = 10_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface OpenCliMessageStoreOptions {
  /** Passphrase for `<profile>/profile-key.json` (defaults to `GHOSTLY_PROFILE_PASSPHRASE`). */
  passphrase?: string;
  /** Pre-unwrapped 32-byte storage master key for programmatic callers and tests. */
  storageKey?: Uint8Array;
}

export interface OpenedCliMessageStore {
  sqliteStore: SqliteMessageStore | null;
  /** On a sealed profile, the key its event journal seals its lines under (`eventsJournalKey`); null otherwise. */
  eventsKey: Buffer | null;
  releaseKeys(): void;
}

function profileKeyHeader(record: Omit<ProfileKeyRecord, "ciphertext">): Buffer {
  return Buffer.from(
    [
      record.format,
      record.version,
      record.kdf.name,
      record.kdf.iterations,
      record.kdf.salt,
      record.cipher.name,
      record.cipher.iv,
      record.profile,
    ].join("\n"),
    "utf8",
  );
}

/** The record's 32-byte data key, opened with `passphrase` (`refused`, "Wrong passphrase", for a wrong one). */
export function unwrapProfileKeyRecord(record: ProfileKeyRecord, passphrase: string, expectedProfile: string): Buffer {
  if (record?.format !== "ghostly-profile-key") throw new CliError("refused", "This is not a Ghostly profile key");
  if (record.version !== 1) throw new CliError("refused", "This profile key comes from a newer Ghostly; update to open it");
  if (
    record.kdf?.name !== "PBKDF2-SHA256"
    || !Number.isInteger(record.kdf.iterations)
    || record.kdf.iterations < MIN_PBKDF2_ITERATIONS
    || record.kdf.iterations > MAX_PBKDF2_ITERATIONS
    || record.cipher?.name !== "AES-256-GCM"
  ) {
    throw new CliError("refused", "Unsupported profile key encryption");
  }
  if (typeof record.profile !== "string" || record.profile !== expectedProfile) {
    throw new CliError("refused", "This profile key belongs to another profile");
  }
  const salt = fromBase64Url(record.kdf.salt);
  const iv = fromBase64Url(record.cipher.iv);
  const ciphertext = fromBase64Url(record.ciphertext);
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || ciphertext.length !== SEAL_KEY_BYTES + TAG_BYTES) {
    throw new CliError("refused", "Unsupported profile key encryption");
  }

  const kek = pbkdf2Sync(Buffer.from(passphrase, "utf8"), salt, record.kdf.iterations, SEAL_KEY_BYTES, "sha256");
  try {
    const decipher = createDecipheriv("aes-256-gcm", kek, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(profileKeyHeader(record));
    decipher.setAuthTag(ciphertext.subarray(SEAL_KEY_BYTES));
    return Buffer.concat([decipher.update(ciphertext.subarray(0, SEAL_KEY_BYTES)), decipher.final()]);
  } catch {
    throw new CliError("refused", "Wrong passphrase");
  } finally {
    kek.fill(0);
  }
}

async function openProfileKeyMaterial(
  paths: { name: string; dir: string; db: string },
  options: OpenCliMessageStoreOptions,
): Promise<{ sealed: boolean; rawKey?: Buffer; cryptoKey?: CryptoKey }> {
  const keyFile = join(paths.dir, PROFILE_KEY_FILE);
  if (existsSync(keyFile)) {
    let record: ProfileKeyRecord;
    try {
      record = JSON.parse(readFileSync(keyFile, "utf8")) as ProfileKeyRecord;
    } catch {
      throw new CliError("refused", "This profile's key file is damaged and cannot be read");
    }
    const expectedProfile = paths.name === DEFAULT_PROFILE ? "" : paths.name;
    let rawKey: Buffer;
    if (options.storageKey !== undefined) {
      if (options.storageKey.byteLength !== SEAL_KEY_BYTES) {
        throw new CliError("bad_request", `Sealed SQLite message store requires a ${SEAL_KEY_BYTES}-byte key`);
      }
      rawKey = Buffer.from(options.storageKey);
    } else {
      const passphrase = options.passphrase ?? (process.env.GHOSTLY_PROFILE_PASSPHRASE || undefined);
      if (!passphrase) throw new CliError("refused", LOCKED_ERROR);
      rawKey = unwrapProfileKeyRecord(record, passphrase, expectedProfile);
    }
    try {
      const cryptoKey = await crypto.subtle.importKey("raw", rawKey as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
      return { sealed: true, rawKey, cryptoKey };
    } catch (error) {
      rawKey.fill(0);
      throw error;
    }
  }

  if (options.storageKey !== undefined) {
    if (options.storageKey.byteLength !== SEAL_KEY_BYTES) {
      throw new CliError("bad_request", `Sealed SQLite message store requires a ${SEAL_KEY_BYTES}-byte key`);
    }
    const rawKey = Buffer.from(options.storageKey);
    try {
      const cryptoKey = await crypto.subtle.importKey("raw", rawKey as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
      return { sealed: true, rawKey, cryptoKey };
    } catch (error) {
      rawKey.fill(0);
      throw error;
    }
  }

  return { sealed: false };
}

function readOnlyLocation(sqlitePath: string): string | URL {
  if (existsSync(`${sqlitePath}-wal`)) return sqlitePath;
  const url = pathToFileURL(sqlitePath);
  url.searchParams.set("immutable", "1");
  return url;
}

function peekExistingSqliteState(
  sqlite: typeof import("node:sqlite"),
  sqlitePath: string,
): { sealed?: 0 | 1; migrated: boolean } | null {
  const found = statSync(sqlitePath, { throwIfNoEntry: false });
  if (!found || found.size === 0) return null;
  const db = new sqlite.DatabaseSync(readOnlyLocation(sqlitePath), { readOnly: true, readBigInts: true });
  try {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
    if (!hasMeta) return { migrated: false };
    const sealedRow = db.prepare("SELECT value FROM meta WHERE name = 'sealed'").get() as { value: number | bigint } | undefined;
    const migratedRow = db.prepare("SELECT value FROM meta WHERE name = 'migrated_from_legacy'").get() as { value: number | bigint } | undefined;
    return {
      ...(sealedRow !== undefined ? { sealed: Number(sealedRow.value) === 1 ? 1 : 0 } : {}),
      migrated: migratedRow !== undefined && Number(migratedRow.value) === 1,
    };
  } finally {
    db.close();
  }
}

function readActiveSnapshotMeta(
  sqlite: typeof import("node:sqlite") | null,
  dbDir: string,
): { format: 1 | 2 | 3; messagesSqlite: boolean } | null {
  const snapshotPath = join(dbDir, "snapshot.bin");
  const temporaryPath = `${snapshotPath}.tmp`;
  const rowsPath = join(dbDir, "rows.db");
  let activePath: string | null = existsSync(snapshotPath) ? snapshotPath : null;
  if (sqlite && existsSync(temporaryPath) && existsSync(rowsPath)) {
    try {
      const rowsDb = new sqlite.DatabaseSync(readOnlyLocation(rowsPath), { readOnly: true, readBigInts: true });
      try {
        const hasMeta = rowsDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
        const snapRow = hasMeta
          ? (rowsDb.prepare("SELECT value FROM meta WHERE name = 'snapshot'").get() as { value: string } | undefined)
          : undefined;
        const tempJournal = (deserialize(readFileSync(temporaryPath)) as { journal?: unknown } | null)?.journal;
        if (snapRow !== undefined && tempJournal === String(snapRow.value)) activePath = temporaryPath;
      } finally {
        rowsDb.close();
      }
    } catch {
      /* `importLegacyCliMessages` or `openPersistentIndexedDb` surfaces any `rows.db` error */
    }
  }
  if (!activePath) return null;
  const saved = deserialize(readFileSync(activePath)) as { format?: unknown; messagesSqlite?: unknown } | null;
  if (saved?.format !== 1 && saved?.format !== 2 && saved?.format !== 3) {
    throw new Error("This profile was last used by a newer version of ghostly (its store has a format this version does not read). Update ghostly to open it.");
  }
  return { format: saved.format, messagesSqlite: saved.messagesSqlite === true };
}

/**
 * Atomically migrates an existing unsealed `messages.sqlite` to a passphrase-sealed `messages.sqlite` (`sealed: true`),
 * leaving `messages_fts` empty and removing any unencrypted WAL/SHM sidecars.
 */
function resealExistingMessageStore(sqlite: typeof import("node:sqlite"), sqlitePath: string, rawKey: Uint8Array): void {
  const tempPath = `${sqlitePath}.reseal-${process.pid}`;
  for (const f of [tempPath, `${tempPath}-wal`, `${tempPath}-shm`]) rmSync(f, { force: true });
  const unsealed = openSqliteMessageStoreSync(sqlite, sqlitePath, { sealed: false });
  let sealedTarget: SqliteMessageStore | null = null;
  try {
    sealedTarget = openSqliteMessageStoreSync(sqlite, tempPath, { sealed: true, key: rawKey });
    for (const summary of unsealed.getAllChatSummaries()) {
      const rows = unsealed.getMessages(summary.linkId);
      if (rows.length) sealedTarget.putMessages(rows);
    }
    if (unsealed.isMigratedFromLegacy()) sealedTarget.markMigratedFromLegacy();
    sealedTarget.scrub();
    sealedTarget.close();
    sealedTarget = null;
    unsealed.close();
    for (const f of [`${sqlitePath}-wal`, `${sqlitePath}-shm`]) rmSync(f, { force: true });
    renameSync(tempPath, sqlitePath);
    for (const f of [`${tempPath}-wal`, `${tempPath}-shm`]) rmSync(f, { force: true });
  } catch (error) {
    sealedTarget?.close();
    unsealed.close();
    for (const f of [tempPath, `${tempPath}-wal`, `${tempPath}-shm`]) rmSync(f, { force: true });
    throw error;
  }
}

/**
 * Opens the profile's native SQLite + FTS5 message store (`<profile>/db/messages.sqlite`), runs an automatic one-time
 * idempotent migration from legacy `snapshot.bin` / `rows.db` / `journal.bin` when needed, and binds passphrase-sealed
 * key lifecycle (`setDataKey` / `whenDataKeyDropped`). Falls back cleanly (`sqliteStore: null`) when `node:sqlite` is
 * unavailable and no `messages.sqlite` exists yet.
 */
export async function openCliMessageStore(
  paths: { name: string; dir: string; db: string },
  options: OpenCliMessageStoreOptions = {},
): Promise<OpenedCliMessageStore> {
  const sqlite = await loadSqlite();
  const sqlitePath = join(paths.db, MESSAGES_SQLITE);
  const freshlyRestored = existsSync(join(paths.dir, RESTORED_MARK));

  if (!sqlite) {
    const snapMeta = readActiveSnapshotMeta(null, paths.db);
    if (existsSync(sqlitePath) || (!freshlyRestored && snapMeta?.messagesSqlite)) {
      throw new Error(`This profile keeps its messages in messages.sqlite, which needs Node 22.13 or newer (this is ${process.version}). Update Node to open it.`);
    }
    const { cryptoKey, rawKey } = await openProfileKeyMaterial(paths, options);
    const eventsKey = rawKey ? eventsJournalKey(rawKey) : null;
    rawKey?.fill(0);
    if (!cryptoKey) return { sqliteStore: null, eventsKey, releaseKeys: () => {} };
    setDataKey(cryptoKey);
    return { sqliteStore: null, eventsKey, releaseKeys: () => { dropDataKey(); } };
  }

  const existedBefore = existsSync(sqlitePath);
  const { sealed, rawKey, cryptoKey } = await openProfileKeyMaterial(paths, options);
  try {
    const snapMeta = readActiveSnapshotMeta(sqlite, paths.db);
    const expectsSqlite = !freshlyRestored && snapMeta?.messagesSqlite === true;
    const existing = peekExistingSqliteState(sqlite, sqlitePath);

    if (expectsSqlite && (!existing || !existing.migrated)) {
      throw new Error(MISSING_MESSAGES_SQLITE_ERROR);
    }
    if (existing?.sealed === 1 && !sealed) {
      throw new CliError("refused", LOCKED_ERROR);
    }
    if (existing?.sealed === 0 && sealed && rawKey) {
      resealExistingMessageStore(sqlite, sqlitePath, rawKey);
    }

    const sqliteStore = openSqliteMessageStoreSync(sqlite, sqlitePath, {
      sealed,
      ...(rawKey ? { key: rawKey } : {}),
    });

    try {
      if (!sqliteStore.isMigratedFromLegacy()) {
        await importLegacyCliMessages(paths.db, sqliteStore).catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          if (/requires rows\.db beside snapshot\.bin/.test(msg)) {
            throw new Error("This profile's store is missing rows.db (beside snapshot.bin): its messages cannot be read. Restore the profile from a backup.");
          }
          throw error;
        });
        sqliteStore.markMigratedFromLegacy();
        sqliteStore.sync();
      }
    } catch (error) {
      sqliteStore.close();
      if (!existedBefore) {
        for (const file of [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`]) rmSync(file, { force: true });
      }
      throw error;
    }

    if (cryptoKey) {
      setDataKey(cryptoKey);
      const stopDropListener = whenDataKeyDropped(() => sqliteStore.lock());
      return {
        sqliteStore,
        eventsKey: rawKey ? eventsJournalKey(rawKey) : null,
        releaseKeys: () => {
          stopDropListener();
          sqliteStore.lock();
          dropDataKey();
        },
      };
    }

    return {
      sqliteStore,
      eventsKey: null,
      releaseKeys: () => { sqliteStore.lock(); },
    };
  } finally {
    rawKey?.fill(0);
  }
}
