import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkView } from "@ghostly/browser/shared/types";
import { ChatAppPanel, ChatAppResume } from "../../components/apps/ChatAppPanel";
import { AddAppDialog } from "../../components/apps/AddAppDialog";
import { Apps } from "../../pages/Apps";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { setAppOpener } from "../../lib/apps/open";
import type { AppOpener } from "../../lib/apps/open";
import { appWithContact, chatApp, chatAppOver, requestOpenInChat, takeOpenRequest, updateChatApp, useChatAppCovers } from "../../lib/apps/running";
import { saveSession } from "../../lib/storage";
import { translatorFor } from "../../locales";
import type { ChatSession } from "../../lib/types";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { Route, Routes, useLocation } from "react-router-dom";
import { webOpener } from "../../lib/apps/webOpener";
import { nameInChat } from "../../lib/apps/nameInChat";
import type { AppsPlatform } from "../../lib/platform";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { windowIs } from "../viewport";
import { PHONE_HEADER_QUERY } from "../../hooks/usePhoneHeader";
import { MOBILE_QUERY } from "../../hooks/useIsMobile";

// covers: apps.view

// The runner's header is answered here, never fetched; the frame is a stand-in (the broker has its own tests).
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
const started: { container: HTMLElement; frame: HTMLIFrameElement; chat: { linkId: string; name?: string } | null; stop: ReturnType<typeof vi.fn> }[] = [];
vi.mock("../../lib/apps/broker", async (actual) => ({
  ...(await actual<typeof import("../../lib/apps/broker")>()),
  startApp: ({ container, launch, onStop }: { container: HTMLElement; launch: { title: string; chat: { linkId: string; name?: string } | null }; onStop?: (reason: string) => void }) => {
    const frame = document.createElement("iframe");
    frame.title = launch.title;
    container.appendChild(frame);
    const stop = vi.fn(() => { frame.remove(); onStop?.("stopped"); });
    started.push({ container, frame, chat: launch.chat, stop });
    return { frame, phase: "running", stop };
  },
}));

const REF = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo/chess";
/** Where the next app opened shows, as its manifest says (absent: in a chat). */
let view: "chat" | "full" | undefined;
const host = {
  runnerUrl: "/app-frame.html",
  entry: async () => ({ ref: REF, version: "1.2.0", title: "Chess", permissions: ["chat"], entry: "<!doctype html>", ...(view && { view }) }),
} as unknown as AppsPlatform;

/** Ana's chat: live over Iroh, or not. */
const ana = (live: boolean): LinkView => linkView({
  id: "link-1", peerPubKeyZ32: "peer", profile: "paired-chat/1", peerNick: "Ana",
  pairing: (live ? { status: "ready", transport: "iroh/1" } : { status: "waiting" }) as LinkView["pairing"],
  dataLink: live ? "open" : "idle", peerOnline: live,
});

let open: AppOpener;
beforeEach(() => {
  started.length = 0;
  view = undefined;
  // As the web app builds it (apps/web/src/main.tsx).
  open = webOpener({ apps: () => host, nameIn: nameInChat, closeLabel: () => "Close" });
});
afterEach(() => {
  document.querySelectorAll("[data-place=alone]").forEach((node) => node.remove());
});

/** The chat page as Chat.tsx lays it out: its column (the resume bar, a button that opens the app, the message field) and the panel. */
function panel(live = true) {
  const view = renderApp(<div className="chat-pane">
    <div className="chat-column">
      <ChatAppResume linkId="link-1" />
      <button type="button" data-testid="opener">Open Chess</button>
      <textarea aria-label="Message" />
    </div>
    <ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey="peer" />
  </div>);
  act(() => fakeEngine.update({ links: [ana(live)] }));
  return view;
}

