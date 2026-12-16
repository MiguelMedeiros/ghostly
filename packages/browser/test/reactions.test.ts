import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhostLink, REACTION_LIMITS, createIdentity, createLink, identityFromSeedB64, type PairingState, type WireReaction } from "@ghostly/core";
import { FEEDBACK_KEPT, GhostlyNode, type NodeEvents } from "../src/engine/node";
import { db } from "../src/engine/db";
import { Reactions, latestReaction, noteAfterChange, noteIfStanding } from "../src/engine/reactions";
import { STORES, fileStore, transact } from "../src/shared/idb";
import type { AttentionEvent } from "../src/shared/rpc";
import type { StoredMessage, WaitingReaction } from "../src/shared/types";
import { FakeNativeNet, fakeDescriptor } from "./helpers/fakeNative";
// covers: chat.reactions.wire, groups.protocol.reactions

/**
 * Reactions in the engine (WISP 400 § Reactions): a real node and its contact's link over a stand-in for Iroh. What the
 * node says names a message as both sides know it and waits until the contact confirms it; what it receives is kept on
 * the row, one per person, the highest number winning.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function setup(contactOptions: { reactionsSupport?: boolean; take?: boolean; onMessageChanges?: NodeEvents["onMessageChanges"]; onMessages?: NodeEvents["onMessages"]; before?: (id: string) => Promise<void> } = {}) {
  const net = new FakeNativeNet();
  const invitation = createLink();
  const [mine, theirs] = [createIdentity().seedB64, createIdentity().seedB64];
  const id = `reactions-${crypto.randomUUID()}`;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await db.putLink({ ...invitation.mine, id, profile: "paired-chat/1", participationSeed: mine, createdAt: 1,
    pairedPeerKey: identityFromSeedB64(theirs).pubKeyZ32, peerTrust: { version: 1 },
    peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
    peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "contact") } });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const attention: AttentionEvent[] = [];
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: contactOptions.onMessages ?? vi.fn(), onCallSignal: vi.fn(), onAttention: event => { attention.push(event); },
    ...(contactOptions.onMessageChanges && { onMessageChanges: contactOptions.onMessageChanges }) },
    { transport, automaticWallets: false, nativeTransports: { "iroh/1": async () => net.endpoint("iroh/1", "app") } });
  let contactState: PairingState = { status: "connecting" };
  const contactGot: WireReaction[] = [];
  const receipts: number[] = [];
  const contact = new GhostLink({
    params: { ...invitation.invite, profile: "paired-chat/1" }, rtcAvailable: false,
    pairing: { credentials: { seedB64: theirs, peerKey: identityFromSeedB64(mine).pubKeyZ32 }, pinPeer: async () => {} },
    native: { preferred: "iroh/1", fallback: true, peerTransports: ["iroh/1"], peerFallback: true, peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "app") } },
    transport, createPeerConnection: () => { throw new Error("No WebRTC here"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    reactionsSupport: contactOptions.reactionsSupport ?? true,
    events: {
      onPairingState: state => { contactState = state; },
      onReaction: reaction => { contactGot.push(reaction); return contactOptions.take ?? true; },
      onReactionReceipt: n => { receipts.push(n); },
    },
  });
  contact.registerEndpoint(net.endpoint("iroh/1", "contact"));
  cleanup.push(async () => { await contact.stop(false); await node.shutdown(); await db.deleteLink(id); });
  await contactOptions.before?.(id);
  await node.start();
  node.setActiveLink({ linkId: id });
  const view = () => node.getState().links.find(l => l.id === id)!;
  await vi.waitFor(() => expect(view().availableTransports).toHaveLength(1));
  void contact.connect(5_000).catch(() => {});
  await vi.waitFor(() => expect([view().pairing?.status, contactState.status]).toEqual(["ready", "ready"]));
  const messages = () => db.getMessages(id);
  const row = async (text: string) => { await vi.waitFor(async () => expect((await messages()).find(m => m.text === text)).toBeDefined()); return (await messages()).find(m => m.text === text)!; };
  const pending = async () => (await db.getLinks()).find(l => l.id === id)?.reactionsOut ?? [];
  const agreed = () => vi.waitFor(() => expect(contact.supportsReactions).toBe(contactOptions.reactionsSupport ?? true));
  return { node, contact, id, contactGot, receipts, attention, messages, row, view, pending, agreed };
}

describe("what the pages hear", () => {
  it("is the row that changed, never the whole history, when the host takes changes; a host that does not gets the whole", async () => {
    const changes: [string, { messages: StoredMessage[]; deleted: string[] }][] = [];
    const whole = vi.fn();
    const t = await setup({ onMessageChanges: (linkId, change) => { changes.push([linkId, change]); }, onMessages: whole });
    await t.agreed();
    expect(await t.contact.sendMessage("first")).toBeNull();
    expect(await t.contact.sendMessage("second")).toBeNull();
    const second = await t.row("second");
    await vi.waitFor(() => expect(changes.map(([, c]) => c.messages.map(m => m.text))).toEqual([["first"], ["second"]]));
    expect(changes.every(([linkId, c]) => linkId === t.id && !c.deleted.length)).toBe(true);

    changes.length = 0;
    expect(await t.node.react({ linkId: t.id, messageId: second.id, emoji: "👍" })).toEqual({ error: null });
    expect(changes).toHaveLength(1);
    expect(changes[0]![1].messages.map(m => [m.id, m.reactions?.me?.e])).toEqual([[second.id, "👍"]]);

    changes.length = 0;
    t.node.deleteMessage({ linkId: t.id, messageId: second.id });
    await vi.waitFor(() => expect(changes).toEqual([[t.id, { messages: [], deleted: [second.id] }]]));
    expect(t.view().lastMessageAt).toBe((await t.row("first")).timestamp);
    expect(whole).not.toHaveBeenCalled();
  });
});

describe("reacting over the live link", () => {
  it("names the contact's message by its wire id, shows it here at once and keeps it until the contact confirms it", async () => {
    const t = await setup();
    await t.agreed();
    expect(await t.contact.sendMessage("lunch at noon?")).toBeNull();
    const original = await t.row("lunch at noon?");
    expect(await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" })).toEqual({ error: null });
    expect((await t.row("lunch at noon?")).reactions?.me).toMatchObject({ e: "👍" });
    await vi.waitFor(() => expect(t.contactGot).toHaveLength(1));
    expect(t.contactGot[0]).toMatchObject({ id: original.id.replace(/^peer_/, ""), e: "👍" });
    await vi.waitFor(async () => expect(await t.pending()).toEqual([]));
    expect(t.view().lastReaction).toMatchObject({ by: "me", emoji: "👍", snippet: "lunch at noon?", mine: false });
    // A reaction to someone else's message is no news to anyone here.
    expect(t.attention.filter(e => e.type === "reaction")).toEqual([]);
  });

  it("replaces, then takes back: each with a higher number, the contact sees the latest", async () => {
    const t = await setup();
    await t.agreed();
    await t.contact.sendMessage("hey");
    const original = await t.row("hey");
    await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" });
    await t.node.react({ linkId: t.id, messageId: original.id, emoji: "❤" });
    await t.node.react({ linkId: t.id, messageId: original.id, emoji: "" });
    await vi.waitFor(() => expect(t.contactGot.map(r => r.e)).toEqual(["👍", "❤️", ""]));
    const [a, b, c] = t.contactGot.map(r => r.n);
    expect(a < b && b < c).toBe(true);
    expect((await t.row("hey")).reactions?.me).toMatchObject({ e: "", n: c });
    await vi.waitFor(async () => expect(await t.pending()).toEqual([]));
    // Nothing of mine to take back now.
    expect((await t.node.react({ linkId: t.id, messageId: original.id, emoji: "" })).error).toBeTruthy();
  });

  it("refuses what is not one emoji, or not a message of this chat", async () => {
    const t = await setup();
    await t.contact.sendMessage("hi");
    const original = await t.row("hi");
    await db.addMessage({ linkId: "another-chat", id: "me_other", wireId: "O".repeat(22), text: "x", sender: "me", timestamp: 1, via: "datalink" });
    for (const emoji of ["ok", "👍👍", "a👍", "x".repeat(64)]) expect((await t.node.react({ linkId: t.id, messageId: original.id, emoji })).error).toBeTruthy();
    for (const messageId of ["me_other", "O".repeat(22), "nope", ""]) expect((await t.node.react({ linkId: t.id, messageId, emoji: "👍" })).error).toBeTruthy();
    expect((await t.node.react({ linkId: "no-such-chat", messageId: original.id, emoji: "👍" })).error).toBeTruthy();
    expect(await t.pending()).toEqual([]);
  });

  it("reactions of mine naming ids no message goes by read the chat whole once in a run, not each", async () => {
    // Each read the chat's whole history for the id both sides know: 0.6-0.8 s a call at 100,000 messages. Now once,
    // for the rows that go by another id than their own.
    const t = await setup();
    await t.contact.sendMessage("hi");
    const original = await t.row("hi");
    const whole = vi.spyOn(db, "getMessages");
    try {
      const errors = [];
      for (const messageId of ["me_typo", "Z".repeat(22), "Y".repeat(22), "nope"]) errors.push((await t.node.react({ linkId: t.id, messageId, emoji: "👍" })).error);
      expect(whole.mock.calls.filter(([chat]) => chat === t.id)).toHaveLength(0);
      expect(errors).toEqual(Array(4).fill("That message is not in this chat, or takes no reaction"));
    } finally {
      whole.mockRestore();
    }
    expect((await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" })).error).toBeNull();
  });

  it("keeps my highest number on the chat's record in the same write: a run's first reaction reads no history for it", async () => {
    // A one-shot `react` is a new run each time, and each read the chat whole for my highest number in it: 1.2-1.5 s
    // and 364 MB at 100,000 messages. The clock went back an hour since that number: the next still goes past it.
    // The pages take changed rows (`onMessageChanges`), as the CLI's and the app's do: no whole history for them.
    const ahead = Date.now() + 3_600_000;
    const t = await setup({ onMessageChanges: vi.fn(), before: id => db.patchLink(id, { reactionsLast: ahead }) });
    await t.contact.sendMessage("hi");
    const original = await t.row("hi");
    const kept = async () => (await db.getLinks()).find(l => l.id === t.id)?.reactionsLast;
    const whole = vi.spyOn(db, "getMessages");
    try {
      expect(await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" })).toEqual({ error: null });
      expect(whole.mock.calls.filter(([chat]) => chat === t.id)).toHaveLength(0);
    } finally {
      whole.mockRestore();
    }
    expect((await t.row("hi")).reactions?.me?.n).toBe(ahead + 1);
    expect(await kept()).toBe(ahead + 1);
  });

  it("a chat from before keeps no highest number of mine: its history is read once, and the number kept from then on", async () => {
    const t = await setup({ onMessageChanges: vi.fn() });
    await t.contact.sendMessage("hi");
    await t.contact.sendMessage("there");
    const [hi, there] = [await t.row("hi"), await t.row("there")];
    const kept = async () => (await db.getLinks()).find(l => l.id === t.id)?.reactionsLast;
    const mine = async (id: string) => (await db.getMessage(t.id, id))?.reactions?.me?.n;
    expect(await kept()).toBeUndefined();
    const whole = vi.spyOn(db, "getMessages");
    try {
      await t.node.react({ linkId: t.id, messageId: hi.id, emoji: "👍" });
      expect(whole.mock.calls.filter(([chat]) => chat === t.id)).toHaveLength(1);
      expect(await kept()).toBe(await mine(hi.id));
      await t.node.react({ linkId: t.id, messageId: there.id, emoji: "🎉" });
      expect(whole.mock.calls.filter(([chat]) => chat === t.id)).toHaveLength(1);
      expect(await kept()).toBe(await mine(there.id));
    } finally {
      whole.mockRestore();
    }
    // One of mine from my other device, synced onto a row with a higher number, raises it; a lower one does not.
    const now = (await kept())!;
    await t.node.chatOps.mineSynced(t.id, now + 1_000);
    expect(await kept()).toBe(now + 1_000);
    await t.node.chatOps.mineSynced(t.id, now);
    expect(await kept()).toBe(now + 1_000);
  });

  it("a contact's reaction lands on the row under `peer`, the latest number winning, and mine stays mine", async () => {
    const t = await setup();
    await t.agreed();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "the plan: friday" });
    const mine = (await t.messages()).find(m => m.id === sent.messageId)!;
    await t.node.react({ linkId: t.id, messageId: mine.id, emoji: "🙏" });
    expect(t.contact.sendReaction({ id: mine.wireId!, e: "😂", n: 50 })).toBeNull();
    await vi.waitFor(() => expect(t.receipts).toContain(50));
    // An older one arriving late changes nothing, and is still confirmed.
    expect(t.contact.sendReaction({ id: mine.wireId!, e: "😢", n: 40 })).toBeNull();
    await vi.waitFor(() => expect(t.receipts).toContain(40));
    let row = await t.row("the plan: friday");
    expect(row.reactions?.peer).toMatchObject({ e: "😂", n: 50 });
    expect(row.reactions?.me).toMatchObject({ e: "🙏" });
    // Taken back: kept as empty, so an older one cannot bring it back.
    t.contact.sendReaction({ id: mine.wireId!, e: "", n: 60 });
    t.contact.sendReaction({ id: mine.wireId!, e: "😮", n: 55 });
    await vi.waitFor(() => expect(t.receipts).toContain(55));
    row = await t.row("the plan: friday");
    expect(row.reactions?.peer).toMatchObject({ e: "", n: 60 });
    // Someone reacted to my message: one quiet notice for the 😂, none for what changed nothing.
    expect(t.attention.filter(e => e.type === "reaction")).toHaveLength(1);
    expect(t.attention.find(e => e.type === "reaction")?.linkId).toBe(t.id);
    expect(t.attention.filter(e => e.type === "message")).toEqual([]);
  });

  it("a contact flipping its reaction is heard each time, and what this engine keeps to hear a fact once stays bounded", async () => {
    const t = await setup();
    await t.agreed();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "lunch?" });
    const mine = (await t.messages()).find(m => m.id === sent.messageId)!;
    for (let n = 1; n <= 6; n++) expect(t.contact.sendReaction({ id: mine.wireId!, e: n % 2 ? "👍" : "❤️", n })).toBeNull();
    await vi.waitFor(() => expect(t.receipts).toContain(6));
    expect(t.attention.filter(e => e.type === "reaction")).toHaveLength(6);
    // Past the window, the next ones: each is a new fact, so what is kept to hear it once forgets the oldest.
    const heard = t.node as unknown as { feedbackIds: Set<string>; feedback(type: AttentionEvent["type"], id: string, linkId?: string): void };
    for (let n = 7; n <= 3 * FEEDBACK_KEPT; n++) heard.feedback("reaction", `${t.id}:${mine.id}:peer:${n}`, t.id);
    expect(heard.feedbackIds.size).toBe(FEEDBACK_KEPT);
    expect(t.attention.filter(e => e.type === "reaction")).toHaveLength(3 * FEEDBACK_KEPT);
    // The newest are still heard once.
    heard.feedback("reaction", `${t.id}:${mine.id}:peer:${3 * FEEDBACK_KEPT}`, t.id);
    expect(t.attention.filter(e => e.type === "reaction")).toHaveLength(3 * FEEDBACK_KEPT);
  });

  it("a reaction taken back leaves the chat list's line: the one before it is shown again, or none", async () => {
    const t = await setup();
    await t.agreed();
    await t.node.sendMessage({ linkId: t.id, text: "lunch?" });
    await t.node.sendMessage({ linkId: t.id, text: "dinner?" });
    const [lunch, dinner] = [await t.row("lunch?"), await t.row("dinner?")];
    t.contact.sendReaction({ id: lunch.wireId!, e: "😂", n: 10 });
    await vi.waitFor(() => expect(t.receipts).toContain(10));
    t.contact.sendReaction({ id: dinner.wireId!, e: "👍", n: 20 });
    await vi.waitFor(() => expect(t.receipts).toContain(20));
    expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "👍", snippet: "dinner?" });
    t.contact.sendReaction({ id: dinner.wireId!, e: "", n: 30 });
    await vi.waitFor(() => expect(t.receipts).toContain(30));
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "😂", snippet: "lunch?" }));
    t.contact.sendReaction({ id: lunch.wireId!, e: "", n: 40 });
    await vi.waitFor(() => expect(t.receipts).toContain(40));
    await vi.waitFor(() => expect(t.view().lastReaction).toBeUndefined());
  });

  it("the reaction shown again after one is taken back is found by its row, the chat read whole only past those this run showed", async () => {
    const t = await setup({ onMessageChanges: () => {} });
    await t.agreed();
    for (const text of ["breakfast?", "lunch?", "dinner?"]) await t.node.sendMessage({ linkId: t.id, text });
    const [breakfast, lunch, dinner] = [await t.row("breakfast?"), await t.row("lunch?"), await t.row("dinner?")];
    const says = async (to: StoredMessage, e: string, n: number) => {
      t.contact.sendReaction({ id: to.wireId!, e, n });
      await vi.waitFor(() => expect(t.receipts).toContain(n));
    };
    await says(breakfast, "😂", 10);
    await says(lunch, "👍", 20);
    await says(dinner, "🙏", 30);
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ emoji: "🙏", snippet: "dinner?" }));
    const whole = vi.spyOn(db, "getMessages");
    const reads = () => whole.mock.calls.filter(([chat]) => chat === t.id).length;
    // One that is not the one shown is taken back, then the one shown: the one before both is shown again.
    await says(lunch, "", 40);
    await says(dinner, "", 50);
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "😂", snippet: "breakfast?" }));
    expect(reads()).toBe(0);
    // Past what this run showed, none is left: the chat had none at start, and each since was shown here.
    await says(breakfast, "", 60);
    await vi.waitFor(() => expect(t.view().lastReaction).toBeUndefined());
    expect(reads()).toBe(0);
    whole.mockRestore();
  });

  it("a contact flipping the chat's only reaction on and off never reads the chat whole: none stood at start or since", async () => {
    const t = await setup({ onMessageChanges: () => {} });
    await t.agreed();
    const texts = Array.from({ length: 10 }, (_, i) => `meal ${i}?`);
    for (const text of texts) await t.node.sendMessage({ linkId: t.id, text });
    const rows = await Promise.all(texts.map(text => t.row(text)));
    let n = 0;
    const says = async (to: StoredMessage, e: string) => {
      t.contact.sendReaction({ id: to.wireId!, e, n: ++n });
      await vi.waitFor(() => expect(t.receipts).toContain(n));
    };
    const whole = vi.spyOn(db, "getMessages");
    const reads = () => whole.mock.calls.filter(([chat]) => chat === t.id).length;
    // 28 frames in all: within the 30 a window takes.
    for (let i = 0; i < 3; i++) {
      await says(rows[0]!, "👍");
      await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ emoji: "👍", snippet: "meal 0?" }));
      await says(rows[0]!, "");
      await vi.waitFor(() => expect(t.view().lastReaction).toBeUndefined());
    }
    expect(reads()).toBe(0);
    // Past the notes this run keeps, the oldest is known only to the history: read once for it, and once to find none left.
    for (const row of rows) await says(row, "🙏");
    for (const row of [...rows].reverse()) {
      await says(row, "");
      const left = rows.indexOf(row) - 1;
      await vi.waitFor(() => expect(t.view().lastReaction?.snippet).toBe(left < 0 ? undefined : `meal ${left}?`));
    }
    expect(reads()).toBe(2);
    await says(rows[3]!, "👍");
    await says(rows[3]!, "");
    await vi.waitFor(() => expect(t.view().lastReaction).toBeUndefined());
    expect(reads()).toBe(2);
    whole.mockRestore();
  });

  /**
   * A chat of `count` messages of mine stored before the start: past 256, the page a start reads, its history is not
   * read whole then. `reacted` gives the contact's reaction on a message by its index: its emoji and its time after `at`.
   */
  async function started(reacted: Record<number, [string, number]>, count = 200) {
    const at = Date.now() - 86_400_000;
    const row = (id: string, i: number): StoredMessage => ({ linkId: id, id: `me_seed${i}`, wireId: `w${String(i).padStart(15, "0")}`, text: `meal ${i}?`, sender: "me", timestamp: at + i * 1000, delivery: "delivered", via: "datalink" });
    const t = await setup({
      onMessageChanges: () => {},
      before: async id => {
        for (let i = 0; i < count; i++) {
          const r = reacted[i];
          await db.putMessage({ ...row(id, i), ...(r && { reactions: { peer: { e: r[0], n: r[1], at: at + r[1] } } }) });
        }
      },
    });
    await t.agreed();
    const whole = vi.spyOn(db, "getMessages");
    cleanup.push(async () => whole.mockRestore());
    let n = 1000;
    const takesBack = async (i: number) => {
      t.contact.sendReaction({ id: row(t.id, i).wireId!, e: "", n: ++n });
      await vi.waitFor(() => expect(t.receipts).toContain(n));
    };
    return { ...t, takesBack, reads: () => whole.mock.calls.filter(([chat]) => chat === t.id).length };
  }

  it("after a start that read the whole chat, the reactions before the one shown are its others: taking it back reads no history", async () => {
    // A start (a restart, a CLI one-shot, a reload) showed the chat's latest reaction and kept none before it: taking it
    // back, or deleting its message, read the chat whole again for the one before.
    const t = await started({ 197: ["😂", 10], 198: ["👍", 20], 199: ["🙏", 30] });
    expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "🙏", snippet: "meal 199?" });
    await t.takesBack(199);
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "👍", snippet: "meal 198?" }));
    await t.takesBack(198);
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "😂", snippet: "meal 197?" }));
    expect(t.reads()).toBe(0);
    // Its message deleted here: none kept before it, the history is looked at then.
    await t.node.deleteMessage({ linkId: t.id, messageId: "me_seed197" });
    await vi.waitFor(() => expect(t.view().lastReaction).toBeUndefined());
    expect(t.reads()).toBe(1);
  });

  it("after a start, the reactions kept before the one shown go by when they were made, the newest REACTION_NOTES_KEPT", async () => {
    // Twelve, the newest made on the oldest message: the one before each is the one made before it, whatever its message.
    const reacted = Object.fromEntries(Array.from({ length: 12 }, (_, k) => [188 + k, ["👍", 100 - k]])) as Record<number, [string, number]>;
    const t = await started(reacted);
    expect(t.view().lastReaction).toMatchObject({ snippet: "meal 188?" });
    for (let k = 0; k < 9; k++) {
      await t.takesBack(188 + k);
      await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ snippet: `meal ${189 + k}?` }));
      // The ninth goes past the eight kept: only the history knows the one before it.
      expect(t.reads()).toBe(k < 8 ? 0 : 1);
    }
  });

  it("after a start that read only the newest page, taking back the reaction shown brings back the newest one still there, outside that page too", async () => {
    // The page's other reactions were kept as those shown before it: one made later to an older message, outside the
    // page, never was, and the line went back to the page's older one.
    const t = await started({ 0: ["😮", 50], 298: ["👍", 20], 299: ["🙏", 30] }, 300);
    expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "🙏", snippet: "meal 299?" });
    await t.takesBack(299);
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "😮", snippet: "meal 0?" }));
    await t.takesBack(0);
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ by: "peer", emoji: "👍", snippet: "meal 298?" }));
  });

  it("a contact's reactions to my files and to payments, one right after another, each land as they come", async () => {
    // A file of mine is `me_<its time>` here and goes by its own wire id on the wire, a payment by its id: past the first,
    // each waited for the chat's next whole read, 10 s on, and was lost if the app stopped meanwhile.
    const pictures = ["pictureWire01", "pictureWire02", "pictureWire03", "pictureWire04"];
    const t = await setup({ before: async id => {
      for (const [i, wire] of pictures.entries()) {
        const file = { id: `${id}-out-${wire}`, name: `p${i}.png`, size: 10, mime: "image/png" };
        await fileStore.put({ id: file.id, linkId: id, direction: "out", wireId: wire, createdAt: 1, metadata: { ...file, timestamp: 100 + i } });
        await db.addMessage({ linkId: id, id: `me_${100 + i}`, text: file.name, sender: "me", timestamp: 100 + i, via: "datalink", file });
      }
      const paid = { id: "paymentOfMine01", linkId: id, kind: "payment", direction: "out", amount: 21, unit: "sat", state: "settled", createdAt: 200 } as const;
      const asked = { ...paid, id: "requestToMe0001", kind: "request", direction: "in", state: "pending", createdAt: 201 } as const;
      await transact([STORES.payments], s => { s[STORES.payments].put(paid); s[STORES.payments].put(asked); });
      await db.addMessage({ linkId: id, id: "me_200", text: "⚡ 21 sats", sender: "me", timestamp: 200, via: "datalink", paymentId: paid.id });
      await db.addMessage({ linkId: id, id: "peer_201", text: "⚡ Requested 21 sats", sender: "peer", timestamp: 201, via: "datalink", paymentId: asked.id });
    } });
    await t.agreed();
    const named = [...pictures, "paymentOfMine01", "requestToMe0001"];
    for (const [i, id] of named.entries()) {
      expect(t.contact.sendReaction({ id, e: "❤️", n: 10 + i })).toBeNull();
      await vi.waitFor(() => expect(t.receipts).toContain(10 + i));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await vi.waitFor(async () => expect((await t.messages()).map(m => m.reactions?.peer?.e)).toEqual(named.map(() => "❤️")), { timeout: 2_000 });
  });

  it("a reaction to a message not here yet waits for it", async () => {
    const t = await setup();
    await t.agreed();
    const wire = "W".repeat(22);
    t.contact.sendReaction({ id: wire, e: "😮", n: 7 });
    await vi.waitFor(() => expect(t.receipts).toContain(7));
    // Confirmed once on the chat's record: a stop before the message lands keeps it.
    const waiting = async () => (await db.getLinks()).find(l => l.id === t.id)?.reactionsWaiting;
    expect((await waiting())?.map(w => w.reaction)).toEqual([{ id: wire, e: "😮", n: 7 }]);
    expect(await t.contact.sendMessage("surprise", Date.now(), wire)).toBeNull();
    await vi.waitFor(async () => expect((await t.row("surprise")).reactions?.peer).toMatchObject({ e: "😮", n: 7 }));
    await vi.waitFor(async () => expect(await waiting()).toEqual([]));
  });

  it("a reaction that waited for its message when the app stopped lands when the message comes after the start", async () => {
    const wire = "S".repeat(22);
    const t = await setup({ before: id => db.patchLink(id, { reactionsWaiting: [{ by: "peer", reaction: { id: wire, e: "🎉", n: 5 }, until: Date.now() + 60_000 }] }) });
    await t.agreed();
    expect(await t.contact.sendMessage("after the restart", Date.now(), wire)).toBeNull();
    await vi.waitFor(async () => expect((await t.row("after the restart")).reactions?.peer).toMatchObject({ e: "🎉", n: 5 }));
  });

  it("an older app gets nothing on the session: the reaction waits here (and rides on the DHT envelopes meanwhile)", async () => {
    const t = await setup({ reactionsSupport: false });
    await vi.waitFor(() => expect(t.contact.sessionOffers.peer).not.toBeNull());
    await t.contact.sendMessage("old app");
    const original = await t.row("old app");
    expect(await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" })).toEqual({ error: null });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(t.contactGot).toEqual([]);
    expect(await t.pending()).toHaveLength(1);
    expect((await t.row("old app")).reactions?.me).toMatchObject({ e: "👍" });
  });

  it("what the contact did not take is said again on its next session", async () => {
    const t = await setup({ take: false });
    await t.agreed();
    await t.contact.sendMessage("again");
    const original = await t.row("again");
    await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" });
    await vi.waitFor(() => expect(t.contactGot).toHaveLength(1));
    expect(await t.pending()).toHaveLength(1);
  });
});

