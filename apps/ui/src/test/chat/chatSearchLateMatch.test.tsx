import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import { ATTACH_NEWEST } from "@ghostly/browser/shared/attach";
import type { LinkView, StoredMessage } from "@ghostly/browser/shared/types";
import { SEARCH_DEBOUNCE_MS } from "../../hooks/useChatSearch";
import { saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.search

/*
 * Words searched in a chat that found nothing yet, and then a match came: the rest of a long chat's history (a page gets
 * each chat's newest page only, and the open chat's whole history a moment later), or a message. The count read "1 of 1"
 * while no message was the one shown: nothing was marked or scrolled to, a screen reader heard the count alone, and the
 * first Older went to that match and still said "1 of 1". Now the search goes to the newest match, as new words do.
 */

vi.unmock("@ghostly/browser/platform/sync");
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const PEER = "peer".padEnd(52, "p");
const LINK = "link-1";
const NOW = Date.now();
const N = 1_000;
const OLD = 5;
// A second match in the older part, newer than OLD: the one gone to first, as a fresh search does.
const OLDER = 40;
const row = (i: number, text = i === OLD ? "Lunch at the café?" : i === OLDER ? "Coffee at the café" : `message ${i}`): StoredMessage =>
  ({ linkId: LINK, id: `peer_${i}`, text, sender: "peer", timestamp: NOW - (N - i) * 1_000, via: "datalink" }) as StoredMessage;
const history = Array.from({ length: N }, (_, i) => row(i));
const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const tick = () => wait(MESSAGE_CHANGES_TICK_MS * 2);

async function searchNewestPage(term: string) {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: NOW - N * 2_000 });
  localStorage.setItem("ghostly_read_chat-1", String(N));
  localStorage.setItem("ghostly_read_id_chat-1", `peer_${N - 1}`);
  const { engine, user } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />, { route: "/chat/chat-1" });
  engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
  act(() => engine.update({ links: [linkView({ id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as Partial<LinkView> as never)] }));
  act(() => engine.newestPage(LINK, history.slice(-ATTACH_NEWEST)));
  await tick();
  await screen.findAllByText(`message ${N - 1}`);
  await user.keyboard("{Control>}f{/Control}");
  await user.type(await screen.findByTestId("chat-search-input"), term);
  await wait(SEARCH_DEBOUNCE_MS * 2);
  expect(screen.getByTestId("chat-search-count")).toHaveTextContent("No results");
  return { engine, user };
}

const flashed = (id: string) => document.querySelector(`[data-message-id="${id}"]`)?.hasAttribute("data-reply-flash");

describe("a chat's search that found nothing yet", () => {
  it("goes to the newest match in the chat's older history once it is read", async () => {
    const { engine, user } = await searchNewestPage("cafe");
    act(() => engine.messages(LINK, history));
    await tick();
    await waitFor(() => expect(screen.getByTestId("chat-search-count")).toHaveTextContent("1 of 2"));
    await waitFor(() => expect(flashed(`peer_${OLDER}`)).toBe(true));
    expect(flashed(`peer_${OLD}`)).toBe(false);
    expect(screen.getByTestId("chat-search-said")).toHaveTextContent("Coffee at the café");

    // Older: the one before it.
    await user.click(screen.getByTestId("chat-search-older"));
    expect(screen.getByTestId("chat-search-count")).toHaveTextContent("2 of 2");
    await waitFor(() => expect(flashed(`peer_${OLD}`)).toBe(true));
    expect(screen.getByTestId("chat-search-said")).toHaveTextContent("Lunch at the café?");
  });

  it("goes to a message that comes with the words", async () => {
    const { engine } = await searchNewestPage("tomorrow");
    act(() => engine.emit({ kind: "message-changes", linkId: LINK, messages: [{ ...row(N, "See you tomorrow"), timestamp: NOW + 1 }], deleted: [] }));
    await tick();
    await waitFor(() => expect(screen.getByTestId("chat-search-count")).toHaveTextContent("1 of 1"));
    await waitFor(() => expect(screen.getByTestId("chat-search-said")).toHaveTextContent("See you tomorrow"));
  });
});
