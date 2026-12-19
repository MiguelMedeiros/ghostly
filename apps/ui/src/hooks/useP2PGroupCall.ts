import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callRtcConfig, isP2PCallOfferer, MAX_P2P_CALL_CANDIDATES } from "@ghostly/core";
import { captureScreen, screenShareErrorMessage } from "@ghostly/react";
import { preferredDevice } from "../lib/mediaDevices";
import type { GroupCallParticipant, GroupCallState } from "../components/GroupCallView";
import { useIsLocked } from "../contexts/LockScreenContext";
import { NO_RELAY, type GroupCall, type GroupCallError, type GroupCallStatus } from "./useGroupCall";
import { usePageShown } from "./usePageShown";
import { analysed, SPEAKING } from "./useVoiceRing";

/*
 * A group call with no call node: every two people in it have their own RTCPeerConnection (a full mesh), the media
 * sealed end to end by WebRTC's own DTLS-SRTP. Who is in the call, and the offers and answers between them, go
 * through the group itself (the port below); this hook gives the call window the same `GroupCall` as `useGroupCall`.
 */

/** Someone else in the call, as their last presence said. */
export interface P2PGroupCallPeer {
  key: string;
  name: string;
  sessionId: string;
  mic: boolean;
  camera: boolean;
  screen: boolean;
  screenSound?: boolean;
}

/** What this device says of itself to the group: it came in, it is still here (with what it sends), or it left. */
export interface P2PGroupCallPresence {
  action: "join" | "heartbeat" | "leave";
  sessionId: string;
  mic: boolean;
  camera: boolean;
  screen: boolean;
  screenSound?: boolean;
}

/** A WebRTC signal for one person in the call. `restart` with an SDP is an ICE restart offer; without, a request for one. */
export interface P2PGroupCallSignal {
  to: string;
  fromSessionId: string;
  toSessionId?: string;
  signalType: "offer" | "answer" | "restart" | "candidates" | "bye";
  sdp?: string;
  candidates?: string[];
}

/** A signal that came for this device, with its sender's key. */
export type P2PGroupCallInboundSignal = Omit<P2PGroupCallSignal, "to"> & { from: string };

/** How the call reaches the group: the engine's (sealed group frames), or a test's. */
export interface P2PGroupCallPort {
  myKey: string;
  myName: string;
  peers: ReadonlyArray<P2PGroupCallPeer>;
  sendPresence(state: P2PGroupCallPresence): void;
  /** False, or a promise of false (or one that fails): the signal did not go, and the hook sends it again later. */
  sendSignal(msg: P2PGroupCallSignal): void | boolean | Promise<boolean | void>;
  /**
   * Hands every signal for this device to `handler`; what it returns stops that. The hook gives a signal's SDP to
   * `setRemoteDescription` as it is: the port checks and cleans it first (the group call SDP sanitizer).
   */
  subscribeSignals(handler: (msg: P2PGroupCallInboundSignal) => void): () => void;
  iceServers?: RTCIceServer[];
  /** "Hide my IP from contacts": through TURN alone (`iceTransportPolicy: "relay"`), and no call without a TURN server. */
  relayOnly?: boolean;
  /** Where the connections come from; only tests set it. */
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
}

/** The most people in a mesh call, you included: each one sends their media to every other. */
export const MAX_P2P_GROUP_CALL_PEERS = 8;
/** How often this device says it is still in the call. */
export const HEARTBEAT_MS = 10_000;
/** How long a connection may stay "disconnected" before its offerer restarts ICE. */
export const RESTART_AFTER_MS = 3_000;
/** How long an offer waits for its answer before it goes again, doubled each time up to `MAX_RESEND_GAP_MS`. */
export const RESEND_MS = 5_000;
const MAX_RESEND_GAP_MS = 20_000;
/** How many times an offer (or an answer that did not go) goes again: about 95 s, past the 30 s an unheard member stays in the call. */
export const MAX_RESENDS = 6;
/**
 * How long someone in the call may take to be reached before their tile says this device can't reach them, as a 1:1
 * call that has not connected by then ends (`useWebRTC`'s 45 s): ICE connects in well under a second, or fails by
 * itself within about 30 s. The connection keeps trying (its ICE restarts) after that: once through, the tile says so.
 */
export const REACH_MS = 45_000;
/** How long someone reached before may stay lost (ICE disconnected or failed, restarting) before their tile says so, as a 1:1 call's reconnect (30 s). */
export const REACH_AGAIN_MS = 30_000;
/** How long trickled ICE candidates wait to share one frame, unless end-of-candidates or the batch bound comes first. */
const CANDIDATE_FLUSH_MS = 25;
const MAX_BUFFERED_CANDIDATES = 64;
const MAX_EARLY_PEERS = 16;
/**
 * How many new connections this side makes to one person within `REOPEN_MS` (an offer and its candidates, or an
 * answer to their new offer): a rejoin, or their return after they went unheard, connects at once. A new session past
 * that waits for the window, and only their last one is connected then: someone saying join after join with a new
 * session each time costs each of the others two offers or answers each 10 s, not one each, which in a community
 * would spend their own rate on it and get their real signals refused (WISP 603 § Rate).
 */
const REOPENS = 2;
const REOPEN_MS = 10_000;
const LISTEN_MS = 200;
/** The speaking mark stays this long after the last loud moment, so it does not blink between words. */
const HOLD_MS = 400;

/** The transceivers of every connection, in this order (Unified Plan): what goes where never needs a renegotiation. */
const MIC = 0;
const CAMERA = 1;
const SCREEN = 2;
const SCREEN_AUDIO = 3;
const SLOT_KINDS = ["audio", "video", "video", "audio"] as const;

/** The camera's most bits a second to each of `peers` others: the more people, the more copies this device uploads. */
export function cameraBitrate(peers: number): number {
  return peers <= 1 ? 500_000 : peers <= 3 ? 300_000 : peers <= 5 ? 180_000 : 120_000;
}

/**
 * The others this call connects to: at most `MAX_P2P_GROUP_CALL_PEERS - 1`, the smallest keys. With more people than
 * that the sets differ between sides (someone may wait for an offer that never comes): the call's button refuses the
 * ninth, so that is only a race at the limit.
 */
