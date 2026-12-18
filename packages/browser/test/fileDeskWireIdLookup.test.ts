// covers: files.large.offer
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatFiles, FileTransferRecord, TransferState } from "@ghostly/core";
import { FileDesk, type FileDeskAction } from "../src/engine/fileDesk";
import { resetFileBytes } from "../src/shared/fileBytes";
import { fileStore, type StoredFile } from "../src/shared/idb";
import type { FileTransferView } from "../src/shared/types";

const LINK = "chat-a";
const MiB = 1024 * 1024;

/** The desk's own state of a chat: its received files by wire id, and the same read backwards. */
interface ChatInside { local: Map<string, string>; wireOf?: Map<string, string>; sharedLocal?: Map<string, number>; files: ChatFiles; saving: Promise<void> }
const inside = (desk: FileDesk) => (desk as unknown as { chats: Map<string, ChatInside> }).chats.get(LINK)!;

let desk: FileDesk | undefined;
afterEach(async () => {
  desk?.stop();
  desk = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await fileStore.deleteForLink(LINK);
  resetFileBytes();
});

function make(failing: ReadonlySet<string> = new Set()) {
  vi.stubGlobal("navigator", { storage: { estimate: async () => ({ quota: 1000 * MiB, usage: 100 * MiB }) } });
  resetFileBytes(["idb"]);
  const transfers = new Map<string, FileTransferView>();
  desk = new FileDesk({
    send: () => true,
    receivedBytes: () => 0,
    wireIds: () => new Set(),
    deleted: () => false,
    messageExists: async () => false,
    // A message the database refuses: the offer is not kept (`unkept`), and its wire id goes from the chat.
    storeMessage: async (message) => { if (failing.has(message.id.slice("peer_".length))) throw new Error("refused"); },
    transfers,
    changed: () => {},
  });
  desk.session(LINK, true);
  return desk;
}

const stored = (wireId: string, state: TransferState, id = `${LINK}-in-${wireId}`): StoredFile => {
  const size = 1000, confirmed = state === "active" ? 400 : state === "done" ? size : 0;
  const wire3 = { id: wireId, direction: "in", state, confirmed, since: 1, file: { id: wireId, name: "a.bin", mime: "application/octet-stream", size, timestamp: 1 } } as FileTransferRecord;
  return { id, linkId: LINK, direction: "in", createdAt: 1, wire3 } as StoredFile;
};

/** Counts every walk of a map (spread, `for…of`, `entries`, `keys`, `values`, `forEach`), on this map only. */
function walks(map: Map<string, string>): () => number {
  let count = 0;
  for (const name of [Symbol.iterator, "entries", "keys", "values", "forEach"] as const) {
    const original = map[name] as (...args: unknown[]) => unknown;
    Object.defineProperty(map, name, { configurable: true, value: (...args: unknown[]) => { count++; return original.apply(map, args); } });
  }
  return () => count;
}

/**
 * Every action on a received file (accept, decline, pause, resume, cancel, request; showing it again, whether it is
 * under way, its message deleted, a contact's delete for everyone) found its wire id by copying and walking every file
 * the chat ever received: ~9 ms each at 100,000 files, so a contact deleting 1,000 file messages for everyone cost ~9 s.
 * The wire id is read from the map kept backwards beside it: no walk at all.
 */
it("an action on a received file finds its wire id without walking every file the chat ever received", { timeout: 20_000 }, async () => {
  const d = make();
  const files: StoredFile[] = [];
  for (let i = 0; i < 2000; i++) files.push(stored(`d${i}`, "done"));
  files.push(stored("asking", "asking"), stored("moving", "active"), stored("other", "active"), stored("gone", "active"));
  d.restore(LINK, files);
  const chat = inside(d);
  const walked = walks(chat.local);

  expect(d.active(LINK, `${LINK}-in-moving`)).toBe(true);
  expect(d.active(LINK, `${LINK}-in-d7`)).toBe(false);
  expect(d.active(LINK, `${LINK}-in-nothing`)).toBe(false);
  expect(d.reshow(LINK, `${LINK}-in-moving`)).toBe(true);
  expect(d.reshow(LINK, `${LINK}-in-nothing`)).toBe(false);
  d.act(LINK, `${LINK}-in-moving`, "pause");
  d.act(LINK, `${LINK}-in-other`, "cancel");
  expect(() => d.act(LINK, `${LINK}-in-nothing`, "pause")).toThrow("No such file transfer");
  await d.accept(LINK, `${LINK}-in-asking`);
  d.forget(LINK, `${LINK}-in-gone`);
  d.forget(LINK, `${LINK}-in-d9`);
  d.forget(LINK, `${LINK}-in-nothing`);

  expect(walked()).toBe(0);
  // They acted on the right files.
  expect(chat.files.get("in", "moving")?.state).toBe("paused");
  expect(chat.files.get("in", "other")?.state).toBe("cancelled");
  expect(chat.files.get("in", "asking")?.state).not.toBe("asking");
  expect(chat.files.get("in", "gone")).toBeUndefined();
  expect(chat.local.has("gone")).toBe(false);
  expect(chat.local.has("d9")).toBe(false);
  expect(chat.local.size).toBe(2002);
});

/** A tiny seeded generator (mulberry32): the same run every time. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The wire id the old walk chose for a local id: the first wire id inserted that names it. */
const walkedWireId = (chat: ChatInside, local: string) => [...chat.local].find(([, value]) => value === local)?.[0];

