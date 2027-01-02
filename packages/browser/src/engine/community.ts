import {
  COMMUNITY_LIMITS, COMMUNITY_TOPOLOGY, CommunitySession, GROUP_READ_NOTE_COMMUNITY, KNOCK_TTL_MS, MAX_KNOCKS, MEMBER_KEY,
  beaconKeys, beaconRecords, communityCommitHash, createIdentity, decodeCommunityLink, doorHubs, groupName, entryParams, publicKeyFromZ32, encodeCommunityLink, freshHubs, identityFromSeedB64, knockIdentity, knockRecords, lobbyKeys, lobbyRecords, memberAdmissions, mergeBeacon, newerHead, readBeaconHead, type CommunityHead,
  mentionsMember, receivedTimestamp, mergeKnocks, mergeLobby, pickHubs, rankHubs, readBeacon, readKnocks, readLobby, rosterHas, routedCommunityFrame, shouldBeHub,
  GROUP_HAVE_FRAME, WATCH_PEER_MS, COMMUNITY_PIN_FRAME, COMMUNITY_EDIT_FRAME, COMMUNITY_REACTION_FRAME, communitySeqAtLoad, communityCallFrameFresh,
  type CommunityCommit, type CommunityFrame, type CommunityLeaveFrame, type CommunityMessageFrame, type GroupEdit, type GroupFileMeta, type GroupMention, type WireReply, type StatusCard, type CommunityState, type GroupEntryLink, type GroupMeta, type GroupMetaChange, type Hub, type Knock, type Roster,
} from "@ghostly/core";
import type { CommunitySeq, GroupEvent, GroupJoinStage, GroupView, StoredGroup, StoredLeftCommunity, StoredMessage } from "../shared/types";
import { groupReply } from "../shared/replies";
import { FramesTaken, GROUP_BOOT_WINDOW, GROUP_SUMMARY_SCAN, arrivalNow, cameAt, countWaitingJoin, editKey, dropMarks, eventTime, forgetMentions, JOIN_GIVE_UP_MS, joinKnockWait, loadMarks, loadMarksFromSummary, loadNewest, markCame, marksMoved, mentionAt, mentionFields, noteCame, noteSyncedGroupMessage, peerMessageAt, resolveSummaryMarks, unmark, type GroupMarks, type GroupStore, type GroupsHost } from "./groups";
import { GroupLineOrder } from "./groupLineOrder";
import { HubClocks } from "./hubClocks";
import { traceJoin } from "./joinTrace";
import { groupFileText, type GroupFileDesk, type GroupFileMembership } from "./groupFiles";
import { communityCallGroup, isCommunityCallFrame, openCommunityCallFrame, type CallGroup, type GroupMeshCalls } from "./groupMeshCall";

/** The line a change of a group's picture leaves in its history (both profiles); without a name, nobody is credited. */
export const pictureText = (name: string | undefined, set: boolean) =>
  name === undefined ? `The group's picture was ${set ? "changed" : "removed"}` : `${name} ${set ? "changed" : "removed"} the group's picture`;
/** The line a new name leaves (both profiles): `group` is the name the group has now. */
export const renameText = (name: string | undefined, group: string) =>
  name === undefined ? `The group is now called “${group}”` : `${name} renamed the group to “${group}”`;

/**
 * The lines a statement that changed the group's name or picture leaves in its history, in that order. No `name` when
 * the core cannot say who made the change (a new admin signed again what the last one set).
 */
export function metaLines(name: string | undefined, change: GroupMetaChange, group: string): { event: GroupEvent; text: string }[] {
  return [
    ...("name" in change ? [{ event: "renamed" as const, text: renameText(name, group) }] : []),
    ...("picture" in change ? [{ event: "picture" as const, text: pictureText(name, !!change.picture) }] : []),
  ];
}

/**
 * Community groups (`group-community/1`, WISP 903 · Group Community): a link anyone can open, any
 * member lets people in, and online members elect a few hubs through a sealed Pkarr beacon. A hub
 * keeps edges with other hubs and with the members that asked it in its lobby, and relays; a
 * member keeps edges with one or two hubs. Membership, keys and catch-up are `CommunitySession`'s;
 * this class decides which edges exist, who answers knocks and who commits leaves.
 */
export interface CommunityTimings {
  /**
   * How often the beacon is read. Not less often: hubs agree on who is at the door from entries
   * republished in the last 45 s (`doorHubs`), so a reading must never be much older than 10 s. A hub
   * alone in it has nobody to agree with and reads it only when it republishes (a new hub is not at
   * the door for its first minute, and is seen long before).
   */
  beaconReadMs: number;
  /** A hub polls its lobby every `lobbyPollMs` for `lobbyBusyMs` after someone new asked there, every `lobbyIdlePollMs` otherwise. */
  lobbyPollMs: number;
  lobbyIdlePollMs: number;
  lobbyBusyMs: number;
  /** A member refreshes its request in a hub's lobby this often until the hub opens its edge. */
  lobbyWriteMs: number;
  /**
   * The door reads the knock bell every `knockPollMs` (`knockWarmPollMs` for `knockWarmMs` after the
   * link was shown, `knockBusyPollMs` while it is letting someone in) and one of the other knock
   * records every `knockShardPollMs`; the other hubs at the door read one record every `otherHubKnockPollMs`.
   */
  knockPollMs: number;
  knockWarmPollMs: number;
  knockWarmMs: number;
  knockBusyPollMs: number;
  knockShardPollMs: number;
  otherHubKnockPollMs: number;
  /** A joiner refreshes its knock this often, `slowKnockMs` once it has waited `patienceMs`. */
  knockMs: number;
  slowKnockMs: number;
  patienceMs: number;
  /** A hub with no members this long steps down, when enough other hubs remain. */
  idleHubMs: number;
  /** An edge to a member that is down this long is dropped by its hub. */
  memberGoneMs: number;
  /** A knock nobody answered this long is answered by the next hub in rank, then by any. */
  knockFallbackMs: number;
  /** Upper bound of the random wait before becoming a hub. */
  hubJitterMs: number;
  /** A hub that has not opened my edge this long is avoided for a while. */
  hubWaitMs: number;
  /** A newcomer connects to the member who let it in before it considers being a hub itself. */
  newcomerMs: number;
}
/**
 * Every periodic read and write here is a background request (`PkarrTransport`): on relays they may
 * spend 20 of each relay's 30 requests a minute, and spend far less, so that the entry sessions and
 * edges they lead to (an admission signals two links, about 10 requests on each relay) find the rest.
 * A lone door spends about 22 a minute on both relays together, 11 on each: the bell 15, the other
 * knock records 1, its lobby 2, the beacon 6 (republished twice, a read and a write to each relay);
 * with other hubs, 4 more reads of the beacon; less while it is letting someone in.
 */
export const COMMUNITY_TIMINGS: CommunityTimings = {
  beaconReadMs: 10_000, lobbyPollMs: 6_000, lobbyIdlePollMs: 30_000, lobbyBusyMs: 60_000, lobbyWriteMs: 20_000,
  knockPollMs: 4_000, knockWarmPollMs: 2_500, knockWarmMs: 60_000, knockBusyPollMs: 6_000, knockShardPollMs: 60_000, otherHubKnockPollMs: 15_000,
  knockMs: 10_000, slowKnockMs: 20_000, patienceMs: 2 * 60_000,
  idleHubMs: 60_000, memberGoneMs: 60_000, knockFallbackMs: 30_000, hubJitterMs: 3_000, hubWaitMs: 20_000, newcomerMs: 30_000,
};

/**
 * Knocks go to a few Pkarr records: the **bell** (record 0) while it has room, and a joiner's own
 * record (1 to 3, from its key) when a crowd opening the link at once has filled it. The door reads
 * the bell often and the others now and then, all of them while the bell is full: one read finds a
 * knock whenever the crowd is small, and a crowd is not six at a time.
 */
export const KNOCK_SHARDS = 4;
const KNOCK_BELL = 0;
/** What `CommunitySession.join` says of a welcome whose entry is not the link's: the link was replaced since. */
const LINK_REPLACED = "This link was replaced or turned off";
const knockRecord = (link: GroupEntryLink, n: number): GroupEntryLink => ({ g: `${link.g}.${n}`, host: link.host });
const ownKnockRecord = (key: string): number => 1 + publicKeyFromZ32(key)[0] % (KNOCK_SHARDS - 1);
/** Knocks in the bell that make it full: the next joiner goes to its own record. */
const BELL_FULL = MAX_KNOCKS - 1;
/** How long the door reads every knock record after it found the bell full. */
const CROWD_MS = 2 * 60_000;
const BEACON_RETRY_MS = 5_000;
/**
 * How long a tick waits on its groups' turns, and how many groups take theirs at once, those of earlier ticks still
 * going included (`tickGroups`): not every community's beacon is asked of the DHT at once.
 */
const TICK_WAIT_MS = 2_000;
const TURNS_AT_ONCE = 16;
/** An admission's links keep looking fast (see `keepLooking`), renewed this often, an edge for this long. */
const REARM_MS = 20_000;
const AWAIT_EDGE_MS = 2 * 60_000;
/** The least time between two heartbeats this side answers someone new in a community's call with (`answerCall`). */
const CALL_ANSWER_GAP_MS = 1_000;
/**
 * After a restart, the edges of the last run stay open this long, whatever the topology picks at first: the members
 * and hubs at their other ends watch for this app to come back (a member keeps a hub that went away `hubWaitMs`, a
 * hub its members a minute, another hub three), and the app dials those that were live once at start (`resume`).
 */
const RESTORED_EDGE_MS = 60_000;
/**
 * Of those, the edges to members (not to hubs, and not up yet) a hub keeps: what its relays' budget brings up in about
 * a minute. The others close at its first reading of the beacon, and those members ask another hub at once.
 */
const RESTORED_MEMBER_EDGES = 6;
/** After letting someone in, the door keeps its reads at the admitting pace this long. */
const ADMITTED_QUIET_MS = 30_000;
const MAX_PENDING_ENTRIES = 8;
const ENTRY_TIMEOUT_MS = 3 * 60_000;
const ENTRY_UNANSWERED_MS = 90_000;
/**
 * Knock records are written by anyone with the link: filled again and again with keys that have no app behind them,
 * they take every entry session the door opens, each for `ENTRY_UNANSWERED_MS`, and nobody real gets in (8 at a time,
 * a lone admin's door gave 64 such keys their session in 12 minutes while a real joiner waited the whole time). The
 * admin is told once this many keys went unanswered within `UNANSWERED_WINDOW_MS` (about 3 minutes of that), and
 * offered a new link. A busy link stays well under: a joiner whose session never comes up closed its app within
 * seconds of opening the link and did not open it again. The same few keys knocking on and on count too, each of their
 * sessions given up: twice the tell (a joiner gone at once is given up at most twice), or 15 keys kept the tell off.
 */
const UNANSWERED_TELL = 16;
const UNANSWERED_WINDOW_MS = 10 * 60_000;
/**
 * Each attempt to let one joiner in belongs to one hub for this long (see `answerKnocks`): it opens
 * the entry session in the first `KNOCK_SLOT_OPEN_MS` and gives up after `ENTRY_UNANSWERED_MS`,
 * before the turn ends. A paired session over Pkarr can take the better part of a minute to come up.
 */
const KNOCK_SLOT_MS = 2 * 60_000;
/**
 * A knock the relays have not taken yet (their budget refused it) is tried again this soon: within `WRITE_FIRST_MS`
 * of the refusal, while the budget still keeps the next request it frees for that write.
 */
export const UNKNOCKED_RETRY_MS = 3_000;
const KNOCK_SLOT_OPEN_MS = 20_000;
/** How long a hub missing from the beacon still counts as one for the edges already up. */
const HUB_GRACE_MS = 3 * 60_000;
/**
 * A member's look past its hubs (`tipCheck`): the beacon's head names a newer epoch than mine for this long, or readings
 * of the beacon this far apart left my hub out while listing another (`HUB_MISSING_MS`, kept that long). A hub the
 * admin removed whose app does not take that in keeps my edge up and lists itself: heard only from it, I stayed on the
 * epoch before, and what I wrote went to it alone (bug hunt, 2026-11-02). Then another hub is asked too, for a while,
 * and not again before `TIP_CHECK_EVERY_MS`.
 */
const TIP_AHEAD_MS = 45_000;
const HUB_MISSING_MS = 20_000;
const HUB_MISSING_KEPT_MS = 3 * 60_000;
const TIP_CHECK_MS = 2 * 60_000;
const TIP_CHECK_UP_MS = 20_000;
const TIP_CHECK_EVERY_MS = 5 * 60_000;
/**
 * A member cut off by a hub that left waits this long for the hub that takes it in its place before it may step up as
 * a hub itself: long enough for that hub's lobby reading (every 6 s once a hub left) and an edge, short enough that a
 * group that needs one more hub gets it.
 */
const CUT_OFF_STEP_UP_MS = 15_000;
/**
 * Members that lost their hub step in for it (`stepsIn`) this long after, one turn this long each, one of them for each
 * `STEP_IN_LOAD` members it carried: about what a new hub's relays' budget brings up in its first minute. One for every
 * 10 or 12 left the new hubs too slow (worst 175 s against 137, 36 members, 2026-11-13); one for every 6, no faster.
 */
const STEP_IN_MS = 60_000;
const STEP_IN_TURN_MS = 3_000;
const STEP_IN_LOAD = 8;
/** A lobby request this recent is from a member still looking fast for my side of the edge: mine opens expecting it. */
const LOBBY_EXPECT_MS = 30_000;
/**
 * A member whose edge was down `memberGoneMs` is dropped by its hub, and its edge closed: its app closed, and is often
 * opened again within minutes, when it dials an edge my side no longer has and asks in my lobby. So my lobby is read at
 * the busy pace this long after, as a 1:1 chat watches a contact that went away (`WATCH_PEER_MS`). Read every half minute,
 * a web member back two minutes after it closed got the lines written meanwhile 30-45 s after it opened, while a 1:1
 * text from the same bot came in seconds (bug hunt 1013-2254, 2026-10-14).
 */
const MEMBER_BACK_MS = WATCH_PEER_MS;
/**
 * A lobby is one record every member asking a hub writes, each reading it and writing it back with its own request: two
 * members writing at once (both cut off by the same leave, in the same second) each write what they read, and the later
 * write drops the earlier request. So a member reads the lobby back this long after its write (plus up to `LOBBY_CHECK_JITTER_MS`, so
 * the members who wrote together do not read and write together again) and asks again at once if its request is gone.
 */
const LOBBY_CHECK_MS = 2_000;
const LOBBY_CHECK_JITTER_MS = 3_000;
const REFUSED_FOR_MS = 10 * 60_000;
const ENTRY_LINGER_MS = 20_000;
/**
 * A full community's door answers a knock with `group-full` (WISP 903 § A full community): the same joiner at most this
 * often while it stays full, its side of the entry session closed `FULL_LINGER_MS` after. The joiner shows it is full
 * for `FULL_SAID_MS` after the last one (one answer missed included), then waits as before.
 */
const FULL_TELL_MS = 5 * 60_000;
const FULL_LINGER_MS = 5_000;
const FULL_SAID_MS = 2 * FULL_TELL_MS + 60_000;
/**
 * Whether this device can let in no one new now (WISP 903 § Admissions while the admin is away): members signed
 * `COMMUNITY_LIMITS.memberAdmissions` admissions in a row, counted as the session's `commit` counts them. Its hub
 * answered every knock all the same: an entry session, an invite, the joiner told it was in "in a moment", and then
 * the accept refused, every turn of the door for as long as the admin was away.
 */
function admissionsHeld(s: CommunitySession): boolean {
  return !s.isAdmin && membersAtBound(s);
}
function membersAtBound(s: CommunitySession): boolean {
  const chain = s.state.chain;
  return memberAdmissions(s.admin, (function* () { for (let i = chain.length - 1; i >= 0; i--) yield chain[i]; })(), s.state.checkpoint?.e) >= COMMUNITY_LIMITS.memberAdmissions;
}
/**
 * Whether the admin's app is wanted at the door: the members signed all the admissions in a row they may, and only the
 * admin lets the next person in. Only hubs answer knocks, and an admin's app that is no hub (the role was handed to
 * it, or it stepped down when idle) let nobody in while it was open: whoever opened the link waited for good, nobody
 * told (bug hunt, 2026-11-12: the role handed to a member at 40 members, then 50 opening the link: 32 let in, 18
 * knocking 20 minutes later). It is one more hub until it lets someone in, which opens the members' door again.
 */
function adminAtDoor(s: CommunitySession): boolean {
  return s.isAdmin && s.adminWork && !!s.entryKey && !!s.state.entry.seedB64 && membersAtBound(s);
}
const RELAYED_KEPT = 4096;
/** Heads members said they were at, kept per community (`Live.syncHeads`). */
const SYNC_HEADS_KEPT = 16;
/**
 * Someone the chain took out while its app was closed comes back believing it is a member: it asks in a hub's lobby,
 * or lists itself as a hub. A hub then keeps an edge to it for a moment, only to hand it the commit that took it out
 * (`farewell`): at most `FAREWELL_EDGES` at a time, each awaited `FAREWELL_WAIT_MS` and closed `FAREWELL_LINGER_MS`
 * after the commit went; the same key is not waited for again for a while (longer once it was told).
 */
const FAREWELL_EDGES = 4;
const FAREWELL_WAIT_MS = 2 * 60_000;
const FAREWELL_LINGER_MS = 10_000;
const FAREWELL_RETRY_MS = 60_000;
const FAREWELL_TOLD_MS = 10 * 60_000;
const FAREWELL_SAY_MS = 10_000;
/**
 * A key asking in my lobby that no commit I hold names may be a member let in by a commit I have not heard yet: a hub
 * keeps an edge to it for a moment, on which it says where it is and takes commits (`wantAhead`). At most `AHEAD_EDGES`
 * at a time, each awaited `AHEAD_WAIT_MS` and closed `AHEAD_LINGER_MS` after it came up unless a commit named the key
 * by then; the same key is not waited for again for a while (longer once its edge was up).
 */
const AHEAD_EDGES = 4;
const AHEAD_WAIT_MS = 2 * 60_000;
const AHEAD_LINGER_MS = 20_000;
const AHEAD_RETRY_MS = 60_000;
const AHEAD_HEARD_MS = 10 * 60_000;
/**
 * A key asking from before the commit that took it out was there and was sent that commit: not waited for. The two
 * times are two devices' clocks (the asker's, the commit's signer's), so "before" allows this much between them:
 * a returning member whose clock runs behind the admin's is told all the same.
 */
const FAREWELL_SKEW_MS = 5 * 60_000;
/** Two readings of the beacon no further apart than this say when an entry that moved between them was written (`HubClocks`). */
const HUB_CLOCK_READ_GAP_MS = 45_000;
/** A member that opens the group's link again knocks to check it is still in, this long at most (`joinByLink`). */
const CHECK_MS = 3 * 60_000;
/** How long a community I left follows its chain (`leftBehind`): a hand-over that crossed my leave reaches me within it. */
const LEFT_FOLLOW_MS = 10 * 60_000;
/**
 * While no commit took me out of a community I left, my leave is said again this often on the edges up (`leftMoved`):
 * the one frame Leave sent can be lost on the wire (a phone's network changing while its data channel still looks
 * ready), and nobody else asks for it. A hub that holds it already drops the copy.
 */
const LEAVE_AGAIN_MS = 30_000;
/**
 * The safety-net sync on an edge that stays up and quiet goes after these waits, one step further each time (WISP 903
 * § Messages and catch-up): an idle member sent its hub a full `group-sync` every 30 s, whose `have` grows with the
 * members who wrote (163 MB an idle hour at 96 members). Back to the first on anything new that edge carries, its
 * reopening, a secret or epoch waited for, or the app back after a while away.
 */
const QUIET_SYNC_MS = [30_000, 60_000, 120_000, 300_000];
/**
 * How long ago something last went at `at` (a leave said, a look, a farewell). One later than `now` went before the
 * device clock was set back (an automatic time correction, a wrong date put right): long ago. Read as "not yet", what
 * waits on it stayed shut for as long as the clock went back.
 */
const sinceLast = (at: number, now: number): number => at <= now ? now - at : Infinity;
/**
 * A role that reached my leave goes on this long after: the leave its giver said right after its `role` commit (an
 * admin's leave does) is heard first, so the role does not go back to a leaver.
 */
const LEFT_HAND_ON_MS = 1_000;
/**
 * Still in the roster this long after my leave (a hub keeps my request while the chain names me the admin, or its
 * commit to me was lost), a community I left asks my edges what moved its chain, as a member catches up.
 */
const LEFT_ASK_MS = 10_000;
/**
 * Opened again through the link while a community I left still follows its chain, and the chain has not made me the
 * admin this long after my leave (or my hand-on): no role is on its way to me any more, so the following stops and the
 * knock goes. Waited for to the end, a member whose admission lost unseen (nothing takes it out of its own roster) was
 * kept out the whole ten minutes.
 */
const LEFT_REJOIN_WAIT_MS = 60_000;
const MESSAGE_LINK = (groupId: string) => `group:${groupId}`;
/** The newest hand-over in a chain. */
const lastRole = (chain: readonly { k: string; by: string; s?: string }[]) => { for (let i = chain.length - 1; i >= 0; i--) if (chain[i].k === "role") return chain[i]; return undefined; };

/**
 * A member key for a joiner whose entry session the member's side dials. Of a paired session's two
 * ends only the lower key dials, and only once it has seen the other; the member's side opens when it
 * sees the knock, and the joiner has been there since it knocked, so the member's side can dial at
 * once: two trips through Pkarr instead of three (offer, answer), which on public relays is seconds.
 * The session's keys derive from both ends' keys (`entryParams`), so the joiner draws keys (two on
 * average) until its end is the higher one.
 */
export function dialedKey(link: GroupEntryLink): string {
  for (let i = 0; ; i++) {
    const me = createIdentity(), params = entryParams(link, me.seed, me.pubKeyZ32, link.host);
    if (identityFromSeedB64(params.seedB64).pubKeyZ32 > params.peerPubKeyZ32 || i >= 32) return me.seedB64;
  }
}

