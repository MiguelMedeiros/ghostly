import type { RatchetBox } from "./ratchet";
import { DhtDelivery, DHT_PACKET_BUDGET, DHT_TEXT_TOO_LONG, type DeliveryMode, type DhtDeliveryState, type DhtDeliveryView , type DhtPacketFacts } from "./dhtDelivery";
import type { DhtFileAnnouncement, DhtFileOffer } from "./dhtFiles";
import { MESSAGE_PACED } from "./sendRefusals";
import { PairedFiles } from "./pairedFiles";
import { TransportSwitch, allowedTransports, type SwitchPlan } from "./transportSwitch";
import { proofHash, type ProofAdapter, type ProofScope } from "./peerProofs";
import { IDENTITY_FRAME_LIMIT, IDENTITY_FRAME_WINDOW_MS, IDENTITY_MAX_FRAME, type IdentityScope } from "./identityProofs";
import { sha256 } from "@noble/hashes/sha2.js";
import { identityFromSeedB64, publicKeyFromZ32 } from "./identity";
import { TRANSPORTS, automaticTransport, irohRelayUrl, checkedDescriptors, rankTransports, relayedTransports, transportOrder, type NativeEndpoint, type NativeBinding, type NativeTransport, type PairedTransport, type TransportDescriptors } from "./pairedTransports";
import { dialDescriptors, encodePacketTransports, parsePacketTransports } from "./capsRecord";
import { sanitizeNick } from "./text";
import { sanitizeAvatar } from "./avatar";
import { parseLinkPreview, type LinkPreview } from "./linkPreview";
import { pairedReplyAuthor, readReply, wireReply, type WireReply } from "./replies";
import { readForwarded } from "./forwards";
import { readStatusCard, type StatusCard } from "./statusCards";
import { randomBytes, toBase64Url, toZ32, utf8Encode } from "./bytes";
import { fitSignedPairedSignal, fitSignedPairedSignalWith, verifyPairedSignal } from "./pairedSignal";
import { deviceFrameCapability, signDeviceTransports, unsignedDeviceTransports, verifyDeviceTransports, type DeviceCapability, type DeviceFrame } from "./deviceLink";
import { parseRtcSignal, type SignalSight } from "./signal";
import { PairedSession, SESSION_FRAME_MAX, type PairingState, type PairingCredentials, type PaymentMethodName } from "./pairedSession";
import { DataLink, type DataLinkState } from "./datalink";
import type { DirectEvidence } from "./directPath";
import {
  CHUNK_KIND,
  LIMITS,
  PROTOCOL_VERSION,
  decodeChunk,
  decodeControl,
  encodeControl,
  type FrameChannel,
} from "./frames";
import { FileTransfers, type FileInfo, type FileSink } from "./files";
import {
  HttpClient,
  HttpHost,
  GhostlyHttpError,
  type ClientRequest,
  type ClientResponse,
  type HostedHttpService,
  type LocalFetch,
} from "./http";
import type { LinkParams } from "./invite";
import type { Payment, PaymentAsk, PaymentRequest, PaymentResult } from "./payments";
import { EXPECT_PEER_MS, OFFER_FAST_MS, WATCH_PEER_MS, LinkSession, presenceSeenAt, type LinkStatus, type PeerPresence, type PollIntervals } from "./link";
import type { ResolvedLink } from "./records";
import { servicesFromWire, servicesToWire, type ServiceAd } from "./services";
import { PairedHttp, type PairedHttpBodies } from "./pairedHttp";
import { CALLS_CAPABILITY, FILES_CAPABILITY, FILES_BINARY_CAPABILITY, KNOWN_SESSION_CAPABILITIES, SERVICES_CAPABILITY, SESSION_CAPABILITIES_FRAME, SessionCapabilities, parseSessionCapabilities, TYPING_CAPABILITY, STATUS_CAPABILITY, REACTIONS_CAPABILITY, EDIT_CAPABILITY, WAKE_SESSION_CAPABILITY, PIN_CAPABILITY, STATUS_CARD_CAPABILITY, BUTTONS_CAPABILITY, UPGRADE_CAPABILITY, APPS_CAPABILITY, APP_RANGES_CAPABILITY, type SessionCapability } from "./pairedCapabilities";
import { APP_DATA_MAX_BYTES, APP_FRAME, APP_RESUME_GRACE_MS, AppSessions, appDataBytes, appCloseFrame, appDataFrame, appOpenFrame, type AppFrameEvent, type AppSendError } from "./pairedApps";
import { APP_RANGE_DATA_KIND, APP_RANGE_FRAMES, APP_RANGE_LIMITS, AppRanges, appRangeChunk, appRangeDataFrame, appRangeErrorFrame, decodeAppRangeData, encodeAppRangeData, readAppRangeFrame, type AppRangeTask } from "./pairedAppRanges";
import { WAKE_FRAME, parseWakeFrame, wakeFrame, type WakeTarget } from "./pairedWake";
import { CONTACT_ASKER_FRAME, type ContactAskerFrame } from "./contactRecords";
import { REACTED_FRAME, REACTION_FRAME, REACTION_LIMITS, ReactionWindow, parseReactedFrame, parseReactionFrame, reactedFrame, reactionFrame, type WireReaction } from "./reactions";
import { PINNED_FRAME, PIN_FRAME, PIN_LIMITS, parsePinFrame, parsePinnedFrame, pinFrame, pinnedFrame, type WirePin } from "./pins";
import { TYPING_FRAME, TypingReceiver, TypingSender, type TypingActivity } from "./pairedTyping";
import { STATUS_FRAME, StatusReceiver, StatusSender, type StatusState } from "./pairedStatus";
import { EDIT_FRAME, EDIT_RATE_WINDOW_MS, EDIT_RECEIVE_LIMIT, EDITED_FRAME, RateWindow, dhtEditId, editFrame, editedFrame, parseEditFrame, parseEditedFrame, validEditMessage, validEditNumber, type WireEdit } from "./pairedEdits";
import { FILE_FRAMES, FILE_LIMITS, decodeFileData, encodeFileData } from "./chatFiles";
import { CALL_RATE_WINDOW_MS, CALL_RECEIVE_LIMIT, PAIRED_CALL_FRAME, PairedCalls, parsePairedCallFrame } from "./pairedCalls";
import { heardCallSignal } from "./callSignal";
import { traceLink } from "./linkTrace";
import { isDiscoveryBudgetError, type PkarrTransport } from "./transport";
import { GROUP_VERSION_LARGE } from "./groupCommits";
import { GROUP_VERSION_HUBS } from "./groupHubs";
import { GROUP_VERSION_SIGNALS } from "./groupSignals";
import { GROUP_VERSION_FILES } from "./groupFiles";
import { PairingTracker, type PairingProgress, type PairingRole } from "./pairingProgress";
import { engineError } from "./engineErrors";

/**
 * One link to one peer, complete: Pkarr presence and signaling, the WebRTC
 * data link, and the services multiplexed on top of it. Platform specifics
 * (how to reach Pkarr, how to create a peer connection, how to reach a local
 * HTTP server) are injected, so Desktop and Browser run the same code.
 */
/** Unanswered offers are repeated less and less often: 1.5, 3, 6, then every 12 minutes. */
/** After a failed attempt: 20 s, then doubling up to 3 min. Someone opening the chat starts it over. */
const AUTO_CONNECT_RETRY_MS = 20_000;
/**
 * Back after a restart (`resume`), a first automatic dial that failed within this long reached nobody (a HyperDHT hole
 * punch aborted at once on loopback, 4-13 ms): it is tried again after `INSTANT_FAIL_RETRY_MS`, once, before it counts.
 * Counted, it held the chat 40 s while the app's other chats came back in 0.5-3 s (DHT-direct lab, 2026-10-17).
 */
const INSTANT_FAIL_MS = 100;
const INSTANT_FAIL_RETRY_MS = 3_000;
/**
 * The same for the first dial after the contact came back (`peerPacketArrived`): an app whose network comes back on
 * publishes before its listener is announced again, and a dial that fast found nobody (HyperDHT's PEER_NOT_FOUND, 200 ms
 * at 100 ms RTT). Counted, it held the chat 41 s while the app's other chats came back in 1-3 s (DHT-direct lab, 2026-10-19).
 */
const BACK_INSTANT_FAIL_MS = 500;
/** A group link with nothing to dial looks fast for the member's `_tr` on this many attempts, then at its own pace. */
const PACKET_TRANSPORTS_FAST_ATTEMPTS = 3;
/** A native transport that fails this many attempts in a row is skipped for `DEMOTE_MS`, while another remains (WISP 100). */
/** Pinned over the DHT with no stream up this long after, a first pairing shows as on the DHT (WISP 400). */
export const DHT_PIN_GRACE_MS = 10_000;
/** Back after a restart (`resume`), dials wait this long at most for the native endpoint that carried the chat to start. */
export const RESUME_WAIT_MS = 10_000;
/**
 * Two dials crossing: how long the lower key's side waits for its own to connect before it takes the contact's. Two
 * dials that both go through connect within a round trip of each other: each side's preface goes out as the other's
 * dial reaches it. One not connected by then has stalled (a HyperDHT stream that opened and carries nothing, dialled
 * again only 2 s later) or goes to an endpoint the contact no longer runs: waiting for it held a working connection
 * back 0.9-1.9 s (DHT-direct lab, 5 of 20 first pairings). Taken, this side's dial is closed when it lands, and on the
 * contact's side it never authenticates (`attachReplacement`).
 */
export const CROSSED_WAIT_MS = 500;
/**
 * A session this side dialled this recently is one a crossing dial of the contact's may meet (both connected): the
 * lower key keeps its own. Older, the session is one the contact has since lost (its app restarted), and its dial
 * takes over.
 */
export const CROSSED_FRESH_MS = 10_000;
/**
 * A dial of the contact's that meets such a session waits this long for that session to answer a ping. It answers when
 * the dials crossed (the contact holds this side's dial too); it does not when the contact's app ended since and is
 * back: its dial then takes over. Refused outright, that dial left the contact waiting for the dead session's end, 16.6
 * to 18.9 s (CLI daemons over HyperDHT, the contact killed 1 to 3 s after this side's knock, 5 of 5). A round trip is
 * 7 ms on loopback and under 0.5 s over a relayed Iroh.
 */
export const CROSSED_PROBE_MS = 1_500;
/** Frames a connection waiting on `probeCrossed` keeps for the session that may take it: a handshake's few. */
const PROBE_EARLY_FRAMES = 8;
/** A WebRTC attempt under way, not yet open: what a member's packet saying it has no WebRTC ends (`peerPacketTransports`). */
const WEBRTC_ATTEMPT: ReadonlySet<DataLinkState> = new Set(["offering", "answering", "connecting"]);
/** A joiner gathers its offer while it first looks for the inviter (`dialEarly`) only this soon after the join. */
export const EARLY_DIAL_JOIN_MS = 60_000;
/** What a joiner is told when someone else used the invite first (`DhtDeliveryView.inviteTaken`). */
export const INVITE_TAKEN = "Someone else joined with this invite first. Ask your contact for a new one.";
/**
 * A dial the contact made while its mailbox, as last read here, said DHT-only waits this long for the read that says
 * it left (the mailbox is read at the DHT pace meanwhile), then closes.
 */
export const BLOCKED_DIAL_WAIT_MS = 10_000;
/**
 * A connection dialled in on a pinned chat must authenticate within this long, or it closes. Anyone who read the
 * endpoint from the record can dial it: until it proves the pinned key it holds no place a person waits on. A native
 * connection this side dialled on a pinned chat has as long too: its path is up when it opens, and the handshake takes
 * a few round trips, so one still unfinished by then carries nothing (a relay path that died with the handshake), and
 * the chat dials again rather than hold it until QUIC's idle timeout (Omarchy, 2026-10-01: the web app had refused the
 * Desktop's knock 15 s in, and the Desktop dialled again only 30 s in).
 */
export const UNPROVEN_AUTH_MS = 15_000;
/**
 * Connections dialled in that authenticate at once beside the one waiting to take over (`contend`). Whoever read the
 * endpoint and dials it over and over pushes out only the oldest of them: the contact's, a few round trips long, is
 * pushed out only by this many dials within those round trips.
 */
export const DIALED_IN_CONTENDERS = 8;
/**
 * A native connection this side dialled that has not authenticated this long after it opened, while the contact's
 * record names a newer way to dial it: the dial went to an old address (the web app's Iroh homed on another relay after
 * a restart), and the chat dials the new one at once. Sooner, it is a handshake still under way.
 */
export const REDESCRIBED_GRACE_MS = 3_000;
/**
 * A WebRTC offer this side made that has no answer after this long: a direct native transport ranked after WebRTC is
 * dialled meanwhile, the offer still standing, and whichever goes live first carries the chat. The contact may not read
 * the offer for a while (a live chat reads every minute), or the relays' request budget may hold its answer back until
 * its answering attempt is over, and the offer would wait out its attempt timeout (`CONNECT_TIMEOUT_MS`, 90 s). A native
 * dial takes a second and no request to the relays.
 */
export const RACE_DIRECT_MS = 8_000;
/**
 * A relayed one waits until a contact reading in the background (every 30 s) has had its look: a chat that went live
 * over a relay stays there (no probing while live, WISP 100), where the answer would have made it direct.
 */
export const RACE_RELAYED_MS = 40_000;
/**
 * A relayed transport dialled ahead of the others (Automatic's Iroh through its relay, WISP 100 revision 2026-11-08) has
 * this long before the next ranked one is dialled too, the first still going: whichever goes live first carries the
 * chat. Through a relay that answers it connects well within it (0.1-0.9 s measured); one that reaches nobody (the
 * relay down, the contact no longer on it) gives up only at Iroh's connect timeout, 20 s, and held the WebRTC offer back
 * that long at every return: 26-30 s to live between two CLIs with the Iroh relay down, 4 s with WebRTC chosen.
 */
export const RELAYED_FIRST_MS = 3_000;
/**
 * A WebRTC offer this side made that was answered, and has not connected this long after the answer was applied: where
 * a path exists ICE finds it in a second or two, so there is none (a VPN's NAT, a firewall that drops UDP, and no TURN
 * server), and every transport ranked after WebRTC is dialled now, the relayed ones too, the attempt still standing.
 * Without it the chat waited for ICE to give up (about 15 s in Chromium, the attempt's 90 s where the connection never
 * says `failed`), then for the next attempt.
 */
export const RACE_ANSWERED_MS = 6_000;
/**
 * WebRTC that could not start an attempt at all (no candidate gathered: UDP blocked, a VPN's browser extension; or no
 * connection could be made) is tried last for this long: each try costs its stall time (`GATHER_STALL_MS` three times
 * over) before the transport that works is dialled.
 */
export const RTC_UNSTARTED_MS = 10 * 60_000;
/** A transport due in the race that cannot be dialled yet (its endpoint still starting, no address of the contact's) is looked at again this often. */
const RACE_RETRY_MS = 2_000;
export const DEMOTE_AFTER_FAILURES = 3;
export const DEMOTE_MS = 60 * 60_000;
const AUTO_CONNECT_MAX_RETRY_MS = 3 * 60_000;
/**
 * WebRTC here refused more answers to this side's offers in a row than the data link offers again at once for
 * (`ANSWER_REFUSED_REDIALS`): libdatachannel's race, which on a loaded core can refuse a whole run of them. The contact
 * was there each time, so the next offer goes after a short pause, doubled each time, up to this many pauses, rather
 * than after the backoff of failed dials (three minutes after five): a member let in to a group over slow relays was
 * up with another member only 34 s after its welcome, and 180 s when that late dial was refused too (meshSignals on
 * CI, 2026-10-11). Past them, the backoff as before: an answer that never goes in must not become a stream of offers.
 */
export const ANSWERS_REFUSED_PAUSES = 3;
export const ANSWERS_REFUSED_PAUSE_MS = 2_000;
/**
 * A first pairing is different: the contact is right there, having just read the invite, so an attempt
 * that did not make it in `PAIRING_ATTEMPT_MS` is given up and the next one starts after `PAIRING_RETRY_MS`
 * (doubling up to `PAIRING_MAX_RETRY_MS`), instead of the 90 s and 20 s a saved contact's reconnect waits.
 */
export const PAIRING_ATTEMPT_MS = 15_000;
export const PAIRING_RETRY_MS = 3_000;
const PAIRING_MAX_RETRY_MS = 30_000;
/**
 * How long a first pairing that has not gone live keeps a first pairing's dials (`firstPairing`): both sides, at
 * `PAIRING_RETRY_MS`. Past it, a chat that only ever ran on the DHT dials as a saved contact's does.
 */
export const FIRST_PAIRING_PACE_MS = 10 * 60_000;
/** A packet published this recently is fresh enough for whoever comes back to the chat. */
const RECENTLY_PUBLISHED_MS = 5_000;
/** An inviter that sees the joiner without its offer waits this long for one before offering itself. */
export const INVITER_DIAL_GRACE_MS = 2_500;
/**
 * Liveness of a paired session: a ping this often, and the session is taken for dead after this many
 * pings in a row with nothing at all back. Counted in pings, not seconds, so a throttled background
 * tab (timers once a minute) is not mistaken for a dead peer. Only once the peer has answered a ping:
 * older apps drop the frame and must not be cut off for it.
 */
export const LIVENESS_PING_MS = 15_000;
/**
 * After a live switch the old channel stays open this long, unread, before it is closed: the contact swaps on its own
 * side a round trip later, and seeing its current channel close first would make it drop the whole session.
 */
export const SWITCH_RETIRE_MS = 3_000;
/**
 * A move's native dial that found no announce of the contact (HyperDHT's PEER_NOT_FOUND) is made again this long after,
 * for as long as the move lasts: the contact is live (its policy came over the open session), and its endpoint is not
 * announced while a channel is live: a move back to HyperDHT within ~5 s of leaving it, before the session left behind
 * had retired (`SWITCH_RETIRE_MS`) and the endpoint was announced again, found nobody. The move gave up at once and the
 * chat waited the 20 s retry (20.0-20.1 s in 3 of 3 cycles on two CLI daemons, a 2 s gap between moves).
 */
const SWITCH_FIND_RETRY_MS = 1_000;
/**
 * A receiver takes at most this many `paired-rtc` frames from a contact per `RTC_SIGNAL_RATE_WINDOW_MS`, counted before
 * their signature is checked; the rest are dropped. Each offer taken builds a new peer connection (and gathers for it).
 * A person's busiest minute is under half of it, 30 frames: five moves to WebRTC (one every 12 s, back and forth), each
 * with every offer again that refused answers bring (`ANSWER_REFUSED_REDIALS`) and both sides offering at once. One
 * move without a refusal takes one or two. A signal dropped here is a move that does not connect: the chat stays where
 * it is, as with any failed move.
 */
export const RTC_SIGNAL_RECEIVE_LIMIT = 60;
export const RTC_SIGNAL_RATE_WINDOW_MS = 60_000;
export const LIVENESS_MISSED_PINGS = 3;
/**
 * Frames that keep a session going rather than say something of the two people's: what the contact sent last outside
 * these is when the chat was last in use (`canYieldEndpoint`). Every other frame (a text, a receipt, typing, a
 * reaction, an edit, a file, a call, a payment) is use; what this side sends is answered with one of them.
 */
/** How long a session giving its listener up waits after its goodbye before it closes, so the goodbye gets there. */
const YIELD_BYE_MS = 300;
const QUIET_FRAMES = new Set(["paired-ping", "paired-pong", "paired-bye", "paired-policy", "paired-switch-plan", "paired-switch-ready",
  "paired-switch-failed", "paired-switch-keep", "paired-rtc", "paired-adapters", "paired-nick", "paired-avatar", "paired-capabilities",
  "paired-wake", "paired-hold", "paired-payments", "paired-groups", "paired-services", CONTACT_ASKER_FRAME]);
/**
 * What a session a move replaced still reads while its channel retires (`SWITCH_RETIRE_MS`): the contact's texts,
 * reactions, pins and edits, and its receipts of this side's, which it sends on that session until its own side moves.
 * Its files/3 frames too (a cancel, a pause, a file's check): `ChatFiles` answers them on the session now. And its
 * `group-*` frames (WISP 900), still only while both said groups: `Groups` takes each once, whichever session it came on.
 */
const RETIRING_FRAMES = new Set(["paired-message", "paired-received", REACTION_FRAME, REACTED_FRAME, PIN_FRAME, PINNED_FRAME, EDIT_FRAME, EDITED_FRAME, ...FILE_FRAMES]);
/**
 * A ping with nothing at all back this long after it went: the contact may have crashed and started again, with its new
 * offer waiting on the relays, while this side still holds the old session and reads them at a live chat's pace (30 s).
 * They are read now. Nothing more: the session is let go only by `LIVENESS_MISSED_PINGS`, or by the contact's offer
 * (`DataLink.handleSignal`). A connection whose close this side does not hear (node-datachannel never says
 * `disconnected`) otherwise went on until its consent checks gave up, 27 s after the crash (CI run 36741701666).
 */
export const PONG_WAIT_MS = 4_000;
/** How long `handled` waits for the contact to answer its ping before it says it is late. */
export const HANDLED_WAIT_MS = 10_000;
/**
 * Back in front after an absence (`wake`), a live session that ends this soon after it was lost while the app was
 * away (a phone that put it to sleep): the chat resumes as after a restart, not as a session the contact closed.
 */
export const WAKE_LOST_MS = 10_000;
/**
 * Back in front after an absence, an answer this side made to the contact's offer while it was away, still connecting
 * this long after the wake, is let go and the chat dials as a resume. A path that exists connects within a second or
 * two; on a phone the app had answered from the background, the connection sat there until ICE gave up (15 s), and only
 * then did the resume dial: a chat opened on return went live 21 s after the tap (Android emulator, 2026-10-29).
 */
export const WAKE_ANSWER_GRACE_MS = 3_000;

export interface IncomingMessage {
  id?: string;
  text: string;
  timestamp: number;
  nick?: string;
  via: "pkarr" | "datalink";
  batch?: ResolvedLink;
  /** A paired chat's text from the DHT floor: the envelope it came in (`DhtPacketFacts`). */
  packet?: DhtPacketFacts;
  /** The link preview the sender's app attached (`pv`, WISP 401 § Link previews), already checked against the text. */
  preview?: LinkPreview;
  /**
   * The message this one answers (`r`, WISP 401 § Replies), its line cleaned. Over the DHT only the id comes
   * (`s` empty, `f` absent): the receiver finds the rest in its own history.
   */
  reply?: WireReply | { i: string };
  /** How many times it has been forwarded (`fw`, WISP 401 § Forwards); absent for a message written in this chat. */
  forwarded?: number;
  /** A status card (`sc`, WISP 405 · Status Cards), already checked; the text is its fallback. Live session only. */
  card?: StatusCard;
}

/** Frames the contact says of itself and this side saves when they change, each read within its own window. */
type PeerSaidKind = "paired-nick" | "paired-avatar" | "paired-hold" | "paired-payments" | "paired-adapters" | "paired-services" | "svc" | "paired-capabilities";
function peerSaidWindow() {
  return { window: new RateWindow(6, 60_000), read: null as (() => void | Promise<void>) | null, timer: null as ReturnType<typeof setTimeout> | null };
}

/**
 * What files/3 may hold on a session's channel (WISP 501, Backpressure): a quarter of its send budget (native and iroh
 * channels throw past 120 KiB), or the high water mark of a WebRTC channel, which has none.
 */
function filesCap(channel: FrameChannel): number {
  return channel.sendBudget ? channel.sendBudget / 4 : LIMITS.sendHighWaterMark;
}

/** Files on a channel (`GhostLink.filesUsing`). */
interface FilesUse { channel: FrameChannel; at: number; waiting: number; appAhead: number }

/**
 * How long after files last wrote on a channel, or last waited for room on it, an app's data keeps its own quarter above
 * their line (WISP 1200 § In a chat): a file waiting for `pf-got` holds its share meanwhile.
 */
const FILES_IN_USE_MS = 2_000;

/**
 * How far an app's data may get ahead of a file's bytes while the file waits for room on the channel (WISP 1200 § In a
 * chat): a frame goes only while the app has sent less than this more than the file since (`FilesUse.appAhead`, below
 * zero by what files wrote beyond the app, at most what files may hold). A small frame (a Chess move) still goes at
 * once; one streaming at its limit gets about half the link, and the file the other half.
 */
const APP_AHEAD_OF_FILES = 16 * 1024;

/**
 * How much of an app's data may be on its way to the contact, not yet handled there (WISP 1200 § In a chat): a ping
 * follows it, and the pong says it arrived. A transport holds what it sends in flight beyond the channel's
 * `bufferedAmount` (UDX's window, an SCTP congestion window), so on a link slower than the app sends, the local buffer
 * stayed under its line while the queue under it grew and every chat text waited 0.5-2.3 s behind the app's data.
 */
const APP_IN_FLIGHT = 64 * 1024;

/** Largest `paired-message` frame sent with a preview: a session fails on a frame over 60 KiB (`PairedSession`). */
export const MAX_PAIRED_MESSAGE_FRAME = 56 * 1024;

/**
 * Texts a contact's link takes: a burst per short window (a reconnect flushes every queued text at once) and a total
 * per hour, both well above what a person or a bot sends. The rest go unconfirmed and come again (the sender's outbox
 * resends with backoff), so a catch-up only slows.
 */
export const MESSAGE_RECEIVE_LIMITS = { burst: 200, burstWindowMs: 10_000, hourly: 1_800, hourWindowMs: 3_600_000 } as const;
export { MESSAGE_PACED } from "./sendRefusals";
/** How long a text sent with no receipt yet counts as taken past its send: one in flight is taken when it lands. */
const PACE_UNANSWERED_MS = 60_000;

/**
 * The texts this side sent on a paired session, counted against the contact's windows (`MESSAGE_RECEIVE_LIMITS`), so
 * none goes that the contact would refuse. A refused text went unconfirmed and came again with the outbox's backoff,
 * after texts written later that found room meanwhile: the contact read them out of order. Past the hour's total it
 * was sent until its attempts ran out, well inside the hour, and ended failed. Each counts from its receipt, the latest
 * the contact can have taken it: counted from its send, a frame that sat in a queue was taken later than counted.
 */
export class MessagePace {
  private sent: { id: string; at: number; answered?: number }[] = [];
  constructor(private readonly now: () => number = Date.now) {}
  /** The contact's windows have room for one more text now. */
  room(): boolean {
    const now = this.now(), { burst, burstWindowMs, hourly, hourWindowMs } = MESSAGE_RECEIVE_LIMITS;
    const counts = (entry: { at: number; answered?: number }, windowMs: number) =>
      entry.answered !== undefined ? now - entry.answered < windowMs : now - entry.at < windowMs + PACE_UNANSWERED_MS;
    this.sent = this.sent.filter(entry => counts(entry, hourWindowMs));
    return this.sent.length < hourly && this.sent.filter(entry => counts(entry, burstWindowMs)).length < burst;
  }
  /** How long until there is room for one more text (0: now), as the texts counted now leave their windows. */
  roomIn(): number {
    if (this.room()) return 0;
    const now = this.now(), { burst, burstWindowMs, hourly, hourWindowMs } = MESSAGE_RECEIVE_LIMITS;
    // When the window is under its limit again: once all but `limit - 1` of the texts it counts have left it.
    const opens = (windowMs: number, limit: number) => {
      const leave = this.sent.map(entry => entry.answered !== undefined ? entry.answered + windowMs : entry.at + windowMs + PACE_UNANSWERED_MS)
        .filter(at => at > now).sort((a, b) => a - b);
      return leave.length < limit ? now : leave[leave.length - limit];
    };
    return Math.max(opens(burstWindowMs, burst), opens(hourWindowMs, hourly)) - now;
  }
  took(id: string): void { this.sent.push({ id, at: this.now() }); }
  /** Its receipt came: the contact counted it by now. */
  answered(id: string): void {
    for (let i = this.sent.length - 1; i >= 0; i--) if (this.sent[i].id === id && this.sent[i].answered === undefined) { this.sent[i].answered = this.now(); return; }
  }
}

/**
 * A `paired-message` frame. The preview (`pv`) is left out when the frame would pass `MAX_PAIRED_MESSAGE_FRAME`
 * with it: the text matters, the card does not. A reply (`r`, WISP 401 § Replies) is a few hundred bytes at most
 * and always goes, and so does a forwarded message's hop count (`fw`, WISP 401 § Forwards) and a status card (`sc`,
 * WISP 405 · Status Cards), whose 8 KiB with the text's 16 stay well inside the frame.
 */
export function pairedMessageFrame(id: string, ts: number, m: string, preview?: LinkPreview, reply?: WireReply, forwarded?: number, card?: StatusCard): string {
  const r = { ...(reply && { r: wireReply(reply) }), ...(readForwarded(forwarded) && { fw: forwarded }), ...(card && { sc: card }) };
  const plain = JSON.stringify({ t: "paired-message", id, ts, m, ...r });
  if (!preview) return plain;
  const withPreview = JSON.stringify({ t: "paired-message", id, ts, m, pv: preview, ...r });
  return withPreview.length <= MAX_PAIRED_MESSAGE_FRAME ? withPreview : plain;
}

/** A text whose `paired-message` frame would pass what a session takes: it never arrives, and is refused at send. */
export const PAIRED_FRAME_TOO_LARGE = "Message too long once encoded. Shorten it or send it as a file.";

/**
 * The `paired-message` frame of this text fits a session (`SESSION_FRAME_MAX`, UTF-16 units of the JSON). Within 16 KiB
 * of UTF-8 a text can still pass it: JSON writes each control character as six (`\u0001`). The preview is left out,
 * as the frame drops one that does not fit.
 */
export function pairedMessageFits(ts: number, m: string, reply?: WireReply, forwarded?: number, card?: StatusCard): boolean {
  return pairedMessageFrame("A".repeat(22), ts, m, undefined, reply, forwarded, card).length <= SESSION_FRAME_MAX;
}

/**
 * The `paired-edit` frame of this edit fits a session, as `pairedMessageFits` says of a text's: an edit within 16 KiB
 * can pass it the same way, and the contact's session ends on it each time it is said again.
 */
export function pairedEditFits(edit: WireEdit): boolean {
  return editFrame(edit).length <= SESSION_FRAME_MAX;
}

/**
 * A native descriptor from the contact's capability record against the one known (a session's, or an older record's).
 * The record carries only how to dial, never an address: the Iroh endpoint id and the relay it is homed on, the
 * HyperDHT key and the relay a browser's goes through. For the same endpoint, a known Iroh descriptor keeps its
 * addresses and takes the record's relay. `newer`: the record was just read, so what it says replaces what is known;
 * otherwise it only fills a relay the known one lacks. The known one itself when nothing changes. `listed`: the record
 * names the transport. One just read that names it with no descriptor says its endpoint is not up (WISP 03: still
 * starting, or no free listener there): the one known is not dialled meanwhile (none, `undefined`).
 */
/** The endpoint a descriptor names (Iroh's endpoint id, HyperDHT's public key), whatever relay it is homed on. */
function endpointId(transport: NativeTransport, descriptor: unknown): unknown {
  const d = descriptor as { id?: unknown; publicKey?: unknown } | undefined;
  return transport === "iroh/1" ? d?.id : d?.publicKey;
}

function recordDescriptor(transport: NativeTransport, known: unknown, record: unknown, newer: boolean, listed: boolean): unknown {
  if (!record) return newer && listed ? undefined : known;
  if (!known) return record;
  const k = known as { id?: unknown; publicKey?: unknown; relay?: unknown }, r = record as typeof k;
  if (transport === "iroh/1" ? k.id !== r.id : k.publicKey !== r.publicKey) return newer ? record : known;
  // The same Iroh relay spelled another way (with or without the trailing dot) is no change.
  const same = r.relay === k.relay || (transport === "iroh/1" && typeof r.relay === "string" && typeof k.relay === "string" && irohRelayUrl(r.relay) === irohRelayUrl(k.relay));
  if (!r.relay || same || (k.relay && !newer)) return known;
  return transport === "iroh/1" ? { ...k, relay: r.relay } : record;
}

/**
 * The transport a chat is set to reach and is not on yet (WISP 100, "A chosen transport not reached yet"): waited for,
 * never failed. `by`: whose choice names it (absent: a policy alone, such as Fallback off, limits the chat to it).
 */
export interface TransportWait {
  transport: PairedTransport;
  by?: "you" | "contact";
  /**
   * - `unknown`: the contact's app has not said whether it has it (no capability record read, no session lists it);
   * - `starting`: the contact's record lists it, but there is no way to dial it yet (its endpoint is starting);
   * - `connecting`: a switch to it is under way;
   * - `unreachable`: both have it, and the last attempt did not connect (`error`, when this side knows);
   * - `waiting`: both have it and nothing failed yet: the next attempt goes when the contact is there;
   * - `contact-lacks`: the contact's latest record does not list it: its app does not have it;
   * - `app-lacks`: this app does not run it (the contact chose it, or this side's adapter is gone).
   */
  reason: "unknown" | "starting" | "connecting" | "unreachable" | "waiting" | "contact-lacks" | "app-lacks";
  /** The chat is live on another transport meanwhile (both allow a fallback); otherwise it is on the DHT. */
  live?: PairedTransport;
  /** Attempts that did not connect in a row, and why the last one did not, when this side dialled it. */
  failures: number;
  error?: string;
  /** When the next attempt goes, when one is scheduled on this side. */
  retryAt?: number;
}

/**
 * The last attempt to go live that did not, as one side saw it (WISP 100, "Why a chat is not live"): shown so that a
 * chat on the DHT is never a silent retry loop.
 */
export interface LiveAttempt {
  /** When it ended (ms since the epoch). */
  at: number;
  /** This side dialled it (the side with the lower rendezvous key, or a joiner), or answered the contact's offer. */
  side: "dialled" | "answered";
  /** Each transport tried and why it did not connect, in the order tried. An answering side knows only its own part. */
  failed: { transport: PairedTransport; error: string }[];
  /** Why nothing could be tried, when nothing was (no transport both apps have and can dial yet). */
  reason?: string;
  /** When this side dials again (it dials): about then, once the contact is seen. */
  retryAt?: number;
}

export interface GhostLinkEvents {
  onDhtDelivery?(view: DhtDeliveryView): void;
  onDiscoveryError?(error: string | null): void;
  onPeerProof?(frame: Record<string, unknown>): Promise<void>;
  /** An `idp-*` identity-proof frame from the paired contact (only when both sides offer `identity-proof/1`). */
  onIdentityProof?(frame: Record<string, unknown>): Promise<void>;
  onTransportsChanged?(): void;
  /**
   * The contact chose a transport for this chat just now (its switch intent went up on the open session), or went
   * back to automatic (its intent fell to 0). `apart`: heard with no session to raise an intent on, from its capability
   * record, or from the first policy of a session it chose before (WISP 100, "A choice made while not live"); the
   * owner may have told it already.
   */
  onPeerTransportChoice?(transport: PairedTransport | "automatic", apart?: boolean): void;
  /**
   * A switch to `target` could not connect and the session stayed where it was (both allow fallback). `reason` is
   * known on the side that dialled; the other side learns only that it did not happen.
   */
  onTransportSwitchFailed?(target: PairedTransport, reason?: string): void;
  /** The transport the chat waits for, or why, changed (`transportWait`); undefined once nothing is waited for. */
  onTransportWait?(wait: TransportWait | undefined): void;
  /** An attempt to go live ended without it (`liveAttempt`), or the chat went live (undefined). */
  onLiveAttempt?(attempt: LiveAttempt | undefined): void;
  /** A live transport switch completed: the session now runs over `to`, and nothing reconnected. */
  onTransportSwitched?(from: PairedTransport | undefined, to: PairedTransport): void;
  /** Round trip of a liveness ping on the open session, in milliseconds. */
  onRtt?(ms: number): void;
  onTransportDiscovery?(descriptors: TransportDescriptors, transports: PairedTransport[], fallback: boolean): Promise<void>;
  /**
   * With `packetTransports`: the member's packet said which transports its app runs on this link and how to dial them.
   * Without `webrtc/1` among them, it has none, and a session takes native endpoints on this side too.
   */
  onPacketTransports?(transports: PairedTransport[], descriptors: TransportDescriptors): void;
  /**
   * With `packetTransports`: the member's packet has carried no `_tr` for `TRANSPORTS_GONE_MS` (link.ts), so its app
   * publishes none, as one with WebRTC that runs no native endpoint on this link does. What an earlier packet said is
   * forgotten here, and the owner forgets what it kept of it.
   */
  onPacketTransportsGone?(): void;
  /**
   * With `packetTransports`: the member's packet carries no `_tr` where the last one read did (`true`), or one again
   * (`false`). News only: what it said before is kept, and on a device link only a signed value counts.
   */
  onPacketTransportsUnsaid?(unsaid: boolean): void;
  onPairingState?(state: PairingState): void;
  /** How far a first pairing got (`pairingProgress` option): every change, up to `live`. */
  onPairingProgress?(progress: PairingProgress): void;
  onMessage?(message: IncomingMessage): void | Promise<void>;
  onPresence?(presence: PeerPresence): void;
  /** A paired contact's profile picture, already checked; `null` when they removed it. */
  onPeerAvatar?(avatar: string | null): void;
  /**
   * The name a paired contact asked to be shown by, already checked; `null` when they have none (never set,
   * removed, or not shared). Said on every session, so what arrives here is the contact's current choice.
   */
  onPeerNick?(nick: string | null): void;
  onMessageReceipt?(id: string): void | Promise<void>;
  /**
   * The contact's windows have room for a text again, after one found none (`textRoom`, `MessagePace`): what waits for
   * it may go now, not at its next backoff check, minutes away for texts that waited while the contact was away.
   */
  onTextRoom?(): void;
  /**
   * A file's offer the contact said on the DHT floor (WISP 403 § Files), already checked: its bubble takes its place
   * now, and its bytes come on the live session under the same wire id. Without this event it is dropped (receipted).
   */
  onFileAnnounced?(file: DhtFileAnnouncement & { timestamp: number; reply?: { i: string }; forwarded?: number }, packet: DhtPacketFacts): void | Promise<void>;
  /**
   * What the contact's app says about held items (`hold/1`): whether it accepts them (from the handshake, or
   * a `paired-hold` frame on the session) and the highest sequence it has held for this side, if it said.
   */
  onHold?(state: { peerAllows: boolean; peerTop?: number }): void | Promise<void>;
  onPeerAck?(ackTimestamp: number): void;
  onCallSignal?(signal: string): void;
  /**
   * The contact started or stopped typing (`typing/1`, WISP 401 § Typing), or said something new while it goes on
   * (recording, thinking, a bot's status); only changes, never stored.
   */
  onPeerTyping?(typing: boolean, activity: TypingActivity | null): void;
  /**
   * What the contact says of itself changed (`status/1`, WISP 401 § Presence and status): its presence, which ends with
   * the session, and a status it set; only changes, never stored here.
   */
  onPeerStatus?(state: StatusState): void;
  /**
   * The contact reacted to a message (`react/1`, WISP 401 § Reactions), already checked. True: confirm it (it was
   * taken: shown, kept for its message, or older than what is shown); false: not now, it comes again.
   */
  onReaction?(reaction: WireReaction): boolean | Promise<boolean>;
  /** The contact confirmed this side's reaction numbered `n`. */
  onReactionReceipt?(n: number): void | Promise<void>;
  /** The contact's DHT envelope said it took this side's reactions up to number `n`. */
  onReactionsTaken?(n: number): void | Promise<void>;
  /** Both sides offer `react/1` on the open session (true), or no longer (false). */
  onReactionsSupport?(supported: boolean): void;
  /**
   * The contact edited one of its messages (`edit/1`, WISP 401 § Edits), already checked. True: confirm it now (it
   * was shown, or was not newer, or its message is gone); false: not yet (its message is not here), and
   * `confirmEdit` says so once it is.
   */
  onMessageEdit?(edit: WireEdit): boolean | Promise<boolean>;
  /** The contact confirmed edit `e` of one of this side's messages. */
  onEditReceipt?(id: string, e: number): void | Promise<void>;
  /** Both sides offer `edit/1` on the open session (true), or no longer (false). */
  onEditSupport?(supported: boolean): void;
  /**
   * The contact pinned a message, or unpinned (`pin/1`, WISP 401 § Pinned message), already checked. True: confirm it
   * (taken, or older than the pin shown); false: not now, it comes again.
   */
  onPin?(pin: WirePin): boolean | Promise<boolean>;
  /** The contact confirmed this side's pin numbered `n`. */
  onPinReceipt?(n: number): void | Promise<void>;
  /** Both sides offer `pin/1` on the open session (true), or no longer (false). */
  onPinSupport?(supported: boolean): void;
  /**
   * The contact shared how to wake its closed web app (`wake/1`, WISP 401 § Wake-up push), already checked; null:
   * it stopped sharing (forget it). Kept by the caller: it is what makes a wake-up possible while the contact is away.
   */
  onPeerWake?(target: WakeTarget | null): void;
  /** Both sides offer `wake/1` on the open session (true), or no longer (false): the moment to share this side's. */
  onWakeSupport?(supported: boolean): void;
  /**
   * The contact said it holds the asker key of the contact request that started this chat (WISP 8xx § Accept), not
   * checked yet: only the caller knows which key it waits for. With this chat's two participation keys.
   */
  onContactAsker?(frame: unknown, keys: { mine: string; peer: string }): void;
  /**
   * The contact's app opened, closed or sent data in one of this chat's mini-apps (`apps/1`, WISP 1200 § In a chat),
   * already checked against the receiver's limits; or, as a `close` with `offline`, the session ended while it had one
   * open. Never stored.
   */
  onAppFrame?(event: AppFrameEvent): void;
  /** Both sides offer `apps/1` on the open session (true), or no longer (false). */
  onAppsSupport?(supported: boolean): void;
  /**
   * The contact's app asks for a range of a file this side's app serves (`app-ranges/1`): read it and give the bytes to
   * `sendAppRange`, or say why not with `failAppRange`. Already checked against the serve ids and the requests in
   * flight; `task.live` turns false when it no longer matters. Settle every task, live or not, with one of the two: a
   * task the contact cancelled holds its place among the app's requests in flight until then.
   */
  onAppRangeTask?(task: AppRangeTask): void;
  onStatus?(status: LinkStatus): void;
  onDataLinkState?(state: DataLinkState): void;
  /** What a WebRTC attempt of this link said about direct connections from this device (`directPath.ts`). */
  onDirectEvidence?(evidence: DirectEvidence): void;
  /**
   * WebRTC here refused this side's answers in a row through every pause after them (`ANSWERS_REFUSED_PAUSES`): the next
   * offer waits the backoff of failed dials, minutes, while the contact is there.
   */
  onAnswersRefused?(): void;
  /**
   * A group link's WebRTC offer of this side's was answered and nothing connected `RACE_ANSWERED_MS` later: there is no
   * direct path, as a chat's race takes it (`scheduleRace`). Said once per offer; the attempt itself goes on. Not for an
   * answer read late (`LATE_ANSWER_MS`): the link gives that attempt up and offers again.
   */
  onRtcStalled?(): void;
  /** The contact's packet came between two reads of its record: its clock against this one (`LinkSessionEvents.onPeerClock`). */
  onPeerClock?(packetAt: number, readBefore: number, readAt: number): void;
  onPoll?(poll: { polling: boolean; nextInMs: number }): void;
  /** The peer is sending a file. Return where to put it, or null (or a reason) to refuse. */
  onFileStored?(file: FileInfo): Promise<string | undefined>;
  onFileIncoming?(file: FileInfo): FileSink | string | null;
  /** The room this device has left for files (null: it does not say): a files/2 file larger than that is refused. */
  onFileRoom?(): Promise<number | null>;
  onFileProgress?(fileId: string, transferred: number, direction: "in" | "out"): void;
  onFileComplete?(fileId: string, direction: "in" | "out"): void;
  onFileFailed?(fileId: string, reason: string, direction: "in" | "out"): void;
  /**
   * A files/3 frame (`FILE_FRAMES`), only while both sides agreed `files/3` on the open session. A file's data that came
   * as a binary message (`files/4`) is the `pf-data` frame it stands for, its `data` the bytes themselves.
   */
  onFilesFrame?(frame: Record<string, unknown>): void | Promise<void>;
  /**
   * files/3 can flow (a session agreed it and is open), or no longer can. Said again, open, after a live
   * transport switch: frames on the old channel may be lost, and offering again puts both sides in step.
   */
  onFilesSession?(open: boolean): void;
  onPaymentRequest?(request: PaymentRequest): void | Promise<void>;
  /** A contact asking to pay this side (paired chats): answer with a request carrying the ask's id. */
  onPaymentAsk?(ask: PaymentAsk): void | Promise<void>;
  onPayment?(payment: Payment): void | Promise<void>;
  onPaymentResult?(result: PaymentResult): void | Promise<void>;
  /** A `group-*` frame (WISP 900) from the peer, only while both sides announced `paired-groups`. */
  onGroupFrame?(frame: Record<string, unknown>): void | Promise<void>;
  /** Group frames can flow (both announced), or no longer can. */
  onGroupsSupport?(supported: boolean): void;
  /**
   * A frame between two of a person's devices (WISP 06, `deviceLink.ts`), on a device link only, and only while both
   * ends announced the capability its type travels under.
   */
  onDeviceFrame?(frame: DeviceFrame): void | Promise<void>;
  /** The device capabilities both ends announced on the open session changed: what is agreed now. */
  onDeviceCapabilities?(agreed: DeviceCapability[]): void;
  /**
   * A session was refused because the other end authenticated with another participation key than the one pinned.
   * A device's one-time enrollment link (WISP 06 § Adding a device) tells the person that a second device tried its code.
   * Also once for each further key that signs a signal in the other end's packet: every holder of the code writes that
   * one packet, so a second key there is a second device, whether or not a key was pinned yet.
   */
  onPeerKeyRefused?(): void;
}

/** How many keys' signals a one-time enrollment link remembers: past these, further keys are not counted. */
const SIGNAL_SIGNERS_MAX = 16;
const PAYMENT_METHODS: PaymentMethodName[] = ["cashu", "lightning", "arkade", "usdt", "bark", "bitcoin", "fedimint", "spark"];

/** For each way of paying, the networks (real money, test coins) this side has a wallet on. */
export type PaymentNetworks = Partial<Record<PaymentMethodName, ("mainnet" | "testnet")[]>>;

/** A `paired-payments` networks map from the contact, or null when it is not a valid one (it is then ignored). */
export function parsePaymentNetworks(value: unknown): PaymentNetworks | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 16) return null;
  const networks: PaymentNetworks = {};
  for (const [method, list] of entries) {
    if (!Array.isArray(list) || list.length > 2 || !list.every((n) => n === "mainnet" || n === "testnet")) return null;
    // A method this app does not know yet is left out, like in the methods list.
    if (PAYMENT_METHODS.includes(method as PaymentMethodName)) networks[method as PaymentMethodName] = [...new Set(list as ("mainnet" | "testnet")[])];
  }
  return networks;
}

export interface GhostLinkOptions {
  /** Ways of paying this chat allows. One that is off is not offered in the handshake, sent or accepted. Absent: allowed. */
  paymentMethods?: Partial<Record<PaymentMethodName, boolean>>;
  /**
   * The networks of this side's wallets, per way of paying: said with the methods on the open session, so the
   * contact offers only cards whose networks meet. Older apps ignore it.
   */
  paymentNetworks?: PaymentNetworks;
  arkPaymentsSupport?: boolean;
  usdtPaymentsSupport?: boolean;
  barkPaymentsSupport?: boolean;
  /** Announce private groups (WISP 900) on the open session. Announced after the handshake, like `paired-payments`, so a full offer stays within what older apps accept. */
  groupsSupport?: boolean;
  /** Offer `hold/1`: accept items held for this side, and hold items for the contact while it is away. */
  holdSupport?: boolean;
  /** Offer `calls/1` on paired sessions: this app can place and take calls (WebRTC media and capture). */
  callsSupport?: boolean;
  /** Why this app cannot call, when `callsSupport` is off and the platform can say more (what to install). */
  callsMissing?: string;
  /** Offer `services/1` on paired sessions: this app can serve granted local web apps and open the contact's. */
  servicesSupport?: boolean;
  /** Offer `files/3` on paired sessions: files of any size, offered, resumed and checked (`chatFiles.ts`). */
  largeFilesSupport?: boolean;
  /**
   * With `largeFilesSupport`, offer `files/4` on a session whose channel carries binary messages: a file's bytes as
   * they are, not as text (WISP 501 § files/4). The owner's `onFilesFrame` then takes a `pf-data` whose `data` is bytes.
   */
  binaryFilesSupport?: boolean;
  /** Offer `typing/1` on paired sessions: say and show when either side is writing (1:1 chats, not group edges). */
  typingSupport?: boolean;
  /** Offer `status/1` on paired sessions: say and show presence and a set status (1:1 chats, not group edges). */
  statusSupport?: boolean;
  /** Offer `react/1` on paired sessions: reactions to messages (1:1 chats, not group edges). */
  reactionsSupport?: boolean;
  /** Offer `edit/1` on paired sessions: sent texts can be edited (1:1 chats, not group edges). */
  editSupport?: boolean;
  /** Offer `pin/1` on paired sessions: a pinned message (1:1 chats, not group edges). */
  pinSupport?: boolean;
  /** Offer `status-card/1` on the paired session: this app shows status cards (WISP 405 · Status Cards). */
  statusCardSupport?: boolean;
  /** Offer `buttons/1` on the paired session: this app shows and presses message buttons (WISP 406 · Message Buttons). */
  buttonsSupport?: boolean;
  /** Offer `wake/1` on paired sessions: this app wakes a contact's closed web app with a push (1:1 chats, not group edges). */
  wakeSupport?: boolean;
  /**
   * Offer `upgrade/1` on paired sessions (1:1 chats): a session live on a relayed transport, nobody having chosen it,
   * moves once to a direct one ranked first; and back after an absence, a relayed transport is knocked on at once too,
   * where the contact's capability record says it moves as well (`peerUpgrades`).
   */
  upgradeSupport?: boolean;
  /**
   * Offer `apps/1` on paired sessions (1:1 chats, not group edges): mini-apps talk to the same app on the contact's
   * side (WISP 1200 § In a chat). Behind the apps feature flag.
   */
  appsSupport?: boolean;
  /**
   * With `appsSupport`, offer `app-ranges/1`: the contact's app reads, in ranges, a file this side's app serves, and
   * the other way (WISP 1200 § A read lane to the contact). The owner's `onAppRangeTask` then reads the bytes.
   */
  appRangesSupport?: boolean;
  /**
   * The apps this side has open in this chat (chat app id to version), kept by the caller across this link's restarts.
   * Each new session says `open` for each. Without it the link keeps its own.
   */
  appsOpen?: Map<string, string>;
  /** How long the contact's open apps are held across a session change (`APP_RESUME_GRACE_MS`); tests shorten it. */
  appResumeGraceMs?: number;
  /** The contact's capability record, as last read, says `upgrade/1` (WISP 03). */
  peerUpgrades?: () => boolean;
  /**
   * Whether this device has no network now. A native dial that fails then says nothing about its transport, so it
   * counts toward no demotion. By default the browser's `navigator.onLine`; a host that cannot tell is never offline.
   */
  offline?: () => boolean;
  /**
   * A device link (WISP 06): the capabilities it announces on the open session, and so the device frames it carries
   * (`sendDeviceFrame`, `onDeviceFrame`). Never given for a chat or a group's link, which drop every device frame.
   */
  deviceCapabilities?: readonly DeviceCapability[];
  dht?: {
    state?: DhtDeliveryState; save(state: DhtDeliveryState): Promise<void>; pollMs?: number;
    /** How often a contact that chose DHT only is read with the chat in the background (a CLI daemon's, `DhtDelivery`). */
    peerDhtPollMs?: number;
    /** A chat already paired, started again: its first control envelope waits this long (`DhtDelivery`). */
    firstControlAfterMs?: number;
    /** This side's capability-record revision, told in every envelope (WISP 03). */
    capsRev?(): number | undefined;
    /** An envelope from the contact named this revision of its capability record. */
    peerCapsRev?(rev: number): void;
    /** Whether the contact's capability record accepts DHT text; absent or unknown: it does. */
    peerAcceptsText?(): boolean;
    /** Whether the contact's capability record takes a file's offer on the floor (`dht-file/1`); absent: it does not. */
    peerAcceptsFile?(): boolean;
    /** This side's reactions the contact has not confirmed, oldest first: they ride on the envelopes. */
    reactions?(): readonly WireReaction[];
    /** The chat's ratchet (WISP 4xx) and whether the contact's record lists `ratchet/1`: the floor is sealed with it. */
    ratchet?: { box: RatchetBox; peerSupports(): boolean };
  };
  rtcAvailable?: boolean;
  /** `automatic`: the chat follows the app's rule (no transport chosen for it); `preferred` is then the rule's. Absent: automatic unless `preferred` is given. */
  native?: { peerDescriptors?: TransportDescriptors; peerTransports?: PairedTransport[]; peerFallback?: boolean; preferred?: PairedTransport; fallback?: boolean; automatic?: boolean };
  params: LinkParams;
  pairing?: { credentials: PairingCredentials; pinPeer: (key: string, signedSignals?: boolean) => Promise<void>; verifyPeer?: (key: string) => Promise<void>; trustOnFirstUse?: boolean };
  /**
   * A chat that was never paired: follow its first pairing (`onPairingProgress`), and pace its attempts
   * for a contact who is right there. `startedAt`: when the invite was made or joined.
   */
  pairingProgress?: { role: PairingRole; startedAt: number };
  /** When the chat was made, for a saved one: a contact never seen is awaited from then, not from this start (`LinkSessionOptions.awaitingSince`). */
  madeAt?: number;
  transport: PkarrTransport;
  nick?: string;
  /** This side's profile picture (a small JPEG data URL), told to a paired peer directly. */
  avatar?: string;
  lastSeenTimestamp?: number;
  pollIntervals?: PollIntervals;
  /** A contact that left a live session is read no slower than the idle pace this long (a CLI daemon's, `DAEMON_WATCH_PEER_IDLE_MS`). */
  watchPeerIdleMs?: number;
  /**
   * The transport this chat was live on when the app last ran (it quit, or crashed, with the session up). The contact is
   * probably still there, holding a session that is dead now: that transport is dialled first, and a native one is
   * dialled at once by either side, not only by the side whose turn it is (WISP 100, "Back after a restart").
   */
  resume?: PairedTransport;
  /**
   * This app's last run ended with no goodbye (it crashed, or was killed): the contact still holds the session `resume`
   * names, and answers the resume over WebRTC only once it finds that gone, seconds on. The looks for that answer share
   * the relays' minute with the other such offers' (`OFFER_LOOKS_PER_MINUTE`), rather than spend it before it comes.
   */
  resumeUnannounced?: boolean;
  /**
   * When the session that was live when this app last ran began (ms). A contact's offer made before it is the one that
   * set that session up, or an older one, read from a relay that never got the packet clearing it: it is not answered,
   * and a resumed link dials instead. An offer made after it (the contact noticed the session go, during a long
   * downtime) is answered as any. Unknown (never live, a log lost): every offer is taken as before (bug hunt r7a).
   */
  resumeFloor?: number;
  /**
   * Only this link's two ends can write its records: a group's edge or entry session, whose keys come from the two
   * members' own keys. A chat's records are under keys from its invite, which whoever holds a copy of it can write.
   */
  ownRecords?: boolean;
  /**
   * Open the data link on its own whenever the peer is online, instead of on
   * first use. Chat and call signaling then travel peer to peer and Pkarr is
   * only polled once a minute, which is what keeps relays happy.
   */
  autoConnect?: boolean;
  /** When its first packet goes out (`LinkSessionOptions.firstPublish`): after its first look, the side that dials puts its offer in it. */
  firstPublish?: "at-start" | "after-first-poll";
  /**
   * A link for one exchange, closed right after it (a group's entry session): once connected, it leaves
   * its offer or answer in its packet rather than publishing again to clear it.
   */
  oneShot?: boolean;
  /**
   * A group's link (an edge, an entry session), which has no capability record: once this side runs a native endpoint on
   * it, its transports and how to dial them ride its own packet (`_tr`), and the member's are read from its packet
   * (WISP 902 § Transports). The owner starts endpoints only where one side has no WebRTC (`onPacketTransports`).
   */
  packetTransports?: boolean;
  /**
   * With `packetTransports`: this side published a `_tr` on this link before (in an earlier run of the app). It goes on
   * saying what it runs now, with or without a native endpoint: the member's app kept the last value it read, and a
   * packet with no `_tr` at all takes nothing back from an app that acts only on one that is there (WISP 902 § Transports).
   */
  packetTransportsSaid?: boolean;
  createPeerConnection: () => RTCPeerConnection;
  localFetch: LocalFetch;
  /** Everything this peer currently offers on this link. */
  getServices: () => ServiceAd[] | undefined;
  /** Web apps a paired contact may reach: told to that contact alone, on the open session, never published. */
  getPairedServices?: () => ServiceAd[];
  /** Resolves an advertised `http` service id to its local target. */
  getHostedHttpService: (id: string) => HostedHttpService | undefined;
  events?: GhostLinkEvents;
}

/**
 * What a link says when its connection details could not go out: the transport's reason (the Desktop's Rust client
 * rejects with a string, not an Error), and when it is tried again, the soonest a relay is asked ("asked again in N s").
 */
export function publishFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : typeof error === "string" && error ? error : "discovery unavailable";
  const waits = [...reason.matchAll(/asked again in (\d+) s/g)].map((m) => Number(m[1]));
  const text = reason.replace(/; asked again in \d+ s/g, "").replace(/\.$/, "");
  return `Could not publish connection details: ${text}. ${waits.length ? `Retrying in ${Math.min(...waits)} s.` : "Retrying."}`;
}

/** A connection that takes over from the session open now once it authenticated (`GhostLink.attach`'s `migration`). */
interface LinkCandidate { channel: FrameChannel; session: PairedSession; binding?: NativeBinding; plan?: SwitchPlan; reject(error: Error): void }

export class GhostLink {
  readonly session: LinkSession;
  private readonly dht: DhtDelivery | null;
  private deliveryMode: DeliveryMode;
  private securityRejected = false;
  readonly dataLink: DataLink;
  private readonly options: GhostLinkOptions;
  private channel: FrameChannel | null = null;
  private endpoints = new Map<PairedTransport, NativeEndpoint>();
  private activeBinding?: NativeBinding;
  private dialing = false;
  /** A joiner's dial made as the link starts (`dialEarly`): its offer goes once the first look finds the inviter. */
  private dialGate?: Promise<boolean>;
  private firstLookDone?: (online: boolean) => void;
  private dhtPinGrace: ReturnType<typeof setTimeout> | null = null;
  /** Native attempts that failed in a row, and transports demoted until when (WISP 100, demotion). */
  private nativeFailures = new Map<PairedTransport, number>();
  private demotedUntil = new Map<PairedTransport, number>();
  private connectionEpoch = 0;
  private readonly switcher: TransportSwitch;
  /** `plan`: a switch both sides agreed; without one, a replacement the contact dialled (`attachReplacement`). */
  private candidate: LinkCandidate | null = null;
  /**
   * Connections that authenticate beside a `candidate` dialled in and unproven (`contend`), oldest first: whichever
   * authenticates first takes over, so one that never does neither holds the place nor takes it from the contact's.
   */
  private contenders: LinkCandidate[] = [];
  private candidateEpoch = 0;
  /** The native dial a transport change has in flight, per transport (`prepareSwitch`). */
  private readonly switchDials = new Map<PairedTransport, Promise<void>>();
  /** Channels a switch replaced, closed after `SWITCH_RETIRE_MS` (or at once on disconnect). */
  private retiring = new Map<FrameChannel, { timer: ReturnType<typeof setTimeout>; close(): void; rtc: boolean; closed: Promise<void>; agreed: ReadonlySet<SessionCapability> }>();
  private rtcCandidateWaiter: { resolve(): void; reject(error: Error): void } | null = null;
  private transitionTarget?: PairedTransport;
  private transitionError?: string;
  private applicationOpen = false;
  private stopped = false;
  /** Connection details this side could not publish were reported as a pairing error, which the next packet out ends. */
  private signalPublishFailed = false;
  private peerDescriptors: TransportDescriptors;
  private peerTransports?: PairedTransport[];
  /** A group link: this side published a `_tr` on it, in this run or an earlier one (`packetTransportsSaid`). */
  private saidTransports: boolean;
  /** A group link: what is known of the member's transports came from its packet (`_tr`), read now or kept from before. */
  private peerPacketSaid: boolean;
  private peerFallback: boolean;
  private preferred: PairedTransport;
  private fallback: boolean;
  /** No transport chosen for this chat: `preferred` is the app's rule. */
  private automatic: boolean;
  /** What the contact's latest capability record says its app runs (WISP 03); unknown until one is read. */
  private peerRecordTransports?: PairedTransport[];
  /**
   * The contact's explicit choice for this chat as last heard, from its capability record or a session's switch
   * intent; none on Automatic, or before either said (WISP 100, "A choice made while not live").
   */
  private peerChoice?: PairedTransport;
  /** The attempt to go live under way on this side, and what failed in it so far. */
  private attempt: { side: LiveAttempt["side"]; failed: LiveAttempt["failed"] } | null = null;
  private lastAttempt?: LiveAttempt;
  /** The transport the chat waits for (WISP 100): attempts that failed in a row, the last error, the next retry. */
  private waiting: { transport: PairedTransport; failures: number; told?: boolean; error?: string; retryAt?: number; timer?: ReturnType<typeof setTimeout> } | null = null;
  /** Why the target of the switch this side dialled did not connect, when a later choice may still carry the chat. */
  private switchMissed?: { transport: PairedTransport; reason: string };
  private paired: PairedSession | null = null;
  private pairedPending = new Map<string, number>();
  private httpHost: HttpHost | null = null;
  /** HTTP to and from shared web apps over a paired session. */
  private pairedHttp: PairedHttp | null = null;
  private httpClient: HttpClient | null = null;
  private files: FileTransfers | null = null;
  private pairedFiles: PairedFiles | null = null;
  private peerServicesOverride: ServiceAd[] | null = null;
  /** A paired peer's name arrives over the channel; nothing about it is published. */
  /** Ways of paying the contact allows, as it last said on this session; null until it does. */
  private peerPaymentMethods: Set<PaymentMethodName> | null = null;
  /** The contact's networks per way of paying, as it last said; null while it said none (an older app). */
  private peerNetworks: PaymentNetworks | null = null;
  /** The contact's word on held items on this session; null until it says. */
  private peerHoldOverride: boolean | null = null;
  private peerNickOverride: string | null = null;
  /** Group protocol versions the peer announced on this session; null until it does. */
  private peerGroupVersions: number[] | null = null;
  /**
   * Groups were on on this session. Off again, they stay off until the next session: each "on" runs a group edge's
   * whole opening, and the peer says its versions once a session.
   */
  private peerGroupsWereOn = false;
  /** What each side announced after the handshake (`paired-capabilities`): calls, services. */
  private readonly sessionCapabilities = new SessionCapabilities(() => this.offeredCapabilities());
  private readonly pairedCalls = new PairedCalls();
  /** The channel holding this side's call hang-up, to be sent by the transport should the page go first (`leaveHangUp`). */
  private partingOn: FrameChannel | null = null;
  /** Typing on this session (`typing/1`): when to say `start` again, and the contact's word with its timeout. */
  private readonly typingSender = new TypingSender();
  private readonly typingReceiver = new TypingReceiver((typing, activity) => this.options.events?.onPeerTyping?.(typing, activity));
  /** Presence and status on this session (`status/1`): this side's word (kept across sessions) and the contact's. */
  private readonly statusSender = new StatusSender();
  private readonly statusReceiver = new StatusReceiver(state => this.options.events?.onPeerStatus?.(state));
  /** A status frame waiting for the send interval to pass. */
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  /** Mini-apps on this session (`apps/1`): this side's open apps (kept across sessions), the peer's, the limits. */
  private readonly apps: AppSessions;
  /** The read lane on this session (`app-ranges/1`): what this side serves and what it asked; none of it outlives the session. */
  private readonly appRanges = new AppRanges(frame => { if (this.supportsAppRanges && this.channel) try { this.channel.send(JSON.stringify(frame)); } catch { /* the session is going: reset ends it */ } });
  /** Reaction frames the contact may send per window; the rest go unconfirmed and come again. */
  private readonly reactionsReceived = new ReactionWindow(REACTION_LIMITS.receive);
  /** Pin frames the contact may send per window; the rest go unconfirmed and come again. */
  private readonly pinsReceived = new ReactionWindow(PIN_LIMITS.receive, PIN_LIMITS.windowMs);
  /** Edit frames the contact may send per window; the rest go unconfirmed and come again. */
  private readonly editsReceived = new RateWindow(EDIT_RECEIVE_LIMIT, EDIT_RATE_WINDOW_MS);
  /** Text frames the contact may send per window (`MESSAGE_RECEIVE_LIMITS`); the rest go unconfirmed and come again. */
  private readonly messagesReceived = [
    new RateWindow(MESSAGE_RECEIVE_LIMITS.burst, MESSAGE_RECEIVE_LIMITS.burstWindowMs),
    new RateWindow(MESSAGE_RECEIVE_LIMITS.hourly, MESSAGE_RECEIVE_LIMITS.hourWindowMs),
  ];
  /** The texts sent to the contact, against their `messagesReceived` (`MessagePace`). */
  private readonly messagesSent = new MessagePace();
  /** Set while a text found no room: says when there is again (`onTextRoom`). */
  private roomWake: ReturnType<typeof setTimeout> | null = null;
  /** Call signals the contact may send per window; the rest are dropped. */
  private readonly callsReceived = new RateWindow(CALL_RECEIVE_LIMIT, CALL_RATE_WINDOW_MS);
  /** WebRTC signals the contact may send on the session (`paired-rtc`) per window; the rest are dropped. */
  private readonly rtcSignalsReceived = new RateWindow(RTC_SIGNAL_RECEIVE_LIMIT, RTC_SIGNAL_RATE_WINDOW_MS);
  private readonly wakeReceived = new RateWindow(6, 60_000);
  /** Said once a session by the requester's app: a few a minute at most. */
  private readonly askerReceived = new RateWindow(4, 60_000);
  /**
   * The contact's name and picture, its word on held items, its ways of paying, its transport descriptors and its shared
   * apps, each saved or shown on this side when it changes: said once a session and when changed, so a handful a minute
   * each. Past that only the newest waits, read once the window has room again. A legacy chat's shared apps
   * (`hello`/`svc`) are read the same way, and so is what the contact offers on the session once it has said it
   * (`paired-capabilities`).
   */
  private readonly peerSaid = {
    "paired-nick": peerSaidWindow(),
    "paired-avatar": peerSaidWindow(),
    "paired-hold": peerSaidWindow(),
    "paired-payments": peerSaidWindow(),
    "paired-adapters": peerSaidWindow(),
    "paired-services": peerSaidWindow(),
    svc: peerSaidWindow(),
    "paired-capabilities": peerSaidWindow(),
  };
  /** Identity-proof frames the contact may send per window; the rest are dropped before they are read. */
  private readonly identityReceived = new RateWindow(IDENTITY_FRAME_LIMIT, IDENTITY_FRAME_WINDOW_MS);
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private peerAnswersPings = false;
  /** When the ping awaiting its pong went, and the round trip last measured on this session. */
  private pingSentAt = 0;
  private rtt?: number;
  /** The contact's transport policy as last seen on this session, to tell its explicit choices apart. */
  private peerPolicySeen: { intent: number } | null = null;
  private unansweredPings = 0;
  /**
   * Pings sent on this session and pongs heard on it, counted from its start: the contact answers each ping in the order
   * frames come, so the pong to ping n says it handled everything sent before it (`handled`).
   */
  private pingsSent = 0;
  private pongsHeard = 0;
  /** The liveness ping whose pong measures the round trip: its number in `pingsSent`. */
  private rttPing = 0;
  /**
   * Apps' data sent on this session and not yet answered (`APP_IN_FLIGHT`): the bytes each ping that followed them
   * covers, and those sent since the last such ping, which the next one covers.
   */
  private appInFlight: { ping: number; bytes: number }[] = [];
  private appUnmarked = 0;
  /** `handled` callers, each waiting for the pong to its ping. */
  private handledWaiters: { ping: number; done: (exact: boolean | "late") => void }[] = [];
  /** The last ping's `PONG_WAIT_MS`: running until something comes back from the contact. */
  private pongWait: ReturnType<typeof setTimeout> | null = null;
  /** The last ping's wait ran out with nothing back, and nothing came since (`restartedRedial`). */
  private pongLate = false;
  private openWaiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  /** Set while a WebRTC attempt this side dialled is pending: the ranked transports to try if it fails. */
  private afterRtc?: { epoch: number; rest: PairedTransport[] };
  /** When the transports after WebRTC are dialled while its offer is still out (`race`). */
  private raceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pauses taken after a run of refused answers since WebRTC last opened, and the one under way (`ANSWERS_REFUSED_PAUSES`). */
  private refusedPauses = 0;
  private refusedPause: ReturnType<typeof setTimeout> | null = null;
  /** Set while `race` dials: the offer ending meanwhile is followed up by the race. */
  private racing = false;
  /**
   * The WebRTC offer this side's dial made last, with fallback allowed: what a transport that comes up meanwhile joins.
   * `resume`: the dial that made it is this side back after an absence, over WebRTC (`resuming`); `woke`: the absence
   * was the app's in the background, not a restart (`resumeAfterAbsence`). `knockMissed`: the dial that made it followed a
   * resume's knock that found nothing (`resumeKnockMissed`).
   */
  private offered?: { epoch: number; at: number; resume?: boolean; woke?: boolean; knockMissed?: boolean };
  /**
   * The WebRTC offer this side's dial made last, fallback allowed or not: one made before the contact's record was read
   * races once it is (`raceStandingOffer`).
   */
  private offerMade?: { epoch: number; at: number };
  /** The attempt (its epoch) whose direct transports were knocked on as its offer went out (`knockEarly`), and whether that is under way. */
  private knockedEarly = -1;
  private knockingEarly = false;
  /** The attempt (its epoch) of a resume over WebRTC whose offer Iroh joined, its endpoint up only after the dial (`joinRace`). */
  private irohJoinedResume = -1;
  /** The same for HyperDHT (direct, and already in the race's `afterRtc`). */
  private hyperdhtJoinedResume = -1;
  /** When this side's offer's answer was applied (`RACE_ANSWERED_MS`); 0 while the data link is not connecting on it. */
  private answeredAt = 0;
  /** This side's offer is out unanswered, or answered and not connected yet: what is ranked after WebRTC may race it. */
  private get offerOut(): boolean {
    return this.dataLink.state === "offering" || (this.dataLink.state === "connecting" && this.answeredAt > 0);
  }
  /** The attempt (`connectionEpoch`) in which the data link began answering the contact's offer. */
  private answeringEpoch = -1;
  /** Set while a dial waits for its WebRTC offer to be made: ends that wait, the contact's offer being answered instead. */
  private offerReplaced?: () => void;
  private lastAutoConnectAt = 0;
  /** The latest wall-clock reading the waits between automatic dials saw, and the monotonic one with it (`dialClock`). */
  private dialClockAt = -Infinity;
  private dialClockMono = 0;
  private autoConnectFailures = 0;
  /** The wait (dial and count of failures) whose `dial-backoff` line is written: the looks during it write none. */
  private backoffTraced = "";
  /** The look due when a failed dial's backoff ends (`lookAtRetry`). */
  private retryLook: ReturnType<typeof setTimeout> | null = null;
  /** This side's offer is out to the data link and has not reached the relays yet. */
  private offerUnsent = false;
  /** The last dial ended with its offer never out (`offerUnsent`): the contact saw nothing of it. */
  private dialUnseen = false;
  /** Native transports a record just read listed with no way to dial them (`record-undescribed`), until one describes them again. */
  private readonly undescribed = new Set<NativeTransport>();
  /**
   * The native dial under way (`dialNative`): its attempt, its transport, the endpoint it went to (`redescribedDial`),
   * and whether it started with this device offline (`networkBack`).
   */
  private nativeDial: { epoch: number; transport: NativeTransport; endpoint: unknown; offline: boolean } | null = null;
  /** When the device's network last came back (`wake({ network: true })`): a dial under way across it is no failure. */
  private networkBackAt = -Infinity;
  /** The peer's packet I last looked fast for its offer after (its timestamp): once per packet. */
  private offerAwaitedFor = 0;
  /** Whether the stream was blocked (DHT-only on either side) when last looked at. */
  private streamWasBlocked: boolean;
  /** The contact's latest `_rtc` signal while the stream was blocked. */
  private heldSignal: { signal: string; sight?: SignalSight } | null = null;
  /** The link packet of a DHT-only contact its mailbox was last read early for (its timestamp): once per packet. */
  private leftDhtSeenFor = 0;
  /** A first contact under way: its mailbox was read on the contact's first sight (`onPresence`), once per session. */
  private firstSightRead = false;
  /** The first pairing of this chat, while it is one (`pairingProgress` option, no peer key yet). */
  private readonly tracker: PairingTracker | null;
  private lastDataLinkState: DataLinkState = "idle";
  /** When an inviter first saw the joiner on the network (0: not yet). */
  private peerSeenAt = 0;
  /** When the channel carrying the chat now was attached. */
  private channelSince = 0;
  /** When the contact last sent something other than the session's upkeep (`QUIET_FRAMES`) on a session. */
  private activityAt = 0;
  /** Set while `yieldEndpoint` ends the session to let its listener go: nothing dials meanwhile. */
  private yielding = false;
  /**
   * The contact said goodbye on the live session (`paired-bye`): its app is going away, likely to restart. Its packet
   * then was `packet`; it is dialled again once a newer one shows it back, or after `until`.
   */
  private departed: { packet: number; until: number } | null = null;
  /**
   * The contact gave the session's listener up (`peerYielded`) when its packet was `packet`: that packet still describes
   * the listener, so nothing is dialled before a newer one (which lists the transport undescribed), or `until`.
   */
  private yielded: { packet: number; until: number } | null = null;
  /** The contact's link packet last seen (its timestamp), to tell a new one from the same one read again. */
  private peerPacketSeen = 0;
  /** A live session ended without this side ending it (`peerLost`): until when the contact's next new packet is news. */
  private lostUntil = 0;
  /** Counts the signals a signer was asked to sign: only the latest one goes out. */
  private signalTurn = 0;
  /** Puts this side's packet out again as it is: another writer of its key may have replaced it. */
  republish(): void {
    if (!this.stopped) this.session.republish();
  }
  /** The keys that signed a signal in the other end's packet, on a link that tells of refused keys (`onPeerKeyRefused`). */
  private signalSigners = new Set<string>();
  /**
   * A one-time enrollment link (WISP 06 § Adding a device: one session per invite): every device that reads the code
   * writes the same packet, each signing its signals with its own device signing key, and the later one replaces the
   * earlier. A validly signed signal by a key other than the one pinned, or than the first one seen there, is a second
   * device on the code: said once per key, before a pin as after it.
   */
  private noteSignalSigner(signal: string): void {
    const events = this.options.events, credentials = this.options.pairing?.credentials;
    if (!events?.onPeerKeyRefused || !credentials?.signer || !this.options.params.profile || this.signalSigners.size >= SIGNAL_SIGNERS_MAX) return;
    if (!verifyPairedSignal(signal, this.options.params.peerPubKeyZ32, this.myPubKeyZ32, undefined, true)) return;
    const key = (JSON.parse(signal) as { auth: { key: string } }).auth.key;
    if (this.signalSigners.has(key)) return;
    this.signalSigners.add(key);
    if (this.signalSigners.size > 1 || (credentials.peerKey && key !== credentials.peerKey)) {
      traceLink(this.myPubKeyZ32, "signal-second-key", { keys: this.signalSigners.size });
      events.onPeerKeyRefused();
    }
  }
  /**
   * A signal ready to go: on the live session during a switch to WebRTC, in this side's packet otherwise. `answers`: the
   * time of the offer an answer is for. An answer to the offer the contact's packet carries goes in this side's packet
   * whatever switch is pending: that offer came on the relays, from a run of the contact's app that holds no session
   * here (the contact ended mid-switch and came back), and sent on the old session it never got there. The contact
   * waited out its offer's whole attempt (90 s) before it offered again (two CLI daemons restarted 3 s apart, 2026-12-12).
   */
  private signalOut(signed: string | null, report: (error: unknown) => void, answers?: number): void {
    // During migration the authenticated channel already reaches the peer.
    // Carry signed ICE signaling there instead of waiting for DHT polling.
    if (this.switcher?.pending?.choices.includes("webrtc/1") && this.channel && this.paired?.state.status === "ready"
      && (answers === undefined || answers !== this.peerOfferTs())) {
      if (signed) { this.channel.send(JSON.stringify({ t: "paired-rtc", signal: signed })); this.rtcViaChannel = true; }
      return;
    }
    if (!signed) this.rtcViaChannel = false;
    void this.session.setRtcSignal(signed, !!this.options.params.profile).catch(report);
  }

  /** A WebRTC signal of this attempt went over the authenticated channel (a migration), not the relays. */
  private rtcViaChannel = false;

  /** This app is going away (`depart`): no more dials. */
  private leaving = false;
  /** `resume` still to act on: the first dial after the start goes to it, and a native one is knocked on. */
  private resuming: PairedTransport | undefined;
  /** From then, for `RESUME_WAIT_MS`, a dial waits for the native endpoint `resuming` names to start (`resumeWaits`). */
  private resumeWaitFrom = 0;
  /** The contact's other native transports were knocked on while this resume waited (`knockWhileResuming`). */
  private resumeKnocked = false;
  /** The resume's knock found nothing (`knock`): the next dial is still the resume's, made whatever the key. */
  private resumeKnockMissed = false;
  /** What the last live session ran on, kept after it ended: a wake resumes on it (`resumeAfterAbsence`). */
  private lastLiveOn: PairedTransport | undefined;
  /** `resuming` is a wake's, not a restart's. */
  private resumingWoke = false;
  /** The offer this dial makes is a resume whose looks share the relays' minute (`resumeUnannounced`). */
  private offerShares = false;
  /** Until then, a session that ends was lost while the app was away (`WAKE_LOST_MS`). */
  private wokeUntil = 0;
  /** Back after a restart, the first automatic dial is still to go (`INSTANT_FAIL_MS`). */
  private resumeDial = false;
  /** The contact is back (`peerPacketArrived`), and the first automatic dial since is still to go (`BACK_INSTANT_FAIL_MS`). */
  private backDial = false;
  /** That dial failed at once: the next waits `INSTANT_FAIL_RETRY_MS`, not `dialWait`'s backoff. */
  private instantRetry = false;

  constructor(options: GhostLinkOptions) {
    this.options = options;
    this.apps = new AppSessions(options.appsOpen);
    // A link that signs through a signer (a device link) has no seed for what a chat signs beside its session.
    if (options.pairing?.credentials.signer && (options.dht || options.params.deliveryMode === "dht")) throw new Error("A link that signs through a signer has no DHT delivery");
    this.deliveryMode = options.params.deliveryMode ?? "stream";
    // A joiner that pinned its inviter, then read that someone else used the invite first (`inviteTaken`), never paired:
    // the engine asks no progress of a pinned chat, yet after a restart its pairing is still the one stopped there, not
    // a chat on the DHT waiting for a contact who is paired with someone else.
    const dhtState = options.dht?.state;
    const takenAtStart = !!options.pairing?.credentials.peerKey && !!dhtState?.inviteTaken && !dhtState.wasLive;
    const firstPairing = options.pairingProgress ?? (takenAtStart ? { role: "joiner" as const, startedAt: options.madeAt ?? Date.now() } : undefined);
    // A DHT-only invite pairs through its mailbox, not through these stages.
    this.tracker = firstPairing && options.pairing && (!options.pairing.credentials.peerKey || takenAtStart) && this.deliveryMode !== "dht"
      ? new PairingTracker(firstPairing.role, firstPairing.startedAt, progress => {
        traceLink(this.myPubKeyZ32, "progress", { stage: progress.stage, attempt: progress.attempt, peerSeen: progress.peerSeen, reason: progress.reason, retryable: progress.retryable, transport: progress.transport });
        options.events?.onPairingProgress?.(progress);
      }) : null;
    // This side's invite, nobody used yet, or one this side joined whose inviter never came: read less often the longer
    // nobody does, once no longer awaited (counted from the join). Joined chats whose inviter deleted its chat or is
    // gone were read at the background pace for as long as the app ran: 15 of them, 30 reads a minute (bug hunt 1014-0136).
    const invite = !!options.pairingProgress && !!options.pairing && !options.pairing.credentials.peerKey;
    // A joined chat whose inviter never answered, pinned from the envelope it put out before anyone joined (`unanswered`).
    let unanswered = options.dht?.state?.unanswered !== undefined;
    const backsOff = invite || unanswered;
    this.dht = options.params.profile && options.pairing && options.dht ? new DhtDelivery({
      params: options.params, mode: this.deliveryMode, state: options.dht.state, credentials: options.pairing.credentials, transport: options.transport,
      save: options.dht.save, pollMs: options.dht.pollMs, firstControlAfterMs: options.dht.firstControlAfterMs,
      ...(options.dht.peerDhtPollMs && { peerDhtPollMs: options.dht.peerDhtPollMs }),
      ...(backsOff && { inviteMadeAt: options.madeAt ?? Date.now() }),
      capsRev: options.dht.capsRev, peerCapsRev: options.dht.peerCapsRev, peerAcceptsText: options.dht.peerAcceptsText, peerAcceptsFile: options.dht.peerAcceptsFile,
      ...(options.dht.ratchet && { ratchet: options.dht.ratchet }),
      // Reactions ride on the envelopes off the live session (WISP 403 § Reactions).
      ...(options.reactionsSupport && {
        reactions: options.dht.reactions,
        reaction: async reaction => { await options.events?.onReaction?.(reaction); },
        reactionsTaken: async n => { await options.events?.onReactionsTaken?.(n); },
      }),
      // A first contact verified on the DHT pins the contact: the pairing is on the DHT until a stream is up.
      pin: async key => {
        await options.pairing!.pinPeer(key, true);
        // An invite read slowly while nobody used it: its contact's key is looked at now, not at the end of that wait.
        if (invite) this.session.lookNow();
        if (this.isDataLinkOpen || !this.tracker || this.tracker.done) return;
        if (this.deliveryMode === "dht") { this.tracker.onDht("chosen"); return; }
        // A stream is usually a moment away: the pairing shows its steps, and ends on the DHT only if no stream
        // makes it (an attempt fails), or none is under way a little later.
        this.tracker.pinnedOverDht();
        if (!this.dhtPinGrace) this.dhtPinGrace = setTimeout(() => {
          this.dhtPinGrace = null;
          if (!this.isDataLinkOpen && this.tracker?.progress.stage !== "on-dht") this.tracker?.onDht("waiting");
        }, DHT_PIN_GRACE_MS);
      },
      message: async (message, packet) => {
        // An edit (WISP 403 § Edits) is not a message of its own: it changes one, on an app that takes edits.
        const { edit, file, ...text } = message;
        // A file's offer (WISP 403 § Files) is its bubble, never a text with its name.
        if (file) { await options.events?.onFileAnnounced?.({ ...file, timestamp: message.timestamp, ...(message.reply && { reply: message.reply }), ...(message.forwarded && { forwarded: message.forwarded }) }, packet); return; }
        // Its text holds as a live edit's must (never blank): one that does not is dropped, never shown as a text.
        if (edit && options.editSupport) { if (validEditMessage(message.text)) await options.events?.onMessageEdit?.({ id: edit.i, e: edit.e, ts: message.timestamp, m: message.text }); return; }
        await options.events?.onMessage?.({ ...text, via: "pkarr", packet });
      },
      receipt: async id => { await options.events?.onMessageReceipt?.(id); },
      changed: view => {
        options.events?.onDhtDelivery?.(view);
        // The inviter answered the join at last: its key is looked at now, not at the end of that wait.
        const stillUnanswered = this.dht!.unanswered;
        if (unanswered && !stillUnanswered) this.session.lookNow();
        unanswered = stillUnanswered;
        // Someone else used the invite first (the contact's envelopes are sealed to them): the pairing says so, and
        // stops saying it if an envelope of the contact's reads here again.
        if (view.inviteTaken) this.tracker?.failed("taken", false, INVITE_TAKEN);
        else this.tracker?.untaken();
        this.takenChanged();
        this.streamBlockChanged();
        // A contact who chose DHT only (a ghostly1 code carries no mode) paired through the mailbox: the first
        // pairing ends on the DHT, chosen (WISP 400), and the stream attempt it will never answer is not a failure.
        if (this.dht?.peerMode === "dht" && options.pairing?.credentials.peerKey && this.tracker && !this.tracker.done && this.tracker.progress.reason !== "chosen") this.tracker.onDht("chosen");
        if (this.streamBlocked) {
          if (this.channel || this.dialing || this.dataLink.state !== "idle") this.disconnect();
          this.emitDeliveryState();
        } else if (!this.paired) this.maybeAutoConnect(this.session.peerPresence);
      },
    }) : null;
    this.streamWasBlocked = this.streamBlocked;
    this.quietForTaken = this.takenFromUs;
    this.peerDescriptors = checkedDescriptors(options.native?.peerDescriptors);
    this.peerTransports = options.native?.peerTransports;
    this.saidTransports = !!options.packetTransports && !!options.packetTransportsSaid;
    this.peerPacketSaid = !!options.packetTransports && !!options.native?.peerTransports;
    this.peerFallback = options.native?.peerFallback ?? false;
    this.preferred = options.native?.preferred ?? "webrtc/1";
    this.fallback = options.native?.fallback ?? true;
    this.automatic = options.native?.automatic ?? !options.native?.preferred;
    this.resuming = options.pairing?.credentials.peerKey && options.params.profile ? options.resume : undefined;
    this.resumeDial = !!this.resuming && !options.packetTransports;
    const events = options.events ?? {};

    this.session = new LinkSession({
      params: options.params,
      transport: options.transport,
      nick: options.nick,
      lastSeenTimestamp: options.lastSeenTimestamp,
      pollIntervals: options.pollIntervals,
      awaitingSince: options.madeAt,
      ...(backsOff && { invite: () => !options.pairing!.credentials.peerKey || !!this.dht?.unanswered }),
      ...(invite && { ownInvite: () => !options.pairing!.credentials.peerKey && !options.pairing!.credentials.expectedPeerKey }),
      getServices: options.getServices,
      // A joiner dials the moment it sees the inviter, and an app back after a restart (`resume`) the moment it reads its
      // contact: its offer goes in its first packet, not in a second one right behind its presence. A joiner with no WebRTC
      // (a Linux Desktop) has no offer to wait for: its presence goes at once, and the inviter sees it a read sooner.
      firstPublish: options.firstPublish ?? ((this.tracker && options.pairingProgress?.role === "joiner" && options.rtcAvailable !== false) || this.resuming ? "after-first-poll" : "at-start"),
      // …so those reads say they are a resume's: a group edge's go on the edges' floor at the relays.
      resumed: !!this.resuming,
      events: {
        // The first look decided nothing to dial: say we are here now (a dial says it with its offer).
        onFirstPoll: () => {
          const online = this.session.peerPresence.online, early = this.firstLookDone;
          this.firstLookDone = undefined;
          early?.(online);
          // Nothing to dial: say we are here now (a dial says it with its offer).
          if (!this.dialing || (early && !online)) this.session.ensureAdvertised();
        },
        onMessages: (messages, batch) => {
          if (options.params.profile) return;
          for (const m of messages) events.onMessage?.({ ...m, via: "pkarr", batch });
        },
        onPresence: (presence) => {
          if (presence.online) this.tracker?.sawPeer();
          this.peerPacketArrived(presence);
          // A first contact under way, or a joined chat whose inviter never answered (read at its unused-invite wait): a
          // fresh packet of the contact says its envelope is a read away. A first contact's first sight, however old the
          // packet (an inviter back from a restart notices a join late), reads the mailbox now: that read pins the contact,
          // which a mailbox read at the pace of an unused invite would leave up to minutes away. Not once the invite was
          // taken (`takenFromUs`): there is nobody to pair with.
          const firstContact = !options.pairing?.credentials.peerKey;
          if (presence.online && (firstContact || this.dht?.unanswered) && !this.takenFromUs) {
            if (Date.now() - presenceSeenAt(presence) < EXPECT_PEER_MS) this.dht?.expect();
            else if (firstContact && !this.firstSightRead) this.dht?.expect(0);
            if (firstContact) this.firstSightRead = true;
          }
          events.onPresence?.(this.mergePresence(presence));
          this.peerMayHaveLeftDht(presence);
          this.maybeAutoConnect(presence);
        },
        onPublish: result => {
          // Held back by the relays' request budget: nothing failed, and the session sends it when the budget frees a request.
          if (result.waiting) { if (result.retryInMs !== undefined) this.tracker?.heldBack(Date.now() + result.retryInMs); return; }
          if (result.error) { this.tracker?.failed("publish", true, result.error); return; }
          // An offer or answer the relays held back (their budget, an outage) has its whole attempt from when it went out.
          if (result.signalOut) { this.offerUnsent = false; this.dataLink.signalWentOut(); }
          this.tracker?.published();
          this.publishRecovered();
          this.dialSeenNow();
        },
        onPeerAck: (ack) => events.onPeerAck?.(ack),
        onCallSignal: (signal) => { if (!options.params.profile) events.onCallSignal?.(heardCallSignal(signal)); },
        onRtcSignal: (signal, sight) => {
          traceLink(this.myPubKeyZ32, "rtc-signal-in", { held: this.streamBlocked });
          // Going away: an answer now would pair the contact with a connection about to die, and it would wait on it.
          if (this.leaving) return;
          // Seen once only: kept, and answered as soon as nothing blocks the stream any more.
          if (this.streamBlocked) { this.heldSignal = { signal, sight }; this.peerDialsFromDht(signal); return; }
          this.handleRtcSignal(signal, sight);
        },
        onPeerClock: (packetAt, readBefore, readAt) => events.onPeerClock?.(packetAt, readBefore, readAt),
        onPeerTransports: value => this.peerPacketTransports(value),
        onPeerTransportsGone: () => this.peerPacketTransportsGone(),
        onPeerTransportsUnsaid: (unsaid) => { if (options.packetTransports && !this.stopped) events.onPacketTransportsUnsaid?.(unsaid); },
        onDiscoveryError: error => events.onDiscoveryError?.(error),
        onStatus: (status) => events.onStatus?.(status),
        onPoll: (poll) => events.onPoll?.(poll),
      },
    });

    this.dataLink = new DataLink({
      myPubKeyZ32: this.session.identity.pubKeyZ32,
      peerPubKeyZ32: options.params.peerPubKeyZ32,
      createPeerConnection: options.createPeerConnection,
      publishSignal: signal => {
        // Stopped: its data link closing clears a signal nobody will read.
        if (this.stopped) return;
        // A one-exchange link connected: it closes in a moment, and a packet clearing its offer would only spend the relays' budget.
        if (!signal && options.oneShot && this.dataLink.state === "open") return;
        const signalStarted = Date.now();
        const report = (error: unknown) => {
          // The relays' request budget held it back: the session publishes it once the budget frees a request, and
          // the pairing goes on meanwhile. Waiting for the budget is no connection issue.
          if (isDiscoveryBudgetError(error)) return;
          if (!signal || !options.params.profile) return;
          if (signalStarted < Math.min(this.networkBackAt, Date.now())) return;
          this.signalPublishFailed = true;
          this.sayPairingState({ status: "error",
            error: publishFailure(error) });
        };
        try {
          const { t: kind, o: answers } = signal ? JSON.parse(signal) as { t?: string; o?: number } : {};
          if (this.tracker) {
            if (kind === "o") this.tracker.offerSent(); else if (kind === "a") this.tracker.answerSent();
          }
          const signer = options.params.profile ? options.pairing?.credentials.signer : undefined;
          if (signer) {
            // A device link (WISP 06): its signer signs asynchronously. Signals go out in the order they were made,
            // and one that a later signal (or a cleared one) overtook while it was being signed is dropped.
            const turn = ++this.signalTurn;
            if (signal) {
              void fitSignedPairedSignalWith(signal, signer, this.myPubKeyZ32, options.params.peerPubKeyZ32, candidate => this.session.fitsRtcSignal(candidate))
                .then(signed => { if (turn === this.signalTurn && !this.stopped) this.signalOut(signed, report, answers); })
                // What the seed's path throws to the data link: the attempt ends, and the next one starts afresh.
                .catch(error => { report(error); if (turn === this.signalTurn && !this.stopped) this.dataLink.close(); });
              return;
            }
          }
          const signed = signal && options.params.profile && options.pairing
            ? fitSignedPairedSignal(signal, options.pairing.credentials.seedB64, this.myPubKeyZ32,
              options.params.peerPubKeyZ32, candidate => this.session.fitsRtcSignal(candidate)) : signal;
          this.signalOut(signed, report, answers);
        } catch (error) { report(error); throw error; }
      },
      // An offer to a saved contact: its answer may be a while (the contact may still hold this app's old session),
      // so the look for it slows after its first seconds (`OFFER_FAST_MS`). A first pairing looks fast throughout.
      // A resume after a run that ended with no goodbye shares its looks (`resumeUnannounced`).
      setFastPoll: (fast, offer) => this.session.setFastPoll(fast, !!offer && !!options.pairing?.credentials.peerKey, !!offer && this.offerShares),
      // An answer that did not connect is made again only while the contact's packet still carries that offer.
      offerStanding: ts => !this.leaving && !this.stopped && !this.streamBlocked && this.peerOfferTs() === ts,
      onAnswerReplaced: () => this.redial(),
      onDirect: evidence => events.onDirectEvidence?.(evidence),
      // An answer the relays' budget held back for the whole attempt never reached the offerer (agents#1637).
      signalOut: () => this.rtcViaChannel || this.session.rtcSignalPublished,
      onAnswersRefused: () => this.answersRefused(),
      onOpen: channel => {
        if (this.streamBlocked || this.keyStopped) { channel.close(); return; }
        // Its offer was made or answered before the pin: whatever pinned meanwhile, this session began unpinned.
        if (this.rtcStartedUnpinned) this.openedUnpinned.add(channel);
        const plan = this.switcher.pending;
        if (plan?.choices.includes("webrtc/1") && this.paired?.state.status === "ready") {
          void this.attachCandidate(channel, undefined, plan).catch(() => {});
        } else if (this.activeBinding) this.rtcOverHeld(channel); else this.attach(channel);
      },
      onClose: () => {
        if (this.activeBinding) return;
        // A live WebRTC session that closed: dialled again at once, and the contact watched for it to come back.
        const wasLive = !!this.channel && this.paired?.state.status === "ready";
        this.detach();
        if (!wasLive) return;
        // Ended here, not by an offer of the contact's (the data link is idle): its network changed, say, and the
        // contact's connection may hold on for half a minute (node-datachannel never says `disconnected`). The side
        // whose key does not dial resumes as after an absence: it dials once, and the contact's offer, should one cross
        // it, is settled by key. It waited for the contact's connection to give up: 31-34 s offline with a CLI contact.
        if (this.dataLink.state === "idle" && this.awaitsContactDial()) this.resumeAfterAbsence(false);
        this.peerLost("closed");
      },
      onState: (state) => {
        const was = this.lastDataLinkState;
        traceLink(this.myPubKeyZ32, "datalink", { state });
        this.trackDataLink(state);
        if (state === "offering" || state === "answering") this.rtcStartedUnpinned = !options.pairing?.credentials.peerKey && !options.pairing?.credentials.expectedPeerKey;
        if (this.activeBinding) return;
        events.onDataLinkState?.(state);
        if (state === "open") { this.afterRtc = undefined; this.refusedPauses = 0; }
        if (state === "offering") { this.offerUnsent = true; this.dialUnseen = false; }
        if (state === "answering") {
          this.answeringEpoch = this.connectionEpoch;
          this.offerReplaced?.();
          if (this.resumingOverRtc) { const epoch = this.connectionEpoch; setTimeout(() => this.maybeKnockAnswering(epoch), 0); }
        }
        this.answeredAt = 0;
        // This side's offer was answered: what is ranked after WebRTC is dialled soon after, if nothing connects.
        if (state === "connecting" && was === "offering" && this.offerMade?.epoch === this.connectionEpoch) {
          const answeredAt = this.answeredAt = Date.now();
          if (this.offered?.epoch === this.connectionEpoch) this.scheduleRace(this.offered.epoch, this.offered.at);
          // A group link has nothing to race (it runs no native endpoint between two apps with WebRTC): its owner hears
          // of it, and starts the link again over one (node.ts `edgeWithoutRtc`). Left to ICE, it waited for it to give
          // up (15 s in Chromium, the attempt's 90 s where the connection never says `failed`), then for the `_tr` both ways.
          if (options.packetTransports) setTimeout(() => {
            if (this.answeredAt !== answeredAt || this.channel || this.stopped || this.dataLink.state !== "connecting") return;
            // An answer read late (`LATE_ANSWER_MS`): the member's ICE may have given up on it meanwhile, which says
            // nothing about the network. The attempt is given up and the edge offers again, WebRTC left on: taken for
            // a network that blocks, the edge went native on both sides after a restart, and past the native slots the
            // member stayed unreachable for the whole of a 12-minute lab (agents#971).
            if (this.dataLink.answerLate) {
              traceLink(this.myPubKeyZ32, "rtc-stalled", { late: true });
              this.dataLink.abandon();
              this.redial();
              return;
            }
            traceLink(this.myPubKeyZ32, "rtc-stalled", {});
            events.onRtcStalled?.();
          }, RACE_ANSWERED_MS);
        }
        if (state !== "idle") return;
        this.dialUnseen = was === "offering" && this.offerUnsent;
        this.offerUnsent = false;
        // An answer that could not even be made (no candidate at all), in an attempt nothing else ended: this side has
        // no WebRTC to give for now, and dials what else it runs, whatever its key. The contact, its offer standing,
        // would dial a relayed transport only after `RACE_RELAYED_MS`.
        const unanswerable = was === "answering" && this.answeringEpoch === this.connectionEpoch && !this.channel && !this.stopped && !this.leaving;
        if (unanswerable) this.rtcUnstarted();
        this.clearRace();
        // Transports ranked after WebRTC are being dialled: what comes next is theirs to say.
        if (this.racing) return;
        const next = this.afterRtc;
        if (next && next.epoch === this.connectionEpoch && !this.stopped && !this.channel && !this.streamBlocked) {
          // Still inside dial() (WebRTC failed while starting): the dial loop goes on by itself.
          if (this.dialing) return;
          this.afterRtc = undefined;
          void this.dialAfterRtc(next); return;
        }
        this.afterRtc = undefined;
        if (!this.dialing) { this.attemptEnded(); this.lookAtRetry(); }
        this.rejectWaiters(new GhostlyHttpError("unreachable", "Could not connect to the peer"));
        if (unanswerable && this.dialsPastRtc()) this.redial();
        // Nothing else to dial, and this side's answer could not be made, or its own offer (which the contact's crossing
        // one gave way to) never went out: the contact's offer, if it still stands, is answered (`DataLink.answerAgain`),
        // once this turn is over (the data link went idle from inside its own attempt). Left alone, it stood unanswered
        // until the contact's attempt ended, or until this side's next dial.
        else if (unanswerable || this.dialUnseen) {
          const epoch = this.connectionEpoch;
          setTimeout(() => {
            if (epoch === this.connectionEpoch && !this.channel && !this.stopped && !this.leaving && !this.streamBlocked && !this.dialing) this.dataLink.answerAgain();
          }, 0);
        }
      },
      // Asked as each attempt starts: once the first pairing is over, the contact reads at its chat's pace (30 s in the
      // background), and a short offer would be withdrawn before it looked.
      attemptTimeoutMs: () => this.tracker && !this.tracker.done ? PAIRING_ATTEMPT_MS : undefined,
      // The contact may have restarted: its offer (a restarted app offers whatever its key, `resume`) is read now and
      // fast while the connection stays so, not at the minute pace of a live chat, and answered at once, which ends the
      // dead session (`DataLink.handleSignal`).
      onDisconnected: disconnected => {
        if (!disconnected) { this.session.setDataLinkStalled(false); return; }
        if (this.activeBinding || !this.channel) return;
        traceLink(this.myPubKeyZ32, "rtc-disconnected", {});
        this.session.setDataLinkStalled(true);
      },
    });
    this.switcher = new TransportSwitch({
      key: this.myPubKeyZ32, peerKey: options.params.peerPubKeyZ32,
      policy: () => ({ preferred: this.ownPreferred, fallback: this.fallback, available: this.availableTransports,
        descriptors: Object.fromEntries([...this.endpoints].map(([transport, endpoint]) => [transport, endpoint.descriptor])) }),
      send: frame => {
        try { if (this.channel && this.paired?.state.status === "ready") this.channel.send(JSON.stringify(frame)); }
        catch { /* Channel closure is handled by its owner; retry uses a fresh session. */ }
      },
      peer: policy => {
        const before = this.peerPolicySeen;
        this.peerPolicySeen = { intent: policy.intent };
        if (before && policy.intent > before.intent) { this.peerChoice = policy.preferred; options.events?.onPeerTransportChoice?.(policy.preferred); }
        // Intent 0 is only ever "automatic": the contact dropped its standing choice.
        else if (before && before.intent > 0 && policy.intent === 0) { this.peerChoice = undefined; options.events?.onPeerTransportChoice?.("automatic"); }
        // A session's first policy that stands for a choice not heard of yet: made while no session was open, and its
        // record not read (yet). Said once, and the owner knows what it already told.
        else if (!before && policy.intent > 0 && policy.preferred !== this.peerChoice) { this.peerChoice = policy.preferred; options.events?.onPeerTransportChoice?.(policy.preferred, true); }
        this.peerDescriptors = policy.descriptors;
        this.peerTransports = transportOrder(policy.available, policy.preferred, true);
        this.peerFallback = policy.fallback;
        void options.events?.onTransportDiscovery?.(policy.descriptors, this.peerTransports, policy.fallback).catch(() => {});
        this.emitPairingState();
      },
      state: (error, target) => {
        this.transitionError = error;
        // Trying again for a transport the chat already waits for is not a switch starting: the wait says it.
        this.transitionTarget = target && this.waiting?.transport === target && this.waiting.failures > 0 ? undefined : target;
        this.emitPairingState();
      },
      prepare: (plan, dial) => { if (dial) void this.prepareSwitch(plan); },
      cancel: () => this.cancelCandidate(),
      kept: (target, reason) => {
        // The chat stayed live on a fallback, or moved to one: said once per choice (a row), then tried again quietly.
        // Moved: why the target did not connect is known on the side that dialled it (`prepareSwitch`).
        reason ??= this.switchMissed?.transport === target ? this.switchMissed.reason : undefined;
        if (this.unreached(target, reason)) options.events?.onTransportSwitchFailed?.(target, reason);
      },
      unreached: (target, reason) => { this.unreached(target, reason); },
      upgrade: () => !!this.options.upgradeSupport && this.sessionCapabilities.agreed(UPGRADE_CAPABILITY),
    });
    // A transport chosen before this link started (the owner says `automatic: false`: kept from a run before a
    // restart) is still a choice (WISP 100, "A choice made while not live"): the first session begins with it as a
    // switch intent. Without it both sides' intents start at none, and the chat stays wherever the first dial landed,
    // waiting for nothing. A `preferred` alone is only where to dial first.
    if (options.native?.automatic === false) this.switcher.choseApart();
    // Pinned over the DHT: if the inviter's envelope reads here again (`untaken`), the chat is on the DHT, still trying.
    if (takenAtStart) { this.tracker?.pinnedOverDht(); this.tracker?.failed("taken", false, INVITE_TAKEN); }
  }

  get myPubKeyZ32(): string {
    return this.session.identity.pubKeyZ32;
  }

  /** The first pairing's stages, read off the data link's states. */
  private trackDataLink(state: DataLinkState): void {
    const was = this.lastDataLinkState;
    this.lastDataLinkState = state;
    // WebRTC as a way to go live, not as the candidate of a switch on a session already open.
    if (!this.activeBinding) {
      if (state === "answering") this.attempt ??= { side: "answered", failed: [] };
      else if (state === "idle" && (was === "offering" || was === "answering" || was === "connecting"))
        this.attemptFailed("webrtc/1", was === "offering" ? "The offer was not answered" : "No connection came up");
    }
    const tracker = this.tracker;
    if (!tracker || tracker.done) return;
    if (state === "answering") tracker.offerReceived();
    // On a busy page the channel opens before the answer is applied (`DataLink.handleSignal`): the answer came all the same.
    else if ((state === "connecting" || state === "open") && was === "offering") tracker.answerReceived();
    else if (state === "idle") {
      if (was === "offering") tracker.failed("timeout", true);
      else if (was === "answering" || was === "connecting") tracker.failed("transport", true);
      else if (was === "open") tracker.reset();
    }
  }

  /** How far the first pairing got; absent for a chat that was paired before, or has no `pairingProgress`. */
  get pairingProgress(): PairingProgress | undefined { return this.tracker?.progress; }

  /**
   * A contact's offer from before the session that was live when this app last ran began (`resumeFloor`): answering
   * it held the resumed link on a connection the contact no longer offers, until ICE gave up (about 30 s), and its
   * resume dial never went (bug hunt r7a). Dropped; the resumed link dials when it sees the contact.
   *
   * The floor is this device's clock and the offer's time is the contact's: the two are compared only for an offer
   * the first read of this run found, which nothing else dates. One this run saw arrive (`sight`: the contact's record
   * did not have it at an earlier read, and it is not dated before the contact's packet that read found) was made
   * since this app is back. Held against the floor, the offers of a contact whose clock is behind were all dropped
   * until that clock passed the moment the last session began: minutes without a live chat after a restart.
   */
  private predatesLastSession(verified: string, sight?: SignalSight): boolean {
    const floor = this.options.resumeFloor;
    if (floor === undefined) return false;
    const offer = parseRtcSignal(verified);
    if (offer?.t !== "o" || offer.ts >= floor) return false;
    if (sight && (sight.after === null || offer.ts >= sight.after)) return false;
    traceLink(this.myPubKeyZ32, "stale-offer", { beforeMs: floor - offer.ts });
    this.maybeAutoConnect(this.presence);
    return true;
  }

  /** The time of the offer the contact's packet carries, as last read (verified as `handleRtcSignal` does); null for none. */
  private peerOfferTs(): number | null {
    const signal = this.session.peerSignal, credentials = this.options.pairing?.credentials;
    if (!signal) return null;
    const verified = this.options.params.profile ? verifyPairedSignal(signal, this.options.params.peerPubKeyZ32,
      this.myPubKeyZ32, credentials?.peerKey, credentials?.requireSignedSignals) : signal;
    const parsed = verified ? parseRtcSignal(verified) : null;
    return parsed?.t === "o" ? parsed.ts : null;
  }

  private handleRtcSignal(signal: string, seen?: SignalSight): void {
    // A read that found nothing of the contact's leaves nothing to hold the offer's own time against. A first contact
    // goes by it all the same, its first packet being the one with its offer: a first pairing, before the pin, and a
    // group's link, whose records only its two members write. A pinned contact's offer in a chat is then judged by
    // its own time, as one the first read finds.
    const firstContact = !!this.options.ownRecords || (!!this.options.pairing && !this.options.pairing.credentials.peerKey);
    const sight = seen && seen.after === null && !firstContact ? undefined : seen;
    const options = this.options, credentials = options.pairing?.credentials;
    this.noteSignalSigner(signal);
    const verified = options.params.profile ? verifyPairedSignal(signal, options.params.peerPubKeyZ32,
      this.myPubKeyZ32, credentials?.peerKey, credentials?.requireSignedSignals) : signal;
    if (verified && this.predatesLastSession(verified, sight)) return;
    // A chat whose transports leave WebRTC out answers no offer: the answer would carry this side's ICE candidates.
    if (verified && options.params.profile && !this.rtcAllowed() && parseRtcSignal(verified)?.t === "o") {
      traceLink(this.myPubKeyZ32, "offer-refused", { offer: this.transportOffer() });
      return;
    }
    if (verified) void this.dataLink.handleSignal(verified, sight);
    else if (credentials?.peerKey) {
      // The link's records are published under keys derived from the invite: anyone holding a copy of it can put a
      // signal there, signed by a key of their own or by none. After the pin such a signal is dropped, never a reason
      // to stop the chat; one validly signed by another key is a passive warning (WISP 400).
      if (verifyPairedSignal(signal, options.params.peerPubKeyZ32, this.myPubKeyZ32, undefined, true)) this.dht?.foreignKeySeen("signal");
      else traceLink(this.myPubKeyZ32, "signal-dropped", {});
    } else if (credentials?.requireSignedSignals && !this.isDataLinkOpen) {
      this.securityRejected = true;
      this.tracker?.failed("rejected", false);
      this.sayPairingState({ status: "error", keyMismatch: false,
        error: "Ignored an unauthenticated discovery signal. Keep both peers on the updated version; the saved key has not been replaced." });
    }
  }

  /**
   * Leaving DHT-only takes both sides: each is blocked from a live link until it has seen the other one
   * leave too. The moment it is not, the link is dialled or answered at once: the wait between failed
   * attempts starts over, the contact's offer (or its presence) is looked for fast, and an offer that
   * came in while blocked is answered now instead of timing out on the contact's side (90 s, then its
   * backoff) before it offers again.
   */
  private streamBlockChanged(): void {
    const blocked = this.streamBlocked, was = this.streamWasBlocked;
    this.streamWasBlocked = blocked;
    if (blocked || !was) return;
    traceLink(this.myPubKeyZ32, "unblocked", { held: !!this.heldSignal });
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    // The contact's offer is due now, out already if it left first: its first reads are signaling (`SIGNAL_DUE_READS`).
    this.session.expectPeer(false, true);
    const held = this.heldSignal;
    this.heldSignal = null;
    if (held) this.handleRtcSignal(held.signal, held.sight);
    const parked = this.blockedDial;
    if (parked) { this.blockedDial = null; clearTimeout(parked.timer); parked.channel.onClose = null; this.takeDialIn(parked.channel, parked.binding); }
  }

  /**
   * A DHT-only contact runs no link session, so it does not advertise itself on the link's key: a fresh
   * packet there that does is it leaving DHT-only. Its mailbox, which says so, is read now rather than at
   * the next poll, and at the DHT pace for a while after: the link packet can reach a relay before the
   * envelope saying so does (back from `chat disconnect --hold`), and a read that still finds DHT-only
   * would otherwise keep the chat off a live link until the next background read, 30 s on.
   */
  private peerMayHaveLeftDht(presence: PeerPresence): void {
    if (!this.dht || this.dht.peerMode !== "dht" || this.deliveryMode === "dht" || !presence.online) return;
    if (Date.now() - presenceSeenAt(presence) >= EXPECT_PEER_MS || presence.lastPacketAt === this.leftDhtSeenFor) return;
    this.leftDhtSeenFor = presence.lastPacketAt;
    // Held to a growing wait while the contact's mailbox still says DHT only after the reads one started (`peerLinkPacket`).
    const read = this.dht.peerLinkPacket(EXPECT_PEER_MS);
    traceLink(this.myPubKeyZ32, "peer-link-packet", { age: Date.now() - presenceSeenAt(presence), ...(!read && { held: true }) });
  }

  /**
   * The contact dials (a WebRTC offer signed by its pinned key, or a connection on a native endpoint) while its
   * mailbox last said DHT-only: it has left, and the envelope saying so is on its way. The offer's packet often has no
   * room for the presence `peerMayHaveLeftDht` looks at, so the mailbox is read now and at the DHT pace for a while
   * here too. The offer is kept and answered, and the dial taken, once that read unblocks the stream. False when
   * something else blocks it (this side is DHT-only, the contact is not pinned, or the offer is not the contact's).
   * A connection on a native endpoint (no `signal`) proves nothing yet: anyone who can dial the endpoint can open one,
   * with any identities, and only the session it carries, which waits for this read, authenticates it. The reads it
   * starts are held as a fresh link packet's are (`peerLinkPacket`); the connection is kept for them all the same.
   */
  private peerDialsFromDht(signal?: string): boolean {
    if (!this.dht || this.dht.peerMode !== "dht" || this.deliveryMode === "dht") return false;
    const credentials = this.options.pairing?.credentials;
    if (!credentials?.peerKey) return false;
    if (signal !== undefined && !verifyPairedSignal(signal, this.options.params.peerPubKeyZ32, this.myPubKeyZ32, credentials.peerKey, true)) return false;
    let read = true;
    if (signal !== undefined) this.dht.expect(EXPECT_PEER_MS, true);
    else read = this.dht.peerLinkPacket(EXPECT_PEER_MS);
    traceLink(this.myPubKeyZ32, "peer-dials", { signal: signal !== undefined, ...(!read && { held: true }) });
    return true;
  }

  get isDataLinkOpen(): boolean {
    return !this.streamBlocked && this.channel !== null && (!this.options.params.profile || (this.paired?.state.status === "ready" && this.currentTransportAllowed()));
  }

  private currentTransportAllowed(): boolean {
    const actual = this.paired?.state.transport;
    const remote = this.switcher?.peerPolicy;
    return !!actual && this.transportOffer().includes(actual) && (!remote || allowedTransports(remote).includes(actual));
  }
  /**
   * A packet went out after connection details could not be: the session kept trying (every few seconds), so the
   * error that was reported is over and the pairing carries on from where it is.
   */
  private publishRecovered(): void {
    if (!this.signalPublishFailed) return;
    this.signalPublishFailed = false;
    if (this.stopped || this.keyStopped || this.securityRejected) return;
    if (this.streamBlocked) this.emitDeliveryState();
    else if (this.paired?.state) this.emitPairingState();
    else this.sayPairingState({ status: "connecting" });
  }

  private emitPairingState(): void {
    this.syncWait();
    const state = this.paired?.state;
    if (!state) { this.notifyWait(); return; }
    const blocked = state.status === "ready" && !this.currentTransportAllowed();
    const open = this.isDataLinkOpen;
    if (open !== this.applicationOpen) {
      this.applicationOpen = open;
      // While layer 1 carries the chat its mailbox is read every 5 minutes; lost, at once (WISP 403).
      this.dht?.setLive(open);
      if (!open) this.pairedFiles?.closeAll();
      this.options.events?.onDataLinkState?.(open ? "open" : "idle");
    }
    this.sayPairingState({ ...state,
      ...(blocked ? { status: this.transitionError ? "error" as const : "negotiating" as const, error: this.transitionError } : {}),
      transitionTarget: this.transitionTarget, transitionError: this.transitionError,
    });
    this.emitFilesSession();
    this.notifyWait();
  }

  get presence(): PeerPresence {
    return this.mergePresence(this.session.peerPresence);
  }

  /**
   * Someone else used the invite first: there is nobody to pair with, whether or not this side's look-up pinned its
   * inviter from the envelope put out before anyone joined (said only while unproven: never live, nothing confirmed).
   */
  get takenFromUs(): boolean { return !!this.dht?.inviteTaken; }
  /**
   * The session runs on the joiner's link key, which every copy of the invite derives: while the invite is taken from
   * this side, its packets there read as those of whoever joined first. Republished every 4 minutes, they kept that
   * joiner online at the inviter for good once it quit, dialled at an endpoint long dead (bug hunt 1016-2110). So the
   * session stops without a goodbye (one would say the joiner left) and the native listeners go; only the mailbox's
   * slow read stays, to notice the invite was not taken after all, and that starts it all again.
   */
  private quietForTaken = false;
  private takenChanged(): void {
    const taken = this.takenFromUs;
    if (taken === this.quietForTaken || this.stopped) return;
    this.quietForTaken = taken;
    traceLink(this.myPubKeyZ32, "taken-quiet", { taken });
    if (taken) {
      void this.session.stop(false);
      void Promise.allSettled([...this.endpoints.keys()].map(t => this.releaseEndpoint(t)));
    } else if (this.deliveryMode !== "dht") this.session.start();
  }
  private get streamBlocked(): boolean { return this.deliveryMode === "dht" || this.dht?.peerMode === "dht"; }
  /**
   * A stream authenticated a participation key other than the pinned one: a security rejection, which stops the chat
   * on both layers until the person acts (WISP 400), never a reason to fall back to the other path. Only a stream can
   * prove it: the DHT mailbox and the link's signals are written under keys any copy of the invite derives, so another
   * key there is ignored instead.
   */
  private keyStopped = false;
  /** A connection whose failure to authenticate says nothing about the contact: dialled in on a pinned chat. */
  private unproven(channel: FrameChannel): boolean { return this.dialedIn.has(channel) && !!this.options.pairing?.credentials.peerKey; }
  /**
   * A session that started before the pin and was refused for another key: the pin came by another path meanwhile (the
   * DHT's first contact), and whoever this session reached held only a copy of the invite. It proves nothing either.
   */
  private pinnedSince(channel: FrameChannel, paired: PairedSession): boolean { return this.openedUnpinned.has(channel) && !!paired.state.keyMismatch; }
  get textDelivery(): "stream" | "dht" | "unavailable" {
    if (this.isDataLinkOpen) return "stream";
    if (!this.dht || this.securityRejected || this.keyStopped) return "unavailable";
    if (this.deliveryMode === "dht") return "dht";
    // A session that the policies keep from carrying the chat (a transport waited for with Fallback off) is not live:
    // text goes over the DHT floor meanwhile, as with no session (WISP 100).
    return (!this.channel || this.sessionBlocked) && !!this.options.pairing?.credentials.peerKey && !!this.dht.peerMode ? "dht" : "unavailable";
  }
  /** A session is ready, but on a transport the policies do not allow: it coordinates a switch and carries nothing else. */
  private get sessionBlocked(): boolean { return this.paired?.state.status === "ready" && !this.currentTransportAllowed(); }
  validateText(text: string, timestamp: number, id: string, reply?: WireReply): string | null {
    // Nobody reads this side's texts: the contact seals everything to whoever used the invite first.
    if (!this.isDataLinkOpen && this.dht?.view.inviteTaken) return INVITE_TAKEN;
    if (this.textDelivery === "dht") return this.dht!.validate(text, timestamp, id, reply?.i);
    return this.canSendText ? null : "No authenticated text delivery method is available.";
  }
  get canSendText(): boolean { return this.textDelivery !== "unavailable"; }
  /** A text on the live session would find room in the contact's windows now (`MessagePace`); the DHT floor has its own pace. */
  get textRoom(): boolean { return this.textDelivery !== "stream" || this.paceRoom(); }
  /** Room for one more text on the session; with none, `onTextRoom` says once when there is. */
  private paceRoom(): boolean {
    if (this.messagesSent.room()) return true;
    if (!this.roomWake && !this.stopped) {
      this.roomWake = setTimeout(() => { this.roomWake = null; if (!this.stopped) this.options.events?.onTextRoom?.(); }, this.messagesSent.roomIn());
    }
    return false;
  }
  get dhtDelivery(): DhtDeliveryView | undefined { return this.dht?.view; }
  /** The chat is on screen: on the DHT its mailbox is read at the signaling pace (WISP 403, poll pace). */
  setChatActive(active: boolean): void {
    this.session.setActive(active);
    this.dht?.setActive(active);
  }
  /**
   * What `emitDeliveryState` said last, cleared by any other pairing state: every mailbox read and publication of a
   * DHT-only chat asks for it again, and one that changed nothing builds no engine state (bug hunt 1109-chat-perf).
   */
  private saidDeliveryState: string | undefined;
  private pairingFailed = false;
  private sayPairingState(state: PairingState): void {
    this.saidDeliveryState = undefined;
    this.pairingFailed = state.status === "error";
    this.options.events?.onPairingState?.(state);
  }
  /**
   * Clears a non-security pairing error left behind while away or from an earlier failed attempt once the network is
   * back or the person returns to reconnect this chat.
   */
  private clearTransientPairingError(): void {
    if (this.stopped || this.keyStopped || this.securityRejected) return;
    if (this.signalPublishFailed) { this.publishRecovered(); return; }
    if (!this.pairingFailed || this.streamBlocked || this.paired) return;
    this.sayPairingState({ status: "connecting" });
  }
  private emitDeliveryState(): void {
    if (!this.streamBlocked) return;
    const credentials = this.options.pairing?.credentials;
    const error = this.dht?.view.error;
    const state: PairingState = { status: error ? "error" : credentials?.peerKey ? "ready" : "connecting",
      peerKey: credentials?.peerKey, code: this.dht?.comparisonCode, verified: !!credentials?.peerKey && credentials.verifiedPeerKey === credentials.peerKey, error };
    const said = JSON.stringify([state.status, state.peerKey, state.code, state.verified, state.error]);
    if (said === this.saidDeliveryState) return;
    this.saidDeliveryState = said;
    this.options.events?.onPairingState?.(state);
  }
  async setDeliveryMode(mode: DeliveryMode): Promise<void> {
    if (!this.dht) throw new Error("DHT delivery is unavailable for this conversation.");
    traceLink(this.myPubKeyZ32, "set-mode", { mode, peerMode: this.dht.peerMode, dials: this.myPubKeyZ32 < this.options.params.peerPubKeyZ32 });
    this.deliveryMode = mode;
    // Someone chose this just now: attempts that failed before are no reason to wait.
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    if (mode === "dht") { this.disconnect(); this.heldSignal = null; }
    // The link session runs before the contact can learn the new method (from the envelope setMode publishes). Where the
    // contact dials (the lower key offers), this side's first presence is what it dials on: signaling (`LinkSession.presenceDue`).
    else if (!this.quietForTaken) {
      if (this.myPubKeyZ32 > this.options.params.peerPubKeyZ32) this.session.presenceDue();
      this.session.start();
    }
    // DHT only: no new dial is taken from the moment it is chosen. `setMode` waits for the mailbox's pending read or
    // publish (a slow relay holds it for seconds), so the native listeners go first.
    // Left again meanwhile (a later choice, its own `setMode` already queued): the mailbox keeps the later one's. Applied
    // last, the envelope told the contact DHT only while the chat ran its live session, and it never connected.
    if (mode === "dht") {
      await this.session.stop(false);
      if (this.deliveryMode !== mode) return;
      await Promise.allSettled([...this.endpoints.keys()].map(t => this.releaseEndpoint(t)));
      if (this.deliveryMode !== mode) return;
    }
    await this.dht.setMode(mode);
    this.streamBlockChanged();
    this.emitDeliveryState();
  }
  start(): void {
    // What this side runs on a group link now goes in its first packet (`packetTransportsSaid`).
    if (this.saidTransports) this.publishPacketTransports();
    // Back after a restart: the contact, if it still holds the old session, dials or offers as soon as it notices;
    // its offer is looked for fast rather than at the background pace, from the first read on.
    if (this.resuming && this.deliveryMode !== "dht") {
      this.session.expectPeer();
      this.resumeWaitFrom = Date.now();
    }
    if (this.deliveryMode !== "dht" && !this.quietForTaken) this.session.start();
    // A joiner has just opened the invite: the inviter is there, and its first-contact envelope is worth reading
    // at the signaling pace now (an inviter speeds up when the joiner's fresh packet shows).
    if (this.tracker && !this.tracker.done && this.options.pairingProgress?.role === "joiner") { this.dht?.expect(); this.dialEarly(); }
    void this.dht?.start();
  }

  /**
   * A joiner's offer is gathered as the link starts, while its first look at the inviter's record is under way, and goes
   * once that look finds the inviter (`dialGate`): the two used to come one after the other, the read (0.15 to 0.8 s)
   * then the gathering (0.2 s to 2 s).
   */
  private dialEarly(): void {
    if (!this.options.params.profile || !this.options.autoConnect || this.deliveryMode === "dht" || this.streamBlocked || this.dialing || this.channel) return;
    // No WebRTC here (a Linux Desktop): no offer to gather, and nothing to dial before the inviter's record is read.
    if (this.options.rtcAvailable === false) return;
    // Only as the person joins: a joined chat whose inviter never came, started again later, gathers nothing until it shows.
    const startedAt = this.options.pairingProgress?.startedAt ?? 0;
    if (Date.now() - startedAt > EARLY_DIAL_JOIN_MS) return;
    // The offer that goes counts as a dial (`maybeAutoConnect`): one that fails waits the backoff before the next, or a
    // joiner with the lower key offered again at once, and the inviter, answering each, stayed `connecting` (not `on-dht`).
    this.dialGate = new Promise<boolean>(resolve => {
      this.firstLookDone = online => {
        if (online) { this.lastAutoConnectAt = Date.now(); this.autoConnectFailures++; }
        resolve(online);
      };
    });
    traceLink(this.myPubKeyZ32, "dial", { early: true });
    void this.dial().catch(error => {
      this.tracker?.failed("transport", true);
      this.dialFailed(error instanceof Error ? error.message : String(error));
      this.lookAtRetry();
    });
  }

  async stop(announce = true): Promise<void> {
    this.stopped = true;
    this.clearRace();
    if (this.refusedPause) clearTimeout(this.refusedPause);
    if (this.retryLook) clearTimeout(this.retryLook);
    if (this.dhtPinGrace) clearTimeout(this.dhtPinGrace);
    if (this.roomWake) { clearTimeout(this.roomWake); this.roomWake = null; }
    if (this.waiting?.timer) clearTimeout(this.waiting.timer);
    await this.dht?.stop();
    this.disconnect();
    // This link is over: the contact's apps it held are closed now, not after the grace.
    this.appsEnded();
    await Promise.allSettled([...this.endpoints.values()].map(endpoint => endpoint.close()));
    this.endpoints.clear();
    await this.session.stop(announce);
  }

  /** Opens the data link if needed and resolves once it is usable. */
  connect(timeoutMs = 90_000): Promise<void> {
    if (this.streamBlocked) return Promise.reject(new Error("DHT-only delivery does not open a live connection. Both peers must choose a live method first."));
    if (this.paired?.state.status === "ready") { this.switcher.retry(); return Promise.resolve(); }
    if (this.isDataLinkOpen) return Promise.resolve();
    const epoch = this.connectionEpoch;
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
      };
      this.openWaiters.push(waiter);
      const timer = setTimeout(() => {
        const index = this.openWaiters.indexOf(waiter);
        if (index < 0) return;
        this.openWaiters.splice(index, 1);
        reject(new GhostlyHttpError("timeout", "Timed out connecting to the peer"));
      }, timeoutMs);
      void this.dial().catch(error => {
        if (epoch !== this.connectionEpoch) return;
        const message = error instanceof Error ? error.message : String(error);
        this.tracker?.failed("transport", true, message);
        // Waiting for a chosen transport is not a connection error (WISP 100): the wait says why.
        if (!this.dialFailed(message)) this.sayPairingState({ status: "error", error: message });
        this.rejectWaiters(error instanceof Error ? error : new Error(message));
      });
    });
  }

  /**
   * `connect` for what only needs the link (a request, a file, a payment step): on a live session it does nothing, where
   * `connect` is a retry that says this side's transport policy again, and the contact reads 10 a minute
   * (POLICY_RECEIVE_LIMIT). A shared app's every file, each file sent and each payment step used to spend one.
   */
  private open(): Promise<void> {
    return this.paired?.state.status === "ready" && !this.streamBlocked ? Promise.resolve() : this.connect();
  }

  /** Closes what a switch replaced once the contact has had time to move too. */
  private retire(old: FrameChannel, also: () => void, rtc = false): void {
    if (this.retiring.has(old)) return;
    let closed = () => {};
    const done = new Promise<void>(resolve => { closed = resolve; });
    const close = () => { this.retiring.delete(old); old.close(); also(); closed(); };
    // What the two agreed on that session: the contact's word on the new one can come after its last frames on the old.
    const agreed = new Set(KNOWN_SESSION_CAPABILITIES.filter(capability => this.sessionCapabilities.agreed(capability)));
    this.retiring.set(old, { close, timer: setTimeout(close, SWITCH_RETIRE_MS), rtc, closed: done, agreed });
  }
  /**
   * Where the receipt of a frame read on `channel` goes: that session while it carries the chat, the one now when a move
   * replaced it (or moved while the frame was shown), or nowhere.
   */
  private answerOn(channel: FrameChannel): FrameChannel | null {
    const live = this.channel;
    return live && (live === channel || this.retiring.has(channel)) && this.isDataLinkOpen ? live : null;
  }
  /** Counts one text the contact sent; false (and not counted) when either of `messagesReceived` is full. */
  private takeMessage(): boolean {
    return this.messagesReceived.every(window => window.wait() === 0) && this.messagesReceived.every(window => window.take());
  }
  /**
   * The WebRTC session a switch moved off is still retiring (`SWITCH_RETIRE_MS`): its data link is open, and a new offer
   * cannot go until it closes. Resolves once it has (at once when none is).
   */
  private rtcRetired(): Promise<void> {
    return Promise.all([...this.retiring.values()].filter(entry => entry.rtc).map(entry => entry.closed)).then(() => {});
  }
  private closeRetired(): void {
    for (const { timer, close } of [...this.retiring.values()]) { clearTimeout(timer); close(); }
  }

  disconnect(): void {
    this.closeRetired();
    this.dropCrossed();
    this.dropCrossedProbe();
    this.dropBlockedDial();
    this.switcher.stop(); this.cancelCandidate();
    this.transitionTarget = this.transitionError = undefined;
    this.connectionEpoch++;
    this.dialing = false;
    this.clearRace();
    const channel = this.channel;
    this.detach();
    channel?.close();
    this.dataLink.close();
    this.rejectWaiters(new GhostlyHttpError("unreachable", "Connection attempt cancelled"));
  }

  /** What the contact's app can use on this link, as it last said (on the open session, or remembered). */
  get peerAvailableTransports(): PairedTransport[] | undefined {
    const now = this.switcher.peerPolicy?.available;
    if (!now) return this.peerTransports;
    // A session can open before every endpoint of the contact's started: its record says what its app runs.
    return [...now, ...(this.peerRecordTransports ?? []).filter(t => !now.includes(t))];
  }
  /** The open session goes through relays (WISP 100, "Relayed"): their hosts, this side's first. */
  get relayedPath(): { relays: string[] } | undefined {
    const transport = this.activeBinding?.transport;
    if (!transport || !this.isDataLinkOpen) return undefined;
    const local = this.localDescriptors(), remote = this.switcher.peerPolicy?.descriptors ?? this.peerDescriptors;
    if (!relayedTransports(local, remote).includes(transport)) return undefined;
    const relays: string[] = [];
    for (const descriptor of [local[transport], remote[transport]]) {
      const relay = (descriptor as { relay?: unknown } | undefined)?.relay;
      if (typeof relay !== "string") continue;
      try { const host = new URL(relay).host.replace(/\.$/, ""); if (!relays.includes(host)) relays.push(host); } catch { /* Not a URL: not shown. */ }
    }
    return { relays };
  }
  /** The round trip last measured on the open session; unknown until a ping was answered. */
  get rttMs(): number | undefined { return this.isDataLinkOpen ? this.rtt : undefined; }

  /**
   * The transports a session with this contact would cross a relay on: those either side reaches only
   * through one (a browser's HyperDHT or Iroh), per the latest descriptors both sides gave.
   */
  get relayedTransports(): PairedTransport[] {
    return relayedTransports(this.localDescriptors(), this.switcher.peerPolicy?.descriptors ?? this.peerDescriptors);
  }

  /** This side's native descriptors, for its capability record (WISP 03): what a contact dials without WebRTC first. */
  get nativeDescriptors(): TransportDescriptors {
    return Object.fromEntries([...this.endpoints].map(([transport, endpoint]) => [transport, endpoint.descriptor])) as TransportDescriptors;
  }

  /**
   * The contact's capability record named its native transports and how to dial them: a chat whose WebRTC never
   * connected can still try Iroh or HyperDHT. `fresh`: a record just read, the contact's latest word, so a way to dial
   * it gives (a relay its Iroh endpoint homed on after it started, a new endpoint) replaces the one known. Otherwise (the
   * record kept from before) it only fills what is missing: what a session said is fresher, and transcript-bound.
   */
  learnPeerTransports(transports: PairedTransport[], descriptors: TransportDescriptors, fresh = false): void {
    const wanted = this.wanted()?.transport;
    const listed = !!wanted && !!this.peerRecordTransports?.includes(wanted), dialable = !!wanted && !!this.peerDescriptors[wanted as NativeTransport];
    // The record lists every transport the contact's app runs, started or not (WISP 03): what it lacks, it lacks.
    this.peerRecordTransports = [...transports];
    let changed = false, redescribed = false, again = false, news = false;
    const renamed = new Set<NativeTransport>(), reidentified = new Set<NativeTransport>();
    for (const t of ["iroh/1", "hyperdht/1"] as const) {
      const known = this.peerDescriptors[t], next = recordDescriptor(t, known, descriptors[t], fresh, transports.includes(t));
      if (next === known) continue;
      if (next === undefined) {
        // Its endpoint is down for now: dials to the old one only timed out (each 20 s, the chat "retrying live" for
        // minutes after both apps restarted). The record that describes it again is news, and dialled at once.
        const { [t]: _gone, ...rest } = this.peerDescriptors;
        this.peerDescriptors = rest;
        traceLink(this.myPubKeyZ32, "record-undescribed", { transport: t });
        this.undescribed.add(t);
        continue;
      }
      this.peerDescriptors = { ...this.peerDescriptors, [t]: next };
      // Described again after a record said its endpoint was down: dialled at once, but the attempts that failed keep
      // counting. A contact whose record keeps going down and up again must not undo the wait between attempts.
      if (this.undescribed.delete(t)) again = true; else news = true;
      changed = true; redescribed ||= t === wanted; renamed.add(t);
      if (known && endpointId(t, known) !== endpointId(t, next)) reidentified.add(t);
      // A new way to dial it: the attempts that failed on the old one say nothing about this one.
      this.nativeFailures.delete(t); this.demotedUntil.delete(t);
    }
    if (!this.peerTransports && transports.length) { this.peerTransports = transports; this.peerFallback = true; changed = news = true; }
    else {
      // Its app runs more than a session said (an endpoint that started later): those go after the session's order.
      const added = transports.filter(t => !this.peerTransports?.includes(t));
      if (added.length) { this.peerTransports = [...this.peerTransports!, ...added]; changed = news = true; }
    }
    // A transport the chat waits for, newly listed or dialable: tried again now, not at the next retry (WISP 100).
    if (wanted && ((!listed && transports.includes(wanted)) || (!dialable && !!this.peerDescriptors[wanted as NativeTransport]) || redescribed)) this.waitNews();
    this.notifyWait();
    if (!changed) return;
    traceLink(this.myPubKeyZ32, "record-transports", { transports });
    // A connection of this side's that has not authenticated, dialled where the contact's record no longer says it is:
    // it went to the old address, and the new one is dialled now rather than when that connection gives up.
    const held = this.channel, heldOn = this.activeBinding?.transport as NativeTransport | undefined;
    if (held && heldOn && renamed.has(heldOn) && !this.dialedIn.has(held) && this.paired?.state.status !== "ready"
      && Date.now() - this.channelSince >= REDESCRIBED_GRACE_MS) {
      traceLink(this.myPubKeyZ32, "redescribed-redial", { transport: heldOn });
      this.disconnect();
      this.redial();
      return;
    }
    if (held && heldOn && reidentified.has(heldOn) && this.restartedRedial(held, heldOn)) return;
    if (this.redescribedDial()) return;
    // An offer out that was made before this record was read races what it says both run (still inside the dial that
    // makes it, the dial does so once the offer is out).
    if (!this.dialing) this.raceStandingOffer();
    // Something new to dial: the next attempt is now, not after the wait that attempts with nothing to try built up.
    if (this.channel || this.dialing) return;
    if (news || !again) { this.autoConnectFailures = 0; this.lastAutoConnectAt = 0; }
    else this.dialOnNews();
    this.maybeAutoConnect(this.presence);
  }

  /** When `dialOnNews` last let a dial go before its wait was over. */
  private lastNewsDialAt = -Infinity;
  /**
   * A chat's listener came up, or the contact's record describes again an endpoint it said was down: the next dial goes
   * now rather than after the wait between attempts, once per that wait. An endpoint registered again and again (a
   * listener lost and started anew) or a record going down and up again would otherwise dial every time, each a native
   * dial, Rust work on a Desktop (a Linux Desktop's idle CPU, 2026-10-01). The failures keep counting.
   */
  private dialOnNews(): void {
    const now = this.dialClock();
    if (now - this.lastNewsDialAt < this.dialWait()) return;
    this.lastNewsDialAt = now;
    this.lastAutoConnectAt = 0;
  }

  /**
   * This side's capability record has a new revision: a DHT envelope names it now, so the contact reads it (WISP 03).
   * Only on the DHT with the contact pinned. A live session carries the same news itself, and before the pin the
   * contact reads the record when it pins; either way an envelope would only spend a relay request, the budget the
   * chat's signalling and held items need.
   */
  announceCapsRevision(): void {
    if (this.isDataLinkOpen || !this.options.pairing?.credentials.peerKey) return;
    void this.dht?.announce().catch(() => {});
  }

  /** The transport chosen for this chat on this side, for its capability record; none on Automatic. */
  get choice(): PairedTransport | undefined { return this.automatic ? undefined : this.preferred; }

  /**
   * The contact's explicit choice as its capability record names it (WISP 100, "A choice made while not live"): how a
   * contact with no session hears of it. `fresh`: a record just read. One that names another choice than the last heard
   * is told (`onPeerTransportChoice`, apart) and dialled first from now on. With a session open, its intents are the
   * contact's word, not a record that may be older; the record kept from before only sets where to start.
   */
  learnPeerChoice(choice: string | undefined, fresh = false): void {
    const next = (TRANSPORTS as readonly string[]).includes(choice ?? "") ? choice as PairedTransport : undefined;
    if (!fresh) { this.peerChoice = next; return; }
    if (this.isDataLinkOpen || next === this.peerChoice) return;
    this.peerChoice = next;
    this.options.events?.onPeerTransportChoice?.(next ?? "automatic", true);
    this.syncWait(); this.notifyWait();
    this.dialNow();
  }

  /**
   * The explicit choice that stands with no session to agree in (WISP 100, "A choice made while not live"): this
   * side's, or the contact's last heard. When both chose and they differ, the lower rendezvous key's, as a tie is
   * settled on a session. None when neither chose.
   */
  private get choiceApart(): { transport: PairedTransport; by: "you" | "contact" } | undefined {
    const mine = this.choice, theirs = this.peerChoice;
    if (mine && (!theirs || theirs === mine || this.myPubKeyZ32 < this.options.params.peerPubKeyZ32)) return { transport: mine, by: "you" };
    return theirs ? { transport: theirs, by: "contact" } : undefined;
  }

  /** Something decides where the chat dials first now: the next attempt goes at once, not after the wait failures built up. */
  private dialNow(): void {
    if (this.channel || this.dialing) return;
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    this.maybeAutoConnect(this.presence);
  }

  /**
   * Where the chat is set to go and is not yet (WISP 100, "A chosen transport not reached yet"). With a session, the
   * agreement of both policies; without one, a limit of this side's (Fallback off), or else an explicit choice (this
   * side's, or the contact's from its record): otherwise any transport will do, and the chat is simply retrying live.
   */
  private wanted(): { transport: PairedTransport; by?: "you" | "contact" } | undefined {
    if (!this.options.params.profile || this.streamBlocked || this.keyStopped || this.stopped || !this.options.pairing?.credentials.peerKey) return undefined;
    const state = this.paired?.state;
    if (state?.status === "ready") {
      if (!this.paired!.peerTransportSwitchSupport) return undefined;
      const wanted = this.switcher.wanted();
      return wanted && wanted.transport !== state.transport ? wanted : undefined;
    }
    if (!this.fallback) return { transport: this.ownPreferred, ...(this.automatic ? {} : { by: "you" as const }) };
    // Any transport may carry the chat, but someone chose one (WISP 100, "A choice made while not live"): a side that
    // lacks it says so, as with Fallback off.
    return this.choiceApart;
  }

  /** The transport this chat waits for, and why; absent when it is on it, or nothing limits where it goes. */
  get transportWait(): TransportWait | undefined {
    const wanted = this.wanted();
    if (!wanted) return undefined;
    const t = wanted.transport, policy = this.switcher.peerPolicy, waiting = this.waiting?.transport === t ? this.waiting : null;
    const sessionHas = !!policy?.available.includes(t), recordHas = !!this.peerRecordTransports?.includes(t);
    const dialable = t === "webrtc/1" ? !!this.peerTransports?.includes(t) : !!this.peerDescriptors[t];
    const failures = waiting?.failures ?? 0;
    const reason: TransportWait["reason"] = !this.availableTransports.includes(t) ? "app-lacks"
      : this.switcher.pending?.choices[0] === t ? "connecting"
      : sessionHas ? (failures ? "unreachable" : "waiting")
      : this.peerRecordTransports && !recordHas ? "contact-lacks"
      : policy || !dialable ? (recordHas ? "starting" : "unknown")
      : failures ? "unreachable" : "waiting";
    // Without a session, a wait is about the transport being there on both sides. A contact that has it and is away,
    // or not reached yet, is the chat retrying live, as any chat on the DHT is (WISP 400, `on-dht`).
    if (this.paired?.state.status !== "ready" && reason !== "contact-lacks" && reason !== "starting" && reason !== "app-lacks") return undefined;
    const live = this.isDataLinkOpen ? this.paired?.state.transport : undefined;
    return { transport: t, ...(wanted.by ? { by: wanted.by } : {}), reason, ...(live ? { live } : {}), failures,
      ...(waiting?.error ? { error: waiting.error } : {}), ...(waiting?.retryAt ? { retryAt: waiting.retryAt } : {}) };
  }

  /**
   * An attempt to reach `target` did not connect. The chat waits for it, and the side that plans switches tries again
   * on the background pace (`schedule`: with a session; without one the dial's own pace does). True the first time
   * for this wait: a fallback that kept the chat live is said once, later attempts are quiet.
   */
  private unreached(target: PairedTransport, error?: string, schedule = true): boolean {
    const same = this.waiting?.transport === target ? this.waiting : null;
    if (same?.timer) clearTimeout(same.timer);
    const failures = (same?.failures ?? 0) + 1, told = !!same?.told;
    const delay = Math.min(AUTO_CONNECT_RETRY_MS * 2 ** (failures - 1), AUTO_CONNECT_MAX_RETRY_MS);
    const coordinates = this.myPubKeyZ32 < this.options.params.peerPubKeyZ32 && this.paired?.state.status === "ready";
    this.waiting = { transport: target, failures, told: true, ...(error ?? same?.error ? { error: error ?? same?.error } : {}) };
    if (schedule && coordinates && !this.stopped) {
      this.waiting.retryAt = Date.now() + delay;
      this.waiting.timer = setTimeout(() => this.retryWait(), delay);
    }
    traceLink(this.myPubKeyZ32, "wait", { transport: target, failures, retryIn: this.waiting.retryAt ? delay : undefined, error });
    this.notifyWait();
    return !told;
  }

  /** A dial with no session failed while the chat waits for a transport: counted there. True when it waits. */
  private dialFailed(message: string): boolean {
    const wait = this.transportWait;
    if (wait) this.unreached(wait.transport, message, false);
    return !!wait;
  }

  /** The next attempt for the transport the chat waits for, on the background pace. */
  private retryWait(): void {
    const waiting = this.waiting;
    if (!waiting) return;
    waiting.timer = waiting.retryAt = undefined;
    if (this.stopped || this.paired?.state.status !== "ready" || !this.paired.peerTransportSwitchSupport) return;
    traceLink(this.myPubKeyZ32, "wait-retry", { transport: waiting.transport, failures: waiting.failures });
    this.switcher.again();
    this.notifyWait();
  }

  /** Something new about the transport waited for (the contact's record lists it, or says how to dial it): try now. */
  private waitNews(): void {
    if (this.waiting) {
      if (this.waiting.timer) clearTimeout(this.waiting.timer);
      this.waiting.timer = this.waiting.retryAt = undefined; this.waiting.failures = 0;
    }
    if (this.paired?.state.status === "ready" && this.paired.peerTransportSwitchSupport) this.switcher.again();
  }

  private clearWait(): void {
    if (this.waiting?.timer) clearTimeout(this.waiting.timer);
    this.waiting = null;
  }
  /** The chat reached what it waited for, or waits for something else now (a new choice, Automatic, a policy change). */
  private syncWait(): void {
    if (this.waiting && this.wanted()?.transport !== this.waiting.transport) this.clearWait();
  }
  private waitSaid = "";
  /** Tells the owner when the wait's view changed (its reason, failures, next retry). */
  private notifyWait(): void {
    const view = this.transportWait, said = view ? JSON.stringify(view) : "";
    if (said === this.waitSaid) return;
    this.waitSaid = said;
    this.options.events?.onTransportWait?.(view);
  }

  get availableTransports(): PairedTransport[] {
    return [...(this.options.rtcAvailable !== false ? ["webrtc/1" as const] : []), ...this.endpoints.keys()];
  }
  /**
   * The transport this side's policy names: on Automatic, the app's rule for what runs now (Iroh once its endpoint is
   * up, with Fallback on; with it off, WebRTC where there is one, so an endpoint coming up moves nothing).
   */
  private get ownPreferred(): PairedTransport { return this.automatic ? automaticTransport(this.availableTransports, this.fallback) : this.preferred; }
  private transportOffer(): PairedTransport[] { return transportOrder(this.availableTransports, this.ownPreferred, this.fallback); }
  /** This side's transports, or a switch both sides agreed, take WebRTC. */
  private rtcAllowed(): boolean {
    return this.transportOffer().includes("webrtc/1") || !!this.switcher.pending?.choices.includes("webrtc/1");
  }

  registerEndpoint(endpoint: NativeEndpoint): void {
    if (this.stopped || this.deliveryMode === "dht" || this.quietForTaken || !this.options.params.profile) { void endpoint.close(); return; }
    this.endpoints.set(endpoint.transport, endpoint);
    traceLink(this.myPubKeyZ32, "endpoint-up", { transport: endpoint.transport });
    endpoint.onConnection = ({ channel, binding }) => {
      traceLink(this.myPubKeyZ32, "dialed-in", { transport: binding.transport, held: !!this.channel, dialing: this.dialing });
      this.takeDialIn(channel, binding);
    };
    endpoint.onUnavailable = () => {
      if (this.endpoints.get(endpoint.transport) !== endpoint) return;
      traceLink(this.myPubKeyZ32, "endpoint-gone", { transport: endpoint.transport });
      this.endpoints.delete(endpoint.transport);
      this.advertiseTransports(); this.options.events?.onTransportsChanged?.();
    };
    // A way to dial it changed (the Desktop's Iroh homed on a relay a few seconds after it bound): the open session
    // hears it, and the owner republishes the capability record, which is all a contact with no session has.
    endpoint.onDescriptor = () => { this.advertiseTransports(); this.options.events?.onTransportsChanged?.(); };
    endpoint.onRelayBack = () => { if (this.endpoints.get(endpoint.transport) === endpoint) void this.knockAgain(endpoint.transport); };
    // A changed available offer needs a new authenticated session before native
    // transports are usable. Until then descriptors can be saved but not selected.
    this.advertiseTransports();
    if (this.resuming === endpoint.transport) void this.knock(endpoint.transport);
    else this.joinRace(endpoint.transport);
    // Something new to dial, now: a group link whose member's packet already said how to dial this transport, or a
    // chat that had no listener for it (every native slot was taken when the app started) and its contact is there.
    // A chat's attempts that failed keep counting: an endpoint registered again and again (a listener lost and started
    // anew, a slot taken back and given again) must not undo the wait between attempts, each of them a native dial.
    if (!this.channel && !this.dialing && this.dataLink.state === "idle" && this.canDial(endpoint.transport)
      && this.peerTransports?.includes(endpoint.transport)) {
      if (this.options.packetTransports) { this.autoConnectFailures = 0; this.lastAutoConnectAt = 0; }
      else this.dialOnNews();
      this.maybeAutoConnect(this.presence);
    }
  }

  /**
   * A group link's `_tr` in its packet: what this side runs and how to dial it, once it runs a native endpoint there.
   * Having said one, it goes on saying what it runs with no endpoint up too (`["webrtc/1"]`): the member's app keeps the
   * last value it read and acts only on a packet that carries one, so a `_tr` that just stopped left it dialling a
   * native transport nobody listens on, across restarts of both apps (an edge whose WebRTC failed once, node.ts
   * `edgeWithoutRtc`, in the next run of the app). Never an empty list: an app with no WebRTC whose endpoint is not up
   * yet says nothing, as before, and what it said in the run before holds.
   */
  private publishPacketTransports(): void {
    if (!this.options.packetTransports) return;
    const signer = this.options.pairing?.credentials.signer;
    // A device link (WISP 06) says none without an endpoint, as before.
    if (this.endpoints.size && !signer) this.saidTransports = true;
    const available = this.availableTransports;
    const value = this.endpoints.size || (this.saidTransports && available.length) ? encodePacketTransports(available, this.localDescriptors()) : null;
    if (!signer) { this.session.setTransports(value); return; }
    // A device link (WISP 06): signed with the device signing key, so a holder of `D` cannot write one in its place.
    // The latest value goes out; one overtaken while it was being signed is dropped.
    const turn = ++this.transportsTurn;
    if (value === null) { this.session.setTransports(null); return; }
    void signDeviceTransports(value, signer, this.myPubKeyZ32, this.options.params.peerPubKeyZ32)
      .then(signed => { if (turn === this.transportsTurn && !this.stopped) this.session.setTransports(signed); })
      .catch(() => {});
  }
  /** Counts the `_tr` values a signer was asked to sign (a device link): only the latest goes out. */
  private transportsTurn = 0;

  /** The member's packet said which transports its app runs on this group link, and how to dial them. */
  private peerPacketTransports(value: string): void {
    if (!this.options.packetTransports || this.stopped) return;
    const credentials = this.options.pairing?.credentials;
    if (credentials?.signer && !credentials.peerKey && this.options.pairing?.trustOnFirstUse) {
      // An enrollment's one-time link on the inviter's side (WISP 06 § Adding a device), before a key authenticated:
      // there is no key yet to check the signature against. The value only says where to dial; the session that
      // answers there still has to authenticate. Whoever can write this packet holds the code, and could be the first
      // key to authenticate anyway. Without it, an inviter whose key dials first had nothing to dial, and one with
      // WebRTC never learned that the new device has none (a Linux Desktop, 2026-10-03).
      const unsigned = unsignedDeviceTransports(value);
      if (!unsigned) { traceLink(this.myPubKeyZ32, "packet-transports-refused", {}); return; }
      value = unsigned;
    } else if (credentials?.signer) {
      // A device link: only a value signed by the device signing key it pinned. Anything else (unsigned, or signed by
      // another key: a holder of `D` writing in the other device's packet) is dropped, and dials nothing.
      const verified = credentials.peerKey ? verifyDeviceTransports(value, this.options.params.peerPubKeyZ32, this.myPubKeyZ32, publicKeyFromZ32(credentials.peerKey)) : null;
      if (!verified) { traceLink(this.myPubKeyZ32, "packet-transports-refused", {}); return; }
      value = verified;
      // Newly said by the device itself: whatever an earlier value made fail waits no longer.
      this.autoConnectFailures = 0; this.lastAutoConnectAt = 0;
      this.nativeFailures.clear(); this.demotedUntil.clear();
    }
    const said = parsePacketTransports(value);
    if (!said) return;
    const transports = said.transports as PairedTransport[], descriptors = dialDescriptors(said.descriptors);
    traceLink(this.myPubKeyZ32, "packet-transports", { transports });
    this.peerPacketSaid = true;
    // Its app has no WebRTC: an offer out to it is never answered, and an attempt it answered or took an answer for is
    // gone on its side (its edge started again without WebRTC when that attempt failed there, node.ts `edgeWithoutRtc`).
    // Either would hold the data link for its whole attempt (30 s), and this side would neither dial nor say it is here
    // meanwhile: its packet carried the dead answer.
    if (!transports.includes("webrtc/1") && !this.channel && WEBRTC_ATTEMPT.has(this.dataLink.state)) this.disconnect();
    this.options.events?.onPacketTransports?.(transports, descriptors);
    this.learnPeerTransports(transports, descriptors, true);
  }

  /**
   * The member's packet advertises and has carried no `_tr` for `TRANSPORTS_GONE_MS`: its app publishes none, which is
   * what an app with WebRTC that runs no native endpoint on this link does. What an earlier packet said (kept by the
   * owner across restarts) no longer holds: an app that said `["iroh/1"]` while its WebRTC failed and came back with
   * WebRTC, from before it said so itself (`packetTransportsSaid`). Left as it was, this side ranked its transports
   * against that list, found a native one nobody listens on or none at all, and never offered WebRTC again.
   * Not on a device link: there only a signed value counts, and a missing one is signed by nobody.
   */
  private peerPacketTransportsGone(): void {
    if (!this.options.packetTransports || this.stopped || !this.peerPacketSaid || this.options.pairing?.credentials.signer) return;
    this.peerPacketSaid = false;
    traceLink(this.myPubKeyZ32, "packet-transports-gone", {});
    this.options.events?.onPacketTransportsGone?.();
    // An open session said what the member's app runs itself, later than any packet kept: that stands.
    if (this.channel) return;
    this.peerTransports = undefined; this.peerRecordTransports = undefined; this.peerFallback = false;
    this.peerDescriptors = {};
    this.undescribed.clear();
    for (const t of TRANSPORTS) if (t !== "webrtc/1") { this.nativeFailures.delete(t); this.demotedUntil.delete(t); }
    if (this.resuming && this.resuming !== "webrtc/1") { this.resuming = undefined; this.resumingWoke = false; }
    // WebRTC is what there is to try now: at once, not after the wait that attempts with nothing to dial built up.
    // The presence this read brings starts it (`maybeAutoConnect`).
    this.autoConnectFailures = 0; this.lastAutoConnectAt = 0;
    this.notifyWait();
  }

  /** A connection the contact dialled on one of this side's native endpoints. */
  private takeDialIn(channel: FrameChannel, binding: NativeBinding): void {
    if (this.streamBlocked) {
      // Only the contact's mailbox blocks it, and a dial says the contact left DHT-only: the connection waits for the
      // read that says so. Closed, it would end the contact's whole attempt, and its next only after a backoff.
      if (this.peerDialsFromDht()) this.parkBlockedDial(channel, binding);
      else channel.close();
      return;
    }
    this.dialedIn.add(channel);
    const plan = this.switcher.pending;
    if (this.channel && plan?.choices.includes(binding.transport)) {
      void this.attachCandidate(channel, binding, plan).catch(() => {}); return;
    }
    // While yielding, the listener closes in a moment, and a session taken on it with it.
    if (this.stopped || this.leaving || this.yielding || !this.transportOffer().includes(binding.transport)) { channel.close(); return; }
    if (this.channel) { this.attachReplacement(channel, binding); return; }
    if (this.dialing && this.myPubKeyZ32 < this.options.params.peerPubKeyZ32 && this.options.pairing?.credentials.peerKey) { this.parkCrossed(channel, binding); return; }
    this.attach(channel, binding);
  }

  /** A dial that came in while the contact's mailbox still said DHT-only, kept for the read that clears it (`BLOCKED_DIAL_WAIT_MS`). */
  private blockedDial: { channel: FrameChannel; binding: NativeBinding; timer: ReturnType<typeof setTimeout> } | null = null;
  private parkBlockedDial(channel: FrameChannel, binding: NativeBinding): void {
    this.dropBlockedDial();
    traceLink(this.myPubKeyZ32, "dial-waits-mailbox", { transport: binding.transport });
    const timer = setTimeout(() => { if (this.blockedDial?.channel === channel) this.dropBlockedDial(); }, BLOCKED_DIAL_WAIT_MS);
    channel.onClose = () => { if (this.blockedDial?.channel === channel) { clearTimeout(timer); this.blockedDial = null; } };
    this.blockedDial = { channel, binding, timer };
  }
  private dropBlockedDial(): void {
    const parked = this.blockedDial;
    if (!parked) return;
    this.blockedDial = null; clearTimeout(parked.timer); parked.channel.close();
  }

  /**
   * Back after a restart on a native transport: dialled at once, whichever side's turn it is. The contact likely still
   * holds the old session and would notice only when its liveness gives up (a minute); a dial reaches it now and takes
   * over (`attachReplacement`). Once only, and a knock that does not connect counts as no failure: the contact may
   * simply be away. Two dials crossing are settled by key order (see `registerEndpoint`).
   *
   * A resume's knock that does not connect leaves its dial whatever the key to the next one (`resumeKnockMissed`), whose
   * offer knocks on the contact's other transports (`knockMissed`): a contact holding the old session over HyperDHT
   * announces no listener (endpoint.mjs), so the knock finds nothing, and the higher key waited for the contact to
   * notice (14.5-15.2 s between two CLI daemons, against 0.8-1.6 s with the lower key; under 5 s now).
   */
  private async knock(transport: NativeTransport): Promise<void> {
    const resume = this.resuming === transport;
    if (resume) { this.resuming = undefined; this.resumingWoke = false; }
    const endpoint = this.endpoints.get(transport), descriptor = this.peerDescriptors[transport];
    if (!endpoint || !descriptor || this.channel || this.dialing || this.stopped || this.streamBlocked || this.keyStopped) return;
    if (!this.transportOffer().includes(transport)) return;
    const epoch = this.connectionEpoch;
    this.dialing = true;
    const knocking = this.knocking = { transport, epoch, again: false };
    traceLink(this.myPubKeyZ32, "knock", { transport });
    try {
      const { channel, binding } = await endpoint.connect(descriptor);
      if (this.stopped || epoch !== this.connectionEpoch || this.channel) { channel.close(); return; }
      this.attach(channel, binding);
    } catch (error) {
      traceLink(this.myPubKeyZ32, "knock-failed", { transport, error: error instanceof Error ? error.message : String(error) });
      if (resume && epoch === this.connectionEpoch) this.resumeKnockMissed = true;
    } finally {
      if (this.knocking === knocking) this.knocking = null;
      if (epoch === this.connectionEpoch) { this.dialing = false; this.settleCrossed(); }
    }
    const reconnect = this.reconnectAfterKnock;
    this.reconnectAfterKnock = false;
    if (!this.channel) {
      if (reconnect && this.canReconnectOnWake()) this.autoDial();
      else this.maybeAutoConnect(this.presence);
    }
  }
  /**
   * This side's listener on `transport` is up again after it was let go while the contact was away (the engine's
   * `releaseGoneListeners`), and the contact is back: it is dialled once now, whichever side's turn it is, as after a
   * restart. The contact's own dials found no listener here meanwhile, and wait out their backoff (half a minute).
   */
  knockOnReturn(transport: NativeTransport): void { void this.knock(transport); }
  /** The knock under way (`knock`): its transport, its attempt, and whether it was knocked again (`knockAgain`). */
  private knocking: { transport: NativeTransport; epoch: number; again: boolean } | null = null;
  /**
   * The endpoint of a knock still under way is back on its relay (`NativeEndpoint.onRelayBack`): it is knocked again, once,
   * beside the first, and the first live wins. An Android phone back from Doze knocked at once through an Iroh whose relay
   * was gone; Iroh found it again only seconds later (its reconnect backoff, up to 16 s), and what the knock sent meanwhile
   * went nowhere: QUIC sends it again seconds on, and the dial is given 20 s. Live again 4.4 s and 9.8 s after the
   * return (away 5 and 15 minutes), and once not over Iroh at all (the emulator with a CLI bot, 2026-11-01).
   */
  private async knockAgain(transport: NativeTransport): Promise<void> {
    const knocking = this.knocking;
    if (!knocking || knocking.transport !== transport || knocking.again || knocking.epoch !== this.connectionEpoch) return;
    const endpoint = this.endpoints.get(transport), descriptor = this.peerDescriptors[transport];
    if (!endpoint || !descriptor || this.channel || this.stopped || this.streamBlocked || this.keyStopped) return;
    knocking.again = true;
    traceLink(this.myPubKeyZ32, "knock-again", { transport });
    try {
      const { channel, binding } = await endpoint.connect(descriptor);
      if (this.stopped || knocking.epoch !== this.connectionEpoch || this.channel) { channel.close(); return; }
      this.attach(channel, binding);
    } catch (error) {
      traceLink(this.myPubKeyZ32, "knock-again-failed", { transport, error: error instanceof Error ? error.message : String(error) });
    }
  }

  canReleaseEndpoint(transport: PairedTransport): boolean {
    return this.activeBinding?.transport !== transport && this.candidate?.binding?.transport !== transport && !this.dialing && !this.switcher.pending && !this.transitionTarget;
  }
  async releaseEndpoint(transport: PairedTransport): Promise<void> {
    if (!this.canReleaseEndpoint(transport)) return;
    const endpoint = this.endpoints.get(transport);
    if (!endpoint) return;
    this.endpoints.delete(transport); await endpoint.close(); this.advertiseTransports();
    this.options.events?.onTransportsChanged?.();
  }

  /** When the chat was last in use on its session: the contact's last frame of use, or the session's start. */
  get lastActivityAt(): number { return Math.max(this.activityAt, this.channelSince); }

  /**
   * Whether the live session on this transport may end so another chat takes its listener (`yieldEndpoint`): open, and
   * unused, for `idleMs` at least (a session that just started has been in use for none of it); no call on, no file
   * moving, nothing being dialled or switched. `canReleaseEndpoint` never gives up a live session; this does, once idle.
   */
  canYieldEndpoint(transport: PairedTransport, idleMs: number): boolean {
    if (this.activeBinding?.transport !== transport || !this.isDataLinkOpen || this.paired?.state.status !== "ready") return false;
    if (this.candidate || this.dialing || this.switcher.pending || this.transitionTarget) return false;
    if (this.pairedCalls.on || this.pairedFiles?.busy) return false;
    return Date.now() - this.lastActivityAt >= idleMs;
  }

  /**
   * Ends the idle live session on this transport and lets its listener go, for a chat in use that found every one
   * taken. The contact hears a goodbye that says so (`yield`, `peerYielded`), rather than finding out when its pings go
   * unanswered, and does not watch for this app as for one that quit; the record then lists the transport undescribed,
   * so it stops dialling here. The chat goes on over the DHT (or WebRTC),
   * and takes a listener again the same way once it is in use. False when the session may not end (see above).
   */
  async yieldEndpoint(transport: PairedTransport, idleMs: number): Promise<boolean> {
    if (!this.canYieldEndpoint(transport, idleMs)) return false;
    traceLink(this.myPubKeyZ32, "native-yield", { transport, idle: Date.now() - this.lastActivityAt });
    // Nothing dials meanwhile (the contact closing first would make this side look for it again), so the endpoint
    // is free to go once the goodbye is out.
    this.yielding = true;
    try {
      // `yield`: the app stays, so the contact does not watch for it to come back (older apps read a plain goodbye).
      try { this.channel?.send(JSON.stringify({ t: "paired-bye", yield: true })); } catch { /* closing already: its close says as much */ }
      // Closed at once, a HyperDHT stream dropped the goodbye and the contact heard only the close (`peer-lost`).
      await new Promise(resolve => setTimeout(resolve, YIELD_BYE_MS));
      this.disconnect();
      await this.releaseEndpoint(transport);
    } finally { this.yielding = false; }
    return !this.endpoints.has(transport);
  }

  private advertiseTransports(): void {
    this.publishPacketTransports();
    if (this.paired?.state.status !== "ready" || !this.options.params.profile) return;
    if (this.paired.peerTransportSwitchSupport) { this.switcher.changed(false); return; }
    const descriptors: TransportDescriptors = {};
    for (const endpoint of this.endpoints.values()) descriptors[endpoint.transport] = endpoint.descriptor;
    try { this.channel?.send(JSON.stringify({ t: "paired-adapters", descriptors })); } catch { /* Closing channel; exchange again on reconnect. */ }
  }

  /**
   * `automatic`: this side stops choosing. Its policy still says `preferred` (the app's default) for the order
   * it dials in, but its switch intent drops to none, so the contact's explicit choice wins on the open session
   * and, without one, the current transport is kept. Never adds an unavailable adapter either way.
   */
  /**
   * `automatic`: back to the app's rule (no choice of this side's). `choice` false: the same transport with another
   * fallback (the Fallback switch), a policy change that raises no switch intent. A choice of the transport this side
   * already chose raises none either while that choice stands (see `TransportSwitch.chose`).
   * The Fallback switch on the transport this side chose is taken while that one's endpoint is down (Iroh's relay out
   * of reach): the chat waits for it (WISP 100), and Fallback on lets another carry the chat meanwhile.
   */
  async setTransportPreference(preferred: PairedTransport, fallback: boolean, automatic = false, choice = true): Promise<void> {
    const waitedFor = !automatic && !choice && !this.automatic && preferred === this.preferred;
    if (!this.options.params.profile || (!this.availableTransports.includes(preferred) && !waitedFor)) throw new Error("Transport unavailable in this runtime");
    const again = this.preferred === preferred;
    this.preferred = preferred; this.fallback = fallback; this.automatic = automatic;
    // Someone chose: a wait from before starts over (its failures, its retry, the row a failure gets).
    if (automatic || choice) this.clearWait();
    if (this.paired?.state.status === "ready") {
      if (!this.paired.peerTransportSwitchSupport) {
        if (automatic) return;
        this.transitionError = "Your contact needs an updated app to negotiate a transport change.";
        this.emitPairingState(); return;
      }
      if (automatic) this.switcher.changed("automatic");
      else if (choice) this.switcher.chose(again);
      else this.switcher.changed(false);
      this.emitPairingState(); return;
    }
    this.notifyWait();
    // A choice made with no session open (WISP 100, "A choice made while not live") reaches the contact in the
    // capability record, goes first in the dial, and is the choice the next session begins with (a switch intent), so
    // a session that opens elsewhere moves there. Going automatic clears it, and an older one.
    if (automatic) this.switcher.changed("automatic");
    else if (choice) this.switcher.choseApart();
    // Discovery/incoming connections use this offer when a contact arrives. This also applies to a saved contact that
    // is currently offline.
    if (!this.isDataLinkOpen) {
      // Invalidate an older, incomplete attempt. A late native dial must not
      // install a session using preferences that have since been changed. Not this side's answer to the contact's
      // offer while WebRTC may carry the chat: leaving DHT only answers it (`streamBlockChanged`) just before the menu
      // applies the transport picked, and cancelled, the contact's offer waited out its 90 s before it offered again.
      // A session it opens elsewhere than chosen moves there (the switch intent).
      const answering = this.attempt?.side === "answered" && (fallback || preferred === "webrtc/1");
      if (!answering && (this.channel || this.dialing || this.dataLink.state !== "idle")) this.disconnect();
      // Someone chose: the dialling side tries at once, the choice first.
      if (automatic || choice) this.dialNow();
      return;
    }
  }

  private async dial(): Promise<void> {
    if (this.streamBlocked || this.dialing || this.channel) return;
    if (!this.options.params.profile) { await this.dataLink.connect(); return; }
    this.dialing = true;
    const knockMissed = this.resumeKnockMissed;
    this.resumeKnockMissed = false;
    const epoch = this.connectionEpoch;
    this.attempt = { side: "dialled", failed: [] };
    this.sayPairingState({ status: "connecting" });
    try {
      const local = this.transportOffer();
      const relayed = relayedTransports(this.localDescriptors(), this.peerDescriptors);
      // Cached availability is a routing hint, not permission: the fresh signed
      // PairedSession offer enforces the peer's current (possibly offline-edited) policy.
      const remembered = this.peerTransports && rankTransports(local, this.peerFallback ? this.peerTransports : this.peerTransports.slice(0, 1), relayed);
      const ranked = remembered?.length ? remembered : this.peerTransports ? rankTransports(local, this.peerTransports, relayed) : local.filter(t => t === "webrtc/1");
      // A standing explicit choice goes first, relayed or not: the session starts where the agreement would move it
      // anyway. With no session behind it, the choice this side or the contact made meanwhile (WISP 100).
      // A resume over WebRTC on Automatic, where Iroh now ranks ahead of it (a chat live on WebRTC before Automatic put
      // Iroh first, WISP 100 revision 2026-11-08): it resumes on Iroh, which a dial in takes over a held session on.
      // The WebRTC offer that follows if that dial fails still resumes (`resume`, `woke`): the contact takes its held session over.
      const resume = this.resuming === "webrtc/1", woke = resume && this.resumingWoke;
      if (this.automatic && this.resuming === "webrtc/1" && ranked.includes("iroh/1") && ranked.indexOf("iroh/1") < ranked.indexOf("webrtc/1")) this.resuming = "iroh/1";
      const chosen = this.switcher.chosenTarget ?? this.choiceApart?.transport ?? this.resuming;
      if (chosen && chosen === this.resuming && ranked.includes(chosen)) { this.resuming = undefined; this.resumingWoke = false; }
      const choices = chosen && ranked.includes(chosen) ? [chosen, ...ranked.filter(t => t !== chosen)] : ranked;
      if (!choices.length) {
        // A group link: the member's app may be starting a native endpoint for this one right now, and says how to dial
        // it in its packet (`_tr`), which is looked for fast meanwhile rather than at the background pace. On the first
        // few attempts only: a member whose app never says one (an older app, no transport in common) is not read fast forever.
        if (this.options.packetTransports && this.autoConnectFailures <= PACKET_TRANSPORTS_FAST_ATTEMPTS) this.session.expectPeer();
        throw new Error("No transport both apps allow is available yet");
      }
      const fallback = this.fallback && this.peerFallback;
      let lastError: unknown;
      // A transport that keeps failing is tried last for an hour, not first on every attempt.
      const now = Date.now(), demoted = (t: PairedTransport) => (this.demotedUntil.get(t) ?? 0) > now;
      const ordered = choices.length > 1 ? [...choices.filter(t => !demoted(t)), ...choices.filter(demoted)] : choices;
      // Native transports dialled before WebRTC in this attempt that did not connect (a chosen one goes first).
      const failedFirst: PairedTransport[] = [];
      // A relayed one dialled ahead of the rest that has not connected within `RELAYED_FIRST_MS`, still going.
      let ahead: Promise<true | Error> | undefined;
      for (const [index, transport] of ordered.entries()) {
        if (index > 0 && !fallback) break;
        if (transport === "webrtc/1") {
          // WebRTC settles later (ICE can fail minutes from now): what ranks after it is where a failed attempt
          // goes, typically a relayed Iroh behind a symmetric NAT (WISP 100, "Relayed"), before the DHT floor.
          // A native tried first that did not connect races the offer too, once more: after a restart of both apps the
          // contact's endpoint may still be starting (HyperDHT answers PEER_NOT_FOUND at once), and the chosen
          // transport would otherwise wait for the offer's 90 s timeout.
          const rest = [...failedFirst, ...ordered.slice(index + 1)];
          this.afterRtc = fallback && rest.length ? { epoch, rest } : undefined;
          // Dialled again while this attempt's offer is out (the app dials once its native endpoints are up): the offer
          // stands as it was made, its time and whether it resumes with it, or the knock and the race would go by the second.
          const standing = this.offerOut && this.offered?.epoch === epoch ? this.offered : undefined;
          const offeredAt = standing?.at ?? Date.now();
          this.offered = fallback ? standing ?? { epoch, at: offeredAt, ...(resume && { resume }), ...(woke && { woke }), ...(knockMissed && { knockMissed }) } : undefined;
          this.offerMade = { epoch, at: offeredAt };
          // The restart's own resume only: one a wake starts later in the run (`resumeAfterAbsence`) looks at its own pace.
          this.offerShares = resume && !woke && !!this.options.resumeUnannounced;
          const gate = this.dialGate;
          this.dialGate = undefined;
          // The contact's offer, read while this one still gathers, is answered in its place: the dial is over then, not
          // when the wait for the candidates of a connection already closed ends (`OFFER_HOST_GATHER_MS`). Back after an
          // absence, the knock that goes with that answer would find this dial still under way, and not go.
          const replaced = new Promise<void>(resolve => { this.offerReplaced = resolve; });
          const made = await Promise.race([this.dataLink.connect(gate), replaced]);
          this.offerReplaced = undefined;
          if (made === "held") {
            // Made early, and the first look did not find the contact: the dial is dropped, as if never made.
            traceLink(this.myPubKeyZ32, "dial-held", {});
            this.afterRtc = undefined; this.offered = undefined; this.offerMade = undefined; return;
          }
          if (this.dataLink.state !== "idle" || epoch !== this.connectionEpoch) { this.scheduleRace(epoch, offeredAt); this.raceStandingOffer(); return; }
          // WebRTC gave up while starting (no candidate at all, no connection to be made): tried last for a while.
          this.rtcUnstarted();
          const next = this.afterRtc;
          if (!next) return;
          this.afterRtc = undefined;
          // A transport whose endpoint came up meanwhile joined what follows the offer (`joinRace`): it is dialled
          // too, rather than left to the next attempt, 20 s away or more.
          for (const joined of next.rest) if (!ordered.includes(joined)) ordered.push(joined);
          continue;
        }
        const dialled = this.dialNative(transport, epoch);
        let result: true | Error | "slow";
        if (fallback && !ahead && index < ordered.length - 1 && relayed.includes(transport)) {
          let headStart: ReturnType<typeof setTimeout> | undefined;
          result = await Promise.race([dialled, new Promise<"slow">(resolve => { headStart = setTimeout(() => resolve("slow"), RELAYED_FIRST_MS); })]);
          clearTimeout(headStart);
          if (result === "slow") { ahead = dialled; continue; }
        } else result = await dialled;
        if (result === true) return;
        lastError = result;
        failedFirst.push(transport);
      }
      // Nothing after it connected: the one dialled ahead may still.
      if (ahead) { const result = await ahead; if (result === true) return; lastError = result; }
      throw lastError ?? new Error("No permitted transport could connect");
    } catch (error) {
      if (epoch === this.connectionEpoch) this.attemptEnded(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.dialGate = undefined;
      if (epoch === this.connectionEpoch) {
        this.dialing = false;
        // A WebRTC attempt that already ended, with nothing ranked after it to go on to.
        if (!this.channel && !this.afterRtc && this.dataLink.state === "idle") this.attemptEnded();
        this.settleCrossed();
      }
    }
  }

  private localDescriptors(): TransportDescriptors {
    return Object.fromEntries([...this.endpoints].map(([transport, endpoint]) => [transport, endpoint.descriptor]));
  }

  /** True once attached (or when a newer attempt took over); the error otherwise. */
  private async dialNative(transport: PairedTransport, epoch: number): Promise<true | Error> {
    const endpoint = this.endpoints.get(transport as NativeEndpoint["transport"]);
    const descriptor = this.peerDescriptors[transport as NativeEndpoint["transport"]];
    if (!endpoint || !descriptor) {
      // A WebRTC session tells it. With no WebRTC between the two apps (a Linux Desktop, the CLI), the contact's app says
      // it once it takes this chat's listener back, as the chat is used there: no session of ours can ask for it.
      const rtc = this.availableTransports.includes("webrtc/1") && (!this.peerTransports || this.peerTransports.includes("webrtc/1"));
      return new Error(rtc ? "Peer native address unavailable; reconnect WebRTC once to exchange endpoints" : "Peer native address unavailable; the contact's app has not given it yet");
    }
    const started = Date.now();
    const dialed = this.nativeDial = { epoch, transport: transport as NativeTransport, endpoint: endpointId(transport as NativeTransport, descriptor), offline: this.isOffline() };
    try {
      const { channel, binding } = await endpoint.connect(descriptor);
      this.nativeFailures.delete(transport); this.demotedUntil.delete(transport);
      if (this.stopped || epoch !== this.connectionEpoch || this.channel) { channel.close(); return true; }
      this.attach(channel, binding); return true;
    } catch (error) {
      traceLink(this.myPubKeyZ32, "dial-failed", { transport, error: error instanceof Error ? error.message : String(error), ms: Date.now() - started });
      if (epoch !== this.connectionEpoch) return true;
      this.attemptFailed(transport, error instanceof Error ? error.message : String(error));
      // Started or ended with this device offline, or the network came back meanwhile: no network says nothing of the
      // transport. Three such drops would demote it for an hour (bug hunt r10a, 2026-10-06).
      if (dialed.offline || this.isOffline() || this.networkBackAt >= started) {
        traceLink(this.myPubKeyZ32, "dial-failed-offline", { transport });
        return error instanceof Error ? error : new Error(String(error));
      }
      // Three failures in a row demote it for an hour (WISP 100).
      const failures = (this.nativeFailures.get(transport) ?? 0) + 1;
      if (failures >= DEMOTE_AFTER_FAILURES) { this.nativeFailures.delete(transport); this.demotedUntil.set(transport, Date.now() + DEMOTE_MS); traceLink(this.myPubKeyZ32, "demote", { transport }); }
      else this.nativeFailures.set(transport, failures);
      return error instanceof Error ? error : new Error(String(error));
    } finally { if (this.nativeDial === dialed) this.nativeDial = null; }
  }

  /**
   * The native dial under way went to an endpoint the contact's newer packet no longer names for that transport: its
   * app started again (a page reloading, as both devices of a handoff do), and the endpoint dialled went with the old
   * one. That dial would end only at its connect timeout (Iroh: 20 s, then the next attempt's wait): it is let go, and
   * the endpoint the packet names dialled now. Not while a WebRTC offer of this attempt stands: the race that follows
   * it keeps its own order.
   */
  private redescribedDial(): boolean {
    const dial = this.nativeDial;
    if (!dial || dial.epoch !== this.connectionEpoch || !this.dialing || this.channel || this.dataLink.state !== "idle") return false;
    const now = this.peerDescriptors[dial.transport];
    if (!now || endpointId(dial.transport, now) === dial.endpoint) return false;
    traceLink(this.myPubKeyZ32, "redescribed-dial", { transport: dial.transport });
    this.nativeDial = null;
    this.connectionEpoch++;
    this.dialing = false;
    this.clearRace();
    this.afterRtc = undefined;
    // The dial let go is no failure: the one that follows waits no longer for it.
    this.autoConnectFailures = Math.max(0, this.autoConnectFailures - 1);
    this.redial();
    return true;
  }

  /** Whether this device has no network now (`GhostLinkOptions.offline`). */
  private isOffline(): boolean {
    return this.options.offline ? this.options.offline() : (globalThis as { navigator?: { onLine?: boolean } }).navigator?.onLine === false;
  }

  /**
   * The device's network came back. A native dial that started while it was away would end only at its connect timeout
   * (Iroh: 20 s), well past the return: it is let go, and the chat dialled again now. Its WebRTC offer, if one stands,
   * was made with no network too, and goes with it.
   */
  private networkBack(): void {
    this.networkBackAt = Date.now();
    const hadSignalError = this.signalPublishFailed;
    this.clearTransientPairingError();
    // Only where the chat dials again on its own (`redial`): otherwise the dial goes on to its end.
    if (this.channel || this.stopped || this.leaving || this.streamBlocked || this.keyStopped || !this.options.autoConnect) return;
    const dial = this.nativeDial;
    const brokenNative = !!dial?.offline && dial.epoch === this.connectionEpoch && this.dialing;
    const brokenOffer = !brokenNative && this.dataLink.state === "offering" && (this.offerUnsent || hadSignalError);
    if (!brokenNative && !brokenOffer) return;
    if (dial) traceLink(this.myPubKeyZ32, "offline-dial", { transport: dial.transport });
    this.nativeDial = null;
    if (this.dataLink.state !== "idle") this.disconnect();
    else {
      this.connectionEpoch++;
      this.dialing = false;
      this.clearRace();
      this.afterRtc = undefined;
    }
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    if (brokenNative || !this.awaitsContactDial()) this.redial();
  }

  /** A WebRTC attempt this side dialled ended without opening: the next ranked transports, in order. */
  private async dialAfterRtc(next: { epoch: number; rest: PairedTransport[] }): Promise<void> {
    this.dialing = true;
    try {
      let lastError: Error | undefined;
      for (const transport of next.rest) {
        if (transport === "webrtc/1") continue;
        const result = await this.dialNative(transport, next.epoch);
        if (result === true) return;
        lastError = result;
      }
      if (next.epoch === this.connectionEpoch) {
        this.attemptEnded();
        this.rejectWaiters(new GhostlyHttpError("unreachable", lastError ? `Could not connect to the peer: ${lastError.message}` : "Could not connect to the peer"));
      }
    } finally { if (next.epoch === this.connectionEpoch) { this.dialing = false; this.settleCrossed(); } }
  }

  /**
   * WebRTC went first and its offer is out: if no answer came within `RACE_DIRECT_MS` (a direct transport ranked after
   * it) or `RACE_RELAYED_MS` (a relayed one), those are dialled too, the offer standing meanwhile.
   */
  private scheduleRace(epoch: number, offeredAt: number): void {
    this.clearRace();
    const next = this.afterRtc;
    if (!next || next.epoch !== epoch || epoch !== this.connectionEpoch || !this.offerOut) return;
    const relayed = this.relayedTransports, now = Date.now();
    // Answered and still not connected: everything left is due `RACE_ANSWERED_MS` after the answer, if not sooner.
    const answered = this.answeredAt ? this.answeredAt + RACE_ANSWERED_MS : Infinity;
    const at = next.rest.filter(t => t !== "webrtc/1").map(t => Math.max(Math.min(offeredAt + (relayed.includes(t) ? RACE_RELAYED_MS : RACE_DIRECT_MS), answered),
      this.canDial(t) ? 0 : now + RACE_RETRY_MS));
    if (!at.length) return;
    // Back after an absence to a contact whose newest packet is old: it is signalling nothing, and reads at a slow pace
    // (a chat in the background, 30 s on the relays), so the offer waits about that long for its answer. The direct
    // transports ranked after WebRTC are knocked on as it goes out rather than `RACE_DIRECT_MS` later: the first live
    // wins, as in the race. A knock that does not connect counts as no failure, and its transport keeps its place in it.
    // Looked at once the dial that made the offer is over: a transport that joins while it still gathers comes here first.
    if ((this.offered?.resume || this.offered?.knockMissed) && this.knockedEarly !== epoch) setTimeout(() => this.maybeKnockEarly(epoch), 0);
    this.raceTimer = setTimeout(() => { this.raceTimer = null; void this.race(epoch, offeredAt); }, Math.max(0, Math.min(...at) - now));
  }
  /**
   * This side's offer went out before the contact's record was read (a joiner's early one, `dialEarly`): nothing was
   * known of what the contact runs, so it was made with no fallback and nothing raced it. Once the record says, and both
   * sides allow it, the offer races what both run as one made then would: answered and not connected `RACE_ANSWERED_MS`
   * later, the relayed ones too. Behind a VPN that drops UDP, a first pairing went live over the relayed Iroh only once
   * the attempt timed out and the next one raced, 32 to 66 s in (zero's VPN lab, 2026-10-13).
   */
  private raceStandingOffer(): void {
    const made = this.offerMade, epoch = this.connectionEpoch;
    if (!made || made.epoch !== epoch || this.offered?.epoch === epoch || !this.offerOut || this.channel || this.stopped) return;
    if (!this.fallback || !this.peerFallback || !this.peerTransports) return;
    const relayed = relayedTransports(this.localDescriptors(), this.peerDescriptors);
    const rest = rankTransports(this.transportOffer(), this.peerTransports, relayed).filter(t => t !== "webrtc/1");
    if (!rest.length) return;
    this.offered = { epoch, at: made.at };
    this.afterRtc = { epoch, rest };
    // The record lists no WebRTC (a Linux Desktop): nothing will answer the offer. It ends now, and what both run is
    // dialled at once, as by a joiner with no WebRTC, rather than `RACE_DIRECT_MS` after it: the inviter's own dial was
    // all a pairing waited for, and one that stalled had nothing racing it (0.5 to 4.6 s to live, DHT-direct lab, 2026-10-14).
    if (!this.peerTransports.includes("webrtc/1")) {
      traceLink(this.myPubKeyZ32, "offer-unanswerable", { transports: rest });
      this.clearRace();
      this.raceTimer = setTimeout(() => { this.raceTimer = null; this.endUnanswerableOffer(epoch); }, 0);
      return;
    }
    traceLink(this.myPubKeyZ32, "race-standing", { transports: rest });
    this.scheduleRace(epoch, made.at);
  }
  /** The offer ends (`raceStandingOffer`), and with it going idle what is ranked after WebRTC is dialled (`dialAfterRtc`). */
  private endUnanswerableOffer(epoch: number): void {
    if (epoch !== this.connectionEpoch || this.channel || this.stopped || !this.offerOut || this.afterRtc?.epoch !== epoch) return;
    // Still inside the dial that made the offer: once it is over.
    if (this.dialing) { this.raceTimer = setTimeout(() => { this.raceTimer = null; this.endUnanswerableOffer(epoch); }, RACE_RETRY_MS); return; }
    this.dataLink.close();
  }
  /**
   * Back after an absence, this side answers an offer the contact made while it was away (it dials whatever its key):
   * the contact looks for that answer at the pace of an offer out a while (every 8 s on the relays), and its attempt may
   * end before it does. The direct transports both run are knocked on meanwhile, and the relayed ones where both apps
   * move off a relay once live (`upgrade/1`): the first live wins, and a knock that does not connect counts as nothing.
   */
  private maybeKnockAnswering(epoch: number): void {
    if (!this.resumingOverRtc || epoch !== this.connectionEpoch || this.knockedEarly === epoch || this.dataLink.state === "idle") return;
    // Its offer out longer than `OFFER_FAST_MS`: it looks for the answer every 4 s and then 8 s (on the relays), not 2 s.
    if (this.channel || this.dialing || this.stopped || this.streamBlocked || this.keyStopped || !this.contactQuiet(OFFER_FAST_MS)) return;
    if (!this.fallback || !this.peerFallback) return;
    this.knockedEarly = epoch;
    if (this.resuming === "webrtc/1") { this.resuming = undefined; this.resumingWoke = false; }
    const relayed = this.upgradesFromRelay() ? [] : this.relayedTransports;
    const offer = this.transportOffer();
    const direct = TRANSPORTS.filter(t => t !== "webrtc/1" && offer.includes(t) && !!this.peerTransports?.includes(t) && !relayed.includes(t) && this.canDial(t));
    if (!direct.length) return;
    void this.knockEarly(epoch, direct, () => this.dataLink.state === "answering" || this.dataLink.state === "connecting");
  }
  /** Back after an absence over WebRTC: not dialled yet, or this attempt's offer is the resume's (`offered.resume`). */
  private get resumingOverRtc(): boolean {
    return this.resuming === "webrtc/1" || (!!this.offered?.resume && this.offered.epoch === this.connectionEpoch);
  }
  /** Both apps move a chat off a relay once live (`upgrade/1`): this one, and the contact's by its capability record. */
  private upgradesFromRelay(): boolean { return !!this.options.upgradeSupport && !!this.options.peerUpgrades?.(); }
  /** The contact's newest packet is older than `EXPECT_PEER_MS`: it is not signalling, and reads at a slow pace. */
  private contactQuiet(ms = EXPECT_PEER_MS): boolean {
    return Date.now() - presenceSeenAt(this.session.peerPresence) >= ms;
  }
  /**
   * The direct transports of an attempt that resumes to a quiet contact, knocked on while its offer stands (`scheduleRace`).
   * So are those of the dial after a resume's knock that found nothing (`knockMissed`), relayed ones too, whatever the
   * contact's newest packet: it holds the old session and reads offers at a live chat's pace.
   */
  private maybeKnockEarly(epoch: number): void {
    const next = this.afterRtc, missed = !!this.offered?.knockMissed;
    if (!(this.offered?.resume || missed) || this.offered?.epoch !== epoch || this.knockedEarly === epoch || next?.epoch !== epoch || epoch !== this.connectionEpoch) return;
    // After a wake, whatever the contact's newest packet: a contact that just ended an attempt of its own, its offer
    // unanswered while this app slept, published a moment ago and still reads at its slow pace (30 s in the background).
    if (this.dialing || this.channel || this.stopped || !this.offerOut) return;
    // On Automatic a resume over WebRTC goes on Iroh where it ranks first (`dial`), the contact maybe still holding the
    // dead session and reading no offer: one whose Iroh came up only after the dial offered WebRTC knocks on it now, the
    // contact quiet or not. Before, the higher key (which the engine dials no more once its endpoints are up) was live
    // again only once the contact noticed: 8.5 to 13.6 s after a kill (two CLI daemons, 2026-11-12), against 0.3 s.
    const iroh = !missed && this.irohJoinedResume === epoch && this.irohRanksFirst();
    // So does a HyperDHT up only after the dial (Iroh's relay out of reach), which the race would dial 8 s on anyway: the
    // higher key was live again 8.5 s after a kill (two CLI daemons, Iroh relay down, 2026-11-13), against 0.9 s.
    const hyperdht = !missed && this.hyperdhtJoinedResume === epoch && next.rest.includes("hyperdht/1")
      && !this.relayedTransports.includes("hyperdht/1") && this.canDial("hyperdht/1");
    if (!iroh && !hyperdht && !(missed || this.offered.woke || this.contactQuiet())) return;
    // A relayed transport too where both apps move off it once live (`upgrade/1`): the chat is live over the relay in a
    // second, and on the direct path a moment later, its signaling on the session (WISP 100 § Back to a quiet contact).
    const relayed = missed || this.upgradesFromRelay() ? [] : this.relayedTransports;
    const direct = iroh || hyperdht ? [...(iroh ? ["iroh/1" as const] : []), ...(hyperdht ? ["hyperdht/1" as const] : [])]
      : next.rest.filter(t => !relayed.includes(t) && this.canDial(t));
    if (!direct.length) return;
    this.knockedEarly = epoch;
    void this.knockEarly(epoch, direct);
  }
  /**
   * Back after a restart on a native transport whose endpoint has not started yet (Iroh waits up to 10 s for its relay,
   * and does not start at all with the relay out of reach): the contact's other direct transports that are up here are
   * knocked on meanwhile, once per resume, as a resume over WebRTC knocks as its offer goes out. The contact still holds
   * its old session and reads slowly; before, the chat waited out `RESUME_WAIT_MS` and then the race's 8 s (20.5-22.9 s
   * between two CLIs, bh-zero43). The first live wins, and the resumed transport is still knocked once it starts.
   */
  private knockWhileResuming(): void {
    if (this.resumeKnocked || !this.fallback || !this.peerFallback || this.dialing || this.channel) return;
    const relayed = this.upgradesFromRelay() ? [] : this.relayedTransports;
    const offer = this.transportOffer();
    const direct = TRANSPORTS.filter(t => t !== "webrtc/1" && t !== this.resuming && this.endpoints.has(t) && offer.includes(t)
      && !!this.peerTransports?.includes(t) && !relayed.includes(t) && this.canDial(t));
    if (!direct.length) return;
    this.resumeKnocked = true;
    void this.knockEarly(this.connectionEpoch, direct, () => true);
  }
  private async knockEarly(epoch: number, transports: PairedTransport[], standing = () => this.offerOut): Promise<void> {
    this.knockingEarly = true;
    try {
      for (const transport of transports) {
        if (epoch !== this.connectionEpoch || this.channel || this.stopped || !standing()) return;
        await this.knock(transport as NativeTransport);
      }
    } finally { this.knockingEarly = false; }
  }
  /**
   * A native endpoint that started while this side's offer is out unanswered: its transport was not up when the dial
   * ranked what to try, and joins the race (and what the offer ending goes on to) if both sides allow it.
   */
  private joinRace(transport: NativeTransport): void {
    const offered = this.offered;
    if (!offered || offered.epoch !== this.connectionEpoch || !this.offerOut || this.channel) return;
    if (!this.peerFallback || !this.peerTransports?.includes(transport) || !this.transportOffer().includes(transport)) return;
    const rest = this.afterRtc?.epoch === offered.epoch ? this.afterRtc.rest : [];
    if (rest.includes(transport)) return;
    this.afterRtc = { epoch: offered.epoch, rest: [...rest, transport] };
    traceLink(this.myPubKeyZ32, "race-join", { transport });
    if (offered.resume && transport === "iroh/1") this.irohJoinedResume = offered.epoch;
    if (offered.resume && transport === "hyperdht/1") this.hyperdhtJoinedResume = offered.epoch;
    // The offer of a resume whose knock found nothing (the contact holds the old session, its HyperDHT listener
    // unannounced): it reads offers at a live chat's pace, and a transport up now, relayed or not, reaches it at once,
    // as the resume's knock would have. Before, the higher key's Iroh waited for the race, and the contact noticed first.
    if (offered.knockMissed && this.canDial(transport)) void this.knockEarly(offered.epoch, [transport]);
    if (!this.racing) this.scheduleRace(offered.epoch, offered.at);
  }
  /**
   * On Automatic with no choice standing, Iroh ranks ahead of WebRTC for this contact and can be dialled now (WISP 100,
   * revision 2026-11-08): where a resume over WebRTC goes on Iroh instead (`dial`).
   */
  private irohRanksFirst(): boolean {
    if (!this.automatic || !this.peerTransports || !this.canDial("iroh/1") || (this.switcher.chosenTarget ?? this.choiceApart?.transport)) return false;
    const ranked = rankTransports(this.transportOffer(), this.peerFallback ? this.peerTransports : this.peerTransports.slice(0, 1), this.relayedTransports);
    return ranked.includes("iroh/1") && ranked.indexOf("iroh/1") < ranked.indexOf("webrtc/1");
  }
  /** WebRTC could not start an attempt here: it goes last in the dial order for `RTC_UNSTARTED_MS`, while another transport remains. */
  private rtcUnstarted(): void {
    traceLink(this.myPubKeyZ32, "rtc-unstarted", {});
    this.demotedUntil.set("webrtc/1", Date.now() + RTC_UNSTARTED_MS);
  }
  /**
   * Whether this side dials although its key says it waits for the contact's offer: WebRTC cannot start here for now
   * (`rtcUnstarted`), so an offer of the contact's finds no answer, and this side has a native transport to dial, with
   * fallback allowed on both sides.
   */
  private dialsPastRtc(): boolean {
    return (this.demotedUntil.get("webrtc/1") ?? 0) > Date.now() && this.fallback && this.peerFallback
      && TRANSPORTS.some(t => this.canDial(t) && !!this.peerTransports?.includes(t) && this.transportOffer().includes(t));
  }
  /**
   * A first pairing's inviter has no offer of the joiner's to wait for: WebRTC is missing here, or the joiner's record
   * says its app has none (a Linux Desktop's WebKitGTK), so its first packet carries none. A native transport the record
   * describes is dialled now. Waiting out `INVITER_DIAL_GRACE_MS` left two Linux Desktops 2.5 s more apart, and the
   * joiner, still reading, often went on without dialling for seconds (dht-direct on CI, 2026-10-07). Should the joiner
   * dial too, the two dials cross and the lower key's carries the chat (`parkCrossed`, `attachReplacement`).
   */
  private nothingToAwait(): boolean {
    const rtc = this.availableTransports.includes("webrtc/1") && (!this.peerTransports || this.peerTransports.includes("webrtc/1"));
    return !rtc && TRANSPORTS.some(t => this.canDial(t) && !!this.peerTransports?.includes(t) && this.transportOffer().includes(t));
  }
  /** Whether a native dial of `transport` can go now: this side's endpoint is up and the contact's descriptor known. */
  private canDial(transport: PairedTransport): boolean {
    return transport !== "webrtc/1" && this.endpoints.has(transport) && !!this.peerDescriptors[transport];
  }
  /**
   * Whether a dial has anything to try: WebRTC here (the contact's record, once read, listing it), or a native transport
   * both apps run with this side's endpoint up and the contact's descriptor read. A group link counts every dial: its
   * fast looks for the member's `_tr` end after a few (`PACKET_TRANSPORTS_FAST_ATTEMPTS`).
   */
  private anythingToDial(): boolean {
    if (!this.options.params.profile || this.options.packetTransports) return true;
    return this.transportOffer().some(t => t === "webrtc/1" ? !this.peerTransports || this.peerTransports.includes(t)
      : this.canDial(t) && !!this.peerTransports?.includes(t));
  }
  /**
   * Neither side can dial the other until something changes, past a first pairing: what the contact runs is known, and
   * no transport both run has WebRTC on both sides or an endpoint up on both (this side's, and the one its record
   * describes). A chat that gave its listener up to another (`yieldEndpoint`), or whose contact did, is so. It dials
   * again when that changes (a listener taken back, `registerEndpoint`; the record describing one, `learnPeerTransports`),
   * and reads at its own pace meanwhile: looks every 20 s for a dial with nothing to try, and the contact's fast looks
   * for an offer that could not come, read its key 2.5x to 4x as often as the background pace, for good (bug hunt,
   * 2026-10-12). A first pairing keeps both: the records are what it is reading for.
   */
  private nothingToDialEitherWay(): boolean {
    const pairing = !!this.tracker && !this.tracker.done && this.tracker.progress.stage !== "on-dht";
    return !pairing && !!this.peerTransports && !this.anythingToDial();
  }
  private clearRace(): void {
    if (this.raceTimer) clearTimeout(this.raceTimer);
    this.raceTimer = null;
  }

  /**
   * The offer is still unanswered: the transports ranked after WebRTC that are due are dialled now, each once in this
   * attempt (the offer timing out goes on to those left, not to these again). A native session that goes live ends the
   * offer (`attach`); the offer answered first, the native dial is closed.
   */
  private async race(epoch: number, offeredAt: number): Promise<void> {
    const next = this.afterRtc;
    // A knock as the offer went out (`knockEarly`) still under way: the race comes once it is over.
    if (this.knockingEarly && next?.epoch === epoch && epoch === this.connectionEpoch && !this.channel) {
      this.raceTimer = setTimeout(() => { this.raceTimer = null; void this.race(epoch, offeredAt); }, RACE_RETRY_MS); return;
    }
    if (!next || next.epoch !== epoch || epoch !== this.connectionEpoch || this.channel || this.dialing || this.stopped || this.leaving
      || this.streamBlocked || this.keyStopped || !this.offerOut) return;
    const relayed = this.relayedTransports;
    const late = Date.now() - offeredAt >= RACE_RELAYED_MS || (this.answeredAt > 0 && Date.now() - this.answeredAt >= RACE_ANSWERED_MS);
    // One that cannot be dialled yet is not given up on: it stays for later in the race, or for when the offer ends.
    const due = next.rest.filter(t => this.canDial(t) && (late || !relayed.includes(t)));
    const left = next.rest.filter(t => t !== "webrtc/1" && !due.includes(t));
    if (!due.length) { this.scheduleRace(epoch, offeredAt); this.raceStandingOffer(); return; }
    this.afterRtc = left.length ? { epoch, rest: left } : undefined;
    traceLink(this.myPubKeyZ32, "race", { transports: due, afterMs: Date.now() - offeredAt });
    this.dialing = this.racing = true;
    let live = false;
    try {
      for (const transport of due) if ((live = await this.dialNative(transport, epoch) === true)) break;
    } finally {
      this.racing = false;
      if (epoch === this.connectionEpoch) { this.dialing = false; this.settleCrossed(); }
    }
    if (live || epoch !== this.connectionEpoch || this.channel || this.stopped) return;
    // (Read again: the dials took time.)
    if ((this.dataLink.state as DataLinkState) !== "idle") { this.scheduleRace(epoch, offeredAt); this.raceStandingOffer(); return; }
    // The offer ended while these were dialled: on to what is left, or the attempt is over.
    const rest = this.afterRtc;
    this.afterRtc = undefined;
    if (rest && !this.streamBlocked) { void this.dialAfterRtc(rest); return; }
    this.attemptEnded();
    this.rejectWaiters(new GhostlyHttpError("unreachable", "Could not connect to the peer"));
  }

  /**
   * This side does not dial on its own: the contact's app does (the lower key), and none of what makes this side dial
   * anyway holds (a first pairing's role, a restart, WebRTC set aside). Its own dial, chosen by hand, is not retried.
   */
  private awaitsContactDial(): boolean {
    const pairing = this.firstPairing();
    const role = pairing ? this.options.pairingProgress?.role : undefined;
    return !role && this.myPubKeyZ32 > this.options.params.peerPubKeyZ32 && !this.resuming && !this.resumeKnockMissed && !this.dialsPastRtc();
  }

  /** A transport of the attempt under way did not connect. */
  private attemptFailed(transport: PairedTransport, error: string): void {
    if (this.isDataLinkOpen) return;
    const attempt = this.attempt ??= { side: "dialled", failed: [] };
    attempt.failed = [...attempt.failed.filter(f => f.transport !== transport), { transport, error }];
  }

  /** The attempt under way ended without going live: kept as the last one, and told. `reason`: why, when nothing was tried. */
  private attemptEnded(reason?: string): void {
    const attempt = this.attempt;
    this.attempt = null;
    if (!attempt || this.isDataLinkOpen || this.stopped || (!attempt.failed.length && !reason)) return;
    this.lastAttempt = { at: Date.now(), side: attempt.side, failed: attempt.failed, ...(!attempt.failed.length && reason ? { reason } : {}),
      ...(attempt.side === "dialled" && !this.awaitsContactDial() ? { retryAt: Math.max(Date.now(), this.lastAutoConnectAt + this.dialWait()) } : {}) };
    traceLink(this.myPubKeyZ32, "attempt-ended", { side: attempt.side, failed: attempt.failed.map(f => f.transport), reason: this.lastAttempt.reason });
    this.options.events?.onLiveAttempt?.(this.lastAttempt);
  }

  /** The last attempt to go live that did not (WISP 100, "Why a chat is not live"); none while live. */
  get liveAttempt(): LiveAttempt | undefined { return this.isDataLinkOpen ? undefined : this.lastAttempt; }
  /** Automatic dials since the link was last live or its wait started over (`wake`), the one under way included. */
  get dialAttempts(): number { return this.autoConnectFailures; }
  /**
   * Which side dials this chat to go live: the lower rendezvous key, or the joiner of a first pairing (WISP 100). The
   * other side answers, so what it can tell of a failed attempt is only what reached it.
   */
  get dialer(): "you" | "contact" {
    const pairing = !!this.tracker && !this.tracker.done && this.tracker.progress.stage !== "on-dht";
    const role = pairing ? this.options.pairingProgress?.role : undefined;
    return role === "joiner" || (role !== "inviter" && this.myPubKeyZ32 < this.options.params.peerPubKeyZ32) ? "you" : "contact";
  }

  /**
   * Chat goes over the data link when it is up, through Pkarr otherwise. A `preview` (WISP 401 § Link previews) goes
   * only with a paired message on the live session, and only while the frame stays within what a session takes;
   * the DHT has no room for one, and the text goes without it. A `reply` (WISP 401 § Replies) goes whole on the
   * session; on the DHT only its id does, which the contact looks up in its own history. `forwarded`: the hop count
   * of a forwarded message (WISP 401 § Forwards), on both paths (the DHT drops it when the packet has no room). `card`:
   * a status card (WISP 405 · Status Cards), on the live session only; on the DHT the text, its fallback, goes alone.
   */
  async sendMessage(text: string, timestamp = Date.now(), stableId?: string, preview?: LinkPreview, reply?: WireReply, forwarded?: number, card?: StatusCard): Promise<string | null> {
    const trimmed = text.trim();
    if (!trimmed) return null;
    if (this.textDelivery === "dht" && this.dht) return forwarded ? this.dht.send(trimmed, timestamp, stableId ?? toBase64Url(randomBytes(16)), reply?.i, undefined, forwarded)
      : this.dht.send(trimmed, timestamp, stableId ?? toBase64Url(randomBytes(16)), reply?.i);
    if (this.options.params.profile && !this.isDataLinkOpen) return "Confirm the peer and connect before sending. This chat never falls back to DHT messages.";
    if (this.options.params.profile && this.channel) {
      if (utf8Encode(trimmed).length > LIMITS.maxChatMessageBytes) return "Message exceeds 16 KiB";
      if (this.pairedPending.size >= 128) this.pairedPending.delete(this.pairedPending.keys().next().value!);
      const id = stableId ?? toBase64Url(randomBytes(16));
      if (!/^[A-Za-z0-9_-]{22}$/.test(id)) return "Invalid message ID";
      // Past the contact's frame limit its session would end on it, and again on each retry.
      const frame = pairedMessageFrame(id, timestamp, trimmed, preview, reply, forwarded, card);
      if (frame.length > SESSION_FRAME_MAX) return PAIRED_FRAME_TOO_LARGE;
      if (!this.paceRoom()) return MESSAGE_PACED;
      this.pairedPending.set(id, timestamp);
      try { this.channel.send(frame); this.messagesSent.took(id); this.pingAfterText(this.channel); return null; }
      catch { this.pairedPending.delete(id); return "The connection closed before sending. Reconnect and retry."; }
    }
    if (this.channel && trimmed.length <= LIMITS.maxChatMessageBytes / 4) {
      try {
        this.channel.send(encodeControl({ t: "m", ts: timestamp, m: trimmed }));
        return null;
      } catch {
        // fall through to Pkarr
      }
    }
    if (this.options.params.profile) return "Message could not be sent over the negotiated data link.";
    return this.session.sendMessage(trimmed, timestamp);
  }

  /**
   * Says a file's offer on the DHT floor while the chat is not live (WISP 403 § Files), so the contact's chat shows its
   * bubble in its place; the bytes go once live. An error when it cannot go on the floor now: it waits for live then.
   */
  async announceFile(file: DhtFileOffer, timestamp: number, reply?: WireReply, forwarded?: number): Promise<string | null> {
    const error = this.fileAnnounceError(file, timestamp, reply, forwarded);
    return error ?? this.dht!.announceFile(file, timestamp, reply?.i, forwarded);
  }
  /** Why a file's offer cannot go on the DHT floor now (`announceFile`), or null when it can. */
  fileAnnounceError(file: DhtFileOffer, timestamp: number, reply?: WireReply, forwarded?: number): string | null {
    if (!this.options.params.profile || this.textDelivery !== "dht" || !this.dht) return "Files go when you are live";
    if (this.dht.view.inviteTaken) return INVITE_TAKEN;
    return this.dht.fileError(file, timestamp, reply?.i, forwarded);
  }
  /** What awaits its receipt on the DHT floor now, if anything does. */
  get dhtPendingId(): string | undefined { return this.dht?.pendingId; }
  /** The last DHT send of this text went nowhere: no relay holds it, and it is off the floor (`DhtDelivery.wentNowhereFor`). */
  dhtWentNowhere(id: string): boolean { return !!this.dht?.wentNowhereFor(id); }
  /** What went on the DHT floor under this id needs no more retries there (it went live, or was withdrawn). */
  async settleDht(id: string): Promise<void> { await this.dht?.acknowledge(id); }
  /** Whether the DHT floor holds this text of mine, or an edit of it, awaiting its receipt or not (`DhtDelivery.holds`). */
  dhtHolds(wireId: string): boolean { return !!this.dht?.holds(wireId); }
  /** A text of mine deleted here leaves the DHT floor, an edit of it waiting there too (`DhtDelivery.withdraw`). */
  async withdrawDht(wireId: string): Promise<void> { await this.dht?.withdraw(wireId); }

  /** Publishes a `_call` signal; a connected peer also gets it right away over the data link. */
  async setCallSignal(signal: string | null): Promise<void> {
    if (this.options.params.profile) {
      // Kept until cleared, so what the session could not carry goes on the next one while still fresh.
      const frame = this.pairedCalls.set(signal);
      this.leaveHangUp();
      if (!frame) return;
      if (!this.supportsCalls || !this.channel) throw new Error(this.callsUnavailable ?? "Calls need a live connection");
      this.channel.send(JSON.stringify(frame));
      return;
    }
    if (signal && this.channel) {
      try {
        this.channel.send(encodeControl({ t: "call", s: signal }));
      } catch {
        // Pkarr still carries it
      }
    }
    await this.session.setCallSignal(signal);
  }

  /**
   * Hands the transport the hang-up of the call this side is on (`PairedCalls.parting`), for it to send as the app
   * exits should the page be gone by then: a logout or a shutdown ends the Desktop's WebView with the app, and its
   * goodbye (`depart`) never ran, the contact's call stalling until its media gave up 16 s later. Taken back once no
   * call of ours is on, and from a session no longer the chat's.
   */
  private leaveHangUp(): void {
    const channel = this.supportsCalls && this.paired?.state.status === "ready" ? this.channel : null;
    const frame = channel ? this.pairedCalls.parting() : null;
    if (this.partingOn && this.partingOn !== channel) this.partingOn.parting?.(null);
    this.partingOn = channel?.parting ? channel : null;
    this.partingOn?.parting?.(frame ? JSON.stringify(frame) : null);
  }

  /** Issues an HTTP request to a service the peer advertises. */
  async request(serviceId: string, request: ClientRequest): Promise<ClientResponse> {
    if (this.options.params.profile) {
      await this.open();
      if (!this.supportsServices) throw new GhostlyHttpError("unavailable", this.isDataLinkOpen
        ? "Your contact's app cannot share services in this chat, or needs an updated Ghostly" : "Shared services need a live connection");
      if (!this.pairedHttp) throw new GhostlyHttpError("closed", "Data link is closed");
      return this.pairedHttp.client.request(serviceId, request);
    }
    this.requireLegacyCapabilities();
    await this.connect();
    if (!this.httpClient) throw new GhostlyHttpError("closed", "Data link is closed");
    return this.httpClient.request(serviceId, request);
  }

  /** Payments only travel over the data link: tokens and invoices do not fit in Pkarr, and should not sit there. */
  async sendPaymentRequest(request: PaymentRequest): Promise<void> {
    await this.requirePaymentSupport();
    if (!this.channel) throw new Error("Data link is closed");
    this.channel.send(
      encodeControl({
        t: "pay-req",
        id: request.id,
        ts: request.timestamp,
        v: request.amount.value,
        u: request.amount.asset,
        memo: request.memo,
        e: request.endpoints,
        a: request.ask,
        n: request.network,
      }),
    );
  }

  /** Asks the contact for a way to pay it (an address, an invoice): its app answers with a request. */
  async sendPaymentAsk(ask: PaymentAsk): Promise<void> {
    await this.requirePaymentSupport();
    if (!this.options.params.profile) throw new Error("Paying without a request needs a paired chat");
    if (!this.channel) throw new Error("Data link is closed");
    this.channel.send(encodeControl({ t: "pay-ask", id: ask.id, ts: ask.timestamp, v: ask.amount.value, u: ask.amount.asset, m: ask.method, memo: ask.memo, n: ask.network }));
  }

  async sendPayment(payment: Payment): Promise<void> {
    await this.requirePaymentSupport();
    if (!this.channel) throw new GhostlyHttpError("closed", "Data link is closed");
    this.channel.send(
      encodeControl({
        t: "pay",
        id: payment.id,
        ts: payment.timestamp,
        rid: payment.requestId,
        v: payment.amount.value,
        u: payment.amount.asset,
        memo: payment.memo,
        e: payment.endpoint,
      }),
    );
  }

  sendPaymentResult(result: PaymentResult): void {
    if (this.options.params.profile && !this.supportsPayments) return;
    try {
      this.channel?.send(encodeControl({ t: "pay-res", id: result.id, ok: result.ok, v: result.credited, err: result.error, ...(result.closed ? { c: true as const } : {}) }));
    } catch {
      // the peer learns on reconnect that nothing came back
    }
  }

  /** Sends a file over the data link, opening it first if needed. Files never travel through Pkarr. */
  async sendFile(file: FileInfo, source: AsyncIterable<Uint8Array>): Promise<void> {
    await this.open();
    if (this.options.params.profile) {
      if (!this.supportsFiles || !this.pairedFiles) throw new Error("This contact does not support files. Both peers need an updated Ghostly.");
      return this.pairedFiles.send(file, source);
    }
    if (!this.files) throw new GhostlyHttpError("closed", "Data link is closed");
    await this.files.send(file, source);
  }

  /** Call after the set of shared services changed. */
  async refreshServices(): Promise<void> {
    if (this.options.params.profile) { this.sendPairedServices(); return; }
    if (this.channel) {
      try {
        this.channel.send(encodeControl({ t: "svc", svc: servicesToWire(this.options.getServices() ?? []) }));
      } catch {
        // channel closing
      }
    }
    await this.session.refreshAdvertisement();
  }

  /**
   * Only the lower key offers, so two peers coming online together do not collide. A first pairing is
   * the exception: the joiner offers, whatever its key, in the very packet that says it is here (one hop
   * less than presence, then the inviter's offer), and the inviter waits for that offer. An inviter that
   * sees the joiner but no offer for `INVITER_DIAL_GRACE_MS` (an app from before this rule) offers itself,
   * and dials at once when no offer can come (`nothingToAwait`); the lower-key rule settles any collision, on both sides.
   */
  private maybeAutoConnect(presence: PeerPresence): void {
    // Stopping (its loops end after an await): a poll finishing meanwhile must not dial again.
    if (this.stopped || this.leaving || this.yielding || this.streamBlocked || this.keyStopped || !this.options.autoConnect || !presence.online || this.channel || this.dialing || this.dataLink.state !== "idle") return;
    // The invite was taken, before or after a look-up pinned the inviter: its inviter answers nobody here, and neither a
    // dial nor a fast look for its offer is worth the relays' budget at each of its heartbeats (bug hunts 1014-1317,
    // 1017-0534). The mailbox's slow read still hears it if it was not so (`untaken`), and dials go again then.
    if (this.takenFromUs) return;
    // On the DHT the chat is usable: layer 1 is retried at the background pace (WISP 100), not the pairing's.
    // A pin over the DHT alone changes nothing here: the joiner still knocks and the inviter still answers.
    // Back after a restart on a native transport whose endpoint is still starting: it is knocked on once it has, and a
    // WebRTC offer meanwhile would hold the data link for as long as the contact takes to read it. A knock holds none.
    if (this.resumeWaits()) {
      this.knockWhileResuming(); return;
    }
    // The contact said it was going: its old packet says nothing about whether it is back. Its next one does.
    if (this.departed) {
      if (presence.lastPacketAt === this.departed.packet && Date.now() < this.departed.until) return;
      this.departed = null;
    }
    // The contact let its listener go: its old packet describes a listener that is closing.
    if (this.yielded) {
      if (presence.lastPacketAt === this.yielded.packet && Date.now() < this.yielded.until) return;
      this.yielded = null;
    }
    const pairing = !!this.tracker && !this.tracker.done && this.tracker.progress.stage !== "on-dht";
    const role = pairing ? this.options.pairingProgress?.role : undefined;
    if (role === "inviter") {
      this.peerSeenAt ||= Date.now();
      if (Date.now() - this.peerSeenAt < INVITER_DIAL_GRACE_MS && !this.nothingToAwait()) { this.session.expectPeer(); return; }
    } else if (this.awaitsContactDial()) {
      // Back after a restart (`resume`), this side dials once whatever its key: the contact may still hold the old
      // session, and would not dial. A WebRTC offer from it reaches that session as "the contact lost the connection"
      // (`DataLink.handleSignal`), and two offers crossing are settled by key there.
      // The other side dials as soon as it sees me. A packet of its that is new to me and fresh says it just
      // (re)appeared, so its offer is a poll away; an old one (a contact online for a while, as when this app
      // starts) says nothing is coming now, and looking fast for it would only spend the relays' budget.
      // A contact that has nothing to dial here (`nothingToDialEitherWay`) sends no offer either.
      const fresh = Date.now() - presenceSeenAt(presence) < EXPECT_PEER_MS;
      if (fresh && presence.lastPacketAt !== this.offerAwaitedFor && !this.nothingToDialEitherWay()) {
        this.offerAwaitedFor = presence.lastPacketAt; this.session.expectPeer();
      }
      return;
    }
    const wait = this.dialWait(), now = this.dialClock();
    if (now - this.lastAutoConnectAt < wait) {
      // Once per wait: the Desktop writes each line to its log, and a look every few seconds only changed `left`.
      const backoff = `${this.lastAutoConnectAt}:${this.autoConnectFailures}`;
      if (backoff !== this.backoffTraced) {
        this.backoffTraced = backoff;
        traceLink(this.myPubKeyZ32, "dial-backoff", { failures: this.autoConnectFailures, left: wait - (now - this.lastAutoConnectAt) });
      }
      // The contact waits for this side's dial (the higher key, not lost from a live session, where it may come back and
      // offer): a read before the wait is over can only end here again. The look at its end is armed (`lookAtRetry`),
      // and the chat reads at its own pace until then, not every 0.7 s for the rest of an app start's window (45 reads).
      // A paired chat only: a group's link (`packetTransports`) keeps its fast looks for the member's `_tr` and offers,
      // which its own restart and native fallback rely on (WISP 902 § Transports).
      if (!pairing && !this.options.packetTransports && this.myPubKeyZ32 < this.options.params.peerPubKeyZ32 && Date.now() >= this.lostUntil) this.session.calm();
      this.lookAtRetry();
      return;
    }
    traceLink(this.myPubKeyZ32, "dial", { failures: this.autoConnectFailures });
    this.autoDial();
  }

  /**
   * An automatic dial. One with nothing to try (`anythingToDial`) still says why (`liveAttempt`) and keeps the pace, but
   * is no failed attempt: the wait between attempts does not grow, and a first pairing does not turn `on-dht` for it.
   * Two Linux Desktops pairing over a slow DHT, neither having read the other's record yet, counted three such dials in
   * 12 s: the pairing turned `on-dht` and the next dial waited 160 s, though nothing had been tried.
   */
  private autoDial(): void {
    const tries = this.anythingToDial(), started = Date.now();
    const instantMs = !tries ? 0 : this.resumeDial ? INSTANT_FAIL_MS : this.backDial ? BACK_INSTANT_FAIL_MS : 0;
    if (tries) this.resumeDial = this.backDial = false;
    this.instantRetry = false;
    this.lastAutoConnectAt = started;
    if (tries) this.autoConnectFailures++;
    void this.dial().catch(error => {
      // A restart's, or a contact back's, first dial that failed at once (`INSTANT_FAIL_MS`, `BACK_INSTANT_FAIL_MS`):
      // once more soon, and it does not count.
      if (Date.now() - started < instantMs && this.lastAutoConnectAt === started && this.autoConnectFailures > 0) {
        this.autoConnectFailures--;
        this.instantRetry = true;
        traceLink(this.myPubKeyZ32, "dial-instant-fail", { ms: Date.now() - started });
      } else if (tries) this.tracker?.failed("transport", true);
      this.dialFailed(error instanceof Error ? error.message : String(error));
      this.lookAtRetry();
    });
  }

  /**
   * The contact answered this side's offer again, and the data link gave the attempt up (`DataLink.onAnswerReplaced`):
   * the contact is there, so this side dials again now. Its packet with that answer often has no room for its presence,
   * and waiting for a packet that says it is online left the edge to the next look at the background pace (60 s, CLI
   * bug hunt 2026-09-30).
   */
  private redial(): void {
    if (this.stopped || this.leaving || this.streamBlocked || this.keyStopped || !this.options.autoConnect || this.channel || this.dialing || this.dataLink.state !== "idle") return;
    traceLink(this.myPubKeyZ32, "dial", { failures: this.autoConnectFailures, again: true });
    this.autoDial();
  }

  /** WebRTC here refused a run of answers to this side's offers (`ANSWERS_REFUSED_PAUSES`): the next offer goes after a short pause. */
  private answersRefused(): void {
    if (this.refusedPause || this.stopped) return;
    // Past them, the owner hears it: a group's edge goes on over a native transport for the run (node.ts `edgeWithoutRtc`).
    if (this.refusedPauses >= ANSWERS_REFUSED_PAUSES) { traceLink(this.myPubKeyZ32, "answers-refused-out", {}); this.options.events?.onAnswersRefused?.(); return; }
    const ms = ANSWERS_REFUSED_PAUSE_MS * 2 ** this.refusedPauses++;
    traceLink(this.myPubKeyZ32, "answers-refused-pause", { pause: this.refusedPauses, ms });
    this.refusedPause = setTimeout(() => { this.refusedPause = null; this.redial(); }, ms);
  }

  /**
   * A failed dial waits `dialWait` before the next, and only a look at the contact's record dials: the next one came at
   * the link's own pace (30 s in the background), which knows nothing of the backoff. A member let in to a group
   * reached one of its members 72 s after its welcome, 40 s of backoff and 32 s more for its next look (meshSignals on
   * CI, 2026-10-06). One look goes when the backoff ends (`liveAttempt.retryAt`), and its read decides, as any look's
   * does. A dial or a reset of the backoff since makes it moot: what comes next arms its own.
   */
  private lookAtRetry(): void {
    if (this.retryLook) clearTimeout(this.retryLook);
    this.retryLook = null;
    const from = this.lastAutoConnectAt;
    if (!from || this.stopped || this.leaving || this.streamBlocked || this.keyStopped || !this.options.autoConnect) return;
    // Nothing to dial: the look would only read the contact's key again (`nothingToDialEitherWay`).
    if (this.nothingToDialEitherWay()) return;
    this.retryLook = setTimeout(() => {
      this.retryLook = null;
      if (this.lastAutoConnectAt !== from || this.stopped || this.leaving || this.yielding || this.streamBlocked || this.keyStopped || this.channel || this.dialing || this.dataLink.state !== "idle") return;
      traceLink(this.myPubKeyZ32, "retry-look", { failures: this.autoConnectFailures });
      this.session.lookNow();
    }, Math.max(0, from + this.dialWait() - Date.now()));
  }

  /**
   * A packet of this link reached the relays after a dial whose offer never did (the relays failed, or their budget held
   * it, for the whole attempt): the contact saw nothing of that dial, so it is no reason to wait, and the next goes now.
   * Without this a dial made during an outage set the wait, three minutes once it had grown, from when the relays
   * answered again.
   */
  private dialSeenNow(): void {
    if (!this.dialUnseen) return;
    this.dialUnseen = false;
    if (this.channel || this.dialing || this.dataLink.state !== "idle") return;
    traceLink(this.myPubKeyZ32, "dial-unseen", { failures: this.autoConnectFailures });
    this.lastAutoConnectAt = 0;
    this.maybeAutoConnect(this.presence);
  }

  /**
   * Still a first pairing, for its dials (`dialWait`, `awaitsContactDial`): not live yet (nor stopped for good), and
   * not on the DHT, or on it only because a native stream dial failed, within `FIRST_PAIRING_PACE_MS`. That dial was
   * the first contact between two apps that just read each other's records, and one that aborts in milliseconds (a
   * hole punch on a lossy network) dropped the pairing to a saved contact's pace, the lower key alone dialling 20 s,
   * 40 s, 80 s later: two first dials failing went live after 40 s, and not in 180 s at 15% loss (agents#1657). A
   * WebRTC offer that connected nothing keeps the saved contact's pace: the other side answers each one, and offers at
   * a pairing's pace kept it answering, never shown on the DHT.
   */
  private firstPairing(): boolean {
    const progress = this.tracker && !this.tracker.done ? this.tracker.progress : undefined;
    if (!progress) return false;
    if (progress.stage !== "on-dht") return true;
    if (progress.retryable === false || Date.now() - progress.startedAt > FIRST_PAIRING_PACE_MS) return false;
    return !!(this.attempt ?? this.lastAttempt)?.failed.some(f => f.transport !== "webrtc/1");
  }

  /**
   * Now, for the waits between automatic dials. A device clock set back (an NTP step, automatic date and time turned on
   * after the panel's clock hint) moves the last dials back with it: a wait is a span of time, and a 1 h step held the
   * next dial for the hour, the chat on the DHT all along. The step is read against the monotonic clock: the looks that
   * read it are up to minutes apart, and the time between them is no step. Under a second is the two clocks' drift.
   */
  private dialClock(): number {
    const now = Date.now(), mono = performance.now();
    const step = this.dialClockAt + (mono - this.dialClockMono) - now;
    if (step >= 1_000) {
      if (this.lastAutoConnectAt) this.lastAutoConnectAt = Math.min(this.lastAutoConnectAt - step, now);
      this.lastNewsDialAt = Math.min(this.lastNewsDialAt - step, now);
    }
    this.dialClockAt = now;
    this.dialClockMono = mono;
    return now;
  }

  /** How long after the last automatic dial the next one may go. A first pairing tries again sooner: the contact just read the invite and is waiting. */
  private dialWait(): number {
    if (this.instantRetry) return INSTANT_FAIL_RETRY_MS;
    const pairing = this.firstPairing();
    return pairing ? Math.min(PAIRING_RETRY_MS * 2 ** this.autoConnectFailures, PAIRING_MAX_RETRY_MS)
      : Math.min(AUTO_CONNECT_RETRY_MS * 2 ** this.autoConnectFailures, AUTO_CONNECT_MAX_RETRY_MS);
  }

  /** The name this side shows, told to a paired peer directly. */
  setNick(nick: string | undefined): void {
    this.options.nick = nick || undefined;
    this.session.setNick(nick);
    this.sendPairedNick();
  }

  /** The picture this side shows, told to a paired peer directly. Legacy chats have no room for it. */
  setAvatar(avatar: string | undefined): void {
    this.options.avatar = avatar || undefined;
    this.sendPairedAvatar();
  }

  /** Older apps drop this frame (it carries no id). An empty `a` says the picture was removed. */
  private sendPairedAvatar(): void {
    if (!this.options.params.profile || !this.channel || !this.isDataLinkOpen) return;
    try { this.channel.send(JSON.stringify({ t: "paired-avatar", a: this.options.avatar ?? "" })); } catch { /* sent again on the next session */ }
  }

  /** An empty `n` says there is no name to show (none set, removed, or not shared). */
  private sendPairedNick(): void {
    if (!this.options.params.profile || !this.channel || !this.isDataLinkOpen) return;
    try { this.channel.send(JSON.stringify({ t: "paired-nick", n: this.options.nick ?? "" })); } catch { /* sent again on the next session */ }
  }

  private mergePresence(presence: PeerPresence): PeerPresence {
    if (!this.channel) return presence;
    return { ...presence, online: true, nick: this.peerNickOverride ?? presence.nick,
      services: this.peerServicesOverride ?? presence.services };
  }

  get peerProofAdapters(): ProofAdapter[] { return this.options.events?.onPeerProof && this.isDataLinkOpen ? this.paired?.peerProofAdapters ?? [] : []; }
  get peerProofSupport(): boolean { return !!this.options.events?.onPeerProof && !!this.paired?.peerProofSupport && this.isDataLinkOpen; }

  async peerProofScope(): Promise<ProofScope> {
    const credentials = this.options.pairing?.credentials;
    if (!credentials?.peerKey || !this.paired || !this.peerProofSupport) throw new Error("Connect to a confirmed peer supporting optional proofs first");
    const paired = this.paired;
    const context = await proofHash(JSON.stringify(["ghostly-conversation", 1, [this.myPubKeyZ32, this.options.params.peerPubKeyZ32].sort()]));
    if (this.paired !== paired || !this.peerProofSupport) throw new Error("Connection changed");
    return { subject: credentials.signer ? toZ32(credentials.signer.publicKey) : identityFromSeedB64(credentials.seedB64).pubKeyZ32, audience: credentials.peerKey, context, session: paired.proofSession };
  }

  get proofSession(): string | undefined { return this.peerProofSupport ? this.paired?.proofSession : undefined; }
  /**
   * The transcript hash of the session that is open and ready (WISP 401), lower-case hex, whatever proofs it offers:
   * what a device's enrollment (WISP 06) signs and derives its digits from. Undefined while no session is ready.
   */
  get sessionTranscriptHash(): string | undefined { return this.paired?.state.status === "ready" ? this.paired.proofSession || undefined : undefined; }

  /** Identity proofs can be exchanged now: both offers carry `identity-proof/1` and the channel is open. */
  get identitySupport(): boolean { return !!this.options.events?.onIdentityProof && !!this.paired?.identitySupport && this.isDataLinkOpen; }

  /** This side's view of the authenticated channel, for identity presentations. */
  identityScope(): IdentityScope {
    const credentials = this.options.pairing?.credentials;
    if (!credentials?.peerKey || !this.paired || !this.identitySupport) throw new Error("Connect to this contact first");
    const conversation = [this.myPubKeyZ32, this.options.params.peerPubKeyZ32].sort();
    const context = Array.from(sha256(utf8Encode(JSON.stringify(["ghostly-conversation", 1, conversation]))), b => b.toString(16).padStart(2, "0")).join("");
    return { subject: credentials.signer ? toZ32(credentials.signer.publicKey) : identityFromSeedB64(credentials.seedB64).pubKeyZ32, audience: credentials.peerKey, context, session: this.paired.proofSession };
  }

  sendIdentityProof(frame: object): void {
    if (!this.identitySupport || !this.channel) throw new Error("Identity proofs are unavailable on this connection");
    const data = JSON.stringify(frame);
    if (data.length > IDENTITY_MAX_FRAME) throw new Error("Identity proof too large");
    this.channel.send(data);
  }

  sendPeerProof(frame: object): void {
    if (!this.peerProofSupport || !this.channel) throw new Error("Peer proof channel unavailable");
    const data = JSON.stringify(frame);
    if (data.length > 8192) throw new Error("Proof too large");
    this.channel.send(data);
  }

  async confirmPair(code: string): Promise<void> {
    if (this.streamBlocked && this.dht?.comparisonCode) {
      const credentials = this.options.pairing!.credentials;
      if (code !== this.dht.comparisonCode) throw new Error("Compare the current code again.");
      await this.options.pairing!.verifyPeer?.(credentials.peerKey!);
      credentials.verifiedPeerKey = credentials.peerKey; this.emitDeliveryState(); return;
    }
    if (!this.paired) throw new Error("No peer is waiting for confirmation");
    await this.paired.confirm(code);
  }

  get supportsFiles(): boolean { return this.options.params.profile ? this.isDataLinkOpen && !!this.paired?.supports("files/2") : true; }
  /** This device allows the way of paying in this chat. */
  paymentEnabled(method: PaymentMethodName): boolean { return this.options.paymentMethods?.[method] !== false; }
  /** Both sides allow it. A chat from before pairing negotiates nothing: Cashu and Lightning as this device allows. */
  allowsPayment(method: PaymentMethodName): boolean {
    if (!this.paymentEnabled(method)) return false;
    if (!this.options.params.profile) return method === "cashu" || method === "lightning";
    if (!this.isDataLinkOpen || this.paired?.state.status !== "ready") return false;
    // The contact's latest word in this session wins over its handshake offer.
    return this.peerPaymentMethods ? this.peerPaymentMethods.has(method) : this.paired.peerAllowsPayment(method);
  }
  get supportsUsdtPayments(): boolean { return this.allowsPayment("usdt"); }
  get supportsArkPayments(): boolean { return this.allowsPayment("arkade"); }
  get supportsBarkPayments(): boolean { return this.allowsPayment("bark"); }
  /** On-chain: only ever through the contact's `paired-payments` list (see PaymentMethodName). */
  get supportsBitcoinPayments(): boolean { return this.allowsPayment("bitcoin"); }
  /** Fedimint: only ever through the contact's `paired-payments` list, like on-chain. */
  get supportsFedimintPayments(): boolean { return this.allowsPayment("fedimint"); }
  /** Spark: like on-chain, only ever through the contact's `paired-payments` list. */
  get supportsSparkPayments(): boolean { return this.allowsPayment("spark"); }
  /** Payment messages flow at all: some way of paying is allowed by both sides. */
  get supportsPayments(): boolean { return PAYMENT_METHODS.some(m => this.allowsPayment(m)); }
  /** The contact accepts held items: its latest word on this session, else its handshake offer. */
  get peerAllowsHold(): boolean {
    if (!this.options.params.profile || !this.paired || this.paired.state.status !== "ready") return false;
    return this.peerHoldOverride ?? this.paired.peerHoldSupport;
  }
  /** Both sides offer `hold/1` on this session. */
  get supportsHold(): boolean { return !!this.options.holdSupport && this.isDataLinkOpen && this.peerAllowsHold; }
  /** The contact's own choice about one way of paying, as it last said on this session or offered in the handshake. */
  peerAllowsPayment(method: PaymentMethodName): boolean {
    if (!this.options.params.profile || !this.paired || this.paired.state.status !== "ready") return false;
    return this.peerPaymentMethods ? this.peerPaymentMethods.has(method) : this.paired.peerAllowsPayment(method);
  }
  /**
   * The contact's choice about a way of paying in this chat, whether or not it has a wallet for it. Its session list
   * leaves out a way it has no wallet of (its networks name none): that one is as its handshake offer said. What is
   * remembered for a later request, which goes when the chat is live: a wallet made meanwhile then counts.
   */
  peerChoosesPayment(method: PaymentMethodName): boolean {
    if (!this.options.params.profile || !this.paired || this.paired.state.status !== "ready") return false;
    if (!this.peerPaymentMethods || this.peerPaymentMethods.has(method)) return this.peerAllowsPayment(method);
    return !!this.peerNetworks && this.peerNetworks[method] === undefined && this.paired.peerAllowsPayment(method);
  }
  /** Takes effect at once; a connected contact is told on the open session, and the next handshake offers it. */
  setHoldSupport(on: boolean, top?: number): void { this.options.holdSupport = on; this.sendHoldState(top); }
  /** Older apps drop this frame (it carries no id) and keep using the handshake offer. */
  private sendHoldState(top?: number): void {
    if (!this.options.params.profile || !this.channel || !this.isDataLinkOpen || this.paired?.state.status !== "ready") return;
    try { this.channel.send(JSON.stringify({ t: "paired-hold", on: !!this.options.holdSupport, ...(top !== undefined ? { top } : {}) })); } catch { /* the next session offers it */ }
  }
  /** Takes effect at once, and a connected contact is told on the open session; the next handshake offers it too. */
  setPaymentMethods(methods: Partial<Record<PaymentMethodName, boolean>>): void { this.options.paymentMethods = { ...methods }; this.sendPaymentMethods(); }
  /** This side's wallets changed (one was created): a connected contact is told at once. */
  setPaymentNetworks(networks: PaymentNetworks): void {
    if (JSON.stringify(networks) === JSON.stringify(this.options.paymentNetworks ?? null)) return;
    this.options.paymentNetworks = networks; this.sendPaymentMethods();
  }
  /**
   * The networks the contact has a wallet on for this way of paying, as it said on this session. Undefined: it did
   * not say (an older app, or before its first word): any network may meet.
   */
  peerPaymentNetworks(method: PaymentMethodName): ("mainnet" | "testnet")[] | undefined { return this.peerNetworks ? this.peerNetworks[method] ?? [] : undefined; }
  /** The whole map as the contact said it: a way of paying it has no wallet of is not in it. Undefined: it did not say. */
  peerWalletNetworks(): PaymentNetworks | undefined { return this.peerNetworks ? { ...this.peerNetworks } : undefined; }
  /** The apps this contact may reach, said on the open session. Older apps drop the frame (no id). */
  private sendPairedServices(): void {
    if (!this.options.params.profile || !this.channel || !this.supportsServices || this.paired?.state.status !== "ready") return;
    try { this.channel.send(JSON.stringify({ t: "paired-services", s: servicesToWire(this.options.getPairedServices?.() ?? []) })); } catch { /* sent again on the next session */ }
  }
  private offeredCapabilities(): SessionCapability[] {
    const offered: SessionCapability[] = [];
    if (this.options.callsSupport) offered.push(CALLS_CAPABILITY);
    if (this.options.servicesSupport) offered.push(SERVICES_CAPABILITY);
    if (this.options.largeFilesSupport) offered.push(FILES_CAPABILITY);
    if (this.options.largeFilesSupport && this.options.binaryFilesSupport && this.channel?.binary) offered.push(FILES_BINARY_CAPABILITY);
    if (this.options.typingSupport) offered.push(TYPING_CAPABILITY);
    if (this.options.statusSupport) offered.push(STATUS_CAPABILITY);
    if (this.options.reactionsSupport) offered.push(REACTIONS_CAPABILITY);
    if (this.options.editSupport) offered.push(EDIT_CAPABILITY);
    if (this.options.wakeSupport) offered.push(WAKE_SESSION_CAPABILITY);
    if (this.options.pinSupport) offered.push(PIN_CAPABILITY);
    if (this.options.statusCardSupport) offered.push(STATUS_CARD_CAPABILITY);
    if (this.options.buttonsSupport) offered.push(BUTTONS_CAPABILITY);
    if (this.options.upgradeSupport) offered.push(UPGRADE_CAPABILITY);
    if (this.options.appsSupport) offered.push(APPS_CAPABILITY);
    if (this.options.appsSupport && this.options.appRangesSupport) offered.push(APP_RANGES_CAPABILITY);
    if (this.options.deviceCapabilities) offered.push(...this.options.deviceCapabilities);
    return offered;
  }
  /** Both ends announced this device capability on the open session (a device link only). */
  supportsDevice(capability: DeviceCapability): boolean {
    return !!this.options.deviceCapabilities?.includes(capability) && this.isDataLinkOpen && this.sessionCapabilities.agreed(capability);
  }
  /** A frame to the person's other device. Only while both ends announced the capability its type travels under; never queued. */
  sendDeviceFrame(frame: DeviceFrame): void {
    const capability = deviceFrameCapability(frame.t);
    if (!capability || !this.supportsDevice(capability) || !this.channel) throw new Error("This device is not connected");
    const data = JSON.stringify(frame);
    if (data.length > LIMITS.maxControlFrameBytes) throw new Error("Device frame too large");
    this.channel.send(data);
  }
  /** Both sides offer `calls/1` on the open session: call signals can flow. Calls need a live session. */
  get supportsCalls(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(CALLS_CAPABILITY); }
  /** Both sides offer `services/1` on the open session: shared web apps can be listed and reached. */
  get supportsServices(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(SERVICES_CAPABILITY); }
  /** Both sides offer `files/3` on the open session: files of any size, offered and resumed. */
  get supportsLargeFiles(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(FILES_CAPABILITY); }
  /** Both sides offer `files/4` beside `files/3` on the open session: a file's bytes go as binary messages. */
  get supportsBinaryFiles(): boolean { return this.supportsLargeFiles && this.sessionCapabilities.agreed(FILES_BINARY_CAPABILITY); }
  /** Both sides offer `typing/1` on the open session: typing can be said and shown. */
  get supportsTyping(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(TYPING_CAPABILITY); }
  /** Both sides offer `react/1` on the open session: reactions can be said and confirmed here. */
  get supportsReactions(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(REACTIONS_CAPABILITY); }
  /**
   * Says a reaction of this side (WISP 401 § Reactions) on the live session, once both sides offer `react/1`. An
   * error when it could not go now: the caller keeps it, and it goes again later (or on the DHT).
   */
  /**
   * This side has reactions the contact has not confirmed (`reactions` in the DHT options): off the live session they
   * ride on the DHT envelopes, and one goes now (WISP 403 § Reactions).
   */
  reactionsPending(): void { if (this.options.params.profile) void this.dht?.announceReactions(); }
  sendReaction(reaction: WireReaction): string | null {
    if (!this.options.params.profile) return "Reactions need a current chat";
    if (!this.channel || !this.isDataLinkOpen) return "Reactions go when you are live";
    if (!this.supportsReactions) return "Your contact's app does not show reactions yet";
    try { this.channel.send(reactionFrame(reaction)); return null; } catch { return "The connection closed before sending"; }
  }
  /** The contact is typing now, as it said on this session. */
  get peerTyping(): boolean { return this.typingReceiver.peerTyping; }
  /** What the contact is doing now (typing, recording, thinking, and a bot's status), or null. */
  get peerTypingActivity(): TypingActivity | null { return this.typingReceiver.peerActivity; }
  /** Both sides offer `status/1` on the open session: presence and a set status can be said and shown. */
  get supportsStatus(): boolean { return !!this.options.params.profile && this.isDataLinkOpen && this.sessionCapabilities.agreed(STATUS_CAPABILITY); }
  /** What the contact says of itself: presence while this session is live and it shares it, a status while it lasts. */
  get peerStatus(): StatusState { return this.statusReceiver.peer; }
  /**
   * This side's presence and status (the whole state: `presence` left out when the person does not share it). Said on
   * the live session once both sides offer `status/1`, at most one frame per few seconds; kept for every next session.
   */
  setStatus(state: StatusState): void {
    this.statusSender.set(state);
    this.flushStatus();
  }
  private flushStatus(): void {
    if (this.statusTimer || !this.channel || !this.supportsStatus) return;
    const next = this.statusSender.take();
    if (!next) return;
    if ("wait" in next) { this.statusTimer = setTimeout(() => { this.statusTimer = null; this.flushStatus(); }, next.wait); return; }
    try { this.channel.send(JSON.stringify(next.frame)); } catch { this.statusSender.reset(); /* the next session says it */ }
  }
  /** The session ended: the contact is not online here any more, and the next session is owed this side's whole state. */
  private endStatusSession(): void {
    if (this.statusTimer) { clearTimeout(this.statusTimer); this.statusTimer = null; }
    this.statusSender.reset();
    this.statusReceiver.endSession();
  }
  /** Both sides offer `wake/1` on the open session: push subscriptions can be shared (WISP 401 § Wake-up push). */
  get supportsWake(): boolean { return !!this.options.params.profile && this.isDataLinkOpen && this.sessionCapabilities.agreed(WAKE_SESSION_CAPABILITY); }
  /**
   * Shares how to wake this side's closed web app (null: stop, forget it) on the live session, once both sides offer
   * `wake/1`. False when it could not go now: the caller shares it again on the next session.
   */
  sendWake(target: WakeTarget | null): boolean {
    if (!this.channel || !this.supportsWake) return false;
    try { this.channel.send(JSON.stringify(wakeFrame(target))); return true; } catch { return false; }
  }
  /**
   * This side's participation key and the pinned contact's, on a paired session that is open and ready: what the asker's
   * proof of a contact request is made for (WISP 8xx § Accept). Undefined otherwise.
   */
  get participationKeys(): { mine: string; peer: string } | undefined {
    const credentials = this.options.pairing?.credentials;
    if (!this.options.params.profile || !credentials?.peerKey || !this.channel || !this.isDataLinkOpen || this.paired?.state.status !== "ready") return undefined;
    return { mine: credentials.signer ? toZ32(credentials.signer.publicKey) : identityFromSeedB64(credentials.seedB64).pubKeyZ32, peer: credentials.peerKey };
  }
  /**
   * Says on the live session that this side asked through the contact's link (WISP 8xx § Accept). No capability: an app
   * that does not know the frame drops it. False when it could not go now: the caller says it again on the next session.
   */
  sendContactAsker(frame: ContactAskerFrame): boolean {
    if (!this.channel || !this.participationKeys) return false;
    try { this.channel.send(JSON.stringify(frame)); return true; } catch { return false; }
  }
  /** Both sides offer `pin/1` on the open session: a pin can be said and confirmed. */
  get supportsPins(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(PIN_CAPABILITY); }
  /**
   * Says this side's pin (WISP 401 § Pinned message) on the live session, once both sides offer `pin/1`. An error when
   * it could not go now: the caller keeps it, and it goes on the next session.
   */
  sendPin(pin: WirePin): string | null {
    if (!this.options.params.profile) return "Pins need a current chat";
    if (!this.channel || !this.isDataLinkOpen) return "A pin goes when you are live";
    if (!this.supportsPins) return "Your contact's app does not show pins yet";
    try { this.channel.send(pinFrame(pin)); return null; } catch { return "The connection closed before sending"; }
  }
  /** Both sides offer `edit/1` on the open session: edits can be said and confirmed. */
  get supportsEdits(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(EDIT_CAPABILITY); }
  /** Both sides offer `status-card/1` on the open session: the contact shows cards and takes a card's edits past 100. */
  get supportsStatusCards(): boolean { return this.isDataLinkOpen && this.sessionCapabilities.agreed(STATUS_CARD_CAPABILITY); }
  /**
   * Says an edit of one of this side's messages (WISP 401 § Edits): on the live session once both sides offer `edit/1`;
   * while not live, on the DHT floor when `dht` says the contact's app takes edits there (WISP 403 § Edits). An error
   * when it could not go now; the caller keeps it and says it again later.
   */
  async sendEdit(edit: WireEdit, { dht = false }: { dht?: boolean } = {}): Promise<string | null> {
    if (!this.options.params.profile) return "Edits need a current chat";
    if (this.channel && this.isDataLinkOpen) {
      if (!this.supportsEdits) return "Your contact's app does not show edits yet";
      // Past a text's edits only an app that shows cards takes one (WISP 405 · Status Cards); an older one would drop it.
      // A removal goes whatever its number: an app that knows removals takes it, an older one shows or drops its fallback.
      if (!edit.rm && !validEditNumber(edit.e) && !(edit.sc && this.supportsStatusCards)) return "Your contact's app takes no more edits of this message";
      // One past what a session takes would end the contact's session, again on every new one.
      if (!pairedEditFits(edit)) return PAIRED_FRAME_TOO_LARGE;
      try { this.channel.send(editFrame(edit)); return null; } catch { return "The connection closed before sending"; }
    }
    // A card's edit waits for the live session: on the floor the card would read as its text until the next one.
    if (edit.sc) return "A card's update goes when you are live";
    // A removal never goes on the floor (WISP 403 § Edits): an older reader would show its fallback as the new text.
    if (edit.rm) return "A removal goes when you are live";
    if (dht && this.dht && this.textDelivery === "dht") return this.dht.send(edit.m, edit.ts, dhtEditId(edit.id, edit.e), undefined, [edit.id, edit.e]);
    return "Edits go when you are live";
  }
  /**
   * Why the DHT floor can never carry this edit, or null (WISP 403 § Edits): it goes there as a text with the edit's
   * element, which must fit the packet once sealed, as a text must (`validateText`). One past the 256 bytes never fits
   * it either, and says so with the same reason. Null off the floor, and for what only makes it wait there (a text
   * awaiting its receipt): that one goes in its turn.
   */
  dhtEditTooBig(edit: WireEdit): string | null {
    if (this.isDataLinkOpen || this.textDelivery !== "dht") return null;
    const error = this.dht!.validate(edit.m, edit.ts, dhtEditId(edit.id, edit.e), undefined, [edit.id, edit.e]);
    return error === DHT_PACKET_BUDGET || error === DHT_TEXT_TOO_LONG ? DHT_PACKET_BUDGET : null;
  }
  /** Confirms an edit of the contact's that waited for its message (`onMessageEdit` returned false). */
  confirmEdit(id: string, e: number): void {
    if (!this.channel || !this.supportsEdits) return;
    try { this.channel.send(editedFrame(id, e)); } catch { /* the contact says it again */ }
  }
  /**
   * This side is typing (true) or stopped (false). Said only on the live session and only when both sides offer
   * `typing/1`; never on the DHT. A `start` goes at most every few seconds (at once when `activity` changes), a
   * `stop` only after a `start`.
   */
  setTyping(typing: boolean, activity?: TypingActivity): void {
    if (!this.options.params.profile) return;
    // Nothing can carry it now (between a switch's two sessions, or before typing/1 is agreed): kept for the next one.
    if (typing && !this.supportsTyping) { this.typingSender.want(activity); return; }
    const frame = typing ? this.typingSender.typing(activity) : this.typingSender.stopped();
    if (!frame || !this.channel || !this.supportsTyping) return;
    try { this.channel.send(JSON.stringify(frame)); } catch { /* the session is going; the contact's timeout ends it */ }
  }
  private resumeTyping(): void {
    const frame = this.typingSender.resume();
    if (!frame || !this.channel) return;
    try { this.channel.send(JSON.stringify(frame)); } catch { /* the session is going; the next one says it again */ }
  }
  /** Both sides offer `apps/1` on the open session: mini-apps can talk (WISP 1200 § In a chat). */
  get supportsApps(): boolean { return !!this.options.params.profile && this.isDataLinkOpen && this.sessionCapabilities.agreed(APPS_CAPABILITY); }
  /** The apps the contact has open on this session (chat app id to version). */
  get peerApps(): ReadonlyMap<string, string> { return this.apps.peerOpen; }
  /**
   * This side opened an app in this chat (or updated it): `open` goes now when both sides offer `apps/1` on the live
   * session, and again on every session that comes back while the app stays open. Never on the DHT.
   */
  openApp(app: string, version: string): void {
    const frame = JSON.stringify(appOpenFrame(app, version));
    this.apps.open.set(app, version);
    if (this.supportsApps && this.channel) try { this.channel.send(frame); } catch { /* said again on the next session */ }
  }
  /** This side closed an app in this chat: `close` goes now when it can; nothing is said later. */
  closeApp(app: string): void {
    const frame = JSON.stringify(appCloseFrame(app));
    if (!this.apps.open.delete(app)) return;
    // Its page is gone, so nothing reads for the contact any more: the places it held free now.
    this.appRanges.closeApp(app, "offline", true);
    if (this.supportsApps && this.channel) try { this.channel.send(frame); } catch { /* the session is going: the contact hears it ended */ }
  }
  /**
   * One data frame of an app open on both sides, on the live session only. An error when it did not go: nothing is
   * kept to send later. While the channel already holds a quarter of what it may queue (its send budget, or the high
   * water mark of a WebRTC channel), the frame is refused with `too-fast`, so the chat's messages and pings never wait
   * behind an app's data on a link slower than it sends (WISP 1200 § In a chat). While a file goes, that quarter sits
   * above what files may hold (`filesWritable`): files keep the channel at their own line for the whole transfer. While
   * the file waits for room, the app gets no further than `APP_AHEAD_OF_FILES` ahead of it, so it cannot refill the
   * channel each time it drains to files' line and keep the file from moving. With a contact that answers pings, it is
   * also refused while `APP_IN_FLIGHT` of the apps' data has not been answered for: what the transport holds in flight
   * under the channel counts too.
   */
  sendAppData(app: string, data: unknown): AppSendError | null {
    if (!this.apps.open.has(app)) return "not-open";
    if (appDataBytes(data) > APP_DATA_MAX_BYTES) return "too-large";
    if (!this.channel || !this.isDataLinkOpen) return "offline";
    if (!this.supportsApps) return "peer-closed";
    const use = this.filesUse?.channel === this.channel ? this.filesUse : null;
    const files = use && (use.waiting > 0 || Date.now() - use.at < FILES_IN_USE_MS) ? use : null;
    if (use && !files) use.appAhead = 0;
    if (this.channel.bufferedAmount >= (files ? filesCap(this.channel) : 0) + (this.channel.sendBudget ?? LIMITS.sendHighWaterMark) / 4) return "too-fast";
    if (files && files.waiting > 0 && files.appAhead >= APP_AHEAD_OF_FILES) return "too-fast";
    if (this.peerAnswersPings && this.appUnanswered() >= APP_IN_FLIGHT) return "too-fast";
    const refused = this.apps.canSend(app, data);
    if (refused) return refused;
    const frame = JSON.stringify(appDataFrame(app, data));
    try { this.channel.send(frame); } catch { return "offline"; }
    if (files) files.appAhead = Math.min(files.appAhead + frame.length, APP_AHEAD_OF_FILES + APP_DATA_MAX_BYTES);
    if (this.peerAnswersPings) {
      this.appUnmarked += frame.length;
      // One ping a round trip for small frames (a Chess move), one every quarter of the window for a stream.
      if (this.appInFlight.length === 0 || this.appUnmarked >= APP_IN_FLIGHT / 4) this.markAppData(this.channel);
    }
    return null;
  }
  /** Apps' data sent on this session that the contact has not answered for yet (`APP_IN_FLIGHT`). */
  private appUnanswered(): number {
    return this.appInFlight.reduce((sum, mark) => sum + mark.bytes, this.appUnmarked);
  }
  /** A ping after the apps' data sent since the last one: its pong says the contact handled it. */
  private markAppData(channel: FrameChannel): void {
    try { this.sendPing(channel, false); } catch { return; /* the session is going: a new one starts from nothing */ }
    this.appInFlight.push({ ping: this.pingsSent, bytes: this.appUnmarked });
    this.appUnmarked = 0;
  }
  /** Both sides offer `app-ranges/1` (and `apps/1`) on the open session: an app's files can be read from the other side. */
  get supportsAppRanges(): boolean { return this.supportsApps && this.sessionCapabilities.agreed(APP_RANGES_CAPABILITY); }
  /** Why the read lane cannot be used for `app` now, or null when it can: open on both sides, on a live session that has it. */
  private appRangesRefusal(app: string): "not-open" | "offline" | "peer-closed" | null {
    if (!this.apps.open.has(app)) return "not-open";
    if (!this.channel || !this.isDataLinkOpen) return "offline";
    return this.supportsAppRanges && this.apps.peerOpen.has(app) ? null : "peer-closed";
  }
  /**
   * Lets the contact's `app` read `file` (what this side's app calls it) for as long as both have the app open, across
   * a session change the apps are held across: the serve id to tell it, or why not.
   */
  serveAppFile(app: string, file: string): { serve: string } | { error: "not-open" | "offline" | "peer-closed" } {
    const error = this.appRangesRefusal(app);
    return error ? { error } : { serve: this.appRanges.serve(app, file) };
  }
  /** Ends a serve; false when it was not served (any more). */
  unserveAppFile(serve: string): boolean { return this.appRanges.unserve(serve); }
  /** The serve ids `app` has given out and not ended. */
  appServes(app: string): string[] { return this.appRanges.servesOf(app); }
  /**
   * Reads `length` bytes at `offset` of what the contact's `app` serves as `serve`: the bytes (fewer at the end of the
   * file) and the file's size. Rejects with an `Error` whose message is an `AppRangeReadError` or `not-open`.
   */
  readAppRange(app: string, serve: string, offset: number, length: number): Promise<{ bytes: Uint8Array; size: number }> {
    const error = this.appRangesRefusal(app);
    return error ? Promise.reject(new Error(error)) : this.appRanges.read(app, serve, offset, length);
  }
  /**
   * The bytes `task` asked for (fewer at the end of the file, none past it) and the file's size: sent in chunks as the
   * channel has room, sharing files' line (`filesWritable`), as binary messages where `files/4` is agreed, then
   * `ar-end`. Stops when the task is no longer live or the session changes.
   */
  async sendAppRange(task: AppRangeTask, bytes: Uint8Array, size: number): Promise<void> {
    bytes = bytes.subarray(0, task.length);
    const channel = this.channel;
    try {
      if (!channel) return;
      for (let at = 0; at < bytes.length; at += APP_RANGE_LIMITS.chunkBytes) {
        // Room is asked again right before the send: the app's other requests wake on the same drain, and each that
        // sent first took some of it, so they would all send at once and fill a native channel past its budget.
        for (let room = this.filesWritable(); room; room = this.channel === channel ? this.filesWritable() : undefined) await room;
        if (!task.live || this.channel !== channel || !this.supportsAppRanges) return;
        const chunk = bytes.subarray(at, at + APP_RANGE_LIMITS.chunkBytes);
        const message = this.supportsBinaryFiles ? encodeAppRangeData(task.app, task.request, task.offset + at, chunk) : JSON.stringify(appRangeDataFrame(task.app, task.request, task.offset + at, chunk));
        try { channel.send(message); } catch {
          // A full channel (files beside it woke on the same drain) is tried again later, as a file's chunk is: given up
          // on, the contact's read would wait for good. A session that ends drops the task, which stops this.
          await new Promise(resolve => setTimeout(resolve, FILE_LIMITS.sendRetryMs));
          at -= APP_RANGE_LIMITS.chunkBytes;
          continue;
        }
        this.filesWrote(channel, typeof message === "string" ? message.length : message.byteLength);
      }
      this.appRanges.finish(task, size);
    } finally {
      // Stopped early or not, the task's place among its app's requests in flight frees now.
      this.appRanges.release(task);
    }
  }
  /** `task`'s file cannot be read: `changed` or `gone` goes in place of its bytes (nothing once it is no longer live, but its place frees). */
  failAppRange(task: AppRangeTask, error: "changed" | "gone"): void { this.appRanges.fail(task, error); }
  /** Whether `task` still holds a place until it is answered (`AppRanges.holds`): one that does not needs no answer. */
  holdsAppRange(task: AppRangeTask): boolean { return this.appRanges.holds(task); }
  /** An `ar-*` frame from the contact, on a session that agreed `app-ranges/1`. */
  private receiveAppRange(frame: Record<string, unknown>): void {
    const read = readAppRangeFrame(frame);
    if (!read.ok) return;
    const ranges = read.frame;
    switch (ranges.t) {
      case "ar-get": {
        // Only for an app open on both sides (WISP 1200 § A read lane to the contact): any other is not served.
        if (this.appRangesRefusal(ranges.a)) {
          try { this.channel?.send(JSON.stringify(appRangeErrorFrame(ranges.a, ranges.r, "not-served"))); } catch { /* the session is going */ }
          return;
        }
        const task = this.appRanges.receiveGet(ranges);
        if (task) this.options.events?.onAppRangeTask?.(task);
        return;
      }
      case "ar-cancel": return this.appRanges.receiveCancel(ranges);
      case "ar-data": return this.appRanges.receiveData(ranges.a, ranges.r, ranges.o, appRangeChunk(ranges.d)!);
      default: return this.appRanges.receiveAnswer(ranges);
    }
  }
  /** What the contact had open is gone (`apps/1` is no longer agreed, or this link stopped): each app hears it now. */
  private appsEnded(): void {
    this.appRanges.reset();
    if (this.appsGrace) { clearTimeout(this.appsGrace); this.appsGrace = null; }
    for (const event of this.apps.sessionEnded()) this.options.events?.onAppFrame?.(event);
  }
  private appsGrace: ReturnType<typeof setTimeout> | null = null;
  /**
   * The session ended or a new one took its place (a transport switch, a resume, a re-dial): what the contact had open
   * is held for `APP_RESUME_GRACE_MS` (WISP 1200 § In a chat). The next session's `open` takes each back, and the app
   * hears only that open, not a close first; one not said again by then is closed with `offline`. Each suspension
   * gives what it held its own grace: a later one's apps do not close at an earlier one's time.
   */
  private appsSuspended(): void {
    // Requests last one session; serve ids are held with the apps, and end when an app closes (WISP 1200).
    this.appRanges.suspend();
    this.apps.sessionSuspended(this.options.appResumeGraceMs ?? APP_RESUME_GRACE_MS);
    this.armAppsGrace();
  }
  /** A timer for the next held app's grace, as long as any is held. */
  private armAppsGrace(): void {
    if (this.appsGrace) { clearTimeout(this.appsGrace); this.appsGrace = null; }
    const left = this.apps.heldLeft;
    if (left === undefined) return;
    this.appsGrace = setTimeout(() => {
      this.appsGrace = null;
      for (const event of this.apps.heldExpired()) {
        if ("o" in event && event.o === "close") this.appRanges.closeApp(event.app, "offline");
        this.options.events?.onAppFrame?.(event);
      }
      this.armAppsGrace();
    }, left);
  }
  /** Whether files/3 was agreed on the session open now; kept to say when that changes. */
  private filesOpen = false;
  private emitFilesSession(again = false): void {
    const open = this.supportsLargeFiles;
    if (open === this.filesOpen && !(open && again)) return;
    this.filesOpen = open;
    this.options.events?.onFilesSession?.(open);
  }
  /** A files/3 frame to the contact, on the open session. False when files/3 cannot flow now. */
  sendFilesFrame(frame: Record<string, unknown>): boolean {
    if (!this.supportsLargeFiles || !this.channel) return false;
    try { this.channel.send(JSON.stringify(frame)); return true; } catch { return false; }
  }
  /**
   * A file's bytes to the contact, on the open session: one binary message while both sides agreed `files/4` on it,
   * the `pf-data` frame with them as base64url text otherwise (WISP 501 § files/4). The form is chosen for each chunk,
   * so a transfer follows the session it is on. False when files/3 cannot flow now, or the channel has no room.
   */
  sendFileData(id: string, offset: number, data: Uint8Array): boolean {
    if (!this.supportsLargeFiles || !this.channel) return false;
    try {
      const frame = this.supportsBinaryFiles ? encodeFileData(id, offset, data) : JSON.stringify({ t: "pf-data", id, offset, data: toBase64Url(data) });
      this.channel.send(frame);
      this.filesWrote(this.channel, typeof frame === "string" ? frame.length : frame.byteLength);
      return true;
    } catch { return false; }
  }
  /** Files (or a shared service's body, `PairedHttpBodies`) wrote `bytes` on a channel. */
  private filesWrote(channel: FrameChannel, bytes: number): void {
    const use = this.filesUsing(channel);
    use.at = Date.now();
    // What files write is the app's to send too, up to what files may hold: a WebRTC channel drains to its low water
    // mark before files write again, so they write in bursts of most of it, and the app's share is the same burst.
    use.appAhead = Math.max(-filesCap(channel), use.appAhead - bytes);
  }
  /**
   * A shared service's body on a channel counts as files there (WISP 1200 § In a chat): it keeps a WebRTC channel at the
   * same 1 MiB line, so an app's data gets its quarter above it, and about half the link while the body waits for room.
   */
  private bodiesOn(channel: FrameChannel): PairedHttpBodies {
    return {
      wrote: bytes => this.filesWrote(channel, bytes),
      waiting: async drained => {
        const use = this.filesUsing(channel);
        use.waiting++;
        try { await drained; } finally { use.waiting--; use.at = Date.now(); }
      },
    };
  }
  /**
   * Files on a channel: when they last wrote on it, how many wait for room, and how many bytes an app's data has sent
   * on it beyond theirs since. An app's data gets room above theirs.
   */
  private filesUse: FilesUse | null = null;
  private filesUsing(channel: FrameChannel): FilesUse {
    if (this.filesUse?.channel !== channel) this.filesUse = { channel, at: 0, waiting: 0, appAhead: 0 };
    return this.filesUse;
  }
  /**
   * Resolves once the open session can take another files/3 data frame; undefined when it can now. A channel with a send budget (native and
   * iroh ones throw past 120 KiB) gives files a quarter of it, so a ping, a message or any other frame still fits
   * while a file goes; others keep under the high water mark, as files/2 does. An app's data gets a quarter above that
   * line meanwhile (`sendAppData`).
   */
  filesWritable(): Promise<void> | undefined {
    const channel = this.channel;
    if (!channel) return;
    const cap = filesCap(channel);
    // Room now: nothing to wait for, and nothing made for each frame of a large file.
    if (channel.bufferedAmount < cap) return;
    const use = this.filesUsing(channel);
    use.waiting++;
    return (async () => {
      try {
        while (this.channel === channel && channel.bufferedAmount >= cap) {
          await channel.drained().catch(() => {});
          // A drain that resolved above the cap (a low water mark higher than it) is not waited on in a loop of promises.
          if (this.channel === channel && channel.bufferedAmount >= cap) await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        use.waiting--;
        use.at = Date.now();
      }
    })();
  }
  /** What each side offers on the open session, for showing why something is unavailable. `peer` is null until it says. */
  get sessionOffers(): { mine: SessionCapability[]; peer: string[] | null } {
    const known = KNOWN_SESSION_CAPABILITIES;
    return { mine: this.offeredCapabilities(),
      peer: this.isDataLinkOpen && this.sessionCapabilities.peerAnnounced ? known.filter(c => this.sessionCapabilities.peerOffers(c)) : null };
  }
  /** Why a call cannot be placed in this paired chat right now, or null when it can. */
  get callsUnavailable(): string | null {
    if (!this.options.params.profile || this.supportsCalls) return null;
    if (!this.options.callsSupport) return this.options.callsMissing ?? "Calls are not available in this app";
    if (!this.isDataLinkOpen) return "Calls need a live connection";
    return this.sessionCapabilities.peerAnnounced ? "Your contact's app cannot take calls" : "Your contact needs an updated Ghostly for calls";
  }
  /** Says what this side offers on the open session. Older apps drop the frame (no id). */
  private sendSessionCapabilities(): void {
    if (!this.options.params.profile || !this.channel || !this.isDataLinkOpen) return;
    try { this.channel.send(JSON.stringify(this.sessionCapabilities.announcement())); } catch { /* said again on the next session */ }
  }
  /** The contact said what it offers: start what both sides now agree on. */
  private sessionCapabilitiesChanged(changed: SessionCapability[]): void {
    if (changed.includes(SERVICES_CAPABILITY)) {
      if (this.supportsServices) this.sendPairedServices();
      else if (this.peerServicesOverride) { this.peerServicesOverride = null; this.options.events?.onPresence?.(this.presence); }
    }
    if (changed.includes(CALLS_CAPABILITY) && this.supportsCalls && this.channel) {
      const pending = this.pairedCalls.pending();
      if (pending) try { this.channel.send(JSON.stringify(pending)); } catch { /* the next session */ }
    }
    if (changed.includes(CALLS_CAPABILITY)) this.leaveHangUp();
    if (changed.includes(TYPING_CAPABILITY)) {
      if (!this.supportsTyping) { this.typingSender.reset(); this.typingReceiver.clear(); }
      // A new session (a transport switch, a reconnect): the contact's reader cleared what this side said on the old
      // one, so a start still standing is said again (a frame said between the two sessions was lost).
      else this.resumeTyping();
    }
    if (changed.includes(STATUS_CAPABILITY)) {
      // A new session, or the contact (or this side) offers it again: the whole state goes; off, presence ends here.
      if (this.supportsStatus) this.flushStatus();
      else this.endStatusSession();
    }
    if (changed.includes(REACTIONS_CAPABILITY)) this.options.events?.onReactionsSupport?.(this.supportsReactions);
    if (changed.includes(EDIT_CAPABILITY)) this.options.events?.onEditSupport?.(this.supportsEdits);
    if (changed.includes(PIN_CAPABILITY)) this.options.events?.onPinSupport?.(this.supportsPins);
    if (changed.includes(WAKE_SESSION_CAPABILITY)) this.options.events?.onWakeSupport?.(this.supportsWake);
    if (changed.includes(UPGRADE_CAPABILITY)) this.switcher.reconsider();
    if (changed.includes(APPS_CAPABILITY)) {
      // Back on a session: each app this side has open says so again, and catches up once the contact's says so too.
      if (this.supportsApps && this.channel) for (const [app, version] of this.apps.open) try { this.channel.send(JSON.stringify(appOpenFrame(app, version))); } catch { /* the next session */ }
      if (!this.supportsApps) this.appsEnded();
      this.options.events?.onAppsSupport?.(this.supportsApps);
    }
    if (changed.includes(APP_RANGES_CAPABILITY) && !this.supportsAppRanges) this.appRanges.reset();
    const devices = this.options.deviceCapabilities;
    if (devices && changed.some(capability => (devices as readonly string[]).includes(capability))) this.options.events?.onDeviceCapabilities?.(devices.filter(capability => this.supportsDevice(capability)));
    this.emitPairingState();
  }
  /** Both sides announced groups on this session and it is open. */
  get groupsSupport(): boolean { return !!this.options.groupsSupport && this.isDataLinkOpen && !!this.peerGroupVersions?.includes(1); }
  /** Both sides announced this version of groups (1: `group-mesh/1`, 2: `group-community/1` too). */
  supportsGroupVersion(version: number): boolean { return this.groupsSupport && !!this.peerGroupVersions?.includes(version); }
  /** A `group-*` frame to the peer. Only while both sides support groups; never queued. */
  sendGroupFrame(frame: object): void {
    if (!this.groupsSupport || !this.channel) throw new Error("This contact is not connected, or needs an updated Ghostly for groups");
    const data = JSON.stringify(frame);
    if (data.length > LIMITS.maxControlFrameBytes) throw new Error("Group frame too large");
    this.channel.send(data);
  }
  /** Older apps drop this frame (it carries no id): to them this contact has no groups. */
  private sendGroupsSupport(): void {
    if (!this.options.groupsSupport || !this.options.params.profile || !this.channel || !this.isDataLinkOpen) return;
    try { this.channel.send(JSON.stringify({ t: "paired-groups", v: [1, 2, GROUP_VERSION_LARGE, GROUP_VERSION_HUBS, GROUP_VERSION_SIGNALS, GROUP_VERSION_FILES] })); } catch { /* the next session announces it */ }
  }
  /** Older apps drop this frame (it carries no id) and keep using the handshake offer. */
  private sendPaymentMethods(): void {
    if (!this.options.params.profile || !this.channel || !this.isDataLinkOpen || this.paired?.state.status !== "ready") return;
    // Offered: the ways this chat has on and (once this app says its wallets' networks) has a wallet of; a way with
    // no wallet is nothing the contact can pay to. A wallet whose networks are all off here still names the way.
    const networks = this.options.paymentNetworks;
    const methods = PAYMENT_METHODS.filter(m => this.paymentEnabled(m) && (!networks || networks[m] !== undefined));
    // The networks go for every wallet, on or off here: a way turned off is told apart from one with no wallet.
    try { this.channel.send(JSON.stringify({ t: "paired-payments", m: methods, ...(networks ? { n: networks } : {}) })); } catch { /* the next session offers it */ }
  }
  /**
   * The contact said goodbye on the last live session (its app quit or stopped) and has published nothing since but its
   * leave packet: its app is not running, so a dial now waits for nobody until it gives up.
   */
  get contactAway(): boolean {
    const presence = this.session.peerPresence;
    return !this.isDataLinkOpen && !!this.departed && (presence.lastPacketAt === this.departed.packet || !presence.online);
  }

  async requirePaymentSupport(): Promise<void> {
    if (!PAYMENT_METHODS.some(m => this.paymentEnabled(m))) throw new Error("Payments are turned off in this chat.");
    // Said at once: before, the dial below waited out its 90 s for an app that had said it was going.
    if (this.contactAway) throw engineError("contactAway");
    await this.open();
    if (this.supportsPayments) return;
    // As the app's chat says it: networks that name no wallet are a contact that offers no way until it makes one.
    const networks = this.peerNetworks;
    throw engineError(networks && !Object.keys(networks).length ? "contactNoWallet" : "contactNoPayments");
  }

  private requireLegacyCapabilities(): void {
    if (this.options.params.profile) throw new Error("This experimental paired profile supports chat only.");
  }

  /** `closeRtc`: a WebRTC attempt under way beside a native session is this change's, and ends with it. */
  private cancelCandidate(closeRtc = true): void {
    this.candidateEpoch++;
    const candidate = this.candidate;
    this.candidate = null;
    candidate?.session.stop();
    candidate?.reject(new Error("Transport change cancelled"));
    candidate?.channel.close();
    this.dropContenders("Transport change cancelled");
    this.rtcCandidateWaiter?.reject(new Error("Transport change cancelled"));
    this.rtcCandidateWaiter = null;
    if (this.activeBinding && closeRtc) this.dataLink.close();
  }

  private async prepareSwitch(plan: SwitchPlan): Promise<void> {
    const epoch = ++this.candidateEpoch;
    let lastError: unknown;
    this.switchMissed = undefined;
    for (const transport of plan.choices) {
      if (epoch !== this.candidateEpoch || this.switcher.pending !== plan || this.stopped) return;
      if (this.paired?.state.transport === transport) {
        this.switcher.keep(lastError instanceof Error ? lastError.message : undefined); return;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          let active = true, notFound: Error | undefined;
          const timer = setTimeout(() => { active = false; reject(notFound ?? new Error(`${transport} did not connect in time`)); }, 8_000);
          const done = { resolve: () => { active = false; clearTimeout(timer); resolve(); }, reject: (error: Error) => { active = false; clearTimeout(timer); reject(error); } };
          if (transport === "webrtc/1") {
            this.rtcCandidateWaiter = done;
            // Back to WebRTC a moment after leaving it: the session left behind still holds the data link, and an offer
            // goes once it has closed. Before, nothing was offered: the plan gave up after its 8 s and waited for the
            // 20 s retry (28 s on two CLIs, bug hunt r9g).
            void this.rtcRetired().then(() => {
              if (!active || epoch !== this.candidateEpoch || this.switcher.pending !== plan) return;
              this.switcher.dialing(plan);
              return this.dataLink.connect();
            }).catch(done.reject);
          } else {
            const endpoint = this.endpoints.get(transport), descriptor = plan.remote.descriptors[transport];
            if (!endpoint || !descriptor) { done.reject(new Error("Peer native address unavailable")); return; }
            // One switch dial in flight per transport: a cancelled one runs to its own timeout (it cannot be aborted),
            // and the next waits for it rather than stacking another beside it.
            const turn = (this.switchDials.get(transport) ?? Promise.resolve()).then(async () => {
              for (;;) {
                if (!active || epoch !== this.candidateEpoch || this.switcher.pending !== plan) return;
                this.switcher.dialing(plan);
                try {
                  const { channel, binding } = await endpoint.connect(descriptor);
                  if (!active || epoch !== this.candidateEpoch || this.switcher.pending !== plan) { channel.close(); return; }
                  void this.attachCandidate(channel, binding, plan).then(done.resolve, done.reject);
                  return;
                } catch (error) {
                  const failure = error instanceof Error ? error : new Error(String(error));
                  if (!/^PEER_NOT_FOUND\b/.test(failure.message)) { done.reject(failure); return; }
                  // Not announced again yet (`SWITCH_FIND_RETRY_MS`): dialled again until the move's 8 s are up.
                  notFound = failure;
                  await new Promise(resolve => setTimeout(resolve, SWITCH_FIND_RETRY_MS));
                }
              }
            });
            this.switchDials.set(transport, turn);
            void turn.then(() => { if (this.switchDials.get(transport) === turn) this.switchDials.delete(transport); });
          }
        });
        return;
      } catch (error) {
        lastError = error;
        if (transport === plan.choices[0]) this.switchMissed = { transport, reason: error instanceof Error ? error.message : String(error) };
        if (epoch !== this.candidateEpoch || this.switcher.pending !== plan) return;
        const candidate = this.candidate; this.candidate = null;
        candidate?.session.stop(); candidate?.reject(new Error("Candidate failed")); candidate?.channel.close();
        this.dropContenders("Candidate failed");
        this.rtcCandidateWaiter = null;
        if (transport === "webrtc/1") this.dataLink.close();
      }
    }
    if (epoch === this.candidateEpoch && this.switcher.pending === plan)
      this.switcher.fail(`Transport change failed: ${lastError instanceof Error ? lastError.message : "no permitted transport connected"}. Retry or choose another transport.`);
  }

  private attachCandidate(channel: FrameChannel, binding: NativeBinding | undefined, plan: SwitchPlan): Promise<void> {
    // One dialled in first and unproven keeps no place of its own: the contact's, or this side's own dial, authenticates
    // beside it (`contend`). So does the WebRTC session a move to WebRTC opened beside one dialled in as a replacement:
    // refused, the move off a relay failed and was never planned again.
    const rtcMove = !binding && plan.choices[0] === "webrtc/1";
    if ((this.candidate && !this.contendable(rtcMove ? this.candidate.plan : plan)) || this.switcher.pending !== plan || !plan.choices.includes(binding?.transport ?? "webrtc/1")) {
      channel.close(); return Promise.reject(new Error("Obsolete or duplicate transport candidate"));
    }
    return new Promise<void>((resolve, reject) => this.contend(channel, binding, { plan, resolve, reject }));
  }

  /** The candidate waiting for `plan` (none: a replacement) was dialled in and has not authenticated yet. */
  private contendable(plan?: SwitchPlan): boolean {
    const held = this.candidate;
    return !!held && held.plan === plan && this.unproven(held.channel) && held.session.state.status !== "ready";
  }
  /**
   * A connection that authenticates beside the candidate held (`contenders`), or takes the place if none is. With
   * `DIALED_IN_CONTENDERS` waiting already, the oldest dialled in and unproven of them gives its place up.
   */
  private contend(channel: FrameChannel, binding: NativeBinding | undefined, migration: { plan?: SwitchPlan; resolve(): void; reject(error: Error): void }): void {
    if (this.candidate && this.contenders.length >= DIALED_IN_CONTENDERS) {
      const at = this.contenders.findIndex(c => this.unproven(c.channel));
      if (at < 0) { channel.close(); migration.reject(new Error("Obsolete or duplicate transport candidate")); return; }
      const [oldest] = this.contenders.splice(at, 1);
      traceLink(this.myPubKeyZ32, "dialed-in-dropped", { transport: oldest.binding?.transport });
      oldest.session.stop(); oldest.reject(new Error("A newer connection took its place")); oldest.channel.close();
    }
    this.attach(channel, binding, migration);
  }
  /** One of the `contenders` authenticated first: it takes the candidate's place, and the candidate held closes. */
  private promoteContender(channel: FrameChannel): boolean {
    const at = this.contenders.findIndex(c => c.channel === channel);
    if (at < 0) return false;
    const [won] = this.contenders.splice(at, 1), held = this.candidate;
    this.candidate = won;
    if (held) { held.session.stop(); held.reject(new Error("Another connection authenticated first")); held.channel.close(); }
    return true;
  }
  private dropContenders(reason: string): void {
    for (const c of this.contenders.splice(0)) { c.session.stop(); c.reject(new Error(reason)); c.channel.close(); }
  }

  /**
   * Both sides dialled at once (two apps back after a restart, each knocking): the lower key's dial carries the chat, on
   * both sides; the higher key's side takes it over as a replacement (`attachReplacement`). Here, on the lower key's
   * side, the contact's connection waits: dropped once this side's own dial connects, taken if that dial fails, or has
   * not connected within `CROSSED_WAIT_MS` (it stalled, or goes to an endpoint the contact no longer runs, for as long
   * as it takes to give up).
   */
  private crossed: { channel: FrameChannel; binding: NativeBinding; timer: ReturnType<typeof setTimeout> } | null = null;
  private parkCrossed(channel: FrameChannel, binding: NativeBinding): void {
    this.dropCrossed();
    traceLink(this.myPubKeyZ32, "dial-crossed", { transport: binding.transport });
    const timer = setTimeout(() => {
      if (this.crossed?.channel !== channel) return;
      this.crossed = null;
      if (this.channel || this.stopped || this.leaving) { channel.close(); return; }
      // This side's dial did not connect in time: the contact's carries the chat, and this one is closed if it does yet.
      this.connectionEpoch++; this.dialing = false; this.attempt = null;
      this.attach(channel, binding);
    }, CROSSED_WAIT_MS);
    channel.onClose = () => { if (this.crossed?.channel === channel) { clearTimeout(timer); this.crossed = null; } };
    this.crossed = { channel, binding, timer };
  }
  private dropCrossed(): void {
    const crossed = this.crossed;
    if (!crossed) return;
    this.crossed = null; clearTimeout(crossed.timer); crossed.channel.close();
  }
  /** This side's dial ended: a connection of the contact's that waited is dropped, or, if nothing connected, taken now. */
  private settleCrossed(): void {
    const crossed = this.crossed;
    if (!crossed) return;
    if (this.channel || this.stopped || this.leaving) { this.dropCrossed(); return; }
    this.crossed = null; clearTimeout(crossed.timer);
    this.attach(crossed.channel, crossed.binding);
  }

  /**
   * The pinned contact dialled in while this side still holds a session with it. A contact dials only with no session
   * of its own (a switch both agreed goes through `attachCandidate`): its app restarted, or lost the session, and the
   * one held here is dead without this side having heard (a crash, a quit that said nothing, a network change). The new
   * connection authenticates first, then takes over; a dial that does not authenticate closes and changes nothing.
   * Before the pin a held session keeps the chat, as it always did.
   */
  private attachReplacement(channel: FrameChannel, binding: NativeBinding): void {
    if (!this.options.pairing?.credentials.peerKey || !this.options.params.profile) { channel.close(); return; }
    // A replacement dialled in that has not authenticated yet keeps no place of its own: a newer one authenticates beside
    // it, and whichever does first takes over (`contend`). Whoever read the endpoint could otherwise hold the place, or
    // take it from the contact's over and over, while the contact, back after a restart, is turned away.
    if (this.contendable()) { this.contend(channel, binding, { resolve: () => {}, reject: () => {} }); return; }
    if (this.candidate) { channel.close(); return; }
    // Two dials crossed and both connected: the lower key's carries the chat. Here, the lower key's side, holding the
    // one it just dialled, refuses the contact's; the contact takes this one over as a replacement.
    const held = this.channel;
    if (held && this.activeBinding && !this.dialedIn.has(held) && Date.now() - this.channelSince < CROSSED_FRESH_MS
      && this.myPubKeyZ32 < this.options.params.peerPubKeyZ32) {
      // Still authenticating: the dials crossed, or the held one fails its authentication by itself.
      if (this.paired?.state.status !== "ready") { traceLink(this.myPubKeyZ32, "dial-crossed", { transport: binding.transport, held: true }); channel.close(); return; }
      this.probeCrossed(held, channel, binding); return;
    }
    this.replaceWith(channel, binding);
  }
  /**
   * The contact's WebRTC opened while this side holds a native session, with no switch under way. A contact offers only
   * with no session of its own: its app is back after a crash, with no way to the held transport (its Iroh relay out of
   * reach, its listener not up yet), and the held session is dead without this side having heard. Closed at once, the
   * contact counted a failed dial and waited its backoff: live again 52.8 s after its start (two CLIs over a chosen Iroh
   * whose relay stopped, bug hunt 2026-10-17). The held session is pinged as for a crossing (`probeCrossed`): heard from,
   * the WebRTC closes, as before; silent, it takes over. Before the pin, or while the held one authenticates, it closes.
   */
  private rtcOverHeld(channel: FrameChannel): void {
    const held = this.channel;
    if (!held || this.candidate || !this.options.pairing?.credentials.peerKey || !this.options.params.profile
      || this.paired?.state.status !== "ready") { channel.close(); return; }
    this.probeCrossed(held, channel);
  }
  private replaceWith(channel: FrameChannel, binding?: NativeBinding): void {
    traceLink(this.myPubKeyZ32, "replacing", { transport: binding?.transport ?? "webrtc/1", held: this.paired?.state.transport });
    this.attach(channel, binding, { resolve: () => {}, reject: () => {} });
  }

  /**
   * The contact dialled in while this side's own fresh dial holds the chat (`CROSSED_FRESH_MS`): the dials crossed, or
   * the contact's app ended since that dial and is back. The held session is pinged; heard from within
   * `CROSSED_PROBE_MS`, the contact holds this side's dial too and its own closes. Not heard from, the contact's dial
   * takes over.
   */
  private crossedProbe: { channel: FrameChannel; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Frames heard on the open session, counted from its start: whether the contact answered `probeCrossed`. */
  private framesHeard = 0;
  private probeCrossed(held: FrameChannel, channel: FrameChannel, binding?: NativeBinding): void {
    this.dropCrossedProbe();
    traceLink(this.myPubKeyZ32, "dial-crossed", { transport: binding?.transport ?? "webrtc/1", held: true, probe: true });
    const heard = this.framesHeard;
    try { this.sendPing(held, false); } catch { /* closing: the dial in is taken below */ }
    // What the contact sends meanwhile (its offer, sent as its side opened) waits for the session taken below: a WebRTC
    // data channel drops what comes with no reader, and that session would fail on the proof of an offer it never had.
    const early: (string | Uint8Array)[] = [];
    channel.onMessage = data => { if (early.length < PROBE_EARLY_FRAMES) early.push(data); };
    const take = (attach: () => void) => {
      channel.onMessage = null; attach();
      const read = channel.onMessage as FrameChannel["onMessage"];
      for (const data of early) read?.(data);
    };
    const timer = setTimeout(() => {
      if (this.crossedProbe?.channel !== channel) return;
      this.crossedProbe = null;
      if (this.stopped || this.leaving || this.candidate) { channel.close(); return; }
      if (!this.channel) { take(() => this.attach(channel, binding)); return; }
      if (this.channel === held && this.framesHeard !== heard) { channel.close(); return; }
      traceLink(this.myPubKeyZ32, "crossed-held-silent", { transport: binding?.transport ?? "webrtc/1" });
      take(() => this.replaceWith(channel, binding));
    }, CROSSED_PROBE_MS);
    channel.onClose = () => { if (this.crossedProbe?.channel === channel) { clearTimeout(timer); this.crossedProbe = null; } };
    this.crossedProbe = { channel, timer };
  }
  private dropCrossedProbe(): void {
    const probe = this.crossedProbe;
    if (!probe) return;
    this.crossedProbe = null; clearTimeout(probe.timer); probe.channel.close();
  }

  /**
   * Connections that came in on this side's native endpoints. Their address was in the capability record, which before
   * the pin anyone holding a copy of the invite could read: a key other than the pinned one on such a connection proves
   * no more than on the DHT, so it closes that connection and nothing else.
   */
  private readonly dialedIn = new WeakSet<FrameChannel>();
  /** Connections whose session started with no key pinned nor named by the invite. */
  private readonly openedUnpinned = new WeakSet<FrameChannel>();
  /** The WebRTC offer under way was made or answered with no key pinned nor named by the invite (its channel opens later). */
  private rtcStartedUnpinned = false;

  /**
   * `migration`: the channel is a candidate that takes over from the session open now once it authenticated. With a
   * `plan`, a live switch both sides agreed; without one, a replacement (`attachReplacement`): the contact dialled
   * afresh, having no session with this side any more.
   */
  private attach(channel: FrameChannel, binding?: NativeBinding, migration?: { plan?: SwitchPlan; resolve(): void; reject(error: Error): void }): void {
    if (this.options.params.profile) {
      const fingerprints = this.dataLink.fingerprints;
      if ((!binding && !fingerprints) || !this.options.pairing) { channel.close(); migration?.reject(new Error("Connection binding unavailable")); return; }
      channel.onClose = () => {
        if (this.candidate?.channel === channel) { this.candidate.session.stop(); this.candidate = null; migration?.reject(new Error("Candidate connection closed")); }
        const contender = this.contenders.findIndex(c => c.channel === channel);
        if (contender >= 0) { this.contenders.splice(contender, 1)[0].session.stop(); migration?.reject(new Error("Candidate connection closed")); }
        if (this.channel === channel) {
          const wasLive = this.paired?.state.status === "ready";
          this.rejectWaiters(new Error("The peer closed this connection. Check that both transport preferences allow a common transport, then reconnect."));
          this.detach();
          if (wasLive) this.peerLost("closed");
          // A native connection that never authenticated (the contact refused it, or its path died): the side whose turn
          // it is dials again now, not when a later look at the contact's packet happens to ask.
          else if (binding) this.maybeAutoConnect(this.presence);
        }
      };
      const unproven = this.unproven(channel);
      if (!this.options.pairing.credentials.peerKey && !this.options.pairing.credentials.expectedPeerKey) this.openedUnpinned.add(channel);
      if (!migration) {
        this.activeBinding = binding; this.channel = channel; this.channelSince = Date.now();
        // One dialled in is nobody until it authenticated: the DHT keeps its pace meanwhile (set once it is ready).
        if (!unproven) this.session.setDataLinkOpen(true);
      }
      const paired = new PairedSession(channel, {
        ...this.options.pairing,
        trustOnFirstUse: this.options.pairing.trustOnFirstUse ?? true,
        rendezvousKeys: [this.myPubKeyZ32, this.options.params.peerPubKeyZ32],
        fingerprints: fingerprints ?? undefined,
        binding, transports: migration?.plan?.choices ?? this.transportOffer(), allowFallback: migration?.plan?.local.fallback ?? this.fallback,
        transportSwitchSupport: true,
        // Dialled in, or dialled out on a native transport (its path was up when it opened): bounded either way on a pinned chat.
        ...(unproven || (binding && this.options.pairing.credentials.peerKey) ? { authTimeoutMs: UNPROVEN_AUTH_MS } : {}),
        holdSupport: !!this.options.holdSupport,
        proofSupport: !!this.options.events?.onPeerProof,
        identitySupport: !!this.options.events?.onIdentityProof,
        filesSupport: !!this.options.events?.onFileIncoming,
        arkPaymentsSupport: this.options.arkPaymentsSupport && this.paymentEnabled("arkade"),
        usdtPaymentsSupport: this.options.usdtPaymentsSupport && this.paymentEnabled("usdt"),
        barkPaymentsSupport: this.options.barkPaymentsSupport && this.paymentEnabled("bark"),
        cashuPaymentsSupport: this.paymentEnabled("cashu"),
        lightningPaymentsSupport: this.paymentEnabled("lightning"),
        paymentsSupport: PAYMENT_METHODS.some(m => this.paymentEnabled(m)) && !!this.options.events?.onPayment && !!this.options.events?.onPaymentRequest && !!this.options.events?.onPaymentResult,
        // A connection dialled in on a pinned chat says nothing until it authenticated: one refused leaves no trace in the state.
        onState: () => { if (this.channel === channel && (!this.unproven(channel) && !this.pinnedSince(channel, paired) || paired.state.status === "ready")) this.emitPairingState(); },
        onFailure: () => {
          // A session a move replaced, still reading while its channel retires: it says nothing of the one now.
          const retiring = this.channel !== channel ? this.retiring.get(channel) : undefined;
          if (retiring) { clearTimeout(retiring.timer); retiring.close(); return; }
          // Another participation key than the one pinned: a device's one-time enrollment link says so (WISP 06).
          if (paired.state.keyMismatch) this.options.events?.onPeerKeyRefused?.();
          // Dialled in and unproven, started before a pin made by another path, a connection that carried nothing in
          // time, or one that brought more than this side could handle at once (`overloaded`): none says anything about
          // the contact. The chat dials again, and its DHT layer goes on meanwhile.
          if (this.unproven(channel) || this.pinnedSince(channel, paired) || paired.authTimedOut || paired.overloaded) {
            if (paired.state.keyMismatch) this.dht?.foreignKeySeen("stream");
            if (this.unproven(channel)) traceLink(this.myPubKeyZ32, "dialed-in-refused", { keyMismatch: !!paired.state.keyMismatch });
            else if (this.pinnedSince(channel, paired)) traceLink(this.myPubKeyZ32, "pinned-since-refused", { transport: binding?.transport ?? "webrtc/1" });
            else if (paired.overloaded) traceLink(this.myPubKeyZ32, "receive-overload", { transport: binding?.transport ?? "webrtc/1" });
            else traceLink(this.myPubKeyZ32, "auth-timeout", { transport: binding?.transport ?? "webrtc/1" });
            migration?.reject(new Error(paired.state.error ?? "Candidate authentication failed"));
            channel.close(); if (this.channel === channel) this.detach();
            if (!this.channel && binding) this.maybeAutoConnect(this.presence);
            return;
          }
          this.securityRejected = true;
          // Another key on the stream than the one pinned: the chat stops on both layers, the DHT's too.
          if (paired.state.keyMismatch) { this.keyStopped = true; traceLink(this.myPubKeyZ32, "key-stop", { path: "stream" }); }
          this.tracker?.failed(paired.state.keyMismatch ? "key-mismatch" : "rejected", !paired.state.keyMismatch, paired.state.error);
          migration?.reject(new Error(paired.state.error ?? "Candidate authentication failed"));
          channel.close(); if (this.channel === channel) this.detach();
        },
        onReady: () => {
          let carried: PairedFiles | null = null;
          let switched: { from?: PairedTransport; to: PairedTransport } | null = null, replaced = false;
          if (migration) {
            if (this.candidate?.channel !== channel && !this.promoteContender(channel)) { paired.stop(); channel.close(); return; }
            const oldChannel = this.channel, oldPaired = this.paired, oldBinding = this.activeBinding;
            const from = oldPaired?.state.transport;
            this.candidate = null;
            this.dropContenders("Another connection authenticated first");
            // Transfers in flight carry on over the new channel; they end only if it cannot take files. A replacement is a
            // new session on the contact's side: nothing of the old one carries over.
            const files = this.pairedFiles; this.pairedFiles = null;
            if (files && migration.plan && paired.supports("files/2")) { files.rebind(channel); carried = files; } else files?.closeAll();
            this.pairedHttp?.close(); this.pairedHttp = null;
            this.channel = channel; this.paired = paired; this.activeBinding = binding; this.channelSince = Date.now();
            // Off WebRTC: its peer connection goes with the channel, unless WebRTC carries the chat again by then. Only
            // that connection: the contact's offer back to WebRTC can be under way on the link by then (its own old
            // session retired first), and closing it left the move to its 8 s and the 20 s retry (bh-zero43).
            const oldRtc = oldBinding ? null : this.dataLink.connection;
            // The old session reads on while its channel retires: a text or a receipt the contact sent on it before its
            // own side moved still arrives (`onApplication`). Stopped here, it dropped those of the move's moment.
            if (oldChannel) this.retire(oldChannel, () => { oldPaired?.stop(); if (oldRtc && this.activeBinding && this.dataLink.connection === oldRtc) this.dataLink.close(); }, !oldBinding);
            else oldPaired?.stop();
            // A move that lands on a native transport while its own WebRTC try still connects (the contact's app ended
            // and is back over the chat's native transport, which the move allows): that try goes to the app that
            // ended, and held the data link until it failed (30 s on the CLI's WebRTC), so the next move to WebRTC
            // offered nothing and waited 40 s more (CLI twoPeers on CI).
            if (migration.plan && binding && oldBinding && WEBRTC_ATTEMPT.has(this.dataLink.state)) this.dataLink.close();
            this.session.setDataLinkOpen(true);
            if (migration.plan) switched = { from, to: paired.state.transport! };
            else { replaced = true; traceLink(this.myPubKeyZ32, "replaced", { from, to: paired.state.transport }); }
          }
          if (this.channel !== channel) return;
          this.session.setDataLinkOpen(true);
          this.securityRejected = false;
          const events = this.options.events ?? {};
          if (carried) this.pairedFiles = carried;
          else if (paired.supports("files/2")) this.pairedFiles = new PairedFiles(channel, {
            onIncoming: file => events.onFileIncoming?.(file) ?? null,
            onStored: events.onFileStored,
            replaced: () => this.supportsLargeFiles,
            room: events.onFileRoom,
            onProgress: events.onFileProgress,
            onComplete: events.onFileComplete,
            onFailed: events.onFileFailed,
          });
          this.peerPolicySeen = null;
          if (paired.peerTransportSwitchSupport) this.switcher.begin(paired.proofSession, paired.state.transport!, !!migration?.plan);
          else this.advertiseTransports();
          this.peerPaymentMethods = null; this.peerNetworks = null;
          this.peerHoldOverride = null;
          this.sessionCapabilities.reset();
          // What the contact said on the session this one replaced and still waits goes with it (a move does not detach).
          this.dropPeerSaid();
          this.peerGroupsWereOn = false;
          this.leaveHangUp();
          this.typingSender.reset(); this.typingReceiver.clear();
          this.endStatusSession();
          this.appsSuspended();
          this.pairedHttp?.close();
          this.pairedHttp = new PairedHttp(channel, this.options.getHostedHttpService, this.options.localFetch, this.bodiesOn(channel));
          this.emitPairingState();
          this.sendPairedNick();
          this.sendPairedAvatar();
          this.sendPaymentMethods();
          this.sendSessionCapabilities();
          this.sendGroupsSupport();
          this.sendHoldState();
          void this.options.events?.onHold?.({ peerAllows: paired.peerHoldSupport });
          migration?.resolve();
          this.rtcCandidateWaiter?.resolve(); this.rtcCandidateWaiter = null;
          // The wait between attempts is for attempts that failed: a link that worked and then dropped
          // (the contact reloaded, or came back) is dialled again as soon as the contact is seen.
          this.autoConnectFailures = 0;
          this.lastAutoConnectAt = 0;
          this.lastLiveOn = undefined;
          this.reconnectAfterKnock = false;
          this.resumeKnockMissed = false;
          traceLink(this.myPubKeyZ32, "paired-ready");
          this.attempt = null;
          if (this.lastAttempt) { this.lastAttempt = undefined; this.options.events?.onLiveAttempt?.(undefined); }
          this.tracker?.live(paired.state.transport);
          // A native session carries the chat: a WebRTC attempt still under way (an offer out, an answer held back by the
          // relays' budget) ends, and with it its fast reads of the relays. Its record's signal is cleared once.
          if (binding && !migration?.plan && (this.dataLink.state === "offering" || this.dataLink.state === "answering" || this.dataLink.state === "connecting")) {
            this.afterRtc = undefined; this.dataLink.close();
          }
          this.startLiveness(channel, paired.peerAnswersPings);
          for (const waiter of this.openWaiters.splice(0)) waiter.resolve();
          this.options.events?.onPresence?.(this.presence);
          if (switched) this.options.events?.onTransportSwitched?.(switched.from, switched.to);
          if (switched) this.emitFilesSession(true);
          // A new session in place of a dead one, live all along as the owner saw it: what the old one may have lost
          // (the outbox's unconfirmed text, a file offer) goes again now, as after any reconnect.
          if (replaced) { this.options.events?.onDataLinkState?.("open"); this.emitFilesSession(true); }
        },
        onApplication: async data => {
          // A session a move replaced, while its channel retires: only what `RETIRING_FRAMES` names (and `group-*`) is read on it.
          const retired = this.channel !== channel;
          if (retired && !this.retiring.has(channel)) return;
          // Anything from the peer shows the session is alive.
          if (!retired) { this.unansweredPings = 0; this.heardFromPeer(); this.framesHeard++; }
          else if (typeof data !== "string") return;
          // On a retiring session, what the two had agreed there: the reset at the move would drop its last frames.
          const agreed = (now: boolean, capability: SessionCapability) => retired ? !!this.retiring.get(channel)?.agreed.has(capability) : now;
          if (typeof data !== "string") {
            // app-ranges/1 beside files/4: a served file's bytes, for a request of this side's.
            if (data[0] === APP_RANGE_DATA_KIND) {
              const range = this.supportsAppRanges && this.supportsBinaryFiles ? decodeAppRangeData(data) : null;
              if (range) this.appRanges.receiveData(range.a, range.r, range.o, range.data);
              return;
            }
            // files/4: a file's bytes. Any other binary message, or one nobody agreed to, is dropped (WISP 100).
            const chunk = this.supportsBinaryFiles ? decodeFileData(data) : null;
            if (!chunk) return;
            this.activityAt = Date.now();
            await this.options.events?.onFilesFrame?.({ t: "pf-data", ...chunk });
            return;
          }
          if (data.length > 60 * 1024) return;
          let frame: Record<string, unknown>;
          try { frame = JSON.parse(data); } catch { return; }
          if (retired && !RETIRING_FRAMES.has(String(frame?.t)) && !String(frame?.t).startsWith("group-")) return;
          // What the two people do (texts, receipts, typing, files, calls, payments...), not the session's upkeep.
          if (frame && typeof frame === "object" && !QUIET_FRAMES.has(String(frame.t))) this.activityAt = Date.now();
          if (frame?.t === "paired-ping") { try { channel.send(JSON.stringify({ t: "paired-pong" })); } catch { /* closing */ } return; }
          if (frame?.t === "paired-pong") {
            this.peerAnswersPings = true;
            const answered = ++this.pongsHeard;
            if (this.pingSentAt && answered >= this.rttPing) { this.rtt = Date.now() - this.pingSentAt; this.pingSentAt = 0; this.options.events?.onRtt?.(this.rtt); }
            for (const waiter of this.handledWaiters.filter(w => w.ping <= answered)) waiter.done(true);
            while (this.appInFlight.length > 0 && this.appInFlight[0]!.ping <= answered) this.appInFlight.shift();
            if (this.appInFlight.length === 0 && this.appUnmarked > 0 && this.channel === channel) this.markAppData(channel);
            return;
          }
          if (frame?.t === "paired-bye") {
            if (paired.state.status === "ready") { if (frame.yield === true) this.peerYielded(channel); else this.peerDeparted(channel); }
            return;
          }
          if (!frame || typeof frame !== "object") return;
          if (paired.peerTransportSwitchSupport && this.switcher.handle(frame)) return;
          if (frame.t === "paired-rtc") {
            // Counted before its signature is checked, as call signals are: each offer taken builds a peer connection.
            if (!this.rtcSignalsReceived.take()) return;
            if (this.switcher.pending?.choices.includes("webrtc/1") && typeof frame.signal === "string") {
              const credentials = this.options.pairing!.credentials;
              const signal = verifyPairedSignal(frame.signal, this.options.params.peerPubKeyZ32,
                this.myPubKeyZ32, credentials.peerKey, true);
              if (signal) void this.dataLink.handleSignal(signal, { since: Date.now(), after: null, live: true });
            }
            return;
          }
          if (!this.isDataLinkOpen) return;
          if (typeof frame?.t === "string" && FILE_FRAMES.has(frame.t)) {
            if (agreed(this.supportsLargeFiles, FILES_CAPABILITY)) await this.options.events?.onFilesFrame?.(frame);
            return;
          }
          if (typeof frame?.t === "string" && frame.t.startsWith("pf-")) {
            if (this.supportsFiles) await this.pairedFiles?.handle(frame);
            return;
          }
          if (["pay", "pay-req", "pay-res", "pay-ask"].includes(String(frame?.t))) {
            if (this.supportsPayments) {
              const payment = decodeControl(data);
              if (payment?.t === "pay") await this.options.events?.onPayment?.({ id: payment.id, timestamp: payment.ts, requestId: payment.rid, amount: { value: payment.v, asset: payment.u }, memo: payment.memo, endpoint: payment.e });
              else if (payment?.t === "pay-req") await this.options.events?.onPaymentRequest?.({ id: payment.id, timestamp: payment.ts, amount: { value: payment.v, asset: payment.u }, memo: payment.memo, endpoints: payment.e, ask: payment.a, network: payment.n });
              else if (payment?.t === "pay-ask") await this.options.events?.onPaymentAsk?.({ id: payment.id, timestamp: payment.ts, amount: { value: payment.v, asset: payment.u }, method: payment.m, memo: payment.memo, network: payment.n });
              else if (payment?.t === "pay-res") await this.options.events?.onPaymentResult?.({ id: payment.id, ok: payment.ok, credited: payment.v, error: payment.err, ...(payment.c ? { closed: true } : {}) });
            }
            return;
          }
          if (typeof frame?.t === "string" && frame.t.startsWith("idp-") && this.identitySupport) {
            if (this.identityReceived.take()) await this.options.events?.onIdentityProof?.(frame);
            return;
          }
          if (typeof frame?.t === "string" && frame.t.startsWith("proof-") && this.peerProofSupport) {
            await this.options.events?.onPeerProof?.(frame); return;
          }
          if (frame?.t === "paired-avatar" || frame?.t === "paired-nick") {
            this.peerSaysOfItself(channel, frame.t, frame);
            return;
          }
          if (frame?.t === SESSION_CAPABILITIES_FRAME) {
            // A malformed list says nothing (what the contact said before stands): it neither waits nor replaces one waiting.
            if (!parseSessionCapabilities(frame)) return;
            const devices = this.options.deviceCapabilities;
            const read = () => {
              const changed = devices ? this.sessionCapabilities.receive(frame, [...KNOWN_SESSION_CAPABILITIES, ...devices]) : this.sessionCapabilities.receive(frame);
              if (changed) this.sessionCapabilitiesChanged(changed);
            };
            // The session's first word starts it at once; a change after it (each a pairing state, support events and
            // frames back) is read within its window, the newest last.
            if (!this.sessionCapabilities.peerAnnounced) read();
            else this.peerSays(channel, "paired-capabilities", read);
            return;
          }
          if (frame?.t === WAKE_FRAME) {
            // Only once both said wake/1; a handful per minute at most (it changes when the contact rotates it).
            if (!this.supportsWake || !this.wakeReceived.take()) return;
            const target = parseWakeFrame(frame);
            if (target !== undefined) this.options.events?.onPeerWake?.(target);
            return;
          }
          if (frame?.t === CONTACT_ASKER_FRAME) {
            const keys = this.participationKeys;
            if (keys && this.askerReceived.take()) this.options.events?.onContactAsker?.(frame, keys);
            return;
          }
          if (frame?.t === STATUS_FRAME) {
            // Only on the authenticated session with the pinned contact, and only once both said status/1.
            if (this.supportsStatus) this.statusReceiver.receive(frame);
            return;
          }
          if (frame?.t === TYPING_FRAME) {
            // Only on the authenticated session with the pinned contact, and only once both said typing/1.
            if (this.supportsTyping) this.typingReceiver.receive(frame);
            return;
          }
          if (frame?.t === APP_FRAME) {
            // Only once both said apps/1; counted per app before it is read (WISP 1200 § In a chat).
            if (!this.supportsApps) return;
            const event = this.apps.receive(frame);
            // The contact's app closed: what it served here ends, and so does what it was reading.
            if (event && "o" in event && event.o === "close") this.appRanges.closeApp(event.app);
            if (event) this.options.events?.onAppFrame?.(event);
            return;
          }
          if (APP_RANGE_FRAMES.has(String(frame?.t))) {
            // Only once both said app-ranges/1; every request is checked against the serves not ended (WISP 1200).
            if (this.supportsAppRanges) this.receiveAppRange(frame);
            return;
          }
          if (frame?.t === REACTION_FRAME) {
            // Counted before it is read: a flood of malformed frames costs as much as one of reactions.
            if (!agreed(this.supportsReactions, REACTIONS_CAPABILITY) || !this.reactionsReceived.take()) return;
            const reaction = parseReactionFrame(frame);
            if (!reaction) return;
            const reacted = await this.options.events?.onReaction?.(reaction), live = this.answerOn(channel);
            if (reacted && live) try { live.send(reactedFrame(reaction.n)); } catch { /* it comes again */ }
            return;
          }
          if (frame?.t === REACTED_FRAME) {
            const n = parseReactedFrame(frame);
            if (n !== null) await this.options.events?.onReactionReceipt?.(n);
            return;
          }
          if (frame?.t === PIN_FRAME) {
            // Counted before it is read, as reactions are.
            if (!agreed(this.supportsPins, PIN_CAPABILITY) || !this.pinsReceived.take()) return;
            const pin = parsePinFrame(frame);
            if (!pin) return;
            const pinned = await this.options.events?.onPin?.(pin), live = this.answerOn(channel);
            if (pinned && live) try { live.send(pinnedFrame(pin.n)); } catch { /* it comes again */ }
            return;
          }
          if (frame?.t === PINNED_FRAME) {
            const n = parsePinnedFrame(frame);
            if (n !== null) await this.options.events?.onPinReceipt?.(n);
            return;
          }
          if (frame?.t === EDIT_FRAME) {
            // Counted before it is read: a flood of malformed frames costs as much as one of edits.
            if (!agreed(this.supportsEdits, EDIT_CAPABILITY) || !this.editsReceived.take()) return;
            const edit = parseEditFrame(frame);
            if (!edit) return;
            const edited = await this.options.events?.onMessageEdit?.(edit), live = this.answerOn(channel);
            if (edited && live) live.send(editedFrame(edit.id, edit.e));
            return;
          }
          if (frame?.t === EDITED_FRAME) {
            const receipt = parseEditedFrame(frame);
            if (!receipt) return;
            await this.options.events?.onEditReceipt?.(receipt.id, receipt.e);
            // The same edit waiting on the DHT floor is not published again.
            await this.dht?.acknowledge(dhtEditId(receipt.id, receipt.e));
            return;
          }
          if (frame?.t === PAIRED_CALL_FRAME) {
            // Counted before it is read, as edits are: a contact's app that loops its signals runs the call only so often.
            if (!this.supportsCalls || !this.callsReceived.take()) return;
            const signal = parsePairedCallFrame(frame);
            // One already heard on an earlier session is not handed on again (`PairedCalls.heard`).
            if (signal && this.pairedCalls.heard(signal)) this.options.events?.onCallSignal?.(signal);
            return;
          }
          if (frame?.t === "ph") { if (this.supportsServices) this.pairedHttp?.handle(frame); return; }
          if (frame?.t === "paired-services") {
            if (!this.supportsServices) return;
            const services = servicesFromWire(frame.s);
            if (services) this.peerSays(channel, "paired-services", () => { if (!this.supportsServices) return; this.peerServicesOverride = services; this.options.events?.onPresence?.(this.presence); });
            return;
          }
          if (frame?.t === "paired-payments") {
            // A method this app does not know yet (a newer contact) is left out, not a reason to drop the list.
            if (!Array.isArray(frame.m) || frame.m.length > 16 || !frame.m.every(m => typeof m === "string")) return;
            const methods = new Set((frame.m as string[]).filter((m): m is PaymentMethodName => PAYMENT_METHODS.includes(m as PaymentMethodName)));
            const networks = frame.n === undefined ? null : parsePaymentNetworks(frame.n);
            this.peerSays(channel, "paired-payments", () => {
              this.peerPaymentMethods = methods;
              this.peerNetworks = frame.n === undefined ? null : networks ?? this.peerNetworks;
              this.emitPairingState();
            });
            return;
          }
          if (frame?.t === "paired-groups") {
            if (!Array.isArray(frame.v) || frame.v.length > 8 || !frame.v.every(v => Number.isSafeInteger(v) && v > 0)) return;
            const before = this.groupsSupport;
            if (!before && this.peerGroupsWereOn && frame.v.includes(1)) return;
            this.peerGroupVersions = frame.v as number[];
            if (this.groupsSupport) this.peerGroupsWereOn = true;
            if (this.groupsSupport !== before) this.options.events?.onGroupsSupport?.(this.groupsSupport);
            return;
          }
          if (typeof frame?.t === "string" && frame.t.startsWith("group-")) {
            if (this.groupsSupport) await this.options.events?.onGroupFrame?.(frame);
            return;
          }
          // A device link's own frames (WISP 06): handed on only under a capability both ends announced.
          if (this.options.deviceCapabilities) {
            const capability = deviceFrameCapability(frame?.t);
            if (capability) {
              if (this.supportsDevice(capability)) await this.options.events?.onDeviceFrame?.(frame as DeviceFrame);
              return;
            }
          }
          if (frame?.t === "paired-hold") {
            // The contact's latest word on held items; an older app never sends it and keeps its handshake offer.
            if (typeof frame.on !== "boolean" || (frame.top !== undefined && !(Number.isSafeInteger(frame.top) && (frame.top as number) >= 0))) return;
            const on = frame.on, top = frame.top as number | undefined;
            this.peerSays(channel, "paired-hold", () => {
              this.peerHoldOverride = on;
              // Not awaited: the owner may be picking up held items (from the contact's storage, seconds or more), and
              // every frame after this one would wait for it, the edits, texts and pings that keep this session alive too.
              void Promise.resolve(this.options.events?.onHold?.({ peerAllows: on, peerTop: top })).catch(() => {});
              this.emitPairingState();
            });
            return;
          }
          if (frame?.t === "paired-adapters") {
            if (!frame.descriptors || typeof frame.descriptors !== "object" || JSON.stringify(frame.descriptors).length > 4096) return;
            const descriptors = checkedDescriptors(frame.descriptors);
            await this.peerSays(channel, "paired-adapters", async () => {
              const transports = [...(this.paired?.peerTransports ?? [])] as PairedTransport[];
              const fallback = this.paired?.peerAllowsFallback ?? false;
              await this.options.events?.onTransportDiscovery?.(descriptors, transports, fallback);
              this.peerDescriptors = descriptors; this.peerTransports = transports; this.peerFallback = fallback;
            });
            return;
          }
          if (!frame || typeof frame.id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(frame.id)) return;
          // Counted before it is read; one past the window is not confirmed, so the contact's app sends it again.
          if (frame.t === "paired-message" && !this.takeMessage()) return;
          if (frame.t === "paired-message" && typeof frame.m === "string" &&
            utf8Encode(frame.m).length <= LIMITS.maxChatMessageBytes &&
            typeof frame.ts === "number" && Number.isSafeInteger(frame.ts) && frame.ts > 0) {
            // A bad preview is dropped, never the message (older apps ignore `pv` altogether).
            const preview = frame.pv === undefined ? undefined : parseLinkPreview(frame.pv, frame.m);
            // What the contact was typing arrived: it is not typing any more.
            this.typingReceiver.clear();
            // The same for a reply: one that does not hold is left out (older apps ignore `r`).
            const reply = frame.r === undefined ? undefined : readReply(frame.r, pairedReplyAuthor);
            // A hop count that is not one is left out: the message arrives as written here (older apps ignore `fw`).
            const forwarded = readForwarded(frame.fw);
            // A card that does not hold is left out: the message shows its text, as an older app shows it.
            const card = frame.sc === undefined ? undefined : readStatusCard(frame.sc);
            await this.options.events?.onMessage?.({ id: frame.id, text: frame.m, timestamp: frame.ts, via: "datalink", ...(preview && { preview }), ...(reply && { reply }), ...(forwarded && { forwarded }), ...(card && { card }) });
            const live = this.answerOn(channel);
            if (live) live.send(JSON.stringify({ t: "paired-received", id: frame.id }));
          } else if (frame.t === "paired-received") {
            this.messagesSent.answered(frame.id);
            // Counted from its receipt now, not a minute past its send: the room it waits for comes sooner.
            if (this.roomWake) { clearTimeout(this.roomWake); this.roomWake = null; if (this.paceRoom()) this.options.events?.onTextRoom?.(); }
            const timestamp = this.pairedPending.get(frame.id);
            if (timestamp !== undefined) {
              await this.options.events?.onMessageReceipt?.(frame.id);
              await this.dht?.acknowledge(frame.id);
              this.pairedPending.delete(frame.id);
            }
          }
        },
      });
      if (migration) {
        const entry: LinkCandidate = { channel, session: paired, binding, ...(migration.plan && { plan: migration.plan }), reject: migration.reject };
        if (this.candidate) this.contenders.push(entry); else this.candidate = entry;
      }
      else this.paired = paired;
      paired.start();
      return;
    }
    this.channel = channel;
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    this.httpClient = new HttpClient(channel);
    this.httpHost = new HttpHost(channel, this.options.getHostedHttpService, this.options.localFetch);
    const events = this.options.events ?? {};
    this.files = new FileTransfers(channel, {
      onIncoming: (file) => events.onFileIncoming?.(file) ?? null,
      onProgress: (id, transferred, direction) => events.onFileProgress?.(id, transferred, direction),
      onComplete: (id, direction) => events.onFileComplete?.(id, direction),
      onFailed: (id, reason, direction) => events.onFileFailed?.(id, reason, direction),
    });
    this.session.setDataLinkOpen(true);

    channel.onMessage = (data) => this.handleFrame(data);
    channel.send(
      encodeControl({
        t: "hello",
        v: PROTOCOL_VERSION,
        svc: servicesToWire(this.options.getServices() ?? []),
        nick: this.options.nick,
      }),
    );
    // Whatever was still waiting in Pkarr for the peer's next poll goes now.
    for (const message of this.session.takeUnacknowledged()) {
      channel.send(encodeControl({ t: "m", ts: message.t, m: message.m }));
    }
    this.options.events?.onPresence?.(this.presence);
    for (const waiter of this.openWaiters.splice(0)) waiter.resolve();
  }

  /**
   * Pings the paired peer; a session that stopped answering is closed, so it can be dialled again. A peer
   * that said in its offer that it answers pings counts from the open; any other counts once it answered
   * one (an app that never does is never cut off for it).
   */
  private startLiveness(channel: FrameChannel, peerAnswersPings = false): void {
    this.stopLiveness();
    this.peerAnswersPings = peerAnswersPings;
    // One ping at the open, not counted as missed: the round trip is known at once, not 15 s later.
    const ping = () => {
      this.sendPing(channel, true);
      this.awaitPong(channel);
    };
    if (peerAnswersPings) try { ping(); } catch { /* closing: the timer below finds out */ }
    this.livenessTimer = setInterval(() => {
      if (this.channel !== channel) { this.stopLiveness(); return; }
      if (this.peerAnswersPings && this.unansweredPings >= LIVENESS_MISSED_PINGS) { this.dropDeadSession(channel); return; }
      this.unansweredPings++;
      try { ping(); } catch { this.dropDeadSession(channel); }
    }, LIVENESS_PING_MS);
  }
  private stopLiveness(): void {
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.livenessTimer = null;
    this.heardFromPeer();
    this.unansweredPings = 0;
    this.peerAnswersPings = false;
    this.pingSentAt = 0;
    this.rtt = undefined;
    this.pingsSent = this.pongsHeard = this.rttPing = 0;
    this.appInFlight = [];
    this.appUnmarked = 0;
    for (const waiter of [...this.handledWaiters]) waiter.done(false);
  }
  /** Waits `PONG_WAIT_MS` for anything back on the session; with nothing, the contact's link packet is read now. */
  private awaitPong(channel: FrameChannel): void {
    // An app that never answers pings (an older one) would cost a read of the relays at each.
    if (!this.peerAnswersPings || this.pongWait) return;
    this.pongWait = setTimeout(() => {
      this.pongWait = null;
      if (this.channel !== channel || this.stopped) return;
      traceLink(this.myPubKeyZ32, "pong-late", { unanswered: this.unansweredPings });
      this.pongLate = true;
      this.session.pollNow();
    }, PONG_WAIT_MS);
  }
  /**
   * A text just went on the session: a ping follows it, and nothing back within `PONG_WAIT_MS` reads the relays now, as
   * for a liveness ping. The contact's app may have started again with this session left half-open here (an extension's
   * peer whose document went): the text went nowhere, and the contact's new packet was read only at the next liveness
   * ping, up to `LIVENESS_PING_MS` later, and 4 s after that (7-20 s from the send in process; 19-41 s in the extension).
   */
  private pingAfterText(channel: FrameChannel): void {
    if (!this.peerAnswersPings || this.pongWait) return;
    try { this.sendPing(channel, false); } catch { return; }
    this.awaitPong(channel);
  }
  /** `live`: a liveness ping, whose pong measures the round trip. */
  private sendPing(channel: FrameChannel, live: boolean): void {
    if (live) this.pingSentAt = Date.now();
    channel.send(JSON.stringify({ t: "paired-ping" }));
    this.pingsSent++;
    if (live) this.rttPing = this.pingsSent;
  }
  /**
   * Resolves once the contact's app handled every frame sent on this session so far: it answers a ping in the order
   * frames come (every app since 1.0), so the pong to one sent now says so, however slowly it handles them. A group
   * member's catch-up answer goes a slice at a time on it (`GroupSessionHooks.handled`). `false` when it cannot tell:
   * no session, or a contact that answers no ping. `"late"` with no answer within `HANDLED_WAIT_MS`: a contact that
   * answers pings is still handling what came before (a phone with a long history), not one that cannot say.
   */
  handled(): Promise<boolean | "late"> {
    const channel = this.channel;
    if (!channel || !this.peerAnswersPings || this.paired?.state.status !== "ready") return Promise.resolve(false);
    try { this.sendPing(channel, false); } catch { return Promise.resolve(false); }
    return new Promise(resolve => {
      const waiter = {
        ping: this.pingsSent,
        done: (exact: boolean | "late") => {
          clearTimeout(timer);
          const at = this.handledWaiters.indexOf(waiter);
          if (at >= 0) this.handledWaiters.splice(at, 1);
          resolve(exact);
        },
      };
      const timer = setTimeout(() => waiter.done("late"), HANDLED_WAIT_MS);
      this.handledWaiters.push(waiter);
    });
  }
  /** Frames the contact sent on this session that this app received and has not handled yet: 0 without a session. */
  framesWaiting(): number { return this.paired?.waiting ?? 0; }
  /** Something came back on the session: the ping's wait is over. */
  private heardFromPeer(): void {
    if (this.pongWait) clearTimeout(this.pongWait);
    this.pongWait = null;
    this.pongLate = false;
  }
  /**
   * The session runs on a native transport, its last ping went unanswered, and the contact's newer packet names another
   * endpoint for that transport: the contact's app started again (a web page reloading, as a device that takes the
   * profile does twice), and the endpoint this session runs on went with it, with nothing said. A browser's relay-only
   * Iroh closes nothing as a page goes, and QUIC notices only at its idle timeout (30 s): until then this side held a
   * session nothing answered, and the contact, whose key does not dial, waited for it to dial (a Use here said hello
   * into that session and gave up "unreachable", Omarchy 2026-10-05). The session is let go, and the new endpoint
   * dialled now, as when the session closes.
   */
  private restartedRedial(channel: FrameChannel, transport: NativeTransport): boolean {
    if (!this.pongLate || this.channel !== channel || this.paired?.state.status !== "ready") return false;
    traceLink(this.myPubKeyZ32, "restarted-redial", { transport });
    this.stopLiveness();
    this.disconnect();
    this.peerLost("restarted");
    return true;
  }

  private dropDeadSession(channel: FrameChannel): void {
    this.stopLiveness();
    if (this.channel !== channel) return;
    // Everything of the dead session goes (channel, peer connection), as a hang-up would.
    this.disconnect();
    this.peerLost("liveness");
  }

  /**
   * A live session ended without this side ending it (its channel closed, or its liveness gave up): tried again at
   * once, and the contact is watched closely for a while, since an app that went away is usually back in seconds.
   */
  private peerLost(why: string): void {
    if (this.stopped || this.leaving || this.yielding) return;
    traceLink(this.myPubKeyZ32, "peer-lost", { why });
    if (Date.now() < this.wokeUntil) { this.wokeUntil = 0; this.resumeAfterAbsence(); }
    const idleMs = this.options.watchPeerIdleMs ?? 0;
    this.lostUntil = Date.now() + Math.max(WATCH_PEER_MS, idleMs);
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    this.session.watchPeer(idleMs);
    this.maybeAutoConnect(this.presence);
  }

  /**
   * The contact said goodbye on the live session: its app is closing (and, often, starting again). The session ends now
   * rather than when liveness gives up, and the contact is watched closely: the side that dials does so once a newer
   * packet shows it back, the other looks fast for its dial or offer.
   */
  private peerDeparted(channel: FrameChannel): void {
    if (this.channel !== channel || this.stopped) return;
    traceLink(this.myPubKeyZ32, "peer-departed", {});
    this.departed = { packet: this.session.peerPresence.lastPacketAt, until: Date.now() + WATCH_PEER_MS };
    this.disconnect();
    this.peerLost("bye");
  }

  /**
   * The contact gave this session's listener up to another chat (`yieldEndpoint`): its app is still there, and its
   * record now lists the transport undescribed, so there is nothing to dial and no return to watch for. The session
   * ends now, and the chat reads the contact at its own pace; the contact dials once it takes a listener back. Taken
   * as a goodbye, it was watched as an app that quit: 89 reads of its key in the 2 minutes after a yield on the
   * Desktop, against 6 at the background pace (bug hunt, 2026-10-15). The side whose key dials waits for the contact's
   * next packet: dialled at once, the listener being given up took the dial and closed it, a goodbye-less loss watched
   * the same way (bug hunt, 2026-10-16).
   */
  private peerYielded(channel: FrameChannel): void {
    if (this.channel !== channel || this.stopped) return;
    traceLink(this.myPubKeyZ32, "peer-yielded", {});
    this.yielded = { packet: this.session.peerPresence.lastPacketAt, until: Date.now() + WATCH_PEER_MS };
    this.disconnect();
  }

  /**
   * A packet of the contact's not seen before, fresh, while nothing is live, soon after a live session ended: it is back
   * (its app restarted), so the wait that the attempts since built up is over, and the next dial goes now. Once per
   * loss: a contact that is there but unreachable publishes often, and the wait between attempts is what spares the
   * relays then.
   */
  private peerPacketArrived(presence: PeerPresence): void {
    const before = this.peerPacketSeen;
    this.peerPacketSeen = presence.lastPacketAt;
    if (!before) { this.leftAsThisStarted(presence); return; }
    if (presence.lastPacketAt === before || !presence.online || this.dialing || this.channel) return;
    if (!this.options.pairing?.credentials.peerKey || Date.now() - presenceSeenAt(presence) >= EXPECT_PEER_MS) return;
    if (Date.now() > this.lostUntil) return;
    this.lostUntil = 0;
    traceLink(this.myPubKeyZ32, "peer-back", {});
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    this.backDial = true;
  }

  /**
   * The first packet of the contact's read since this link started is the one it leaves as it quits (it does not
   * advertise), put moments ago: both apps stopped and start again together (two bots a service manager restarts, a host
   * that reboots). The one that stopped first was live then and resumes; this one's session had ended on its goodbye, so
   * it does not, and read as any contact away, the resumed app's offer waited for the background pace (35 s on the
   * relays, bug hunt 2026-11-14). Watched instead as a contact that just left a live session is (`peerLost`).
   */
  private leftAsThisStarted(presence: PeerPresence): void {
    if (!presence.lastPacketAt || presence.online || this.dialing || this.channel) return;
    if (!this.options.pairing?.credentials.peerKey || !this.options.params.profile) return;
    if (Date.now() - presenceSeenAt(presence) >= EXPECT_PEER_MS) return;
    this.peerLost("left-as-this-started");
  }

  /**
   * This app is going away (it quits, the page closes): the contact hears it on the live session now, rather than when
   * its liveness gives up about a minute later, and watches for this app to come back. Older apps drop the frame (it
   * carries no id). Synchronous, so it goes before anything else an app does on its way out. `quitting`: the app itself
   * quits (the Desktop app, a CLI daemon), not a web page that may be reloading: only then is a contact's call still
   * ringing here declined.
   */
  depart(options: { quitting?: boolean } = {}): void {
    // Going: nothing is dialled or answered from now on, whatever the contact does in the moments left.
    this.leaving = true;
    if (!this.channel || this.paired?.state.status !== "ready") return;
    traceLink(this.myPubKeyZ32, "depart", {});
    // A call still on is hung up first: the goodbye ends the contact's session, so a hang-up after it never arrives,
    // and the contact's call went on until its media gave up (half a minute).
    this.endCall({ declineRinging: options.quitting === true });
    try { this.channel.send(JSON.stringify({ t: "paired-bye" })); } catch { /* closing already: the contact's liveness finds out */ }
  }

  /**
   * The call on in this chat is hung up on the live session, as its person would (`PairedCalls.hangUp`); with
   * `declineRinging`, a contact's call still ringing here is declined too. For a link about to stop (the app goes, the
   * chat is deleted): a hang-up after its session ends never arrives. Whether a hang-up went.
   */
  endCall(options: { declineRinging?: boolean } = {}): boolean {
    if (!this.channel || this.paired?.state.status !== "ready") return false;
    const hangUp = this.supportsCalls ? this.pairedCalls.hangUp(options) : null;
    if (hangUp) try { this.channel.send(JSON.stringify(hangUp)); } catch { /* closing already */ }
    this.leaveHangUp();
    return hangUp !== null;
  }

  /**
   * A link made just now for a peer that is about to show up (a group's entry session): look fast for a while.
   * `awaited`: nothing reaches the peer until this link reads it (the edge to a member just let in): its reads go on the
   * relays' floor meanwhile (`LinkSession.expectPeer`).
   */
  expectPeer(awaited = false): void {
    this.session.expectPeer(awaited);
  }

  /** The peer's packet is at hand without a relay (a member of the group carried it, `CarriedTransport`): read it now. */
  look(): void {
    this.session.lookNow();
  }

  private reconnectAfterKnock = false;

  /**
   * Someone is here again (the chat was opened, the window came back): look now, and try at once rather
   * than after the wait between failed attempts. `network` / `returned`: the device's network came back or the app
   * returned from the background. `reconnect`: this chat is open on screen and dials now, whatever its key or cached presence.
   */
  wake(params: { network?: boolean; returned?: boolean; reconnect?: boolean } = {}): void {
    if (params.network || params.returned) { this.dht?.networkBack(); this.session.networkBack(); this.networkBack(); }
    else if (params.reconnect) this.clearTransientPairingError();
    this.autoConnectFailures = 0;
    this.lastAutoConnectAt = 0;
    this.session.pollNow();
    if (this.channel) {
      // The session may have died while the app was away, and its transport not have noticed yet: its end, now or in
      // the next seconds (a ping it does not answer), is the absence's, and the chat resumes as after a restart.
      this.wokeUntil = Date.now() + WAKE_LOST_MS;
      this.probeAfterWake(this.channel);
    } else {
      this.resumeAfterAbsence();
      // The side that does not dial makes sure the other one sees it here, fresh, unless it just did:
      // a second packet right behind the first is one relays hold back for seconds.
      if (!this.session.publishedRecently(RECENTLY_PUBLISHED_MS)) void this.session.refreshAdvertisement();
      if (params.reconnect && this.canReconnectOnWake()) this.autoDial();
      else {
        if (params.reconnect && this.resumeWaits()) {
          this.reconnectAfterKnock = true;
        }
        this.maybeAutoConnect(this.presence);
      }
    }
  }

  private canReconnectOnWake(): boolean {
    if (this.stopped || this.leaving || this.yielding || this.streamBlocked || this.keyStopped || this.securityRejected) return false;
    if (!this.options.autoConnect || !this.options.params.profile || !this.options.pairing?.credentials.peerKey || this.takenFromUs) return false;
    if (this.channel || this.dialing || this.dataLink.state !== "idle" || !this.anythingToDial()) return false;
    const lastPacketAt = this.session.peerPresence.lastPacketAt, now = Date.now();
    if (this.departed && lastPacketAt === this.departed.packet && now < this.departed.until) return false;
    if (this.yielded && lastPacketAt === this.yielded.packet && now < this.yielded.until) return false;
    if (this.resumeWaits()) return false;
    return true;
  }

  /**
   * A dial still waits for the native endpoint the resume names to start: `RESUME_WAIT_MS` from the start. A clock set
   * back since ends the wait: counted to a time saved before the step, it held the chat's dial for as long as the
   * clock went back, the offer 398 s after a restart whose clock was set five minutes back (bug hunt, 2026-12-12).
   */
  private resumeWaits(): boolean {
    if (!this.resuming || this.resuming === "webrtc/1" || this.endpoints.has(this.resuming)) return false;
    const since = Date.now() - this.resumeWaitFrom;
    return since >= 0 && since < RESUME_WAIT_MS;
  }

  /**
   * Back in front with no session, after one was live: the contact likely did not notice this app go (a phone puts a
   * backgrounded app to sleep without a word), and reads this chat at its slow pace (30 s on the relays in the
   * background), so an offer or a fresh packet of this side's waited about that long for it. The chat resumes as after a
   * restart (WISP 100, "Back after a restart"): this side dials whatever its key, on the transport it was live on, and
   * knocks on the contact's other transports as its offer goes out, which reaches the contact at once.
   */
  private resumeAfterAbsence(fromWake = true): void {
    const transport = this.lastLiveOn;
    // A contact that said it was going did notice: it dials or offers when it is back, as after any goodbye.
    if (!transport || this.resuming || this.departed || !this.options.pairing?.credentials.peerKey || !this.options.params.profile || this.deliveryMode === "dht") return;
    if (fromWake) this.lastLiveOn = undefined;
    this.resuming = transport;
    this.resumingWoke = true;
    // A knock goes once per attempt (`knockedEarly`, by epoch), and a session that the contact closed leaves the epoch
    // as it was: the knock of an earlier return would count for this one, and none went from the second on.
    this.knockedEarly = -1;
    traceLink(this.myPubKeyZ32, "wake-resume", { transport });
    if (transport !== "webrtc/1") { this.resumeWaitFrom = Date.now(); this.resumeKnocked = false; return; }
    // The session's close was heard just before the wake, and this side answers the contact's offer already: it knocks
    // meanwhile, as an app back after a restart does.
    if (this.dataLink.state === "answering" && this.answeringEpoch === this.connectionEpoch) {
      const epoch = this.connectionEpoch;
      setTimeout(() => this.maybeKnockAnswering(epoch), 0);
      return;
    }
    // Or its answer went out while it was away, and connects still: given a moment, then let go for the resume's dial.
    if (this.dataLink.state === "connecting" && this.answeringEpoch === this.connectionEpoch) {
      const epoch = this.connectionEpoch;
      setTimeout(() => this.dropAnswerAfterWake(epoch), WAKE_ANSWER_GRACE_MS);
      return;
    }
    // Or it dialled at that close: its offer is out already, and becomes the resume's, so its knock goes now.
    const offered = this.offered;
    if (!offered || offered.resume || offered.epoch !== this.connectionEpoch || !this.offerOut && !this.dialing) return;
    this.resuming = undefined;
    this.resumingWoke = false;
    offered.resume = true;
    offered.woke = true;
    // Still gathering: the race is scheduled once it is out, and knocks then (`scheduleRace`).
    if (!this.dialing) setTimeout(() => this.maybeKnockEarly(offered.epoch), 0);
  }

  /** The answer of `epoch`, made while the app was away, has not connected since the wake: the resume dials instead. */
  private dropAnswerAfterWake(epoch: number): void {
    if (epoch !== this.connectionEpoch || this.channel || this.stopped || this.resuming !== "webrtc/1") return;
    if (this.dataLink.state !== "connecting" || this.answeringEpoch !== epoch || this.offered?.epoch === epoch) return;
    traceLink(this.myPubKeyZ32, "wake-answer-dropped", {});
    this.dataLink.abandon();
  }

  /** A name or picture the contact said, once it is one (reading it costs little; saving it is what counts). */
  private peerSaysOfItself(channel: FrameChannel, kind: "paired-nick" | "paired-avatar", frame: Record<string, unknown>): void {
    let read: () => void;
    if (kind === "paired-avatar") {
      const avatar = sanitizeAvatar(frame.a);
      if (avatar === undefined) return;
      read = () => this.options.events?.onPeerAvatar?.(avatar);
    } else {
      // Something that is not text clears what is shown, and is not said as a removal.
      const nick = sanitizeNick(frame.n) ?? null, said = typeof frame.n === "string";
      read = () => {
        if (said) this.options.events?.onPeerNick?.(nick);
        if (nick !== this.peerNickOverride) {
          this.peerNickOverride = nick;
          this.options.events?.onPresence?.(this.presence);
        }
      };
    }
    this.peerSays(channel, kind, read);
  }
  /**
   * Something the contact said that this side saves, read within its window: past it the newest waits for room on this
   * session (handed on unawaited then), so the last word still counts. What `read` returns when read at once is returned.
   */
  private peerSays(channel: FrameChannel, kind: PeerSaidKind, read: () => void | Promise<void>): void | Promise<void> {
    const held = this.peerSaid[kind];
    if (!held.timer && held.window.take()) return read();
    held.read = read;
    if (held.timer) return;
    const due = () => {
      held.timer = null;
      if (this.channel !== channel || !held.read) { held.read = null; return; }
      if (!held.window.take()) { held.timer = setTimeout(due, held.window.wait()); return; }
      const next = held.read;
      held.read = null;
      void Promise.resolve(next()).catch(() => {});
    };
    held.timer = setTimeout(due, held.window.wait());
  }
  /** What the contact said of itself and was still waiting goes with the session: the next one says it again. */
  private dropPeerSaid(): void {
    for (const said of Object.values(this.peerSaid)) {
      if (said.timer) clearTimeout(said.timer);
      said.timer = null; said.read = null;
    }
  }

  /** A ping on the session right after a wake, with `PONG_WAIT_MS` for its answer: none, and the session is dead. */
  private probeAfterWake(channel: FrameChannel): void {
    if (!this.peerAnswersPings || this.paired?.state.status !== "ready") return;
    this.unansweredPings++;
    try { this.sendPing(channel, true); } catch { this.dropDeadSession(channel); return; }
    if (this.pongWait) clearTimeout(this.pongWait);
    this.pongWait = setTimeout(() => {
      this.pongWait = null;
      if (this.channel !== channel || this.stopped) return;
      traceLink(this.myPubKeyZ32, "wake-unanswered", {});
      this.dropDeadSession(channel);
    }, PONG_WAIT_MS);
  }

  private detach(): void {
    if (this.channel && this.paired?.state.status === "ready") this.lastLiveOn = this.activeBinding?.transport ?? "webrtc/1";
    this.stopLiveness();
    const wasNative = !!this.activeBinding;
    this.applicationOpen = false;
    this.dht?.setLive(false);
    // A replacement still authenticating may yet carry the chat. Without one, the session a plan meant to move is
    // gone, and so is the plan: its dial must not go on and open a session of its own, or settle the next one. Its
    // target goes too, or the chat's native listeners are held (`canReleaseEndpoint`) until the contact is back.
    // With no change under way, a WebRTC attempt beside the native session is the contact's offer answered over the
    // session it held (`rtcOverHeld`), back after a crash: it carries the chat once open. Closed with the dead session,
    // the contact's app waited out its offer's 90 s. So is an answer to the offer the contact's packet carries, change
    // or not: that offer came on the relays, from the contact's app back after it ended mid-change (`signalOut`).
    const answering = this.dataLink.answeringOfferTs;
    const relayAnswer = answering !== null && answering === this.peerOfferTs();
    if (!this.candidate) { this.cancelCandidate((!!this.switcher.pending || !!this.rtcCandidateWaiter) && !relayAnswer); this.switcher.stop(); this.transitionTarget = this.transitionError = undefined; }
    this.activeBinding = undefined;
    this.paired?.stop();
    this.paired = null;
    this.pairedPending.clear();
    this.httpHost?.closeAll();
    this.httpClient?.close();
    this.files?.closeAll();
    this.pairedFiles?.closeAll();
    this.pairedFiles = null;
    this.pairedHttp?.close();
    this.pairedHttp = null;
    this.channel = this.httpHost = this.httpClient = this.files = null;
    this.leaveHangUp();
    this.peerServicesOverride = null;
    this.peerNickOverride = null;
    this.dropPeerSaid();
    this.sessionCapabilities.reset();
    this.typingSender.reset(); this.typingReceiver.clear();
    this.endStatusSession();
    this.appsSuspended();
    this.emitFilesSession();
    this.peerGroupsWereOn = false;
    if (this.peerGroupVersions) { this.peerGroupVersions = null; this.options.events?.onGroupsSupport?.(false); }
    this.session.setDataLinkOpen(false);
    if (wasNative) this.options.events?.onDataLinkState?.("idle");
    this.options.events?.onPresence?.(this.presence);
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.openWaiters.splice(0)) waiter.reject(error);
  }

  private handleFrame(data: string | Uint8Array): void {
    if (typeof data !== "string") {
      const chunk = decodeChunk(data);
      if (!chunk) return;
      if (chunk.kind === CHUNK_KIND.requestBody) this.httpHost?.handleChunk(chunk);
      else if (chunk.kind === CHUNK_KIND.responseBody) this.httpClient?.handleChunk(chunk);
      else this.files?.handleChunk(chunk);
      return;
    }

    const frame = decodeControl(data);
    if (!frame) return;
    switch (frame.t) {
      case "hello":
      case "svc": {
        const services = servicesFromWire(frame.svc);
        if (services && this.channel) this.peerSays(this.channel, "svc", () => { this.peerServicesOverride = services; this.options.events?.onPresence?.(this.presence); });
        break;
      }
      case "m":
        if (!this.takeMessage()) break;
        this.options.events?.onMessage?.({ text: frame.m, timestamp: frame.ts, via: "datalink" });
        break;
      case "call": {
        // Counted before it is read and none handed on twice, as on a paired session (`paired-call`).
        if (!this.callsReceived.take()) break;
        const signal = heardCallSignal(frame.s, Date.now());
        if (this.pairedCalls.heard(signal)) this.options.events?.onCallSignal?.(signal);
        break;
      }
      case "req":
        this.httpHost?.handleRequest(frame);
        break;
      case "res":
        this.httpClient?.handleResponse(frame);
        break;
      case "file":
        this.files?.handleFile(frame);
        break;
      case "pay-req":
        this.options.events?.onPaymentRequest?.({
          id: frame.id,
          timestamp: frame.ts,
          amount: { value: frame.v, asset: frame.u },
          memo: frame.memo,
          endpoints: frame.e,
        });
        break;
      case "pay":
        this.options.events?.onPayment?.({
          id: frame.id,
          timestamp: frame.ts,
          requestId: frame.rid,
          amount: { value: frame.v, asset: frame.u },
          memo: frame.memo,
          endpoint: frame.e,
        });
        break;
      case "pay-res":
        this.options.events?.onPaymentResult?.({ id: frame.id, ok: frame.ok, credited: frame.v, error: frame.err, ...(frame.c ? { closed: true } : {}) });
        break;
      case "rst":
        if (frame.d === "q") this.httpHost?.handleReset(frame);
        else if (frame.d === "s") this.httpClient?.handleReset(frame);
        else this.files?.handleReset(frame);
        break;
      case "ping":
        try {
          this.channel?.send(encodeControl({ t: "pong", ts: frame.ts }));
        } catch {
          // channel closing
        }
        break;
      case "pong":
        break;
    }
  }
}
