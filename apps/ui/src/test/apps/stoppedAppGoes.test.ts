import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryHost } from "../../lib/apps/memoryHost";
import { appsRunning, stopAppsIn, stopRunningApps, stopTakenDown } from "../../lib/apps/open";
import { chatApp, registerAppSlot, setChatApp } from "../../lib/apps/running";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppEntry } from "../../lib/platform";

// covers: apps.view chat.paired.block

// An app that stopped on its own (the watchdog) keeps its place, saying why, until the person closes it. Its app
// uninstalled, its contact blocked or the profile locked closes that place as it closes a running app: it stayed, with an
// Open again that then failed.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
/** Each app started, to stop it as the watchdog does. */
const apps: { stop: (reason: string) => void }[] = [];
vi.mock("../../lib/apps/broker", async (actual) => ({
  ...(await actual<typeof import("../../lib/apps/broker")>()),
  startApp: ({ container, onStop }: { container: HTMLElement; onStop?: (reason: string) => void }) => {
    const frame = document.createElement("iframe");
    container.appendChild(frame);
    let done = false;
    const stop = (reason = "stopped") => { if (done) return; done = true; frame.remove(); onStop?.(reason); };
    apps.push({ stop });
    return { frame, phase: "running", stop: () => stop() };
  },
}));

const REF = "k/notes";
const ENTRY: AppEntry = { ref: REF, digest: "d", version: "1.0.0", title: "Notes", permissions: ["chat"], view: "chat", entry: "<p>app</p>" };
const open = webOpener({
  apps: () => { const host = memoryHost("ghostly-app://localhost/", "ghostly-app://localhost/"); host.entry = async () => ENTRY; return host; },
  nameIn: () => "Bob", closeLabel: () => "Close", openAgainLabel: () => "Open again",
});
const slot = (name: string) => ({ box: document.createElement("div"), sessionId: name, contact: { name, named: true } });
const last = () => apps[apps.length - 1]!;
const overlay = () => document.querySelector<HTMLElement>("[data-place=alone]");

/** Opens Notes where asked and lets the watchdog stop it: its place stays, saying so. */
async function stoppedIn(linkId: string | null) {
  await open(REF, linkId);
  last().stop("unresponsive");
  if (linkId) expect(chatApp(linkId)?.stopped).toEqual({ why: "unresponsive" });
  else expect(overlay()?.querySelector("[data-testid=mini-app-open-again]")).not.toBeNull();
}

beforeEach(() => {
  apps.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  registerAppSlot("link-bob", slot("Bob"));
  registerAppSlot("link-eve", slot("Eve"));
});
afterEach(() => {
  stopRunningApps();
  registerAppSlot("link-bob", null);
  registerAppSlot("link-eve", null);
  document.querySelectorAll("[data-place=alone]").forEach((node) => node.remove());
  vi.restoreAllMocks();
});

describe("a stopped app's place on the web", () => {
  it("in a chat: its contact blocked closes it; another chat's stays", async () => {
    await stoppedIn("link-bob");
    await stoppedIn("link-eve");
    stopAppsIn("link-bob");
    expect(chatApp("link-bob")).toBeUndefined();
    expect(chatApp("link-eve")?.stopped).toEqual({ why: "unresponsive" });
  });

  it("in a chat: the app uninstalled closes it", async () => {
    await stoppedIn("link-bob");
    stopTakenDown([]);
    expect(chatApp("link-bob")).toBeUndefined();
  });

  it("in a chat: the profile locking closes it", async () => {
    await stoppedIn("link-bob");
    stopRunningApps();
    expect(chatApp("link-bob")).toBeUndefined();
  });

  it("alone: the app uninstalled closes it, and so does the profile locking", async () => {
    await stoppedIn(null);
    stopTakenDown([]);
    expect(overlay()).toBeNull();

    await stoppedIn(null);
    stopRunningApps();
    expect(overlay()).toBeNull();
  });

  it("found revoked once stopped: it stays, saying why it stopped", async () => {
    await stoppedIn("link-bob");
    await stoppedIn(null);
    stopTakenDown([{ ref: REF, digest: "d", run: { status: "revoked" } }]);
    expect(chatApp("link-bob")?.stopped).toEqual({ why: "unresponsive" });
    expect(overlay()?.querySelector("[data-testid=mini-app-open-again]")).not.toBeNull();
  });

  it("closed by the person, or opened again, it is no longer counted as running", async () => {
    await stoppedIn("link-bob");
    setChatApp("link-bob", null);
    expect(appsRunning()).toBe(false);

    await stoppedIn(null);
    overlay()!.querySelector<HTMLButtonElement>("button")!.click();
    expect(overlay()).toBeNull();
    expect(appsRunning()).toBe(false);

    await stoppedIn("link-bob");
    await open(REF, "link-bob", { again: chatApp("link-bob")!.running });
    expect(chatApp("link-bob")?.stopped).toBeUndefined();
    last().stop("stopped");
    expect(appsRunning()).toBe(false);
  });
});
