import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { toBase64Url } from "@ghostly/core";
import { FileDesk, type FileDeskDeps } from "../src/engine/fileDesk";
import { fileBytesOf, resetFileBytes } from "../src/shared/fileBytes";
import { fileStore } from "../src/shared/idb";
import { endedFileTransfer } from "../src/shared/storedFiles";
import type { FileTransferView } from "../src/shared/types";
// covers: files.large.resume

let full = false;
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quota = () => new DOMException("This device has no room left to save this", "QuotaExceededError");
const { put, add } = IDBObjectStore.prototype;
IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) { if (full) throw quota(); return put.apply(this, args); };
IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["add"]>) { if (full) throw quota(); return add.apply(this, args); };

afterEach(() => { full = false; resetFileBytes(); });

const desk = (transfers: Map<string, FileTransferView>, sent: Record<string, unknown>[] = []) => new FileDesk({
  send: (_link, frame) => { sent.push(frame); return true; },
  receivedBytes: () => 0,
  wireIds: () => new Set(),
  deleted: () => false,
  messageExists: async () => false,
  storeMessage: async () => {},
  transfers,
  changed: () => {},
} satisfies FileDeskDeps);

/**
 * On a full disk a received file fails cleanly (its pieces removed, its sender told `no-room`), but the write of that
 * failure is refused by the same full disk and was dropped: its record still said under way. After space was freed and
 * the app restarted, the file showed as arriving and stuck, then as "Cancelled by the sender" once its sender answered
 * the nudge. The refused write is made again until it goes, so the restart shows why it ended.
 */
it("keeps a received file's failure on a full disk and writes it once there is room, so a restart shows it", async () => {
  resetFileBytes(["idb"]);
  const transfers = new Map<string, FileTransferView>(), sent: Record<string, unknown>[] = [];
  const receiver = desk(transfers, sent);
  receiver.session("chat", true);
  const size = 3 * 1024 * 1024, chunk = 16 * 1024;
  await receiver.handle("chat", { t: "pf-offer", id: "wFullDisk01", name: "big.bin", mime: "application/octet-stream", size, ts: 1_700_000_000_000 });
  await settle(100);
  const [id] = [...transfers.keys()];
  // The disk fills once the first piece (1 MiB) is stored.
  for (let offset = 0; offset < size; offset += chunk) {
    if (offset === 1536 * 1024) full = true;
    await receiver.handle("chat", { t: "pf-data", id: "wFullDisk01", offset, data: toBase64Url(new Uint8Array(chunk).fill(7)) });
    await settle(2);
  }
  await vi.waitFor(() => expect(sent).toContainEqual({ t: "pf-refuse", id: "wFullDisk01", why: "no-room" }));
  expect(transfers.get(id)).toMatchObject({ state: "failed", error: expect.stringContaining("Could not store the file") });
  await settle(100);
  // Its end could not be written.
  expect((await fileStore.get(id))?.wire3?.state).toBe("active");

  // Space is freed, nothing else is written, and the app restarts a while later (fake-indexeddb runs on real timers).
  full = false;
  await settle(6_000);
  receiver.drop("chat");
  expect((await fileStore.get(id))?.wire3?.state).toBe("failed");
  const restarted = new Map<string, FileTransferView>();
  desk(restarted).restore("chat", await fileStore.listForLink("chat"));
  // Ended before this run: no view of it in the states, its record says how it ended (what its bubble reads).
  expect(restarted.has(id)).toBe(false);
  expect(endedFileTransfer(await fileStore.get(id))).toMatchObject({ state: "failed", error: expect.stringContaining("Could not store the file") });
}, 20_000);

/**
 * A file under 256 KiB is gathered whole (`FileAppender`) and first written at the flush before its digest check: on a
 * full disk that flush is refused, and the file ended "arrived damaged" with its sender told to send it again.
 */
it("a small file the disk had no room for at its check ends as no room, its sender told no-room, not damaged", async () => {
  resetFileBytes(["idb"]);
  const transfers = new Map<string, FileTransferView>(), sent: Record<string, unknown>[] = [];
  const receiver = desk(transfers, sent);
  receiver.session("chat", true);
  const size = 100_000, chunk = 16 * 1024, bytes = new Uint8Array(size).fill(9);
  await receiver.handle("chat", { t: "pf-offer", id: "wFullSmall1", name: "small.bin", mime: "application/octet-stream", size, ts: 1_700_000_000_000 });
  await settle(100);
  const [id] = [...transfers.keys()];
  full = true;
  for (let offset = 0; offset < size; offset += chunk) {
    await receiver.handle("chat", { t: "pf-data", id: "wFullSmall1", offset, data: toBase64Url(bytes.subarray(offset, offset + chunk)) });
  }
  const digest = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  await receiver.handle("chat", { t: "pf-sum", id: "wFullSmall1", size, digest });
  await vi.waitFor(() => expect(transfers.get(id)?.state).toBe("failed"));
  expect(transfers.get(id)?.error).toMatch(/^Could not store the file: QuotaExceededError\b/);
  expect(sent).toContainEqual({ t: "pf-refuse", id: "wFullSmall1", why: "no-room" });
  expect(sent).not.toContainEqual(expect.objectContaining({ t: "pf-refuse", why: "damaged" }));
});

/**
 * The check closes the file before it reads its digest back: a close the storage refuses (no room left for what it
 * writes then) ended the file "arrived damaged" with its sender told to send it again, which failed the same way.
 */
it("a received file whose storage refuses its close at the check ends as no room, its sender told no-room, not damaged", async () => {
  resetFileBytes(["idb"]);
  const backend = (await fileBytesOf("idb"))!;
  const close = vi.spyOn(backend, "close").mockRejectedValue(quota());
  const transfers = new Map<string, FileTransferView>(), sent: Record<string, unknown>[] = [];
  const receiver = desk(transfers, sent);
  receiver.session("chat", true);
  const size = 100_000, chunk = 16 * 1024, bytes = new Uint8Array(size).fill(5);
  await receiver.handle("chat", { t: "pf-offer", id: "wFullClose1", name: "close.bin", mime: "application/octet-stream", size, ts: 1_700_000_000_000 });
  await settle(100);
  const [id] = [...transfers.keys()];
  for (let offset = 0; offset < size; offset += chunk) {
    await receiver.handle("chat", { t: "pf-data", id: "wFullClose1", offset, data: toBase64Url(bytes.subarray(offset, offset + chunk)) });
  }
  const digest = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  await receiver.handle("chat", { t: "pf-sum", id: "wFullClose1", size, digest });
  await vi.waitFor(() => expect(transfers.get(id)?.state).toBe("failed"));
  expect(close).toHaveBeenCalled();
  expect(transfers.get(id)?.error).toMatch(/^Could not store the file: QuotaExceededError\b/);
  expect(sent).toContainEqual({ t: "pf-refuse", id: "wFullClose1", why: "no-room" });
  expect(sent).not.toContainEqual(expect.objectContaining({ t: "pf-refuse", why: "damaged" }));
  close.mockRestore();
});
