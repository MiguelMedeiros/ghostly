import { describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { engine } from "@ghostly/browser/platform/engine";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { loadSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";

// covers: extension.engine

/*
 * The peer tells each page a mark once what changed up to it was sent. Each page holds its chat history in memory
 * (`localStorage` stores only lightweight chat metadata with `messages: []`), so the mark is kept in memory per page
 * once pending message changes are flushed: an in-page drop and reconnect sends the mark so unchanged chats are not
 * resent, while a newly opened tab starts without a mark and receives its chats' newest pages. Any legacy stored
 * `ghostly_engine_mark` key in `localStorage` is scrubbed.
 */

// The real sync (the setup stubs it out).
vi.unmock("@ghostly/browser/platform/sync");

const NOW = Date.now();
const MARK_KEY = "ghostly_engine_mark";

async function storedChat(id: string) {
  const peer = id.repeat(52);
  const linkId = `link-${id}`;
  const row = (i: number): StoredMessage => ({ linkId, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW - (100 - i) * 1_000, via: "datalink" });
  const stored: ChatSession = {
    id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: peer, encKeyB64: "enc", createdAt: NOW - 200_000,
    messages: Array.from({ length: 10 }, (_, i) => { const m = row(i); return { id: m.id, text: m.text, sender: "peer", timestamp: m.timestamp }; }),
  };
  localStorage.setItem(`ghostly_${id}`, JSON.stringify(stored));
  fakeEngine.update({ links: [linkView({ id: linkId, peerPubKeyZ32: peer, profile: "paired-chat/1" })] });
  const { startSessionSync } = await import("@ghostly/browser/platform/sync");
  startSessionSync();
  return { linkId, row, history: (n: number) => Array.from({ length: n }, (_, i) => row(i)) };
}

const shownTexts = (id: string) => (loadSession(id)?.messages ?? []).map((m) => m.text);
const storedMessages = (id: string) => (JSON.parse(localStorage.getItem(`ghostly_${id}`)!) as ChatSession).messages;

describe("the peer's mark, kept per page", () => {
  it("flushes pending changes before keeping the mark in memory, scrubs localStorage, and reconnects with the mark", async () => {
    const { linkId, row, history } = await storedChat("a");
    fakeEngine.newestPage(linkId, history(10));
    await act(() => Promise.resolve());
    expect(storedMessages("a")).toEqual([]);
    // A message the change tick still holds when the mark comes: it reaches the in-memory chat before the mark is kept.
    fakeEngine.emit({ kind: "message-changes", linkId, messages: [row(10)], deleted: [] });
    expect(shownTexts("a")).not.toContain("message 10");
    fakeEngine.emit({ kind: "mark", epoch: "engine-1", mark: 7 });
    expect(shownTexts("a")).toContain("message 10");
    expect(localStorage.getItem(MARK_KEY)).toBeNull();

    // The peer goes away and this same page connects again: with its in-memory mark.
    fakeEngine.drop();
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(fakeEngine.connectedSince[fakeEngine.connectedSince.length - 1]).toEqual({ epoch: "engine-1", mark: 7 });
  });

  it("leaves a chat the peer did not send not whole here: the open chat asks for its whole history", async () => {
    const { linkId } = await storedChat("b");
    fakeEngine.emit({ kind: "mark", epoch: "engine-1", mark: 3, skipped: [linkId] });
    expect(engine.whole(linkId)).toBe(false);
    expect(fakeEngine.historyAsks).toEqual([]);
    const release = engine.keepWhole(linkId);
    expect(fakeEngine.historyAsks).toEqual([linkId]);
    release();
  });

  it("scrubs any legacy stored mark and delivers incoming messages in memory even when localStorage is full", async () => {
    const { linkId, history } = await storedChat("c");
    localStorage.setItem(MARK_KEY, JSON.stringify({ epoch: "engine-1", mark: 2 }));
    const full = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    try {
      fakeEngine.newestPage(linkId, history(12));
      await act(() => Promise.resolve());
      expect(localStorage.getItem(MARK_KEY)).toBeNull();
      expect(shownTexts("c")).toHaveLength(12);
      fakeEngine.emit({ kind: "mark", epoch: "engine-1", mark: 9 });
      expect(localStorage.getItem(MARK_KEY)).toBeNull();
    } finally {
      full.mockRestore();
    }
  });
});