export function meshPeers(port: Pick<P2PGroupCallPort, "myKey" | "peers">): P2PGroupCallPeer[] {
  return port.peers.filter((p) => p.key !== port.myKey).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, MAX_P2P_GROUP_CALL_PEERS - 1);
}

interface Link {
  key: string;
  sessionId: string;
  pc: RTCPeerConnection;
  /** The smaller key offers, and restarts ICE: never two offers at once. */
  offerer: boolean;
  /** Its offer or answer went out: candidates found for it can be sent. */
  sent: boolean;
  /** Local ICE candidates gathered for the current offer or answer, waiting for the next batch flush. */
  localCandidates: string[];
  /** Remote ICE candidates that arrived before `setRemoteDescription` finished. */
  remoteCandidates: string[];
  flushTimer?: ReturnType<typeof setTimeout>;
  /** Signals are handled one after the other. */
  queue: Promise<void>;
  downTimer?: ReturnType<typeof setTimeout>;
  /** This side's last offer, restart offer or answer, which may go again (`resend`), and how many times it went again. */
  out?: Outgoing;
  /** What names the offer this side answered last (`offerId`): the same offer again gets the same answer again. */
  answered?: string;
}

interface Outgoing {
  signalType: "offer" | "answer" | "restart";
  tries: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Whether this device reaches someone in the call (their session): `connecting` until their connection's ICE is up,
 * `connected` while it is, and `failed` once it was not up for `REACH_MS` (`REACH_AGAIN_MS` after it was lost).
 */
interface Reach {
  sessionId: string;
  state: P2PGroupCallReach;
  timer?: ReturnType<typeof setTimeout>;
}

/** How far this device got to someone in a call with no call node (`GroupCallParticipant`'s `reaching`). */
export type P2PGroupCallReach = NonNullable<GroupCallParticipant["reaching"]>;

type Meter = { read: () => number; stop: () => void } | null;

interface Session {
  id: string;
  config: RTCConfiguration;
  ended: boolean;
  /** What each transceiver sends now (`MIC`, `CAMERA`, `SCREEN`, `SCREEN_AUDIO`). */
  local: (MediaStreamTrack | null)[];
  /** The microphone's capture, sent or muted. */
  micTrack: MediaStreamTrack | null;
  links: Map<string, Link>;
  /** An offer from someone whose presence is not here yet: taken when it comes. */
  offers: Map<string, P2PGroupCallInboundSignal>;
  /** Trickled candidates from an offerer whose presence or offer is not here yet. */
  earlyCandidates: Map<string, { fromSessionId: string; candidates: string[] }>;
  /** When this side made its last `REOPENS` connections to each person, oldest first (`waitToOpen`). */
  opened: Map<string, number[]>;
  /** A `reconcile` waiting for someone's `REOPEN_MS` to pass, and when it runs. */
  reopen: { at: number; timer: ReturnType<typeof setTimeout> } | null;
  /**
   * Offerers whose connection this side closed when they went out of its call (unheard for 30 s), by session: theirs
   * may still be open, so they restart it rather than offer again. Back in the call, they are asked for that restart.
   */
  lost: Map<string, string>;
  /** Whether each of the others in the call (`meshPeers`) is reached, by key. */
  reach: Map<string, Reach>;
  /**
   * The call's own status: `connecting` until someone in it is reached (or nobody else is in it, as a call node's room
   * is joined alone), then `connected`; `failed` when everyone in it could not be reached and nobody was before.
   */
  status: "connecting" | "connected" | "failed";
  /** Someone in the call was reached in this session: a later loss is each tile's to say, not the call's failure. */
  reached: boolean;
  meters: Map<MediaStreamTrack, Meter>;
  heardAt: Map<string, number>;
  speaking: Set<string>;
  activeSpeaker: string | null;
  screenEnded: (() => void) | null;
  screenAsking: boolean;
  /** The camera's permission prompt is up: another click asks for nothing. */
  cameraAsking: boolean;
  /** The microphone capture being asked for: the join and the button share one prompt and one track. */
  micAsking: Promise<MediaStreamTrack> | null;
  /** Counts each kind's device switches: only the last one asked for takes the track it opened. */
  switches: { audio: number; video: number };
  port: () => P2PGroupCallPort;
  refresh: () => void;
}

type Snapshot = GroupCallState & { micTrack: MediaStreamTrack | null };
const NOBODY: GroupCallParticipant = { identity: "", name: "", mic: false, camera: false, screen: false, speaking: false, tracks: {} };
const EMPTY: Snapshot = { participants: [], activeSpeaker: null, local: NOBODY, micTrack: null };
const DEFAULT_DEVICE: ConstrainDOMString = { ideal: "default" };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error ?? "")) || "failed";
const sessionId = (): string => crypto.randomUUID();

function presenceOf(s: Session): Omit<P2PGroupCallPresence, "action"> {
  return { sessionId: s.id, mic: !!s.local[MIC], camera: !!s.local[CAMERA], screen: !!s.local[SCREEN], screenSound: !!s.local[SCREEN_AUDIO] };
}

/** Says at once what this device sends now, not at the next heartbeat. */
const announce = (s: Session) => {
  if (!s.ended) s.port().sendPresence({ action: "heartbeat", ...presenceOf(s) });
};

/** Whether this device reaches `peer` (their session): `connecting` while nothing says yet. */
function reachingOf(s: Session, peer: Pick<P2PGroupCallPeer, "key" | "sessionId">): P2PGroupCallReach {
  const reach = s.reach.get(peer.key);
  return reach?.sessionId === peer.sessionId ? reach.state : "connecting";
}

/** `peer`'s reach, a new one (`connecting`, given `REACH_MS`) for a session not seen before. */
function reachFor(s: Session, peer: Pick<P2PGroupCallPeer, "key" | "sessionId">): Reach {
  const had = s.reach.get(peer.key);
  if (had?.sessionId === peer.sessionId) return had;
  if (had) clearTimeout(had.timer);
  const reach: Reach = { sessionId: peer.sessionId, state: "connecting" };
  s.reach.set(peer.key, reach);
  giveUpAfter(s, peer.key, reach, REACH_MS);
  return reach;
}

/** Not reached within `ms` (its connection never up meanwhile): `failed`, said once. */
function giveUpAfter(s: Session, key: string, reach: Reach, ms: number): void {
  reach.timer ??= setTimeout(() => {
    reach.timer = undefined;
    if (s.ended || s.reach.get(key) !== reach || reach.state === "failed") return;
    reach.state = "failed";
    s.refresh();
  }, ms);
}

