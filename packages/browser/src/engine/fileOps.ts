import { FILE_LIMITS } from "@ghostly/core";
import { readForwarded } from "@ghostly/core";
import { arrivalKey } from "@ghostly/core";
import { DHT_FILE_CAPABILITY, DHT_FILE_TOO_LARGE, dhtFileId, type DhtFileAnnouncement, type DhtPacketFacts } from "@ghostly/core";
import { fileMessageText, type WireReply, HOLD_LIMITS, heldFileBytes } from "@ghostly/core";
import { utf8Encode, LIMITS, randomBytes, toBase64Url, type FileSink } from "@ghostly/core";
import { fileStore } from "../shared/idb";
import { fileBytes } from "../shared/fileBytes";
import { FileAppender, removeStored, streamStored } from "../shared/storedFiles";
import { FileDesk } from "./fileDesk";
import type { FileTransferView, MessageFile, MessageReply, StoredMessage } from "../shared/types";
import { pairedWireReply, receivedPairedReply } from "../shared/replies";
import { fileWire, pathSnapshot, withSend } from "./messageDetails";
import { RESEND_POLICY } from "./outbox";
import { type LiveLink, waitsForLive, sentNow, wireReply, floorOffer, outgoingFileId, PAYMENT_LINE_ID } from "./nodeTypes";
import type { GhostlyNode } from "./node";


