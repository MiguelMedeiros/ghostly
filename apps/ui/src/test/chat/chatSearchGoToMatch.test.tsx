import "fake-indexeddb/auto";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../../pages/Chat";
import { saveSession } from "../../lib/storage";
import type { ChatMessage } from "../../lib/types";
import { SEARCH_DEBOUNCE_MS } from "../../hooks/useChatSearch";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.search

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));
vi.setConfig({ testTimeout: 30_000 });

const PEER = "peer".padEnd(52, "p");
const AT = 1_700_000_000_000;
const messages: ChatMessage[] = [
  { id: "a", sender: "me", timestamp: AT, text: "a banana for you", delivery: "delivered" },
  { id: "b", sender: "peer", timestamp: AT + 60_000, text: "the other banana" },
  { id: "c", sender: "me", timestamp: AT + 120_000, text: "bye", delivery: "delivered" },
];

function openChat() {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages, createdAt: AT });
  const utils = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
  utils.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
  utils.engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
  return utils;
}

const settle = (ms = 50) => act(() => vi.advanceTimersByTimeAsync(ms));
const field = () => screen.getByTestId<HTMLInputElement>("chat-search-input");
const count = () => screen.getByTestId("chat-search-count").textContent;
const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); Element.prototype.scrollIntoView = () => {}; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function search(words: string) {
  openChat();
  await screen.findByText("bye");
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  // The frame after it opens, which makes sure the field has the focus.
  await settle(20);
  fireEvent.change(field(), { target: { value: words } });
}

/**
 * Enter and Shift+Enter in the search's field go from match to match with the focus kept in the field, and Escape gives
 * it back to where it was before the search: Alt+Enter is the keyboard's way to the message found, to read it, answer it
 * or open its ⋮ (Tab goes on from there into its buttons).
 */
describe("Alt+Enter in a chat's search goes to the message found", () => {
  it("puts the focus on the match being read, a stop only while it holds it, the search left open", async () => {
    await search("banana");
    await settle(SEARCH_DEBOUNCE_MS + 10);
    expect(count()).toBe("1 of 2");
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(count()).toBe("2 of 2");

    fireEvent.keyDown(field(), { key: "Enter", altKey: true });
    await settle();
    expect(document.activeElement).toBe(row("a"));
    expect(row("a")).toHaveAttribute("tabindex", "-1");
    expect(count()).toBe("2 of 2");
    expect(screen.getByTestId("chat-search")).toBeInTheDocument();

    act(() => field().focus());
    expect(row("a")).not.toHaveAttribute("tabindex");
  });

  it("before the pause is over: the words searched now, and the focus on their newest match", async () => {
    await search("banana");
    fireEvent.keyDown(field(), { key: "Enter", altKey: true });
    await settle();
    expect(count()).toBe("1 of 2");
    expect(document.activeElement).toBe(row("b"));
  });

  it("with nothing found, the focus stays in the field", async () => {
    await search("nowhere");
    await settle(SEARCH_DEBOUNCE_MS + 10);
    expect(count()).toBe("No results");
    fireEvent.keyDown(field(), { key: "Enter", altKey: true });
    await settle();
    expect(document.activeElement).toBe(field());
    expect(document.querySelector("[data-message-id][tabindex]")).toBeNull();
  });

  it("Enter, Shift+Enter and Escape do as before", async () => {
    await search("banana");
    await settle(SEARCH_DEBOUNCE_MS + 10);
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(count()).toBe("2 of 2");
    expect(document.activeElement).toBe(field());
    fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
    expect(count()).toBe("1 of 2");
    expect(document.activeElement).toBe(field());
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByTestId("chat-search")).toBeNull();
    expect(document.querySelector("[data-message-id][tabindex]")).toBeNull();
  });

  it("is said with the field's other keys", async () => {
    await search("banana");
    expect(field()).toHaveAttribute("aria-keyshortcuts", "Enter Shift+Enter Alt+Enter Escape");
    fireEvent.click(screen.getByTestId("chat-search-info"));
    expect(screen.getByTestId("chat-search-info-text")).toHaveTextContent("Alt+Enter");
  });
});
