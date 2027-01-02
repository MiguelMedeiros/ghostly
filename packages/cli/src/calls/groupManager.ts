import { randomBytes } from "node:crypto";
import { isP2PCallOfferer, P2P_CALL_HEARTBEAT_MS } from "@ghostly/core";
import type { EngineState, GroupP2PCallPresence, GroupP2PCallSignal, GroupP2PCallSignalIn, GroupView, Settings } from "@ghostly/browser/shared/types";
import { findGroup } from "../apiKit";
import { CliError } from "../errors";
import { AudioSocket, audioSocketPath } from "./audioSocket";
import { GroupCallMedia, type GroupMediaOptions } from "./groupMedia";
import { loadCallStack, type CallStack, type MediaState } from "./media";
import { bytesToMs, DEFAULT_RATE, FRAME_MS, frameBytes, isCallRate, PlaybackQueue, type CallRate } from "./pcm";

/**
 * A group's call without a call node on the headless Ghostly (WISP 603; WISP 1100 § Calls): this side says it is in
 * the call (a presence every 10 s, through the engine), holds one connection per member in it (`./groupMedia.ts`:
 * the member whose key sorts first offers), and hands the call to an outside program over one Unix socket, as a 1:1
 * call's: what it reads there is every member's audio mixed, what it writes goes to every member. Audio only.
 *
 * Nothing rings in a group's call: a member comes in (`group.call.joined`) and whoever wants to joins (`call join`).
 */

export interface GroupCallEngine {
  getState(): EngineState;
  getSettings(): Settings;
  sendGroupP2PCallPresence(params: { groupId: string; presence: GroupP2PCallPresence }): boolean | Promise<boolean>;
  sendGroupP2PCallSignal(params: { groupId: string; signal: GroupP2PCallSignal }): boolean | Promise<boolean>;
}

export interface GroupCallHost {
  engine: GroupCallEngine;
  emit(type: string, id: string, fields: Record<string, unknown>): void;
  profileDir: string;
  socketDir?: string;
  /** Whether this host joins calls: a daemon does; a one-shot command leaves, so it joins none and reports none. */
  answers?: boolean;
  stack?: () => Promise<CallStack | string>;
  /** The media of one member's connection (tests give their own). */
  media?: { offer(stack: CallStack, options: GroupMediaOptions): Promise<GroupCallMedia>; answer(stack: CallStack, sdp: string, options: GroupMediaOptions): Promise<GroupCallMedia> };
  /** RESEND_MS and REOPEN_MS (tests shorten them). */
  resendMs?: number;
  reopenMs?: number;
}

/** How long an offer waits for its answer before it goes again (the apps' `RESEND_MS`), at most `MAX_RESENDS` times. */
export const RESEND_MS = 5_000;
export const MAX_RESENDS = 4;
/** How long after a member's connection failed this side makes it again, or asks its offerer to. */
export const REOPEN_MS = 2_000;
/** A member's frames kept for the mix while another member's are late: past it, what is there is mixed without them. */
export const MIX_HOLD_FRAMES = 5;
/**
 * What the program wrote while no member was connected yet is kept this long at most, and goes to the first member that
 * connects: a program that greets as soon as it has joined is heard from its first word, not from wherever it is when
 * the connection comes up a second later.
 */
export const EARLY_AUDIO_MS = 10_000;
/** A member counts in the mix while its last frame is this recent. */
export const MIX_ACTIVE_MS = 200;

const CALLS_NEED_DAEMON = "A group's call needs the daemon: ghostly daemon start";
/** A group call's id: `g` and 12 hex digits (a 1:1 call's is the 12 digits alone). */
export const GROUP_CALL_ID = /^g[0-9a-f]{12}$/;

interface Peer {
  key: string;
  sessionId: string;
  offerer: boolean;
  queue: PlaybackQueue;
  media: GroupCallMedia | null;
  state: "connecting" | "connected";
  frames: Buffer[];
  heardAt: number;
  resends: number;
  /** The offer this side answered, by its ICE credentials (the apps' `offerId`): the same offer again gets the same answer. */
  offerId: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

interface Session {
  id: string;
  group: string;
  sessionId: string;
  rate: CallRate;
  socket: AudioSocket;
  peers: Map<string, Peer>;
  beat: ReturnType<typeof setInterval>;
  startedAt: number;
  framesIn: number;
  /** The program's audio from before any member was connected (`EARLY_AUDIO_MS`). */
  early: Buffer[];
  earlyBytes: number;
  writing: boolean;
  ended: boolean;
}

/** What names an offer: its ICE credentials (a restart has new ones), so one sent again is still the same; else the whole SDP. */
export function offerId(sdp: string): string {
  const ufrags = [...sdp.matchAll(/a=ice-ufrag:(\S+)/g)].map((m) => m[1]);
  return ufrags.length ? ufrags.join(" ") : sdp;
}

/** Sums 20 ms frames of s16le audio, clipped. */
export function mixFrames(frames: readonly Buffer[], bytes: number): Buffer {
  if (frames.length === 1 && frames[0].length === bytes) return frames[0];
  const out = Buffer.alloc(bytes);
  for (let i = 0; i + 1 < bytes; i += 2) {
    let sum = 0;
    for (const frame of frames) if (i + 1 < frame.length) sum += frame.readInt16LE(i);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, sum)), i);
  }
  return out;
}