export class FileOps {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
  }

  readonly transfers = new Map<string, FileTransferView>();

  /**
   * Views that go in the next state sent, and then away (`GroupFilesHost.brief`): dropped once a state carried them,
   * unless another view took their place meanwhile.
   */
  readonly briefViews = new Map<string, FileTransferView>();

  /** files/3 in every chat: offers, resumable transfers, checked by digest (WISP 501 rev 0.3). */
  readonly fileDesk = new FileDesk({
    // A blocked contact's chat answers nothing of its files, as if this app were closed (`onFilesFrame`): taken as said.
    send: (linkId, frame): boolean => this.node.deviceOps.blockedChat(this.node.links.get(linkId)?.stored) && this.fileDesk.receiverFrame(frame) ? true
      : this.node.links.get(linkId)?.link?.sendFilesFrame(frame) ?? false,
    sendData: (linkId, id, offset, data) => this.node.links.get(linkId)?.link?.sendFileData(id, offset, data) ?? false,
    writable: (linkId) => this.node.links.get(linkId)?.link?.filesWritable(),
    receivedBytes: (linkId) => this.node.links.get(linkId)?.files.receivedBytes ?? 0,
    wireIds: (linkId) => this.node.links.get(linkId)?.files.wireIds,
    deleted: (linkId, messageId) => !!this.node.links.get(linkId)?.stored.deletedIds?.includes(messageId) || this.node.deviceOps.blockedChat(this.node.links.get(linkId)?.stored),
    messageExists: (linkId, messageId) => this.node.storage.hasMessage(linkId, messageId),
    namesMine: (linkId, wireId) => this.node.namesMine(linkId, wireId),
    storeMessage: (message) => this.node.storeMessage(message),
    patchMessage: async (linkId, messageId, change) => { if (await this.node.storage.patchMessage(linkId, messageId, change)) await this.node.messagesChanged(linkId, [messageId]); },
    place: (linkId) => {
      const place = arrivalKey(Date.now(), this.node.placedAt.get(linkId));
      this.node.placedAt.set(linkId, place);
      return place;
    },
    transfers: this.transfers,
    changed: (delayMs) => this.node.metaChanged(delayMs),
    // A file's progress, 4 states a second, a contact's new file or any other step of one: its chat's view built again
    // (what room its contact said it has), not every chat's.
    changedIn: (linkId, delayMs) => { if (this.node.links.has(linkId)) this.node.chatChanged(linkId, delayMs); else this.node.metaChanged(delayMs); },
    flush: (linkId) => this.node.flushState(linkId),
    settled: (linkId, fileId, record, seen) => {
      if (seen && record.direction === "in" && record.state === "done") this.node.cueFeedback({ cue: "downloaded", key: fileId }, this.node.chatOf(linkId));
      void this.node.noteFileEnd(linkId, fileId, record.state === "done" ? undefined : record.error ?? record.state, !seen);
    },
    // One room for both: an offer is decided beside the group files still coming, and a group file beside a chat's.
    groupsComing: (): number => this.node.groups.files?.stillComing() ?? 0,
    blocked: (linkId) => this.node.deviceOps.blockedChat(this.node.links.get(linkId)?.stored),
  });


  /**
   * The message that carries a file, read by its id: a file of mine is `me_<its time>`, a received one is named by its
   * wire id (files/3, a held file) or by its sender's time (files/2). The chat's history is read only when none of
   * those rows carries it, so a file costs the same in a long chat as in a short one.
   */
  async fileMessage(linkId: string, fileId: string): Promise<StoredMessage | undefined> {
    const stored = await fileStore.get(fileId).catch(() => undefined);
    const at = stored?.metadata?.timestamp, wireId = stored?.wireId;
    const ids = !stored ? [] : fileId.startsWith(`${linkId}-out-`) ? [`me_${at}`] : [`peer_${wireId}`, `peer_${at}`, `peer_${at}_${wireId}`];
    for (const id of ids) {
      const message = await this.node.storage.getMessage(linkId, id);
      if (message?.file?.id === fileId) return message;
    }
    return this.node.storage.findByFileId(linkId, fileId);
  }


  /**
   * A file transfer ended: when, on the message that carries the file. `again`: it ended in an earlier run and is shown
   * again as the chat connects, so what its message says of its end stays (only a receipt it never got is given).
   */
  async noteFileEnd(linkId: string, fileId: string, error?: string, again = false): Promise<void> {
    const message = await this.fileMessage(linkId, fileId);
    if (!message) return;
    const now = Date.now();
    if (!again) await this.node.chatOps.noteDetails(linkId, message.id, details => error
      ? (message.sender === "me" && details.sends?.length ? { ...details, sends: details.sends.map((s, i) => i === details.sends!.length - 1 ? { ...s, result: "failed", error } : s) } : details)
      : { ...details, completedAt: now, ...(message.sender === "me" && { receiptAt: now }) });
    // The contact's last acknowledgement comes once the file is stored there (files/2 after it is written, files/3 once
    // its digest checked out): its receipt. A file that went over the live session carries no delivery state while it
    // goes, so the receipt gives it two ticks, as a text gets from its own (WISP 401).
    if (!error && message.sender === "me" && message.delivery !== "delivered") {
      const marked = await this.node.storage.patchMessage(linkId, message.id, m => m.delivery === "delivered" ? null : { delivery: "delivered", deliveryError: undefined });
      if (marked) {
        void this.node.chatOps.notePendingOutbox(linkId, message.id, false).catch(() => {});
        await this.node.messagesChanged(linkId, [message.id]);
        this.node.chatChanged(linkId);
      }
    }
  }


  /**
   * Sends a file, or sends it again (the same `timestamp`). `replyTo` quotes a message of the chat (WISP 401 § Replies),
   * as a text reply does; sent again, the file keeps the reply its message has (`transferFile`). Without a reply, it
   * does what it does before any wait, so a second call for the same file finds it already transferring. `forwarded`:
   * the hop count of a forwarded file (WISP 400 § Forwards), kept with its message and sent with it every time.
   * Refused before anything could start (offline, a stopped chat, a contact whose app takes no files): the transfer
   * says failed, no message is kept, and the call rejects with the reason, so whoever asked can say it.
   */
  async sendFile({ linkId, file, timestamp, replyTo, forwarded: hops }: { linkId: string; file: MessageFile; timestamp: number; replyTo?: string; forwarded?: number }): Promise<void> {
    let reply: MessageReply | undefined;
    if (replyTo !== undefined) {
      const found = await this.node.replyFor(linkId, replyTo);
      if (typeof found === "string") throw new Error(found);
      reply = found;
    }
    const forwarded = readForwarded(hops);
    const answers = { ...(reply && { replyTo: reply }), ...(forwarded && { forwarded }) };
    const wire = reply && pairedWireReply(reply);
    // Only a chat still being added is waited for: otherwise nothing is awaited here, as said above. One waiting for its
    // turn to resume starts now (`ResumeTurns`).
    this.node.resumeTurns.now(linkId);
    const live = this.node.chatOps.linksAdding.has(linkId) ? await this.node.chatOps.linkWhenAdded(linkId) : this.node.links.get(linkId);
    // Deleted while it was still being prepared (a large file is copied in before this is called, services.ts): its
    // Delete said sending stops. Its row would be refused (`deletedIds`), but it was offered, held or queued all the
    // same, and its copy stayed here. Nothing goes, and the copy goes too.
    if (live?.stored.deletedIds?.includes(`me_${timestamp}`)) { await removeStored(file.id).catch(() => {}); return; }
    // The whole chat deleted meanwhile (`removedChats`), or deleted before this engine started (the extension's engine
    // starts again on its own, and a copy in goes on meanwhile): once the chats are restored (`transfersRestored`), every
    // chat kept here is in `links`, so none of this id is. Before that, a chat not restored yet is not taken for gone.
    // Its files went with it, but this copy and its record were written after, under its id, and nothing would name or
    // remove them again. They go, and the send is refused as before, with no transfer kept for a chat that is not here.
    // Only a file of that chat: the id is checked further down, after this, and the record must be filed under this
    // chat (a group's file is filed under `group:<id>`, never a chat's id).
    if (!live && file.id.startsWith(`${linkId}-out-`) && (this.node.removedChats.has(linkId)
      || (this.node.transfersRestored && (await fileStore.get(file.id).catch(() => undefined))?.linkId === linkId))) {
      await removeStored(file.id).catch(() => {});
      if (this.transfers.delete(file.id)) this.node.metaChanged();
      throw new Error("You are offline");
    }
    const fail = (error: string) => {
      const transfer = { state: "failed" as const, transferred: 0, size: file.size, error };
      this.transfers.set(file.id, transfer);
      void fileStore.updateTransfer(file.id, transfer).catch(() => {});
      this.node.metaChanged();
    };
    const refuse = (error: string): never => { fail(error); throw new Error(error); };
    if (!live?.link) return refuse("You are offline");
    if (this.transfers.get(file.id)?.state === "transferring") return;
    const wireId = file.id.slice(`${linkId}-out-`.length);
    if (file.id !== outgoingFileId(linkId, wireId)) return refuse("Invalid file id");
    // Sent, as a text is: whatever this side was typing or recording (a voice note) is done.
    this.node.setTyping({ linkId, typing: false });
    // A file too large to hold waits for the chat to be live instead, like one sent where nothing holds it.
    const holdable = heldFileBytes(file) <= HOLD_LIMITS.maxBundleBytes - 4096;
    if (!live.link.isDataLinkOpen) this.node.wakePeer(live);
    if (!(this.node.constructor as typeof GhostlyNode).takesFiles(live.link) && this.node.deviceOps.holdingFor(live) && holdable) {
      // The contact is away: the file waits in this device's storage, sealed for them.
      live.files.wireIds.add(wireId);
      this.transfers.set(file.id, { state: "transferring", transferred: 0, size: file.size });
      void this.node.storeMessage({ linkId, id: `me_${timestamp}`, text: fileMessageText(file), sender: "me", timestamp, via: "hold", delivery: "sending", file, ...answers })
        .then(() => this.node.hold.hold(linkId, { kind: "file", id: wireId, messageId: `me_${timestamp}`, ref: file.id, bytes: heldFileBytes(file), timestamp })).catch(() => {});
      return;
    }
    if (!(this.node.constructor as typeof GhostlyNode).takesFiles(live.link) && live.stored.profile && !live.link.isDataLinkOpen) {
      // Not live and nothing holds it: it waits here, with a cancel, and goes when the chat is live (WISP 500).
      if (this.node.chatOps.chatStopped(live)) return refuse(this.node.chatOps.chatStopped(live)!);
      live.files.wireIds.add(wireId);
      // The chat's outbox sends it among the texts: told of it, so a text written after it looks for it.
      void this.node.outboxFor(linkId).storing(this.node.storeMessage({ linkId, id: `me_${timestamp}`, text: fileMessageText(file), sender: "me", timestamp, via: "datalink", file,
        delivery: "waiting", deliveryError: "Sent when you are live.", ...answers }));
      return;
    }
    if (!(this.node.constructor as typeof GhostlyNode).takesFiles(live.link)) return refuse("Connect to an updated peer to send files");
    live.files.wireIds.add(wireId);
    void this.node.storeMessage({
      linkId,
      id: `me_${timestamp}`,
      text: fileMessageText(file),
      sender: "me",
      timestamp,
      via: "datalink",
      file,
      ...answers,
    });
    void this.node.transferFile(live, file, wireId, timestamp, fail, wire, forwarded);
  }


  /**
   * The file of a stored message goes over the open session: offered with files/3 when both sides agree it,
   * else whole with files/2, which takes up to 100 MB.
   */
  transferFile(live: LiveLink, file: MessageFile, wireId: string, timestamp: number, fail: (error: string) => void, reply?: WireReply, forwarded?: number): Promise<void> {
    const { link } = live;
    if (!link) { fail("You are offline"); return Promise.resolve(); }
    this.transfers.set(file.id, { state: "transferring", transferred: 0, size: file.size });
    // Settles once the file is said on the link (its files/3 offer, or the start of a files/2 send), or cannot be:
    // what was written after it may go then. Never with its bytes.
    let said = () => {};
    const offered = new Promise<void>(resolve => { said = resolve; });
    void (async () => {
      // Sent again: the reply its message carries goes with it again, and so does its hop count.
      if (!reply || !forwarded) {
        const message = await this.node.storage.getMessage(live.stored.id, `me_${timestamp}`);
        reply ??= message && wireReply(message);
        forwarded ??= message?.forwarded;
      }
      const large = await (this.node.constructor as typeof GhostlyNode).largeFilesAgreed(link), at = Date.now();
      await this.node.chatOps.noteDetails(live.stored.id, `me_${timestamp}`, details => ({ ...withSend(details, { at, ...pathSnapshot(live, "datalink"), result: "sent" }), sentAt: at, wire: fileWire(large ? "files/3" : "files/2", file.size) }));
      if (large) {
        // A transfer that ended for good (cancelled, declined) keeps saying why, rather than a bare failure with Retry.
        await this.fileDesk.offer(live.stored.id, file, wireId, timestamp, reply, forwarded).catch((error) => { if (!this.fileDesk.reshow(live.stored.id, file.id)) throw error; });
        return;
      }
      if (file.size > LIMITS.maxFileBytes) {
        return fail(`Your contact's app takes files up to ${Math.round(LIMITS.maxFileBytes / 1024 / 1024)} MB. Larger ones need an updated Ghostly on their side.`);
      }
      const stored = await fileStore.get(file.id);
      if (!stored) return fail("The file is gone");
      await fileStore.updateTransfer(file.id, { state: "transferring", transferred: 0, size: file.size });
      // Read a step at a time, wherever the bytes are: never the whole file at once.
      const source = streamStored(stored);
      said();
      await link.sendFile(
        { id: wireId, name: file.name, size: file.size, mime: file.mime, timestamp, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }), ...(reply && { reply }), ...(forwarded && { forwarded }) },
        source,
      );
    })().catch((error) => fail(error instanceof Error ? error.message : String(error))).finally(said);
    return offered;
  }


  fileAction({ linkId, fileId, action }: { linkId: string; fileId: string; action: "accept" | "decline" | "pause" | "resume" | "cancel" | "resend" | "request" }): void | Promise<void> {
    // A group's file (WISP 503): asked for (Download), asked for again or gone on with; stopped (Cancel, or Decline
    // for one not asked for yet) or paused. Its transfers are the group's to run.
    if (typeof linkId === "string" && linkId.startsWith("group:")) {
      if (!fileId.startsWith(`group-${linkId.slice("group:".length)}-`)) throw new Error("No such file in this group");
      if (action === "accept" || action === "request" || action === "resume") return this.node.groups.downloadFile(fileId);
      if (action === "cancel" || action === "decline" || action === "pause") return this.node.groups.haltFile(fileId, action === "pause");
      throw new Error("A group's file is not sent again from here");
    }
    const live = this.node.links.get(linkId);
    if (!live) throw new Error("No such chat");
    if (!["accept", "decline", "pause", "resume", "cancel", "resend", "request"].includes(action)) throw new Error("Unknown file action");
    // Taken only when it fits in the room left now (`FileDesk.accept`): one that does not keeps waiting.
    if (action === "accept") return this.fileDesk.accept(linkId, fileId).then(() => {});
    const now = this.fileDesk.act(linkId, fileId, action);
    // Sent again or asked again with no live session: it goes when the chat is live, and the chat tries now. One waiting
    // its turn to resume (`ResumeTurns`) has no link yet: it starts now, ahead of the line.
    const tries = live.link ? !live.link.isDataLinkOpen : this.node.resumeTurns.waits(linkId);
    if (!now && (action === "resend" || action === "request") && tries) void this.node.connect({ linkId }).catch(() => {});
  }


  /**
   * A file that waited for the chat to be live goes: said on the open session (see `transferFile`), and this returns
   * then, so the chat's outbox sends it in its place among the texts that waited (WISP 400, requirement 10). A file
   * for an app that turns out not to take files fails with that reason instead of waiting forever (WISP 03).
   * `cancelled`: whether it was deleted here since the outbox read it (`Outbox.cancel`); then nothing of it goes.
   */
  async sendWaitingFile(linkId: string, message: StoredMessage, cancelled: () => boolean): Promise<void> {
    const live = this.node.links.get(linkId), file = message.file;
    // Deleted here or for everyone, its row not gone yet (a delete the app stopped in): nothing of it goes.
    if (this.deletedHere(linkId, message.id)) return;
    if (live?.link && file && !live.link.isDataLinkOpen) return this.node.sayFileOnFloor(live, message, cancelled);
    if (!live?.link?.isDataLinkOpen || !file) return;
    // Said on the floor before: it needs no more retries there, it goes live now.
    if (message.fileOnFloor === "sent" || message.fileOnFloor === "seen") void live.link.settleDht(dhtFileId(file.id.slice(`${linkId}-out-`.length))).catch(() => {});
    // A session that just opened has not heard the contact's capabilities yet (files/3 comes in them): asked a little.
    if (!(this.node.constructor as typeof GhostlyNode).takesFiles(live.link)) await (this.node.constructor as typeof GhostlyNode).largeFilesAgreed(live.link);
    // Cancel sending during that wait: it stays deleted here, and nothing of it goes.
    if (cancelled() || !live.link.isDataLinkOpen) return;
    if (!(this.node.constructor as typeof GhostlyNode).takesFiles(live.link)) {
      await this.node.storage.updateDelivery(linkId, message.id, "failed", "Your contact's app cannot receive files.");
      void this.node.chatOps.notePendingOutbox(linkId, message.id, false).catch(() => {});
    } else {
      // Marked on its row as it is now, never written back as read before the wait: a row deleted meanwhile stays gone.
      const sent = await this.node.storage.patchMessage(linkId, message.id, current => current.delivery !== "waiting" ? null : { delivery: undefined, deliveryError: undefined, resendUntil: undefined });
      if (!sent || cancelled()) return;
      void this.node.chatOps.notePendingOutbox(linkId, message.id, false).catch(() => {});
      await this.node.transferFile(live, file, file.id.slice(`${linkId}-out-`.length), message.timestamp, error => {
        this.transfers.set(file.id, { state: "failed", transferred: 0, size: file.size, error });
        this.node.metaChanged();
      }, wireReply(message));
    }
    await this.node.messagesChanged(linkId, [message.id]);
  }


  /**
   * A waiting file's offer can go on the DHT floor now: the chat is not live, the contact's app shows a file before its
   * bytes (`dht-file/1`), it was not said there yet, and the floor has room (one text or offer at a time).
   */
  fileFloorReady(live: LiveLink | undefined, message: StoredMessage): boolean {
    const link = live?.link, file = message.file;
    if (!link || !file || !live.stored.profile || live.stored.group || message.fileOnFloor || link.isDataLinkOpen) return false;
    return !link.fileAnnounceError(floorOffer(live.stored.id, file), message.timestamp, wireReply(message), message.forwarded);
  }


  /**
   * Says a waiting file's offer on the DHT floor: the contact's chat shows its bubble in its place, and the bytes go once
   * live (the file stays `waiting`). Once only: an offer that cannot go there (a name too long) waits as before.
   * `cancelled`: whether it was deleted here since the outbox read it (`Outbox.cancel`).
   */
  async sayFileOnFloor(live: LiveLink, message: StoredMessage, cancelled: () => boolean = () => false): Promise<void> {
    const link = live.link, file = message.file, linkId = live.stored.id;
    if (!link || !file || message.fileOnFloor || !this.fileFloorReady(live, message)) return;
    const offer = floorOffer(linkId, file), at = Date.now();
    this.floorSaying.add(file.id);
    let error: string | null;
    try { error = await link.announceFile(offer, message.timestamp, wireReply(message), message.forwarded); }
    finally { this.floorSaying.delete(file.id); }
    const said = !error && link.dhtPendingId === dhtFileId(offer.wireId);
    if (!said && error !== DHT_FILE_TOO_LARGE) return;
    const noted = await this.node.storage.patchMessage(linkId, message.id, current => current.delivery !== "waiting" || current.fileOnFloor ? null
      : { fileOnFloor: said ? "sent" : "unfit", ...(said && { details: withSend(current.details, { at, ...pathSnapshot(live, "pkarr"), result: "sent" }) }) });
    // Cancel sending while it was being said: the delete read no `fileOnFloor` on its row, so it withdrew nothing, and
    // the contact may have its bubble already. Withdrawn here as one cancelled after it was said (`forgetMessage`).
    if (said && cancelled()) await this.withdrawFloorFile(live, offer.wireId);
    // Its receipt finds it by its floor id; a list not read yet reads it from the history (`floorFilesOf`).
    else if (said && noted) await live.floorFiles?.then(known => known.set(dhtFileId(offer.wireId), message.id), () => {});
    await this.node.messagesChanged(linkId, [message.id]);
  }


  /** The waiting files whose offer is being said on the DHT floor right now (`sayFileOnFloor`), by file id. */
  readonly floorSaying = new Set<string>();


  /**
   * A text of mine, or a file's offer, deleted here leaves the DHT floor (`withdrawDht`). With no link running (the
   * profile offline, the chat not started yet), the floor's saved state lets go of it instead: kept there, the next
   * start published it again to the away contact, and `--purge` left its words in the chat's row. Its
   * envelope may still be on the relays: the chat's next link puts its first one out at once (`floorReplace`).
   */
  async withdrawFromFloor(live: LiveLink, floorId: string): Promise<void> {
    if (live.link) { await live.link.withdrawDht(floorId).catch(() => {}); return; }
    const state = live.stored.dhtDeliveryState, pending = state?.pending;
    if (!state || !pending || (pending.message[0] !== floorId && pending.edit?.[0] !== floorId)) return;
    const { pending: _withdrawn, ...kept } = state;
    live.stored = { ...live.stored, dhtDeliveryState: kept };
    if (pending.attempts > 0 && pending.expires > Date.now()) live.floorReplace = true;
    await this.node.storage.patchLink(live.stored.id, { dhtDeliveryState: kept }).catch(() => {});
  }


  /**
   * A file of mine said on the floor and deleted here before it went live: the floor stops saying it (`withdrawDht`: a
   * new envelope without it takes its place, as for a text; only settled, the relays kept its offer for minutes and a
   * contact who read them then got its bubble), and the next session that carries files/3 tells a bubble the contact
   * already has that it was cancelled (`sayWithdrawnFiles`). The chat keeps its id first (`noteWithdrawnFile`): a start
   * after an app stopped while the floor's withdraw was on its way finishes it (`withdrawLeftOnFloor`).
   */
  async withdrawFloorFile(live: LiveLink, wireId: string): Promise<void> {
    await this.noteWithdrawnFile(live, wireId);
    await this.fileLeavesFloor(live, wireId);
  }


  /** The floor stops saying the offer of a file of mine (`withdrawFromFloor`, by its floor id), kept in `leavingFloor` meanwhile. */
  fileLeavesFloor(live: LiveLink, wireId: string): Promise<void> {
    const leaving = this.withdrawFromFloor(live, dhtFileId(wireId));
    this.leavingFloor.set(wireId, leaving);
    void leaving.finally(() => { if (this.leavingFloor.get(wireId) === leaving) this.leavingFloor.delete(wireId); }).catch(() => {});
    return leaving;
  }


  /**
   * Floor withdraws of files deleted here still on their way (`forgetMessage` does not wait for them), by the file's wire
   * id: a one-shot's delete awaits them, and a delete for everyone the one of its file.
   */
  readonly leavingFloor = new Map<string, Promise<void>>();


  /** A file of mine said on the floor is withdrawn: its id saved with the chat (`withdrawnFiles`, the newest 64). */
  noteWithdrawnFile(live: LiveLink, wireId: string): Promise<void> {
    live.stored = { ...live.stored, withdrawnFiles: [...(live.stored.withdrawnFiles ?? []).filter(id => id !== wireId), wireId].slice(-64) };
    return this.node.storage.patchLink(live.stored.id, { withdrawnFiles: live.stored.withdrawnFiles });
  }


  /**
   * At a chat's start, before its link runs: the floor's saved state still says the offer of a file withdrawn here (the
   * app stopped while its withdraw waited behind a read of the away contact's mailbox). It lets go of it now, or the
   * link published it again to the contact.
   */
  async withdrawLeftOnFloor(live: LiveLink): Promise<void> {
    const pending = live.stored.dhtDeliveryState?.pending?.message[0];
    if (pending && live.stored.withdrawnFiles?.some(id => dhtFileId(id) === pending)) await this.withdrawFromFloor(live, pending);
  }


  /**
   * A waiting row of mine the chat lists as deleted here or for everyone (`deletedIds`, `removals`): its delete did not
   * end (the app stopped before its row went). Nothing of it goes; a start removes it.
   */
  deletedHere(linkId: string, messageId: string): boolean {
    const stored = this.node.links.get(linkId)?.stored;
    return !!stored && (!!stored.deletedIds?.includes(messageId) || !!stored.removals?.some(r => r.id === messageId));
  }


  /** A receipt on the DHT floor that names a waiting file's offer (`dhtFileId`): its bubble is in place on the contact's side. */
  async fileSeenOnFloor(linkId: string, id: string): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live) return;
    const said = await this.node.floorFilesOf(live), messageId = said.get(id);
    if (!messageId) return;
    said.delete(id);
    const seen = await this.node.storage.patchMessage(linkId, messageId, current => current.fileOnFloor !== "sent" ? null
      : { fileOnFloor: "seen", ...(current.delivery === "waiting" && { deliveryError: "Your contact sees it. The file goes when you are live." }) });
    if (seen) await this.node.messagesChanged(linkId, [messageId]);
  }


  /**
   * The files of mine said on the floor and not seen there yet, their message by their floor id (`dhtFileId`). Read from
   * the chat's history once in a run, then kept as files are said (`sayFileOnFloor`): a receipt that names none of them
   * costs the same in a long chat as in a short one.
   */
  floorFilesOf(live: LiveLink): Promise<Map<string, string>> {
    const linkId = live.stored.id, prefix = `${linkId}-out-`;
    return live.floorFiles ??= this.node.storage.getFileMessages(linkId).then(files => new Map(files
      .filter(m => m.sender === "me" && m.file?.id.startsWith(prefix) && m.fileOnFloor === "sent")
      .map(m => [dhtFileId(m.file!.id.slice(prefix.length)), m.id])), error => { live.floorFiles = undefined; throw error; });
  }


  /**
   * A file the contact said on the DHT floor (WISP 403 § Files): its bubble takes its place now, waiting for its bytes,
   * and the offer that comes live takes it over (`FileDesk.announce`). Nothing when this chat knows the file already
   * (its offer came first), or its message was deleted here.
   */
  async fileAnnounced(linkId: string, said: DhtFileAnnouncement & { timestamp: number; reply?: { i: string }; forwarded?: number }, packet: DhtPacketFacts): Promise<void> {
    // Under the wire id of a message of mine: dropped, as a text is (`storeNewMessage`).
    if (await this.node.namesMine(linkId, said.wireId)) return;
    const live = this.node.links.get(linkId);
    if (!live || this.node.deviceOps.blockedChat(live.stored)) return;
    // An id a payment or request line takes: never a file's (`storeNewMessage`).
    if (PAYMENT_LINE_ID.test(said.wireId)) return;
    const id = `peer_${said.wireId}`;
    if (live.stored.deletedIds?.includes(id) || live.files.wireIds.has(said.wireId)) return;
    const local = `${linkId}-in-${toBase64Url(randomBytes(12))}`;
    // Taken now, before anything is awaited: an offer that comes meanwhile finds its bubble, and makes no second one.
    if (!this.fileDesk.announce(linkId, said.wireId, local, said.size)) return;
    if (await this.node.storage.hasMessage(linkId, id)) { this.fileDesk.takeAnnounced(linkId, said.wireId); return; }
    const file: MessageFile = { id: local, name: said.name, size: said.size, mime: said.mime, ...(said.voice && { voice: said.voice }), ...(said.video && { video: said.video }), ...(said.image && { image: said.image }) };
    this.node.transportOps.chatInUse(live);
    await fileStore.put({ id: local, linkId, direction: "in", createdAt: Date.now(), announced: said.wireId,
      metadata: { name: said.name, size: said.size, mime: said.mime, timestamp: said.timestamp, voice: said.voice, video: said.video, image: said.image } });
    await this.node.storeMessage({ linkId, id, text: fileMessageText(file), sender: "peer", timestamp: said.timestamp, via: "pkarr", file,
      ...(said.reply && { replyTo: receivedPairedReply(said.reply) }), ...(said.forwarded && { forwarded: said.forwarded }),
      details: { wire: { frame: "_dm envelope", protocol: DHT_FILE_CAPABILITY, plaintextBytes: utf8Encode(said.name).length, wireBytes: packet.packetBytes },
        dht: { seq: packet.seq, issued: packet.issued, expires: packet.expires, packetBytes: packet.packetBytes, nonce: packet.nonce, recordKey: packet.recordKey, records: packet.records } } });
  }


  /**
   * Files of mine said on the floor and deleted here before they went live: a session that carries files/3 says each is
   * cancelled, so the contact's bubble stops waiting for it.
   */
  sayWithdrawnFiles(linkId: string): void {
    const live = this.node.links.get(linkId), ids = live?.stored.withdrawnFiles;
    if (!live?.link || !ids?.length) return;
    const left = ids.filter(id => !live.link!.sendFilesFrame({ t: "pf-abort", id }));
    live.stored = { ...live.stored, withdrawnFiles: left.length ? left : undefined };
    void this.node.storage.patchLink(linkId, { withdrawnFiles: live.stored.withdrawnFiles });
  }


  /**
   * The chat is live: what waited for it goes now, in the order it was written. A 1:1 chat's files go with its texts,
   * through its outbox (`sendWaitingFile`); here its payment requests, and everything of any other chat.
   */
  async sendWaiting(linkId: string): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.link?.isDataLinkOpen) return;
    const withTexts = this.node.outboxFor(linkId).sendsFiles;
    const known = await this.waitingSendsOf(live), waiting: StoredMessage[] = [];
    for (const id of [...known]) {
      const message = await this.node.storage.getMessage(linkId, id);
      // Deleted, or gone since (a 1:1 chat's file goes through its outbox): it waits no more.
      if (!message || !waitsForLive(message)) known.delete(id);
      else if ((message.file && !withTexts) || message.paymentId) waiting.push(message);
    }
    waiting.sort((a, b) => a.timestamp - b.timestamp);
    // A session that just opened has not heard the contact's capabilities yet (files/3 comes in them): asked a little.
    if (waiting.some((m) => m.file) && !(this.node.constructor as typeof GhostlyNode).takesFiles(live.link)) await (this.node.constructor as typeof GhostlyNode).largeFilesAgreed(live.link);
    for (const message of waiting) {
      if (message.file) {
        if (!(this.node.constructor as typeof GhostlyNode).takesFiles(live.link)) {
          await this.node.storage.updateDelivery(linkId, message.id, "failed", "Your contact's app cannot receive files.");
          void this.node.chatOps.notePendingOutbox(linkId, message.id, false).catch(() => {});
          continue;
        }
        const file = message.file, wireId = file.id.slice(`${linkId}-out-`.length);
        // Marked on its row as it is now, never written back as read before the wait: a row deleted meanwhile stays gone.
        const sent = await this.node.storage.patchMessage(linkId, message.id, current => current.delivery !== "waiting" ? null : { delivery: undefined, deliveryError: undefined, resendUntil: undefined });
        if (!sent) { known.delete(message.id); continue; }
        void this.node.chatOps.notePendingOutbox(linkId, message.id, false).catch(() => {});
        void this.node.transferFile(live, file, wireId, message.timestamp, error => {
          this.transfers.set(file.id, { state: "failed", transferred: 0, size: file.size, error });
          this.node.metaChanged();
        }, wireReply(message));
      } else {
        // The desk's replay has sent every pending request of this chat on the open session.
        if (live.link.supportsPayments) {
          const at = Date.now();
          await this.node.storage.putMessage({ ...sentNow(message), details: { ...withSend(message.details, { at, ...pathSnapshot(live, "datalink"), result: "sent" }), sentAt: at } });
        } else {
          await this.node.storage.updateDelivery(linkId, message.id, "failed", "Your contact's app cannot receive payment requests.");
          void this.node.chatOps.notePendingOutbox(linkId, message.id, false).catch(() => {});
        }
      }
      known.delete(message.id);
    }
    if (waiting.length) await this.node.messagesChanged(linkId, waiting.map(m => m.id));
  }


  /**
   * A 1:1 chat's rows whose wire id (`StoredMessage.wireId`) is `wireId`, ordered by `(timestamp, id)` via `byLinkWire`.
   */
  rowsByWireId(live: LiveLink, wireId: string): Promise<StoredMessage[]> {
    return this.node.storage.findByWireId(live.stored.id, wireId);
  }


  /**
   * The ids of my messages that wait for the live link (`waitsForLive`). A chat loaded at the start has them from that
   * read; any other reads its recent window plus file/payment indexes once in a run.
   */
  waitingSendsOf(live: LiveLink): Promise<Set<string>> {
    const linkId = live.stored.id;
    return live.waitingSends ??= Promise.all([
      this.node.chatOps.readRecentWindow(linkId, Date.now() - RESEND_POLICY.windowMs),
      this.node.storage.getFileMessages(linkId),
      Promise.all(
        this.node.desk.records()
          .filter(p => p.linkId === linkId && p.direction === "out" && p.state === "pending")
          .map(p => this.node.storage.findByPaymentId(linkId, p.id, { sender: "me" })),
      ),
    ]).then(([{ messages }, files, pays]) => new Set([
      ...files.filter(waitsForLive).map(m => m.id),
      ...messages.filter(waitsForLive).map(m => m.id),
      ...pays.filter((m): m is StoredMessage => !!m && waitsForLive(m)).map(m => m.id),
    ]), error => { live.waitingSends = undefined; throw error; });
  }


  receiveFile(
    linkId: string,
    wire: { id: string; name: string; size: number; mime: string; timestamp: number; voice?: MessageFile["voice"]; video?: MessageFile["video"]; image?: MessageFile["image"]; reply?: WireReply; forwarded?: number },
  ): FileSink | string {
    const files = this.node.links.get(linkId)?.files;
    // A blocked contact's: refused as a chat that is gone refuses it (files/2 has no way to leave it unanswered).
    if (!files || this.node.deviceOps.blockedChat(this.node.links.get(linkId)?.stored)) return "refused";
    // A known id could only be a replay or an attempt to pass for a file we already have.
    if (files.wireIds.has(wire.id)) return "duplicate file id";
    if (files.receivedBytes + wire.size > LIMITS.maxStoredIncomingBytesPerPeer) return "no room for more files";
    // files/2 cannot ask the person (WISP 501): it takes only what files/3 would take without asking. Every Ghostly app
    // lists files/3, so a larger file here comes from an app that left it out to skip the question.
    if (wire.size > FILE_LIMITS.askAboveBytes) return "file too large without files/3";
    if (files.receivedBytes + this.fileDesk.autoTaken(linkId) + wire.size > FILE_LIMITS.autoAcceptBytesPerPeer) return "no more files without asking";
    // Said on the floor first and sent whole now (files/2 names its message by the sender's time): the bubble that
    // waited for it goes, so the file shows once.
    const said = this.fileDesk.takeAnnounced(linkId, wire.id);
    if (said) void this.node.storage.deleteMessage(linkId, `peer_${wire.id}`).then(() => fileStore.delete(said)).then(() => this.node.messagesChanged(linkId, [`peer_${wire.id}`])).catch(() => {});

    // The local id is ours, never the peer's: whatever it announces cannot replace a stored file.
    const { reply: _reply, ...announced } = wire;
    const file: MessageFile = { ...announced, id: `${linkId}-in-${toBase64Url(randomBytes(12))}` };
    files.wireIds.add(wire.id);
    files.receivedBytes += wire.size;
    files.incoming.set(wire.id, { localId: file.id, size: wire.size });
    let cancelled = false;
    // The bytes go to storage as they arrive, in order: never gathered whole in memory.
    const appender = fileBytes().then((bytes) => new FileAppender(bytes, file.id));
    let writing: Promise<void> = appender.then(() => {});
    const discard = () => appender.then((a) => a.bytes.remove(file.id)).catch(() => {});
    this.transfers.set(file.id, { state: "transferring", transferred: 0, size: file.size });
    // The app has its transfer before its message: a file shown with no transfer and no bytes reads as gone, and one
    // that arrived within the state's usual wait said "No longer available" until it was all here.
    this.node.flushState(linkId);
    // files/2 names a file's message by the sender's time, as the sender's reactions, edits and deletes do. Another
    // file (or a message) already at that time keeps its place, and this one gets an id of its own: its bytes never
    // land without a message. The same file sent again after its transfer failed lands in the message it had.
    const first = `peer_${wire.timestamp}`, own = `${first}_${wire.id}`;
    const messageIds = (files.messageIds ??= new Map());
    const holder = messageIds.get(first);
    if (holder === undefined) messageIds.set(first, wire.id);
    const storeFileMessage = (id: string) => this.node.storeMessage({
      linkId,
      id,
      // The id both sides know the file by: what a reply to it names (WISP 400 § Replies).
      wireId: wire.id,
      text: fileMessageText(file),
      sender: "peer",
      timestamp: wire.timestamp,
      via: "datalink",
      file: { id: file.id, name: file.name, size: file.size, mime: file.mime, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) },
      ...(wire.reply && { replyTo: receivedPairedReply(wire.reply) }), ...(wire.forwarded && { forwarded: wire.forwarded }),
      details: { wire: fileWire("files/2", wire.size) },
    });
    const messageStored = (async (): Promise<string> => {
      let id = holder === undefined || holder === wire.id ? first : own;
      if (id === first && (holder === wire.id || await this.node.storage.hasMessage(linkId, first))) {
        const again = await this.node.storage.patchMessage(linkId, first, (m) => m.sender === "peer" && m.wireId === wire.id && m.file ? { file: { ...m.file, id: file.id } } : null);
        if (again) { await this.node.messagesChanged(linkId, [first]); return first; }
        if (holder !== wire.id) id = own;
      }
      await storeFileMessage(id);
      return id;
    })();
    void messageStored.catch(() => {});
    return {
      write: (chunk) => (writing = writing.then(async () => { if (!cancelled) await (await appender).append(chunk); })),
      // The message keeps the announced type for display; the bytes are served as something inert.
      close: async (digest?: string) => {
        const messageId = await messageStored;
        await writing;
        if (cancelled) throw new Error("Transfer cancelled");
        const live = this.node.links.get(linkId);
        // Deleted while it was still arriving: the bytes have nowhere to land, and give their room back.
        if (live?.stored.deletedIds?.includes(messageId)) {
          await discard();
          throw new Error("The receiving message was deleted");
        }
        const written = await appender;
        await written.close();
        await fileStore.put({
          id: file.id,
          linkId,
          bytes: written.bytes.kind,
          createdAt: Date.now(),
          direction: "in",
          wireId: wire.id,
          digest,
          metadata: { name: wire.name, size: wire.size, mime: wire.mime, timestamp: wire.timestamp, voice: wire.voice, video: wire.video, image: wire.image },
        });
        if (cancelled) { await removeStored(file.id); throw new Error("Transfer cancelled"); }
      },
      abort: () => { cancelled = true; void writing.then(discard, discard); },
    };
  }


  /** Maps a wire id from the data link to the local id; an incoming file that ended is settled here. */
  localFileId(linkId: string, wireId: string, direction: "in" | "out", settled?: { failed: boolean }): string | undefined {
    if (direction === "out") return outgoingFileId(linkId, wireId);
    const files = this.node.links.get(linkId)?.files;
    const entry = files?.incoming.get(wireId);
    if (!files || !entry) return undefined;
    if (settled) {
      files.incoming.delete(wireId);
      // Only what was not kept gives its room back.
      if (settled.failed) { files.receivedBytes -= entry.size; files.wireIds.delete(wireId); }
    }
    return entry.localId;
  }


  fileProgress(fileId: string | undefined, transferred: number): void {
    if (!fileId) return;
    const transfer = this.transfers.get(fileId);
    if (!transfer || transfer.state !== "transferring") return;
    transfer.transferred = transferred;
    // A file's progress is no chat's: every chat's view stays as it was.
    this.node.scheduleState(250);
  }


  /**
   * A files/2 transfer ended. `direction` is the wire's: its view has none (no files/3 transfer to pause or cancel), so
   * read from the view, a file received whole never played the "downloaded" sound.
   */
  fileSettled(fileId: string | undefined, error?: string, linkId?: string, direction?: "in" | "out"): void {
    if (!fileId) return;
    const transfer = this.transfers.get(fileId);
    if (!transfer) return;
    if (linkId) void this.node.noteFileEnd(linkId, fileId, error);
    if (linkId && !error && (direction ?? transfer.direction) === "in" && transfer.state === "transferring") this.node.cueFeedback({ cue: "downloaded", key: fileId }, this.node.chatOf(linkId));
    this.transfers.set(fileId, error ? { ...transfer, state: "failed", error } : { ...transfer, state: "done", transferred: transfer.size });
    const state = this.transfers.get(fileId)!;
    void fileStore.updateTransfer(fileId, state).catch(() => {});
    // Done: said in one state, then left to its record (`briefViews`), as files/3's are (`FileDesk.finished`).
    if (!error) this.node.brief(fileId);
    this.node.metaChanged();
  }


  /** `id`'s view goes in the next state sent, and then away (`briefViews`). */
  brief(id: string): void {
    const view = this.transfers.get(id);
    if (view) this.briefViews.set(id, view);
  }


  /** A state went with the brief views: they go, so the next states do not carry them (`briefViews`). */
  dropBriefViews(): void {
    for (const [id, view] of this.briefViews) if (this.transfers.get(id) === view) this.transfers.delete(id);
    this.briefViews.clear();
  }

  stop(): void {
    this.fileDesk.stop();
  }
}
