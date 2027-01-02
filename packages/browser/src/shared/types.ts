import type { CommunityMessageFrame, DiscoveryStatus, GroupEditFrame, GroupMention, GroupMessageFrame, ImageMeta, LinkPreview, PairingProgress, PaymentMethodName, PersonStatus, Presence, RoutineCard, StatusCard, TaskCard, TypingKind, UsageCard, VideoMeta, VoiceMeta, WirePin, WireReaction } from "@ghostly/core";
import type { UsdtWalletView } from "../engine/paymentAdapters/usdtWallet";
import type { ArkWalletView } from "../engine/paymentAdapters/arkWallet";
import type { BarkWalletView } from "../engine/paymentAdapters/barkWallet";
import type { FedimintWalletView } from "../engine/paymentAdapters/fedimintWallet";
import type { SparkWalletView } from "../engine/paymentAdapters/sparkWallet";
import type { LightningView } from "../engine/paymentAdapters/providers/lightningService";
import type { LightningCardView } from "../engine/paymentAdapters/providers/lightningCards";
import type { BitcoinView } from "../engine/paymentAdapters/providers/bitcoinService";
import type { Removal } from "../engine/removals";
import type { KeptEdit } from "../engine/keptEdits";
import type { PaymentReview, PaymentTarget, VapidKeys, WakeTarget, WalletNetwork } from "@ghostly/core";
import type { ProviderDescriptorView } from "../engine/paymentAdapters/providers/types";
import type { CapsState, DeliveryMode, DhtDeliveryState, DhtDeliveryView, HoldKind, RatchetState } from "@ghostly/core";
import type { S3Config } from "../backup/s3";
import type { BackupReminders } from "./backupReminder";
import type { TransportCause, TransportEntry, TransportEvent } from "../engine/transportLog";
import type { PublicProfile, ProfileChoice } from '../profiles/public';
import type { NostrContactCache, NostrContactView, NostrSocialSettings, NostrSocialState } from "../nostr/types";
import type { ProofLedger, ProofAdapter } from "@ghostly/core";
import type { IdentityDisplay, IdentityLedger, IdentityStatus, IdentityTimelineEntry, SharedIdentity, VerifiedIdentity } from "@ghostly/core";
import type { DataLinkState, LinkStatus, LiveAttempt, ServiceAd, PairingState, NativeTransport, PairedTransport, TransportDescriptors, TransportWait } from "@ghostly/core";
import type { CommunityLeaveFrame, CommunityState, GroupByeFrame, GroupCommit, GroupRole, GroupState, GroupStatus } from "@ghostly/core";
import type { EscrowSummaryView } from "../engine/escrowOps";
import type {
  CashuOnchainDestinationSource,
  CashuOnchainQuoteRequest,
  CashuOnchainQuoteView,
  CashuOnchainRoute,
  CashuOnchainSwapState,
  CashuOnchainSwapView,
  CashuOnchainWithdrawRequest,
  PendingOnchainSwapView,
} from "../engine/cashuOnchain";

export type {
  CashuOnchainDestinationSource,
  CashuOnchainQuoteRequest,
  CashuOnchainQuoteView,
  CashuOnchainRoute,
  CashuOnchainSwapState,
  CashuOnchainSwapView,
  CashuOnchainWithdrawRequest,
  EscrowSummaryView,
  PendingOnchainSwapView,
};

/** A reaction to a message not here yet (WISP 401 § Reactions), from `by`, waiting for it until `until`. */
export interface WaitingReaction { by: string; reaction: WireReaction; until: number }

/** A link as stored in IndexedDB. Same fields Desktop keeps in its ChatSession. */
export interface StoredLink {
  /**
   * Paired 1:1 chats: how to wake the contact's closed web app, as it shared it (`wake/1`, WISP 401 § Wake-up push).
   * Absent until it does, and again once it stops sharing or its push service says the subscription is gone.
   */
  peerWake?: WakeTarget;
  /** Paired 1:1 chats: this side's token for this chat in its own wake-ups; a new one whenever the subscription changes. */
  wakeToken?: string;
  /** Paired 1:1 chats: muted here, so the contact is told to forget this side's subscription until it is unmuted. */
  wakeMuted?: boolean;
  /** Paired 1:1 chats: when this side last told the contact it came online (an online wake-up), for the 30-minute limit. */
  onlineWokeAt?: number;
  deliveryMode?: DeliveryMode;
  dhtDeliveryState?: DhtDeliveryState;
  /**
   * Paired 1:1 chats: the ratchet of the DHT floor and held items (WISP 4xx). State of this device only: never in a
   * backup or a handoff (`profileBackup.ts`), and dropped by a forced takeover (`raisedLink`).
   */
  ratchetState?: RatchetState;
  /** This side's layer-0 capability record and the contact's last good one (WISP 03). */
  capsState?: CapsState;
  publicProfiles?: PublicProfile[];
  profileChoice?: ProfileChoice;
  peerProofs?: ProofLedger;
  /** Identity proofs shared in this chat, both ways (WISP 300). */
  identities?: IdentityLedger;
  /** The contact's Nostr profile, follows and notes, cached under their proven key, loaded only on request. */
  nostrSocial?: Record<string, NostrContactCache>;
  profile?: "paired-chat/1";
  participationSeed?: string;
  transportSeeds?: Partial<Record<NativeTransport, string>>;
  peerDescriptors?: TransportDescriptors;
  peerTransports?: PairedTransport[];
  peerFallback?: boolean;
  /** Absent: no choice for this chat, the app's rule applies ("Automatic"). */
  preferredTransport?: PairedTransport;
  transportFallback?: boolean;
  /** The chat's connection story, newest last (see engine/transportLog.ts). Local only. */
  transportLog?: TransportEntry[];
  /** Every connection event, for the connection panel, newest last (see engine/transportLog.ts). Local only. */
  transportHistory?: TransportEvent[];
  pairedPeerKey?: string;
  /** The inviter's participation key, from a `ghostly1` code (the joiner's side): the only key that may be pinned. */
  peerParticipationKeyZ32?: string;
  /** Absent only in old releases, where first pin required an explicit code comparison. */
  peerTrust?: { version: 1; verifiedKey?: string; verifiedAt?: number };
  requireSignedSignals?: boolean;
  id: string;
  seedB64: string;
  peerPubKeyZ32: string;
  encKeyB64: string;
  createdAt: number;
  label?: string;
  /**
   * The page told the engine it keeps a chat (a session) for this link (`noteChats`). The page's first-run import of
   * links (`exportLinks`) never makes another chat for it: its chat exists, even when the page's storage read without it.
   * Local only, never on the wire.
   */
  hasChat?: true;
  /**
   * The name the contact asked to be shown by, as they last said it. `""` means a paired contact said they
   * have none (removed, or not shared); absent means nothing was heard yet.
   */
  peerNick?: string;
  /** The contact's profile picture, as they last sent it (checked, small JPEG data URL). */
  peerAvatar?: string;
  /** Present on the side that created the link, until the peer shows up. */
  inviteCode?: string;
  /**
   * A chat started by accepting a contact request (WISP 8xx § Accept), until its requester's app proves it holds the
   * request's asker key `key` (asked through `link`): the request's text, row `message`, shows as not confirmed till then.
   */
  contactAsker?: { link: string; key: string; message: string };
  /**
   * Messages deleted on this device, by id, so a republished one is not stored again: 500 at most, my deletions never
   * pushing out the contact's ids nor theirs mine (`withDeletedId`).
   */
  deletedIds?: string[];
  /**
   * 1:1 chats: the contact has had a row here in the words of the chat's joined line (a contact request's note aside),
   * so no later row of theirs is that line (`StoredMessage.joinLine`). Absent on a chat stored before it was kept: set
   * as the engine starts.
   */
  peerSpoke?: true;
  /**
   * 1:1 chats without `peerSpoke`: a start looked through the whole history for the contact's row in the joined line's
   * words and found none, so the next start does not again (`settleJoinLine`).
   */
  joinLooked?: 1;
  /** My messages I deleted for everyone, their removal on its way to the contact (`engine/removals.ts`). */
  removals?: Removal[];
  /** My edits still on their way to the contact whose message I deleted here (`engine/keptEdits.ts`). */
  keptEdits?: KeptEdit[];
  /** Set once `restoreChat` has backfilled pending state across history older than the boot window. */
  bootIndexed?: 1;
  /** My messages whose edit is still on its way to the contact (`StoredMessage.edit.pending`), by row id. */
  pendingEdits?: string[];
  /** My non-hold messages not yet terminal in the outbox (`sending`, `sent`, `queued`, `waiting`), by row id. */
  pendingOutbox?: string[];
  /** My messages whose card went bare and is due to restore live (`cardDue`), by row id. */
  pendingCardsDue?: string[];
  /** Bounded map (newest 500 replies) of unresolved incoming replies (`replyTo` without `messageId`), wire ref to quoting row ids. */
  unresolvedQuotes?: Record<string, string[]>;
  /** Set once >500 unresolved incoming replies evicted older entries so `forgetQuotes` falls back to `getMessagePage` for missed refs. */
  unresolvedQuotesOverflowed?: true;
  /**
   * The ids both sides know (`replyRef`) of the messages deleted for everyone, mine or the contact's, here or not, the
   * newest 500: a pin naming one shows as unpinned, the pin kept as it came and marked (`StoredPin.removed`), so no
   * later trimming brings it back (WISP 400 § Delete for everyone).
   */
  removedRefs?: string[];
  /**
   * Files of mine whose offer went on the DHT floor (WISP 403 § Files) and that were deleted here before they went live,
   * by wire id: the next session that carries files/3 says each is cancelled (`pf-abort`), so the contact's bubble does too.
   */
  withdrawnFiles?: string[];
  /** This side's reactions the contact has not confirmed yet (WISP 401 § Reactions), in the order of their numbers. */
  reactionsOut?: WireReaction[];
  /**
   * My highest reaction number in this chat, written with each reaction of mine (and raised by one of mine synced from
   * my other device): the next goes past it, so the first reaction of a run reads no history for it. Absent on a chat
   * from before it was kept: read from the history once, then kept. An app from before leaves it as it is.
   */
  reactionsLast?: number;
  /**
   * The reaction the chat list shows, by its message, who, emoji and time (its line is read from that row): a start
   * reads only the newest messages, and one to an older message is found here. Absent: none shown, or from before it was kept.
   */
  reactionShown?: Pick<ReactionNote, "message" | "by" | "emoji" | "at">;
  /** The contact's reactions to messages not here yet, confirmed to them: kept here until their message lands or their wait ends. */
  reactionsWaiting?: WaitingReaction[];
  /** The chat's pinned message (WISP 400 § Pinned message): the latest pin, either side's; `id` "" once unpinned. */
  pin?: StoredPin;
  /** This side's pin the contact has not confirmed yet (WISP 401 § Pinned message): said on each live session until it does. */
  pinOut?: WirePin;
  /** Ways of paying this device allows in this chat. Absent or true: allowed. */
  paymentMethods?: Partial<Record<PaymentMethodName, boolean>>;
  /**
   * For a way of paying, the networks this chat accepts it on (its cards on the Accept side). Absent for a method:
   * every network. A request, a payment or an ask of a network off here is refused, and the contact is told.
   */
  paymentNetworks?: Partial<Record<PaymentMethodName, WalletNetwork[]>>;
  /** Store-and-forward for this contact (WISP 404, `hold/1`). Absent: off, as for every chat from before it. */
  hold?: HoldState;
  /** An edge of a private group (WISP 900): the group, and the member at the other end. Not a chat. */
  group?: string;
  groupPeer?: string;
  /**
   * Not an edge but an entry session of the group's link (`group-entry/1`): `host` on the admin's
   * side, toward a joiner's member key; `guest` on the joiner's, toward the link's entry key.
   */
  groupEntry?: "host" | "guest";
  /**
   * An edge whose session is up: set when it opens, cleared when it drops while this app runs (not when the app quits).
   * Still set when the app starts, it was live when the app last ran, and is dialled at once (`resume`). Local only.
   */
  edgeLive?: boolean;
  /** When that session opened: a member's offer from before it is not answered after a restart (`resumeFloor`). Local only. */
  edgeLiveSince?: number;
}

/** What happened to a group's membership, as a line in its history. */
export type GroupEvent = "created" | "joined" | "gone" | "admin" | "rotated" | "removed" | "left" | "forked" | "picture" | "renamed";

/** A private group as stored: an invitation not yet answered, or a group I am (or was) in. */
/** Another group under the id of one held (`StoredGroup.others`): a contact's invitation, or a group link opened. */
export type OtherGroup = { at: number; linkId: string; name: string; admin: string; e: number; n: number } | { at: number; link: string };