/**
 * A group keeps my highest reaction number on its record too, as a 1:1 chat does: a one-shot `group react` is a new run
 * of the engine each time, and each read the group's whole history for it, 0.13 s and 25 MB more at 20,000 messages,
 * 0.38 s and 67 MB at 50,000. A run here is a node started on the store the last one stopped.
 */
describe.each(["mesh", "community"] as const)("reacting in a %s group", (profile) => {
  const run = async () => {
    await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    // The pages take changed rows (`onMessageChanges`), as the CLI's and the app's do: no whole history for them.
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn(), onMessageChanges: vi.fn() }, { transport, automaticWallets: false });
    await node.start();
    return node;
  };
  const up = new Set<GhostlyNode>();
  const started = async () => { const node = await run(); up.add(node); cleanup.push(async () => { if (up.delete(node)) await node.shutdown(); }); return node; };
  const stop = async (node: GhostlyNode) => { up.delete(node); await node.shutdown(); };
  /** The group's history read whole for my number (`Reactions.mine`): a start's own reads of it are not counted. */
  const readsForMine = (chat: string) => {
    const reads: string[] = [];
    const getMessages = db.getMessages.bind(db);
    const spy = vi.spyOn(db, "getMessages").mockImplementation(id => {
      if (id === chat && /engine\/reactions\.ts/.test(new Error().stack ?? "")) reads.push(id);
      return getMessages(id);
    });
    return { reads, restore: () => spy.mockRestore() };
  };

  it("keeps my highest number on the group's record: the next run's first reaction reads no history for it", async () => {
    let node = await started();
    const { groupId } = await node.createGroup({ name: "Plaza", profile });
    const chat = `group:${groupId}`;
    const [hi, there] = [await node.sendGroupMessage({ groupId, text: "hi" }), await node.sendGroupMessage({ groupId, text: "there" })];
    const mine = async (sent: { messageId?: string }) => (await db.getMessage(chat, sent.messageId!))?.reactions?.me?.n;
    expect(await node.react({ linkId: chat, messageId: hi.messageId!, emoji: "👍" })).toMatchObject({ error: null });
    const first = await mine(hi);
    await stop(node);
    // As the next run reads it: a group keeps it in its record's small row (`GroupLight`), a private group's or a community's.
    const kept = async () => { const next = await started(); const n = next.groups.record(groupId)?.reactionsLast; await stop(next); return n; };
    expect(await kept()).toBe(first);

    node = await started();
    const whole = readsForMine(chat);
    try {
      expect(await node.react({ linkId: chat, messageId: there.messageId!, emoji: "🎉" })).toMatchObject({ error: null });
      expect(whole.reads).toHaveLength(0);
    } finally {
      whole.restore();
    }
    const second = await mine(there);
    expect(second).toBeGreaterThan(first!);
    // One of mine from my other device, synced with a higher number, raises it; a lower one does not.
    await node.chatOps.mineSynced(chat, second! + 1_000);
    await node.chatOps.mineSynced(chat, second!);
    await stop(node);
    expect(await kept()).toBe(second! + 1_000);
  });

  it("a group from before keeps no number of mine: its history is read once, and the number kept from then on", async () => {
    let node = await started();
    const { groupId } = await node.createGroup({ name: "Plaza", profile });
    const chat = `group:${groupId}`;
    const [hi, there] = [await node.sendGroupMessage({ groupId, text: "hi" }), await node.sendGroupMessage({ groupId, text: "there" })];
    await stop(node);
    // As the next run reads it: a group keeps it in its record's small row (`GroupLight`), a private group's or a community's.
    const kept = async () => { const next = await started(); const n = next.groups.record(groupId)?.reactionsLast; await stop(next); return n; };
    expect(await kept()).toBeUndefined();

    node = await started();
    // Synced before any is kept: nothing kept from it, the history says it.
    await node.chatOps.mineSynced(chat, 5);
    const whole = readsForMine(chat);
    try {
      await node.react({ linkId: chat, messageId: hi.messageId!, emoji: "👍" });
      await node.react({ linkId: chat, messageId: there.messageId!, emoji: "🎉" });
      expect(whole.reads).toHaveLength(1);
    } finally {
      whole.restore();
    }
    await stop(node);
    expect(await kept()).toBe((await db.getMessage(chat, there.messageId!))?.reactions?.me?.n);
  });

  it("a change and a take-back of my reaction read no history in the next run: a private group keeps when I joined", async () => {
    // Each one-shot `group react <g> <msg> ""` is a new run, and read the whole group for when I joined under my key.
    let node = await started();
    const { groupId } = await node.createGroup({ name: "Plaza", profile });
    const chat = `group:${groupId}`;
    const [hi, there] = [await node.sendGroupMessage({ groupId, text: "hi" }), await node.sendGroupMessage({ groupId, text: "there" })];
    expect(await node.react({ linkId: chat, messageId: hi.messageId!, emoji: "👍" })).toMatchObject({ error: null });
    expect(await node.react({ linkId: chat, messageId: there.messageId!, emoji: "👀" })).toMatchObject({ error: null });
    const me = node.groups.view(groupId)?.myKey;
    await stop(node);

    // The first change ever in a group from before it was kept reads it once (none in a community, which takes no
    // reaction of mine from a former key); after it, the group keeps the time (a private group in its small row).
    node = await started();
    let whole = readsForMine(chat);
    try {
      expect(await node.react({ linkId: chat, messageId: hi.messageId!, emoji: "🎉" })).toMatchObject({ error: null });
      expect(whole.reads).toHaveLength(profile === "mesh" ? 1 : 0);
    } finally {
      whole.restore();
    }
    await stop(node);

    node = await started();
    expect(node.groups.record(groupId)?.joinedUnder).toEqual(profile === "mesh" ? { key: me, at: 0 } : undefined);
    whole = readsForMine(chat);
    try {
      expect(await node.react({ linkId: chat, messageId: hi.messageId!, emoji: "❤️" })).toMatchObject({ error: null });
      expect(await node.react({ linkId: chat, messageId: there.messageId!, emoji: "" })).toMatchObject({ error: null });
      expect(whole.reads).toHaveLength(0);
    } finally {
      whole.restore();
    }
    expect((await db.getMessage(chat, hi.messageId!))?.reactions?.me?.e).toBe("❤️");
    expect((await db.getMessage(chat, there.messageId!))?.reactions?.me?.e).toBe("");
  });
});

