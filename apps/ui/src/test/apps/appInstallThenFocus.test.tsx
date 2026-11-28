import { act, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appCardId, type AppCard } from "@ghostly/core";
import type { AppPreview, BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { AddAppDialog } from "../../components/apps/AddAppDialog";
import { AppCardView } from "../../components/apps/AppCardView";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.chat.card, apps.built-in, apps.page

/*
 * The install screen opened from a button that installing takes away (a card's Join, the chat's Apps' Open of an app that
 * comes with Ghostly): the installed app's Open takes that button's place, and the screen closed gave the focus back to
 * nothing. When the app then failed to open, the focus was on the page, not on the card or the list. And Add's own
 * screen stayed open under the install screen it turned into, unseen: Back went to it as well, and closed the install
 * screen while it installed.
 */

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
const CARD: AppCard = { kind: "app", id: appCardId(REF), ref: REF, digest: DIGEST, sequence: 7, title: "Chess", version: "1.2.0", url: URL_, opened: true };

const installed = (): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: "1.2.0",
  sequence: 7, digest: DIGEST, permissions: ["chat"], view: "chat", from: URL_, icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: false,
});
const preview = (carried: boolean): AppPreview => ({
  digest: DIGEST, ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: URL_, icon: null, install: "new", asks: ["chat"], ...(carried && { carried }),
  run: { status: "ok" }, listedBy: [], unknownPublisher: false, stage: "screen",
  manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess",
    entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
});
const offer: BuiltInAppOffer = { ref: REF, publisher: KEY, name: "chess", fingerprint: "yz7m oxuc bd4u 8aqt", digest: DIGEST, url: URL_, title: "Chess", tagline: "Play chess" };

let have: boolean;
beforeEach(() => {
  have = false;
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  fakeEngine.on("appList", () => (have ? [installed()] : [])).on("appStoreList", () => []).on("appCheckUpdates", () => [])
    .on("appBuiltIns", () => (have ? [] : [offer])).on("sendMessage", () => ({ error: null }));
  fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", profile: "paired-chat/1" })] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
  forgetAppsAvailable();
  forgetInstalledApps();
});

/** Waits for a traversal's popstate, or for none. */
const settled = () => new Promise<void>((resolve) => { const done = () => { removeEventListener("popstate", done); resolve(); }; addEventListener("popstate", done); setTimeout(done, 200); });

describe("installed from a button that installing takes away, and the app then fails to open", () => {
  it("a card's Join: the focus goes to the card's Open, not to the page", async () => {
    setAppOpener(vi.fn(async () => { throw new Error("needs-files: This app's files are not on this device yet"); }));
    fakeEngine.on("appPreview", () => preview(false)).on("appInstall", () => { have = true; return installed(); });
    const { user } = renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    await user.click(await screen.findByTestId("app-card-install"));
    await user.click(await screen.findByTestId("app-install-confirm"));
    expect(await screen.findByTestId("app-card-error")).toBeInTheDocument();
    expect(screen.queryByTestId("app-install")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("app-card-open")).toBeEnabled());
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByTestId("app-card-open")).toHaveFocus();
    expect(screen.getByTestId("app-card")).toContainElement(document.activeElement as HTMLElement);
  });

  it("the chat's Apps, Allow and open on an app that comes with Ghostly: the focus stays in the list, not on the page", async () => {
    setAppOpener(vi.fn(async () => { throw new Error("needs-files: This app's files are not on this device yet"); }));
    fakeEngine.on("appPreview", () => preview(true)).on("appInstall", () => { have = true; return installed(); });
    const onClose = vi.fn();
    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={onClose} />);
    await user.click(await screen.findByTestId("chat-built-in-app-open"));
    await user.click(await screen.findByTestId("app-install-confirm"));
    expect(await screen.findByTestId("chat-apps-error")).toBeInTheDocument();
    expect(screen.queryByTestId("app-install")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByTestId("chat-apps")).toContainElement(document.activeElement as HTMLElement);
  });

  it("the chat's Apps, Allow and open, the app opens: the list closes as before", async () => {
    setAppOpener(vi.fn(async () => {}));
    fakeEngine.on("appPreview", () => preview(true)).on("appInstall", () => { have = true; return installed(); });
    const onClose = vi.fn();
    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={onClose} />);
    await user.click(await screen.findByTestId("chat-built-in-app-open"));
    await user.click(await screen.findByTestId("app-install-confirm"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe("Add's install screen, while it installs", () => {
  it("Back twice in a row leaves it installing: nothing of Add stays open under it", async () => {
    history.pushState(null, "", "#/apps");
    let finish: () => void = () => {};
    fakeEngine.on("appPreview", () => preview(false))
      .on("appInstall", () => new Promise<InstalledAppView>((resolve) => { finish = () => { have = true; resolve(installed()); }; }));
    const onClose = vi.fn();
    const { user } = renderApp(<AddAppDialog onClose={onClose} onStoreAdded={() => {}} />);
    await user.type(screen.getByTestId("apps-add-url"), "https://github.com/ana/chess");
    await user.click(screen.getByTestId("apps-add-check"));
    const confirm = await screen.findByTestId("app-install-confirm");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await user.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute("aria-busy", "true"));
    // Two Backs faster than the busy screen takes its entry again (Android's back gesture twice): one traversal of two.
    const pop = settled();
    history.go(-2);
    await pop;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("app-install")).toBeInTheDocument();
    await act(async () => { finish(); });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    await settled();
  });

  it("Escape and Cancel close it once, and the focus goes back to what opened Add", async () => {
    fakeEngine.on("appPreview", () => preview(false));
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    const { user, unmount } = renderApp(<AddAppDialog onClose={onClose} onStoreAdded={() => {}} />);
    await user.type(screen.getByTestId("apps-add-url"), "https://github.com/ana/chess");
    await user.click(screen.getByTestId("apps-add-check"));
    const install = await screen.findByTestId("app-install");
    await waitFor(() => expect(install).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});

describe("the chat's Apps, the studio opened from it", () => {
  it("Back once closes the studio and leaves the chat on its own entry: one layer, not two", async () => {
    history.pushState(null, "", "#/chat");
    function Chat() {
      const [open, setOpen] = useState(true);
      return open ? <ChatAppsDialog linkId="link-1" name="Ana" onClose={() => setOpen(false)} /> : <p data-testid="chat-page" />;
    }
    const { user } = renderApp(<Chat />);
    await screen.findByTestId("chat-apps");
    await user.click(screen.getByTestId("chat-studio-pls-escrow-open"));
    await screen.findByTestId("pls-escrow-studio-backdrop");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const pop = settled();
    history.back();
    await pop;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId("chat-page")).toBeInTheDocument();
    // On the chat's own entry, not on one the list left under the studio: the next Back leaves the chat.
    expect((history.state as Record<string, unknown> | null)?.ghostlyLayer ?? 0).toBe(0);
  });
});