/** Per group, in memory: the topology as this device sees and plays it. */
interface Live {
  session: CommunitySession;
  hub: boolean;
  hubSince: number;
  /** The beacon's hubs, each entry in this app's time (`HubClocks.inMyTime`). */
  beacon: Hub[];
  /** Each hub's clock as its entry showed it. */
  hubClocks: HubClocks;
  /** The newest message frame the beacon names (WISP 903 § Head), as last read or written. */
  head: CommunityHead | null;
  lastBeaconRead: number;
  /** When the beacon was last read or written for good (`lastBeaconRead` also counts a reading that failed). */
  beaconAt: number;
  /**
   * The beacon was read at least once in this run (always, in a group of one: nobody else can be a hub). Until then
   * nothing says who the hubs are, which is not the same as there being none. And when a read last failed.
   */
  beaconKnown: boolean;
  beaconFailedAt: number;
  beaconAskedAt?: number;
  lastBeaconWrite: number;
  lastBeaconTry: number;
  hubCandidateAt: number;
  /** As a hub: members I keep edges with → when their edge was last up (or they asked). */
  members: Map<string, number>;
  emptySince: number;
  lastLobbyPoll: number;
  /** As a hub: my last read of my lobby was held back by the relays' budget until then, and goes again then (`pollLobby`). */
  lobbyHeldUntil?: number;
  /** As a member: the hubs I want, and when I last wrote in each one's lobby. */
  myHubs: string[];
  /**
   * As a member: another hub asked too, to hear what mine may not pass on (`TIP_AHEAD_MS`): which, since when, its edge
   * up since; when the last such look ended; since when the head is ahead of me; the readings that left my hub out.
   */
  tipCheck?: { key: string; since: number; upAt?: number };
  tipCheckedAt?: number;
  aheadSince?: number;
  hubMissing?: number[];
  lobbyWrites: Map<string, number>;
  /** As a member: the lobby requests to read back (`LOBBY_CHECK_MS`): hub → when, and the time my request said. */
  lobbyChecks?: Map<string, { at: number; ts: number }>;
  lastKnockPoll: number;
  /** Joiners with an entry session open: key → since; knocks first seen: key → when, and with which hubs at the door. */
  pendingEntries: Map<string, number>;
  /** Their invites: key → when sent (`entryReady`), until the accept came; and the accepts being answered. */
  invitedAt?: Map<string, number>;
  accepting?: Set<string>;
  /** Knocks whose entry session never came up, given up: key → each time (`UNANSWERED_TELL`); and whether the admin is told. */
  unanswered?: Map<string, number[]>;
  unansweredTold?: boolean;
  /** Joiners told the community is full (`group-full`), and when. */
  fullTold: Map<string, number>;
  /** The entry key those entry sessions were opened through: a link replaced since reaches nobody, and they go with it. */
  doorKey?: string;
  knocksSeen: Map<string, { first: number; doors: string; changed?: boolean }>;
  /** Knock records: every one read at once next time (`knocksScanned` false); the last of the others read, and when; the bell full until. */
  knocksScanned: boolean;
  knockCursor: number;
  lastShardPoll: number;
  crowdUntil: number;
  /** The hubs at the door when I last looked, and the link shown until (the door reads faster meanwhile). */
  doors: string;
  warmUntil: number;
  /** My lobby is polled fast until then. */
  lobbyBusyUntil: number;
  /** As a hub: my lobby is polled fast until then too, for a member I dropped that is likely coming back (`MEMBER_BACK_MS`). */
  memberBackUntil?: number;
  /**
   * Started again with edges of my last run that are not up (their apps were closed too): until then those apps may come
   * back, as hubs or members, and I look for them fast (my lobby, the beacon, our edge). Set from the first reading of the
   * beacon, never for one whose entry moved since (its app runs).
   */
  restartedUntil?: number;
  /** Members whose edge is due any moment (we just met over the admission): opened expecting them, and since when it is awaited. */
  expect: Set<string>;
  awaited: Map<string, number>;
  /** As a newcomer: when I was let in; as a door: when I last let someone in. */
  joinedAt: number;
  admittedAt: number;
  lastRearm: number;
  /** As a member: when I started waiting for each hub, and hubs that did not take me (until when). */
  hubWaits: Map<string, number>;
  hubsAvoided: Map<string, number>;
  /** Hubs whose edge has been up: when it drops, the hub is gone. */
  hubsUp: Set<string>;
  /** As a hub: the other hubs whose edge to me is up (when one drops, its members are about to ask in my lobby). */
  hubPeersUp?: Set<string>;
  /** As a hub: the other hubs whose edge to me dropped, and when (`hubDead`). */
  hubPeersDown?: Map<string, number>;
  /** As a hub stepping down: when I took myself out of the beacon (0: not stepping down), and not before when the next try. */
  leaving: number;
  stepDownAt: number;
  /** Hubs taken in place of one that left: all its members ask them at once, so each gets the longer wait. */
  replacing?: Set<string>;
  /** As a member cut off by a hub that left: since when (it does not step up as a hub for `CUT_OFF_STEP_UP_MS`). */
  cutOffSince?: number;
  /** As a member: the hub whose edge was up that I gave up on (killed, or closed for good), when, and the load its entry said (`stepsIn`). */
  lostHub?: { key: string; at: number; load: number };
  /** Entry sessions kept open a little after the welcome went: link id → until. */
  lingering: Map<string, number>;
  lastRoster: Roster;
  /** Members whose admission went with a branch that lost a fork, its "joined" line said: not said again when let in again. */
  forkDropped: Set<string>;
  lastStatus: string;
  relayed: Set<string>;
  lastTick?: number;
  /**
   * Back after a while away (the app was asleep or off the network, not restarted): my last tick before (`since`) and
   * the first after (`at`). The door stays shut until I caught up with a member (see `doorHeld`).
   */
  back?: { since: number; at: number };
  /** The heads members said they were at lately (`group-sync`): head → when it came. */
  syncHeads?: Map<string, number>;
  forceHub?: boolean;
  lastCatchUp?: number;
  /** The safety-net sync on each edge (link id): when it last went, and how far it backed off (`QUIET_SYNC_MS`). */
  quietSyncs?: Map<string, { at: number; step: number }>;
  /** Hubs as last seen in the beacon: an edge to one stays while it is up, even if a reading of the beacon missed it. */
  seenHubs: Map<string, number>;
  /**
   * The edges this app had when it started (its last run's), and since when (0: until the first tick): they stay open
   * `RESTORED_EDGE_MS`, as their other ends are likely watching for this app to come back.
   */
  restored: Map<string, number>;
  /** The restored edges to members were cut down to `RESTORED_MEMBER_EDGES`, at the first reading of the beacon. */
  restoredTrimmed?: boolean;
  /**
   * The keys of `restored` as the app started, for the restart window (`restartedUntil`), each with its beacon entry's
   * time at the first reading (0 before it): a reading held back a minute finds `restored` emptied by then
   * (`RESTORED_EDGE_MS`). One stays until its entry moves (its app runs), goes stale or its edge is up.
   */
  restartKeys?: Map<string, number>;
  /** As a hub: keys the chain took out that I keep an edge to until they are told (since when, told when); keys not waited for until; and when each was last told. */
  farewells: Map<string, { since: number; told?: number }>;
  farewellQuiet: Map<string, number>;
  farewellSaid: Map<string, number>;
  /** As a hub: keys no commit I hold names that I keep an edge to for a moment (since when, up since when); keys not waited for until. */
  ahead: Map<string, { since: number; up?: number }>;
  aheadQuiet: Map<string, number>;
  /** The admin whose leave request I hold, and since when: its edge stays (`reconcile`). */
  adminLeft?: { key: string; since: number };
  hubsMemo?: { beacon: Hub[]; top: object; leaves: object; hubs: Hub[] };
  /**
   * The epoch of my last `link` commit (a new link, or none), as the admin: until an edge takes it, every member still
   * lets people in with the link it replaced (`linkTaken`, `linksUntaken`).
   */
  linkSaid?: number;
}

/** What `FramesTaken` counts for my `link` commit at epoch `e`. */
const linkCommitKey = (e: number) => `link-commit:${e}`;

export class Communities {
  private readonly stored = new Map<string, StoredGroup>();
  private readonly live = new Map<string, Live>();
  private readonly lastMessageAt = new Map<string, number>();
  /** The latest message from another member, per group: what makes it unread in the list. */
  private readonly lastPeerMessageAt = new Map<string, number>();
  private readonly lastMentionAt = new Map<string, number>();
  /** The maps above, what moved them last (`markCame`, `unmark`), and the "@"s the mark goes back to. */
  private readonly marks: GroupMarks = { lastMessageAt: this.lastMessageAt, lastPeerMessageAt: this.lastPeerMessageAt, lastMentionAt: this.lastMentionAt, by: new Map(), mentions: new Map() };
  private readonly refused = new Map<string, number>();
  private readonly lastKnock = new Map<string, number>();
  /** Joiners: groups whose knock is out (published), and the knock record it is in. */
  private readonly knocked = new Set<string>();
  private readonly knockAt = new Map<string, number>();
  /** Joiners: how many others had a knock still being refreshed in the record I last read (they wait with me). */
  private readonly knockingWith = new Map<string, number>();
  /** Joiners: the last `group-full` a member's app answered with, and when. */
  private readonly toldFull = new Map<string, { n: number; max: number; at: number }>();
  /** Since when this run knocks with nobody answering (`JOIN_GIVE_UP_MS`), and the joins it gave up (`Groups.giveUpJoin`). */
  private readonly knockingSince = new Map<string, number>();
  private readonly gaveUp = new Set<string>();
  /**
   * Communities I left, gone from here but for their session and edges, which follow the chain a while
   * (`LEFT_FOLLOW_MS`): the leave I said, whose leaves I heard since, and when a role that reached me goes on. Kept in
   * the store too (`StoredLeftCommunity`): `resumed`, one this run took up from there after the app started again.
   */
  private readonly leftBehind = new Map<string, { session: CommunitySession; frame: CommunityLeaveFrame; since: number; heard: Set<string>; handOnAt?: number; askedAt?: number; saidAt: number; resumed?: boolean }>();
  /** Joiners: the knock record a knock read whose write the relays refused, and when it was read (`knock`). */
  private readonly knockRead = new Map<string, { n: number; knocks: Knock[]; at: number }>();
  /** My frames an edge took, and which of them carry an edit (`frame id → editKey`). */
  private readonly frames = new FramesTaken((groupId, key) => this.frameTaken?.(groupId, key));
  /** Told of each of my frames an edge took (`Groups.frameTaken`). */
  frameTaken?: (groupId: string, key: string) => void;
  /** Told of the frame each edit of mine went in (`Groups.editCarried`). */
  editCarried?: (groupId: string, frame: string, key: string) => void;
  private readonly carriers = new Map<string, string>();
  /** The lines of each history among the messages of their moment (`GroupLineOrder`). */
  private readonly lineOrder: GroupLineOrder;

  constructor(private readonly host: GroupsHost, private readonly store: GroupStore, private readonly timings: CommunityTimings = COMMUNITY_TIMINGS, private readonly random: () => number = Math.random) {
    // Rows placed again: the "@"s `MentionsBack` keeps may no longer go newest first.
    this.lineOrder = new GroupLineOrder({
      placeAgain: host.placeAgain && (async (linkId, ids) => {
        try { await host.placeAgain!(linkId, ids); } finally { forgetMentions(this.marks, linkId.slice(MESSAGE_LINK("").length)); }
      }),
    });
  }

  /** Application frames and pair payloads handed to the engine, one after the other per group. */
  private readonly deliveries = new Map<string, Promise<void>>();
  private deliver(groupId: string, task: () => Promise<void> | void): void {
    const next = (this.deliveries.get(groupId) ?? Promise.resolve()).then(task).catch(() => {});
    this.deliveries.set(groupId, next);
    void next.then(() => { if (this.deliveries.get(groupId) === next) this.deliveries.delete(groupId); });
  }
  /** A call's frames on their way (`callGroup`): sent outside the queue of what was received. */
  private readonly callSends = new Set<Promise<void>>();
  /** Turns of `tick` that outlasted their tick (`tickGroups`), per group, and when each group's last turn started. */
  private readonly turns = new Map<string, Promise<void>>();
  private readonly turnedAt = new Map<string, number>();
  /** Resolves once what was received so far has been handed on, a call's frames sent, and the turns of `tick` ended (tests). */
  async idle(): Promise<void> { await Promise.all([...this.deliveries.values(), ...this.callSends, ...this.turns.values()]); }
  /** Writes what the sessions still have to save (each saves within a second what it receives): the app is stopping. */
  async flush(): Promise<void> { await Promise.allSettled([...this.live.values()].map(live => live.session.flush())); }

  /** The clock: the last tick's time (the engine ticks every second), so every decision reads one clock. */
  private time = 0;
  /**
   * The communities this app is in, and those it is a hub of, as of the last tick: their idle looks share one
   * community's pace (`beaconEvery`, `knockRecordsToRead`). Each community a hub held cost it about 10 requests a minute
   * on each relay with nobody coming in: 4 of them on one relay, or 8 on two, spent the relays' budget on those looks,
   * and the edges of some of them stayed down 10 minutes and more (CLI daemons, 2026-10-13).
   */
  private sharing = { groups: 1, hubs: 1 };
  private now(): number { return this.time || Date.now(); }
  /** `Date.now()` at the last tick. */
  private tickedAt = 0;
  /**
   * When a message of mine is dated: the clock, moved on by the time passed since the last tick. Dated by the tick
   * alone, an answer sent within a second of a member's message (a tick runs late too) was older than its place: it
   * went above the message it answered in my own history, and above my own "You joined" (bug hunt, 2026-11-01).
   */
  private sendTime(): number { return this.time ? this.time + Math.max(0, Date.now() - this.tickedAt) : Date.now(); }

  /** Files and voice messages (WISP 503), the desk `Groups` keeps for every group. */
  files?: GroupFileDesk;
  /** Calls without a call node (WISP 603), the board `Groups` keeps for every group. */
  calls?: GroupMeshCalls;

  /** A community I left is still this engine's while it follows its chain (`leftBehind`): its edges' frames come here. */
  has(groupId: string): boolean { return this.stored.has(groupId) || this.leftBehind.has(groupId); }
  ids(): string[] { return [...this.stored.keys()]; }
  session(groupId: string): CommunitySession | undefined { return this.live.get(groupId)?.session; }
  /** Me in a community I am a member of, for its files: who is in it, and who could read one of its messages. */
  fileMembership(groupId: string): GroupFileMembership | undefined {
    const session = this.live.get(groupId)?.session;
    if (!session?.isMember) return undefined;
    return { me: session.myKey, community: true, inRoster: key => rosterHas(session.roster, key), couldRead: (key, messageId) => session.couldRead(key, messageId) };
  }
  /** Me in a community I am a member of, for its call (WISP 602): my member key, its seed, the admin's metadata, whether I am the admin, and how many keys its roster has. */
  callMember(groupId: string): { key: string; seedB64: string; meta?: GroupMeta; isAdmin: boolean; members: number } | undefined {
    const session = this.live.get(groupId)?.session;
    return session?.isMember ? { key: session.myKey, seedB64: session.state.seedB64, meta: session.state.meta, isAdmin: session.isAdmin, members: session.roster.length } : undefined;
  }
  /**
   * Me in a community whose admin named no call node, for a call without one (WISP 603): its frames go through the
   * group, live. Undefined for a community whose calls go through a node (WISP 602), or one I am not a member of.
   */
  callGroup(groupId: string): CallGroup | undefined {
    const session = this.live.get(groupId)?.session;
    return session?.isMember && !session.call?.sfu ? communityCallGroup(session, frame => {
      const sent = this.sendApp(groupId, frame);
      const done = sent.catch(() => {}).finally(() => this.callSends.delete(done));
      this.callSends.add(done);
      return sent;
    }) : undefined;
  }
  /** Is this device a hub of the group? (tests and the load harness) */
  isHub(groupId: string): boolean { const live = this.live.get(groupId); return !!live?.hub && live.session.status === "active"; }

  /** `newestOnly`: a run that starts no group reads each history's newest message alone (`Groups.load`). */
  async load(groups: StoredGroup[], newestOnly = false): Promise<void> {
    // The counters fleeting frames saved alone since each record was written whole (`saveSeq`).
    const counters = await this.store.getCommunitySeqs?.().catch(() => undefined);
    for (const group of groups) {
      this.stored.set(group.id, group);
      if (group.community) communitySeqAtLoad(group.community, counters?.get(group.id));
      if (newestOnly) {
        if (group.community) this.attach(group.community);
        await loadNewest(this.marks, this.store, group.id);
      } else if (this.store.getFramedMessages && this.store.getMessageSummary && this.store.getMessagePage) {
        const link = MESSAGE_LINK(group.id);
        const [framed, summary, recent] = await Promise.all([
          this.store.getFramedMessages(link),
          this.store.getMessageSummary(link, { scanLimit: GROUP_SUMMARY_SCAN }),
          this.store.getMessagePage(link, { limit: GROUP_BOOT_WINDOW }),
        ]);
        if (group.community) this.attach(group.community, framed.map(m => ({ id: m.id, frame: m.frame as CommunityMessageFrame })));
        const resolvedSummary = await resolveSummaryMarks(this.store, link, group, summary);
        loadMarksFromSummary(this.marks, group, resolvedSummary);
        await this.host.loaded?.(group.id, recent.messages, recent.more);
      } else {
        // Messages only, as while the app runs: a membership line or a payment's note moves neither the list nor unread.
        const history = await this.store.getMessages(MESSAGE_LINK(group.id));
        // The session hands on from the frames its messages' rows hold (`StoredMessage.frame`) too, not from its record alone.
        if (group.community) this.attach(group.community, history.flatMap(m => m.frame ? [{ id: m.id, frame: m.frame as CommunityMessageFrame }] : []));
        loadMarks(this.marks, group, history);
        await this.host.loaded?.(group.id, history);
      }
      // Admissions in flight did not survive the restart; a joiner keeps its side.
      for (const [, linkId] of this.host.entries(group.id)) if (group.joining?.linkId !== linkId) await this.host.closeEdge(linkId);
      // The edges of the last run stay a while, whatever the topology wants at first (see `reconcile`).
      const live = this.live.get(group.id);
      if (live) { for (const key of this.host.edges(group.id).keys()) live.restored.set(key, 0); live.restartKeys = new Map([...live.restored.keys()].map(key => [key, 0])); }
    }
    // A kept row that can't be read (sealed under a key this run lacks) is not followed again; the groups still load.
    for (const left of await this.store.getGroupsLeft?.().catch(() => []) ?? []) await this.resumeLeft(left).catch(() => {});
  }

  /**
   * A community I left whose chain the app followed when it stopped (`leftBehind`): followed again for what is left of
   * `LEFT_FOLLOW_MS`, over the edges of the last run, so a role that crossed my leave still goes on (`handOn`). In
   * memory only, it went with a restart, and the group kept a departed admin for good.
   */
  private async resumeLeft(left: StoredLeftCommunity): Promise<void> {
    if (this.live.has(left.id) || Date.now() - left.since > LEFT_FOLLOW_MS || left.community?.status !== "left") { await this.store.deleteGroupLeft?.(left.id); return; }
    const session = this.newSession(left.community);
    const secret = left.kept ? left.community.secrets[left.kept] : undefined;
    await session.resumeFollowing(left.kept && secret ? { h: left.kept, s: secret } : undefined);
    this.leftBehind.set(left.id, { session, frame: left.frame, since: left.since, heard: new Set(left.heard), saidAt: 0, resumed: true });
  }

  /** What the app keeps of a community it follows after I left it (`StoredLeftCommunity`), as it is now. */
  private async saveLeft(groupId: string): Promise<void> {
    const left = this.leftBehind.get(groupId), kept = left?.session.leftKept;
    if (!left || !this.store.putGroupLeft) return;
    const community = structuredClone(left.session.state);
    if (kept) community.secrets[kept.h] = kept.s;
    await this.store.putGroupLeft({ id: groupId, community, frame: left.frame, since: left.since, heard: [...left.heard], ...(kept && { kept: kept.h }) });
  }

  /** A community as kept here, to change in place and save (`Groups.setPin`). */
  record(groupId: string): StoredGroup | undefined { return this.stored.get(groupId); }

  /** Whether `unmark` has something to do for this message (`marksMoved`). */
  movedMarks(groupId: string, messageId: string): boolean { return marksMoved(this.marks, groupId, messageId); }

  /** A message deleted for everyone left this device: the marks it set go back (`unmark` in groups.ts); `mentionOnly`, its "@" alone. */
  async unmark(groupId: string, removed: StoredMessage, mentionOnly = false): Promise<void> {
    const group = this.stored.get(groupId);
    if (await unmark(this.marks, group, groupId, this.store, removed, mentionOnly) && group) await this.store.putGroup(group);
  }

  /** Updates list marks at arrival time (`came`) and persists `group.came` when a community message arrives over `companion-sync/1`. */
  async noteSyncedMessage(groupId: string, message: StoredMessage, previous?: StoredMessage): Promise<void> {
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
    if (!this.stored.has(groupId)) return undefined;
    const by = this.marks.by.get(groupId);
    return by?.peer ?? by?.last;
  }

  views(): GroupView[] {
    return [...this.stored.values()].flatMap(group => this.viewOf(group));
  }

  /** One community's view, as `views()` makes it, without building the others' (`Groups.view`). */
  view(groupId: string): GroupView | undefined {
    const group = this.stored.get(groupId);
    return group && this.viewOf(group)[0];
  }

  private viewOf(group: StoredGroup): GroupView[] {
    const live = this.live.get(group.id);
    const base = { id: group.id, profile: "community" as const, createdAt: group.createdAt, lastMessageAt: this.lastMessageAt.get(group.id) ?? 0, ...peerMessageAt(this.lastPeerMessageAt, group.id), ...mentionAt(this.lastMentionAt, group.id), invited: [], memberLinks: {} };
    const invitation = this.knocking(group, live) ? { linkId: group.joining!.linkId, contact: "", admin: group.joining!.inviter, members: 0, accepted: true, viaLink: true, stage: this.joinStage(group), since: group.joining!.since,
      ...(!group.joining!.inviter && this.fullSaid(group.id) && { full: this.fullSaid(group.id) }),
      ...(this.knockingWith.get(group.id) ? { waiting: this.knockingWith.get(group.id) } : {}), ...(this.gaveUp.has(group.id) && { unanswered: true }),
      ...(group.joining!.inviter && group.joining!.invitedAt && { admittedAt: group.joining!.invitedAt }) } : undefined;
    // Removed, and knocking to get back in: still the group kept here (who was in it, its history), the knock beside it.
    if (invitation && !this.keptWhileKnocking(live)) return [{ ...base, name: groupName(group.joining!.name) ?? live?.session.name ?? "", isAdmin: false, members: [], canSend: false, invitation }];
    if (!live) return [];
    const s = live.session, edges = this.host.edges(group.id);
    const ready = (key: string) => { const id = edges.get(key); return !!id && this.host.linkReady(id, 2); };
    const hubs = freshHubs(this.hubs(live), this.now()).map(h => h.key);
    // A name outlives its member's place in the roster, as in a private group: what someone who left wrote is still theirs.
    const roster = s.roster, inRoster = new Set(roster.map(([key]) => key));
    const former = Object.entries(s.state.nicks).filter(([key]) => !inRoster.has(key));
    // Who is in its call without a node (WISP 603), while its admin names none.
    const p2pCall = !s.call?.sfu ? this.calls?.view({ id: group.id, active: s.isMember }) : undefined;
    // Whose signed leave I hold, until a commit takes them out: the admin role is not handed to them (`transferAdmin`).
    const leaving = new Set(s.state.pendingLeaves.map(r => r.s));
    return [{ ...base, name: s.name, ...(former.length ? { formerNames: Object.fromEntries(former) } : {}), status: s.status, statusReason: s.state.statusReason, epoch: s.epoch, myKey: s.myKey, isAdmin: s.isAdmin,
      ...(group.myKeySince ? { myKeySince: group.myKeySince } : {}),
      ...(s.isMember && s.entryKey ? { entryLink: encodeCommunityLink({ g: s.id, host: s.entryKey }) } : {}),
      canSend: s.canSend, ...(s.picture ? { picture: s.picture } : {}), ...(invitation ? { invitation } : {}), ...(s.call ? { call: s.call } : {}), ...(p2pCall ? { p2pCall } : {}),
      // Not an edge to one whose leave I hold, which its app keeps a while after it left (`leftBehind`): it carries nothing.
      community: { hub: live.hub, hubs: hubs.length, connected: [...edges.keys()].filter(key => ready(key) && !this.gone(live, key)).length, ...(s.isAdmin && live.unansweredTold && { unansweredKnocks: live.unanswered!.size }) },
      members: roster.map(([key, role]) => ({ key, role, me: key === s.myKey,
        nick: key === s.myKey ? undefined : (edges.get(key) && this.host.edgeNick(edges.get(key)!)) || s.state.nicks[key],
        online: key === s.myKey || (ready(key) && !this.gone(live, key)), ...(leaving.has(key) ? { leaving: true as const } : {}), missing: s.missing(key) })) }];
  }

  messages(groupId: string): Promise<StoredMessage[]> { return this.store.getMessages(MESSAGE_LINK(groupId)); }

  /** How far a join through the link got, as the joiner's app knows it. */
  private joinStage(group: StoredGroup): GroupJoinStage {
    const joining = group.joining!;
    if (joining.replaced) return "replaced";
    if (joining.inviter) return "admitted";
    if (this.fullSaid(group.id)) return "full";
    if (this.host.linkReady(joining.linkId, 2) || this.host.linkSeen?.(joining.linkId)) return "answered";
    return this.knocked.has(group.id) ? "knocked" : "knocking";
  }

  /** A member's app said lately that the community is full (`group-full`): how full, as it said. */
  private fullSaid(groupId: string): { n: number; max: number } | undefined {
    const told = this.toldFull.get(groupId);
    return told && this.now() - told.at < FULL_SAID_MS ? { n: told.n, max: told.max } : undefined;
  }

  // -- what the person does --------------------------------------------------------------------

  async create(name: string): Promise<string> {
    const state = CommunitySession.create(name);
    const group: StoredGroup = { id: state.id, createdAt: state.createdAt, community: state };
    await this.store.putGroup(group);
    this.stored.set(group.id, group);
    this.attach(state);
    await this.event(group.id, "created", `Group created. ${GROUP_READ_NOTE_COMMUNITY}`, state.createdAt, 0);
    this.host.emit(undefined, group.id);
    return group.id;
  }

  /** Opens a `group2/` link: a member key, an entry session toward the link's entry key, and knocks. */
  async joinByLink(code: string): Promise<string> {
    const link = decodeCommunityLink(code);
    if (!link) throw new Error("This is not a link to a group");
    const existing = this.stored.get(link.g);
    const live = this.live.get(link.g);
    // Back through the link a moment after leaving: the left session follows on while the chain may still need it (the
    // role reached it, or may yet: `LEFT_REJOIN_WAIT_MS`), and the knock waits for it (`leftBehind`, `tick`). Dropped at once, the role went
    // with it: nobody else can hand it on. Done (out of the roster), it stops now and its edges go.
    await this.leftMoved(link.g, this.now());
    // Opened again while joining: a join nobody answered (`JOIN_GIVE_UP_MS`) knocks again.
    if (existing?.joining && existing.joining.host === link.host) { await this.knockAgain(link.g); return link.g; }
    if (live) {
      const s = live.session;
      // What this device holds may be stale (it was removed while its app was closed): never taken for the answer.
      // It knocks with its own key, and the door says which it is: still in (the welcome names an admission it
      // holds, and nothing changes), or let in again. Alone in the group, there is nobody to ask.
      // Its member key goes only to the door it knows: a link to another key is anybody's, who would learn which
      // member knocks and dial it. A member asks its own door instead (none while the link is off).
      const door = s.entryKey === link.host;
      if (s.status === "active" && s.roster.length === 1) return link.g;
      // The link opened is kept: told meanwhile that it is out, it knocks there (`tick`).
      if (s.status === "active") {
        await this.startJoining(door ? link : { g: link.g, host: s.entryKey }, s.state.seedB64, this.now(), true, door ? undefined : link.host);
        return link.g;
      }
      // Removed (or its admission lost): let in again by whoever is at the door, with the same key at the door it
      // knows, else with a fresh one, as any joiner; the history here stays.
      if (s.status === "removed" || s.status === "lost") { await this.startJoining(link, this.rejoinSeed(s, link), this.now()); return link.g; }
      // Anything else (forked): opening a link never deletes what is kept. Refused as a private group refuses it.
      throw new Error("You are out of this group and its history is still here. Delete it from this device to join with a link.");
    }
    if (existing) await this.forget(link.g);
    await this.startJoining(link, dialedKey(link), this.now());
    return link.g;
  }

