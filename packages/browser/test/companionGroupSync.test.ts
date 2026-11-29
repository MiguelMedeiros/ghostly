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

describe("CompanionPeerManager group edits, quote sweeps, reactions, and group pins", { timeout: 30_000 }, () => {
  let profileSeq = 0;
  const activeNodes: GhostlyNode[] = [];
  const activeSims: { stop(): Promise<void> }[] = [];

  beforeEach(() => {
    setDatabaseName(`companion-group-sync-${++profileSeq}`);
  });

  afterEach(async () => {
    await Promise.all(activeSims.splice(0).map((s) => s.stop()));
    await Promise.all(activeNodes.splice(0).map((n) => n.shutdown()));
    await clearProfileStores();
  });

  it("preserves group read marks on synced edits, clears removed mentions, sweeps reply quotes on synced deletes, updates lastReaction, and syncs group pins", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-group-sync-1";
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

    const node = new GhostlyNode(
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
          "iroh/1": async (seedB64) => native.endpoint("iroh/1", `desktop-${seedB64.slice(0, 8)}`),
          "hyperdht/1": async (seedB64) => native.endpoint("hyperdht/1", `desktop-dht-${seedB64.slice(0, 8)}`),
        },
      },
    );
    activeNodes.push(node);
    await node.start();

    const { groupId } = await node.createGroup({ name: "Row4 Crew" });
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
      name: "pi-group-sync",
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

    // 1) Companion syncs gm_1 (mentions me) and gm_2 (later peer message), plus a 1:1 message.
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_1",
        revision: 1,
        kind: "group.message",
        timestamp: 2_000,
        payload: { id: "gm_1", from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Hey @me confidential", timestamp: 2_000, mentioned: true },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_2",
        revision: 1,
        kind: "group.message",
        timestamp: 3_000,
        payload: { id: "gm_2", from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Follow-up message", timestamp: 3_000 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_dm_1",
        revision: 1,
        kind: "chat.message",
        timestamp: 2_500,
        payload: { id: "peer_dm_1", from: "peer", text: "Secret DM line", timestamp: 2_500 },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Store replies quoting gm_1 and peer_dm_1, and pin peer_dm_1 in 1:1 chat.
    await db.putMessage({
      id: "gm_reply_1",
      linkId: `group:${groupId}`,
      sender: "me",
      text: "Replying to gm_1",
      timestamp: 3_100,
      replyTo: { id: "gm_1", messageId: "gm_1", from: "peer", snippet: "Hey @me confidential" },
    });
    await db.putMessage({
      id: "dm_reply_1",
      linkId: chatId,
      sender: "me",
      text: "Replying to peer_dm_1",
      timestamp: 3_200,
      replyTo: { id: "dm_1", messageId: "peer_dm_1", from: "peer", snippet: "Secret DM line" },
    });
    await node.pinMessage({ linkId: chatId, messageId: "peer_dm_1" });

    // Mark group read up to gm_2.
    const groupBeforeEdit = node.getState().groups.find((g) => g.id === groupId)!;
    expect(groupBeforeEdit.lastMentionAt).toBeDefined();
    const peerAtBeforeEdit = groupBeforeEdit.lastPeerMessageAt!;
    await node.companionMarkRead({ scope: groupScope, upToTimestamp: peerAtBeforeEdit, messageId: "gm_2" });
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // 2) Companion syncs an edit to gm_1 that removes @me, and an edit to gm_2 that adds @me by edit.
    await new Promise((r) => setTimeout(r, 15));
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_1",
        revision: 2,
        kind: "group.edit",
        timestamp: 4_000,
        payload: { id: "gm_1", from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Hey everyone", edits: 1, timestamp: 2_000, mentioned: false },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_2",
        revision: 2,
        kind: "group.edit",
        timestamp: 4_100,
        payload: { id: "gm_2", from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Follow-up @me", edits: 1, timestamp: 3_000, mentioned: true },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    const groupAfterEdit = node.getState().groups.find((g) => g.id === groupId)!;
    expect(groupAfterEdit.lastPeerMessageAt).toBe(peerAtBeforeEdit);
    expect(groupAfterEdit.lastMentionAt).toBeUndefined();
    expect(node.groups.readMessageId(groupId)).toBe("gm_2");
    const gm1Stored = await db.getMessage(`group:${groupId}`, "gm_1");
    const gm2Stored = await db.getMessage(`group:${groupId}`, "gm_2");
    expect(gm1Stored?.mentioned).toBeUndefined();
    expect(gm2Stored?.mentioned).toBe(true);
    expect(gm2Stored?.mentionedByEdit).toBe(true);

    // 3) Synced reactions update lastReaction on group and 1:1 chat, and clear when removed.
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "rx:gm_2:peer",
        revision: 1,
        kind: "group.reaction",
        timestamp: 4_500,
        payload: { messageId: "gm_2", by: alice.pubKeyZ32, emoji: "🚀" },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "rx:peer_dm_1:peer",
        revision: 1,
        kind: "chat.reaction",
        timestamp: 4_550,
        payload: { messageId: "peer_dm_1", by: "peer", emoji: "🔥" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect(node.getState().groups.find((g) => g.id === groupId)?.lastReaction).toMatchObject({
      emoji: "🚀",
      by: alice.pubKeyZ32,
      message: "gm_2",
    });
    expect(node.getState().links.find((l) => l.id === chatId)?.lastReaction).toMatchObject({
      emoji: "🔥",
      by: "peer",
      message: "peer_dm_1",
    });

    // Remove the group reaction and verify lastReaction clears.
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "rx:gm_2:peer",
        revision: 2,
        kind: "group.reaction",
        timestamp: 4_600,
        deleted: true,
        payload: { messageId: "gm_2", by: alice.pubKeyZ32, emoji: "" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(node.getState().groups.find((g) => g.id === groupId)?.lastReaction).toBeUndefined();

    // 4) Synced group pin and unpin via group.meta itemId="pin", plus outbound group pin from node.
    const pinNow = Date.now();
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "pin",
        revision: 1,
        kind: "group.meta",
        timestamp: pinNow,
        payload: { messageId: "gm_2", ref: "gm_2", by: alice.pubKeyZ32 },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(node.getState().groups.find((g) => g.id === groupId)?.pin).toMatchObject({
      id: "gm_2",
      messageId: "gm_2",
      by: alice.pubKeyZ32,
    });

    // Unpin locally on node and verify companion receives the tombstone on itemId="pin".
    await node.pinMessage({ linkId: `group:${groupId}`, remove: true });
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(companion.engine.getItem(groupScope, "pin")).toBeUndefined();
    expect(companion.engine.hasTombstone(groupScope, "pin")).toBe(true);

    // 5) Synced group.delete and chat.delete sweep reply quotes and clear 1:1 pinned message.
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "gm_1",
        revision: 3,
        kind: "group.delete",
        timestamp: 5_000,
        deleted: true,
        payload: { id: "gm_1" },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: "peer_dm_1",
        revision: 2,
        kind: "chat.delete",
        timestamp: 5_100,
        deleted: true,
        payload: { id: "peer_dm_1" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    await vi.waitFor(
      async () => {
        const groupReply = await db.getMessage(`group:${groupId}`, "gm_reply_1");
        const dmReply = await db.getMessage(chatId, "dm_reply_1");
        expect(groupReply?.replyTo?.snippet).toBe("");
        expect(dmReply?.replyTo?.snippet).toBe("");
      },
      { timeout: 3_000, interval: 40 },
    );
    expect(node.getState().links.find((l) => l.id === chatId)?.pin?.id ?? "").toBe("");
  });
});
