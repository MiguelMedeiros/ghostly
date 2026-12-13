import "fake-indexeddb/auto";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../../pages/Chat";
import { notifySessionsChanged } from "@ghostly/browser/platform/sync";
import { deleteMessage, loadSession, saveSession } from "../../lib/storage";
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
  { id: "a", sender: "me", timestamp: AT, text: "hello there", delivery: "delivered" },
  { id: "b", sender: "peer", timestamp: AT + 60_000, text: "the only banana" },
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
beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); Element.prototype.scrollIntoView = () => {}; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/**
 * ↑ and ↓ are off while the search finds nothing. One that has the keyboard's focus when its last match goes (the
 * contact deletes it for everyone, or edits it away) was natively disabled at once, and a browser drops a disabled
 * control's focus to the page: Escape, which closes the search from its field, then did nothing. It is held instead
 * (`aria-disabled`, FocusSafeButton) until the focus leaves it. happy-dom keeps the focus on a disabled button, so what
 * is read here is that it stays enabled; e2e/web/chat-search.spec.ts reads the focus in a browser.
 */
describe("the search's ↑ and ↓ keep the focus when the last match goes", () => {
  const gone = {
    "deleted": () => deleteMessage("chat-1", "b"),
    "edited away": () => { const s = loadSession("chat-1")!; saveSession({ ...s, messages: s.messages.map(m => m.id === "b" ? { ...m, text: "an apple" } : m) }); },
  };
  for (const [how, go] of Object.entries(gone)) for (const id of ["chat-search-older", "chat-search-newer"]) {
    it(`${id}, its match ${how}`, async () => {
      openChat();
      await screen.findByText("bye");
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      fireEvent.change(field(), { target: { value: "banana" } });
      await settle(SEARCH_DEBOUNCE_MS + 10);
      expect(count()).toBe("1 of 1");
      const button = screen.getByTestId(id);
      act(() => button.focus());

      act(() => { go(); notifySessionsChanged(); });
      await vi.waitFor(() => expect(count()).toBe("No results"));
      // Held, not disabled: said as unavailable, and a press does nothing.
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(button);
      expect(count()).toBe("No results");

      // The focus moves on: off for good, out of the Tab order as before.
      act(() => field().focus());
      expect(button).toBeDisabled();
      expect(button).not.toHaveAttribute("aria-disabled");
    });
  }

  it("are off before the focus comes, as before", async () => {
    openChat();
    await screen.findByText("bye");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    fireEvent.change(field(), { target: { value: "nowhere" } });
    await settle(SEARCH_DEBOUNCE_MS + 10);
    expect(count()).toBe("No results");
    expect(screen.getByTestId("chat-search-older")).toBeDisabled();
    expect(screen.getByTestId("chat-search-newer")).toBeDisabled();
  });
});
