import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatAppResumeSlot, ChatAppSlot } from "../../components/apps/ChatAppSlot";
import { forgetAppsAvailable, useAppsState } from "../../lib/apps/flag";
import {
  CHAT_CLOSED,
  LOCKED,
  forgetLinkedFiles,
  openApp,
  setAppOpener,
  setLinkedFiles,
  stopAppsIn,
  stopRunningApps,
} from "../../lib/apps/open";
import { appSlot, setChatApp, updateChatApp } from "../../lib/apps/running";
import type { RunningApp } from "../../lib/apps/broker";
import { installLazyWebApps } from "../../../../web/src/lazyWebApps";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { translatorFor } from "../../locales";
// covers: apps.view

vi.mock("../../lib/apps/runnerCheck", () => ({
  runnerAvailable: vi.fn(async () => true),
  runnerPolicy: vi.fn(async () => true),
  forgetRunnerCheck: () => {},
  isRunnerPolicy: () => true,
}));

const REF = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo/chess";

describe("lazy Mini-Apps UI and web runtime wiring", () => {
  beforeEach(() => {
    forgetAppsAvailable();
    vi.stubEnv("VITE_APPS_TEST", "1");
    fakeEngine.appRunner = "/app-frame.html";
  });

  afterEach(() => {
    setChatApp("link-1", null);
    setAppOpener(null);
    setLinkedFiles(null);
    forgetAppsAvailable();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("hands focus to Back to <App> on the very first Back in a page load", async () => {
    renderApp(
      <div className="chat-pane">
        <div className="chat-column">
          <button type="button" data-testid="app-opener">Open</button>
          <ChatAppResumeSlot linkId="link-1" />
          <textarea aria-label="Message" />
        </div>
        <ChatAppSlot linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey={"peer".padEnd(52, "p")} />
      </div>,
    );

    const opener = screen.getByTestId("app-opener");
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const running = { frame: document.createElement("iframe"), phase: "running", stop: () => setChatApp("link-1", null) } as unknown as RunningApp;
    act(() => setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "full", running }));

    const back = await screen.findByTestId("mini-app-back");
    expect(document.activeElement).toBe(back);

    act(() => updateChatApp("link-1", { shown: false }));
    const resume = await screen.findByTestId("mini-app-resume");
    expect(document.activeElement).toBe(resume);
  });

  it("registers web opener and linkedFiles synchronously for useAppsState while enforcing lock and chat-deletion guards across chunk load", async () => {
    installLazyWebApps(() => translatorFor("en"));

    function StateProbe() {
      return <span data-testid="apps-state">{useAppsState()}</span>;
    }
    renderApp(<StateProbe />);
    expect(await screen.findByTestId("apps-state")).toHaveTextContent("on");

    // Profile locks while the first open awaits the runtime chunk -> aborts with LOCKED.
    const lockedOpen = openApp(REF, "link-1");
    stopRunningApps();
    await expect(lockedOpen).rejects.toThrow(LOCKED);

    // Re-install fresh lazy wrapper to verify chat deletion while loading -> aborts with CHAT_CLOSED.
    installLazyWebApps(() => translatorFor("en"));
    const deletedOpen = openApp(REF, "link-1");
    stopAppsIn("link-1");
    await expect(deletedOpen).rejects.toThrow(CHAT_CLOSED);

    // Forgetting linked files on uninstall resolves cleanly through the lazy LinkedFilesHost.
    await expect(forgetLinkedFiles(REF)).resolves.toBeUndefined();
  });

  it("keeps the mini-app-frame slot element stable in the DOM when ChatAppPanelChrome loads on demand", async () => {
    renderApp(
      <div className="chat-pane">
        <div className="chat-column">
          <ChatAppResumeSlot linkId="link-1" />
          <textarea aria-label="Message" />
        </div>
        <ChatAppSlot linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey={"peer".padEnd(52, "p")} />
      </div>,
    );

    const frameBefore = screen.getByTestId("mini-app-frame");
    expect(appSlot("link-1")).toBe(frameBefore);
    expect(screen.getByTestId("mini-app")).toHaveAttribute("hidden");

    const iframe = document.createElement("iframe");
    frameBefore.appendChild(iframe);
    const running = { frame: iframe, phase: "running", stop: () => setChatApp("link-1", null) } as unknown as RunningApp;

    act(() => setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "chat", running }));
    expect(await screen.findByTestId("mini-app-title")).toHaveTextContent("Chess");
    expect(screen.getByTestId("mini-app-frame")).toBe(frameBefore);
    expect(frameBefore.firstChild).toBe(iframe);

    act(() => updateChatApp("link-1", { shown: false }));
    expect(await screen.findByTestId("mini-app-resume")).toBeInTheDocument();
    expect(screen.getByTestId("mini-app-frame")).toBe(frameBefore);
  });
});
