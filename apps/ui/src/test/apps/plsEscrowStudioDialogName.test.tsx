// covers: apps.pls-escrow-studio
import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { saveSession } from "../../lib/storage";
import { PlsEscrowStudioHost } from "../../miniapps/PlsEscrowStudioHost";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { Apps } from "../../pages/Apps";
import { Chat } from "../../pages/Chat";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { hideApps, showApps } from "./showApps";

/*
 * The Studio's dialog is named by the heading it shows: "Protected Payment" where it opens (the composer's + item of the
 * same name, the Apps page, a chat's Apps), "PLS Escrow Studio" once Developer tools are on. A screen reader never
 * says one name over another heading.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

await loadStudioLocale("en");

const PEER = "peer".padEnd(52, "p");
const LIVE = { profile: "paired-chat/1", pairing: { status: "ready" }, dataLink: "open", sessionOffers: { mine: ["apps/1"], peer: ["apps/1"] } };

beforeEach(() => {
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

function headingOf(dialog: HTMLElement): string {
  return dialog.querySelector("h2")?.textContent ?? "";
}

describe("PLS Escrow Studio's dialog is named by its visible heading", () => {
  it("opened from the composer's + → Protected Payment, it is Protected Payment, then the Studio in Developer tools", async () => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1 });
    const { user, engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", ...LIVE } as never)] });

    await user.click(await screen.findByTestId("composer-more"));
    const item = await screen.findByTestId("composer-escrow");
    expect(item).toHaveTextContent("Protected Payment");
    await user.click(item);

    const dialog = await screen.findByRole("dialog", { name: "Protected Payment" });
    expect(headingOf(dialog)).toBe("Protected Payment");

    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(screen.getByRole("dialog", { name: "PLS Escrow Studio" })).toBe(dialog);
    expect(headingOf(dialog)).toBe("PLS Escrow Studio");

    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(screen.getByRole("dialog", { name: "Protected Payment" })).toBe(dialog);
  });

  it("opened from the Apps page, it is Protected Payment", async () => {
    const { user } = renderApp(<Apps />);
    await user.click(await screen.findByTestId("studio-app-pls-escrow-open"));
    await screen.findByTestId("pls-escrow-studio");
    const dialog = screen.getByRole("dialog", { name: "Protected Payment" });
    expect(headingOf(dialog)).toBe("Protected Payment");
  });

  it("opened from a chat's Apps, it is Protected Payment", async () => {
    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
    await user.click(await screen.findByTestId("chat-studio-pls-escrow-open"));
    await screen.findByTestId("pls-escrow-studio");
    const dialog = screen.getByRole("dialog", { name: "Protected Payment" });
    expect(headingOf(dialog)).toBe("Protected Payment");
  });

  it("opened on a Developer tools tab, it is PLS Escrow Studio", async () => {
    renderApp(<PlsEscrowStudioHost initialTab="market" onClose={() => {}} />);
    await screen.findByTestId("pls-escrow-studio");
    const dialog = screen.getByRole("dialog", { name: "PLS Escrow Studio" });
    expect(headingOf(dialog)).toBe("PLS Escrow Studio");
    expect(dialog).not.toHaveAttribute("aria-label");
  });
});
