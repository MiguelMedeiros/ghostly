import { fromBase64Url, utf8Encode } from "./bytes";
import { identityFromSeedB64, type Identity } from "./identity";
import type { LinkParams } from "./invite";
import {
  buildLinkRecords,
  isEmptyLinkPacket,
  parseLinkRecords,
  type CompactMessage,
  type ResolvedLink,
  type ResolvedMessage,
} from "./records";
import { PKARR_FUTURE_SKEW_MS } from "./pkarr";
import type { ServiceAd } from "./services";
import type { SignalSight } from "./signal";
import { RelaysFailedError } from "./relay";
import { budgetRetryMs, isDiscoveryBudgetError, publishAskedAgainIn, type PkarrTransport } from "./transport";
import { traceLink } from "./linkTrace";

/**
 * The Pkarr side of a link: publish my records, poll the peer's. This is the
 * loop Ghostly Desktop runs in `useChat`, without React, so every client can
 * share it.
 */
export interface PollIntervals {
  /** The user is looking at the link. */
  active: number;
  /** …but nothing happened for a minute. */
  idle: number;
  /** Signaling in progress. */
  fast: number;
  /** Nobody is looking. */
  background: number;
  /** The data link is up and carries everything; Pkarr only has to notice re-offers. */
  connected: number;
}

/** What Ghostly Desktop uses against the DHT. */
export const DHT_POLL_INTERVALS: PollIntervals = {
  active: 2_000,
  idle: 8_000,
  fast: 700,
  background: 20_000,
  connected: 30_000,
};

/** Relays rate limit by IP, and several peers may sit behind one address. */
export const RELAY_POLL_INTERVALS: PollIntervals = {
  active: 4_000,
  idle: 10_000,
  fast: 2_000,
  background: 30_000,
  connected: 60_000,
};

/** Signaling that has not finished by then is not going to; stop polling fast. */
const FAST_POLL_MAX_MS = 45_000;
/**
 * An offer to a saved contact (a chat, a group's edge) is looked at fast for an answer this long after it went out,
 * then less often (`OFFER_STEP_MAX`) for the rest of its window. A contact that is there answers within seconds;
 * one that still holds the session this app had before it restarted answers only once that session goes (about 20 s
 * with node-datachannel, 45 s where liveness finds out). An app back with several chats and edges, each looking every
 * 2 s meanwhile, spent the relays' minute in those seconds and could not read the answers when they came: a group's
 * edges were live again 75 and 110 s after a restart (bug hunt r5a, 2026-09-29).
 */
export const OFFER_FAST_MS = 10_000;
/**
 * The longest wait between looks for an answer to an offer once it has been out `OFFER_FAST_MS`, in fast paces: 8 s on
 * the relays (fast 2 s), 2.8 s on the DHT (0.7 s), which costs no relay budget.
 */
export const OFFER_STEP_MAX = 4;
/** An offer to a saved contact is looked at for an answer as long as its attempt lasts (`CONNECT_TIMEOUT_MS`), not 45 s. */
export const OFFER_LOOK_MS = 90_000;
/**
 * The reads a minute that the looks for answers to offers whose contact still holds a dead session (`setFastPoll`'s
 * `shared`: a resume after a run that ended with no goodbye) take between them, over one transport (an app's relays):
 * each such offer waits between looks at least their count's share of a minute (`offerLookWait`), so one alone looks
 * at the relays' fast pace, and ten at once every 20 s each. Such a contact answers only once it finds the session
 * gone. A daemon killed with 14 chats live and started again at once resumed 10 of them, each looking every 2 s while
 * its contact had not yet (5 to 18 s with node-datachannel): the relays' minute was spent in 10 to 14 s, the answers
 * out from 7 s on were read only a minute later, and most chats were live again at 61 to 74 s (bug hunt, 2026-11-25).
 * Not after a goodbye: the contact watches for this app then, and answers in a second or two, which the looks at the
 * fast pace find (14 of 14 chats live in 9 s, against 11 of 14 in a minute shared). The chat on screen looks at its own pace.
 */
export const OFFER_LOOKS_PER_MINUTE = 30;
/** The longest an offer's share makes it wait between looks: ten offers' share (`RESUMES_AT_ONCE` chats resume at once). */
export const OFFER_LOOK_WAIT_MAX_MS = 20_000;
/** The links looking for an answer to an offer of theirs that shares its looks (`OFFER_LOOKS_PER_MINUTE`), over each transport. */
const offerLookers = new WeakMap<PkarrTransport, Set<object>>();
/** Counts `looker` among the links looking for an answer to such an offer over `transport` while `looking`, or no longer: how many there are. */
export function countOfferLooker(transport: PkarrTransport, looker: object, looking: boolean): number {
  let lookers = offerLookers.get(transport);
  if (!lookers) offerLookers.set(transport, lookers = new Set());
  if (looking) lookers.add(looker); else lookers.delete(looker);
  return lookers.size;
}
/**
 * The shortest wait between looks for an answer to an offer, one of `lookers` over the same relays
 * (`OFFER_LOOKS_PER_MINUTE`), up to `OFFER_LOOK_WAIT_MAX_MS`.
 */
export function offerLookWait(lookers: number): number {
  return Math.min(OFFER_LOOK_WAIT_MAX_MS, Math.round(lookers * 60_000 / OFFER_LOOKS_PER_MINUTE));
}
/**
 * The first fast reads after a new offer or answer of this side's went out are signaling (`PkarrRequestOptions.signal`),
 * as the reads for the answer to an offer to a saved contact are all along. An answer's: the offer it answered may be
 * given up by then (its attempt ended before it read the answer, or the answer was refused), and the offerer's next one,
 * made at once, is what both sides wait on. 3 at the relays' fast pace cover 6 s. As plain reads, an extension back
 * from Offline with its relay minute spent never read its contact's new offer and answered the old one again: the
 * matrix's chat stayed "On DHT · retrying live" for 45 s (E2E full, 2026-10-30).
 */
export const SIGNAL_OUT_READS = 3;
/**
 * The first fast reads once the contact's offer is due now (`expectPeer(…, true)`: the chat just left DHT only, on
 * both sides) are signaling too, as many as after an answer, until one finds a new signal of the contact's. As plain
 * reads, an extension whose relay minute was spent read its contact once as it came back from DHT only, and the next
 * read waited 41 s: the offer out since then was never read, and the matrix's chat stayed "On DHT · retrying live" for
 * 45 s (E2E full, 2026-11-05).
 */
export const SIGNAL_DUE_READS = SIGNAL_OUT_READS;
/**
 * How long a link looks fast when its peer, or the peer's offer, is due any moment. The peer that
 * dials does so as soon as it sees the other one here, and its offer lands in its packet a moment
 * after its presence did: without this the side that answers left the offer to a background poll
 * (30 s on the relays), once on a group's entry session and once more per member edge.
 */
export const EXPECT_PEER_MS = 30_000;
/**
 * How long a link keeps looking at the active pace after its contact went away from a live session (it said goodbye,
 * or the session dropped): an app that restarts is back within this, and its dial or offer is seen in seconds.
 */
export const WATCH_PEER_MS = 2 * 60_000;
/**
 * A CLI daemon (a bot) reads a contact that went away from a live session at the idle pace, not its background one, from
 * the end of `WATCH_PEER_MS` until this long after it left (`LinkSession.watchPeer`). A phone that put the app to sleep is
 * often back after more than 2 minutes, and where WebRTC is all there is between them its offer waits for the daemon's
 * read: every 30 s past 2 minutes, a web app at phone size was live again 18.3 s after 5 minutes asleep (the lab,
 * 2026-11-01). Cost, a contact away the whole 5 minutes: from 2 to 5 minutes, a read every 10 s and not every 30 s, 12
 * more. A key's reads take turns between the two default relays (`readOrder` in relay.ts), 6 more on each: at 12 such
 * absences an hour, 72 more an hour on a relay, 4% of the 1,800 this client allows itself there (`REQUESTS_PER_MINUTE`).
 * At the active pace for the whole 5 minutes instead, 39 more an absence: 13%.
 */
export const DAEMON_WATCH_PEER_IDLE_MS = 5 * 60_000;
/**
 * The longest a link reads fast for a data link whose connection went `disconnected` (`setDataLinkStalled`): a little
 * past the 12 s such a connection is given (`DISCONNECT_GRACE_MS`), by when it is back or the session is gone.
 */
