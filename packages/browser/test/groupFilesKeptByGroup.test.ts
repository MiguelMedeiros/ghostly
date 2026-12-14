import { expect, it } from "vitest";
import { GROUP_FILE_LIMITS } from "@ghostly/core";
import { GroupFileDesk, type GroupFileStore, type GroupFileWriter } from "../src/engine/groupFiles";
import type { StoredFile } from "../src/shared/idb";
import type { FileTransferView } from "../src/shared/types";
// covers: groups.files

/**
 * A device keeps every group's files it was ever told of (WISP 503 · Group Files). An edge coming up names the files
 * this device holds of its group, and a file announced counts what the group fetched by itself: both walked every
 * group's files for their one group, 4.4 ms an edge at 100,000 files and 3.3 s for the 750 edges of 50 groups at start.
 */

/** A device's file records, in memory; no bytes are read or written here. */
class MemoryFiles implements GroupFileStore {
  readonly records = new Map<string, StoredFile>();
  async list(groupId: string) { return [...this.records.values()].filter(r => r.linkId === `group:${groupId}`); }
  async groups() { return [...new Set([...this.records.values()].map(r => r.linkId.slice("group:".length)))]; }
  async get(id: string) { return this.records.get(id); }
  async put(file: StoredFile) { this.records.set(file.id, { ...file }); }
  async patch(id: string, fields: Pick<StoredFile, "transfer" | "group">) { const record = this.records.get(id); if (record) this.records.set(id, { ...record, ...fields }); }
  async remove(id: string) { this.records.delete(id); }
  async write(): Promise<GroupFileWriter> { throw new Error("no bytes in this test"); }
  async read() { return new Uint8Array(); }
  async room() { return null; }
}

/** A file this device holds, fetched by itself. */
const held = (groupId: string, i: number, size: number): StoredFile => ({
  id: `group-${groupId}-in-${i}`, linkId: `group:${groupId}`, direction: "in", digest: "d", createdAt: 1,
  metadata: { name: "a.jpg", size, mime: "image/jpeg", timestamp: 1 }, transfer: { state: "done", transferred: size, size },
  group: { message: `m-${groupId}-${i}`, author: "someone", auto: true },
});

/** Values that loops over any Map hand out while `run` runs, by the group of the file they are. */
function filesWalked(run: () => unknown): Promise<Map<string, number>> {
  const proto = Map.prototype as unknown as Record<string | symbol, (this: Map<unknown, unknown>) => Iterator<unknown>>;
  const originals = { values: proto.values, entries: proto.entries, [Symbol.iterator]: proto[Symbol.iterator] };
  const seen = new Map<string, number>();
  const count = (value: unknown) => {
    const groupId = (value as { groupId?: unknown; meta?: unknown } | undefined)?.meta && (value as { groupId?: unknown }).groupId;
    if (typeof groupId === "string") seen.set(groupId, (seen.get(groupId) ?? 0) + 1);
  };
  proto.values = function* (this: Map<unknown, unknown>) { for (const value of originals.values.call(this) as IterableIterator<unknown>) { count(value); yield value; } } as never;
  const pairs = function* (this: Map<unknown, unknown>) { for (const pair of originals.entries.call(this) as IterableIterator<[unknown, unknown]>) { count(pair[1]); yield pair; } };
  proto.entries = pairs as never;
  proto[Symbol.iterator] = pairs as never;
  const restore = () => Object.assign(proto, originals);
  return Promise.resolve().then(run).then(() => seen).finally(restore);
}

async function setUp() {
  const store = new MemoryFiles();
  // Here, 40 held files fetched by themselves that fill what the group fetches that way; elsewhere, 2,000.
  for (let i = 0; i < 40; i++) await store.put(held("here", i, GROUP_FILE_LIMITS.autoBytesPerGroup / 40));
  for (let i = 0; i < 2_000; i++) await store.put(held("elsewhere", i, 1_000));
  // The newest file here waits for a Download: it is not held, so not named.
  await store.put({ ...held("here", 40, 1_000), transfer: { state: "transferring", transferred: 0, size: 1_000 }, group: { message: "m-here-40", author: "someone" } });
  // A file of mine never counts toward what a group fetched by itself, whatever its record says.
  await store.put({ ...held("fresh", 0, GROUP_FILE_LIMITS.autoBytesPerGroup), direction: "out" });
  const sent: { linkId: string; frame: Record<string, unknown> }[] = [];
  const desk = new GroupFileDesk({
    store, transfers: new Map<string, FileTransferView>(), brief() {}, settings: () => ({ autoDownloads: true, serveFiles: true }),
    sendFiles: () => true, send: (linkId, frame) => { sent.push({ linkId, frame }); return true; }, edges: () => new Map(), ready: () => true,
    membership: () => ({ me: "me", community: false, inRoster: () => true, couldRead: () => true }) as never,
    sendApp: async () => {}, changed() {}, now: () => 1,
  });
  await desk.load(["elsewhere", "here", "fresh"]);
  const haves = (linkId: string) => sent.filter(s => s.linkId === linkId && s.frame.t === "group-have").flatMap(s => s.frame.ids as string[]);
  return { store, desk, haves };
}

const range = (groupId: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `m-${groupId}-${from + i}`);
const announce = (desk: GroupFileDesk, groupId: string, id: string) =>
  desk.announced(groupId, { id, sender: "someone", file: { name: "b.jpg", size: 1_000, mime: "image/jpeg", d: "x".repeat(43) } }, "me");

it("an edge coming up and a file announced read their own group's files, not every group's", async () => {
  const { desk, haves } = await setUp();
  const walked = await filesWalked(async () => {
    desk.edgeReady("here", "peer-a", "edge-a");
    await announce(desk, "here", "new-here");
  });
  expect(walked.get("elsewhere") ?? 0).toBe(0);
  // The edge hears the newest 32 this device holds of its group, as before.
  expect(haves("edge-a")).toEqual(range("here", 8, 40));
});

it("what a group fetched by itself is counted in that group alone", async () => {
  const { store, desk } = await setUp();
  // Here is full: a file announced there waits for a Download. A group with nothing kept fetches it.
  await announce(desk, "here", "new-here");
  await announce(desk, "fresh", "new-fresh");
  const auto = (message: string) => [...store.records.values()].find(r => r.group?.message === message)?.group?.auto ?? false;
  expect(auto("new-here")).toBe(false);
  expect(auto("new-fresh")).toBe(true);
});

it("a file deleted for everyone, or a group gone, is no longer named when an edge comes up", async () => {
  const { desk, haves } = await setUp();
  await desk.forget("here", "m-here-39");
  desk.edgeReady("here", "peer-b", "edge-b");
  expect(haves("edge-b")).toEqual(range("here", 7, 39));
  await desk.drop("elsewhere");
  desk.edgeReady("elsewhere", "peer-c", "edge-c");
  expect(haves("edge-c")).toEqual([]);
  // Nothing is left of the group gone, not even its empty place.
  expect((desk as unknown as { keptIn: Map<string, unknown> }).keptIn.has("elsewhere")).toBe(false);
});
