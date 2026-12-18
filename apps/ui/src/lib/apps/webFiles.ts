/**
 * Linked files on the web (WISP 1200 · Linked files): files and folders the person picks for an app, kept by the client
 * as links, never copies.
 *
 * The app's frame cannot open the picker itself for the client: a request on its port carries no user activation. So
 * the client asks with a sheet of its own, above everything ("Cinema asks to read a folder"), and the person's click on
 * its button opens the browser's picker. What the person picks is all the app gets; hidden files and folders (a name
 * starting with ".") are left out, and so is what `accept` does not name.
 *
 * How long a link lasts depends on the browser:
 * - Where the browser has the File System Access pickers (Chromium), the picked folder's handle (or the picked files')
 *   is kept in a database of the profile's own, `<profile database>-files`, which goes with the profile. After a
 *   restart the browser asks again: the links read `available: false` until the person allows it, and the app's
 *   first `files.list` shows the client's sheet once ("Cinema asks to read “Films” again"), whose button asks the browser.
 * - Elsewhere (Safari, Firefox), a hidden `<input type=file>`: the browser's `File` objects, for the page's life.
 *
 * Links are per app (its reference), not per chat, and the app reads them only by the ids this module chose.
 */
import { yieldThread } from "@ghostly/core";
import { MINI_APP_LIMITS, type MiniAppLinkedFile } from "@ghostly/core/miniApp";
import { keepTabInside } from "../../hooks/useDismiss";
import type { Translate } from "../../locales/translate";
import { openLayer } from "../layerHistory";
import type { LinkedFilesHost } from "../platform";
import { PICK_AFTER_CANCEL_MS } from "./broker";

/** What the sheets say, in the person's language. */
export interface PickSheetText {
  /** "Cinema asks to read a folder" (or files). */
  ask(app: string, folder: boolean): string;
  /** "Choose a folder" (or files). */
  choose(folder: boolean): string;
  /** "Nothing is copied: Cinema reads what you pick, on this device." */
  note(app: string): string;
  cancel: string;
  /** "Cinema asks to read “Films” again" after a restart, or "“Films” and 3 more" when more was kept. */
  askAgain(app: string, name: string, more: number): string;
  allow: string;
  notNow: string;
}

/**
 * The app's title and a picked folder's name, isolated in the sentence: in another direction than the person's language
 * (a Hebrew title in English), a title starting the sentence turned the whole of Ghostly's words around.
 */
const isolate = (text: string) => `\u2068${text}\u2069`;

/** The sheets' words from the person's translator. */
export function pickSheetText(t: Translate): PickSheetText {
  return {
    ask: (app, folder) => t(folder ? "apps.files.askFolder" : "apps.files.askFiles", { app: isolate(app) }),
    choose: (folder) => t(folder ? "apps.files.chooseFolder" : "apps.files.chooseFiles"),
    note: (app) => t("apps.files.note", { app: isolate(app) }),
    cancel: t("common.cancel"),
    askAgain: (app, name, more) => (more ? t("apps.files.askAgainMore", { app: isolate(app), name: isolate(name), count: more }) : t("apps.files.askAgain", { app: isolate(app), name: isolate(name) })),
    allow: t("apps.files.allow"),
    notNow: t("apps.files.notNow"),
  };
}

/**
 * A file the browser handed over: where it sits in what was picked, and its bytes, read in ranges. Where `keep` reads
 * it again, only its size and date: a browser File held per picked file costs ~6 KB in the browser process.
 */
export interface PickedFile {
  path: string;
  file: (Blob & { lastModified?: number }) | { size: number; lastModified: number };
  /** Its place in `keep.files`, when the files themselves were picked. */
  at?: number;
}

/** What lets a pick be read again after a restart: the folder's handle, or the files' (File System Access). */
export type Keep = { dir: FileSystemDirectoryHandle } | { files: FileSystemFileHandle[] };

/** What the browser's picker gave: the files, and what keeps them, where the browser has it. */
export interface Picked {
  files: PickedFile[];
  keep?: Keep;
}