describe("a mini-app in a chat (WISP 1200 § Per client, web)", () => {
  it("says in its header while it shares a file with the contact (WISP 1200 § A read lane to the contact)", async () => {
    windowIs(false);
    panel();
    await act(() => open(REF, "link-1"));
    const line = within(screen.getByTestId("mini-app")).getByTestId("mini-app-with");
    act(() => updateChatApp("link-1", { serving: true }));
    expect(line).toHaveTextContent("sharing a file with Ana");
    expect(line).toHaveAttribute("data-serving", "true");
    act(() => updateChatApp("link-1", { serving: false }));
    expect(line).toHaveTextContent("with Ana");
    expect(line).not.toHaveAttribute("data-serving");
  });

  it("on a phone after Back, the way back to it still says while it shares a file with the contact", async () => {
    windowIs(true);
    const { user } = panel();
    await act(() => open(REF, "link-1"));
    act(() => updateChatApp("link-1", { serving: true }));
    await user.click(screen.getByTestId("mini-app-back"));
    const resume = screen.getByTestId("mini-app-resume");
    expect(resume).toHaveAttribute("data-serving", "true");
    // A pause before the sharing words (jsdom puts a space between the spans, a browser does not).
    expect(resume).toHaveAccessibleName(/^Back to Chess ?, sharing a file$/);
    // A line of their own under the title: a long title never pushes them out, nor they the app's name.
    expect(within(resume).getByTestId("mini-app-resume-sharing")).toHaveClass("block");
    act(() => updateChatApp("link-1", { serving: false }));
    expect(resume).not.toHaveAttribute("data-serving");
    expect(resume).toHaveAccessibleName("Back to Chess");
    expect(within(resume).queryByTestId("mini-app-resume-sharing")).not.toBeInTheDocument();
  });

  it.each([
    ["ja", " とファイルを共有中"],
    ["zh", "正在与 "],
    ["en", "sharing a file with "],
  ] as const)("in %s, cuts only the contact's name on a narrow line, never the words that say it shares", async (language, words) => {
    windowIs(false);
    renderApp(<ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Bartholomew Montgome", named: true }} peerKey="peer" />, { language });
    act(() => fakeEngine.update({ links: [ana(true)] }));
    await act(() => open(REF, "link-1"));
    act(() => updateChatApp("link-1", { serving: true }));
    const line = within(screen.getByTestId("mini-app")).getByTestId("mini-app-with");
    // The name alone truncates; the translated words around it keep their width.
    const name = within(line).getByTestId("mini-app-with-name");
    expect(name).toHaveTextContent(/^Bartholomew Montgome$/);
    expect(name).toHaveClass("truncate", "min-w-0");
    const kept = [...line.children].filter((node) => node !== name);
    expect(kept.some((node) => node.textContent === words)).toBe(true);
    for (const node of kept) expect(node).toHaveClass("shrink-0");
  });

  it.each([
    ["ja", " に戻る"],
    ["ar", "العودة إلى "],
    ["en", "Back to "],
  ] as const)("in %s on a phone after Back, the way back cuts only the app's title, in its own direction, never the words", async (language, words) => {
    windowIs(true);
    renderApp(<div className="chat-column"><ChatAppResume linkId="link-1" /><ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey="peer" /></div>, { language });
    act(() => fakeEngine.update({ links: [ana(true)] }));
    await act(() => open(REF, "link-1"));
    act(() => updateChatApp("link-1", { shown: false }));
    const resume = screen.getByTestId("mini-app-resume");
    // The title alone truncates, laid out in its own direction (a Latin title in Arabic keeps its first letters);
    // the translated words around it keep their width ("Chess に戻る" would lose "に戻る" after a long title).
    const title = within(resume).getByTestId("mini-app-resume-title");
    expect(title).toHaveTextContent(/^Chess$/);
    expect(title.tagName).toBe("BDI");
    expect(title).toHaveClass("truncate", "min-w-0");
    const line = title.parentElement!;
    expect(line).toHaveClass("flex", "min-w-0", "overflow-hidden", "whitespace-nowrap");
    const kept = [...line.children].filter((node) => node !== title);
    expect(kept.some((node) => node.textContent === words)).toBe(true);
    for (const node of kept) expect(node).toHaveClass("shrink-0");
  });

  it("in pt on a 320 px phone, the words that fill the line stop short of its end: some of the name shows, nothing runs under the buttons", async () => {
    windowIs(true);
    renderApp(<ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey="peer" />, { language: "pt" });
    act(() => fakeEngine.update({ links: [ana(true)] }));
    await act(() => open(REF, "link-1"));
    act(() => updateChatApp("link-1", { serving: true }));
    const line = within(screen.getByTestId("mini-app")).getByTestId("mini-app-with");
    expect(line).toHaveTextContent("compartilhando um arquivo com Ana");
    // The line clips: its words, cut if they must, leave 4ch of it to the name.
    expect(line).toHaveClass("overflow-hidden");
    const name = within(line).getByTestId("mini-app-with-name");
    const words = [...line.children].filter((node) => node !== name);
    for (const node of words) expect(node).toHaveClass("max-w-[calc(100%-4ch)]", "overflow-hidden", "text-ellipsis", "whitespace-pre");
  });

  it("has the chat's look in its header: the app, with the contact, and the chat's connection", async () => {
    windowIs(false);
    panel();
    // Nothing shows before it is opened, but its box is there.
    expect(screen.getByTestId("mini-app")).not.toBeVisible();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    expect(app).toBeVisible();
    expect(app).toHaveAccessibleName("⁨Chess⁩ with ⁨Ana⁩");
    expect(within(app).getByTestId("mini-app-title")).toHaveTextContent("Chess");
    expect(within(app).getByTestId("mini-app-with")).toHaveTextContent("with Ana");
    expect(within(app).getByTestId("mini-app-avatar")).toBeInTheDocument();
    // The same control as the chat's header: live, over Iroh.
    const connection = within(app).getByTestId("app-connection-options");
    expect(connection).toHaveAttribute("data-state", "connected");
    expect(connection).toHaveAttribute("data-transport", "iroh/1");
    // Its own test ids: the chat header's stay the only `connection-options` on the page.
    expect(screen.queryByTestId("connection-options")).not.toBeInTheDocument();
    // The frame runs in the panel's own box.
    expect(started).toHaveLength(1);
    expect(within(app).getByTestId("mini-app-frame")).toContainElement(started[0]!.frame);
  });

  it("says when the contact is not connected", async () => {
    windowIs(false);
    panel(false);
    await act(() => open(REF, "link-1"));
    expect(within(screen.getByTestId("mini-app")).getByTestId("app-connection-options")).toHaveAttribute("data-state", "waiting");
    act(() => fakeEngine.update({ links: [ana(true)] }));
    expect(within(screen.getByTestId("mini-app")).getByTestId("app-connection-options")).toHaveAttribute("data-state", "connected");
  });

  /** A chat not live yet whose contact's app dials, the contact sharing `peerNick`. */
  const notLive = (peerNick: string) => linkView({ id: "link-1", peerPubKeyZ32: "peer", profile: "paired-chat/1", peerNick,
    pairing: { status: "connecting" } as LinkView["pairing"], dataLink: "idle", peerParticipationKey: "saved", liveDialer: "contact" } as Partial<LinkView>);

  it("names the contact in its connection panel as the chat does, a name given on this device first", async () => {
    windowIs(false);
    renderApp(<ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Mom", named: true }} peerKey="peer" />);
    act(() => fakeEngine.update({ links: [notLive("Ana")] }));
    await act(() => open(REF, "link-1"));
    expect(within(screen.getByTestId("mini-app")).getByTestId("connection-not-live")).toHaveTextContent("Mom's app connects to this one");
  });

  it("says your contact in its connection panel when the chat has only the contact's key", async () => {
    windowIs(false);
    renderApp(<ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Contact · abcdef", named: false }} peerKey="peer" />);
    act(() => fakeEngine.update({ links: [notLive("")] }));
    await act(() => open(REF, "link-1"));
    expect(within(screen.getByTestId("mini-app")).getByTestId("connection-not-live")).toHaveTextContent("Your contact's app connects to this one");
  });

  it("on a wide screen sits beside the chat, goes full width and back, and Close stops it", async () => {
    windowIs(false);
    const { user } = panel();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    expect(app).toHaveAttribute("data-place", "beside");
    expect(within(app).queryByTestId("mini-app-back")).not.toBeInTheDocument();
    const wide = within(app).getByTestId("mini-app-wide");
    // Named for what it does next, never a toggle too: "Show the chat, pressed" was said with the chat hidden.
    expect(wide).toHaveAccessibleName("Full width");
    expect(wide).not.toHaveAttribute("aria-pressed");
    await user.click(wide);
    expect(app).toHaveAttribute("data-place", "wide");
    expect(wide).toHaveAccessibleName("Show the chat");
    expect(wide).not.toHaveAttribute("aria-pressed");
    await user.click(wide);
    expect(app).toHaveAttribute("data-place", "beside");
    expect(wide).toHaveAccessibleName("Full width");
    // Layout changes never moved the frame.
    expect(started[0]!.frame.isConnected).toBe(true);

    await user.click(within(app).getByRole("button", { name: "Close" }));
    expect(started[0]!.stop).toHaveBeenCalled();
    expect(chatApp("link-1")).toBeUndefined();
    expect(app).not.toBeVisible();
  });

  it("on a phone covers the chat, and Back keeps it running: the chat brings it back as it was", async () => {
    windowIs(true);
    const { user } = panel();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    expect(app).toHaveAttribute("data-place", "phone");
    expect(within(app).queryByTestId("mini-app-wide")).not.toBeInTheDocument();
    expect(within(app).getByTestId("mini-app-with")).toHaveTextContent("with Ana");
    const frame = started[0]!.frame;

    await user.click(within(app).getByTestId("mini-app-back"));
    expect(app).not.toBeVisible();
    expect(started[0]!.stop).not.toHaveBeenCalled();
    expect(frame.isConnected).toBe(true);
    // Under the chat's header, one tap away.
    const resume = screen.getByTestId("mini-app-resume");
    expect(resume).toHaveTextContent("Back to Chess");
    await user.click(resume);
    expect(app).toBeVisible();
    expect(screen.queryByTestId("mini-app-resume")).not.toBeInTheDocument();

    // Opened again from the chat (its card, or + → Apps): the same app, not a new one.
    await user.click(within(app).getByTestId("mini-app-back"));
    let again: "shown" | "superseded" | void = undefined;
    await act(async () => { again = await open(REF, "link-1"); });
    expect(app).toBeVisible();
    expect(started).toHaveLength(1);
    expect(frame.isConnected).toBe(true);
    // Nothing new started: the contact is not told again.
    expect(again).toBe("shown");
  });

  it("a full-screen app covers the whole chat at every width, with Back to it, and never sits beside it", async () => {
    windowIs(false);
    view = "full";
    const { user } = panel();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    expect(app).toHaveAttribute("data-place", "full");
    expect(app).toHaveAttribute("data-view", "full");
    // The chat's look stays: the contact and the connection.
    expect(within(app).getByTestId("mini-app-with")).toHaveTextContent("with Ana");
    expect(within(app).getByTestId("app-connection-options")).toBeInTheDocument();
    // No way to put it beside the chat; Back has the focus.
    expect(within(app).queryByTestId("mini-app-wide")).not.toBeInTheDocument();
    const back = within(app).getByTestId("mini-app-back");
    expect(back).toHaveFocus();
    expect(chatApp("link-1")?.view).toBe("full");

    // Back: the chat, with the app one tap away and still running.
    await user.click(back);
    expect(app).not.toBeVisible();
    expect(started[0]!.stop).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("mini-app-resume"));
    expect(app).toHaveAttribute("data-place", "full");
    // Escape goes Back too, never closes it.
    await user.keyboard("{Escape}");
    expect(app).not.toBeVisible();
    expect(started[0]!.stop).not.toHaveBeenCalled();
    expect(screen.getByTestId("mini-app-resume")).toHaveFocus();
  });

  it("past a phone's width with no room beside the chat (a tablet held upright), covers the chat with Back to it, as a full-screen app", async () => {
    // The chat's page beside the chat list at 1024 px: 604 px. Beside it, the chat had 244 px, and at 768 px none.
    windowIs(false);
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("chat-pane") ? 604 : 0; });
    try {
      const { user } = panel();
      await act(() => open(REF, "link-1"));
      const app = screen.getByTestId("mini-app");
      expect(app).toHaveAttribute("data-place", "wide");
      expect(chatAppOver("link-1")).toBe(true);
      expect(within(app).queryByTestId("mini-app-wide")).not.toBeInTheDocument();
      const back = within(app).getByTestId("mini-app-back");
      expect(back).toHaveFocus();

      // Back: the chat, with the app one tap away and still running.
      await user.click(back);
      expect(app).not.toBeVisible();
      expect(started[0]!.stop).not.toHaveBeenCalled();
      await user.click(screen.getByTestId("mini-app-resume"));
      expect(app).toBeVisible();
    } finally {
      width.mockRestore();
    }
  });

  it("keeps the focus with the app as its chat's page gets room beside it, or loses it (a tablet turned, a window resized)", async () => {
    windowIs(false);
    let paneWidth = 604;
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("chat-pane") ? paneWidth : 0; });
    const observed: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { observed.push(callback); } observe() {} disconnect() {} });
    const resized = (to: number) => act(() => { paneWidth = to; for (const callback of observed) callback([], {} as ResizeObserver); });
    try {
      const { user } = panel();
      await act(() => open(REF, "link-1"));
      const app = screen.getByTestId("mini-app");
      expect(within(app).getByTestId("mini-app-back")).toHaveFocus();
      // Room beside the chat: Back goes with the focus on it, which stays in the panel (Escape still closes it there).
      resized(1006);
      expect(app).toHaveAttribute("data-place", "beside");
      expect(app).toHaveFocus();
      // Beside it, the person types in the chat; then no room again: the chat goes under the app, and so would the focus.
      await user.click(screen.getByRole("textbox", { name: "Message" }));
      resized(604);
      expect(app).toHaveAttribute("data-place", "wide");
      expect(within(app).getByTestId("mini-app-back")).toHaveFocus();
      // Beside it again with the focus in the chat: it stays there.
      resized(1006);
      await user.click(screen.getByRole("textbox", { name: "Message" }));
      resized(1100);
      expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("widened past a phone's width with still no room beside the chat, keeps Back over it with the focus on it", async () => {
    // A phone-width window made wider (a window resized, a tablet turned): no longer a phone, but the chat's page is
    // 604 px, too narrow beside the app. Back was dropped for one render before the page was measured, the focus went
    // into the panel then, and stayed there when Back came back.
    let phone = true;
    const changes: (() => void)[] = [];
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query === MOBILE_QUERY
      ? ({ ...matchMedia(query), get matches() { return phone; }, addEventListener: (_: string, listener: () => void) => { changes.push(listener); }, removeEventListener: () => {} } as unknown as MediaQueryList)
      : matchMedia(query));
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("chat-pane") ? 604 : 0; });
    try {
      panel();
      await act(() => open(REF, "link-1"));
      const app = screen.getByTestId("mini-app");
      expect(app).toHaveAttribute("data-place", "phone");
      const back = within(app).getByTestId("mini-app-back");
      expect(back).toHaveFocus();
      // Back never left the header on the way: the same button is still there, with the focus.
      const dropped: Node[] = [];
      const watch = new MutationObserver((records) => { for (const record of records) dropped.push(...record.removedNodes); });
      watch.observe(app, { childList: true, subtree: true });
      act(() => { phone = false; for (const change of changes) change(); });
      for (const record of watch.takeRecords()) dropped.push(...record.removedNodes);
      watch.disconnect();
      expect(app).toHaveAttribute("data-place", "wide");
      expect(dropped).not.toContain(back);
      expect(within(app).getByTestId("mini-app-back")).toBe(back);
      expect(back).toHaveFocus();
    } finally {
      width.mockRestore();
    }
  });

  it("widened past a phone's width with room beside the chat, sits beside it with the focus in the panel", async () => {
    let phone = true;
    const changes: (() => void)[] = [];
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query === MOBILE_QUERY
      ? ({ ...matchMedia(query), get matches() { return phone; }, addEventListener: (_: string, listener: () => void) => { changes.push(listener); }, removeEventListener: () => {} } as unknown as MediaQueryList)
      : matchMedia(query));
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("chat-pane") ? 1006 : 0; });
    try {
      panel();
      await act(() => open(REF, "link-1"));
      const app = screen.getByTestId("mini-app");
      expect(within(app).getByTestId("mini-app-back")).toHaveFocus();
      act(() => { phone = false; for (const change of changes) change(); });
      expect(app).toHaveAttribute("data-place", "beside");
      expect(within(app).queryByTestId("mini-app-back")).not.toBeInTheDocument();
      expect(app).toHaveFocus();
    } finally {
      width.mockRestore();
    }
  });

  it("with no room beside the chat, still covers it while the chat is kept loaded off screen: the chat is not drawn again as it goes and comes back", async () => {
    windowIs(false);
    // A chat kept loaded off screen (App's `loaded`) is `display: none`: its page measures 0 px until it shows again.
    let paneWidth = 604;
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("chat-pane") ? paneWidth : 0; });
    const observed: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { observed.push(callback); } observe() {} disconnect() {} });
    const resized = (to: number) => act(() => { paneWidth = to; for (const callback of observed) callback([], {} as ResizeObserver); });
    // What the chat's page reads (Chat.tsx hides its column under the app): each change draws the whole chat again.
    const covers: boolean[] = [];
    function Page() { covers.push(useChatAppCovers("link-1")); return null; }
    try {
      renderApp(<div className="chat-pane">
        <Page />
        <div className="chat-column"><ChatAppResume linkId="link-1" /><textarea aria-label="Message" /></div>
        <ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey="peer" />
      </div>);
      act(() => fakeEngine.update({ links: [ana(true)] }));
      await act(() => open(REF, "link-1"));
      const app = screen.getByTestId("mini-app");
      expect(app).toHaveAttribute("data-place", "wide");
      const drawn = covers.length;

      // Another chat or page opened: this one is hidden, and comes back as it was.
      resized(0);
      expect(app).toHaveAttribute("data-place", "wide");
      resized(604);
      expect(app).toHaveAttribute("data-place", "wide");
      expect(covers.slice(drawn)).toEqual([]);
      // A window made wide enough meanwhile is measured as the chat shows again: the app goes beside it.
      resized(0);
      resized(1100);
      expect(app).toHaveAttribute("data-place", "beside");
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("the chat-pane flex layout lives in index.css so a beside-chat app lays out before lazy panels load", () => {
    const css = readFileSync(join(fileURLToPath(import.meta.url), "../../..", "index.css"), "utf8");
    const rule = /\.chat-pane\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/container:\s*chat-pane\s*\/\s*inline-size/);
  });

  it("opened with the contact's identities open, sits beside a chat with room for it, as when it opened first", async () => {
    // The chat's page at 1366 px beside the chat list: 946 px. With an app beside the chat, the identities lie over it
    // there (contact-panel.css), whichever opened first. Measured with the identities docked while the app was still
    // hidden, the app covered the chat when they opened first, and sat beside it when it did (real Chromium, real CSS).
    windowIs(false);
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("chat-pane") ? 946 : 0; });
    const offset = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("contact-panel") ? 360 : 0; });
    const page = (identities: boolean) => <div className="chat-pane">
      <div className="chat-column"><ChatAppResume linkId="link-1" /><textarea aria-label="Message" /></div>
      <ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "Ana", named: true }} peerKey="peer" />
      {identities && <aside className="contact-panel" />}
    </div>;
    try {
      // The identities first, then the app.
      const view = renderApp(page(true));
      act(() => fakeEngine.update({ links: [ana(true)] }));
      await act(() => open(REF, "link-1"));
      const app = screen.getByTestId("mini-app");
      expect(app).toHaveAttribute("data-place", "beside");
      expect(within(app).queryByTestId("mini-app-back")).not.toBeInTheDocument();
      // Closed and opened again beside it: still beside the chat.
      view.rerender(page(false));
      expect(app).toHaveAttribute("data-place", "beside");
      view.rerender(page(true));
      expect(app).toHaveAttribute("data-place", "beside");
    } finally {
      width.mockRestore();
      offset.mockRestore();
    }
  });

  it("on a phone held upright, its Back, connection and Close are as big to tap as the chat header's (44 px)", async () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query === MOBILE_QUERY || query === PHONE_HEADER_QUERY
      ? ({ ...matchMedia(query), matches: true, addEventListener: () => {}, removeEventListener: () => {} } as MediaQueryList) : matchMedia(query));
    panel();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    expect(within(app).getByTestId("app-connection-options")).toHaveClass("h-[44px]", "w-[44px]");
    expect(within(app).getByTestId("mini-app-close")).toHaveClass("h-[44px]", "w-[44px]");
    // Back as the chat header's Back right under it: 36 px wide only under 340 px (the name keeps its room), its tap
    // still 44 × 44 px there (`.tap-target`).
    const back = within(app).getByTestId("mini-app-back");
    expect(back).toHaveClass("h-[44px]", "w-[44px]", "max-[340px]:w-[36px]", "tap-target");
    expect(back).not.toHaveClass("w-9");
  });

  it("on a phone, its Back, the contact's picture and Close are sized in px, not rem: the title keeps its room at a large text size", async () => {
    // In rem they grew with the browser's text size (88 px at 200 %) and left the 15 px title one letter, "C…"
    // (e2e/web/apps-panel-text-size-phone.spec.ts measures it in Chromium; happy-dom lays nothing out).
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query === MOBILE_QUERY || query === PHONE_HEADER_QUERY
      ? ({ ...matchMedia(query), matches: true, addEventListener: () => {}, removeEventListener: () => {} } as MediaQueryList) : matchMedia(query));
    panel();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    const rem = /^(?:max-\[\d+px\]:)?(?:w|h|size)-(?:9|11)$/;
    for (const id of ["mini-app-back", "mini-app-avatar", "mini-app-close"]) {
      expect([...within(app).getByTestId(id).classList].filter((name) => rem.test(name)), id).toEqual([]);
    }
    expect(within(app).getByTestId("mini-app-avatar")).toHaveClass("w-[36px]", "h-[36px]");
  });

  it("a full-screen app on a phone is as any app there: over the chat, with Back", async () => {
    windowIs(true);
    view = "full";
    panel();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    expect(app).toHaveAttribute("data-place", "phone");
    expect(app).toHaveAttribute("data-view", "full");
    expect(within(app).getByTestId("mini-app-back")).toHaveFocus();
    expect(within(app).queryByTestId("mini-app-wide")).not.toBeInTheDocument();
  });

  it("an app whose manifest names no view is a chat app", async () => {
    windowIs(false);
    panel();
    await act(() => open(REF, "link-1"));
    expect(chatApp("link-1")?.view).toBe("chat");
    expect(screen.getByTestId("mini-app")).toHaveAttribute("data-place", "beside");
  });

  it("stops the app when its chat closes", async () => {
    windowIs(false);
    const { unmount } = panel();
    await act(() => open(REF, "link-1"));
    unmount();
    expect(started[0]!.stop).toHaveBeenCalled();
    expect(chatApp("link-1")).toBeUndefined();
  });

  it("an Open in a chat still on its way when the chat closes starts nothing: never alone over the page the person went to", async () => {
    windowIs(false);
    const { unmount } = panel();
    // Its files fetched again first (a restored profile), on a slow link: the person leaves the chat meanwhile.
    let fetched!: () => void;
    const slow = new Promise<void>((resolve) => { fetched = resolve; });
    const entry = host.entry;
    host.entry = (async (...args: Parameters<AppsPlatform["entry"]>) => { await slow; return entry(...args); }) as AppsPlatform["entry"];
    try {
      const opening = open(REF, "link-1");
      unmount();
      fetched();
      await expect(opening).rejects.toThrow();
      expect(started).toHaveLength(0);
      expect(document.querySelector("[data-testid=mini-app]")).toBeNull();
      expect(chatApp("link-1")).toBeUndefined();
    } finally { host.entry = entry; }
  });

  it("starts with the name the contact was told in that chat, none once the profile stops sharing it, and none alone", async () => {
    windowIs(false);
    panel();
    act(() => fakeEngine.update({ settings: { nick: "Bia" } }));
    await act(() => open(REF, "link-1"));
    expect(started[0]!.chat).toEqual({ linkId: "link-1", name: "Bia" });
    act(() => { chatApp("link-1")!.running.stop(); });
    act(() => fakeEngine.update({ settings: { nick: "Bia", shareProfile: false } }));
    await act(() => open(REF, "link-1"));
    expect(started[1]!.chat?.linkId).toBe("link-1");
    expect(started[1]!.chat?.name).toBeUndefined();
    act(() => fakeEngine.update({ settings: { nick: "Bia" } }));
    await act(() => open(REF, null));
    expect(started[2]!.chat).toBeNull();
  });

  it("opened alone is full screen with its title only", async () => {
    await open(REF, null);
    const app = await waitFor(() => screen.getByTestId("mini-app"));
    expect(app).toHaveAttribute("data-place", "alone");
    expect(within(app).getByTestId("mini-app-title")).toHaveTextContent("Chess");
    expect(within(app).queryByTestId("mini-app-with")).not.toBeInTheDocument();
    expect(within(app).queryByTestId("app-connection-options")).not.toBeInTheDocument();
  });

  it("opened alone keeps its bar below a phone's status bar, so Close can be pressed", async () => {
    await open(REF, null);
    const app = await waitFor(() => screen.getByTestId("mini-app"));
    expect(within(app).getByTestId("mini-app-title").closest(".alone-bar")).not.toBeNull();
    expect(readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8")).toMatch(/\.alone-bar\s*\{[^}]*safe-area-inset-top/);
    expect(within(app).getByRole("button", { name: "Close" }).className).toContain("min-h-11");
  });

  it("opened alone twice before it shows (a double click) starts once, and opens again after Close", async () => {
    view = "full";
    await Promise.all([open(REF, null), open(REF, null)]);
    expect(document.querySelectorAll("[data-place=alone]")).toHaveLength(1);
    expect(started).toHaveLength(1);
    // Already shown: one more Open changes nothing.
    await open(REF, null);
    expect(document.querySelectorAll("[data-place=alone]")).toHaveLength(1);
    expect(started).toHaveLength(1);
    within(screen.getByTestId("mini-app")).getByRole("button", { name: "Close" }).click();
    expect(screen.queryByTestId("mini-app")).not.toBeInTheDocument();
    await open(REF, null);
    expect(document.querySelectorAll("[data-place=alone]")).toHaveLength(1);
    expect(started).toHaveLength(2);
  });

  it("names a Desktop app window after the app and the contact, and the app alone outside a chat", async () => {
    windowIs(false);
    panel();
    const t = ((key: string, vars: Record<string, string>) => key === "apps.view.with" ? `${vars.title} with ${vars.name}` : key === "apps.view.withSharing" ? `${vars.title} · sharing a file with ${vars.name}` : key) as never;
    expect(appWithContact("Chess", "link-1", t)).toBe("⁨Chess⁩ with ⁨Ana⁩");
    expect(appWithContact("Chess", "link-1", t, true)).toBe("⁨Chess⁩ · sharing a file with ⁨Ana⁩");
    expect(appWithContact("Chess", null, t, true)).toBe("Chess");
    expect(appWithContact("Chess", null, t)).toBe("Chess");
    expect(appWithContact("Chess", "link-other", t)).toBe("Chess");
  });

  it("in every language, a Desktop app window's title keeps an RTL contact's name and a title ending in punctuation each in its own direction", () => {
    windowIs(false);
    renderApp(<ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "سارة", named: true }} peerKey="peer" />);
    for (const language of ["en", "pt", "es", "fr", "it", "zh", "ja", "ar"] as const) {
      const t = translatorFor(language);
      for (const serving of [false, true]) {
        const title = appWithContact("Hunt!", "link-1", t, serving);
        expect(title, language).toBe(t(serving ? "apps.view.withSharing" : "apps.view.with", { title: "⁨Hunt!⁩", name: "⁨سارة⁩" }));
        expect(title.split("⁨"), language).toHaveLength(3);
      }
    }
  });

  it("in ar on a phone, the panel's dialog is named with the app's title and the contact's name each in its own direction, and says while it shares a file", async () => {
    windowIs(true);
    const hunt = { ...host, entry: async () => ({ ...(await host.entry({} as never)), title: "Hunt!" }) } as unknown as AppsPlatform;
    const openHunt = webOpener({ apps: () => hunt, nameIn: nameInChat, closeLabel: () => "Close" });
    renderApp(<ChatAppPanel linkId="link-1" sessionId="s1" contact={{ name: "سارة", named: true }} peerKey="peer" />, { language: "ar" });
    act(() => fakeEngine.update({ links: [ana(true)] }));
    await act(() => openHunt(REF, "link-1"));
    const dialog = screen.getByTestId("mini-app");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog).toHaveAttribute("aria-label", "⁨Hunt!⁩ مع ⁨سارة⁩");
    act(() => updateChatApp("link-1", { serving: true }));
    expect(dialog).toHaveAttribute("aria-label", "⁨Hunt!⁩ · تشارك ملفًا مع ⁨سارة⁩");
  });
});

