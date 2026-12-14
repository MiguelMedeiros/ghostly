import "fake-indexeddb/auto";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appCardId, type AppCard } from "@ghostly/core";
import type { AppPreview, BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { AppCardView } from "../../components/apps/AppCardView";
import { ChatAppPanel } from "../../components/apps/ChatAppPanel";
import type { RunningApp } from "../../lib/apps/broker";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { CHAT_CLOSED, setAppOpener, type AppOpener } from "../../lib/apps/open";
import { requestOpenInChat, setChatApp, takeOpenRequest } from "../../lib/apps/running";
import { saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { hideApps, showApps } from "./showApps";

// covers: apps.chat.card chat.paired.block

/*
 * A blocked contact's app frames are dropped (the engine's `blockedChat`): an app opened with them would wait for them
 * for good, its panel saying "Connected", and each Open sent them another card. So a blocked contact's chat says why
 * apps don't work with them, and + → Apps and their cards open nothing. An app running with them stops at the block
 * (appsBlockedElsewhere.test.ts).
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const PEER = "peer".padEnd(52, "p");
const chess = (): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: "1.2.0",
  sequence: 7, digest: "d", permissions: ["chat"], view: "chat", from: "https://raw.githubusercontent.com/a/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: false,
});
const SNAKE: BuiltInAppOffer = { ref: `${KEY}/snake`, publisher: KEY, name: "snake", fingerprint: "yz7m oxuc bd4u 8aqt", digest: "e",
  url: "https://raw.githubusercontent.com/a/snake/HEAD/app.ghostlyapp", title: "Snake", tagline: "Eat, grow." };
const CARD: AppCard = { kind: "app", id: appCardId(REF), ref: REF, digest: "d", sequence: 7, title: "Chess", version: "1.2.0", url: chess().from, opened: true };
const LIVE = { profile: "paired-chat/1", pairing: { status: "ready" }, dataLink: "open", sessionOffers: { mine: ["apps/1"], peer: ["apps/1"] } };
const REMOVED: InstalledAppView["run"] = { status: "removed", by: [{ store: "k", name: "Ghostly", reason: "Sends your moves to a server", at: 1 }] };
const PREVIEW: AppPreview = {
  digest: "d", ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: CARD.url!, icon: null, install: "new", asks: ["chat"],
  run: { status: "ok" }, listedBy: [], unknownPublisher: true, stage: "d\nscreen",
  manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess",
    entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
};
const BLOCKED_LINE = "You blocked ⁨Ana⁩. Unblock them to use apps together";
let opened: ReturnType<typeof vi.fn<AppOpener>>;

beforeEach(() => {
  localStorage.clear();
  forgetAppsAvailable();
  forgetInstalledApps();
  showApps();
  opened = vi.fn<AppOpener>(async () => {});
  setAppOpener(opened);
  fakeEngine.on("appList", () => [chess()]).on("appBuiltIns", () => []).on("appStoreList", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  takeOpenRequest("link-1");
  setChatApp("link-1", null);
  setAppOpener(null);
  hideApps();
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.restoreAllMocks();
});

function openChat(blocked: boolean) {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1 });
  const view = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
  view.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("setContactBlocked", () => undefined).on("sendMessage", () => ({ error: null }));
  view.engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", ...LIVE, ...(blocked && { blocked: true }) } as never)] });
  return view;
}

describe("Apps in a blocked contact's chat", () => {
  it("+ → Apps says why and opens nothing with them, nor an app that comes with Ghostly", async () => {
    fakeEngine.on("appBuiltIns", () => [SNAKE]);
    const { user } = openChat(true);
    await user.click(await screen.findByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-apps"));
    const dialog = await screen.findByTestId("chat-apps");
    expect(within(dialog).getByTestId("chat-apps-waiting")).toHaveTextContent(BLOCKED_LINE);
    expect(await within(dialog).findByTestId("chat-app-open")).toBeDisabled();
    expect(await within(dialog).findByTestId("chat-built-in-app-open")).toBeDisabled();
    expect(opened).not.toHaveBeenCalled();
  });

  it("+ → Apps is described by why, so a screen reader opening it hears it before every Open it finds off", async () => {
    const { user } = openChat(true);
    await user.click(await screen.findByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-apps"));
    const dialog = await screen.findByTestId("chat-apps");
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveAccessibleDescription(BLOCKED_LINE);
  });

  it("blocked with an app that comes with Ghostly on its install screen: Allow and open opens nothing with them", async () => {
    const carried: AppPreview = { ...PREVIEW, ref: SNAKE.ref, digest: SNAKE.digest, from: SNAKE.url, carried: true, unknownPublisher: false,
      manifest: { ...PREVIEW.manifest, name: "snake", title: "Snake", tagline: "Eat, grow." } };
    let have = false;
    fakeEngine.on("appList", () => (have ? [{ ...chess(), ref: SNAKE.ref, name: "snake", title: "Snake", digest: SNAKE.digest }] : []))
      .on("appBuiltIns", () => (have ? [] : [SNAKE])).on("appPreview", () => carried)
      .on("appInstall", () => { have = true; return { ...chess(), ref: SNAKE.ref, name: "snake", title: "Snake", digest: SNAKE.digest }; });
    const { user, engine } = openChat(false);
    await user.click(await screen.findByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-apps"));
    await user.click(await screen.findByTestId("chat-built-in-app-open"));
    const confirm = await screen.findByTestId("app-install-confirm");
    act(() => engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", ...LIVE, blocked: true } as never)] }));
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByTestId("app-install")).not.toBeInTheDocument());
    expect(opened).not.toHaveBeenCalled();
    expect(within(screen.getByTestId("chat-apps")).getByTestId("chat-apps-waiting")).toHaveTextContent(BLOCKED_LINE);
  });

  it("an app the Apps page opens in their chat does not open: + → Apps says why", async () => {
    openChat(true);
    await screen.findByTestId("composer-more");
    act(() => requestOpenInChat("link-1", { app: chess() }));
    const dialog = await screen.findByTestId("chat-apps");
    expect(within(dialog).getByTestId("chat-apps-waiting")).toHaveTextContent(BLOCKED_LINE);
    expect(opened).not.toHaveBeenCalled();
  });

  it("their card of an app not installed here says why, and Join is off", async () => {
    fakeEngine.on("appList", () => []);
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] });
    renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    const card = screen.getByTestId("app-card");
    expect(await within(card).findByTestId("app-card-waiting")).toHaveTextContent(BLOCKED_LINE);
    expect(within(card).getByTestId("app-card-install")).toBeDisabled();
  });

  it("their app card says why, with no Open", async () => {
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] });
    renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    const card = screen.getByTestId("app-card");
    await waitFor(() => expect(within(card).getByTestId("app-card-check")).toHaveTextContent("Installed"));
    expect(within(card).getByTestId("app-card-waiting")).toHaveTextContent(BLOCKED_LINE);
    expect(within(card).getByTestId("app-card-open")).toBeDisabled();
  });

  it("their card of an app a store removed: Run anyway is off", async () => {
    fakeEngine.on("appList", () => [{ ...chess(), run: REMOVED }]);
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] });
    renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    const card = screen.getByTestId("app-card");
    expect(await within(card).findByTestId("app-card-run-anyway")).toBeDisabled();
    expect(within(card).getByTestId("app-card-waiting")).toHaveTextContent(BLOCKED_LINE);
  });

  it("blocked with the card's details screen open: its Run anyway opens nothing", async () => {
    fakeEngine.on("appList", () => [{ ...chess(), run: REMOVED }]);
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE } as never)] });
    const { user } = renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    await user.click(await within(screen.getByTestId("app-card")).findByTestId("app-card-run-anyway"));
    const details = await screen.findByTestId("app-details");
    act(() => fakeEngine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] }));
    await user.click(within(details).getByTestId("app-run-anyway"));
    expect(opened).not.toHaveBeenCalled();
  });

  it("a Join pressed before the block: the install ends, and the app does not open with them", async () => {
    let have = false;
    let finish = () => {};
    fakeEngine.on("appList", () => (have ? [chess()] : []));
    fakeEngine.on("appPreview", () => PREVIEW)
      .on("appInstall", () => new Promise<InstalledAppView>((resolve) => { finish = () => { have = true; resolve(chess()); }; }));
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE } as never)] });
    const { user } = renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    await user.click(await within(screen.getByTestId("app-card")).findByTestId("app-card-install"));
    await user.click(await screen.findByTestId("app-install-confirm"));
    act(() => fakeEngine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] }));
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByTestId("app-install")).not.toBeInTheDocument());
    await waitFor(() => expect(within(screen.getByTestId("app-card")).getByTestId("app-card-open")).toBeDisabled());
    expect(opened).not.toHaveBeenCalled();
  });

  // The watchdog's stop leaves its message and Open again in the panel; the block that comes after has no running app
  // there to stop, so Open again would start the app with them again (bug hunt, 2026-11-28).
  it("an app the watchdog stopped: no Open again with them once blocked", async () => {
    const stopped = () => setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "chat", running: { stop: () => {} } as unknown as RunningApp, stopped: { why: "unresponsive" } });
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] });
    stopped();
    const { unmount } = renderApp(<ChatAppPanel linkId="link-1" sessionId="chat-1" contact={{ name: "Ana", named: true }} peerKey="peer" />);
    expect(await screen.findByTestId("mini-app-stopped")).toBeInTheDocument();
    expect(screen.queryByTestId("mini-app-open-again")).toBeNull();
    unmount();

    // Shown before the block, with the focus: it goes at the block.
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE } as never)] });
    stopped();
    renderApp(<ChatAppPanel linkId="link-1" sessionId="chat-1" contact={{ name: "Ana", named: true }} peerKey="peer" />);
    const again = await screen.findByTestId("mini-app-open-again");
    act(() => again.focus());
    act(() => fakeEngine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] }));
    await waitFor(() => expect(screen.queryByTestId("mini-app-open-again")).toBeNull());
    expect(screen.getByTestId("mini-app-stopped")).toBeInTheDocument();
    // Its focus is not dropped to the page with it.
    expect(screen.getByTestId("mini-app")).toHaveFocus();
    expect(opened).not.toHaveBeenCalled();
  });

  // An open on its way at the block never starts (the opener's CHAT_CLOSED): the blocked line already says why, and the
  // chat did not close, so no line says it did; nor after Unblock (bug hunt, 2026-11-28).
  describe("an open on its way when they are blocked", () => {
    let refuse = () => {};
    beforeEach(() => {
      opened = vi.fn<AppOpener>(() => new Promise((_resolve, reject) => { refuse = () => reject(new Error(CHAT_CLOSED)); }));
      setAppOpener(opened);
    });
    const block = (blocked: boolean, peer = "peer") => act(() => fakeEngine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: peer, label: "Ana", ...LIVE, ...(blocked && { blocked: true }) } as never)] }));

    it("their card's Open: no line says the chat closed, before or after Unblock", async () => {
      fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE } as never)] });
      const { user } = renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
      const card = screen.getByTestId("app-card");
      await user.click(await within(card).findByTestId("app-card-open"));
      block(true);
      await act(async () => refuse());
      await waitFor(() => expect(within(card).getByTestId("app-card-open")).not.toHaveAttribute("aria-busy", "true"));
      expect(within(card).getByTestId("app-card-waiting")).toHaveTextContent(BLOCKED_LINE);
      expect(within(card).queryByTestId("app-card-error")).toBeNull();
      block(false);
      await waitFor(() => expect(within(card).getByTestId("app-card-open")).toBeEnabled());
      expect(within(card).queryByTestId("app-card-error")).toBeNull();
    });

    it("+ → Apps: no line says the chat closed under the blocked one", async () => {
      const { user } = openChat(false);
      await user.click(await screen.findByTestId("composer-more"));
      await user.click(await screen.findByTestId("composer-apps"));
      const dialog = await screen.findByTestId("chat-apps");
      await user.click(await within(dialog).findByTestId("chat-app-open"));
      block(true, PEER);
      await act(async () => refuse());
      await waitFor(() => expect(within(dialog).getByTestId("chat-app-open")).not.toHaveAttribute("aria-busy", "true"));
      expect(within(dialog).getByTestId("chat-apps-waiting")).toHaveTextContent(BLOCKED_LINE);
      expect(within(dialog).queryByRole("alert")).toBeNull();
    });

    it("an app the Apps page opens in their chat: + → Apps says only the blocked line", async () => {
      openChat(false);
      await screen.findByTestId("composer-more");
      act(() => requestOpenInChat("link-1", { app: chess() }));
      await waitFor(() => expect(opened).toHaveBeenCalled());
      block(true, PEER);
      await act(async () => refuse());
      const dialog = await screen.findByTestId("chat-apps");
      expect(within(dialog).getByTestId("chat-apps-waiting")).toHaveTextContent(BLOCKED_LINE);
      expect(within(dialog).queryByRole("alert")).toBeNull();
    });

    it("the panel's Open again: no line says the chat closed", async () => {
      fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE } as never)] });
      setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "chat", running: { stop: () => {} } as unknown as RunningApp, stopped: { why: "unresponsive" } });
      const { user } = renderApp(<ChatAppPanel linkId="link-1" sessionId="chat-1" contact={{ name: "Ana", named: true }} peerKey="peer" />);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await user.click(await screen.findByTestId("mini-app-open-again"));
      block(true);
      await act(async () => refuse());
      await waitFor(() => expect(screen.queryByTestId("mini-app-open-again")).toBeNull());
      expect(screen.queryByTestId("mini-app-open-again-error")).toBeNull();
      block(false);
      expect(await screen.findByTestId("mini-app-open-again")).toBeInTheDocument();
      expect(screen.queryByTestId("mini-app-open-again-error")).toBeNull();
    });
  });

  // Its line asked to open it again with no Open again there, and nothing in the panel said the contact was blocked
  // (bug hunt, 2026-11-28).
  it("an app the watchdog stopped, with them blocked: its line says why there is no Open again, until the unblock", async () => {
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE, blocked: true } as never)] });
    setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "chat", running: { stop: () => {} } as unknown as RunningApp, stopped: { why: "unresponsive" } });
    renderApp(<ChatAppPanel linkId="link-1" sessionId="chat-1" contact={{ name: "Ana", named: true }} peerKey="peer" />);
    const line = await screen.findByTestId("mini-app-stopped");
    expect(line).toHaveTextContent("⁨Chess⁩ stopped responding and was closed, so your chats keep working. You blocked ⁨Ana⁩: unblock them to open it again.");
    expect(screen.queryByTestId("mini-app-open-again")).toBeNull();

    act(() => fakeEngine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...LIVE } as never)] }));
    expect(await screen.findByTestId("mini-app-open-again")).toBeInTheDocument();
    expect(line).toHaveTextContent("Open it again, or tell its publisher if it keeps happening.");
    expect(line).not.toHaveTextContent("blocked");
  });

  it("unblocked, + → Apps opens apps with them again", async () => {
    const { user } = openChat(false);
    await user.click(await screen.findByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-apps"));
    const dialog = await screen.findByTestId("chat-apps");
    expect(within(dialog).queryByTestId("chat-apps-waiting")).toBeNull();
    await user.click(await within(dialog).findByTestId("chat-app-open"));
    await waitFor(() => expect(opened).toHaveBeenCalledWith(REF, "link-1", expect.anything()));
  });
});

describe("Apps in a chat stopped on a key change", () => {
  const KEY_CHANGED = "This chat stopped: your contact's key changed.";
  const STOPPED = { ...LIVE, dataLink: "idle", pairing: { status: "error", keyMismatch: true, error: KEY_CHANGED } };
  const stoppedChat = () => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1 });
    const view = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    view.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    view.engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", ...STOPPED } as never)] });
    return view;
  };

  it("an app the Apps page opens in their chat does not open: + → Apps says the key changed, and every Open is off", async () => {
    fakeEngine.on("appBuiltIns", () => [SNAKE]);
    stoppedChat();
    await screen.findByTestId("composer-more");
    act(() => requestOpenInChat("link-1", { app: chess() }));
    const dialog = await screen.findByTestId("chat-apps");
    expect(within(dialog).getByTestId("chat-apps-waiting")).toHaveTextContent(KEY_CHANGED);
    expect(await within(dialog).findByTestId("chat-app-open")).toBeDisabled();
    expect(await within(dialog).findByTestId("chat-built-in-app-open")).toBeDisabled();
    expect(within(dialog).getByTestId("chat-studio-pls-escrow-open")).toBeDisabled();
    expect(opened).not.toHaveBeenCalled();
  });

  it("their app card says the key changed, with Open, Join and Run anyway off", async () => {
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...STOPPED } as never)] });
    const { unmount } = renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    const card = screen.getByTestId("app-card");
    await waitFor(() => expect(within(card).getByTestId("app-card-check")).toHaveTextContent("Installed"));
    expect(within(card).getByTestId("app-card-waiting")).toHaveTextContent(KEY_CHANGED);
    expect(within(card).getByTestId("app-card-open")).toBeDisabled();
    unmount();
    forgetInstalledApps();
    fakeEngine.on("appList", () => [{ ...chess(), run: REMOVED }]);
    const removed = renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    expect(await within(screen.getByTestId("app-card")).findByTestId("app-card-run-anyway")).toBeDisabled();
    removed.unmount();
    forgetInstalledApps();
    fakeEngine.on("appList", () => []);
    renderApp(<AppCardView card={CARD} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
    expect(await within(screen.getByTestId("app-card")).findByTestId("app-card-install")).toBeDisabled();
  });

  it("an app the watchdog stopped: no Open again, and the line says the key changed", async () => {
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", label: "Ana", ...STOPPED } as never)] });
    setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "chat", running: { stop: () => {} } as unknown as RunningApp, stopped: { why: "unresponsive" } });
    renderApp(<ChatAppPanel linkId="link-1" sessionId="chat-1" contact={{ name: "Ana", named: true }} peerKey="peer" />);
    expect(await screen.findByTestId("mini-app-stopped")).toHaveTextContent(KEY_CHANGED);
    expect(screen.queryByTestId("mini-app-open-again")).toBeNull();
  });
});
