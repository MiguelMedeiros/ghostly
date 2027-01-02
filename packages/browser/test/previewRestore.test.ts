import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DhtDelivery, GhostLink, createIdentity, createLink, createRelayPayload, dhtEditId, identityFromSeedB64, parseRelayPayload,
  type LinkPreview, type PairingState, type SignedPacket, type WireEdit } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import type { StoredMessage } from "../src/shared/types";
import { FakeNativeNet, fakeDescriptor } from "./helpers/fakeNative";
// covers: chat.link-preview.wire, chat.edit.wire

/**
 * A link preview an edit on the DHT floor dropped (WISP 403 § Edits): the floor carries an edit's text alone, so the
 * contact's app takes it with no preview while my copy keeps the one the composer gave, and the floor's receipt settles
 * the edit. Once the chat is live, the preview goes again as an edit of the same text, as a card that went bare does.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const WIRE = (c: string) => c.repeat(22);
const URL_A = "https://example.com/a";
const PREVIEW: LinkPreview = { u: URL_A, t: "Page A" };
const row = async (linkId: string, messageId: string) => (await db.getMessages(linkId)).find(m => m.id === messageId)!;

describe("an edit with a link preview that goes on the DHT floor", () => {
  it("marks its row's preview due to go again live; an edit with none does not", async () => {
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
      const live = (node as unknown as { links: Map<string, { caps?: object }> }).links.get(linkId)!;
      Object.defineProperty(live.caps!, "peer", { get: () => ({ capabilities: ["chat/1", "dht-text/1", "edit/1"] }), configurable: true });
      await contact.start();
      const sent = await node.sendMessage({ linkId, text: "see it" });
      await vi.waitFor(async () => expect((await row(linkId, sent.messageId!)).delivery).toBe("delivered"), { timeout: 20_000 });
      const wireId = (await row(linkId, sent.messageId!)).wireId!;
      const settled = async (e: number) => {
        await vi.waitFor(() => expect(received.some(m => m.id === dhtEditId(wireId, e))).toBe(true), { timeout: 20_000 });
        await vi.waitFor(async () => expect((await row(linkId, sent.messageId!)).edit).toMatchObject({ seq: e }), { timeout: 20_000 });
        await vi.waitFor(async () => expect((await row(linkId, sent.messageId!)).edit?.pending).toBeUndefined(), { timeout: 20_000 });
      };

      expect((await node.editMessage({ linkId, messageId: sent.messageId!, text: "see it again" })).error).toBeNull();
      await settled(1);
      expect((await row(linkId, sent.messageId!)).cardRestore).toBeUndefined();

      expect((await node.editMessage({ linkId, messageId: sent.messageId!, text: `see ${URL_A}`, preview: PREVIEW })).error).toBeNull();
      await settled(2);
      expect(await row(linkId, sent.messageId!)).toMatchObject({ preview: PREVIEW, cardRestore: "due" });
    } finally { await contact.stop(); await node.shutdown(); if (linkId) await db.deleteLink(linkId); vi.unstubAllGlobals(); }
  }, 60_000);
});

/** A node and its contact, live; the contact takes edits. */
async function setup(rows: StoredMessage[]) {
  const net = new FakeNativeNet();
  const invitation = createLink();
  const [mine, theirs] = [createIdentity().seedB64, createIdentity().seedB64];
  const id = `previews-${crypto.randomUUID()}`;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await db.putLink({ ...invitation.mine, id, profile: "paired-chat/1", participationSeed: mine, createdAt: 1,
    pairedPeerKey: identityFromSeedB64(theirs).pubKeyZ32, peerTrust: { version: 1 },
    peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
    peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "contact") } });
  for (const r of rows) await db.putMessage({ ...r, linkId: id });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() }, { transport, automaticWallets: false,
    nativeTransports: { "iroh/1": async () => net.endpoint("iroh/1", "app") } });
  let contactState: PairingState = { status: "connecting" };
  const contactEdits: WireEdit[] = [];
  const contact = new GhostLink({
    params: { ...invitation.invite, profile: "paired-chat/1" }, rtcAvailable: false,
    pairing: { credentials: { seedB64: theirs, peerKey: identityFromSeedB64(mine).pubKeyZ32 }, pinPeer: async () => {} },
    native: { preferred: "iroh/1", fallback: true, peerTransports: ["iroh/1"], peerFallback: true, peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", "app") } },
    transport, createPeerConnection: () => { throw new Error("No WebRTC here"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    editSupport: true,
    events: { onPairingState: state => { contactState = state; }, onMessage: () => {}, onMessageEdit: edit => { contactEdits.push(edit); return true; } },
  });
  contact.registerEndpoint(net.endpoint("iroh/1", "contact"));
  cleanup.push(async () => { await contact.stop(false); await node.shutdown(); await db.deleteLink(id); });
  await node.start();
  node.setActiveLink({ linkId: id });
  const view = () => node.getState().links.find(l => l.id === id)!;
  await vi.waitFor(() => expect(view().availableTransports).toHaveLength(1));
  void contact.connect(5_000).catch(() => {});
  await vi.waitFor(() => expect([view().pairing?.status, contactState.status]).toEqual(["ready", "ready"]));
  return { node, id, contactEdits, view };
}

/** As an edit on the floor left it: its text edited there (edit 1, settled), the preview due. */
const floored = (c: string, fields: Partial<StoredMessage> = {}): StoredMessage => ({ linkId: "", id: `me_${WIRE(c)}`, wireId: WIRE(c), text: `see ${URL_A}`, sender: "me",
  timestamp: Date.now() - 60_000, via: "datalink", delivery: "delivered", preview: PREVIEW, cardRestore: "due",
  edit: { seq: 1, at: Date.now() - 30_000, history: [{ at: Date.now() - 60_000, text: "see it" }] }, ...fields });

describe("once live, a preview an edit on the floor dropped", () => {
  it("goes again as an edit of the same text with the preview, once, with no version kept", async () => {
    const t = await setup([floored("P")]);
    await vi.waitFor(() => expect(t.contactEdits).toHaveLength(1), { timeout: 15_000 });
    expect(t.contactEdits[0]).toMatchObject({ id: WIRE("P"), e: 2, m: `see ${URL_A}`, pv: PREVIEW });
    await vi.waitFor(async () => expect((await row(t.id, `me_${WIRE("P")}`)).edit?.pending).toBeUndefined(), { timeout: 10_000 });
    expect(await row(t.id, `me_${WIRE("P")}`)).toMatchObject({ preview: PREVIEW, cardRestore: "sent", edit: { seq: 2, restore: true, history: [{ text: "see it" }] } });
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(t.contactEdits).toHaveLength(1);
  }, 30_000);

  it("is given up when the row has no preview any more", async () => {
    const t = await setup([floored("N", { preview: undefined })]);
    await vi.waitFor(async () => expect((await row(t.id, `me_${WIRE("N")}`)).cardRestore).toBe("sent"), { timeout: 15_000 });
    expect((await row(t.id, `me_${WIRE("N")}`)).edit).toMatchObject({ seq: 1 });
    expect(t.contactEdits).toEqual([]);
  }, 30_000);
});