/**
 * `link`'s ICE moved: up, its person is reached; failed (a restart follows), a person reached before is being reached
 * again, given `REACH_AGAIN_MS`, as is one only disconnected (often back by itself, so their tile waits to say it).
 * True when the tile has something new to say.
 */
function reachMoved(s: Session, link: Link): boolean {
  if (s.ended || s.links.get(link.key) !== link) return false;
  const reach = reachFor(s, link);
  const ice = link.pc.iceConnectionState;
  if (ice === "connected" || ice === "completed") {
    clearTimeout(reach.timer);
    reach.timer = undefined;
    const was = reach.state;
    reach.state = "connected";
    return was !== "connected";
  }
  if ((ice !== "failed" && ice !== "disconnected") || reach.state === "failed") return false;
  // Still trying since it was first seen (`REACH_MS` runs), or lost after it was reached.
  if (reach.state !== "connected" && reach.timer !== undefined) return false;
  giveUpAfter(s, link.key, reach, REACH_AGAIN_MS);
  if (ice !== "failed" || reach.state !== "connected") return false;
  reach.state = "connecting";
  return true;
}

/**
 * The call's status from who is reached: `connected` once anyone is (or nobody else is in the call), and it stays so
 * while others come, go or are lost, which their tiles say; `failed` when the call is still connecting, nobody was
 * ever reached and everyone in the call now could not be. A call connected alone stays so when whoever comes can't be
 * reached: the one waiting keeps their call, and that face says "Can't reach".
 */
function statusOf(s: Session): Session["status"] {
  if (s.status === "failed") return "failed";
  const states = meshPeers(s.port()).map((peer) => reachingOf(s, peer));
  if (states.includes("connected")) s.reached = true;
  if (s.status === "connecting" && !s.reached && states.length && states.every((state) => state === "failed")) s.status = "failed";
  else if (s.reached || !states.length) s.status = "connected";
  return s.status;
}

function snapshot(s: Session): Snapshot {
  const port = s.port();
  const participants = meshPeers(port).map((peer): GroupCallParticipant => {
    const link = s.links.get(peer.key);
    const rx = (slot: number, on: boolean | undefined) => (on && link?.sessionId === peer.sessionId ? (link.pc.getTransceivers()[slot]?.receiver.track ?? null) : null);
    return {
      identity: peer.key,
      name: peer.name || peer.key,
      mic: peer.mic,
      camera: peer.camera,
      screen: peer.screen,
      screenSound: peer.screen && !!peer.screenSound,
      speaking: s.speaking.has(peer.key),
      reaching: reachingOf(s, peer),
      tracks: { audio: rx(MIC, peer.mic), camera: rx(CAMERA, peer.camera), screen: rx(SCREEN, peer.screen), screenAudio: rx(SCREEN_AUDIO, peer.screen && peer.screenSound) },
    };
  });
  const local: GroupCallParticipant = {
    identity: port.myKey,
    name: port.myName,
    ...presenceOf(s),
    speaking: s.speaking.has(port.myKey),
    // Your own voice and your screen's sound are never handed out: nothing plays them back to you.
    tracks: { camera: s.local[CAMERA], screen: s.local[SCREEN] },
  };
  return { participants, local, activeSpeaker: s.activeSpeaker, micTrack: s.micTrack };
}

/** Puts `track` (null: nothing) on transceiver `slot` of every connection. */
async function setSlot(s: Session, slot: number, track: MediaStreamTrack | null): Promise<void> {
  s.local[slot] = track;
  await Promise.all([...s.links.values()].map((link) => link.pc.getTransceivers()[slot]?.sender.replaceTrack(track).catch(() => {})));
  if (slot === CAMERA && track) await scaleCamera(s);
}

/** Sets the camera's bitrate on every connection for the number of people in the call now (`cameraBitrate`). */
async function scaleCamera(s: Session): Promise<void> {
  const most = cameraBitrate(meshPeers(s.port()).length);
  await Promise.all([...s.links.values()].map(async (link) => {
    const sender = link.pc.getTransceivers()[CAMERA]?.sender;
    if (!sender?.track) return;
    const params = sender.getParameters();
    const encodings = params.encodings?.length ? params.encodings : [{}];
    if (encodings[0].maxBitrate === most) return;
    encodings[0] = { ...encodings[0], maxBitrate: most };
    await sender.setParameters({ ...params, encodings }).catch(() => {});
  }));
}

/**
 * Keeps each transceiver's SDP small enough for a 4-section mesh offer and a community's 16 KiB frame: Opus for
 * audio, VP8 and baseline H.264 (with RTX) for video. Skipped where the runtime or test connection has no codec caps.
 */
function preferCodecs(transceiver: RTCRtpTransceiver, kind: "audio" | "video"): void {
  if (typeof RTCRtpReceiver === "undefined" || typeof RTCRtpReceiver.getCapabilities !== "function") return;
  if (typeof transceiver.setCodecPreferences !== "function") return;
  const codecs = RTCRtpReceiver.getCapabilities(kind)?.codecs;
  if (!codecs?.length) return;
  let chosen: typeof codecs;
  if (kind === "audio") {
    chosen = codecs.filter((c) => c.mimeType.toLowerCase() === "audio/opus");
  } else {
    const vp8 = codecs.filter((c) => c.mimeType.toLowerCase() === "video/vp8");
    const h264 = codecs.filter((c) => c.mimeType.toLowerCase() === "video/h264");
    const h264Base = h264.filter((c) => /profile-level-id=42[e0]0/i.test(c.sdpFmtpLine ?? ""));
    const rtx = codecs.filter((c) => c.mimeType.toLowerCase() === "video/rtx");
    chosen = [...vp8, ...(h264Base.length ? h264Base : h264), ...rtx];
  }
  if (!chosen.length) return;
  try {
    transceiver.setCodecPreferences(chosen);
  } catch {
    // A browser that rejects the preference list offers its default codecs instead.
  }
}

function clearFlush(link: Link): void {
  if (link.flushTimer !== undefined) {
    clearTimeout(link.flushTimer);
    link.flushTimer = undefined;
  }
}

