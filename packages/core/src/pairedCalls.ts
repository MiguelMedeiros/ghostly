import { CALL_SIGNAL_MAX_AGE_MS, answersOffer, heardCallSignal, parseCallSignal } from "./callSignal";

/**
 * Call signaling on a paired session (`calls/1`, WISP 601): the same compact signals a compatibility chat
 * keeps in its `_call` record, carried as one frame each on the authenticated session instead:
 *
 *     {"t":"paired-call","s":"<signal>"}
 *
 * The media is not on this session: it runs on a WebRTC connection of its own, whose DTLS fingerprint the
 * offer and answer carry, so whatever carries the chat (WebRTC, Iroh, HyperDHT) the media is bound to the
 * contact this session authenticated. Nothing about a call is ever published on the DHT.
 */
export const PAIRED_CALL_FRAME = "paired-call";

/** A compact offer with the eight candidates `parseCallSignal` accepts stays well under this. */
export const MAX_PAIRED_CALL_SIGNAL = 8192;

/**
 * A receiver takes at most this many `paired-call` frames from a contact per `CALL_RATE_WINDOW_MS`, counted before they
 * are read; the rest are dropped. A person's busiest minute is under half of it, 68 frames: three calls placed, each
 * started over 4 times on a newer offer (`MAX_RESTARTS`) and hung up; two calls whose path was lost twice, restarted
 * every 8 s for 30 s each time (`ICE_RESTART_RETRY_MS`, `RECONNECT_TIMEOUT_MS`); the camera and the screen turned on
 * and off five times each; and the latest signal said again on ten new sessions. Only an app that loops its signals
 * reaches it.
 */
export const CALL_RECEIVE_LIMIT = 150;
export const CALL_RATE_WINDOW_MS = 60_000;

export interface PairedCallFrame { t: typeof PAIRED_CALL_FRAME; s: string }

/**
 * The signal a `paired-call` frame carries, or null when it is not a well-formed one. It came on a live session, now:
 * that is when it was heard (`heardCallSignal`), whatever time its sender's clock gave it.
 */
export function parsePairedCallFrame(frame: Record<string, unknown>, now = Date.now()): string | null {
  const signal = frame.s;
  if (typeof signal !== "string" || signal.length > MAX_PAIRED_CALL_SIGNAL) return null;
  const heard = heardCallSignal(signal, now);
  return parseCallSignal(heard, now) ? heard : null;
}

function signalKind(signal: string): unknown {
  try { return (JSON.parse(signal) as { t?: unknown }).t; } catch { return undefined; }
}

/**
 * This side's latest call signal. What could not go (the session dropped between two frames) goes on the
 * next session while it is still fresh, as the `_call` record of a compatibility chat is read on the next
 * poll; clearing it (after a hang-up, or a call that never started) means there is nothing left to say.
 */