/**
 * Opens the browser's own picker, on the click that called it: what was picked, or null when the person closed it.
 * `handlePicker` where the browser has `showDirectoryPicker`, `inputPicker` elsewhere.
 */
export type BrowserPicker = (folder: boolean, accept: string[]) => Promise<Picked | null>;

/** A pick as kept past the page: what reads it again, and its entries (each with its place in `keep.files`). */
export interface StoredPick {
  ref: string;
  id: string;
  keep: Keep;
  entries: (Omit<MiniAppLinkedFile, "available"> & { at?: number })[];
}

/** Where picks outlive the page. */
export interface PickStore {
  /** The app's picks, without the entries forgotten since. */
  all(ref: string): Promise<StoredPick[]>;
  put(pick: StoredPick): Promise<void>;
  /** One entry of a kept pick forgotten: a write of its own, whatever the size of the pick (up to `filesEntries`). */
  forget(ref: string, id: string, entry: string): Promise<void>;
  remove(ref: string, id: string): Promise<void>;
  clear(ref: string): Promise<void>;
}

interface Link {
  entry: MiniAppLinkedFile;
  /** The pick it came from: its `keep` reads it again. */
  pick?: string;
  at?: number;
  /** The browser's file, for a pick nothing reads again (the hidden input). */
  file?: Blob;
}

/** How many files of kept picks are held once got, the latest read: a file read in ranges is got once, not per range. */
const RECENT_FILES = 4;

/** Refusals cross to the broker as "<code>: words" (broker.ts reads the code). */
const refusal = (code: "cancelled" | "changed" | "gone" | "too-large" | "too-fast", words: string) => new Error(`${code}: ${words}`);

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** 16 bytes from `at` as unpadded base64url (22 characters). */
function idOf(bytes: Uint8Array, at: number): string {
  let id = "";
  for (let i = at; i < at + 15; i += 3) {
    const word = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    id += BASE64URL[word >> 18]! + BASE64URL[(word >> 12) & 63]! + BASE64URL[(word >> 6) & 63]! + BASE64URL[word & 63]!;
  }
  const last = bytes[at + 15]!;
  return id + BASE64URL[last >> 2]! + BASE64URL[(last & 3) << 4]!;
}

/** Random ids, 16 bytes each: 4096 of them (the most one `getRandomValues` gives) per draw, not a draw per id. */
function randomIds(n: number): string[] {
  const ids: string[] = [];
  while (ids.length < n) {
    const bytes = crypto.getRandomValues(new Uint8Array(16 * Math.min(n - ids.length, 4096)));
    for (let at = 0; at < bytes.length; at += 16) ids.push(idOf(bytes, at));
  }
  return ids;
}

export const randomId = () => randomIds(1)[0]!;

/** How many picked files a pick turns into links per turn of the thread: a pick of 100,000 lets the page answer between. */
const PICK_CHUNK = 4096;

/**
 * Whether a path names something hidden: any of its parts starts with a dot. A folder's paths start with its own name,
 * which the person chose, so only those under it count (`.Films` links its files), as the Desktop's walk.
 */
const hidden = (path: string, folder: boolean) => {
  const under = folder ? path.slice(path.indexOf("/") + 1) : path;
  return under.startsWith(".") || under.includes("/.");
};

/** A file's extension in lower case (ASCII letters only, as the Desktop's walk), "" for none. */
const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).replace(/[A-Z]+/g, (letters) => letters.toLowerCase()) : "";
};

/** Whether `accept` names a file's extension: everything does when it names none. */
const accepted = (path: string, accept: string[]) => !accept.length || accept.includes(extensionOf(path));

type PermissionHandle = FileSystemHandle & {
  queryPermission?(options: { mode: "read" }): Promise<PermissionState>;
  requestPermission?(options: { mode: "read" }): Promise<PermissionState>;
};
const handleOf = (keep: Keep): PermissionHandle | undefined => ("dir" in keep ? keep.dir : keep.files[0]) as PermissionHandle | undefined;
/** What a pick kept, as the person picked it: the folder, or each of the files. */
const keptNames = (keep: Keep) => ("dir" in keep ? [keep.dir.name] : keep.files.map((f) => f.name));