export class GroupCallManager {
  private readonly sessions = new Map<string, Session>();
  /** Who was in each group's call at the last state, by member key: its session. */
  private readonly seen = new Map<string, Map<string, string>>();
  private readonly joining = new Set<string>();
  private stopping = false;

  constructor(private readonly host: GroupCallHost) {}

  private get media() { return this.host.media ?? GroupCallMedia; }

  private async stack(): Promise<CallStack> {
    if (this.host.answers === false) throw new CliError("unavailable", CALLS_NEED_DAEMON);
    const stack = await (this.host.stack ?? loadCallStack)();
    if (typeof stack === "string") throw new CliError("unavailable", stack);
    return stack;
  }

  private group(ref: string): GroupView {
    return findGroup(this.host.engine.getState().groups, ref);
  }

  /** This side comes into a group's call: the result names the call's audio socket. */
  async join(ref: string, options: { rate?: unknown }): Promise<Record<string, unknown>> {
    if (this.stopping) throw new CliError("unavailable", "The daemon is stopping");
    const rate = options.rate === undefined || options.rate === null ? DEFAULT_RATE : options.rate;
    if (!isCallRate(rate)) throw new CliError("bad_request", "rate must be 48000, 24000, 16000, 12000 or 8000");
    const group = this.group(ref);
    if (group.status !== "active") throw new CliError("bad_request", "This profile is not in that group now");
    if (group.call) throw new CliError("bad_request", "That group's calls go through a call node, which the CLI does not join");
    if (this.sessions.has(group.id) || this.joining.has(group.id)) throw new CliError("busy", "Already in that group's call", { call: this.sessions.get(group.id)?.id });
    if (group.p2pCall?.here) throw new CliError("busy", "Another program of this profile is in that group's call");
    if (group.p2pCall?.full) throw new CliError("busy", "That group's call is full");
    this.joining.add(group.id);
    try {
      await this.stack();
      const id = `g${randomBytes(6).toString("hex")}`;
      const session = { id, group: group.id, sessionId: randomBytes(12).toString("base64url"), rate, peers: new Map(), startedAt: Date.now(), framesIn: 0, early: [], earlyBytes: 0, writing: false, ended: false } as unknown as Session;
      session.socket = await AudioSocket.open(audioSocketPath(this.host.profileDir, id, this.host.socketDir), rate, {
        onAudio: (chunk) => {
          const connected = [...session.peers.values()].filter((peer) => peer.state === "connected");
          for (const peer of connected) peer.queue.push(chunk);
          if (connected.length || session.earlyBytes + chunk.length > (rate * 2 * EARLY_AUDIO_MS) / 1000) return;
          session.early.push(chunk);
          session.earlyBytes += chunk.length;
        },
        onClient: (connected) => {
          session.writing = connected;
          if (!connected) return;
          // Another program takes the socket: the last one's audio that nobody heard is not said in its voice.
          session.early = [];
          session.earlyBytes = 0;
          for (const peer of session.peers.values()) peer.queue.newWriter();
        },
      }, { shared: !!this.host.socketDir });
      if (!(await this.say(session, "join"))) {
        await session.socket.close();
        throw new CliError("busy", "The group's call did not take this side: it is full, or the group cannot carry a call now");
      }
      session.beat = setInterval(() => { void this.say(session, "heartbeat"); }, P2P_CALL_HEARTBEAT_MS);
      session.beat.unref?.();
      this.sessions.set(group.id, session);
      this.host.emit("group.call.connected", `group.call.connected:${id}`, { call: id, group: group.id, audio: this.audioInfo(session) });
      this.reconcile(session);
      return this.view(session);
    } finally {
      this.joining.delete(group.id);
    }
  }

