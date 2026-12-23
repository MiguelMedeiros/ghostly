// covers: devices.companion.app, devices.companion.protocol
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionRoster, CompanionSyncEngine, createIdentity, createLink, identityFromSeedB64, newDeviceSetSecret, randomBytes, seedSigner, type CompanionDeltaRecord, type PollIntervals } from "@ghostly/core";
import { CompanionPeerManager, safeCompanionItemId, type CompanionPeerHost } from "../src/engine/companionPeer";
import { db } from "../src/engine/db";
import { GhostlyNode } from "../src/engine/node";
import { clearProfileStores, setDatabaseName } from "../src/shared/idb";
import type { EngineState, Settings, StoredLink, StoredMessage, StoredPin } from "../src/shared/types";

/**
 * A Delete for me on one of my devices reaches the others over companion sync as a `chat.delete` that says so
 * (`everyone: false`): there it goes as a delete here does, the row and its id, never the chat's pin of it nor the
 * quotes of it. Only a delete for everyone (mine, or its author's removal) marks them, as before; an item from an app
 * before the flag is taken as one.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

const FAST_POLL: PollIntervals = { active: 30, idle: 60, fast: 20, background: 80, connected: 200 };
const cleanup: (() => Promise<void>)[] = [];
let profileSeq = 0;
beforeEach(() => { setDatabaseName(`companion-delete-here-${++profileSeq}`); });
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  vi.restoreAllMocks();
  await clearProfileStores();
});

type Inner = { engine: CompanionSyncEngine; host: CompanionPeerHost; materializeInboundDeltaBatch(items: readonly CompanionDeltaRecord[]): Promise<void> };

function stubHost(noteSyncedDelete: CompanionPeerHost["noteSyncedDelete"]): CompanionPeerHost {
  return {
    getState: () => ({ links: [{ id: "chatalpha0001", peerPubKeyZ32: "", label: "a" }], groups: [{ id: "groupone0001", name: "g", status: "active", members: [] }], settings: { online: true } as Settings,
      transport: { protocol: "mem", relays: [] } }) as unknown as EngineState,
    getSettings: () => ({ online: true }) as Settings,
    online: () => false,
    ownName: () => "Desktop",
    transport: () => ({ publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "mem", relays: [] }) }),
    pollIntervals: () => FAST_POLL,
    createPeerConnection: () => undefined,
    nativeTransports: () => ({}),
    storage: () => db,
    hasChat: () => true,
    isMessageDeleted: () => false,
    applyContactDelta: async () => false,
    applyChatPinDelta: async () => false,
    applySafeSettings: async () => false,
    noteSyncedMessage: async () => {},
    noteSyncedDelete,
    notifyMessagesChanged: async () => {},
    emitState: () => {},
    saveDebounceMs: 60_000,
  };
}

const record = (scope: string, id: string, payload: Record<string, unknown>, revision = 2): CompanionDeltaRecord =>
  ({ scope, seq: 1, itemId: id, revision, kind: scope.startsWith("group:") ? "group.delete" : "chat.delete", timestamp: Date.now(), authorDevice: "otherdevice", deleted: true, payload, digest: "d" }) as CompanionDeltaRecord;

describe("a companion-synced delete says whether it went for everyone", () => {
  it("the item of a delete here says everyone: false, a removal says true, and a removal of one deleted here says it again", async () => {
    const manager = new CompanionPeerManager(stubHost(async () => {}));
    cleanup.push(() => manager.stop());
    await manager.pair({ peerKey: `${createIdentity().pubKeyZ32}:Pi` });
    const engine = (manager as unknown as Inner).engine;
    const winning = (scope: string, id: string) => engine.getWinning(scope as never, id);

    manager.onMessagesChanged("chatalpha0001", [], ["peer_here0000001"], false);
    expect(winning("chat:chatalpha0001", "peer_here0000001")).toMatchObject({ kind: "chat.delete", deleted: true, payload: { id: "peer_here0000001", everyone: false } });
    const hereRevision = winning("chat:chatalpha0001", "peer_here0000001")!.revision;
    // A later change that does not say (a page's reread of the gone row) keeps it a delete here.
    manager.onMessagesChanged("chatalpha0001", [], ["peer_here0000001"]);
    expect(winning("chat:chatalpha0001", "peer_here0000001")).toMatchObject({ revision: hereRevision, payload: { everyone: false } });
    // The contact's removal of it afterwards: my other devices take it for everyone now.
    manager.onMessagesChanged("chatalpha0001", [], ["peer_here0000001"], true);
    expect(winning("chat:chatalpha0001", "peer_here0000001")!.revision).toBeGreaterThan(hereRevision);
    expect(winning("chat:chatalpha0001", "peer_here0000001")!.payload).toEqual({ id: "peer_here0000001", everyone: true });

    manager.onMessagesChanged("chatalpha0001", [], ["me_gone00000001"], true);
    manager.onMessagesChanged("chatalpha0001", [], ["me_unsaid0000001"]);
    manager.onMessagesChanged("group:groupone0001", [], ["group:groupone0001:m1"], true);
    expect(winning("chat:chatalpha0001", "me_gone00000001")!.payload).toEqual({ id: "me_gone00000001", everyone: true });
    expect(winning("chat:chatalpha0001", "me_unsaid0000001")!.payload).toEqual({ id: "me_unsaid0000001", everyone: true });
    expect(winning("group:groupone0001", safeCompanionItemId("group:groupone0001:m1"))).toMatchObject({ kind: "group.delete", payload: { id: "group:groupone0001:m1", everyone: true } });
  });

  it("a received item is applied for everyone only when it says so or says nothing (an app before the flag)", async () => {
    const noteSyncedDelete = vi.fn<CompanionPeerHost["noteSyncedDelete"]>(async () => {});
    const manager = new CompanionPeerManager(stubHost(noteSyncedDelete));
    cleanup.push(() => manager.stop());
    await manager.pair({ peerKey: `${createIdentity().pubKeyZ32}:Pi` });
    await (manager as unknown as Inner).materializeInboundDeltaBatch([
      record("chat:chatalpha0001", "peer_here0000001", { id: "peer_here0000001", everyone: false }),
      record("chat:chatalpha0001", "me_gone00000001", { id: "me_gone00000001", everyone: true }),
      record("chat:chatalpha0001", "peer_old00000001", { id: "peer_old00000001" }),
      record("chat:chatalpha0001", "peer_cli00000001", {}),
      record("group:groupone0001", "group:groupone0001:m1", { id: "group:groupone0001:m1", everyone: false }),
      record("group:groupone0001", "group:groupone0001:m2", { id: "group:groupone0001:m2" }),
    ]);
    const said = Object.fromEntries(noteSyncedDelete.mock.calls.map(([linkId, id, , everyone]) => [`${linkId}/${id}`, everyone]));
    expect(said).toEqual({
      "chatalpha0001/peer_here0000001": false,
      "chatalpha0001/me_gone00000001": true,
      "chatalpha0001/peer_old00000001": true,
      "chatalpha0001/peer_cli00000001": true,
      "group:groupone0001/group:groupone0001:m1": false,
      "group:groupone0001/group:groupone0001:m2": true,
    });
  });
});

describe("a Delete for me from my other device, on a real node", { timeout: 60_000 }, () => {
  const PEER_ROW = "peer_wpinned00000001", PEER_REF = "wpinned00000001";
  const MINE_ROW = "me_wmine000000001", MINE_REF = "wmine000000001";

  async function chat(id: string, at: number): Promise<void> {
    const invitation = createLink();
    const [mine, theirs] = [createIdentity().seedB64, createIdentity().seedB64];
    const pin: StoredPin = { id: PEER_REF, n: 1, by: "peer", at, messageId: PEER_ROW };
    await db.putLink({ ...invitation.mine, id, profile: "paired-chat/1", participationSeed: mine, createdAt: 1,
      pairedPeerKey: identityFromSeedB64(theirs).pubKeyZ32, peerTrust: { version: 1 }, pin } as StoredLink);
    await db.putMessage({ id: PEER_ROW, linkId: id, sender: "peer", text: "pinned words", timestamp: at, wireId: PEER_REF } as StoredMessage);
    await db.putMessage({ id: MINE_ROW, linkId: id, sender: "me", text: "my words", timestamp: at + 1, wireId: MINE_REF, delivery: "delivered" } as StoredMessage);
    cleanup.push(() => db.deleteLink(id));
  }

  it("keeps the pin and the quotes there as on the device that deleted it; a delete for everyone, or an item before the flag, sweeps them", async () => {
    const at = Date.now() - 60_000;
    const [here, synced, old] = ["chathere00001", "chatsynced001", "chatoldapp001"];
    for (const id of [here, synced, old]) await chat(id, at);
    await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true } as unknown as Settings);
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false, nativeTransports: {} });
    cleanup.push(() => node.shutdown());
    await node.start();
    const captured = vi.spyOn(CompanionPeerManager.prototype, "onMessagesChanged");
    await node.deviceOps.companion.pair({ peerKey: `${createIdentity().pubKeyZ32}:Pi` });
    expect(node.deviceOps.companion.isActive()).toBe(true);
    const sweeps = vi.spyOn(node.quoteSweeps, "add");
    const stored = (id: string) => node.links.get(id)!.stored;
    const shownPin = (id: string) => node.getState().links.find(l => l.id === id)?.pin?.id;
    const manager = () => captured.mock.contexts[0] as unknown as Inner;
    const sent = async (id: string, row: string) => {
      let item: CompanionDeltaRecord | undefined;
      await vi.waitFor(() => { item = manager().engine.getWinning(`chat:${id}` as never, row); expect(item?.deleted).toBe(true); });
      return item!;
    };
    // What my other device's item does here: the same chat's row, as the companion channel hands it on (applied to the
    // log, then to the chat), newer than what this device's log holds of the row.
    const other = seedSigner(randomBytes(32));
    const otherLog = new CompanionSyncEngine({ deviceKey: other.publicKey, role: "client", roster: new CompanionRoster(newDeviceSetSecret(), [{ key: other.publicKey, role: "client", name: "Phone" }]) });
    const arrives = async (item: CompanionDeltaRecord, to: string) => {
      const scope = `chat:${to}` as const;
      const made = otherLog.appendDelta({ scope, itemId: item.itemId, revision: manager().engine.getItemRevision(scope, item.itemId) + 1, kind: item.kind, timestamp: item.timestamp, deleted: true, payload: item.payload });
      if (!made.ok) throw new Error(made.error);
      expect(manager().engine.applyDeltas([made.value]).ok).toBe(true);
      await manager().materializeInboundDeltaBatch([made.value]);
    };

    // Delete for me of the contact's pinned message, on this device and (synced) on my other one.
    expect(node.deleteMessage({ linkId: here, messageId: PEER_ROW })).toEqual({ everyone: false });
    const hereItem = await sent(here, PEER_ROW);
    expect(hereItem.payload).toEqual({ id: PEER_ROW, everyone: false });
    await arrives(hereItem, synced);
    for (const id of [here, synced]) {
      expect(await db.getMessage(id, PEER_ROW), id).toBeUndefined();
      expect(stored(id).deletedIds, id).toContain(PEER_ROW);
      expect(stored(id).removedRefs, id).toBeUndefined();
      expect(stored(id).pin, id).toMatchObject({ id: PEER_REF, n: 1 });
      expect(stored(id).pin?.removed, id).toBeUndefined();
      expect(shownPin(id), id).toBe(PEER_REF);
    }
    expect(sweeps.mock.calls.filter(([linkId]) => linkId === synced)).toEqual([]);
    expect((await db.getLinks()).find(l => l.id === synced)?.removedRefs).toBeUndefined();

    // The contact pins it again: shown on both, as one action left both alike.
    for (const id of [here, synced]) await node.chatOps.keepLinkPin(id, { id: PEER_REF, n: 2, by: "peer", at: Date.now() });
    expect([shownPin(here), shownPin(synced)]).toEqual([PEER_REF, PEER_REF]);

    // An app from before the flag said `{ id }` only: taken for everyone, as it was.
    await arrives({ ...hereItem, payload: { id: PEER_ROW } }, old);
    expect(stored(old).removedRefs).toEqual([PEER_REF]);
    expect(stored(old).pin?.removed).toBe(true);
    expect(shownPin(old)).toBe("");
    expect(sweeps.mock.calls.filter(([linkId]) => linkId === old).map(([, id]) => id)).toEqual([PEER_ROW]);

    // Delete for everyone of my message the contact pinned: the item says so, and my other device sweeps it.
    for (const id of [here, synced]) await node.chatOps.keepLinkPin(id, { id: MINE_REF, n: 3, by: "peer", at: Date.now() });
    expect(await node.removeMessage({ linkId: here, messageId: MINE_ROW })).toMatchObject({ error: null });
    const everyoneItem = await sent(here, MINE_ROW);
    expect(everyoneItem.payload).toEqual({ id: MINE_ROW, everyone: true });
    await arrives(everyoneItem, synced);
    for (const id of [here, synced]) {
      expect(stored(id).removedRefs, id).toEqual([MINE_REF]);
      expect(shownPin(id), id).toBe("");
    }
    expect(sweeps.mock.calls.filter(([linkId]) => linkId === synced).map(([, id]) => id)).toEqual([MINE_ROW]);
  });

  it("a group's: a removal sweeps, a delete there only does not", async () => {
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false, nativeTransports: {} });
    cleanup.push(() => node.shutdown());
    await node.start();
    const captured = vi.spyOn(CompanionPeerManager.prototype, "onMessagesChanged");
    await node.deviceOps.companion.pair({ peerKey: `${createIdentity().pubKeyZ32}:Pi` });
    node.deviceOps.companion.onMessagesChanged("chatnone00001", [], ["x"]);
    const host = (captured.mock.contexts[0] as unknown as Inner).host;
    const groups = (node as unknown as { groups: { removed(groupId: string, messageId: string): Promise<void> } }).groups;
    const removed = vi.spyOn(groups, "removed");
    const sweeps = vi.spyOn(node.quoteSweeps, "add");
    await host.noteSyncedDelete("group:groupone0001", "group:groupone0001:m1", undefined, false);
    expect(removed).not.toHaveBeenCalled();
    expect(sweeps).not.toHaveBeenCalled();
    await host.noteSyncedDelete("group:groupone0001", "group:groupone0001:m2", undefined, true);
    await host.noteSyncedDelete("group:groupone0001", "group:groupone0001:m3");
    expect(removed.mock.calls).toEqual([["groupone0001", "group:groupone0001:m2"], ["groupone0001", "group:groupone0001:m3"]]);
    expect(sweeps.mock.calls.map(([, id]) => id)).toEqual(["group:groupone0001:m2", "group:groupone0001:m3"]);
  });
});
