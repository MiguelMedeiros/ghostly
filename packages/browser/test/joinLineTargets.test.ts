import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { myPin, type PinsHost } from "../src/engine/pins";
import { Reactions } from "../src/engine/reactions";
import type { StoredMessage } from "../src/shared/types";
// covers: chat.reactions.wire, chat.pins.wire, chat.replies.wire

/**
 * A 1:1 chat's joined lines ("👋 Bob joined", each side's) are drawn as the app's own lines, and the app offers no
 * reaction, pin or reply on them (`replyTarget`). The engine refuses them too, as it refuses their forward, so a client
 * that asks it (the CLI) sends none to the contact. A text of the contact's in those words that is no joined line, and
 * a group's message in them, are messages like any other.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const wire = (c: string) => c.repeat(22);
const chatRows = (linkId: string): StoredMessage[] => [
  // The contact's joined line (the engine took it as one), mine (by its words), and the contact's text in those words later.
  { linkId, id: `peer_${wire("A")}`, wireId: wire("A"), text: "👋 Bob joined", sender: "peer", joinLine: true, timestamp: 1, via: "datalink" },
  { linkId, id: `me_${wire("B")}`, wireId: wire("B"), text: "👋 Alice joined", sender: "me", timestamp: 2, via: "datalink" },
  { linkId, id: `peer_${wire("C")}`, wireId: wire("C"), text: "👋 Bob joined", sender: "peer", timestamp: 3, via: "datalink" },
];
const groupRow = (linkId: string): StoredMessage => ({ linkId, id: "k1:0:1", text: "👋 Bob joined", sender: "peer", member: "k1", timestamp: 4, via: "datalink" });

describe("a 1:1 chat's joined line", () => {
  it("takes no reaction of mine; the contact's text in its words and a group's message do", async () => {
    const chat = "join-chat", group = "group:g", rows = [...chatRows(chat), groupRow(group)];
    const reactions = new Reactions({
      messages: async (id: string) => rows.filter(r => r.linkId === id),
      message: async (id: string, messageId: string) => rows.find(r => r.linkId === id && r.id === messageId),
      patch: async (id: string, messageId: string, change: (m: StoredMessage) => Partial<StoredMessage> | null) => {
        const i = rows.findIndex(r => r.linkId === id && r.id === messageId), patch = change(rows[i]);
        if (patch) rows[i] = { ...rows[i], ...patch };
        return rows[i];
      },
      changed: vi.fn(), notify: vi.fn(),
    });
    for (const id of [`peer_${wire("A")}`, wire("A"), `me_${wire("B")}`, wire("B")]) {
      expect(await reactions.mine(chat, id, "👍"), id).toEqual({ error: "That message is not in this chat, or takes no reaction" });
    }
    expect(rows.slice(0, 2).map(r => r.reactions)).toEqual([undefined, undefined]);
    // One said before this refusal (an older app's) is taken back.
    rows[0] = { ...rows[0], reactions: { me: { e: "👍", n: 1, at: 1 } } };
    expect(await reactions.mine(chat, `peer_${wire("A")}`, "")).toMatchObject({ reaction: { id: wire("A"), e: "" } });
    expect(await reactions.mine(chat, `peer_${wire("C")}`, "👍")).toMatchObject({ reaction: { id: wire("C"), e: "👍" } });
    expect(await reactions.mine(group, "k1:0:1", "👍")).toMatchObject({ reaction: { id: "k1:0:1", e: "👍" } });
  });

  it("cannot be pinned; the contact's text in its words and a group's message can", async () => {
    const chat = "join-pins", group = "group:g", rows = [...chatRows(chat), groupRow(group)];
    const pins: PinsHost = { messages: async (id) => rows.filter(r => r.linkId === id), message: async (id, messageId) => rows.find(r => r.linkId === id && r.id === messageId), rows: async () => [] };
    for (const id of [`peer_${wire("A")}`, wire("A"), `me_${wire("B")}`, wire("B")]) {
      expect(await myPin(pins, chat, id, false, undefined, 5), id).toEqual({ error: "That message is not in this chat, or cannot be pinned" });
    }
    expect(await myPin(pins, chat, `peer_${wire("C")}`, false, undefined, 5)).toMatchObject({ id: wire("C"), messageId: `peer_${wire("C")}` });
    expect(await myPin(pins, group, "k1:0:1", false, undefined, 5)).toMatchObject({ id: "k1:0:1", messageId: "k1:0:1" });
  });

  it("cannot be replied to; the contact's text in its words and a group's message can", async () => {
    const chat = `join-replies-${crypto.randomUUID()}`, group = `group:${crypto.randomUUID()}`;
    for (const row of [...chatRows(chat), groupRow(group)]) await db.putMessage(row);
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false });
    cleanup.push(async () => { await node.shutdown(); await db.deleteLink(chat); await db.deleteLink(group); });
    const replyFor = (linkId: string, id: string) => (node as unknown as { replyFor(l: string, m: string): Promise<unknown> }).replyFor(linkId, id);
    for (const id of [`peer_${wire("A")}`, wire("A"), `me_${wire("B")}`, wire("B")]) {
      expect(await replyFor(chat, id), id).toBe("That message is not in this chat, or cannot be replied to");
    }
    expect(await replyFor(chat, `peer_${wire("C")}`)).toMatchObject({ id: wire("C"), snippet: "👋 Bob joined", messageId: `peer_${wire("C")}` });
    expect(await replyFor(group, "k1:0:1")).toMatchObject({ id: "k1:0:1", member: "k1" });
  });
});
