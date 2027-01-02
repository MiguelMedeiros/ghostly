import { RATCHET_CAPABILITY } from "@ghostly/core";
import { parseCallSignal } from "@ghostly/core";
import { BUTTON_ID, EDIT_CAPABILITY, MAX_EDITS_PER_MESSAGE, STATUS_CARD_LIMITS, forwardedAgain, statusCardText, type StatusCard, type WireEdit } from "@ghostly/core";
import { FORWARD_MESSAGES, FORWARD_MESSAGE_GONE, FORWARD_TARGETS, copyForForward, forwardError, forwardKind, type ForwardResult } from "./forwards";
import { STATUS_IDLE_AFTER_MS, liveStatus, personStatus, type PersonStatus, type Presence, type StatusState } from "@ghostly/core";
import { arrivalKey, claimedTime, heardTime, receivedTimestamp, shownTime, typingActivity, type TypingKind, type GroupMention } from "@ghostly/core";
import { INVITE_TAKEN, sanitizeDisplayText, sinceRepeat } from "@ghostly/core";
import { REACTION_LIMITS, ReactionWindow, queueReaction, validReactionNumber } from "@ghostly/core";
import { COMMUNITY_PIN_FRAME, PIN_LIMITS, nextPinNumber, pinIsNewer, type WirePin } from "@ghostly/core";
import { parseLinkPreview, pairedMessageFrame, pairedMessageFits, pairedEditFits, PAIRED_FRAME_TOO_LARGE, MESSAGE_PACED, type LinkPreview, HOLD_LIMITS, MAX_DHT_TEXT_BYTES, heldFileBytes } from "@ghostly/core";
import { GhostLink, utf8Encode, emptyLinkRecords, createRelayPayload, type Identity, DHT_TEXT_BYTES, DHT_MESSAGE_TTL, LIMITS, createChatInvite, createIdentity, decodeInviteCode, inviteOwnership, OwnInviteError, encodeInviteCode, identityFromSeedB64, randomBytes, toBase64Url, type LinkParams } from "@ghostly/core";
import { SavedMessages } from "./saved";
import { ChatTextSearch } from "./chatSearch";
import { fileStore } from "../shared/idb";
import { isRefusalId } from "../shared/refusals";
import { removeStored, storedSize } from "../shared/storedFiles";
import { groupFileId } from "./groupFiles";
import type { MessageDetails, MessageDetailsView, MessageFile, CardIndexRow, SavedMessage, MessagePage, MessagePress, MessageReply, ReactionNote, MessageSend, StoredLink, StoredMessage, StoredPin } from "../shared/types";
import { withoutFrame } from "../shared/messageChanges";
import { pairedWireReply, replyRef, replyTo as replyToOriginal } from "../shared/replies";
import { isSystemLine } from "../shared/systemLines";
import { paymentAlias } from "../shared/paymentIds";
import { buttonPress, buttonsState, messageButtons } from "../shared/buttons";
import { canEdit, canRemove, isJoinNotice, takesPeerEdit, withEdit } from "../shared/edits";
import { isPurePlsEscrowEnvelope } from "../shared/plsEscrowFilter";
import { CardEditPacer, EditBuffer, EditQueue } from "./edits";
import { QuotePurges, QuoteSweeps, removalNumber, removalRow, withRemoval, type Removal, type RemovedQuotes } from "./removals";
import { keptEdit, keptEditRow, withKeptEdit, withoutKeptEdit, type KeptEdit } from "./keptEdits";
import { composeDetails, pathSnapshot, withSend, type PathSnapshot } from "./messageDetails";
import { idbStoragePort, type MessageSearchCursor, type MessageSearchPage, type StoragePort } from "./db";
import { settleAhead } from "./arrival";
import { pinKey } from "./groups";
import { AUTHOR_ORDER_ROOM } from "./groupAuthorOrder";
import { Reactions, latestReaction, noteAfterChange, noteIfStanding, reactionNote, reactionsBefore } from "./reactions";
import { mayPinIn, myPin, pinnedRow, type PinsHost } from "./pins";
import { parsePayLink } from "./communityPay";
import { NotSent, Outbox } from "./outbox";
import { CLOCK_SAMPLES, writtenAt } from "./attention";
import { waitLeft } from "./clockWait";
import { withRemovedRef, withDeletedId, CARD_RESTORE_MOST, CARD_RESTORE_MS, UNRESOLVED_QUOTES_MAX, cardRestoreTiming, REACTION_RESEND_MS, DHT_EDIT_WAITS, DHT_TEXT_WAITS, FILES_END_MS, REACTION_NOTES_KEPT, BUTTON_PRESS_MS, CARD_PRESSES_MAX, type LiveLink, pkarrSeenAt, waitsForLive, cardDue, isOutboxPending, byMessageTimeAndId, contactJoinRow, CHAT_BOOT_WINDOW, CHAT_BOOT_MAX_ROWS, contactJoinRowStored, participationKeyOf, linkFilesFrom, type SpareInvite, SPARE_INVITE_WARM_EVERY_MS, SPARE_INVITE_WARM_AFTER_TAKE_MS, SPARE_INVITE_MIN_AGE_MS, SPARE_INVITE_MAX_AGE_MS, WARM_DATED_BACK_MS, newLiveLink, linkPinShown, LIMITED_MODE_ERROR, PAYMENT_LINE_ID, wireReply, dhtByChoice, cardToSend, removes, cardCapability, outgoingFileId, TIMER_MAX_MS } from "./nodeTypes";
import type { GhostlyNode } from "./node";
export interface HistoryReaderSelf {
  storage?: StoragePort;
  links?: Map<string, LiveLink>;
  storedPage?: (asked: { linkId: string; limit?: number; before?: string | number; after?: string | number }) => Promise<MessagePage>;
  pagePlace?: (linkId: string, bound: string | number, side: "before" | "after") => Promise<{ timestamp: number; id?: string }>;
}

export async function node_getMessages(self: HistoryReaderSelf | null | undefined, linkId: string): Promise<StoredMessage[]> {
  return (await (self?.storage ?? idbStoragePort).getMessages(linkId)).map(withoutFrame);
}

export async function node_fileMessages(self: HistoryReaderSelf | null | undefined, linkId: string): Promise<StoredMessage[]> {
  return (await (self?.storage ?? idbStoragePort).getFileMessages(linkId)).map(withoutFrame);
}

export async function node_searchMessages(
  self: HistoryReaderSelf | null | undefined,
  params: { query: string; linkId?: string; linkIds?: readonly string[]; limit?: number; cursor?: MessageSearchCursor; maxScan?: number },
): Promise<MessageSearchPage> {
  if (typeof params?.query !== "string") throw new Error("query: the text to search for");
  const limit = params.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
  const page = await (self?.storage ?? idbStoragePort).searchMessages(params.query, {
    ...(params.linkId !== undefined && { linkId: params.linkId }),
    ...(params.linkIds !== undefined && { linkIds: params.linkIds }),
    limit,
    ...(params.cursor !== undefined && { cursor: params.cursor }),
    ...(params.maxScan !== undefined && { maxScan: params.maxScan }),
  });
  return { ...page, messages: page.messages.map(withoutFrame) };
}

export async function node_getMessage(self: HistoryReaderSelf | null | undefined, linkId: string, id: string): Promise<StoredMessage | undefined> {
  const message = await (self?.storage ?? idbStoragePort).getMessage(linkId, id);
  return message && withoutFrame(message);
}

export async function node_messagesByWireId(self: HistoryReaderSelf | null | undefined, linkId: string, wireId: string): Promise<StoredMessage[]> {
  if (linkId.startsWith("group:")) return [];
  const live = self?.links?.get(linkId);
  if (live?.stored.group) return [];
  const rows = await (self?.storage ?? idbStoragePort).findByWireId(linkId, wireId);
  return rows.map(withoutFrame);
}

export async function node_pagePlace(self: HistoryReaderSelf | null | undefined, linkId: string, bound: string | number, side: "before" | "after"): Promise<{ timestamp: number; id?: string }> {
  if (typeof bound === "number") {
    if (Number.isNaN(bound)) throw new Error(`${side}: a time or a message id`);
    return { timestamp: bound };
  }
  const from = await (self?.storage ?? idbStoragePort).getMessage(linkId, bound);
  if (!from) throw new Error(`No message ${bound}`);
  return from;
}

export async function node_storedPage(self: HistoryReaderSelf | null | undefined, { linkId, limit = 50, before, after }: { linkId: string; limit?: number; before?: string | number; after?: string | number }): Promise<MessagePage> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
  const port = self?.storage ?? idbStoragePort;
  const resolvePlace = self?.pagePlace ? (id: string, b: string | number, s: "before" | "after") => self.pagePlace!(id, b, s) : (id: string, b: string | number, s: "before" | "after") => node_pagePlace(self, id, b, s);
  const end = before === undefined ? undefined : await resolvePlace(linkId, before, "before");
  if (after === undefined) return port.getMessagePage(linkId, { limit, before: end });
  return port.getMessagePageAfter(linkId, { limit, before: end, after: await resolvePlace(linkId, after, "after") });
}

export async function node_messagePage(self: HistoryReaderSelf | null | undefined, asked: { linkId: string; limit?: number; before?: string | number; after?: string | number }): Promise<MessagePage> {
  const page = self?.storedPage ? await self.storedPage(asked) : await node_storedPage(self, asked);
  return { ...page, messages: page.messages.map(withoutFrame) };
}

export async function node_statusCardIndex(self: HistoryReaderSelf | null | undefined): Promise<CardIndexRow[]> {
  const rows: CardIndexRow[] = [];
  for (const m of await (self?.storage ?? idbStoragePort).getCardMessages()) {
    if (m.card?.kind !== "task" && m.card?.kind !== "routine" && m.card?.kind !== "usage") continue;
    rows.push({ linkId: m.linkId, id: m.id, card: m.card, sender: m.sender, ...(m.member && { member: m.member }), timestamp: m.timestamp, ...(m.edit && { editedAt: m.edit.at }) });
  }
  return rows;
}

