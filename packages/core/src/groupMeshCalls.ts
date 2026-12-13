import { fromBase64Url, isZ32Key } from "./bytes";
import { decryptText, encryptText, epochKeys } from "./groupCrypto";
import { GROUP_ID } from "./groupCommits";
import { GROUP_CALL_SKEW_S } from "./groupCalls";

/**
 * A group's call without a forwarding node (WISP 603 · Peer-to-Peer Group Calls): up to 8 members each hold a WebRTC
 * connection to each other one, and say who is in the call and set those connections up with one frame on the
 * group's edges.
 *
 *     {"t":"group-call-p2p","g":"<group>","e":3,"n":"<nonce>","c":"<sealed>"}
 *
 * `c` is a `presence` (join, heartbeat, leave, and what the member sends: mic, camera, screen) or a `signal` (an
 * offer, an answer, an ICE restart, candidates, or bye, for one member) sealed under the message key of epoch `e`,
 * bound to the group, the epoch and the sender, as `group-typing` is: a frame another member replays on its own edge
 * does not open. It is live, not a message: never stored, never in a catch-up, never in the chain. `seq` rises with
 * every frame a session sends, so a frame seen again is dropped.
 */

export const GROUP_CALL_P2P_FRAME = "group-call-p2p" as const;

/** Most members in one peer-to-peer call: each sends its media to every other one, so this stays small. */
export const MAX_P2P_GROUP_CALL_PEERS = 8;
/** How often a member in the call says it is still there. */
export const P2P_CALL_HEARTBEAT_MS = 10_000;
/** A member not heard from for this long is out of the call. */
export const P2P_CALL_TTL_MS = 30_000;
/**
 * How far a community's call frame may be dated from the receiver's clock, either way (WISP 603 § In a community): a
 * call node's allowance for a member's request (`GROUP_CALL_SKEW_S`).
 */
export const P2P_CALL_SKEW_MS = GROUP_CALL_SKEW_S * 1000;
/** Longest sealed text (`c`) a frame may carry: an SDP with candidates fits, anything longer is dropped unopened. */
export const MAX_P2P_CALL_BOX = 24_576;
/** Frames one member may send in a burst, and how many more it earns each second (WISP 603 § Rate). */
export const P2P_CALL_RATE_BURST = 40;
export const P2P_CALL_RATE_PER_S = 10;
/** Bounds of what a frame carries. */
export const MAX_P2P_CALL_SDP = 16_384;
export const MAX_P2P_CALL_CANDIDATES = 32;
export const MAX_P2P_CALL_CANDIDATE = 512;

export interface GroupCallP2PFrame { t: typeof GROUP_CALL_P2P_FRAME; g: string; e: number; n: string; c: string }

export type P2PCallPresenceAction = "join" | "heartbeat" | "leave";
export type P2PCallSignalType = "offer" | "answer" | "restart" | "candidates" | "bye";

export interface P2PCallPresence {
  kind: "presence";
  action: P2PCallPresenceAction;
  sessionId: string;
  seq: number;
  mic: boolean;
  camera: boolean;
  screen: boolean;
  screenSound?: boolean;
}

export interface P2PCallSignal {
  kind: "signal";
  /** The member the signal is for. */
  to: string;
  fromSessionId: string;
  /** The session of `to` it answers, once the sender knows it. */
  toSessionId?: string;
  seq: number;
  signalType: P2PCallSignalType;
  sdp?: string;
  candidates?: string[];
}

export type GroupCallP2PMessage = P2PCallPresence | P2PCallSignal;

const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PRESENCE_ACTIONS: readonly string[] = ["join", "heartbeat", "leave"];
const SIGNAL_TYPES: readonly string[] = ["offer", "answer", "restart", "candidates", "bye"];
const REQUIRES_SDP: readonly string[] = ["offer", "answer"];

const callAad = (groupId: string, epoch: number, sender: string) => JSON.stringify(["ghostly-group call-p2p", groupId, epoch, sender]);

/**
 * A presence or signal from `sender`, sealed for the group under the epoch's secret (base64url). Throws a RangeError
 * when the sealed text would be over `MAX_P2P_CALL_BOX`, which every receiver drops: the bounds of a message count
 * characters, the box counts its UTF-8 bytes, so an SDP of non-ASCII text can be in bounds and still not fit.
 */
