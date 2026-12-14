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
  type CompanionDeltaRecord,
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
  const receivedItems: CompanionDeltaRecord[] = [];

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
          if (res.value.message.type === "sync.delta") {
            receivedItems.push(...res.value.message.items);
          }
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
    receivedItems,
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

  it("rolls back unread mentions on edit, gates first-arrival mentionedByEdit, sweeps quotes and 1:1 pins, tracks older standing reactions, and carries signed mesh group pins", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-group-sync-1";
    const dmSuffix = "ABCDEFGHIJKLMNOPQRSTUV";
    const dmMsgId = `peer_${dmSuffix}`;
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

    const node = makeNode(pkarr, native, "desktop-main");
    activeNodes.push(node);
    await node.start();

    const { groupId } = await node.createGroup({ name: "Mesh Crew", profile: "mesh" });
    const groupScope = `group:${groupId}` as const;
    const chatScope = `chat:${chatId}` as const;

    // Seed reactionNotesWhole on the empty group before any reactions arrive (simulating boot scan of an unreacted group).
    node.chatOps.noteFromHistory(`group:${groupId}`, []);
    expect(node.reactionNotesWhole.has(`group:${groupId}`)).toBe(true);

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

    const gmFirstEdit = `${alice.pubKeyZ32}:0`;
    const gm1 = `${alice.pubKeyZ32}:1`;
    const gm2 = `${alice.pubKeyZ32}:2`;

    // 1) First-arrival group.edit with mentionedByEdit=true must NOT raise lastMentionAt.
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gmFirstEdit,
        revision: 2,
        kind: "group.edit",
        timestamp: 1_500,
        payload: {
          id: gmFirstEdit,
          from: "peer",
          member: alice.pubKeyZ32,
          nick: "Alice",
          text: "Added @me in an edit before catch-up",
          edits: 1,
          timestamp: 1_200,
          mentioned: true,
          mentionedByEdit: true,
        },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect(node.getState().groups.find((g) => g.id === groupId)?.lastMentionAt).toBeUndefined();
    expect(await db.getMessage(`group:${groupId}`, gmFirstEdit)).toMatchObject({
      mentioned: true,
      mentionedByEdit: true,
    });

    // 2) Two unread initial @me mentions (gm1 at t=2000, gm2 at t=3000), plus 1:1 message with 22-char paired suffix.
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gm1,
        revision: 1,
        kind: "group.message",
        timestamp: 2_000,
        payload: { id: gm1, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "First @me secret", timestamp: 2_000, mentioned: true },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gm2,
        revision: 1,
        kind: "group.message",
        timestamp: 3_000,
        payload: { id: gm2, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Second @me notice", timestamp: 3_000, mentioned: true },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: dmMsgId,
        revision: 1,
        kind: "chat.message",
        timestamp: 2_500,
        payload: { id: dmMsgId, from: "peer", text: "Secret DM line", timestamp: 2_500 },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Leave group UNREAD: editing @me out of gm2 rolls lastMentionAt back to when gm1 came here (synced with gm2, after
    // its own time 2000), then editing gm1 clears it completely.
    const mentionBeforeEdit = node.getState().groups.find((g) => g.id === groupId)?.lastMentionAt;
    expect(mentionBeforeEdit).toBeGreaterThan(3_000);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gm2,
        revision: 2,
        kind: "group.edit",
        timestamp: 3_600,
        payload: { id: gm2, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Second notice (no mention)", edits: 1, timestamp: 3_000, mentioned: false },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    const mentionAfterEdit = node.getState().groups.find((g) => g.id === groupId)?.lastMentionAt;
    expect(mentionAfterEdit).toBeGreaterThan(3_000);
    expect(mentionAfterEdit).toBeLessThanOrEqual(mentionBeforeEdit!);

    // Mark group read up to gm2, then edit @me out of gm1 AND edit newest message gm2: group stays read, readMessageId stays gm2, and lastMentionAt clears.
    const peerAtBeforeEdit = node.getState().groups.find((g) => g.id === groupId)!.lastPeerMessageAt!;
    await node.companionMarkRead({ scope: groupScope, upToTimestamp: peerAtBeforeEdit, messageId: gm2 });
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    await new Promise((r) => setTimeout(r, 15));
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gm1,
        revision: 2,
        kind: "group.edit",
        timestamp: 4_000,
        payload: { id: gm1, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "First secret cleared", edits: 1, timestamp: 2_000, mentioned: false },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gm2,
        revision: 3,
        kind: "group.edit",
        timestamp: 4_100,
        payload: { id: gm2, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Second notice edited while read", edits: 2, timestamp: 3_000, mentioned: false },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    const groupAfterEdit = node.getState().groups.find((g) => g.id === groupId)!;
    expect(groupAfterEdit.lastPeerMessageAt).toBe(peerAtBeforeEdit);
    expect(groupAfterEdit.lastMentionAt).toBeUndefined();
    expect(node.groups.readMessageId(groupId)).toBe(gm2);
    expect((await db.getMessage(`group:${groupId}`, gm1))?.mentioned).toBeUndefined();

    // Outbound group.edit capture from node must explicitly carry mentioned: false when an edit clears @me.
    const gmLocalEdit = `${alice.pubKeyZ32}:4`;
    await db.putMessage({
      id: gmLocalEdit,
      linkId: `group:${groupId}`,
      sender: "peer",
      member: alice.pubKeyZ32,
      nick: "Alice",
      text: "Local @me before edit",
      timestamp: 2_800,
      mentioned: true,
    });
    await node.messagesChanged(`group:${groupId}`, [gmLocalEdit]);
    await db.putMessage({
      id: gmLocalEdit,
      linkId: `group:${groupId}`,
      sender: "peer",
      member: alice.pubKeyZ32,
      nick: "Alice",
      text: "Local mention cleared",
      timestamp: 2_800,
      edit: { seq: 1, at: 4_150 },
    });
    await node.messagesChanged(`group:${groupId}`, [gmLocalEdit]);
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(companion.engine.getItem(groupScope, gmLocalEdit)?.payload).toMatchObject({
      id: gmLocalEdit,
      edits: 1,
      mentioned: false,
    });

    // 3) Reactions: newer reaction (at=4600) arrives BEFORE older standing reaction (at=4200) while reactionNotesWhole was set;
    // removing the newer reaction via legacy payload:{} tombstone (rx:<msgId>:<by> with colon inside msgId!) reveals the older standing reaction!
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: `rx:${gm2}:${alice.pubKeyZ32}`,
        revision: 1,
        kind: "group.reaction",
        timestamp: 4_600,
        payload: { messageId: gm2, by: alice.pubKeyZ32, emoji: "🚀" },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: `rx:${gm1}:me`,
        revision: 1,
        kind: "group.reaction",
        timestamp: 4_200,
        payload: { messageId: gm1, by: "me", emoji: "✅" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect(node.getState().groups.find((g) => g.id === groupId)?.lastReaction).toMatchObject({
      emoji: "🚀",
      by: alice.pubKeyZ32,
      message: gm2,
    });

    // Legacy CLI reaction-removal tombstone with empty payload `{}` on `rx:<member>:2:<aliceKey>`:
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: `rx:${gm2}:${alice.pubKeyZ32}`,
        revision: 2,
        kind: "group.reaction",
        timestamp: 4_700,
        deleted: true,
        payload: {},
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect((await db.getMessage(`group:${groupId}`, gm2))?.reactions?.[alice.pubKeyZ32]?.e).toBe("");
    expect(node.getState().groups.find((g) => g.id === groupId)?.lastReaction).toMatchObject({
      emoji: "✅",
      by: "me",
      message: gm1,
    });

    // 4) Mesh group pin carries n, k, sig outbound; an unsigned synced pin keeps its n and accepts the signed copy at the same n.
    const pinRes = await node.pinMessage({ linkId: `group:${groupId}`, messageId: gm2 });
    expect(pinRes.error).toBeNull();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    const syncedOutPin = companion.engine.getItem(groupScope, "pin");
    expect(syncedOutPin?.payload).toMatchObject({
      messageId: gm2,
      ref: gm2,
      by: "me",
      n: pinRes.n,
    });
    expect(typeof syncedOutPin?.payload.k).toBe("string");
    expect(typeof syncedOutPin?.payload.sig).toBe("string");

    // Simulate an unsigned synced pin upgraded by a signed companion-sync/1 delta at the same (id, n),
    // and then another unsigned synced pin upgraded over the real Groups.handleEdgeFrame path at the same (id, n).
    const compUpgradeN = (pinRes.n ?? Date.now()) + 25;
    const compSignedFrame = node.groups.pinFrame(groupId, { id: gm2, n: compUpgradeN })!;
    expect(compSignedFrame).toBeTruthy();
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "pin",
        revision: 3,
        kind: "group.meta",
        timestamp: compUpgradeN,
        payload: { messageId: gm2, ref: gm2, by: "me", n: compUpgradeN },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(node.groups.pinOf(groupId)).toMatchObject({ id: gm2, n: compUpgradeN });
    expect(node.groups.pinOf(groupId)?.sig).toBeUndefined();

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "pin",
        revision: 4,
        kind: "group.meta",
        timestamp: compUpgradeN,
        payload: { messageId: gm2, ref: gm2, by: "me", n: compUpgradeN, k: compSignedFrame.k, sig: compSignedFrame.sig },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(node.groups.pinOf(groupId)).toMatchObject({
      id: gm2,
      n: compUpgradeN,
      k: compSignedFrame.k,
      sig: compSignedFrame.sig,
    });

    const nextN = compUpgradeN + 50;
    const signedFrame = node.groups.pinFrame(groupId, { id: gm1, n: nextN })!;
    expect(signedFrame).toBeTruthy();

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "pin",
        revision: 5,
        kind: "group.meta",
        timestamp: nextN,
        payload: { messageId: gm1, ref: gm1, by: "me", n: nextN },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect(node.groups.pinOf(groupId)).toMatchObject({ id: gm1, n: nextN });
    expect(node.groups.pinOf(groupId)?.sig).toBeUndefined();

    // Deliver signedFrame through Groups.handleEdgeFrame (the real frame entry point owning line 2999):
    const myKey = node.getState().groups.find((g) => g.id === groupId)!.myKey!;
    await node.groups.handleEdgeFrame(groupId, myKey, signedFrame);
    expect(node.groups.pinOf(groupId)).toMatchObject({
      id: gm1,
      n: nextN,
      k: signedFrame.k,
      sig: signedFrame.sig,
    });

    // 5) Store replies quoting gm1 and dmMsgId, validly pin dmMsgId in 1:1 chat, then sync group.delete(gm1) and chat.delete(dmMsgId).
    await db.putMessage({
      id: `${myKey}:10`,
      linkId: `group:${groupId}`,
      sender: "me",
      text: "Replying to gm1",
      timestamp: 4_800,
      replyTo: { id: gm1, messageId: gm1, from: "peer", snippet: "First @me secret" },
    });
    await db.putMessage({
      id: "dm_reply_1",
      linkId: chatId,
      sender: "me",
      text: "Replying to dmMsgId",
      timestamp: 4_850,
      replyTo: { id: dmSuffix, messageId: dmMsgId, from: "peer", snippet: "Secret DM line" },
    });

    const dmPinRes = await node.pinMessage({ linkId: chatId, messageId: dmMsgId });
    expect(dmPinRes.error).toBeNull();
    expect(node.getState().links.find((l) => l.id === chatId)?.pin?.id).toBe(dmSuffix);
    expect((await db.getLinks()).find((l) => l.id === chatId)?.pin?.id).toBe(dmSuffix);

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gm1,
        revision: 10,
        kind: "group.delete",
        timestamp: 5_000,
        deleted: true,
        payload: { id: gm1 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: dmMsgId,
        revision: 10,
        kind: "chat.delete",
        timestamp: 5_100,
        deleted: true,
        payload: { id: dmMsgId },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    await vi.waitFor(
      async () => {
        const groupReply = await db.getMessage(`group:${groupId}`, `${myKey}:10`);
        const dmReply = await db.getMessage(chatId, "dm_reply_1");
        expect(groupReply?.replyTo?.snippet).toBe("");
        expect(dmReply?.replyTo?.snippet).toBe("");
      },
      { timeout: 3_000, interval: 40 },
    );

    // Both the pinned group message (gm1) and the pinned 1:1 message (dmMsgId, marked removed: true on stored link pin) are now unpinned,
    // and the outbound group pin tombstone strips k and sig from the deleted message!
    expect(node.getState().groups.find((g) => g.id === groupId)?.pin?.id ?? "").toBe("");
    expect(node.groups.pinShown(groupId)?.k).toBeUndefined();
    expect(node.groups.pinShown(groupId)?.sig).toBeUndefined();
    await vi.waitFor(
      async () => {
        await node.syncCompanionNow({ timeoutSeconds: 5 });
        const deletedPinLogs = companion.engine
          .exportSnapshot()
          .scopes[groupScope]?.log.filter((r) => r.itemId === "pin" && r.deleted);
        expect(deletedPinLogs?.length).toBeGreaterThan(0);
        const latestPinTombstone = deletedPinLogs![deletedPinLogs!.length - 1]!;
        expect(latestPinTombstone.payload.k).toBeUndefined();
        expect(latestPinTombstone.payload.sig).toBeUndefined();
      },
      { timeout: 3_000, interval: 60 },
    );
    expect(node.getState().links.find((l) => l.id === chatId)?.pin?.id ?? "").toBe("");
    expect((await db.getLinks()).find((l) => l.id === chatId)?.pin).toMatchObject({
      id: dmSuffix,
      removed: true,
    });
  });

  it("orders catch-up group edits by original message timestamp, resolves same-batch group message + pin, and handles clock-skewed unpins without resurrecting stale pins", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatCatchupId = "alice-catchup-dm";
    await db.putLink({
      id: chatCatchupId,
      profile: "paired-chat/1",
      seedB64: createIdentity().seedB64,
      peerPubKeyZ32: alice.pubKeyZ32,
      pairedPeerKey: alice.pubKeyZ32,
      encKeyB64: toBase64Url(randomBytes(32)),
      createdAt: 900,
      label: "Alice DM",
      peerNick: "Alice",
    });
    const chatCatchupScope = `chat:${chatCatchupId}` as const;

    const node = makeNode(pkarr, native, "desktop-catchup");
    activeNodes.push(node);
    await node.start();

    const { groupId } = await node.createGroup({ name: "Community Catch-up", profile: "community" });
    const groupScope = `group:${groupId}` as const;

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
      name: "pi-catchup",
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

    // Take node offline while companion receives gm_old (t=1000), gm_new (t=3000), edits gm_old (t=4000 -> higher seq!),
    // pins gm_new in the same batch, and marks group.read up to gm_new!
    await node.updateSettings({ settings: { online: false } });
    await vi.waitFor(
      async () => {
        expect((await node.companionStatus()).running).toBe(false);
      },
      { timeout: 5_000, interval: 30 },
    );

    const gmAncient = `${alice.pubKeyZ32}:1`;
    const gmOld = `${alice.pubKeyZ32}:2`;
    const gmNew = `${alice.pubKeyZ32}:3`;

    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gmOld,
        revision: 1,
        kind: "group.message",
        timestamp: 1_000,
        payload: { id: gmOld, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Older message v1", timestamp: 1_000 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gmNew,
        revision: 1,
        kind: "group.message",
        timestamp: 3_000,
        payload: { id: gmNew, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Newest message", timestamp: 3_000 },
      }).ok,
    ).toBe(true);
    // Edit gmOld AFTER gmNew so gmOld has higher seq than gmNew in the catch-up batch:
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gmOld,
        revision: 2,
        kind: "group.edit",
        timestamp: 4_000,
        payload: { id: gmOld, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Older message v2", edits: 1, timestamp: 1_000 },
      }).ok,
    ).toBe(true);
    // Same-batch 1:1 DM where quoted message dm_orig (t=1000) is edited at t=4050 AFTER dm_reply (t=2000) so dm_orig has higher seq than dm_reply:
    expect(
      companion.engine.appendDelta({
        scope: chatCatchupScope,
        itemId: "peer_dm_orig_catchup",
        revision: 1,
        kind: "chat.message",
        timestamp: 1_000,
        payload: { id: "peer_dm_orig_catchup", from: "peer", text: "Original DM text", timestamp: 1_000 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatCatchupScope,
        itemId: "peer_dm_reply_catchup",
        revision: 1,
        kind: "chat.message",
        timestamp: 2_000,
        payload: { id: "peer_dm_reply_catchup", from: "peer", text: "Quoting DM", timestamp: 2_000, replyToId: "peer_dm_orig_catchup" },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: chatCatchupScope,
        itemId: "peer_dm_orig_catchup",
        revision: 2,
        kind: "chat.edit",
        timestamp: 4_050,
        payload: { id: "peer_dm_orig_catchup", from: "peer", text: "Edited DM original", edits: 1, timestamp: 1_000 },
      }).ok,
    ).toBe(true);

    // Same-batch pin referencing gmNew WITHOUT explicit n (so node numbers it via nextPinNumber) and with stale sender-local messageId, clock 2s ahead:
    const skewedFutureTs = Date.now() + 2_000;
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "pin",
        revision: 1,
        kind: "group.meta",
        timestamp: skewedFutureTs,
        payload: { messageId: "stale_sender_row", ref: gmNew, by: alice.pubKeyZ32 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "read-state",
        revision: 1,
        kind: "group.read",
        timestamp: 4_100,
        payload: { upToTimestamp: 3_000, messageId: gmNew },
      }).ok,
    ).toBe(true);

    // Reconnect and catch up in one batch!
    await node.updateSettings({ settings: { online: true } });
    const catchUp = await node.syncCompanionNow({ timeoutSeconds: 10 });
    expect(catchUp.syncedDevices).toBe(1);

    // 1) readMessageId must be gmNew (not gmOld), effective readCursors cover lastPeerMessageAt, and 1:1 reply resolved dm_orig's edited snippet!
    expect(node.groups.readMessageId(groupId)).toBe(gmNew);
    expect((await db.getMessage(chatCatchupId, "peer_dm_reply_catchup"))?.replyTo).toMatchObject({
      id: "peer_dm_orig_catchup",
      snippet: "Edited DM original",
      from: "peer",
      messageId: "peer_dm_orig_catchup",
    });
    const stateAfterCatchUp = node.getState();
    const groupView = stateAfterCatchUp.groups.find((g) => g.id === groupId)!;
    const effRead = stateAfterCatchUp.companion?.readCursors?.[groupScope]?.upToTimestamp ?? 0;
    expect(effRead).toBeGreaterThanOrEqual(groupView.lastPeerMessageAt ?? 0);

    // 2) Same-batch group.meta pin resolved messageId=gmNew via pinnedRow (proving phase 5 ran after phase 3 messages),
    // and emitting state after local nextPinNumber numbering must NOT echo a new pin revision back!
    expect(groupView.pin).toMatchObject({
      id: gmNew,
      messageId: gmNew,
      by: alice.pubKeyZ32,
    });
    await node.updateSettings({ settings: { nick: "After N-less Pin" } });
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(companion.engine.getItem(groupScope, "pin")?.revision).toBe(1);

    // A rejected stale pin delta (lower n at revision 2) must NOT cause node to mint revision 3 on next state emission!
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "pin",
        revision: 2,
        kind: "group.meta",
        timestamp: Date.now(),
        payload: { messageId: gmOld, ref: gmOld, by: alice.pubKeyZ32, n: 1 },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    await node.updateSettings({ settings: { nick: "After Rejected Stale Pin" } });
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(node.getState().groups.find((g) => g.id === groupId)?.pin?.id).toBe(gmNew);
    expect(companion.engine.getItem(groupScope, "pin")?.revision).toBe(2);

    // 3) Backfilling an even older message gmAncient (t=500) in a later batch must NOT move readMessageId backwards!
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: gmAncient,
        revision: 1,
        kind: "group.message",
        timestamp: 500,
        payload: { id: gmAncient, from: "peer", member: alice.pubKeyZ32, nick: "Alice", text: "Ancient message", timestamp: 500 },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(node.groups.readMessageId(groupId)).toBe(gmNew);

    // 4) Clock-skewed unpin from companion (at Date.now() < skewedFutureTs) at revision 3 must unpin cleanly without revision 4 resurrection!
    const itemsBeforeUnpin = companion.receivedItems.length;
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: "pin",
        revision: 3,
        kind: "group.meta",
        timestamp: Date.now(),
        deleted: true,
        payload: { by: alice.pubKeyZ32 },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // Trigger another state emission on node to verify it never pushes a revision-4 stale pin back to companion!
    await node.updateSettings({ settings: { nick: "No Resurrection" } });
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    expect(node.getState().groups.find((g) => g.id === groupId)?.pin?.id ?? "").toBe("");
    expect(companion.engine.getItem(groupScope, "pin")).toBeUndefined();
    expect(companion.engine.hasTombstone(groupScope, "pin")).toBe(true);
    const resurrectedPinItems = companion.receivedItems
      .slice(itemsBeforeUnpin)
      .filter((it) => it.scope === groupScope && it.itemId === "pin" && (it.revision >= 4 || !it.deleted));
    expect(resurrectedPinItems).toEqual([]);
  });

  it("refuses a synced private-group pin by someone not in the roster, so a removed member's dropped pin stays dropped", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const node = makeNode(pkarr, native, "desktop-former");
    activeNodes.push(node);
    await node.start();
    const { groupId } = await node.createGroup({ name: "Mesh Crew", profile: "mesh" });
    const groupScope = `group:${groupId}` as const;

    const d = newDeviceSetSecret();
    const companionSigner = seedSigner(randomBytes(32));
    const pairedStatus = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(companionSigner.publicKey)}:Home Pi`,
      deviceSetSecret: toBase64Url(d),
      showSecret: true,
    });
    const companion = startCompanionSim({
      pkarr,
      native,
      name: "pi-group-former",
      deviceSetSecret: d,
      companionSigner,
      clientPublicKey: fromBase64Url(pairedStatus.deviceKey!),
    });
    activeSims.push(companion);
    await vi.waitFor(
      async () => expect((await node.companionStatus()).companions[0]?.connected).toBe(true),
      { timeout: 10_000, interval: 30 },
    );
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    // This device took the former member's removal: their pin is dropped to an unpin at its number.
    const former = createIdentity().pubKeyZ32;
    const pinned = `${former}:1`;
    const n = Date.now() - 5_000;
    expect(await node.groups.setPin(groupId, { id: "", n, by: former, at: Date.now() })).toBe(true);

    // My other device had not taken it yet, and says the pin again at the same number (and then one past it).
    // Each revision comes after the device's own write-back, or the companion keeps that one instead.
    for (const pinN of [n, n + 1]) {
      const revision = companion.engine.getItemRevision(groupScope, "pin") + 1;
      expect(
        companion.engine.appendDelta({
          scope: groupScope,
          itemId: "pin",
          revision,
          kind: "group.meta",
          timestamp: pinN,
          payload: { messageId: pinned, ref: pinned, by: former, n: pinN },
        }).ok,
      ).toBe(true);
      companion.pushToClient();
      await node.syncCompanionNow({ timeoutSeconds: 5 });
      expect(node.groups.pinOf(groupId)).toMatchObject({ id: "", n });
    }
    expect(node.getState().groups.find((g) => g.id === groupId)?.pin?.id ?? "").toBe("");
  });

  it("carries a forwarded mark both ways for 1:1 and group texts, so my other device still treats the link as someone else's choice", async () => {
    const pkarr = new MemoryPkarr({ publishMs: 4, visibleAfterMs: 2, readMs: 4 });
    const native = new NativeWorld();
    native.latencyMs = 2;
    native.dialMs = 5;
    native.dialFailMs = 15;
    native.hexIds = true;

    const alice = createIdentity();
    const chatId = "alice-forwarded-sync";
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

    const node = makeNode(pkarr, native, "desktop-forwarded");
    activeNodes.push(node);
    await node.start();
    const { groupId } = await node.createGroup({ name: "Mesh Crew", profile: "mesh" });
    const groupScope = `group:${groupId}` as const;
    const chatScope = `chat:${chatId}` as const;

    const d = newDeviceSetSecret();
    const companionSigner = seedSigner(randomBytes(32));
    const pairedStatus = await node.pairCompanion({
      peerKey: `companion:${toBase64Url(companionSigner.publicKey)}:Home Pi`,
      deviceSetSecret: toBase64Url(d),
      showSecret: true,
    });
    const companion = startCompanionSim({
      pkarr,
      native,
      name: "pi-forwarded",
      deviceSetSecret: d,
      companionSigner,
      clientPublicKey: fromBase64Url(pairedStatus.deviceKey!),
    });
    activeSims.push(companion);
    await vi.waitFor(
      async () => expect((await node.companionStatus()).companions[0]?.connected).toBe(true),
      { timeout: 10_000, interval: 30 },
    );
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    const link = "https://pics.example.net:8443/cat.png";

    // My other device forwarded a contact's link into each chat: the copies arrive here still marked forwarded.
    const chatIn = "me_forwarded_in";
    const groupIn = `${alice.pubKeyZ32}:7`;
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: chatIn,
        revision: 1,
        kind: "chat.message",
        timestamp: 2_000,
        payload: { id: chatIn, from: "me", text: link, timestamp: 2_000, forwarded: 1 },
      }).ok,
    ).toBe(true);
    expect(
      companion.engine.appendDelta({
        scope: groupScope,
        itemId: groupIn,
        revision: 1,
        kind: "group.message",
        timestamp: 2_100,
        payload: { id: groupIn, from: "me", member: alice.pubKeyZ32, text: link, timestamp: 2_100, forwarded: 2 },
      }).ok,
    ).toBe(true);
    // A bad hop count is dropped, not stored.
    const chatBad = "me_forwarded_bad";
    expect(
      companion.engine.appendDelta({
        scope: chatScope,
        itemId: chatBad,
        revision: 1,
        kind: "chat.message",
        timestamp: 2_200,
        payload: { id: chatBad, from: "me", text: "plain", timestamp: 2_200, forwarded: "1" },
      }).ok,
    ).toBe(true);
    companion.pushToClient();
    await node.syncCompanionNow({ timeoutSeconds: 5 });

    await vi.waitFor(async () => expect((await db.getMessage(chatId, chatIn))?.forwarded).toBe(1), { timeout: 5_000, interval: 30 });
    expect((await db.getMessage(groupScope, groupIn))?.forwarded).toBe(2);
    expect(await db.getMessage(chatId, chatBad)).toBeDefined();
    expect((await db.getMessage(chatId, chatBad))?.forwarded).toBeUndefined();

    // What I forward on this device goes out to the other one with its mark.
    const chatOut = "me_forwarded_out";
    const groupOut = `${alice.pubKeyZ32}:8`;
    await db.putMessage({ id: chatOut, linkId: chatId, sender: "me", text: link, timestamp: 3_000, forwarded: 1 });
    await node.messagesChanged(chatId, [chatOut]);
    await db.putMessage({ id: groupOut, linkId: groupScope, sender: "me", member: alice.pubKeyZ32, text: link, timestamp: 3_100, forwarded: 3 });
    await node.messagesChanged(groupScope, [groupOut]);
    await node.syncCompanionNow({ timeoutSeconds: 5 });
    expect(companion.engine.getItem(chatScope, chatOut)?.payload).toMatchObject({ id: chatOut, from: "me", forwarded: 1 });
    expect(companion.engine.getItem(groupScope, groupOut)?.payload).toMatchObject({ id: groupOut, from: "me", forwarded: 3 });
  });
});
