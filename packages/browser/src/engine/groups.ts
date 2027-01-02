import {
  sinceRepeat, GroupSession, GROUP_EDIT_FRAME, GROUP_PIN_FRAME, GROUP_REACTION_FRAME, GROUP_REACTED_FRAME, GROUP_TYPING_FRAME, readReaction, MAX_GROUP_CHAIN, parseGroupCommit, GROUP_MEMBER_CAP, LEGACY_GROUP_MEMBERS, GROUP_VERSION_LARGE, GROUP_VERSION_HUBS, GROUP_VERSION_SIGNALS, GROUP_SIGNAL_FRAME, GROUP_READ_NOTE, KNOCK_TTL_MS, MEMBER_KEY, PIN_LIMITS, ReactionWindow, createIdentity, decodeGroupEntryLink, encodeGroupEntryLink, identityFromSeedB64,
  EXPECT_PEER_MS, presenceSeenAt, groupName, knockIdentity, knockRecords, mentionsMember, pinIsNewer, readPin, receivedTimestamp, mergeKnocks, readKnocks, rosterAdmin, rosterHas, verifyCommitSignature, decodeCommunityLink, commitHash,
  CatchUpAnswers, GROUP_ADMIN_OFF_ERROR, GROUP_CALL_P2P_FRAME, GROUP_LIMITS, frameBytes, meshMessageRef, type GroupMessageFrame,
  GROUP_HAVE_FRAME, GROUP_VERSION_FILES, GROUP_WANT_FRAME, GROUP_WANT_NO_FRAME, type GroupFileMeta,
  type GhostRecord, type PeerPresence, type PollIntervals, type GroupEdit, type GroupIncomingEdit, type GroupMention, type WireReply, type StatusCard, type WireReaction, type WirePin, type GroupPinFrame, type GroupCommit, type GroupEdgeFrame, type GroupEntryLink, type GroupMeta, type GroupMetaChange, type GroupState, type Identity, type Roster, type TypingActivity,
} from "@ghostly/core";
import type { CommunitySeq, GroupEvent, GroupJoinStage, GroupLight, GroupLive, GroupP2PCallPresence, GroupP2PCallRefusal, GroupP2PCallSignal, GroupP2PCallSignalIn, GroupView, MessagePage, OtherGroup, StoredGroup, StoredLeftCommunity, StoredMessage, StoredPin } from "../shared/types";
import { isHiddenPlsEscrowProtocolMessage } from "../shared/plsEscrowFilter";
import type { Removal } from "./removals";
import { groupReply } from "../shared/replies";
import { keptFromBefore } from "../shared/edits";
import { droppedPin, pinOfFormerMember, pinView } from "./pins";
import type { ReactionOutcome } from "./reactions";
import { db, type ChatMessageSummary, type MessageSummaryOptions } from "./db";
import { GroupRows } from "./groupRows";
import { traceJoin } from "./joinTrace";
import { COMMUNITY_TIMINGS, Communities, dialedKey, metaLines, type CommunityTimings } from "./community";
import { MESH_HUB_TIMINGS, MeshHubs, removalEpoch, type MeshHubTimings } from "./meshHubs";
import { GroupTypings } from "./groupTyping";
import { GroupMeshCalls, type CallGroup } from "./groupMeshCall";
import { GroupAuthorOrder } from "./groupAuthorOrder";
import { GroupLineOrder } from "./groupLineOrder";
import { MeshSignals } from "./meshSignals";
import { GroupFileDesk, groupFileText, groupOfFile, type GroupFileMembership, type GroupFilesHost } from "./groupFiles";
import { NotSent } from "./notSent";

/** What the engine gives the groups: its links, its storage and its state emitter. */
/**
 * `GroupsHost.linkSeen`: a connection with the other end is under way, or its packet is at most `EXPECT_PEER_MS` old
 * (its offer follows it). Its presence alone lasts `PRESENCE_WINDOW`, 10 minutes: a hub closes an entry session it gave
 * up on without a last packet, and a joiner back after a restart took that packet for a member answering, stopped
 * knocking, and stayed "invited" for 10 minutes (2026-09-30).
 */
export function otherEndSeen(presence: PeerPresence | undefined, dataLink: string | undefined, now = Date.now()): boolean {
  return (!!dataLink && dataLink !== "idle") || (!!presence?.online && now - presenceSeenAt(presence) < EXPECT_PEER_MS);
}

export interface GroupsHost {
  /**
   * The lowest group sequence number this profile sends at (WISP 06 § Raised counters): raised after a forced takeover
   * or a restore, 0 before. Absent: 0.
   */
  seqFloor?(): number;
  /**
   * Whether this device may sign commits and take door duty for the group (WISP 06 § Forced takeover): off after a
   * forced takeover or a restore until the person turns on "Manage groups from this device" there. Absent: on.
   */
  adminWork?(groupId: string): boolean;
  /**
   * Whether a good turn read under 60 seconds old says this device is the active one (WISP 06 § When a device checks),
   * before a group commit or door duty: two devices that both think they are active must never commit after one parent.
   * A stale read is read again, waited for a bounded time; with `wait: false` not at all (the read goes on, and counts
   * for the next ask). Absent: yes.
   */
  adminTurn?(groupId: string, options?: { wait?: boolean }): Promise<boolean>;
  /** Sends a frame on a paired link (a contact chat or an edge). Throws when it cannot. */
  sendOnLink(linkId: string, frame: object): void;
  /**
   * Resolves once the app on the other end of the link handled every frame sent on it so far (`GhostLink.handled`):
   * `false` when it cannot tell, `"late"` when it answers pings but has not handled them yet. Absent: a member's
   * catch-up answer goes all at once.
   */
  linkHandled?(linkId: string): Promise<boolean | "late">;
  /**
   * Frames that came on the link and this app has not handled yet (`GhostLink.framesWaiting`): a phone with a long
   * history is seconds behind what it received. Absent: none.
   */
  linkWaiting?(linkId: string): number;
  /** The link is open and both sides announced groups (`version` 2: community groups too). */
  linkReady(linkId: string, version?: number): boolean;
  /** Whether the link's connection is open, whatever the other app announces on it. Absent: not known. */
  linkOpen?(linkId: string): boolean;
  /** A group's history (or newest window when `partial` is true) as its load read it at start. */
  loaded?(groupId: string, history: StoredMessage[], partial?: boolean): void | Promise<void>;
  /** A name for a contact chat, for the invitation. */
  contactName(linkId: string): string | undefined;
  /**
   * A contact chat whose contact is blocked here: its accept and welcome are dropped, and my accept is not sent. Its
   * invitation says so, and one I sent over it is taken back. Absent: none is.
   */
  chatBlocked?(linkId: string): boolean;
  /** Member key → edge link id, for the edges of this group that exist. */
  edges(groupId: string): Map<string, string>;
  /**
   * Creates and starts the edge of a group toward a member; resolves to its link id. `expectPeer`:
   * the member is online this very moment (we just met over the admission), so it looks fast for it.
   */
  openEdge(state: { id: string; seedB64: string }, peerMemberKey: string, expectPeer?: boolean): Promise<string>;
  closeEdge(linkId: string): Promise<void>;
  /** The nick the member at the other end of an edge announced. */
  edgeNick(linkId: string): string | undefined;
  /**
   * Creates and starts an entry session of a group's link (`group-entry/1`): on the admin's side
   * (`host`) from the entry key toward a joiner's member key, on the joiner's (`guest`) the reverse.
   */
  openEntry(link: GroupEntryLink, role: "host" | "guest", mySeedB64: string, peer: string): Promise<string>;
  /** Entry sessions of this group that exist: peer key → link id. */
  entries(groupId: string): Map<string, string>;
  /**
   * The admission over this entry session is done (the welcome went): it closes as soon as its data
   * link does (the joiner closes its side on the welcome), rather than dialing the joiner again.
   */
  entryDone?(linkId: string): void;
  /**
   * Whether this app accepts the group invitations that come over this contact chat by itself (the CLI's `group auto on
   * --from`). One that comes while 32 wait takes the place of another chat's (`Groups.roomForAutoJoin`): invitations
   * nobody here may ever answer do not keep it out. Absent: none.
   */
  autoJoins?(linkId: string): boolean;
  /** The other end of this link is here (its packet is fresh), or a connection with it is under way (`otherEndSeen`). */
  linkSeen?(linkId: string): boolean;
  /** The other end of this link, up before, has published since it dropped: its app is back (a restart, say). */
  linkBack?(linkId: string): boolean;
  /**
   * Pkarr, for the knocks under a link's knock identity (and a community's beacon and lobbies).
   * `background`: a periodic look that can wait, spending only part of the relays' budget. `door`: a community hub's
   * own records (the knock bell it reads as the door, its lobby, the beacon; its reads only while someone is coming in)
   * and a member's request in a hub's lobby (`PkarrRequestOptions.door`). `back`: a community member's way back to an
   * edge while it has none up (`Communities.wayBack`), within its own allowance (`PkarrRequestOptions.back`). `bell`: the
   * door's read of its knock bell, before the other background looks (`PkarrRequestOptions.bell`).
   */
  publish(identity: Identity, records: GhostRecord[], background?: boolean, door?: boolean, back?: boolean): Promise<void>;
  resolve(pubKeyZ32: string, background?: boolean, door?: boolean, back?: boolean, bell?: boolean): Promise<GhostRecord[] | null>;
  /**
   * How long the relays' budget still holds back reads of this key (`PkarrTransport.readHeldBackFor`): then the read
   * that just ended answered the packet already known, which may be old, not a relay's. Absent: reads are not held.
   */
  readHeldBackFor?(pubKeyZ32: string): number | undefined;
  /** The other end of this link is due any moment: look fast for it a while (`LinkSession.expectPeer`). */
  expectPeer?(linkId: string): void;
  /**
   * A packet of the member at the other end of this edge that a member carried here (WISP 902 § Signaling through
   * members): true when it is theirs and news to the edge, which reads it at once (`CarriedTransport.accept`).
   */
  signalIn?(linkId: string, payload: Uint8Array, direct?: boolean): boolean;
  /** My newest packet for this edge while it is down, to hand to a member that may pass it on (`CarriedTransport.latest`). */
  edgeSignal?(linkId: string): Uint8Array | null;
  /**
   * Resolves false when the message was there already: nothing new came (void: a host that does not say). `live`: it
   * came straight from its author as it was written (`GroupIncomingMessage.live`), what tells the author's clock.
   * `place`: the one `placeAbove` gave it, else it goes where it comes.
   */
  storeMessage(message: StoredMessage, live?: boolean, place?: number): Promise<boolean | void>;
  /**
   * These rows of mine reached nobody, for `error`: they are marked not sent (`delivery` "failed"). Absent: they keep
   * their mark.
   */
  notSent?(linkId: string, ids: readonly string[], error: string): Promise<void>;
  /** True when `EscrowOps` accepted `(linkId, id)` as a quiet WISP 208 protocol row so unread/mention marks stay unchanged. */
  isEscrowProtocol?(linkId: string, id: string): boolean;
  /**
   * A message stored from a copy that was not whole, now whole: its mentions, reply and hop count join the stored one
   * (stored now if it is not there). Absent: `storeMessage`, which keeps the first. Resolves to the row as it is now when
   * it had taken an edit: that keeps its own mentions, and the group's "@" follows them, not the whole copy's.
   */
  completeMessage?(message: StoredMessage): Promise<StoredMessage | void>;
  /**
   * A stored message of a private group no longer keeps the frame it came in (`StoredMessage.frame`): newer ones took
   * its place among those kept to hand on (`GROUP_LIMITS.relay`). Absent: the frame stays on its row.
   */
  forgetFrame?(linkId: string, id: string): Promise<void>;
  /** A stored message of a private group takes this frame as the one it keeps (in the place of its own, if it has one). */
  keepFrame?(linkId: string, id: string, frame: GroupMessageFrame): Promise<void>;
  /**
   * These stored messages are placed again below everything in the history, in this order (one not there any more is
   * left out): a member's messages that came above an older one of theirs (`GroupAuthorOrder`). Absent: each stays
   * where it came.
   */
  placeAgain?(linkId: string, ids: readonly string[]): Promise<void>;
  /**
   * A place in the history just above this stored message, below the one before it, for a message to be stored there
   * (`storeMessage`): a member's message that comes after a later one of theirs (`GroupAuthorOrder`). Undefined when
   * the two leave no room (or it is not there any more). Absent: it goes where it comes.
   */
  placeAbove?(linkId: string, id: string): Promise<number | undefined>;
  /** A private group's roster or my status in it changed, or I forgot it. */
  membersChanged?(groupId: string): void;
  /**
   * The group's history was deleted (I left or forgot it): the pages drop their copy too. They hear only what changes
   * in a history they hold, so a group joined again showed the old one under what came after, until a reload.
   */
  historyGone?(groupId: string): void;
  /**
   * Something the pages show changed: they get a state. `delayMs`: how long it may wait (the engine's own wait when not
   * given). `groupId`: only that group's view changed (a member typing), and the others' are kept; none, all of them.
   */
  emit(delayMs?: number, groupId?: string): void;
  /**
   * A group file's transfer view changed (its progress, 4 a second while it moves), and nothing a chat or a group shows:
   * the next state keeps every chat's and group's view. Absent: `emit(delayMs)`.
   */
  transfersChanged?(delayMs?: number): void;
  /** My name, sealed with my messages in every group: past 16 members, most members hold no edge with me to hear it there. */
  myNick?(): string | undefined;
  /** An application frame a member of a community sent the group (a note about a payment, a request to everyone). */
  communityApp?(groupId: string, sender: string, frame: Record<string, unknown>): Promise<void> | void;
  /** A payload a member of a community sealed to me (a payment between the two of us). */
  communityPair?(groupId: string, sender: string, payload: Record<string, unknown>): Promise<void> | void;
  /** An edit a member of a private group made of its message, authenticated as theirs (WISP 902 § Edits). */
  groupEdit?(groupId: string, edit: GroupIncomingEdit): Promise<void> | void;
  /** A private group's edge to `peerKey` came up and both sides said where they are: what is said again on it goes now. */
  edgeUp?(groupId: string, peerKey: string): void;
  /**
   * A member's reaction in a private group: over its own edge, or signed and passed on by a hub. What became of it: one
   * `waiting` (for its message, or for room) or `dropped` is not counted as taken (`MeshHubs.tookReaction`).
   */
  groupReaction?(groupId: string, member: string, reaction: WireReaction): Promise<ReactionOutcome | void> | ReactionOutcome | void;
  /** Whether a member's reaction to that message, with that number or a higher one, still waits (for its message, or for room). */
  groupReactionWaits?(groupId: string, member: string, reaction: WireReaction): boolean;
  /** A signal for this side's session in a group's call without a call node (WISP 603), from a member in it, its SDP checked. */
  groupCallSignal?(groupId: string, signal: GroupP2PCallSignalIn): void;
  /** "Hide my IP from contacts": a group call's signals carry relay candidates alone. Absent: off. */
  relayOnly?(): boolean;
  /** A pin in a private group, signed by `member` (still in the roster), that came over the edge to `from`. */
  groupPin?(groupId: string, from: string, pin: { member: string; pin: WirePin; frame: GroupPinFrame }): Promise<void> | void;
  /**
   * This app stays online (the Desktop app, the CLI): in a private group past 16 members it offers to be a hub
   * (WISP 902 · Group Mesh § Hubs). A browser tab does not, unless the admin pins it.
   */
  staysOnline?(): boolean;
  /** False: this app takes no part in hubs and keeps every private group a full mesh (tests of older apps). */
  meshHubs?(): boolean;
  /**
   * The WebRTC connections this app may still open for `groupId`: its budget (`NodeOptions.peerBudget`) less what the
   * links of every other group hold. Undefined when the app has no budget (WISP 902 · Group Mesh § Hubs, Budget).
   */
  peerRoom?(groupId: string): number | undefined;
  /**
   * Files and voice messages in groups (WISP 503): where they are kept, their transfers' views, the profile's settings
   * for them, and an edge's files/3 frames. Absent: this app fetches and serves no group file (a file's text still shows).
   */
  groupFiles?: GroupFilesHost;
}

/** The key an edit of message `id` goes by in `FramesTaken`. */
export const editKey = (id: string, e: number) => `${id}#e${e}`;
/** The key my reaction numbered `n` goes by in `FramesTaken` (the number is mine in the group, whatever the message). */
export const reactionKey = (n: number) => `#r${n}`;
/** The key my pin (or unpin) numbered `n` goes by in `FramesTaken`: one pin per group, its number newer each time. */
export const pinKey = (n: number) => `#p${n}`;
/** The key my statement of a private group's metadata (its name, picture, hubs) under commit `e`, revision `r`, goes by in `FramesTaken`. */
export const metaKey = (e: number, r: number) => `#m${e}.${r}`;

/**
 * Which of my frames an edge took (handed to an open session; a private group's messages, edits and metadata once the
 * member's app handled them, `HandledTakes`), per group: what `ghostly group send --wait sent` waits for. A message by
 * its id, an edit by `editKey`, a reaction by `reactionKey`, a pin by `pinKey`, a rename (or any statement of the
 * group's metadata) by `metaKey`: what a one-shot `group rename` waits for. A group has no receipts: this is as far as
 * the author can see.
 */
export class FramesTaken {
  private readonly counts = new Map<string, number>();
  /** `taken`: told of each frame taken (a removal of mine reached the group: `Groups.frameTaken`). */
  constructor(private readonly taken?: (groupId: string, key: string) => void) {}
  add(groupId: string, key: string): void {
    const at = `${groupId}\n${key}`;
    this.counts.set(at, (this.counts.get(at) ?? 0) + 1);
    if (this.counts.size > 2048) this.counts.delete(this.counts.keys().next().value!);
    this.taken?.(groupId, key);
  }
  count(groupId: string, key: string): number { return this.counts.get(`${groupId}\n${key}`) ?? 0; }
}

/**
 * My frames on each edge of a private group, counted in `FramesTaken` once the member's app said it handled them (a
 * ping it answered after them, `GroupsHost.linkHandled`), not when the edge's channel took them: a one-shot leaves as
 * soon as one is counted, and a frame its transport had not had acknowledged yet (UDX, SCTP and QUIC resend from the
 * process itself) left with it. `file send <group>` answered `sent: true`, `edges: 1`, and the member never heard of
 * it. One ping at a time per edge covers every frame said before it; those said while it is out wait for the next.
 */
export class HandledTakes {
  private readonly waiting = new Map<string, { groupId: string; key: string }[]>();
  constructor(private readonly frames: FramesTaken, private readonly host: Pick<GroupsHost, "linkHandled" | "linkOpen">) {}

  took(linkId: string, groupId: string, key: string): void {
    if (!this.host.linkHandled) { this.frames.add(groupId, key); return; }
    const waiting = this.waiting.get(linkId);
    if (waiting) { waiting.push({ groupId, key }); return; }
    this.waiting.set(linkId, [{ groupId, key }]);
    void this.ask(linkId);
  }

  private async ask(linkId: string): Promise<void> {
    const ask = () => this.host.linkHandled!(linkId).catch(() => false as const);
    try {
      for (let these = this.waiting.get(linkId)!.splice(0); these.length; these = this.waiting.get(linkId)!.splice(0)) {
        let answer = await ask();
        // Late: its app is still handling what came before (a phone with a long history), so it is asked again.
        while (answer === "late") answer = await ask();
        // No answer can come: its session ended first (what was on its way goes again with the edge's next sync, and
        // counts then), or the app there answers no ping, which says nothing either way, so it counts as before.
        if (answer || this.host.linkOpen?.(linkId)) for (const { groupId, key } of these) this.frames.add(groupId, key);
      }
    } finally {
      this.waiting.delete(linkId);
    }
  }
}

/** Where groups and their history are kept: the engine's database, or a test's memory. */
export interface GroupStore {
  getGroups(): Promise<StoredGroup[]>;
  /** `live`: a group's small row too, private or community, in the same write (`null` deletes it); only with `putGroupLive`. */
  putGroup(group: StoredGroup, live?: GroupLive | null): Promise<void>;
  deleteGroup(groupId: string): Promise<void>;
  getMessages(linkId: string): Promise<StoredMessage[]>;
  /** Single message point lookup (`db.getMessage`), used to resolve persisted mark ids >1,024 rows back at boot. */
  getMessage?(linkId: string, id: string): Promise<StoredMessage | undefined>;
  /**
   * The newest `limit` rows before `before`, oldest first (`db.getMessagePage`): `unmark` reads from the newest back
   * with it. A store without it reads the whole history.
   */
  getMessagePage?(linkId: string, page: { limit: number; before?: { timestamp: number; id?: string } }): Promise<MessagePage>;
  /** Indexed read of rows carrying `StoredMessage.frame` (`byLinkFrame`), avoiding full-history group scans at start. */
  getFramedMessages?(linkId: string): Promise<StoredMessage[]>;
  /** Bounded newest-back summary read (`lastMessage`, `lastPeerMessage`, `lastMentionMessage`) for boot and `unmark`. */
  getMessageSummary?(linkId: string, options?: MessageSummaryOptions): Promise<ChatMessageSummary>;
  /**
   * The groups' small rows, private and community (`engine/groupRows.ts`): what a message changes is written there alone. A store
   * without them writes the whole record at every save, as before.
   */
  getGroupLive?(): Promise<Map<string, GroupLive>>;
  putGroupLive?(groupId: string, live: GroupLive): Promise<void>;
  /**
   * A group's pin and deletions for everyone (a community's pin and reactions), while its record is behind on them (`GroupLight`); `putGroup` with
   * a small row deletes it. A store without them writes the whole record for each, as before.
   */
  getGroupLight?(): Promise<Map<string, GroupLight>>;
  putGroupLight?(groupId: string, light: GroupLight): Promise<void>;
  /**
   * A community's counter (`CommunitySeq`), written alone for each fleeting frame it sends (a call's presence and
   * signals): its number is spent, and nothing else of the state that is kept changed. A store without them writes the
   * whole record for each, as before.
   */
  getCommunitySeqs?(): Promise<Map<string, CommunitySeq>>;
  putCommunitySeq?(groupId: string, seq: CommunitySeq): Promise<void>;
  /**
   * The communities I left whose chain my app still follows (`StoredLeftCommunity`): a restart resumes the follow. A
   * store without them follows in memory only, as before.
   */
  getGroupsLeft?(): Promise<StoredLeftCommunity[]>;
  putGroupLeft?(left: StoredLeftCommunity): Promise<void>;
  deleteGroupLeft?(groupId: string): Promise<void>;
}

const MESSAGE_LINK = (groupId: string) => `group:${groupId}`;

/** A group message's mentions as the history keeps them, and whether they name me (`mentioned`). */
export const mentionFields = (mentions: GroupMention[] | undefined, mentioned: boolean): Pick<StoredMessage, "mentions" | "mentioned"> =>
  ({ ...(mentions?.length ? { mentions } : {}), ...(mentioned ? { mentioned: true as const } : {}) });
/** The view's `lastMentionAt`, when there is one. */
export const mentionAt = (map: Map<string, number>, groupId: string): { lastMentionAt?: number } => {
  const at = map.get(groupId);
  return at ? { lastMentionAt: at } : {};
};
/**
 * When a message counts as having come, for the list of groups, unread and the "@": when it reached me, never when
 * its sender says it was written (a member's clock ahead would keep the group unread and on top; written before I
 * last looked but handed to me since, a catch-up is news here). A copy I had already (`stored` false) or one
 * completed in place moves nothing forward: its own time, now at the latest.
 */
export const cameAt = (timestamp: number, stored: boolean | void, now: number): number => stored === false ? Math.min(timestamp, now) : now;
/**
 * The time a line of a group's history is kept under: its own, or the next millisecond no other line of this run took.
 * A line's id carries its time, and two lines can share a moment (two members gone in one change, a picture changed
 * then removed within a tick): the store would keep the first and drop the second as already there. Only a time
 * already taken moves: a line older than the last one written (a rename read after a later commit, in a catch-up)
 * keeps its place.
 */
export function eventTime(taken: Map<string, Set<number>>, groupId: string, timestamp: number): number {
  let times = taken.get(groupId);
  if (!times) taken.set(groupId, (times = new Set()));
  while (times.has(timestamp)) timestamp++;
  times.add(timestamp);
  if (times.size > 1024) times.delete(times.values().next().value!);
  return timestamp;
}
/**
 * The moment something arrives, for the unread marks: this device's clock, never behind it. The engine's own clock is
 * its last tick's time, up to a second old, while the page marks a group read by the device's clock as it is looked at:
 * a message that came within that second of leaving the group counted as come before it was read, and the list showed
 * nothing new. (A simulation's clock runs ahead of the device's: it stands.)
 */
export const arrivalNow = (tick: number): number => Math.max(tick, Date.now());
/**
 * Keeps on the group's record when a member's message came, where that is later than what it holds: the record is
 * saved with the session soon after (a message taken moves its state, saved within `GROUP_LIMITS.saveWithinMs` and when
 * the app stops), so a message handed to me late still makes the group unread after the app starts again. Read from the history alone, by its own time, it sorted among what I
 * had read and the mark was gone on the next start.
 */
export function noteCame(
  group: Pick<StoredGroup, "came"> | undefined,
  came: number,
  peer: boolean,
  mentioned: boolean,
  by?: MarkedBy,
): void {
  if (!group) return;
  let next = group.came;
  if (peer && came > (next?.peer ?? 0)) next = { ...next, peer: came };
  if (mentioned && came > (next?.mention ?? 0)) next = { ...next, mention: came };
  // The ids name the line that raised each arrival (`raisedBy`): one this message did not raise keeps its line.
  const kept = (at: number | undefined, was: number | undefined, id: string | undefined, now: string | undefined) => at !== undefined && at === was && id ? id : now;
  const peerId = kept(next?.peer, group.came?.peer, next?.peerId, by?.peer);
  const mentionId = kept(next?.mention, group.came?.mention, next?.mentionId, by?.mention);
  if (by && (next?.lastId !== by.last || next?.peerId !== peerId || next?.mentionId !== mentionId)) {
    next = { ...next, lastId: by.last, peerId, mentionId };
  }
  if (next !== group.came) group.came = next;
}
/** What `load` starts the unread marks from: the history's own times, or when its latest came if that was later. */
export const cameOrWritten = (written: number | undefined, came: number | undefined): number | undefined =>
  written === undefined && came === undefined ? undefined : Math.max(written ?? 0, came ?? 0);
/** Every key that was a member of the group at some epoch of its chain. */
export function everMembers(session: Pick<GroupSession, "state">): Set<string> {
  const keys = new Set<string>();
  for (const commit of session.state.chain) if (commit) for (const [key] of commit.m) keys.add(key);
  return keys;
}

/** The view's `lastPeerMessageAt`, when there is one. */
export const peerMessageAt = (map: Map<string, number>, groupId: string): { lastPeerMessageAt?: number } => {
  const at = map.get(groupId);
  return at ? { lastPeerMessageAt: at } : {};
};

/** A group's marks for the list of groups, unread and the "@": as a mesh group's and a community's engines keep them. */
export interface GroupMarks {
  lastMessageAt: Map<string, number>; lastPeerMessageAt: Map<string, number>; lastMentionAt: Map<string, number>;
  /** Per group, the message each mark was last moved by (`markedBy`): only a removal of one of them reads the history. */
  by: Map<string, MarkedBy>;
  /**
   * Per group, when its latest messages came (`noteArrival`), by message id, the oldest dropped past `ARRIVALS_KEPT`:
   * what `unmark` takes the unread and "@" back to. A line handed to me late keeps its own (written) time in the history.
   */
  came?: Map<string, Map<string, Arrival>>;
  /**
   * Per group, the "@"s the mark goes back to as each is taken back, known without reading (`MentionsBack`). A group's
   * engine keeps it; without it, every "@" taken back reads the history again.
   */
  mentions?: Map<string, MentionsBack>;
}
/** The messages a group's marks were last moved by. */
export interface MarkedBy { last?: string; peer?: string; mention?: string }
/** When a message came, for the marks it counts in: another member's (`peer`), one that names me (`mention`). */
export interface Arrival { peer?: number; mention?: number }
/** Messages a group keeps the arrival of (`GroupMarks.came`): `unmark` goes back past the newest few only. */
export const ARRIVALS_KEPT = 64;

/** A new message came at `came`: kept (`GroupMarks.came`) for the marks it counts in, if any. */
function noteArrival(marks: GroupMarks, groupId: string, id: string, came: number, peer: boolean, mentioned: boolean): void {
  if (!peer && !mentioned) return;
  const all = marks.came ??= new Map();
  let arrived = all.get(groupId);
  if (!arrived) all.set(groupId, (arrived = new Map()));
  const was = arrived.get(id);
  arrived.delete(id);
  arrived.set(id, { ...was, ...(peer && { peer: Math.max(came, was?.peer ?? 0) }), ...(mentioned && { mention: Math.max(came, was?.mention ?? 0) }) });
  if (arrived.size > ARRIVALS_KEPT) arrived.delete(arrived.keys().next().value!);
}

/** Whether `unmark` has something to do for this message: it moved one of the group's marks last, or its arrival is kept. */
export const marksMoved = (marks: GroupMarks, groupId: string, id: string): boolean => {
  const by = marks.by.get(groupId) ?? {};
  return by.last === id || by.peer === id || by.mention === id || !!marks.came?.get(groupId)?.has(id);
};

/**
 * A group's newest "@"s, newest first (`ids[0]` holds the mark), as `unmark` read them and `markCame` moved the mark on
 * from one to the next; `all`: there is none older. Taking back the newest goes to the next one here, checked by its
 * row, with no read: in a long group with no other "@" in its last 256 rows, each one taken back read the whole history.
 */
export interface MentionsBack { ids: string[]; all: boolean }
/** The "@"s `MentionsBack` keeps: past them, the history is read again. */
export const MENTIONS_BACK = 8;

/**
 * What `MentionsBack` knows of a group no longer holds: the next take-back reads. A fresh list, not none, so that a
 * take-back reading meanwhile sees it changed (`unmark`) and does not keep what it read.
 */
export function forgetMentions(marks: GroupMarks, groupId: string): void { marks.mentions?.set(groupId, { ids: [], all: false }); }

/** The mark moved to `id`, a new "@": the one it held before is the one it goes back to. */
function mentionCame(marks: GroupMarks, groupId: string, was: string | undefined, id: string): void {
  const known = marks.mentions?.get(groupId);
  if (!known || known.ids[0] !== was) { forgetMentions(marks, groupId); return; }
  if (was === id) return;
  const ids = [id, ...known.ids];
  marks.mentions!.set(groupId, { ids: ids.slice(0, MENTIONS_BACK), all: known.all && ids.length <= MENTIONS_BACK });
}

/**
 * A message came at `came`: the marks move to it (never back), and it is noted as the one that moved them (`unmark`
 * reads the history again only for one of those). `arrived`: a new row (not a copy I had), whose arrival is kept.
 */
export function markCame(marks: GroupMarks, groupId: string, id: string, came: number, peer: boolean, mentioned: boolean, arrived = false): void {
  const by = { ...marks.by.get(groupId) };
  const move = (map: Map<string, number>) => { if (came < (map.get(groupId) ?? 0)) return false; map.set(groupId, came); return true; };
  if (move(marks.lastMessageAt)) by.last = id;
  // An "@" that does not move the mark is one `MentionsBack` does not know of.
  if (mentioned) { const was = by.mention; if (move(marks.lastMentionAt)) { by.mention = id; mentionCame(marks, groupId, was, id); } else forgetMentions(marks, groupId); }
  if (peer && move(marks.lastPeerMessageAt)) by.peer = id;
  marks.by.set(groupId, by);
  if (arrived) noteArrival(marks, groupId, id, came, peer, mentioned);
}

/**
 * Updates list marks and `group.came` when a group message or edit arrives over `companion-sync/1`, never moving
 * `marks.by.last`, `marks.by.peer`, or `marks.by.mention` backwards behind a newer message already held.
 */
export async function noteSyncedGroupMessage(
  marks: GroupMarks,
  store: Pick<GroupStore, "putGroup" | "getMessage" | "getMessages" | "getMessagePage">,
  group: StoredGroup | undefined,
  groupId: string,
  message: StoredMessage,
  previous: StoredMessage | undefined,
  now: number,
  unmarkFn: (removed: StoredMessage, mentionOnly: boolean) => Promise<void>,
): Promise<void> {
  if (!group || message.event || message.groupPay) return;
  if (previous) {
    if (previous.mentioned && !previous.mentionedByEdit && !marksMention(message)) {
      await unmarkFn(previous, true);
    }
    // A row that names me now as it came, and did not before: an "@" no mark moved to.
    else if (marksMention(message) && !marksMention(previous)) forgetMentions(marks, groupId);
    return;
  }
  if (isHiddenPlsEscrowProtocolMessage(message)) return;
  const by = marks.by.get(groupId);
  const peer = message.sender !== "me";
  const mentioned = Boolean(message.mentioned) && !message.mentionedByEdit;
  const newerThanHeld = async (heldId: string | undefined): Promise<boolean> => {
    if (!heldId || heldId === message.id || !store.getMessage) return true;
    const held = await store.getMessage(MESSAGE_LINK(groupId), heldId);
    if (!held) return true;
    return message.timestamp > held.timestamp || (message.timestamp === held.timestamp && message.id >= held.id);
  };
  const moveLast = await newerThanHeld(by?.last);
  const movePeer = peer && (by?.peer === by?.last ? moveLast : await newerThanHeld(by?.peer));
  const moveMention =
    mentioned &&
    (by?.mention === by?.last ? moveLast : by?.mention === by?.peer && peer ? movePeer : await newerThanHeld(by?.mention));
  // An "@" older than the mark's: one `MentionsBack` does not know of.
  if (mentioned && !moveMention) forgetMentions(marks, groupId);
  if (!moveLast && !movePeer && !moveMention) return;

  const came = arrivalNow(now);
  const nextBy: MarkedBy = { ...by };
  const advance = (map: Map<string, number>) => {
    if (came < (map.get(groupId) ?? 0)) return false;
    map.set(groupId, came);
    return true;
  };
  if (moveLast && advance(marks.lastMessageAt)) nextBy.last = message.id;
  if (moveMention && advance(marks.lastMentionAt)) { nextBy.mention = message.id; mentionCame(marks, groupId, by?.mention, message.id); }
  else if (mentioned) forgetMentions(marks, groupId);
  if (movePeer && advance(marks.lastPeerMessageAt)) nextBy.peer = message.id;
  marks.by.set(groupId, nextBy);
  noteArrival(marks, groupId, message.id, came, movePeer, moveMention);

  const before = group.came;
  noteCame(group, came, movePeer, moveMention, nextBy);
  if (group.came !== before) await store.putGroup(group);
}

/** Bounded window sizes for group boot hydration (`getMessagePage` and `getMessageSummary`). */
export const GROUP_BOOT_WINDOW = 256;
export const GROUP_SUMMARY_SCAN = 1024;