describe("keys and focus in a mini-app", () => {
  it("beside the chat: the focus goes into the panel, Escape there closes it, and the focus goes back to what opened it", async () => {
    windowIs(false);
    const { user } = panel();
    screen.getByTestId("opener").focus();
    await act(() => open(REF, "link-1"));
    const app = screen.getByTestId("mini-app");
    // Not modal: the chat beside it stays reachable.
    expect(app).not.toHaveAttribute("aria-modal");
    expect(app.parentElement!.querySelector(".chat-column")).not.toHaveAttribute("inert");
    expect(app).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(started[0]!.stop).toHaveBeenCalled();
    expect(screen.getByTestId("opener")).toHaveFocus();
  });

  it("full width: Escape goes back beside the chat", async () => {
    windowIs(false);
    const { user } = panel();
    await act(() => open(REF, "link-1"));
    await user.click(screen.getByTestId("mini-app-wide"));
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("mini-app")).toHaveAttribute("data-place", "beside");
    expect(started[0]!.stop).not.toHaveBeenCalled();
  });

  it("on a phone: modal, Back has the focus, the chat under it is inert, and Escape goes Back to the chat's way back in", async () => {
    windowIs(true);
    const { user } = panel();
    screen.getByTestId("opener").focus();
    await act(() => open(REF, "link-1"));
    const app = screen.getByRole("dialog", { name: "⁨Chess⁩ with ⁨Ana⁩" });
    expect(app).toHaveAttribute("aria-modal", "true");
    expect(screen.getByTestId("mini-app-back")).toHaveFocus();
    const column = app.parentElement!.querySelector(".chat-column")!;
    expect(column).toHaveAttribute("inert");
    await user.keyboard("{Escape}");
    expect(app).not.toBeVisible();
    expect(started[0]!.stop).not.toHaveBeenCalled();
    expect(column).not.toHaveAttribute("inert");
    expect(screen.getByTestId("mini-app-resume")).toHaveFocus();
    // Back in, then closed: the focus goes to what opened it.
    await user.click(screen.getByTestId("mini-app-resume"));
    expect(screen.getByTestId("mini-app-back")).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("opener")).toHaveFocus();
  });

  it("alone: modal over an inert page, Close has the focus, Escape closes and the focus comes back", async () => {
    const page = document.createElement("div");
    page.className = "two-pane";
    // The lock screen is outside the app's shell: it stays reachable over the app.
    const lock = document.createElement("div");
    document.body.append(lock);
    const button = document.createElement("button");
    page.append(button);
    document.body.append(page);
    button.focus();
    await open(REF, null);
    const app = screen.getByTestId("mini-app");
    expect(app).toHaveAttribute("aria-modal", "true");
    // The publisher's title, in its own direction: in a right-to-left app an English title is cut at its end. It lines up
    // with the page all the same, beside the contact's picture, not at the far side of its line.
    expect(within(app).getByTestId("mini-app-title")).toHaveAttribute("dir", "auto");
    expect(within(app).getByTestId("mini-app-title")).toHaveClass("text-match-parent");
    expect(page.inert).toBe(true);
    expect(lock.inert).toBe(false);
    expect(within(app).getByRole("button", { name: "Close" })).toHaveFocus();
    app.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(screen.queryByTestId("mini-app")).not.toBeInTheDocument();
    expect(page.inert).toBe(false);
    expect(button).toHaveFocus();
    page.remove();
    lock.remove();
  });

  it("alone: Back (Android's back gesture) closes it and leaves the page under it where it was", async () => {
    /** Waits for a traversal's popstate, or for none. */
    const settled = () => new Promise<void>((resolve) => { const done = () => { removeEventListener("popstate", done); resolve(); }; addEventListener("popstate", done); setTimeout(done, 200); });
    history.pushState(null, "", "#/apps");
    const page = document.createElement("div");
    page.className = "two-pane";
    const button = document.createElement("button");
    page.append(button);
    document.body.append(page);
    button.focus();
    await open(REF, null);
    // The layer's entry is pushed once the open settles.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const pop = settled();
    history.back();
    await pop;
    // The app is closed, the Apps page still there under it, and the focus back on what opened it.
    expect(screen.queryByTestId("mini-app")).not.toBeInTheDocument();
    expect(started[0]!.stop).toHaveBeenCalled();
    expect(location.hash).toBe("#/apps");
    expect(page.inert).toBe(false);
    expect(button).toHaveFocus();
    page.remove();
    await settled();
  });
});

