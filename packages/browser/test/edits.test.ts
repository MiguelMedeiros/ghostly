import "fake-indexeddb/auto";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DhtDelivery, EDIT_BUFFER_MS, nextPinNumber, EDIT_SEND_LIMIT, GhostLink, MAX_EDITS_PER_MESSAGE, REMOVED_TEXT, createIdentity, createLink, createRelayPayload, dhtEditId, identityFromSeedB64, parseRelayPayload, readStatusCard, type GroupEdit, type IncomingMessage, type PairingState, type SignedPacket, type StatusCard, type WireEdit } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { fileStore } from "../src/shared/idb";
import { CARD_APPLY_GAP_MS, CARD_RESTORE_GAP_MS, CardEditPacer, EditBuffer, EditQueue } from "../src/engine/edits";
import type { GroupEditsHost } from "../src/engine/groupEdits";
import { QUOTE_SWEEP_MS, quoteSweepTiming, type Removal } from "../src/engine/removals";
import { EDIT_HISTORY_KEEP, EDIT_HISTORY_MAX_BYTES, canEdit, takesPeerEdit, withEdit } from "../src/shared/edits";
import type { StoredLink, StoredMessage } from "../src/shared/types";
import { refusedRow } from "../src/shared/refusals";
import { FakeNativeNet, fakeDescriptor } from "./helpers/fakeNative";
// covers: chat.edit.wire

/**
 * Edits in the engine (WISP 400 § Edits): a real node and its contact's link over a stand-in for Iroh. The node edits
 * its own texts and the contact is told; the contact's edits change only the contact's messages, the highest number
 * wins, and one that came before its message waits for it.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** For a test that waits for a gathered sweep of quotes to go (`QuoteSweeps`): 10 s each was most of this file's run. */
function shortSweeps() {
  quoteSweepTiming.ms = 2_000;
  cleanup.push(async () => { quoteSweepTiming.ms = QUOTE_SWEEP_MS; });
}

/** `files2`: the contact sends files over files/2 (it has no files/3) and takes none. */
async function setup(contactOptions: { editSupport?: boolean; pinSupport?: boolean; confirm?: () => boolean; files2?: boolean } = {}) {
  const net = new FakeNativeNet();
  const invitation = createLink();
  const [mine, theirs] = [createIdentity().seedB64, createIdentity().seedB64];
  const id = `edits-${crypto.randomUUID()}`;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await db.putLink({ ...invitation.mine, id, profile: "paired-chat/1", participationSeed: mine, createdAt: 1,
    pairedPeerKey: identityFromSeedB64(theirs).pubKeyZ32, peerTrust: { version: 1 },
    peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
    peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "contact") } });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const onAttention = vi.fn();
  const makeNode = () => new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention }, { transport, automaticWallets: false,
    nativeTransports: { "iroh/1": async () => net.endpoint("iroh/1", "app") } });
  let node = makeNode();
  let contactState: PairingState = { status: "connecting" };
  const contactGot: IncomingMessage[] = [];
  const contactEdits: WireEdit[] = [], contactReceipts: [string, number][] = [], contactPinReceipts: number[] = [];
  const contact = new GhostLink({
    params: { ...invitation.invite, profile: "paired-chat/1" }, rtcAvailable: false,
    pairing: { credentials: { seedB64: theirs, peerKey: identityFromSeedB64(mine).pubKeyZ32 }, pinPeer: async () => {} },
    native: { preferred: "iroh/1", fallback: true, peerTransports: ["iroh/1"], peerFallback: true, peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "app") } },
    transport, createPeerConnection: () => { throw new Error("No WebRTC here"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    editSupport: contactOptions.editSupport ?? true, reactionsSupport: true, pinSupport: contactOptions.pinSupport,
    events: { onPairingState: state => { contactState = state; }, onMessage: message => { contactGot.push(message); },
      onMessageEdit: edit => { contactEdits.push(edit); return contactOptions.confirm?.() ?? true; }, onEditReceipt: (id, e) => { contactReceipts.push([id, e]); },
      onPinReceipt: n => { contactPinReceipts.push(n); }, ...(contactOptions.files2 && { onFileIncoming: () => null }) },
  });
  contact.registerEndpoint(net.endpoint("iroh/1", "contact"));
  cleanup.push(async () => { await contact.stop(false); await node.shutdown(); await db.deleteLink(id); });
  await node.start();
  node.setActiveLink({ linkId: id });
  const view = () => node.getState().links.find(l => l.id === id)!;
  await vi.waitFor(() => expect(view().availableTransports).toHaveLength(1));
  void contact.connect(5_000).catch(() => {});
  await vi.waitFor(() => expect([view().pairing?.status, contactState.status]).toEqual(["ready", "ready"]));
  // Ready comes before the two capability announcements cross: until each side has the other's, an edit is refused
  // on the way out ("does not show edits yet") or dropped on the way in.
  if (contactOptions.editSupport ?? true) {
    const mineLink = () => (node as unknown as { links: Map<string, { link?: GhostLink }> }).links.get(id)?.link;
    await vi.waitFor(() => expect([mineLink()?.supportsEdits, contact.supportsEdits]).toEqual([true, true]));
  }
  if (contactOptions.pinSupport) await vi.waitFor(() => expect(contact.supportsPins).toBe(true));
  const messages = () => db.getMessages(id);
  const peerRow = async (text: string) => { await vi.waitFor(async () => expect((await messages()).find(m => m.text === text)).toBeDefined()); return (await messages()).find(m => m.text === text)!; };
  const row = async (messageId: string) => (await messages()).find(m => m.id === messageId)!;
  /** The app closes and opens again on this device's storage; the contact is not waited for. */
  const restart = async () => { await node.shutdown(); node = makeNode(); await node.start(); };
  return { get node() { return node; }, contact, id, contactGot, contactEdits, contactReceipts, contactPinReceipts, messages, peerRow, row, view, onAttention, restart };
}

const WIRE = (c: string) => c.repeat(22);