/**
 * The line the record names for a mark (`came.peerId` / `came.mentionId`): the one that raised its arrival, while that
 * is later than `row`'s own time (an older line handed to me late, after `row` came), else `row`.
 */
function raisedBy(came: StoredGroup["came"], kind: keyof Arrival, row: StoredMessage | undefined): string | undefined {
  const id = kind === "peer" ? came?.peerId : came?.mentionId;
  return row && id && (came?.[kind] ?? 0) > row.timestamp ? id : row?.id;
}

/**
 * `load`'s marks: a newest line that counts from when it came (`came`, later than its own time) is kept as come then
 * (`GroupMarks.came`), so a newer line taken back later goes back to it, as before the restart. The arrival goes under
 * the line that raised it (`raisedBy`), which may be older than the newest line by its own time.
 */
function cameAgain(marks: GroupMarks, group: Pick<StoredGroup, "id" | "came">, peer: StoredMessage | undefined, peerAt: number | undefined, mention: StoredMessage | undefined, mentionAt: number | undefined): void {
  marks.came?.delete(group.id);
  if (peer && peerAt! > peer.timestamp) noteArrival(marks, group.id, raisedBy(group.came, "peer", peer)!, peerAt!, true, false);
  if (mention && mentionAt! > mention.timestamp) noteArrival(marks, group.id, raisedBy(group.came, "mention", mention)!, mentionAt!, false, true);
}

/** What `load` reads a group's marks from: the newest rows (`newestMarked`), and when its latest came if later (`came`). */
export function loadMarks(marks: GroupMarks, group: Pick<StoredGroup, "id" | "came">, history: StoredMessage[]): void {
  const { last, peer, mention } = newestMarked(history);
  if (last) marks.lastMessageAt.set(group.id, last.timestamp);
  // A message that came later than it was written counts from when it came, as it did while the app ran (`noteCame`).
  const peerAt = cameOrWritten(peer?.timestamp, peer ? group.came?.peer : undefined);
  if (peerAt) marks.lastPeerMessageAt.set(group.id, peerAt);
  const mentionAt = cameOrWritten(mention?.timestamp, mention ? group.came?.mention : undefined);
  if (mentionAt) marks.lastMentionAt.set(group.id, mentionAt);
  marks.by.set(group.id, { last: last?.id, peer: peer?.id, mention: mention?.id });
  cameAgain(marks, group, peer, peerAt, mention, mentionAt);
  marks.mentions?.delete(group.id);
}

/** Populates `marks` directly from a `ChatMessageSummary` without loading full group history. */
export function loadMarksFromSummary(marks: GroupMarks, group: Pick<StoredGroup, "id" | "came">, summary: ChatMessageSummary): void {
  const { lastMessage: last, lastPeerMessage: peer, lastMentionMessage: mention } = summary;
  if (last) marks.lastMessageAt.set(group.id, last.timestamp);
  const peerAt = cameOrWritten(peer?.timestamp, peer ? group.came?.peer : undefined);
  if (peerAt) marks.lastPeerMessageAt.set(group.id, peerAt);
  const mentionAt = cameOrWritten(mention?.timestamp, mention ? group.came?.mention : undefined);
  if (mentionAt) marks.lastMentionAt.set(group.id, mentionAt);
  marks.by.set(group.id, { last: last?.id, peer: peer?.id, mention: mention?.id });
  cameAgain(marks, group, peer, peerAt, mention, mentionAt);
  marks.mentions?.delete(group.id);
}

/**
 * Resolves any missing `lastMessage` / `lastPeerMessage` / `lastMentionMessage` when `getMessageSummary` stopped at
 * `GROUP_SUMMARY_SCAN` (`summary.truncated`): reads persisted mark ids (`group.came.*Id`) by primary key when present,
 * or pages backward via `getMessagePage` on first boot and persists the discovered mark ids on `group.came`.
 */
export async function resolveSummaryMarks(
  store: Pick<GroupStore, "getMessage" | "getMessagePage" | "putGroup">,
  linkId: string,
  group: StoredGroup,
  summary: ChatMessageSummary,
): Promise<ChatMessageSummary> {
  if (!summary.truncated) {
    group.came = {
      ...group.came,
      lastId: summary.lastMessage?.id,
      peerId: raisedBy(group.came, "peer", summary.lastPeerMessage),
      mentionId: raisedBy(group.came, "mention", summary.lastMentionMessage),
      scanned: true,
    };
    return summary;
  }
  let { lastMessage: last, lastPeerMessage: peer, lastMentionMessage: mention } = summary;
  let needPage = !group.came?.scanned;
  if (group.came?.scanned && store.getMessage && (!last || !peer || !mention)) {
    const [savedLast, savedPeer, savedMention] = await Promise.all([
      !last && group.came.lastId ? store.getMessage(linkId, group.came.lastId) : undefined,
      !peer && group.came.peerId ? store.getMessage(linkId, group.came.peerId) : undefined,
      !mention && group.came.mentionId ? store.getMessage(linkId, group.came.mentionId) : undefined,
    ]);
    if (!last && group.came.lastId) {
      if (savedLast && countsInGroupMarks(savedLast)) last = savedLast;
      else needPage = true;
    }
    if (!peer && group.came.peerId) {
      if (savedPeer && countsInGroupMarks(savedPeer) && savedPeer.sender !== "me") peer = savedPeer;
      else needPage = true;
    }
    if (!mention && group.came.mentionId) {
      if (savedMention && marksMention(savedMention)) mention = savedMention;
      else needPage = true;
    }
  } else if (
    group.came?.scanned &&
    !store.getMessage &&
    ((!last && group.came.lastId) || (!peer && group.came.peerId) || (!mention && group.came.mentionId))
  ) {
    needPage = true;
  }
  if (needPage && (!last || !peer || !mention) && store.getMessagePage) {
    for (let before: { timestamp: number; id: string } | undefined; ;) {
      const page = await store.getMessagePage(linkId, { limit: GROUP_BOOT_WINDOW, before });
      for (let i = page.messages.length - 1; i >= 0; i--) {
        const m = page.messages[i]!;
        if (countsInGroupMarks(m)) {
          last ??= m;
          if (m.sender !== "me") peer ??= m;
        }
        if (marksMention(m)) mention ??= m;
      }
      const oldest = page.messages[0];
      if (!page.more || !oldest || (last && peer && mention)) break;
      before = { timestamp: oldest.timestamp, id: oldest.id };
    }
    group.came = {
      ...group.came,
      lastId: last?.id,
      peerId: raisedBy(group.came, "peer", peer),
      mentionId: raisedBy(group.came, "mention", mention),
      scanned: true,
    };
    await store.putGroup(group).catch(() => {});
  } else if (!group.came?.scanned) {
    group.came = {
      ...group.came,
      lastId: last?.id,
      peerId: raisedBy(group.came, "peer", peer),
      mentionId: raisedBy(group.came, "mention", mention),
      scanned: true,
    };
    await store.putGroup(group).catch(() => {});
  }
  return {
    ...summary,
    ...(last && { lastMessage: last }),
    ...(peer && { lastPeerMessage: peer }),
    ...(mention && { lastMentionMessage: mention }),
  };
}

/**
 * What `load` reads of a group's history in a run that starts no group (`NodeOptions.offline`, `deferGroups`): its
 * newest message, read from the newest back, for the list's order, as a 1:1 chat left unstarted reads its newest row.
 * The other marks and what the rest of the history gives a session are of no use to a run that takes and sends nothing.
 */
export async function loadNewest(marks: GroupMarks, store: Pick<GroupStore, "getMessages" | "getMessagePage">, groupId: string): Promise<void> {
  const { last } = await newestMarkedOf(store, MESSAGE_LINK(groupId), "", { last: true, peer: false, mention: false });
  if (last) marks.lastMessageAt.set(groupId, last.timestamp);
  marks.by.set(groupId, { last: last?.id });
  marks.mentions?.delete(groupId);
}

/** A group gone from this engine: its marks too. */
export function dropMarks(marks: GroupMarks, groupId: string): void {
  marks.lastMessageAt.delete(groupId); marks.lastPeerMessageAt.delete(groupId); marks.lastMentionAt.delete(groupId); marks.by.delete(groupId); marks.came?.delete(groupId);
  marks.mentions?.delete(groupId);
}

const countsInGroupMarks = (m: StoredMessage): boolean =>
  !m.event && !m.groupPay && !isHiddenPlsEscrowProtocolMessage(m);

/** A row that moves the group's "@": it named me as it came, not only since an edit (`mentionedByEdit`). */
const marksMention = (m: StoredMessage): boolean =>
  !!m.mentioned && !m.mentionedByEdit && !isHiddenPlsEscrowProtocolMessage(m);

/** The newest rows `load` reads the marks from: a group's last message, last of a member's, last mentioning me. */
export function newestMarked(history: StoredMessage[]): { last?: StoredMessage; peer?: StoredMessage; mention?: StoredMessage } {
  const said = history.filter(countsInGroupMarks);
  return { last: said[said.length - 1], peer: [...said].reverse().find(m => m.sender !== "me"), mention: [...history].reverse().find(marksMention) };
}

/** Rows `unmark` reads at a time from the newest back: the marks it moves back are almost always among the last few. */
export const UNMARK_PAGE = 64;
/**
 * Pages `unmark` reads from the newest back before it reads the whole history once: a mark with none older to go back
 * to (the group's only "@" taken back) read every page, 5 times the whole history at once (the CLI's store walks a
 * cursor row by row).
 */
export const UNMARK_PAGES = 4;

/**
 * `newestMarked` of a group's rows without `skip`, for the marks in `want` only: read a page at a time from the newest
 * back until each is found, where the whole history cost ~20 ms per 1,000 rows on each member's daemon for every delete.
 * Past `UNMARK_PAGES`, or with a store without pages, it reads the whole history.
 */
export async function newestMarkedOf(store: Pick<GroupStore, "getMessages" | "getMessagePage">, linkId: string, skip: string, want: { last: boolean; peer: boolean; mention: boolean }): Promise<ReturnType<typeof newestMarked>> {
  const whole = async () => newestMarked((await store.getMessages(linkId)).filter(m => m.id !== skip));
  if (!store.getMessagePage) return whole();
  const found: ReturnType<typeof newestMarked> = {};
  for (let before: { timestamp: number; id: string } | undefined, pages = 0; ; pages++) {
    if (pages === UNMARK_PAGES) return whole();
    const page = await store.getMessagePage(linkId, { limit: UNMARK_PAGE, before });
    for (const m of [...page.messages].reverse()) {
      if (m.id === skip) continue;
      if (countsInGroupMarks(m)) { found.last ??= m; if (m.sender !== "me") found.peer ??= m; }
      if (marksMention(m)) found.mention ??= m;
    }
    const oldest = page.messages[0];
    if (!page.more || !oldest || ((!want.last || found.last) && (!want.peer || found.peer) && (!want.mention || found.mention))) return found;
    before = { timestamp: oldest.timestamp, id: oldest.id };
  }
}

/**
 * A message deleted for everyone (WISP 400 § Delete for everyone: a tombstone does not count as unread or move the
 * chat): the marks it moved go back to the newest line still kept, as `load` reads them, and the record's `came` it
 * raised goes back with them (to when a line still kept came, `GroupMarks.came`). A mark a newer line moved stays, and the history is read only when the message moved one
 * (`markedBy`): removals go at the pace of edits. `history`: where the group's rows are, read from the newest back
 * until each mark to move is found (`newestMarkedOf`). True when `came` changed (the record is to be saved).
 * `mentionOnly`: an edit took my mention out of it: the message is still there, so only the "@" goes back.
 * The "@" goes back to the next one `marks.mentions` knows, still one on its row, with no read (`MentionsBack`).
 */
export async function unmark(marks: GroupMarks, group: Pick<StoredGroup, "came"> | undefined, groupId: string, history: Pick<GroupStore, "getMessages" | "getMessagePage" | "getMessage">, removed: StoredMessage, mentionOnly = false): Promise<boolean> {
  // Its arrival goes too (its "@" alone when it stays), whether it moved a mark or not. A mark its arrival holds goes
  // back with it, though a newer line is named as having moved it (`cameAgain`, after a restart).
  const arrived = marks.came?.get(groupId), gone = arrived?.get(removed.id);
  const held = (kind: keyof Arrival, map: Map<string, number>) => gone?.[kind] !== undefined && map.get(groupId) === gone[kind];
  const heldPeer = !mentionOnly && held("peer", marks.lastPeerMessageAt), heldMention = held("mention", marks.lastMentionAt);
  if (gone && mentionOnly) delete gone.mention;
  else if (gone) arrived!.delete(removed.id);
  const by = marks.by.get(groupId);
  const last = !mentionOnly && by?.last === removed.id, peer = heldPeer || (!mentionOnly && by?.peer === removed.id), mention = heldMention || by?.mention === removed.id;
  if (!by || !(last || peer || mention)) return false;
  // The "@" it goes back to, known: a row, null for none; undefined, to be read.
  const known = mention ? marks.mentions?.get(groupId) : undefined;
  let kept: StoredMessage | null | undefined;
  if (known?.ids[0] === removed.id && history.getMessage) {
    const next = known.ids[1];
    if (next === undefined) kept = known.all ? null : undefined;
    else {
      const row = await history.getMessage(MESSAGE_LINK(groupId), next).catch(() => undefined);
      if (row && row.id !== removed.id && marksMention(row)) kept = row;
    }
  }
  const read = last || peer || kept === undefined ? await newestMarkedOf(history, MESSAGE_LINK(groupId), removed.id, { last, peer, mention: mention && kept === undefined }) : {};
  const newest = kept === undefined ? read : { ...read, mention: kept ?? undefined };
  // One that came while it was read: what was read may not be the newest, and the next take-back reads again.
  if (mention && marks.mentions?.get(groupId) !== known) forgetMentions(marks, groupId);
  else if (mention && marks.mentions) {
    // What was read is the newest "@" there is, or that there is none (`newestMarkedOf` read to the oldest row).
    marks.mentions.set(groupId, kept !== undefined ? { ids: known!.ids.slice(1), all: known!.all }
      : newest.mention ? { ids: [newest.mention.id], all: false } : { ids: [], all: true });
  }
  const back = (map: Map<string, number>, row: StoredMessage | undefined) => { if (row) map.set(groupId, row.timestamp); else map.delete(groupId); };
  // The unread and the "@" go back to when the newest line kept came, never below a later arrival still kept: a line
  // handed to me late has its own (written) time in the history, before I last looked. The record keeps that moment
  // (`came`), as `load` reads it, or none where the line's own time says as much.
  const backCame = (map: Map<string, number>, row: StoredMessage | undefined, kind: keyof Arrival): { at?: number; id?: string } => {
    back(map, row);
    if (!row) return {};
    let at = row.timestamp, id = row.id;
    for (const [key, a] of arrived ?? []) if ((a[kind] ?? 0) > at) { at = a[kind]!; id = key; }
    if (at === row.timestamp) return { id };
    map.set(groupId, at);
    return { at, id };
  };
  let came = false;
  // The record names the line that raised each arrival (`raisedBy`); a mark this message did not move keeps its line.
  let peerId = group?.came?.peerId ?? by.peer, mentionId = group?.came?.mentionId ?? by.mention;
  if (last) back(marks.lastMessageAt, newest.last);
  if (peer) {
    const { at, id } = backCame(marks.lastPeerMessageAt, newest.peer, "peer");
    peerId = id;
    if (group && group.came?.peer !== at) { group.came = { ...group.came, peer: at }; came = true; }
  }
  if (mention) {
    const { at, id } = backCame(marks.lastMentionAt, newest.mention, "mention");
    mentionId = id;
    if (group && group.came?.mention !== at) { group.came = { ...group.came, mention: at }; came = true; }
  }
  const nextBy = { last: last ? newest.last?.id : by.last, peer: peer ? newest.peer?.id : by.peer, mention: mention ? newest.mention?.id : by.mention };
  marks.by.set(groupId, nextBy);
  if (group && (group.came?.lastId !== nextBy.last || group.came?.peerId !== peerId || group.came?.mentionId !== mentionId)) {
    group.came = { ...group.came, lastId: nextBy.last, peerId, mentionId };
    came = true;
  }
  return came;
}

/**
 * How often a group's link is looked at (`warmPollMs` for `warmMs` after it was handed out or someone
 * knocked: people open a link soon after it is shared, and in bursts), and a joiner knocks;
 * `slowKnockMs` once it has waited `patienceMs`. A minute, as a community's door (`knockWarmMs`): each warm
 * link reads 30 times a minute, so ten minutes of three links just shared took the app's whole relay budget.
 */
export interface EntryTimings { pollMs: number; warmPollMs: number; warmMs: number; knockMs: number; slowKnockMs: number; patienceMs: number }
const ENTRY_TIMINGS: EntryTimings = { pollMs: 5_000, warmPollMs: 2_000, warmMs: 60_000, knockMs: 5_000, slowKnockMs: 20_000, patienceMs: 2 * 60_000 };
/**
 * A link join nobody answers (the link replaced or turned off, the group deleted, its admin's app gone) knocks less
 * often the longer it waits, once past `patienceMs`: a fifth of the wait between knocks, up to this, but no longer than
 * the joins waiting need (`JOIN_KNOCKS_PER_MINUTE`), and never sooner than `slowKnockMs`. Under `KNOCK_TTL_MS`, so an
 * admin's app that comes back still finds the knock fresh. Every `slowKnockMs` for good, four such links took 27 of the
 * app's 30 relay requests a minute, 20 minutes on (bug hunt 1019-0904, 2026-10-20).
 */
export const JOIN_KNOCK_WAIT_MAX_MS = 150_000;
/** The knocks a minute that the link joins nobody answers take between them, an app's private groups and communities together. */
export const JOIN_KNOCKS_PER_MINUTE = 2;
/** A join counted as waiting (`countWaitingJoin`) and not counted again this long is gone (joined, given up, forgotten). */
const WAITING_JOIN_SEEN_MS = 10_000;
const waitingJoins = new WeakMap<object, Map<string, number>>();
/** Counts the link join of `groupId` among the waiting ones of `host`'s app while `waiting`, or no longer: how many there are. */
export function countWaitingJoin(host: object, groupId: string, now: number, waiting: boolean): number {
  let joins = waitingJoins.get(host);
  if (!joins) waitingJoins.set(host, joins = new Map());
  if (waiting) joins.set(groupId, now); else joins.delete(groupId);
  for (const [id, at] of joins) if (now - at > WAITING_JOIN_SEEN_MS) joins.delete(id);
  return joins.size;
}
/**
 * A link join nobody answered for this long in a run stops: no knock, no entry session reading the relays, and its row
 * says the link did not answer, with Try again (`Groups.accept`). The app's next start knocks again, for as long.
 * Knocking for good, a few links nobody would answer kept taking the relays' minute from the person's chats.
 */
export const JOIN_GIVE_UP_MS = 60 * 60_000;
/** The wait between a joiner's knocks, `waited` after it opened the link, one of `joins` waiting (`JOIN_KNOCK_WAIT_MAX_MS`). */
export function joinKnockWait(waited: number, timings: Pick<EntryTimings, "knockMs" | "slowKnockMs" | "patienceMs">, joins: number): number {
  if (waited <= timings.patienceMs) return timings.knockMs;
  const share = Math.round(joins * 60_000 / JOIN_KNOCKS_PER_MINUTE);
  return Math.max(timings.slowKnockMs, Math.min(JOIN_KNOCK_WAIT_MAX_MS, Math.round(waited / 5), share));
}
/**
 * A knock still in the record is written again only once it is this old. Everyone holding the link writes the same
 * Pkarr record, so a knock is read back before it is repeated: one that is there and fresh costs a read, not a read
 * and a write to every relay (a joiner waiting for an admin that is away spent its relays' minute on them, and its
 * edges then waited for it). Well under `KNOCK_TTL_MS`, with room for the two clocks to differ.
 */
export const KNOCK_REFRESH_MS = 30_000;
/**
 * How soon after writing its knock a joiner reads it back, and how much later a key reads than another (so two joiners
 * do not check and rewrite in step). Two joiners that open the link at the same moment both read the record, add their
 * knock and write: the later write replaces the earlier, whose joiner used to find out at its next knock, 5 s later,
 * and was let in 6 s after the other (2026-10-02).
 */
export const KNOCK_VERIFY_MS = 800;
const KNOCK_VERIFY_SPREAD_MS = 700;
/**
 * Knocks read back that soon in a row. A relay that still answers with the record from before the write (it has not
 * stored the packet yet, or serves a cached copy) would otherwise have the joiner write again every second: after
 * this many, the next look is at the knock's own pace, as before.
 */
export const KNOCK_VERIFIES = 2;
/** Entry sessions the admin runs at once; a joiner who does not finish in time is not answered again for a while. */
const MAX_PENDING_ENTRIES = 4;
const ENTRY_TIMEOUT_MS = 3 * 60_000;
/**
 * A link whose entry sessions keep timing out with nobody ever on the other side lets nobody in: anyone holding it can
 * write the knock record with keys no app holds, fresh each time, and they take the `MAX_PENDING_ENTRIES` places a
 * joiner is answered in. This many such sessions within `JAMMED_WINDOW_MS` tell the admin (`GroupView.entryJammed`),
 * whose new link reaches none of them; joiners who knock and close their app are a few.
 */
const JAMMED_ENTRIES = 8;
const JAMMED_WINDOW_MS = 15 * 60_000;
/** A joiner refused (its app cannot follow the group) is not answered again for this long. */
const REFUSED_FOR_MS = 10 * 60_000;
/**
 * A full group's admin answers a knock with `group-full` (WISP 902 § A full group): the same joiner at most this often
 * while there is no room, its side of the entry session closed `FULL_LINGER_MS` after. The joiner shows it is full for
 * `FULL_SAID_MS` after the last one (one answer missed included), then waits as before.
 */
const FULL_TELL_MS = 5 * 60_000;
const FULL_LINGER_MS = 5_000;
const FULL_SAID_MS = 2 * FULL_TELL_MS + 60_000;
/** Messages deleted for everyone a group remembers, so a copy that comes again stays gone: as many as a chat's deleted ids. */
export const MAX_REMOVED_IDS = 500;

/**
 * The removed ids with this one noted. Full, the oldest of the author who has the most goes (the one just noted's own on
 * a tie): a member's removals of messages that are not here, as many as they like, push out only their own.
 */
export function withRemovedId(ids: readonly string[], messageId: string): string[] {
  const next = [...ids, messageId];
  if (next.length <= MAX_REMOVED_IDS) return next;
  const authorOf = (id: string) => id.slice(0, Math.max(0, id.indexOf(":")));
  const counts = new Map<string, number>();
  for (const id of next) counts.set(authorOf(id), (counts.get(authorOf(id)) ?? 0) + 1);
  let most = authorOf(messageId);
  for (const [author, count] of counts) if (count > counts.get(most)!) most = author;
  next.splice(next.findIndex(id => authorOf(id) === most), 1);
  return next;
}

/**
 * A joiner whose entry session timed out (the relays failing, its app closed a moment) is answered again after this,
 * doubling with each timeout in a row up to `REFUSED_FOR_MS`: a slow network is no refusal.
 */
const ENTRY_RETRY_MS = 30_000;
/**
 * The welcome is on its way when the admin sends it; the session stays up a little for it to arrive. A joiner keeps
 * its side as long (unless its edge to the admin is up first): the admin says over it what it commits meanwhile.
 */
const ENTRY_LINGER_MS = 20_000;
/** A joiner's entry session, kept for its edges' signaling, goes this long after the admin's edge is up: frames on their way still arrive. */
const ENTRY_RELEASE_MS = 2_000;
/** Taken out of a group, my edges stay this long: as a hub, the commit that removed me is passed on over them. */
const REMOVED_LINGER_MS = 15_000;
/** How long the tombstone of a group I left waits for the admin to hear it. */
const LEFT_KEPT_MS = 7 * 24 * 60 * 60_000;
/**
 * Meanwhile, my leave is said again on its edges up, first this long after Leave: the one said then can be lost on the
 * wire. Each time after waits twice as long, up to `LEAVE_AGAIN_MAX_MS`: a hub passes on every copy that comes from
 * its member to all its other edges, the whole time the admin is away.
 */
const LEAVE_AGAIN_MS = 30_000;
const LEAVE_AGAIN_MAX_MS = 30 * 60_000;
/**
 * A tombstone the role reached (a hand-over that crossed my leave) hands it on this long after: a leave its giver said
 * right after its `role` commit (an admin's leave does) is heard first, so the role does not go back to a leaver.
 */
const LEFT_HAND_ON_MS = 1_000;
/** The commits of my chain since my leave said to the admin my leave follows, before the leave (it may lack them). */
const LEFT_COMMITS = 16;
/** How long a tombstone the role went on from stays after the commit removing it, for the leaves that followed the role to it. */
const LEFT_PASSED_ON_MS = 2 * 60_000;
/** Admin side: how long a contact invited over its chat is waited for. After, it holds no place and may be invited again. */
const INVITED_KEPT_MS = LEFT_KEPT_MS;
/** How long the admin keeps the edge to a member it removed while that member was away, to tell it (`StoredGroup.farewells`). */
export const FAREWELL_KEPT_MS = LEFT_KEPT_MS;
/**
 * Invitee side: an accept the admin has not answered with a welcome is said again this often while the inviter's chat
 * is up, and at once when it comes up, at most `ACCEPT_AGAINS` times each time it does (its app may have restarted).
 */
const ACCEPT_AGAIN_MS = 60_000;
const ACCEPT_AGAINS = 5;
/**
 * Admin side: a member let in over its chat, its edge not up, is sent its welcome again at most this often. The welcome
 * is the whole chain and the sealed secrets (megabytes, tens of ms to build); its app says its accept once a minute.
 */
const REWELCOME_MS = ACCEPT_AGAIN_MS / 2;
/** Invitee side: the invitations one contact chat may have waiting here at a time. More are answered as declined. */
const MAX_INVITATIONS_PER_CHAT = 4;
/** Invitee side: the invitations that may wait here at a time, all contact chats together. More are not kept. */
const MAX_WAITING_INVITATIONS = 32;
/** Other groups kept beside one under its id (`StoredGroup.others`), at most; an invitation past them is declined. */
const MAX_OTHER_GROUPS = 4;
/** Invitee side, removed and invited again: the chat that let me into the group I kept, if it is its admin's. */
const keptAdminChat = (kept?: StoredGroup): string | undefined => {
  const admin = kept?.state && rosterAdmin(kept.state.chain[kept.state.chain.length - 1].m);
  return admin ? kept.contacts?.[admin] : undefined;
};
/**
 * Removed and invited back, I come in under a new member key: the keys I held in the group I kept (`kept`), each time
 * I was in it, so the apps still read the lines its history has under them as mine.
 */
function myFormerKeys(kept: StoredGroup | undefined): string[] {
  return kept?.state ? [...new Set([...kept.myFormerKeys ?? [], identityFromSeedB64(kept.state.seedB64).pubKeyZ32])] : [];
}
/**
 * Removed and invited back (`myFormerKeys`): the first epoch whose roster holds the member key I hold now, which is new.
 * Every message of an earlier epoch was kept from before: an edit or a deletion for everyone of it goes only to that
 * epoch's members (`GroupSession.sendEdit`), and I am none of them under this key, nor hold its secret any more.
 * Read from the chain the session holds (its index is the epoch), so nothing is stored or said for it.
 */
function keptBeforeOf(group: StoredGroup, session: GroupSession): { keptBefore?: number } {
  if (!group.myFormerKeys?.length) return {};
  const e = session.state.chain.findIndex(c => !!c && rosterHas(c.m, session.myKey));
  return e > 0 ? { keptBefore: e } : {};
}
/** What an invitation says of its group, kept as a claim within what a group can be: an epoch from 0, a roster of 1 to the most a group holds. */
function invitationClaims(frame: Record<string, unknown>): { e: number; n: number } {
  const e = Number.isSafeInteger(frame.e) ? frame.e as number : 0, n = Number.isSafeInteger(frame.n) ? frame.n as number : 1;
  return { e: Math.max(e, 0), n: Math.min(Math.max(n, 1), GROUP_MEMBER_CAP.max) };
}
/** Members removed while away that an admin waits for, per group: each costs an edge that looks for its member. */
const MAX_FAREWELLS = 8;
/**
 * Syncs of a removed member answered with the commits it lacks, per farewell: it needs one. Counted per answer, however
 * many slices it goes in; a sync while one still goes out is not counted (`farewellSync`).
 */
const FAREWELL_ANSWERS = 3;
/** Who an answer to a removed member's sync goes to (`Groups.farewellAnswers`): its group and its key. */
const farewellTo = (groupId: string, key: string) => `${groupId} ${key}`;
/**
 * The commit of epoch `e` for a removed member, with no secret: with the admin's `left` mark on a removal of someone who
 * left on their own, or its app says that the admin removed them (WISP 902 § Admission and departure).
 */
function farewellCommit(groupId: string, session: GroupSession, e: number): GroupEdgeFrame {
  const left = session.state.leftMarks?.[e];
  return { t: "group-commit", g: groupId, commit: session.state.chain[e], ...(left ? { left } : {}) };
}
/** The edge kept to a removed member closes this long after its connection first opened, told or not. */
export const FAREWELL_OPEN_MS = 60_000;
/**
 * While a member is unreachable, how often a mesh member asks one member it is connected to (in turn) for what that
 * one received and it did not: messages sent where the two of them were cut apart (WISP 902 § Catch-up).
 */
export const MESH_GOSSIP_MS = 60_000;
/**
 * A member that handed on some of the messages a sync named missing (32 at most, `GROUP_LIMITS.miss`) is asked for the
 * next ones this long after, not at the next gossip turn: within the 8 syncs a minute a member answers.
 */
export const MESH_GAP_AGAIN_MS = 10_000;
/**
 * A member whose messages were just asked of another (`Groups.askOf`) is told where I am only once that one's answer
 * has come: no message of it for this long and none of its frames still waiting to be handled here, or
 * `MESH_SYNC_HOLD_MAX_MS` after it was asked with none waiting. Told at once, its own
 * answer raced the other's, which holds the same messages among everyone's in the order they were written, and a
 * member back in a group of five read each member's lines apart, the newest above older ones (WISP 902 § Catch-up).
 * A message of the answer is one written before the asking: what the member writes meanwhile is no reason to wait, so
 * the longest wait only has to cover a whole answer (the 256 messages a member keeps for the others and its own last
 * 32) at the pace of a phone with a long history, 600 ms a frame. At ten seconds, an answer of 200 messages at four a
 * second was cut at the 40th, and the others' newest lines landed above what was still coming.
 */
export const MESH_SYNC_HOLD_MS = 1_500;
export const MESH_SYNC_HOLD_MAX_MS = 180_000;
/** What a mesh member asked others for, for one reachable member some of whose messages never reached it (`Groups.gapsOf`). */
interface GapAsk { mark: string; of: Set<string>; noticed?: number; at?: number; last?: { via: string; at: number; asked: Record<string, number[]> }; own?: { at: number; asked: Record<string, number[]> } }
/** Where a member's gossip turns start among the members it is connected to: a number of its own, from its key. */
const gossipStart = (key: string) => { let n = 0; for (let i = 0; i < key.length; i++) n = (n * 31 + key.charCodeAt(i)) >>> 0; return n; };
/** How often the edges a mesh roster asks for are checked against the ones that exist (one that failed to open is tried again). */
const RECONCILE_MS = 30_000;
/** A member back after this long unreachable is announced to the others (`group-here`), unless someone already did. */
const HERE_AFTER_MS = 60_000;
/** A `group-here` about the same member makes its edge look fast at most this often. */
const EXPECT_AGAIN_MS = 30_000;
/**
 * Hints acted on per group and minute, whoever they name: fast looks spend the relays' budget every chat of the app
 * shares, so a member saying everyone is back every 30 s cannot keep all of my edges polling fast.
 */
const HERE_PER_MINUTE = 4;

/**
 * How much slower a mesh member looks at its edges' Pkarr records than a chat would, for a group of `members`: one
 * edge per other member, and each app has about 30 requests a minute per relay (20 for background looks). Up to
 * eight members, as a chat. Past that, a connected edge (its data link carries everything; Pkarr only notices a
 * re-offer) slows in proportion, and an edge to someone away (read to notice them come back) by the square root:
 * at 32 members, every four minutes and every minute, so 31 edges cost about 8 reads a minute when everyone is here
 * and 32 when nobody is. Whoever reaches a member coming back first tells the others (`group-here`), who then look
 * fast for it (WISP 902 § Cost per member).
 */
export function meshEdgeScale(members: number, connected = true): number {
  const ratio = Math.max(1, (members - 1) / LEGACY_GROUP_MEMBERS);
  return connected ? ratio : Math.sqrt(ratio);
}
/** A mesh edge's poll pace, read live: it follows the group's size as members come and go. */
export function meshEdgeIntervals(base: PollIntervals, members: () => number): PollIntervals {
  return {
    active: base.active, idle: base.idle, fast: base.fast,
    get background() { return Math.round(base.background * meshEdgeScale(members(), false)); },
    get connected() { return Math.round(base.connected * meshEdgeScale(members())); },
  };
}

/**
 * Every private group this peer is in, or was invited to: their sessions
 * (`GroupSession` in core), the pairwise edges that carry them, and the
 * admission exchange that runs on contact chats. Edges are ordinary paired
 * links the engine starts like any other, marked with the group and member
 * they belong to; this class decides which must exist.
 */
