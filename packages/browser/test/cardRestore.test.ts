import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APPS_CAPABILITY, DhtDelivery, GhostLink, STATUS_CARD_CAPABILITY, appCardId, createIdentity, createLink, createRelayPayload, identityFromSeedB64, parseRelayPayload, readStatusCard, statusCardText,
  type IncomingMessage, type PairingState, type SignedPacket, type StatusCard, type WireEdit } from "@ghostly/core";
import { CARD_RESTORE_EVERY_MS, GhostlyNode, cardRestoreTiming } from "../src/engine/node";
import { db } from "../src/engine/db";
import { CARD_RESTORE_GAP_MS } from "../src/engine/edits";
import type { StoredMessage } from "../src/shared/types";
import { FakeNativeNet, fakeDescriptor } from "./helpers/fakeNative";
// covers: chat.status-cards.wire, apps.chat.card

/**
 * A card that went without its message (WISP 405 · Status Cards): the DHT floor and a hold carry a message's text alone,
 * and a copy under the same id that comes live later is taken as the one already there. An app card, or a task a bot
 * sent once, gets no later update to carry its card, so the contact would see the text for good. Once the chat is live
 * with an app that shows the kind, the author's engine sends the card again as an edit of the card alone, once.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

type Keys = { invitation: ReturnType<typeof createLink>; mine: string; theirs: string; id: string };

const PUBLISHER = createIdentity().pubKeyZ32;
const REF = `${PUBLISHER}/chess`;
const APP = { kind: "app", id: appCardId(REF), ref: REF, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", sequence: 7, title: "Chess", version: "1.2.0",
  url: "https://raw.githubusercontent.com/ghostly-e2e/chess/HEAD/app.ghostlyapp", opened: true };
const TASK = { kind: "task", id: "relay-rotation", title: "Fix relay rotation", status: "done", progress: 100 };
const appCard = readStatusCard(APP)!, taskCard = readStatusCard(TASK)!;
const WIRE = (c: string) => c.repeat(22);

/**
 * A node (apps on) and its contact, live. `contactApps`: false for a contact's app that shows no app card (before 1.2);
 * `contactCards`: false for one that shows no card at all (before cards); `keys`: the same chat again (a restart).
 */
async function setup({ keys, rows = [], contactApps = true, contactCards = true }: { keys?: Keys; rows?: StoredMessage[]; contactApps?: boolean; contactCards?: boolean } = {}) {
  const net = new FakeNativeNet();
  const invitation = keys?.invitation ?? createLink();
  const [mine, theirs] = keys ? [keys.mine, keys.theirs] : [createIdentity().seedB64, createIdentity().seedB64];
  const id = keys?.id ?? `cards-${crypto.randomUUID()}`;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await db.putLink({ ...invitation.mine, id, profile: "paired-chat/1", participationSeed: mine, createdAt: 1,
    pairedPeerKey: identityFromSeedB64(theirs).pubKeyZ32, peerTrust: { version: 1 },
    peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
    peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "contact") } });
  for (const row of rows) await db.putMessage({ ...row, linkId: id });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() }, { transport, automaticWallets: false, apps: true,
    nativeTransports: { "iroh/1": async () => net.endpoint("iroh/1", "app") } });
  let contactState: PairingState = { status: "connecting" };
  const contactGot: IncomingMessage[] = [], contactEdits: WireEdit[] = [];
  /** What reached the contact, in order: a message by its text, an edit by its message's wire id; and when. */
  const contactLog: { what: string; at: number }[] = [];
  const contact = new GhostLink({
    params: { ...invitation.invite, profile: "paired-chat/1" }, rtcAvailable: false,
    pairing: { credentials: { seedB64: theirs, peerKey: identityFromSeedB64(mine).pubKeyZ32 }, pinPeer: async () => {} },
    native: { preferred: "iroh/1", fallback: true, peerTransports: ["iroh/1"], peerFallback: true, peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "app") } },
    transport, createPeerConnection: () => { throw new Error("No WebRTC here"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    editSupport: true, statusCardSupport: contactCards, buttonsSupport: contactCards, appsSupport: contactCards && contactApps,
    events: { onPairingState: state => { contactState = state; }, onMessage: message => { contactGot.push(message); contactLog.push({ what: `message ${message.text}`, at: Date.now() }); },
      onMessageEdit: edit => { contactEdits.push(edit); contactLog.push({ what: `edit ${edit.id}`, at: Date.now() }); return true; } },
  });
  contact.registerEndpoint(net.endpoint("iroh/1", "contact"));
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await contact.stop(false); await node.shutdown(); };
  cleanup.push(async () => { await stop(); await db.deleteLink(id); });
  await node.start();
  node.setActiveLink({ linkId: id });
  const view = () => node.getState().links.find(l => l.id === id)!;
  await vi.waitFor(() => expect(view().availableTransports).toHaveLength(1));
  void contact.connect(5_000).catch(() => {});
  await vi.waitFor(() => expect([view().pairing?.status, contactState.status]).toEqual(["ready", "ready"]));
  const row = async (messageId: string) => (await db.getMessages(id)).find(m => m.id === messageId)!;
  const peerRow = async (text: string) => { await vi.waitFor(async () => expect((await db.getMessages(id)).find(m => m.text === text && m.sender === "peer")).toBeDefined()); return (await db.getMessages(id)).filter(m => m.text === text && m.sender === "peer").at(-1)!; };
  return { node, contact, id, contactGot, contactEdits, contactLog, row, peerRow, view, stop, keys: { invitation, mine, theirs, id } as Keys };
}

