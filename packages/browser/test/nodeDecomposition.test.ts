import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommunitySession,
  GroupSession,
  createIdentity,
  type GhostLinkOptions,
  type GroupMeta,
} from "@ghostly/core";
import { GhostlyNode, LIMITED_MODE_METHODS, type NodeOptions } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { EngineState, StoredGroup, StoredLink } from "../src/shared/types";
// covers: core.peer-keys, chat.paired.send, groups.protocol.link-frames, groups.protocol.community-topology, push.wake.exchange, devices.restore-guard

const ENGINE_DIR = resolve(import.meta.dirname, "../src/engine");

type FakeLink = {
  options: GhostLinkOptions;
  availableTransports: string[];
  isDataLinkOpen: boolean;
  groupsSupport: boolean;
  supportsWake: boolean;
  supportsPayments: boolean;
  supportsFiles: boolean;
  supportsLargeFiles: boolean;
  textDelivery: "dht" | "stream";
  canSendText: boolean;
  textRoom: boolean;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  canReleaseEndpoint: (t: string) => boolean;
  releaseEndpoint: ReturnType<typeof vi.fn>;
  sendWake: ReturnType<typeof vi.fn>;
  sendGroupFrame: ReturnType<typeof vi.fn>;
  setChatActive: ReturnType<typeof vi.fn>;
  setStatus: ReturnType<typeof vi.fn>;
  refreshServices: ReturnType<typeof vi.fn>;
  announceCapsRevision: ReturnType<typeof vi.fn>;
  learnPeerTransports: ReturnType<typeof vi.fn>;
  learnPeerChoice: ReturnType<typeof vi.fn>;
  supportsGroupVersion: () => boolean;
  handled: () => Promise<boolean>;
  framesWaiting: () => number;
  validateText: () => null;
  sendMessage: () => Promise<null>;
  dhtWentNowhere: () => boolean;
};

const fakeLinks = new Map<string, FakeLink>();

vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ghostly/core")>();
  class MockGhostLink {
    options: GhostLinkOptions;
    availableTransports: string[] = [];
    isDataLinkOpen = true;
    groupsSupport = true;
    supportsWake = true;
    supportsPayments = true;
    supportsFiles = true;
    supportsLargeFiles = true;
    textDelivery = "stream" as const;
    canSendText = true;
    textRoom = true;
    start = vi.fn();
    stop = vi.fn(async () => {});
    connect = vi.fn(async () => {});
    canReleaseEndpoint = () => true;
    releaseEndpoint = vi.fn(async (key: string) => {
      this.availableTransports = this.availableTransports.filter((t) => t !== key);
    });
    sendWake = vi.fn(() => true);
    sendGroupFrame = vi.fn(() => true);
    setChatActive = vi.fn();
    setStatus = vi.fn();
    refreshServices = vi.fn();
    announceCapsRevision = vi.fn();
    learnPeerTransports = vi.fn();
    learnPeerChoice = vi.fn();
    expectPeer = vi.fn();
    depart = vi.fn();
    allowsPayment = vi.fn(() => true);
    peerAllowsPayment = vi.fn(() => true);
    peerChoosesPayment = vi.fn(() => true);
    peerWalletNetworks = vi.fn(() => undefined);
    dhtHolds = vi.fn(() => false);
    withdrawDht = vi.fn(async () => {});
    supportsGroupVersion = () => true;
    handled = async () => true;
    framesWaiting = () => 0;
    validateText = () => null;
    sendMessage = async () => null;
    dhtWentNowhere = () => false;

    constructor(options: GhostLinkOptions) {
      this.options = options;
      const id = (options.params as StoredLink).id;
      if (id) fakeLinks.set(id, this as unknown as FakeLink);
    }
  }
  class MockCapsExchange {
    peer = null;
    start = vi.fn();
    stop = vi.fn(async () => {});
    update = vi.fn(async () => {});
    refresh = vi.fn();
  }
  return { ...actual, GhostLink: MockGhostLink, CapsExchange: MockCapsExchange };
});

const ALL_STORES = Object.values(STORES);

async function clearAllStores() {
  await transact(ALL_STORES, (s) => {
    for (const name of ALL_STORES) s[name].clear();
  });
}