export interface StoredGroup {
  id: string;
  createdAt: number;
  /** Pending (or accepted, awaiting the welcome) invitation, on the invitee's side. */
  invitation?: {
    name: string;
    /** The inviter's member key, learned over the contact chat: the admin who must have admitted me. */
    admin: string;
    /** The contact chat it came over. */
    linkId: string;
    e: number;
    n: number;
    /** My member seed, once accepted. */
    seedB64?: string;
    /** Chain pieces that precede the welcome of a long chain. */
    pieces: { t: "group-chain"; g: string; commits: GroupCommit[] }[];
    /** Joining through the group's link: its entry key, the admin's side of `linkId` (an entry session, not a contact chat). */
    entry?: string;
    /**
     * Removed and invited again over a contact chat: the hash of the genesis of the chain I held. The id alone names no
     * group (anyone may sign a genesis under it): only a welcome whose chain starts there joins the history I kept.
     */
    genesis?: string;
    /**
     * Taken back by who sent it (`group-decline` over its chat), and when: kept a week so the list says so where the
     * invitation was, instead of it going with no word. Nothing is accepted or owed for it; another invitation replaces it.
     */
    takenBack?: number;
  };
  /**
   * On the admin's side: contact chats invited and not answered yet, and when. Kept so that an accept after my app
   * started again still lets them in.
   */
  invited?: Record<string, number>;
  /**
   * Members' messages their authors deleted for everyone (WISP 400 § Delete for everyone), by id, `MAX_REMOVED_IDS` at
   * most, each author's newest (`withRemovedId`): a copy that comes again (a catch-up, a member handing it on) is not stored again.
   */
  removedIds?: string[];
  /** My messages I deleted for everyone, their removal said to the members and again to an edge that opens (`engine/removals.ts`). */
  removals?: Removal[];
  /** On the admin's side: the group's link is on, with this entry key seed (`group-entry/1`). */
  entry?: { seedB64: string; createdAt: number };
  state?: GroupState;
  /** Member key → the contact chat that invited them (or me): the path for courtesy notices. */
  contacts?: Record<string, string>;
  /**
   * Members whose apps said (`paired-groups` version 3, on their edge or the link that admitted them) that they take
   * rosters past eight: an admin grows the group past eight only when every other member is here (WISP 902 § Bounds).
   */
  large?: string[];
  /**
   * On the admin's side: members I let in over a contact chat or the group's link whose edge has not come up with me
   * yet, so whose app may never have had the group's keys (its welcome lost on the way). A `group-decline` from that
   * chat takes such a member out again, and one that knocks on the link again gets its welcome again; one seen on an
   * edge once is a member, whatever its chat says after.
   */
  unseen?: string[];
  /**
   * Removed, then invited again over a contact chat: the names my app knew members by (member key → name). The history
   * stays while the invitation waits, and still names who wrote it; once in again, the names of members who are gone
   * since go on naming what they wrote.
   */
  formerNames?: Record<string, string>;
  /**
   * Removed and invited back: the member keys I held here before the one I hold now, oldest first. The history kept
   * from then has my lines under them, still mine.
   */
  myFormerKeys?: string[];
  /**
   * A community: let back in under a member key other than the one I held (its link replaced while I was out), when.
   * The group keeps a reaction of mine from before under the old key, so it is no longer mine to change.
   */
  myKeySince?: number;
  /** Removed, then invited again: the removed group as it was, which a Decline puts back (with the history it kept). */
  previous?: StoredGroup;
  /**
   * Other groups that came under this id while it was held: an invitation over a contact chat from someone outside the
   * group held, or a link opened. A private group's id names no genesis (anyone who knows it may sign one under it), so
   * which of them is the real one is the person's to say: each is kept beside the group held until they pick
   * (`Groups.keepGroup`, `Groups.switchGroup`), and an inviter turned down hears a decline.
   */
  others?: OtherGroup[];
  /**
   * Past 16 members, with hubs (WISP 902 · Group Mesh § Hubs): the hubs I kept edges with (as a hub, the other hubs),
   * where my edges go when the app starts again, before the beacon is read.
   */
  hubs?: string[];
  /** Members whose edge came up without `paired-groups` version 4: their apps take no hubs, so hubs keep edges with them. */
  legacy?: string[];
  /**
   * I left: the group is gone from the list and its history from the device. What is kept is the
   * edge to the admin, until the admin's commit removing me arrives or `at` is a week old, so
   * a leave said while the admin was away still reaches it. With hubs, the edges to my hubs too, which carry my
   * signed leave (`bye`) to the admin. `bye` is kept without hubs too: opening the group's link again takes it along
   * (`owedBye`). An admin that leaves keeps its `farewells` here too, and the edges to them: `heard`, when the admin my
   * leave went to took it, and the tombstone stays for those farewells alone.
   */
  left?: { at: number; admin: string; hubs?: string[]; bye?: GroupByeFrame; heard?: number };
  /**
   * Left while the admin was away, then back by the group's link before it heard the leave: the signed leave of my old
   * key, said to the admin on my new key's edge, so it takes the old key out (it was in every roster twice for good,
   * agents#1652). Dropped once the old key is out of the roster, or a week after the leave.
   */
  owedBye?: GroupByeFrame;
  /**
   * I declined an invitation while its inviter's chat (`linkId`) was down: the answer is said when that chat is up, or
   * dropped once `at` is a week old. Alone when nothing else of the group is kept; beside `state` when the invitation
   * was to a group I was removed from, which stays; beside a join by the group's link opened after the decline (its
   * `invitation`, then its `state`), which stays too.
   */
  declined?: { at: number; linkId: string };
  /**
   * On the admin's side: members I removed while they could not be told (their edge was down, and no contact chat
   * carried the notice), by member key. `e`: the epoch of the commit that removed them; `at`: when. The edge to each
   * stays until it opens and that commit goes over it (`told`, the first time), or `at` is a week old: a member removed
   * while its app was closed otherwise never learns it, since every member closes the edge to someone out of the
   * roster. `opened`: when the edge's connection first opened; it closes a while after, told or not.
   */
  farewells?: Record<string, { at: number; e: number; told?: number; answered?: number; opened?: number }>;
  /** The group's pinned message (WISP 400 § Pinned message): the latest pin; `id` "" once unpinned. */
  pin?: StoredPin;
  /**
   * My highest reaction number in this group, as a 1:1 chat keeps it (`StoredLink.reactionsLast`; the group's
   * `GroupLight`): the first reaction of a run reads no history for it. Absent on a group from before it was kept: read
   * from the history once, then kept.
   */
  reactionsLast?: number;
  /**
   * A private group's: the ids of my rows with an edit (or a deletion for everyone) not said to the group yet, as a 1:1
   * chat keeps them (`StoredLink.pendingEdits`), in its `GroupLight` row: a run's first edit reads those rows, not the
   * group's whole history. Absent where it keeps none (from before, past 500, a community): read whole once.
   */
  pendingEdits?: string[];
  /**
   * A private group: when I joined it under the member key I hold now (`key`), the time of its "You joined" line (0 in
   * one I created). A change or take-back of a reaction of mine from before that time is refused (`Reactions.mine`):
   * removed and invited back, the members keep it under my old key. Set when I join; absent on a group from before it
   * was kept, read from the history once, then kept. One under another key is from before I was invited back: read again.
   */
  joinedUnder?: { key: string; at: number };
  /**
   * When the latest message of another member (`peer`) and the latest one that names me (`mention`) reached this
   * device, where that is later than the message's own time (`cameAt`), plus the row ids that moved the group's marks
   * (`lastId`, `peerId`, `mentionId`) so bounded boot hydration recovers marks >1,024 rows back.
   */
  came?: {
    peer?: number;
    mention?: number;
    lastId?: string;
    peerId?: string;
    mentionId?: string;
    scanned?: true;
  };
  /** Bounded map (newest 500 replies) of unresolved incoming replies (`replyTo` without `messageId`), kept on `GroupLight`. */
  unresolvedQuotes?: Record<string, string[]>;
  /** Set once `forgetQuotes` has indexed unresolved quotes across the group's older history (`GroupLight`). */
  quotesIndexed?: true;
  /** Set once >500 unresolved incoming replies evicted older entries (`GroupLight`). */
  unresolvedQuotesOverflowed?: true;
  /** The reaction the chat list shows, as a 1:1 chat keeps it (`StoredLink.reactionShown`, `GroupLight`). */
  reactionShown?: Pick<ReactionNote, "message" | "by" | "emoji" | "at">;
  /**
   * Where `state.seq` was raised to when `state` was last written whole (`engine/groupRows.ts`), in epoch `e`: the numbers
   * below `n` are this app's to send at, and the group's small row (`GroupLive`) says how far it went. An app from before
   * reads `state` alone and sends from `n` on, above everything said here. A `state.seq` other than `n` is one such an app
   * wrote since. A community's the same, with `community.seq` under the commit `e` (`community.seqH`).
   */
  seqReserved?: { e: number | string; n: number };
  /** A community group (`group-community/1`) I am in: its session state. Mesh groups use `state`. */
  community?: CommunityState;
  /**
   * Joining a community group through its link (`group2/…`), or again after my admission lost a
   * race: my member seed, the entry session, and what arrived of the welcome. `opened`: the entry key of the link a
   * member checking it still is opened, when that is not the door it asks (where it knocks once it learns it is out).
   */
  joining?: { g: string; host: string; seedB64: string; linkId: string; name: string; inviter: string; invitedAt?: number; pieces: unknown[]; since: number; check?: boolean; opened?: string; replaced?: boolean };
}

/**
 * A community's counter (`CommunityState.seq` under the commit `seqH`), in a row of its own (settings store,
 * `communitySeqKey`): a fleeting frame (a call's presence and signals, a `group-have`) spends a number and changes
 * nothing else that is kept, so it writes this row alone, not the whole record. At load the record's counter is raised
 * to it under the same commit (`communitySeqAtLoad`).
 */
export type { CommunitySeq } from "@ghostly/core";

/**
 * What a message sent or received changes of a group's state, in a row of its own (settings store, `groupLiveKey`):
 * written alone at each message, while the group's record (its chain, its secrets) is written only when they change
 * (`engine/groupRows.ts`). `top`: the signature of the last commit of the chain it goes with. A community's holds the
 * frames its messages' rows do not (`CommunityState.store`) too.
 */
export interface GroupLive {
  top: string;
  state: Pick<GroupState, "seq" | "seqEpoch" | "seen" | "sent" | "owed" | "alone" | "provisional" | "nicks" | "unsaid">
    | Pick<CommunityState, "seq" | "seqH" | "seen" | "nicks" | "store" | "lasting" | "unheard" | "alone" | "unsaid">;
  came?: StoredGroup["came"];
}

/**
 * What a pin, a deletion for everyone, a change of hubs or a member's edit changes of a private group's record, in a
 * row of its own (settings store, `groupLightKey`), apart from `GroupLive` so that a message does not write them too:
 * there while the record is behind on them, deleted each time the record is written whole (`engine/groupRows.ts`).
 * `hubs`: the record's (`StoredGroup.hubs`); absent in a row from before it was kept here, where the record's count.
 * `large`: the members noted in `StoredGroup.large` since the record was written, which the record's are added to.
 * `relayEdits`: the state's (`GroupState.relayEdits`); absent in rows from before it was kept here, whose record holds
 * them. `of`: what the record held of them when the row was written (a hash); a record that holds something else now
 * was written by an app from before since, and counts. Absent in rows from before it. A community's too, for a
 * reaction, a pin or a quote resolved (its deletions for everyone write its record): always with `of`.
 */
export interface GroupLight {
  pin?: StoredPin;
  removedIds: string[];
  removals: Removal[];
  hubs?: string[];
  large?: string[];
  relayEdits?: GroupEditFrame[];
  unresolvedQuotes?: Record<string, string[]>;
  quotesIndexed?: true;
  unresolvedQuotesOverflowed?: true;
  reactionShown?: StoredGroup["reactionShown"];
  reactionsLast?: StoredGroup["reactionsLast"];
  pendingEdits?: StoredGroup["pendingEdits"];
  joinedUnder?: StoredGroup["joinedUnder"];
  of?: string;
}

/**
 * A community I left whose chain my app still follows (`leftBehind`, WISP 903 § Leaving, "A role that reaches a
 * leave"), in a row of its own (settings store, `groupLeftKey`): a restart within the follow resumes it, so a role that
 * crossed my leave still goes on. `community`: its session's state as it follows, `kept` naming the secret of the
 * epoch I left in among its secrets; `frame`: my leave; `heard`: whose leaves I heard since. Gone once the follow ends.
 */
export interface StoredLeftCommunity { id: string; community: CommunityState; frame: CommunityLeaveFrame; since: number; heard: string[]; kept?: string }

export interface GroupMemberView {
  key: string;
  role: GroupRole;
  me: boolean;
  nick?: string;
  /** The pairwise edge to this member is open, or a hub I am connected to reaches them (always true for me). */
  online: boolean;
  /** Reached through a hub, not an edge of mine (WISP 902 · Group Mesh § Hubs). */
  viaHub?: boolean;
  /** A hub of the group now (listed in its beacon), and what the admin said: pinned as a hub, or never one. */
  hub?: boolean;
  hubRole?: "pin" | "exclude";
  /** A community's member whose signed leave I hold, which no commit took in yet: gone, though still in the roster. */
  leaving?: true;
  /** Messages of the current epoch known to be missing from this member. */
  missing: number;
  /** The pairwise edge to this member as the engine sees it: absent for me, and until the edge exists. */
  edge?: GroupEdgeView;
}

/** One edge of a group's mesh (WISP 902): a paired link toward one member, which carries the group to and from them. */
export interface GroupEdgeView {
  linkId: string;
  /**
   * `open`: frames flow (the member is reachable). `connecting`: the member answered and the channel is being set up.
   * `waiting`: nothing heard from the member's app yet. `error`: the last attempt failed (`error` says why).
   */
  state: "open" | "connecting" | "waiting" | "error";
  /** The transport carrying the edge while it is open: WebRTC, or Iroh or HyperDHT where one side has none. */
  transport?: PairedTransport;
  /**
   * Waiting because this device has no free native slot for it (a member reached over Iroh or HyperDHT, and the
   * device's native listeners held by chats and other group links): it is tried again as one frees up.
   */
  noSlot?: true;
  /**
   * When this device last heard from the member on this edge, in ms (0: never). While the edge is open, as of when it
   * opened (or of the member's latest packet read): the member is heard all along, and it stays the same from one state
   * to the next.
   */
  lastSeenAt: number;
  /** The engine's own words for why the last attempt failed (English, for logs and details); `cause` sums it up. */
  error?: string;
  /**
   * What `error` comes down to, for a short status: `relays`, its packets could not go out or be read (the Pkarr relays
   * failed); `session`, a connection opened and dropped in a way that says nothing about the member (it is dialled
   * again); `other`, anything else (a refused key, no common transport...).
   */
  cause?: GroupEdgeCause;
  /**
   * Down after it was live (in this run, or when the app last ran), for nothing the app can't get past: the app dials it
   * again by itself, at WISP 100's background pace, while the member is seen.
   */
  reconnecting?: true;
  /** When this side dials again by itself, in ms: set while it is the side that dials and its wait between attempts runs. */
  retryAt?: number;
  /** Automatic dials since the edge was last live or its wait started over, the one under way included. */
  attempt?: number;
}

export type GroupEdgeCause = "relays" | "session" | "other";

