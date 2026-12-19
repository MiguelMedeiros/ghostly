import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MINI_APP_LIMITS } from "@ghostly/core/miniApp";
import { PICK_AFTER_CANCEL_MS } from "../../lib/apps/broker";
import { handlePicker, idbPickStore, pickSheetText, webLinkedFiles, type PickSheetText, type PickStore, type PickedFile, type StoredPick } from "../../lib/apps/webFiles";
import { translatorFor } from "../../locales";

// covers: apps.linked-files

/**
 * Linked files on the web (WISP 1200 · Linked files): the client asks with its own sheet, keeps links to what the person
 * picked (never copies, per app), and reads them in ranges by the ids it chose.
 */
const text: PickSheetText = {
  ask: (app, folder) => `${app} asks to read ${folder ? "a folder" : "files"}`,
  choose: (folder) => (folder ? "Choose a folder" : "Choose files"),
  note: (app) => `Nothing is copied: ${app} reads what you pick.`,
  cancel: "Cancel",
  askAgain: (app, name, more) => `${app} asks to read “${name}”${more ? ` and ${more} more` : ""} again`,
  allow: "Allow",
  notNow: "Not now",
};
const file = (body: string | Uint8Array, lastModified = 1) => new File([body as BlobPart], "x", { lastModified });
const REF = "pubkeyalpha/cinema";
/** An element of the client's sheet, once it shows (a pick reads the kept ones first). */
const shown = (selector: string) => vi.waitFor(() => {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`no ${selector}`);
  return element;
});

/** The sheet's first button, once it works (a moment after the sheet shows). */
const armed = (selector = "[data-testid=app-files-choose]") => vi.waitFor(() => {
  const button = document.querySelector<HTMLButtonElement>(selector);
  if (!button || button.disabled) throw new Error(`${selector} not working yet`);
  return button;
});

afterEach(() => { document.body.replaceChildren(); });