describe("the reactions store", () => {
  const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: "group:g", id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
  function memory(rows: StoredMessage[]) {
    const changed: string[] = [];
    let now = 1_000;
    const host = {
      messages: async (chat: string) => rows.filter(r => r.linkId === chat),
      patch: async (chat: string, id: string, change: (m: StoredMessage) => Partial<StoredMessage> | null) => {
        const i = rows.findIndex(r => r.linkId === chat && r.id === id);
        if (i < 0) return undefined;
        const patch = change(rows[i]);
        if (patch) rows[i] = { ...rows[i], ...patch };
        return rows[i];
      },
      changed: (chat: string) => { changed.push(chat); },
      notify: vi.fn(),
      now: () => now,
    };
    return { reactions: new Reactions(host), host, changed, tick: (ms: number) => { now += ms; } };
  }

  it("finds the message a reaction names by its row alone when it can, else in the whole chat, and tells which row changed", async () => {
    const rows = [
      row({ linkId: "chat", id: "peer_AAAAAAAAAAAAAAAA", text: "theirs" }),
      row({ linkId: "chat", id: "me_BBBBBBBBBBBBBBBB", sender: "me", text: "mine" }),
      row({ linkId: "chat", id: "me_1", sender: "me", text: "a file", wireId: "fileWireId01" }),
      row({ id: "k:0:1", member: "k", text: "in the group" }),
    ];
    const { reactions, host } = memory(rows);
    const whole = vi.spyOn(host, "messages");
    const changedRows: string[] = [];
    Object.assign(host, {
      message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id),
      changed: (chat: string, id: string) => { changedRows.push(`${chat} ${id}`); },
    });
    expect(await reactions.receive("chat", "peer", { id: "AAAAAAAAAAAAAAAA", e: "👍", n: 1 })).toBe("applied");
    expect(await reactions.receive("chat", "peer", { id: "BBBBBBBBBBBBBBBB", e: "😂", n: 2 })).toBe("applied");
    expect(await reactions.receive("group:g", "p", { id: "k:0:1", e: "🙏", n: 1 })).toBe("applied");
    expect(whole).not.toHaveBeenCalled();
    expect(await reactions.receive("chat", "peer", { id: "fileWireId01", e: "❤️", n: 3 })).toBe("applied");
    expect(whole).toHaveBeenCalledOnce();
    expect(changedRows).toEqual(["chat peer_AAAAAAAAAAAAAAAA", "chat me_BBBBBBBBBBBBBBBB", "group:g k:0:1", "chat me_1"]);
    expect(rows.map(r => Object.values(r.reactions ?? {})[0]?.e)).toEqual(["👍", "😂", "❤️", "🙏"]);
  });

  it("takes at most REACTION_LIMITS.receive a window from one group member", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const [ana, bo] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
      const rows = [row({ id: `${ana}:0:1`, member: ana, text: "hello group" })];
      const { reactions, tick } = memory(rows);
      const outcomes: string[] = [];
      for (let n = 1; n <= REACTION_LIMITS.receive + 5; n++) outcomes.push(await reactions.receive("group:g", bo, { id: `${ana}:0:1`, e: "👍", n }));
      expect(outcomes.filter(o => o === "applied")).toHaveLength(REACTION_LIMITS.receive);
      // Past the window they wait for the next one, and nothing more is written in this one.
      expect(outcomes.slice(-5)).toEqual(Array(5).fill("waiting"));
      expect(rows[0].reactions?.[bo]).toMatchObject({ n: REACTION_LIMITS.receive });
      // Another member has a window of its own, and the window passes.
      expect(await reactions.receive("group:g", ana, { id: `${ana}:0:1`, e: "😂", n: 1 })).toBe("applied");
      tick(REACTION_LIMITS.windowMs);
      await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs);
      expect(rows[0].reactions?.[bo]).toMatchObject({ e: "👍", n: REACTION_LIMITS.receive + 5 });
      expect(await reactions.receive("group:g", bo, { id: `${ana}:0:1`, e: "🙏", n: 100 })).toBe("applied");
    } finally { vi.useRealTimers(); }
  });

  it("a group forgotten takes its members' windows with it, and only its own: g1 leaves g10's", async () => {
    // Its members' windows stayed in memory for the rest of the run, one per member ever heard from, after `seen` went.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const members = Array.from({ length: 12 }, () => createIdentity().pubKeyZ32), [first] = members;
      const rows = ["group:g1", "group:g10"].map(linkId => row({ linkId, id: `${first}:0:1`, member: first, text: "hello group" }));
      const { reactions } = memory(rows);
      const pace = () => (reactions as unknown as { memberPace: Map<string, unknown> }).memberPace;
      const of = (chat: string) => [...pace().keys()].filter(key => key.startsWith(`${chat}\n`)).length;
      for (const chat of ["group:g1", "group:g10"]) for (const by of members) expect(await reactions.receive(chat, by, { id: `${first}:0:1`, e: "👍", n: 1 })).toBe("applied");
      // One member spends its whole window in g1.
      for (let n = 2; n <= REACTION_LIMITS.receive + 1; n++) await reactions.receive("group:g1", first, { id: `${first}:0:1`, e: "👍", n });
      expect([of("group:g1"), of("group:g10"), pace().size]).toEqual([12, 12, 24]);
      reactions.forget("group:g1");
      expect([of("group:g1"), of("group:g10"), pace().size]).toEqual([0, 12, 12]);
      // Joined again under the same id, it starts with a window of its own.
      expect(await reactions.receive("group:g1", first, { id: `${first}:0:1`, e: "😂", n: 1_000 })).toBe("applied");
      reactions.forget("group:g10");
      reactions.forget("group:g1");
      expect(pace().size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("on hubs, the copy of a member's reaction from its second hub spends no place in that member's window", async () => {
    // A member on hubs hears another member's reaction from each hub it has an edge with: 30 reactions came as 60, and
    // the copies took half the window, so 15 of them showed 10 s late.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const [ana, bo] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
      const rows = Array.from({ length: REACTION_LIMITS.receive }, (_, i) => row({ id: `${ana}:0:${i}`, member: ana, text: `message ${i}` }));
      const { reactions } = memory(rows);
      const burst = rows.map((_, i) => ({ id: `${ana}:0:${i}`, e: "👍", n: i + 1 }));
      // As the two hubs' frames come: interleaved, each taken before the last is written.
      const outcomes = await Promise.all(burst.flatMap(r => [reactions.receive("group:g", bo, r), reactions.receive("group:g", bo, { ...r })]));
      expect(outcomes.filter(o => o === "applied")).toHaveLength(REACTION_LIMITS.receive);
      expect(outcomes.filter(o => o === "stale")).toHaveLength(REACTION_LIMITS.receive);
      expect(rows.filter(r => r.reactions?.[bo])).toHaveLength(REACTION_LIMITS.receive);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("a group member's reaction already shown, heard again after a restart, gives its place in the window back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const [ana, bo] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
      const rows = Array.from({ length: REACTION_LIMITS.receive + 1 }, (_, i) => row({ id: `${ana}:0:${i}`, member: ana, text: `message ${i}` }));
      rows[0].reactions = { [bo]: { e: "👍", n: 1, at: 1 } };
      const { reactions } = memory(rows);
      expect(await reactions.receive("group:g", bo, { id: `${ana}:0:0`, e: "👍", n: 1 })).toBe("stale");
      const outcomes: string[] = [];
      for (let i = 1; i <= REACTION_LIMITS.receive; i++) outcomes.push(await reactions.receive("group:g", bo, { id: `${ana}:0:${i}`, e: "😂", n: i + 1 }));
      expect(outcomes).toEqual(Array(REACTION_LIMITS.receive).fill("applied"));
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("a group member's reactions past the window are kept for the next one, the newest per message: a catch-up's burst loses none", async () => {
    // A community's catch-up hands back every reaction a member made while this one was away, at once, and a frame it
    // handed is never handed again: the ten past the thirty a window takes were dropped for good.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const [ana, bo] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
      const rows = Array.from({ length: 40 }, (_, i) => row({ id: `${ana}:0:${i}`, member: ana, text: `message ${i}` }));
      const { reactions, tick } = memory(rows);
      const outcomes: string[] = [];
      for (let i = 0; i < 40; i++) outcomes.push(await reactions.receive("group:g", bo, { id: `${ana}:0:${i}`, e: "👍", n: i + 1 }));
      expect(outcomes.slice(0, REACTION_LIMITS.receive)).toEqual(Array(REACTION_LIMITS.receive).fill("applied"));
      expect(outcomes.slice(REACTION_LIMITS.receive)).toEqual(Array(10).fill("waiting"));
      expect(rows.filter(r => r.reactions?.[bo])).toHaveLength(REACTION_LIMITS.receive);
      // A newer one for a message that waits takes its place; an older one changes nothing.
      expect(await reactions.receive("group:g", bo, { id: `${ana}:0:39`, e: "😂", n: 100 })).toBe("waiting");
      expect(await reactions.receive("group:g", bo, { id: `${ana}:0:39`, e: "🙏", n: 50 })).toBe("stale");
      tick(REACTION_LIMITS.windowMs);
      await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs);
      expect(rows.filter(r => r.reactions?.[bo])).toHaveLength(40);
      expect(rows[39].reactions?.[bo]).toMatchObject({ e: "😂", n: 100 });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("keeps REACTION_LIMITS.held reactions past the window per group, drops a member's once it is out of the group, and nothing after a stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const [ana, bo, cy] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
      const count = REACTION_LIMITS.receive + REACTION_LIMITS.held + 5;
      const rows = Array.from({ length: count }, (_, i) => row({ id: `${ana}:0:${i}`, member: ana, text: `message ${i}` }));
      const { reactions, host, tick } = memory(rows);
      const members = new Set([ana, bo, cy]);
      Object.assign(host, { believed: (_chat: string, by: string) => members.has(by) });
      const outcomes: string[] = [];
      for (let i = 0; i < count; i++) outcomes.push(await reactions.receive("group:g", bo, { id: `${ana}:0:${i}`, e: "👍", n: i + 1 }));
      expect(outcomes.filter(o => o === "waiting")).toHaveLength(REACTION_LIMITS.held + 5);
      // The oldest that waited made room for the newest: a window later, 30 more are shown and the rest still wait.
      tick(REACTION_LIMITS.windowMs);
      await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs);
      expect(rows.filter(r => r.reactions?.[bo])).toHaveLength(2 * REACTION_LIMITS.receive);
      expect(rows[REACTION_LIMITS.receive].reactions, "the oldest five past the room are gone").toBeUndefined();
      expect(rows[REACTION_LIMITS.receive + 5].reactions?.[bo]).toMatchObject({ n: REACTION_LIMITS.receive + 6 });
      // Removed meanwhile: what waited from that member is not shown.
      members.delete(bo);
      tick(REACTION_LIMITS.windowMs);
      await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs);
      expect(rows.filter(r => r.reactions?.[bo])).toHaveLength(2 * REACTION_LIMITS.receive);
      expect(vi.getTimerCount()).toBe(0);
      // Stopped with some waiting: no timer is left and nothing more is written.
      for (let i = 0; i < REACTION_LIMITS.receive + 3; i++) await reactions.receive("group:g", cy, { id: `${ana}:0:${i}`, e: "😮", n: i + 1 });
      expect(vi.getTimerCount()).toBe(1);
      reactions.stop();
      expect(vi.getTimerCount()).toBe(0);
      tick(REACTION_LIMITS.windowMs);
      await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs);
      expect(rows.filter(r => r.reactions?.[cy])).toHaveLength(REACTION_LIMITS.receive);
    } finally { vi.useRealTimers(); }
  });

  it("a member's reactions past the room for those that wait push out its own, not another member's", async () => {
    // Bo's catch-up burst waits for the next windows; Cy says more than the room on messages that are not there.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const [ana, bo, cy] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
      const rows = Array.from({ length: 100 }, (_, i) => row({ id: `${ana}:0:${i}`, member: ana, text: `message ${i}` }));
      const { reactions, tick } = memory(rows);
      for (let i = 0; i < 100; i++) await reactions.receive("group:g", bo, { id: `${ana}:0:${i}`, e: "👍", n: i + 1 });
      for (let i = 0; i < REACTION_LIMITS.receive + REACTION_LIMITS.held + 30; i++) await reactions.receive("group:g", cy, { id: `${cy}:0:${i}`, e: "😂", n: i + 1 });
      for (let w = 0; w < 4; w++) { tick(REACTION_LIMITS.windowMs); await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs); }
      expect(rows.filter(r => r.reactions?.[bo])).toHaveLength(100);
      reactions.stop();
    } finally { vi.useRealTimers(); }
  });

  it("a group member's reaction that waited for its message is not shown once that member is out of the group", async () => {
    // As one that waited for its window: the message came after the admin removed the member who reacted to it.
    const [ana, bo, cy] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
    const rows: StoredMessage[] = [];
    const { reactions, host } = memory(rows);
    const members = new Set([ana, bo, cy]);
    Object.assign(host, { believed: (_chat: string, by: string) => members.has(by) });
    expect(await reactions.receive("group:g", bo, { id: `${ana}:0:0`, e: "👍", n: 1 })).toBe("waiting");
    expect(await reactions.receive("group:g", cy, { id: `${ana}:0:0`, e: "😂", n: 1 })).toBe("waiting");
    members.delete(bo);
    const message = row({ id: `${ana}:0:0`, member: ana, text: "late" });
    rows.push(message);
    await reactions.stored(message);
    expect(rows[0].reactions).toEqual({ [cy]: expect.objectContaining({ e: "😂", n: 1 }) });
  });

  it("keeps one reaction per member per message in a group, by member key", async () => {
    const [ana, bo] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
    const rows = [row({ id: `${ana}:0:1`, member: ana, text: "hello group" }), row({ id: `${bo}:0:1`, member: bo, sender: "me", text: "mine" })];
    const { reactions, host, tick } = memory(rows);
    expect(await reactions.receive("group:g", bo, { id: `${ana}:0:1`, e: "👍", n: 5 })).toBe("applied");
    expect(await reactions.receive("group:g", ana, { id: `${ana}:0:1`, e: "😂", n: 3 })).toBe("applied");
    expect(await reactions.receive("group:g", bo, { id: `${ana}:0:1`, e: "🙏", n: 4 })).toBe("stale");
    expect(rows[0].reactions).toMatchObject({ [bo]: { e: "👍", n: 5 }, [ana]: { e: "😂", n: 3 } });
    // A reaction to my message: a notice; to someone else's: none.
    expect(host.notify).not.toHaveBeenCalled();
    tick(1);
    await reactions.receive("group:g", ana, { id: `${bo}:0:1`, e: "❤️", n: 9 });
    expect(host.notify).toHaveBeenCalledTimes(1);
    expect(latestReaction(rows)).toMatchObject({ by: ana, emoji: "❤️", snippet: "mine", mine: true });
    // Mine, by the message's id here, in a group.
    const out = await reactions.mine("group:g", `${ana}:0:1`, "🙏");
    expect(out).toMatchObject({ reaction: { id: `${ana}:0:1`, e: "🙏" } });
    expect(rows[0].reactions?.me?.e).toBe("🙏");
  });

  it("a reaction waits five minutes for its message, the newest per person, and then is dropped", async () => {
    const rows: StoredMessage[] = [];
    const { reactions, tick } = memory(rows);
    expect(await reactions.receive("group:g", "p", { id: "k:0:1", e: "👍", n: 2 })).toBe("waiting");
    expect(await reactions.receive("group:g", "p", { id: "k:0:1", e: "😂", n: 1 })).toBe("stale");
    expect(await reactions.receive("group:g", "p", { id: "k:0:1", e: "😮", n: 3 })).toBe("waiting");
    rows.push(row({ id: "k:0:1", member: "k" }));
    await reactions.stored(rows[0]);
    expect(rows[0].reactions?.p).toMatchObject({ e: "😮", n: 3 });
    expect(await reactions.receive("group:g", "p", { id: "k:0:2", e: "👍", n: 4 })).toBe("waiting");
    tick(REACTION_LIMITS.bufferMs + 1_000);
    rows.push(row({ id: "k:0:2", member: "k" }));
    await reactions.stored(rows[1]);
    expect(rows[1].reactions).toBeUndefined();
  });

  it("in a group, a member's reaction whose wait for its message ended, or that found no room to wait, is taken when said again", async () => {
    // A member says its reactions again as an edge to it opens: the copy of one that waited past five minutes for its
    // message, or was dropped past a sender's room, was called stale for the rest of the run.
    const [ana, bo] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
    const rows: StoredMessage[] = [];
    const { reactions, tick } = memory(rows);
    const late = { id: `${ana}:0:late`, e: "👍", n: 1 };
    expect(await reactions.receive("group:g", bo, late)).toBe("waiting");
    tick(REACTION_LIMITS.bufferMs + 1_000);
    rows.push(row({ id: late.id, member: ana }));
    await reactions.stored(rows[0]);
    expect(rows[0].reactions).toBeUndefined();
    expect(await reactions.receive("group:g", bo, { ...late })).toBe("applied");
    expect(rows[0].reactions?.[bo]).toMatchObject({ e: "👍", n: 1 });
    for (let i = 0; i < REACTION_LIMITS.buffer; i++) {
      if (i % REACTION_LIMITS.receive === 0) tick(REACTION_LIMITS.windowMs);
      expect(await reactions.receive("group:g", bo, { id: `${ana}:0:${i}`, e: "👍", n: 2 })).toBe("waiting");
    }
    tick(REACTION_LIMITS.windowMs);
    const past = { id: `${ana}:0:past`, e: "😂", n: 2 };
    expect(await reactions.receive("group:g", bo, past)).toBe("dropped");
    rows.push(row({ id: past.id, member: ana }));
    await reactions.stored(rows[1]);
    expect(await reactions.receive("group:g", bo, { ...past })).toBe("applied");
    expect(rows[1].reactions?.[bo]).toMatchObject({ e: "😂", n: 2 });
    // A copy of one waiting still is no newer: it waits once, and its message landing shows it once.
    expect(await reactions.receive("group:g", bo, { id: `${ana}:0:0`, e: "👍", n: 2 })).toBe("stale");
  });

  it("in a group, a reaction to a message not here yet waits after a lookup by id, and its message landing never reads the whole chat", async () => {
    // A member back in a group hears the others' latest reactions as each edge opens, before the catch-up brings the
    // messages they name: each one read the whole history to wait, and again when its message came.
    const rows = [row({ id: "k:0:1", member: "k", text: "here already" })];
    const { reactions, host } = memory(rows);
    Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id) });
    const whole = vi.spyOn(host, "messages");
    expect(await reactions.receive("group:g", "a", { id: "k:0:2", e: "👍", n: 1 })).toBe("waiting");
    expect(await reactions.receive("group:g", "b", { id: "k:0:2", e: "😂", n: 1 })).toBe("waiting");
    expect(await reactions.receive("group:g", "a", { id: "k:0:1", e: "🙏", n: 2 })).toBe("applied");
    rows.push(row({ id: "k:0:2", member: "k", text: "came late" }));
    await reactions.stored(rows[1]);
    expect(rows[1].reactions).toMatchObject({ a: { e: "👍", n: 1 }, b: { e: "😂", n: 1 } });
    expect(whole).not.toHaveBeenCalled();
  });

  it("a contact's reactions not found by their row read the chat whole once a while, not once each, and still land", async () => {
    // A contact can name ids that never were at the session's pace: each read a long chat whole.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rows = [
        row({ linkId: "chat", id: "me_1", sender: "me", text: "a file", wireId: "fileWireId01" }),
        row({ linkId: "chat", id: "me_2", sender: "me", text: "another file", wireId: "fileWireId02" }),
      ];
      const { reactions, host, tick } = memory(rows);
      Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id) });
      const whole = vi.spyOn(host, "messages");
      expect(await reactions.receive("chat", "peer", { id: "fileWireId01", e: "👍", n: 1 })).toBe("applied");
      for (let i = 0; i < 20; i++) expect(await reactions.receive("chat", "peer", { id: `neverHere${i}`.padEnd(16, "x"), e: "👍", n: 2 + i })).toBe("waiting");
      expect(whole).toHaveBeenCalledOnce();
      // A file's row named by its wire id meanwhile waits for the next read, with the others.
      expect(await reactions.receive("chat", "peer", { id: "fileWireId02", e: "❤️", n: 30 })).toBe("waiting");
      // Ten seconds on: one read for all that waited.
      tick(10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(whole).toHaveBeenCalledTimes(2);
      expect(rows.map(r => r.reactions?.peer?.e)).toEqual(["👍", "❤️"]);
      expect(rows[1].reactions?.peer).toMatchObject({ n: 30 });
      // Taken from the wait: it does not land again when its row is stored.
      await reactions.stored(rows[1]);
      expect(whole).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("a contact's reaction to a message not here yet is on disk before it is confirmed, and still lands after a stop", async () => {
    // It was kept in memory only, and confirmed: a stop before its message landed lost it, and the contact never says it again.
    const rows: StoredMessage[] = [];
    let disk: WaitingReaction[] = [];
    const { reactions, host } = memory(rows);
    Object.assign(host, { keep: async (_chat: string, waiting: WaitingReaction[]) => { disk = waiting; } });
    expect(await reactions.receive("chat", "peer", { id: "AAAAAAAAAAAAAAAA", e: "😮", n: 7 })).toBe("waiting");
    expect(await reactions.receive("chat", "peer", { id: "BBBBBBBBBBBBBBBB", e: "👍", n: 8 })).toBe("waiting");
    expect(disk.map(w => w.reaction.n)).toEqual([7, 8]);
    reactions.stop();
    // The next start: one of the two messages landed before the stop wrote its reaction, the other comes now.
    const again = memory(rows);
    Object.assign(again.host, { keep: async (_chat: string, waiting: WaitingReaction[]) => { disk = waiting; } });
    rows.push(row({ linkId: "chat", id: "peer_AAAAAAAAAAAAAAAA", text: "landed before the stop" }));
    await again.reactions.restore("chat", disk, rows);
    expect(rows[0].reactions?.peer).toMatchObject({ e: "😮", n: 7 });
    expect(disk.map(w => w.reaction.n)).toEqual([8]);
    rows.push(row({ linkId: "chat", id: "peer_BBBBBBBBBBBBBBBB", text: "comes after the start" }));
    await again.reactions.stored(rows[1]);
    expect(rows[1].reactions?.peer).toMatchObject({ e: "👍", n: 8 });
    expect(disk).toEqual([]);
    // One whose wait ended while stopped is let go; a group's wait stays in memory.
    expect(await again.reactions.receive("chat", "peer", { id: "CCCCCCCCCCCCCCCC", e: "👍", n: 9 })).toBe("waiting");
    const third = memory(rows);
    const kept = vi.fn(async () => {});
    Object.assign(third.host, { keep: kept });
    third.tick(REACTION_LIMITS.bufferMs + 1_000);
    await third.reactions.restore("chat", disk, rows);
    expect(kept).toHaveBeenLastCalledWith("chat", []);
    expect(await third.reactions.receive("group:g", "m", { id: "k:0:1", e: "👍", n: 1 })).toBe("waiting");
    expect(kept).toHaveBeenCalledOnce();
  });

  it("a contact's reaction that could not be kept on disk is not confirmed", async () => {
    const { reactions, host } = memory([]);
    Object.assign(host, { keep: async () => { throw new Error("disk full"); } });
    expect(await reactions.receive("chat", "peer", { id: "AAAAAAAAAAAAAAAA", e: "😮", n: 7 })).toBe("dropped");
  });

  it("has room for so many waiting per sender in a chat", async () => {
    const { reactions, tick } = memory([]);
    for (let i = 0; i < REACTION_LIMITS.buffer; i++) {
      if (i && i % REACTION_LIMITS.receive === 0) tick(REACTION_LIMITS.windowMs);
      expect(await reactions.receive("group:g", "m", { id: `k:0:${i}`, e: "👍", n: 1 })).toBe("waiting");
    }
    expect(await reactions.receive("group:g", "m", { id: "k:0:one-more", e: "👍", n: 1 })).toBe("dropped");
    // Another member's room is its own.
    expect(await reactions.receive("group:g", "other", { id: "k:0:1", e: "👍", n: 1 })).toBe("waiting");
  });

  it("keeps what every member says again to a member back in a busy group until the catch-up brings the messages", async () => {
    // Seven members each say their latest 32 again as their edges open (20 a window, as a sender says them), naming
    // messages the catch-up brings over a minute later: before, 64 waited for the whole chat, a minute, and 64 of 224 showed.
    const rows: StoredMessage[] = [];
    const { reactions, tick } = memory(rows);
    const members = Array.from({ length: 7 }, (_, i) => `member${i}`);
    const outcomes: string[] = [];
    for (const [first, last] of [[0, REACTION_LIMITS.send], [REACTION_LIMITS.send, 32]]) {
      for (const [m, by] of members.entries()) {
        for (let i = first; i < last; i++) outcomes.push(await reactions.receive("group:g", by, { id: `k:0:${m * 32 + i}`, e: "👍", n: i + 1 }));
      }
      tick(REACTION_LIMITS.windowMs);
    }
    expect(outcomes.filter(o => o !== "waiting")).toEqual([]);
    tick(70_000);
    for (let i = 0; i < 7 * 32; i++) {
      rows.push(row({ id: `k:0:${i}`, member: "k" }));
      await reactions.stored(rows[i]);
    }
    expect(rows.filter(r => r.reactions).length).toBe(7 * 32);
  });

  it("tells whether a reaction shown before still stands on its row, with the row's text as it is now", () => {
    const message = row({ id: "k:0:1", member: "k", text: "edited since", reactions: { a: { e: "👍", n: 2, at: 50 }, b: { e: "", n: 3, at: 60 } } });
    const shown = { by: "a", emoji: "👍", at: 50, snippet: "as written", mine: false, message: "k:0:1" };
    expect(noteIfStanding(shown, message)).toEqual({ ...shown, snippet: "edited since" });
    // Replaced by another emoji, said again later, taken back, or never there.
    expect(noteIfStanding({ ...shown, emoji: "😂" }, message)).toBeUndefined();
    expect(noteIfStanding({ ...shown, at: 40 }, message)).toBeUndefined();
    expect(noteIfStanding({ ...shown, by: "b", emoji: "", at: 60 }, message)).toBeUndefined();
    expect(noteIfStanding({ ...shown, by: "c" }, message)).toBeUndefined();
  });

  it("a note says what its message is where its text is only an English fallback, and never quotes an app card's link", () => {
    const voice = row({ id: "k:0:1", text: "🎤 Voice message (0:07)", file: { id: "f1", name: "voice.webm", size: 9, mime: "audio/webm", voice: { duration: 7_000, peaks: [1, 2] } }, reactions: { a: { e: "❤️", n: 1, at: 10 } } });
    expect(latestReaction([voice])).toEqual({ at: 10, by: "a", emoji: "❤️", snippet: "🎤 Voice message (0:07)", mine: false, message: "k:0:1", kind: { voice: 7_000 } });
    const video = row({ id: "k:0:2", text: "🎬 Video (0:12)", file: { id: "f2", name: "clip.mp4", size: 9, mime: "video/mp4", video: { duration: 12_000, width: 2, height: 2 } }, reactions: { a: { e: "👍", n: 2, at: 20 } } });
    expect(latestReaction([video])?.kind).toEqual({ video: 12_000 });
    const url = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
    const card = { kind: "app" as const, id: "c", ref: "k/chess", digest: "d", sequence: 1, title: "Chess", version: "1.2.0", url, opened: true as const };
    const app = row({ id: "k:0:3", text: `🧩 Opened Chess 1.2.0 in this chat (Ghostly app)\n${url}`, card, reactions: { a: { e: "😂", n: 3, at: 30 } } });
    const note = latestReaction([app])!;
    expect(note).toMatchObject({ snippet: "🧩 Opened Chess 1.2.0 in this chat (Ghostly app)", kind: { app: { ref: "k/chess", title: "Chess", version: "1.2.0" } } });
    expect(JSON.stringify(note)).not.toContain("https://");
    // A plain text says nothing more; an edit of it to a card's message gets the card's kind.
    const text = row({ id: "k:0:4", text: "lunch?", reactions: { a: { e: "👍", n: 4, at: 40 } } });
    const plain = latestReaction([text])!;
    expect(plain).not.toHaveProperty("kind");
    expect(noteAfterChange(plain, text)).toBeUndefined();
    expect(noteAfterChange(plain, { ...app, id: "k:0:4" })).toMatchObject({ snippet: note.snippet, kind: note.kind });
    expect(noteAfterChange(note, { ...text, id: "k:0:3" })).not.toHaveProperty("kind");
    // A 1:1 chat's note says it too: the chat list holds a 1:1 chat's rows only from its newest page until it opens.
    const paired = latestReaction([{ ...voice, linkId: "l", id: "peer_x" }])!;
    expect(paired.kind).toEqual({ voice: 7_000 });
    expect(latestReaction([{ ...app, linkId: "l", id: "me_x" }])).toMatchObject({ snippet: note.snippet, kind: note.kind });
  });

  it("numbers mine past what waits to be confirmed, even when the clock goes back", async () => {
    const rows = [row({ linkId: "l", id: `peer_${"A".repeat(22)}` })];
    const { reactions } = memory(rows);
    const out = await reactions.mine("l", rows[0].id, "👍", [{ id: "B".repeat(22), e: "😂", n: 5_000 }]);
    expect(out).toMatchObject({ reaction: { id: "A".repeat(22), n: 5_001 } });
  });

  it("a new run reads no history for my highest number where the chat keeps it, and still goes past it with the clock back", async () => {
    const [a, b] = [`peer_${"A".repeat(22)}`, `peer_${"B".repeat(22)}`];
    const rows = [row({ linkId: "l", id: a, reactions: { me: { e: "👍", n: 9_000, at: 1 } } }), row({ linkId: "l", id: b })];
    // What the chat keeps (`StoredLink.reactionsLast`): above its history here, as after a row of mine was deleted.
    let kept: number | undefined = 9_500;
    // A fresh `Reactions` is a new run of the engine, as each one-shot `ghostly react` is. Its clock (1,000) is behind.
    const run = () => {
      const { reactions, host } = memory(rows);
      Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id), lastMine: () => kept });
      const n = async (id: string, emoji: string, pending: WireReaction[] = []) => {
        const out = await reactions.mine("l", id, emoji, pending);
        if ("error" in out) throw new Error(out.error);
        return out.reaction.n;
      };
      return { n, whole: vi.spyOn(host, "messages") };
    };
    let { n, whole } = run();
    expect(await n(b, "😂")).toBe(9_501);
    // Past what waits to be confirmed, too.
    expect(await n(a, "🙏", [{ id: "C".repeat(22), e: "👍", n: 9_800 }])).toBe(9_801);
    expect(whole).not.toHaveBeenCalled();
    // A chat from before keeps none: its history is read, once a run.
    kept = undefined;
    ({ n, whole } = run());
    expect(await n(b, "👀")).toBe(9_802);
    expect(await n(a, "")).toBe(9_803);
    expect(whole).toHaveBeenCalledOnce();
  });

  it("goes past a reaction of mine from my other device synced onto a row: in the run, and on its message whatever the chat keeps", async () => {
    const [a, b] = [`peer_${"A".repeat(22)}`, `peer_${"B".repeat(22)}`];
    const rows = [row({ linkId: "l", id: a, reactions: { me: { e: "👍", n: 9_000, at: 1 } } }), row({ linkId: "l", id: b })];
    const run = (kept: number | undefined) => {
      const { reactions, host } = memory(rows);
      Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id), lastMine: () => kept });
      const n = async (id: string, emoji: string) => {
        const out = await reactions.mine("l", id, emoji);
        if ("error" in out) throw new Error(out.error);
        return out.reaction.n;
      };
      return { reactions, n, whole: vi.spyOn(host, "messages") };
    };
    const first = run(9_000);
    expect(await first.n(a, "😂")).toBe(9_001);
    // Companion sync writes it on the row directly, and says so.
    rows[1] = { ...rows[1], reactions: { me: { e: "🎉", n: 12_000, at: 2 } } };
    first.reactions.syncedMine("l", 12_000);
    expect(await first.n(a, "🙏")).toBe(12_001);
    // A lower one changes nothing.
    first.reactions.syncedMine("l", 10_000);
    expect(await first.n(a, "👀")).toBe(12_002);
    // A run whose chat kept a number below it (the raise lost, or an app from before reacted): that message's own
    // number is passed still, so the contact never takes the new one as older.
    const next = run(9_001);
    expect(await next.n(b, "")).toBe(12_001);
    expect(next.whole).not.toHaveBeenCalled();
  });

  it("a reaction of mine reads the row it names; my highest number in a chat is read from its history once", async () => {
    // Each reaction of mine (and each one taken back) read and sorted the whole chat or group: for the row, which the
    // page names by its id, and for my highest number in it.
    const rows = [
      row({ linkId: "chat", id: "peer_AAAAAAAAAAAAAAAA", text: "theirs", reactions: { me: { e: "👍", n: 9_000, at: 1 } } }),
      row({ linkId: "chat", id: "me_BBBBBBBBBBBBBBBB", sender: "me", text: "mine" }),
      row({ id: "k:0:1", member: "k", text: "in the group", reactions: { me: { e: "👍", n: 7_000, at: 1 } } }),
      row({ id: "k:0:2", member: "k", text: "the next one" }),
      row({ id: "k:0:3", event: "joined", text: "" }),
    ];
    const { reactions, host } = memory(rows);
    Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id) });
    const whole = vi.spyOn(host, "messages");
    const numbers: number[] = [];
    const mine = async (chat: string, id: string, emoji: string, pending: WireReaction[] = []) => {
      const out = await reactions.mine(chat, id, emoji, pending);
      if ("error" in out) return out.error;
      numbers.push(out.reaction.n);
      return out.reaction.id;
    };
    // The clock (1,000) is behind my numbers in both: each goes past the highest of its own chat.
    expect(await mine("group:g", "k:0:2", "😂")).toBe("k:0:2");
    expect(await mine("chat", "me_BBBBBBBBBBBBBBBB", "🙏")).toBe("BBBBBBBBBBBBBBBB");
    expect(numbers).toEqual([7_001, 9_001]);
    expect(whole.mock.calls).toEqual([["group:g"], ["chat"]]);

    whole.mockClear();
    expect(await mine("group:g", "k:0:1", "🙏")).toBe("k:0:1");
    expect(await mine("group:g", "k:0:1", "")).toBe("k:0:1");
    expect(await mine("chat", "peer_AAAAAAAAAAAAAAAA", "😂")).toBe("AAAAAAAAAAAAAAAA");
    // By the id both sides know it by, as the CLI may name it; and past what still waits to be confirmed.
    expect(await mine("chat", "BBBBBBBBBBBBBBBB", "👍", [{ id: "C".repeat(16), e: "👍", n: 9_500 }])).toBe("BBBBBBBBBBBBBBBB");
    expect(await mine("chat", "peer_AAAAAAAAAAAAAAAA", "")).toBe("AAAAAAAAAAAAAAAA");
    expect(numbers.slice(2)).toEqual([7_002, 7_003, 9_002, 9_501, 9_502]);
    // What takes no reaction, or is not here, is refused without the whole group either.
    expect(await mine("group:g", "k:0:3", "👍")).toMatch(/takes no reaction/);
    // A group's refusal names the group, not a chat.
    expect(await mine("group:g", "k:0:9", "👍")).toBe("That message is not in this group, or takes no reaction");
    expect(whole).not.toHaveBeenCalled();
    expect(rows.map(r => r.reactions?.me?.e)).toEqual(["", "👍", "", "😂", undefined]);

    // A chat that is gone is read again if it ever comes back.
    reactions.forget("chat");
    expect(await mine("chat", "me_BBBBBBBBBBBBBBBB", "🙏")).toBe("BBBBBBBBBBBBBBBB");
    expect(whole.mock.calls).toEqual([["chat"]]);
    expect(numbers.at(-1)).toBe(9_503);
  });

  it("a reaction of mine finds a row by the id it goes by under another (the host's `unkeyed`), and one no row goes by reads no history", async () => {
    const rows = [
      row({ linkId: "chat", id: "me_BBBBBBBBBBBBBBBB", sender: "me", text: "mine" }),
      row({ linkId: "chat", id: "peer_1", text: "their file", wireId: "fileWireId01" }),
      row({ linkId: "other", id: "peer_2", text: "another chat's", wireId: "otherWire001" }),
    ];
    const { reactions, host } = memory(rows);
    // What the host keeps of the chat's rows by another id: one of them deleted since.
    const unkeyed = new Map([["fileWireId01", "peer_1"], ["goneWireId01", "peer_9"]]);
    Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id), unkeyed: (chat: string) => chat === "chat" ? Promise.resolve(unkeyed) : undefined });
    const whole = vi.spyOn(host, "messages");
    const mine = async (id: string) => { const out = await reactions.mine("chat", id, "👍"); return "error" in out ? out.error : out.reaction.id; };
    // My highest number in the chat is read from its history once, as before.
    expect(await mine("BBBBBBBBBBBBBBBB")).toBe("BBBBBBBBBBBBBBBB");
    whole.mockClear();
    expect(await mine("fileWireId01")).toBe("fileWireId01");
    for (const id of ["me_typo", "neverWasHere", "goneWireId01", "otherWire001"]) expect(await mine(id)).toBe("That message is not in this chat, or takes no reaction");
    expect(whole).not.toHaveBeenCalled();
    expect(rows.map(r => r.reactions?.me?.e)).toEqual(["👍", "👍", undefined]);
  });

  it("in a private group I was removed from and invited back to, refuses to change or take back a reaction of mine from before", async () => {
    // Back with a new member key, the members keep my reaction from before under the old one. Changed here, it went out
    // under the new key: they showed both, and taken back here it stayed for them.
    const rows = [
      row({ id: "event:1:joined:100", event: "joined", text: "You joined.", timestamp: 100 }),
      row({ id: "a:1:0", member: "a", text: "before", reactions: { me: { e: "👍", n: 200, at: 200 } } }),
      row({ id: "a:1:1", member: "a", text: "taken back before", reactions: { me: { e: "", n: 250, at: 250 } } }),
      row({ id: "event:4:joined:300", event: "joined", text: "You joined again", timestamp: 300 }),
      row({ id: "a:4:0", member: "a", text: "after", reactions: { me: { e: "🎉", n: 400, at: 400 } } }),
      row({ id: "event:4:joined:500", event: "joined", member: "c", text: "Carol joined", timestamp: 500 }),
    ];
    const { reactions, host } = memory(rows);
    let key = "me-2";
    Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id), memberKey: () => key });
    const whole = vi.spyOn(host, "messages");
    const mine = async (id: string, emoji: string) => { const out = await reactions.mine("group:g", id, emoji); return "error" in out ? out.error : out.reaction.e; };
    // From before, not "went out": no edge may have taken it before the removal.
    const refusal = "Your reaction to this message is from before you were removed and invited back, and stays as it is";
    expect(await mine("a:1:0", "❤️")).toBe(refusal);
    expect(await mine("a:1:0", "")).toBe(refusal);
    expect(rows[1].reactions?.me).toEqual({ e: "👍", n: 200, at: 200 });
    // One taken back before goes out anew, and those of this membership change as ever.
    expect(await mine("a:1:1", "👀")).toBe("👀");
    expect(await mine("a:4:0", "❤️")).toBe("❤️");
    expect(await mine("a:4:0", "")).toBe("");
    expect(whole).toHaveBeenCalledOnce();
    // Removed and invited back once more: what I did under the last key is from before too.
    rows.push(row({ id: "event:7:joined:9000", event: "joined", text: "You joined again", timestamp: 9_000 }));
    key = "me-3";
    expect(await mine("a:1:1", "")).toBe(refusal);
    expect(whole).toHaveBeenCalledTimes(2);
  });

  it("keeps when I joined under my member key: the next run changes and takes back a reaction reading no history, and still refuses one from before", async () => {
    // Each one-shot `group react` is a new run: each change or take-back read the whole group for when I joined, 0.13 s
    // and 25 MB more at 20,000 messages. A run here is a new `Reactions` on the same rows and the same group record.
    const rows = [
      row({ id: "event:1:joined:100", event: "joined", text: "You joined.", timestamp: 100 }),
      row({ id: "a:1:0", member: "a", text: "before", reactions: { me: { e: "👍", n: 200, at: 200 } } }),
      row({ id: "event:4:joined:300", event: "joined", text: "You joined again", timestamp: 300 }),
      row({ id: "a:4:0", member: "a", text: "after", reactions: { me: { e: "🎉", n: 400, at: 400 } } }),
      row({ id: "a:4:1", member: "a", text: "after too", reactions: { me: { e: "👀", n: 450, at: 450 } } }),
    ];
    const { host } = memory(rows);
    // The group's record: my highest number (`reactionsLast`) and when I joined under which key (`joinedUnder`).
    const record: { last?: number; joined?: { key: string; at: number } } = {};
    let key = "me-2";
    Object.assign(host, {
      message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id),
      memberKey: () => key,
      lastMine: () => record.last,
      joinedKept: (_chat: string, k: string) => record.joined?.key === k ? record.joined.at : undefined,
      keepJoined: (_chat: string, k: string, at: number) => { record.joined = { key: k, at }; },
    });
    const whole = vi.spyOn(host, "messages");
    const refusal = "Your reaction to this message is from before you were removed and invited back, and stays as it is";
    const run = () => {
      const reactions = new Reactions(host);
      return async (id: string, emoji: string) => {
        const out = await reactions.mine("group:g", id, emoji);
        if ("error" in out) return out.error;
        record.last = Math.max(record.last ?? 0, out.reaction.n);
        return out.reaction.e;
      };
    };

    // A group from before it was kept: the first change reads the history once, and the group keeps the time.
    let mine = run();
    expect(await mine("a:4:0", "❤️")).toBe("❤️");
    expect(whole).toHaveBeenCalledOnce();
    expect(record.joined).toEqual({ key: "me-2", at: 300 });

    // The next runs: a change, a take-back and a refusal read none.
    whole.mockClear();
    mine = run();
    expect(await mine("a:4:1", "🙏")).toBe("🙏");
    mine = run();
    expect(await mine("a:4:1", "")).toBe("");
    mine = run();
    expect(await mine("a:1:0", "")).toBe(refusal);
    expect(await mine("a:1:0", "❤️")).toBe(refusal);
    expect(whole).not.toHaveBeenCalled();
    expect(rows[1].reactions?.me).toEqual({ e: "👍", n: 200, at: 200 });

    // Removed and invited back once more: the time kept under the old key counts for nothing, and is read again.
    rows.push(row({ id: "event:7:joined:9000", event: "joined", text: "You joined again", timestamp: 9_000 }));
    key = "me-3";
    mine = run();
    expect(await mine("a:4:0", "")).toBe(refusal);
    expect(whole).toHaveBeenCalledOnce();
    expect(record.joined).toEqual({ key: "me-3", at: 9_000 });
    mine = run();
    expect(await mine("a:4:0", "👍")).toBe(refusal);
    expect(whole).toHaveBeenCalledOnce();
  });

  it("in a community I was let back into by a replaced link, refuses to change or take back a reaction of mine from before my new key", async () => {
    // Let back in under a fresh member key, the members keep my reaction from before under the old one: changed here,
    // they showed both, and taken back here it stayed for them. Let back in under the same key, it is still mine to change.
    const rows = [
      row({ id: "event:1:joined:100", event: "joined", text: "You joined.", timestamp: 100 }),
      row({ id: "a:1:0", member: "a", text: "before", reactions: { me: { e: "👍", n: 200, at: 200 } } }),
      row({ id: "event:4:joined:300", event: "joined", text: "You joined again", timestamp: 300 }),
      row({ id: "a:4:0", member: "a", text: "between", reactions: { me: { e: "👀", n: 350, at: 350 } } }),
      row({ id: "event:6:joined:400", event: "joined", text: "You joined again", timestamp: 400 }),
      row({ id: "a:6:0", member: "a", text: "after", reactions: { me: { e: "🎉", n: 500, at: 500 } } }),
    ];
    const { reactions, host } = memory(rows);
    Object.assign(host, { message: async (chat: string, id: string) => rows.find(r => r.linkId === chat && r.id === id), keySince: () => 300 });
    const mine = async (id: string, emoji: string) => { const out = await reactions.mine("group:g", id, emoji); return "error" in out ? out.error : out.reaction.e; };
    const refusal = "Your reaction to this message is from before you were removed and invited back, and stays as it is";
    expect(await mine("a:1:0", "❤️")).toBe(refusal);
    expect(await mine("a:1:0", "")).toBe(refusal);
    expect(rows[1].reactions?.me).toEqual({ e: "👍", n: 200, at: 200 });
    // The last "joined again" kept the key (the link it knocked at was the one it knew): not a cut.
    expect(await mine("a:4:0", "❤️")).toBe("❤️");
    expect(await mine("a:6:0", "")).toBe("");
  });
});

