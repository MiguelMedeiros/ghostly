import { isZ32Key } from "./bytes";
import type { Identity } from "./identity";
import { createRelayPayload, newerPacket, openRelayPayload, parseRelayPayload, PKARR_FUTURE_SKEW_MS, readOwnRelayPayload, RELAY_PAYLOAD_MAX_BYTES, type GhostRecord, type SignedPacket } from "./pkarr";
import { BATCH_CAPABILITY_TTL_MS, BATCH_MAX_KEYS, BATCH_RESPONSE_OVERHEAD_BYTES, BATCH_WINDOW_MS, BatchCapabilityCache, batchResponseMaxBytes, encodeBatchRequest, isBatchKeyRefusal, isBatchUnsupportedStatus, parseBatchMaxKeysError, parseBatchResponse, type BatchCapabilityState, type BatchKeyResult } from "./relayBatch";
import { RelayBreaker, type DiscoveryStatus, type RelayBreakerOptions, type RelayFailure } from "./relayBreaker";
import { PUSH_CAPABILITY_TTL_MS, PUSH_COALESCE_MS, PUSH_CONNECT_TIMEOUT_MS, PUSH_MAX_KEYS_PER_CONNECTION, PUSH_RECONNECT_BASE_MS, PUSH_RECONNECT_MAX_MS, RelayPushSubscriber, type PushCapabilityState, type RelayPushCallback, type RelayPushDeliveryMeta, type RelayPushStateEvent, type RelayWebSocketLike, type WatchKeyOptions } from "./relaySubscribe";
import { DiscoveryBudgetError, isDiscoveryBudgetError, PublishFailedError, publishedNowhere, type DiscoveryChange, type PkarrRequestOptions, type PkarrTransport, type ServerTime } from "./transport";
import { linkTraceOn, traceLink } from "./linkTrace";
import type { TurnConditions, TurnSourceAnswer, TurnSourcePut } from "./turnRead";

/** Who asks, for the budget: a 1:1 chat's link comes before a group's, and both before background looks. */
interface Asker { background: boolean; group: boolean; urgent: boolean; door: boolean; write: boolean; signal: boolean; watch: boolean; watchWrite: boolean; departed: boolean; awaited: boolean; front?: boolean; resume: boolean; back: boolean; catchUp?: boolean; bell?: boolean }
const asker = (options: PkarrRequestOptions, write: boolean): Asker =>
  ({ background: !!options.background, group: !!options.group, urgent: !!options.urgent, door: !!options.door, write, signal: !!options.signal, watch: !!options.watch && !write, watchWrite: !!options.watch && write, departed: !!options.departed && !write, awaited: !!options.awaited && !write, front: !!options.front, resume: !!options.resume && !write, back: !!options.back, bell: !!options.bell && !write });
/** A 1:1 chat's request: neither a group's nor a background one. */
const isChat = (who: Asker): boolean => !who.background && !who.group;
/** A 1:1 chat's offer or answer, or its read for the answer to its offer: it may use the allowance (`SIGNALING_ALLOWANCE_SHARE`). */
const isChatSignal = (who: Asker): boolean => who.signal && isChat(who);
/** A 1:1 chat's read of a contact that just went away: a few may use the chat's allowance (`DEPARTED_READS`). */
const isDepartedRead = (who: Asker): boolean => who.departed && isChat(who);
/** A 1:1 chat's read of an invite this side made, its joiner due: a few may use the chat's allowance (`AWAITED_READS`). */
const isAwaitedRead = (who: Asker): boolean => who.awaited && isChat(who);
/** A request of the 1:1 chat on screen while it is not live: the other chats leave it part of the allowance (`FRONT_ALLOWANCE_SHARE`). */
const isFront = (who: Asker): boolean => !!who.front && isChat(who);
/** A group's edge looking fast for a signal (`GROUP_BURST_MS`). */
const isGroupUrgentRead = (who: Asker): boolean => who.group && who.urgent && !who.write && !who.background;
/**
 * A group edge's read for a member that went away from a live session and has not shown itself back (`WATCH_SHARE`).
 * A 1:1 chat's is not one: chats have their own reserve (`CHAT_RESERVE`), and a chat watching its contact must not wait
 * behind the edges that watch the same contact.
 */
const isWatch = (who: Asker): boolean => who.watch && who.group && !who.write;
/** A 1:1 chat's read of a contact that went away from a live session and has not shown itself back (`CHAT_WATCH_SHARE`). */
const isChatWatch = (who: Asker): boolean => who.watch && isChat(who);
/**
 * A group edge's request for a member that may be back: it may use the groups' allowance (`GROUP_SIGNALING_ALLOWANCE_SHARE`).
 * So may its reads of a member that was live when this app last ran, until one is answered (`resume`): its offer waits on them.
 */
const isGroupSignal = (who: Asker): boolean => who.group && !who.background && (who.signal || isWatch(who) || who.watchWrite || who.resume);
/** A group edge's read for the signal it waits for, the answer to its offer (`signal`): first on the floor (`ANSWER_READ_FIRST_MS`). */
const isGroupAnswerRead = (who: Asker): boolean => isGroupSignal(who) && who.signal && !who.write;
/** Such a read, as the budget weighs it (`ANSWER_READ_FIRST_MS`). */
const ANSWER_READER: Asker = { background: false, group: true, urgent: true, door: false, write: false, signal: true, watch: false, watchWrite: false, departed: false, awaited: false, resume: false, back: false };
/** A community member's way back to its group while it has no edge up: it may use its own allowance (`WAY_BACK_SHARE`). */
const isWayBack = (who: Asker): boolean => who.back && who.group && !who.background;
/** Watch reads that the same other limits hold take turns together: urgent or not, background or not; the chats' on their own. */
const watchLane = (who: Asker): string => (isChat(who) ? "chat" : `${+who.urgent}${+who.background}`);
/** A group's read that is not a background one: an edge's, a private group's knock poll (`GROUP_RATION_WINDOW_MS`). */
const isGroupRead = (who: Asker): boolean => who.group && !who.write && !who.background;
/**
 * A community door's read: its knock bell (`bell`, whether someone is coming in or not), its beacon and lobby while
 * someone comes in (`door`). It goes first when the minute frees a request (`DOOR_FIRST_MS`).
 */
const isDoorRead = (who: Asker): boolean => (who.door || !!who.bell) && !who.write;
/** A community door's read of its knock bell, someone coming in or not (`KNOCK_BELL_SHARE`). */
const isBellRead = (who: Asker): boolean => !!who.bell && who.background && !who.write;
/**
 * A read that takes its turn per key with the others (`READ_TURN_MS`): a background one, and a 1:1 chat's at any pace.
 * Not a community door's bell.
 */
const isTurnRead = (who: Asker): boolean => !who.write && !isDoorRead(who) && (who.background || !who.group);
/** A write that goes first once the budget frees a request (see `WRITE_FIRST_MS`): a chat's or a group's, never a background one. */
const firstWriter = (who: Asker): "chat" | "group" | null => (!who.write || who.background ? null : who.group ? "group" : "chat");
/**
 * A key's reads the budget holds back are traced (`read.held`) once in this long, a clock gone back aside. The Desktop
 * app's log takes every line and rotates at 2 MiB: a ~1 KB line at each held read, 100 a minute behind a community
 * door, pushed the pairing traces out of it in 13 minutes.
 */
const HELD_TRACE_MS = 60_000;
/**
 * At most this many `read.held` lines in `HELD_TRACE_MS`, across keys: one line a minute per key still wrote 100 a
 * minute with 100 keys held. The holds left out are counted in the next line (`unlisted`).
 */
const HELD_TRACE_LINES = 20;
/** Who asked, in words, for the link trace's tally of a relay's minute (`read.held`). */
const ASKER_FLAGS = ["door", "bell", "urgent", "signal", "watch", "watchWrite", "departed", "awaited", "front", "resume", "back", "catchUp"] as const;
const askerLabel = (who: Asker): string =>
  [who.write ? "write" : "read", who.background ? "background" : isChat(who) ? "chat" : "group", ...ASKER_FLAGS.filter((flag) => who[flag])].join(" ");
/** A key's turn neither asked nor read in the last minute: it is dropped, and asking again starts a new one (`TURNS_PRUNE_MS`). */
const staleTurn = (turn: { servedAt: number; askedAt: number }, now: number): boolean => now - Math.max(turn.askedAt, turn.servedAt) >= 60_000;
/** A key's turn among the reads in turn (`isTurnRead`). */
type KeyTurn = { servedAt: number; askedAt: number; waiting: boolean; who: Asker };
/** A key's place in the keys' order (`keyOrder`): gone once `keyTurns` holds another turn for it, or none. */
type TurnPlace = { key: string; turn: KeyTurn; servedAt: number };
type KeyOrder = { never: TurnPlace[]; read: TurnPlace[]; neverFrom: number; readFrom: number; sorted: boolean };
/** A key's place in the keys held back (`heldOrder`): gone once it is not held back since `since`. */
type HeldPlace = { key: string; since: number };
type HeldOrder = { places: HeldPlace[]; from: number; sorted: boolean };
/**
 * The times of `list` (oldest first) within the last `ms`. One dated after now, the device clock gone back since (an NTP
 * step, a clock that ran ahead fixed by hand), counts as of now: as just spent, not for as long as the clock went back.
 * Counted as they were, an hour's step back held every background read for 59 minutes, and a daemon with 50 contacts
 * away read 4 of them in the next 15 (bug hunt, 2026-11-07).
 * `list` itself when every time is already so (the usual case): `heldFor` reads eight lists at each request the budget
 * holds, and copying each twice was a third of the CPU of a daemon whose 200 contacts were away.
 */
const within = (list: number[], now: number, ms: number): number[] => {
  let kept = true;
  for (const at of list) if (at > now || now - at >= ms) { kept = false; break; }
  return kept ? list : list.map((at) => Math.min(at, now)).filter((at) => now - at < ms);
};

/**
 * Keys and when each was last set, those of the last minute: how many and the latest, without walking them all (the
 * chats that need a relay, `chatNeeds`). Each is set at the time it is set, so the sets come oldest first; a clock
 * gone back makes the later ones as of now.
 */
class RecentKeys {
  private readonly at = new Map<string, number>();
  /** Every set, oldest first, from `head`; one a later set or a delete replaced is skipped. */
  private order: [string, number][] = [];
  private head = 0;

  set(key: string, now: number): void {
    this.prune(now);
    this.at.set(key, now);
    this.order.push([key, now]);
  }

  delete(key: string): void {
    this.at.delete(key);
  }

  size(now: number): number {
    this.prune(now);
    return this.at.size;
  }

  /** When the key set last was, -Infinity with none in the last minute. */
  latest(now: number): number {
    this.prune(now);
    while (this.order.length > this.head) {
      const [key, at] = this.order[this.order.length - 1];
      if (this.at.get(key) === at) return at;
      this.order.pop();
    }
    return -Infinity;
  }

  /** The keys set in the last minute, oldest first. */
  *entries(now: number): Generator<[string, number]> {
    this.prune(now);
    for (let i = this.head; i < this.order.length; i++) if (this.at.get(this.order[i][0]) === this.order[i][1]) yield this.order[i];
  }

  /** Drops the keys set a minute ago or more. */
  private prune(now: number): void {
    if (this.order.length > this.head && now < this.order[this.order.length - 1][1]) {
      for (const [key, at] of this.at) this.at.set(key, Math.min(at, now));
      this.order = [...this.at].sort((a, b) => a[1] - b[1]);
      this.head = 0;
    }
    while (this.head < this.order.length) {
      const [key, at] = this.order[this.head];
      if (this.at.get(key) === at) {
        if (now - at < 60_000) break;
        this.at.delete(key);
      }
      this.head++;
    }
    if (this.head > 64 && this.head * 2 > this.order.length) {
      this.order = this.order.slice(this.head);
      this.head = 0;
    }
  }
}

/**
 * Public Pkarr relays. They are generic Pkarr infrastructure (an HTTP bridge to
 * the Mainline DHT), not a Ghostly backend: they only ever see signed,
 * encrypted packets. Every client uses this list: the browser clients read and
 * write through it, Ghostly Desktop writes to it (so browser contacts see its
 * packets) and reads from it only when "Also use Pkarr relays" is on. Adding a
 * relay is one line here; see docs/RELAYS.md for how one is chosen.
 */
export const DEFAULT_RELAYS = ["https://pkarr.pubky.org", "https://pkarr.pubky.app", "https://pkarr.miguelmedeiros.dev"];
/**
 * Relay lists that were the defaults once: a profile that still has one gets today's defaults. When a relay
 * joins `DEFAULT_RELAYS`, the list as it was goes here, so profiles on the old defaults move with it.
 */
export const PREVIOUS_DEFAULT_RELAYS: string[][] = [
  // Before pkarr.miguelmedeiros.dev joined (2026-10-17).
  ["https://pkarr.pubky.org", "https://pkarr.pubky.app"],
];

/** The defaults for `relays` when it is one of the old default lists, `relays` itself otherwise. */
export function currentRelays(relays: string[]): string[] {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((relay, i) => relay === b[i]);
  return PREVIOUS_DEFAULT_RELAYS.some((old) => same(old, relays)) ? [...DEFAULT_RELAYS] : relays;
}

/**
 * Requests this client allows itself per relay and minute. Relays limit by IP
 * (120 a minute when this was written) and one address is often shared by
 * several peers: two browser profiles, a tab and an extension, a household.
 */
export const REQUESTS_PER_MINUTE = 30;
/**
 * Of those, what background requests (`{ background: true }`: periodic looks at shared records, as a
 * community group's hub makes) may spend, counted on their own: the rest is kept for links, whose
 * signaling cannot wait, and a burst of signaling does not hold the background ones back afterwards.
 */
export const BACKGROUND_REQUESTS_PER_MINUTE = 20;
/**
 * Of the background share, what background writes may spend in a minute on a relay (10 of the 20): the rest is kept
 * for background reads. Those writes are mostly the upkeep of chats whose contacts are away (the link's heartbeat, the
 * DHT floor's keep-alive, the capability record), about one a minute for every two chats. A profile with 200 such chats
 * spent the share on them, and on one relay 147 of its 200 contacts were not read once in 25 minutes: a contact back
 * then went unnoticed (bug hunt, 2026-11-01). Upkeep held back goes when a request of this share frees.
 */
export const BACKGROUND_WRITES_SHARE = 1 / 2;
/**
 * A link's write the budget refused (its presence, its offer, its answer) goes first when the minute
 * frees a request: reads on that relay wait this long after the refusal. A link that polls fast for a
 * peer while its offer waits would otherwise take every request the minute frees, and the offer (the
 * only thing that peer is waiting for) would go out only once the polling slowed down, half a minute later.
 */
export const WRITE_FIRST_MS = 5_000;
/**
 * A community door's read (`door`: its knock bell, and its beacon and lobby while someone comes in) the budget refused
 * on a relay goes first there when the minute frees a request: the group edges' reads of members that went away
 * (`watch`), the groups' reads at a slow pace and the background reads wait this long after the refusal, while it is not
 * read. Nor does it wait behind the packets queued for that relay (`catchUpLater`). Writes, the chats' reads and the
 * reads of a link that signals (`urgent`: an edge's, the session that lets the joiner in) do not wait for it, and it
 * takes nothing past the minute: only the order changes. A door whose edges watched the members that had just left
 * (`WATCH_SHARE`) and offered to them spent each relay's minute on them (about three quarters of it), and took a freed
 * request only when its own read came first: its bell, read every 4 to 6 s, answered the packet from before the knock
 * 3 to 6 times in a row, and a joiner waited 18 to 23 s to be let in, 5 link joins in 24, against 3 to 8 s for the
 * others (CLI lab, 2026-11-17).
 */
export const DOOR_FIRST_MS = 5_000;
/**
 * A community door's reads of its knock bell (`bell`, every community together) go before the other background requests
 * on a relay, up to this share of its minute (10 on a relay of 30, 20 on one of 60, 1 on a relay of 5): neither the
 * background share nor the smaller one while a link signals (`BACKGROUND_WHILE_SIGNALING`) holds them back. They take
 * their part of the background share first, so the other background requests leave it to them, but not of the few
 * those keep while a link signals. Still within the relay's minute: the chats' reserve and a write waiting hold them
 * as any background read. A bell read past it is a background read as any. A knock is a person waiting; a beacon
 * republished or a lobby read can wait a minute. An app at the door of 8 communities reads 8 bells, each every 15 s
 * (`knockRecordsToRead`), among those communities' beacon writes and lobby reads, which spent each relay's background
 * share: the bell read was held back for minutes and answered the bell as it was before the knock, and a second
 * joiner, knocking while the first one's edges signaled, waited 1 to 2.5 minutes and more to be let in, against 4 to
 * 9 s with one to four communities (CLI lab, 2026-12-08).
 */
export const KNOCK_BELL_SHARE = 1 / 3;
/**
 * Once a 1:1 chat needs the relays (the budget refused one of its requests there, or it read urgently anywhere: it polls
 * fast for a signal due any moment), group requests and background ones leave it the last this many of each minute (more
 * for several chats, `CHAT_RESERVE_PER_CHAT`), for a minute. Groups that spend the whole budget spend it over the minute, so the chat then takes the next request that frees, within
 * seconds, and has room for what follows (the receipt). Waiting for a refusal was too late when a contact went away
 * from a chat and from groups at once: the chat and the groups' edges all watched fast for it, the edges spent both
 * relays' minute in 40 s, and the chat read the contact's offer half a minute late (2026-09-27). A chat with nothing
 * to wait for leaves groups the whole budget: a community door alone costs about 22 requests a minute, and a reserve
 * kept for any chat starved a new group's edges. The reserve is per chat: a chat that reads its contact at a slow pace
 * again (it is live) gives its part back at once. Kept for the minute, a daemon back after a restart with its chats
 * live in 18 s held a group's edge that had just missed its read for 48 s more (bug hunt r6a, 2026-09-29).
 */
export const CHAT_RESERVE = 10;
/**
 * …and more while several chats need the relays at once: this many requests each (a read, an offer or answer, the read
 * for the answer to it), up to `CHAT_RESERVE_MOST_SHARE` of the minute. Background requests leave it too, not the
 * groups' alone: the looks of chats whose contacts are not there, and their presence (upkeep, `LinkSession`). An app
 * opened while 30 of its 50 chats' contacts were online spent both relays' minute in its first second, on the presence
 * of the chats whose contacts were long gone, its groups' records and every chat's first read: 12 of the 30 offers and
 * answers went out, no read for an answer could, and 0 of the 30 chats were live 60 s after the start (bug hunt,
 * 2026-10-13).
 */
export const CHAT_RESERVE_PER_CHAT = 3;
/** The most of a relay's minute the chats' reserve takes, however many chats need it: the rest stays for everything else. */
export const CHAT_RESERVE_MOST_SHARE = 5 / 6;
/**
 * A 1:1 chat's signaling (a new offer or answer, and its reads for the answer to its offer, `signal`) may go over a
 * relay's minute by this fraction of it: 6 on a relay of 30, 12 on one of 60, 1 on a relay of 5 (relay.pkarr.org and
 * pkarr.miguelmedeiros.dev allow 10), and never more than that in any minute; its reads leave the last of those to a write. Everything else still stops at
 * the limit. The minute before a chat leaves DHT only can be spent by then (the pairing, the texts over the DHT), and
 * its offer or answer, the one thing the contact waits for, then waited 40 s for requests to age out while the
 * contact's attempt gave up: the matrix's extension chat stayed "On DHT · retrying live" 46 times in 120 (2026-09-30).
 */
export const SIGNALING_ALLOWANCE_SHARE = 1 / 5;
/**
 * The part of that allowance the other chats leave to the 1:1 chat on screen while it is not live (`front`): 3 of the 6
 * on a relay of 30, 6 of the 12 on one of 60, the only one on a relay of 5. Enough for its offer or answer and the reads
 * for what comes back. It adds nothing to what a relay may see in a minute. A phone back after 2 min with 21 chats and
 * 3 groups had every chat signal at once: the others took the whole allowance on every relay in the first 2 s, and the
 * offer of the chat on screen, ready at 4 s, waited for the minute to free, live 61 and 67 s after the return.
 */
export const FRONT_ALLOWANCE_SHARE = 1 / 2;
/** How long after the last request of the chat on screen the others still leave it that part: its slowest reads are 10 s apart. */
export const FRONT_KEEP_MS = 15_000;
/**
 * A 1:1 chat's reads of a contact that went away from a live session, in their first seconds (`departed`,
 * `DEPARTED_READ_MS` in link.ts), may go over a relay's minute within the chat's allowance (`SIGNALING_ALLOWANCE_SHARE`):
 * at most this many of each contact's in a minute, every relay together, leaving the last of the allowance to an offer or
 * answer. Their fast poll reads every 2 s, on the relays in turn: 6 cover 12 s from the goodbye, by when an app that
 * restarts has its offer out (2.5 to 10 s in the lab of #1441), and add at most 3 to a relay's minute. They wait for no
 * write the minute refused: that write cannot go before the minute frees anyway. A daemon restarted 20 s after its last
 * restart found its contact's minute spent on both relays: every read of it was held back, the offer it published as it
 * came up was never read, and the chat came back only through the race's DHT dial, 8 s on (2026-10-07).
 */
export const DEPARTED_READS = 6;
/**
 * A 1:1 chat's reads of an invite this side made, while its joiner is due and has not shown (`awaited`, `AWAITING_PEER_MS`
 * in link.ts), may go over a relay's minute within the chat's allowance (`SIGNALING_ALLOWANCE_SHARE`) the same way: at
 * most this many in a minute, every invite and every relay together. And while one asked in the last minute, the departed
 * reads leave them half of that on each relay: the last `AWAITED_READS / 2` of the allowance's reads (`DEPARTED_READS`
 * then take at most 3 on a relay of 30, against 5). Read every 2 to 4 s, they cover the seconds in which a joiner that
 * opened the link at once knocks. Within the chats' allowance, they add nothing to what a relay may see in a minute
 * (`WAY_BACK_SHARE`): 36 at most from the chats on a relay of 30, none past 5 on a relay of 5. An inviter pairing one joiner after
 * another on relays of 30 spent the minute on both 12 s in (two pairings, about 15 requests a relay each), the departed
 * reads of the contact that had just left took the allowance, and the third invite's key was read once, then not until
 * the minute freed: the joiner's knock 48 s late, and join to live in 60 s, against 2.6 and 4.6 s (CLI lab, 2026-11-07).
 * Not this many per invite: a web profile with 150 chats added from old sessions, each an invite awaited from that start,
 * had their reads take the whole allowance at every refill, and a live contact's reads after a reload went once a
 * minute: the chat came back in 2 to 7 min, against 41 to 69 s before (2026-11-07).
 */
export const AWAITED_READS = 4;
/**
 * A group edge's requests for a member that may be back may go over a relay's minute by this fraction of it (4 on a
 * relay of 30, 8 on one of 60, none on a relay of 5): its reads of a member that went away and its packet
 * written meanwhile, which that member reads first when it is back (`watch`), its offer or answer, and its reads for
 * the answer to its offer (`signal`). Its reads leave the last of those to a write and go
 * one at a time (`GROUP_OVER_PACE_MS`), so the allowance lasts until the member is back, and the read that finds its
 * offer still has the answer behind it. Less than a chat's (`SIGNALING_ALLOWANCE_SHARE`), which keeps room past the
 * groups'. A private group's admin that had just let members in and seen them restart had spent its minute in 30 s;
 * a member back then, with no other member online to carry its offer, had it read only when the minute freed: 18 to
 * 42 s later, one round in four of the member-back runs (2026-10-03).
 *
 * It is also theirs whatever the chats do: while the edges' signaling has had fewer than that many requests on a relay
 * in the last minute, neither the limit, nor the chats' own allowance past it, nor their reserve (`CHAT_RESERVE`) holds
 * it back. Its reads leave the last of it to a write there too. A daemon with 30 chats and 5 groups, back after a
 * restart, had its chats signal for 332 s: they kept their reserve, their allowance took what the limit left, and the
 * edges got nothing. By then their attempts had failed and backed off, and the group members were reachable again 13
 * to 25 min after the restart (CLI bug hunt, 2026-10-08).
 *
 * An edge back after a restart reads its member before it offers (`resume`), and those reads are on the floor too: as
 * plain reads, they waited behind the chats as before, and the edges never got to signal. The same daemon had its first
 * member back 71 to 367 s after the restart, and group texts sent in its first minutes were read 2 to 7 min late (CLI
 * bug hunt, 2026-10-14).
 */
export const GROUP_SIGNALING_ALLOWANCE_SHARE = 2 / 15;
/**
 * A community member's way back to its group while it has no edge up (its readings of the beacon, its request in a hub's
 * lobby: `back`) may go past everything that holds a group's request back by this fraction of a relay's minute (6 on a
 * relay of 30, 12 on one of 60, 1 on a relay of 5), its own: not the edges' (`GROUP_SIGNALING_ALLOWANCE_SHARE`),
 * and what it takes counts there alone, so it shortens no one else's minute or allowance. Its reads leave the last of it
 * to a write. A web app opened with 30 chats whose contacts were online and 15 groups whose edges all offered at once:
 * the edges' offers and reads for their members spent the groups' allowance in its first second, the chats' reserve
 * and their offers still waiting held the rest, and its 5 communities read their beacon (who the hubs are) a minute
 * later, or not in 3 minutes; 2 of them were not back in 6 (bug hunt, 2026-10-14). Sized for 5 communities' way back
 * in the first minute on the default relays: a reading of each beacon, and a read and a write in a hub's lobby (a write
 * goes to every relay). A member asks it only while it has no edge up in that community.
 *
 * At worst a relay then sees, in one minute, its limit, the chats' allowance past it, the edges', this one and the edges'
 * answer reads' (`ANSWER_READ_ALLOWANCE`): 49 on a relay of 30 (pkarr.pubky.org allows 50 an address,
 * `x-ratelimit-limit`), 95 on pkarr.pubky.app's 60 (it allows 1000) and 7 on a relay of 5 (relay.pkarr.org and
 * pkarr.miguelmedeiros.dev allow 10). A share raised past those limits gets 429s (docs/TRANSPORTS.md, "The default list").
 */