describe("editing my message", () => {
  it("shows the new text here at once, tells the contact each edit, and the confirmations settle it", async () => {
    const t = await setup();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "Working…" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    for (const step of ["Step 1 of 3", "Step 2 of 3", "Done"]) {
      expect(await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text: step })).toEqual({ error: null, messageId: sent.messageId });
      expect((await t.row(sent.messageId!)).text).toBe(step);
    }
    await vi.waitFor(() => expect(t.contactEdits.map(e => [e.e, e.m])).toEqual([[1, "Step 1 of 3"], [2, "Step 2 of 3"], [3, "Done"]]));
    const mine = await t.row(sent.messageId!);
    expect(t.contactEdits.every(e => e.id === mine.wireId)).toBe(true);
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).edit?.pending).toBeUndefined());
    expect((await t.row(sent.messageId!)).edit).toMatchObject({ seq: 3, history: [{ text: "Working…" }, { text: "Step 1 of 3" }, { text: "Step 2 of 3" }] });
    // Its wire id works as well as its id here (what a bot keeps from `send`).
    expect(await t.node.editMessage({ linkId: t.id, messageId: mine.wireId!, text: "Done!" })).toMatchObject({ error: null, messageId: sent.messageId });
  });

  it("deleting one for everyone takes it off here at once, tells the contact once as its last edit, and the confirmation ends it", async () => {
    const t = await setup();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "🔄 Task" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    expect(await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text: "🔄 Task, step 2" })).toMatchObject({ error: null });
    const wireId = (await t.row(sent.messageId!)).wireId!;
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(1));
    expect(await t.node.removeMessage({ linkId: t.id, messageId: sent.messageId! })).toEqual({ error: null });
    expect((await t.messages()).find(m => m.id === sent.messageId)).toBeUndefined();
    await vi.waitFor(() => expect(t.contactEdits.slice(1)).toEqual([{ id: wireId, e: 2, ts: expect.any(Number), m: REMOVED_TEXT, rm: true }]));
    // Confirmed: nothing of it is left to say, and it never comes back here.
    await vi.waitFor(() => expect((t.node as unknown as { links: Map<string, { stored: { removals?: unknown[] } }> }).links.get(t.id)!.stored.removals).toEqual([]));
    await vi.waitFor(async () => expect((await db.getLinks()).find(l => l.id === t.id)?.removals).toEqual([]));
    expect(await t.node.removeMessage({ linkId: t.id, messageId: sent.messageId! })).toMatchObject({ refused: true });
    expect(t.contactEdits).toHaveLength(2);
  });

  // agents#1572: each deletion for everyone wrote the chat's whole row twice (its removal, then its id), and each
  // receipt again: the row carries up to 500 removals and 500 ids. A CLI daemon deleting 300 wrote 19.5 MB of journal.
  it("deleting many for everyone writes the chat's row once for each, its removal and its id together, and a burst of receipts once", async () => {
    const t = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await t.node.sendMessage({ linkId: t.id, text: `n${i}` })).messageId!);
    await vi.waitFor(async () => expect((await t.messages()).filter(m => ids.includes(m.id) && m.delivery === "delivered")).toHaveLength(12));
    const rows = vi.spyOn(db, "patchLink");
    const deletionRows = () => rows.mock.calls.filter(([id, patch]) => id === t.id && ("removals" in patch || "deletedIds" in patch));
    for (const messageId of ids) expect(await t.node.removeMessage({ linkId: t.id, messageId })).toEqual({ error: null });
    await vi.waitFor(() => expect(t.contactEdits.filter(e => e.rm)).toHaveLength(12), { timeout: 30_000 });
    await vi.waitFor(async () => expect((await db.getLinks()).find(l => l.id === t.id)?.removals).toEqual([]), { timeout: 30_000 });
    const wrote = deletionRows();
    console.log(`DELETION ROW WRITES: 12 deletions, ${wrote.length} writes (${wrote.filter(([, p]) => "removals" in p && "deletedIds" in p).length} with both)`);
    // One each for the 12 deletions, its removal and its id together (dev: 36, apart, then each receipt).
    expect(wrote.length).toBeLessThanOrEqual(12 + 12);
    const deleting = wrote.filter(([, patch]) => "deletedIds" in patch), receipts = wrote.filter(([, patch]) => !("deletedIds" in patch));
    expect(deleting.length).toBe(12);
    expect(deleting.every(([, patch, relaxed]) => "removals" in patch && !relaxed)).toBe(true);
    // The receipts' writes, merged when they come together, have no disk sync of their own: a lost one only says it again.
    expect(receipts.length).toBeLessThanOrEqual(12);
    expect(receipts.every(([, , relaxed]) => relaxed === true)).toBe(true);
    const stored = (await db.getLinks()).find(l => l.id === t.id)!;
    expect(ids.every(id => stored.deletedIds?.includes(id))).toBe(true);
    rows.mockRestore();
  }, 40_000);

  it("deleting one for everyone leaves no line of it in the contact's reply here that quotes it", async () => {
    const t = await setup();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "quote me" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    const wireId = (await t.row(sent.messageId!)).wireId!;
    expect(await t.contact.sendMessage("their answer", Date.now(), WIRE("A"), undefined, { i: wireId, s: "quote me", f: "recipient" })).toBeNull();
    const theirs = await t.peerRow("their answer");
    expect(theirs.replyTo).toMatchObject({ snippet: "quote me", messageId: sent.messageId });
    expect(await t.node.removeMessage({ linkId: t.id, messageId: sent.messageId! })).toEqual({ error: null });
    expect((await t.row(theirs.id)).replyTo).toEqual({ id: wireId, snippet: "", from: "me", messageId: sent.messageId });
  });

  // agents#2130: the sweep runs when the removal is made, so a reply that came after kept the deleted line for good.
  it("a contact's reply that comes after I deleted its original for everyone keeps no line of it, live or on the DHT floor", async () => {
    const t = await setup();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "the original words" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    const wireId = (await t.row(sent.messageId!)).wireId!;
    expect(await t.node.removeMessage({ linkId: t.id, messageId: sent.messageId! })).toEqual({ error: null });
    await vi.waitFor(() => expect(t.contactEdits.filter(e => e.rm)).toHaveLength(1));
    // Live: the contact's app still had the line, and sends it.
    expect(await t.contact.sendMessage("their late answer", Date.now(), WIRE("A"), undefined, { i: wireId, s: "the original words", f: "recipient" })).toBeNull();
    const live = await t.peerRow("their late answer");
    expect(live.replyTo).toEqual({ id: wireId, snippet: "", from: "me", messageId: sent.messageId });
    // On the DHT floor only the id travels.
    const store = (t.node as unknown as { storeMessage(m: StoredMessage): Promise<unknown> }).storeMessage.bind(t.node);
    await store({ linkId: t.id, id: `peer_${WIRE("B")}`, wireId: WIRE("B"), text: "short", sender: "peer", timestamp: Date.now(), via: "pkarr", replyTo: { id: wireId, snippet: "" } });
    expect((await t.row(`peer_${WIRE("B")}`)).replyTo).toEqual({ id: wireId, snippet: "", from: "me", messageId: sent.messageId });
    // What the next start reads.
    await vi.waitFor(async () => expect((await db.getLinks()).find(l => l.id === t.id)?.removedRefs).toContain(wireId));
  });

  it("deleting for everyone refuses the contact's messages and payments; one that never left is only deleted here", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("theirs", Date.now(), WIRE("H"))).toBeNull();
    const theirs = await t.peerRow("theirs");
    expect(await t.node.removeMessage({ linkId: t.id, messageId: theirs.id })).toMatchObject({ refused: true, error: expect.stringMatching(/your own/) });
    const paid: StoredMessage = { linkId: t.id, id: "me_paid", wireId: WIRE("P"), text: "💸 100 sats", sender: "me", timestamp: Date.now(), via: "datalink", delivery: "delivered", paymentId: "pay-1" };
    await db.addMessage(paid);
    expect(await t.node.removeMessage({ linkId: t.id, messageId: paid.id })).toMatchObject({ refused: true, error: expect.stringMatching(/payment/) });
    const waiting: StoredMessage = { linkId: t.id, id: "me_waiting", wireId: WIRE("W"), text: "not yet", sender: "me", timestamp: Date.now(), via: "datalink", delivery: "waiting" };
    await db.addMessage(waiting);
    expect(await t.node.removeMessage({ linkId: t.id, messageId: waiting.id })).toEqual({ error: null });
    expect((await t.messages()).find(m => m.id === waiting.id)).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(t.contactEdits).toEqual([]);
    expect((await t.messages()).find(m => m.id === theirs.id)).toBeDefined();
  });

  /**
   * agents#5945: a file of mine waits for the live link (`delivery: "waiting"`) also once its offer went on the DHT
   * floor and the contact's chat shows its bubble. Deleted for everyone then, it was taken for one that never left: no
   * removal went, and the contact kept the bubble, its name and a voice note's waveform, as "Cancelled by the sender".
   */
  it("deleting for everyone a waiting file whose offer went on the DHT floor tells the contact; one never said there is only deleted here", async () => {
    const t = await setup();
    const file = (c: string, fileOnFloor?: "sent" | "seen"): StoredMessage => ({ linkId: t.id, id: `me_file${c}`, text: "📎 notes.pdf", sender: "me", timestamp: Date.now(), via: "datalink",
      delivery: "waiting", file: { id: `${t.id}-out-${WIRE(c)}`, name: "notes.pdf", size: 1_000, mime: "application/pdf" }, ...(fileOnFloor && { fileOnFloor }) });
    for (const [c, fileOnFloor] of [["S", "seen"], ["F", "sent"]] as const) {
      await db.addMessage(file(c, fileOnFloor));
      expect(await t.node.removeMessage({ linkId: t.id, messageId: `me_file${c}` })).toEqual({ error: null });
      expect((await t.messages()).find(m => m.id === `me_file${c}`)).toBeUndefined();
      await vi.waitFor(() => expect(t.contactEdits.filter(e => e.id === WIRE(c))).toEqual([{ id: WIRE(c), e: 1, ts: expect.any(Number), m: REMOVED_TEXT, rm: true }]));
    }
    // Never said on the floor: the contact has nothing of it, and nothing goes.
    await db.addMessage(file("N"));
    expect(await t.node.removeMessage({ linkId: t.id, messageId: "me_fileN" })).toEqual({ error: null });
    expect((await t.messages()).find(m => m.id === "me_fileN")).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(t.contactEdits.filter(e => e.id === WIRE("N"))).toEqual([]);
  });

  it("an edit and its confirmation read the edited message, not the chat's whole history", async () => {
    const t = await setup();
    // As the CLI and the web app host it: the pages hear the rows that changed, not the whole history.
    Object.assign((t.node as unknown as { events: object }).events, { onMessageChanges: vi.fn() });
    const sent = await t.node.sendMessage({ linkId: t.id, text: "Working…" });
    const stored = () => db.getMessage(t.id, sent.messageId!);
    await vi.waitFor(async () => expect((await stored())?.delivery).toBe("delivered"));
    const edit = async (text: string, seq: number) => {
      expect((await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text })).error).toBeNull();
      await vi.waitFor(() => expect(t.contactEdits.at(-1)?.m).toBe(text));
      await vi.waitFor(async () => { const now = (await stored())?.edit; expect([now?.seq, now?.pending]).toEqual([seq, undefined]); });
    };
    // The first one: the queue learns what waits in this chat from its history, once.
    await edit("Step 1 of 4", 1);
    const history = vi.spyOn(db, "getMessages");
    for (const [i, step] of ["Step 2 of 4", "Step 3 of 4", "Done"].entries()) await edit(step, i + 2);
    expect(history).not.toHaveBeenCalled();
    history.mockRestore();
  });

  it("an id no message goes by is refused as missing, the chat read whole once in a run, not each; a wire id still names mine, of this chat, while it is here", async () => {
    // Each such edit read the chat's whole history for a wire id, and the CLI read it again to word the refusal: 0.6-2 s
    // a call at 100,000 messages, with the daemon's other clients waiting. Now once in a run, for the rows that go by
    // another id than their own.
    const t = await setup();
    // As the CLI and the web app host it: the pages hear the rows that changed, not the whole history.
    Object.assign((t.node as unknown as { events: object }).events, { onMessageChanges: vi.fn() });
    const sent = await t.node.sendMessage({ linkId: t.id, text: "Working…" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    const mine = await t.row(sent.messageId!);
    expect(await t.contact.sendMessage("theirs", Date.now(), WIRE("T"))).toBeNull();
    const theirs = await t.peerRow("theirs");
    // Another chat's message of the same wire id is never this chat's.
    await db.addMessage({ linkId: "another-chat", id: `me_${WIRE("O")}`, wireId: WIRE("O"), text: "elsewhere", sender: "me", timestamp: 1, via: "datalink" });
    cleanup.push(() => db.deleteMessage("another-chat", `me_${WIRE("O")}`));
    // Only the edits' own reads count: the node reads on its own too (a session's look at what waits).
    const [measuring, read] = [new AsyncLocalStorage<true>(), db.getMessages.bind(db)];
    let whole = 0;
    const history = vi.spyOn(db, "getMessages").mockImplementation(linkId => { if (measuring.getStore()) whole++; return read(linkId); });
    cleanup.push(async () => { history.mockRestore(); });
    const edit = (messageId: string, text = "Done") => measuring.run(true, () => t.node.editMessage({ linkId: t.id, messageId, text }));
    const answers = [];
    for (const unknown of ["me_typo", WIRE("Z"), WIRE("O"), WIRE("Y")]) answers.push(await edit(unknown));
    expect(whole).toBe(0);
    expect(answers).toEqual(Array(4).fill({ error: "Only your own text messages can be edited", refused: true, missing: true }));
    // There, but not mine: refused as before, and said to be there.
    expect(await edit(theirs.id)).toMatchObject({ refused: true, missing: false });
    // Mine, by its wire id (what the contact's side and a bot know it by).
    expect(await edit(mine.wireId!)).toEqual({ error: null, messageId: sent.messageId });
    expect((await t.row(sent.messageId!)).text).toBe("Done");
    // A row of mine that goes by another id than `me_` and its wire id, stored after the chat was read: found by it too.
    const late = { linkId: t.id, id: "me_late", wireId: WIRE("L"), text: "late", sender: "me", timestamp: Date.now(), via: "datalink", delivery: "delivered" } satisfies StoredMessage;
    await (t.node as unknown as { storeMessage(m: StoredMessage): Promise<void> }).storeMessage(late);
    expect(await edit(WIRE("L"), "later")).toEqual({ error: null, messageId: "me_late" });
    expect(whole).toBe(0);
    // Deleted here: no longer found by either id.
    t.node.deleteMessage({ linkId: t.id, messageId: sent.messageId! });
    await vi.waitFor(async () => expect(await db.getMessage(t.id, sent.messageId!)).toBeUndefined());
    expect(await edit(mine.wireId!)).toMatchObject({ refused: true, missing: true });
    expect(await edit(sent.messageId!)).toMatchObject({ refused: true, missing: true });
    expect(whole).toBe(0);
  });

  it("a row of mine already in the history under another id than its wire id is found by it", async () => {
    const t = await setup();
    Object.assign((t.node as unknown as { events: object }).events, { onMessageChanges: vi.fn() });
    await db.addMessage({ linkId: t.id, id: "me_123", wireId: WIRE("K"), text: "kept", sender: "me", timestamp: 123, via: "datalink", delivery: "delivered" });
    const [measuring, read] = [new AsyncLocalStorage<true>(), db.getMessages.bind(db)];
    let whole = 0;
    const history = vi.spyOn(db, "getMessages").mockImplementation(linkId => { if (measuring.getStore()) whole++; return read(linkId); });
    cleanup.push(async () => { history.mockRestore(); });
    const kept = await measuring.run(true, () => t.node.editMessage({ linkId: t.id, messageId: WIRE("K"), text: "kept, edited" }));
    const never = await measuring.run(true, () => t.node.editMessage({ linkId: t.id, messageId: WIRE("N"), text: "x" }));
    expect(whole).toBe(0);
    expect([kept, never]).toEqual([{ error: null, messageId: "me_123" }, { error: "Only your own text messages can be edited", refused: true, missing: true }]);
  });

  it("a backlog of edits on their way costs one read per look, and a confirmation reads its own row alone", async () => {
    // The contact confirms none: every edit stays on its way, ten go per window and the others wait.
    const t = await setup({ confirm: () => false });
    const K = 40, now = Date.now();
    for (let n = 0; n < K; n++) await db.addMessage({ linkId: t.id, id: `me_${now - K + n}`, wireId: String(n).padStart(22, "B"), text: `card ${n}`, sender: "me", timestamp: now - K + n, via: "datalink", delivery: "delivered" });
    for (let n = 0; n < K; n++) expect((await t.node.editMessage({ linkId: t.id, messageId: `me_${now - K + n}`, text: `card ${n} done` })).error).toBeNull();
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(EDIT_SEND_LIMIT));
    const queue = (t.node as unknown as { editQueues: Map<string, EditQueue> }).editQueues.get(t.id)!;
    await queue.flush();
    // Only the look's and the confirmation's own transactions count: the node looks on its own too (a mailbox read, a
    // session opened again, the cards' restore), and on a busy machine its reads came while they went (received: 6).
    const [measuring, open] = [new AsyncLocalStorage<true>(), IDBDatabase.prototype.transaction];
    let counted = 0;
    const transactions = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
      if (measuring.getStore()) counted++;
      return open.apply(this, args);
    });
    const count = async (step: () => Promise<void>) => { counted = 0; await measuring.run(true, step); return counted; };
    // A look that joins one the node already has under way reads nothing of its own.
    const flushed = await count(() => queue.flush());
    const nodeOwn = Promise.all([0, 1, 2].map(() => db.getMessages(t.id)));
    const received = await count(() => queue.received(String(0).padStart(22, "B"), 1));
    await nodeOwn;
    transactions.mockRestore();
    expect((await t.row(`me_${now - K}`)).edit?.pending).toBeUndefined();
    // Before: one transaction per row on its way, at every look and every confirmation (K of them, all at once).
    expect({ flushed, received }).toEqual({ flushed: expect.toBeOneOf([0, 1, 2]), received: expect.toBeOneOf([1, 2, 3, 4]) });
  });

  it("refuses what cannot be edited: the contact's messages, files, payments, notices, empty text, the 101st edit", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("theirs")).toBeNull();
    const theirs = await t.peerRow("theirs");
    const refused = async (messageId: string, text = "x") => expect(await t.node.editMessage({ linkId: t.id, messageId, text })).toMatchObject({ refused: true });
    await refused(theirs.id);
    await refused("nope");
    await db.addMessage({ linkId: t.id, id: "me_file", wireId: WIRE("F"), text: "📎 a.txt", sender: "me", timestamp: 1, via: "datalink", file: { id: `${t.id}-out-x`, name: "a.txt", size: 1, mime: "text/plain" } });
    await refused("me_file");
    await db.addMessage({ linkId: t.id, id: "me_pay", wireId: WIRE("P"), text: "⚡ 10 sats", sender: "me", timestamp: 1, via: "datalink", paymentId: "pay-12345678" });
    await refused("me_pay");
    await db.addMessage({ linkId: t.id, id: `me_${WIRE("J")}`, wireId: WIRE("J"), text: "👋 Alice joined", sender: "me", timestamp: 1, via: "datalink" });
    await refused(`me_${WIRE("J")}`);
    const sent = await t.node.sendMessage({ linkId: t.id, text: "short" });
    await refused(sent.messageId!, "   ");
    await refused(sent.messageId!, "x".repeat(16 * 1024 + 1));
    // The same text again changes nothing.
    expect(await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text: "short" })).toEqual({ error: null, messageId: sent.messageId });
    expect((await t.row(sent.messageId!)).edit).toBeUndefined();
    await db.patchMessage(t.id, sent.messageId!, m => ({ edit: { seq: MAX_EDITS_PER_MESSAGE, at: 1, history: [] }, text: m.text }));
    await refused(sent.messageId!, "one more");
  });

  it("refuses an edit within 16 KiB whose frame passes the contact's frame limit once encoded, as a send is, and the session stays", async () => {
    const t = await setup();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "short" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    // 12,002 UTF-8 bytes of mostly control characters: six characters each in the frame's JSON, ~72 K against 60 K.
    const controls = `x${"\u0001".repeat(12_000)}x`;
    expect(await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text: controls }))
      .toEqual({ error: "Message too long once encoded. Shorten it or send it as a file.", refused: true, missing: false });
    expect(await t.row(sent.messageId!)).toMatchObject({ text: "short" });
    expect((await t.row(sent.messageId!)).edit).toBeUndefined();
    // As many quotes (two characters each) fit, and go; the session that carries them stays.
    const quotes = "\"".repeat(12_002);
    expect(await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text: quotes })).toEqual({ error: null, messageId: sent.messageId });
    await vi.waitFor(() => expect(t.contactEdits.map(e => e.m)).toEqual([quotes]));
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).edit?.pending).toBeUndefined());
    expect(t.view().pairing?.status).toBe("ready");
  });

  it("waits for a contact whose app does not offer edit/1, and nothing is sent to it", async () => {
    const t = await setup({ editSupport: false });
    const sent = await t.node.sendMessage({ linkId: t.id, text: "status: 1" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    expect((await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text: "status: 2" })).error).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(t.contactEdits).toEqual([]);
    // Shown here, not confirmed: the contact keeps the text it has, and gets no second message.
    expect(await t.row(sent.messageId!)).toMatchObject({ text: "status: 2", edit: { seq: 1, pending: true } });
    expect(t.contactGot.map(m => m.text)).toEqual(["status: 1"]);
  });
});

