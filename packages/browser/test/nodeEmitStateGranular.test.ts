import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommunitySession,
  GroupSession,
  createIdentity,
  type CommunityState,
  type GhostLinkOptions,
  type GroupState,
} from "@ghostly/core";
import { GhostlyNode, type NodeOptions } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { EngineState, StoredGroup, StoredLink } from "../src/shared/types";
// covers: core.peer-keys, chat.paired.send, groups.protocol.link-frames, groups.protocol.community-topology

type Recorded = {
  options: Omit<GhostLinkOptions, "events" | "pairing" | "params"> & {
    params: StoredLink;
    events: Required<NonNullable<GhostLinkOptions["events"]>>;
    pairing: NonNullable<GhostLinkOptions["pairing"]>;
  };
  availableTransports: string[];
  isDataLinkOpen: boolean;
  groupsSupport: boolean;
};

const links = vi.hoisted(() => [] as Recorded[]);
vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ghostly/core")>();
  class RecordedLink {
    availableTransports = ["webrtc/1"];
    isDataLinkOpen = true;
    supportsFiles = true;
    supportsLargeFiles = true;
    supportsCalls = true;
    supportsServices = true;
    supportsWake = true;
    canSendText = true;
    textRoom = true;
    textDelivery = "stream";
    groupsSupport = false;
    supportsGroupVersion = vi.fn(() => false);
    identitySupport = false;
    peerProofSupport = false;
    peerProofAdapters: string[] = [];
    session = { setActive: vi.fn(), pollNow: vi.fn(), setFastPoll: vi.fn() };
    setChatActive = (active: boolean) => this.session.setActive(active);
    learnPeerTransports = vi.fn();
    learnPeerChoice = vi.fn();
    registerEndpoint = vi.fn((endpoint: { transport: string }) => {
      this.availableTransports = [...this.availableTransports, endpoint.transport];
    });
    canReleaseEndpoint = vi.fn(() => true);
    releaseEndpoint = vi.fn(async (transport: string) => {
      this.availableTransports = this.availableTransports.filter((t) => t !== transport);
    });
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
    sendFile = vi.fn(async () => {});
    sendMessage = vi.fn(async () => null);
    validateText = vi.fn(() => null);
    setCallSignal = vi.fn(async () => {});
    setTyping = vi.fn();
    setStatus = vi.fn();
    setAvatar = vi.fn();
    setNick = vi.fn();
    setHoldSupport = vi.fn();
    setPaymentMethods = vi.fn((methods: Record<string, boolean>) => {
      this.options.paymentMethods = { ...methods };
    });
    setPaymentNetworks = vi.fn((networks: Record<string, ("mainnet" | "testnet")[]>) => {
      this.options.paymentNetworks = networks;
    });
    setDeliveryMode = vi.fn(async () => {});
    setTransportPreference = vi.fn(async () => {});
    sendWake = vi.fn();
    sendGroupFrame = vi.fn();
    refreshServices = vi.fn(async () => {});
    confirmPair = vi.fn(async () => {});
    paymentEnabled = (method: string) => (this.options.paymentMethods as Record<string, boolean> | undefined)?.[method] !== false;
    peerAllowsPayment = vi.fn((m: string) => m === "cashu");
    peerChoosesPayment = vi.fn((m: string) => m === "cashu" || m === "lightning");
    allowsPayment = vi.fn((m: string) => this.paymentEnabled(m));
    dhtHolds = vi.fn(() => false);
    withdrawDht = vi.fn(async () => {});
    constructor(readonly options: GhostLinkOptions) {
      links.push(this as never);
    }
  }
  return { ...actual, GhostLink: RecordedLink };
});

const fixture = {
  publish: async () => {},
  resolve: async () => null,
  describe: () => ({ protocol: "fixture", relays: ["https://relay.example"] }),
};

