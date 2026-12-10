// covers: apps.linked-files
import { afterEach, expect, it, vi } from "vitest";
import { MINI_APP_LIMITS } from "@ghostly/core/miniApp";
import { createBroker } from "../../lib/apps/broker";
import { memoryHost } from "../../lib/apps/memoryHost";
import { webLinkedFiles, type PickSheetText, type PickStore, type StoredPick } from "../../lib/apps/webFiles";

/**
 * Web, after a restart: an app's first `files.list` asks the person to let the browser read its kept picks again, and
 * waits for their answer. Meanwhile the app's own `file`, `storage.keys`, `files.read` and `files.serve` answer, each
 * as the files read now; the list answers once the person did, and it is counted with the app's other reads.
 */
const REF = "pubkeyalpha/cinema";
const LINK = "link-a";
const text: PickSheetText = {
  ask: (app) => `${app} asks to read a folder`,
  choose: () => "Choose a folder",
  note: (app) => `Nothing is copied: ${app} reads what you pick.`,
  cancel: "Cancel",
  askAgain: (app, name) => `${app} asks to read “${name}” again`,
  allow: "Allow",
  notNow: "Not now",
};

afterEach(() => { vi.restoreAllMocks(); });

/** A file kept on an earlier page, whose read the browser allows now (`granted`) or asks about again (`prompt`). */
function keptFile(id: string, name: string, body: string, state: { permission: PermissionState }): StoredPick {
  const handle = {
    kind: "file",
    name,
    getFile: async () => new File([body], name, { lastModified: 9 }),
    queryPermission: async () => state.permission,
    requestPermission: async () => { state.permission = "granted"; return "granted"; },
  } as unknown as FileSystemFileHandle;
  return { ref: REF, id: `pick-${id}`, keep: { files: [handle] }, entries: [{ id: id.padEnd(22, "x"), path: name, size: body.length, modified: 9, at: 0 }] };
}

function setup() {
  const asked = { permission: "prompt" as PermissionState };
  const allowed = { permission: "granted" as PermissionState };
  const films = keptFile("films", "Up.mp4", "0123456789", asked);
  const notes = keptFile("notes", "notes.txt", "abc", allowed);
  const store: PickStore = { all: async (ref) => (ref === REF ? [films, notes] : []), put: async () => {}, forget: async () => {}, remove: async () => {}, clear: async () => {} };
  // The person's answer to the sheet: held until the test gives it.
  let sheets = 0;
  let answer!: () => void;
  const linkedFiles = webLinkedFiles({
    text: () => text,
    store,
    askAgain: (_app, _name, _more, grant) => { sheets++; return new Promise<boolean>((resolve) => { answer = () => void grant().then(resolve); }); },
  });
  const host = { ...memoryHost(), linkedFiles };
  host.files.set(REF, new Map([["index.html", new Uint8Array(4)], ["big.bin", new Uint8Array(MINI_APP_LIMITS.fileBytesPerSecond - 50)], ["board.svg", new Uint8Array(1)]]));
  const clock = { t: 1_000 };
  const posted: Record<string, unknown>[] = [];
  const broker = createBroker({
    host,
    launch: { ref: REF, digest: "d", version: "1.0.0", title: "Cinema", permissions: ["chat", "files"], entry: "<p>app</p>", chat: { linkId: LINK } },
    view: { theme: () => "dark", locale: () => "en" },
    post: (message) => posted.push(message as Record<string, unknown>),
    stopped: () => {},
    now: () => clock.t,
  });
  broker.load();
  broker.message({ id: 0, type: "writing", args: [] });
  broker.load();
  let next = 1;
  const send = (type: string, args: unknown[] = []) => { const id = next++; broker.message({ id, type, args }); return id; };
  const answered = (id: number) => posted.find((p) => p.id === id);
  const ask = async (type: string, args: unknown[] = []) => {
    const id = send(type, args);
    await vi.waitFor(() => expect(answered(id)).toBeDefined());
    return answered(id)!;
  };
  return { host, clock, send, answered, ask, sheets: () => sheets, answer: () => answer(), films: films.entries[0]!.id, notes: notes.entries[0]!.id };
}

it("while the list waits on the person, the app's file, storage.keys, files.read and files.serve answer; the list answers after", async () => {
  const t = setup();
  const list = t.send("files.list");
  await vi.waitFor(() => expect(t.sheets()).toBe(1));

  expect(await t.ask("file", ["index.html"])).toMatchObject({ ok: true });
  expect(await t.ask("storage.keys")).toMatchObject({ ok: true, value: [] });
  // A kept file the browser lets be read: read and served at once.
  expect(new Uint8Array((await t.ask("files.read", [t.notes, { offset: 0, length: 3 }])).value as ArrayBuffer)).toEqual(new TextEncoder().encode("abc"));
  expect(await t.ask("files.serve", [t.notes])).toMatchObject({ ok: true });
  // One the sheet asks about: as it reads now, not after the person's answer.
  expect(await t.ask("files.read", [t.films, { offset: 0, length: 4 }])).toMatchObject({ ok: false, error: "gone" });
  expect(t.answered(list)).toBeUndefined();

  t.answer();
  await vi.waitFor(() => expect(t.answered(list)).toBeDefined());
  expect(t.answered(list)).toMatchObject({ ok: true, value: [{ path: "Up.mp4", available: true }, { path: "notes.txt", available: true }] });
  expect(new Uint8Array((await t.ask("files.read", [t.films, { offset: 2, length: 3 }])).value as ArrayBuffer)).toEqual(new TextEncoder().encode("234"));
});

it("two lists while the sheet is up: one sheet, and both answer after the person did", async () => {
  const t = setup();
  const first = t.send("files.list");
  const second = t.send("files.list");
  await vi.waitFor(() => expect(t.sheets()).toBe(1));
  expect(await t.ask("storage.keys")).toMatchObject({ ok: true });
  expect(t.answered(first)).toBeUndefined();
  expect(t.answered(second)).toBeUndefined();
  t.answer();
  await vi.waitFor(() => expect(t.answered(second)).toBeDefined());
  for (const id of [first, second]) expect(t.answered(id)).toMatchObject({ ok: true, value: [{ available: true }, { available: true }] });
  expect(t.sheets()).toBe(1);
});

it("the list is still counted with the app's reads: the bytes read while it waited, then its own answer", async () => {
  const t = setup();
  const list = t.send("files.list");
  await vi.waitFor(() => expect(t.sheets()).toBe(1));
  // The second's budget, all but 50 bytes, spent while the sheet is up.
  expect(await t.ask("file", ["big.bin"])).toMatchObject({ ok: true });
  t.answer();
  await vi.waitFor(() => expect(t.answered(list)).toBeDefined());
  // Under the budget when it started: answered, and its bytes pass the budget.
  expect(t.answered(list)).toMatchObject({ ok: true });
  expect(await t.ask("file", ["board.svg"])).toMatchObject({ ok: false, error: "too-fast" });
  // Spent whole, a list is refused as any read.
  expect(await t.ask("files.list")).toMatchObject({ ok: false, error: "too-fast" });
  t.clock.t += 1_000;
  expect(await t.ask("files.list")).toMatchObject({ ok: true });
  expect(t.sheets()).toBe(1);
});
