import {
  COMMUNITY_LIMITS, GROUP_CALL_P2P_FRAME, GroupCallP2PBoard, MAX_P2P_GROUP_CALL_PEERS, P2P_CALL_TTL_MS, fromBase64Url, groupCallP2PEpoch, openGroupCallP2P, openPair, parseGroupCallP2PMessage, rosterHas,
  sanitizeGroupCallCandidate, sanitizeGroupCallSdp, sealGroupCallP2P, sealPair, utf8Decode, utf8Encode,
  type CommunitySession, type GroupCallP2PFrame, type GroupCallP2PMessage, type GroupSession, type P2PCallPresence, type P2PCallSignal,
} from "@ghostly/core";
import type { GroupP2PCallPresence, GroupP2PCallSignal, GroupP2PCallView } from "../shared/types";
import type { GroupsHost } from "./groups";

/**
 * What this side said of itself in a group's call: its session, the last `seq` it sent, what it sends, and when its
 * page last said a presence (`saidAt`).
 */
interface Own { sessionId: string; seq: number; saidAt: number; mic: boolean; camera: boolean; screen: boolean; screenSound?: boolean }

/**
 * A group as its call sees it, whatever carries the call's frames: a private group's edges (`GroupMeshCalls.mesh`), or
 * a community's frames its hubs pass on live (`communityCallGroup`).
 */
export interface CallGroup {
  readonly id: string;
  readonly myKey: string;
  /** This side is in the group: the call's frames come and go. */
  readonly active: boolean;
  /** And holds the newest epoch's secret: it can say something in the call. */
  readonly canSeal: boolean;
  member(key: string): boolean;
  /** A presence for every member. */
  toAll(message: P2PCallPresence): void;
  /** For one member (a signal, or a heartbeat to one who just came in): false when it did not go. */
  toOne(key: string, message: GroupCallP2PMessage): boolean;
}

/**
 * Peer-to-peer calls in groups without a call node (WISP 603): this side's presence goes to every member, a signal to
 * the member it is for alone, and each member's presence makes the call's view (who is in it, whether it is full). A
 * signal for this side's session goes to the pages (`groupCallSignal`). SDPs and candidates are checked both ways (the
 * group call SDP sanitizer); with Hide my IP, only relay candidates go out. Never stored. A private group carries it
 * sealed on its edges; a community as frames its hubs pass on live and never keep (`communityCallGroup`).
 */
export class GroupMeshCalls {
  private readonly boards = new Map<string, GroupCallP2PBoard>();
  private readonly own = new Map<string, Own>();
  /** What each group's call view showed last: a heartbeat that changes nothing builds no view again. */
  private readonly shown = new Map<string, string>();
  private lastNow: number | null = null;

  constructor(
    private readonly host: Pick<GroupsHost, "edges" | "linkReady" | "sendOnLink" | "emit" | "groupCallSignal" | "relayOnly">,
    private readonly now: () => number = Date.now,
  ) {}

  private clock(): number {
    const now = this.now();
    if (this.lastNow !== null && now < this.lastNow) {
      const step = this.lastNow - now;
      for (const own of this.own.values()) own.saidAt -= step;
    }
    this.lastNow = now;
    return now;
  }

  /** A private group's call, on its edges: sealed under the newest epoch, on every open edge to a member or the one to `to`. */
  mesh(session: GroupSession): CallGroup {
    const send = (linkId: string, message: GroupCallP2PMessage): boolean => {
      const secret = session.state.secrets[session.epoch];
      if (!secret) return false;
      try {
        this.host.sendOnLink(linkId, sealGroupCallP2P(session.id, session.epoch, secret, session.myKey, message));
        return true;
      } catch {
        // Down, or sealed past the frame's bound: a call's frame is never caught up, the next heartbeat or restart says it again.
        return false;
      }
    };
    return {
      id: session.id, myKey: session.myKey, active: session.status === "active", canSeal: session.status === "active" && !!session.state.secrets[session.epoch],
      member: key => rosterHas(session.roster, key),
      // A later epoch's members open it, a removed one does not.
      toAll: message => {
        for (const [key, linkId] of this.host.edges(session.id)) {
          if (key === session.myKey || !rosterHas(session.roster, key) || !this.host.linkReady(linkId)) continue;
          send(linkId, message);
        }
      },
      toOne: (key, message) => {
        const linkId = this.host.edges(session.id).get(key);
        return !!linkId && this.host.linkReady(linkId) && send(linkId, message);
      },
    };
  }