/** As the floor left it: delivered as its text, the card due. */
const floored = (c: string, card: StatusCard, fields: Partial<StoredMessage> = {}): StoredMessage => ({ linkId: "", id: `me_${WIRE(c)}`, wireId: WIRE(c), text: statusCardText(card), sender: "me",
  timestamp: Date.now() - 60_000, via: "pkarr", delivery: "delivered", card, cardRestore: "due", ...fields });

describe("a card sent on the DHT floor", () => {
  it("goes as its text alone, and its row says the card is due: an app card and a task card, not only buttons", async () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    const packets = new Map<string, SignedPacket>();
    const transport = { publish: async (identity: Parameters<typeof createRelayPayload>[0], records: Parameters<typeof createRelayPayload>[1]) => {
      packets.set(identity.pubKeyZ32, parseRelayPayload(identity.pubKeyZ32, createRelayPayload(identity, records)));
    }, resolve: async (key: string) => packets.get(key) ?? null, describe: () => ({ protocol: "signed packet fixture", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false, nativeTransports: {} });
    const invitation = createLink();
    const received: { id: string; text: string }[] = [];
    const contact = new DhtDelivery({ params: invitation.invite, mode: "dht", credentials: { seedB64: createIdentity().seedB64 }, transport,
      save: async () => {}, pin: async () => {}, message: async m => { received.push(m); }, receipt: async () => {}, changed: () => {}, pollMs: 100 });
    let linkId = "";
    try {
      await node.start();
      ({ linkId } = await node.ensureLink({ ...invitation.mine, profile: "paired-chat/1", deliveryMode: "dht" }));
      node.setActiveLink({ linkId });
      await contact.start();
      for (const [card, kind] of [[APP, "app"], [TASK, "task"]] as const) {
        const sent = await node.sendMessage({ linkId, text: "", card });
        expect(sent.error).toBeNull();
        await vi.waitFor(async () => expect((await db.getMessage(linkId, sent.messageId!))?.delivery).toBe("delivered"), { timeout: 20_000 });
        expect(received.at(-1)).not.toHaveProperty("card");
        expect(await db.getMessage(linkId, sent.messageId!)).toMatchObject({ via: "pkarr", card: { kind }, cardRestore: "due" });
      }
      expect(received.map(m => m.text)).toEqual([statusCardText(appCard), statusCardText(taskCard)]);
    } finally { await contact.stop(); await node.shutdown(); if (linkId) await db.deleteLink(linkId); vi.unstubAllGlobals(); }
  }, 60_000);
});