export function sealGroupCallP2P(groupId: string, epoch: number, secretB64: string, sender: string, message: GroupCallP2PMessage): GroupCallP2PFrame {
  const { n, c } = encryptText(epochKeys(fromBase64Url(secretB64), groupId, epoch).message, callAad(groupId, epoch, sender), JSON.stringify(message));
  if (c.length > MAX_P2P_CALL_BOX) throw new RangeError(`group-call-p2p message seals to ${c.length} characters, over ${MAX_P2P_CALL_BOX}`);
  return { t: GROUP_CALL_P2P_FRAME, g: groupId, e: epoch, n, c };
}

/** The epoch a `group-call-p2p` frame says it is sealed under, or null when it is not one for this group. */
export function groupCallP2PEpoch(raw: unknown, groupId: string): number | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  if (f.t !== GROUP_CALL_P2P_FRAME || f.g !== groupId || !GROUP_ID.test(groupId)) return null;
  if (!Number.isSafeInteger(f.e) || (f.e as number) < 0 || typeof f.n !== "string" || typeof f.c !== "string" || f.c.length > MAX_P2P_CALL_BOX) return null;
  return f.e as number;
}

const isSeq = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isSession = (v: unknown): v is string => typeof v === "string" && SESSION_ID.test(v);

/** A presence or signal as WISP 603 shapes it, with only its own fields, or null when it is out of shape. */
export function parseGroupCallP2PMessage(raw: unknown, sender: string): GroupCallP2PMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.kind === "presence") {
    if (typeof m.action !== "string" || !PRESENCE_ACTIONS.includes(m.action) || !isSession(m.sessionId) || !isSeq(m.seq)) return null;
    if (typeof m.mic !== "boolean" || typeof m.camera !== "boolean" || typeof m.screen !== "boolean") return null;
    if (m.screenSound !== undefined && typeof m.screenSound !== "boolean") return null;
    return {
      kind: "presence", action: m.action as P2PCallPresenceAction, sessionId: m.sessionId, seq: m.seq, mic: m.mic, camera: m.camera, screen: m.screen,
      ...(typeof m.screenSound === "boolean" ? { screenSound: m.screenSound } : {}),
    };
  }
  if (m.kind === "signal") {
    if (!isZ32Key(m.to) || m.to === sender || !isSession(m.fromSessionId) || !isSeq(m.seq)) return null;
    if (m.toSessionId !== undefined && !isSession(m.toSessionId)) return null;
    if (typeof m.signalType !== "string" || !SIGNAL_TYPES.includes(m.signalType)) return null;
    const type = m.signalType as P2PCallSignalType;
    const sdp = REQUIRES_SDP.includes(type) || type === "restart" ? m.sdp : undefined;
    if ((REQUIRES_SDP.includes(type) || sdp !== undefined) && (typeof sdp !== "string" || !sdp || sdp.length > MAX_P2P_CALL_SDP)) return null;
    const candidates = type === "candidates" ? m.candidates : undefined;
    if (type === "candidates" && (!Array.isArray(candidates) || candidates.length === 0 || candidates.length > MAX_P2P_CALL_CANDIDATES ||
      !candidates.every((c) => typeof c === "string" && c.length <= MAX_P2P_CALL_CANDIDATE))) return null;
    return {
      kind: "signal", to: m.to, fromSessionId: m.fromSessionId, ...(m.toSessionId !== undefined ? { toSessionId: m.toSessionId as string } : {}), seq: m.seq, signalType: type,
      ...(typeof sdp === "string" ? { sdp } : {}), ...(candidates ? { candidates: [...(candidates as string[])] } : {}),
    };
  }
  return null;
}

/**
 * The presence or signal inside a `group-call-p2p` frame from `sender`, or null when it does not open under that
 * epoch's secret for that sender, or is not one.
 */
export function openGroupCallP2P(raw: GroupCallP2PFrame, secretB64: string, sender: string): GroupCallP2PMessage | null {
  if (!isZ32Key(sender)) return null;
  const plain = decryptText(epochKeys(fromBase64Url(secretB64), raw.g, raw.e).message, callAad(raw.g, raw.e, sender), raw.n, raw.c);
  if (plain === null) return null;
  try { return parseGroupCallP2PMessage(JSON.parse(plain), sender); } catch { return null; }
}

