import { screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.built-in

/*
 * The chat's Apps hands its place to the PLS Escrow Studio, whose code loads on its first open (a network fetch on the
 * web). While it loads, nothing of the studio is open yet: Back then closes Apps and stays on the chat, as it did when
 * the list stayed open under the studio, and never leaves the chat.
 */

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
// The studio's code arrives 400 ms after it is asked for, as over a slow link.
vi.mock("../../miniapps/PlsEscrowStudioHost", async (original) => {
  await new Promise((resolve) => setTimeout(resolve, 400));
  return original();
});

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.on("appList", () => []).on("appStoreList", () => []).on("appCheckUpdates", () => []).on("appBuiltIns", () => []);
  fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", profile: "paired-chat/1" })] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  forgetAppsAvailable();
  forgetInstalledApps();
});

/** Waits for a traversal's popstate, or for none. */
const settled = () => new Promise<void>((resolve) => { const done = () => { removeEventListener("popstate", done); resolve(); }; addEventListener("popstate", done); setTimeout(done, 200); });

describe("the chat's Apps, Back while the studio's code loads", () => {
  it("closes Apps and stays on the chat", async () => {
    history.pushState(null, "", "#/before");
    history.pushState(null, "", "#/chat");
    const closed = vi.fn();
    function Chat() {
      const [open, setOpen] = useState(true);
      return open ? <ChatAppsDialog linkId="link-1" name="Ana" onClose={() => { closed(); setOpen(false); }} /> : <p data-testid="chat-page" />;
    }
    const { user } = renderApp(<Chat />);
    await screen.findByTestId("chat-apps");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await user.click(screen.getByTestId("chat-studio-pls-escrow-open"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("pls-escrow-studio-backdrop")).not.toBeInTheDocument();
    const pop = settled();
    history.back();
    await pop;
    await settled();
    await waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(location.hash).toBe("#/chat");
    expect(screen.getByTestId("chat-page")).toBeInTheDocument();
  });
});