export const STALLED_LOOK_MS = 15_000;
/**
 * For this long after its contact went away from a live session, a chat's reads of it say so (`PkarrRequestOptions.departed`):
 * a few may go over the relays' budget (`DEPARTED_READS` in relay.ts). The fast window that follows a goodbye
 * (`EXPECT_PEER_MS`): an app that restarts has its offer out well within it (2.5 to 10 s after its goodbye in the lab of
 * #1441, on a loaded host), and past it the race's DHT dial has brought the chat back anyway.
 */
export const DEPARTED_READ_MS = EXPECT_PEER_MS;
/** A chat whose contact was never seen (an invite just sent) keeps looking at the active pace this long. */
export const AWAITING_PEER_MS = 10 * 60_000;
/**
 * An invite this side made that nobody used, once no longer awaited (`AWAITING_PEER_MS`), is read less often the older
 * it is: a fifth of its age between reads, up to this. Read at the background pace instead, 15 unused invites (their
 * keys and their mailboxes) asked the relays for 60 reads a minute for as long as the app ran: the relays' minute went
 * to invites nobody may ever open, and a join on one was noticed 90 s later (bug hunt 1013-1642, 2026-10-13).
 */
export const UNUSED_INVITE_WAIT_MAX_MS = 3 * 60_000;
/**
 * The reads a minute the unused invites of an app (their keys and their mailboxes) take between them, half the relays'
 * background share: the slower reads stretch only as far as their count needs. Slowed whatever the count, a single
 * invite opened 20 minutes later was noticed 136 s after the join, where the background pace takes 30 s at most (bug
 * hunt 1014-0136, 2026-10-14).
 */
export const UNUSED_INVITE_READS_PER_MINUTE = 10;
/**
 * An invite this side made that nobody used, once no longer awaited, puts its key and its mailbox out this often, not
 * every `PRESENCE_HEARTBEAT`: 20 of them added about 17 relay writes a minute for as long as the app ran (bug hunt,
 * 2026-10-30). Not longer: a joiner goes live sooner while it finds both still good, the packet within `PRESENCE_WINDOW`
 * and the envelope unexpired. At 30 minutes the slowest of 6 joins took 235 s, against 86 s of 9 at the heartbeat's pace.
 */
export const UNUSED_INVITE_UPKEEP_MS = 8 * 60_000;
/** The keys and mailboxes of unused invites read slowly over each transport (an app's relays). */
const unusedInviteReaders = new WeakMap<PkarrTransport, Set<object>>();
/** Counts `reader` (an invite's key or mailbox) among the unused ones read over `transport` while `unused`, or no longer: how many there are. */
export function countUnusedInvite(transport: PkarrTransport, reader: object, unused: boolean): number {
  let readers = unusedInviteReaders.get(transport);
  if (!readers) unusedInviteReaders.set(transport, readers = new Set());
  if (unused) readers.add(reader); else readers.delete(reader);
  return readers.size;
}
/**
 * The wait between reads of an unused invite of age `age`, one of `readers` read over the same relays: a fifth of its
 * age, up to `UNUSED_INVITE_WAIT_MAX_MS`, but no longer than their count needs (`UNUSED_INVITE_READS_PER_MINUTE`), and
 * never shorter than the pace's `interval`.
 */
export function unusedInviteWait(age: number, interval: number, readers: number): number {
  const share = Math.round(readers * 60_000 / UNUSED_INVITE_READS_PER_MINUTE);
  return Math.max(interval, Math.min(UNUSED_INVITE_WAIT_MAX_MS, Math.round(age / 5), share));
}
/**
 * A group link's peer whose packet advertises and carries no `_tr` on every read for this long publishes none: what it
 * said before is forgotten (WISP 902 § Transports). Not at the first such packet: an app with no WebRTC (a Linux
 * Desktop) publishes its `_tr` only once a native endpoint is up, seconds after its first packet of a run, and what it
 * said in the run before still holds meanwhile. On this side's clock, from the first read that found it so.
 */
export const TRANSPORTS_GONE_MS = 2 * 60_000;
const PUBLISH_RETRY_MS = 4_000;
/**
 * The longest a publish that failed waits to go again (not for the relays' budget, `retryDelay`): when the relays
 * refuse it here without being asked, it goes when one is asked again (the probe, every 15 s, while every one is left
 * alone for failing); when they were asked and failed it, twice as long at each failure in a row from
 * `PUBLISH_RETRY_MS`. Every 4 s for good, an idle daemon with 400 chats and its relays out of reach tried 6,000
 * publishes a minute, each refused without a request (3.5% of a core). A relay that answers again, the network back, and
 * anything new to say go at once all the same (`discoveryRecovered`, `networkBack`, `publish`).
 */
const PUBLISH_RETRY_MAX_MS = 60_000;
/**
 * A packet the relays' request budget held back goes again when the budget frees a request, and at least this often
 * meanwhile: each refusal keeps it first in line for that request (`WRITE_FIRST_MS`), and costs no request itself.
 */
const BUDGET_RETRY_MIN_MS = 250;
/**
 * A background write the budget held back (`{ background: true }`) is not first in line for anything (`WRITE_FIRST_MS`
 * is a chat's or a group's write): it goes again when the budget frees one of its share, up to this long. Tried every
 * 4 s, an idle admin's daemon built and signed 1,041 packets in 9 minutes that the budget refused again (bug hunt,
 * 2026-10-19). Anything new to say goes at once all the same (`publish`).
 */
const BACKGROUND_RETRY_MAX_MS = 60_000;
/** Two reads are never closer than this, however long the last one took. */
const MIN_POLL_GAP_MS = 250;
export const IDLE_THRESHOLD = 60_000;
export const MAX_DHT_TEXT_BYTES = 500;
/** Presence is a fresh packet: advertising peers republish this often… */
export const PRESENCE_HEARTBEAT = 4 * 60_000;
/** …and are considered gone once their packet is older than this. */
export const PRESENCE_WINDOW = 10 * 60_000;

/** When this device first read the peer's latest packet, by its own clock (`PeerPresence.seenAt`). */
export const presenceSeenAt = (presence: Pick<PeerPresence, "lastPacketAt" | "seenAt">): number => presence.seenAt ?? presence.lastPacketAt;

export type LinkStatus = "connecting" | "online" | "offline" | "error";

export interface PeerPresence {
  /** Peer advertises services and its packet is fresh. */
  online: boolean;
  /** Timestamp of the peer's latest packet (ms), 0 if none was ever seen. The peer's clock: it names the packet, and is never compared with this one's. */
  lastPacketAt: number;
  /**
   * When this device first read that packet, by its own clock: what "how long ago" is measured from (`presenceSeenAt`).
   * A packet is dated by its own time, held between the read of this run before the one that found it and that one: a
   * few seconds apart while a link is being made, so the peer's clock no longer matters. The first read has no read
   * before it: a peer whose clock is behind looks that much older until its next packet, and no peer's clock makes a
   * packet look newer than the read that found it.
   */
  seenAt?: number;
  nick?: string;
  /** `null` for peers that do not advertise (legacy clients, or offline). */
  services: ServiceAd[] | null;
}

export interface LinkSessionEvents {
  onDiscoveryError?(error: string | null): void;
  onMessages?(messages: ResolvedMessage[], batch: ResolvedLink): void;
  onPresence?(presence: PeerPresence): void;
  onPeerAck?(ackTimestamp: number): void;
  onCallSignal?(signal: string): void;
  /**
   * `sight`: a read of the peer's record that the network answered, earlier in this run, did not have the signal
   * (`SignalSight`): when that read began, and the time of the peer's packet it found, if any. Absent for a signal
   * the first such read found.
   */
  onRtcSignal?(signal: string, sight?: SignalSight): void;
  /**
   * The peer's packet, dated `packetAt` by the peer's clock, was not there at this run's read of `readBefore` and is
   * there at `readAt` (this clock): what its clock says against this one (`ClockWatch.peer`).
   */
  onPeerClock?(packetAt: number, readBefore: number, readAt: number): void;
  /** The peer's packet carries a new `_tr` value (a group link's transports, `parsePacketTransports`). */
  onPeerTransports?(value: string): void;
  /** The peer's packet has said no `_tr` for `TRANSPORTS_GONE_MS`: the peer publishes none (any more). Once per such stretch. */
  onPeerTransportsGone?(): void;
  /** The peer's packet that advertises carries no `_tr` (`true`) where the last read did, or carries one again (`false`). */
  onPeerTransportsUnsaid?(unsaid: boolean): void;
  onStatus?(status: LinkStatus): void;
  /** A poll started, or finished with the next one due in `nextInMs`. */
  onPoll?(poll: { polling: boolean; nextInMs: number }): void;
  /**
   * A publish finished: how long it took, and whether it carried an `_rtc` signal. `error` when it failed; `waiting`
   * when the relays' request budget held it back (nothing went out, and it goes again once the budget frees a request,
   * in about `retryInMs`). `signalOut` when it is the first to carry the current `_rtc` signal: an offer or an answer went out now.
   */
  onPublish?(result: { ms: number; rtc: boolean; error?: string; waiting?: boolean; retryInMs?: number; signalOut?: boolean }): void;
  /** The first read of the peer's key is done (with `firstPublish: "after-first-poll"`, what to publish is decided now). */
  onFirstPoll?(): void;
}

