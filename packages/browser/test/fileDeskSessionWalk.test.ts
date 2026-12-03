import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import type { FileTransferRecord, TransferState } from "@ghostly/core";
import { FileDesk } from "../src/engine/fileDesk";
import type { StoredFile } from "../src/shared/types";
// covers: files.large.resume

const LINK = "chat-a";

const stored = (wireId: string, direction: "in" | "out", state: TransferState): StoredFile => {
  const size = 1000, confirmed = state === "active" ? 400 : state === "done" ? size : 0;
  const wire3 = { id: wireId, direction, state, confirmed, since: 1, file: { id: wireId, name: "a.jpg", mime: "image/jpeg", size, timestamp: 1 } } as FileTransferRecord;
  return { id: `${LINK}-${direction}-${wireId}`, linkId: LINK, direction, createdAt: 1, wire3 } as StoredFile;
};

let desk: FileDesk | undefined;
afterEach(() => desk?.stop());

/**
 * A session that opens or closes (each switch of path, each reconnect) changes only the files not ended. It walked every
 * file the chat ever had, built a view for each and threw it away: ~120 ms per switch at 100,000 files, under way.
 */
it("a session opening or closing walks the files not ended, not every file the chat ever had", () => {
  const transfers = new Map();
  const settled = vi.fn();
  desk = new FileDesk({ send: () => true, receivedBytes: () => 0, wireIds: () => new Set(), deleted: () => false, storeMessage: async () => {}, transfers, changed: () => {}, settled });
  const files: StoredFile[] = [];
  for (let i = 0; i < 2000; i++) files.push(stored(`d${i}`, i % 2 ? "in" : "out", "done"));
  files.push(stored("failed", "out", "failed"), stored("moving", "in", "active"), stored("receipt", "out", "done"));
  desk.restore(LINK, files, new Set([`${LINK}-out-receipt`]));
  const failedView = transfers.get(`${LINK}-out-failed`);
  const views = vi.spyOn(desk as unknown as { view: (...args: unknown[]) => unknown }, "view");

  desk.session(LINK, true);
  // The one moving, and the sent one whose end was not reported (its receipt).
  expect(views).toHaveBeenCalledTimes(2);
  expect(settled).toHaveBeenCalledTimes(1);
  expect(settled.mock.calls[0]![1]).toBe(`${LINK}-out-receipt`);
  expect(transfers.get(`${LINK}-in-moving`)).toMatchObject({ state: "transferring" });

  views.mockClear();
  desk.session(LINK, false);
  desk.session(LINK, true);
  // Only the one moving, each time; the end of the other is reported once.
  expect(views).toHaveBeenCalledTimes(2);
  expect(settled).toHaveBeenCalledTimes(1);
  // An ended file's view stays as it was: the failed one keeps its Retry, the finished ones get none.
  expect(transfers.get(`${LINK}-out-failed`)).toEqual(failedView);
  expect(transfers.has(`${LINK}-out-d0`)).toBe(false);
});