/** The browser's picker as a hidden input, clicked from the sheet's button: nothing is kept past the page. */
export const inputPicker: BrowserPicker = (folder, accept) =>
  new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (folder) input.setAttribute("webkitdirectory", "");
    else if (accept.length) input.accept = accept.map((e) => `.${e}`).join(",");
    input.style.display = "none";
    let done = false;
    const finish = (picked: Picked | null) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(picked);
    };
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      finish(files.length ? { files: files.map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, file })) } : null);
    });
    input.addEventListener("cancel", () => finish(null));
    document.body.appendChild(input);
    input.click();
  });

/** A file's size and date, the File let go: the handle reads it again. */
const factsOf = async (handle: FileSystemFileHandle) => {
  const { size, lastModified } = await handle.getFile();
  return { size, lastModified };
};

/**
 * The files under a folder that `accept` names (all when it names none), its name first in each path, hidden entries
 * left out, as the Desktop's walk. A file left out is neither got nor counted: the walk stops one past `limit` kept
 * files, so a folder past it is refused whole (`too-large`), never cut to the files met first.
 */
async function walk(dir: FileSystemDirectoryHandle, path: string, accept: string[], out: PickedFile[], limit: number): Promise<void> {
  for await (const handle of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
    if (out.length > limit) return;
    if (handle.name.startsWith(".")) continue;
    const at = `${path}/${handle.name}`;
    if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle, at, accept, out, limit);
    else if (accepted(handle.name, accept)) out.push({ path: at, file: await factsOf(handle as FileSystemFileHandle) });
  }
}

type Pickers = {
  showDirectoryPicker?(options: { mode: "read" }): Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker?(options: { multiple: boolean; types?: { accept: Record<string, string[]> }[] }): Promise<FileSystemFileHandle[]>;
};

/** The File System Access pickers (Chromium): what was picked, with the handles that read it after a restart. */
export const handlePicker: BrowserPicker = async (folder, accept) => {
  const w = globalThis as unknown as Pickers;
  try {
    if (folder) {
      const dir = await w.showDirectoryPicker!({ mode: "read" });
      const files: PickedFile[] = [];
      await walk(dir, dir.name, accept, files, MINI_APP_LIMITS.filesEntries);
      return { files, keep: { dir } };
    }
    const handles = await w.showOpenFilePicker!({ multiple: true, ...(accept.length && { types: [{ accept: { "application/octet-stream": accept.map((e) => `.${e}`) } }] }) });
    const files = await Promise.all(handles.map(async (handle, at) => ({ path: handle.name, file: await factsOf(handle), at })));
    return { files, keep: { files: handles } };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return null;
    throw error;
  }
};

/** The picker this browser has: the handles' where it can keep them. */
export const browserPicker = (): BrowserPicker => (typeof (globalThis as Pickers).showDirectoryPicker === "function" ? handlePicker : inputPicker);

import { linkedFilesDatabase } from "./linkedFilesDb";
export { linkedFilesDatabase };

/** Keys of one app's records, or of one pick's ("<ref> <pick> <entry>"): a ref and a pick id hold no space. */
const under = (...parts: string[]) => IDBKeyRange.bound(`${parts.join(" ")} `, `${parts.join(" ")} \uffff`);

/**
 * Picks in IndexedDB, in the database `name()` names (the profile's own: it goes with the profile). A pick is written
 * whole once; each entry forgotten later is a small record of its own in `forgotten`, so a forget never writes the
 * pick's 100,000 entries again.
 */