export const WAY_BACK_SHARE = 1 / 5;
/** Past the limit, a group's reads within its allowance go no more often than this on a relay. */
export const GROUP_OVER_PACE_MS = 5_000;
/**
 * A group edge's read for the answer to its offer (`signal`) that the budget refused on a relay goes first there among
 * the groups' signaling (`GROUP_SIGNALING_ALLOWANCE_SHARE`): the edges' offers and answers, their reads back after a
 * restart (`resume`) and their watch reads wait this long after the refusal, while it is not read, for what it could
 * take then. It waits for no group write the budget refused (`WRITE_FIRST_MS`), nor for the turn of a group's key that
 * is not read for an answer (`GROUP_RATION_WINDOW_MS`), and the groups' other urgent reads do not spend its burst
 * (`GROUP_BURST_MS`): it has one of its own. Of everything on the floor it is the closest to a member back: the
 * offer is out, and the member has often answered already. A daemon back after a restart had its edges' offers and
 * reads back spend the floor in its first seconds, and read the answers to offers it had out at 0.4 s only once the
 * minute freed: 66 to 97 s on, and an answer read that late often found the member's attempt over (agents#971, CLI lab,
 * 2026-11-03).
 */
export const ANSWER_READ_FIRST_MS = 5_000;
/**
 * A group edge's read for the answer to its offer (`signal`) that everything else holds back (the limit, the groups'
 * allowance, the chats' reserve, a write the budget refused) goes within an allowance of its own on that relay: this
 * many in a minute, never more than the groups' allowance there (`GROUP_SIGNALING_ALLOWANCE_SHARE`: none on a relay of
 * 5), one at a time (`ANSWER_READ_SPACING_MS`). What it takes counts there alone, as a way back's (`WAY_BACK_SHARE`),
 * so it shortens no one else's minute. Going first on the floor (`ANSWER_READ_FIRST_MS`) was not enough: a daemon back
 * after a restart had its edges' reads back and offers spend its whole minute on each relay 6 s on, before any member
 * had answered (7 to 19 s on), and read the answers when the minute freed: from an answer going out to the hub
 * reading it, 60 to 66 s at the median in each of four runs. With this allowance, 2 to 60 s (14 s over the four runs,
 * against 63 s), and all 18 members were back 77 to 108 s on, against 102 to 153 s (agents#971, CLI lab, 2026-11-05).
 *
 * At worst it adds 3 to a relay's minute: 49 on a relay of 30 (pkarr.pubky.org allows 50), 95 on pkarr.pubky.app's 60,
 * and nothing on a relay of 5.
 */
export const ANSWER_READ_ALLOWANCE = 3;
/** Within that allowance, an edge's read for its answer goes no more often than this on a relay (`ANSWER_READ_ALLOWANCE`). */
export const ANSWER_READ_SPACING_MS = 20_000;
/**
 * Groups' urgent reads (their edges looking fast for a signal) take at most a quarter of a relay's minute in any this
 * long, so that they never spend it in a burst. An app back after a restart has every edge offering and looking fast at
 * once; the members at the other end answer only once they notice its old sessions went (about 20 s with
 * node-datachannel). On the default relays the edges spent the groups' share of the minute in those seconds, and read
 * nothing for 40 s more: a private group's edges were live again 75 to 110 s after a restart (bug hunt r5a, 2026-09-29).
 */
export const GROUP_BURST_MS = 15_000;
/** …and never fewer than one link polling fast (every 2 s) reads in that time: one edge alone is never held back. */
export const GROUP_BURST_ONE_LINK = 8;
/**
 * A group's edges' reads of members that went away from a live session and have not shown themselves back (`watch`: a
 * link looks for them closely for two minutes, `WATCH_PEER_MS`) take at most this share of a relay's requests, whatever
 * their number, spread over the minute (`GROUP_RATION_WINDOW_MS`): 2 in any 10 s on a relay of 30. Under it, the key
 * read longest ago goes first. A member alone in a private group whose three other members left at once watched each of
 * them every 2 s: those reads and the admin's knock poll spent both relays' minute, the member back first had its offer
 * read only when the minute freed, 25 to 44 s on, and its edge came up then (bug hunt r12, measured again 2026-10-03).
 */
export const WATCH_SHARE = 1 / 3;
/**
 * 1:1 chats' reads of contacts that went away from a live session and have not shown themselves back (`watch`) take at
 * most this share of a relay's requests the same way, on their own (a chat never waits behind the edges that watch the
 * same contact): 3 in any 10 s on a relay of 30, more than one contact's fast poll asks for. The key read longest ago
 * goes first. Not the few reads of a contact that just went away past the limit (`DEPARTED_READS`). Ten contacts that
 * left a CLI daemon at once were read every 2 s each: those reads spent both relays' minute in the 10 s after their
 * goodbyes, when none could be back yet, then the daemon read nobody, nor answered anyone, for 45 s, and the chats with
 * no HyperDHT listener at the daemon were live again 42 to 51 s after their contacts were back (CLI bug hunt, 2026-10-14).
 */
export const CHAT_WATCH_SHARE = 1 / 2;
/**
 * A key a group reads that asked within this long and was not read since keeps its turn: while one read longer ago
 * waits, the others wait too (`WATCH_SHARE`, `GROUP_RATION_WINDOW_MS`). One that stops asking loses it.
 */
const WATCH_TURN_MS = 5_000;
/**
 * Background reads, and a 1:1 chat's at any pace, take turns per key the same way: while a key read longer ago asked
 * within this long and was not read since, a read of another key waits (a chat's, at a pace that is not the background
 * one, only for another chat's key). A saved chat that is not live reads its contact every 30 s in the
 * background, and one the budget refused read again only at its next poll. A request frees 60 s after the one that took
 * it, which is the poll after next of the chat that took it: the same chats took every request that freed. A daemon with
 * 30 chats and 5 groups, back after a restart while its groups signaled, read some contacts once in 10 min, and those
 * chats stayed down although both sides were online and offering (CLI bug hunt, 2026-10-12). A link's background read
 * the budget refused reads again when it frees a request (`LinkSession`), so the key whose turn it is is there to take it.
 * A chat not live after a restart looks fast while its offer is out, and those reads took no turn: the budget answered
 * them from the packet read before, every 2 to 8 s for 10 minutes, while the chats that were live already, the groups'
 * edges and the writes took every request that freed. A quarter of a daemon's 30 chats read their contact once in 10
 * minutes, their contacts online and offering, and showed them offline at 6 minutes (CLI bug hunt, 2026-10-13).
 */
const READ_TURN_MS = 5_000;
/**
 * The keys' turns asked and read over a minute ago are dropped at most this often: walking every key on each ask cost in
 * proportion to the chats, 12-14% of an idle web app's script with 200 chats.
 */
const TURNS_PRUNE_MS = 1_000;
/**
 * A 1:1 chat's read the budget held back this long without a break is starved: it goes before the writes that wait
 * (`WRITE_FIRST_MS`) and past the background share, within the minute, the key held back longest first. A daemon back
 * after a restart spends its whole minute on writes (each chat's and edge's offer, its packets after the attempt), which
 * go first, and requests free in bursts as the minute's first requests age out: every burst went to the writes that
 * waited, and the reads of the chats that were not in an attempt never had their turn (CLI restart lab, 2026-10-13).
 */
const READ_STARVED_MS = 60_000;
/** How long a read that let an older one go first waits before it asks again. */
const TURN_WAIT_MS = 1_000;
/**
 * A background read the budget held back far down the turns asks again no later than this (`backgroundTurnIn`). The
 * requests past the background share go to a read held back long (`READ_STARVED_MS`) that is there when one frees: asked
 * only at its estimated turn, a web app with 200 chats away read each contact every 7 to 8 minutes, not every 6, and
 * one with 100 left half the writes' share unused at 20 s.
 */
const BACKGROUND_TURN_MAX_MS = 15_000;
/**
 * Once a group's read found a relay's minute full, the groups' reads there are spread over the minute for a minute
 * (`GROUP_RATION_MS`): at most a sixth of it in any 10 s (5 on a relay of 30), the key read longest ago first. A sliding
 * minute that demand keeps full hands out its requests in bursts: the minute is spent in 25 to 35 s as requests age
 * out, then nothing frees for the rest of it. A private group's admin (its knock poll every 2 s while its link is new)
 * whose members left and came back read nothing for 18 to 42 s at a time, and the member back first waited that long
 * for its edge (bug hunt r12, measured again on 2026-10-03). Writes are not counted: they go first anyway.
 */
export const GROUP_RATION_WINDOW_MS = 10_000;
const GROUP_RATION_MS = 60_000;
/**
 * While a link polls fast (an `urgent` read: its peer, or the peer's offer or answer, is due any moment) within this
 * long, background requests (a community's periodic looks) are held to `BACKGROUND_WHILE_SIGNALING` a minute on each
 * relay rather than their usual share. A fast poll reads every 2 s, one relay after the other.
 */
export const SIGNALING_WINDOW_MS = 10_000;
/**
 * Background requests a minute on each relay while a link signals: one look every 12 s. Next to a community's
 * lookups (20 a minute), a new group edge on one relay got 10 and read every 6 s, and its offer and answer missed each
 * other's fast windows (2026-09-27). Not none: fast windows can follow one another, and a hub still reads its knocks.
 */
export const BACKGROUND_WHILE_SIGNALING = 5;
/**
 * A read of a key the relays answered this recently is answered from that answer, with no request. Several parts of
 * a chat read the contact's keys (the link's poll, its capabilities, DHT delivery), and each tends to read again
 * within a few dozen milliseconds of its last read, when a pace changes or a signal goes out: nothing new can be there
 * yet, and a pairing spent a sixth of its requests on those reads (2026-09-27). A publish under the key forgets it.
 */
export const FRESH_READ_MS = 500;
/** A relay that missed a key's newest packet gets it (`catchUpLater`) no sooner than this, and tries again this often. */
const CATCH_UP_MIN_MS = 1_000;
const CATCH_UP_RETRY_MS = 5_000;
/**
 * The longest another background write is told to wait behind the packets queued for a relay (`catchUpLater`): the
 * link and the DHT floor try again within a minute anyway, and longer kept a chat's upkeep off a relay with a long queue
 * for most of the presence window.
 */
const CATCH_UP_BEHIND_MAX_MS = 60_000;
/** A catch-up put waits behind every link's request: a background write. A group edge's offer or answer goes as its own (`putEverywhere`). */
const CATCH_UP_ASKER: Asker = { background: true, group: false, urgent: false, door: false, write: true, signal: false, watch: false, watchWrite: false, departed: false, awaited: false, resume: false, back: false };
/** Keys whose last relay is remembered for their next read (`resolve`): a profile's links and lookups, with room. */
const READ_TURNS_KEPT = 512;
/** A relay that fails at the network level is left alone for this long. */
const NETWORK_ERROR_COOLDOWN_MS = 20_000;
/** The most of a 403's body read for what it says (`originAnswer`): the relay's own is `{"error":"Origin not allowed"}`. */
const REFUSAL_MAX_BYTES = 1_024;
/**
 * Relays whose limit per address is far from the others': this client's share of theirs, a minute, in place of
 * `REQUESTS_PER_MINUTE`. relay.pkarr.org (not a default, see docs/RELAYS.md) and pkarr.miguelmedeiros.dev (a default
 * since 2026-10-17) allow 10 (`x-ratelimit-limit`), which a browser cannot read without CORS exposing it: half of it
 * leaves room for a second app behind the same address. pkarr.pubky.app allows 1000 (pkarr.pubky.org, on the same address,
 * 50): 60 of ours leaves room for many peers behind one address, and a page that pairs three contacts in a minute,
 * about ten requests a relay each, still has requests to spare there (2026-09-28). Writes go to every relay and
 * count once one took them; reads go to a relay with requests left.
 */
export const RELAY_REQUESTS_PER_MINUTE: Record<string, number> = {
  "https://relay.pkarr.org": 5,
  "https://pkarr.pubky.app": 60,
  "https://pkarr.miguelmedeiros.dev": 5,
};
/**
 * A read asks the next relay too when the one it asked has not answered within this long, and takes the first good
 * answer. Measured on 2026-10-03 from a home connection: a relay hands over a packet it holds in 0.25 s (0.7 s on a new
 * connection), and one that has to fetch the packet from the DHT first takes 2.7 s. Reads used to wait for a relay's
 * answer before asking the next one, up to the 10 s timeout: a relay that answered slowly or not at all (pkarr.pubky.org
 * on 2026-10-03) made every read of a pairing that slow, and the pairing never finished.
 */
export const HEDGE_MS = 1_500;
/**
 * The hedge delay for a key whose last read found nothing (404): a relay takes 3 to 5 s to say so (it asks the DHT
 * every time), and a hedge at `HEDGE_MS` would double every poll of a key nobody has published yet.
 */
export const HEDGE_MISSING_MS = 6_000;
/**
 * A packet that took longer than this to arrive, or a hedge lost to a relay that answered with the packet, is slow: it
 * counts against the relay's breaker like a failure (three in a row trip it, logged as "slow"), while another relay is
 * there to ask. A 404 says nothing either way: every relay is slow to give one.
 */
export const SLOW_MS = 3_000;
/** A relay found slow goes after the others in every read for this long, unless it answers fast meanwhile. */
export const SLOW_DEMOTE_MS = 60_000;

/** How long each source has to answer a read or a put of the turn record (WISP 06 § Publishing and reading). */
export const TURN_SOURCE_TIMEOUT_MS = 8_000;
/** A relay's refusals of a turn put: someone else wrote (409 an older or equal packet, 412 the condition, 428 a put in flight). */
const TURN_REFUSALS = [409, 412, 428];
/** How many times a payload signed here goes again past a relay's later copy (`putRedated`): three puts at most. */
const PAYLOAD_REDATES = 2;
/** On a relay's 404: the sequence of an item the DHT holds under the key that is no signed packet. */
const INVALID_PACKET_SEQ_HEADER = "pkarr-invalid-signed-packet-seq";

/** Safety-net slow poll horizon (ms) for keys covered by an active connected relay push subscription. */
export const PUSH_SAFETY_POLL_MS = 60_000;

export interface RelayTransportOptions {
  relays?: string[];
  timeoutMs?: number;
  fetch?: typeof fetch;
  /**
   * Requests allowed per relay and minute (`REQUESTS_PER_MINUTE`); background ones get a share of it.
   * `Infinity` for relays of one's own, with no limit to stay under (a test's relay in the same process).
   */
  requestsPerMinute?: number;
  /** How long a read answers the next ones of the same key (`FRESH_READ_MS`); 0 makes every read a request. */
  freshReadMs?: number;
  /** `HEDGE_MS`; `Infinity` asks the next relay only once the one asked failed. */
  hedgeMs?: number;
  /** The circuit breaker's settings (tests shorten its waits); trips are logged with `log`. */
  breaker?: RelayBreakerOptions;
  /** Where a relay that trips or recovers is reported; never with a key. `console.info` by default. */
  log?: (line: string) => void;
  /** Coalesce concurrent reads per relay into `POST <relay>/batch` with automatic fallback to `GET /<key>`. True by default. */
  batch?: boolean;
  /** Maximum keys coalesced into one `POST <relay>/batch` request (`BATCH_MAX_KEYS`, clamped to 1..64). */
  batchMaxKeys?: number;
  /** Coalescing window in ms before flushing a pending batch (`BATCH_WINDOW_MS`, 0 = next microtask). */
  batchWindowMs?: number;
  /** How long a relay's batch support or fallback status is cached (`BATCH_CAPABILITY_TTL_MS`). */
  batchCapabilityTtlMs?: number;
  /** Multiplex watched keys onto `GET <relay>/subscribe` WebSocket/SSE push streams (`RelayPushSubscriber`). True by default. */
  push?: boolean;
  /** Safety-net HTTP poll interval in ms while a key is covered by a live push stream (`PUSH_SAFETY_POLL_MS`). */
  pushPollIntervalMs?: number;
  /** Coalescing window in ms for dynamic `subscribeKey` / unsubscribe diff frames (`PUSH_COALESCE_MS`). */
  pushCoalesceMs?: number;
  /** How long a relay's push support or non-push (`404`/`405`/`501`/`426`) fallback status is cached (`PUSH_CAPABILITY_TTL_MS`). */
  pushCapabilityTtlMs?: number;
  /** WebSocket / SSE handshake timeout in ms before falling back or reconnecting (`PUSH_CONNECT_TIMEOUT_MS`). */
  pushConnectTimeoutMs?: number;
  /** Initial reconnect delay in ms before jittered exponential backoff (`PUSH_RECONNECT_BASE_MS`). */
  pushReconnectBaseMs?: number;
  /** Maximum reconnect backoff cap in ms before jitter (`PUSH_RECONNECT_MAX_MS`). */
  pushReconnectMaxMs?: number;
  /** Maximum subscribed z-base-32 keys per push stream (`PUSH_MAX_KEYS_PER_CONNECTION`). */
  pushMaxKeysPerConnection?: number;
  /** Optional application-level WebSocket ping interval in ms (`PUSH_PING_INTERVAL_MS` by default; `0` disables). */
  pushPingIntervalMs?: number;
  /** Optional stream idle timeout in ms (`PUSH_IDLE_TIMEOUT_MS` by default; `0` disables). */
  pushIdleTimeoutMs?: number;
  /** Least time between two openings of an SSE push stream for keys watched later (`PUSH_SSE_REOPEN_GAP_MS`). */
  pushSseReopenGapMs?: number;
  /** Custom WebSocket factory for push streams; pass `null` to disable WebSocket and use SSE directly. */
  createWebSocket?: ((url: string) => RelayWebSocketLike) | null;
  /** Optional observer invoked whenever a relay's push connection state changes. */
  onPushState?: (event: RelayPushStateEvent) => void;
}

export type RelayPoolOptions = RelayTransportOptions;

function defaultPushWebSocket(customFetch: boolean): ((url: string) => RelayWebSocketLike) | null {
  if (typeof globalThis.WebSocket !== "function") return null;
  if (!customFetch) return (url) => new globalThis.WebSocket(url) as RelayWebSocketLike;
  return (url) => {
    const host = new URL(url).hostname;
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      throw new Error("WebSocket disabled for non-loopback host under custom fetch");
    }
    return new globalThis.WebSocket(url) as RelayWebSocketLike;
  };
}

