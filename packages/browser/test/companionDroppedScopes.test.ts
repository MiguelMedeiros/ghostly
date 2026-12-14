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
import { db } from "../src/engine/db";
import { GhostlyNode } from "../src/engine/node";
import { clearProfileStores, setDatabaseName } from "../src/shared/idb";
import type { StoredLink } from "../src/shared/types";
// covers: devices.companion.app, devices.companion.protocol

const FAST_POLL: PollIntervals = { active: 30, idle: 60, fast: 20, background: 80, connected: 200 };

function startCompanionSim(params: {
  pkarr: MemoryPkarr;
  native: NativeWorld;
  name: string;
  deviceSetSecret: Uint8Array;
  companionSigner: ReturnType<typeof seedSigner>;
  clientPublicKey: Uint8Array;
}) {
  const signer = params.companionSigner;
  const ownId = deviceKeyZ32(signer.publicKey);
  const clientId = deviceKeyZ32(params.clientPublicKey);
  const roster = new CompanionRoster(params.deviceSetSecret, [
    { key: signer.publicKey, role: "companion", name: params.name },
    { key: params.clientPublicKey, role: "client", name: "Desktop" },
  ]);
  const engine = new CompanionSyncEngine({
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
    engine,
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

function makeNode(pkarr: MemoryPkarr, native: NativeWorld, tag: string): GhostlyNode {
  return new GhostlyNode(
    {
      onState: () => {},
      onMessages: () => {},
      onMessageChanges: () => {},
      onCallSignal: () => {},
      onAttention: () => {},
    },
    {
      automaticWallets: false,
      singleDevice: true,
      transport: pkarr.transport(),
      pollIntervals: FAST_POLL,
      nativeTransports: {
        "iroh/1": async (seedB64) => native.endpoint("iroh/1", `${tag}-${seedB64.slice(0, 8)}`),
        "hyperdht/1": async (seedB64) => native.endpoint("hyperdht/1", `${tag}-dht-${seedB64.slice(0, 8)}`),
      },
    },
  );
}

describe("CompanionPeerManager remotely dropped scopes and peer edit preservation", { timeout: 30_000 }, () => {
  let profileSeq = 0;
  const activeNodes: GhostlyNode[] = [];
  const activeSims: { stop(): Promise<void> }[] = [];

  beforeEach(() => {
    setDatabaseName(`companion-dropped-scopes-${++profileSeq}`);
  });

  afterEach(async () => {
    await Promise.all(activeSims.splice(0).map((s) => s.stop()));
    await Promise.all(activeNodes.splice(0).map((n) => n.shutdown()));
    await clearProfileStores();
  });

  it("keeps remotely removed group and chat scopes purged across state emissions and restarts, and resumes sync on remote re-join with same-batch messages", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-drop-1";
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
    };
    await db.putLink(storedChat);

    const node = makeNode(pkarr, native, "node1");
    activeNodes.push(node);
    await node.start();

    const { groupId } = await node.createGroup({ name: "Drop Test Group" });
    const groupScope = `group:${groupId}` as const;
    const chatScope = `chat:${chatId}` as const;

    const d = newDeviceSetSecret();
    const companionSigner = seedSigner(randomBytes(32));
    const pairedStatus = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(companionSigner.publicKey)}:Home Pi`,
      deviceSetSecret: toBase64Url(d),
      showSecret: true,
    });
    const appPublicKey = fromBase64Url(pairedStatus.deviceKey!);

    const companion = startCompanionSim({
      pkarr,
      native,
      name: "pi-drop-1",
      deviceSetSecret: d,
      companionSigner,
      clientPublicKey: appPublicKey,
    });
    activeSims.push(companion);

    await vi.waitFor(
      async () => {
        const st = await node.companionStatus();
        expect(st.companions[0]?.connected).toBe(true);
      },
      { timeout: 10_000, interval: 30 },
    );
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect(companion.engine.getItem("contacts", `group:${groupId}`)?.deleted).not.toBe(true);
    expect(companion.engine.getItem("contacts", `contact:${chatId}`)?.deleted).not.toBe(true);

    // Companion leaves the group and removes the chat, sending contact.remove tombstones.
    companion.engine.dropScope(groupScope);
    expect(
      companion.engine.appendDelta({
        scope: "contacts",
        itemId: `group:${groupId}`,
        revision: 10,
        kind: "contact.remove",
        timestamp: 5_000,
        deleted: true,
        payload: { group: groupId },
      }).ok,
    ).toBe(true);
    companion.engine.dropScope(chatScope);
    expect(
      companion.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${chatId}`,
        revision: 10,
        kind: "contact.remove",
        timestamp: 5_000,
        deleted: true,
        payload: { chat: chatId },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Trigger another local state emission while the group and chat still exist locally.
    await node.updateSettings({ settings: { nick: "Still Here" } });
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    const statusAfterDrop = await node.companionStatus();
    expect(statusAfterDrop.scopeCounts[groupScope]).toBeUndefined();
    expect(statusAfterDrop.scopeCounts[chatScope]).toBeUndefined();
    expect(companion.engine.getItem("contacts", `group:${groupId}`)).toBeUndefined();
    expect(companion.engine.getItem("contacts", `contact:${chatId}`)).toBeUndefined();
    expect(companion.engine.hasTombstone("contacts", `group:${groupId}`)).toBe(true);
    expect(companion.engine.hasTombstone("contacts", `contact:${chatId}`)).toBe(true);

    // Restart the app node on the same profile DB: dropped scopes must stay dropped across loadFromStore and stop().
    await node.shutdown();
    activeNodes.pop();

    const restarted = makeNode(pkarr, native, "node2");
    activeNodes.push(restarted);
    await restarted.start();
    await vi.waitFor(
      async () => {
        const st = await restarted.companionStatus();
        expect(st.companions[0]?.connected).toBe(true);
      },
      { timeout: 10_000, interval: 30 },
    );
    await restarted.syncCompanionNow({ timeoutSeconds: 5 });

    const statusAfterRestart = await restarted.companionStatus();
    expect(statusAfterRestart.scopeCounts[groupScope]).toBeUndefined();
    expect(statusAfterRestart.scopeCounts[chatScope]).toBeUndefined();
    expect(companion.engine.getItem("contacts", `group:${groupId}`)).toBeUndefined();
    expect(companion.engine.getItem("contacts", `contact:${chatId}`)).toBeUndefined();

    // Companion later re-joins the same group and re-adds the same chat, pushing contact.upsert and a live message in the same batch.
    companion.engine.undropScope(groupScope);
    expect(
      companion.engine.appendDelta({
        scope: "contacts",
        itemId: `group:${groupId}`,
        revision: 20,
        kind: "contact.upsert",
        timestamp: 7_000,
        payload: { group: groupId, name: "Drop Test Group" },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_after_rejoin",
        revision: 1,
        kind: "group.message",
        timestamp: 7_100,
        payload: { id: "gm_after_rejoin", from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Back in the group", timestamp: 7_100 },
      }).ok,
    ).toBe(true);

    companion.engine.undropScope(chatScope);
    expect(
      companion.engine.appendDelta({
        scope: "contacts",
        itemId: `contact:${chatId}`,
        revision: 20,
        kind: "contact.upsert",
        timestamp: 7_000,
        payload: { chat: chatId, peer: alice.pubKeyZ32, label: "Alice", peerName: "Alice", verified: true },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "cm_after_rejoin",
        revision: 1,
        kind: "chat.message",
        timestamp: 7_100,
        payload: { id: "cm_after_rejoin", from: "peer", text: "Back in 1:1 chat", timestamp: 7_100 },
      }).ok,
    ).toBe(true);

    // Push in a single batch without calling syncCompanionNow first: un-dropping must immediately pull both scopes.
    companion.pushToClient();

    await vi.waitFor(
      async () => {
        const groupMsgs = await restarted.getMessages(`group:${groupId}`);
        const chatMsgs = await restarted.getMessages(chatId);
        expect(groupMsgs.some((m) => m.id === "gm_after_rejoin" && m.text === "Back in the group")).toBe(true);
        expect(chatMsgs.some((m) => m.id === "cm_after_rejoin" && m.text === "Back in 1:1 chat")).toBe(true);
      },
      { timeout: 5_000, interval: 40 },
    );

    const statusAfterRejoin = await restarted.companionStatus();
    expect(statusAfterRejoin.scopeCounts[groupScope]).toBeGreaterThanOrEqual(1);
    expect(statusAfterRejoin.scopeCounts[chatScope]).toBeGreaterThanOrEqual(1);
  });

  it("does not overwrite newer synced peer edits with older local storage rows during baseline seeding", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-edit-hold";
    await db.putLink({
      id: chatId,
      profile: "paired-chat/1",
      seedB64: createIdentity().seedB64,
      peerPubKeyZ32: alice.pubKeyZ32,
      pairedPeerKey: alice.pubKeyZ32,
      encKeyB64: toBase64Url(randomBytes(32)),
      createdAt: 1_000,
      label: "Alice",
      peerNick: "Alice",
    });
    await db.putMessage({
      id: "peer_msg_1",
      linkId: chatId,
      sender: "peer",
      text: "Original unedited text",
      timestamp: 2_000,
      via: "datalink",
    });

    const node = makeNode(pkarr, native, "node-edit");
    activeNodes.push(node);
    await node.start();

    const d = newDeviceSetSecret();
    const companionSigner = seedSigner(randomBytes(32));
    const pairedStatus = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(companionSigner.publicKey)}:Home Pi`,
      deviceSetSecret: toBase64Url(d),
      showSecret: true,
    });
    const appPublicKey = fromBase64Url(pairedStatus.deviceKey!);

    const companion = startCompanionSim({
      pkarr,
      native,
      name: "pi-edit-hold",
      deviceSetSecret: d,
      companionSigner,
      clientPublicKey: appPublicKey,
    });
    activeSims.push(companion);

    expect(
      companion.engine.appendDelta({
        scope: `chat:${chatId}`,
        itemId: "peer_msg_1",
        revision: 3,
        kind: "chat.edit",
        timestamp: 3_000,
        payload: { id: "peer_msg_1", from: "peer", text: "Newer edited text v2", edits: 2, timestamp: 2_000 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: `chat:${chatId}`,
        itemId: "peer_msg_equal",
        revision: 2,
        kind: "chat.edit",
        timestamp: 3_100,
        payload: { id: "peer_msg_equal", from: "peer", text: "Peer edit v1", edits: 1, timestamp: 2_100 },
      }).ok,
    ).toBe(true);

    await vi.waitFor(
      async () => {
        const st = await node.companionStatus();
        expect(st.companions[0]?.connected).toBe(true);
      },
      { timeout: 10_000, interval: 30 },
    );
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Place stale local edits in IDB at lower/equal edit seq, then trigger seedFromHostState() via pairCompanion:
    // without holdPeerContent, nextRevision() mints revision 4 (and 3), overwriting the peer edits on both sides.
    await db.putMessage({
      id: "peer_msg_1",
      linkId: chatId,
      sender: "peer",
      text: "Stale local edit v1",
      timestamp: 2_000,
      via: "datalink",
      edit: { seq: 1, at: 2_500, history: [] },
    });
    await db.putMessage({
      id: "peer_msg_equal",
      linkId: chatId,
      sender: "peer",
      text: "Stale equal-seq text",
      timestamp: 2_100,
      via: "datalink",
      edit: { seq: 1, at: 2_600, history: [] },
    });

    await node.pairCompanion({ role: "client" });
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect(companion.engine.getItem(`chat:${chatId}`, "peer_msg_1")?.payload.text).toBe("Newer edited text v2");
    expect(companion.engine.getItem(`chat:${chatId}`, "peer_msg_equal")?.payload.text).toBe("Peer edit v1");
  });
});
