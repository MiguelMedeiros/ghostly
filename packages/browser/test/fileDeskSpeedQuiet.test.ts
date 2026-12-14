import { afterEach, expect, it, vi } from "vitest";
import { FILE_LIMITS, type FileTransferRecord } from "@ghostly/core";
import { FileDesk, outgoingFileId } from "../src/engine/fileDesk";
import { fileStore } from "../src/shared/idb";
import type { FileTransferView } from "../src/shared/types";
// covers: files.large.resume

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const SIZE = 100_000_000;
const record = (confirmed: number): FileTransferRecord => ({
  id: "w1", direction: "out", state: "sending", confirmed, since: 1, file: { name: "big.bin", size: SIZE, mime: "application/octet-stream", timestamp: 1 },
} as FileTransferRecord);

function desk() {
  vi.spyOn(fileStore, "patch").mockResolvedValue(undefined);
  const transfers = new Map<string, FileTransferView>();
  const changed = vi.fn();
  const desk = new FileDesk({ send: () => false, receivedBytes: () => 0, wireIds: () => new Set(), deleted: () => false, storeMessage: async () => {}, transfers, changed });
  /** The contact confirmed `confirmed` bytes (`progress`), or a session said again where the file stands. */
  const moved = (confirmed: number, progress = true) => (desk as unknown as { changed(l: string, r: FileTransferRecord, t: number, p: boolean): void }).changed("chat", record(confirmed), confirmed, progress);
  desk.session("chat", true);
  return { moved, changed, view: () => transfers.get(outgoingFileId("chat", "w1"))!, desk };
}

/**
 * A file's speed (and the time left read from it) is taken only when its bytes move. When they stop (the path went
 * quiet: a relay down, Wi-Fi gone, the contact's app frozen), nothing showed the file again until it read as stuck a
 * minute later: for that minute its bubble and `ghostly file list` kept "9.4 MB/s · 20 s left", frozen.
 */
it("a file whose bytes stop moving no longer shows the speed it had, well before it reads as stuck", async () => {
  vi.useFakeTimers();
  const t = desk();
  // 1 MB/s for a few seconds.
  for (let s = 0; s <= 4; s++) { t.moved(s * 1_000_000); await vi.advanceTimersByTimeAsync(1_000); }
  expect(t.view().rate).toBeGreaterThan(900_000);
  t.changed.mockClear();
  // Then nothing moves.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(t.view()).toMatchObject({ state: "transferring", transferred: 4_000_000 });
  expect(t.view().rate).toBeUndefined();
  expect(t.view().stalled).toBeUndefined();
  expect(t.changed).toHaveBeenCalled();
  // The session says where it stands: still no speed.
  t.moved(4_000_000, false);
  expect(t.view().rate).toBeUndefined();
  // Moving again, it shows a speed again: the new one, not the one from before the quiet spell.
  for (let s = 1; s <= 4; s++) { await vi.advanceTimersByTimeAsync(1_000); t.moved(4_000_000 + s * 200_000); }
  expect(t.view().rate).toBeGreaterThan(150_000);
  expect(t.view().rate).toBeLessThan(250_000);
  // A minute with nothing: stuck, as before.
  await vi.advanceTimersByTimeAsync(FILE_LIMITS.stallMs + 1_000);
  t.moved(4_800_000, false);
  expect(t.view()).toMatchObject({ stalled: true });
  expect(t.view().rate).toBeUndefined();
  t.desk.stop();
});

it("a slow file whose confirms come seconds apart keeps its speed between them", async () => {
  vi.useFakeTimers();
  const t = desk();
  // 20 kB/s: a confirm every 128 KiB is one every ~6.5 s.
  const gap = Math.round(FILE_LIMITS.ackEveryBytes / 20_000 * 1_000);
  for (let n = 0; n <= 4; n++) { t.moved(n * FILE_LIMITS.ackEveryBytes); await vi.advanceTimersByTimeAsync(gap); }
  // The fifth confirm is due now: no confirm missed yet, the speed stays.
  expect(t.view().rate).toBeGreaterThan(15_000);
  t.desk.stop();
});

it("a file whose chunks come in bursts seconds apart keeps its speed between the bursts", async () => {
  vi.useFakeTimers();
  const t = desk();
  // 20 kB/s in bursts: 8 chunks confirmed a few ms apart, every ~6.5 s.
  const gap = Math.round(FILE_LIMITS.ackEveryBytes / 20_000 * 1_000);
  let sent = 0;
  for (let n = 0; n <= 4; n++) {
    for (let c = 0; c < 8; c++) { t.moved(sent += FILE_LIMITS.chunkBytes); await vi.advanceTimersByTimeAsync(5); }
    await vi.advanceTimersByTimeAsync(gap - 40);
  }
  expect(t.view().rate).toBeGreaterThan(15_000);
  t.desk.stop();
});

/**
 * A slow path confirms every chunk 10 ms after it is stored (`FILE_LIMITS.ackWaitMs`), not every `ackEveryBytes`: a
 * window taken as four 128 KiB confirms at 5 kB/s was 105 s, so the bubble kept "5 kB/s · N min left" until the file
 * read as stuck.
 */