  /**
   * This side comes into the group's call (`join`), is still there with what it sends (`heartbeat`), or leaves it. False
   * when a join finds the call full (this side stays out), or the group cannot carry it (not active, no secret).
   */
  presence(group: CallGroup, said: GroupP2PCallPresence): boolean {
    const groupId = group.id;
    if (said.action === "leave") {
      const own = this.own.get(groupId), mine = own?.sessionId === said.sessionId;
      // The leave of a session before this one (a quick leave and join again, said out of order): the one now stays.
      if (!own || mine) {
        this.boards.get(groupId)?.leave();
        this.own.delete(groupId);
      }
      // A leave of a session this side never said (the engine started again meanwhile) still goes: it costs nothing.
      if (group.active) group.toAll(this.message(said, mine ? own : undefined));
      this.changed(group);
      return true;
    }
    if (!group.canSeal) return false;
    const now = this.clock();
    let own = this.own.get(groupId);
    // Another session while this side's is still heard: a second page on the same engine (the extension's tabs share
    // one), refused, so the two never take the place in turns and the others never see it flip. The page in the call
    // leaves first (said here at once, so a quick leave and join in one page goes through) or goes quiet for 30 s.
    if (own && own.sessionId !== said.sessionId && now - own.saidAt < P2P_CALL_TTL_MS) return false;

    // A join, or a heartbeat of a session this side does not hold (the engine started again during the call): it takes a place.
    if (!own || own.sessionId !== said.sessionId) {
      if (!this.board(groupId).join(group.myKey, said.action)) return false;
      own = { sessionId: said.sessionId, seq: 0, saidAt: 0, mic: false, camera: false, screen: false };
      this.own.set(groupId, own);
    }
    own.saidAt = now;
    group.toAll(this.message(said, own));
    this.changed(group);
    return true;
  }

  /**
   * This side's place in the group's call goes, whatever session holds it, with a `leave` to every member it still
   * reaches: the group can no longer carry the call (a private group that moved onto hubs). Nothing when it holds none.
   */
  giveUp(group: CallGroup): void {
    const own = this.own.get(group.id);
    if (own) this.presence(group, { action: "leave", sessionId: own.sessionId, mic: own.mic, camera: own.camera, screen: own.screen });
  }

  /** A signal for one member in the call, to it alone, its SDP and candidates checked first. False when it did not go. */
  signal(group: CallGroup, said: GroupP2PCallSignal): boolean {
    const own = this.own.get(group.id);
    if (!group.active || !own || own.sessionId !== said.fromSessionId || said.to === group.myKey || !group.member(said.to)) return false;
    const relayOnly = this.host.relayOnly?.() === true;
    const checked = cleaned(said, relayOnly);
    if (!checked) return false;
    const seq = this.nextSeq(own);
    if (!group.toOne(said.to, { kind: "signal", ...checked, seq })) return false;
    own.seq = seq;
    return true;
  }

  /** A `group-call-p2p` frame on a private group's edge pinned to `from`: taken only from a member, and only when it opens. */
  heardOnEdge(session: GroupSession, from: string, raw: unknown): void {
    const epoch = groupCallP2PEpoch(raw, session.id);
    if (epoch === null || session.status !== "active" || from === session.myKey || !rosterHas(session.roster, from)) return;
    const secret = session.state.secrets[epoch];
    const message = secret ? openGroupCallP2P(raw as GroupCallP2PFrame, secret, from) : null;
    if (message) this.heard(this.mesh(session), from, message);
  }

  /** A presence or signal from member `from`, opened by what carried it. */
  heard(group: CallGroup, from: string, message: GroupCallP2PMessage): void {
    const groupId = group.id;
    if (!group.active || from === group.myKey || !group.member(from)) return;
    const own = this.own.get(groupId);
    // A signal is for one session of one member (WISP 603 § Signal): another member's (a community carries everyone's),
    // or one for a session this side has left, is dropped before it touches the call: a late `bye` for the session
    // before would take its sender out of the call this side is in now.
    if (message.kind === "signal" && (!own || message.to !== group.myKey || (message.toSessionId !== undefined && message.toSessionId !== own.sessionId))) return;
    const board = this.board(groupId);
    const known = board.participants().find(p => p.member === from)?.sessionId;
    if (board.receive(from, message) !== "ok") return;
    if (own && !board.joined) {
      // A join that crossed this side's took its place (WISP 603 § The call): this side says it left, and its page's
      // next presence is refused, so the page leaves as from a full call.
      this.own.delete(groupId);
      group.toAll(this.message({ action: "leave", ...own }, own));
    } else if (message.kind === "presence") {
      // Someone new came in while this side is in the call (a join, or a heartbeat of a session not held here: back after
      // 30 s asleep, or its engine started again): it hears who is here at once, not at the next heartbeat. Each side
      // answers the other at most once: after the answer, both hold each other's session. A leave gets no answer.
      if (own && message.action !== "leave" && known !== message.sessionId) group.toOne(from, this.message({ action: "heartbeat", ...own }, own));
    } else {
      // The other side's SDP goes into this device's peer connection: checked as it came, whatever its app checked.
      const checked = cleaned(message, false);
      if (checked) this.host.groupCallSignal?.(groupId, { from, fromSessionId: checked.fromSessionId, ...(checked.toSessionId !== undefined && { toSessionId: checked.toSessionId }),
        signalType: checked.signalType, ...(checked.sdp !== undefined && { sdp: checked.sdp }), ...(checked.candidates && { candidates: checked.candidates }) });
    }
    this.changed(group);
  }

