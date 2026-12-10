import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decode } from "../src/backup/codec";
import { BackupReader, bytesSource, memorySink } from "../src/backup/stream";
import { STORES, openDb, setDatabaseName, transact, wrap } from "../src/shared/idb";
import { registerFileBytes, resetFileBytes, type FileBytes } from "../src/shared/fileBytes";
import { setStorageProfile } from "../../../apps/ui/src/lib/storage";
import { createProfile } from "../../../apps/ui/src/lib/profiles";
import { profileBackupSizes, writeProfileBackup } from "../../../apps/ui/src/lib/profileBackup";
// covers: backup.profile.file, backup.light

/*
 * A backup and Settings' size estimate read each file's size before anything shows or is written. Each is a round trip
 * to file storage (the OPFS worker, Desktop's IPC), and they went one at a time: in Chromium 1,000 files took about 2 s,
 * 4,000 about 7 s, against 0.35 s and 1.4 s 16 at a time (bug hunt, 2026-12-04).
 */

class FakeStorage {
  entries = new Map<string, string>();
  get length() { return this.entries.size; }
  key(i: number) { return [...this.entries.keys()][i] ?? null; }
  getItem(k: string) { return this.entries.get(k) ?? null; }
  setItem(k: string, v: string) { this.entries.set(k, v); }
  removeItem(k: string) { this.entries.delete(k); }
}

/** OPFS file storage whose size reads each take a moment, counting how many are asked at once. */
function slowSizes() {
  const files = new Map<string, Uint8Array>();
  const reads = { now: 0, most: 0, total: 0 };
  const view = (space: string): FileBytes => ({
    kind: "opfs",
    append: async (id: string, _offset: number, bytes: Uint8Array) => { files.set(`${space}/${id}`, bytes); },
    size: async (id: string) => {
      reads.now += 1; reads.total += 1; reads.most = Math.max(reads.most, reads.now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      reads.now -= 1;
      return files.get(`${space}/${id}`)?.length ?? null;
    },
    read: async (id: string, offset: number, length: number) => files.get(`${space}/${id}`)!.slice(offset, offset + length),
    forSpace: (other: string) => view(other),
  } as unknown as FileBytes);
  return { store: view("ghostly"), reads };
}

let opfs: ReturnType<typeof slowSizes>;
beforeEach(async () => {
  for (const { name } of await indexedDB.databases()) await new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name!); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
  setStorageProfile("");
  setDatabaseName("ghostly");
  resetFileBytes();
  opfs = slowSizes();
  registerFileBytes("opfs", async () => opfs.store);
  Object.defineProperty(globalThis, "localStorage", { value: new FakeStorage(), configurable: true });
  Object.defineProperty(globalThis, "window", { value: { dispatchEvent: vi.fn(), location: { hash: "", reload: vi.fn() } }, configurable: true });
  const derive = crypto.subtle.deriveKey.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) => derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
});
afterEach(() => {
  registerFileBytes("opfs", async () => null);
  resetFileBytes();
  vi.restoreAllMocks();
});

const PASS = "a long backup passphrase";
const MIB = 1024 * 1024;
const pattern = (length: number, seed: number) => { const out = new Uint8Array(length); for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 17) & 255; return out; };
const id = (n: number) => `link1-in-f${String(n).padStart(2, "0")}`;

/** 40 files in file storage, the 6th over a light backup's 1 MiB cut. */
async function seed() {
  localStorage.setItem("ghostly_app_settings", JSON.stringify({ defaultNickname: "Nick" }));
  await openDb();
  const size = (n: number) => n === 5 ? MIB + 1 : 100 + n;
  for (let n = 0; n < 40; n++) await opfs.store.append(id(n), 0, pattern(size(n), n));
  await transact([STORES.links, STORES.files, STORES.fileState], (s) => {
    s[STORES.links].put({ id: "link1", seedB64: "seed", peerPubKeyZ32: "peer" });
    for (let n = 0; n < 40; n++) {
      s[STORES.files].put({ id: id(n), linkId: "link1", createdAt: n, direction: "in", metadata: { name: `${n}.jpg`, size: size(n), mime: "image/jpeg", timestamp: n } });
      s[STORES.fileState].put({ id: id(n), bytes: "opfs", transfer: { state: "done", transferred: size(n), size: size(n) } });
    }
  });
  return Array.from({ length: 40 }, (_, n) => size(n));
}

it("the size estimate asks file storage for the files' sizes 16 at a time", async () => {
  const sizes = await seed();

  const total = sizes.reduce((sum, size) => sum + size, 0);
  expect(await profileBackupSizes()).toEqual({ everything: total, light: total - (MIB + 1), leftOut: 1, leftOutBytes: MIB + 1 });
  expect(opfs.reads.total).toBe(40);
  expect(opfs.reads.most).toBe(16);
});

it("a backup asks for them 16 at a time too, and carries the files in their records' order", async () => {
  const sizes = await seed();

  const sink = memorySink();
  const result = await writeProfileBackup(sink, { passphrase: PASS, light: true });
  expect(result).toMatchObject({ files: 39, fileBytes: sizes.reduce((sum, size) => sum + size, 0) - (MIB + 1), skipped: 0, leftOut: 1, leftOutBytes: MIB + 1 });
  expect(opfs.reads.total).toBe(40);
  expect(opfs.reads.most).toBe(16);
  const reader = (await BackupReader.open(bytesSource(sink.bytes()), PASS))!;
  const carried: string[] = [];
  for (let record = await reader.next(); record; record = await reader.next()) {
    const value = record.json === undefined ? null : decode(record.json) as { t: string; row?: { id: string } };
    if (value?.t === "file") carried.push(value.row!.id);
  }
  expect(carried).toEqual(Array.from({ length: 40 }, (_, n) => id(n)).filter((_, n) => n !== 5));
});

it("another profile's files kept as pieces in its database open it once, and the backup closes it", async () => {
  const work = createProfile("Work");
  const dbName = `ghostly_${work.id}`;
  const request = indexedDB.open(dbName, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("settings");
    db.createObjectStore("links", { keyPath: "id" });
    const files = db.createObjectStore("files", { keyPath: "id" }), state = db.createObjectStore("fileState", { keyPath: "id" });
    const chunks = db.createObjectStore("fileChunks", { keyPath: ["id", "index"] });
    for (let n = 0; n < 20; n++) {
      files.put({ id: `w-in-${n}`, linkId: "w", createdAt: n, metadata: { name: `${n}.mp4`, size: 300 + n, mime: "video/mp4", timestamp: n } });
      state.put({ id: `w-in-${n}`, bytes: "idb" });
      chunks.put({ id: `w-in-${n}`, index: 0, length: 300 + n, data: new Blob([pattern(300 + n, n)]) });
    }
  };
  (await wrap(request)).close();
  await openDb();
  const opens = vi.spyOn(indexedDB, "open");

  const result = await writeProfileBackup(memorySink(), { passphrase: PASS, id: work.id });

  expect(result).toMatchObject({ files: 20, skipped: 0 });
  // A connection left open would hold up the profile's deletion (and any upgrade of its database) for good.
  expect(opens.mock.calls.filter(([name]) => name === dbName).length).toBe(2);
  const deleted = await new Promise<string>((resolve) => { const r = indexedDB.deleteDatabase(dbName); r.onsuccess = () => resolve("deleted"); r.onblocked = () => resolve("blocked"); });
  expect(deleted).toBe("deleted");
});
