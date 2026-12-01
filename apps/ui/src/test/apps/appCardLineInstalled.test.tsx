import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appCardId, statusCardText, type AppCard } from "@ghostly/core";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { Sidebar } from "../../components/Sidebar";
import { ANNOUNCE_WINDOW_MS, MessageAnnouncer, type Announceable } from "../../components/chat/MessageAnnouncer";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { forgetInstalledApps, refreshInstalledApps } from "../../lib/apps/installed";
import { isolate } from "../../lib/ownStatus";
import { messageSnippet } from "../../lib/replies";
import { saveSession } from "../../lib/storage";
import type { ChatMessage, ChatSession } from "../../lib/types";
import { Chat } from "../../pages/Chat";
import { Saved } from "../../pages/Saved";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { hideApps, showApps } from "./showApps";

// covers: apps.chat.card

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/*
 * An app card's line (the chat list, a quote and the pinned bar, Saved, the screen reader) names an app installed here
 * as its bubble does: the installed app's own title and version, never the sender's words for it. Only an app not
 * installed here reads with the card's own title. In a 1:1 chat where Apps shows, as its bubble draws the card only
 * there (elsewhere every view reads its text: appCardLineWhereShown.test.tsx).
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/notes`;
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const URL_ = "https://raw.githubusercontent.com/ana/notes/HEAD/app.ghostlyapp";
// Installed here as "Private Notes 3.1.0"; the contact's card names the same ref "Chess 1.0.0".
const NOTES = {
  ref: REF, name: "notes", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Private Notes", tagline: "Notes",
  version: "3.1.0", sequence: 7, digest: DIGEST, permissions: ["chat"], view: "chat", from: URL_, icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true,
} as unknown as InstalledAppView;
const CARD: AppCard = { kind: "app", id: appCardId(REF), ref: REF, digest: DIGEST, sequence: 7, title: "Chess", version: "1.0.0", url: URL_, opened: true };
const NOW = Date.now();
const MESSAGE = { id: "m1", text: statusCardText(CARD), card: CARD, sender: "peer", timestamp: NOW } as ChatMessage;
const OTHER: AppCard = { ...CARD, id: appCardId(`${KEY}/chess`), ref: `${KEY}/chess` };
/** The installed app's line, its title and version isolated (appCardLineDirection.test.ts). */
const NOTES_LINE = `🧩 App: ${isolate("Private Notes")} ${isolate("3.1.0")}`;

describe("an app card for an app installed here", () => {
  beforeEach(() => {
    forgetInstalledApps();
    showApps();
    fakeEngine.on("appList", () => [NOTES]);
  });
  afterEach(() => {
    forgetInstalledApps();
    hideApps();
  });

  it("the chat list row names the installed app, read when the row shows", async () => {
    saveSession({ id: "a", profile: "paired-chat/1", mySeedB64: "seed-a", peerPubKeyB64: "a".repeat(52), encKeyB64: "enc", nick: "Ana", createdAt: NOW, messages: [MESSAGE] } as unknown as ChatSession);
    renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    const row = screen.getAllByTestId("chat-row").find((r) => within(r).getByTestId("chat-row-name").textContent === "Ana")!;
    await waitFor(() => expect(within(row).getByTestId("chat-row-preview").textContent).toBe(NOTES_LINE));
  });

  it("a quote and the pinned bar name the installed app; one not installed here keeps the card's title", async () => {
    await refreshInstalledApps();
    expect(messageSnippet(MESSAGE, undefined, true)).toBe("🧩 App: Private Notes 3.1.0");
    expect(messageSnippet({ ...MESSAGE, card: OTHER }, undefined, true)).toBe("🧩 App: Chess 1.0.0");
  });

  it("Saved names the installed app", async () => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: "peerkeyalice", encKeyB64: "a2V5", messages: [], createdAt: NOW, nick: "Alice" });
    const message: StoredMessage = { linkId: "link-1", id: "peer_1", text: MESSAGE.text, card: CARD, sender: "peer", timestamp: NOW - 60_000, via: "datalink" };
    const rendered = renderApp(<Saved />, { route: "/saved" });
    rendered.engine.on("savedMessages", () => [{ savedAt: NOW, message }])
      .setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peerkeyalice", peerNick: "Alice" })] });
    await waitFor(() => expect(screen.getByTestId("saved-text").textContent).toBe(NOTES_LINE));
  });

  it("a chat opened before the list is read: its quote and pinned bar take the installed app's name as the card does", async () => {
    let read!: () => void;
    const listed = new Promise<void>((resolve) => { read = resolve; });
    fakeEngine.on("appList", async () => { await listed; return [NOTES]; });
    const WIRE = "A".repeat(22), REPLY = "B".repeat(22);
    const card = { ...MESSAGE, id: `peer_${WIRE}`, timestamp: NOW - 120_000 } as ChatMessage;
    const reply = { id: `me_${REPLY}`, text: "what is this?", sender: "me", timestamp: NOW - 60_000, replyTo: { id: WIRE, snippet: card.text, from: "peer", messageId: card.id } } as ChatMessage;
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: "peer".padEnd(52, "p"), encKeyB64: "a2V5", label: "Alice", messages: [card, reply], createdAt: NOW - 600_000 });
    const view = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    view.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    view.engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: "peer".padEnd(52, "p"), profile: "paired-chat/1", pairing: { status: "ready" }, pin: { id: WIRE, by: "peer", at: NOW, messageId: card.id } } as never)] });
    const quote = () => within(document.querySelector<HTMLElement>(`[data-message-id="me_${REPLY}"]`)!).getByTestId("reply-quote-snippet");
    await waitFor(() => expect(quote()).toHaveTextContent("🧩 App: Chess 1.0.0"));
    expect(screen.getByTestId("pinned-snippet")).toHaveTextContent("🧩 App: Chess 1.0.0");
    await act(async () => { read(); });
    await waitFor(() => expect(screen.getByTestId("app-card")).toHaveTextContent("Private Notes"));
    expect(quote()).toHaveTextContent("🧩 App: Private Notes 3.1.0");
    expect(screen.getByTestId("pinned-snippet")).toHaveTextContent("🧩 App: Private Notes 3.1.0");
  });

  it("the screen reader's line names the installed app", async () => {
    await refreshInstalledApps();
    vi.useFakeTimers();
    try {
      const nameOf = () => "Ana";
      const history: Announceable[] = [{ id: "h1", sender: "peer", text: "hi" }];
      const view = renderApp(<MessageAnnouncer chat="c" linkId="link-1" messages={history} nameOf={nameOf} />);
      view.rerender(<MessageAnnouncer chat="c" linkId="link-1" messages={[...history, { id: "m1", sender: "peer", text: MESSAGE.text, card: CARD }]} nameOf={nameOf} />);
      act(() => { vi.advanceTimersByTime(ANNOUNCE_WINDOW_MS); });
      expect(screen.getByTestId("chat-announcement").textContent).toBe(`Ana: ${NOTES_LINE}`);
    } finally { vi.useRealTimers(); }
  });
});
