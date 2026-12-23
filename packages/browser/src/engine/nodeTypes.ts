import type { FedimintSdk } from "./paymentAdapters/fedimintSdk";
import type { ProviderRegistry } from "./paymentAdapters/providers/registry";
import type { ProviderHost, ProviderPlatform } from "./paymentAdapters/providers/types";
import type { EngineApi } from "../shared/rpc";
import { testSwitch } from '../shared/features';
import { RatchetBox } from "@ghostly/core";
import { REQUESTS_PER_MINUTE } from "@ghostly/core";
import { type AppFrameEvent } from "@ghostly/core";
import { APPS_CAPABILITY, BUTTONS_CAPABILITY, STATUS_CARD_CAPABILITY, checkStatusCard, withRequestOptions, type StatusCard } from "@ghostly/core";
import { type TypingActivity } from "@ghostly/core";
import { LIVENESS_MISSED_PINGS, LIVENESS_PING_MS } from "@ghostly/core";
import { isZ32Key } from "@ghostly/core";
import { type PushRequest } from "@ghostly/core";
import { CapsExchange } from "@ghostly/core";
import { pairedMessageFrame, type WireReply, PeerProofs, type PaymentMethodName } from "@ghostly/core";
import { DEFAULT_RELAYS, GhostLink, type GhostLinkEvents, utf8Encode, type IncomingMessage, CarriedTransport, identityFromSeedB64, type DataLinkState, type LinkParams, type LinkStatus, type LocalFetch, type PkarrTransport, type PollIntervals, type PeerPresence, type PairingProgress, type PairingState, type NativeEndpoint, type NativeTransport, type PairedTransport } from "@ghostly/core";
import type { AppRangeAsk, AttentionEvent } from "../shared/rpc";
import { type StoredFile } from "../shared/idb";
import { type DeviceGateView } from "../devices/gate";
import { isRefusalId } from "../shared/refusals";
import { storedSize } from "../shared/storedFiles";
import type { EngineState, LinkView, MessageDetails, MessageFile, GroupP2PCallSignalIn, GroupView, Settings, StoredLink, StoredMessage, StoredPin } from "../shared/types";
import { type MessageChanges } from "../shared/messageChanges";
import { pairedWireReply } from "../shared/replies";
import { isJoinNotice } from "../shared/edits";
import type { WalletRemoval } from "../shared/walletRemoval";
import { type StoragePort } from "./db";
import type { ProfileKeyHome } from "./profileEncryption";
import { TransportLog } from "./transportLog";


/**
 * How long a chat waits, on average, before listening again after its HyperDHT relay went away. Each app draws its own
 * wait within half of it either side: a relay that restarts closes every app's socket at once, and with one fixed wait
 * they all came back in the same instant, more listens than its one HyperDHT node sends out in time.
 */
export const RELAY_RETRY_MS = 30_000;

/**
 * The group frames a blocked contact's chat drops (`setContactBlocked`): its invitation, and its accept of one made
 * before the block, which would let it into the group; and the chain and welcome of its group, which would let me into
 * its own by an invitation I accepted before the block. A group both are in already goes on (its signaling, a leave).
 */
export const BLOCKED_GROUP_FRAMES = new Set(["group-invite", "group-accept", "group-chain", "group-welcome"]);

/** What a blocked contact's chat is not sent: my accept of its invitation (pressed, or said again), which asks into its group. */
export const BLOCKED_GROUP_SENDS = new Set(["group-accept"]);

/**
 * A chat's relayed HyperDHT listener went with the relay connection (`relayHolds`): for this long the chat keeps first
 * claim on a listener, and another chat does not take the slot it held. A socket closed with no close reaching the relay
 * (a network switch, a NAT that forgot it) leaves the old connection holding the chat's key until the relay's ping drops
 * it, 30 to 60 s (55 s measured), and the relay refuses the key to the new connection meanwhile: chats with free keys
 * took every slot, and the chats used most stayed without a listener until each was used again. The relay's worst ping
 * drop plus a margin.
 */
export const RELAY_HOLD_MS = 90_000;

/** How often such a chat tries to listen again within that time, while the relay still refuses its key. */
export const RELAY_HOLD_RETRY_MS = 10_000;

/** Native listeners an app may hold per transport (the Desktop's Rust Iroh allows eight, `paired_transport.rs`). */
export const NATIVE_SLOTS = 8;

/**
 * Iroh's listeners where it is the browser build (the web app, the extension, the CLI): Rust's eight are not its limit.
 * Each is a WebSocket to its relay and about 0.2 MiB: a phone-sized Chromium page held 128 of them, and the public
 * relays took sixteen started one after another, as the queue here starts them (six of sixteen started at once were
 * refused). 1:1 chats hold eight of them at most, as before: the rest is room for group links. HyperDHT keeps eight
 * there too: a page's listeners share one WebSocket to its relay, which drops a client past sixteen listens (device
 * links listen there as well).
 */
export const IROH_WEB_SLOTS = 16;

/**
 * The same where none of its Iroh relays is n0's (a relay of the person's own, or Ghostly's): measured on a lab
 * `iroh-relay` 1.3, a Chromium page (phone-sized too) and the CLI each held 128 with none refused, started one after
 * another or all at once, at about 0.2 MiB and one WebSocket each, and the relay about 30 KiB each. Half of that:
 * Firefox opens 200 WebSockets at most, and a listener dialling a contact on another relay opens one more. 1:1 chats
 * hold half of them at most.
 */
export const IROH_WEB_OWN_RELAY_SLOTS = 64;

/** Of a transport's listeners, the ones a group's links never hold: 1:1 chats keep that room. */
export const CHAT_NATIVE_SLOTS = 4;

/**
 * What a group's links (edges, entry sessions) may hold of a transport's listeners where one side has no WebRTC (WISP
 * 902 § Transports). It is also the least of the group links' budget of connections on an app with no WebRTC (`peerRoom`).
 */
export const GROUP_NATIVE_SLOTS = NATIVE_SLOTS - CHAT_NATIVE_SLOTS;

/** The same, of Iroh's listeners where it is the browser build. */
export const GROUP_IROH_WEB_SLOTS = IROH_WEB_SLOTS - CHAT_NATIVE_SLOTS;

/** How often a group link that found no free native slot tries again, and the first wait of a listener that failed to start. */
export const NATIVE_RETRY_MS = 15_000;

/** The longest a chat or a group link whose native listener failed to start waits before trying again (its wait doubles up to it). */
export const NATIVE_FAILED_MAX_MS = 5 * 60_000;

/** "Clear all data": how long taking things back from the network may hold up the clear, in all. */
export const CLEAR_WITHDRAW_MS = 6_000;

/**
 * The app stopping right after the admin replaced a community's link (or turned it off), before any edge took that
 * change: how long it waits for one. Without it every member kept letting people in with the old link until the
 * admin's app ran again.
 */
export const LINK_OUT_MS = 5_000;