/**
 * Whether a community's call frame, dated `ts` by its author's signature, is one to take at `now` (WISP 603 § In a
 * community): said at most the quiet window (`P2P_CALL_TTL_MS`) and the clocks' allowance (`P2P_CALL_SKEW_MS`) ago,
 * and not dated past that allowance ahead. Hearing one saves nothing, so a member who kept another's could otherwise
 * hand it again to a member that restarted (or was away when it was said), and show its author in the call for the
 * quiet window, each time. A frame a hub passed on late, while its call may still be on, is within the window.
 */
export function communityCallFrameFresh(ts: number, now: number): boolean {
  return Number.isFinite(ts) && ts - now <= P2P_CALL_SKEW_MS && now - ts <= P2P_CALL_TTL_MS + P2P_CALL_SKEW_MS;
}

/**
 * Whether this app makes the offer to `peerKey`: the member whose key sorts first (z-base32, as strings) offers and
 * the other answers, so two members never send each other an offer at once. False for one's own key.
 */
export const isP2PCallOfferer = (myKey: string, peerKey: string): boolean => myKey < peerKey;

/** One member in the call, as its last presence said. */
export interface P2PCallParticipant {
  member: string;
  sessionId: string;
  mic: boolean;
  camera: boolean;
  screen: boolean;
  screenSound: boolean;
  /** When this app first heard this session (ms), and last heard from it. */
  joinedAt: number;
  seenAt: number;
}

/**
 * What became of a frame: `ok`, or why it was dropped. `limited`: over the member's rate; `replayed`: its `seq` is not
 * above the last one of its session; `full`: the call already has `MAX_P2P_GROUP_CALL_PEERS` members, this app
 * counted while it is in the call, none of those whose join it took less than `P2P_CALL_CROSSING_MS` ago gives way
 * to this one, and this app does not either, or not yet (`GroupCallP2PBoard.yields`); `unknown`: a signal from a session not in the call.
 */
export type P2PCallVerdict = "ok" | "limited" | "replayed" | "full" | "unknown";

/**
 * How long after its join was heard a member still gives way to a ninth whose key sorts first (WISP 603 § The call):
 * joins that cross on the way all fall in it, and so do the heartbeats a refused one says meanwhile, on every member alike.
 */
export const P2P_CALL_CROSSING_MS = P2P_CALL_TTL_MS;

/**
 * How long a member waits, from when it first hears a ninth that came before its own place, before it gives that place
 * away (WISP 603 § The call): a member that has it in the call signals it meanwhile, and then it keeps its place. One
 * heartbeat said to this app alone does not put it out. A made-up join or heartbeat from a key that sorts first still
 * does: it looks like a join that crossed this app's own, which `givesWay` gives way to at once (a limit WISP 603 lists).
 */
export const P2P_CALL_YIELD_WAIT_MS = P2P_CALL_HEARTBEAT_MS;

/** Sessions a member's `seq` is kept for: its current one and the last few it ended, so none of them comes back. */
const SESSIONS_KEPT = 4;

interface Bucket { tokens: number; at: number }

/**
 * Who is in one group's peer-to-peer call, from the presences its members send: one session per member, at most
 * `MAX_P2P_GROUP_CALL_PEERS` members with this app while it is in the call (`join`, `leave`), each out once
 * `P2P_CALL_TTL_MS` pass without a word from it. It holds only the others: an app never hears its own presence. The
 * caller says who is a member (a frame from anyone else never reaches it) and takes out whoever leaves the roster
 * (`removeMember`). When the call is full, a member not in it is refused, and those in it stay: who comes first is in.
 * Only two joins that cross on the way (each app saw 7 and joined) are not told apart by who came first, which every
 * member hears in its own order: of those whose join this app heard less than `P2P_CALL_CROSSING_MS` ago and the
 * newcomer, the one whose key sorts last gives way, this app too (`joined` turns false). And a member this app first
 * hears by a heartbeat, or had in the call before it took its own place, came before this app: heard while this app's
 * place is less than `P2P_CALL_CROSSING_MS` old and no member has signalled it yet, such a ninth is refused for now, and
 * this app gives way to it once `P2P_CALL_YIELD_WAIT_MS` pass with still no member's signal (`yields`). Every member
 * works out the same 8.
 */