describe("opening an app from the Apps page", () => {
  const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
  const installed = (appView: "chat" | "full"): InstalledAppView => ({
    ref: REF, name: "chess", publisher: REF.split("/")[0]!, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: "1.2.0",
    sequence: 7, digest: DIGEST, permissions: ["chat"], view: appView, from: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp", icon: false,
    installedAt: 1, updatedAt: 1, run: { status: "ok" }, listedBy: [], unknownPublisher: false,
  });
  let opener: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    forgetAppsAvailable();
    forgetInstalledApps();
    vi.stubEnv("VITE_APPS_TEST", "1");
    fakeEngine.appRunner = "/app-frame.html";
    opener = vi.fn(async () => {});
    setAppOpener(opener as unknown as AppOpener);
    saveSession({ id: "chat-ana", mySeedB64: "s", peerPubKeyB64: "peer", encKeyB64: "e", nick: "Ana", profile: "paired-chat/1", createdAt: 1, messages: [] } as unknown as ChatSession);
    // A chat that never paired: no app can open there.
    saveSession({ id: "chat-bo", mySeedB64: "s", peerPubKeyB64: "peer-bo", encKeyB64: "e", nick: "Bo", createdAt: 1, messages: [] } as unknown as ChatSession);
    fakeEngine.update({ links: [ana(true), linkView({ id: "link-bo", peerPubKeyZ32: "peer-bo" })] });
    fakeEngine.on("appStoreList", () => [] as never).on("appCheckUpdates", () => []);
  });
  afterEach(() => { vi.unstubAllEnvs(); setAppOpener(null); takeOpenRequest("link-1"); });

  function Where() { return <p data-testid="where">{useLocation().pathname}</p>; }

  it("a chat app asks which chat, lists only paired 1:1 chats, and opens there: never alone", async () => {
    fakeEngine.on("appList", () => [installed("chat")] as never);
    const { user } = renderApp(<Routes><Route path="/apps" element={<Apps />} /><Route path="*" element={<Where />} /></Routes>, { route: "/apps" });
    await user.click(await screen.findByTestId("installed-app-open"));
    const picker = screen.getByRole("dialog", { name: "Open Chess in a chat" });
    const chats = within(picker).getAllByTestId("app-chat-picker-chat");
    expect(chats).toHaveLength(1);
    expect(chats[0]).toHaveTextContent("Ana");
    expect(opener).not.toHaveBeenCalled();
    await user.click(chats[0]!);
    // To that chat, which opens it once it shows (Chat.tsx).
    expect(screen.getByTestId("where")).toHaveTextContent("chat-ana");
    expect(opener).not.toHaveBeenCalled();
    expect(takeOpenRequest("link-1")?.app.ref).toBe(REF);
  });

  it("a full-screen app opens alone from the Apps page", async () => {
    fakeEngine.on("appList", () => [installed("full")] as never);
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(await screen.findByTestId("installed-app-open"));
    expect(screen.queryByTestId("app-chat-picker")).not.toBeInTheDocument();
    expect(opener).toHaveBeenCalledWith(REF, null, {});
  });

  it("an open request not taken within a minute is dropped", () => {
    vi.useFakeTimers();
    try {
      requestOpenInChat("link-1", { app: installed("chat") });
      vi.advanceTimersByTime(61_000);
      expect(takeOpenRequest("link-1")).toBeUndefined();
      requestOpenInChat("link-1", { app: installed("chat"), options: { runAnyway: true } });
      expect(takeOpenRequest("link-1")).toMatchObject({ options: { runAnyway: true } });
      expect(takeOpenRequest("link-1")).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it("an open request is still dropped after a minute when the device's clock went back", () => {
    vi.useFakeTimers();
    try {
      requestOpenInChat("link-1", { app: installed("chat") });
      vi.setSystemTime(Date.now() - 60 * 60_000);
      vi.advanceTimersByTime(2 * 60_000);
      expect(takeOpenRequest("link-1")).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});

describe("focus on the Apps page", () => {
  beforeEach(() => {
    forgetAppsAvailable();
    forgetInstalledApps();
    vi.stubEnv("VITE_APPS_TEST", "1");
    fakeEngine.appRunner = "/app-frame.html";
    setAppOpener(vi.fn(async () => {}));
  });
  afterEach(() => { vi.unstubAllEnvs(); setAppOpener(null); });

  it("the Add dialog's one field has the focus", () => {
    renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={() => {}} />);
    expect(screen.getByTestId("apps-add-url")).toHaveFocus();
  });

  it("after Install from a store's listing, the focus goes to the app's Open, not the page", async () => {
    const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
    const app = { ref: REF, name: "chess", publisher: REF.split("/")[0], fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: "1.2.0",
      sequence: 7, digest: DIGEST, permissions: ["chat"], from: URL_, icon: false, installedAt: 1, updatedAt: 1, run: { status: "ok" }, listedBy: [], unknownPublisher: false };
    let list: unknown[] = [];
    fakeEngine.on("appList", () => list as never)
      .on("appStoreList", () => [{ key: "s", fingerprint: "abcd efgh ijkl mnop", url: "https://raw.githubusercontent.com/g/s/HEAD/ghostly-store.json", preloaded: false,
        name: "Ghostly", kind: "curated", sequence: 1, expires: 2_000_000_000, expired: false, fetchedAt: 1,
        apps: [{ ref: REF, sequence: 7, digest: DIGEST, urls: [URL_], title: "Chess", tagline: "Play chess" }], removed: [] }] as never)
      .on("appCheckUpdates", () => [])
      .on("appPreview", () => ({ digest: DIGEST, ref: REF, publisher: app.publisher, fingerprint: app.fingerprint, from: URL_, icon: null, install: "new", asks: ["chat"],
        run: { status: "ok" }, listedBy: [], unknownPublisher: false,
        manifest: { ghostlyApp: 1, publisher: app.publisher, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess",
          entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] } }) as never)
      .on("appInstall", () => { list = [app]; return app as never; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    const store = await screen.findByTestId("app-store");
    await user.click(within(store).getByTestId("app-listing-install"));
    await user.click(await screen.findByTestId("app-install-confirm"));
    await waitFor(() => expect(within(screen.getByTestId("installed-app")).getByTestId("installed-app-open")).toHaveFocus());
  });
});