/**
 * How far a join through a group's link got, as the joiner can know it: the knock is being left,
 * it is there for the admin's app to read, that app opened the entry session, it let me in. Or a member's app
 * answered that there is no room yet (`group-full`, WISP 902 § A full group): `full`, or `blocked` while the group
 * waits for every member's app to take more than eight; the joiner goes on knocking. Or the welcome said the link was
 * replaced or turned off since it was shared (`replaced`): the knocking stops, and only the current link gets in.
 */
export type GroupJoinStage = "knocking" | "knocked" | "answered" | "admitted" | "full" | "blocked" | "replaced";

export interface GroupView {
  id: string;
  name: string;
  createdAt: number;
  /** Which kind of group: a private mesh of up to 32 (`group-mesh/1`) or a community (`group-community/1`). */
  profile: "mesh" | "community";
  /** Absent while it is only an invitation. */
  status?: GroupStatus | "lost";
  statusReason?: string;
  epoch?: number;
  myKey?: string;
  /** Private groups: removed and invited back, the member keys I held before `myKey` (`StoredGroup.myFormerKeys`). */
  myFormerKeys?: string[];
  /**
   * Private groups: removed and invited back, the epoch I came back in under `myKey`. A message of an earlier epoch
   * (`keptFromBefore`) is one I kept from before: the members' edits and deletions for everyone of it go to that
   * epoch's members only, so none reaches me, and it reads as it was (no Edit, Delete for everyone or Pin; a pin of it
   * shows as none here). Derived from the group's chain, nothing on the wire.
   */
  keptBefore?: number;
  /** Communities: let back in under a new member key, since when I hold `myKey` (`StoredGroup.myKeySince`). */
  myKeySince?: number;
  isAdmin: boolean;
  /**
   * Admin work is off for this group on this device (WISP 06 § Forced takeover): no commit is signed and no door duty
   * taken until the person turns on "Manage groups from this device" (`setGroupManage`).
   */
  adminOff?: true;
  members: GroupMemberView[];
  /** On the invitee's side, until the welcome arrives. */
  /**
   * `waiting`: joining a community through its link, how many others were knocking with me when I last knocked.
   * `othersKnocked`: joining a private group through its link, others knocked in its record lately (`KNOCK_REFRESH_MS`):
   * the admin's app may be busy letting them in, its relay budget spent, so the wait is not a sign it is closed.
   * `since`: joining a community through its link, when the knock started (a group kept here, knocking to get back in,
   * was created long before).
   * `admittedAt`: joining a community through its link, at stage `admitted`, when a member's app let me in. A welcome
   * lost there, and the link replaced before I knock again, is never said again: nobody reads the old link's knocks.
   * `full`: with stage `full` or `blocked`, the members the group has and the most it holds, as the answer said.
   * `unanswered`: accepted over a contact chat, said again as often as it is, and the inviter's app answered nothing
   * while that chat was up: the answer is offered again. Through a link (`viaLink`): nobody answered it for an hour of
   * this run (`JOIN_GIVE_UP_MS`), so the knocks stopped; accepting knocks again.
   * `takenBack`: who sent it took it back (the group is gone from its app, or the admin role from it): nothing to answer.
   * `kept`: an invitation to a group this device was in (removed, or left): that group and its history are kept under it,
   * and come back if it is declined.
   * `blocked`: a contact's invitation whose contact is blocked here: its accept is not sent, so Accept is refused until
   * they are unblocked; Decline still clears it.
   */
  invitation?: { linkId: string; contact: string; admin: string; members: number; accepted: boolean; unanswered?: boolean; takenBack?: boolean; blocked?: boolean; kept?: boolean; viaLink?: boolean; stage?: GroupJoinStage; waiting?: number; othersKnocked?: boolean; since?: number; admittedAt?: number; full?: { n: number; max: number } };
  /**
   * Other groups that came under this one's id (a contact's invitation, or a link opened) while it was here: kept beside
   * it until the person picks the real one (`keepGroup`, `switchGroup` with the other's `linkId` or `link`).
   */
  others?: ({ linkId: string; contact: string; name: string; members: number } | { link: string })[];
  /** The group's link while it is on (`group1/<id>/<entry key>`); only the admin who made it sees it. */
  entryLink?: string;
  /**
   * The admin's link of a private group lets nobody in: knocks under it keep coming from keys whose app never answers,
   * and they hold the places a joiner is answered in. A new link (`enableGroupLink` with `reset`) ends it.
   */
  entryJammed?: true;
  /** Contacts (by chat id) invited by me and not yet in. */
  invited: string[];
  /** Contact chats that are members, by chat id → member key. */
  memberLinks: Record<string, string>;
  lastMessageAt: number;
  /** When the latest message from another member arrived (what makes the group unread; mine and membership lines do not); absent for none. */
  lastPeerMessageAt?: number;
  /** When the latest message that names me arrived; absent for none. */
  lastMentionAt?: number;
  /** The latest reaction in the group, for the chat list. */
  lastReaction?: ReactionNote;
  /** The group's pin (WISP 400 § Pinned message): `id` "" once unpinned; absent when nothing was ever pinned. */
  pin?: PinView;
  canSend: boolean;
  /** The group's picture (a JPEG data URL the engine checked), set by its admin; absent for none. */
  picture?: string;
  /**
   * The node that forwards a community group's calls, as its admin's statement names it (WISP 602); absent for none.
   * `e2ee: 1` when the group asks for sealed call media (WISP 602 § End-to-end encryption): an app that cannot seal
   * does not join.
   */
  call?: { sfu: string; e2ee?: 1 };
  /**
   * A private group past 16 members that runs on hubs (WISP 902 · Group Mesh § Hubs): `hub` when I am one. Absent for
   * the full mesh.
   */
  hubs?: { hub: boolean };
  /** Community groups: how this device is connected (a hub for others, or through hubs). */
  community?: {
    hub: boolean; hubs: number; connected: number;
    /**
     * Admin only: this many joiners lately were let in to an entry session that never came up on their side, enough that
     * the knocks may not be real people and real ones may not get in. A new link (`enableLink` with `reset`) ends it.
     */
    unansweredKnocks?: number;
  };
  /** Private groups: the members typing now, in the order they started (WISP 902 · Group Mesh § Typing). Never stored. */
  typing?: GroupTypingView[];
  /** Private groups: the call without a call node (WISP 603), while someone is in it. Never stored. */
  p2pCall?: GroupP2PCallView;
  /** Private groups: this side's wake-up tokens, one per member it shared its subscription with (the push worker's table). */
  wakeTokens?: string[];
  /** Private groups: its members were told not to wake this side while the group is muted (`setWakeMuted`). */
  wakeMuted?: boolean;
  /**
   * The names of authors no longer in the roster (removed, left, or back with a new member key), by
   * member key, so their earlier messages still say who wrote them. Absent when there are none.
   */
  formerNames?: Record<string, string>;
  /**
   * While I am in the group: how many messages I deleted for everyone no member (or hub) took yet (nobody online, say).
   * Leaving or deleting the group drops them, and the members keep those messages. Absent for none.
   */
  removalsPending?: number;
}

/** A member typing in a group: `kind` when it is not plain typing, and a bot's status line, sanitized as in a 1:1 chat. */
export interface GroupTypingView { key: string; kind?: Exclude<TypingKind, "typing">; status?: string }

/**
 * A group's call without a call node (WISP 603): the others in it, as their last presence said (this side is
 * never among them), and whether it has no room for another (8 with this side, while it is in the call). `here`:
 * this side is in the call, with that session. One engine can serve several pages (the extension's tabs): a page
 * whose own session is not `here.sessionId` is not the one in the call.
 */
export interface GroupP2PCallView {
  occupants: { key: string; name?: string; sessionId: string; mic: boolean; camera: boolean; screen: boolean; screenSound?: boolean }[];
  full: boolean;
  here?: { sessionId: string };
}

/** What this side says of itself in a group's call: it came in, it is still there (with what it sends), or it left. */
export interface GroupP2PCallPresence {
  action: "join" | "heartbeat" | "leave";
  sessionId: string;
  mic: boolean;
  camera: boolean;
  screen: boolean;
  screenSound?: boolean;
}

/**
 * Why the engine keeps this side out of a group's call without a call node whatever the call holds (`Groups.p2pCallRefusal`):
 * `hubs`, a private group that runs on hubs (WISP 603 § The call, Hubs). The group's view says it as `hubs`.
 */
export type GroupP2PCallRefusal = "hubs";

/** A WebRTC signal for one member in a group's call: `offer` and `answer` carry an SDP, `restart` carries an SDP or asks for one without it, and `candidates` carry their lines. */
export interface GroupP2PCallSignal {
  to: string;
  fromSessionId: string;
  toSessionId?: string;
  signalType: "offer" | "answer" | "restart" | "candidates" | "bye";
  sdp?: string;
  candidates?: string[];
}

/** A signal that came for this side's session in a group's call, from `from`, its SDP and candidates checked. */
export type GroupP2PCallSignalIn = Omit<GroupP2PCallSignal, "to"> & { from: string };

/** One item held in this device's storage for the contact, or on its way there. */
export interface HeldEntry {
  seq: number;
  /** The id on the wire: the text's wire id, the file's wire id or the payment id. */
  id: string;
  /** The chat message this item is, for its delivery state. */
  messageId: string;
  kind: Exclude<HoldKind, "manifest">;
  /** What to rebuild the bundle from: the file's local id or the payment id; text is on the message. */
  ref?: string;
  /** The object's name in storage, chosen before the first upload and kept across retries. */
  name: string;
  bytes: number;
  ts: number;
  expires: number;
  state: "queued" | "held" | "failed";
  error?: string;
  /**
   * The chat's ratchet session it was last sealed in (WISP 4xx), when ratcheted: once the ratchet seals in another one (the
   * contact moved to another device or restored), it is sealed again there. Absent: plain, or sealed by an older build.
   */
  sid?: string;
  /**
   * A pointer that may have landed listed it (its publish failed, but not before every relay: a timeout, a server error),
   * or an earlier pointer still out led to the manifest that listed it: the contact may have picked it up under this
   * sequence, so a retry keeps it. Absent: it cannot have gone out.
   */
  listed?: true;
}

/** Everything store-and-forward keeps per chat: the switch, what the contact said, sequences and the outbox. */
export interface HoldState {
  /** This device offers `hold/1` in this chat: it accepts held items, and holds items for the contact when it can. */
  enabled: boolean;
  /** The contact's app accepts held items, as it last said (handshake or session). */
  peerAllows?: boolean;
  /** This device's mailbox folder for the contact in its storage, chosen once. */
  mailbox?: string;
  /** Sequence of the last item held for the contact. */
  outSeq: number;
  /** Highest sequence received from the contact and stored. */
  inSeq: number;
  /** Highest sequence the contact said it received of what was held for it. */
  peerAck: number;
  /** This device's pointer revision, and the contact's last seen one. */
  pointerRev: number;
  peerPointerRev: number;
  /** When the manifest and its addresses were last signed (they live seven days). */
  manifestSignedAt?: number;
  outbox: HeldEntry[];
  /** Items from the contact refused on the way in (changed, oversized, not for this chat). */
  refused: number;
  /** Their sequences, the last 32, told to the contact on this device's pointer. */
  refusedSeqs?: number[];
  /** Ways of paying the contact allowed at the last session, for requests held while it is away. */
  peerPaymentMethods?: PaymentMethodName[];
}

/** A file attached to a message. The bytes live in the `files` store under `id`. */
export interface MessageFile {
  id: string;
  name: string;
  size: number;
  mime: string;
  /** A voice message: its length and the shape of its sound. */
  voice?: VoiceMeta;
  /** A video: its length, size and a small first frame, when the sender sent them. */
  video?: VideoMeta;
  /** A picture: its size as it is shown, when the sender sent it. */
  image?: ImageMeta;
}

export interface FileTransferView {
  state: "transferring" | "done" | "failed";
  transferred: number;
  size: number;
  error?: string;
  /**
   * files/3 (WISP 501 rev 0.3), while `transferring`: where it stands when it is not moving. `waiting`: no live
   * connection (it goes on by itself); `asking`: the receiver's person has not decided (on the receiving side,
   * this person); `queued`: accepted, waiting its turn; `paused`; `verifying`: every byte there, checking the digest.
   */
  stage?: "preparing" | "waiting" | "asking" | "queued" | "paused" | "verifying";
  /** files/3: the transfer can be paused, resumed and cancelled from here. */
  direction?: "in" | "out";
  /**
   * Sent, `queued`: not offered yet, it waits for room in the contact's limit, which only their answers to this side's
   * other files, or those files' ends, make. Nothing of it moves meanwhile.
   */
  unoffered?: true;
  pausedBy?: "me" | "peer";
  /**
   * files/3, receiving, unfinished, from a contact blocked here (`setContactBlocked`): `paused`, held where it stands
   * (the contact is answered nothing, as if this app were closed). It is not asked for, resumed or taken while they stay
   * blocked (`fileAction` refuses, `BLOCKED_FILE`), and it holds no room among the files still coming. Its part stays:
   * unblocked, it can be asked for again.
   */
  blocked?: true;
  /** Bytes per second lately, while moving. */
  rate?: number;
  /** Receiving, `asking`: bytes this device can still take for files, when it says. */
  room?: number | null;
  /** Failed but the sender can offer it again (files/3). */
  retry?: boolean;  /**
   * files/3, unfinished and not moving for a while (or not since the app started): the sender can send it again
   * (`resend`), the receiver ask for it again (`request`). Either goes on from what the receiver holds.
   */
  stalled?: boolean;
  /**
   * A group file (WISP 503) waiting, `waiting`: why. `nobody`: nobody this device is connected to has it; `author`: only
   * its author holds it, a member this device has no edge with (a private group on hubs: it comes once a hub holds it);
   * `busy`: its holders answered busy; `damaged`: what came failed the author's digest (`stalled`: its person can ask again).
   */
  wait?: "nobody" | "author" | "busy" | "day" | "damaged";
  /** The same, in a few words ("Nobody you are connected to has this file yet"). */
  note?: string;
}

