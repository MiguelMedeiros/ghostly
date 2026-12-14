import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { readStatusCard, statusCardText, type TaskCard } from "@ghostly/core";
import { MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import { ATTACH_NEWEST } from "@ghostly/browser/shared/attach";
import type { CardIndexRow, SavedMessage, StoredMessage } from "@ghostly/browser/shared/types";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { Chat } from "../../pages/Chat";
import { Saved } from "../../pages/Saved";
import { Tasks } from "../../pages/Tasks";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.saved, chat.tasks-board, chat.paired.storage

/*
 * Every host's page gets each chat's newest page at its start (`ATTACH_NEWEST` rows), and a chat's whole history only
 * once it opens: the web app and the Desktop got every whole history before. What a page shows of a chat's older rows
 * is read through the engine: the Saved view (`savedMessages`) and the Tasks board (`statusCardIndex`) list a message
 * or a card older than the page, and a chat opened on one (their click) asks for its whole history and lands on it.
 */

// The real sync (the setup stubs it out, and stops its interval with the file).
vi.unmock("@ghostly/browser/platform/sync");
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const NOW = Date.now();
const N = 1_000;
const LINK = "link-1";
const PEER = "peerkeyalice".padEnd(52, "p");
const OLD = "peer_5";
const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));
const TASK = readStatusCard({ kind: "task", id: "relay", title: "Fix relay rotation", status: "running" }) as TaskCard;
const row = (i: number): StoredMessage => ({
  linkId: LINK, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW - (N - i) * 1_000, via: "datalink",
  ...(`peer_${i}` === OLD && { text: statusCardText(TASK), card: TASK }),
});
const history = Array.from({ length: N }, (_, i) => row(i));
const page = history.slice(-ATTACH_NEWEST);

function chat(): void {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: NOW - N * 2_000, nick: "Alice", label: "Alice" } as ChatSession);
  // Read up to its newest message: the page places its newest page by that mark, and needs nothing more for the list.
  localStorage.setItem("ghostly_read_chat-1", String(N));
  localStorage.setItem("ghostly_read_id_chat-1", `peer_${N - 1}`);
}
const link = linkView({ id: LINK, peerPubKeyZ32: PEER, peerNick: "Alice", profile: "paired-chat/1", pairing: { status: "ready" } } as never);

describe("a chat sent only its newest page", () => {
  it("is long enough here that its oldest rows are left out of that page", () => {
    expect(page.some((m) => m.id === OLD)).toBe(false);
  });

  it("still shows a saved message older than the page in the Saved view, without asking for the chat's history", async () => {
    chat();
    const saved: SavedMessage[] = [{ savedAt: NOW, message: row(6) }];
    const { engine } = renderApp(<Saved />, { route: "/saved" });
    engine.on("savedMessages", () => saved).setState({ links: [link] });
    act(() => engine.newestPage(LINK, page));
    await tick();
    await waitFor(() => expect(screen.getAllByTestId("saved-row")).toHaveLength(1));
    expect(within(screen.getByTestId("saved-row")).getByTestId("saved-text")).toHaveTextContent("message 6");
    expect(engine.historyAsks).toEqual([]);
  });

  it("still shows a card older than the page on the Tasks board, read once from the index", async () => {
    chat();
    const index: CardIndexRow[] = [{ linkId: LINK, id: OLD, card: TASK, sender: "peer", timestamp: row(5).timestamp }];
    const { engine } = renderApp(<Tasks />, { route: "/tasks" });
    engine.on("statusCardIndex", () => index).setState({ links: [link] });
    act(() => engine.newestPage(LINK, page));
    await tick();
    await waitFor(() => expect(screen.getAllByTestId("board-card")).toHaveLength(1));
    expect(screen.getByTestId("board-card")).toHaveAttribute("data-card-id", "relay");
    expect(engine.historyAsks).toEqual([]);
  });

  it("opened on a message older than its page (a saved message's or a card's click), asks for its whole history and lands on it", async () => {
    chat();
    const { engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />, { route: { pathname: "/chat/chat-1", state: { jumpTo: OLD } } });
    engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [link] });
    act(() => engine.newestPage(LINK, page));
    await tick();
    expect(engine.historyAsks).toEqual([LINK]);
    expect(document.querySelector(`[data-message-id="${OLD}"]`)).toBeNull();
    act(() => engine.messages(LINK, history));
    await tick();
    await waitFor(() => expect(document.querySelector(`[data-message-id="${OLD}"]`)).not.toBeNull());
  });
});