/**
 * How soon the chat on screen tries again for a native slot when every one was busy (each dialling, or carrying a
 * session): a dial to a contact that is not there ends within its 20 s timeout, and leaves its slot free until the next.
 */
export const ACTIVE_SLOT_RETRY_MS = 3_000;

/**
 * Every native listener taken, each by a chat live over it: the chat in use (on screen, or a text going or coming in
 * it) takes the one of the chat whose session has gone unused longest, once that is this long (no text, receipt,
 * typing, reaction or file; never with a call on). It is also how long a listener taken that way is kept from going
 * straight back: a session that just started has been unused for none of it, and one still dialling is not taken from.
 */
export const NATIVE_HOLD_MS = 2 * 60_000;

/**
 * A chat paired in this run takes a held native listener as a chat in use does, until it has gone live once, for this
 * long after the pairing (`LiveLink.pairedAt`): long enough for its failed-start retries (`retryNative`) to find a chat
 * gone quiet for `NATIVE_HOLD_MS`.
 */
export const PAIRED_TAKES_MS = 10 * 60_000;

/**
 * A 1:1 chat whose contact has not been seen this long (no packet that says it is online, no session, no text either
 * way, not on screen) lets its HyperDHT listener go: hyperdht keeps an announced listener reachable by pinging three DHT
 * nodes every 3 s, about 62 requests a minute, for a contact who is not there to dial it. It listens again as soon as
 * the contact is seen online (its next packet read: half a minute at most at the background pace), a text goes either
 * way, the chat is opened, or the contact's packet cannot be read (the relays out of reach: no read would say it is
 * back); its transport key is kept. A contact gone a little while (an app restarted, a laptop asleep for a few
 * minutes) finds it as before.
 */
export const NATIVE_GONE_MS = 10 * 60_000;

/** How often the chats are looked at for that (`releaseGoneListeners`). */
export const NATIVE_GONE_CHECK_MS = 15_000;

/** The transport that lets a gone contact's listener go: the one whose waiting costs the network (`NATIVE_GONE_MS`). */
export const GONE_TRANSPORT: NativeTransport = "hyperdht/1";

/**
 * A group not on screen keeps one edge (`groupEdgesByRank`): when its listener has been up this long and the member
 * has not answered (no session, and its packet says it holds no listener here, or it is away), the group keeps the
 * next one instead (WISP 902 § Transports).
 */
export const GROUP_ANCHOR_ANSWER_MS = 20_000;

/** How long an edge passed over that way ranks after the others, before the group tries it again. */
export const GROUP_ANCHOR_PASSED_MS = 5 * 60_000;

/** How often the edges groups keep are looked at for that (`groupAnchorsAnswered`). */
export const GROUP_ANCHOR_CHECK_MS = 5_000;

/**
 * How long a chat live when the app last ran may take to be live again before that stretch counts as over
 * (`TransportLog.notBackAfterRestart`): past the contact's liveness bound (three pings missed), the session it held is
 * gone too. Shorter, an app started twice in quick succession would not knock the second time on a contact still
 * holding the session.
 */
export const RESUME_SPENT_MS = LIVENESS_PING_MS * (LIVENESS_MISSED_PINGS + 1);


export const DEFAULT_SETTINGS: Settings = {
  online: true,
  nick: "",
  relays: DEFAULT_RELAYS,
  iceServers: [],
  mints: [],
  mintsInitialized: false,
};


/** How many deleted ids a link remembers: enough to outlast what a peer republishes. */
export const MAX_DELETED_IDS = 500;

/** A link's `removedRefs` with `ref`, the newest `MAX_DELETED_IDS`. */
export const withRemovedRef = (refs: readonly string[] | undefined, ref: string) => [...(refs ?? []).filter(r => r !== ref), ref].slice(-MAX_DELETED_IDS);

/**
 * A 1:1 chat's `deletedIds` with `id`. Full (`MAX_DELETED_IDS`), the oldest of the side that has the most goes (the one
 * just noted's own on a tie), as a group's removed ids by author (`withRemovedId`): my deletions, as many as I make,
 * never push out an id of the contact's, so a copy of theirs that comes again stays deleted, nor theirs one of mine.
 */
export const withDeletedId = (ids: readonly string[] | undefined, id: string) => {
  const next = [...(ids ?? []), id];
  if (next.length <= MAX_DELETED_IDS) return next;
  const theirs = (row: string) => row.startsWith("peer_");
  const peer = next.filter(theirs).length;
  const side = peer * 2 === next.length ? theirs(id) : peer * 2 > next.length;
  next.splice(next.findIndex(row => theirs(row) === side), 1);
  return next;
};

/**
 * A card that went on the DHT floor or into a hold goes again live (`restoreCards`) only for the newest this many
 * messages of a chat, sent within this long: an old chat's cards are not worth a burst of edits.
 */
export const CARD_RESTORE_MOST = 50;

export const CARD_RESTORE_MS = 7 * 24 * 60 * 60_000;

/**
 * A look for those cards reads the chat's whole history, so a chat starts one at a time, at most once this often: a
 * contact that says `edit/1` again and again on a session gets one look now and one more after the gap, whatever the count.
 */
export const CARD_RESTORE_EVERY_MS = 30_000;

/** Maximum unresolved reply quotes (`replyTo` without `messageId`) retained and persisted per chat or group. */
export const UNRESOLVED_QUOTES_MAX = 500;

/** `CARD_RESTORE_EVERY_MS` as the looks read it (tests shorten it). */
export const cardRestoreTiming = { everyMs: CARD_RESTORE_EVERY_MS };

/**
 * A round trip that moved is shown at once, and written to disk by itself (relaxed, no disk sync of its own) at most
 * this often: a 15 s sample on an internet path moves by 10 ms most of the time. A power cut loses at most this much
 * of the round trip's drift, never a row; any other change to the story writes the latest round trip with it.
 */
export const RTT_SAVE_MS = 5 * 60_000;

/** A reaction said on the live session and not confirmed is said again after this long. */
export const REACTION_RESEND_MS = 30_000;

/** An edit the DHT packet cannot carry, in a chat that goes live (`editMessage`): kept, it waits for the live session. */
export const DHT_EDIT_WAITS = "Too long for the DHT packet as an edit: it goes when you are live.";

/** A text within 256 bytes the DHT packet cannot carry, in a chat that goes live (`sendChatText`): it waits for the live session. */
export const DHT_TEXT_WAITS = "Too long for the DHT packet: it is sent when you are live.";

/** How long a deleted chat's session stays up once the ends of its moving files, or its call's hang-up, are said, so they get there (as a yield's goodbye). */
export const FILES_END_MS = 300;

/** A link event that only asks something and acts on nothing: a deleted chat's link may still ask it (`whileChat`). */
export const ASKS_ONLY: ReadonlySet<string> = new Set(["onFileRoom"]);


/**
 * A chat's link events, acted on only while `current` says the link is still the chat's. A deleted chat's link stays
 * up a moment to say the ends of its files (`removeLink`): what it hears meanwhile (a text, a reaction, a pin, a
 * payment, a call signal) is not taken. Each handler the chat has stays there, so the link offers what it offered.
 */