export class PairedCalls {
  /** `answered`: the contact answered this offer, so a new session (another of its devices) is not offered it again. */
  private latest: { signal: string; at: number; answered?: true } | null = null;
  /** When this side last said anything about a call, a clear included. */
  private saidAt = 0;
  /** Monotonic order of local (`ownOrder`) and remote (`peer.order`) events, independent of wall-clock steps. */
  private order = 0;
  private ownOrder = 0;
  /** The contact's latest signal on a session: its kind, when it came, the time its sender gave it, and its order. */
  private peer: { kind: unknown; at: number; ts: number; order: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  private clampClock(now: number): void {
    if (this.saidAt > now) this.saidAt = now;
    if (this.latest && this.latest.at > now) this.latest.at = now;
    if (this.peer && this.peer.at > now) this.peer.at = now;
  }

  /** A new signal to send (null clears it). Returns the frame to send now, if any. */
  set(signal: string | null): PairedCallFrame | null {
    this.saidAt = this.now();
    this.ownOrder = ++this.order;
    if (signal === null) { this.latest = null; return null; }
    if (signal.length > MAX_PAIRED_CALL_SIGNAL) throw new Error("Call signal too large");
    this.latest = { signal, at: this.saidAt };
    return { t: PAIRED_CALL_FRAME, s: signal };
  }

  /**
   * A signal the contact sent (one `parsePairedCallFrame` took). False when it is not newer than the last one heard
   * from the contact on this chat: the contact's app sends its latest signal again on each new session while it is
   * fresh (`pending`), and one already heard is not news. Handed on again, an answer to an earlier call that names no
   * offer (an app up to 1.0.2) was taken for the call placed since, whose connection it does not fit.
   */
  heard(signal: string): boolean {
    let ts = NaN;
    try { ts = Number((JSON.parse(signal) as { ts?: unknown }).ts); } catch { /* not a signal the parser took */ }
    if (!Number.isFinite(ts) || (this.peer && ts <= this.peer.ts)) return false;
    this.peer = { kind: signalKind(signal), at: this.now(), ts, order: ++this.order };
    const said = this.said();
    if (this.latest && this.peer.kind === "a" && said.t === "o" && typeof said.ts === "number") {
      const answer = parseCallSignal(signal, this.now());
      if (answer && answersOffer(answer, said.ts)) this.latest.answered = true;
    }
    return true;
  }

  /**
   * Whether a call is on, as the latest signal of either side says: an answer or a picture change, or an offer still
   * fresh enough to ring. A hang-up, a clear, or an offer nobody answered in time ends it. Read by kind, as `hangUp` is:
   * the media runs on a connection of its own, so an hour-long call shows nothing else on the session.
   */
  get on(): boolean {
    const now = this.now();
    this.clampClock(now);
    const own = { kind: this.latest ? signalKind(this.latest.signal) : "h", at: this.saidAt };
    const last = this.peer && this.peer.order > this.ownOrder ? this.peer : own;
    // A restart offer (`r`) is only sent on a call that is on.
    if (last.kind === "a" || last.kind === "v" || last.kind === "r") return true;
    return last.kind === "o" && now - last.at <= CALL_SIGNAL_MAX_AGE_MS;
  }

  private peerHungUp(): boolean {
    return !!this.peer && this.peer.order > this.ownOrder && this.peer.kind === "h";
  }

  /**
   * This app is going away: a call it placed or answered is hung up, as its person would (its latest signal an
   * offer, an answer, or a picture change, which only a call on sends). `declineRinging` (the app quits: the Desktop app
   * or a CLI daemon) also declines the contact's call still ringing here, so the caller stops ringing for nobody; a web
   * page that goes (a reload looks the same as a close) leaves it ringing, so the reopened page rings again. Returns
   * the hang-up to send before the goodbye, or null when no call is on. Our own call is read by its kind, not its age:
   * a call outlasts its offer's freshness.
   */
  hangUp(options: { declineRinging?: boolean } = {}): PairedCallFrame | null {
    const now = this.now();
    this.clampClock(now);
    const said = this.said();
    const ours = !this.peerHungUp() && (said.t === "o" || said.t === "a" || said.t === "v" || said.t === "r");
    const peer = this.peer;
    const ringing = options.declineRinging === true && peer?.kind === "o" && peer.order > this.ownOrder && now - peer.at <= CALL_SIGNAL_MAX_AGE_MS ? peer : null;
    if (!ours && !ringing) return null;
    const ts = Math.max(now, typeof said.ts === "number" ? said.ts + 1 : 0, ringing ? ringing.ts + 1 : 0);
    return this.set(JSON.stringify({ t: "h", ts }));
  }

  /**
   * The hang-up of a call this side placed or answered, for the transport to send should the app go without a word
   * (`FrameChannel.parting`: a logout ends the Desktop's page with the app), or null when no call of ours is on. Nothing
   * is said or changed here. Its time is just after this side's latest signal, so it stays the same until that changes;
   * a hang-up the page itself says on its way out too (`hangUp`) is no older, and finds the call over already.
   */
  parting(): PairedCallFrame | null {
    const said = this.said();
    const ours = !this.peerHungUp() && (said.t === "o" || said.t === "a" || said.t === "v" || said.t === "r");
    if (!ours || typeof said.ts !== "number") return null;
    return { t: PAIRED_CALL_FRAME, s: JSON.stringify({ t: "h", ts: said.ts + 1 }) };
  }

  private said(): { t?: unknown; ts?: unknown } {
    if (this.latest) try { return JSON.parse(this.latest.signal); } catch { /* no signal of ours */ }
    return {};
  }

  /**
   * On a new session that carries calls: the latest signal again, if it is still fresh enough to act on. Not an offer
   * the contact answered: the answer proves it arrived, and the session may be another device of the contact's that
   * took the profile over, which would ring for a call already on.
   */
  pending(): PairedCallFrame | null {
    if (!this.latest || this.latest.answered) return null;
    const now = this.now();
    this.clampClock(now);
    if (now - this.latest.at > CALL_SIGNAL_MAX_AGE_MS) return null;
    return { t: PAIRED_CALL_FRAME, s: this.latest.signal };
  }
}