  /** Knocking to get in: a joiner, or someone who was in (removed, or its admission lost) asking again. Not a member checking it still is. */
  private knocking(group: StoredGroup, live: Live | undefined): boolean {
    return !!group.joining && (!live || live.session.status !== "active");
  }

  /**
   * Someone removed keeps the group as it was here while it knocks to get back in, and when it gives up (`decline`).
   * Not a session whose admission lost a race: that knock is still its join.
   */
  private keptWhileKnocking(live: Live | undefined): boolean {
    return live?.session.status === "removed";
  }

  /** Someone out of the group knocks with the member key it had at the door it knows, else with a fresh one, as any joiner. */
  private rejoinSeed(s: CommunitySession, link: GroupEntryLink): string {
    return s.entryKey === link.host ? s.state.seedB64 : dialedKey(link);
  }

  /** The newest link this device knows of a group it knocks at: the one opened, over the door a member's check asks. */
  private knockLink(joining: NonNullable<StoredGroup["joining"]>): GroupEntryLink {
    return { g: joining.g, host: joining.opened ?? joining.host };
  }

  /**
   * A member asking the door it knows whether it still is, told meanwhile that it is out (removed while its app was
   * closed, the link replaced): no check any more but a knock, at the link that was opened, as any joiner's. Left a
   * check, it knocked for an hour at a door nobody reads, and Try again knocked there too.
   */
  private async checkTurnedKnock(group: StoredGroup, s: CommunitySession, now: number): Promise<boolean> {
    const joining = group.joining!, link = this.knockLink(joining);
    if (!link.host) { await this.endCheck(group); return false; }
    if (link.host !== joining.host) { await this.startJoining(link, this.rejoinSeed(s, link), now); return true; }
    delete joining.check;
    await this.store.putGroup(group);
    return false;
  }

  /**
   * `check`: a member, as far as this device knows, asking the door whether it still is (`joinByLink`); `opened`, the
   * entry key of the link it opened when that is not the door. While the link last known here is off (`link.host === ""`),
   * nothing is opened or asked until a hub says this device is out (`checkTurnedKnock`).
   */
  private async startJoining(link: GroupEntryLink, seedB64: string, since: number, check = false, opened?: string): Promise<void> {
    this.lastKnock.delete(link.g); this.knocked.delete(link.g); this.knockAt.delete(link.g); this.knockingWith.delete(link.g); this.knockRead.delete(link.g);
    this.knockingSince.delete(link.g); this.gaveUp.delete(link.g); this.toldFull.delete(link.g);
    const before = this.stored.get(link.g)?.joining;
    const linkId = link.host ? await this.host.openEntry(link, "guest", seedB64, link.host) : "";
    if (before?.linkId && before.linkId !== linkId) await this.host.closeEdge(before.linkId);
    const group: StoredGroup = this.stored.get(link.g) ?? { id: link.g, createdAt: since };
    group.joining = { g: link.g, host: link.host, seedB64, linkId, name: group.community?.name ?? "", inviter: "", pieces: [], since, ...(check && { check: true }), ...(check && opened && { opened }) };
    this.stored.set(link.g, group);
    await this.store.putGroup(group);
    this.host.emit(undefined, link.g);
    if (!link.host) return;
    traceJoin(link.g, "join.start");
    if (!this.leftBehind.has(link.g)) void this.knock(group, since).catch(() => {});
  }

  /** A link join nobody answered (`JOIN_GIVE_UP_MS`) knocks again, as when the link was opened: Try again. */
  async knockAgain(groupId: string, now = this.now()): Promise<void> {
    const group = this.stored.get(groupId);
    if (!group?.joining || !this.gaveUp.delete(groupId)) return;
    this.knockingSince.set(groupId, now);
    this.lastKnock.delete(groupId); this.knocked.delete(groupId); this.knockRead.delete(groupId);
    await this.reopenEntry(group.joining);
    this.host.emit(undefined, groupId);
    void this.knock(group, now).catch(() => {});
  }

  /** The link a joiner knocks at was replaced (or turned off): it is told so and stops, until it opens the current link. */
  private async linkReplaced(group: StoredGroup): Promise<void> {
    const joining = group.joining!, g = group.id;
    joining.replaced = true;
    joining.inviter = "";
    joining.pieces = [];
    if (this.knocked.has(g)) void this.unknock({ g, host: joining.host }, this.knockAt.get(g) ?? KNOCK_BELL, joining.seedB64).catch(() => {});
    this.knocked.delete(g);
    this.knockAt.delete(g);
    countWaitingJoin(this.host, g, this.now(), false);
    traceJoin(g, "join.replaced");
    await this.store.putGroup(group);
    if (joining.linkId) await this.host.closeEdge(joining.linkId);
    this.host.emit(undefined, g);
  }

  /** The joiner's side of the link's entry session, opened again where it is gone (the same key, so the same session). */
  private async reopenEntry(joining: NonNullable<StoredGroup["joining"]>): Promise<void> {
    if (!joining.host || [...this.host.entries(joining.g).values()].includes(joining.linkId)) return;
    await this.host.openEntry({ g: joining.g, host: joining.host }, "guest", joining.seedB64, joining.host);
  }

  /** The check is over (answered, or nobody was at the door): the group stays as it is here. */
  private async endCheck(group: StoredGroup): Promise<void> {
    const joining = group.joining;
    if (!joining) return;
    delete group.joining;
    this.lastKnock.delete(group.id); this.knocked.delete(group.id); this.knockAt.delete(group.id);
    this.knockingWith.delete(group.id); this.knockRead.delete(group.id);
    if (joining.linkId) await this.host.closeEdge(joining.linkId);
    await this.store.putGroup(group);
    this.host.emit(undefined, group.id);
  }

  /** Whether a message of mine could go to the group now: the refusal `send` would answer for not being in it, or null. */
  sendCheck(groupId: string): { error: string | null; refused?: boolean } {
    const live = this.live.get(groupId);
    if (!live) return { error: "You are not in this group yet", refused: true };
    // Not a member (removed, the history forked, an admission that lost): refused, not something to try again.
    if (!live.session.isMember) return { error: live.session.state.statusReason ?? "You are not in this group", refused: true };
    return { error: null };
  }

  async send(groupId: string, text: string, mentions: readonly GroupMention[] = [], reply?: WireReply, forwarded?: number, card?: StatusCard, file?: GroupFileMeta): Promise<{ error: string | null; messageId?: string; refused?: boolean }> {
    const check = this.sendCheck(groupId);
    if (check.error) return check;
    const live = this.live.get(groupId)!;
    // Dated by the engine's clock, as the commits it signs and the session's own decisions are: a frame said again once
    // its author has caught up (`CommunitySession.reseal`) goes to the members let in before it, judged by the commits'
    // times against the frame's. Dated by the wall clock, a frame read as written before admissions it came after
    // whenever the two differ (on headless engines, minutes): the members let in meanwhile never got it (2026-10-03).
    const now = this.sendTime();
    const result = card || file ? await live.session.sendText(text, this.host.myNick?.(), now, mentions, reply, forwarded, card, file) : await live.session.sendText(text, this.host.myNick?.(), now, mentions, reply, forwarded);
    return "error" in result ? { error: result.error } : { error: null, messageId: result.id };
  }

  /** An application frame to everyone in the group (WISP 903 · Group Community § Payments). */
  /** `key`: what taking the frame takes, for `taken` (a reaction's `reactionKey`). */
  async sendApp(groupId: string, frame: Record<string, unknown>, key?: string): Promise<void> {
    const live = this.live.get(groupId);
    if (!live) throw new Error("You are not in this group yet");
    const result = await live.session.sendApp(frame, this.host.myNick?.(), this.now());
    if ("error" in result) throw new Error(result.error);
    if (key) this.carry(groupId, result.id, key);
  }

  /** An edit of my message, through the group like any frame (WISP 903 · Group Community § Edits). An error when it cannot go now. */
  async sendEdit(groupId: string, edit: GroupEdit): Promise<string | null> {
    const live = this.live.get(groupId);
    if (!live) return "You are not in this group yet";
    const result = await live.session.sendEdit({ id: edit.id, v: edit.e, ts: edit.ts, text: edit.m, mentions: edit.k, ...(edit.sc && { card: edit.sc }), ...(edit.rm && { remove: true }) }, this.host.myNick?.(), this.now());
    if ("error" in result) return result.error;
    this.carry(groupId, result.id, editKey(edit.id, edit.e));
    this.editCarried?.(groupId, result.id, editKey(edit.id, edit.e));
    return null;
  }

  /** What rides in a frame of its own (an edit, a reaction): what takes that frame (now, or in a catch-up later) takes it. */
  private carry(groupId: string, id: string, key: string): void {
    this.carriers.set(id, key);
    if (this.carriers.size > 512) this.carriers.delete(this.carriers.keys().next().value!);
    for (let i = 0; i < this.frames.count(groupId, id); i++) this.frames.add(groupId, key);
  }

  /** A payload for one member only, sealed to them and carried by the group (hubs relay it, members keep it for them). */
  async sendPair(groupId: string, to: string, payload: Record<string, unknown>): Promise<void> {
    const live = this.live.get(groupId);
    if (!live) throw new Error("You are not in this group yet");
    const result = await live.session.sendPair(to, payload, this.host.myNick?.(), this.now());
    if ("error" in result) throw new Error(result.error);
  }

  /**
   * Leaves: the request goes to the hubs, which keep it and commit it (any member can), and the
   * group goes from this device at once. An admin hands the role to a member first. Something must
   * be connected to carry the request. Answers the member the role went to, when it went to one.
   */
  async leave(groupId: string): Promise<string | undefined> {
    const live = this.live.get(groupId);
    if (!live) { await this.forget(groupId); return; }
    const s = live.session;
    const staying = s.others.filter(key => !this.gone(live, key));
    if (s.status !== "active" || staying.length === 0) { await this.forget(groupId); return; }
    // Only an edge to someone still in the group carries the leave, and an admin's role on to its heir: the edge to a
    // member just removed (kept open for its farewell) or one leaving reaches nobody who stays. Counted, an admin who
    // removed the other member and left at once handed the role to a member it had no way to, which never got the
    // commit nor the removal's secret: it could not write, and nobody opening the link got in (agents#1664).
    const edges = this.readyMembers(groupId, staying);
    if (!edges.length) throw new Error("Nobody in the group is connected right now to take your leave. Try again in a moment.");
    let next: string | undefined;
    if (s.isAdmin) {
      const connected = new Set(edges.map(([key]) => key));
      next = staying.find(key => connected.has(key)) ?? staying[0];
      await s.transferAdmin(next);
    }
    // The group goes from here, but its session and edges follow the chain a while: a hand-over said at the same moment
    // as my leave makes me the admin, of a group that has gone from my app, and nobody else could hand the role on.
    const frame = await s.leave(true);
    if (frame) this.leftBehind.set(groupId, { session: s, frame, since: this.now(), heard: new Set(), saidAt: this.now() });
    await this.forget(groupId, !!frame);
    await s.followAfterLeave();
    await this.saveLeft(groupId).catch(() => {});
    return next;
  }

  /**
   * A community I left, and a frame from its edges (WISP 903 § Leaving, "A role that reaches a leave"): a member's leave
   * (the role does not go on to it), or what moves the chain. Once it takes me out, my leave is done; when it makes me
   * the admin, the role goes on at the next tick past `LEFT_HAND_ON_MS` (`handOn`).
   */
  private async afterLeave(groupId: string, from: string, raw: unknown): Promise<void> {
    const left = this.leftBehind.get(groupId), s = left?.session;
    if (!left || !s || !raw || typeof raw !== "object") return;
    const f = raw as Record<string, unknown>;
    let fresh = false;
    // A leave counts, and goes on, only signed by its member: one unsigned would steer the role to whoever sent it.
    if (f.t === "group-leave") { const by = f.s !== s.myKey && !left.heard.has(f.s as string) ? s.signedLeave(f) : undefined; if (by) { left.heard.add(by); fresh = true; } }
    else fresh = await s.handle(from, raw) && f.t === "group-commit";
    // While I am still in, what moves the chain or says a leave goes on, once, to my other edges: a member whose only
    // edge is to me (I was its hub) reaches the group through me, its hand-on of the role and its leave too.
    // Its own fields alone, as a hub hands on (`passOn`).
    if (fresh && rosterHas(s.roster, s.myKey)) { const out = s.passOn(f); for (const [key, linkId] of this.host.edges(groupId)) if (key !== from) this.sendTo(linkId, out); }
    await this.leftMoved(groupId, this.now());
    if (fresh && this.leftBehind.get(groupId) === left) await this.saveLeft(groupId).catch(() => {});
  }

  /**
   * Where the chain of a community I left stands now: out (done), or the admin (the role goes on), or neither; while I
   * am still in, my leave is said again now and then (`LEAVE_AGAIN_MS`).
   */
  private async leftMoved(groupId: string, now: number): Promise<void> {
    const left = this.leftBehind.get(groupId), s = left?.session;
    if (!left || !s) return;
    // When I left (or handed the role on) starts a state, and every window below counts from it alike. One dated after
    // now (the device clock went back since) counts from now, and is kept so: read as "just left", the following went
    // on for the whole step; read as "long ago", a knock through the link dropped it at once, the role on its way too.
    if (left.since > now) { left.since = now; await this.saveLeft(groupId).catch(() => {}); }
    const away = now - left.since;
    // Out, but the role I handed is still with a member whose leave I heard (an older hub committed my leave at once):
    // its app may reach the group only through me, so I follow on until its hand-on comes (`handedToLeaver`).
    if (!rosterHas(s.roster, s.myKey) && !this.handedToLeaver(left)) await this.dropLeftBehind(groupId);
    else if (away > LEFT_FOLLOW_MS) await this.dropLeftBehind(groupId);
    else if (!rosterHas(s.roster, s.myKey)) left.handOnAt = undefined;
    // Opened again through the link (the knock waits for this): only while the role is mine or may yet reach me.
    else if (this.stored.get(groupId)?.joining && s.admin !== s.myKey && away >= LEFT_REJOIN_WAIT_MS) await this.dropLeftBehind(groupId);
    else {
      // Where the chain stands, asked of whoever I am connected to as a member catches up: every half minute, as nobody
      // sends a commit again unasked (the one that made me the admin, lost on its way, left the group a departed admin
      // for good); every few seconds while the secret of my tip is missing (a fresh one sealed to me was lost), or while
      // what moved the chain since I left never reached me (the app started again meanwhile, or a commit to me was lost,
      // the role among them, `LEFT_ASK_MS`). Only what I still read comes back: epochs before the commit that takes me out.
      const ready = [...this.host.edges(groupId)].filter(([key, id]) => key !== s.myKey && this.host.linkReady(id, 2) && rosterHas(s.roster, key)).map(([key]) => key);
      const behind = s.admin !== s.myKey && (left.resumed || away >= LEFT_ASK_MS);
      if (sinceLast(left.askedAt ?? 0, now) >= (s.leftWaitsForSecret || behind ? 5_000 : 30_000)) {
        left.askedAt = now;
        for (const key of ready.slice(0, 3)) s.catchUp(key);
      }
      if (s.admin !== s.myKey) left.handOnAt = undefined;
      // (A wait set before the device clock went back holds one wait from now, not that plus the step.)
      else if (left.handOnAt === undefined || left.handOnAt > now + LEFT_HAND_ON_MS) left.handOnAt = now + LEFT_HAND_ON_MS;
      // Said with no edge up, the hand-on reached nobody, and nobody asks a leaver for it: it goes once one is up.
      else if (now >= left.handOnAt && ready.length) await this.handOn(groupId, now);
    }
    // Still in, and following: no commit took my leave yet, so it is said again to the members I am connected to.
    if (this.leftBehind.get(groupId) !== left || !rosterHas(s.roster, s.myKey) || sinceLast(left.saidAt, now) < LEAVE_AGAIN_MS) return;
    left.saidAt = now;
    for (const [key, linkId] of this.host.edges(groupId)) if (key !== s.myKey && rosterHas(s.roster, key) && this.host.linkReady(linkId, 2)) this.sendTo(linkId, left.frame);
  }

  /**
   * The role I handed on before I left is still with the member I gave it to, and that member's leave reached me: its
   * hand-on (`handOn`) may reach the group only through my edges, even once a hub committed my own leave (WISP 903,
   * "A role that reaches a leave": an older hub does not keep my request while the admin's waits).
   */
  private handedToLeaver(left: { session: CommunitySession; heard: Set<string> }): boolean {
    const s = left.session, admin = s.admin, role = lastRole(s.state.chain);
    return !!admin && admin !== s.myKey && role?.by === s.myKey && role.s === admin
      && (left.heard.has(admin) || s.state.pendingLeaves.some(r => r.s === admin));
  }

  /**
   * Whom a role that reached my leave goes on to: the member whose `role` commit gave it to me (`by`, whatever was
   * committed on top since), while it stays; else the first other member whose edge is up,
   * else the first in the roster. Never one whose leave I heard, nor one I handed the role to myself (an admin who left):
   * with two leavers the role would go back and forth between them.
   */
  private nextAdmin(groupId: string, left: { session: CommunitySession; heard: Set<string> }, by: string): string | undefined {
    const s = left.session, handed = new Set(s.state.chain.filter(c => c.k === "role" && c.by === s.myKey).map(c => c.s));
    const eligible = s.others.filter(key => !left.heard.has(key) && !handed.has(key));
    if (eligible.includes(by)) return by;
    const edges = this.host.edges(groupId);
    return eligible.find(key => { const id = edges.get(key); return !!id && this.host.linkReady(id, 2); }) ?? eligible[0];
  }

  /**
   * A role that reached my leave goes on (`nextAdmin`), and my leave is said again: a hub from before dropped it while
   * it named the admin, and one that came on since never had it.
   */
  private async handOn(groupId: string, now: number): Promise<void> {
    const left = this.leftBehind.get(groupId), s = left?.session;
    if (!left || !s) return;
    try { if (!(await s.handOnAfterLeave(by => this.nextAdmin(groupId, left, by), now))) return; }
    catch { return; /* admin work off here, or its turn unconfirmed: tried again at the next tick */ }
    left.handOnAt = undefined;
    left.since = now;
    left.saidAt = now;
    for (const [, linkId] of this.host.edges(groupId)) this.sendTo(linkId, left.frame);
    await this.saveLeft(groupId).catch(() => {});
  }

  /** A community I left stops following its chain: its edges close, unless I am in it again (a knock waits for this). */
  private async dropLeftBehind(groupId: string): Promise<void> {
    if (!this.leftBehind.delete(groupId)) return;
    await this.store.deleteGroupLeft?.(groupId).catch(() => {});
    if (this.live.has(groupId)) return;
    for (const linkId of this.host.edges(groupId).values()) await this.host.closeEdge(linkId);
  }

  /**
   * Delete from this device: left first, as Leave does. With nothing connected to carry the request, a member's leave
   * goes unsaid and the group goes anyway, as a private group's failed goodbye does: the others still list the device,
   * but members who never open the app again kept it here for good. An admin with members is still refused: gone with
   * the role, the group would have no admin.
   */
  async deleteHere(groupId: string): Promise<void> {
    try { await this.leave(groupId); }
    catch (error) {
      const live = this.live.get(groupId), s = live?.session;
      if (!live || !s || (s.isAdmin && s.others.some(key => !this.gone(live, key)))) throw error;
      await this.forget(groupId);
    }
  }

  successor(groupId: string): string | undefined {
    const live = this.live.get(groupId), s = live?.session;
    if (!live || !s) return undefined;
    const staying = s.others.filter(key => !this.gone(live, key));
    const edges = this.host.edges(groupId);
    return staying.find(key => { const id = edges.get(key); return !!id && this.host.linkReady(id, 2); }) ?? staying[0];
  }

  async remove(groupId: string, key: string): Promise<void> { await this.require(groupId).remove(key); }
  /**
   * Hands the role on, as a leave does only with an edge to a member to carry it (`readyMembers`): with none, the `role`
   * commit waited on this device while it already said I was no longer the admin, and every other member still took me
   * for it, so nobody could act as the admin until I was back. A refusal the admin can try again on, said as the leave's.
   */
  async makeAdmin(groupId: string, key: string): Promise<void> {
    const live = this.live.get(groupId);
    const s = this.require(groupId);
    // Only a hand-over that would go: the session's own refusals (not the admin, not a member, managing off) keep their
    // words, and nothing asks to confirm the admin's turn for a commit that could not leave. The members counted are the
    // leave's: those still staying (`gone`), as an edge to one leaving carries the commit to nobody who stays. A member
    // who has left keeps the session's own refusal (pick another member), which no edge would change.
    if (live && s.isAdmin && s.adminWork && s.others.includes(key) && !this.gone(live, key)
      && !this.readyMembers(groupId, s.others.filter(k => !this.gone(live, k))).length)
      throw new Error("Nobody in the group is connected right now to take the hand-over. Try again in a moment.");
    await s.transferAdmin(key);
  }
  async rotate(groupId: string): Promise<void> { await this.require(groupId).rotate(); }
  // Dated by the engine's clock, as the messages are (`send`): a member catching up gets the statement before the first
  // message dated after it.
  async setPicture(groupId: string, picture: string | null): Promise<void> { await this.require(groupId).setPicture(picture, this.now()); }
  async rename(groupId: string, name: string): Promise<void> { await this.require(groupId).rename(name, this.now()); }
  async setCall(groupId: string, sfu: string | null, e2ee?: boolean): Promise<void> { await this.require(groupId).setCall(sfu, e2ee, this.now()); }
  /** A new link (the old one reaches nobody), or none. */
  async replaceLink(groupId: string, off = false): Promise<string> {
    const s = this.require(groupId);
    if (!s.isAdmin) throw new Error("Only the admin can replace or turn off the group's link");
    // Off already: as for a private group, nothing changes, and no other `link` commit grows the chain every member keeps.
    if (off && !s.entryKey) return "";
    await this.closeEntries(groupId);
    const live = this.live.get(groupId);
    if (live) { live.unanswered = undefined; live.unansweredTold = false; }
    const key = await s.replaceLink(off);
    if (live) live.linkSaid = s.epoch;
    return key ? encodeCommunityLink({ g: groupId, host: key }) : "";
  }
  /**
   * How many edges took my last `link` commit (at once, or in a catch-up), or null when I made none in this run. None
   * yet: the members still let people in with the link it replaced or turned off, until one takes it.
   */
  linkTaken(groupId: string): number | null {
    const said = this.live.get(groupId)?.linkSaid;
    return said === undefined ? null : this.frames.count(groupId, linkCommitKey(said));
  }
  /** The communities whose last `link` commit of mine no edge took yet, while some other member could take it. */
  linksUntaken(): string[] {
    return [...this.live].filter(([id, live]) => live.linkSaid !== undefined && live.session.isAdmin && live.session.others.length > 0
      && this.frames.count(id, linkCommitKey(live.linkSaid)) === 0).map(([id]) => id);
  }
  /** The link was shown to be handed out: whoever gets it opens it soon, so the door looks for knocks faster a while. */
  linkShown(groupId: string): void {
    const live = this.live.get(groupId);
    if (live) live.warmUntil = this.now() + this.timings.knockWarmMs;
  }

  entryLink(groupId: string): string {
    const s = this.require(groupId);
    return s.entryKey ? encodeCommunityLink({ g: groupId, host: s.entryKey }) : "";
  }

  /**
   * A join through the link that no member answered yet, given up: listed as an invitation, it is declined as one.
   * Someone removed who knocked to get back in only stops knocking: the group and its history stay here, as a private
   * group's do for someone removed, invited again, who declines. A member trying to get back in (its session lost)
   * leaves instead, which keeps nothing.
   */
  async decline(groupId: string): Promise<void> {
    const group = this.stored.get(groupId), live = this.live.get(groupId);
    if (!group || !this.knocking(group, live)) throw new Error("No invitation to decline");
    if (this.keptWhileKnocking(live)) return this.endCheck(group);
    if (live) throw new Error("You were in this group: leave it to stop trying to get back in");
    await this.forget(groupId);
  }

  /**
   * `keepEdges`: a community I just left, whose edges follow its chain a while yet (`leftBehind`). One I left before and
   * opened the link of again keeps following too (a knock declined, say): the role may still need it.
   */
  async forget(groupId: string, keepEdges = this.leftBehind.has(groupId)): Promise<void> {
    const live = this.live.get(groupId);
    if (live?.hub) await this.publishBeacon(groupId, live, this.now(), false).catch(() => {});
    this.live.delete(groupId);
    this.stored.delete(groupId);
    dropMarks(this.marks, groupId);
    this.eventTimes.delete(groupId);
    this.knockingWith.delete(groupId);
    this.knockRead.delete(groupId);
    this.knockingSince.delete(groupId);
    this.gaveUp.delete(groupId);
    this.turnedAt.delete(groupId);
    this.lineOrder.forget(MESSAGE_LINK(groupId));
    this.calls?.forget(groupId);
    if (!keepEdges) this.leftBehind.delete(groupId);
    for (const linkId of [...(keepEdges ? [] : this.host.edges(groupId).values()), ...this.host.entries(groupId).values()]) await this.host.closeEdge(linkId);
    await this.store.deleteGroup(groupId);
    // No row is kept of a community that is gone from here: its files go now, or nothing would name them again.
    await this.files?.drop(groupId);
    this.host.historyGone?.(groupId);
    this.host.emit(undefined, groupId);
  }