export function whileChat(events: GhostLinkEvents, current: () => boolean): GhostLinkEvents {
  return Object.fromEntries(Object.entries(events).map(([name, handler]) => [name,
    typeof handler !== "function" || ASKS_ONLY.has(name) ? handler
      : (...args: unknown[]) => current() ? (handler as (...args: unknown[]) => unknown)(...args) : undefined])) as GhostLinkEvents;
}

/** A chat's reactions shown on the chat list before the one shown now, kept to show again when that one is taken back. */
export const REACTION_NOTES_KEPT = 8;

/**
 * The newest facts the pages heard of (`feedback`), kept so the same one is not heard twice: past this many the oldest
 * goes, or a contact's reactions (each one a new fact) would grow it for as long as the engine runs.
 */
export const FEEDBACK_KEPT = 4096;

/** A second press of one message's buttons waits this long (WISP 406 · Message Buttons). */
export const BUTTON_PRESS_MS = 1_000;

/**
 * The most cards of mine whose `once` presses are kept (`ChatOps.cardPresses`), as many as the presses paced
 * (`pressedAt`): past it the card pressed longest ago goes, read again from the history at its next press.
 */
export const CARD_PRESSES_MAX = 500;


export interface LiveLink {
  /** The chat's layer-0 capability record exchange (WISP 03); paired chats only. */
  caps?: CapsExchange;
  transportErrors?: Partial<Record<PairedTransport, string>>;
  discoveryError?: string;
  proofs?: PeerProofs;
  proofError?: string;
  pairing?: PairingState;
  pairingProgress?: PairingProgress;
  stored: StoredLink;
  myPubKeyZ32: string;
  link: GhostLink | null;
  status: LinkStatus;
  dataLink: DataLinkState;
  presence: PeerPresence;
  lastMessageAt: number;
  peerAck: number;
  lastSyncAt: number;
  poll: LinkView["poll"];
  /** Its first read ended, whatever it found: a read after it is no first sync under way. */
  firstReadDone?: boolean;
  files: LinkFiles;
  /** The files of mine said on the DHT floor and not seen there yet, by floor id; read once in a run (`floorFilesOf`). */
  floorFiles?: Promise<Map<string, string>>;
  /**
   * Something of mine left the DHT floor while no link ran (`withdrawFromFloor`), and its envelope may still be on the
   * relays: the chat's next link puts its first envelope out at once, not after the start's quiet (`STARTUP_QUIET_MS`).
   */
  floorReplace?: boolean;
  /** The chat's connection story (paired chats), made from `stored.transportLog` on first use. */
  transportLog?: TransportLog;
  /** When a round trip alone last wrote the story to disk (`noteRtt`), and whether one shown since is not on disk yet. */
  rttSavedAt?: number;
  rttUnsaved?: boolean;
  /** The round trip the last state carried (`viewOf`): one within `RTT_STEP_MS` of it posts no state (`noteRtt`). */
  rttPosted?: number;
  /** A group's entry session whose admission is done: it closes once its data link does (`GroupsHost.entryDone`). */
  entryDone?: boolean;
  /** A group's edge whose session in this run is kept as its `edgeLiveSince` (`noteEdgeLive`). */
  edgeSessionNoted?: boolean;
  /** A group's edge: when its link started in this run (`startEdge`), which a resume's "Reconnecting…" is bounded by (`edgeView`). */
  edgeStartedAt?: number;
  /** A private group's edge: its Pkarr transport, which members carry packets for (WISP 902 § Signaling through members). */
  carried?: CarriedTransport;
  /**
   * A chat paired in this run (`pinPeer`) that has not gone live since: when it was paired. It takes a held native
   * listener as a chat in use does (`ensureNativeEndpoints`), for `PAIRED_TAKES_MS`: it was in use only while its
   * invite was on screen, and a CLI daemon's chat stopped being on screen once paired, so it never took one as the
   * chats holding them went quiet.
   */
  pairedAt?: number;
  /** When this chat last took a native listener from an idle live session (`ensureNativeEndpoints`), by transport. */
  nativeTakenAt?: Partial<Record<NativeTransport, number>>;
  /** A group's edge: when its native listener last came up, by transport (`groupAnchorsAnswered`). */
  nativeUpAt?: Partial<Record<NativeTransport, number>>;
  /**
   * A 1:1 chat: when its contact was last seen online in this run (a packet that said so, read here), or when the chat
   * started in this run before that (`contactGone`).
   */
  onlineSeenAt?: number;
  /**
   * A 1:1 chat whose HyperDHT listener was let go (or not started) because its contact is gone (`releaseGoneListeners`),
   * until it listens again.
   */
  goneListener?: boolean;
  /** A group's edge: when the member's packet last said, in this run, which transports its app runs here (`_tr`). */
  peerSaidAt?: number;
  /** The mini-apps this side has open in this chat (chat app id to version), for this run (`apps/1`, WISP 1200). */
  appsOpen?: Map<string, string>;
  /** The public key of `stored.participationSeed`, derived once for that seed (`participationKeyOf`). */
  participationKey?: { seed: string; key: string };
  /**
   * The chat's ratchet (WISP 4xx): one per chat for as long as the engine runs, shared by the DHT floor and held items,
   * so its one lock covers both, a link started again included.
   */
  ratchet?: RatchetBox;
  /**
   * The messages of mine that wait for the live link and go from `sendWaiting` (`waitsForLive`), by their id. Read from
   * the chat's history once in a run (with the chat, at the start), then kept as they are stored (`storeNewMessage`).
   */
  waitingSends?: Promise<Set<string>>;
  /**
   * The messages of mine whose card is due to go again live (`cardDue`, `restoreCards`), by their id. Read from the
   * chat's history once in a run (with the chat, at the start), then kept as rows come due and go.
   */
  cardsDue?: Promise<Set<string>>;
  /**
   * When the contact's newest message over the DHT was sent (`GhostLinkOptions.lastSeenTimestamp`): from the chat's
   * history read at the start, then kept as they are stored (`storeNewMessage`). A link started again needs no history.
   */
  pkarrSeenAt?: number;
}


/** When the contact's newest message over the DHT in these was sent (`LiveLink.pkarrSeenAt`). */
export const pkarrSeenAt = (messages: readonly StoredMessage[]): number =>
  messages.reduce((max, m) => (m.sender === "peer" && m.via === "pkarr" ? Math.max(max, m.sentAt ?? m.timestamp) : max), 0);


/** A file or a payment request of mine that waits for the chat to be live (a text that waits is its outbox's). */
export const waitsForLive = (m: StoredMessage) => m.sender === "me" && m.delivery === "waiting" && (!!m.file || !!m.paymentId);


/** A message of mine whose card went as its text alone and is due to go again live (`restoreCards`). */
export const cardDue = (m: StoredMessage) => m.sender === "me" && (m.cardRestore ?? m.buttonsRestore) === "due";