/** Ecash held by this peer. One row per proof; `reserved` while an operation is using it. */
export interface StoredProof {
  mint: string;
  id: string;
  amount: number;
  secret: string;
  C: string;
  dleq?: unknown;
  /** Handed to the mint for a Lightning payment that has not settled: not spendable, not yet gone. */
  reserved?: boolean;
  /**
   * Brought back by a profile restore: a copy of ecash as it was when the backup was made, which the profile it was
   * copied from (or this one, before the backup was restored) may have spent since. The mint is asked once, and a
   * proof it reads spent is dropped (see `CashuWallet.checkRestored`).
   */
  unchecked?: boolean;
}

/** A Lightning payment the mint has not settled yet. Its proofs stay in the wallet, reserved, until it does. */
export interface PendingMelt {
  /** The melt quote id. */
  quote: string;
  mint: string;
  /** The invoice, so it is not paid a second time while this one is in flight. */
  request: string;
  /** What the invoice pays. */
  amount: number;
  /** The reserved proofs handed to the mint. */
  secrets: string[];
  /** Everything that left the balance for this payment: the proofs above plus any swap fee. */
  outlay: number;
  /** NUT-08 blank outputs (`OutputData.serialize`), to unblind the fee change once the mint returns it. */
  outputs: unknown[];
  note?: string;
  /** Set when the invoice pays a contact's payment request. */
  paymentId?: string;
  createdAt: number;
  /** When the mint answered the melt request itself (left pending): no request of it can land any more, so UNPAID is final. */
  answeredAt?: number;
  /** Came with a restored copy of the profile: its change is as old as the copy, and is checked like the copy's ecash. */
  restored?: boolean;
  /** Set when this BOLT11 melt funds a Boltz v2 Reverse Submarine Swap (`PendingOnchainSwap` id). */
  onchainSwapId?: string;
}

/**
 * A swap at a mint, written down before the mint is asked, with everything that finishes it: the mint signs the
 * outputs of `swap` and nothing else, so its signatures can be asked for again (NUT-09) for as long as this is kept.
 * Deleted in the transaction that stores what the swap brought, or once the mint says it never happened.
 */
export interface PendingSwap {
  id: string;
  mint: string;
  /** `receive`: a token redeemed into this wallet. `send`: this wallet's ecash split, for a token or a Lightning payment. */
  kind: "receive" | "send";
  /** cashu-ts' `SerializedSwapPreview`: the inputs and the blinded outputs with their secrets. As secret as the ecash itself. */
  swap: unknown;
  createdAt: number;
  /** When the request to the mint ended with no answer. The mint may still act on it for a moment after that. */
  attemptEndedAt?: number;
  /**
   * The inputs were given back (the swap was overdue with nothing signed), and it holds nothing any more. Still asked
   * about for a while: a request that reached the mint late is recovered from what is written here.
   */
  released?: boolean;
  /** What it brought is stored; only the chat of its payment is still to be told (the app closed in between). */
  finished?: boolean;
  /**
   * Its inputs read spent at a mint that cannot say what it signed (no NUT-09): how many times that was the answer.
   * Kept, since the outputs are the only way back to that ecash, and asked about less and less often (`askAt`).
   */
  stuck?: number;
  /** Not asked about before this time. */
  askAt?: number;
  /** Came with a restored copy of the profile: what it brings is as old as the copy, and is checked like the copy's ecash. */
  restored?: boolean;
  /** `receive`: the token being redeemed. Redeeming it again while this is kept finishes this swap, and makes no other. */
  token?: string;
  /** `receive`: the history line of the ecash, written with it. */
  tx?: WalletTx;
  /** `receive`: the payment record written with the ecash (a contact's payment received, or one of ours taken back). */
  payment?: StoredPayment;
}

/** A Lightning invoice the mint issued for us; paid invoices turn into ecash. */
export interface StoredQuote {
  quote: string;
  mint: string;
  amount: number;
  invoice: string;
  createdAt: number;
  expiresAt: number | null;
  /** Set when the invoice belongs to a payment request sent to a peer. */
  paymentId?: string;
  /**
   * The mint says it issued this quote's ecash, but the wallet never stored it. Kept, not polled: it is the
   * only record of sats the user paid for.
   */
  issuedUnclaimed?: boolean;
  /** The mint said this invoice is paid, and its ecash is not claimed yet (the claim is tried again every round). */
  paid?: boolean;
  /**
   * The mint marks its invoices paid by itself (a test mint, `paysItsOwnInvoices`): its "paid" says nothing about a
   * payer. Not polled, never minted by itself: a payer saying it paid (`CashuWallet.vouch`) lets it be minted.
   */
  held?: boolean;
  /** Asked for on purpose, as test coins from a test mint ("Get test coins"): minted as soon as the mint says paid. */
  testCoins?: boolean;
  /**
   * The blinded outputs the mint is asked to sign for this invoice (`OutputData.serialize`), written down before it
   * is asked: the ecash it issues is for these, and its signatures for them can be asked for again (NUT-09).
   */
  outputs?: unknown[];
  /** Came with a restored copy of the profile: its ecash is as old as the copy, and is checked like the copy's ecash. */
  restored?: boolean;
}

export type PaymentState =
  | "pending" // sent, no word from the peer yet / request waiting to be paid
  | "settled"
  | "failed"
  | "reclaimed"; // the peer never took the ecash and it is back in the wallet

/** A payment or payment request in a chat, by id. */
export interface StoredPayment {
  /** A request made because the contact asked to pay (its `pay-ask` id), or, on the payer's side, the ask it answers. */
  ask?: string;
  target?: PaymentTarget;
  txid?: string;
  id: string;
  linkId: string;
  kind: "payment" | "request";
  direction: "in" | "out";
  amount: number;
  unit: string;
  memo?: string;
  state: PaymentState;
  error?: string;
  createdAt: number;
  mint?: string;
  /** Outgoing ecash, kept until the peer confirms so it can be reclaimed. */
  token?: string;
  /** Requests: how the payer can pay. */
  invoice?: string;
  mints?: string[];
  /**
   * Real money or test coins: only a wallet of this network pays a request, or made a payment. Absent on records
   * from before wallets had their own network: its target, mints or invoice say (see `paymentNetwork`).
   */
  network?: WalletNetwork;
  /** Fedimint requests: the federations the payee takes ecash of (their ids). */
  federations?: string[];
  /** Fedimint payments: the federation of the notes, and the client operation that spent (or redeems) them. */
  federation?: string;
  fedimintOp?: string;
  /** Incoming Fedimint payments: a digest of the notes, kept after they are redeemed or refused, so the same notes sent again under another id are answered from it. */
  notesDigest?: string;
  requestId?: string;
  /** Requests we pay: a Lightning payment is in flight at the mint, so paying again would pay twice. */
  lightningPending?: boolean;
  /** Requests we pay: this device paid it over Lightning (the payee's wallet cannot say who paid an invoice). */
  paidHere?: boolean;
  /**
   * Requests we pay: when this device last set out to pay it over Lightning (`paidHere`), by its own clock, so a group
   * says it paid only in the membership it paid in (`authoredNote`). Absent on a record paid before this was kept.
   */
  paidHereAt?: number;
  /**
   * Requests we pay: the payee said it is paid (its `pay-res` ok), so its wallet has seen the money and our receipts
   * for it (on-chain, Ark, Bark, Spark, USDT) are not said again when the chat reconnects. Absent: not heard yet, or a
   * record from before this was kept (see `PaymentDesk.receiptOwed`).
   */
  payeeConfirmed?: boolean;
  /**
   * A request to a whole group (WISP 902 § Payments): the group's id. Its `linkId` is `group:<id>`, it went to
   * every member over their edges, and the first member whose payment settles it pays it; later ones are refused.
   */
  group?: string;
  /**
   * A request closed by the one who made it (their wallet for it was removed): it can no longer be paid, and a
   * payment still made to what it named is lost. Set on both sides, with `state` "failed".
   */
  closed?: boolean;
}

/** What pages see of a payment: everything but the token. */
export type PaymentView = Omit<StoredPayment, "token">;

export interface MintView {
  url: string;
  name: string;
  balance: number;
  /** Null until the mint answered once. */
  info: MintInfoView | null;
  /** What it still waits for (see `mintAwaiting`), when it does: removing it asks about these first. */
  awaiting?: WalletAwaitingView[];
}

/** What a mint says about itself and what it charges. */
/** What a pasted piece of ecash says about itself. Mirrors `CashuInspection` in the UI's platform contract. */
export type CashuInspection =
  | { kind: "token"; amount: number; unit: string; mint: string; memo?: string; accepted: boolean }
  | { kind: "request"; amount: number | null; unit: string; mints: string[]; description?: string };

export interface MintInfoView {
  version?: string;
  motd?: string;
  /**
   * Fee for spending ecash, in sats per thousand proofs (NUT-02). A swap,
   * a redeem or a Lightning payment spends a handful of proofs and is charged
   * the sum, rounded up. 0 means spending ecash is free.
   */
  inputFeePpk: number;
  /** Lightning in and out: allowed amounts in sats, null when the mint sets no bound. */
  receive: { min: number | null; max: number | null } | null;
  send: { min: number | null; max: number | null } | null;
}

export type WalletTxKind =
  | "lightning-in"
  | "lightning-out"
  | "onchain-out"
  | "ecash-in" // from a contact, or a pasted token
  | "ecash-out"
  | "reclaimed"
  | "fee"; // a Lightning payment failed, and the mint kept its fee for preparing it (`amount` 0)

/** One movement of the wallet. `fee` is exact: what left the balance beyond `amount`, or what a redeem cost. */
export interface WalletTx {
  id: string;
  timestamp: number;
  mint: string;
  kind: WalletTxKind;
  /** Sats that moved, always positive; the kind gives the direction. */
  amount: number;
  fee: number;
  note?: string;
  /**
   * `lightning-in`: the mint quote of the invoice paid, so the invoice on screen knows it is the one. `lightning-out`, and
   * the `fee` of a failed one: its melt quote, so a payment left pending on screen knows how it ended. Absent on older records.
   */
  quote?: string;
  /** `onchain-out`: Bitcoin Layer 1 transaction id (direct NUT-05 melt or Boltz Reverse Swap claim tx). */
  txid?: string;
}

/** The kinds of wallet a profile can have: each is one card of the deck, on one network. */
export type WalletType = "cashu" | "lightning" | "arkade" | "bark" | "spark" | "bitcoin" | "fedimint" | "usdt";
export const WALLET_TYPES: readonly WalletType[] = ["cashu", "lightning", "arkade", "bark", "spark", "bitcoin", "fedimint", "usdt"];

/** One network's wallets, whole: what `WalletView` shows of the network in use, for either network. */
export interface NetworkWalletsView {
  ark?: ArkWalletView;
  bark?: BarkWalletView;
  fedimint?: FedimintWalletView;
  spark?: SparkWalletView;
  usdt?: UsdtWalletView;
  /** The network's default Lightning card for receiving (what a caller from before cards reads as its Lightning). */
  lightning?: LightningView;
  /** Every Lightning card of the network, in the order they were added: each its own source, balance and history. */
  lightnings?: LightningCardView[];
  bitcoin?: BitcoinView;
  /** This network's Cashu mints (test mints and mints on this machine are Testnet's). */
  mints: MintView[];
  balance: number;
  /** Cashu: sats held for a payment or a swap the mints have not settled yet. Not in `balance`, and not gone. */
  setAside?: number;
  /** Cashu: swaps at these mints that are not finished yet, and the sats in them. Removing the wallet names them. */
  openSwaps?: number;
  swapsAmount?: number;
  /** Cashu: sats in swaps whose inputs read spent at a mint that cannot say what it gave for them. Not in `setAside`. */
  unconfirmed?: number;
  /** Cashu -> Bitcoin Layer 1 withdrawals currently in flight (`melting`, `lockup_seen`, `claiming`, `claim_pending`). */
  pendingOnchainSwaps?: PendingOnchainSwapView[];
  /** This network's history, newest first. */
  history: WalletTx[];
  feesPaid: number;
  /** What this network's wallets still wait for: removing one reads it (see `walletRemoval`). Always set by the engine. */
  awaiting?: WalletAwaitingView[];
}

/**
 * Something one wallet still waits for. `request`: a request of ours still open in a chat that only this wallet can
 * be paid through; `invoice`: an invoice of its own, not paid and not expired; `paid`: an invoice the mint says is
 * paid whose ecash is not claimed yet; `unclaimed`: ecash the mint says it issued for an invoice of ours that this
 * wallet never received; `sent`: ecash sent from it that the contact has not taken yet. Removing the wallet loses
 * what is paid to the first four; `sent` Cashu comes back once its mint is added again.
 */
export interface WalletAwaitingView {
  /** The wallet it goes through (Lightning through the Cashu mints is the Cashu wallet's). */
  type: WalletType;
  /** `swap`: sats in an exchange with a Cashu mint that the mint has not settled yet (`PendingSwap`). */
  kind: "request" | "invoice" | "paid" | "unclaimed" | "sent" | "swap";
  /** In the wallet's base unit: sats, or the token's smallest unit for USDT. */
  amount: number;
  /** The chat payment it belongs to, when it does. */
  paymentId?: string;
  /** Lightning: the card it goes through. */
  card?: string;
  /**
   * `sent`: its bubble, with the chat's Take it back, is in no chat that can be opened: the chat it went in was deleted
   * since (or joined again by the same invite, without its old history), or its group is gone. The Wallet page offers
   * it instead. A group member who left, whose edge closed, leaves the bubble in the group: not this.
   */
  chatGone?: true;
}

/**
 * A wallet the profile has: one type on one network, one of each but Lightning, which a network can have several
 * cards of. `id` is `<type>:<network>`, and `lightning:<network>:<card>` for a Lightning card. Its seed and secrets
 * stay in the engine; `config` holds only what can be shown (a server, a source).
 */
export interface WalletInstanceView {
  id: string;
  type: WalletType;
  network: WalletNetwork;
  config: Record<string, string>;
  /** Lightning: the card's id on its network, its name, and whether it is the network's default for receiving. */
  card?: string;
  name?: string;
  receive?: boolean;
  /**
   * At home on another device (WISP 06 § Wallets that stay home): that device's name ("" when this device does not know
   * it), its signing key (what Remove <device> matches it by), and when its coins expire (Ark, Bark). It is never
   * opened here, and takes no payment here.
   */
  home?: { device: string; key?: string; expiresAt?: number };
}

