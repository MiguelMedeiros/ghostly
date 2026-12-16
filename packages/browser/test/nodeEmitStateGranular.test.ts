import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommunitySession,
  GroupSession,
  createIdentity,
  encodeCommunityLink,
  encodeGroupEntryLink,
  identityFromSeedB64,
  knockIdentity,
  knockRecords,
  type CommunityState,
  type GhostLinkOptions,
  type GroupState,
} from "@ghostly/core";
import { GhostlyNode, type NodeOptions } from "../src/engine/node";
import { LinkMap, newLiveLink } from "../src/engine/nodeTypes";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { EngineState, StoredGroup, StoredLink, StoredMessage } from "../src/shared/types";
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
    endCall = vi.fn(() => false);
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

  it("an escrow's change rebuilds 0 chat views and 0 group views, and the state lists it changed", async () => {
    const { node, chatA } = await seedMixedWorld();
    const engine = await node.escrowOps.engine();
    // A contract of chatA's, still proposed: a card naming an address for it is refused as spoofed.
    (engine as unknown as { records: Map<string, unknown> }).records.set("esc_card0001", {
      id: "esc_card0001",
      linkId: chatA.id,
      cardOwnerIsMe: false,
      addressMismatch: false,
      explorerUrls: [],
      rejectedFrames: 0,
      pollFailures: 0,
      machine: {
        id: "esc_card0001",
        state: "proposed",
        // Its proposer is chatA's contact: only the proposer's card is checked.
        roles: { buyer: { peer: chatA.pairedPeerKey ?? chatA.peerPubKeyZ32, label: "Alice" }, seller: { peer: "*:seller" }, arbitrator: { peer: "*:arbitrator" } },
        verifiedUtxos: [],
        updatedAt: 1_700_000_000_000,
      },
    });
    node.metaChanged();
    const prev = flushScheduled(node);
    expect(prev.escrows?.[0]).toMatchObject({ id: "esc_card0001", addressMismatch: false });

    const fullEmit = vi.spyOn(node as unknown as { emitState(): void }, "emitState");
    const viewOfSpy = vi.spyOn(node as unknown as { viewOf(live: unknown): unknown }, "viewOf");
    const groupViewSpy = vi.spyOn(node as unknown as { groupStateView(...args: unknown[]): unknown }, "groupStateView");
    const scheduleSpy = vi.spyOn(node as unknown as { scheduleState(ms: number): void }, "scheduleState");

    const fromContact = { id: "card_1", linkId: chatA.id, sender: "peer", text: "", timestamp: 1 } as StoredMessage;
    await node.escrowOps.onPeerCardObserved(fromContact, { kind: "escrow", id: "esc_card0001", state: "proposed", address: "tb1pspoofed" });
    expect(fullEmit).not.toHaveBeenCalled();
    expect(scheduleSpy).toHaveBeenCalled();
    const next = flushScheduled(node);
    expect(viewOfSpy).not.toHaveBeenCalled();
    expect(groupViewSpy).not.toHaveBeenCalled();
    for (let i = 0; i < prev.links.length; i++) expect(next.links[i]).toBe(prev.links[i]);
    for (let j = 0; j < prev.groups.length; j++) expect(next.groups[j]).toBe(prev.groups[j]);
    expect(next.escrows?.[0]).toMatchObject({ id: "esc_card0001", addressMismatch: true });
    assertMatchesFreshState(node, next);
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

    // 4. Renaming mesh1 via Groups engine. Its line in the history is stored after the rename returns
    // (`Groups.metaChanged`): waited for, so that its change counts with mesh1's rename, not with the next step's.
    const metaChanged = vi.spyOn(node["groups"] as unknown as { metaChanged(...args: unknown[]): Promise<void> }, "metaChanged");
    await node.renameGroup({ groupId: mesh1.id, name: "Mesh One Renamed" });
    expect(metaChanged).toHaveBeenCalledTimes(1);
    await metaChanged.mock.results[0]!.value;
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

  /**
   * The joins, knocks and admissions of one group: each frame or step rebuilds that group's view only (one not listed
   * before is added), and the state pushed after it is the one a full rebuild makes. What a step sets going settles
   * first (the state's own timer, an edge's start), and counts with it.
   */
  function oneGroupAtATime(node: GhostlyNode, baseline: EngineState) {
    let prev = baseline;
    const fullEmit = vi.spyOn(node as unknown as { emitState(): void }, "emitState");
    const viewOfSpy = vi.spyOn(node as unknown as { viewOf(live: { stored: StoredLink }): unknown }, "viewOf");
    const groupViewSpy = vi.spyOn(node as unknown as { groupStateView(group: { id: string }): unknown }, "groupStateView");
    return async (groupId: string) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(fullEmit).not.toHaveBeenCalled();
      const next = flushScheduled(node);
      // Only that group's view was built again: no other group's, and no 1:1 chat's (its own edges may be).
      expect([...new Set(groupViewSpy.mock.calls.map(([g]) => g.id))]).toEqual([groupId]);
      expect(viewOfSpy.mock.calls.map(([live]) => live.stored).filter((s) => !s.group)).toHaveLength(0);
      for (const group of next.groups) if (group.id !== groupId) expect(group).toBe(prev.groups.find((g) => g.id === group.id));
      expect(next.groups.filter((g) => g.id === groupId)).toHaveLength(1);
      prev = assertMatchesFreshState(node, next);
      viewOfSpy.mockClear();
      groupViewSpy.mockClear();
      return prev.groups.find((g) => g.id === groupId)!;
    };
  }

  /** The edges a step opened for a group (a welcome's first edge): up before the next state is looked at. */
  async function edgesOpened(node: GhostlyNode, groupId: string, count: number) {
    await vi.waitFor(() => {
      expect([...node["links"].values()].filter((l) => l.stored.group === groupId && !l.stored.groupEntry && l.link)).toHaveLength(count);
    }, { timeout: 15_000 });
  }

  type GroupsInside = {
    knocked: Set<string>;
    sessions: Map<string, GroupSession>;
    pollKnocks(group: StoredGroup, session: GroupSession, now: number): Promise<void>;
    noteUnanswered(groupId: string, now: number, count: number): void;
  };
  type CommunitiesInside = {
    knocked: Set<string>;
    live: Map<string, { session: CommunitySession; pendingEntries: Map<string, number>; doorKey?: string }>;
  };

  it("a private group joined by its link: the knock, the full and invite frames and the welcome rebuild only its view", async () => {
    const { node, baseline } = await seedMixedWorld();
    const expectOnly = oneGroupAtATime(node, baseline);
    const groups = node.groups as unknown as GroupsInside;
    // The admin's app is elsewhere: its own session answers as that app would.
    const admin = new GroupSession(GroupSession.create("Linked", Date.now()), { save: async () => {}, send: () => {}, message: () => {}, changed: () => {} });
    const g = admin.id;

    // Opened, and knocking: a group not listed before is added, every other view kept.
    await node.groups.joinByLink(encodeGroupEntryLink({ g, host: createIdentity().pubKeyZ32 }));
    await vi.waitFor(() => expect(groups.knocked.has(g)).toBe(true));
    expect((await expectOnly(g)).invitation?.viaLink).toBe(true);
    const entry = node.groups.record(g)!.invitation!;

    // The admin's side says the group has no room yet.
    await node.groups.handleContactFrame(entry.linkId, { t: "group-full", g, n: 3, max: 3 });
    expect((await expectOnly(g)).invitation?.full).toEqual({ n: 3, max: 3 });

    // It invites: the joiner accepts at once.
    await node.groups.handleContactFrame(entry.linkId, { ...admin.inviteFrame() });
    expect((await expectOnly(g)).invitation?.stage).toBe("admitted");

    // The welcome: the invitation becomes the group, under the same id, with its first edge.
    const joiner = identityFromSeedB64(entry.seedB64!).pubKeyZ32;
    for (const piece of await admin.admit(joiner)) await node.groups.handleContactFrame(entry.linkId, { ...piece });
    await edgesOpened(node, g, 1);
    const member = await expectOnly(g);
    expect(member).toMatchObject({ status: "active", myKey: joiner });
    expect(member.invitation).toBeUndefined();
  });

  it("a private group's admin: a knock let in, entries jammed and a contact's invitation rebuild only that group's view", async () => {
    const { node, chatA, mesh1 } = await seedMixedWorld();
    await node.groups.enableLink(mesh1.id);
    const expectOnly = oneGroupAtATime(node, flushScheduled(node));
    const groups = node.groups as unknown as GroupsInside;
    const record = node.groups.record(mesh1.id)!;
    const link = { g: mesh1.id, host: identityFromSeedB64(record.entry!.seedB64).pubKeyZ32 };
    const joiner = createIdentity().pubKeyZ32;
    vi.spyOn(node.groupTransport, "resolve").mockImplementation(async (key) =>
      (key === knockIdentity(link).pubKeyZ32 ? { records: knockRecords(link, [{ key: joiner, ts: Date.now() }]) } : null) as never);

    // A knock read: the entry session opens; the admin's app invites on it, and the joiner accepts.
    await groups.pollKnocks(record, groups.sessions.get(mesh1.id)!, Date.now());
    const entryId = [...node["links"].values()].find((l) => l.stored.groupEntry === "host" && l.stored.groupPeer === joiner)!.stored.id;
    node.groups.entryReady(mesh1.id, entryId, joiner);
    await node.groups.handleContactFrame(entryId, { t: "group-accept", g: mesh1.id, key: joiner });
    expect((await expectOnly(mesh1.id)).members.map((m) => m.key)).toContain(joiner);

    // Entry sessions nobody answered: the admin is told the link may be jammed.
    groups.noteUnanswered(mesh1.id, Date.now(), 8);
    expect((await expectOnly(mesh1.id)).entryJammed).toBe(true);

    // A contact's invitation to a group not held here: added to the list, every other view kept.
    const invited = GroupSession.create("Invited", Date.now()).id;
    await node.groups.handleContactFrame(chatA.id, { t: "group-invite", g: invited, name: "Invited", admin: createIdentity().pubKeyZ32, e: 0, n: 3 });
    expect((await expectOnly(invited)).invitation?.linkId).toBe(chatA.id);
  });

  it("a community joined by its link: the knock, the full and invite frames and the welcome rebuild only its view", async () => {
    const { node, baseline } = await seedMixedWorld();
    const expectOnly = oneGroupAtATime(node, baseline);
    const communities = node.groups.communities as unknown as CommunitiesInside;
    const door = new CommunitySession(CommunitySession.create("Open", Date.now()), { save: async () => {}, broadcast: () => {}, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {} });
    const g = door.id;

    await node.groups.joinByLink(encodeCommunityLink({ g, host: door.entryKey }));
    await vi.waitFor(() => expect(communities.knocked.has(g)).toBe(true));
    expect((await expectOnly(g)).invitation?.viaLink).toBe(true);
    const joining = node.groups.record(g)!.joining!;

    await node.groups.handleContactFrame(joining.linkId, { t: "group-full", v: 2, g, n: 10, max: 10 });
    expect((await expectOnly(g)).invitation?.full).toEqual({ n: 10, max: 10 });

    await node.groups.handleContactFrame(joining.linkId, { ...door.inviteFrame() });
    expect((await expectOnly(g)).invitation?.stage).toBe("admitted");

    const joiner = identityFromSeedB64(joining.seedB64).pubKeyZ32;
    for (const piece of await door.admit(joiner)) await node.groups.handleContactFrame(joining.linkId, { ...piece });
    await edgesOpened(node, g, 1);
    const member = await expectOnly(g);
    expect(member).toMatchObject({ status: "active", myKey: joiner, profile: "community" });
    expect(member.invitation).toBeUndefined();
  });

  it("a community's hub letting a joiner in rebuilds only that community's view", async () => {
    const { node, baseline, comm1 } = await seedMixedWorld();
    const expectOnly = oneGroupAtATime(node, baseline);
    const live = (node.groups.communities as unknown as CommunitiesInside).live.get(comm1.id)!;
    const s = live.session, joiner = createIdentity().pubKeyZ32;
    // At the door: the joiner's knock answered with an entry session (as `answerKnocks` opens it), the invite sent on it.
    const entryId = await node.openEntry({ g: comm1.id, host: s.entryKey }, "host", s.state.entry.seedB64!, joiner);
    live.pendingEntries.set(joiner, Date.now());
    live.doorKey = s.entryKey;
    node.groups.entryReady(comm1.id, entryId, joiner);
    await node.groups.handleContactFrame(entryId, { t: "group-accept", v: 2, g: comm1.id, key: joiner });
    expect((await expectOnly(comm1.id)).members.map((m) => m.key)).toContain(joiner);
  });

  it("a rebuild of named groups walks every link as often for 4 groups as for 1, and an edge lookup walks none", async () => {
    const { node, mesh1, mesh2, comm1, comm2 } = await seedMixedWorld();
    const walks = vi.spyOn(node["links"], "values");
    const walksFor = (groupIds: string[]) => {
      walks.mockClear();
      for (const id of groupIds) node.groupChanged(id);
      const next = flushScheduled(node), count = walks.mock.calls.length;
      expect(next).toEqual(node.getState());
      flushScheduled(node);
      return count;
    };

    const one = walksFor([mesh1.id]);
    expect(walksFor([mesh1.id, mesh2.id, comm1.id, comm2.id])).toBe(one);

    expect([...node["groupOps"].groupEdges(mesh1.id).keys()].sort()).toEqual(
      [...node["links"].values()].filter((l) => l.stored.group === mesh1.id && !l.stored.groupEntry).map((l) => l.stored.groupPeer).sort(),
    );
    walks.mockClear();
    node["groupOps"].groupEdges(mesh2.id);
    node["groupOps"].memberEdges(comm1.id);
    expect(walks).not.toHaveBeenCalled();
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

describe("LinkMap", () => {
  it("keeps each group's links apart as links are added, replaced and removed, in the order they came", () => {
    const map = new LinkMap();
    const live = (index: number, group?: string, groupEntry?: "joiner") => newLiveLink(makeChatRow(index, group ? { group, groupPeer: `peer-${index}`, ...(groupEntry && { groupEntry }) } : {}), 0);
    const ids = (group: string) => [...map.ofGroup(group)].map((l) => l.stored.id);
    map.set("chat-0001", live(1));
    map.set("chat-0002", live(2, "g1"));
    map.set("chat-0003", live(3, "g2"));
    map.set("chat-0004", live(4, "g1", "joiner"));
    expect(ids("g1")).toEqual(["chat-0002", "chat-0004"]);
    expect(ids("g2")).toEqual(["chat-0003"]);
    expect(ids("none")).toEqual([]);

    const again = live(2, "g1");
    map.set("chat-0002", again);
    expect([...map.ofGroup("g1")][0]).toBe(again);
    expect(ids("g1")).toEqual(["chat-0002", "chat-0004"]);

    map.delete("chat-0002");
    expect(ids("g1")).toEqual(["chat-0004"]);
    map.delete("chat-0001");
    expect(map.size).toBe(2);
    map.clear();
    expect(ids("g1")).toEqual([]);
    expect(ids("g2")).toEqual([]);
  });
});
