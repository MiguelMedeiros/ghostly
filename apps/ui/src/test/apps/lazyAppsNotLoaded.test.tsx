import { act, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appCardId, statusCardText, type AppCard } from "@ghostly/core";
import type { GroupMemberView } from "@ghostly/browser/shared/types";
import type { RunningApp } from "../../lib/apps/broker";

// covers: app.pwa.offline, apps.chat.card, apps.view

/*
 * Apps' parts and a group's Create escrow load on demand. When a part's file cannot be fetched (the connection
 * dropped before its first use, or a deploy replaced the build's files under an open tab), it says so in its own place
 * with Try again, as `lazyPart` does, instead of taking the whole app down to "Something went wrong".
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const PEER = "peer".padEnd(52, "p");
const CARD: AppCard = { kind: "app", id: appCardId(REF), ref: REF, digest: "d", sequence: 7, title: "Chess", version: "1.2.0",
  url: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp", opened: true };
const notLoaded = () => {
  throw new TypeError("Failed to fetch dynamically imported module");
};

async function setupFreshApp() {
  vi.resetModules();
  vi.stubEnv("VITE_APPS_TEST", "1");
  const [{ renderApp }, { ErrorBoundary }, { installFakeEngine, fakeEngine, linkView, groupView, registerDeferredTestPlatformHost }, { loadLocale }, { setAppOpener }, running] =
    await Promise.all([
      import("../render"),
      import("../../components/ErrorBoundary"),
      import("../fakeEngine"),
      import("../../locales"),
      import("../../lib/apps/open"),
      import("../../lib/apps/running"),
    ]);
  await loadLocale("en");
  registerDeferredTestPlatformHost();
  installFakeEngine();
  fakeEngine.appRunner = "/app-frame.html";
  fakeEngine.appRunnerServed = true;
  setAppOpener(vi.fn(async () => {}));
  fakeEngine.on("appList", () => []).on("appBuiltIns", () => []).on("appStoreList", () => []).on("appCheckUpdates", () => []);
  return { renderApp, ErrorBoundary, fakeEngine, linkView, groupView, setChatApp: running.setChatApp };
}

afterEach(() => {
  vi.doUnmock("../../components/apps/ChatAppsDialog");
  vi.doUnmock("../../components/apps/AppCardView");
  vi.doUnmock("../../components/apps/ChatAppPanel");
  vi.doUnmock("../../components/CreateEscrowModal");
  vi.doUnmock("../../components/ActiveEscrowBar");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("Apps and Create escrow parts whose file did not load", () => {
  it("a 1:1 chat's + → Apps says so in a dialog that Escape closes, and the chat stays", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../../components/apps/ChatAppsDialog", notLoaded);

    const { renderApp, ErrorBoundary, linkView } = await setupFreshApp();
    const [{ Chat }, { saveSession }] = await Promise.all([import("../../pages/Chat"), import("../../lib/storage")]);
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1 });
    const { user, engine } = renderApp(
      <ErrorBoundary>
        <Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />
      </ErrorBoundary>,
    );
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    act(() => engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", profile: "paired-chat/1", pairing: { status: "ready" },
      dataLink: "open", sessionOffers: { mine: ["apps/1"], peer: ["apps/1"] } } as never)] }));

    await user.click(await screen.findByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-apps"));

    const dialog = await screen.findByTestId("part-not-loaded-dialog");
    expect(within(dialog).getByTestId("part-not-loaded")).toHaveTextContent("Part of Ghostly did not load.");
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("part-not-loaded-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("composer-more")).toBeInTheDocument();
  });

  it("an app's card in a bubble says so in the bubble, and the chat stays", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../../components/apps/AppCardView", notLoaded);

    const { renderApp, ErrorBoundary, fakeEngine, linkView } = await setupFreshApp();
    const { MessageBubble } = await import("../../components/MessageBubble");
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer", profile: "paired-chat/1" } as never)] });
    renderApp(
      <ErrorBoundary>
        <MessageBubble message={{ id: "m1", text: statusCardText(CARD), card: CARD, sender: "peer", timestamp: 1_700_000_000_000 }}
          peerPubKey="peer" contactName="Ana" linkId="link-1" />
      </ErrorBoundary>,
    );

    const notice = await screen.findByTestId("part-not-loaded");
    expect(notice).toHaveTextContent("Part of Ghostly did not load.");
    expect(within(notice).getByTestId("part-not-loaded-retry")).toBeInTheDocument();
    // Not taken for a broken message from the contact (the bubble's own boundary).
    expect(screen.queryByTestId("message-unshowable")).not.toBeInTheDocument();
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();
  });

  it("an app open beside the chat says so in its panel, keeps its frame's place, and Close stops the app", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../../components/apps/ChatAppPanel", notLoaded);

    const { renderApp, ErrorBoundary, setChatApp } = await setupFreshApp();
    const { ChatAppSlot } = await import("../../components/apps/ChatAppSlot");
    const { user } = renderApp(
      <ErrorBoundary>
        <ChatAppSlot linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey={PEER} />
      </ErrorBoundary>,
    );
    const frame = screen.getByTestId("mini-app-frame");

    const stop = vi.fn(() => setChatApp("link-1", null));
    const running = { frame: document.createElement("iframe"), phase: "running", stop } as unknown as RunningApp;
    act(() => setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "chat", running }));
    // While its file loads, the panel keeps its empty status line before the frame, as with no app.
    expect(frame.previousElementSibling).toHaveAttribute("role", "status");

    const notice = await screen.findByTestId("part-not-loaded");
    expect(notice).toHaveTextContent("Part of Ghostly did not load.");
    expect(screen.getByTestId("mini-app")).toContainElement(notice);
    expect(screen.getByTestId("mini-app-frame")).toBe(frame);
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();

    await user.click(within(notice).getByTestId("part-not-loaded-close"));
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.getByTestId("mini-app")).toHaveAttribute("hidden");
  });

  it("on a phone, the panel's notice over the chat holds the chat out of reach and the focus, and gives both back on Close", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../../components/apps/ChatAppPanel", notLoaded);

    const { renderApp, ErrorBoundary, setChatApp } = await setupFreshApp();
    const [{ ChatAppSlot }, { windowIs }] = await Promise.all([import("../../components/apps/ChatAppSlot"), import("../viewport")]);
    windowIs(true);
    const { user } = renderApp(
      <ErrorBoundary>
        <div className="chat-pane">
          <div className="chat-column"><textarea aria-label="Message" /></div>
          <ChatAppSlot linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey={PEER} />
        </div>
      </ErrorBoundary>,
    );
    const column = document.querySelector<HTMLElement>(".chat-column")!;

    const stop = vi.fn(() => setChatApp("link-1", null));
    const running = { frame: document.createElement("iframe"), phase: "running", stop } as unknown as RunningApp;
    act(() => setChatApp("link-1", { ref: REF, title: "Chess", shown: true, wide: false, view: "chat", running }));

    const notice = await screen.findByTestId("part-not-loaded");
    const panel = screen.getByTestId("mini-app");
    expect(panel).toHaveAttribute("aria-modal", "true");
    expect(column.inert).toBe(true);
    expect(panel).toHaveFocus();
    // Tab and Shift+Tab go round the notice's own buttons, never out to the chat under it.
    await user.tab({ shift: true });
    expect(within(notice).getByTestId("part-not-loaded-close")).toHaveFocus();
    await user.tab();
    expect(within(notice).getByTestId("part-not-loaded-retry")).toHaveFocus();
    await user.tab({ shift: true });
    expect(within(notice).getByTestId("part-not-loaded-close")).toHaveFocus();

    await user.click(within(notice).getByTestId("part-not-loaded-close"));
    expect(stop).toHaveBeenCalledOnce();
    expect(column.inert).toBe(false);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("a group's + → Create escrow says so in a dialog that Close closes, and the group stays", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../../components/CreateEscrowModal", notLoaded);

    const { renderApp, ErrorBoundary, fakeEngine, groupView } = await setupFreshApp();
    const { GroupChat } = await import("../../pages/GroupChat");
    const member = (key: string, me = false): GroupMemberView => ({ key, role: "member", me, online: true, missing: 0 });
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [groupView({ status: "active", epoch: 1,
      members: [member("me".padEnd(52, "y"), true), member("alice".padEnd(52, "y")), member("bob".padEnd(52, "y"))] })] });
    const { user } = renderApp(
      <ErrorBoundary>
        <Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>
      </ErrorBoundary>,
      { route: "/group/group-1" },
    );

    await user.click(await screen.findByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-escrow"));

    const dialog = await screen.findByTestId("part-not-loaded-dialog");
    expect(within(dialog).getByTestId("part-not-loaded")).toHaveTextContent("Part of Ghostly did not load.");
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();

    await user.click(within(dialog).getByTestId("part-not-loaded-close"));
    await waitFor(() => expect(screen.queryByTestId("part-not-loaded-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("composer-more")).toBeInTheDocument();
  });

  it("a chat's escrow bar says so where the bar goes, as soon as the chat shows, and the chat stays", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../../components/ActiveEscrowBar", notLoaded);

    const { renderApp, ErrorBoundary, fakeEngine } = await setupFreshApp();
    const { EscrowBarSlot } = await import("../../components/chat/EscrowBarSlot");
    fakeEngine.setState({ escrows: [{ linkId: "link-1" }] } as never);
    renderApp(
      <ErrorBoundary>
        <textarea aria-label="Message" />
        <EscrowBarSlot linkId="link-1" />
      </ErrorBoundary>,
    );

    const notice = await screen.findByTestId("part-not-loaded");
    expect(notice).toHaveTextContent("Part of Ghostly did not load.");
    expect(within(notice).getByTestId("part-not-loaded-retry")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();
  });
});
