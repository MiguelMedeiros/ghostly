import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import { VOICE_LIMITS, formatVoiceDuration, type VoiceMeta } from "@ghostly/core";
import { anyCallOn, subscribeCalls } from "@ghostly/react";
import { mediaDeniedText, toChosenSpeaker } from "../../lib/mediaDevices";
import { MICROPHONE_MESSAGES, MicrophoneError, VoiceRecorder, canRecordVoice, type MicrophoneProblem } from "../../lib/voiceRecorder";
import { useT, type Translate } from "../../contexts/I18nContext";
import { useIsLocked } from "../../contexts/LockScreenContext";
import { composingKey } from "../../hooks/useComposition";
import { androidApp } from "../../lib/touchOnly";
import { openAppSettings } from "../../desktop/androidCameraRefusal";

/** The microphone's own problems, in the person's language; a browser's words about it stay as they are. */
function microphoneText(t: Translate, problem: MicrophoneProblem): string {
  switch (problem) {
    // On an iPhone or iPad, only the Settings app turns a refused microphone back on: it says where. The Android app
    // has no browser: Android asks again, or (once it no longer asks) only its settings allow it.
    case "denied": return androidApp() ? t("chat.voice.micDeniedAndroid")
      : mediaDeniedText() === "settings.media.deniedIos" ? t("settings.media.deniedIos") : t("chat.voice.micDenied");
    case "unavailable": return t("chat.voice.micUnavailable");
    case "unsupported": return t("chat.voice.micUnsupported");
  }
}
import { LiveWaveform, PROGRESS_STEP_MS, Waveform } from "./Waveform";
import "./voice.css";
import { problemLine } from "../../lib/problemText";

/**
 * Whether the browser will ask the person for the microphone before it answers: its question comes up over the page.
 * The iPhone's web app asks again at each launch. Undefined where the browser can't say.
 */
async function microphoneAsks(): Promise<boolean | undefined> {
  try {
    const state = (await navigator.permissions?.query({ name: "microphone" as PermissionName }))?.state;
    return state === undefined ? undefined : state === "prompt";
  } catch {
    return undefined;
  }
}

type Mode = "idle" | "hold" | "locked";
type Phase = "starting" | "recording" | "paused" | "sending";

/** Released sooner than this, a press was a tap: on touch a hint, with a mouse hands-free recording. */
const TAP_MS = 300;
/**
 * A mouse let go before this much was recorded (a slow click, a microphone still waking up) meant
 * "record", not "send": it records hands-free, as a click does in WhatsApp Web.
 */
const MOUSE_SEND_MS = 1000;
/** How far the finger travels to cancel (sideways) or to lock (up). */
const CANCEL_PX = 110;
const LOCK_PX = 80;
const HINT_MS = 2500;
const PREVIEW_BARS = 40;
/**
 * A held press whose microphone took this long to answer: a person answered the browser's question about it, not a
 * microphone waking up. Used where the browser can't say beforehand that it will ask (no Permissions API for it).
 */
const ASKED_MS = 1500;
/** Esc throws away a recording shorter than this at once; a longer one asks first. */
const CONFIRM_MS = 3000;
/** How long the bin shows after a slide throws a recording away. */
const BIN_MS = 700;

interface Props {
  onSend(file: File, voice: VoiceMeta): Promise<string | null>;
  /** Why a voice message cannot be sent in this chat now; pressing the mic says so. */
  unavailable?: string;
  disabled?: boolean;
  /** `action`: a way out the line names (Android's settings for a refused microphone). */
  onError(message: string, action?: { label: string; run: () => void }): void;
  /** Recording or not: the composer hides its pickers meanwhile. */
  onActiveChange?(active: boolean): void;
  /** The microphone is taking sound (or about to): false while the recording is paused, its bar still open. */
  onRecordingChange?(recording: boolean): void;
}

const MicIcon = ({ size = 22, color = "currentColor" }: { size?: number; color?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z" /></svg>
);
// Points where the message goes: to the left where the app reads right to left.
const SendIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="rtl:-scale-x-100"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" /></svg>
);
const BinIcon = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <g className="voice-bin-lid"><polyline points="3 6 5 6 21 6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /></g>
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6M14 11v6" />
  </svg>
);
const PlayIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z" /></svg>
);
const PauseIcon = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
);