  private require(groupId: string): CommunitySession {
    const s = this.live.get(groupId)?.session;
    if (!s) throw new Error("Group not found");
    return s;
  }

  /** The ready edges to the members given (those staying): only these carry a leave or a hand-over to who stays. */
  private readyMembers(groupId: string, members: string[]): [string, string][] {
    const staying = new Set(members);
    return [...this.host.edges(groupId).entries()].filter(([key, id]) => staying.has(key) && this.host.linkReady(id, 2));
  }

  // -- the topology --------------------------------------------------------------------------

  /** Everything timed: beacon, hub election, lobbies, knocks, leaves, edges. The engine calls it every second or so. */
  async tick(now = Date.now()): Promise<void> {
    this.time = now;
    this.tickedAt = Date.now();
    this.lineOrder.tick(now);
    const active = [...this.live.values()].filter(l => l.session.status === "active");
    this.sharing = { groups: Math.max(1, active.length), hubs: Math.max(1, active.filter(l => l.hub).length) };
    // My name, to the members with no edge to me: once per start and on a rename (WISP 903 § Messages, "The name record").
    for (const l of active) void l.session.sayName().catch(() => {});
    // Whether this app relays for the others is on the group's view ("your app relays for others"): a state names each
    // group where it stepped up or down in this tick, as the engine builds a group's view again only for one that does.
    const wasHub = new Map([...this.live].map(([id, l]) => [id, l.hub]));
    try { await this.tickGroups(now); } finally {
      for (const [id, l] of this.live) if (wasHub.has(id) && wasHub.get(id) !== l.hub) this.host.emit(undefined, id);
    }
    for (const [key, until] of this.refused) if (until <= now) this.refused.delete(key);
    for (const groupId of [...this.leftBehind.keys()]) await this.leftMoved(groupId, now);
  }

  /**
   * `tick`'s turn through each group: up to `TURNS_AT_ONCE` groups at a time, each group's turns one after the other.
   * One group after the other, each beacon read and write it waited on took 2.5 s once the relays' budget sent it to the
   * DHT, and a device with 200 communities took minutes a tick: a knock on any of them, and every other group timer
   * (`Groups.tick`), waited that long. The tick waits `TICK_WAIT_MS` at most: a turn still going then goes on by itself,
   * its group skipped until it ends, and the groups left get their turn at the next tick, those someone is coming into
   * (or knocking from) and those that waited longest first.
   */
  private async tickGroups(now: number): Promise<void> {
    const first = (group: StoredGroup) => group.joining || this.host.entries(group.id).size ? 0 : 1;
    // A turn dated after now was taken before the clock went back: long ago (`sinceLast`), so it goes first.
    const turnedAgo = (group: StoredGroup) => Math.min(sinceLast(this.turnedAt.get(group.id) ?? 0, now), Number.MAX_SAFE_INTEGER);
    const order = [...this.stored.values()].filter(group => !this.turns.has(group.id))
      .sort((a, b) => first(a) - first(b) || turnedAgo(b) - turnedAgo(a));
    let timer: ReturnType<typeof setTimeout> | undefined, over = false, failed: { error: unknown } | undefined;
    const late = new Promise<false>(resolve => { timer = setTimeout(() => { over = true; resolve(false); }, TICK_WAIT_MS); });
    const next = async (): Promise<void> => {
      for (let group = order.shift(); group && !over; group = order.shift()) {
        if (this.turns.has(group.id)) continue;
        this.turnedAt.set(group.id, now);
        const wasHub = this.live.get(group.id)?.hub;
        const turn = this.turnOf(group, now).then(() => true, error => { if (!over) failed ??= { error }; return true; });
        this.turns.set(group.id, turn.then(() => {
          this.turns.delete(group.id);
          // Ended after the tick: whether this app relays for the others is said once it is known (see `tick`).
          const l = this.live.get(group.id);
          if (over && l && l.hub !== wasHub) this.host.emit(undefined, group.id);
        }));
        if (!await Promise.race([turn, late])) return;
      }
    };
    try { await Promise.all(Array.from({ length: Math.max(0, TURNS_AT_ONCE - this.turns.size) }, next)); } finally { over = true; clearTimeout(timer); }
    if (failed) throw failed.error;
  }

  /** A group's turn of `tick`: its knocks while it joins, a lost race or a removal, and its topology. */
  private async turnOf(group: StoredGroup, now: number): Promise<void> {
    const live = this.live.get(group.id);
    if (group.joining?.check && live && live.session.status !== "active" && await this.checkTurnedKnock(group, live.session, now)) return;
    // Opened again while the community I left still follows its chain: the knock waits until it is done (`joinByLink`).
    if (group.joining && (this.knocking(group, live) || group.joining.check) && !this.gaveUp.has(group.id) && !group.joining.replaced && !this.leftBehind.has(group.id)) {
      const knocking = this.knocking(group, live), waited = now - group.joining.since;
      if (!group.joining.host) {
        if (knocking || waited > CHECK_MS) await this.endCheck(group);
        if (!live) return;
      } else {
        // Knocking stops as soon as a member's side of the entry session is seen, before it is up: that one is answering.
        const answered = this.host.linkReady(group.joining.linkId, 2) || !!this.host.linkSeen?.(group.joining.linkId);
        const since = this.knockingSince.get(group.id);
        if (since === undefined || answered) this.knockingSince.set(group.id, now);
        // The first tick of a run: the entry session a join gave up in the run before is back.
        if (since === undefined) await this.reopenEntry(group.joining).catch(() => {});
        // Nobody answered for an hour of this run: the knocks stop, and the entry session with them, until Try again.
        else if (knocking && !answered && now - since > JOIN_GIVE_UP_MS) {
          this.gaveUp.add(group.id);
          countWaitingJoin(this.host, group.id, now, false);
          traceJoin(group.id, "join.unanswered");
          if (group.joining.linkId) await this.host.closeEdge(group.joining.linkId).catch(() => {});
          this.host.emit(undefined, group.id);
          return;
        }
        // Nobody answering: less often the longer it waits, at one pace with the app's other joins (`joinKnockWait`).
        const every = joinKnockWait(waited, this.timings, countWaitingJoin(this.host, group.id, now, knocking && !answered && waited > this.timings.patienceMs));
        // A member checking it is still in does not ask for ever: nobody at the door says nothing either way.
        if (!knocking && waited > CHECK_MS) await this.endCheck(group);
        else if (!answered && now - (this.lastKnock.get(group.id) ?? 0) >= (this.knocked.has(group.id) ? every : Math.min(every, UNKNOCKED_RETRY_MS))) await this.knock(group, now).catch(() => {});
        if (!live) return;
      }
    }
    if (!live) return;
    if (live.session.status === "lost" && !group.joining) {
      // My admission lost a race: I am nobody's hub and nobody's door any more; I knock again with
      // the same key, at the link I was let in by, and whoever is there lets me in. What it lost to replaced that link (or
      // turned it off): nobody reads knocks there any more, so I am told, as a joiner holding that link is, and ask for
      // the current one. Not let in through it on my own: the admin replaced the link to keep out whoever holds the old.
      if (live.hub) { live.hub = false; live.leaving = 0; await this.publishBeacon(group.id, live, now, false).catch(() => {}); }
      await this.closeEntries(group.id);
      const lostAt = live.session.lostEntryKey;
      await this.startJoining({ g: group.id, host: lostAt }, live.session.state.seedB64, now);
      if (lostAt !== live.session.entryKey) await this.linkReplaced(group);
      return;
    }
    if (live.session.status !== "active") {
      // Out (removed while a hub, say one that came back believing it was a member): no hub and no door any more.
      if (live.hub) { live.hub = false; await this.closeEntries(group.id); await this.publishBeacon(group.id, live, now, false).catch(() => {}); }
      live.farewells.clear(); live.ahead.clear();
      await this.reconcile(group.id, live, now);
      return;
    }
    await this.topology(group.id, live, now).catch(() => {});
  }

  private async topology(groupId: string, live: Live, now: number): Promise<void> {
    const s = live.session, me = s.myKey;
    // Back after a while away (the app was closed or asleep): knocks left meanwhile may be in any record.
    // And what changed meanwhile (the admin replaced the link, took someone out) is not known yet: answered now, a knock on
    // a link replaced while I was away was let in with the group's secrets, as of before (`doorHeld`).
    // Each edge's safety-net sync goes at its first pace again (`QUIET_SYNC_MS`).
    if (live.lastTick !== undefined && now - live.lastTick > 10_000) { live.knocksScanned = false; live.back ??= { since: live.lastTick, at: now }; live.quietSyncs = undefined; }
    // A window set before the device clock went back ends further ahead than its whole length: it counts from now.
    live.warmUntil = Math.min(live.warmUntil, now + this.timings.knockWarmMs);
    live.crowdUntil = Math.min(live.crowdUntil, now + CROWD_MS);
    live.lobbyBusyUntil = Math.min(live.lobbyBusyUntil, now + this.timings.lobbyBusyMs);
    live.lastTick = now;
    // An entry session kept open after the welcome went, until the joiner closes its side (it does on the
    // welcome) or a while: left open, it would look fast for a joiner that is gone, spending the relays' budget.
    for (const [linkId, until] of live.lingering) if (now >= until || !this.host.linkReady(linkId, 2)) { live.lingering.delete(linkId); if ([...this.host.entries(groupId).values()].includes(linkId)) await this.host.closeEdge(linkId); }
    // The admin replaced the link (or turned it off) while I let someone in through it, as its own door does
    // (`replaceLink`): a welcome said now names the new entry key, which that joiner, holding the old link, refuses.
    if (live.doorKey && live.doorKey !== s.entryKey) { live.doorKey = undefined; await this.closeEntries(groupId); }
    // Not while the apps of my last run may be coming back (`restartedUntil`): opened again, one may step up as a hub, and
    // a hub alone read the beacon every half minute, so it found that hub, and their edge, that long after (2026-11-17).
    const alone = live.hub && !freshHubs(this.hubs(live), now).some(h => h.key !== me) && now >= (live.restartedUntil ?? 0);
    // A read that failed is tried again in a moment, not at the next turn of the usual pace.
    const readDue = live.beaconFailedAt ? sinceLast(live.beaconFailedAt, now) >= BEACON_RETRY_MS : sinceLast(live.lastBeaconRead, now) >= this.beaconEvery(groupId, live, alone);
    if (readDue || live.lastBeaconRead === 0) await this.readBeacon(groupId, live, now);
    // Never read yet (the app just started, and the relays' budget or the network refused the read): who the hubs are
    // is unknown, which is not "there are none". Taken for none, this app became a hub at once and the door alone, and
    // answered the knocks the real door was answering: two hubs on one entry session, and nobody got in. The edges it
    // has stay; hubs, the door and the lobby wait for a reading.
    if (!live.beaconKnown) { await this.keepLooking(groupId, live, now); await this.reconcile(groupId, live, now); return; }
    const others = freshHubs(this.hubs(live), now).filter(h => h.key !== me);
    if (!live.hub) {
      // A newcomer first connects to the member who let it in (a hub): only then, or a while after, is it one more.
      const settled = () => now - live.joinedAt >= this.timings.newcomerMs || !freshHubs(this.hubs(live), now).some(h => h.key !== me);
      // Cut off by a hub that left (no edge up to anyone else): the hub that takes me in its place first, a while. A member
      // stepping up at once was a hub with no edge to the rest, which took half a minute and more to open one (the
      // "a hub that leaves" test failed half the time on that, 2026-10-03). One no hub takes (`forceHub`) carries itself.
      const cutOff = () => {
        const left = (key: string) => s.wasRemoved(key) || s.state.pendingLeaves.some(r => r.s === key);
        const off = !live.forceHub && (live.myHubs.some(left) || !!live.replacing?.size)
          && ![...this.host.edges(groupId)].some(([key, id]) => !left(key) && this.host.linkReady(id, 2));
        if (!off) { live.cutOffSince = undefined; return false; }
        live.cutOffSince ??= now;
        return now - live.cutOffSince < CUT_OFF_STEP_UP_MS;
      };
      // On an app with a budget of connections (a Mac), only with room for a member beside the other hubs.
      // And the admin's app while the members' admissions wait for it (`adminAtDoor`): only hubs answer knocks. And at my
      // turn among the members of a hub I lost (`stepsIn`), cut off or not: that is how one of them steps in at once.
      const stepIn = () => this.stepsIn(live, now);
      const want = () => settled() && (stepIn() !== undefined || (!cutOff() && (shouldBeHub(me, this.hubs(live), now) || ((!!live.forceHub || adminAtDoor(s)) && freshHubs(this.hubs(live), now).length < COMMUNITY_TOPOLOGY.maxHubs))))
        && this.capacity(groupId, live, now) > 0;
      if (want()) {
        // With no hub at all there is nobody to agree with: at once (another member doing the same is one
        // more hub, which steps down when idle). Otherwise a random wait, so a crowd does not all step up. A member
        // stepping in for a hub it lost goes at its turn among that hub's members (`stepsIn`).
        if (!live.hubCandidateAt) live.hubCandidateAt = stepIn() ?? now + (freshHubs(this.hubs(live), now).length ? Math.floor(this.random() * this.timings.hubJitterMs) : 0);
        if (now >= live.hubCandidateAt) {
          live.hubCandidateAt = 0;
          if (live.lastBeaconRead !== now) await this.readBeacon(groupId, live, now);
          if (want()) {
            live.forceHub = false; live.hub = true; live.hubSince = now; live.emptySince = now; live.leaving = 0;
            live.knocksScanned = false;
            // Stepping in for a hub I lost: its members are about to ask in my lobby, read at the busy pace from now on.
            // At the idle one (every half minute) they waited that long more for a hub that stepped in for them.
            if (stepIn() !== undefined) live.lobbyBusyUntil = now + this.timings.lobbyBusyMs;
            // A write the relays' budget holds back is tried again in a moment (`BEACON_RETRY_MS`); meanwhile this hub
            // goes on with its tick: alone, it is the door before its entry is listed (`doorHubs`).
            await this.publishBeacon(groupId, live, now, true).catch(() => {});
            traceJoin(groupId, "hub.elected");
          }
        }
      } else live.hubCandidateAt = 0;
    }
    if (live.hub) {
      const load = this.hubLoad(groupId, live, now);
      if (load > 0) live.emptySince = now;
      // Stay listed; step down when idle and others can carry the group, in two steps (see `canStepDown`).
      // Not the admin's while the members' admissions wait for it: it would step up again at once.
      const idle = now - live.emptySince > this.timings.idleHubMs && now - live.hubSince > this.timings.idleHubMs && !adminAtDoor(s);
      if (live.leaving) {
        // Out of the beacon since `leaving`, still a hub. On the next reading: the hub I count on is still listed, so I
        // am a member now; it is not (it was stepping down too, counting on me), or someone asked for me meanwhile, so
        // I stay, listed again, and try later (not at the same moment as that hub again). No reading in a while (the
        // relays hold them back): I stay too, rather than be a hub nobody finds.
        const read = live.beaconAt > live.leaving, listed = live.beacon.some(h => h.key === me);
        if (read && idle && !listed && this.canStepDown(groupId, live, now)) {
          live.leaving = 0; live.hub = false;
          // A member of the hubs I counted on: the edges are up, no lobby needed.
          const edges = this.host.edges(groupId);
          live.myHubs = freshHubs(this.hubs(live), now).map(h => h.key).filter(key => { const id = edges.get(key); return key !== me && !!id && this.host.linkReady(id, 2); }).slice(0, COMMUNITY_TOPOLOGY.hubsPerMember);
          for (const key of live.myHubs) { live.hubsAvoided.delete(key); live.hubWaits.delete(key); live.hubsUp.add(key); }
          live.members.clear();
        } else if (read && idle && listed && this.canStepDown(groupId, live, now)) {
          // Another hub's write put me back (it had read the beacon before mine): out again, and one more reading.
          if (await this.publishBeacon(groupId, live, now, false).then(() => true, () => false)) live.leaving = now;
        } else if (read || now - live.leaving > COMMUNITY_TOPOLOGY.beaconEveryMs) {
          live.leaving = 0;
          live.stepDownAt = now + this.timings.idleHubMs + Math.floor(this.random() * this.timings.idleHubMs);
        }
      } else if (idle && now >= live.stepDownAt && this.canStepDown(groupId, live, now)) {
        // On a reading of this very moment. Held back by the relays (the reading, or the write), I am a hub as before,
        // listed as before, and try again in a while.
        live.stepDownAt = now + 3 * BEACON_RETRY_MS;
        if ((live.beaconAt === now || await this.readBeacon(groupId, live, now)) && this.canStepDown(groupId, live, now)
          && await this.publishBeacon(groupId, live, now, false).then(() => true, () => false)) {
          live.leaving = now;
          // No longer at the door: admissions in flight are closed, so they do not collide with the next door's.
          await this.closeEntries(groupId);
        }
      }
      if (!live.hub || live.leaving) {
        // Stepping down, or a member now: nothing to say in the beacon.
      } else if (sinceLast(live.lastBeaconTry, now) < BEACON_RETRY_MS) {
        // A publish that just failed (the relays' budget, say) is tried again in a moment, not every tick.
      } else if (sinceLast(live.lastBeaconWrite, now) >= COMMUNITY_TOPOLOGY.beaconEveryMs || !live.beacon.some(h => h.key === me)
        // A hub that is leaving (I hold its signed request, or its leave is committed) is written out at once: a member
        // with no edge up hears of the leave only from a reading of the beacon that no longer lists it. (Not one the
        // chain took out: one that lists itself, back after its removal, is told by the hubs that see its entry.)
        || live.beacon.some(h => h.key !== me && this.gone(live, h.key) && (s.state.pendingLeaves.some(r => r.s === h.key) || this.leftItself(live, h.key)))
        // A load that moved much (or filled up) is said at once, so members stop asking a full hub.
        || (sinceLast(live.lastBeaconWrite, now) >= 5_000 && Math.abs(this.beaconLoad(groupId, live, now) - (live.beacon.find(h => h.key === me)?.load ?? load)) >= 8)) {
        // Held back, it does not hold the rest of the tick (knocks, entries, edges) with it.
        await this.publishBeacon(groupId, live, now, true).catch(() => {});
      }
    }
    // Someone the chain took out lists itself as a hub (it came back believing it is a member, and no hub took it): told.
    // (One that listed itself before it was taken out was there, and was sent the commit.) One that left by itself knows:
    // its entry from before it went is no reason to dial it, only one written well after its leave (an app that lost it).
    // A hub no commit I hold names may be a member let in on a commit I have not heard, and a hub asks no hub's lobby: an
    // edge for a moment, as its key in my lobby gets (`wantAhead`). Before, a newcomer let in while the admin's app was
    // closed, then alone once the members who let it in left, never met the admin's hub when it came back.
    if (live.hub) for (const h of freshHubs(live.beacon, now)) {
      if (h.key !== s.myKey && !rosterHas(s.roster, h.key) && !s.wasRemoved(h.key)) { this.wantAhead(groupId, live, h.key, now); continue; }
      const out = s.outAt(h.key) ?? Infinity;
      if (this.leftItself(live, h.key) ? h.ts - FAREWELL_SKEW_MS > out : h.ts + FAREWELL_SKEW_MS > out) this.wantFarewell(groupId, live, h.key, now);
    }
    this.endFarewells(live, now);
    this.endAhead(groupId, live, now);
    if (live.hub) {
      // Letting someone in: the budget goes to that session first, the lobby waits.
      const busy = this.admitting(groupId, live, now);
      // Another hub is leaving (its signed request came on our edge before it went): the members it carried are about
      // to ask the hubs left, so the lobby is looked at often a while, not every half minute.
      if (s.state.pendingLeaves.some(r => r.s !== me && this.recentHub(live, r.s))) live.lobbyBusyUntil = Math.max(live.lobbyBusyUntil, now + this.timings.lobbyBusyMs);
      // So is one whose edge to me was up and dropped (its app closed, or was killed and said nothing): its members ask
      // the hubs left once they give up on it. Read every half minute, my lobby kept them waiting that long more.
      if (this.hubDropped(groupId, live, others, now)) live.lobbyBusyUntil = Math.max(live.lobbyBusyUntil, now + this.timings.lobbyBusyMs);
      // And so is one whose member I dropped a while ago (`MEMBER_BACK_MS`): its app, opened again, asks there.
      const lobbyEvery = (now < live.lobbyBusyUntil || now < (live.memberBackUntil ?? 0) || now < (live.restartedUntil ?? 0)) && !busy ? this.timings.lobbyPollMs : this.timings.lobbyIdlePollMs;
      // A read the relays held back is no reading: again when the hold ends (`lobbyHeldUntil`), not at the next turn.
      if (sinceLast(live.lastLobbyPoll, now) >= lobbyEvery || (!busy && now >= (live.lobbyHeldUntil ?? Infinity))) { live.lastLobbyPoll = now; await this.pollLobby(groupId, live, now); }
      await this.answerKnocks(groupId, live, now, busy);
      await this.commitLeaves(live, others.map(h => h.key), now);
    } else {
      // A member: stick with hubs that are up and listed, fill up with the least loaded.
      const edges = this.host.edges(groupId);
      const fresh = new Set(others.map(h => h.key));
      for (const [key, until] of live.hubsAvoided) if (until <= now) live.hubsAvoided.delete(key);
      // A hub that left the group (its signed request came on its edge before it went, or the leave is committed) is
      // not an app restarting: another hub now, not after the wait below (a minute and more with no edge, 2026-10-01).
      // The hub taken in its place is expected at once: its side opens on reading my lobby, in seconds (see `lobbyBusyUntil`),
      // and is waited for as long as one that is back: the leaver's other members ask it too, and its relays' budget
      // may hold its reads back a while (all of them giving up after 20 s made each a hub, under the same budget).
      const gone = live.myHubs.filter(key => s.wasRemoved(key) || s.state.pendingLeaves.some(r => r.s === key));
      for (const key of gone) { live.hubsAvoided.set(key, now + HUB_GRACE_MS); live.hubWaits.delete(key); live.hubsUp.delete(key); }
      // A hub whose edge was up, given up on below (its app closed and did not come back: killed, or gone for good). Its
      // other members ask the hubs left too: the next hub's edge looks fast for that hub's side, as after a leave. At the
      // background pace it looked every half minute, and a killed hub's members waited that long more (2026-10-03).
      let lost = false;
      // A hub that has not taken me after a while is full, or gone: another one, or I become one. One whose edge was up
      // and dropped (its app closed, and usually starts again in seconds) gets the same while from the drop, and up to
      // three times that once it is back (a packet since): its edge stays open and looks for it, and comes up again in
      // the seconds its signaling takes on the relays. Dropped at once, the edge was opened again only when the hub was
      // picked again, a minute or more later (2026-09-29).
      for (const key of live.myHubs) {
        if (gone.includes(key)) continue;
        const id = edges.get(key);
        if (id && this.host.linkReady(id, 2)) { live.hubWaits.delete(key); live.hubsUp.add(key); live.replacing?.delete(key); continue; }
        const since = live.hubWaits.get(key) ?? now;
        live.hubWaits.set(key, since);
        const back = live.hubsUp.has(key) && !!id && !!this.host.linkBack?.(id);
        // A hub whose side of my edge is there took me (its packet is fresh, or a connection with it is under way): the
        // edge is being set up, and comes when its relays' budget lets its offer or answer out. It gets the longer wait
        // too. Given up after 20 s, a member went from hub to hub, each opening an edge for someone already gone: with
        // twelve people let in within a minute, some had no edge for two minutes and more (2026-10-01). Not a hub whose edge
        // was up and dropped: my side dials it again at once, and a connection under way from my side alone said "taking"
        // for an app that was killed, so its members waited a minute for it, not 20 s (CLI daemons, 2026-10-03). That one
        // is back when its side published since (`back`).
        const taking = !live.hubsUp.has(key) && !!id && !!this.host.linkSeen?.(id);
        // And one I never had an edge with, that said it is a hub lately, reads its lobby every half minute when nobody
        // asked there before: two waits to see my request, not one that ends before it looks.
        const listed = !live.hubsUp.has(key) && live.beacon.some(h => h.key === key && now - h.ts < COMMUNITY_TOPOLOGY.beaconEveryMs * 1.5);
        // Avoided twice as long as it was waited for: with two hubs out of reach, the first is still avoided when the
        // wait for the second ends, and this member then carries itself (`forceHub`).
        const wait = (back || taking || live.replacing?.has(key) ? 3 : listed ? 2 : 1) * this.timings.hubWaitMs;
        // One I never had an edge with that the beacon listed and lists no more (read just now): it left or stepped down,
        // and the hubs wrote it out. Not waited for: with no edge to it I do not hear its leave, and it never opens its
        // side (a newcomer let in by the admin waited for it 20 s after the admin had left, 2026-10-03). It is cut off as
        // after a leave: the hub taken in its place is waited for longer, and it does not step up as a hub meanwhile
        // (`CUT_OFF_STEP_UP_MS`; on CLI daemons it stepped up two seconds later, a hub with no edge to anyone).
        const dropped = !live.hubsUp.has(key) && live.beaconAt === now && live.seenHubs.has(key) && !live.beacon.some(h => h.key === key);
        if (now - since > wait || dropped) {
          if (live.hubsUp.has(key) && !back) live.lostHub = { key, at: now, load: live.beacon.find(h => h.key === key)?.load ?? 0 };
          if (live.hubsUp.has(key) || dropped) lost = true;
          live.hubsAvoided.set(key, now + 2 * wait); live.hubWaits.delete(key); live.hubsUp.delete(key); live.replacing?.delete(key);
        }
      }
      let kept = live.myHubs.filter(key => (fresh.has(key) || this.recentHub(live, key)) && !live.hubsAvoided.has(key));
      kept = kept.slice(0, COMMUNITY_TOPOLOGY.hubsPerMember);
      // Back after a restart: the hub of my last run's edge first (`restored`), while listed and not full. One that dropped
      // me while my app was closed reads its lobby fast for my coming back (`MEMBER_BACK_MS`); another that the fresh pick
      // named reads its own every half minute.
      if (!kept.length) for (const key of live.restored.keys()) {
        if (kept.length < COMMUNITY_TOPOLOGY.hubsPerMember && !live.hubsAvoided.has(key) && others.some(h => h.key === key && h.load < COMMUNITY_TOPOLOGY.hubCapacity)) kept.push(key);
      }
      const picked = pickHubs(me, others, now, new Set(live.hubsAvoided.keys()));
      // With no edge up at all (cut off, or let in and the edge to the door never came up), the next hub's edge looks fast
      // for that hub's side, which opens when it reads my lobby. At the background pace it looked every half minute, and
      // found that side up to 30 s after it was there (a newcomer cut off by the admin's leave: 34 s, 2026-10-03).
      const bare = ![...edges.values()].some(id => this.host.linkReady(id, 2));
      // A hub I gave up on whose members step in for it (`stepsIn`): no hub asked before my turn, or before enough of them
      // are listed. Asking the hub left at once, every one of them waited a minute on it, and the members that stepped in
      // in seconds were asked only after. At my turn I step in, or (no room to be a hub) pick. The hub picked within that
      // while is taken as in place of one that left.
      const waiting = !kept.length && (this.stepsIn(live, now) ?? 0) > now;
      const lostLately = !!live.lostHub && now - live.lostHub.at <= STEP_IN_MS;
      if (!waiting) for (const key of picked) if (kept.length < Math.max(1, picked.length) && !kept.includes(key)) {
        kept.push(key);
        if ((gone.length || lost || lostLately || bare) && !edges.has(key)) live.expect.add(key);
        if (gone.length || lost || lostLately) (live.replacing ??= new Set()).add(key);
      }
      await this.lookPast(groupId, live, others, kept, now);
      live.myHubs = kept;
      // Every hub I know is full or will not take me: I carry myself, if the beacon has room (waiting for my turn, not yet).
      live.forceHub = !waiting && !kept.length && others.length < COMMUNITY_TOPOLOGY.maxHubs;
      for (const hub of kept) {
        const id = edges.get(hub);
        if (id && this.host.linkReady(id, 2)) { live.lobbyChecks?.delete(hub); continue; }
        // My request may have been written over by another member's, written at the same moment: asked again now.
        const check = live.lobbyChecks?.get(hub);
        if (check && now >= check.at) {
          live.lobbyChecks!.delete(hub);
          const lost = await this.lobbyLost(groupId, live, hub, check.ts);
          if (lost === "room") live.lobbyWrites.delete(hub);
          // Pushed out of a full lobby: asked again once the hub has read the requests there (`lobbyPollMs`), not at the
          // next refresh.
          else if (lost === "full") live.lobbyWrites.set(hub, now - this.timings.lobbyWriteMs + this.timings.lobbyPollMs + Math.floor(this.random() * LOBBY_CHECK_JITTER_MS));
        }
        // A request the relays held back (the budget, while a link of mine signals) goes again in a moment, not at the
        // next refresh: the hub cannot open an edge for a member it never saw ask (a member cut off by a hub that left
        // waited 20 s more for each refused write, CLI daemons on local relays, 2026-10-03).
        if (sinceLast(live.lobbyWrites.get(hub) ?? 0, now) >= this.timings.lobbyWriteMs) {
          live.lobbyWrites.set(hub, now);
          await this.askHub(groupId, live, hub, now).catch(() => { live.lobbyWrites.set(hub, now - this.timings.lobbyWriteMs + BEACON_RETRY_MS); });
        }
      }
    }
    await this.keepLooking(groupId, live, now);
    for (const [key, since] of live.pendingEntries) {
      const linkId = this.host.entries(groupId).get(key), up = !!linkId && this.host.linkReady(linkId, 2);
      // Nobody came (the joiner got in elsewhere, or left): dropped. Came and did not finish: not answered for a while.
      // Another hub let the joiner in meanwhile (each took the door for its own, their readings of the beacon apart):
      // nobody comes to this session, dropped now. Kept its 90 s, it counted as letting someone in, and the reads that
      // wait for an admission waited: the lobby of a hub left behind, read every half minute while the members of the
      // hub that left asked there (CLI daemons, 2026-10-11). Not a session opened for a member whose welcome was lost.
      const elsewhere = rosterHas(s.roster, key) && since < this.addedAt(s, key) + this.timings.knockFallbackMs;
      if (!up && (elsewhere || now - since > ENTRY_UNANSWERED_MS)) {
        live.pendingEntries.delete(key);
        if (!elsewhere) { live.unanswered ??= new Map(); live.unanswered.set(key, [...live.unanswered.get(key) ?? [], now]); }
      } else if (now - since > ENTRY_TIMEOUT_MS) { live.pendingEntries.delete(key); this.refused.set(key, now + REFUSED_FOR_MS); }
      else {
        // Up and the invite not answered: the joiner took another member's a moment before and ignored mine for
        // `ENTRY_LINGER_MS` (one admission at a time on its session), and that member's `admit` may have failed since
        // (the members at their bound). Sent once, it waited for `ENTRY_TIMEOUT_MS` and refused the joiner for
        // `REFUSED_FOR_MS` (the admin's app opened for the members at their bound: three joiners 180 s pending, then
        // refused 597 s, at 256 members). Invited again once that window is over.
        const invited = live.invitedAt?.get(key);
        if (up && invited !== undefined && now - invited >= ENTRY_LINGER_MS && !live.accepting?.has(key)) this.entryReady(groupId, linkId, key);
        continue;
      }
      live.invitedAt?.delete(key);
      if (linkId) await this.host.closeEdge(linkId);
    }
    if (live.unanswered) {
      let given = 0;
      for (const [key, times] of live.unanswered) {
        const recent = times.filter(at => now - at <= UNANSWERED_WINDOW_MS);
        if (recent.length) live.unanswered.set(key, recent); else live.unanswered.delete(key);
        given += recent.length;
      }
      const tell = live.unanswered.size >= UNANSWERED_TELL || given >= 2 * UNANSWERED_TELL;
      if (tell !== !!live.unansweredTold) { live.unansweredTold = tell; this.host.emit(undefined, groupId); }
    }
    // Missing a secret or waiting on an epoch: ask whoever I am connected to, now and then, until it
    // comes. And every half minute anyway: a commit or a message that went by while an edge was
    // down leaves nothing waiting here to ask about, and the other side's sync says what it has. That one backs off on
    // an edge that stays up and quiet (`QUIET_SYNC_MS`).
    const caughtUp = sinceLast(live.lastCatchUp ?? 0, now), waits = s.needsCatchUp || !!live.tipCheck?.upAt;
    if ((waits && caughtUp >= 5_000) || caughtUp >= 30_000) {
      const edges = [...this.host.edges(groupId)], quiet = live.quietSyncs ??= new Map();
      if (waits) quiet.clear();
      const up = new Set(edges.map(([, id]) => id));
      for (const id of quiet.keys()) if (!up.has(id)) quiet.delete(id);
      const due = (id: string) => { const q = quiet.get(id); return !q || sinceLast(q.at, now) >= QUIET_SYNC_MS[q.step]; };
      // A hub has more edges than the three asked each time: an edge that just carried something goes first, and is not
      // held to the three (a hub relays to every member at once, and the one whose copy got lost would wait its turn).
      const ready = edges.filter(([key, id]) => this.host.linkReady(id, 2) && !s.wasRemoved(key) && due(id))
        .sort(([, a], [, b]) => (quiet.get(a)?.step ?? -1) - (quiet.get(b)?.step ?? -1));
      if (ready.length) live.lastCatchUp = now;
      const stirred = ready.filter(([, id]) => quiet.get(id)?.step === 0);
      for (const [key, id] of [...stirred, ...ready.filter((edge) => !stirred.includes(edge)).slice(0, 3)]) {
        // Asked a moment ago, no sync went: its pace stays where it is, for the next round.
        if (!s.catchUp(key)) continue;
        quiet.set(id, { at: now, step: Math.min((quiet.get(id)?.step ?? -1) + 1, QUIET_SYNC_MS.length - 1) });
      }
    }
    // A text of mine an app killed mid-send saved but did not store or say (WISP 903 § Messages).
    await s.resume().catch(() => {});
    // An answer over leaves the gaps it did not fill gone: this group's members view stops counting them (nothing else
    // changed), so the state names this group alone and keeps every other group's view.
    if (s.settleGaps()) this.host.emit(undefined, groupId);
    // Something I said with no edge up may be sealed under a commit I took for the newest: said again once caught up.
    await s.reseal().catch(() => {});
    await this.reconcile(groupId, live, now);
  }