export interface LinkSessionOptions {
  params: LinkParams;
  transport: PkarrTransport;
  nick?: string;
  /** Highest peer message timestamp already stored locally. */
  lastSeenTimestamp?: number;
  /** Services to advertise right now. Return undefined to advertise nothing. */
  getServices?: () => ServiceAd[] | undefined;
  pollIntervals?: PollIntervals;
  events?: LinkSessionEvents;
  /**
   * When this side's first packet goes out. `at-start` (default): as the session starts. `after-first-poll`:
   * once the peer's key was read, unless whoever asked publishes something better by then (a first
   * pairing's joiner, who dials the moment it sees the inviter: its offer then travels in its first packet
   * instead of a second one right behind it, which relays hold back for seconds), and in any case within
   * `FIRST_PUBLISH_MAX_MS`.
   */
  firstPublish?: "at-start" | "after-first-poll";
  /**
   * Back after a restart with the contact live when this app last ran (`GhostLinkOptions.resume`): its reads say so
   * (`PkarrRequestOptions.resume`) until one is answered.
   */
  resumed?: boolean;
  /**
   * When the chat was made, for a saved one: the wait for a peer never seen (`AWAITING_PEER_MS`) counts from then, not
   * from this start. Counted from each start of the app, every saved chat whose contact had no packet at the relays
   * (away for a day) was an invite just sent again: 50 of them read every 4 s for ten minutes, not in the background,
   * and spent both relays' minute in the first seconds of a start, so nothing the app wrote (its DID record, a message
   * sent at once) went out for a minute (2026-10-08).
   */
  awaitingSince?: number;
  /**
   * Whether this is an invite this side made that nobody used yet, or one it joined whose inviter never answered: once no
   * longer awaited, read less often while nobody is there (`unusedInviteWait`).
   */
  invite?: () => boolean;
  /** Whether this is an invite this side made that nobody used yet (not one it joined): its upkeep slows too (`UNUSED_INVITE_UPKEEP_MS`). */
  ownInvite?: () => boolean;
}

/** With `firstPublish: "after-first-poll"`, the first packet goes out by then whatever happened. */
export const FIRST_PUBLISH_MAX_MS = 2_000;

export class LinkSession {
  readonly identity: Identity;
  readonly peerPubKeyZ32: string;
  private readonly encKey: Uint8Array;
  private readonly transport: PkarrTransport;
  private readonly events: LinkSessionEvents;
  private readonly getServices: () => ServiceAd[] | undefined;

  private nick?: string;
  private sentBuffer: CompactMessage[] = [];
  private myAck: number;
  private lastSeenTimestamp: number;
  private callSignal: string | null = null;
  private rtcSignal: string | null = null;
  private lastCallSignalIn: string | null = null;
  /** The `_rtc` signal the last packet that went out carried. */
  private rtcSignalOut: string | null = null;
  /** Counts the signals taken back (`setRtcSignal(null)`): each ends an attempt. */
  private rtcAttempt = 0;
  /** A publish that went out carried a signal of this attempt (since the last take-back). */
  private rtcAttemptOut = false;
  private lastRtcSignalIn: string | null = null;
  /** The `_rtc` signal the peer's packet carried as last read (null: none), whether or not it was new. */
  private peerRtcSignal: string | null = null;
  /** A group link's `_tr` value this side publishes (`setTransports`), and the last the peer's packet carried. */
  private transports: string | null = null;
  private lastTransportsIn: string | null = null;
  /** When a read first found the peer's packet advertising with no `_tr` (0: the last packet that said carried one). */
  private transportsAbsentSince = 0;
  private transportsGone = false;
  /** The peer's packet carried a `_tr` and the last read found none (`onPeerTransportsUnsaid`). */
  private transportsUnsaid = false;

  private running = false;
  /** Stopped without a last packet (`stop(false)`): nothing more goes out. */
  private silent = false;
  private polling = false;
  /** `lookNow` came during a read: the next one follows it at once. */
  private pollAgain = false;
  private publishing: Promise<void> | null = null;
  private publishAgain = false;
  /** What waits to go out is the presence heartbeat alone (`PRESENCE_HEARTBEAT`): nothing in the packet changed. */
  private upkeepOnly = false;
  /** The last write this link asked for was a background one (`retryDelay`). */
  private wroteInBackground = false;
  /** Publishes that failed in a row since the last one went out or the network came back, the budget's waits aside (`retryDelay`). */
  private publishFailures = 0;
  /** The records built for a packet that did not go out, and what they say: a try again of the same reuses them (`publishOnce`). */
  private unsent: { says: string; built: ReturnType<typeof buildLinkRecords> } | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivity = Date.now();
  private readonly startedAt = Date.now();
  /**
   * From when a peer never seen is awaited (`AWAITING_PEER_MS`): never later than this start, whatever the clock said
   * when the chat was made. Moved back with the clock (`windowClock`).
   */
  private awaitingSince: number;
  /** This side's invite, nobody used yet (`LinkSessionOptions.invite`). */
  private readonly invite: () => boolean;
  /** This side's own invite, nobody used yet (`LinkSessionOptions.ownInvite`). */
  private readonly ownInvite: () => boolean;
  private readonly intervals: PollIntervals;
  private fastPollUntil = 0;
  /** An offer to a saved contact is out: from then on its fast window looks less often (`OFFER_FAST_MS`); 0 for none. */
  private fastStepsAfter = 0;
  /** That offer's looks share the relays' minute with the other such offers' (`OFFER_LOOKS_PER_MINUTE`). */
  private offerShared = false;
  /** Fast reads still signaling since this side's last new offer or answer went out (`SIGNAL_OUT_READS`). */
  private signalReadsLeft = 0;
  /** Fast reads still signaling while the contact's offer is due (`SIGNAL_DUE_READS`). */
  private dueSignalReadsLeft = 0;
  /** This side just left DHT only and its presence is not out yet: the contact dials on it (`presenceDue`). */
  private presenceDueOut = false;
  /** When the last `expectPeer` window ends (or ended): the pace slows down from there step by step. */
  private expectUntil = 0;
  /**
   * Until when this link's reads go as a resume's (`PkarrRequestOptions.resume`: a group edge's on the relays' floor):
   * the peer is due now and nothing reaches it until its packet is read (`expectPeer(true)`: the edge to a member a hub
   * just let in). As plain fast reads, a hub's admissions in a row spent the budget and the newcomer's edge waited for it:
   * 22-39 s before it could send, receive or leave (agents#1740). Ends once a read finds the peer's packet.
   */
  private awaitedUntil = 0;
  private watchUntil = 0;
  /** The time of the peer's packet read last when it went away (`watchPeer`): a newer one that advertises says it is back. */
  private watchFrom = 0;
  /** Until when a contact that went away is read at the idle pace once `watchUntil` passed (`watchPeer`'s `idleMs`). */
  private lingerUntil = 0;
  /** Until when the reads of a contact that went away are its first ones (`DEPARTED_READ_MS`). */
  private departedUntil = 0;
  private publishRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private connected = false;
  /** The open data link's connection is `disconnected`, and read fast until then (`setDataLinkStalled`). */
  private stalledUntil = 0;
  /** The latest wall-clock reading the windows above saw, and the monotonic one with it (`windowClock`). */
  private windowClockAt = Date.now();
  private windowClockMono = performance.now();
  private readonly firstPublish: "at-start" | "after-first-poll";
  private firstPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private firstPollDone = false;
  /** Back after a restart, and no read of the contact answered yet in this run (`LinkSessionOptions.resumed`). */
  private resumeReads: boolean;
  /** When this side last published (0: never). */
  lastPublishedAt = 0;
  /** A publish is in flight, or finished this recently: another packet now would only queue behind it at the relays. */
  publishedRecently(withinMs: number): boolean {
    this.windowClock();
    return this.publishing !== null || this.firstPublishTimer !== null || Date.now() - this.lastPublishedAt < withinMs;
  }
  private discoveryErrors: Partial<Record<"publish" | "read", string>> = {};
  /** When the device's network last came back (`networkBack`): a read or publication started before failed for want of it. */
  private networkBackAt = -Infinity;
  /** The last read was not answered by the network: it failed, or the transport handed back a copy it kept (`discoveryRecovered`). */
  private readMissed = false;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeKey: (() => void) | null = null;
  private presence: PeerPresence = { online: false, lastPacketAt: 0, services: null };
  /**
   * When the last read of the peer's record that the network answered began (0: none yet in this run). A read that
   * handed back a copy kept from before (`PkarrTransport.readAnsweredAt`) is not one: it says nothing of what the
   * record holds now.
   */
  private lastReadAt = 0;
  /** The latest time of the peer's own packets those reads found, by the peer's clock (0: none; the inviter's empty packet is not the peer's). */
  private peerPacketAt = 0;