export class Groups {
  private readonly stored = new Map<string, StoredGroup>();
  private readonly sessions = new Map<string, GroupSession>();
  /** Per private group, the rows that hold the frame their message came in (`StoredMessage.frame`), oldest first, and what each counts for. */
  private readonly framesKept = new Map<string, { id: string; bytes: number }[]>();
  /** Contacts (chat ids, kept in `StoredGroup.invited`) and entry sessions I invited to each group, until they answer. */
  private readonly invited = new Map<string, Set<string>>();
  /** Per group id, the link open under way (`joinByLink`): one more for the same id waits for it. */
  private readonly opening = new Map<string, Promise<unknown>>();
  /** Invitee side: when my accept of each invitation was last said, how many times since the inviter's chat came up, and whether it was down. */
  private readonly acceptSaid = new Map<string, { at: number; n: number; down?: boolean; unanswered?: boolean }>();
  private readonly lastRoster = new Map<string, Roster>();
  /** Each group's status and newest commit as its history last said them: a line per change of either, never one again. */
  private readonly lastTold = new Map<string, { status: GroupSession["status"]; top: GroupSession["top"] }>();
  private readonly lastMessageAt = new Map<string, number>();
  /** The latest message from another member, per group: what makes it unread in the list. */
  private readonly lastPeerMessageAt = new Map<string, number>();
  /** The latest message that names me, per group (the chat list's "@" while it is unread). */
  private readonly lastMentionAt = new Map<string, number>();
  /** The maps above, what moved them last (`markCame`, `unmark`), and the "@"s the mark goes back to. */
  private readonly marks: GroupMarks = { lastMessageAt: this.lastMessageAt, lastPeerMessageAt: this.lastPeerMessageAt, lastMentionAt: this.lastMentionAt, by: new Map(), mentions: new Map() };
  private reconciling = Promise.resolve();
  /** Admin side: joiners with an entry session open, per group: member key → since when. */
  private readonly pendingEntries = new Map<string, Map<string, number>>();
  /** Admin side: of those, the ones whose other side was seen, once and for as long as they are open, per group. */
  private readonly entriesSeen = new Map<string, Set<string>>();
  /** Admin side: when entry sessions nobody was ever on the other side of timed out, per group (`JAMMED_ENTRIES`). */
  private readonly unansweredEntries = new Map<string, number[]>();
  /** Admin side: member keys whose entry did not finish, not answered again until then. */
  private readonly refused = new Map<string, number>();
  /** Admin side: entry sessions of a member key that timed out in a row, and when the last did. */
  private readonly entryTimeouts = new Map<string, { count: number; at: number }>();
  /** Admin side: joiners told the group has no room (`group-full`), per group: member key → when. */
  private readonly fullTold = new Map<string, Map<string, number>>();
  /** Admin side: entry sessions a `group-full` went over, closed at `until`. */
  private readonly fullClosing = new Map<string, { groupId: string; until: number }>();
  /** Joiner side: the last `group-full` the admin's app answered with, and when. */
  private readonly toldFull = new Map<string, { n: number; max: number; update: boolean; at: number }>();
  private readonly lastPoll = new Map<string, number>();
  /** Admin side: when a link nobody is using was last read. Those links share one `pollMs` between them, read in turn. */
  private lastQuietPoll = 0;
  /** Admin side: until when the relays' budget holds back reads of a group's link (`pollKnocks`). */
  private readonly knocksHeldUntil = new Map<string, number>();
  /** Admin side: until when a group's link is looked at the warm pace. */
  private readonly warmUntil = new Map<string, number>();
  private readonly lastKnock = new Map<string, number>();
  /** Joiner side: when a knock just written is read back (`KNOCK_VERIFY_MS`); none once it was found there. */
  private readonly knockCheckAt = new Map<string, number>();
  /** Joiner side: knocks written in a row without one found in the record since (`KNOCK_VERIFIES`). */
  /** Joiner side: since when this run knocks with nobody answering (`JOIN_GIVE_UP_MS`), and the joins it gave up. */
  private readonly knockingSince = new Map<string, number>();
  private readonly gaveUp = new Set<string>();
  private readonly knockRewrites = new Map<string, number>();
  /** Per group, members met over their admission a moment ago: their edge is opened expecting them. */
  private readonly justMet = new Map<string, Set<string>>();
  /**
   * Admin side: joiners let in through the link whose entry session is still open, per group: member key → link id.
   * Until the edge to one of them is up, a commit made meanwhile (the next joiner's admission) goes to it over that
   * session: it would otherwise seal what it writes for a roster that is no longer the group's, and whoever was let
   * in since could never read it (two people open the link together, both say hello, one never sees the other's).
   */
  private readonly welcomed = new Map<string, Map<string, string>>();
  /** Joiner side: the entry session I was let in through, kept until my edge to the admin is up or `until`. */
  private readonly lingering = new Map<string, { linkId: string; admin: string; until: number }>();
  /** Joiner side: groups whose knock is published, for the stage the joiner is shown. */
  private readonly knocked = new Set<string>();
  /** Joiner side: groups whose knock record held others' fresh knocks when I last read it (`othersKnocked`). */
  private readonly othersKnocked = new Set<string>();
  /**
   * Per mesh group, the member each unreachable member's messages were asked of (in a sync): asked of one member at a
   * time, not of everyone whose edge opens, so a member coming back is not sent the same messages by every other.
   */
  private readonly relayAsked = new Map<string, Map<string, { via: string; at: number }>>();
  /**
   * Per mesh group, the members whose edge opened while their messages were being handed on by another (`holdSync`):
   * whom, and when it was asked. Their sync goes once that answer has come.
   */
  private readonly syncHeld = new Map<string, Map<string, { via: string; at: number }>>();
  /**
   * Per mesh group, the members told where I am since their edge came up (`edgeReady`), forgotten when a tick sees it
   * down. One whose edge is up but not told yet opened in the same moment as the one being told: it is asked of that
   * one, as if its edge were still down (`askOf`), and no gossip turn or ask for gaps goes to it before it is told.
   */
  private readonly told = new Map<string, Set<string>>();
  /** Per mesh group and member, when a message last came over its edge (its own, or one it handed on). */
  private readonly lastHanded = new Map<string, Map<string, number>>();
  /** Admin side, per group and member let in: when its welcome was last sent again, over its chat or the link (`REWELCOME_MS`). */
  private readonly rewelcomed = new Map<string, Map<string, number>>();
  private readonly lastGossip = new Map<string, number>();
  /**
   * Per mesh group, each reachable member some of whose messages never reached me (`GroupSession.lacking`): what was
   * missing when it was asked for, and of whom since. Each connected member once until that changes, so messages nobody
   * holds any more are not asked for every gossip turn. `last`: the latest ask, its member and the numbers it named.
   */
  private readonly gapsAsked = new Map<string, Map<string, GapAsk>>();
  /**
   * Per mesh group and member, per epoch: the number up to which nobody holds what never reached me (`gapsSettle`).
   * The member list stops counting those; they are still asked of a member that connects later.
   */
  private readonly gapsGone = new Map<string, Map<string, Record<string, number>>>();
  /** Per mesh group, when `gapsAgain` last looked: every half `MESH_GAP_AGAIN_MS`, not every tick. */
  private readonly gapsLooked = new Map<string, number>();
  /** Per mesh group: member key → since when its edge to me is down, and when someone last told me it is here. */
  private readonly downSince = new Map<string, Map<string, number>>();
  private readonly hereHeard = new Map<string, Map<string, number>>();
  /** Per mesh group, when the last `group-here` hints were acted on (at most `HERE_PER_MINUTE` a minute). */
  private readonly hereActed = new Map<string, number[]>();
  private gossipTurn = 0;
  /** The clock of the last tick (the engine's, or a simulation's); the wall clock before the first. */
  private tickNow = 0;
  private now(): number { return this.tickNow || Date.now(); }
  private lastReconcile = 0;
  private ticking = false;
  /** Community groups (`group-community/1`) live in their own engine; this class routes to it. */
  readonly communities: Communities;
  /** My messages and edits an edge of a private group took. */
  private readonly frames = new FramesTaken((groupId, key) => this.frameTaken(groupId, key));
  /** Of those, the ones said on an edge: counted once the member's app handled them. */
  private readonly handledTakes: HandledTakes;
  /** Each member's messages in the order that member wrote them, though catch-up answers race (WISP 400, requirement 10). */
  private readonly authorOrder: GroupAuthorOrder;
  /** The lines of each history among the messages of their moment (`GroupLineOrder`). */
  private readonly lineOrder: GroupLineOrder;
  /** Hubs of the private groups past 16 members (WISP 902 · Group Mesh § Hubs). */
  private readonly hubs: MeshHubs;
  /** Groups whose edges are being reconciled because their hubs changed: one at a time. */
  private readonly hubReconcile = new Set<string>();
  /** Each private group's hubs as its view marks them, at the last tick (`hubsTick`): a change asks for its view again. */
  private readonly hubsShown = new Map<string, string>();
  /** Groups a commit took me out of, and when: their edges close `REMOVED_LINGER_MS` later. */
  private readonly removedAt = new Map<string, number>();
  /** Who is typing in each private group, and this side's word there (WISP 902 · Group Mesh § Typing). */
  private readonly typings: GroupTypings;
  /** Who is in each private group's call without a call node, and this side's part in it (WISP 603). */
  private readonly meshCalls: GroupMeshCalls;
  /** A member's pins taken per window in a private group (group and member key). */
  private readonly pinPaces = new Map<string, ReactionWindow>();
  /** Per group and member key, the newest pin frame its window dropped, read once the window has room (`pinsHeldTick`). */
  private readonly pinsHeld = new Map<string, { pin: WirePin; frame: unknown }>();
  /** Records whose removals changed and wait to be written (`saveSoon`), by group. */
  private readonly unsaved = new Map<string, StoredGroup>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Edge signaling through members (WISP 902 · Group Mesh § Signaling through members). */
  private readonly signals: MeshSignals;
  /** Files and voice messages in every group, private or community (WISP 503 · Group Files). */
  readonly files?: GroupFileDesk;

  /** Where groups are written, private or community: a message writes the group's small row, a commit its record too (`GroupRows`). */
  private readonly rows: GroupRows;
  private readonly store: GroupStore;

  constructor(private readonly host: GroupsHost, store: GroupStore = db, private readonly timings: EntryTimings = ENTRY_TIMINGS, communityTimings: CommunityTimings = COMMUNITY_TIMINGS, random?: () => number, hubTimings: MeshHubTimings = MESH_HUB_TIMINGS) {
    this.rows = new GroupRows(store);
    this.store = this.rows.store;
    this.handledTakes = new HandledTakes(this.frames, host);
    this.communities = new Communities(host, this.store, communityTimings, random);
    this.hubs = new MeshHubs(host, { stored: id => this.stored.get(id), save: group => { if (this.stored.get(group.id) === group) void this.store.putGroup(group).catch(() => {}); } }, hubTimings);
    this.typings = new GroupTypings(host);
    this.meshCalls = new GroupMeshCalls(host, () => this.now());
    this.communities.calls = this.meshCalls;
    this.communities.frameTaken = (groupId, key) => this.frameTaken(groupId, key);
    this.communities.editCarried = (groupId, frame, key) => this.editCarried(groupId, frame, key);
    // Rows placed again: the "@"s `MentionsBack` keeps may no longer go newest first.
    const placedAgain = host.placeAgain && (async (linkId: string, ids: readonly string[]) => {
      try { await host.placeAgain!(linkId, ids); } finally { forgetMentions(this.marks, linkId.slice(MESSAGE_LINK("").length)); }
    });
    // A member some of whose messages are still on their way (and not known gone): its rows wait for them.
    this.lineOrder = new GroupLineOrder({ placeAgain: placedAgain }, linkId => {
      const groupId = linkId.slice(MESSAGE_LINK("").length), session = this.sessions.get(groupId);
      // Only messages of an epoch before the current one go above a line.
      return !!session && [...session.lacking().keys()].some(sender => this.onTheirWay(groupId, sender, session.epoch));
    });
    // What it places again, the line order follows: the places are taken before anything is awaited.
    const placeAgain = placedAgain && (async (linkId: string, ids: readonly string[]) => {
      const done = placedAgain(linkId, ids);
      this.lineOrder.moved(linkId, ids, this.now());
      await done;
    });
    // In any epoch: across a join, the older messages a catch-up hands on are in the epoch before.
    this.authorOrder = new GroupAuthorOrder({ placeAgain }, MESSAGE_LINK, (groupId, sender) => this.onTheirWay(groupId, sender));
    this.signals = new MeshSignals(host, { session: id => this.sessions.get(id), stored: id => this.stored.get(id), now: () => this.now() });
    const files = host.groupFiles;
    if (files) {
      this.files = new GroupFileDesk({
        ...files,
        send: (linkId, frame) => { try { host.sendOnLink(linkId, frame); return true; } catch { return false; } },
        edges: groupId => host.edges(groupId),
        ready: linkId => host.linkReady(linkId, GROUP_VERSION_FILES),
        membership: groupId => this.fileMembership(groupId),
        out: groupId => this.fileOut(groupId),
        sendApp: (groupId, frame) => this.communities.sendApp(groupId, frame),
        // The desk writes only `transfers`: no chat's or group's view to build again.
        changed: delayMs => host.transfersChanged ? host.transfersChanged(delayMs) : host.emit(delayMs),
        now: () => this.now(),
      });
      this.communities.files = this.files;
    }
  }

  /**
   * Writes what the private groups' sessions and the communities' still have to save (`GROUP_LIMITS.saveWithinMs`, a
   * second), and the removals taken since the last save (`saveSoon`): the app is stopping.
   */
  async flush(): Promise<void> { await Promise.allSettled([...[...this.sessions.values()].map(session => session.flush()), this.communities.flush(), this.saveUnsaved()]); }

  /**
   * A group's record written within `GROUP_LIMITS.saveWithinMs`, for what may change many times a second (a catch-up
   * hands back up to 256 removals): it holds the group's whole state (a community's chain and store), not worth writing each time.
   */
  private saveSoon(group: StoredGroup): void {
    this.unsaved.set(group.id, group);
    this.saveTimer ??= setTimeout(() => { this.saveTimer = undefined; void this.saveUnsaved().catch(() => {}); }, GROUP_LIMITS.saveWithinMs);
  }