  /** Who is in the group's call now, for its view; undefined while nobody is. */
  view(group: Pick<CallGroup, "id" | "active">): GroupP2PCallView | undefined {
    if (!group.active) return undefined;
    const board = this.boards.get(group.id);
    const others = board?.participants() ?? [];
    const own = this.own.get(group.id), mine = !!own;
    if (!others.length && !mine) return undefined;
    return {
      occupants: others.map(p => ({ key: p.member, sessionId: p.sessionId, mic: p.mic, camera: p.camera, screen: p.screen, ...(p.screen && p.screenSound && { screenSound: true }) })),
      full: others.length + (mine ? 1 : 0) >= MAX_P2P_GROUP_CALL_PEERS,
      ...(own && { here: { sessionId: own.sessionId } }),
    };
  }

  /** Members the chain took out: out of the call at once, and nothing of them kept (WISP 603 § The call). */
  removed(group: Pick<CallGroup, "id" | "active">, gone: readonly string[]): void {
    const board = this.boards.get(group.id);
    if (!board || !gone.length) return;
    for (const key of gone) board.removeMember(key);
    this.changed(group);
  }

  /**
   * Takes out whoever went quiet for 30 s, this side too: a page says a heartbeat every 10 s, and one that went without
   * a leave (the extension's tab closed, its engine running on) would hold its place, and answer each newcomer's join
   * as if it were still in the call, for as long as the engine runs. Builds those groups' views again.
   */
  tick(): void {
    const now = this.clock(), gone = new Set<string>();
    for (const [groupId, own] of this.own) if (now - own.saidAt >= P2P_CALL_TTL_MS) {
      this.own.delete(groupId);
      this.boards.get(groupId)?.leave();
      gone.add(groupId);
    }
    for (const [groupId, board] of this.boards) if (board.expire(now)) gone.add(groupId);
    for (const groupId of gone) { this.shown.delete(groupId); this.host.emit(undefined, groupId); }
  }

  /** Whether anything of the group's call is held here (`forget` would change something). */
  holds(groupId: string): boolean { return this.boards.has(groupId) || this.own.has(groupId); }

  /** The group is gone from this device, or this side from the group, or its calls go through a node now: nothing of its call stands. */
  forget(groupId: string): void {
    this.boards.get(groupId)?.clear();
    this.boards.delete(groupId);
    this.own.delete(groupId);
    this.shown.delete(groupId);
  }

  private board(groupId: string): GroupCallP2PBoard {
    let board = this.boards.get(groupId);
    if (!board) this.boards.set(groupId, (board = new GroupCallP2PBoard(this.now)));
    return board;
  }

  /** `seq` rises with every frame of a session, and stays above what it was before the engine started again (the clock). */
  private nextSeq(own: Own): number { return Math.max(own.seq + 1, Math.trunc(this.now())); }

  /** A presence, its `seq` taken and what it says kept for the heartbeat a newcomer gets. */
  private message(said: GroupP2PCallPresence, own: Own | undefined): P2PCallPresence {
    const seq = own ? (own.seq = this.nextSeq(own)) : Math.max(1, Math.trunc(this.now()));
    if (own && said.action !== "leave") Object.assign(own, { mic: said.mic, camera: said.camera, screen: said.screen, screenSound: said.screen && said.screenSound === true });
    return { kind: "presence", action: said.action, sessionId: said.sessionId, seq, mic: said.mic, camera: said.camera, screen: said.screen, ...(said.screen && said.screenSound && { screenSound: true }) };
  }

  /** Builds the group's view again only when what the call shows changed. */
  private changed(group: Pick<CallGroup, "id" | "active">): void {
    const shown = JSON.stringify(this.view(group) ?? null);
    if (this.shown.get(group.id) === shown) return;
    this.shown.set(group.id, shown);
    this.host.emit(undefined, group.id);
  }
}

