import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { formatVideoDuration, sanitizeFileName } from "@ghostly/core";
import { useOptionalI18n, useT } from "../../contexts/I18nContext";
import { NAME, withName } from "../apps/aroundName";
import { useChosenSpeaker } from "../../hooks/useChosenSpeaker";
import { useFileActions } from "../../hooks/useFileActions";
import { useFocusKept } from "../../hooks/useFocusKept";
import { useTransfer } from "../../hooks/useServicesPlatform";
import { languageTag } from "../../lib/documentLanguage";
import { downloadFile } from "../../lib/fileDownload";
import { formatFileSize } from "../../lib/format";
import { canRetryFile, failedReason, fileHeld, fileStatus, groupFileHint, isGroupFile, sentWhole, stalledAction } from "../../lib/fileStatus";
import type { ChatFile } from "../../lib/types";
import { openStoredMedia, type StoredMedia } from "../../lib/storedMedia";
import { audioFormat, canPlayAudio } from "../../lib/videoPlayer";
import { applyVoiceRate, claimPlayback, onVoiceRate, registerVoicePlayer, releasePlayback, voiceRate } from "../../lib/voicePlayback";
import { claimMediaSession, mediaSessionPosition, mediaSessionState, releaseMediaSession, type MediaSessionPlayer } from "../../lib/mediaSession";
import { forgetPosition, holdPlayback, playingFrom, rememberPosition, rememberedPosition, takePlayback, usePlayingChat } from "../../lib/nowPlaying";
import { Highlight } from "../chat/ChatSearch";
import { FORCED_EDGE, ProgressRing, RefusalSaid, RoundRetry, WhyButton, WhyText } from "../chat/RoundRetry";
import { SpeedPill } from "../voice/VoiceBubble";
import { problemLine, saveProblemLine } from "../../lib/problemText";
import { FilesStillComing } from "../chat/FilesStillComing";

type PlayState = "idle" | "loading" | "playing" | "paused";
type Problem = "unsupported" | "too-large" | "no-room" | "missing" | "left-out" | "not-yet";

/** A file answer under the player (Decline, Pause, Resume, Cancel): on any touch screen (`touch:`, a phone on its side
 *  and a tablet too) 44 px tall, as FileBubble's and VoiceBubble's. */
const pill = `text-xs px-2.5 py-0.5 touch:min-h-11 touch:px-4 rounded-full bg-black/20 hover:bg-black/30 border-none ${FORCED_EDGE} text-inherit cursor-pointer transition-colors`;

/**
 * An audio file in the chat (an MP3, an M4A, a FLAC: sent as a file, not recorded as a voice message): its name, a
 * play button, a seek bar, the time and, while it plays, the speed voice messages share. Its bytes are read only
 * when it first plays. One audio file, video or voice message plays at a time; the one that loses its turn lets
 * go of its bytes and goes on from where it was. A large one asks first ("Download 40.0 MB"); one this device
 * does not play offers Download.
 */
