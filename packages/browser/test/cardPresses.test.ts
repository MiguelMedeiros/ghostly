import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommunitySession, createIdentity, createLink, readStatusCard } from "@ghostly/core";
import { db } from "../src/engine/db";
import { GhostlyNode } from "../src/engine/node";
import { CARD_PRESSES_MAX } from "../src/engine/nodeTypes";
import { STORES, transact } from "../src/shared/idb";
import type { MessagePress, StoredMessage } from "../src/shared/types";
// covers: chat.buttons.wire

/**
 * What the engine keeps of the presses on my cards with a `once` button (`ChatOps.cardPresses`, WISP 406 · Message
 * Buttons): a cache of the history, so it goes with a deleted chat, a group that ended here, a message deleted or
 * edited, and past `CARD_PRESSES_MAX` cards; a card pressed again after it went is read from the history again, and
 * a contact who already answered it still cannot answer twice.
 */

const fixtureTransport = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };

type Presses = Map<string, Map<string, { id: string; button: string }[]>>;
type Internals = {
  chatOps: { cardPresses: Presses; oncePress(reply: StoredMessage, original: StoredMessage): Promise<MessagePress | undefined> };
  forgetGroupMessage(chat: string, id: string): Promise<void>;
};

const ask = (extra: Record<string, unknown> = {}) => readStatusCard({ kind: "buttons", id: "ask-1", buttons: [{ id: "yes", label: "Yes", once: true }, { id: "no", label: "No", once: true }, { id: "more", label: "Tell me more" }], ...extra })!;
const wire = (prefix: string, i: number) => `${prefix}${String(i).padStart(21, "0")}`;

beforeEach(async () => {
  const names = [STORES.settings, STORES.links, STORES.groups, STORES.messages];
  await transact(names, stores => { for (const name of names) stores[name].clear(); });
});

afterEach(() => { vi.restoreAllMocks(); });

/** A node offline with two chats (`a`, `b`) and a community (`g`), and the way to put cards of mine and answers in them. */
async function setup() {
  await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  const [a, b] = ["cards-a", "cards-b"];
  for (const id of [a, b]) {
    await db.putLink({ ...createLink().mine, id, profile: "paired-chat/1", participationSeed: createIdentity().seedB64, createdAt: 1, pairedPeerKey: createIdentity().pubKeyZ32, peerTrust: { version: 1 } });
  }
  const community = CommunitySession.create("Cards Community", 1_000);
  await db.putGroup({ id: community.id, createdAt: 1_000, community });
  const g = `group:${community.id}`;
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
    { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false });
  await node.start();
  const internals = node as unknown as Internals;
  const at = Date.now() - 3_600_000;
  /** My cards `from`..`to` (excluded) in a chat, stored together. */
  const cards = async (linkId: string, from: number, to: number) => {
    const rows: StoredMessage[] = [];
    for (let i = from; i < to; i++) {
      const group = linkId.startsWith("group:");
      rows.push({ linkId, id: group ? `me:1:${i}` : `me_${wire("C", i)}`, ...(!group && { wireId: wire("C", i) }), text: `Question ${i}?`, sender: "me", timestamp: at + i, via: "datalink", delivery: "delivered", card: ask() });
    }
    await transact([STORES.messages], stores => { for (const row of rows) stores[STORES.messages].put(row); });
    return rows;
  };
  /** A contact's (or a member's) answer to a card, its press weighed as `resolveReply` does, then kept with it. */
  const answer = async (original: StoredMessage, id: string, label: string, button: string, member?: string) => {
    const reply: StoredMessage = { linkId: original.linkId, id, text: label, sender: "peer", timestamp: Date.now(), via: "datalink", ...(member && { member }),
      replyTo: { id: original.wireId ?? original.id, snippet: original.text, from: "me", messageId: original.id, button } };
    const press = await internals.chatOps.oncePress(reply, original);
    await db.putMessage(press ? { ...reply, press } : reply);
    return press;
  };
  const kept = () => [...internals.chatOps.cardPresses.keys()];
  return { node, internals, a, b, g, cards, answer, kept };
}

