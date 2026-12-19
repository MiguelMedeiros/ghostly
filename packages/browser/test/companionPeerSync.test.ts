import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANION_AUTH_INIT,
  COMPANION_AUTH_RESP,
  COMPANION_FRAME,
  COMPANION_SYNC_CAPABILITY,
  CompanionChannel,
  CompanionRoster,
  CompanionSyncEngine,
  CompanionSyncSession,
  DEVICES_CAPABILITY,
  GhostLink,
  createIdentity,
  deviceEchoFrame,
  deviceKeyZ32,
  deviceLinkPairing,
  fromBase64Url,
  identityFromSeedB64,
  newDeviceSetSecret,
  randomBytes,
  seedSigner,
  toBase64Url,
  type CompanionPendingInitiator,
  type DeviceFrame,
  type NativeEndpoint,
  type PollIntervals,
} from "@ghostly/core";
import { MemoryPkarr } from "../../core/test/support/pairingWorld";
import { NativeWorld } from "../../core/test/support/nativeWorld";
import {
  COMPANION_SYNC_STORE_KEY,
  CompanionPeerManager,
  decodeCompanionPublicKey,
  decodeCompanionSecret32,
  encodeCompanionPairingCode,
  parseCompanionDeviceSpec,
  parseCompanionPairingCode,
  type CompanionPeerHost,
} from "../src/engine/companionPeer";
import { db } from "../src/engine/db";
import { GhostlyNode } from "../src/engine/node";
import { COMPANION_SYNC_META_KEY, COMPANION_SYNC_RANGE, STORES, clearProfileStores, committed, setDatabaseName, store, wrap } from "../src/shared/idb";
import type { EngineState, Settings, StoredLink } from "../src/shared/types";
// covers: devices.companion.app, devices.companion.protocol

/** The saved companion state as it is at rest: its small row, and every row of that state (the small one too). */
async function storedCompanionRows(): Promise<{ meta: Record<string, unknown>; rows: unknown[] }> {
  const s = await store(STORES.settings, "readonly");
  const [meta, rows] = await Promise.all([
    wrap<Record<string, unknown>>(s.get(COMPANION_SYNC_META_KEY)),
    wrap<unknown[]>(s.getAll(COMPANION_SYNC_RANGE())),
  ]);
  return { meta, rows };
}

const FAST_POLL: PollIntervals = { active: 30, idle: 60, fast: 20, background: 80, connected: 200 };

interface HeadlessCompanionSim {
  readonly signer: ReturnType<typeof seedSigner>;
  readonly deviceId: string;
  readonly deviceKey: string;
  readonly roster: CompanionRoster;
  readonly engine: CompanionSyncEngine;
  readonly link: GhostLink;
  readonly endpoints: NativeEndpoint[];
  session: CompanionSyncSession | undefined;
  stop(): Promise<void>;
  pushToClient(): void;
}

/**
 * Runs the exact wire protocol, capabilities, initiator selection, and delta schemas of `packages/cli/src/companion.ts`
 * (`ghostly companion`) over a real `GhostLink` + `CompanionChannel` + `CompanionSyncSession`.
 */
function startHeadlessCompanionPeer(params: {
  pkarr: MemoryPkarr;
  native: NativeWorld;
  name: string;
  deviceSetSecret: Uint8Array;
  companionSigner?: ReturnType<typeof seedSigner>;
  clientPublicKey: Uint8Array;
  clientName?: string;
  existingEngine?: CompanionSyncEngine;
  existingRoster?: CompanionRoster;
}): HeadlessCompanionSim {
  const signer = params.companionSigner ?? seedSigner(randomBytes(32));
  const ownId = deviceKeyZ32(signer.publicKey);
  const clientId = deviceKeyZ32(params.clientPublicKey);
  const roster =
    params.existingRoster ??
    new CompanionRoster(params.deviceSetSecret, [
      { key: signer.publicKey, role: "companion", name: params.name },
      { key: params.clientPublicKey, role: "client", name: params.clientName ?? "Desktop" },
    ]);
  const engine =
    params.existingEngine ??
    new CompanionSyncEngine({
      deviceKey: signer.publicKey,
      role: "companion",
      roster,
      defaultMaxBatchBytes: 32_768,
      defaultMaxBatchItems: 64,
    });

  const pairing = deviceLinkPairing(roster.deviceSetSecret, signer, params.clientPublicKey);
  let stopped = false;
  let handshakeTranscript: string | undefined;
  let pending: CompanionPendingInitiator | undefined;
  let session: CompanionSyncSession | undefined;
  const endpoints: NativeEndpoint[] = [];

  const sendStartSync = () => {
    if (!session || session.channel.isClosed) return;
    const hello = session.startSync({ maxBatchBytes: 32_768, maxBatchItems: 64 });
    if (hello.ok) link.sendDeviceFrame(hello.value as unknown as DeviceFrame);
  };

  const pushToClient = () => {
    if (!session || session.channel.isClosed) return;
    const pushed = session.pushUpdates({ maxBatchBytes: 32_768, maxBatchItems: 64 });
    if (pushed.ok && pushed.value) link.sendDeviceFrame(pushed.value as unknown as DeviceFrame);
  };

  const link = new GhostLink({
    ...pairing,
    deviceCapabilities: [DEVICES_CAPABILITY, COMPANION_SYNC_CAPABILITY],
    rtcAvailable: false,
    native: { automatic: true },
    packetTransports: true,
    transport: params.pkarr.transport(),
    pollIntervals: FAST_POLL,
    madeAt: Date.now(),
    autoConnect: true,
    createPeerConnection: () => {
      throw new ReferenceError("RTCPeerConnection is not defined");
    },
    localFetch: async () => {
      throw new Error("A companion link serves no local web app");
    },
    getServices: () => [{ id: "chat", type: "chat" }],
    getHostedHttpService: () => undefined,
    events: {
      onDeviceCapabilities: (agreed) => {
        if (!agreed.includes(COMPANION_SYNC_CAPABILITY) || stopped) return;
        if (ownId > clientId) return;
        const transcriptHash = link.sessionTranscriptHash;
        if (!transcriptHash || handshakeTranscript === transcriptHash) return;
        handshakeTranscript = transcriptHash;
        void CompanionChannel.initiate({
          signer,
          role: "companion",
          peerKey: params.clientPublicKey,
          transcriptHash,
          roster,
        }).then((res) => {
          if (!res.ok || stopped) {
            handshakeTranscript = undefined;
            return;
          }
          pending = res.value.pending;
          try {
            link.sendDeviceFrame(res.value.initFrame as unknown as DeviceFrame);
          } catch {
            handshakeTranscript = undefined;
            pending = undefined;
          }
        });
      },
      onDataLinkState: (st) => {
        if (st !== "open") {
          handshakeTranscript = undefined;
          pending = undefined;
          session?.channel.close();
          session = undefined;
        }
      },
      onDeviceFrame: (frame) => {
        if (stopped) return;
        const echo = deviceEchoFrame(frame);
        if (echo) {
          try { link.sendDeviceFrame(echo); } catch { /* ignore */ }
          return;
        }
        if (frame.t === COMPANION_AUTH_INIT) {
          const transcriptHash = link.sessionTranscriptHash;
          if (!transcriptHash) return;
          void CompanionChannel.respond(frame, {
            signer,
            role: "companion",
            transcriptHash,
            roster,
          }).then((res) => {
            if (!res.ok || stopped) return;
            session?.channel.close();
            pending = undefined;
            handshakeTranscript = transcriptHash;
            session = new CompanionSyncSession(res.value.channel, engine);
            link.sendDeviceFrame(res.value.respFrame as unknown as DeviceFrame);
            sendStartSync();
          });
          return;
        }
        if (frame.t === COMPANION_AUTH_RESP) {
          if (!pending) return;
          const p = pending;
          pending = undefined;
          const res = p.complete(frame);
          if (!res.ok) {
            handshakeTranscript = undefined;
            return;
          }
          session?.channel.close();
          session = new CompanionSyncSession(res.value, engine);
          sendStartSync();
          return;
        }
        if (frame.t === COMPANION_FRAME && session) {
          const res = session.receiveFrameDetailed(frame);
          if (!res.ok) return;
          for (const reply of res.value.replies) {
            try { link.sendDeviceFrame(reply as unknown as DeviceFrame); } catch { return; }
          }
          if (
            res.value.message.type === "sync.delta" &&
            !res.value.message.hasMore &&
            res.value.message.items.length > 0 &&
            engine.getPendingCountForPeer(clientId) > 0
          ) {
            pushToClient();
          }
        }
      },
    },
  });

  const ep = params.native.endpoint("iroh/1", params.name);
  endpoints.push(ep);
  link.registerEndpoint(ep);
  setTimeout(() => {
    if (!stopped) link.start();
  }, 2);

  return {
    signer,
    deviceId: ownId,
    deviceKey: toBase64Url(signer.publicKey),
    roster,
    engine,
    link,
    endpoints,
    get session() {
      return session;
    },
    pushToClient,
    async stop() {
      stopped = true;
      session?.channel.close();
      session = undefined;
      await link.stop(false).catch(() => {});
      await Promise.all(endpoints.splice(0).map((e) => e.close().catch(() => {})));
    },
  };
}