function flushCandidates(s: Session, link: Link): void {
  clearFlush(link);
  if (!link.sent || s.ended || s.links.get(link.key) !== link || !link.localCandidates.length) return;
  const port = s.port();
  while (link.localCandidates.length) {
    const candidates = link.localCandidates.splice(0, MAX_P2P_CALL_CANDIDATES);
    port.sendSignal({ to: link.key, fromSessionId: s.id, toSessionId: link.sessionId, signalType: "candidates", candidates });
  }
}

function scheduleFlush(s: Session, link: Link, immediate = false): void {
  if (!link.sent || s.ended || s.links.get(link.key) !== link || !link.localCandidates.length) return;
  if (immediate || link.localCandidates.length >= MAX_P2P_CALL_CANDIDATES) {
    flushCandidates(s, link);
    return;
  }
  link.flushTimer ??= setTimeout(() => flushCandidates(s, link), CANDIDATE_FLUSH_MS);
}

function sendDescription(s: Session, link: Link, signalType: "offer" | "answer" | "restart", fallbackSdp?: string): ReturnType<P2PGroupCallPort["sendSignal"]> {
  if (s.ended || s.links.get(link.key) !== link) return;
  const sdp = link.pc.localDescription?.sdp ?? fallbackSdp;
  if (!sdp) return;
  const went = s.port().sendSignal({ to: link.key, fromSessionId: s.id, toSessionId: link.sessionId, signalType, sdp });
  link.sent = true;
  scheduleFlush(s, link, link.pc.iceGatheringState === "complete");
  return went;
}

/** Runs `then` when what `sendSignal` answered says the signal did not go. */
function whenNotSent(went: ReturnType<P2PGroupCallPort["sendSignal"]>, then: () => void): void {
  if (went === false) then();
  else if (typeof went === "object") went.then((ok) => { if (ok === false) then(); }, then);
}

function clearResend(link: Link): void {
  if (link.out?.timer !== undefined) clearTimeout(link.out.timer);
  link.out = undefined;
}

/**
 * Sends this side's new offer, restart offer or answer, and keeps it going: an offer goes again until its answer comes
 * (the offer or the answer was lost), an answer when it did not go (and whenever its offer comes again, `handle`).
 */
function sendNew(s: Session, link: Link, signalType: Outgoing["signalType"], sdp: string | undefined): void {
  clearResend(link);
  const out: Outgoing = { signalType, tries: 0 };
  link.out = out;
  sendOut(s, link, out, sdp);
}

function sendOut(s: Session, link: Link, out: Outgoing, sdp?: string): void {
  const went = sendDescription(s, link, out.signalType, sdp);
  if (out.signalType === "answer") whenNotSent(went, () => scheduleResend(s, link, out));
  else scheduleResend(s, link, out);
}

/** The description as the connection holds it now (its candidates found since in it), at most `MAX_RESENDS` times. */
function scheduleResend(s: Session, link: Link, out: Outgoing): void {
  if (s.ended || link.out !== out || out.timer !== undefined || out.tries >= MAX_RESENDS) return;
  out.timer = setTimeout(() => {
    out.timer = undefined;
    if (s.ended || s.links.get(link.key) !== link || link.out !== out) return;
    if (link.pc.signalingState !== (out.signalType === "answer" ? "stable" : "have-local-offer")) return;
    out.tries++;
    sendOut(s, link, out);
  }, Math.min(RESEND_MS * 2 ** out.tries, MAX_RESEND_GAP_MS));
}

/** This side's offer or answer once more now, asked for by the other side (outside the `MAX_RESENDS` of its own). */
function resend(s: Session, link: Link): void {
  const out = link.out;
  if (!out) return;
  const went = sendDescription(s, link, out.signalType);
  if (out.signalType !== "answer") return;
  // The answer went once more: its own try waits only if this one did not go either.
  clearTimeout(out.timer);
  out.timer = undefined;
  whenNotSent(went, () => scheduleResend(s, link, out));
}

/**
 * What names an offer: its ICE credentials (a restart offer has new ones; a connection here never renegotiates
 * otherwise), so the same offer sent again with the candidates found since is still the same; else the whole SDP.
 */
function offerId(sdp: string): string {
  const ufrags = [...sdp.matchAll(/a=ice-ufrag:(\S+)/g)].map((m) => m[1]);
  return ufrags.length ? ufrags.join(" ") : sdp;
}

/** Puts this device's tracks on the first four transceivers, sending and receiving. */
async function attach(s: Session, link: Link): Promise<void> {
  const transceivers = link.pc.getTransceivers();
  await Promise.all(SLOT_KINDS.map(async (_kind, slot) => {
    const t = transceivers[slot];
    if (!t) return;
    t.direction = "sendrecv";
    if (t.sender.track !== s.local[slot]) await t.sender.replaceTrack(s.local[slot]);
  }));
}

/** The offerer's offer, or its ICE restart (`restart`). The other side asks for a restart instead. */
async function offer(s: Session, link: Link, restart = false): Promise<void> {
  if (!link.offerer) {
    s.port().sendSignal({ to: link.key, fromSessionId: s.id, toSessionId: link.sessionId, signalType: "restart" });
    return;
  }
  link.sent = false;
  clearFlush(link);
  link.localCandidates.length = 0;
  const desc = await link.pc.createOffer(restart ? { iceRestart: true } : undefined);
  await link.pc.setLocalDescription(desc);
  sendNew(s, link, restart ? "restart" : "offer", desc.sdp);
}

function watch(s: Session, link: Link): void {
  const state = link.pc.iceConnectionState;
  if (state === "failed" || state === "disconnected") {
    // Failed restarts at once, even while a disconnect waited; disconnected often comes back by itself.
    if (state === "failed") {
      clearTimeout(link.downTimer);
      link.downTimer = undefined;
    }
    link.downTimer ??= setTimeout(() => {
      link.downTimer = undefined;
      const now = link.pc.iceConnectionState;
      if (!s.ended && s.links.get(link.key) === link && (now === "failed" || now === "disconnected")) run(link, () => offer(s, link, true));
    }, state === "failed" ? 0 : RESTART_AFTER_MS);
  } else {
    clearTimeout(link.downTimer);
    link.downTimer = undefined;
  }
  // Drawn again only when what its tile says moves: nothing else an ICE change does is drawn.
  if (reachMoved(s, link)) s.refresh();
}