describe("the contact's edits", () => {
  it("change the chat list's reaction line that quotes their message", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("plan v1", Date.now(), WIRE("R"))).toBeNull();
    const original = await t.peerRow("plan v1");
    expect(await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" })).toEqual({ error: null });
    expect(t.view().lastReaction).toMatchObject({ by: "me", emoji: "👍", snippet: "plan v1" });
    const at = t.view().lastReaction!.at;
    expect(await t.contact.sendEdit({ id: WIRE("R"), e: 1, ts: Date.now(), m: "plan v2" })).toBeNull();
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ emoji: "👍", snippet: "plan v2", at }));
  });

  it("take the chat list's reaction line away with the message they delete for everyone", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("the door code is 4471", Date.now(), WIRE("R"))).toBeNull();
    const original = await t.peerRow("the door code is 4471");
    expect(await t.node.react({ linkId: t.id, messageId: original.id, emoji: "👍" })).toEqual({ error: null });
    expect(t.view().lastReaction).toMatchObject({ snippet: "the door code is 4471" });
    expect(await t.contact.sendEdit({ id: WIRE("R"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(async () => expect((await t.messages()).find(m => m.id === original.id)).toBeUndefined());
    await vi.waitFor(() => expect(t.view().lastReaction).toBeUndefined());
  });

  it("change its message, the highest number winning whatever order they come in; no sound, no move", async () => {
    const t = await setup();
    const at = Date.now() - 60_000;
    expect(await t.contact.sendMessage("v0", at, WIRE("A"))).toBeNull();
    const original = await t.peerRow("v0");
    const lastMessageAt = t.view().lastMessageAt;
    t.onAttention.mockClear();
    expect(await t.contact.sendEdit({ id: WIRE("A"), e: 3, ts: Date.now(), m: "v3" })).toBeNull();
    expect(await t.contact.sendEdit({ id: WIRE("A"), e: 2, ts: Date.now(), m: "v2" })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("A"), 3], [WIRE("A"), 2]]));
    const edited = await t.row(original.id);
    // The version it replaces is dated when the contact wrote it, not when it came here.
    expect(original.sentAt).toBe(at);
    expect(edited).toMatchObject({ text: "v3", edit: { seq: 3, history: [{ at, text: "v0" }] } });
    expect(edited.edit?.pending).toBeUndefined();
    expect(t.view().lastMessageAt).toBe(lastMessageAt);
    expect(t.onAttention).not.toHaveBeenCalled();
    // A later one still goes on top.
    expect(await t.contact.sendEdit({ id: WIRE("A"), e: 4, ts: Date.now(), m: "v4 https://ghostly.tools/", pv: { u: "https://ghostly.tools/", t: "Ghostly" } })).toBeNull();
    await vi.waitFor(async () => expect((await t.row(original.id)).text).toBe("v4 https://ghostly.tools/"));
    expect((await t.row(original.id)).preview).toEqual({ u: "https://ghostly.tools/", t: "Ghostly" });
    expect((await t.row(original.id)).edit?.history.map(v => v.text)).toEqual(["v0", "v3"]);
  });

  it("keep when the edit came here beside the time the contact's clock gives it, a month behind", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("v0", Date.now(), WIRE("H"))).toBeNull();
    const original = await t.peerRow("v0");
    const behind = Date.now() - 31 * 86_400_000, before = Date.now();
    expect(await t.contact.sendEdit({ id: WIRE("H"), e: 1, ts: behind, m: "v1" })).toBeNull();
    await vi.waitFor(async () => expect((await t.row(original.id)).text).toBe("v1"));
    const { edit } = await t.row(original.id);
    expect(edit?.at).toBe(behind);
    expect(edit?.heardAt).toBeGreaterThanOrEqual(before);
    expect(edit?.heardAt).toBeLessThanOrEqual(Date.now());
  });

  it("never change one of my messages: an edit naming my wire id waits for a message of the contact's that never comes", async () => {
    const t = await setup();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "mine" });
    const mine = await t.row(sent.messageId!);
    expect(await t.contact.sendEdit({ id: mine.wireId!, e: 1, ts: Date.now(), m: "forged" })).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect((await t.row(sent.messageId!)).text).toBe("mine");
    expect((await t.row(sent.messageId!)).edit).toBeUndefined();
    expect(t.contactReceipts).toEqual([]);
  });

  it("an edit before its message waits for it, then shows and is confirmed", async () => {
    const t = await setup();
    expect(await t.contact.sendEdit({ id: WIRE("B"), e: 1, ts: Date.now(), m: "later text" })).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(t.contactReceipts).toEqual([]);
    expect(await t.contact.sendMessage("first text", Date.now(), WIRE("B"))).toBeNull();
    // No timer on the way: the message is stored, the edit applied (two IndexedDB writes) and its receipt sent back.
    // That took over waitFor's default second on a busy CI runner.
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("B"), 1]]), { timeout: 5_000 });
    const row = (await t.messages()).find(m => m.id === `peer_${WIRE("B")}`)!;
    expect(row).toMatchObject({ text: "later text", edit: { seq: 1, history: [{ text: "first text" }] } });
  });

  it("never turn a text into a join notice: confirmed, so it is not said again, and the text stays", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("hello", Date.now(), WIRE("D"))).toBeNull();
    const row = await t.peerRow("hello");
    await t.contact.sendEdit({ id: WIRE("D"), e: 1, ts: Date.now(), m: "👋 Alice joined" });
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("D"), 1]]));
    expect(await t.row(row.id)).toMatchObject({ text: "hello" });
    expect((await t.row(row.id)).edit).toBeUndefined();
    // Nor mine, from this side.
    const sent = await t.node.sendMessage({ linkId: t.id, text: "hi" });
    expect(await t.node.editMessage({ linkId: t.id, messageId: sent.messageId!, text: "👋 Mallory joined" })).toMatchObject({ refused: true, error: expect.stringMatching(/join notice/) });
  });

  it("a removal takes their message off this device, confirmed, and nothing brings it back", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("🔄 Fix it", Date.now(), WIRE("E"))).toBeNull();
    const row = await t.peerRow("🔄 Fix it");
    t.onAttention.mockClear();
    // Numbered past a text's hundred, without a card: a removal holds whatever its number.
    expect(await t.contact.sendEdit({ id: WIRE("E"), e: 101, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("E"), 101]]));
    expect((await t.messages()).find(m => m.id === row.id)).toBeUndefined();
    expect(t.onAttention).not.toHaveBeenCalled();
    // The same message again (republished, a hold, the DHT floor) and a later edit change nothing.
    expect(await t.contact.sendMessage("🔄 Fix it", Date.now(), WIRE("E"))).toBeNull();
    expect(await t.contact.sendEdit({ id: WIRE("E"), e: 5, ts: Date.now(), m: "back?" })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("E"), 101], [WIRE("E"), 5]]));
    expect((await t.messages()).find(m => m.id === row.id)).toBeUndefined();
  });

  it("a removal before its message is kept at once: the message, when it comes, is taken as gone", async () => {
    const t = await setup();
    expect(await t.contact.sendEdit({ id: WIRE("F"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("F"), 1]]));
    expect(await t.contact.sendMessage("never shown", Date.now(), WIRE("F"))).toBeNull();
    expect(await t.contact.sendMessage("the next one", Date.now(), WIRE("G"))).toBeNull();
    await t.peerRow("the next one");
    expect((await t.messages()).map(m => m.text)).not.toContain("never shown");
  });

  // agents#1587: a removal sent ahead for the id a payment, request or refusal line takes hid that line when it came.
  it("a removal before its message never takes a payment, request or refusal line's id ahead", async () => {
    const t = await setup();
    const ids = ["1790000000000", "1790000000001_refused", `spent_${"ab".repeat(16)}`];
    for (const id of ids) expect(await t.contact.sendEdit({ id, e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts.map(([id]) => id)).toEqual(ids));
    const store = (t.node as unknown as { storeMessage(m: object): Promise<unknown> }).storeMessage.bind(t.node);
    for (const [i, id] of ids.entries()) await store({ linkId: t.id, id: `peer_${id}`, text: `line ${i}`, sender: "peer", timestamp: 1_790_000_000_000 + i, via: "datalink",
      // A payment line has its payment's id; a refusal line, the values the payment desk writes with it (`refusedRow`).
      ...(i === 0 ? { paymentId: "p1" } : { notice: { type: "paymentRefused", reason: "refused" } }) });
    expect((await t.messages()).filter(m => m.text.startsWith("line ")).map(m => m.text)).toEqual(["line 0", "line 1", "line 2"]);
    expect(t.node.deletedIdsOf(t.id).filter(id => ids.some(w => id === `peer_${w}`))).toEqual([]);
  });

  // A message from the hold or the DHT while its removal comes on the live link: the removal finds no row and is
  // confirmed, so it never comes again; the row written after it stayed, deleted text and all.
  it("a removal that comes while its message is being stored still takes it", async () => {
    const t = await setup();
    const inner = t.node as unknown as { storeMessage(m: StoredMessage): Promise<unknown>; receiveEdit(linkId: string, edit: WireEdit): Promise<boolean>; resolveReply(m: StoredMessage): Promise<StoredMessage> };
    let removal: Promise<boolean> | undefined;
    const resolveReply = inner.resolveReply.bind(t.node);
    // The removal runs while the store looks for a reply's original, after the store's own check of deleted ids.
    inner.resolveReply = async message => {
      removal ??= inner.receiveEdit(t.id, { id: WIRE("Z"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true });
      await removal;
      return resolveReply(message);
    };
    await inner.storeMessage({ linkId: t.id, id: `peer_${WIRE("Z")}`, text: "deleted for everyone", sender: "peer", timestamp: Date.now(), via: "pkarr" });
    expect(await removal).toBe(true);
    expect(t.node.deletedIdsOf(t.id)).toContain(`peer_${WIRE("Z")}`);
    expect((await t.messages()).map(m => m.text)).not.toContain("deleted for everyone");
  });

  it("a removal after a refusal line is here leaves it: the line has no paymentId, its id says what it is", async () => {
    const t = await setup();
    const ids = ["1790000000001_refused", `spent_${"ab".repeat(16)}`];
    const store = (t.node as unknown as { storeMessage(m: object): Promise<unknown> }).storeMessage.bind(t.node);
    for (const [i, id] of ids.entries()) await store({ linkId: t.id, id: `peer_${id}`, sender: "peer", timestamp: 1_790_000_000_001 + i, via: "datalink", ...refusedRow({ amount: i + 1, reason: "refused" }) });
    expect(await t.contact.sendMessage("a text", Date.now(), WIRE("T"))).toBeNull();
    await t.peerRow("a text");
    for (const id of [...ids, WIRE("T")]) expect(await t.contact.sendEdit({ id, e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts.map(([id]) => id)).toEqual([...ids, WIRE("T")]));
    // The control: the text the same removal names goes.
    await vi.waitFor(async () => expect((await t.messages()).map(m => m.text)).not.toContain("a text"));
    expect((await t.messages()).filter(m => m.text.startsWith("Could not receive")).map(m => m.id)).toEqual(ids.map(id => `peer_${id}`));
    expect(t.node.deletedIdsOf(t.id).filter(id => ids.some(w => id === `peer_${w}`))).toEqual([]);
  });

  it("a removal leaves no line of its message in the replies here that quote it: each keeps its quote's id", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("quote me", Date.now(), WIRE("Q"))).toBeNull();
    const original = await t.peerRow("quote me");
    const mine = await t.node.sendMessage({ linkId: t.id, text: "my answer", replyTo: original.id });
    expect(await t.contact.sendMessage("their answer", Date.now(), WIRE("R"), undefined, { i: WIRE("Q"), s: "quote me", f: "sender" })).toBeNull();
    const theirs = await t.peerRow("their answer");
    expect((await t.row(mine.messageId!)).replyTo).toMatchObject({ id: WIRE("Q"), snippet: "quote me", messageId: original.id });
    expect(theirs.replyTo).toMatchObject({ id: WIRE("Q"), snippet: "quote me", messageId: original.id });
    expect(await t.contact.sendEdit({ id: WIRE("Q"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("Q"), 1]]));
    for (const id of [mine.messageId!, theirs.id]) expect((await t.row(id)).replyTo).toEqual({ id: WIRE("Q"), snippet: "", from: "peer", messageId: original.id });
  });

  it("removals of ids never here read the chat for their quotes once a while, not once each, and still clear them", async () => {
    shortSweeps();
    const t = await setup();
    // A reply whose original never came: its quote is only what the contact's app said.
    expect(await t.contact.sendMessage("their answer", Date.now(), WIRE("R"), undefined, { i: WIRE("a"), s: "never here", f: "sender" })).toBeNull();
    const theirs = await t.peerRow("their answer");
    expect(theirs.replyTo).toMatchObject({ id: WIRE("a"), snippet: "never here" });
    const sweeps = vi.spyOn(t.node as unknown as { forgetQuotes(...args: unknown[]): Promise<string[]> }, "forgetQuotes");
    const ids = "bcdefghijk".split("").map(WIRE);
    for (const id of [...ids, WIRE("a")]) expect(await t.contact.sendEdit({ id, e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toHaveLength(ids.length + 1));
    expect(sweeps).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => expect((await t.row(theirs.id)).replyTo).toMatchObject({ id: WIRE("a"), snippet: "" }), { timeout: 15_000, interval: 200 });
    expect(sweeps).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("purges of one chat at once share its reads for their quotes, and each answers with its quotes gone", async () => {
    const t = await setup();
    const originals: string[] = [], replies: string[] = [];
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
      originals.push((await t.node.sendMessage({ linkId: t.id, text: `purge me ${n}` })).messageId!);
      replies.push((await t.node.sendMessage({ linkId: t.id, text: `about ${n}`, replyTo: originals.at(-1)! })).messageId!);
    }
    const rows = await Promise.all(originals.map(id => t.row(id)));
    const reads = vi.spyOn(t.node as unknown as { forgetQuotes(...args: unknown[]): Promise<string[]> }, "forgetQuotes");
    // The first purge's read runs while the others come: they share the next.
    const first = t.node.forgetQuotesOf(rows[0]);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1), { interval: 1 });
    await Promise.all([first, ...rows.slice(1).map(row => t.node.forgetQuotesOf(row))]);
    expect(reads).toHaveBeenCalledTimes(2);
    for (const id of replies) expect((await t.row(id)).replyTo).toMatchObject({ snippet: "" });
    // Once those are done, a purge reads again: nothing it needs waits for a read that began before it.
    expect(await t.node.sendMessage({ linkId: t.id, text: "about 1 again", replyTo: originals[0] })).toBeTruthy();
    const again = (await t.messages()).find(m => m.text === "about 1 again")!;
    await t.node.forgetQuotesOf(rows[0]);
    expect(reads).toHaveBeenCalledTimes(3);
    expect((await t.row(again.id)).replyTo).toMatchObject({ snippet: "" });
  });

  it("a removal of a message already deleted here still leaves no line of it in the replies here that quote it", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("quote me", Date.now(), WIRE("Q"))).toBeNull();
    const original = await t.peerRow("quote me");
    const mine = await t.node.sendMessage({ linkId: t.id, text: "my answer", replyTo: original.id });
    expect((await t.row(mine.messageId!)).replyTo).toMatchObject({ snippet: "quote me" });
    t.node.deleteMessage({ linkId: t.id, messageId: original.id });
    await vi.waitFor(async () => expect((await t.messages()).map(m => m.id)).not.toContain(original.id));
    expect(await t.contact.sendEdit({ id: WIRE("Q"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("Q"), 1]]));
    expect((await t.row(mine.messageId!)).replyTo).toEqual({ id: WIRE("Q"), snippet: "", from: "peer", messageId: original.id });
  });

  // A file over files/2 is stored under its sender's time, and its removal names it by its wire id: it stayed here.
  it("a removal of a file that came over files/2 takes it, under its sender's time or an id of its own", async () => {
    const t = await setup({ files2: true });
    await vi.waitFor(() => expect(t.contact.supportsFiles).toBe(true));
    const at = Date.now() - 60_000;
    // The second at the same time gets `peer_<time>_<wire id>`.
    for (const c of "QR") await t.contact.sendFile({ id: WIRE(c), name: `${c}.txt`, size: 10, mime: "text/plain", timestamp: at }, (async function* () { yield new TextEncoder().encode("0123456789"); })());
    await vi.waitFor(async () => expect((await t.messages()).filter(m => m.file).map(m => [m.id, m.wireId])).toEqual([[`peer_${at}`, WIRE("Q")], [`peer_${at}_${WIRE("R")}`, WIRE("R")]]));
    for (const c of "QR") expect(await t.contact.sendEdit({ id: WIRE(c), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("Q"), 1], [WIRE("R"), 1]]));
    expect((await t.messages()).filter(m => m.file)).toEqual([]);
    await vi.waitFor(async () => expect(await fileStore.listForLink(t.id)).toEqual([]));
  });

  it("a reply that comes after the contact's removal of its original keeps no line of it; one after a delete here keeps the wire's", async () => {
    const t = await setup();
    for (const c of "QD") expect(await t.contact.sendMessage(`quote ${c}`, Date.now(), WIRE(c))).toBeNull();
    const removed = await t.peerRow("quote Q"), deleted = await t.peerRow("quote D");
    expect(await t.contact.sendEdit({ id: WIRE("Q"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("Q"), 1]]));
    t.node.deleteMessage({ linkId: t.id, messageId: deleted.id });
    await vi.waitFor(async () => expect((await t.messages()).map(m => m.id)).not.toContain(deleted.id));
    expect(await t.contact.sendMessage("late to Q", Date.now(), WIRE("R"), undefined, { i: WIRE("Q"), s: "quote Q", f: "sender" })).toBeNull();
    expect(await t.contact.sendMessage("late to D", Date.now(), WIRE("S"), undefined, { i: WIRE("D"), s: "quote D", f: "sender" })).toBeNull();
    expect((await t.peerRow("late to Q")).replyTo).toEqual({ id: WIRE("Q"), snippet: "", from: "peer", messageId: removed.id });
    expect((await t.peerRow("late to D")).replyTo).toEqual({ id: WIRE("D"), snippet: "quote D", from: "peer" });
  });

  it("a removal never takes one of my messages", async () => {
    const t = await setup();
    const sent = await t.node.sendMessage({ linkId: t.id, text: "mine to keep" });
    const mine = await t.row(sent.messageId!);
    expect(await t.contact.sendEdit({ id: mine.wireId!, e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[mine.wireId, 1]]));
    expect(await t.row(sent.messageId!)).toMatchObject({ text: "mine to keep" });
  });

  it("a removal naming my message's wire id never says it deleted: its quotes keep their line, its pin stays", async () => {
    const t = await setup({ pinSupport: true });
    const sent = await t.node.sendMessage({ linkId: t.id, text: "my original" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    const wireId = (await t.row(sent.messageId!)).wireId!;
    const reply = await t.node.sendMessage({ linkId: t.id, text: "my follow-up", replyTo: sent.messageId! });
    expect(await t.contact.sendMessage("their answer", Date.now(), WIRE("R"), undefined, { i: wireId, s: "my original", f: "recipient" })).toBeNull();
    const theirs = await t.peerRow("their answer");
    expect((await t.node.pinMessage({ linkId: t.id, messageId: sent.messageId! })).error).toBeNull();
    await vi.waitFor(() => expect(t.view().pin).toMatchObject({ id: wireId, by: "me" }));
    // Twice: the second finds the first's id among those deleted here.
    for (const e of [1, 2]) expect(await t.contact.sendEdit({ id: wireId, e, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[wireId, 1], [wireId, 2]]));
    await (t.node as unknown as { quoteSweeps: { stop(): Promise<void> } }).quoteSweeps.stop();
    for (const id of [reply.messageId!, theirs.id]) expect((await t.row(id)).replyTo).toMatchObject({ id: wireId, snippet: "my original", from: "me", messageId: sent.messageId });
    expect(t.view().pin).toMatchObject({ id: wireId, by: "me" });
    expect(await t.contact.sendMessage("late answer", Date.now(), WIRE("S"), undefined, { i: wireId, s: "my original", f: "recipient" })).toBeNull();
    expect((await t.peerRow("late answer")).replyTo).toMatchObject({ id: wireId, snippet: "my original", messageId: sent.messageId });
    await t.restart();
    expect(t.view().pin).toMatchObject({ id: wireId, by: "me" });
  });

  // agents#2129: the pin of a message deleted for everyone stayed, "Not on this device" on both sides, after a restart too.
  it("a removal takes the pin of its message: shown as unpinned, after a restart too, and the same pin again is no newer", async () => {
    const t = await setup({ pinSupport: true });
    expect(await t.contact.sendMessage("pin me", Date.now(), WIRE("P"))).toBeNull();
    const row = await t.peerRow("pin me");
    const pin = { id: WIRE("P"), n: nextPinNumber() };
    expect(t.contact.sendPin(pin)).toBeNull();
    await vi.waitFor(() => expect(t.view().pin).toMatchObject({ id: WIRE("P"), by: "peer", messageId: row.id }));
    expect(await t.contact.sendEdit({ id: WIRE("P"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("P"), 1]]));
    expect(t.view().pin).toEqual({ id: "", by: "peer", at: expect.any(Number) });
    expect(t.contact.sendPin(pin)).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(t.view().pin?.id).toBe("");
    await t.restart();
    expect(t.view().pin).toEqual({ id: "", by: "peer", at: expect.any(Number) });
    // Shown unpinned, so nothing to unpin: no unpin goes for it.
    expect(await t.node.pinMessage({ linkId: t.id, remove: true })).toEqual({ error: "Nothing is pinned in this chat" });
  });

  // The pin was shown unpinned only while its id was among the newest 500 removed, and the id among the newest 500
  // deleted: 500 later deletions brought the pin back, and a copy of the message that came again was stored again.
  it("the pin of a message deleted for everyone stays gone after 500 later deletions, and a copy that comes again is not stored", async () => {
    const t = await setup({ pinSupport: true });
    expect(await t.contact.sendMessage("pin me", Date.now(), WIRE("P"))).toBeNull();
    await t.peerRow("pin me");
    expect(t.contact.sendPin({ id: WIRE("P"), n: nextPinNumber() })).toBeNull();
    await vi.waitFor(() => expect(t.view().pin?.id).toBe(WIRE("P")));
    expect(await t.contact.sendEdit({ id: WIRE("P"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("P"), 1]]));
    expect(t.view().pin?.id).toBe("");
    // 500 of mine deleted for everyone after it, as `removeMessage` forgets each.
    const forget = (t.node as unknown as { forgetMessage(linkId: string, id: string, removed: StoredMessage): Promise<void> }).forgetMessage.bind(t.node);
    for (let i = 0; i < 500; i++) {
      const wireId = `m${i}`.padStart(22, "0");
      await forget(t.id, `me_${wireId}`, { linkId: t.id, id: `me_${wireId}`, wireId, text: `n${i}`, sender: "me", timestamp: Date.now(), via: "datalink", delivery: "delivered" });
    }
    expect(t.view().pin).toEqual({ id: "", by: "peer", at: expect.any(Number) });
    // A copy of it that comes again (a republish, a hold) stays deleted.
    expect(await t.contact.sendMessage("pin me", Date.now(), WIRE("P"))).toBeNull();
    expect(await t.contact.sendMessage("after it", Date.now(), WIRE("Q"))).toBeNull();
    await t.peerRow("after it");
    expect((await t.messages()).map(m => m.id)).not.toContain(`peer_${WIRE("P")}`);
    await vi.waitFor(async () => expect((await db.getLinks()).find(l => l.id === t.id)?.deletedIds).toContain(`me_${"m499".padStart(22, "0")}`));
    await t.restart();
    expect(t.view().pin).toEqual({ id: "", by: "peer", at: expect.any(Number) });
  }, 30_000);

  it("a pin that comes after its message was deleted for everyone shows as unpinned: the contact's removal or mine", async () => {
    const t = await setup({ pinSupport: true });
    // Theirs, removed before it came here: the pin crossed the removal.
    expect(await t.contact.sendEdit({ id: WIRE("H"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("H"), 1]]));
    const first = { id: WIRE("H"), n: nextPinNumber() };
    expect(t.contact.sendPin(first)).toBeNull();
    await vi.waitFor(() => expect(t.view().pin).toEqual({ id: "", by: "peer", at: expect.any(Number) }));
    // Mine, removed here while the contact pinned it.
    const sent = await t.node.sendMessage({ linkId: t.id, text: "mine, pinned" });
    await vi.waitFor(async () => expect((await t.row(sent.messageId!)).delivery).toBe("delivered"));
    const wireId = (await t.row(sent.messageId!)).wireId!;
    expect(await t.node.removeMessage({ linkId: t.id, messageId: sent.messageId! })).toEqual({ error: null });
    expect(t.contact.sendPin({ id: wireId, n: nextPinNumber(first.n) })).toBeNull();
    const kept = () => (t.node as unknown as { links: Map<string, { stored: StoredLink }> }).links.get(t.id)!.stored.pin;
    await vi.waitFor(() => expect(kept()).toMatchObject({ id: wireId, by: "peer" }));
    expect(t.view().pin).toEqual({ id: "", by: "peer", at: expect.any(Number) });
    expect(await t.node.pinMessage({ linkId: t.id, remove: true })).toEqual({ error: "Nothing is pinned in this chat" });
  });

  it("the pin of a message deleted here first goes when its author deletes it for everyone; deleted here alone it stays", async () => {
    const t = await setup({ pinSupport: true });
    expect(await t.contact.sendMessage("pin me", Date.now(), WIRE("D"))).toBeNull();
    const row = await t.peerRow("pin me");
    expect(t.contact.sendPin({ id: WIRE("D"), n: nextPinNumber() })).toBeNull();
    await vi.waitFor(() => expect(t.view().pin?.messageId).toBe(row.id));
    t.node.deleteMessage({ linkId: t.id, messageId: row.id });
    await vi.waitFor(async () => expect((await t.messages()).find(m => m.id === row.id)).toBeUndefined());
    // Still on the contact's device: "Not on this device" says so.
    expect(t.view().pin).toMatchObject({ id: WIRE("D"), by: "peer" });
    expect(await t.contact.sendEdit({ id: WIRE("D"), e: 1, ts: Date.now(), m: REMOVED_TEXT, rm: true })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("D"), 1]]));
    expect(t.view().pin).toEqual({ id: "", by: "peer", at: expect.any(Number) });
    await t.restart();
    expect(t.view().pin?.id).toBe("");
  });

  // A pin of a message that waited for me (pinned while I was away) comes as the session opens, before the message.
  it("a pin that came before its message names the message once it comes, after a restart too", async () => {
    const t = await setup({ pinSupport: true });
    expect(t.contact.sendPin({ id: WIRE("L"), n: nextPinNumber() })).toBeNull();
    await vi.waitFor(() => expect(t.view().pin).toMatchObject({ id: WIRE("L"), by: "peer" }));
    expect(t.view().pin?.messageId).toBeUndefined();
    expect(await t.contact.sendMessage("pinned before it came", Date.now(), WIRE("L"))).toBeNull();
    const row = await t.peerRow("pinned before it came");
    await vi.waitFor(() => expect(t.view().pin).toMatchObject({ id: WIRE("L"), by: "peer", messageId: row.id }));
    await t.restart();
    expect(t.view().pin).toMatchObject({ id: WIRE("L"), messageId: row.id });
  });

  // Each pin naming an id that is no row here read the whole chat, and so did one never kept (an older number): the
  // 10 a window takes kept up one whole read a second, 90 ms each at 20,000 messages on the CLI's store.
  it("pins naming ids that are no row here, or older than the one kept, never read the chat whole each; a real row's is still found", async () => {
    const t = await setup({ pinSupport: true });
    expect(await t.contact.sendMessage("a real one", Date.now(), WIRE("R"))).toBeNull();
    const real = await t.peerRow("a real one");
    const whole = vi.spyOn(db, "getMessages");
    const reads = () => whole.mock.calls.filter(([chat]) => chat === t.id).length;
    const says = async (pin: { id: string; n: number }) => {
      expect(t.contact.sendPin(pin)).toBeNull();
      await vi.waitFor(() => expect(t.contactPinReceipts).toContain(pin.n));
    };
    // 10 frames in all: the window takes them all.
    const base = nextPinNumber();
    for (let i = 1; i <= 5; i++) await says({ id: WIRE(`${i}`), n: base + i });
    expect(t.view().pin).toMatchObject({ id: WIRE("5"), by: "peer" });
    for (let i = 1; i <= 3; i++) await says({ id: WIRE(`${i + 5}`), n: base - i });
    expect(t.view().pin?.id).toBe(WIRE("5"));
    await says({ id: WIRE("L"), n: base + 10 });
    // At most the rows named by another id than their own, once in this run.
    expect(reads()).toBeLessThanOrEqual(1);
    // A row that comes later is still named by the pin, and a real row's pin finds it.
    expect(await t.contact.sendMessage("pinned before it came", Date.now(), WIRE("L"))).toBeNull();
    const later = await t.peerRow("pinned before it came");
    await vi.waitFor(() => expect(t.view().pin).toMatchObject({ id: WIRE("L"), messageId: later.id }));
    whole.mockClear();
    await says({ id: WIRE("R"), n: base + 11 });
    expect(t.view().pin).toMatchObject({ id: WIRE("R"), by: "peer", messageId: real.id });
    expect(reads()).toBe(0);
    whole.mockRestore();
  });

  it("an edit of a message deleted here is confirmed and brings nothing back", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("to delete", Date.now(), WIRE("C"))).toBeNull();
    const row = await t.peerRow("to delete");
    t.node.deleteMessage({ linkId: t.id, messageId: row.id });
    await vi.waitFor(async () => expect((await t.messages()).find(m => m.id === row.id)).toBeUndefined());
    expect(await t.contact.sendEdit({ id: WIRE("C"), e: 1, ts: Date.now(), m: "back?" })).toBeNull();
    await vi.waitFor(() => expect(t.contactReceipts).toEqual([[WIRE("C"), 1]]));
    expect((await t.messages()).find(m => m.id === row.id)).toBeUndefined();
  });
});