function makePairedLink(index: number): StoredLink {
  const peer = createIdentity();
  return {
    id: `decomp-chat-${String(index).padStart(3, "0")}`,
    profile: "paired-chat/1",
    createdAt: 1_700_000_000_000 + index,
    seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64,
    peerPubKeyZ32: peer.pubKeyZ32,
    pairedPeerKey: peer.pubKeyZ32,
    participationSeed: createIdentity().seedB64,
    peerNick: `Contact ${index}`,
  };
}

function makeCommunityGroup(index: number): StoredGroup {
  const state = CommunitySession.create(`Community ${index}`, 1_700_000_000_000 + index);
  return {
    id: state.id,
    createdAt: state.createdAt,
    community: state,
  };
}

async function makeMeshGroup(index: number): Promise<StoredGroup> {
  const now = 1_700_000_000_000 + index;
  const state = GroupSession.create(`Mesh ${index}`, now);
  const session = new GroupSession(state, { save: async () => {}, send: () => {}, message: () => {}, changed: () => {} });
  const member = createIdentity();
  state.nicks[member.pubKeyZ32] = "Member 1";
  await (session as unknown as { commit(kind: "add", subject: string, at: number): Promise<unknown> }).commit("add", member.pubKeyZ32, now + 1);
  return {
    id: session.state.id,
    createdAt: now,
    state: session.state,
  };
}

const fakeTransport: NonNullable<NodeOptions["transport"]> = {
  publish: async () => {},
  resolve: async () => null,
  describe: () => ({ relays: ["https://pkarr.example"], healthy: 1 }),
};