/** A message of mine not yet terminal in the outbox (`Outbox.recover`). */
export const isOutboxPending = (m: StoredMessage): boolean =>
  m.sender === "me" && m.via !== "hold" && (m.delivery === "sending" || m.delivery === "sent" || m.delivery === "queued" || m.delivery === "waiting");


export const byMessageTimeAndId = (a: StoredMessage, b: StoredMessage): number =>
  a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);


/**
 * A row id of the contact's own in a 1:1 chat: not the note a contact request carried (the chat's first row on the side
 * that accepted it, before the contact's joined line), nor a line of this app's about their payment (`shared/refusals.ts`).
 */
export const contactRowId = (id: string) => id.startsWith("peer_") && !id.startsWith("peer_contact_") && !isRefusalId(id);


/** A row of the contact's own (`contactRowId`) in the words of the chat's joined line. */
export const contactJoinRow = (m: StoredMessage) => m.sender === "peer" && contactRowId(m.id) && isJoinNotice(m.text);


/** Bounded recent-message window read per 1:1 chat at start (`restoreChat`), and cap when extending across the resend window. */
export const CHAT_BOOT_WINDOW = 256;

export const CHAT_BOOT_MAX_ROWS = 1024;


/**
 * Whether a 1:1 chat holds a row of the contact's in the joined line's words (`contactJoinRow`) other than `except`:
 * oldest first, a page at a time.
 */
export async function contactJoinRowStored(storage: StoragePort, linkId: string, except: string): Promise<boolean> {
  for (let after: { timestamp: number; id?: string } = { timestamp: -Infinity }; ;) {
    const page = await storage.getMessagePageAfter(linkId, { limit: 64, after });
    if (page.messages.some((m) => m.id !== except && contactJoinRow(m))) return true;
    const last = page.messages[page.messages.length - 1];
    if (!page.more || !last) return false;
    after = { timestamp: last.timestamp, id: last.id };
  }
}


/** This side's participation key in a chat: derived from its seed once, not at every state built. */
/** A read of the contact's packet that found it as the last one did: online the same, the same packet, name and services. */
export const samePresence = (a: PeerPresence, b: PeerPresence): boolean => a.online === b.online && a.lastPacketAt === b.lastPacketAt
  && a.seenAt === b.seenAt && a.nick === b.nick && JSON.stringify(a.services) === JSON.stringify(b.services);


export function participationKeyOf(live: LiveLink): string | undefined {
  const seed = live.stored.participationSeed;
  if (!seed) return undefined;
  if (live.participationKey?.seed !== seed) live.participationKey = { seed, key: identityFromSeedB64(seed).pubKeyZ32 };
  return live.participationKey.key;
}


/** What one peer has sent us, so it can neither fill the disk nor reuse an id. */
export interface LinkFiles {
  /** Received bytes stored, plus those announced by transfers still in flight. */
  receivedBytes: number;
  /** Wire ids already used on this link, in either direction. */
  wireIds: Set<string>;
  /** Transfers in flight from the peer, by wire id. */
  incoming: Map<string, { localId: string; size: number }>;
  /** files/2 message ids taken since the app started, by the wire id of the file whose message it is. */
  messageIds?: Map<string, string>;
}


export function emptyLinkFiles(): LinkFiles {
  return { receivedBytes: 0, wireIds: new Set(), incoming: new Map() };
}


/** Rebuilds the per-link file bookkeeping from what is stored. */
export function linkFilesFrom(linkId: string, files: StoredFile[], messages: StoredMessage[]): LinkFiles {
  const result = emptyLinkFiles();
  // Files stored before ids had a direction: the chat message says who sent them.
  const fromPeer = new Set(messages.flatMap((m) => (m.sender === "peer" && m.file ? [m.file.id] : [])));
  for (const file of files) {
    // Said on the DHT floor, its offer not come yet (WISP 403 § Files): the offer must still find its id free.
    if (file.announced && !file.wire3) continue;
    const legacy = !file.direction;
    result.wireIds.add(file.wireId ?? file.id.slice(linkId.length + 1));
    // files/3 transfers count in the file desk, which knows which were taken without asking.
    if (file.wire3) continue;
    if (file.direction === "in" || (legacy && fromPeer.has(file.id))) result.receivedBytes += storedSize(file);
  }
  return result;
}


export interface SpareInvite { mine: LinkParams; inviteKey: ReturnType<typeof identityFromSeedB64>; inviteCode: string; madeAt: number; warmedAt?: number }

/** A spare invite is warmed again this often while it waits, and handed out only between these ages. */
export const SPARE_INVITE_WARM_EVERY_MS = 4 * 60_000;

/**
 * The spare that replaces one handed out is warmed this long after, not in the second the new chat is made: its two
 * packets spent a pairing's requests while it signals, and in a burst of invites the next chat came too soon to take
 * it anyway. Three pairings in a minute are the whole of a page's relay budget (2026-09-27).
 */
export const SPARE_INVITE_WARM_AFTER_TAKE_MS = 30_000;

export const SPARE_INVITE_MIN_AGE_MS = 6_000;

/**
 * At start (and back online), writes that can wait go this long after the chats' and groups' first packets: the spare
 * invite's warm-up, a chat's first control envelope, its capability record (once the chat's native endpoints are up).
 * A daemon back with two chats and two groups spent 25 of pkarr.pubky.org's 30 requests a minute on writes in its
 * first 11 s, and read nothing more for the rest of the minute, the others' answers included (bug hunt r7a, 2026-09-29).
 */
export const STARTUP_QUIET_MS = 15_000;

/** At start, how long links start in one task before the page gets the thread back (`startNow`). */
export const START_SLICE_MS = 10;

/**
 * How many chats live when this app last ran resume at once (`ResumeTurns`): the relays' per-minute budget
 * (`REQUESTS_PER_MINUTE`) over the requests an offer/answer round costs a chat (a read, an offer or answer, a read for
 * the answer: 3). All 50 of a daemon's chats at once, none got through a round in the first minute; 10 at a time get
 * through it in seconds, and the line moves on. More at once can spend the minute again: 12 at a time had 7 of 50
 * back after 5 min in one run of two, against 40 at 10 (engine test, one relay).
 */
export const RESUMES_AT_ONCE = Math.floor(REQUESTS_PER_MINUTE / 3);

/** How long the wallets' changes gather into one view of them (`walletChanged`). */
export const WALLET_CHANGE_MS = 50;

/** How often the shared services' request counts may send a state while contacts use them (`hostedService`). */
export const REQUEST_COUNTS_MS = 1_000;

export const SPARE_INVITE_MAX_AGE_MS = 15 * 60_000;

/** How far before this clock a warm packet is dated (`warmKey`): further than a contact's clock is ever behind. */
export const WARM_DATED_BACK_MS = 24 * 60 * 60_000;


/** How long a removal waits for a wallet's rail to claim what was already paid to it (tests shorten it). */
export const removalTiming = { claimMs: 30_000 };


