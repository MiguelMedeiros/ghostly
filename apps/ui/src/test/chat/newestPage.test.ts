import { describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { engine, MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { getUnreadCount, loadSession } from "../../lib/storage";
import type { ChatMessage, ChatSession } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";

// covers: chat.paired.storage

/*
 * A page can get a chat's newest page from the engine instead of its whole history (the extension's pages: every
 * history went across as JSON to each tab opened). `localStorage` keeps only lightweight metadata (`messages: []`),
 * scrubbing any legacy mirrored tail on first sync, while the in-memory session tracks how many older rows were left
 * out (`older`) from the legacy session or the stored read mark (`read_<id>` / `read_id_<id>`). When the newest page
 * does not reach back far enough, the page asks the engine for the whole history once and mirrors it when it comes.
 */

// The real sync (the setup stubs it out).
vi.unmock("@ghostly/browser/platform/sync");

const NOW = Date.now();
const N = 2_000;
const KEPT = 200;
const PAGE = 400;

const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

/** A paired chat of N messages from a pre-1.15 build: its last KEPT stored in localStorage, the rest left out (`older`). */
async function reloadedChat(id: string) {
  const peer = id.repeat(52);
  const linkId = `link-${id}`;
  const row = (i: number): StoredMessage => ({ linkId, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW - (N - i) * 1_000, via: "datalink" });
  const stored: ChatSession = {
    id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: peer, encKeyB64: "enc", createdAt: NOW - N * 2_000,
    messages: Array.from({ length: KEPT }, (_, k) => { const m = row(N - KEPT + k); return { id: m.id, text: m.text, sender: "peer", timestamp: m.timestamp }; }),
    older: N - KEPT,
  };
  localStorage.setItem(`ghostly_${id}`, JSON.stringify(stored));
  fakeEngine.update({ links: [linkView({ id: linkId, peerPubKeyZ32: peer, profile: "paired-chat/1" })] });
  const { startSessionSync } = await import("@ghostly/browser/platform/sync");
  startSessionSync();
  return { linkId, row, history: (n: number) => Array.from({ length: n }, (_, i) => row(i)) };
}

const storedCopy = (id: string) => JSON.parse(localStorage.getItem(`ghostly_${id}`)!) as ChatSession;

describe("a chat's newest page from the engine", () => {
  it("puts in what came, scrubs legacy localStorage messages, keeps older count in memory, and asks for nothing more", async () => {
    const { linkId, history } = await reloadedChat("a");
    // Three came while no page was open: the page reaches back past the chat's last KEPT.
    fakeEngine.newestPage(linkId, history(N + 3).slice(-PAGE));
    await tick();
    expect(engine.whole(linkId)).toBe(false);
    expect(storedCopy("a").messages).toEqual([]);
    const chat = loadSession("a")!;
    expect(chat.messages[chat.messages.length - 1].text).toBe(`message ${N + 2}`);
    expect(chat.older! + chat.messages.length).toBe(N + 3);
    expect(chat.older).toBeGreaterThan(0);
    expect(fakeEngine.historyAsks).toEqual([]);
  });

  it("anchors older and unread count on a metadata-only chat from its read mark with zero localStorage writes", async () => {
    const id = "d";
    const peer = id.repeat(52);
    const linkId = `link-${id}`;
    const row = (i: number): StoredMessage => ({ linkId, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW - (N - i) * 1_000, via: "datalink" });
    const meta: ChatSession = {
      id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: peer, encKeyB64: "enc", createdAt: NOW - N * 2_000, messages: [],
    };
    localStorage.setItem(`ghostly_${id}`, JSON.stringify(meta));
    localStorage.setItem(`ghostly_read_${id}`, String(N));
    localStorage.setItem(`ghostly_read_id_${id}`, `peer_${N - 1}`);
    fakeEngine.update({ links: [linkView({ id: linkId, peerPubKeyZ32: peer, profile: "paired-chat/1" })] });
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    startSessionSync();
    await tick();

    const writeSpy = vi.spyOn(localStorage, "setItem");
    try {
      fakeEngine.newestPage(linkId, Array.from({ length: N + 3 }, (_, i) => row(i)).slice(-PAGE));
      await tick();
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
    expect(fakeEngine.historyAsks).toEqual([]);
    const chat = loadSession(id)!;
    expect(chat.messages).toHaveLength(PAGE);
    expect(chat.messages[chat.messages.length - 1].text).toBe(`message ${N + 2}`);
    expect(chat.older! + chat.messages.length).toBe(N + 3);
    expect(getUnreadCount(chat)).toBe(3);
  });

  it("asks for the whole history once when it does not reach back past the chat's messages, and mirrors it whole", async () => {
    const { linkId, history } = await reloadedChat("b");
    // More came than the page holds: the chat's oldest stored messages are older than the page.
    const all = history(N + 300);
    fakeEngine.newestPage(linkId, all.slice(-PAGE));
    await tick();
    fakeEngine.newestPage(linkId, all.slice(-PAGE));
    await tick();
    expect(fakeEngine.historyAsks).toEqual([linkId]);

    fakeEngine.messages(linkId, all);
    await tick();
    expect(engine.whole(linkId)).toBe(true);
    const chat = loadSession("b")!;
    expect(chat.older).toBeUndefined();
    expect(chat.messages).toHaveLength(N + 300);
    expect(chat.messages[chat.messages.length - 1].text).toBe(`message ${N + 299}`);
  });

  it("is asked whole for a chat a reader holds, when its newest page comes after, and not once let go", async () => {
    const { linkId, history } = await reloadedChat("c");
    const release = engine.keepWhole(linkId);
    // Nothing to ask for yet: no list of it is here.
    expect(fakeEngine.historyAsks).toEqual([]);
    fakeEngine.newestPage(linkId, history(N).slice(-PAGE));
    await tick();
    expect(fakeEngine.historyAsks).toEqual([linkId]);
    fakeEngine.messages(linkId, history(N));
    await tick();
    release();
    // Its newest page again (a page that connects again): nobody holds it, and it reaches back, so nothing is asked.
    fakeEngine.newestPage(linkId, history(N).slice(-PAGE));
    await tick();
    expect(fakeEngine.historyAsks).toEqual([linkId]);
  });

  /**
   * A chat whose record kept these rows from before the engine kept it, read up to its newest message, its N messages in
   * the engine now: the page gets their newest page at its start.
   */
  async function keptBefore(id: string, rows: (row: (i: number) => StoredMessage) => ChatMessage[]) {
    const peer = id.repeat(52);
    const linkId = `link-${id}`;
    const row = (i: number): StoredMessage => ({ linkId, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW - (N - i) * 1_000, via: "datalink" });
    const stored: ChatSession = {
      id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: peer, encKeyB64: "enc", createdAt: NOW - N * 2_000, messages: rows(row),
    };
    localStorage.setItem(`ghostly_${id}`, JSON.stringify(stored));
    localStorage.setItem(`ghostly_read_${id}`, String(N));
    localStorage.setItem(`ghostly_read_id_${id}`, `peer_${N - 1}`);
    fakeEngine.update({ links: [linkView({ id: linkId, peerPubKeyZ32: peer, profile: "paired-chat/1" })] });
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    startSessionSync();
    const history = Array.from({ length: N }, (_, i) => row(i));
    fakeEngine.newestPage(linkId, history.slice(-PAGE));
    await tick();
    return { linkId, history };
  }
  const mirrored = (m: StoredMessage): ChatMessage => ({ id: m.id, text: m.text, sender: "peer", timestamp: m.timestamp });

  it("lets go a message its record kept from before the page: asks for the whole history once, and stores metadata only", async () => {
    const { linkId, history } = await keptBefore("e", (row) => [mirrored(row(0))]);
    // The engine answers what the page asked for.
    for (const asked of [...fakeEngine.historyAsks]) fakeEngine.messages(asked, history);
    await tick();
    expect(storedCopy("e").messages).toEqual([]);
    expect(localStorage.getItem("ghostly_e")!.length).toBeLessThan(1_000);
    expect(fakeEngine.historyAsks).toEqual([linkId]);
    expect(loadSession("e")!.messages).toHaveLength(N);
  });

  it("asks for no whole history for a call's line its record keeps from before the page: the engine never holds one", async () => {
    const call: ChatMessage = { id: "call_1", text: "", sender: "system", timestamp: NOW - N * 1_500, callEvent: { type: "call_missed" } };
    const { linkId } = await keptBefore("f", (row) => [call, mirrored(row(N - PAGE))]);
    await tick();
    expect(engine.whole(linkId)).toBe(false);
    expect(fakeEngine.historyAsks).toEqual([]);
    expect(storedCopy("f").messages.map((m) => m.id)).toEqual(["call_1"]);
  });
});
