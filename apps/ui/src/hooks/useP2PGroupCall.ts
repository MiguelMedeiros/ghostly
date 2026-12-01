import { useCallback, useEffect, useRef, useState } from "react";
import { callRtcConfig } from "@ghostly/core";
import { captureScreen, screenShareErrorMessage } from "@ghostly/react";
import { preferredDevice } from "../lib/mediaDevices";
import type { GroupCallParticipant, GroupCallState } from "../components/GroupCallView";
import { NO_RELAY, type GroupCall, type GroupCallError, type GroupCallStatus } from "./useGroupCall";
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
  sendSignal(msg: P2PGroupCallSignal): void;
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
/** How long an offer or answer waits for ICE to gather its candidates; later ones go as `candidates`. */
const GATHER_MS = 2_000;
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
  /** Its offer or answer went out: candidates found after it are sent on their own. */
  sent: boolean;
  /** Signals are handled one after the other. */
  queue: Promise<void>;
  downTimer?: ReturnType<typeof setTimeout>;
}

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

/** Resolves once ICE gathered its candidates on `pc`, or after `GATHER_MS`. */
function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((done) => {
    const finish = () => {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", finish);
      done();
    };
    const timer = setTimeout(() => {
      pc.removeEventListener("icegatheringstatechange", finish);
      done();
    }, GATHER_MS);
    pc.addEventListener("icegatheringstatechange", finish);
  });
}

async function sendDescription(s: Session, link: Link, signalType: "offer" | "answer" | "restart"): Promise<void> {
  await gathered(link.pc);
  if (s.ended || s.links.get(link.key) !== link) return;
  s.port().sendSignal({ to: link.key, fromSessionId: s.id, toSessionId: link.sessionId, signalType, sdp: link.pc.localDescription?.sdp });
  link.sent = true;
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
  await link.pc.setLocalDescription(await link.pc.createOffer(restart ? { iceRestart: true } : undefined));
  await sendDescription(s, link, restart ? "restart" : "offer");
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
  s.refresh();
}

const run = (link: Link, step: () => Promise<void>) => {
  link.queue = link.queue.then(step).catch(() => { /* the next signal, or a restart, tries again */ });
};

function openLink(s: Session, peer: Pick<P2PGroupCallPeer, "key" | "sessionId">, offerer: boolean): Link {
  const port = s.port();
  const pc = (port.createPeerConnection ?? ((config) => new RTCPeerConnection(config)))(s.config);
  const link: Link = { key: peer.key, sessionId: peer.sessionId, pc, offerer, sent: false, queue: Promise.resolve() };
  s.links.set(peer.key, link);
  pc.onicecandidate = (event) => {
    const candidate = event.candidate?.candidate;
    if (candidate && link.sent && !s.ended) s.port().sendSignal({ to: link.key, fromSessionId: s.id, toSessionId: link.sessionId, signalType: "candidates", candidates: [candidate] });
  };
  pc.oniceconnectionstatechange = () => watch(s, link);
  if (offerer) {
    for (const kind of SLOT_KINDS) pc.addTransceiver(kind, { direction: "sendrecv" });
    run(link, async () => {
      await attach(s, link);
      await offer(s, link);
    });
  }
  return link;
}

function drop(s: Session, link: Link): void {
  clearTimeout(link.downTimer);
  if (s.links.get(link.key) === link) s.links.delete(link.key);
  link.pc.close();
}

async function handle(s: Session, link: Link, msg: P2PGroupCallInboundSignal): Promise<void> {
  const pc = link.pc;
  if (msg.signalType === "candidates") {
    // One BUNDLE transport: every candidate is the first section's.
    for (const candidate of msg.candidates ?? []) await pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {});
    return;
  }
  if (msg.signalType === "answer") {
    if (link.offerer && msg.sdp) await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
  } else if (link.offerer) {
    if (msg.signalType === "restart") await offer(s, link, true);
    return;
  } else {
    if (!msg.sdp) return;
    await pc.setRemoteDescription({ type: "offer", sdp: msg.sdp });
    await attach(s, link);
    link.sent = false;
    await pc.setLocalDescription(await pc.createAnswer());
    await sendDescription(s, link, "answer");
  }
  await scaleCamera(s);
  s.refresh();
}

function onSignal(s: Session, msg: P2PGroupCallInboundSignal): void {
  const port = s.port();
  if (s.ended || msg.from === port.myKey || (msg.toSessionId && msg.toSessionId !== s.id)) return;
  let link = s.links.get(msg.from);
  if (msg.signalType === "bye") {
    if (link?.sessionId === msg.fromSessionId) drop(s, link);
    s.refresh();
    return;
  }
  if (link && link.sessionId !== msg.fromSessionId) {
    // Another session of theirs (a rejoin): only its offer replaces the connection.
    if (msg.signalType !== "offer") return;
    drop(s, link);
    link = undefined;
  }
  if (!link) {
    if (msg.signalType !== "offer" || port.myKey < msg.from) return;
    const peer = meshPeers(port).find((p) => p.key === msg.from && p.sessionId === msg.fromSessionId);
    if (!peer) {
      s.offers.set(msg.from, msg);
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
  for (const link of [...s.links.values()]) {
    if (!wanted.some((p) => p.key === link.key && p.sessionId === link.sessionId)) drop(s, link);
  }
  for (const peer of wanted) {
    if (s.links.has(peer.key)) continue;
    if (port.myKey < peer.key) {
      openLink(s, peer, true);
      continue;
    }
    const early = s.offers.get(peer.key);
    if (early?.fromSessionId !== peer.sessionId) continue;
    s.offers.delete(peer.key);
    onSignal(s, early);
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
  const now = Date.now();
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
  port.sendPresence({ action: "leave", ...presenceOf(s) });
  if (s.local[SCREEN] && s.screenEnded) s.local[SCREEN].removeEventListener("ended", s.screenEnded);
  for (const track of new Set([...s.local, s.micTrack])) track?.stop();
  for (const meter of s.meters.values()) meter?.stop();
  s.meters.clear();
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

  useEffect(() => {
    if (!joined) return;
    let live = true;
    const first = latest.current!;
    const s: Session = {
      id: sessionId(), config: callRtcConfig(first.iceServers ?? [], { relayOnly: first.relayOnly === true }), ended: false,
      local: [null, null, null, null], micTrack: null, links: new Map(), offers: new Map(), meters: new Map(), heardAt: new Map(),
      speaking: new Set(), activeSpeaker: null, screenEnded: null, screenAsking: false, cameraAsking: false, micAsking: null, port: () => latest.current!, refresh: () => {},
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
    s.refresh = () => {
      if (live && !s.ended) setState(snapshot(s));
    };
    const stop = first.subscribeSignals((msg) => onSignal(s, msg));
    first.sendPresence({ action: "join", ...presenceOf(s) });
    setStatus("connected");
    setJoinAsking(true);
    reconcile(s);
    s.refresh();
    const beat = setInterval(() => announce(s), HEARTBEAT_MS);
    const ears = setInterval(() => listen(s), LISTEN_MS);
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
      stop();
      clearInterval(beat);
      clearInterval(ears);
      endSession(s);
      if (session.current === s) session.current = null;
    };
  }, [joined, myKey, relayOnly]);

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
    // Opened before the one it had stops: a device that will not open leaves the call with the old one.
    const track = await capture(kind, deviceId ? { exact: deviceId } : DEFAULT_DEVICE);
    if (s.ended) return track.stop();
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

  return { ...state, status, error, removedByAdmin: false, joinedElsewhere: false, joinAsking, toggleMic, toggleCamera, toggleScreen, switchMicrophone, switchCamera, leave };
}
