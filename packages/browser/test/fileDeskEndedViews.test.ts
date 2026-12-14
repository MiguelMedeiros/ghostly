import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import type { FileTransferRecord } from "@ghostly/core";
import { FileDesk } from "../src/engine/fileDesk";
import { setDatabaseName, type StoredFile } from "../src/shared/idb";
import { resetFileBytes } from "../src/shared/fileBytes";
import { endedFileTransfer, endedTransfer } from "../src/shared/storedFiles";
import type { FileTransferView } from "../src/shared/types";
// covers: files.large.resume

beforeEach(async () => {
  for (const { name } of await indexedDB.databases()) await new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name!); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
  setDatabaseName("ghostly");
  resetFileBytes();
});

const SIZE = 64 * 1024;
const record = (direction: "in" | "out", wireId: string, state: FileTransferRecord["state"], error?: string): FileTransferRecord => ({
  id: wireId, direction, state, confirmed: state === "queued" ? 0 : 16_384, since: 1, ...(error && { error }),
  file: { id: wireId, name: `${wireId}.bin`, size: SIZE, mime: "application/octet-stream", timestamp: 1 },
} as FileTransferRecord);

const ENDS = [["failed", "The connection dropped"], ["declined", "Declined by your contact"], ["cancelled", "Cancelled by the sender"]] as const;

function desk() {
  const transfers = new Map<string, FileTransferView>();
  const made = new FileDesk({ send: () => false, receivedBytes: () => 0, wireIds: () => new Set(), deleted: () => false, storeMessage: async () => {}, transfers, changed: () => {} });
  const inner = made as unknown as { changed(linkId: string, record: FileTransferRecord, transferred: number, progress: boolean): void };
  return { desk: made, transfers, changed: (linkId: string, r: FileTransferRecord) => inner.changed(linkId, r, r.confirmed, false) };
}

/**
 * A 1:1 file that ended failed, declined or cancelled kept a view in the engine's `transfers` for good, and every
 * state the engine built carried all of them: 5,000 such files made each state 641 KB, 13.6 ms to copy to a tab. As
 * for finished files, the engine now keeps none of one that ended before this run, and the newest 16 of a run; the rest
 * read from their records (`endedFileTransfer`), which answer what the view said, field for field.
 */
describe("views of 1:1 files that ended", () => {
  it("none at start for a file that ended before this run, in any chat; one still going keeps its view", () => {
    const { desk: d, transfers } = desk();
    for (const link of ["link1", "link2", "link3"]) {
      const files: StoredFile[] = [];
      for (let i = 0; i < 10; i++) {
        const [state, error] = ENDS[i % ENDS.length];
        const direction = i % 2 ? "in" : "out";
        const wire = `${state}${i}`;
        files.push({ id: `${link}-${direction}-${wire}`, linkId: link, direction, createdAt: 1, wire3: record(direction, wire, state, error) } as StoredFile);
      }
      files.push({ id: `${link}-out-going`, linkId: link, direction: "out", createdAt: 1, wire3: record("out", "going", "queued") } as StoredFile);
      d.restore(link, files);
    }
    expect([...transfers.keys()].sort()).toEqual(["link1-out-going", "link2-out-going", "link3-out-going"]);
  });

  it("in a run the newest 16 that ended keep their views, an older one goes, and a session opening brings none back", () => {
    const { desk: d, transfers, changed } = desk();
    const ended: [string, FileTransferRecord][] = [];
    for (let i = 0; i < 17; i++) {
      const [state, error] = ENDS[i % ENDS.length];
      const wire = `w${i}`;
      changed("link1", record("out", wire, "queued"));
      const end = record("out", wire, state, error);
      changed("link1", end);
      ended.push([`link1-out-${wire}`, end]);
    }
    const kept = [...transfers.keys()].filter((id) => transfers.get(id)!.state === "failed");
    expect(kept).toHaveLength(16);
    expect(transfers.has("link1-out-w0"), "the oldest one to end: its record answers for it").toBe(false);
    // What each view says, the record says: the same fields in the same order (the CLI's JSON reads either).
    for (const [id, end] of ended.slice(1)) expect(JSON.stringify(transfers.get(id))).toBe(JSON.stringify(endedTransfer(end)));
    expect(endedFileTransfer({ wire3: ended[0][1] })).toEqual({ transferred: 16_384, size: SIZE, direction: "out", state: "failed", error: "The connection dropped", retry: true });
    d.session("link1", true);
    expect(transfers.has("link1-out-w0")).toBe(false);
    expect([...transfers.keys()].filter((id) => transfers.get(id)!.state === "failed")).toHaveLength(16);
  });

  it("finished ones and the others are kept apart: a burst of finished files leaves the failed views", () => {
    const { transfers, changed } = desk();
    changed("link1", record("out", "f", "queued"));
    changed("link1", record("out", "f", "failed", "The connection dropped"));
    for (let i = 0; i < 20; i++) {
      changed("link1", record("out", `d${i}`, "queued"));
      changed("link1", { ...record("out", `d${i}`, "done"), confirmed: SIZE });
    }
    expect(transfers.get("link1-out-f")).toMatchObject({ state: "failed", retry: true });
    expect([...transfers.values()].filter((v) => v.state === "done")).toHaveLength(16);
  });

  it("one whose view went and is sent again shows again, and its next end too", () => {
    const { transfers, changed } = desk();
    for (let i = 0; i < 17; i++) {
      changed("link1", record("out", `w${i}`, "queued"));
      changed("link1", record("out", `w${i}`, "failed", "The connection dropped"));
    }
    expect(transfers.has("link1-out-w0")).toBe(false);
    changed("link1", record("out", "w0", "queued"));
    expect(transfers.get("link1-out-w0")).toMatchObject({ state: "transferring" });
    changed("link1", record("out", "w0", "cancelled", "You cancelled it"));
    expect(transfers.get("link1-out-w0")).toMatchObject({ state: "failed", error: "You cancelled it" });
    expect(transfers.has("link1-out-w1"), "the oldest one now").toBe(false);
  });

  it("the record of a group's file, or one that finished or is still going, says no end", () => {
    expect(endedFileTransfer({ wire3: { ...record("in", "g", "failed", "x") }, group: { message: "m", author: "a" } })).toBeNull();
    expect(endedFileTransfer({ wire3: { ...record("out", "d", "done"), confirmed: SIZE } })).toBeNull();
    expect(endedFileTransfer({ wire3: record("out", "q", "queued") })).toBeNull();
    expect(endedFileTransfer(undefined)).toBeNull();
    expect(endedFileTransfer({ wire3: record("in", "c", "declined", "You declined it") })).toEqual({ transferred: 16_384, size: SIZE, direction: "in", state: "failed", error: "You declined it" });
    expect(endedFileTransfer({ wire3: record("in", "f", "failed", "The file arrived damaged") })).toMatchObject({ retry: false });
  });
});