/**
 * What New can make: one type on one network. `available` false: `reason` says why (Mainnet not validated yet,
 * one already there). `needs`: the one thing it asks for, when it cannot be made in one click.
 */
export interface WalletOffer {
  type: WalletType;
  network: WalletNetwork;
  available: boolean;
  reason?: string;
  /** Already made: its card is in the deck. */
  exists?: boolean;
  /** A network can have several of it (Lightning): New adds one more, whatever `exists` says. */
  several?: boolean;
  needs?: "invite" | "provider" | "apiKey";
  /** Lightning and on-chain: the sources that can be picked on this network. */
  providers?: ProviderDescriptorView[];
}

/** What New asks the engine to make (see `walletCreate`). */
export interface WalletCreate {
  type: WalletType;
  network: WalletNetwork;
  /** Lightning and on-chain: the source, and the values of its form (blank ones take the network's default). */
  providerId?: string;
  values?: Record<string, string>;
  /** Fedimint: the federation's invite code. */
  invite?: string;
  /** Spark on Mainnet: the person's Breez API key. */
  apiKey?: string;
}

/** What Remove asks the engine to take away (see `walletRemove`). */
export interface WalletRemove {
  type: WalletType;
  network: WalletNetwork;
  /** Lightning: the card to remove; absent, the network's default for receiving. */
  card?: string;
  /** The person confirmed that what it holds on this device becomes unreachable without its backup. */
  acceptLoss?: boolean;
}

/** "Get test coins" on a Testnet wallet: which one asks its faucet. */
export interface WalletTestCoins {
  type: WalletType;
  network: WalletNetwork;
  /** Lightning: the card asking (only the Cashu mints' card has a faucet); absent, the default one. */
  card?: string;
}

/** What the faucet gave: `amount` in the wallet's own unit ("test sats", "TEST-USDT"). */
export interface TestCoinsResult {
  amount: number;
  unit: string;
  /** Asked, and on its way (a transaction the chain has not confirmed): it shows up in a few seconds. */
  pending?: boolean;
}

/**
 * The wallet setup of a profile: the Mainnet kinds still to make, and why the last try at each failed. Kept in the
 * settings. Absent: never set up (a new profile, or one from before it), so the next start sets it up.
 */
export interface WalletSetupRecord {
  /**
   * The version of the default list this record was brought to (`WALLET_SETUP_VERSION`); absent: 1; 0: not set up yet
   * (a record that only remembers a removal). A record behind it gets, once, the kinds the list gained since; a kind it
   * no longer lists is never added back.
   */
  version?: number;
  /** Kinds not made yet, tried again at each start. A kind that asks for something (a form, a key) waits quietly. */
  left: WalletType[];
  /** Default kinds whose Mainnet wallet the person removed: never made by the setup again, kept across versions. */
  removed?: WalletType[];
  /** Why the last try failed, per kind still left. */
  failed?: Partial<Record<WalletType, string>>;
}

/** What the Wallet page shows of the first-run setup: whether it runs now, and each kind it could not make. */
export interface WalletSetupView {
  running: boolean;
  failed: { type: WalletType; network: WalletNetwork; reason: string }[];
  /**
   * The kind being made right now, while the setup runs: absent between kinds and once it ends. Held in memory only,
   * never stored, so a restart in the middle of a run never leaves a kind shown as being made.
   */
  making?: WalletType;
}

export interface WalletView {
  /** The first-run setup, while it runs or has a kind it could not make; absent otherwise. */
  setup?: WalletSetupView;
  /** Both networks' wallets, open side by side. The flat fields below are Mainnet's, for a caller naming no network. */
  networks?: Record<WalletNetwork, NetworkWalletsView>;
  /** The wallets this profile has, in the deck's order. */
  wallets?: WalletInstanceView[];
  /** What New can make on each network. */
  offers?: WalletOffer[];
  ark?: ArkWalletView;
  /** Second's Ark (Bark): a different Ark server from `ark`, not interchangeable with it. */
  bark?: BarkWalletView;
  /** Federations joined with an invite code, and their ecash. */
  fedimint?: FedimintWalletView;
  /** Spark, wallet to wallet (the Breez SDK's Spark wallet; it can also be the Breez Lightning source). */
  spark?: SparkWalletView;
  usdt?: UsdtWalletView;
  /** The Lightning source of this mode (the Cashu mints by default) and its latest operations. */
  lightning?: LightningView;
  lightnings?: LightningCardView[];
  /** The on-chain Bitcoin source of this mode, if one is set up. */
  bitcoin?: BitcoinView;
  intents?: PaymentReview[];
  mints: MintView[];
  balance: number;
  /** Cashu: see `NetworkWalletsView`. */
  setAside?: number;
  openSwaps?: number;
  swapsAmount?: number;
  unconfirmed?: number;
  pendingOnchainSwaps?: PendingOnchainSwapView[];
  /** Newest first. */
  history: WalletTx[];
  feesPaid: number;
  /** Each Mainnet wallet's backup reminder, by wallet id: the page works out which asks now (`backupDue`). */
  backupReminders?: BackupReminders;
}

export interface StoredMessage {
  wireId?: string;
  /**
   * `held`: in this device's storage, waiting for the contact to come back (WISP 404).
   * `queued`: unconfirmed, and sent again by itself under the same id once the chat can carry it.
   * `waiting`: not sent yet; it goes by itself when the chat can carry it (live, or the DHT text before it
   * confirmed), and can be cancelled meanwhile ("Sends when live", WISP 400).
   */
  delivery?: "sending" | "sent" | "queued" | "waiting" | "held" | "delivered" | "failed";
  deliveryError?: string;
  /** Until when a `queued` message is sent again by itself; after that it waits for Retry. */
  resendUntil?: number;
  /**
   * A file of mine that waits for the live link, said on the DHT floor meanwhile (WISP 403 § Files): `sent` its offer
   * went, `seen` the contact's app took it (its bubble is in place there), `unfit` it cannot go there (it waits as before).
   */
  fileOnFloor?: "sent" | "seen" | "unfit";
  linkId: string;
  id: string;
  text: string;
  sender: "me" | "peer";
  /**
   * The row's place in its history, which is sorted by it (WISP 400, requirement 10). Mine: when I sent it. Received:
   * when it was first stored on this device (`arrivalKey`), never the sender's clock, so a conversation reads in the
   * order things happened here. A row received before `sentAt` existed keeps the sender's time it was stored under.
   */
  timestamp: number;
  /** Received: when the sender says it sent it, by its own clock. Shown (`shownTime`), never sorted by. */
  sentAt?: number;
  /** `hold`: through the sender's storage while the other side was away (WISP 404). */
  via: "pkarr" | "datalink" | "hold";
  nick?: string;
  file?: MessageFile;
  paymentId?: string;
  /**
   * The text a contact request carried, while its requester's app has not proven in the chat that it sent it (WISP 8xx
   * § Accept): whoever made the chat's invite may not be who asked.
   */
  unconfirmed?: true;
  /** Group messages: the member key of the sender. */
  member?: string;
  /** Group history lines that are not messages. */
  event?: GroupEvent;
  /**
   * A line of a group's history: when it was first stored on this device. Its `timestamp` keeps its commit's moment
   * (`placed`), which can be long before it came here (a member back after a month). Absent on lines stored before it.
   */
  heardAt?: number;
  /** A private group's removal line (`gone`): the member key of the admin who removed `member`. */
  by?: string;
  /** Group history: a payment between members, as the group knows it (WISP 902 § Payments). */
  groupPay?: GroupPayNote;
  /** Group messages: the places of the text that name members, by member key (WISP 902 § Mentions). */
  mentions?: GroupMention[];
  /** A group message someone else sent that names me (or everyone). */
  mentioned?: true;
  /**
   * `mentioned` by an edit, not as it came: never a new mention (WISP 902), so it moves no "@" in the list, live or as
   * a restart reads the history (`newestMarked`).
   */
  mentionedByEdit?: true;
  /**
   * A private group's message from another member, or a community's from anyone: the frame it came in (sealed, signed
   * by its author), kept on the group's newest rows to hand on to members who were away (`GROUP_LIMITS.relay`,
   * `COMMUNITY_LIMITS.store`). The engine's own: a row goes to a page without it (`withoutFrame`).
   */
  frame?: GroupMessageFrame | CommunityMessageFrame;
  /** How this message travelled, as the engine saw it go or come (the message's details view). */
  details?: MessageDetails;
  /** A link preview that came with the text (WISP 401 § Link previews): made by the sender's app, never fetched here. */
  preview?: LinkPreview;
  /** The message this one answers (WISP 400 § Replies). */
  replyTo?: MessageReply;
  /**
   * Reactions to it (WISP 400 § Reactions), one per person: `me`, `peer` (a 1:1 chat's contact) or a group member's
   * key. One taken back stays with an empty emoji, so an older reaction arriving late does not bring it back.
   */
  reactions?: Record<string, MessageReaction>;
  /** A text edited after it was sent (WISP 400 § Edits): `text` is the latest version. */
  edit?: MessageEdit;
  /**
   * A forwarded text or file (WISP 400 § Forwards): how many times it has been forwarded, this hop included. Only the
   * count: never who wrote it first, nor where it came from.
   */
  forwarded?: number;
  /**
   * A bot's status card (WISP 405 · Status Cards): a task or a routine shown instead of `text`, which is its fallback.
   * It belongs to the version it came with: an edit brings its own, or leaves the message a text.
   */
  card?: StatusCard;
  /** Only on the row a removal of mine reads as to the edit queues (`engine/removals.ts`): never stored, never shown. */
  removed?: true;
  /**
   * A reply that presses a button of this side's own message (WISP 406 · Message Buttons), as the author's engine took
   * it: set only when the button was open for this person. What `button.pressed` reports.
   */
  press?: MessagePress;
  /**
   * A card of mine (WISP 405 · Status Cards, WISP 406 · Message Buttons) whose text went on the DHT floor or into a hold,
   * which carry text alone: `due` until the card goes again live, as an edit of the card alone; `sent` once it did, or
   * once it was given up (too old).
   */
  cardRestore?: "due" | "sent";
  /** What `cardRestore` was named before it covered every kind of card (buttons only): read for rows kept since. */
  buttonsRestore?: "due" | "sent";
  /**
   * A line this app wrote in the chat itself, never the contact's words: the app says it in its own language from these
   * values (`paymentRefusal` in `shared/refusals.ts`), and `text` keeps its English for the CLI and older apps.
   */
  notice?: ChatNotice;
  /**
   * A 1:1 chat's "👋 <name> joined" line, drawn as the app's own line: set only on the contact's first row of the chat
   * in those words (`peerSpoke` on its link), whatever they wrote before it. Decided once, as the row is stored, so it never moves to
   * another row as history loads or rows go. Any other row in those words is an ordinary message.
   */
  joinLine?: true;
  /** Set `true` when `EscrowOps` emitted or accepted this pure WISP 208 (`pls-escrow/1`) protocol message (`false` when rejected). */
  escrowProtocol?: boolean;
}

/**
 * A payment of the contact's this app refused, or could not take in: how much they said they sent, on which
 * network when it is known (`testnet`: test sats), `fedimint` for Fedimint notes (Cashu otherwise), and the reason in
 * the English the contact was told, which the app reads back into its own language.
 */
export interface PaymentRefusedNotice {
  type: "paymentRefused";
  amount?: number;
  network?: WalletNetwork;
  method?: "fedimint";
  reason: string;
}

/** The lines an app writes in a chat on its own (`StoredMessage.notice`). */
export type ChatNotice = PaymentRefusedNotice;

/**
 * A message that carries a task, a routine or a usage card, as the Tasks board and the chat list read it across every
 * chat and group (`statusCardIndex`): where it is (`linkId`: a chat's id, or `group:<id>`), its message, who sent it (`member`: a group
 * member's key, absent for my own), when it was sent and when its last edit was made. Nothing else of the message.
 */
export interface CardIndexRow {
  linkId: string;
  id: string;
  card: TaskCard | RoutineCard | UsageCard;
  sender: "me" | "peer";
  member?: string;
  timestamp: number;
  editedAt?: number;
}

/**
 * A message saved on this device (`savedMessages`): when it was saved and its row as it is now (an edit shows its latest
 * version). Kept for the profile here only, never sent.
 */
export interface SavedMessage { savedAt: number; message: StoredMessage }

/** A page of a chat's history, oldest first, and whether older messages remain (`messagePage`). */
export interface MessagePage { messages: StoredMessage[]; more: boolean }

/**
 * A chat's pin as kept (WISP 400 § Pinned message): the message's id both sides know (`id`, "" unpinned), the pinner's
 * number (the highest wins), who pinned (`me`, `peer`, or a member's key) and when it came here. `messageId`: the row
 * here, when it was here then. A private group's keeps the pinner's signature (`k`, `sig`), to pass it on. `removed`: a
 * 1:1 chat's, its message deleted for everyone: shown as unpinned for good, the pin kept as it came.
 */
export interface StoredPin extends WirePin { by: string; at: number; messageId?: string; k?: string; sig?: string; removed?: true }

/** A chat's pin, as the pages and the CLI see it. `id`: the id both sides know the message by ("" once unpinned); `messageId`: the row here. */
export interface PinView { id: string; by: string; at: number; messageId?: string }

/** One person's reaction to a message: the emoji ("" once taken back), their number (the highest wins), when it came. */
export interface MessageReaction { e: string; n: number; at: number }

/** The latest reaction in a chat, as the chat list says it: "Ana reacted ❤️ to "…"". */
export interface ReactionNote {
  at: number;
  /** Who reacted: `me`, `peer`, or a group member's key. */
  by: string;
  emoji: string;
  /** A line of the message it went to: an app card's never with its bundle's link (`withoutAppLink`). */
  snippet: string;
  /** The message was mine. */
  mine: boolean;
  /** The message's id here: an edit of it changes `snippet`. */
  message?: string;
  /**
   * What the message is where its text is only an English fallback, so the chat list says it in the reader's language
   * where it holds no row of it (a group's, a 1:1 chat's older than its newest page): a voice message's or a video's
   * length (milliseconds), an app card's name. Absent for any other message, and on notes made before it.
   */
  kind?: ReactionNoteKind;
}