/**
 * The mic that takes the send button's place while the message is empty, as in WhatsApp.
 * Hold to record and release to send; slide sideways and let go to cancel, up to lock. A mouse click (or the
 * keyboard) records hands-free straight away, like WhatsApp Web. Hands-free, the mic becomes the
 * send button at once: one press sends. Beside it: discard, pause (listen back while paused) and
 * resume. Enter sends (on one of those buttons reached from the keyboard, it presses that button);
 * Esc discards, asking first once there is more than a few seconds to lose.
 */
export function VoiceRecorderButton({ onSend, unavailable, disabled, onError, onActiveChange, onRecordingChange }: Props) {
  const t = useT();
  const isLocked = useIsLocked();
  const lockedRef = useRef(isLocked);
  lockedRef.current = isLocked;
  const [mode, setMode] = useState<Mode>("idle");
  const [phase, setPhase] = useState<Phase>("starting");
  const [elapsed, setElapsed] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const [hint, setHint] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  const [preview, setPreview] = useState<{ peaks: number[]; playing: boolean } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [binned, setBinned] = useState(false);
  /** The microphone ended under the recording: it waits, paused for good, to be sent or discarded. */
  const [micEnded, setMicEnded] = useState(false);
  const callOn = useSyncExternalStore(subscribeCalls, anyCallOn, () => false);
  /** A call went on under the recording and paused it: Resume waits for the call to end. */
  const [callPaused, setCallPaused] = useState(false);
  /** A call went on since the microphone was asked for: read as it answers, before React shows `callPaused`. */
  const callPausedRef = useRef(false);
  const callWasOn = useRef(callOn);

  const recorderRef = useRef<VoiceRecorder | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  /** The bar's button a pointer pressed, while it keeps the focus that press gave it. */
  const pressedRef = useRef<Element | null>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  /** `armed`: slid past the cancel line, so letting go there throws the recording away. */
  const gestureRef = useRef<{ id: number; x: number; y: number; at: number; mouse: boolean; armed: boolean } | null>(null);
  /** A press on the send button (hands-free): it sends when that pointer lets go on it. */
  const sendPressRef = useRef<number | null>(null);
  /**
   * The click after a pointer gesture this button already acted on. Cleared by the next press too, so a
   * click the engine never delivered (a release away from the button) cannot swallow the next one.
   */
  const suppressClickRef = useRef(false);
  const sendingRef = useRef(false);
  /** Send was asked for before the microphone answered: it sends once it does. */
  const pendingSendRef = useRef(false);
  /**
   * The browser is asking the person for the microphone of this hold. Its question takes the touch: on an iPhone the
   * page never hears that touch end (no pointerup, no pointercancel), elsewhere it ends to answer. Either way the hold
   * can't go on, so the recording goes on hands-free once allowed, sent with a tap. False when the browser said it will
   * not ask (a microphone allowed already, only slow to open); undefined while it hasn't said, or can't.
   */
  const askingRef = useRef<boolean | undefined>(undefined);
  /** Whether the recording was running when Esc asked "discard?", so Keep carries on. */
  const confirmResumeRef = useRef(false);
  const modeRef = useRef<Mode>("idle");
  const confirmingRef = useRef(false);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const binTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewAudio = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const previewWave = useRef<HTMLDivElement>(null);
  /** The preview follows the sound in steps (PROGRESS_STEP_MS), not every frame. */
  const previewStep = useRef(0);
  /** The preview's player is being made: a second tap then waits for it instead of making another. */
  const previewPending = useRef(false);
  /** Moves on each stopPreview: a player made for an earlier preview is dropped when it comes. */
  const previewTurn = useRef(0);

  const setModeBoth = (next: Mode) => { modeRef.current = next; setMode(next); };
  const setConfirmingBoth = (next: boolean) => { confirmingRef.current = next; setConfirming(next); };
  const activeChange = useRef(onActiveChange);
  activeChange.current = onActiveChange;
  useEffect(() => { activeChange.current?.(mode !== "idle"); }, [mode]);
  // Paused (Pause, "Discard?", out of sight, the microphone ended) or sending, nothing is recorded: the contact stops
  // seeing "recording audio…" until it resumes.
  const taking = mode !== "idle" && (phase === "starting" || phase === "recording");
  const recordingChange = useRef(onRecordingChange);
  recordingChange.current = onRecordingChange;
  const takingRef = useRef(false);
  useEffect(() => {
    if (takingRef.current === taking) return;
    takingRef.current = taking;
    recordingChange.current?.(taking);
  }, [taking]);

  const showHint = useCallback((text: string) => {
    if (hintTimer.current) clearTimeout(hintTimer.current);
    setHint(text);
    hintTimer.current = setTimeout(() => setHint(null), HINT_MS);
  }, []);

  const stopPreview = useCallback(() => {
    previewTurn.current += 1;
    clearInterval(previewStep.current);
    const current = previewAudio.current;
    if (current) { current.audio.pause(); URL.revokeObjectURL(current.url); }
    previewAudio.current = null;
    setPreview(null);
  }, []);

  /** The bar is about to close (or its buttons to turn disabled) under the focus: it goes to the mic, which stays. */
  const focusOutOfBar = useCallback(() => {
    if (barRef.current?.contains(document.activeElement)) buttonRef.current?.focus();
  }, []);

  const reset = useCallback(() => {
    focusOutOfBar();
    stopPreview();
    recorderRef.current = null;
    gestureRef.current = null;
    sendPressRef.current = null;
    pendingSendRef.current = false;
    setConfirmingBoth(false);
    setModeBoth("idle");
    setPhase("starting");
    setMicEnded(false);
    callPausedRef.current = false;
    setCallPaused(false);
    setElapsed(0);
    setLevels([]);
    setDrag({ x: 0, y: 0 });
  }, [focusOutOfBar, stopPreview]);

  const cancel = useCallback((why?: string) => {
    recorderRef.current?.cancel();
    reset();
    setAnnounce(why ?? t("chat.voice.discarded"));
  }, [reset, t]);

  const send = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder || sendingRef.current) return;
    if (!recorder.recording && !recorder.paused && !recorder.ended) {
      // Hands-free, the send button shows before the microphone answers: a press then is kept, not lost.
      if (modeRef.current === "locked") { pendingSendRef.current = true; setPhase("sending"); return; }
      return cancel();
    }
    const locked = modeRef.current === "locked";
    sendingRef.current = true;
    // Sending turns the bin and Pause disabled before the bar goes.
    focusOutOfBar();
    setConfirmingBoth(false);
    setPhase("sending");
    stopPreview();
    try {
      const recording = await recorder.stop();
      reset();
      if (!recording) { showHint(recorder.silent ? t("chat.voice.silent") : locked ? t("chat.voice.tooShort") : t("chat.voice.tooShortHold")); return; }
      setAnnounce(t("chat.voice.sent"));
      const error = await onSend(recording.file, recording.voice);
      if (error) onError(error);
    } finally {
      sendingRef.current = false;
    }
  }, [cancel, reset, focusOutOfBar, stopPreview, showHint, onSend, onError, t]);

  const lock = useCallback(() => {
    gestureRef.current = null;
    setDrag({ x: 0, y: 0 });
    setModeBoth("locked");
    setAnnounce(t("chat.voice.handsFree"));
    buttonRef.current?.focus();
  }, [t]);

  const pauseRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder?.recording) return;
    recorder.pause();
    setPhase("paused");
    setElapsed(recorder.elapsed());
    // Fewer bars than a message: the bar beside it has buttons on both sides.
    setPreview({ peaks: recorder.peaks(PREVIEW_BARS), playing: false });
  }, []);

  const begin = useCallback(async (next: Exclude<Mode, "idle">) => {
    if (disabled || recorderRef.current) return;
    if (unavailable) { onError(unavailable); return; }
    if (!canRecordVoice()) { onError(microphoneText(t, "unsupported")); return; }
    const recorder = new VoiceRecorder();
    recorderRef.current = recorder;
    recorder.onLevel = () => setLevels(recorder.recentLevels(48));
    recorder.onLimit = () => { showHint(t("chat.voice.limit", { minutes: VOICE_LIMITS.maxDurationMs / 60_000 })); void send(); };
    // The microphone went: what was recorded shows as a paused recording, to play, send or discard.
    recorder.onEnded = () => {
      if (recorderRef.current !== recorder || sendingRef.current) return;
      // Pause turns disabled under the focus.
      focusOutOfBar();
      setMicEnded(true);
      setPhase("paused");
      setElapsed(recorder.elapsed());
      setPreview({ peaks: recorder.peaks(PREVIEW_BARS), playing: false });
      showHint(microphoneText(t, "unavailable"));
    };
    setModeBoth(next);
    setPhase("starting");
    askingRef.current = undefined;
    const pressedAt = performance.now();
    if (next === "hold") void microphoneAsks().then((asks) => { if (recorderRef.current === recorder) askingRef.current = asks; });
    const callBefore = anyCallOn();
    try {
      await recorder.start();
    } catch (error) {
      if (recorderRef.current === recorder) reset();
      // Refused in the Android app: Android's own page for Ghostly, where a microphone it no longer asks for is allowed.
      const settings = error instanceof MicrophoneError && error.problem === "denied" && androidApp()
        ? { label: t("settings.noticesOpenSettings"), run: () => void openAppSettings() } : undefined;
      onError(error instanceof MicrophoneError && error.message === MICROPHONE_MESSAGES[error.problem] ? microphoneText(t, error.problem)
        : error instanceof Error ? problemLine(error, t) : microphoneText(t, "unavailable"), settings);
      return;
    }
    if (recorderRef.current !== recorder) return;
    const asked = askingRef.current ?? performance.now() - pressedAt >= ASKED_MS;
    askingRef.current = undefined;
    setAnnounce(t("chat.voice.recording"));
    if (pendingSendRef.current) { pendingSendRef.current = false; void send(); return; }
    // Still held after the browser's question: the finger that answered it is not on the mic any more, whatever the page
    // heard. It records hands-free, to send with a tap, rather than running on with nothing to let go of.
    if (modeRef.current === "hold" && asked) lock();
    setPhase("recording");
    // A call went on while the microphone was asked for: it is not taken in, the recording waits paused for its end.
    // So does one that followed a call the recording was started in, ended while the microphone was asked for.
    if (anyCallOn() && (!callBefore || callPausedRef.current)) { pauseRecording(); setAnnounce(t("chat.voice.callPaused")); }
  }, [disabled, unavailable, onError, reset, showHint, send, focusOutOfBar, lock, pauseRecording, t]);

  // A chat left mid-recording gives the microphone back, and the contact stops seeing "recording audio…".
  useEffect(() => () => {
    recorderRef.current?.cancel();
    if (modeRef.current !== "idle") activeChange.current?.(false);
    if (takingRef.current) recordingChange.current?.(false);
    clearInterval(previewStep.current);
    if (previewAudio.current) URL.revokeObjectURL(previewAudio.current.url);
    if (hintTimer.current) clearTimeout(hintTimer.current);
    if (binTimer.current) clearTimeout(binTimer.current);
  }, []);

  // The clock, while anything is recorded.
  useEffect(() => {
    if (mode === "idle") return;
    const timer = setInterval(() => setElapsed(recorderRef.current?.elapsed() ?? 0), 200);
    return () => clearInterval(timer);
  }, [mode]);

  const resumeRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder?.paused) return;
    stopPreview();
    recorder.resume();
    setPhase("recording");
  }, [stopPreview]);

  /** Esc: a short recording goes at once; a longer one waits, paused, for "Discard?" to be answered. */
  const askDiscard = useCallback(() => {
    const recorder = recorderRef.current;
    if (modeRef.current !== "locked" || !recorder || recorder.elapsed() < CONFIRM_MS) return cancel();
    confirmResumeRef.current = recorder.recording;
    pauseRecording();
    setConfirmingBoth(true);
  }, [cancel, pauseRecording]);

  const keep = useCallback(() => {
    setConfirmingBoth(false);
    if (confirmResumeRef.current) resumeRecording();
    buttonRef.current?.focus();
  }, [resumeRecording]);

  useEffect(() => { if (confirming) keepRef.current?.focus(); }, [confirming]);

  /**
   * One of the bar's buttons, reached from the keyboard: Enter presses it (the bin discards, it does not send).
   * The one a click left the focus on (Resume, say) is not, so Enter there still sends.
   */
  const keyboardOnBarButton = (target: EventTarget | null) => {
    const button = target instanceof Element ? target.closest("button") : null;
    return !!button && !!barRef.current?.contains(button) && button !== pressedRef.current;
  };

  /**
   * Safari, WKWebView, Firefox on macOS and iOS give a clicked button no focus, so no blur would ever clear the
   * press: Tab back to it later and Enter sent instead of pressing it. A press counts only while the button holds
   * the focus that press gave it.
   */
  const keepPressOnlyWithFocus = () => {
    if (pressedRef.current && document.activeElement !== pressedRef.current) pressedRef.current = null;
  };

  // The app locking (the time away, say, while a long message is recorded hands-free) stops the recording at once and
  // gives the microphone back. What was recorded is thrown away, never sent: a recording keeps no draft to come back to.
  useEffect(() => {
    if (isLocked && recorderRef.current && !sendingRef.current) cancel();
  }, [isLocked, cancel]);

  // Android silences the microphone of an app out of sight (Home, the screen off) a few seconds after it goes, and the
  // page is never told: the track stays live, the clock runs, and the rest of the recording is silence. Hands-free, it
  // pauses as the page goes out of sight and comes back paused, with its preview, to resume, listen to or send.
  useEffect(() => {
    if (mode !== "locked" || phase !== "recording" || !androidApp()) return;
    const onHidden = () => { if (document.visibilityState === "hidden") pauseRecording(); };
    onHidden();
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", pauseRecording);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", pauseRecording);
    };
  }, [mode, phase, pauseRecording]);

  // A call going on (placed or answered, in any chat) pauses the recording: the microphone would take in the call, and
  // at the limit the note would send itself to this chat. A held one turns hands-free, since the finger is on the call
  // now. It waits, paused, to be sent or discarded; one started during a call is recorded as asked. So does one already
  // paused (by hand, asking "Discard?", whose Keep then keeps it paused) or whose microphone is still being asked for.
  useEffect(() => {
    const began = callOn && !callWasOn.current;
    callWasOn.current = callOn;
    if (!callOn) { callPausedRef.current = false; setCallPaused(false); return; }
    const recorder = recorderRef.current;
    if (!began || !recorder || recorder.ended || sendingRef.current) return;
    // The release of that finger, and the click after it, land on Send: they send nothing.
    if (modeRef.current === "hold") { suppressClickRef.current = true; lock(); }
    // Resume turns disabled under the focus.
    focusOutOfBar();
    pauseRecording();
    confirmResumeRef.current = false;
    callPausedRef.current = true;
    setCallPaused(true);
    // Said, as Resume says it: a bar that stops with no word looks like a recording that broke.
    setAnnounce(t("chat.voice.callPaused"));
  }, [callOn, lock, focusOutOfBar, pauseRecording, t]);

  // Esc discards, Enter sends: wherever focus is while recording. Asking "discard?", Esc keeps. Not the keys of the
  // lock screen, nor of another dialog over the page (the lock screen is one): those keys are theirs. Most of the app's
  // panels (Message details, the connection panel) are a `role="dialog"` box, not a `<dialog>`, and a menu (a message's
  // ⋮) is a group of buttons: Enter there presses its row. The bar's own "discard?" is an alertdialog in the bar, and its
  // keys stay the bar's. Nor the keys of an input method composing in a field (chat search in Japanese): its Enter
  // picks a candidate and its Escape drops one.
  useEffect(() => {
    if (mode === "idle") return;
    let composedAt: number | null = null;
    const onCompositionEnd = (event: CompositionEvent) => { composedAt = event.timeStamp; };
    const onKey = (event: globalThis.KeyboardEvent) => {
      const ended = composedAt;
      composedAt = null;
      if (composingKey(event, ended)) return;
      if (sendingRef.current || lockedRef.current) return;
      const dialog = event.target instanceof Element ? event.target.closest("dialog, [role=dialog], [role=alertdialog], [data-menu]") : null;
      if (dialog && !dialog.contains(buttonRef.current) && !barRef.current?.contains(dialog)) return;
      if (confirmingRef.current) {
        if (event.key === "Escape") { event.preventDefault(); keep(); }
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); askDiscard(); }
      else if (event.key === "Enter" && !event.repeat && modeRef.current === "locked" && !keyboardOnBarButton(event.target)) { event.preventDefault(); void send(); }
    };
    document.addEventListener("compositionend", onCompositionEnd, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("compositionend", onCompositionEnd, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [mode, askDiscard, keep, send]);

  const bin = useCallback(() => {
    if (binTimer.current) clearTimeout(binTimer.current);
    setBinned(true);
    binTimer.current = setTimeout(() => setBinned(false), BIN_MS);
  }, []);

  const direction = () => (buttonRef.current && getComputedStyle(buttonRef.current).direction === "rtl" ? -1 : 1);

  /** A short buzz where the device has one (Android): the cancel line crossed, a recording thrown away. */
  const buzz = () => { try { navigator.vibrate?.(10); } catch { /* no vibration here */ } };

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    suppressClickRef.current = false;
    if (event.button !== 0) return;
    if (modeRef.current === "locked") { sendPressRef.current = event.pointerId; return; }
    if (modeRef.current !== "idle") return;
    event.preventDefault();
    gestureRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY, at: Date.now(), mouse: event.pointerType === "mouse", armed: false };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic events have no pointer to hold */ }
    void begin("hold");
  };

  /**
   * Sideways, the mic follows the finger; past the cancel line the hint turns into the bin, and letting go there throws
   * the recording away (sliding back takes that back). Up, it locks at once, unless the bin is showing.
   */
  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.id !== event.pointerId || modeRef.current !== "hold") return;
    const x = (event.clientX - gesture.x) * direction();
    const y = event.clientY - gesture.y;
    const armed = x <= -CANCEL_PX;
    if (!armed && y < -LOCK_PX) { suppressClickRef.current = true; lock(); return; }
    if (armed && !gesture.armed) buzz();
    gesture.armed = armed;
    setDrag({ x: Math.min(0, x), y: armed ? 0 : Math.min(0, y) });
  };

  /** A hold whose microphone has not answered yet because the browser asks the person for it (or took a person's time). */
  const askedDuringHold = () => {
    const recorder = recorderRef.current, gesture = gestureRef.current;
    if (modeRef.current !== "hold" || !recorder || recorder.recording || recorder.paused || recorder.ended) return false;
    return askingRef.current ?? (!!gesture && Date.now() - gesture.at >= ASKED_MS);
  };

  const onPointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    // Hands-free: the send button sends as the press ends on it, whether or not a click follows.
    if (modeRef.current === "locked") {
      if (sendPressRef.current !== event.pointerId) return;
      sendPressRef.current = null;
      suppressClickRef.current = true;
      void send();
      return;
    }
    const gesture = gestureRef.current;
    if (!gesture || gesture.id !== event.pointerId || modeRef.current !== "hold") return;
    suppressClickRef.current = true;
    // Let go to answer the browser's question about the microphone: what it allows is recorded hands-free.
    if (askedDuringHold()) return lock();
    gestureRef.current = null;
    // Let go past the cancel line: thrown away, never sent. Where it lets go counts too, for a quick flick whose last
    // stretch no move reported.
    if (gesture.armed || (event.clientX - gesture.x) * direction() <= -CANCEL_PX) {
      cancel(t("chat.voice.discarded"));
      bin();
      buzz();
      return;
    }
    const tap = Date.now() - gesture.at < TAP_MS;
    if (gesture.mouse) {
      const recorder = recorderRef.current;
      if (tap || !recorder?.recording || recorder.elapsed() < MOUSE_SEND_MS) return lock();
      void send();
      return;
    }
    // A tap on a touch screen was a question.
    if (tap) { cancel(""); showHint(t("chat.voice.holdHint")); return; }
    void send();
  };

  const onPointerCancel = () => {
    sendPressRef.current = null;
    // The browser's question about the microphone took the touch: the recording it allows goes on hands-free.
    if (askedDuringHold()) lock();
    else if (modeRef.current === "hold") cancel(t("chat.voice.cancelled"));
  };

  const onClick = () => {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    // The keyboard (or assistive tech) pressed it: hands-free, since there is nothing to hold.
    if (modeRef.current === "idle") void begin("locked");
    else if (modeRef.current === "locked") void send();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    // A key press is not the click of a pointer gesture: Space sends even after a lock whose click never came.
    suppressClickRef.current = false;
    // Enter on the focused send button is the document's Enter: send once.
    if (event.key === "Enter" && modeRef.current === "locked") event.preventDefault();
  };

  const togglePause = () => {
    if (recorderRef.current?.paused) resumeRecording();
    else pauseRecording();
  };

  const togglePreview = async () => {
    const recorder = recorderRef.current;
    const held = () => recorder?.paused || recorder?.ended;
    if (!recorder || !held()) return;
    const current = previewAudio.current;
    if (current && !current.audio.paused) { current.audio.pause(); return; }
    let audio = current?.audio;
    if (!audio) {
      if (previewPending.current) return;
      previewPending.current = true;
      const turn = previewTurn.current;
      // Stopped (sent, resumed, discarded, the chat left) while the recording so far was being read: nothing plays.
      const gone = () => turn !== previewTurn.current || recorderRef.current !== recorder || !held();
      let blob: Blob;
      try { blob = await recorder.preview(); } finally { previewPending.current = false; }
      if (gone()) return;
      const url = URL.createObjectURL(blob);
      audio = new Audio(url);
      const total = recorder.elapsed() / 1000;
      const show = () => previewWave.current?.style.setProperty("--voice-progress", String(Math.min(1, audio!.currentTime / Math.max(0.001, total))));
      const follow = () => {
        clearInterval(previewStep.current);
        show();
        previewStep.current = window.setInterval(() => { if (audio!.paused) clearInterval(previewStep.current); else show(); }, PROGRESS_STEP_MS);
      };
      audio.addEventListener("play", () => { setPreview((p) => p && { ...p, playing: true }); follow(); });
      audio.addEventListener("pause", () => { clearInterval(previewStep.current); show(); setPreview((p) => p && { ...p, playing: false }); });
      audio.addEventListener("ended", () => { previewWave.current?.style.setProperty("--voice-progress", "0"); setPreview((p) => p && { ...p, playing: false }); });
      previewAudio.current = { audio, url };
      await toChosenSpeaker(audio);
      // Stopped while it found the speaker: stopPreview has let this player go already.
      if (gone()) return;
    }
    await audio.play().catch(() => onError(t("chat.voice.previewFailed")));
  };

  const recording = mode !== "idle";
  const paused = phase === "paused";
  const sending = phase === "sending";
  const nearLock = drag.y < -LOCK_PX / 2;
  const slideFade = Math.max(0.15, 1 - Math.abs(drag.x) / CANCEL_PX);
  const armed = mode === "hold" && drag.x <= -CANCEL_PX;
  // The mic and the hint move with the finger together, as far as the cancel line: the mic on screen (to the right where
  // the app reads right to left), the hint by its end margin, so a longer language's words shorten between the clock and
  // the mic rather than run under either.
  const travel = mode === "hold" ? Math.min(CANCEL_PX, -drag.x) : 0;
  const follow = -travel * direction();
  const time = formatVoiceDuration(elapsed);
  // The clock in words, for a screen reader: a name on a plain span is no name, and it read the bare "0:03". Not live:
  // read where it is, not every second.
  const said = <span className="sr-only">{t("chat.voice.recorded", { time })}</span>;
  const locked = mode === "locked";
  // Turned off by a call, Resume says what it waits for.
  const pauseLabel = !paused ? t("chat.file.pause") : callPaused ? t("chat.voice.resumeAfterCall") : t("chat.file.resume");

  return (
    <>
      {recording && (
        <div ref={barRef} className="voice-bar" data-testid="voice-bar" data-mode={mode} data-phase={phase} data-confirming={confirming || undefined} data-cancel={armed ? "armed" : undefined} role="group" aria-label={t("chat.voice.message")}
          onPointerDownCapture={(event) => { pressedRef.current = event.target instanceof Element ? event.target.closest("button") : null; }}
          onPointerUpCapture={keepPressOnlyWithFocus}
          onClickCapture={keepPressOnlyWithFocus}
          onBlur={(event) => { if (event.target === pressedRef.current) pressedRef.current = null; }}>
          {confirming ? (
            <div className="voice-confirm" role="alertdialog" aria-label={t("chat.voice.discardAsk")} data-testid="voice-confirm">
              <span className="voice-confirm-text">{t("chat.voice.discardAsk")}</span>
              <button ref={keepRef} type="button" className="voice-text-button tap-target" data-testid="voice-confirm-keep" onClick={keep}>{t("chat.voice.keep")}</button>
              <button type="button" className="voice-text-button voice-text-danger tap-target" data-testid="voice-confirm-discard" onClick={() => cancel()}>{t("chat.voice.discard")}</button>
            </div>
          ) : (
            <>
              {locked && (
                <button type="button" className="voice-icon-button tap-target" data-testid="voice-delete" aria-label={t("chat.voice.discard")} title={t("chat.voice.discard")} disabled={sending} onClick={() => cancel()}>
                  <BinIcon />
                </button>
              )}
              {paused && preview ? (
                <>
                  <button type="button" className="voice-icon-button voice-preview-play tap-target" data-testid="voice-preview"
                    aria-label={preview.playing ? t("chat.voice.pausePlayback") : t("chat.voice.playback")} title={preview.playing ? t("chat.voice.pausePlayback") : t("chat.voice.playback")} onClick={() => void togglePreview()}>
                    {preview.playing ? <PauseIcon /> : <PlayIcon />}
                  </button>
                  <Waveform ref={previewWave} peaks={preview.peaks} className="voice-preview-wave" data-testid="voice-preview-wave" style={{ ["--voice-fill" as string]: "var(--color-accent)" }} />
                  <span className="text-[13px] tabular-nums text-text-secondary min-w-[36px]" data-testid="voice-timer" aria-hidden="true">{time}</span>
                  {said}
                </>
              ) : (
                <>
                  {/* Past the cancel line the bin takes the dot's place, in the dot's room: nothing beside it moves. */}
                  {armed ? <span className="voice-bar-bin" aria-hidden="true"><BinIcon size={18} /></span> : <span className="voice-bar-dot" aria-hidden="true" />}
                  <span className="text-[15px] tabular-nums text-text-primary min-w-[40px]" data-testid="voice-timer" aria-hidden="true">{time}</span>
                  {said}
                  {mode === "hold" ? (
                    <>
                      <LiveWaveform levels={levels} bars={24} className="voice-hold-live" />
                      <span className="voice-slide" style={{ marginInlineEnd: travel }} data-testid="voice-slide">
                        {armed ? (
                          <span className="voice-slide-text voice-slide-armed">{t("chat.voice.releaseCancel")}</span>
                        ) : (
                          <span className="voice-slide-fade" style={{ opacity: slideFade }}>
                            <svg className="voice-slide-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>
                            <span className="voice-slide-text">{t("chat.voice.slideCancel")}</span>
                          </span>
                        )}
                      </span>
                    </>
                  ) : (
                    <LiveWaveform levels={levels} />
                  )}
                </>
              )}
              {locked && (
                <button type="button" className="voice-icon-button voice-pause-button tap-target" data-testid="voice-pause" data-paused={paused || undefined}
                  disabled={phase === "starting" || sending || micEnded || callPaused}
                  aria-label={pauseLabel} title={pauseLabel} onClick={togglePause}>
                  {paused ? <MicIcon size={20} color="var(--color-danger)" /> : <PauseIcon size={20} />}
                </button>
              )}
            </>
          )}
        </div>
      )}

      {mode === "hold" && (
        <div className="voice-lock" data-testid="voice-lock-hint" data-near={nearLock ? "true" : "false"} style={{ transform: `translateY(${Math.max(-LOCK_PX, drag.y) * 0.5}px)` }} aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="5" y="11" width="14" height="10" rx="2" />
            {/* Open until the finger is nearly there, then it snaps shut. */}
            <path d={nearLock ? "M8 11V7a4 4 0 0 1 8 0v4" : "M8 11V7a4 4 0 0 1 7.8-1.2"} />
          </svg>
          <svg className="voice-lock-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><polyline points="18 15 12 9 6 15" /></svg>
        </div>
      )}

      {binned && (
        <div className="voice-binned" data-testid="voice-binned" aria-hidden="true"><BinIcon size={22} /></div>
      )}

      {hint && <div className="voice-hint" role="status" data-testid="voice-hint">{hint}</div>}
      <span className="sr-only" aria-live="polite">{announce}</span>

      <button
        ref={buttonRef}
        type="button"
        data-testid={locked ? "voice-send" : "voice-record"}
        data-mode={mode}
        data-cancel={armed ? "armed" : undefined}
        data-dragging={drag.x < 0 || undefined}
        aria-label={locked ? t("chat.send") : t("chat.voice.record")}
        aria-disabled={disabled || !!unavailable || undefined}
        aria-busy={sending || undefined}
        title={locked ? t("chat.send") : mode === "idle" ? (unavailable ?? t("chat.voice.recordHint")) : undefined}
        disabled={disabled}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        // A press that leaves the send button is not a press on it: letting go back on it later sends nothing.
        onPointerLeave={() => { sendPressRef.current = null; }}
        onClick={onClick}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => event.preventDefault()}
        style={{ touchAction: "none", ...(follow ? { ["--voice-drag" as string]: `${follow}px` } : {}) }}
        className={`voice-record-button relative w-11 h-11 touch:w-12 touch:h-12 flex items-center justify-center rounded-full shrink-0 cursor-pointer select-none bg-accent text-on-accent hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${unavailable ? "opacity-60" : ""}`}
      >
        {/* One element either way (so a press's target never leaves the page); the send icon pops in by CSS. */}
        <span className="voice-button-icon">{locked ? <SendIcon /> : <MicIcon />}</span>
      </button>
    </>
  );
}