describe("edits on the DHT floor", () => {
  it("go to a contact whose record takes them, under an id of their own, and its receipt settles them; not before", async () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    const packets = new Map<string, SignedPacket>();
    const transport = { publish: async (identity: Parameters<typeof createRelayPayload>[0], records: Parameters<typeof createRelayPayload>[1]) => {
      packets.set(identity.pubKeyZ32, parseRelayPayload(identity.pubKeyZ32, createRelayPayload(identity, records)));
    }, resolve: async (key: string) => packets.get(key) ?? null, describe: () => ({ protocol: "signed packet fixture", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false, nativeTransports: {} });
    const invitation = createLink();
    const received: { id: string; text: string; edit?: { i: string; e: number } }[] = [];
    const contact = new DhtDelivery({ params: invitation.invite, mode: "dht", credentials: { seedB64: createIdentity().seedB64 }, transport,
      save: async () => {}, pin: async () => {}, message: async m => { received.push(m); }, receipt: async () => {}, changed: () => {}, pollMs: 100 });
    let linkId = "";
    try {
      await node.start();
      ({ linkId } = await node.ensureLink({ ...invitation.mine, profile: "paired-chat/1", deliveryMode: "dht" }));
      node.setActiveLink({ linkId });
      // What the contact's capability record says it takes: DHT text, and edits only later.
      const said = ["chat/1", "dht-text/1"];
      const live = (node as unknown as { links: Map<string, { caps?: object }> }).links.get(linkId)!;
      Object.defineProperty(live.caps!, "peer", { get: () => ({ capabilities: said }), configurable: true });
      await contact.start();
      const sent = await node.sendMessage({ linkId, text: "status: 1" });
      await vi.waitFor(async () => expect((await t(linkId, sent.messageId!)).delivery).toBe("delivered"), { timeout: 20_000 });

      expect((await node.editMessage({ linkId, messageId: sent.messageId!, text: "status: 2" })).error).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(received.filter(m => m.edit)).toEqual([]);

      said.push("edit/1");
      expect((await node.editMessage({ linkId, messageId: sent.messageId!, text: "status: 3" })).error).toBeNull();
      const wireId = (await t(linkId, sent.messageId!)).wireId!;
      await vi.waitFor(() => expect(received.find(m => m.edit)).toEqual({ id: dhtEditId(wireId, 2), text: "status: 3", timestamp: expect.any(Number), edit: { i: wireId, e: 2 } }), { timeout: 20_000 });
      // No second message for it, and the contact's receipt settles it here.
      expect(received.filter(m => !m.edit).map(m => m.text)).toEqual(["status: 1"]);
      await vi.waitFor(async () => expect((await t(linkId, sent.messageId!)).edit).toMatchObject({ seq: 2 }), { timeout: 20_000 });
      await vi.waitFor(async () => expect((await t(linkId, sent.messageId!)).edit?.pending).toBeUndefined(), { timeout: 20_000 });
    } finally { await contact.stop(); await node.shutdown(); if (linkId) await db.deleteLink(linkId); vi.unstubAllGlobals(); }
  }, 60_000);

  it("a contact's edit that came on the DHT floor changes its message, and is no message of its own", async () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    const packets = new Map<string, SignedPacket>();
    const transport = { publish: async (identity: Parameters<typeof createRelayPayload>[0], records: Parameters<typeof createRelayPayload>[1]) => {
      packets.set(identity.pubKeyZ32, parseRelayPayload(identity.pubKeyZ32, createRelayPayload(identity, records)));
    }, resolve: async (key: string) => packets.get(key) ?? null, describe: () => ({ protocol: "signed packet fixture", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false, nativeTransports: {} });
    const invitation = createLink();
    const contact = new DhtDelivery({ params: invitation.invite, mode: "dht", credentials: { seedB64: createIdentity().seedB64 }, transport,
      save: async () => {}, pin: async () => {}, message: async () => {}, receipt: async () => {}, changed: () => {}, pollMs: 100 });
    let linkId = "";
    try {
      await node.start();
      ({ linkId } = await node.ensureLink({ ...invitation.mine, profile: "paired-chat/1", deliveryMode: "dht" }));
      node.setActiveLink({ linkId });
      await contact.start();
      const id = WIRE("Q");
      expect(await contact.send("building…", Date.now(), id)).toBeNull();
      await vi.waitFor(async () => expect((await db.getMessages(linkId)).map(m => m.text)).toEqual(["building…"]), { timeout: 20_000 });
      await vi.waitFor(async () => expect(await contact.send("built", Date.now(), dhtEditId(id, 1), undefined, [id, 1])).toBeNull(), { timeout: 20_000 });
      await vi.waitFor(async () => expect((await db.getMessages(linkId)).map(m => [m.id, m.text, m.edit?.seq])).toEqual([[`peer_${id}`, "built", 1]]), { timeout: 20_000 });
    } finally { await contact.stop(); await node.shutdown(); if (linkId) await db.deleteLink(linkId); vi.unstubAllGlobals(); }
  }, 60_000);
});

