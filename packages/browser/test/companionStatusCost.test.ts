import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanionSyncEngine, createIdentity, type PollIntervals } from "@ghostly/core";
import { CompanionPeerManager, type CompanionPeerHost } from "../src/engine/companionPeer";
import { db } from "../src/engine/db";
import type { EngineState, Settings, StoredMessage } from "../src/shared/types";
// covers: devices.companion.app

const FAST_POLL: PollIntervals = { active: 30, idle: 60, fast: 20, background: 80, connected: 200 };
const CHATS = ["chatalpha0001", "chatbravo0002"];

function stubHost(): CompanionPeerHost {
  return {
    getState: () =>
      ({
        links: CHATS.map((id) => ({ id, peerPubKeyZ32: "", label: id })),
        groups: [],
        settings: { online: true } as Settings,
        transport: { protocol: "mem", relays: [] },
      }) as unknown as EngineState,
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
    noteSyncedDelete: async () => {},
    notifyMessagesChanged: async () => {},
    emitState: () => {},
    saveDebounceMs: 60_000,
  };
}

describe("companion status cost", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("counts the scopes and the buffered log without copying the whole store", async () => {
    const manager = new CompanionPeerManager(stubHost());
    await manager.pair({ peerKey: `${createIdentity().pubKeyZ32}:Pi` });
    for (const [c, chat] of CHATS.entries()) {
      const messages: StoredMessage[] = [];
      for (let i = 0; i < 120 + c * 40; i++) {
        messages.push({ id: `m${c}-${i}`, sender: "me", text: `hello ${i}`, timestamp: 1_700_000_000_000 + i } as StoredMessage);
      }
      manager.onMessagesChanged(chat, messages, []);
    }
    manager.onMessagesChanged(CHATS[0], [], ["m0-3", "m0-4"]);

    const engine = (manager as unknown as { engine: CompanionSyncEngine }).engine;
    const snapshot = engine.exportSnapshot();
    const expectedBuffered = Object.values(snapshot.scopes).reduce((sum, scope) => sum + scope.log.length, 0);
    const expectedCounts = Object.fromEntries(Object.entries(engine.getAllSnapshots()).map(([scope, items]) => [scope, items.length]));

    const exportSpy = vi.spyOn(CompanionSyncEngine.prototype, "exportSnapshot");
    const snapshotsSpy = vi.spyOn(CompanionSyncEngine.prototype, "getAllSnapshots");
    const scopeSpy = vi.spyOn(CompanionSyncEngine.prototype, "getScopeSnapshot");
    const status = manager.status();

    expect(status.bufferedDeltas).toBe(expectedBuffered);
    expect(status.scopeCounts).toEqual(expectedCounts);
    expect(status.scopeCounts[`chat:${CHATS[0]}`]).toBe(118);
    expect(status.scopeCounts[`chat:${CHATS[1]}`]).toBe(160);
    expect(exportSpy).not.toHaveBeenCalled();
    expect(snapshotsSpy).not.toHaveBeenCalled();
    expect(scopeSpy).not.toHaveBeenCalled();
    await manager.stop();
  });
});