export function idbPickStore(name: () => string): PickStore {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name(), 2);
      request.onupgradeneeded = ({ oldVersion }) => {
        if (oldVersion < 1) request.result.createObjectStore("picks", { keyPath: "key" });
        request.result.createObjectStore("forgotten");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const run = async <T>(mode: IDBTransactionMode, act: (picks: IDBObjectStore, forgotten: IDBObjectStore) => () => T): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(["picks", "forgotten"], mode);
        const result = act(tx.objectStore("picks"), tx.objectStore("forgotten"));
        tx.oncomplete = () => resolve(result());
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    all: (ref) => run("readonly", (picks, forgotten) => {
      const kept = picks.getAll(under(ref));
      const gone = forgotten.getAllKeys(under(ref));
      return () => {
        const ids = new Set((gone.result as string[]).map((key) => key.slice(key.lastIndexOf(" ") + 1)));
        return (kept.result as (StoredPick & { key: string })[])
          .filter((p) => p.ref === ref)
          .map(({ key: _, ...pick }) => (ids.size ? { ...pick, entries: pick.entries.filter((e) => !ids.has(e.id)) } : pick));
      };
    }),
    put: (pick) => run("readwrite", (picks) => { picks.put({ ...pick, key: `${pick.ref} ${pick.id}` }); return () => {}; }),
    forget: (ref, id, entry) => run("readwrite", (_, forgotten) => { forgotten.put(1, `${ref} ${id} ${entry}`); return () => {}; }),
    remove: (ref, id) => run("readwrite", (picks, forgotten) => { picks.delete(`${ref} ${id}`); forgotten.delete(under(ref, id)); return () => {}; }),
    clear: (ref) => run("readwrite", (picks, forgotten) => { picks.delete(under(ref)); forgotten.delete(under(ref)); return () => {}; }),
  };
}

/**
 * The profile's other tabs, told when one drops every link of an app (uninstalled, or `files` granted anew): each holds
 * the links it loaded or was given in its own memory, and drops that app's too.
 */
export interface LinkedFilesTabs {
  tell(ref: string): void;
  heard(drop: (ref: string) => void): void;
}

/** Over a channel every tab of the page's origin hears, each message naming the profile's database `name()` gives. */
export function linkedFilesTabs(name: () => string): LinkedFilesTabs | null {
  if (typeof BroadcastChannel === "undefined") return null;
  const channel = new BroadcastChannel("ghostly-linked-files");
  return {
    tell: (ref) => channel.postMessage({ db: name(), ref }),
    heard: (drop) => {
      channel.onmessage = (event: MessageEvent<unknown>) => {
        const { db, ref } = (event.data ?? {}) as { db?: unknown; ref?: unknown };
        if (db === name() && typeof ref === "string") drop(ref);
      };
    },
  };
}

/** How long a sheet's first button stays off after the sheet shows: longer than a double click or a key typed next. */
const SHEET_SETTLE_MS = 500;

/**
 * A sheet of the client's own: a title, a note, a second button and a first one whose click does `act`. Modal: Tab
 * and Shift+Tab go round its buttons, never to the app under it. It goes, answering null, when `signal` aborts (its
 * app stopped), or at once when it already has. Desktop asks with it too, before the system's dialog (desktopFiles.ts).
 */