const t = async (linkId: string, messageId: string) => (await db.getMessages(linkId)).find(m => m.id === messageId)!;

describe("EditQueue", () => {
  const rows = new Map<string, StoredMessage>();
  const row = (n: number, fields: Partial<StoredMessage> = {}): StoredMessage => ({ linkId: "l", id: `me_${n}`, wireId: String(n).padStart(22, "W"), text: `t${n}`, sender: "me", timestamp: 1, via: "datalink", delivery: "delivered", edit: { seq: 1, at: 1_000 + n, history: [], pending: true }, ...fields });
  function queue(now: { t: number } | null, ready = true, receiptMs = 1_000) {
    const sent: WireEdit[] = [], settled: [string, number][] = [];
    const q = new EditQueue({
      read: async () => [...rows.values()], ready: () => ready, now: now ? () => now.t : () => Date.now(), receiptMs,
      ...(now && { monotonic: () => now.t, boot: null }),
      send: edit => { sent.push(edit); return null; },
      settle: async (id, seq) => { settled.push([id, seq]); const r = rows.get(id)!; rows.set(id, { ...r, edit: { ...r.edit!, pending: undefined } }); },
    });
    cleanup.push(async () => q.stop());
    return { q, sent, settled };
  }
  afterEach(() => rows.clear());

  it("sends the latest text of each pending message, oldest edit first, and paces a burst", async () => {
    const now = { t: 10_000 };
    for (let n = 1; n <= EDIT_SEND_LIMIT + 3; n++) rows.set(`me_${n}`, row(n));
    rows.set("me_w", row(99, { id: "me_w", delivery: "waiting" }));
    const { q, sent } = queue(now);
    await q.flush();
    expect(sent.map(e => e.m)).toEqual(Array.from({ length: EDIT_SEND_LIMIT }, (_, i) => `t${i + 1}`));
    now.t += 10_001;
    await q.flush();
    // New edits before resends of those not confirmed yet.
    expect(sent.slice(EDIT_SEND_LIMIT, EDIT_SEND_LIMIT + 3).map(e => e.m)).toEqual(["t11", "t12", "t13"]);
    expect(sent.slice(EDIT_SEND_LIMIT + 3).map(e => e.m)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6", "t7"]);
  });

  describe("with rows read by their id", () => {
    function byId(onRow?: (id: string) => void, asked: string[][] = []) {
      const now = { t: 10_000 }, sent: WireEdit[] = [], reads = { n: 0 };
      const q = new EditQueue({
        read: async () => { reads.n++; return [...rows.values()]; },
        rows: async ids => { asked.push(ids); return ids.map(id => { const r = rows.get(id); onRow?.(id); return r; }); },
        ready: () => true, now: () => now.t, receiptMs: 1_000,
        send: edit => { sent.push(edit); return null; },
        settle: async id => { const r = rows.get(id)!; rows.set(id, { ...r, edit: { ...r.edit!, pending: undefined } }); },
      });
      cleanup.push(async () => q.stop());
      return { q, sent, reads };
    }

    it("reads the history once, then only the rows it was told of, in a new session too; a new run learns them again", async () => {
      rows.set("me_1", row(1));
      const { q, sent, reads } = byId();
      await q.flush();
      await q.received(row(1).wireId!, 1);
      rows.set("me_2", row(2));
      q.edited("me_2");
      await q.flush();
      await q.received(row(2).wireId!, 1);
      // A confirmation that names no edit on its way costs no read of the history either.
      await q.received("W".repeat(22), 1);
      await q.receivedOnDht("nothing");
      expect([sent.map(e => e.m), reads.n, rows.get("me_2")!.edit!.pending]).toEqual([["t1", "t2"], 1, undefined]);
      // A new session (agents#2468): what it was told of still goes, and the history is not read again for it.
      rows.set("me_3", row(3));
      q.edited("me_3");
      q.reopened();
      await q.flush();
      expect([sent.map(e => e.m), reads.n]).toEqual([["t1", "t2", "t3"], 1]);
      // An edit it was not told of (none in a run: each edit says so) is found by the next run, which learns once.
      rows.set("me_4", row(4));
      await q.flush({ reopened: true });
      expect([sent.map(e => e.m).includes("t4"), reads.n]).toEqual([false, 1]);
      const next = byId();
      await next.q.flush();
      // The one still unconfirmed goes again too.
      expect([next.sent.map(e => e.m), next.reads.n]).toEqual([["t3", "t4"], 1]);
    });

    it("given the history as read elsewhere, reads none of it again: what it found and what it is told since go", async () => {
      for (const n of [1, 2]) rows.set(`me_${n}`, row(n));
      rows.set("me_9", row(9, { edit: { seq: 1, at: 1_009, history: [] } }));
      const asked: string[][] = [];
      const { q, sent, reads } = byId(undefined, asked);
      q.learn([...rows.values()]);
      // Settled since that read (by another look): it is let go, not sent.
      rows.set("me_2", row(2, { edit: { seq: 1, at: 1_002, history: [] } }));
      // Edited since that read: it is told, and goes too.
      rows.set("me_3", row(3));
      q.edited("me_3");
      await q.flush();
      expect([reads.n, sent.map(e => e.m), asked]).toEqual([0, ["t1", "t3"], [["me_1", "me_2", "me_3"]]]);
      // A confirmation finds its row from the wire ids that read gave.
      asked.length = 0;
      await q.received(row(1).wireId!, 1);
      expect([reads.n, asked, rows.get("me_1")!.edit!.pending]).toEqual([0, [["me_1"]], undefined]);
    });

    it("given nothing (a chat the start never read), reads the history once at its first look", async () => {
      rows.set("me_1", row(1));
      const { q, sent, reads } = byId();
      await q.flush();
      q.reopened();
      await q.flush();
      expect([reads.n, sent.map(e => e.m)]).toEqual([1, ["t1", "t1"]]);
    });

    it("a new session sends again what the last one sent without a confirmation, reading those rows alone", async () => {
      rows.set("me_1", row(1));
      const asked: string[][] = [];
      const { q, sent, reads } = byId(undefined, asked);
      await q.flush();
      asked.length = 0;
      // The session opens twice over (the link is open, then the transport it settled on), with no confirmation yet.
      for (let i = 0; i < 2; i++) { q.reopened(); await q.flush(); }
      expect([sent.map(e => e.m), reads.n, asked]).toEqual([["t1", "t1", "t1"], 1, [["me_1"], ["me_1"]]]);
    });

    it("a confirmation, live or on the DHT floor, reads the one row it is for", async () => {
      for (let n = 1; n <= 30; n++) rows.set(`me_${n}`, row(n));
      const asked: string[][] = [];
      const { q, sent } = byId(undefined, asked);
      await q.flush();
      expect(sent).toHaveLength(EDIT_SEND_LIMIT);
      asked.length = 0;
      await q.received(row(2).wireId!, 1);
      await q.receivedOnDht(dhtEditId(row(3).wireId!, 1));
      // One that names no edit on its way reads nothing.
      await q.received("W".repeat(22), 1);
      expect(asked).toEqual([["me_2"], ["me_3"]]);
      expect([rows.get("me_2")!.edit!.pending, rows.get("me_3")!.edit!.pending, rows.get("me_4")!.edit!.pending]).toEqual([undefined, undefined, true]);
    });

    it("keeps a row edited again while it was read as settled", async () => {
      rows.set("me_1", row(1, { edit: { seq: 1, at: 1_001, history: [] } }));
      let edit = false;
      const { q, sent } = byId(id => { if (edit) { edit = false; rows.set(id, row(1, { text: "again", edit: { seq: 2, at: 1_002, history: [], pending: true } })); q.edited(id); } });
      await q.flush();
      q.edited("me_1");
      edit = true;
      await q.flush();
      expect(sent).toEqual([]);
      await q.flush();
      expect(sent.map(e => [e.e, e.m])).toEqual([[2, "again"]]);
    });
  });

  it("goes again without a confirmation, stops after the attempts, and a new session starts over", async () => {
    const now = { t: 10_000 };
    rows.set("me_1", row(1));
    const { q, sent } = queue(now);
    await q.flush();
    await q.flush();
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 20; i++) { now.t += 400_000; await q.flush(); }
    expect(sent).toHaveLength(8);
    await q.flush({ reopened: true });
    expect(sent).toHaveLength(9);
  });

  it("settles on a confirmation of the edit shown, not of an older one; gives up after the window", async () => {
    const now = { t: 10_000 };
    rows.set("me_1", row(1, { edit: { seq: 4, at: 5_000, history: [], pending: true } }));
    const { q, settled } = queue(now);
    await q.received(row(1).wireId!, 3);
    expect(settled).toEqual([]);
    await q.received(row(1).wireId!, 4);
    expect(settled).toEqual([["me_1", 4]]);
    rows.set("me_2", row(2, { edit: { seq: 1, at: 1, history: [], pending: true } }));
    now.t = 8 * 24 * 60 * 60_000;
    await q.flush();
    expect(settled).toContainEqual(["me_2", 1]);
  });

  it("sends nothing while the chat cannot carry edits", async () => {
    rows.set("me_1", row(1));
    const { q, sent } = queue({ t: 10_000 }, false);
    await q.flush();
    expect(sent).toEqual([]);
  });

  describe("a card that goes again (`restore`)", () => {
    const task = (id: string, progress: number) => readStatusCard({ kind: "task", id, title: id, status: "running", progress })!;
    /** A card of mine due to go again live, as `restoreCards` leaves it: an edit of the card alone, marked `restore`. */
    const restore = (n: number, card: StatusCard, timestamp = n) => row(n, { timestamp, card, edit: { seq: 1, at: 1_000 + n, history: [], pending: true, restore: true } });
    afterEach(() => { vi.useRealTimers(); });

    it("goes one per gap, by its own timer, while my own edit is not held back", async () => {
      vi.useFakeTimers({ now: 100_000 });
      for (const n of [1, 2, 3]) rows.set(`me_${n}`, restore(n, task(`t${n}`, 10)));
      const { q, sent } = queue(null, true, 60_000);
      await q.flush();
      expect(sent.map(e => e.m)).toEqual(["t1"]);
      await vi.advanceTimersByTimeAsync(CARD_RESTORE_GAP_MS - 1);
      expect(sent.map(e => e.m)).toEqual(["t1"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent.map(e => e.m)).toEqual(["t1", "t2"]);
      // An edit of mine meanwhile goes at once: the gap is for cards going again, not for live updates.
      rows.set("me_9", row(9, { edit: { seq: 1, at: 100_500, history: [], pending: true } }));
      await q.flush();
      expect(sent.map(e => e.m)).toEqual(["t1", "t2", "t9"]);
      await vi.advanceTimersByTimeAsync(CARD_RESTORE_GAP_MS);
      expect(sent.map(e => e.m)).toEqual(["t1", "t2", "t9", "t3"]);
      await vi.advanceTimersByTimeAsync(CARD_RESTORE_GAP_MS * 5);
      expect(sent).toHaveLength(4);
    });

    it("a card updated again while the others wait sends only its newest version", async () => {
      vi.useFakeTimers({ now: 100_000 });
      rows.set("me_1", restore(1, task("a", 10)));
      rows.set("me_2", restore(2, task("b", 10)));
      const { q, sent } = queue(null, true, 60_000);
      await q.flush();
      expect(sent.map(e => e.id)).toEqual([row(1).wireId]);
      // The bot updates b before its restore went: one edit, the newer number, the newer card.
      const b = task("b", 80);
      rows.set("me_2", row(2, { timestamp: 2, text: "b 80%", card: b, edit: { seq: 2, at: 100_100, history: [], pending: true } }));
      await q.flush();
      await vi.advanceTimersByTimeAsync(CARD_RESTORE_GAP_MS * 3);
      expect(sent.filter(e => e.id === row(2).wireId).map(e => [e.e, e.sc])).toEqual([[2, b]]);
    });

    it("a newer message of the same card while it waits: the older one's restore is dropped, not sent", async () => {
      vi.useFakeTimers({ now: 100_000 });
      rows.set("me_1", restore(1, task("a", 10)));
      rows.set("me_2", restore(2, task("b", 10)));
      const { q, sent, settled } = queue(null, true, 60_000);
      await q.flush();
      // The bot sends task b again, live, as a new message: it stands for b now.
      rows.set("me_3", row(3, { timestamp: 50, card: task("b", 90), edit: undefined }));
      await vi.advanceTimersByTimeAsync(CARD_RESTORE_GAP_MS * 3);
      expect(sent.map(e => e.id)).toEqual([row(1).wireId]);
      expect(settled).toContainEqual(["me_2", 1]);
    });
  });
});

describe("EditBuffer", () => {
  it("keeps the highest edit per message for a minute, a bounded number of messages", () => {
    let now = 0;
    const buffer = new EditBuffer(() => now);
    const e = (id: string, n: number): WireEdit => ({ id, e: n, ts: 1, m: `m${n}` });
    buffer.hold("l", e("a", 2)); buffer.hold("l", e("a", 1));
    expect(buffer.take("l", "a")?.e).toBe(2);
    expect(buffer.take("l", "a")).toBeUndefined();
    buffer.hold("l", e("b", 1));
    now += EDIT_BUFFER_MS;
    expect(buffer.take("l", "b")).toBeUndefined();
    for (let i = 0; i < 40; i++) buffer.hold("l", e(`x${i}`, 1));
    expect(buffer.take("l", "x0")).toBeUndefined();
    expect(buffer.take("l", "x39")?.e).toBe(1);
  });

  describe("with no clock given (a 1:1 chat's), the device clock stepped", () => {
    // The wall clock (Date) is faked and stepped; the monotonic one only moves as time passes.
    let mono = 0;
    const pass = (ms: number) => { mono += ms; vi.setSystemTime(Date.now() + ms); };
    const e = (id: string): WireEdit => ({ id, e: 1, ts: 1, m: id });
    const held = () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.UTC(2026, 11, 12, 12));
      vi.spyOn(performance, "now").mockImplementation(() => mono);
      const buffer = new EditBuffer();
      buffer.hold("l", e("a")); buffer.hold("l", e("b"));
      return buffer;
    };
    afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

    for (const [name, step] of [["not stepped", 0], ["set back an hour", -3_600_000], ["set forward an hour", 3_600_000]] as const) {
      it(`keeps a held edit its minute and no longer, the clock ${name}`, () => {
        const buffer = held();
        vi.setSystemTime(Date.now() + step);
        pass(EDIT_BUFFER_MS - 1);
        expect(buffer.take("l", "a")?.m).toBe("a");
        pass(1);
        expect(buffer.take("l", "b")).toBeUndefined();
      });
    }
  });
});