export class GroupCallP2PBoard {
  private readonly active = new Map<string, P2PCallParticipant>();
  /** member → sessionId → last `seq`, oldest session first: every session this app heard, taken or refused. */
  private readonly seqs = new Map<string, Map<string, number>>();
  private readonly buckets = new Map<string, Bucket>();
  /** member → the session whose `join` this app took, and when: only those can be crossing ones (`givesWay`). */
  private readonly joinsHeard = new Map<string, { sessionId: string; at: number }>();
  /** member → the session this app took into the call, and when it first did (`yields`). */
  private readonly firstIn = new Map<string, { sessionId: string; at: number }>();
  /**
   * This app's key while it is in the call (it takes one of its places): when it said its join, if it did (`at`), when
   * it took its place (`since`, a heartbeat's too), and whether a member has signalled it since (`held`: that member
   * has it in the call).
   */
  private self: { key: string; at: number; since: number; held: boolean } | null = null;
  /**
   * member → a ninth that came before this app's place, refused while this app waits for a member's signal (`yields`):
   * its last presence, and when this app first heard that session come before it. Every such ninth, not the first one
   * only: the one that gets the place is the one still heard that came first when the wait ends. Nothing of them is
   * in the call until then.
   */
  private readonly ahead = new Map<string, { participant: P2PCallParticipant; at: number }>();
  /**
   * When this app first heard a ninth come before its place (`yields`). Only a member's signal, or this app's own
   * `join` or `leave`, ends it: no ninth's `leave` or other session does, so none can start the wait again or end it.
   */
  private waitSince: number | null = null;
  private lastNow: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  private clock(at = this.now()): number {
    if (this.lastNow !== null && at < this.lastNow) {
      const step = this.lastNow - at;
      for (const p of this.active.values()) { p.joinedAt -= step; p.seenAt -= step; }
      for (const b of this.buckets.values()) b.at -= step;
      for (const j of this.joinsHeard.values()) j.at -= step;
      for (const f of this.firstIn.values()) f.at -= step;
      if (this.self) { this.self.at -= step; this.self.since -= step; }
      for (const a of this.ahead.values()) { a.at -= step; a.participant.joinedAt -= step; a.participant.seenAt -= step; }
      if (this.waitSince !== null) this.waitSince -= step;
    }
    this.lastNow = at;
    return at;
  }

  /**
   * This app (`myKey`) comes into the call: false, and it stays out, when the call already has `MAX_P2P_GROUP_CALL_PEERS`.
   * `said`: whether it says a `join`, or takes its place again with a `heartbeat` (its engine started again during the
   * call), which the others heard come in long ago: it is never a crossing one then.
   */
  join(myKey: string, said: "join" | "heartbeat" = "join"): boolean {
    const now = this.clock();
    this.expire(now);
    if (this.active.size >= MAX_P2P_GROUP_CALL_PEERS) return false;
    this.self = { key: myKey, at: said === "join" ? now : -Infinity, since: now, held: false };
    this.stopWaiting();
    return true;
  }

  /** Whether this app is in the call: false after `leave`, or once it gave way to a join that crossed its own. */
  get joined(): boolean { return this.self !== null; }

  /** This app goes out of the call and only watches it: its place is free for another member. */
  leave(): void { this.self = null; this.stopWaiting(); }

  private stopWaiting(): void { this.ahead.clear(); this.waitSince = null; }

  /**
   * A presence or signal from `member`, already opened. A frame taken (`ok`), or a refused presence of a ninth this app
   * waits on, can also end this app's wait for a member's signal (`yields`): then it is `ok`, and `joined` is false.
   */
  receive(member: string, message: GroupCallP2PMessage): P2PCallVerdict {
    const now = this.clock();
    const verdict = this.weigh(member, message, now);
    const waitedOn = message.kind === "presence" && this.ahead.get(member)?.participant.sessionId === message.sessionId;
    // A frame dropped changes nothing; a waited-on ninth's own refused presence still tells the time.
    if (verdict !== "ok" && !(verdict === "full" && waitedOn)) return verdict;
    return this.giveWay(now) ? "ok" : verdict;
  }

