import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryHost } from "../../lib/apps/memoryHost";
import { CHAT_CLOSED, stopAppsIn, stopRunningApps } from "../../lib/apps/open";
import { chatApp, registerAppSlot } from "../../lib/apps/running";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppEntry } from "../../lib/platform";

// covers: apps.view chat.paired.block

// The contact blocked (the session sync's `stopAppsIn`): the web's apps with them stop, in the chat's panel whatever
// the app's view; an app with another contact, or alone, goes on. An app opened in a chat always runs in its panel.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
const stopped: string[] = [];
vi.mock("../../lib/apps/broker", async (actual) => ({
  ...(await actual<typeof import("../../lib/apps/broker")>()),
  startApp: ({ container, launch, onStop }: { container: HTMLElement; launch: { title: string; chat: { linkId: string } | null }; onStop?: (reason: string) => void }) => {
    const frame = document.createElement("iframe");
    container.appendChild(frame);
    let done = false;
    const stop = () => { if (done) return; done = true; frame.remove(); stopped.push(`${launch.title} ${launch.chat?.linkId ?? "alone"}`); onStop?.("stopped"); };
    return { frame, phase: "running", stop };
  },
}));

const entry = (ref: string, title: string, view: "chat" | "full"): AppEntry => ({ ref, digest: "d", version: "1.0.0", title, permissions: ["chat"], view, entry: "<p>app</p>" });
const APPS: Record<string, AppEntry> = { "k/notes": entry("k/notes", "Notes", "chat"), "k/cinema": entry("k/cinema", "Cinema", "full") };
/** Set: the next entry read waits until it is called (its files downloading). */
let hold: Promise<void> | null = null;
const open = webOpener({
  apps: () => { const host = memoryHost("ghostly-app://localhost/", "ghostly-app://localhost/"); host.entry = async (ref) => { await hold; return APPS[ref]!; }; return host; },
  nameIn: () => "Bob", closeLabel: () => "Close",
});
const slot = (name: string) => ({ box: document.createElement("div"), sessionId: name, contact: { name, named: true } });

beforeEach(() => {
  stopped.length = 0;
  hold = null;
  registerAppSlot("link-bob", slot("Bob"));
  registerAppSlot("link-eve", slot("Eve"));
});
afterEach(() => {
  stopRunningApps();
  registerAppSlot("link-bob", null);
  registerAppSlot("link-eve", null);
  document.querySelectorAll("[data-place=alone]").forEach((node) => node.remove());
});

describe("a blocked contact's apps on the web", () => {
  it("in the chat's panel: it stops, and another chat's app goes on", async () => {
    await open("k/notes", "link-bob");
    await open("k/notes", "link-eve");
    stopAppsIn("link-bob");
    expect(stopped).toEqual(["Notes link-bob"]);
    expect(chatApp("link-bob")).toBeUndefined();
    expect(chatApp("link-eve")?.ref).toBe("k/notes");
  });

  it("a full-view app in their chat's panel: it stops, and one alone goes on", async () => {
    await open("k/cinema", "link-bob");
    await open("k/cinema", null);
    stopAppsIn("link-bob");
    expect(stopped).toEqual(["Cinema link-bob"]);
  });

  it("an open on its way in their chat when they are blocked never starts; one in another chat does", async () => {
    let release = () => {};
    hold = new Promise<void>((resolve) => { release = resolve; });
    const bob = open("k/notes", "link-bob");
    const eve = open("k/notes", "link-eve");
    stopAppsIn("link-bob");
    release();
    await expect(bob).rejects.toThrow(CHAT_CLOSED);
    await eve;
    expect(chatApp("link-bob")).toBeUndefined();
    expect(chatApp("link-eve")?.ref).toBe("k/notes");
  });
});