/** Why a removal needs the person's confirmation: what it holds, what it still waits for, and what confirming means. */
/** `label`: what goes, as a noun ("Testnet Cashu wallet", "Testnet Lightning card “Home”"). */
export function lossRefusal(label: string, removal: WalletRemoval): string {
  const { held, awaiting } = removal;
  const holds = held === "unknown" ? `Ghostly could not read what the ${label} holds.` : held.empty ? "" : `The ${label} holds ${held.text}.`;
  const listed = awaiting.slice(0, 3).map((i) => i.text.charAt(0).toLowerCase() + i.text.slice(1)).join("; ") + (awaiting.length > 3 ? `; and ${awaiting.length - 3} more` : "");
  const waits = awaiting.length ? `${holds ? " It" : `The ${label}`} still waits for money: ${listed}.` : "";
  const lost = holds && awaiting.length
    ? `${held === "unknown" ? "anything in it becomes" : "they become"} unreachable without its backup, and that what is paid to it afterwards is lost,`
    : holds ? `${held === "unknown" ? "anything in it becomes" : "they become"} unreachable without its backup`
    : "what is paid to it after it is removed is lost";
  return `${holds}${waits} Confirm that ${lost} to remove it.`;
}


/**
 * The engine's links by id, with each group's (edges and entry sessions) kept apart: finding one group's walks only
 * its own, not every chat and every other group's edge (a community frame passed on, typing, each hub pick, each view).
 * A link's group is set when it is made and never changes; the lists keep the order the links came in.
 */
export class LinkMap extends Map<string, LiveLink> {
  private readonly byGroup = new Map<string, Map<string, LiveLink>>();

  override set(id: string, live: LiveLink): this {
    // `stored?`: a test's stand-in link may have none.
    const before = super.get(id)?.stored?.group, groupId = live.stored?.group;
    if (before && before !== groupId) this.unindex(before, id);
    super.set(id, live);
    if (groupId) {
      const group = this.byGroup.get(groupId);
      if (group) group.set(id, live);
      else this.byGroup.set(groupId, new Map([[id, live]]));
    }
    return this;
  }

  override delete(id: string): boolean {
    const group = super.get(id)?.stored?.group;
    if (group) this.unindex(group, id);
    return super.delete(id);
  }

  override clear(): void {
    this.byGroup.clear();
    super.clear();
  }

  /** One group's links, edges and entry sessions, in the order they came. */
  ofGroup(groupId: string): Iterable<LiveLink> {
    return this.byGroup.get(groupId)?.values() ?? [];
  }

  private unindex(groupId: string, id: string): void {
    const group = this.byGroup.get(groupId);
    if (group?.delete(id) && !group.size) this.byGroup.delete(groupId);
  }
}


export function newLiveLink(stored: StoredLink, lastMessageAt: number, files = emptyLinkFiles()): LiveLink {
  return {
    stored,
    myPubKeyZ32: identityFromSeedB64(stored.seedB64).pubKeyZ32,
    link: null,
    status: "offline",
    dataLink: "idle",
    presence: { online: false, lastPacketAt: 0, services: null },
    onlineSeenAt: Date.now(),
    lastMessageAt,
    peerAck: 0,
    lastSyncAt: 0,
    poll: { polling: false, nextAt: 0, interval: 0 },
    files,
  };
}


/** What a host may replace. The defaults are what a browser can do on its own. */
export const PAYMENT_METHODS: PaymentMethodName[] = ["cashu", "lightning", "arkade", "usdt", "bark", "bitcoin", "fedimint", "spark"];


/** How a host makes a native endpoint for a transport: from a seed, and for Iroh the relays the person chose, if any. */
export type NativeFactory = (seedB64: string, options?: { relays?: string[] }) => Promise<NativeEndpoint>;