describe("once live, the card goes again as an edit of the card alone", () => {
  it("an app card and a task card, once each, restarts included, with no version kept", async () => {
    const t = await setup({ rows: [floored("A", appCard), floored("T", taskCard, { timestamp: Date.now() - 50_000 })] });
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(2), { timeout: 15_000 });
    expect(t.contactEdits).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: WIRE("A"), e: 1, m: statusCardText(appCard), sc: appCard }),
      expect.objectContaining({ id: WIRE("T"), e: 1, m: statusCardText(taskCard), sc: taskCard })]));
    for (const c of ["A", "T"]) {
      await vi.waitFor(async () => expect((await t.row(`me_${WIRE(c)}`)).edit?.pending).toBeUndefined(), { timeout: 10_000 });
      expect(await t.row(`me_${WIRE(c)}`)).toMatchObject({ cardRestore: "sent", edit: { seq: 1, history: [], restore: true } });
    }
    const keys = t.keys;
    await t.stop();
    const again = await setup({ keys });
    await vi.waitFor(() => expect(again.view().sessionOffers?.peer).toContain(APPS_CAPABILITY));
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(again.contactEdits).toEqual([]);
  }, 60_000);

  it("a contact whose app shows no app card gets none (it would mark the text edited): it stays due, while a task card goes", async () => {
    const t = await setup({ rows: [floored("A", appCard), floored("T", taskCard)], contactApps: false });
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(1), { timeout: 15_000 });
    expect(t.contactEdits[0]).toMatchObject({ id: WIRE("T"), sc: taskCard });
    expect(t.view().sessionOffers?.peer).not.toContain(APPS_CAPABILITY);
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(t.contactEdits).toHaveLength(1);
    expect(await t.row(`me_${WIRE("A")}`)).toMatchObject({ cardRestore: "due" });
    expect((await t.row(`me_${WIRE("A")}`)).edit).toBeUndefined();
  }, 30_000);

  it("a contact whose app shows no cards at all gets nothing: both stay due", async () => {
    const t = await setup({ rows: [floored("A", appCard), floored("T", taskCard)], contactCards: false });
    await vi.waitFor(() => expect(t.view().sessionOffers?.peer).toContain("edit/1"));
    expect(t.view().sessionOffers?.peer).not.toContain(STATUS_CARD_CAPABILITY);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(t.contactEdits).toEqual([]);
    for (const c of ["A", "T"]) expect(await t.row(`me_${WIRE(c)}`)).toMatchObject({ cardRestore: "due" });
  }, 30_000);

  it("a row kept from before every kind was restored (`buttonsRestore`) still goes", async () => {
    const { cardRestore: _new, ...old } = floored("B", readStatusCard({ kind: "buttons", id: "ask", buttons: [{ id: "yes", label: "Yes" }] })!);
    const t = await setup({ rows: [{ ...old, text: "Want it?", buttonsRestore: "due" }] });
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(async () => expect(await t.row(`me_${WIRE("B")}`)).toMatchObject({ cardRestore: "sent", edit: { seq: 1, restore: true } }));
    expect((await t.row(`me_${WIRE("B")}`)).buttonsRestore).toBeUndefined();
  }, 30_000);

  it("is bounded: a card of over 7 days is given up, and only the newest 50 go", async () => {
    const now = Date.now();
    const ids = Array.from({ length: 52 }, (_, i) => `x${String(i).padStart(20, "0")}`);
    // 52 recent task cards, the oldest two past the 50; one of 8 days. Each its own task: one task's versions coalesce.
    const card = (id: string) => readStatusCard({ ...TASK, id })!;
    const rows = ids.map((wire, i) => ({ ...floored("Z", card(`task-${i}`)), id: `me_${wire}`, wireId: wire, timestamp: now - 60_000 - i * 1_000 }));
    rows.push(floored("O", card("old-task"), { timestamp: now - 8 * 24 * 60 * 60_000 }));
    const t = await setup({ rows });
    await vi.waitFor(async () => expect((await db.getMessages(t.id)).filter(m => m.cardRestore === "due")).toHaveLength(0), { timeout: 15_000 });
    const after = await db.getMessages(t.id);
    const restored = after.filter(m => m.edit?.restore).map(m => m.wireId);
    expect(restored.sort()).toEqual(ids.slice(0, 50).sort());
    for (const given of [ids[50], ids[51], WIRE("O")]) expect(after.find(m => m.wireId === given)).toMatchObject({ cardRestore: "sent" });
    expect(after.find(m => m.wireId === WIRE("O"))?.edit).toBeUndefined();
  }, 30_000);

  it("on the contact's side, an app card and a task card that came as text take their card from the edit, with no version kept", async () => {
    const t = await setup();
    for (const [c, card] of [["P", appCard], ["Q", taskCard]] as const) {
      const text = statusCardText(card);
      expect(await t.contact.sendMessage(text, Date.now(), WIRE(c))).toBeNull();
      expect((await t.peerRow(text)).card).toBeUndefined();
      expect(await t.contact.sendEdit({ id: WIRE(c), e: 1, ts: Date.now(), m: text, sc: card })).toBeNull();
      await vi.waitFor(async () => expect((await t.peerRow(text)).card).toEqual(card));
      expect((await t.peerRow(text)).edit).toMatchObject({ seq: 1, history: [] });
    }
  }, 30_000);
});

