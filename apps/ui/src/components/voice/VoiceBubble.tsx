import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { formatVoiceDuration, type VoiceMeta } from "@ghostly/core";
import { useOptionalI18n, useT } from "../../contexts/I18nContext";
import { useFileActions } from "../../hooks/useFileActions";
import { useFocusKept } from "../../hooks/useFocusKept";
import { useTransfer } from "../../hooks/useServicesPlatform";
import { languageTag } from "../../lib/documentLanguage";
import { canRetryFile, failedReason, fileHeld, fileStatus, groupFileHint, isGroupFile, sentWhole, stalledAction } from "../../lib/fileStatus";
import { formatFileSize } from "../../lib/format";
import type { ChatFile } from "../../lib/types";
import {
  applyVoiceRate,
  claimPlayback,
  formatVoiceRate,
  isVoicePlayed,
  markVoicePlayed,
  nextVoiceRate,
  onVoiceRate,
  playNextVoice,
  registerVoicePlayer,
  releasePlayback,
  voiceRate,
} from "../../lib/voicePlayback";
import { forgetPosition, holdPlayback, playingFrom, rememberPosition, rememberedPosition, takePlayback, usePlayingChat } from "../../lib/nowPlaying";
import { decodeToWav } from "../../lib/voiceDecode";
import { followSpeaker } from "../../lib/mediaDevices";
import { claimMediaSession, mediaSessionPosition, mediaSessionState, releaseMediaSession, type MediaSessionPlayer } from "../../lib/mediaSession";
import { FORCED_EDGE, ProgressRing, RefusalSaid, RoundRetry, WhyButton, WhyText } from "../chat/RoundRetry";
import { NAME, withName } from "../apps/aroundName";
import { PROGRESS_STEP_MS, Waveform } from "./Waveform";
import "./voice.css";
import { problemLine, saveProblemLine } from "../../lib/problemText";
import { downloadFile, downloadName } from "../../lib/fileDownload";
import { FilesStillComing } from "../chat/FilesStillComing";

type PlayState = "idle" | "loading" | "playing" | "paused";

const FORMATS: Record<string, string> = { "audio/webm": "WebM", "audio/ogg": "Ogg", "audio/mp4": "M4A", "audio/x-m4a": "M4A", "audio/mpeg": "MP3", "audio/aac": "AAC", "audio/wav": "WAV" };
/** A file answer under the waveform (Decline, Pause, Resume, Cancel): on any touch screen 44 px tall, as FileBubble's. */
const pill = `text-xs px-2.5 py-0.5 touch:min-h-11 touch:px-4 rounded-full bg-black/20 hover:bg-black/30 border-none ${FORCED_EDGE} text-inherit cursor-pointer transition-colors`;
const formatOf = (mime: string) => FORMATS[mime.split(";")[0]!.trim().toLowerCase()] ?? (mime || "unknown");

/** What went wrong, for whoever debugs the next failure: the console in dev builds, `data-error` always. */
function describeFailure(what: string, error: unknown): string {
  if (typeof MediaError !== "undefined" && error instanceof MediaError) return `${what}: MediaError ${error.code}${error.message ? ` (${error.message})` : ""}`;
  if (error instanceof Error || (typeof DOMException !== "undefined" && error instanceof DOMException)) return `${what}: ${(error as Error).name}${(error as Error).message ? ` (${(error as Error).message})` : ""}`;
  return `${what}: ${String(error)}`;
}

/**
 * A voice message in the chat: play and pause, a waveform that fills as it plays and can be
 * tapped or dragged to move, the time, a speed shared by every voice message, and — for one
 * received — a mark until it has been listened to. The bytes are read only when it first
 * plays; the waveform was measured by the sender, so nothing is decoded to draw it.
 */
