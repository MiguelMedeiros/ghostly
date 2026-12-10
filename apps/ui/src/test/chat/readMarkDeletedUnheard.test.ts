import { describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { getUnreadCount, loadSession, markSessionAsRead } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";

// covers: chat.paired.storage

/*
 * A chat's read mark counts rows (`read_<id>`) and names the last one read (`read_id_<id>`). A delete for everyone
 * takes its row's place out of that count only on a page that held the row. The extension's peer runs with no tab open:
 * the contact deleted a message read there and sent another, and the next tab got the chat without it, its old place
 * still counted, so the new message read as read. A chat whole on a page is counted again up to the message read, or,
 * that one deleted too, up to its time, which the mark keeps now (`read_at_<id>`).
 */

// The real sync (the setup stubs it out).
vi.unmock("@ghostly/browser/platform/sync");

const NOW = Date.now();
const N = 50;
const PAGE = 400;

const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

/**
 * A chat as a tab finds it: metadata only, read up to its message `read` (the newest one then), the mark's time kept
 * unless `untimed` (a mark from before it was).
 */
async function readChat(id: string, read: number, { untimed = false } = {}) {
  const peer = id.repeat(52);
  const linkId = `link-${id}`;
  const row = (i: number): StoredMessage => ({ linkId, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW - 10_000_000 + i * 1_000, via: "datalink" });
  const meta: ChatSession = { id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: peer, encKeyB64: "enc", createdAt: NOW - 20_000_000, messages: [] };
  localStorage.setItem(`ghostly_${id}`, JSON.stringify(meta));
  localStorage.setItem(`ghostly_read_${id}`, String(read));
  localStorage.setItem(`ghostly_read_id_${id}`, `peer_${read - 1}`);
  if (!untimed) localStorage.setItem(`ghostly_read_at_${id}`, String(row(read - 1).timestamp));
  fakeEngine.update({ links: [linkView({ id: linkId, peerPubKeyZ32: peer, profile: "paired-chat/1" })] });
  const { startSessionSync } = await import("@ghostly/browser/platform/sync");
  startSessionSync();
  await tick();
  return { linkId, row };
}

/** Rows 0..n-1 but those named, as the engine holds them after a delete for everyone. */
const without = (row: (i: number) => StoredMessage, n: number, ...gone: number[]) =>
  Array.from({ length: n }, (_, i) => row(i)).filter((_, i) => !gone.includes(i));

describe("a read mark when a read message was deleted for everyone where no page held it", () => {
  it("counts the message after it unread, in a chat whose whole list comes at once", async () => {
    const { linkId, row } = await readChat("a", N);
    fakeEngine.messages(linkId, without(row, N + 1, N - 1), [`peer_${N - 1}`]);
    await tick();
    const chat = loadSession("a")!;
    expect(chat.messages).toHaveLength(N);
    expect(getUnreadCount(chat)).toBe(1);
    // Back on the row before the one deleted, the time kept.
    expect(localStorage.getItem("ghostly_read_a")).toBe(String(N - 1));
    expect(localStorage.getItem("ghostly_read_id_a")).toBe(`peer_${N - 2}`);
    expect(localStorage.getItem("ghostly_read_at_a")).toBe(String(row(N - 1).timestamp));
  });

  it("counts each message after it unread, in a long chat: its newest page, then its whole history", async () => {
    const { linkId, row } = await readChat("b", 2 * PAGE);
    // Two read rows deleted, one of them the last read, and PAGE + 3 new: the read one is not on the newest page.
    const all = without(row, 3 * PAGE + 3, 10, 2 * PAGE - 1);
    fakeEngine.newestPage(linkId, all.slice(-PAGE));
    await tick();
    expect(fakeEngine.historyAsks).toEqual([linkId]);
    fakeEngine.messages(linkId, all, ["peer_10", `peer_${2 * PAGE - 1}`]);
    await tick();
    const chat = loadSession("b")!;
    expect(chat.older).toBeUndefined();
    expect(getUnreadCount(chat)).toBe(PAGE + 3);
    expect(localStorage.getItem("ghostly_read_b")).toBe(String(2 * PAGE - 2));
  });

  it("counts the messages after it unread when an older read one was deleted, up to the message read", async () => {
    const { linkId, row } = await readChat("c", N, { untimed: true });
    fakeEngine.messages(linkId, without(row, N + 2, 3), ["peer_3"]);
    await tick();
    expect(getUnreadCount(loadSession("c")!)).toBe(2);
    expect(localStorage.getItem("ghostly_read_c")).toBe(String(N - 1));
    expect(localStorage.getItem("ghostly_read_id_c")).toBe(`peer_${N - 1}`);
    expect(localStorage.getItem("ghostly_read_at_c")).toBe(String(row(N - 1).timestamp));
  });

  it("leaves a mark that counts its message's place, and one made before its time was kept", async () => {
    const kept = await readChat("d", N);
    fakeEngine.messages(kept.linkId, without(kept.row, N + 2));
    await tick();
    expect(localStorage.getItem("ghostly_read_d")).toBe(String(N));
    expect(getUnreadCount(loadSession("d")!)).toBe(2);

    // The message read is gone and no time says where it was: the mark stays as it is.
    const untimed = await readChat("f", N, { untimed: true });
    fakeEngine.messages(untimed.linkId, without(untimed.row, N + 1, N - 1), [`peer_${N - 1}`]);
    await tick();
    expect(localStorage.getItem("ghostly_read_f")).toBe(String(N));
  });

  it("is never raised: a late row placed before the message read stays unread", async () => {
    const { linkId, row } = await readChat("g", N);
    // The mark counts one row less than its message's place: a row that came late, placed before it.
    localStorage.setItem("ghostly_read_g", String(N - 1));
    fakeEngine.messages(linkId, without(row, N + 1));
    await tick();
    expect(localStorage.getItem("ghostly_read_g")).toBe(String(N - 1));
    expect(getUnreadCount(loadSession("g")!)).toBe(2);
  });

  it("keeps the time of the message read with the mark", async () => {
    const { linkId, row } = await readChat("e", 5);
    fakeEngine.messages(linkId, without(row, 8));
    await tick();
    expect(getUnreadCount(loadSession("e")!)).toBe(3);
    markSessionAsRead("e");
    expect(localStorage.getItem("ghostly_read_e")).toBe("8");
    expect(localStorage.getItem("ghostly_read_id_e")).toBe("peer_7");
    expect(localStorage.getItem("ghostly_read_at_e")).toBe(String(row(7).timestamp));
  });
});