  private weigh(member: string, message: GroupCallP2PMessage, now: number): P2PCallVerdict {
    this.expire(now);
    if (!this.take(member, now)) return "limited";
    const sessionId = message.kind === "presence" ? message.sessionId : message.fromSessionId;
    const current = this.active.get(member);
    if (message.kind === "signal" && current?.sessionId !== sessionId) return "unknown";
    const others = MAX_P2P_GROUP_CALL_PEERS - (this.self ? 1 : 0);
    let givesWay: string | null = null;
    if (message.kind === "presence" && message.action !== "leave" && !current && this.active.size >= others) {
      givesWay = this.givesWay(member, now);
      if (givesWay === null) {
        // Heard all the same: its next heartbeat is not one first heard by a heartbeat (`yields`).
        const heard = this.seqs.get(member)?.has(sessionId) === true;
        if (this.advance(member, sessionId, message.seq)) this.yields(member, message, heard, now);
        return "full";
      }
    }
    if (!this.advance(member, sessionId, message.seq)) return "replayed";
    if (givesWay === this.self?.key) this.leave();
    else if (givesWay !== null) {
      this.active.delete(givesWay);
      this.firstIn.delete(givesWay);
      this.joinsHeard.delete(givesWay);
    }
    if (message.kind === "signal") {
      // A bye ends the session as a leave does; its `seq` stays, so nothing of it comes back.
      if (message.signalType === "bye") this.active.delete(member);
      else {
        current!.seenAt = now;
        // A member signals this app's session only while it has this app in the call.
        if (this.self) this.self.held = true;
      }
      return "ok";
    }
    // A waited-on ninth that leaves is no longer heard; the wait goes on for the others (`giveWay`).
    if (message.action === "leave" && this.ahead.get(member)?.participant.sessionId === sessionId) this.ahead.delete(member);
    if (message.action === "leave") {
      if (current?.sessionId === sessionId) this.active.delete(member);
      return "ok";
    }
    const same = current?.sessionId === sessionId;
    this.active.set(member, {
      member, sessionId, mic: message.mic, camera: message.camera, screen: message.screen, screenSound: message.screen && message.screenSound === true,
      joinedAt: same ? current!.joinedAt : now, seenAt: now,
    });
    if (this.firstIn.get(member)?.sessionId !== sessionId) this.firstIn.set(member, { sessionId, at: now });
    // Its join, taken: a session first heard by heartbeat (this app came later, or the join was lost or refused) is not.
    if (message.action === "join" && this.joinsHeard.get(member)?.sessionId !== sessionId) this.joinsHeard.set(member, { sessionId, at: now });
    return "ok";
  }

  /**
   * Whether `member`, a ninth no one else gives way to, came before this app's place (WISP 603 § The call): who came
   * first is in, and this app came after it when it first hears it now by a heartbeat (it counts as in from before) or
   * had it in the call before taking its own place (asleep, or its engine started again, while it took this place).
   * Only while this app's place is less than `P2P_CALL_CROSSING_MS` old, and no member has signalled it since: a member
   * that has it in the call connects to it at once, and then this app is one of the others' 8. Such a ninth is refused
   * for now, and kept (`ahead`, every one of them, by member) with its last presence; the wait starts when this app
   * first hears one (`waitSince`): `giveWay` gives the place once `P2P_CALL_YIELD_WAIT_MS` pass and no member has
   * signalled this app meanwhile. A presence said to this app alone by a member out of the call looks the same as one of
   * a member in it; the members' silence is what tells them apart. So a ninth's `leave` or other session drops what was
   * kept of it, never the wait: a liar heard first cannot end it or start it again, and the real 8th, kept as well, still
   * gets the place.
   */
  private yields(member: string, message: P2PCallPresence, heard: boolean, now: number): void {
    const self = this.self;
    if (!self || self.held) return;
    const participant: P2PCallParticipant = {
      member, sessionId: message.sessionId, mic: message.mic, camera: message.camera, screen: message.screen,
      screenSound: message.screen && message.screenSound === true, joinedAt: now, seenAt: now,
    };
    const kept = this.ahead.get(member);
    if (kept?.participant.sessionId === message.sessionId) {
      kept.participant = { ...participant, joinedAt: kept.participant.joinedAt };
      return;
    }
    // A member is in a call with one session at a time: another one is weighed again from now, the wait going on.
    this.ahead.delete(member);
    if (now - self.since >= P2P_CALL_CROSSING_MS) return;
    const first = this.firstIn.get(member);
    if ((message.action === "heartbeat" && !heard) || (first?.sessionId === message.sessionId && first.at < self.since)) {
      this.ahead.set(member, { participant, at: now });
      this.waitSince ??= now;
    }
  }