/** `ReactionNote.kind`: a voice message, a video, or an app card (WISP 405 § An app) by its ref, title and version. */
export type ReactionNoteKind = { voice: number } | { video: number } | { app: { ref: string; title: string; version?: string } };

/** How a message was edited (WISP 400 § Edits). */
export interface MessageEdit {
  /** The edit shown: its number (1 for the first; the highest one wins) and when its author made it. */
  seq: number;
  at: number;
  /**
   * A contact's or a member's edit: when this device took it. Their `at` is their clock's (never later than this), and
   * can be long before it came. Absent on mine, made here at `at`, and on edits stored before it.
   */
  heardAt?: number;
  /** Earlier versions, oldest first (the newest `EDIT_HISTORY_KEEP`): when each was written, and its text. */
  history: MessageVersion[];
  /** Mine: the contact has not confirmed this edit yet. It goes by itself once the chat is live and both sides offer edit/1. */
  pending?: true;
  /**
   * Mine in a group: no member's edge took this edit when it was said, nor since, or it was never said (it could no
   * longer go: under a member key I no longer hold, or past the time an edit is tried). Members may still show the text
   * before it. An edge that opens and takes it clears it.
   */
  unconfirmed?: true;
  /**
   * Mine: the engine's own edit that sends a question's buttons again, the text unchanged (WISP 406 · Message Buttons),
   * never one a person or a bot made. The bot's event stream reports none for it; a later edit makes a new one without it.
   */
  restore?: true;
}

export interface MessageVersion { at: number; text: string }

/**
 * The message a reply answers, as kept with the reply (WISP 400 § Replies). What the replier's app saw of it goes
 * with the reply; the receiver keeps its own view of the original when it has it (`messageId`), and the line and the
 * author then come from there, not from the wire.
 */
/** A button press on this side's message (WISP 406 · Message Buttons). */
export interface MessagePress {
  /** The message with the buttons, its id here. */
  messageId: string;
  button: string;
  label: string;
  /** Named by its label or id in the text, not by the reply (the DHT floor, or an app without buttons). */
  inferred?: true;
}

export interface MessageReply {
  /** The original's id in this chat as both sides know it: a paired chat's wire, file or payment id; a group message id. */
  id: string;
  /** A line of the original, plain and short (`replySnippet`); empty when only its id came (over the DHT). */
  snippet: string;
  /** Who wrote the original; absent when nothing says (only its id came, and it is not here). */
  from?: "me" | "peer";
  /** A group's original: its author's member key. */
  member?: string;
  /** A button press (WISP 406 · Message Buttons): the original's button this reply presses, its text the label. */
  button?: string;
  /**
   * The original here, when it was found in this chat as the reply was kept (always, for a reply sent here). Without
   * it the line is only what the replier's app said: shown, but marked as not checked.
   */
  messageId?: string;
}

/**
 * The way a message went, as the engine saw it at that moment: a live transport, the DHT floor (a paired chat's
 * `dht-text/1` envelope), the sender's storage (`hold/1`), or a chat from before pairing (`legacy-*`).
 */
export type MessagePath = PairedTransport | "dht" | "hold" | "legacy-datalink" | "legacy-dht";

/** One send of a message: when, over what, and how it ended. */
export interface MessageSend {
  at: number;
  path: MessagePath;
  /** The live session crossed a relay (WISP 100, "Relayed"); the relays' hosts. */
  relayed?: boolean;
  relays?: string[];
  /** The round trip measured on the session at the time. */
  rttMs?: number;
  /** Absent while the send is under way. */
  result?: "sent" | "failed";
  error?: string;
}

/**
 * What the engine remembers about one message's travels, for its details view (WISP 400 § Message details): facts
 * as they were when the message went or came, that nothing else keeps. Kept on the message row, bounded by
 * `MESSAGE_DETAILS_MAX_BYTES`. Never a key, a seed or anything else that opens the chat.
 */
export interface MessageDetails {
  /** Sends of this message, oldest first: the first and the last ones (`MESSAGE_DETAILS_MAX_SENDS`). */
  sends?: MessageSend[];
  /** Sends there were in all, when more than `sends` keeps. */
  attempts?: number;
  /** A received message: when it came and over what. */
  received?: Omit<MessageSend, "result" | "error">;
  /** The last successful send was handed to the transport. */
  sentAt?: number;
  /** The contact's receipt came (the message is `delivered`). */
  receiptAt?: number;
  /** Stored for an away contact, sealed for them. */
  heldAt?: number;
  /** A file: its last byte arrived here, or the contact confirmed it. */
  completedAt?: number;
  /** The frame the message travelled in. `wireBytes`: as sent on the channel (a JSON frame, a sealed record, a bundle). */
  wire?: { frame: string; protocol: string; plaintextBytes?: number; wireBytes?: number; chunks?: number; chunkBytes?: number };
  /** The DHT floor: the envelope's sequence and times, the sealed packet's size and nonce, the record read. */
  dht?: { seq?: number; issued?: number; expires?: number; packetBytes?: number; nonce?: string; recordKey?: string; records?: string[] };
  /** Store-and-forward: the item's sequence in the mailbox, its sealed size and expiry. */
  hold?: { seq?: number; bytes?: number; expires?: number; mailbox?: string };
}

/** A details record larger than this (as JSON) is trimmed: its oldest sends go first. */
export const MESSAGE_DETAILS_MAX_BYTES = 2048;
/** Sends kept on a record: the first, and the last ones. */
export const MESSAGE_DETAILS_MAX_SENDS = 6;

/** What the details view is made of: the row, its record, and what the engine knows around it right now. */
export interface MessageDetailsView {
  message: Pick<StoredMessage, "id" | "wireId" | "linkId" | "sender" | "timestamp" | "sentAt" | "via" | "delivery" | "deliveryError" | "resendUntil" | "member" | "nick"> & {
    kind: "text" | "file" | "voice" | "payment" | "event" | "note";
    /** UTF-8 bytes of the text. */
    textBytes: number;
  };
  details?: MessageDetails;
  /** The chat the message is in. Keys are the public participation keys (z-base-32), never a seed. */
  link?: {
    id: string;
    profile?: "paired-chat/1";
    deliveryMode?: DeliveryMode;
    /** Our own participation key on this link. */
    myKey: string;
    /** The contact's, as pinned; absent before the first contact. */
    peerKey?: string;
    /** The pinned key was compared by the two people (WISP 401 § verification). */
    verified: boolean;
    /** The session carrying the chat right now, if any. */
    transportNow?: PairedTransport;
    relayedNow?: boolean;
    rttNowMs?: number;
  };
  /** The file the message carries (files/2, files/3 or a held item), as stored. */
  file?: {
    id: string; name: string; size: number; mime: string;
    /** SHA-256 of the bytes, hex, once known (the sender's own, or checked on arrival). */
    digest?: string;
    protocol?: "files/2" | "files/3" | "hold/1";
    state?: string;
    stage?: string;
    transferred?: number;
    /** Why a transfer that ended without the file did. */
    error?: string;
    /** files/3: bytes confirmed durably, where a restart resumes. */
    confirmed?: number;
    /** files/3: when the offer was made. */
    since?: number;
    consented?: boolean;
    /** Where the bytes are kept on this device. */
    storage?: string;
    voice?: { duration: number; peaks: number };
  };
  /** The payment or request the message stands for: everything but the money itself. */
  payment?: {
    id: string; kind: "payment" | "request"; direction: "in" | "out"; amount: number; unit: string; state: PaymentState;
    method?: string; network?: string; provider?: string; asset?: string; mint?: string; txid?: string; ask?: string;
    createdAt: number; error?: string; memo?: string; group?: string;
    /** SHA-256 of the invoice, hex, when there is one (the invoice itself carries the amount and a payment hash). */
    invoiceDigest?: string;
    lightningPending?: boolean; paidHere?: boolean;
  };
  /** A group message: which group, and the member key of the sender when it is not this device. */
  group?: { id: string; member?: string; profile?: string };
}

/** The ways of paying a group note can name. */
export type GroupPayRail = "cashu" | "lightning" | "arkade" | "bark" | "bitcoin" | "spark" | "usdt" | "fedimint";

/**
 * A payment between two members as the whole group sees it (WISP 902 § Payments): who pays whom, how much, over
 * what, and how it stands. No money and nothing to pay with: that travels only on the edge between the two.
 */
export interface GroupPayNote {
  id: string;
  /** `request`: a member asks to be paid; `payment`: a member sends without a request. */
  kind: "request" | "payment";
  /** Who pays: a member key, or `*` for a request any member may pay once. */
  from: string;
  /** Who is paid. */
  to: string;
  /** In the unit's smallest denomination (sats, token base units). */
  amount: string;
  unit: string;
  decimals: number;
  rail: GroupPayRail;
  /** Test money (test mints, test networks): worth nothing. */
  test?: boolean;
  memo?: string;
  /** The request answers the payer's own ask (Ark, Bark, on-chain, USDT): the payer started it. */
  ask?: boolean;
  createdAt: number;
  /** `sent`: the payer says it paid, the payee has not confirmed. `closed`: failed, refused or taken back. */
  state: "open" | "sent" | "paid" | "closed";
  /** Who paid it: the payee's word, or, when its wallet cannot tell (an invoice), the only member who said so. */
  by?: string;
  /** Members who said they paid it. */
  claims?: string[];
  /** The last note this device said about it, sent again when an edge opens. */
  mine?: GroupPayFrame;
  /**
   * Known only from another member's word (a payer's claim, a payee's "paid"): the member it is about (the payee of a
   * request, the payer of a payment) has not described it. Kept on this device only, never in the group's history,
   * until that member's own note arrives: nothing is shown as a member's that the member never said.
   */
  undescribed?: true;
}

/** `group-pay` on an edge (WISP 902 § Payments). Old apps drop it. */
export interface GroupPayFrame {
  t: "group-pay";
  g: string;
  id: string;
  k: "req" | "pay";
  f: string;
  to: string;
  v: string;
  u: string;
  d: number;
  r: GroupPayRail;
  x?: 1;
  m?: string;
  a?: 1;
  ts: number;
  st: GroupPayNote["state"];
  by?: string;
}

/** A local web application the user chose to share. */
export interface StoredService {
  id: string;
  name: string;
  /** Normalized loopback URL, e.g. `http://localhost:3400` */
  target: string;
  enabled: boolean;
  createdAt: number;
  /**
   * The contacts allowed to reach this service, by participation key. Absent or
   * empty means nobody: a service is granted per contact, never to everyone at
   * once, and a service from before this existed starts closed rather than
   * keeping an exposure its owner never chose.
   */
  sharedWith?: string[];
}

export interface IceServerSetting {
  urls: string;
  username?: string;
  credential?: string;
}