describe("a reconnect with many cards due does not burst", () => {
  /** 50 messages of 3 tasks, as a bot that sent each task again while the contact was away: the newest last. */
  const versions = () => {
    const now = Date.now();
    return Array.from({ length: 50 }, (_, i) => {
      const wire = `v${String(i).padStart(21, "0")}`;
      const card = readStatusCard({ kind: "task", id: `task-${i % 3}`, title: `Task ${i % 3}`, status: "running", progress: i * 2 })!;
      return floored("V", card, { id: `me_${wire}`, wireId: wire, timestamp: now - 120_000 + i * 1_000 });
    });
  };

  it("only the newest message of each card goes again: 50 versions of 3 cards are 3 edits, each the latest version", async () => {
    const rows = versions();
    const t = await setup({ rows });
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(3), { timeout: 20_000 });
    // Nothing else comes once the three are out.
    await new Promise(resolve => setTimeout(resolve, CARD_RESTORE_GAP_MS * 2));
    expect(t.contactEdits).toHaveLength(3);
    const newest = rows.slice(-3);
    expect(t.contactEdits.map(e => e.id).sort()).toEqual(newest.map(r => r.wireId).sort());
    for (const edit of t.contactEdits) expect(edit.sc).toEqual(newest.find(r => r.wireId === edit.id)!.card);
    // The older versions are given up: no edit, and never due again.
    const after = await db.getMessages(t.id);
    for (const old of rows.slice(0, -3)) {
      expect(after.find(m => m.id === old.id)?.cardRestore).toBe("sent");
      expect(after.find(m => m.id === old.id)?.edit).toBeUndefined();
    }
  }, 40_000);

  /** 3 cards due, and 2 messages that wait for the session. */
  const mixed = () => {
    const now = Date.now();
    const waiting = ["first", "second"].map((text, i): StoredMessage => ({ linkId: "", id: `me_${WIRE(String(i))}`, wireId: WIRE(String(i)), text, sender: "me",
      timestamp: now - 30_000 + i, via: "datalink", delivery: "sending" }));
    const cards = ["a", "b", "c"].map((c, i) => floored(c, readStatusCard({ ...TASK, id: `spaced-${c}` })!, { timestamp: now - 60_000 + i }));
    return [...cards, ...waiting];
  };

  it("the edits that go again are spaced, one per gap", async () => {
    const t = await setup({ rows: mixed() });
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(3), { timeout: 20_000 });
    const edits = t.contactLog.filter(e => e.what.startsWith("edit "));
    for (let i = 1; i < edits.length; i++) expect(edits[i].at - edits[i - 1].at).toBeGreaterThanOrEqual(CARD_RESTORE_GAP_MS - 50);
  }, 40_000);

  it("the chat's waiting messages go as before: once each, in their order, the first ahead of every card", async () => {
    const t = await setup({ rows: mixed() });
    await vi.waitFor(() => expect(t.contactEdits.length).toBeGreaterThanOrEqual(3), { timeout: 20_000 });
    await vi.waitFor(() => expect(t.contactGot.map(m => m.text)).toEqual(["first", "second"]));
    expect(t.contactLog[0].what).toBe("message first");
  }, 40_000);
});