export function AudioBubble({ file, sender, peerName: named, highlight }: { file: ChatFile; sender: "me" | "peer"; peerName?: string; highlight?: string }) {
  const t = useT();
  const peerName = named ?? t("pairing.contact");
  const { platform, transfer, restoring } = useTransfer(file.id);
  const locale = languageTag(useOptionalI18n()?.language ?? "en");
  // No transfer is "finished" only once the engine has put its kept transfers back after a start.
  const ready = (transfer === null && !restoring) || transfer?.state === "done";
  const [playable] = useState(() => canPlayAudio(file.mime));
  const [state, setPlayState] = useState<PlayState>("idle");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  // Paused or left part-way earlier in this session: it goes on from there (lib/nowPlaying.ts).
  const [remembered] = useState(() => rememberedPosition(file.id));
  const [position, setPosition] = useState(remembered?.at ?? 0);
  const [duration, setDuration] = useState(remembered?.duration ?? 0);
  const [rate, setRate] = useState(voiceRate);
  // Accept refused for the files still coming (`heldRoom`): which ones, from which chat, show under the offer (FileBubble).
  const { act, actionError, setActionError, heldRoom, acceptRef } = useFileActions(platform, file.id);
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState(false);
  const whyId = useId();

  const audioRef = useRef<HTMLAudioElement>(null);
  useChosenSpeaker(audioRef, src);
  const playRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // A Cancel in the list of files still coming, or the ⓘ, gone with the refusal: the focus goes to Accept.
  useFocusKept(rootRef, () => acceptRef.current);
  const srcRef = useRef<string | null>(null);
  /** The source playing: a blob URL, or a file the platform streams (released when it stops). */
  const sourceRef = useRef<StoredMedia | null>(null);
  /** A stream the player refused was tried again from the file's bytes, once. */
  const fellBack = useRef(false);
  const resumeAt = useRef(remembered?.at ?? 0);
  const durationRef = useRef(duration);
  durationRef.current = duration;
  /** The message it is in, found when it starts: the bar's tap opens the chat there. */
  const messageRef = useRef<string | undefined>(undefined);
  /** What the now-playing bar shows of it, should it play on away from here. */
  const chat = usePlayingChat();
  const trackRef = useRef({ title: file.name, label: "", from: "", chat });
  trackRef.current = { title: file.name, label: t("chat.audio.message"), from: playingFrom(sender === "me", t("chat.reply.you"), peerName, chat), chat };
  /** On screen: a stream that opens after the bubble went is let go at once. */
  const mounted = useRef(false);
  /** What the system's media controls call (lock screen, media keys): set on every render, below. */
  const mediaRef = useRef<MediaSessionPlayer | null>(null);

  useEffect(() => setBusy(false), [transfer?.state, transfer?.stalled]);
  // Sent now: "It plays once it has been sent" is over, and the play button is back.
  useEffect(() => { if (ready) setProblem((was) => (was === "not-yet" ? null : was)); }, [ready]);
  useEffect(() => onVoiceRate((next) => {
    setRate(next);
    if (audioRef.current) applyVoiceRate(audioRef.current, next);
  }), []);

  const unload = useCallback(() => {
    const audio = audioRef.current;
    if (audio) { resumeAt.current = audio.ended ? 0 : audio.currentTime; audio.pause(); }
    releasePlayback(file.id);
    releaseMediaSession(file.id);
    sourceRef.current?.release();
    sourceRef.current = null;
    srcRef.current = null;
    setSrc(null);
    const next: PlayState = resumeAt.current > 0 ? "paused" : "idle";
    setPlayState((was) => (was === "idle" ? was : next));
  }, [file.id, setPlayState]);

  const play = useCallback(async () => {
    if (!platform || state === "loading") return;
    claimPlayback(file.id);
    const audio = audioRef.current;
    if (audio && srcRef.current) {
      applyVoiceRate(audio, voiceRate());
      audio.play().catch(() => {});
      return;
    }
    setProblem(null);
    setPlayState("loading");
    // Desktop streams its files from Rust, in ranges (a large one plays too); elsewhere the bytes come as a Blob.
    const source = await openStoredMedia(platform, file.id, file.mime, { bytes: !ready || fellBack.current });
    if (!mounted.current) { if (source !== "no-room") source?.release(); return; }
    // No room on the disk for the copy the player makes of it (Linux): it is offered to save instead.
    if (source === "no-room") { releasePlayback(file.id); setPlayState("idle"); setProblem("no-room"); return; }
    if (!source) {
      releasePlayback(file.id);
      setPlayState("idle");
      // Too large to hand out here only when this device holds it: gone, or left out of a light backup, says so.
      const held = ready ? await fileHeld(platform, file.id, true) : null;
      setProblem(!ready ? "not-yet" : held === "left-out" ? "left-out" : held === "here" && platform.saveFile ? "too-large" : "missing");
      return;
    }
    sourceRef.current = source;
    srcRef.current = source.url;
    setSrc(source.url);
  }, [platform, state, file.id, file.mime, ready, setPlayState, setProblem]);

  /**
   * The player refused it: a stream is tried again from the file's bytes, once; anything else is unplayable here. A
   * failed source both fires `error` and rejects its pending play(): the second finds nothing loaded and is ignored.
   */
  const refused = () => {
    if (!sourceRef.current) return;
    const retry = sourceRef.current?.streamed && !fellBack.current;
    const at = audioRef.current?.currentTime ?? 0;
    unload();
    setPlayState("idle");
    if (!retry) { setProblem("unsupported"); return; }
    fellBack.current = true;
    resumeAt.current = at;
    void play();
  };
  const refusedRef = useRef(refused);
  refusedRef.current = refused;

  // The source is set: from where it was, at the shared speed, playing.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !src) return;
    if (resumeAt.current > 0) audio.currentTime = resumeAt.current;
    applyVoiceRate(audio, voiceRate());
    audio.play().catch((error: Error) => {
      if (error?.name === "NotAllowedError" || error?.name === "AbortError") { setPlayState("paused"); return; }
      refusedRef.current();
    });
  }, [src, unload]);

  // Another audio file, video or voice message starts: this one stops and lets go of its bytes.
  useEffect(() => registerVoicePlayer(file.id, { play: () => void play(), pause: () => { if (srcRef.current) unload(); } }), [file.id, play, unload]);

  // Back on screen while the app plays it on (lib/nowPlaying.ts): it goes on here, from where it is.
  useLayoutEffect(() => {
    const handed = takePlayback(file.id);
    if (!handed) return;
    const { audio } = handed;
    const playing = !audio.paused;
    resumeAt.current = audio.currentTime;
    setPosition(audio.currentTime);
    if (handed.duration > 0) setDuration(handed.duration);
    messageRef.current = handed.messageId;
    handed.release();
    if (playing) void play();
    else setPlayState("paused");
  }, [file.id, play]);
  /** Handed to the app: what it plays from is the app's to let go of now. */
  const handedRef = useRef(false);
  // A layout cleanup, while the element is still in the page: it runs before the app's own (App), which stops one held
  // when the app itself goes.
  useLayoutEffect(() => () => {
    const audio = audioRef.current;
    const source = sourceRef.current;
    if (audio && source && !audio.paused && !audio.ended) {
      // Leaving the screen while it plays (another chat, another page, the chat list): it plays on, with the bar. Moved
      // out of the chat first: an element taken out of the page stops.
      audio.hidden = true;
      document.body.append(audio);
      handedRef.current = true;
      sourceRef.current = null;
      srcRef.current = null;
      const release = () => { audio.pause(); audio.remove(); source.release(); };
      holdPlayback({ ...trackRef.current, id: file.id, kind: "audio", messageId: messageRef.current, duration: durationRef.current, audio, release });
      return;
    }
    rememberPosition(file.id, audio && srcRef.current ? audio.currentTime : resumeAt.current, durationRef.current);
  }, [file.id]);

  useEffect(() => {
    mounted.current = true;
    handedRef.current = false;
    return () => {
      mounted.current = false;
      if (handedRef.current) return;
      releasePlayback(file.id);
      releaseMediaSession(file.id);
      sourceRef.current?.release();
      sourceRef.current = null;
      srcRef.current = null;
    };
  }, [file.id]);

  const pause = () => audioRef.current?.pause();
  const seek = (to: number) => {
    const clamped = Math.max(0, Math.min(duration || 0, to));
    setPosition(clamped);
    resumeAt.current = clamped;
    if (audioRef.current && srcRef.current) audioRef.current.currentTime = clamped;
  };
  mediaRef.current = { title: t("chat.audio.message"), play: () => void play(), pause, seekTo: seek };

  const save = () => {
    if (!platform) return;
    setActionError("");
    void downloadFile(platform, file, sanitizeFileName(file.name)).then(async (result) => { if (result === "missing") setProblem((await fileHeld(platform, file.id, false)) === "left-out" ? "left-out" : "missing"); })
      .catch((error: Error) => setActionError(saveProblemLine(error, t)));
  };
  const again = (action: () => Promise<unknown>) => {
    setActionError("");
    setBusy(true);
    void action().catch((error: Error) => setActionError(problemLine(error, t))).finally(() => setBusy(false));
  };

  const moving = transfer?.state === "transferring";
  // A group's file (WISP 503) is downloaded or not: no Decline, no pause or cancel.
  const group = isGroupFile(file);
  const controls = moving && !!transfer.direction && !!platform?.fileAction;
  const offered = controls && transfer.direction === "in" && transfer.stage === "asking";
  const noRoom = offered && typeof transfer.room === "number" && transfer.room < file.size;
  const pausedHere = moving && transfer.stage === "paused" && transfer.pausedBy !== "peer" && !transfer.blocked;
  // Sent whole: too late to pause or cancel, the contact keeps it. Held for a blocked contact: nothing to pause or resume.
  const canPause = controls && !offered && !pausedHere && !transfer.blocked && transfer.stage !== "verifying" && transfer.stage !== "preparing" && transfer.stage !== "asking" && !sentWhole(transfer);
  const canCancel = controls && !sentWhole(transfer);
  const canRetry = canRetryFile(file, transfer, platform);
  const stuck = platform?.fileAction ? stalledAction(transfer, t) : null;
  const failed = transfer?.state === "failed";
  const status = (moving && !offered) || failed ? fileStatus(file, transfer, named, false, t) : null;
  const reason = actionError ? { text: actionError } : failedReason(transfer, t);
  const hint = reason ? null : groupFileHint(file, transfer, t);
  // One sent from here can be listened to while it goes, once it has been copied.
  const canPlay = playable && (ready || (sender === "me" && transfer?.stage !== "preparing" && !failed));
  const arriving = moving && !offered && !(sender === "me" && canPlay);
  const active = state === "playing" || state === "paused" || position > 0;
  const known = duration > 0;

  const problemText = problem === "unsupported" || (!playable && ready) ? t("chat.audio.cantPlay", { format: audioFormat(file.mime) })
    : problem === "too-large" ? t("chat.audio.tooLarge")
    : problem === "no-room" ? t("chat.media.noRoomToPlay")
    : problem === "missing" ? t("chat.file.gone")
    : problem === "left-out" ? t("chat.file.notInBackup")
    : problem === "not-yet" ? t("chat.media.notYet")
    : null;

  return (
    <div ref={rootRef} className="w-[300px] max-w-full pt-1 rounded-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" data-testid="audio-bubble" data-state={state} data-playable={playable ? "true" : "false"} data-stage={transfer?.stage ?? transfer?.state ?? (restoring ? "restoring" : "done")}>
      <RefusalSaid text={actionError} testId="audio-refusal-said" />
      <div className="flex items-center gap-2">
        {canRetry ? (
          <RoundRetry danger busy={busy} testId="audio-retry" label={t("chat.message.retry")} hint={t("chat.file.notSentHint")} onClick={() => again(() => platform!.retryFile!(file.id))} />
        ) : stuck ? (
          <RoundRetry busy={busy} testId={`audio-${stuck.action}`} label={stuck.label} hint={stuck.hint} onClick={() => again(() => platform!.fileAction!(file.id, stuck.action))} />
        ) : (
          <span className="relative w-9 h-9 shrink-0">
            <button
              ref={playRef}
              type="button"
              data-testid="audio-play"
              aria-label={state === "playing" ? t("chat.audio.pause") : t("chat.audio.play")}
              // Not disabled while it loads: a focused button that is loses the focus to the page (as VoiceBubble).
              disabled={!canPlay || !!problem}
              aria-disabled={state === "loading" || undefined}
              onClick={() => (state === "loading" ? undefined : state === "playing" ? pause() : void play())}
              className="tap-target w-9 h-9 flex items-center justify-center rounded-full bg-black/20 border-none text-text-primary/90 cursor-pointer disabled:opacity-40 disabled:cursor-default aria-disabled:opacity-40 aria-disabled:cursor-default hover:bg-black/30"
            >
              {state === "playing" ? (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
              ) : (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z" /></svg>
              )}
            </button>
            {arriving && <ProgressRing fraction={transfer.transferred / Math.max(1, transfer.size)} testId="audio-progress" />}
          </span>
        )}
        <div className="flex-1 min-w-0">
          {/* Whole, wrapping anywhere: cut with … at its end, a long name hid its extension on a phone. */}
          <p dir="auto" className="chat-text-audio-name leading-tight [overflow-wrap:anywhere] m-0" title={file.name} data-testid="audio-name"><Highlight text={file.name} term={highlight} /></p>
          <input
            type="range"
            data-testid="audio-seek"
            aria-label={t("chat.audio.position")}
            aria-valuetext={t("chat.media.positionOf", { position: formatVideoDuration(position * 1000), duration: formatVideoDuration(duration * 1000) })}
            min={0}
            max={known ? duration : 1}
            step="any"
            value={known ? position : 0}
            disabled={!known}
            onChange={(event) => seek(Number(event.currentTarget.value))}
            // On a phone or a touch screen (`touch:`, as `tap-target` on Play and Save) a tap lands on 44 px of it, and it
            // still takes 16 px of the column (44 − 2 × 14): the bubble keeps its height. An <input> has no ::after for
            // `tap-target`. The speed pill and ⓘ below are drawn over it.
            className="block w-full h-3 my-0.5 touch:h-[44px] touch:-my-3.5 accent-accent cursor-pointer disabled:cursor-default disabled:opacity-50"
          />
          {/* At least a line high; the status wraps (cut with …, it lost its end: how far the file is, its size). */}
          <div className="flex items-center gap-1.5 min-h-[18px] chat-text-media-meta text-text-primary/75" data-testid="audio-meta">
            {active && <SpeedPill rate={rate} locale={locale} onGone={() => playRef.current?.focus()} />}
            <span className="tabular-nums shrink-0 whitespace-nowrap" data-testid="audio-time">
              {known ? `${formatVideoDuration(position * 1000)} / ${formatVideoDuration(duration * 1000)}` : formatFileSize(file.size, t)}
            </span>
            {status && <span data-testid="audio-status" className={`min-w-0 [overflow-wrap:anywhere] ${failed ? "text-danger-ink" : ""}`}>· <bdi>{status}</bdi></span>}
            {(reason || hint) && <WhyButton open={why} onToggle={() => setWhy(!why)} controls={whyId} testId="audio-why" danger={!!reason} />}
          </div>
        </div>
        {ready && (
          <button type="button" data-testid="audio-save" title={t("common.save")} aria-label={t("chat.audio.save")} onClick={save}
            className="tap-target w-8 h-8 rounded-full bg-black/20 hover:bg-black/30 flex items-center justify-center shrink-0 text-inherit border-none cursor-pointer">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </button>
        )}
      </div>
      {offered && (
        <div className="mt-1.5 px-1" data-testid="audio-offer">
          <div className="flex flex-wrap items-center gap-2">
            {/* Not turned off by a room shown less than its size: that room may be old, and the engine reads it again. */}
            <button ref={acceptRef} type="button" data-testid="audio-accept" onClick={() => act("accept")}
              className={`text-xs px-3 py-1 touch:min-h-11 touch:px-4 rounded-full bg-accent text-on-accent border-none ${FORCED_EDGE} cursor-pointer disabled:opacity-50 disabled:cursor-default`}>
              {t("chat.media.downloadSize", { size: formatFileSize(file.size, t) })}
            </button>
            {!group && <button type="button" data-testid="audio-decline" onClick={() => act("decline")} className={pill}>{t("chat.file.decline")}</button>}
          </div>
          {typeof transfer.room === "number" && (
            <p className={`chat-text-media-meta m-0 mt-1 ${noRoom ? "text-danger-ink" : "text-text-primary/75"}`} data-testid="audio-room">
              {noRoom ? t("chat.media.noRoom", { size: formatFileSize(transfer.room, t) }) : withName(t("chat.media.wantsToSend", { name: NAME, size: formatFileSize(transfer.room, t) }), peerName)}
            </p>
          )}
          {!group && (heldRoom || noRoom) && <FilesStillComing except={file.id} open={heldRoom} accept={acceptRef} />}
        </div>
      )}
      {controls && !offered && !group && (canPause || pausedHere || canCancel) && (
        <div className="flex flex-wrap gap-1.5 mt-1 px-1">
          {/* One button that turns from Pause to Resume and back: two, the focus on the one pressed went with it. */}
          {(canPause || pausedHere) && <button type="button" className={pill} data-testid={pausedHere ? "audio-resume-transfer" : "audio-pause-transfer"}
            onClick={() => act(pausedHere ? "resume" : "pause")}>{t(pausedHere ? "chat.file.resume" : "chat.file.pause")}</button>}
          {canCancel && <button type="button" className={pill} data-testid="audio-cancel" onClick={() => act("cancel")}>{t("common.cancel")}</button>}
        </div>
      )}
      {(reason || hint) && why && <WhyText id={whyId} testId="audio-why-text" english={reason?.english}>{reason?.text ?? hint}</WhyText>}
      {problemText && (
        <p className={`chat-text-media-line m-0 mt-1 px-1 ${problem === "not-yet" ? "text-text-primary/75" : "text-danger-ink"}`} role={problem === "not-yet" ? undefined : "alert"} data-testid="audio-problem">
          {problemText}{" "}
          {(problem === "unsupported" || problem === "too-large" || problem === "no-room" || (!playable && ready)) && (
            <button type="button" data-testid="audio-download" onClick={save} className="tap-target underline text-inherit bg-transparent border-none p-0 cursor-pointer">{t("chat.message.download")}</button>
          )}
        </p>
      )}
      {src && (
        <audio
          ref={audioRef}
          src={src}
          preload="auto"
          data-testid="audio-element"
          onLoadedMetadata={(event) => { const d = event.currentTarget.duration; if (Number.isFinite(d)) setDuration(d); }}
          onDurationChange={(event) => { const d = event.currentTarget.duration; if (Number.isFinite(d)) setDuration(d); }}
          onTimeUpdate={(event) => {
            const audio = event.currentTarget;
            setPosition(audio.currentTime);
            mediaSessionPosition(file.id, audio.currentTime, audio.duration, audio.playbackRate);
          }}
          onPlay={() => {
            claimPlayback(file.id);
            setPlayState("playing");
            messageRef.current = rootRef.current?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
            // The lock screen and media keys drive the one playing now.
            const shown = mediaRef.current!;
            claimMediaSession(file.id, { title: shown.title, play: () => mediaRef.current?.play(), pause: () => mediaRef.current?.pause(), seekTo: (at) => mediaRef.current?.seekTo(at) });
          }}
          onPause={() => { releasePlayback(file.id); mediaSessionState(file.id, "paused"); setPlayState((was) => (was === "playing" ? "paused" : was)); }}
          onEnded={() => { resumeAt.current = 0; forgetPosition(file.id); setPosition(0); unload(); setPlayState("idle"); }}
          onError={() => refusedRef.current()}
        />
      )}
    </div>
  );
}