describe("CompanionPeerManager pairing codes, sealed storage, and safety boundaries", () => {
  let profileSeq = 0;

  beforeEach(() => {
    setDatabaseName(`companion-test-${++profileSeq}`);
  });

  afterEach(async () => {
    await clearProfileStores();
  });

  it("parses pairing URIs, CLI --show-secret JSON, and sibling device specs, and seals secrets at rest", async () => {
    const companionId = createIdentity();
    const secret = newDeviceSetSecret();
    const secretB64 = toBase64Url(secret);
    const keyB64 = toBase64Url(companionId.publicKey);

    const uri = encodeCompanionPairingCode({
      deviceSetSecret: secretB64,
      deviceKey: keyB64,
      role: "companion",
      name: "Home Pi",
    });
    const parsedUri = parseCompanionPairingCode(uri);
    expect(toBase64Url(parsedUri.key)).toBe(keyB64);
    expect(toBase64Url(parsedUri.deviceSetSecret!)).toBe(secretB64);
    expect(parsedUri.role).toBe("companion");
    expect(parsedUri.name).toBe("Home Pi");

    // CLI JSON output from `ghostly companion on --show-secret`
    const cliJson = JSON.stringify({
      enabled: true,
      role: "companion",
      deviceId: companionId.pubKeyZ32,
      deviceKey: keyB64,
      deviceSetSecret: secretB64,
    });
    const parsedJson = parseCompanionPairingCode(cliJson);
    expect(toBase64Url(parsedJson.key)).toBe(keyB64);
    expect(toBase64Url(parsedJson.deviceSetSecret!)).toBe(secretB64);

    // Masked `<hidden>` secret is rejected with an actionable message.
    expect(() =>
      parseCompanionPairingCode(JSON.stringify({ deviceKey: keyB64, deviceSetSecret: "<hidden>" })),
    ).toThrow(/--show-secret/);

    // Device specs matching `ghostly companion on --device`
    expect(parseCompanionDeviceSpec(`${companionId.pubKeyZ32}:VPS`, "companion")).toMatchObject({
      role: "companion",
      name: "VPS",
    });
    expect(parseCompanionDeviceSpec(`client:${keyB64}:Laptop`, "companion")).toMatchObject({
      role: "client",
      name: "Laptop",
    });
    expect(toBase64Url(decodeCompanionPublicKey(companionId.pubKeyZ32))).toBe(keyB64);
    expect(toBase64Url(decodeCompanionSecret32(Buffer.from(secret).toString("hex")))).toBe(secretB64);

    const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn(), onDeviceGate: vi.fn() };
    const node = new GhostlyNode(events, {
      automaticWallets: false,
      singleDevice: true,
      offline: true,
      transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "mem", relays: [] }) },
    });
    await node.start();

    try {
      const paired = await node.pairCompanion({ pairingCode: uri });
      expect(paired.enabled).toBe(true);
      expect(paired.role).toBe("client");
      expect(paired.deviceSetSecret).toBe("<hidden>");
      expect(paired.pairingCode).toBeNull();
      expect(paired.companions).toHaveLength(1);
      expect(paired.companions[0]).toMatchObject({
        deviceId: companionId.pubKeyZ32,
        role: "companion",
        name: "Home Pi",
      });

      // Verify IndexedDB record seals both deviceSeed and deviceSetSecret (never plaintext!).
      const rawStored = await wrap<Record<string, unknown>>(
        (await store(STORES.settings, "readonly")).get(COMPANION_SYNC_META_KEY),
      );
      expect(rawStored).toBeDefined();
      const rawText = JSON.stringify(await storedCompanionRows());
      expect(rawText).not.toContain(secretB64);
      expect(rawStored.deviceSeed).toHaveProperty("sealed");
      expect(rawStored.deviceSetSecret).toHaveProperty("sealed");

      const revealed = await node.companionStatus({ showSecret: true });
      expect(revealed.deviceSetSecret).toBe(secretB64);
      expect(revealed.pairingCode).toMatch(/^ghostly-companion:v1:/);
      expect(revealed.cliEnrollCommand).toContain("ghostly companion on --device");
    } finally {
      await node.shutdown();
    }
  });

  it("strictly refuses wallet scopes, Cashu proofs, private keys, seeds, S3 credentials, and Mainnet spend actions", async () => {
    const stubHost: CompanionPeerHost = {
      getState: () =>
        ({
          links: [
            {
              id: "alicechat123",
              peerPubKeyZ32: createIdentity().pubKeyZ32,
              label: "Alice",
              peerNick: "Alice",
              peerVerified: true,
              inviteCode: "ghostly1secretinvite",
              wakeToken: "secretwaketoken",
            },
          ],
          groups: [],
          settings: {
            online: true,
            nick: "SafeNick",
            mints: ["https://mint.example"],
            holdStorage: {
              s3: {
                endpoint: "https://s3.example",
                bucket: "b",
                region: "us-east-1",
                accessKeyId: "AKIA_SECRET",
                secretAccessKey: "SUPER_SECRET_S3_KEY",
              },
              space: "sp",
            },
          } as unknown as Settings,
          transport: { protocol: "mem", relays: [] },
        }) as unknown as EngineState,
      getSettings: () => ({ online: true, nick: "SafeNick" }) as Settings,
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
    };

    const manager = new CompanionPeerManager(stubHost);
    const peer = createIdentity();
    await manager.pair({ peerKey: `${peer.pubKeyZ32}:Pi` });

    // Wallet & Mainnet policy refusals
    expect(
      manager.recordDelta(
        { scope: "chat:alicechat123", itemId: "m1", revision: 1, kind: "chat.message", timestamp: 100, payload: { text: "hi" } },
        { kind: "wallet.spend", network: "mainnet", explicitOwnerConfirm: true },
      ),
    ).toMatchObject({ ok: false, error: "walletMainnetForbidden" });

    expect(
      manager.recordDelta(
        { scope: "chat:alicechat123", itemId: "m1", revision: 1, kind: "chat.message", timestamp: 100, payload: { text: "hi" } },
        { kind: "wallet.key-sync", network: "testnet" },
      ),
    ).toMatchObject({ ok: false, error: "walletMainnetForbidden" });

    // Ecash token, xprv, nsec, wallet settings, and secret material refusals
    expect(
      manager.recordDelta({
        scope: "chat:alicechat123",
        itemId: "ecash1",
        revision: 1,
        kind: "chat.message",
        timestamp: 100,
        payload: { text: `cashuA${"Q".repeat(32)}` },
      }),
    ).toEqual({ ok: false, error: "walletMainnetForbidden" });

    expect(
      manager.recordDelta({
        scope: "settings",
        itemId: "walletSeed",
        revision: 1,
        kind: "setting.set",
        timestamp: 100,
        payload: { value: "abandon abandon abandon" },
      }),
    ).toEqual({ ok: false, error: "walletMainnetForbidden" });

    expect(
      manager.recordDelta({
        scope: "chat:alicechat123",
        itemId: "ratchet1",
        revision: 1,
        kind: "chat.message",
        timestamp: 100,
        payload: { ratchetState: "raw-chain-key" },
      }),
    ).toEqual({ ok: false, error: "secretMaterialForbidden" });

    await expect(manager.syncNow({ scopes: ["wallet:mainnet"] })).rejects.toThrow(/walletMainnetForbidden/);
    await expect(manager.markRead({ scope: "cashu:proofs", upToTimestamp: 500 })).rejects.toThrow(/walletMainnetForbidden/);

    // Verify seeded state never captured S3 credentials, mints, inviteCode, or wakeToken.
    await manager.flushSave();
    const dumped = JSON.stringify(await storedCompanionRows());
    expect(dumped).not.toContain("SUPER_SECRET_S3_KEY");
    expect(dumped).not.toContain("AKIA_SECRET");
    expect(dumped).not.toContain("ghostly1secretinvite");
    expect(dumped).not.toContain("secretwaketoken");
    expect(dumped).not.toContain("mint.example");

    await manager.stop();
  });
});