describe("a session that opens with no card due", () => {
  /** The whole-history reads `restoreCards` made since this was called (the node of the test is the only one). */
  function restoreReads() {
    const read = db.getMessages.bind(db);
    let count = 0;
    const spy = vi.spyOn(db, "getMessages").mockImplementation(async (chat: string) => {
      if (new Error().stack?.includes("restoreCards")) count++;
      return read(chat);
    });
    cleanup.push(async () => spy.mockRestore());
    return () => count;
  }
  const delivered = (i: number): StoredMessage => ({ linkId: "", id: `me_${WIRE(String(i % 10))}${i}`, wireId: `${WIRE(String(i % 10))}${i}`, text: `text ${i}`, sender: "me",
    timestamp: Date.now() - 600_000 + i, via: "datalink", delivery: "delivered" });

  it("reads none of the chat's history for them, however long the chat", async () => {
    const reads = restoreReads();
    const t = await setup({ rows: Array.from({ length: 40 }, (_, i) => delivered(i)) });
    await vi.waitFor(() => expect(t.view().sessionOffers?.peer).toContain("edit/1"));
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(reads()).toBe(0);
    expect(t.contactEdits).toEqual([]);
  }, 30_000);

  it("once its cards went again, the next look reads no history either", async () => {
    const reads = restoreReads();
    const t = await setup({ rows: [floored("A", appCard)] });
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(async () => expect(await t.row(`me_${WIRE("A")}`)).toMatchObject({ cardRestore: "sent" }));
    const before = reads();
    await (t.node as unknown as { restoreCards(linkId: string): Promise<void> }).restoreCards(t.id);
    expect(reads()).toBe(before);
  }, 30_000);
});

describe("a card whose text reaches the floor once the session is open", () => {
  it("goes again on that session: the session's look ran while the floor still carried it, and found none due", async () => {
    cardRestoreTiming.everyMs = 2_000;
    cleanup.push(async () => { cardRestoreTiming.everyMs = CARD_RESTORE_EVERY_MS; });
    const t = await setup();
    await vi.waitFor(() => expect(t.view().sessionOffers?.peer).toContain(APPS_CAPABILITY));
    await new Promise(resolve => setTimeout(resolve, 500));
    // Sent while the chat was not live yet: the floor took it, and said so after the session opened.
    const bare = { ...floored("L", appCard, { cardRestore: undefined, timestamp: Date.now() - 5_000 }), linkId: t.id };
    await db.putMessage(bare);
    await (t.node as unknown as { cardWentBare(linkId: string, message: StoredMessage): Promise<void> }).cardWentBare(t.id, bare);
    await vi.waitFor(() => expect(t.contactEdits.map(e => e.id)).toEqual([WIRE("L")]), { timeout: 10_000, interval: 250 });
    expect(t.contactEdits[0]).toMatchObject({ e: 1, m: statusCardText(appCard), sc: appCard });
  }, 30_000);
});