const run = (link: Link, step: () => Promise<void>) => {
  link.queue = link.queue.then(step).catch(() => { /* the next signal, or a restart, tries again */ });
};

function openLink(s: Session, peer: Pick<P2PGroupCallPeer, "key" | "sessionId">, offerer: boolean): Link {
  const port = s.port();
  const pc = (port.createPeerConnection ?? ((config) => new RTCPeerConnection(config)))(s.config);
  s.opened.set(peer.key, [...(s.opened.get(peer.key) ?? []), Date.now()].slice(-REOPENS));
  s.lost.delete(peer.key);
  const early = !offerer ? s.earlyCandidates.get(peer.key) : undefined;
  if (early?.fromSessionId === peer.sessionId) s.earlyCandidates.delete(peer.key);
  const remoteCandidates = early?.fromSessionId === peer.sessionId ? [...early.candidates] : [];
  const link: Link = {
    key: peer.key, sessionId: peer.sessionId, pc, offerer, sent: false,
    localCandidates: [], remoteCandidates, queue: Promise.resolve(),
  };
  s.links.set(peer.key, link);
  reachFor(s, peer);
  pc.onicecandidate = (event) => {
    if (s.ended || s.links.get(link.key) !== link) return;
    const candidate = event.candidate?.candidate;
    if (candidate) link.localCandidates.push(candidate);
    scheduleFlush(s, link, event.candidate === null);
  };
  pc.oniceconnectionstatechange = () => watch(s, link);
  if (offerer) {
    for (const kind of SLOT_KINDS) preferCodecs(pc.addTransceiver(kind, { direction: "sendrecv" }), kind);
    run(link, async () => {
      await attach(s, link);
      await offer(s, link);
    });
  }
  return link;
}

/**
 * How long until this side may make a new connection to `key` (`REOPENS` within `REOPEN_MS`): 0, now. A connection
 * made "later than now" (the clock was set back since) does not count, so a clock change never holds one back.
 */
function waitToOpen(s: Session, key: string): number {
  const times = s.opened.get(key);
  const since = times && times.length >= REOPENS ? Date.now() - times[0] : REOPEN_MS;
  return since < 0 || since >= REOPEN_MS ? 0 : REOPEN_MS - since;
}

/** Runs `reconcile` again in `ms`, unless it already runs sooner: whoever waited (`waitToOpen`) is connected then. */
function reconcileIn(s: Session, ms: number): void {
  const at = Date.now() + ms;
  if (s.ended || (s.reopen && s.reopen.at <= at)) return;
  if (s.reopen) clearTimeout(s.reopen.timer);
  s.reopen = {
    at,
    timer: setTimeout(() => {
      s.reopen = null;
      reconcile(s);
      s.refresh();
    }, ms),
  };
}

/** An offer kept until its sender's presence comes (`reconcile` takes it), the oldest one going past `MAX_EARLY_PEERS`. */
function keepOffer(s: Session, msg: P2PGroupCallInboundSignal): void {
  if (!s.offers.has(msg.from) && s.offers.size >= MAX_EARLY_PEERS) {
    const oldest = s.offers.keys().next().value;
    if (oldest !== undefined) s.offers.delete(oldest);
  }
  s.offers.set(msg.from, msg);
  if (s.earlyCandidates.get(msg.from)?.fromSessionId !== msg.fromSessionId) s.earlyCandidates.delete(msg.from);
}

function drop(s: Session, link: Link): void {
  clearTimeout(link.downTimer);
  clearResend(link);
  clearFlush(link);
  link.localCandidates.length = 0;
  link.remoteCandidates.length = 0;
  if (s.links.get(link.key) === link) s.links.delete(link.key);
  link.pc.close();
}

async function drainRemoteCandidates(link: Link): Promise<void> {
  for (const candidate of link.remoteCandidates.splice(0)) {
    await link.pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {});
  }
}

async function handle(s: Session, link: Link, msg: P2PGroupCallInboundSignal): Promise<void> {
  const pc = link.pc;
  if (msg.signalType === "candidates") {
    if (!pc.remoteDescription || pc.signalingState === "have-local-offer") {
      const room = MAX_BUFFERED_CANDIDATES - link.remoteCandidates.length;
      if (room > 0 && msg.candidates?.length) link.remoteCandidates.push(...msg.candidates.slice(0, room));
      return;
    }
    // One BUNDLE transport: every candidate is the first section's.
    for (const candidate of msg.candidates ?? []) await pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {});
    return;
  }
  if (msg.signalType === "answer") {
    // Only to the offer that is out: an answer to an offer sent again comes twice.
    if (link.offerer && msg.sdp && pc.signalingState === "have-local-offer") {
      await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
      clearResend(link);
      await drainRemoteCandidates(link);
    }
  } else if (link.offerer) {
    // An ask that crosses this side's own offer (both ends lost the path together, or that offer or its answer was
    // lost) gets that offer again: a second one would take the first one's answer, and leave each end on the other's
    // old ICE credentials.
    if (msg.signalType === "restart") {
      if (pc.signalingState === "have-local-offer") resend(s, link);
      else await offer(s, link, true);
    }
    return;
  } else {
    if (!msg.sdp) return;
    const id = offerId(msg.sdp);
    if (id === link.answered && link.out?.signalType === "answer" && pc.signalingState === "stable") {
      // The offer this side answered, sent again: its answer was lost (or is late). The same answer goes again, and
      // the candidates the offer carries now are added.
      for (const [, candidate] of msg.sdp.matchAll(/a=(candidate:[^\r\n]+)/g)) await pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {});
      resend(s, link);
      return;
    }
    await pc.setRemoteDescription({ type: "offer", sdp: msg.sdp });
    await drainRemoteCandidates(link);
    await attach(s, link);
    link.sent = false;
    clearFlush(link);
    link.localCandidates.length = 0;
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendNew(s, link, "answer", answer.sdp);
    link.answered = id;
  }
  await scaleCamera(s);
  s.refresh();
}

