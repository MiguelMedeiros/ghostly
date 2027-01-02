import { iceServerProblem } from "../shared/ice";
import { intentRepository } from "./paymentAdapters/persistence";
import { CASHU_CARD } from "./paymentAdapters/providers/lightningCards";
import { DEFAULT_WALLETS } from "./walletSetup";
import { testSwitch } from '../shared/features';
import { parseCallSignal, nextPinNumber } from "@ghostly/core";
import { FILE_LIMITS } from "@ghostly/core";
import { WALLET_NETWORKS, type GroupMention } from "@ghostly/core";
import { firstDeviceSetSecret } from "@ghostly/core";
import { isZ32Key } from "@ghostly/core";
import { canonicalJson } from "@ghostly/core";
import { GROUP_WAKE_RECEIVE_LIMIT, GroupWakeLimiter, RateWindow, WAKE_CALL_INTERVAL_MS, WAKE_ONLINE_BATCH, WAKE_ONLINE_BATCH_MS, WAKE_ONLINE_DELAY_MS, WAKE_ONLINE_INTERVAL_MS, WakeLimiter, groupWakeFrame, groupWakes, parseGroupWakeFrame, checkPushEndpoint, newWakeToken, vapidKeysMatch, wakeRequest, type PushRequest, type WakeKind, type WakeTarget } from "@ghostly/core";
import { fileMessageText, type PaymentRequest } from "@ghostly/core";
import { utf8Encode, LIMITS, RTC_CONFIG, contactRtcConfig, type DeviceKind, fromBase64Url, type TurnNetwork, turnKeys, randomBytes, toBase64Url, type PkarrTransport } from "@ghostly/core";
import { DEPARTED_KEY, STORES, databaseName, fileStore, openDb, store, wrap, committed } from "../shared/idb";
import { knownDeviceGate, viewOf, type DeviceGateView } from "../devices/gate";
import { deviceNetworkOf, saveDeviceNetwork } from "../devices/network";
import { EnrollCodeError, EnrollInviter, EnrollJoiner, EnrollRefusal, ghostLinkEnrollChannel, recoverEnrollment, type EnrollView, type OpenEnrollChannel } from "../devices/enroll";
import { DeviceLinks, deviceSetView, type DeviceSetView } from "../devices/links";
import { amendDevice, enrollDevice, forgetDevice, moveDevice, readDeviceRecord } from "../devices/store";
import { HandoffGiver, type BusyReport, type HandoffStay, type HandoffView, type QuiesceCancel } from "../devices/handoff";
import { WALLET_SDK_PINS, handoffProfileHost, handoffSelf, meteredConnection, onConnectionChange } from "../devices/handoffHost";
import { LeftFilesFetcher, type LeftFilesStore } from "../devices/handoffFiles";
import { handoffLinks, profileRecords } from "../devices/handoffStandby";
import { handoffPakeReady, isHandoffVerifier, makeHandoffVerifier, provesHandoffPassword, type HandoffVerifier } from "../devices/handoffPake";
import { deviceIdentity, openTurnKeeper } from "../devices/setup";
import { readWithin } from "../devices/turn";
import { moveSet, resumeSetMove, type SetMovePorts } from "../devices/remove";
import { renameDevice, renamedDeviceName } from "../devices/rename";
import { newDeviceSecretDue } from "../devices/rotate";
import { RESTORE_UNCHECKED_KEY, isRestoreUnchecked, peekTurn, restoreCheckOf, restoredStandby, type TurnPeek } from "../devices/restoreGuard";
import { createDeviceSigningKey } from "../devices/signingKey";
import { afterStop, money, planHandoffWallets, type HandoffTakerFacts, type HandoffWalletPlan } from "../devices/handoffWallets";
import { clearWalletHomes, readWalletHomes, writeWalletHomes } from "../devices/walletHomes";
import { setAwayWallets } from "./paymentAdapters/away";
import { PushRelayRefusal, postPush, profileWakeAfter, profileWakeOnRemoval, wakeOwnerOf } from "../devices/push";
import { MAX_ALLOWED_TOKENS, forkTimes, type DeviceRecord } from "../devices/state";
import { lightningPaying } from "./paymentAdapters/providers/lightningService";
import { COUNTER_RAISE_KEY, GROUP_ADMIN_OFF_KEY, PENDING_RAISE_KEY, applyCounterRaise, isCounterRaise, isGroupAdminOff, isPendingRaise, type PendingRaise } from "../devices/raise";
import { FILE_BYTES_STEP, fileBytes } from "../shared/fileBytes";
import { readStored, removeStored, storedSize } from "../shared/storedFiles";
import type { CompanionPairParams, CompanionStatusView, CompanionSyncResultView, MessageFile, StoredLink, StoredMessage, NetworkWalletsView, WalletView } from "../shared/types";
import type { PushRelayRefused, WakeSubscription } from "../shared/types";
import { receivedPairedReply, replyRef } from "../shared/replies";
import { pinOfFormerMember, pinnedRow } from "./pins";
import { withSend } from "./messageDetails";
import { HoldEngine, holdStoragePlace } from "./hold";
import { lazyCompanionPeer } from "./lazyCompanionPeer";
import { S3Store } from "../backup/s3";
import type { HoldStore } from "../backup/storage";
import { type LiveLink, STARTUP_QUIET_MS, type StartCheck, LIMITED_MODE_ERROR, blockedKeys, linkPinShown, wireReply, withDeletedId, withRemovedRef, PAYMENT_LINE_ID, ACTIVE_TURN_JITTER_MS, HANDOFF_VERIFIER } from "./nodeTypes";
import type { GhostlyNode } from "./node";


export class DeviceOps {
  readonly node: GhostlyNode;
  readonly companion: ReturnType<typeof lazyCompanionPeer>;

  constructor(node: GhostlyNode) {
    this.node = node;
    this.companion = lazyCompanionPeer({
      getState: () => this.node.getState(),
      getSettings: () => this.node.settings,
      online: () => this.node.networkOn,
      ownName: () => this.node.settings.nick || "Ghostly",
      transport: () => this.node.transport,
      pollIntervals: () => this.node.pollIntervals,
      createPeerConnection: () => this.devicePeerConnection(),
      nativeTransports: () => this.node.deviceNativeFactories,
      storage: () => this.node.storage,
      hasChat: (linkId) => {
        const live = this.node.links.get(linkId);
        return Boolean(live && !live.stored.group && !live.stored.groupEntry);
      },
      contactShape: (linkId) => {
        const live = this.node.links.get(linkId);
        if (!live || live.stored.group || live.stored.groupEntry) return undefined;
        const s = live.stored;
        const verified = Boolean(s.pairedPeerKey && (s.peerTrust ? s.peerTrust.verifiedKey === s.pairedPeerKey : true));
        return `${s.peerPubKeyZ32 ?? ""}|${s.label ?? ""}|${s.peerNick ?? ""}|${verified ? 1 : 0}`;
      },
      hasGroup: (groupId) => this.node.groups.holds(groupId),
      resolveGroupReadAt: (groupId, upToTimestamp, messageId) =>
        this.node.groups.effectiveReadCursorAt(groupId, upToTimestamp, messageId),
      groupReadMessageId: (groupId) => this.node.groups.readMessageId(groupId),
      isMessageDeleted: (linkId, messageId) => {
        if (linkId.startsWith("group:")) return this.node.groups.isRemoved(linkId.slice(6), messageId);
        const deleted = this.node.deletedIdsOf(linkId);
        return deleted.includes(messageId) || (messageId.startsWith("peer_") && deleted.includes(messageId.slice(5)));
      },
      applyContactDelta: async ({ linkId, peer, label, peerNick, verified }) => {
        const live = this.node.links.get(linkId);
        if (!live || live.stored.group || live.stored.groupEntry) return false;
        const patch: Partial<StoredLink> = {};
        if (label !== null && label !== (live.stored.label ?? null)) patch.label = label || undefined;
        if (peerNick !== null && peerNick !== (live.stored.peerNick ?? null)) patch.peerNick = peerNick;
        const expectedPairedKey = live.stored.peerParticipationKeyZ32 ?? live.stored.peerPubKeyZ32;
        if (
          verified &&
          peer !== null &&
          peer === live.stored.peerPubKeyZ32 &&
          live.stored.pairedPeerKey &&
          live.stored.pairedPeerKey === expectedPairedKey &&
          live.stored.peerTrust?.verifiedKey !== live.stored.pairedPeerKey
        ) {
          patch.peerTrust = { version: 1, verifiedKey: live.stored.pairedPeerKey, verifiedAt: Date.now() };
        }
        if (!Object.keys(patch).length) return false;
        live.stored = { ...live.stored, ...patch };
        await this.node.storage.patchLink(linkId, patch);
        this.node.chatChanged(linkId);
        return true;
      },
      chatPin: (linkId) => {
        const live = this.node.links.get(linkId);
        return live && !live.stored.group && !live.stored.groupEntry ? linkPinShown(live.stored) : undefined;
      },
      applyChatPinDelta: async ({ linkId, pin }) => {
        const live = this.node.links.get(linkId);
        if (!live || live.stored.group || live.stored.groupEntry) return false;
        const cur = live.stored.pin;
        const nextPin =
          pin?.id && (live.stored.removedRefs?.includes(pin.id) || (cur?.removed && cur.id === pin.id))
            ? { ...pin, removed: true as const }
            : pin;
        if (!nextPin?.id && cur?.removed && (!nextPin || nextPin.n <= cur.n)) return false;
        if (JSON.stringify(cur ?? null) === JSON.stringify(nextPin ?? null)) return false;
        live.stored = { ...live.stored, pin: nextPin };
        await this.node.storage.patchLink(linkId, { pin: nextPin });
        this.node.chatChanged(linkId);
        return true;
      },
      groupPin: (groupId) => this.node.groups.pinShown(groupId),
      applyGroupPinDelta: async ({ groupId, pin, hasExplicitN }) => {
        if (!this.node.groups.holds(groupId)) return false;
        // A private group's pin by someone no longer in its roster is refused, as over the mesh: my other device may
        // not have taken their removal yet, and its copy would beat the unpin it was dropped to here.
        const members = this.node.groups.isCommunityGroup(groupId) ? undefined : this.node.membership(groupId)?.members;
        if (members && pinOfFormerMember(pin, key => members.has(key))) return false;
        const current = this.node.groups.pinOf(groupId);
        const completesSig = Boolean(pin.sig && current && !current.sig && current.id === pin.id && current.n === pin.n);
        if (current && current.id === pin.id && !completesSig && (!hasExplicitN || pin.n <= current.n)) return false;
        const row = pin.id ? await pinnedRow(this.node.chatOps.pinsHost, `group:${groupId}`, pin.id) : undefined;
        const n = hasExplicitN ? pin.n : nextPinNumber(current?.n, Math.min(pin.at, Date.now()));
        const nextPin = {
          id: pin.id,
          n,
          by: pin.by,
          at: pin.at,
          ...(row ? { messageId: row.id } : pin.messageId ? { messageId: pin.messageId } : {}),
          ...(pin.k ? { k: pin.k } : {}),
          ...(pin.sig ? { sig: pin.sig } : {}),
        };
        return this.node.groups.setPin(groupId, nextPin);
      },
      applySafeSettings: async (patch) => {
        await this.node.updateSettings({ settings: patch });
        return true;
      },
      noteSyncedMessage: async (linkId, message, previous) => {
        if (linkId.startsWith("group:")) {
          await this.node.storage.putMessage(message);
          await this.node.groups.noteSyncedMessage(linkId.slice(6), message, previous);
          this.node.historyChanged(linkId);
        } else {
          await this.syncedChatMessage(linkId, message);
        }
      },
      noteSyncedDelete: async (linkId, messageId, existed) => {
        if (linkId.startsWith("group:")) {
          const groupId = linkId.slice(6);
          await this.node.groups.removed(groupId, messageId);
          await this.node.storage.deleteMessage(linkId, messageId);
          this.node.chatOps.forgetCardPresses(linkId, messageId);
          if (this.node.chatOps.deleteUnresolvedQuoteId(linkId, messageId)) this.node.chatOps.persistUnresolvedQuotes(linkId);
          if (existed) await this.node.groups.unmark(groupId, existed);
          this.node.quoteSweeps.add(linkId, messageId, messageId);
          this.node.historyChanged(linkId);
        } else {
          await this.node.storage.deleteMessage(linkId, messageId);
          this.node.chatOps.forgetCardPresses(linkId, messageId);
          const unresolvedChanged = this.node.chatOps.deleteUnresolvedQuoteId(linkId, messageId);
          const ref = replyRef(existed ?? { id: messageId, linkId });
          const live = this.node.links.get(linkId);
          if (live) {
            const nextUnresolved = unresolvedChanged ? this.node.chatOps.serializeUnresolvedQuotes(linkId) : undefined;
            live.stored = {
              ...live.stored,
              deletedIds: withDeletedId(live.stored.deletedIds, messageId),
              ...(ref && { removedRefs: withRemovedRef(live.stored.removedRefs, ref) }),
              ...(unresolvedChanged && { unresolvedQuotes: nextUnresolved }),
            };
            if (ref) this.node.chatOps.pinRemoved(linkId, ref);
            await this.node.storage.patchLink(linkId, {
              deletedIds: live.stored.deletedIds,
              ...(ref && { removedRefs: live.stored.removedRefs }),
              ...(unresolvedChanged && { unresolvedQuotes: live.stored.unresolvedQuotes }),
            });
            live.lastMessageAt = (await this.node.storage.getMessagePage(linkId, { limit: 1 })).messages[0]?.timestamp ?? 0;
            this.node.quoteSweeps.add(linkId, messageId, ref);
            this.node.chatChanged(linkId);
          }
        }
      },
      noteSyncedReaction: async (linkId, message, by, emoji, at) => {
        await this.node.chatOps.noteSyncedReaction(linkId, message, by, emoji, at);
      },
      notifyMessagesChanged: async (linkId, ids) => {
        await this.node.messagesChanged(linkId, ids, { fromCompanionSync: true });
      },
      noteSyncedMine: (linkId, n) => this.node.chatOps.mineSynced(linkId, n),
      emitState: () => this.node.metaChanged(),
    });
    this.hold = new HoldEngine({
    transport: this.node.transport,
    storage: () => {
      // Limited mode settles nothing in hold storage: with no storage the hold engine puts, reads and deletes nothing.
      if (this.node.limitedMode) return null;
      const config = this.node.settings.holdStorage;
      if (!config?.s3 || !/^[a-z2-7]{16}$/.test(config.space ?? "")) return null;
      const key = JSON.stringify(config.s3);
      try { if (this.holdStore?.key !== key) this.holdStore = { key, store: new S3Store(config.s3) }; } catch { return null; }
      return { store: this.holdStore.store, space: config.space };
    },
    link: (linkId) => { const live = this.node.links.get(linkId); return live ? { stored: live.stored, open: live.link?.isDataLinkOpen ?? false } : undefined; },
    linkIds: () => [...this.node.links.keys()],
    saveHold: async (linkId, hold) => {
      await this.node.storage.patchLink(linkId, { hold });
      const live = this.node.links.get(linkId);
      if (live) live.stored = { ...live.stored, hold };
    },
    delivery: async (linkId, messageId, state, error) => {
      await this.node.storage.updateDelivery(linkId, messageId, state, error);
      await this.noteHold(linkId, messageId, state, error);
      const message = await this.node.storage.getMessage(linkId, messageId);
      if (message?.file) {
        const transfer = state === "failed" ? { state: "failed" as const, transferred: 0, size: message.file.size, error } : { state: "done" as const, transferred: message.file.size, size: message.file.size };
        // Its record first: it still says the "transferring" the app wrote when the file was picked, read at the next start.
        await fileStore.updateTransfer(message.file.id, transfer).catch(() => {});
        this.node.transfers.set(message.file.id, transfer);
        // Done: said in one state, then left to its record, which says so: a view kept for each file sent through
        // storage would go into every state the engine builds until the next start.
        if (transfer.state === "done") this.node.brief(message.file.id);
      }
      if (message && state !== "failed") this.node.messageFeedback("sent", message);
      await this.node.messagesChanged(linkId, [messageId]);
      if (this.node.links.has(linkId)) this.node.chatChanged(linkId); else this.node.metaChanged();
    },
    text: async (linkId, messageId) => (await this.node.storage.getMessage(linkId, messageId))?.text ?? null,
    reply: async (linkId, messageId) => {
      const message = await this.node.storage.getMessage(linkId, messageId);
      return message && wireReply(message);
    },
    forwarded: async (linkId, messageId) => (await this.node.storage.getMessage(linkId, messageId))?.forwarded,
    file: async (fileId) => {
      const stored = await fileStore.get(fileId);
      if (!stored?.metadata) return null;
      // A held file is at most 8 MiB: whole in memory while it is sealed.
      return { bytes: await readStored(stored, 0, storedSize(stored)), name: stored.metadata.name, size: stored.metadata.size, mime: stored.metadata.mime, voice: stored.metadata.voice, video: stored.metadata.video, image: stored.metadata.image };
    },
    paymentRequest: (paymentId): PaymentRequest | null => this.node.desk.requestFor(paymentId),
    receiveText: (linkId, message, held) => this.node.storeMessage({ linkId, id: `peer_${message.id}`, text: message.text, sender: "peer", timestamp: message.timestamp, via: "hold",
      ...(message.reply && { replyTo: receivedPairedReply(message.reply) }), ...(message.forwarded && { forwarded: message.forwarded }),
      details: { wire: { frame: "GHLD bundle", protocol: "hold/1", plaintextBytes: utf8Encode(message.text).length, ...(held && { wireBytes: held.bytes }) }, ...(held && { hold: held }) } }),
    receiveFile: async (linkId, wire, bytes, digest, held) => {
      if (await this.node.namesMine(linkId, wire.wireId)) return "duplicate file id";
      // Under the id of a row of theirs already (a text): its message would never be stored, so neither are its bytes,
      // as an offer's (`FileDesk.weigh`) and the DHT floor's (`fileAnnounced`). Checked before the ones below, so no
      // wait comes between them and the id taken.
      if (await this.node.storage.hasMessage(linkId, `peer_${wire.wireId}`)) return "duplicate file id";
      const live = this.node.links.get(linkId);
      if (!live) return "unknown chat";
      // A blocked contact's: taken as a deleted one is, and nothing of it stored.
      if (this.blockedChat(live.stored)) return null;
      // An id a payment or request line takes: never a file's (`storeNewMessage`).
      if (PAYMENT_LINE_ID.test(wire.wireId)) return "invalid file id";
      if (live.files.wireIds.has(wire.wireId)) return "duplicate file id";
      if (live.files.receivedBytes + wire.size > LIMITS.maxStoredIncomingBytesPerPeer) return "no room for more files";
      // Taken without asking, as files/2 is (`receiveFile`): files/3 files taken that way count too.
      if (live.files.receivedBytes + this.node.fileDesk.autoTaken(linkId) + wire.size > FILE_LIMITS.autoAcceptBytesPerPeer) return "no room for more files";
      const file: MessageFile = { id: `${linkId}-in-${toBase64Url(randomBytes(12))}`, name: wire.name, size: wire.size, mime: wire.mime, ...(wire.voice && { voice: wire.voice }), ...(wire.video && { video: wire.video }), ...(wire.image && { image: wire.image }) };
      if (live.stored.deletedIds?.includes(`peer_${wire.wireId}`)) return null;
      live.files.wireIds.add(wire.wireId);
      live.files.receivedBytes += wire.size;
      // The bytes first, then the message that shows them: a message never points at a file that is not there. In file
      // storage, as a file that arrived live: a Blob in its record stayed in the CLI's memory and snapshot for good.
      const storage = await fileBytes();
      try {
        await storage.stage(file.id, new Blob([bytes as BlobPart]));
        await fileStore.put({ id: file.id, linkId, bytes: storage.kind, createdAt: Date.now(), direction: "in", wireId: wire.wireId, digest,
          metadata: { name: wire.name, size: wire.size, mime: wire.mime, timestamp: wire.timestamp, voice: wire.voice, video: wire.video, image: wire.image }, transfer: { state: "done", transferred: wire.size, size: wire.size } });
      } catch (error) {
        await storage.remove(file.id).catch(() => {});
        live.files.wireIds.delete(wire.wireId);
        live.files.receivedBytes -= wire.size;
        throw error;
      }
      // Said in one state, then left to its record, which says done (`briefViews`).
      this.node.transfers.set(file.id, { state: "done", transferred: wire.size, size: wire.size });
      this.node.brief(file.id);
      await this.node.storeMessage({ linkId, id: `peer_${wire.wireId}`, text: fileMessageText(file), sender: "peer", timestamp: wire.timestamp, via: "hold", file,
        ...(wire.reply && { replyTo: receivedPairedReply(wire.reply) }), ...(wire.forwarded && { forwarded: wire.forwarded }),
        details: { wire: { frame: "GHLD bundle", protocol: "hold/1", plaintextBytes: wire.size, ...(held && { wireBytes: held.bytes }) }, ...(held && { hold: held }), completedAt: Date.now() } });
      // Deleted for everyone by its sender, or the contact blocked, while its bytes were written: the removal found no
      // row to take, and the row was refused; as it is when another row of theirs took the id meanwhile (a text). A file
      // with no row of its own to show or delete it goes, as an offer's does then (`FileDesk.deletedMeanwhile`); the
      // item stays taken, as a deleted one is.
      if ((await this.node.storage.getMessage(linkId, `peer_${wire.wireId}`))?.file?.id !== file.id) {
        this.node.transfers.delete(file.id);
        // A removal that came after its row was written took the file with it, and gave its bytes back, before the row
        // went (`forgetMessage`): only a record still here is this one's to remove and give back, once.
        if (await fileStore.get(file.id)) {
          live.files.wireIds.delete(wire.wireId);
          live.files.receivedBytes -= wire.size;
          await removeStored(file.id).catch(() => {});
        }
        this.node.chatChanged(linkId);
      }
      return null;
    },
    // A blocked contact's: no record either, as live (`onPaymentRequest`).
    receivePaymentRequest: async (linkId, request) => { if (!this.blockedChat(this.node.links.get(linkId)?.stored)) await this.node.desk.onPaymentRequest(linkId, request, true); },
    taken: (linkId, id) => this.node.storage.hasMessage(linkId, `peer_${id}`),
    // A chat's hold (the contact's word on each session, a pickup, a read that failed): its chat's view alone is built again.
    changed: (linkId) => {
      if (!linkId) {
        for (const [id, live] of this.node.links) if (live.stored.profile && !live.stored.group) this.node.chatChanged(id);
        this.node.metaChanged();
      } else if (this.node.links.has(linkId)) this.node.chatChanged(linkId);
      else this.node.metaChanged();
    },
    fetch: (...request) => (this.node.options.holdFetch ?? globalThis.fetch)(...request),
    loopbackStorage: () => this.node.options.holdLoopback === true,
    // Hide my IP from contacts: a pickup reaches only this person's own bucket (no storage is the app's own), never one a
    // contact named, even at the same provider: path-style addresses share the endpoint's host, the bucket is whose.
    hiddenIpPlaces: () => {
      if (this.node.settings.relayOnly !== true) return null;
      try { return this.node.settings.holdStorage?.s3 ? [holdStoragePlace(this.node.settings.holdStorage.s3)] : []; } catch { return []; }
    },
    // Tests shorten the lifetime to watch an item expire, in a test build only; it never lengthens it.
    ttlMs: () => { const raw = testSwitch("ghostly-test-hold-ttl"); const ms = raw ? Number(raw) : NaN; return Number.isFinite(ms) && ms > 0 ? ms : undefined; },
    // The chat's ratchet (WISP 4xx), the same one its DHT floor seals with: one lock over both.
    ratchet: (linkId) => {
      const live = this.node.links.get(linkId), stored = live?.stored;
      if (!live || !stored?.profile || !stored.participationSeed || !stored.pairedPeerKey || (this.node.constructor as typeof GhostlyNode)["testNoRatchet"]()) return undefined;
      return { box: this.node.transportOps.ratchetOf(linkId, live, { seedB64: stored.participationSeed, peerKey: stored.pairedPeerKey }), peerSupports: () => this.node.chatOps.peerRatchets(live) };
    },
  });
  }