const pairAad = (groupId: string, sender: string, to: string) => JSON.stringify(["ghostly-group call-p2p pair", groupId, sender, to]);

/**
 * A community's call (WISP 603 in `group-community/1`): each message an application frame of the group, signed and
 * sealed to its epoch like text, that its hubs pass on live and nobody keeps or catches up (`fleeting`). A presence is
 * for everyone. A signal is sealed to its member alone inside it (as a pair payload is, WISP 903): the others and the
 * hubs carry it without reading anyone's SDP or address. A frame over a text's 16 KiB does not go.
 */
export function communityCallGroup(session: CommunitySession, sendApp: (frame: Record<string, unknown>) => Promise<void>): CallGroup {
  const send = (frame: Record<string, unknown>): boolean => {
    if (utf8Encode(JSON.stringify(frame)).length > COMMUNITY_LIMITS.textBytes) return false;
    // The session says it in order, after the frames before it; one that fails is said again by the next heartbeat or restart.
    void sendApp(frame).catch(() => {});
    return true;
  };
  return {
    id: session.id, myKey: session.myKey, active: session.isMember, canSeal: session.canSend,
    member: key => rosterHas(session.roster, key),
    toAll: message => { send({ t: GROUP_CALL_P2P_FRAME, m: message }); },
    toOne: (key, message) => {
      if (message.kind === "presence") return send({ t: GROUP_CALL_P2P_FRAME, m: message });
      const sealed = sealPair(fromBase64Url(session.state.seedB64), session.myKey, key, utf8Encode(JSON.stringify(message)), pairAad(session.id, session.myKey, key));
      return send({ t: GROUP_CALL_P2P_FRAME, to: key, p: sealed });
    },
  };
}

/** Whether a community's application frame is a call's (`communityCallGroup`): passed on live, never kept. */
export const isCommunityCallFrame = (frame: Record<string, unknown>): boolean => frame.t === GROUP_CALL_P2P_FRAME;

/**
 * The presence or signal in a community's call frame from `sender`, or null: out of shape, or a signal for another
 * member (carried, never opened), or one that does not open for this side from `sender`.
 */
export function openCommunityCallFrame(session: CommunitySession, sender: string, frame: Record<string, unknown>): GroupCallP2PMessage | null {
  if (frame.t !== GROUP_CALL_P2P_FRAME) return null;
  if (frame.p === undefined) {
    const message = parseGroupCallP2PMessage(frame.m, sender);
    return message?.kind === "presence" ? message : null;
  }
  const box = frame.p as Record<string, unknown> | null;
  if (frame.to !== session.myKey || !box || typeof box !== "object" || typeof box.e !== "string" || typeof box.n !== "string" || typeof box.c !== "string") return null;
  const plain = openPair(fromBase64Url(session.state.seedB64), session.myKey, sender, { e: box.e, n: box.n, c: box.c }, pairAad(session.id, sender, session.myKey));
  if (!plain) return null;
  let message: GroupCallP2PMessage | null = null;
  try { message = parseGroupCallP2PMessage(JSON.parse(utf8Decode(plain)), sender); } catch { /* not JSON: dropped */ }
  return message?.kind === "signal" && message.to === session.myKey ? message : null;
}

/**
 * A signal with its SDP and candidates as the group call SDP sanitizer writes them out again, or null when what it
 * carries is not one a peer connection may take (an SDP refused, or no candidate left).
 */
function cleaned<S extends Pick<P2PCallSignal, "to" | "fromSessionId" | "toSessionId" | "signalType" | "sdp" | "candidates">>(signal: S, relayOnly: boolean): Omit<P2PCallSignal, "kind" | "seq"> | null {
  const { to, fromSessionId, toSessionId, signalType } = signal;
  const base = { to, fromSessionId, ...(toSessionId !== undefined && { toSessionId }), signalType };
  if (signalType === "candidates") {
    const candidates = (Array.isArray(signal.candidates) ? signal.candidates : []).flatMap(c => sanitizeGroupCallCandidate(c, { relayOnly }) ?? []);
    return candidates.length ? { ...base, candidates } : null;
  }
  if (signalType === "bye" || (signalType === "restart" && signal.sdp === undefined)) return base;
  if (signalType !== "offer" && signalType !== "answer" && signalType !== "restart") return null;
  const sdp = typeof signal.sdp === "string" ? sanitizeGroupCallSdp(signal.sdp, { relayOnly })?.sdp : undefined;
  return sdp ? { ...base, sdp } : null;
}
