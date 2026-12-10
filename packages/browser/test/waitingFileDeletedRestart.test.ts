import "fake-indexeddb/auto";
// covers: chat.dht.files, chat.waiting, chat.paired.delete-message
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, dhtFileId, type GhostLinkOptions } from "@ghostly/core";
import { GhostlyNode, type NodeOptions } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, fileStore, transact } from "../src/shared/idb";
import type { StoredLink } from "../src/shared/types";

/*
 * A file sent while the contact is away waits in the chat, its offer said on the DHT floor. Deleted here (Cancel
 * sending, Delete, a daemon's `message delete`) or for everyone, the chat keeps its id at once, but its row and file
 * went only once the floor's withdraw was over: a read of the away contact's mailbox, seconds on real relays. An app or
 * daemon that stopped or was killed in between found the row `waiting` at its next start, and the whole file went once
 * the contact was back. Now the row goes before that withdraw is awaited, and a start drops a waiting row the chat
 * lists as deleted, and a floor offer it withdrew, before anything of it can go.
 */

type Recorded = {
  options: Omit<GhostLinkOptions, "events" | "pairing" | "params"> & { params: StoredLink; events: Required<NonNullable<GhostLinkOptions["events"]>> };
  isDataLinkOpen: boolean;
  sendFile: ReturnType<typeof vi.fn>;
  withdrawDht: ReturnType<typeof vi.fn>;
};
const links = vi.hoisted(() => [] as Recorded[]);
vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ghostly/core")>();
  class RecordedLink {
    availableTransports = ["webrtc/1"];
    isDataLinkOpen = true;
    supportsFiles = true;
    canSendText = true;
    textRoom = true;
    textDelivery = "stream";
    groupsSupport = false;
    supportsGroupVersion = vi.fn(() => false);
    identitySupport = false;
    peerProofAdapters: string[] = [];
    session = { setActive: vi.fn(), pollNow: vi.fn(), setFastPoll: vi.fn() };
    setChatActive = (active: boolean) => this.session.setActive(active);
    learnPeerTransports = vi.fn();
    learnPeerChoice = vi.fn();
    registerEndpoint = vi.fn();
    canReleaseEndpoint = vi.fn(() => true);
    releaseEndpoint = vi.fn(async () => {});
    lastActivityAt = Date.now();
    callOn = false;
    canYieldEndpoint = vi.fn(() => false);
    yieldEndpoint = vi.fn(async () => false);
    nativeDescriptors = {};
    relayedTransports: string[] = [];
    start = vi.fn();
    stop = vi.fn(async () => {});
    wake = vi.fn();
    expectPeer = vi.fn();
    depart = vi.fn();
    connect = vi.fn(async () => {});
    disconnect = vi.fn();
    sendFile = vi.fn(async (_wire: unknown, source: AsyncIterable<Uint8Array>) => { for await (const _chunk of source) { /* drained */ } });
    sendMessage = vi.fn(async () => null);
    validateText = vi.fn(() => null);
    setCallSignal = vi.fn(async () => {});
    setTyping = vi.fn();
    refreshServices = vi.fn(async () => {});
    confirmPair = vi.fn(async () => {});
    peerAllowsPayment = vi.fn(() => true);
    peerChoosesPayment = vi.fn(() => true);
    allowsPayment = vi.fn(() => true);
    dhtHolds = vi.fn(() => false);
    withdrawDht = vi.fn(async () => {});
    settleDht = vi.fn(async () => {});
    sendFilesFrame = vi.fn(() => true);
    constructor(readonly options: GhostLinkOptions) { links.push(this as never); }
  }
  return { ...actual, GhostLink: RecordedLink };
});
const irohWeb = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../src/platform/irohWeb", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/platform/irohWeb")>(), createIrohWebEndpoint: irohWeb.start }));

