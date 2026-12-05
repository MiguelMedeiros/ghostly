import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { identityFromSeedB64 } from "@ghostly/core";
import { link, mkdir, open, readdir, readFile, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { open as openEnvelope } from "@ghostly/browser/backup/envelope";
import { BackupReader, BackupWriter, FRAME_BYTES, readBackupHeader, type BackupSource, type FrameCrypto } from "@ghostly/browser/backup/stream";
import { LIGHT_FILE_BYTES, LIGHT_VOICE_BYTES, keptInLight, type LightMark } from "@ghostly/browser/backup/light";
import { fileStore } from "@ghostly/browser/shared/idb";
import { bool, str, type Method } from "./apiKit";
import { CliError, localFileError } from "./errors";
import { RESTORED_MARK, acquireLock, listProfiles, profileExists, profilePaths, removeStoppedRestores, type ProfilePaths } from "./profiles";
import { peekStores } from "./runtime/storage";

/** The engine's own database in a profile's store. */
const PEER_DB = "ghostly";

/**
 * A headless profile's backup: the WISP 05 envelope around the profile itself, its store and its files, written and
 * read a piece at a time (envelope version 2), so a profile with large files never has to fit in memory. It restores
 * into a new headless profile; the app's own backups are made from its page's storage and are not this format
 * (WISP 1100 § Parity). A backup an older CLI made (version 1: everything in one sealed JSON document) still restores.
 */
const FORMAT = "ghostly-cli-profile/2";
const FORMAT_1 = "ghostly-cli-profile/1";

/** Version 1: the store and every file as base64 in one document. */
interface Payload1 { format: typeof FORMAT_1; createdAt: number; store: string; files: { path: string; data: string }[] }
/** Version 2, in order: the head, then each file (the store first) followed by its bytes, then the end. */
/**
 * `light`: a light backup (WISP 05 § Light backups) left the bytes of these files out. Their records are in the store;
 * the restored profile marks them when it first starts (`markLeftOutFiles`).
 */
type BackupRecord =
  | { t: "profile"; format: typeof FORMAT; createdAt: number; files: number; bytes: number; light?: LightMark & { ids: string[] } }
  | { t: "file"; kind: "store" | "file"; path?: string; size: number }
  | { t: "setting"; name: string; text: string }
  | { t: "end"; files: number; bytes: number };

/**
 * The profile's settings kept beside its store: auto-join (`groups.json`) and auto-answer (`calls.json`), which name its
 * chats and their contacts' keys, the chats held off their direct link (`holds.json`, `chat disconnect --hold`: the
 * store has such a chat on DHT only, and only this file says it comes back; the restored daemon ends a hold whose time
 * passed meanwhile at its start), and the apps it serves as a bot (`apps.json`, `app serve`: the engine offers apps/1
 * only while it holds one). Each travels as a `setting` record (an older CLI skips it); a backup without them restores
 * with auto-join and auto-answer off, no hold and no app served.
 */
const HOLDS = "holds.json";
const SETTINGS = ["groups.json", "calls.json", HOLDS, "apps.json"];

/**
 * What a backup holds of a record, as JSON: a writer writes no more, a restore takes no more, and measures it before
 * parsing it (JSON of nested brackets costs a hundred times more to parse than its size suggests). The largest record
 * is the head with a light backup's file ids (~50 bytes each): 16 MiB is some 300,000 files. Each setting is a short
 * list (chats and their keys, holds, served apps): ~100 bytes an entry, so 1 MiB is thousands of them. Every other
 * record (a file's, and one a newer CLI writes) is a few fields.
 */
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_SETTING_BYTES = 1024 * 1024;
const MAX_SMALL_RECORD_BYTES = 64 * 1024;
/**
 * The CLI writes every record but the head and the settings plain: all a bundle's JSON unpacks to is the bundle's
 * own size plus these (`BackupLimits`).
 */
const RESTORE_LIMITS = { recordBytes: MAX_RECORD_BYTES, totalBytes: MAX_RECORD_BYTES + SETTINGS.length * MAX_SETTING_BYTES, perByte: 1 };

/** A setting's text, or null for one the profile never wrote. */
const readSetting = (dir: string, name: string) => readFile(join(dir, name), "utf8").catch(unlessGone);

/** The holds a read of holds.json names (`holds.ts`), none for a file that does not parse, as the daemon reads it. */
function parseHolds(text: string | undefined): Record<string, unknown> {
  try {
    const holds: unknown = JSON.parse(text ?? "{}");
    return holds && typeof holds === "object" && !Array.isArray(holds) ? holds as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * Null for a file the profile removed since it was named (a deleted or disappearing message's, a group's files): the
 * daemon goes on while a backup runs, and such a file is left out of it, as one the profile no longer has.
 */
const unlessGone = (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; };

/**
 * The files a backup under way writes (the store in the clear, the backup not complete yet), removed if the process
 * leaves before the backup's own cleanup: Ctrl-C on a one-shot exits once the profile closed, the backup still running.
 * A restore's folder too (the profile in the clear), for a second Ctrl-C that leaves at once.
 */
const leftOnExit = new Set<string>();
const removeLeft = () => { for (const path of leftOnExit) try { rmSync(path, { recursive: true, force: true }); } catch { /* the others still go */ } };
process.on("exit", removeLeft);

/**
 * SIGTERM and SIGHUP (a service manager's stop, `timeout`, an SSH session that drops) end a one-shot with no exit at
 * all: only Ctrl-C is its own, and the daemon handles all three. While a backup runs, either removes its files, then
 * ends the process by that signal as it would have. The daemon (another handler) stops as it does, the exit removing them.
 */
const LEAVING = ["SIGTERM", "SIGHUP"] as const;
const onLeave = (signal: NodeJS.Signals) => {
  if (process.listenerCount(signal) > 1) return;
  removeLeft();
  for (const name of LEAVING) process.off(name, onLeave);
  process.kill(process.pid, signal);
};
const underWay = (...paths: string[]) => {
  if (!leftOnExit.size) for (const name of LEAVING) process.on(name, onLeave);
  for (const path of paths) leftOnExit.add(path);
};
const finished = (...paths: string[]) => {
  for (const path of paths) leftOnExit.delete(path);
  if (!leftOnExit.size) for (const name of LEAVING) process.off(name, onLeave);
};

/**
 * The name a backup is written under in `folder` until it is whole: hidden, and of one length whatever --out is. It was
 * `<path>.partial-<pid>-<hex>`, ~28 bytes over --out's name, and a name of 227 to 255 bytes, which the file system
 * takes, was refused as too long. Its own name too: two backups to one path in one daemon shared `<path>.partial-<pid>`,
 * the second removed the first's half-written file as one left by a stopped backup, and the first gave the path the
 * second's file.
 */
const partialName = (folder: string) => join(folder, `.ghostly-backup-${process.pid}-${randomBytes(6).toString("hex")}.partial`);
const PARTIAL = /^\.ghostly-backup-(\d+)-[0-9a-f]{12}\.partial$/;

/**
 * The half-written backups beside `path` that a process gone since left (killed, or older than the handling above):
 * nothing else removes them, and one with no passphrase starts with the store in the clear. A live process's stays.
 */
async function removeDeadPartials(path: string): Promise<void> {
  const prefix = `${basename(path)}.partial-`;
  for (const entry of await readdir(dirname(path)).catch(() => [])) {
    // As this CLI names it (`partialName`), any backup's into this folder, and as an older one did, `<path>.partial-<pid>`.
    const pid = Number((PARTIAL.exec(entry) ?? /^(\d+)(-[0-9a-f]{12})?$/.exec(entry.startsWith(prefix) ? entry.slice(prefix.length) : ""))?.[1]);
    if (!pid || pid === process.pid) continue;
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { alive = (error as NodeJS.ErrnoException).code === "EPERM"; }
    if (!alive) await rm(join(dirname(path), entry), { force: true });
  }
}

/**
 * Gives the whole backup at `partial` the name `path`, never over a file there (EEXIST). Where the file system has no
 * hard links (FAT/exFAT, the USB stick a profile is moved on, answers EPERM; some network shares ENOTSUP), it is copied
 * under the name, which it takes first; a copy cut short (a full stick) leaves no file. Before, "Not allowed to write
 * or read" and no backup.
 */
async function place(partial: string, path: string): Promise<void> {
  try { return await link(partial, path); } catch (error) {
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  const target = await open(path, "wx", 0o600);
  try {
    const source = await open(partial, "r"), buffer = new Uint8Array(FRAME_BYTES);
    try {
      // Each read written whole (`writeAll`): one write taking part of it (the stick filling) left a backup cut short.
      for (let read; (read = (await source.read(buffer, 0, buffer.length)).bytesRead);) await writeAll(target, buffer.subarray(0, read), undefined, path);
    } finally { await source.close(); }
    await target.sync();
    await target.close();
  } catch (error) {
    await target.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Every file under `root`, with the size its one stat read. A second stat of each for its size, all at once, held the
 * daemon's thread ~100 ms at 20,000 files; one removed after the walk is left out by the copy.
 */
async function walk(root: string, dir = root, out: { name: string; size: number }[] = []): Promise<{ name: string; size: number }[]> {
  let names: string[];
  try { names = await readdir(dir); } catch { return out; }
  for (const name of names) {
    const path = join(dir, name);
    const found = await stat(path).catch(unlessGone);
    if (!found) continue;
    if (found.isDirectory()) await walk(root, path, out);
    else out.push({ name: relative(root, path), size: found.size });
  }
  return out;
}

/**
 * A backup whose client went away (`CallScope.gone`: Ctrl-C on `profile backup` sent through a daemon, which said it
 * stopped) stops here, and its cleanup removes what it wrote. The daemon went on and wrote the whole backup, unsealed
 * with --no-passphrase, where the person was told none was made.
 */
function stillAsked(gone: AbortSignal | undefined): void {
  if (gone?.aborted) throw new CliError("interrupted", "The backup was stopped: the command that asked for it went away before it was written");
}

/**
 * A file's first `size` bytes into the backup, a frame at a time. One that got shorter meanwhile stops the backup.
 * `buffer` (`FRAME_BYTES`) is the backup's one for every file: a new one each zero-filled 1 MiB, for a 1 KB file too,
 * and 50,000 small files took half a minute. The writer copies each frame before `bytes` returns.
 */
async function copyIn(writer: BackupWriter, buffer: Uint8Array, path: string, size: number, opened?: FileHandle, gone?: AbortSignal): Promise<void> {
  const handle = opened ?? await open(path, "r");
  try {
    for (let at = 0; at < size;) {
      stillAsked(gone);
      const { bytesRead } = await handle.read(buffer, 0, Math.min(FRAME_BYTES, size - at), at);
      if (!bytesRead) throw new CliError("unavailable", `${path} changed while it was backed up: try again`);
      await writer.bytes(buffer.subarray(0, bytesRead));
      at += bytesRead;
    }
  } finally { await handle.close(); }
}

export const BACKUP_METHODS: Record<string, Method> = {
  /**
   * Writes the backup to `path` (resolved by the command), sealed with `passphrase`, or not encrypted when
   * `noPassphrase` is true: one of the two, never a guess. The store is written whole for it, every value inline. It is
   * written beside `path` and only takes its name once it is complete: a backup that fails leaves no file. `light`:
   * the files over the cut (`keptInLight`) are left out, their records kept.
   */
  async "profile.backup"(ctx, params, call) {
    const gone = call?.gone;
    const asked = str(params, "path", true), path = resolve(asked);
    // A folder is no name for the backup: one there was "exists: choose another name", as if a file were in the way,
    // and one with a separator at its end and no folder there became a file of that name (resolve() drops the slash).
    // A name too long for the file system is refused here, not once the whole backup is written and cannot take it.
    const there = await stat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENAMETOOLONG") throw localFileError(error, path) ?? error; });
    if (asked.endsWith("/") || asked.endsWith(sep) || there?.isDirectory()) {
      throw new CliError("bad_request", `${path} names a folder: name the backup's file in it, e.g. --out ${join(path, "<name>.ghostly-backup")} (path over the socket)`);
    }
    // `refused`, not `confirm` (exit 5, "pass --force"): backup takes no flag that writes over a file.
    if (existsSync(path)) throw new CliError("refused", `${path} exists: choose another name`);
    const passphrase = str(params, "passphrase"), unsealed = bool(params, "noPassphrase");
    if (!passphrase && !unsealed) throw new CliError("bad_request", "passphrase is required (or noPassphrase: true for a backup anyone can read)");
    if (passphrase && unsealed) throw new CliError("bad_request", "Give a passphrase or noPassphrase, not both");
    if (unsealed && ctx.runtime.messageStore?.sealed) throw new CliError("refused", "This profile is encrypted: back it up with a passphrase, not --no-passphrase");
    // The folder it goes in, checked first: a missing one is named, not the file written beside `path`.
    const folder = dirname(path);
    if (!(await stat(folder)).isDirectory()) throw new CliError("not_found", `${folder} is a file, not a folder`);
    const paths = ctx.runtime.paths;
    // The store as one snapshot with every value in it (the messages too, which the profile keeps in rows.db): a backup
    // any ghostly restores, this one or an older one. Its name is this backup's own: two at once in one daemon shared
    // one by the process id, and the first packed the other's store as its own, or removed it under the other.
    const store = join(paths.db, `backup-store-${process.pid}-${randomBytes(6).toString("hex")}.bin`);
    // The settings before the store, and the holds again after it, the backup keeping both reads' holds: a hold that
    // ends in between is in the backup with its chat already back on its live link (the restored daemon ends it,
    // nothing more), and one that starts in between (`holdChat` writes it before the chat goes on DHT only) is in it
    // too. Never the chat on DHT only with no hold to end.
    const settings: { name: string; text: string }[] = [];
    for (const name of SETTINGS) {
      const text = await readSetting(paths.dir, name);
      if (text !== null) settings.push({ name, text });
    }
    const partial = partialName(folder);
    let out: FileHandle | null = null, writing = false;
    // From its export on, the store (every message and key in the clear) goes however the backup ends: an export cut
    // short, a failure before the backup is written, and a process that leaves first (Ctrl-C on a one-shot), the
    // half-written backup with it. One a killed process left goes at the profile's next start (`startRuntime`), and its
    // half-written backup at the next backup to this path.
    underWay(store, partial);
    try {
      await removeDeadPartials(path);
      await ctx.runtime.store.exportSnapshot(store);
      stillAsked(gone);
      const holds = settings.find((setting) => setting.name === HOLDS), after = await readSetting(paths.dir, HOLDS);
      if (after !== null && after !== holds?.text) {
        const text = JSON.stringify({ ...parseHolds(holds?.text), ...parseHolds(after) }) + "\n";
        if (holds) holds.text = text; else settings.push({ name: HOLDS, text });
      }
      const light = bool(params, "light");
      const all = await walk(paths.files);
      // A file's name is its id: only one that could be a voice message under its larger cut is looked up.
      const kept = async (file: { name: string; size: number }) => keptInLight(file.size, false) || (file.size <= LIGHT_VOICE_BYTES && !!(await fileStore.get(basename(file.name)).catch(() => undefined))?.metadata?.voice);
      const files: typeof all = [], leftOut: typeof all = [];
      for (const file of all) (!light || (await kept(file)) ? files : leftOut).push(file);
      const storeSize = (await stat(store)).size, bytes = files.reduce((sum, file) => sum + file.size, 0);
      const leftOutBytes = leftOut.reduce((sum, file) => sum + file.size, 0);
      // Never a record a restore refuses (`MAX_RECORD_BYTES`): the backup is refused now, not when it is restored.
      const head = JSON.stringify({ t: "profile", format: FORMAT, createdAt: Date.now(), files: files.length, bytes, ...(light && { light: { maxFileBytes: LIGHT_FILE_BYTES, maxVoiceBytes: LIGHT_VOICE_BYTES, files: leftOut.length, bytes: leftOutBytes, ids: leftOut.map((file) => basename(file.name)) } }) } satisfies BackupRecord);
      if (head.length > MAX_RECORD_BYTES) throw new CliError("refused", `A light backup of this profile leaves out too many files to list (${leftOut.length}): make a full backup`);
      const records = settings.map(({ name, text }) => ({ name, json: JSON.stringify({ t: "setting", name, text } satisfies BackupRecord) }));
      const large = records.find((record) => record.json.length > MAX_SETTING_BYTES);
      if (large) throw new CliError("refused", `${large.name} of this profile is too large for a backup (over ${MAX_SETTING_BYTES / 1024 / 1024} MiB)`);

      writing = true;
      out = await open(partial, "wx", 0o600);
      const handle = out;
      // Frames are held up to FRAME_BYTES and written together, and sealed or chained at once (`nodeFrames`): a write
      // and a WebCrypto call per frame, two frames for each small file, took 16 s for 50,000 of them.
      let held: Uint8Array[] = [], heldBytes = 0;
      const flush = async () => {
        if (!held.length) return;
        const chunk = held.length === 1 ? held[0] : Buffer.concat(held);
        held = [];
        heldBytes = 0;
        // A write may take only part of the chunk (a disk filling): the rest goes on, and the disk's error with it. One
        // that takes nothing is a full disk, said as one naming --out, not "The backup's file took no more bytes".
        await writeAll(handle, chunk, undefined, path);
      };
      const sink = { write: async (chunk: Uint8Array) => { held.push(chunk); heldBytes += chunk.length; if (heldBytes >= FRAME_BYTES) await flush(); } };
      let writer: BackupWriter;
      try { writer = await BackupWriter.start(sink, unsealed ? null : passphrase!, undefined, 2, nodeFrames); } catch (error) { throw localFileError(error, path) ?? new CliError("bad_request", error instanceof Error ? error.message : String(error)); }
      const put = (record: BackupRecord) => writer.json(JSON.stringify(record));
      await writer.json(head);
      await put({ t: "file", kind: "store", size: storeSize });
      const buffer = new Uint8Array(FRAME_BYTES);
      await copyIn(writer, buffer, store, storeSize, undefined, gone);
      // Each file opened before its record: one removed since the walk is left out, and the end counts what went in.
      let copied = 0, copiedBytes = 0;
      for (const file of files) {
        const path = join(paths.files, file.name), handle = await open(path, "r").catch(unlessGone);
        if (!handle) continue;
        await put({ t: "file", kind: "file", path: file.name.split(sep).join("/"), size: file.size });
        await copyIn(writer, buffer, path, file.size, handle, gone);
        copied++;
        copiedBytes += file.size;
      }
      for (const { json } of records) await writer.json(json);
      await put({ t: "end", files: copied, bytes: copiedBytes });
      const written = await writer.finish();
      await flush();
      await handle.sync();
      await handle.close();
      out = null;
      // Its name only now, and never over a file that appeared meanwhile, nor once nobody asks for it.
      stillAsked(gone);
      try { await place(partial, path); } catch (error) { throw (error as NodeJS.ErrnoException).code === "EEXIST" ? new CliError("refused", `${path} exists: choose another name`) : error; }
      return { path, bytes: written, files: copied, protection: unsealed ? "none" : "passphrase", ...(light && { light: true, leftOut: leftOut.length, leftOutBytes }) };
    } catch (error) {
      // The name it is written under is never typed and gone after: an error on it (a folder it may not write) names
      // --out's file. Before, `Not allowed to write or read <path>.partial-<pid>-<hex>`, a file that is never there.
      const failed = error as NodeJS.ErrnoException;
      if (failed instanceof Error && failed.path === partial) {
        failed.path = path;
        failed.message = failed.message.replaceAll(partial, path);
      }
      // A write into the backup that found its disk full names the backup, not Node's bare "write". The store's export
      // writes into the profile, maybe on another disk: not named as the backup.
      const code = failed?.code;
      if (writing && (code === "ENOSPC" || code === "EDQUOT")) throw localFileError(error, path) ?? error;
      throw error;
    } finally {
      await out?.close().catch(() => {});
      // Each on its own, the store first: one that cannot be removed neither keeps the store nor takes the place of the
      // backup's own error.
      await rm(store, { force: true }).catch(() => {});
      await rm(partial, { force: true }).catch(() => {});
      finished(store, partial);
    }
  },
};

/** A file on disk as a backup's source: read in ranges, never whole. A folder opens, and is refused as one here. */
async function fileSource(path: string): Promise<BackupSource & { close(): Promise<void> }> {
  const handle = await open(path, "r");
  const found = await handle.stat();
  if (found.isDirectory()) { await handle.close(); throw new CliError("bad_request", `${path} is a folder: name a file`); }
  const { size } = found;
  return {
    size,
    read: async (offset, length) => {
      const buffer = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      let got = 0;
      while (got < buffer.length) { const { bytesRead } = await handle.read(buffer, got, buffer.length - got, offset + got); if (!bytesRead) break; got += bytesRead; }
      return buffer.subarray(0, got);
    },
    close: () => handle.close(),
  };
}

const TAG_BYTES = 16;
/**
 * A restore's frames checked with node:crypto and inflated with node:zlib, at once: through WebCrypto and a
 * DecompressionStream, async calls per frame, a backup of 200,000 tiny records took ~6 s to open (~36 s gzipped), so
 * many small records cost far more than their bytes.
 */
const nodeFrames: FrameCrypto = {
  sha256: (...parts) => { const hash = createHash("sha256"); for (const part of parts) hash.update(part); return hash.digest(); },
  open: (key, iv, additionalData, sealed) => {
    if (sealed.length < TAG_BYTES) throw new Error("A frame shorter than its tag");
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(additionalData);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()]);
  },
  seal: (key, iv, additionalData, plain) => {
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(additionalData);
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  },
  gunzip: (bytes, limit) => {
    try { return gunzipSync(bytes, { maxOutputLength: Math.max(1, limit) }); } catch (error) {
      throw new Error((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError ? "This backup is too large to restore" : "A frame that does not inflate", { cause: error });
    }
  },
};

/** A version 1 backup is one JSON object, and `seal` writes its format first. */
const VERSION_1_START = /^\s*\{\s*"format"\s*:\s*"ghostly-backup"/;

/**
 * Whether the backup at `file` is sealed with a passphrase or was made without one, read from its clear header.
 * A file that is neither version is refused here, before any passphrase is asked for: the path is what is wrong.
 */
export async function backupFileProtection(file: string): Promise<"passphrase" | "none"> {
  const source = await fileSource(file);
  try {
    let found: Awaited<ReturnType<typeof readBackupHeader>>;
    try { found = await readBackupHeader(source); } catch (error) { throw new CliError("refused", error instanceof Error ? error.message : String(error)); }
    if (found) return found.header.protection;
    if (!VERSION_1_START.test(new TextDecoder().decode(await source.read(0, 256)))) throw new CliError("refused", "This is not a Ghostly backup");
    return "passphrase";
  } finally { await source.close(); }
}

/** Where a path named by a backup lands inside the new profile's files folder; never outside it. */
function inside(root: string, path: unknown): string {
  const target = typeof path === "string" && path ? resolve(root, path) : "";
  if (!target.startsWith(resolve(root) + sep)) throw new CliError("refused", "The backup names a file outside its folder");
  return target;
}

/**
 * The folder a restore writes into, beside the profiles: it takes the profile's name only once everything is in it,
 * so a restore that is stopped at any moment (Ctrl-C, a kill, the power) leaves no profile, whole or half-made.
 * Stopped by a signal, the restore removes it itself (`restoreProfile`'s `stop`), or the process's exit does; what
 * a killed one left goes here and when the profiles are listed (`removeStoppedRestores`), its process gone.
 */
async function restoringFolder(home: string, name: string): Promise<ProfilePaths> {
  const root = join(home, "profiles");
  await mkdir(root, { recursive: true, mode: 0o700 });
  removeStoppedRestores(root);
  const dir = join(root, `.restoring-${name}-${process.pid}`);
  leftOnExit.add(dir);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { mode: 0o700 });
  return { ...profilePaths(home, name), dir, db: join(dir, "db"), files: join(dir, "files") };
}

/**
 * The keys a profile answers its contacts with, from the store in `db` (the app's `identityKeysOf`): each chat's
 * participation key (its chat key for an older chat) and the DID key. A seed sealed with a key is not compared.
 */
export function identityKeys(db: string): Set<string> {
  const stores = peekStores(db, PEER_DB, ["links", "settings"]);
  const keys = new Set<string>();
  for (const link of stores.get("links")!.values()) {
    const { participationSeed, seedB64 } = (link ?? {}) as { participationSeed?: unknown; seedB64?: unknown };
    const seed = typeof participationSeed === "string" ? participationSeed : typeof seedB64 === "string" ? seedB64 : null;
    if (!seed) continue;
    try { keys.add(`chat:${identityFromSeedB64(seed).pubKeyZ32}`); } catch { /* not a seed: nothing to compare */ }
  }
  const did = (stores.get("settings")!.get("profileDid") as { publicKey?: unknown } | undefined)?.publicKey;
  if (typeof did === "string" && did) keys.add(`did:${did}`);
  return keys;
}

/**
 * The backup whose store is in `db` is of the same person as profiles of this home (WISP 05 § Restoring on the same
 * device): a copy beside them would answer their contacts as them, and with both running messages land in either one
 * and wallets race on the same funds. Refused, naming them, unless `copy` says to make it anyway. Each profile's store
 * is read from its files, a running one's too; one that cannot be read is no match, and a backup whose store this
 * cannot read has nothing to compare.
 */
export function refuseSameProfile(home: string, db: string, copy: boolean): void {
  if (copy) return;
  let theirs: Set<string>;
  try { theirs = identityKeys(db); } catch { return; }
  if (!theirs.size) return;
  const same = listProfiles(home).filter((name) => {
    try { return [...identityKeys(profilePaths(home, name).db)].some((key) => theirs.has(key)); } catch { return false; }
  });
  if (!same.length) return;
  const named = same.join(", ");
  throw new CliError("refused", `This backup is of the same person as ${same.length > 1 ? "profiles" : "profile"} ${named}: a copy would act as them to their contacts, and with both running messages can land in either one and wallets can spend the same money. Pass --copy to restore it anyway`, { reason: "same-profile", profiles: same });
}

/**
 * The folder is whole: marked as a restored copy (`RESTORED_MARK`, which names the files a light backup left out),
 * then given the profile's name. Never over a profile, and never beside one of the same person unless `copy`: the
 * check runs again here, one restore of the home at a time (`oneRestoreAtATime`), so two restores of one backup
 * started together, each of which passed it before the other had a profile, do not both end as one.
 */
async function finishRestore(home: string, name: string, work: ProfilePaths, leftOut: string[], copy: boolean, stop?: AbortSignal): Promise<ProfilePaths> {
  const paths = profilePaths(home, name);
  await writeFile(join(work.dir, RESTORED_MARK), leftOut.length ? JSON.stringify({ leftOut }) : "", { mode: 0o600 });
  return await oneRestoreAtATime(home, stop, async () => {
    refuseSameProfile(home, work.db, copy);
    if (existsSync(paths.dir)) throw new CliError("refused", `Profile ${name} exists: restore into a new name`);
    stop?.throwIfAborted();
    await rename(work.dir, paths.dir);
    return paths;
  });
}

/** How long a restore waits for another of the same home to give its folder a name; that takes a moment. */
const RESTORE_WAIT_MS = 60_000;

/**
 * Runs `step` holding the home's restore lock (`acquireLock`'s, on a file beside the profiles that no profile name
 * can be): another restore that holds it is waited for, one that died holding it is not.
 */
async function oneRestoreAtATime<T>(home: string, stop: AbortSignal | undefined, step: () => Promise<T>): Promise<T> {
  const root = join(home, "profiles");
  // `acquireLock` reads the name (for its errors), the folder (for a daemon's claim: none there) and the lock.
  const lock = { ...profilePaths(home, "restore"), name: "restore", dir: join(root, ".restore"), lock: join(root, ".restore.lock") };
  const until = Date.now() + RESTORE_WAIT_MS;
  for (;;) {
    let release: () => void;
    try { release = acquireLock(lock); } catch (error) {
      if (!(error instanceof CliError && error.code === "busy")) throw error;
      if (Date.now() > until) throw new CliError("busy", "Another restore in this home is still finishing: try again", error.details);
      stop?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }
    try { return await step(); } finally { release(); }
  }
}

/**
 * Opens the backup at `file` into a new profile (never over an existing one), with its passphrase when it has one.
 * Runs with no engine: nothing is open yet. A backup that is refused, damaged or cut short leaves no profile behind,
 * and neither does a restore that is stopped while it runs (`restoringFolder`): `stop` aborted (Ctrl-C) ends it at its
 * next record with its reason, the folder removed. The profile is marked as a restored copy: its engine, the first
 * time it starts, treats the money in it as a restore does (`RESTORED_MARK`). A backup of the same person as a
 * profile of this home is refused once its store is read, before its files, unless `copy` (`refuseSameProfile`).
 */
export async function restoreProfile(home: string, name: string, file: string, passphrase?: string, stop?: AbortSignal, copy = false): Promise<ProfilePaths> {
  if (passphrase === undefined) return await restoreWith(home, name, file, undefined, stop, copy);
  let first: unknown;
  for (const form of passphraseForms(passphrase)) {
    try { return await restoreWith(home, name, file, form, stop, copy); } catch (error) {
      if (!(error instanceof CliError && error.code === "refused" && error.message.startsWith("Wrong passphrase"))) throw error;
      first ??= error;
    }
  }
  throw first;
}

/**
 * The passphrase as given, then the forms the same passphrase may have been sealed with. An older CLI left out only
 * one line break at the end of a passphrase file and took the environment as given: a backup sealed from a file with a
 * byte order mark, a second line break, a lone carriage return or UTF-16 bytes opened with that file only, and one
 * sealed from the environment did not open with a CRLF or BOM file. Each form is one more key derivation on a wrong
 * passphrase, so the list stays short.
 */
export function passphraseForms(given: string): string[] {
  // UTF-16 read as UTF-8: its byte order mark is two replacement characters and every ASCII character is followed by a NUL.
  const core = (given.includes("\0") ? given.replace(/\uFFFD|\0/g, "") : given).trim();
  if (!core) return [given];
  const asUtf16 = Buffer.from(`\uFEFF${core}\r\n`, "utf16le").toString("utf8");
  return [...new Set([given, core, `\uFEFF${core}`, `${core}\n`, `${core}\r`, asUtf16])];
}

/**
 * Writes all of `chunk` to `handle` (at `position` when given, else where the file is). One `FileHandle.write` may
 * take only part of it, a disk filling as it writes, and says so only in `bytesWritten`: the rest is written by the
 * next call, where the disk's ENOSPC comes. A write that takes nothing is the same full disk, as ENOSPC says it,
 * naming `file` when given.
 */
export async function writeAll(handle: FileHandle, chunk: Uint8Array, position?: number, file?: string): Promise<void> {
  for (let at = 0; at < chunk.length;) {
    const { bytesWritten } = await handle.write(chunk, at, chunk.length - at, position === undefined ? null : position + at);
    if (!bytesWritten) throw localFileError(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" }), file)!;
    at += bytesWritten;
  }
}

/**
 * The answer to a backup's file that can't be made in the restore's hidden folder, never naming that folder. A name
 * given twice, a file inside a file or a name with a NUL in it: only a changed backup holds one. A name longer than
 * the disk takes, or a path longer than the system allows with every name in it short: `bad_request`, worded true for
 * both. Any other error (a full disk, a folder not allowed) is returned as it is, for `localFileError`.
 */
function restoreWriteError(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (code === "ENAMETOOLONG") return new CliError("bad_request", "A file name or folder path in this backup is too long for this file system");
  return ["EEXIST", "ENOTDIR", "ERR_INVALID_ARG_VALUE"].includes(code) ? new CliError("refused", "This backup is damaged: it was changed or cut short") : error;
}

/** One restore with one passphrase (none for a backup made without one). */
async function restoreWith(home: string, name: string, file: string, passphrase?: string, stop?: AbortSignal, copy = false): Promise<ProfilePaths> {
  if (profileExists(home, name)) throw new CliError("refused", `Profile ${name} exists: restore into a new name`);
  const source = await fileSource(file);
  let work: ProfilePaths | null = null;
  try {
    let reader: BackupReader | null;
    try { reader = await BackupReader.open(source, passphrase, undefined, { limits: RESTORE_LIMITS, frames: nodeFrames }); } catch (error) { throw new CliError("refused", error instanceof Error ? error.message : String(error)); }
    if (!reader) {
      const payload = await readWhole(file, passphrase ?? "");
      stop?.throwIfAborted();
      work = await restoringFolder(home, name);
      await writeWhole(work, payload, stop);
      return await finishRestore(home, name, work, [], copy, stop);
    }
    const next = async () => { stop?.throwIfAborted(); try { return await reader.next(); } catch (error) { throw new CliError("refused", error instanceof Error ? error.message : String(error)); } };
    const parse = (json: string) => { try { return JSON.parse(json) as BackupRecord; } catch { throw new CliError("refused", "This backup is damaged: it was changed or cut short"); } };

    // The first record is read (and with it the passphrase checked) before any folder is made.
    const first = await next();
    const head = first?.json === undefined ? null : parse(first.json);
    if (head?.t !== "profile" || head.format !== FORMAT) throw new CliError("refused", "This backup is not a headless Ghostly profile");
    const leftOut = Array.isArray(head.light?.ids) ? head.light.ids.filter((id): id is string => typeof id === "string") : [];
    work = await restoringFolder(home, name);
    const paths = work;
    await mkdir(paths.db, { recursive: true, mode: 0o700 });
    // A file's frames are held up to FRAME_BYTES and written together: one write per frame, however small, cost ~35 µs.
    let out: { handle: FileHandle; left: number; store: boolean; held: Uint8Array[]; heldBytes: number } | null = null, files = 0, bytes = 0, ended = false, stored = false;
    const flush = async (file: NonNullable<typeof out>) => {
      // Whole, or the restore fails: the last file's last write has no write after it to meet a full disk.
      if (file.held.length) await writeAll(file.handle, file.held.length === 1 ? file.held[0] : Buffer.concat(file.held));
      file.held = [];
      file.heldBytes = 0;
    };
    try {
      for (let record = await next(); record; record = await next()) {
        if (ended) throw new CliError("refused", "This backup is damaged: it was changed or cut short");
        if (record.bytes) {
          if (!out || record.bytes.length > out.left) throw new CliError("refused", "This backup is damaged: it was changed or cut short");
          if (!record.bytes.length) continue;
          out.held.push(record.bytes);
          out.heldBytes += record.bytes.length;
          out.left -= record.bytes.length;
          if (out.heldBytes >= FRAME_BYTES) await flush(out);
          continue;
        }
        if (out) {
          if (out.left) throw new CliError("refused", "This backup is damaged: it was changed or cut short");
          await flush(out);
          await out.handle.close();
          const store = out.store;
          out = null;
          if (store) refuseSameProfile(home, paths.db, copy);
        }
        // Measured before it is parsed: a setting's record no larger than any this CLI writes, every other one small.
        if (record.json.length > MAX_SETTING_BYTES) throw new CliError("refused", "This backup is too large to restore");
        const value = parse(record.json);
        if (value.t !== "setting" && record.json.length > MAX_SMALL_RECORD_BYTES) throw new CliError("refused", "This backup is too large to restore");
        if (value.t === "end") { ended = value.files === files && value.bytes === bytes; if (!ended) throw new CliError("refused", "This backup is damaged: it was changed or cut short"); continue; }
        if (value.t === "setting") {
          if (SETTINGS.includes(value.name) && typeof value.text === "string") {
            try { await writeFile(join(paths.dir, value.name), value.text, { mode: 0o600, flag: "wx" }); } catch (error) { throw (error as NodeJS.ErrnoException).code === "EEXIST" ? new CliError("refused", "This backup is damaged: it was changed or cut short") : error; }
          }
          continue;
        }
        if (value.t !== "file" || !Number.isSafeInteger(value.size) || value.size < 0) continue;
        let target: string;
        if (value.kind === "store") { target = join(paths.db, "snapshot.bin"); stored = true; }
        else { target = inside(paths.files, value.path); files += 1; bytes += value.size; }
        let handle: FileHandle;
        try {
          if (value.kind !== "store") await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          handle = await open(target, "wx", 0o600);
        } catch (error) { throw restoreWriteError(error); }
        out = { handle, left: value.size, store: value.kind === "store", held: [], heldBytes: 0 };
      }
      if (out || !ended || !stored) throw new CliError("refused", "This backup is damaged: it was changed or cut short");
    } finally { await out?.handle.close().catch(() => {}); }
    return await finishRestore(home, name, work, leftOut, copy, stop);
  } catch (error) {
    if (work) await rm(work.dir, { recursive: true, force: true });
    throw error;
  } finally {
    if (work) leftOnExit.delete(work.dir);
    await source.close();
  }
}

/** A version 1 backup: one sealed JSON document, read whole. */
async function readWhole(file: string, passphrase: string): Promise<Payload1> {
  let payload: Payload1;
  try { payload = JSON.parse(await openEnvelope(await readFile(file, "utf8"), passphrase)) as Payload1; } catch (error) { throw new CliError("refused", error instanceof Error ? error.message : String(error)); }
  if (payload?.format !== FORMAT_1 || typeof payload.store !== "string" || !Array.isArray(payload.files)) throw new CliError("refused", "This backup is not a headless Ghostly profile");
  return payload;
}

async function writeWhole(paths: ProfilePaths, payload: Payload1, stop?: AbortSignal): Promise<void> {
  await mkdir(paths.db, { recursive: true, mode: 0o700 });
  await writeFile(join(paths.db, "snapshot.bin"), Buffer.from(payload.store, "base64"), { mode: 0o600 });
  for (const entry of payload.files) {
    stop?.throwIfAborted();
    const target = inside(paths.files, entry.path);
    try {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, Buffer.from(entry.data, "base64"), { mode: 0o600, flag: "wx" });
    } catch (error) {
      // A name longer than the disk takes: said without the restore's hidden folder.
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") throw new CliError("bad_request", "A file name in this backup is too long for this file system (at most 255 bytes)");
      // A name given twice, a file inside a file or a name with a NUL in it: only a changed backup holds one.
      throw ["EEXIST", "ENOTDIR", "ERR_INVALID_ARG_VALUE"].includes((error as NodeJS.ErrnoException).code ?? "") ? new CliError("refused", "This backup is damaged: it was changed or cut short") : error;
    }
  }
}