  /**
   * The links of an admission look fast for the other side (`expectPeer`) for half a minute from when
   * they open. When the relays' budget is short (a second admission in the same minute), their polls
   * wait for it, and the half minute can run out first: they would then look only every half minute,
   * and a join would take a minute more. So each keeps looking fast until it is up, for a while:
   * a poll the budget refuses costs nothing.
   */
  private async keepLooking(groupId: string, live: Live, now: number): Promise<void> {
    if (!this.host.expectPeer || sinceLast(live.lastRearm, now) < REARM_MS) return;
    live.lastRearm = now;
    const edges = this.host.edges(groupId), entries = this.host.entries(groupId);
    for (const [key, since] of live.awaited) {
      const id = edges.get(key);
      if (!id || this.host.linkReady(id, 2) || now - since > AWAIT_EDGE_MS) live.awaited.delete(key);
      else this.host.expectPeer(id);
    }
    for (const [key] of live.pendingEntries) {
      const id = entries.get(key);
      if (id && !this.host.linkReady(id, 2)) this.host.expectPeer(id);
    }
  }

  /**
   * As a member: does my hub pass the chain on? A hub removed whose app does not take that in keeps my edge up and goes
   * on listing itself, and I heard of the removal only from it (`TIP_AHEAD_MS`). The other hubs drop it from the beacon
   * each time they write, and the head they carry names their newer epoch once someone speaks in it. On either, another
   * hub is asked too (`kept`, for its lobby and edge) and the catch-up asks it with mine, until its edge has been up a
   * while: the commit I lacked comes with it, and a hub the chain took out goes as after a leave (`gone`).
   */
  private async lookPast(groupId: string, live: Live, others: Hub[], kept: string[], now: number): Promise<void> {
    const s = live.session, edges = this.host.edges(groupId);
    const up = (key: string) => { const id = edges.get(key); return !!id && this.host.linkReady(id, 2); };
    live.aheadSince = live.head && live.head.e > s.epoch ? live.aheadSince ?? now : undefined;
    // A reading just now that lists another hub, fresh, and not mine, whose edge is up.
    if (live.beaconAt === now) {
      const listed = freshHubs(live.beacon, now);
      if (kept.some(key => up(key) && !listed.some(h => h.key === key)) && listed.some(h => h.key !== s.myKey && !kept.includes(h.key))) (live.hubMissing ??= []).push(now);
    }
    if (live.hubMissing) live.hubMissing = live.hubMissing.filter(at => now - at <= HUB_MISSING_KEPT_MS);
    const check = live.tipCheck;
    if (check) {
      if (up(check.key)) check.upAt ??= now;
      const over = kept.includes(check.key) || live.hubsAvoided.has(check.key) || this.gone(live, check.key)
        || (check.upAt !== undefined && now - check.upAt >= TIP_CHECK_UP_MS) || now - check.since >= TIP_CHECK_MS;
      if (!over) { kept.push(check.key); return; }
      live.tipCheck = undefined; live.tipCheckedAt = now; live.hubMissing = undefined;
      // Not my hub after all: its edge goes, as a member keeps `hubsPerMember` (an edge up to a listed hub stays otherwise).
      const id = edges.get(check.key);
      if (id && !kept.includes(check.key)) await this.host.closeEdge(id);
      return;
    }
    const missing = live.hubMissing ?? [];
    const ahead = live.aheadSince !== undefined && now - live.aheadSince >= TIP_AHEAD_MS;
    if (!kept.length || !(ahead || (missing.length >= 2 && missing[missing.length - 1] - missing[0] >= HUB_MISSING_MS))) return;
    if (sinceLast(live.tipCheckedAt ?? -Infinity, now) < TIP_CHECK_EVERY_MS) return;
    // An edge up with another hub already: the catch-up asks it as well.
    if ([...edges].some(([key, id]) => !kept.includes(key) && this.host.linkReady(id, 2) && !this.gone(live, key))) return;
    const [key] = pickHubs(s.myKey, others, now, new Set([...kept, ...live.hubsAvoided.keys()]));
    if (!key) return;
    live.tipCheck = { key, since: now };
    kept.push(key);
  }

  /**
   * May this idle hub step down? When enough other hubs are listed and it has an edge up to one that is listed now
   * (a hub cut off from the others would only come back as one). It then steps down in two steps: it takes itself
   * out of the beacon, still a hub, and is a member only once a later reading still lists a hub it has an edge to.
   * Before, it was a member at once, and counted as hubs those it remembered from earlier readings. Hubs elected in
   * the same seconds (the members of a hub that left) were idle in the same second a minute later, and two of them
   * with an edge to each other only both stepped down, each counting on the other: each was the other's hub, neither
   * was one, and the two heard nobody else until the memory of them ran out, minutes later. And a hub whose write the
   * relays held back was no hub any more but stayed listed, so members went on asking it (2026-10-01).
   */
  private canStepDown(groupId: string, live: Live, now: number): boolean {
    const me = live.session.myKey, others = freshHubs(this.hubs(live), now).filter(h => h.key !== me);
    if (others.length < COMMUNITY_TOPOLOGY.minHubs) return false;
    const edges = this.host.edges(groupId);
    return others.some(h => { const id = edges.get(h.key); return !!id && this.host.linkReady(id, 2); });
  }

  /**
   * As a member that gave up on a hub whose edge was up (killed, or closed for good) that carried more members than one
   * hub brings up in a minute, when only one of the hubs from before is left (most often the admin's): when I step up in
   * its place, or undefined once enough members did (one for each `STEP_IN_LOAD` of the load its last entry said), or
   * after `STEP_IN_MS`. Its members lost it in the same seconds and know nothing of each other: they take turns by
   * rendezvous rank for its key (`hubRank`) among the members that are no hubs, `STEP_IN_TURN_MS` each, a turn taken
   * only on a reading that still lists too few. Until its turn, or until enough stepped in, a member asks no hub
   * (`waiting` in `topology`), then picks among them all.
   *
   * Before, they all asked the hub left, which opened their 7-19 edges at once: its relays' 60 requests a minute went in
   * the first seconds on looking for them all, and almost none came up for two minutes. Each waited a minute for it, then
   * 3-7 stepped up in the same second as hubs with no edge to anyone (36 members, 22 seeds with only the admin's hub
   * left: median 208 s until everyone had everyone's lines, worst 277; now 106 and 148, no hub with nobody on it).
   */
  private stepsIn(live: Live, now: number): number | undefined {
    const lost = live.lostHub;
    // No more than the hub left brings up in about a minute (`RESTORED_MEMBER_EDGES`): they ask it, as before.
    if (!lost || now - lost.at > STEP_IN_MS || lost.load <= RESTORED_MEMBER_EDGES) return undefined;
    const s = live.session, me = s.myKey, fresh = freshHubs(this.hubs(live), now);
    // Back meanwhile (its entry written since I gave it up): nobody steps in.
    if (fresh.some(h => h.key === lost.key && h.ts > lost.at)) return undefined;
    const others = fresh.filter(h => h.key !== me && h.key !== lost.key);
    const stepped = others.filter(h => (h.since ?? h.ts) >= lost.at - STEP_IN_MS);
    // One hub from before left, not more (they spread over them) nor none (every member steps up, `shouldBeHub`).
    if (others.length - stepped.length !== 1) return undefined;
    if (stepped.length >= Math.max(1, Math.ceil(lost.load / STEP_IN_LOAD))) return undefined;
    const hubs = new Set(fresh.map(h => h.key));
    const turn = rankHubs(lost.key, s.roster.map(([key]) => key).filter(key => !hubs.has(key) && key !== s.admin)).indexOf(me);
    return turn < 0 ? undefined : lost.at + turn * STEP_IN_TURN_MS;
  }

  private hubLoad(groupId: string, live: Live, now: number): number {
    const edges = this.host.edges(groupId);
    // Whoever has an edge up to me and is not listed as a hub counts on me as its hub: a hub that stepped down onto
    // me, whose edge came up as a hub's. Not counted, I looked idle and stepped down in turn, leaving it on a member.
    // And whoever is listed is a hub, not a member of mine (a member that became one). Only on a beacon read lately.
    if (now - live.beaconAt <= 2 * this.timings.beaconReadMs) {
      const listed = new Map(freshHubs(this.hubs(live), now).map(h => [h.key, h]));
      for (const [key, id] of edges) if (!listed.has(key) && !live.members.has(key) && this.host.linkReady(id, 2) && rosterHas(live.session.roster, key) && !this.gone(live, key)) live.members.set(key, now);
      // Not a listed hub I take for dead (`hubDead`): its edge is no hub's I want, and one back from away that asked in my
      // lobby, still listed, had the edge its request opened closed at the next tick and opened again at the next read of
      // the lobby, each time before it could come up (a web phone and CLI daemons, 2026-11-02).
      for (const key of [...live.members.keys()]) { const hub = listed.get(key); if (hub && !this.hubDead(groupId, live, hub, now)) live.members.delete(key); }
    }
    for (const [key, since] of live.members) {
      const id = edges.get(key);
      // A key no commit names is no member of mine, its edge up or not: one let in on a branch that lost (my door
      // answered the old link before I heard the new one) kept a member's edge for hours (2026-11-12).
      if (this.gone(live, key) || !rosterHas(live.session.roster, key)) live.members.delete(key);
      else if (id && this.host.linkReady(id, 2)) live.members.set(key, now);
      else if (live.session.wasRemoved(key)) live.members.delete(key);
      else if (now - since > this.timings.memberGoneMs) { live.members.delete(key); live.memberBackUntil = now + MEMBER_BACK_MS; }
    }
    this.shed(groupId, live, now);
    return live.members.size;
  }

  /**
   * Past its room (more hubs, another group or a 1:1 chat took some): the members whose edge is not up go first, and
   * those dropped ask another hub.
   */
  private shed(groupId: string, live: Live, now: number): void {
    const extra = live.members.size - this.capacity(groupId, live, now, false);
    if (extra <= 0) return;
    const edges = this.host.edges(groupId);
    const up = (key: string) => { const id = edges.get(key); return id && this.host.linkReady(id, 2) ? 1 : 0; };
    for (const key of [...live.members.keys()].sort((a, b) => up(a) - up(b) || (a < b ? 1 : -1)).slice(0, extra)) live.members.delete(key);
  }

  /**
   * The members this hub may keep edges with: `hubCapacity`, or on an app with a budget of connections (a Mac, WISP
   * 902 · Group Mesh § Hubs, Budget) what its other groups and 1:1 chats leave (`peerRoom`), less its edges to the
   * other hubs and, for taking someone new (`entries`), its entry sessions.
   */
  private capacity(groupId: string, live: Live, now: number, entries = true): number {
    return Math.max(0, Math.min(COMMUNITY_TOPOLOGY.hubCapacity, this.room(groupId, live, now, entries)));
  }

  /** What the budget of connections leaves for members (`capacity` without its `hubCapacity`); no budget, no bound. */
  private room(groupId: string, live: Live, now: number, entries = true): number {
    const room = this.host.peerRoom?.(groupId);
    if (room === undefined) return Infinity;
    const hubs = new Set(freshHubs(this.hubs(live), now).map(h => h.key));
    for (const key of this.host.edges(groupId).keys()) if (!live.members.has(key)) hubs.add(key);
    hubs.delete(live.session.myKey);
    return room - hubs.size - (entries ? this.host.entries(groupId).size : 0);
  }

  /** The load the beacon says: a hub with no room left says it is full, as one at `hubCapacity` does. */
  private beaconLoad(groupId: string, live: Live, now: number): number {
    const n = live.members.size;
    return n >= this.capacity(groupId, live, now, false) ? Math.max(n, COMMUNITY_TOPOLOGY.hubCapacity) : n;
  }

  /**
   * How often the beacon is read: alone, as often as I write my entry. A member with an edge up shares one community's
   * pace with the others it is in (`sharing`), up to that of a lone hub: an entry stays fresh three such readings. A
   * hub does not: the door is the hubs whose entries it read lately (`doorHubs`, an entry 45 s old at most), and read
   * slower, the door kept changing and read every knock record again each time. Nor a member with no edge up: who the
   * hubs are is what it needs to connect.
   */
  private beaconEvery(groupId: string, live: Live, alone: boolean): number {
    if (alone) return COMMUNITY_TOPOLOGY.beaconEveryMs;
    const up = !live.hub && [...this.host.edges(groupId).values()].some(id => this.host.linkReady(id, 2));
    return up ? Math.min(this.timings.beaconReadMs * this.sharing.groups, COMMUNITY_TOPOLOGY.beaconEveryMs) : this.timings.beaconReadMs;
  }

  /** Reads the beacon; false when the reading did not happen (the relays held it back, or none answered). */
  private async readBeacon(groupId: string, live: Live, now: number): Promise<boolean> {
    live.lastBeaconRead = now;
    const keys = beaconKeys(live.session.state.rv, groupId);
    // A hub's own reading goes as its knock bell does: while someone is coming in (`doorBusy`), not held back while its new
    // edges signal (`PkarrRequestOptions.door`). A member's first, with no edge up, is its way back (`wayBack`).
    const back = !live.beaconAt && this.wayBack(groupId, live);
    const records = await this.host.resolve(keys.identity.pubKeyZ32, !back, !back && this.doorBusy(groupId, live, now), back).catch(() => undefined);
    // A read that failed says nothing: what the last one said stays (entries go stale by their own time). Alone in the
    // group, nobody else can be a hub, read or not. Nor does an app wait for ever for its first reading: after as long
    // as an entry stays fresh, whatever was there would be stale by now.
    if (records === undefined) {
      live.beaconFailedAt = now; live.beaconAskedAt ||= now;
      if (live.session.roster.length === 1 || now - live.beaconAskedAt >= COMMUNITY_TOPOLOGY.beaconFreshMs) live.beaconKnown = true;
      return false;
    }
    live.beaconFailedAt = 0; live.beaconKnown = true;
    const first = !live.beaconAt, listed = new Set(freshHubs(this.hubs(live), now).map(h => h.key));
    // Hubs I do not know yet are members newer than my view of the roster: exactly whom I need to catch up.
    live.beacon = live.hubClocks.inMyTime(readBeacon(keys, records ?? []), now);
    // Both our apps were closed, and one is back before the other: each looks fast for the other's side of their edge,
    // which it opens, or kept from its last run (down). The second back reads the first listed at its first reading;
    // the first, while the apps of its last run may be coming back (`restartedUntil`), reads the second listed anew. At
    // the background pace each found the other's side half a minute later, and the second back waited 27-61 s for what
    // was said meanwhile (web build and CommunityWorld, 2026-11-17).
    // Only the hubs I count: any member can write a key of nobody in the beacon, which no edge is ever opened to. Looked
    // for, it stayed expected for the rest of the run, and kept this hub's reads at the door's share (CommunityWorld).
    if (first || now < (live.restartedUntil ?? 0)) {
      const edges = this.host.edges(groupId);
      for (const h of freshHubs(this.hubs(live), now)) {
        if (h.key === live.session.myKey || listed.has(h.key) || this.hubDead(groupId, live, h, now)) continue;
        const id = edges.get(h.key);
        if (!id) { if (live.hub) live.expect.add(h.key); }
        else if (!this.host.linkReady(id, 2)) this.host.expectPeer?.(id);
      }
    }
    live.head = readBeaconHead(keys, records ?? []);
    live.beaconAt = now;
    this.noteHubs(live, now);
    return true;
  }

  /**
   * The newest message frame I hold, for the beacon's head (WISP 903 § Head): what a member's other profile on the
   * same device compares with what it took, to show that something new was said while it was not running.
   */
  private newestFrame(live: Live): CommunityHead | null {
    let newest: CommunityHead | null = null;
    for (const f of live.session.state.store) if (!newest || f.ts > newest.ts) newest = { s: f.s, e: f.e, h: f.h, n: f.n, ts: f.ts };
    return newest;
  }

