import {
  GroupCallP2PBoard, MAX_P2P_GROUP_CALL_PEERS, groupCallP2PEpoch, openGroupCallP2P, rosterHas, sanitizeGroupCallCandidate, sanitizeGroupCallSdp, sealGroupCallP2P,
  type GroupCallP2PFrame, type GroupCallP2PMessage, type GroupSession, type P2PCallPresence, type P2PCallSignal,
} from "@ghostly/core";
import type { GroupP2PCallPresence, GroupP2PCallSignal, GroupP2PCallView } from "../shared/types";
import type { GroupsHost } from "./groups";

/** What this side said of itself in a group's call: its session, the last `seq` it sent, and what it sends. */
interface Own { sessionId: string; seq: number; mic: boolean; camera: boolean; screen: boolean; screenSound?: boolean }

/**
 * Peer-to-peer calls in private groups (WISP 603): this side's presence goes sealed on every open edge to a member, a
 * signal on the edge to the member it is for alone, and each member's presence makes the call's view (who is in it,
 * whether it is full). A signal for this side's session goes to the pages (`groupCallSignal`). SDPs and candidates are
 * checked both ways (the group call SDP sanitizer); with Hide my IP, only relay candidates go out. Never stored.
 * Communities do not carry it yet (WISP 603 leaves open how their hubs would).
 */
export class GroupMeshCalls {
  private readonly boards = new Map<string, GroupCallP2PBoard>();
  private readonly own = new Map<string, Own>();
  /** What each group's call view showed last: a heartbeat that changes nothing builds no view again. */
  private readonly shown = new Map<string, string>();