  constructor(options: LinkSessionOptions) {
    this.identity = identityFromSeedB64(options.params.seedB64);
    this.peerPubKeyZ32 = options.params.peerPubKeyZ32;
    this.encKey = fromBase64Url(options.params.encKeyB64);
    this.transport = options.transport;
    this.nick = options.nick;
    this.lastSeenTimestamp = options.lastSeenTimestamp ?? 0;
    this.myAck = this.lastSeenTimestamp;
    this.getServices = options.getServices ?? (() => undefined);
    this.intervals = options.pollIntervals ?? DHT_POLL_INTERVALS;
    this.events = options.events ?? {};
    this.firstPublish = options.firstPublish ?? "at-start";
    this.resumeReads = !!options.resumed;
    this.awaitingSince = Math.min(options.awaitingSince ?? this.startedAt, this.startedAt);
    this.invite = options.invite ?? (() => false);
    this.ownInvite = options.ownInvite ?? (() => false);
  }

  get peerPresence(): PeerPresence {
    return this.presence;
  }

  /**
   * The relays took a WebRTC signal of this attempt: its answer, or an earlier one of it. Not an earlier attempt's still
   * in the packet out: its take-back, a background write, is the first the relays' budget holds back.
   */
  get rtcSignalPublished(): boolean { return this.rtcAttemptOut; }

  /** The `_rtc` signal the peer's packet carries, as last read: null when it carries none. */
  get peerSignal(): string | null {
    return this.peerRtcSignal;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.silent = false;
    this.events.onStatus?.("connecting");
    // Presence: a peer that advertises services says so as soon as it is up…
    if (this.getServices() !== undefined || this.myAck > 0) {
      if (this.firstPublish === "at-start") void this.publish().catch(() => {});
      // …or right after its first look, and by FIRST_PUBLISH_MAX_MS whatever came of it.
      else this.firstPublishTimer = setTimeout(() => { this.firstPublishTimer = null; this.ensureAdvertised(); }, FIRST_PUBLISH_MAX_MS);
    }
    this.scheduleHeartbeat();
    // A relay that answers again after failing: look and publish now, not at this link's pace (which may be minutes).
    this.unsubscribe = this.transport.subscribe?.(change => { if (change === "recovered") this.discoveryRecovered(); }) ?? null;
    this.unsubscribeKey = this.transport.subscribeKey?.(this.peerPubKeyZ32, () => this.lookNow(), { automatic: true }) ?? null;
    void this.poll();
  }

  /**
   * A relay answers again after failing. What this link could not do meanwhile goes now: a publish that waits, and a
   * read when its last one was not answered by the network (it failed, or handed back a copy kept from before) or when
   * the link is looking for its peer (anything but the background and connected paces). A link whose last read was
   * answered missed nothing: it reads at its pace. Every link heard this, so a read each one made the cost of a relay
   * that keeps flipping between throttled and answering grow with the number of chats: 42 reads a flip on a profile
   * whose contacts are mostly away, for nothing those reads could find.
   */
  private discoveryRecovered(): void {
    if (!this.running) return;
    const publish = !!(this.publishRetryTimer || this.discoveryErrors.publish);
    const pace = this.pace(), read = this.readMissed || (pace !== "background" && pace !== "connected");
    if (!publish && !read) return;
    traceLink(this.identity.pubKeyZ32, "discovery-recovered", { publishWaiting: !!this.publishRetryTimer, read });
    if (publish) void this.publish().catch(() => {});
    if (read) this.pollNow();
  }

  /** This side's packet goes out now, unless one already did (in this run, once it left DHT only: `presenceDue`). */
  ensureAdvertised(): void {
    if (!this.running || (this.lastPublishedAt > 0 && !this.presenceDueOut) || this.publishing) return;
    void this.publish().catch(() => {});
  }

  /** This side's packet goes out again as it is: another writer of its key (a second device on a device code) may have replaced it. */
  republish(): void {
    if (this.running) void this.publish().catch(() => {});
  }