export function VoiceBubble({ file, sender, peerName: named, timestamp }: { file: ChatFile & { voice: VoiceMeta }; sender: "me" | "peer"; peerName?: string; timestamp: number }) {
  const t = useT();
  const peerName = named ?? t("pairing.contact");
  const { platform, transfer, restoring } = useTransfer(file.id);
  const locale = languageTag(useOptionalI18n()?.language ?? "en");
  // No transfer is "finished" only once the engine has put its kept transfers back after a start (as AudioBubble).
  const ready = (transfer === null && !restoring) || transfer?.state === "done";
  const seconds = file.voice.duration / 1000;

  const [state, setState] = useState<PlayState>("idle");
  // Paused or left part-way earlier in this session: it goes on from there (lib/nowPlaying.ts).
  const [position, setPosition] = useState(() => rememberedPosition(file.id)?.at ?? 0);
  const [rate, setRate] = useState(voiceRate);
  const [played, setPlayed] = useState(() => sender === "me" || isVoicePlayed(file.id));
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saveUrl, setSaveUrl] = useState<string | null>(null);
  // Download refused for the files still coming (`heldRoom`): which ones, from which chat, show under the offer (AudioBubble).
  const { act, actionError, setActionError, heldRoom, acceptRef } = useFileActions(platform, file.id);
  /** A resend or a request asked for, until the transfer answers by moving on. */
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState(false);
  const whyId = useId();
  useEffect(() => setBusy(false), [transfer?.state, transfer?.stalled]);

  const rootRef = useRef<HTMLDivElement>(null);
  // A Cancel in the list of files still coming, or the ⓘ, gone with the refusal: the focus goes to Download.
  useFocusKept(rootRef, () => acceptRef.current);
  const playRef = useRef<HTMLButtonElement>(null);
  const waveRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /**
   * Lets go of what the player holds besides its URLs: it stops following the speaker chosen in Settings. Taken back
   * from the app (it played on while the chat was away), all that it holds.
   */
  const letGoRef = useRef<(() => void) | null>(null);
  /** The player's events drive this bubble until it hands the player to the app. */
  const listenRef = useRef<AbortController | null>(null);
  const blobRef = useRef<Blob | null>(null);
  const urlsRef = useRef<string[]>([]);
  const stepRef = useRef(0);
  const positionRef = useRef(position);
  /** The message it is in, found when it starts: the bar's tap opens the chat there. */
  const messageRef = useRef<string | undefined>(undefined);
  /** What the now-playing bar shows of it, should it play on away from here. */
  const chat = usePlayingChat();
  const trackRef = useRef({ title: "", label: "", from: "", chat });
  trackRef.current = { title: t("chat.voice.message"), label: t("chat.voice.message"), from: playingFrom(sender === "me", t("chat.reply.you"), peerName, chat), chat };
  const loadingRef = useRef<Promise<HTMLAudioElement | null> | null>(null);
  /** A play() is being started: its own rejection reports what went wrong, not the element's error event. */
  const startingRef = useRef(false);
  /** Whether the recording is already playing from a WAV decoded from it (the fallback, tried once). */
  const decodedRef = useRef(false);
  /** What the system's media controls call: set on every render, below, once every function it names exists. */
  const mediaRef = useRef<MediaSessionPlayer | null>(null);
  /** Whether the bubble is still on screen: a load or a start that finishes later must not play for nobody. */
  const mountedRef = useRef(true);
  /** Each play() takes a turn; a pause, another play or leaving the screen ends it, and a late load then stays silent. */
  const turnRef = useRef(0);
  /** Whether the latest turn still wants to play (a pause or leaving the screen says no). */
  const wantedRef = useRef(false);

  const objectUrl = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    urlsRef.current.push(url);
    return url;
  };

  const report = useCallback((what: string, error: unknown) => {
    const detail = describeFailure(what, error);
    setFailure(detail);
    if (import.meta.env.DEV) console.warn(`[voice] ${detail}`, { file: file.id, mime: file.mime, decoded: decodedRef.current });
  }, [file.id, file.mime]);

  /** It will not play here: say so plainly, and offer the file to save. */
  const giveUp = useCallback((message: string) => {
    if (!mountedRef.current) return;
    if (blobRef.current) setSaveUrl((url) => url ?? objectUrl(blobRef.current!));
    setProblem(message);
  }, []);
  const cannotPlayHere = useCallback(
    () => giveUp(t("chat.voice.cantPlay", { format: formatOf(file.mime) })),
    [giveUp, file.mime, t],
  );

  const showProgress = useCallback((at: number) => {
    positionRef.current = at;
    waveRef.current?.style.setProperty("--voice-progress", String(Math.min(1, Math.max(0, at / Math.max(0.001, seconds)))));
  }, [seconds]);

  const stopSteps = () => clearInterval(stepRef.current);
  /**
   * The waveform follows the sound at the time label's pace, not every frame: each step is a style recalc and a
   * layout of the page. The knob glides between steps on the compositor (voice.css, `.voice-wave-knob`).
   */
  const followAudio = useCallback(() => {
    stopSteps();
    const tick = () => {
      const audio = audioRef.current;
      if (!audio || audio.paused) { stopSteps(); return; }
      showProgress(audio.currentTime);
    };
    stepRef.current = window.setInterval(tick, PROGRESS_STEP_MS);
  }, [showProgress]);

  /** The recording decoded by Web Audio and played as WAV, when `<audio>` has no decoder for its own type. Once. */
  const switchToDecoded = useCallback(async (audio: HTMLAudioElement): Promise<boolean> => {
    if (decodedRef.current || !blobRef.current) return false;
    decodedRef.current = true;
    const wav = await decodeToWav(blobRef.current, file.voice.duration);
    if (!mountedRef.current) return false;
    if (!wav) { report("decode", new Error("Web Audio could not decode it either")); return false; }
    audio.src = objectUrl(wav);
    audio.load();
    return true;
  }, [report, file.voice.duration]);

  /** This bubble follows `audio`: its own, or one taken back from the app. */
  const listen = useCallback((audio: HTMLAudioElement) => {
    listenRef.current?.abort();
    const { signal } = (listenRef.current = new AbortController());
    audio.addEventListener("timeupdate", () => {
      setPosition(audio.currentTime);
      mediaSessionPosition(file.id, audio.currentTime, seconds, audio.playbackRate);
    }, { signal });
    audio.addEventListener("ended", () => {
      stopSteps();
      releasePlayback(file.id);
      forgetPosition(file.id);
      setState("idle");
      setPosition(0);
      showProgress(0);
      audio.currentTime = 0;
      releaseMediaSession(file.id);
      playNextVoice(rootRef.current);
    }, { signal });
    audio.addEventListener("pause", () => {
      stopSteps();
      // Where it stopped, not where the last step drew it: it goes on from there, here or after the chat was away.
      showProgress(audio.currentTime);
      setState((s) => (s === "playing" ? "paused" : s));
      mediaSessionState(file.id, "paused");
    }, { signal });
    audio.addEventListener("error", () => {
      report("media element", audio.error);
      if (startingRef.current) return;
      // Broke off while playing.
      stopSteps();
      releasePlayback(file.id);
      setState("idle");
      giveUp(t("chat.voice.couldNotPlay"));
    }, { signal });
  }, [file.id, seconds, showProgress, report, giveUp, t]);

  /** The player, made on first use: reading the bytes of every voice message on screen would be waste. */
  const load = useCallback((): Promise<HTMLAudioElement | null> => {
    if (audioRef.current) return Promise.resolve(audioRef.current);
    loadingRef.current ??= (async () => {
      const blob = await platform?.getFile(file.id);
      if (!mountedRef.current) return null;
      if (!blob) {
        const leftOut = platform && (await fileHeld(platform, file.id, false)) === "left-out";
        if (mountedRef.current) setProblem(t(leftOut ? "chat.file.notInBackup" : "chat.file.gone"));
        return null;
      }
      blobRef.current = blob;
      const audio = new Audio();
      audio.preload = "auto";
      if (audio.canPlayType(file.mime)) {
        audio.src = objectUrl(blob);
      } else if (!(await switchToDecoded(audio))) {
        // No decoder for this type at all (AAC on a Linux desktop without one): it can still be saved.
        cannotPlayHere();
        return null;
      }
      applyVoiceRate(audio, voiceRate());
      listen(audio);
      const speaker = followSpeaker(audio);
      letGoRef.current = speaker.stop;
      await speaker.ready;
      if (!mountedRef.current) {
        // Gone while it loaded: its cleanup has already run, so let go of what was made since.
        listenRef.current?.abort();
        speaker.stop();
        audio.removeAttribute("src");
        for (const url of urlsRef.current) URL.revokeObjectURL(url);
        urlsRef.current = [];
        return null;
      }
      audioRef.current = audio;
      return audio;
    })().finally(() => { loadingRef.current = null; });
    return loadingRef.current;
  }, [platform, file.id, file.mime, cannotPlayHere, switchToDecoded, listen, t]);

  const pause = useCallback(() => {
    turnRef.current += 1;
    wantedRef.current = false;
    audioRef.current?.pause();
    releasePlayback(file.id);
    // Stopped while still loading (another one was tapped): it will not start when its bytes arrive.
    setState((s) => (s === "loading" ? "idle" : s));
  }, [file.id]);

  /** Starts `audio` where the waveform says; on a refusal, tries the decoded WAV once. Resolves whether it plays. */
  const start = useCallback(async (audio: HTMLAudioElement): Promise<boolean> => {
    startingRef.current = true;
    try {
      for (;;) {
        if (Math.abs(audio.currentTime - positionRef.current) > 0.05) audio.currentTime = positionRef.current;
        applyVoiceRate(audio, voiceRate());
        try {
          await audio.play();
          return true;
        } catch (error) {
          const name = (error as Error | undefined)?.name;
          // Paused or moved on before it started: nothing went wrong.
          if (name === "AbortError") return false;
          report("play()", error);
          // Not allowed to start by itself (the next one in a run, on a strict engine): a tap will do.
          if (name === "NotAllowedError") return false;
          // Refused as it is: its type may still decode through Web Audio.
          const decodedAlready = decodedRef.current;
          if (!decodedAlready && (await switchToDecoded(audio))) continue;
          if (decodedAlready) giveUp(t("chat.voice.couldNotPlay"));
          else cannotPlayHere();
          return false;
        }
      }
    } finally {
      startingRef.current = false;
    }
  }, [report, switchToDecoded, cannotPlayHere, giveUp, t]);

  /** The lock screen and media keys drive the one playing now (through `mediaRef`, always this render's functions). */
  const claimSession = useCallback((audio: HTMLAudioElement) => {
    claimMediaSession(file.id, {
      title: trackRef.current.label,
      play: () => mediaRef.current?.play(),
      pause: () => mediaRef.current?.pause(),
      seekTo: (at) => mediaRef.current?.seekTo(at),
      next: () => mediaRef.current?.next?.(),
    });
    mediaSessionPosition(file.id, audio.currentTime, seconds, audio.playbackRate);
  }, [file.id, seconds]);

  const play = useCallback(async () => {
    if (!ready) return;
    claimPlayback(file.id);
    const turn = ++turnRef.current;
    wantedRef.current = true;
    // Paused, played again or gone while it waited: whoever came since decides.
    const stale = () => turn !== turnRef.current || !mountedRef.current;
    setProblem(null);
    setState("loading");
    const audio = await load();
    if (stale()) return;
    if (!audio) { releasePlayback(file.id); setState("idle"); return; }
    // Played to the end last time, or scrubbed while stopped: start from where the waveform says.
    if (positionRef.current >= seconds - 0.05) showProgress(0);
    const started = await start(audio);
    if (stale()) {
      // It started after all, but nobody wants it now.
      if (started && !wantedRef.current) audio.pause();
      return;
    }
    if (!started) {
      releasePlayback(file.id);
      setState("idle");
      return;
    }
    setState("playing");
    followAudio();
    messageRef.current = rootRef.current?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
    claimSession(audio);
    if (sender === "peer" && !played) { markVoicePlayed(file.id); setPlayed(true); }
  }, [ready, file.id, load, seconds, showProgress, start, followAudio, claimSession, sender, played]);

  useEffect(() => registerVoicePlayer(file.id, { play: () => void play(), pause }), [file.id, play, pause]);
  useEffect(() => onVoiceRate((next) => {
    setRate(next);
    if (audioRef.current) applyVoiceRate(audioRef.current, next);
  }), []);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Back on screen while the app plays it on (lib/nowPlaying.ts): it takes its player back, playing or paused as it is.
  useLayoutEffect(() => {
    const handed = takePlayback(file.id);
    if (!handed) {
      showProgress(positionRef.current);
      return;
    }
    const { audio } = handed;
    audioRef.current = audio;
    letGoRef.current = handed.release;
    // Its Web Audio fallback, if it needed one, was tried where it started.
    decodedRef.current = true;
    messageRef.current = handed.messageId;
    listen(audio);
    applyVoiceRate(audio, voiceRate());
    showProgress(audio.currentTime);
    setPosition(audio.currentTime);
    claimSession(audio);
    if (audio.paused) {
      mediaSessionState(file.id, "paused");
      setState("paused");
      return;
    }
    claimPlayback(file.id);
    setState("playing");
    followAudio();
  }, [file.id, showProgress, listen, claimSession, followAudio]);
  // A layout cleanup: it runs before the app's own (App), which stops one held when the app itself goes.
  useLayoutEffect(() => () => {
    turnRef.current += 1;
    wantedRef.current = false;
    stopSteps();
    listenRef.current?.abort();
    const audio = audioRef.current;
    const urls = urlsRef.current;
    const letGo = letGoRef.current;
    audioRef.current = null;
    urlsRef.current = [];
    letGoRef.current = null;
    const release = () => {
      audio?.pause();
      audio?.removeAttribute("src");
      letGo?.();
      for (const url of urls) URL.revokeObjectURL(url);
    };
    if (audio && !audio.paused && !audio.ended) {
      // Leaving the screen while it plays (another chat, another page, the chat list): it plays on, with the bar.
      holdPlayback({ ...trackRef.current, id: file.id, kind: "voice", messageId: messageRef.current, duration: seconds, audio, release });
      return;
    }
    rememberPosition(file.id, positionRef.current, seconds);
    releasePlayback(file.id);
    releaseMediaSession(file.id);
    release();
  }, [file.id, seconds]);

  const seekTo = useCallback((at: number) => {
    const clamped = Math.min(seconds, Math.max(0, at));
    showProgress(clamped);
    setPosition(clamped);
    if (audioRef.current) audioRef.current.currentTime = clamped;
  }, [seconds, showProgress]);

  mediaRef.current = { title: "", play: () => void play(), pause, seekTo, next: () => void playNextVoice(rootRef.current) };

  const scrubbing = useRef(false);
  const fractionAt = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return box.width > 0 ? (event.clientX - box.left) / box.width : 0;
  };
  const onScrubStart = (event: PointerEvent<HTMLDivElement>) => {
    if (!ready || event.button !== 0) return;
    scrubbing.current = true;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic events have no pointer to hold */ }
    seekTo(fractionAt(event) * seconds);
  };
  const onScrubMove = (event: PointerEvent<HTMLDivElement>) => {
    if (scrubbing.current) seekTo(fractionAt(event) * seconds);
  };
  const onScrubEnd = () => { scrubbing.current = false; };
  const onWaveKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = Math.max(1, seconds / 20);
    const to = { ArrowRight: positionRef.current + step, ArrowUp: positionRef.current + step, ArrowLeft: positionRef.current - step, ArrowDown: positionRef.current - step, Home: 0, End: seconds }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    seekTo(to);
  };

  const active = state === "playing" || state === "paused" || position > 0;
  const unplayed = sender === "peer" && !played;
  let status: string | null = null;
  // Where it stands, as a file says it: "Waiting for connection", "Not moving", never a bare 0% that looks alive.
  if (transfer?.state === "transferring" || transfer?.state === "failed") status = fileStatus(file, transfer, named, false, t);
  // One of mine that has not started for want of a connection: the clock beside the time says it.
  if (sender === "me" && transfer?.state === "transferring" && transfer.stage === "waiting" && transfer.transferred === 0) status = null;
  const stuck = platform?.fileAction ? stalledAction(transfer, t) : null;
  const failed = transfer?.state === "failed";
  const canRetry = canRetryFile(file, transfer, platform);
  // The engine's words (why it failed, why a click did not work) are behind the ⓘ, not in the bubble.
  const reason = actionError ? { text: actionError } : failedReason(transfer, t);
  const hint = reason ? null : groupFileHint(file, transfer, t);
  // Answered as an audio file is (AudioBubble): one the engine asks about gets Download (and Decline, but a group's:
  // WISP 503), and one on its way Pause, Resume and Cancel (not a group's).
  const group = isGroupFile(file);
  const controls = transfer?.state === "transferring" && !!transfer.direction && !!platform?.fileAction;
  const offered = controls && transfer.direction === "in" && transfer.stage === "asking";
  const noRoom = offered && typeof transfer.room === "number" && transfer.room < file.size;
  const pausedHere = controls && !group && transfer.stage === "paused" && transfer.pausedBy !== "peer" && !transfer.blocked;
  // Sent whole: too late to pause or cancel, the contact keeps it. Held for a blocked contact: nothing to pause or resume.
  const canPause = controls && !group && !offered && !pausedHere && !transfer.blocked && transfer.stage !== "verifying" && transfer.stage !== "preparing" && transfer.stage !== "asking" && !sentWhole(transfer);
  const canCancel = controls && !group && !offered && !sentWhole(transfer);
  const moving = transfer?.state === "transferring" && !transfer.stalled && !offered;
  /** A resend or a request: the ring turns until the transfer moves, or the request comes back without moving it. */
  const run = (action: () => Promise<unknown>) => {
    setActionError("");
    setBusy(true);
    void action().catch((error: Error) => setActionError(problemLine(error, t))).finally(() => setBusy(false));
  };
  /**
   * Save on one that will not play here: the same path as Download in the message's menu, the system's save dialog
   * where there is one, under the name Ghostly makes for it (never the sender's). The link's own download is only the
   * web's fallback: the desktop WebView saves nothing from it.
   */
  const save = (event: MouseEvent) => {
    if (!platform) return;
    event.preventDefault();
    void downloadFile(platform, file, downloadName(file, timestamp))
      .then(async (result) => {
        if (result !== "missing" || !mountedRef.current) return;
        const leftOut = (await fileHeld(platform, file.id, false)) === "left-out";
        if (mountedRef.current) setProblem(t(leftOut ? "chat.file.notInBackup" : "chat.file.gone"));
      })
      .catch((error: Error) => { if (mountedRef.current) setProblem(saveProblemLine(error, t)); });
  };

  return (
    <div
      ref={rootRef}
      // As wide as a comfortable waveform, never wider than the message bubble it sits in (whose own limit
      // is a share of the chat, not of the window: vw here spilled it out of a narrow Desktop window).
      // Its colours are light in both themes: message bubbles are dark in both (MessageBubble).
      className="w-[300px] max-w-full pt-1 rounded-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      data-testid="voice-bubble"
      data-voice-player={file.id}
      data-voice-sender={sender}
      data-state={state}
      data-played={played ? "true" : "false"}
      style={{ ["--voice-fill" as string]: sender === "me" ? "var(--color-text-primary)" : "var(--color-accent-hover)" }}
    >
      <RefusalSaid text={actionError} testId="voice-refusal-said" />
      <div className="flex items-center gap-1.5">
        {canRetry ? (
          <RoundRetry danger busy={busy} testId="voice-retry" label={t("chat.message.retry")} hint={t("chat.file.notSentHint")}
            onClick={() => run(() => platform!.retryFile!(file.id))} />
        ) : stuck ? (
          <RoundRetry busy={busy} testId={`voice-${stuck.action}`} label={stuck.label} hint={stuck.hint}
            onClick={() => run(() => platform!.fileAction!(file.id, stuck.action))} />
        ) : (
          <span className="relative w-9 h-9 shrink-0">
            <button
              ref={playRef}
              type="button"
              data-testid="voice-play"
              aria-label={state === "playing" ? t("chat.voice.pause") : t("chat.voice.play")}
              // Not disabled while it loads: a focused button that is loses the focus to the page, and Space then
              // scrolls the chat instead of pausing.
              disabled={!ready}
              aria-disabled={state === "loading" || undefined}
              onClick={() => (state === "loading" ? undefined : state === "playing" ? pause() : void play())}
              className="tap-target w-9 h-9 shrink-0 flex items-center justify-center rounded-full bg-transparent border-none text-text-primary/90 cursor-pointer disabled:opacity-40 disabled:cursor-default aria-disabled:opacity-40 aria-disabled:cursor-default hover:bg-black/15"
            >
              {state === "playing" ? (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
              ) : (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z" /></svg>
              )}
            </button>
            {moving && <ProgressRing fraction={transfer.transferred / Math.max(1, transfer.size)} testId="voice-progress" />}
          </span>
        )}
        <div className="flex-1 min-w-0">
          <Waveform
            ref={waveRef}
            peaks={file.voice.peaks}
            knob
            role="slider"
            tabIndex={ready ? 0 : -1}
            aria-label={t("chat.voice.position")}
            aria-valuemin={0}
            aria-valuemax={Math.round(seconds)}
            aria-valuenow={Math.round(position)}
            aria-valuetext={t("chat.media.positionOf", { position: formatVoiceDuration(position * 1000), duration: formatVoiceDuration(file.voice.duration) })}
            data-testid="voice-waveform"
            data-gliding={state === "playing" || undefined}
            className={ready ? "cursor-pointer" : "opacity-50"}
            onPointerDown={onScrubStart}
            onPointerMove={onScrubMove}
            onPointerUp={onScrubEnd}
            onPointerCancel={onScrubEnd}
            onKeyDown={onWaveKey}
          />
          {/* One line under the waveform, all inside the bubble: what it is and how long; while it plays, the speed in the mic's place.
              The status wraps under the time, as an audio file's: cut with … on a phone, it lost its end (how far it is, its size). */}
          <div className="flex items-center gap-1 mt-1 min-h-[18px] chat-text-media-meta text-text-primary/75" data-testid="voice-meta">
            {active ? (
              <SpeedPill rate={rate} locale={locale} onGone={() => playRef.current?.focus()} />
            ) : (
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="currentColor"
                className={`shrink-0 ${unplayed ? "text-accent-hover" : ""}`}
                data-testid={unplayed ? "voice-unplayed" : "voice-mic"}
                role="img"
                aria-label={unplayed ? t("chat.voice.unplayed") : t("chat.voice.message")}
              >
                <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z" />
              </svg>
            )}
            <span data-testid="voice-time" className={`tabular-nums shrink-0 whitespace-nowrap ${unplayed ? "text-accent-hover font-medium" : ""}`}>
              {active ? formatVoiceDuration(position * 1000) : formatVoiceDuration(file.voice.duration)}
            </span>
            {status && <span data-testid="voice-status" className={`min-w-0 [overflow-wrap:anywhere] ${failed ? "text-danger-ink" : ""}`}>· <bdi>{status}</bdi></span>}
            {(reason || hint) && <WhyButton open={why} onToggle={() => setWhy(!why)} controls={whyId} testId="voice-why" danger={!!reason} />}
          </div>
        </div>
      </div>
      {offered && (
        <div className="mt-1.5 px-1" data-testid="voice-offer">
          <div className="flex flex-wrap items-center gap-2">
            <button ref={acceptRef} type="button" data-testid="voice-download" onClick={() => act("accept")}
              className={`text-xs px-3 py-1 touch:min-h-11 touch:px-4 rounded-full bg-accent text-on-accent border-none ${FORCED_EDGE} cursor-pointer`}>
              {t("chat.media.downloadSize", { size: formatFileSize(file.size, t) })}
            </button>
            {!group && <button type="button" data-testid="voice-decline" onClick={() => act("decline")} className={pill}>{t("chat.file.decline")}</button>}
          </div>
          {typeof transfer.room === "number" && (
            <p className={`chat-text-media-meta m-0 mt-1 ${noRoom ? "text-danger-ink" : "text-text-primary/75"}`} data-testid="voice-room">
              {noRoom ? t("chat.media.noRoom", { size: formatFileSize(transfer.room, t) }) : withName(t("chat.media.wantsToSend", { name: NAME, size: formatFileSize(transfer.room, t) }), peerName)}
            </p>
          )}
          {!group && (heldRoom || noRoom) && <FilesStillComing except={file.id} open={heldRoom} accept={acceptRef} />}
        </div>
      )}
      {(canPause || pausedHere || canCancel) && (
        <div className="flex flex-wrap gap-1.5 mt-1 px-1">
          {/* One button that turns from Pause to Resume and back: two, the focus on the one pressed went with it. */}
          {(canPause || pausedHere) && <button type="button" className={pill} data-testid={pausedHere ? "voice-resume-transfer" : "voice-pause-transfer"}
            onClick={() => act(pausedHere ? "resume" : "pause")}>{t(pausedHere ? "chat.file.resume" : "chat.file.pause")}</button>}
          {canCancel && <button type="button" className={pill} data-testid="voice-cancel" onClick={() => act("cancel")}>{t("common.cancel")}</button>}
        </div>
      )}
      {problem && (
        <p className="chat-text-media-line text-danger-ink m-0 mt-1 px-1" role="alert" data-testid="voice-problem" data-error={failure ?? undefined}>
          {problem}{" "}
          {saveUrl && <a href={saveUrl} download={downloadName(file, timestamp)} onClick={save} data-testid="voice-save" className="underline text-inherit">{t("common.save")}</a>}
        </p>
      )}
      {(reason || hint) && why && <WhyText id={whyId} testId="voice-why-text" english={reason?.english}>{reason?.text ?? hint}</WhyText>}
    </div>
  );
}