export interface NodeOptions {
  /**
   * The native transports this app runs itself (the Desktop: Iroh and HyperDHT over its sidecars). Default: a
   * browser's, which is HyperDHT through the relay in `Settings.hyperdhtRelay`, when one is set.
   */
  nativeTransports?: Partial<Record<NativeTransport, NativeFactory>>;
  /**
   * The host's own Iroh (`nativeTransports["iroh/1"]`, the Desktop's) homes on the Iroh relays it is given: the
   * person's from Settings, Network, which then shows them here as in a browser. Absent: it homes on its own defaults.
   */
  nativeIrohRelays?: boolean;
  /**
   * Run Iroh in the page (web app, extension): the wasm build, relay only, on the relays in the settings
   * (WISP 102). It loads when a chat first starts an endpoint, not with the app.
   */
  irohWeb?: boolean;
  /**
   * The only Iroh relays the in-page Iroh homes on, whatever the settings say: a private network or a test (the CLI's
   * `GHOSTLY_IROH_RELAYS`). Absent: the settings' relays, else the public defaults.
   */
  irohRelays?: readonly string[];
  /**
   * Whether the in-page Iroh may dial a contact through the relay it names, by where that relay's name resolves now
   * (irohWeb.ts `publicRelay`). The CLI passes one that takes public addresses only; a page has no resolver.
   */
  irohPublicRelay?: (relay: string) => Promise<boolean>;
  /** Reactions on 1:1 chats (`react/1`, WISP 401 § Reactions). Default on; off only stands in for an older app in tests. */
  reactions?: boolean;
  /**
   * Whether the app-side `companion-sync/1` peer (`deviceOps.companion`) runs inside `GhostlyNode`. Default `true` on
   * browser, Desktop, and extension clients; `false` in the CLI daemon, where `ghostly companion` is the single CLI
   * companion runtime.
   */
  enableAppCompanion?: boolean;
  /**
   * Mini-apps in 1:1 chats (`apps/1`, WISP 1200 § In a chat): offered on paired sessions, and the `app*` calls. Default:
   * `APPS_ENABLED` (on from release 1.2). A host that runs no mini-app (the CLI, the extension, the Android app) pins it to false
   * whatever the flag says, and its app calls are refused as "not on this client"; tests turn it on. `"wire"` is a host
   * that runs no mini-app and speaks an app's messages itself (a bot, WISP 1200 § A bot on the other side): `apps/1` is
   * offered and the chat calls (`appId`, `appOpen`, `appClose`, `appSend`) answer, whatever the flag says, with no store:
   * no installed app, no store read, no update check and no app storage, and those calls are refused as with false.
   */
  apps?: boolean | "wire";
  /**
   * Held items (WISP 404) are also read from plain HTTP on this machine: the e2e suite's local S3 server. Default off,
   * and off in every shipped app: a contact names those addresses.
   */
  holdLoopback?: boolean;
  /**
   * How a held item or manifest is read from the address the contact chose. Default: `fetch`. The CLI and Desktop pass
   * one that connects only to public addresses, which a page cannot check (it has no resolver).
   */
  holdFetch?: typeof fetch;
  /**
   * How an identity's proof and public data are read (WISP 300, PUBLIC-PROFILES.md) at the addresses a contact's proof
   * names. Default: `fetch`. The CLI and Desktop pass one that connects only to public addresses, which a page cannot check.
   */
  identityFetch?: typeof fetch;
  /**
   * How a group's call node is asked (WISP 602) at the origin the group's admin named. Default: `fetch`. The CLI
   * passes one that connects only to public addresses, which a page cannot check.
   */
  groupCallFetch?: typeof fetch;
  /**
   * A group call's pass may send its LiveKit client to `ws://` on this machine: the e2e suite's LiveKit. Default off,
   * and off in every shipped app: the group's node names that address.
   */
  groupCallLoopback?: boolean;
  /** How to reach Pkarr. Default: HTTP relays, the only way out of a browser. */
  transport?: PkarrTransport;
  pollIntervals?: PollIntervals;
  /** How to reach a shared local web app. Default: `fetch`, which needs the app's or the browser's consent. */
  localFetch?: LocalFetch;
  /**
   * How mini-apps and their stores are read (WISP 1200 § Stores), under the hosts and caps of `appFetch.ts`, which hold
   * whatever is passed here. Default: `fetch`. Tests pass their own.
   */
  appFetch?: typeof fetch;
  /**
   * The bundle this build carries for a built-in mini-app (WISP 1200 § Built-in apps): a file of the client itself.
   * Without it no built-in app is offered. The engine checks what it returns against the digest its list pins.
   */
  builtInApp?: (app: { publisher: string; name: string; digest: string }) => Promise<Uint8Array>;
  /** Create and connect the Ark, Bark, Spark and USDT wallets at start. Default: on; tests without a network turn it off. */
  automaticWallets?: boolean;
  /**
   * Every profile gets the default Mainnet wallets it does not have yet by itself (`DEFAULT_WALLETS`: the ones made in
   * one click), in the background, each kind once (see `WalletSetup`). Default: off. The apps turn it on, except under
   * test (the host decides, before the peer starts); the CLI and the unit tests never do.
   */
  defaultWallets?: boolean | (() => boolean | Promise<boolean>);
  /** Where this engine runs, for the wallet providers that only work on some platforms. Default: web. */
  platform?: ProviderPlatform;
  /**
   * The profiles of this storage are never on several devices (WISP 06 § Goals and non-goals): the CLI, whose profiles
   * are always `single`. No device state database is made or read for them. Default: off.
   */
  singleDevice?: boolean;
  /**
   * Where this profile's wrapped key record is kept, and its id (WISP 04, Encrypted profile, Unlock and lock). With a
   * record there, `start()` waits for `unlockProfile`: until the passphrase opens it, the engine reads no store, makes
   * no connection, no poll and no DHT read, and opens no wallet. No record: it starts at once, as before.
   */
  profileKey?: { home: ProfileKeyHome; profile: string };
  /**
   * Start in limited mode (WISP 06 § When a device checks): the device could not read which device is active, and the
   * person chose "Start anyway". It is the profile offline: history can be read and messages written, which wait.
   * Nothing is published, nothing is dialled, nothing is settled in hold storage, no wallet is opened and no admin
   * work is done, until `leaveLimited()` is called after the first good read. Default: off.
   */
  limited?: boolean;
  /**
   * When the read the active device made as a condition of starting said it is the active one (ms): a single-writer
   * wallet opens without another read while it is under 60 seconds old (WISP 06 § When a device checks).
   */
  turnReadAt?: number;
  /**
   * The read the active device of a device set makes as a condition of starting (WISP 06 § When a device checks), still
   * out: the engine starts with it in limited mode (`limited`), so the profile is read and shown at once, and its answer
   * starts the engine properly, keeps it limited, or stops it. Made by `devices/peer.ts`.
   */
  startCheck?: Promise<StartCheck>;
  /**
   * This app stays online, so it offers to be a hub of the private groups past 16 members it is in (WISP 902 · Group
   * Mesh § Hubs). Default: the Desktop app; the CLI says so itself; a browser tab only when the admin pins it.
   */
  staysOnline?: boolean;
  /**
   * Whether this app accepts the group invitations that come over this contact chat by itself (the CLI's `group auto on
   * --from`, `GroupsHost.autoJoins`): one that comes while 32 wait takes the place of another chat's. Default: none.
   */
  autoJoins?: (linkId: string) => boolean;
  /**
   * Whether this run tells its contacts by push that it came online (WISP 401 § Online notices), asked each time it
   * would. Default: yes, as an app does. The CLI says yes only in a daemon that says presence (`daemonPresence`): a
   * headless profile shows no dot, and a notice would tell more than the dot it hides.
   */
  onlineNotices?: () => boolean;
  /** How long a chat reads a contact that left a live session no slower than the idle pace (GhostLink `watchPeerIdleMs`): the CLI's daemon, `DAEMON_WATCH_PEER_IDLE_MS`. */
  watchPeerIdleMs?: number;
  /** How many chats live when this app last ran resume at once after a start (`RESUMES_AT_ONCE`); `Infinity`: all of them. */
  resumesAtOnce?: number;
  /**
   * How often a chat reads a contact that chose DHT only, on screen or not (GhostLink `dht.peerDhtPollMs`): the CLI's
   * daemon, where every chat is open, `ACTIVE_DHT_POLL_MS`. Absent: at the background pace off screen.
   */
  peerDhtPollMs?: number;
  /**
   * Tests only: group links behave as before they could go native (WISP 902 § Transports): WebRTC alone, no `_tr` read
   * or published, no native endpoint. A compatibility test runs this app as one from before against a current one.
   */
  webrtcGroupLinks?: boolean;
  /**
   * This app's WebRTC does not keep to the relay (the CLI's libdatachannel: with `iceTransportPolicy: "relay"` it still
   * checks from this machine's own sockets, and the contact sees its address). While Hide my IP from contacts is on, its
   * chats and group edges run no WebRTC, as an app with none: they go over the relayed transports (`contactRtc`).
   */
  webrtcIgnoresRelayOnly?: boolean;
  /**
   * The most WebRTC connections this app's groups and 1:1 chats hold at once (WISP 902 · Group Mesh § Hubs, Budget):
   * within it, the app is a hub of a private group only while that fits, and a group opens only the edges that fit.
   * Default: none. The Desktop app on a Mac says 40: WKWebView opens about 46 in one page, and the rest stay for calls.
   */
  peerBudget?: number;
  /** The Lightning and on-chain providers on offer. Default: the registry (tests pass their own). */
  providers?: ProviderRegistry;
  /** Desktop: the Tauri commands the providers that need them call (see `ProviderHost.invoke`). */
  invoke?: ProviderHost["invoke"];
  /** The Fedimint client. Default: the browser's (a module worker, the origin-private file system); the CLI passes its Node one, tests a fake. */
  fedimintSdk?: () => Promise<FedimintSdk>;
  /**
   * Whether paired chats offer `services/1`: this app serves granted local web apps and opens a contact's.
   * Default: everywhere but the web app, which can do neither (a tab has no way to reach localhost).
   */
  servicesSupport?: boolean;
  /**
   * Whether paired chats offer `calls/1`. Default: where the page has WebRTC. Ghostly Desktop on Linux says
   * itself: its calls run in GStreamer, and when that is missing, `callsUnavailable` says what to install.
   */
  callsSupport?: boolean;
  callsUnavailable?: string;
  /**
   * Leave the groups' sessions (edges, entry sessions, the admission and community timers) unstarted: a headless
   * one-shot that only talks to one chat, whose relay budget they would spend in seconds. What is stored stays as it is.
   */
  deferGroups?: boolean;
  /**
   * Leave the chats this run finds saved unstarted, and the edges of its groups; a chat made or joined in the run starts
   * as usual, a saved one once the command names it (`startDeferredChat`), a group's edges once the command names that
   * group (`startDeferredGroup`): a headless one-shot about one chat or one group, or that makes or joins a chat, whose
   * records the others' publishes would hold back for the relays' next minute.
   */
  deferChats?: boolean;
  /**
   * This run stays off the network whatever the `online` setting says: no chat or group starts, nothing is published
   * or read. A headless one-shot that only reads the store (`ghostly status`, `chat list`). Default: off.
   */
  offline?: boolean;
  /**
   * Whether the window this engine runs in is hidden (the web and desktop apps, whose engine runs in the page they
   * show: `createInPageHost`). While it is, the wallets' own timers ask their servers nothing, and catch up at the
   * next `wake`. Absent (the CLI, the extension's peer): they keep their pace whatever any page shows.
   */
  pageHidden?: () => boolean;
  /**
   * Posts a wake-up to a contact's push service (WISP 401 § Wake-up push) and answers its HTTP status. Default:
   * `fetch` from here, and when that is refused (a browser page: push services answer without CORS) the push
   * relay in the settings. Ghostly Desktop posts from Rust; the CLI's `fetch` has no CORS to refuse it.
   */
  pushSend?: (request: PushRequest) => Promise<number>;
  /**
   * How a Lightning address or LNURL service is asked (WISP 205 § Transport). Default: `fetch`, which in a page cannot
   * read where a redirect leads, so a service that redirects is refused there. Ghostly Desktop passes one that asks
   * from Rust when the service redirects, where every hop is checked before it is followed. The CLI passes one that
   * connects only to public addresses.
   */
  lnurlFetch?: typeof fetch;
  /**
   * Persistence backend for links, messages, indexed message queries, groups, services, and settings.
   * Defaults to `idbStoragePort` (IndexedDB); CLI and Desktop runtimes may inject a native SQLite + FTS5 port.
   */
  storage?: StoragePort;
}


