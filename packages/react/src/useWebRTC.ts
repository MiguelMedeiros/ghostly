import { useState, useRef, useEffect, useCallback, useSyncExternalStore } from "react";
import {
  callRtcConfig,
  extractParamsFromSdp,
  buildSdpFromSignal,
  parseCallSignal,
  answersOffer,
  BURST_RING_MS,
  CALL_SIGNAL_MAX_AGE_MS,
  callSignalHeardAt,
  QUICK_REDIAL_MS,
  keepsToRelays,
  sdpHasCandidates,
  signalHasVideo,
  traceLink,
  waitForIceGathering,
  type CallState,
  type CallSignal,
  type CallEventType,
  type CallMedia,
  type CallAudioMix,
  type CallIceServer,
} from "@ghostly/core";
import { endOtherCalls, otherCallOn as anotherCallOn, setCallOn, setRingingIn, subscribeCalls } from "./callRegistry";
import { captureScreen, mixWithWebAudio } from "./screenCapture";

/** What a peer can put on the video lane of a call. */
export type Picture = "camera" | "screen";

interface UseWebRTCParams {
  incomingCallSignal: string | null;
  /**
   * Goes up each time another page on this engine (an extension tab) answers or declines the call ringing in this chat:
   * the ring stops here, with no line and no signal of its own, which that page wrote and sent.
   */
  callHandledElsewhere?: number;
  publishCallSignal: (signal: string | null) => void;
  /**
   * The contact's offer of `ts` was kept as missed here, with no ring (QUICK_REDIAL_MS): told so that what waits on a call
   * ringing (a handoff of the profile) does not wait on it.
   */
  offerHeld?: (ts: number) => void;
  setFastPoll: (fast: boolean) => void;
  /**
   * A line for the chat. `call`, on the lines a call has one of on this side (its ring, its miss): the time of the offer
   * it rang with, the same when that offer is heard again (the app reopened while it rang), so its line is not added twice.
   * Returns the line's id, for `removeCallEventMessage`.
   */
  addCallEventMessage?: (type: CallEventType, hasVideo: boolean, duration?: number, call?: number) => string | void;
  /**
   * Takes a line back out of the chat, by the id `addCallEventMessage` gave: our call's "call started" when the
   * contact's offer won a glare, so this chat keeps the winning call's lines only, as the contact's does.
   */
  removeCallEventMessage?: (id: string) => void;
  /** Called when a call could not be placed or answered, e.g. the microphone was denied. */
  onError?: (error: unknown) => void;
  /** Where the media comes from, when not the browser's own WebRTC (Ghostly Desktop on Linux). */
  media?: CallMedia | null;
  /** The profile's own ICE servers (a TURN relay), tried after the apps' STUN servers. */
  iceServers?: readonly CallIceServer[];
  /**
   * "Hide my IP from contacts": the call goes through the TURN server in `iceServers` only (`callRtcConfig`), and its
   * signals carry relay candidates only. A call that finds no relay candidate fails (`relay`), it never goes direct;
   * media that cannot keep to relays (`CallMedia.keepsToRelays`) places and answers no call (`relayOnly`).
   */
  relayOnly?: boolean;
  /**
   * Each request for the microphone or camera shows the system's own dialog for each device in it, whatever was
   * answered before, and a request for both is refused whole when either is (the Android app's WebView). A video call
   * then asks the microphone alone and the camera alone: one dialog each, and a refused microphone is never asked twice
   * for one tap (Android's second "Don't allow" blocks it for good).
   */
  asksEachAlone?: boolean;
  /**
   * How many candidates a signal carries: `PAIRED_CALL_CANDIDATES` on a chat session, whose frames have room for
   * every path; a compatibility chat's DHT record keeps the default (one host, one server reflexive).
   */
  maxCandidates?: number;
  /**
   * The microphone and camera this profile chose, read each time the call asks for one (a `deviceId` constraint;
   * `ideal` falls back to the default when the device is gone). Not for a `media` that does not choose devices.
   */
  devices?: () => { audio?: ConstrainDOMString; video?: ConstrainDOMString };
  /**
   * The chat's own id: what this chat knows of its contact's last missed call (QUICK_REDIAL_MS) is kept under it past
   * this hook's mount (`missedAtByChat`). Left out, it lasts as long as the hook.
   */
  chatId?: string;
}

/**
 * When each chat's contact's last call was missed (`lastMissedAtRef`), by chat id. A chat off screen is loaded only for
 * its call and let go as it ends: the next call of a burst loads it anew, and its hook would know nothing of the one
 * just missed and ring again, at every call of a ring-and-hang-up loop while the person is anywhere but that chat.
 */
const missedAtByChat = new Map<string, number>();

/** The browser's own WebRTC and capture. */
const browserMedia: CallMedia = {
  restartsIce: true,
  keepsToRelays: true,
  createPeerConnection: (config) => new RTCPeerConnection(config),
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  getDisplayMedia: (options) => navigator.mediaDevices.getDisplayMedia(options),
  mixAudio: mixWithWebAudio,
};

/** How long a failed screen share stays explained in the call window. */
export const SCREEN_SHARE_ERROR_MS = 8000;

/**
 * A picker refused faster than this was never shown to anyone: the system or the browser said no by itself
 * (macOS with Screen Recording off for the app), which is worth explaining, unlike a person closing the picker.
 */
const REFUSED_WITHOUT_PICKER_MS = 300;

/**
 * An answered call whose connection fails before it ever connected waits this long for the caller's next offer
 * before it gives up. A headless Ghostly (libdatachannel 0.24.5) can refuse a good answer and fail the handshake with
 * it (packages/cli/src/calls/manager.ts, `redial`); it then offers again on a new connection, where the same race can
 * refuse the answer again.
 */
export const RESTART_GRACE_MS = 8000;

/** How many times an answered call starts over on the caller's newer offer: the headless CLI's `MAX_REDIALS`. */
export const MAX_RESTARTS = 4;

/**
 * An unanswered call rings this long (WISP 601, "Ringing"): the caller then hangs up and says "No answer"; the side
 * it rang stops ringing on its own and keeps a "Missed call" line. The headless CLI's `RING_MS` is the same.
 */
export const RING_MS = 60_000;

/** A call that comes this soon after a missed one that barely rang is kept as missed (@ghostly/core). */
export { BURST_RING_MS, QUICK_REDIAL_MS };

/** How long "No answer" stays on the caller's screen. */
export const NO_ANSWER_SHOWN_MS = 6000;

/** How long the reason a microphone or camera could not be used stays on screen. */
export const MEDIA_PROBLEM_SHOWN_MS = 8000;

/**
 * Why a call could not use the microphone or camera: refused (by the person, the browser or the system), or none to
 * use. Or, with "Hide my IP from contacts" on, why it could not start: `relay`, the TURN server gave no relay
 * candidate (it did not answer); `relayOnly`, this app's call media cannot keep a call to the relay. `relayOnlyNow`:
 * the setting was turned on during a call whose connection had a direct path, which ended it.
 */
export type MediaProblem = "denied" | "unavailable" | "relay" | "relayOnly" | "relayOnlyNow";

/**
 * Which of them a `MediaProblem` of the microphone or camera was about. A video call whose camera alone cannot be used
 * goes on as a voice call (`camera`); one whose microphone cannot fails (`mic`, or `both` when the browser says the
 * camera is refused too).
 */
export type MediaProblemOf = "mic" | "camera" | "both";

/** Whether the browser says the camera is refused, without asking anyone (the Permissions API): false where it cannot tell. */
async function cameraRefused(): Promise<boolean> {
  try {
    return (await navigator.permissions?.query({ name: "camera" as PermissionName }))?.state === "denied";
  } catch {
    return false;
  }
}

/** What a failed call start means for the person, or null when the failure was not the microphone's, camera's or relay's. */
export function mediaProblem(error: unknown): MediaProblem | null {
  if (error instanceof CallRelayError) return error.problem;
  const { name } = (error ?? {}) as { name?: unknown };
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
    case "PermissionDeniedError":
      return "denied";
    case "NotFoundError":
    case "NotReadableError":
    case "OverconstrainedError":
    case "DevicesNotFoundError":
    case "TrackStartError":
      return "unavailable";
    default:
      return null;
  }
}

/**
 * A new connection that has not found a single candidate by then has stalled: Chromium, rarely and under load, leaves
 * one gathering with nothing to show for it, forever (the matrix's "Connecting..." calls, e2e-full 36677963444). Its
 * offer or answer would reach nobody, and nobody would reach it, so neither side's ICE would ever fail either. A new
 * connection is made in its place, up to `GATHER_ATTEMPTS` in all.
 */
export const GATHER_STALL_MS = 4000;
/** A TURN server's candidate in a description: the only kind a call's signal carries while "Hide my IP from contacts" is on. */
const RELAY_CANDIDATE = /^a=candidate:\S+ \d+ udp \d+ \S+ \d+ typ relay( |$)/im;
export const GATHER_ATTEMPTS = 3;
/**
 * An offer or an answer with its host candidates waits this long at most for a server reflexive one, not the 10 s
 * cap: a STUN server that answers does in tens of milliseconds, and one that never does (UDP to it blocked, as on many
 * office, school and hotel networks) made every call ring about 10 s late and connect about 10 s after Answer. The
 * chats' data link bounds its offers the same way (`OFFER_HOST_GATHER_MS`).
 */
export const HOST_GATHER_MS = 2000;

/**
 * A call answered (or whose answer came) that has not connected by then ends, and says so: ICE normally connects in
 * well under a second, or fails by itself within about 30 s; a call that does neither would say "Connecting..." forever.
 */
export const CONNECT_TIMEOUT_MS = 45_000;

/**
 * Reconnecting (WISP 601): a connected call whose path is lost (a network change: Wi-Fi to mobile data, a VPN going
 * up) restarts ICE on its own connection instead of ending, when both sides said they can (`x` on the offer and the
 * answer). The side whose offer was answered sends the restart offers (`r`); the other answers them.
 *
 * ICE that says "disconnected" often comes back by itself: the restart waits this long for that.
 */
export const ICE_DISCONNECT_GRACE_MS = 3000;
/** A call whose path has not come back this long after it was lost ends, as a failed connection ended it before. */
export const RECONNECT_TIMEOUT_MS = 30_000;
/**
 * While the path is still lost, ICE restarts again this long after the last restart offer: the new network may not
 * have been up yet when that one gathered its candidates, or its answer never came.
 */
export const ICE_RESTART_RETRY_MS = 8000;
/** A restart's description waits this long for its candidates. */
export const ICE_RESTART_GATHER_MS = 5000;

/** No connection found a way to reach anyone: the call is ended rather than left saying "Connecting...". */
export class CallUnreachableError extends Error {
  constructor(message = "The call could not reach the network") {
    super(message);
    this.name = "CallUnreachableError";
  }
}

/** "Hide my IP from contacts" kept the call from starting: see `MediaProblem`. */
export class CallRelayError extends CallUnreachableError {
  constructor(readonly problem: "relay" | "relayOnly") {
    super(problem === "relay" ? "Your relay did not answer" : "Calls are off while Hide my IP is on");
    this.name = "CallRelayError";
  }
}

/**
 * What to tell the person when sharing the screen failed, or null when there is nothing to tell: closing the
 * picker, or saying no to it, is a choice and not an error.
 */
export function screenShareErrorMessage(error: unknown, elapsedMs = Infinity): string | null {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  switch (name) {
    case "NotAllowedError":
      // Chromium says "Permission denied by system" when the OS refused; WebKit refuses without a word, at once.
      return /system/i.test(String(message ?? "")) || elapsedMs < REFUSED_WITHOUT_PICKER_MS
        ? "Screen sharing is blocked. Allow screen recording for this app in your system's privacy settings."
        : null;
    case "NotFoundError":
      return "There is no screen to share";
    case "NotSupportedError":
    case "TypeError":
      return "Screen sharing is not available here";
    default:
      return "Could not share the screen. Try again.";
  }
}