describe("CardEditPacer", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("stopping waits for a paced update being written when it stops, as for one still waiting", async () => {
    vi.useFakeTimers();
    const pacer = new CardEditPacer(() => Date.now());
    const written: number[] = [];
    const slow = (e: number) => async () => { await new Promise(resolve => setTimeout(resolve, 300)); written.push(e); };
    await pacer.take("card", 1, async () => { written.push(1); });
    await pacer.take("card", 2, slow(2));
    // Its second is up: the write starts, and is still going when the app stops.
    await vi.advanceTimersByTimeAsync(CARD_APPLY_GAP_MS);
    expect(written).toEqual([1]);
    let stopped = false;
    const stopping = pacer.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(299);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(written).toEqual([1, 2]);
  });
});

describe("what an edit keeps", () => {
  const base: StoredMessage = { linkId: "l", id: "me_1", wireId: WIRE("W"), text: "v0", sender: "me", timestamp: 100, via: "datalink", preview: { u: "https://a.example/" } };
  it("the version it replaces, newest ones within the bounds; a preview only with the text it came with", () => {
    let m = withEdit(base, { seq: 1, at: 200, text: "v1" });
    expect(m).toMatchObject({ text: "v1", edit: { seq: 1, at: 200, history: [{ at: 100, text: "v0" }] } });
    expect(m.preview).toBeUndefined();
    for (let i = 2; i <= EDIT_HISTORY_KEEP + 5; i++) m = withEdit(m, { seq: i, at: 200 + i, text: `v${i}` });
    expect(m.edit!.history).toHaveLength(EDIT_HISTORY_KEEP);
    expect(m.edit!.history.at(-1)!.text).toBe(`v${EDIT_HISTORY_KEEP + 4}`);
    const big = "x".repeat(EDIT_HISTORY_MAX_BYTES / 2);
    m = withEdit(withEdit(withEdit(base, { seq: 1, at: 1, text: big + "1" }), { seq: 2, at: 2, text: big + "2" }), { seq: 3, at: 3, text: "small" });
    expect(m.edit!.history.map(v => v.text.length)).toEqual([2, big.length + 1]);
    // The same text again only moves the number on.
    expect(withEdit(base, { seq: 1, at: 5, text: "v0" }).edit!.history).toEqual([]);
  });

  it("the first version stays as it came: a card does not drop it, a chosen time does not date another, many edits do not push it out", () => {
    const sent: StoredMessage = { ...base, sender: "peer", preview: undefined };
    // A status card on a text that had none keeps the text it replaces; a plain edit dated back to the send comes after it.
    let m = withEdit(sent, { seq: 1, at: 100, text: "Forged", card: { kind: "task", title: "x" } as StatusCard });
    m = withEdit(m, { seq: 2, at: 50, text: "v2" });
    expect(m.edit!.history).toEqual([{ at: 100, text: "v0" }, { at: 101, text: "Forged" }]);
    // A card updating a card still keeps none.
    const carded = withEdit(m, { seq: 3, at: 300, text: "c1", card: { kind: "task", title: "y" } as StatusCard });
    expect(withEdit(carded, { seq: 4, at: 400, text: "c2", card: { kind: "task", title: "z" } as StatusCard }).edit!.history).toHaveLength(3);
    // Past the bounds, the newest go and the first stays; no later version shares its time.
    for (let i = 3; i <= EDIT_HISTORY_KEEP + 5; i++) m = withEdit(m, { seq: i, at: 100, text: `v${i}` });
    expect(m.edit!.history).toHaveLength(EDIT_HISTORY_KEEP);
    expect(m.edit!.history[0]).toEqual({ at: 100, text: "v0" });
    expect(m.edit!.history.slice(1).every(v => v.at > 100)).toBe(true);
  });

  it("only for texts: mine to edit, the contact's to take edits", () => {
    expect(canEdit(base)).toBe(true);
    expect(canEdit({ ...base, sender: "peer" })).toBe(false);
    expect(canEdit({ ...base, linkId: "group:g" })).toBe(false);
    expect(canEdit({ ...base, wireId: undefined })).toBe(false);
    expect(canEdit({ ...base, text: "👋 Bob joined" })).toBe(false);
    expect(takesPeerEdit({ ...base, sender: "peer" })).toBe(true);
    expect(takesPeerEdit({ ...base, sender: "peer", paymentId: "p" })).toBe(false);
    // Never into a join notice: it would read as the chat's own line and rename the contact.
    expect(takesPeerEdit({ ...base, sender: "peer" }, "fixed a typo")).toBe(true);
    expect(takesPeerEdit({ ...base, sender: "peer" }, "👋 Alice joined")).toBe(false);
    expect(takesPeerEdit({ ...base, sender: "peer" }, "👋 joined")).toBe(false);
  });
});