export interface NodeEvents {
  onAttention?(event: AttentionEvent): void;
  onState(state: EngineState): void;
  onMessages(linkId: string, messages: StoredMessage[]): void;
  /** Only what changed in a chat's or group's history; without it, `onMessages` gets the whole history on each change. */
  onMessageChanges?(linkId: string, changes: MessageChanges): void;
  onCallSignal(linkId: string, signal: string): void;
  /** A member's WebRTC signal for this side's session in a private group's call (WISP 603), checked; never stored. */
  onGroupP2PCallSignal?(groupId: string, signal: GroupP2PCallSignalIn): void;
  /** A contact's mini-app frame in a 1:1 chat, already checked (`apps/1`, WISP 1200 § In a chat); never stored. */
  onAppFrame?(linkId: string, event: AppFrameEvent): void;
  /** The contact's app asks for a range of a file this side's app serves (`app-ranges/1`): a page answers with `appRangeAnswer`. */
  onAppRange?(linkId: string, range: AppRangeAsk): void;
  /**
   * An update check of the installed mini-apps ran (WISP 1200 § Updates), or one was installed, updated, uninstalled or
   * had its files fetched or dropped: the pages read them again, and stop those it stopped. `stores`: the stores changed
   * too (the check read them all again, or one was added, read again or removed), and the pages read them again as well.
   */
  onAppsChecked?(changed: { stores: boolean }): void;
  /**
   * The device state changed so that this engine may no longer run (WISP 06): another device took the turn. The state
   * is written; the pages show the standby screen and start again into the gate.
   */
  onDeviceGate?(gate: DeviceGateView): void;
}


/**
 * The Ghostly peer running in this browser: every link, the services it
 * shares, and the glue to IndexedDB. It owns nothing durable on the network;
 * when it stops, the peer is gone.
 */
/** A waiting file or request that went out: it shows like any other from now on (a file by its transfer). */
/** The contact's typing as the chat shows it: plain typing needs only `peerTyping`. */
/**
 * A 1:1 chat's pin as it is shown: one naming a message deleted for everyone (`removed`, or kept before it was marked,
 * by `removedRefs`) is unpinned (no `id`), its number kept. What an unpin goes by, so a pin shown gone is not removed
 * again.
 */
export function linkPinShown(stored: StoredLink): StoredPin | undefined {
  const pin = stored.pin;
  return pin?.id && (pin.removed || stored.removedRefs?.includes(pin.id)) ? { ...pin, id: "", messageId: undefined } : pin;
}


export function typingView(activity: TypingActivity | null): Pick<LinkView, "peerTyping" | "peerTypingKind" | "peerTypingStatus"> {
  return {
    peerTyping: true,
    ...(activity && activity.kind !== "typing" ? { peerTypingKind: activity.kind } : {}),
    ...(activity?.status ? { peerTypingStatus: activity.status } : {}),
  };
}


export function sentNow(message: StoredMessage): StoredMessage {
  const { delivery: _delivery, deliveryError: _error, resendUntil: _until, ...sent } = message;
  return sent;
}


/** How the active device starts, after its read at start: the whole engine, limited mode, or not at all (`gated`). */
export interface StartCheck { gated?: DeviceGateView; limited?: true; /** When the read that said this device is the active one was made. */ readAt?: number }


/** What a call refused in limited mode is answered with. */
export const LIMITED_MODE_ERROR = "Ghostly could not check which device is active yet. This works once it can.";


/**
 * What the pages may call in limited mode (WISP 06 § When a device checks): reading history, writing messages (they
 * wait), and the settings. Everything else is refused, whatever it would do: every wallet and payment call (no
 * wallet is opened), every group change (no admin work), every new chat, join, call and identity change (nothing is
 * dialled or published). A list of what is allowed, so a method added later is refused until someone decides.
 *
 * Deleting a message and sending one again are not on it: a delete withdraws the message's held item from hold
 * storage and its pending payment request from the payment desk, and limited mode has neither (no storage, no
 * wallet started). Done half, the item would still reach the contact. They work again once limited mode is left.
 */