describe("GhostlyNode <-> Headless CLI Companion E2E catch-up, convergence, and revocation", { timeout: 30_000 }, () => {
  let profileSeq = 100;
  const activeNodes: GhostlyNode[] = [];
  const activeSims: HeadlessCompanionSim[] = [];

  beforeEach(() => {
    setDatabaseName(`companion-e2e-${++profileSeq}`);
  });

  afterEach(async () => {
    await Promise.all(activeSims.splice(0).map((s) => s.stop()));
    await Promise.all(activeNodes.splice(0).map((n) => n.shutdown()));
    await clearProfileStores();
  });

  it("catches up 100% of offline 1:1 & group messages, edits, tombstones, reactions, pins, contacts, safe settings, and read cursors without handoff blackouts", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-chat-1";
    const storedChat: StoredLink = {
      id: chatId,
      profile: "paired-chat/1",
      seedB64: createIdentity().seedB64,
      peerPubKeyZ32: alice.pubKeyZ32,
      pairedPeerKey: alice.pubKeyZ32,
      encKeyB64: toBase64Url(randomBytes(32)),
      createdAt: 1_000,
      label: "Alice",
      peerNick: "Alice",
      // My highest reaction number here, as this device keeps it: my other device's reaction synced below passes it.
      reactionsLast: 5_000,
    };
    await db.putLink(storedChat);

    // Pre-populate a message that existed before going offline so companion can delete it while primary sleeps!
    await db.putMessage({
      id: "peer_before_sleep",
      wireId: "before_sleep",
      linkId: chatId,
      sender: "peer",
      text: "Delete me while desktop sleeps",
      timestamp: 1_500,
      via: "datalink",
    });

    const onDeviceGate = vi.fn();
    const messageChanges: { linkId: string; ids: string[]; deleted: string[] }[] = [];
    const node = new GhostlyNode(
      {
        onState: () => {},
        onMessages: () => {},
        onMessageChanges: (linkId, ch) => {
          messageChanges.push({ linkId, ids: ch.messages.map((m) => m.id), deleted: ch.deleted });
        },
        onCallSignal: () => {},
        onAttention: () => {},
        onDeviceGate,
      },
      {
        automaticWallets: false,
        singleDevice: true,
        transport: pkarr.transport(),
        pollIntervals: FAST_POLL,
        nativeTransports: {
          "iroh/1": async (seedB64) => native.endpoint("iroh/1", `desktop-${seedB64.slice(0, 8)}`),
          "hyperdht/1": async (seedB64) => native.endpoint("hyperdht/1", `desktop-dht-${seedB64.slice(0, 8)}`),
        },
      },
    );
    activeNodes.push(node);
    await node.start();

    // Create a group on the primary node as well!
    const createdGroup = await node.createGroup({ name: "Ops Crew" });
    const groupId = createdGroup.groupId;

    // Generate companion credentials and pair both sides!
    const d = newDeviceSetSecret();
    const companionSigner = seedSigner(randomBytes(32));
    const pairedStatus = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(companionSigner.publicKey)}:Home Pi`,
      deviceSetSecret: toBase64Url(d),
      showSecret: true,
    });
    const appPublicKey = fromBase64Url(pairedStatus.deviceKey!);

    const companion = startHeadlessCompanionPeer({
      pkarr,
      native,
      name: "home-pi",
      deviceSetSecret: d,
      companionSigner,
      clientPublicKey: appPublicKey,
      clientName: "Desktop",
    });
    activeSims.push(companion);

    // Wait for initial live companion connection & baseline sync - with ZERO Active/Standby handoff gate!
    await vi.waitFor(
      async () => {
        const st = await node.companionStatus();
        expect(st.companions[0]?.connected).toBe(true);
      },
      { timeout: 10_000, interval: 40 },
    );
    expect(onDeviceGate).not.toHaveBeenCalled();

    const initialSync = await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(initialSync.syncedDevices).toBe(1);
    expect(companion.engine.getScopeSnapshot("contacts")).toHaveLength(1);

    // --- PRIMARY GOES OFFLINE ---
    await node.updateSettings({ settings: { online: false } });
    await vi.waitFor(
      async () => {
        const st = await node.companionStatus();
        expect(st.running).toBe(false);
        expect(st.companions[0]?.connected).toBe(false);
      },
      { timeout: 5_000, interval: 30 },
    );
    await new Promise((r) => setTimeout(r, 40));

    // --- WHILE PRIMARY IS OFFLINE, 24/7 COMPANION RECEIVES 1:1 & GROUP TRAFFIC, EDITS, DELETES, REACTIONS, PINS, READS ---
    const chatScope = `chat:${chatId}` as const;
    const groupScope = `group:${groupId}` as const;

    // 1) Alice sends two new 1:1 messages while primary is offline
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_off_1",
        revision: 1,
        kind: "chat.message",
        timestamp: 2_000,
        payload: { id: "peer_off_1", from: "peer", text: "Offline ping 1 from Alice", timestamp: 2_000, nick: "Alice" },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_off_2",
        revision: 1,
        kind: "chat.message",
        timestamp: 2_100,
        payload: { id: "peer_off_2", from: "peer", text: "Typo before edit", timestamp: 2_100, replyToId: "peer_off_1" },
      }).ok,
    ).toBe(true);

    // 2) Alice edits `peer_off_2` BEFORE primary comes back online (compacting rev 1 in companion's log!)
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_off_2",
        revision: 2,
        kind: "chat.edit",
        timestamp: 2_200,
        payload: { id: "peer_off_2", from: "peer", text: "Corrected offline message 2", edits: 1, timestamp: 2_100, replyToId: "peer_off_1" },
      }).ok,
    ).toBe(true);

    // 3) `peer_before_sleep` is deleted while primary is offline!
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_before_sleep",
        revision: 2,
        kind: "chat.delete",
        timestamp: 2_300,
        deleted: true,
        payload: { id: "peer_before_sleep" },
      }).ok,
    ).toBe(true);

    // 4) Reaction + Pin + Read cursor in 1:1 chat
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "rx:peer_off_1:peer",
        revision: 1,
        kind: "chat.reaction",
        timestamp: 2_350,
        payload: { messageId: "peer_off_1", by: "peer", emoji: "🔥" },
      }).ok,
    ).toBe(true);

    // A reaction of mine my other device made, numbered past what this device keeps.
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "rx:peer_off_1:me",
        revision: 7_000,
        kind: "chat.reaction",
        timestamp: 2_355,
        payload: { messageId: "peer_off_1", by: "me", emoji: "👍" },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "pin",
        revision: 1,
        kind: "chat.pin",
        timestamp: 2_360,
        payload: { messageId: "peer_off_1", ref: "off_1", by: "peer" },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "read-state",
        revision: 1,
        kind: "chat.read",
        timestamp: 2_400,
        payload: { upToTimestamp: 2_200, messageId: "peer_off_2" },
      }).ok,
    ).toBe(true);

    // 5) Group messages + group edit + group delete + group reaction + group read while primary is offline
    const bobKey = createIdentity().pubKeyZ32;
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_off_1",
        revision: 1,
        kind: "group.message",
        timestamp: 3_000,
        payload: { id: "gm_off_1", from: "peer", text: "Group alert draft", timestamp: 3_000, member: bobKey, nick: "Bob" },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_off_1",
        revision: 2,
        kind: "group.edit",
        timestamp: 3_100,
        payload: { id: "gm_off_1", from: "peer", text: "Group alert v2 (edited offline)", edits: 1, timestamp: 3_000, member: bobKey, nick: "Bob" },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_off_deleted",
        revision: 1,
        kind: "group.message",
        timestamp: 3_150,
        payload: { id: "gm_off_deleted", from: "peer", text: "Ephemeral", timestamp: 3_150, member: bobKey },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_off_deleted",
        revision: 2,
        kind: "group.delete",
        timestamp: 3_200,
        deleted: true,
        payload: { id: "gm_off_deleted" },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "rx:gm_off_1:me",
        revision: 1,
        kind: "group.reaction",
        timestamp: 3_250,
        payload: { messageId: "gm_off_1", by: "me", emoji: "✅" },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "read-state",
        revision: 1,
        kind: "group.read",
        timestamp: 3_300,
        payload: { upToTimestamp: 3_100, messageId: "gm_off_1" },
      }).ok,
    ).toBe(true);

    // 6) Contact rename + safe setting update on companion
    expect(
      companion.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${chatId}`,
        revision: 5,
        kind: "contact.upsert",
        timestamp: 3_400,
        payload: { chat: chatId, peer: alice.pubKeyZ32, label: "Alice (Synced)", peerName: "Alice W", verified: true },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: "settings",
        itemId: "nick",
        revision: 5,
        kind: "setting.set",
        timestamp: 3_450,
        payload: { key: "nick", value: "Captain Sync" },
      }).ok,
    ).toBe(true);

    // --- PRIMARY RECONNECTS AND CATCHES UP 100% ---
    // Simulate a slow IDB contact write during catch-up while a state emission fires mid-batch and an ack arrives early:
    // syncCompanionNow must wait for inbound materialization to finish and never clobber incoming settings.nick.
    const origPatchLink = node.storage.patchLink.bind(node.storage);
    const slowPatchLink = vi.spyOn(node.storage, "patchLink").mockImplementation(async (lId, patch) => {
      const res = await origPatchLink(lId, patch);
      await new Promise((r) => setTimeout(r, 25));
      return res;
    });
    const catchUpStartedAt = Date.now();
    await node.updateSettings({ settings: { online: true } });
    const getStateSpy = vi.spyOn(node, "getState");
    const holdsSpy = vi.spyOn(node.groups, "holds");
    const catchUp = await node.syncCompanionNow({ timeoutSeconds: 10 });
    slowPatchLink.mockRestore();
    expect(holdsSpy).toHaveBeenCalledWith(groupId);
    expect(getStateSpy).not.toHaveBeenCalled();
    getStateSpy.mockRestore();
    holdsSpy.mockRestore();
    expect(catchUp.syncedDevices).toBe(1);
    expect(onDeviceGate).not.toHaveBeenCalled();

    // Verify 1:1 chat messages, edits, tombstone deletion, reactions, reply quote, and pin!
    const chatMessages = await node.getMessages(chatId);
    expect(chatMessages.map((m) => m.id)).toEqual(["peer_off_1", "peer_off_2"]);
    expect(chatMessages[0]?.text).toBe("Offline ping 1 from Alice");
    expect(chatMessages[0]?.reactions?.peer?.e).toBe("🔥");
    // Mine from the other device: this device's next reaction in the chat goes past it, in this run and the next.
    expect(chatMessages[0]?.reactions?.me).toMatchObject({ e: "👍", n: 7_000 });
    expect((await db.getLinks()).find((l) => l.id === chatId)?.reactionsLast).toBe(7_000);
    expect(chatMessages[1]?.text).toBe("Corrected offline message 2");
    expect(chatMessages[1]?.edit?.seq).toBe(1);
    expect(chatMessages[1]?.replyTo?.messageId).toBe("peer_off_1");
    expect(node.deletedIdsOf(chatId)).toContain("peer_before_sleep");

    // Verify group messages, offline edit, tombstone deletion, and reaction!
    const groupMessages = (await node.getMessages(`group:${groupId}`)).filter((m) => !m.event);
    expect(groupMessages.map((m) => m.id)).toEqual(["gm_off_1"]);
    expect(groupMessages[0]?.text).toBe("Group alert v2 (edited offline)");
    expect(groupMessages[0]?.edit?.seq).toBe(1);
    expect(groupMessages[0]?.reactions?.me?.e).toBe("✅");

    // Verify contact label, pin, safe setting, group arrival mark (`came`), and read cursors!
    const stateAfter = node.getState();
    const groupViewAfter = stateAfter.groups.find((g) => g.id === groupId);
    expect(groupViewAfter?.lastPeerMessageAt).toBeGreaterThanOrEqual(catchUpStartedAt);
    // A message writes the group's small row (`GroupLive.came`, `engine/groupRows.ts`), not its record: the next start reads it there.
    const storedCame = (await db.getGroupLive()).get(groupId)?.came ?? (await db.getGroups()).find((g) => g.id === groupId)?.came;
    expect(storedCame?.peer).toBeGreaterThanOrEqual(catchUpStartedAt);
    const aliceView = stateAfter.links.find((l) => l.id === chatId);
    expect(aliceView?.label).toBe("Alice (Synced)");
    expect(aliceView?.pin?.id).toBe("off_1");
    expect(stateAfter.settings.nick).toBe("Captain Sync");
    expect(catchUp.readCursors[chatScope]).toEqual({ upToTimestamp: 2_200, messageId: "peer_off_2" });
    expect(catchUp.readCursors[groupScope]).toEqual({ upToTimestamp: 3_100, messageId: "gm_off_1" });
    expect(stateAfter.companion?.readCursors?.[chatScope]).toEqual({ upToTimestamp: 2_200, messageId: "peer_off_2" });
    expect(stateAfter.companion?.readCursors?.[groupScope]?.upToTimestamp).toBeGreaterThanOrEqual(
      groupViewAfter!.lastPeerMessageAt!,
    );
    expect(messageChanges.some((c) => c.linkId === chatId && c.ids.includes("peer_off_2"))).toBe(true);

    // --- LATE GROUP PEER MESSAGE WITH EARLIER WRITTEN TIMESTAMP STAYS UNREAD ---
    // A slow/offline member's group message written at 3_050 (< sibling cursor 3_100) arrives AFTER catch-up.
    await new Promise((r) => setTimeout(r, 5));
    const resolveReadSpy = vi.spyOn(node.groups, "effectiveReadCursorAt");
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_late_2",
        revision: 1,
        kind: "group.message",
        timestamp: 3_050,
        payload: { id: "gm_late_2", from: "peer", text: "Late held group message", timestamp: 3_050, member: bobKey, nick: "Bob" },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: "settings",
        itemId: "nick",
        revision: 6,
        kind: "setting.set",
        timestamp: 3_500,
        payload: { key: "nick", value: "Captain Sync II" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await vi.waitFor(
      () => {
        expect(node.getState().settings.nick).toBe("Captain Sync II");
      },
      { timeout: 5_000, interval: 30 },
    );
    // Unchanged group.read cursors are NOT re-resolved on subsequent batches, and the late group message stays unread.
    expect(resolveReadSpy).not.toHaveBeenCalled();
    resolveReadSpy.mockRestore();
    const stateAfterLateGroup = node.getState();
    const groupAfterLate = stateAfterLateGroup.groups.find((g) => g.id === groupId)!;
    expect(groupAfterLate.lastPeerMessageAt!).toBeGreaterThan(
      stateAfterLateGroup.companion!.readCursors![groupScope]!.upToTimestamp,
    );

    // Even if sibling advances upToTimestamp (3_120 > 3_050) while still pointing at gm_off_1 (not gm_late_2),
    // arrival-time lastPeerMessageAt is NOT covered because messageId does not match the newest peer message.
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "read-state",
        revision: 2,
        kind: "group.read",
        timestamp: 3_550,
        payload: { upToTimestamp: 3_120, messageId: "gm_off_1" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await vi.waitFor(
      async () => {
        expect((await node.companionStatus()).readCursors[groupScope]?.upToTimestamp).toBe(3_120);
      },
      { timeout: 5_000, interval: 30 },
    );
    const stateStillUnread = node.getState();
    expect(stateStillUnread.groups.find((g) => g.id === groupId)!.lastPeerMessageAt!).toBeGreaterThan(
      stateStillUnread.companion!.readCursors![groupScope]!.upToTimestamp,
    );

    // Local companionMarkRead records outbound read state without echoing it into EngineState.companion.readCursors.
    await node.companionMarkRead({ scope: chatScope, upToTimestamp: 9_000, messageId: "peer_off_2" });
    expect((await node.companionStatus()).readCursors[chatScope]).toEqual({
      upToTimestamp: 9_000,
      messageId: "peer_off_2",
    });
    expect(node.getState().companion?.readCursors?.[chatScope]).toEqual({
      upToTimestamp: 2_200,
      messageId: "peer_off_2",
    });

    // --- LIVE BIDIRECTIONAL CONVERGENCE & DETERMINISTIC CONFLICT RESOLUTION ---
    // Send a live message on Primary -> streams automatically to Companion!
    const sent = await node.sendMessage({ linkId: chatId, text: "Live reply from Desktop" });
    expect(sent.messageId).toBeTruthy();

    await vi.waitFor(
      () => {
        const item = companion.engine.getItem(chatScope, sent.messageId!);
        expect(item?.payload.text).toBe("Live reply from Desktop");
      },
      { timeout: 5_000, interval: 30 },
    );

    // Edit that message on Primary WHILE an inbound batch for another scope is materializing asynchronously on IndexedDB:
    // local outbound edits must NEVER be dropped when overlapping with inbound materialization!
    const origGetMessage = node.storage.getMessage.bind(node.storage);
    const slowGroupRead = vi.spyOn(node.storage, "getMessage").mockImplementation(async (lId, mId) => {
      if (lId === `group:${groupId}` && mId === "gm_concurrent_in") {
        await new Promise((r) => setTimeout(r, 35));
      }
      return origGetMessage(lId, mId);
    });
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_concurrent_in",
        revision: 1,
        kind: "group.message",
        timestamp: 3_600,
        payload: { id: "gm_concurrent_in", from: "peer", text: "Inbound during local edit", timestamp: 3_600, member: bobKey, nick: "Bob" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await new Promise((r) => setTimeout(r, 10));
    const edited = await node.editMessage({ linkId: chatId, messageId: sent.messageId!, text: "Live reply edited on Desktop" });
    expect(edited.error).toBeNull();
    slowGroupRead.mockRestore();
    await vi.waitFor(
      () => {
        const item = companion.engine.getItem(chatScope, sent.messageId!);
        expect(item?.payload.text).toBe("Live reply edited on Desktop");
      },
      { timeout: 5_000, interval: 30 },
    );

    // Delete that message on Primary -> tombstone converges to Companion!
    await node.removeMessage({ linkId: chatId, messageId: sent.messageId! });
    await vi.waitFor(
      () => {
        expect(companion.engine.getItem(chatScope, sent.messageId!)).toBeUndefined();
      },
      { timeout: 5_000, interval: 30 },
    );

    // --- INSTANT REVOCATION ---
    const afterRevoke = await node.revokeCompanion({ device: companion.deviceId, rotateSecret: true });
    expect(afterRevoke.companions).toEqual([]);

    // Companion tries to push a post-revocation message -> Primary strictly rejects it!
    companion.engine.appendDelta({
      scope: chatScope,
      itemId: "peer_after_revoke",
      revision: 1,
      kind: "chat.message",
      timestamp: 9_000,
      payload: { id: "peer_after_revoke", from: "peer", text: "Should never arrive", timestamp: 9_000 },
    });
    companion.pushToClient();
    await new Promise((r) => setTimeout(r, 200));

    const finalMessages = await node.getMessages(chatId);
    expect(finalMessages.map((m) => m.id)).not.toContain("peer_after_revoke");
    await expect(node.syncCompanionNow({ device: companion.deviceId })).rejects.toThrow(/deviceRevoked/);
  });

  it("converges bidirectional concurrent offline edits and deletes deterministically across primary and companion", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-converge-1";
    const chatScope = `chat:${chatId}` as const;
    await db.putLink({
      id: chatId,
      profile: "paired-chat/1",
      seedB64: createIdentity().seedB64,
      peerPubKeyZ32: alice.pubKeyZ32,
      pairedPeerKey: alice.pubKeyZ32,
      encKeyB64: toBase64Url(randomBytes(32)),
      createdAt: 1_000,
      label: "Alice",
    });

    const node = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {}, onDeviceGate: () => {} },
      {
        automaticWallets: false,
        singleDevice: true,
        transport: pkarr.transport(),
        pollIntervals: FAST_POLL,
        nativeTransports: {
          "iroh/1": async (seedB64) => native.endpoint("iroh/1", `conv-${seedB64.slice(0, 8)}`),
        },
      },
    );
    activeNodes.push(node);
    await node.start();

    const mEdit = await node.sendMessage({ linkId: chatId, text: "Initial text" });
    const mDeleteWins = await node.sendMessage({ linkId: chatId, text: "Will be deleted at same rev" });

    const d = newDeviceSetSecret();
    const companionSigner = seedSigner(randomBytes(32));
    const pairedStatus = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(companionSigner.publicKey)}:Pi-Converge`,
      deviceSetSecret: toBase64Url(d),
    });

    const companion = startHeadlessCompanionPeer({
      pkarr,
      native,
      name: "pi-converge",
      deviceSetSecret: d,
      companionSigner,
      clientPublicKey: fromBase64Url(pairedStatus.deviceKey!),
      clientName: "Desktop",
    });
    activeSims.push(companion);

    await vi.waitFor(
      async () => expect((await node.companionStatus()).companions[0]?.connected).toBe(true),
      { timeout: 10_000, interval: 40 },
    );
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Partition primary and companion!
    await node.updateSettings({ settings: { online: false } });
    await vi.waitFor(
      async () => expect((await node.companionStatus()).companions[0]?.connected).toBe(false),
      { timeout: 5_000, interval: 30 },
    );
    await new Promise((r) => setTimeout(r, 40));

    // Primary edits `mEdit` once (rev 2) and deletes `mDeleteWins` (rev 2) while offline.
    await node.editMessage({ linkId: chatId, messageId: mEdit.messageId!, text: "Desktop edit rev 2" });
    await node.removeMessage({ linkId: chatId, messageId: mDeleteWins.messageId! });

    // Companion concurrently edits `mEdit` twice (rev 3 - higher revision wins!) and edits `mDeleteWins` at rev 2
    // with an equal/earlier timestamp so the tombstone deterministically wins!
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: mEdit.messageId!,
        revision: 3,
        kind: "chat.edit",
        timestamp: Date.now() + 5_000,
        payload: {
          id: mEdit.messageId!,
          from: "me",
          text: "Companion edit rev 3 wins",
          edits: 2,
          timestamp: Date.now(),
        },
      }).ok,
    ).toBe(true);

    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: mDeleteWins.messageId!,
        revision: 2,
        kind: "chat.edit",
        timestamp: 1_000,
        payload: {
          id: mDeleteWins.messageId!,
          from: "me",
          text: "Companion stale edit rev 2",
          edits: 1,
          timestamp: 1_000,
        },
      }).ok,
    ).toBe(true);

    // Reconnect and sync both directions!
    await node.updateSettings({ settings: { online: true } });
    const res = await node.syncCompanionNow({ timeoutSeconds: 10 });
    expect(res.syncedDevices).toBe(1);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Both primary storage and companion engine converge identically!
    const msgs = await node.getMessages(chatId);
    expect(msgs.map((m) => m.id)).toEqual([mEdit.messageId]);
    expect(msgs[0]?.text).toBe("Companion edit rev 3 wins");
    expect(node.deletedIdsOf(chatId)).toContain(mDeleteWins.messageId!);
    expect(companion.engine.getItem(chatScope, mEdit.messageId!)?.payload.text).toBe("Companion edit rev 3 wins");
    expect(companion.engine.getItem(chatScope, mDeleteWins.messageId!)).toBeUndefined();
  });

  it("never resurrects removed 1:1 chats or left/forgotten groups on bidirectional catch-up, purges companion scopes, and guards tampered stores", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-purge-1";
    const chatScope = `chat:${chatId}` as const;
    await db.putLink({
      id: chatId,
      profile: "paired-chat/1",
      seedB64: createIdentity().seedB64,
      peerPubKeyZ32: alice.pubKeyZ32,
      pairedPeerKey: alice.pubKeyZ32,
      encKeyB64: toBase64Url(randomBytes(32)),
      createdAt: 1_000,
      label: "Alice Secret",
    });

    const node = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {}, onDeviceGate: () => {} },
      {
        automaticWallets: false,
        singleDevice: true,
        transport: pkarr.transport(),
        pollIntervals: FAST_POLL,
        nativeTransports: {
          "iroh/1": async (seedB64) => native.endpoint("iroh/1", `purge-${seedB64.slice(0, 8)}`),
        },
      },
    );
    activeNodes.push(node);
    await node.start();

    await node.sendMessage({ linkId: chatId, text: "PRIVATE_CHAT_MSG" });
    const groupRes = await node.createGroup({ name: "Secret Ops" });
    const groupId = groupRes.groupId;
    const groupScope = `group:${groupId}` as const;
    await node.sendGroupMessage({ groupId, text: "PRIVATE_GROUP_MSG" });

    const d = newDeviceSetSecret();
    const companionSigner = seedSigner(randomBytes(32));
    const pairedStatus = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(companionSigner.publicKey)}:Pi-Purge`,
      deviceSetSecret: toBase64Url(d),
    });

    const companion = startHeadlessCompanionPeer({
      pkarr,
      native,
      name: "pi-purge",
      deviceSetSecret: d,
      companionSigner,
      clientPublicKey: fromBase64Url(pairedStatus.deviceKey!),
      clientName: "Desktop",
    });
    activeSims.push(companion);

    await vi.waitFor(
      async () => expect((await node.companionStatus()).companions[0]?.connected).toBe(true),
      { timeout: 10_000, interval: 40 },
    );
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Confirm both secret messages reached the companion before removal.
    expect(JSON.stringify(companion.engine.getScopeSnapshot(chatScope))).toContain("PRIVATE_CHAT_MSG");
    expect(JSON.stringify(companion.engine.getScopeSnapshot(groupScope))).toContain("PRIVATE_GROUP_MSG");

    // Take primary offline so companion still holds the old chat + group AND receives new traffic for them!
    await node.updateSettings({ settings: { online: false } });
    await vi.waitFor(
      async () => expect((await node.companionStatus()).companions[0]?.connected).toBe(false),
      { timeout: 5_000, interval: 30 },
    );
    await new Promise((r) => setTimeout(r, 40));

    // User removes the 1:1 chat and leaves/forgets the group on the primary app.
    await node.removeLink({ linkId: chatId });
    await node.leaveGroup({ groupId });
    expect(node.getState().links).toEqual([]);
    expect(node.getState().groups).toEqual([]);

    // Meanwhile, the 24/7 companion buffers more messages in both scopes before hearing about the removals!
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_resurrect_chat",
        revision: 1,
        kind: "chat.message",
        timestamp: Date.now() + 2_000,
        payload: { id: "peer_resurrect_chat", from: "peer", text: "RESURRECT_ATTEMPT_CHAT", timestamp: Date.now() + 2_000 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_resurrect_group",
        revision: 1,
        kind: "group.message",
        timestamp: Date.now() + 2_100,
        payload: { id: "gm_resurrect_group", from: "peer", text: "RESURRECT_ATTEMPT_GROUP", timestamp: Date.now() + 2_100 },
      }).ok,
    ).toBe(true);

    // Primary reconnects and syncs in both directions!
    await node.updateSettings({ settings: { online: true } });
    const synced = await node.syncCompanionNow({ timeoutSeconds: 10 });
    expect(synced.syncedDevices).toBe(1);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // 1) Neither the removed chat, its messages, nor the left/forgotten group is resurrected on primary!
    expect(node.getState().links).toEqual([]);
    expect(node.getState().groups).toEqual([]);
    expect(await db.getMessages(chatId)).toEqual([]);
    expect(await db.getMessages(`group:${groupId}`)).toEqual([]);

    // 2) Companion peer ALSO purged both scopes upon receiving the removal tombstones!
    expect(companion.engine.getScopeSnapshot(chatScope)).toEqual([]);
    expect(companion.engine.getScopeSnapshot(groupScope)).toEqual([]);
    expect(companion.engine.isScopeDropped(chatScope)).toBe(true);
    expect(companion.engine.isScopeDropped(groupScope)).toBe(true);

    // 2b) Sibling that still holds the removed chat locally re-upserts `contacts` at a higher revision and pushes
    // a new message: primary MUST keep `chatScope` dropped and never store the message in its snapshot at rest!
    companion.engine.undropScope(chatScope);
    const contactRev = companion.engine.getItemRevision("contacts", `contact:${chatId}`);
    expect(
      companion.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${chatId}`,
        revision: contactRev + 1,
        kind: "contact.upsert",
        timestamp: Date.now() + 3_000,
        payload: { chat: chatId, peer: alice.pubKeyZ32, label: "Alice Still On Sibling", verified: true },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_sibling_leak",
        revision: 1,
        kind: "chat.message",
        timestamp: Date.now() + 3_100,
        payload: { id: "peer_sibling_leak", from: "peer", text: "SIBLING_LEAK_ATTEMPT", timestamp: Date.now() + 3_100 },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    const afterSiblingUpsert = await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(afterSiblingUpsert.scopeCounts[chatScope]).toBeUndefined();

    // 3) Shut down primary and verify persisted companion snapshot purged all chat/group text at rest.
    await companion.stop();
    activeSims.length = 0;
    await node.shutdown();
    activeNodes.length = 0;

    const stored = await storedCompanionRows();
    const dumped = JSON.stringify(stored);
    expect(dumped).not.toContain("PRIVATE_CHAT_MSG");
    expect(dumped).not.toContain("PRIVATE_GROUP_MSG");
    expect(dumped).not.toContain("RESURRECT_ATTEMPT_CHAT");
    expect(dumped).not.toContain("RESURRECT_ATTEMPT_GROUP");
    expect(dumped).not.toContain("SIBLING_LEAK_ATTEMPT");
    const head = stored.meta.engine as { droppedScopes?: string[] };
    expect(head.droppedScopes).toEqual(expect.arrayContaining([chatScope, groupScope]));
    // A purged scope keeps no log at rest (at most the revision floors, as the single record kept them).
    for (const row of stored.rows as { scope?: string; engine?: unknown }[]) {
      if (row.scope === chatScope || row.scope === groupScope) expect(row.engine).toBeUndefined();
    }

    // 4) Tamper with stored snapshot (`wallet:mainnet`), as the single record an earlier version kept: profile starts
    // cleanly, surfaces `walletMainnetForbidden` on `companionStatus`, and refuses `pairCompanion` without overwriting
    // the stored credentials!
    const { engine: engineHead, scopes: savedScopes, saveId: _saveId, ...rest } = stored.meta as Record<string, unknown> & {
      engine: Record<string, unknown>;
      scopes: string[];
    };
    const scopeRows = stored.rows.filter((row): row is { scope: string; engine?: unknown } => (row as { scope?: unknown }).scope !== undefined);
    expect(scopeRows.map((row) => row.scope).sort()).toEqual([...savedScopes].sort());
    const rawStored = {
      ...rest,
      revisions: {},
      snapshot: {
        ...engineHead,
        scopes: {
          ...Object.fromEntries(scopeRows.filter((row) => row.engine).map((row) => [row.scope, row.engine])),
          "wallet:mainnet": { headSeq: 1, minRetainedSeq: 1, log: [] },
        },
      },
    };
    const rw = await store(STORES.settings, "readwrite");
    await committed(rw.put(rawStored, COMPANION_SYNC_STORE_KEY));

    const node2 = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {}, onDeviceGate: () => {} },
      {
        automaticWallets: false,
        singleDevice: true,
        offline: true,
        transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "mem", relays: [] }) },
      },
    );
    activeNodes.push(node2);
    await expect(node2.start()).resolves.toBeUndefined();

    const badStatus = await node2.companionStatus();
    expect(badStatus.enabled).toBe(false);
    expect(badStatus.error).toBe("walletMainnetForbidden");
    await expect(node2.pairCompanion({ peerKey: `${createIdentity().pubKeyZ32}:Other` })).rejects.toThrow(
      /walletMainnetForbidden/,
    );
  });

  it("enforces peer-key match on verified contacts, bounds read cursors, isolates batch errors, materializes late chats, sanitizes CLI quotes, rotates secrets on revoke, guards role switches, and honors enableAppCompanion=false", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    // 1) enableAppCompanion: false skips companion startup and refuses all 6 app-side companion methods.
    const cliLikeNode = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {}, onDeviceGate: () => {} },
      {
        automaticWallets: false,
        singleDevice: true,
        offline: true,
        enableAppCompanion: false,
        transport: pkarr.transport(),
      },
    );
    activeNodes.push(cliLikeNode);
    await cliLikeNode.start();
    expect(cliLikeNode.getState().companion).toBeUndefined();
    await expect(cliLikeNode.companionStatus()).rejects.toThrow("Use ghostly companion on the CLI");
    await expect(cliLikeNode.pairCompanion({})).rejects.toThrow("Use ghostly companion on the CLI");
    await expect(cliLikeNode.revokeCompanion({ device: "x" })).rejects.toThrow("Use ghostly companion on the CLI");
    await expect(cliLikeNode.companionSetEnabled({ enabled: true })).rejects.toThrow("Use ghostly companion on the CLI");
    await expect(cliLikeNode.syncCompanionNow()).rejects.toThrow("Use ghostly companion on the CLI");
    await expect(cliLikeNode.companionMarkRead({ scope: "chat:a", upToTimestamp: 1 })).rejects.toThrow(
      "Use ghostly companion on the CLI",
    );
    await cliLikeNode.shutdown();

    // 2) Boot primary App node with a paired 1:1 link to Bob.
    const bob = createIdentity();
    const mallory = createIdentity();
    const chatId = "bob-sec-1";
    const chatScope = `chat:${chatId}` as const;
    await db.putLink({
      id: chatId,
      profile: "paired-chat/1",
      seedB64: createIdentity().seedB64,
      peerPubKeyZ32: bob.pubKeyZ32,
      pairedPeerKey: bob.pubKeyZ32,
      peerTrust: { version: 1 },
      encKeyB64: toBase64Url(randomBytes(32)),
      createdAt: 1_000,
      label: "Bob",
      hasChat: true,
    });

    const node = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {}, onDeviceGate: () => {} },
      {
        automaticWallets: false,
        singleDevice: true,
        transport: pkarr.transport(),
        pollIntervals: FAST_POLL,
        nativeTransports: {
          "iroh/1": async (seedB64) => native.endpoint("iroh/1", `sec-${seedB64.slice(0, 8)}`),
        },
      },
    );
    activeNodes.push(node);
    await node.start();

    // 3) Shell-injection sanitization on cliEnrollCommand.
    await node.updateSettings({ settings: { nick: "a$(id)b`whoami`;\"rm\"'x" } });
    const d = newDeviceSetSecret();
    const piOneSigner = seedSigner(randomBytes(32));
    const piTwoSigner = seedSigner(randomBytes(32));
    const initialPair = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(piOneSigner.publicKey)}:Pi-One`,
      deviceSetSecret: toBase64Url(d),
      showSecret: true,
    });
    await node.pairCompanion({
      peerKey: `companion:${toBase64Url(piTwoSigner.publicKey)}:Pi-Two`,
      showSecret: true,
    });
    const statusWithTwo = await node.companionStatus({ showSecret: true });
    const initialSecretB64 = statusWithTwo.deviceSetSecret;
    expect(statusWithTwo.cliEnrollCommand).toMatch(/^ghostly companion on --device 'client:[^']+:[A-Za-z0-9 ._-]+'$/);
    expect(statusWithTwo.cliEnrollCommand).not.toMatch(/[$()`;"]/);

    // Pair Pi-One headlessly with both Pi-One and Pi-Two in the active roster.
    const piTwoId = deviceKeyZ32(piTwoSigner.publicKey);
    const piOne = startHeadlessCompanionPeer({
      pkarr,
      native,
      name: "pi-one",
      deviceSetSecret: d,
      companionSigner: piOneSigner,
      clientPublicKey: fromBase64Url(initialPair.deviceKey!),
      clientName: "Desktop",
    });
    activeSims.push(piOne);
    piOne.roster.rotateDeviceSet(d, [
      { key: fromBase64Url(initialPair.deviceKey!), role: "client", name: "Desktop" },
      { key: piOneSigner.publicKey, role: "companion", name: "Pi-One" },
      { key: piTwoSigner.publicKey, role: "companion", name: "Pi-Two" },
    ]);

    await vi.waitFor(
      async () => {
        const s = await node.companionStatus();
        expect(s.companions.find((c) => c.deviceId === piOne.deviceId)?.connected).toBe(true);
      },
      { timeout: 10_000, interval: 40 },
    );

    // 4) Finding 1: verified: true with mismatched or missing peer key NEVER stamps peerTrust; matching peer key DOES.
    const curContactRev = piOne.engine.getItem("contacts", `contact:${chatId}`)?.revision ?? 1;
    expect(
      piOne.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${chatId}`,
        revision: curContactRev + 1,
        kind: "contact.upsert",
        timestamp: 2_000,
        payload: { chat: chatId, peer: mallory.pubKeyZ32, label: "Bob Spoof Attempt", verified: true },
      }).ok,
    ).toBe(true);
    piOne.pushToClient();
    await vi.waitFor(
      () => expect(node.getState().links.find((l) => l.id === chatId)?.label).toBe("Bob Spoof Attempt"),
      { timeout: 5_000, interval: 30 },
    );
    expect(node.getState().links.find((l) => l.id === chatId)?.peerVerified).toBe(false);
    expect((await db.getLinks()).find((l) => l.id === chatId)?.peerTrust?.verifiedKey).toBeUndefined();

    const nextContactRev = (piOne.engine.getItem("contacts", `contact:${chatId}`)?.revision ?? curContactRev + 1) + 2;
    expect(
      piOne.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${chatId}`,
        revision: nextContactRev,
        kind: "contact.verify",
        timestamp: Date.now() + 100,
        payload: { chat: chatId, peer: bob.pubKeyZ32, label: "Bob Verified", verified: true },
      }).ok,
    ).toBe(true);
    piOne.pushToClient();
    await vi.waitFor(
      () => expect(node.getState().links.find((l) => l.id === chatId)?.peerVerified).toBe(true),
      { timeout: 5_000, interval: 30 },
    );

    // 5) Finding 2: local markRead rejects non-safe/negative timestamps and clamps far-future timestamps; inbound 9e15 is clamped.
    await expect(node.companionMarkRead({ scope: chatScope, upToTimestamp: Number.NaN })).rejects.toThrow(
      /companion-invalidPayload/,
    );
    await expect(node.companionMarkRead({ scope: chatScope, upToTimestamp: Number.POSITIVE_INFINITY })).rejects.toThrow(
      /companion-invalidPayload/,
    );
    await expect(node.companionMarkRead({ scope: chatScope, upToTimestamp: -1 })).rejects.toThrow(
      /companion-invalidPayload/,
    );
    await node.companionMarkRead({ scope: chatScope, upToTimestamp: 9_000_000_000_000_000 });
    expect((await node.companionStatus()).readCursors[chatScope]!.upToTimestamp).toBeLessThanOrEqual(Date.now() + 65_000);

    const peerChatScope = `chat:${chatId}` as const;
    expect(
      piOne.engine.appendDelta({
        scope: peerChatScope,
        itemId: "read-state",
        revision: 50,
        kind: "chat.read",
        timestamp: 3_000,
        payload: { upToTimestamp: 9_000_000_000_000_000 },
      }).ok,
    ).toBe(true);
    piOne.pushToClient();
    await vi.waitFor(
      () => {
        const inboundTs = node.getState().companion?.readCursors?.[peerChatScope]?.upToTimestamp;
        expect(inboundTs).toBeDefined();
        expect(inboundTs!).toBeLessThanOrEqual(Date.now() + 65_000);
      },
      { timeout: 5_000, interval: 30 },
    );

    // 6) Finding 3a: items arriving for chat:<lateLinkId> BEFORE the chat exists locally are materialized once added!
    const carol = createIdentity();
    const lateMineSeed = createIdentity().seedB64;
    const lateLinkId = identityFromSeedB64(lateMineSeed).pubKeyZ32.slice(0, 16);
    const lateScope = `chat:${lateLinkId}` as const;
    expect(
      piOne.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${lateLinkId}`,
        revision: 1,
        kind: "contact.upsert",
        timestamp: 3_200,
        payload: { chat: lateLinkId, peer: carol.pubKeyZ32, label: "Carol Late", verified: false },
      }).ok,
    ).toBe(true);
    expect(
      piOne.engine.appendDelta({
        scope: lateScope,
        itemId: "peer_late_1",
        revision: 1,
        kind: "chat.message",
        timestamp: 3_300,
        payload: { id: "peer_late_1", from: "peer", text: "Arrived before local chat existed", timestamp: 3_300 },
      }).ok,
    ).toBe(true);
    piOne.pushToClient();
    await vi.waitFor(
      async () => expect((await node.companionStatus()).scopes[lateScope]).toBeGreaterThanOrEqual(1),
      { timeout: 5_000, interval: 30 },
    );
    expect(await node.getMessages(lateLinkId)).toEqual([]);

    await node.ensureLink({
      profile: "paired-chat/1",
      seedB64: lateMineSeed,
      peerPubKeyZ32: carol.pubKeyZ32,
      encKeyB64: toBase64Url(randomBytes(32)),
    });
    await vi.waitFor(
      async () => {
        const msgs = await node.getMessages(lateLinkId);
        expect(msgs.map((m) => m.text)).toContain("Arrived before local chat existed");
        expect(node.getState().links.find((l) => l.id === lateLinkId)?.label).toBe("Carol Late");
      },
      { timeout: 5_000, interval: 30 },
    );

    // 7) Finding 3b: a throwing item in a batch does not drop sibling items or stall syncNow().
    const origPutMessage = node.storage.putMessage.bind(node.storage);
    const throwOnceSpy = vi.spyOn(node.storage, "putMessage").mockImplementation(async (msg) => {
      if (msg.id === "peer_throw_bad") throw new Error("Simulated storage write failure");
      return origPutMessage(msg);
    });
    expect(
      piOne.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_throw_bad",
        revision: 1,
        kind: "chat.message",
        timestamp: 4_000,
        payload: { id: "peer_throw_bad", from: "peer", text: "Throws on write", timestamp: 4_000 },
      }).ok,
    ).toBe(true);
    expect(
      piOne.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_survives_batch",
        revision: 1,
        kind: "chat.message",
        timestamp: 4_100,
        payload: { id: "peer_survives_batch", from: "peer", text: "Sibling item survives", timestamp: 4_100 },
      }).ok,
    ).toBe(true);
    piOne.pushToClient();
    await vi.waitFor(
      async () => {
        const msgs = await node.getMessages(chatId);
        expect(msgs.map((m) => m.text)).toContain("Sibling item survives");
      },
      { timeout: 5_000, interval: 30 },
    );
    throwOnceSpy.mockRestore();

    // 8) Finding 6: role change refuses cleanly if restoreSnapshot fails, and closes/reconnects cleanly when valid.
    const restoreFailSpy = vi
      .spyOn(CompanionSyncEngine.prototype, "restoreSnapshot")
      .mockReturnValueOnce({ ok: false, error: "invalidPayload", detail: "corrupted role snapshot" });
    await expect(node.pairCompanion({ role: "companion" })).rejects.toThrow(/invalidPayload/);
    restoreFailSpy.mockRestore();
    expect((await node.companionStatus()).role).toBe("client");

    piOne.roster.rotateDeviceSet(d, [
      { key: fromBase64Url(initialPair.deviceKey!), role: "companion", name: "Desktop" },
      { key: piOneSigner.publicKey, role: "companion", name: "Pi-One" },
      { key: piTwoSigner.publicKey, role: "companion", name: "Pi-Two" },
    ]);
    const switchedRole = await node.pairCompanion({ role: "companion" });
    expect(switchedRole.role).toBe("companion");
    await vi.waitFor(
      async () => {
        const s = await node.companionStatus();
        expect(s.companions.find((c) => c.deviceId === piOne.deviceId)?.connected).toBe(true);
      },
      { timeout: 10_000, interval: 40 },
    );

    // 9) Finding 5: revokeCompanion rotates deviceSetSecret by default and surfaces rePairNeeded for remaining companions.
    const afterDefaultRevoke = await node.revokeCompanion({ device: piOne.deviceId });
    expect(afterDefaultRevoke.companions.map((c) => c.deviceId)).toEqual([piTwoId]);
    expect(afterDefaultRevoke.companions[0]?.needsRePair).toBe(true);
    expect(afterDefaultRevoke.rePairNeeded).toEqual(["Pi-Two"]);
    const afterRevokeWithSecret = await node.companionStatus({ showSecret: true });
    expect(afterRevokeWithSecret.deviceSetSecret).not.toBe("<hidden>");
    expect(afterRevokeWithSecret.deviceSetSecret).not.toBe(initialSecretB64);
    await expect(node.syncCompanionNow({ device: piOne.deviceId })).rejects.toThrow(/deviceRevoked/);
  });

  it("preserves local 1:1 and group edits made while companion sync was off across >50 later messages, restarts, and scope replay", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const alice = createIdentity();
    const chatId = "edit-off-chat-1";
    await db.putLink({
      id: chatId,
      profile: "paired-chat/1",
      seedB64: createIdentity().seedB64,
      peerPubKeyZ32: alice.pubKeyZ32,
      pairedPeerKey: alice.pubKeyZ32,
      encKeyB64: toBase64Url(randomBytes(32)),
      createdAt: 1_000,
      label: "Alice",
      hasChat: true,
    });

    const node1 = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {}, onDeviceGate: () => {} },
      {
        automaticWallets: false,
        singleDevice: true,
        transport: pkarr.transport(),
        pollIntervals: FAST_POLL,
      },
    );
    activeNodes.push(node1);
    await node1.start();

    const groupCreated = await node1.createGroup({ name: "Edit Off Crew", profile: "community" });
    const groupId = groupCreated.groupId!;
    expect(groupId).toBeTruthy();

    const d = newDeviceSetSecret();
    const peerSigner = seedSigner(randomBytes(32));
    await node1.pairCompanion({
      peerKey: `companion:${toBase64Url(peerSigner.publicKey)}:Home-Box`,
      deviceSetSecret: toBase64Url(d),
    });

    const m1 = await node1.sendMessage({ linkId: chatId, text: "original" });
    expect(m1.messageId).toBeTruthy();
    const gm1 = await node1.sendGroupMessage({ groupId, text: "group original" });
    expect(gm1.messageId).toBeTruthy();

    // Turn companion sync off, edit both m1 and gm1, and send 55 newer messages so m1/gm1 fall outside the 50 newest seeded rows.
    await node1.companionSetEnabled({ enabled: false });
    expect((await node1.editMessage({ linkId: chatId, messageId: m1.messageId!, text: "edited while sync was off" })).error).toBeNull();
    expect(
      (await node1.editMessage({ linkId: `group:${groupId}`, messageId: gm1.messageId!, text: "group edited while sync was off" })).error,
    ).toBeNull();

    for (let i = 0; i < 55; i++) {
      await node1.sendMessage({ linkId: chatId, text: `filler ${i}` });
      await node1.sendGroupMessage({ groupId, text: `group filler ${i}` });
    }

    await node1.companionSetEnabled({ enabled: true });
    await node1.shutdown();
    activeNodes.length = 0;

    // Restart a new node on the same profile: startup does not invoke onScopeAdded, and even if onScopeAdded replays
    // the older unedited snapshot item, neither m1 nor gm1 reverts its edited text!
    const onScopeAddedSpy = vi.spyOn(CompanionPeerManager.prototype, "onScopeAdded");
    const node2 = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onCallSignal: () => {}, onAttention: () => {}, onDeviceGate: () => {} },
      {
        automaticWallets: false,
        singleDevice: true,
        transport: pkarr.transport(),
        pollIntervals: FAST_POLL,
      },
    );
    activeNodes.push(node2);
    await node2.start();
    await node2.companionStatus();
    expect(onScopeAddedSpy).not.toHaveBeenCalled();
    onScopeAddedSpy.mockRestore();

    // Explicitly trigger onScopeAdded replay on both scopes to verify the builders themselves also refuse to overwrite existing.edit.
    node2.deviceOps.companion.onScopeAdded(`chat:${chatId}`);
    node2.deviceOps.companion.onScopeAdded(`group:${groupId}`);
    await new Promise((r) => setTimeout(r, 40));

    const storedChatM1 = await node2.storage.getMessage(chatId, m1.messageId!);
    expect(storedChatM1?.text).toBe("edited while sync was off");
    expect(storedChatM1?.edit?.seq).toBe(1);

    const storedGroupGm1 = await node2.storage.getMessage(`group:${groupId}`, gm1.messageId!);
    expect(storedGroupGm1?.text).toBe("group edited while sync was off");
    expect(storedGroupGm1?.edit?.seq).toBe(1);
  });

  it("after a restart, a local rename of a contact whose record came from the companion is still captured", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;
    const bob = createIdentity();
    const carol = createIdentity();
    const remoteChat = "probe-remote-1";
    const ownChat = "probe-own-1";
    for (const [id, who, label] of [
      [remoteChat, bob, "Bob"],
      [ownChat, carol, "Carol"],
    ] as const) {
      await db.putLink({
        id,
        profile: "paired-chat/1",
        seedB64: createIdentity().seedB64,
        peerPubKeyZ32: who.pubKeyZ32,
        pairedPeerKey: who.pubKeyZ32,
        encKeyB64: toBase64Url(randomBytes(32)),
        createdAt: 1_000,
        label,
        hasChat: true,
      });
    }
    const opts = {
      automaticWallets: false,
      singleDevice: true,
      transport: pkarr.transport(),
      pollIntervals: FAST_POLL,
      nativeTransports: {
        "iroh/1": async (seedB64: string) => native.endpoint("iroh/1", `probe-${seedB64.slice(0, 8)}`),
      },
    };
    const events = {
      onState: () => {},
      onMessages: () => {},
      onCallSignal: () => {},
      onAttention: () => {},
      onDeviceGate: () => {},
    };
    const node1 = new GhostlyNode(events, opts);
    activeNodes.push(node1);
    await node1.start();
    const d = newDeviceSetSecret();
    const piSigner = seedSigner(randomBytes(32));
    const paired = await node1.pairCompanion({
      peerKey: `companion:${toBase64Url(piSigner.publicKey)}:Pi`,
      deviceSetSecret: toBase64Url(d),
      showSecret: true,
    });
    const pi = startHeadlessCompanionPeer({
      pkarr,
      native,
      name: "pi",
      deviceSetSecret: d,
      companionSigner: piSigner,
      clientPublicKey: fromBase64Url(paired.deviceKey!),
    });
    activeSims.push(pi);
    await vi.waitFor(
      async () => expect((await node1.companionStatus()).companions.find((c) => c.deviceId === pi.deviceId)?.connected).toBe(true),
      { timeout: 10_000, interval: 40 },
    );
    const rev = pi.engine.getItem("contacts", `contact:${remoteChat}`)?.revision ?? 1;
    expect(
      pi.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${remoteChat}`,
        revision: rev + 1,
        kind: "contact.upsert",
        timestamp: Date.now(),
        payload: { chat: remoteChat, peer: bob.pubKeyZ32, label: "Bob from Pi", verified: false },
      }).ok,
    ).toBe(true);
    pi.pushToClient();
    await vi.waitFor(() => expect(node1.getState().links.find((l) => l.id === remoteChat)?.label).toBe("Bob from Pi"), {
      timeout: 5_000,
      interval: 30,
    });
    await pi.stop();
    await node1.shutdown();
    activeNodes.length = 0;

    const node2 = new GhostlyNode(events, opts);
    activeNodes.push(node2);
    await node2.start();
    await node2.companionStatus();
    await new Promise((r) => setTimeout(r, 300));
    const appended: string[] = [];
    const original = CompanionSyncEngine.prototype.appendDelta;
    const spy = vi.spyOn(CompanionSyncEngine.prototype, "appendDelta").mockImplementation(function (
      this: CompanionSyncEngine,
      ...args
    ) {
      const [delta] = args as [{ scope: string; itemId: string; payload: { label?: unknown } }];
      if (delta.scope === "contacts") appended.push(`${delta.itemId}=${String(delta.payload.label)}`);
      return original.apply(this, args as never);
    });
    node2.renameLink({ linkId: ownChat, label: "Carol renamed" });
    await new Promise((r) => setTimeout(r, 600));
    node2.renameLink({ linkId: remoteChat, label: "Bob renamed here" });
    await new Promise((r) => setTimeout(r, 600));
    spy.mockRestore();
    expect(appended.some((a) => a.startsWith(`contact:${ownChat}=`))).toBe(true);
    expect(appended.some((a) => a.startsWith(`contact:${remoteChat}=`))).toBe(true);
  });
});