describe("the presses kept for my once-button cards", () => {
  it("go with a deleted chat, and with a group that ended here: only that chat's", async () => {
    const t = await setup();
    try {
      const [inA] = await t.cards(t.a, 0, 1), [inB] = await t.cards(t.b, 0, 1), [inG] = await t.cards(t.g, 0, 1);
      expect(await t.answer(inA!, `peer_${wire("Y", 0)}`, "Yes", "yes")).toMatchObject({ button: "yes" });
      expect(await t.answer(inB!, `peer_${wire("Y", 1)}`, "Yes", "yes")).toMatchObject({ button: "yes" });
      expect(await t.answer(inG!, `${"m".repeat(52)}:1:1`, "Yes", "yes", "m".repeat(52))).toMatchObject({ button: "yes" });
      expect(t.kept()).toEqual([`${t.a}\n${inA!.id}`, `${t.b}\n${inB!.id}`, `${t.g}\n${inG!.id}`]);
      t.node.removeLink({ linkId: t.a });
      expect(t.kept()).toEqual([`${t.b}\n${inB!.id}`, `${t.g}\n${inG!.id}`]);
      t.node.groupHistoryGone(t.g.slice("group:".length));
      expect(t.kept()).toEqual([`${t.b}\n${inB!.id}`]);
    } finally {
      await t.node.shutdown();
    }
  });

  it("go with a message deleted for everyone, or edited, and a press after is weighed against the history again", async () => {
    const t = await setup();
    try {
      const [gone, edited, other] = await t.cards(t.a, 0, 3), [inG] = await t.cards(t.g, 0, 1);
      for (const [i, card] of [gone!, edited!, other!].entries()) expect(await t.answer(card, `peer_${wire("Y", i)}`, "Yes", "yes")).toMatchObject({ button: "yes" });
      const member = "m".repeat(52);
      expect(await t.answer(inG!, `${member}:1:1`, "Yes", "yes", member)).toMatchObject({ button: "yes" });
      expect(await t.node.removeMessage({ linkId: t.a, messageId: gone!.id })).toMatchObject({ error: null });
      expect(t.kept()).not.toContain(`${t.a}\n${gone!.id}`);
      // A member's or my own removal of a group's message, as it is applied here.
      await t.internals.forgetGroupMessage(t.g, inG!.id);
      expect(t.kept()).not.toContain(`${t.g}\n${inG!.id}`);
      // The question edited (its buttons may change): read again at its next press, which the answer before still refuses.
      expect(await t.node.editMessage({ linkId: t.a, messageId: edited!.id, text: "Question 1, again?", card: ask({ chosen: "no" }) })).toMatchObject({ error: null });
      expect(t.kept()).toEqual([`${t.a}\n${other!.id}`]);
      const now = (await db.getMessage(t.a, edited!.id))!;
      expect(await t.answer(now, `peer_${wire("N", 1)}`, "No", "no")).toBeUndefined();
      expect(t.internals.chatOps.cardPresses.get(`${t.a}\n${edited!.id}`)?.get("")).toEqual([{ id: `peer_${wire("Y", 1)}`, button: "yes" }]);
    } finally {
      await t.node.shutdown();
    }
  });

  it(`keep the newest ${CARD_PRESSES_MAX} cards pressed; one that went still takes no second answer from who answered it`, async () => {
    const t = await setup();
    try {
      const rows = await t.cards(t.a, 0, CARD_PRESSES_MAX + 1);
      for (let i = 0; i < CARD_PRESSES_MAX; i++) expect(await t.answer(rows[i]!, `peer_${wire("Y", i)}`, "Yes", "yes")).toMatchObject({ button: "yes" });
      expect(t.kept()).toHaveLength(CARD_PRESSES_MAX);
      // The first card pressed again (refused: answered already) is now the newest pressed.
      expect(await t.answer(rows[0]!, `peer_${wire("N", 0)}`, "No", "no")).toBeUndefined();
      expect(await t.answer(rows[CARD_PRESSES_MAX]!, `peer_${wire("Y", CARD_PRESSES_MAX)}`, "Yes", "yes")).toMatchObject({ button: "yes" });
      expect(t.kept()).toHaveLength(CARD_PRESSES_MAX);
      expect(t.kept()).not.toContain(`${t.a}\n${rows[1]!.id}`);
      expect(t.kept()).toContain(`${t.a}\n${rows[0]!.id}`);
      // The card that went, pressed again by the contact who answered it: read from the history, still refused.
      expect(await t.answer(rows[1]!, `peer_${wire("N", 1)}`, "No", "no")).toBeUndefined();
      expect(await t.answer(rows[1]!, `peer_${wire("M", 1)}`, "Tell me more", "more")).toBeUndefined();
      expect(t.internals.chatOps.cardPresses.get(`${t.a}\n${rows[1]!.id}`)?.get("")).toEqual([{ id: `peer_${wire("Y", 1)}`, button: "yes" }]);
      expect(t.kept()).toHaveLength(CARD_PRESSES_MAX);
    } finally {
      await t.node.shutdown();
    }
  }, 60_000);
});