export const LIMITED_MODE_METHODS: ReadonlySet<string> = new Set<keyof EngineApi>([
  "setActiveLink", "renameLink", "updateSettings", "disconnect",
  "sendMessage", "editMessage", "react", "pinMessage", "forwardMessages", "messageDetails", "messagePage", "chatsFound",
  "sendGroupMessage", "groupMessages", "statusCardIndex", "setTyping", "setGroupTyping", "setFastPoll", "exportLinks", "noteChats", "walletBackupReminder",
  // Presence and a set status: a settings write and a word on live sessions (none in limited mode), as typing.
  "setPresence", "setOwnStatus", "clearOwnStatus", "getOwnStatus",
  // Saved messages are marks on this device only, a settings record (`engine/saved.ts`): nothing is sent. Refused,
  // the Saved page stayed blank with no word and Save did nothing.
  "savedMessages", "saveMessage",
  // A restored copy whose read found a tombstone: only the person can start it as a profile of its own.
  "deviceRestoreStartOwn",
  "companionStatus",
]);


/** Thrown by the transport when something tries to publish in limited mode: a bug in a switch point, never a wait. */
export class LimitedModeError extends Error {
  constructor() {
    super("Nothing is published before the turn was read (limited mode)");
    this.name = "LimitedModeError";
  }
}


/**
 * A transport over `transport` with every publish refused while `limited()` says so. The engine's own switches keep
 * it from trying; this is the one place that cannot be forgotten, since every Pkarr record of a profile goes through
 * it. A transport of its own: the one given is shared by every engine of the app (a profile switch makes a new one
 * on the same transport), and must not keep this engine's refusal.
 */
export function refusingWhileLimited(transport: PkarrTransport, limited: () => boolean): PkarrTransport {
  const guarded = withRequestOptions(transport, {});
  guarded.publish = (identity, records, options) => (limited() ? Promise.reject(new LimitedModeError()) : transport.publish(identity, records, options));
  if (transport.publishPayload) guarded.publishPayload = (pubKeyZ32, payload, options) => (limited() ? Promise.reject(new LimitedModeError()) : transport.publishPayload!(pubKeyZ32, payload, options));
  return guarded;
}



/**
 * My key in an active group, and who is in it, from its one view. A received reaction, edit or pin reads it per frame:
 * built from every group's sorted views, a 256-frame catch-up in 10 communities of 256 took 11 s, not 1.1 s.
 */
export function membershipOf(group: GroupView | undefined): { me: string; members: ReadonlySet<string> } | undefined {
  return group?.status === "active" && group.myKey ? { me: group.myKey, members: new Set(group.members.map(m => m.key)) } : undefined;
}


/** The wire part of the ids the payment desk gives a contact's payment, request or refusal line (`peer_<this>`). */
export const PAYMENT_LINE_ID = /^(?:\d+(?:_refused)?|spent_[0-9a-f]{32})$/;


/**
 * `Settings.blockedContacts` as the engine keeps it: keys in their one spelling, each once. A list stored before
 * `setContactBlocked` checked its input may hold a key twice or words that are no key, which no Unblock could remove.
 */
export function blockedKeys(stored: unknown): string[] {
  return [...new Set((Array.isArray(stored) ? stored : []).filter(isZ32Key))];
}


/** A paired row's reply as it goes on the wire again (a resend, a hold). */
/** `localStorage["ghostly-test-no-edit"]`: this app offers no edit/1, as an older one (the e2e's old contact). A test build only. */

export function testNoEdit(): boolean {
  return testSwitch("ghostly-test-no-edit") === "1";
}



export function wireReply(message: StoredMessage): WireReply | undefined {
  return message.replyTo && pairedWireReply(message.replyTo);
}


/**
 * The chat is on the DHT by choice: this side's DHT only, or the contact's (its records say so). It goes live for
 * neither. `held`: this side's DHT only is a hold the host ends by itself (the CLI's `chat disconnect --hold`), so
 * only the contact's counts.
 */

export function dhtByChoice(live: LiveLink | undefined, held = false): boolean {
  return (!held && live?.stored.deliveryMode === "dht") || live?.link?.dhtDelivery?.peerMode === "dht";
}


/**
 * A status card a caller asks to send, by the sender's rule (WISP 405 · Status Cards), or why it cannot go. A removal
 * is only ever an edit of the card's own message (WISP 405 § Removing a card), never a message of its own.
 */

export function cardToSend(raw: unknown, edit = false): StatusCard | string {
  const checked = checkStatusCard(raw);
  if ("error" in checked) return `Status card: ${checked.error}`;
  if (checked.card.kind === "removed" && !edit) return "Status card: a removal is an edit of the card's message";
  return checked.card;
}


/** Whether a removal (WISP 405 § Removing a card) takes back the card this message of mine carries: its kind and id. */

export function removes(card: StatusCard, message: StoredMessage | undefined): boolean {
  return card.kind !== "removed" || (message?.sender === "me" && message.card?.kind === card.of && message.card.id === card.id);
}


/** The session capability a contact's app lists when it shows a card of this kind, so a restore edit reads as a card there. */

export function cardCapability(card: StatusCard): string {
  return card.kind === "buttons" ? BUTTONS_CAPABILITY : card.kind === "app" ? APPS_CAPABILITY : STATUS_CARD_CAPABILITY;
}


/** A received text's frame, and the envelope it came in when the DHT floor carried it. */

export function receivedTextDetails(paired: boolean, message: IncomingMessage): MessageDetails {
  const plaintextBytes = utf8Encode(message.text).length;
  if (message.via === "pkarr") {
    const p = message.packet, batch = message.batch;
    if (paired) return { wire: { frame: "_dm envelope", protocol: "dht-text/1", plaintextBytes, ...(p && { wireBytes: p.packetBytes }) },
      ...(p && { dht: { seq: p.seq, issued: p.issued, expires: p.expires, packetBytes: p.packetBytes, nonce: p.nonce, recordKey: p.recordKey, records: p.records } }) };
    return { wire: { frame: "_msgs record", protocol: "legacy/1", plaintextBytes, ...(batch && { wireBytes: batch.encryptedPayloadLength }) },
      ...(batch && { dht: { issued: batch.packetTimestamp, records: batch.rawRecordNames } }) };
  }
  if (!paired) return { wire: { frame: "m", protocol: "legacy/1", plaintextBytes } };
  return { wire: { frame: "paired-message", protocol: "chat/1", plaintextBytes, wireBytes: utf8Encode(pairedMessageFrame(message.id ?? "", message.timestamp, message.text, message.preview, undefined, message.forwarded, message.card)).length } };
}


/**
 * What a waiting file says on the DHT floor (WISP 403 § Files): its offer, as the live session would say it, minus
 * a video's poster. The bytes never go there.
 */

export function floorOffer(linkId: string, file: MessageFile) {
  return { wireId: file.id.slice(`${linkId}-out-`.length), name: file.name, size: file.size, mime: file.mime,
    ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) };
}


/** Local id of a file we send: the id on the wire is ours too, but lives in its own key space. */

export function outgoingFileId(linkId: string, wireId: string): string {
  return `${linkId}-out-${wireId}`;
}


/** The longest a timer waits (a later end is waited for in steps). */

export const TIMER_MAX_MS = 2 ** 31 - 1;


export const ACTIVE_TURN_JITTER_MS = 60_000;



export const HANDOFF_VERIFIER = "handoffVerifier";