export function sheet(parts: { title: string; note?: string; secondary: string; primary: string; testId: string; act: () => Promise<unknown>; signal?: AbortSignal }): Promise<unknown> {
  return new Promise((resolve) => {
    if (parts.signal?.aborted) return resolve(null);
    const back = document.createElement("div");
    // On the page's body, outside the root's side padding: it clears a phone's notch and home bar itself.
    back.className = "fixed inset-0 z-[60] flex items-center justify-center bg-black/50 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]";
    back.setAttribute("data-testid", parts.testId);
    const box = document.createElement("div");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    // No taller than the window leaves it, with its own scroll: its buttons are always within reach.
    box.className = "max-h-[min(90dvh,100%)] w-full max-w-sm overflow-y-auto rounded-lg border border-border bg-sidebar-bg p-4 text-text-primary shadow-lg";
    const title = document.createElement("h2");
    // Ghostly's words, in the page's direction: `dir="auto"` took it from the app's title when the sentence starts with it.
    title.className = "m-0 text-base font-semibold [overflow-wrap:anywhere]";
    title.id = `app-files-${randomId()}`;
    title.textContent = parts.title;
    box.setAttribute("aria-labelledby", title.id);
    box.append(title);
    if (parts.note) {
      const note = document.createElement("p");
      note.className = "mt-2 text-sm text-text-secondary [overflow-wrap:anywhere]";
      note.textContent = parts.note;
      // Read with the title as the sheet takes the focus: it says what the first button does with the person's files.
      note.id = `app-files-${randomId()}`;
      box.setAttribute("aria-describedby", note.id);
      box.append(note);
    }
    const row = document.createElement("div");
    // Large text: the buttons go on two lines rather than out of the box. On a touch screen each takes a thumb's 44px.
    row.className = "mt-4 flex flex-wrap justify-end gap-2";
    const secondary = document.createElement("button");
    secondary.type = "button";
    secondary.className = "rounded px-3 py-1.5 touch:min-h-11 touch:min-w-[44px] text-sm hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
    secondary.textContent = parts.secondary;
    secondary.setAttribute("data-testid", "app-files-cancel");
    const primary = document.createElement("button");
    primary.type = "button";
    // The sheet is on Ghostly's own page, so its classes are the app's: in forced colors the accent fill is gone, and
    // the first button keeps a ButtonText edge (GrayText while it is off) so it doesn't read as bare text beside Cancel.
    // Dimmed while it is off (the moment after the sheet shows, and while the browser's picker is up).
    primary.className = "rounded bg-accent px-3 py-1.5 touch:min-h-11 touch:min-w-[44px] text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
    primary.textContent = parts.primary;
    primary.setAttribute("data-testid", "app-files-choose");
    row.append(secondary, primary);
    box.append(row);
    back.append(box);
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let done = false;
    /** The browser's picker, once the person opened it: a sheet taken down meanwhile answers only once it does. */
    let acting: Promise<unknown> | null = null;
    // A key or click the person was already making (a second Enter, a double click, typing in the message box) is not
    // an answer: the sheet opens with focus on its box, and its button works only a moment after it shows.
    primary.disabled = true;
    const armed = setTimeout(() => { primary.disabled = false; }, SHEET_SETTLE_MS);
    const tab = (e: KeyboardEvent) => keepTabInside(e, box);
    const stopped = () => finish(null);
    // Back (Android's back gesture) answers it as Cancel does, and the page under it stays where it was.
    const closed = openLayer(() => finish(null));
    const finish = (value: unknown) => {
      if (done) return;
      done = true;
      closed();
      clearTimeout(armed);
      document.removeEventListener("keydown", tab);
      parts.signal?.removeEventListener("abort", stopped);
      back.remove();
      before?.focus({ preventScroll: true });
      // Its app stopped while the browser's picker is up: the app opened again asks no other sheet before that one answers.
      if (acting) void acting.then(() => resolve(value), () => resolve(value));
      else resolve(value);
    };
    document.addEventListener("keydown", tab);
    parts.signal?.addEventListener("abort", stopped);
    secondary.addEventListener("click", () => finish(null));
    back.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); finish(null); } });
    // The person's click: the browser is asked within it. The sheet stays until it answers.
    primary.addEventListener("click", () => {
      if (done) return;
      primary.disabled = true;
      acting = parts.act();
      acting.then(finish, () => finish(null));
    });
    box.tabIndex = -1;
    box.classList.add("outline-none");
    document.body.appendChild(back);
    box.focus({ preventScroll: true });
  });
}

export interface WebLinkedFilesOptions {
  text: () => PickSheetText;
  picker?: BrowserPicker;
  /** Where picks that can be kept are kept; none: links last for the page. */
  store?: PickStore | null;
  /** Asks the person to pick; by default the sheet, which goes on `signal`. Tests answer directly. */
  ask?: (app: string, folder: boolean, accept: string[], signal?: AbortSignal) => Promise<Picked | null>;
  /** Asks the person to let the browser read kept picks again (`grant` asks it); by default the sheet, which goes on `signal`. */
  askAgain?: (app: string, name: string, more: number, grant: () => Promise<boolean>, signal?: AbortSignal) => Promise<boolean>;
  /** The clock of the pause after a cancelled pick: one that never goes back, so the device clock set back does not
   * stretch it. Tests set it. */
  now?: () => number;
  /** The profile's other tabs: told when this one drops an app's links, and heard when one of them does. */
  tabs?: LinkedFilesTabs | null;
}