/** What `answer` says, or false when it has not said within `ms`. */
function answeredWithin(answer: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/**
 * Whether a parsed URL's `hostname` is one a relay can have: a DNS name (an IDN as `new URL` spells it, in punycode),
 * an IPv4 address or an IPv6 one in brackets. `new URL` keeps a comma and `!$&'()*+;=` in a host, which no DNS name
 * has: two relays pasted on one line (`https://a.example,https://b.example`) would be one relay that never resolves.
 */
export const relayHostname = (hostname: string): boolean => /^(?:[a-z\d._-]+|\[[\da-f:.]+\])$/.test(hostname);

export function normalizeRelayUrl(input: string): string | null {
  try {
    const url = new URL(input.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (!relayHostname(url.hostname)) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/**
 * Why a line of a Pkarr relay list is not a relay `normalizeRelayUrl` keeps, with the line as typed; null when it is
 * one. A host alone or another scheme (`relay.example.org`, `wss://…`) was meant as an https:// relay; an http(s)://
 * line already says https://, so its host is what is wrong.
 */
export function relayUrlProblem(input: string): string | null {
  const line = input.trim();
  if (normalizeRelayUrl(line)) return null;
  const meant = !/^https?:\/\//i.test(line) && (looksLikeHost(line) || looksLikeHost(line.replace(/^[a-z][a-z\d+.-]*:\/\//i, "")));
  return meant ? `Use an https:// relay address: ${line}` : `Not a relay address: ${line}`;
}

/** No space, and a dot after the first character, before the last one and before any `/` or `:`; linear, for a long pasted line. */
function looksLikeHost(text: string): boolean {
  if (/\s/.test(text)) return false;
  const slash = text.search(/[/:]/);
  const dot = text.indexOf(".", 1);
  return dot > 0 && dot < text.length - 1 && (slash < 0 || dot < slash);
}

/** A relay the breaker leaves alone for failing (`RelayBreaker`): nothing was asked of it now. */
class RelayLeftAloneError extends Error {}

/**
 * A relay a put did not get an answer from. `sent` false: the request never left (its network cooling down after a
 * failure, or a connection that could not be made, `connectFailed`); true: it may have reached the relay.
 */
class RelayNoAnswerError extends Error {
  constructor(message: string, readonly sent: boolean) { super(message); }
}

/** What Node says of a connection it could not make: the request never left. A browser's TypeError says nothing either way. */
const CONNECT_FAILURES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EHOSTDOWN", "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT"]);

/** A fetch that failed before its request left this device: Node's `cause.code` (each of an AggregateError's, for several addresses). */
function connectFailed(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause as { code?: unknown; errors?: unknown } | undefined;
  if (!cause || typeof cause !== "object") return false;
  if (Array.isArray(cause.errors) && cause.errors.length) return cause.errors.every((e) => CONNECT_FAILURES.has((e as { code?: unknown } | null)?.code as string));
  return CONNECT_FAILURES.has(cause.code as string);
}

/**
 * The error a publish ends with after a second round dated past a relay's later copy failed too: one that may have
 * stored the first round's packet still may, whatever the second round's relays said.
 */
function laterRound(first: unknown, later: unknown): unknown {
  return publishedNowhere(later) && !publishedNowhere(first) ? new PublishFailedError((later as Error).message, true) : later;
}

/** A packet date no further ahead of this clock than readers take (`newerPacket`): one this client may date past. */
function withinSkew(timestamp: bigint): boolean {
  return timestamp <= BigInt(Date.now() + PKARR_FUTURE_SKEW_MS) * 1000n;
}

/**
 * How far ahead of this clock a packet dated past the skew may be and still be got past, when it holds a key on every
 * relay: a device whose clock ran an hour ahead for a moment (a wrong time zone, a manual change set right) dated a
 * group's beacon or lobby an hour ahead, and each relay refused (409) every other member's packet of the key, dated
 * now, for that hour. Within this, a writer refused everywhere dates past it (`publishDated`), and a reader takes a
 * packet so dated the first time it sees it (`RelayTransport.newer`). Further ahead, both keep to the skew as before.
 */
export const PKARR_RECOVER_AHEAD_MS = 24 * 3_600_000;

/** A packet date past the skew, but no further ahead than `PKARR_RECOVER_AHEAD_MS`, with room for one after it in 64 bits. */
function recoverable(timestamp: bigint): boolean {
  return !withinSkew(timestamp) && timestamp <= BigInt(Date.now() + PKARR_RECOVER_AHEAD_MS) * 1000n && timestamp < (1n << 64n) - 1n;
}

/**
 * A read the relays failed (or left alone for failing before), when its caller has another path to ask
 * (`RelayTransport.resolve` with `keptOnFailure` false): `kept` is the newest packet the relays gave for the key before.
 */
export class RelaysFailedError extends Error {
  constructor(readonly kept: SignedPacket) { super("No Pkarr relay reachable"); }
}

export class RelayTransport implements PkarrTransport {
  private relays: string[];
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly timeListeners = new Set<(time: ServerTime) => void>();
  private readonly lastTimestamp = new Map<string, bigint>();
  private readonly newest = new Map<string, SignedPacket>();
  /**
   * The latest time of any packet read under a key, whoever dated it: the next packet this client puts there is dated
   * past it (`nextTimestamp`). A key is not always one writer's with one clock: a group's lobby, beacon and knock
   * records are written by every member, an inviter warms its contact's key with an empty packet, and this device's
   * own clock may have been set back since it last wrote. A relay and the DHT keep only the packet dated latest, so
   * one dated by this clock alone, when it is behind, was refused (409) or silently never read, until this clock
   * caught up with the other one: minutes, or an hour. Only up to `PKARR_FUTURE_SKEW_MS` ahead of this clock
   * (`withinSkew`): a packet one holder of a shared key dated further ahead must not date every later one of this
   * device past it (past 64 bits, unsignable; else ahead of every reader's clock, never taken over one dated now).
   * One that holds the key on every relay is still got past, once refused everywhere (`PKARR_RECOVER_AHEAD_MS`).
   */
  private readonly seenTimestamp = new Map<string, bigint>();
  /**
   * Per key, the latest date past the skew (within `PKARR_RECOVER_AHEAD_MS`) of a packet read there: one dated later
   * still is new to this client, and is preferred to one dated now (`newer`); one read again is not.
   */
  private readonly aheadSeen = new Map<string, bigint>();
  /**
   * The last packet this client put under a key that a relay took. A read the budget holds back answers the newer of
   * it and the last one read: a hub that wrote its own beacon entry since it last read the beacon must not see that
   * entry as old as the one it replaced (it would stop counting itself at its community's door until its next write).
   */
  private readonly written = new Map<string, SignedPacket>();
  private readonly coolingDown = new Map<string, number>();
  private readonly networkCooldown = new Map<string, number>();
  private cursor = 0;
  /** Per key, the relay that answered its last read: the next read of the key starts at the one after it (`resolve`). */
  private readonly lastReadFrom = new Map<string, string>();
  private readonly spent = new Map<string, number[]>();
  private readonly spentBackground = new Map<string, number[]>();
  /** A door's bell reads on each relay in the last minute that went before the background (`KNOCK_BELL_SHARE`). */
  private readonly spentBell = new Map<string, number[]>();
  /** Background writes on each relay in the last minute (`BACKGROUND_WRITES_SHARE`). */
  private readonly spentBackgroundWrites = new Map<string, number[]>();
  /** Groups' urgent reads on each relay in the last `GROUP_BURST_MS`: edges' reads for an answer apart (`ANSWER_READ_FIRST_MS`). */
  private readonly spentGroupUrgent = new Map<string, number[]>();
  private readonly spentAnswerUrgent = new Map<string, number[]>();
  /** Watch reads on each relay in the last `GROUP_RATION_WINDOW_MS` (`WATCH_SHARE`). */
  private readonly spentWatch = new Map<string, number[]>();
  /** 1:1 chats' watch reads on each relay in the last `GROUP_RATION_WINDOW_MS` (`CHAT_WATCH_SHARE`). */
  private readonly spentChatWatch = new Map<string, number[]>();
  /** Groups' reads past the limit on each relay in the last `GROUP_OVER_PACE_MS` (`GROUP_SIGNALING_ALLOWANCE_SHARE`). */
  private readonly spentGroupOver = new Map<string, number[]>();
  /** Group edges' signaling requests on each relay in the last minute: their floor (`GROUP_SIGNALING_ALLOWANCE_SHARE`). */
  private readonly spentGroupSignal = new Map<string, number[]>();
  /** Community members' ways back on each relay in the last minute: their allowance (`WAY_BACK_SHARE`). */
  private readonly spentWayBack = new Map<string, number[]>();
  /** Edges' reads for an answer that only their own allowance let through, on each relay in the last minute (`ANSWER_READ_ALLOWANCE`). */
  private readonly spentAnswerAllowance = new Map<string, number[]>();
  /** Per contact, its departed reads past the limit in the last minute, every relay together (`DEPARTED_READS`). */
  private readonly departedOver = new Map<string, number[]>();
  /** The awaited reads past the limit in the last minute, every invite and every relay together (`AWAITED_READS`). */
  private awaitedOver: number[] = [];
  /** When an awaited invite's read last asked: the departed reads leave it room for a minute (`AWAITED_READS`). */
  private awaitedAt = -Infinity;
  /** When the chat on screen, not live, last asked: the other chats leave it part of the allowance (`FRONT_ALLOWANCE_SHARE`). */
  private frontAt = -Infinity;
  /**
   * Per key a group reads (not in the background), when a read of it last went out and when it last asked: whose turn
   * it is under the watch share (`WATCH_SHARE`) and while the groups' reads are rationed (`GROUP_RATION_WINDOW_MS`). And
   * per key a chat watches, whose turn it is under theirs (`CHAT_WATCH_SHARE`).
   */
  private readonly readTurns = new Map<string, { servedAt: number; askedAt: number; waiting: boolean; watch: boolean; lane: string; answer?: boolean }>();
  /** Per key read in turn (`isTurnRead`), when a read of it last went out and when it last asked (`READ_TURN_MS`). */
  private readonly keyTurns = new Map<string, KeyTurn>();
  /**
   * The keys of `keyTurns` read longest ago first, for `backgroundTurnIn`: the ones never read (`never`, as they came),
   * then the ones read (`read`, by `servedAt`). Kept in order as turns change (`setKeyTurn`): a key read now goes last,
   * a new one with the never read. A place whose key has another turn since, or none, is skipped (`from`: the first
   * places that are) and dropped once they outnumber the keys. Sorted again only when a turn goes back to an older read
   * (a refund, the clock set back: `sorted` false).
   */
  private keyOrder: KeyOrder = { never: [], read: [], neverFrom: 0, readFrom: 0, sorted: true };
  private readonly keyPlace = new Map<string, TurnPlace>();
  /**
   * The keys of `heldBack` held back longest first (`since`), for `backgroundTurnIn` among the keys never read: kept as
   * `keyOrder` is (`placeHeld`), sorted again only when one is held back before the last one (the clock went back).
   */
  private heldOrder: HeldOrder = { places: [], from: 0, sorted: true };
  private readonly heldPlace = new Map<string, HeldPlace>();
  /** When `readTurns` and `keyTurns` last dropped their stale turns (`TURNS_PRUNE_MS`). */
  private readonly turnsPrunedAt = new Map<Map<string, unknown>, number>();
  /** Groups' reads (not background ones) on each relay in the last `GROUP_RATION_WINDOW_MS`. */
  private readonly spentGroupReads = new Map<string, number[]>();
  /** When a group's read last found each relay's minute full: its reads there are rationed for `GROUP_RATION_MS`. */
  private readonly groupsFullAt = new Map<string, number>();
  /** When a link's write was last refused on each relay (`chat <relay>`, `group <relay>`), while it waits for the budget. */
  private readonly writeWaiting = new Map<string, number>();
  /** When a community door's read was last refused on each relay, while it waits for the budget (`DOOR_FIRST_MS`). */
  private readonly doorWaiting = new Map<string, number>();
  /** Per relay, the keys whose edges' reads for an answer it last refused, and when, until one is read (`ANSWER_READ_FIRST_MS`). */
  private readonly answerReadWaiting = new Map<string, Map<string, number>>();
  /**
   * Per key a 1:1 chat asks for: when it last read urgently (for the next minute, groups leave it `CHAT_RESERVE` on
   * every relay) and when the budget last refused it on each relay (the same, on that relay). A read of the key at a
   * slow pace (the chat is live, or back in the background) drops it: `CHAT_RESERVE`. Per relay, the later of the two
   * for each key (`chatNeed`); `chatUrgentAt` keeps the urgent ones for a relay not asked yet.
   */
  private readonly chatNeeds = new Map<string, RecentKeys>();
  private readonly chatUrgentAt = new RecentKeys();
  /** When a link (a chat's or a group's) last asked urgently: background requests yield for `SIGNALING_WINDOW_MS`. */
  private urgentAt = -Infinity;
  /** Timestamp of the last packet sent to each relay, per key: the compare-and-swap value for the next one. */
  private readonly lastPut = new Map<string, bigint>();
  /** Per relay and key, the newest packet that relay held back for its budget while another relay took it (`catchUpLater`). */
  private readonly catchUp = new Map<string, { relay: string; key: string; payload: Uint8Array; timestamp: bigint; who: Asker }>();
  /** Per relay, how many packets wait in `catchUp` for it: background reads leave them their share (`heldFor`). */
  private readonly catchUpWaiting = new Map<string, number>();
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Per key whose reads the budget held back since its last read went out: when a request frees for it
   * (`readHeldBackFor`), how many times in a row, and since when (`READ_STARVED_MS`).
   */
  private readonly heldBack = new Map<string, { until: number; times: number; since: number }>();
  /**
   * Per key, when the link trace last said a read of it was held (`HELD_TRACE_MS`), and how many holds of it went
   * untraced since (`quiet`, in its next line).
   */
  private readonly heldTracedAt = new Map<string, { at: number; quiet: number }>();
  /** When the last `read.held` lines went (`HELD_TRACE_LINES`), and the holds no line said since, of keys with none due. */
  private heldTraceLines: number[] = [];
  private heldUnlisted = 0;
  /**
   * Per relay, the requests of the last minute and who asked for each: kept only while the link trace is on, for the
   * tally a held-back read traces (`read.held`), which says what spent the minute it waits for.
   */
  private readonly spentBy = new Map<string, { at: number; as: string; key: string }[]>();
  /** When the relays last answered a read of each key, for `FRESH_READ_MS`. */
  private readonly readAt = new Map<string, number>();
  private readonly freshReadMs: number;
  private readonly perMinute: number;
  /** `requestsPerMinute` was given: it bounds every relay, one with its own share (`RELAY_REQUESTS_PER_MINUTE`) too. */
  private readonly perMinuteGiven: boolean;
  private readonly backgroundPerMinute: number;
  private readonly backgroundWhileSignaling: number;
  private readonly breaker: RelayBreaker;
  /** The relay the last read was answered by. */
  private lastRelay: string | null = null;
  private readonly hedgeMs: number;
  /** Until when each relay found slow (`SLOW_MS`) goes after the others in a read (`readOrder`). */
  private readonly slowUntil = new Map<string, number>();
  /** Per relay, when each of this client's requests still waiting for its answer went out (`unanswering`). */
  private readonly waiting = new Map<string, Set<{ at: number }>>();
  /** When each relay last answered a request of this client, whatever it said (`unanswering`). */
  private readonly answeredAt = new Map<string, number>();
  /** Keys whose last read was answered 404: their next read hedges later (`HEDGE_MISSING_MS`). */
  private readonly missing = new Set<string>();
  /** Relays whose last answer refused this app's origin (`RelayHealth.refused`), until one answers otherwise. */
  private readonly originRefused = new Set<string>();
  private readonly listeners = new Set<(change?: DiscoveryChange) => void>();
  /** Batch GET settings, per-relay capability cache and open coalescing batches (`${relay} ${lane}`). */
  private readonly batchEnabled: boolean;
  private readonly batchMaxKeys: number;
  private readonly batchWindowMs: number;
  private readonly batchCapability: BatchCapabilityCache;
  private readonly pendingBatches = new Map<string, PendingBatch>();
  /** At most one unconfirmed (`unknown`) batch probe in flight per relay at a time. */
  private readonly batchProbing = new Map<string, PendingBatch>();
  /** Extra keys waiting inside an in-flight `unknown` chat batch probe on each relay (guards chat slots during probe RTT). */
  private readonly probePendingKeys = new Map<string, number>();
  /** Multiplexed push subscription settings and lazy subscriber (`RelayPushSubscriber`). */
  private readonly pushEnabled: boolean;
  private readonly autoPushEnabled: boolean;
  private readonly pushPollIntervalMs: number;
  private readonly pushOptions: {
    maxKeysPerConnection: number;
    coalesceMs: number;
    capabilityTtlMs: number;
    connectTimeoutMs: number;
    reconnectBaseMs: number;
    reconnectMaxMs: number;
    pingIntervalMs?: number;
    idleTimeoutMs?: number;
    sseReopenGapMs?: number;
    createWebSocket: ((url: string) => RelayWebSocketLike) | null;
    onRelayState?: (event: RelayPushStateEvent) => void;
  };
  private pushSubscriber: RelayPushSubscriber | null = null;
  private readonly keyListeners = new Map<string, Set<RelayPushCallback>>();
  private readonly keyUnsubscribers = new Map<string, () => void>();
  /** Keys whose latest pushed packet has not yet been consumed by a `resolve()` call (`readAnsweredAt` freshness). */
  private readonly pushedUnread = new Set<string>();
  /** Per relay and key (`${relay} ${key}`), when that relay last pushed or answered a read (`PUSH_SAFETY_POLL_MS`). */
  private readonly relayReadAt = new Map<string, number>();
  /** Relays whose push stream is currently in the `"connected"` state. */
  private readonly pushConnectedRelays = new Set<string>();
  /** Timestamp when each relay's push stream last left `"connected"`, guarding pre-disconnect in-flight HTTP reads. */
  private readonly pushDisconnectedAt = new Map<string, number>();
  private closed = false;

  constructor(options: RelayTransportOptions = {}) {
    this.relays = [];
    this.batchEnabled = options.batch ?? true;
    this.batchMaxKeys = Math.max(1, Math.min(BATCH_MAX_KEYS, Math.floor(options.batchMaxKeys ?? BATCH_MAX_KEYS)));
    this.batchWindowMs = Math.max(0, options.batchWindowMs ?? BATCH_WINDOW_MS);
    this.batchCapability = new BatchCapabilityCache(options.batchCapabilityTtlMs ?? BATCH_CAPABILITY_TTL_MS);
    this.pushEnabled = options.push ?? true;
    this.autoPushEnabled = this.pushEnabled && (options.fetch === undefined || options.push === true || options.createWebSocket !== undefined);
    this.pushPollIntervalMs = Math.max(0, options.pushPollIntervalMs ?? PUSH_SAFETY_POLL_MS);
    this.pushOptions = {
      maxKeysPerConnection: Math.max(1, Math.floor(options.pushMaxKeysPerConnection ?? PUSH_MAX_KEYS_PER_CONNECTION)),
      coalesceMs: Math.max(0, options.pushCoalesceMs ?? PUSH_COALESCE_MS),
      capabilityTtlMs: Math.max(0, options.pushCapabilityTtlMs ?? PUSH_CAPABILITY_TTL_MS),
      connectTimeoutMs: Math.max(50, options.pushConnectTimeoutMs ?? PUSH_CONNECT_TIMEOUT_MS),
      reconnectBaseMs: Math.max(10, options.pushReconnectBaseMs ?? PUSH_RECONNECT_BASE_MS),
      reconnectMaxMs: Math.max(10, options.pushReconnectMaxMs ?? PUSH_RECONNECT_MAX_MS),
      pingIntervalMs: options.pushPingIntervalMs,
      idleTimeoutMs: options.pushIdleTimeoutMs,
      sseReopenGapMs: options.pushSseReopenGapMs,
      createWebSocket: options.createWebSocket === undefined ? defaultPushWebSocket(options.fetch !== undefined) : options.createWebSocket,
      onRelayState: options.onPushState,
    };
    this.setRelays(options.relays ?? DEFAULT_RELAYS);
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn = options.fetch ?? ((...args) => fetch(...args));
    this.perMinute = options.requestsPerMinute ?? REQUESTS_PER_MINUTE;
    this.freshReadMs = options.freshReadMs ?? FRESH_READ_MS;
    this.hedgeMs = options.hedgeMs ?? HEDGE_MS;
    this.perMinuteGiven = options.requestsPerMinute !== undefined;
    this.backgroundPerMinute = this.perMinute === REQUESTS_PER_MINUTE ? BACKGROUND_REQUESTS_PER_MINUTE : Math.ceil(this.perMinute * 2 / 3);
    this.backgroundWhileSignaling = this.perMinute === REQUESTS_PER_MINUTE ? BACKGROUND_WHILE_SIGNALING : Math.ceil(this.perMinute / 6);
    // Read at a terminal too (a CLI one-shot writes it on stderr): "tripped" and "left alone" were the breaker's words.
    const log = options.log ?? ((line: string) => console.info(`ghostly: ${line}`));
    this.breaker = new RelayBreaker({
      ...options.breaker,
      onTrip: (relay, reason, forMs) => {
        log(`relay ${new URL(relay).host} ${reason === "no answer" ? "did not answer" : reason === "slow" ? "answered too slowly" : `failed (${reason})`}; asked again in ${Math.round(forMs / 1000)} s`);
        this.pushSubscriber?.suspendRelay(relay, forMs);
        options.breaker?.onTrip?.(relay, reason, forMs);
        this.changed("tripped");
      },
      onRecover: (relay) => {
        log(`relay ${new URL(relay).host} answers again`);
        this.pushSubscriber?.resumeRelay(relay);
        options.breaker?.onRecover?.(relay);
        this.changed("recovered");
      },
    });
  }

  /** How reads go and how each relay is doing, for the connection panel. */
  discovery(): DiscoveryStatus {
    const relays = this.breaker.health(this.relays).map((health) => {
      const limited = this.rateLimitedFor(health.relay);
      const shown = health.state === "ok" && limited > 0 ? { ...health, state: "throttled" as const, until: Date.now() + limited, reason: "rate limited (429)" } : health;
      return this.originRefused.has(health.relay) ? { ...shown, refused: "origin" as const } : shown;
    });
    return { path: this.lastRelay ? { via: "relay", relay: this.lastRelay } : null, relays };
  }

  /**
   * Back online on some network: relays that failed (or rate limited this address) on the old one are asked again.
   * `returned`: the app is back in front on the same network: the pushed streams still up stay as they are, and what
   * each relay can do (batch reads, push) is still known.
   */
  networkChanged(params: { returned?: boolean } = {}): void {
    if (this.closed) return;
    this.breaker.reset();
    this.networkCooldown.clear();
    this.coolingDown.clear();
    this.slowUntil.clear();
    if (!params.returned) this.batchCapability.clear();
    this.pushSubscriber?.networkChanged(params);
    this.changed("recovered");
  }

  /** Cached batch GET support status for `relay` (`supported`, `unsupported`, or `unknown`). */
  batchSupport(relay: string): BatchCapabilityState {
    const normalized = normalizeRelayUrl(relay);
    return normalized ? this.batchCapability.get(normalized) : "unknown";
  }

  /** Cached push subscription support status for `relay` (`ws`, `sse`, `unsupported`, or `unknown`). */
  pushSupport(relay: string): PushCapabilityState {
    return this.pushSubscriber ? this.pushSubscriber.pushSupport(relay) : "unknown";
  }

  /** Whether `pubKeyZ32` is actively covered by at least one connected relay push stream in this pool. */
  isPushSubscribed(pubKeyZ32: string): boolean {
    return !this.closed && (this.pushSubscriber?.isPushed(pubKeyZ32) ?? false);
  }

  /** Alias for `isPushSubscribed`: whether `pubKeyZ32` is actively pushed on at least one live relay connection. */
  isPushed(pubKeyZ32: string): boolean {
    return this.isPushSubscribed(pubKeyZ32);
  }

  /** Whether `pubKeyZ32` is actively covered by `relay`'s connected push stream in this pool. */
  isPushedOn(relay: string, pubKeyZ32: string): boolean {
    return !this.closed && (this.pushSubscriber?.isPushedOn(relay, pubKeyZ32) ?? false);
  }

  /**
   * Subscribes `onRecord` to verified live push updates for `pubKeyZ32` across push-capable relays in this pool.
   * Standard non-push relays (`404`/`405`/`501`/`426`) mark unsupported once for `PUSH_CAPABILITY_TTL_MS` with zero
   * circuit-breaker strikes and zero budget penalty. Returns an idempotent unsubscribe function.
   */
  subscribeKey(pubKeyZ32: string, onRecord: RelayPushCallback, options?: WatchKeyOptions & { automatic?: boolean }): () => void {
    if (!isZ32Key(pubKeyZ32)) {
      throw new Error("Invalid public key: expected canonical 52-char z-base-32");
    }
    if (this.closed || !this.pushEnabled || (options?.automatic && !this.autoPushEnabled)) {
      return () => {};
    }
    let listeners = this.keyListeners.get(pubKeyZ32);
    if (!listeners) {
      listeners = new Set();
      this.keyListeners.set(pubKeyZ32, listeners);
    }
    listeners.add(onRecord);

    const subscriber = this.ensurePushSubscriber();
    if (options?.knownSeq !== undefined) {
      subscriber.recordKnownSeq(pubKeyZ32, options.knownSeq);
    } else {
      const cached = this.newest.get(pubKeyZ32);
      if (cached && withinSkew(cached.timestampMicros)) {
        subscriber.recordKnownSeq(pubKeyZ32, cached.timestampMicros);
      }
    }

    if (!this.keyUnsubscribers.has(pubKeyZ32)) {
      const unsub = subscriber.watch(pubKeyZ32, (packet, meta) => this.handlePushedPacket(packet, meta));
      this.keyUnsubscribers.set(pubKeyZ32, unsub);
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.unwatchKey(pubKeyZ32, onRecord);
    };
  }

  /** Removes `onRecord` (or all listeners when omitted) for `pubKeyZ32` and unsubscribes on the push stream when empty. */
  unwatchKey(pubKeyZ32: string, onRecord?: RelayPushCallback): void {
    const listeners = this.keyListeners.get(pubKeyZ32);
    if (!listeners) return;
    if (onRecord) {
      listeners.delete(onRecord);
      if (listeners.size > 0) return;
    } else {
      listeners.clear();
    }
    this.keyListeners.delete(pubKeyZ32);
    this.pushedUnread.delete(pubKeyZ32);
    this.readAt.delete(pubKeyZ32);
    for (const slot of this.relayReadAt.keys()) {
      if (slot.slice(slot.lastIndexOf(" ") + 1) === pubKeyZ32) this.relayReadAt.delete(slot);
    }
    const unsub = this.keyUnsubscribers.get(pubKeyZ32);
    if (unsub) {
      this.keyUnsubscribers.delete(pubKeyZ32);
      unsub();
    }
  }

  /** Closes all active push streams, pending coalescing timers, and background catch-up timers on this pool. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.catchUpTimer !== null) {
      clearTimeout(this.catchUpTimer);
      this.catchUpTimer = null;
    }
    for (const batch of this.pendingBatches.values()) {
      batch.flushed = true;
      if (batch.timer) {
        clearTimeout(batch.timer);
        batch.timer = undefined;
      }
      this.releaseBatchProbe(batch);
      for (const list of batch.waiters.values()) {
        for (const w of list) this.finishWaiter(w, { kind: "cancelled" });
      }
    }
    this.pendingBatches.clear();
    this.batchProbing.clear();
    this.probePendingKeys.clear();
    this.keyListeners.clear();
    this.keyUnsubscribers.clear();
    this.pushedUnread.clear();
    this.relayReadAt.clear();
    this.pushConnectedRelays.clear();
    this.pushDisconnectedAt.clear();
    if (this.pushSubscriber) {
      this.pushSubscriber.close();
      this.pushSubscriber = null;
    }
  }

  private ensurePushSubscriber(): RelayPushSubscriber {
    if (!this.pushSubscriber) {
      const userOnState = this.pushOptions.onRelayState;
      this.pushSubscriber = new RelayPushSubscriber({
        relays: this.relays,
        fetch: this.fetchFn,
        blockedFor: (relay) => this.breaker.blockedFor(relay),
        ...this.pushOptions,
        onRelayState: (event) => {
          this.handlePushRelayState(event);
          userOnState?.(event);
        },
      });
    }
    return this.pushSubscriber;
  }

  private handlePushRelayState(event: RelayPushStateEvent): void {
    if (event.state === "connected") {
      this.pushConnectedRelays.add(event.relay);
      return;
    }
    if (this.pushConnectedRelays.delete(event.relay)) {
      this.dropRelayPushFreshness(event.relay);
    }
  }

  /**
   * Drops push freshness marks (`relayReadAt`) for `relay` when its push connection disconnects, and recomputes or
   * clears `readAt` / `pushedUnread` for keys whose freshness came solely from `relay` so the first read after a
   * reconnect queries the relay (warming a restarted proxy relay's cold cache from upstream).
   */
  private dropRelayPushFreshness(relay: string): void {
    this.pushDisconnectedAt.set(relay, Date.now());
    const prefix = `${relay} `;
    for (const slot of this.relayReadAt.keys()) {
      if (!slot.startsWith(prefix)) continue;
      const key = slot.slice(prefix.length);
      this.relayReadAt.delete(slot);
      let latestOther: number | undefined;
      for (const other of this.relays) {
        if (other === relay) continue;
        const at = this.relayReadAt.get(`${other} ${key}`);
        if (at !== undefined && (latestOther === undefined || at > latestOther)) {
          latestOther = at;
        }
      }
      if (latestOther !== undefined) {
        this.readAt.set(key, latestOther);
      } else {
        this.readAt.delete(key);
        this.pushedUnread.delete(key);
      }
    }
  }

  private handlePushedPacket(packet: SignedPacket, meta: RelayPushDeliveryMeta): void {
    if (this.closed) return;
    const key = packet.pubKeyZ32;
    const prev = this.newest.get(key);
    const next = this.newer(key, prev, packet);
    const changed = !prev || next.timestampMicros !== prev.timestampMicros;
    this.sawTimestamp(key, packet.timestampMicros);
    this.newest.set(key, next);
    this.missing.delete(key);
    // A pushed frame proves the persistent stream is alive, not that HTTP GET/PUT answers: leave the HTTP
    // circuit breaker, GET network cool-down, slow demotion, and unanswering timestamps untouched.
    const now = Date.now();
    this.lastRelay = meta.relay;
    this.answeredRead(key);
    this.markRelayRead(meta.relay, key, now);
    this.readFrom(key, meta.relay);
    if (!changed) return;
    this.pushedUnread.add(key);
    const listeners = this.keyListeners.get(key);
    if (!listeners || listeners.size === 0) return;
    for (const cb of [...listeners]) {
      if (!this.keyListeners.get(key)?.has(cb)) continue;
      try {
        cb(next, meta);
      } catch {
        // Isolate listener errors from sibling subscribers.
      }
    }
  }

  /**
   * `PkarrTransport.forget`: the packets and dates this client kept under these keys go, on every relay (`written`,
   * `newest`, `lastTimestamp`, `seenTimestamp`, `lastPut`). A spare invite replaced unused left them here for its two keys
   * for good: an idle CLI daemon gained 8 keys an hour (343 in `written` and 690 `lastPut` entries after a day). The maps
   * that bound themselves (`readAt`, `lastReadFrom`, `heldBack`, `heldTracedAt`, `missing`, the turns) and the catch-ups, which go once
   * put, are left as they are. A later put under one of these keys goes as a key's first.
   */
  forget(keys: Iterable<string>): void {
    const gone = new Set(keys);
    if (gone.size === 0) return;
    for (const key of gone) {
      for (const perKey of [this.lastTimestamp, this.seenTimestamp, this.newest, this.written, this.aheadSeen]) perKey.delete(key);
      this.pushedUnread.delete(key);
    }
    // Per relay and key (`${relay} ${key}`), on the relays set now and any set before.
    for (const slot of this.lastPut.keys()) if (gone.has(slot.slice(slot.lastIndexOf(" ") + 1))) this.lastPut.delete(slot);
    for (const slot of this.relayReadAt.keys()) if (gone.has(slot.slice(slot.lastIndexOf(" ") + 1))) this.relayReadAt.delete(slot);
    this.pushSubscriber?.forget(gone);
  }

  /** Called when a relay trips or recovers. */
  subscribe(listener: (change?: DiscoveryChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** `change` left out: only what `discovery` says changed (a relay's refusal of this app's origin). */
  private changed(change?: DiscoveryChange): void {
    for (const listener of this.listeners) try { listener(change); } catch { /* a listener that fails must not fail a request */ }
  }

  /**
   * The relay answered `status` (`said`: the body of a 403, read): a self-hosted relay whose `GHOSTLY_RELAY_ORIGINS`
   * leaves this app's origin out answers every request `403 {"error":"Origin not allowed"}` (infra/services/pkarr-relay),
   * which the breaker counts as a relay down. Kept for Settings to name the origin to add, until it answers otherwise.
   */
  private originAnswer(relay: string, status: number, said?: Uint8Array): void {
    const refuses = status === 403 && !!said && /Origin not allowed/.test(new TextDecoder().decode(said));
    if (refuses === this.originRefused.has(relay)) return;
    if (refuses) this.originRefused.add(relay); else this.originRefused.delete(relay);
    this.changed();
  }

  /** What the relay did, for its breaker. */
  private answered(relay: string, failure?: { kind: RelayFailure; reason: string }, method?: "GET" | "PUT"): void {
    if (failure) { this.breaker.failure(relay, failure.kind, failure.reason); return; }
    // It answered this kind of request: an earlier failure of it no longer keeps the next one back.
    if (method) this.networkCooldown.delete(`${method} ${relay}`);
    this.breaker.success(relay, this.relays);
  }

  setRelays(relays: string[]): void {
    const normalized = relays
      .map(normalizeRelayUrl)
      .filter((r): r is string => r !== null);
    this.relays = [...new Set(normalized)];
    const keep = new Set(this.relays);
    this.batchCapability.prune(keep);
    for (const slot of this.relayReadAt.keys()) if (!keep.has(slot.slice(0, slot.lastIndexOf(" ")))) this.relayReadAt.delete(slot);
    for (const r of this.pushDisconnectedAt.keys()) if (!keep.has(r)) this.pushDisconnectedAt.delete(r);
    for (const r of this.originRefused) if (!keep.has(r)) this.originRefused.delete(r);
    if (!this.closed) this.pushSubscriber?.setRelays(this.relays);
  }

  describe(): { protocol: string; relays: string[] } {
    return { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: [...this.relays] };
  }

  /**
   * Publishes to every relay. Peers may be configured with different relay
   * sets; writing everywhere keeps the overlap warm, the DHT covers the rest.
   * Returns once one relay took the packet: the others finish in the background.
   */
  async publish(identity: Identity, records: GhostRecord[], options: PkarrRequestOptions = {}): Promise<void> {
    if (this.relays.length === 0) throw new PublishFailedError("No Pkarr relays configured", false);
    await this.publishDated(identity, records, (key, payload, timestamp, conflict) => this.putEverywhere(key, payload, timestamp, options, conflict), options);
  }

  /**
   * The time the next packet under a key is dated: this clock's, and past every packet this client put or read there.
   * BEP44 sequence numbers must strictly increase, and the clock that dated the last one may not be this one's.
   */
  nextTimestamp(pubKeyZ32: string): bigint {
    const now = BigInt(Date.now()) * 1000n;
    const last = this.lastTimestamp.get(pubKeyZ32) ?? 0n, seen = this.seenTimestamp.get(pubKeyZ32) ?? 0n;
    const floor = last > seen ? last : seen;
    const timestamp = now > floor ? now : floor + 1n;
    this.lastTimestamp.set(pubKeyZ32, timestamp);
    return timestamp;
  }

  /**
   * Signs the records, dated by `nextTimestamp`, and hands the payload to `put` (the relays; the CLI adds the DHT).
   * When every relay's budget (or rate limit) holds this asker back, it throws that wait before signing anything
   * (`publishWait`): a daemon at its budget signed about 500 packets a minute that never went out. `elsewhere`: `put`
   * also takes the packet where no budget holds it back (the CLI's DHT), so it is signed whatever the relays say.
   * `put` calls `conflict` for a relay that answered 409: it holds a packet under this key dated at or after this one,
   * which this client has not read (an inviter's warm packet under the key it gave its contact, from a clock ahead of
   * this one). That packet is read from that relay, and the records go again dated just past it, once. Without this
   * the packet was refused until this device's clock passed the other one's, however long that took, and on a relay
   * that did take it, readers still preferred the later-dated empty packet of another relay. `read`: how to learn the
   * held packet's date where it is not a relay to ask (the CLI's DHT, whose nodes answer 302 for a later-dated packet).
   */
  async publishDated(identity: Identity, records: GhostRecord[],
    put: (pubKeyZ32: string, payload: Uint8Array, timestamp: bigint, conflict: (relay: string, read?: () => Promise<bigint | null>) => void) => Promise<void>,
    options: PkarrRequestOptions = {}, again = false, elsewhere = false): Promise<void> {
    const key = identity.pubKeyZ32;
    // Before the packet is signed and dated: a publish no relay takes now costs no signature, and moves no date on.
    if (!again && !elsewhere) {
      const held = this.publishWait(key, asker(options, true));
      if (held) throw new DiscoveryBudgetError(held.wait, `Publish held back on every relay: ${held.reasons.join("; ")}`);
      const refused = this.refusedEverywhere(key, asker(options, true));
      if (refused) throw refused;
    }
    const timestamp = this.nextTimestamp(key);
    let redated: Promise<boolean> | undefined;
    // A packet dated past the skew, but within `PKARR_RECOVER_AHEAD_MS`, that a relay which refused this one holds: the
    // date the next try goes just past, if every relay refuses this one (`publishDated`'s catch).
    let restartAt: bigint | undefined;
    const conflict = (relay: string, read?: () => Promise<bigint | null>) => {
      if (again || redated) return;
      redated = (async () => {
        const held = read ? await read().catch(() => null) : await this.heldAt(relay, key, asker(options, true));
        if (held !== null && held >= timestamp && recoverable(held)) restartAt = held;
        // This client's dates under the key still follow a packet it put while its clock ran ahead past the skew, and
        // this relay, one that lets a packet dated now replace one dated past the skew (the self-hosted Pkarr relay),
        // holds one dated now and refuses them. The relays that keep the packet dated latest (Pkarr's) may have taken
        // this one: that relay still gets the records, at once, dated by this clock, and so do this client's next packets
        // under the key. Without this, on the default relays, that relay kept a packet dated now from before for as long
        // as the clock had been ahead, and a reader that read it there went back to it.
        if (held !== null && held < timestamp && withinSkew(held) && !withinSkew(timestamp)) {
          // A later publication of this key went out meanwhile: it is dated past this one, and redates the same way.
          if (this.lastTimestamp.get(key) !== timestamp) return true;
          traceLink(key, "publish-redated", { aheadMs: Number((held - timestamp) / 1000n), relay, clockRanAhead: true });
          this.lastTimestamp.set(key, held);
          await this.publishDated(identity, records, put, options, true, elsewhere);
          return true;
        }
        // Not dated later than this one: the relay was still putting another packet. The caller tries again, as before.
        // Dated too far ahead to follow (`seenTimestamp`): that relay keeps it, the others take this one.
        if (held === null || held < timestamp || !withinSkew(held)) return false;
        traceLink(key, "publish-redated", { aheadMs: Number((held - timestamp) / 1000n), relay });
        // A later publication of this key took over meanwhile: it is dated past what was just read.
        if (this.lastTimestamp.get(key) !== timestamp) return true;
        await this.publishDated(identity, records, put, options, true, elsewhere);
        return true;
      })();
      redated.catch(() => {});
    };
    try { await put(key, createRelayPayload(identity, records, timestamp), timestamp, conflict); }
    catch (error) {
      // Refused everywhere, and somewhere for a later-dated packet: what the publication dated past it did is the answer.
      const pending = redated as Promise<boolean> | undefined;
      if (pending && await pending.catch((later: unknown) => { throw laterRound(error, later); })) return;
      // Refused everywhere while a relay holds a packet dated past the skew (within `PKARR_RECOVER_AHEAD_MS`): a clock,
      // here or where another writer of the key is, ran that far ahead for a moment (a wrong time zone, a manual change
      // set right), and every relay that keeps the packet dated latest took it, so none takes a packet dated now until
      // this clock passes it, an hour or more. Only when refused everywhere: when a relay took this packet dated now,
      // readers find it there, and dating past a packet dated ahead whenever some relay holds one would have two writers
      // date past each other's packets in turn. Once, the records go again dated just past it; this client's next packets
      // under the key follow (`nextTimestamp`), and readers take a packet dated ahead the first time they see it
      // (`newer`). Not when a later publication of the key went out meanwhile.
      const held = restartAt as bigint | undefined;
      if (held === undefined || again || this.lastTimestamp.get(key) !== timestamp) throw error;
      traceLink(key, "publish-redated", { aheadMs: Number((held - timestamp) / 1000n), clockRanAhead: true });
      this.lastTimestamp.set(key, held);
      await this.publishDated(identity, records, put, options, true, elsewhere).catch((later: unknown) => { throw laterRound(error, later); });
    }
  }

  /** `PkarrTransport.publishHeld`: `publishDated`'s check before signing, for a payload signed elsewhere in this process. */
  publishHeld(pubKeyZ32: string, options: PkarrRequestOptions = {}): DiscoveryBudgetError | null {
    if (this.relays.length === 0) return null;
    const held = this.publishWait(pubKeyZ32, asker(options, true));
    return held ? new DiscoveryBudgetError(held.wait, `Publish held back on every relay: ${held.reasons.join("; ")}`) : null;
  }

  /**
   * How long until some relay takes a publish of this asker, and why each holds it back; null when one would now. Walks the relays as `put` does,
   * without asking any: a relay the budget holds back gets its refused `take` (the asker's write then waits first in
   * line, as when `put` is refused), one rate limiting or throttling this address is a wait, one left alone for failing
   * is none. Null too when a relay fails another way (its network cooling down): the publish then goes, and fails, as
   * before, and when no relay is held back at all.
   */
  private publishWait(pubKeyZ32: string, who: Asker): { wait: number; reasons: string[] } | null {
    const probe = this.breaker.allDownProbe(this.relays);
    let wait = Infinity;
    const held: string[] = [], reasons: string[] = [];
    for (const relay of this.relays) {
      if (relay !== probe && this.networkCoolingDown(relay, "PUT")) return null;
      const limited = this.rateLimitedFor(relay);
      if (limited > 0) { wait = Math.min(wait, limited); reasons.push(`${relay}: Discovery relay is cooling down after a 429; retry shortly`); continue; }
      const blocked = relay === probe ? 0 : this.breaker.blockedFor(relay);
      if (blocked > 0) {
        if (this.breaker.blockedKind(relay) === "throttled") { wait = Math.min(wait, blocked); reasons.push(`${relay}: Discovery relay is throttling this address; retry shortly`); }
        else reasons.push(`${relay} is left alone after failing`);
        continue;
      }
      if (this.heldFor(relay, who, Date.now(), pubKeyZ32) <= 0) return null;
      held.push(relay);
      const left = this.heldFor(relay, who);
      wait = Math.min(wait, left);
      reasons.push(`${relay}: discovery budget reached; retry in ${Math.ceil(left / 1000)} s`);
    }
    if (wait === Infinity) return null;
    // Held back everywhere: refused as `put` would be, so what a refusal notes holds (this write goes first once a
    // request frees, a chat's need of its reserve). Only now: a publish another relay takes leaves no write waiting.
    for (const relay of held) this.take(relay, who, pubKeyZ32);
    return { wait, reasons };
  }

  /**
   * A publish that every relay would refuse now without being asked (its network cooling down, left alone after failing,
   * its rate limit or this asker's budget), and not as a wait alone (`publishWait` says those): the failure `putEverywhere`
   * would end in, in the same words, said before the packet is signed and dated. Null when some relay would be asked. With
   * every relay out of reach on a page that is online, each chat signed a packet every few seconds that went nowhere: ~58
   * a second at 300 chats (bug hunt, 2026-11-12).
   */
  private refusedEverywhere(pubKeyZ32: string, who: Asker): PublishFailedError | null {
    const probe = this.breaker.allDownProbe(this.relays);
    const now = Date.now();
    const reasons: string[] = [], held: string[] = [];
    for (const relay of this.relays) {
      const refused = this.refusal(relay, relay === probe);
      if (refused) { reasons.push(String(refused)); continue; }
      if (this.heldFor(relay, who, now, pubKeyZ32) <= 0) return null;
      held.push(relay);
      reasons.push(String(new DiscoveryBudgetError(this.heldFor(relay, who))));
    }
    const askedAgainIn = this.askedAgainIn(pubKeyZ32, who);
    // Refused by its budget, as `put` would be: this write goes first once a request frees.
    for (const relay of held) this.take(relay, who, pubKeyZ32);
    return new PublishFailedError(`Publish failed on every relay: ${reasons.join("; ")}`, false, askedAgainIn);
  }

  /**
   * How long until `put` asks some relay for a publish of this asker, while each one refuses it here now (`refusal`, or
   * its budget); undefined when one would be asked now. A link that failed to publish tries again then
   * (`PublishFailedError.askedAgainInMs`): a try before is refused the same way, and one at that time is what asks the
   * relays (the probe while every one is left alone) and finds them back.
   */
  private askedAgainIn(pubKeyZ32: string, who: Asker): number | undefined {
    const probe = this.breaker.allDownProbe(this.relays);
    const now = Date.now();
    let wait = Infinity;
    for (const relay of this.relays) {
      const refused = this.refusal(relay, relay === probe);
      if (!refused && this.heldFor(relay, who, now, pubKeyZ32) <= 0) return undefined;
      wait = Math.min(wait, refused ? this.refusedFor(relay, refused, now) : this.heldFor(relay, who));
    }
    return Number.isFinite(wait) ? Math.max(0, wait) : undefined;
  }

  /** How long until `put` asks this relay again, as `refusal` refused it now (Infinity: never, a relay no longer listed). */
  private refusedFor(relay: string, refused: Error, now: number): number {
    if (isDiscoveryBudgetError(refused)) return refused.retryInMs;
    if (!this.relays.includes(relay)) return Infinity;
    // Its network cooling down, left alone for failing, or both: whichever ends later, unless the probe asked while
    // every relay is left alone comes first (it skips the cooldown).
    const cooling = (this.networkCooldown.get(`PUT ${relay}`) ?? now) - now;
    const askedAgain = this.breaker.askedAgainIn(relay, this.relays);
    return askedAgain < this.breaker.blockedFor(relay) ? askedAgain : Math.max(cooling, askedAgain);
  }

  /** What `put` refuses a request to this relay with before its budget is asked; null when it gets that far. */
  private refusal(relay: string, probe: boolean): Error | null {
    // Taken off the list (`setRelays`) while a publish that started before waited on it: it gets nothing more.
    if (!this.relays.includes(relay)) return new RelayLeftAloneError(`${relay} is no longer a listed relay`);
    if (!probe && this.networkCoolingDown(relay, "PUT")) return new RelayNoAnswerError(`${relay} did not answer a moment ago; retry shortly`, false);
    const limited = this.rateLimitedFor(relay);
    if (limited > 0) return new DiscoveryBudgetError(limited, "Discovery relay is cooling down after a 429; retry shortly");
    const blocked = probe ? 0 : this.breaker.blockedFor(relay);
    if (blocked > 0) {
      if (this.breaker.blockedKind(relay) === "throttled") return new DiscoveryBudgetError(blocked, "Discovery relay is throttling this address; retry shortly");
      return new RelayLeftAloneError(`${relay} is left alone after failing; asked again in ${Math.max(1, Math.ceil(this.breaker.askedAgainIn(relay, this.relays) / 1000))} s`);
    }
    return null;
  }

  /** One relay's packet for a key, read now: its time, kept for `nextTimestamp`. Null when it has none or does not answer. */
  private async heldAt(relay: string, pubKeyZ32: string, who: Asker): Promise<bigint | null> {
    if (!this.relays.includes(relay) || !this.take(relay, who, pubKeyZ32)) return null;
    try {
      let payload: Uint8Array | undefined;
      const response = await this.request(`${relay}/${pubKeyZ32}`, { method: "GET" }, async (r, signal) => {
        if (r.ok && r.status !== 404) payload = await readRelayBody(r, signal);
      });
      if (!response.ok || !payload) return null;
      const packet = parseRelayPayload(pubKeyZ32, payload);
      this.sawTimestamp(pubKeyZ32, packet.timestampMicros);
      return packet.timestampMicros;
    } catch { return null; }
  }

  /** A packet under this key was read (on a relay, or by the CLI on the DHT): its time, for `nextTimestamp`. */
  sawTimestamp(pubKeyZ32: string, timestamp: bigint): void {
    if (withinSkew(timestamp) && timestamp > (this.seenTimestamp.get(pubKeyZ32) ?? 0n)) this.seenTimestamp.set(pubKeyZ32, timestamp);
  }

  /**
   * The packet this client keeps for a key, of the one it kept and one just read: `newerPacket`, except for a packet
   * dated past the skew but within `PKARR_RECOVER_AHEAD_MS` that this client has not seen before (none read here was
   * dated as late). Relays keep the packet dated latest, so one dated an hour ahead holds a key on every relay until a
   * writer dates past it (`publishDated`): read now for the first time, it came after the one kept, whatever its date
   * says, and is taken. Read again, it is not new: a packet dated now, read since on another relay, stays over it, so
   * a packet dated ahead still never keeps a later one from being taken. Anyone who can sign under the key can put a
   * packet dated now too: taking a new one dated ahead gives no signer more than that.
   */
  private newer(key: string, known: SignedPacket | undefined, packet: SignedPacket): SignedPacket {
    const at = packet.timestampMicros;
    if (recoverable(at) && at > (this.aheadSeen.get(key) ?? 0n)) {
      this.aheadSeen.set(key, at);
      if (known && withinSkew(known.timestampMicros)) return packet;
    }
    return newerPacket(known, packet)!;
  }

  /**
   * Puts a payload `publishDated` just signed, dated `timestamp`, on every relay. Its signature is not checked: it was
   * made here (`publishPayload` checks one signed elsewhere, to read its sequence number). `conflict`: as `publishDated`
   * gives it.
   */
  async putSigned(pubKeyZ32: string, payload: Uint8Array, timestamp: bigint, options: PkarrRequestOptions = {}, conflict?: (relay: string) => void): Promise<void> {
    if (this.relays.length === 0) throw new PublishFailedError("No Pkarr relays configured", false);
    await this.putEverywhere(pubKeyZ32, payload, timestamp, options, conflict);
  }

  /**
   * Puts a payload signed elsewhere (a did:dht document), byte for byte, on every relay; one signed here says its date
   * (`signedAt`) and is not checked again. `conflict`: as `publishDated` gives it.
   */
  async publishPayload(pubKeyZ32: string, payload: Uint8Array, options: PkarrRequestOptions = {}, conflict?: (relay: string) => void): Promise<void> {
    if (this.relays.length === 0) throw new PublishFailedError("No Pkarr relays configured", false);
    const seq = options.signedAt ?? openRelayPayload(pubKeyZ32, payload).seq;
    if (options.signedAt === undefined || !options.redate) return this.putEverywhere(pubKeyZ32, payload, seq, options, conflict);
    await this.putRedated(pubKeyZ32, payload, seq, options, PAYLOAD_REDATES);
  }

  /**
   * A payload every relay's budget held back while another path took it (the CLI's DHT): the publish is out, and each
   * relay gets it once its budget frees a request for the same asker (`catchUpLater`), unless a newer packet of the key
   * goes there first. Retried by the link instead, each try was signed and put on the DHT again (1-1.6 puts a minute per
   * chat at budget, not one per 4 min). `timestamp`: its date when signed here; read from the payload otherwise.
   */
  putLater(pubKeyZ32: string, payload: Uint8Array, timestamp: bigint | undefined, options: PkarrRequestOptions = {}): void {
    const at = timestamp ?? options.signedAt ?? openRelayPayload(pubKeyZ32, payload).seq;
    try { this.written.set(pubKeyZ32, readOwnRelayPayload(pubKeyZ32, payload)); } catch { /* not a packet a read would take either */ }
    for (const relay of this.relays) this.catchUpLater(relay, pubKeyZ32, payload, at, asker(options, true));
  }

  /**
   * A payload signed in this process (a group edge's offer or answer, `CarriedTransport`) put on every relay, past what
   * a relay that answers 409 holds: that one is read, and the records go again at once, signed by `options.redate` dated
   * just past it, `left` times at most. A packet put here is the key's latest too: a publish dated here next
   * (`nextTimestamp`, the goodbye after the edge stops) goes past it. Before, the 409 failed the publish (or, when another
   * relay took it, left the relay's copy in place), the link tried again 4 s on with its clock's date, refused as long as
   * the relay's copy was later, and an edge started again in the same millisecond lost its new offer to its last one.
   */
  private async putRedated(key: string, payload: Uint8Array, timestamp: bigint, options: PkarrRequestOptions, left: number): Promise<void> {
    if (timestamp > (this.lastTimestamp.get(key) ?? 0n)) this.lastTimestamp.set(key, timestamp);
    let redated: Promise<boolean> | undefined;
    const conflict = (relay: string) => {
      if (left <= 0 || redated) return;
      redated = (async () => {
        const held = await this.heldAt(relay, key, asker(options, true));
        // Not dated at or after this one: the relay was still putting another packet. The caller tries again, as before.
        if (held === null || held < timestamp || !withinSkew(held)) return false;
        // A later packet of this key went out meanwhile: it is dated past this one, and is what the relays should hold.
        if (this.lastTimestamp.get(key) !== timestamp) return true;
        const again = options.redate!(held);
        if (!again) return true;
        traceLink(key, "publish-redated", { aheadMs: Number((held - timestamp) / 1000n), relay });
        await this.putRedated(key, again.payload, again.signedAt, { ...options, signedAt: again.signedAt }, left - 1);
        return true;
      })();
      redated.catch(() => {});
    };
    try { await this.putEverywhere(key, payload, timestamp, options, conflict); }
    catch (error) {
      const pending = redated as Promise<boolean> | undefined;
      if (!pending || !(await pending.catch((later: unknown) => { throw laterRound(error, later); }))) throw error;
    }
  }

  /**
   * Puts the packet on every relay and settles as soon as one of them took it. A relay that is slow to
   * answer (one that stores the packet and answers the PUT only at the timeout) must not hold a link's
   * presence, offer or answer back: the rest finish in the background, their outcomes still counted.
   * When no relay takes it, this waits for all of them to say why.
   */
  private putEverywhere(pubKeyZ32: string, payload: Uint8Array, timestamp: bigint, options: PkarrRequestOptions, conflict?: (relay: string) => void): Promise<void> {
    // A record read, changed and written back (a lobby, a knock record) is read from the relays the next time.
    this.readAt.delete(pubKeyZ32);
    this.pushedUnread.delete(pubKeyZ32);
    for (const relay of this.relays) this.relayReadAt.delete(`${relay} ${pubKeyZ32}`);
    // Published now: its next read is no longer one of a key nobody has (`HEDGE_MISSING_MS`).
    this.missing.delete(pubKeyZ32);
    const waitingBefore = new Map(this.writeWaiting);
    const writer = firstWriter(asker(options, true));
    // Out on one relay: the link will not try again, so a relay that refused it has no write to wait for.
    const noWriteWaits = () => {
      if (!writer) return;
      for (const relay of this.relays) {
        const key = `${writer} ${relay}`;
        if (this.writeWaiting.get(key) !== waitingBefore.get(key)) this.writeWaiting.delete(key);
      }
    };
    // Every relay left alone for failing: one of them is asked anyway, now and then (`allDownProbe`).
    const probe = this.breaker.allDownProbe(this.relays);
    // Whether the first relay whose budget took the packet took it too: each `put` takes its request before it awaits.
    let first: Promise<boolean> | undefined;
    // A group edge's offer or answer is on two relays, not on the one that took it: one that failed it (no answer, an
    // error of its own) gets it again once, as one its budget held back does, both on the edges' floor, not behind
    // background looks. A member reading the other relay found the edge's older offer (or none) until its next packet.
    const edgeSignal = isGroupSignal(asker(options, true));
    const failed = new Set<string>();
    // Each relay that surely does not hold the packet: not asked now, refused in an answer (a 4xx), or never reached.
    // The list this publish started with: `setRelays` may change `this.relays` while its puts are out.
    const relays = this.relays;
    const nowhere = relays.map(() => false);
    const puts = relays.map(async (relay, i) => {
      const slot = `${relay} ${pubKeyZ32}`;
      const previous = this.lastPut.get(slot);
      this.lastPut.set(slot, timestamp);

      // A chat's packet another relay is taking, while chats need the relays: a copy here now would take a request their
      // reserve keeps (`spareHeldFor`). It comes later (`catchUpLater`), unless that relay does not take it. An app
      // opened with 30 contacts online wrote each offer to both relays, and the chats whose contact's offer or answer
      // came a few seconds later found both minutes spent: 11 of 30 were down past the first minute (2026-10-14).
      // That relay's answer is waited for `SLOW_MS` at most: one slow to say it took the packet (up to the 10 s
      // timeout) held the copy here, and a contact reading this relay found nothing, as long.
      if (first && isChat(asker(options, true)) && this.spareHeldFor(relay, Date.now()) > 0 && await answeredWithin(first, SLOW_MS)) {
        nowhere[i] = true;
        throw new DiscoveryBudgetError(Math.max(CATCH_UP_MIN_MS, this.spareHeldFor(relay, Date.now())));
      }
      // A relay refuses (428) to replace a packet whose DHT put is still in flight, unless told which
      // packet is being replaced. Links publish in bursts (a message, its ack, a signal), so say so.
      let response: Response;
      try {
        response = await this.put(relay, pubKeyZ32, payload, previous, asker(options, true), relay === probe, (ok) => { first ??= ok; });
        // 412: the relay never got `previous` (it was busy, or restarted). This client's packet is the one to replace, so insist.
        if (response.status === 412) response = await this.put(relay, pubKeyZ32, payload, undefined, asker(options, true));
      } catch (error) {
        if (!isDiscoveryBudgetError(error) && !(error instanceof RelayLeftAloneError)) failed.add(relay);
        nowhere[i] = isDiscoveryBudgetError(error) || error instanceof RelayLeftAloneError || (error instanceof RelayNoAnswerError && !error.sent);
        // An older packet of the key waiting for this relay (`catchUpLater`) waits on with this one in its place, as this
        // one asks (a chat's upkeep in the background). Dropped when the newer one was tried, a background write that the
        // budget held on every relay left the key with no copy waiting there: 10 of a daemon's 50 chats' packets never
        // reached a relay in 20 minutes. Kept as the older one asked, a daemon's 600 first packets at its start went as
        // chats' writes, and took every request for 10 minutes.
        if (this.catchUp.has(slot) && isDiscoveryBudgetError(error)) this.catchUpLater(relay, pubKeyZ32, payload, timestamp, asker(options, true));
        throw error;
      }
      // Out here: no older packet of the key waits for this relay any more. A newer one queued while this relay was slow
      // to answer stays (`catchUpLater`): dropped, the relay kept this older packet until the key's next publish.
      if (response.ok && (this.catchUp.get(slot)?.timestamp ?? 0n) <= timestamp) this.dropCatchUp(relay, pubKeyZ32);
      // The relay answered that it did not take it. A server error (5xx) says nothing of what it kept.
      nowhere[i] = response.status >= 400 && response.status < 500;
      if (response.status >= 500 || response.status === 428) failed.add(relay);
      // 409: this relay holds a packet under the key dated at or after this one (`publishDated` reads it and dates past it).
      if (response.status === 409) conflict?.(relay);
      // The relay's own rate limit: this packet did not go in, and goes once the relay says so.
      if (response.status === 429) throw new DiscoveryBudgetError(this.coolDown(relay, response), `${relay} responded 429; retry shortly`);
      if (!response.ok) throw new Error(`${relay} responded ${response.status}`);
    });
    const settled = Promise.allSettled(puts);

    return new Promise<void>((resolve, reject) => {
      let accepted = false;
      for (const put of puts) {
        put.then(() => {
          if (accepted) return;
          accepted = true;
          noWriteWaits();
          // Signed here (`publishDated`) or checked on the way in (`publishPayload`): not checked a third time.
          try { this.written.set(pubKeyZ32, readOwnRelayPayload(pubKeyZ32, payload)); } catch { /* not a packet a read would take either */ }
          resolve();
        }, () => { /* read from `settled` */ });
      }
      void settled.then((results) => {
        // A relay that finished after the first one took the packet may have been refused on its retry since.
        if (accepted) {
          noWriteWaits();
          // Its budget (or its rate limit) held it back there: that relay gets it once it frees a request (`catchUp`).
          results.forEach((r, i) => {
            if (r.status !== "rejected") return;
            if (!this.relays.includes(relays[i])) return;
            if (isDiscoveryBudgetError(r.reason) || (edgeSignal && failed.has(relays[i]))) this.catchUpLater(relays[i], pubKeyZ32, payload, timestamp, edgeSignal ? asker(options, true) : CATCH_UP_ASKER);
          });
          return;
        }
        // Every relay held it back for its budget (this client's, or the relay's rate limit): a wait for the first
        // of them to free a request, not a failure.
        // So is a mix of relays held back and relays left alone for failing before (`RelayLeftAloneError`): nothing was
        // asked of those now, their outage was said when it began, and the packet goes once a held one frees a request.
        // Shown as a failure, it put "Could not publish discovery: … budget reached …" on a phone's group panel for
        // as long as the budget kept the other two relays waiting (2026-10-07).
        const held = results.map((r) => (r.status === "rejected" && isDiscoveryBudgetError(r.reason) ? r.reason : null));
        const leftAlone = (r: PromiseSettledResult<void>) => r.status === "rejected" && r.reason instanceof RelayLeftAloneError;
        const waits = held.filter((e): e is DiscoveryBudgetError => e !== null);
        const reasons = results.map((r) => (r.status === "rejected" ? String(r.reason) : "")).join("; ");
        if (waits.length === results.length) reject(new DiscoveryBudgetError(Math.min(...waits.map((e) => e.retryInMs)), `Publish held back on every relay: ${reasons}`));
        else if (waits.length && results.every((r, i) => held[i] !== null || leftAlone(r))) reject(new DiscoveryBudgetError(Math.min(...waits.map((e) => e.retryInMs)), `Publish held back on every relay not left alone: ${reasons}`));
        else reject(new PublishFailedError(`Publish failed on every relay: ${reasons}`, !nowhere.every(Boolean), this.askedAgainIn(pubKeyZ32, asker(options, true))));
      });
    });
  }

  /**
   * Public relays rate limit by IP (120 requests a minute at the time of
   * writing) and several peers may share one address, so a poll costs one
   * request: one relay is asked, the next one when this one fails, or when it
   * has not answered within `HEDGE_MS` (a hedge: the first good answer wins and
   * the other request is dropped). The newest validly signed packet seen so far
   * wins, which also covers a relay that is still serving an older cached copy.
   *
   * In turn per key: a key's next read starts at the relay after the one that answered its last read. A relay that
   * does not have a packet yet (a publish that reached only the other relay, one rate limited there) answers a key's
   * reads at most once in a row. With one turn for all keys, a link that read its peer between two other reads landed
   * on the same relay every time: a restarted member's offer, only on `pkarr.pubky.app`, went unread for 12 to 60 s
   * while the member at the other end read `pkarr.pubky.org` (bug hunt r5a, 2026-09-29). A relay found slow lately
   * (`SLOW_DEMOTE_MS`) goes after the others, whatever the turn.
   *
   * A hedge spends a second request, so it goes only where the budget has requests to spare (`hedgeRoom`), never for a
   * background read (nobody waits on it), and later for a key whose last read found nothing (`HEDGE_MISSING_MS`).
   *
   * `keptOnFailure` false: a read the relays failed throws `RelaysFailedError` with the packet they gave last, in place
   * of handing that back as their answer (a CLI asks the DHT then, `RelaysAndDht`).
   */
  async resolve(pubKeyZ32: string, options: PkarrRequestOptions = {}, keptOnFailure = true): Promise<SignedPacket | null> {
    if (this.relays.length === 0) throw new Error("No Pkarr relays configured");
    // A chat reading its contact at a slow pace has nothing due: the reserve kept for it lapses (`CHAT_RESERVE`).
    if (options.background && !options.urgent && !options.group) this.chatNeedLapsed(pubKeyZ32);
    const hadPushedUnread = this.pushedUnread.delete(pubKeyZ32);
    const now = Date.now();
    // Not one answered after now, the clock gone back since: its copy was not fresh for as long as the clock went back.
    const readAt = this.readAt.get(pubKeyZ32), age = readAt === undefined ? Infinity : now - readAt;
    if (age >= 0 && age < this.freshReadMs) {
      if (hadPushedUnread && this.isPushSubscribed(pubKeyZ32)) this.answeredRead(pubKeyZ32);
      return this.newest.get(pubKeyZ32) ?? null;
    }

    const immediateRead = !!(options.signal || options.awaited || options.resume);
    const pushWindowMs = Math.max(this.freshReadMs, this.pushPollIntervalMs);
    const isRelayPushFresh = (relay: string, at: number): boolean => {
      if (immediateRead || pushWindowMs <= 0 || !this.isPushedOn(relay, pubKeyZ32)) return false;
      const relayAt = this.relayReadAt.get(`${relay} ${pubKeyZ32}`);
      const relayAge = relayAt === undefined ? Infinity : at - relayAt;
      return relayAge >= 0 && relayAge < pushWindowMs;
    };

    const order = this.readOrder(pubKeyZ32);
    // Every relay left alone for failing: one of them is asked anyway, now and then (`allDownProbe`).
    const probe = this.breaker.allDownProbe(this.relays);
    // The soonest a relay passed over for its budget takes a request again, and whether one was down instead.
    let budgetWait = Infinity, down = false, skippedPushFresh = false;
    const who = asker(options, false);
    const lane = batchLaneOf(who);
    const tried = new Set<string>();
    let hedgeAfter = options.background ? Infinity : this.missing.has(pubKeyZ32) ? Math.max(this.hedgeMs, HEDGE_MISSING_MS) : this.hedgeMs;

    const asked = new Map<string, ReadAttempt>();
    let lastAsked = 0;
    /**
     * Picks the next relay to ask, either joining an open batch in the same `(relay, lane)` (costing zero extra HTTP
     * round-trips), opening a new coalescing batch, or sending a direct single GET when batching is disabled, the
     * relay is cached as single-GET only, or the request is a half-open circuit-breaker probe.
     */
    const ask = (hedge: boolean): boolean => {
      for (const relay of order) {
        // Taken off the list (`setRelays`) since this read began: not asked, not even as a hedge or in a failed one's place.
        if (tried.has(relay) || !this.relays.includes(relay)) continue;
        if (isRelayPushFresh(relay, Date.now())) {
          tried.add(relay);
          skippedPushFresh = true;
          continue;
        }
        if (relay !== probe && this.networkCoolingDown(relay, "GET")) { tried.add(relay); down = true; continue; }
        const limited = this.rateLimitedFor(relay);
        if (limited > 0) { tried.add(relay); budgetWait = Math.min(budgetWait, limited); continue; }
        // Its breaker is open: a relay throttling us is a wait, one failing is down. The others take its turn.
        const blocked = relay === probe ? 0 : this.breaker.blockedFor(relay);
        if (blocked > 0) {
          tried.add(relay);
          if (this.breaker.blockedKind(relay) === "throttled") budgetWait = Math.min(budgetWait, blocked); else down = true;
          continue;
        }
        // Piggyback on an open batch for the same relay and budget lane: zero extra HTTP requests against the minute.
        const existing = relay !== probe && this.canBatch(relay) ? this.openBatchFor(relay, lane, pubKeyZ32) : undefined;
        if (existing) {
          if (hedge && !this.hedgeRoom(relay)) continue;
          tried.add(relay);
          this.noteBatchPiggyback(relay, who, pubKeyZ32, Date.now());
          asked.set(relay, this.joinBatch(existing, pubKeyZ32, who));
          lastAsked = Date.now();
          return true;
        }
        // Asked before `take`, which notes a refusal (a chat's need, a waiting write): a hedge not sent is no refusal.
        if (hedge && (this.heldFor(relay, who, Date.now(), pubKeyZ32) > 0 || !this.hedgeRoom(relay))) continue;
        tried.add(relay);
        const canStart = this.canStartBatch(relay);
        const isCapabilityProbe = canStart && this.batchCapability.get(relay) === "unknown";
        const refunds: (() => void)[] | undefined = isCapabilityProbe ? [] : undefined;
        if (!this.take(relay, who, pubKeyZ32, refunds)) { budgetWait = Math.min(budgetWait, this.heldFor(relay, who, Date.now(), pubKeyZ32)); continue; }
        if (relay === probe) this.breaker.beginAllDown(relay); else this.breaker.begin(relay);
        // Half-open probes go as a single GET so a probe never sends a large batch to a recovering relay.
        const isProbing = relay === probe || this.breaker.blockedFor(relay) > 0;
        const attempt = canStart && !isProbing
          ? this.startBatch(relay, lane, pubKeyZ32, who, isCapabilityProbe, refunds)
          : this.readFromRelay(relay, pubKeyZ32);
        asked.set(relay, attempt);
        lastAsked = Date.now();
        return true;
      }
      return false;
    };
    ask(false);

    let winner: { attempt: ReadAttempt; outcome: Extract<ReadOutcome, { kind: "packet" | "missing" }> } | null = null;
    while (asked.size > 0 && !winner) {
      const hedgeIn = hedgeAfter - (Date.now() - lastAsked);
      if (hedgeIn <= 0) {
        // No relay to spare a request for a hedge: this read waits for the relays it asked.
        if (!ask(true)) hedgeAfter = Infinity;
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const hedgeDue = hedgeIn === Infinity ? null : new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), hedgeIn); });
      const settled = await Promise.race([
        ...[...asked.values()].map((attempt) => attempt.done.then((outcome) => ({ attempt, outcome }))),
        ...(hedgeDue ? [hedgeDue] : []),
      ]);
      clearTimeout(timer);
      if (!settled) continue;
      const { attempt, outcome } = settled;
      asked.delete(attempt.relay);
      const relay = attempt.relay;
      if (outcome.kind === "packet" || outcome.kind === "missing") { winner = { attempt, outcome }; break; }
      if (outcome.kind === "held") {
        budgetWait = Math.min(budgetWait, outcome.waitMs);
      } else if (outcome.kind === "throttled") {
        budgetWait = Math.min(budgetWait, this.coolDown(relay, outcome.response));
        if (!attempt.shared || !attempt.shared.failureReported) {
          if (attempt.shared) attempt.shared.failureReported = true;
          this.answered(relay, { kind: "throttled", reason: "rate limited (429)" });
        }
      } else if (outcome.kind === "failed") {
        // In a browser a rate-limited answer often arrives without CORS headers and
        // surfaces as a network error. Back off this operation and try the next relay.
        // Unlike an observable 429, this does not establish a relay-wide limit.
        if (!attempt.shared || !attempt.shared.failureReported) {
          if (attempt.shared) attempt.shared.failureReported = true;
          this.networkCooldown.set(`GET ${relay}`, Date.now() + NETWORK_ERROR_COOLDOWN_MS);
          this.answered(relay, { kind: "error", reason: outcome.reason });
        }
        down = true;
      } else if (outcome.kind === "refused") {
        // It refused this key only: no cool-down and no strike, or one key put in front of the app stalls every read.
        this.breaker.cancel(relay);
      }
      // A relay that failed (or held a fallback read) is replaced at once, with no hedge delay.
      ask(false);
    }

    if (winner) {
      const { attempt, outcome } = winner, relay = attempt.relay;
      const took = Date.now() - attempt.started;
      if (outcome.kind === "packet") {
        this.sawTimestamp(pubKeyZ32, outcome.packet.timestampMicros);
        if (withinSkew(outcome.packet.timestampMicros)) {
          this.pushSubscriber?.recordKnownSeq(pubKeyZ32, outcome.packet.timestampMicros);
        }
        this.newest.set(pubKeyZ32, this.newer(pubKeyZ32, this.newest.get(pubKeyZ32), outcome.packet));
        this.missing.delete(pubKeyZ32);
      } else {
        this.missing.delete(pubKeyZ32);
        this.missing.add(pubKeyZ32);
        if (this.missing.size > READ_TURNS_KEPT) this.missing.delete(this.missing.values().next().value!);
      }
      if (took <= SLOW_MS) {
        if (!attempt.shared?.hasInvalidPacket) this.answered(relay, undefined, "GET");
        this.slowUntil.delete(relay);
      } else {
        // It answered this kind of request: an earlier failure of it no longer keeps the next one back.
        this.networkCooldown.delete(`GET ${relay}`);
        // A slow packet counts against the relay; a slow 404 says nothing (every relay takes seconds to give one).
        if (outcome.kind === "packet") {
          if (!attempt.shared || !attempt.shared.slowReported) {
            if (attempt.shared) attempt.shared.slowReported = true;
            this.slow(relay);
          }
        } else if (!attempt.shared) {
          this.breaker.cancel(relay);
        }
      }
      // The relays still asked are dropped, after the winner's own outcome (a probe that answered is a relay to ask
      // again). One asked no later than the winner, which a relay beat with the packet, is slow. So is one beaten by a 404
      // while still silent past `HEDGE_MISSING_MS`, more than a relay takes to say 404: a relay that takes connections
      // and never answers was asked first in every read of a key nobody published yet, each one 6 s, and never tripped.
      for (const loser of asked.values()) {
        loser.controller.abort();
        if (loser.started <= attempt.started && (outcome.kind === "packet" || Date.now() - loser.started >= HEDGE_MISSING_MS)) {
          if (!loser.shared || !loser.shared.slowReported) {
            if (loser.shared) loser.shared.slowReported = true;
            this.slow(loser.relay);
          }
        } else if (!loser.shared) {
          this.breaker.cancel(loser.relay);
        }
      }
      this.lastRelay = relay;
      this.answeredRead(pubKeyZ32);
      if (attempt.started >= (this.pushDisconnectedAt.get(relay) ?? 0)) {
        this.markRelayRead(relay, pubKeyZ32);
      }
      this.readFrom(pubKeyZ32, relay);
      return this.newest.get(pubKeyZ32) ?? null;
    }

    if (skippedPushFresh) {
      if (hadPushedUnread) this.answeredRead(pubKeyZ32);
      return this.newest.get(pubKeyZ32) ?? null;
    }

    const resting = this.relays.every((r) => this.isCoolingDown(r, "GET") || this.breaker.blockedFor(r) > 0 || this.heldFor(r, who, Date.now(), pubKeyZ32) > 0);
    // Holding back is not an outage: report what is already known, this client's own writes included while only the
    // budget held the read (a relay that failed it says nothing of them: an inviter's placeholder under its contact's
    // key would hide the outage)…
    const known = down ? this.newest.get(pubKeyZ32) : newerPacket(this.newest.get(pubKeyZ32), this.written.get(pubKeyZ32));
    // A background read held back comes again at its own turn, not when the budget frees the next request.
    if (!down && budgetWait < Infinity) budgetWait = Math.max(budgetWait, this.backgroundTurnIn(pubKeyZ32, who, Date.now()));
    if (!down && budgetWait < Infinity && linkTraceOn()) this.traceHeld(pubKeyZ32, who, budgetWait, !!(resting && known));
    if (resting && known) {
      if (down && !keptOnFailure) throw new RelaysFailedError(known);
      if (!down && budgetWait < Infinity) this.heldBackUntil(pubKeyZ32, Date.now() + budgetWait);
      return known;
    }
    // …or, knowing nothing yet, that the read waits for the budget.
    if (!down && budgetWait < Infinity) {
      this.heldBackUntil(pubKeyZ32, Date.now() + budgetWait);
      throw new DiscoveryBudgetError(budgetWait);
    }
    throw new Error("No Pkarr relay reachable");
  }

  /**
   * The order a key's read asks the relays in: in turn per key (see `resolve`), relays found slow lately or leaving a
   * request unanswered (`unanswering`) last. A relay
   * with a small share of its own (`RELAY_REQUESTS_PER_MINUTE` under `REQUESTS_PER_MINUTE`: pkarr.miguelmedeiros.dev's 5)
   * takes no turns: it comes after the others, for when they refuse, fail or are slow, unless every relay is one. In the
   * turn, it was spent in seconds and the relay after it took its turns too: pkarr.pubky.org got two reads in three and
   * pkarr.pubky.app, with twice its share, one. Its few requests are then left for writes, which go to every relay.
   */
  private readOrder(pubKeyZ32: string): string[] {
    const full = this.relays.filter((relay) => !((RELAY_REQUESTS_PER_MINUTE[relay] ?? Infinity) < REQUESTS_PER_MINUTE));
    const ring = full.length ? full : this.relays;
    const last = this.lastReadFrom.get(pubKeyZ32), lastAt = last === undefined ? -1 : this.relays.indexOf(last);
    // After the relay that answered last: the next one in the ring, from where that relay is in the list.
    const after = lastAt < 0 ? -1 : ring.findIndex((relay) => this.relays.indexOf(relay) > lastAt);
    const start = lastAt < 0 ? this.cursor++ : after < 0 ? 0 : after;
    const turn = [...ring.map((_, i) => ring[(start + i) % ring.length]), ...this.relays.filter((relay) => !ring.includes(relay))];
    const now = Date.now(), behind = (relay: string) => (this.slowUntil.get(relay) ?? 0) > now || this.unanswering(relay, now);
    return [...turn.filter((relay) => !behind(relay)), ...turn.filter(behind)];
  }

  /**
   * A request of this client has waited on the relay for `HEDGE_MS` and it has answered none since: it goes after the
   * others in a read (`readOrder`), at no cost of a request. A relay that took connections and never answered held a
   * fresh device's first pairing at its turn: the key's last read had found nothing (`HEDGE_MISSING_MS`), so the read
   * waited 6 s on it before asking the relay that had held the packet all along (8 s join to live, not 2.5 s).
   */
  private unanswering(relay: string, now: number): boolean {
    const since = this.answeredAt.get(relay) ?? -Infinity;
    for (const request of this.waiting.get(relay) ?? []) if (request.at > since && now - request.at >= this.hedgeMs) return true;
    return false;
  }

  /** One GET of a key at one relay, which `controller` drops. Never rejects: what happened is the outcome. */
  private readFromRelay(relay: string, pubKeyZ32: string): ReadAttempt {
    const controller = new AbortController(), started = Date.now();
    const done = this.fetchSingleKey(relay, pubKeyZ32, controller.signal);
    return { relay, controller, started, done };
  }

  /** Fetches and verifies one key from `relay` with `GET /<key>`. Never rejects: what happened is the outcome. */
  private async fetchSingleKey(relay: string, pubKeyZ32: string, signal: AbortSignal): Promise<ReadOutcome> {
    let status = 0;
    try {
      let payload: Uint8Array | undefined, said: Uint8Array | undefined;
      const response = await this.request(`${relay}/${pubKeyZ32}`, { method: "GET" }, async (r, s) => {
        status = r.status;
        if (r.ok && r.status !== 404) payload = await readRelayBody(r, s);
        else if (r.status === 403) said = await readRelayBody(r, s, REFUSAL_MAX_BYTES).catch(() => undefined);
      }, signal);
      status = response.status;
      this.originAnswer(relay, status, said);
      if (response.status === 429) return { kind: "throttled", response };
      if (response.status === 404) return { kind: "missing" };
      // An answer about this key (an off-curve key draws `400 Invalid public key`), not a failure of the relay.
      if (response.status >= 400 && response.status < 500 && response.status !== 408) return { kind: "refused", reason: `HTTP ${response.status}` };
      if (!response.ok) throw new Error(`${relay} responded ${response.status}`);
      return { kind: "packet", packet: parseRelayPayload(pubKeyZ32, payload!) };
    } catch {
      if (signal.aborted) return { kind: "cancelled" };
      return { kind: "failed", reason: status >= 200 && status < 300 ? "invalid packet" : status ? `HTTP ${status}` : "no answer" };
    }
  }

  /** Effective maximum keys coalesced into one `POST /batch` on `relay` (client cap bounded by any learned relay cap). */
  private effectiveBatchMaxKeys(relay: string): number {
    const relayCap = this.batchCapability.maxKeys(relay);
    return relayCap === undefined ? this.batchMaxKeys : Math.min(this.batchMaxKeys, relayCap);
  }

  /** Whether `relay` may coalesce reads into `POST /batch` (enabled, cap >= 2, and not cached as unsupported). */
  private canBatch(relay: string): boolean {
    return this.batchEnabled && this.effectiveBatchMaxKeys(relay) >= 2 && this.batchCapability.get(relay) !== "unsupported";
  }

  /** Whether a new batch may open on `relay`: never opens a second concurrent probe while an `unknown` probe is in flight. */
  private canStartBatch(relay: string): boolean {
    if (!this.canBatch(relay)) return false;
    return this.batchCapability.get(relay) === "supported" || !this.batchProbing.has(relay);
  }

  /** An open coalescing batch for `(relay, lane)` that can accept `pubKeyZ32` without exceeding `effectiveBatchMaxKeys`. */
  private openBatchFor(relay: string, lane: BatchLane, pubKeyZ32: string): PendingBatch | undefined {
    const batch = this.pendingBatches.get(`${relay} ${lane}`);
    if (!batch || batch.flushed) return undefined;
    if (batch.waiters.size >= this.effectiveBatchMaxKeys(relay) && !batch.waiters.has(pubKeyZ32)) return undefined;
    return batch;
  }

  /** Opens a new coalescing batch for `(relay, lane)` after the lead read passed budget accounting. */
  private startBatch(relay: string, lane: BatchLane, pubKeyZ32: string, who: Asker, isProbe: boolean, refunds?: (() => void)[]): ReadAttempt {
    const batch: PendingBatch = {
      relay, lane, waiters: new Map(), flushed: false, isProbe,
      refund: refunds ? () => { for (const undo of refunds) undo(); } : undefined,
    };
    if (isProbe) this.batchProbing.set(relay, batch);
    this.pendingBatches.set(`${relay} ${lane}`, batch);
    const attempt = this.joinBatch(batch, pubKeyZ32, who);
    if (this.batchWindowMs > 0) batch.timer = setTimeout(() => this.flushBatch(batch), this.batchWindowMs);
    else queueMicrotask(() => this.flushBatch(batch));
    return attempt;
  }

  /** Releases per-relay probe lock and provisional chat reservation owned by `batch`. */
  private releaseBatchProbe(batch: PendingBatch): void {
    if (!batch.isProbe) return;
    if (this.batchProbing.get(batch.relay) === batch) {
      this.batchProbing.delete(batch.relay);
      this.probePendingKeys.delete(batch.relay);
    }
  }

  /** Adds a read waiter to `batch`, returning its `ReadAttempt` with an independent abort controller. */
  private joinBatch(batch: PendingBatch, pubKeyZ32: string, who: Asker): ReadAttempt {
    const controller = new AbortController(), started = Date.now();
    let settle!: (outcome: ReadOutcome) => void;
    const done = new Promise<ReadOutcome>((resolve) => { settle = resolve; });
    const attempt: ReadAttempt = { relay: batch.relay, controller, started, done };
    const waiter: BatchWaiter = { pubKeyZ32, who, controller, started, settle, settled: false, attempt };
    const list = batch.waiters.get(pubKeyZ32);
    if (list) list.push(waiter); else batch.waiters.set(pubKeyZ32, [waiter]);
    if (batch.isProbe && batch.lane === "chat" && this.batchProbing.get(batch.relay) === batch && batch.waiters.size > 1) {
      this.probePendingKeys.set(batch.relay, batch.waiters.size - 1);
    }
    // If the batch reached its key cap, detach it from pendingBatches so further reads open a fresh batch,
    // and flush immediately when a timer window is active.
    if (batch.waiters.size >= this.effectiveBatchMaxKeys(batch.relay)) {
      const slot = `${batch.relay} ${batch.lane}`;
      if (this.pendingBatches.get(slot) === batch) this.pendingBatches.delete(slot);
      if (batch.timer) this.flushBatch(batch);
    }
    return attempt;
  }

  private finishWaiter(waiter: BatchWaiter, outcome: ReadOutcome): void {
    if (waiter.settled) return;
    waiter.settled = true;
    waiter.settle(outcome);
  }

  /**
   * Records non-budget signaling metadata for a read piggybacking onto an open batch.
   * Per-key turn timestamps are updated once the batch actually sends, so a 404/405/501 fallback keeps original turns.
   */
  private noteBatchPiggyback(relay: string, who: Asker, key: string, now: number): void {
    if (who.urgent && !who.background) {
      this.urgentAt = now;
      if (isChat(who)) this.chatNeed(key, now);
    }
    if (isAwaitedRead(who)) this.awaitedAt = now;
    if (isFront(who)) this.frontAt = now;
    if (isDoorRead(who)) this.doorWaiting.delete(relay);
    if (isGroupAnswerRead(who)) this.answerReadWaiting.get(relay)?.delete(key);
  }

  /** Marks per-key read turn timestamps for every key served by a batch HTTP request. */
  private markBatchTurnsServed(active: Map<string, BatchWaiter[]>, now: number): void {
    for (const [key, list] of active) {
      for (const { who } of list) {
        if (isGroupRead(who) || isChatWatch(who)) {
          this.readTurns.set(key, {
            servedAt: now, askedAt: now, waiting: false, watch: isWatch(who) || isChatWatch(who), lane: watchLane(who),
            ...(isGroupAnswerRead(who) ? { answer: true } : {}),
          });
        }
        if (isTurnRead(who)) this.setKeyTurn(key, { servedAt: now, askedAt: now, waiting: false, who });
      }
    }
  }

  private flushBatch(batch: PendingBatch): void {
    if (batch.flushed) return;
    batch.flushed = true;
    if (batch.timer) { clearTimeout(batch.timer); batch.timer = undefined; }
    const slot = `${batch.relay} ${batch.lane}`;
    if (this.pendingBatches.get(slot) === batch) this.pendingBatches.delete(slot);

    const active = new Map<string, BatchWaiter[]>();
    for (const [key, list] of batch.waiters) {
      const alive: BatchWaiter[] = [];
      for (const w of list) {
        if (w.settled) continue;
        if (w.controller.signal.aborted) { this.finishWaiter(w, { kind: "cancelled" }); continue; }
        alive.push(w);
      }
      if (alive.length) active.set(key, alive);
    }
    if (active.size === 0) {
      this.releaseBatchProbe(batch);
      return;
    }

    if (!this.relays.includes(batch.relay)) {
      this.releaseBatchProbe(batch);
      for (const list of active.values()) for (const w of list) this.finishWaiter(w, { kind: "skipped" });
      return;
    }

    const keys = [...active.keys()];
    if (keys.length === 1) {
      // Single key sends plain GET /<key>, not a batch capability probe.
      this.releaseBatchProbe(batch);
      this.runSingleForWaiters(batch.relay, keys[0], active.get(keys[0])!);
      return;
    }
    if (!this.canBatch(batch.relay)) {
      this.releaseBatchProbe(batch);
      this.fallbackBatchToSingle(batch.relay, active, true);
      return;
    }
    void this.executeBatch(batch, keys, active);
  }

  /** Ties individual waiter abort signals to one shared fetch controller: aborts the HTTP request only when all waiters abort. */
  private watchWaiterAborts(waiters: BatchWaiter[]): { controller: AbortController; detach: () => void } {
    const controller = new AbortController();
    const checkAllAborted = () => {
      if (waiters.every((w) => w.settled || w.controller.signal.aborted)) controller.abort();
    };
    const cleanups: (() => void)[] = [];
    for (const w of waiters) {
      const onAbort = () => {
        this.finishWaiter(w, { kind: "cancelled" });
        checkAllAborted();
      };
      if (w.controller.signal.aborted) onAbort();
      else {
        w.controller.signal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => w.controller.signal.removeEventListener("abort", onAbort));
      }
    }
    const detach = () => { for (const off of cleanups) off(); };
    if (controller.signal.aborted) detach();
    return { controller, detach };
  }

  /** Runs one `GET /<key>` and fans out the outcome to one or more coalesced waiters for that key. */
  private runSingleForWaiters(relay: string, key: string, waiters: BatchWaiter[]): void {
    const shared: SharedBatchReport | undefined = waiters.length > 1
      ? { failureReported: false, slowReported: false, hasInvalidPacket: false }
      : undefined;
    if (shared) for (const w of waiters) w.attempt.shared = shared;

    const { controller, detach } = this.watchWaiterAborts(waiters);
    if (controller.signal.aborted) return;
    void this.fetchSingleKey(relay, key, controller.signal).then((outcome) => {
      detach();
      for (const w of waiters) this.finishWaiter(w, outcome);
    });
  }

  /** Sends one `POST <relay>/batch` for `keys` (2..batchMaxKeys), verifying each packet and falling back on unsupported relays. */
  private async executeBatch(batch: PendingBatch, keys: string[], active: Map<string, BatchWaiter[]>): Promise<void> {
    const relay = batch.relay;
    const shared: SharedBatchReport = { failureReported: false, slowReported: false, hasInvalidPacket: false };
    const allWaiters: BatchWaiter[] = [];
    for (const list of active.values()) {
      for (const w of list) {
        w.attempt.shared = shared;
        allWaiters.push(w);
      }
    }

    const { controller: fetchController, detach } = this.watchWaiterAborts(allWaiters);
    if (fetchController.signal.aborted) {
      this.releaseBatchProbe(batch);
      return;
    }

    const fallbackUnsupported = () => {
      this.batchCapability.mark(relay, false, Date.now());
      this.breaker.cancel(relay);
      // Refund the one-time capability probe slot so single-GET relays keep their full per-minute budget.
      batch.refund?.();
      this.fallbackBatchToSingle(relay, active, false);
    };

    let status = 0;
    let rawBody: Uint8Array | undefined, said: Uint8Array | undefined;
    try {
      const response = await this.request(
        `${relay}/batch`,
        {
          method: "POST",
          // `text/plain` + `accept: application/json` are CORS-safelisted, avoiding an OPTIONS preflight round-trip in browsers.
          headers: { "content-type": "text/plain", accept: "application/json" },
          body: encodeBatchRequest(keys),
        },
        async (r, signal) => {
          status = r.status;
          if (r.ok) rawBody = await readRelayBody(r, signal, batchResponseMaxBytes(keys.length));
          else if (r.status === 400 || r.status === 413) {
            rawBody = await readRelayBody(r, signal, BATCH_RESPONSE_OVERHEAD_BYTES).catch(() => undefined);
          } else if (r.status === 403) said = await readRelayBody(r, signal, REFUSAL_MAX_BYTES).catch(() => undefined);
        },
        fetchController.signal,
      );
      status = response.status;
      this.originAnswer(relay, status, said);
      detach();
      this.releaseBatchProbe(batch);

      if (isBatchUnsupportedStatus(status)) {
        fallbackUnsupported();
        return;
      }
      if (status === 429) {
        for (const w of allWaiters) this.finishWaiter(w, { kind: "throttled", response });
        return;
      }
      if (!response.ok || !rawBody) {
        // One of the keys is refused, not the batch: says nothing of the relay's batch or cap; each key is read alone.
        if (status === 400 && isBatchKeyRefusal(rawBody)) {
          this.batchCapability.mark(relay, true, Date.now());
          this.breaker.cancel(relay);
          batch.refund?.();
          this.fallbackBatchToSingle(relay, active, false);
          return;
        }
        if (status === 400 || status === 413) {
          const reportedCap = parseBatchMaxKeysError(rawBody);
          if (reportedCap !== null || !batch.isProbe) {
            const prevCap = this.effectiveBatchMaxKeys(relay);
            const nextCap = reportedCap !== null && reportedCap < prevCap
              ? Math.min(this.batchMaxKeys, reportedCap)
              : Math.min(prevCap - 1, Math.floor(keys.length / 2));
            if (nextCap < 2) {
              fallbackUnsupported();
              return;
            }
            this.batchCapability.mark(relay, true, Date.now(), nextCap);
            this.breaker.cancel(relay);
            batch.refund?.();
            this.fallbackBatchToSingle(relay, active, false);
            return;
          }
        }
        // While capability is unknown (probe), only 429/5xx counts as a relay failure; other 4xx/non-JSON responses fall back.
        if (batch.isProbe && status < 500) {
          fallbackUnsupported();
          return;
        }
        for (const w of allWaiters) this.finishWaiter(w, { kind: "failed", reason: `HTTP ${status}` });
        return;
      }

      let parsed: Map<string, BatchKeyResult>;
      try {
        parsed = parseBatchResponse(keys, rawBody);
      } catch {
        if (batch.isProbe) {
          fallbackUnsupported();
          return;
        }
        for (const w of allWaiters) this.finishWaiter(w, { kind: "failed", reason: "invalid batch response" });
        return;
      }

      const now = Date.now();
      this.batchCapability.mark(relay, true, now);
      this.markBatchTurnsServed(active, now);
      for (const result of parsed.values()) {
        if (result.kind === "invalid" || result.kind === "error") { shared.hasInvalidPacket = true; break; }
      }
      for (const [key, list] of active) {
        const result = parsed.get(key) ?? { kind: "missing" };
        const outcome: ReadOutcome =
          result.kind === "packet" ? { kind: "packet", packet: result.packet }
          : result.kind === "missing" ? { kind: "missing" }
          : result.kind === "error" ? { kind: "failed", reason: result.code }
          : { kind: "failed", reason: "invalid packet" };
        for (const w of list) this.finishWaiter(w, outcome);
      }
    } catch {
      detach();
      this.releaseBatchProbe(batch);
      if (fetchController.signal.aborted) {
        for (const w of allWaiters) this.finishWaiter(w, { kind: "cancelled" });
        return;
      }
      // On an unconfirmed relay, a status-less error (such as a browser CORS rejection on POST) or an oversized 2xx
      // page falls back to single GETs; those GETs immediately show whether the relay itself is down.
      if (batch.isProbe && (status === 0 || (status >= 200 && status < 300))) {
        fallbackUnsupported();
        return;
      }
      const reason = status >= 200 && status < 300 ? "invalid batch response" : status ? `HTTP ${status}` : "no answer";
      for (const w of allWaiters) this.finishWaiter(w, { kind: "failed", reason });
    }
  }

  /** Falls back a coalesced batch to individual `GET /<key>` requests while honoring budget and breaker state. */
  private fallbackBatchToSingle(relay: string, active: Map<string, BatchWaiter[]>, firstAlreadyBudgeted: boolean): void {
    let reuseFirst = firstAlreadyBudgeted;
    for (const [key, list] of active) {
      const alive = list.filter((w) => !w.settled && !w.controller.signal.aborted);
      if (!alive.length) continue;
      for (const w of alive) {
        w.attempt.shared = undefined;
        w.attempt.started = Date.now();
      }
      if (!this.relays.includes(relay)) {
        for (const w of alive) this.finishWaiter(w, { kind: "skipped" });
        continue;
      }
      const limited = this.rateLimitedFor(relay);
      if (limited > 0) {
        for (const w of alive) this.finishWaiter(w, { kind: "held", waitMs: limited });
        continue;
      }
      const blocked = this.breaker.blockedFor(relay);
      if (blocked > 0) {
        const throttled = this.breaker.blockedKind(relay) === "throttled";
        for (const w of alive) this.finishWaiter(w, throttled ? { kind: "held", waitMs: blocked } : { kind: "failed", reason: "left alone" });
        continue;
      }
      if (this.networkCoolingDown(relay, "GET")) {
        for (const w of alive) this.finishWaiter(w, { kind: "failed", reason: "no answer" });
        continue;
      }
      if (reuseFirst) {
        reuseFirst = false;
      } else {
        const lead = alive[0];
        if (!this.take(relay, lead.who, key)) {
          const waitMs = this.heldFor(relay, lead.who, Date.now(), key);
          for (const w of alive) this.finishWaiter(w, { kind: "held", waitMs });
          continue;
        }
        this.breaker.begin(relay);
      }
      this.runSingleForWaiters(relay, key, alive);
    }
  }

  /**
   * The relay was slow (`SLOW_MS`): it goes after the others for a while, and counts it against its breaker while
   * another relay is there to ask. With none, a slow answer beats no answer: it counts as one.
   */
  private slow(relay: string): void {
    this.slowUntil.set(relay, Date.now() + SLOW_DEMOTE_MS);
    const another = this.relays.some((r) => r !== relay && this.breaker.blockedFor(r) === 0 && !this.isCoolingDown(r, "GET"));
    if (another) this.breaker.failure(relay, "error", "slow");
    else this.breaker.success(relay, this.relays);
  }

  /**
   * A hedge may go to this relay: its minute has more requests left than what groups leave a chat (`reserveOf`), so
   * a second request for a read that already went out never takes one a pairing needs.
   */
  private hedgeRoom(relay: string): boolean {
    const now = Date.now();
    const recent = within(this.spent.get(relay) ?? [], now, 60_000).length;
    return recent < this.limitOf(relay) - this.reserveOf(relay);
  }

  readAnsweredAt(pubKeyZ32: string): number | undefined { return this.readAt.get(pubKeyZ32); }

  /** The last read of this key was answered 404 (`HEDGE_MISSING_MS`): a relay takes seconds to say so. */
  lastReadMissing(pubKeyZ32: string): boolean { return this.missing.has(pubKeyZ32); }

  readHeldBackFor(pubKeyZ32: string): number | undefined {
    const held = this.heldBack.get(pubKeyZ32);
    const left = held === undefined ? 0 : held.until - Date.now();
    // A hold that has run out is the past: the read that just ended was not held back (the relays went down after it).
    return left > 0 ? left : undefined;
  }

  /**
   * The link trace's line for a read the budget held back (`read.held`): who asked, for how long, whether it answered
   * the packet already known, and per relay what spent the last minute (who asked, how many; the keys asked most). Once
   * per key in `HELD_TRACE_MS`, `HELD_TRACE_LINES` in all: the holds left out are counted in the next line.
   */
  private traceHeld(pubKeyZ32: string, who: Asker, waitMs: number, known: boolean): void {
    const now = Date.now(), last = this.heldTracedAt.get(pubKeyZ32);
    const recent = (at: number) => now >= at && now - at < HELD_TRACE_MS;
    // The key's line went less than `HELD_TRACE_MS` ago: its next line counts this hold.
    if (last && recent(last.at)) { last.quiet++; return; }
    // The minute's lines are all out, or every key kept had its line within it (none to make room for this one): counted.
    this.heldTraceLines = within(this.heldTraceLines, now, HELD_TRACE_MS);
    const oldest = last || this.heldTracedAt.size < READ_TURNS_KEPT ? undefined : this.heldTracedAt.entries().next().value!;
    if (this.heldTraceLines.length >= HELD_TRACE_LINES || (oldest && recent(oldest[1].at))) {
      if (last) last.quiet++;
      else this.heldUnlisted++;
      return;
    }
    if (oldest) { this.heldTracedAt.delete(oldest[0]); this.heldUnlisted += oldest[1].quiet; }
    this.heldTracedAt.delete(pubKeyZ32);
    this.heldTracedAt.set(pubKeyZ32, { at: now, quiet: 0 });
    this.heldTraceLines.push(now);
    const unlisted = this.heldUnlisted;
    this.heldUnlisted = 0;
    const spent = this.relays.map((relay) => {
      const list = (this.spentBy.get(relay) ?? []).filter((s) => now - s.at < 60_000);
      const by: Record<string, number> = {}, keys: Record<string, number> = {};
      for (const s of list) { by[s.as] = (by[s.as] ?? 0) + 1; keys[`${s.key} ${s.as}`] = (keys[`${s.key} ${s.as}`] ?? 0) + 1; }
      const background = within(this.spentBackground.get(relay) ?? [], now, 60_000).length, catchUp = this.catchUpWaiting.get(relay) ?? 0;
      return { n: list.length, background, catchUp, signaling: this.urgentAt + SIGNALING_WINDOW_MS > now, wait: this.heldFor(relay, who, now, pubKeyZ32, false), by, top: Object.entries(keys).sort((a, b) => b[1] - a[1]).slice(0, 6) };
    });
    // `quiet`: this key's holds since its line at `lastAt`; `unlisted`: other keys' holds no line said (`HELD_TRACE_LINES`).
    traceLink(pubKeyZ32, "read.held", { as: askerLabel(who), waitMs, known, quiet: last?.quiet ?? 0, lastAt: last?.at ?? null, unlisted, spent });
  }

  private heldBackUntil(pubKeyZ32: string, until: number): void {
    const held = this.heldBack.get(pubKeyZ32), times = (held?.times ?? 0) + 1;
    this.heldBack.delete(pubKeyZ32);
    this.heldBack.set(pubKeyZ32, { until, times, since: held?.since ?? Date.now() });
    if (!held) this.placeHeld(pubKeyZ32, this.heldBack.get(pubKeyZ32)!.since);
    if (this.heldBack.size > READ_TURNS_KEPT) this.heldBack.delete(this.heldBack.keys().next().value!);
  }

  /** Puts a key held back from now on last in `heldOrder`, or has it sorted again if one was held back later (the clock went back). */
  private placeHeld(key: string, since: number): void {
    const order = this.heldOrder;
    if (!order.sorted) return;
    const last = order.places[order.places.length - 1];
    if (last && since < last.since) { order.sorted = false; return; }
    const place = { key, since };
    this.heldPlace.set(key, place);
    order.places.push(place);
    // Without the places gone once they are most: a key never read may never be held back.
    if (order.places.length > 2 * this.heldBack.size + 64) this.heldInTurn();
  }

  /** `heldOrder`, sorted again after a key was held back before the last one, without the places gone once they are most. */
  private heldInTurn(): HeldOrder {
    const order = this.heldOrder;
    if (order.sorted && order.places.length <= 2 * this.heldBack.size + 64) {
      while (order.from < order.places.length && !this.heldPlaced(order.places[order.from]!)) order.from++;
      return order;
    }
    const kept = order.sorted
      ? order.places.filter((place) => this.heldPlaced(place))
      : [...this.heldBack].map(([key, { since }]) => ({ key, since })).sort((a, b) => a.since - b.since);
    this.heldPlace.clear();
    for (const place of kept) this.heldPlace.set(place.key, place);
    this.heldOrder = { places: kept, from: 0, sorted: true };
    return this.heldOrder;
  }

  /** The relays answered a read of this key now; answers older than `freshReadMs` are dropped as the list grows. */
  private answeredRead(pubKeyZ32: string): void {
    const now = Date.now();
    this.heldBack.delete(pubKeyZ32);
    this.readAt.delete(pubKeyZ32);
    this.readAt.set(pubKeyZ32, now);
    // Oldest first: drop the stale ones from the front.
    if (this.readAt.size > 64) {
      for (const [key, at] of this.readAt) {
        const age = now - at;
        if (age >= 0 && age < this.freshReadMs) break;
        this.readAt.delete(key);
      }
    }
  }

  /** Records that `relay` just pushed or answered `pubKeyZ32`; retains push-covered entries up to `pushPollIntervalMs`. */
  private markRelayRead(relay: string, pubKeyZ32: string, now = Date.now()): void {
    const slot = `${relay} ${pubKeyZ32}`;
    this.relayReadAt.delete(slot);
    this.relayReadAt.set(slot, now);
    if (this.relayReadAt.size > 64) {
      const maxKeepMs = this.pushSubscriber && this.pushSubscriber.watchedCount > 0
        ? Math.max(this.freshReadMs, this.pushPollIntervalMs)
        : this.freshReadMs;
      for (const [entry, at] of this.relayReadAt) {
        const age = now - at;
        if (age >= 0 && age < this.freshReadMs) break;
        const sep = entry.lastIndexOf(" ");
        const entryRelay = entry.slice(0, sep);
        const entryKey = entry.slice(sep + 1);
        if (age < 0 || age >= maxKeepMs || !this.isPushedOn(entryRelay, entryKey)) {
          this.relayReadAt.delete(entry);
        }
      }
    }
  }

  /** The relay that answered a key's read, for its next one; the keys read longest ago go past `READ_TURNS_KEPT`. */
  private readFrom(pubKeyZ32: string, relay: string): void {
    this.lastReadFrom.delete(pubKeyZ32);
    this.lastReadFrom.set(pubKeyZ32, relay);
    if (this.lastReadFrom.size > READ_TURNS_KEPT) this.lastReadFrom.delete(this.lastReadFrom.keys().next().value!);
  }

  /**
   * A relay whose budget (this client's, or its own rate limit) held a packet back that another relay took: it gets
   * that packet when it frees a request, as a background write (`who`: a group edge's offer or answer as its own, also
   * after that relay failed it). Only the newest per key and relay, until that relay takes this packet or a newer one (one
   * the budget holds there takes its place). Without this,
   * that relay kept the key's older packet for good, and an app that restarted and read it first found a contact's offer
   * long answered, answered it again, and waited on it (bug hunt r7a).
   */
  private catchUpLater(relay: string, key: string, payload: Uint8Array, timestamp: bigint, who = CATCH_UP_ASKER): void {
    const slot = `${relay} ${key}`;
    // A newer packet went to that relay (or was tried) since.
    if ((this.lastPut.get(slot) ?? 0n) > timestamp) return;
    const pending = this.catchUp.get(slot);
    if (pending && pending.timestamp >= timestamp) return;
    this.keepCatchUp(slot, { relay, key, payload, timestamp, who });
    this.scheduleCatchUp(CATCH_UP_MIN_MS);
  }

  private keepCatchUp(slot: string, item: { relay: string; key: string; payload: Uint8Array; timestamp: bigint; who: Asker }): void {
    if (!this.catchUp.has(slot)) this.catchUpWaiting.set(item.relay, (this.catchUpWaiting.get(item.relay) ?? 0) + 1);
    this.catchUp.set(slot, item);
  }

  private dropCatchUp(relay: string, key: string): void {
    if (!this.catchUp.delete(`${relay} ${key}`)) return;
    const left = (this.catchUpWaiting.get(relay) ?? 1) - 1;
    if (left > 0) this.catchUpWaiting.set(relay, left); else this.catchUpWaiting.delete(relay);
  }

  private scheduleCatchUp(inMs: number): void {
    if (this.catchUpTimer || this.catchUp.size === 0) return;
    this.catchUpTimer = setTimeout(() => { this.catchUpTimer = null; void this.runCatchUp(); }, inMs);
  }

  private async runCatchUp(): Promise<void> {
    let next = Infinity;
    for (const [slot, item] of [...this.catchUp]) {
      if (this.catchUp.get(slot) !== item) continue;
      const coolingDown = (this.networkCooldown.get(`PUT ${item.relay}`) ?? 0) - Date.now();
      const who: Asker = { ...item.who, catchUp: true };
      const wait = Math.max(this.heldFor(item.relay, who), this.rateLimitedFor(item.relay), this.breaker.blockedFor(item.relay), coolingDown);
      if (wait > 0) { next = Math.min(next, wait); continue; }
      this.dropCatchUp(item.relay, item.key);
      try {
        const response = await this.put(item.relay, item.key, item.payload, undefined, who);
        // The relay still putting an earlier packet (428) or rate limiting (429): again later, unless a newer one came.
        if ((response.status === 428 || response.status === 429) && !this.catchUp.has(slot)) { this.keepCatchUp(slot, item); next = Math.min(next, CATCH_UP_RETRY_MS); }
      } catch (error) {
        if (isDiscoveryBudgetError(error) && !this.catchUp.has(slot)) { this.keepCatchUp(slot, item); next = Math.min(next, error.retryInMs); }
      }
    }
    if (this.catchUp.size) this.scheduleCatchUp(Math.max(CATCH_UP_MIN_MS, next === Infinity ? CATCH_UP_RETRY_MS : next));
  }

  /** `sent`: told, once the budget took the request, whether the relay takes the packet (a 2xx). */
  private async put(relay: string, pubKeyZ32: string, payload: Uint8Array, replaces: bigint | undefined, who: Asker, probe = false, sent?: (ok: Promise<boolean>) => void): Promise<Response> {
    const refused = this.refusal(relay, probe);
    if (refused) throw refused;
    if (!this.take(relay, who, pubKeyZ32)) throw new DiscoveryBudgetError(this.heldFor(relay, who));
    if (probe) this.breaker.beginAllDown(relay); else this.breaker.begin(relay);
    let said: Uint8Array | undefined;
    const request = this.request(`${relay}/${pubKeyZ32}`, {
      method: "PUT",
      body: payload as BodyInit,
      headers: replaces === undefined ? undefined : { "If-Match": replaces.toString() },
    }, async (r, s) => { if (r.status === 403) said = await readRelayBody(r, s, REFUSAL_MAX_BYTES).catch(() => undefined); });
    sent?.(request.then((r) => r.ok, () => false));
    let response: Response;
    try { response = await request; } catch (error) {
      this.networkCooldown.set(`PUT ${relay}`, Date.now() + NETWORK_ERROR_COOLDOWN_MS);
      this.answered(relay, { kind: "error", reason: "no answer" });
      // Node's own words for it ("TypeError: fetch failed") named neither the relay nor what happened. A timeout or a
      // connection dropped on the way may have left the packet there; one never made did not.
      throw new RelayNoAnswerError(`${relay} did not answer`, !connectFailed(error));
    }
    this.originAnswer(relay, response.status, said);
    // 409, 412 and 428 are the relay working as it should; its rate limit and its own errors count against it.
    if (response.status === 429) this.answered(relay, { kind: "throttled", reason: "rate limited (429)" });
    else if (response.status >= 500) this.answered(relay, { kind: "error", reason: `HTTP ${response.status}` });
    else this.answered(relay, undefined, "PUT");
    return response;
  }

  /**
   * Discovery reads and writes share a bounded per-relay request budget; background requests only part of it, and
   * groups leave a chat the budget refused its reserve. A link's write the budget refused goes before any read
   * once a request is free again.
   */
  private take(relay: string, who: Asker, key: string, refunds?: (() => void)[]): boolean {
    const now = Date.now();
    const dropAt = (list: number[] | undefined) => {
      if (!list) return;
      const idx = list.lastIndexOf(now);
      if (idx >= 0) list.splice(idx, 1);
    };
    const track = (map: Map<string, number[]>, slot = relay) => {
      if (refunds) refunds.push(() => dropAt(map.get(slot)));
    };
    const writer = firstWriter(who);
    // Asked, whether or not it gets a request now: the link is signaling, and a chat's needs its reserve from now on.
    if (who.urgent && !who.background) {
      this.urgentAt = now;
      if (isChat(who)) this.chatNeed(key, now);
    }
    if (isGroupRead(who) || isChatWatch(who)) this.readAsked(key, who, now);
    if (isTurnRead(who)) this.turnAsked(key, who, now);
    if (isAwaitedRead(who)) this.awaitedAt = now;
    if (isFront(who)) this.frontAt = now;
    if (this.heldFor(relay, who, now, key) > 0) {
      // The minute is full: the groups' reads are rationed from now on.
      if (isGroupRead(who) && (this.spent.get(relay)?.length ?? 0) >= this.limitOf(relay)) this.groupsFullAt.set(relay, now);
      if (isChat(who)) this.chatNeed(key, now, relay);
      if (writer) this.writeWaiting.set(`${writer} ${relay}`, now);
      // Only when the minute's limit holds it (a waiting write goes first anyway): a request it frees would go to the
      // door. Not the chats' reserve, nor the background share: an edge's watch read would wait for nothing.
      if (isDoorRead(who) && this.heldFor(relay, who, now, key, true, true, true) <= 0) this.doorWaiting.set(relay, now);
      if (isGroupAnswerRead(who)) {
        const waiting = this.answerReadWaiting.get(relay) ?? new Map<string, number>();
        this.answerReadWaiting.set(relay, waiting.set(key, now));
      }
      return false;
    }
    if (writer) this.writeWaiting.delete(`${writer} ${relay}`);
    if (isDoorRead(who)) this.doorWaiting.delete(relay);
    if (isGroupAnswerRead(who)) this.answerReadWaiting.get(relay)?.delete(key);
    const prevReadTurn = refunds && (isGroupRead(who) || isChatWatch(who)) ? this.readTurns.get(key) : undefined;
    const prevKeyTurn = refunds && isTurnRead(who) ? this.keyTurns.get(key) : undefined;
    const restoreTurns = () => {
      if (!refunds) return;
      if (isGroupRead(who) || isChatWatch(who)) refunds.push(() => { if (prevReadTurn) this.readTurns.set(key, prevReadTurn); else this.readTurns.delete(key); });
      if (isTurnRead(who)) refunds.push(() => { if (prevKeyTurn) this.setKeyTurn(key, prevKeyTurn); else this.keyTurns.delete(key); });
    };
    // A way back that only its allowance let through counts there alone: it takes nothing from anyone else's minute.
    if (isWayBack(who) && this.heldFor(relay, { ...who, back: false }, now, key, false) > 0) {
      this.spentWayBack.set(relay, [...(this.spentWayBack.get(relay) ?? []), now]);
      track(this.spentWayBack);
      if (isGroupRead(who)) this.readTurns.set(key, { servedAt: now, askedAt: now, waiting: false, watch: false, lane: watchLane(who) });
      restoreTurns();
      return true;
    }
    // So does an edge's read for its answer that only its own allowance let through (`ANSWER_READ_ALLOWANCE`).
    if (isGroupAnswerRead(who) && this.heldFor(relay, who, now, key, false, false) > 0) {
      this.spentAnswerAllowance.set(relay, [...(this.spentAnswerAllowance.get(relay) ?? []), now]);
      track(this.spentAnswerAllowance);
      this.readTurns.set(key, { servedAt: now, askedAt: now, waiting: false, watch: false, lane: watchLane(who), answer: true });
      restoreTurns();
      return true;
    }
    if (isGroupSignal(who) && !who.write && this.spent.get(relay)!.length >= this.limitOf(relay)) { this.spentGroupOver.get(relay)!.push(now); track(this.spentGroupOver); }
    if (isGroupSignal(who)) { this.spentGroupSignal.get(relay)!.push(now); track(this.spentGroupSignal); }
    const departedOver = isDepartedRead(who) && this.spent.get(relay)!.length >= this.limitOf(relay);
    if (departedOver) { this.overAdd(this.departedOver, key, now); track(this.departedOver, key); }
    if (isAwaitedRead(who) && this.spent.get(relay)!.length >= this.limitOf(relay)) {
      this.awaitedOver = [...within(this.awaitedOver, now, 60_000), now];
      if (refunds) refunds.push(() => dropAt(this.awaitedOver));
    }
    this.spent.get(relay)!.push(now);
    track(this.spent);
    if (linkTraceOn()) this.spentBy.set(relay, [...(this.spentBy.get(relay) ?? []).filter((s) => now - s.at < 60_000), { at: now, as: askerLabel(who), key: key.slice(0, 6) }]);
    if (who.background && !this.bellFirst(relay, who, now)) { this.spentBackground.get(relay)!.push(now); track(this.spentBackground); }
    else if (who.background) { this.spentBell.set(relay, [...(this.spentBell.get(relay) ?? []), now]); track(this.spentBell); }
    if (who.background && who.write) { this.spentBackgroundWrites.get(relay)!.push(now); track(this.spentBackgroundWrites); }
    if (isGroupUrgentRead(who) && isGroupAnswerRead(who)) { this.spentAnswerUrgent.set(relay, [...(this.spentAnswerUrgent.get(relay) ?? []), now]); track(this.spentAnswerUrgent); }
    else if (isGroupUrgentRead(who)) { this.spentGroupUrgent.get(relay)!.push(now); track(this.spentGroupUrgent); }
    if (isWatch(who)) { this.spentWatch.get(relay)!.push(now); track(this.spentWatch); }
    if (isChatWatch(who) && !departedOver) { this.spentChatWatch.get(relay)!.push(now); track(this.spentChatWatch); }
    if (isGroupRead(who)) { this.spentGroupReads.get(relay)!.push(now); track(this.spentGroupReads); }
    if (isGroupRead(who) || isChatWatch(who)) this.readTurns.set(key, { servedAt: now, askedAt: now, waiting: false, watch: isWatch(who) || isChatWatch(who), lane: watchLane(who) });
    if (isTurnRead(who)) this.setKeyTurn(key, { servedAt: now, askedAt: now, waiting: false, who });
    restoreTurns();
    return true;
  }

  /**
   * How long until this relay's budget takes this request, 0 when it would now: the oldest request of the minute over
   * a limit ages out, a chat's reserve lapses, or a waiting write has had its turn. Keeps the lists to the minute, oldest first.
   *
   * Who goes first: a chat's refused write holds back everything but chat writes; a group's refused write holds back
   * group reads and background requests, never a chat's. Background requests yield to a link that signals. A chat's
   * signaling goes over the limit by its allowance (`SIGNALING_ALLOWANCE_SHARE`), and so do a few of its reads of a
   * contact that just went away (`DEPARTED_READS`) or of an invite awaited (`AWAITED_READS`). `ownAllowance` false: what holds an edge's read for its answer
   * without its own allowance (`ANSWER_READ_ALLOWANCE`). `limitFree` true: all but the minute's limit and the writes
   * waiting (they go first), what still holds it once the minute frees requests (`DOOR_FIRST_MS`).
   */
  private heldFor(relay: string, who: Asker, now = Date.now(), key?: string, turns = true, ownAllowance = true, limitFree = false): number {
    const recent = within(this.spent.get(relay) ?? [], now, 60_000);
    const recentBackground = within(this.spentBackground.get(relay) ?? [], now, 60_000);
    this.spent.set(relay, recent);
    this.spentBackground.set(relay, recentBackground);
    const recentBackgroundWrites = within(this.spentBackgroundWrites.get(relay) ?? [], now, 60_000);
    this.spentBackgroundWrites.set(relay, recentBackgroundWrites);
    // Until the `limit`-th newest request of the minute ages out; 0 while fewer than `limit` were made.
    const over = (list: number[], limit: number) => (list.length >= limit ? list[list.length - limit] + 60_000 - now : 0);
    const limit = this.limitOf(relay);
    // A chat's signaling may go over the minute by its allowance; its reads leave the last of it to a write.
    // A group edge's, for a member that may be back, by a smaller one, its reads one at a time past the limit.
    // A chat's read of a contact that just went away, past the limit: within the chat's allowance, a few per contact.
    // So is its read of an invite this side made while the joiner is due, a few for every invite together.
    const departed = isDepartedRead(who) && key !== undefined && recent.length >= limit && this.overReads(this.departedOver, key, now) < DEPARTED_READS;
    if (isAwaitedRead(who)) this.awaitedOver = within(this.awaitedOver, now, 60_000);
    const awaited = isAwaitedRead(who) && key !== undefined && recent.length >= limit && this.awaitedOver.length < AWAITED_READS;
    const share = isChatSignal(who) || departed || awaited ? SIGNALING_ALLOWANCE_SHARE : isGroupSignal(who) ? GROUP_SIGNALING_ALLOWANCE_SHARE : 0;
    let allowance = share ? Math.max(0, Math.floor(limit * share) - (who.write ? 0 : 1)) : 0;
    // The departed reads leave the last of it to an awaited invite's, while one is (`AWAITED_READS`).
    if (departed && now - this.awaitedAt < 60_000) allowance = Math.max(0, allowance - AWAITED_READS / 2);
    // The other chats leave part of it to the chat on screen while that one is not live.
    if (share && isChat(who) && !isFront(who) && now - this.frontAt < FRONT_KEEP_MS) allowance = Math.max(0, allowance - Math.ceil(Math.floor(limit * share) * FRONT_ALLOWANCE_SHARE));
    // The edges' signaling has its allowance whatever the chats spend: the limit and the chats' reserve wait for it.
    const groupSignaled = within(this.spentGroupSignal.get(relay) ?? [], now, 60_000);
    this.spentGroupSignal.set(relay, groupSignaled);
    const groupFloor = isGroupSignal(who) && groupSignaled.length < allowance;
    let wait = groupFloor || limitFree ? 0 : over(recent, limit + allowance);
    const starved = key !== undefined && this.starved(key, who, now);
    const groupOver = within(this.spentGroupOver.get(relay) ?? [], now, GROUP_OVER_PACE_MS);
    this.spentGroupOver.set(relay, groupOver);
    if (isGroupSignal(who) && !who.write && recent.length >= limit && groupOver.length > 0) wait = Math.max(wait, groupOver[groupOver.length - 1] + GROUP_OVER_PACE_MS - now);
    // On a relay with a small share of its own (5), background requests keep to two thirds of it, as on a smaller
    // budget: they would otherwise take the whole minute there, and leave nothing for a link's write.
    const backgroundShare = Math.min(this.backgroundPerMinute, Math.ceil(limit * 2 / 3));
    const writesShare = Math.max(1, Math.floor(backgroundShare * BACKGROUND_WRITES_SHARE));
    // Packets this relay held back while another path took them (`catchUpLater`): background reads, starved ones too,
    // leave what is left of the background writes' share to them. Without it, a daemon whose 50 contacts were away
    // read them with every request the budget freed (each read starved in turn), and 35 of its 50 chats' packets never
    // reached the relays in 40 minutes, where the web app and the extension read them (bug hunt, 2026-11-06).
    // Not a door's read (`DOOR_FIRST_MS`): a knock waits on it, and it is few (one every few seconds).
    const caughtUp = this.catchUpWaiting.get(relay) ?? 0;
    if (who.background && !who.write && caughtUp && !isDoorRead(who)) {
      const writesLeft = writesShare - recentBackgroundWrites.length;
      if (writesLeft > 0) wait = Math.max(wait, over(recent, Math.max(1, limit - writesLeft)), over(recentBackground, Math.max(1, backgroundShare - writesLeft)));
    }
    // And another background write waits behind them, for about as long as they take at that share, a minute at most: a
    // link's upkeep tried again at every request that freed, and the same 30 chats took every one while the queue kept
    // the others'. One the DHT took joins the queue (`putLater`).
    if (who.background && who.write && !who.catchUp && caughtUp) wait = Math.max(wait, Math.min(CATCH_UP_BEHIND_MAX_MS, Math.ceil(caughtUp * 60_000 / writesShare)));
    // A door's bell within its share goes before the background (`KNOCK_BELL_SHARE`): the others leave it its part of theirs.
    if (who.background && !starved && !this.bellFirst(relay, who, now)) {
      const bells = within(this.spentBell.get(relay) ?? [], now, 60_000);
      this.spentBell.set(relay, bells);
      wait = Math.max(wait, over(bells.length ? [...recentBackground, ...bells].sort((a, b) => a - b) : recentBackground, backgroundShare));
      // Background writes leave the rest of that share to background reads (`BACKGROUND_WRITES_SHARE`).
      if (who.write) wait = Math.max(wait, over(recentBackgroundWrites, writesShare));
      // A link signaling: background takes a smaller share until it stops, or until enough of its own age out. A
      // community door's bell does not: the links it signals for are often the ones its last admission opened.
      const signaling = this.urgentAt + SIGNALING_WINDOW_MS - now;
      if (signaling > 0 && !who.door) wait = Math.max(wait, Math.min(signaling, over(recentBackground, Math.min(this.backgroundWhileSignaling, Math.ceil(limit / 6)))));
    }
    // Groups' urgent reads: their share of the minute spread over it (`GROUP_BURST_MS`).
    const burst = within(this.spentGroupUrgent.get(relay) ?? [], now, GROUP_BURST_MS);
    this.spentGroupUrgent.set(relay, burst);
    const answerBurst = within(this.spentAnswerUrgent.get(relay) ?? [], now, GROUP_BURST_MS);
    this.spentAnswerUrgent.set(relay, answerBurst);
    if (isGroupUrgentRead(who)) {
      const most = Math.max(GROUP_BURST_ONE_LINK, Math.floor(limit * GROUP_BURST_MS / 60_000));
      // An edge's read for its answer counts in a burst of its own: the others' (reads back after a restart) leave it be.
      const spent = isGroupAnswerRead(who) ? answerBurst : burst;
      if (spent.length >= most) wait = Math.max(wait, spent[spent.length - most] + GROUP_BURST_MS - now);
    }
    // Watch reads: their share, spread over the minute, the keys read longest ago first.
    const watched = within(this.spentWatch.get(relay) ?? [], now, GROUP_RATION_WINDOW_MS);
    this.spentWatch.set(relay, watched);
    // A key's turn among the others (`TURN_WAIT_MS`): apart, as a way back waits it whatever its allowance.
    let turn = 0;
    if (isWatch(who)) {
      const most = Math.max(1, Math.ceil(limit * WATCH_SHARE * GROUP_RATION_WINDOW_MS / 60_000));
      if (watched.length >= most) wait = Math.max(wait, watched[watched.length - most] + GROUP_RATION_WINDOW_MS - now);
      if (this.readsAhead(key, now, watchLane(who)) > 0) turn = TURN_WAIT_MS;
    }
    // The chats' watch reads: theirs, the same way; not a departed read past the limit.
    const chatWatched = within(this.spentChatWatch.get(relay) ?? [], now, GROUP_RATION_WINDOW_MS);
    this.spentChatWatch.set(relay, chatWatched);
    if (isChatWatch(who) && !departed) {
      const most = Math.max(1, Math.ceil(limit * CHAT_WATCH_SHARE * GROUP_RATION_WINDOW_MS / 60_000));
      if (chatWatched.length >= most) wait = Math.max(wait, chatWatched[chatWatched.length - most] + GROUP_RATION_WINDOW_MS - now);
      if (this.readsAhead(key, now, watchLane(who)) > 0) turn = TURN_WAIT_MS;
    }
    // The groups' reads after one found the minute full: spread over it, in turn.
    const rationed = within(this.spentGroupReads.get(relay) ?? [], now, GROUP_RATION_WINDOW_MS);
    this.spentGroupReads.set(relay, rationed);
    // Not a read past the limit within the groups' allowance: it takes nothing the ration spreads, and goes one at a time.
    const pastLimit = isGroupSignal(who) && recent.length >= limit;
    if (isGroupRead(who) && !pastLimit && now - (this.groupsFullAt.get(relay) ?? -Infinity) < GROUP_RATION_MS) {
      const most = Math.max(1, Math.ceil(limit * GROUP_RATION_WINDOW_MS / 60_000));
      if (rationed.length >= most) wait = Math.max(wait, rationed[rationed.length - most] + GROUP_RATION_WINDOW_MS - now);
      if (this.readsAhead(key, now, undefined, isGroupAnswerRead(who)) > 0) turn = TURN_WAIT_MS;
    }
    if ((who.group && !groupFloor) || who.background) {
      const reserved = this.chatReservedFor(relay, now);
      if (reserved > 0) wait = Math.max(wait, Math.min(reserved, over(recent, limit - this.chatReserveOf(relay, now))));
      // While an unconfirmed chat batch probe is in flight on this relay, keep its provisional single-GET slots
      // from being taken by lower-priority group/background requests if the relay answers 404/405/501.
      const probeExtra = this.probePendingKeys.get(relay) ?? 0;
      if (probeExtra > 0 && !starved) {
        const keep = limit - this.chatReserveOf(relay, now) - probeExtra;
        if (keep <= 0 || recent.length >= keep) wait = Math.max(wait, TURN_WAIT_MS);
      }
    }
    const writer = firstWriter(who);
    const waiting = (lane: "chat" | "group") => {
      const at = this.writeWaiting.get(`${lane} ${relay}`);
      return at !== undefined && now - at < WRITE_FIRST_MS ? at + WRITE_FIRST_MS - now : 0;
    };
    // A departed or awaited read past the limit takes no request a waiting write could have either (it is no signal).
    // Nor does a chat's read for a signal past it: an offer or answer has the allowance's last request, and any other
    // write waits for the limit. Held for one, a live chat back after a reload, next to an invite whose packet the spent
    // minute refused at every read, read its contact's answer only once the minute freed: 62 s, against 8 s (bug hunt,
    // 2026-11-07). A starved read goes before them (`READ_STARVED_MS`).
    const signalOver = isChatSignal(who) && !who.write && recent.length >= limit;
    if (writer !== "chat" && !departed && !awaited && !signalOver && !starved && !limitFree) wait = Math.max(wait, waiting("chat"));
    // A read past the limit within the groups' allowance takes no request a waiting write could have (it is no signal).
    // An edge's read for its answer does not wait for one: the floor's other requests wait for it instead.
    if (((writer === null && who.group && !pastLimit && !isGroupAnswerRead(who)) || who.background) && !starved && !limitFree) wait = Math.max(wait, waiting("group"));
    // A door's read the budget refused goes first when a request frees (`DOOR_FIRST_MS`): the edges' watch reads, the
    // groups' slow reads and the background reads wait for it, past the limit within the groups' allowance too. Only
    // while the limit holds it (`take`: a write waiting goes first anyway), and not once the background share does: what they leave would not go
    // to it. Held by the chats' reserve, a door armed this hold at each bell read, and an edge's watch read the
    // reserve leaves be went 3 times in 5 minutes against 13 (review, 2026-11-17).
    const doorAt = this.doorWaiting.get(relay);
    if (doorAt !== undefined && now - doorAt < DOOR_FIRST_MS && !who.write && !isDoorRead(who) && (who.background || isWatch(who) || (isGroupRead(who) && !who.urgent)) && !starved && recentBackground.length < backgroundShare) wait = Math.max(wait, doorAt + DOOR_FIRST_MS - now);
    // The groups' other signaling waits for an edge's read for its answer the budget refused, for what that read could
    // take now (`ANSWER_READ_FIRST_MS`): not the floor's last request, which only a write takes.
    if (isGroupSignal(who) && !isGroupAnswerRead(who)) {
      const ahead = this.answerReadAhead(relay, now);
      if (ahead && this.heldFor(relay, ANSWER_READER, now, ahead.key, false, false) <= 0) wait = Math.max(wait, ahead.ms);
    }
    // In turn per key: a key read longer ago that is asking too goes first (`READ_TURN_MS`).
    if (turns && wait <= 0 && isTurnRead(who) && this.turnAhead(relay, key, who, now)) turn = TURN_WAIT_MS;
    // A community member's way back that all this holds goes within its own allowance (`WAY_BACK_SHARE`), past a turn
    // too: the key whose turn it is waits for the same. Not past a turn alone: a request is free, and that key takes it
    // first, a second, as for any group's read; the allowance stays for a full minute.
    if (wait > 0 && isWayBack(who) && this.wayBackLeft(relay, who, now) > 0) return 0;
    // So does an edge's read for its answer, within its own (`ANSWER_READ_ALLOWANCE`), one at a time.
    if (wait > 0 && ownAllowance && isGroupAnswerRead(who) && this.answerAllowanceFree(relay, now)) return 0;
    return Math.max(wait, turn, 0);
  }

  /**
   * The edges' reads for their answers may take their own allowance on this relay now (`ANSWER_READ_ALLOWANCE`): fewer
   * than it in the last minute, and none within `ANSWER_READ_SPACING_MS`. None where the groups have no allowance.
   */
  private answerAllowanceFree(relay: string, now: number): boolean {
    const spent = within(this.spentAnswerAllowance.get(relay) ?? [], now, 60_000);
    this.spentAnswerAllowance.set(relay, spent);
    const most = Math.min(ANSWER_READ_ALLOWANCE, Math.floor(this.limitOf(relay) * GROUP_SIGNALING_ALLOWANCE_SHARE));
    return spent.length < most && (spent.length === 0 || now - spent[spent.length - 1] >= ANSWER_READ_SPACING_MS);
  }

  /**
   * The edges' reads for their answers the budget refused on this relay within `ANSWER_READ_FIRST_MS`, still not read:
   * the key refused last, and how long the groups' other signaling waits for them there. Undefined when there is none.
   */
  private answerReadAhead(relay: string, now: number): { key: string; ms: number } | undefined {
    const waiting = this.answerReadWaiting.get(relay);
    if (!waiting) return undefined;
    let last: { key: string; at: number } | undefined;
    for (const [key, at] of waiting) {
      if (now - at >= ANSWER_READ_FIRST_MS) waiting.delete(key);
      else if (!last || at > last.at) last = { key, at };
    }
    return last && { key: last.key, ms: last.at + ANSWER_READ_FIRST_MS - now };
  }

  /** What is left of the community members' way back allowance on this relay (`WAY_BACK_SHARE`); its reads leave a write the last of it. */
  private wayBackLeft(relay: string, who: Asker, now: number): number {
    const spent = within(this.spentWayBack.get(relay) ?? [], now, 60_000);
    this.spentWayBack.set(relay, spent);
    return Math.floor(this.limitOf(relay) * WAY_BACK_SHARE) - (who.write ? 0 : 1) - spent.length;
  }

  /** A door's bell read that goes before the background on this relay: fewer than its share there in the last minute (`KNOCK_BELL_SHARE`). */
  private bellFirst(relay: string, who: Asker, now: number): boolean {
    if (!isBellRead(who)) return false;
    const bells = within(this.spentBell.get(relay) ?? [], now, 60_000);
    this.spentBell.set(relay, bells);
    return bells.length < Math.floor(this.limitOf(relay) * KNOCK_BELL_SHARE);
  }

  /** A group's read of `key`, or a chat's watch read, asks: it waits for its turn from now on, unless it is taken (`readsAhead`). */
  private readAsked(key: string, who: Asker, now: number): void {
    this.pruneTurns(this.readTurns, now);
    const turn = this.readTurns.get(key);
    this.readTurns.set(key, { servedAt: turn && !staleTurn(turn, now) ? turn.servedAt : -Infinity, askedAt: now, waiting: true, watch: isWatch(who) || isChatWatch(who), lane: watchLane(who), answer: isGroupAnswerRead(who) });
  }

  /**
   * Keys a group reads, still asking (within `WATCH_TURN_MS`), that were read longer ago than `key`: a share keeps a
   * request for each. With `watchLane`, only watched keys the same other limits hold: one the groups' burst holds back
   * would keep a turn it cannot take. The chats' watched keys only in their own lane (`CHAT_WATCH_SHARE`). `answer`: an
   * edge's read for its answer, which waits only for the others' (`ANSWER_READ_FIRST_MS`).
   */
  private readsAhead(key: string | undefined, now: number, watchLane?: string, answer = false): number {
    const mine = key === undefined ? -Infinity : this.readTurns.get(key)?.servedAt ?? -Infinity;
    let ahead = 0;
    for (const [other, turn] of this.readTurns) {
      if (other === key || !turn.waiting || now - turn.askedAt >= WATCH_TURN_MS) continue;
      if (watchLane !== undefined ? !turn.watch || turn.lane !== watchLane : turn.lane === "chat") continue;
      if (answer && !turn.answer) continue;
      if (turn.servedAt < mine) ahead++;
    }
    return ahead;
  }

  /** A read of `key` that takes turns asks: it waits for its turn from now on, unless it is taken (`turnAhead`). */
  private turnAsked(key: string, who: Asker, now: number): void {
    this.pruneTurns(this.keyTurns, now);
    const turn = this.keyTurns.get(key);
    this.setKeyTurn(key, { servedAt: turn && !staleTurn(turn, now) ? turn.servedAt : -Infinity, askedAt: now, waiting: true, who });
  }

  /** Sets `key`'s turn, and its place in the keys' order (`keyOrder`): the same if read at the same time. */
  private setKeyTurn(key: string, turn: KeyTurn): void {
    const was = this.keyTurns.get(key), order = this.keyOrder;
    this.keyTurns.set(key, turn);
    if (!order.sorted) return;
    const place = this.keyPlace.get(key);
    if (was && place?.turn === was && was.servedAt === turn.servedAt) { place.turn = turn; return; }
    const last = order.read[order.read.length - 1];
    // Read before the last one read: a refund back to an older read, or the clock went back.
    if (turn.servedAt !== -Infinity && last && turn.servedAt < last.servedAt) { order.sorted = false; return; }
    const next = { key, turn, servedAt: turn.servedAt };
    this.keyPlace.set(key, next);
    (turn.servedAt === -Infinity ? order.never : order.read).push(next);
    // Without the places gone once they are most: a client whose budget holds no background read back never counts a turn.
    if (order.never.length + order.read.length > 2 * this.keyTurns.size + 64) this.keysInTurn();
  }

  /** Drops the turns asked and read over a minute ago, at most once in `TURNS_PRUNE_MS` (or when the clock went back). */
  private pruneTurns<T extends { servedAt: number; askedAt: number }>(turns: Map<string, T>, now: number): void {
    const prunedAt = this.turnsPrunedAt.get(turns) ?? -Infinity;
    if (Math.abs(now - prunedAt) < TURNS_PRUNE_MS) return;
    this.turnsPrunedAt.set(turns, now);
    // The clock went back: a turn read after now was read just now (`within`). Left after now, the keys read before the
    // step went last for as long as it, and those read since took every turn: 22 of 50 contacts away were not read in
    // the 15 minutes after an hour back.
    const back = now < prunedAt;
    if (back && (turns as Map<string, unknown>) === this.keyTurns) this.keyOrder.sorted = false;
    for (const [key, turn] of turns) {
      if (back) { turn.servedAt = Math.min(turn.servedAt, now); turn.askedAt = Math.min(turn.askedAt, now); }
      if (staleTurn(turn, now)) turns.delete(key);
    }
  }

  /**
   * Whether a key read in turn longer ago than `key`, still asking, would take this relay's next request: one read in the
   * background for a background read, and a chat's that is starved (`READ_STARVED_MS`) for any. One asks again after
   * the budget held it back (a link's poll does, a one-off look does not), and keeps asking within `READ_TURN_MS` of its
   * last ask, or of when it was told the budget frees a request for it (`readHeldBackFor`).
   * One the budget holds back on its own account (a group's read, for the chats' reserve) keeps no turn: a group key
   * waiting for the chats held every chat's read back (CLI lab, 2026-10-13).
   */
  private turnAhead(relay: string, key: string | undefined, who: Asker, now: number): boolean {
    const mine = key === undefined ? -Infinity : this.keyTurns.get(key)?.servedAt ?? -Infinity;
    for (const [other, turn] of this.keyTurns) {
      const held = this.heldBack.get(other);
      if (other === key || !turn.waiting || turn.servedAt >= mine || !held || held.times < 2) continue;
      if (!(who.background && turn.who.background) && !this.starved(other, turn.who, now)) continue;
      if (now - Math.max(turn.askedAt, held.until) < READ_TURN_MS && this.heldFor(relay, turn.who, now, other, false) === 0) return true;
    }
    return false;
  }

  /**
   * How long until a background read of `key` the budget held back is likely to have its turn: the background reads of
   * keys ahead of it in turn (read longer ago, still asking; `turnAhead`), one after the other at the relays' background
   * share. Told only when the budget frees the next request, every held key asked again then, and lost it to the key
   * whose turn it was: a daemon whose 50 contacts were away asked about 600 times a minute for some 50 reads, and one
   * with 200 three times as often after four hours as after 15 minutes (bug hunts, 2026-11-06 and 2026-11-14).
   * It looks only at the keys read in the last minute (the end of `keyOrder`) and the ones ahead of it (`keyOrder`, or
   * `heldOrder` for a key never read), until the wait reaches `BACKGROUND_TURN_MAX_MS`: walking every key's turn for
   * each held read was half of an idle daemon's CPU with 2,000 chats away, ~4,000 held reads a minute (bug hunt,
   * 2026-12-08); sorting them again for each key that came or was read kept a start, and turns read a minute apart or
   * more, as costly.
   */
  private backgroundTurnIn(key: string, who: Asker, now: number): number {
    if (!who.background || !isTurnRead(who)) return 0;
    const mine = this.keyTurns.get(key);
    if (!mine) return 0;
    const since = (k: string) => this.heldBack.get(k)?.since ?? now;
    const mineSince = since(key);
    const { never, read: served, neverFrom, readFrom } = this.keysInTurn();
    // As fast as the relays' background share reads, or as background keys were read in the last minute if faster (a key
    // held back long reads past the share, `READ_STARVED_MS`). Those read last (or after now: the clock went back).
    let read = 0;
    for (let i = served.length - 1; i >= readFrom && now - served[i]!.servedAt < 60_000; i--) {
      const place = served[i]!, turn = place.turn;
      if (this.turnPlaced(place) && place.key !== key && turn.who.background && now - turn.servedAt < 60_000) read++;
    }
    const perMinute = this.relays.reduce((sum, relay) => sum + Math.min(this.backgroundPerMinute, Math.ceil(this.limitOf(relay) * 2 / 3)), 0);
    const pace = Math.max(1, perMinute, read);
    let ahead = 0;
    const room = () => ahead * 60_000 < BACKGROUND_TURN_MAX_MS * pace;
    const count = (other: string, turn: KeyTurn | undefined) => {
      if (!turn || other === key || !turn.waiting || !turn.who.background || staleTurn(turn, now)) return;
      // Read longer ago, or as long ago (never, or the clock's same millisecond) and held back longer; then by key.
      if (turn.servedAt < mine.servedAt || (turn.servedAt === mine.servedAt && (since(other) < mineSince || (since(other) === mineSince && other < key)))) ahead++;
    };
    const countPlace = (place: TurnPlace) => { if (this.turnPlaced(place)) count(place.key, place.turn); };
    // No further once the wait is at its most.
    if (mine.servedAt === -Infinity) {
      // Never read: only the others never read and held back longer go first, the ones held back up to as long as this
      // key, then those not held back (as of now) if it is not either.
      const held = this.heldInTurn();
      for (let i = held.from; i < held.places.length && held.places[i]!.since <= mineSince && room(); i++) {
        const place = held.places[i]!;
        if (this.heldPlaced(place)) count(place.key, this.keyTurns.get(place.key));
      }
      if (now <= mineSince) for (let i = neverFrom; i < never.length && room(); i++) if (!this.heldBack.has(never[i]!.key)) countPlace(never[i]!);
    } else {
      // The never read, then the ones read up to as long ago as this key.
      for (let i = neverFrom; i < never.length && room(); i++) countPlace(never[i]!);
      for (let i = readFrom; i < served.length && served[i]!.servedAt <= mine.servedAt && room(); i++) countPlace(served[i]!);
    }
    if (ahead === 0) return 0;
    return Math.min(BACKGROUND_TURN_MAX_MS, Math.ceil(ahead * 60_000 / pace));
  }

  /** `keyOrder`, sorted again after a turn went back to an older read, without the places gone once they are most. */
  private keysInTurn(): KeyOrder {
    const order = this.keyOrder, places = order.never.length + order.read.length;
    if (order.sorted && places <= 2 * this.keyTurns.size + 64) {
      while (order.neverFrom < order.never.length && !this.turnPlaced(order.never[order.neverFrom]!)) order.neverFrom++;
      while (order.readFrom < order.read.length && !this.turnPlaced(order.read[order.readFrom]!)) order.readFrom++;
      return order;
    }
    const kept = order.sorted
      ? [...order.never, ...order.read].filter((place) => this.turnPlaced(place))
      : [...this.keyTurns].map(([key, turn]) => ({ key, turn, servedAt: turn.servedAt })).sort((a, b) => (a.servedAt === b.servedAt ? 0 : a.servedAt - b.servedAt));
    this.keyPlace.clear();
    for (const place of kept) this.keyPlace.set(place.key, place);
    this.keyOrder = { never: kept.filter((place) => place.servedAt === -Infinity), read: kept.filter((place) => place.servedAt !== -Infinity), neverFrom: 0, readFrom: 0, sorted: true };
    return this.keyOrder;
  }

  /** Whether `place` is still its key's place in `keyOrder`: the key has no other turn since, and one. */
  private turnPlaced(place: TurnPlace): boolean {
    return this.keyPlace.get(place.key) === place && this.keyTurns.get(place.key) === place.turn;
  }

  /** Whether `place` is still its key's place in `heldOrder`: held back since then, without a break. */
  private heldPlaced(place: HeldPlace): boolean {
    return this.heldPlace.get(place.key) === place && this.heldBack.get(place.key)?.since === place.since;
  }

  /** A 1:1 chat's read of `key` the budget has held back for `READ_STARVED_MS` without a break. */
  private starved(key: string, who: Asker, now: number): boolean {
    const since = this.heldBack.get(key)?.since;
    return !who.group && !who.write && !who.door && since !== undefined && now - since >= READ_STARVED_MS;
  }

  /** This key's departed reads past the limit in the last minute (`DEPARTED_READS`). */
  private overReads(over: Map<string, number[]>, key: string, now: number): number {
    const reads = within(over.get(key) ?? [], now, 60_000);
    if (reads.length) over.set(key, reads); else over.delete(key);
    return reads.length;
  }

  /** One more, the keys with none in the last minute dropped. */
  private overAdd(over: Map<string, number[]>, key: string, now: number): void {
    for (const [other, reads] of over) if (now - reads[reads.length - 1] >= 60_000) over.delete(other);
    over.set(key, [...(over.get(key) ?? []), now]);
  }

  /** A chat's request of `key` asked urgently (it needs every relay), or the budget refused it on `relay` (it needs that one). */
  private chatNeed(key: string, now: number, relay?: string): void {
    if (relay !== undefined) { this.chatNeedsOn(relay, now).set(key, now); return; }
    this.chatUrgentAt.set(key, now);
    for (const needs of this.chatNeeds.values()) needs.set(key, now);
  }

  /** The chats that need this relay: those a request of was refused there, and the urgent ones. */
  private chatNeedsOn(relay: string, now: number): RecentKeys {
    let needs = this.chatNeeds.get(relay);
    if (!needs) {
      this.chatNeeds.set(relay, needs = new RecentKeys());
      for (const [key, at] of this.chatUrgentAt.entries(now)) needs.set(key, at);
    }
    return needs;
  }

  /** The chat reading `key` has nothing due: it needs no relay any more. */
  private chatNeedLapsed(key: string): void {
    this.chatUrgentAt.delete(key);
    for (const needs of this.chatNeeds.values()) needs.delete(key);
  }

  /**
   * How long groups still leave a chat its reserve on this relay (`CHAT_RESERVE`); a chat's need a minute old goes.
   * Kept up to date as needs come and go (`RecentKeys`): walking them all for each request cost a daemon with 500
   * contacts away 2.7 s of CPU per 10 idle minutes (bug hunt, 2026-11-01).
   */
  private chatReservedFor(relay: string, now: number): number {
    return this.chatNeedsOn(relay, now).latest(now) + 60_000 - now;
  }

  /**
   * How long a chat's packet another relay already took waits for this one: while chats need the relays, a copy takes
   * none of the requests their reserve keeps (`chatReserveOf`), as a group's request does not. 0 when it goes now.
   */
  private spareHeldFor(relay: string, now: number): number {
    const reserved = this.chatReservedFor(relay, now);
    if (reserved <= 0) return 0;
    const recent = within(this.spent.get(relay) ?? [], now, 60_000);
    const keep = this.limitOf(relay) - this.chatReserveOf(relay, now);
    return recent.length >= keep ? Math.min(reserved, recent[recent.length - keep] + 60_000 - now) : 0;
  }

  /** Requests allowed to this relay a minute: this client's budget, or the relay's own share (`RELAY_REQUESTS_PER_MINUTE`). */
  private limitOf(relay: string): number {
    const share = RELAY_REQUESTS_PER_MINUTE[relay];
    if (share === undefined) return this.perMinute;
    return this.perMinuteGiven ? Math.min(this.perMinute, share) : share;
  }

  /** What the chats that need the relays keep on this relay (`CHAT_RESERVE_PER_CHAT`), never less than `reserveOf`. */
  private chatReserveOf(relay: string, now: number): number {
    const needing = this.chatNeedsOn(relay, now).size(now);
    return Math.max(this.reserveOf(relay), Math.min(needing * CHAT_RESERVE_PER_CHAT, Math.floor(this.limitOf(relay) * CHAT_RESERVE_MOST_SHARE)));
  }

  /** What groups leave a chat on this relay: `CHAT_RESERVE`, or a third of a smaller budget. */
  private reserveOf(relay: string): number {
    return Math.min(CHAT_RESERVE, Math.floor(this.limitOf(relay) / 3));
  }

  private isCoolingDown(relay: string, method: "GET" | "PUT"): boolean {
    return this.rateLimitedFor(relay) > 0 || this.networkCoolingDown(relay, method);
  }

  /** Left alone after failing at the network level. */
  private networkCoolingDown(relay: string, method: "GET" | "PUT"): boolean {
    return (this.networkCooldown.get(`${method} ${relay}`) ?? 0) > Date.now();
  }

  /** How much longer the relay asked (429) to be left alone; 0 when it did not. */
  private rateLimitedFor(relay: string): number {
    return Math.max(0, (this.coolingDown.get(relay) ?? 0) - Date.now());
  }

  /** Leaves the relay alone for as long as its 429 asks; returns that, in ms. */
  private coolDown(relay: string, response: Response): number {
    const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
    const seconds = Number.isFinite(retryAfter) ? Math.min(Math.max(retryAfter, 1), 120) : 15;
    this.coolingDown.set(relay, Date.now() + seconds * 1000);
    return seconds * 1000;
  }

  /**
   * One request under one time limit. `read` runs before the timer is cleared, so a body read there is bounded in
   * time as well: a relay that sends its headers and then trickles, or never ends, is given up on like one that
   * never answered.
   */
  /**
   * The relay's own time, when its answer says it and this runtime may read it: Node and the Desktop can, a browser
   * only when the relay exposes the header to other origins. Held against this device's clock (`ClockWatch`).
   */
  private serverTime(url: string, response: Response, sent: number): void {
    if (!this.timeListeners.size) return;
    let date = NaN;
    try {
      // An answer a cache kept says when it was made, not when it was served (`Age` says how long ago): not a clock.
      if (Number(response.headers.get("age") ?? 0) > 0) return;
      date = Date.parse(response.headers.get("date") ?? "");
    } catch { /* an answer with no headers to read */ }
    if (!Number.isFinite(date)) return;
    const time: ServerTime = { source: new URL(url).origin, date, sent, received: Date.now() };
    for (const listener of this.timeListeners) try { listener(time); } catch { /* a listener that fails must not fail a request */ }
  }

  onServerTime(listener: (time: ServerTime) => void): () => void {
    this.timeListeners.add(listener);
    return () => this.timeListeners.delete(listener);
  }

  /**
   * The turn record's read (WISP 06 § Publishing and reading): every relay, in parallel, `TURN_SOURCE_TIMEOUT_MS`
   * each. Unlike `resolve`, it does not stop at the first relay that answers, keeps nothing, and answers nothing from
   * memory. Each request counts in the relay's minute, so chats see it, but is never held back by it: a device may
   * not act before it has read its turn.
   */
  turnRead(pubKeyZ32: string, options: { timeoutMs?: number } = {}): Promise<TurnSourceAnswer[]> {
    const timeoutMs = Math.min(options.timeoutMs ?? TURN_SOURCE_TIMEOUT_MS, TURN_SOURCE_TIMEOUT_MS);
    return Promise.all(this.relays.map(async (relay): Promise<TurnSourceAnswer> => {
      try {
        let payload: Uint8Array | undefined;
        const read = async (r: Response, signal: AbortSignal) => { if (r.ok) payload = await readRelayBody(r, signal); };
        // A relay answers a plain GET from its cache while the packet's TTL lasts (five minutes): a record another
        // device put through another relay, or on the DHT itself, would not be seen. `NetworkOnly` makes it look.
        let response = await this.turnRequest(relay, `${pubKeyZ32}?policy=NetworkOnly`, { method: "GET" }, read, timeoutMs);
        // A relay from before that query refuses it (400): asked plainly, once, and its answer may be minutes old.
        const stale = response.status === 400;
        if (stale) response = await this.turnRequest(relay, pubKeyZ32, { method: "GET" }, read, timeoutMs);
        const age = stale ? { stale: true as const } : {};
        if (response.status === 404) {
          // The DHT holds an item under the key that is no signed packet: the relay names its sequence.
          const invalid = response.headers.get(INVALID_PACKET_SEQ_HEADER);
          return { source: relay, answered: true, payloads: [], ...age, ...(invalid && /^\d{1,19}$/.test(invalid) ? { sequences: [invalid] } : {}) };
        }
        if (!response.ok || !payload) return { source: relay, answered: false, payloads: [], detail: `HTTP ${response.status}` };
        return { source: relay, answered: true, payloads: [payload], ...age };
      } catch (error) {
        return { source: relay, answered: false, payloads: [], detail: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  /**
   * The turn record's put: the bytes as given, to each relay `conditions` names, with `If-Match` on the sequence that
   * relay is known to hold (none where it held no record). Unlike `putEverywhere`, a relay that refuses (409, 412,
   * 428) is not asked again without the condition: its refusal is the answer, and every relay's answer is reported.
   */
  turnPut(pubKeyZ32: string, payload: Uint8Array, conditions: TurnConditions): Promise<TurnSourcePut[]> {
    const relays = this.relays.filter((relay) => conditions[relay] !== undefined);
    return Promise.all(relays.map(async (relay): Promise<TurnSourcePut> => {
      const replaces = conditions[relay];
      try {
        const response = await this.turnRequest(relay, pubKeyZ32, { method: "PUT", body: payload as BodyInit, headers: replaces === null ? undefined : { "If-Match": replaces } });
        if (response.ok) return { source: relay, outcome: "stored", detail: `HTTP ${response.status}` };
        return { source: relay, outcome: TURN_REFUSALS.includes(response.status) ? "refused" : "failed", detail: `HTTP ${response.status}` };
      } catch (error) {
        return { source: relay, outcome: "failed", detail: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  private async turnRequest(relay: string, path: string, init: RequestInit, read?: (response: Response, signal: AbortSignal) => Promise<void>, timeoutMs = TURN_SOURCE_TIMEOUT_MS): Promise<Response> {
    this.spent.get(relay)?.push(Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchFn(`${relay}/${path}`, { ...init, cache: "no-store", signal: controller.signal });
      await read?.(response, controller.signal);
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  /** `cancel`: this client drops the request (a hedged read another relay answered first). */
  private async request(url: string, init: RequestInit, read?: (response: Response, signal: AbortSignal) => Promise<void>, cancel?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const drop = () => controller.abort();
    cancel?.addEventListener("abort", drop, { once: true });
    // The relay is the URL up to the key (`unanswering`).
    const relay = url.slice(0, url.lastIndexOf("/")), request = { at: Date.now() };
    const waiting = this.waiting.get(relay) ?? new Set<{ at: number }>();
    this.waiting.set(relay, waiting.add(request));
    try {
      // Relays answer with `cache-control: max-age=300`; polling needs fresh data.
      const sent = Date.now();
      const response = await this.fetchFn(url, { ...init, cache: "no-store", signal: controller.signal });
      this.answeredAt.set(relay, Date.now());
      this.serverTime(url, response, sent);
      await read?.(response, controller.signal);
      return response;
    } finally {
      waiting.delete(request);
      clearTimeout(timer);
      cancel?.removeEventListener("abort", drop);
    }
  }
}

export { RelayTransport as RelayPool };

/** Budget lane for batch coalescing: reads only coalesce within the same priority class. */
type BatchLane = "chat" | "group" | "bg";
const batchLaneOf = (who: Asker): BatchLane => (who.background ? "bg" : who.group ? "group" : "chat");

interface SharedBatchReport {
  failureReported: boolean;
  slowReported: boolean;
  hasInvalidPacket: boolean;
}

interface BatchWaiter {
  pubKeyZ32: string;
  who: Asker;
  controller: AbortController;
  started: number;
  settle: (outcome: ReadOutcome) => void;
  settled: boolean;
  attempt: ReadAttempt;
}

interface PendingBatch {
  relay: string;
  lane: BatchLane;
  waiters: Map<string, BatchWaiter[]>;
  flushed: boolean;
  isProbe: boolean;
  refund?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** What one relay did with a read (`readFromRelay`); `cancelled`: this client dropped it. */
type ReadOutcome =
  | { kind: "packet"; packet: SignedPacket }
  | { kind: "missing" }
  | { kind: "throttled"; response: Response }
  | { kind: "failed"; reason: string }
  /** The relay answered about this key (a 4xx other than 404/408/429): the read fails, the relay is fine. */
  | { kind: "refused"; reason: string }
  | { kind: "held"; waitMs: number }
  | { kind: "skipped" }
  | { kind: "cancelled" };
interface ReadAttempt { relay: string; controller: AbortController; started: number; done: Promise<ReadOutcome>; shared?: SharedBatchReport }

/**
 * A relay's answer body, at most RELAY_PAYLOAD_MAX_BYTES: refused on a larger `content-length` before anything is
 * read, and otherwise streamed with a running count, so a relay (a default one or one the person added, working or
 * compromised) cannot fill memory with a huge or endless body. Stops when `signal` aborts.
 */
export async function readRelayBody(response: Response, signal: AbortSignal, max = RELAY_PAYLOAD_MAX_BYTES): Promise<Uint8Array> {
  const tooLarge = () => new Error(`Relay answer is larger than ${max} bytes`);
  if (Number(response.headers.get("content-length")) > max) { void response.body?.cancel().catch(() => {}); throw tooLarge(); }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  // The fetch aborts its own stream; this also stops a body that is not tied to the request's signal.
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      if (signal.aborted) throw new Error("Relay answer timed out");
      const { done, value } = await reader.read();
      if (signal.aborted) throw new Error("Relay answer timed out");
      if (done) break;
      length += value.byteLength;
      if (length > max) { stop(); throw tooLarge(); }
      chunks.push(value);
    }
    const body = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) { body.set(chunk, at); at += chunk.byteLength; }
    return body;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
