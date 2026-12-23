import { GROUP_FILE_LIMITS, formatFileSize, groupFileFallback, readGroupFileMeta } from "@ghostly/core";
import { BUTTON_ID, readForwarded, statusCardText } from "@ghostly/core";
import { typingActivity, type TypingKind, type GroupMention } from "@ghostly/core";
import { COMMUNITY_EDIT_FRAME, MAX_GROUP_NAME_LENGTH, engineError, groupName, parseCommunityEdit } from "@ghostly/core";
import { GROUP_CALL_MODERATION_ACTS, GROUP_CALL_SOURCES, isZ32Key, type GroupCallModerationAct, type GroupCallSource } from "@ghostly/core";
import { COMMUNITY_REACTION_FRAME, GROUP_REACTION_FRAME, REACTION_LIMITS, readReaction, wireReaction, type WireReaction } from "@ghostly/core";
import { COMMUNITY_PIN_FRAME, mayPin, pinIsNewer, pinNumberHolds, readPin, type GroupPinFrame, type WirePin } from "@ghostly/core";
import { presenceSeenAt, GhostLink, identityFromSeedB64, toBase64Url, type NativeTransport } from "@ghostly/core";
import { fileStore } from "../shared/idb";
import { blobDigest, fileBytesOf } from "../shared/fileBytes";
import { storedSize } from "../shared/storedFiles";
import { storedGroupFiles } from "./groupFiles";
import { fetchGroupCallOccupancy, fetchGroupCallToken, groupCallSfu, groupCallStamp, sendGroupCallModeration, type GroupCallModerationResult, type GroupCallOccupancyResult, type GroupCallPass } from "./groupCall";
import type { GroupP2PCallPresence, GroupP2PCallSignal, MessageFile, Settings, StoredLink, StoredMessage } from "../shared/types";
import { withoutFrame } from "../shared/messageChanges";
import { patchRemoval, removalRow, withRemoval } from "./removals";
import { GROUP_BOOT_WINDOW, Groups, otherEndSeen, pinKey, reactionKey } from "./groups";
import { GroupPayments, paymentsMembership } from "./groupPayments";
import { groupReactionsToResend, latestReaction, type ReactionOutcome } from "./reactions";
import { GroupEdits } from "./groupEdits";
import { CommunityPay, groupLinkId, parsePayLink } from "./communityPay";
import { BLOCKED_GROUP_SENDS, type NodeOptions, membershipOf, cardToSend } from "./nodeTypes";
import type { GhostlyNode } from "./node";
export interface GroupCallNodeHost {
  groups: Pick<Groups, "callMember">;
  options?: Pick<NodeOptions, "groupCallFetch" | "groupCallLoopback">;
  settings?: Pick<Settings, "nick" | "shareProfile">;
}

export async function runGroupCallToken(host: GroupCallNodeHost, { groupId }: { groupId: string }): Promise<GroupCallPass> {
  const me = typeof groupId === "string" ? host.groups.callMember(groupId) : undefined;
  if (!me) throw engineError("groupCallNotMember");
  const sfu = groupCallSfu(me.meta);
  if (!sfu) throw engineError("groupNoCall");
  const name = host.settings?.shareProfile === false ? undefined : host.settings?.nick;
  return fetchGroupCallToken({
    sfu, g: groupId, k: me.key, seed: identityFromSeedB64(me.seedB64).seed, name,
    fetch: (...request) => (host.options?.groupCallFetch ?? globalThis.fetch)(...request),
    loopback: host.options?.groupCallLoopback === true,
  });
}

export async function runGroupCallModerate(
  host: GroupCallNodeHost,
  { groupId, act, target, src }: { groupId: string; act: GroupCallModerationAct; target?: string; src?: GroupCallSource[] },
): Promise<GroupCallModerationResult> {
  if (!(GROUP_CALL_MODERATION_ACTS as readonly unknown[]).includes(act)) throw new Error(`act must be one of ${GROUP_CALL_MODERATION_ACTS.join(", ")}`);
  const me = typeof groupId === "string" ? host.groups.callMember(groupId) : undefined;
  if (act !== "state" && (!isZ32Key(target) || target === me?.key)) throw new Error("target must be the key of another member");
  const takesSources = act === "mute" || act === "allow";
  if (takesSources && (!Array.isArray(src) || !src.length || !src.every((s) => (GROUP_CALL_SOURCES as readonly unknown[]).includes(s))))
    throw new Error(`src must list one or more of ${GROUP_CALL_SOURCES.join(", ")}`);
  if (!me?.isAdmin) return { ok: false, code: "not_admin" };
  const sfu = groupCallSfu(me.meta);
  if (!sfu) return { ok: false, code: "unsupported" };
  return sendGroupCallModeration({
    sfu, g: groupId, seed: identityFromSeedB64(me.seedB64).seed, act,
    target: act === "state" ? "" : target, src: takesSources ? src : [],
    fetch: (...request) => (host.options?.groupCallFetch ?? globalThis.fetch)(...request),
  });
}