// agents#1700: a received reaction, edit or pin read its group's roster from every group's view, built and sorted, twice
// per edit: a 256-frame catch-up in 10 communities of 256 took 11 s of engine time, not 1.1 s.
describe("a received group edit or reaction reads its own group", () => {
  it("from that group's view, once, never every group's", async () => {
    const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32;
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { views(): unknown[]; view(groupId: string): unknown };
      groupEdits: { stop(): void; host: GroupEditsHost };
      membership(groupId: string): { me: string; members: ReadonlySet<string> } | undefined;
    };
    const group = (n: number, admin: boolean) => ({ id: `g${n}`, status: "active", myKey: me, isAdmin: admin, members: [{ key: me }, { key: bob }, { key: `m${n}` }] });
    const all = Array.from({ length: 10 }, (_, n) => group(n, n === 3));
    const views = vi.spyOn(inner.groups, "views").mockImplementation(() => all);
    const view = vi.spyOn(inner.groups, "view").mockImplementation(id => all.find(g => g.id === id));
    cleanup.push(async () => { inner.groupEdits.stop(); });
    expect(inner.groupEdits.host.membership("g3")).toEqual({ me, members: new Set([me, bob, "m3"]), community: false, admin: true });
    expect(inner.groupEdits.host.membership("g4")).toMatchObject({ admin: false });
    expect(inner.groupEdits.host.membership("gone")).toBeUndefined();
    expect(inner.membership("g5")).toEqual({ me, members: new Set([me, bob, "m5"]) });
    expect(views, "every group's views built").not.toHaveBeenCalled();
    expect(view.mock.calls.map(([id]) => id), "one group's view, once each").toEqual(["g3", "g4", "gone", "g5"]);
  });
});

// A private group that ended here by Leave (or its tombstone's expiry, or a link join over it) kept every edge my edits
// were said again on, a stopped GhostLink each (~35 KB), for as long as the app ran: only `forgetGroup` dropped them.
describe("what my group edits kept of an edge", () => {
  it("goes with a member who leaves the roster, and with the group whichever way it ends here", async () => {
    const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32, carol = createIdentity().pubKeyZ32;
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { view(groupId: string): unknown; host: { historyGone?(groupId: string): void; membersChanged?(groupId: string): void } };
      groupEdits: { resend(groupId: string, to: string): Promise<void>; stop(): void; host: GroupEditsHost; resentOn: Map<string, unknown>; heard: Map<string, unknown>; resendPace: Map<string, unknown> };
    };
    let members = [me, bob, carol];
    vi.spyOn(inner.groups, "view").mockImplementation(id => id === "g" || id === "h" ? { id, status: "active", myKey: me, isAdmin: false, members: members.map(key => ({ key })) } : undefined);
    const host = inner.groupEdits.host, edges = new Map<string, object>();
    vi.spyOn(host, "edge").mockImplementation((groupId, member) => { const key = `${groupId}\n${member}`; if (!edges.has(key)) edges.set(key, {}); return edges.get(key); });
    vi.spyOn(host, "history").mockResolvedValue([]);
    cleanup.push(async () => { inner.groupEdits.stop(); });
    const kept = () => [...new Set([...inner.groupEdits.resentOn.keys(), ...inner.groupEdits.heard.keys(), ...inner.groupEdits.resendPace.keys()])].sort();
    for (const [g, to] of [["g", bob], ["g", carol], ["h", bob]]) await inner.groupEdits.resend(g, to);
    expect(kept()).toEqual([`g\n${bob}`, `g\n${carol}`, `h\n${bob}`].sort());
    // Carol leaves g, which stays: her edge goes from what g's edits keep, Bob's stays.
    members = [me, bob];
    inner.groups.host.membersChanged!("g");
    expect(kept()).toEqual([`g\n${bob}`, `h\n${bob}`].sort());
    // I leave h (or its tombstone goes): its history goes, and every edge my edits kept for it.
    inner.groups.host.historyGone!("h");
    expect(kept()).toEqual([`g\n${bob}`]);
  });
});

