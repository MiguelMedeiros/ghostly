import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { saveSession } from "../../lib/storage";
import { Apps } from "../../pages/Apps";
import { Chat } from "../../pages/Chat";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { hideApps, showApps } from "./showApps";

// covers: apps.pls-escrow-studio

/*
 * The PLS Escrow Studio's code loads on its first open (a network fetch on the web). Opened from the Apps page or the
 * composer's + → Protected Payment, nothing of it is open while it loads: Back then closes the studio still on its way
 * and stays where the person was, as it does from a chat's Apps (studioLoadingBack.test.tsx). It left the Apps page,
 * or the chat.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
// The studio's code arrives 400 ms after it is asked for, as over a slow link. Each test asks for it anew (`resetModules`).
vi.mock("../../miniapps/PlsEscrowStudioHost", async (original) => {
  await new Promise((resolve) => setTimeout(resolve, 400));
  return original();
});

const PEER = "peer".padEnd(52, "p");
const LIVE = { profile: "paired-chat/1", pairing: { status: "ready" }, dataLink: "open", sessionOffers: { mine: ["apps/1"], peer: ["apps/1"] } };

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  forgetAppsAvailable();
  forgetInstalledApps();
  showApps();
  fakeEngine.on("appList", () => []).on("appBuiltIns", () => []).on("appStoreList", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  hideApps();
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.restoreAllMocks();
});

/** Waits for a traversal's popstate, or for none. */
const settled = () => new Promise<void>((resolve) => { const done = () => { removeEventListener("popstate", done); resolve(); }; addEventListener("popstate", done); setTimeout(done, 200); });

describe("Back while the studio's code loads", () => {
  it("from the Apps page, closes the studio and stays on the page", async () => {
    history.pushState(null, "", "#/before");
    history.pushState(null, "", "#/apps");
    const { user } = renderApp(<Apps />);
    await user.click(await screen.findByTestId("studio-app-pls-escrow-open"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("pls-escrow-studio")).not.toBeInTheDocument();
    const pop = settled();
    history.back();
    await pop;
    await settled();
    expect(location.hash).toBe("#/apps");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.queryByTestId("pls-escrow-studio")).not.toBeInTheDocument();
  });

  it("from the composer's + → Protected Payment, closes the studio and stays on the chat", async () => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1 });
    history.pushState(null, "", "#/before");
    history.pushState(null, "", "#/chat");
    const { user, engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", ...LIVE } as never)] });

    await user.click(await screen.findByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-escrow"));
    // The + menu's own entry goes first.
    await settled();
    expect(screen.queryByTestId("pls-escrow-studio")).not.toBeInTheDocument();
    const pop = settled();
    history.back();
    await pop;
    await settled();
    await waitFor(() => expect(location.hash).toBe("#/chat"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.queryByTestId("pls-escrow-studio")).not.toBeInTheDocument();
  });
});