export interface Settings {
  online: boolean;
  nick: string;
  /** This profile's picture, shown to paired contacts: a small square JPEG data URL. */
  avatar?: string;
  /**
   * Whether contacts are told this profile's name and picture (WISP 401 § name and picture). Absent means
   * yes; off, every chat and group member is told there is none, and the join notice names nobody.
   */
  shareProfile?: boolean;
  /** The Pkarr relays. Browsers read and write through them; the Desktop writes to them (so browser contacts see its packets). */
  relays: string[];
  /**
   * Where the DHT is reached directly (the Desktop): whether reads may use the relays too, "Also use Pkarr relays"
   * in Settings, Network. Absent means no: reads go to the DHT alone.
   */
  readRelays?: boolean;
  /** Extra ICE servers (typically TURN) on top of the built-in STUN set. */
  iceServers: IceServerSetting[];
  /**
   * "Hide my IP from contacts" (WISP 100 § Relay only): every WebRTC connection to a contact (calls, chat links,
   * group edges) goes through the TURN server in `iceServers` alone, with no STUN server. On only with a TURN server
   * (`relayOnlyProblem`). The Desktop offers contacts neither its own Iroh nor its own HyperDHT (HyperDHT goes through
   * `hyperdhtRelay`, as in a browser); its own devices keep them. Absent means off.
   */
  relayOnly?: boolean;
  /**
   * The Iroh relays a browser build homes on (WISP 102, relay only): a page cannot send UDP, so every Iroh
   * packet goes through one. Absent or empty means the defaults (n0's public relays, as the desktop app's).
   */
  irohRelays?: string[];
  /**
   * The HyperDHT relay (wss://) this browser reaches the HyperDHT through, so paired chats can use HyperDHT
   * (WISP 103) beside WebRTC. Empty: none. Absent means the default (shared/hyperdhtRelay.ts). The Desktop
   * runs HyperDHT itself and ignores it, except toward contacts while `relayOnly` is on.
   */
  hyperdhtRelay?: string;
  /** Cashu mints this peer holds ecash at and accepts ecash from. The first is where invoices are created. */
  mints: string[];
  /** False until the default mints were put in place once; after that the list is the user's. */
  mintsInitialized: boolean;
  /** The Nostr social layer: relays, automatic profile loading, publication. Absent means the defaults, everything off. */
  nostr?: NostrSocialSettings;
  /**
   * Identity cards show the public profile (picture, name, bio, counts) of a verified identity, read from its
   * network's public host when the card is on screen (PUBLIC-PROFILES.md). Absent means on; off drops what was kept.
   */
  publicProfiles?: boolean;
  /**
   * Whether paired contacts are told when this profile is typing (WISP 401 § Typing). Absent means yes; off,
   * nothing is said, and a contact's typing is still shown.
   */
  sendTyping?: boolean;
  /**
   * Whether paired contacts see when this profile is online (WISP 401 § Presence and status, "Share when I'm online").
   * Absent means yes; off, no presence is said (a set status still is), and a contact's is still shown.
   */
  sharePresence?: boolean;
  /**
   * Whether a headless daemon running this profile (the CLI's `settings set daemonPresence true`) says it is active
   * while it runs, as a page does on input. Absent means no: kept only while on. The apps never read it.
   */
  daemonPresence?: boolean;
  /**
   * The status this profile set (availability, emoji, text, until when), said to every paired contact whose app offers
   * `status/1`. Set and cleared through `setOwnStatus`/`clearOwnStatus`, never a settings patch; this device's own.
   */
  ownStatus?: PersonStatus;
  /**
   * Whether files are downloaded without asking where the rules allow it (WISP 503: a group's voice messages, and its
   * files up to 8 MiB within 256 MiB a group). Absent means on; off, each waits for a Download.
   */
  autoDownloads?: boolean;
  /**
   * Whether this device sends the group files it keeps to members who ask (WISP 503 § Serving limits). Absent means
   * on; off, it answers that it is busy and does not say it holds them.
   */
  serveFiles?: boolean;
  /**
   * Where items are held for away contacts (WISP 404): the profile's S3 storage and its random space
   * (WISP 1000/1002), as set up under Profile → Backups. Kept here for the peer, which may run outside the
   * page; never copied into a backup.
   */
  holdStorage?: { s3: S3Config; space: string } | null;
  /** The first-run wallet setup (see `WalletSetupRecord`). Only the engine writes it: a settings patch cannot. */
  walletSetup?: WalletSetupRecord;
  /**
   * This profile's push subscription (the installed web app, WISP 401 § Wake-up push): shared with each paired
   * contact whose app offers `wake/1`, so it can wake this app while it is closed. Absent: not woken.
   */
  wake?: WakeSubscription;
  /**
   * A contact who held `wake` can no longer be told to forget it (its chat was deleted, or muted: a contact may ignore
   * `w: null`). The app replaces the subscription (a new endpoint and VAPID key pair, new tokens for the others) and
   * `setWakeSubscription` clears this. Set by the engine only.
   */
  wakeRotate?: boolean;
  /**
   * False: contacts are not asked for an online notice when they come online while this app is closed (WISP 401 §
   * Wake-up push, revision 2026-10-27). Absent: they are (the default). Only through `setWakeOnline`.
   */
  wakeOnline?: false;
  /**
   * Private groups muted here (WISP 902 · Group Mesh § Wake-up push): their members are told to forget this profile's
   * subscription, as a muted chat's contact is. Only through `setWakeMuted` with the group's `group:<id>`.
   */
  wakeMutedGroups?: string[];
  /**
   * Contacts blocked here, by their key (`StoredLink.peerPubKeyZ32`): what their 1:1 chats bring (messages, files,
   * reactions, pins, edits, call offers) is dropped with nothing shown, and they are told not to wake this app, as for a
   * muted chat. Their chats are kept. In the profile's settings, so it moves with the profile to the person's other
   * devices (WISP 06). Only through `setContactBlocked`.
   */
  blockedContacts?: string[];
  /**
   * Groups whose links this device put on one transport (WISP 902 § Transports), by group id; a group not here is on
   * Automatic. This device's own: nothing of it goes to the members but each edge's `_tr`. Only through `setGroupTransport`.
   */
  groupTransports?: Record<string, PairedTransport>;
  /**
   * Private groups → members that were given a token on an edge a group on hubs later dropped: they still hold the
   * subscription with no edge to close, so their leaving the group (or this profile leaving it, or muting it) replaces
   * it. Cleared with every new subscription. Set by the engine only.
   */
  wakeHeldBy?: Record<string, string[]>;
  /**
   * In a profile on several devices (WISP 06 § Push and the phone): devices asked for a new subscription over their
   * device link, by signing key, with the endpoint they are to replace. A device that shares another endpoint (or none)
   * has done it. Set by the engine only.
   */
  wakeRenew?: Record<string, string>;
  /**
   * A push relay (https) this app hands a finished wake-up to when it may not post to the contact's push service
   * itself (a browser page: the services answer without CORS). Empty or absent: none; nobody runs one by default.
   */
  pushRelay?: string;
  /** The backup reminder of each Mainnet wallet (see `shared/backupReminder`). Only the engine writes it: a settings patch cannot. */
  backupReminders?: BackupReminders;
  /** Auto-approve threshold in test sats for PLS Taproot escrow actions (WISP 208). Absent or 0 requires explicit owner approval. */
  escrowAutoApproveSats?: number;
  /** Private owner chat (`linkId`, contact key/name, or `group:<id>`) where WISP 406 approval prompts are posted for PLS escrow actions above `escrowAutoApproveSats`. */
  escrowOwnerChat?: string;
  /** Per-profile opt-in for Protected Payments on Bitcoin Mainnet (Beta). Absent or false restricts Protected Payments to test networks. */
  escrowMainnetBeta?: boolean;
}

/** A browser push subscription and the VAPID key pair it was made with. */
export interface WakeSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
  vapid: VapidKeys;
  /**
   * In a profile on several devices (WISP 06 § Push and the phone): the signing key of the device whose subscription
   * this is. It moves with the profile, so a device with none of its own (a desktop) goes on giving contacts the
   * phone's. Set by the engine only; absent in a profile on one device, and for a subscription made before.
   */
  device?: string;
}

/**
 * What `updateSettings` takes: any settings, and of the Nostr ones only those that change. The rest of the
 * Nostr settings stay as stored, so a switch flipped from a page that has not seen the last save yet does not
 * put back what that save replaced.
 */
export type SettingsPatch = Partial<Omit<Settings, "nostr">> & { nostr?: Partial<NostrSocialSettings> };

/** What pages see of store-and-forward in one chat. */
export interface LinkHoldView {
  /** The switch of this chat on this device. */
  enabled: boolean;
  /** The contact's app accepts held items, as it last said; undefined until it said anything. */
  peerAllows?: boolean;
  /** This device has storage to hold items in (Profile → Backups → S3 storage). */
  storage: boolean;
  /** Items can be held for the contact right now: switch on, contact allows it, storage set up, contact pinned. */
  canHold: boolean;
  /** Items held for the contact and not yet picked up. */
  outstanding: number;
  bytes: number;
  maxBytes: number;
  maxItems: number;
  ttlMs: number;
  /** Items from the contact refused on the way in. */
  refused: number;
  /** The last problem holding or picking up, for people. */
  error?: string;
}

/** A proof of this profile (Identities). */
export interface IdentityProofView {
  id: string;
  provider: string;
  subject: string;
  /** The proof key the statement authorizes. */
  key: string;
  verified: VerifiedIdentity;
  issuedAt: number;
  /** Seconds: the earlier of the statement's and the evidence's expiry. */
  expiresAt: number;
  createdAt: number;
  /** Chats it is currently shared in (or queued for). */
  sharedWith: number;
  /** The identity as a URI the profile's public DID can list (`alsoKnownAs`); absent when it has none. */
  publicUri?: string;
  /** What the provider checked (public: contacts receive it too). Removal uses it to take down a published proof. */
  evidence?: unknown;
  /** The identity's public profile on its network, once asked for (PUBLIC-PROFILES.md); absent while not asked or turned off. */
  publicProfile?: PublicProfileView;
}

/**
 * An identity's public profile, as its network publishes it (docs/wisps/PUBLIC-PROFILES.md): self-described by the
 * account, never part of the proof. Only for an identity with a current verified proof, with Settings → Load public
 * profiles on; kept on this device and asked again after a day.
 */
export interface PublicProfileView {
  /** False when the network has no profile for this identity (or none was read yet). */
  found: boolean;
  name?: string;
  /** How the network writes the account: "@alice.bsky.social", a Nostr `name`. */
  handle?: string;
  /** A short bio, plain text. */
  about?: string;
  /** The website the account names: an https address, shown as a plain link. */
  website?: string;
  /** A sanitized `data:image/jpeg;base64,…` URL, never a remote one. */
  avatar?: string;
  /** The profile names a picture that is not shown: which rule refused it, in words ("it is a GIF; …"). */
  avatarMiss?: string;
  followers?: number;
  following?: number;
  /** The hosts it was read from, which saw this device's IP address: "nexus.pubky.app". */
  hosts: string[];
  /** Seconds; 0 when it was never read. */
  fetchedAt: number;
  loading?: boolean;
  /** The last attempt failed (a copy read before, if any, is still shown). */
  error?: string;
}

/**
 * A verified identity's recent posts (docs/wisps/PUBLIC-PROFILES.md, "Posts and follows"): `loadPublicPosts`, asked
 * when its card is chosen in a contact's identities panel. Plain text, bounded, never markup.
 */
export interface PublicPostView {
  id: string;
  /** Seconds. */
  createdAt: number;
  text: string;
  /** Opens the post in its network's app or site. */
  url?: string;
  reply?: boolean;
  /** Its pictures, loaded only on a tap (`loadPublicPostImage` with the index here). `host`: who is asked. */
  images: { host?: string; alt?: string }[];
}

export interface PublicPostsView {
  posts: PublicPostView[];
  /** More can be asked for (`more: true`). */
  more: boolean;
  /** The hosts asked, which saw this device's IP address. */
  hosts: string[];
  /** Seconds. */
  fetchedAt: number;
  /** Notes the person's own Nostr mute list hides. */
  hidden?: number;
  /** The identity's profile in its network's app or site. */
  profileUrl?: string;
}

/**
 * Who a verified identity follows and who follows it, only as far as it touches people the reader knows: the reader's
 * own identities and the identities contacts shared. Computed on this device from lists read from the same hosts as
 * the profile; the lists themselves are never shown or stored.
 */
export interface PublicGraphView {
  /** False when there was nobody to compare with (no identity of the reader's, no contact, on this network): nothing was read. */
  compared: boolean;
  /** Its follow list names one of the reader's identities. */
  followsYou: boolean;
  /** One of the reader's identities follows it (their followers list, or the reader's own follow list). */
  youFollow: boolean;
  /** Contacts whose shared identity it follows (`follows`) or who follow it (`followedBy`). */
  contacts: { linkId: string; follows: boolean; followedBy: boolean }[];
  /** A list was longer than this app reads: someone may be missing, never added. */
  partial?: boolean;
  hosts: string[];
  /** Seconds; 0 when nothing was read. */
  fetchedAt: number;
}

/** A post's picture, on the reader's tap: a re-encoded `data:image/jpeg` URL, or why there is none. */
export interface PublicPostImageView { src?: string; miss?: string; hosts: string[]; width?: number; height?: number }

/** The profile's did:dht (WISP 310-did-dht): its own key, public to everyone, never tied to a chat. */
/** A request in Requests (WISP 8xx): what the asker said. The name is what it typed, unverified. */
export interface ContactRequestView {
  /** The asker key. */
  id: string;
  name: string;
  text: string;
  receivedAt: number;
  /** When it ends unanswered. */
  expires: number;
}

/** A request this profile sent through someone's contact link (WISP 8xx), shown on the chat made for it. */
export interface ContactAskView {
  chatId: string;
  /**
   * `sending`, `knocking`: on its way. `seen`: it arrived; the owner accepts it or nothing is said. `off`: the link was
   * turned off. `ended`: no answer in seven days.
   */
  state: "sending" | "knocking" | "seen" | "off" | "ended";
  expires: number;
}

/** The profile's contact link (WISP 8xx): what the owner shows and shares. */
export interface ContactLinkView {
  /** `ghostly1r…` */
  code: string;
  /** `https://ghostly.tools/#ghostly1r…` */
  link: string;
  createdAt: number;
  /** `busy`: too many requests wait; new ones are counted, not read. */
  state: "open" | "busy";
  /** Requests waiting in Requests. */
  waiting: number;
  /** How many people tried while the link was busy, since the owner last looked; never their names. */
  missed: number;
  /** When the link record last went out. */
  publishedAt?: number;
  /** Why the last publish failed. */
  error?: string;
}

/** Mainline keeps a mutable item about two hours: a DID put longer ago than this, and not put since, is gone. */
export const DID_KEPT_MS = 2 * 60 * 60_000;

export interface ProfileDidView {
  /** `did:dht:…` */
  id: string;
  /** Identity proof ids the person listed as public, in order (some may not be publishable right now). */
  listed: string[];
  /** What the document says the subject is also known as: the listed identities that are verified and current. */
  alsoKnownAs: string[];
  /** The last packet put on Pkarr: when, and its version (the BEP44 sequence number). */
  published?: { at: number; versionId: string };
  /** The document out there is the current one. */
  upToDate: boolean;
  /** Why the last publish failed. */
  error?: string;
}

/** A contact's proof, as this app checked it. */
export interface ReceivedIdentityView {
  id: string;
  provider: string;
  subject: string;
  verified: VerifiedIdentity;
  /** A public name/picture looked up on request. */
  display?: IdentityDisplay;
  status: IdentityStatus;
  /** When its owner made the proof (the binding's own time): its last days count from it, as on the owner's card. */
  issuedAt?: number;
  verifiedAt: number;
  checkedAt: number;
  expiresAt: number;
  error?: string;
  /**
   * The app re-checks this proof on its own now (`autoRecheckDue`): its provider's checks can go stale, it reads verified or
   * unconfirmed, and its last check is a day old (or the provider's interval, when longer). "Check again" works at any time.
   */
  recheckDue: boolean;
  /** Its public profile, while the proof is verified and current (PUBLIC-PROFILES.md). */
  publicProfile?: PublicProfileView;
}

export interface LinkIdentitiesView {
  /** Both sides offer identity proofs and the channel is open now. */
  support: boolean;
  /** Providers the contact's app said it can verify. */
  contactProviders?: string[];
  shared: SharedIdentity[];
  received: ReceivedIdentityView[];
  error?: string;
}