/**
 * The speed, WhatsApp's pill: 1× → 1.5× → 2× → 1× on each tap, for every voice message on this device. It is
 * there only while one plays or waits mid-way; when it goes (the recording ended) with the keyboard on it,
 * the keyboard goes back to play rather than to the page.
 */
export function SpeedPill({ rate, locale, onGone }: { rate: number; locale: string; onGone: () => void }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const goneRef = useRef(onGone);
  goneRef.current = onGone;
  // A layout cleanup runs while the button is still in the page, so it can still tell whether it had focus.
  useLayoutEffect(() => {
    const button = ref.current;
    return () => { if (button && document.activeElement === button) goneRef.current(); };
  }, []);
  const label = formatVoiceRate(rate, locale);
  return (
    <button
      ref={ref}
      type="button"
      data-testid="voice-speed"
      data-rate={rate}
      aria-label={t("chat.voice.speed", { speed: label })}
      onClick={() => nextVoiceRate()}
      // The pill is as tall as the line it sits on; its touch area reaches a little past it. On a touch screen that area
      // is 44 px tall and at least 44 px wide, grown toward the time only: on the play button's side it would cut into its.
      className={`relative shrink-0 min-w-[34px] h-[18px] px-1.5 rounded-full border-none ${FORCED_EDGE} bg-black/25 text-text-primary/85 text-[11px] font-semibold leading-none cursor-pointer hover:bg-black/35 tabular-nums before:content-[''] before:absolute before:-start-1 before:-end-1 before:-inset-y-1 touch:before:start-0 touch:before:-end-3 touch:before:-inset-y-[13px]`}
    >
      {label}
    </button>
  );
}