  private async publishBeacon(groupId: string, live: Live, now: number, listed: boolean): Promise<void> {
    live.lastBeaconTry = now;
    const keys = beaconKeys(live.session.state.rv, groupId);
    // A hub with no edge up (back from a restart): its entry, read and written, is its way back (`wayBack`).
    const back = live.hub && this.wayBack(groupId, live);
    // Read this very tick already: what it said is what there is to merge with.
    let existing = live.beacon, head = live.head;
    if (live.lastBeaconRead !== now || live.beaconFailedAt === now) {
      // Read, merge, publish: without the read there is nothing to merge with, and publishing my entry alone would
      // erase every other hub's (each puts its own back only when it republishes, up to half a minute later).
      const read = await this.host.resolve(keys.identity.pubKeyZ32, !back, live.hub && !back, back).catch(() => undefined);
      if (read === undefined && live.session.roster.length > 1) throw new Error("The beacon could not be read; not published");
      const records = read ?? [];
      existing = live.hubClocks.inMyTime(readBeacon(keys, records), now); head = readBeaconHead(keys, records);
    }
    // Nobody drops a hub it does not know: a member behind on the roster would erase newer ones. Those it knows go first.
    const hubs = mergeBeacon(existing, live.session.myKey, listed ? { key: live.session.myKey, ts: now, load: this.beaconLoad(groupId, live, now), since: live.hubSince || now } : null, now, key => !this.gone(live, key), key => rosterHas(live.session.roster, key));
    // Nor a newer head: several hubs write this record in turn.
    const newest = newerHead(head, this.newestFrame(live), now);
    await this.host.publish(keys.identity, beaconRecords(keys, live.hubClocks.asWritten(hubs), newest), !back, live.hub && !back, back);
    live.beacon = hubs; live.head = newest;
    this.noteHubs(live, now);
    live.lastBeaconWrite = now; live.lastBeaconRead = live.beaconAt = now; live.beaconFailedAt = 0; live.beaconKnown = true;
  }

  /**
   * The beacon's hubs, less those the chain took out: hubs are members. Someone removed while its app was closed lists
   * itself there when it comes back, believing it is a member, until it is told (`wantFarewell`). A key my roster does
   * not have is nobody's hub here either (anyone holding the rendezvous secret can write one in), though it stays in the
   * beacon I write: a member behind on the roster must not erase the newest hubs.
   */
  private hubs(live: Live): Hub[] {
    // Asked many times a tick: worked out again only when the beacon, the chain or the leave requests moved.
    const top = live.session.top, leaves = live.session.state.pendingLeaves, memo = live.hubsMemo;
    if (memo && memo.beacon === live.beacon && memo.top === top && memo.leaves === leaves) return memo.hubs;
    const hubs = live.beacon.filter(h => !this.gone(live, h.key) && rosterHas(live.session.roster, h.key));
    live.hubsMemo = { beacon: live.beacon, top, leaves, hubs };
    return hubs;
  }

  /**
   * Out of the group, or leaving it: a hub whose signed leave request I hold is no hub, before its leave is committed
   * too. Its app said it goes and closed its edges. Counted as a hub, it was dialled again by the hubs left behind (an
   * edge whose app is gone looks fast for it, and so held their other requests to the share they get while a link
   * signals: their lobby went unread and their beacon entry unwritten for minutes), kept at the door, and written back
   * into the beacon (CLI daemons on local relays, 2026-10-03).
   */
  private gone(live: Live, key: string): boolean {
    const s = live.session;
    if (s.wasRemoved(key)) return true;
    // Not the admin's (a hand-over crossed its leave): no commit takes it out, and its app hands the role on over this
    // edge. Nor that of the member who handed it the role, whose leave waits for it (`commitPendingLeaves`): the new
    // admin's app may reach the group only through it.
    if (key === s.admin || !s.state.pendingLeaves.some(r => r.s === key)) return false;
    const cp = s.state.checkpoint;
    const roleGiver = [...s.state.chain.slice(cp ? 1 : 0)].reverse().find(c => c.k === "role")?.by ?? cp?.handovers[cp.handovers.length - 1]?.by;
    return !(s.state.pendingLeaves.some(r => r.s === s.admin) && roleGiver === key);
  }

  /** Out of the group by its own leave (it signed the request), not removed: its app knows it went. */
  private leftItself(live: Live, key: string): boolean {
    return live.session.outKind(key) === "leave";
  }

  /**
   * A frame goes on an edge to a member; to someone the chain took out, only the commit that took it out. What the
   * group says (`said`: a frame of mine for everyone, or one a hub relays) goes to the members of the roster only:
   * a key no commit names hears none of it, and one let in on a branch that lost hears the commits.
   */
  private mayHear(live: Live | undefined, key: string, frame: object, said = false): boolean {
    const f = frame as { t?: unknown; commit?: { k?: unknown; s?: unknown } };
    if (live?.session.wasRemoved(key)) return f.t === "group-commit" && (f.commit?.k === "remove" || f.commit?.k === "leave") && f.commit.s === key;
    // One whose signed leave I hold: its app has left, and follows only the chain (and the leaves said) a while.
    if (live && said && this.gone(live, key)) return f.t === "group-commit" || f.t === "group-leave";
    if (!live || !said || rosterHas(live.session.roster, key)) return true;
    return f.t === "group-commit" && live.session.isRecentMember(key);
  }
  /** The edges of the group that may hear `frame`, said to everyone. */
  private hearers(groupId: string, frame: object): [string, string][] {
    const live = this.live.get(groupId);
    return [...this.host.edges(groupId)].filter(([key]) => this.mayHear(live, key, frame, true));
  }

  /** As a hub: someone the chain took out is asking (in my lobby, or listing itself as a hub). An edge to tell it, within bounds. */
  private wantFarewell(groupId: string, live: Live, key: string, now: number): void {
    if (key === live.session.myKey || live.farewells.has(key) || now < (live.farewellQuiet.get(key) ?? 0)) return;
    if (live.farewells.size >= FAREWELL_EDGES || this.capacity(groupId, live, now) <= 0) return;
    live.farewells.set(key, { since: now });
    if (!this.host.edges(groupId).has(key)) live.expect.add(key);
  }

  /** Farewell edges end: told a moment ago, never came, or back in the group; and a hub no more keeps none. */
  private endFarewells(live: Live, now: number): void {
    for (const [key, f] of live.farewells) {
      const back = !live.session.wasRemoved(key);
      if (!back && live.hub && (f.told ? sinceLast(f.told, now) < FAREWELL_LINGER_MS : sinceLast(f.since, now) < FAREWELL_WAIT_MS)) continue;
      live.farewells.delete(key);
      if (!back) live.farewellQuiet.set(key, now + (f.told ? FAREWELL_TOLD_MS : FAREWELL_RETRY_MS));
    }
    // A quiet set before the device clock went back holds at most its longest span from now, not that plus the step.
    for (const [key, until] of live.farewellQuiet) if (until <= now) live.farewellQuiet.delete(key); else if (until > now + FAREWELL_TOLD_MS) live.farewellQuiet.set(key, now + FAREWELL_TOLD_MS);
    for (const [key, at] of live.farewellSaid) if (sinceLast(at, now) >= FAREWELL_SAY_MS) live.farewellSaid.delete(key);
  }

  /**
   * As a hub: a key no commit I hold names is asking in my lobby. It may be a member ahead of me on the roster, who needs
   * the edge for me to find out (its answer to my `group-sync` carries the commit); or nobody, since whoever was once
   * given the group's rendezvous secret can write a key there. An edge, within bounds, that is no member's: it takes
   * no place among my members, and nothing the group says goes on it (`mayHear`).
   */
  private wantAhead(groupId: string, live: Live, key: string, now: number): void {
    if (live.ahead.has(key) || now < (live.aheadQuiet.get(key) ?? 0)) return;
    if (live.ahead.size >= AHEAD_EDGES || this.capacity(groupId, live, now) <= 0) return;
    live.ahead.set(key, { since: now });
    if (!this.host.edges(groupId).has(key)) live.expect.add(key);
  }

  /** Those edges end: a commit named the key (a member of mine now, or out), it never came, or its moment is over; and a hub no more keeps none. */
  private endAhead(groupId: string, live: Live, now: number): void {
    const edges = this.host.edges(groupId);
    for (const [key, a] of live.ahead) {
      const member = rosterHas(live.session.roster, key), named = member || live.session.wasRemoved(key);
      if (!named && live.hub) {
        const id = edges.get(key);
        if (!a.up && id && this.host.linkReady(id, 2)) a.up = now;
        if (a.up ? sinceLast(a.up, now) < AHEAD_LINGER_MS : sinceLast(a.since, now) < AHEAD_WAIT_MS) continue;
      }
      live.ahead.delete(key);
      if (!named) live.aheadQuiet.set(key, now + (a.up ? AHEAD_HEARD_MS : AHEAD_RETRY_MS));
      else if (member && live.hub && live.members.size < this.capacity(groupId, live, now)) live.members.set(key, now);
    }
    for (const [key, until] of live.aheadQuiet) if (until <= now) live.aheadQuiet.delete(key); else if (until > now + AHEAD_HEARD_MS) live.aheadQuiet.set(key, now + AHEAD_HEARD_MS);
  }

  /**
   * Someone the chain took out says where it is (`group-sync`): it is handed the commits up to the one that took it
   * out, and nothing else (`CommunitySession.farewell`). Nothing else it says is heard.
   */
  private sayFarewell(groupId: string, live: Live, key: string, sync: Record<string, unknown>): void {
    const now = this.now(), linkId = this.host.edges(groupId).get(key);
    if (!linkId || sinceLast(live.farewellSaid.get(key) ?? -Infinity, now) < FAREWELL_SAY_MS) return;
    const frames = live.session.farewell(key, sync);
    if (!frames.length) return;
    live.farewellSaid.set(key, now);
    try { for (const frame of frames) this.host.sendOnLink(linkId, frame); } catch { return; /* down: it asks again */ }
    const waited = live.farewells.get(key);
    if (waited) waited.told = now;
    traceJoin(groupId, "farewell.sent");
  }

  private noteHubs(live: Live, now: number): void {
    for (const h of freshHubs(this.hubs(live), now)) live.seenHubs.set(h.key, now);
    for (const [key, at] of live.seenHubs) if (now - at > HUB_GRACE_MS) live.seenHubs.delete(key);
  }
  private recentHub(live: Live, key: string): boolean { return this.now() - (live.seenHubs.get(key) ?? -Infinity) <= HUB_GRACE_MS; }

  /** A member asks a hub for an edge: its key in the hub's lobby, and its side of the edge started. */
  private async askHub(groupId: string, live: Live, hub: string, now: number): Promise<void> {
    const keys = lobbyKeys(live.session.state.rv, groupId, hub);
    // Asking for an edge, as a knock asks to be let in: not held back while my links signal (`PkarrRequestOptions.door`).
    // A member whose hub's app was killed dials it again and looks fast for the next hub's side, both for a while: held
    // to that share, its request went out 40 s after it picked the next hub (CLI daemons, 2026-10-03). With no edge up, it
    // is my way back (`wayBack`).
    const back = this.wayBack(groupId, live);
    const existing = readLobby(keys, (await this.host.resolve(keys.identity.pubKeyZ32, !back, !back, back)) ?? []);
    // Dated by the hub's clock, where mine differs: the hub reads its lobby by its own, and so do the members that write there.
    const theirs = now - live.hubClocks.ahead(hub);
    await this.host.publish(keys.identity, lobbyRecords(keys, mergeLobby(existing, { key: live.session.myKey, ts: theirs }, theirs)), !back, !back, back);
    // The lobby keeps whole seconds: my request reads back as the second it was written in.
    (live.lobbyChecks ??= new Map()).set(hub, { at: now + LOBBY_CHECK_MS + Math.floor(this.random() * LOBBY_CHECK_JITTER_MS), ts: Math.floor(theirs / 1000) * 1000 });
    traceJoin(groupId, "lobby.written");
  }

  /**
   * My request is not in the hub's lobby any more (`LOBBY_CHECK_MS`). With room for it ("room"): another member's write,
   * made from a reading from before mine, dropped it. Full ("full"): the newer requests pushed it out, and asking again
   * at once would push out one of them before the hub read it, so it waits for the hub's next reading. Many members a
   * closed hub carried ask the hub left in the same second; with 6 places, the rest waited for the 20 s refresh while the
   * lobby held requests the hub had already taken, and were cut off for up to 115 s (CLI daemons, 2026-10-19). A read
   * that fails says nothing, and the usual refresh asks again.
   */
  private async lobbyLost(groupId: string, live: Live, hub: string, ts: number): Promise<"room" | "full" | false> {
    const keys = lobbyKeys(live.session.state.rv, groupId, hub);
    const records = await this.host.resolve(keys.identity.pubKeyZ32, true, true).catch(() => undefined);
    if (records === undefined) return false;
    const entries = readLobby(keys, records ?? []);
    if (entries.some(e => e.key === live.session.myKey && e.ts >= ts)) return false;
    traceJoin(groupId, "lobby.lost");
    return entries.length < COMMUNITY_TOPOLOGY.lobbyEntries ? "room" : "full";
  }

  private async pollLobby(groupId: string, live: Live, now: number): Promise<void> {
    const keys = lobbyKeys(live.session.state.rv, groupId, live.session.myKey);
    // With no edge up, where my members ask is my way back (`wayBack`).
    const back = this.wayBack(groupId, live);
    const entries = readLobby(keys, (await this.host.resolve(keys.identity.pubKeyZ32, !back, !back && this.doorBusy(groupId, live, now), back).catch(() => null)) ?? []);
    // Held back by the relays' budget, the read answered the lobby as I last read it: read again when the hold ends. At
    // the next turn (30 s while nobody asked), the members of a hub that closed, asking here, waited that long more; at
    // the busy pace, each read 6 s apart fell in a new hold and answered the lobby as it was 20-40 s before (CLI daemons,
    // 2026-10-20).
    const held = this.host.readHeldBackFor?.(keys.identity.pubKeyZ32);
    live.lobbyHeldUntil = held !== undefined && held > 0 ? now + held : undefined;
    for (const { key, ts } of entries) {
      // A member of the roster gets its edge. A key no commit names may be a member ahead of me on the roster, or one
      // whose admission lost a race, and needs an edge to find out: for a moment, and no member's (`wantAhead`).
      if (now - ts > COMMUNITY_TOPOLOGY.lobbyFreshMs || key === live.session.myKey) continue;
      // Someone the chain took out, asking as a member would: it does not know. Told, and nothing more (`wantFarewell`).
      if (live.session.wasRemoved(key)) { if (ts + FAREWELL_SKEW_MS > (live.session.outAt(key) ?? Infinity)) this.wantFarewell(groupId, live, key, now); continue; }
      if (!rosterHas(live.session.roster, key)) { this.wantAhead(groupId, live, key, now); continue; }
      // Someone is asking: not the moment to step down.
      live.emptySince = now;
      if (!live.members.has(key) && live.members.size >= this.capacity(groupId, live, now)) continue;
      if (!live.members.has(key)) {
        traceJoin(groupId, "lobby.seen", { age: now - ts });
        live.lobbyBusyUntil = now + this.timings.lobbyBusyMs;
        // Asked a moment ago: its side of the edge is looking for mine, so mine looks fast for it too.
        if (now - ts < LOBBY_EXPECT_MS && !this.host.edges(groupId).has(key)) live.expect.add(key);
      }
      live.members.set(key, Math.max(live.members.get(key) ?? 0, now));
    }
  }

  /** Every edge I want exists, and no other: hubs to hubs and to their members, members to their hubs. */
  private async reconcile(groupId: string, live: Live, now: number): Promise<void> {
    const s = live.session, me = s.myKey, existing = this.host.edges(groupId);
    const wanted = new Set<string>();
    if (s.status === "active") {
      if (live.hub) {
        this.shed(groupId, live, now);
        for (const h of freshHubs(this.hubs(live), now)) if (h.key !== s.myKey && !this.hubDead(groupId, live, h, now)) wanted.add(h.key);
        for (const key of live.members.keys()) wanted.add(key);
        for (const key of live.farewells.keys()) wanted.add(key);
        for (const key of live.ahead.keys()) wanted.add(key);
      } else for (const key of live.myHubs) wanted.add(key);
      // An edge that is up stays while its other end still counts on it, or was a hub a moment ago:
      // one reading of the beacon that missed a hub must not cut the group in two.
      // Not one whose leave I hold: its app follows the chain a while after it left, and keeps its side open.
      for (const [key, id] of existing) if (this.host.linkReady(id, 2) && (live.members.has(key) || this.recentHub(live, key)) && !this.gone(live, key)) wanted.add(key);
      // The admin whose leave I hold (a hand-over crossed its leave): its app follows the chain to hand the role on, and
      // one closed or started again meanwhile comes back over the edge it had (`resumeLeft`). Closed once it was down a
      // minute, the role stayed with a departed key for good. Kept while that app may still follow (`LEFT_FOLLOW_MS`).
      const held = s.admin !== me && s.state.pendingLeaves.some(r => r.s === s.admin) ? s.admin : undefined;
      if (live.adminLeft?.key !== held) live.adminLeft = held ? { key: held, since: now } : undefined;
      if (held && existing.has(held) && now - live.adminLeft!.since <= LEFT_FOLLOW_MS) wanted.add(held);
    }
    // An app of my last run whose edge is not up was closed too, and may be back any moment: looked for fast a while
    // (`restartedUntil`), as a hub looks for a member it dropped (`MEMBER_BACK_MS`), which a restart forgets. Not one whose
    // beacon entry moved since my first reading: its app runs, and our edge comes up as links reopen. No edge is up this
    // early after a restart, so the window started on nearly every one, the others' apps running: a hub of 5 communities
    // read its lobbies 50 times a minute, against a budget of 20, and an app reloaded every half minute never left the
    // window (bug hunt 1118, 2026-11-17). Nor is an entry's age enough: one closed with mine half a minute ago is still
    // listed when I am back, and the window waits until a reading finds it stale (else that app, back later, waited 61 s),
    // or until it would be gone from the door, the readings failing. A member is never listed: its key counts only while
    // no other hub is listed fresh (one is, and the community runs: that hub's own key decides), else a hub whose edges
    // went to members started the window on every restart all the same.
    if (live.restartKeys && live.beaconKnown) {
      const hubUp = this.hubs(live).some(h => h.key !== s.myKey && live.beaconAt - h.ts < COMMUNITY_TOPOLOGY.beaconEveryMs * 1.5);
      for (const [key, first] of live.restartKeys) {
        const id = existing.get(key), ts = live.beacon.find(h => h.key === key)?.ts;
        if ((id && this.host.linkReady(id, 2)) || (first && ts !== undefined && ts > first) || (ts === undefined && hubUp)) live.restartKeys.delete(key);
        else if (ts === undefined || live.beaconAt - ts >= COMMUNITY_TOPOLOGY.beaconEveryMs * 1.5 || now - ts >= COMMUNITY_TOPOLOGY.beaconFreshMs) { live.restartedUntil = now + MEMBER_BACK_MS; live.restartKeys.delete(key); }
        else if (!first) live.restartKeys.set(key, ts);
      }
      if (!live.restartKeys.size) live.restartKeys = undefined;
    }
    // Back after a restart: an edge of the last run stays a while, since its other end is likely looking for this app
    // (and, once up, carries the catch-up). Closed as the fresh topology's first pick did not name it, it was one about
    // to come up (2026-09-29).
    // A hub back after a restart keeps a few of its edges to members, not all of them: each costs 8-10 of its relays'
    // 60 requests a minute to come up, and with 14 signaling at once none came up in its first minute. Its members waited
    // a minute for it, then one more on the hub they asked next, then 6 of them stepped up as hubs with nobody on them
    // (36 members, 230 s until all were back, 2026-11-13). The others' edges close (their side hears this app's goodbye)
    // and they ask another hub at once, so two hubs bring the edges up side by side.
    if (!live.restoredTrimmed && live.beaconKnown) {
      live.restoredTrimmed = true;
      const hubs = new Set(freshHubs(this.hubs(live), now).map(h => h.key));
      let kept = 0;
      for (const key of [...live.restored.keys()]) {
        const id = existing.get(key);
        if (hubs.has(key) || (id && this.host.linkReady(id, 2))) continue;
        if (++kept > RESTORED_MEMBER_EDGES) live.restored.delete(key);
      }
    }
    for (const [key, since] of live.restored) {
      if (!since) live.restored.set(key, now);
      if (!existing.has(key) || now - (since || now) >= RESTORED_EDGE_MS || s.wasRemoved(key)) live.restored.delete(key);
      else wanted.add(key);
    }
    for (const [key, id] of existing) if (!wanted.has(key)) await this.host.closeEdge(id);
    // Expected and no edge wanted to it: none will open, and kept, I would go on letting it in (`admitting`) for good.
    for (const key of live.expect) if (!wanted.has(key)) live.expect.delete(key);
    for (const key of wanted) if (!existing.has(key) && key !== s.myKey) {
      const expect = live.expect.delete(key);
      try { await this.host.openEdge(s.state, key, expect); if (expect) live.awaited.set(key, now); } catch { /* next tick */ }
    }
  }

  /** As a hub: did the edge to another hub that was up drop since the last tick? (And since when each is down.) */
  private hubDropped(groupId: string, live: Live, others: Hub[], now: number): boolean {
    const edges = this.host.edges(groupId), up = (live.hubPeersUp ??= new Set()), down = (live.hubPeersDown ??= new Map());
    let dropped = false;
    for (const key of new Set([...up, ...others.map(h => h.key)])) {
      const id = edges.get(key);
      if (id && this.host.linkReady(id, 2)) { up.add(key); down.delete(key); }
      else if (up.delete(key)) { dropped = true; down.set(key, now); }
    }
    for (const [key, since] of down) if (now - since > HUB_GRACE_MS) down.delete(key);
    return dropped;
  }

  /**
   * As a hub: another hub whose edge to me dropped `hubWaitMs` ago, that has not republished its beacon entry since and
   * has not shown itself back: its app was killed (or closed for good). Not dialled any more, as its members stop
   * dialling it after the same wait. My side of the edge dialled it again at once and looked fast for it while its entry
   * stayed fresh, up to 90 s: on relays that spent a third of this hub's requests while the edges its members needed
   * were signaling (CLI daemons, 2026-10-03). Dialled again once its entry moves.
   */
  private hubDead(groupId: string, live: Live, hub: Hub, now: number): boolean {
    const since = live.hubPeersDown?.get(hub.key);
    if (since === undefined || now - since <= this.timings.hubWaitMs || hub.ts > since) return false;
    const id = this.host.edges(groupId).get(hub.key);
    return !(id && this.host.linkBack?.(id));
  }

  /**
   * Letting someone in: an entry session of mine, or the edge to someone I just let in, is not up yet,
   * or was a moment ago. The two links of an admission spend a good part of the minute's relay budget
   * signaling; the reads that can wait leave them the rest a while.
   */
  private admitting(groupId: string, live: Live, now: number): boolean {
    const entries = this.host.entries(groupId), edges = this.host.edges(groupId);
    const down = (id: string | undefined) => !id || !this.host.linkReady(id, 2);
    return now - live.admittedAt < ADMITTED_QUIET_MS || [...live.pendingEntries.keys()].some(key => down(entries.get(key))) || [...live.expect].some(key => down(edges.get(key)));
  }

  /**
   * As a hub: someone is coming in, or about to. I am letting someone in, the link was just shown, a crowd fills the
   * bell, or members ask in my lobby (a hub just left, say). Then my reads of the bell, the beacon and my lobby go as
   * the door's (`PkarrRequestOptions.door`): not held back while links signal. Otherwise they give way to the links
   * that signal, my edges in my other communities first: an app that was a hub of 4 communities on one relay (8 on
   * two) spent its relays' background share on reads that each said nobody was there, and its edges, whose signaling
   * had what was left, stayed down 10 minutes and more in some of them (CLI daemons, 2026-10-13).
   */
  private doorBusy(groupId: string, live: Live, now: number): boolean {
    return live.hub && (now < live.warmUntil || now < live.crowdUntil || now < live.lobbyBusyUntil || this.admitting(groupId, live, now));
  }

  /**
   * A member with no edge up in this community: its first reading of the beacon (who the hubs are) and its request in a
   * hub's lobby are its way back, and go within the relays' allowance for it (`PkarrRequestOptions.back`), not as
   * background looks. Those wait for every link that signals and every chat's look: a web app opened with 30 chats whose
   * contacts were online read none of its 5 communities' beacons in 3 minutes, dropped the edges of its last run at 60 s,
   * and got no community line, neither those written while it was closed nor new ones (bug hunt, 2026-10-13). Nor as a
   * group edge's signaling: the edges of its 15 groups, all offering at once, spent that allowance in the first second,
   * and the beacons were read a minute later or not at all (bug hunt, 2026-10-14). Bounded: the reading is asked again
   * only when refused, and a hub that does not take me is given up after its wait (`hubWaitMs`).
   *
   * A hub with no edge up too (an app back from a restart steps up at once where it was one, before any edge is up): its
   * beacon entry, read and written, and its reading of its lobby. As background looks, a daemon back as the hub of its 5
   * communities while its 30 chats signaled got back into them one at a time, 4 to 10 minutes, one not at all in 16: its
   * entry went unwritten, the other hubs took it for gone (`hubDead`) and its members asked them (bug hunt, 2026-10-14).
   * Not a hub alone in the beacon: nobody carries the group without it, and its door's looks stay background ones.
   *
   * Alone as my last reading of the beacon said, and only while that reading is fresh. One that aged out says nothing of
   * now: judged by my clock against it, every hub it listed went stale, and I was alone. An app back from a restart as a
   * member of a community whose hubs did not list it read the beacon once (its way back); its edge stayed down while its
   * other links took its relays' budget, its reading aged out, it stepped up as a hub "alone", and its readings and its
   * entry went as background looks the relays held: it never read the beacon again, nobody listed it, and it was not
   * back in that community in 10 minutes (bug hunt, 2026-10-17).
   */
  private wayBack(groupId: string, live: Live): boolean {
    const read = live.beaconAt, now = this.now();
    if (live.hub && now - read < COMMUNITY_TOPOLOGY.beaconFreshMs && !freshHubs(this.hubs(live), read).some(h => h.key !== live.session.myKey)) return false;
    return ![...this.host.edges(groupId).values()].some(id => this.host.linkReady(id, 2));
  }