  private async saveUnsaved(): Promise<void> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    const due = [...this.unsaved.values()];
    this.unsaved.clear();
    // A group forgotten (or joined again) since is not written back.
    for (const group of due) if (this.record(group.id) === group) await this.store.putGroup(group);
  }

  /**
   * `asItIs`: a copy that must stay as it was stored (limited mode, WISP 06), so nothing left over is cleared from it.
   * `newestOnly`: a run that starts no group (`NodeOptions.offline`, `deferGroups`) reads each history's newest message
   * alone (`loadNewest`): read whole, 50,000 rows in a group cost every `status`, `chat history` or `chat send` 0.4 s
   * and 80 MB.
   * `read`: every record as the caller just read it from this store (the engine's start), so none is read and opened
   * twice; this takes them over and changes them.
   */
  async load(asItIs = false, newestOnly = false, read?: StoredGroup[]): Promise<void> {
    const all = read ?? await this.store.getGroups();
    await this.rows.load(all);
    await this.communities.load(all.filter(g => g.community || g.joining), newestOnly);
    for (const group of all.filter(g => !g.community && !g.joining)) {
      this.stored.set(group.id, group);
      if (newestOnly) {
        if (group.state) this.attach(group.state);
        if (group.invited) this.invited.set(group.id, new Set(Object.keys(group.invited)));
        await loadNewest(this.marks, this.store, group.id);
        continue;
      }
      const link = MESSAGE_LINK(group.id);
      if (this.store.getFramedMessages && this.store.getMessageSummary && this.store.getMessagePage) {
        const [framed, summary, recent] = await Promise.all([
          this.store.getFramedMessages(link),
          this.store.getMessageSummary(link, { scanLimit: GROUP_SUMMARY_SCAN }),
          this.store.getMessagePage(link, { limit: GROUP_BOOT_WINDOW }),
        ]);
        this.framesKept.set(group.id, framed.map(m => ({ id: m.id, bytes: frameBytes(m.frame as GroupMessageFrame) })));
        if (group.state) this.attach(group.state, framed.map(m => m.frame as GroupMessageFrame));
        if (!this.sessions.get(group.id)?.rowsRead) await this.backfillOwnRows(group.id, recent);
        if (group.invited) this.invited.set(group.id, new Set(Object.keys(group.invited)));
        const resolvedSummary = await resolveSummaryMarks(this.store, link, group, summary);
        loadMarksFromSummary(this.marks, group, resolvedSummary);
        await this.host.loaded?.(group.id, recent.messages, recent.more);
        continue;
      }
      // Messages only, as while the app runs: a membership line or a payment's note moves neither the list nor unread.
      const history = await this.store.getMessages(link);
      const framed = history.filter(m => m.frame);
      this.framesKept.set(group.id, framed.map(m => ({ id: m.id, bytes: frameBytes(m.frame as GroupMessageFrame) })));
      // The session hands on from the frames its messages' rows hold (`StoredMessage.frame`), not from its own record.
      if (group.state) this.attach(group.state, framed.map(m => m.frame as GroupMessageFrame));
      // My counter goes above every row of mine stored here: one an older app stored before it was killed mid-send. Read
      // once: the state keeps what they hold (`GroupState.rowHigh`).
      if (!this.sessions.get(group.id)?.rowsRead) this.ownRows(group.id, history);
      if (group.invited) this.invited.set(group.id, new Set(Object.keys(group.invited)));
      loadMarks(this.marks, group, history);
      await this.host.loaded?.(group.id, history);
    }
    for (const id of this.sessions.keys()) this.reconcileEdges(id);
    await this.files?.load(all.map(g => g.id));
    if (!asItIs) await this.files?.sweep(all.map(g => g.id));
    // An admission in flight did not survive the restart: its joiner knocks again. A joiner keeps its side.
    for (const group of this.stored.values()) for (const [, linkId] of this.host.entries(group.id)) {
      if (!group.invitation?.entry || group.invitation.linkId !== linkId) await this.host.closeEdge(linkId);
    }
  }

  /** The pins taken per window from one member's edge in a private group, as a paired chat's session limits them. */
  private pinPace(groupId: string, member: string): ReactionWindow {
    const key = `${groupId}\n${member}`;
    let pace = this.pinPaces.get(key);
    if (!pace) this.pinPaces.set(key, pace = new ReactionWindow(PIN_LIMITS.receive, PIN_LIMITS.windowMs));
    return pace;
  }

  /** A group's pin now (WISP 400 § Pinned message), the latest one taken, unpinned or not. */
  pinOf(groupId: string): StoredPin | undefined { return this.record(groupId)?.pin; }

  /**
   * The pin said over an edge as it opens. One naming a message deleted for everyone goes as what it is shown as, an
   * unpin at its number, signed by me: as it was kept, a member let in after the deletion (or back after a removal)
   * never got the deletion and would show a pin its members do not; said as nothing, a member away since kept an older
   * pin for good (its number below this one, so the others refuse it when it says it). An unpin by someone no longer in
   * the roster goes the same way, the one their pin was dropped to as much as their own: kept unsigned, or signed by a
   * key no member takes now, it reached nobody, and a member away when they replaced the pin kept the older one.
   */
  pinToSay(groupId: string): StoredPin | undefined {
    const kept = this.pinOf(groupId);
    if (!kept || !(this.pinGone(groupId) || this.formerUnpin(groupId))) return kept;
    const frame = this.pinFrame(groupId, { id: "", n: kept.n });
    return frame ? { id: "", n: kept.n, by: kept.by, at: kept.at, k: frame.k, sig: frame.sig } : undefined;
  }

  /**
   * The group's pin as it is shown: one naming a message deleted for everyone is unpinned (no `id`), its number kept.
   * What an unpin goes by, so a pin shown gone is not removed again. So is one naming a message I kept from before I
   * was removed and invited back (`GroupView.keptBefore`): its deletion for everyone would never reach me, and the pin
   * would stay here alone, over a text the others may have changed since.
   */
  pinShown(groupId: string): StoredPin | undefined {
    const kept = this.pinOf(groupId);
    if (!kept || !(this.pinGone(groupId) || this.pinKeptFromBefore(groupId))) return kept;
    const { messageId: _m, k: _k, sig: _s, ...shown } = kept;
    return { ...shown, id: "" };
  }

  /** Keeps a pin when it is newer than the group's (the last pin wins), or completes an unsigned synced pin with its signature: true when kept. */
  async setPin(groupId: string, pin: StoredPin): Promise<boolean> {
    const group = this.record(groupId);
    const completesSig = Boolean(pin.sig && group?.pin && !group.pin.sig && group.pin.id === pin.id && group.pin.n === pin.n);
    if (!group || (!pinIsNewer(group.pin, pin) && !completesSig)) return false;
    group.pin = pin;
    await this.store.putGroup(group);
    this.host.emit(undefined, groupId);
    return true;
  }

  /** A pin kept before its message came names the row now, while it is still the group's pin (none taken meanwhile). */
  async pinRowCame(groupId: string, pin: StoredPin, messageId: string): Promise<void> {
    const group = this.record(groupId);
    if (!group || group.pin !== pin || pin.messageId) return;
    group.pin = { ...pin, messageId };
    await this.store.putGroup(group);
    this.host.emit(undefined, groupId);
  }

  record(groupId: string): StoredGroup | undefined { return this.isCommunity(groupId) ? this.communities.record(groupId) : this.stored.get(groupId); }

  /**
   * Raises my highest reaction number the group keeps (`StoredGroup.reactionsLast`) to `n`, written with the next save.
   * `known`: only where it keeps one already (a number synced from my other device: one that keeps none is read whole).
   */
  keepReactionsLast(groupId: string, n: number, known = false): void {
    const group = this.record(groupId);
    if (!group || (known && group.reactionsLast === undefined) || n <= (group.reactionsLast ?? -Infinity)) return;
    group.reactionsLast = n;
    this.saveSoon(group);
  }

  /** My rows with an edit to say in a private group, as it keeps them (`StoredGroup.pendingEdits`); none in a community. */
  pendingEdits(groupId: string): readonly string[] | undefined { return this.stored.get(groupId)?.pendingEdits; }

  /**
   * Keeps them (undefined: none kept, read whole the next run): their row alone (`GroupRows`). Written now when the list
   * gains an id or goes undefined, as the row it names is written next and a list without it would be believed for good;
   * with the next save when ids only go (one said already costs a read of its row).
   */
  async keepPendingEdits(groupId: string, ids: readonly string[] | undefined): Promise<void> {
    const group = this.stored.get(groupId), was = group?.pendingEdits;
    if (!group || JSON.stringify(was) === JSON.stringify(ids)) return;
    if (ids) group.pendingEdits = [...ids]; else delete group.pendingEdits;
    if (!ids || ids.some(id => !was?.includes(id))) await this.store.putGroup(group);
    else this.saveSoon(group);
  }

  /**
   * Keeps when I joined a private group under my member key `key` (`StoredGroup.joinedUnder`), read from its history,
   * written with the next save. Not when I hold another key by now (invited back while it was read).
   */
  keepJoined(groupId: string, key: string, at: number): void {
    const group = this.stored.get(groupId);
    if (!group || this.sessions.get(groupId)?.myKey !== key || (group.joinedUnder?.key === key && group.joinedUnder.at === at)) return;
    group.joinedUnder = { key, at };
    this.saveSoon(group);
  }

  saveGroupLight(groupId: string): void {
    const group = this.record(groupId);
    if (group) this.saveSoon(group);
  }

  views(): GroupView[] {
    return [...this.meshViews(), ...this.communities.views()].map(view => this.withRemovals(this.pinned(view)))
      .sort((a, b) => Math.max(b.lastMessageAt, b.createdAt) - Math.max(a.lastMessageAt, a.createdAt));
  }

  /**
   * One group's view, as `views()` makes it, without building every other group's: the engine's native-listener
   * decisions read it per edge, and all groups' views per edge grew with groups × members squared.
   */
  view(groupId: string): GroupView | undefined {
    const view = this.isCommunity(groupId) ? this.communities.view(groupId) : this.meshView(this.stored.get(groupId));
    return view && this.withRemovals(this.pinned(view));
  }

  /** Whether this profile holds the group: listed here (`view`), as it is until it is left or deleted (`historyGone`). */
  holds(groupId: string): boolean { return !!this.view(groupId); }

  private pinned(view: GroupView): GroupView {
    // The pinned message was deleted for everyone: nothing of it stays, its pin neither (agents#1646). The pin is kept
    // as it came, so the same pin said again (a catch-up) is no newer, and shown as unpinned.
    const pin = pinView(this.pinShown(view.id));
    return pin ? { ...view, pin } : view;
  }

  /** My removals no member took yet, while I am in the group: leaving or deleting the group drops them with its record. */
  private withRemovals(view: GroupView): GroupView {
    const pending = view.status === "active" ? this.removalsPending(view.id) : 0;
    return pending ? { ...view, removalsPending: pending } : view;
  }

  /**
   * How many of my removals in a group no member (or hub) took yet: not handed to the group (`Removal.pending`), or
   * handed while no edge was open (`Removal.reached`). A removal kept before that flag counts as reached.
   */
  removalsPending(groupId: string): number {
    return this.removalsWaiting(groupId).length;
  }

  /**
   * `removalsPending`'s removals: in a private group, only those a member still in it can take (`editHasReaders`). One
   * nobody left can open (deleted while alone in the group, its readers gone, its epoch's key gone) waits for nothing.
   */
  private removalsWaiting(groupId: string): Removal[] {
    const session = this.isCommunity(groupId) ? undefined : this.sessions.get(groupId);
    return this.removals(groupId).filter(r => (r.pending || r.reached === false) && (!session || session.editHasReaders(r.id)));
  }

  /**
   * My frame `key` was taken by an edge: a removal of mine it carries reached the group, and is no longer counted. `key`
   * is its `editKey`, or (a community's, after a restart forgot what the frame carried) the frame's id (`Removal.frame`).
   */
  private frameTaken(groupId: string, key: string): void {
    const group = this.record(groupId), removal = group?.removals?.find(r => r.reached === false && (editKey(r.id, r.e) === key || r.frame === key));
    if (!group || !removal) return;
    const { reached: _reached, frame: _frame, ...reached } = removal;
    group.removals = group.removals!.map(r => r === removal ? reached : r);
    this.saveSoon(group);
    this.host.emit(undefined, groupId);
  }

  /** A community's edit of mine went in my frame `frame`: a removal not reached yet keeps that id, across restarts. */
  private editCarried(groupId: string, frame: string, key: string): void {
    const group = this.record(groupId), removal = group?.removals?.find(r => r.reached === false && editKey(r.id, r.e) === key);
    if (!group || !removal || removal.frame === frame) return;
    group.removals = group.removals!.map(r => r === removal ? { ...removal, frame } : r);
    this.saveSoon(group);
  }

  /** Whether the group's pin names a message its author deleted for everyone (shown as unpinned: `pinned`). */
  private pinGone(groupId: string): boolean {
    const record = this.record(groupId), kept = record?.pin;
    return !!kept?.id && !!record?.removedIds?.some(id => id === kept.id || id === kept.messageId);
  }

  /** Whether the group's pin is an unpin by someone the roster no longer holds (said as mine: `pinToSay`). */
  private formerUnpin(groupId: string): boolean {
    const kept = this.stored.get(groupId)?.pin, session = this.sessions.get(groupId);
    return !!kept && !kept.id && kept.by !== "me" && !!session && !rosterHas(session.roster, kept.by);
  }

  /** Whether a private group's pin names a message I kept from before I was invited back (`keptBeforeOf`). */
  private pinKeptFromBefore(groupId: string): boolean {
    const group = this.stored.get(groupId), session = this.sessions.get(groupId);
    return !!group?.pin?.id && !!session && keptFromBefore(group.pin.id, keptBeforeOf(group, session).keptBefore);
  }

  private meshViews(): GroupView[] {
    return [...this.stored.values()].flatMap(group => this.meshView(group) ?? []);
  }

  private meshView(group: StoredGroup | undefined): GroupView | undefined {
    if (!group || group.left || !(group.invitation || this.sessions.has(group.id))) return undefined;
    const session = this.sessions.get(group.id);
    const edges = this.host.edges(group.id);
    // A chat stays in `contacts` after its member is removed or leaves (the removal notice goes over it): only a member still in the roster counts.
    const contacts = Object.entries(group.contacts ?? {}).filter(([key]) => !session || rosterHas(session.roster, key));
    const base = { id: group.id, profile: "mesh" as const, createdAt: group.createdAt, lastMessageAt: this.lastMessageAt.get(group.id) ?? 0, ...peerMessageAt(this.lastPeerMessageAt, group.id), ...mentionAt(this.lastMentionAt, group.id), invited: [...(this.invitedNow(group.id) ?? [])],
      memberLinks: Object.fromEntries(contacts.map(([key, linkId]) => [linkId, key])), ...(group.others?.length ? { others: group.others.map(other => this.otherView(other)) } : {}) };
    if (!session) {
      const invitation = group.invitation!, full = invitation.entry && !invitation.admin ? this.fullSaid(group.id) : undefined;
      return { ...base, name: groupName(invitation.name) ?? "", isAdmin: false, members: [], canSend: false, ...(group.formerNames ? { formerNames: group.formerNames } : {}),
        invitation: { linkId: invitation.linkId, contact: this.host.contactName(invitation.linkId) ?? "", admin: invitation.admin, members: Math.min(Math.max(invitation.n, 0), GROUP_MEMBER_CAP.max), accepted: !!invitation.seedB64,
          ...(this.acceptSaid.get(group.id)?.unanswered ? { unanswered: true } : {}), ...(invitation.takenBack ? { takenBack: true } : {}),
          ...(!invitation.entry && !invitation.takenBack && this.host.chatBlocked?.(invitation.linkId) ? { blocked: true } : {}),
          ...(group.previous ? { kept: true } : {}),
          ...(invitation.entry ? { viaLink: true, stage: this.joinStage(group), ...(this.gaveUp.has(group.id) && { unanswered: true }),
            ...(full && { full: { n: full.n, max: full.max } }),
            ...(this.othersKnocked.has(group.id) && { othersKnocked: true }) } : {}) } };
    }
    const nicks = session.state.nicks;
    const entry = session.isAdmin ? this.entryOf(group) : undefined;
    const now = this.now(), onHubs = this.hubs.active(group.id, session, now);
    const hubKeys = new Set(onHubs ? this.hubs.hubs(group.id, session, now) : []), policy = session.hubPolicy;
    if (onHubs && this.hubs.isHub(group.id)) hubKeys.add(session.myKey);
    const typing = this.typings.view(session), p2pCall = this.meshCalls.view({ id: session.id, active: session.status === "active" });
    // A name outlives its member's place in the roster: the messages stay, and are still theirs.
    const former = Object.entries(nicks).filter(([key]) => !rosterHas(session.roster, key));
    return { ...base, name: session.name, ...(former.length ? { formerNames: Object.fromEntries(former) } : {}), ...(group.myFormerKeys?.length ? { myFormerKeys: group.myFormerKeys } : {}), ...keptBeforeOf(group, session), status: session.status, statusReason: session.state.statusReason, epoch: session.epoch, myKey: session.myKey, isAdmin: session.isAdmin,
      ...(entry ? { entryLink: encodeGroupEntryLink(entry.link) } : {}), ...(entry && (this.unansweredEntries.get(group.id)?.length ?? 0) >= JAMMED_ENTRIES ? { entryJammed: true as const } : {}), ...(session.picture ? { picture: session.picture } : {}),
      canSend: session.status === "active" && session.readableEpochs.includes(session.epoch),
      ...(onHubs ? { hubs: { hub: this.hubs.isHub(group.id) } } : {}), ...(typing ? { typing } : {}), ...(p2pCall ? { p2pCall } : {}),
      members: session.roster.map(([key, role]) => {
        const edge = edges.get(key);
        const direct = key === session.myKey || (!!edge && this.host.linkReady(edge)), viaHub = !direct && onHubs && this.hubs.viaHub(group.id, session, key, now);
        const hubRole = policy.pin.includes(key) ? "pin" as const : policy.no.includes(key) ? "exclude" as const : undefined;
        return { key, role, me: key === session.myKey, nick: key === session.myKey ? undefined : (edge && this.host.edgeNick(edge)) || nicks[key],
          online: direct || viaHub, ...(viaHub ? { viaHub } : {}), ...(hubKeys.has(key) ? { hub: true } : {}), ...(hubRole ? { hubRole } : {}), missing: session.missing(key, this.gapsGone.get(group.id)?.get(key)?.[session.epoch]) };
      }) };
  }

  private otherView(other: OtherGroup): NonNullable<GroupView["others"]>[number] {
    if ("link" in other) return { link: other.link };
    return { linkId: other.linkId, contact: this.host.contactName(other.linkId) ?? "", name: groupName(other.name) ?? "", members: Math.min(Math.max(other.n, 0), GROUP_MEMBER_CAP.max) };
  }

  messages(groupId: string): Promise<StoredMessage[]> { return this.store.getMessages(MESSAGE_LINK(groupId)); }

  private isCommunity(groupId: string): boolean { return this.communities.has(groupId); }
  /**
   * A private group's roster in admission order, its admin and my key: what the edge each member keeps while the group
   * is not on screen is computed from (`keptMeshPeer`, WISP 902 § Transports). Undefined for a community or no session.
   */
  meshOrder(groupId: string): { order: string[]; admin?: string; me: string } | undefined {
    const session = this.sessions.get(groupId);
    if (!session || this.isCommunity(groupId)) return undefined;
    return { order: session.admissionOrder, admin: session.admin, me: session.myKey };
  }
  /**
   * What paces a private group's edges (`meshEdgeIntervals`), as a roster of that many members would: the roster in a
   * full mesh, the edges this member keeps (and one) with hubs. 0 for no group.
   */
  meshSize(groupId: string): number {
    const session = this.sessions.get(groupId);
    return session ? this.hubs.edgeLoad(groupId, session) : 0;
  }
  /** Whether a member of a private group is reachable now: its edge is up, or a hub whose edge is up reaches it. */
  reachable(groupId: string, key: string): boolean {
    const session = this.sessions.get(groupId);
    if (!session || this.isCommunity(groupId)) return false;
    const edge = this.host.edges(groupId).get(key), now = this.now();
    return (!!edge && this.host.linkReady(edge)) || (this.hubs.active(groupId, session, now) && this.hubs.viaHub(groupId, session, key, now));
  }
  /** A community group (`group-community/1`) rather than a private one. */
  isCommunityGroup(groupId: string): boolean { return this.isCommunity(groupId); }
  /** Through a community group: an application frame to everyone, or a payload sealed to one member. */
  sendCommunityApp(groupId: string, frame: Record<string, unknown>, key?: string): Promise<void> { return this.communities.sendApp(groupId, frame, key); }
  sendCommunityPair(groupId: string, to: string, payload: Record<string, unknown>): Promise<void> { return this.communities.sendPair(groupId, to, payload); }

  /**
   * How many edges took my message `messageId` (or its edit number `edit`, or my reaction numbered `reaction`, or my pin
   * numbered `pin`) so far: in a private group, members' edges; in a community, the edges to my hubs, which pass it on.
   * 0 while none did.
   */
  taken(groupId: string, messageId: string, edit?: number, reaction?: number, pin?: number): number {
    const key = pin ? pinKey(pin) : reaction ? reactionKey(reaction) : edit ? editKey(messageId, edit) : messageId;
    return this.isCommunity(groupId) ? this.communities.taken(groupId, key) : this.frames.count(groupId, key);
  }
  /**
   * How many edges of a private group took my newest statement of its metadata (`change: "meta"`: a rename, a picture,
   * hubs) so far. 0 while none did, when the newest is not mine, and in a community.
   */
  changeTaken(groupId: string, change: "meta"): number {
    const session = this.sessions.get(groupId), meta = change === "meta" ? session?.state.meta : undefined;
    if (!session || !meta || meta.by !== session.myKey || this.isCommunity(groupId)) return 0;
    return this.frames.count(groupId, metaKey(meta.e, meta.r));
  }
  /**
   * How many edges took the new link (or the link turned off) I made for a community in this run, or null when I made
   * none. A private group's needs no edge: only the admin's app answers its link.
   */
  linkTaken(groupId: string): number | null { return this.isCommunity(groupId) ? this.communities.linkTaken(groupId) : null; }
  /** The communities whose new link (or link turned off) no edge took yet: the app waits a moment for one as it stops. */
  linksUntaken(): string[] { return this.communities.linksUntaken(); }
  /** An edge of a private group took a frame of mine the engine said on it (a reaction, a pin): `key` as `taken` reads it. */
  noteTaken(groupId: string, key: string): void { this.frames.add(groupId, key); }

  /**
   * Says an edit of my message to the group (WISP 902 § Edits): over the edges of a private group (to member `to`
   * alone, when given), through a community like any frame. An error when it cannot go now.
   */
  async sendEdit(groupId: string, edit: GroupEdit, to?: string): Promise<string | null> {
    if (this.isCommunity(groupId)) return this.communities.sendEdit(groupId, edit);
    const session = this.sessions.get(groupId);
    if (!session) return "You are not in this group";
    const result = await session.sendEdit(edit.id, { v: edit.e, ts: edit.ts, text: edit.m, mentions: edit.k, ...(edit.sc && { card: edit.sc }), ...(edit.rm && { remove: true }) }, to);
    return "error" in result ? result.error : null;
  }
  /**
   * Says my message again to the members of a private group let in after it, when the app needs them to read it (an
   * open escrow proposal, WISP 208 § 4.1): `GroupSession.sayAgainToNewcomers`. A community has no such copy: `"gone"`.
   */
  sayAgainToNewcomers(groupId: string, messageId: string): Promise<"sent" | "reached" | "wait" | "gone"> {
    const session = this.isCommunity(groupId) ? undefined : this.sessions.get(groupId);
    return session ? session.sayAgainToNewcomers(messageId) : Promise.resolve("gone");
  }
  /**
   * Whether my edit of `messageId` may mention everyone: a private group's admin who was its admin when the message
   * was sent too (`GroupSession.editMentionsEveryone`); never in a community, which has no everyone.
   */
  editMentionsEveryone(groupId: string, messageId: string): boolean {
    return !this.isCommunity(groupId) && !!this.sessions.get(groupId)?.editMentionsEveryone(messageId);
  }
  /** Resolves once the community frames received so far were handed to the engine (tests). */
  communityIdle(): Promise<void> { return this.communities.idle(); }

  // -- what the person does ------------------------------------------------

  /** A new group: a community (the link is the way in, hundreds of members) or a private mesh of up to 32 contacts. */
  async create(name: string, profile: "community" | "mesh" = "community"): Promise<string> {
    if (profile === "community") return this.communities.create(name);
    const state = GroupSession.create(name);
    const group: StoredGroup = { id: state.id, createdAt: state.createdAt, state, contacts: {} };
    await this.store.putGroup(group);
    this.stored.set(group.id, group);
    this.attach(state);
    await this.event(group.id, "created", `Group created. ${GROUP_READ_NOTE}`, state.createdAt, 0);
    this.host.emit(undefined, group.id);
    return group.id;
  }

  async invite(groupId: string, linkId: string): Promise<void> {
    if (this.isCommunity(groupId)) throw new Error("Share the group's link with them: anyone who opens it joins");
    const session = this.session(groupId);
    if (!session.isAdmin) throw new Error("Only the admin can invite");
    // Its accept would be let in by a commit, which this device may not sign (a restore or a forced takeover).
    if (this.host.adminWork?.(groupId) === false) throw new Error(GROUP_ADMIN_OFF_ERROR);
    const group = this.stored.get(groupId)!;
    if (Object.entries(group.contacts ?? {}).some(([key, id]) => id === linkId && rosterHas(session.roster, key))) throw new Error("This contact is already a member");
    if (session.roster.length + (this.invitedNow(groupId)?.size ?? 0) >= GROUP_MEMBER_CAP.max) throw new Error(`A group holds ${GROUP_MEMBER_CAP.max} members at most`);
    // A chat that is down is a contact whose app is closed, most of the time: only one that is up without groups is old.
    if (!this.host.linkReady(linkId)) {
      throw new Error(this.host.linkOpen?.(linkId) === false ? "This contact is not connected right now. Invite them when they are online."
        : "Their app does not take part in groups: they need an updated Ghostly first.");
    }
    const blocked = this.growthBlocked(group, session, session.roster.length + (this.invitedNow(groupId)?.size ?? 0) + 1, linkId);
    if (blocked) throw new Error(blocked);
    this.host.sendOnLink(linkId, session.inviteFrame());
    let set = this.invited.get(groupId);
    if (!set) this.invited.set(groupId, (set = new Set()));
    set.add(linkId);
    group.invited = { ...group.invited, [linkId]: Date.now() };
    await this.store.putGroup(group);
    this.host.emit(undefined, groupId);
  }

  /**
   * Admin side: the invitations still unanswered are taken back, each over the contact chat it went on, when the group
   * goes from this app or the role from me: nobody here could let them in. A chat that is down hears it as the answer
   * to its accept. Entry sessions are not told: they close with the group, or the new admin answers the next knock.
   */
  private takeBack(groupId: string, group?: StoredGroup): void {
    const entries = new Set(this.host.entries(groupId).values());
    for (const linkId of this.invited.get(groupId) ?? []) {
      if (!entries.has(linkId)) { try { this.host.sendOnLink(linkId, { t: "group-decline", g: groupId }); } catch { /* its accept is refused */ } }
    }
    this.invited.delete(groupId);
    if (group) delete group.invited;
  }

  /**
   * Admin side: those still invited to a group, contact chats and entry sessions. An entry session's invitation
   * (`entryReady`) goes with the session, however it closed unanswered (timed out, refused, its joiner's app gone): it
   * holds no seat after it, or the next joiner is told the group is full.
   */
  private invitedNow(groupId: string): Set<string> | undefined {
    const set = this.invited.get(groupId);
    if (!set?.size) return set;
    const contacts = this.stored.get(groupId)?.invited ?? {}, entries = new Set(this.host.entries(groupId).values());
    for (const linkId of set) if (!(linkId in contacts) && !entries.has(linkId)) set.delete(linkId);
    return set;
  }

  /** Admin side: a contact chat answered its invitation (accepted or declined); false when it had none. */
  private answered(group: StoredGroup, linkId: string): boolean {
    const had = !!this.invited.get(group.id)?.delete(linkId);
    if (!group.invited?.[linkId]) return had;
    const { [linkId]: _answered, ...rest } = group.invited;
    group.invited = Object.keys(rest).length ? rest : undefined;
    return true;
  }

  /** Admin side: a contact whose answer did not come in `INVITED_KEPT_MS` (a decline lost on the way, an app gone) is not waited for any more. */
  private async ageInvited(group: StoredGroup, now: number): Promise<void> {
    const stale = Object.entries(group.invited!).filter(([, at]) => now - at > INVITED_KEPT_MS);
    if (!stale.length) return;
    for (const [linkId] of stale) this.answered(group, linkId);
    await this.store.putGroup(group);
    this.host.emit(undefined, group.id);
  }

  /**
   * Admin side: the invitations unanswered over chats whose contact is blocked here are taken back, each with the
   * `group-decline` a group gone from this app takes its invitations back with (`takeBack`). My app drops their accept
   * (`BLOCKED_GROUP_FRAMES`), so each held one of the group's places, and the contact's app sat on "Joining…", until it
   * aged out a week later. On a block, for every group (`only` absent), and on each tick for one blocked on another
   * device or before. A chat that is down is not told: unblocked, its accept is answered no, as one never invited.
   */
  async takeBackBlocked(only?: StoredGroup): Promise<void> {
    for (const group of only ? [only] : [...this.stored.values()]) {
      const blocked = Object.keys(group.invited ?? {}).filter(linkId => this.host.chatBlocked?.(linkId));
      if (!blocked.length) continue;
      for (const linkId of blocked) {
        try { this.host.sendOnLink(linkId, { t: "group-decline", g: group.id }); } catch { /* down: see above */ }
        this.answered(group, linkId);
      }
      await this.store.putGroup(group);
      this.host.emit(undefined, group.id);
    }
  }

  async accept(groupId: string): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.knockAgain(groupId);
    const group = this.stored.get(groupId);
    if (!group?.invitation) throw new Error("No invitation to accept");
    // A link nobody answered: Try again knocks again.
    if (group.invitation.entry && !group.state) return this.knockAgain(group);
    if (group.invitation.takenBack) throw new Error("This invitation was taken back");
    if (!this.host.linkReady(group.invitation.linkId)) throw new Error("The contact who invited you is not connected. Try again when they are.");
    const seedB64 = group.invitation.seedB64 ?? createIdentity().seedB64;
    group.invitation = { ...group.invitation, seedB64, pieces: [] };
    await this.store.putGroup(group);
    this.host.sendOnLink(group.invitation.linkId, { t: "group-accept", g: groupId, key: identityFromSeedB64(seedB64).pubKeyZ32 });
    this.acceptSaid.set(groupId, { at: this.now(), n: 0 });
    this.host.emit(undefined, groupId);
  }

  async decline(groupId: string): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.decline(groupId);
    const group = this.stored.get(groupId);
    if (!group?.invitation) throw new Error("No invitation to decline");
    // Taken back: who took it back is owed no answer.
    if (group.invitation.takenBack) return this.forget(groupId, false);
    // Nothing to keep: deleting it is what says no (`forget`).
    if (!group.previous) return this.forget(groupId);
    await this.dropInvitation(group, this.sayDecline(groupId, group.invitation.linkId));
  }

  /**
   * Another group under the id of one held (`StoredGroup.others`): kept beside it and shown, for the person to pick. One
   * per contact chat (said again, it replaces its own) and one link; past `MAX_OTHER_GROUPS` a contact's is declined, so
   * its inviter is told rather than left counting me as invited.
   */
  private async noteOther(group: StoredGroup, other: OtherGroup): Promise<void> {
    const kept = (group.others ?? []).filter(o => "link" in other ? !("link" in o) : !("linkId" in o) || o.linkId !== other.linkId);
    if (kept.length >= MAX_OTHER_GROUPS) { if ("linkId" in other) this.sayDecline(group.id, other.linkId); return; }
    group.others = [...kept, other];
    await this.store.putGroup(group);
    this.host.emit(undefined, group.id);
  }

  /** The others under a group's id go, each contact who invited told no (best effort: its invitation ages out otherwise). */
  private declineOthers(group: StoredGroup): void {
    for (const other of group.others ?? []) if ("linkId" in other) this.sayDecline(group.id, other.linkId);
    delete group.others;
  }

  /** The group held under this id is the real one: the others that came under it go, their inviters told no. */
  async keepGroup(groupId: string): Promise<void> {
    const group = this.stored.get(groupId);
    if (!group?.others) return;
    this.declineOthers(group);
    await this.store.putGroup(group);
    this.host.emit(undefined, groupId);
  }

  /**
   * Another group under this id is the real one (`to`: its contact chat, or its link): the group held goes as Delete
   * takes it (left, or its invitation declined), the rest of the others are told no, and the one picked takes its place:
   * a contact's invitation waits for Accept, a link is joined.
   */
  async switchGroup(groupId: string, to: string): Promise<void> {
    const group = this.stored.get(groupId);
    const other = group?.others?.find(o => "link" in o ? o.link === to : o.linkId === to);
    if (!group || !other) throw new Error("No other group under this id");
    const others = group.others!;
    group.others = others.filter(o => o !== other);
    try { await this.forget(groupId, true, true); } catch (error) { group.others = others; throw error; }
    if ("link" in other) { await this.joinByLink(other.link); return; }
    const declined = this.stored.get(groupId)?.declined;
    const invitation: StoredGroup = { id: groupId, createdAt: Date.now(), invitation: { name: other.name, admin: other.admin, linkId: other.linkId, e: other.e, n: other.n, pieces: [] },
      ...(declined ? { declined } : {}) };
    this.stored.set(groupId, invitation);
    await this.store.putGroup(invitation);
    this.host.emit(undefined, groupId);
  }

  /** An invitation goes from the list: declined here (`owed`: the answer, when it could not be sent), or taken back by who sent it. */
  private async dropInvitation(group: StoredGroup, owed?: StoredGroup["declined"]): Promise<void> {
    // Removed, then invited again: the answer is to the invitation only; the removed group and its history stay.
    const previous = group.previous;
    // Taken back with nothing to keep: who took it back is owed no answer.
    if (!previous) return this.forget(group.id, false);
    // A decline owed to another chat (the admin's, while another contact's invitation stood) stays owed.
    if (owed) previous.declined = owed; else if (previous.declined?.linkId === group.invitation?.linkId) delete previous.declined;
    // Other groups that came under the id while the invitation stood still wait to be picked or turned down.
    if (group.others) previous.others = group.others;
    this.acceptSaid.delete(group.id);
    this.stored.set(group.id, previous);
    if (previous.state) this.attach(previous.state);
    await this.store.putGroup(previous);
    this.host.emit(undefined, group.id);
  }

  /**
   * Invitee side: who sent the invitation took it back. A group I kept under its id comes back as it was; otherwise the
   * invitation stays a week, marked, so the list says it was taken back where it was (an accept said for it stops).
   */
  private async takeBackFrom(group: StoredGroup): Promise<void> {
    if (group.previous) return this.dropInvitation(group);
    if (group.invitation!.takenBack) return;
    const { seedB64: _unused, ...invitation } = group.invitation!;
    group.invitation = { ...invitation, pieces: [], takenBack: this.now() };
    this.acceptSaid.delete(group.id);
    await this.store.putGroup(group);
    // A chat keeps its newest few taken back, as it keeps a few waiting: invited and taken back over and over, one
    // contact would grow the list and the store for a week. The oldest go as their week would, with no word.
    const kept = [...this.stored.values()].filter(x => x.invitation?.takenBack && !x.state && x.invitation.linkId === invitation.linkId)
      .reverse().sort((a, b) => b.invitation!.takenBack! - a.invitation!.takenBack!);
    for (const old of kept.slice(MAX_INVITATIONS_PER_CHAT)) await this.forget(old.id, false);
    this.host.emit(undefined, group.id);
  }

  /** Invitee side: says no to an invitation. With the inviter's chat down (its app is closed, say), returns the answer owed, said when that chat is next up. */
  private sayDecline(groupId: string, linkId: string): StoredGroup["declined"] {
    try { this.host.sendOnLink(linkId, { t: "group-decline", g: groupId }); return undefined; } catch { return { at: Date.now(), linkId }; }
  }

  /**
   * Invitee side: 32 invitations wait, and a new one comes over a chat whose invitations this app accepts by itself
   * (`GroupsHost.autoJoins`). It takes the place of the oldest waiting from the chat that holds the most (of chats tied,
   * the one whose oldest is oldest), its inviter told no as one past the 32 is, so that contacts whose invitations
   * nobody here answers cannot keep it out. Never one over such a chat, one being accepted, or a link's join. Nothing
   * is made room for when the new one replaces one waiting under its id (it takes no new room) or its chat holds its
   * four already. True when room was made.
   */
  private async roomForAutoJoin(linkId: string, existing: StoredGroup | undefined): Promise<boolean> {
    if (!this.host.autoJoins?.(linkId) || (existing?.invitation && !existing.invitation.takenBack)) return false;
    const waiting = [...this.stored.values()].filter(x => x.invitation && !x.invitation.takenBack);
    if (waiting.filter(x => x.invitation!.linkId === linkId).length >= MAX_INVITATIONS_PER_CHAT) return false;
    const autoJoined = new Map<string, boolean>();
    const autoJoins = (chat: string): boolean => autoJoined.get(chat) ?? autoJoined.set(chat, !!this.host.autoJoins?.(chat)).get(chat)!;
    const others = waiting.filter(x => !x.state && !x.invitation!.entry && !x.invitation!.seedB64 && !autoJoins(x.invitation!.linkId));
    const held = new Map<string, number>();
    for (const x of others) held.set(x.invitation!.linkId, (held.get(x.invitation!.linkId) ?? 0) + 1);
    const most = Math.max(0, ...held.values());
    const oldest = others.filter(x => held.get(x.invitation!.linkId) === most).sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!oldest) return false;
    try { this.host.sendOnLink(oldest.invitation!.linkId, { t: "group-decline", g: oldest.id }); } catch { /* they may invite again */ }
    await this.dropInvitation(oldest);
    return true;
  }

  /** Invitee side: a decline its inviter's chat was down for is said once that chat is up, or dropped after `LEFT_KEPT_MS`. */
  private async declineOwed(group: StoredGroup, now: number): Promise<void> {
    const { at, linkId } = group.declined!;
    if (now - at <= LEFT_KEPT_MS) {
      if (!this.host.linkReady(linkId)) return;
      try { this.host.sendOnLink(linkId, { t: "group-decline", g: group.id }); } catch { return; }
    }
    if (this.stored.get(group.id) !== group) return;
    delete group.declined;
    // Only the answer was kept: nothing of the invitation stays. A group I was removed from stays as it was, and so does
    // a join by the group's link that came after the decline.
    if (group.state || group.invitation) return this.store.putGroup(group);
    this.stored.delete(group.id);
    await this.store.deleteGroup(group.id);
  }

  /**
   * Sends a text; `messageId` is the id it is kept under here (what history, replies and reactions name). `forwarded`:
   * the hop count of a forwarded text (WISP 902 § Forwards). `card`: a checked status card, the text its fallback.
   */
  async send(groupId: string, text: string, mentions: readonly GroupMention[] = [], reply?: WireReply, forwarded?: number, card?: StatusCard): Promise<{ error: string | null; messageId?: string; refused?: boolean }> {
    if (this.isCommunity(groupId)) return card ? this.communities.send(groupId, text, mentions, reply, forwarded, card) : this.communities.send(groupId, text, mentions, reply, forwarded);
    const session = this.sessions.get(groupId);
    if (!session) return { error: "You are not in this group yet" };
    const result = card ? await session.sendText(text, Date.now(), mentions, reply, forwarded, card) : await session.sendText(text, Date.now(), mentions, reply, forwarded);
    // Sent: whatever this side was typing is done (the members clear it on the message too).
    this.typings.say(session, false);
    return "error" in result ? { error: result.error } : { error: null, messageId: result.id };
  }

  /**
   * Whether a file of mine could be announced in the group now, asked before its bytes are copied in: the error
   * `sendFile` would answer for the pace or for not being in the group, or null. `sendFile` checks again.
   */
  fileCheck(groupId: string): { error: string | null; refused?: boolean } {
    if (!this.files) return { error: "This app takes no group files", refused: true };
    const paced = this.files.mayAnnounce(groupId);
    if (paced) return { error: paced };
    if (this.isCommunity(groupId)) return this.communities.sendCheck(groupId);
    const session = this.sessions.get(groupId);
    if (!session) return { error: "You are not in this group yet" };
    if (session.status !== "active") return { error: session.state.statusReason ?? "You are no longer in this group" };
    return { error: null };
  }

  /**
   * Announces a file or voice message of mine (WISP 503): `text` is its caption, or the line older apps show
   * (`groupFileFallback`), `file` its description with the digest of the bytes kept under `fileId`, which this device
   * then holds and serves. `messageId` is the announcement's.
   */
  async sendFile(groupId: string, text: string, file: GroupFileMeta, fileId: string, reply?: WireReply, forwarded?: number): Promise<{ error: string | null; messageId?: string; refused?: boolean }> {
    if (!this.files) return { error: "This app takes no group files", refused: true };
    const paced = this.files.mayAnnounce(groupId);
    if (paced) return { error: paced };
    this.files.outgoing(groupId, fileId, file);
    let result: { error: string | null; messageId?: string; refused?: boolean };
    if (this.isCommunity(groupId)) result = await this.communities.send(groupId, text, [], reply, forwarded, undefined, file);
    else {
      const session = this.sessions.get(groupId);
      const sent = session ? await session.sendText(text, Date.now(), [], reply, forwarded, undefined, file) : { error: "You are not in this group yet" };
      if (session) this.typings.say(session, false);
      result = "error" in sent ? { error: sent.error } : { error: null, messageId: sent.id };
    }
    if (result.error) this.files.notSent(groupId, file);
    return result;
  }

  /** The person asks for a group file this device did not fetch by itself, or asks again for one that stopped coming. */
  downloadFile(fileId: string): Promise<void> {
    const groupId = groupOfFile(fileId, [...this.stored.keys(), ...this.communities.ids()]);
    if (!groupId || !this.files) throw new Error("No such file");
    return this.files.download(fileId);
  }

  /** The person stops a group's file that is coming or would be fetched (Cancel, Decline), or pauses it (`keep`). */
  haltFile(fileId: string, keep = false): Promise<void> {
    const groupId = groupOfFile(fileId, [...this.stored.keys(), ...this.communities.ids()]);
    if (!groupId || !this.files) throw new Error("No such file");
    return this.files.halt(fileId, keep);
  }

  /** Automatic downloads were turned off: the groups' files chosen by themselves and not here yet stop coming. */
  autoDownloadsOff(): Promise<void> { return this.files?.autoDownloadsOff() ?? Promise.resolve(); }

  /** An edge's files/3 session opened or closed (WISP 503: the bytes of a group's files go over it). */
  fileSession(groupId: string, peerKey: string, linkId: string, open: boolean): void { this.files?.session(groupId, peerKey, linkId, open); }
  /** A files/3 frame on an edge, from the member it is pinned to. */
  filesFrame(groupId: string, peerKey: string, linkId: string, frame: Record<string, unknown>): Promise<void> {
    return this.files?.filesFrame(groupId, peerKey, linkId, frame) ?? Promise.resolve();
  }

  /** Me in a group I am active in, for its files: who is in it, and who could read one of its messages. */
  private fileMembership(groupId: string): GroupFileMembership | undefined {
    if (this.isCommunity(groupId)) return this.communities.fileMembership(groupId);
    const session = this.sessions.get(groupId);
    if (session?.status !== "active") return undefined;
    return { me: session.myKey, community: false, onHubs: this.hubs.active(groupId, session, this.now()), inRoster: key => rosterHas(session.roster, key), couldRead: (key, messageId, ts) => session.couldRead(key, messageId, ts) };
  }

  /**
   * Whether member `key` could read message `messageId` of the group (`GroupSession.couldRead`, a community's alike):
   * `arrived`, a private group's epoch its copy was said again under. False for a group not loaded here.
   */
  couldRead(groupId: string, key: string, messageId: string, arrived?: number): boolean {
    if (this.isCommunity(groupId)) return !!this.communities.session(groupId)?.couldRead(key, messageId);
    return !!this.sessions.get(groupId)?.couldRead(key, messageId, arrived);
  }

  /** Me in a group I am active in, private or community alike, for its call (WISP 602): my member key, its seed, the admin's metadata, whether I am the admin, and how many keys its roster has. */
  callMember(groupId: string): { key: string; seedB64: string; meta?: GroupMeta; isAdmin: boolean; members: number } | undefined {
    if (this.isCommunity(groupId)) return this.communities.callMember(groupId);
    const session = this.sessions.get(groupId);
    return session?.status === "active" ? { key: session.myKey, seedB64: session.state.seedB64, meta: session.state.meta, isAdmin: session.isAdmin, members: session.roster.length } : undefined;
  }

  /**
   * Why this device is out of the group for good, as `fileCheck` says it; undefined while it is in it, or not loaded. A
   * community join that lost a race (`lost`) is asked again and back in by itself: its files wait, not stop for good.
   */
  private fileOut(groupId: string): string | undefined {
    const session = this.isCommunity(groupId) ? this.communities.session(groupId) : this.sessions.get(groupId);
    if (!session || session.status === "active" || session.status === "lost") return undefined;
    return session.state.statusReason ?? "You are no longer in this group";
  }

  /**
   * This side is typing in a private group (with what it is doing), or stopped (WISP 902 · Group Mesh § Typing).
   * Nothing for a community: it does not carry typing yet.
   */
  setTyping(groupId: string, typing: boolean, activity?: TypingActivity): void {
    const session = this.isCommunity(groupId) ? undefined : this.sessions.get(groupId);
    if (session) this.typings.say(session, typing, activity);
  }

  /**
   * This side came into the call of a group without a call node, is still in it, or left it (WISP 603). False when a
   * join finds it full, or the group cannot carry it (not active, a community whose admin named a call node, a private
   * group on hubs: `p2pCallRefusal`). Nothing is stored.
   */
  sendP2PCallPresence(groupId: string, presence: GroupP2PCallPresence): boolean {
    const group = this.callGroup(groupId);
    if (!group) return false;
    if (presence.action !== "leave" && this.p2pCallRefusal(groupId)) {
      // A place held from before the group moved onto hubs goes, said on the edges still up: the call's frames no longer
      // reach the members this side has no edge with, so it would fall apart unsaid (WISP 603 § The call, Hubs).
      this.meshCalls.giveUp(group);
      return false;
    }
    return this.meshCalls.presence(group, presence);
  }

  /** A WebRTC signal for one member in that call, to it alone. False when it did not go. */
  sendP2PCallSignal(groupId: string, signal: GroupP2PCallSignal): boolean {
    const group = this.callGroup(groupId);
    return !!group && !this.p2pCallRefusal(groupId) && this.meshCalls.signal(group, signal);
  }

  /**
   * Why this side cannot be in the group's call without a call node now, whatever the call holds, or undefined:
   * `hubs`, a private group that runs on hubs (`MeshHubs.active`, the same test that puts `hubs` in its view). A member
   * keeps edges with its hubs alone there, and a hub does not pass a `group-call-p2p` frame on (sealed with its sender
   * in the additional data, WISP 603), so two members that are not hubs would never hear each other in the call. Back
   * at 16 members or fewer, or with no hub known, the group is a full mesh and the call can be joined again. A
   * community's call is carried by its hubs and is never refused here.
   */
  p2pCallRefusal(groupId: string): GroupP2PCallRefusal | undefined {
    if (this.isCommunity(groupId)) return undefined;
    const session = this.sessions.get(groupId);
    return session?.status === "active" && this.hubs.active(groupId, session, this.now()) ? "hubs" : undefined;
  }

  /** The group as its call without a node sees it: a private group's edges, or a community naming no call node. */
  private callGroup(groupId: string): CallGroup | undefined {
    if (this.isCommunity(groupId)) return this.communities.callGroup(groupId);
    const session = this.sessions.get(groupId);
    return session && this.meshCalls.mesh(session);
  }

  /** Every group: a `stop` where a `start` stands (the setting was turned off). */
  stopTyping(): void { for (const session of this.sessions.values()) this.typings.say(session, false); }

  /**
   * The member a leaving admin hands the role to: the first other member whose edge is up, so the
   * role commit reaches someone who can then remove me. None when nobody else is reachable.
   */
  successor(groupId: string): string | undefined {
    if (this.isCommunity(groupId)) return this.communities.successor(groupId);
    const session = this.sessions.get(groupId);
    if (!session) return undefined;
    const edges = this.host.edges(groupId);
    return session.others.find(key => { const edge = edges.get(key); return !!edge && this.host.linkReady(edge); });
  }

  /**
   * Whom the role goes on to from a member it reached while its leave was under way (WISP 902 § Admission and
   * departure, "A role that reaches a leave"): `by`, who handed it to me, while it stays; else the first other member
   * whose edge is up, else the first in the roster. Never one whose leave I heard, nor one I handed the role to
   * myself (an admin who left): with two leavers the role would go back and forth between them.
   */
  private nextAdmin(groupId: string, session: GroupSession, by?: string): string | undefined {
    const heard = this.leavesHeard.get(groupId), handed = new Set(session.state.chain.filter(c => c.k === "role" && c.by === session.myKey).map(c => c.s));
    const eligible = session.others.filter(key => !heard?.has(key) && !handed.has(key));
    if (by && eligible.includes(by)) return by;
    const edges = this.host.edges(groupId);
    return eligible.find(key => { const edge = edges.get(key); return !!edge && this.host.linkReady(edge); }) ?? eligible[0];
  }
  /** Members whose leave reached my tombstone of their group: the role a hand-over gave me does not go on to them. */
  private readonly leavesHeard = new Map<string, Set<string>>();
  /** Tombstones the role reached, and when they hand it on (`LEFT_HAND_ON_MS`). */
  private readonly handOnAt = new Map<string, number>();

  /**
   * Leaves, and the group is gone from this device at once: its row, its history, its files and every
   * edge but the one to the admin, which stays until the admin's commit removing me comes back (or a
   * week passes), so a leave said while the admin was away still reaches it. An admin with other
   * members hands the role to one who is online first; alone, the group simply goes. Answers the member the role went
   * to, when it went to one.
   */
  async leave(groupId: string): Promise<string | undefined> {
    if (this.isCommunity(groupId)) return this.communities.leave(groupId);
    const session = this.session(groupId);
    const group = this.stored.get(groupId)!;
    if (session.status !== "active") { await this.forget(groupId); return; }
    if (session.others.length === 0) { await session.leave(); await this.forget(groupId); return; }
    const next = session.isAdmin ? this.successor(groupId) : undefined;
    if (session.isAdmin) {
      if (!next) throw new Error("You are the admin and nobody else in the group is online to take over. Try again when a member is, or make someone the admin first.");
      await session.transferAdmin(next);
    }
    const admin = session.admin!;
    // My leave is signed so that the members online now keep it and hand it to an admin that is away when their edge
    // with it opens, with hubs or without. With hubs, they carry it to an admin I have no edge with; the tombstone keeps
    // the edges to them and says it again whenever one opens.
    const onHubs = this.hubs.active(groupId, session, this.now());
    const hubs = onHubs ? [...this.host.edges(groupId).keys()].filter(key => key !== admin && this.hubs.hubs(groupId, session, this.now()).includes(key)) : [];
    const bye = session.byeFrame();
    // The history goes with the row; what stays is a tombstone the list does not show. Written
    // before anyone is told, so the admin's answer cannot arrive before it and be undone by it. The signed leave is also
    // what a join by the link before the admin heard it says on the new key's edge (`owedBye`).
    group.left = { at: Date.now(), admin, ...(hubs.length ? { hubs } : {}), bye };
    delete group.entry;
    this.declineOthers(group);
    this.takeBack(groupId, group);
    this.pendingEntries.delete(groupId);
    this.entriesSeen.delete(groupId);
    this.unansweredEntries.delete(groupId);
    this.welcomed.delete(groupId);
    this.lingering.delete(groupId);
    dropMarks(this.marks, groupId);
    this.eventTimes.delete(groupId);
    this.authorOrder.forget(groupId);
    this.lineOrder.forget(MESSAGE_LINK(groupId));
    await this.store.deleteGroup(groupId);
    await this.store.putGroup(group);
    // The files go with the history, not when the admin has heard: its app may be away for the week the tombstone stays.
    await this.files?.drop(groupId);
    this.host.historyGone?.(groupId);
    for (const linkId of this.host.entries(groupId).values()) await this.host.closeEdge(linkId);
    this.host.emit(undefined, groupId);
    // A hub's members hear its leave on their edges and stop counting on it at once, and its entry leaves the beacon:
    // as the only hub, nobody else would tell them, and they would wait for the beacon to forget it.
    if (this.hubs.isHub(groupId)) await this.hubs.stepDown(groupId, session, this.now());
    // The other members on edges up keep my signed leave for the admin (the admin hears `group-leave`, the hubs hear it
    // below). Said before the session leaves: that closes the edges to members.
    for (const [key, edge] of this.host.edges(groupId)) if (key !== admin && !hubs.includes(key) && this.host.linkReady(edge)) { try { this.host.sendOnLink(edge, bye); } catch { /* closing */ } }
    await session.leave(() => this.nextAdmin(groupId, session, session.top.k === "role" && session.top.s === session.myKey ? session.top.by : undefined));
    // The role reached me while this leave was under way, and went on as it is handed above: my leave goes to that admin.
    const holder = session.admin, handed = !next && session.top.k === "role" && session.top.by === session.myKey ? holder : undefined;
    if (holder && holder !== admin && holder !== session.myKey && group.left) { group.left = { ...group.left, admin: holder }; await this.store.putGroup(group); }
    for (const key of hubs) { const edge = this.host.edges(groupId).get(key); if (edge && this.host.linkReady(edge)) { try { this.host.sendOnLink(edge, bye); } catch { /* when it opens again */ } } }
    // The admin may be off; its contact chat, if that is how I got here, hears it too.
    const contact = group.contacts?.[group.left?.admin ?? admin];
    if (contact) { try { this.host.sendOnLink(contact, { t: "group-leave", g: groupId }); } catch { /* the edge already carried it, or nobody is there */ } }
    this.reconcileEdges(groupId);
    this.host.emit(undefined, groupId);
    return next ?? handed;
  }

  /**
   * The signed leave of my old key the admin has still to hear (`StoredGroup.owedBye`): none once the old key is out of
   * the roster, or a week after the leave, and then it is dropped from the row.
   */
  private owedBye(group: StoredGroup, session: GroupSession, now: number): StoredGroup["owedBye"] {
    const bye = group.owedBye;
    if (!bye || (session.status === "active" && rosterHas(session.roster, bye.k) && now - bye.ts <= LEFT_KEPT_MS)) return bye;
    delete group.owedBye;
    void this.store.putGroup(group).catch(() => {});
    return undefined;
  }

  /**
   * The admin heard me: the tombstone of a group I left can go. One the role went on from stays `LEFT_PASSED_ON_MS`
   * more (`holdsRole`): a member whose leave followed the role to me may not have reached me yet, and only I can tell
   * it where the role went.
   */
  private async leaveConfirmed(groupId: string): Promise<void> {
    const group = this.stored.get(groupId), left = group?.left;
    if (!group || !left) return;
    if (this.holdsRole(groupId, this.sessions.get(groupId))) { if (!this.passedOnUntil.has(groupId)) this.passedOnUntil.set(groupId, this.now() + LEFT_PASSED_ON_MS); return; }
    // Members I removed while they were away wait for my word still: the tombstone stays for them alone.
    if (this.farewellKeys(group, this.sessions.get(groupId), this.now()).length) {
      if (left.heard === undefined) { group.left = { ...left, heard: this.now() }; await this.store.putGroup(group); this.reconcileEdges(groupId); }
      return;
    }
    await this.forget(groupId);
  }
  /** Tombstones the role went on from, removed already, and when they go (`leaveConfirmed`). */
  private readonly passedOnUntil = new Map<string, number>();
  /** Tombstones: when my leave was last said again, and how long until the next time (`LEAVE_AGAIN_MS`). */
  private readonly leaveSaidAt = new Map<string, { at: number; gap: number }>();

  async remove(groupId: string, key: string): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.remove(groupId, key);
    const session = this.session(groupId), group = this.stored.get(groupId)!;
    // Whether the member hears it now: over its edge, which carries the commit, or over the chat that invited it.
    const edge = this.host.edges(groupId).get(key), edgeUp = !!edge && this.host.linkReady(edge);
    // Noted before the commit: the roster's change closes the edges of whoever is out of it, and this one must stay.
    const noted = !edgeUp && session.isAdmin && rosterHas(session.roster, key) && key !== session.myKey;
    if (noted) {
      this.noteFarewell(group, key, session.epoch + 1);
      // Its connection is open already (an app that has not said it takes groups): the time it may stay starts now.
      if (edge && this.host.linkOpen?.(edge)) group.farewells![key].opened = this.now();
    }
    try { await session.remove(key); }
    catch (error) { if (noted) this.dropFarewell(group, key); throw error; }
    const contact = group.contacts?.[key];
    let told = edgeUp;
    if (contact) { try { this.host.sendOnLink(contact, { t: "group-removed", g: groupId }); told = true; } catch { /* the commit went over the edge, if it was up */ } }
    if (noted && told) this.dropFarewell(group, key);
    if (noted) { await this.store.putGroup(group); this.reconcileEdges(groupId); }
  }

  /** A member removed while it cannot be told: its edge stays until it opens (see `StoredGroup.farewells`). The oldest go past `MAX_FAREWELLS`. */
  private noteFarewell(group: StoredGroup, key: string, e: number): void {
    const kept = Object.entries(group.farewells ?? {}).filter(([k]) => k !== key).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_FAREWELLS - 1);
    group.farewells = Object.fromEntries([...kept, [key, { at: this.now(), e }]]);
  }
  /**
   * Members I took out on the signed leaves I kept when the role came to me (`takeByesCommitted`), with their edge with
   * me down: each is told when its edge opens, as a member removed while away. Its tombstone goes only on a commit of
   * the admin its leave follows, and that leave may still be following the role to me.
   */
  private async leftWhileAway(groupId: string, session: GroupSession, removed: { k: string; e: number }[]): Promise<void> {
    const group = this.stored.get(groupId), edges = this.host.edges(groupId);
    if (!group || session.status !== "active") return;
    let noted = false;
    for (const { k: key, e } of removed) {
      const edge = edges.get(key);
      if (edge && this.host.linkReady(edge)) continue;
      this.noteFarewell(group, key, e);
      noted = true;
    }
    if (noted) { await this.store.putGroup(group); this.reconcileEdges(groupId); }
  }
  private dropFarewell(group: StoredGroup, key: string): void {
    if (!group.farewells?.[key]) return;
    const { [key]: _gone, ...rest } = group.farewells;
    group.farewells = Object.keys(rest).length ? rest : undefined;
  }
  /**
   * The removed members this admin still waits for: not told yet, told a moment ago (the commit is on its way), or with
   * my answer to their sync still going out a slice at a time. Also after it left the group: nobody else keeps an edge
   * to them, and the members it removed would never learn it. Never past `FAREWELL_OPEN_MS` after the edge opened.
   */
  private farewellKeys(group: StoredGroup | undefined, session: GroupSession | undefined, now: number): string[] {
    if (!group?.farewells || !session || (session.status !== "active" && !group.left)) return [];
    const answering = (key: string) => !!this.farewellAnswers?.busy(farewellTo(group.id, key));
    return Object.entries(group.farewells).filter(([key, f]) => !rosterHas(session.roster, key) && now - f.at <= FAREWELL_KEPT_MS
      && (f.told === undefined || now - f.told < REMOVED_LINGER_MS || answering(key))
      && (f.opened === undefined || now - f.opened < FAREWELL_OPEN_MS)).map(([key]) => key);
  }
  /** The edges an active member keeps: what the roster (or the hubs) ask for, and those to members it removed while they were away. */
  private edgesWanted(groupId: string, session: GroupSession, group: StoredGroup, now: number): Set<string> {
    const wanted = this.hubs.edgesWanted(groupId, session, group, now), farewells = this.farewellKeys(group, session, now);
    return farewells.length ? new Set([...wanted, ...farewells]) : wanted;
  }
  /** A member key in the roster of a private group I am active in (a community: its own engine answers). */
  inRoster(groupId: string, key: string): boolean {
    const session = this.sessions.get(groupId);
    return !!session && session.status === "active" && rosterHas(session.roster, key);
  }
  /** A key out of the roster of a private group I am active in: a former member, or a stranger. */
  outsider(groupId: string, key: string): boolean {
    const session = this.sessions.get(groupId);
    return !!session && session.status === "active" && !rosterHas(session.roster, key);
  }
  /**
   * Whether a frame may go over a private group's edge to `key`. To a member, anything. To someone out of the roster
   * of a group I am active in, only the commits up to the one that took it out: an edge to a former member exists a
   * moment (its last commit is on its way) or is kept to tell it (`StoredGroup.farewells`), and carries nothing else.
   */
  edgeAllows(groupId: string, key: string, frame: unknown): boolean {
    const session = this.sessions.get(groupId);
    if (!session || session.status !== "active" || rosterHas(session.roster, key)) return true;
    const commit = frame && typeof frame === "object" && (frame as { t?: unknown }).t === "group-commit" ? (frame as { commit?: { e?: unknown } }).commit : undefined;
    return typeof commit?.e === "number" && commit.e <= removalEpoch(session.state.chain, key);
  }
  /** My removals on their way in a group (`engine/removals.ts`), a private group's or a community's. */
  removals(groupId: string): readonly Removal[] {
    return this.record(groupId)?.removals ?? [];
  }

  /**
   * My removals no member took yet, by id, as `removalsPending` counts them, while I am in the group with others in it:
   * leaving or forgetting the group now drops them, and the members keep the message. Out of it, or alone in it (as
   * LeaveGroupDialog says nothing then), nobody is left to take them, and nothing waits on their going.
   */
  removalIdsPending(groupId: string): string[] {
    const pending = this.removalsWaiting(groupId).map(r => r.id);
    if (!pending.length) return [];
    const view = this.view(groupId);
    return view?.status === "active" && view.members.some(m => !m.me) ? pending : [];
  }

  async setRemovals(groupId: string, removals: Removal[]): Promise<void> {
    const group = this.record(groupId);
    if (!group) return;
    // A new removal of mine is written now: its row goes from the store right after (`removeMine`). What saying it
    // changes (each patch) is written soon: lost in a crash, the removal is only said again.
    const added = removals.some(r => !group.removals?.some(kept => kept.id === r.id));
    group.removals = removals;
    if (added) await this.store.putGroup(group); else this.saveSoon(group);
  }

  /** A member's message its author deleted for everyone (WISP 400 § Delete for everyone): a copy that comes again is not kept. */
  isRemoved(groupId: string, messageId: string): boolean {
    return !!this.record(groupId)?.removedIds?.includes(messageId);
  }

  /**
   * Its author deleted a message for everyone: noted so (`MAX_REMOVED_IDS` at most, each author's newest: `withRemovedId`;
   * also when the message is not here yet, so it is taken as gone when it comes), and its file goes from this device.
   */
  async removed(groupId: string, messageId: string): Promise<void> {
    const group = this.record(groupId);
    if (!group) return;
    if (!group.removedIds?.includes(messageId)) {
      group.removedIds = withRemovedId(group.removedIds ?? [], messageId);
      this.saveSoon(group);
    }
    // A community's catch-up no longer hands its frame to a member who was away; a private group's log of mine keeps
    // nothing of what it said.
    this.communities.session(groupId)?.forget(messageId);
    this.sessions.get(groupId)?.forget(messageId);
    await this.files?.forget(groupId, messageId);
  }

  /**
   * A message deleted for everyone left this device (`removed`, the row as it was): the group's unread, "@" and place
   * in the list go back to what they were without it (`unmark`), after a restart too.
   */
  /** Whether `unmark` has something to do for this message: it moved one of the group's marks last, or its arrival is kept. */
  movedMarks(groupId: string, messageId: string): boolean {
    return this.isCommunity(groupId) ? this.communities.movedMarks(groupId, messageId) : marksMoved(this.marks, groupId, messageId);
  }

  /** `mentionOnly`: an edit took my mention out of the message, which stays: its "@" alone goes back. */
  async unmark(groupId: string, removed: StoredMessage, mentionOnly = false): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.unmark(groupId, removed, mentionOnly);
    const group = this.stored.get(groupId);
    if (await unmark(this.marks, group, groupId, this.store, removed, mentionOnly) && group) await this.store.putGroup(group);
  }

  /** Updates list marks at arrival time (`came`) and persists `group.came` when a group message arrives over `companion-sync/1`. */
  async noteSyncedMessage(groupId: string, message: StoredMessage, previous?: StoredMessage): Promise<void> {
    if (message.event || message.groupPay) return;
    if (this.isCommunity(groupId)) return this.communities.noteSyncedMessage(groupId, message, previous);
    await noteSyncedGroupMessage(this.marks, this.store, this.stored.get(groupId), groupId, message, previous, this.now(), (removed, mentionOnly) =>
      this.unmark(groupId, removed, mentionOnly),
    );
  }

  /**
   * Effective local read timestamp for an inbound `group.read` cursor: only when `messageId` matches the newest peer
   * message held here (`marks.by.peer`, or `marks.by.last` when no peer message exists yet) does the cursor cover that
   * message's local arrival mark (`lastPeerMessageAt` / `lastMentionAt`), never comparing written timestamps against
   * arrival-time marks.
   */
  effectiveReadCursorAt(groupId: string, upToTimestamp: number, messageId?: string): number {
    if (this.isCommunity(groupId)) return this.communities.effectiveReadCursorAt(groupId, upToTimestamp, messageId);
    if (!this.stored.has(groupId) || !messageId) return upToTimestamp;
    const by = this.marks.by.get(groupId);
    if (by?.peer === messageId) {
      return Math.max(
        upToTimestamp,
        this.lastPeerMessageAt.get(groupId) ?? 0,
        this.lastMentionAt.get(groupId) ?? 0,
        by.last === messageId ? (this.lastMessageAt.get(groupId) ?? 0) : 0,
      );
    }
    if (!by?.peer && by?.last === messageId) {
      return Math.max(upToTimestamp, this.lastMessageAt.get(groupId) ?? 0);
    }
    return upToTimestamp;
  }

  /** Newest peer (or overall) message id tracked in group marks for outbound `group.read` cursors. */
  readMessageId(groupId: string): string | undefined {
    if (this.isCommunity(groupId)) return this.communities.readMessageId(groupId);
    if (!this.stored.has(groupId)) return undefined;
    const by = this.marks.by.get(groupId);
    return by?.peer ?? by?.last;
  }

  /** The connection of an edge opened. One kept to tell a removed member closes a while after, whatever its app says or does not say. */
  edgeOpen(groupId: string, peerKey: string): void {
    const group = this.stored.get(groupId), farewell = group?.farewells?.[peerKey];
    if (!group || !farewell || farewell.opened !== undefined) return;
    farewell.opened = this.now();
    void this.store.putGroup(group).catch(() => {});
  }

  /**
   * The edge to a member I removed while it was away came up: the commit that removed it goes now, which is all this
   * edge carries. Its app applies it when it had followed the chain to the commit before; one further behind says
   * where it is in its sync, and gets the commits between (`farewellSync`). No secret goes with any of them.
   */
  private sayFarewell(groupId: string, session: GroupSession, group: StoredGroup, key: string, linkId: string): void {
    const farewell = group.farewells![key], commit = session.state.chain[farewell.e];
    if (!commit) { this.dropFarewell(group, key); return; }
    try { this.host.sendOnLink(linkId, farewellCommit(groupId, session, farewell.e)); } catch { return; /* it closed again: the next time it opens */ }
    // Counted from the first time: saying it again never keeps the edge longer.
    farewell.told ??= this.now();
    void this.store.putGroup(group).catch(() => {});
  }
  /**
   * The sync of a removed member I wait for: the commits it lacks up to the one that removed it, a few times at most.
   * Every one from where it is (it takes them only one after the other), a slice at a time as a member's sync answer
   * goes (`farewellAnswers`): hundreds at once ended its session as more than its app holds waiting
   * (`SESSION_RECEIVE_PENDING`), and the next tries the same, until it was never told. A sync while my answer still
   * goes out (its app asks again every 10 s while it takes commits that bring no secret) is no new try: it adds only
   * what that answer does not hold or has not sent yet.
   */
  private farewellSync(groupId: string, session: GroupSession, group: StoredGroup, key: string, frame: Record<string, unknown>): void {
    const farewell = group.farewells![key], linkId = this.host.edges(groupId).get(key);
    const from = frame.e;
    if (!linkId || frame.t !== "group-sync" || !Number.isSafeInteger(from) || (from as number) < 0 || (from as number) >= farewell.e - 1) return;
    const answers = this.farewellOut(), to = farewellTo(groupId, key), again = answers.busy(to);
    if (!again) {
      if ((farewell.answered ?? 0) >= FAREWELL_ANSWERS) return;
      farewell.answered = (farewell.answered ?? 0) + 1;
    }
    const commits: GroupEdgeFrame[] = [];
    for (let e = (from as number) + 1; e <= farewell.e; e++) if (session.state.chain[e]) commits.push(farewellCommit(groupId, session, e));
    answers.handOut(to, commits);
    if (again) return;
    farewell.told ??= this.now();
    void this.store.putGroup(group).catch(() => {});
  }
  /**
   * Answers to removed members' syncs (`farewellSync`), per `farewellTo`, a slice at a time with two at most not handled
   * yet by the member's app, as a member's catch-up goes (`CatchUpAnswers`). One ends once its edge no longer takes a
   * frame, or the member is no longer waited for. Made at the first answer.
   */
  private farewellAnswers?: CatchUpAnswers<GroupEdgeFrame>;
  private farewellOut(): CatchUpAnswers<GroupEdgeFrame> {
    if (this.farewellAnswers) return this.farewellAnswers;
    const edge = (to: string) => { const [groupId, key] = to.split(" "); return { groupId, key, linkId: this.host.edges(groupId).get(key) }; };
    return this.farewellAnswers = new CatchUpAnswers<GroupEdgeFrame>({
      send: (to, frame) => {
        const { groupId, key, linkId } = edge(to), session = this.sessions.get(groupId);
        if (!linkId || !session || !this.stored.get(groupId)?.farewells?.[key] || rosterHas(session.roster, key)) return false;
        try { this.host.sendOnLink(linkId, frame); return true; } catch { return false; /* it closed: its next sync */ }
      },
      ...(this.host.linkHandled && {
        handled: (to: string) => {
          const { linkId } = edge(to);
          return linkId && this.host.linkHandled ? this.host.linkHandled(linkId) : Promise.resolve(false);
        },
      }),
      active: () => true,
      // A commit on its way or still queued is not sent twice to a member that asks again meanwhile.
      key: frame => frame.t === "group-commit" ? `commit:${frame.commit.e}` : undefined,
    });
  }

  async makeAdmin(groupId: string, key: string): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.makeAdmin(groupId, key);
    await this.session(groupId).transferAdmin(key);
    const group = this.stored.get(groupId);
    if (!group || !this.invited.get(groupId)?.size) return;
    // The new admin never invited them, and I can let nobody in any more.
    this.takeBack(groupId, group);
    await this.store.putGroup(group);
    this.host.emit(undefined, groupId);
  }
  /**
   * The admin pins a member of a private group as a hub, excludes one from being a hub, or leaves it to the member's
   * app (`null`): said in the group's metadata, which every member keeps (WISP 902 · Group Mesh § Hubs).
   */
  async setHub(groupId: string, key: string, role: "pin" | "exclude" | null): Promise<void> {
    if (this.isCommunity(groupId)) throw new Error("A community group chooses its hubs by itself");
    await this.session(groupId).setHub(key, role);
    this.host.emit(undefined, groupId);
  }
  rotate(groupId: string): Promise<void> { return this.isCommunity(groupId) ? this.communities.rotate(groupId) : this.session(groupId).rotate(); }
  /** The admin sets or removes the group's picture; every member gets it over the edges (WISP 902 § Metadata). */
  async setPicture(groupId: string, picture: string | null): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.setPicture(groupId, picture);
    await this.session(groupId).setPicture(picture);
  }
  /** The admin renames the group; every member gets the name over the edges, beside the picture (WISP 902 § Metadata). */
  async rename(groupId: string, name: string): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.rename(groupId, name);
    await this.session(groupId).rename(name);
  }
  /**
   * The admin names (or, with null, removes) the node that forwards the group's calls: community groups only (WISP 602).
   * `e2ee` turns sealed call media on or off; left out, the group keeps what it had.
   */
  async setCall(groupId: string, sfu: string | null, e2ee?: boolean): Promise<void> {
    if (this.isCommunity(groupId)) return this.communities.setCall(groupId, sfu, e2ee);
    this.session(groupId);
    throw new Error("Only a community group has calls through a node");
  }

  /**
   * `answer`: false when an invitation goes because its inviter took it back, so no decline is said for it. `wipe`: an
   * active group goes with its tombstone too (another group takes its id).
   */
  async forget(groupId: string, answer = true, wipe = false): Promise<void> {
    // A community I am active in is left first (the request to the hubs, an admin's role handed on), or the others keep
    // me as a member, and as their admin, for good. With nothing connected to carry it, only an admin is refused.
    if (this.isCommunity(groupId)) return this.communities.deleteHere(groupId);
    const session = this.sessions.get(groupId);
    // Deleting an active group leaves it. An admin with members who cannot hand the role on is refused, as Leave is:
    // gone with the role, the group would have no admin for good. Anyone else's failed goodbye does not keep it here.
    if (session?.status === "active") {
      try { await this.leave(groupId); } catch (e) { if (session.isAdmin && session.others.length) throw e; }
      // Left as Leave leaves: the history and the row are gone already, and the tombstone stays to say the leave to an
      // admin who is away, until its commit removing me comes back or the week ends (`leaveConfirmed`, `tick`).
      if (this.stored.get(groupId)?.left && !wipe) return;
    }
    // An invitation a contact sent goes with a decline, answered or not, or its inviter counts me as invited for good.
    const gone = this.stored.get(groupId), invitation = answer && gone?.invitation && !gone.invitation.entry && !gone.invitation.takenBack ? gone.invitation : undefined;
    const owed = invitation && this.sayDecline(groupId, invitation.linkId);
    // Other groups that came under the id were invitations too: their inviters hear no as well.
    if (gone) this.declineOthers(gone);
    this.sessions.delete(groupId);
    this.stored.delete(groupId);
    this.leavesHeard.delete(groupId);
    this.handOnAt.delete(groupId);
    this.passedOnUntil.delete(groupId);
    this.leaveSaidAt.delete(groupId);
    this.takeBack(groupId);
    this.acceptSaid.delete(groupId);
    this.entryHosts.delete(groupId);
    this.lastRoster.delete(groupId);
    this.lastTold.delete(groupId);
    this.pendingEntries.delete(groupId);
    this.fullTold.delete(groupId);
    this.toldFull.delete(groupId);
    this.entriesSeen.delete(groupId);
    this.unansweredEntries.delete(groupId);
    this.framesKept.delete(groupId);
    this.knocked.delete(groupId);
    this.othersKnocked.delete(groupId);
    this.knockCheckAt.delete(groupId);
    this.knockRewrites.delete(groupId);
    this.knockingSince.delete(groupId);
    this.gaveUp.delete(groupId);
    this.justMet.delete(groupId);
    this.welcomed.delete(groupId);
    this.lingering.delete(groupId);
    this.relayAsked.delete(groupId);
    this.syncHeld.delete(groupId);
    this.told.delete(groupId);
    this.lastHanded.delete(groupId);
    this.rewelcomed.delete(groupId);
    this.hubs.forget(groupId);
    this.hubsShown.delete(groupId);
    this.removedAt.delete(groupId);
    this.lastGossip.delete(groupId);
    this.gapsAsked.delete(groupId);
    this.gapsGone.delete(groupId);
    this.gapsLooked.delete(groupId);
    this.typings.forget(groupId);
    this.meshCalls.forget(groupId);
    for (const key of this.pinPaces.keys()) if (key.startsWith(`${groupId}\n`)) this.pinPaces.delete(key);
    for (const key of this.pinsHeld.keys()) if (key.startsWith(`${groupId}\n`)) this.pinsHeld.delete(key);
    this.downSince.delete(groupId);
    this.hereHeard.delete(groupId);
    this.hereActed.delete(groupId);
    this.signals.forget(groupId);
    // The history goes, so its unread, "@" and list time go too, as Leave's do: a later join under the id starts clean.
    dropMarks(this.marks, groupId);
    this.eventTimes.delete(groupId);
    this.authorOrder.forget(groupId);
    this.lineOrder.forget(MESSAGE_LINK(groupId));
    for (const linkId of [...this.host.edges(groupId).values(), ...this.host.entries(groupId).values()]) await this.host.closeEdge(linkId);
    await this.store.deleteGroup(groupId);
    if (owed && !this.stored.has(groupId)) {
      const tombstone: StoredGroup = { id: groupId, createdAt: gone!.createdAt, declined: owed };
      this.stored.set(groupId, tombstone);
      await this.store.putGroup(tombstone);
    }
    await this.files?.drop(groupId);
    this.host.historyGone?.(groupId);
    this.host.membersChanged?.(groupId);
    this.host.emit(undefined, groupId);
  }

  // -- the group's link (group-entry/1) -------------------------------------

  /** Turns the link on, or replaces it (`reset`): a new entry key, so the old link reaches nobody. */
  async enableLink(groupId: string, reset = false): Promise<string> {
    if (this.isCommunity(groupId)) {
      const current = this.communities.entryLink(groupId);
      const link = current && !reset ? current : await this.communities.replaceLink(groupId);
      // Asked for the link: it is being handed out, and whoever gets it opens it soon.
      this.communities.linkShown(groupId);
      return link;
    }
    const session = this.session(groupId);
    if (!session.isAdmin) throw new Error("Only the admin can share a link to the group");
    const group = this.stored.get(groupId)!;
    if (!group.entry || reset) {
      // The new key first: a read of the old link's knocks still under way sees it changed, and opens nothing.
      group.entry = { seedB64: createIdentity().seedB64, createdAt: Date.now() };
      await this.closeEntries(groupId);
      await this.store.putGroup(group);
      this.lastPoll.delete(groupId);
      this.knocksHeldUntil.delete(groupId);
    }
    // Asked for the link: it is being handed out, and whoever gets it opens it soon.
    this.warmUntil.set(groupId, Date.now() + this.timings.warmMs);
    this.host.emit(undefined, groupId);
    return encodeGroupEntryLink(this.entryOf(group)!.link);
  }

  async disableLink(groupId: string): Promise<void> {
    if (this.isCommunity(groupId)) { await this.communities.replaceLink(groupId, true); return; }
    const group = this.stored.get(groupId);
    if (!group?.entry) {
      // No link here: the admin's is off already; anyone else's answer would read as done while the admin's stays on.
      if (!this.sessions.get(groupId)?.isAdmin) throw new Error("Only the admin can replace or turn off the group's link");
      return;
    }
    delete group.entry;
    await this.store.putGroup(group);
    await this.closeEntries(groupId);
    this.host.emit(undefined, groupId);
  }

  /**
   * Joins through a group's link: a fresh member key, an entry session toward the link's entry
   * key, and knocks until the admin's app answers on it. Nothing is asked of the person again:
   * opening the link was the consent, and the welcome must come from the key the link named.
   * Opened again while an open of the same group is under way (a link tapped twice), it waits for that one and then
   * finds the join started: each open draws its own member key and entry session, and the one whose join lost stayed
   * open until the app restarted.
   */
  async joinByLink(code: string): Promise<string> {
    const g = (decodeCommunityLink(code) ?? decodeGroupEntryLink(code))?.g;
    if (!g) return this.openLink(code);
    const before = this.opening.get(g);
    const run = (before ?? Promise.resolve()).catch(() => {}).then(() => this.openLink(code));
    this.opening.set(g, run);
    try { return await run; } finally { if (this.opening.get(g) === run) this.opening.delete(g); }
  }

  private async openLink(code: string): Promise<string> {
    if (decodeCommunityLink(code)) {
      // A private group's id is no community's: opening a link never forgets or leaves a group this profile has.
      if (this.stored.has(decodeCommunityLink(code)!.g)) throw new Error("This link names a private group of yours, not a community");
      return this.communities.joinByLink(code);
    }
    const link = decodeGroupEntryLink(code);
    if (!link) throw new Error("This is not a link to a group");
    if (this.isCommunity(link.g)) throw new Error("This group is joined with its current link");
    const existing = this.stored.get(link.g);
    // In a group under its id already. Its id names no genesis, and nothing but the welcome says whose a link is: unless
    // it is my own group's link, it may be another group's, so it is kept beside the one held and shown, for the person
    // to say which is real (`switchGroup` joins through it).
    if (existing?.state?.status === "active") {
      const mine = this.sessions.get(link.g)?.isAdmin && this.entryOf(existing)?.link.host === link.host;
      if (!mine) await this.noteOther(existing, { at: Date.now(), link: encodeGroupEntryLink(link) });
      return link.g;
    }
    // Opened again while joining: a join nobody answered (`giveUpJoin`) knocks again.
    if (existing?.invitation?.entry === link.host) { if (!existing.state) await this.knockAgain(existing); return link.g; }
    // Opening a link never deletes what is kept or drops what a contact sent: a group I am out of (removed, forked) still
    // holds its history, and an invitation over a contact chat waits for my answer (or its welcome, accepted). Such an
    // invitation keeps its place, and the link is kept beside it, as another group under the id may be, for the person
    // to pick; the rest are refused, and stay as they are.
    if (existing?.invitation && !existing.invitation.entry && !existing.invitation.takenBack) { await this.noteOther(existing, { at: Date.now(), link: encodeGroupEntryLink(link) }); return link.g; }
    if (existing?.invitation && !existing.invitation.entry) throw new Error("You have an invitation to this group. Answer it first.");
    if (existing?.state && !existing.left) throw new Error("You are out of this group and its history is still here. Delete it from this device to join with a link.");
    // Left (a tombstone, its history gone with the leave), or an older link of it: this one replaces that. A leave the
    // admin has not heard yet goes along, said once the new key is in (`owedBye`): the admin keeps the old key otherwise.
    // So does a decline its inviter's chat was down for: the inviter shows me as invited for a week otherwise.
    const owedBye = existing?.left?.bye ?? existing?.owedBye, declined = existing?.declined;
    if (existing) await this.forget(link.g);
    // A member key whose entry session the admin's side dials: it opens that session on seeing the knock, when this
    // side has been there since it knocked, so its offer goes in its first packet (two trips through Pkarr, not three).
    const seedB64 = dialedKey(link);
    const linkId = await this.host.openEntry(link, "guest", seedB64, link.host);
    const group: StoredGroup = { id: link.g, createdAt: Date.now(), invitation: { name: "", admin: "", linkId, e: 0, n: 0, seedB64, pieces: [], entry: link.host }, ...(owedBye ? { owedBye } : {}), ...(declined ? { declined } : {}) };
    this.stored.set(link.g, group);
    await this.store.putGroup(group);
    this.host.emit(undefined, link.g);
    traceJoin(link.g, "join.start");
    void this.knock(group).catch(() => {});
    return link.g;
  }

  /** Runs the links' timers: admins read knocks, joiners knock. The engine calls it every second or so while online. */
  async tick(now = Date.now()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.authorOrder.tick(now);
      this.lineOrder.tick(now);
      // Links nobody is using share one pace: one of them is read every `pollMs`, the one read longest ago, so they
      // cost the relays what one link alone does, whatever their number, and each waits its turn (`n` links: `n` × 5 s).
      const quiet: string[] = [];
      for (const group of [...this.stored.values()]) {
        if (group.left) {
          if (now - group.left.at > LEFT_KEPT_MS || now >= (this.passedOnUntil.get(group.id) ?? Infinity)) { await this.forget(group.id); continue; }
          const session = this.sessions.get(group.id);
          if (group.farewells && session) this.farewellsTick(group.id, session, now);
          // Kept for the members I removed while they were away, once the admin heard my leave: they were all told.
          if (group.left.heard !== undefined && !group.farewells) { await this.forget(group.id); continue; }
          // The role reached my tombstone (a hand-over that crossed my leave): it goes on, after a restart too.
          if (session?.status === "left" && session.admin === session.myKey && now >= (this.handOnAt.get(group.id) ?? 0)) await this.handOn(group.id);
          // No commit took me out yet: my leave may have been lost on an edge that looked up (the network changing as I
          // left), and it is said again now and then on the edges up, not only when one opens.
          else if (group.left.heard === undefined && !this.passedOnUntil.has(group.id)) {
            const said = this.leaveSaidAt.get(group.id), gap = said?.gap ?? LEAVE_AGAIN_MS;
            if (now - Math.max(group.left.at, said?.at ?? 0) < gap) continue;
            this.leaveSaidAt.set(group.id, { at: now, gap: Math.min(gap * 2, LEAVE_AGAIN_MAX_MS) });
            for (const [key, linkId] of this.host.edges(group.id)) if (this.host.linkReady(linkId)) this.sayLeft(group.id, key, linkId);
          }
          continue;
        }
        if (group.declined) { await this.declineOwed(group, now); if (!group.state && !group.invitation) continue; }
        if (group.invitation?.takenBack && !group.state) { if (now - group.invitation.takenBack > LEFT_KEPT_MS) await this.forget(group.id, false); continue; }
        if (group.invitation?.entry && !group.state) {
          if (this.gaveUp.has(group.id)) continue;
          // Once the admin's app is on the entry session, knocking only spends the relays' budget its signaling needs.
          const answered = this.host.linkReady(group.invitation.linkId) || !!this.host.linkSeen?.(group.invitation.linkId);
          const since = this.knockingSince.get(group.id);
          if (since === undefined || answered) this.knockingSince.set(group.id, now);
          // The first tick of a run: the entry session a join gave up in the run before is back.
          if (since === undefined) await this.reopenEntry(group).catch(() => {});
          else if (!answered && now - since > JOIN_GIVE_UP_MS) { await this.giveUpJoin(group, now); continue; }
          const waited = now - group.createdAt, joins = countWaitingJoin(this.host, group.id, now, !answered && waited > this.timings.patienceMs);
          const every = joinKnockWait(waited, this.timings, joins);
          if (!answered && (now - (this.lastKnock.get(group.id) ?? 0) >= every || now >= (this.knockCheckAt.get(group.id) ?? Infinity))) await this.knock(group, now).catch(() => {});
          continue;
        }
        if (group.invitation?.seedB64 && !group.state) { this.acceptAgain(group, now); continue; }
        const session = this.sessions.get(group.id);
        if (group.owedBye && session) this.owedBye(group, session, now);
        if (group.invited) await this.takeBackBlocked(group);
        if (group.invited) await this.ageInvited(group, now);
        if (!group.entry || !session) continue;
        if (!session.isAdmin) { await this.disableLink(group.id); continue; }
        const pending = this.pendingEntries.get(group.id), seen = this.seenEntries(group.id);
        let unanswered = 0;
        for (const [key, since] of pending ?? []) if (now - since > ENTRY_TIMEOUT_MS) {
          pending!.delete(key);
          if (!seen.delete(key)) unanswered++;
          const timeouts = (this.entryTimeouts.get(key)?.count ?? 0) + 1;
          this.entryTimeouts.set(key, { count: timeouts, at: now });
          this.refused.set(key, now + Math.min(ENTRY_RETRY_MS * 2 ** (timeouts - 1), REFUSED_FOR_MS));
          const linkId = this.host.entries(group.id).get(key);
          if (linkId) await this.host.closeEdge(linkId);
        }
        this.noteUnanswered(group.id, now, unanswered);
        // With every entry session taken, a knock read now could open nothing: its requests go to the edges. A group with
        // no room reads them all the same, to tell a knocking joiner so (`group-full`).
        const busy = (pending?.size ?? 0) >= MAX_PENDING_ENTRIES;
        // A read dated after now was taken before the clock went back: long ago (`sinceRepeat`), not a wait of the step.
        const since = sinceRepeat(this.lastPoll.get(group.id) ?? 0, now);
        if (busy) continue;
        // A read the relays' budget held back is no reading: none while the hold lasts, and one as soon as it ends.
        const held = this.knocksHeldUntil.get(group.id);
        if (held !== undefined && now < held) continue;
        if (now >= (this.warmUntil.get(group.id) ?? 0)) { if (since >= this.timings.pollMs || held !== undefined) quiet.push(group.id); }
        else if (since >= this.timings.warmPollMs || held !== undefined) await this.pollKnocks(group, session, now);
      }
      if (quiet.length && sinceRepeat(this.lastQuietPoll, now) >= this.timings.pollMs) {
        const ago = (id: string) => sinceRepeat(this.lastPoll.get(id) ?? 0, now);
        const groupId = quiet.reduce((a, b) => ago(b) > ago(a) ? b : a);
        const group = this.stored.get(groupId), session = this.sessions.get(groupId);
        if (group?.entry && !group.left && session?.isAdmin) {
          this.lastQuietPoll = now;
          await this.pollKnocks(group, session, now);
        }
      }
      for (const [key, until] of this.refused) if (until <= now) this.refused.delete(key);
      for (const [linkId, { groupId, until }] of this.fullClosing) if (now >= until || !this.host.linkReady(linkId)) {
        this.fullClosing.delete(linkId);
        if ([...this.host.entries(groupId).values()].includes(linkId)) await this.host.closeEdge(linkId);
      }
      for (const [key, { at }] of this.entryTimeouts) if (now - at > 60 * 60_000) this.entryTimeouts.delete(key);
      for (const [groupId, kept] of this.lingering) if (now >= kept.until) await this.endLinger(groupId);
      this.meshTick(now);
      this.meshCalls.tick();
      if (this.pinsHeld.size) await this.pinsHeldTick();
      await this.communities.tick(now);
      await this.hubsTick(now);
      this.files?.tick();
    } finally { this.ticking = false; }
  }

  /**
   * Private groups past 16 members: their hubs (WISP 902 · Group Mesh § Hubs), then their edges, when what the hubs
   * ask for is not what exists (a hub came or went, I became one, a member asked me).
   */
  private async hubsTick(now: number): Promise<void> {
    for (const [groupId, at] of this.removedAt) if (now - at >= REMOVED_LINGER_MS) { this.removedAt.delete(groupId); this.reconcileEdges(groupId); }
    for (const [groupId, session] of this.sessions) {
      const group = this.stored.get(groupId);
      // Taken out as a hub, my last act done: no edges held for it in the budget of the other groups (`room`).
      if (session.status !== "active" && !this.removedAt.has(groupId) && this.hubs.isHub(groupId)) this.hubs.forget(groupId);
      if (!group || group.left || session.status !== "active" || !this.hubs.large(session)) { this.hubsShown.delete(groupId); continue; }
      await this.hubs.tick(groupId, session, group, now).catch(() => false);
      // A beacon reading that adds a hub, or a hub aging out of it, names no other change: this group's view, built again.
      const shown = this.hubs.active(groupId, session, now) ? `${this.hubs.isHub(groupId)} ${this.hubs.hubs(groupId, session, now).sort().join(" ")}` : "";
      if (shown !== (this.hubsShown.get(groupId) ?? "")) { this.hubsShown.set(groupId, shown); this.host.emit(undefined, groupId); }
      if (this.hubReconcile.has(groupId)) continue;
      const wanted = this.edgesWanted(groupId, session, group, now);
      const edges = this.host.edges(groupId);
      if ([...wanted].some(key => !edges.has(key)) || [...edges.keys()].some(key => !wanted.has(key))) {
        this.hubReconcile.add(groupId);
        this.reconcileEdges(groupId, () => this.hubReconcile.delete(groupId));
      }
    }
  }

  /**
   * Invitee side: my accept, not answered with a welcome yet, goes again over the inviter's chat (`ACCEPT_AGAIN_MS`):
   * the admin's app may have been closed or started again since, and an accept it never read waits for good otherwise.
   * An admin that let me in already, or never invited me, ignores it.
   */
  private acceptAgain(group: StoredGroup, now: number): void {
    const invitation = group.invitation!, said = this.acceptSaid.get(group.id) ?? { at: 0, n: 0 };
    if (!this.host.linkReady(invitation.linkId)) { if (!said.down) this.acceptSaid.set(group.id, { ...said, n: 0, down: true }); return; }
    // Said all those times to a chat that is up, and nothing back, not even a refusal (an inviter's app from before
    // answers nothing when it cannot let me in): the row offers the answer again, in place of "Joining…" for good.
    if (said.n >= ACCEPT_AGAINS && !said.down && !said.unanswered && !invitation.entry && now - said.at >= ACCEPT_AGAIN_MS) {
      this.acceptSaid.set(group.id, { ...said, unanswered: true });
      this.host.emit(undefined, group.id);
    }
    if (said.n >= ACCEPT_AGAINS || (!said.down && now - said.at < ACCEPT_AGAIN_MS)) return;
    // The pieces of a welcome that came only in part: the one this accept brings comes whole.
    invitation.pieces = [];
    try { this.host.sendOnLink(invitation.linkId, { t: "group-accept", g: group.id, key: identityFromSeedB64(invitation.seedB64!).pubKeyZ32 }); } catch { return; }
    this.acceptSaid.set(group.id, { at: now, n: said.n + 1, ...(said.unanswered && { unanswered: true }) });
  }

  /** An entry session came up with groups on both sides: the admin's side invites over it. */
  entryReady(groupId: string, linkId: string, peer: string): void {
    if (this.isCommunity(groupId)) { this.communities.entryReady(groupId, linkId, peer); return; }
    const session = this.sessions.get(groupId), group = this.stored.get(groupId);
    // Nothing is said over an entry session once the link is off: it was made under a link nobody answers any more.
    if (!session?.isAdmin || !group?.entry || !this.pendingEntries.get(groupId)?.has(peer)) return;
    // No room (WISP 902 § A full group): the joiner is told so, and knocks on at its slow pace until there is.
    const full = rosterHas(session.roster, peer) ? null : this.noRoom(group, session, peer);
    if (full) {
      try { this.host.sendOnLink(linkId, { t: "group-full", g: groupId, n: full.n, max: GROUP_MEMBER_CAP.max, ...(full.update && { why: "update" }) }); traceJoin(groupId, "full.sent"); } catch { /* it closed */ }
      const now = this.now();
      this.pendingEntries.get(groupId)?.delete(peer);
      let told = this.fullTold.get(groupId);
      if (!told) this.fullTold.set(groupId, (told = new Map()));
      told.set(peer, now);
      this.fullClosing.set(linkId, { groupId, until: now + FULL_LINGER_MS });
      return;
    }
    // An app that takes only eight cannot follow a larger roster: it is not let in past eight (and not answered for a while).
    if (!rosterHas(session.roster, peer) && this.growthBlocked(group, session, session.roster.length + 1, linkId)) {
      this.pendingEntries.get(groupId)?.delete(peer);
      this.refused.set(peer, Date.now() + REFUSED_FOR_MS);
      void this.host.closeEdge(linkId);
      return;
    }
    try { this.host.sendOnLink(linkId, session.inviteFrame()); } catch { return; }
    traceJoin(groupId, "invite.sent");
    let set = this.invited.get(groupId);
    if (!set) this.invited.set(groupId, (set = new Set()));
    set.add(linkId);
  }

  /** The member at the other end of an entry session (the joiner, on the admin's side) or of a chat an invitation went over. */
  private linkMember(groupId: string, linkId: string): string | undefined {
    for (const [peer, id] of this.host.entries(groupId)) if (id === linkId) return peer;
    return this.chatMember(groupId, linkId);
  }

  /**
   * The member a chat an invitation went over is: one removed and invited back over the same chat has its old key on it
   * too (`contacts` keeps it for the removal notice), so the key in the roster, else the newest.
   */
  private chatMember(groupId: string, linkId: string): string | undefined {
    const keys = Object.entries(this.stored.get(groupId)?.contacts ?? {}).filter(([, id]) => id === linkId).map(([key]) => key);
    const roster = this.sessions.get(groupId)?.roster;
    return (roster && keys.find(key => rosterHas(roster, key))) || keys[keys.length - 1];
  }

  /**
   * My packet for the edge to `to`, handed to links that reach that member or may pass it on (WISP 902 · Group Mesh
   * § Signaling through members): how many took it, and whether one of them surely reaches that member. None in a
   * community, whose members keep no edges with each other.
   */
  carrySignal(groupId: string, to: string, payload: Uint8Array): { taken: number; sure: boolean } {
    return this.isCommunity(groupId) ? { taken: 0, sure: false } : this.signals.carry(groupId, to, payload);
  }
  /** Whether `carrySignal` would hand my packet for the edge to `to` to any link now. */
  canCarrySignal(groupId: string, to: string): boolean { return !this.isCommunity(groupId) && this.signals.canCarry(groupId, to); }
  /** My packet for the edge to `to`, over that edge itself while it is up (`MeshSignals.direct`). */
  directSignal(groupId: string, to: string, linkId: string, payload: Uint8Array): boolean {
    return !this.isCommunity(groupId) && this.signals.direct(groupId, to, linkId, payload);
  }
  /** A packet a member carried for the edge to `from` before that edge was started, once. */
  takeSignal(groupId: string, from: string): Uint8Array | undefined { return this.signals.take(groupId, from); }

  private joinStage(group: StoredGroup): GroupJoinStage {
    const invitation = group.invitation!;
    if (invitation.admin) return "admitted";
    const full = this.fullSaid(group.id);
    if (full) return full.update ? "blocked" : "full";
    if (this.host.linkReady(invitation.linkId) || this.host.linkSeen?.(invitation.linkId)) return "answered";
    return this.knocked.has(group.id) ? "knocked" : "knocking";
  }

  /** The admin's app said lately that the group has no room (`group-full`): how full, as it said, and whether it waits for updates. */
  private fullSaid(groupId: string): { n: number; max: number; update: boolean } | undefined {
    const told = this.toldFull.get(groupId);
    return told && this.now() - told.at < FULL_SAID_MS ? { n: told.n, max: told.max, update: told.update } : undefined;
  }

  private entryOf(group: StoredGroup): { link: GroupEntryLink; seedB64: string } | undefined {
    if (!group.entry) return undefined;
    const { seedB64 } = group.entry;
    // Derived once per seed (the link made or reset), not at every state: every view of an admin's group reads it.
    let host = this.entryHosts.get(group.id);
    if (host?.seedB64 !== seedB64) this.entryHosts.set(group.id, (host = { seedB64, key: identityFromSeedB64(seedB64).pubKeyZ32 }));
    return { link: { g: group.id, host: host.key }, seedB64 };
  }
  private readonly entryHosts = new Map<string, { seedB64: string; key: string }>();

  /** Joiner side: the entry session kept after the welcome goes (the edge to the admin is up, or it was kept long enough). */
  private async endLinger(groupId: string): Promise<void> {
    const kept = this.lingering.get(groupId);
    if (!kept) return;
    this.lingering.delete(groupId);
    this.signals.release(groupId, kept.linkId);
    if ([...this.host.entries(groupId).values()].includes(kept.linkId)) await this.host.closeEdge(kept.linkId);
  }

  private async closeEntries(groupId: string): Promise<void> {
    this.pendingEntries.delete(groupId);
    this.entriesSeen.delete(groupId);
    this.unansweredEntries.delete(groupId);
    this.welcomed.delete(groupId);
    const invited = this.invited.get(groupId);
    for (const linkId of this.host.entries(groupId).values()) { invited?.delete(linkId); await this.host.closeEdge(linkId); }
  }

  /** Nobody answered the link for `JOIN_GIVE_UP_MS`: the knocks stop, and the entry session with them, until Try again. */
  private async giveUpJoin(group: StoredGroup, now: number): Promise<void> {
    this.gaveUp.add(group.id);
    countWaitingJoin(this.host, group.id, now, false);
    traceJoin(group.id, "join.unanswered");
    await this.host.closeEdge(group.invitation!.linkId).catch(() => {});
    this.host.emit(undefined, group.id);
  }

  /** A link join given up (`giveUpJoin`) knocks again, as when the link was opened: Try again. */
  private async knockAgain(group: StoredGroup, now = this.now()): Promise<void> {
    if (!this.gaveUp.delete(group.id)) return;
    this.knockingSince.set(group.id, now);
    this.lastKnock.delete(group.id); this.knocked.delete(group.id); this.othersKnocked.delete(group.id); this.knockRewrites.delete(group.id);
    await this.reopenEntry(group);
    this.host.emit(undefined, group.id);
    void this.knock(group, now).catch(() => {});
  }

  /** The joiner's side of the link's entry session, opened again where it is gone (the same key, so the same session). */
  private async reopenEntry(group: StoredGroup): Promise<void> {
    const invitation = group.invitation!;
    if ([...this.host.entries(group.id).values()].includes(invitation.linkId)) return;
    await this.host.openEntry({ g: group.id, host: invitation.entry! }, "guest", invitation.seedB64!, invitation.entry!);
  }

  private async knock(group: StoredGroup, now = Date.now()): Promise<void> {
    const invitation = group.invitation!;
    this.lastKnock.set(group.id, now);
    const link = { g: group.id, host: invitation.entry! }, identity = knockIdentity(link);
    const started = Date.now();
    this.knockCheckAt.delete(group.id);
    const existing = readKnocks(link, (await this.host.resolve(identity.pubKeyZ32)) ?? [], now);
    const key = identityFromSeedB64(invitation.seedB64!).pubKeyZ32, mine = existing.find(k => k.key === key);
    traceJoin(group.id, "knock.read", { ms: Date.now() - started, others: existing.length, ...(mine ? { mine: now - mine.ts } : {}) });
    // Others knocked lately (a waiting joiner writes its knock again once it is `KNOCK_REFRESH_MS` old): the admin's app
    // may be letting them in, its relay minute spent, and the joining page says so rather than that the app is closed.
    const crowd = existing.some(k => k.key !== key && now - k.ts < KNOCK_REFRESH_MS + this.timings.knockMs);
    if (crowd !== this.othersKnocked.has(group.id)) { if (crowd) this.othersKnocked.add(group.id); else this.othersKnocked.delete(group.id); this.host.emit(undefined, group.id); }
    // Still there and fresh: the admin's app reads it as it is. One another joiner's write replaced goes again.
    if (mine && now - mine.ts >= 0 && now - mine.ts < KNOCK_REFRESH_MS) {
      this.knockRewrites.delete(group.id);
      if (!this.knocked.has(group.id)) { this.knocked.add(group.id); this.host.emit(undefined, group.id); }
      return;
    }
    await this.host.publish(identity, knockRecords(link, mergeKnocks(existing, { key, ts: now }, now)));
    // Read back in a moment: another joiner writing at the same time may have replaced it. Not once nobody has answered
    // for `patienceMs`: such races come as a link is shared, and the read was a third of each knock nobody would answer.
    const rewrites = (this.knockRewrites.get(group.id) ?? 0) + 1;
    this.knockRewrites.set(group.id, rewrites);
    if (rewrites <= KNOCK_VERIFIES && now - group.createdAt <= this.timings.patienceMs) this.knockCheckAt.set(group.id, now + KNOCK_VERIFY_MS + gossipStart(key) % KNOCK_VERIFY_SPREAD_MS);
    traceJoin(group.id, "knock.published", { ms: Date.now() - started });
    if (!this.knocked.has(group.id)) { this.knocked.add(group.id); this.host.emit(undefined, group.id); }
  }

  /**
   * Let in: my knock leaves the link's record. Left there until it aged out, the next joiner read it as someone still
   * waiting, and was told the admin's app may be busy letting them in. Once, in the background; if it fails, it ages out.
   */
  private async unknock(link: GroupEntryLink, seedB64: string): Promise<void> {
    const me = identityFromSeedB64(seedB64).pubKeyZ32, identity = knockIdentity(link);
    const knocks = readKnocks(link, (await this.host.resolve(identity.pubKeyZ32, true)) ?? []);
    if (!knocks.some(k => k.key === me)) return;
    await this.host.publish(identity, knockRecords(link, knocks.filter(k => k.key !== me)), true);
  }

  /**
   * Reads the link's knocks, and counts the read only if the relays answered it. One their budget held back answered
   * the record as last read: taken for a reading, the knock that came meanwhile waited for the next turn, and a burst's
   * tenth joiner waited ~40 s with the admin's app open. The link keeps its place and is read once the hold ends.
   */
  private async pollKnocks(group: StoredGroup, session: GroupSession, now: number): Promise<void> {
    const before = this.lastPoll.get(group.id);
    this.lastPoll.set(group.id, now);
    const held = await this.answerKnocks(group, session, now).catch(() => undefined);
    if (held === undefined) { this.knocksHeldUntil.delete(group.id); return; }
    this.knocksHeldUntil.set(group.id, now + held);
    if (before === undefined) this.lastPoll.delete(group.id); else this.lastPoll.set(group.id, before);
  }

  /** Answers the knocks in the link's record; how long the relays' budget still holds its reads back, if it held this one. */
  private async answerKnocks(group: StoredGroup, session: GroupSession, now: number): Promise<number | undefined> {
    const entry = this.entryOf(group)!;
    const started = Date.now();
    const knockKey = knockIdentity(entry.link).pubKeyZ32;
    const records = await this.host.resolve(knockKey).catch(() => null);
    const held = this.host.readHeldBackFor?.(knockKey);
    const knocks = readKnocks(entry.link, records ?? [], now);
    traceJoin(group.id, "knocks.read", { ms: Date.now() - started, knocks: knocks.length, ...(held !== undefined && { held }) });
    // The link turned off or replaced while it was read: its knocks are nobody's to answer any more.
    if (!this.linkStill(group.id, entry.seedB64)) return held;
    let pending = this.pendingEntries.get(group.id);
    let ever: Set<string> | undefined;
    const told = this.fullTold.get(group.id);
    for (const [key, at] of told ?? []) if (now - at >= FULL_TELL_MS) told?.delete(key);
    for (const { key, ts } of knocks) {
      // A member let in whose welcome never reached it knocks again: its session opens again for the welcome (`rewelcome`).
      const again = this.unwelcomed(group, session, key);
      if (now - ts > KNOCK_TTL_MS || (rosterHas(session.roster, key) && !again) || this.refused.has(key) || pending?.has(key) || key === entry.link.host) continue;
      // A member who left or was removed: its knock, from when it joined, stays in the record for up to `KNOCK_TTL_MS`,
      // and a joiner's key is new for every join (`dialedKey`), so it is no one asking now. Answered, it opened an entry
      // session nobody answers, which held one of the `MAX_PENDING_ENTRIES` places for `ENTRY_TIMEOUT_MS`: in a group
      // members come and go by, the next person to open the link waited 1-3 minutes, not 3 s (agents#1667).
      if (!again && (ever ??= everMembers(session)).has(key)) continue;
      // Sent its welcome again lately: its knock opens no session (and keeps the link's reads at their pace) until it may be again.
      if (again && this.rewelcomedLately(group.id, key)) continue;
      if ((pending?.size ?? 0) >= MAX_PENDING_ENTRIES) break;
      // No room: the session opens all the same, to say so (`entryReady`), at most every `FULL_TELL_MS` per joiner, and
      // not while the one that said it is still closing (opened again, it would come up with nothing said on it).
      // A member let in already takes no new place.
      if (!again && this.noRoom(group, session)) {
        const linkId = this.host.entries(group.id).get(key);
        if (this.fullTold.get(group.id)?.has(key) || (linkId && this.fullClosing.has(linkId))) continue;
      }
      if (!pending) this.pendingEntries.set(group.id, (pending = new Map()));
      pending.set(key, now);
      this.warmUntil.set(group.id, now + this.timings.warmMs);
      traceJoin(group.id, "knock.seen", { age: Date.now() - ts });
      let linkId: string | undefined;
      try { linkId = await this.host.openEntry(entry.link, "host", entry.seedB64, key); } catch { pending.delete(key); }
      if (!this.linkStill(group.id, entry.seedB64)) {
        // Changed while the session opened: its entries were closed already, and this one goes too.
        pending.delete(key);
        if (linkId) await this.host.closeEdge(linkId).catch(() => {});
        break;
      }
    }
    return held;
  }

  /** Whether the admin's link is still the one made with `seedB64` (not turned off nor replaced). */
  private linkStill(groupId: string, seedB64: string): boolean {
    return this.stored.get(groupId)?.entry?.seedB64 === seedB64;
  }

  /**
   * Why the group has no room for one more joiner, or null: full (those invited and those being let in counted, `except`
   * the joiner asked about), or past eight while a member's app takes only eight (`update`; the newcomer's own app is
   * checked on its entry session). `n`: the members it has.
   */
  private noRoom(group: StoredGroup, session: GroupSession, except?: string): { n: number; update: boolean } | null {
    const entryIds = new Set(this.host.entries(group.id).values());
    const contactsInvited = [...this.invitedNow(group.id) ?? []].filter(id => !entryIds.has(id)).length;
    const pending = [...this.pendingEntries.get(group.id)?.keys() ?? []].filter(key => key !== except).length;
    const size = session.roster.length + contactsInvited + pending;
    if (size >= GROUP_MEMBER_CAP.max) return { n: session.roster.length, update: false };
    return this.growthBlocked(group, session, size + 1) ? { n: session.roster.length, update: true } : null;
  }

  /** The admin's entry sessions of this group whose other side was seen, once and for as long as they are open. */
  private seenEntries(groupId: string): Set<string> {
    let seen = this.entriesSeen.get(groupId);
    if (!seen) this.entriesSeen.set(groupId, (seen = new Set()));
    const pending = this.pendingEntries.get(groupId), entries = this.host.entries(groupId);
    for (const key of seen) if (!pending?.has(key)) seen.delete(key);
    for (const key of pending?.keys() ?? []) {
      const linkId = entries.get(key);
      if (linkId && (this.host.linkReady(linkId) || this.host.linkSeen?.(linkId))) seen.add(key);
    }
    return seen;
  }

  /** Entry sessions that timed out with nobody ever on the other side, kept for `JAMMED_WINDOW_MS`: the admin is told past `JAMMED_ENTRIES`. */
  private noteUnanswered(groupId: string, now: number, count: number): void {
    const before = this.unansweredEntries.get(groupId) ?? [];
    const times = [...before.filter(at => now - at <= JAMMED_WINDOW_MS), ...Array<number>(count).fill(now)];
    if (times.length) this.unansweredEntries.set(groupId, times); else this.unansweredEntries.delete(groupId);
    if ((before.length >= JAMMED_ENTRIES) !== (times.length >= JAMMED_ENTRIES)) this.host.emit(undefined, groupId);
  }

  /** The admin's entry session this link is, and whom it is pinned to. */
  private hostEntry(groupId: string, linkId: string): string | undefined {
    for (const [peer, id] of this.host.entries(groupId)) if (id === linkId && this.pendingEntries.get(groupId)?.has(peer)) return peer;
    return undefined;
  }

  // -- frames --------------------------------------------------------------

  /** A `group-*` frame on a contact chat: the admission exchange. */
  async handleContactFrame(linkId: string, frame: Record<string, unknown>): Promise<void> {
    const g = typeof frame.g === "string" ? frame.g : "";
    if (!/^[A-Za-z0-9_-]{22}$/.test(g)) return;
    // Community admission runs on entry sessions only; a mesh app never sees these (it announces 1 only).
    if (this.isCommunity(g) || frame.v === 2) { if (this.isCommunity(g)) await this.communities.handleEntryFrame(linkId, frame); return; }
    // An edge's packet, carried over the entry session or the chat an admission ran on (WISP 902 § Signaling through members).
    if (frame.t === GROUP_SIGNAL_FRAME) { this.signals.received(linkId, this.linkMember(g, linkId), frame); return; }
    switch (frame.t) {
      case "group-invite": {
        if (typeof frame.admin !== "string" || !MEMBER_KEY.test(frame.admin) || typeof frame.name !== "string") return;
        const existing = this.stored.get(g);
        // Another group under an id held here, from a contact: kept beside it and shown, for the person to say which is real.
        const other = (): Promise<void> => this.noteOther(existing!, { at: Date.now(), linkId, name: groupName(frame.name) ?? "Group", admin: frame.admin as string, ...invitationClaims(frame) });
        // One chat holds a few unanswered at a time, so a contact cannot use up the room the others' invitations need, and
        // all chats together 32 (one over a chat this app accepts by itself makes room, `roomForAutoJoin`). Past either
        // the inviter is told no, as it would be by a Decline, and may invite again later. Only one of its own waiting,
        // sent again, takes no new room: one taken back, or another chat's under the same id, counts as new. Checked
        // before whatever is held under the id, and one kept beside a group held takes room as one waiting does: the
        // answer, now or to the next, must not tell a contact whether I am in the group.
        const ownWaiting = (existing?.invitation && !existing.invitation.takenBack && existing.invitation.linkId === linkId)
          || existing?.others?.some(o => "linkId" in o && o.linkId === linkId);
        const waiting = [...this.stored.values()].flatMap(x => [...x.invitation && !x.invitation.takenBack ? [x.invitation.linkId] : [],
          ...(x.others ?? []).flatMap(o => "linkId" in o ? [o.linkId] : [])]);
        if (!ownWaiting && (waiting.filter(chat => chat === linkId).length >= MAX_INVITATIONS_PER_CHAT
          || (waiting.length >= MAX_WAITING_INVITATIONS && !await this.roomForAutoJoin(linkId, existing)))) {
          try { this.host.sendOnLink(linkId, { t: "group-decline", g }); } catch { /* they may invite again */ }
          return;
        }
        // Through the group's link: the entry session is pinned to the key the link named, so this is its admin. Accepted at once.
        if (existing?.invitation?.entry && !existing.state) {
          if (existing.invitation.linkId !== linkId) return other();
          existing.invitation = { ...existing.invitation, name: groupName(frame.name) ?? "Group", admin: frame.admin, pieces: [],
            ...invitationClaims(frame) };
          await this.store.putGroup(existing);
          this.toldFull.delete(g);
          traceJoin(g, "invite.received");
          this.host.sendOnLink(linkId, { t: "group-accept", g, key: identityFromSeedB64(existing.invitation.seedB64!).pubKeyZ32 });
          this.host.emit(undefined, g);
          return;
        }
        if (existing?.state && existing.state.status === "active") {
          // Already in: its admin stops showing us as invited. Only over the chat that admitted us, which is the admin's:
          // anyone else who knows the id and the admin's key would learn from the answer whether we are still in. One
          // who came in through the link has no such chat; its admin's invitation ages out unanswered.
          if (this.sessions.get(g)?.admin === frame.admin && existing.contacts?.[frame.admin] === linkId) this.host.sendOnLink(linkId, { t: "group-decline", g });
          // Its id names no genesis: an inviter who is no member of the group held here invites to another group under it.
          const session = this.sessions.get(g);
          if (session && !rosterHas(session.roster, frame.admin)) await other();
          return;
        }
        // Already accepting one. The same admin inviting again over the same chat never got my accept: this one replaces it.
        if (existing?.invitation?.seedB64 && existing.invitation.linkId !== linkId) return other();
        if (existing?.invitation?.seedB64 && existing.invitation.admin !== frame.admin) return;
        // A group I left, its leave not yet heard: only the admin I owe it to, over the chat that let me in, invites me
        // again (its app invites nobody it still holds as a member). Anyone else's frame would end the leave unsaid.
        if (existing?.left && (existing.left.admin !== frame.admin || existing.contacts?.[existing.left.admin] !== linkId)) return;
        // An invitation waits for my answer: another contact's, under the same id, does not take its place (Accept would
        // go to that contact). The one who sent it may send it again. One to a group I kept (`genesis`) gives way to its
        // admin's, over the chat that let me in: only that group's chain is let in on Accept, and its admin must not find
        // the place taken by anyone's. Another contact's would take the admin's place: it is kept beside it, for the person
        // to pick. One taken back waits for nothing: any invitation takes its place.
        if (existing?.invitation && !existing.state && existing.invitation.linkId !== linkId && !(existing.invitation.genesis && linkId === keptAdminChat(existing.previous)) && !existing.invitation.takenBack) return other();
        // Removed and invited again: the history stays, and the names it was written under with it.
        const known = { ...existing?.formerNames, ...existing?.state?.nicks };
        // Declined, the removed group comes back as it was (an invitation that replaced another keeps the one it kept).
        const previous = existing?.state ? existing : existing?.previous;
        const genesis = existing?.state ? commitHash(existing.state.chain[0]) : existing?.invitation?.genesis;
        const others = existing?.others?.filter(o => !("linkId" in o) || o.linkId !== linkId);
        const invitation: StoredGroup = { id: g, createdAt: Date.now(), invitation: { name: groupName(frame.name) ?? "Group", admin: frame.admin, linkId,
          ...invitationClaims(frame), pieces: [], ...(genesis ? { genesis } : {}) },
          ...(Object.keys(known).length ? { formerNames: known } : {}), ...(previous ? { previous } : {}), ...(others?.length ? { others } : {}) };
        if (existing) { this.sessions.delete(g); for (const edge of this.host.edges(g).values()) await this.host.closeEdge(edge); }
        this.stored.set(g, invitation);
        this.acceptSaid.delete(g);
        await this.store.putGroup(invitation);
        this.host.emit(undefined, g);
        return;
      }
      case "group-full": {
        // No room yet, from the admin's side of my entry session: the knock goes on at its slow pace, and the page says why it waits.
        const invitation = this.stored.get(g)?.invitation, { n, max } = frame;
        if (!invitation?.entry || this.stored.get(g)!.state || invitation.linkId !== linkId || invitation.admin) return;
        // Numbers that cannot be (more members than it holds, a size past the cap) are not shown.
        if (!Number.isSafeInteger(n) || !Number.isSafeInteger(max) || (max as number) < 1 || (max as number) > GROUP_MEMBER_CAP.max) return;
        if ((n as number) < 0 || (n as number) > (max as number)) return;
        this.toldFull.set(g, { n: n as number, max: max as number, update: frame.why === "update", at: this.now() });
        traceJoin(g, "full.received");
        this.host.emit(undefined, g);
        return;
      }
      case "group-accept": {
        const session = this.sessions.get(g);
        if (typeof frame.key !== "string" || !MEMBER_KEY.test(frame.key)) return;
        if (!session?.isAdmin || !this.invited.get(g)?.has(linkId)) {
          // Nothing here can let it in: the group is gone from this app, the role was handed on, or the invitation was
          // answered or never made. Said, so its invitation does not wait for a welcome for good; the answer is the same
          // whatever this app holds under the id. Not to the member this chat let in already (its accept, said twice),
          // nor on an entry session, which the link's own pace answers.
          const letIn = !!session && rosterHas(session.roster, frame.key) && this.stored.get(g)?.contacts?.[frame.key] === linkId;
          if (!letIn && ![...this.host.entries(g).values()].includes(linkId)) { try { this.host.sendOnLink(linkId, { t: "group-decline", g }); } catch { /* it asks again when the chat is up */ } }
          // Let in, but its edge is not up: its welcome may never have reached it (the chat closed while this app let it
          // in), and it would wait on "Joining…" for good. It gets the welcome again; nothing is committed for it. At
          // most once in `REWELCOME_MS`: an accept said over and over is not a welcome built and sent each time.
          const edge = this.host.edges(g).get(frame.key);
          if (letIn && session.isAdmin && !(edge && this.host.linkReady(edge))) {
            if (this.rewelcomedLately(g, frame.key)) return;
            this.noteRewelcome(g, frame.key);
            const welcome = await session.rewelcome(frame.key).catch(() => []);
            try { for (const piece of welcome) this.host.sendOnLink(linkId, piece); } catch { /* it says its accept again */ }
          }
          return;
        }
        const group = this.stored.get(g)!;
        if (frame.key === session.myKey) return;
        // Through the link, the member key must be the one the entry session is pinned to: the one that knocked, while
        // the link is on.
        const entryPeer = this.hostEntry(g, linkId);
        if ([...this.host.entries(g).values()].includes(linkId) && (entryPeer !== frame.key || !group.entry)) return;
        // A key already in the roster is nobody new: dropped before anything is noted about its member. One let in through
        // the link whose welcome never reached it, knocking again, gets the welcome again; nothing is committed for it.
        const again = !!entryPeer && this.unwelcomed(group, session, frame.key);
        if (rosterHas(session.roster, frame.key) && !again) return;
        // Nor is a key the group had before (removed, or left): an accept makes a new one, so this one is someone
        // else's, and is dropped before its member is named after this chat.
        if (!again && session.hadMember(frame.key)) return;
        // Its welcome again, at most once in `REWELCOME_MS` whichever way it is asked for, as over its chat.
        if (again && this.rewelcomedLately(g, frame.key)) { this.pendingEntries.get(g)?.delete(frame.key); await this.host.closeEdge(linkId); return; }
        if (again) this.noteRewelcome(g, frame.key);
        if (!again && (session.roster.length >= GROUP_MEMBER_CAP.max || this.growthBlocked(group, session, session.roster.length + 1, linkId))) return;
        if (!entryPeer) {
          // The contact's name on our chat is the best name for them until their edge says otherwise.
          await session.setNick(frame.key, this.host.contactName(linkId));
        }
        if (!again) this.meet(g, frame.key);
        if (this.host.linkReady(linkId, GROUP_VERSION_LARGE)) this.markLarge(group, frame.key);
        let welcome;
        try { welcome = again ? await session.rewelcome(frame.key) : await session.admit(frame.key); }
        catch (error) { if (!again) throw error; this.pendingEntries.get(g)?.delete(frame.key); await this.host.closeEdge(linkId); return; }
        if (!entryPeer) group.contacts = { ...group.contacts, [frame.key]: linkId };
        // Not seen on an edge yet: until it is, a decline over its chat or a knock again says its welcome was lost.
        if (!again) group.unseen = [...(group.unseen ?? []).filter(key => rosterHas(session.roster, key)), frame.key];
        this.answered(group, linkId);
        await this.store.putGroup(group);
        for (const piece of welcome) this.host.sendOnLink(linkId, piece);
        if (entryPeer) traceJoin(g, "welcome.sent");
        if (entryPeer) {
          this.entryTimeouts.delete(entryPeer);
          this.pendingEntries.get(g)?.delete(entryPeer);
          this.host.entryDone?.(linkId);
          let welcomed = this.welcomed.get(g);
          if (!welcomed) this.welcomed.set(g, (welcomed = new Map()));
          welcomed.set(entryPeer, linkId);
          setTimeout(() => {
            if (this.welcomed.get(g)?.get(entryPeer) === linkId) this.welcomed.get(g)!.delete(entryPeer);
            if (this.host.entries(g).get(entryPeer) === linkId) void this.host.closeEdge(linkId);
          }, ENTRY_LINGER_MS);
        }
        this.host.emit(undefined, g);
        return;
      }
      case "group-decline": {
        // From the contact that invited me, over the chat its invitation came on: taken back (the group is gone from
        // its app, or it is not the admin any more). Accepted already or not, nothing comes of it: the list says so.
        const mine = this.stored.get(g);
        if (mine?.invitation && !mine.invitation.entry && !mine.state && mine.invitation.linkId === linkId) { await this.takeBackFrom(mine); return; }
        // Another group's invitation kept beside the one held, taken back by who sent it: nothing is left to pick.
        if (mine?.others?.some(o => "linkId" in o && o.linkId === linkId)) {
          mine.others = mine.others.filter(o => !("linkId" in o) || o.linkId !== linkId);
          if (!mine.others.length) delete mine.others;
          await this.store.putGroup(mine);
          this.host.emit(undefined, g);
        }
        const entryPeer = this.hostEntry(g, linkId);
        if (entryPeer) { this.pendingEntries.get(g)?.delete(entryPeer); await this.host.closeEdge(linkId); }
        const group = this.stored.get(g);
        if (group && await this.declinedUnseen(g, group, linkId)) return;
        if (!group || !this.answered(group, linkId)) return;
        await this.store.putGroup(group);
        this.host.emit(undefined, g);
        return;
      }
      case "group-chain": {
        const group = this.stored.get(g);
        if (!group?.invitation?.seedB64 || group.invitation.linkId !== linkId || !Array.isArray(frame.commits)) return;
        if (group.invitation.pieces.reduce((n, p) => n + p.commits.length, 0) + frame.commits.length > MAX_GROUP_CHAIN) return;
        // Kept as commits of this group, their fields alone, so what waits for the welcome is bounded by size too.
        const commits = (frame.commits as unknown[]).map(parseGroupCommit);
        if (commits.some(c => !c || c.g !== g)) return;
        group.invitation.pieces.push({ t: "group-chain", g, commits: commits as GroupCommit[] });
        return;
      }
      case "group-welcome": {
        const group = this.stored.get(g);
        if (!group?.invitation?.seedB64 || group.invitation.linkId !== linkId) return;
        const joined = GroupSession.join({ name: group.invitation.name, admin: group.invitation.admin }, group.invitation.pieces, frame, group.invitation.seedB64);
        if ("error" in joined) { group.invitation.pieces = []; return; }
        // Another group under the id of the one I was removed from: refused, so its history and names stay out of it, and
        // the invitation waits unanswered again, for its real admin's to replace.
        if (group.invitation.genesis && commitHash(joined.state.chain[0]) !== group.invitation.genesis) {
          try { this.host.sendOnLink(linkId, { t: "group-decline", g }); } catch { /* nobody to tell */ }
          delete group.invitation.seedB64;
          group.invitation.pieces = [];
          this.acceptSaid.delete(g);
          await this.store.putGroup(group);
          this.host.emit(undefined, g);
          return;
        }
        const viaLink = !!group.invitation.entry;
        this.meet(g, group.invitation.admin);
        const formerKeys = myFormerKeys(group.previous);
        // An entry session is not a contact chat: once in, the edges carry everything.
        const member: StoredGroup = { id: g, createdAt: group.createdAt, state: joined.state, contacts: viaLink ? {} : { [group.invitation.admin]: linkId },
          ...(group.owedBye ? { owedBye: group.owedBye } : {}), ...(group.declined ? { declined: group.declined } : {}), ...(group.others ? { others: group.others } : {}),
          ...(formerKeys.length ? { myFormerKeys: formerKeys } : {}) };
        // Attached before anything awaits: the list must never see a member row without its session.
        this.stored.set(g, member);
        this.acceptSaid.delete(g);
        this.attach(joined.state);
        // When I joined under this key, on the record before anything awaits: a change to a reaction of mine tells one from
        // before I was invited back without reading the history (`Reactions.mine`), even before the line below is stored.
        const joinedAt = Date.now();
        member.joinedUnder = { key: this.sessions.get(g)!.myKey, at: joinedAt };
        // The entry session stays a moment: until my edge to the admin is up, the admin says over it what it commits
        // next (see `welcomed`), so what I write meanwhile is sealed for the group as it is, not as it was when I got in.
        // Noted before anything awaits: the next joiner's commit may be the very next frame.
        if (viaLink) this.lingering.set(g, { linkId, admin: group.invitation.admin, until: this.now() + ENTRY_LINGER_MS });
        await this.store.putGroup(member);
        if (!viaLink) await this.sessions.get(g)!.setNick(group.invitation.admin, this.host.contactName(linkId));
        // Back after a removal: who wrote the history I kept stays named, those gone since included.
        const session = this.sessions.get(g)!;
        for (const [key, nick] of Object.entries(group.formerNames ?? {})) if (!session.state.nicks[key]) await session.setNick(key, nick);
        // Back in a group I kept (its chain checked above): the read note was said when I first joined, as in a community.
        await this.event(g, "joined", group.invitation.genesis ? "You joined again" : `You joined. ${GROUP_READ_NOTE}`, joinedAt, joined.state.chain.length - 1);
        if (viaLink) traceJoin(g, "welcome.received");
        if (viaLink) {
          if (this.lastKnock.has(g)) void this.unknock({ g, host: group.invitation.entry! }, group.invitation.seedB64).catch(() => {});
          this.lastKnock.delete(g); this.knocked.delete(g); this.othersKnocked.delete(g); this.knockingSince.delete(g);
          // The entry session reaches the admin, which reaches every member: while it is kept (above), the edges about
          // to open signal through it too (WISP 902 § Signaling through members).
          if (this.host.linkReady(linkId, GROUP_VERSION_SIGNALS)) this.signals.keep(g, linkId);
        }
        this.reconcileEdges(g);
        this.host.emit(undefined, g);
        return;
      }
      case "group-commit": {
        // From the admin that let me in, over the entry session kept after the welcome: what it committed since. Checked
        // as any commit is (the chain's rules and the admin's signature); nothing else is taken from this session.
        const kept = this.lingering.get(g), session = this.sessions.get(g);
        if (!kept || kept.linkId !== linkId || !session) return;
        const taken = await session.handle(kept.admin, frame);
        if (taken.length) this.hubs.passOn(g, session, kept.admin, taken);
        return;
      }
      case "group-removed": {
        const session = this.sessions.get(g);
        const group = this.stored.get(g);
        if (group?.left && group.contacts?.[group.left.admin] === linkId) { await this.leaveConfirmed(g); return; }
        if (!session || !group || session.status !== "active" || !session.admin || group.contacts?.[session.admin] !== linkId) return;
        await session.markRemoved();
        return;
      }
      case "group-leave": {
        // A member I invited from my contacts leaves, and says so on our chat too: its edge may be down.
        const session = this.sessions.get(g);
        const member = this.chatMember(g, linkId);
        if (!session?.isAdmin || !member || member === session.myKey) return;
        // Its edge may have carried the same leave a moment ago: removed once is enough.
        if (rosterHas(session.roster, member)) await session.remove(member, Date.now(), { left: true }).catch(() => {});
        try { this.host.sendOnLink(linkId, { t: "group-removed", g }); } catch { /* the commit reaches it on the edge */ }
        return;
      }
    }
  }

  /** A key the group's chain had as a member and has no more (not one it never had: a member my chain has not reached yet). */
  private tookOut(session: GroupSession, key: string): boolean {
    return !rosterHas(session.roster, key) && removalEpoch(session.state.chain, key) >= 0;
  }

  /** A `group-*` frame on an edge: from the member the edge is pinned to. */
  async handleEdgeFrame(groupId: string, peerKey: string, frame: unknown): Promise<void> {
    // Asking for a group file and saying who holds one (WISP 503): between the two ends of the edge, never passed on.
    const t = frame && typeof frame === "object" ? (frame as { t?: unknown }).t : undefined;
    if (t === GROUP_WANT_FRAME || t === GROUP_WANT_NO_FRAME || t === GROUP_HAVE_FRAME) {
      const linkId = this.host.edges(groupId).get(peerKey);
      if (linkId && !this.stored.get(groupId)?.left) await this.files?.frame(groupId, peerKey, linkId, frame as Record<string, unknown>);
      return;
    }
    if (this.isCommunity(groupId)) return this.communities.handleEdgeFrame(groupId, peerKey, frame);
    const left = this.stored.get(groupId)?.left;
    if (left) {
      const tomb = this.stored.get(groupId)!, session = this.sessions.get(groupId);
      // A member I removed while it was away, before I left: only its sync is read, as below.
      if (session && tomb.farewells?.[peerKey] && !rosterHas(session.roster, peerKey)) {
        if (frame && typeof frame === "object") this.farewellSync(groupId, session, tomb, peerKey, frame as Record<string, unknown>);
        return;
      }
      // What matters to a group I left: the admin's commit that removes me, and the role on its way to whoever will.
      if (this.removesMe(groupId, peerKey, frame)) await this.leaveConfirmed(groupId);
      else await this.afterLeave(groupId, peerKey, frame);
      return;
    }
    const session = this.sessions.get(groupId);
    // A member I removed while it was away, on the edge kept to tell it: only its sync is read, to answer it with the
    // commits it lacks. Nothing else it says counts (it is out of the group), and nothing else is said to it.
    const waiting = this.stored.get(groupId);
    if (session && waiting?.farewells?.[peerKey] && !rosterHas(session.roster, peerKey)) {
      if (session.status === "active" && frame && typeof frame === "object") this.farewellSync(groupId, session, waiting, peerKey, frame as Record<string, unknown>);
      return;
    }
    // Someone the chain took out, on an edge that is still there for a moment (a hub keeps it to pass on the commit that
    // tells it): nothing it says over it is taken, as nothing but that commit is said to it (`edgeAllows`).
    if (session?.status === "active" && this.tookOut(session, peerKey)) return;
    if (frame && typeof frame === "object" && (frame as { t?: unknown }).t === GROUP_SIGNAL_FRAME) {
      const edge = this.host.edges(groupId).get(peerKey);
      if (edge && (frame as { g?: unknown }).g === groupId) this.signals.received(edge, peerKey, frame);
      return;
    }
    if (session?.status === "active" && frame && typeof frame === "object" && (frame as { t?: unknown }).t === "group-here") { this.heardHere(groupId, session, peerKey, frame as Record<string, unknown>); return; }
    if (session?.status === "active" && frame && typeof frame === "object" && (frame as { t?: unknown }).t === "group-reach") {
      // A hub says it at least once a minute: one taken builds this group's view again, one left aside nothing.
      if (this.hubs.enabled && this.hubs.reached(groupId, session, peerKey, frame as Record<string, unknown>, this.now())) this.host.emit(undefined, groupId);
      return;
    }
    if (!session) return;
    // A member leaving says so on its own edge: as a hub, it is none from now on (the next tick opens direct edges).
    if (t === "group-bye" && session.status === "active" && (frame as { k?: unknown }).k === peerKey && this.hubs.departs(groupId, peerKey)) this.host.emit(undefined, groupId);
    if (t === GROUP_REACTION_FRAME || t === GROUP_REACTED_FRAME) { await this.reaction(groupId, session, peerKey, frame as Record<string, unknown>); return; }
    if (t === GROUP_TYPING_FRAME) { this.typings.heard(session, peerKey, frame); return; }
    if (t === GROUP_CALL_P2P_FRAME) { this.meshCalls.heardOnEdge(session, peerKey, frame); return; }
    if (t === GROUP_PIN_FRAME) {
      // Paced per member like its reactions; one past the window is held, the newest only, and read once it has room:
      // dropped, the last pin or unpin of a quick burst was said again only when an edge opened.
      if (this.pinPace(groupId, peerKey).take()) await this.takePin(groupId, session, peerKey, frame);
      else this.holdPin(groupId, peerKey, frame);
      return;
    }
    const taken = await session.handle(peerKey, frame);
    const byes = session.takeByesCommitted();
    if (byes.length) await this.leftWhileAway(groupId, session, byes);
    // A signed leave a hub passed on: that member leaves for me too, so it stands in for nobody (WISP 902 § Stand-ins).
    for (const f of taken) if (f.t === "group-bye" && f.k !== peerKey && this.hubs.departs(groupId, f.k)) this.host.emit(undefined, groupId);
    // A message over this edge written before this member was asked: its answer is still coming (`holdSync`).
    const askedAt = this.askedAt(groupId, peerKey);
    if (taken.some(f => f.t === "group-msg" && f.ts < askedAt)) {
      let handed = this.lastHanded.get(groupId);
      if (!handed) this.lastHanded.set(groupId, (handed = new Map()));
      handed.set(peerKey, this.now());
    }
    // As a hub, what was new here goes on to the other edges (WISP 902 · Group Mesh § Hubs).
    if (taken.length) this.hubs.passOn(groupId, session, peerKey, taken);
  }

  /** Per group, member and message (`${groupId} ${member} ${id}`): the number of the reaction being taken now. */
  private readonly reactionsTaking = new Map<string, number>();

  /**
   * A reaction: from the member whose edge it came on (`group-react`), or signed by a member and passed on by a hub
   * (`group-reacted`). As a hub, a signed one goes on to the other edges (WISP 902 · Group Mesh § Hubs).
   */
  private async reaction(groupId: string, session: GroupSession, from: string, raw: Record<string, unknown>): Promise<void> {
    if (session.status !== "active" || raw.g !== groupId) return;
    let member: string, reaction: WireReaction;
    if (raw.t === GROUP_REACTION_FRAME) {
      const direct = readReaction(raw);
      if (!direct || !rosterHas(session.roster, from) || from === session.myKey) return;
      member = from; reaction = direct;
      // The edge is pinned to that member's key, so the reaction is its own without the signature: that is read only
      // when a hub passes it on (`wantsReaction`). Read in every group, it was thrown away in all but those on hubs.
      if (this.hubs.wantsReaction(groupId, from, direct)) {
        const signed = session.signedReaction(raw);
        if (signed?.member === from) this.hubs.passReaction(groupId, session, from, signed.frame);
      }
    } else {
      if (!this.hubs.enabled) return;
      // Each hub I keep an edge with passes the same reaction on: a copy no newer than what I took of that member and
      // message, or than one being taken now or still waiting, changes nothing, and is dropped before its signature
      // costs a check. Any other is checked first.
      const said = readReaction(raw);
      if (!said || typeof raw.k !== "string" || !this.hubs.newerReaction(groupId, raw.k, said)) return;
      if ((this.reactionsTaking.get(`${groupId} ${raw.k} ${said.id}`) ?? -Infinity) >= said.n) return;
      if (this.host.groupReactionWaits?.(groupId, raw.k, said)) return;
      const signed = session.signedReaction(raw);
      if (!signed) return;
      member = signed.member; reaction = signed.reaction;
      this.hubs.passReaction(groupId, session, from, signed.frame);
    }
    // Taken once it is shown, or found as a copy. One that waits for its message, or found no room, may never show: a
    // hub's later copy of it (said again when an edge opens) is what shows it then, so it is not dropped unchecked.
    const at = `${groupId} ${member} ${reaction.id}`;
    if ((this.reactionsTaking.get(at) ?? -Infinity) < reaction.n) this.reactionsTaking.set(at, reaction.n);
    let outcome: ReactionOutcome | void;
    try {
      outcome = await this.host.groupReaction?.(groupId, member, reaction);
    } finally {
      if (this.reactionsTaking.get(at) === reaction.n) this.reactionsTaking.delete(at);
    }
    if (outcome !== "waiting" && outcome !== "dropped") this.hubs.tookReaction(groupId, member, reaction);
  }

  /** My pin in a private group, signed for every edge; null when I am not an active member. */
  pinFrame(groupId: string, pin: WirePin): GroupPinFrame | null {
    const session = this.sessions.get(groupId);
    return session?.status === "active" ? session.pinFrame(pin) : null;
  }

  /** A pin frame from a member's edge, within its window. One no newer than the group's pin changes nothing, so its signature is not checked. */
  private async takePin(groupId: string, session: GroupSession, peerKey: string, frame: unknown): Promise<void> {
    const said = readPin(frame), held = this.record(groupId)?.pin;
    if (!said || (!pinIsNewer(held, said) && !(held?.id === said.id && held.n === said.n && !held.sig))) return;
    const signed = session.signedPin(frame);
    if (signed && rosterHas(session.roster, peerKey)) await this.host.groupPin?.(groupId, peerKey, signed);
  }

  /**
   * A pin frame past its edge's window (WISP 902 § Pinned message): kept, unchecked, while it is the newest from that
   * edge and newer than the group's pin, in place of the one kept before. Only the last pin wins, so the newest of a
   * burst is all that is owed, and a flood costs one frame a window.
   */
  private holdPin(groupId: string, peerKey: string, frame: unknown): void {
    const said = readPin(frame), key = `${groupId}\n${peerKey}`, kept = this.pinsHeld.get(key);
    if (!said || !pinIsNewer(this.record(groupId)?.pin, said) || (kept && !pinIsNewer(kept.pin, said))) return;
    this.pinsHeld.set(key, { pin: said, frame });
  }

  /** Each pin frame held past its edge's window (`holdPin`), read as it came once that window has room. */
  private async pinsHeldTick(): Promise<void> {
    for (const [key, { frame }] of this.pinsHeld) {
      const [groupId, peerKey] = key.split("\n"), pace = this.pinPace(groupId, peerKey);
      if (pace.wait() > 0) continue;
      this.pinsHeld.delete(key);
      const session = this.sessions.get(groupId);
      if (session?.status === "active" && !this.stored.get(groupId)?.left && pace.take()) await this.takePin(groupId, session, peerKey, frame).catch(() => {});
    }
  }

  /** My signature on a reaction of mine in a private group, for hubs to pass it on; nothing for a community. */
  signReaction(groupId: string, reaction: WireReaction): { k: string; sig: string } | Record<string, never> {
    const session = this.sessions.get(groupId);
    return session?.status === "active" && this.hubs.enabled ? session.signReaction(reaction) : {};
  }

  /**
   * A group I left, and a frame from the admin my leave is owed to, or a hub carrying my leave (WISP 902 § Admission and
   * departure, "A role that reaches a leave"). A member's leave: the role does not go on to it. The next commit of my
   * chain, while it keeps me: kept, so my leave follows the role to whoever holds it now, and said to that admin; one
   * that makes me the admin goes on at the next tick (`handOn`). Taken in full while my leave is still under way: the
   * leave then hands the role on itself.
   */
  private async afterLeave(groupId: string, from: string, raw: unknown): Promise<void> {
    const group = this.stored.get(groupId), left = group?.left, session = this.sessions.get(groupId);
    if (!group || !left || !session || !raw || typeof raw !== "object") return;
    const t = (raw as { t?: unknown }).t;
    // While the role is or was mine, any member's leave reaches me, as it reaches an admin: a member whose leave follows
    // the role says it to me, and the role does not go on to it.
    const holding = t === "group-leave" && this.holdsRole(groupId, session) && rosterHas(session.roster, from);
    if (from !== left.admin && !left.hubs?.includes(from) && !holding) return;
    if (t === "group-leave" && from !== session.myKey) {
      let heard = this.leavesHeard.get(groupId);
      if (!heard) this.leavesHeard.set(groupId, (heard = new Set()));
      heard.add(from);
      // The role went on from me already: that leave follows it, to the admin my commits name.
      if (holding && session.admin !== session.myKey) {
        const edge = this.host.edges(groupId).get(from);
        if (edge) { try { this.sayCommitsSinceLeave(groupId, session, group, edge); } catch { /* it says it again */ } }
      }
      return;
    }
    if (t !== "group-commit") return;
    // My leave may still be under way, its turn in the session's queue before or after this commit's.
    if (session.status === "active") await session.handle(from, raw);
    if (session.status !== "left" || !(await session.followAfterLeave(raw))) return;
    if (session.admin === session.myKey) { this.handOnAt.set(groupId, this.now() + LEFT_HAND_ON_MS); this.reconcileEdges(groupId); return; }
    await this.leaveFollows(groupId);
  }

  /**
   * A tombstone the role reached, until it goes: it keeps edges to every member, as an admin does (past the size where
   * hubs start, the ones to its hubs: they carry leaves and commits), so the leaves that follow the role reach it, and
   * its `role` commit handing it on reaches them (a member whose leave the role passed by has no other way to hear where
   * it went). Also when the role reached my leave while it was under way, and went on in the same step: a `role` commit
   * of mine past the epoch my leave was signed in.
   */
  private holdsRole(groupId: string, session: GroupSession | undefined): boolean {
    if (session?.status !== "left") return false;
    const since = this.stored.get(groupId)?.left?.bye?.e ?? session.epoch - 1;
    return session.admin === session.myKey || session.state.chain.some(c => c.k === "role" && c.by === session.myKey && c.e > since);
  }

  /** My tombstone's chain moved: my leave goes to the admin it names now, over our edge when it is up (and when it opens). */
  private async leaveFollows(groupId: string): Promise<void> {
    const group = this.stored.get(groupId), left = group?.left, session = this.sessions.get(groupId);
    const admin = session?.admin;
    if (!group || !left || !session || !admin || admin === session.myKey) return;
    if (admin !== left.admin) {
      group.left = { ...left, admin };
      await this.store.putGroup(group);
      this.reconcileEdges(groupId);
    }
    const edge = this.host.edges(groupId).get(admin);
    if (edge && this.host.linkReady(edge)) { try { this.sayLeave(groupId, session, group, edge); } catch { /* when it opens again */ } }
    const contact = group.contacts?.[admin];
    if (contact) { try { this.host.sendOnLink(contact, { t: "group-leave", g: groupId }); } catch { /* the edge carries it */ } }
  }

  /**
   * My leave, to the admin it is owed to: first the commits of my chain since I left, which that admin may lack (the
   * role came to it from a leaver, whose edge with it is the only one up), then the leave.
   */
  private sayLeave(groupId: string, session: GroupSession, group: StoredGroup, linkId: string): void {
    this.sayCommitsSinceLeave(groupId, session, group, linkId);
    this.host.sendOnLink(linkId, { t: "group-leave", g: groupId });
  }

  /** The commits of my chain since I left (at most `LEFT_COMMITS`), without a secret. */
  private sayCommitsSinceLeave(groupId: string, session: GroupSession, group: StoredGroup, linkId: string): void {
    const since = group.left?.bye?.e ?? session.epoch;
    for (let e = Math.max(since + 1, session.epoch - LEFT_COMMITS + 1); e <= session.epoch; e++) this.host.sendOnLink(linkId, farewellCommit(groupId, session, e));
  }

  /** A tombstone the role reached: it goes on (`nextAdmin`), and my leave with it. */
  private async handOn(groupId: string): Promise<void> {
    const session = this.sessions.get(groupId);
    if (!session || session.status !== "left" || session.admin !== session.myKey) { this.handOnAt.delete(groupId); return; }
    try { if (!(await session.handOnAfterLeave(by => this.nextAdmin(groupId, session, by)))) return; }
    catch { return; /* admin work off here, or its turn unconfirmed: tried again at the next tick */ }
    this.handOnAt.delete(groupId);
    await this.leaveFollows(groupId);
  }

  /** My leave, on an edge of my tombstone: to the admin, and signed to a hub, which carries it to an admin I have no edge with. */
  private sayLeft(groupId: string, peerKey: string, linkId: string): void {
    const group = this.stored.get(groupId), left = group?.left, session = this.sessions.get(groupId);
    if (!group || !left) return;
    if (peerKey === left.admin) { try { if (session) this.sayLeave(groupId, session, group, linkId); else this.host.sendOnLink(linkId, { t: "group-leave", g: groupId }); } catch { /* next time it opens */ } }
    else if (left.bye && left.hubs?.includes(peerKey)) { try { this.host.sendOnLink(linkId, left.bye); } catch { /* next time it opens */ } }
  }

  /** A validly signed commit, by the admin I told, that takes me out of the roster. */
  private removesMe(groupId: string, from: string, raw: unknown): boolean {
    const group = this.stored.get(groupId), session = this.sessions.get(groupId);
    // The admin's signature is what counts: with hubs, its commit comes through one of them.
    if (!group?.left || !session || (from !== group.left.admin && !group.left.hubs?.includes(from)) || !raw || typeof raw !== "object" || (raw as { t?: unknown }).t !== "group-commit") return false;
    const commit = verifyCommitSignature((raw as { commit?: unknown }).commit);
    return !!commit && commit.g === groupId && commit.by === group.left.admin && !rosterHas(commit.m, session.myKey);
  }

  /** An edge came up with groups on both sides: both sides say where they are. */
  edgeReady(groupId: string, peerKey: string, linkId: string): void {
    if (this.isCommunity(groupId)) { this.communities.edgeReady(groupId, peerKey, linkId); this.files?.edgeReady(groupId, peerKey, linkId); return; }
    if (this.stored.get(groupId)?.left) {
      const session = this.sessions.get(groupId), group = this.stored.get(groupId)!;
      if (session && group.farewells?.[peerKey] && !rosterHas(session.roster, peerKey)) { this.sayFarewell(groupId, session, group, peerKey, linkId); return; }
      // The admin was away when I left: now it hears it.
      this.sayLeft(groupId, peerKey, linkId);
      return;
    }
    const session = this.sessions.get(groupId), group = this.stored.get(groupId);
    if (session?.status === "active" && group?.farewells?.[peerKey] && !rosterHas(session.roster, peerKey)) { this.sayFarewell(groupId, session, group, peerKey, linkId); return; }
    if (!session || !group || session.status !== "active" || !rosterHas(session.roster, peerKey)) return;
    let told = this.told.get(groupId);
    if (!told) this.told.set(groupId, (told = new Set()));
    told.add(peerKey);
    // Its app has the group's keys: a decline over its chat says nothing about its place any more.
    const seen = !!group.unseen?.includes(peerKey);
    if (seen) { const unseen = group.unseen!.filter(key => key !== peerKey); group.unseen = unseen.length ? unseen : undefined; }
    const large = this.host.linkReady(linkId, GROUP_VERSION_LARGE) && this.markLarge(group, peerKey);
    // Whether its app takes part in hubs: one that does not keeps edges with the hubs (WISP 902 · Group Mesh § Hubs).
    const legacy = this.hubs.enabled && this.hubs.edgeReady(groupId, session, group, peerKey, this.host.linkReady(linkId, GROUP_VERSION_HUBS), this.now());
    if (large || legacy || seen) void this.store.putGroup(group).catch(() => {});
    // Its messages were just asked of another member: it hears where I am once that answer has come (`holdSync`).
    if (!this.holdSync(groupId, peerKey)) {
      try { this.host.sendOnLink(linkId, session.syncFrame(this.askOf(groupId, session, peerKey), peerKey)); } catch { return; /* it closed again */ }
    }
    // My name record: a hub passes it on to the members I have no edge with (WISP 902 § Messages, "The name record").
    const name = session.nameFrame();
    if (name) { try { this.host.sendOnLink(linkId, name); } catch { return; /* it closed again */ } }
    // The admin was away when a member's signed leave went round the hubs: it hears it now.
    // And the leave of my old key, when I came back by the link before it heard that leave.
    if (peerKey === session.admin) {
      const owed = this.owedBye(group, session, this.now());
      try { for (const bye of [...session.byesHeld(), ...owed ? [owed] : []]) this.host.sendOnLink(linkId, bye); } catch { /* next time it opens */ }
    }
    // The edge carries everything from here on: the entry session of my admission, and the admin's note of mine, go.
    // Frames for the other edges may still be on their way over it: a session kept for signaling goes a moment later.
    const kept = this.lingering.get(groupId);
    if (kept?.admin === peerKey) {
      if (this.signals.keptEntry(groupId) === kept.linkId) setTimeout(() => { if (this.lingering.get(groupId) === kept) void this.endLinger(groupId).catch(() => {}); }, ENTRY_RELEASE_MS);
      else void this.endLinger(groupId).catch(() => {});
    }
    this.welcomed.get(groupId)?.delete(peerKey);
    this.announceHere(groupId, session, peerKey);
    // This member may reach the ones whose edges are still down: my packets for those go through it.
    this.signals.edgeReady(groupId, session, peerKey, linkId);
    this.files?.edgeReady(groupId, peerKey, linkId);
    this.host.edgeUp?.(groupId, peerKey);
    this.host.emit(undefined, groupId);
  }

  /**
   * Admin side: a `group-decline` over the contact chat that let in a member never seen on an edge since. Its welcome
   * was lost and its app declined the invitation it still showed: it never had the group's keys, so it goes from the
   * roster (and may be invited again). True when one went.
   */
  private async declinedUnseen(groupId: string, group: StoredGroup, linkId: string): Promise<boolean> {
    const session = this.sessions.get(groupId);
    if (!session?.isAdmin || session.status !== "active" || !group.unseen) return false;
    const key = group.unseen.find(k => group.contacts?.[k] === linkId && rosterHas(session.roster, k));
    if (!key) return false;
    const edge = this.host.edges(groupId).get(key);
    if (edge && this.host.linkReady(edge)) return false;
    const unseen = group.unseen.filter(k => k !== key);
    group.unseen = unseen.length ? unseen : undefined;
    await this.remove(groupId, key).catch(() => {});
    await this.store.putGroup(group);
    this.host.emit(undefined, groupId);
    return true;
  }

  /** Admin side: a member in the roster never seen on an edge since it was let in, whose edge is not up now. */
  /** This member was sent its welcome again less than `REWELCOME_MS` ago, over its chat or through the link. */
  private rewelcomedLately(groupId: string, key: string): boolean {
    const last = this.rewelcomed.get(groupId)?.get(key);
    return last !== undefined && this.now() - last < REWELCOME_MS;
  }

  private noteRewelcome(groupId: string, key: string): void {
    let sent = this.rewelcomed.get(groupId);
    if (!sent) this.rewelcomed.set(groupId, (sent = new Map()));
    sent.set(key, this.now());
  }

  private unwelcomed(group: StoredGroup, session: GroupSession, key: string): boolean {
    if (!session.isAdmin || !group.unseen?.includes(key) || !rosterHas(session.roster, key)) return false;
    const edge = this.host.edges(group.id).get(key);
    return !(edge && this.host.linkReady(edge));
  }

  /** Records that a member's app takes rosters past eight; true when that is news (the caller saves). */
  private markLarge(group: StoredGroup, key: string): boolean {
    if (group.large?.includes(key)) return false;
    group.large = [...(group.large ?? []), key];
    return true;
  }

  /**
   * Why the group cannot have `size` members yet, or null. Past eight, every other member's app must have said it
   * takes a larger roster (an older one refuses the commit as malformed and stops following the group), and so must
   * the newcomer's, on `linkId`.
   */
  private growthBlocked(group: StoredGroup, session: GroupSession, size: number, linkId?: string): string | null {
    if (size > GROUP_MEMBER_CAP.max) return `A group holds ${GROUP_MEMBER_CAP.max} members at most`;
    // While hubs carry the group, a newcomer must take part: an app without hubs would wait on edges nobody opens.
    if (linkId && this.hubs.active(group.id, session, this.now()) && !this.host.linkReady(linkId, GROUP_VERSION_HUBS)) return "This group runs through hubs, which their app does not take part in: they need an updated Ghostly first.";
    if (size <= LEGACY_GROUP_MEMBERS) return null;
    if (linkId && !this.host.linkReady(linkId, GROUP_VERSION_LARGE)) return `Their app takes groups of ${LEGACY_GROUP_MEMBERS} at most: they need an updated Ghostly first.`;
    const large = new Set(group.large ?? []);
    const behind = session.others.filter(key => !large.has(key));
    if (!behind.length) return null;
    const names = behind.slice(0, 3).map(key => session.state.nicks[key] ?? `Member ${key.slice(0, 8)}`).join(", ");
    return `A group grows past ${LEGACY_GROUP_MEMBERS} only when everyone is on an updated Ghostly. Not seen updated yet: ${names}${behind.length > 3 ? ` and ${behind.length - 3} more` : ""}.`;
  }

  /**
   * Since when each member's edge has been down, counted only from an edge that was up (a member I have not reached
   * since I started is not someone who went away), for `group-here`.
   */
  private noteDown(groupId: string, session: GroupSession, away: string[], now: number): void {
    let down = this.downSince.get(groupId);
    if (!down) this.downSince.set(groupId, (down = new Map()));
    for (const key of session.others) {
      if (!away.includes(key)) down.set(key, 0);
      else if (down.get(key) === 0) down.set(key, now);
    }
  }

  /**
   * A member whose edge just opened again after a while away: the others are told (`group-here`), so they look fast
   * for it instead of at the slow pace of a large group's edges. Whoever reaches it first says so; one told a moment
   * ago stays quiet. Older apps drop the frame.
   */
  private announceHere(groupId: string, session: GroupSession, key: string): void {
    const now = this.now(), down = this.downSince.get(groupId);
    const since = down?.get(key);
    down?.set(key, 0);
    if (!since || now - since < HERE_AFTER_MS || sinceRepeat(this.hereHeard.get(groupId)?.get(key) ?? -Infinity, now) < HERE_AFTER_MS) return;
    const edges = this.host.edges(groupId);
    for (const other of session.others) {
      const edge = edges.get(other);
      if (other === key || !edge || !this.host.linkReady(edge)) continue;
      try { this.host.sendOnLink(edge, { t: "group-here", g: groupId, k: key }); } catch { /* closing */ }
    }
  }

  /** Told that a member is back: my edge to it looks fast a while, unless it is up already. */
  private heardHere(groupId: string, session: GroupSession, from: string, frame: Record<string, unknown>): void {
    const key = frame.k;
    if (typeof key !== "string" || key === session.myKey || key === from || !rosterHas(session.roster, key) || !rosterHas(session.roster, from)) return;
    let heard = this.hereHeard.get(groupId);
    if (!heard) this.hereHeard.set(groupId, (heard = new Map()));
    const now = this.now();
    if (sinceRepeat(heard.get(key) ?? -Infinity, now) < EXPECT_AGAIN_MS) return;
    heard.set(key, now);
    const edge = this.host.edges(groupId).get(key);
    if (!edge || this.host.linkReady(edge)) return;
    const acted = (this.hereActed.get(groupId) ?? []).filter(at => sinceRepeat(at, now) < 60_000);
    if (acted.length >= HERE_PER_MINUTE) return;
    this.hereActed.set(groupId, [...acted, now]);
    this.host.expectPeer?.(edge);
  }

  /** Members whose edges to me are down. */
  private unreachable(groupId: string, session: GroupSession): string[] {
    const edges = this.host.edges(groupId);
    return session.others.filter(key => { const edge = edges.get(key); return !edge || !this.host.linkReady(edge); });
  }

  /**
   * The unreachable members whose messages `via` should hand on to me: each is asked of one connected member at a
   * time, so a member whose edges open one after another is not sent the same messages by each of them. Those whose
   * edge opened in the same moment, not told yet, are asked of `via` too, and their syncs wait for its answer
   * (`holdSync`): each told at once answered with its own lines alone, and a conversation two of them had while I was
   * away came as all of one's lines, then all of the other's.
   */
  private askOf(groupId: string, session: GroupSession, via: string): string[] {
    let asked = this.relayAsked.get(groupId);
    if (!asked) this.relayAsked.set(groupId, (asked = new Map()));
    const edges = this.host.edges(groupId), now = this.now(), told = this.told.get(groupId);
    const up = (key: string) => { const edge = edges.get(key); return !!edge && this.host.linkReady(edge); };
    const out: string[] = [];
    for (const key of session.others.filter(key => !up(key) || !told?.has(key))) {
      if (key === via) continue;
      // Asked lately of a member still connected (this one included): its answer is on the way.
      const prior = asked.get(key);
      if (prior && up(prior.via) && sinceRepeat(prior.at, now) < MESH_GOSSIP_MS) continue;
      asked.set(key, { via, at: now });
      out.push(key);
    }
    const lacking = session.lacking();
    out.push(...this.gapsOf(groupId, session, via, lacking));
    this.ownGap(groupId, session, via, lacking);
    // What this sync asks for is the gossip turn's job too: the next one waits.
    if (out.length) this.lastGossip.set(groupId, now);
    return out;
  }

  /** When `via` was last asked for another member's messages (`askOf`), or 0: what it sends written before that is its answer. */
  private askedAt(groupId: string, via: string): number {
    let at = 0;
    for (const asked of this.relayAsked.get(groupId)?.values() ?? []) if (asked.via === via && asked.at > at) at = asked.at;
    return at;
  }

  /**
   * Whether the answer of the member asked for someone's messages may still be coming: its edge up, asked under
   * `MESH_SYNC_HOLD_MAX_MS` ago, and a message of its answer (or the asking) under `MESH_SYNC_HOLD_MS` ago; or, however
   * long ago, frames of its edge still waiting to be handled here. An app that handles a frame a second was still on the
   * others' syncs ahead of that answer 1.5 s after the ask, and on its 200 messages three minutes after: the next member
   * was asked for the same messages, and both handed them on.
   */
  private answering(groupId: string, { via, at }: { via: string; at: number }, now: number): boolean {
    const edge = this.host.edges(groupId).get(via);
    if (!edge || !this.host.linkReady(edge)) return false;
    if ((this.host.linkWaiting?.(edge) ?? 0) > 0) return true;
    return now - at < MESH_SYNC_HOLD_MAX_MS && sinceRepeat(Math.max(at, this.lastHanded.get(groupId)?.get(via) ?? 0), now) < MESH_SYNC_HOLD_MS;
  }

  /**
   * Whether the sync to a member whose edge just opened waits (`heldSyncs` sends it): its messages were asked of
   * another member a moment ago, and that answer holds them among everyone's in the order they were written. Its own
   * answer now would bring the same messages on their own, ahead of or behind the others' lines.
   */
  private holdSync(groupId: string, peerKey: string): boolean {
    const asked = this.relayAsked.get(groupId)?.get(peerKey);
    if (!asked || asked.via === peerKey || !this.answering(groupId, asked, this.now())) {
      this.syncHeld.get(groupId)?.delete(peerKey);
      // Reached again: what was asked for it while it was unreachable is over, and the next time it is, it is asked for anew.
      this.relayAsked.get(groupId)?.delete(peerKey);
      return false;
    }
    let held = this.syncHeld.get(groupId);
    if (!held) this.syncHeld.set(groupId, (held = new Map()));
    held.set(peerKey, { ...asked });
    return true;
  }

  /**
   * The syncs that waited for another member's answer (`holdSync`), once it has come: for what it did not hand on.
   * One member at a time: the first is told and asked for the others too, which wait for its answer in turn. Told
   * together, each answered with its own messages alone, and when the member asked first had been away too (it held
   * little of what was missed) a conversation came as one member's lines, then the next's.
   */
  private heldSyncs(groupId: string, session: GroupSession, now: number): void {
    const held = this.syncHeld.get(groupId);
    if (!held?.size) return;
    const edges = this.host.edges(groupId), asked = this.relayAsked.get(groupId);
    const due: string[] = [];
    for (const [key, of] of held) {
      if (this.answering(groupId, of, now)) continue;
      held.delete(key);
      if (asked?.get(key)?.via === of.via) asked.delete(key);
      const edge = edges.get(key);
      if (edge && this.host.linkReady(edge) && rosterHas(session.roster, key)) due.push(key);
    }
    const [next, ...rest] = due;
    if (!next) return;
    const ask = new Set(this.askOf(groupId, session, next));
    for (const key of rest) {
      ask.add(key);
      asked?.set(key, { via: next, at: now });
      held.set(key, { via: next, at: now });
    }
    try { this.host.sendOnLink(edges.get(next)!, session.syncFrame([...ask], next)); } catch { /* it closed: it is told when it opens again, and the others at the next tick */ }
  }

  /**
   * Reachable members whose messages below the highest seen never reached me, for `via` to hand on: their own answer
   * comes from their last `GROUP_LIMITS.outlog` only (WISP 902 § Catch-up), the rest another member may hold. As
   * `askOf`, one member at a time, and each member once until what is missing changes.
   */
  private gapsOf(groupId: string, session: GroupSession, via: string, lacking: Map<string, string>): string[] {
    if (!lacking.size) return [];
    let asked = this.relayAsked.get(groupId), tried = this.gapsAsked.get(groupId);
    if (!asked) this.relayAsked.set(groupId, (asked = new Map()));
    if (!tried) this.gapsAsked.set(groupId, (tried = new Map()));
    const edges = this.host.edges(groupId), now = this.now();
    const up = (key: string) => { const edge = edges.get(key); return !!edge && this.host.linkReady(edge); };
    for (const key of tried.keys()) if (!lacking.has(key)) tried.delete(key);
    const out: string[] = [];
    for (const [key, mark] of lacking) {
      if (key === via || !up(key) || !session.mayHold(via, key)) continue;
      const prior = asked.get(key);
      if (prior && prior.via !== via && up(prior.via) && sinceRepeat(prior.at, now) < MESH_GOSSIP_MS && session.mayHold(prior.via, key)) continue;
      let entry = tried.get(key);
      if (!entry || entry.mark !== mark) tried.set(key, (entry = { mark, of: new Set(), noticed: entry?.noticed, last: entry?.last }));
      if (entry.of.has(via)) continue;
      entry.of.add(via);
      entry.at = now;
      entry.last = { via, at: now, asked: session.missOf(key) };
      asked.set(key, { via, at: now });
      out.push(key);
    }
    return out;
  }

  /**
   * Whether a sync to `via` asks it for its own messages that never reached me, for the first time since what is
   * missing changed: any sync names them (`miss`), and an author answers from its own log (`GROUP_LIMITS.outlog`) and
   * the frames past it members did not take at its pace (`GroupState.owed`).
   */
  private ownGap(groupId: string, session: GroupSession, via: string, lacking: Map<string, string>): boolean {
    const mark = lacking.get(via);
    if (mark === undefined) return false;
    let tried = this.gapsAsked.get(groupId);
    if (!tried) this.gapsAsked.set(groupId, (tried = new Map()));
    let entry = tried.get(via);
    const now = this.now();
    // Noticed now, if not before: its answer (its last 32) shows what is below them, which `gapsAgain` asks another for
    // `MESH_GAP_AGAIN_MS` later, not at the next gossip turn.
    if (!entry || entry.mark !== mark) tried.set(via, (entry = { mark, of: new Set(), noticed: entry?.noticed ?? now, last: entry?.last, own: entry?.own }));
    if (entry.of.has(via)) return false;
    entry.of.add(via);
    entry.at = now;
    entry.own = { at: now, asked: session.missOf(via) };
    return true;
  }

  /** Whether some of a member's messages are still on their way (not known gone): in any epoch, or in those below `below`. */
  private onTheirWay(groupId: string, sender: string, below = Infinity): boolean {
    const gone = this.gapsGone.get(groupId)?.get(sender);
    return Object.entries(this.sessions.get(groupId)?.missOf(sender) ?? {}).some(([e, gaps]) => Number(e) < below && gaps.some(n => n > (gone?.[e] ?? -1)));
  }

  /**
   * Messages nobody holds any more: every connected member, their author included, was asked for the same missing
   * numbers `MESH_GAP_AGAIN_MS` ago or more and none arrived. An author keeps its last 32 and the others the group's
   * last 256 (WISP 902 § Bounds), so what a sync names and nobody hands on is gone, and so is what is below it (logs
   * drop the oldest first). The member list counted them until the next epoch, as if they were still on their way.
   */
  private gapsSettle(groupId: string, session: GroupSession, now: number, connected: readonly string[], lacking: Map<string, string>): void {
    const tried = this.gapsAsked.get(groupId);
    if (!tried) return;
    let changed = false;
    for (const [key, mark] of lacking) {
      const entry = tried.get(key);
      if (!entry || entry.mark !== mark || entry.at === undefined || sinceRepeat(entry.at, now) < MESH_GAP_AGAIN_MS) continue;
      // A member let in since those epochs is not asked (`gapsOf`): it holds none of them.
      if (!connected.includes(key) || !connected.every(member => entry.of.has(member) || !session.mayHold(member, key))) continue;
      let gone = this.gapsGone.get(groupId);
      if (!gone) this.gapsGone.set(groupId, (gone = new Map()));
      const upTo = { ...gone.get(key) };
      for (const [e, numbers] of Object.entries(session.missOf(key))) {
        const top = Math.max(...numbers);
        if (top > (upTo[e] ?? -1)) { upTo[e] = top; changed = true; }
      }
      gone.set(key, upTo);
    }
    if (changed) this.host.emit(undefined, groupId);
  }

  /**
   * Gaps asked for sooner than the gossip turn: one noticed `MESH_GAP_AGAIN_MS` ago and not asked for yet (an author's
   * own answer, its last 32, showed what is below them) goes to a connected member now; and a member that handed on some
   * of what I last asked it for likely holds the rest, so it is asked for the next numbers `MESH_GAP_AGAIN_MS` after. A
   * member back after 200 messages of one author has them in about a minute, not 32 a gossip turn. One that handed
   * nothing on waits for the gossip turn, as before.
   */
  private gapsAgain(groupId: string, session: GroupSession, now: number, connected: readonly string[]): void {
    if (sinceRepeat(this.gapsLooked.get(groupId) ?? -Infinity, now) < MESH_GAP_AGAIN_MS / 2) return;
    this.gapsLooked.set(groupId, now);
    const lacking = session.lacking();
    let tried = this.gapsAsked.get(groupId);
    if (!lacking.size && !tried?.size) return;
    if (!tried) this.gapsAsked.set(groupId, (tried = new Map()));
    for (const key of tried.keys()) if (!lacking.has(key)) tried.delete(key);
    this.gapsSettle(groupId, session, now, connected, lacking);
    const edges = this.host.edges(groupId), again = new Map<string, string[]>(), fresh = new Map<string, string>();
    const up = (key: string) => { const edge = edges.get(key); return !!edge && this.host.linkReady(edge); };
    for (const [key, mark] of lacking) {
      let entry = tried.get(key);
      if (!entry) tried.set(key, (entry = { mark, of: new Set(), noticed: now }));
      const { last, own } = entry;
      if (!up(key)) continue;
      // The author handed on some of what I asked it for (one of a burst past its pace, kept, `GroupState.owed`): it
      // holds the rest, and is asked again, a pace's worth at a time.
      if (own && sinceRepeat(own.at, now) >= MESH_GAP_AGAIN_MS && session.filledSince(key, own.asked)) {
        entry.of.add(key);
        entry.at = now;
        entry.own = { at: now, asked: session.missOf(key) };
        try { this.host.sendOnLink(edges.get(key)!, session.syncFrame([], key)); } catch { /* it closed: the gossip turn asks it */ }
        continue;
      }
      if (!last) {
        // Noticed before the clock went back (dated after now): noticed now, so it waits `MESH_GAP_AGAIN_MS`, not the step.
        if ((entry.noticed ?? now) > now) entry.noticed = now;
        if (now - (entry.noticed ?? now) >= MESH_GAP_AGAIN_MS) fresh.set(key, mark);
        continue;
      }
      if (sinceRepeat(last.at, now) < MESH_GAP_AGAIN_MS || !up(last.via)) continue;
      if (!session.filledSince(key, last.asked)) continue;
      // What is left is of epochs it was not in (it was let in since): another member is asked now.
      if (session.mayHold(last.via, key)) again.set(last.via, [...(again.get(last.via) ?? []), key]); else fresh.set(key, mark);
    }
    const asked = this.relayAsked.get(groupId);
    for (const [via, keys] of again) {
      for (const key of keys) {
        tried.set(key, { mark: lacking.get(key)!, of: new Set([via]), at: now, last: { via, at: now, asked: session.missOf(key) }, own: tried.get(key)?.own });
        asked?.set(key, { via, at: now });
      }
      try { this.host.sendOnLink(edges.get(via)!, session.syncFrame(keys, via)); } catch { /* it closed: the gossip turn asks another */ }
    }
    if (!fresh.size || !connected.length) return;
    // The gossip turn's next member that is not one of the authors asked for, when there is another: an author hands on
    // nobody's messages of its own, and one let in since holds none of them. Taken from the turns' own order, the next
    // turns go on to the members not asked yet.
    const at = () => connected[(gossipStart(session.myKey) + this.gossipTurn++) % connected.length]!;
    const helps = (member: string) => !fresh.has(member) && [...fresh.keys()].some(key => session.mayHold(member, key));
    let via = at();
    for (let i = 1; i < connected.length && !helps(via); i++) via = at();
    const keys = this.gapsOf(groupId, session, via, fresh);
    if (!keys.length) return;
    // As `askOf`: this is the gossip turn's ask, and the next waits a whole turn. Sooner, it found this one's answer
    // still on its way (`gapsOf`) and asked nobody, and the turn after that went to a member asked already.
    this.lastGossip.set(groupId, now);
    try { this.host.sendOnLink(edges.get(via)!, session.syncFrame(keys, via)); } catch { /* it closed: the gossip turn asks another */ }
  }

  /**
   * While some member is unreachable, or some of a member's messages never reached me (`gapsOf`), one connected member
   * (in turn) is asked, once a `MESH_GOSSIP_MS`, for what it has from them: a message sent while the author could reach
   * it and not me gets here within that, without either edge opening again. Edges the roster asks for and that do not
   * exist are opened again.
   */
  private meshTick(now: number): void {
    this.tickNow = now;
    const reconcile = sinceRepeat(this.lastReconcile, now) >= RECONCILE_MS;
    if (reconcile) this.lastReconcile = now;
    for (const [groupId, session] of this.sessions) {
      if (session.status !== "active" || this.stored.get(groupId)?.left) continue;
      // What I wrote while behind on the chain, for the members let in meanwhile (WISP 902 § Catch-up).
      void session.reseal().catch(() => {});
      // What I wrote before a hub I count on was let in, for it to carry to the members who can read it (WISP 902 § Catch-up).
      void session.carryOwn().catch(() => {});
      // A text of mine an app killed mid-send saved but did not store or say (WISP 902 § Messages).
      void session.resume().catch(() => {});
      // My name, to members that may have no edge with me: once per start and on a rename (WISP 902 § Messages).
      void session.sayName().catch(() => {});
      this.farewellsTick(groupId, session, now);
      this.heldSyncs(groupId, session, now);
      if (reconcile) {
        const edges = this.host.edges(groupId);
        // A large group's edges follow its hubs, every tick (`hubsTick`).
        if (!this.hubs.large(session) && session.others.some(key => !edges.has(key))) this.reconcileEdges(groupId);
      }
      const down = this.unreachable(groupId, session);
      this.noteDown(groupId, session, down, now);
      const told = this.told.get(groupId);
      for (const key of down) told?.delete(key);
      // An edge up whose member is not told yet (its `edgeReady` comes in the same moment) is asked for, not of.
      const connected = session.others.filter(key => !down.includes(key) && told?.has(key));
      const away = session.others.filter(key => !connected.includes(key));
      this.gapsAgain(groupId, session, now, connected);
      if (sinceRepeat(this.lastGossip.get(groupId) ?? -Infinity, now) < MESH_GOSSIP_MS) continue;
      const edges = this.host.edges(groupId);
      if (!connected.length) continue;
      const lacking = session.lacking();
      if (!away.length && !lacking.size) continue;
      this.lastGossip.set(groupId, now);
      // Each member starts its turns at a place of its own (from its key): members cut off from the same member (a Mac
      // past its budget) have much the same list and turn count, and in step they would all ask the same ones, those
      // cut off too, for minutes on end. Spread out, some ask a member that has it, and the others then get it from them.
      const via = connected[(gossipStart(session.myKey) + this.gossipTurn++) % connected.length];
      const asked = this.relayAsked.get(groupId) ?? new Map<string, { via: string; at: number }>();
      this.relayAsked.set(groupId, asked);
      for (const key of away) asked.set(key, { via, at: now });
      const ask = [...away, ...this.gapsOf(groupId, session, via, lacking)];
      // An author is asked for its own with no `ask`: the sync alone names what is missing.
      if (!this.ownGap(groupId, session, via, lacking) && !ask.length) continue;
      try { this.host.sendOnLink(edges.get(via)!, session.syncFrame(ask, via)); } catch { /* it closed: the next turn asks another */ }
    }
  }

  /** A removed member told a moment ago, or waited for a week: its edge goes, and nothing more is kept about it. */
  private farewellsTick(groupId: string, session: GroupSession, now: number): void {
    const group = this.stored.get(groupId);
    if (!group?.farewells) return;
    const waiting = new Set(this.farewellKeys(group, session, now));
    const done = Object.keys(group.farewells).filter(key => !waiting.has(key));
    if (!done.length) return;
    for (const key of done) this.dropFarewell(group, key);
    void this.store.putGroup(group).catch(() => {});
    this.reconcileEdges(groupId);
  }

  edgeNick(groupId: string, peerKey: string, nick: string | undefined): void {
    if (this.isCommunity(groupId)) { this.communities.edgeNick(groupId, peerKey, nick); return; }
    const session = this.sessions.get(groupId);
    // Someone I removed and wait for, to tell it: nothing it says is kept.
    if (session && this.stored.get(groupId)?.farewells?.[peerKey] && !rosterHas(session.roster, peerKey)) return;
    void session?.setNick(peerKey, nick);
  }

  // -- internals -----------------------------------------------------------

  /**
   * A message's row took the frame it came in: past `GROUP_LIMITS.relay` frames (or their bytes) in a group, the oldest
   * rows give theirs up, so a group's history holds the frames of its newest messages only.
   */
  private async frameKept(groupId: string, id: string, frame: GroupMessageFrame): Promise<void> {
    let kept = this.framesKept.get(groupId);
    if (!kept) this.framesKept.set(groupId, (kept = []));
    // The whole copy of a message stored before (`completeMessage`) takes its row's place in the line once.
    if (kept.some(k => k.id === id)) return;
    kept.push({ id, bytes: frameBytes(frame) });
    let bytes = kept.reduce((sum, k) => sum + k.bytes, 0);
    while (kept.length > GROUP_LIMITS.relay || bytes > GROUP_LIMITS.relayBytes) {
      const oldest = kept.shift()!;
      bytes -= oldest.bytes;
      await this.host.forgetFrame?.(MESSAGE_LINK(groupId), oldest.id).catch(() => {});
    }
  }

  private session(groupId: string): GroupSession {
    const session = this.sessions.get(groupId);
    if (!session) throw new Error("Group not found");
    return session;
  }

  /**
   * Out of a private group by the commit made at `removedAt` (its signer's clock): my lines written after it, while this
   * app still held the group as active, reached nobody (the admin's edge kept to tell me reads my sync alone, the members
   * closed theirs) and nothing says them again. They are marked not sent, not left "Sent" for a text nobody got. Read
   * from the newest back, as far as that commit.
   */
  private async unsentAfterRemoval(groupId: string, me: string, removedAt: number): Promise<void> {
    if (!this.host.notSent) return;
    const linkId = MESSAGE_LINK(groupId), ids: string[] = [];
    const take = (rows: readonly StoredMessage[]) => {
      for (const m of rows) if (m.sender === "me" && !m.event && !m.delivery && m.timestamp > removedAt && meshMessageRef(m.id)?.s === me) ids.push(m.id);
    };
    if (this.store.getMessagePage) {
      let page = await this.store.getMessagePage(linkId, { limit: 64 });
      take(page.messages);
      while (page.more && page.messages.length && page.messages[0]!.timestamp > removedAt) {
        const oldest = page.messages[0]!;
        page = await this.store.getMessagePage(linkId, { limit: 64, before: { timestamp: oldest.timestamp, id: oldest.id } });
        take(page.messages);
      }
    } else take(await this.store.getMessages(linkId));
    if (ids.length) await this.host.notSent(linkId, ids, NotSent.REMOVED);
  }

  /** Tells a group's session the numbers its own rows hold (`GroupSession.ownRows`). */
  private ownRows(groupId: string, history: readonly StoredMessage[]): void {
    const session = this.sessions.get(groupId);
    if (!session) return;
    const rows: { epoch: number; seq: number }[] = [];
    for (const m of history) {
      const ref = m.sender === "me" ? meshMessageRef(m.id) : null;
      if (ref && ref.s === session.myKey) rows.push({ epoch: ref.e, seq: ref.n });
    }
    session.ownRows(rows);
  }

  /** One-time paged backfill of `GroupState.rowHigh` using `getMessagePage` chunks instead of `getMessages`. */
  private async backfillOwnRows(groupId: string, recent: MessagePage): Promise<void> {
    const session = this.sessions.get(groupId);
    if (!session) return;
    const rows: { epoch: number; seq: number }[] = [];
    const collect = (batch: readonly StoredMessage[]) => {
      for (const m of batch) {
        const ref = m.sender === "me" ? meshMessageRef(m.id) : null;
        if (ref && ref.s === session.myKey) rows.push({ epoch: ref.e, seq: ref.n });
      }
    };
    collect(recent.messages);
    let page = recent;
    while (page.more && page.messages.length && this.store.getMessagePage) {
      const oldest = page.messages[0]!;
      page = await this.store.getMessagePage(MESSAGE_LINK(groupId), { limit: 512, before: { timestamp: oldest.timestamp, id: oldest.id } });
      collect(page.messages);
    }
    session.ownRows(rows);
  }

  /** `frames`: what the group's rows hold to hand on, oldest first (none yet for a group just made, joined or given back). */
  private attach(state: GroupState, frames: GroupMessageFrame[] = []): void {
    const session: GroupSession = new GroupSession(state, {
      clock: () => this.now(),
      nick: () => this.host.myNick?.(),
      seqFloor: () => this.host.seqFloor?.() ?? 0,
      adminWork: () => this.host.adminWork?.(state.id) ?? true,
      adminTurn: () => this.host.adminTurn?.(state.id) ?? Promise.resolve(true),
      removed: id => this.isRemoved(state.id, id),
      save: async next => {
        const group = this.stored.get(state.id);
        // A save that was due when the group was forgotten (`GROUP_LIMITS.saveWithinMs`) is not one of the group joined again.
        if (!group || this.sessions.get(state.id) !== session) return;
        group.state = next;
        await this.rows.save(group);
      },
      send: (to, frame: GroupEdgeFrame) => {
        const edge = this.host.edges(state.id).get(to);
        try {
          if (!edge) throw new Error("no edge");
          this.host.sendOnLink(edge, frame);
        } catch {
          // Down: the sync on reopening carries it. A commit also goes, now, to someone just let in whose entry session is
          // still open (`welcomed`): it must not wait for the edge to learn that the roster moved.
          const entry = frame.t === "group-commit" ? this.welcomed.get(state.id)?.get(to) : undefined;
          if (entry) { try { this.host.sendOnLink(entry, frame); } catch { /* closed: the edge's sync carries it */ } }
          return false;
        }
        // Mine, taken by an edge (the first time, or again in a catch-up), once the member's app handled it: what
        // `--wait sent` waits for. A frame said again (I was behind when I wrote it) counts for the message it first was.
        if ((frame.t === "group-msg" || frame.t === GROUP_EDIT_FRAME) && frame.s === session.myKey) {
          const id = session.messageIdOf(frame);
          this.handledTakes.took(edge, state.id, frame.t === GROUP_EDIT_FRAME ? editKey(id, frame.v) : id);
        }
        // My statement of the group's name (or picture, or hubs), said when it was made or handed again to an edge whose
        // sync holds an older one: what a one-shot `group rename` waits for, or it ends before any edge was open.
        if (frame.t === "group-meta" && frame.by === session.myKey) this.handledTakes.took(edge, state.id, metaKey(frame.e, frame.r));
        return true;
      },
      message: async m => {
        // The sender picks the time: the store keeps it beside the row and places the row where it comes (`arrivalKey`),
        // so neither the history nor the list of groups follows a member's clock.
        const timestamp = m.timestamp;
        const mentioned = m.sender !== session.myKey && mentionsMember(m.mentions, session.myKey);
        // A file it announces (WISP 503): kept here, and fetched now when it is one this device takes by itself. Not one of
        // a message deleted for everyone that comes after its removal: its row is not stored, and its file stays away too.
        const file = m.file && this.files && !this.isRemoved(state.id, m.id) ? await this.files.announced(state.id, { id: m.id, sender: m.sender, epoch: m.epoch, file: m.file }, session.myKey) : undefined;
        const message: StoredMessage = { linkId: MESSAGE_LINK(state.id), id: m.id, text: file ? groupFileText(m.text, m.file!) : m.text, sender: m.sender === session.myKey ? "me" : "peer", member: m.sender, timestamp, via: "datalink",
          ...mentionFields(m.mentions, mentioned), ...(m.reply && { replyTo: groupReply(m.reply, session.myKey) }), ...(m.forwarded && { forwarded: m.forwarded }), ...(m.card && { card: m.card }), ...(file && { file }),
          ...(m.frame && { frame: m.frame }) };
        // A copy handed on stripped came first: the whole one adds what it lacked (WISP 902 · Group Mesh § Catch-up).
        const completed = !!m.completes && !!this.host.completeMessage;
        // Older than a message of its author placed already (a catch-up's older page): just above it, where there is room.
        const row = { sender: m.sender, epoch: m.epoch, seq: m.seq, id: m.id };
        const above = completed || m.sender === session.myKey ? undefined : this.authorOrder.above(state.id, row);
        const place = above === undefined ? undefined : await this.host.placeAbove?.(message.linkId, above).catch(() => undefined);
        const placedAbove = place === undefined ? undefined : above;
        // Its place is taken as the store is called, after the last await before it: the line order follows it from there.
        const placing = completed ? undefined : this.lineOrder.placing(MESSAGE_LINK(state.id), { id: m.id, epoch: m.epoch, line: false }, this.now(), placedAbove);
        const edited = completed ? await this.host.completeMessage!(message) : undefined;
        const stored = completed ? false : await this.host.storeMessage(message, m.live, place);
        placing?.(stored !== false);
        // On its row now: new, or the whole copy of one stored before. A copy I had already changes no row.
        if (m.frame && (completed || stored !== false)) await this.frameKept(state.id, m.id, m.frame);
        // Mine are followed too: a member's rows placed again take along the lines written after them, mine included.
        if (!completed && stored !== false) this.authorOrder.placed(state.id, { ...row, at: this.now() }, placedAbove);
        // Deleted for everyone while its file was being taken (a whole copy completing a stripped one too): the file goes.
        if (stored === false && file && this.isRemoved(state.id, m.id)) await this.files?.forget(state.id, m.id);
        // A copy of a line deleted for everyone, refused: it moves no mark (agents#1645). A member away when it was
        // written and deleted got an "@" for a line it never sees.
        if (stored === false && !completed && this.isRemoved(state.id, m.id)) { this.typings.messageFrom(state.id, m.sender); return; }
        const came = m.sender === session.myKey ? timestamp : cameAt(timestamp, stored, arrivalNow(this.now()));
        // Completing a row an edit took meanwhile: the original's mention marks only if the edit still names me as it did.
        // So does a new row whose edit came first (`GroupEdits.stored`, as it was stored): it may name me no more.
        const early = mentioned && !completed && stored !== false ? await this.store.getMessage?.(message.linkId, m.id) : undefined;
        const marked = mentioned && (!edited || marksMention(edited)) && (!early || marksMention(early));
        const quietProtocol =
          Boolean(this.host.isEscrowProtocol?.(MESSAGE_LINK(state.id), m.id)) ||
          isHiddenPlsEscrowProtocolMessage(message);
        if (!quietProtocol) {
          markCame(this.marks, state.id, m.id, came, m.sender !== session.myKey, marked, stored !== false);
          noteCame(this.stored.get(state.id), came, m.sender !== session.myKey, marked, this.marks.by.get(state.id));
        }
        // Placed above a row already here, not at the end: the "@"s `MentionsBack` keeps may no longer go newest first.
        if (placedAbove !== undefined) forgetMentions(this.marks, state.id);
        // A new row's marks (the list's order, unread) moved after its state was asked for: this group's view, named again.
        if (stored !== false) this.host.emit(undefined, state.id);
        // What the member was typing arrived: it is not typing any more.
        this.typings.messageFrom(state.id, m.sender);
      },
      // Said again for a message I had read: its row takes this frame, the one a member who could not read the first asks for.
      kept: async (id, frame) => {
        await this.host.keepFrame?.(MESSAGE_LINK(state.id), id, frame).catch(() => {});
        await this.frameKept(state.id, id, frame);
        // Its file, if it has one, may be served to the members of the epoch it was said again under.
        this.files?.arrivedAgain(state.id, id, frame.e);
      },
      edit: e => this.host.groupEdit?.(state.id, e),
      // My edit of a message older than my hubs goes to them too: they carry it to the members of its epoch (WISP 902 § Hubs).
      carriers: () => this.hubs.active(state.id, session, this.now()) ? this.hubs.hubs(state.id, session, this.now()) : [],
      changed: () => {
        // Taken out as a hub: my edges stay a moment, for my last act, passing on the commit that says so (WISP 902 § Hubs).
        if (session.status === "removed" && this.hubs.isHub(state.id) && !this.removedAt.has(state.id)) this.removedAt.set(state.id, this.now());
        // A line the device had no room to keep is not one more error: the change itself is the session's.
        this.membershipChanged(state.id).catch(() => {});
      },
      metaChanged: (by, change, at) => { this.metaChanged(state.id, session, by, change, at).catch(() => {}); },
      // A catch-up answer goes a slice at a time, each once the member's app handled the last (`GROUP_LIMITS.catchUpSlice`).
      ...(this.host.linkHandled && {
        handled: (to: string) => {
          const edge = this.host.edges(state.id).get(to);
          return edge && this.host.linkHandled ? this.host.linkHandled(edge) : Promise.resolve(false);
        },
      }),
    }, frames);
    this.sessions.set(state.id, session);
    this.lastRoster.set(state.id, session.roster);
    this.lastTold.set(state.id, { status: session.status, top: session.top });
  }

  private async membershipChanged(groupId: string): Promise<void> {
    const session = this.sessions.get(groupId);
    if (!session) return;
    const before = this.lastRoster.get(groupId) ?? [], after = session.roster, top = session.top;
    this.lastRoster.set(groupId, after);
    // A session changes for much besides its membership (a member's name, a secret, the picture): each line says one
    // change of the chain or of my status, once, never again for the same one (each line is a new row, and was a sound).
    const told = this.lastTold.get(groupId);
    const moved = told?.top !== top, statusChanged = told?.status !== session.status;
    this.lastTold.set(groupId, { status: session.status, top });
    const name = (key: string) => key === session.myKey ? "You" : session.state.nicks[key] ?? `Member ${key.slice(0, 8)}`;
    // When the change was made (its commit's time), not when it got here: a member back after a while reads each line
    // among the messages of its moment. Stamped on arrival, they all came after everything it had missed.
    const when = moved ? receivedTimestamp(top.ts) : Date.now();
    if (session.status === "removed") {
      if (statusChanged) await this.event(groupId, "removed", session.state.statusReason ?? "You were removed from this group", when, session.epoch);
      // The commit that took me out is here (told out of band first, it may come later): what I wrote after it went nowhere.
      if ((statusChanged || moved) && !rosterHas(top.m, session.myKey)) await this.unsentAfterRemoval(groupId, session.myKey, top.ts);
    }
    else if (session.status === "forked") { if (statusChanged) await this.event(groupId, "forked", session.state.statusReason ?? "The membership history forked", when, session.epoch); }
    else if (session.status === "active" && moved) {
      for (const [key] of after) if (!rosterHas(before, key) && key !== session.myKey) await this.event(groupId, "joined", `${name(key)} joined`, when, top.e, key);
      const gone = before.filter(([key]) => !rosterHas(after, key)).map(([key]) => key);
      this.hubs.removed(groupId, gone, this.now());
      // The commit that took the member out: one who left on their own has the admin's `left` mark on it (WISP 902 §
      // Admission and departure); one removed, the admin who signed it named on the line.
      const chain = session.state.chain;
      const removal = (key: string) => {
        for (let e = chain.length - 1; e > 0; e--) if (chain[e].k === "remove" && chain[e].s === key) return e;
        return -1;
      };
      for (const key of gone) {
        const e = removal(key), by = e > 0 && chain[e].by !== key ? chain[e].by : undefined;
        if (e > 0 && session.state.leftMarks?.[e]) await this.event(groupId, "left", `${name(key)} left`, when, top.e, key);
        else if (by) await this.event(groupId, "gone", `${name(by)} removed ${name(key)}`, when, top.e, key, by);
        else await this.event(groupId, "gone", `${name(key)} is no longer a member`, when, top.e, key);
      }
      if (top.k === "role") await this.event(groupId, "admin", `${name(top.s!)} ${top.s === session.myKey ? "are" : "is"} now the admin`, when, top.e, top.s);
      if (top.k === "rotate") await this.event(groupId, "rotated", "Keys rotated: a fresh epoch", when, top.e);
    }
    // A pin by someone no longer a member goes with them (WISP 902 · Group Mesh § Pinned message).
    const group = this.stored.get(groupId);
    if (session.status === "active" && group?.pin && pinOfFormerMember(group.pin, key => rosterHas(after, key))) {
      group.pin = droppedPin(group.pin, this.now());
      await this.store.putGroup(group);
    }
    // Whoever the chain took out is out of the call at once (WISP 603 § The call); out of the group myself, nobody is.
    if (session.status === "active") this.meshCalls.removed({ id: groupId, active: true }, before.filter(([key]) => !rosterHas(after, key)).map(([key]) => key));
    else this.meshCalls.forget(groupId);
    this.reconcileEdges(groupId);
    this.host.membersChanged?.(groupId);
    this.host.emit(undefined, groupId);
  }

  /** `at`: when the admin signed the statement (the line's time, as a commit's is its line's). */
  private async metaChanged(groupId: string, session: GroupSession, by: string | undefined, change: GroupMetaChange, at?: number): Promise<void> {
    const name = by === undefined ? undefined : by === session.myKey ? "You" : session.state.nicks[by] ?? `Member ${by.slice(0, 8)}`;
    const when = at === undefined ? Date.now() : receivedTimestamp(at);
    for (const line of metaLines(name, change, session.name)) await this.event(groupId, line.event, line.text, when, session.epoch, by);
    this.host.emit(undefined, groupId);
  }

  /**
   * Every other member has an edge, nobody else does; none once I am out. With hubs, only the edges they ask for
   * (`MeshHubs.wanted`); after I left, the edges to the admin and to the hubs that carry my leave.
   */
  private reconcileEdges(groupId: string, done?: () => void): void {
    this.reconciling = this.reconciling.then(async () => {
      const session = this.sessions.get(groupId), group = this.stored.get(groupId);
      const existing = this.host.edges(groupId);
      const left = group?.left;
      const removed = this.removedAt.get(groupId);
      const wanted = session?.status === "active" && group ? this.edgesWanted(groupId, session, group, this.now())
        : left ? new Set([...left.heard === undefined ? [left.admin, ...left.hubs ?? []] : [], ...this.holdsRole(groupId, session) && !this.hubs.large(session!) ? session!.others : [], ...this.farewellKeys(group, session, this.now())])
        : removed !== undefined && this.now() - removed < REMOVED_LINGER_MS ? new Set(existing.keys()) : new Set<string>();
      for (const [key, linkId] of existing) if (!wanted.has(key)) await this.host.closeEdge(linkId);
      const met = this.justMet.get(groupId);
      if (session) for (const key of wanted) if (!existing.has(key)) {
        const expect = !!met?.delete(key) || this.hubs.takeExpect(groupId, key);
        try { await this.host.openEdge(session.state, key, expect); } catch { /* tried again next time */ }
      }
      this.host.emit(undefined, groupId);
    }).catch(() => {}).finally(() => done?.());
  }

  /** The admin and the member it admits were both here a moment ago: the edge between them is expected at once, and kept a while with hubs. */
  private meet(groupId: string, key: string): void {
    let set = this.justMet.get(groupId);
    if (!set) this.justMet.set(groupId, (set = new Set()));
    set.add(key);
    this.hubs.met(groupId, key, this.now());
  }

  /** `member`: whom it is about, so the apps can name them as they are known now, not as they were then. */
  /** A line in the group's history; lines at the same time (two members gone in one change) get distinct ones, see `eventTime`. */
  private async event(groupId: string, event: GroupEvent, text: string, timestamp: number, epoch: number, member?: string, by?: string): Promise<void> {
    timestamp = eventTime(this.eventTimes, groupId, timestamp);
    const id = `event:${epoch}:${event}:${timestamp}`, placing = this.lineOrder.placing(MESSAGE_LINK(groupId), { id, epoch, line: true }, this.now());
    placing(await this.host.storeMessage({ linkId: MESSAGE_LINK(groupId), id, text, sender: "peer", event, member, ...(by && { by }), timestamp, via: "datalink" }) !== false);
  }
  private readonly eventTimes = new Map<string, Set<number>>();
}