  /**
   * Gives this app's place to a ninth it waits on (`yields`) once `P2P_CALL_YIELD_WAIT_MS` pass from the first one with
   * no member's signal: to the one still heard that this app heard first. True when it did. A member's signal, or room
   * in the call again, ends the wait; a ninth that goes quiet, leaves or comes into the call is no longer waited on.
   */
  private giveWay(now: number): boolean {
    if (this.waitSince === null) return false;
    // Signalled: among the others' 8. Room again (someone left): no longer a ninth, and a ninth comes in by its next
    // presence. Either way this app keeps its place, and what it waited on is over.
    if (!this.self || this.self.held || this.active.size < MAX_P2P_GROUP_CALL_PEERS - 1) { this.stopWaiting(); return false; }
    let first: { participant: P2PCallParticipant; at: number } | null = null;
    for (const [member, kept] of this.ahead) {
      if (this.active.has(member) || now - kept.participant.seenAt >= P2P_CALL_TTL_MS) this.ahead.delete(member);
      else if (!first || kept.at < first.at || (kept.at === first.at && member < first.participant.member)) first = kept;
    }
    if (!first || now - this.waitSince < P2P_CALL_YIELD_WAIT_MS) return false;
    const { participant, at } = first;
    this.leave();
    this.active.set(participant.member, { ...participant });
    this.firstIn.set(participant.member, { sessionId: participant.sessionId, at });
    return true;
  }

  /**
   * Who gives `newcomer` a place in the full call: of those whose join this app took less than `P2P_CALL_CROSSING_MS`
   * ago (this app among them, from its own join) and the newcomer, the one whose key sorts last, unless that is the
   * newcomer (null: it is refused). Only the join frame counts, which every member hears at about the same moment: when
   * this app first heard a session differs from app to app (one just started hears a call of minutes as new).
   */
  private givesWay(newcomer: string, now: number): string | null {
    let last = newcomer;
    for (const p of this.active.values()) {
      const heard = this.joinsHeard.get(p.member);
      if (heard?.sessionId === p.sessionId && now - heard.at < P2P_CALL_CROSSING_MS && p.member > last) last = p.member;
    }
    if (this.self && now - this.self.at < P2P_CALL_CROSSING_MS && this.self.key > last) last = this.self.key;
    return last === newcomer ? null : last;
  }

  /** Whether `seq` is above the last one of `member`'s `sessionId`; if so it becomes the last one. */
  private advance(member: string, sessionId: string, seq: number): boolean {
    let sessions = this.seqs.get(member);
    if (!sessions) this.seqs.set(member, (sessions = new Map()));
    const last = sessions.get(sessionId);
    if (last !== undefined && seq <= last) return false;
    sessions.delete(sessionId);
    sessions.set(sessionId, seq);
    while (sessions.size > SESSIONS_KEPT) sessions.delete(sessions.keys().next().value!);
    return true;
  }

  /** A token from `member`'s bucket: `P2P_CALL_RATE_BURST` at most, `P2P_CALL_RATE_PER_S` more each second. */
  private take(member: string, now: number): boolean {
    let bucket = this.buckets.get(member);
    if (!bucket) this.buckets.set(member, (bucket = { tokens: P2P_CALL_RATE_BURST, at: now }));
    bucket.tokens = Math.min(P2P_CALL_RATE_BURST, bucket.tokens + (Math.max(0, now - bucket.at) * P2P_CALL_RATE_PER_S) / 1000);
    bucket.at = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /** Takes out every member not heard from for `P2P_CALL_TTL_MS`; true when someone went. */
  expire(at: number = this.now()): boolean {
    const now = this.clock(at);
    let changed = false;
    for (const [member, p] of this.active) if (now - p.seenAt >= P2P_CALL_TTL_MS) { this.active.delete(member); changed = true; }
    return changed;
  }

  /** `member` left the group or the call: out at once, and nothing of it kept. */
  removeMember(member: string): void {
    this.active.delete(member);
    this.seqs.delete(member);
    this.buckets.delete(member);
    this.joinsHeard.delete(member);
    this.firstIn.delete(member);
    this.ahead.delete(member);
  }

  /** This app left the call, or the group: nobody is in it any more. */
  clear(): void { this.active.clear(); this.seqs.clear(); this.buckets.clear(); this.joinsHeard.clear(); this.firstIn.clear(); this.self = null; this.lastNow = null; this.stopWaiting(); }

  /** Who is in the call now, in the order this app heard them join, then by key. */
  participants(): P2PCallParticipant[] {
    this.expire();
    return [...this.active.values()].sort((a, b) => a.joinedAt - b.joinedAt || (a.member < b.member ? -1 : a.member > b.member ? 1 : 0)).map((p) => ({ ...p }));
  }
}