describe("deleting many of my group messages for everyone", () => {
  it("a removal on its way is read from the group's removals, not from the store: 200 in a row read each row once", async () => {
    // Removals go at the pace of edits (10 a window): each flush read every one still waiting from the store, where it is
    // gone, then made a row of every removal to find it. 500 in a row held the engine 5.3 s.
    const me = createIdentity().pubKeyZ32, g = `removals-${crypto.randomUUID()}`, chat = `group:${g}`;
    const ids = Array.from({ length: 200 }, (_, n) => `${me}:1:${n}`);
    for (const [n, id] of ids.entries()) await db.addMessage({ linkId: chat, id, text: `🔄 Task ${n}`, sender: "me", member: me, timestamp: n + 1, via: "datalink" });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { removals(groupId: string): readonly Removal[]; setRemovals(groupId: string, list: Removal[]): Promise<void> };
      groupEdits: { removeMine(groupId: string, id: string): Promise<unknown>; stop(): void; host: GroupEditsHost };
    };
    let removals: Removal[] = [];
    vi.spyOn(inner.groups, "removals").mockImplementation(() => removals);
    vi.spyOn(inner.groups, "setRemovals").mockImplementation(async (_group, list) => { removals = list; });
    const host = inner.groupEdits.host, sent: GroupEdit[] = [];
    vi.spyOn(host, "membership").mockReturnValue({ me, members: new Set([me, "bob"]), community: false, admin: true });
    vi.spyOn(host, "send").mockImplementation(async (_group, edit) => { sent.push(edit); return null; });
    const reads = vi.spyOn(db, "getMessage");
    cleanup.push(async () => { inner.groupEdits.stop(); reads.mockRestore(); });
    for (const id of ids) expect(await inner.groupEdits.removeMine(g, id)).toEqual({ error: null, messageId: id, e: 1 });
    expect(reads.mock.calls.filter(([linkId]) => linkId === chat).length).toBeLessThanOrEqual(ids.length);
    expect(await db.getMessages(chat)).toEqual([]);
    // The first window's go now, the rest at the pace; each read as the removal it is.
    expect(sent).toEqual(ids.slice(0, EDIT_SEND_LIMIT).map(id => ({ id, e: 1, ts: expect.any(Number), m: REMOVED_TEXT, rm: true })));
    expect(removals.filter(r => r.pending)).toHaveLength(ids.length - EDIT_SEND_LIMIT);
  }, 60_000);

  it("a removal, mine or a member's, leaves no line of its message in the replies here that quote it", async () => {
    shortSweeps();
    const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32, g = `quotes-${crypto.randomUUID()}`, chat = `group:${g}`;
    const [myOriginal, bobsOriginal, bobsReply, myReply] = [`${me}:1:1`, `${bob}:1:1`, `${bob}:1:2`, `${me}:1:2`];
    const quote = (id: string, author: string, snippet: string) => ({ id, snippet, from: author === me ? "me" as const : "peer" as const, member: author, messageId: id });
    await db.addMessage({ linkId: chat, id: myOriginal, text: "mine, quote me", sender: "me", member: me, timestamp: 1, via: "datalink" });
    await db.addMessage({ linkId: chat, id: bobsOriginal, text: "bob's, quote me", sender: "peer", member: bob, timestamp: 2, via: "datalink" });
    await db.addMessage({ linkId: chat, id: bobsReply, text: "bob's answer", sender: "peer", member: bob, timestamp: 3, via: "datalink", replyTo: quote(myOriginal, me, "mine, quote me") });
    await db.addMessage({ linkId: chat, id: myReply, text: "my answer", sender: "me", member: me, timestamp: 4, via: "datalink", replyTo: quote(bobsOriginal, bob, "bob's, quote me") });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { setRemovals(groupId: string, list: Removal[]): Promise<void> };
      groupEdits: { removeMine(groupId: string, id: string): Promise<unknown>; receive(groupId: string, sender: string, edit: GroupEdit): Promise<unknown>; stop(): void; host: GroupEditsHost };
    };
    vi.spyOn(inner.groups, "setRemovals").mockImplementation(async () => {});
    const host = inner.groupEdits.host;
    vi.spyOn(host, "membership").mockReturnValue({ me, members: new Set([me, bob]), community: false, admin: true });
    vi.spyOn(host, "send").mockImplementation(async () => null);
    cleanup.push(async () => { inner.groupEdits.stop(); });
    expect(await inner.groupEdits.removeMine(g, myOriginal)).toEqual({ error: null, messageId: myOriginal, e: 1 });
    expect(await inner.groupEdits.receive(g, bob, { id: bobsOriginal, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    expect((await db.getMessages(chat)).map(m => m.id)).toEqual([bobsReply, myReply]);
    // The second within the sweep's time goes when it is up (`QuoteSweeps`).
    await vi.waitFor(async () => expect((await db.getMessages(chat)).map(m => m.replyTo)).toEqual([quote(myOriginal, me, ""), quote(bobsOriginal, bob, "")]), { timeout: 15_000, interval: 200 });
  }, 30_000);

  it("a member's reply that comes after its original was deleted for everyone keeps no line of it", async () => {
    const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32, g = `late-${crypto.randomUUID()}`, chat = `group:${g}`;
    const [removed, kept] = [`${me}:1:1`, `${me}:1:2`];
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as { groups: { isRemoved(groupId: string, id: string): boolean }; storeMessage(m: StoredMessage): Promise<unknown> };
    vi.spyOn(inner.groups, "isRemoved").mockImplementation((group, id) => group === g && id === removed);
    const late = (n: number, id: string): StoredMessage => ({ linkId: chat, id: `${bob}:1:${n}`, text: `answer ${n}`, sender: "peer", member: bob, timestamp: n, via: "datalink", replyTo: { id, snippet: "the original words", from: "me", member: me } });
    await inner.storeMessage(late(1, removed));
    await inner.storeMessage(late(2, kept));
    expect((await db.getMessages(chat)).map(m => m.replyTo)).toEqual([
      { id: removed, snippet: "", from: "me", member: me, messageId: removed },
      // Never here and not removed: what the wire said, unchecked.
      { id: kept, snippet: "the original words", from: "me", member: me },
    ]);
  });

  // A copy from a catch-up or a hub while its author's removal comes live: the removal finds no row to take, so the
  // row written after it stayed, deleted text and all (the 1:1 chat's `kept` checked its own deleted ids only).
  it("a member's removal that comes while its message is being stored still takes it", async () => {
    const bob = createIdentity().pubKeyZ32, g = `arriving-${crypto.randomUUID()}`, chat = `group:${g}`, id = `${bob}:1:1`;
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { isRemoved(groupId: string, id: string): boolean };
      storeMessage(m: StoredMessage): Promise<unknown>;
      resolveReply(m: StoredMessage): Promise<StoredMessage>;
      forgetGroupMessage(chat: string, id: string): Promise<void>;
    };
    let removed = false;
    vi.spyOn(inner.groups, "isRemoved").mockImplementation((group, at) => removed && group === g && at === id);
    const resolveReply = inner.resolveReply.bind(node);
    // The removal runs while the store looks for a reply's original, after the store's own check of removed ids.
    inner.resolveReply = async message => {
      removed = true;
      await inner.forgetGroupMessage(chat, id);
      return resolveReply(message);
    };
    await inner.storeMessage({ linkId: chat, id, text: "deleted for everyone", sender: "peer", member: bob, timestamp: 1, via: "datalink" });
    expect((await db.getMessages(chat)).map(m => m.text)).not.toContain("deleted for everyone");
  });

  it("a member's removals of ids never here, or said again, read the group for their quotes once a while, not once each", async () => {
    const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32, g = `sweeps-${crypto.randomUUID()}`, chat = `group:${g}`;
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { removed(groupId: string, id: string): Promise<void> };
      groupEdits: { receive(groupId: string, sender: string, edit: GroupEdit): Promise<unknown>; stop(): void; host: GroupEditsHost };
      forgetQuotes(...args: unknown[]): Promise<string[]>;
      quoteSweeps?: { stop(): void };
    };
    vi.spyOn(inner.groups, "removed").mockImplementation(async () => {});
    vi.spyOn(inner.groupEdits.host, "membership").mockReturnValue({ me, members: new Set([me, bob]), community: false });
    cleanup.push(async () => { inner.groupEdits.stop(); inner.quoteSweeps?.stop(); });
    const sweeps = vi.spyOn(inner, "forgetQuotes");
    for (const n of [1, 2, 3, 4, 5, 1, 1, 1]) expect(await inner.groupEdits.receive(g, bob, { id: `${bob}:1:${n}`, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    expect(sweeps).toHaveBeenCalledTimes(1);
    expect(sweeps.mock.calls[0]).toEqual([chat, new Map([[`${bob}:1:1`, `${bob}:1:1`]])]);
  });

  it("a member's removals of its messages here read the group for their quotes once a while, not once each, and still clear them", async () => {
    // A member (a bot's passing notes, a script) can post and delete for everyone at the pace of edits: each read a long
    // group whole on every member's device.
    shortSweeps();
    const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32, g = `here-${crypto.randomUUID()}`, chat = `group:${g}`;
    const ids = Array.from({ length: 12 }, (_, n) => `${bob}:1:${n + 1}`), reply = `${me}:1:1`;
    for (const [n, id] of ids.entries()) await db.addMessage({ linkId: chat, id, text: `note ${n}`, sender: "peer", member: bob, timestamp: n + 1, via: "datalink" });
    await db.addMessage({ linkId: chat, id: reply, text: "my answer", sender: "me", member: me, timestamp: 100, via: "datalink", replyTo: { id: ids[11], snippet: "note 11", from: "peer", member: bob, messageId: ids[11] } });
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { removed(groupId: string, id: string): Promise<void> };
      groupEdits: { receive(groupId: string, sender: string, edit: GroupEdit): Promise<unknown>; stop(): void; host: GroupEditsHost };
      quoteSweeps?: { stop(): void };
    };
    vi.spyOn(inner.groups, "removed").mockImplementation(async () => {});
    vi.spyOn(inner.groupEdits.host, "membership").mockReturnValue({ me, members: new Set([me, bob]), community: false });
    const reads = vi.spyOn(db, "getMessages");
    const replyReads = vi.spyOn(db, "findByReplyTo");
    cleanup.push(async () => { inner.groupEdits.stop(); inner.quoteSweeps?.stop(); replyReads.mockRestore(); reads.mockRestore(); });
    for (const id of ids) expect(await inner.groupEdits.receive(g, bob, { id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    expect(reads.mock.calls.filter(([linkId]) => linkId === chat)).toHaveLength(0);
    // First sweep runs immediately for the first removal; the remaining 11 removals coalesce into one later sweep.
    expect(replyReads.mock.calls.filter(([linkId]) => linkId === chat)).toHaveLength(1);
    await vi.waitFor(async () => expect((await db.getMessage(chat, reply))?.replyTo).toMatchObject({ snippet: "", messageId: ids[11] }), { timeout: 15_000, interval: 200 });
    expect(reads.mock.calls.filter(([linkId]) => linkId === chat)).toHaveLength(0);
    expect(replyReads.mock.calls.filter(([linkId]) => linkId === chat)).toHaveLength(12);
  }, 30_000);

  it("a stop within the sweep's time still clears the quotes of every removal gathered, not only the first", async () => {
    // Nothing looks again at the next start: a quote left at the stop would keep a removed message's text for good.
    const me = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32, g = `stop-${crypto.randomUUID()}`, chat = `group:${g}`;
    const ids = [1, 2, 3].map(n => `${bob}:1:${n}`), replies = [1, 2, 3].map(n => `${me}:1:${n}`);
    for (const [n, id] of ids.entries()) {
      await db.addMessage({ linkId: chat, id, text: `secret ${n}`, sender: "peer", member: bob, timestamp: n + 1, via: "datalink" });
      await db.addMessage({ linkId: chat, id: replies[n], text: `re ${n}`, sender: "me", member: me, timestamp: n + 10, via: "datalink", replyTo: { id, snippet: `secret ${n}`, from: "peer", member: bob, messageId: id } });
    }
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    const inner = node as unknown as {
      groups: { removed(groupId: string, id: string): Promise<void> };
      groupEdits: { receive(groupId: string, sender: string, edit: GroupEdit): Promise<unknown>; host: GroupEditsHost };
    };
    vi.spyOn(inner.groups, "removed").mockImplementation(async () => {});
    vi.spyOn(inner.groupEdits.host, "membership").mockReturnValue({ me, members: new Set([me, bob]), community: false });
    for (const id of ids) expect(await inner.groupEdits.receive(g, bob, { id, e: 1, ts: 1, m: REMOVED_TEXT, rm: true })).toBe("applied");
    await node.shutdown();
    const left = (await db.getMessages(chat)).filter(m => replies.includes(m.id));
    expect(left.map(m => [m.id, m.replyTo?.snippet])).toEqual(replies.map(id => [id, ""]));
  });
});

describe("a delete here", () => {
  it("takes the chat list's reaction line away with its message, back to the one before that still stands", async () => {
    const t = await setup();
    expect(await t.contact.sendMessage("first", Date.now(), WIRE("A"))).toBeNull();
    expect(await t.contact.sendMessage("second", Date.now(), WIRE("B"))).toBeNull();
    const first = await t.peerRow("first"), second = await t.peerRow("second");
    expect(await t.node.react({ linkId: t.id, messageId: first.id, emoji: "👍" })).toEqual({ error: null });
    expect(await t.node.react({ linkId: t.id, messageId: second.id, emoji: "❤️" })).toEqual({ error: null });
    expect(t.view().lastReaction).toMatchObject({ emoji: "❤️", snippet: "second" });
    t.node.deleteMessage({ linkId: t.id, messageId: second.id });
    await vi.waitFor(() => expect(t.view().lastReaction).toMatchObject({ emoji: "👍", snippet: "first" }));
  });
});