export class GroupOps {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
    this.groups = this.makeGroups();
  }
  readonly groups: Groups;

  makeGroups(): Groups {
    return new Groups({
    sendOnLink: (linkId, frame) => {
      const live = this.node.links.get(linkId);
      if (!live?.link) throw new Error("You are offline");
      // An edge to someone out of the roster carries the commits up to the one that took them out, and nothing else.
      const { group, groupPeer, groupEntry } = live.stored;
      if (group && groupPeer && !groupEntry && !this.groups.edgeAllows(group, groupPeer, frame)) return;
      if (BLOCKED_GROUP_SENDS.has((frame as { t?: unknown }).t as string) && this.node.deviceOps.blockedChat(live.stored)) return;
      live.link.sendGroupFrame(frame);
    },
    linkReady: (linkId, version = 1) => !!this.node.links.get(linkId)?.link?.supportsGroupVersion(version),
    linkHandled: linkId => this.node.links.get(linkId)?.link?.handled?.() ?? Promise.resolve(false),
    linkWaiting: linkId => this.node.links.get(linkId)?.link?.framesWaiting() ?? 0,
    linkOpen: linkId => !!this.node.links.get(linkId)?.link?.isDataLinkOpen,
    loaded: async (groupId, history, partial) => {
      const chat = `group:${groupId}`;
      const group = this.groups.record(groupId);
      if (group?.unresolvedQuotesOverflowed) this.node.chatOps.quotesOverflowed.add(chat);
      const wasOverflowed = this.node.chatOps.quotesOverflowed.has(chat);
      this.node.chatOps.hydrateUnresolvedQuotes(chat, group?.unresolvedQuotes);
      for (const m of history) this.node.chatOps.trackUnresolvedQuote(m);
      if (!wasOverflowed && this.node.chatOps.quotesOverflowed.has(chat)) this.node.chatOps.persistUnresolvedQuotes(chat);
      if (!partial || group?.quotesIndexed) this.node.quotesIndexed.add(chat);
      const paged = partial ? latestReaction(history) : this.node.chatOps.noteFromHistory(chat, history);
      // The newest messages read may not hold the reaction the chat list showed, to an older message: its row is read alone.
      const note = (partial ? await this.node.chatOps.keptNote(chat, group?.reactionShown, paged) : undefined) ?? paged;
      if (note) {
        this.node.reactionNotes.set(chat, note);
        this.node.reactionNotesWhole.delete(chat);
      }
    },
    myNick: () => this.node.sharedNick,
    // A copy started from older state sends above the copy it replaced, and manages no group until told to (WISP 06).
    seqFloor: () => this.node.deviceOps.counterFloor,
    adminWork: (groupId) => !this.node.limitedMode && !this.node.deviceOps.groupAdminOff.has(groupId),
    // And only behind a good turn read under 60 seconds old: two active devices would fork the group (WISP 06).
    adminTurn: (_groupId, options) => this.node.deviceOps.confirmTurn({ within: options?.wait === false ? 0 : (this.node.constructor as typeof GhostlyNode).TURN_CONFIRM_WAIT_MS }),
    // An app with no WebRTC (the Linux Desktop) reaches members over native listeners, a few of them
    // (`groupNativeSlots`): it does not offer to be a private group's hub, which keeps an edge with everyone.
    autoJoins: linkId => !!this.node.options.autoJoins?.(linkId),
    staysOnline: () => this.node.options.staysOnline ?? (this.node.options.platform === "desktop" && typeof RTCPeerConnection !== "undefined"),
    peerRoom: groupId => {
      // With no WebRTC, a group's links are native ones, and all the groups together hold what the transport with
      // most listeners free of 1:1 chats gives them (`groupNativeRoom`): a link needs one.
      const native = Object.keys(this.node.nativeFactories) as NativeTransport[];
      if (!this.node["contactRtc"]() && native.length) {
        let held = 0;
        for (const live of this.node.links.values()) if (live.stored.group && live.stored.group !== groupId && live.link) held++;
        return Math.max(0, Math.max(...native.map(key => this.node.transportOps.groupNativeRoom(key))) - held);
      }
      const budget = this.node.options.peerBudget;
      if (budget === undefined) return undefined;
      // Every other group's edges and entry sessions that run, one connection each, and the 1:1 chats' on WebRTC: a
      // call finds room only in what is left, so chats count in full here, not in the room kept for calls.
      let held = this.node.transportOps.openChatPeers();
      for (const live of this.node.links.values()) if (live.stored.group && live.stored.group !== groupId && live.link) held++;
      return budget - held;
    },
    contactName: linkId => { const stored = this.node.links.get(linkId)?.stored; return stored?.label || stored?.peerNick || undefined; },
    chatBlocked: linkId => this.node.deviceOps.blockedChat(this.node.links.get(linkId)?.stored),
    edges: groupId => this.groupEdges(groupId),
    entries: groupId => {
      const entries = new Map<string, string>();
      for (const live of this.node.links.ofGroup(groupId)) if (live.stored.groupPeer && live.stored.groupEntry) entries.set(live.stored.groupPeer, live.stored.id);
      return entries;
    },
    openEntry: (link, role, seedB64, peer) => this.node.openEntry(link, role, seedB64, peer),
    linkSeen: linkId => { const live = this.node.links.get(linkId); return otherEndSeen(live?.presence, live?.dataLink); },
    // Its packet is newer than the moment the edge was last up (when this device first read it, so both times are this clock's).
    linkBack: linkId => { const live = this.node.links.get(linkId); return !!live?.lastSyncAt && !!live.presence?.online && presenceSeenAt(live.presence) > live.lastSyncAt; },
    publish: (identity, records, background, door, back) => this.node.groupTransport.publish(identity, records, { background, door, back }),
    resolve: async (pubKeyZ32, background, door, back, bell) => (await this.node.groupTransport.resolve(pubKeyZ32, { background, door, back, bell }))?.records ?? null,
    readHeldBackFor: pubKeyZ32 => this.node.groupTransport.readHeldBackFor?.(pubKeyZ32),
    expectPeer: linkId => this.node.links.get(linkId)?.link?.expectPeer(),
    signalIn: (linkId, payload, direct) => !!this.node.links.get(linkId)?.carried?.accept(payload, direct),
    edgeSignal: linkId => this.node.links.get(linkId)?.carried?.latest() ?? null,
    openEdge: (state, peer, expectPeer) => this.node.openEdge(state, peer, expectPeer),
    closeEdge: linkId => this.node.closeGroupLink(linkId),
    entryDone: linkId => {
      const live = this.node.links.get(linkId);
      if (!live?.stored.groupEntry) return;
      if (live.dataLink === "open") live.entryDone = true;
      else void this.node.closeGroupLink(linkId).catch(() => {});
    },
    edgeNick: linkId => this.node.links.get(linkId)?.presence.nick || undefined,
    storeMessage: (message, live, place) => this.node.storeNewMessage(message, live, place),
    notSent: async (linkId, ids, error) => {
      const changed = await this.node.storage.patchMessages(linkId, ids, stored => stored.sender === "me" && !stored.delivery ? { delivery: "failed", deliveryError: error } : null);
      if (changed.length) await this.node.messagesChanged(linkId, changed.map(m => m.id));
    },
    isEscrowProtocol: (linkId, id) => this.node.escrowOps.isAcceptedProtocolMessage(linkId, id),
    completeMessage: message => this.node.completeGroupMessage(message),
    // A row of its own, small: written with no disk sync of its own (the frame is a copy others hold too).
    forgetFrame: async (linkId, id) => { await this.node.storage.patchMessage(linkId, id, stored => stored.frame ? { frame: undefined } : null, true); },
    keepFrame: async (linkId, id, frame) => { await this.node.storage.patchMessage(linkId, id, () => ({ frame }), true); },
    placeAgain: (linkId, ids) => this.node.placeAgain(linkId, ids),
    placeAbove: (linkId, id) => this.node.placeAbove(linkId, id),
    membersChanged: groupId => this.node.groupMembersChanged(groupId),
    historyGone: groupId => this.node.groupHistoryGone(groupId),
    emit: (delayMs, groupId) => groupId === undefined ? this.node.stateSnapshot.allGroupsChanged(delayMs) : this.node.groupChanged(groupId, delayMs),
    // A group file's progress is no chat's nor group's, as a 1:1 file's (`fileProgress`): every view stays as it was.
    transfersChanged: (delayMs = 50) => this.node.scheduleState(delayMs),
    communityApp: (groupId, sender, frame, admin) => frame.t === COMMUNITY_REACTION_FRAME ? this.receiveGroupReaction(groupId, sender, frame).then(() => {})
      : frame.t === COMMUNITY_EDIT_FRAME ? this.receiveCommunityEdit(groupId, sender, frame)
      : frame.t === COMMUNITY_PIN_FRAME ? this.receiveGroupPin(groupId, sender, readPin(frame), undefined, admin)
      : this.communityPay.receiveApp(groupId, sender, frame),
    groupEdit: async (groupId, { sender, ...edit }) => { await this.groupEdits.receive(groupId, sender, edit); },
    groupReaction: (groupId, member, reaction) => this.receiveGroupReaction(groupId, member, reaction),
    groupReactionWaits: (groupId, member, reaction) => this.node.reactions.waits(`group:${groupId}`, member, reaction),
    groupPin: (groupId, from, { member, pin, frame }) => this.receiveGroupPin(groupId, member, pin, { from, frame }),
    // A private group's call (WISP 603): its signals to the page in the call, and its candidates as Hide my IP lets them out.
    groupCallSignal: (groupId, signal) => this.node.events.onGroupP2PCallSignal?.(groupId, signal),
    relayOnly: () => this.node.settings.relayOnly === true,
    // My edits a member has not heard, to its edge that opened: a private group has no catch-up for them. The group's pin too.
    edgeUp: (groupId, peer) => { void this.groupEdits.resend(groupId, peer).catch(() => {}); this.sendGroupPinFrame(groupId, peer); },
    communityPair: (groupId, sender, payload) => this.communityPay.receivePair(groupId, sender, payload),
    // Files in groups (WISP 503): kept where a chat's are, their bytes over the edges' files/3 (as binary with files/4).
    groupFiles: {
      store: storedGroupFiles,
      transfers: this.node.transfers,
      brief: id => this.node.brief(id),
      settings: () => ({ autoDownloads: this.node.settings.autoDownloads !== false, serveFiles: this.node.settings.serveFiles !== false }),
      sendFiles: (linkId, frame) => this.node.links.get(linkId)?.link?.sendFilesFrame(frame) ?? false,
      sendData: (linkId, id, offset, data) => this.node.links.get(linkId)?.link?.sendFileData(id, offset, data) ?? false,
      writable: linkId => this.node.links.get(linkId)?.link?.filesWritable(),
      chatsComing: (room: number): number => this.node.fileDesk.chatsComing(room),
      comingChanged: () => this.node.fileDesk.comingChanged(),
    },
  }, this.node.storage);
  }


  /**
   * Payments in community groups (WISP 903 · Group Community § Payments): the desk pays and requests over a link
   * per member that sends through the group, sealed to that member; the group request goes to everyone at once.
   */
  readonly communityPay: CommunityPay = new CommunityPay({
    membership: groupId => this.groups.isCommunityGroup(groupId) ? this.node.membership(groupId) : undefined,
    sendApp: (groupId, frame) => this.groups.sendCommunityApp(groupId, frame),
    sendPair: (groupId, to, payload) => this.groups.sendCommunityPair(groupId, to, payload),
    enabled: () => ({}),
    onPaymentRequest: (linkId, request) => this.node.desk.onPaymentRequest(linkId, request),
    onPaymentAsk: (linkId, ask) => this.node.desk.onPaymentAsk(linkId, ask),
    onPayment: (linkId, payment) => this.node.desk.onPayment(linkId, payment),
    onPaymentResult: (linkId, result) => this.node.desk.onPaymentResult(linkId, result),
    onNote: (groupId, author, frame) => this.groupPayments.receive(groupId, author, frame),
    emit: (groupId) => groupId ? this.node.groupChanged(groupId) : this.node.stateSnapshot.allGroupsChanged(),
  });


  /**
   * Edits in groups (WISP 902 § Edits): mine said to the group at the pace allowed, the members' on their messages.
   * Never a new message: no sound, no unread.
   */
  readonly groupEdits = new GroupEdits({
    // My removals on their way read as rows of mine with the removal as their edit (`engine/removals.ts`).
    messages: async chat => [...await this.node.storage.getMessages(chat), ...this.groupRemovalRows(chat)],
    history: async chat => [...await this.edgeOpenRows(chat), ...this.groupRemovalRows(chat)],
    // A removal of mine first: its row is gone from the store, and a flush reads each one that waits, every time.
    message: async (chat, id) => this.groupRemovalRow(chat, id) ?? await this.node.storage.getMessage(chat, id),
    patch: async (chat, id, change) => {
      const groupId = chat.slice("group:".length), patched = patchRemoval(this.groups.removals(groupId), id, change, chat);
      if (!patched) {
        const updated = await this.node.storage.patchMessage(chat, id, change);
        if (updated?.sender === "peer") {
          if (updated.card?.kind === "escrow") {
            void this.node.escrowOps.onPeerCardObserved(updated, updated.card).catch(() => {});
          }
          if (typeof updated.text === "string" && updated.text.includes("```pls-escrow-card")) {
            void this.node.escrowOps.onPeerTextCardEdited(updated).catch(() => {});
          }
        }
        return updated;
      }
      const before = this.groups.removalsPending(groupId);
      await this.groups.setRemovals(groupId, patched.list);
      // Said to the group, and taken: its view's count of removals on their way goes down (`GroupView.removalsPending`).
      if (this.groups.removalsPending(groupId) !== before) this.node.groupChanged(groupId);
      return patched.row;
    },
    changed: (chat, id) => this.node.messagesChanged(chat, [id]),
    membership: groupId => {
      const view = this.groups.view(groupId), membership = membershipOf(view);
      return membership && { ...membership, community: this.groups.isCommunityGroup(groupId), admin: !!view?.isAdmin };
    },
    // Removed, say: an edit or a removal is refused with the reason the group shows, as a reaction or a pin is.
    notMember: groupId => this.groups.view(groupId)?.statusReason,
    mentionsEveryone: (groupId, messageId) => this.groups.editMentionsEveryone(groupId, messageId),
    send: (groupId, edit, to) => this.groups.sendEdit(groupId, edit, to),
    keptPending: groupId => this.groups.pendingEdits(groupId),
    newest: async chat => [...(await this.node.storage.getMessagePage(chat, { limit: GROUP_BOOT_WINDOW })).messages, ...this.groupRemovalRows(chat)],
    keepPending: (groupId, ids) => this.groups.keepPendingEdits(groupId, ids),
    remove: (chat, id) => this.node.forgetGroupMessage(chat, id),
    removeMine: async (chat, message, removal) => {
      const groupId = chat.slice("group:".length);
      // Not reached until an edge takes it (`Groups.frameTaken`): said with nobody online, it is still counted.
      await this.groups.setRemovals(groupId, withRemoval(this.groups.removals(groupId), { ...removal, reached: false }));
      await this.node.forgetGroupMessage(chat, message.id, message);
    },
    // The group's "@" in the list as it is without the mention, as a removal's (`forgetGroupMessage`): the row stays.
    unmentioned: async (chat, row) => {
      const groupId = chat.slice("group:".length);
      await this.groups.unmark(groupId, row, true);
      this.node.groupChanged(groupId);
    },
    edge: (groupId, member) => {
      const link = this.node.links.get(this.memberEdges(groupId).get(member) ?? "")?.link;
      return link?.supportsGroupVersion(1) ? link : undefined;
    },
  });


  /**
   * A group's message deleted for everyone, by its author or by me: gone from this device with its file, and noted so a
   * copy that comes again (a catch-up, a member handing it on) is not stored. The replies here that quote it lose its line.
   */
  async forgetGroupMessage(chat: string, id: string, row?: StoredMessage): Promise<void> {
    const groupId = chat.slice("group:".length);
    // The group's unread, "@" and place in the list as they were without it: read only for a message
    // that moved one of them (`Groups.movedMarks`), as removals go at the pace of edits.
    const moved = row ?? (this.groups.movedMarks(groupId, id) ? await this.node.storage.getMessage(chat, id) : undefined);
    await this.groups.removed(groupId, id);
    await this.node.storage.deleteMessage(chat, id);
    this.node.chatOps.forgetCardPresses(chat, id);
    if (this.node.chatOps.deleteUnresolvedQuoteId(chat, id)) this.node.chatOps.persistUnresolvedQuotes(chat);
    // A payment line of mine (`<link>:me_<time>`, `storeNewMessage`): ecash not taken yet is offered back elsewhere.
    if (id.includes(":me_")) this.node.walletOps.awaitingSoon();
    if (moved) await this.groups.unmark(groupId, moved);
    // Its quotes cost no read of the group each (`QuoteSweeps`): a member can post and remove at the pace of edits.
    this.node.quoteSweeps.add(chat, id, id);
    await this.node.messagesChanged(chat, [id]);
    // Its group's view alone is built again (its last message, its marks, its pin): a removal built every chat's and group's.
    this.node.groupChanged(groupId);
  }


  groupRemovalRows(chat: string): StoredMessage[] {
    return this.groups.removals(chat.slice("group:".length)).map(r => removalRow(chat, r));
  }


  /** The row of one removal of mine in a group, by the message's id: none when it is not one. */
  groupRemovalRow(chat: string, id: string): StoredMessage | undefined {
    const removal = this.groups.removals(chat.slice("group:".length)).find(r => r.id === id);
    return removal && removalRow(chat, removal);
  }


  /** A community member's edit, signed by them: of their own message, and only while they are a member. */
  async receiveCommunityEdit(groupId: string, sender: string, frame: Record<string, unknown>): Promise<void> {
    const edit = parseCommunityEdit(frame, sender);
    if (edit) await this.groupEdits.receive(groupId, sender, edit);
  }


  /** My key in an active group, and who is in it. */
  membership(groupId: string): { me: string; members: ReadonlySet<string> } | undefined {
    return membershipOf(this.groups.view(groupId));
  }


  /** The link payments with `linkId` go over: a chat's or an edge's, or a community member's through the group. */
  paymentLink(linkId: string) { return this.outsideEdge(linkId) ? null : this.node.links.get(linkId)?.link ?? this.communityPay.link(linkId); }


  /**
   * Payments in groups (WISP 902 § Payments): the money goes over the edge to one member through the desk, like a
   * chat's; what the group sees of it goes to every member as a `group-pay` note.
   */
  readonly groupPayments = new GroupPayments({
    payments: () => Object.values(this.node.desk.views()),
    edgeOf: linkId => {
      const stored = this.node.links.get(linkId)?.stored, pay = parsePayLink(linkId);
      if (pay?.member) return { groupId: pay.groupId, member: pay.member };
      return stored?.group && stored.groupPeer && !stored.groupEntry ? { groupId: stored.group, member: stored.groupPeer } : undefined;
    },
    // In a community, notes go to everyone at once, through the group.
    edges: groupId => this.groups.isCommunityGroup(groupId) ? new Map([["*", groupLinkId(groupId)]]) : this.memberEdges(groupId),
    membership: groupId => paymentsMembership(this.groups.view(groupId)),
    send: (linkId, frame) => {
      const pay = parsePayLink(linkId);
      if (pay) { void this.groups.sendCommunityApp(pay.groupId, frame as Record<string, unknown>).catch(() => {}); return; }
      const link = this.node.links.get(linkId)?.link;
      if (!link) throw new Error("You are offline");
      link.sendGroupFrame(frame);
    },
    // Read first when an edge opens, as my reactions there are: one read of the whole history for both.
    messages: groupId => this.edgeOpenHistory(`group:${groupId}`),
    putMessage: async message => {
      // A note is written again as its payment moves on: it keeps the place it took when it first came here, and a
      // member's takes that place as any received row does, never the time the member's clock said.
      const kept = await this.node.storage.getMessage(message.linkId, message.id);
      await this.node.storage.putMessage(kept ? { ...message, timestamp: kept.timestamp, ...(kept.sentAt !== undefined && { sentAt: kept.sentAt }) } : this.node.placed(message));
      await this.node.messagesChanged(message.linkId, [message.id]);
      this.node.historyChanged(message.linkId);
    },
    federationNetwork: federation => this.node.fedimintOf(federation)?.federation(federation)?.network,
  });


  /**
   * Member key → edge link id, for the edges of a group that exist (open or not), whoever is at the other end: an edge
   * outlives its member's place in the roster for a moment, or for as long as it is kept to tell it (`StoredGroup.farewells`).
   * For the group engine alone, which opens and closes them. Whatever is said to the group goes over `memberEdges`.
   */
  groupEdges(groupId: string): Map<string, string> {
    const edges = new Map<string, string>();
    for (const live of this.node.links.ofGroup(groupId)) if (live.stored.groupPeer && !live.stored.groupEntry) edges.set(live.stored.groupPeer, live.stored.id);
    return edges;
  }


  /** The edges of a private group to its members as the roster has them now: the only ones the group's traffic goes over. */
  memberEdges(groupId: string): Map<string, string> {
    const edges = this.groupEdges(groupId);
    for (const key of [...edges.keys()]) if (!this.groups.inRoster(groupId, key)) edges.delete(key);
    return edges;
  }


  /** An edge of a private group to someone its roster no longer has: it says no name and no picture of mine. */
  quietEdge(stored: StoredLink | undefined): boolean {
    return !!stored && this.node.deviceOps.meshEdge(stored) && this.groups.outsider(stored.group!, stored.groupPeer!);
  }

  /** Edges that said no name while their other end was out of the roster: the name is said again once it is back in. */
  readonly quietEdges = new Set<string>();

  /** A group's roster changed: an edge kept to someone now out of it (closed, waiting for them) stops carrying my name. */
  quietOutsideEdges(groupId: string): void {
    for (const live of this.node.links.ofGroup(groupId)) {
      if (!live.link || !this.node.deviceOps.meshEdge(live.stored)) continue;
      const id = live.stored.id;
      if (this.quietEdge(live.stored)) {
        // One still open closes in a moment (its last commit is on its way): nothing more is said on it, not even this.
        if (!this.quietEdges.has(id) && !live.link.isDataLinkOpen) { this.quietEdges.add(id); live.link.setNick(undefined); }
      } else if (this.quietEdges.delete(id)) live.link.setNick(this.node.sharedNick);
    }
  }


  /** An edge of a private group whose other end is not in its roster: nothing of the group goes over it but what the group engine says. */
  outsideEdge(linkId: string): boolean {
    const stored = this.node.links.get(linkId)?.stored;
    return !!stored && this.node.deviceOps.meshEdge(stored) && !this.groups.inRoster(stored.group!, stored.groupPeer!);
  }


  /** The payment composer opened on a member of a community: ask what they take, if they did not say lately. */
  async groupPaymentHello({ groupId, member }: { groupId: string; member: string }): Promise<void> {
    if (!this.groups.isCommunityGroup(groupId) || !this.node.membership(groupId)?.members.has(member)) return;
    await this.communityPay.hello(groupId, member).catch(() => {});
  }


  // -- private groups --------------------------------------------------------

  async createGroup({ name, profile }: { name: string; profile?: "community" | "mesh" }): Promise<{ groupId: string }> {
    if (typeof name !== "string" || !name.trim()) throw new Error("Give the group a name");
    // The name a rename would give it (`groupName`): one line, a new line read as a space, 64 characters at most. It
    // was cut at 48 code units without a word (through an emoji, at times), and its lines were joined with nothing between.
    const clean = groupName(name);
    if (!clean) throw new Error(`A group's name is 1 to ${MAX_GROUP_NAME_LENGTH} characters on one line`);
    const groupId = await this.groups.create(clean, profile === "mesh" ? "mesh" : "community");
    this.node.deviceOps.companion.onScopeAdded(`group:${groupId}`);
    return { groupId };
  }

  inviteToGroup({ groupId, linkId }: { groupId: string; linkId: string }): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile || live.stored.group) throw new Error("Invite a paired contact");
    // Its accept never comes in (`BLOCKED_GROUP_FRAMES`): the invitation would hold one of the group's places for nothing,
    // and tell the contact the group's name and size.
    if (this.node.deviceOps.blockedChat(live.stored)) throw engineError("groupContactBlocked");
    // A chat stopped on a key change: nothing goes to that contact until the person acts, an invitation neither.
    const stop = this.node.chatOps.chatStopped(live);
    if (stop) throw new Error(stop);
    return this.groups.invite(groupId, linkId);
  }

  /** Offline, every chat's link is down: said as this app's state, not as the inviter's (who may well be online). */
  async acceptGroupInvitation({ groupId }: { groupId: string }): Promise<void> {
    // An invitation kept from before its contact was blocked: my accept is not sent there (`BLOCKED_GROUP_SENDS`), nor
    // its welcome taken, so it would wait on "Joining…" for nothing. Decline still clears it.
    const invitation = this.groups.record(groupId)?.invitation;
    if (invitation && !invitation.entry && !invitation.takenBack && this.node.deviceOps.blockedChat(this.node.links.get(invitation.linkId)?.stored)) throw engineError("groupInviterBlocked");
    if (!this.node.networkOn) throw new Error("Go online to join a group");
    await this.groups.accept(groupId);
    this.node.deviceOps.companion.onScopeAdded(`group:${groupId}`);
  }

  declineGroupInvitation({ groupId }: { groupId: string }): Promise<void> { return this.groups.decline(groupId); }

  keepGroup({ groupId }: { groupId: string }): Promise<void> { return this.groups.keepGroup(groupId); }

  switchGroup({ groupId, to }: { groupId: string; to: string }): Promise<void> {
    if (typeof to !== "string") throw new Error("No other group under this id");
    return this.groups.switchGroup(groupId, to);
  }

  async enableGroupLink({ groupId, reset }: { groupId: string; reset?: boolean }): Promise<{ link: string }> { return { link: await this.groups.enableLink(groupId, reset === true) }; }

  disableGroupLink({ groupId }: { groupId: string }): Promise<void> { return this.groups.disableLink(groupId); }

  /**
   * How many edges took the community's new link (or the link turned off) made here in this run, or null when none was
   * made (or the group is private): what `group link --reset` and `--off` wait for.
   */
  groupLinkTaken({ groupId }: { groupId: string }): number | null { return this.groups.linkTaken(groupId); }

  async joinGroupByLink({ link }: { link: string }): Promise<{ groupId: string }> {
    if (typeof link !== "string") throw new Error("This is not a link to a group");
    if (!this.node.networkOn) throw new Error("Go online to join a group");
    const groupId = await this.groups.joinByLink(link);
    this.node.deviceOps.companion.onScopeAdded(`group:${groupId}`);
    return { groupId };
  }

  async sendGroupMessage({ groupId, text: given, mentions, replyTo, card: raw, button }: { groupId: string; text: string; mentions?: GroupMention[]; replyTo?: string; card?: unknown; button?: string }): Promise<{ error: string | null; messageId?: string; refused?: boolean }> {
    // A bot's status card (WISP 405 · Status Cards), its fallback text written from it unless one is given.
    const card = raw === undefined ? undefined : cardToSend(raw);
    if (typeof card === "string") return { error: card };
    const text = card && !(typeof given === "string" && given.trim()) ? statusCardText(card) : given;
    if (typeof text !== "string") return { error: "Nothing to send" };
    // A reply names a message of this group, by its author's member key (WISP 902 § Replies).
    const reply = replyTo === undefined ? undefined : await this.node.replyFor(`group:${groupId}`, replyTo);
    if (typeof reply === "string") return { error: reply };
    const named = Array.isArray(mentions) ? mentions : [];
    if (button !== undefined && !(typeof button === "string" && BUTTON_ID.test(button) && reply)) return { error: "No such button" };
    const wireReply = reply && { i: reply.id, s: reply.snippet, f: reply.member!, ...(button !== undefined && { b: button }) };
    const sent = card ? await this.groups.send(groupId, text, named, wireReply, undefined, card) : await this.groups.send(groupId, text, named, wireReply);
    // Members it names whose apps are closed are woken (WISP 902 · Group Mesh § Wake-up push).
    if (!sent.error) this.node.deviceOps.wakeMentioned(groupId, text, named);
    return sent;
  }

  /**
   * Announces a file or voice message in a group (WISP 503 · Group Files): its bytes are in the files store under
   * `file.id` (`group-<group>-out-…`), put there by the caller as a chat's file is (`sendFile`). The message carries its
   * description and the SHA-256 of those bytes; its text is `caption`, or the line apps from before show. This device
   * is its first holder: members fetch it from here, then from each other.
   */
  async sendGroupFile({ groupId, file, caption, replyTo, forwarded: hops }: { groupId: string; file: MessageFile; caption?: string; replyTo?: string; forwarded?: number }): Promise<{ error: string | null; messageId?: string; refused?: boolean }> {
    if (typeof groupId !== "string" || !file || typeof file.id !== "string" || !file.id.startsWith(`group-${groupId}-out-`)) return { error: "Invalid file id", refused: true };
    if (file.size > GROUP_FILE_LIMITS.maxBytes) return { error: `A group takes files of up to ${formatFileSize(GROUP_FILE_LIMITS.maxBytes)}`, refused: true };
    const stored = await fileStore.get(file.id);
    if (!stored?.metadata || stored.linkId !== `group:${groupId}` || stored.direction !== "out") return { error: "The file is gone", refused: true };
    if (storedSize(stored) !== file.size) return { error: "The file is not all here", refused: true };
    // The digest the caller wrote down when it copied the bytes in, or read back now.
    const digest = stored.digest ?? (stored.blob ? await blobDigest(stored.blob) : await (await fileBytesOf(stored.bytes!))!.digest(file.id));
    if (!stored.digest) await fileStore.patch(file.id, { digest });
    const meta = readGroupFileMeta({ name: file.name, mime: file.mime, size: file.size, d: digest, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) });
    if (!meta) return { error: "That file cannot go to a group", refused: true };
    if (file.voice && !meta.voice) return { error: "That recording cannot be sent as a voice message", refused: true };
    const reply = replyTo === undefined ? undefined : await this.node.replyFor(`group:${groupId}`, replyTo);
    if (typeof reply === "string") return { error: reply };
    const text = typeof caption === "string" && caption.trim() ? caption : groupFileFallback(meta);
    return this.groups.sendFile(groupId, text, meta, file.id, reply && { i: reply.id, s: reply.snippet, f: reply.member! }, readForwarded(hops));
  }

  /**
   * Whether `sendGroupFile` would take a file of mine for the group now, asked before its bytes are copied in: the
   * error it would answer for the group's pace of files or for not being in it, or null. Not a promise: it may still
   * refuse (the minute's files can fill in between).
   */
  groupFileCheck({ groupId }: { groupId: string }): { error: string | null; refused?: boolean } {
    if (typeof groupId !== "string") return { error: "No such group", refused: true };
    return this.groups.fileCheck(groupId);
  }

  async groupMessages({ groupId }: { groupId: string }): Promise<StoredMessage[]> { return (await this.groups.messages(groupId)).map(withoutFrame); }

  /**
   * How many edges took my message (or its edit number `edit`, or my reaction numbered `reaction`, as `react` gave it,
   * or my pin numbered `pin`, as `pinMessage` gave it) so far: what `group send`, `group react` and `pin --wait sent` wait for.
   */
  groupTaken({ groupId, messageId, edit, reaction, pin }: { groupId: string; messageId: string; edit?: number; reaction?: number; pin?: number }): number {
    return this.groups.taken(groupId, messageId, edit, reaction, pin);
  }
  /** How many edges took my newest change of a private group (`meta`: its name, as `renameGroup` said it): what a one-shot `group rename` waits for. */
  groupChangeTaken({ groupId, change }: { groupId: string; change: "meta" }): number { return this.groups.changeTaken(groupId, change); }


  /**
   * A group reaction goes to every member: over each edge in a private group, through the group in a community. Each
   * edge that takes it counts for `groupTaken` (`reactionKey`), as a message does.
   */
  async sendGroupReaction(groupId: string, reaction: WireReaction): Promise<{ error: string | null }> {
    if (this.groups.isCommunityGroup(groupId)) {
      try { await this.groups.sendCommunityApp(groupId, { t: COMMUNITY_REACTION_FRAME, ...wireReaction(reaction) }, reactionKey(reaction.n)); return { error: null }; }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
    }
    // Signed, so that hubs pass it on to members I have no edge with (older apps read the wire fields only).
    const frame = { t: GROUP_REACTION_FRAME, g: groupId, ...wireReaction(reaction), ...this.groups.signReaction(groupId, wireReaction(reaction)) };
    // An edge that is down hears it when it opens (`resendGroupReactions`).
    for (const edge of this.memberEdges(groupId).values()) this.sayGroupReaction(groupId, this.node.links.get(edge)?.link, frame);
    return { error: null };
  }


  /** My reaction frame on one edge of a private group: whether the edge took it (counted for `groupTaken`). */
  sayGroupReaction(groupId: string, link: GhostLink | null | undefined, frame: WireReaction & { t: string; g: string }): boolean {
    if (!link) return false;
    try { link.sendGroupFrame(frame); } catch { return false; }
    this.groups.noteTaken(groupId, reactionKey(frame.n));
    return true;
  }


  /**
   * A group's whole history, for what an edge that opens hears again: the edges that open together, a member back in a
   * group of 8 opening 7, read it once, not twice each (`EdgeOpenRows.history`).
   */
  edgeOpenHistory(chat: string): Promise<StoredMessage[]> { return this.node.edgeOpenRows.history(chat); }


  /**
   * A group's rows an edge that opens hears again from (my latest edits and reactions, my "You joined" lines): taken
   * from one read of its whole history and kept as this device writes its rows (`EdgeOpenRows.rows`). Edges that open
   * one after another read nothing more.
   */
  edgeOpenRows(chat: string): Promise<StoredMessage[]> { return this.node.edgeOpenRows.rows(chat); }


  /**
   * An edge of a private group opened: the member hears my latest reactions again, in case it missed them. The newest
   * `REACTION_LIMITS.send` go now and the rest a window later, while the edge is the same: the member takes 30 a window
   * from me, and 32 at once lost two of them.
   */
  async resendGroupReactions(groupId: string, linkId: string): Promise<void> {
    if (this.outsideEdge(linkId)) return;
    // Newest first: what the member is likeliest to have missed lands before anything else of mine in its window.
    const mine = groupReactionsToResend(await this.edgeOpenRows(`group:${groupId}`), REACTION_LIMITS.pending);
    const link = this.node.links.get(linkId)?.link;
    const say = (batch: WireReaction[]) => {
      for (const reaction of batch) if (!this.sayGroupReaction(groupId, link, { t: GROUP_REACTION_FRAME, g: groupId, ...reaction, ...this.groups.signReaction(groupId, reaction) })) return;
    };
    say(mine.slice(0, REACTION_LIMITS.send));
    // A second past the window, so the first ones have left it on the member's side whatever the edge's delay.
    for (let start = REACTION_LIMITS.send, turn = 1; start < mine.length; start += REACTION_LIMITS.send, turn++) {
      const batch = mine.slice(start, start + REACTION_LIMITS.send);
      setTimeout(() => { if (link && this.node.links.get(linkId)?.link === link) say(batch); }, turn * (REACTION_LIMITS.windowMs + 1_000));
    }
  }


  /**
   * A reaction from a member of a group: over the edge pinned to them or signed and passed on by a hub (private, read by
   * `Groups`), or signed by them (community). What became of it, for `Groups` to count it as taken or not.
   */
  async receiveGroupReaction(groupId: string, member: string, raw: Record<string, unknown> | WireReaction): Promise<ReactionOutcome | undefined> {
    const membership = this.node.membership(groupId);
    if (!membership?.members.has(member) || member === membership.me) return undefined;
    const reaction = readReaction(raw);
    return reaction ? await this.node.reactions.receiveInGroup(`group:${groupId}`, member, reaction) : undefined;
  }


  /**
   * A pin in a group: signed by `member` and passed on over the edge to `via.from` (private), or sealed by them to the
   * group (community). Kept when the rule allows that member and it is newer; a private group's goes on to the
   * other edges, so members with no edge to the pinner get it. `admin`: in a community, whether the member said it as
   * the admin as of the frame's epoch (`CommunitySession.saidAsAdmin`), in place of the admin now: the role may have
   * moved since, and a member away then keeps what the others keep (WISP 903 § Pinned message).
   */
  async receiveGroupPin(groupId: string, member: string, pin: WirePin | null, via?: { from: string; frame: GroupPinFrame }, admin?: boolean): Promise<void> {
    const view = this.groups.view(groupId);
    if (!pin || !view?.myKey || view.status !== "active" || !view.members.some(m => m.key === member)) return;
    if (!(admin !== undefined && view.profile === "community" ? admin : mayPin(view.profile, member, view.members.find(m => m.role === "admin")?.key))) return;
    // One that would not be kept (`setPin`'s rule) reads no row.
    const held = this.groups.pinOf(groupId);
    if (!pinIsNewer(held, pin) && !(via && held?.id === pin.id && held.n === pin.n && !held.sig)) return;
    const kept = await this.node.pinCame(`group:${groupId}`, member === view.myKey ? "me" : member, pin);
    if (!await this.groups.setPin(groupId, { ...kept, ...(via && { k: via.frame.k, sig: via.frame.sig }) }) || !via) return;
    for (const key of this.memberEdges(groupId).keys()) if (key !== via.from && key !== member) this.sendGroupPinFrame(groupId, key);
  }


  /**
   * A private group's pin, as its pinner signed it, over the edge to `member`; nothing when it is down (said when it
   * opens). An edge that took my own pin counts for `groupTaken` (`pinKey`).
   */
  sendGroupPinFrame(groupId: string, member: string): void {
    const pin = this.groups.pinToSay(groupId), edge = this.memberEdges(groupId).get(member);
    // One whose number does not hold counts as none: no member takes it.
    if (!pin?.k || !pin.sig || !edge || this.groups.isCommunityGroup(groupId) || !pinNumberHolds(pin.n)) return;
    const frame: GroupPinFrame = { t: "group-pin", g: groupId, id: pin.id, n: pin.n, k: pin.k, sig: pin.sig };
    const link = this.node.links.get(edge)?.link;
    if (!link) return;
    try { link.sendGroupFrame(frame); } catch { return; /* said again when it opens */ }
    if (pin.by === "me") this.groups.noteTaken(groupId, pinKey(pin.n));
  }

  /** `admin`: the member a leaving admin handed the role to. */
  async leaveGroup({ groupId }: { groupId: string }): Promise<{ admin?: string }> { const admin = await this.groups.leave(groupId); return admin ? { admin } : {}; }

  removeGroupMember({ groupId, key }: { groupId: string; key: string }): Promise<void> { return this.groups.remove(groupId, key); }

  makeGroupAdmin({ groupId, key }: { groupId: string; key: string }): Promise<void> { return this.groups.makeAdmin(groupId, key); }

  /** The admin of a private group pins a member as a hub, excludes one, or leaves it to the member's app (`role` null). */
  setGroupHub({ groupId, key, role }: { groupId: string; key: string; role: "pin" | "exclude" | null }): Promise<void> { return this.groups.setHub(groupId, key, role); }

  rotateGroup({ groupId }: { groupId: string }): Promise<void> { return this.groups.rotate(groupId); }

  setGroupPicture({ groupId, picture }: { groupId: string; picture: string | null }): Promise<void> { return this.groups.setPicture(groupId, picture); }

  renameGroup({ groupId, name }: { groupId: string; name: string }): Promise<void> { return this.groups.rename(groupId, name); }

  /** The admin of a community group names the node that forwards its calls, or removes it with null (WISP 602). */
  setGroupCall({ groupId, sfu, e2ee }: { groupId: string; sfu: string | null; e2ee?: boolean }): Promise<void> { return this.groups.setCall(groupId, sfu, e2ee); }

  forgetGroup({ groupId }: { groupId: string }): Promise<void> { this.groupEdits.forget(groupId); return this.groups.forget(groupId); }


  /** Per group, its `call` (`groupCallStamp`) when its node answered the occupancy route 404 or 405: not asked again until it changes. */
  readonly occupancyUnsupported = new Map<string, string>();


  /**
   * Whether the group's call is on, from the node its `call` names (WISP 602 § Occupancy): how many members are in the
   * room and since when, or why that is not known. Nothing is sent while Hide my IP is on (`hidden`). A node without the
   * route (404, 405) is not asked again until the group's `call` changes or the engine starts again; a 429 says how
   * long to wait, when it says. Never throws.
   */
  async groupCallOccupancy({ groupId }: { groupId: string }): Promise<GroupCallOccupancyResult> {
    const me = typeof groupId === "string" ? this.groups.callMember(groupId) : undefined;
    if (!me) return { ok: false, code: "not_member" };
    // Hide my IP: the group's node (its admin's choice) would learn this device's address every time the page asks, unasked (WISP 602 § Security and privacy).
    if (this.node.settings.relayOnly === true) return { ok: false, code: "hidden" };
    const sfu = groupCallSfu(me.meta), stamp = groupCallStamp(me.meta);
    if (!sfu || this.occupancyUnsupported.get(groupId) === stamp) return { ok: false, code: "unsupported" };
    this.occupancyUnsupported.delete(groupId);
    const result = await fetchGroupCallOccupancy({ sfu, g: groupId, seed: identityFromSeedB64(me.seedB64).seed, members: me.members, fetch: (...request) => (this.node.options.groupCallFetch ?? globalThis.fetch)(...request) });
    if (!result.ok && result.code === "unsupported") this.occupancyUnsupported.set(groupId, stamp);
    return result;
  }


  /**
   * The key that seals the group's call media end to end for its newest epoch (WISP 602 § End-to-end encryption), as
   * base64url of its 32 bytes, with that epoch. Null until the epoch's secret arrives, once I am out of the group, and
   * in a group that is not a community (only a community's epochs give one). A page asks again when the group's
   * `epoch` moves, and sets the new key in its call.
   */
  groupCallKey({ groupId }: { groupId: string }): { epoch: number; key: string } | null {
    const sealed = typeof groupId === "string" ? this.groups.communities.session(groupId)?.callKey() : null;
    return sealed ? { epoch: sealed.epoch, key: toBase64Url(sealed.key) } : null;
  }


  /** WISP 902 · Group Mesh § Typing: the same word in a private group, on its edges; a community says nothing yet. */
  setGroupTyping({ groupId, typing, kind, status }: { groupId: string; typing: boolean; kind?: TypingKind; status?: string }): void {
    if (typeof groupId !== "string") return;
    if (typing === true && this.node.settings.sendTyping !== false) this.groups.setTyping(groupId, true, typingActivity(kind, status));
    else this.groups.setTyping(groupId, false);
  }


  /** WISP 603: this side in a group's call without a call node, said on a private group's edges or through a community. */
  sendGroupP2PCallPresence({ groupId, presence }: { groupId: string; presence: GroupP2PCallPresence }): boolean {
    if (typeof groupId !== "string" || !presence || typeof presence !== "object") return false;
    const { action, sessionId, mic, camera, screen, screenSound } = presence;
    if (!(["join", "heartbeat", "leave"] as unknown[]).includes(action) || typeof sessionId !== "string") return false;
    return this.groups.sendP2PCallPresence(groupId, { action, sessionId, mic: mic === true, camera: camera === true, screen: screen === true, ...(screen === true && screenSound === true && { screenSound: true }) });
  }


  /** WISP 603: a WebRTC signal for one member of that call, on the edge to it. */
  sendGroupP2PCallSignal({ groupId, signal }: { groupId: string; signal: GroupP2PCallSignal }): boolean {
    if (typeof groupId !== "string" || !signal || typeof signal !== "object" || typeof signal.to !== "string" || typeof signal.fromSessionId !== "string") return false;
    return this.groups.sendP2PCallSignal(groupId, signal);
  }


  /**
   * A group message first stored from a copy a member handed on without its author's whole signature: what the whole
   * copy adds (mentions, a reply, a hop count) joins the stored row; the text and time stay as they were. Resolves to the
   * row as it is now when it had taken an edit (`GroupHost.completeMessage`).
   */
  async completeGroupMessage(message: StoredMessage): Promise<StoredMessage | void> {
    if (!(await this.node.storage.hasMessage(message.linkId, message.id))) { await this.node.storeMessage(message); return; }
    const whole = await this.node.resolveReply(message);
    // A file it announces (WISP 503) comes only with the whole copy, which also says what the row shows for it.
    const added: Partial<StoredMessage> = { ...(whole.mentions && { mentions: whole.mentions }), ...(whole.mentioned && { mentioned: true }),
      ...(whole.replyTo && { replyTo: whole.replyTo }), ...(whole.forwarded && { forwarded: whole.forwarded }), ...(whole.card && { card: whole.card }), ...(whole.press && { press: whole.press }),
      ...(whole.file && { file: whole.file, text: whole.text }), ...(whole.frame && { frame: whole.frame }) };
    if (!Object.keys(added).length) return;
    // A card belongs to its version: an edit taken meanwhile keeps its own. Its mentions too: the original's are places in
    // a text no longer shown, and would mark the row for an "@" the edit took out.
    const patched = await this.node.storage.patchMessage(message.linkId, message.id, stored => {
      if (stored.member !== message.member || stored.sender !== message.sender) return null;
      const { card: _card, text: _text, mentions: _mentions, mentioned: _mentioned, ...rest } = added;
      return stored.edit ? rest : added;
    });
    if (!patched) return;
    if (patched.replyTo && patched.replyTo.messageId === undefined) this.node.chatOps.trackUnresolvedQuote(patched, true);
    await this.node.messagesChanged(message.linkId, [message.id]);
    // Its "@" or its file is its group's view alone: a whole copy built every chat's and group's.
    this.node.historyChanged(message.linkId);
    // Edited before: the group's "@" follows the row, which kept the edit's mentions.
    if (patched.edit) return patched;
  }
  groupCallToken(params: { groupId: string }): Promise<GroupCallPass> { return runGroupCallToken(this.node, params); }
  groupCallModerate(params: { groupId: string; act: GroupCallModerationAct; target?: string; src?: GroupCallSource[] }): Promise<GroupCallModerationResult> { return runGroupCallModerate(this.node, params); }

  /** Resolves once the card updates still waiting for their pace are shown. */
  stopTimers(): Promise<void> {
    const cards = this.groupEdits.stop();
    this.groups.files?.stopSweeps();
    return cards;
  }
}