  private async say(session: Session, action: GroupP2PCallPresence["action"]): Promise<boolean> {
    try {
      return !!(await this.host.engine.sendGroupP2PCallPresence({ groupId: session.group, presence: { action, sessionId: session.sessionId, mic: true, camera: false, screen: false } }));
    } catch {
      return false;
    }
  }

  private signal(session: Session, peer: Pick<Peer, "key" | "sessionId">, signalType: GroupP2PCallSignal["signalType"], sdp?: string): void {
    const signal: GroupP2PCallSignal = { to: peer.key, fromSessionId: session.sessionId, toSessionId: peer.sessionId, signalType, ...(sdp !== undefined ? { sdp } : {}) };
    void Promise.resolve().then(() => this.host.engine.sendGroupP2PCallSignal({ groupId: session.group, signal })).catch(() => false);
  }

  /** The engine's state changed: who came into or left each group's call, and this side's connections follow. */
  onState(state: EngineState): void {
    if (this.host.answers === false) return;
    const groups = new Map(state.groups.map((group) => [group.id, group]));
    for (const group of state.groups) {
      const now = new Map((group.status === "active" ? group.p2pCall?.occupants ?? [] : []).map((o) => [o.key, o]));
      const before = this.seen.get(group.id) ?? new Map<string, string>();
      for (const [key, occupant] of now) {
        if (before.get(key) === occupant.sessionId) continue;
        const name = group.members.find((m) => m.key === key)?.nick;
        this.host.emit("group.call.joined", `group.call.joined:${group.id}:${key}:${occupant.sessionId}`, { group: group.id, member: key, ...(name ? { name } : {}), session: occupant.sessionId, members: now.size });
      }
      for (const [key, sessionId] of before) {
        if (!now.has(key)) this.host.emit("group.call.left", `group.call.left:${group.id}:${key}:${sessionId}`, { group: group.id, member: key, session: sessionId, members: now.size });
      }
      if (now.size) this.seen.set(group.id, new Map([...now].map(([key, o]) => [key, o.sessionId])));
      else this.seen.delete(group.id);
    }
    for (const session of [...this.sessions.values()]) {
      const group = groups.get(session.group);
      if (!group || group.status !== "active") void this.end(session, "stopped");
      else this.reconcile(session);
    }
  }

  /** Connects to whoever is in the call, and closes the connection of whoever left it or came back as a new session. */
  private reconcile(session: Session): void {
    if (session.ended) return;
    // The engine's state now, not the one that was told: a member's offer can come before the state that shows it in the call.
    const group = this.host.engine.getState().groups.find((g) => g.id === session.group);
    if (!group?.myKey) return;
    const wanted = group.p2pCall?.occupants ?? [];
    for (const peer of [...session.peers.values()]) {
      if (!wanted.some((o) => o.key === peer.key && o.sessionId === peer.sessionId)) this.drop(session, peer);
    }
    for (const occupant of wanted) {
      if (session.peers.has(occupant.key) || !isP2PCallOfferer(group.myKey, occupant.key)) continue;
      void this.open(session, { key: occupant.key, sessionId: occupant.sessionId }, null);
    }
  }

  /** A signal for this side's session in a group's call (already checked by the engine). */
  onSignal(groupId: string, signal: GroupP2PCallSignalIn): void {
    const session = this.sessions.get(groupId);
    if (!session || session.ended || (signal.toSessionId && signal.toSessionId !== session.sessionId)) return;
    const me = this.host.engine.getState().groups.find((g) => g.id === groupId)?.myKey;
    if (!me || signal.from === me) return;
    let peer = session.peers.get(signal.from);
    if (signal.signalType === "bye") {
      if (peer?.sessionId === signal.fromSessionId) this.drop(session, peer);
      return;
    }
    const offers = isP2PCallOfferer(me, signal.from);
    if (peer && peer.sessionId !== signal.fromSessionId) {
      // Another session of theirs (a rejoin): only its offer replaces the connection.
      if (offers || signal.signalType !== "offer") return;
      this.drop(session, peer);
      peer = undefined;
    }
    if (signal.signalType === "candidates") {
      peer?.media?.addCandidates(signal.candidates ?? []);
      return;
    }
    if (offers) {
      if (!peer) return;
      if (signal.signalType === "answer" && signal.sdp && peer.media && !peer.media.answered) {
        try { peer.media.applyAnswer(signal.sdp); } catch { this.retry(session, peer); }
      } else if (signal.signalType === "restart" && !signal.sdp) {
        // The answerer lost the connection and asks for a new one.
        this.drop(session, peer, false);
        void this.open(session, { key: signal.from, sessionId: signal.fromSessionId }, null);
      }
      return;
    }
    // Their offer, or their restart of a connection this side closed: a new connection answers it.
    if (!signal.sdp || (signal.signalType !== "offer" && signal.signalType !== "restart")) return;
    if (peer && peer.offerId === offerId(signal.sdp)) {
      // The same offer again (its answer was lost, or is still on its way): the same answer, on the same connection.
      if (peer.media) this.signal(session, peer, "answer", peer.media.sdp);
      return;
    }
    if (peer) this.drop(session, peer, false);
    void this.open(session, { key: signal.from, sessionId: signal.fromSessionId }, signal.sdp);
  }