describe("a private group's edge that opens", () => {
  it("hears my reactions of this membership again, not those from before I was removed and invited back", async () => {
    // Removed, then invited back: my member key is new, and the reaction I made under the old one is on its row still.
    // Said again under the new key, every member would show it twice (Bug hunter, 2026-09-29).
    const g = `rejoin-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    for (const message of [
      row({ id: "event:1:joined:1000", event: "joined", text: "You joined.", timestamp: 1_000 }),
      row({ id: "admin:1:0", member: "admin", text: "hello group", timestamp: 1_500, reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } }),
      row({ id: "event:4:removed:3000", event: "removed", text: "You were removed from this group", timestamp: 3_000 }),
      row({ id: "event:5:joined:4000", event: "joined", text: "You joined.", timestamp: 4_000 }),
      row({ id: "admin:5:0", member: "admin", text: "welcome back", timestamp: 4_500, reactions: { me: { e: "🎉", n: 5_000, at: 5_000 } } }),
      row({ id: "event:5:joined:4600", event: "joined", member: "carol", text: "Carol joined", timestamp: 4_600 }),
    ]) await db.addMessage(message);
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void> };
    const sent: Record<string, unknown>[] = [];
    inner.links.set("edge", { link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.push(frame); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    await inner.resendGroupReactions(g, "edge");
    expect(sent.map(frame => [frame.id, frame.e])).toEqual([["admin:5:0", "🎉"]]);
  });

  it("gets my newest reaction through to a member who missed it, after 32 reactions", async () => {
    // Said again: my 32 latest, oldest first; the member takes 30 a window, so the newest two never landed.
    const g = `many-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    const mine = Array.from({ length: 32 }, (_, i) => row({ id: `alice:0:${i + 1}`, member: "alice", text: `m${i + 1}`, timestamp: 2_000 + i, reactions: { me: { e: "👍", n: i + 1, at: 3_000 + i } } }));
    for (const message of [row({ id: "event:1:joined:1000", event: "joined", text: "You joined.", timestamp: 1_000 }), ...mine]) await db.addMessage(message);
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void> };
    const sent: Record<string, unknown>[] = [];
    inner.links.set("edge", { link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.push(frame); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    // The rest go a window later: not in this test's time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanup.push(async () => { vi.useRealTimers(); });
    await inner.resendGroupReactions(g, "edge");
    // The member's side: every reaction of mine but the newest, which came while it was away.
    const theirs = mine.map(m => ({ ...m, reactions: m.reactions!.me.n < 32 ? { bob: m.reactions!.me } : undefined }));
    const reactions = new Reactions({
      messages: async () => theirs,
      patch: async (_chat, id, change) => {
        const i = theirs.findIndex(r => r.id === id), patch = change(theirs[i]);
        if (patch) theirs[i] = { ...theirs[i], ...patch };
        return theirs[i];
      },
      changed: () => {},
    });
    for (const frame of sent) await reactions.receive(chat, "bob", { id: frame.id as string, e: frame.e as string, n: frame.n as number });
    expect(theirs.at(-1)!.reactions?.bob).toMatchObject({ e: "👍", n: 32 });
    expect(sent[0]).toMatchObject({ id: "alice:0:32", n: 32 });
    expect(sent.length).toBeLessThan(REACTION_LIMITS.receive);
  });

  it("edges that open together read the group's history once for my reactions and edits said again", async () => {
    // A member back in a group of 8 opens 7 edges at once: each read the whole history twice, 14 reads (4 s at 10k rows).
    const g = `burst-${crypto.randomUUID()}`, chat = `group:${g}`;
    await db.addMessage({ linkId: chat, id: "admin:1:0", member: "admin", text: "hello group", sender: "peer", timestamp: 1_500, via: "datalink", reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } });
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void>; groupEdits: { resend(groupId: string, to: string): Promise<void> } };
    const sent = new Map<string, unknown[]>();
    for (let e = 0; e < 7; e++) inner.links.set(`edge-${e}`, { stored: {}, link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.set(`edge-${e}`, [...sent.get(`edge-${e}`) ?? [], frame.id]); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(() => { reads.mockRestore(); });
    await Promise.all(Array.from({ length: 7 }, (_, e) => [inner.resendGroupReactions(g, `edge-${e}`), inner.groupEdits.resend(g, `member-${e}`)]).flat());
    expect(reads.mock.calls.filter(([id]) => id === chat)).toHaveLength(1);
    // Each edge still hears my reaction.
    expect([...sent.values()]).toEqual(Array(7).fill(["admin:1:0"]));
    // The next one reads nothing: no row of the group changed here meanwhile.
    await inner.resendGroupReactions(g, "edge-0");
    expect(reads.mock.calls.filter(([id]) => id === chat)).toHaveLength(1);
  });

  it("edges that open one after another read the group's history once, and hear what changed here since", async () => {
    // Members coming online over the day, a phone back from the background: each edge read the whole history again,
    // ~1 s of the web app's page at 20,000 rows.
    const g = `apart-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    await db.addMessage(row({ id: "event:1:joined:1000", event: "joined", text: "You joined.", timestamp: 1_000 }));
    await db.addMessage(row({ id: "admin:1:0", member: "admin", text: "hello group", timestamp: 1_500, reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } }));
    await db.addMessage(row({ id: "admin:1:1", member: "admin", text: "and again", timestamp: 1_600 }));
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void> };
    const sent = new Map<string, unknown[]>();
    for (const edge of ["a", "b", "c", "d"]) inner.links.set(edge, { stored: {}, link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.set(edge, [...sent.get(edge) ?? [], [frame.id, frame.e]]); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(() => { reads.mockRestore(); });
    const whole = () => reads.mock.calls.filter(([id]) => id === chat).length;
    await inner.resendGroupReactions(g, "a");
    await inner.resendGroupReactions(g, "b");
    expect(whole()).toBe(1);
    expect(sent.get("b")).toEqual([["admin:1:0", "👍"]]);
    // A reaction of mine and a take back written here since: the next edge hears them, still with no read.
    await node.storage.patchMessage(chat, "admin:1:1", () => ({ reactions: { me: { e: "🎉", n: 3_000, at: 3_000 } } }));
    await node.storage.patchMessage(chat, "admin:1:0", () => ({ reactions: { me: { e: "", n: 3_001, at: 3_001 } } }));
    await inner.resendGroupReactions(g, "c");
    expect(sent.get("c")).toEqual([["admin:1:0", ""], ["admin:1:1", "🎉"]]);
    // A message deleted here is not said again.
    await node.storage.deleteMessage(chat, "admin:1:1");
    await inner.resendGroupReactions(g, "d");
    expect(sent.get("d")).toEqual([["admin:1:0", ""]]);
    expect(whole()).toBe(1);
  });

  it("a long group: three edges one after another say my reactions and my edits again on one read of its history", async () => {
    const me = createIdentity().pubKeyZ32, g = `long-${crypto.randomUUID()}`, chat = `group:${g}`, edges = ["a", "b", "c"];
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    cleanup.push(async () => { await db.deleteGroup(g); });
    await db.addMessage(row({ id: "event:1:joined:1000", event: "joined", text: "You joined.", timestamp: 1_000 }));
    for (let n = 0; n < 1_000; n++) await db.addMessage(row({ id: `admin:1:${n}`, member: "admin", text: `line ${n}`, timestamp: 2_000 + n }));
    await db.patchMessage(chat, "admin:1:7", () => ({ reactions: { me: { e: "👍", n: 5_000, at: 5_000 } } }));
    await db.addMessage(row({ id: `${me}:1:0`, sender: "me", member: me, text: "v2", timestamp: 4_000, edit: { seq: 2, at: 4_500, history: [] } }));
    await db.addMessage(row({ id: `${me}:1:1`, sender: "me", member: me, text: "as typed", timestamp: 4_100 }));
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void>;
      groupEdits: { resend(groupId: string, to: string): Promise<void>; stop(): void; host: { membership(groupId: string): unknown; edge?(groupId: string, member: string): unknown; send(groupId: string, edit: { id: string; m: string }, to?: string): Promise<string | null> } };
    };
    const reacted = new Map<string, unknown[]>(), edited = new Map<string, unknown[]>();
    for (const edge of edges) inner.links.set(edge, { stored: {}, link: { sendGroupFrame: (frame: Record<string, unknown>) => { reacted.set(edge, [...reacted.get(edge) ?? [], [frame.id, frame.e]]); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    const host = inner.groupEdits.host, open = new Map(edges.map(edge => [edge, {}]));
    vi.spyOn(host, "membership").mockReturnValue({ me, members: new Set([me, ...edges]), community: false, admin: false });
    vi.spyOn(host, "edge").mockImplementation((_group, member) => open.get(member));
    vi.spyOn(host, "send").mockImplementation(async (_group, edit, to) => { edited.set(to!, [...edited.get(to!) ?? [], [edit.id, edit.m]]); return null; });
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(async () => { inner.groupEdits.stop(); reads.mockRestore(); });
    const whole = () => reads.mock.calls.filter(([id]) => id === chat).length;
    const opens = async (edge: string) => { await inner.resendGroupReactions(g, edge); await inner.groupEdits.resend(g, edge); };
    await opens("a");
    await opens("b");
    expect(reacted.get("b")).toEqual([["admin:1:7", "👍"]]);
    expect(edited.get("b")).toEqual([[`${me}:1:0`, "v2"]]);
    // An edit of mine written here since: the next edge hears it with the one before, still with no read.
    await node.storage.patchMessage(chat, `${me}:1:1`, () => ({ text: "fixed", edit: { seq: 1, at: 6_000, history: [{ text: "as typed", at: 4_100 }] } }));
    await opens("c");
    expect(reacted.get("c")).toEqual([["admin:1:7", "👍"]]);
    expect(edited.get("c")).toEqual([[`${me}:1:0`, "v2"], [`${me}:1:1`, "fixed"]]);
    // Each edge read the 1,002 rows again before: 6 reads for 3 edges.
    expect(whole()).toBe(1);
  }, 20_000);

  it("the whole history an edge that opens reads stays whole, and the resend's first read joins it", async () => {
    // Another reader of the edge's opening (a group's payment notes) takes every row from `edgeOpenHistory`, not only
    // those kept for the resends.
    const g = `whole-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    await db.addMessage(row({ id: "admin:1:0", member: "admin", text: "hello group", timestamp: 1_500, reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } }));
    await db.addMessage(row({ id: "admin:1:1", member: "admin", text: "and again", timestamp: 1_600 }));
    cleanup.push(async () => { await db.deleteGroup(g); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(async () => { reads.mockRestore(); });
    const whole = () => reads.mock.calls.filter(([id]) => id === chat).length;
    const [all, mine] = await Promise.all([node.groupOps.edgeOpenHistory(chat), node.groupOps.edgeOpenRows(chat)]);
    expect(all.map(m => m.id)).toEqual(["admin:1:0", "admin:1:1"]);
    expect(mine.map(m => m.id)).toEqual(["admin:1:0"]);
    expect(whole()).toBe(1);
    // Asked again with the rows kept: the whole history is read again, the resend's rows are not.
    expect((await node.groupOps.edgeOpenHistory(chat)).map(m => m.id)).toEqual(["admin:1:0", "admin:1:1"]);
    expect((await node.groupOps.edgeOpenRows(chat)).map(m => m.id)).toEqual(["admin:1:0"]);
    expect(whole()).toBe(2);
  });

  it("a row written while the history is read for an edge is heard by the next edge", async () => {
    const g = `racing-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    await db.addMessage(row({ id: "admin:1:0", member: "admin", text: "hello group", timestamp: 1_500, reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } }));
    await db.addMessage(row({ id: "admin:1:1", member: "admin", text: "and again", timestamp: 1_600 }));
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void> };
    const sent = new Map<string, unknown[]>();
    for (const edge of ["a", "b"]) inner.links.set(edge, { stored: {}, link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.set(edge, [...sent.get(edge) ?? [], [frame.id, frame.e]]); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    // The history as it was, handed back once the write is done.
    const read = db.getMessages.bind(db);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reads = vi.spyOn(db, "getMessages").mockImplementationOnce(async id => { const rows = await read(id); await gate; return rows; });
    cleanup.push(() => { reads.mockRestore(); });
    const first = inner.resendGroupReactions(g, "a");
    await node.storage.patchMessage(chat, "admin:1:1", () => ({ reactions: { me: { e: "🎉", n: 3_000, at: 3_000 } } }));
    release();
    await first;
    await inner.resendGroupReactions(g, "b");
    expect(sent.get("b")).toEqual([["admin:1:1", "🎉"], ["admin:1:0", "👍"]]);
  });

  it("a group's history deleted here (Leave, a removal, a forgotten group) takes what was kept of it", async () => {
    const g = `gone-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    await db.addMessage(row({ id: "event:1:joined:1000", event: "joined", text: "You joined.", timestamp: 1_000 }));
    await db.addMessage(row({ id: "admin:1:0", member: "admin", text: "hello group", timestamp: 1_500, reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } }));
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    expect(await node.edgeOpenRows.rows(chat)).toHaveLength(2);
    await node.storage.deleteGroup(g);
    expect(await node.edgeOpenRows.rows(chat)).toEqual([]);
    // Joined again under the same id: only the new history is kept.
    await node.storage.addMessage(row({ id: "event:2:joined:5000", event: "joined", text: "You joined.", timestamp: 5_000 }));
    expect((await node.edgeOpenRows.rows(chat)).map(m => m.id)).toEqual(["event:2:joined:5000"]);
  });

  it("keeps a copy of a row written here, without its frame", async () => {
    const g = `copy-${crypto.randomUUID()}`, chat = `group:${g}`;
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    expect(await node.edgeOpenRows.rows(chat)).toEqual([]);
    const written: StoredMessage = { linkId: chat, id: "admin:1:0", member: "admin", text: "hello group", sender: "peer", timestamp: 1_500, via: "datalink",
      reactions: { me: { e: "👍", n: 2_000, at: 2_000 } }, frame: { t: "group-message" } as unknown as StoredMessage["frame"] };
    await node.storage.putMessage(written);
    written.text = "changed after the write";
    const [kept] = await node.edgeOpenRows.rows(chat);
    expect(kept.text).toBe("hello group");
    expect(kept).not.toHaveProperty("frame");
  });

  /** A group with my "You joined" line, a message I reacted to and one I did not, and a node with edges `a` to `c`. */
  async function keptGroup(prefix: string) {
    const g = `${prefix}-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    await db.addMessage(row({ id: "event:1:joined:1000", event: "joined", text: "You joined.", timestamp: 1_000 }));
    await db.addMessage(row({ id: "admin:1:0", member: "admin", text: "hello group", timestamp: 1_500, reactions: { me: { e: "👍", n: 2_000, at: 2_000 } } }));
    await db.addMessage(row({ id: "admin:1:1", member: "admin", text: "and again", timestamp: 1_600 }));
    cleanup.push(async () => { await db.deleteGroup(g); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void> };
    const sent = new Map<string, unknown[]>();
    for (const edge of ["a", "b", "c"]) inner.links.set(edge, { stored: {}, link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.set(edge, [...sent.get(edge) ?? [], [frame.id, frame.e]]); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    return { g, chat, row, node, sent, resend: (edge: string) => inner.resendGroupReactions(g, edge) };
  }

  it("an edge that opens after a write here does not join a read of the history from before it", async () => {
    // An edge opens while the read for an earlier one is still under way, I react, and the next edge opens: sharing
    // the read from before the reaction, it would not hear it.
    const { chat, sent, node, resend } = await keptGroup("joined-read");
    const before = await db.getMessages(chat);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reads = vi.spyOn(db, "getMessages").mockImplementationOnce(async () => { await gate; return before; });
    cleanup.push(async () => { reads.mockRestore(); });
    const first = resend("a");
    await node.storage.patchMessage(chat, "admin:1:1", () => ({ reactions: { me: { e: "🎉", n: 3_000, at: 3_000 } } }));
    const next = resend("b");
    release();
    await Promise.all([first, next]);
    expect(sent.get("a")).toEqual([["admin:1:0", "👍"]]);
    expect(sent.get("b")).toEqual([["admin:1:1", "🎉"], ["admin:1:0", "👍"]]);
  });

  it("a message that comes again (from a second edge) keeps my reaction on what is kept of its row", async () => {
    // The store writes nothing over a row it has (`addMessage` says false): the copy that came, with none of my
    // reactions, does not take the place of the kept row either.
    const { chat, row, node, sent, resend } = await keptGroup("again");
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(async () => { reads.mockRestore(); });
    await resend("a");
    expect(await node.storage.addMessage(row({ id: "admin:1:0", member: "admin", text: "hello group", timestamp: 1_500 }))).toBe(false);
    await resend("b");
    expect(sent.get("b")).toEqual([["admin:1:0", "👍"]]);
    expect(reads.mock.calls.filter(([id]) => id === chat)).toHaveLength(1);
  });

  it("rows changed here several at a time (`patchMessages`) are heard as changed by the next edge, with no new read", async () => {
    const { chat, node, sent, resend } = await keptGroup("patched");
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(async () => { reads.mockRestore(); });
    await resend("a");
    await node.storage.patchMessages(chat, ["admin:1:0"], () => ({ reactions: { me: { e: "", n: 3_001, at: 3_001 } } }));
    await resend("b");
    expect(sent.get("b")).toEqual([["admin:1:0", ""]]);
    expect(reads.mock.calls.filter(([id]) => id === chat)).toHaveLength(1);
  });

  it("a write here that fails drops what was kept of the group: the next edge reads the history again", async () => {
    // What a failed write left in the store is not known: what is kept may differ from it.
    const { chat, node, sent, resend } = await keptGroup("failed");
    const reads = vi.spyOn(db, "getMessages");
    cleanup.push(async () => { reads.mockRestore(); });
    await resend("a");
    const patch = vi.spyOn(db, "patchMessage").mockRejectedValueOnce(new Error("disk full"));
    cleanup.push(async () => { patch.mockRestore(); });
    await expect(node.storage.patchMessage(chat, "admin:1:1", () => ({ reactions: { me: { e: "🎉", n: 3_000, at: 3_000 } } }))).rejects.toThrow("disk full");
    await resend("b");
    expect(sent.get("b")).toEqual([["admin:1:0", "👍"]]);
    expect(reads.mock.calls.filter(([id]) => id === chat)).toHaveLength(2);
  });

  it("hears my latest 32 again within what a member takes a window: the newest 20 now, the rest a window later", async () => {
    // 32 at once went past the 30 a member takes from me in 10 s, and the last two were dropped (Bug hunter, 2026-10-09).
    const g = `paced-${crypto.randomUUID()}`, chat = `group:${g}`;
    const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: chat, id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", ...fields });
    await db.addMessage(row({ id: "event:1:joined:1000", event: "joined", text: "You joined.", timestamp: 1_000 }));
    for (let i = 0; i < 40; i++) await db.addMessage(row({ id: `admin:1:${i}`, member: "admin", text: `line ${i}`, timestamp: 2_000 + i, reactions: { me: { e: "👍", n: 3_000 + i, at: 3_000 + i } } }));
    cleanup.push(async () => { for (const m of await db.getMessages(chat)) await db.deleteMessage(chat, m.id); });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { links: Map<string, unknown>; groups: { signReaction(): object }; resendGroupReactions(groupId: string, linkId: string): Promise<void> };
    const sent: Record<string, unknown>[] = [], again: Record<string, unknown>[] = [];
    inner.links.set("edge", { link: { sendGroupFrame: (frame: Record<string, unknown>) => { sent.push(frame); } } });
    inner.links.set("closes", { link: { sendGroupFrame: (frame: Record<string, unknown>) => { again.push(frame); } } });
    vi.spyOn(inner.groups, "signReaction").mockReturnValue({});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanup.push(async () => { vi.useRealTimers(); });
    await inner.resendGroupReactions(g, "edge");
    await inner.resendGroupReactions(g, "closes");
    // Newest first.
    expect(sent.map(frame => frame.id)).toEqual(Array.from({ length: REACTION_LIMITS.send }, (_, i) => `admin:1:${39 - i}`));
    // That edge closed and opened again: the next one says them all from the start.
    inner.links.set("closes", { link: { sendGroupFrame: vi.fn() } });
    await vi.advanceTimersByTimeAsync(REACTION_LIMITS.windowMs);
    expect(sent).toHaveLength(REACTION_LIMITS.send);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(new Set(sent.map(frame => frame.id))).toEqual(new Set(Array.from({ length: 32 }, (_, i) => `admin:1:${8 + i}`)));
    expect(again).toHaveLength(REACTION_LIMITS.send);
  });
});