  /** At most one wake-up per contact per `WAKE_INTERVAL_MS` (WISP 401 § Wake-up push). */
  readonly wakeLimiter = new WakeLimiter();

  /** The push relay's last answer that was not a push service's status, until it forwards one (`EngineState.pushRelayRefused`). */
  pushRelayRefusal?: PushRelayRefused;

  /** Call wake-ups have their own, shorter limit: a call is rarer than a message and cannot wait five minutes. */
  readonly callWakeLimiter = new WakeLimiter(WAKE_CALL_INTERVAL_MS);

  /** Mentions in private groups: one per member per 5 minutes, four per group per minute (WISP 902 · Group Mesh § Wake-up push). */
  readonly groupWakeLimiter = new GroupWakeLimiter();

  /** `group-wake` frames read per edge, a handful a minute. */
  readonly groupWakeReceived = new Map<string, RateWindow>();


  /** Store-and-forward for away contacts (WISP 404): items sealed into this device's own storage, picked up from the contact's. */
  holdStore: { key: string; store: HoldStore } | null = null;
  readonly hold: HoldEngine;


  // -- a restored copy whose turn could not be read (WISP 06 § A backup restored where a device set exists) ----------

  /** Where the check of a restored copy stands: reading every 30 seconds, or a tombstone found (the person decides). */
  restoreCheck: "checking" | "removed" | null = null;

  restoreTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * A 1:1 chat's row synced from my other device: stored, and a contact row in the "joined" words clears the chat's
   * `joinLooked` so the next start looks for it again.
   */
  async syncedChatMessage(linkId: string, message: StoredMessage): Promise<void> {
    await this.node.storage.putMessage(message);
    await this.node.chatOps.contactRowSynced(linkId, message);
    const live = this.node.links.get(linkId);
    if (live) {
      live.lastMessageAt = Math.max(live.lastMessageAt, message.timestamp);
      this.node.chatChanged(linkId);
    }
  }