function bufferEarlyCandidates(s: Session, from: string, fromSessionId: string, candidates: readonly string[] | undefined): void {
  if (!candidates?.length) return;
  let entry = s.earlyCandidates.get(from);
  if (!entry || entry.fromSessionId !== fromSessionId) {
    if (!entry && s.earlyCandidates.size >= MAX_EARLY_PEERS) {
      const oldest = s.earlyCandidates.keys().next().value;
      if (oldest !== undefined) s.earlyCandidates.delete(oldest);
    }
    entry = { fromSessionId, candidates: [] };
    s.earlyCandidates.set(from, entry);
  }
  const room = MAX_BUFFERED_CANDIDATES - entry.candidates.length;
  if (room > 0) entry.candidates.push(...candidates.slice(0, room));
}

function onSignal(s: Session, msg: P2PGroupCallInboundSignal): void {
  const port = s.port();
  if (s.ended || msg.from === port.myKey || (msg.toSessionId && msg.toSessionId !== s.id)) return;
  let link = s.links.get(msg.from);
  if (msg.signalType === "bye") {
    if (link?.sessionId === msg.fromSessionId) drop(s, link);
    if (s.offers.get(msg.from)?.fromSessionId === msg.fromSessionId) s.offers.delete(msg.from);
    if (s.earlyCandidates.get(msg.from)?.fromSessionId === msg.fromSessionId) s.earlyCandidates.delete(msg.from);
    if (s.lost.get(msg.from) === msg.fromSessionId) s.lost.delete(msg.from);
    s.refresh();
    return;
  }
  if (link && link.sessionId !== msg.fromSessionId) {
    // Another session of theirs (a rejoin): only its offer replaces the connection; early candidates wait for it.
    if (msg.signalType === "candidates" && !isP2PCallOfferer(port.myKey, msg.from)) bufferEarlyCandidates(s, msg.from, msg.fromSessionId, msg.candidates);
    if (msg.signalType !== "offer") return;
    drop(s, link);
    link = undefined;
  }
  if (!link) {
    if (isP2PCallOfferer(port.myKey, msg.from)) return;
    if (msg.signalType === "candidates") {
      bufferEarlyCandidates(s, msg.from, msg.fromSessionId, msg.candidates);
      return;
    }
    // An offerer that kept its connection while this side closed its own restarts it: a new connection answers that.
    if (msg.signalType !== "offer" && !(msg.signalType === "restart" && msg.sdp)) return;
    const peer = meshPeers(port).find((p) => p.key === msg.from && p.sessionId === msg.fromSessionId);
    if (!peer) {
      keepOffer(s, msg);
      return;
    }
    // Their new connection, too soon after the last ones: answered once the window passes, if still their last.
    const wait = waitToOpen(s, msg.from);
    if (wait) {
      keepOffer(s, msg);
      reconcileIn(s, wait);
      return;
    }
    link = openLink(s, peer, false);
  }
  const to = link;
  run(to, () => handle(s, to, msg));
}

/** Connects to whoever came into the call, and closes the connection of whoever left it (or rejoined as a new session). */
function reconcile(s: Session): void {
  if (s.ended) return;
  const port = s.port();
  const wanted = meshPeers(port);
  for (const [key, reach] of [...s.reach]) {
    if (wanted.some((p) => p.key === key && p.sessionId === reach.sessionId)) continue;
    clearTimeout(reach.timer);
    s.reach.delete(key);
  }
  // Each one in the call is given `REACH_MS` from now, whether this side offers or waits for their offer.
  for (const peer of wanted) reachFor(s, peer);
  for (const link of [...s.links.values()]) {
    if (wanted.some((p) => p.key === link.key && p.sessionId === link.sessionId)) continue;
    if (!link.offerer) s.lost.set(link.key, link.sessionId);
    drop(s, link);
  }
  for (const peer of wanted) {
    if (s.links.has(peer.key)) continue;
    if (isP2PCallOfferer(port.myKey, peer.key)) {
      const wait = waitToOpen(s, peer.key);
      if (wait) reconcileIn(s, wait);
      else openLink(s, peer, true);
      continue;
    }
    const early = s.offers.get(peer.key);
    if (early?.fromSessionId === peer.sessionId) {
      s.offers.delete(peer.key);
      onSignal(s, early);
      continue;
    }
    const lost = s.lost.get(peer.key);
    if (lost === undefined) continue;
    s.lost.delete(peer.key);
    // The same session back: its connection to this side may still be open, so it is asked to restart that (once).
    if (lost === peer.sessionId) port.sendSignal({ to: peer.key, fromSessionId: s.id, toSessionId: peer.sessionId, signalType: "restart" });
  }
  void scaleCamera(s);
}

/** Who speaks now, from an analyser on each voice in the call (yours included): told only when it changes. */
function listen(s: Session): void {
  if (s.ended) return;
  const port = s.port();
  const voices = new Map<string, MediaStreamTrack>();
  if (s.local[MIC]) voices.set(port.myKey, s.local[MIC]);
  for (const peer of meshPeers(port)) {
    const track = peer.mic ? s.links.get(peer.key)?.pc.getTransceivers()[MIC]?.receiver.track : undefined;
    if (track) voices.set(peer.key, track);
  }
  const heard = new Set(voices.values());
  for (const [track, meter] of s.meters) {
    if (heard.has(track)) continue;
    meter?.stop();
    s.meters.delete(track);
  }
  // Monotonic: a device clock set back held the last voice's mark, and the active speaker, for as long as the step.
  const now = performance.now();
  const speaking = new Set<string>();
  let loudest: string | null = null;
  let top = 0;
  for (const [key, track] of voices) {
    if (!s.meters.has(track)) s.meters.set(track, meterOf(track));
    const level = s.meters.get(track)?.read() ?? 0;
    if (level >= SPEAKING) s.heardAt.set(key, now);
    if (now - (s.heardAt.get(key) ?? -Infinity) < HOLD_MS) speaking.add(key);
    if (level > top && level >= SPEAKING) [top, loudest] = [level, key];
  }
  const active = loudest ?? (s.activeSpeaker && speaking.has(s.activeSpeaker) ? s.activeSpeaker : null);
  if (active === s.activeSpeaker && speaking.size === s.speaking.size && [...speaking].every((k) => s.speaking.has(k))) return;
  s.speaking = speaking;
  s.activeSpeaker = active;
  s.refresh();
}

/** Stops measuring: every analyser closed, and nobody marked as speaking until `listen` hears them again. */
function deaf(s: Session): void {
  for (const meter of s.meters.values()) meter?.stop();
  s.meters.clear();
  s.heardAt.clear();
  if (!s.speaking.size && !s.activeSpeaker) return;
  s.speaking = new Set();
  s.activeSpeaker = null;
  s.refresh();
}