export class ChatOps {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
    this.saved = new SavedMessages(() => this.node.metaChanged(), this.node.storage);
    this.chatSearch = new ChatTextSearch(this.node.storage);
  }

  /** The next chat's keys, warmed on the network ahead of time (`takeInvite`). */
  spare: SpareInvite | null = null;

  spareTimer: ReturnType<typeof setTimeout> | null = null;

  /** Keys this engine warmed with an empty packet, and when. */
  readonly warmedKeys = new Map<string, number>();

  readonly outboxes = new Map<string, Outbox>();

  /** My edits on their way, per 1:1 chat (WISP 400 § Edits). */
  readonly editQueues = new Map<string, EditQueue>();

  /** Per 1:1 chat, its look for cards to send again (`restoreCardsSoon`): when the last began, and what waits. */
  readonly cardRestores = new Map<string, { at: number; busy: boolean; again: boolean; timer?: ReturnType<typeof setTimeout> }>();

  /** The contacts' edits of messages not here yet. */
  readonly editBuffer = new EditBuffer();

  /** Removals of messages, whose quotes are looked for at most once a while per chat (`forgetQuotes`). */
  readonly quoteSweeps = new QuoteSweeps(async (chat, removed) => {
    const ids = await this.node.forgetQuotes(chat, removed);
    if (ids.length) await this.node.messagesChanged(chat, ids);
  });

  /** Purges of messages, whose quotes go before each answers: those that come together share a read (`forgetQuotesOf`). */
  readonly quotePurges = new QuotePurges(async (chat, removed) => {
    const ids = await this.node.forgetQuotes(chat, removed);
    if (ids.length) await this.node.messagesChanged(chat, ids);
  });

  /** Received status card updates, applied at most once a second per message (WISP 405 · Status Cards). */
  readonly cardEdits = new CardEditPacer();

  /** When each message's buttons were last pressed here (`pressButton`). */
  readonly pressedAt = new Map<string, number>();

  /**
   * The presses taken on each message of mine with a `once` button (`resolveReply`), by chat and message id: each
   * member's replies that pressed it and the button. Read from the history once, at the message's first press here,
   * then added to as presses are taken (only `resolveReply` gives a row its press). Rows it names are read again
   * before they refuse a press: one deleted since answers nothing. A cache: the newest `CARD_PRESSES_MAX` cards
   * pressed are kept, and a chat's go with it (`forgetCardPresses`); one not here is read from the history again.
   */
  readonly cardPresses = new Map<string, Map<string, { id: string; button: string }[]>>();

  /**
   * Unresolved reply quotes (`replyTo` stored without `messageId` because the quoted original had not arrived yet),
   * mapped as `linkId -> replyTo.id -> Set<replyMessageId>` plus `unresolvedQuoteOrder` (`linkId -> Map<replyId, ref>`,
   * oldest-to-newest, capped at `UNRESOLVED_QUOTES_MAX`) so `forgetQuotes` clears them without scanning full history.
   */
  readonly unresolvedQuotes = new Map<string, Map<string, Set<string>>>();

  readonly unresolvedQuoteOrder = new Map<string, Map<string, string>>();

  /** Scopes (`linkId` or `group:<id>`) whose full history of unresolved quotes is known in `unresolvedQuotes`. */
  readonly quotesIndexed = new Set<string>();

  /** Scopes whose unresolved quote count exceeded `UNRESOLVED_QUOTES_MAX`, evicting older entries. */
  readonly quotesOverflowed = new Set<string>();


  /**
   * Reactions to messages (WISP 400 § Reactions), kept on their rows. `reactionNotes`: each chat's latest, for the
   * chat list. `reactionsSent`: when each reaction was said on this session, per link: a flush says only the new ones, and
   * again those not confirmed after a while.
   */
  readonly reactionNotes = new Map<string, ReactionNote>();

  /** Each chat's notes shown before the one shown now, oldest first, the latest `REACTION_NOTES_KEPT` of this run. */
  readonly reactionNotesBefore = new Map<string, ReactionNote[]>();

  /**
   * Chats whose history had no reaction standing when last read whole, none of this run's notes having left
   * `reactionNotesBefore` since: every reaction that stands there is among those notes, so the history has nothing older
   * to say. A contact flipping the chat's only reaction on and off read it whole at each take-back, 90 ms at 20,000
   * messages on the CLI's store, up to 15 times per 10 s that the reaction window takes.
   */
  readonly reactionNotesWhole = new Set<string>();

  readonly reactionsSent = new Map<string, Map<number, number>>();

  readonly reactionPace = new Map<string, ReactionWindow>();

  readonly reactionTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** A pin said on the live session and not confirmed yet is said again when this fires, per link. */
  readonly pinTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Finds the earliest stored row in a 1:1 chat whose `replyRef` equals `ref` via `StoragePort` secondary indexes
   * (`byLinkWire`, `byLinkFile`, `byLinkPayment`), preserving `(timestamp, id)` ordering without a full-chat scan.
   */
  async findRowByReplyRef(linkId: string, ref: string, excludeId?: string): Promise<StoredMessage | undefined> {
    const [byWire, byFile, byPay, byPayAlias] = await Promise.all([
      this.node.storage.findByWireId(linkId, ref),
      this.node.storage.findByFileId(linkId, outgoingFileId(linkId, ref)),
      this.node.storage.findByPaymentId(linkId, ref),
      this.node.storage.findByPaymentId(linkId, paymentAlias(ref, linkId)),
    ]);
    const seen = new Set<string>();
    const candidates: StoredMessage[] = [];
    for (const row of [...byWire, ...(byFile ? [byFile] : []), ...(byPay ? [byPay] : []), ...(byPayAlias ? [byPayAlias] : [])]) {
      if (row.id === excludeId || seen.has(row.id) || replyRef(row, false) !== ref) continue;
      seen.add(row.id);
      candidates.push(row);
    }
    candidates.sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return candidates[0];
  }


  clearUnresolvedQuotes(linkId: string): void {
    this.unresolvedQuotes.delete(linkId);
    this.unresolvedQuoteOrder.delete(linkId);
  }


  appendUnresolvedQuote(linkId: string, ref: string, replyId: string): boolean {
    let order = this.unresolvedQuoteOrder.get(linkId);
    if (!order) this.unresolvedQuoteOrder.set(linkId, (order = new Map()));
    const prevRef = order.get(replyId);
    if (prevRef === ref) return false;
    let byRef = this.unresolvedQuotes.get(linkId);
    if (!byRef) this.unresolvedQuotes.set(linkId, (byRef = new Map()));
    if (prevRef !== undefined) {
      order.delete(replyId);
      const prevSet = byRef.get(prevRef);
      if (prevSet) {
        prevSet.delete(replyId);
        if (!prevSet.size) byRef.delete(prevRef);
      }
    }
    order.set(replyId, ref);
    let ids = byRef.get(ref);
    if (!ids) byRef.set(ref, (ids = new Set()));
    ids.add(replyId);
    while (order.size > UNRESOLVED_QUOTES_MAX) {
      const oldest = order.entries().next().value as [string, string] | undefined;
      if (!oldest) break;
      this.quotesOverflowed.add(linkId);
      const [oldId, oldRef] = oldest;
      order.delete(oldId);
      const oldSet = byRef.get(oldRef);
      if (oldSet) {
        oldSet.delete(oldId);
        if (!oldSet.size) byRef.delete(oldRef);
      }
    }
    return true;
  }


  deleteUnresolvedQuoteId(linkId: string, replyId: string): boolean {
    const order = this.unresolvedQuoteOrder.get(linkId);
    const ref = order?.get(replyId);
    if (ref === undefined || !order) return false;
    order.delete(replyId);
    const byRef = this.unresolvedQuotes.get(linkId);
    const set = byRef?.get(ref);
    if (set) {
      set.delete(replyId);
      if (!set.size) byRef?.delete(ref);
    }
    if (!order.size) this.clearUnresolvedQuotes(linkId);
    return true;
  }


  hydrateUnresolvedQuotes(linkId: string, saved?: Record<string, string[]>): void {
    if (!saved) return;
    for (const [ref, list] of Object.entries(saved)) {
      for (const id of list) this.appendUnresolvedQuote(linkId, ref, id);
    }
  }


  serializeUnresolvedQuotes(linkId: string): Record<string, string[]> | undefined {
    const order = this.unresolvedQuoteOrder.get(linkId);
    if (!order?.size) return undefined;
    const out: Record<string, string[]> = {};
    // Keep at most the newest `UNRESOLVED_QUOTES_MAX` unresolved reply ids, in oldest-to-newest insertion order.
    const entries = order.size > UNRESOLVED_QUOTES_MAX ? [...order.entries()].slice(-UNRESOLVED_QUOTES_MAX) : order;
    for (const [id, ref] of entries) {
      let bucket = out[ref];
      if (!bucket) out[ref] = bucket = [];
      bucket.push(id);
    }
    return Object.keys(out).length ? out : undefined;
  }


  persistUnresolvedQuotes(linkId: string): void {
    const serialized = this.serializeUnresolvedQuotes(linkId);
    const overflowed = this.quotesOverflowed.has(linkId) ? true : undefined;
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length);
      const group = this.node.groups.record(groupId);
      if (group) {
        if (serialized) group.unresolvedQuotes = serialized;
        else delete group.unresolvedQuotes;
        if (overflowed) group.unresolvedQuotesOverflowed = true;
        else delete group.unresolvedQuotesOverflowed;
        this.node.groups.saveGroupLight(groupId);
      }
      return;
    }
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return;
    live.stored = { ...live.stored, unresolvedQuotes: serialized, unresolvedQuotesOverflowed: overflowed };
    void this.writeDeletions(linkId, { unresolvedQuotes: serialized, unresolvedQuotesOverflowed: overflowed }, true).catch(() => {});
  }


  trackUnresolvedQuote(message: StoredMessage, persist = false): void {
    if (!message.replyTo || message.replyTo.messageId !== undefined) return;
    if (this.appendUnresolvedQuote(message.linkId, message.replyTo.id, message.id) && persist) {
      this.persistUnresolvedQuotes(message.linkId);
    }
  }


  /**
   * The rows of a 1:1 chat a wire id may name besides `peer_`/`me_` and that id: a file of mine is `me_<its time>`, a
   * payment is `me_` or `peer_` and its time, and any other row (such as a contact's files/2 file) is resolved via
   * `StoragePort` secondary indexes (`findRowByReplyRef`) without scanning the chat's history.
   */
  async rowsNamed(chat: string, id: string): Promise<string[]> {
    const file = await fileStore.get(outgoingFileId(chat, id)).catch(() => undefined);
    const payment = this.node.desk.payment(paymentAlias(id, chat)) ?? this.node.desk.payment(id);
    const fast = [
      ...(file?.linkId === chat && file.metadata ? [`me_${file.metadata.timestamp}`] : []),
      ...(payment?.linkId === chat ? [`me_${payment.createdAt}`, `peer_${payment.createdAt}`] : []),
    ];
    for (const candidate of fast) {
      const row = await this.node.storage.getMessage(chat, candidate);
      if (row && replyRef(row, false) === id) return [row.id];
    }
    const indexed = await this.findRowByReplyRef(chat, id);
    return indexed ? [indexed.id] : [];
  }

  static readonly EMPTY_UNKEYED: Promise<ReadonlyMap<string, string>> = Promise.resolve(new Map());

  readonly pinsHost: PinsHost = {
    messages: chat => this.node.storage.getMessages(chat),
    message: (chat, id) => this.node.storage.getMessage(chat, id),
    rows: (chat, id) => this.rowsNamed(chat, id),
    unkeyed: chat => chat.startsWith("group:") ? undefined : ChatOps.EMPTY_UNKEYED,
  };

  readonly reactions = new Reactions({
    messages: chat => this.node.storage.getMessages(chat),
    message: (chat, id) => this.node.storage.getMessage(chat, id),
    rows: (chat, id) => this.rowsNamed(chat, id),
    unkeyed: chat => chat.startsWith("group:") ? undefined : ChatOps.EMPTY_UNKEYED,
    patch: (chat, id, change) => this.node.storage.patchMessage(chat, id, change),
    changed: async (chat, id, note) => {
      const shown = this.reactionNotes.get(chat);
      if (note) {
        // The one shown until now is kept, to show again if this one is taken back.
        if (shown && (shown.message !== note.message || shown.by !== note.by)) {
          const before = [...this.reactionNotesBefore.get(chat) ?? [], shown];
          // The oldest one kept leaves: whether it still stands, only the history says now.
          if (before.length > REACTION_NOTES_KEPT) this.reactionNotesWhole.delete(chat);
          this.reactionNotesBefore.set(chat, before.slice(-REACTION_NOTES_KEPT));
        }
        this.showNote(chat, note);
      } else if (shown?.message === id) {
        // A reaction to the message the chat list quotes was taken back: the one before it is shown again, or none.
        this.showNote(chat, await this.reactionNoteNow(chat, shown));
      }
      await this.node.messagesChanged(chat, [id]);
      // A group's reaction line is that group's view, a chat's its chat's: a 1:1 reaction built every chat's and group's.
      this.node.historyChanged(chat);
    },
    // Someone reacted to a message of mine: a quiet notice, never a message's sound or an unread count.
    notify: (chat, key) => this.node.feedback("reaction", `${chat}:${key}`, chat),
    // A contact's reactions to messages not here yet, on the chat's record before they are confirmed: a stop keeps them.
    keep: async (chat, reactionsWaiting) => {
      const live = this.node.links.get(chat);
      if (live) live.stored = { ...live.stored, reactionsWaiting };
      await this.node.storage.patchLink(chat, { reactionsWaiting });
    },
    // A group member's reaction that waited for its window: still a member, as `receiveGroupReaction` asked when it came.
    believed: (chat, by) => {
      const membership = this.node.membership(chat.slice("group:".length));
      return !!membership?.members.has(by) && by !== membership.me;
    },
    memberKey: chat => {
      const groupId = chat.startsWith("group:") ? chat.slice("group:".length) : undefined;
      return groupId && !this.node.groups.isCommunityGroup(groupId) ? this.node.membership(groupId)?.me : undefined;
    },
    keySince: chat => {
      const groupId = chat.startsWith("group:") ? chat.slice("group:".length) : undefined;
      return groupId && this.node.groups.isCommunityGroup(groupId) ? this.node.groups.record(groupId)?.myKeySince : undefined;
    },
    // A 1:1 chat keeps it on its record, written with `reactionsOut` (`react`); a group on its own, written with each one.
    lastMine: chat => chat.startsWith("group:") ? this.node.groups.record(chat.slice("group:".length))?.reactionsLast : this.node.links.get(chat)?.stored.reactionsLast,
    // A private group keeps it on its record from the join, or from the first read of its history.
    joinedKept: (chat, key) => {
      const kept = chat.startsWith("group:") ? this.node.groups.record(chat.slice("group:".length))?.joinedUnder : undefined;
      return kept?.key === key ? kept.at : undefined;
    },
    keepJoined: (chat, key, at) => { if (chat.startsWith("group:")) this.node.groups.keepJoined(chat.slice("group:".length), key, at); },
  });

  /** Updates `reactionNotes` (`lastReaction`) when a reaction or removal arrives over `companion-sync/1`. */
  async noteSyncedReaction(chat: string, message: StoredMessage, by: string, emoji: string, at: number): Promise<void> {
    const shown = this.reactionNotes.get(chat);
    if (emoji) {
      if (shown && shown.at > at && !(shown.message === message.id && shown.by === by)) {
        // Older than the line: the notes kept before it that are older still leave, so past the newer ones the history is read and finds it.
        const before = this.reactionNotesBefore.get(chat);
        if (before) this.reactionNotesBefore.set(chat, before.filter(n => n.at > at));
        this.reactionNotesWhole.delete(chat);
        return;
      }
      const next = reactionNote(message, by, emoji, at);
      if (shown && (shown.message !== next.message || shown.by !== next.by)) {
        const before = [...(this.reactionNotesBefore.get(chat) ?? []), shown];
        if (before.length > REACTION_NOTES_KEPT) this.reactionNotesWhole.delete(chat);
        this.reactionNotesBefore.set(chat, before.slice(-REACTION_NOTES_KEPT));
      }
      this.showNote(chat, next);
      this.node.historyChanged(chat);
    } else if (shown?.message === message.id && shown.by === by) {
      this.showNote(chat, await this.reactionNoteNow(chat, shown));
      this.node.historyChanged(chat);
    }
  }


  /**
   * The chat list's reaction once one to its message was taken back: the same one if it still stands, else the latest
   * shown before it that does, each read from its own row. Only past those is the whole history read for an older one,
   * and not when it had none (`reactionNotesWhole`).
   */
  async reactionNoteNow(chat: string, shown: ReactionNote): Promise<ReactionNote | undefined> {
    const before = this.reactionNotesBefore.get(chat) ?? [];
    for (let note: ReactionNote | undefined = shown; note; note = before.pop()) {
      const row = note.message ? await this.node.storage.getMessage(chat, note.message) : undefined;
      const standing = row && noteIfStanding(note, row);
      if (standing) return standing;
    }
    if (this.reactionNotesWhole.has(chat)) return undefined;
    const history = await this.node.storage.getMessages(chat);
    const note = this.noteFromHistory(chat, history);
    // The read holds every reaction there is: a second take-back in a row finds the one before by its row, as at a start.
    if (note) this.reactionNotesBefore.set(chat, reactionsBefore(history, note).slice(-REACTION_NOTES_KEPT));
    return note;
  }


  /**
   * The chat list's reaction for a chat or group is now `note` (undefined: none). It is kept on the chat's record too
   * (`StoredLink.reactionShown`, `StoredGroup.reactionShown`): a start reads only a long chat's newest messages, and one
   * to an older message is found by its row.
   */
  showNote(chat: string, note: ReactionNote | undefined): void {
    if (note) this.reactionNotes.set(chat, note);
    else this.reactionNotes.delete(chat);
    const groupId = chat.startsWith("group:") ? chat.slice("group:".length) : undefined;
    const group = groupId ? this.node.groups.record(groupId) : undefined;
    const live = groupId ? undefined : this.node.links.get(chat);
    if (!group && !live) return;
    const kept = group ? group.reactionShown : live!.stored.reactionShown;
    const shown = note?.message ? { message: note.message, by: note.by, emoji: note.emoji, at: note.at } : undefined;
    if (kept?.message === shown?.message && kept?.by === shown?.by && kept?.emoji === shown?.emoji && kept?.at === shown?.at) return;
    if (group) {
      if (shown) group.reactionShown = shown;
      else delete group.reactionShown;
      this.node.groups.saveGroupLight(groupId!);
      return;
    }
    live!.stored = { ...live!.stored, reactionShown: shown };
    // Relaxed: a power cut costs only this line, and a start shows a kept one only where it still stands (`keptNote`).
    void this.node.storage.patchLink(chat, { reactionShown: shown }, true).catch(() => {});
  }


  /** The reaction the chat list showed when the engine last stopped, where it still stands and is newer than `than`. */
  async keptNote(chat: string, kept: StoredLink["reactionShown"], than: ReactionNote | undefined): Promise<ReactionNote | undefined> {
    if (!kept?.message || (than && than.at >= kept.at)) return undefined;
    const row = await this.node.storage.getMessage(chat, kept.message).catch(() => undefined);
    return row && noteIfStanding({ ...kept, snippet: "", mine: false }, row);
  }


  /** The chat's latest reaction in its whole history, read now; none there marks the chat `reactionNotesWhole`. */
  noteFromHistory(chat: string, history: readonly StoredMessage[]): ReactionNote | undefined {
    const note = latestReaction(history);
    if (note) this.reactionNotesWhole.delete(chat);
    else this.reactionNotesWhole.add(chat);
    return note;
  }


  /**
   * The chats left unstarted at start (`deferChats`) whose history is not read yet: `null` until the command names one
   * (`restoreDeferred`), then that read.
   */
  readonly chatRestores = new Map<string, Promise<void> | null>();


  /** A deferred chat's restore (`restoreChat`), read once, before it starts or a command reads it. */
  restoreDeferred(linkId: string): Promise<void> {
    const restore = this.chatRestores.get(linkId);
    if (restore !== null) return restore ?? Promise.resolve();
    const live = this.node.links.get(linkId);
    const restoring = live ? this.restoreChat(live.stored) : Promise.resolve();
    this.chatRestores.set(linkId, restoring);
    return restoring;
  }


  /**
   * Hydrates a saved 1:1 chat from a bounded `getMessagePage` window plus `byLinkFile` / `byLinkPayment` indexes rather
   * than scanning old history synchronously: its newest message, file transfers, waiting sends, pending edits, clock
   * samples, latest reaction, and outbox rows within the resend window.
   */
  async readRecentWindow(linkId: string, sinceTimestamp: number): Promise<{ messages: StoredMessage[]; more: boolean }> {
    const firstPage = await this.node.storage.getMessagePage(linkId, { limit: CHAT_BOOT_WINDOW });
    let messages = firstPage.messages;
    let more = firstPage.more;
    while (more && messages.length < CHAT_BOOT_MAX_ROWS && messages[0] && messages[0].timestamp > sinceTimestamp) {
      const oldest = messages[0];
      const older = await this.node.storage.getMessagePage(linkId, {
        limit: CHAT_BOOT_WINDOW,
        before: { timestamp: oldest.timestamp, id: oldest.id },
      });
      messages = [...older.messages, ...messages];
      more = older.more;
    }
    return { messages, more };
  }


  async restoreChat(stored: StoredLink): Promise<void> {
    const firstPage = await this.node.storage.getMessagePage(stored.id, { limit: CHAT_BOOT_WINDOW });
    const messages = firstPage.messages;
    const more = firstPage.more;

    const olderOutboxById = new Map<string, StoredMessage>();
    const olderEditsById = new Map<string, StoredMessage>();
    const olderCardsDue = new Set<string>();
    const inTip = new Set(messages.map(m => m.id));

    if (more && !stored.bootIndexed) {
      // One-time paged backfill for upgraded profiles or pre-seeded stores: discovers pending edits, undelivered outbox
      // rows, due cards, and the newest `UNRESOLVED_QUOTES_MAX` unresolved quotes without calling `getMessages`, then
      // marks `bootIndexed: 1` so subsequent boots read only the 256-row tip window plus persisted pending ids.
      const newestUnresolved: StoredMessage[] = [];
      let quotesOverflow = !!stored.unresolvedQuotesOverflowed;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.replyTo && m.replyTo.messageId === undefined) {
          if (newestUnresolved.length < UNRESOLVED_QUOTES_MAX) newestUnresolved.push(m);
          else quotesOverflow = true;
        }
      }
      for (
        let cursor = messages[0] ? { timestamp: messages[0].timestamp, id: messages[0].id } : undefined;
        cursor;
      ) {
        const page = await this.node.storage.getMessagePage(stored.id, { limit: CHAT_BOOT_WINDOW, before: cursor });
        for (let i = page.messages.length - 1; i >= 0; i--) {
          const m = page.messages[i]!;
          if (isOutboxPending(m)) olderOutboxById.set(m.id, m);
          if (m.sender === "me" && m.edit?.pending) olderEditsById.set(m.id, m);
          if (cardDue(m)) olderCardsDue.add(m.id);
          if (m.replyTo && m.replyTo.messageId === undefined) {
            if (newestUnresolved.length < UNRESOLVED_QUOTES_MAX) newestUnresolved.push(m);
            else quotesOverflow = true;
          }
        }
        const oldest = page.messages[0];
        cursor = page.more && oldest ? { timestamp: oldest.timestamp, id: oldest.id } : undefined;
      }
      if (quotesOverflow) this.quotesOverflowed.add(stored.id);
      this.hydrateUnresolvedQuotes(stored.id, stored.unresolvedQuotes);
      for (let i = newestUnresolved.length - 1; i >= 0; i--) this.trackUnresolvedQuote(newestUnresolved[i]!);
      const allPendingEditIds = [
        ...new Set([
          ...(stored.pendingEdits ?? []),
          ...[...olderEditsById.values(), ...messages.filter(m => m.sender === "me" && !!m.edit?.pending)].map(m => m.id),
        ]),
      ].slice(-500);
      const allPendingOutboxIds = [
        ...new Set([
          ...(stored.pendingOutbox ?? []),
          ...[...olderOutboxById.values(), ...messages.filter(isOutboxPending)].map(m => m.id),
        ]),
      ].slice(-5_000);
      const allPendingCardIds = [
        ...new Set([
          ...(stored.pendingCardsDue ?? []),
          ...olderCardsDue,
          ...messages.filter(cardDue).map(m => m.id),
        ]),
      ].slice(-500);
      const pendingEdits = allPendingEditIds.length ? allPendingEditIds : undefined;
      const pendingOutbox = allPendingOutboxIds.length ? allPendingOutboxIds : undefined;
      const pendingCardsDue = allPendingCardIds.length ? allPendingCardIds : undefined;
      const unresolvedQuotes = this.serializeUnresolvedQuotes(stored.id);
      const unresolvedQuotesOverflowed = this.quotesOverflowed.has(stored.id) ? true : undefined;
      stored = { ...stored, bootIndexed: 1, pendingEdits, pendingOutbox, pendingCardsDue, unresolvedQuotes, unresolvedQuotesOverflowed };
      await this.node.storage.patchLink(stored.id, { bootIndexed: 1, pendingEdits, pendingOutbox, pendingCardsDue, unresolvedQuotes, unresolvedQuotesOverflowed }, true);
    } else {
      if (stored.unresolvedQuotesOverflowed) this.quotesOverflowed.add(stored.id);
      const wasOverflowed = this.quotesOverflowed.has(stored.id);
      this.hydrateUnresolvedQuotes(stored.id, stored.unresolvedQuotes);
      for (const message of messages) this.trackUnresolvedQuote(message);
      if (!wasOverflowed && this.quotesOverflowed.has(stored.id)) {
        stored = { ...stored, unresolvedQuotes: this.serializeUnresolvedQuotes(stored.id), unresolvedQuotesOverflowed: true };
        await this.node.storage.patchLink(stored.id, { unresolvedQuotes: stored.unresolvedQuotes, unresolvedQuotesOverflowed: true }, true);
      }
      if (more) {
        // Steady-state boot: point-read persisted `pendingOutbox`, `pendingEdits`, and `pendingCardsDue` ids outside the 256-row tip window.
        const missingOutbox = (stored.pendingOutbox ?? []).filter(id => !inTip.has(id));
        const missingEdits = (stored.pendingEdits ?? []).filter(id => !inTip.has(id));
        const missingCards = (stored.pendingCardsDue ?? []).filter(id => !inTip.has(id));
        const lookupIds = [...new Set([...missingOutbox, ...missingEdits, ...missingCards])];
        if (lookupIds.length) {
          const outboxSet = new Set(missingOutbox);
          const editsSet = new Set(missingEdits);
          const cardsSet = new Set(missingCards);
          for (const row of await this.node.storage.getMessagesById(stored.id, lookupIds)) {
            if (!row) continue;
            if (outboxSet.has(row.id) && isOutboxPending(row)) olderOutboxById.set(row.id, row);
            if (editsSet.has(row.id) && row.sender === "me" && row.edit?.pending) olderEditsById.set(row.id, row);
            if (cardsSet.has(row.id) && cardDue(row)) olderCardsDue.add(row.id);
          }
        }
      }
    }
    this.quotesIndexed.add(stored.id);

    stored = await this.settleJoinLine(stored, messages, more);
    const storedFiles = await fileStore.listForLink(stored.id);
    const fileMessages = more ? await this.node.storage.getFileMessages(stored.id) : messages.filter(m => m.file);
    // A file whose message still waits for the chat to be live never started: it goes then (`sendWaiting`), as it
    // would have without the restart, and shows no transfer until it does. One that storage took for an away contact
    // (held, or picked up since) was not interrupted either: it is sent, whatever its record says (one kept before its
    // delivery wrote the record says "transferring" for good).
    const notInterrupted = new Set(fileMessages.flatMap(m => m.sender === "me" && m.file && (m.delivery === "waiting" || (m.via === "hold" && (m.delivery === "held" || m.delivery === "delivered"))) ? [m.file.id] : []));
    // A finished one shows no transfer (a file with none reads as finished): a view for each would go into every state.
    for (const file of storedFiles) if (file.transfer && file.transfer.state !== "done" && !file.wire3 && !notInterrupted.has(file.id)) this.node.transfers.set(file.id,
      file.transfer.state === "transferring" ? { ...file.transfer, state: "failed", error: "Transfer interrupted. Retry when connected." } : file.transfer);
    // files/3 transfers go on where they stopped, once the chat is live again. One that ended before is settled in its
    // message, so the chat connecting reads nothing for it; only a sent one whose receipt never came is looked at then.
    const unreceipted = new Set(fileMessages.flatMap(m => m.sender === "me" && m.file && m.delivery !== "delivered" ? [m.file.id] : []));
    this.node.fileDesk.restore(stored.id, storedFiles, unreceipted, this.node.deviceOps.blockedChat(stored));
    const files = linkFilesFrom(stored.id, storedFiles, fileMessages);
    const newest = messages[messages.length - 1]?.timestamp ?? 0;
    // A chat left unstarted at start keeps its live link: what this run did with it since stays.
    const left = this.node.links.get(stored.id);
    if (left) {
      Object.assign(left, { stored, lastMessageAt: Math.max(left.lastMessageAt, newest), files });
      this.node.stateSnapshot.changedChats?.add(stored.id);
    } else this.node.links.set(stored.id, newLiveLink(stored, newest, files));
    const pendingPayRows = more
      ? await Promise.all(
          this.node.desk.records()
            .filter(p => p.linkId === stored.id && p.direction === "out" && p.state === "pending")
            .map(p => this.node.storage.findByPaymentId(stored.id, p.id, { sender: "me" })),
        )
      : [];
    const waitingIds = new Set<string>([
      ...fileMessages.filter(waitsForLive).map(m => m.id),
      ...[...olderOutboxById.values()].filter(waitsForLive).map(m => m.id),
      ...messages.filter(waitsForLive).map(m => m.id),
      ...pendingPayRows.filter((m): m is StoredMessage => !!m && waitsForLive(m)).map(m => m.id),
    ]);
    // What waits for the live link is known from this read: a session that opens reads no history for it (`sendWaiting`).
    this.node.links.get(stored.id)!.waitingSends = Promise.resolve(waitingIds);
    // So are the cards due to go again: a session that opens reads no history for them when there are none.
    this.node.links.get(stored.id)!.cardsDue = Promise.resolve(new Set([...olderCardsDue, ...messages.filter(cardDue).map(m => m.id)]));
    // And my edits and removals on their way: the session that opens first reads those rows alone, not the history again.
    this.node.editsFor(stored.id).learn([...olderEditsById.values(), ...messages, ...(stored.removals ?? []).map(r => removalRow(stored.id, r)), ...(stored.keptEdits ?? []).map(k => keptEditRow(stored.id, k))]);
    this.node.links.get(stored.id)!.pkarrSeenAt = pkarrSeenAt(messages);
    // What the contact's clock was when the chat was last live: its first message of this run is read by it.
    for (const message of messages.slice(-4 * CLOCK_SAMPLES)) this.node.clockSample(message);
    const paged = more ? latestReaction(messages) : this.noteFromHistory(stored.id, messages);
    // The newest messages read may not hold the reaction the chat list showed, to an older message: its row is read alone.
    const note = (more ? await this.keptNote(stored.id, stored.reactionShown, paged) : undefined) ?? paged;
    if (note) {
      this.reactionNotes.set(stored.id, note);
      this.reactionNotesWhole.delete(stored.id);
      // A read that reached the chat's start holds every reaction there is: its others are those shown before it, and
      // taking it back finds the one before by its row. A newest page does not: a later reaction to an older message,
      // outside it, is newer than the page's, and only the whole history finds it then.
      if (!more) this.reactionNotesBefore.set(stored.id, reactionsBefore(messages, note).slice(-REACTION_NOTES_KEPT));
    }
    // The contact's reactions that waited for their message when the engine stopped wait again (or land, if it did).
    if (stored.reactionsWaiting?.length) {
      const extraTargets = more
        ? (await Promise.all(stored.reactionsWaiting.map(async w => {
            for (const rowId of [`peer_${w.reaction.id}`, `me_${w.reaction.id}`, ...await this.rowsNamed(stored.id, w.reaction.id)]) {
              const row = await this.node.storage.getMessage(stored.id, rowId);
              if (row && replyRef(row, false) === w.reaction.id) return row;
            }
            return undefined;
          }))).filter((m): m is StoredMessage => !!m)
        : [];
      await this.reactions.restore(stored.id, stored.reactionsWaiting, [...extraTargets, ...messages]);
    }
    if (stored.profile) {
      const live = this.node.links.get(stored.id)!;
      // A row of mine the chat lists as deleted (here or for everyone) is one whose delete the app stopped in: it goes
      // now, never to the outbox, which sent a waiting file whole once the contact was back. So does a floor offer whose
      // withdraw that stop cut short, before the chat's link publishes it again.
      const listed = new Set([...stored.deletedIds ?? [], ...(stored.removals ?? []).map(r => r.id)]);
      const deleted = listed.size ? [...olderOutboxById.values(), ...messages].filter(m => m.sender === "me" && listed.has(m.id)) : [];
      for (const message of deleted) await this.forgetMessage(stored.id, message.id, stored.removals?.some(r => r.id === message.id) ? message : false);
      if (!live.link) await this.node.fileOps.withdrawLeftOnFloor(live);
      const gone = new Set(deleted.map(m => m.id)), kept = (rows: StoredMessage[]) => gone.size ? rows.filter(m => !gone.has(m.id)) : rows;
      const recoverRows = olderOutboxById.size
        ? kept([...olderOutboxById.values(), ...messages].sort(byMessageTimeAndId))
        : kept(messages);
      await this.node.outboxFor(stored.id).recover(recoverRows);
    }
  }


  /**
   * The 1:1 chats among `linkIds` with a message whose text holds `query`, whatever the case and the accents: the chat
   * list's search, read here so a page that holds each chat's newest page only is not sent every whole history for it.
   */
  async chatsFound(params: { query: string; linkIds: string[] }): Promise<string[]> {
    if (typeof params?.query !== "string") throw new Error("query: the text to search for");
    if (!Array.isArray(params.linkIds)) throw new Error("linkIds: the ids of the chats to search");
    const chats = params.linkIds.filter(linkId => { const link = this.node.links.get(linkId); return !!link && !link.stored.group; });
    return this.chatSearch.found(chats, params.query);
  }


  /** The ids of the messages deleted in a chat (`deletedIds`, the newest `MAX_DELETED_IDS`): a whole history goes with them. */
  deletedIdsOf(linkId: string): string[] {
    return this.node.links.get(linkId)?.stored.deletedIds ?? [];
  }


  /** Saves a message on this device, or unsaves it (`engine/saved.ts`): nothing is sent. */
  saveMessage(params: { linkId: string; messageId: string; remove?: boolean }): Promise<{ error: string | null; removed?: boolean }> {
    return this.saved.save(params);
  }


  /** This profile's saved messages, the last saved first, each as it is now. */
  savedMessages(): Promise<SavedMessage[]> {
    return this.saved.list();
  }


  // -- links ---------------------------------------------------------------

  async createLink(): Promise<{ linkId: string; inviteCode: string }> {
    const { mine, inviteCode } = this.node.takeInvite();
    return { linkId: await this.node.addLink(mine, inviteCode), inviteCode };
  }


  /**
   * The next chat's keys, made and warmed ahead of time. The first packet under a key nobody has heard of
   * takes the network seconds (the DHT's iterative lookup before the store, on the relays' side too, and
   * a relay refuses to replace a packet it is still putting); a packet under a key it knows lands in
   * under a second. So the engine keeps one invite ready with both its keys warmed with empty packets
   * (`emptyLinkRecords`), and makes the next one the moment this one is taken (warmed a little later,
   * `SPARE_INVITE_WARM_AFTER_TAKE_MS`).
   */
  takeInvite(): { mine: LinkParams; inviteCode: string } {
    // A spare warmed seconds ago is worse than fresh keys: the network is still putting its first packet,
    // and a second one under the key meanwhile is refused by relays and DHT alike (for ~4 s). One not warmed yet is
    // fresh keys like any others. A warm dated after now was before the device clock went back: long settled
    // (`waitLeft`), or a cold invite went out for the whole step and the warmed one was never used.
    const now = Date.now(), warmedAt = this.spare?.warmedAt;
    const spare = this.spare && (warmedAt === undefined || (waitLeft(warmedAt, SPARE_INVITE_MIN_AGE_MS, now) === 0 && this.spareAge(this.spare, now) < SPARE_INVITE_MAX_AGE_MS)) ? this.spare : this.makeSpare();
    if (spare === this.spare) { this.spare = null; this.node.prepareSpare(SPARE_INVITE_WARM_AFTER_TAKE_MS); }
    return { mine: spare.mine, inviteCode: spare.inviteCode };
  }


  /**
   * Warms a key with an empty packet (`emptyLinkRecords`), dated `WARM_DATED_BACK_MS` before this clock. One of the two
   * keys an invite warms is the contact's: its own first packet has to be the later one, or the relays and the DHT keep
   * this empty one in its place. Dated by this clock, it was later than the first packets of every contact whose clock
   * runs behind this one: a joiner two minutes behind stayed unseen for two minutes, one an hour behind for an hour.
   */
  warmKey(identity: Identity): void {
    const records = emptyLinkRecords();
    const put = this.node.transport.publishPayload
      ? this.node.transport.publishPayload(identity.pubKeyZ32, createRelayPayload(identity, records, BigInt(Date.now() - WARM_DATED_BACK_MS) * 1000n))
      : this.node.transport.publish(identity, records);
    void put.catch(() => {});
  }


  makeSpare(): SpareInvite {
    // A ghostly1 invite (WISP 801): `mine` keeps the participation seed whose public key the code carries.
    const { mine, invite, inviteCode } = createChatInvite();
    return { mine, inviteKey: identityFromSeedB64(invite.seedB64), inviteCode, madeAt: Date.now() };
  }


  /**
   * How old the spare is, as of `now`. One made before the device clock went back is dated after now: it read as young
   * for the whole step, kept and warmed every few minutes for the step on top of its 15 min. It is dated now instead, so
   * it is replaced one span after the step is seen at the latest. A clock set forward only ages it early, once.
   */
  private spareAge(spare: SpareInvite, now: number): number {
    if (spare.madeAt > now) spare.madeAt = now;
    return now - spare.madeAt;
  }


  /**
   * One invite warmed and waiting (`after` ms from now), warmed again every so often while it waits (the relays forget).
   * Once too old for `takeInvite` to hand out, it is replaced by a new one, warmed at once: warming it on would spend
   * two puts every few minutes on keys nobody will use, and leave the next invite on cold keys. The timer set for its age
   * says so (`aged`): Node times it from the loop's cached clock, so it often fires a few ms before the age by `Date.now()`.
   */
  prepareSpare(after = 0, aged = false): void {
    if (this.node.shuttingDown || !this.node.networkOn) return;
    if (this.spare && after === 0 && (aged || this.spareAge(this.spare, Date.now()) >= SPARE_INVITE_MAX_AGE_MS)) {
      // Replaced unused, its two keys are nobody's: the transport forgets what it kept for them (one taken is a chat's,
      // `takeInvite`, and never gets here). Kept, they added 8 keys an hour to an idle daemon's relay bookkeeping.
      const keys = [identityFromSeedB64(this.spare.mine.seedB64), this.spare.inviteKey].map((identity) => identity.pubKeyZ32);
      for (const key of keys) this.warmedKeys.delete(key);
      this.node.transport.forget?.(keys);
      this.spare = null;
    }
    if (!this.spare) this.spare = this.makeSpare();
    const spare = this.spare;
    if (this.spareTimer) clearTimeout(this.spareTimer);
    if (after > 0) {
      this.spareTimer = setTimeout(() => { this.spareTimer = null; if (this.spare === spare) this.node.prepareSpare(); }, after);
      return;
    }
    spare.warmedAt ??= Date.now();
    for (const identity of [identityFromSeedB64(spare.mine.seedB64), spare.inviteKey]) {
      this.warmedKeys.set(identity.pubKeyZ32, Date.now());
      this.warmKey(identity);
    }
    const untilAged = Math.max(0, SPARE_INVITE_MAX_AGE_MS - this.spareAge(spare, Date.now()));
    const aging = untilAged <= SPARE_INVITE_WARM_EVERY_MS;
    this.spareTimer = setTimeout(() => { this.spareTimer = null; if (this.spare === spare) this.node.prepareSpare(0, aging); }, aging ? untilAged : SPARE_INVITE_WARM_EVERY_MS);
  }


  async joinLink({ inviteCode }: { inviteCode: string }): Promise<{ linkId: string }> {
    const decoded = decodeInviteCode(inviteCode);
    if (!decoded) throw new Error("That does not look like a Ghostly invite");
    // DHT only is a choice made in a chat, not in its invite (WISP 400): a joined `pair2d/` code starts like any
    // other and upgrades by itself; the inviter's choice reaches this side in its envelopes.
    const { deliveryMode: _mode, ...params } = decoded;
    const existing = [...this.node.links.values()].find((l) => l.stored.seedB64 === params.seedB64);
    if (existing) {
      if (existing.stored.profile !== params.profile) throw new Error("Invitation profile does not match the stored link");
      // Joined again in a run that left the saved chats unstarted (`deferChats`): this one is the run's chat now.
      await this.node.startDeferredChat(existing.stored.id);
      return { linkId: await this.existingLink(existing.stored.id) };
    }
    this.refuseOwnInvite(params);
    return { linkId: await this.node.addLink(params) };
  }


  /**
   * A profile never joins its own invite (WISP 801 Q9): the join would make a second chat, the joiner's
   * side of a link this profile already waits on. The inviter's own side arrives with its code or its
   * participation seed and is never a join. The spare invite counts too, though its code is not out yet.
   */
  refuseOwnInvite(params: LinkParams): void {
    const own = inviteOwnership(params, [...this.node.links.values()].map((l) => l.stored));
    if (own.kind === "own") throw new OwnInviteError(own.link.id);
    if (this.spare && identityFromSeedB64(params.seedB64).pubKeyZ32 === this.spare.inviteKey.pubKeyZ32) throw new OwnInviteError(null);
  }


  async ensureLink({ inviteCode, participationSeedB64, ...params }: LinkParams & { inviteCode?: string }): Promise<{ linkId: string }> {
    // The inviter's own participation seed never travels in a code: checked here, then carried past the round trip.
    if (participationSeedB64 !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(participationSeedB64)) throw new Error("Invalid participation seed");
    const checked = decodeInviteCode(encodeInviteCode(params));
    if (!checked) throw new Error("That does not look like a Ghostly invite");
    const existing = [...this.node.links.values()].find((l) => l.stored.seedB64 === checked.seedB64);
    if (existing) {
      if (existing.stored.profile !== checked.profile) throw new Error("Invitation profile does not match the stored link");
      return { linkId: await this.existingLink(existing.stored.id) };
    }
    if (!inviteCode && !participationSeedB64) this.refuseOwnInvite(checked);
    return { linkId: await this.node.addLink({ ...checked, ...(participationSeedB64 ? { participationSeedB64 } : {}) }, inviteCode) };
  }


  removeLink({ linkId }: { linkId: string }): void {
    const live = this.node.links.get(linkId);
    if (!live) return;
    void this.outboxes.get(linkId)?.stop();
    this.outboxes.delete(linkId);
    this.editQueues.get(linkId)?.stop();
    this.editQueues.delete(linkId);
    clearTimeout(this.cardRestores.get(linkId)?.timer);
    this.cardRestores.delete(linkId);
    this.quoteSweeps.forget(linkId);
    this.editBuffer.forget(linkId);
    live.carried?.stop();
    // Its files still moving end on the contact's side too, said on the session before it stops. Closed at once, the
    // channel lost those frames on their way, and the contact's transfers stayed under way for good.
    const filesEnded = this.node.fileDesk.drop(linkId);
    // So is a call on in it, and one ringing here declined: deleted from a page other than the call's (another tab of
    // the extension), the call page's own hang-up found no link to cross, and the contact's call went on until its
    // media gave up.
    const callEnded = live.link?.endCall({ declineRinging: true }) === true;
    // Gone before its link stops: the link's closing events find no chat to make an outbox or files for again, and
    // nothing the link hears until it stops is taken (`whileChat`). Nor is a row stored for the chat later on.
    this.node.links.delete(linkId);
    this.node.removedChats.set(linkId, (this.node.removedChats.get(linkId) ?? 0) + 1);
    // Out of the line of chats resuming, its turn to the next (`ResumeTurns`).
    this.node.transportOps.resumeLine?.finished(linkId);
    // What this run noted of its history goes with it, as a group's does (`groupHistoryGone`): the same invite joined
    // again (the same id) showed the deleted chat's last reaction, with its message's words, on the chat list.
    this.node.newestAt.delete(linkId);
    this.node.clockLeads.delete(linkId);
    this.node.placedAt.delete(linkId);
    this.clearUnresolvedQuotes(linkId);
    this.quotesIndexed.delete(linkId);
    this.quotesOverflowed.delete(linkId);
    this.reactionNotes.delete(linkId);
    this.reactionNotesBefore.delete(linkId);
    this.reactionNotesWhole.delete(linkId);
    // The contact's reactions that waited for their message go too: else the same invite joined again wrote them onto
    // the new chat's record with the next one that waits.
    this.reactions.forget(linkId);
    this.chatSearch.forget(linkId);
    this.forgetCardPresses(linkId);
    if (filesEnded || callEnded) setTimeout(() => void live.link?.stop(true), FILES_END_MS);
    else void live.link?.stop(true);
    void live.caps?.stop();
    this.node.appOps.unshareServicesOf(live.stored.peerPubKeyZ32);
    this.node.identities.forget(linkId);
    this.node.nostrSocial.forgetLink(linkId);
    this.node.hold.forgetLink(linkId);
    // A chat made for a contact link request: deleting it takes the request back.
    void this.node.contactAsks.forgetChat(linkId).catch(() => {});
    // Its wake-up target and token go with the row: this chat can no longer wake the contact, nor be woken. The
    // contact still has the subscription, so the app replaces it.
    this.node.wakeLimiter.reset(linkId);
    this.node.deviceOps.callWakeLimiter.reset(linkId);
    if (live.stored.wakeToken) void this.node.rotateWake().then(() => this.node.metaChanged());
    // Its apps' storage counts go once its rows have: the same invite joined again is a chat of the same id. So do the
    // search's texts once more: that chat joined in the same tick, a search before the rows went read and kept them.
    void this.node.storage.deleteLink(linkId).finally(() => { this.chatSearch.forget(linkId); this.clearUnresolvedQuotes(linkId); this.quotesIndexed.delete(linkId); this.quotesOverflowed.delete(linkId); this.node.appOps.appShelf?.forgetScope(linkId); });
    void this.node.desk.forgetLink(linkId);
    // Ecash the contact has not taken is kept: the Wallet page offers it back, now that its bubble is gone.
    this.node.walletOps.awaitingSoon();
    this.node.chatChanged(linkId);
  }


  renameLink({ linkId, label }: { linkId: string; label: string }): void {
    const live = this.node.links.get(linkId);
    if (!live) return;
    // One line of 48 characters at most, cut between code points (never through an emoji), as `groupName` does.
    const clean = sanitizeDisplayText(label.trim().replace(/\s+/gu, " "), 48)?.replace(/ {2,}/g, " ");
    live.stored = { ...live.stored, label: clean };
    void this.node.storage.patchLink(linkId, { label: live.stored.label });
    this.node.stateSnapshot.contactNamed(linkId);
  }


  /** `linkId`: a chat's, or `group:<id>` for a group on screen, whose edges then take native listeners as a chat on screen does. */
  setActiveLink({ linkId }: { linkId: string | null }): void {
    this.node.setOnScreen(linkId ? [linkId] : [], linkId);
  }


  /**
   * Every chat and group on screen, in any page (a host serving several pages hands the union of what each shows, and
   * drops a page's with the page). `opened`: the one a page just opened, which wakes as an opened chat does, even when
   * another page showed it already.
   */
  setOnScreen(linkIds: Iterable<string>, opened: string | null = null): void {
    const before = new Set(this.node.onScreen);
    const next = new Set(linkIds);
    // The ones left were in use until now.
    const now = Date.now();
    for (const id of before) if (!next.has(id)) this.node.openedAt.set(id, now);
    if (opened) this.node.openedAt.set(opened, now);
    this.node.onScreen.clear();
    for (const id of next) this.node.onScreen.add(id);
    const groupId = opened?.startsWith("group:") ? opened.slice("group:".length) : undefined;
    const chat = groupId === undefined ? opened : null;
    if (groupId !== undefined) this.node.transportOps.groupOnScreen(groupId);
    // Opened while it waits for its turn to resume (`ResumeTurns`): it starts now, ahead of the line.
    if (chat) this.node.resumeTurns.now(chat);
    if (chat) void this.node.ensureNativeEndpoints(chat);
    // With automatic profiles on, a stale Nostr profile is refreshed when the chat is opened.
    if (chat && this.node.settings.nostr?.autoLoadProfiles) void this.node.nostrSocial.ledgerChanged(chat).catch(() => {});
    if (chat) this.node.hold.wake(chat);
    for (const [id, live] of this.node.links) live.link?.setChatActive(next.has(id));
    // Opening a chat is someone wanting to talk: reconnect now, not after the wait between attempts.
    if (chat) {
      const live = this.node.links.get(chat);
      const reconnect = !!live && this.node.networkOn && !live.stored.group && !!live.stored.pairedPeerKey
        && live.stored.deliveryMode !== "dht" && !this.node.deviceOps.blockedChat(live.stored)
        && (live.presence.online || live.pairing?.status === "error");
      live?.link?.wake(reconnect ? { reconnect: true } : undefined);
    }
    // The chat on screen carries its connection story in the state; only chats entering or leaving screen change view.
    for (const id of before) if (!next.has(id) && this.node.links.has(id)) this.node.chatChanged(id);
    for (const id of next) if (!before.has(id) && this.node.links.has(id)) this.node.chatChanged(id);
    if (chat && this.node.links.has(chat)) this.node.chatChanged(chat);
    if (opened) this.node.deviceOps.companion.onScreenChanged(opened);
    this.node.metaChanged();
  }


  exportLinks() {
    return [...this.node.links.values()].filter(({ stored }) => !stored.group).map(({ stored }) => ({
      profile: stored.profile,
      deliveryMode: stored.deliveryMode,
      seedB64: stored.seedB64,
      peerPubKeyZ32: stored.peerPubKeyZ32,
      encKeyB64: stored.encKeyB64,
      createdAt: stored.createdAt,
      inviteCode: stored.inviteCode,
      label: stored.label,
      ...(stored.hasChat && { hasChat: true as const }),
    }));
  }


  /**
   * The page keeps a chat for each of these links: noted on the link's record, which the page reads more surely than
   * its own storage. Its first-run import then never makes a second chat for the link (a restart whose storage read
   * empty listed every chat twice). A group's link has no chat of its own.
   */
  async noteChats({ linkIds }: { linkIds: string[] }): Promise<void> {
    if (!Array.isArray(linkIds)) return;
    for (const linkId of new Set(linkIds)) {
      const live = typeof linkId === "string" ? this.node.links.get(linkId) : undefined;
      if (!live || live.stored.group || live.stored.hasChat) continue;
      await this.node.storage.patchLink(linkId, { hasChat: true }, true);
      live.stored = { ...live.stored, hasChat: true };
    }
  }


  /**
   * `card`: a bot's status card (WISP 405 · Status Cards), checked here by the sender's rule; the text is its fallback,
   * written from the card when none is given. Only the headless runtime and SDKs send one: the app never offers it.
   */
  async sendMessage(params: { linkId: string; text: string; timestamp?: number; preview?: LinkPreview; replyTo?: string; card?: unknown; button?: string }): Promise<{ error: string | null; refused?: boolean; messageId?: string }> {
    const { linkId } = params;
    const card = params.card === undefined ? undefined : cardToSend(params.card);
    if (typeof card === "string") return { error: card, refused: true };
    const text = card && !(typeof params.text === "string" && params.text.trim()) ? statusCardText(card) : params.text;
    if (typeof text !== "string") return { error: "Nothing to send", refused: true };
    const live = await this.linkWhenAdded(linkId);
    const trimmed = text.trim();
    // What a compatibility chat's DHT cannot carry is refused before it is kept: it must not show as sent. Whatever
    // the link's state: one that has not started yet (a chat just added) has no data link either.
    const bytes = new TextEncoder().encode(trimmed).length;
    if (live && !live.stored.profile && !(live.link?.isDataLinkOpen && trimmed.length <= LIMITS.maxChatMessageBytes / 4) && bytes > MAX_DHT_TEXT_BYTES)
      return { error: `Message too large for DHT (${bytes} bytes, max ${MAX_DHT_TEXT_BYTES}). Try a shorter message or share a link instead.`, refused: true };
    // Limited mode starts no link (it dials nothing): a chat's text waits as it does for a contact away, and goes once
    // the check works (`leaveLimited` starts the links, the live link sends what waits). Refused as "You are offline",
    // it contradicted the banner's "Messages you write wait until then". A compatibility chat, which
    // keeps no waiting text, says the real reason.
    const waitsForCheck = !!live && !live.link && this.node.limitedMode && !!live.stored.profile;
    if (live && !live.link && this.node.limitedMode && !live.stored.profile) return { error: LIMITED_MODE_ERROR };
    if (!live || (!live.link && !waitsForCheck)) return { error: "You are offline" };
    if (!trimmed) return { error: null };

    // Picked here (the CLI, a bot): past what just came, so an answer written in the same millisecond goes below it.
    // Taken now, not when its row is stored: that counts a row of mine only up to the clock, so the next text sent in
    // this millisecond took this same place, and the two went out and showed in either order.
    const timestamp = params.timestamp ?? arrivalKey(Date.now(), this.node.placedAt.get(linkId));
    if (params.timestamp === undefined) this.node.placedAt.set(linkId, timestamp);
    // Sent: whatever this side was typing is done (the contact clears it on the message too).
    if (live.stored.profile) live.link?.setTyping(false);
    if (live.stored.profile) {
      // A reply names a message of this chat, as both sides know it (WISP 400 § Replies); anything else is refused.
      const found = params.replyTo === undefined ? undefined : await this.node.replyFor(linkId, params.replyTo);
      if (typeof found === "string") return { error: found, refused: true };
      // A button press (`pressButton`, WISP 406 · Message Buttons) is a reply naming the button, by an id that holds.
      if (params.button !== undefined && !(typeof params.button === "string" && BUTTON_ID.test(params.button) && found)) return { error: "No such button", refused: true };
      const reply = found && params.button !== undefined ? { ...found, button: params.button } : found;
      if (card) return this.node.sendChatText(live, trimmed, timestamp, undefined, reply, undefined, card);
      return this.node.sendChatText(live, trimmed, timestamp, params.preview === undefined ? undefined : parseLinkPreview(params.preview, trimmed), reply);
    }
    // A compatibility chat carries text only (WISP 402).
    if (card) return { error: "Status cards need a current chat; this compatibility chat sends text only.", refused: true };
    // A compatibility chat's records have no room for a reply (WISP 402): said, rather than sent without it.
    if (params.replyTo !== undefined) return { error: "Replies need a current chat; this compatibility chat sends text only.", refused: true };
    if (!live.link) return { error: "You are offline" };
    const via = live.link.isDataLinkOpen ? "datalink" : "pkarr";
    await this.node.storeMessage({ linkId, id: `me_${timestamp}`, text: trimmed, sender: "me", timestamp, via });
    const at = Date.now(), snapshot = pathSnapshot(live, via);
    const error = await live.link.sendMessage(trimmed, timestamp);
    await this.noteTextSend(linkId, { linkId, id: `me_${timestamp}`, text: trimmed, sender: "me", timestamp, via }, snapshot, at, error, live.link);
    if (!error) this.node.messageFeedback("sent", {linkId, id:`me_${timestamp}`, text:trimmed, sender:"me", timestamp, via});
    // The data link is reliable and ordered: sent means delivered.
    if (!live.stored.profile && !error && via === "datalink" && timestamp > live.peerAck) {
      live.peerAck = timestamp;
      this.node.chatChanged(linkId);
    }
    return { error, messageId: `me_${timestamp}` };
  }


  /**
   * Text in a chat (WISP 400): over layer 1 while live; on the DHT floor when it fits 256 bytes; held when
   * both sides allow it; otherwise kept as `waiting` ("Sends when live") and sent by itself, in order, once
   * the chat can carry it. Only what must never wait, or a security stop, is refused.
   */
  async sendChatText(live: LiveLink, trimmed: string, timestamp: number, preview?: LinkPreview, reply?: MessageReply, forwarded?: number, card?: StatusCard): Promise<{ error: string | null; refused?: boolean; messageId?: string }> {
    const { link } = live, linkId = live.stored.id;
    if (!link && !this.node.limitedMode) return { error: "You are offline" };
    this.node.transportOps.chatInUse(live);
    const bytes = new TextEncoder().encode(trimmed).length;
    if (bytes > LIMITS.maxChatMessageBytes) return { error: `Message exceeds ${LIMITS.maxChatMessageBytes} UTF-8 bytes.`, refused: true };
    // Within 16 KiB, but past the contact's frame limit once encoded (control characters): it would never arrive.
    if (!pairedMessageFits(timestamp, trimmed, reply && pairedWireReply(reply), forwarded, card)) return { error: PAIRED_FRAME_TOO_LARGE, refused: true };
    const stop = this.chatStopped(live);
    if (stop) return { error: stop };
    const answers = { ...(reply && { replyTo: reply }), ...(forwarded && { forwarded }), ...(card && { card }) };
    if (!link) {
      // Limited mode: no link yet (`sendMessage`). It waits for the check, then goes as a text waiting for the live link.
      const id = `me_${toBase64Url(randomBytes(16))}`, wireId = id.slice(3), reason = "Sent once Ghostly can check which device is active.";
      await this.node.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp, via: "datalink", delivery: "waiting", deliveryError: reason, ...(preview && { preview }), ...answers });
      await this.node.outboxFor(linkId).wait(id, reason);
      return { error: null, messageId: id };
    }
    // Someone else used the invite first: the contact reads nothing of this side's, so nothing waits to go either.
    if (!link.isDataLinkOpen && link.dhtDelivery?.inviteTaken) return { error: INVITE_TAKEN, refused: true };
    const wireId = toBase64Url(randomBytes(16)), id = `me_${wireId}`;
    const delivery = link.isDataLinkOpen ? "stream" : link.textDelivery === "dht" ? "dht" : "unavailable";
    // Not live: the contact's app may be closed. Wake it, if it shared how; it then connects and takes this message.
    if (delivery !== "stream") this.node.wakePeer(live);
    // A card rides with the row; the DHT floor and a hold carry its text alone (WISP 405 · Status Cards).
    let tooBig: string | undefined;
    if (delivery === "stream" || (delivery === "dht" && bytes <= DHT_TEXT_BYTES)) {
      const validationError = link.validateText(trimmed, timestamp, wireId, reply && pairedWireReply(reply));
      if (!validationError) {
        // On its way from the moment its row is being stored: a text sent meanwhile finds it and goes after it.
        await this.node.outboxFor(linkId).transmit(id, { storing: this.node.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp,
          via: delivery === "dht" ? "pkarr" : "datalink", delivery: "sending", ...(preview && { preview }), ...answers }) });
        // The durable row carries delivery errors and an explicit retry action.
        return { error: null, messageId: id };
      }
      if (/Payment tokens|does not match/.test(validationError)) return { error: validationError, refused: true };
      // Within 256 bytes, but not within the packet once sealed: the floor never carries it, whatever goes before it.
      if (/packet budget/.test(validationError)) tooBig = validationError;
    }
    if (this.node.deviceOps.holdingFor(live) && bytes <= HOLD_LIMITS.maxTextBytes) {
      // Longer than the DHT carries, and both sides allow held items: it waits in this device's storage, sealed for them.
      await this.node.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp, via: "hold", delivery: "sending", ...(preview && { preview }), ...answers,
        ...(card && { cardRestore: "due" as const }) });
      // The durable row carries the outcome; the promise only says whether it could start.
      void this.node.hold.hold(linkId, { kind: "text", id: wireId, messageId: id, bytes, timestamp }).catch(() => {});
      return { error: null, messageId: id };
    }
    // Kept in a chat that never goes live (DHT only, on either side), it waited for good as behind an earlier text, and
    // the ones written after it went first: it is shortened. Otherwise it goes once live, as an edit that long does
    // (`editMessage`) and a text past the 256 bytes does: refused, its words were given back while a longer one waited.
    if (tooBig && dhtByChoice(live)) return { error: tooBig, refused: true };
    const reason = tooBig ? DHT_TEXT_WAITS : delivery === "dht" && bytes <= DHT_TEXT_BYTES ? "Waits for the text before it to be confirmed."
      : delivery === "dht" ? `Longer than the ${DHT_TEXT_BYTES} bytes the DHT carries: it is sent when you are live.`
      : "Sent when your contact is reachable.";
    await this.node.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp, via: "datalink", delivery: "waiting", deliveryError: reason, ...(preview && { preview }), ...answers });
    await this.node.outboxFor(linkId).wait(id, reason);
    return { error: null, messageId: id };
  }


  /**
   * Why a reply to `messageId` in this chat or group (`group:<id>`) would be refused, or null: the check `sendFile` and
   * `sendGroupFile` make (`replyFor`), asked by a caller that would copy a file in first. Not a promise: the message
   * may be deleted in between, and the send checks again.
   */
  async replyRefusal(linkId: string, messageId: string): Promise<string | null> {
    const found = await this.node.replyFor(linkId, messageId);
    return typeof found === "string" ? found : null;
  }


  /**
   * The message of a chat a reply answers, by its id here or the id both sides know it by (`replyRef`): what the
   * reply keeps of it, or why there is nothing to reply to. A group's reply needs the author's member key too.
   * Read alone by its id, or a chat's `peer_`/`me_` row for a wire id, as `resolveReply` does: a group's message goes
   * by its row's id, so a miss there is not here; a chat's file of mine or payment is read alone by its time
   * (`rowsNamed`), and any other row among those that go by another id than their own (`unkeyedRowsOf`, read once in a
   * run): each id no row goes by read the whole chat, 0.8-1.2 s at 100,000 messages. A chat not loaded is read whole.
   */
  async replyFor(linkId: string, messageId: unknown): Promise<MessageReply | string> {
    if (typeof messageId !== "string" || !messageId) return "No message to reply to";
    const group = linkId.startsWith("group:");
    let original = await this.node.storage.getMessage(linkId, messageId);
    for (const rowId of group || original ? [] : [`peer_${messageId}`, `me_${messageId}`, ...await this.rowsNamed(linkId, messageId)]) {
      if (original) break;
      const row = await this.node.storage.getMessage(linkId, rowId);
      if (row && replyRef(row) === messageId) original = row;
    }
    const ref = original && replyRef(original);
    // A line the chat draws as the app's own (its joined line) is not answered, as the app offers no Reply on it.
    if (!original || !ref || isSystemLine(original)) return "That message is not in this chat, or cannot be replied to";
    if (group && !original.member) return "That message cannot be replied to";
    return replyToOriginal(original, ref);
  }


  /**
   * A received reply, or one sent before its original was here, against this chat's own history: the original found
   * here gives the line and the author (and it is then checked); one not found keeps what the wire said, unchecked.
   * Resolved via primary keys and `StoragePort` secondary indexes (`rowsNamed` / `findByReplyTo`), never scanning the
   * chat's whole history.
   */
  async resolveReply(message: StoredMessage): Promise<StoredMessage> {
    const reply = message.replyTo;
    if (!reply || reply.messageId) return message;
    const group = message.linkId.startsWith("group:");
    // A chat deleted in this run has no history left to look in, and its row is not stored (`storeNewMessage`).
    const gone = () => !group && !this.node.links.has(message.linkId) && this.node.removedChats.has(message.linkId);
    if (gone()) return message;
    let original: StoredMessage | undefined;
    for (const rowId of group ? [reply.id] : [`peer_${reply.id}`, `me_${reply.id}`]) {
      if (gone()) return message;
      const row = rowId === message.id ? undefined : await this.node.storage.getMessage(message.linkId, rowId);
      if (row && replyRef(row, group) === reply.id) { original = row; break; }
    }
    // A member's reply in a group finds only a message that member could read (WISP 902 § Replies): one from before it
    // was let in, or from an epoch it was not in, is not found, and keeps what the wire said, as a message not here.
    if (original && group && message.sender === "peer") {
      const arrived = original.frame && "o" in original.frame && original.frame.o ? original.frame.e : undefined;
      if (!message.member || !this.node.groups.couldRead(message.linkId.slice("group:".length), message.member, reply.id, arrived)) return message;
    }
    // Deleted for everyone (mine, the contact's or a member's): as the sweep leaves a reply already here, "Original
    // message deleted". A group's message goes by its own id. A chat's keeps its row's id when its reference names it
    // (`peer_`/`me_`), else the reference, which names no row here either (a file of mine, kept by its time).
    if (!original && group && this.node.groups.isRemoved(message.linkId.slice("group:".length), reply.id)) return { ...message, replyTo: { ...reply, snippet: "", messageId: reply.id } };
    const live = group ? undefined : this.node.links.get(message.linkId)?.stored;
    if (!original && live?.removedRefs?.includes(reply.id)) {
      const row = [`peer_${reply.id}`, `me_${reply.id}`].find(id => live.deletedIds?.includes(id));
      return { ...message, replyTo: { ...reply, snippet: "", messageId: row ?? reply.id, from: reply.from ?? (row?.startsWith("peer_") ? "peer" : "me") } };
    }
    if (!original && !group && !gone()) {
      for (const rowId of await this.rowsNamed(message.linkId, reply.id)) {
        if (gone()) return message;
        const row = rowId === message.id ? undefined : await this.node.storage.getMessage(message.linkId, rowId);
        if (row && replyRef(row, false) === reply.id) { original = row; break; }
      }
      if (!original && !gone()) original = await this.findRowByReplyRef(message.linkId, reply.id, message.id);
    }
    if (!original) return message;
    const resolved: StoredMessage = { ...message, replyTo: { ...replyToOriginal(original, reply.id), ...(reply.member && !original.member && { member: reply.member }), ...(reply.button && { button: reply.button }) } };
    // A press on one of my buttons (WISP 406 · Message Buttons), when it is still open for this person. Whether this
    // person already answered with a `once` button is what the presses taken on that message say (`oncePress`): a bot's
    // buttons with no `once` among them take each press as a plain reply costs, however long the chat.
    const pressed = buttonPress(resolved, original, []);
    const press = pressed && messageButtons(original)?.buttons.some(b => b.once) ? await this.oncePress(resolved, original) : pressed;
    return press ? { ...resolved, press } : resolved;
  }


  /**
   * A press on a message of mine with a `once` button: refused when this member's earlier press of it with a `once`
   * button is still here. Seeded at the message's first press via `findByReplyTo` (`byLinkReplyTo`, never scanning the
   * whole chat or group), then kept in `cardPresses`.
   */
  async oncePress(reply: StoredMessage, original: StoredMessage): Promise<MessagePress | undefined> {
    const key = `${reply.linkId}\n${original.id}`;
    let presses = this.cardPresses.get(key);
    if (presses) {
      // The card pressed last goes last (`CARD_PRESSES_MAX`).
      this.cardPresses.delete(key);
      this.cardPresses.set(key, presses);
    } else {
      const read = new Map<string, { id: string; button: string }[]>();
      for (const row of await this.node.storage.findByReplyTo(reply.linkId, original.id)) {
        if (row.sender !== "peer" || row.press?.messageId !== original.id) continue;
        read.set(row.member ?? "", [...(read.get(row.member ?? "") ?? []), { id: row.id, button: row.press.button }]);
      }
      // Two first presses at once both read; the one kept first stays, so no press taken meanwhile is lost.
      presses = this.cardPresses.get(key) ?? read;
      this.cardPresses.set(key, presses);
      // Past the bound, the card pressed longest ago goes: its next press reads it again from the history.
      for (const oldest of this.cardPresses.keys()) {
        if (this.cardPresses.size <= CARD_PRESSES_MAX) break;
        this.cardPresses.delete(oldest);
      }
    }
    const member = reply.member ?? "", card = messageButtons(original);
    const earlier = (presses.get(member) ?? []).filter(p => p.id !== reply.id && card?.buttons.find(b => b.id === p.button)?.once).map(p => p.id);
    const rows = (await this.node.storage.getMessagesById(reply.linkId, earlier)).filter((row): row is StoredMessage => !!row);
    const press = buttonPress(reply, original, rows);
    if (press) presses.set(member, [...(presses.get(member) ?? []).filter(p => p.id !== reply.id), { id: reply.id, button: press.button }]);
    return press;
  }

  /**
   * What `cardPresses` keeps of a chat's cards (a deleted chat, a group that ended here), or of one message of it (gone,
   * or edited: its buttons may have changed): one pressed again is read from the history again.
   */
  forgetCardPresses(linkId: string, messageId?: string): void {
    if (messageId !== undefined) { this.cardPresses.delete(`${linkId}\n${messageId}`); return; }
    for (const key of this.cardPresses.keys()) if (key.startsWith(`${linkId}\n`)) this.cardPresses.delete(key);
  }

  /**
   * Whether the contact's capability record lists `ratchet/1` (WISP 4xx): the record read this run, or else the last one
   * kept with the chat (the run's is cleared while offline and on a restart of the chat's transports).
   */
  peerRatchets(live: LiveLink): boolean {
    return !!(live.caps?.peer ?? live.stored.capsState?.peer)?.capabilities.includes(RATCHET_CAPABILITY);
  }


  /**
   * A chat stopped by a security rejection (a stream authenticated a participation key other than the pinned one):
   * nothing goes until the person acts. Another key on the DHT or the link's signals is ignored instead (WISP 400).
   */
  chatStopped(live: LiveLink): string | null {
    if (live.pairing?.keyMismatch) return live.pairing.error ?? "This chat stopped: your contact's key changed.";
    return null;
  }


  /**
   * Edits a text of mine in a 1:1 chat (WISP 400 § Edits): the new text shows here at once, and goes to the contact
   * (`editsFor`) once the chat is live and both sides offer edit/1. Only texts, at most `MAX_EDITS_PER_MESSAGE` times each,
   * and never empty (deleting is for that). What an edit says is checked like a message: its length, its preview.
   */
  async editMessage(params: { linkId: string; messageId: string; text: string; preview?: LinkPreview; mentions?: GroupMention[]; card?: unknown; held?: boolean }): Promise<{ error: string | null; refused?: boolean; missing?: boolean; messageId?: string; note?: string }> {
    const { linkId } = params;
    // `missing`, once the message was looked for: whether the chat has none by that id or wire id, said with each
    // refusal so the CLI tells a message not there from one it cannot edit without reading for it again.
    const looked: { missing?: boolean } = {};
    const refuse = (error: string) => ({ error, refused: true, ...looked });
    // A card's update (WISP 405 · Status Cards): the whole new card, and its fallback text unless one is given.
    const card = params.card === undefined ? undefined : cardToSend(params.card, true);
    if (typeof card === "string") return refuse(card);
    if (card && !(typeof params.text === "string" && params.text.trim())) params = { ...params, text: statusCardText(card) };
    const notRemoved = "Status card: a removal takes back a task or routine of yours with that id, on its own message";
    // A group's (WISP 902 § Edits): said to its members, with the mentions the new text keeps or adds.
    if (typeof linkId === "string" && linkId.startsWith("group:")) {
      if (card && typeof params.messageId === "string" && !removes(card, await this.node.storage.getMessage(linkId, params.messageId))) return refuse(notRemoved);
      const mentions = Array.isArray(params.mentions) ? params.mentions : [];
      const groupId = linkId.slice("group:".length);
      const done = await (card ? this.node.groupEdits.edit(groupId, params.messageId, params.text, mentions, card) : this.node.groupEdits.edit(groupId, params.messageId, params.text, mentions));
      // Its buttons may have changed: a press after is weighed against the history again (`oncePress`).
      if (!done.error && typeof done.messageId === "string") this.forgetCardPresses(linkId, done.messageId);
      return done;
    }
    const live = this.node.links.get(linkId);
    if (!live) return refuse("No such chat");
    if (!live.stored.profile) return refuse("Editing needs a current chat; this compatibility chat cannot edit.");
    if (live.stored.group) return refuse("No such chat");
    if (typeof params.messageId !== "string" || typeof params.text !== "string") return refuse("No message to edit");
    // By its id here, else by its wire id (what a bot keeps from `send`), each row read alone (`rowsByWireId`).
    const named = await this.node.storage.getMessage(linkId, params.messageId), wired = named ? [] : await this.node.fileOps.rowsByWireId(live, params.messageId);
    const message = named ?? wired.find(m => m.sender === "me");
    looked.missing = !named && !wired.length;
    if (!message || !canEdit(message)) return refuse("Only your own text messages can be edited");
    if (card && !removes(card, message)) return refuse(notRemoved);
    const text = params.text.trim();
    if (!text) return refuse("An edit cannot be empty. Delete the message instead.");
    if (isJoinNotice(text)) return refuse("An edit cannot read as a join notice.");
    if (new TextEncoder().encode(text).length > LIMITS.maxChatMessageBytes) return refuse(`Message exceeds ${LIMITS.maxChatMessageBytes} UTF-8 bytes.`);
    const stop = this.chatStopped(live);
    if (stop) return { error: stop };
    const preview = card || params.preview === undefined ? undefined : parseLinkPreview(params.preview, text);
    if (text === message.text && (preview?.u ?? "") === (message.preview?.u ?? "") && JSON.stringify(card ?? null) === JSON.stringify(message.card ?? null)) return { error: null, messageId: message.id };
    // A message with a card takes more edits: a bot updates a long task often (WISP 405 · Status Cards).
    const seq = (message.edit?.seq ?? 0) + 1, most = card ? STATUS_CARD_LIMITS.edits : MAX_EDITS_PER_MESSAGE;
    if (seq > most) return refuse(`This message was edited ${most} times, the most one takes.`);
    // As a send is (`pairedMessageFits`): within 16 KiB, an edit's frame can still pass what the contact's session takes.
    if (!pairedEditFits({ id: "A".repeat(22), e: seq, ts: Date.now(), m: text, ...(card && { sc: card }) })) return refuse(PAIRED_FRAME_TOO_LARGE);
    const at = Date.now();
    // On the DHT floor an edit goes as a text with its element (WISP 403 § Edits), which the packet may not carry: it
    // waited there for good with no reason said, and the contact kept the old text. A chat that never goes live (DHT
    // only, on either side) refuses it as a text is refused; otherwise it goes once live, and the answer says so. A
    // hold (`held`) ends by itself: it was refused there while a text of the same chat waited and went.
    const tooBig = !card && message.wireId && this.takesDhtEdits(live) ? live.link?.dhtEditTooBig({ id: message.wireId, e: seq, ts: at, m: text }) : null;
    if (tooBig && dhtByChoice(live, params.held === true)) return refuse(tooBig);
    // On the row as it is now: a card's restore (`restoreCards`) may have taken this number since it was read, and the
    // contact, which took the restore under it, would drop the update as one it has and still confirm it.
    let over = false;
    await this.node.storage.patchMessage(linkId, message.id, current => {
      const next = (current.edit?.seq ?? 0) + 1;
      if (next > most) { over = true; return null; }
      const edited = withEdit(current, { seq: next, at, text, preview, card, pending: true });
      return { text: edited.text, edit: edited.edit, preview: edited.preview, card: edited.card };
    });
    if (over) return refuse(`This message was edited ${most} times, the most one takes.`);
    this.forgetCardPresses(linkId, message.id);
    await this.notePendingEdit(linkId, message.id, true);
    await this.node.messagesChanged(linkId, [message.id]);
    const edits = this.node.editsFor(linkId);
    edits.edited(message.id, at);
    void edits.flush().catch(() => {});
    return { error: null, messageId: message.id, ...(tooBig && { note: DHT_EDIT_WAITS }) };
  }


  /**
   * An edit from the contact (WISP 400 § Edits), already checked on the session that authenticated it. It can only
   * change the contact's own messages: the id is looked up among them, never among mine. True: confirm it (shown, not
   * newer than what shows, or its message was deleted here); false: its message is not here yet, and it waits a minute.
   */
  async receiveEdit(linkId: string, edit: WireEdit): Promise<boolean> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile || live.stored.group) return false;
    // A blocked contact's is confirmed and dropped: what shows of its messages stays as it was.
    if (this.node.deviceOps.blockedChat(live.stored)) return true;
    const id = `peer_${edit.id}`;
    // A refused payment's line is the app's (`shared/refusals.ts`), under an id the contact's payment gave its time to:
    // no edit or removal of the contact's takes it.
    if (isRefusalId(id)) return true;
    // A removal names the contact's message by its wire id, which a message of mine goes by too: one naming mine takes
    // no reference, or the replies quoting mine would lose its line and its pin would go.
    const ref = edit.rm && !await this.node.namesMine(linkId, edit.id);
    if (live.stored.deletedIds?.includes(id)) {
      // Deleted here before its author deleted it for everyone: the replies here that quote it still lose its line, and
      // a pin of it goes.
      if (ref) {
        this.quoteSweeps.add(linkId, id, replyRef({ id, linkId }));
        if (!live.stored.removedRefs?.includes(edit.id)) {
          live.stored = { ...live.stored, removedRefs: withRemovedRef(live.stored.removedRefs, edit.id) };
          this.pinRemoved(linkId, edit.id);
          await this.writeDeletions(linkId, { removedRefs: live.stored.removedRefs });
          this.node.chatChanged(linkId);
        }
      }
      return true;
    }
    // The contact deleted its message for everyone (WISP 400 § Delete for everyone): forgotten as a delete here is, a
    // file and its transfer included, and at once when it is not here yet, so it is taken as gone when it comes.
    if (edit.rm) {
      // A file that came over files/2 goes by its sender's time (`peer_<time>`, or `peer_<time>_<wire id>`), and its
      // removal names it by its wire id: found by that, or it stayed here with its removal confirmed.
      const message = await this.node.storage.getMessage(linkId, id)
        ?? (await this.node.storage.findByWireId(linkId, edit.id)).find(m => m.sender === "peer" && m.file);
      // Under an id a payment, request or refusal line takes (`payments.ts`: the frame's time, `_refused` after it,
      // `spent_` and a token's digest): never forgotten, here or not yet, or a contact could hide the line of a payment
      // or request it sends next, or the line that says I refused one, which carries no `paymentId` for `canRemove` to
      // read. A removal never takes those. No text or file has such an id.
      if (PAYMENT_LINE_ID.test(edit.id)) return true;
      if (!message || canRemove(message)) await this.node.forgetMessage(linkId, message?.id ?? id, ref && (message ?? true));
      return true;
    }
    const message = await this.node.storage.getMessage(linkId, id);
    if (!message) { this.editBuffer.hold(linkId, edit); return false; }
    await this.applyPeerEdit(linkId, message, edit);
    return true;
  }


  /**
   * The contact's edit on its message here, when it is newer than what shows. Not a new message: no sound, no unread, no
   * move. A card's update is paced: at most one applied per message a second, the highest number winning.
   */
  async applyPeerEdit(linkId: string, message: StoredMessage, edit: WireEdit): Promise<void> {
    if (!takesPeerEdit(message, edit.m) || (message.edit?.seq ?? 0) >= edit.e) return;
    if (edit.sc) return this.cardEdits.take(`${linkId}\n${message.id}`, edit.e, () => this.applyPeerEditNow(linkId, message, edit));
    return this.applyPeerEditNow(linkId, message, edit);
  }


  async applyPeerEditNow(linkId: string, message: StoredMessage, edit: WireEdit): Promise<void> {
    const updated = await this.node.storage.patchMessage(linkId, message.id, current => {
      if (!takesPeerEdit(current, edit.m) || (current.edit?.seq ?? 0) >= edit.e) return null;
      const now = Date.now();
      const next = withEdit(current, { seq: edit.e, at: heardTime(edit.ts, now), heardAt: now, text: edit.m, preview: edit.pv, card: edit.sc });
      return { text: next.text, edit: next.edit, preview: next.preview, card: next.card };
    });
    if (updated) {
      if (edit.sc?.kind === "escrow") void this.node.escrowOps.onPeerCardObserved(updated, edit.sc).catch(() => {});
      if (updated.text.includes("```pls-escrow-card")) void this.node.escrowOps.onPeerTextCardEdited(updated).catch(() => {});
      await this.node.messagesChanged(linkId, [message.id]);
    }
  }


  /** The contact's capability record says its app takes edits on the DHT floor too (WISP 403 § Edits). */
  takesDhtEdits(live: LiveLink | undefined): boolean {
    return !!live?.caps?.peer?.capabilities.includes(EDIT_CAPABILITY);
  }


  /**
   * A card of mine went on the DHT floor or into a hold, which carry its text alone (WISP 405 · Status Cards, WISP 406 ·
   * Message Buttons): the card is due to go again live. Once: a row that had it restored already stays so.
   */
  async cardWentBare(linkId: string, message: Pick<StoredMessage, "id" | "card" | "cardRestore" | "buttonsRestore">): Promise<void> {
    if (!message.card || message.cardRestore || message.buttonsRestore) return;
    const due = await this.node.storage.patchMessage(linkId, message.id, current => current.sender === "me" && current.card && !current.cardRestore && !current.buttonsRestore ? { cardRestore: "due" } : null);
    if (due) this.cameDue(linkId, message.id);
  }


  /**
   * An edit of mine went on the DHT floor, which carries its text alone (WISP 403 § Edits): the contact's app dropped the
   * message's link preview, which my copy keeps, and the floor's receipt settled the edit. The preview is due to go again
   * live (`restoreCards`). Each time: one restored already is dropped again by the next edit that goes on the floor.
   */
  async previewWentBare(linkId: string, messageId: string): Promise<void> {
    const due = await this.node.storage.patchMessage(linkId, messageId, current => current.sender === "me" && current.preview && !current.card
      && current.cardRestore !== "due" ? { cardRestore: "due", buttonsRestore: undefined } : null);
    if (due) this.cameDue(linkId, messageId);
  }


  private cameDue(linkId: string, messageId: string): void {
    const live = this.node.links.get(linkId);
    void live?.cardsDue?.then(known => known.add(messageId), () => {});
    void this.notePendingCardDue(linkId, messageId, true).catch(() => {});
    // The session opened while the floor carried it (sent just before, the floor answers in seconds): its look found
    // none due, and the next session's is far off. This one takes it.
    if (live?.link?.supportsEdits) this.restoreCardsSoon(linkId);
  }


  /** `cardsDue`: a chat loaded at the start has them from that read; any other reads its recent window once in a run. */
  cardsDueOf(live: LiveLink): Promise<Set<string>> {
    return live.cardsDue ??= this.readRecentWindow(live.stored.id, Date.now() - CARD_RESTORE_MS).then(({ messages }) => new Set(messages.filter(cardDue).map(m => m.id)),
      error => { live.cardsDue = undefined; throw error; });
  }


  /**
   * Cards the contact may not have (WISP 405 · Status Cards, WISP 406 · Message Buttons): a message whose text went on
   * the DHT floor or into a hold reached the contact as text alone, and a copy under the same id that comes live later
   * is taken as the one already there. An app card or a finished task gets no later update to carry its card. So once
   * the chat is live with an app that shows the kind (`buttons/1`, `status-card/1`, `apps/1`) and takes edits, each such
   * message goes again as an edit of its card alone: the same text, so no version and no edit mark. Once per message (the
   * row says so, across restarts); the edit queue carries it (a card's edit goes only live, and a later edit of the
   * author's replaces it, the highest number winning). A contact whose app does not show the kind (it would drop the card
   * and mark the text edited) gets none: the row waits for one that does. Bounded: only the newest message of each card
   * (kind and id: a bot may send a task again as a new message), the newest `CARD_RESTORE_MOST` such cards of the last
   * `CARD_RESTORE_MS`; the others are given up. The edit queue spaces them (`CARD_RESTORE_GAP_MS`), so a reconnect does
   * not burst. The edit is marked `restore`: the bot's own event stream says nothing of it, while its number counts, so a
   * later edit of the bot's takes the next one. A link preview that an edit on the floor dropped (`previewWentBare`) goes
   * again the same way, to any app that takes edits.
   */
  async restoreCards(linkId: string): Promise<void> {
    const live = this.node.links.get(linkId), link = live?.link;
    const offers = link?.sessionOffers.peer;
    if (!live?.stored.profile || live.stored.group || !link?.supportsEdits || !offers) return;
    // None due (nearly every chat): the history is not read. Each session that opened read it, 220 ms at 10,000
    // messages on the CLI's store.
    const due = await this.cardsDueOf(live);
    if (!due.size) return;
    const since = Date.now() - CARD_RESTORE_MS;
    const asked = new Set(due);
    const { messages: recent } = await this.readRecentWindow(linkId, since);
    const byId = new Map(recent.map(m => [m.id, m] as const));
    const missingDue = [...asked].filter(id => !byId.has(id));
    if (missingDue.length) {
      for (const row of await this.node.storage.getMessagesById(linkId, missingDue)) {
        if (row) byId.set(row.id, row);
      }
    }
    const mine = [...byId.values()].filter(m => m.sender === "me").sort((a, b) => b.timestamp - a.timestamp);
    // What the read found due stays known; an id it did not (deleted, or restored meanwhile) is let go. One due since stays.
    for (const id of asked) due.delete(id);
    for (const message of mine) if (cardDue(message)) due.add(message.id);
    const changed: string[] = [];
    // Only the newest message of each card goes again: an older one of the same card is an older version, given up.
    const cards = new Set<string>();
    let kept = 0;
    for (const message of mine) {
      const key = message.card && `${message.card.kind}\n${message.card.id}`;
      const superseded = !!key && cards.has(key);
      if (key) cards.add(key);
      if ((message.cardRestore ?? message.buttonsRestore) !== "due") continue;
      const stale = superseded || kept++ >= CARD_RESTORE_MOST || message.timestamp < since;
      if (!stale && message.card && !offers.includes(cardCapability(message.card))) continue;
      const at = Date.now();
      const patched = await this.node.storage.patchMessage(linkId, message.id, current => {
        if (current.sender !== "me" || (current.cardRestore ?? current.buttonsRestore) !== "due") return null;
        const done = { cardRestore: "sent" as const, buttonsRestore: undefined };
        const seq = (current.edit?.seq ?? 0) + 1;
        // Too old, its card or preview gone since (an edit that left none), or no edit left to carry it: nothing to restore.
        if (stale || !(current.card || current.preview) || !current.wireId || seq > (current.card ? STATUS_CARD_LIMITS.edits : MAX_EDITS_PER_MESSAGE)) return done;
        // An update of the author's already on its way carries the card.
        if (current.edit?.pending) return done;
        const next = withEdit(current, { seq, at, text: current.text, preview: current.preview, card: current.card, pending: true });
        return { edit: { ...next.edit!, restore: true }, ...done };
      });
      // Restored, given up, or not due any more: none of them is due again.
      due.delete(message.id);
      void this.notePendingCardDue(linkId, message.id, false).catch(() => {});
      if (patched?.edit?.pending) {
        await this.notePendingEdit(linkId, message.id, true);
        changed.push(message.id);
        // A restore just written has this `at`; an older pending edit left on the row (`done`) is the same one told again.
        this.node.editsFor(linkId).edited(message.id, patched.edit.at === at ? at : undefined);
      }
    }
    if (changed.length) await this.node.messagesChanged(linkId, changed);
  }


  /**
   * `restoreCards`, then what waits goes. One look at a time per chat, at most once per `CARD_RESTORE_EVERY_MS`: asked
   * again while one runs or within the gap, one more look goes once it is over, and what waits still goes at once (the
   * edit queue reads the history once a run).
   */
  restoreCardsSoon(linkId: string): void {
    const flush = () => this.node.editsFor(linkId).flush().catch(() => {});
    let state = this.cardRestores.get(linkId);
    if (!state) this.cardRestores.set(linkId, state = { at: -Infinity, busy: false, again: false });
    if (state.busy) { state.again = true; return; }
    const wait = waitLeft(state.at, cardRestoreTiming.everyMs, Date.now());
    if (wait > 0) {
      state.timer ??= setTimeout(() => { state.timer = undefined; if (this.cardRestores.get(linkId) === state) this.restoreCardsSoon(linkId); }, wait);
      void flush();
      return;
    }
    state.busy = true;
    state.at = Date.now();
    void this.node.restoreCards(linkId).catch(() => {}).then(flush).finally(() => {
      state.busy = false;
      if (state.again && this.cardRestores.get(linkId) === state) { state.again = false; this.restoreCardsSoon(linkId); }
    });
  }


  /** My edits in one 1:1 chat on their way to the contact. */
  editsFor(linkId: string): EditQueue {
    let queue = this.editQueues.get(linkId);
    if (!queue) {
      // My removals on their way read as rows of mine with an edit pending (`engine/removals.ts`), and so do my edits
      // whose message I deleted here (`engine/keptEdits.ts`).
      const removals = () => this.node.links.get(linkId)?.stored.removals ?? [];
      const kept = () => this.node.links.get(linkId)?.stored.keptEdits ?? [];
      queue = new EditQueue({
        read: async () => [...await this.node.storage.getMessages(linkId), ...removals().map(r => removalRow(linkId, r)), ...kept().map(k => keptEditRow(linkId, k))],
        rows: async ids => {
          const found = await this.node.storage.getMessagesById(linkId, ids);
          return found.map((row, i) => {
            if (row) return row;
            const removal = removals().find(r => r.id === ids[i]), edit = removal ? undefined : kept().find(k => k.id === ids[i]);
            return removal ? removalRow(linkId, removal) : edit && keptEditRow(linkId, edit);
          });
        },
        ready: () => {
          const live = this.node.links.get(linkId), link = live?.link;
          return !!link && (link.supportsEdits || (link.textDelivery === "dht" && this.takesDhtEdits(live)));
        },
        send: async (edit, message) => {
          const live = this.node.links.get(linkId), link = live?.link;
          if (!link) return "You are offline";
          const floor = !link.isDataLinkOpen;
          // On the DHT floor an edit follows its message's receipt: the contact must have the message to find it.
          if (floor && message.delivery && message.delivery !== "delivered") return "Waits for its message's receipt";
          // A card or preview going again would reach the contact without it, as what dropped it did.
          if (floor && message.edit?.restore) return "A restore goes when you are live";
          const error = await link.sendEdit(edit, { dht: this.takesDhtEdits(live) });
          // On the floor the edit goes as its text alone: the contact's copy loses the preview mine keeps.
          if (!error && floor && edit.pv) await this.previewWentBare(linkId, message.id);
          return error;
        },
        receiptMs: () => this.node.links.get(linkId)?.link?.isDataLinkOpen ? 20_000 : DHT_MESSAGE_TTL,
        settle: async (messageId, seq) => {
          // A removal confirmed (or given up on): nothing of it is left to say.
          const live = this.node.links.get(linkId), removal = live?.stored.removals?.find(r => r.id === messageId);
          if (live && removal) {
            if (removal.e !== seq) return;
            live.stored = { ...live.stored, removals: live.stored.removals!.filter(r => r.id !== messageId) };
            // The chat's view counts the removals on their way (Delete chat says so): one fewer now.
            this.node.chatChanged(linkId);
            // Relaxed: a confirmation lost to a power cut only says the removal again, which the contact takes once.
            await this.writeDeletions(linkId, { removals: live.stored.removals }, true);
            return;
          }
          // An edit of a message deleted here confirmed (or given up on): nothing of the message is left here.
          const kept = live?.stored.keptEdits?.find(k => k.id === messageId);
          if (live && kept) {
            if (kept.e !== seq) return;
            live.stored = { ...live.stored, keptEdits: withoutKeptEdit(live.stored.keptEdits, messageId) };
            await this.writeDeletions(linkId, { keptEdits: live.stored.keptEdits }, true);
            return;
          }
          const updated = await this.node.storage.patchMessage(linkId, messageId, current => {
            if (!current.edit?.pending || current.edit.seq !== seq) return null;
            const { pending: _done, ...edit } = current.edit;
            return { edit };
          });
          if (updated) {
            await this.notePendingEdit(linkId, messageId, false);
            await this.node.messagesChanged(linkId, [messageId]);
          }
        },
      });
      this.editQueues.set(linkId, queue);
    }
    return queue;
  }


  /**
   * An edit of mine the contact has not confirmed, of a message I delete here (`keptEdit`): it still goes, kept with the
   * chat's row until confirmed or given up on (`engine/keptEdits.ts`). Told before the row goes, so a look of the edit
   * queue in between reads the row or this.
   */
  private keepEdit(live: LiveLink, kept: KeptEdit): void {
    live.stored = { ...live.stored, keptEdits: withKeptEdit(live.stored.keptEdits, kept) };
    void this.writeDeletions(live.stored.id, { keptEdits: live.stored.keptEdits }).catch(() => {});
    this.node.editsFor(live.stored.id).edited(kept.id);
  }


  /**
   * A purge leaves none of a message's words here: an edit of it kept after a delete here (`keepEdit`) goes too, and
   * off the DHT floor, so it never reaches the contact (as before it was kept).
   */
  private async dropKeptEdit(linkId: string, messageId: string): Promise<void> {
    const live = this.node.links.get(linkId), kept = live?.stored.keptEdits?.find(k => k.id === messageId);
    if (!live || !kept) return;
    live.stored = { ...live.stored, keptEdits: withoutKeptEdit(live.stored.keptEdits, messageId) };
    await this.writeDeletions(linkId, { keptEdits: live.stored.keptEdits });
    if (!live.link || live.link.dhtHolds(kept.wireId)) await this.node.fileOps.withdrawFromFloor(live, kept.wireId);
  }


  async retryMessage({ linkId, messageId }: { linkId: string; messageId: string }): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile) throw new Error("Retry is only available for paired chat messages");
    const message = await this.node.storage.getMessage(linkId, messageId);
    if (message?.via === "hold") {
      // Its item again if it is still known; held anew (a fresh sequence, the same message id) if it was dropped.
      if (await this.node.hold.retry(linkId, messageId)) return;
      if (!this.node.deviceOps.holdingFor(live)) throw new Error("Held messages need S3 storage (Profile → Backups) and a contact that allows them.");
      await this.node.storage.updateDelivery(linkId, messageId, "sending");
      await this.node.messagesChanged(linkId, [messageId]);
      const item = message.file ? { kind: "file" as const, id: message.file.id.slice(`${linkId}-out-`.length), ref: message.file.id, bytes: heldFileBytes(message.file) }
        : message.paymentId ? { kind: "pay-req" as const, id: message.paymentId, ref: message.paymentId, bytes: 1024 }
        : { kind: "text" as const, id: message.wireId ?? messageId.replace(/^me_/, ""), bytes: new TextEncoder().encode(message.text).length };
      await this.node.hold.hold(linkId, { ...item, messageId, timestamp: message.timestamp });
      return;
    }
    await this.node.outboxFor(linkId).transmit(messageId, { manual: true });
  }


  outboxFor(linkId: string): Outbox {
    let outbox = this.outboxes.get(linkId);
    if (!outbox) {
      const chat = this.node.links.get(linkId)?.stored, oneToOne = !!chat?.profile && !chat.group;
      outbox = new Outbox({
        read: () => this.node.storage.getMessages(linkId),
        get: id => this.node.storage.getMessage(linkId, id),
        getMany: ids => this.node.storage.getMessagesById(linkId, ids),
        update: async (id, delivery, error, extra) => {
          // A receipt marks the row and notes its time in one write. As `db.updateDelivery`: a row with no delivery
          // state gets none, and one already delivered keeps its mark and the time of its first receipt. Its chat is not
          // told changed either: `DhtDelivery.start` says the last confirmed text's receipt again at every start, and a
          // CLI daemon read that chat's whole history for it.
          let written = true;
          if (delivery === "delivered") written = !!await this.node.storage.patchMessage(linkId, id, message => message.delivery === "delivered" ? null
            : { ...(message.delivery && { ...extra, delivery, deliveryError: error }), details: { ...message.details, receiptAt: Date.now() } }, true);
          else await this.node.storage.updateDelivery(linkId, id, delivery, error, extra);
          if (oneToOne) {
            const stillOutbox = extra?.via !== "hold" && (delivery === "sending" || delivery === "sent" || delivery === "queued" || delivery === "waiting");
            void this.notePendingOutbox(linkId, id, stillOutbox).catch(() => {});
          }
          if (!written) return;
          if (delivery === "sent" || delivery === "delivered") {
            const message = await this.node.storage.getMessage(linkId, id);
            if (message) this.node.messageFeedback("sent", message);
          }
          await this.node.messagesChanged(linkId, [id]);
        },
      }, async message => {
        const live = this.node.links.get(linkId), link = live?.link;
        if (!link) return "You are offline. It is sent again once you are back.";
        // The path as it is when the message goes: the details keep it, whatever the session does after.
        const at = Date.now(), snapshot = pathSnapshot(live, message.via);
        const reply = wireReply(message);
        const error = message.card ? await link.sendMessage(message.text, message.timestamp, message.wireId, message.preview, reply, message.forwarded, message.card)
          : message.forwarded ? await link.sendMessage(message.text, message.timestamp, message.wireId, message.preview, reply, message.forwarded)
          : reply ? await link.sendMessage(message.text, message.timestamp, message.wireId, message.preview, reply)
          : await link.sendMessage(message.text, message.timestamp, message.wireId, ...(message.preview ? [message.preview] : []));
        await this.noteTextSend(linkId, message, snapshot, at, error, link);
        // On the DHT floor a card goes as its text alone: it goes again once live (`restoreCards`).
        if (!error && message.via === "pkarr") await this.node.cardWentBare(linkId, message);
        // No relay took it and none may hold it: it has not left this device (the outbox lets it wait, cancellable).
        if (error && message.via === "pkarr" && message.wireId && link.dhtWentNowhere(message.wireId)) return new NotSent(error);
        // The contact's windows have no room for it yet: it did not go, and waits in its place for room (`MessagePace`).
        if (error === MESSAGE_PACED) return new NotSent(error, MESSAGE_PACED);
        return error;
      }, message => message.via === "pkarr" ? DHT_MESSAGE_TTL : 20_000, message => {
        const pending = this.node.links.get(linkId)?.stored.dhtDeliveryState?.pending;
        return message.via === "pkarr" && pending && pending.message[0] === message.wireId ? pending.expires : undefined;
      }, { resender: {
        // Only while the chat can carry it: a live link, or the DHT path with nothing else awaiting a receipt.
        // In a live chat, what already went through the DHT fallback waits for the live link. A chat on the DHT by
        // choice, either side's, has no live link to wait for: there it goes on the DHT again.
        ready: message => {
          const live = this.node.links.get(linkId), link = live?.link;
          // A file that waits for the live link goes when the link carries text: in its place among the texts. Before
          // that its offer goes on the DHT floor, once, when the contact's app takes it there (WISP 403 § Files).
          if (message.file && !message.wireId) return (!!link?.isDataLinkOpen && link.textDelivery === "stream") || this.node.fileOps.fileFloorReady(live, message);
          if (message.via === "pkarr" && !dhtByChoice(live) && link?.textDelivery !== "stream") return false;
          return !!link?.canSendText && link.textRoom && !!message.wireId && !link.validateText(message.text, message.timestamp, message.wireId, wireReply(message));
        },
        requeueExpired: () => !dhtByChoice(this.node.links.get(linkId)),
        // A 1:1 chat's files that wait for the live link go with its texts; a group edge's go as before (`sendWaiting`).
        ...(oneToOne && { sendFile: (message: StoredMessage, cancelled: () => boolean) => this.node.fileOps.sendWaitingFile(linkId, message, cancelled) }),
        via: message => {
          const delivery = this.node.links.get(linkId)?.link?.textDelivery;
          return delivery === "dht" ? "pkarr" : delivery === "stream" ? "datalink" : message.via;
        },
        // The contact stays away and both sides allow held items: store-and-forward takes it, under the same id.
        divert: async message => {
          const live = this.node.links.get(linkId), bytes = new TextEncoder().encode(message.text).length;
          if (!live || !this.node.deviceOps.holdingFor(live) || !message.wireId || message.file || message.paymentId || bytes > HOLD_LIMITS.maxTextBytes) return false;
          await this.node.storage.updateDelivery(linkId, message.id, "sending", undefined, { via: "hold", resendUntil: undefined });
          if (oneToOne) void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
          await this.node.cardWentBare(linkId, message);
          await this.node.messagesChanged(linkId, [message.id]);
          void this.node.hold.hold(linkId, { kind: "text", id: message.wireId, messageId: message.id, bytes, timestamp: message.timestamp }).catch(() => {});
          return true;
        },
      } });
      this.outboxes.set(linkId, outbox);
    }
    return outbox;
  }


  /**
   * Forgets one message here: its row, the bytes of the file it carried, and
   * its id, so the peer republishing it does not bring it back. Nothing goes
   * out on the wire — the peer keeps its own copy.
   */
  /**
   * One message's details view (WISP 400 § Message details): the row and its record, the chat's public keys and
   * session, the file or payment it stands for. Nothing that opens the chat is in it.
   */
  async messageDetails({ linkId, messageId }: { linkId: string; messageId: string }): Promise<MessageDetailsView | null> {
    if (typeof linkId !== "string" || typeof messageId !== "string") throw new Error("Chat not found");
    const message = await this.node.storage.getMessage(linkId, messageId);
    if (!message) return null;
    const live = this.node.links.get(linkId), stored = live?.stored;
    const group = linkId.startsWith("group:") ? (await this.node.storage.getGroups()).find(g => g.id === linkId.slice("group:".length)) : undefined;
    const file = message.file ? await fileStore.get(message.file.id) : undefined;
    const payment = message.paymentId ? this.node.desk.views()[message.paymentId] : undefined;
    return composeDetails(message, {
      link: live && stored && {
        // A paired chat's sender key is its participation key; a compatibility chat's is its address on the DHT.
        stored, myKey: participationKeyOf(live) ?? live.myPubKeyZ32,
        verified: !!stored.pairedPeerKey && (stored.peerTrust ? stored.peerTrust.verifiedKey === stored.pairedPeerKey : true),
        transportNow: live.link?.isDataLinkOpen ? live.pairing?.transport : undefined, relayedNow: !!live.link?.relayedPath, rttNowMs: live.link?.rttMs,
      },
      file, payment, group: group && { id: group.id, profile: group.community ? "community" : "mesh" },
    });
  }


  /** Adds to a message's details record, whatever the row's delivery state. Nothing is pushed for it: the view asks. */
  noteDetails(linkId: string, id: string, change: (details: MessageDetails, message: StoredMessage) => MessageDetails): Promise<void> {
    return this.node.storage.patchMessage(linkId, id, message => ({ details: change(message.details ?? {}, message) }), true).then(() => {}, () => {});
  }


  /** One send of a text on its details: the path, the frame and its size, and the DHT envelope when that was the way. */
  noteTextSend(linkId: string, message: StoredMessage, snapshot: PathSnapshot, at: number, error: string | null, link: GhostLink): Promise<void> {
    const plaintextBytes = utf8Encode(message.text).length;
    const send: MessageSend = { at, ...snapshot, result: error ? "failed" : "sent", ...(error && { error }) };
    const published = snapshot.path === "dht" ? link.dhtDelivery?.lastPublished : undefined;
    const dht = published && published.id === message.wireId ? published : undefined;
    const wire: MessageDetails["wire"] = snapshot.path === "dht" ? { frame: "_dm envelope", protocol: "dht-text/1", plaintextBytes, ...(dht && { wireBytes: dht.packetBytes }) }
      : snapshot.path === "legacy-dht" ? { frame: "_msgs record", protocol: "legacy/1", plaintextBytes }
      : snapshot.path === "legacy-datalink" ? { frame: "m", protocol: "legacy/1", plaintextBytes }
      : { frame: "paired-message", protocol: "chat/1", plaintextBytes, wireBytes: utf8Encode(pairedMessageFrame(message.wireId ?? "", message.timestamp, message.text, message.preview, wireReply(message), message.forwarded, message.card)).length };
    return this.noteDetails(linkId, message.id, details => ({ ...withSend(details, send), ...(!error && { sentAt: at, wire }),
      ...(dht && { dht: { seq: dht.seq, issued: dht.issued, expires: dht.expires, packetBytes: dht.packetBytes, nonce: dht.nonce, recordKey: dht.recordKey, records: dht.records } }) }));
  }


  /**
   * The message of mine that carries a payment or a request, read by its id: `me_<the time the desk keeps for it>`.
   * The chat's history is read only when that row does not carry it, so it costs the same in a long chat as in a short one.
   * A contact's request or payment is never on a message of mine: nothing is read for it (the payee says a paid request
   * is paid again at each reconnect, `PaymentDesk.replay`).
   */
  async paymentMessage(linkId: string, paymentId: string): Promise<StoredMessage | undefined> {
    const payment = this.node.desk.payment(paymentId);
    if (payment?.direction === "in") return undefined;
    const at = payment?.createdAt;
    const message = at === undefined ? undefined : await this.node.storage.getMessage(linkId, `me_${at}`);
    if (message?.sender === "me" && message.paymentId === paymentId) return message;
    return this.node.storage.findByPaymentId(linkId, paymentId, { sender: "me" });
  }


  /**
   * The contact's app answered for a payment of mine (`pay-res`): its message gets two ticks, as a text gets from its
   * receipt. A payment goes with no delivery state of its own, so its mark read one tick for good. 1:1 chats only: a
   * group's payments live in the group's history, under other ids.
   */
  async notePaymentReceipt(linkId: string, paymentId: string): Promise<void> {
    const message = await this.paymentMessage(linkId, paymentId);
    if (!message || message.delivery === "delivered") return;
    const marked = await this.node.storage.patchMessage(linkId, message.id, m => m.delivery === "delivered" ? null : { delivery: "delivered", deliveryError: undefined });
    if (marked) {
      void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
      await this.node.messagesChanged(linkId, [message.id]);
      this.node.chatChanged(linkId);
    }
  }


  /** `everyone`: whether it is deleted for everyone, a waiting text the outbox already handed to the link; else only here. */
  deleteMessage(at: { linkId: string; messageId: string }): { everyone: boolean } {
    const { everyone, done } = this.deleting(at);
    void done;
    return { everyone };
  }


  /**
   * `deleteMessage`, answered once the message is gone from the store and a waiting file's offer left the DHT floor:
   * what a caller that ends with its answer awaits (a one-shot CLI). A one-shot that left before, its message still
   * there, sent its offer when the contact came back, and the contact kept a file with no bytes.
   */
  async deleteMessageNow(at: { linkId: string; messageId: string }): Promise<{ everyone: boolean }> {
    const { everyone, done } = this.deleting(at);
    await done;
    // A waiting file's offer leaves the floor after its row went (`forgetMessage`): a one-shot ends once it left.
    await Promise.allSettled(this.node.fileOps.leavingFloor.values());
    return { everyone };
  }


  private deleting({ linkId, messageId }: { linkId: string; messageId: string }): { everyone: boolean; done: Promise<void> } {
    // The chat's outbox never sends it from now on, whatever its retry in progress read (`Outbox.cancel`). Cancel sending
    // that comes once that retry handed the waiting text to the link is too late to stop it: it may be out, so it is
    // deleted for everyone (its removal goes after it), never gone here and kept by the contact.
    if (this.outboxes.get(linkId)?.cancel(messageId)) {
      return { everyone: true, done: this.node.removeMessage({ linkId, messageId }).then(({ refused }) => refused ? this.node.forgetMessage(linkId, messageId) : undefined).catch(() => {}) };
    }
    return { everyone: false, done: this.node.forgetMessage(linkId, messageId) };
  }


  /**
   * Deletes a message of mine for everyone (WISP 400 § Delete for everyone): it goes from this device at once, as a delete
   * here does, and its removal goes to the contact as the message's last edit, said again until confirmed, live only.
   * One that never left is only deleted. Never a payment, a request or a notice. A group's goes through `GroupEdits`;
   * its `e` is the removal's edit number, for `groupTaken`.
   */
  async removeMessage({ linkId, messageId }: { linkId: string; messageId: string }): Promise<{ error: string | null; refused?: boolean; e?: number }> {
    const refuse = (error: string) => ({ error, refused: true });
    if (linkId.startsWith("group:")) return this.node.groupEdits.removeMine(linkId.slice("group:".length), messageId);
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile || live.stored.group) return refuse("Only a chat with a contact deletes a message for everyone");
    const message = await this.node.storage.getMessage(linkId, messageId);
    if (!message || message.sender !== "me") return refuse("Only your own messages can be deleted for everyone");
    if (!canRemove(message)) return refuse("A payment, a request or a notice cannot be deleted for everyone");
    const out = `${linkId}-out-`;
    const wireId = message.wireId ?? (message.file?.id.startsWith(out) ? message.file.id.slice(out.length) : undefined);
    // Never left this device: deleting it here is all there is, unless the outbox's retry of it handed it to the link
    // meanwhile (`Outbox.cancel`, which also keeps it from going from now on): then it may be out, and its removal goes.
    const going = this.outboxes.get(linkId)?.cancel(messageId) ?? false;
    // A waiting file of mine whose offer went on the DHT floor may be in the contact's chat (its bubble waits there for
    // the bytes): it left, and its removal goes, or the contact kept it as "Cancelled by the sender". So
    // may one whose offer is being said there now (a relay publication of seconds): its row says so only once it is done.
    const onFloor = this.fileOffered(message);
    if (!wireId || (message.delivery === "waiting" && !going && !onFloor)) { await this.node.forgetMessage(linkId, messageId, message); return { error: null }; }
    const removal: Removal = { id: messageId, wireId, e: removalNumber(message.edit?.seq), at: Date.now(), pending: true };
    live.stored = { ...live.stored, removals: withRemoval(live.stored.removals, removal) };
    const written = this.writeDeletions(linkId, { removals: live.stored.removals });
    // Its id to `deletedIds` goes in the same write of the chat's row (forgetMessage adds it before its first await).
    const forgot = this.node.forgetMessage(linkId, messageId, message);
    await written;
    await forgot;
    const edits = this.node.editsFor(linkId);
    edits.edited(messageId, removal.at);
    void edits.flush().catch(() => {});
    // A waiting file's offer leaves the DHT floor after its row went (`forgetMessage`), its removal already on its way:
    // the delete answers once it left, as before, so a one-shot that ends with this answer leaves no offer there.
    if (message.file?.id.startsWith(out)) await this.node.fileOps.leavingFloor.get(message.file.id.slice(out.length))?.catch(() => {});
    return { error: null };
  }


  /** Whether a file of mine may be in the contact's chat while it waits: its offer went on the DHT floor, or is being said there now. */
  private fileOffered(message: StoredMessage): boolean {
    return !!message.file && (message.fileOnFloor === "sent" || message.fileOnFloor === "seen" || this.node.fileOps.floorSaying.has(message.file.id));
  }


  /**
   * A message of mine `ref` was deleted before it reached the contact: my pin of it goes with it, as the message does.
   * One still standing here becomes my unpin, said as any unpin is: what the contact shows (my pin before it, or theirs)
   * goes, as it would had the pin gone and then the message's removal. One a newer pin replaced here is not said at all.
   */
  async pinNeverSent(linkId: string, ref: string): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return;
    const { pin, pinOut } = live.stored, standing = pin?.id === ref && pin.by === "me";
    if (!standing && pinOut?.id !== ref) return;
    const unpin: StoredPin | undefined = standing ? { id: "", n: nextPinNumber(pin.n), by: "me", at: Date.now() } : undefined;
    const patch = unpin ? { pin: unpin, pinOut: { id: "", n: unpin.n } } : { pinOut: undefined };
    clearTimeout(this.pinTimers.get(linkId));
    this.pinTimers.delete(linkId);
    live.stored = { ...live.stored, ...patch };
    await this.node.storage.patchLink(linkId, patch);
    this.node.chatChanged(linkId);
    if (unpin) this.flushPin(linkId);
  }


  /** Whether my removal of this message of a 1:1 chat is still on its way to the contact (`removeMessage`). */
  removalPending({ linkId, messageId }: { linkId: string; messageId: string }): boolean {
    return !!this.node.links.get(linkId)?.stored.removals?.some(r => r.id === messageId);
  }


  /**
   * The messages of a 1:1 chat whose removal of mine is still on its way to the contact, by id (`removeMessage`); of a
   * group (`group:<id>`, as `removeMessage` takes it), those not said to the group yet while I am in it.
   */
  removalsPending({ linkId }: { linkId: string }): string[] {
    if (linkId.startsWith("group:")) return this.node.groups.removalIdsPending(linkId.slice("group:".length));
    return (this.node.links.get(linkId)?.stored.removals ?? []).map(r => r.id);
  }


  /** A chat's row write of its removals and deleted ids waiting to go, by chat (`writeDeletions`). */
  readonly deletionWrites = new Map<string, { patch: Partial<StoredLink>; relaxed: boolean; done: Promise<void> }>();

  /** The last such write of each chat, which the next one follows. */
  readonly deletionTail = new Map<string, Promise<void>>();


  /**
   * Writes a chat's `removals` and `deletedIds` to its row, merged with any other change of them not written yet: one
   * write of the row for what a burst changed, not one per change. The row carries up to 500 removals on their way and
   * the last 500 deleted ids, rewritten whole each time: a CLI daemon deleting 300 messages for everyone wrote 19.5 MB of
   * journal and synced it 1,207 times, a removal and its id written apart, then each receipt again. The
   * values are `live.stored`'s at the time of the call, so the newest of each field wins. `relaxed` (no disk sync of its
   * own, `db.patchLink`) holds only while every change merged into the write is.
   */
  async notePendingEdit(linkId: string, messageId: string, pending: boolean): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return;
    const current = live.stored.pendingEdits ?? [];
    const has = current.includes(messageId);
    if (pending === has) return;
    const next = pending ? [...current, messageId].slice(-500) : current.filter(id => id !== messageId);
    const pendingEdits = next.length ? next : undefined;
    live.stored = { ...live.stored, pendingEdits };
    await this.writeDeletions(linkId, { pendingEdits }, !pending);
  }


  async notePendingOutbox(linkId: string, messageId: string, pending: boolean): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return;
    const current = live.stored.pendingOutbox ?? [];
    const has = current.includes(messageId);
    if (pending === has) return;
    const next = pending ? [...current, messageId].slice(-5_000) : current.filter(id => id !== messageId);
    const pendingOutbox = next.length ? next : undefined;
    live.stored = { ...live.stored, pendingOutbox };
    await this.writeDeletions(linkId, { pendingOutbox }, true);
  }


  async notePendingCardDue(linkId: string, messageId: string, pending: boolean): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return;
    const current = live.stored.pendingCardsDue ?? [];
    const has = current.includes(messageId);
    if (pending === has) return;
    const next = pending ? [...current, messageId].slice(-500) : current.filter(id => id !== messageId);
    const pendingCardsDue = next.length ? next : undefined;
    live.stored = { ...live.stored, pendingCardsDue };
    await this.writeDeletions(linkId, { pendingCardsDue }, true);
  }


  writeDeletions(linkId: string, patch: Pick<Partial<StoredLink>, "removals" | "keptEdits" | "deletedIds" | "removedRefs" | "pendingEdits" | "pendingOutbox" | "pendingCardsDue" | "unresolvedQuotes" | "unresolvedQuotesOverflowed">, relaxed = false): Promise<void> {
    const waiting = this.deletionWrites.get(linkId);
    if (waiting) { Object.assign(waiting.patch, patch); waiting.relaxed &&= relaxed; return waiting.done; }
    const entry = { patch: { ...patch } as Partial<StoredLink>, relaxed, done: Promise.resolve() };
    this.deletionWrites.set(linkId, entry);
    entry.done = (this.deletionTail.get(linkId) ?? Promise.resolve()).catch(() => {}).then(() => {
      this.deletionWrites.delete(linkId);
      return this.node.storage.patchLink(linkId, entry.patch, entry.relaxed);
    });
    this.deletionTail.set(linkId, entry.done);
    void entry.done.catch(() => {}).then(() => { if (this.deletionTail.get(linkId) === entry.done) this.deletionTail.delete(linkId); });
    return entry.done;
  }


  /**
   * A 1:1 chat's message `ref` was deleted for everyone: its pin is marked so (`StoredPin.removed`), shown as unpinned
   * however many removals come after and push `ref` out of `removedRefs`. Written at once, not merged with a burst's
   * write: a newer pin taken meanwhile writes after it.
   */
  pinRemoved(linkId: string, ref: string): void {
    const live = this.node.links.get(linkId), pin = live?.stored.pin;
    if (!live || pin?.id !== ref || pin.removed) return;
    live.stored = { ...live.stored, pin: { ...pin, removed: true } };
    void this.node.storage.patchLink(linkId, { pin: live.stored.pin }).catch(() => {});
  }


  /** Whether a 1:1 chat's wire id names a message of mine: here, deleted here, removed, or a file or payment of mine. */
  async namesMine(linkId: string, wireId: string): Promise<boolean> {
    const stored = this.node.links.get(linkId)?.stored, row = `me_${wireId}`;
    if (stored?.deletedIds?.includes(row) || stored?.removals?.some(r => r.id === row || r.wireId === wireId)) return true;
    if ((await this.node.storage.getMessage(linkId, row))?.sender === "me") return true;
    for (const id of await this.rowsNamed(linkId, wireId)) if ((await this.node.storage.getMessage(linkId, id))?.sender === "me") return true;
    return false;
  }


  /**
   * Forgets one message of a chat on this device, the bytes of its file and any transfer of it, and keeps its id so a
   * copy that comes again is not stored: a delete here, or the contact's own removal (WISP 400 § Delete for everyone),
   * also of a message not here yet. `removed`: deleted for everyone (its row, when the caller read it), so the replies
   * here that quote it lose its line too, and a pin of it goes (`removedRefs`, and marked on the pin for good).
   */
  async forgetMessage(linkId: string, messageId: string, removed: StoredMessage | boolean = false): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live) return;
    this.forgetCardPresses(linkId, messageId);
    const ref = removed ? replyRef(removed === true ? { id: messageId, linkId } : removed) : undefined;
    const hadPendingEdit = !!live.stored.pendingEdits?.includes(messageId);
    const nextPendingEdits = hadPendingEdit ? live.stored.pendingEdits!.filter(id => id !== messageId) : undefined;
    const hadPendingOutbox = !!live.stored.pendingOutbox?.includes(messageId);
    const nextPendingOutbox = hadPendingOutbox ? live.stored.pendingOutbox!.filter(id => id !== messageId) : undefined;
    const hadPendingCardDue = !!live.stored.pendingCardsDue?.includes(messageId);
    const nextPendingCardsDue = hadPendingCardDue ? live.stored.pendingCardsDue!.filter(id => id !== messageId) : undefined;
    const unresolvedChanged = this.deleteUnresolvedQuoteId(linkId, messageId);
    const nextUnresolved = unresolvedChanged ? this.serializeUnresolvedQuotes(linkId) : undefined;
    live.stored = {
      ...live.stored,
      deletedIds: withDeletedId(live.stored.deletedIds, messageId),
      ...(ref && { removedRefs: withRemovedRef(live.stored.removedRefs, ref) }),
      ...(hadPendingEdit && { pendingEdits: nextPendingEdits!.length ? nextPendingEdits : undefined }),
      ...(hadPendingOutbox && { pendingOutbox: nextPendingOutbox!.length ? nextPendingOutbox : undefined }),
      ...(hadPendingCardDue && { pendingCardsDue: nextPendingCardsDue!.length ? nextPendingCardsDue : undefined }),
      ...(unresolvedChanged && { unresolvedQuotes: nextUnresolved }),
    };
    if (ref) this.pinRemoved(linkId, ref);
    void this.writeDeletions(linkId, {
      deletedIds: live.stored.deletedIds,
      ...(ref && { removedRefs: live.stored.removedRefs }),
      ...(hadPendingEdit && { pendingEdits: live.stored.pendingEdits }),
      ...(hadPendingOutbox && { pendingOutbox: live.stored.pendingOutbox }),
      ...(hadPendingCardDue && { pendingCardsDue: live.stored.pendingCardsDue }),
      ...(unresolvedChanged && { unresolvedQuotes: live.stored.unresolvedQuotes }),
    }).catch(() => {});
    void this.node.hold.forget(linkId, messageId).catch(() => {});

    const message = await this.node.storage.getMessage(linkId, messageId);
    // A text of mine still waiting never reached the contact (Cancel sending): the replies here that quote it lose its
    // line now, before the outbox sends one that still waits with it, not at a sweep that comes within `QUOTE_SWEEP_MS`.
    const unsent = message?.sender === "me" && message.delivery === "waiting";
    if (unsent) await this.quotePurges.purge(linkId, messageId, replyRef(message)).catch(() => {});
    // One of mine that never reached the contact (Cancel sending, or a delete for everyone before it left: no removal
    // of it goes) takes my pin of it along (`pinNeverSent`).
    const neverSent = unsent && !this.fileOffered(message) && !live.stored.removals?.some(r => r.id === messageId) ? replyRef(message) : undefined;
    if (neverSent) await this.pinNeverSent(linkId, neverSent).catch(() => {});
    // A text of mine still on the DHT floor, or an edit of it, leaves it (`withdrawDht`): the floor went on saying it for
    // minutes to a contact whose removal never goes there, and the chat's row kept its words. Awaited last, once the row
    // is gone: the floor's queue may hold a read of the away contact's mailbox (3 to 10 s), which the row waited out.
    // Not one the contact has whose edit it has not confirmed (a delete here): that edit still goes, there too (`keptEdits`).
    const keep = !removed && !live.stored.group ? keptEdit(message) : undefined;
    const withdrawn = !keep && message?.sender === "me" && message.wireId && (!live.link || live.link.dhtHolds(message.wireId)) ? this.node.fileOps.withdrawFromFloor(live, message.wireId) : undefined;
    // A row of the contact's in the joined line's words that goes here was stored first: no later one is that line.
    if (message && contactJoinRow(message) && !live.stored.group && !live.stored.peerSpoke) {
      this.node.contactSpoke.add(live);
      live.stored = { ...live.stored, peerSpoke: true };
      await this.node.storage.patchLink(linkId, { peerSpoke: true }).catch(() => {});
    }
    // A request not known to have reached the contact (waiting for live, held and not picked up, its hold failed) is
    // withdrawn with its message: the next session must not send it.
    if (message?.paymentId && message.delivery && message.delivery !== "sent" && message.delivery !== "delivered") await this.node.desk.withdraw(message.paymentId).catch(() => {});
    // A contact's receipt still waiting for its money is dropped with its message: its request can take another.
    if (message?.paymentId && message.sender === "peer") await this.node.desk.dropReceipt(message.paymentId).catch(() => {});
    // A file whose offer went on the floor, deleted before it went live: the contact's bubble is told on the next session.
    // The chat keeps its id before the row goes, and the floor's withdraw goes on without the row waiting for it: it may
    // wait behind a read of the away contact's mailbox (3 to 10 s), and an app stopped in that wait kept the row, which
    // went whole once the contact was back. A start finishes a withdraw left so (`withdrawLeftOnFloor`).
    if (message?.sender === "me" && message.file && message.delivery === "waiting" && (message.fileOnFloor === "sent" || message.fileOnFloor === "seen")) {
      const wireId = message.file.id.slice(`${linkId}-out-`.length);
      await this.node.fileOps.noteWithdrawnFile(live, wireId);
      void this.node.fileOps.fileLeavesFloor(live, wireId);
    }
    if (message?.file) {
      const stored = await fileStore.get(message.file.id);
      // Only what the peer sent counts against the room it has here.
      // (A file only said on the DHT floor brought no byte, and counted none.)
      if (stored && !stored.wire3 && !stored.announced && (stored.direction === "in" || (!stored.direction && message.sender === "peer"))) {
        live.files.receivedBytes = Math.max(0, live.files.receivedBytes - storedSize(stored));
      }
      // A files/3 transfer still going ends on both sides.
      this.node.fileDesk.forget(linkId, message.file.id);
      await removeStored(message.file.id);
      this.node.transfers.delete(message.file.id);
    }
    if (keep) this.keepEdit(live, keep);
    await this.node.storage.deleteMessage(linkId, messageId);
    // The line of a payment of mine gone: ecash not taken yet is offered back on the Wallet page (`sentWithoutLine`).
    if (message?.sender === "me" && message.paymentId) this.node.walletOps.awaitingSoon();
    live.lastMessageAt = (await this.node.storage.getMessagePage(linkId, { limit: 1 })).messages[0]?.timestamp ?? 0;
    // Its quotes cost no read of the chat each (`QuoteSweeps`): a contact can send and remove, or name ids that never were.
    if (removed && !unsent) this.quoteSweeps.add(linkId, messageId, replyRef(message ?? { id: messageId, linkId }));
    await this.node.messagesChanged(linkId, [messageId]);
    // Its chat's view alone is built again (its last message, its pin): a delete built every chat's and group's view.
    this.node.chatChanged(linkId);
    await withdrawn;
  }


  /**
   * Messages deleted for everyone leave no line of them here (WISP 400 § Delete for everyone): the replies of the chat
   * that quote one keep the quote's id and who wrote it, which say it was deleted, and lose its snippet. Resolved via
   * `byLinkReplyTo` (`findByReplyTo`) plus tracked unresolved quote ids (`unresolvedQuotes`), never scanning full history.
   */
  async forgetQuotes(linkId: string, removed: RemovedQuotes): Promise<string[]> {
    const byRef = new Map<string, string>();
    for (const [id, ref] of removed) if (ref !== undefined) byRef.set(ref, id);
    // The removed message a reply quotes: by its id here, or by the reference both sides know it by, which a 1:1 chat's
    // message of mine and one of the contact's may share: a quote that says who wrote it takes only that side's.
    const side = (id: string) => id.startsWith("peer_") ? "peer" : id.startsWith("me_") ? "me" : undefined;
    const byReference = (reply: MessageReply) => { const id = byRef.get(reply.id); return id === undefined || !reply.from || !side(id) || side(id) === reply.from ? id : undefined; };
    const quoted = (reply: MessageReply | undefined) => !reply ? undefined : reply.messageId !== undefined && removed.has(reply.messageId) ? reply.messageId : byReference(reply);
    // A member's reply in a group keeps the frame it came in to hand on (`StoredMessage.frame`), the line sealed in it: it
    // goes too, as the epoch's secret that opens it is in this profile. The reply's author still hands it on.
    const framed = (m: StoredMessage) => !!m.frame && m.sender !== "me";
    const indexedBatches = await Promise.all([...removed.keys()].map(targetId => this.node.storage.findByReplyTo(linkId, targetId)));
    if (byRef.size && !this.quotesIndexed.has(linkId)) {
      // Unindexed scope (such as a group loaded with a 256-row window before its first quote sweep, or a direct unit call):
      // page backward via `getMessagePage` until `UNRESOLVED_QUOTES_MAX` newest unresolved replies are collected (noting
      // overflow if a 501st unresolved reply exists), never calling `getMessages`.
      this.clearUnresolvedQuotes(linkId);
      const newestUnresolved: StoredMessage[] = [];
      let overflowed = this.quotesOverflowed.has(linkId);
      for (let before: { timestamp: number; id: string } | undefined; ;) {
        const page = await this.node.storage.getMessagePage(linkId, { limit: CHAT_BOOT_WINDOW, before });
        for (let i = page.messages.length - 1; i >= 0; i--) {
          const m = page.messages[i]!;
          if (m.replyTo && m.replyTo.messageId === undefined) {
            if (newestUnresolved.length < UNRESOLVED_QUOTES_MAX) newestUnresolved.push(m);
            else {
              overflowed = true;
              break;
            }
          }
        }
        const oldest = page.messages[0];
        if (!page.more || !oldest || overflowed) break;
        before = { timestamp: oldest.timestamp, id: oldest.id };
      }
      if (overflowed) this.quotesOverflowed.add(linkId);
      for (let i = newestUnresolved.length - 1; i >= 0; i--) this.trackUnresolvedQuote(newestUnresolved[i]!);
      this.quotesIndexed.add(linkId);
      if (linkId.startsWith("group:")) {
        const groupId = linkId.slice("group:".length);
        const group = this.node.groups.record(groupId);
        if (group) {
          group.quotesIndexed = true;
          const serialized = this.serializeUnresolvedQuotes(linkId);
          if (serialized) group.unresolvedQuotes = serialized;
          else delete group.unresolvedQuotes;
          if (this.quotesOverflowed.has(linkId)) group.unresolvedQuotesOverflowed = true;
          else delete group.unresolvedQuotesOverflowed;
          this.node.groups.saveGroupLight(groupId);
        }
      } else {
        this.persistUnresolvedQuotes(linkId);
      }
    }
    const unresolvedMap = this.unresolvedQuotes.get(linkId);
    const unresolvedIds = new Set<string>();
    if (unresolvedMap) {
      for (const ref of byRef.keys()) {
        const set = unresolvedMap.get(ref);
        if (set) for (const id of set) unresolvedIds.add(id);
      }
    }
    const unresolvedRows = unresolvedIds.size
      ? (await this.node.storage.getMessagesById(linkId, [...unresolvedIds])).filter((m): m is StoredMessage => !!m)
      : [];
    const overflowRows: StoredMessage[] = [];
    const needOverflowScan = this.quotesOverflowed.has(linkId) && byRef.size > 0;
    if (needOverflowScan) {
      for (let before: { timestamp: number; id: string } | undefined; ;) {
        const page = await this.node.storage.getMessagePage(linkId, { limit: CHAT_BOOT_WINDOW, before });
        for (const m of page.messages) {
          if (m.replyTo && m.replyTo.messageId === undefined && quoted(m.replyTo) !== undefined) {
            overflowRows.push(m);
          }
        }
        const oldest = page.messages[0];
        if (!page.more || !oldest) break;
        before = { timestamp: oldest.timestamp, id: oldest.id };
      }
    }
    const seen = new Set<string>();
    const candidates: StoredMessage[] = [];
    for (const m of [...indexedBatches.flat(), ...unresolvedRows, ...overflowRows]) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      candidates.push(m);
    }
    candidates.sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const ids = candidates.filter(m => { const id = quoted(m.replyTo); return id !== undefined && (m.replyTo!.snippet || m.replyTo!.messageId !== id || framed(m)); }).map(m => m.id);
    if (!ids.length) return [];
    await this.node.storage.patchMessages(linkId, ids, m => { const id = quoted(m.replyTo); return id === undefined ? null : { replyTo: { ...m.replyTo!, snippet: "", messageId: id }, ...(framed(m) && { frame: undefined }) }; });
    let pruned = false;
    for (const id of ids) {
      if (this.deleteUnresolvedQuoteId(linkId, id)) pruned = true;
    }
    if (pruned) this.persistUnresolvedQuotes(linkId);
    return ids;
  }


  /**
   * The replies of a chat or a group that quote `message`, gone here, lose its line now, not at the sweep that comes
   * within `QUOTE_SWEEP_MS` (or never, for a delete here): the CLI's `message delete --purge`, before the store folds.
   * Purges of one chat at once share its reads (`QuotePurges`). An edit of it kept to go after a delete here goes too
   * (`dropKeptEdit`): a purge leaves none of its words in the chat's row.
   */
  async forgetQuotesOf(message: StoredMessage): Promise<void> {
    await this.quotePurges.purge(message.linkId, message.id, replyRef(message));
    await this.dropKeptEdit(message.linkId, message.id);
    // A group's saved state, without the frame it kept of the message (`Groups.removed`), written now: saved within a
    // second otherwise, after the fold, which kept the state before it.
    if (message.linkId.startsWith("group:")) await this.node.groups.flush();
  }


  /**
   * Presses a button of a message someone else sent to a chat or a group (`group:<id>`), WISP 406 · Message Buttons:
   * a reply to it whose text is the button's label and whose `r` names the button, so the author learns who pressed
   * what, and an app without buttons reads an ordinary reply. Refused: my own message, a button it does not have,
   * buttons the author closed, a question I already answered with a `once` button, a second press within a second.
   */
  async pressButton(params: { linkId: string; messageId: string; buttonId: string }): Promise<{ error: string | null; refused?: boolean; paced?: true; messageId?: string }> {
    const { linkId, messageId, buttonId } = params ?? {};
    if (typeof linkId !== "string" || typeof messageId !== "string" || typeof buttonId !== "string") return { error: "No button to press", refused: true };
    const message = await this.node.storage.getMessage(linkId, messageId);
    if (!message) return { error: "That message is not in this chat", refused: true };
    if (message.sender === "me") return { error: "Buttons on your own message do nothing", refused: true };
    // What I answered before closes a question only through a `once` button: any other is read alone, not with its chat.
    const card = messageButtons(message);
    const history = card && !card.closed && card.buttons.some(b => b.once) ? await this.node.storage.findByReplyTo(linkId, message.id) : [];
    const state = buttonsState(message, replyRef(message), history);
    const button = state?.card.buttons.find(b => b.id === buttonId);
    if (!state || !button) return { error: "That message has no such button", refused: true };
    if (!state.open) return { error: state.card.closed ? "These buttons are closed" : "You already answered", refused: true };
    const key = `${linkId}\n${messageId}`, now = Date.now();
    // `paced`: nothing is wrong, the tap came too soon after the last one; an app says nothing of it. A last press dated
    // after now (the device clock went back) is long ago, or every press would be refused for the whole step.
    if (sinceRepeat(this.pressedAt.get(key) ?? -Infinity, now) < BUTTON_PRESS_MS) return { error: "One press a second", refused: true, paced: true };
    if (this.pressedAt.size > 500) this.pressedAt.clear();
    this.pressedAt.set(key, now);
    if (linkId.startsWith("group:")) return this.node.sendGroupMessage({ groupId: linkId.slice("group:".length), text: button.label, replyTo: messageId, button: button.id });
    return this.node.sendMessage({ linkId, text: button.label, replyTo: messageId, button: button.id });
  }

  /**
   * Forwards messages of a chat or a group (`group:<id>`) to up to `FORWARD_TARGETS` others (WISP 400 § Forwards): each
   * as a new message of mine, in the order they were written, carrying one more hop than it had and nothing of who wrote
   * it or where. A text goes as written; a file from the bytes on this device (a copy per chat, nothing fetched again),
   * through the chat's own path, so a large one still waits for the contact's consent. A group takes texts only. What one
   * chat refuses does not stop the others, nor the rest of its own: each says what it got, and which of them (`sent`).
   */
  async forwardMessages(params: { linkId: string; messageIds: string[]; to: string[] }): Promise<{ results: ForwardResult[] }> {
    const { linkId } = params;
    if (typeof linkId !== "string" || !linkId) throw new Error("No chat to forward from");
    const ids = Array.isArray(params.messageIds) ? [...new Set(params.messageIds.filter((id): id is string => typeof id === "string"))] : [];
    const targets = Array.isArray(params.to) ? [...new Set(params.to.filter((to): to is string => typeof to === "string" && !!to))] : [];
    if (!ids.length) throw new Error("No message to forward");
    if (ids.length > FORWARD_MESSAGES) throw new Error(`Forward at most ${FORWARD_MESSAGES} messages at once`);
    if (!targets.length) throw new Error("No chat to forward to");
    if (targets.length > FORWARD_TARGETS) throw new Error(`Forward to at most ${FORWARD_TARGETS} chats at once`);
    // A group this device keeps, in it or not: its history is read from here, and one I was removed from still shows it.
    // Sending to a group is what needs being in it.
    if (linkId.startsWith("group:") ? !this.node.groups.view(linkId.slice("group:".length)) : this.node.links.get(linkId)?.stored.group !== undefined || !this.node.links.has(linkId))
      throw new Error("Chat not found");
    // Each one by its id: a long chat or group is not read whole for the few forwarded.
    const chosen = await Promise.all(ids.map(id => this.node.storage.getMessage(linkId, id)));
    if (chosen.some(m => !m)) throw new Error(FORWARD_MESSAGE_GONE);
    const messages = (chosen as StoredMessage[]).sort((a, b) => a.timestamp - b.timestamp);
    for (const message of messages) {
      const kind = forwardKind(message);
      if (typeof kind !== "string") throw new Error(kind.refused);
    }
    // Each new message its own time, even within one millisecond: a file's row is named after it.
    let last = 0;
    const now = () => (last = Math.max(Date.now(), last + 1));
    const results: ForwardResult[] = [];
    // A file without its metadata is the same bytes for every chat: hashed once (`copyForForward`).
    const digests = new Map<string, string>();
    for (const to of targets) {
      const result: ForwardResult = { to, messageIds: [], sent: [], error: null };
      results.push(result);
      const note = (error: string) => { result.error ??= error; };
      const groupId = to.startsWith("group:") ? to.slice("group:".length) : undefined;
      const live = groupId ? undefined : await this.linkWhenAdded(to);
      if (groupId ? !this.node.membership(groupId) : !live || live.stored.group !== undefined) { note(groupId ? "You are not in this group" : "Chat not found"); continue; }
      for (const message of messages) {
        const hops = forwardedAgain(message.forwarded);
        const gone = () => this.forwardSourceGone(linkId, message.id);
        try {
          if (forwardKind(message) === "text") {
            const sent = groupId ? await this.node.groups.send(groupId, message.text, [], undefined, hops)
              // In limited mode a chat's text waits for the check, as one sent there does (`sendMessage`).
              : !live!.link && !(this.node.limitedMode && live!.stored.profile) ? { error: this.node.limitedMode ? LIMITED_MODE_ERROR : "You are offline" }
              : live!.stored.profile ? await this.node.sendChatText(live!, message.text.trim(), now(), message.preview, undefined, hops)
              : await this.node.sendMessage({ linkId: to, text: message.text, timestamp: now() });
            if (sent.error) { note(sent.error); continue; }
            if (sent.messageId) result.messageIds.push(sent.messageId);
            result.sent.push(message.id);
            continue;
          }
          if (groupId) {
            // Past the group's pace (8 files a minute) the file is refused before its bytes are copied: the rest waits
            // for Send again, which sends only what did not go.
            const check = this.node.groups.fileCheck(groupId);
            if (check.error) { note(check.error); continue; }
            // A new announcement by me (WISP 503 § Forwards), my own copy its first holder.
            const original = message.file!, picked: MessageFile = { id: groupFileId(groupId, "out"), name: original.name, size: original.size, mime: original.mime,
              ...(original.voice && { voice: original.voice }), ...(original.video && { video: original.video }), ...(original.image && { image: original.image }) };
            // As it goes: a picture without its metadata, its size the copy's.
            const file = await copyForForward(original.id, { linkId: to, wireId: picked.id.slice(`group-${groupId}-out-`.length), timestamp: now(), file: picked }, gone, digests);
            const sent = await this.node.sendGroupFile({ groupId, file, forwarded: hops });
            if (sent.error) { await removeStored(file.id).catch(() => {}); note(sent.error); continue; }
            if (sent.messageId) result.messageIds.push(sent.messageId);
            result.sent.push(message.id);
            continue;
          }
          if (!live!.link) { note("You are offline"); continue; }
          const original = message.file!, wireId = toBase64Url(randomBytes(12)), timestamp = now();
          const picked: MessageFile = { id: outgoingFileId(to, wireId), name: original.name, size: original.size, mime: original.mime,
            ...(original.voice && { voice: original.voice }), ...(original.video && { video: original.video }), ...(original.image && { image: original.image }) };
          const file = await copyForForward(original.id, { linkId: to, wireId, timestamp, file: picked }, gone, digests);
          try {
            await this.node.sendFile({ linkId: to, file, timestamp, forwarded: hops });
          } catch (error) {
            // Refused before it could start (the contact's app takes no files, a stopped chat): no message was kept, so
            // neither is the copy, and the chat says why.
            this.node.transfers.delete(file.id);
            await removeStored(file.id).catch(() => {});
            throw error;
          }
          result.messageIds.push(`me_${timestamp}`);
          result.sent.push(message.id);
        } catch (error) {
          note(forwardError(error));
        }
      }
    }
    return { results };
  }

  /**
   * A message being forwarded was deleted meanwhile: here, or for everyone by its author. Its deletion is written down
   * (a chat's `deletedIds`, a group's removals) before its file goes, and its row after: either says so.
   */
  async forwardSourceGone(linkId: string, messageId: string): Promise<boolean> {
    const noted = linkId.startsWith("group:") ? this.node.groups.isRemoved(linkId.slice("group:".length), messageId)
      : !!this.node.links.get(linkId)?.stored.deletedIds?.includes(messageId);
    return noted || !await this.node.storage.getMessage(linkId, messageId);
  }

  /** The numbers of my reactions and of my pin in a 1:1 chat that the contact has not confirmed: what `react` and `pin` wait for. */
  chatUnconfirmed({ linkId }: { linkId: string }): { reactions: number[]; pin: number | null } {
    const stored = this.node.links.get(linkId)?.stored;
    return { reactions: (stored?.reactionsOut ?? []).map((r) => r.n), pin: stored?.pinOut?.n ?? null };
  }


  /**
   * Reacts to a message of a chat or a group (WISP 400 § Reactions): shown here at once; a 1:1 chat keeps it until the
   * contact confirms it (the live session, or DHT envelopes meanwhile), a group sends it to its members. In a group, `n`
   * is its number, for `groupTaken`.
   */
  async react({ linkId, messageId, emoji }: { linkId: string; messageId: string; emoji: string }): Promise<{ error: string | null; refused?: boolean; n?: number }> {
    if (typeof linkId !== "string" || !linkId) return { error: "No chat to react in" };
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length);
      // Not a member (removed, say): refused with the reason the group shows, and nothing is kept here.
      if (!this.node.membership(groupId)) return { error: this.node.groups.view(groupId)?.statusReason ?? "You are not in this group", refused: true };
      const result = await this.reactions.mine(linkId, messageId, emoji);
      if ("error" in result) return result;
      // My highest number, kept on the group's record: the next run's first reaction here reads no history for it. A
      // one-shot `group react` is a new run each time: 0.13 s and 25 MB more at 20,000 messages, 0.38 s and 67 MB at 50,000.
      this.node.groups.keepReactionsLast(groupId, result.reaction.n);
      const sent = await this.node.groupOps.sendGroupReaction(groupId, result.reaction);
      return sent.error ? sent : { error: null, n: result.reaction.n };
    }
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return { error: "No such chat" };
    // A compatibility chat's records have no room for one (WISP 402): said, rather than kept here only.
    if (!live.stored.profile) return { error: "Reactions need a current chat; this compatibility chat sends text only." };
    const result = await this.reactions.mine(linkId, messageId, emoji, live.stored.reactionsOut);
    if ("error" in result) return result;
    const reactionsOut = queueReaction(live.stored.reactionsOut ?? [], result.reaction);
    // My highest number, in the same write: the next run's first reaction here reads no history for it.
    const reactionsLast = Math.max(live.stored.reactionsLast ?? 0, result.reaction.n);
    live.stored = { ...live.stored, reactionsOut, reactionsLast };
    await this.node.storage.patchLink(linkId, { reactionsOut, reactionsLast });
    this.flushReactions(linkId);
    return { error: null };
  }


  /**
   * A reaction of mine numbered `n` came onto a row of a chat or group from my other device (companion sync): the next
   * one here goes past it, in this run and, in a chat or group that keeps my highest number, the next. One that keeps none
   * yet is read from its history, this row in it, as before.
   */
  async mineSynced(linkId: string, n: number): Promise<void> {
    this.reactions.syncedMine(linkId, n);
    if (linkId.startsWith("group:")) { this.node.groups.keepReactionsLast(linkId.slice("group:".length), n, true); return; }
    const live = this.node.links.get(linkId);
    const kept = live?.stored.reactionsLast;
    if (!live || kept === undefined || n <= kept) return;
    live.stored = { ...live.stored, reactionsLast: n };
    await this.node.storage.patchLink(linkId, { reactionsLast: n });
  }


  /**
   * Says this side's reactions the contact has not confirmed: on the live session once both sides say `react/1`, at
   * the pace allowed, and again after a while when no receipt came. Off it, they ride on the DHT envelopes.
   */
  flushReactions(linkId: string): void {
    const live = this.node.links.get(linkId), link = live?.link;
    const pending = live?.stored.reactionsOut ?? [];
    clearTimeout(this.reactionTimers.get(linkId));
    this.reactionTimers.delete(linkId);
    if (!link || !pending.length) return;
    if (!link.supportsReactions) { link.reactionsPending(); return; }
    let sent = this.reactionsSent.get(linkId);
    if (!sent) this.reactionsSent.set(linkId, sent = new Map());
    let pace = this.reactionPace.get(linkId);
    if (!pace) this.reactionPace.set(linkId, pace = new ReactionWindow(REACTION_LIMITS.send));
    const now = Date.now();
    let wait = REACTION_RESEND_MS;
    for (const reaction of pending) {
      // A send dated later than now (the device clock went back) is due again, not an hour away.
      const at = sent.get(reaction.n);
      if (at !== undefined && at <= now && now - at < REACTION_RESEND_MS) { wait = Math.min(wait, at + REACTION_RESEND_MS - now); continue; }
      if (!pace.take()) { wait = Math.min(wait, pace.wait()); break; }
      if (link.sendReaction(reaction)) return;
      sent.set(reaction.n, now);
    }
    this.reactionTimers.set(linkId, setTimeout(() => this.flushReactions(linkId), Math.max(wait, 50)));
  }


  /** The contact confirmed this side's reaction `n` (on the DHT: every one up to `n`). */
  async reactionReceipt(linkId: string, n: number, upTo = false): Promise<void> {
    const live = this.node.links.get(linkId);
    const before = live?.stored.reactionsOut ?? [];
    const reactionsOut = before.filter(r => upTo ? r.n > n : r.n !== n);
    if (!live || reactionsOut.length === before.length) return;
    live.stored = { ...live.stored, reactionsOut };
    for (const r of before) if (!reactionsOut.includes(r)) this.reactionsSent.get(linkId)?.delete(r.n);
    await this.node.storage.patchLink(linkId, { reactionsOut });
    if (!reactionsOut.length) { clearTimeout(this.reactionTimers.get(linkId)); this.reactionTimers.delete(linkId); }
    // An envelope carries only so many: once the contact took those, the rest go.
    else if (upTo) this.flushReactions(linkId);
  }


  /**
   * Pins a message of a chat or a group, or unpins (WISP 400 § Pinned message): one per chat, the last pin winning. A
   * 1:1 chat keeps it until the contact confirms it on a live session; a group sends it to its members, where the rule
   * (`mayPin`) allows it. In a group, `n` is the pin's number, for `groupTaken`. The message pinned already is not
   * pinned again: nothing goes, and the pin stays its pinner's (`n` only when that is me).
   */
  async pinMessage({ linkId, messageId, remove }: { linkId: string; messageId?: string; remove?: boolean }): Promise<{ error: string | null; refused?: boolean; n?: number }> {
    if (typeof linkId !== "string" || !linkId) return { error: "No chat to pin in" };
    const host = this.pinsHost;
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length), view = this.node.groups.view(groupId);
      // Not a member (removed, say): refused with the reason the group shows, as a reaction is.
      if (!view || view.status !== "active") return { error: view?.statusReason ?? "You are not in this group", refused: true };
      if (!mayPinIn(view)) return { error: "Only the admin pins in a community" };
      const current = this.node.groups.pinShown(groupId), pin = await myPin(host, linkId, messageId, !!remove, current);
      if ("error" in pin) return pin;
      // Pinned already: nothing goes. My own pin's number is still the one its edges take (`groupTaken`).
      if ("already" in pin) return { error: null, ...(current?.by === "me" && { n: current.n }) };
      if (this.node.groups.isCommunityGroup(groupId)) {
        try { await this.node.groups.sendCommunityApp(groupId, { t: COMMUNITY_PIN_FRAME, id: pin.id, n: pin.n }, pinKey(pin.n)); } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
        await this.node.groups.setPin(groupId, pin);
        return { error: null, n: pin.n };
      }
      const frame = this.node.groups.pinFrame(groupId, pin);
      if (!frame) return { error: "You are not in this group" };
      await this.node.groups.setPin(groupId, { ...pin, k: frame.k, sig: frame.sig });
      // An edge that is down hears it when it opens (`edgeUp`).
      for (const member of this.node.groupOps.memberEdges(groupId).keys()) this.node.groupOps.sendGroupPinFrame(groupId, member);
      return { error: null, n: pin.n };
    }
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return { error: "No such chat" };
    if (!live.stored.profile) return { error: "Pins need a current chat; this compatibility chat sends text only." };
    const pin = await myPin(host, linkId, messageId, !!remove, linkPinShown(live.stored));
    if ("error" in pin) return pin;
    if ("already" in pin) return { error: null };
    await this.keepLinkPin(linkId, pin, { id: pin.id, n: pin.n });
    this.flushPin(linkId);
    return { error: null };
  }


  /** Keeps a pin of a 1:1 chat when it is newer than the chat's; `out`: mine, to say until the contact confirms it. */
  async keepLinkPin(linkId: string, came: StoredPin, out?: WirePin): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live || !pinIsNewer(live.stored.pin, came)) return;
    // One of a message deleted for everyone (the pin crossed the removal) is marked so as it is kept.
    const pin = came.id && live.stored.removedRefs?.includes(came.id) ? { ...came, removed: true as const } : came;
    const patch = { pin, ...(out && { pinOut: out }) };
    live.stored = { ...live.stored, ...patch };
    await this.node.storage.patchLink(linkId, patch);
    this.node.chatChanged(linkId);
  }


  /** Says my pin the contact has not confirmed, once both sides offer `pin/1`; again after a while with no receipt. */
  flushPin(linkId: string): void {
    const live = this.node.links.get(linkId), pin = live?.stored.pinOut;
    clearTimeout(this.pinTimers.get(linkId));
    this.pinTimers.delete(linkId);
    // One whose number is no longer a safe integer (made past a pin no receiver takes now) is never taken: not said again.
    if (pin && !validReactionNumber(pin.n)) { void this.pinReceipt(linkId, pin.n); return; }
    if (!pin || !live.link?.supportsPins || live.link.sendPin(pin)) return;
    this.pinTimers.set(linkId, setTimeout(() => this.flushPin(linkId), PIN_LIMITS.resendMs));
  }


  /** The contact confirmed my pin `n`: it is not said again. */
  async pinReceipt(linkId: string, n: number): Promise<void> {
    const live = this.node.links.get(linkId);
    if (live?.stored.pinOut?.n !== n) return;
    clearTimeout(this.pinTimers.get(linkId));
    this.pinTimers.delete(linkId);
    live.stored = { ...live.stored, pinOut: undefined };
    await this.node.storage.patchLink(linkId, { pinOut: undefined });
  }


  /**
   * A pin that came before its message (pinned while I was away: a 1:1 chat's goes as the session opens, a group's as an
   * edge opens, ahead of what waited) names its row once the row is here. Only the rows that changed are read, and only
   * while such a pin stands.
   */
  async pinnedRowCame(linkId: string, ids: readonly string[]): Promise<void> {
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length), pin = this.node.groups.pinOf(groupId);
      // A group's row goes by the pin's own id (`pinnedRow`): only that one is read.
      if (!pin?.id || pin.messageId || pin.removed || !ids.includes(pin.id)) return;
      const row = await this.node.storage.getMessage(linkId, pin.id);
      if (row && replyRef(row, true) === pin.id) await this.node.groups.pinRowCame(groupId, pin, row.id);
      return;
    }
    const live = this.node.links.get(linkId), pin = live?.stored.pin;
    if (!live || live.stored.group || !pin?.id || pin.messageId || pin.removed) return;
    for (const id of new Set(ids)) {
      const row = await this.node.storage.getMessage(linkId, id);
      if (!row || replyRef(row) !== pin.id) continue;
      // A newer pin (or unpin) taken meanwhile is left as it is.
      if (live.stored.pin !== pin) return;
      live.stored = { ...live.stored, pin: { ...pin, messageId: row.id } };
      await this.node.storage.patchLink(linkId, { pin: live.stored.pin });
      this.node.chatChanged(linkId);
      return;
    }
  }


  /** A pin that came, as it is kept: who pinned, and its row when it is here. */
  async pinCame(chat: string, by: string, pin: WirePin): Promise<StoredPin> {
    const row = await pinnedRow(this.pinsHost, chat, pin.id);
    return { id: pin.id, n: pin.n, by, at: Date.now(), ...(row && { messageId: row.id }) };
  }


  /** Rejects when the signal cannot go now (no live session): it is kept and goes on the next one while fresh. */
  async setCallSignal({ linkId, signal }: { linkId: string; signal: string | null }): Promise<void> {
    // A page answered, declined or called in that chat: the contact's offer is not one waiting to ring any more.
    if (signal !== null) this.node.offersWaiting.delete(linkId);
    await this.node.links.get(linkId)?.link?.setCallSignal(signal);
  }


  /**
   * A page kept the contact's offer of `ts` as missed, with no ring (placed faster than a person redials): it is no call
   * waiting here. A contact redialling like that every few seconds kept every move of the profile refused, "A call is on".
   */
  callOfferHeld({ linkId, ts }: { linkId: string; ts: number }): void {
    const waiting = this.node.offersWaiting.get(linkId);
    if (waiting !== undefined && parseCallSignal(waiting)?.ts === ts) this.node.offersWaiting.delete(linkId);
  }


  /**
   * WISP 401 § Typing: a `stop` always goes (when a `start` stands); a `start` only while the setting is on, with
   * its kind and status checked here (an unknown kind is plain typing, a status with a link is dropped).
   */
  setTyping({ linkId, typing, kind, status }: { linkId: string; typing: boolean; kind?: TypingKind; status?: string }): void {
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile || live.stored.group) return;
    if (typing === true && this.node.settings.sendTyping !== false) live.link?.setTyping(true, typingActivity(kind, status));
    else live.link?.setTyping(false);
  }

  /** This profile's presence as the pages last said it (`setPresence`): none before their first word. */
  ownPresence: Presence | undefined;

  idleTimer: ReturnType<typeof setTimeout> | undefined;

  /** Ends this profile's status at its `until`. */
  ownStatusTimer: ReturnType<typeof setTimeout> | undefined;

  /** Per chat: when the contact's status ends, so its view is drawn again without it. */
  readonly peerStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();


  /**
   * WISP 401 § Presence and status: `active` at a page's word, `idle` 10 minutes after the last one (or at a page's).
   * `null`: none again, as before the first word (a headless daemon whose `daemonPresence` was turned off).
   */
  setPresence({ presence }: { presence: Presence | null }): void {
    if (presence === null) {
      clearTimeout(this.idleTimer);
      if (this.ownPresence === undefined) return;
      this.ownPresence = undefined;
      this.sayStatus();
      return;
    }
    if (presence !== "active" && presence !== "idle") return;
    clearTimeout(this.idleTimer);
    if (presence === "active") this.idleTimer = setTimeout(() => this.node.setPresence({ presence: "idle" }), STATUS_IDLE_AFTER_MS);
    if (presence === this.ownPresence) return;
    this.ownPresence = presence;
    this.sayStatus();
  }


  /** A status checked as a contact would read it: one already over is none. Said at once, then saved. */
  async setOwnStatus({ status }: { status: PersonStatus }): Promise<void> {
    const clean = liveStatus(personStatus(status));
    if (!clean) return this.node.clearOwnStatus();
    this.node.settings = { ...this.node.settings, ownStatus: clean };
    this.ownStatusChanged();
    await this.node.storage.putSettings(this.node.settings);
  }


  async clearOwnStatus(): Promise<void> {
    if (!this.node.settings.ownStatus) return;
    const { ownStatus: _cleared, ...settings } = this.node.settings;
    this.node.settings = settings;
    this.ownStatusChanged();
    await this.node.storage.putSettings(this.node.settings);
  }


  getOwnStatus(): { presence?: Presence; status?: PersonStatus; sharePresence: boolean } {
    const status = liveStatus(this.node.settings.ownStatus);
    return { ...(this.ownPresence ? { presence: this.ownPresence } : {}), ...(status ? { status } : {}), sharePresence: this.node.settings.sharePresence !== false };
  }


  /** While this profile's status says Do not disturb: messages make no sound and no notice here. */
  get doNotDisturb(): boolean { return liveStatus(this.node.settings.ownStatus)?.availability === "dnd"; }


  /** What this side says: presence only while shared, the status while it lasts. */
  statusToSay(): StatusState {
    const status = liveStatus(this.node.settings.ownStatus);
    return { ...(this.ownPresence && this.node.settings.sharePresence !== false ? { presence: this.ownPresence } : {}), ...(status ? { status } : {}) };
  }


  /** Every 1:1 chat's link keeps it and says it where both sides offer `status/1` (a group edge never). */
  sayStatus(): void {
    const state = this.statusToSay();
    for (const live of this.node.links.values()) if (live.stored.profile && !live.stored.group) live.link?.setStatus(state);
  }


  ownStatusChanged(): void {
    this.armOwnStatusEnd();
    this.sayStatus();
    this.node.metaChanged();
  }


  armOwnStatusEnd(): void {
    clearTimeout(this.ownStatusTimer);
    const until = this.node.settings.ownStatus?.until;
    if (until === undefined) return;
    this.ownStatusTimer = setTimeout(() => {
      if (liveStatus(this.node.settings.ownStatus)) this.armOwnStatusEnd();
      else void this.node.clearOwnStatus().catch(() => {});
    }, Math.min(Math.max(until - Date.now(), 0), TIMER_MAX_MS));
  }


  redrawAtStatusEnd(linkId: string, until: number | undefined): void {
    clearTimeout(this.peerStatusTimers.get(linkId));
    this.peerStatusTimers.delete(linkId);
    if (until === undefined || until <= Date.now()) return;
    this.peerStatusTimers.set(linkId, setTimeout(() => {
      this.peerStatusTimers.delete(linkId);
      if (until > Date.now()) this.redrawAtStatusEnd(linkId, until);
      else this.node.chatChanged(linkId);
    }, Math.min(until - Date.now() + 1, TIMER_MAX_MS)));
  }

  readonly saved: SavedMessages;
  readonly chatSearch: ChatTextSearch;


  // -- internals -----------------------------------------------------------

  /**
   * A chat is in `links` the moment it is being added, before it is saved and started. Another ensureLink or
   * joinLink for it meanwhile (a sync, the automatic "joined" message) waits for that here, rather than taking
   * an id whose chat cannot send yet ("You are offline"), and fails with it if it fails.
   */
  linksAdding = new Map<string, Promise<string>>();

  async existingLink(id: string): Promise<string> {
    return (await this.linksAdding.get(id)) ?? id;
  }

  /**
   * The chat by its id, once it has started if it is still being added: the app may send to it by that id (a message,
   * a file, a forward, a payment) right after a reload, and that send waits for the chat rather than say "You are
   * offline" for that moment. A chat not being added is returned at once, offline or not; one whose adding failed is gone.
   * One waiting for its turn to resume after a restart (`ResumeTurns`) starts now, ahead of the line.
   */
  async linkWhenAdded(linkId: string): Promise<LiveLink | undefined> {
    await this.linksAdding.get(linkId)?.catch(() => {});
    this.node.resumeTurns.now(linkId);
    return this.node.links.get(linkId);
  }


  addLink(params: LinkParams, inviteCode?: string): Promise<string> {
    const id = identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16);
    const adding = this.addLinkNow(params, inviteCode).finally(() => { if (this.linksAdding.get(id) === adding) this.linksAdding.delete(id); });
    this.linksAdding.set(id, adding);
    return adding;
  }


  async addLinkNow({ participationSeedB64, ...params }: LinkParams, inviteCode?: string): Promise<string> {
    const stored: StoredLink = {
      id: identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16),
      ...params,
      // The inviter's key is the one its ghostly1 code carries; the joiner's is fresh.
      ...(params.profile ? { participationSeed: participationSeedB64 ?? createIdentity().seedB64 } : {}),
      createdAt: Date.now(),
      inviteCode,
    };
    this.node.links.set(stored.id, newLiveLink(stored, 0));
    try { await this.node.storage.putLink(stored); }
    catch (error) { this.node.links.delete(stored.id); throw error; }
    if (this.node.networkOn) this.node.startLink(stored.id);
    // The other side is due any moment: the joiner's inviter is polling for this very moment and its offer
    // (or its answer) is a poll away; an inviter's contact is reading the invite right now more often than
    // not. Both look fast for a while, as a group's entry session does.
    if (params.profile) this.node.links.get(stored.id)?.link?.expectPeer();
    if (params.profile && inviteCode && this.node.networkOn) this.warmInviteKey(inviteCode);
    this.node.chatChanged(stored.id);
    if (!stored.group && !stored.groupEntry) {
      this.node.deviceOps.companion.onScopeAdded(`chat:${stored.id}`);
    }
    return stored.id;
  }


  /**
   * The first packet under a key nobody has heard of takes the network seconds (the DHT's iterative
   * lookup before the store, on every relay's side too); the next one under a known key lands in under a
   * second. The invite holds the contact's link key, so the inviter puts an empty packet there now: when
   * the contact joins, minutes later, their first packet replaces a known one. The packet says nothing
   * (no services, no messages) and the link session reads it as no packet at all.
   */
  warmInviteKey(inviteCode: string): void {
    const invite = decodeInviteCode(inviteCode);
    if (!invite) return;
    try {
      const identity = identityFromSeedB64(invite.seedB64);
      // Warmed ahead of time (`takeInvite`): another empty packet now would only be one the relays queue. A warm dated
      // after now was before the device clock went back: long over (`waitLeft`), or the key stayed cold for the step.
      const now = Date.now();
      if (waitLeft(this.warmedKeys.get(identity.pubKeyZ32) ?? 0, SPARE_INVITE_MAX_AGE_MS, now) > 0) return;
      this.warmedKeys.set(identity.pubKeyZ32, now);
      this.warmKey(identity);
    } catch { /* a malformed invite warms nothing */ }
  }


  /**
   * The pages hear what changed in a chat or group: these rows as stored now (one not there any more is deleted), never
   * the whole history. A host that takes whole histories only (no `onMessageChanges`) gets the whole history, as before.
   */
  async messagesChanged(linkId: string, ids: readonly string[], options?: { fromCompanionSync?: boolean }): Promise<void> {
    this.chatSearch.changed(linkId, ids);
    await this.pinnedRowCame(linkId, ids);
    // The chat list's reaction line quotes its message: an edit of that message changes the quote too, and a delete (here
    // or for everyone) takes the line back to the reaction before it that still stands.
    const reacted = this.reactionNotes.get(linkId);
    if (reacted?.message && ids.includes(reacted.message)) {
      const row = await this.node.storage.getMessage(linkId, reacted.message);
      if (!row) {
        const before = await this.reactionNoteNow(linkId, reacted);
        if (this.reactionNotes.get(linkId) === reacted) {
          this.showNote(linkId, before);
          this.node.historyChanged(linkId);
        }
      } else {
        const fresh = noteAfterChange(reacted, row);
        if (fresh) { this.showNote(linkId, fresh); this.node.historyChanged(linkId); }
      }
    }
    const onChanges = this.node.events.onMessageChanges;
    const notifyCompanion = !options?.fromCompanionSync && this.node.deviceOps.companion.isActive();
    if (!onChanges && !notifyCompanion) return this.node.events.onMessages(linkId, await this.node.getMessages(linkId));
    const unique = [...new Set(ids)];
    if (!unique.length) return;
    const rows = await Promise.all(unique.map(id => this.node.storage.getMessage(linkId, id)));
    const present = rows.filter((row): row is StoredMessage => !!row);
    const deleted = unique.filter((_, i) => !rows[i]);
    if (notifyCompanion) this.node.deviceOps.companion.onMessagesChanged(linkId, present, deleted);
    if (!onChanges) return this.node.events.onMessages(linkId, await this.node.getMessages(linkId));
    onChanges.call(this.node.events, linkId, { messages: present.map(withoutFrame), deleted });
  }


  /**
   * At the start, before anything reads a history: received rows an earlier version stored under a time that has not
   * come yet take a place before now (`settleAhead`). One row is read when nothing is ahead, which is every start but
   * the first after the update. Answers the newest row's time once settled (0: none), for a chat left unstarted.
   */
  async settleHistory(linkId: string): Promise<number> {
    const now = Date.now();
    const newest = (await this.node.storage.getMessagePage(linkId, { limit: 1 })).messages[0];
    if (!newest || newest.timestamp <= now) return newest?.timestamp ?? 0;
    const tail: StoredMessage[] = [];
    for (let before: { timestamp: number; id: string } | undefined; ;) {
      const page = await this.node.storage.getMessagePage(linkId, { limit: CHAT_BOOT_WINDOW, before });
      tail.unshift(...page.messages);
      const oldest = page.messages[0];
      if (!page.more || !oldest || oldest.timestamp <= now) break;
      before = { timestamp: oldest.timestamp, id: oldest.id };
    }
    for (const row of settleAhead(tail, now)) await this.node.storage.putMessage(row);
    return (await this.node.storage.getMessagePage(linkId, { limit: 1 })).messages[0]?.timestamp ?? 0;
  }


  /**
   * A new row with its place in its history. A received row takes it here and now, past the last place given in its
   * chat: the time its sender says is kept beside it (`sentAt`) and shown, and orders nothing (WISP 400, requirement
   * 10). A sender's clock ahead or behind then moves no message past another, and what I send next goes below what I
   * just received. A row of mine keeps its own time; one placed already (it has `sentAt`) is left as it is. A line
   * of a group's history (a membership change, a rename) is not a message: it stays at its commit's time, but never
   * ahead of this clock nor above a row placed here since the app started. The admin's clock picks that time: two
   * minutes ahead, "X joined" sat under everything said in the next two minutes; behind, it went above what the
   * members had just read. Read late with nothing newer here (a member back after a while), it keeps its moment, and
   * `heardAt` says when it came here.
   * `place`: a received row's place given already (`placeAbove`): it takes it, and the next row still goes past the last.
   */
  placed(message: StoredMessage, place?: number): StoredMessage {
    const now = Date.now(), last = this.node.placedAt.get(message.linkId) ?? 0;
    if (message.event) {
      if (message.sender !== "peer") return message;
      const timestamp = Math.max(Math.min(receivedTimestamp(message.timestamp, now), now), last + 1);
      this.node.placedAt.set(message.linkId, timestamp);
      return { ...message, timestamp, heardAt: now };
    }
    if (message.sender === "peer" && message.sentAt === undefined) {
      const sentAt = claimedTime(message.timestamp);
      message = { ...message, timestamp: place ?? arrivalKey(now, last), ...(sentAt !== undefined && { sentAt }) };
      if (place === undefined) this.node.placedAt.set(message.linkId, message.timestamp);
    }
    // Mine count too, up to now: a message that comes in the millisecond I sent one goes below it.
    else this.node.placedAt.set(message.linkId, Math.max(last, Math.min(message.timestamp, now)));
    return message;
  }


  /**
   * These rows, in this order, placed again below everything in their history, as if they came now: a group member's
   * messages that came above an older one of theirs (WISP 400, requirement 10), and the lines that came after them. The
   * places are taken before anything is awaited, so a row that comes meanwhile goes below them. Each still shows the
   * time it showed. All of them in one write: one disk sync, not one a row.
   */
  async placeAgain(linkId: string, ids: readonly string[]): Promise<void> {
    const places = new Map(ids.map(id => {
      const timestamp = arrivalKey(Date.now(), this.node.placedAt.get(linkId));
      this.node.placedAt.set(linkId, timestamp);
      return [id, timestamp];
    }));
    const moved = await this.node.storage.patchMessages(linkId, [...places.keys()], m => ({ timestamp: places.get(m.id)!, sentAt: shownTime(m) }));
    if (moved.length) await this.node.messagesChanged(linkId, moved.map(m => m.id));
  }


  /**
   * A place just above this row of its history, below the one before it: where a group member's message that comes
   * after a later one of theirs is stored, so nothing has to move once the rest comes (WISP 400, requirement 10). At
   * most `AUTHOR_ORDER_ROOM` below the row, so the next older page finds room above it too; none when the two rows are
   * less than two milliseconds apart (it goes at the end, and is placed again).
   */
  async placeAbove(linkId: string, id: string): Promise<number | undefined> {
    const row = await this.node.storage.getMessage(linkId, id);
    if (!row) return undefined;
    const before = (await this.node.storage.getMessagePage(linkId, { limit: 1, before: { timestamp: row.timestamp, id: row.id } })).messages[0];
    const floor = before?.timestamp ?? -Infinity;
    return row.timestamp - floor < 2 ? undefined : Math.max(floor + 1, row.timestamp - AUTHOR_ORDER_ROOM);
  }


  async storeMessage(message: StoredMessage): Promise<void> { await this.node.storeNewMessage(message); }


  /**
   * Whether this row is the contact's first in a 1:1 chat in the joined line's words, the only one of theirs that may be
   * drawn as that line (`StoredMessage.joinLine`). Not their first row: they say it once the chat first goes live (WISP
   * 1100), and what they wrote before that may come first. False at once for any later row in those words: the chat is
   * marked (`peerSpoke`) as the first one comes, before anything is awaited, so of two stored together only the first
   * is. A chat not marked yet is looked at once, for rows of the contact's this engine did not see come (a history
   * brought in while it runs).
   */
  firstContactRow(live: LiveLink, message: StoredMessage): Promise<boolean> | false {
    const { stored } = live;
    if (stored.group || message.linkId !== stored.id || message.linkId.startsWith("group:") || !contactJoinRow(message)) return false;
    if (stored.peerSpoke || this.node.contactSpoke.has(live)) return false;
    this.node.contactSpoke.add(live);
    live.stored = { ...stored, peerSpoke: true };
    const marked = this.node.storage.patchLink(stored.id, { peerSpoke: true }).catch(() => {});
    // One in those words deleted here marked the chat as it went (`forgetMessage`); any other row of theirs counts not.
    return Promise.all([contactJoinRowStored(this.node.storage, stored.id, message.id), marked]).then(([had]) => !had, () => false);
  }


  /**
   * A chat stored before `peerSpoke` was kept, as the engine starts: the contact's oldest row left there in the joined
   * line's words is that line (as it was drawn before), and no later row of theirs is. Done once: the chat is marked.
   * When `more` is true (older history precedes `messages`), walks oldest-first via `getMessagePageAfter`: once, a walk
   * that found none marks the chat (`joinLooked`).
   */
  async settleJoinLine(stored: StoredLink, messages: StoredMessage[], more = false): Promise<StoredLink> {
    if (stored.peerSpoke || stored.group || (more && stored.joinLooked)) return stored;
    let first: StoredMessage | undefined;
    if (!more) {
      const at = messages.findIndex(contactJoinRow);
      if (at >= 0) first = messages[at];
    } else {
      for (let after: { timestamp: number; id?: string } = { timestamp: -Infinity }; ;) {
        const page = await this.node.storage.getMessagePageAfter(stored.id, { limit: 64, after });
        first = page.messages.find(contactJoinRow);
        const last = page.messages[page.messages.length - 1];
        if (first || !page.more || !last) break;
        after = { timestamp: last.timestamp, id: last.id };
      }
    }
    if (!first) {
      if (!more) return stored;
      // Their line coming later is taken as it is stored (`firstContactRow`), one synced from my other device at the next
      // start (`contactRowSynced`).
      await this.node.storage.patchLink(stored.id, { joinLooked: 1 }, true);
      return { ...stored, joinLooked: 1 };
    }
    if (!first.joinLine) {
      await this.node.storage.patchMessage(stored.id, first.id, () => ({ joinLine: true }));
      const inWindow = messages.findIndex(m => m.id === first!.id);
      if (inWindow >= 0) messages[inWindow] = { ...messages[inWindow]!, joinLine: true };
    }
    await this.node.storage.patchLink(stored.id, { peerSpoke: true });
    return { ...stored, peerSpoke: true };
  }


  /**
   * A row of a 1:1 chat stored from my other device, not through `storeNewMessage`: the contact's in the joined line's
   * words, in a chat looked through already (`settleJoinLine`), has it looked through again at the next start.
   */
  async contactRowSynced(linkId: string, message: StoredMessage): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.joinLooked || live.stored.peerSpoke || !contactJoinRow(message)) return;
    live.stored = { ...live.stored, joinLooked: undefined };
    await this.node.storage.patchLink(linkId, { joinLooked: undefined });
  }


  /**
   * Stores a message; false when it was there already (or deleted here): nothing new came. `straight`: a group's,
   * straight from its author (`clockSample`). `place`: as `placed`.
   */
  async storeNewMessage(message: StoredMessage, straight = false, place?: number): Promise<boolean> {
    // The ids of a refused payment's line are the app's own (`shared/refusals.ts`): a row of the contact's under one is a
    // frame that named it, never that line, which comes with the values no frame carries (`notice`).
    if (message.sender === "peer" && !message.notice && isRefusalId(message.id)) return false;
    // A payment with a member lands in the group's history, from that member, under an id of the edge's own.
    const edge = this.node.links.get(message.linkId)?.stored;
    if (edge?.group && edge.groupPeer && !edge.groupEntry)
      message = { ...message, linkId: `group:${edge.group}`, id: `${edge.id}:${message.id}`, ...(message.sender === "peer" ? { member: edge.groupPeer } : {}) };
    // …and one with a member of a community, which has no edge: its link through the group names them.
    const pay = parsePayLink(message.linkId);
    if (pay?.member) message = { ...message, linkId: `group:${pay.groupId}`, id: `${message.linkId}:${message.id}`, ...(message.sender === "peer" ? { member: pay.member } : {}) };
    // Its place, in the order rows come (before anything is awaited).
    message = this.node.placed(message, place);
    const live = this.node.links.get(message.linkId);
    // A blocked contact's: dropped with nothing shown, counted or notified; the chat keeps what it had.
    if (message.sender === "peer" && this.node.deviceOps.blockedChat(live?.stored)) return false;
    // A chat deleted in this run takes no row again: none would ever be shown, nor deleted with it. Nor does one deleted
    // while this store is under way (its reply looked for, its row written), even when the same invite was joined again
    // meanwhile under the same id: checked after every wait below (`kept`).
    const deletes = this.node.removedChats.get(message.linkId);
    if (!live && deletes !== undefined) return false;
    const chat = message.linkId, id = message.id;
    // The peer republishes what it sent for a few minutes: what was deleted here stays deleted. So does one deleted
    // while it is being stored: a removal that came meanwhile (live, while this came from the hold or the DHT) found
    // no row to take and was confirmed, so it never comes again. A member's message its author deleted for everyone,
    // coming again with a catch-up or handed on, or deleted while it is being stored: it stays gone. So is a contact's
    // that is blocked while it is being stored.
    const group = chat.startsWith("group:") ? chat.slice("group:".length) : undefined, theirs = message.sender === "peer";
    const kept = () => this.node.removedChats.get(chat) === deletes && !live?.stored.deletedIds?.includes(id) && !(group && this.node.groups.isRemoved(group, id))
      && !(theirs && this.node.deviceOps.blockedChat(live?.stored));
    if (!kept()) return false;
    // Under an id a payment or request line takes (`PAYMENT_LINE_ID`): a held text names any 8 to 64 characters, a
    // plain number too. Never a contact's text, as a removal never takes one (`receiveEdit`), or it would hold the place
    // of the line of a payment or request the contact sends next. Files: by their offer (`FileDesk.weigh`), the hold
    // (`receiveFile`) and the DHT floor (`fileAnnounced`); a files/2 one goes by its time, and moves off a taken id.
    if (theirs && !message.paymentId && !message.notice && !message.file && live?.stored.profile && !live.stored.group && id.startsWith("peer_") && PAYMENT_LINE_ID.test(id.slice("peer_".length))) return false;
    // Whether it may be the chat's joined line, decided before anything is awaited: rows are taken in the order they come.
    const first = live ? this.firstContactRow(live, message) : false;
    // A paired contact knows my wire ids, and what names one (a pin, a quote, a reaction) looks for their row first: a
    // text of theirs under one is never stored, as a removal naming one does nothing (`namesMine`). Files: by their offer
    // (`FileDesk.weigh`), the hold (`receiveFile`) and the DHT floor (`fileAnnounced`).
    const mine = live?.stored.profile && !live.stored.group && message.sender === "peer" && !message.file && message.id.startsWith("peer_")
      ? this.node.namesMine(chat, message.id.slice("peer_".length)).catch(() => false) : false;
    // A reply's original, looked for in this chat only: one named from elsewhere is simply not found here.
    message = await this.node.resolveReply(message);
    if (await mine) return false;
    if (first && isJoinNotice(message.text) && await first) message = { ...message, joinLine: true };
    // Its details begin here: the path a received message came over, or the one a payment goes over right now.
    if (message.sender === "peer" && live && !message.details?.received) message = { ...message, details: { ...message.details, received: { at: Date.now(), ...pathSnapshot(live, message.via) } } };
    else if (message.sender === "me" && message.paymentId && !message.delivery && live && !message.details?.sends) {
      const at = Date.now();
      message = { ...message, details: { ...withSend(message.details, { at, ...pathSnapshot(live, message.via), result: "sent" }), sentAt: at } };
    }
    if (isPurePlsEscrowEnvelope(message)) {
      const accepted = await this.node.escrowOps
        .ingestIncomingProtocolBeforeStore(message)
        .catch(() => false);
      if (accepted !== undefined) {
        message = { ...message, escrowProtocol: accepted };
      }
    }
    if (!(await this.addRowWhile(message, kept))) return false;
    this.trackUnresolvedQuote(message, true);
    if (live && !live.stored.group && isOutboxPending(message)) void this.notePendingOutbox(message.linkId, message.id, true).catch(() => {});
    // The line of a payment of mine: ecash sent and not taken yet has its Take it back here now (`sentWithoutLine`).
    if (message.sender === "me" && message.paymentId) this.node.walletOps.awaitingSoon();
    // It waits for the live link: `sendWaiting` finds it by its id (a list not read yet reads it from the history).
    if (live && waitsForLive(message)) void live.waitingSends?.then(known => known.add(message.id), () => {});
    // A card held as its text alone: `restoreCards` finds it by its id.
    if (live && cardDue(message)) {
      void live.cardsDue?.then(due => due.add(message.id), () => {});
      if (!live.stored.group) void this.notePendingCardDue(message.linkId, message.id, true).catch(() => {});
    }
    this.node.clockSample(message, straight);
    const newest = this.node.newestAt.get(message.linkId);
    if (!message.event) this.node.newestAt.set(message.linkId, Math.max(newest ?? 0, writtenAt(message, this.node.clockLeads.get(this.node.clockOf(message)))));
    if (live) live.lastMessageAt = Math.max(live.lastMessageAt, message.timestamp);
    if (live && message.sender === "peer" && message.via === "pkarr") live.pkarrSeenAt = Math.max(live.pkarrSeenAt ?? 0, pkarrSeenAt([message]));
    // An edit that came before its message is shown now, and confirmed: the contact's, or a member's (its author's only).
    const early = message.sender === "peer" && message.id.startsWith("peer_") ? this.editBuffer.take(message.linkId, message.id.slice(5)) : undefined;
    if (early) {
      await this.applyPeerEdit(message.linkId, message, early);
      if (!kept()) return false;
      live?.link?.confirmEdit(early.id, early.e);
    }
    const memberEdit = await this.node.groupEdits.stored(message);
    // The sound and the notice go by the row as it stands with that edit: one that took my mention out rings no mention
    // through a muted group's exception, and one that put it in is no new mention, as it sets no "@" (`GroupEdits.apply`).
    const heard = early || memberEdit ? await this.node.storage.getMessage(chat, id) : undefined;
    if (!kept()) return false;
    if (message.sender === "peer") this.node.messageFeedback("message", heard ?? message, newest);
    await this.node.messagesChanged(message.linkId, [message.id]);
    if (!kept()) return false;
    // A chat's message changes that chat's view only; a group's, that group's.
    this.node.historyChanged(message.linkId);
    // Reactions that came before it are shown now.
    await this.reactions.stored(message);
    await this.node.escrowOps.onStoredMessage(message).catch(() => {});
    return true;
  }


  /**
   * Writes a new message's row while `kept` says its chat is still the one its store began for, checked right before
   * the write and again once it is done: a chat deleted while the row was being written loses it again, as the
   * chat's other rows went (`db.deleteLink`). False when it was there already, or its chat went.
   */
  async addRowWhile(message: StoredMessage, kept: () => boolean): Promise<boolean> {
    if (!kept()) return false;
    if (!(await this.node.storage.addMessage(message))) return false;
    if (kept()) return true;
    await this.node.storage.deleteMessage(message.linkId, message.id).catch(() => {});
    return false;
  }
  getMessages(linkId: string): Promise<StoredMessage[]> { return node_getMessages(this.node, linkId); }
  fileMessages(linkId: string): Promise<StoredMessage[]> { return node_fileMessages(this.node, linkId); }
  searchMessages(params: Parameters<typeof node_searchMessages>[1]): Promise<MessageSearchPage> { return node_searchMessages(this.node, params); }
  getMessage(linkId: string, id: string): Promise<StoredMessage | undefined> { return node_getMessage(this.node, linkId, id); }
  messagesByWireId(linkId: string, wireId: string): Promise<StoredMessage[]> { return node_messagesByWireId(this.node, linkId, wireId); }
  pagePlace(linkId: string, bound: string | number, side: "before" | "after") { return node_pagePlace(this.node, linkId, bound, side); }
  storedPage(asked: Parameters<typeof node_storedPage>[1]): Promise<MessagePage> { return node_storedPage(this.node, asked); }
  messagePage(asked: Parameters<typeof node_messagePage>[1]): Promise<MessagePage> { return node_messagePage(this.node, asked); }
  statusCardIndex(): Promise<CardIndexRow[]> { return node_statusCardIndex(this.node); }

  /** Resolves once the contacts' card updates still waiting for their pace are shown. */
  stopTimers(): Promise<void> {
    if (this.spareTimer) { clearTimeout(this.spareTimer); this.spareTimer = null; }
    for (const timer of this.reactionTimers.values()) clearTimeout(timer);
    this.reactionTimers.clear();
    for (const timer of this.pinTimers.values()) clearTimeout(timer);
    this.pinTimers.clear();
    for (const timer of [this.idleTimer, this.ownStatusTimer, ...this.peerStatusTimers.values()]) clearTimeout(timer);
    this.peerStatusTimers.clear();
    for (const queue of this.editQueues.values()) queue.stop();
    for (const restore of this.cardRestores.values()) clearTimeout(restore.timer);
    this.cardRestores.clear();
    this.reactions.stop();
    return this.cardEdits.stop();
  }

  stopOutboxes(): Promise<PromiseSettledResult<void>[]> {
    return Promise.allSettled([...this.outboxes.values()].map((outbox) => outbox.stop()));
  }

  waitDeletions(): Promise<PromiseSettledResult<void>[]> {
    return Promise.allSettled([...this.deletionTail.values()]);
  }
}