  constructor(
    private readonly host: Pick<GroupsHost, "edges" | "linkReady" | "sendOnLink" | "emit" | "groupCallSignal" | "relayOnly">,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * This side comes into the group's call (`join`), is still there with what it sends (`heartbeat`), or leaves it. False
   * when a join finds the call full (this side stays out), or the group cannot carry it (not active, no secret).
   */
  presence(session: GroupSession, said: GroupP2PCallPresence): boolean {
    const groupId = session.id;
    if (said.action === "leave") {
      const own = this.own.get(groupId);
      this.boards.get(groupId)?.leave();
      this.own.delete(groupId);
      // A leave of a session this side never said (the engine started again meanwhile) still goes: it costs nothing.
      if (session.status === "active") this.toAll(session, this.message(said, own?.sessionId === said.sessionId ? own : undefined));
      this.changed(session);
      return true;
    }
    if (session.status !== "active" || !session.state.secrets[session.epoch]) return false;
    let own = this.own.get(groupId);
    // A join, or a heartbeat of a session this side does not hold (the engine started again during the call): it takes a place.
    if (!own || own.sessionId !== said.sessionId) {
      if (!this.board(groupId).join()) return false;
      own = { sessionId: said.sessionId, seq: 0, mic: false, camera: false, screen: false };
      this.own.set(groupId, own);
    }
    this.toAll(session, this.message(said, own));
    this.changed(session);
    return true;
  }

  /** A signal for one member in the call: on the edge to it alone, its SDP and candidates checked first. False when it did not go. */
  signal(session: GroupSession, said: GroupP2PCallSignal): boolean {
    const own = this.own.get(session.id);
    if (session.status !== "active" || !own || own.sessionId !== said.fromSessionId || said.to === session.myKey || !rosterHas(session.roster, said.to)) return false;
    const relayOnly = this.host.relayOnly?.() === true;
    const checked = cleaned(said, relayOnly);
    if (!checked) return false;
    const linkId = this.host.edges(session.id).get(said.to);
    if (!linkId || !this.host.linkReady(linkId)) return false;
    own.seq = this.nextSeq(own);
    return this.send(session, linkId, { kind: "signal", ...checked, seq: own.seq });
  }

  /** A `group-call-p2p` frame on the edge pinned to `from`: taken only from a member, and only when it opens. */
  heard(session: GroupSession, from: string, raw: unknown): void {
    const groupId = session.id;
    const epoch = groupCallP2PEpoch(raw, groupId);
    if (epoch === null || session.status !== "active" || from === session.myKey || !rosterHas(session.roster, from)) return;
    const secret = session.state.secrets[epoch];
    const message = secret ? openGroupCallP2P(raw as GroupCallP2PFrame, secret, from) : null;
    if (!message) return;
    const board = this.board(groupId);
    const known = board.participants().find(p => p.member === from)?.sessionId;
    if (board.receive(from, message) !== "ok") return;
    const own = this.own.get(groupId);
    if (message.kind === "presence") {
      // Someone new came in while this side is in the call: it hears who is here at once, not at the next heartbeat.
      if (own && message.action === "join" && known !== message.sessionId) {
        const linkId = this.host.edges(groupId).get(from);
        if (linkId && this.host.linkReady(linkId)) this.send(session, linkId, this.message({ action: "heartbeat", ...own }, own));
      }
    } else if (own && message.to === session.myKey && (message.toSessionId === undefined || message.toSessionId === own.sessionId)) {
      // The other side's SDP goes into this device's peer connection: checked as it came, whatever its app checked.
      const checked = cleaned(message, false);
      if (checked) this.host.groupCallSignal?.(groupId, { from, fromSessionId: checked.fromSessionId, ...(checked.toSessionId !== undefined && { toSessionId: checked.toSessionId }),
        signalType: checked.signalType, ...(checked.sdp !== undefined && { sdp: checked.sdp }), ...(checked.candidates && { candidates: checked.candidates }) });
    }
    this.changed(session);
  }

  /** Who is in the group's call now, for its view; undefined while nobody is. */
  view(session: GroupSession): GroupP2PCallView | undefined {
    if (session.status !== "active") return undefined;
    const board = this.boards.get(session.id);
    const others = board?.participants() ?? [];
    const mine = this.own.has(session.id);
    if (!others.length && !mine) return undefined;
    return {
      occupants: others.map(p => ({ key: p.member, sessionId: p.sessionId, mic: p.mic, camera: p.camera, screen: p.screen, ...(p.screen && p.screenSound && { screenSound: true }) })),
      full: others.length + (mine ? 1 : 0) >= MAX_P2P_GROUP_CALL_PEERS,
    };
  }

  /** Members the chain took out: out of the call at once, and nothing of them kept (WISP 603 § The call). */
  removed(session: GroupSession, gone: readonly string[]): void {
    const board = this.boards.get(session.id);
    if (!board || !gone.length) return;
    for (const key of gone) board.removeMember(key);
    this.changed(session);
  }

  /** Takes out whoever went quiet for 30 s, and builds those groups' views again. */
  tick(): void {
    for (const [groupId, board] of this.boards) if (board.expire()) { this.shown.delete(groupId); this.host.emit(undefined, groupId); }
  }

  /** The group is gone from this device, or this side from the group: nothing of its call stands. */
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
  private nextSeq(own: Own): number { return Math.max(own.seq + 1, this.now()); }

  /** A presence, its `seq` taken and what it says kept for the heartbeat a newcomer gets. */
  private message(said: GroupP2PCallPresence, own: Own | undefined): P2PCallPresence {
    const seq = own ? (own.seq = this.nextSeq(own)) : this.now();
    if (own && said.action !== "leave") Object.assign(own, { mic: said.mic, camera: said.camera, screen: said.screen, screenSound: said.screen && said.screenSound === true });
    return { kind: "presence", action: said.action, sessionId: said.sessionId, seq, mic: said.mic, camera: said.camera, screen: said.screen, ...(said.screen && said.screenSound && { screenSound: true }) };
  }

  /** Sealed under the newest epoch on every open edge to a member: a later epoch's members open it, a removed one does not. */
  private toAll(session: GroupSession, message: GroupCallP2PMessage): void {
    for (const [key, linkId] of this.host.edges(session.id)) {
      if (key === session.myKey || !rosterHas(session.roster, key) || !this.host.linkReady(linkId)) continue;
      this.send(session, linkId, message);
    }
  }

  private send(session: GroupSession, linkId: string, message: GroupCallP2PMessage): boolean {
    const secret = session.state.secrets[session.epoch];
    if (!secret) return false;
    try {
      this.host.sendOnLink(linkId, sealGroupCallP2P(session.id, session.epoch, secret, session.myKey, message));
      return true;
    } catch {
      // Down, or sealed past the frame's bound: a call's frame is never caught up, the next heartbeat or restart says it again.
      return false;
    }
  }

  /** Builds the group's view again only when what the call shows changed. */
  private changed(session: GroupSession): void {
    const shown = JSON.stringify(this.view(session) ?? null);
    if (this.shown.get(session.id) === shown) return;
    this.shown.set(session.id, shown);
    this.host.emit(undefined, session.id);
  }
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
  if (signalType === "bye") return base;
  if (signalType !== "offer" && signalType !== "answer" && signalType !== "restart") return null;
  // `restart` is the offerer's ICE restart offer, with its SDP: an answerer's ask for one without is not on the wire.
  const sdp = typeof signal.sdp === "string" ? sanitizeGroupCallSdp(signal.sdp, { relayOnly })?.sdp : undefined;
  return sdp ? { ...base, sdp } : null;
}