function meterOf(track: MediaStreamTrack): Meter {
  try {
    return analysed(new MediaStream([track]));
  } catch {
    return null;
  }
}

async function capture(kind: "audio" | "video", deviceId: ConstrainDOMString | undefined): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getUserMedia({ [kind]: deviceId ? { deviceId } : true });
  const [track, ...rest] = stream.getTracks();
  for (const other of rest) other.stop();
  if (!track) throw new Error(`No ${kind} track`);
  return track;
}

/**
 * The microphone's capture: the live one this call has, or the one being asked for, so the join and a click while its
 * prompt is up open one track. Null once the call ended (the track is stopped then).
 */
async function openMic(s: Session): Promise<MediaStreamTrack | null> {
  if (s.micTrack?.readyState === "live") return s.micTrack;
  s.micAsking ??= capture("audio", preferredDevice("audioinput")).finally(() => {
    s.micAsking = null;
  });
  const track = await s.micAsking;
  if (s.ended) {
    track.stop();
    return null;
  }
  s.micTrack = track;
  return track;
}

async function stopScreen(s: Session): Promise<void> {
  const track = s.local[SCREEN];
  const sound = s.local[SCREEN_AUDIO];
  if (track && s.screenEnded) track.removeEventListener("ended", s.screenEnded);
  s.screenEnded = null;
  await Promise.all([setSlot(s, SCREEN, null), setSlot(s, SCREEN_AUDIO, null)]);
  track?.stop();
  sound?.stop();
}

/** Says goodbye to everyone, closes every connection and analyser, and stops every track this call captured; safe to call twice. */
function endSession(s: Session): void {
  if (s.ended) return;
  s.ended = true;
  const port = s.port();
  for (const link of [...s.links.values()]) {
    port.sendSignal({ to: link.key, fromSessionId: s.id, toSessionId: link.sessionId, signalType: "bye" });
    drop(s, link);
  }
  s.offers.clear();
  s.earlyCandidates.clear();
  s.lost.clear();
  for (const reach of s.reach.values()) clearTimeout(reach.timer);
  s.reach.clear();
  port.sendPresence({ action: "leave", ...presenceOf(s) });
  if (s.local[SCREEN] && s.screenEnded) s.local[SCREEN].removeEventListener("ended", s.screenEnded);
  for (const track of new Set([...s.local, s.micTrack])) track?.stop();
  for (const meter of s.meters.values()) meter?.stop();
  s.meters.clear();
  if (s.reopen) clearTimeout(s.reopen.timer);
  s.reopen = null;
}

/**
 * Joins the group's mesh call while `port` is set: says so to the group, opens the microphone, and connects to each
 * other person in it (`meshPeers`), the smaller key offering. `relayOnly` changed during the call leaves it and joins
 * it again, as a new session, under the new policy. Camera and screen go on and off on their own
 * transceivers, so both can be shared at once, with the screen's sound. A null `port`, `leave` or unmounting leaves.
 */