  /** Stops the loops. With `announce`, first tells the peer we are gone. */
  async stop(announce = true): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.silent = !announce;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeKey?.();
    this.unsubscribeKey = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (this.publishRetryTimer) clearTimeout(this.publishRetryTimer);
    if (this.firstPublishTimer) clearTimeout(this.firstPublishTimer);
    this.pollTimer = this.heartbeatTimer = this.publishRetryTimer = this.firstPublishTimer = null;
    countUnusedInvite(this.transport, this, false);
    countOfferLooker(this.transport, this, false);
    this.rtcSignal = null;
    this.callSignal = null;
    this.presenceDueOut = false;
    this.events.onStatus?.("offline");
    if (announce) {
      try {
        await this.publishOnce(false);
      } catch {
        // best effort, the packet goes stale on its own
      }
    }
  }

  setNick(nick: string | undefined): void {
    this.nick = nick || undefined;
  }

  /** The user is looking at this link: poll at chat speed. */
  setActive(active: boolean): void {
    this.active = active;
    if (active) this.pollNow();
  }

  /**
   * Signaling in progress: look fast. `offer`: this side's offer to a saved contact, whose answer may be a while
   * (`OFFER_FAST_MS`): fast at first, then less often. `shared`: such an offer whose contact still holds a dead session,
   * whose looks share the relays' minute with the others' (`OFFER_LOOKS_PER_MINUTE`).
   */
  setFastPoll(fast: boolean, offer = false, shared = false): void {
    this.windowClock();
    this.fastPollUntil = fast ? Date.now() + (offer ? OFFER_LOOK_MS : FAST_POLL_MAX_MS) : 0;
    this.fastStepsAfter = fast && offer ? Date.now() + OFFER_FAST_MS : 0;
    this.offerShared = fast && offer && shared;
    // The signal this window is for goes out next (`SIGNAL_OUT_READS`): the reads left for the last one end, and so do
    // those for the contact's (`SIGNAL_DUE_READS`).
    this.signalReadsLeft = this.dueSignalReadsLeft = 0;
    if (fast) this.pollNow();
  }

  /**
   * The peer, or its offer, is due any moment: poll fast for `EXPECT_PEER_MS` (never cutting a longer fast window short),
   * then slow down step by step (`nextInterval`) rather than at once. `signal`: its offer is due now (it may be out
   * already): a read goes at once, even inside a window already looking fast, and the first reads that look for it are
   * signaling (`SIGNAL_DUE_READS`).
   */
  expectPeer(awaited = false, signal = false): void {
    this.windowClock();
    const until = Date.now() + EXPECT_PEER_MS;
    this.expectUntil = Math.max(this.expectUntil, until);
    if (awaited) this.awaitedUntil = Math.max(this.awaitedUntil, until);
    if (signal) this.dueSignalReadsLeft = SIGNAL_DUE_READS;
    // Due now: an offer of mine that was looking less often looks fast again, as long as this window.
    const stepping = this.fastStepsAfter > 0 && Date.now() >= this.fastStepsAfter;
    if (this.fastStepsAfter) this.fastStepsAfter = Math.max(this.fastStepsAfter, until);
    if (until <= this.fastPollUntil) { if (stepping || signal) this.pollNow(); return; }
    this.fastPollUntil = until;
    this.pollNow();
  }

  /**
   * The contact just left a live session, and is likely coming back (an app restarting): fast for `EXPECT_PEER_MS`,
   * then the active pace until `WATCH_PEER_MS` passed, whatever the chat's pace would be. `idleMs` (a daemon's,
   * `DAEMON_WATCH_PEER_IDLE_MS`): then no slower than the idle pace until that long after now.
   */
  watchPeer(idleMs = 0): void {
    this.windowClock();
    this.watchUntil = Math.max(this.watchUntil, Date.now() + WATCH_PEER_MS);
    this.lingerUntil = Math.max(this.lingerUntil, Date.now() + idleMs);
    this.watchFrom = this.presence.lastPacketAt;
    this.departedUntil = Date.now() + DEPARTED_READ_MS;
    this.expectPeer();
  }

  /**
   * Nothing a read finds can be acted on for a while (a dial waiting out its backoff, whose end has a look of its own):
   * the windows that look fast for the contact (`expectPeer`, `watchPeer`) end, and the link reads at its pace from the
   * next read on. An offer of this side's out keeps its window.
   */
  /**
   * This side just left DHT only: the contact that dials waits on its next packet that advertises, so that one is
   * signaling (`PkarrRequestOptions.signal`). As a plain write, an app that had spent its relay minute held it 55 s,
   * and the contact dialled only then.
   */
  presenceDue(): void {
    this.presenceDueOut = true;
  }

  calm(): void {
    if (this.rtcSignal !== null) return;
    this.fastPollUntil = this.fastStepsAfter = this.expectUntil = this.watchUntil = this.lingerUntil = this.dueSignalReadsLeft = 0;
  }

  /** The data link carries chat and services while it is up. */
  setDataLinkOpen(open: boolean): void {
    this.connected = open;
    this.stalledUntil = 0;
    if (!open) this.pollNow();
  }

  /**
   * The open data link's connection went `disconnected` (true), or came back: the contact's app may have crashed, and
   * once it starts again its offer is on Pkarr, which nothing on a dead data link says. Read fast for as long as it
   * lasts (the connection is given up or back within seconds), not at the connected pace. One read as it went
   * `disconnected` found only an offer already out: an app back a moment later (a tab opened again by hand) waited for
   * the connection's grace to run out (web/restart-relink.spec.ts, 20 s on a busy machine). Never longer than
   * `STALLED_LOOK_MS`, whatever becomes of the connection.
   */
  setDataLinkStalled(stalled: boolean): void {
    this.windowClock();
    if (stalled === Date.now() < this.stalledUntil) return;
    this.stalledUntil = stalled ? Date.now() + STALLED_LOOK_MS : 0;
    if (stalled) this.pollNow();
  }

  async setCallSignal(signal: string | null): Promise<void> {
    this.callSignal = signal;
    this.windowClock();
    this.lastActivity = Date.now();
    await this.publish().catch(() => {});
    this.pollNow();
  }

  /** Includes encryption, DNS encoding and the actual concurrent record budget. */
  fitsRtcSignal(signal: string): boolean {
    try {
      buildLinkRecords(this.identity.pubKeyZ32, { messages: this.sentBuffer, ackTimestamp: this.myAck,
        nick: this.nick, callSignal: this.callSignal, rtcSignal: signal, services: this.getServices(), transports: this.transports }, this.encKey);
      return true;
    } catch { return false; }
  }

  /**
   * A group link's transports and how to dial them (`_tr`, `encodePacketTransports`): published with the next packet,
   * now if it changed. `null` publishes none, which is what every link but a group's with an app lacking WebRTC does.
   */
  setTransports(value: string | null): void {
    if (this.transports === value) return;
    this.transports = value;
    if (!this.running) return;
    // A first packet still held back (`firstPublish`) carries it when it goes; one already out does not.
    if (this.firstPublishTimer && !this.lastPublishedAt && !this.publishing) return;
    void this.publish().catch(() => {});
  }

  async setRtcSignal(signal: string | null, reportFailure = false): Promise<void> {
    if (this.rtcSignal === signal) return;
    this.rtcSignal = signal;
    if (signal === null) { this.rtcAttempt++; this.rtcAttemptOut = false; }
    // A signal taken back (the session opened, or the attempt ended) is nothing the contact waits for: upkeep.
    if (reportFailure) await this.publish(signal === null);
    else await this.publish(signal === null).catch(() => {});
    if (signal) this.pollNow();
  }

  /**
   * Hands over the messages the peer has not acknowledged, for delivery over
   * the data link. That channel is reliable, so they leave the Pkarr buffer.
   */
  takeUnacknowledged(): CompactMessage[] {
    const pending = this.sentBuffer;
    if (pending.length === 0) return [];
    this.sentBuffer = [];
    this.events.onPeerAck?.(Math.max(...pending.map((m) => m.t)));
    void this.publish().catch(() => {});
    return pending;
  }

  /** Call after the list of shared services changed. A first publish still being held back will say it all. */
  async refreshAdvertisement(): Promise<void> {
    if (this.firstPublishTimer) return;
    await this.publish().catch(() => {});
  }

  /** Sends a chat message through Pkarr. Returns an error string, or null on success. */
  async sendMessage(text: string, timestamp = Date.now()): Promise<string | null> {
    const byteLength = utf8Encode(text).length;
    if (byteLength > MAX_DHT_TEXT_BYTES) {
      return `Message too large for DHT (${byteLength} bytes, max ${MAX_DHT_TEXT_BYTES}). Try a shorter message or share a link instead.`;
    }
    this.windowClock();
    this.lastActivity = Date.now();
    this.sentBuffer = [...this.sentBuffer, { t: timestamp, m: text }];
    this.upkeepOnly = false;
    try {
      const kept = await this.publishOnce(true);
      if (kept === 0) return "Message could not be published — DHT payload limit exceeded.";
    } catch (error) {
      // The message stays in the buffer; keep trying instead of losing it.
      if (this.publishRetryTimer) clearTimeout(this.publishRetryTimer);
      this.publishRetryTimer = setTimeout(() => void this.publish(true).catch(() => {}), this.retryDelay(error));
      // Not an error for the sender: it is queued, and the connection status shows the trouble (a wait for the
      // relays' budget is none).
      if (!isDiscoveryBudgetError(error)) this.events.onStatus?.("error");
      return null;
    }
    this.pollNow();
    return null;
  }

  pollNow(): void {
    if (!this.running) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    void this.poll();
  }

  /**
   * The device's network came back: a read or publication error from while it was away says nothing now. It goes at
   * once, a pending publication is sent now, and an in-flight read from before is followed by a fresh one.
   */
  networkBack(): void {
    this.networkBackAt = Date.now();
    // What failed on the network before is no reason to wait now.
    this.publishFailures = 0;
    const hadPublish = !!this.discoveryErrors.publish;
    if (this.discoveryErrors.read || hadPublish) {
      this.discoveryErrors = {};
      this.events.onDiscoveryError?.(null);
    }
    if (!this.running) return;
    if (hadPublish || this.publishRetryTimer) void this.publish().catch(() => {});
    if (this.polling) this.pollAgain = true;
  }

  /**
   * The peer's packet is at hand now (a member of the group carried it, `CarriedTransport`): read it. A read under way
   * may be past the point where it would see it, so another follows that one at once rather than at the pace's wait.
   */
  lookNow(): void {
    if (!this.running) return;
    if (this.polling) { this.pollAgain = true; return; }
    this.pollNow();
  }

  /**
   * The next poll's wait. After a window that looked fast for the peer (`expectPeer`), the wait grows with the time
   * since the window ended (on the relays: 4, 4, 8, 16 s, then 30 s) up to the pace's own. A
   * peer's offer held back by its relays' budget lands whenever that frees a request: it used to land seconds after
   * the window, and wait out a whole background poll (30 s) there (2026-09-27). About three more reads a window that
   * ends with no offer.
   */
  private nextInterval(): number {
    const pace = this.pace();
    const interval = this.intervals[pace];
    const since = Date.now() - this.expectUntil;
    // An offer out a while: 4, 4, 8 s… between looks (on the relays), as long as its window lasts.
    const stepping = this.fastStepsAfter ? Date.now() - this.fastStepsAfter : -1;
    // Counted among the app's unused invites while read as one (below).
    const unused = countUnusedInvite(this.transport, this, pace === "background" && since >= 0 && !this.presence.online && this.invite());
    // Looking for the answer to an offer of mine that shares its looks, not on screen (`OFFER_LOOKS_PER_MINUTE`).
    const looking = pace === "fast" && this.offerShared && this.fastStepsAfter > 0 && this.rtcSignalOut !== null && !this.active;
    const lookers = countOfferLooker(this.transport, this, looking);
    const shared = looking ? offerLookWait(lookers) : 0;
    if (pace === "fast" && stepping >= 0) return Math.max(shared, Math.min(OFFER_STEP_MAX * interval, Math.max(2 * interval, stepping)));
    if (shared) return Math.max(shared, interval);
    if (pace === "fast" || pace === "connected" || since < 0) return interval;
    // An invite nobody used, or a joined one whose inviter never came, no longer awaited: the older it is, the less often
    // it is read, as far as their count needs. Nobody there: an inviter gone may have left a packet, its goodbye, before the join.
    if (pace === "background" && !this.presence.online && this.invite()) return unusedInviteWait(Date.now() - this.awaitingSince, interval, unused);
    return Math.min(interval, Math.max(2 * this.intervals.fast, since));
  }

  /**
   * Looking for a contact that went away (`watchPeer`) and has not shown itself back: no signal of mine is out, and no
   * packet of the contact's since then advertises (the one it leaves on its way out does not). The relays' budget gives
   * these reads a share of its own (`PkarrRequestOptions.watch`), so a member watching several that left still reads
   * the one that comes back.
   */
  private watching(): boolean {
    return Date.now() < this.watchUntil && this.rtcSignal === null && !(this.presence.online && this.presence.lastPacketAt > this.watchFrom);
  }

  /** A contact never seen, whose invite was sent lately (`AWAITING_PEER_MS`): its join is due. */
  private awaitingPeer(): boolean {
    return this.presence.lastPacketAt === 0 && Date.now() - this.awaitingSince < AWAITING_PEER_MS;
  }

  /**
   * The windows that read fast or at the active pace end at a time on the wall clock: a device clock set back (an NTP
   * step, a clock that ran ahead set right) moves them back with it. A window is a span of time: a contact gone for a
   * 1 h step was read 2 s apart for the hour, the relays' minute spent on it. The step is read against the monotonic
   * clock, as the waits between automatic dials (`GhostLink.dialClock`); under a second is the two clocks' drift.
   * Every writer of these deadlines calls it first: one set from `Date.now()` before a step was seen would be moved
   * back by that step too (an offer started right after the clock was set back lost its fast window at once). The
   * times things last happened move back with them, their writers and readers calling it first as well: else a contact
   * no longer awaited was awaited again for the step, a chat on screen and quiet read at the active pace, and a packet
   * out before it was still a fresh one.
   */
  private windowClock(): void {
    const now = Date.now(), mono = performance.now();
    const step = this.windowClockAt + (mono - this.windowClockMono) - now;
    this.windowClockAt = now;
    this.windowClockMono = mono;
    if (step < 1_000) return;
    const back = (until: number) => (until > 0 ? Math.max(1, until - step) : until);
    this.fastPollUntil = back(this.fastPollUntil);
    this.fastStepsAfter = back(this.fastStepsAfter);
    this.expectUntil = back(this.expectUntil);
    this.awaitedUntil = back(this.awaitedUntil);
    this.watchUntil = back(this.watchUntil);
    this.lingerUntil = back(this.lingerUntil);
    this.departedUntil = back(this.departedUntil);
    this.stalledUntil = back(this.stalledUntil);
    this.awaitingSince = back(this.awaitingSince);
    this.lastActivity = back(this.lastActivity);
    this.lastPublishedAt = back(this.lastPublishedAt);
    this.transportsAbsentSince = back(this.transportsAbsentSince);
  }

  /** On screen and not live: the other chats leave it room on the relays (`PkarrRequestOptions.front`). */
  private inFront(): boolean {
    return this.active && !this.connected;
  }

  /** How urgently this link looks right now. */
  private pace(): keyof PollIntervals {
    this.windowClock();
    // Connected peers signal over the data link; no reason to hurry Pkarr, unless it stopped answering.
    if (Date.now() < this.stalledUntil) return "fast";
    if (this.connected) return "connected";
    if (Date.now() < this.fastPollUntil) return "fast";
    if (Date.now() < this.watchUntil) return "active";
    // Someone who just sent an invite may look elsewhere while waiting: the join still comes in quickly.
    if (!this.active && this.awaitingPeer()) return "active";
    // A contact that went away, still not back, a daemon's minutes after `watchUntil` (`watchPeer`'s `idleMs`).
    if (!this.active && Date.now() < this.lingerUntil && !(this.presence.online && this.presence.lastPacketAt > this.watchFrom)) return "idle";
    if (!this.active) return "background";
    return Date.now() - this.lastActivity > IDLE_THRESHOLD ? "idle" : "active";
  }

  private scheduleHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      if (!this.running) return;
      if (this.getServices() !== undefined && !this.upkeepWaits()) void this.publish(true).catch(() => {});
      this.scheduleHeartbeat();
    }, PRESENCE_HEARTBEAT);
  }

  /** An unused invite of this side's, no longer awaited, whose packet went out less than `UNUSED_INVITE_UPKEEP_MS` ago. */
  private upkeepWaits(): boolean {
    this.windowClock();
    const now = Date.now();
    return this.ownInvite() && !this.presence.online && !this.connected && now - this.awaitingSince >= AWAITING_PEER_MS && now - this.lastPublishedAt < UNUSED_INVITE_UPKEEP_MS - PRESENCE_HEARTBEAT / 2;
  }

  /**
   * Coalesces publishes: at most one in flight and one queued behind it. `upkeep`: nothing new to say (the heartbeat, a
   * retry of what waits): with nothing else asked for since, the packet goes as upkeep (`publishOnce`).
   */
  private publish(upkeep = false): Promise<void> {
    if (this.silent) return Promise.resolve();
    if (!upkeep) this.upkeepOnly = false;
    else if (!this.publishing && !this.publishRetryTimer) this.upkeepOnly = true;
    if (this.publishing) {
      this.publishAgain = true;
      return this.publishing;
    }
    if (this.publishRetryTimer) clearTimeout(this.publishRetryTimer);
    this.publishRetryTimer = null;
    this.publishing = (async () => {
      let attemptStarted = Date.now();
      try {
        do {
          this.publishAgain = false;
          attemptStarted = Date.now();
          await this.publishOnce(this.running, this.upkeepOnly);
        } while (this.publishAgain && this.running);
      } catch (error) {
        // A signal that is not published is a call that never rings: try again. Held back by the relays' request
        // budget, it goes as soon as the budget frees a request, and nothing is wrong meanwhile.
        if (this.running) {
          const beforeNetworkBack = attemptStarted < Math.min(this.networkBackAt, Date.now());
          if (!isDiscoveryBudgetError(error) && !beforeNetworkBack) this.discoveryResult("publish", error);
          this.publishRetryTimer = setTimeout(() => void this.publish(true).catch(() => {}), beforeNetworkBack ? 0 : this.retryDelay(error));
        }
        throw error;
      } finally {
        this.publishing = null;
      }
    })();
    return this.publishing;
  }

  private async publishOnce(advertise: boolean, upkeep = false): Promise<number> {
    const rtcSignal = advertise ? this.rtcSignal : null;
    const attempt = this.rtcAttempt;
    const started = Date.now();
    let keptMessages: number;
    try {
      // An offer or answer not out yet is what the contact waits for (`PkarrRequestOptions.signal`). Written while this
      // link watches for a contact that went away, the packet is what that contact, back, looks for first (`watch`).
      // The heartbeat of a chat whose data link is up is upkeep nobody waits on: a background write, from the share the
      // relays' budget keeps for those, so it never takes a request a group's door or edges need. As a chat's write,
      // the budget refusing it held the groups back for its reserve: a daemon with 30 live chats sat at the budget
      // while idle, and people joining its group by link waited 80 s to 9 min (bug hunt, 2026-10-08).
      // So is a packet with nothing in it a contact waits for (no signal, no text) while the contact is not there: its
      // last read found it away, or none was made yet in this run (an invite just sent awaits its peer: not that). As a
      // chat's write, the presence of the chats whose contacts were long gone took the relays' minute as the app started,
      // ahead of the chats whose contacts were online and offering (`CHAT_RESERVE_PER_CHAT` in relay.ts). And so is a
      // packet that only takes a signal back (`setRtcSignal`): as a chat's write, the 30 chats that went live as the app
      // started took their offers and answers back in a minute the start had spent, and each, first in line once refused,
      // held back every read of the chats still waiting for an answer until the minute freed.
      const awaited = this.connected || this.presence.online || this.sentBuffer.length > 0 || this.callSignal !== null || this.awaitingPeer();
      const takesBack = !rtcSignal && this.rtcSignalOut !== null;
      const options = (rtcSignal && rtcSignal !== this.rtcSignalOut) || (advertise && this.presenceDueOut) ? { signal: true, ...(this.inFront() && { front: true }) } : this.watching() ? { watch: true }
        : (upkeep && (this.connected || takesBack)) || (!rtcSignal && !awaited) ? { background: true } : undefined;
      this.wroteInBackground = options?.background === true;
      // No relay takes it now: refused before it is built, as before it is signed (`RelayTransport.publishDated`). With
      // 200 chats on the web, the packets built for that were a quarter of the script of a page left alone.
      const held = this.transport.publishHeld?.(this.identity.pubKeyZ32, options);
      if (held) throw held;
      const state = {
        messages: this.sentBuffer,
        ackTimestamp: this.myAck,
        nick: this.nick,
        callSignal: this.callSignal,
        rtcSignal,
        services: advertise ? this.getServices() : undefined,
        transports: advertise ? this.transports : null,
      };
      // A try again of a packet that did not go out, saying the same: the records built for it, not sealed anew. Each
      // sealing is new bytes, and a group edge that is down hands every new packet to members (`CarriedTransport`): an
      // edge to a member who left handed two of them the same packet again at each try the relays' budget held, every
      // few seconds (35 KB a minute on an idle web app with two such edges, bug hunt 2026-11-08).
      const says = JSON.stringify(state);
      const built = this.unsent?.says === says ? this.unsent.built : buildLinkRecords(this.identity.pubKeyZ32, state, this.encKey);
      this.unsent = { says, built };
      keptMessages = built.keptMessages;
      await this.transport.publish(this.identity, built.records, options);
      this.unsent = null;
      this.publishFailures = 0;
    } catch (error) {
      const ms = Date.now() - started, waiting = isDiscoveryBudgetError(error);
      traceLink(this.identity.pubKeyZ32, "publish", { ms, rtc: !!rtcSignal, error: String(error), ...(waiting && { waiting, retryInMs: error.retryInMs }) });
      this.events.onPublish?.({ ms, rtc: !!rtcSignal, error: error instanceof Error ? error.message : String(error), ...(waiting && { waiting, retryInMs: error.retryInMs }) });
      throw error;
    }
    const ms = Date.now() - started;
    this.windowClock();
    this.lastPublishedAt = Date.now();
    if (advertise) this.presenceDueOut = false;
    // Signaling's fast window counts from when its signal went out: one the relays' budget held back for most of the
    // window (an offer held 50 s) would otherwise have its answer read at the background pace (2026-09-27).
    const signalOut = !!rtcSignal && rtcSignal !== this.rtcSignalOut;
    this.signalReadsLeft = signalOut ? SIGNAL_OUT_READS : rtcSignal ? this.signalReadsLeft : 0;
    this.windowClock();
    if (signalOut && this.fastPollUntil > 0) {
      const lapsed = this.fastPollUntil <= Date.now() || (this.fastStepsAfter > 0 && this.fastStepsAfter <= Date.now());
      this.fastPollUntil = Math.max(this.fastPollUntil, Date.now() + (this.fastStepsAfter ? OFFER_LOOK_MS : FAST_POLL_MAX_MS));
      // An offer's first seconds of fast looks count from then too.
      if (this.fastStepsAfter) this.fastStepsAfter = Date.now() + OFFER_FAST_MS;
      // Its next look was put off to a slower pace: it comes at the fast one now.
      if (lapsed) this.pollNow();
    }
    this.rtcSignalOut = rtcSignal;
    if (rtcSignal && attempt === this.rtcAttempt) this.rtcAttemptOut = true;
    traceLink(this.identity.pubKeyZ32, "publish", { ms, rtc: !!rtcSignal, advertise });
    this.events.onPublish?.({ ms, rtc: !!rtcSignal, ...(signalOut && { signalOut }) });
    this.discoveryResult("publish");
    return keptMessages;
  }

  /**
   * When a publish that failed goes again: when the relays' budget frees a request, if that held it back; a chat's or a
   * group's write within `PUBLISH_RETRY_MS` meanwhile, which keeps it first in line, a background one when its share frees.
   * Any other failure: when the relays, each refusing it here now, ask one again (`publishAskedAgainIn`: a try before is
   * refused the same way, and that one is the request that finds them back), else after `PUBLISH_RETRY_MS`, twice as
   * long at each failure in a row; within `PUBLISH_RETRY_MAX_MS` either way.
   */
  private retryDelay(error: unknown): number {
    if (!isDiscoveryBudgetError(error)) {
      const backoff = PUBLISH_RETRY_MS * 2 ** Math.min(this.publishFailures++, 8);
      return Math.min(PUBLISH_RETRY_MAX_MS, Math.max(PUBLISH_RETRY_MS, publishAskedAgainIn(error) || backoff));
    }
    return budgetRetryMs(error, BUDGET_RETRY_MIN_MS, this.wroteInBackground ? BACKGROUND_RETRY_MAX_MS : PUBLISH_RETRY_MS);
  }

  private discoveryResult(operation: "publish" | "read", error?: unknown): void {
    if (error !== undefined) this.discoveryErrors[operation] = `Could not ${operation} discovery: ${error instanceof Error ? error.message : String(error)}`;
    else delete this.discoveryErrors[operation];
    this.events.onDiscoveryError?.(Object.values(this.discoveryErrors).join(". ") || null);
  }

  private async poll(): Promise<void> {
    if (!this.running || this.polling) return;
    this.polling = true;
    this.events.onPoll?.({ polling: true, nextInMs: 0 });
    const started = Date.now();
    // A read the relays' budget held back: the next one goes when the budget frees a request.
    let heldBackMs: number | undefined;
    /** This read is one of `SIGNAL_DUE_READS`: one the budget held back asked nothing of the relays, and is not counted. */
    let dueRead = false;
    try {
      // A look that can wait (nobody watching, nothing expected) says so: a transport with a request
      // budget spends only part of it on those, and keeps the rest for links that are signaling.
      const pace = this.pace();
      // This side's offer is out, and this read looks for its answer, or its offer or answer just went out
      // (`SIGNAL_OUT_READS`), or the contact's offer is due now (`SIGNAL_DUE_READS`): signaling (`PkarrRequestOptions.signal`).
      const signalOut = pace === "fast" && this.rtcSignalOut !== null && (this.fastStepsAfter > 0 || this.signalReadsLeft > 0);
      const signal = signalOut || (pace === "fast" && this.dueSignalReadsLeft > 0);
      if (signalOut) { if (!this.fastStepsAfter) this.signalReadsLeft--; }
      else if (signal) { this.dueSignalReadsLeft--; dueRead = true; }
      const watch = !signal && this.watching();
      // In its first seconds, when an app that restarts has its offer out (`PkarrRequestOptions.departed`). Not `watch`
      // alone: a packet the contact put just before its goodbye, read only after it, advertises, and looks like it is back.
      const departed = !signal && Date.now() < this.departedUntil;
      // An invite this side made, its joiner due: the knock is read here (`PkarrRequestOptions.awaited`).
      const awaited = !signal && this.ownInvite() && this.awaitingPeer();
      // A daemon's idle-pace reads of a contact long gone (`watchPeer`'s `idleMs`) can wait as much.
      const background = pace === "background" || pace === "connected" || (pace === "idle" && !this.active);
      // Back after a restart: the offer waits on this read (`PkarrRequestOptions.resume`).
      const resume = !signal && !watch && (this.resumeReads || Date.now() < this.awaitedUntil);
      // Every relay out of reach: what they gave last still stands for the contact, but the read says it failed. Taken as
      // the answer, the link never said it could not read its contact, and the engine let a gone contact's HyperDHT
      // listener go for the whole outage (`contactUnread`), where only that listener could bring the contact back.
      let unread: RelaysFailedError | undefined;
      const packet = await this.transport.resolve(this.peerPubKeyZ32, { background, urgent: pace === "fast", ...(signal && { signal }), ...(watch && { watch }), ...(departed && { departed }), ...(awaited && { awaited }), ...(this.inFront() && { front: true }), ...(resume && { resume }) }, false)
        .catch((error: unknown) => { if (!(error instanceof RelaysFailedError)) throw error; unread = error; return error.kept; });
      if (!this.running) return;
      // A clock set back during the read: the stamps set from what it found are on the clock as it is now.
      this.windowClock();
      const beforeNetworkBack = started < Math.min(this.networkBackAt, Date.now());
      if (unread && beforeNetworkBack) { unread = undefined; this.pollAgain = true; }
      this.discoveryResult("read", unread);
      const ms = Date.now() - started;
      const wasOnline = this.presence.online, wasSeen = this.presence.lastPacketAt;
      // What this read finds that the read before did not have came in between, by this device's clock.
      const readBefore = this.lastReadAt, peerPacketBefore = this.peerPacketAt;
      const answered = this.transport.readAnsweredAt?.(this.peerPubKeyZ32);
      const read = answered !== undefined && answered >= started;
      if (read) this.lastReadAt = started;
      if (read || !this.transport.readAnsweredAt) this.resumeReads = false;
      if (packet && (read || !this.transport.readAnsweredAt)) this.awaitedUntil = 0;
      this.readMissed = !!this.transport.readAnsweredAt && !read;
      if (this.readMissed) heldBackMs = this.transport.readHeldBackFor?.(this.peerPubKeyZ32);

      let receivedNew = false;
      // The packet an inviter puts under the contact's key before they join (`emptyLinkRecords`), so
      // their first packet lands faster, says nobody is there yet.
      const batch = packet ? parseLinkRecords(packet, this.encKey) : null;
      if (batch && isEmptyLinkPacket(batch)) {
        if ((globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace) traceLink(this.identity.pubKeyZ32, "poll", { ms, pace, placeholder: true });
      } else if (batch) {
        if (batch.peerAck > 0) {
          this.sentBuffer = this.sentBuffer.filter((m) => m.t > batch.peerAck);
          this.events.onPeerAck?.(batch.peerAck);
        }

        if (batch.latestTimestamp > 0 && batch.latestTimestamp > this.lastSeenTimestamp) {
          const fresh = batch.messages.filter((m) => m.timestamp > this.lastSeenTimestamp);
          this.lastSeenTimestamp = batch.latestTimestamp;
          this.myAck = batch.latestTimestamp;
          this.lastActivity = Date.now();
          receivedNew = true;
          if (fresh.length > 0) this.events.onMessages?.(fresh, batch);
        }

        // No further ahead than readers take a date (`newerPacket`): anyone holding the invite can date a packet under the
        // peer's key, and a later offer dated before this one does not read as seen arriving (`offerIsFresh`).
        if (read && batch.packetTimestamp > this.peerPacketAt) this.peerPacketAt = Math.min(batch.packetTimestamp, Date.now() + PKARR_FUTURE_SKEW_MS);
        // How long ago the peer published is measured on this clock, from when its packet was first read here.
        const seenAt = batch.packetTimestamp === wasSeen ? presenceSeenAt(this.presence) : Math.max(readBefore, Math.min(batch.packetTimestamp, Date.now()));
        const online = batch.services !== null && Date.now() - seenAt < PRESENCE_WINDOW;
        this.presence = {
          online,
          lastPacketAt: batch.packetTimestamp,
          seenAt,
          nick: batch.nick,
          services: online ? batch.services : null,
        };
        // Before presence: a dial that presence starts ranks with them.
        if (batch.transports !== null) {
          this.transportsAbsentSince = 0; this.transportsGone = false;
          if (batch.transports !== this.lastTransportsIn) {
            this.lastTransportsIn = batch.transports;
            this.events.onPeerTransports?.(batch.transports);
          }
          if (this.transportsUnsaid) { this.transportsUnsaid = false; this.events.onPeerTransportsUnsaid?.(false); }
        } else if (batch.services !== null && !this.transportsGone) {
          // It advertises, and `_tr` is left out for size only after `_svc` is (`buildLinkRecords`): it set none.
          this.transportsAbsentSince ||= Date.now();
          if (!this.transportsUnsaid && this.lastTransportsIn !== null) { this.transportsUnsaid = true; this.events.onPeerTransportsUnsaid?.(true); }
          if (Date.now() - this.transportsAbsentSince >= TRANSPORTS_GONE_MS) {
            this.transportsGone = true;
            // The value it said before, said again later, is news again.
            this.lastTransportsIn = null;
            this.events.onPeerTransportsGone?.();
          }
        }
        this.events.onPresence?.(this.presence);
        if (read && readBefore && batch.packetTimestamp !== wasSeen) this.events.onPeerClock?.(batch.packetTimestamp, readBefore, Date.now());

        if (batch.callSignal !== null && batch.callSignal !== this.lastCallSignalIn) {
          this.lastCallSignalIn = batch.callSignal;
          this.events.onCallSignal?.(batch.callSignal);
        }
        this.peerRtcSignal = batch.rtcSignal;
        const newSignal = batch.rtcSignal !== null && batch.rtcSignal !== this.lastRtcSignalIn;
        // A slow read, the contact's first packet, or a signal: the steps of a pairing, timed. Every
        // read when a measurement asked for the whole trace.
        if (ms > 1_500 || (online && !wasOnline) || batch.packetTimestamp !== wasSeen || newSignal || (globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace)
          traceLink(this.identity.pubKeyZ32, "poll", { ms, pace, online, age: Date.now() - batch.packetTimestamp, seen: Date.now() - seenAt, rtc: newSignal, first: wasSeen === 0 });
        if (newSignal) {
          // The offer that was due is here: what follows it reads as its answer's (`SIGNAL_OUT_READS`).
          this.dueSignalReadsLeft = 0;
          this.lastRtcSignalIn = batch.rtcSignal!;
          this.events.onRtcSignal?.(batch.rtcSignal!, readBefore ? { since: readBefore, after: peerPacketBefore || null } : undefined);
        }
      } else if (ms > 1_500 || (globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace) traceLink(this.identity.pubKeyZ32, "poll", { ms, pace, packet: false });

      if (receivedNew) await this.publish().catch(() => {});
      this.events.onStatus?.("online");
      if (!this.firstPollDone) { this.firstPollDone = true; this.events.onFirstPoll?.(); }
    } catch (error) {
      this.readMissed = true;
      if (this.running) {
        traceLink(this.identity.pubKeyZ32, "poll", { ms: Date.now() - started, error: String(error) });
        // A read the relays' request budget held back (nothing known yet to answer from) is a wait: the next poll reads.
        if (isDiscoveryBudgetError(error)) heldBackMs = error.retryInMs;
        else if (started < Math.min(this.networkBackAt, Date.now())) this.pollAgain = true;
        else {
          this.discoveryResult("read", error);
          this.events.onStatus?.("error");
        }
        if (!this.firstPollDone) { this.firstPollDone = true; this.events.onFirstPoll?.(); }
      }
    } finally {
      this.polling = false;
      if (dueRead && heldBackMs !== undefined) this.dueSignalReadsLeft++;
      if (this.running && this.pollAgain) {
        this.pollAgain = false;
        if (this.pollTimer) clearTimeout(this.pollTimer);
        this.pollTimer = null;
        void this.poll();
      } else if (this.running && !this.pollTimer) {
        const interval = this.nextInterval();
        // The interval is a period, counted from the start of this read: a read that took long (a key
        // nobody has yet, a relay asking its DHT) does not push the next one further out. A read the budget held back
        // reads again when it frees a request, where the relays take it in turn per key (`READ_TURN_MS` in relay.ts):
        // at the next poll, the chats that had just taken a request took the next. A clock set back during the read is no
        // time taken: counted as less than none, the next read waited for as long as the clock went back.
        const wait = heldBackMs !== undefined ? Math.min(interval, Math.max(BUDGET_RETRY_MIN_MS, heldBackMs)) : Math.max(MIN_POLL_GAP_MS, interval - Math.max(0, Date.now() - started));
        this.events.onPoll?.({ polling: false, nextInMs: wait });
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null;
          void this.poll();
        }, wait);
      }
    }
  }
}