  /** A connection to a member: this side's offer (`offerSdp` null), or the answer to theirs. */
  private async open(session: Session, to: { key: string; sessionId: string }, offerSdp: string | null): Promise<void> {
    const peer: Peer = { key: to.key, sessionId: to.sessionId, offerer: offerSdp === null, queue: new PlaybackQueue(session.rate), media: null, state: "connecting", frames: [], heardAt: 0, resends: 0, offerId: offerSdp === null ? null : offerId(offerSdp), timer: null, closed: false };
    session.peers.set(peer.key, peer);
    const options: GroupMediaOptions = {
      rate: session.rate, queue: peer.queue, iceServers: this.host.engine.getSettings().iceServers,
      onFrame: (frame) => this.heard(session, peer, frame),
      onState: (state) => this.peerState(session, peer, state),
    };
    try {
      const stack = await this.stack();
      const media = offerSdp === null ? await this.media.offer(stack, options) : await this.media.answer(stack, offerSdp, options);
      if (peer.closed || session.ended) { media.close(); return; }
      peer.media = media;
      this.signal(session, peer, offerSdp === null ? "offer" : "answer", media.sdp);
      if (peer.offerer) this.resend(session, peer);
    } catch {
      if (!peer.closed) this.retry(session, peer);
    }
  }

  /** An offer with no answer goes again, a few times: its frame is live, never stored, and one can be lost. */
  private resend(session: Session, peer: Peer): void {
    peer.timer = setTimeout(() => {
      peer.timer = null;
      if (peer.closed || session.ended || !peer.media || peer.media.answered) return;
      if (++peer.resends > MAX_RESENDS) { this.retry(session, peer); return; }
      this.signal(session, peer, "offer", peer.media.sdp);
      this.resend(session, peer);
    }, this.host.resendMs ?? RESEND_MS);
    peer.timer.unref?.();
  }

  private peerState(session: Session, peer: Peer, state: MediaState): void {
    if (peer.closed || session.ended) return;
    if (state === "connected") {
      if (peer.state === "connected") return;
      peer.state = "connected";
      if (session.writing) peer.queue.newWriter();
      // What the program said before anyone could hear it goes to the first member connected.
      if (session.early.length) peer.queue.push(Buffer.concat(session.early));
      session.early = [];
      session.earlyBytes = 0;
      this.host.emit("group.call.member.connected", `group.call.member.connected:${session.id}:${peer.key}:${peer.sessionId}`, { call: session.id, group: session.group, member: peer.key });
      return;
    }
    this.retry(session, peer);
  }

  /** A connection that failed: its offerer makes it again after a moment; its answerer asks the offerer to. */
  private retry(session: Session, peer: Peer): void {
    const { key, sessionId, offerer } = peer;
    this.drop(session, peer, false);
    const timer = setTimeout(() => {
      if (session.ended || session.peers.has(key)) return;
      const group = this.host.engine.getState().groups.find((g) => g.id === session.group);
      if (!group?.p2pCall?.occupants.some((o) => o.key === key && o.sessionId === sessionId)) return;
      if (offerer) void this.open(session, { key, sessionId }, null);
      else this.signal(session, { key, sessionId }, "restart");
    }, this.host.reopenMs ?? REOPEN_MS);
    timer.unref?.();
  }

  private drop(session: Session, peer: Peer, bye = true): void {
    if (peer.closed) return;
    peer.closed = true;
    if (peer.timer) clearTimeout(peer.timer);
    if (session.peers.get(peer.key) === peer) session.peers.delete(peer.key);
    peer.media?.close();
    peer.media = null;
    if (bye && !session.ended) this.signal(session, peer, "bye");
    // What its frames held back in the mix goes on without it.
    this.mix(session);
  }