describe("GhostlyNode domain decomposition and scoped invalidation invariants", () => {
  const activeNodes: GhostlyNode[] = [];

  beforeEach(async () => {
    fakeLinks.clear();
    await clearAllStores();
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (activeNodes.length) {
      await activeNodes.pop()!.shutdown().catch(() => {});
    }
  });

  it("keeps node.ts under 3,500 lines and domain modules free of runtime circular imports", () => {
    const nodeSource = readFileSync(resolve(ENGINE_DIR, "node.ts"), "utf8");
    const lineCount = nodeSource.split("\n").length;
    expect(lineCount).toBeLessThan(3_500);

    const domainFiles = [
      "stateSnapshot.ts",
      "identityOps.ts",
      "deviceOps.ts",
      "walletOps.ts",
      "groupOps.ts",
      "transportOps.ts",
      "fileOps.ts",
      "chatOps.ts",
      "appOps.ts",
    ];
    for (const file of domainFiles) {
      const text = readFileSync(resolve(ENGINE_DIR, file), "utf8");
      // Domain modules may only import GhostlyNode as a type, never as a runtime value import.
      const valueImportsFromNode = text
        .split("\n")
        .filter((line) => /from\s+["']\.\/node["']/.test(line) && !/^import\s+type\b/.test(line.trim()));
      expect(valueImportsFromNode, `${file} must not have runtime value imports from ./node`).toEqual([]);
    }
  });

  it("initializes all domain managers, delegates RPCs, preserves prototype contracts, and shuts down cleanly", async () => {
    const states: EngineState[] = [];
    const node = new GhostlyNode(
      {
        onState: (s) => states.push(s),
        onMessages: () => {},
        onMessageChanges: () => {},
        onCallSignal: () => {},
      },
      { transport: fakeTransport, automaticWallets: false, singleDevice: true, apps: true },
    );
    activeNodes.push(node);

    // Every domain manager is instantiated on the GhostlyNode composition root
    expect(node.stateSnapshot).toBeDefined();
    expect(node.identityOps).toBeDefined();
    expect(node.deviceOps).toBeDefined();
    expect(node.walletOps).toBeDefined();
    expect(node.groupOps).toBeDefined();
    expect(node.transportOps).toBeDefined();
    expect(node.fileOps).toBeDefined();
    expect(node.chatOps).toBeDefined();
    expect(node.appOps).toBeDefined();

    // Every method allowed in limited mode + core domain RPCs exist on GhostlyNode.prototype
    for (const method of LIMITED_MODE_METHODS) {
      expect(typeof (GhostlyNode.prototype as Record<string, unknown>)[method], `prototype.${method}`).toBe("function");
    }

    await node.start();

    // Exercise delegation across ChatOps, GroupOps, AppOps, IdentityOps, WalletOps, and StateSnapshot
    const startLinkSpy = vi.spyOn(node, "startLink");
    const created = await node.createLink();
    expect(created.linkId).toBeTruthy();
    expect(startLinkSpy).toHaveBeenCalledWith(created.linkId);

    const group = await node.createGroup({ name: "Architecture Crew", profile: "community" });
    expect(node.groupView(group.groupId)?.name).toBe("Architecture Crew");

    const svc = node.addService({ name: "Local Docs", target: "http://127.0.0.1:8080" });
    expect(svc.serviceId).toBeTruthy();
    expect(node.getState().services.some((s) => s.id === svc.serviceId)).toBe(true);

    // Null-`this` prototype history readers (used by CLI headless benchmarks & helpers)
    await db.putMessage({
      linkId: created.linkId,
      id: "peer_1700000000001",
      text: "hello prototype",
      sender: "peer",
      timestamp: 1_700_000_000_001,
      via: "datalink",
    });
    const rowsViaNullThis = await GhostlyNode.prototype.getMessages.call(null as never, created.linkId);
    expect(rowsViaNullThis.map((r) => r.text)).toEqual(["hello prototype"]);
    const filesViaNullThis = await GhostlyNode.prototype.fileMessages.call(null as never, created.linkId);
    expect(filesViaNullThis).toEqual([]);

    // Partial receiver `messagePage` contract
    const partialSelf = {
      storedPage: GhostlyNode.prototype.storedPage,
      pagePlace: GhostlyNode.prototype.pagePlace,
    };
    const page = await GhostlyNode.prototype.messagePage.call(partialSelf as never, { linkId: created.linkId, limit: 10 });
    expect(page.messages.map((r) => r.text)).toEqual(["hello prototype"]);

    // `Object.create(GhostlyNode.prototype)` contract for group call helpers
    const bare = Object.create(GhostlyNode.prototype) as GhostlyNode;
    const admin = createIdentity();
    Object.defineProperty(bare, "groups", {
      value: {
        callMember: (id: string) =>
          id === "g1"
            ? { key: admin.pubKeyZ32, seedB64: admin.seedB64, meta: { body: "{}" } as GroupMeta, isAdmin: false, members: 2 }
            : undefined,
      },
    });
    await expect(bare.groupCallToken({ groupId: "g1" })).rejects.toThrow();
    const modResult = await bare.groupCallModerate({ groupId: "g1", act: "state" });
    expect(modResult).toEqual({ ok: false, code: "not_admin" });

    // Clean shutdown stops domain managers and resolves
    activeNodes.pop();
    await node.shutdown();
    expect(node.shuttingDown).toBe(true);
  });

  it("emits scoped invalidations rather than global emitState() across hot-path and Slice 4B updates", async () => {
    const chats = [
      { ...makePairedLink(0), wakeToken: "chat-wake-0" },
      makePairedLink(1),
      makePairedLink(2),
    ];
    const comm = makeCommunityGroup(0);
    const mesh = await makeMeshGroup(0);

    await db.putSettings({ online: true, nick: "Tester", relays: ["https://pkarr.example"], iceServers: [], mints: [], mintsInitialized: true });
    for (const link of chats) await db.putLink(link);
    await db.putGroup(comm);
    await db.putGroup(mesh);

    const flush = (target: GhostlyNode): EngineState => {
      if (target.stateTimer) {
        clearTimeout(target.stateTimer);
        target.stateTimer = null;
      }
      const pushed = target.pushedState();
      target.dropBriefViews();
      return pushed;
    };

    const node = new GhostlyNode(
      {
        onState: () => {},
        onMessages: () => {},
        onMessageChanges: () => {},
        onCallSignal: () => {},
      },
      { transport: fakeTransport, automaticWallets: false, singleDevice: true },
    );
    activeNodes.push(node);

    await node.start();
    vi.spyOn(node.groups, "tick").mockResolvedValue();
    await vi.waitFor(() => {
      expect([...node.links.values()].some((l) => l.stored.group === mesh.id && !l.stored.groupEntry && l.link)).toBe(true);
    });
    const baseline = flush(node);

    const fullEmitSpy = vi.spyOn(node, "emitState");
    const viewOfSpy = vi.spyOn(node, "viewOf");
    const groupStateViewSpy = vi.spyOn(node, "groupStateView");

    const resetSpies = () => {
      fullEmitSpy.mockClear();
      viewOfSpy.mockClear();
      groupStateViewSpy.mockClear();
    };

    // 1. Hot-path 1:1 message arrival rebuilds ONLY the target chat view (0 group rebuilds, 0 emitState)
    resetSpies();
    const stored = await node.storeNewMessage({
      linkId: chats[1].id,
      id: "peer_hot_1",
      text: "scoped text",
      sender: "peer",
      timestamp: Date.now(),
      via: "datalink",
    });
    expect(stored).toBe(true);
    expect(node.stateSnapshot.changedChats).not.toBeNull();
    flush(node);
    expect(fullEmitSpy).not.toHaveBeenCalled();
    expect(viewOfSpy).toHaveBeenCalledTimes(1);
    expect(groupStateViewSpy).not.toHaveBeenCalled();

    // 2. Hot-path file progress schedules state with 0 chat view rebuilds and 0 group view rebuilds
    resetSpies();
    const fileId = `${chats[1].id}-in-file1`;
    node.transfers.set(fileId, { state: "transferring", transferred: 0, size: 4096 });
    node.fileProgress(fileId, 2048);
    const afterFile = flush(node);
    expect(fullEmitSpy).not.toHaveBeenCalled();
    expect(viewOfSpy).not.toHaveBeenCalled();
    expect(groupStateViewSpy).not.toHaveBeenCalled();
    expect(afterFile.transfers[fileId]?.transferred).toBe(2048);

    // 3. Slice 4B: hold.storageChanged() invalidates paired 1:1 chats + metadata, keeping all group views cached!
    resetSpies();
    node.hold.storageChanged();
    expect(node.stateSnapshot.changedChats).not.toBeNull();
    flush(node);
    expect(fullEmitSpy).not.toHaveBeenCalled();
    expect(viewOfSpy).toHaveBeenCalledTimes(chats.length);
    expect(groupStateViewSpy).not.toHaveBeenCalled();

    // 4. Slice 4B: replaceProfileWake toggles wake subscription -> rebuilds ONLY chats/groups holding wakeTokens (not Community 0 or chats[1..2]!)
    const meshEdgeLive = [...node.links.values()].find((l) => l.stored.group === mesh.id && !l.stored.groupEntry)!;
    meshEdgeLive.stored = { ...meshEdgeLive.stored, wakeToken: "mesh-wake-token-0" };
    resetSpies();
    const validVapid = {
      publicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
      privateKey: "UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls",
    };
    await node.deviceOps.replaceProfileWake({
      endpoint: "https://push.example/sub/1",
      p256dh: "B".repeat(87),
      auth: "A".repeat(22),
      vapid: validVapid,
      device: "peer-device",
    });
    expect(node.stateSnapshot.changedChats).not.toBeNull();
    const afterWake = flush(node);
    expect(fullEmitSpy).not.toHaveBeenCalled();
    // Only chats[0] had a wakeToken; chats[1] and chats[2] were NOT rebuilt!
    expect(viewOfSpy).toHaveBeenCalledTimes(1);
    // Only mesh.group had an edge with a wakeToken; comm (Community 0) was NOT rebuilt!
    expect(groupStateViewSpy).toHaveBeenCalledTimes(1);
    const commAfterWake = afterWake.groups.find((g) => g.id === comm.id);
    const commBaseline = baseline.groups.find((g) => g.id === comm.id);
    expect(commAfterWake).toBe(commBaseline);

    // 5. Slice 4B: relayChanged() rebuilds ONLY links that had hyperdht/1 endpoints or transportErrors
    resetSpies();
    const targetLive = node.links.get(chats[2].id)!;
    targetLive.transportErrors = { "hyperdht/1": "The HyperDHT relay closed the connection" };
    await node.transportOps.relayChanged();
    expect(node.stateSnapshot.changedChats).not.toBeNull();
    flush(node);
    expect(fullEmitSpy).not.toHaveBeenCalled();
    expect(viewOfSpy).toHaveBeenCalledTimes(1);
    expect(groupStateViewSpy).not.toHaveBeenCalled();

    // 6. Slice 4B: checkRestoredTurn sets restoreCheck = "checking" via metaChanged() with 0 view rebuilds
    resetSpies();
    node.limitedMode = true;
    node.restoreCheck = null;
    node.deviceOps.checkRestoredTurn(60_000);
    const afterRestoreCheck = flush(node);
    expect(fullEmitSpy).not.toHaveBeenCalled();
    expect(viewOfSpy).not.toHaveBeenCalled();
    expect(groupStateViewSpy).not.toHaveBeenCalled();
    expect(afterRestoreCheck.restoreCheck).toBe("checking");
  });
});