describe("picking", () => {
  it("asks with the client's sheet, whose button opens the browser's picker; Cancel picks nothing", async () => {
    const asked: [boolean, string[]][] = [];
    const host = webLinkedFiles({ text: () => text, picker: async (folder, accept) => { asked.push([folder, accept]); return { files: [{ path: "Films/Up.mp4", file: file("abc", 7) }] }; } });
    const pick = host.pick(REF, "Cinema", { folder: true, accept: ["mp4"] });
    const sheet = await shown("[data-testid=app-files-sheet]");
    expect(sheet.textContent).toContain("Cinema asks to read a folder");
    expect(sheet.textContent).toContain("Nothing is copied: Cinema reads what you pick.");
    expect(asked).toEqual([]);
    (await armed()).click();
    const [entry] = await pick;
    expect(asked).toEqual([[true, ["mp4"]]]);
    expect(entry).toMatchObject({ path: "Films/Up.mp4", size: 3, modified: 7, available: true });
    expect(entry!.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(document.querySelector("[data-testid=app-files-sheet]")).toBeNull();

    const cancelled = host.pick(REF, "Cinema", { folder: false, accept: [] });
    expect((await shown("[data-testid=app-files-sheet]")).textContent).toContain("Cinema asks to read files");
    (document.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
    await expect(cancelled).rejects.toThrow(/^cancelled: /);
  });

  it("entry gives one link as the list does, null for an id the app does not keep", async () => {
    const host = webLinkedFiles({ text: () => text, picker: async () => ({ files: [{ path: "Films/Up.mp4", file: file("abc", 7) }] }) });
    const pick = host.pick(REF, "Cinema", { folder: true, accept: [] });
    (await armed()).click();
    const [picked] = await pick;
    expect(await host.entry!(REF, picked!.id)).toEqual(picked);
    expect(await host.entry!(REF, "b".repeat(22))).toBeNull();
    expect(await host.entry!("pubkeyalpha/other", picked!.id)).toBeNull();
  });

  it("a long app title with no space breaks inside the sheet, in its title and its note", async () => {
    const pick = webLinkedFiles({ text: () => text, picker: async () => null }).pick(REF, "ReaderForVeryLongFolderNamesAndFilesXYZ", { folder: true, accept: [] });
    const sheet = await shown("[data-testid=app-files-sheet]");
    expect(sheet.querySelector("h2")!.className).toContain("[overflow-wrap:anywhere]");
    expect(sheet.querySelector("p")!.className).toContain("[overflow-wrap:anywhere]");
    (sheet.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
    await expect(pick).rejects.toThrow(/^cancelled: /);
  });

  it("keeps Tab and Shift+Tab in the sheet, never on the app behind it", async () => {
    const behind = document.body.appendChild(Object.assign(document.createElement("button"), { textContent: "Close" }));
    const host = webLinkedFiles({ text: () => text, picker: async () => null });
    void host.pick(REF, "Cinema", { folder: true, accept: [] }).catch(() => {});
    const choose = await armed();
    const cancel = document.querySelector<HTMLElement>("[data-testid=app-files-cancel]")!;
    expect(document.activeElement).toBe(document.querySelector("[role=dialog]"));
    const tab = (shiftKey = false) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
    // From the box, Tab goes to its first button.
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(cancel);
    choose.focus();
    // The browser's own Tab from the last button went to the app's Close and its frame, under the backdrop.
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(cancel);
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(choose);
    expect(document.activeElement).not.toBe(behind);
  });

  it("goes with its app: a sheet whose app stops is taken down and answers cancelled, its button never opening the picker", async () => {
    let opened = 0;
    const host = webLinkedFiles({ text: () => text, picker: async () => { opened++; return null; } });
    const app = new AbortController();
    const pick = host.pick(REF, "Cinema", { folder: true, accept: [] }, app.signal);
    const choose = await shown("[data-testid=app-files-choose]");
    app.abort();
    await expect(pick).rejects.toThrow(/^cancelled: /);
    expect(document.querySelector("[data-testid=app-files-sheet]")).toBeNull();
    choose.click();
    expect(opened).toBe(0);
    // Stopped before it asked: no sheet at all.
    await expect(host.pick(REF, "Cinema", { folder: true, accept: [] }, app.signal)).rejects.toThrow(/^cancelled: /);
    expect(document.querySelector("[data-testid=app-files-sheet]")).toBeNull();
  });

  it("one sheet at a time per app, whichever chat asks: the others are too-fast, and so is every pick PICK_AFTER_CANCEL_MS after a Cancel", async () => {
    let clock = 1_000;
    const host = webLinkedFiles({ text: () => text, picker: async () => null, now: () => clock });
    const sheets = () => document.querySelectorAll("[data-testid=app-files-sheet]").length;
    // The app open in two chats has a broker in each: both ask at once.
    const first = host.pick(REF, "Cinema", { folder: true, accept: [] });
    const second = host.pick(REF, "Cinema", { folder: true, accept: [] });
    await expect(second).rejects.toThrow(/^too-fast: /);
    await shown("[data-testid=app-files-sheet]");
    expect(sheets()).toBe(1);
    // Another app is not held up by it.
    const other = host.pick("pubkeyalpha/reader", "Reader", { folder: false, accept: [] }).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(sheets()).toBe(2));
    for (const cancel of document.querySelectorAll<HTMLButtonElement>("[data-testid=app-files-cancel]")) cancel.click();
    await expect(first).rejects.toThrow(/^cancelled: /);
    expect(await other).toMatch(/^cancelled: /);
    await expect(host.pick(REF, "Cinema", { folder: true, accept: [] })).rejects.toThrow(/^too-fast: /);
    expect(sheets()).toBe(0);
    clock += PICK_AFTER_CANCEL_MS;
    void host.pick(REF, "Cinema", { folder: true, accept: [] }).catch(() => {});
    await shown("[data-testid=app-files-sheet]");
  });

  it("the picker closed without a pick is cancelled too", async () => {
    const host = webLinkedFiles({ text: () => text, picker: async () => null });
    const pick = host.pick(REF, "Cinema", { folder: true, accept: [] });
    (await armed()).click();
    await expect(pick).rejects.toThrow(/^cancelled: /);
  });

  it("opens with focus on its box, not its button, which answers no key or click of its first moment", async () => {
    // The person types in the message box (or presses Enter again, or double-clicks) as an app asks.
    const composer = document.body.appendChild(document.createElement("textarea"));
    composer.focus();
    let opened = 0;
    const host = webLinkedFiles({ text: () => text, picker: async () => { opened++; return null; } });
    const pick = host.pick(REF, "Cinema", { folder: true, accept: [] });
    const choose = await shown("[data-testid=app-files-choose]") as HTMLButtonElement;
    // A click that was meant for what was there before.
    choose.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(opened).toBe(0);
    expect(document.querySelector("[data-testid=app-files-sheet]")).not.toBeNull();
    // A Space or Enter the person goes on typing lands on the box, which does nothing with it.
    expect(document.activeElement).toBe(document.querySelector("[role=dialog]"));
    expect(document.activeElement).not.toBe(choose);
    // A moment later the button is the person's deliberate answer.
    (await armed()).click();
    await expect(pick).rejects.toThrow(/^cancelled: /);
    expect(opened).toBe(1);
    expect(document.activeElement).toBe(composer);
  });

  it("leaves out hidden files and folders, and what accept does not name", async () => {
    const picked: PickedFile[] = ["Films/Up.mp4", "Films/Up.SRT", "Films/.DS_Store", "Films/.trash/old.mp4", "Films/notes.txt"].map((path) => ({ path, file: file("x") }));
    const host = webLinkedFiles({ text: () => text, ask: async () => ({ files: picked }) });
    expect((await host.pick(REF, "Cinema", { folder: true, accept: ["mp4", "srt"] })).map((e) => e.path)).toEqual(["Films/Up.mp4", "Films/Up.SRT"]);
    expect((await host.pick("other/app", "Other", { folder: true, accept: [] })).map((e) => e.path)).toEqual(["Films/Up.mp4", "Films/Up.SRT", "Films/notes.txt"]);
  });

  it("a picked folder whose own name starts with a dot links its files, as the Desktop's walk: hidden is what is under it", async () => {
    const picked: PickedFile[] = [".Films/Up.mp4", ".Films/.DS_Store", ".Films/.trash/old.mp4", ".Films/S1/E01.mp4"].map((path) => ({ path, file: file("x") }));
    const host = webLinkedFiles({ text: () => text, ask: async () => ({ files: picked }) });
    expect((await host.pick(REF, "Cinema", { folder: true, accept: [] })).map((e) => e.path)).toEqual([".Films/Up.mp4", ".Films/S1/E01.mp4"]);
    // Through the handle picker's walk too.
    vi.stubGlobal("showDirectoryPicker", async () => fakeDir(".Films", { "Up.mp4": "a", ".hidden.mp4": "b", S1: { "E01.mp4": "c" } }, { permission: "granted", asked: 0 }));
    try {
      const walked = webLinkedFiles({ text: () => text, ask: (_app, folder, accept) => handlePicker(folder, accept) });
      expect((await walked.pick(REF, "Cinema", { folder: true, accept: [] })).map((e) => e.path)).toEqual([".Films/Up.mp4", ".Films/S1/E01.mp4"]);
    } finally {
      vi.unstubAllGlobals();
    }
    // A file picked on its own is still hidden by its own name, as the Desktop's `picked_files`.
    const files = webLinkedFiles({ text: () => text, ask: async () => ({ files: [".bashrc", "Up.mp4"].map((path) => ({ path, file: file("x") })) }) });
    expect((await files.pick(REF, "Cinema", { folder: false, accept: [] })).map((e) => e.path)).toEqual(["Up.mp4"]);
  });

  it("keeps links per app, and never more than the limit", async () => {
    const host = webLinkedFiles({ text: () => text, ask: async () => ({ files: [{ path: "a.mp4", file: file("a") }] }) });
    await host.pick(REF, "Cinema", { folder: false, accept: [] });
    expect(await host.list(REF, "Cinema")).toHaveLength(1);
    expect(await host.list("other/app", "Other")).toEqual([]);
    const many = webLinkedFiles({ text: () => text, ask: async () => ({ files: Array.from({ length: MINI_APP_LIMITS.filesEntries + 1 }, (_, i) => ({ path: `${i}.mp4`, file: file("") })) }) });
    await expect(many.pick(REF, "Cinema", { folder: true, accept: [] })).rejects.toThrow(/^too-large: /);
    expect(await many.list(REF, "Cinema")).toEqual([]);
  });

  it("a pick at the limit lets the page answer while its links are made, from a few draws of randomness", async () => {
    const n = MINI_APP_LIMITS.filesEntries;
    const files = Array.from({ length: n }, (_, i) => ({ path: `Music/Album ${i % 1000}/${i} - song.flac`, file: { size: 4096 + i, lastModified: 1 + i } }));
    const stored: StoredPick[] = [];
    const store: PickStore = { all: async () => [], put: async (pick) => { stored.push(pick); }, forget: async () => {}, remove: async () => {}, clear: async () => {} };
    // A timer set as the picker answers: it fires before the pick ends only if the pick lets the thread go.
    let answered = false;
    const host = webLinkedFiles({ text: () => text, store, ask: async () => { setTimeout(() => { answered = true; }, 0); return { files, keep: { files: [] } }; } });
    const draws = vi.spyOn(crypto, "getRandomValues");
    const added = await host.pick(REF, "Player", { folder: true, accept: [] });
    expect(answered).toBe(true);
    // One draw per entry held the page ~250 ms at 100,000 entries; 16 bytes × 4096 ids fit one draw.
    expect(draws.mock.calls.length).toBeLessThanOrEqual(Math.ceil(n / 4096) + 1);
    expect(added).toHaveLength(n);
    expect(added.every((e) => /^[A-Za-z0-9_-]{22}$/.test(e.id))).toBe(true);
    // Each id is its 16 random bytes as base64url, unpadded.
    const bytes = draws.mock.results[draws.mock.results.length - 1]!.value as Uint8Array;
    expect(added[n - 1]!.id).toBe(Buffer.from(bytes.subarray(bytes.length - 16)).toString("base64url"));
    expect(new Set(added.map((e) => e.id)).size).toBe(n);
    expect(added[n - 1]).toMatchObject({ path: `Music/Album 999/${n - 1} - song.flac`, size: 4096 + n - 1, modified: n, available: true });
    expect(stored[0]!.entries.map((e) => e.id)).toEqual(added.map((e) => e.id));
    expect(await host.list(REF, "Player")).toHaveLength(n);
  });
});

describe("reading and forgetting", () => {
  it("reads a range, fewer bytes at the end, none past it", async () => {
    const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);
    const host = webLinkedFiles({ text: () => text, ask: async () => ({ files: [{ path: "film.mp4", file: file(bytes) }] }) });
    const [entry] = await host.pick(REF, "Cinema", { folder: false, accept: [] });
    expect(await host.read(REF, entry!.id, 10, 3)).toEqual(Uint8Array.from([10, 11, 12]));
    expect((await host.read(REF, entry!.id, 98, 50)).length).toBe(2);
    expect((await host.read(REF, entry!.id, 100, 5)).length).toBe(0);
    // Another app cannot read it by its id.
    await expect(host.read("other/app", entry!.id, 0, 1)).rejects.toThrow(/^gone: /);
  });

  it("a file the browser can no longer read is changed, or gone", async () => {
    const broken = (name: string) => ({ size: 10, lastModified: 1, slice: () => ({ arrayBuffer: () => Promise.reject(Object.assign(new Error("x"), { name })) }) }) as unknown as Blob;
    const host = webLinkedFiles({ text: () => text, ask: async () => ({ files: [{ path: "a.mp4", file: broken("NotReadableError") }, { path: "b.mp4", file: broken("NotFoundError") }] }) });
    const [a, b] = await host.pick(REF, "Cinema", { folder: false, accept: [] });
    await expect(host.read(REF, a!.id, 0, 1)).rejects.toThrow(/^changed: /);
    await expect(host.read(REF, b!.id, 0, 1)).rejects.toThrow(/^gone: /);
  });

  it("forgets one link, or all of an app's", async () => {
    const host = webLinkedFiles({ text: () => text, ask: async () => ({ files: [{ path: "a.mp4", file: file("a") }, { path: "b.mp4", file: file("b") }] }) });
    const [a] = await host.pick(REF, "Cinema", { folder: false, accept: [] });
    await host.forget(REF, a!.id);
    expect((await host.list(REF, "Cinema")).map((e) => e.path)).toEqual(["b.mp4"]);
    await host.forget(REF, "all");
    expect(await host.list(REF, "Cinema")).toEqual([]);
  });
});

describe("the sheet's words", () => {
  /** The app's or the folder's own words, isolated in the sentence. */
  const own = (text: string) => `\u2068${text}\u2069`;
  it("are the person's language", () => {
    const pt = pickSheetText(translatorFor("pt"));
    expect(pt.ask("Cinema", true)).toBe(`${own("Cinema")} pede para ler uma pasta`);
    expect(pt.choose(false)).toBe("Escolher arquivos");
    expect(pt.cancel).toBe("Cancelar");
    expect(pickSheetText(translatorFor("en")).note("Cinema")).toBe(`Nothing is copied: ${own("Cinema")} reads what you pick, on this device.`);
    expect(pt.askAgain("Cinema", "Filmes", 0)).toBe(`${own("Cinema")} pede para ler “${own("Filmes")}” de novo`);
    expect(pt.askAgain("Cinema", "Filmes", 23)).toBe(`${own("Cinema")} pede para ler “${own("Filmes")}” e mais 23 de novo`);
    expect(pickSheetText(translatorFor("en")).askAgain("Cinema", "Films", 1)).toBe(`${own("Cinema")} asks to read “${own("Films")}” and 1 more again`);
  });

  it("keep the page's direction whatever the app is called: a Hebrew title starts an English sheet, an English one an Arabic sheet", async () => {
    for (const [language, app, folder] of [["en", "שחמט", "סרטים"], ["ar", "Cinema", "Films"]] as const) {
      document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
      const words = pickSheetText(translatorFor(language));
      const host = webLinkedFiles({ text: () => words, picker: async () => null });
      const pick = host.pick(REF, app, { folder: true, accept: [] });
      const sheet = await shown("[data-testid=app-files-sheet]");
      const [title, note] = [sheet.querySelector("h2")!, sheet.querySelector("p")!];
      // Laid out by the page (its `dir`), never by the first letters, the app's: `dir="auto"` drew "asks to read a
      // folder" right to left after a Hebrew title.
      for (const line of [title, note]) expect(line.closest("[dir]")).toBe(document.documentElement);
      expect(title.textContent).toBe(words.ask(app, true));
      expect(title.textContent).toContain(own(app));
      expect(note.textContent).toContain(own(app));
      expect(words.askAgain(app, folder, 0)).toContain(own(folder));
      (document.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
      await expect(pick).rejects.toThrow(/^cancelled: /);
    }
    document.documentElement.removeAttribute("dir");
  });

  it("describe the sheet with its note, read as it takes the focus: the pick's sheet and the read-again one, in each language", async () => {
    /** The text a screen reader reads as the sheet's description: the elements its aria-describedby names. */
    const description = (box: HTMLElement) => (box.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    for (const language of ["en", "pt"] as const) {
      const words = pickSheetText(translatorFor(language));
      const host = webLinkedFiles({ text: () => words, picker: async () => null });
      const pick = host.pick(REF, "Cinema", { folder: true, accept: [] });
      const box = (await shown("[data-testid=app-files-sheet] [role=dialog]"));
      expect(document.activeElement).toBe(box);
      expect(description(box)).toBe(words.note("Cinema"));
      (box.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
      await expect(pick).rejects.toThrow(/^cancelled: /);

      const state = { permission: "prompt" as PermissionState, asked: 0 };
      const store = memoryStore();
      await store.put({ ref: REF, id: "folder", keep: { dir: fakeDir("Films", {}, state) }, entries: [{ id: "e", path: "Films/a.mp4", size: 1, modified: 9 }] });
      const listed = webLinkedFiles({ text: () => words, store }).list(REF, "Cinema");
      const again = await shown("[data-testid=app-files-again] [role=dialog]");
      expect(description(again)).toBe(words.note("Cinema"));
      (again.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
      await listed;
    }
  });
});

/** A folder as the File System Access API hands it over: names, files, and what the browser lets the page do now. */
function fakeDir(name: string, tree: Record<string, string | Record<string, string>>, state: { permission: PermissionState; asked: number; gets?: string[] }): FileSystemDirectoryHandle {
  const node = (n: string, value: string | Record<string, string>): FileSystemHandle =>
    typeof value === "string" ? ({ kind: "file", name: n, getFile: async () => { state.gets?.push(n); return new File([value], n, { lastModified: 9 }); } } as unknown as FileSystemHandle) : fakeDir(n, value, state);
  const children = Object.entries(tree).map(([n, v]) => node(n, v));
  return {
    kind: "directory",
    name,
    async *values() { yield* children; },
    getDirectoryHandle: async (n: string) => { const c = children.find((x) => x.name === n && x.kind === "directory"); if (!c) throw Object.assign(new Error(n), { name: "NotFoundError" }); return c; },
    getFileHandle: async (n: string) => { const c = children.find((x) => x.name === n && x.kind === "file"); if (!c) throw Object.assign(new Error(n), { name: "NotFoundError" }); return c; },
    queryPermission: async () => state.permission,
    requestPermission: async () => { state.asked++; state.permission = "granted"; return "granted"; },
  } as unknown as FileSystemDirectoryHandle;
}

function memoryStore(): PickStore & { picks: Map<string, StoredPick> } {
  const picks = new Map<string, StoredPick>();
  const forgotten = new Set<string>();
  return {
    picks,
    all: async (ref) => [...picks.values()].filter((p) => p.ref === ref).map((p) => ({ ...p, entries: p.entries.filter((e) => !forgotten.has(e.id)) })),
    put: async (pick) => { picks.set(`${pick.ref} ${pick.id}`, pick); },
    forget: async (_ref, _id, entry) => { forgotten.add(entry); },
    remove: async (ref, id) => { picks.delete(`${ref} ${id}`); },
    clear: async (ref) => { for (const [k, p] of picks) if (p.ref === ref) picks.delete(k); },
  };
}

describe("a folder kept past the page (File System Access)", () => {
  const tree = { "Up.mp4": "0123456789", ".hidden.mp4": "x", Season: { "E01.mp4": "abc" } };

  async function pickedOnce() {
    const state = { permission: "granted" as PermissionState, asked: 0 };
    const dir = fakeDir("Films", tree, state);
    const store = memoryStore();
    const first = webLinkedFiles({ text: () => text, store, ask: async () => ({ files: [{ path: "Films/Up.mp4", file: await (await dir.getFileHandle("Up.mp4")).getFile() }, { path: "Films/Season/E01.mp4", file: new File(["abc"], "E01.mp4", { lastModified: 9 }) }], keep: { dir } }) });
    const entries = await first.pick(REF, "Cinema", { folder: true, accept: [] });
    return { state, store, entries };
  }

  it("is kept in the store, and read on the next page through the folder's handle, once the person allows it again", async () => {
    const { state, store, entries } = await pickedOnce();
    expect(store.picks.size).toBe(1);
    // The next page: the browser asks again.
    state.permission = "prompt";
    let askedWith: [string, string] | null = null;
    const next = webLinkedFiles({ text: () => text, store, askAgain: async (app, name, _more, grant) => { askedWith = [app, name]; return grant(); } });
    await expect(next.read(REF, entries[0]!.id, 0, 4)).rejects.toThrow(/^gone: /);
    const listed = await next.list(REF, "Cinema");
    expect(askedWith).toEqual(["Cinema", "Films"]);
    expect(state.asked).toBe(1);
    expect(listed.map((e) => [e.path, e.available])).toEqual([["Films/Up.mp4", true], ["Films/Season/E01.mp4", true]]);
    expect(await next.read(REF, entries[0]!.id, 2, 3)).toEqual(new TextEncoder().encode("234"));
    expect(await next.read(REF, entries[1]!.id, 0, 10)).toEqual(new TextEncoder().encode("abc"));
    // Asked once a page.
    await next.list(REF, "Cinema");
    expect(state.asked).toBe(1);
  });

  it("Not now leaves the links unavailable, and the person is not asked again on that page", async () => {
    const { state, store } = await pickedOnce();
    state.permission = "prompt";
    let asked = 0;
    const next = webLinkedFiles({ text: () => text, store, askAgain: async () => { asked++; return false; } });
    expect((await next.list(REF, "Cinema")).every((e) => !e.available)).toBe(true);
    await next.list(REF, "Cinema");
    expect(asked).toBe(1);
  });

  it("asking again names one kept item and how many more, never every name", async () => {
    const state = { permission: "prompt" as PermissionState, asked: 0 };
    const handle = (name: string) => ({ kind: "file", name, getFile: async () => new File(["x"], name, { lastModified: 9 }), queryPermission: async () => state.permission, requestPermission: async () => state.permission }) as unknown as FileSystemFileHandle;
    const names = Array.from({ length: 24 }, (_, i) => `holiday-video-2026-10-${String(i + 1).padStart(2, "0")}-camera-backup.mp4`);
    const store = memoryStore();
    const entry = (path: string, at?: number) => ({ id: path, path, size: 1, modified: 9, ...(at !== undefined && { at }) });
    await store.put({ ref: REF, id: "files", keep: { files: names.map(handle) }, entries: names.map((n, at) => entry(n, at)) });
    let askedWith: [string, string, number] | null = null;
    await webLinkedFiles({ text: () => text, store, askAgain: async (app, name, more) => { askedWith = [app, name, more]; return false; } }).list(REF, "Reader");
    expect(askedWith).toEqual(["Reader", names[0], 23]);
    // A folder is one item, whatever it holds.
    await store.put({ ref: REF, id: "folder", keep: { dir: fakeDir("Films", {}, state) }, entries: [entry("Films/a.mp4"), entry("Films/b.mp4")] });
    await webLinkedFiles({ text: () => text, store, askAgain: async (app, name, more) => { askedWith = [app, name, more]; return false; } }).list(REF, "Reader");
    expect(askedWith).toEqual(["Reader", names[0], 24]);
  });

  it("the sheet asking again keeps its buttons in the window: a box no taller than it, with its own scroll", async () => {
    const state = { permission: "prompt" as PermissionState, asked: 0 };
    const store = memoryStore();
    const long = `${"holiday-video-camera-backup-".repeat(12)}.mp4`;
    await store.put({ ref: REF, id: "folder", keep: { dir: fakeDir(long, {}, state) }, entries: [{ id: "e", path: `${long}/a.mp4`, size: 1, modified: 9 }] });
    const listed = webLinkedFiles({ text: () => text, store }).list(REF, "Reader");
    const sheet = await shown("[data-testid=app-files-again]");
    const box = sheet.querySelector<HTMLElement>("[role=dialog]")!;
    // No taller than the window, nor than its layer leaves past a phone's notch and home bar.
    expect(box.className).toMatch(/(^| )max-h-\[min\(\d+dvh,100%\)\]( |$)/);
    expect(box.className).toMatch(/(^| )overflow-y-auto( |$)/);
    // A name with no space breaks anywhere rather than running past the box.
    expect(box.querySelector("h2")!.className).toContain("[overflow-wrap:anywhere]");
    (sheet.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
    await listed;
  });

  it("the read-again sheet goes with its app, and the app opened again asks again", async () => {
    const { state, store } = await pickedOnce();
    state.permission = "prompt";
    let asked = 0;
    const next = webLinkedFiles({ text: () => text, store, askAgain: (_app, _name, _more, _grant, signal) => { asked++; return new Promise((resolve) => signal?.addEventListener("abort", () => resolve(false))); } });
    const app = new AbortController();
    const listed = next.list(REF, "Cinema", app.signal);
    await vi.waitFor(() => expect(asked).toBe(1));
    app.abort();
    expect((await listed).every((e) => !e.available)).toBe(true);
    void next.list(REF, "Cinema", new AbortController().signal);
    await vi.waitFor(() => expect(asked).toBe(2));
  });

  it("one sheet at a time per app with the read-again one too: a pick while it is up is too-fast, and a list while a pick's is up asks on a later list", async () => {
    const { state, store } = await pickedOnce();
    state.permission = "prompt";
    const dialogs = () => document.querySelectorAll("[role=dialog]").length;
    const next = webLinkedFiles({ text: () => text, store, picker: async () => null });
    const listed = next.list(REF, "Cinema");
    await shown("[data-testid=app-files-again]");
    // Its Allow under the pick's Cancel would take the second click of a double click.
    const second = next.pick(REF, "Cinema", { folder: true, accept: [] }).then(() => "picked", (error: Error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dialogs()).toBe(1);
    expect(await second).toMatch(/^too-fast: /);
    (document.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
    await listed;

    // The other order: a pick's sheet up, then the app's first list.
    const later = webLinkedFiles({ text: () => text, store, picker: async () => null });
    const pick = later.pick(REF, "Cinema", { folder: true, accept: [] });
    await shown("[data-testid=app-files-sheet]");
    expect((await later.list(REF, "Cinema")).every((e) => !e.available)).toBe(true);
    expect(dialogs()).toBe(1);
    (document.querySelector("[data-testid=app-files-cancel]") as HTMLButtonElement).click();
    await expect(pick).rejects.toThrow(/^cancelled: /);
    // Not asked yet on this page: the next list asks.
    void later.list(REF, "Cinema");
    await shown("[data-testid=app-files-again]");
    expect(dialogs()).toBe(1);
  });

  it("a file that changed since it was picked reads as changed, one that went as gone", async () => {
    const { store, entries } = await pickedOnce();
    const state = { permission: "granted" as PermissionState, asked: 0 };
    store.picks.forEach((p) => { p.keep = { dir: fakeDir("Films", { "Up.mp4": "01234567890" }, state) }; });
    const next = webLinkedFiles({ text: () => text, store });
    await expect(next.read(REF, entries[0]!.id, 0, 1)).rejects.toThrow(/^changed: /);
    await expect(next.read(REF, entries[1]!.id, 0, 1)).rejects.toThrow(/^gone: /);
  });

  it("forgetting the last link of a pick drops it from the store; all drops the app's", async () => {
    const { store, entries } = await pickedOnce();
    const next = webLinkedFiles({ text: () => text, store });
    await next.forget(REF, entries[0]!.id);
    expect((await store.all(REF))[0]!.entries.map((e) => e.path)).toEqual(["Films/Season/E01.mp4"]);
    await next.forget(REF, entries[1]!.id);
    expect(store.picks.size).toBe(0);
    const again = await pickedOnce();
    await webLinkedFiles({ text: () => text, store: again.store }).forget(REF, "all");
    expect(again.store.picks.size).toBe(0);
  });

  it("holds no file of a kept folder: the walk keeps each one's size and date, and a read gets it again by the handle", async () => {
    const state = { permission: "granted" as PermissionState, asked: 0, gets: [] as string[] };
    const names = Array.from({ length: 6 }, (_, i) => `${i}.mp4`);
    const dir = fakeDir("Films", Object.fromEntries(names.map((n) => [n, n])), state);
    vi.stubGlobal("showDirectoryPicker", async () => dir);
    try {
      const picked = (await handlePicker(true, []))!;
      // A browser File per picked file held ~6 KB each in the browser process for the page's life (620 MiB for 100,000).
      expect(picked.files.map(({ path, file }) => [path, file instanceof Blob, file.size, file.lastModified])).toEqual(names.map((n) => [`Films/${n}`, false, 5, 9]));
      const host = webLinkedFiles({ text: () => text, store: memoryStore(), ask: async () => picked });
      const entries = await host.pick(REF, "Cinema", { folder: true, accept: [] });
      state.gets.length = 0;
      expect(await host.read(REF, entries[0]!.id, 0, 1)).toEqual(new TextEncoder().encode("0"));
      expect(await host.read(REF, entries[0]!.id, 1, 1)).toEqual(new TextEncoder().encode("."));
      // A file being read is got once, not once a range; a few are kept, the oldest let go.
      expect(state.gets).toEqual(["0.mp4"]);
      for (const entry of entries.slice(1)) await host.read(REF, entry.id, 0, 1);
      await host.read(REF, entries[0]!.id, 0, 1);
      expect(state.gets).toEqual([...names, "0.mp4"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("walks a picked folder for what accept names: other files and hidden ones are not read, nor counted toward the limit", async () => {
    let reads = 0;
    const entry = (name: string) => ({ kind: "file", name, getFile: async () => { reads++; return { size: 1, lastModified: 1 }; } });
    const folder = (name: string, items: () => Iterable<object>) => ({ kind: "directory", name, async *values() { yield* items(); } });
    function* numbered(n: number, name: (i: number) => string) { for (let i = 0; i < n; i++) yield entry(name(i)); }
    // More photos than an app may link, then 50 films (some named in capitals), and hidden ones that are no film.
    const library = (photos: number, films: number) => folder("Library", function* () {
      yield folder("a-photos", () => numbered(photos, (i) => `${i}.jpg`));
      yield folder("b-films", function* () {
        yield* numbered(films, (i) => `${i}.${i % 10 ? "mp4" : "MP4"}`);
        yield entry(".partial.mp4");
        yield entry("mp4");
        yield folder(".trash", () => numbered(3, (i) => `${i}.mp4`));
      });
    });
    const pick = (photos: number, films: number) => {
      reads = 0;
      vi.stubGlobal("showDirectoryPicker", async () => library(photos, films));
      return webLinkedFiles({ text: () => text, ask: (_app, folder, accept) => handlePicker(folder, accept) }).pick(REF, "Cinema", { folder: true, accept: ["mp4"] });
    };
    try {
      const entries = await pick(120_000, 50);
      // A photo or a hidden file is never got: a real disk pays for each.
      expect(reads).toBe(50);
      expect(entries.map((e) => e.path)).toEqual(Array.from({ length: 50 }, (_, i) => `Library/b-films/${i}.${i % 10 ? "mp4" : "MP4"}`));
      // More films than an app may link: too large, never some of them, and the walk stops one past the limit.
      await expect(pick(0, MINI_APP_LIMITS.filesEntries + 1)).rejects.toThrow(/^too-large: /);
      expect(reads).toBe(MINI_APP_LIMITS.filesEntries + 1);
      // At the limit, every one of them.
      expect(await pick(10, MINI_APP_LIMITS.filesEntries)).toHaveLength(MINI_APP_LIMITS.filesEntries);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);

  it("the IndexedDB store keeps picks per app", async () => {
    const store = idbPickStore(() => "ghostly-test-files");
    const pick = (ref: string, id: string): StoredPick => ({ ref, id, keep: { files: [] }, entries: [{ id: `${id}e`, path: "a.mp4", size: 1, modified: 1 }] });
    await store.put(pick(REF, "p1"));
    await store.put(pick("other/app", "p2"));
    expect((await store.all(REF)).map((p) => p.id)).toEqual(["p1"]);
    await store.remove(REF, "p1");
    expect(await store.all(REF)).toEqual([]);
    await store.clear("other/app");
    expect(await store.all("other/app")).toEqual([]);
  });

  it("a forget writes the entry alone, never the whole pick again, and holds on the next page", async () => {
    const idb = idbPickStore(() => "ghostly-test-files-forget");
    const written: number[] = [];
    let forgets = 0;
    const store: PickStore = { ...idb, put: async (pick) => { written.push(pick.entries.length); await idb.put(pick); }, forget: async (...args) => { forgets++; await idb.forget(...args); } };
    const files = Array.from({ length: 1_000 }, (_, i) => ({ path: `Films/${i}.mp4`, file: file("x") }));
    const host = webLinkedFiles({ text: () => text, store, ask: async () => ({ files, keep: { dir: { name: "Films" } as FileSystemDirectoryHandle } }) });
    const entries = await host.pick(REF, "Cinema", { folder: true, accept: [] });
    for (const entry of entries.slice(0, 10)) await host.forget(REF, entry.id);
    // The pick was written once, at the pick: before, each forget wrote its other 999 entries again.
    expect(written).toEqual([1_000]);
    expect(forgets).toBe(10);
    const next = webLinkedFiles({ text: () => text, store: idb, askAgain: async () => false });
    const listed = await next.list(REF, "Cinema");
    expect(listed).toHaveLength(990);
    expect(listed.map((e) => e.id)).toEqual(entries.slice(10).map((e) => e.id));
  });

  it("the IndexedDB store drops a pick's forgotten entries with it, and reads a database from before them", async () => {
    // A profile's database as the first version wrote it: picks only.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open("ghostly-test-files-v1", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("picks", { keyPath: "key" }).put({ key: `${REF} p1`, ref: REF, id: "p1", keep: { files: [] }, entries: [{ id: "e1", path: "a.mp4", size: 1, modified: 1 }, { id: "e2", path: "b.mp4", size: 1, modified: 1 }] });
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
    const store = idbPickStore(() => "ghostly-test-files-v1");
    await store.forget(REF, "p1", "e1");
    expect((await store.all(REF))[0]!.entries.map((e) => e.id)).toEqual(["e2"]);
    await store.remove(REF, "p1");
    // A pick under the same id later does not inherit what the old one forgot.
    await store.put({ ref: REF, id: "p1", keep: { files: [] }, entries: [{ id: "e1", path: "a.mp4", size: 1, modified: 1 }] });
    expect((await store.all(REF))[0]!.entries.map((e) => e.id)).toEqual(["e1"]);
    await store.forget(REF, "p1", "e1");
    await store.clear(REF);
    await store.put({ ref: REF, id: "p1", keep: { files: [] }, entries: [{ id: "e1", path: "a.mp4", size: 1, modified: 1 }] });
    expect((await store.all(REF))[0]!.entries).toHaveLength(1);
  });
});