export function useP2PGroupCall(port: P2PGroupCallPort | null): GroupCall {
  const [state, setState] = useState<Snapshot>(EMPTY);
  const [status, setStatus] = useState<GroupCallStatus>("idle");
  const [error, setError] = useState<GroupCallError | null>(null);
  const [joinAsking, setJoinAsking] = useState(false);
  const session = useRef<Session | null>(null);
  const latest = useRef(port);
  if (port) latest.current = port;
  const joined = !!port;
  const myKey = port?.myKey;
  // A connection's ICE policy is set when it is made: Hide my IP turned on or off joins the call again.
  const relayOnly = port?.relayOnly === true;
  // Who is in the call and what they send: a new presence connects, drops or redraws.
  const roster = port ? JSON.stringify(port.peers) : "";
  const shown = usePageShown();
  const locked = useIsLocked();
  const inSight = shown && !locked;

  useEffect(() => {
    if (!joined) return;
    let live = true;
    const first = latest.current!;
    const s: Session = {
      id: sessionId(), config: callRtcConfig(first.iceServers ?? [], { relayOnly: first.relayOnly === true }), ended: false,
      local: [null, null, null, null], micTrack: null, links: new Map(), offers: new Map(), earlyCandidates: new Map(), opened: new Map(), reopen: null, lost: new Map(), meters: new Map(), heardAt: new Map(),
      speaking: new Set(), activeSpeaker: null, screenEnded: null, screenAsking: false, cameraAsking: false, micAsking: null, switches: { audio: 0, video: 0 }, port: () => latest.current!, refresh: () => {},
      reach: new Map(), status: "connecting", reached: false,
    };
    setError(null);
    // Nothing to relay through: any connection would hand the others this device's address.
    if (first.relayOnly && !s.config.iceServers?.length) {
      s.ended = true;
      setStatus("failed");
      setError({ action: "join", message: NO_RELAY });
      return;
    }
    session.current = s;
    // "Connected" (said to a screen reader, and the call's time running) once someone in it is reached, not at the
    // join; nobody reachable, "failed": the call's button leaves it and says why (`calls.noPath`).
    s.refresh = () => {
      if (!live || s.ended) return;
      setState(snapshot(s));
      setStatus(statusOf(s));
    };
    const stop = first.subscribeSignals((msg) => onSignal(s, msg));
    first.sendPresence({ action: "join", ...presenceOf(s) });
    setStatus("connecting");
    setJoinAsking(true);
    reconcile(s);
    s.refresh();
    const beat = setInterval(() => announce(s), HEARTBEAT_MS);
    // A reload or a closed tab runs no cleanup: without a leave, a shared engine (the extension's) would hold this
    // session's place, and the others would see it, until it times out.
    const gone = () => {
      endSession(s);
      setJoinAsking(false);
      setStatus("left");
    };
    window.addEventListener("pagehide", gone);
    void (async () => {
      try {
        const track = await openMic(s);
        if (!track) return;
        await setSlot(s, MIC, track);
        announce(s);
      } catch (cause) {
        // In the call all the same, muted: the person sees why and can try the button.
        if (live) setError({ action: "mic", message: messageOf(cause), cause });
      }
      if (live) setJoinAsking(false);
      s.refresh();
    })();
    return () => {
      live = false;
      window.removeEventListener("pagehide", gone);
      stop();
      clearInterval(beat);
      endSession(s);
      if (session.current === s) session.current = null;
    };
  }, [joined, myKey, relayOnly]);

  // Who speaks is measured only while someone can see it: with the page hidden (the app minimised, a tab in the
  // background, whose timers a call's sound keeps running) or the lock screen over the call, each voice kept its own
  // audio context read 5 times a second, and each change of who speaks drew the window again, for the whole call.
  useEffect(() => {
    const s = session.current;
    if (!inSight || !s || s.ended) return;
    const ears = setInterval(() => listen(s), LISTEN_MS);
    return () => {
      clearInterval(ears);
      deaf(s);
    };
  }, [joined, myKey, relayOnly, inSight]);

  useEffect(() => {
    const s = session.current;
    if (!s || s.ended) return;
    reconcile(s);
    s.refresh();
  }, [roster]);

  const active = () => (session.current && !session.current.ended ? session.current : null);

  const toggleMic = useCallback(async () => {
    const s = active();
    if (!s) return;
    try {
      if (s.local[MIC]) {
        // Kept, muted: the device checks read it, and turning it on again asks for nothing.
        s.local[MIC].enabled = false;
        await setSlot(s, MIC, null);
      } else {
        const track = await openMic(s);
        if (!track) return;
        track.enabled = true;
        await setSlot(s, MIC, track);
        setError(null);
      }
    } catch (cause) {
      setError({ action: "mic", message: messageOf(cause), cause });
    }
    announce(s);
    s.refresh();
  }, []);

  const toggleCamera = useCallback(async () => {
    const s = active();
    if (!s || s.cameraAsking) return;
    const was = s.local[CAMERA];
    s.cameraAsking = !was;
    try {
      if (was) {
        await setSlot(s, CAMERA, null);
        was.stop();
      } else {
        const track = await capture("video", preferredDevice("videoinput"));
        if (s.ended) return track.stop();
        await setSlot(s, CAMERA, track);
        setError(null);
      }
    } catch (cause) {
      setError({ action: "camera", message: messageOf(cause), cause });
    } finally {
      s.cameraAsking = false;
    }
    announce(s);
    s.refresh();
  }, []);

  const toggleScreen = useCallback(async () => {
    const s = active();
    if (!s || s.screenAsking) return;
    if (s.local[SCREEN]) {
      await stopScreen(s);
      announce(s);
      s.refresh();
      return;
    }
    const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (typeof media?.getDisplayMedia !== "function") {
      setError({ action: "screen", message: screenShareErrorMessage({ name: "NotSupportedError" }) ?? "" });
      return;
    }
    s.screenAsking = true;
    const asked = Date.now();
    let stream: MediaStream;
    try {
      // With its sound when the browser gives it, else the picture alone.
      stream = await captureScreen((options) => media.getDisplayMedia(options));
    } catch (cause) {
      s.screenAsking = false;
      // null: the person closed the picker, nothing to say
      const message = screenShareErrorMessage(cause, Date.now() - asked);
      if (message) setError({ action: "screen", message, cause });
      return;
    }
    s.screenAsking = false;
    const [track, ...rest] = stream.getVideoTracks();
    const [sound, ...more] = stream.getAudioTracks();
    for (const other of [...rest, ...more]) other.stop();
    if (!track || s.ended) {
      track?.stop();
      sound?.stop();
      return;
    }
    // The browser's own "Stop sharing" bar ends the track: taken down as the button would.
    s.screenEnded = () => void stopScreen(s).then(() => {
      announce(s);
      s.refresh();
    });
    track.addEventListener("ended", s.screenEnded);
    await Promise.all([setSlot(s, SCREEN, track), setSlot(s, SCREEN_AUDIO, sound ?? null)]);
    setError(null);
    announce(s);
    s.refresh();
  }, []);

  const switchTo = useCallback(async (kind: "audio" | "video", deviceId: string | null) => {
    const s = active();
    if (!s) throw new Error("This call has no microphone or camera to switch");
    const was = kind === "audio" ? s.micTrack : s.local[CAMERA];
    // Never on in this call: turned on, it opens the device chosen then (`preferredDevice`).
    if (!was) return;
    const request = ++s.switches[kind];
    // Opened before the one it had stops: a device that will not open leaves the call with the old one.
    let track: MediaStreamTrack;
    try {
      track = await capture(kind, deviceId ? { exact: deviceId } : DEFAULT_DEVICE);
    } catch (cause) {
      // The old camera is gone too (the only one, unplugged): off, as in a 1:1 call, not shown on as a dead picture.
      // A device picked since or the camera turned off meanwhile is left to what came since.
      if (
        kind === "video" &&
        was.readyState === "ended" &&
        s.switches[kind] === request &&
        s.local[CAMERA] === was &&
        !s.ended
      ) {
        await setSlot(s, CAMERA, null);
        announce(s);
        s.refresh();
      }
      throw cause;
    }
    // Ended, another device picked since, or the camera turned off (or off and on) meanwhile: what came since stays.
    const now = kind === "audio" ? s.micTrack : s.local[CAMERA];
    if (s.ended || s.switches[kind] !== request || now !== was) return track.stop();
    if (kind === "audio") {
      track.enabled = was.enabled;
      s.micTrack = track;
      if (s.local[MIC]) await setSlot(s, MIC, track);
    } else {
      await setSlot(s, CAMERA, track);
    }
    was.stop();
    s.refresh();
  }, []);
  const switchMicrophone = useCallback((deviceId: string | null) => switchTo("audio", deviceId), [switchTo]);
  const switchCamera = useCallback((deviceId: string | null) => switchTo("video", deviceId), [switchTo]);

  const leave = useCallback(async () => {
    const s = session.current;
    if (!s || s.ended) return;
    endSession(s);
    setJoinAsking(false);
    setStatus("left");
  }, []);

  // One object while nothing in it changes: the call's window (`GroupCallView`) is drawn again only when it does.
  return useMemo(
    () => ({ ...state, status, reconnecting: false, error, removedByAdmin: false, joinedElsewhere: false, joinAsking, toggleMic, toggleCamera, toggleScreen, switchMicrophone, switchCamera, leave }),
    [state, status, error, joinAsking, toggleMic, toggleCamera, toggleScreen, switchMicrophone, switchCamera, leave],
  );
}