it("a slow file confirmed chunk by chunk loses its speed a few confirms after its bytes stop, well before it reads as stuck", async () => {
  vi.useFakeTimers();
  const t = desk();
  // 5 kB/s: a 16 KiB chunk confirmed every ~3.3 s.
  const gap = Math.round(FILE_LIMITS.chunkBytes / 5_000 * 1_000);
  for (let n = 0; n <= 6; n++) { t.moved(n * FILE_LIMITS.chunkBytes); if (n < 6) await vi.advanceTimersByTimeAsync(gap); }
  expect(t.view().rate).toBeGreaterThan(4_000);
  // Between two confirms the speed stays.
  await vi.advanceTimersByTimeAsync(gap);
  expect(t.view().rate).toBeGreaterThan(4_000);
  // Then nothing: gone within a few of its gaps.
  await vi.advanceTimersByTimeAsync(4 * gap);
  expect(t.view().rate).toBeUndefined();
  expect(t.view().stalled).toBeUndefined();
  t.desk.stop();
});

it("a file that was slow chunk by chunk, then sped up and stopped, loses its speed within the window of its new pace", async () => {
  vi.useFakeTimers();
  const t = desk();
  // 5 kB/s chunk by chunk: a window of ~13 s is learned.
  const gap = Math.round(FILE_LIMITS.chunkBytes / 5_000 * 1_000);
  let sent = 0;
  for (let n = 0; n <= 6; n++) { t.moved(sent += FILE_LIMITS.chunkBytes); await vi.advanceTimersByTimeAsync(gap); }
  // Then 1 MB/s for 20 s, a confirm every 100 ms, then nothing.
  for (let n = 0; n < 200; n++) { t.moved(sent += 100_000); await vi.advanceTimersByTimeAsync(100); }
  expect(t.view().rate).toBeGreaterThan(500_000);
  await vi.advanceTimersByTimeAsync(5_500);
  expect(t.view().rate).toBeUndefined();
  t.desk.stop();
});

it("a file with one confirm, then half a minute of nothing, then a short run at 1 MB/s, loses its speed within 5 s of its bytes stopping", async () => {
  vi.useFakeTimers();
  const t = desk();
  t.moved(FILE_LIMITS.chunkBytes);
  await vi.advanceTimersByTimeAsync(50_000);
  let sent = FILE_LIMITS.chunkBytes;
  for (let n = 0; n < 10; n++) { t.moved(sent += 100_000); await vi.advanceTimersByTimeAsync(100); }
  expect(t.view().rate).toBeGreaterThan(300_000);
  await vi.advanceTimersByTimeAsync(5_500);
  expect(t.view().rate).toBeUndefined();
  t.desk.stop();
});

it("a file confirmed a chunk every 16 s keeps its speed between confirms and loses it before the stall minute", async () => {
  vi.useFakeTimers();
  const t = desk();
  // 1 kB/s: a 16 KiB chunk confirmed every ~16 s.
  const gap = Math.round(FILE_LIMITS.chunkBytes / 1_000 * 1_000);
  for (let n = 0; n <= 4; n++) { t.moved(n * FILE_LIMITS.chunkBytes); if (n < 4) await vi.advanceTimersByTimeAsync(gap); }
  await vi.advanceTimersByTimeAsync(gap);
  expect(t.view().rate).toBeGreaterThan(800);
  // Nothing for half the stall minute: no speed, not stuck yet.
  await vi.advanceTimersByTimeAsync(FILE_LIMITS.stallMs / 2 - gap);
  expect(t.view().rate).toBeUndefined();
  expect(t.view().stalled).toBeUndefined();
  t.desk.stop();
});

it("after a quiet spell with a show in it, the speed is measured from the bytes that move again, and goes when they stop", async () => {
  vi.useFakeTimers();
  const t = desk();
  for (let s = 0; s <= 4; s++) { t.moved(s * 1_000_000); await vi.advanceTimersByTimeAsync(1_000); }
  await vi.advanceTimersByTimeAsync(10_000);
  // The session says where the file stands mid-spell, then 30 s more with nothing.
  t.moved(4_000_000, false);
  await vi.advanceTimersByTimeAsync(30_000);
  // 200 kB/s: the first speed shown is that, not the quiet 30 s averaged in ("6.7 kB/s · ~4 h left").
  const shown: number[] = [];
  for (let s = 1; s <= 5; s++) { t.moved(4_000_000 + s * 200_000); if (t.view().rate) shown.push(t.view().rate!); await vi.advanceTimersByTimeAsync(1_000); }
  expect(shown.length).toBeGreaterThan(0);
  for (const rate of shown) expect(rate).toBeGreaterThan(150_000);
  // It stops again: its speed goes within the quiet window, not a minute later.
  await vi.advanceTimersByTimeAsync(6_000);
  expect(t.view().rate).toBeUndefined();
  t.desk.stop();
});

it("a file that starts slow, speeds up and stops loses its speed within the window of its new speed", async () => {
  vi.useFakeTimers();
  const t = desk();
  // 2 kB/s for a few seconds: a quiet window of over 4 min is armed.
  for (let s = 0; s <= 3; s++) { t.moved(s * 2_000); await vi.advanceTimersByTimeAsync(1_000); }
  expect(t.view().rate).toBeLessThan(3_000);
  // Then 5 MB/s for a while, then nothing.
  for (let s = 1; s <= 10; s++) { t.moved(6_000 + s * 5_000_000); await vi.advanceTimersByTimeAsync(1_000); }
  expect(t.view().rate).toBeGreaterThan(1_000_000);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(t.view().rate).toBeUndefined();
  t.desk.stop();
});
