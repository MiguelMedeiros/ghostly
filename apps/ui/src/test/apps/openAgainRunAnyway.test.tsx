import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatAppPanel } from "../../components/apps/ChatAppPanel";
import type { RunningApp } from "../../lib/apps/broker";
import { memoryHost } from "../../lib/apps/memoryHost";
import { setAppOpener, stopRunningApps, type AppOpener } from "../../lib/apps/open";
import { setChatApp } from "../../lib/apps/running";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppEntry } from "../../lib/platform";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { hideApps, showApps } from "./showApps";

// covers: apps.view apps.chat.card

// Run anyway is the person's choice for one run, after the details screen said who removed that version and why
// (WISP 1200 § Takedowns). Open again under an app the watchdog stopped starts a new run, of whatever version is
// installed by then: it opens as a plain Open, so a version removed now is refused with its store's line and the
// person decides again.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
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
const ENTRY: AppEntry = { ref: REF, digest: "d1", version: "1.0.0", title: "Notes", permissions: ["chat"], view: "chat", entry: "<p>app</p>" };
const LIVE = { profile: "paired-chat/1", pairing: { status: "ready" }, dataLink: "open", sessionOffers: { mine: ["apps/1"], peer: ["apps/1"] } };

beforeEach(() => { apps.length = 0; vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => {
  stopRunningApps();
  setChatApp("link-1", null);
  document.querySelectorAll("[data-place=alone]").forEach((node) => node.remove());
  vi.restoreAllMocks();
});

describe("Open again under an app opened with Run anyway", () => {
  it("alone: the new run asks the engine without Run anyway", async () => {
    const asked: boolean[] = [];
    const open = webOpener({
      apps: () => {
        const host = memoryHost("ghostly-app://localhost/", "ghostly-app://localhost/");
        host.entry = async (_ref, runAnyway) => { asked.push(runAnyway === true); return ENTRY; };
        return host;
      },
      nameIn: () => undefined, closeLabel: () => "Close", openAgainLabel: () => "Open again",
    });
    await open(REF, null, { runAnyway: true });
    apps[apps.length - 1]!.stop("unresponsive");
    document.querySelector<HTMLButtonElement>("[data-testid=mini-app-open-again]")!.click();
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked).toEqual([true, false]);
  });

  it("in a chat: the panel's Open again opens without Run anyway", async () => {
    showApps();
    const opened = vi.fn<AppOpener>(async () => {});
    setAppOpener(opened);
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE } as never)] });
    const running = { stop: () => {} } as unknown as RunningApp;
    setChatApp("link-1", { ref: REF, title: "Notes", shown: true, wide: false, view: "chat", running, runAnyway: true, stopped: { why: "unresponsive" } });
    try {
      const { user } = renderApp(<ChatAppPanel linkId="link-1" sessionId="chat-1" contact={{ name: "Ana", named: true }} peerKey="peer" />);
      await user.click(await screen.findByTestId("mini-app-open-again"));
      await waitFor(() => expect(opened).toHaveBeenCalled());
      expect(opened.mock.calls[0]![2]?.runAnyway).not.toBe(true);
      expect(opened.mock.calls[0]![2]?.again).toBe(running);
    } finally {
      setAppOpener(null);
      hideApps();
    }
  });
});