describe("an update of the card while it goes again", () => {
  it("takes the next number: the restore that took its number meanwhile does not swallow it", async () => {
    cardRestoreTiming.everyMs = 2_000;
    cleanup.push(async () => { cardRestoreTiming.everyMs = CARD_RESTORE_EVERY_MS; });
    const running = readStatusCard({ ...TASK, status: "running", progress: 25 })!;
    const t = await setup();
    await vi.waitFor(() => expect(t.view().sessionOffers?.peer).toContain(STATUS_CARD_CAPABILITY));
    const bare = { ...floored("U", running, { cardRestore: undefined, timestamp: Date.now() - 5_000 }), linkId: t.id };
    await db.putMessage(bare);
    // The bot's update reads the row; the floor says the card went bare, and its restore takes edit 1 before the update
    // is written. The contact takes the restore as edit 1, and would drop (and confirm) an update under the same number.
    const read = db.getMessage.bind(db);
    let raced = false;
    const spy = vi.spyOn(db, "getMessage").mockImplementation(async (chat: string, id: string) => {
      const row = await read(chat, id);
      if (!raced && id === bare.id) {
        raced = true;
        await t.node.cardWentBare(t.id, bare);
        await vi.waitFor(async () => expect((await db.getMessages(t.id)).find(m => m.id === bare.id)?.edit).toMatchObject({ seq: 1, restore: true }), { timeout: 10_000, interval: 100 });
      }
      return row;
    });
    cleanup.push(async () => spy.mockRestore());
    expect((await t.node.editMessage({ linkId: t.id, messageId: bare.id, text: statusCardText(taskCard), card: taskCard })).error).toBeNull();
    await vi.waitFor(() => expect(t.contactEdits.map(e => [e.e, (e.sc as { status?: string } | undefined)?.status])).toEqual([[1, "running"], [2, "done"]]), { timeout: 15_000, interval: 250 });
    await vi.waitFor(async () => expect((await db.getMessages(t.id)).find(m => m.id === bare.id)).toMatchObject({ card: taskCard, edit: { seq: 2 } }));
  }, 40_000);
});

describe("a contact that says edit/1 again and again", () => {
  it("costs one look through the history, not one per time: the flips coalesce, and a card due since still goes after the gap", async () => {
    // The gap is 30 s, most of this file's run: a shorter one still holds the flips and the 2 s wait below.
    cardRestoreTiming.everyMs = 6_000;
    cleanup.push(async () => { cardRestoreTiming.everyMs = CARD_RESTORE_EVERY_MS; });
    const t = await setup({ rows: [floored("A", appCard)] });
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(1), { timeout: 15_000 });
    const channel = (t.contact as unknown as { channel: { send(frame: string): void } }).channel;
    const offered = (t.contact as unknown as { sessionCapabilities: { announcement(): { c: string[] } } }).sessionCapabilities.announcement().c;
    expect(offered).toContain("edit/1");
    const reads = vi.spyOn(db, "getMessages");
    const historyReads = () => reads.mock.calls.filter(([linkId]) => linkId === t.id).length;
    const flips = 200;
    for (let i = 0; i < flips; i++) {
      channel.send(JSON.stringify({ t: "paired-capabilities", c: offered.filter(c => c !== "edit/1") }));
      channel.send(JSON.stringify({ t: "paired-capabilities", c: offered }));
    }
    // A card that came due while the contact kept flipping (it went on the DHT floor): the look after the gap finds it.
    const bare = { ...floored("T", taskCard, { cardRestore: undefined }), linkId: t.id };
    await db.putMessage(bare);
    await (t.node as unknown as { cardWentBare(linkId: string, message: StoredMessage): Promise<void> }).cardWentBare(t.id, bare);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(t.view().sessionOffers?.peer).toContain("edit/1");
    expect(historyReads()).toBeLessThanOrEqual(1);
    await vi.waitFor(() => expect(t.contactEdits.map(e => e.id)).toEqual([WIRE("A"), WIRE("T")]), { timeout: 40_000, interval: 250 });
    // The one look after the gap and the sending of what it found, whatever the number of flips.
    expect(historyReads()).toBeLessThanOrEqual(5);
    reads.mockRestore();
  }, 60_000);
});