const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const nodes: GhostlyNode[] = [];
async function startNode(options: Partial<NodeOptions> = {}) {
  const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
  const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, ...options });
  nodes.push(node);
  await node.start();
  vi.spyOn(node["desk"], "replay").mockResolvedValue();
  return node;
}
const saved = async (id: string) => (await db.getLinks()).find((l) => l.id === id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lastLink = (id: string) => links.filter((l) => l.options.params.id === id).at(-1)!;

/** A chat whose floor is still saying the offer of the file `floorWire` (its saved `dhtDeliveryState`), with `extra` on its row. */
function chatRow(floorWire: string, extra: Partial<StoredLink> = {}): StoredLink {
  return { id: `chat-${crypto.randomUUID().slice(0, 8)}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64,
    dhtDeliveryState: { sequence: 1, peerSequence: 0, pending: { message: [dhtFileId(floorWire), 5, ""], expires: Date.now() + 3_600_000, attempts: 1, next: 0 } },
    ...extra } as StoredLink;
}

/** A file sent while the contact was away, its offer said on the DHT floor, its bytes here. */
async function waitingFile(chat: StoredLink, wireId: string, messageId: string, ts: number) {
  const file = { id: `${chat.id}-out-${wireId}`, name: "a.txt", size: 5, mime: "text/plain" };
  await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([new TextEncoder().encode("hello")]), createdAt: 1, direction: "out", wireId,
    transfer: { state: "transferring", transferred: 0, size: 5 } } as never);
  await db.addMessage({ linkId: chat.id, id: messageId, text: "📎 a.txt", sender: "me", timestamp: ts, via: "datalink", delivery: "waiting", fileOnFloor: "sent",
    deliveryError: "Sent when you are live.", file } as never);
  return file;
}

/**
 * The sender starts again (a fresh engine on the same stores, through its plain start) and the contact comes back.
 * `kept`: a waiting file of the same chat, after the deleted one, that was not deleted: once it went, the deleted one had
 * its turn in the outbox.
 */
async function restartAndContactBack(chat: StoredLink, kept: string) {
  const b = await startNode();
  const link = lastLink(chat.id);
  const atStart = (await db.getMessages(chat.id)).map((m) => m.id);
  link.isDataLinkOpen = true;
  link.options.events.onDataLinkState("open");
  await vi.waitFor(() => expect(link.sendFile.mock.calls.map((c) => (c[0] as { id: string }).id)).toContain(kept), { timeout: 10_000 });
  return { b, link, atStart, sent: link.sendFile.mock.calls.map((c) => (c[0] as { id: string }).id) };
}

beforeEach(async () => {
  links.length = 0;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true } as never);
  await transact([STORES.links, STORES.messages, STORES.files, STORES.payments], (s) => { for (const n of [STORES.links, STORES.messages, STORES.files, STORES.payments]) s[n].clear(); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await Promise.race([node.shutdown(), sleep(2000)]); vi.restoreAllMocks(); });

describe("a waiting file deleted here stays gone after a restart", () => {
  for (const how of ["killed", "stopped"] as const) {
    it(`deleted here while its floor withdraw is on its way, the app ${how} then: its row is gone at the next start and nothing of it goes`, async () => {
      const wireId = `del${how}`, messageId = "me_5", keptWire = `kept${how}`;
      const chat = chatRow(wireId);
      await db.putLink(chat);
      const file = await waitingFile(chat, wireId, messageId, 5);
      await waitingFile(chat, keptWire, "me_9", 9);
      const a = await startNode();
      const linkA = lastLink(chat.id);
      linkA.isDataLinkOpen = false;
      // The floor's withdraw waits behind a read of the away contact's mailbox: it never ends in this run.
      linkA.withdrawDht.mockImplementation(() => new Promise<void>(() => {}));
      // A running daemon's `message delete`, the app's Cancel sending: answered at once.
      expect(a.deleteMessage({ linkId: chat.id, messageId })).toEqual({ everyone: false });
      await vi.waitFor(async () => expect((await saved(chat.id))?.deletedIds).toContain(messageId));
      await vi.waitFor(() => expect(linkA.withdrawDht).toHaveBeenCalledWith(dhtFileId(wireId)));
      if (how === "stopped") await a.shutdown();
      const { atStart, sent } = await restartAndContactBack(chat, keptWire);
      expect(atStart).not.toContain(messageId);
      expect(sent).not.toContain(wireId);
      expect(await db.getMessage(chat.id, messageId)).toBeUndefined();
      expect(await fileStore.get(file.id)).toBeUndefined();
      // The offer the floor was still saying is withdrawn by the next start, before its link puts anything out.
      expect((await saved(chat.id))?.dhtDeliveryState?.pending).toBeUndefined();
      // The contact's bubble is told it was cancelled by the next session that carries files.
      expect((await saved(chat.id))?.withdrawnFiles ?? []).toContain(wireId);
    });
  }

  it("deleted for everyone while its floor withdraw is on its way, then a restart: its row is gone, nothing of it goes, its removal still waits", async () => {
    const wireId = "delevery", messageId = "me_6";
    const chat = chatRow(wireId);
    await db.putLink(chat);
    await waitingFile(chat, wireId, messageId, 6);
    await waitingFile(chat, "keptevery", "me_9", 9);
    const a = await startNode();
    const linkA = lastLink(chat.id);
    linkA.isDataLinkOpen = false;
    linkA.withdrawDht.mockImplementation(() => new Promise<void>(() => {}));
    void a.removeMessage({ linkId: chat.id, messageId });
    await vi.waitFor(async () => expect((await saved(chat.id))?.removals?.map((r) => r.id)).toContain(messageId));
    await vi.waitFor(() => expect(linkA.withdrawDht).toHaveBeenCalledWith(dhtFileId(wireId)));
    const { atStart, sent } = await restartAndContactBack(chat, "keptevery");
    expect(atStart).not.toContain(messageId);
    expect(sent).not.toContain(wireId);
    expect(await db.getMessage(chat.id, messageId)).toBeUndefined();
    expect((await saved(chat.id))?.dhtDeliveryState?.pending).toBeUndefined();
    expect((await saved(chat.id))?.removals?.map((r) => r.id)).toContain(messageId);
  });

  for (const kept of ["deletedIds", "removals"] as const) {
    it(`stopped right after the chat saved its ${kept} and before the row went: the next start drops the row, its file and its floor offer`, async () => {
      const wireId = `cut${kept}`, messageId = "me_5";
      const chat = chatRow(wireId, kept === "deletedIds" ? { deletedIds: [messageId] } : { removals: [{ id: messageId, wireId, e: 1, at: 1, pending: true }] } as Partial<StoredLink>);
      await db.putLink(chat);
      const file = await waitingFile(chat, wireId, messageId, 5);
      await waitingFile(chat, `k${kept}`, "me_9", 9);
      const { atStart, sent } = await restartAndContactBack(chat, `k${kept}`);
      expect(atStart).not.toContain(messageId);
      expect(sent).not.toContain(wireId);
      expect(await fileStore.get(file.id)).toBeUndefined();
      expect((await saved(chat.id))?.dhtDeliveryState?.pending).toBeUndefined();
      expect((await saved(chat.id))?.withdrawnFiles).toEqual([wireId]);
    });
  }

  it("a delete whose floor withdraw ends at once is as before: gone, withdrawn, and nothing goes after a restart", async () => {
    const wireId = "fast", messageId = "me_5";
    const chat = chatRow("other");
    await db.putLink(chat);
    await waitingFile(chat, wireId, messageId, 5);
    await waitingFile(chat, "keptfast", "me_9", 9);
    const a = await startNode();
    const linkA = lastLink(chat.id);
    linkA.isDataLinkOpen = false;
    expect(await a.deleteMessageNow({ linkId: chat.id, messageId })).toEqual({ everyone: false });
    expect(linkA.withdrawDht).toHaveBeenCalledWith(dhtFileId(wireId));
    expect(await db.getMessage(chat.id, messageId)).toBeUndefined();
    expect((await saved(chat.id))?.withdrawnFiles).toEqual([wireId]);
    await a.shutdown();
    const { sent } = await restartAndContactBack(chat, "keptfast");
    expect(sent).toEqual(["keptfast"]);
    // The floor's offer of another message is not this file's: it stays.
    expect((await saved(chat.id))?.dhtDeliveryState?.pending?.message[0]).toBe(dhtFileId("other"));
  });

  it("delete for everyone answers once the file's offer left the floor; its row and removal went first", async () => {
    const wireId = "leavingevery", messageId = "me_6";
    const chat = chatRow(wireId);
    await db.putLink(chat);
    const file = await waitingFile(chat, wireId, messageId, 6);
    const a = await startNode();
    const linkA = lastLink(chat.id);
    linkA.isDataLinkOpen = false;
    let leave = () => {};
    linkA.withdrawDht.mockImplementation(() => new Promise<void>((resolve) => { leave = resolve; }));
    let answered = false;
    const answer = a.removeMessage({ linkId: chat.id, messageId }).then((result) => { answered = true; return result; });
    await vi.waitFor(() => expect(linkA.withdrawDht).toHaveBeenCalledWith(dhtFileId(wireId)));
    // The row, its file and the removal do not wait for the floor.
    await vi.waitFor(async () => expect(await db.getMessage(chat.id, messageId)).toBeUndefined());
    expect(await fileStore.get(file.id)).toBeUndefined();
    expect((await saved(chat.id))?.removals?.map((r) => r.id)).toContain(messageId);
    // A one-shot `message delete --everyone` or `engine removeMessage` ends with this answer: not before the offer left.
    await sleep(20);
    expect(answered).toBe(false);
    leave();
    expect(await answer).toEqual({ error: null });
    await vi.waitFor(() => expect(a.fileOps.leavingFloor.size).toBe(0));
  });

  it("a waiting file nobody deleted still goes after a restart", async () => {
    const chat = chatRow("keptonly");
    await db.putLink(chat);
    await waitingFile(chat, "keptonly", "me_9", 9);
    const { atStart, sent } = await restartAndContactBack(chat, "keptonly");
    expect(atStart).toEqual(["me_9"]);
    expect(sent).toEqual(["keptonly"]);
    expect((await saved(chat.id))?.withdrawnFiles).toBeUndefined();
  });
});