  /** A 20 ms frame of one member's audio: mixed with the others' and handed to the program. */
  private heard(session: Session, peer: Peer, frame: Buffer): void {
    if (peer.closed || session.ended) return;
    peer.heardAt = Date.now();
    peer.frames.push(frame);
    this.mix(session);
  }

  /**
   * Writes the frames every member that is speaking to this side has one of, mixed. A member whose frames stopped
   * (`MIX_ACTIVE_MS`) is not waited for, and none is held past `MIX_HOLD_FRAMES`: a late member is mixed in late.
   */
  private mix(session: Session): void {
    const bytes = frameBytes(session.rate);
    for (;;) {
      const now = Date.now();
      const holding = [...session.peers.values()].filter((p) => p.frames.length > 0);
      if (!holding.length) return;
      const awaited = [...session.peers.values()].some((p) => !p.frames.length && p.state === "connected" && now - p.heardAt < MIX_ACTIVE_MS);
      if (awaited && !holding.some((p) => p.frames.length > MIX_HOLD_FRAMES)) return;
      session.socket.write(mixFrames(holding.map((p) => p.frames.shift()!), bytes));
      session.framesIn++;
    }
  }

  /** This side leaves a group's call. */
  async leave(ref: string | undefined): Promise<Record<string, unknown>> {
    const session = this.find(ref);
    await this.end(session, "hangup");
    return { call: session.id, group: session.group, ended: true };
  }

  private async end(session: Session, reason: "hangup" | "stopped"): Promise<void> {
    if (session.ended) return;
    for (const peer of [...session.peers.values()]) this.drop(session, peer);
    session.ended = true;
    clearInterval(session.beat);
    if (this.sessions.get(session.group) === session) this.sessions.delete(session.group);
    await this.say(session, "leave");
    const closing = session.socket.close();
    this.host.emit("group.call.ended", `group.call.ended:${session.id}`, { call: session.id, group: session.group, reason, duration: Date.now() - session.startedAt });
    if (this.stopping) await closing;
  }

  /** Drops the audio queued for every member and not played yet (barge-in). */
  flush(ref: string | undefined): Record<string, unknown> {
    const session = this.find(ref);
    let flushedMs = bytesToMs(session.rate, session.earlyBytes);
    session.early = [];
    session.earlyBytes = 0;
    for (const peer of session.peers.values()) flushedMs = Math.max(flushedMs, peer.queue.flush());
    return { call: session.id, flushedMs };
  }

  get(ref: string | undefined): Record<string, unknown> { return this.view(this.find(ref)); }

  list(): Record<string, unknown>[] { return [...this.sessions.values()].map((session) => this.view(session)); }

  get count(): number { return this.sessions.size; }

  /** Whether `ref` names a group's call this side is in: its id, or its group (`group:<id>`, an id or a name). */
  has(ref: string): boolean {
    if ([...this.sessions.values()].some((s) => s.id === ref)) return true;
    if (!this.sessions.size || GROUP_CALL_ID.test(ref)) return false;
    try { return this.sessions.has(this.group(ref).id); } catch { return false; }
  }

  private find(ref: string | undefined): Session {
    const all = [...this.sessions.values()];
    if (!ref) {
      if (all.length === 1) return all[0];
      if (!all.length) throw new CliError("not_found", "Not in a group's call");
      throw new CliError("bad_request", "In more than one group's call: name one (its id or its group)", { calls: all.map((s) => s.id) });
    }
    const byId = all.find((s) => s.id === ref);
    if (byId) return byId;
    if (GROUP_CALL_ID.test(ref)) throw new CliError("not_found", `No call ${ref}: it ended or never existed (ghostly call list)`);
    const session = this.sessions.get(this.group(ref).id);
    if (!session) throw new CliError("not_found", `Not in the call of group ${ref}`);
    return session;
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.sessions.values()].map((session) => this.end(session, "stopped").catch(() => {})));
  }

  private audioInfo(session: Session): Record<string, unknown> {
    return { socket: session.socket.path, token: session.socket.token, rate: session.rate, channels: 1, format: "s16le", frameMs: FRAME_MS };
  }

  private view(session: Session): Record<string, unknown> {
    const peers = [...session.peers.values()];
    return {
      call: session.id, group: session.group, state: "connected", startedAt: session.startedAt,
      members: peers.map((peer) => ({ member: peer.key, state: peer.state, ice: peer.media?.ice ?? null })),
      audio: this.audioInfo(session),
      stats: { framesIn: session.framesIn, queuedMs: Math.max(0, ...peers.map((peer) => peer.queue.queuedMs)), programConnected: session.socket.connected },
    };
  }
}
