import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MINI_APP_LIMITS } from "@ghostly/core/miniApp";
import { createBroker, PICK_AFTER_CANCEL_MS, type AppLaunch, type AppStopReason } from "../../lib/apps/broker";
import { desktopLinkedFiles } from "../../lib/apps/desktopFiles";
import { memoryHost } from "../../lib/apps/memoryHost";
import { webLinkedFiles, type PickSheetText } from "../../lib/apps/webFiles";

// covers: apps.web-sandbox apps.desktop-sandbox apps.linked-files

/**
 * A running app's rate windows and the pause after a cancelled pick, on the clocks the apps get by default (no `now`
 * passed, as the web runner and the Desktop window broker build them). The device clock (Date) is set back or forward
 * while the time that really passes (performance.now) moves on alone: the windows follow the time that passed.
 */
const REF = "pubkeyalpha/chess";
const HOUR = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_800_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** The device clock moves by `ms` (set back when negative); the time that passed does not. */
const setClock = (ms: number) => vi.setSystemTime(Date.now() + ms);

function setup(launch: Partial<AppLaunch> = {}) {
  const host = memoryHost();
  const posted: Record<string, unknown>[] = [];
  const stops: AppStopReason[] = [];
  const broker = createBroker({
    host,
    launch: { ref: REF, digest: "d", version: "1.0.0", title: "Chess", permissions: ["chat"], entry: "<p>app</p>", chat: { linkId: "link-1", name: "Ana" }, ...launch },
    view: { theme: () => "dark", locale: () => "en" },
    post: (message) => posted.push(message as Record<string, unknown>),
    stopped: (reason) => stops.push(reason),
  });
  let next = 1;
  const send = (type: string, args: unknown[] = []) => {
    const id = next++;
    broker.message({ id, type, args });
    return id;
  };
  /** Waits on real timers: `vi.waitFor` would advance the faked clocks at each check, and the windows with them. */
  const answer = async (id: number) => {
    for (let turn = 0; turn < 500 && !posted.some((p) => p.id === id); turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    const message = posted.find((p) => p.id === id);
    if (!message) throw new Error(`no answer to ${id}`);
    return message.ok === true ? "ok" : String(message.error);
  };
  const ask = (type: string, args: unknown[] = []) => answer(send(type, args));
  broker.load();
  broker.message({ id: 0, type: "writing", args: [] });
  broker.load();
  return { host, stops, broker, send, answer, ask };
}

/** An app that answers the watchdog once a second and calls `storage.get` every 10 s, for `seconds`. */
async function idle(app: ReturnType<typeof setup>, seconds: number) {
  const answers: string[] = [];
  for (let s = 1; s <= seconds && app.broker.phase !== "stopped"; s++) {
    vi.advanceTimersByTime(1_000);
    app.broker.message({ pong: s });
    if (s % 10 === 0) answers.push(await app.ask("storage.get", ["k"]));
  }
  return answers;
}

describe("a running app after the device clock is set back or forward", () => {
  it("clock steady: an app that answers the watchdog runs 10 minutes, every call answered", async () => {
    const app = setup();
    expect(await idle(app, 600)).toEqual(Array(60).fill("ok"));
    expect(app.stops).toEqual([]);
    expect(app.broker.phase).toBe("running");
  });

  it("clock set back an hour: the same app runs 10 more minutes, every call answered, never stopped", async () => {
    const app = setup();
    await idle(app, 30);
    setClock(-HOUR);
    // Before, the calls counted before the step stayed in the one-second window until the clock caught up: from
    // the fifth call on every one was too-fast, and the app was stopped (`protocol`) once 500 pongs had piled up.
    expect(await idle(app, 600)).toEqual(Array(60).fill("ok"));
    expect(app.stops).toEqual([]);
    expect(app.broker.phase).toBe("running");
  });

  it("the file budget: a 16 MiB read holds the next one for a second, not for as long as the clock went back", async () => {
    const app = setup();
    app.host.files.set(REF, new Map([["big.bin", new Uint8Array(MINI_APP_LIMITS.fileBytesPerSecond)], ["small.bin", new Uint8Array(1024)]]));
    vi.advanceTimersByTime(1_001);
    expect(await app.ask("file", ["big.bin"])).toBe("ok");
    // Within the same second the budget still holds.
    expect(await app.ask("file", ["small.bin"])).toBe("too-fast");
    setClock(-HOUR);
    vi.advanceTimersByTime(5_000);
    expect(await app.ask("file", ["small.bin"])).toBe("ok");
    vi.advanceTimersByTime(60_000);
    expect(await app.ask("file", ["small.bin"])).toBe("ok");
  });

  it("clock set forward an hour: the window keeps its count, no burst over the limit in the same second", async () => {
    const app = setup();
    vi.advanceTimersByTime(1_001);
    const first = Array.from({ length: MINI_APP_LIMITS.requestsPerSecond + 5 }, () => app.send("storage.get", ["k"]));
    const answers = await Promise.all(first.map(app.answer));
    expect(answers.filter((a) => a === "ok")).toHaveLength(MINI_APP_LIMITS.requestsPerSecond);
    setClock(HOUR);
    const after = await Promise.all(Array.from({ length: 5 }, () => app.send("storage.get", ["k"])).map(app.answer));
    expect(after).toEqual(Array(5).fill("too-fast"));
    vi.advanceTimersByTime(1_000);
    expect(await app.ask("storage.get", ["k"])).toBe("ok");
    expect(app.stops).toEqual([]);
  });

  it("files.pick after a cancel waits PICK_AFTER_CANCEL_MS of time passed, whatever the clock says", async () => {
    const app = setup({ permissions: ["files"] });
    expect(await app.ask("files.pick")).toBe("cancelled");
    setClock(-HOUR);
    expect(await app.ask("files.pick")).toBe("too-fast");
    vi.advanceTimersByTime(PICK_AFTER_CANCEL_MS);
    expect(await app.ask("files.pick")).toBe("cancelled");
    expect(app.host.calls.filter((c) => c.op === "files.pick")).toHaveLength(2);
  });
});

const text: PickSheetText = {
  ask: (app, folder) => `${app} asks to read ${folder ? "a folder" : "files"}`,
  choose: (folder) => (folder ? "Choose a folder" : "Choose files"),
  note: (app) => `Nothing is copied: ${app} reads what you pick.`,
  cancel: "Cancel",
  askAgain: (app, name) => `${app} asks to read ${name} again`,
  allow: "Allow",
  notNow: "Not now",
};

describe("the linked-files hosts' pause after a cancelled pick, with the clock set back", () => {
  it("web: the next pick waits PICK_AFTER_CANCEL_MS, not an hour more", async () => {
    let asked = 0;
    const host = webLinkedFiles({ text: () => text, ask: async () => { asked++; return null; } });
    const pick = () => host.pick(REF, "Chess", { folder: false, accept: [] });
    await expect(pick()).rejects.toThrow(/^cancelled: /);
    setClock(-HOUR);
    await expect(pick()).rejects.toThrow(/^too-fast: /);
    vi.advanceTimersByTime(PICK_AFTER_CANCEL_MS);
    await expect(pick()).rejects.toThrow(/^cancelled: /);
    expect(asked).toBe(2);
  });

  it("Desktop: the next pick waits PICK_AFTER_CANCEL_MS, not an hour more", async () => {
    let dialogs = 0;
    const invoke = async <T,>(command: string): Promise<T> => {
      if (command === "linked_files_pick") dialogs++;
      throw "cancelled: Nothing was picked";
    };
    const host = desktopLinkedFiles(invoke, () => "ghostly", () => text, { ask: (_app, _folder, open) => open() });
    const pick = () => host.pick(REF, "Chess", { folder: false, accept: [] });
    await expect(pick()).rejects.toThrow(/^cancelled: /);
    setClock(-HOUR);
    await expect(pick()).rejects.toThrow(/^too-fast: /);
    vi.advanceTimersByTime(PICK_AFTER_CANCEL_MS);
    await expect(pick()).rejects.toThrow(/^cancelled: /);
    expect(dialogs).toBe(2);
  });
});