const nodes: GhostlyNode[] = [];
function createNode(options: Partial<NodeOptions> = {}) {
  let latest: EngineState | null = null;
  const events = {
    onState: vi.fn((state: EngineState) => {
      latest = state;
    }),
    onMessages: vi.fn(),
    onCallSignal: vi.fn(),
    onAttention: vi.fn(),
  };
  const node = new GhostlyNode(events, { automaticWallets: false, singleDevice: true, transport: fixture, ...options });
  nodes.push(node);
  return { node, events, getLatest: () => latest };
}

function makeChatRow(index: number, overrides: Partial<StoredLink> = {}): StoredLink {
  const peer = createIdentity();
  return {
    id: `chat-${String(index).padStart(4, "0")}`,
    profile: "paired-chat/1",
    createdAt: 1_700_000_000_000 + index,
    seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64,
    peerPubKeyZ32: peer.pubKeyZ32,
    pairedPeerKey: peer.pubKeyZ32,
    participationSeed: createIdentity().seedB64,
    peerNick: `Contact ${index}`,
    ...overrides,
  };
}

async function makeMeshGroupState(name: string, memberCount: number, now = 1_700_000_000_000): Promise<GroupState> {
  const state = GroupSession.create(name, now);
  const session = new GroupSession(state, { save: async () => {}, send: () => {}, message: () => {}, changed: () => {} });
  const internal = session as unknown as { commit(kind: "add", subject: string, at: number): Promise<unknown> };
  for (let i = 1; i < memberCount; i++) {
    const member = createIdentity();
    state.nicks[member.pubKeyZ32] = `Member ${i}`;
    await internal.commit("add", member.pubKeyZ32, now + i);
  }
  return session.state;
}

async function makeCommunityState(name: string, memberCount: number, now = 1_700_000_000_000): Promise<CommunityState> {
  const state = CommunitySession.create(name, now);
  const session = new CommunitySession(state, {
    save: async () => {},
    broadcast: () => {},
    direct: () => {},
    addressed: () => {},
    message: () => {},
    changed: () => {},
  });
  const internal = session as unknown as { commit(kind: "add", fields: { s: string }, at: number): Promise<unknown> };
  for (let i = 1; i < memberCount; i++) {
    const member = createIdentity();
    state.nicks[member.pubKeyZ32] = `Community Member ${i}`;
    await internal.commit("add", { s: member.pubKeyZ32 }, now + i);
  }
  return session.state;
}

function flushScheduled(node: GhostlyNode): EngineState {
  const n = node as unknown as {
    stateTimer: ReturnType<typeof setTimeout> | null;
    pushedState(): EngineState;
    dropBriefViews(): void;
  };
  if (n.stateTimer) {
    clearTimeout(n.stateTimer);
    n.stateTimer = null;
  }
  const pushed = n.pushedState();
  n.dropBriefViews();
  return pushed;
}

/**
 * Verifies exact structural equality against a fresh `node.getState()`, then re-warms the incremental caches so the
 * next step starts from a warm `pushedState()` baseline.
 */