  /**
   * Which knock records to read now (none, most of the time): every one at once the first time
   * (a hub just elected, an app back, a change of door), since a knock left while nobody was at the
   * door may be in any; then the door the bell, and the others in turn; the other hubs one in turn, slowly.
   */
  private knockRecordsToRead(live: Live, door: boolean, busy: boolean, now: number): number[] {
    // (While letting someone in, the link was just shown or members ask in my lobby, the other records wait.)
    if (!live.knocksScanned) {
      live.knocksScanned = true;
      live.lastKnockPoll = live.lastShardPoll = now;
      // Someone may be knocking this very moment (told to wait for a member's app): the bell faster a little while.
      if (door) live.warmUntil = Math.max(live.warmUntil, now + this.timings.knockWarmMs / 3);
      return Array.from({ length: KNOCK_SHARDS }, (_, n) => n);
    }
    const crowd = now < live.crowdUntil;
    // A door with nobody coming in shares its pace with the other communities I am a hub of (`sharing`), never slower
    // than the other hubs look: a knock is seen within seconds still, and the door of 4 does not spend what 4 doors would.
    const every = !door ? this.timings.otherHubKnockPollMs : busy && !crowd ? this.timings.knockBusyPollMs
      : now < live.warmUntil ? this.timings.knockWarmPollMs : Math.min(this.timings.knockPollMs * this.sharing.hubs, this.timings.otherHubKnockPollMs);
    if (sinceLast(live.lastKnockPoll, now) < every) return [];
    live.lastKnockPoll = now;
    if (!door) return [live.knockCursor = (live.knockCursor + 1) % KNOCK_SHARDS];
    // The link was just shown: one or two people open it, and they knock in the bell (the rest waits a little).
    if (!crowd && (sinceLast(live.lastShardPoll, now) < this.timings.knockShardPollMs || busy || now < live.warmUntil || now < live.lobbyBusyUntil)) return [KNOCK_BELL];
    live.lastShardPoll = now;
    live.knockCursor = live.knockCursor % (KNOCK_SHARDS - 1) + 1;
    return [KNOCK_BELL, live.knockCursor];
  }

  /**
   * Back after a while away, the door waits until I caught up, as an app back from a restart does (it reads the beacon and
   * syncs before it is a hub): what changed meanwhile (the admin replaced the link, took someone out) is not known yet,
   * and a knock answered now let someone in on a link replaced while I was away, with the group's secrets. Caught up:
   * a member said where it is since I went (`group-sync`) and I hold that (its commits come with or before the answer to
   * mine); or, nobody to ask (no other hub listed, no edge up), a reading of the beacon since I am back. And after as long
   * as an entry stays fresh in any case, as an app's first reading is not waited for longer (`readBeacon`).
   */
  private doorHeld(groupId: string, live: Live, now: number): boolean {
    const back = live.back, s = live.session;
    if (!back) return false;
    const synced = [...live.syncHeads ?? []].some(([h, at]) => at > back.since && s.holds(h));
    const alone = s.roster.length === 1 || (live.beaconAt >= back.at && !freshHubs(this.hubs(live), now).some(h => h.key !== s.myKey)
      && ![...this.host.edges(groupId).values()].some(id => this.host.linkReady(id, 2)));
    if (!synced && !alone && now - back.at < COMMUNITY_TOPOLOGY.beaconFreshMs) return true;
    live.back = undefined;
    return false;
  }

  private async answerKnocks(groupId: string, live: Live, now: number, busy: boolean): Promise<void> {
    const s = live.session;
    // No door duty on a device whose admin work is off (WISP 06 § Forced takeover): the other hubs answer in turn.
    if (!s.adminWork || !s.entryKey || !s.state.entry.seedB64) return;
    if (this.doorHeld(groupId, live, now)) return;
    // Full: a knock is answered all the same, with `group-full` (`entryReady`), at most every `FULL_TELL_MS` per joiner.
    // By the door alone, not the other hubs in turn: each keeps its own count, and two told the joiner twice as often.
    const full = s.roster.length >= COMMUNITY_LIMITS.members, held = admissionsHeld(s);
    for (const [key, at] of live.fullTold) if (now - at >= FULL_TELL_MS) live.fullTold.delete(key);
    const link = { g: groupId, host: s.entryKey };
    // The hubs that take turns at the door: listed lately and settled, the same set for every hub that
    // reads the beacon (a closed app stays listed until its entry goes stale; a new hub waits a minute). A hub
    // with no other in sight is the door at once, before its own entry is listed: a new group's first hub, whose
    // beacon write waited for the relays' budget while another group's link signaled, answered no knock for a minute.
    // Not a hub of a few seconds that knows of another (the one that let it in, whose entry may be the one held back):
    // both at the door alone answered the same knocks, and two joiners let in by each forked the chain.
    const known = [...live.seenHubs.keys()].filter(key => key !== s.myKey && this.recentHub(live, key) && !this.gone(live, key));
    const hubs = doorHubs(this.hubs(live), now, s.myKey, { since: live.hubSince, known });
    if (!hubs.includes(s.myKey)) return;
    const door = [...hubs].sort()[0], doorSig = [...hubs].sort().join(",");
    // Just became the door (the one before went): whatever knocked meanwhile, in any record.
    if (live.doors !== doorSig) { if (door === s.myKey && live.doors) live.knocksScanned = false; live.doors = doorSig; }
    const records = this.knockRecordsToRead(live, door === s.myKey, busy, now);
    if (!records.length) return;
    let failed = 0, heldBack = 0;
    const open = door === s.myKey && this.doorBusy(groupId, live, now);
    // The door's bell goes before the background looks of every community, someone coming in or not (`KNOCK_BELL_SHARE`).
    const read = await Promise.all(records.map(async n => {
      const record = knockRecord(link, n), key = knockIdentity(record).pubKeyZ32;
      const got = await this.host.resolve(key, true, open && n === KNOCK_BELL, false, door === s.myKey && n === KNOCK_BELL).catch(() => { failed++; return null; });
      // Held back by the relays' budget, the read answered the record as I last read it (`readHeldBackFor`): the trace
      // says so, where it said "0 knocks" for a record it had not read.
      if (got !== null && (this.host.readHeldBackFor?.(key) ?? 0) > 0) heldBack++;
      return readKnocks(record, got ?? [], now);
    }));
    traceJoin(groupId, "knock.read", { records: records.length, knocks: read.flat().length, ...(failed ? { failed } : {}), ...(heldBack ? { held: heldBack } : {}) });
    const bell = records.indexOf(KNOCK_BELL);
    if (bell >= 0 && read[bell].filter(k => now - k.ts < KNOCK_TTL_MS).length >= BELL_FULL) live.crowdUntil = now + CROWD_MS;
    // A joiner that moved from the bell to its own record is in both for a while: its newest knock counts.
    const newest = new Map<string, number>();
    for (const { key, ts } of read.flat()) newest.set(key, Math.max(ts, newest.get(key) ?? 0));
    const knocks = [...newest].map(([key, ts]) => ({ key, ts }));
    for (const { key, ts } of knocks) {
      // (My own knock: a member that opened the link again to check it is still in. Another hub answers it, not me.)
      if (now - ts > KNOCK_TTL_MS || this.refused.has(key) || live.pendingEntries.has(key) || key === link.host || key === s.myKey) continue;
      // Still knocking means still waiting: a joiner stops once its entry session is up. Only those count
      // for a fallback, and for a member of the roster (its welcome was lost), only well after its admission.
      const stillKnocking = now - ts < 2 * this.timings.slowKnockMs;
      if (rosterHas(s.roster, key)) {
        if (!stillKnocking || ts < this.addedAt(s, key) + this.timings.knockFallbackMs) continue;
      } else if (full ? door !== s.myKey || live.fullTold.has(key) : held) continue;
      // Turns count from when this knock was first seen with the current set of hubs at the door: when
      // that set changes (the door's app closed), the new door answers at once instead of waiting a turn.
      const seen = live.knocksSeen.get(key);
      const changed = !!seen && seen.doors !== doorSig;
      // One first seen later than now was seen before the device clock was set back: seen now, so its turns start again
      // at the door (counted from the future, its turn came out negative, nobody's, and this hub left it for that long).
      const first = seen && !changed && seen.first <= now ? seen.first : now;
      live.knocksSeen.set(key, { first, doors: doorSig, changed: changed || !!seen?.changed });
      // After a change of doors, the hub that was the door may still be letting this joiner in: only a
      // joiner still knocking (it stops once it sees a member's side) is answered again.
      if (live.knocksSeen.get(key)!.changed && now - ts > 15_000) continue;
      // One door: the hub with the lowest key answers, so admissions are one after the other and
      // rarely race. Two hubs answering one joiner at once would collide on the same entry session
      // (it derives from the link's entry key and the joiner's key, the same for every hub) and
      // neither would get through; so each attempt belongs to one hub, in turns of `KNOCK_SLOT_MS`:
      // the door first, then the others in the order they rank for this joiner, round again. A hub
      // opens only early in its turn and gives up before it ends, so turns never overlap.
      // A lone door has no turn to leave to another hub: it answers again as soon as its last attempt is over (a joiner
      // away when it answered, back after the attempt was given up, waited up to two minutes for the next turn).
      const waited = now - first, order = [door, ...rankHubs(key, hubs.filter(k => k !== door))];
      const turn = Math.floor(waited / KNOCK_SLOT_MS) % order.length, early = order.length === 1 || waited % KNOCK_SLOT_MS < KNOCK_SLOT_OPEN_MS;
      if (order[turn] !== s.myKey || !early || (waited >= KNOCK_SLOT_MS && !stillKnocking)) continue;
      if (live.pendingEntries.size >= MAX_PENDING_ENTRIES) break;
      // A hub whose connections have no room for the entry session (its budget, beside its members) lets the next hub in
      // turn answer. Not one that is only full of members (`hubCapacity`): an admission is a commit, and the newcomer
      // takes its edge from a hub with room, as from any member who let it in with none. Its hub full, an admin that
      // left the door to the others let nobody in: they, all members, stopped at the admissions the admin's absence
      // allows them (`memberAdmissions`), and a community whose admin kept its app open stopped growing (bug hunt,
      // 2026-11-07: at 64 members, 25 of 50 let in, the rest waiting for good). A full member's hub left each joiner to
      // the next hub's turn, two minutes on, often as full: past about 100 members, one to three let in a minute.
      if (this.room(groupId, live, now) <= live.members.size) break;
      // Door duty only on the device a fresh turn read says is the active one (WISP 06 § When a device checks). A stale
      // read is read again in the background, and this knock waits for the next turn of the door: the tick never waits.
      if (this.host.adminTurn && !(await this.host.adminTurn(groupId, { wait: false }))) break;
      live.pendingEntries.set(key, now);
      live.invitedAt?.delete(key);
      live.doorKey = link.host;
      traceJoin(groupId, "knock.seen", { age: now - ts, turn });
      try { await this.host.openEntry(link, "host", s.state.entry.seedB64, key); } catch { live.pendingEntries.delete(key); }
    }
    for (const [key, { first }] of live.knocksSeen) if (now - first > 2 * KNOCK_TTL_MS) live.knocksSeen.delete(key);
  }

  /** When the chain last added this member (0: never). */
  private addedAt(s: CommunitySession, key: string): number {
    return [...s.state.chain].reverse().find(c => c.k === "add" && c.s === key)?.ts ?? 0;
  }

  /** Leave requests: the door commits them (see `answerKnocks`); any hub after a while. */
  private async commitLeaves(live: Live, otherHubs: string[], now: number): Promise<void> {
    const s = live.session;
    if (!s.state.pendingLeaves.length) return;
    const mine = [s.myKey, ...otherHubs].sort()[0] === s.myKey;
    const since = (live as Live & { leavesSince?: number }).leavesSince ??= now;
    if (mine || now - since > this.timings.knockFallbackMs) { await s.commitPendingLeaves(now); (live as Live & { leavesSince?: number }).leavesSince = undefined; }
  }

  /**
   * Leaves (or refreshes) my knock: in the bell while it has room, in my own record once a crowd has
   * filled it. The first one goes out at once; refreshes are background requests, and keep my side of
   * the entry session looking fast while I still expect a member to answer soon.
   *
   * "The first" is the first of this run that the relays took (`knocked`), not the first tried: a knock the relays'
   * budget refused is tried again as one, every `UNKNOCKED_RETRY_MS`. Taken for a refresh, it went as a background
   * request, every `knockMs`, and background requests are held to a few a minute while a link of this app signals: its
   * own entry session, looking fast for the door's answer. A CLI that was the door of another community, its budget
   * spent, never knocked at all (groupCompat, with the budget scaled down to 12 requests a minute).
   */
  private async knock(group: StoredGroup, now = this.now()): Promise<void> {
    const joining = group.joining!;
    const first = !this.knocked.has(group.id);
    this.lastKnock.set(group.id, now);
    // The first knock of this run too: after a restart the entry session starts again at the background pace, and the
    // door's side, opened on this knock, waited up to half a minute for its answer.
    if (first || now - joining.since < this.timings.patienceMs) this.host.expectPeer?.(joining.linkId);
    const me = identityFromSeedB64(joining.seedB64).pubKeyZ32, link = { g: group.id, host: joining.host };
    const started = Date.now();
    const read = async (n: number) => { const record = knockRecord(link, n); return { record, knocks: readKnocks(record, (await this.host.resolve(knockIdentity(record).pubKeyZ32, !first)) ?? [], now) }; };
    // The write of the last knock was refused (the relays' budget): this one writes what that one read. The budget keeps
    // the next request it frees for that write (`WRITE_FIRST_MS`) and holds reads back meanwhile, so a read first was
    // refused, the knock with it, and the write went a retry later, or later still if a read took the request it waited for.
    const kept = this.knockRead.get(group.id);
    this.knockRead.delete(group.id);
    const reuse = kept && now - kept.at < this.timings.knockMs ? kept : undefined;
    let n: number, record: GroupEntryLink, knocks: Knock[];
    if (reuse) {
      n = reuse.n; knocks = reuse.knocks;
      record = knockRecord(link, n);
    } else {
      n = this.knockAt.get(group.id) ?? KNOCK_BELL;
      ({ record, knocks } = await read(n));
      if (n === KNOCK_BELL && !knocks.some(k => k.key === me) && knocks.filter(k => k.key !== me && now - k.ts < KNOCK_TTL_MS).length >= BELL_FULL) ({ record, knocks } = await read(n = ownKnockRecord(me)));
    }
    try {
      await this.host.publish(knockIdentity(record), knockRecords(record, mergeKnocks(knocks, { key: me, ts: now }, now)), !first);
    } catch (error) {
      this.knockRead.set(group.id, { n, knocks, at: reuse?.at ?? now });
      throw error;
    }
    this.knockAt.set(group.id, n);
    traceJoin(group.id, "knock.published", { ms: Date.now() - started, record: n, ...(reuse && { kept: true as const }) });
    // Who else is knocking in my record (their knock refreshed lately, as a hub counts it): the joining card says so,
    // since a wait behind others is not a link that stopped working.
    const others = knocks.filter(k => k.key !== me && now - k.ts < 2 * this.timings.slowKnockMs).length;
    const moved = (this.knockingWith.get(group.id) ?? 0) !== others;
    this.knockingWith.set(group.id, others);
    if (!this.knocked.has(group.id) || moved) { this.knocked.add(group.id); this.host.emit(undefined, group.id); }
  }

  /**
   * Let in: my knock leaves the record I knocked in. It stayed there until it aged out, and someone opening the link in
   * the next minute read it as a person still waiting to be let in. Once, in the background; if it fails, it ages out.
   */
  private async unknock(link: GroupEntryLink, n: number, seedB64: string): Promise<void> {
    const me = identityFromSeedB64(seedB64).pubKeyZ32, record = knockRecord(link, n);
    const knocks = readKnocks(record, (await this.host.resolve(knockIdentity(record).pubKeyZ32, true)) ?? []);
    if (!knocks.some(k => k.key === me)) return;
    await this.host.publish(knockIdentity(record), knockRecords(record, knocks.filter(k => k.key !== me)), true);
  }

  /**
   * The entry sessions this device runs for joiners go (it is no door any more). Its own, when it is knocking at the
   * link itself, stays: a hub taken out of the group that opened the link again at once had that session closed by
   * its next tick (it stops being a hub and a door there), and knocked for good with nothing for a member to answer on.
   */
  private async closeEntries(groupId: string): Promise<void> {
    const live = this.live.get(groupId), mine = this.stored.get(groupId)?.joining?.linkId;
    live?.pendingEntries.clear();
    live?.invitedAt?.clear();
    for (const linkId of this.host.entries(groupId).values()) if (linkId !== mine) await this.host.closeEdge(linkId);
  }

  // -- frames ----------------------------------------------------------------------------------

  /** An entry session of a community came up with groups v2 on both sides: the hub invites. */
  entryReady(groupId: string, linkId: string, peer: string): boolean {
    const live = this.live.get(groupId);
    if (!live?.pendingEntries.has(peer) || !live.session.isMember) return false;
    const s = live.session, now = this.now();
    // No room (WISP 903 § A full community): the joiner is told so, and knocks on at its slow pace until there is.
    if (s.roster.length >= COMMUNITY_LIMITS.members && !rosterHas(s.roster, peer)) {
      try { this.host.sendOnLink(linkId, { t: "group-full", v: 2, g: groupId, n: s.roster.length, max: COMMUNITY_LIMITS.members }); traceJoin(groupId, "full.sent"); } catch { /* it closed */ }
      live.pendingEntries.delete(peer);
      live.fullTold.set(peer, now);
      live.lingering.set(linkId, now + FULL_LINGER_MS);
      return true;
    }
    // Opened before the last admission members may sign went in: no invite the accept would refuse (`admissionsHeld`).
    if (!rosterHas(s.roster, peer) && admissionsHeld(s)) {
      live.pendingEntries.delete(peer);
      void this.host.closeEdge(linkId).catch(() => {});
      return true;
    }
    try { this.host.sendOnLink(linkId, live.session.inviteFrame()); traceJoin(groupId, "invite.sent"); } catch { /* it closed */ }
    (live.invitedAt ??= new Map()).set(peer, now);
    return true;
  }

  /** Admission frames on an entry session (either side). */
  async handleEntryFrame(linkId: string, frame: Record<string, unknown>): Promise<void> {
    const g = typeof frame.g === "string" ? frame.g : "";
    const group = this.stored.get(g);
    if (!group) return;
    switch (frame.t) {
      case "group-invite": {
        const joining = group.joining;
        if (!joining || joining.linkId !== linkId || typeof frame.admin !== "string" || !MEMBER_KEY.test(frame.admin)) return;
        // One admission at a time on this session: a second member answering the same knock waits its turn.
        if (joining.inviter && joining.inviter !== frame.admin && this.now() - (joining.invitedAt ?? 0) < ENTRY_LINGER_MS) return;
        joining.invitedAt = this.now();
        joining.inviter = frame.admin;
        this.toldFull.delete(g);
        joining.name = groupName(frame.name) ?? joining.name;
        joining.pieces = [];
        traceJoin(g, "invite.received");
        await this.store.putGroup(group);
        this.host.sendOnLink(linkId, { t: "group-accept", v: 2, g, key: identityFromSeedB64(joining.seedB64).pubKeyZ32 });
        this.host.emit(undefined, g);
        return;
      }
      case "group-full": {
        // No room yet: the knock goes on at its slow pace, and the page says why it waits. Numbers that cannot be (more
        // members than it holds, a size past the cap) are not shown.
        const joining = group.joining, { n, max } = frame;
        if (!joining || joining.linkId !== linkId || joining.inviter || !Number.isSafeInteger(n) || !Number.isSafeInteger(max)) return;
        if ((max as number) < 1 || (max as number) > COMMUNITY_LIMITS.members || (n as number) < 0 || (n as number) > (max as number)) return;
        this.toldFull.set(g, { n: n as number, max: max as number, at: this.now() });
        traceJoin(g, "full.received");
        this.host.emit(undefined, g);
        return;
      }
      case "group-accept": {
        const live = this.live.get(g);
        const peer = [...this.host.entries(g)].find(([, id]) => id === linkId)?.[0];
        if (!live || !peer || frame.key !== peer || !live.pendingEntries.has(peer)) return;
        // Opened through a link replaced since: nobody is admitted on it (the tick closes it).
        if (live.doorKey !== live.session.entryKey) return;
        // Opened before I went away: welcomed once I caught up (`doorHeld`), with the link as it is by then.
        if (this.doorHeld(g, live, this.now())) return;
        // Answered once: an invite sent again meanwhile (an accept slower than `ENTRY_LINGER_MS`) is not a second admission.
        if (live.accepting?.has(peer)) return;
        (live.accepting ??= new Set()).add(peer);
        live.invitedAt?.delete(peer);
        let welcome;
        // Already in the roster (their welcome was lost): the welcome again, with nothing committed.
        try { welcome = rosterHas(live.session.roster, peer) ? await live.session.rewelcome(peer) : await live.session.admit(peer, this.now()); }
        catch { live.pendingEntries.delete(peer); await this.host.closeEdge(linkId); return; }
        finally { live.accepting.delete(peer); }
        for (const piece of welcome) { try { this.host.sendOnLink(linkId, piece); } catch { /* the joiner knocks again */ } }
        traceJoin(g, "welcome.sent");
        live.pendingEntries.delete(peer);
        live.knocksSeen.delete(peer);
        live.lingering.set(linkId, this.now() + ENTRY_LINGER_MS);
        this.host.entryDone?.(linkId);
        live.admittedAt = this.now();
        // Its first hub is me (it knows): its edge at once, both sides looking fast, no lobby in between.
        if (live.hub && (live.members.has(peer) || live.members.size < this.capacity(g, live, this.now()))) {
          live.members.set(peer, this.now());
          if (!this.host.edges(g).has(peer)) live.expect.add(peer);
          await this.reconcile(g, live, this.now());
        }
        this.host.emit(undefined, g);
        return;
      }
      case "group-chain": {
        const joining = group.joining;
        if (!joining || joining.linkId !== linkId || !Array.isArray(frame.commits)) return;
        if (joining.pieces.length * COMMUNITY_LIMITS.chainPiece > COMMUNITY_LIMITS.chain) return;
        joining.pieces.push(frame);
        return;
      }
      case "group-welcome": {
        const joining = group.joining;
        if (!joining || joining.linkId !== linkId || !joining.inviter) return;
        // A long history is checked a slice at a time: the page draws and takes input meanwhile.
        const inviter = joining.inviter;
        const joined = await CommunitySession.joinPaced({ g, host: joining.host }, joining.pieces, frame, joining.seedB64);
        // Left, deleted, joined from another welcome or invited by another member while it was checked: not this one's turn.
        if (this.stored.get(g) !== group || group.joining !== joining || joining.linkId !== linkId || joining.inviter !== inviter) return;
        // The link was replaced (or turned off) while this entry was open: knocking at it again lets nobody in, so the
        // joiner is told and stops, until it opens the current link. A member checking it still is waits as before.
        if ("error" in joined && joined.error === LINK_REPLACED && !joining.check) { await this.linkReplaced(group); return; }
        if ("error" in joined) { joining.pieces = []; return; }
        traceJoin(g, "welcome.received");
        const before = this.live.get(g)?.session, again = !!before;
        const welcomeEpoch = joined.state.chain[joined.state.chain.length - 1].e;
        // A member that asked whether it still is one (`joinByLink`): the welcome names the admission it holds, so it
        // is, and what it has here stays. One that names another admission let it in again: taken, as a joiner's.
        if (before?.status === "active" && before.isMember) {
          const mine = (s: CommunityState) => {
            const cp = s.checkpoint;
            for (let i = s.chain.length - 1; i >= (cp ? 1 : 0); i--) {
              const c = s.chain[i];
              if ((c.k === "add" && c.s === before.myKey) || (!cp && c.k === "create" && c.by === before.myKey)) return communityCommitHash(c);
            }
            return cp?.admitted[before.myKey];
          };
          const nowMine = mine(joined.state);
          if (nowMine !== undefined && nowMine === mine(before.state)) { await this.endCheck(group); return; }
          // Removed while away and let in again before anyone told it: its history says both.
          await this.event(g, "removed", "You were removed from this group", this.now(), welcomeEpoch);
        }
        const back = !!before && before.status !== "lost";
        // Whatever entry sessions this device still ran for the group (as a door before it lost its place) go.
        for (const [, id] of this.host.entries(g)) if (id !== linkId) await this.host.closeEdge(id);
        // Let in again under another key than the one I held (the link I knocked at is not the door I knew): the group
        // keeps what I reacted before under the old one, no longer mine to change (`Reactions.mine`). Under the same, it is.
        const myKeySince = before && before.myKey !== identityFromSeedB64(joining.seedB64).pubKeyZ32 ? this.now() : before && group.myKeySince;
        const member: StoredGroup = { id: g, createdAt: group.createdAt, community: joined.state, ...(myKeySince ? { myKeySince } : {}) };
        this.stored.set(g, member);
        this.live.delete(g);
        this.attach(joined.state);
        // The member who let me in is a hub and its app is open: my first hub, which is opening our edge
        // now too (no lobby needed, both sides look fast); the lobby only if that edge is not up in a while.
        const live = this.live.get(g)!, now = this.now();
        live.myHubs = [joining.inviter];
        live.seenHubs.set(joining.inviter, now);
        live.expect.add(joining.inviter);
        live.lobbyWrites.set(joining.inviter, now);
        live.joinedAt = now;
        // Its clock, from the commit that let me in: signed a moment ago by its clock, read now by mine. So its beacon
        // entry reads right from my first look, before it is seen to move; a welcome said again long after the commit
        // gives a wrong start, which the entry's next move puts right (`inMyTime`).
        const admission = joined.state.chain.slice(joined.state.checkpoint ? 1 : 0).reverse().find(c => c.k === "add" && c.s === live.session.myKey);
        if (admission?.by === joining.inviter) live.hubClocks.learn(joining.inviter, now - admission.ts, now);
        await this.store.putGroup(member);
        if (!again) await this.event(g, "joined", `You joined. ${GROUP_READ_NOTE_COMMUNITY}`, now, welcomeEpoch);
        else if (back) await this.event(g, "joined", "You joined again", now, welcomeEpoch);
        if (this.knocked.has(g)) void this.unknock({ g, host: joining.host }, this.knockAt.get(g) ?? KNOCK_BELL, joining.seedB64).catch(() => {});
        this.lastKnock.delete(g);
        this.knocked.delete(g);
        this.knockAt.delete(g);
        this.knockingWith.delete(g);
        this.knockingSince.delete(g);
        this.knockRead.delete(g);
        await this.host.closeEdge(linkId);
        await this.reconcile(g, live, now);
        this.host.emit(undefined, g);
        return;
      }
      case "group-decline": {
        const live = this.live.get(g);
        const peer = [...this.host.entries(g)].find(([, id]) => id === linkId)?.[0];
        if (live && peer) { live.pendingEntries.delete(peer); live.invitedAt?.delete(peer); await this.host.closeEdge(linkId); }
        return;
      }
    }
  }