/** The map backwards as it must be: each local id to the first wire id inserted that names it, and how many name it when several do. */
function backwards(chat: ChatInside) {
  const first = new Map<string, string>(), count = new Map<string, number>();
  for (const [wire, local] of chat.local) {
    if (!first.has(local)) first.set(local, wire);
    count.set(local, (count.get(local) ?? 0) + 1);
  }
  return { first, shared: new Map([...count].filter(([, n]) => n > 1)) };
}

/**
 * Offers, files said on the floor (some under a local id another wire id has), restores, accepts, actions, deletes and
 * offers whose message the database refuses, in a seeded order: after each step every local id resolves to the wire id
 * the old walk chose, and the map kept backwards holds exactly what `local` does, read backwards.
 */
it("a received file's wire id is the one the walk chose, through any mix of offers, restores, actions and deletes", { timeout: 20_000 }, async () => {
  const random = rng(11271);
  const pick = <T>(list: readonly T[]): T | undefined => list.length ? list[Math.floor(random() * list.length)] : undefined;
  const failing = new Set<string>();
  const d = make(failing);
  const chat = inside(d);
  const unkept = vi.spyOn(d as unknown as { unkept: (...args: unknown[]) => void }, "unkept");
  const locals = new Set<string>([`${LINK}-in-never`, `${LINK}-out-w0`]), wires: string[] = [];
  let n = 0, sharedSeen = 0;
  /** A new wire id (8 to 64 base64url characters, as files/3 takes them). */
  const wid = (kind: string) => `${kind}${String(n++).padStart(8, "0")}`;
  const actions: FileDeskAction[] = ["accept", "decline", "pause", "resume", "cancel", "request"];
  const settle = async () => { for (let i = 0; i < 8; i++) { await chat.saving; await new Promise((resolve) => setTimeout(resolve, 0)); } };
  const check = (step: number) => {
    for (const local of chat.local.values()) locals.add(local);
    const get = vi.spyOn(chat.files, "get");
    for (const local of locals) {
      get.mockClear();
      d.active(LINK, local);
      const resolved = local.startsWith(`${LINK}-out-`) ? undefined : get.mock.calls[0]?.[1];
      expect(resolved, `step ${step}: ${local}`).toBe(walkedWireId(chat, local));
    }
    get.mockRestore();
    const { first, shared } = backwards(chat);
    expect(chat.wireOf, `step ${step}`).toBeDefined();
    expect(chat.wireOf!.size, `step ${step}`).toBe(first.size);
    for (const [local, wire] of first) if (!shared.has(local)) expect(chat.wireOf!.get(local), `step ${step}: ${local}`).toBe(wire);
    expect(new Map(chat.sharedLocal), `step ${step}`).toEqual(shared);
    if (shared.size) sharedSeen++;
  };

  for (let step = 0; step < 400; step++) {
    const op = random();
    const local = pick([...locals]) ?? `${LINK}-in-never`;
    if (op < 0.2) {
      // An offer: a new file, or one this chat knows (said on the floor, or offered before).
      const wire = random() < 0.25 && wires.length ? pick(wires)! : wid("w");
      if (random() < 0.2) failing.add(wire);
      wires.push(wire);
      await d.handle(LINK, { t: "pf-offer", id: wire, name: `${wire}.bin`, mime: "application/octet-stream", size: 1000 + step, ts: 1_700_000_000_000 + step });
    } else if (op < 0.32) {
      // Said on the floor; now and then under a local id another wire id has.
      const wire = wid("f");
      wires.push(wire);
      d.announce(LINK, wire, random() < 0.3 && chat.local.size ? pick([...chat.local.values()])! : `${LINK}-in-a${n}`, 500);
    } else if (op < 0.37) {
      d.takeAnnounced(LINK, pick(wires) ?? "none");
    } else if (op < 0.42) {
      await d.handle(LINK, { t: "pf-abort", id: pick(wires) ?? "none" });
    } else if (op < 0.5) {
      // Restored: new stored files, some under a wire id the chat has already, one said on the floor and ended.
      const batch: StoredFile[] = [];
      for (let i = 0; i < 3; i++) {
        const wire = random() < 0.2 && wires.length ? pick(wires)! : wid("r");
        wires.push(wire);
        batch.push(stored(wire, pick(["asking", "active", "done", "cancelled"] as const)!, `${LINK}-in-r${n++}`));
      }
      const ended = wid("s");
      batch.push({ id: `${LINK}-in-${ended}`, linkId: LINK, direction: "in", createdAt: 1, announced: ended, transfer: { state: "failed", transferred: 0, size: 1 } } as StoredFile);
      wires.push(ended);
      d.restore(LINK, batch);
    } else if (op < 0.6) {
      await d.accept(LINK, local).catch(() => {});
    } else if (op < 0.75) {
      try { d.act(LINK, local, pick(actions)!); } catch { /* no such transfer, or not in a state for it */ }
    } else if (op < 0.85) {
      d.reshow(LINK, local);
    } else {
      d.forget(LINK, local);
    }
    await settle();
    check(step);
  }
  // The run went through every path that adds or takes a wire id: offers kept and refused, shared local ids.
  expect(n).toBeGreaterThan(150);
  expect(chat.local.size).toBeGreaterThan(20);
  expect(failing.size).toBeGreaterThan(0);
  expect(sharedSeen).toBeGreaterThan(0);
  expect(unkept).toHaveBeenCalled();
});