function assertMatchesFreshState(node: GhostlyNode, pushed: EngineState): EngineState {
  const fresh = node.getState();
  expect(pushed).toEqual(fresh);
  return flushScheduled(node);
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

beforeEach(async () => {
  links.length = 0;
  await db.putSettings({ online: true, nick: "Alice", relays: ["https://relay.example"], iceServers: [], mints: [], mintsInitialized: true });
  await transact([STORES.links, STORES.messages, STORES.files, STORES.payments, STORES.groups, STORES.services], (s) => {
    for (const n of [STORES.links, STORES.messages, STORES.files, STORES.payments, STORES.groups, STORES.services]) s[n].clear();
  });
});

afterEach(async () => {
  for (const node of nodes.splice(0)) await node.shutdown();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("granular EngineState invalidation", () => {
  async function seedMixedWorld(options: Partial<NodeOptions> = {}) {
    vi.stubGlobal("RTCPeerConnection", class {});
    const chatA = makeChatRow(1);
    const chatB = makeChatRow(2);
    const chatC = makeChatRow(3);
    for (const chat of [chatA, chatB, chatC]) await db.putLink(chat);

    const mesh1 = await makeMeshGroupState("Mesh One", 4);
    const mesh2 = await makeMeshGroupState("Mesh Two", 4);
    const comm1 = await makeCommunityState("Community One", 16);
    const comm2 = await makeCommunityState("Community Two", 16);

    const storedGroups: StoredGroup[] = [
      { id: mesh1.id, createdAt: mesh1.createdAt, state: mesh1 },
      { id: mesh2.id, createdAt: mesh2.createdAt, state: mesh2 },
      { id: comm1.id, createdAt: comm1.createdAt, community: comm1 },
      { id: comm2.id, createdAt: comm2.createdAt, community: comm2 },
    ];
    for (const g of storedGroups) await db.putGroup(g);

    const { node, events } = createNode(options);
    await node.start();
    // Hold periodic group ticks and wait for initial mesh edge reconciliation from `Groups.load()` to settle.
    vi.spyOn(node["groups"], "tick").mockResolvedValue();
    await vi.waitFor(
      () => {
        const liveEdges = [...node["links"].values()].filter((l) => l.stored.group && !l.stored.groupEntry && l.link);
        expect(liveEdges).toHaveLength(6);
      },
      { timeout: 15_000 },
    );

    const baseline = flushScheduled(node);
    expect(baseline.links).toHaveLength(3);
    expect(baseline.groups).toHaveLength(4);
    return { node, events, baseline, chatA, chatB, chatC, mesh1, mesh2, comm1, comm2 };
  }

  it("metaChanged mutations rebuild 0 chat views and 0 group views while matching getState()", async () => {
    const { node, baseline } = await seedMixedWorld();
    let prev = baseline;

    const fullEmit = vi.spyOn(node as unknown as { emitState(): void }, "emitState");
    const viewOfSpy = vi.spyOn(node as unknown as { viewOf(live: unknown): unknown }, "viewOf");
    const groupViewSpy = vi.spyOn(node as unknown as { groupStateView(...args: unknown[]): unknown }, "groupStateView");
    const scheduleSpy = vi.spyOn(node as unknown as { scheduleState(ms: number): void }, "scheduleState");

    const expectZeroRebuilds = () => {
      expect(fullEmit).not.toHaveBeenCalled();
      expect(scheduleSpy).toHaveBeenCalled();
      viewOfSpy.mockClear();
      groupViewSpy.mockClear();
      const next = flushScheduled(node);
      expect(viewOfSpy).not.toHaveBeenCalled();
      expect(groupViewSpy).not.toHaveBeenCalled();
      expect(next.links).toHaveLength(prev.links.length);
      expect(next.groups).toHaveLength(prev.groups.length);
      for (let i = 0; i < prev.links.length; i++) expect(next.links[i]).toBe(prev.links[i]);
      for (let j = 0; j < prev.groups.length; j++) expect(next.groups[j]).toBe(prev.groups[j]);
      prev = assertMatchesFreshState(node, next);
      scheduleSpy.mockClear();
    };

    // 1. Own status change
    await node.setOwnStatus({ status: { text: "Heads down", emoji: "🔧" } });
    expectZeroRebuilds();

    // 2. Non-view settings changes (nick, sharePresence, sendTyping, pushRelay)
    await node.updateSettings({ settings: { nick: "Alice Updated", sharePresence: false, sendTyping: false, pushRelay: "https://push.example" } });
    expectZeroRebuilds();

    // 3. Hosted services lifecycle
    const { serviceId } = node.addService({ name: "Docs", target: "http://127.0.0.1:8080" });
    expectZeroRebuilds();
    node.setServiceEnabled({ serviceId, enabled: false });
    expectZeroRebuilds();
    node.removeService({ serviceId });
    expectZeroRebuilds();

    // 4. Wallet refresh and backup reminder metadata
    await (node as unknown as { refreshWalletNow(): Promise<void> }).refreshWalletNow();
    expectZeroRebuilds();
    await node.walletBackupReminder({ event: "profile" });
    expectZeroRebuilds();
  });

  it("per-chat mutations rebuild only the affected LinkView and 0 group views while matching getState()", async () => {
    const { node, baseline, chatA, chatB, chatC } = await seedMixedWorld();
    let prev = baseline;

    const fullEmit = vi.spyOn(node as unknown as { emitState(): void }, "emitState");
    const viewOfSpy = vi.spyOn(node as unknown as { viewOf(live: { stored: StoredLink }): unknown }, "viewOf");
    const groupViewSpy = vi.spyOn(node as unknown as { groupStateView(...args: unknown[]): unknown }, "groupStateView");

    const expectOnlyChatsRebuilt = (expectedIds: string[]) => {
      expect(fullEmit).not.toHaveBeenCalled();
      viewOfSpy.mockClear();
      groupViewSpy.mockClear();
      const next = flushScheduled(node);
      const rebuiltIds = viewOfSpy.mock.calls.map(([live]) => live.stored.id);
      expect(new Set(rebuiltIds)).toEqual(new Set(expectedIds));
      expect(groupViewSpy).not.toHaveBeenCalled();

      for (const link of next.links) {
        const before = prev.links.find((l) => l.id === link.id)!;
        if (expectedIds.includes(link.id)) expect(link).not.toBe(before);
        else expect(link).toBe(before);
      }
      for (let j = 0; j < prev.groups.length; j++) expect(next.groups[j]).toBe(prev.groups[j]);
      prev = assertMatchesFreshState(node, next);
    };

    // 1. Payment methods on chatB
    await node.setChatPaymentMethods({ linkId: chatB.id, methods: { cashu: false }, networks: { lightning: ["testnet"] } });
    expectOnlyChatsRebuilt([chatB.id]);

    // 2. Store-and-forward hold toggle on chatB
    await node.setChatHold({ linkId: chatB.id, enabled: true });
    expectOnlyChatsRebuilt([chatB.id]);

    // 3. Wake mute toggle on chatB
    await node.setWakeMuted({ linkId: chatB.id, muted: true });
    expectOnlyChatsRebuilt([chatB.id]);

    // 4. Transport preference on chatB
    await node.setTransportPreference({ linkId: chatB.id, preferred: "webrtc/1", fallback: false }, true);
    expectOnlyChatsRebuilt([chatB.id]);

    // 5. Opening chatB on screen rebuilds only chatB; switching to chatA rebuilds only chatB and chatA (not chatC or groups)
    node.setActiveLink({ linkId: chatB.id });
    expectOnlyChatsRebuilt([chatB.id]);

    node.setActiveLink({ linkId: chatA.id });
    expectOnlyChatsRebuilt([chatA.id, chatB.id]);

    // 6. Deleting chatC rebuilds 0 remaining 1:1 chats while refreshing group views for invitation contact names
    viewOfSpy.mockClear();
    node.removeLink({ linkId: chatC.id });
    expect(fullEmit).not.toHaveBeenCalled();
    const afterRemove = flushScheduled(node);
    const rebuilt1to1 = viewOfSpy.mock.calls.map(([live]) => live.stored).filter((s) => !s.group).map((s) => s.id);
    expect(rebuilt1to1).toEqual([]);
    expect(afterRemove.links.map((l) => l.id).sort()).toEqual([chatA.id, chatB.id].sort());
    for (const link of afterRemove.links) {
      expect(link).toBe(prev.links.find((l) => l.id === link.id));
    }
    expect(afterRemove).toEqual(node.getState());
  });

  it("per-group and per-community mutations rebuild only that 1 GroupView and 0 1:1 chat views", async () => {
    const { node, baseline, mesh1, comm1 } = await seedMixedWorld();
    let prev = baseline;

    const fullEmit = vi.spyOn(node as unknown as { emitState(): void }, "emitState");
    const viewOfSpy = vi.spyOn(node as unknown as { viewOf(live: { stored: StoredLink }): unknown }, "viewOf");
    const groupViewSpy = vi.spyOn(node as unknown as { groupStateView(group: { id: string }): unknown }, "groupStateView");

    const expectOnlyGroupRebuilt = (targetGroupId: string, allowGroupEdges = false) => {
      expect(fullEmit).not.toHaveBeenCalled();
      viewOfSpy.mockClear();
      groupViewSpy.mockClear();
      const next = flushScheduled(node);
      const rebuilt1to1 = viewOfSpy.mock.calls.map(([live]) => live.stored).filter((s) => !s.group);
      expect(rebuilt1to1).toHaveLength(0);
      if (!allowGroupEdges) expect(viewOfSpy).not.toHaveBeenCalled();

      const rebuiltGroups = groupViewSpy.mock.calls.map(([g]) => g.id);
      expect(rebuiltGroups).toEqual([targetGroupId]);

      for (let i = 0; i < prev.links.length; i++) expect(next.links[i]).toBe(prev.links[i]);
      for (const group of next.groups) {
        const before = prev.groups.find((g) => g.id === group.id)!;
        if (group.id === targetGroupId) expect(group).not.toBe(before);
        else expect(group).toBe(before);
      }
      prev = assertMatchesFreshState(node, next);
    };

    // 1. Admin manage switch on mesh1 (off, then back on)
    await node.setGroupManage({ groupId: mesh1.id, on: false });
    expectOnlyGroupRebuilt(mesh1.id);
    await node.setGroupManage({ groupId: mesh1.id, on: true });
    expectOnlyGroupRebuilt(mesh1.id);

    // 2. Group wake mute on mesh1
    await node.setWakeMuted({ linkId: `group:${mesh1.id}`, muted: true });
    expectOnlyGroupRebuilt(mesh1.id);

    // 3. Group transport choice on mesh1 (restarts mesh1's edges only, 0 1:1 chats, 0 other groups)
    await node.setGroupTransport({ groupId: mesh1.id, transport: "webrtc/1" });
    expectOnlyGroupRebuilt(mesh1.id, true);

    // 4. Renaming mesh1 via Groups engine
    await node.renameGroup({ groupId: mesh1.id, name: "Mesh One Renamed" });
    expectOnlyGroupRebuilt(mesh1.id);

    // 5. Renaming 16-member community comm1 via Communities engine
    await node.renameGroup({ groupId: comm1.id, name: "Community One Renamed" });
    expectOnlyGroupRebuilt(comm1.id);
  });

  it("a state with several groups changed walks the links for their edges and wake-up tokens once", async () => {
    const { node, baseline, mesh1, mesh2, comm1, comm2 } = await seedMixedWorld();
    const snapshot = node["stateSnapshot"] as unknown as { edgesByMember(...args: unknown[]): unknown; wakeTokensByGroup(...args: unknown[]): unknown };
    const edges = vi.spyOn(snapshot, "edgesByMember");
    const wakeTokens = vi.spyOn(snapshot, "wakeTokensByGroup");

    for (const id of [mesh1.id, mesh2.id, comm1.id, comm2.id]) node.groupChanged(id);
    const pushed = flushScheduled(node);
    // A walk per group named, twice: at 2,000 chats and 32 groups of 12 changed in one state, 5.3 ms against 0.9 ms for one.
    expect(edges).toHaveBeenCalledTimes(1);
    expect(wakeTokens).toHaveBeenCalledTimes(1);
    for (const group of pushed.groups) expect(group).not.toBe(baseline.groups.find(g => g.id === group.id));
    assertMatchesFreshState(node, pushed);
  });

  it("true global lifecycle transitions still invalidate all chat and group views", async () => {
    const { node, baseline } = await seedMixedWorld();
    let prev = baseline;

    const fullEmit = vi.spyOn(node as unknown as { emitState(): void }, "emitState");
    const groupViewSpy = vi.spyOn(node as unknown as { groupStateView(...args: unknown[]): unknown }, "groupStateView");

    const expectAllRebuilt = () => {
      expect(fullEmit).toHaveBeenCalled();
      groupViewSpy.mockClear();
      const next = flushScheduled(node);
      expect(groupViewSpy).toHaveBeenCalledTimes(prev.groups.length);
      for (let i = 0; i < prev.links.length; i++) expect(next.links[i]).not.toBe(prev.links[i]);
      for (let j = 0; j < prev.groups.length; j++) expect(next.groups[j]).not.toBe(prev.groups[j]);
      prev = assertMatchesFreshState(node, next);
      fullEmit.mockClear();
    };

    // 1. Toggling publicProfiles setting invalidates all chat and group views
    await node.updateSettings({ settings: { publicProfiles: false } });
    expectAllRebuilt();

    // 2. Going offline stops links and invalidates all chat and group views
    await node.updateSettings({ settings: { online: false } });
    expectAllRebuilt();
  });

  it("startEdge invalidates an edge view cached while db.putLink was still in flight", async () => {
    const { node, mesh1 } = await seedMixedWorld();

    let releasePut!: () => void;
    const realPutLink = db.putLink.bind(db);
    const putSpy = vi.spyOn(db, "putLink").mockImplementation(async (stored) => {
      await new Promise<void>((resolve) => {
        releasePut = resolve;
      });
      return realPutLink(stored);
    });

    const newPeer = createIdentity().pubKeyZ32;
    const opening = (node as unknown as { openEdge(state: { id: string; seedB64: string }, peer: string): Promise<string> }).openEdge(mesh1, newPeer);

    // Wait until openEdge has inserted the unstarted LiveLink (`link === null`) and paused at `db.putLink`
    await vi.waitFor(() => expect(releasePut).toBeTypeOf("function"), { timeout: 15_000 });

    // A state push mid-write caches the edge's view with `availableTransports: undefined` (`link === null`)
    const midWrite = flushScheduled(node);
    const unstartedEdge = midWrite.edges.find((e) => e.peerParticipationKey === newPeer);
    expect(unstartedEdge?.availableTransports).toBeUndefined();

    // Finish `db.putLink` so `openEdge` calls `startEdge`, then run a metadata-only update
    releasePut();
    const edgeId = await opening;
    putSpy.mockRestore();

    await node.setOwnStatus({ status: { text: "Online", emoji: "✅" } });
    const afterStart = flushScheduled(node);
    const startedEdge = afterStart.edges.find((e) => e.id === edgeId);
    expect(startedEdge?.availableTransports).toEqual(["webrtc/1"]);
    expect(afterStart).toEqual(node.getState());
  });

  it("scales sub-millisecond at 500 1:1 chats + 50 mesh groups + 4x256-member communities", async () => {
    const CHAT_COUNT = 500;
    const MESH_GROUP_COUNT = 50;
    const MESH_MEMBERS = 6;
    const COMMUNITY_COUNT = 4;
    const COMMUNITY_MEMBERS = 256;

    await transact([STORES.links, STORES.groups], (s) => {
      for (let i = 0; i < CHAT_COUNT; i++) s[STORES.links].put(makeChatRow(i));
    });

    const meshStates: GroupState[] = [];
    for (let g = 0; g < MESH_GROUP_COUNT; g++) {
      meshStates.push(await makeMeshGroupState(`Mesh ${g}`, MESH_MEMBERS, 1_700_000_100_000 + g * 100));
    }
    const communityStates: CommunityState[] = [];
    for (let c = 0; c < COMMUNITY_COUNT; c++) {
      communityStates.push(await makeCommunityState(`Community ${c}`, COMMUNITY_MEMBERS, 1_700_000_200_000 + c * 1000));
    }

    await transact([STORES.groups], (s) => {
      for (const state of meshStates) s[STORES.groups].put({ id: state.id, createdAt: state.createdAt, state } satisfies StoredGroup);
      for (const community of communityStates) s[STORES.groups].put({ id: community.id, createdAt: community.createdAt, community } satisfies StoredGroup);
    });

    // Start offline so 500 links + group edges hydrate into memory immediately without background poll timers.
    await db.putSettings({ online: false, nick: "Bench", relays: ["https://relay.example"], iceServers: [], mints: [], mintsInitialized: true });
    const { node } = createNode({ offline: true });
    await node.start();
    vi.spyOn(node["groups"], "tick").mockResolvedValue();
    await vi.waitFor(
      () => {
        const edges = [...node["links"].values()].filter((l) => l.stored.group && !l.stored.groupEntry);
        expect(edges).toHaveLength(MESH_GROUP_COUNT * (MESH_MEMBERS - 1));
      },
      { timeout: 30_000 },
    );

    const initial = flushScheduled(node);
    expect(initial.links).toHaveLength(CHAT_COUNT);
    expect(initial.groups).toHaveLength(MESH_GROUP_COUNT + COMMUNITY_COUNT);
    expect(initial.groups.filter((g) => g.profile === "community").every((g) => g.members.length === COMMUNITY_MEMBERS)).toBe(true);

    const n = node as unknown as {
      emitState(delayMs?: number): void;
      metaChanged(delayMs?: number): void;
      chatChanged(linkId: string, delayMs?: number): void;
      groupChanged(groupId: string, delayMs?: number): void;
    };

    const targetChatId = makeChatRow(250).id;
    const targetMeshId = meshStates[25]!.id;
    const targetCommunityId = communityStates[2]!.id;

    const measure = (trigger: () => void, iterations = 40, warmup = 8): number[] => {
      for (let i = 0; i < warmup; i++) {
        trigger();
        flushScheduled(node);
      }
      const samples: number[] = [];
      for (let i = 0; i < iterations; i++) {
        trigger();
        const t0 = performance.now();
        flushScheduled(node);
        samples.push(performance.now() - t0);
      }
      return samples;
    };

    const fullSamples = measure(() => n.emitState(50));
    const metaSamples = measure(() => n.metaChanged(50));
    const chatSamples = measure(() => n.chatChanged(targetChatId, 50));
    const meshGroupSamples = measure(() => n.groupChanged(targetMeshId, 50));
    const communitySamples = measure(() => n.groupChanged(targetCommunityId, 50));

    const summary = {
      fullEmitState: { p50: percentile(fullSamples, 50), p95: percentile(fullSamples, 95) },
      metaChanged: { p50: percentile(metaSamples, 50), p95: percentile(metaSamples, 95) },
      chatChanged: { p50: percentile(chatSamples, 50), p95: percentile(chatSamples, 95) },
      groupChangedMesh: { p50: percentile(meshGroupSamples, 50), p95: percentile(meshGroupSamples, 95) },
      groupChangedCommunity256: { p50: percentile(communitySamples, 50), p95: percentile(communitySamples, 95) },
    };

    console.info(
      "[bench pushedState 500 chats + 50 groups + 4x256 communities]",
      JSON.stringify(
        Object.fromEntries(
          Object.entries(summary).map(([k, v]) => [k, { p50Ms: Number(v.p50.toFixed(3)), p95Ms: Number(v.p95.toFixed(3)) }]),
        ),
      ),
    );

    // Structural equivalence after all benchmark rounds
    n.metaChanged(50);
    const finalState = flushScheduled(node);
    expect(finalState).toEqual(node.getState());

    // Granular paths stay under a generous p50 ceiling on loaded 2-vCPU CI runners and beat full emitState() by wide ratios
    expect(summary.metaChanged.p50).toBeLessThan(5);
    expect(summary.chatChanged.p50).toBeLessThan(5);
    expect(summary.groupChangedMesh.p50).toBeLessThan(5);
    expect(summary.metaChanged.p50).toBeLessThan(summary.fullEmitState.p50 / 5);
    expect(summary.chatChanged.p50).toBeLessThan(summary.fullEmitState.p50 / 5);
    expect(summary.groupChangedMesh.p50).toBeLessThan(summary.fullEmitState.p50 / 5);
    expect(summary.groupChangedCommunity256.p50).toBeLessThan(summary.fullEmitState.p50 / 3);
  }, 60_000);
});