export interface LinkView {
  /** Identity proofs in this chat; absent for chats that are not paired. */
  identities?: LinkIdentitiesView;
  /** The contact's Nostr data, one entry per key they proved in this chat. */
  nostr?: NostrContactView[];
  discoveryError?: string;
  publicProfiles?: PublicProfile[];
  profileChoice?: ProfileChoice;
  peerProofs?: Pick<ProofLedger, "local" | "remote">;
  peerProofSupport?: boolean;
  peerProofAdapters?: ProofAdapter[];
  participationKey?: string;
  peerParticipationKey?: string;
  proofError?: string;
  profile?: "paired-chat/1";
  pairing?: PairingState;
  /**
   * How far this chat's first pairing got (`@ghostly/core` `PairingProgress`): from the invite being
   * published to `live`. Absent for chats paired before this app start, DHT-only invites and legacy chats.
   */
  pairingProgress?: PairingProgress;
  peerVerified?: boolean;
  /**
   * `methods`: ways of paying both sides allow in this chat right now. `calls` / `services`: both sides offer
   * `calls/1` / `services/1` on the open session (paired chats only; they need a live connection).
   */
  capabilities?: {
    files: boolean; payments: boolean; methods?: Record<PaymentMethodName, boolean>; calls?: boolean; services?: boolean; largeFiles?: boolean;
    /**
     * The networks the contact has a wallet on, per way of paying, as it said on the open session. Absent: it said
     * none (an older app): any network may meet. A way of paying it has no wallet of is not in the map (one it has
     * but turned off here lists no network). A card is offered only where its network is in its list.
     */
    networks?: Partial<Record<PaymentMethodName, readonly WalletNetwork[]>>;
  };
  /** files/3 live in this chat: bytes the contact's device said it can still take for files, when it said. */
  peerFileRoom?: number | null;
  /** Ways of paying this device allows in this chat. */
  paymentMethods?: Record<PaymentMethodName, boolean>;
  /** For each way of paying, the networks this chat accepts it on. */
  paymentNetworks?: Partial<Record<PaymentMethodName, readonly WalletNetwork[]>>;
  /** Both sides announced private groups on the open session: this contact can be invited. */
  groups?: boolean;
  /** Paired chats: what each side offers after the handshake (`paired-capabilities`); `peer` is null until it says. */
  sessionOffers?: { mine: string[]; peer: string[] | null };
  /** Paired chats: why a call cannot be placed right now, or null when it can. */
  callsUnavailable?: string | null;
  /** Paired 1:1 chats: the contact is typing now (`typing/1` on the live session). Absent otherwise. Never stored. */
  peerTyping?: boolean;
  /**
   * Paired 1:1 chats: the contact is online and shares it (`status/1`): active or idle. Absent otherwise; ends with the
   * session. Never stored.
   */
  peerPresence?: Presence;
  /** Paired 1:1 chats: the status the contact set, while it lasts (heard on a live session, kept until the engine stops). */
  peerStatus?: PersonStatus;
  /** Paired 1:1 chats: this side's wake-up token for this chat (the push worker's table), when it shared its subscription. */
  wakeToken?: string;
  /** Paired 1:1 chats: the contact was told not to wake this side while the chat is muted (`setWakeMuted`). */
  wakeMuted?: boolean;
  /** 1:1 chats: its contact is blocked here (`setContactBlocked`); nothing it sends is kept or rings. */
  blocked?: true;
  /** Paired 1:1 chats: the contact shared how to wake its closed app, so a message sent while it is away wakes it. */
  peerWakes?: boolean;
  /** While `peerTyping`: what the contact is doing when it is not plain typing (recording a voice note, thinking). */
  peerTypingKind?: Exclude<TypingKind, "typing">;
  /** While `peerTyping`: the contact's (a bot's) status line, sanitized: one line, at most 40 characters, no links. */
  peerTypingStatus?: string;
  availableTransports?: PairedTransport[];
  /**
   * Every transport this app runs for the chat, started or not: DHT only releases the native ones, and an app with no
   * WebRTC (the Linux Desktop) then has none started, yet can still leave DHT only for any of these.
   */
  runnableTransports?: PairedTransport[];
  /** Transports a session with this contact would cross a relay on (a browser's HyperDHT or Iroh): a fallback, and shown as relayed. */
  relayedTransports?: PairedTransport[];
  deliveryMode?: DeliveryMode;
  dhtDelivery?: DhtDeliveryView;
  canSendText?: boolean;
  /** `hold`: the contact is away and what is sent now waits in this device's storage for it. */
  textDelivery?: "stream" | "dht" | "hold" | "unavailable";
  hold?: LinkHoldView;
  transportErrors?: Partial<Record<PairedTransport, string>>;
  preferredTransport?: PairedTransport;
  transportFallback?: boolean;
  /** No transport chosen for this chat: the app's rule applies. */
  transportAutomatic?: boolean;
  /** What the contact's app can use on this link, as it last said (a session, or its capability record); unknown before either. */
  peerTransports?: PairedTransport[];
  /**
   * The transport this chat is set to reach and is not on yet, and why (WISP 100, "A chosen transport not reached
   * yet"): waited for, never a failure. Absent when the chat is on it, or nothing limits where it goes.
   */
  transportWait?: TransportWait;
  /**
   * The last attempt to go live that did not, as this side saw it (WISP 100, "Why a chat is not live"): what it tried
   * and why each did not connect, whether this side dialled or answered, and when it dials again. Absent while live.
   */
  liveAttempt?: LiveAttempt;
  /** Which side dials this chat to go live (the other answers): paired chats. */
  liveDialer?: "you" | "contact";
  /** Round trip on the live session, once measured. */
  transportRttMs?: number;
  /**
   * The live session goes through relays, never directly (WISP 100, "Relayed"): a browser's Iroh. The relays'
   * hosts, this app's first. They see who talks to whom and when, not what is said.
   */
  transportRelayed?: { relays: string[] };
  /** While live: since when the current transport carries the chat, and why it was chosen (see engine/transportLog.ts). */
  transportLive?: { since: number; cause?: TransportCause };
  /** The chat's connection story, newest last; only for the chat on screen (`setActiveLink`). */
  transportLog?: TransportEntry[];
  /** Every connection event of the chat on screen, for its connection panel, newest last. */
  transportHistory?: TransportEvent[];
  /** Identities shared in this chat, both ways, as its timeline shows them, newest last; only for the chat on screen. Local only. */
  identityTimeline?: IdentityTimelineEntry[];
  /** When the contact last shared an identity here (milliseconds): the chat list's preview and order. Paired chats. */
  identitySharedAt?: number;
  /** The latest reaction in this chat, for the chat list; paired chats. */
  lastReaction?: ReactionNote;
  /** The chat's pin (WISP 400 § Pinned message): `id` "" once unpinned; absent when nothing was ever pinned. */
  pin?: PinView;
  /**
   * How many of my messages deleted for everyone have a removal not with the contact yet (`engine/removals.ts`):
   * deleting the chat now drops it, and the contact keeps the message. Absent for none.
   */
  removalsPending?: number;
  id: string;
  myPubKeyZ32: string;
  peerPubKeyZ32: string;
  label?: string;
  /**
   * The name the contact asked to be shown by, as they last said it. `""` means a paired contact said they
   * have none (removed, or not shared); absent means nothing was heard yet.
   */
  peerNick?: string;
  /** The contact's profile picture, as they last sent it (checked, small JPEG data URL). */
  peerAvatar?: string;
  inviteCode?: string;
  createdAt: number;
  status: LinkStatus;
  dataLink: DataLinkState;
  peerOnline: boolean;
  peerLastSeenAt: number;
  /** `null` when the peer does not advertise (offline, or a legacy client). */
  peerServices: ServiceAd[] | null;
  lastMessageAt: number;
  /** Newest of my messages the peer acknowledged through Pkarr. */
  peerAck: number;
  lastSyncAt: number;
  poll: { polling: boolean; nextAt: number; interval: number };
}

export interface ServiceView extends StoredService {
  /** Requests served since the engine started. */
  requests: number;
}

/** A push relay's answer that was not a push service's status (`EngineState.pushRelayRefused`). */
export interface PushRelayRefused {
  /** The relay address it came from. */
  url: string;
  /** When, in ms. */
  at: number;
  /** The relay's HTTP status. */
  http: number;
  /** The relay's own error text, when it gave one. */
  text?: string;
}

export type CompanionPeerRole = "client" | "companion";

export interface CompanionReadCursor {
  upToTimestamp: number;
  messageId?: string;
}

export interface CompanionPeerDeviceView {
  deviceId: string;
  key: string;
  role: CompanionPeerRole;
  name: string | null;
  connected: boolean;
  needsRePair?: boolean;
  peerCursors: Record<string, number>;
  ackedCursors: Record<string, number>;
  pendingDeltas: number;
}

export interface CompanionSummaryView {
  enabled: boolean;
  connectedPeers: number;
  totalPeers: number;
  pendingDeltas: number;
  readCursors?: Record<string, CompanionReadCursor>;
}

export interface CompanionStatusView {
  enabled: boolean;
  running: boolean;
  error?: string;
  errorDetail?: string;
  role: CompanionPeerRole;
  deviceId: string | null;
  deviceKey: string | null;
  deviceSetSecret: string | null;
  pairingCode: string | null;
  cliEnrollCommand: string | null;
  scopes: Record<string, number>;
  scopeCounts: Record<string, number>;
  bufferedDeltas: number;
  readCursors: Record<string, CompanionReadCursor>;
  rePairNeeded?: string[];
  companions: CompanionPeerDeviceView[];
  devices: CompanionPeerDeviceView[];
}

export interface CompanionPairParams {
  pairingCode?: string;
  peerKey?: string;
  deviceSetSecret?: string;
  name?: string;
  peerRole?: CompanionPeerRole;
  role?: CompanionPeerRole;
  showSecret?: boolean;
  /** Take a code whose secret replaces this device set's while other companions are paired (they must pair again). */
  replaceSecret?: boolean;
  /** Pair again a device revoked on this one. */
  readmitRevoked?: boolean;
}

export interface CompanionSyncResultDevice extends CompanionPeerDeviceView {
  synced: boolean;
}

export interface CompanionSyncResultView {
  enabled: boolean;
  role: CompanionPeerRole;
  deviceId: string | null;
  scopes: Record<string, number>;
  scopeCounts: Record<string, number>;
  bufferedDeltas: number;
  readCursors: Record<string, CompanionReadCursor>;
  syncedDevices: number;
  companions: CompanionSyncResultDevice[];
  devices: CompanionSyncResultDevice[];
}

export interface EngineState {
  settings: Settings;
  /**
   * Limited mode (WISP 06 § When a device checks): the device could not read which device is active and was started
   * anyway. The profile is offline whatever `settings.online` says, and no wallet is open. Absent otherwise.
   */
  limited?: true;
  /**
   * Why limited mode is on, when it is a restored copy (WISP 06 § A backup restored where a device set exists): `checking`,
   * the turn is read every 30 seconds to learn whether another device runs the profile; `removed`, the read found the
   * device set moved after a removal, and only the person can start the copy as a profile of its own.
   */
  restoreCheck?: "checking" | "removed";
  /**
   * Limited mode only while the active device's read at start is out (WISP 06 § When a device checks): the profile shows
   * as it is, nothing goes out, and nobody is asked anything until the read answers. Absent otherwise.
   */
  startCheck?: true;
  /**
   * Whose push subscription `settings.wake` is, in a profile on several devices (WISP 06 § Push and the phone): `here`,
   * this device's own; `away`, another device's, given to contacts because this device has none of its own (the page
   * neither replaces nor turns off what is not its own). Absent in a profile on one device, or when nobody said.
   */
  wakeOwner?: "here" | "away";
  /**
   * The push relay set in `settings.pushRelay` answered the last wake-up it was handed, but not as a push relay: a web
   * page, JSON without the push service's status, or its own refusal (`text`, its `{ error }` on one line, cut). Kept
   * in memory until it forwards one; absent otherwise, and where the host posts wake-ups itself (Desktop, CLI).
   */
  pushRelayRefused?: PushRelayRefused;
  transport: {
    protocol: string; relays: string[];
    /** Present where Iroh runs in the browser (web app, extension): the relays it uses and the defaults. */
    iroh?: { relays: string[]; defaults: string[] };
    /** This client reaches the Mainline DHT itself (the Desktop): relays are for writes, and reads only when chosen. */
    direct?: boolean;
    /** How reads go and how each relay is doing, for the connection panel's Details. */
    discovery?: DiscoveryStatus;
    /** False where this client has no WebRTC (Ghostly Desktop on Linux: WebKitGTK has none). Absent where it has. */
    webrtc?: false;
    /**
     * This device's own WebRTC attempts say direct connections do not get through its network (a VPN, a firewall, a
     * carrier's NAT: `DirectPathWatch` in packages/core). Chats still go live through relays. Absent otherwise.
     */
    directBlocked?: true;
    /**
     * This device's clock seems to be off: this clock minus what the relays and several contacts say, in ms (positive
     * when it is ahead). From several sources agreeing, never one contact (`ClockWatch` in packages/core). Absent otherwise.
     */
    clockOffMs?: number;
    /**
     * False where a group's links have no transport at all here: no WebRTC and no native transport (WISP 902 §
     * Transports), so no member of a group can be reached from it. Absent where they have one (the Linux Desktop runs
     * Iroh and HyperDHT).
     */
    groupLinks?: false;
  };
  links: LinkView[];
  services: ServiceView[];
  /** Transfers since the peer started, by file id. */
  transfers: Record<string, FileTransferView>;
  /**
   * The kept transfers are back in `transfers`. False for the first moments after a start: a file with no transfer
   * yet may still be moving, not finished.
   */
  transfersRestored?: boolean;
  /**
   * The kept groups are in `groups`. Unset while the peer starts: until then a group missing from the list may only not
   * be loaded yet, not gone (the app forgets a gone group's draft and read mark only between two states that have it).
   */
  groupsLoaded?: true;
  wallet: WalletView;
  payments: Record<string, PaymentView>;
  /** This profile's identity proofs. */
  identityProofs: IdentityProofView[];
  /** This profile's public DID. Absent until the engine has loaded it. */
  did?: ProfileDidView;
  /** This profile's contact link, when it has one. */
  contactLink?: ContactLinkView;
  /** The requests its contact link took, newest first. */
  contactRequests?: ContactRequestView[];
  /** The requests this profile sent through others' contact links. */
  contactAsks?: ContactAskView[];
  /** The Nostr social layer: the person's own keys' data and the effective settings. */
  nostr: NostrSocialState;
  /** Private groups and pending invitations (WISP 900). */
  groups: GroupView[];
  /** The links of groups' edges: not chats, but payments with a member travel on them. */
  edges?: LinkView[];
  /** Present when 24/7 companion peer sync (`companion-sync/1`, WISP 07) is configured on this profile. */
  companion?: CompanionSummaryView;
  /** Active and settled PLS Taproot escrows (WISP 208), newest update first. */
  escrows?: EscrowSummaryView[];
}
