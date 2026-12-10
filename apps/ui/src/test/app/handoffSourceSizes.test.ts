import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { digestText, registerFileBytes, resetFileBytes, type FileBytes } from "@ghostly/browser/shared/fileBytes";
import { setDatabaseName } from "@ghostly/browser/shared/idb";
import { handoffProfileHost } from "../../lib/handoffProfile";
// covers: devices.handoff

/*
 * A move lists the giver's files at Move, at pass 1 and again at pass 2, while the giver is frozen. Each file's size is a
 * round trip to file storage (the OPFS worker, Desktop's IPC), and they went one at a time: in Chromium 1,000 files took
 * about 2 s a listing, 4,000 about 7 s, against 0.35 s and 1.4 s 16 at a time (bug hunt, 2026-12-04).
 */

const GIVER = "ghostly_giver";

/** OPFS file storage whose size reads each take a moment, counting how many are asked at once. */
function slowSizes() {
  const files = new Map<string, Uint8Array>();
  const reads = { now: 0, most: 0, total: 0 };
  const view = (space: string): FileBytes => ({
    kind: "opfs",
    append: async (id: string, _offset: number, bytes: Uint8Array) => { files.set(`${space}/${id}`, bytes); },
    size: async (id: string) => {
      reads.now += 1; reads.total += 1; reads.most = Math.max(reads.most, reads.now);
      // Later records answer first, so a listing that kept the answers in arrival order would show it.
      await new Promise((resolve) => setTimeout(resolve, 40 - Number(/f(\d+)$/.exec(id)?.[1] ?? 0)));
      reads.now -= 1;
      return files.get(`${space}/${id}`)?.length ?? null;
    },
    read: async (id: string, offset: number, length: number) => files.get(`${space}/${id}`)!.slice(offset, offset + length),
    digest: async (id: string) => digestText(sha256(files.get(`${space}/${id}`)!)),
    forSpace: (other: string) => view(other),
  } as unknown as FileBytes);
  return { store: view("ghostly"), reads };
}

function profileDatabase(name: string, files: object[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("files", { keyPath: "id" });
      r.result.createObjectStore("fileState", { keyPath: "id" });
      r.result.createObjectStore("apps", { keyPath: "ref" });
    };
    r.onsuccess = () => {
      const tx = r.result.transaction("files", "readwrite");
      for (const row of files) tx.objectStore("files").put(row);
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    r.onerror = () => reject(r.error);
  });
}

let opfs: ReturnType<typeof slowSizes>;
beforeEach(() => {
  setDatabaseName("ghostly");
  opfs = slowSizes();
  registerFileBytes("opfs", async () => opfs.store);
  resetFileBytes(["opfs"]);
});
afterEach(() => {
  registerFileBytes("opfs", async () => null);
  resetFileBytes();
});

describe("a move lists the giver's files", () => {
  it("asks file storage for their sizes 16 at a time, and lists them in their records' order", async () => {
    const space = opfs.store.forSpace!(GIVER);
    const rows: object[] = [], expected: { id: string; size: number; sha256: string }[] = [];
    for (let n = 0; n < 40; n++) {
      const id = `link1-in-f${String(n).padStart(2, "0")}`, bytes = Uint8Array.from({ length: 10 + n }, (_, i) => (i + n) % 251);
      await space.append(id, 0, bytes);
      rows.push({ id, linkId: "link1", direction: "in", bytes: "opfs", digest: digestText(sha256(bytes)), createdAt: n, metadata: { name: `${n}.jpg`, size: bytes.length, mime: "image/jpeg", timestamp: n } });
      expected.push({ id, size: bytes.length, sha256: digestText(sha256(bytes)) });
    }
    await profileDatabase(GIVER, rows);

    const files = await handoffProfileHost("1.17.1", "web").source(GIVER).files();

    expect(files).toEqual(expected);
    expect(opfs.reads.total).toBe(40);
    expect(opfs.reads.most).toBe(16);
  });

  it("still lists the files after one whose size read fails, in their order", async () => {
    const space = opfs.store.forSpace!(GIVER);
    const rows: object[] = [], expected: { id: string; size: number; sha256: string }[] = [];
    for (let n = 0; n < 20; n++) {
      const id = `link1-in-f${String(n).padStart(2, "0")}`, bytes = Uint8Array.from({ length: 3 + n }, (_, i) => (i + n) % 251);
      await space.append(id, 0, bytes);
      rows.push({ id, linkId: "link1", direction: "in", bytes: "opfs", digest: digestText(sha256(bytes)), createdAt: n, metadata: { name: `${n}`, size: bytes.length, mime: "image/jpeg", timestamp: n } });
      if (n > 0) expected.push({ id, size: bytes.length, sha256: digestText(sha256(bytes)) });
    }
    await profileDatabase(GIVER, rows);
    const size = opfs.store.forSpace!;
    vi.spyOn(opfs.store, "forSpace").mockImplementation((other: string) => {
      const view = size(other);
      return { ...view, size: async (id: string) => { if (id === "link1-in-f00") throw new Error("No such file"); return view.size(id); } } as FileBytes;
    });

    expect(await handoffProfileHost("1.17.1", "web").source(GIVER).files()).toEqual(expected);
  });
});