  /**
   * Reads the turn at the address of the first device-set secret, from the DID key this copy holds: what the restore
   * could not read. No record: a profile of one device, and limited mode ends. A device active: the copy goes on
   * standby as a restored copy (a device signing key of its own in a free slot), and its screen offers Take over. A
   * tombstone: limited until the person starts it as a profile of its own. No answer: again in 30 seconds.
   */
  checkRestoredTurn(after = (this.node.constructor as typeof GhostlyNode).RESTORE_CHECK_EVERY_MS): void {
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    if (this.restoreCheck !== "checking") { this.restoreCheck = "checking"; this.node.metaChanged(); }
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = null;
      void this.node.readRestoredTurn().catch(() => "wait" as const).then((next) => {
        if (next === "wait" && !this.node.shuttingDown && this.node.limitedMode && this.restoreCheck === "checking") this.checkRestoredTurn();
      });
    }, after);
  }


  /** The read of a restored copy's turn in flight: one at a time, so two can never both write its standby record. */
  restoreReading: Promise<"wait" | "done"> | null = null;


  readRestoredTurn(): Promise<"wait" | "done"> {
    this.restoreReading ??= this.readRestoredTurnNow().finally(() => { this.restoreReading = null; });
    return this.restoreReading;
  }


  async readRestoredTurnNow(): Promise<"wait" | "done"> {
    if (this.node.shuttingDown || !this.node.limitedMode) return "done";
    const mark = await this.restoreMark();
    // The mark went (another page of this profile settled it): what that page decided holds; read the gate again.
    if (!isRestoreUnchecked(mark)) { this.restoreCheck = null; await this.node.leaveLimited().catch(() => {}); return "done"; }
    const seed = await this.node.did.deviceSetSeed();
    const peek = await peekTurn(firstDeviceSetSecret(seed), this.turnNetwork()).catch(() => null);
    if (this.node.shuttingDown) return "done";
    const check = restoreCheckOf(peek);
    if (check === "wait") return "wait";
    if (check === "single") {
      await this.clearRestoreMark();
      this.restoreCheck = null;
      await this.node.leaveLimited();
      return "done";
    }
    if (check === "removed") { this.restoreCheck = "removed"; this.node.metaChanged(); return "done"; }
    // A device runs the profile: this copy is on standby, as a restore that read the turn would have made it.
    const database = databaseName();
    try {
      const key = await createDeviceSigningKey(database);
      const verifier = await this.node.handoffVerifier().catch(() => null);
      await enrollDevice(database, "standby", { ...restoredStandby(undefined, seed, peek, key.publicKey, mark.name), signingKey: key.kind, ...(verifier ? { verifier } : {}) });
    } catch (error) { await forgetDevice(database).catch(() => {}); throw error; }
    await this.clearRestoreMark();
    const record = await readDeviceRecord(database).catch(() => null);
    await this.node.stopReplaced({ ...(record ? viewOf(record) : { state: "standby" as const }), reload: true });
    return "done";
  }


  async restoreMark(): Promise<unknown> {
    return wrap((await store(STORES.settings, "readonly")).get(RESTORE_UNCHECKED_KEY)).catch(() => null);
  }


  async clearRestoreMark(): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).delete(RESTORE_UNCHECKED_KEY));
  }


  /**
   * "Start it as a profile of its own" on a restored copy whose read found a tombstone (WISP 06 § A backup restored where
   * a device set exists, case 4): the person typed the profile's name on the page. The mark goes, and limited mode ends.
   */
  async deviceRestoreStartOwn(): Promise<void> {
    if (this.restoreCheck !== "removed") throw new Error("This copy is not waiting for that choice");
    await this.clearRestoreMark();
    this.restoreCheck = null;
    await this.node.leaveLimited();
  }


  limitedTimer: ReturnType<typeof setTimeout> | null = null;


  /**
   * The person turned the network on: an active device of a device set reads the turn before anything is dialled or
   * published (WISP 06 § When a device checks), as it does at start. False: it does not go online now (another device
   * took the turn, or no good read: limited mode, read again every 30 seconds).
   */
  async turnBeforeOnline(): Promise<boolean> {
    if (this.node.options.singleDevice || knownDeviceGate()?.state !== "active") return true;
    // Limited while the read is out: what the person does in those seconds (a message, a payment) cannot publish
    // before a good read says this device is still the active one. Cleared below on such a read.
    this.node.limitedMode = true;
    this.node.emitState();
    const outcome: { kind: string; restricted?: boolean } | null = await (async () => {
      const keeper = await openTurnKeeper(databaseName(), this.turnNetwork());
      return keeper ? keeper.check(true) : null;
    })().catch(() => null);
    if (outcome?.kind === "gated") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record) await this.node.stopReplaced(viewOf(record));
      return false;
    }
    if (outcome?.kind === "single" || outcome?.kind === "start" || (outcome?.kind === "go-on" && !outcome.restricted)) { this.node.limitedMode = false; this.node.noteGoodTurn(); return true; }
    this.readTurnWhileLimited();
    this.node.metaChanged();
    return false;
  }


  /**
   * The answer of the read at start (`NodeOptions.startCheck`), once the profile is loaded: another device took the turn,
   * and the engine stops having published nothing (the pages start again into the gate, where its device links run); no
   * good read, and it stays limited, reading every 30 seconds; else it starts properly, as it would have without the wait.
   */
  async afterStartCheck(check: Promise<StartCheck>): Promise<void> {
    const start = await check.catch((): StartCheck => ({ limited: true }));
    this.node.startChecking = false;
    if (this.node.shuttingDown) return;
    if (start.gated) { await this.node.stopReplaced({ ...start.gated, reload: true, keepUnlocked: true }); return; }
    if (start.limited) { this.node.metaChanged(); this.readTurnWhileLimited(); return; }
    // What the limited start kept as it was stored: the files of groups this device no longer has go, as at a full start.
    await this.node.groups.files?.sweep((await this.node.storage.getGroups()).map((group) => group.id)).catch(() => {});
    await this.node.leaveLimited(start.readAt ?? null).catch(() => {});
    if (!this.node.options.singleDevice && !this.node.limitedMode && this.node.networkOn && knownDeviceGate()?.state === "active") void this.node.startDeviceSet({ justRead: start.readAt !== undefined }).catch(() => {});
  }


  readTurnWhileLimited(after = 30_000): void {
    if (this.limitedTimer) clearTimeout(this.limitedTimer);
    this.limitedTimer = setTimeout(() => {
      this.limitedTimer = null;
      void (async () => {
        if (this.node.shuttingDown || !this.node.limitedMode) return;
        const outcome: { kind: string; restricted?: boolean } | null = await (async () => {
          const keeper = await openTurnKeeper(databaseName(), this.turnNetwork());
          return keeper ? keeper.check(true) : null;
        })().catch(() => null);
        if (this.node.shuttingDown) return;
        if (outcome?.kind === "gated") {
          const record = await readDeviceRecord(databaseName()).catch(() => null);
          if (record) await this.node.stopReplaced(viewOf(record));
          return;
        }
        if (outcome && (outcome.kind === "start" || (outcome.kind === "go-on" && !outcome.restricted))) {
          await this.node.leaveLimited().catch(() => {});
          if (!this.node.limitedMode && this.node.networkOn) void this.node.startDeviceSet({ justRead: true }).catch(() => {});
          return;
        }
        this.readTurnWhileLimited();
      })();
    }, after);
  }


  /**
   * Leaves limited mode after the first good turn read that says this device is the active one (WISP 06 § When a
   * device checks: "the first good one either starts the engine properly or stops the device"). What `start()` left
   * out runs now: the wallets, then every chat, the hold storage and the group entries, as when the person goes online.
   * `readAt`: when that read was made; null when it said nothing of the turn (no device set), which notes no good read.
   */
  async leaveLimited(readAt: number | null = Date.now()): Promise<void> {
    if (!this.node.limitedMode) return;
    // Called while `start()` still loads the chats, it waits: there is nothing to dial before they are loaded.
    if (!this.node.starting || !(await this.node.starting)) throw new Error("The engine did not start");
    if (!this.node.limitedMode) return;
    this.node.limitedMode = false;
    // Left on a good read that says this device is the active one.
    if (readAt !== null) this.node.noteGoodTurn(readAt);
    // A wallet that fails to start must not keep the chats from being dialled: the failure is reported after them.
    let failure: unknown = null;
    try {
      // Wallets that started already (the engine went limited when the person turned the network on) start once.
      if (!this.node.walletsStarted) {
        await this.node.startWallets();
        this.node.openStartedWallets();
      }
    } catch (error) { failure = error ?? new Error("The wallets did not start"); }
    // Companion sync, which the limited start left out as it did the wallets.
    if (this.node.options.enableAppCompanion !== false) await this.companion.start().catch(() => {});
    if (this.node.networkOn) {
      await this.node.transportOps.startLinks([...this.node.links.keys()]);
      this.hold.start();
      this.node.startGroupEntries();
      this.node.prepareSpare(STARTUP_QUIET_MS);
      this.node.announceOnline();
      void this.node.did.publishNow().catch(() => {});
      this.node.identities.networkBack();
    }
    this.node.emitState();
    if (failure) throw failure;
  }


  /** The single-writer wallets wait for a good turn read (`singleWriterTurn`); the next one opens them. */
  singleWritersWaiting = false;


  /**
   * Opens the wallets whose SDK database has one writer in the world (Fedimint, Spark and the Breez source, Ark, Bark),
   * once a good turn read under 60 seconds old says this device is the active one. Without one they wait, and the next
   * good read opens them. So they do while the wallets' home marks could not be read (`homesUnknown`): the first good
   * read of those opens them.
   */
  async openSingleWriters(): Promise<void> {
    if (!(await this.node.singleWriterTurn()) || this.node.walletOps.homesUnknown) { this.singleWritersWaiting = true; return; }
    if (this.node.shuttingDown) return;
    this.singleWritersWaiting = false;
    // Federations joined before: opened (and the notes a contact sent that an interruption left unredeemed, redeemed).
    void Promise.all(WALLET_NETWORKS.map((n) => this.node.fedimintWallets[n].ensureReady())).then(() => this.node.desk.resumeFedimint());
    for (const network of WALLET_NETWORKS) {
      // The Lightning sources the person set up (the Cashu mints need no network to connect).
      void this.node.lightnings[network].recover().then(() => this.node.lightnings[network].ensureReady());
      this.node.openWallets(network);
    }
  }


  /** When the last good turn read said this device is the active one (ms); null before one. */
  turnGoodAt: number | null = null;


  /** A good read said this device is the active one: single-writer wallets that waited for one open now. */
  noteGoodTurn(at = Date.now()): void {
    this.turnGoodAt = at;
    if (this.singleWritersWaiting && this.node.walletsStarted && !this.node.limitedMode) void this.node.openSingleWriters();
  }


  /**
   * Whether a single-writer wallet may open now (WISP 06 § When a device checks: before opening one, a good read under
   * 60 seconds old). A profile on one device has no turn. Otherwise the last good read counts while it is fresh; else
   * the turn is read now, and a read that says another device took over stops this one.
   */
  singleWriterTurn(): Promise<boolean> {
    // The wallets wait for the read however long it takes: they open on its answer, and nobody waits on them meanwhile.
    return this.confirmTurn({ within: null });
  }

  /** The turn read in flight for `confirmTurn`: callers at the same moment share it. */
  turnConfirming: Promise<boolean> | null = null;


  /** Whether this device needs no read now: a profile on one device has no turn, and a good read under 60 seconds old counts. */
  turnFresh(): boolean {
    if (this.node.options.singleDevice || knownDeviceGate()?.state !== "active") return true;
    return readWithin(this.turnGoodAt, Date.now(), 60_000);
  }


  /**
   * Whether this device may do what needs a good turn read under 60 seconds old (WISP 06 § When a device checks): open a
   * single-writer wallet, sign a group commit, take door duty. A fresh read counts; else the turn is read now (one read
   * for every caller of the moment), and a read that says another device took over stops this one. The answer waits
   * at most `within` ms (`TURN_CONFIRM_WAIT_MS` by default; no answer by then is no; null: as long as the read takes;
   * 0: not at all). A read still out goes on by itself, and a good one counts for the next ask.
   */
  async confirmTurn({ within = (this.node.constructor as typeof GhostlyNode).TURN_CONFIRM_WAIT_MS }: { within?: number | null } = {}): Promise<boolean> {
    if (this.turnFresh()) return true;
    if (this.node.limitedMode || !this.node.networkOn || this.node.shuttingDown) return false;
    const reading = this.turnConfirming ??= this.readTurnForAction().finally(() => { this.turnConfirming = null; });
    if (within === null) return reading;
    if (within <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), within); });
    try { return await Promise.race([reading, late]); } finally { clearTimeout(timer); }
  }


  async readTurnForAction(): Promise<boolean> {
    const outcome = await (async () => {
      const keeper = await (this.deviceLinks?.turnKeeper() ?? openTurnKeeper(databaseName(), this.turnNetwork()));
      return keeper ? keeper.check(false) : null;
    })().catch(() => null);
    if (outcome?.kind === "gated") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record) await this.node.stopReplaced(viewOf(record));
      return false;
    }
    if (outcome?.kind === "single" || outcome?.kind === "start" || (outcome?.kind === "go-on" && !outcome.restricted)) { this.turnGoodAt = Date.now(); return true; }
    return false;
  }


  /**
   * Says goodbye on every live session (`paired-bye`): the contacts end theirs now and watch for this app to come back,
   * instead of noticing a minute later. Synchronous: an app closing may have no time for anything after it.
   * `quitting`: the app quits (not a page that may be reloading), so a contact's call still ringing is declined too.
   */
  depart(options: { quitting?: boolean } = {}): void {
    for (const live of this.node.links.values()) live.link?.depart(options);
    // For the next start (`lastRunDeparted`). Not waited for: a stop takes longer than this write (its links' leave
    // packets go out first), and a page closing may not have the time anyway; that start then takes the contacts for
    // still holding their sessions, and only looks for their answers less often.
    void store(STORES.settings, "readwrite").then((settings) => committed(settings.put({ at: Date.now() }, DEPARTED_KEY))).catch(() => {});
  }


  /**
   * Whether this app's last run said goodbye (`depart`) as it ended. Not (a crash, a kill): a contact live with it then
   * still holds that session, and answers a resume only once it finds it gone (`GhostLinkOptions.resumeUnannounced`).
   * Read at start, and taken away, so a crash in this run is not taken for a goodbye.
   */
  lastRunDeparted = true;

  async takeDepartedMark(): Promise<boolean> {
    try {
      const mark = await wrap((await store(STORES.settings, "readonly")).get(DEPARTED_KEY));
      if (mark === undefined) return false;
      await committed((await store(STORES.settings, "readwrite")).delete(DEPARTED_KEY));
      return true;
    } catch {
      return true;
    }
  }


  /**
   * How far the clock of the device the profile moved from ran ahead of this one's (`DeviceRecord.releaseClockAhead`),
   * read at the first start after the move and taken off the record: the outboxes of this run read the deadlines that
   * clock stamped by it, and store them as this clock reads them. Undefined: no move, or one from an older giver.
   */
  async takeReleaseClock(): Promise<number | undefined> {
    if (this.node.options.singleDevice) return undefined;
    try {
      const database = databaseName();
      const ahead = (await readDeviceRecord(database))?.releaseClockAhead;
      if (ahead === undefined) return undefined;
      await amendDevice(database, (current) => (current.releaseClockAhead === undefined ? null : { releaseClockAhead: undefined }));
      return ahead;
    } catch {
      return undefined;
    }
  }


  // ---------- wake-up push (WISP 401 § Wake-up push) ----------

  async setWakeSubscription({ subscription }: { subscription: WakeSubscription | null }): Promise<void> {
    if (subscription) {
      checkPushEndpoint(subscription.endpoint);
      if (!/^[A-Za-z0-9_-]{80,100}$/.test(subscription.p256dh) || !/^[A-Za-z0-9_-]{20,24}$/.test(subscription.auth)) throw new Error("Not a push subscription");
      if (!vapidKeysMatch(subscription.vapid)) throw new Error("The VAPID keys are not a pair");
    }
    const before = this.node.settings.wake;
    // In a profile on several devices the subscription names this device, whose own it is (WISP 06 § Push and the
    // phone): it moves with the profile, and the other devices are told how to wake this one.
    const wake: WakeSubscription | null = subscription && {
      endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth, vapid: subscription.vapid, ...(this.ownDeviceKey ? { device: this.ownDeviceKey } : {}),
    };
    this.node.settings = { ...this.node.settings, wake: wake ?? undefined };
    if (!wake) delete this.node.settings.wake;
    void this.deviceLinks?.setOwnPush(subscription && { endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth, vapid: subscription.vapid }).catch(() => {});
    // Replaced or turned off: whoever held the old subscription can no longer post to it.
    delete this.node.settings.wakeRotate;
    delete this.node.settings.wakeHeldBy;
    await this.node.storage.putSettings(this.node.settings);
    for (const live of this.node.links.values()) {
      const edge = this.meshEdge(live.stored);
      if (!edge && (!live.stored.profile || live.stored.group)) continue;
      if (!subscription) {
        // Stopped: every contact told now forgets it; one away still has it, and its push service answers 410.
        if (before && edge) this.sendGroupWake(live, null);
        else if (before && live.link?.supportsWake) live.link.sendWake(null);
        if (live.stored.wakeToken) {
          live.stored = { ...live.stored, wakeToken: undefined };
          void this.node.storage.patchLink(live.stored.id, { wakeToken: undefined });
          if (edge && live.stored.group) this.node.groupChanged(live.stored.group);
          else if (!edge) this.node.chatChanged(live.stored.id);
        }
        continue;
      }
      // A new subscription is a new token everywhere: what anyone kept from before names nothing now.
      const hadToken = !!live.stored.wakeToken;
      live.stored = { ...live.stored, wakeToken: undefined };
      void this.node.storage.patchLink(live.stored.id, { wakeToken: undefined });
      if (hadToken) {
        if (edge && live.stored.group) this.node.groupChanged(live.stored.group);
        else if (!edge) this.node.chatChanged(live.stored.id);
      }
      void (edge ? this.node.shareGroupWake(live.stored.id) : this.node.shareWake(live.stored.id));
    }
    this.node.metaChanged();
  }


  setContactBlocked(params: { peerPubKeyZ32: string; blocked: boolean }): Promise<void> {
    // One at a time: each reads the list the one before kept. Two at once (a script, the CLI) both read it before the
    // subscription was replaced, and the later one saved over the other's key.
    const run = this.blocking.then(() => this.applyContactBlocked(params));
    this.blocking = run.catch(() => {});
    return run;
  }


  blocking: Promise<void> = Promise.resolve();


  async applyContactBlocked({ peerPubKeyZ32, blocked }: { peerPubKeyZ32: string; blocked: boolean }): Promise<void> {
    // Only a key in its one spelling, and only true or false: before, the word "false" blocked, and a word or a key named
    // again went in the list once more each time (which moves to the person's other devices), telling the contact again.
    if (!isZ32Key(peerPubKeyZ32)) throw new Error("Name the contact's key");
    if (typeof blocked !== "boolean") throw new Error("Blocked is true or false");
    const list = blockedKeys(this.node.settings.blockedContacts);
    if (list.includes(peerPubKeyZ32) === blocked) return;
    const chats = [...this.node.links.values()].filter(({ stored }) => stored.profile && !stored.group && stored.peerPubKeyZ32 === peerPubKeyZ32);
    // A contact told to forget the subscription may keep it anyway: as for a muted chat, the app replaces it.
    if (blocked && chats.some(({ stored }) => stored.wakeToken)) await this.node.rotateWake();
    // Read again: another call may have changed the list while the wake rotated.
    const now = blockedKeys(this.node.settings.blockedContacts);
    const next = blocked ? (now.includes(peerPubKeyZ32) ? now : [...now, peerPubKeyZ32]) : now.filter(key => key !== peerPubKeyZ32);
    // Here before the write, as every other settings write saves the whole of `settings` and would leave it out.
    const before = this.node.settings.blockedContacts;
    this.node.settings = { ...this.node.settings, blockedContacts: next };
    if (!next.length) delete this.node.settings.blockedContacts;
    const mine = this.node.settings.blockedContacts;
    try {
      await this.node.storage.putSettings(this.node.settings);
    } catch (error) {
      // Not saved, so not kept here either: a block held for this session alone, and a second try found it already there
      // and saved nothing. Unless another call changed the list since: that one's list stays.
      if (this.node.settings.blockedContacts === mine) {
        this.node.settings = { ...this.node.settings, blockedContacts: before };
        if (!before) delete this.node.settings.blockedContacts;
      }
      throw error;
    }
    for (const live of chats) {
      // Its apps here stop reaching it, and theirs read as closed (open again once unblocked).
      this.node.appOps.appsBlocked(live.stored.id, live, blocked);
      // An offer heard before the block rings no more, and holds no handoff back.
      if (blocked) this.offersWaiting.delete(live.stored.id);
      if (blocked && live.stored.wakeToken) { live.stored = { ...live.stored, wakeToken: undefined }; await this.node.storage.patchLink(live.stored.id, { wakeToken: undefined }); }
      // Blocked: the contact forgets how to wake this app (now, or on its next session); unblocked: it gets a new token.
      await this.node.shareWake(live.stored.id);
    }
    // A group's invitation over the chat says whether its contact is blocked (`GroupView.invitation.blocked`).
    for (const live of this.node.links.values()) {
      if (!live.stored.group && live.stored.peerPubKeyZ32 === peerPubKeyZ32) {
        // Its files still coming are held (or go on) where they stand, and hold the room again or no more.
        this.node.fileDesk.blockChanged(live.stored.id);
        this.node.stateSnapshot.contactNamed(live.stored.id);
      }
    }
    // My invitations still unanswered over the chats are taken back: their accept would be dropped, and each held a place.
    if (blocked) await this.node.groups.takeBackBlocked().catch(() => {});
    // Its shared services: answers still on their way stop, and every link advertises again (none to it while blocked).
    this.node.appOps.servicesChanged();
  }


  /** A 1:1 chat whose contact is blocked here (`setContactBlocked`): nothing it sends is taken. */
  blockedChat(stored: StoredLink | undefined): boolean {
    return !!stored && !stored.group && !!stored.peerPubKeyZ32 && !!this.node.settings.blockedContacts?.includes(stored.peerPubKeyZ32);
  }


  async setWakeMuted({ linkId, muted }: { linkId: string; muted: boolean }): Promise<void> {
    if (linkId.startsWith("group:")) return this.node.setGroupWakeMuted(linkId.slice("group:".length), muted);
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile || live.stored.group || !!live.stored.wakeMuted === muted) return;
    // A contact told to forget the subscription may keep it anyway: the app replaces it.
    if (muted && live.stored.wakeToken) await this.node.rotateWake();
    live.stored = { ...live.stored, wakeMuted: muted || undefined, ...(muted && { wakeToken: undefined }) };
    await this.node.storage.patchLink(linkId, { wakeMuted: muted || undefined, ...(muted && { wakeToken: undefined }) });
    // Muted: the contact forgets it now if live, else on the next session; unmuted: a new token goes to it.
    await this.node.shareWake(linkId);
    this.node.chatChanged(linkId);
  }


  /**
   * The page found that the profile's subscription is this browser's own (its endpoint is the one the browser holds):
   * in a profile on several devices it names this device from now on, and the other devices learn how to wake it
   * (WISP 06 § Push and the phone). For a subscription made before the profile had a device set. Nothing otherwise.
   */
  async wakeConfirm({ endpoint }: { endpoint: string }): Promise<void> {
    const wake = this.node.settings.wake;
    if (!wake || wake.endpoint !== endpoint || !this.ownDeviceKey) return;
    if (wake.device !== this.ownDeviceKey) {
      this.node.settings = { ...this.node.settings, wake: { ...wake, device: this.ownDeviceKey } };
      await this.node.storage.putSettings(this.node.settings);
      this.node.metaChanged();
    }
    await this.deviceLinks?.setOwnPush(wake).catch(() => {});
  }


  /**
   * Another device of the set shared its push target, or said it has none (`device-wake`): the profile's target follows
   * the rules of `profileWakeAfter`, and contacts get the new one under the tokens they hold, so that device's push
   * worker still knows each chat.
   */
  async deviceWakeReceived(from: string, target: WakeTarget | null): Promise<void> {
    if (!this.ownDeviceKey || this.node.shuttingDown) return;
    // Only a device the set lists now: a removed one's subscription must not come back to the contacts.
    const record = await readDeviceRecord(databaseName()).catch(() => null);
    if (!record?.deviceSet.some((slot) => slot?.key === from)) return;
    const before = this.node.settings.wake;
    // A new subscription asked of `from` (`wakeRenew`) is done once it shares another endpoint than the one to replace.
    const asked = this.node.settings.wakeRenew?.[from];
    if (asked !== undefined && (!target || target.endpoint !== asked)) {
      const { [from]: _done, ...rest } = this.node.settings.wakeRenew!;
      this.node.settings = { ...this.node.settings, wakeRenew: Object.keys(rest).length ? rest : undefined };
      if (!this.node.settings.wakeRenew) delete this.node.settings.wakeRenew;
      this.renewAsked.delete(from);
      await this.node.storage.putSettings(this.node.settings);
    }
    const { next, changed } = profileWakeAfter(before, from, target, this.ownDeviceKey);
    // That device replaced (or dropped) the subscription the profile handed out: whoever held the old one reaches nothing.
    if (changed) await this.replaceProfileWake(next, { rotated: before?.device === from && (!target || target.endpoint !== before.endpoint) });
  }


  /** The subscription this device's record keeps as its own becomes the profile's, when the profile has another device's. */
  async ownWakeWins(): Promise<void> {
    if (!this.ownDeviceKey || this.node.options.singleDevice) return;
    const own = (await readDeviceRecord(databaseName()))?.push?.own;
    if (!own || this.node.settings.wake?.device === this.ownDeviceKey) return;
    // A new subscription still asked of that device stays asked (`wakeRenew`): a contact may hold its old one.
    await this.replaceProfileWake({ endpoint: own.e, p256dh: own.p, auth: own.a, vapid: { publicKey: own.vp, privateKey: own.vk }, device: this.ownDeviceKey });
  }


  /**
   * The profile's push target replaced by another device's (or gone), every chat's token kept. `rotated`: the one it
   * replaces no longer exists (its device made a new one, or none), so a new subscription asked for it is done.
   */
  async replaceProfileWake(next: WakeSubscription | undefined, { rotated = false }: { rotated?: boolean } = {}): Promise<void> {
    const hadWake = !!this.node.settings.wake;
    this.node.settings = { ...this.node.settings, wake: next };
    if (!next) delete this.node.settings.wake;
    if (rotated || !next) delete this.node.settings.wakeRotate;
    await this.node.storage.putSettings(this.node.settings);
    const wakeToggled = hadWake !== !!next;
    for (const live of this.node.links.values()) {
      const edge = this.meshEdge(live.stored);
      if (!edge && (!live.stored.profile || live.stored.group)) continue;
      if (wakeToggled && live.stored.wakeToken) {
        if (edge && live.stored.group) this.node.groupChanged(live.stored.group);
        else if (!edge) this.node.chatChanged(live.stored.id);
      }
      if (!next) { if (edge) this.sendGroupWake(live, null); else if (live.link?.supportsWake) live.link.sendWake(null); continue; }
      void (edge ? this.node.shareGroupWake(live.stored.id) : this.node.shareWake(live.stored.id));
    }
    this.node.metaChanged();
  }


  /**
   * Someone who held this profile's subscription should no longer reach it (a contact deleted or muted, a device
   * removed): it is replaced (`wakeRotate`). This device's own, by its page. Another device's (the phone's, handed out
   * while this desktop is active), by that device: it is asked over the device link (`wakeRenew`, said again on each
   * session until it shares a new one), and `wakeRotate` stays until then (WISP 06 § Push and the phone).
   */
  async rotateWake(): Promise<void> {
    const wake = this.node.settings.wake;
    if (!wake) return;
    const owner = wake.device && wake.device !== this.ownDeviceKey ? wake.device : undefined;
    const ask = owner !== undefined && this.node.settings.wakeRenew?.[owner] !== wake.endpoint;
    if (this.node.settings.wakeRotate && !ask) return;
    this.node.settings = { ...this.node.settings, wakeRotate: true, ...(ask ? { wakeRenew: { ...this.node.settings.wakeRenew, [owner!]: wake.endpoint } } : {}) };
    await this.node.storage.putSettings(this.node.settings);
    if (ask) { this.renewAsked.delete(owner!); this.askDeviceRenewals(); }
  }


  /** Devices asked for a new subscription on their link's current session. */
  readonly renewAsked = new Set<string>();


  /** Asks each device that still owes a new subscription, once per session of its link. */
  askDeviceRenewals(): void {
    const links = this.deviceLinks;
    if (!links) return;
    for (const key of Object.keys(this.node.settings.wakeRenew ?? {})) {
      if (!links.live(key)) { this.renewAsked.delete(key); continue; }
      if (this.renewAsked.has(key)) continue;
      // Marked before it goes, so a second call meanwhile asks nothing more; unmarked when it did not go.
      this.renewAsked.add(key);
      void links.askRenew(key).then((sent) => { if (!sent) this.renewAsked.delete(key); }, () => this.renewAsked.delete(key));
    }
  }


  /** What each device was last told of the chats' tokens, by its signing key. */
  readonly sentTokens = new Map<string, string>();


  /**
   * Tells each other device which chats' tokens the profile hands out (`device-tokens`): the push worker of a standby
   * shows a notice only for those, so a chat deleted or muted here stays quiet there too. Said when it changes, and on
   * each session of a link.
   */
  syncDeviceTokens(): void {
    const links = this.deviceLinks;
    if (!links || !this.ownDeviceKey) return;
    // A muted group's edges may still hold a token (one the member keeps, an edge stored before the mute): never handed out.
    const mutedGroups = new Set(this.node.settings.wakeMutedGroups ?? []);
    const tokens = [...new Set([...this.node.links.values()].flatMap((live) => (live.stored.wakeToken && !live.stored.wakeMuted && !(live.stored.group && mutedGroups.has(live.stored.group)) ? [live.stored.wakeToken] : [])))].sort().slice(0, MAX_ALLOWED_TOKENS);
    const said = JSON.stringify(tokens);
    for (const view of links.views()) {
      if (view.earlier) continue;
      if (view.status !== "live") { this.sentTokens.delete(view.key); continue; }
      if (this.sentTokens.get(view.key) === said) continue;
      // Marked before it goes, as `askDeviceRenewals` does; unmarked when it did not go, unless a newer list took its place.
      const key = view.key;
      this.sentTokens.set(key, said);
      const unsent = () => { if (this.sentTokens.get(key) === said) this.sentTokens.delete(key); };
      void links.sendTokens(key, tokens).then((sent) => { if (!sent) unsent(); }, unsent);
    }
  }


  /**
   * Tells the contact how to wake this app, under this chat's token, once both sides offer `wake/1`; for a muted chat,
   * to forget it (said on every session: the contact may have been away when the chat was muted).
   */
  async shareWake(linkId: string): Promise<void> {
    const live = this.node.links.get(linkId);
    const own = this.node.settings.wake;
    if (!live?.link?.supportsWake) return;
    if (live.stored.wakeMuted || this.blockedChat(live.stored)) { live.link.sendWake(null); return; }
    if (!own) return;
    let token = live.stored.wakeToken;
    if (!token) {
      token = newWakeToken();
      live.stored = { ...live.stored, wakeToken: token };
      await this.node.storage.patchLink(linkId, { wakeToken: token });
      this.node.chatChanged(linkId);
    }
    // Unless turned off, the contact is asked to say when it comes online while this app is closed (`o`). Not while
    // the subscription is another device's of this profile (WISP 06 § Push and the phone): that device is on standby
    // and shows no online notice, and a push that shows nothing may cost it the subscription in Safari.
    const online = this.node.settings.wakeOnline !== false && wakeOwnerOf(own, this.ownDeviceKey) !== "away";
    live.link.sendWake({ ...own, token, ...(online && { online: true as const }) });
  }


  /**
   * Whether paired contacts are asked for an online notice (Settings → Notifications, on by default). Each live one is
   * told again now; one away hears it on its next session, and until then may still send one, which shows.
   */
  async setWakeOnline({ on }: { on: boolean }): Promise<void> {
    if ((this.node.settings.wakeOnline !== false) === on) return;
    this.node.settings = { ...this.node.settings, wakeOnline: false };
    if (on) delete this.node.settings.wakeOnline;
    await this.node.storage.putSettings(this.node.settings);
    for (const live of this.node.links.values()) if (live.stored.profile && !live.stored.group) await this.node.shareWake(live.stored.id);
    this.node.metaChanged();
  }


  onlineTimer: ReturnType<typeof setTimeout> | undefined;


  /**
   * This app came online (it started, or its network came back): once the chats had `WAKE_ONLINE_DELAY_MS` to go live,
   * the contacts still away that asked are told (`sayOnline`). A contact whose app is open goes live and is not pushed.
   */
  announceOnline(): void {
    clearTimeout(this.onlineTimer);
    this.onlineTimer = setTimeout(() => { this.onlineTimer = undefined; this.node.sayOnline(); }, WAKE_ONLINE_DELAY_MS);
  }


  /**
   * An online wake-up (WISP 401 § Wake-up push, revision 2026-10-27) to each paired contact that asked for one, whose
   * chat is not live: at most one per contact per `WAKE_ONLINE_INTERVAL_MS`, counted across restarts, since a restart is
   * what says it. Apart from the message wake-ups' limit, so it never holds one back. A muted chat's contact shared no
   * target; a group's edge is never told. `WAKE_ONLINE_BATCH` at a time, the rest a `WAKE_ONLINE_BATCH_MS` later (those
   * still away then), so a push relay's minute keeps room for the message and call wake-ups. None while this profile does
   * not share when it is online (`sharePresence`), nor while the host says this run is not online to them (`onlineNotices`).
   */
  sayOnline(now = Date.now()): void {
    if (!this.node.networkOn || this.node.shuttingDown || this.node.settings.sharePresence === false || this.node.options.onlineNotices?.() === false) return;
    let sent = 0;
    for (const live of this.node.links.values()) {
      const { id, peerWake: target, profile, group, onlineWokeAt } = live.stored;
      if (!target?.online || !profile || group || live.link?.isDataLinkOpen) continue;
      if (onlineWokeAt !== undefined && onlineWokeAt <= now && now - onlineWokeAt < WAKE_ONLINE_INTERVAL_MS) continue;
      if (sent === WAKE_ONLINE_BATCH) {
        clearTimeout(this.onlineTimer);
        this.onlineTimer = setTimeout(() => { this.onlineTimer = undefined; this.node.sayOnline(); }, WAKE_ONLINE_BATCH_MS);
        return;
      }
      sent += 1;
      live.stored = { ...live.stored, onlineWokeAt: now };
      void this.node.storage.patchLink(id, { onlineWokeAt: now });
      this.postWake(id, target, "online");
    }
  }


  // ---------- wake-up push in private groups (WISP 902 · Group Mesh § Wake-up push) ----------

  /** An edge of a private group: where a member shares how to wake it. A community has none between two members. */
  meshEdge(stored: StoredLink): boolean {
    return !!stored.group && !!stored.groupPeer && !stored.groupEntry && !this.node.groups.isCommunityGroup(stored.group);
  }


  /**
   * A group's roster changed, or I am out of it: a member that holds this profile's subscription with no edge left
   * (a group on hubs dropped it) and is no longer in the group, or a group I left or forgot, replaces it.
   */
  groupMembersChanged(groupId: string): void {
    this.node.groupOps.quietOutsideEdges(groupId);
    this.node.groupEdits.membersChanged(groupId);
    // An open escrow proposal of mine reaches a member let in after it (WISP 208 § 4.1).
    this.node.escrowOps.groupMembersChanged(groupId);
    const holders = this.node.settings.wakeHeldBy?.[groupId];
    if (!holders?.length) return;
    const members = this.node.membership(groupId)?.members;
    if (members && holders.every(key => members.has(key))) return;
    void this.node.rotateWake().then(() => this.node.metaChanged());
  }


  /**
   * A group I left or forgot: its history is gone here, and the pages' copy goes too (an empty history, sent in order
   * with what came before). A page hears only what changes in a history it holds: a community left and joined again
   * by its link showed its old history under the new messages until a reload (bug hunt r5b, 2026-09-29).
   */
  groupHistoryGone(groupId: string): void {
    const linkId = `group:${groupId}`;
    // Every way a group ends here comes by: what its edits kept of each edge goes, as with `forgetGroup`, and what its
    // payment notes kept (a membership under the same id later, by its link or another group's, inherits none).
    this.node.groupEdits.forget(groupId);
    this.node.groupPayments.forget(groupId);
    this.node.newestAt.delete(linkId);
    this.node.lateAt.delete(linkId);
    for (const clock of this.node.clockLeads.keys()) if (clock.startsWith(`${linkId} `)) this.node.clockLeads.delete(clock);
    this.node.placedAt.delete(linkId);
    this.node.quoteSweeps.forget(linkId);
    this.node.chatOps.clearUnresolvedQuotes(linkId);
    this.node.quotesIndexed.delete(linkId);
    this.node.chatOps.quotesOverflowed.delete(linkId);
    this.node.reactionNotes.delete(linkId);
    this.node.reactionNotesBefore.delete(linkId);
    this.node.reactionNotesWhole.delete(linkId);
    // And what the reactions kept of it: joined again by its link (the same id, the same member keys), the catch-up
    // hands back the members' reactions, and each member's newest ones, still counted as taken, came back stale.
    this.node.reactions.forget(linkId);
    this.node.chatOps.chatSearch.forget(linkId);
    this.node.chatOps.forgetCardPresses(linkId);
    this.node.appOps.appShelf?.forgetScope(linkId);
    this.node.events.onMessages(linkId, []);
    // Its mute goes too, as the page's does: joined again under the id, it is not muted. Not through
    // `setGroupWakeMuted`, which would hand the members of a group just left a new token. A mute asked for before
    // this, still waiting, is dropped by the count.
    this.groupEnds.set(groupId, (this.groupEnds.get(groupId) ?? 0) + 1);
    const muted = this.node.settings.wakeMutedGroups;
    if (muted?.includes(groupId)) {
      const next = muted.filter(id => id !== groupId);
      this.node.settings = { ...this.node.settings, wakeMutedGroups: next };
      if (!next.length) delete this.node.settings.wakeMutedGroups;
      void this.node.storage.putSettings(this.node.settings);
    }
    // The lines of my payments in it went too: ecash not taken yet is offered back on the Wallet page.
    this.node.walletOps.awaitingSoon();
  }


  setGroupWakeMuted(groupId: string, muted: boolean): Promise<void> {
    // A group no longer held here (left, deleted) is not muted: nothing is saved, and joined again it starts unmuted,
    // as one whose mute went when it ended. An unmute goes on: it clears a mute left over for it.
    if (muted && !this.node.groups.holds(groupId)) return Promise.resolve();
    // One at a time: each reads the list the one before kept. Two at once both read it before the subscription was
    // replaced, and the later one saved over the other's group.
    // A group that ends before its turn (or during its own wait) is not muted: joined again, it would come back muted.
    const ends = this.groupEnds.get(groupId);
    const run = this.groupMuting.then(() => this.groupEnds.get(groupId) === ends ? this.applyGroupWakeMuted(groupId, muted, ends) : undefined);
    this.groupMuting = run.catch(() => {});
    return run;
  }


  groupMuting: Promise<void> = Promise.resolve();

  /** How many times each group ended here (`groupHistoryGone`): a mute asked for before its group's end is dropped. */
  groupEnds = new Map<string, number>();


  /** At start, once the groups are read: the mutes of groups not held here go (`setGroupWakeMuted` saves none now). */
  async dropUnheldGroupMutes(): Promise<void> {
    const muted = this.node.settings.wakeMutedGroups ?? [];
    const next = muted.filter(id => this.node.groups.holds(id));
    if (next.length === muted.length) return;
    this.node.settings = { ...this.node.settings, wakeMutedGroups: next };
    if (!next.length) delete this.node.settings.wakeMutedGroups;
    await this.node.storage.putSettings(this.node.settings);
  }


  async applyGroupWakeMuted(groupId: string, muted: boolean, ends: number | undefined): Promise<void> {
    if ((this.node.settings.wakeMutedGroups ?? []).includes(groupId) === muted) return;
    // Members told to forget the subscription may keep it anyway: as for a muted chat, the app replaces it.
    // Those whose edges a group on hubs dropped hold it too, with no edge left to tell them.
    if (muted && ([...this.node.links.ofGroup(groupId)].some(live => this.meshEdge(live.stored) && live.stored.wakeToken) || this.node.settings.wakeHeldBy?.[groupId]?.length)) await this.node.rotateWake();
    if (this.groupEnds.get(groupId) !== ends) return;
    // Read after the wait: a muted group that ended meanwhile (`groupHistoryGone`) took its mute with it.
    const list = this.node.settings.wakeMutedGroups ?? [];
    const next = muted ? [...list.filter(id => id !== groupId), groupId] : list.filter(id => id !== groupId);
    this.node.settings = { ...this.node.settings, wakeMutedGroups: next.length ? next : undefined };
    if (!next.length) delete this.node.settings.wakeMutedGroups;
    await this.node.storage.putSettings(this.node.settings);
    for (const live of this.node.links.values()) {
      if (live.stored.group !== groupId || !this.meshEdge(live.stored)) continue;
      // Muted: every member forgets it (now, or when its edge opens); unmuted: each gets a new token.
      if (live.stored.wakeToken) { live.stored = { ...live.stored, wakeToken: undefined }; await this.node.storage.patchLink(live.stored.id, { wakeToken: undefined }); }
      await this.node.shareGroupWake(live.stored.id);
    }
    this.node.groupChanged(groupId);
  }


  sendGroupWake(live: LiveLink, target: WakeTarget | null): void {
    if (!live.link?.groupsSupport) return;
    // An older member's app drops a frame it does not know.
    try { live.link.sendGroupFrame(groupWakeFrame(live.stored.group!, target)); } catch { /* the edge closed: said again when it opens */ }
  }


  /**
   * Tells the member at the other end of this edge how to wake this app, under this edge's token; in a muted group, to
   * forget it (said whenever the edge opens: the member may have been away when the group was muted).
   */
  async shareGroupWake(linkId: string): Promise<void> {
    const live = this.node.links.get(linkId);
    const own = this.node.settings.wake;
    if (!live?.link?.groupsSupport || !this.meshEdge(live.stored) || this.node.groupOps.outsideEdge(linkId)) return;
    if (this.node.settings.wakeMutedGroups?.includes(live.stored.group!)) { this.sendGroupWake(live, null); return; }
    if (!own) return;
    let token = live.stored.wakeToken;
    if (!token) {
      token = newWakeToken();
      live.stored = { ...live.stored, wakeToken: token };
      await this.node.storage.patchLink(linkId, { wakeToken: token });
      this.node.chatChanged(linkId);
    }
    this.sendGroupWake(live, { ...own, token });
  }


  /** A `group-wake` frame on an edge: the member it is pinned to shares how to wake it, or says to forget it. */
  receiveGroupWake(linkId: string, frame: Record<string, unknown>): void {
    const live = this.node.links.get(linkId);
    if (!live || !this.meshEdge(live.stored) || this.node.groupOps.outsideEdge(linkId)) return;
    let window = this.groupWakeReceived.get(linkId);
    if (!window) this.groupWakeReceived.set(linkId, window = new RateWindow(GROUP_WAKE_RECEIVE_LIMIT, 60_000));
    if (!window.take()) return;
    const target = parseGroupWakeFrame(frame, live.stored.group!);
    if (target === undefined) return;
    // Said again each time the edge opens: the same target is not written again. No view shows an edge's target, so
    // the group is not drawn again for it.
    if (canonicalJson(target ?? null) === canonicalJson(live.stored.peerWake ?? null)) return;
    live.stored = { ...live.stored, peerWake: target ?? undefined };
    void this.node.storage.patchLink(linkId, { peerWake: target ?? undefined });
  }


  /**
   * A message of mine in a private group names members: each one it names by key, that shared how and that I cannot
   * reach now, is woken, within the limits. Never waits, never fails the send.
   */
  wakeMentioned(groupId: string, text: string, mentions: readonly GroupMention[]): void {
    if (!mentions.length || !this.node.networkOn || this.node.groups.isCommunityGroup(groupId)) return;
    const edges = this.node.groupOps.memberEdges(groupId), takenAt = Date.now();
    const wakes = groupWakes({
      group: groupId, mentions, text, limiter: this.groupWakeLimiter, now: takenAt,
      target: member => { const id = edges.get(member); return id ? this.node.links.get(id)?.stored.peerWake && id : undefined; },
      reachable: member => this.node.groups.reachable(groupId, member),
    });
    // One that did not reach the push service is not the member's wake-up, as a contact's (`wakePeer`).
    for (const { member, target: linkId } of wakes) this.postWake(linkId, this.node.links.get(linkId)!.stored.peerWake!, "message", () => this.groupWakeLimiter.missed(member, takenAt));
  }


  /** The contact is away: one wake-up, if it shared how and none went to it lately. Never waits, never fails a send. */
  wakePeer(live: LiveLink, kind: WakeKind = "message"): void {
    const target = live.stored.peerWake, linkId = live.stored.id;
    if (!target || !live.stored.profile || live.stored.group || !this.node.networkOn) return;
    const limiter = kind === "call" ? this.callWakeLimiter : this.wakeLimiter, takenAt = Date.now();
    if (!limiter.take(linkId, takenAt)) return;
    // One that did not reach the push service is not the contact's wake-up: the next message's may go a little later.
    this.postWake(linkId, target, kind, () => limiter.missed(linkId, takenAt));
  }


  /**
   * Posts one wake-up to the target a link holds; a subscription gone (404, 410) is forgotten. `missed`: it did not
   * reach the push service (no network, the relay did not forward it, or the service answered 429 or 5xx).
   */
  postWake(linkId: string, target: WakeTarget, kind: WakeKind, missed?: () => void): void {
    let request: PushRequest;
    try { request = wakeRequest(target, Date.now(), kind); } catch { return; }
    void this.postPush(request).then((status) => {
      if (status === 429 || status >= 500) missed?.();
      // The subscription is gone (the contact turned it off, or its browser dropped it): forget it until it shares a new one.
      if ((status === 404 || status === 410) && this.node.links.get(linkId)?.stored.peerWake?.endpoint === target.endpoint) {
        const current = this.node.links.get(linkId)!;
        current.stored = { ...current.stored, peerWake: undefined };
        void this.node.storage.patchLink(linkId, { peerWake: undefined });
        this.node.chatChanged(linkId);
      }
    }).catch(() => { missed?.(); /* no network, or refused and no relay: the message still waits for the contact */ });
  }


  /**
   * A call to a contact whose app is closed (WISP 401 § Wake-up push, calls): one "call" wake-up, so its app shows
   * "Incoming call"; the caller waits for the chat to go live and calls then. True when the contact can be woken
   * this way (it shared a target and the chat is not live), whether or not a push went just now (one per 30 s).
   */
  async wakeForCall({ linkId }: { linkId: string }): Promise<boolean> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.peerWake || !live.stored.profile || live.stored.group || live.link?.isDataLinkOpen || !this.node.networkOn) return false;
    this.node.wakePeer(live, "call");
    // It is looked for at once too: the woken app answers on the DHT first.
    live.link?.session.pollNow();
    return true;
  }


  /**
   * Posts a wake-up: the host's way, or `fetch`, then the push relay when a page may not post it itself. A relay that
   * answers but not as a push relay is kept for the pages (`EngineState.pushRelayRefused`) until it forwards one; a
   * relay that cannot be reached at all (offline, timed out) is not, as a page cannot tell that from being offline.
   */
  async postPush(request: PushRequest): Promise<number> {
    const relay = this.node.settings.pushRelay;
    try {
      return await postPush(request, {
        pushSend: this.node.options.pushSend, relay,
        relayed: () => { if (this.pushRelayRefusal?.url === relay) { this.pushRelayRefusal = undefined; this.node.metaChanged(); } },
      });
    } catch (error) {
      if (error instanceof PushRelayRefusal && relay) {
        this.pushRelayRefusal = { url: relay, at: Date.now(), http: error.http, ...(error.text !== undefined && { text: error.text }) };
        this.node.metaChanged();
      }
      throw error;
    }
  }


  /** The contact is away, and both sides chose to hold what is sent meanwhile (WISP 404). */
  holdingFor(live: LiveLink): boolean {
    // Holding dials nobody: it works in DHT only too (WISP 404, revision 0.2).
    return !!live.stored.profile && !!live.link && !live.link.isDataLinkOpen && this.hold.canHold(live.stored.id);
  }


  /** Store-and-forward in one chat: offered in the handshake, told to a connected contact at once. */
  async setChatHold({ linkId, enabled }: { linkId: string; enabled: boolean }): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile || typeof enabled !== "boolean") throw new Error("Held messages need a paired chat");
    await this.hold.setEnabled(linkId, enabled);
    live.link?.setHoldSupport(enabled, live.stored.hold?.outSeq);
    this.node.capsChanged(linkId);
    this.node.chatChanged(linkId);
  }


  /** A held item's fate, on its message: stored for the contact (with the item's place in the mailbox), failed, or picked up. */
  noteHold(linkId: string, messageId: string, state: "sending" | "held" | "delivered" | "failed", error?: string): Promise<void> {
    const now = Date.now(), entry = this.node.links.get(linkId)?.stored.hold?.outbox.find(e => e.messageId === messageId);
    const facts = entry && { seq: entry.seq, bytes: entry.bytes, expires: entry.expires };
    if (state === "held") return this.node.chatOps.noteDetails(linkId, messageId, details => ({ ...withSend(details, { at: now, path: "hold", result: "sent" }), heldAt: now, sentAt: now,
      wire: { ...details.wire, frame: "GHLD bundle", protocol: "hold/1", ...(facts?.bytes && { wireBytes: facts.bytes }) }, ...(facts && { hold: facts }) }));
    if (state === "failed") return this.node.chatOps.noteDetails(linkId, messageId, details => withSend(details, { at: now, path: "hold", result: "failed", ...(error && { error }) }));
    if (state === "delivered") return this.node.chatOps.noteDetails(linkId, messageId, details => ({ ...details, receiptAt: now }));
    return Promise.resolve();
  }


  /** The floor of the group send counters (WISP 06 § Raised counters): 0 until a copy from older state raised it. */
  counterFloor = 0;

  /** Groups whose admin work is off on this device since a forced takeover or a restore. */
  groupAdminOff = new Set<string>();


  /**
   * Raises the counters a copy from older state must raise, once (`devices/raise.ts`): the raise a forced takeover wrote
   * into the device record with `active`, or the one a restore wrote into the profile's settings. Then reads the floor
   * and the groups whose admin work is off. A profile that never took over or was restored raises nothing.
   */
  async raiseCounters(): Promise<void> {
    let fromRecord: PendingRaise | null = null;
    if (!this.node.options.singleDevice && typeof indexedDB !== "undefined") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record?.raise && isPendingRaise(record.raise)) fromRecord = record.raise;
    }
    const settings = await store(STORES.settings, "readonly");
    const [pendingRow, raiseRow, offRow] = await Promise.all([PENDING_RAISE_KEY, COUNTER_RAISE_KEY, GROUP_ADMIN_OFF_KEY].map((key) => wrap(settings.get(key))));
    const pending = fromRecord ?? (isPendingRaise(pendingRow) ? pendingRow : null);
    let floor = isCounterRaise(raiseRow) ? raiseRow.floor : 0;
    let off = isGroupAdminOff(offRow) ? offRow.groups : [];
    if (pending) {
      const result = await applyCounterRaise(await openDb(), pending);
      console.info(`[devices] counters raised after a ${pending.why}: floor ${result.floor}, ${result.links} chats, ${result.parked} payments parked`);
      floor = result.floor;
      const after = await wrap((await store(STORES.settings, "readonly")).get(GROUP_ADMIN_OFF_KEY));
      off = isGroupAdminOff(after) ? after.groups : off;
      // Raised: the record's note goes. A crash before this write finds the raise done (its id is stored) and only clears it.
      if (fromRecord) await amendDevice(databaseName(), { raise: undefined });
    }
    this.counterFloor = floor;
    this.groupAdminOff = new Set(off);
  }


  /**
   * "Manage groups from this device" (WISP 06 § Forced takeover): turns admin work on again in one group after a forced
   * takeover or a restore, or off. The person accepts, by turning it on, that a change the device it replaced made to
   * the group after this copy's state is not here.
   */
  async setGroupManage({ groupId, on }: { groupId: string; on: boolean }): Promise<void> {
    if (typeof groupId !== "string" || !groupId) throw new Error("Name the group");
    const next = new Set(this.groupAdminOff);
    if (on) next.delete(groupId); else next.add(groupId);
    await committed((await store(STORES.settings, "readwrite")).put({ at: Date.now(), groups: [...next].sort() }, GROUP_ADMIN_OFF_KEY));
    this.groupAdminOff = next;
    this.node.groupChanged(groupId);
  }


  /** The password proof's verifier, copied beside the device state, where a standby checks a forced takeover with it. */
  async syncDeviceVerifier(): Promise<void> {
    if (this.node.options.singleDevice) return;
    const record = await readDeviceRecord(databaseName()).catch(() => null);
    if (!record || record.state !== "active") return;
    // The record holds what the settings hold, and nothing once they hold none: a verifier left here would go on
    // checking a password the person changed. Settings that cannot be read change nothing (the caller drops the error).
    const verifier = await this.node.handoffVerifier();
    if (verifier ? JSON.stringify(verifier) !== JSON.stringify(record.verifier) : record.verifier) await amendDevice(databaseName(), { verifier: verifier ?? undefined });
  }


  /**
   * Copies the network settings into the device record (WISP 06, `devices/network.ts`), where device-link-only mode
   * reads them. Nothing for a profile with no device set, or a CLI profile. Called on every change of one, and by
   * whatever makes or joins a device set.
   */
  async syncDeviceNetwork(): Promise<void> {
    if (this.node.options.singleDevice) return;
    await saveDeviceNetwork(databaseName(), this.node.settings);
  }


  // -- one profile on several devices: adding a device (WISP 06 § Adding a device) -----------------------------------

  /** The enrollment in progress on this device, either side: one at a time. */
  enrollment: EnrollInviter | EnrollJoiner | null = null;

  /** The device links of the active device of a device set (WISP 06 § Terms). None for a `single` profile. */
  deviceLinks: DeviceLinks | null = null;

  /** This device's signing key in the profile's device set (base64url); null for a `single` profile. */
  ownDeviceKey: string | null = null;

  /** Another device took the turn while this engine ran: it stops, and tells the pages nothing more. */
  gatedOut = false;


  /** The turn record's sources: the transport as given (the limited-mode guard does not apply to the turn's own path). */
  turnNetwork(): TurnNetwork {
    const transport: PkarrTransport = this.node.options.transport ?? this.node.relays!;
    if (!transport.turnRead || !transport.turnPut) throw new Error("This app cannot read which device is active");
    return { turnRead: transport.turnRead.bind(transport), turnPut: transport.turnPut.bind(transport), ...(transport.turnWarm ? { turnWarm: transport.turnWarm.bind(transport) } : {}) };
  }


  /**
   * The WebRTC configuration of a connection to a contact (a chat's data link, a group's edge): the profile's ICE
   * servers, and only its TURN server while "Hide my IP from contacts" is on. The ICE servers a browser refuses are
   * left out, as they always were.
   */
  contactRtcConfig(): RTCConfiguration {
    return contactRtcConfig({ iceServers: this.node.settings.iceServers.filter((server) => !iceServerProblem(server)), relayOnly: this.node.settings.relayOnly });
  }


  /** WebRTC with the person's ICE servers, where this engine has WebRTC. */
  devicePeerConnection(): (() => RTCPeerConnection) | undefined {
    if (typeof RTCPeerConnection === "undefined") return undefined;
    return () => new RTCPeerConnection({ iceServers: [...(RTC_CONFIG.iceServers ?? []), ...this.node.settings.iceServers.filter((server) => !iceServerProblem(server))] });
  }


  /** The one-time session of an enrollment, over the transports a chat uses. */
  enrollLink(): OpenEnrollChannel {
    return ghostLinkEnrollChannel({ transport: this.node.transport, createPeerConnection: this.devicePeerConnection(), nativeTransports: this.node.deviceNativeFactories, pollIntervals: this.node.pollIntervals });
  }


  /** What an enrollment may not start without: a profile on several devices, an engine that may use the network. */
  enrollAllowed(): void {
    if (this.node.options.singleDevice) throw new Error("enroll-single: A profile of the command line is on one device only");
    if (this.node.limitedMode) throw new Error(LIMITED_MODE_ERROR);
    if (!this.node.networkOn) throw new Error("enroll-offline: You are offline");
    // One change of the set at a time, as `setMoveAllowed` keeps it the other way.
    if (this.settingMove) throw new Error("enroll-busy: The device set is already changing. Try again after it.");
    const handoff = this.handoffGiver?.view();
    if (handoff && handoff.step !== "failed") throw new Error("enroll-busy: The profile is moving. Try again after it.");
  }


  /**
   * The active device's links to the other devices, and its stored turn record put again (WISP 06 § Publishing and
   * reading: "The active device puts its stored bytes at start"). This is also what completes an enrollment that a
   * crash stopped after the record with the new device was stored and before it was put. `justRead`: it starts on a good
   * turn read made a moment before (the read at start, or limited mode's), which counts while it is fresh. `added`: the
   * signing key of a device an enrollment just added, whose link awaits it (`DeviceLinks.expectDevice`).
   */
  async startDeviceSet({ justRead = false, added }: { justRead?: boolean; added?: string } = {}): Promise<void> {
    // An enrollment that finished with the network off (past its point of no return): the links wait for it to come back.
    if (this.node.shuttingDown || !this.node.networkOn) return;
    // This device's signing key, as its record names it: whose the profile's push subscription is (WISP 06 § Push and the phone).
    const own = await readDeviceRecord(databaseName()).catch(() => null);
    this.ownDeviceKey = own?.ownSlot !== undefined ? own.deviceSet[own.ownSlot]?.key ?? null : null;
    if (!this.deviceLinks) {
      this.deviceLinks = new DeviceLinks({
        profile: databaseName(), transport: this.node.transport, turn: this.turnNetwork(), pollIntervals: this.node.pollIntervals,
        // Asked each time a link starts its endpoints: a HyperDHT relay set later is used (enrollment gets it fresh too).
        createPeerConnection: this.devicePeerConnection(), nativeTransports: () => this.node.deviceNativeFactories, offline: !this.node.networkOn,
        onChange: () => { this.node.metaChanged(); this.askDeviceRenewals(); this.node.syncDeviceTokens(); },
        onDeviceWake: (from, target) => this.node.deviceWakeReceived(from, target),
        pushSend: (request) => this.postPush(request),
        onActiveHint: () => void this.node.readActiveTurn().catch(() => {}),
      });
      if (added) this.deviceLinks.expectDevice(added);
      await this.deviceLinks.start();
      await this.startHandoff().catch(() => {});
    } else {
      if (added) this.deviceLinks.expectDevice(added);
      await this.deviceLinks.refresh();
    }
    // The profile's subscription is this device's own: the record holds it too, so a standby here can still share it.
    if (this.node.settings.wake?.device && this.node.settings.wake.device === this.ownDeviceKey) await this.deviceLinks.setOwnPush(this.node.settings.wake).catch(() => {});
    // This device has a subscription of its own and the profile gives contacts another device's (it came back active
    // after that device held the profile): its own wins, every chat's token kept (WISP 06 § Push and the phone).
    else await this.node.ownWakeWins().catch(() => {});
    this.node.metaChanged();
    // An enrollment whose own record was put and whose write of it was lost takes that record back first: the read
    // below would take it for a clone of this device and stop it.
    await recoverEnrollment(databaseName(), this.turnNetwork()).catch(() => false);
    await this.node.syncDeviceVerifier().catch(() => {});
    const keeper = await this.deviceLinks.turnKeeper();
    // The start's read wrote, put and read back this device's record a moment ago: it is not read again (WISP 06 § When
    // a device checks: one read at start; each one is a DHT look-up, and a `NetworkOnly` request per relay).
    if (justRead && this.turnFresh()) await keeper?.stateVerifier().catch(() => null);
    else {
      const outcome = await keeper?.check(false);
      if (outcome?.kind === "go-on" && !outcome.restricted) { this.node.noteGoodTurn(); await keeper?.stateVerifier().catch(() => null); }
      // Another device took the turn: the keeper wrote this device's new state. The pages start again into the gate.
      if (outcome?.kind === "gated" && !this.node.shuttingDown) {
        const record = await readDeviceRecord(databaseName());
        if (record) await this.node.stopReplaced(viewOf(record));
        return;
      }
    }
    // From now on the turn is read every 10 minutes while this device runs, and at once on another device's hint.
    this.node.watchActiveTurn();
    // Earlier device sets (a removal, a new secret): their tombstones put again now and every hour, and their frames
    // delivered over the old links, as a removal that a crash cut short resumes from the record alone.
    this.watchTombstones();
    // A removal cut short after its write: the removed device's wake subscription and wallet marks are cleared now.
    await this.node.finishRemovals().catch(() => {});
    // A device was given the secret and never finished its enrollment: the set moves to a new one by itself.
    await this.rotateIfDue().catch(() => {});
  }


  /**
   * The network turned off: the links to the other devices stop as every other link does, and ask nothing more of a
   * relay or the DHT. `startDeviceSet` makes them again when it comes back, with the handoff (which resumes a stopped move).
   */
  async stopDeviceSet(): Promise<void> {
    const links = this.deviceLinks;
    if (!links) return;
    this.deviceLinks = null;
    this.handoffGiver = null;
    if (this.activeTurnTimer) clearTimeout(this.activeTurnTimer);
    this.activeTurnTimer = null;
    // Said again on each new session, as after a start.
    this.sentTokens.clear(); this.renewAsked.clear();
    await links.stop().catch(() => {});
  }

  activeTurnTimer: ReturnType<typeof setTimeout> | null = null;


  watchActiveTurn(): void {
    if (this.activeTurnTimer) clearTimeout(this.activeTurnTimer);
    this.activeTurnTimer = null;
    if (this.node.shuttingDown || this.gatedOut || this.node.options.singleDevice) return;
    this.activeTurnTimer = setTimeout(() => {
      this.activeTurnTimer = null;
      void this.node.readActiveTurn().catch(() => {}).finally(() => { if (!this.node.shuttingDown && !this.gatedOut && this.deviceLinks) this.node.watchActiveTurn(); });
    }, (this.node.constructor as typeof GhostlyNode).ACTIVE_TURN_EVERY_MS + Math.floor(Math.random() * ACTIVE_TURN_JITTER_MS));
  }


  /**
   * The running active device reads the turn (its timer, or another device's hint): a read that says another device
   * took over stops this one, as at start; a good one is noted. Nothing while it is limited (its own 30-second read runs
   * then), offline, or not the active device.
   */
  async readActiveTurn(): Promise<void> {
    const links = this.deviceLinks;
    if (!links || this.node.shuttingDown || this.gatedOut || this.node.limitedMode || !this.node.networkOn || this.node.options.singleDevice) return;
    if (knownDeviceGate()?.state !== "active") return;
    const outcome = await links.checkTurn(false).catch(() => null);
    if (this.node.shuttingDown || this.gatedOut) return;
    if (outcome?.kind === "go-on" && !outcome.restricted) { this.node.noteGoodTurn(); await this.stateDeviceVerifier(); }
    if (outcome?.kind === "gated") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record) await this.node.stopReplaced(viewOf(record));
    }
  }


  // -- one profile on several devices: removing a device, a new device secret (WISP 06 § Removing a device) ---------

  /** The hourly put of the earlier sets' tombstones. */
  tombstoneTimer: ReturnType<typeof setInterval> | null = null;

  /** A move of the device set in progress: one at a time. */
  settingMove: Promise<unknown> | null = null;


  /** What a move of the device set needs of this engine. Null when this device cannot sign for its set. */
  async setMovePorts(): Promise<SetMovePorts | null> {
    const profile = databaseName();
    const identity = await deviceIdentity(profile).catch(() => null);
    if (!identity) return null;
    return {
      read: () => readDeviceRecord(profile),
      amend: (patch) => amendDevice(profile, patch),
      signer: identity.key,
      network: this.node.networkOn ? this.turnNetwork() : null,
      refresh: async () => { await this.deviceLinks?.refresh(); await this.deviceLinks?.deliverPending(); this.node.metaChanged(); },
    };
  }


  /** Puts the earlier sets' tombstones now and every hour (and the current record, and the frames), while this device is active. */
  watchTombstones(): void {
    const run = async () => {
      if (this.node.shuttingDown || this.node.limitedMode || !this.node.networkOn || this.settingMove) return;
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record?.state !== "active" || !record.earlierSets.length) return;
      const ports = await this.node.setMovePorts();
      if (ports) await resumeSetMove(ports, record).catch(() => {});
    };
    void run();
    this.tombstoneTimer ??= setInterval(() => void run(), (this.node.constructor as typeof GhostlyNode).TOMBSTONE_EVERY_MS);
  }


  /**
   * Whether a move of the set (or a rename, `prefix` "rename") may begin now: this device is active, online, and nothing
   * else changes the set.
   */
  setMoveAllowed(prefix: "remove" | "rename" = "remove"): void {
    if (this.node.options.singleDevice) throw new Error(`${prefix}-state: A profile of the command line is on one device only`);
    if (this.node.limitedMode) throw new Error(LIMITED_MODE_ERROR);
    if (!this.node.networkOn) throw new Error(`${prefix}-offline: You are offline`);
    const view = this.enrollment?.current();
    if (view && view.step !== "done" && view.step !== "failed") throw new Error(`${prefix}-busy: A device is being added. Try again after it.`);
    const handoff = this.handoffGiver?.view();
    if (handoff && handoff.step !== "failed") throw new Error(`${prefix}-busy: The profile is moving. Try again after it.`);
  }


  /**
   * A device being added or a move of the set in progress: the handoff waits for it (`GiverPorts.setChanging`). A move
   * that cancelled an Add after its grant went out would leave the note of that grant on a device no longer active.
   */
  deviceSetChanging(): boolean {
    const view = this.enrollment?.current();
    return this.settingMove !== null || (!!view && view.step !== "done" && view.step !== "failed");
  }


  async moveDeviceSet(remove?: string): Promise<DeviceSetView> {
    this.setMoveAllowed();
    if (this.settingMove) throw new Error("remove-busy: The device set is already changing.");
    // Taken before the first await: a second move that came during the record's read would plan from the same record.
    const work = (async () => {
      // Removed already, by a move cut short after its write (Remove pressed again): that removal is finished, not refused.
      const record = remove === undefined ? null : await readDeviceRecord(databaseName()).catch(() => null);
      if (record?.state === "active" && record.earlierSets.some((set) => set.removed === remove) && !record.deviceSet.some((slot) => slot?.key === remove)) return false;
      const ports = await this.node.setMovePorts();
      const keeper = await this.deviceLinks?.turnKeeper();
      if (!ports || !keeper) throw new Error("remove-state: This device cannot sign for its device set.");
      // The turn is read before the move writes (`moveSet`): another device may have taken over since this one last read it.
      await moveSet({ ...ports, keeper }, remove === undefined ? {} : { remove });
      return true;
    })();
    this.settingMove = work;
    let moved: boolean;
    try { moved = await work; } finally { this.settingMove = null; }
    if (!moved) {
      await this.node.finishRemovals().catch(() => {});
      this.watchTombstones();
      return this.node.deviceSet();
    }
    if (remove !== undefined) await this.node.finishRemovals().catch(() => {});
    // The giver signs releases over the turn address, which moved with the secret: it is made again for the new one.
    if (this.handoffGiver) { this.deviceLinks?.setHandoff(null); this.handoffGiver = null; await this.startHandoff().catch(() => {}); }
    this.watchTombstones();
    return this.node.deviceSet();
  }


  /**
   * What a removed device leaves behind in the profile: its push subscription, which contacts would go on waking (they
   * are told to forget it), the companion key and shared secret its copy holds, and the home marks of wallets that
   * stayed on it (WISP 06 § Wallets that stay home). The
   * marks go: that device can no longer take the profile back, and a wallet marked as at home there could never be
   * opened anywhere again. Unmarked, it opens here, from what this copy holds (its phrase, its backup), as the away
   * panel promised.
   */
  async afterDeviceRemoved(key: string): Promise<void> {
    const { next, changed } = profileWakeOnRemoval(this.node.settings.wake, key);
    if (changed) await this.replaceProfileWake(next, { rotated: true });
    // The removed device knew the subscription the profile hands out, and its key pair: a new one is made (its owner
    // asked over the link when that is not this device). The devices that stay renew their own (`pushForSet`).
    else await this.node.rotateWake();
    if (this.node.settings.wakeRenew?.[key] !== undefined) {
      const { [key]: _gone, ...rest } = this.node.settings.wakeRenew;
      this.node.settings = { ...this.node.settings, wakeRenew: Object.keys(rest).length ? rest : undefined };
      if (!this.node.settings.wakeRenew) delete this.node.settings.wakeRenew;
      await this.node.storage.putSettings(this.node.settings);
    }
    if (await clearWalletHomes(key)) {
      // The wallets at home on the removed device open here now, as the Remove dialog says, not at the next start: the
      // next good read opens those it does not list away (a failed one keeps the last marks, and the read again opens them).
      for (const [id, home] of this.node.walletOps.awayWallets) if (home.key === key) this.node.walletOps.cameHome.add(id);
      await this.node.walletOps.loadWalletHomes();
      await this.node.refreshWallet().catch(() => {});
    }
    // Its copy holds this device's companion key and shared secret too: both are made again, the companions re-paired.
    // One that fails leaves the removal to be finished again at the next start.
    if (this.node.options.enableAppCompanion !== false) await this.companion.rotateIdentity();
  }


  /**
   * What each removal left in the profile (`afterDeviceRemoved`), for every earlier set that still names the device it
   * removed: after the move, and at start for one a reload, a crash or a stop cut short after its write. The name is
   * dropped once its device's leftovers are cleared.
   */
  async finishRemovals(): Promise<void> {
    const profile = databaseName();
    const record = await readDeviceRecord(profile);
    if (record?.state !== "active") return;
    await this.wakeForSet(record);
    const done = new Set<string>();
    for (const set of record.earlierSets) {
      if (set.removed === undefined || done.has(set.removed)) continue;
      // One that fails keeps its name: it is tried again at the next start.
      if (await this.node.afterDeviceRemoved(set.removed).then(() => true, () => false)) done.add(set.removed);
    }
    if (!done.size) return;
    const now = await readDeviceRecord(profile);
    if (now?.state !== "active") return;
    await amendDevice(profile, { earlierSets: now.earlierSets.map(({ removed, ...set }) => (removed === undefined || done.has(removed) ? set : { ...set, removed })) });
  }


  /**
   * The same for devices no earlier set names: a set of its own leaves every other device of the old set behind. The
   * profile hands out no subscription of a device the set does not list (contacts are told to forget it), asks such a
   * device for nothing, and makes its own again when a device that knew it is out (`push.renew`).
   */
  private async wakeForSet(record: DeviceRecord): Promise<void> {
    const listed = new Set(record.deviceSet.flatMap((slot) => (slot ? [slot.key] : [])));
    const wake = this.node.settings.wake;
    if (wake?.device && !listed.has(wake.device)) await this.replaceProfileWake(undefined, { rotated: true });
    const asked = this.node.settings.wakeRenew;
    if (asked && Object.keys(asked).some((key) => !listed.has(key))) {
      const kept = Object.fromEntries(Object.entries(asked).filter(([key]) => listed.has(key)));
      this.node.settings = { ...this.node.settings, wakeRenew: Object.keys(kept).length ? kept : undefined };
      if (!this.node.settings.wakeRenew) delete this.node.settings.wakeRenew;
      await this.node.storage.putSettings(this.node.settings);
    }
    if (record.push?.renew && this.ownDeviceKey && this.node.settings.wake?.device === this.ownDeviceKey) await this.node.rotateWake();
  }


  /**
   * Remove: the device with this signing key can no longer take the profile (WISP 06 § Removing a device). The set
   * moves to a new secret, which the other devices get over their old links; the removed one gets nothing, and reads
   * its removal from the tombstone. Only the active device removes.
   */
  async deviceRemove({ key }: { key: string }): Promise<DeviceSetView> {
    if (typeof key !== "string" || !key) throw new Error("remove-device: Name the device to remove.");
    return this.node.moveDeviceSet(key);
  }


  /**
   * Rename (WISP 06 § User experience, the row menu): the active device writes its next record with the new name in
   * that device's slot (`devices/rename.ts`), and tells the devices on a live link to read it now. Only the active
   * device renames, any device of the set, itself included. Errors start with `rename-<reason>:`.
   */
  async deviceRename({ key, name }: { key: string; name: string }): Promise<DeviceSetView> {
    if (typeof key !== "string" || !key) throw new Error("rename-device: Name the device to rename.");
    const clean = renamedDeviceName(name);
    this.setMoveAllowed("rename");
    if (this.settingMove) throw new Error("rename-busy: The device set is already changing.");
    const work = (async () => {
      const keeper = await this.deviceLinks?.turnKeeper();
      if (!keeper) throw new Error("rename-state: This device cannot sign for its device set.");
      return renameDevice({ profile: databaseName(), keeper, key, name: clean });
    })();
    this.settingMove = work;
    let renamed: boolean;
    try { renamed = await work; } finally { this.settingMove = null; }
    if (renamed) this.deviceLinks?.hintTurn();
    // A wallet at home on the device renamed says its new name ("Use it on <device>"). Only the name changes: the
    // entries are renamed where they are, nothing read again (a read that failed would list no wallet away).
    if (renamed) {
      const homes = this.node.walletOps.awayWallets;
      const there = [...homes].filter(([, home]) => home.key === key);
      for (const [id, home] of there) homes.set(id, { ...home, device: clean });
      if (there.length) {
        setAwayWallets(new Map([...homes].map(([id, home]) => [id, home.device])));
        await this.node.refreshWallet().catch(() => {});
      }
    }
    return this.node.deviceSet();
  }


  /** "New device secret": the set moves to a new secret with nobody removed. */
  async deviceNewSecret(): Promise<DeviceSetView> {
    return this.node.moveDeviceSet();
  }


  /** The offer of a new device secret after a takeover, answered without making one. */
  async deviceSecretOfferDismiss(): Promise<void> {
    const record = await readDeviceRecord(databaseName());
    if (record?.state === "active" && record.secretOffer) await amendDevice(databaseName(), { secretOffer: undefined });
  }


  /** The device list after an accepted `set-update` is a standby's (`DeviceLinks`): the active device has none to show. */
  async deviceSetNoticeSeen(): Promise<void> {}

  private assertAppCompanionEnabled(): void {
    if (this.node.options.enableAppCompanion === false) {
      throw new Error("Use ghostly companion on the CLI");
    }
  }

  async companionStatus(params?: { showSecret?: boolean }): Promise<CompanionStatusView> {
    this.assertAppCompanionEnabled();
    return this.companion.status(params);
  }

  async pairCompanion(params: CompanionPairParams = {}): Promise<CompanionStatusView> {
    this.assertAppCompanionEnabled();
    return this.companion.pair(params);
  }

  async revokeCompanion(params: { device: string; rotateSecret?: boolean }): Promise<CompanionStatusView> {
    this.assertAppCompanionEnabled();
    return this.companion.revoke(params);
  }

  async companionSetEnabled(params: { enabled: boolean }): Promise<CompanionStatusView> {
    this.assertAppCompanionEnabled();
    return this.companion.setEnabled(params.enabled === true);
  }

  async syncCompanionNow(params?: { device?: string; scopes?: string[]; timeoutSeconds?: number }): Promise<CompanionSyncResultView> {
    this.assertAppCompanionEnabled();
    this.node.stateSnapshot.flushPending();
    return this.companion.syncNow(params);
  }

  async companionMarkRead(params: { scope: string; upToTimestamp: number; messageId?: string }): Promise<void> {
    this.assertAppCompanionEnabled();
    return this.companion.markRead(params);
  }


  /** A standby's screen asks for a turn read when it comes back (`DeviceLinks`); the active device reads on its own schedule. */
  async deviceTurnCheck(): Promise<null> { return null; }


  /** A standby keeps its subscription in its device record (`DeviceLinks`); the active device's is the profile's (`setWakeSubscription`). */
  async devicePushState(): Promise<null> { return null; }

  async devicePushSet(): Promise<void> {}


  /**
   * A grant that never finished leaves a device that may hold the secret (`rotate.ts`): the set moves to a new one by
   * itself, once no enrollment or handoff runs. Quiet when it cannot run now: it is tried again at the next start.
   */
  async rotateIfDue(): Promise<void> {
    if (this.node.shuttingDown || this.node.options.singleDevice) return;
    if (newDeviceSecretDue(await readDeviceRecord(databaseName()))?.why !== "unfinished-grant") return;
    try { this.setMoveAllowed(); } catch { return; }
    await this.node.moveDeviceSet();
  }


  /**
   * Another device took the turn while this engine ran: it stops without a word to any contact and publishes nothing
   * more, and the pages show the standby screen.
   */
  async stopReplaced(view: DeviceGateView): Promise<void> {
    this.gatedOut = true;
    // A state asked for before this (the turn read's own change) would reach the pages after the gate and take it away.
    if (this.node.stateTimer) { clearTimeout(this.node.stateTimer); this.node.stateTimer = null; }
    this.node.events.onDeviceGate?.(view);
    await this.node.shutdown({ quiet: true });
  }


  /**
   * Add a device: the code for the new device, good for ten minutes. The lock password was checked by the page (it is
   * a screen gate, which only the page knows). `name`: what this device is called in the set, when it gets its first one.
   */
  async deviceEnrollInvite({ name }: { name: string }): Promise<EnrollView> {
    this.node.enrollAllowed();
    // Not while the profile moves (this device may freeze between the grant and its done, and the note that would move
    // the set to a new secret stays here, on a standby) or while the set moves (the code would carry the old secret).
    const handoff = this.handoffGiver?.view();
    if (handoff && handoff.step !== "failed") throw new Error("enroll-busy: The profile is moving. Try again after it.");
    if (this.settingMove) throw new Error("enroll-busy: The device set is already changing.");
    await this.enrollment?.cancel().catch(() => {});
    const inviter = new EnrollInviter({
      profile: databaseName(), network: this.turnNetwork(), open: this.enrollLink(), name,
      didSeed: () => this.node.did.deviceSetSeed(),
      // The new standby reaches the other devices through the person's relays and servers (`devices/network.ts`).
      networkSettings: () => deviceNetworkOf(this.node.settings),
      // The record now lists the new device: the network settings go into it, and the links start.
      afterWrite: async (added) => { await this.node.syncDeviceNetwork(); await this.node.startDeviceSet({ added }); },
      // An enrollment that ended after its grant went out and before the new device said it stored it: that device
      // may hold the secret, so the set moves to a new one (once this enrollment is over). Any end tries it: one that
      // a second Add cancelled was refused while that one ran, and is due once it is over, done included.
      onChange: (view) => { if (view.step === "failed" || view.step === "done") setTimeout(() => void this.rotateIfDue().catch(() => {}), 0); },
    });
    this.enrollment = inviter;
    try { return await inviter.start(); } catch (error) {
      if (this.enrollment === inviter) this.enrollment = null;
      if (error instanceof EnrollRefusal) throw Object.assign(new Error(`enroll-${error.reason}: ${error.message}`), { cause: error });
      throw error;
    }
  }


  /** The person compared the digits on this device (the active one). */
  async deviceEnrollConfirm({ match }: { match: boolean }): Promise<EnrollView> {
    if (!(this.enrollment instanceof EnrollInviter)) throw new Error("There are no digits to confirm");
    return this.enrollment.confirm(match);
  }


  /** Stops the enrollment in progress, either side. Nothing it did not finish stays. */
  async deviceEnrollCancel(): Promise<void> {
    await this.enrollment?.cancel();
  }


  /** The enrollment in progress, or the last one, as the page shows it. */
  deviceEnrollView(): EnrollView | null {
    return this.enrollment?.current() ?? null;
  }


  /**
   * This device joins the profile of the code (the new device's side). It becomes a standby of that profile here, in
   * place of the profile it runs now, which must be new: nothing in it is lost (no chat, no group, no money).
   */
  async deviceEnrollJoin({ code, name, kind, app }: { code: string; name: string; kind?: DeviceKind; app?: string }): Promise<EnrollView> {
    this.node.enrollAllowed();
    // What the profile holds is known once it started: its chats and wallets are read by then.
    if (this.node.starting) await this.node.starting;
    const held = this.inUse();
    if (held === "loading") throw new Error("enroll-loading: The wallets of this profile have not loaded yet. Check your connection and try again.");
    if (held) throw new Error("enroll-in-use: This profile is in use here. Add a new profile first, and add the device from there.");
    await this.enrollment?.cancel().catch(() => {});
    const joiner = new EnrollJoiner({
      profile: databaseName(), network: this.turnNetwork(), open: this.enrollLink(),
      about: { name, kind: kind ?? (this.node.options.platform === "desktop" ? "desktop" : this.node.options.platform === "extension" ? "extension" : "web"), app: app ?? "" },
      // A standby keeps the network settings beside its state: its links go through them (`devices/network.ts`).
      afterWrite: () => this.node.syncDeviceNetwork(),
    });
    this.enrollment = joiner;
    try { return await joiner.start(code); } catch (error) {
      if (this.enrollment === joiner) this.enrollment = null;
      if (error instanceof EnrollCodeError) throw Object.assign(new Error(`enroll-${error.reason}: ${error.message}`), { cause: error });
      throw error;
    }
  }


  /**
   * Whether a device code may be used in this profile now, asked before the person presses Add (WISP 06 § User
   * experience): `ready`, or why not: `set` (this profile is already on several devices), `in-use` (it holds something,
   * `inUse`), `loading` (what it holds is not known yet). The page says up front that a new profile is made for the
   * code; `deviceEnrollJoin` still decides, and refuses as before.
   */
  async deviceEnrollReady(): Promise<"ready" | "set" | "in-use" | "loading"> {
    if (this.node.starting) await this.node.starting;
    if (await readDeviceRecord(databaseName()).catch(() => null)) return "set";
    return this.inUse() ?? "ready";
  }


  /**
   * Whether this profile holds anything a person would lose if it became a standby here: a chat, a group, an identity,
   * money or a payment, or a wallet with keys of its own. The wallets every profile gets by itself (the default
   * Mainnet ones, `walletSetup.ts`, with the Cashu mints' Lightning card) count only once they hold, wait for or have
   * moved money: otherwise no new install could join. `loading`: what they hold is not known yet (the engine is
   * starting, or one of their balances was not read).
   */
  inUse(): "in-use" | "loading" | null {
    if (this.node.links.size > 0 || this.node.groups.views().length > 0 || this.node.identities.views().length > 0) return "in-use";
    // Before the wallets were read the view says nothing about them.
    if (!this.node.walletsStarted) return "loading";
    if ((this.node.walletView.intents ?? []).length > 0) return "in-use";
    const networks = [this.node.walletView, ...Object.values(this.node.walletView.networks ?? {})];
    // Any money a network's wallets hold or wait for: ecash, sats a payment or a swap set aside, a paid quote not
    // claimed yet, and what the default USDT, Ark, Bark and Spark wallets hold (tokens and gas, coins on their way). An
    // Ark wallet sealed with a password is one the person made (the setup's open with a device key).
    const holds = (network: NetworkWalletsView | undefined) => !!network && (
      money(network.balance) || (network.history?.length ?? 0) > 0 || (network.awaiting?.length ?? 0) > 0
      || money(network.setAside) || money(network.openSwaps) || money(network.swapsAmount) || money(network.unconfirmed)
      || (network.pendingOnchainSwaps?.length ?? 0) > 0
      || (!!network.usdt?.configured && (money(network.usdt.balance) || money(network.usdt.gasBalance)))
      || (!!network.ark?.configured && (network.ark.automatic === false || [network.ark.balance, network.ark.incoming, network.ark.recoverable, network.ark.sweeping, network.ark.small].some(money)))
      || (!!network.bark?.configured && [network.bark.balance, network.bark.pending, network.bark.exiting, network.bark.onchain].some(money))
      || (!!network.spark?.configured && (money(network.spark.balance) || (network.spark.history?.length ?? 0) > 0)));
    if (networks.some(holds)) return "in-use";
    // The Cashu wallet brings the Cashu mints' Lightning card with it: Lightning through those mints, no keys of its own.
    // Without it here every profile that ran its setup counted as in use, and no new install could join.
    const byItself = (wallet: { type: string; network: string; card?: string }) => wallet.network === "mainnet"
      && ((DEFAULT_WALLETS as readonly string[]).includes(wallet.type) || (wallet.type === "lightning" && wallet.card === CASHU_CARD));
    if ((this.node.walletView.wallets ?? []).some((wallet) => !byItself(wallet))) return "in-use";
    // A balance not read yet says 0 for what it never read. A quiet default wallet (empty, never opened, no payment
    // target given out) is read only when it is needed: it holds nothing.
    const unread = (view: { configured: boolean; locked: boolean; read?: true; quiet?: true } | undefined) => !!view?.configured && !view.quiet && (view.locked || !view.read);
    return networks.some((network) => !!network && [network.usdt, network.ark, network.bark, network.spark].some(unread)) ? "loading" : null;
  }


  /** The device set of this profile as the Devices section shows it; `single` with none. */
  async deviceSet(): Promise<DeviceSetView> {
    if (this.node.options.singleDevice) return { state: "single", devices: [] };
    return deviceSetView(await readDeviceRecord(databaseName()), this.deviceLinks?.views() ?? []);
  }


  // -- one profile on several devices: the handoff, the active device's side (WISP 06 § The handoff) ----------------

  /** The giver of this active device: answers a pull, makes a push, runs pass 1 while this engine goes on. */
  handoffGiver: HandoffGiver | null = null;


  /** A call is on in one of the pages (`setCallOn`, told by the host for all of them): a handoff waits for it to end. */
  callOn = false;


  setCallOn({ on }: { on: boolean }): void {
    this.callOn = on === true;
  }


  /**
   * Per chat, the contact's call offer nothing here answered yet. A page rings it only once it heard it (a page that is
   * opening, a ring not drawn yet), and tells `setCallOn` after that: a handoff in between moved the profile, and the
   * call was lost with no Missed call line.
   */
  readonly offersWaiting = new Map<string, string>();


  callSignalHeard(linkId: string, signal: string): void {
    if (parseCallSignal(signal)?.t === "o") this.offersWaiting.set(linkId, signal);
    else this.offersWaiting.delete(linkId);
  }


  /** A call on in a page, or a contact's offer still fresh enough to ring (one too old is forgotten). */
  callHere(): boolean {
    if (this.callOn) return true;    for (const [linkId, signal] of this.offersWaiting) {
      if (parseCallSignal(signal)?.t === "o") return true;
      this.offersWaiting.delete(linkId);
    }
    return false;
  }


  async startHandoff(): Promise<void> {
    const host = handoffProfileHost(), links = this.deviceLinks;
    if (!host || !links || this.handoffGiver || this.node.options.singleDevice) return;
    const profile = databaseName();
    const identity = await deviceIdentity(profile);
    if (!identity || this.node.shuttingDown) return;
    const giver = new HandoffGiver({
      ownKey: identity.key.publicKey, sign: async (bytes) => identity.key.sign(bytes), turnAddress: turnKeys(identity.d).address,
      links: handoffLinks(links), records: profileRecords(profile), self: () => handoffSelf(host),
      source: host.source(profile),
      verifier: () => this.node.handoffVerifier(),
      busy: (taker) => this.node.handoffBusy(taker),
      setChanging: () => this.node.deviceSetChanging(),
      staying: (taker) => this.handoffStaying(taker),
      quiesce: (patch, taker, cancel) => this.node.quiesceForHandoff(patch, taker, cancel),
    });
    this.handoffGiver = giver;
    // The files a move on mobile data left on the device it came from: fetched over its link once this device is off
    // mobile data, or at once when the person asks (Remove offers it).
    const fetcher = new LeftFilesFetcher({ links: handoffLinks(links), records: profileRecords(profile), store: this.leftFilesStore(), metered: meteredConnection });
    this.leftFiles = fetcher;
    const unwatch = onConnectionChange(() => void fetcher.kick());
    links.setHandoff({
      receive: (from, frame) => void (fetcher.takes(frame) ? fetcher.receive(from, frame) : giver.receive(from, frame)),
      linkChanged: (key, live) => { giver.linkChanged(key, live); fetcher.linkChanged(key, live); },
      stop: () => { giver.stop(); fetcher.stop(); unwatch(); },
    });
    // Back to active after a move whose copy stopped: the Devices section says so (WISP 06 § Handoff progress, Failures).
    await giver.resume().catch(() => {});
    void fetcher.kick();
  }


  /** Fetches the files left for later (`LeftFilesFetcher`). */
  leftFiles: LeftFilesFetcher | null = null;


  /**
   * "Get them now" (Remove of a device that still holds files a move left for later): they come over its link while it
   * is on, on mobile data too. The set as it is now, with what is left to fetch.
   */
  async deviceFetchLeftFiles({ key }: { key: string }): Promise<DeviceSetView> {
    if (typeof key !== "string" || !key) throw new Error("handoff-refused: Name the device to fetch from.");
    await this.leftFiles?.fetchNow(key);
    return this.node.deviceSet();
  }


  /** Where a fetched file is written: this profile's file storage, its records pointed at it once its digest holds. */
  leftFilesStore(): LeftFilesStore {
    return {
      size: async (id) => (await fileBytes()).size(id),
      append: async (id, offset, bytes) => (await fileBytes()).append(id, offset, bytes),
      discard: async (id) => (await fileBytes()).remove(id),
      finish: async (file) => {
        const storage = await fileBytes();
        const [first, ...others] = file.ids;
        await storage.close(first!);
        if ((await storage.size(first!)) !== file.size || (await storage.digest(first!)) !== file.sha256) return false;
        // A record of the file the person deleted meanwhile gets no copy.
        const kept = (await Promise.all(file.ids.map(async (id) => ((await fileStore.get(id)) ? id : null)))).filter((id): id is string => !!id);
        for (const id of others.filter((other) => kept.includes(other))) {
          await storage.remove(id).catch(() => {});
          for (let done = 0; done < file.size;) {
            const part = await storage.read(first!, done, Math.min(FILE_BYTES_STEP, file.size - done));
            if (!part.length) throw new Error("The file is shorter than it says");
            await storage.append(id, done, part);
            done += part.length;
          }
          await storage.close(id);
        }
        for (const id of kept) await fileStore.patch(id, { bytes: storage.kind, digest: file.sha256 });
        if (!kept.includes(first!)) await storage.remove(first!).catch(() => {});
        return true;
      },
    };
  }


  /** The profile's password proof verifier (WISP 06 § Authorizing a handoff): in its settings, so it moves with it. */
  async handoffVerifier(): Promise<HandoffVerifier | null> {
    const value = await wrap((await store(STORES.settings, "readonly")).get(HANDOFF_VERIFIER));
    return isHandoffVerifier(value) ? value : null;
  }


  /**
   * Makes the verifier from the lock password, which the page has in hand only when the person types it (Add a device,
   * a password set or changed). The password itself is not kept.
   */
  async deviceHandoffVerifier({ password, current }: { password: string; current?: string }): Promise<void> {
    if (this.node.options.singleDevice) return;
    if (typeof password !== "string" || !password) throw new Error("A password is needed");
    const stored = await this.node.handoffVerifier();
    const active = knownDeviceGate()?.state === "active";
    // Whether the proof can be made or checked at all now: when it cannot, "wrong password" and "could not check" must
    // not be taken for one another.
    const ready = await handoffPakeReady().then(() => true, () => false);
    if (stored && !ready) {
      // A password that changes while nothing can check or make its proof: the old verifier must not go on checking
      // the old one. The password typed again unchanged (Add a device): the verifier that checks it stays.
      if (password !== current) await this.dropHandoffVerifier();
      throw new Error("The password proof could not be loaded");
    }
    // A verifier is replaced only by someone who knows the password it checks: proven here, the same way a pull does.
    // Only a profile on several devices has pulls to protect; one on a single device (Add a device not done yet) may set it afresh.
    if (stored && active && !(await provesHandoffPassword(stored, typeof current === "string" ? current : ""))) throw new Error("handoff-password: The current password is wrong.");
    // The password the stored verifier already checks (Add a device asks for the lock password again): kept as it is.
    // A new one for the same password would be another verifier to every standby, which then could not check this
    // password for a forced takeover (WISP 06 § Forced takeover).
    if (stored && await provesHandoffPassword(stored, password)) {
      await this.node.syncDeviceVerifier().catch(() => {});
      await this.stateDeviceVerifier();
      return;
    }
    try {
      const verifier = await makeHandoffVerifier(password);
      await committed((await store(STORES.settings, "readwrite")).put(verifier, HANDOFF_VERIFIER));
      await this.node.syncDeviceVerifier().catch(() => {});
      await this.stateDeviceVerifier();
    } catch (error) {
      // The old verifier must not go on checking a password the person changed: none, until one is made (a pull is
      // refused meanwhile; a push still works).
      await this.dropHandoffVerifier();
      throw error;
    }
  }


  /** The profile has no verifier any more: its settings, the device state, and what the turn record states. */
  async dropHandoffVerifier(): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).delete(HANDOFF_VERIFIER)).catch(() => {});
    await this.node.syncDeviceVerifier().catch(() => {});
    await this.stateDeviceVerifier();
  }


  /**
   * The turn record states which verifier the profile has now (WISP 06 § Record, the verifier mark), so a standby that
   * keeps an older one does not take over with the password it checks. Asked after the device state took the
   * verifier: at start, at each change, and after a good read of the turn (a change made offline is stated then).
   */
  async stateDeviceVerifier(): Promise<void> {
    if (this.node.options.singleDevice || this.node.shuttingDown || this.gatedOut) return;
    try { await (await this.deviceLinks?.turnKeeper())?.stateVerifier(); } catch { /* stated at the next good read, or at the next start */ }
  }


  /**
   * The wallets in a handoff to `taker` (WISP 06 § Wallets, `planHandoffWallets`): what moves, what stays home, and
   * what keeps the profile here now. `view`: the wallets as they are now, read fresh by default.
   */
  async handoffPlan(taker: HandoffTakerFacts | undefined, options: { view?: WalletView; final?: boolean; pinned?: string[] } = {}): Promise<HandoffWalletPlan> {
    const record = await readDeviceRecord(databaseName()).catch(() => null);
    const ownKey = record?.ownSlot !== undefined ? record.deviceSet[record.ownSlot]?.key : undefined;
    if (!ownKey) return { refusal: { why: "wallet", at: "this device holds no key of its set" }, wallets: [] };
    const pinned = options.pinned ?? (await this.node.cardFacts()).pinned;
    this.node.walletOps.walletHomes = await readWalletHomes().catch(() => this.node.walletOps.walletHomes);
    return planHandoffWallets({
      view: options.view ?? this.node.walletView, read: this.node.walletsStarted, ownKey, ownPins: { ...WALLET_SDK_PINS }, ...(taker ? { taker } : {}),
      homes: this.node.walletOps.walletHomes, now: Date.now(), pinned: new Set(pinned), final: options.final === true,
      executing: this.node.paymentCoordinator.running > 0 || this.node.wallet.swapping || lightningPaying() > 0,
    });
  }


  /**
   * Why this device cannot hand over to `taker` now (WISP 06 § Wallets): Mainnet money in a wallet that does not move
   * on Mainnet yet, coins that expire soon away from their home, a wallet that cannot be read, a payment going through,
   * or anything this build cannot judge. Null: the wallets move or stay home by their plan.
   */
  async handoffBusy(taker?: HandoffTakerFacts): Promise<BusyReport | null> {
    // A call is on here: moving the profile would cut it (WISP 06 § States and events, "A request while a call is on").
    if (this.callHere()) return { why: "call" };
    // Limited mode opened no wallet, and wallets not started yet say nothing: what they hold is not known.
    if (this.node.limitedMode || !this.node.walletsStarted) return { why: "loading" };
    // Read now, not the view of the last change: a wallet that changed since is counted as it is.
    await this.node.refreshWallet().catch(() => {});
    const { refusal } = await this.node.handoffPlan(taker);
    if (!refusal) return null;
    console.info(`[handoff] not now: ${refusal.why} (${refusal.at})`);
    return { why: refusal.why, ...(refusal.wallet ? { wallet: refusal.wallet } : {}), ...(refusal.expiresAt !== undefined ? { expiresAt: refusal.expiresAt } : {}) };
  }


  /** What a handoff reads of the Lightning cards' sealed settings, every network's (`LightningCards.handoffFacts`). */
  async cardFacts(): Promise<{ pinned: string[]; breez: Map<string, string> }> {
    const pinned: string[] = [], breez = new Map<string, string>();
    for (const network of WALLET_NETWORKS) {
      const facts = await this.node.lightnings[network].handoffFacts().catch(() => null);
      pinned.push(...(facts?.pinned ?? []));
      for (const [id, name] of facts?.breez ?? []) breez.set(id, name);
    }
    return { pinned, breez };
  }


  /** The wallets that stay on this device in a handoff to `taker`, for this device's screen. */
  async handoffStaying(taker: HandoffTakerFacts): Promise<HandoffStay[]> {
    const { wallets } = await this.node.handoffPlan(taker);
    return wallets.filter((w) => w.route === "home" && w.home?.key !== taker.key).map((w) => ({ type: w.type, network: w.network, ...(w.home?.expiresAt !== undefined ? { expiresAt: w.home.expiresAt } : {}) }));
  }


  /**
   * Quiesce (WISP 06 § Shape, step 4): this engine stops without a word to any contact (they see an app that went
   * away, and the new active device dials them as a restarted one does), `releasing` is written with the handoff's
   * note, and the pages start again into the gate, where pass 2 reads the frozen database.
   */
  async quiesceForHandoff(patch: Parameters<typeof moveDevice>[2], taker?: HandoffTakerFacts, cancel?: QuiesceCancel): Promise<BusyReport | null> {
    const profile = databaseName();
    // Reviews not yet approved are cancelled, and what they reserved goes back (WISP 06 § Shape, step 4): nothing
    // `pending` moves, and an on-chain review, signed when it was made, never reaches a frozen copy.
    await this.node.cancelPendingReviews();
    // The wallets as they are just before the stop, and what is read of their sealed settings while they are open:
    // the Breez databases of the wallets that move, deleted here once the release is written.
    await this.node.refreshWallet().catch(() => {});
    const before = this.node.walletView;
    const { pinned, breez } = await this.node.cardFacts();
    for (const network of WALLET_NETWORKS) {
      const spark = await this.node.sparkWallets[network].breezDatabase().catch(() => undefined);
      if (spark) breez.set(`spark:${network}`, spark);
    }
    // The giver's last check was before the awaits above: a call that started ringing meanwhile keeps the profile here,
    // and nothing is stopped (WISP 06 § States and events).
    if (this.callHere()) return { why: "call" };
    // Cancel pressed on the giver's Ready step during the reads above: nothing stops, and the device goes on as it was.
    if (cancel?.asked()) return null;
    this.gatedOut = true;
    await this.node.shutdown({ quiet: true });
    // The plan once more, now that nothing can arrive any more: Mainnet ecash that landed between the last look and the
    // stop would otherwise move. A refusal releases nothing: this device writes nothing and starts again as active, and
    // the taker, told so when it asks, stops.
    const plan = await this.node.refreshWallet().then(() => this.node.handoffPlan(taker, { view: afterStop(before, this.node.walletView), final: true, pinned }), () => null);
    if (!plan || plan.refusal) {
      const why = plan?.refusal?.why ?? "loading";
      console.info(`[handoff] not released: ${why} (${plan?.refusal?.at ?? "the wallets could not be read"}) after the stop`);
      this.node.events.onDeviceGate?.({ state: "releasing", reload: true });
      throw new Error(`handoff-${why}: The wallets changed while the profile was moving.`);
    }
    // Each wallet's record says where it lives from here: a wallet that stays home is marked with this device (or the
    // home it already had), one that moves loses any mark. The marks move with the profile, in pass 2.
    await writeWalletHomes(plan.wallets);
    // This list replaces any earlier one: after the release, only what moves in this handoff is deleted.
    const breezDatabases = [...new Set(plan.wallets.flatMap((w) => (w.route === "moves" && w.breez && breez.has(w.id) ? [breez.get(w.id)!] : [])))];
    // The password proof's verifier goes beside the state: a standby checks a forced takeover's password with it,
    // without opening its frozen copy (WISP 06 § Forced takeover).
    // A profile with none leaves none: what the record held before is not the profile's any more.
    const verifier = await this.node.handoffVerifier().then((value) => ({ verifier: value ?? undefined }), () => ({}));
    await moveDevice(profile, "releasing", { ...patch, ...verifier, breezDatabases: breezDatabases.length ? breezDatabases : undefined });
    // A Cancel pressed while it stopped: the record is `active` again before the pages start again, so the reload starts
    // this device as the active one and no pass 2 follows.
    await cancel?.undo().catch(() => {});
    this.node.events.onDeviceGate?.({ state: "releasing", reload: true });
    return null;
  }


  /** Cancels every review not yet approved, as Cancel does (its reserved coins go back). */
  async cancelPendingReviews(): Promise<void> {
    for (const { review } of await intentRepository.list().catch(() => [])) {
      if (review.state === "pending") await this.node.paymentCoordinator.cancel(review.id).catch(() => {});
    }
  }


  /** "Move to <device>" (a push). */
  async deviceHandoffPush({ key }: { key: string }): Promise<HandoffView | null> {
    if (this.node.limitedMode) throw new Error(LIMITED_MODE_ERROR);
    if (!this.handoffGiver) await this.startHandoff();
    if (!this.handoffGiver) throw new Error("handoff-refused: This device cannot move the profile.");
    return this.handoffGiver.push(key);
  }


  /** The handoff in progress on this device, as the screens show it. */
  async deviceHandoffView(): Promise<HandoffView | null> {
    return this.handoffGiver?.view() ?? null;
  }


  async deviceHandoffCancel(): Promise<void> {
    await this.handoffGiver?.cancel();
  }


  /** A pull is a standby's: the active device answers one, it never makes one. */
  async deviceHandoffPull(): Promise<HandoffView | null> {
    throw new Error("handoff-refused: This device is the active one.");
  }


  async deviceHandoffAccept(): Promise<HandoffView | null> {
    throw new Error("handoff-refused: This device is the active one.");
  }


  async deviceHandoffSettle(): Promise<HandoffView | null> {
    throw new Error("handoff-refused: This device is the active one.");
  }


  /** A forced takeover is a standby's: the active device offers none. */
  deviceTakeoverInfo(): { offered: boolean } {
    return { offered: false };
  }


  async deviceTakeover(): Promise<{ kind: string }> {
    throw new Error("takeover-state: This device is the active one.");
  }


  /** The turn at a bundle's address, for the restore guard (`devices/restoreGuard.ts`). */
  /** Discards a fork this device keeps (`DeviceSetView.forks`): only one the record lists, never the profile's own storage. */
  async deviceForkDiscard({ database }: { database: string }): Promise<void> {
    const record = await readDeviceRecord(databaseName());
    if (!record || record.state !== "active" || typeof database !== "string" || !record.forks?.includes(database) || database === databaseName()) throw new Error("There is no such copy on this device");
    const host = handoffProfileHost();
    if (!host) throw new Error("This app cannot discard it");
    await host.staging.drop(database);
    // Its time goes with it (`forkKeptAt`), and any an older build left behind of a fork it discarded.
    const forks = record.forks.filter((name) => name !== database);
    const kept = forkTimes({ forks, forkKeptAt: record.forkKeptAt });
    await amendDevice(databaseName(), { forks, forkKeptAt: Object.keys(kept).length ? kept : undefined });
    this.node.metaChanged();
  }


  async deviceTurnPeek({ d }: { d: string }): Promise<TurnPeek> {
    if (this.node.options.singleDevice) throw new Error("A profile of the command line is on one device only");
    const secret = typeof d === "string" ? fromBase64Url(d) : new Uint8Array();
    if (secret.length !== 32) throw new Error("Not a device-set secret");
    return peekTurn(secret, this.turnNetwork());
  }


  /** "Let <device> try again" after the wrong passwords that refused it. */
  async deviceHandoffAllow({ key }: { key: string }): Promise<void> {
    await this.handoffGiver?.allowAgain(key);
  }


  /** A ping over the device link to the device with this signing key, and how long its echo took. */
  async devicePing({ key }: { key: string }): Promise<{ ms: number }> {
    if (!this.deviceLinks) throw new Error("This device has no link to that device");
    return { ms: await this.deviceLinks.ping(key) };
  }


  /** On the active device the enrollment it holds is finished: only a standby finishes one. */
  async deviceEnrollFinish(): Promise<{ finished: boolean }> {
    return { finished: true };
  }


  /** Only a standby whose enrollment did not finish removes it (`DeviceLinks`). */
  async deviceEnrollRemove(): Promise<void> {
    throw new Error("Only an enrollment that did not finish is removed here");
  }

  stopTimers(): DeviceLinks | null {
    if (this.limitedTimer) { clearTimeout(this.limitedTimer); this.limitedTimer = null; }
    clearTimeout(this.onlineTimer);
    void this.enrollment?.cancel().catch(() => {});
    this.enrollment = null;
    const links = this.deviceLinks;
    this.deviceLinks = null;
    if (this.tombstoneTimer) { clearInterval(this.tombstoneTimer); this.tombstoneTimer = null; }
    if (this.activeTurnTimer) { clearTimeout(this.activeTurnTimer); this.activeTurnTimer = null; }
    if (this.restoreTimer) { clearTimeout(this.restoreTimer); this.restoreTimer = null; }
    return links;
  }
}
