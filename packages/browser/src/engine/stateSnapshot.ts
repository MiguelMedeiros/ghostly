import { EXTERNAL_IDENTITIES_ENABLED } from '../shared/features';
import { WALLET_NETWORKS, type WalletNetwork } from "@ghostly/core";
import { automaticTransport } from "@ghostly/core";
import { lastSharedWithMe, type PaymentMethodName } from "@ghostly/core";
import { presenceSeenAt } from "@ghostly/core";
import { wakeOwnerOf } from "../devices/push";
import type { EngineState, GroupEdgeView, LinkView, GroupView } from "../shared/types";
import { edgeView } from "./groupEdges";
import { pinView } from "./pins";
import { parsePayLink } from "./communityPay";
import { DEFAULT_IROH_RELAYS } from "../platform/irohWeb";
import { type LiveLink, participationKeyOf, PAYMENT_METHODS, linkPinShown, typingView } from "./nodeTypes";
import type { GhostlyNode } from "./node";


export class StateSnapshot {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
  }

  stateTimer: ReturnType<typeof setTimeout> | null = null;

  /** When the snapshot `stateTimer` waits for is due (`emitState`). */
  stateDue = 0;

  /** The engine stopped (`stop`): no state is pushed on a timer any more. */
  private stopped = false;

  /** One chat's view as `getState().links` has it (none for a group's edge), without building every chat's. */
  chatView(linkId: string): LinkView | undefined {
    const live = this.node.links.get(linkId);
    return live && !live.stored.group ? this.node.viewOf(live) : undefined;
  }


  /** Every chat's view built again: what a caller reads may follow a change no state was asked for. */
  getState(): EngineState {
    this.changedChats = null;
    this.groupViews = null;
    return this.node.pushedState();
  }


  /**
   * Each chat's view as the last state had it, by its live link (a chat made again is built again), and the chats
   * changed since (`chatChanged`; null: unknown which, all). A state then costs the chats that changed, not every chat.
   */
  readonly chatViews = new WeakMap<LiveLink, LinkView>();

  changedChats: Set<string> | null = null;

  /**
   * Each group's view as the last state had it, with the community members payments go to there, in the list's order;
   * and the groups changed since (`groupChanged`). A state whose changes named only chats and groups (a message, a
   * member typing, an edge's change) builds the views of the groups they named again, and keeps every other group's.
   * Dropped by a contact's new name (`contactNamed`: a group's invitation shows it).
   */
  groupViews: { byId: Map<string, { view: GroupView; pay: LinkView[] }>; groups: GroupView[]; pay: LinkView[] } | null = null;

  changedGroups = new Set<string>();


  /** The state `emitState` sends: the views of the chats and groups no change named since the last are the same objects. */
  pushedState(): EngineState {
    const changed = this.changedChats;
    let again: Set<string> | null = this.groupViews ? this.changedGroups : null;
    this.changedChats = new Set();
    this.changedGroups = new Set();
    const viewOf = (live: LiveLink) => {
      let view = changed && !changed.has(live.stored.id) ? this.chatViews.get(live) : undefined;
      if (!view) this.chatViews.set(live, view = this.node.viewOf(live));
      return view;
    };
    // A group's edge named: its group is built again. A chat gone since: all of them.
    if (again && changed) for (const id of changed) {
      const stored = this.node.links.get(id)?.stored;
      if (!stored) { again = null; break; }
      if (stored.group) again.add(stored.group);
    }
    if (!again || !this.groupViews) {
      // Every member of every group walked again: 0.7 ms per state at 4 communities of 256, 6x a state's 200 chats.
      const groups = this.node.groups.views();
      const edges = this.edgesByMember(), wakeTokens = this.wakeTokensByGroup();
      this.groupViews = StateSnapshot.listedGroups(new Map(groups.map(group => [group.id, { view: this.node.groupStateView(group, edges, wakeTokens), pay: this.communityPayViews([group]) }])));
    } else if (again.size) {
      const { byId } = this.groupViews;
      // One walk of the links for every group named, not two per group (5.3 -> 3.9 ms a state naming 32 groups at 2,000 chats).
      const edges = this.edgesByMember(again), wakeTokens = this.wakeTokensByGroup(again);
      for (const id of again) {
        const group = this.node.groups.view(id);
        if (group) byId.set(id, { view: this.node.groupStateView(group, edges, wakeTokens), pay: this.communityPayViews([group]) });
        else byId.delete(id);
      }
      this.groupViews = StateSnapshot.listedGroups(byId, true);
    }
    const { groups, pay } = this.groupViews;
    const escrows = this.node.escrowOps.summaries();
    return {
      settings: this.node.settings,
      ...(this.node.limitedMode && { limited: true as const }),
      ...(this.node.limitedMode && this.node.restoreCheck && { restoreCheck: this.node.restoreCheck }),
      ...(this.node.limitedMode && this.node.startChecking && { startCheck: true as const }),
      ...(wakeOwnerOf(this.node.settings.wake, this.node.ownDeviceKey) && { wakeOwner: wakeOwnerOf(this.node.settings.wake, this.node.ownDeviceKey) }),
      ...(this.node.deviceOps.pushRelayRefusal && this.node.deviceOps.pushRelayRefusal.url === this.node.settings.pushRelay && { pushRelayRefused: this.node.deviceOps.pushRelayRefusal }),
      transport: {
        ...this.node.transport.describe(), ...(this.node.options.irohWeb || this.node.transportOps.ownIrohRelays ? { iroh: { relays: this.node.irohRelays, defaults: [...DEFAULT_IROH_RELAYS] } } : {}),
        ...(this.node.transport.configure && { direct: true }), ...(this.node.transport.discovery && { discovery: this.node.transport.discovery() }),
        ...(!this.node["contactRtc"]() && { webrtc: false as const }),
        ...(this.node.directPath.blocked && { directBlocked: true as const }),
        ...(this.node.clock.offset !== null && { clockOffMs: this.node.clock.offset }),
        // A group's link goes over WebRTC, or a native transport where one side has none (WISP 902 § Transports).
        ...(!this.node["contactRtc"]() && !Object.keys(this.node.nativeFactories).length && { groupLinks: false as const }),
      },
      // Group edges are links the engine runs, not chats anyone sees.
      links: [...this.node.links.values()].filter((live) => !live.stored.group).map(viewOf).sort((a, b) => b.createdAt - a.createdAt),
      services: this.node.services
        .map((s) => ({ ...s, requests: this.node.appOps.requestCounts.get(s.id) ?? 0 }))
        .sort((a, b) => a.createdAt - b.createdAt),
      transfers: Object.fromEntries(this.node.transfers),
      transfersRestored: this.node.transfersRestored,
      ...(this.node.groupsLoaded && { groupsLoaded: true as const }),
      wallet: this.node.walletView,
      payments: this.node.desk.views(),
      identityProofs: this.node.identities.views(),
      did: this.node.did.view(),
      contactLink: this.node.contactLinks.view(),
      contactRequests: this.node.contactLinks.requests(),
      contactAsks: this.node.contactAsks.views(),
      nostr: this.node.nostrSocial.state(),
      edges: [...[...this.node.links.values()].filter(live => live.stored.group && !live.stored.groupEntry).map(viewOf), ...pay],
      groups,
      ...(this.node.deviceOps.companion.summary() && { companion: this.node.deviceOps.companion.summary() }),
      ...(escrows.length > 0 && { escrows }),
    };
  }


  /** The groups' views as a state lists them; `sort`: in `Groups.views`' order again (the latest message first). */
  static listedGroups(byId: Map<string, { view: GroupView; pay: LinkView[] }>, sort = false): NonNullable<StateSnapshot["groupViews"]> {
    const listed = [...byId.values()];
    if (sort) listed.sort((a, b) => Math.max(b.view.lastMessageAt, b.view.createdAt) - Math.max(a.view.lastMessageAt, a.view.createdAt));
    return { byId, groups: listed.map(group => group.view), pay: listed.flatMap(group => group.pay) };
  }


  /**
   * One group's view as `getState().groups` has it (its members' edges too), without building every chat's: a bot names
   * a group by the id its events give, and the whole state was built twice per group send (23 ms at 2,000 chats).
   */
  groupView(groupId: string): GroupView | undefined {
    const group = this.node.groups.view(groupId);
    return group && this.node.groupStateView(group, this.edgesByMember(groupId), this.wakeTokensByGroup(groupId));
  }


  /** A group's view with what the engine adds to it: its members' edges, its admin switch, wake-up tokens, last reaction. */
  groupStateView(group: GroupView, edges: Map<string, Map<string, LiveLink>>, wakeTokens: Map<string, string[]>): GroupView {
    return { ...group, ...(this.node.deviceOps.groupAdminOff.has(group.id) && { adminOff: true as const }), ...(this.node.reactionNotes.has(`group:${group.id}`) && { lastReaction: this.node.reactionNotes.get(`group:${group.id}`) }), ...this.node.groupWakeView(group, wakeTokens), members: group.members.map(member => {
      const edge = member.me ? undefined : this.node.edgeView(group.id, member.key, edges);
      return edge ? { ...member, edge } : member;
    }) };
  }


  /** A private group's wake-up tokens (the push worker's table) and its mute, as its edges have them. */
  groupWakeView(group: GroupView, wakeTokens = this.wakeTokensByGroup(group.id)): Pick<GroupView, "wakeTokens" | "wakeMuted"> {
    if (group.profile !== "mesh") return {};
    const tokens = wakeTokens.get(group.id) ?? [];
    return { ...(tokens.length && { wakeTokens: tokens }), ...(this.node.settings.wakeMutedGroups?.includes(group.id) && { wakeMuted: true }) };
  }


  /**
   * Each private group's wake-up tokens, as its edges hold them (of group `only`, when given), with wake-up push on. In
   * one walk of the links: a walk per group made each state cost groups × links (+1 ms per state at 30 groups of 31 and
   * 2,000 chats, 74% more).
   */
  wakeTokensByGroup(only?: string | ReadonlySet<string>): Map<string, string[]> {
    const tokens = new Map<string, string[]>();
    if (!this.node.settings.wake) return tokens;
    for (const live of this.linksOf(only)) {
      const { group, wakeToken } = live.stored;
      if (!group || !wakeToken || !StateSnapshot.named(only, group) || !this.node.deviceOps.meshEdge(live.stored)) continue;
      const list = tokens.get(group);
      if (list) list.push(wakeToken); else tokens.set(group, [wakeToken]);
    }
    return tokens;
  }


  /** Per community, the members a payment here names, as read from one copy of the payments (`PaymentDesk.views`). */
  communityPaid?: { of: object; members: Map<string, Set<string>> };


  communityPaidMembers(payments = this.node.desk.views()): Map<string, Set<string>> {
    // Read from the payments once per change of them, not once per state; a community whose paid members changed rebuilds.
    if (this.communityPaid?.of === payments) return this.communityPaid.members;
    const prev = this.communityPaid?.members;
    const members = new Map<string, Set<string>>();
    for (const p of Object.values(payments)) {
      const at = parsePayLink(p.linkId);
      if (at?.member) { const set = members.get(at.groupId) ?? new Set<string>(); set.add(at.member); members.set(at.groupId, set); }
    }
    this.communityPaid = { of: payments, members };
    if (prev) {
      for (const id of new Set([...prev.keys(), ...members.keys()])) {
        const a = prev.get(id), b = members.get(id);
        if ((a?.size ?? 0) !== (b?.size ?? 0) || (a && [...a].some(m => !b?.has(m)))) this.changedGroups.add(id);
      }
    } else for (const id of members.keys()) this.changedGroups.add(id);
    return members;
  }


  /** Community members payments go to (or came from), as links the payment bubbles and the composer look up by key. */
  communityPayViews(groups: GroupView[]): LinkView[] {
    const withPayments = this.communityPaidMembers();
    return groups.filter(g => g.profile === "community" && g.status === "active" && g.myKey)
      .flatMap(g => this.node.groupOps.communityPay.views(g.id, g.myKey!, g.members.map(m => m.key), withPayments.get(g.id) ?? new Set()));
  }


  /**
   * The groups' edges by group, then member: one pass over the links per state, not one per member of every group
   * (communities' members, who have no edge, included).
   */
  edgesByMember(only?: string | ReadonlySet<string>): Map<string, Map<string, LiveLink>> {
    const edges = new Map<string, Map<string, LiveLink>>();
    for (const live of this.linksOf(only)) {
      const { group, groupPeer, groupEntry } = live.stored;
      if (!group || !groupPeer || groupEntry || !StateSnapshot.named(only, group)) continue;
      const members = edges.get(group) ?? new Map<string, LiveLink>();
      if (!members.has(groupPeer)) members.set(groupPeer, live);
      edges.set(group, members);
    }
    return edges;
  }


  /** The links of the groups `only` names, from each one's own list; none named: every link. */
  private linksOf(only: string | ReadonlySet<string> | undefined): Iterable<LiveLink> {
    if (only === undefined) return this.node.links.values();
    if (typeof only === "string") return this.node.links.ofGroup(only);
    return [...only].flatMap(id => [...this.node.links.ofGroup(id)]);
  }


  /** Whether `only` (a group's id, or several) names `group`; none: every group. */
  static named(only: string | ReadonlySet<string> | undefined, group: string): boolean {
    return only === undefined || (typeof only === "string" ? group === only : only.has(group));
  }


  /** The edge of a group toward one member, as the group page shows it: what carries it and when the member was last heard. */
  edgeView(groupId: string, member: string, edges = this.edgesByMember()): GroupEdgeView | undefined {
    const live = edges.get(groupId)?.get(member);
    return live && edgeView(live, Date.now(), this.node.groupNativeWaiting.has(live.stored.id));
  }


  viewOf(live: LiveLink): LinkView {
    const { stored, presence } = live;
    return {
      id: stored.id,
      identities: this.node.identities.linkView(stored.id, live.link?.identitySupport ?? false),
      nostr: this.node.nostrSocial.linkView(stored.id),
      profile: stored.profile,
      pairing: live.pairing,
      pairingProgress: live.pairingProgress ?? live.link?.pairingProgress,
      discoveryError: live.discoveryError,
      peerVerified: !!stored.pairedPeerKey && (stored.peerTrust ? stored.peerTrust.verifiedKey === stored.pairedPeerKey : true),
      capabilities: this.capabilitiesOf(live),
      peerFileRoom: stored.profile ? this.node.fileDesk.status(stored.id).peerRoom : undefined,
      hold: this.node.hold.view(stored.id),
      paymentMethods: Object.fromEntries(PAYMENT_METHODS.map(m => [m, stored.paymentMethods?.[m] !== false])) as Record<PaymentMethodName, boolean>,
      paymentNetworks: Object.fromEntries(PAYMENT_METHODS.map(m => [m, WALLET_NETWORKS.filter((n) => this.node.acceptsNetwork(stored, m, n))])) as Record<PaymentMethodName, WalletNetwork[]>,
      groups: live.link?.groupsSupport ?? false,
      sessionOffers: stored.profile ? live.link?.sessionOffers : undefined,
      // A blocked contact's answer is dropped (`onCallSignal`): a call placed would ring its app and never connect.
      callsUnavailable: !stored.profile ? undefined : this.node.deviceOps.blockedChat(stored) ? "You blocked this contact. Unblock them to call" : live.link ? live.link.callsUnavailable : "Calls need a live connection",
      // A blocked contact's typing, presence and status show nothing either (whether its app is reachable still does:
      // that is this side's connection).
      ...(stored.profile && !stored.group && live.link?.peerTyping && !this.node.deviceOps.blockedChat(stored) ? typingView(live.link.peerTypingActivity) : {}),
      ...(stored.profile && !stored.group && live.link?.peerStatus?.presence && !this.node.deviceOps.blockedChat(stored) ? { peerPresence: live.link.peerStatus.presence } : {}),
      ...(stored.profile && !stored.group && live.link?.peerStatus?.status && !this.node.deviceOps.blockedChat(stored) ? { peerStatus: live.link.peerStatus.status } : {}),
      ...(stored.profile && !stored.group && { wakeToken: this.node.settings.wake ? stored.wakeToken : undefined, peerWakes: !!stored.peerWake, ...(stored.wakeMuted && { wakeMuted: true }) }),
      ...(this.node.deviceOps.blockedChat(stored) && { blocked: true as const }),
      ...(this.node.reactionNotes.has(stored.id) && { lastReaction: this.node.reactionNotes.get(stored.id) }),
      // The pinned message was deleted for everyone: nothing of it stays, its pin neither, as in a group (`Groups.pinned`).
      // The pin is kept as it came, so the same pin said again is no newer; one kept before it was marked, by `removedRefs`.
      ...(stored.pin && { pin: pinView(linkPinShown(stored)) }),
      // A count, not the ids: what Delete chat says needs no more, and every state push carries every link.
      ...(stored.removals?.length && { removalsPending: stored.removals.length }),
      participationKey: participationKeyOf(live),
      peerParticipationKey: stored.pairedPeerKey,
      publicProfiles: EXTERNAL_IDENTITIES_ENABLED ? stored.publicProfiles : undefined,
      profileChoice: EXTERNAL_IDENTITIES_ENABLED ? stored.profileChoice : undefined,
      peerProofSupport: EXTERNAL_IDENTITIES_ENABLED && (live.link?.peerProofSupport ?? false),
      peerProofAdapters: EXTERNAL_IDENTITIES_ENABLED ? live.link?.peerProofAdapters ?? [] : [],
      peerProofs: EXTERNAL_IDENTITIES_ENABLED && stored.peerProofs ? { local: stored.peerProofs.local, remote: stored.peerProofs.remote } : undefined,
      proofError: EXTERNAL_IDENTITIES_ENABLED ? live.proofError : undefined,
      availableTransports: live.link?.availableTransports,
      runnableTransports: live.link ? this.node.runnableTransports(live) : undefined,
      relayedTransports: live.link?.relayedTransports,
      deliveryMode: live.stored.deliveryMode ?? "stream",
      dhtDelivery: live.link?.dhtDelivery,
      canSendText: (live.link?.canSendText ?? false) || this.node.deviceOps.holdingFor(live),
      textDelivery: this.node.deviceOps.holdingFor(live) ? "hold" : live.link?.textDelivery ?? "unavailable",
      transportErrors: live.transportErrors,
      // Automatic: what the app's rule prefers here, so the Fallback switch sends a transport this app has.
      preferredTransport: live.stored.preferredTransport ?? automaticTransport(live.link?.availableTransports ?? [], live.stored.transportFallback ?? true),
      transportFallback: live.stored.transportFallback ?? true,
      transportAutomatic: live.stored.preferredTransport === undefined,
      peerTransports: live.link?.peerAvailableTransports,
      transportWait: live.link?.transportWait,
      liveAttempt: live.link?.liveAttempt,
      liveDialer: live.stored.profile && !live.stored.group ? live.link?.dialer : undefined,
      transportRttMs: live.rttPosted = live.link?.rttMs,
      transportRelayed: live.link?.relayedPath,
      transportLive: live.transportLog?.liveNow(),
      // The whole story only for the chat on screen: every state push carries every link.
      transportLog: this.node.onScreen.has(stored.id) && stored.profile && !stored.group ? stored.transportLog ?? [] : undefined,
      transportHistory: this.node.onScreen.has(stored.id) && stored.profile && !stored.group ? stored.transportHistory ?? [] : undefined,
      identityTimeline: this.node.onScreen.has(stored.id) && stored.profile && !stored.group ? stored.identities?.timeline ?? [] : undefined,
      identitySharedAt: stored.profile && !stored.group ? lastSharedWithMe(stored.identities?.timeline) || undefined : undefined,
      myPubKeyZ32: live.myPubKeyZ32,
      peerPubKeyZ32: stored.peerPubKeyZ32,
      label: stored.label,
      peerNick: stored.peerNick,
      peerAvatar: stored.peerAvatar,
      inviteCode: stored.inviteCode,
      createdAt: stored.createdAt,
      status: live.status,
      dataLink: live.dataLink,
      peerOnline: presence.online,
      peerLastSeenAt: presenceSeenAt(presence),
      // A blocked contact's services are not offered (nor what its presence says of them later).
      peerServices: this.node.deviceOps.blockedChat(stored) ? null : presence.services,
      lastMessageAt: live.lastMessageAt,
      peerAck: live.peerAck,
      lastSyncAt: live.lastSyncAt,
      // Past its first read a chat that never synced shows no sync under way in the list (`onPoll` says none either).
      poll: live.firstReadDone && !live.lastSyncAt && !this.node.onScreen.has(stored.id) ? { ...live.poll, polling: false } : live.poll,
    };
  }


  /** What this chat can do right now: on the open session, or held for an away contact (text, files and requests only). */
  capabilitiesOf(live: LiveLink): NonNullable<LinkView["capabilities"]> {
    const link = live.link;
    if (!this.node.deviceOps.holdingFor(live)) return { files: !!link && (this.node.constructor as typeof GhostlyNode).takesFiles(link), payments: link?.supportsPayments ?? false,
      calls: link?.supportsCalls ?? false, services: link?.supportsServices ?? false, largeFiles: link?.supportsLargeFiles ?? false,
      methods: Object.fromEntries(PAYMENT_METHODS.map(m => [m, link?.allowsPayment(m) ?? false])) as Record<PaymentMethodName, boolean>,
      ...(link?.peerWalletNetworks?.() ? { networks: link.peerWalletNetworks() } : {}) };
    const held = this.node.hold.heldPaymentMethods(live.stored.id) ?? [];
    const methods = Object.fromEntries(PAYMENT_METHODS.map(m => [m, held.includes(m) && (link?.paymentEnabled(m) ?? false)])) as Record<PaymentMethodName, boolean>;
    return { files: true, payments: Object.values(methods).some(Boolean), methods, calls: false, services: false };
  }


  /**
   * State changes arrive in bursts; the UI gets one snapshot per tick. `delayMs`: how long this change may wait. One
   * that may not wait as long as the snapshot already due (a new file behind another's progress) brings it forward.
   */
  emitState(delayMs = 50): void {
    // What changed is not said: every chat's and group's view is built again.
    this.changedChats = null;
    this.groupViews = null;
    this.node.scheduleState(delayMs);
  }


  /** A change outside every chat's and group's view (wallets, payments, relays, status, settings): every cached view stays. */
  metaChanged(delayMs = 50): void {
    this.node.scheduleState(delayMs);
  }


  /** A change that may touch any 1:1 chat's view (a cross-chat identity or profile update): every group's view stays. */
  allChatsChanged(delayMs = 50): void {
    this.changedChats = null;
    this.node.scheduleState(delayMs);
  }


  /** A change that may touch any group's view, leaving every 1:1 chat's view as it was. */
  allGroupsChanged(delayMs = 50): void {
    this.groupViews = null;
    this.node.scheduleState(delayMs);
  }


  /** A change of one chat's own (its link's word, its name): the next state builds this chat's view again, and reuses the others'. */
  chatChanged(linkId: string, delayMs = 50): void {
    this.changedChats?.add(linkId);
    const stored = this.node.links.get(linkId)?.stored;
    if (!stored) this.groupViews = null;
    else if (stored.group) this.changedGroups.add(stored.group);
    this.node.scheduleState(delayMs);
  }


  /** A change of one group's own (a message, a member typing): the next state builds this group's view again, and keeps the others'. */
  groupChanged(groupId: string, delayMs = 50): void {
    this.changedGroups.add(groupId);
    this.node.scheduleState(delayMs);
  }


  /** A change of a chat's own or a group's (`group:<id>`): as `chatChanged` or `groupChanged`. */
  historyChanged(linkId: string): void {
    if (linkId.startsWith("group:")) this.node.groupChanged(linkId.slice("group:".length));
    else if (this.node.links.has(linkId)) this.node.chatChanged(linkId);
    else this.node.metaChanged();
  }


  /** A chat's name or its contact's changed: a group's invitation or another group under its id shows it too. */
  contactNamed(linkId: string): void {
    this.groupViews = null;
    this.node.chatChanged(linkId);
  }


  scheduleState(delayMs: number): void {
    // Another device took the turn (WISP 06): the pages show the standby screen, and hear nothing more of this engine.
    if (this.node.deviceOps.gatedOut || this.stopped) return;
    const due = Date.now() + delayMs;
    if (this.stateTimer) {
      if (due >= this.stateDue) return;
      clearTimeout(this.stateTimer);
    }
    this.stateDue = due;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      // Asked for just before another device's turn stopped this engine: the pages keep the standby screen.
      if (this.node.deviceOps.gatedOut) return;
      const state = this.node.pushedState();
      this.node.deviceOps.companion.onStateEmitted(state);
      this.node.events.onState(state);
      this.node.dropBriefViews();
      // A chat deleted or muted, a token made: the other devices learn which tokens the profile hands out.
      if (this.node.deviceLinks) this.node.syncDeviceTokens();
    }, delayMs);
  }


  /**
   * The state now, not after `emitState`'s wait: for what the app must have before what follows it. It builds the views
   * the state waiting would have, and `linkId`'s: each file a contact offers sends one, and building every chat's and
   * group's view for it (`getState`) cost 45 ms at 2,000 chats, and each extension tab a whole copy of every view.
   */
  flushState(linkId: string): void {
    if (this.stateTimer) { clearTimeout(this.stateTimer); this.stateTimer = null; }
    if (this.node.deviceOps.gatedOut) return;
    this.changedChats?.add(linkId);
    const stored = this.node.links.get(linkId)?.stored;
    if (!stored) this.groupViews = null;
    else if (stored.group) this.changedGroups.add(stored.group);
    const state = this.node.pushedState();
    this.node.deviceOps.companion.onStateEmitted(state);
    this.node.events.onState(state);
    this.node.dropBriefViews();
  }

  flushPending(): void {
    if (!this.stateTimer) return;
    clearTimeout(this.stateTimer);
    this.stateTimer = null;
    if (this.node.deviceOps.gatedOut) return;
    const state = this.node.pushedState();
    this.node.deviceOps.companion.onStateEmitted(state);
    this.node.events.onState(state);
    this.node.dropBriefViews();
    if (this.node.deviceLinks) this.node.syncDeviceTokens();
  }

  /** The engine stopped: the state waiting is dropped, and a change asked for later pushes none. */
  stop(): void {
    this.stopped = true;
    if (this.stateTimer) { clearTimeout(this.stateTimer); this.stateTimer = null; }
  }
}