/** Lets a shared screen's sound go: its mix with the voice closed, its capture stopped. Safe to call twice. */
function letScreenSoundGo(ref: { current: { sound: MediaStreamTrack; mix: CallAudioMix } | null }): void {
  const held = ref.current;
  ref.current = null;
  held?.mix.close();
  held?.sound.stop();
}

/** The video section of the call, once the peers agreed on one. */
function videoTransceiver(pc: RTCPeerConnection): RTCRtpTransceiver | undefined {
  return pc.getTransceivers().find((t) => t.receiver.track.kind === "video" && t.mid !== null);
}

/** The audio section of the call. */
function audioTransceiver(pc: RTCPeerConnection): RTCRtpTransceiver | undefined {
  return pc.getTransceivers().find((t) => t.receiver.track.kind === "audio" && t.mid !== null);
}

/**
 * A device request that got nothing (a picker closed, a device refused or gone) gives the turn back to the one asked
 * before it, still opening: that one was what the person wanted, and a failed later one does not replace it.
 */
function yieldRequest(counter: { current: number }, request: number): void {
  if (counter.current === request) counter.current = request - 1;
}

/**
 * Why a call ended, in the diagnostic log (`link {"me":"call","step":"call-end",…}`, the Desktop's log file, or the
 * console where link traces are on): a hang-up here or from the contact, a connection that failed (its ICE and
 * connection states), or the chat unloaded mid-call. A call that ends by itself is otherwise silent.
 */
function traceCallEnd(why: string, detail: Record<string, unknown> = {}): void {
  traceLink("call", "call-end", { why, ...detail });
}

/** The states in which this chat's call is on (placed or answered), for the app's one call at a time. */
const ON_A_CALL: ReadonlySet<CallState> = new Set<CallState>(["offering", "answering", "connecting", "connected"]);

/** Capture from exactly this device, or from the default (null). */
const exactly = (deviceId: string | null): MediaTrackConstraints | true => (deviceId ? { deviceId: { exact: deviceId } } : true);

/** Milliseconds since `tick` (a `performance.now()`), none without one: a call's length. */
const lastedSince = (tick: number | null): number | undefined => (tick === null ? undefined : Math.round(performance.now() - tick));