  /** A frame on an edge, from the member it is pinned to: handled, then relayed on by a hub. */
  async handleEdgeFrame(groupId: string, peerKey: string, frame: unknown): Promise<void> {
    const live = this.live.get(groupId);
    if (!live) { await this.afterLeave(groupId, peerKey, frame); return; }
    if (!frame || typeof frame !== "object") return;
    const f = frame as Record<string, unknown>;
    // Someone the chain took out is not heard, nor relayed for: what they have to say ended with them. One that says
    // where it is does not know it is out (it was away): it is told so, with the commit that did it, and nothing more.
    if (live.session.wasRemoved(peerKey)) { if (f.t === "group-sync" && live.session.isMember) this.sayFarewell(groupId, live, peerKey, f); return; }
    // A key no commit I hold names (asking in my lobby, or listed as a hub) may be a member ahead of me: what brings
    // me up to date is taken (commits and secrets; a message waits for them), and nothing else it says is heard. One let
    // in only on a branch that lost says where it is: the session hands it the commits that make it lose, and no more.
    const named = live.session.isRecentMember(peerKey);
    if (!named && f.t === "group-sync") { await live.session.handle(peerKey, frame); return; }
    if (f.t === "group-sync" && typeof f.h === "string") {
      const heads = live.syncHeads ??= new Map();
      heads.delete(f.h); heads.set(f.h, this.now());
      if (heads.size > SYNC_HEADS_KEPT) heads.delete(heads.keys().next().value!);
    }
    if (!named && f.t !== "group-commit" && f.t !== "group-msg" && f.t !== "group-secrets" && !(f.t === "group-secret" && f.to === live.session.myKey)) return;
    // Addressed to someone else: a hub routes it, whoever it is for.
    if ((f.t === "group-secret" || f.t === "group-entry") && typeof f.to === "string" && f.to !== live.session.myKey) {
      if (!live.hub) return;
      // Only one of this group's, for a member it names, in a real one's shape: and only what it carries is handed on.
      const routed = routedCommunityFrame(f);
      if (!routed || routed.g !== groupId || !live.session.isRecentMember(routed.to) || live.session.wasRemoved(routed.to)) return;
      const id = `${routed.t}:${routed.to}:${routed.t === "group-secret" ? routed.h : routed.x}`;
      if (!this.remember(live, id)) return;
      const edges = this.host.edges(groupId), direct = edges.get(routed.to);
      if (direct && this.host.linkReady(direct, 2)) { this.sendTo(direct, routed); return; }
      for (const [key, id] of edges) if (key !== peerKey && this.peerIsHub(live, key)) this.sendTo(id, routed);
      return;
    }
    this.stirred(live, this.host.edges(groupId).get(peerKey), f);
    const fresh = await live.session.handle(peerKey, frame);
    if (!fresh || !live.hub) return;
    // Relay: to every edge but the one it came on. Each hub passes a frame on once (the session says
    // whether it was new), so this is a flood with duplicates dropped: it does not need every hub to
    // have an edge to every other one yet, which a group whose hubs just changed does not. At once, with
    // my live mark on a message that came live here (WISP 903 § Relaying): its author's clock is told by it.
    const out = live.session.passOn(f);
    for (const [key, id] of this.hearers(groupId, f)) if (key !== peerKey) this.sendTo(id, out);
  }

  private peerIsHub(live: Live, key: string): boolean {
    return this.recentHub(live, key) && !live.members.has(key) && !live.session.wasRemoved(key);
  }
  private remember(live: Live, id: string): boolean {
    if (live.relayed.has(id)) return false;
    live.relayed.add(id);
    if (live.relayed.size > RELAYED_KEPT) live.relayed.delete(live.relayed.values().next().value!);
    return true;
  }
  /** True when the edge took the frame. */
  private sendTo(linkId: string | undefined, frame: object): boolean {
    if (!linkId || !this.host.linkReady(linkId, 2)) return false;
    try { this.host.sendOnLink(linkId, frame); } catch { return false; /* down: the next sync carries it */ }
    this.noteTaken(frame);
    const g = (frame as { g?: unknown }).g;
    if (typeof g === "string") this.stirred(this.live.get(g), linkId, frame);
    return true;
  }

  /**
   * A frame went over an edge, either way: its safety-net sync goes at the first pace again (`QUIET_SYNC_MS`), as one
   * lost on the way leaves nothing waiting to ask about. Not the sync itself, nor the seed every answer carries: an idle
   * edge carries those alone.
   */
  private stirred(live: Live | undefined, linkId: string | undefined, frame: object): void {
    const t = (frame as { t?: unknown }).t;
    if (t === "group-sync" || t === "group-entry" || !linkId) return;
    const q = live?.quietSyncs?.get(linkId);
    if (q) q.step = 0;
  }

  /**
   * My frame went out on an edge (at first, or in a catch-up): the message it is, or the edit it carries, was taken; or
   * my `link` commit was.
   */
  private noteTaken(frame: object): void {
    const f = frame as Partial<CommunityMessageFrame>;
    const session = typeof f.g === "string" ? this.live.get(f.g)?.session : undefined;
    const commit = (frame as { t?: unknown; commit?: CommunityCommit }).t === "group-commit" ? (frame as { commit?: CommunityCommit }).commit : undefined;
    if (session && commit?.k === "link" && commit.by === session.myKey) { this.frames.add(f.g!, linkCommitKey(commit.e)); return; }
    if (f.t !== "group-msg" || !session || f.s !== session.myKey) return;
    // A frame said again (I was behind when I said it) counts for the message it first was.
    const id = session.messageIdOf(f as CommunityMessageFrame);
    this.frames.add(f.g!, id);
    const edit = this.carriers.get(id);
    if (edit) this.frames.add(f.g!, edit);
  }

  /** How many edges took my frame `key` (a message id, or `editKey`). */
  taken(groupId: string, key: string): number { return this.frames.count(groupId, key); }

  /** An edge came up: both sides say where they are. */
  edgeReady(groupId: string, peerKey: string, linkId: string): void {
    const live = this.live.get(groupId), left = this.leftBehind.get(groupId), ls = left?.session;
    // A community I left, still in its roster: it says where it is, as a member does, and what moved its chain while
    // the edge was down comes (the role among it, `leftMoved`); and the edge back up (the network changed as I left, or
    // the app started again) hears my leave, while no commit took it.
    if (!live && left && ls && rosterHas(ls.roster, ls.myKey) && rosterHas(ls.roster, peerKey)) { this.sendTo(linkId, ls.syncFrame(peerKey)); this.sendTo(linkId, left.frame); return; }
    if (!live || live.session.wasRemoved(peerKey)) return;
    if (live.hub && !this.peerIsHub(live, peerKey) && rosterHas(live.session.roster, peerKey)) live.members.set(peerKey, this.now());
    // Its safety-net sync starts over from the first pace (`QUIET_SYNC_MS`), from this one.
    (live.quietSyncs ??= new Map()).set(linkId, { at: this.now(), step: 0 });
    this.sendTo(linkId, live.session.syncFrame(peerKey));
    // My name record: a hub passes it on to the members I have no edge with (WISP 903 § Messages, "The name record").
    if (rosterHas(live.session.roster, peerKey)) { const name = live.session.nameFrame(); if (name) this.sendTo(linkId, name); }
    this.host.emit(undefined, groupId);
  }

  edgeNick(groupId: string, peerKey: string, nick: string | undefined): void {
    void this.live.get(groupId)?.session.setNick(peerKey, nick);
  }

  // -- internals -------------------------------------------------------------------------------

  /** `rows`: what the group's rows hold to hand on (none yet for a group just made or joined). */
  private attach(state: CommunityState, rows: { id: string; frame: CommunityMessageFrame }[] = []): void {
    const id = state.id, session = this.newSession(state, rows);
    this.live.set(id, { session, hub: false, hubSince: 0, beacon: [], hubClocks: new HubClocks(() => session.myKey, HUB_CLOCK_READ_GAP_MS), head: null, lastBeaconRead: 0, beaconKnown: false, beaconFailedAt: 0, beaconAt: 0, leaving: 0, stepDownAt: 0, lastBeaconWrite: 0, lastBeaconTry: 0, hubCandidateAt: 0, members: new Map(), emptySince: 0,
      lastLobbyPoll: 0, myHubs: [], lobbyWrites: new Map(), lastKnockPoll: 0, pendingEntries: new Map(), fullTold: new Map(), knocksSeen: new Map(),
      hubWaits: new Map(), hubsAvoided: new Map(), hubsUp: new Set(), lingering: new Map(), seenHubs: new Map(), restored: new Map(),
      farewells: new Map(), farewellQuiet: new Map(), farewellSaid: new Map(), ahead: new Map(), aheadQuiet: new Map(),
      knocksScanned: false, knockCursor: 0, lastShardPoll: 0, crowdUntil: 0, doors: "", warmUntil: 0, lobbyBusyUntil: 0, expect: new Set(), awaited: new Map(), joinedAt: 0, admittedAt: 0, lastRearm: 0,
      lastRoster: session.roster, forkDropped: new Set(), lastStatus: session.status, relayed: new Set() });
  }

  /** A community's session, wired to this engine (`attach`; a community I left that the app follows again, `resumeLeft`). */
  private newSession(state: CommunityState, rows: { id: string; frame: CommunityMessageFrame }[] = []): CommunitySession {
    const id = state.id;
    const session: CommunitySession = new CommunitySession(structuredClone(state), {
      save: async next => {
        const group = this.stored.get(id);
        if (!group || this.live.get(id)?.session !== session) return;
        group.community = next;
        await this.store.putGroup(group);
      },
      // A call's presence and signals (fleeting) spend a number each and change nothing else that is kept: the counter's
      // row alone, not the whole record (the chain, up to ~0.9 MB) every few seconds through a call (`load` reads it back).
      ...(this.store.putCommunitySeq && {
        saveSeq: async (counter: CommunitySeq) => {
          if (!this.stored.get(id) || this.live.get(id)?.session !== session) return;
          await this.store.putCommunitySeq!(id, counter);
        },
      }),
      broadcast: (frame: CommunityFrame) => this.hearers(id, frame).filter(([, linkId]) => this.sendTo(linkId, frame)).length,
      // A frame someone the chain took out may not hear is left out, not refused: the rest of a catch-up answer goes on.
      direct: (to, frame) => this.mayHear(this.live.get(id), to, frame) ? this.sendTo(this.host.edges(id).get(to), frame) : undefined,
      addressed: (to, frame) => {
        const edges = this.host.edges(id), live = this.live.get(id);
        const direct = edges.get(to);
        if (live?.session.wasRemoved(to)) return;
        if (direct && this.host.linkReady(direct, 2)) { this.sendTo(direct, frame); return; }
        // Through the hubs I am connected to (as a hub: the other hubs).
        const hubs = new Set(live ? [...live.seenHubs.keys()].filter(key => this.recentHub(live, key)) : []);
        for (const [key, linkId] of edges) if ((hubs.has(key) || live?.myHubs.includes(key)) && !live?.session.wasRemoved(key)) this.sendTo(linkId, frame);
      },
      message: async m => {
        // The sender picks the time: the store keeps it beside the row and places the row where it comes (`arrivalKey`),
        // so neither the history nor the list of groups follows a member's clock.
        const timestamp = m.timestamp;
        const mentioned = m.sender !== session.myKey && mentionsMember(m.mentions, session.myKey);
        // A file it announces (WISP 503): kept here, and fetched now when it is one this device takes by itself. Not one of
        // a message deleted for everyone that comes after its removal (`Groups.removed`): its row is not stored either.
        const file = m.file && this.files && !this.stored.get(id)?.removedIds?.includes(m.id) ? await this.files.announced(id, { id: m.id, sender: m.sender, file: m.file }, session.myKey) : undefined;
        // Its place is taken as the store is called, before anything is awaited: the line order follows it from there.
        const placing = this.lineOrder.placing(MESSAGE_LINK(id), { id: m.id, epoch: m.epoch, line: false }, this.now());
        // Live (straight from its author, or handed on at once by a hub that says so): it tells the author's clock.
        const stored = await this.host.storeMessage({ linkId: MESSAGE_LINK(id), id: m.id, text: file ? groupFileText(m.text, m.file!) : m.text, sender: m.sender === session.myKey ? "me" : "peer", member: m.sender, timestamp, via: "datalink",
          ...mentionFields(m.mentions, mentioned), ...(m.reply && { replyTo: groupReply(m.reply, session.myKey) }), ...(m.forwarded && { forwarded: m.forwarded }), ...(m.card && { card: m.card }), ...(file && { file }), ...(m.frame && { frame: m.frame }) }, m.live);
        placing(stored !== false);
        // A copy of a line deleted for everyone, refused: it moves no mark (agents#1645). Deleted while its file was being
        // taken: the file goes too.
        if (stored === false && this.stored.get(id)?.removedIds?.includes(m.id)) {
          if (file) await this.files?.forget(id, m.id);
          return false;
        }
        const came = m.sender === session.myKey ? timestamp : cameAt(timestamp, stored, arrivalNow(this.now()));
        // An edit that came before it was applied as it was stored (`GroupEdits.stored`): it may name me no more.
        const early = mentioned && stored !== false ? await this.store.getMessage?.(MESSAGE_LINK(id), m.id) : undefined;
        const marked = mentioned && (!early || (!!early.mentioned && !early.mentionedByEdit));
        if (!this.host.isEscrowProtocol?.(MESSAGE_LINK(id), m.id)) {
          markCame(this.marks, id, m.id, came, m.sender !== session.myKey, marked, stored !== false);
          noteCame(this.stored.get(id), came, m.sender !== session.myKey, marked, this.marks.by.get(id));
        }
        // A new row's marks (the list's order, unread) moved after its state was asked for: this group's view, named again.
        if (stored !== false) this.host.emit(undefined, id);
        // On its row now. A copy I had already changes no row: the state keeps its frame.
        return stored !== false;
      },
      // A row of its own, small (`forgetFrame` on the host).
      forgetFrame: rowId => { void this.host.forgetFrame?.(MESSAGE_LINK(id), rowId).catch(() => {}); },
      // Outside the session's queue, in order: what they carry (a payment) may send through the session again.
      // Who holds which files (WISP 503) is the file desk's; anything else the engine's.
      // A call's frame (WISP 603) is live: taken at once, never behind a payment the queue is still on.
      app: m => isCommunityCallFrame(m.frame) ? this.callHeard(id, session, m.sender, m.frame, m.timestamp) : this.deliver(id, () => m.frame.t === GROUP_HAVE_FRAME ? this.files?.communityApp(id, m.sender, m.frame) : this.host.communityApp?.(id, m.sender, m.frame)),
      // The admin's pin is the group's state, said once: kept past the store and handed to whoever was away however
      // much was said since, an unpin too (WISP 903, agents#1095). Only the admin's: no one else's pin is taken.
      lasting: m => m.frame.t === COMMUNITY_PIN_FRAME && m.sender === session.admin ? COMMUNITY_PIN_FRAME : undefined,
      // In the order members show it live: by its number, which a new pin keeps past the one shown, whatever the clock.
      lastingRank: m => m.frame.t === COMMUNITY_PIN_FRAME && typeof m.frame.n === "number" ? m.frame.n : undefined,
      // Who holds a file is a hint (WISP 503: no file is given up for lack of one): kept, every holder of every photo
      // would push the oldest texts out of what a member back from away gets.
      // A call's presence and signals (WISP 603) are live too: the hubs pass them on, nobody keeps or catches them up.
      fleeting: frame => frame.t === GROUP_HAVE_FRAME || isCommunityCallFrame(frame),
      // An edit or a reaction that comes before its message is handed again with it: the app holds it in memory only.
      about: frame => (frame.t === COMMUNITY_EDIT_FRAME || frame.t === COMMUNITY_REACTION_FRAME) && typeof frame.id === "string" ? frame.id : undefined,
      pair: m => this.deliver(id, () => this.host.communityPair?.(id, m.sender, m.payload)),
      changed: () => { void this.membershipChanged(id); },
      metaChanged: (by, change, at) => {
        const name = by === undefined ? undefined : by === session.myKey ? "You" : session.state.nicks[by] ?? `Member ${by.slice(0, 8)}`;
        // When the admin signed it, as a membership line keeps its commit's time (`membershipChanged`).
        const when = receivedTimestamp(at, this.now());
        void (async () => {
          for (const line of metaLines(name, change, session.name)) await this.event(id, line.event, line.text, when, session.epoch, by);
          this.host.emit(undefined, id);
        })();
      },
      clock: () => this.now(),
      nick: () => this.host.myNick?.(),
      seqFloor: () => this.host.seqFloor?.() ?? 0,
      adminWork: () => this.host.adminWork?.(id) ?? true,
      adminTurn: () => this.host.adminTurn?.(id) ?? Promise.resolve(true),
      // A message deleted for everyone (WISP 400 § Delete for everyone) is noted with the group (`Groups.removed`).
      removed: messageId => !!this.stored.get(id)?.removedIds?.includes(messageId),
      relay: frame => { if (this.live.get(id)?.hub) for (const [, linkId] of this.hearers(id, frame)) this.sendTo(linkId, frame); },
      // A catch-up answer goes a slice at a time, each once the member's app handled the last (`COMMUNITY_LIMITS.catchUpSlice`).
      ...(this.host.linkHandled && {
        handled: (to: string) => {
          const edge = this.host.edges(id).get(to);
          return edge && this.host.linkHandled ? this.host.linkHandled(edge) : Promise.resolve(false);
        },
      }),
    }, rows);
    if (session.state.seq !== state.seq) state.seq = session.state.seq;
    return session;
  }

  /**
   * A call frame from member `sender` (WISP 603), dated `ts` by its signature: to the call's board, unless calls go
   * through a node, or it was said too long ago (or too far ahead) for its call to be on now (`communityCallFrameFresh`).
   */
  private callHeard(groupId: string, session: CommunitySession, sender: string, frame: Record<string, unknown>, ts: number): void {
    if (!communityCallFrameFresh(ts, this.now())) return;
    const group = this.callGroup(groupId), message = group && openCommunityCallFrame(session, sender, frame);
    if (!group || !message) return;
    // What a frame heard has this side send one member is the heartbeat answering someone new: a presence, which goes to
    // every member as any presence does.
    this.calls?.heard({ ...group, toOne: (key, said) => this.answerCall(groupId, () => group.toOne(key, said)) }, sender, message);
  }

  /**
   * When this side last answered someone new in each community's call with its heartbeat (`callHeard`). That answer
   * goes to every member, so one a second covers whoever came in meanwhile, and a member already online hears the
   * call's heartbeats every 10 s anyway. Answered one by one, a member sending joins of made-up sessions at its own
   * rate had every member in the call send the whole community as many heartbeats, past that member's own rate at every
   * receiver, and its offers, answers and candidates were dropped (WISP 603 § Rate: the flooder is held, nobody else).
   */
  private readonly callAnswered = new Map<string, number>();
  private answerCall(groupId: string, answer: () => boolean): boolean {
    const now = this.now(), last = this.callAnswered.get(groupId);
    if (last !== undefined && now - last < CALL_ANSWER_GAP_MS) return false;
    this.callAnswered.set(groupId, now);
    return answer();
  }

  private async membershipChanged(groupId: string): Promise<void> {
    const live = this.live.get(groupId);
    if (!live) return;
    const s = live.session, before = live.lastRoster, after = s.roster, top = s.top, when = this.now();
    live.lastRoster = after;
    // Its call without a node (WISP 603): whoever the chain took out is out of it at once; out of the group myself, or
    // a call node named since (the admin's `setCall`), nothing of it stands.
    if (!s.isMember || s.call?.sfu) this.calls?.forget(groupId);
    else if (before !== after) this.calls?.removed({ id: groupId, active: true }, before.filter(([key]) => !rosterHas(after, key)).map(([key]) => key));
    const statusChanged = live.lastStatus !== s.status;
    live.lastStatus = s.status;
    const name = (key: string) => key === s.myKey ? "You" : s.state.nicks[key] ?? `Member ${key.slice(0, 8)}`;
    if (statusChanged && s.status === "removed") await this.event(groupId, "removed", s.state.statusReason ?? "You were removed from this group", when, s.epoch);
    else if (statusChanged && s.status === "forked") await this.event(groupId, "forked", s.state.statusReason ?? "The membership history forked", when, s.epoch);
    else if (s.status === "active" && before !== after) {
      // When the change was made (the newest commit's time), not when it got here: a member back after a while reads
      // the lines among the messages of their moment, not after everything it missed.
      const at = receivedTimestamp(top.ts, when);
      for (const [key] of after) {
        if (rosterHas(before, key) || key === s.myKey || live.forkDropped.delete(key)) continue;
        await this.event(groupId, "joined", `${name(key)} joined`, at, top.e, key);
      }
      // What took them out on the branch I follow: a `leave` for one who left on their own, a `remove` for one the admin
      // took out (WISP 903 § Leaving and removal); none when their `add` was only on a branch that lost a fork.
      const out = (key: string) => {
        const chain = s.state.chain;
        for (let i = chain.length - 1; i >= 0; i--) if ((chain[i].k === "remove" || chain[i].k === "leave") && chain[i].s === key) return chain[i].k;
        return undefined;
      };
      for (const [key] of before) {
        if (rosterHas(after, key)) continue;
        const k = out(key);
        // Not gone: about to be let in again, and its "joined" line was said already.
        if (!k) live.forkDropped.add(key);
        else if (k === "leave") await this.event(groupId, "left", `${name(key)} left`, at, top.e, key);
        else await this.event(groupId, "gone", `${name(key)} is no longer a member`, at, top.e, key);
      }
      if (top.k === "role" && before.find(([k]) => k === top.s)?.[1] !== "admin") await this.event(groupId, "admin", `${name(top.s!)} ${top.s === s.myKey ? "are" : "is"} now the admin`, at, top.e, top.s);
      if (top.k === "rotate") await this.event(groupId, "rotated", "Keys rotated: a fresh epoch", at, top.e);
    }
    this.host.emit(undefined, groupId);
  }

  /** A line in the group's history. Its id carries its time: two lines at the same moment get distinct ones (`eventTime`). */
  private async event(groupId: string, event: GroupEvent, text: string, timestamp: number, epoch: number, member?: string): Promise<void> {
    timestamp = eventTime(this.eventTimes, groupId, timestamp);
    const id = `event:${epoch}:${event}:${member ?? ""}:${timestamp}`, placing = this.lineOrder.placing(MESSAGE_LINK(groupId), { id, epoch, line: true }, this.now());
    placing(await this.host.storeMessage({ linkId: MESSAGE_LINK(groupId), id, text, sender: "peer", event, member, timestamp, via: "datalink" }) !== false);
  }
  private readonly eventTimes = new Map<string, Set<number>>();
}