export function webLinkedFiles({ text, picker = browserPicker(), store = null, ask, askAgain, now = () => performance.now(), tabs = null }: WebLinkedFilesOptions): LinkedFilesHost {
  const apps = new Map<string, Map<string, Link>>();
  /** Each kept pick by id, with whether the browser lets it be read now and how many of its entries are not forgotten. */
  const picks = new Map<string, { stored: StoredPick; granted: boolean; left: number }>();
  const loading = new Map<string, Promise<void>>();
  /** Apps whose kept picks the person was asked about on this page: never twice. */
  const askedAgain = new Set<string>();
  /** Files of kept picks got lately, the oldest first. */
  const recent = new Map<Link, Blob>();
  /**
   * The apps whose sheet is up (a pick's or the read-again one), and when each may ask again after the person cancelled
   * one: per app, not per broker, as an app open in several chats has a broker in each.
   */
  const picking = new Set<string>();
  const pickAgainAt = new Map<string, number>();
  /**
   * How many times each app's links were all forgotten (Uninstall, an update that asks again, Clear all data): a pick
   * on its way across one keeps nothing, or its links would be back after the forget.
   */
  const cleared = new Map<string, number>();
  const clearedOf = (ref: string) => cleared.get(ref) ?? 0;
  const linksOf = (ref: string) => {
    let links = apps.get(ref);
    if (!links) apps.set(ref, (links = new Map()));
    return links;
  };
  const askPerson = ask ?? ((app, folder, accept, signal) => sheet({
    title: text().ask(app, folder), note: text().note(app), secondary: text().cancel, primary: text().choose(folder), testId: "app-files-sheet",
    act: () => picker(folder, accept), signal,
  }) as Promise<Picked | null>);
  const askPersonAgain = askAgain ?? ((app, name, more, grant, signal) => sheet({
    title: text().askAgain(app, name, more), note: text().note(app), secondary: text().notNow, primary: text().allow, testId: "app-files-again",
    act: grant, signal,
  }).then((granted) => granted === true));

  const permitted = async (keep: Keep, request = false): Promise<boolean> => {
    const handle = handleOf(keep);
    if (!handle) return false;
    try {
      const state = await (request ? handle.requestPermission?.({ mode: "read" }) : handle.queryPermission?.({ mode: "read" }));
      return state === "granted";
    } catch {
      return false;
    }
  };

  const setAvailable = (ref: string, pick: string, available: boolean) => {
    for (const link of linksOf(ref).values()) if (link.pick === pick) link.entry = { ...link.entry, available };
  };

  /** The app's kept picks, read once per page. */
  const load = (ref: string): Promise<void> => {
    let done = loading.get(ref);
    if (!done) {
      done = (async () => {
        if (!store) return;
        const links = linksOf(ref);
        for (const stored of await store.all(ref).catch(() => [])) {
          const granted = await permitted(stored.keep);
          picks.set(stored.id, { stored, granted, left: stored.entries.length });
          for (const { at, ...entry } of stored.entries) {
            if (!links.has(entry.id)) links.set(entry.id, { entry: { ...entry, available: granted }, pick: stored.id, ...(at !== undefined && { at }) });
          }
        }
      })();
      loading.set(ref, done);
    }
    return done;
  };

  /** The browser's file for a kept link, checked against what was picked. */
  const resolve = async (link: Link): Promise<Blob> => {
    if (link.file) return link.file;
    const held = recent.get(link);
    if (held) {
      recent.delete(link);
      recent.set(link, held);
      return held;
    }
    const kept = link.pick ? picks.get(link.pick) : undefined;
    if (!kept?.granted) throw refusal("gone", "The browser does not let it be read now");
    let file: File;
    try {
      const keep = kept.stored.keep;
      if ("dir" in keep) {
        const parts = link.entry.path.split("/").slice(1);
        let dir = keep.dir;
        for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
        file = await (await dir.getFileHandle(parts[parts.length - 1]!)).getFile();
      } else {
        const handle = keep.files[link.at ?? -1];
        if (!handle) throw Object.assign(new Error("no handle"), { name: "NotFoundError" });
        file = await handle.getFile();
      }
    } catch (error) {
      throw error instanceof Error && error.name === "NotFoundError" ? refusal("gone", "The file is no longer there") : refusal("gone", "The file cannot be read");
    }
    if (file.size !== link.entry.size || file.lastModified !== link.entry.modified) throw refusal("changed", "The file changed since it was picked");
    recent.set(link, file);
    if (recent.size > RECENT_FILES) recent.delete(recent.keys().next().value!);
    return file;
  };

  /** Kept picks the browser asks about again (after a restart): the person is asked once on this page, by an app on screen. */
  const askKept = async (ref: string, title: string, signal?: AbortSignal): Promise<void> => {
    await load(ref);
    const waiting = [...picks.values()].filter((p) => p.stored.ref === ref && !p.granted);
    // One sheet of the app's at a time, this one too: two stacked left the lower one's first button working under the
    // top one's Cancel. With a pick's sheet up, a later list asks.
    if (!waiting.length || askedAgain.has(ref) || picking.has(ref)) return;
    askedAgain.add(ref);
    picking.add(ref);
    // The first of them by name and a count of the rest: a title of every name pushes the buttons off the window.
    const names = waiting.flatMap((p) => keptNames(p.stored.keep));
    try {
      await askPersonAgain(title, names[0] ?? "", Math.max(0, names.length - 1), async () => {
        let any = false;
        for (const p of waiting) {
          p.granted = await permitted(p.stored.keep, true);
          setAvailable(ref, p.stored.id, p.granted);
          any ||= p.granted;
        }
        return any;
      }, signal).catch(() => false);
    } finally {
      picking.delete(ref);
    }
    // Its app stopped before the person answered: the app opened again asks again.
    if (signal?.aborted) askedAgain.delete(ref);
  };

  /** Every link of the app held on this page, and the picks they come from. */
  const drop = (ref: string) => {
    for (const link of apps.get(ref)?.values() ?? []) recent.delete(link);
    apps.delete(ref);
    for (const [pickId, p] of picks) if (p.stored.ref === ref) picks.delete(pickId);
  };
  // Another tab dropped them: what this one holds goes too, and its kept picks are read from the store again.
  tabs?.heard((ref) => {
    drop(ref);
    loading.delete(ref);
    askedAgain.delete(ref);
  });

  return {
    async pick(ref, title, { folder, accept }, signal) {
      if (signal?.aborted) throw refusal("cancelled", "The app stopped");
      if (picking.has(ref) || now() < (pickAgainAt.get(ref) ?? 0)) throw refusal("too-fast", "The app's sheet is open, or was just cancelled");
      picking.add(ref);
      // Asked after every wait, with nothing awaited between the last ask and the writes: its app stopped or its links
      // forgotten meanwhile, nothing picked is kept.
      const begun = clearedOf(ref);
      const gone = () => !!signal?.aborted || clearedOf(ref) !== begun;
      let picked: Picked | null;
      try {
        await load(ref);
        picked = await askPerson(title, folder, accept, signal);
      } finally {
        picking.delete(ref);
      }
      if (!picked) {
        // The person cancelled a running app's sheet; one taken down with its app is no app asking again.
        if (!signal?.aborted) pickAgainAt.set(ref, now() + PICK_AFTER_CANCEL_MS);
        throw refusal("cancelled", "Nothing was picked");
      }
      if (gone()) throw refusal("cancelled", "The app stopped");
      // A pick its handles read again holds no file: each is got when the app reads it.
      const pickId = picked.keep ? randomId() : undefined;
      const added: Link[] = [];
      const entries: StoredPick["entries"] = [];
      // In chunks, the thread let go between them: at 100,000 files the links took the page for half a second.
      for (let from = 0; from < picked.files.length; from += PICK_CHUNK) {
        if (from) {
          await yieldThread();
          if (gone()) throw refusal("cancelled", "The app stopped");
        }
        const chunk = picked.files.slice(from, from + PICK_CHUNK).filter(({ path }) => !hidden(path, folder) && accepted(path, accept));
        if (linksOf(ref).size + added.length + chunk.length > MINI_APP_LIMITS.filesEntries) throw refusal("too-large", "Too many files for one app");
        const ids = randomIds(chunk.length);
        chunk.forEach(({ path, file, at }, i) => {
          const entry: MiniAppLinkedFile = { id: ids[i]!, path, size: file.size, modified: file.lastModified ?? 0, available: true };
          added.push({ entry, ...(pickId ? { pick: pickId } : { file: file as Blob }), ...(at !== undefined && { at }) });
          if (pickId) entries.push({ id: entry.id, path, size: entry.size, modified: entry.modified, ...(at !== undefined && { at }) });
        });
      }
      const links = linksOf(ref);
      // Again: another pick of the app's may have made its links between the chunks.
      if (links.size + added.length > MINI_APP_LIMITS.filesEntries) throw refusal("too-large", "Too many files for one app");
      for (const link of added) links.set(link.entry.id, link);
      if (pickId && picked.keep) {
        const stored: StoredPick = { ref, id: pickId, keep: picked.keep, entries };
        picks.set(pickId, { stored, granted: true, left: stored.entries.length });
        // Kept for the next page; a store that fails leaves the links for this one.
        await store?.put(stored).catch(() => {});
      }
      return added.map(({ entry }) => entry);
    },
    async list(ref, title, signal, ask = true) {
      await (ask ? askKept(ref, title, signal) : load(ref));
      return [...linksOf(ref).values()].map((link) => link.entry);
    },
    askKept,
    async entry(ref, id) {
      await load(ref);
      return linksOf(ref).get(id)?.entry ?? null;
    },
    async read(ref, id, offset, length) {
      await load(ref);
      const link = linksOf(ref).get(id);
      if (!link) throw refusal("gone", "No such file");
      const file = await resolve(link);
      if (offset >= link.entry.size) return new Uint8Array(0);
      try {
        return new Uint8Array(await file.slice(offset, Math.min(link.entry.size, offset + length)).arrayBuffer());
      } catch (error) {
        // A browser refuses to read a picked file that changed on disk since (`NotReadableError`), or went (`NotFoundError`).
        const name = error instanceof Error ? error.name : "";
        recent.delete(link);
        throw name === "NotFoundError" ? refusal("gone", "The file is no longer there") : refusal("changed", "The file changed since it was picked");
      }
    },
    async forget(ref, id) {
      // Counted when asked, before anything is awaited: a pick that writes after this sees it (`pick`).
      if (id === "all") {
        cleared.set(ref, clearedOf(ref) + 1);
        askedAgain.delete(ref);
      }
      await load(ref);
      if (id === "all") {
        drop(ref);
        await store?.clear(ref).catch(() => {});
        // After the store: a tab told reads the app's kept picks from it again, and finds none.
        tabs?.tell(ref);
        return;
      }
      const link = linksOf(ref).get(id);
      linksOf(ref).delete(id);
      if (link) recent.delete(link);
      const kept = link?.pick ? picks.get(link.pick) : undefined;
      if (!kept) return;
      // The entry alone, not the pick again: one forget costs the same in a pick of 10 files or of 100,000.
      if (--kept.left > 0) await store?.forget(ref, kept.stored.id, id).catch(() => {});
      else {
        picks.delete(kept.stored.id);
        await store?.remove(ref, kept.stored.id).catch(() => {});
      }
    },
  };
}