export function useWebRTC({
  incomingCallSignal,
  callHandledElsewhere,
  publishCallSignal,
  offerHeld,
  setFastPoll,
  addCallEventMessage,
  removeCallEventMessage,
  onError,
  media,
  iceServers,
  relayOnly,
  asksEachAlone,
  maxCandidates,
  devices,
  chatId,
}: UseWebRTCParams) {
  const iceServersRef = useRef(iceServers);
  iceServersRef.current = iceServers;
  const relayOnlyRef = useRef(relayOnly === true);
  relayOnlyRef.current = relayOnly === true;
  const asksEachAloneRef = useRef(asksEachAlone === true);
  asksEachAloneRef.current = asksEachAlone === true;
  const maxCandidatesRef = useRef(maxCandidates);
  maxCandidatesRef.current = maxCandidates;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const mediaRef = useRef<CallMedia>(media ?? browserMedia);
  mediaRef.current = media ?? browserMedia;
  const devicesRef = useRef(devices);
  devicesRef.current = media && !media.choosesDevices ? undefined : devices;

  /** What to capture `kind` from: the chosen device, or whatever the default is. */
  const captureFrom = useCallback((kind: "audio" | "video"): MediaTrackConstraints | true => {
    const deviceId = devicesRef.current?.()[kind];
    return deviceId ? { deviceId } : true;
  }, []);

  const [callState, setCallState] = useState<CallState>("idle");
  /** This chat's key among the app's calls (`callRegistry`): a second call answered elsewhere ends this one. */
  const [callKey] = useState(() => Symbol("call"));
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  /** What we are sending on the video lane, if anything. */
  const [picture, setPictureState] = useState<Picture | null>(null);
  /** What the peer says it is sending on it. */
  const [remotePicture, setRemotePicture] = useState<Picture | null>(null);
  /** The contact's offer that rang last (`ringOffer`): what a ringing call is, whatever they send while it rings. */
  const [rangOffer, setRangOffer] = useState<CallSignal | null>(null);
  /** Whether the call negotiated a video lane we may send on, camera or screen. */
  const [videoLaneOpen, setVideoLaneOpen] = useState(false);
  const [callStartedAt, setCallStartedAt] = useState<number | null>(null);
  /** When the call connected, by the device's clock (`callStartedAt`); also whether it has (a call that reconnects keeps it). */
  const callStartedAtRef = useRef<number | null>(null);
  /**
   * The same moment on the monotonic clock (`performance.now()`), for the call's length: the time it lasted, whatever the
   * device's clock does meanwhile. From the wall clock, a phone fixing its time an hour ahead mid-call left "(1 h 0 min)"
   * in the chat for a 7 s call, and a clock set back a negative length.
   */
  const callStartedTickRef = useRef<number | null>(null);
  /** Why the last attempt to share the screen failed, for a few seconds. */
  const [screenShareError, setScreenShareErrorState] = useState<string | null>(null);
  /** Our call rang out unanswered, for a few seconds (`NO_ANSWER_SHOWN_MS`). */
  const [noAnswer, setNoAnswer] = useState(false);
  /** Our call's offer went out: it rings the contact (and RING_MS counts) from then, not while a permission prompt is open. */
  const [offerOut, setOfferOut] = useState(false);
  /**
   * The microphone or camera a call asked for could not be used, and why, for a few seconds (`MEDIA_PROBLEM_SHOWN_MS`).
   * `id` is new at each time: a call refused again while the reason shows is a new notice, with its whole time.
   */
  const [mediaProblemShown, setMediaProblemShownState] = useState<{ problem: MediaProblem; id: number } | null>(null);
  const mediaProblemIdRef = useRef(0);
  const setMediaProblemShown = useCallback((problem: MediaProblem) => {
    setMediaProblemShownState({ problem, id: ++mediaProblemIdRef.current });
  }, []);
  /** Whether that was the microphone, the camera or both. */
  const [mediaProblemOf, setMediaProblemOf] = useState<MediaProblemOf>("both");
  /** Tells the person why a call could not use the microphone or camera, when that is what `error` was. */
  const showMediaProblem = useCallback((error: unknown) => {
    const problem = mediaProblem(error);
    if (problem) setMediaProblemShown(problem);
  }, [setMediaProblemShown]);
  /**
   * Our last call never connected because ICE found no path to the contact: it failed, or did not connect in time, or
   * found no candidate at all (`showNoPath`), or the contact's side said it could not (`r: "u"`) after the answer. A
   * VPN or firewall that blocks UDP (or lets only TCP 443 out), on either side, does that; a TURN server on 443 gets a
   * call through. Shown until dismissed or the next call starts.
   */
  const [noPath, setNoPath] = useState(false);
  const dismissNoPath = useCallback(() => setNoPath(false), []);
  /**
   * A call (started, or answered) whose connections found no candidate at all: WebRTC gets nothing out of this network
   * (a VPN or a browser policy that allows proxied UDP only), on a device whose chat is live. Not "Hide my IP": its
   * relay has a problem of its own (`MediaProblem`).
   */
  const showNoPath = useCallback((error: unknown) => {
    if (error instanceof CallUnreachableError && !(error instanceof CallRelayError)) setNoPath(true);
  }, []);
  /**
   * With "Hide my IP from contacts" on, a call needs media whose connections keep to the relay: one that would gather
   * this device's own addresses (`CallMedia.keepsToRelays` unset) makes no call at all.
   * Asked before the microphone is.
   */
  const assertKeepsToRelays = useCallback(() => {
    if (relayOnlyRef.current && !mediaRef.current.keepsToRelays) throw new CallRelayError("relayOnly");
  }, []);

  /**
   * The microphone a video call holds while its camera is asked for alone (`asksEachAlone`): the call can end while
   * Android's dialog is up (or the chat goes away), and the microphone goes then, not once the dialog is answered.
   */
  const askingCameraRef = useRef<MediaStream | null>(null);

  /**
   * The microphone, and the camera for a video call, in one request. A camera refused or missing does not keep the call
   * from starting or being answered: the microphone is asked alone, and the call goes on as a voice call that says why
   * the camera is off (`cameraError`); the camera can still be turned on later. A microphone refused or missing fails
   * the call, as before, and the note names it. Where each device is asked alone (`asksEachAlone`), the microphone is
   * asked first and the camera after it, each once.
   */
  const captureForCall = useCallback(
    async (withVideo: boolean, cancelled: () => boolean): Promise<{ stream: MediaStream; cameraError?: unknown }> => {
      const audio = captureFrom("audio");
      if (withVideo && asksEachAloneRef.current) {
        let stream: MediaStream;
        try {
          stream = await mediaRef.current.getUserMedia({ audio, video: false });
        } catch (error) {
          setMediaProblemOf("mic");
          throw error;
        }
        if (cancelled()) return { stream };
        askingCameraRef.current = stream;
        try {
          const camera = await mediaRef.current.getUserMedia({ audio: false, video: captureFrom("video") });
          camera.getVideoTracks().forEach((track) => stream.addTrack(track));
          return { stream };
        } catch (error) {
          if (!cancelled() && mediaProblem(error)) return { stream, cameraError: error };
          stream.getTracks().forEach((track) => track.stop());
          setMediaProblemOf("both");
          throw error;
        } finally {
          if (askingCameraRef.current === stream) askingCameraRef.current = null;
        }
      }
      try {
        return { stream: await mediaRef.current.getUserMedia({ audio, video: withVideo && captureFrom("video") }) };
      } catch (error) {
        if (!withVideo || cancelled() || !mediaProblem(error)) {
          setMediaProblemOf(withVideo ? "both" : "mic");
          throw error;
        }
        try {
          return { stream: await mediaRef.current.getUserMedia({ audio, video: false }), cameraError: error };
        } catch (micError) {
          const both = mediaProblem(micError) === "denied" && mediaRef.current === browserMedia && (await cameraRefused());
          setMediaProblemOf(both ? "both" : "mic");
          throw micError;
        }
      }
    },
    [captureFrom],
  );

  /** The id of the note shown last that the camera is off (`showCameraOff`): the camera coming on takes it away. */
  const cameraOffShownRef = useRef(0);
  /** A video call went on without the camera (`captureForCall`): the person is told why it is off. */
  const showCameraOff = useCallback((error: unknown) => {
    setMediaProblemOf("camera");
    if (!mediaProblem(error)) return;
    showMediaProblem(error);
    cameraOffShownRef.current = mediaProblemIdRef.current;
  }, [showMediaProblem]);

  /**
   * The system paused our microphone in a call (its track is muted, not by the person): an iPhone or iPad does this
   * to a Home Screen web app while its screen is locked or another app is in front. Nothing is sent while it lasts.
   */
  const [micPaused, setMicPaused] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const lastProcessedSignalRef = useRef<number>(0);
  const callStateRef = useRef<CallState>("idle");
  const pendingOfferRef = useRef<CallSignal | null>(null);
  /**
   * When the contact's last call was missed here, on the monotonic clock (`performance.now()`), if it barely rang
   * (QUICK_REDIAL_MS); null otherwise. On the wall clock, one set back after it would hold back the contact's next call
   * however late it came. Set with `setMissedAt`, which keeps it for the chat's next mount (`missedAtByChat`).
   */
  const lastMissedAtRef = useRef<number | null>(chatId ? (missedAtByChat.get(chatId) ?? null) : null);
  const setMissedAt = useCallback((at: number | null) => {
    lastMissedAtRef.current = at;
    if (!chatId) return;
    if (at === null) missedAtByChat.delete(chatId);
    else missedAtByChat.set(chatId, at);
  }, [chatId]);
  /** When the contact's call began to ring here, on the monotonic clock (BURST_RING_MS). */
  const ringingSinceRef = useRef(0);
  /** The ringing call's "Incoming call" line: a newer offer of the contact's that takes the call's place takes it out. */
  const receivedLineRef = useRef<string | null>(null);
  /**
   * The contact's last call held back here (QUICK_REDIAL_MS) until its hang-up: its offer, when it was heard (on the
   * monotonic clock), its missed line.
   */
  const heldOfferRef = useRef<{ signal: CallSignal; at: number; line: string | null } | null>(null);
  const hangupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const myOfferTimestampRef = useRef<number>(0);
  /**
   * When our offer went out, on this device's clock. Its `ts` (`stamp`) may be a little ahead of that clock: when a
   * contact's signal was heard here (`at`) is held against this one.
   */
  const myOfferAtRef = useRef<number>(0);
  /** Our published offer's DTLS fingerprint: with its timestamp, what decides who rings when both call at once. */
  const myOfferFingerprintRef = useRef<string>("");
  /** Whether a picture was on at any point, which is what the chat log calls a video call. */
  const callHadVideoRef = useRef<boolean>(false);
  const callConnectedEventFiredRef = useRef<boolean>(false);
  const pictureRef = useRef<Picture | null>(null);
  /** What we were showing before the screen took the lane, to go back to when sharing stops. */
  const pictureBeforeShareRef = useRef<Picture | null>(null);
  /** A share is being started or stopped: the picker may be open. */
  const shareBusyRef = useRef(false);
  /** The shared screen's sound and its mix with the voice, on the audio sender while the screen is shared. */
  const screenSoundRef = useRef<{ sound: MediaStreamTrack; mix: CallAudioMix } | null>(null);
  const [screenSound, setScreenSound] = useState(false);
  /** Counts the picture changes asked for: one whose camera or screen opens after a later one was asked is dropped. */
  const pictureRequestRef = useRef(0);
  /** The same for the microphone switches: one that opens after a later one was picked is dropped. */
  const microphoneRequestRef = useRef(0);
  const screenShareErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The offer we answered and whether we answered with the camera. */
  const answeredRef = useRef<{ offer: CallSignal; withVideo: boolean } | null>(null);
  /**
   * Whether the connection itself (ICE and DTLS) came up. ICE alone is what the call window calls connected, and a
   * headless caller answers our ICE checks before it even has our answer; only this says the media really flows.
   */
  const mediaUpRef = useRef(false);
  /** How many times this call started over on a caller's newer offer: a failure after the last (MAX_RESTARTS) is final. */
  const restartsRef = useRef(0);
  /** The id of our call's "call started" line, while it rings: a glare it loses takes the line back out. */
  const startedLineRef = useRef<string | null>(null);
  /** The wait for a second offer after the answered call's connection failed (`RESTART_GRACE_MS`). */
  const restartGraceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** The connected call lost its path and waits for it, or is getting it back (see ICE_DISCONNECT_GRACE_MS): "Reconnecting...". */
  const [reconnecting, setReconnecting] = useState(false);
  const reconnectingRef = useRef(false);
  /** The contact's offer or answer said it restarts ICE (`x`), and its DTLS fingerprint: a restart keeps it. */
  const peerRestartsRef = useRef(false);
  const peerFingerprintRef = useRef("");
  /** Ends the call when the path has not come back (`RECONNECT_TIMEOUT_MS`). */
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The wait before a restart while ICE only says "disconnected", and the wait before the next restart. */
  const disconnectGraceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Our latest restart offer's `ts` while its answer is awaited (0: none). */
  const restartOfferRef = useRef(0);
  /**
   * The `ts` of what this side says next (`stamp`): now, or 1 ms after the last thing it said. The contact takes only a
   * signal later than the last one it heard from this side (WISP 601, Time): one dated by a clock set back since was
   * dropped there, so Cancel left the call ringing and the next call did not ring. A clock set back by more than a
   * contact takes ahead of its own (CALL_SIGNAL_MAX_AGE_MS: a signal read from the call record carries no `at`, and is
   * taken only that close to the reader's clock) was the wrong one: dated after it, every signal would be refused.
   */
  const lastSentRef = useRef(0);
  const stamp = useCallback(() => {
    const now = Date.now(), last = lastSentRef.current;
    return (lastSentRef.current = last >= now && last - now < CALL_SIGNAL_MAX_AGE_MS ? last + 1 : now);
  }, []);
  /** A restart offer is being made. */
  const restartBusyRef = useRef(false);
  /** The restart offers being answered, one after the other. */
  const restartAnswersRef = useRef<Promise<void>>(Promise.resolve());
  /** The latest `restartIce`, for the connection's handlers and timers. */
  const restartIceRef = useRef<() => Promise<void>>(async () => {});
  /** Ends the call as its connection's failure ends it, for the current connection. */
  const giveUpRef = useRef<() => void>(() => {});

  const setScreenShareError = useCallback((message: string | null) => {
    if (screenShareErrorTimerRef.current) clearTimeout(screenShareErrorTimerRef.current);
    screenShareErrorTimerRef.current = message ? setTimeout(() => setScreenShareErrorState(null), SCREEN_SHARE_ERROR_MS) : null;
    setScreenShareErrorState(message);
  }, []);

  const setPicture = useCallback((next: Picture | null) => {
    pictureRef.current = next;
    setPictureState(next);
  }, []);

  /** The latest `hangUp`, for what runs before it is defined or outlives a render. */
  const hangUpRef = useRef<(sendSignal?: boolean, addEndMessage?: boolean, unreachable?: boolean) => void>(() => {});

  const updateCallState = useCallback((state: CallState) => {
    callStateRef.current = state;
    setCallState(state);
    if (state === "offering" || state === "incoming") {
      setNoPath(false);
      // So does why the last call could not use the microphone or camera: the call that rings in (the contact calling
      // back after it failed) or is placed is not that call. Kept, it showed over the ringing call and in its window once
      // answered, and the chat took that call's end for the failed one's (nothing said; its title under the lock screen).
      // This call's own refusal, or its camera's, comes after (`captureForCall`) and shows.
      setMediaProblemShownState(null);
    }
    // "No answer" is about our last call, for a few seconds: a call that rings in (the contact calling back) or starts
    // meanwhile is not that call, so it goes now, its timer with it. Kept, it showed over the ringing call, and the
    // chat took that call's end for one its notice already said (nothing said; "No answer" under the lock screen).
    if (state !== "idle") setNoAnswer(false);
    // One call at a time (WISP 601, "On a call already"): answering a call in another chat hangs this one up, as its
    // person would, so the contact is told and both chats keep the end line.
    setCallOn(callKey, ON_A_CALL.has(state) ? () => { traceCallEnd("answered-another", { state: callStateRef.current }); hangUpRef.current(true, true); } : null);
    // A call ringing in is not on (the rule above), but it holds the device: a handoff now would lose it.
    setRingingIn(callKey, state === "incoming");
  }, [callKey]);

  /**
   * Which call attempt is current. Hanging up (or any cleanup) moves it on, so a start or an answer
   * still waiting for the camera or for ICE finds out it was cancelled: it lets go of what it got and
   * sends nothing, instead of ringing someone for a call that no longer exists.
   */
  const attemptRef = useRef(0);

  const addCallEventMessageRef = useRef(addCallEventMessage);
  addCallEventMessageRef.current = addCallEventMessage;

  /**
   * The call could not connect: the chat says so ("call_failed") and the call ends. `tell` hangs up with the reason
   * (`r: "u"`), so the contact's side ends with the same line instead of ringing or saying "Connecting..." on.
   */
  const couldNotConnect = useCallback((tell: boolean) => {
    addCallEventMessageRef.current?.("call_failed", callHadVideoRef.current);
    hangUpRef.current(tell, false, true);
  }, []);

  /** Our answered call's media never came up, and it has starts over left (MAX_RESTARTS): a caller's newer offer restarts it. */
  const restartable = useCallback(
    () => !!answeredRef.current && !mediaUpRef.current && restartsRef.current < MAX_RESTARTS && (callStateRef.current === "connecting" || callStateRef.current === "connected"),
    [],
  );

  const clearRestartGrace = useCallback(() => {
    if (restartGraceRef.current) clearTimeout(restartGraceRef.current);
    restartGraceRef.current = null;
  }, []);

  /** The path is back, or the call is over: nothing waits to restart ICE or to end the call any more. */
  const clearReconnect = useCallback(() => {
    for (const timer of [reconnectTimerRef, disconnectGraceRef, restartRetryRef]) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    }
    if (reconnectingRef.current) {
      reconnectingRef.current = false;
      setReconnecting(false);
    }
  }, []);

  /** Whether the call is up: connected, and its media flowed. */
  const callUp = useCallback(() => mediaUpRef.current && callConnectedEventFiredRef.current && callStateRef.current === "connected", []);

  /**
   * Whether this call restarts ICE when its path is lost: both sides said they can, and the call is up. With a contact
   * that does not (an older app, the headless CLI), or before the call connected, a failed connection ends the call
   * as before.
   */
  const reconnects = useCallback(() => !!mediaRef.current.restartsIce && peerRestartsRef.current && callUp(), [callUp]);

  const cleanupConnection = useCallback(() => {
    attemptRef.current++;
    clearRestartGrace();
    clearReconnect();
    restartOfferRef.current = 0;
    peerRestartsRef.current = false;
    peerFingerprintRef.current = "";
    answeredRef.current = null;
    restartsRef.current = 0;
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      localStreamRef.current = null;
    }
    askingCameraRef.current?.getTracks().forEach((t) => t.stop());
    askingCameraRef.current = null;
    letScreenSoundGo(screenSoundRef);
    setScreenSound(false);

    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }

    setLocalStream(null);
    setRemoteStream(null);
    setIsMuted(false);
    setPicture(null);
    setRemotePicture(null);
    setVideoLaneOpen(false);
    pictureBeforeShareRef.current = null;
    setScreenShareError(null);
    setCallStartedAt(null);
    callStartedAtRef.current = null;
    callStartedTickRef.current = null;
  }, [setPicture, setScreenShareError, clearRestartGrace, clearReconnect]);

  /** The lane is open once both sides have described it and our half may send. */
  const refreshVideoLane = useCallback(() => {
    const pc = pcRef.current;
    const direction = pc ? videoTransceiver(pc)?.currentDirection : undefined;
    setVideoLaneOpen(!!direction?.includes("send"));
  }, []);

  /** Tells the peer what our picture is doing; theirs is the only way they can know. */
  const publishPicture = useCallback(
    (next: Picture | null) => {
      const signal: CallSignal = { t: "v", ts: stamp(), v: next ? 1 : 0 };
      if (next) signal.k = next === "screen" ? "s" : "c";
      publishCallSignal(JSON.stringify(signal));
    },
    [publishCallSignal, stamp],
  );

  const applyRemotePicture = useCallback((signal: CallSignal) => {
    const on = signalHasVideo(signal);
    if (on) callHadVideoRef.current = true;
    setRemotePicture(on ? (signal.k === "s" ? "screen" : "camera") : null);
  }, []);

  const createPeerConnection = useCallback(() => {
    assertKeepsToRelays();
    const pc = mediaRef.current.createPeerConnection(callRtcConfig(iceServersRef.current, { relayOnly: relayOnlyRef.current }));
    mediaUpRef.current = false;

    const connectedNow = () => {
      // The path of a call that was reconnecting is back.
      if (reconnectingRef.current) traceLink("call", "call-reconnected", {});
      clearReconnect();
      updateCallState("connected");
      refreshVideoLane();
      // Once: the clock of a call that reconnects goes on from where it was.
      if (callStartedAtRef.current === null) {
        callStartedAtRef.current = Date.now();
        callStartedTickRef.current = performance.now();
        setCallStartedAt(callStartedAtRef.current);
      }
      setFastPoll(false);
      if (!callConnectedEventFiredRef.current) {
        callConnectedEventFiredRef.current = true;
        addCallEventMessage?.("call_connected", callHadVideoRef.current);
      }
    };

    /**
     * The connected call lost its path. It says "Reconnecting..." and has RECONNECT_TIMEOUT_MS to get it back; the
     * side whose offer was answered restarts ICE: at once when ICE failed, after a short wait when it only says
     * "disconnected". A call that does not restart ICE (a contact that never said it can, as the headless CLI) says
     * so all the same while ICE says "disconnected", which often comes back by itself, and tries nothing. False when
     * the call ends here: one that is not up yet, or one that does not restart and whose ICE failed.
     */
    const pathLost = (now: boolean): boolean => {
      const restarts = reconnects();
      if (!restarts && (now || !callUp())) return false;
      if (!reconnectingRef.current) {
        reconnectingRef.current = true;
        setReconnecting(true);
        // A compatibility chat reads the contact's restart offer or answer on its next poll.
        if (restarts) setFastPoll(true);
        traceLink("call", "call-reconnecting", { ice: pc.iceConnectionState, connection: pc.connectionState, restarts: restarts && !answeredRef.current });
        reconnectTimerRef.current = setTimeout(() => { reconnectTimerRef.current = null; giveUpRef.current(); }, RECONNECT_TIMEOUT_MS);
      }
      // Nothing to try, or the contact's side placed the call: its restart offer is what this side waits for.
      if (!restarts || answeredRef.current) return true;
      if (now) {
        if (disconnectGraceRef.current) clearTimeout(disconnectGraceRef.current);
        disconnectGraceRef.current = null;
        // One already on its way (made, or awaiting its answer) is given its time: the retry follows it.
        if (!restartBusyRef.current && !restartRetryRef.current) void restartIceRef.current();
      } else if (!disconnectGraceRef.current && !restartBusyRef.current && !restartRetryRef.current) {
        disconnectGraceRef.current = setTimeout(() => { disconnectGraceRef.current = null; void restartIceRef.current(); }, ICE_DISCONNECT_GRACE_MS);
      }
      return true;
    };

    const failed = (closed = false) => {
      // An answered call whose media never came up waits for the caller's next offer (see RESTART_GRACE_MS), up to MAX_RESTARTS times.
      if (restartable()) {
        if (!restartGraceRef.current) restartGraceRef.current = setTimeout(() => { restartGraceRef.current = null; giveUp(); }, RESTART_GRACE_MS);
        return;
      }
      if (!closed && pathLost(true)) return;
      giveUp();
    };

    const giveUp = () => {
      if (pcRef.current !== pc) return;
      traceCallEnd("connection", { ice: pc.iceConnectionState, connection: pc.connectionState, connected: callConnectedEventFiredRef.current });
      // A connected call whose contact went away (a closed tab, a reload, a lost network) ends as a hang-up ends it:
      // with its line and its length in the chat. One that never connected could not: the chat says so.
      const connected = callConnectedEventFiredRef.current;
      if (connected) {
        addCallEventMessage?.("call_ended", callHadVideoRef.current, lastedSince(callStartedTickRef.current));
        callConnectedEventFiredRef.current = false;
      } else {
        addCallEventMessage?.("call_failed", callHadVideoRef.current);
        setNoPath(true);
      }
      cleanupConnection();
      updateCallState("idle");
      // The contact is told, as a hang-up tells it: its side may still say "Reconnecting..." (or wait for a restart
      // offer) and would send restart offers to a call that is over here. One that never connected says why (`r: "u"`).
      const signal: CallSignal = connected ? { t: "h", ts: stamp() } : { t: "h", ts: stamp(), r: "u" };
      publishCallSignal(JSON.stringify(signal));
      if (hangupTimerRef.current) clearTimeout(hangupTimerRef.current);
      hangupTimerRef.current = setTimeout(() => {
        publishCallSignal(null);
        hangupTimerRef.current = null;
      }, 5000);
      setFastPoll(false);
    };

    pc.ontrack = (event) => {
      setRemoteStream((prev) => {
        if (event.streams[0]) {
          return event.streams[0];
        }
        const stream = prev ?? new MediaStream();
        stream.addTrack(event.track);
        return stream;
      });
    };

    pc.onicecandidate = () => {};

    pc.oniceconnectionstatechange = () => {
      // A connection this call replaced (a second offer, see `restartAnswer`) has nothing more to say.
      if (pcRef.current !== pc) return;
      const state = pc.iceConnectionState;

      if (state === "connected" || state === "completed") connectedNow();
      else if (state === "disconnected") pathLost(false);
      else if (state === "failed" || state === "closed") failed(state === "closed");
    };

    pc.onconnectionstatechange = () => {
      if (pcRef.current !== pc) return;
      const state = pc.connectionState;

      if (state === "connected") {
        mediaUpRef.current = true;
        clearRestartGrace();
        if (callStateRef.current === "connecting" || callStateRef.current === "answering") connectedNow();
      } else if (state === "failed") {
        failed();
      }
    };

    pc.onsignalingstatechange = () => {};

    pcRef.current = pc;
    giveUpRef.current = giveUp;
    return pc;
  }, [updateCallState, setFastPoll, cleanupConnection, publishCallSignal, addCallEventMessage, refreshVideoLane, clearRestartGrace, restartable, clearReconnect, reconnects, callUp, assertKeepsToRelays, stamp]);

  /**
   * Makes the call's connection with `make` (its description set) and waits for its candidates (for a reflexive one
   * at most `HOST_GATHER_MS` once the host ones are in). One that finds none
   * (`GATHER_STALL_MS`) is closed and made again, up to `GATHER_ATTEMPTS` times; then the call cannot reach anyone
   * (`CallUnreachableError`). Null when the attempt was cancelled meanwhile.
   */
  const gathered = useCallback(async (make: () => Promise<RTCPeerConnection>, cancelled: () => boolean): Promise<RTCPeerConnection | null> => {
    for (let attempt = 1; ; attempt++) {
      const pc = await make();
      await waitForIceGathering(pc, undefined, { stallMs: GATHER_STALL_MS, hostBoundMs: HOST_GATHER_MS });
      if (cancelled()) return null;
      // While "Hide my IP from contacts" is on, only a relay candidate counts: it is all the signal carries.
      if (relayOnlyRef.current ? RELAY_CANDIDATE.test(pc.localDescription?.sdp ?? "") : sdpHasCandidates(pc.localDescription?.sdp)) return pc;
      // Its events are not ours any more: the next connection takes its place in pcRef.
      pcRef.current = null;
      pc.close();
      // While "Hide my IP from contacts" is on, only the TURN server gives candidates: none means it did not answer.
      if (attempt >= GATHER_ATTEMPTS) throw relayOnlyRef.current ? new CallRelayError("relay") : new CallUnreachableError();
    }
  }, []);

  /** What an offer or an answer says of our picture, and that this side restarts ICE when its media can. */
  const describeSelf = useCallback((): Pick<CallSignal, "v" | "k" | "x"> => {
    const picture = pictureRef.current;
    return { v: picture ? 1 : 0, ...(picture ? { k: picture === "screen" ? "s" as const : "c" as const } : {}), ...(mediaRef.current.restartsIce ? { x: 1 as const } : {}) };
  }, []);

  /**
   * Restarts ICE on the call's connection and sends the restart offer (`r`): new ICE credentials and the candidates
   * of the network as it is now, on the same connection, so its tracks, mute, devices and clock stay as they are.
   * Only the side whose offer was answered does. The signal goes when the chat's session can carry it (the engine
   * keeps the latest one for the next session); while the path is still lost it is made again (ICE_RESTART_RETRY_MS).
   */
  const restartIce = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc || answeredRef.current || restartBusyRef.current || !reconnects()) return;
    restartBusyRef.current = true;
    if (restartRetryRef.current) clearTimeout(restartRetryRef.current);
    restartRetryRef.current = null;
    const attempt = attemptRef.current;
    const current = () => attemptRef.current === attempt && pcRef.current === pc;
    // The offer made next replaces the one before it on the connection: from here an answer to that one is late,
    // though this one has no time of its own until its candidates are gathered.
    restartOfferRef.current = 0;
    try {
      await pc.setLocalDescription(await pc.createOffer({ iceRestart: true }));
      await waitForIceGathering(pc, ICE_RESTART_GATHER_MS, { fresh: true });
      if (!current()) return;
      const sdp = pc.localDescription?.sdp;
      const params = sdp && sdpHasCandidates(sdp) ? extractParamsFromSdp(sdp, { maxCandidates: maxCandidatesRef.current, relayOnly: relayOnlyRef.current }) : null;
      // No candidate: no network yet. Nothing to send; the next try, or the browser's "online", finds one. Counted after
      // the relay filter: a restart offer left with none went out with `c: []` (agents#1601).
      if (params && (params.c?.length ?? 0) > 0) {
        const ts = stamp();
        restartOfferRef.current = ts;
        const signal: CallSignal = { t: "r", ts, ...params, ...describeSelf() };
        traceLink("call", "call-ice-restart", { candidates: signal.c?.length ?? 0 });
        publishCallSignal(JSON.stringify(signal));
      }
    } catch (error) {
      if (current()) onErrorRef.current?.(error);
    } finally {
      restartBusyRef.current = false;
    }
    if (current() && reconnectingRef.current) {
      restartRetryRef.current = setTimeout(() => { restartRetryRef.current = null; void restartIceRef.current(); }, ICE_RESTART_RETRY_MS);
    }
  }, [reconnects, describeSelf, publishCallSignal, stamp]);
  restartIceRef.current = restartIce;

  /** The contact's answer to our restart offer: ICE goes on with its new credentials and candidates. */
  const applyIceRestartAnswer = useCallback(async (signal: CallSignal) => {
    const pc = pcRef.current;
    if (!pc || signal.f !== peerFingerprintRef.current) return;
    restartOfferRef.current = 0;
    try {
      await pc.setRemoteDescription({ type: "answer", sdp: buildSdpFromSignal(signal) });
    } catch (error) {
      // The next restart offer starts over; a call that gets no path back ends when its time is up.
      if (pcRef.current === pc) onErrorRef.current?.(error);
    }
  }, []);

  /**
   * The contact's restart offer (`r`), on the call this side answered: answered on the same connection, whose ICE
   * restarts with it. Our answer says which offer it answers (`re`).
   */
  const answerIceRestart = useCallback((offer: CallSignal) => {
    restartAnswersRef.current = restartAnswersRef.current.then(async () => {
      const pc = pcRef.current;
      const attempt = attemptRef.current;
      const current = () => attemptRef.current === attempt && pcRef.current === pc;
      if (!pc || !answeredRef.current || !mediaRef.current.restartsIce || offer.f !== peerFingerprintRef.current || callStateRef.current !== "connected") return;
      try {
        await pc.setRemoteDescription({ type: "offer", sdp: buildSdpFromSignal(offer) });
        await pc.setLocalDescription(await pc.createAnswer());
        await waitForIceGathering(pc, ICE_RESTART_GATHER_MS, { fresh: true });
        if (!current()) return;
        const params = extractParamsFromSdp(pc.localDescription!.sdp, { maxCandidates: maxCandidatesRef.current, relayOnly: relayOnlyRef.current });
        const signal: CallSignal = { t: "a", ts: stamp(), ...params, ...describeSelf(), re: offer.ts };
        traceLink("call", "call-ice-restart-answer", { candidates: signal.c?.length ?? 0 });
        publishCallSignal(JSON.stringify(signal));
      } catch (error) {
        if (current()) onErrorRef.current?.(error);
      }
    });
  }, [describeSelf, publishCallSignal, stamp]);

  /** The browser has a network again: the side that restarts does so now, without waiting for ICE to notice. */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const online = () => {
      if (!pcRef.current || answeredRef.current || !reconnects()) return;
      if (disconnectGraceRef.current) clearTimeout(disconnectGraceRef.current);
      disconnectGraceRef.current = null;
      void restartIceRef.current();
    };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [reconnects]);

  const stopSharingRef = useRef<() => Promise<void>>(async () => {});

  /**
   * Puts a picture on the video lane, swaps one for the other, or takes it off.
   * `replaceTrack` needs no renegotiation, so an audio call can grow a camera or
   * a screen halfway through, as long as the lane was negotiated.
   */
  const showPicture = useCallback(
    /** `camera`: which one to show, when not the chosen one (a switch from the call's device menu; null the default). */
    async (next: Picture | null, camera?: string | null) => {
      const pc = pcRef.current;
      const sender = pc ? videoTransceiver(pc)?.sender : undefined;
      if (!pc || !localStreamRef.current || !sender) throw new Error("This call has no video to send on");
      const attempt = attemptRef.current;
      const request = ++pictureRequestRef.current;

      let track: MediaStreamTrack | null = null;
      /** The shared screen's sound, when the browser gave one and this call's media can mix it in (`mixAudio`). */
      let sound: MediaStreamTrack | null = null;
      try {
        if (next === "camera") {
          track = (await mediaRef.current.getUserMedia({ video: camera === undefined ? captureFrom("video") : exactly(camera) })).getVideoTracks()[0];
        } else if (next === "screen") {
          const { getDisplayMedia, mixAudio } = mediaRef.current;
          if (!getDisplayMedia) throw Object.assign(new Error("Screen sharing is not available here"), { name: "NotSupportedError" });
          const shared = await captureScreen(getDisplayMedia);
          track = shared.getVideoTracks()[0];
          const [heard, ...more] = shared.getAudioTracks();
          more.forEach((other) => other.stop());
          if (heard && mixAudio) sound = heard;
          else heard?.stop();
        }
      } catch (error) {
        yieldRequest(pictureRequestRef, request);
        // The call ended while the prompt or the picker was open: its refusal is about no call, and nobody is told.
        if (attemptRef.current !== attempt) return;
        throw error;
      }
      const letGo = () => {
        track?.stop();
        sound?.stop();
      };
      // The call ended while the prompt or the picker was open: what it gave is let go, and nobody is told.
      if (attemptRef.current !== attempt) {
        letGo();
        return;
      }
      // Something else was asked for while it opened (the camera turned off, another camera picked): that one wins.
      if (pictureRequestRef.current !== request) {
        letGo();
        return;
      }

      try {
        await sender.replaceTrack(track);
      } catch (error) {
        letGo();
        throw error;
      }
      // Hung up while the track was swapped (the Linux Desktop opens the device meanwhile): the call's tracks were stopped
      // without this one. Or something else was asked for meanwhile (the camera turned on): that one wins.
      if (attemptRef.current !== attempt || !localStreamRef.current || pictureRequestRef.current !== request) {
        letGo();
        return;
      }

      // The screen's sound of the share this picture replaces ends with it: the microphone alone goes out again.
      if (screenSoundRef.current) {
        const mic = localStreamRef.current.getAudioTracks()[0];
        letScreenSoundGo(screenSoundRef);
        setScreenSound(false);
        await audioTransceiver(pc)?.sender.replaceTrack(mic ?? null).catch(() => {});
      }
      // This screen's sound goes mixed with the voice on the call's one audio section (no new offer). A mix that
      // cannot be made, or a sender that will not take it, leaves the screen shared without its sound.
      const voice = localStreamRef.current?.getAudioTracks()[0];
      const audioSender = audioTransceiver(pc)?.sender;
      const { mixAudio } = mediaRef.current;
      if (sound && voice && audioSender && mixAudio && attemptRef.current === attempt && pictureRequestRef.current === request) {
        let mix: CallAudioMix | null = null;
        try {
          mix = mixAudio(voice, sound);
          screenSoundRef.current = { sound, mix };
          await audioSender.replaceTrack(mix.track);
          // Hung up meanwhile: the call's end already let it go.
          if (screenSoundRef.current?.sound === sound) setScreenSound(true);
        } catch {
          if (screenSoundRef.current?.sound === sound) screenSoundRef.current = null;
          mix?.close();
          sound.stop();
          await audioSender.replaceTrack(voice).catch(() => {});
        }
      } else {
        sound?.stop();
      }
      if (attemptRef.current !== attempt || !localStreamRef.current) {
        track?.stop();
        return;
      }
      // Something else was asked for while the sound went on (the camera turned on): that one wins. This screen's
      // mix, when the other one did not let it go already, goes here, and the microphone alone goes out again.
      if (pictureRequestRef.current !== request) {
        if (sound && screenSoundRef.current?.sound === sound) {
          letScreenSoundGo(screenSoundRef);
          setScreenSound(false);
          await audioSender?.replaceTrack(localStreamRef.current.getAudioTracks()[0] ?? null).catch(() => {});
        }
        letGo();
        return;
      }

      // Read after the prompt: the picture may have changed while it was open.
      const current = localStreamRef.current;
      if (next === "screen" && track) {
        track.contentHint = "detail";
        // The browser's (or the system's) own "Stop sharing" ends the track without telling anyone else.
        track.onended = () => {
          if (callStateRef.current === "idle" || shareBusyRef.current) return;
          shareBusyRef.current = true;
          void stopSharingRef.current().catch(() => {}).finally(() => { shareBusyRef.current = false; });
        };
      }

      current.getVideoTracks().forEach((old) => {
        old.onended = null;
        old.stop();
      });
      const stream = new MediaStream([...current.getAudioTracks(), ...(track ? [track] : [])]);
      localStreamRef.current = stream;
      setLocalStream(stream);
      setPicture(next);
      if (next) callHadVideoRef.current = true;
      // The camera is on now: a note still up that it is off would say the opposite.
      if (next === "camera") setMediaProblemShownState((shown) => (shown?.id === cameraOffShownRef.current ? null : shown));
      publishPicture(next);
      // The browser's "Stop sharing" pressed while the share was set up ended the track before anyone listened, and
      // the listener would wait for this share to finish anyway (one share action at a time): it stops now.
      if (next === "screen" && track?.readyState === "ended") await stopSharingRef.current().catch(() => {});
    },
    [setPicture, publishPicture, captureFrom],
  );

  /**
   * Back to what was on before the screen: the camera, or no picture at all for a voice call. A camera that
   * cannot come back (gone, or refused this time) still ends the share, as a voice call.
   */
  const stopSharing = useCallback(async () => {
    const before = pictureBeforeShareRef.current;
    try {
      await showPicture(before);
    } catch (error) {
      if (before) await showPicture(null);
      throw error;
    }
  }, [showPicture]);
  stopSharingRef.current = stopSharing;

  /** The contact's offer rings here. */
  const ringOffer = useCallback((signal: CallSignal) => {
    heldOfferRef.current = null;
    pendingOfferRef.current = signal;
    setRangOffer(signal);
    const offerHasVideo = signalHasVideo(signal);
    callHadVideoRef.current = offerHasVideo;
    callConnectedEventFiredRef.current = false;
    receivedLineRef.current = addCallEventMessage?.("call_received", offerHasVideo, undefined, signal.ts) || null;
    ringingSinceRef.current = performance.now();
    updateCallState("incoming");
    setFastPoll(true);
  }, [addCallEventMessage, updateCallState, setFastPoll]);

  const startCall = useCallback(
    async (withVideo: boolean) => {
      // Never two calls at once: a call is placed once the one on in another chat has ended.
      if (callStateRef.current !== "idle" || anotherCallOn(callKey)) return;
      // Nothing rings and no line is added: the call window says why there is no call.
      try { assertKeepsToRelays(); } catch (error) { showMediaProblem(error); return; }

      // The contact's call held back here may still ring there: a call of ours would cross it, and theirs, the earlier
      // offer, wins the glare on both sides while this side has already spent it, so neither would ring. It rings here
      // instead, as on the side that loses a glare, and its line says so rather than that it was missed.
      const held = heldOfferRef.current;
      if (held && performance.now() - held.at < RING_MS) {
        if (held.line) removeCallEventMessage?.(held.line);
        ringOffer(held.signal);
        return;
      }

      // A hang-up schedules clearing `_call` a few seconds later; that must not
      // wipe the offer of a call placed in the meantime.
      if (hangupTimerRef.current) {
        clearTimeout(hangupTimerRef.current);
        hangupTimerRef.current = null;
      }

      const attempt = ++attemptRef.current;
      const cancelled = () => attemptRef.current !== attempt;
      setNoAnswer(false);
      setOfferOut(false);
      // A call that ended without a hang-up (one that found no path) left its offer's time behind: until this
      // attempt's own goes out, a contact's offer is the earlier one (WISP 601, "Both call at once").
      myOfferTimestampRef.current = 0;
      myOfferFingerprintRef.current = "";
      try {
        setFastPoll(true);
        callHadVideoRef.current = withVideo;
        callConnectedEventFiredRef.current = false;
        updateCallState("offering");
        startedLineRef.current = addCallEventMessage?.("call_started", withVideo) || null;

        // A screen is shared from inside a call (`toggleScreenShare`), never as the way one starts.
        const { stream, cameraError } = await captureForCall(withVideo, cancelled);
        if (cancelled()) { stream.getTracks().forEach((track) => track.stop()); return; }
        const video = withVideo && !cameraError;
        if (cameraError) {
          showCameraOff(cameraError);
          // Gone on as a voice call: its lines say so from the start, as the contact's chat does (the offer says voice).
          callHadVideoRef.current = false;
          if (startedLineRef.current) removeCallEventMessage?.(startedLineRef.current);
          startedLineRef.current = addCallEventMessage?.("call_started", false) || null;
        }
        localStreamRef.current = stream;
        setLocalStream(stream);
        setPicture(video ? "camera" : null);

        const pc = await gathered(async () => {
          const pc = createPeerConnection();
          // The call's stream as it is now: a microphone switched while a stalled connection gathered stopped this one's.
          const sending = localStreamRef.current ?? stream;
          sending.getAudioTracks().forEach((track) => pc.addTrack(track, sending));
          sending.getVideoTracks().forEach((track) => pc.addTrack(track, sending));
          // An audio call still offers a video section, so a camera or a screen can
          // be turned on later without a second offer the peer cannot answer.
          if (sending.getVideoTracks().length === 0) pc.addTransceiver("video", { direction: "sendrecv" });

          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          return pc;
        }, cancelled);
        if (!pc) return;

        const sdp = pc.localDescription!.sdp;
        const params = extractParamsFromSdp(sdp, { maxCandidates: maxCandidatesRef.current, relayOnly: relayOnlyRef.current });

        const offerTs = stamp();
        myOfferTimestampRef.current = offerTs;
        myOfferAtRef.current = Date.now();
        myOfferFingerprintRef.current = params.f ?? "";

        const signal: CallSignal = {
          t: "o",
          ts: offerTs,
          ...params,
          v: video ? 1 : 0,
          // This side restarts ICE when the call's path is lost; so does the call, when the answer says it too.
          ...(mediaRef.current.restartsIce ? { x: 1 as const } : {}),
        };
        if (video) signal.k = "c";

        const signalStr = JSON.stringify(signal);
        publishCallSignal(signalStr);
        setOfferOut(true);
      } catch (error) {
        // A newer attempt (or none) owns the call now: its state is not ours to reset.
        if (cancelled()) return;
        onErrorRef.current?.(error);
        showMediaProblem(error);
        showNoPath(error);
        // The call ended before it rang anyone (no microphone, or no connection found a way out): the chat says so,
        // after its "call started" line. No offer went out, so the contact has nothing to hear.
        addCallEventMessage?.("call_failed", callHadVideoRef.current);
        cleanupConnection();
        updateCallState("idle");
        setFastPoll(false);
      }
    },
    [
      createPeerConnection,
      gathered,
      captureForCall,
      showCameraOff,
      setPicture,
      publishCallSignal,
      setFastPoll,
      updateCallState,
      cleanupConnection,
      addCallEventMessage,
      removeCallEventMessage,
      showMediaProblem,
      showNoPath,
      assertKeepsToRelays,
      callKey,
      ringOffer,
      stamp,
    ],
  );

  /** A new connection for the call, with its own stream, that answers `offer`: true once the answer is published. */
  const answerOffer = useCallback(
    async (offer: CallSignal, stream: MediaStream, withVideo: boolean, cancelled: () => boolean): Promise<boolean> => {
      const pc = await gathered(async () => {
        const pc = createPeerConnection();
        // The call's stream as it is now: a microphone switched while a stalled connection gathered stopped this one's.
        const sending = localStreamRef.current ?? stream;
        sending.getAudioTracks().forEach((track) => pc.addTrack(track, sending));
        sending.getVideoTracks().forEach((track) => pc.addTrack(track, sending));

        await pc.setRemoteDescription({ type: "offer", sdp: buildSdpFromSignal(offer) });

        // Answering an offer with no camera of our own leaves the video section
        // receive-only; opening it keeps our side of the lane free for later.
        const video = videoTransceiver(pc);
        if (video && video.direction !== "sendrecv") video.direction = "sendrecv";

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        return pc;
      }, cancelled);
      if (!pc) return false;

      const params = extractParamsFromSdp(pc.localDescription!.sdp, { maxCandidates: maxCandidatesRef.current, relayOnly: relayOnlyRef.current });
      const signal: CallSignal = { t: "a", ts: stamp(), o: offer.ts, ...params, v: withVideo ? 1 : 0, ...(mediaRef.current.restartsIce ? { x: 1 as const } : {}) };
      if (withVideo) signal.k = "c";
      peerRestartsRef.current = offer.x === 1;
      peerFingerprintRef.current = offer.f ?? "";
      publishCallSignal(JSON.stringify(signal));
      refreshVideoLane();
      return true;
    },
    [createPeerConnection, publishCallSignal, refreshVideoLane, gathered, stamp],
  );

  /**
   * The caller offered again while our answered call was still connecting: a headless Ghostly does that, on a new
   * connection, when libdatachannel refused our answer (see RESTART_GRACE_MS). The call starts over on a new
   * connection with the same microphone and camera; the old connection is closed first.
   */
  const restartAnswer = useCallback(
    async (offer: CallSignal) => {
      const answered = answeredRef.current;
      const stream = localStreamRef.current;
      if (!answered || !stream) return;
      const attempt = ++attemptRef.current;
      const cancelled = () => attemptRef.current !== attempt;
      restartsRef.current++;
      clearRestartGrace();
      const old = pcRef.current;
      pcRef.current = null;
      old?.close();
      setRemoteStream(null);
      try {
        applyRemotePicture(offer);
        if (!(await answerOffer(offer, stream, answered.withVideo, cancelled))) return;
        answeredRef.current = { offer, withVideo: answered.withVideo };
      } catch (error) {
        if (cancelled()) return;
        onErrorRef.current?.(error);
        if (error instanceof CallUnreachableError) { showNoPath(error); couldNotConnect(true); return; }
        cleanupConnection();
        updateCallState("idle");
        publishCallSignal(null);
        setFastPoll(false);
      }
    },
    [answerOffer, applyRemotePicture, clearRestartGrace, cleanupConnection, updateCallState, publishCallSignal, setFastPoll, couldNotConnect, showNoPath],
  );

  const acceptCall = useCallback(
    async (withVideo: boolean) => {
      const offer = pendingOfferRef.current;
      if (!offer || callStateRef.current !== "incoming") return;
      // On a call in another chat: that call ends first ("End and answer"), with its hang-up and its end line, and its
      // microphone and camera are let go before this call asks for its own. Never two calls at once.
      endOtherCalls(callKey);

      if (hangupTimerRef.current) {
        clearTimeout(hangupTimerRef.current);
        hangupTimerRef.current = null;
      }

      const attempt = ++attemptRef.current;
      const cancelled = () => attemptRef.current !== attempt;
      try {
        updateCallState("answering");
        applyRemotePicture(offer);
        callHadVideoRef.current = withVideo || signalHasVideo(offer);
        callConnectedEventFiredRef.current = false;
        assertKeepsToRelays();

        const { stream, cameraError } = await captureForCall(withVideo, cancelled);
        if (cancelled()) { stream.getTracks().forEach((track) => track.stop()); return; }
        // The contact's newer offer, heard while the microphone or camera was asked for, is their call now (see the
        // "answering" offer below): the answer answers it, the offer their app still has.
        const answering = pendingOfferRef.current ?? offer;
        if (answering !== offer) {
          applyRemotePicture(answering);
          callHadVideoRef.current = withVideo || signalHasVideo(answering);
        }
        const video = withVideo && !cameraError;
        if (cameraError) {
          showCameraOff(cameraError);
          callHadVideoRef.current = signalHasVideo(answering);
        }
        localStreamRef.current = stream;
        setLocalStream(stream);
        setPicture(video ? "camera" : null);

        if (!(await answerOffer(answering, stream, video, cancelled))) return;
        answeredRef.current = { offer: answering, withVideo: video };
        // Read again (the check above narrowed it to "incoming"): ICE may have connected while our answer gathered.
        if ((callStateRef.current as CallState) === "answering") updateCallState("connecting");
        const newer = pendingOfferRef.current;
        pendingOfferRef.current = null;
        // One heard while our answer gathered: answered again on a new connection, as a caller's offer once answered.
        if (newer && newer.ts > answering.ts) void restartAnswer(newer);
      } catch (error) {
        if (cancelled()) return;
        onErrorRef.current?.(error);
        showMediaProblem(error);
        showNoPath(error);
        // Whatever stopped the answer (a microphone refused, no connection found), the caller is told at once
        // instead of ringing on until its own ring runs out, and both chats say the call couldn't connect.
        couldNotConnect(true);
      }
    },
    [
      answerOffer,
      captureForCall,
      showCameraOff,
      applyRemotePicture,
      setPicture,
      updateCallState,
      couldNotConnect,
      showMediaProblem,
      showNoPath,
      assertKeepsToRelays,
      callKey,
      restartAnswer,
    ],
  );

  /** The call attempt whose answer came: its ring is over, while the connection is still given the answer (RING_MS). */
  const answerTakenRef = useRef(-1);

  const handleAnswer = useCallback(
    async (signal: CallSignal) => {
      const pc = pcRef.current;
      if (!pc) return;
      const attempt = attemptRef.current;
      const cancelled = () => attemptRef.current !== attempt;
      // Taken as it arrives, before the wait for `setRemoteDescription`: our ring running out in that wait does not
      // hang up the answered call as "No answer".
      answerTakenRef.current = attempt;

      try {
        applyRemotePicture(signal);
        peerRestartsRef.current = signal.x === 1;
        peerFingerprintRef.current = signal.f ?? "";

        const answerSdp = buildSdpFromSignal(signal);
        await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
        if (cancelled()) return;
        refreshVideoLane();

        // ICE may have connected before the description's promise came back (two apps on one machine, in
        // WebKit): "connected" is not taken back.
        if (callStateRef.current === "offering") updateCallState("connecting");
      } catch (error) {
        if (cancelled()) return;
        onErrorRef.current?.(error);
        // The call could not connect: the chat says so, and the contact, who answered, is told instead of waiting on
        // "Connecting..." for an answer this side never took.
        couldNotConnect(true);
      }
    },
    [applyRemotePicture, refreshVideoLane, updateCallState, couldNotConnect],
  );

  const hangUp = useCallback(
    /** `unreachable`: the call could not connect, and the hang-up says so (`r: "u"`). */
    (sendSignal = true, addEndMessage = true, unreachable = false) => {
      if (hangupTimerRef.current) {
        clearTimeout(hangupTimerRef.current);
        hangupTimerRef.current = null;
      }

      const wasConnected = callConnectedEventFiredRef.current;
      // A call of ours that never connected keeps a line too: cancelled while it rang, or ended while it connected.
      const ringingOut = callStateRef.current === "offering" && answerTakenRef.current !== attemptRef.current;
      const wasCalling = callStateRef.current !== "idle" && callStateRef.current !== "incoming";
      if (callStateRef.current !== "idle") {
        traceCallEnd(sendSignal ? (unreachable ? "unreachable" : "hang-up") : "ended", { state: callStateRef.current, connected: wasConnected });
      }
      const duration = lastedSince(callStartedTickRef.current);

      if (sendSignal) {
        const signal: CallSignal = unreachable ? { t: "h", ts: stamp(), r: "u" } : { t: "h", ts: stamp() };
        publishCallSignal(JSON.stringify(signal));
        hangupTimerRef.current = setTimeout(() => {
          publishCallSignal(null);
          hangupTimerRef.current = null;
        }, 5000);
      } else {
        publishCallSignal(null);
      }

      if (addEndMessage && wasConnected) {
        addCallEventMessage?.("call_ended", callHadVideoRef.current, duration);
      } else if (addEndMessage && wasCalling) {
        addCallEventMessage?.(ringingOut && sendSignal ? "call_cancelled" : "call_ended", callHadVideoRef.current);
      }

      cleanupConnection();
      updateCallState("idle");
      pendingOfferRef.current = null;
      myOfferTimestampRef.current = 0;
      myOfferFingerprintRef.current = "";
      callConnectedEventFiredRef.current = false;
      callHadVideoRef.current = false;
      setFastPoll(false);
    },
    [publishCallSignal, cleanupConnection, updateCallState, setFastPoll, addCallEventMessage, stamp],
  );

  const rejectCall = useCallback(() => {
    addCallEventMessage?.("call_rejected", callHadVideoRef.current);
    hangUp(true, false);
  }, [hangUp, addCallEventMessage]);

  const toggleMute = useCallback(() => {
    const audioTrack = localStreamRef.current?.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.enabled = !audioTrack.enabled;
      setIsMuted(!audioTrack.enabled);
    }
  }, []);

  /** Turns the camera on, or off. From a shared screen it switches to the camera. */
  const toggleVideo = useCallback(async () => {
    try {
      await showPicture(pictureRef.current === "camera" ? null : "camera");
    } catch (error) {
      onErrorRef.current?.(error);
      showCameraOff(error);
    }
  }, [showPicture, showCameraOff]);

  /** Shares the screen in place of whatever picture is on, or stops and goes back to it. */
  const toggleScreenShare = useCallback(async () => {
    // One picker at a time: a second press while it is open would ask again, and forget what to go back to.
    if (shareBusyRef.current) return;
    shareBusyRef.current = true;
    const sharing = pictureRef.current === "screen";
    if (!sharing) pictureBeforeShareRef.current = pictureRef.current;
    setScreenShareError(null);
    const asked = Date.now();
    try {
      if (sharing) await stopSharing();
      else await showPicture("screen");
    } catch (error) {
      const message = sharing ? null : screenShareErrorMessage(error, Date.now() - asked);
      // Closing the picker is not an error worth showing.
      if (sharing || message) onErrorRef.current?.(error);
      setScreenShareError(message);
    } finally {
      shareBusyRef.current = false;
    }
  }, [showPicture, stopSharing, setScreenShareError]);

  /**
   * Sends another microphone (null: the default) in place of the one the call has, with `replaceTrack`: no new
   * offer, and the peer hears no gap longer than the swap. A muted call stays muted.
   */
  const switchMicrophone = useCallback(async (deviceId: string | null) => {
    const pc = pcRef.current;
    const sender = pc ? audioTransceiver(pc)?.sender : undefined;
    if (!pc || !localStreamRef.current || !sender) throw new Error("This call has no microphone to switch");
    const attempt = attemptRef.current;
    const request = ++microphoneRequestRef.current;
    let track: MediaStreamTrack | undefined;
    try {
      track = (await mediaRef.current.getUserMedia({ audio: exactly(deviceId) })).getAudioTracks()[0];
      if (!track) throw Object.assign(new Error("No microphone"), { name: "NotFoundError" });
    } catch (error) {
      yieldRequest(microphoneRequestRef, request);
      throw error;
    }
    // Hung up meanwhile, or another microphone picked since (whichever opens first): the last one picked wins.
    if (attemptRef.current !== attempt || microphoneRequestRef.current !== request) { track.stop(); return; }
    track.enabled = localStreamRef.current?.getAudioTracks()[0]?.enabled ?? true;
    try {
      // While a screen's sound is mixed in, the mix stays on the sender and takes the new microphone in.
      const mixed = screenSoundRef.current;
      if (mixed) mixed.mix.setVoice(track);
      else {
        await sender.replaceTrack(track);
        // A screen's sound mixed in meanwhile took the microphone the call had then, which goes below: it takes this one.
        screenSoundRef.current?.mix.setVoice(track);
      }
    } catch (error) {
      track.stop();
      throw error;
    }
    // Hung up while the track was swapped: the call's tracks were stopped without this one.
    if (attemptRef.current !== attempt || !localStreamRef.current) { track.stop(); return; }
    const current = localStreamRef.current;
    // Mute pressed while it was swapped in (the Linux Desktop opens the device meanwhile) went to the old track.
    track.enabled = current.getAudioTracks()[0]?.enabled ?? track.enabled;
    current.getAudioTracks().forEach((old) => {
      old.onended = null;
      old.stop();
    });
    const stream = new MediaStream([track, ...current.getVideoTracks()]);
    localStreamRef.current = stream;
    setLocalStream(stream);
  }, []);

  /**
   * Shows another camera (null: the default) in place of the one on; with the camera off there is nothing to swap.
   * When it cannot be opened and the one on is gone (the only camera unplugged), the camera goes off, as its button
   * turns it off: the button and the self-view then say what is sent, and turning it on again opens what is there.
   */
  const switchCamera = useCallback(async (deviceId: string | null) => {
    if (pictureRef.current !== "camera") return;
    try {
      await showPicture("camera", deviceId);
    } catch (error) {
      const showing = localStreamRef.current?.getVideoTracks()[0];
      if (pictureRef.current === "camera" && showing?.readyState === "ended") await showPicture(null);
      throw error;
    }
  }, [showPicture]);

  useEffect(() => {
    if (!incomingCallSignal) return;

    // Validated and age-checked before any of it reaches an SDP.
    const signal = parseCallSignal(incomingCallSignal);
    if (!signal) return;

    if (signal.ts <= lastProcessedSignalRef.current) {
      return;
    }

    // The caller started over on a new connection (see `restartAnswer`): ICE may already say "connected" here.
    if (signal.t === "o" && restartable() && signal.ts > answeredRef.current!.offer.ts) {
      lastProcessedSignalRef.current = signal.ts;
      void restartAnswer(signal);
      return;
    }

    // Reconnecting (WISP 601): the caller's restart offer, answered on the call's own connection by the side that
    // answered the call, and that side's answer to it. Neither ever rings, nor starts a call: with no call on, or on
    // the wrong side of one, it is dropped.
    if (signal.t === "r") {
      lastProcessedSignalRef.current = signal.ts;
      if (callStateRef.current === "connected" && answeredRef.current) {
        applyRemotePicture(signal);
        answerIceRestart(signal);
      }
      return;
    }
    if (signal.t === "a" && signal.re !== undefined) {
      lastProcessedSignalRef.current = signal.ts;
      // Only the answer to the latest restart offer: one to an older offer has credentials this side replaced.
      if (callStateRef.current === "connected" && !answeredRef.current && restartOfferRef.current && signal.re === restartOfferRef.current) {
        applyRemotePicture(signal);
        void applyIceRestartAnswer(signal);
      }
      return;
    }

    const answerPending = callStateRef.current === "offering" && answerTakenRef.current === attemptRef.current;
    const heardAfterOffer = (s: Pick<CallSignal, "ts" | "at">): boolean => {
      const offerAt = Math.min(myOfferAtRef.current, Date.now());
      return s.at !== undefined ? s.at >= offerAt : callSignalHeardAt(s) > offerAt;
    };

    // The contact starting over (WISP 601, "On a call already"): their app died with no hang-up and calls again, while
    // our call is still on, connected or still connecting (they answered ours, and died before it connected). Only a
    // later offer reaches here (`lastProcessedSignalRef` passed their answer, or their offer and restarts). On a call
    // we answered, an offer before media came up is the caller offering again (above), and once it came up the caller
    // restarts with `r`, never `o`. Our call ends with its line and sends nothing (a hang-up would end their new call
    // as declined, and our connect timeout's as failed), and their offer rings.
    if (signal.t === "o" && (callStateRef.current === "connected" || callStateRef.current === "connecting" || answerPending) && (!answeredRef.current || mediaUpRef.current)) {
      lastProcessedSignalRef.current = signal.ts;
      hangUp(false);
      ringOffer(signal);
      return;
    }

    if (callStateRef.current === "connected") {
      if (signal.t !== "h" && signal.t !== "v") {
        return;
      }
    }

    // Both called at once (WISP 601, "Both call at once"): each side decides alike from the two offers themselves, the
    // earlier one wins and, at the same millisecond, the lower DTLS fingerprint. Ours still gathering is later than
    // theirs. The side whose offer lost drops its own attempt, sends nothing (a hang-up would end the winner's call),
    // and rings with the winner's offer; the winner's call keeps ringing the other side.
    let yielded = false;
    if (signal.t === "o" && callStateRef.current === "offering" && !answerPending) {
      lastProcessedSignalRef.current = signal.ts;
      const mine = myOfferTimestampRef.current;
      const theirsFirst = !mine || signal.ts < mine || (signal.ts === mine && (signal.f ?? "") < myOfferFingerprintRef.current);
      if (!theirsFirst) return;
      cleanupConnection();
      myOfferTimestampRef.current = 0;
      myOfferFingerprintRef.current = "";
      // Our attempt is not a call of its own: the chat keeps the winner's lines only, as the contact's chat does.
      if (startedLineRef.current) removeCallEventMessage?.(startedLineRef.current);
      startedLineRef.current = null;
      yielded = true;
    }

    const missedAt = lastMissedAtRef.current;
    if (signal.t === "o" && callStateRef.current === "idle" && missedAt !== null && performance.now() - missedAt < QUICK_REDIAL_MS) {
      // Placed faster than a person redials (QUICK_REDIAL_MS): kept as missed, with no card, ring or notification.
      lastProcessedSignalRef.current = signal.ts;
      setMissedAt(performance.now());
      heldOfferRef.current = { signal, at: performance.now(), line: addCallEventMessage?.("call_missed", signalHasVideo(signal), undefined, signal.ts) || null };
      offerHeld?.(signal.ts);
    } else if (signal.t === "o" && (callStateRef.current === "idle" || yielded)) {
      lastProcessedSignalRef.current = signal.ts;
      ringOffer(signal);
    } else if (signal.t === "o" && callStateRef.current === "incoming" && signal.ts > (pendingOfferRef.current?.ts ?? 0)) {
      // The contact calls again while their call still rings here, with no hang-up between (WISP 601, "Ringing"):
      // their app died or reloaded as it rang out, and its hang-up never came. Their newer offer is their call now and
      // takes the ringing one's place, under one "Incoming call" line, ringing its own RING_MS (the timer below runs
      // per offer). Answer names the offer it answers: one their app no longer has, it would ring out to "No answer"
      // there and never connect here. An offer no newer than the ringing one never reaches here (`lastProcessedSignalRef`).
      lastProcessedSignalRef.current = signal.ts;
      if (receivedLineRef.current) removeCallEventMessage?.(receivedLineRef.current);
      ringOffer(signal);
    } else if (signal.t === "o" && callStateRef.current === "answering" && pendingOfferRef.current && signal.ts > pendingOfferRef.current.ts) {
      // The same, once Answer was pressed and waits on the microphone or camera, or gathers: the answer answers the
      // newer offer (`acceptCall`), under its own "Incoming call" line.
      lastProcessedSignalRef.current = signal.ts;
      if (receivedLineRef.current) removeCallEventMessage?.(receivedLineRef.current);
      receivedLineRef.current = addCallEventMessage?.("call_received", signalHasVideo(signal), undefined, signal.ts) || null;
      pendingOfferRef.current = signal;
    } else if (signal.t === "a" && (callStateRef.current === "offering" || callStateRef.current === "connecting")) {
      // An answer that names its offer (`o`) names its `ts`; one that does not (apps up to 1.0.2) is held by when it was
      // heard here against when the offer went out, on this clock.
      if (signal.o !== undefined ? answersOffer(signal, myOfferTimestampRef.current) : heardAfterOffer(signal)) {
        lastProcessedSignalRef.current = signal.ts;
        if (callStateRef.current === "offering" && !answerPending) {
          handleAnswer(signal);
        }
      }
    } else if (signal.t === "v") {
      lastProcessedSignalRef.current = signal.ts;
      if (callStateRef.current !== "idle") applyRemotePicture(signal);
    } else if (signal.t === "h") {
      lastProcessedSignalRef.current = signal.ts;
      heldOfferRef.current = null;
      if (callStateRef.current !== "idle") traceCallEnd("contact-hang-up", { state: callStateRef.current, ...(signal.r && { r: signal.r }) });
      // The caller gave up (or its ring ran out) before we answered: a missed call, as when our own ring runs out.
      if (callStateRef.current === "incoming") {
        setMissedAt(performance.now() - ringingSinceRef.current < BURST_RING_MS ? performance.now() : null);
        addCallEventMessage?.("call_missed", callHadVideoRef.current, undefined, pendingOfferRef.current?.ts);
      } else if (callStateRef.current === "offering" && !answerPending && signal.r !== "u" && myOfferTimestampRef.current && heardAfterOffer(signal)) {
        // Our call still rang there: the contact declined it (a side that rings sends nothing else).
        addCallEventMessage?.("call_rejected", callHadVideoRef.current);
        hangUp(false, false);
        return;
      } else if (signal.r === "u" && callStateRef.current !== "idle" && !callConnectedEventFiredRef.current) {
        // The contact's side could not connect (it found no candidate, or the call did not connect in time): this
        // side's call could not either, and says so the same way.
        addCallEventMessage?.("call_failed", callHadVideoRef.current);
        // Once answered, it was the path: before, it may have been the contact's microphone, refused at Answer.
        if (callStateRef.current === "connecting" || callStateRef.current === "answering" || answerPending) setNoPath(true);
        hangUp(false, false);
        return;
      }
      if (callStateRef.current !== "idle") {
        hangUp(false);
      }
    }
  }, [incomingCallSignal, handleAnswer, hangUp, updateCallState, setFastPoll, addCallEventMessage, applyRemotePicture, restartAnswer, restartable, cleanupConnection, removeCallEventMessage, answerIceRestart, applyIceRestartAnswer, ringOffer, setMissedAt, offerHeld]);

  // An unanswered call does not ring forever (RING_MS). Ours hangs up and says "No answer". Theirs stops ringing here
  // with a missed call and sends nothing: the caller's own ring runs out too, and a hang-up would read as declined.
  // Theirs rings RING_MS from the offer that rings (`rangOffer`): a newer one that took the call's place starts it again,
  // as the caller's ring started again with it.
  hangUpRef.current = hangUp;

  // "Hide my IP from contacts" turned on during a call: its connection was made with this device's own addresses
  // (STUN, policy "all"), and its ICE restarts would run on it, so a new network address still reached the contact
  // (agents#1601). The chats' links restart for it (the engine's `restartLinksForRelayOnly`); the call ends, the
  // contact is told, and the person is told why. Calling again goes through the relay.
  useEffect(() => {
    if (!relayOnly) return;
    const pc = pcRef.current;
    if (!pc || callStateRef.current === "idle" || keepsToRelays(pc)) return;
    traceCallEnd("relay-only", { state: callStateRef.current });
    hangUpRef.current(true, true);
    setMediaProblemShown("relayOnlyNow");
  }, [relayOnly, setMediaProblemShown]);
  // Ours rings from its offer: `offering` starts before the microphone or camera prompt, which may stay open a minute.
  const offerSent = callState === "offering" && offerOut;
  const ringing = callState === "incoming" || offerSent ? callState : null;
  useEffect(() => {
    if (!ringing) return;
    let timer = setTimeout(() => {
      if (callStateRef.current !== ringing) return;
      const attempt = attemptRef.current;
      if (ringing === "offering" && answerTakenRef.current === attempt) {
        // The contact answered as it ran out, and the connection is still given their answer: the call connects, or
        // ends as an answer that failed does (`handleAnswer`). An answer that is never taken in ends the call as one
        // that could not connect, as CONNECT_TIMEOUT_MS ends one that never connects.
        timer = setTimeout(() => {
          if (callStateRef.current !== "offering" || attemptRef.current !== attempt) return;
          onErrorRef.current?.(new CallUnreachableError("The call could not connect"));
          setNoPath(true);
          couldNotConnect(true);
        }, CONNECT_TIMEOUT_MS);
        return;
      }
      if (ringing === "offering") {
        addCallEventMessageRef.current?.("call_unanswered", callHadVideoRef.current);
        hangUpRef.current(true, false);
        setNoAnswer(true);
      } else {
        // It rang its whole minute: a person's call, which holds the next one back no more than a declined one does.
        setMissedAt(null);
        addCallEventMessageRef.current?.("call_missed", callHadVideoRef.current, undefined, pendingOfferRef.current?.ts);
        hangUpRef.current(false, false);
      }
    }, RING_MS);
    return () => clearTimeout(timer);
  }, [ringing, rangOffer, setMissedAt, couldNotConnect]);

  // Another page answered or declined the call ringing here (`callHandledElsewhere`): it stops ringing here as though it
  // never had. That page wrote the call's lines into the history both show, and sent its answer; this one sends
  // nothing, not even the `null` a hang-up clears its signal with, which would take that answer back. That includes the
  // one an earlier hang-up here still has due (a call declined here, and its contact ringing right back).
  const handledSeenRef = useRef(callHandledElsewhere ?? 0);
  useEffect(() => {
    const count = callHandledElsewhere ?? 0;
    if (count === handledSeenRef.current) return;
    handledSeenRef.current = count;
    if (callStateRef.current !== "incoming") return;
    traceCallEnd("handled-elsewhere", { state: "incoming" });
    if (hangupTimerRef.current) {
      clearTimeout(hangupTimerRef.current);
      hangupTimerRef.current = null;
    }
    cleanupConnection();
    updateCallState("idle");
    pendingOfferRef.current = null;
    callHadVideoRef.current = false;
    setFastPoll(false);
  }, [callHandledElsewhere, cleanupConnection, updateCallState, setFastPoll]);

  // The app or the tab closes mid-call (Ghostly Desktop's `ghostly-departing`, a page's `pagehide`): it hangs up as
  // its person would, so the contact's call ends now and not when its connection gives up, and this chat keeps the
  // call's end line. A call still ringing here is left to ring out on the caller's side: a hang-up would read as declined.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const leaving = (event: Event) => {
      if (callStateRef.current === "idle" || callStateRef.current === "incoming") return;
      traceCallEnd("app-leaving", { event: event.type });
      hangUpRef.current(true, true);
    };
    window.addEventListener("pagehide", leaving);
    window.addEventListener("ghostly-departing", leaving);
    return () => {
      window.removeEventListener("pagehide", leaving);
      window.removeEventListener("ghostly-departing", leaving);
    };
  }, []);

  // The page out of sight, and the system pausing our microphone, while a call is on. An iPhone or iPad mutes the
  // microphone of a Home Screen web app while its screen is locked or another app is in front, and the page can do
  // nothing about it (no web API keeps it on). The call stays up and the contact hears silence; the call window says
  // why (`micPaused`), and both go in the diagnostic log, so a call that "stopped working" can be told apart from one
  // that ended. Locking the screen fires no `pagehide` there, so the hang-up on leaving above does not run. Back on
  // screen, WebKit unmutes the track by itself (a microphone that ended instead is the call window's to replace).
  useEffect(() => {
    const track = localStream?.getAudioTracks()[0];
    if (!track || !ON_A_CALL.has(callState)) {
      setMicPaused(false);
      return;
    }
    const page = () => (typeof document === "undefined" ? "visible" : document.visibilityState);
    setMicPaused(track.muted === true);
    const paused = () => { setMicPaused(true); traceLink("call", "call-mic", { mic: "paused", page: page() }); };
    const resumed = () => { setMicPaused(false); traceLink("call", "call-mic", { mic: "resumed", page: page() }); };
    const ended = () => traceLink("call", "call-mic", { mic: "ended", page: page() });
    const shown = () =>
      traceLink("call", "call-page", { page: page(), mic: track.readyState === "ended" ? "ended" : track.muted ? "paused" : "live" });
    track.addEventListener?.("mute", paused);
    track.addEventListener?.("unmute", resumed);
    track.addEventListener?.("ended", ended);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", shown);
    return () => {
      track.removeEventListener?.("mute", paused);
      track.removeEventListener?.("unmute", resumed);
      track.removeEventListener?.("ended", ended);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", shown);
    };
  }, [localStream, callState]);

  // A call that neither connects nor fails (neither side's ICE ever found a pair) ends, instead of saying
  // "Connecting..." forever; the other side is told with a hang-up.
  useEffect(() => {
    if (callState !== "connecting") return;
    const timer = setTimeout(() => {
      if (callStateRef.current !== "connecting") return;
      onErrorRef.current?.(new CallUnreachableError("The call could not connect"));
      setNoPath(true);
      couldNotConnect(true);
    }, CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [callState, couldNotConnect]);

  useEffect(() => {
    if (!noAnswer) return;
    const timer = setTimeout(() => setNoAnswer(false), NO_ANSWER_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [noAnswer]);

  useEffect(() => {
    if (!mediaProblemShown) return;
    const timer = setTimeout(() => setMediaProblemShownState(null), MEDIA_PROBLEM_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [mediaProblemShown]);

  useEffect(() => {
    const attempts = attemptRef;
    return () => {
      // Not on a call any more as far as the other chats can tell.
      setCallOn(callKey, null);
      setRingingIn(callKey, false);
      // A start or an answer still waiting for the microphone or for ICE is cancelled, as a hang-up cancels it.
      attempts.current++;
      // The chat holding the call went away with it on: nothing is sent, and the contact's call ends when its media does.
      if (callStateRef.current !== "idle") traceCallEnd("unloaded", { state: callStateRef.current });
      if (hangupTimerRef.current) clearTimeout(hangupTimerRef.current);
      if (screenShareErrorTimerRef.current) clearTimeout(screenShareErrorTimerRef.current);
      if (restartGraceRef.current) clearTimeout(restartGraceRef.current);
      for (const timer of [reconnectTimerRef, disconnectGraceRef, restartRetryRef]) if (timer.current) clearTimeout(timer.current);

      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
        localStreamRef.current = null;
      }
      askingCameraRef.current?.getTracks().forEach((t) => t.stop());
      letScreenSoundGo(screenSoundRef);

      if (pcRef.current) {
        pcRef.current.close();
        pcRef.current = null;
      }
    };
  }, [callKey]);

  /** A call is on in another chat: answering the one that rings here ends it first ("End and answer"). */
  const otherCallOn = useSyncExternalStore(subscribeCalls, () => anotherCallOn(callKey), () => false);

  const connected = callState === "connected";
  // Phones have no screen to capture (no getDisplayMedia): there the share button does not show at all.
  const screenCapture = media ? typeof media.getDisplayMedia === "function" : typeof navigator.mediaDevices?.getDisplayMedia === "function";

  return {
    callState,
    localStream,
    remoteStream,
    isMuted,
    /** We are not sending any picture: an audio call, or a camera turned off. */
    isVideoOff: picture === null,
    isScreenSharing: picture === "screen",
    /** The shared screen's sound goes with it (a tab's or the system's). False while sharing a screen without it. */
    screenSound: picture === "screen" && screenSound,
    /** The peer is sending a picture we can show. */
    remoteHasVideo: remotePicture !== null,
    /** The picture the peer is sending is its screen. */
    remoteIsScreenSharing: remotePicture === "screen",
    /**
     * The contact's offer that rings here, while it rings: what the ring shows (audio or video, its `ts`) and what an
     * answer "as the call came" takes. Never the contact's latest signal: a picture change sent while it rings is not it.
     */
    ringingOffer: callState === "incoming" ? rangOffer : null,
    /**
     * The camera button: a camera or a screen can be turned on right now, even if the call started as audio; or the
     * camera that is on can be turned off, when the answer closed the lane (a contact that takes no picture) and only
     * the self-view shows it. Turned off there, it is not turned back on: nobody would see it.
     */
    canSendVideo: connected && (videoLaneOpen || picture === "camera"),
    /** The screen can be shared right now: a connected call with a video lane, voice or video, and a screen to capture. */
    canShareScreen: connected && videoLaneOpen && screenCapture,
    /**
     * Why a connected call cannot carry a screen: the peer's offer had no video section, or its answer refused
     * ours; or this app cannot capture one and says why (`CallMedia.screenUnavailable`). Null when it can, and
     * where there is no screen to capture and nothing to say (phones).
     */
    screenShareUnavailable: !connected ? null
      : screenCapture ? (videoLaneOpen ? null : "Your contact's app cannot show a screen in this call")
      : media?.screenUnavailable ?? null,
    /** Why sharing the screen just failed, for a few seconds. */
    screenShareError,
    /** Our last call rang out with no answer, for a few seconds. */
    noAnswer,
    /**
     * Our call rings the contact: it is `offering` and its offer went out. Not while the microphone or camera prompt is
     * open, nor while the connection gathers: the caller's ringback plays from here, as `RING_MS` counts.
     */
    offerSent,
    mediaProblem: mediaProblemShown?.problem ?? null,
    /** New at each `mediaProblem` shown, the same reason again too: the notice is drawn (and said) anew. */
    mediaProblemId: mediaProblemShown?.id,
    /** Whether `mediaProblem` was the microphone, the camera (the call goes on without it) or both. */
    mediaProblemOf,
    /** Our last call never connected: ICE found no path to the contact (a VPN or firewall may block calls). */
    noPath,
    dismissNoPath,
    /**
     * The system paused our microphone while the call is on (an iPhone's Home Screen web app with its screen locked):
     * the contact hears nothing until it comes back. Not the person's own mute (`isMuted`).
     */
    micPaused,
    callStartedAt,
    /**
     * The connected call lost its path (a network change, a contact that went away) and waits for it or is getting it
     * back: the call window says "Reconnecting...". `callState` stays "connected"; the call ends as usual if the path
     * does not come back in time.
     */
    reconnecting,
    /**
     * A call is on in another chat of this app. A call that rings here then offers "End and answer": `acceptCall` ends
     * that call first, and `startCall` places nothing until it has ended.
     */
    otherCallOn,
    /**
     * "Hide my IP from contacts" is on and this app's media cannot keep to the relay: `startCall` and `acceptCall`
     * refuse every call (`CallRelayError("relayOnly")`), live chat or not. The call buttons say so before anything else.
     */
    relayOnlyCallsOff: relayOnly === true && !(media ?? browserMedia).keepsToRelays,
    startCall,
    acceptCall,
    hangUp,
    rejectCall,
    toggleMute,
    toggleVideo,
    toggleScreenShare,
    /** The microphone and camera can be switched in the call: the page's own capture, or a `media` that chooses devices. */
    canSwitchDevices: !media || !!media.choosesDevices,
    switchMicrophone,
    switchCamera,
  };
}
