import { describe, expect, it, vi } from "vitest";
import { linkedFilesTabs, webLinkedFiles, type LinkedFilesTabs, type PickSheetText, type PickStore, type StoredPick } from "../../lib/apps/webFiles";

// covers: apps.linked-files

/**
 * Linked files on the web across tabs of one profile (WISP 1200 · Linked files): each tab holds the links it loaded or
 * was given in its own memory. An app uninstalled, or granted `files` anew, in one tab starts with no links in the
 * others too.
 */
const text: PickSheetText = {
  ask: (app) => `${app} asks`, choose: () => "Choose", note: () => "", cancel: "Cancel",
  askAgain: (app) => `${app} again`, allow: "Allow", notNow: "Not now",
};
const REF = "pubkeyalpha/cinema";
const file = (body: string, lastModified = 1) => new File([body], "x", { lastModified });

/** One profile's store, as its tabs share it (IndexedDB). */
function sharedStore(): PickStore {
  const picks = new Map<string, StoredPick>();
  return {
    all: async (ref) => [...picks.values()].filter((p) => p.ref === ref),
    put: async (pick) => { picks.set(`${pick.ref} ${pick.id}`, pick); },
    forget: async () => {},
    remove: async (ref, id) => { picks.delete(`${ref} ${id}`); },
    clear: async (ref) => { for (const [k, p] of picks) if (p.ref === ref) picks.delete(k); },
  };
}

/** A tab's channel, for a profile's database. */
const tabsOf = (db: string): LinkedFilesTabs => linkedFilesTabs(() => db)!;

const readOf = (bytes: Promise<Uint8Array>) => bytes.then((b) => new TextDecoder().decode(b), (e: Error) => `refused ${e.message}`);

describe("linked files across a profile's tabs", () => {
  it("a file picked for the page in another tab is gone there once this tab drops the app's links", async () => {
    const store = sharedStore();
    const here = webLinkedFiles({ text: () => text, store, ask: async () => null, tabs: tabsOf("p1-files") });
    const there = webLinkedFiles({ text: () => text, store, ask: async () => ({ files: [{ path: "Docs/notes.txt", file: file("NOTES") }] }), tabs: tabsOf("p1-files") });
    const [picked] = await there.pick(REF, "Cinema", { folder: false, accept: [] });
    expect(await readOf(there.read(REF, picked!.id, 0, 100))).toBe("NOTES");
    await here.forget(REF, "all");
    await vi.waitFor(async () => expect(await there.list(REF, "Cinema", undefined, false)).toEqual([]));
    expect(await readOf(there.read(REF, picked!.id, 0, 100))).toMatch(/^refused gone/);
  });

  it("a kept pick another tab loaded is gone there once this tab drops the app's links", async () => {
    const store = sharedStore();
    const handle = { kind: "file", name: "notes.txt", queryPermission: async () => "granted", getFile: async () => file("NOTES", 5) } as unknown as FileSystemFileHandle;
    const id = "A".repeat(22);
    await store.put({ ref: REF, id: "pick1", keep: { files: [handle] }, entries: [{ id, path: "notes.txt", size: 5, modified: 5, at: 0 }] });
    const here = webLinkedFiles({ text: () => text, store, ask: async () => null, tabs: tabsOf("p1-files") });
    const there = webLinkedFiles({ text: () => text, store, ask: async () => null, tabs: tabsOf("p1-files") });
    expect(await readOf(there.read(REF, id, 0, 100))).toBe("NOTES");
    await here.forget(REF, "all");
    await vi.waitFor(async () => expect(await there.list(REF, "Cinema", undefined, false)).toEqual([]));
    expect(await readOf(there.read(REF, id, 0, 100))).toMatch(/^refused gone/);
  });

  it("another profile's tab keeps its links, and so does another app's", async () => {
    const store = sharedStore();
    const here = webLinkedFiles({ text: () => text, store, ask: async () => null, tabs: tabsOf("p1-files") });
    const otherProfile = webLinkedFiles({ text: () => text, store: sharedStore(), ask: async () => ({ files: [{ path: "a.txt", file: file("A") }] }), tabs: tabsOf("p2-files") });
    const sameProfile = webLinkedFiles({ text: () => text, store, ask: async () => ({ files: [{ path: "b.txt", file: file("B") }] }), tabs: tabsOf("p1-files") });
    await otherProfile.pick(REF, "Cinema", { folder: false, accept: [] });
    await sameProfile.pick("pubkeyalpha/notes", "Notes", { folder: false, accept: [] });
    const watcher = webLinkedFiles({ text: () => text, store, ask: async () => ({ files: [{ path: "c.txt", file: file("C") }] }), tabs: tabsOf("p1-files") });
    await watcher.pick(REF, "Cinema", { folder: false, accept: [] });
    await here.forget(REF, "all");
    // The tell has reached this profile's tabs once the watcher's link is gone.
    await vi.waitFor(async () => expect(await watcher.list(REF, "Cinema", undefined, false)).toEqual([]));
    expect((await otherProfile.list(REF, "Cinema", undefined, false)).map((l) => l.path)).toEqual(["a.txt"]);
    expect((await sameProfile.list("pubkeyalpha/notes", "Notes", undefined, false)).map((l) => l.path)).toEqual(["b.txt"]);
  });
});
