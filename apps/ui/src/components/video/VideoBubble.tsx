import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { formatVideoDuration, sanitizeFileName } from "@ghostly/core";
import { useChosenSpeaker } from "../../hooks/useChosenSpeaker";
import { useTabTrap } from "../../hooks/useDismiss";
import { useFileActions } from "../../hooks/useFileActions";
import { useFocusKept } from "../../hooks/useFocusKept";
import { useTransfer } from "../../hooks/useServicesPlatform";
import { downloadFile } from "../../lib/fileDownload";
import { formatFileSize } from "../../lib/format";
import { canRetryFile, failedReason, fileHeld, fileStatus, groupFileHint, isGroupFile, sentWhole, stalledAction, statusSize } from "../../lib/fileStatus";
import { onCallWindowShown, windowFilled } from "../../lib/serviceWindows";
import type { ChatFile } from "../../lib/types";
import { claimPlayback, registerVoicePlayer, releasePlayback } from "../../lib/voicePlayback";
import { openStoredMedia, type StoredMedia } from "../../lib/storedMedia";
import { canPlayVideo, videoBox, videoFormat as formatOf } from "../../lib/videoPlayer";
import { localPoster, posterUrl } from "../../lib/videoPoster";
import { FORCED_EDGE, RefusalSaid, RoundRetry, WhyButton, WhyText } from "../chat/RoundRetry";
import { useT } from "../../contexts/I18nContext";
import { useIsLocked } from "../../contexts/LockScreenContext";
import { NAME, withName } from "../apps/aroundName";
import { problemLine, saveProblemLine } from "../../lib/problemText";
import { FilesStillComing } from "../chat/FilesStillComing";
import { ownDirection } from "../../lib/ownDirection";

type Phase = "poster" | "loading" | "playing";
type Problem = "unsupported" | "too-large" | "no-room" | "missing" | "left-out" | "not-yet";

// A thumb's 44 px on any touch screen (`touch:`): a phone on its side and a tablet are 768 px or wider.
const linkButton = `text-xs px-2.5 py-0.5 touch:min-h-11 touch:px-4 rounded-full bg-black/20 hover:bg-black/30 border-none ${FORCED_EDGE} text-inherit cursor-pointer transition-colors`;

/** How long a playing video may be out of view before it stops: longer than a rotation's new layout takes to settle. */
const OUT_OF_VIEW_MS = 1500;

/** The video fills the screen: the page's full screen, or the iPhone's own player (`webkitDisplayingFullscreen`). */
function fullScreen(video: HTMLVideoElement | null): boolean {
  if (!video) return false;
  const shown = typeof document !== "undefined" ? document.fullscreenElement : null;
  return (!!shown && (shown === video || shown.contains(video))) || (video as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen === true;
}

/**
 * A video in the chat. Before it plays: a poster (the sender's, or one made here once the file is in), its
 * length, and a big play button; a large one a person has to accept first shows "Download <size>"; one on its
 * way shows how far it got. A tap plays it in place with the browser's own controls (seek, time, volume, full
 * screen). One video or voice message plays at a time; a video scrolled out of view stops and lets go of its
 * bytes, and starts again from there. A type this device does not play offers the file instead.
 */
export function VideoBubble({ file, sender, peerName: named }: { file: ChatFile; sender: "me" | "peer"; peerName?: string }) {
  const t = useT();
  const peerName = named ?? t("pairing.contact");
  const { platform, transfer, restoring } = useTransfer(file.id);
  // No transfer is "finished" only once the engine has put its kept transfers back after a start.
  const ready = (transfer === null && !restoring) || transfer?.state === "done";
  const [playable] = useState(() => canPlayVideo(file.mime));
  const [phase, setPhase] = useState<Phase>("poster");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [local, setLocal] = useState<{ url: string; width: number; height: number; duration: number } | null>(null);
  /** On screen: true, off it: false, not known yet (no answer from the observer so far): null. */
  const [visible, setVisible] = useState<boolean | null>(() => (typeof IntersectionObserver === "undefined" ? true : null));
  /**
   * Full screen where the engine's own is off (Desktop on Linux: WebKitGTK aborts the app entering it): the window
   * goes full screen and the video fills it. Elsewhere the player's own Full screen button does it.
   */
  const [theater, setTheater] = useState(false);
  const canTheater = typeof document !== "undefined" && !document.fullscreenEnabled && !!platform?.fullscreenWindow;
  // Accept refused for the files still coming (`heldRoom`): which ones, from which chat, show under the offer (FileBubble).
  const { act, actionError, setActionError, heldRoom, acceptRef } = useFileActions(platform, file.id);
  /** A resend or a request asked for, until the transfer answers by moving on. */
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState(false);
  const whyId = useId();

  const rootRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  // A Cancel in the list of files still coming, or the ⓘ, gone with the refusal: the focus goes to Accept.
  useFocusKept(bubbleRef, () => acceptRef.current);
  // Filling the window, it is over everything: Tab goes round its own controls, not to the chat under it.
  useTabTrap(rootRef, theater);
  const videoRef = useRef<HTMLVideoElement>(null);
  const fullRef = useRef<HTMLButtonElement>(null);
  useChosenSpeaker(videoRef, phase === "playing" ? src : null);
  const srcRef = useRef<string | null>(null);
  /** The source playing: a blob URL, or a file the platform streams (released when it stops). */
  const sourceRef = useRef<StoredMedia | null>(null);
  /** A stream the player refused was tried again from the file's bytes, once. */
  const fellBack = useRef(false);
  const resumeAt = useRef(0);
  /** On screen: a stream that opens after the bubble went is let go at once. */
  const mounted = useRef(false);
  /** A play started by a tap: the element gets the keyboard once it is there. */
  const focusOnStart = useRef(false);
  const locked = useIsLocked();
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  const meta = file.video;
  const width = meta?.width ?? local?.width;
  const height = meta?.height ?? local?.height;
  const box = videoBox(width, height);
  const durationMs = meta?.duration ?? (local && Number.isFinite(local.duration) ? local.duration * 1000 : undefined);
  const poster = posterUrl(meta?.poster) ?? local?.url;

  // Is it on screen (the chat list's view, not the window's): a poster is made only for one that is, and one that leaves
  // it stops.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setVisible(entries.some((entry) => entry.isIntersecting)), { root: root.closest("[data-message-list]"), rootMargin: "200px 0px" });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  // No poster from the sender: one made here from the first frame, once the file is in.
  useEffect(() => {
    if (meta?.poster || !ready || !playable || !visible || !platform) return;
    const left = new AbortController();
    void localPoster(file.id, () => platform.getFile(file.id), left.signal).then((made) => { if (!left.signal.aborted && made) setLocal(made); });
    return () => left.abort();
  }, [meta?.poster, ready, playable, visible, platform, file.id]);

  const unload = useCallback(() => {
    const video = videoRef.current;
    if (video) resumeAt.current = video.ended ? 0 : video.currentTime;
    video?.pause();
    releasePlayback(file.id);
    sourceRef.current?.release();
    sourceRef.current = null;
    srcRef.current = null;
    setSrc(null);
    setPhase("poster");
    setTheater(false);
  }, [file.id]);

  // In full screen: the window with it, until Escape, the exit button, or the video stopping for any reason.
  useEffect(() => {
    const fullscreen = theater ? platform?.fullscreenWindow : null;
    if (!fullscreen) return;
    void fullscreen(true).catch(() => {});
    // Spent: a notice at the top that also answers Escape stays. Not one from a menu over it (a call's Devices): the menu
    // closes, and the video stays as it is.
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || (event.target instanceof Element && event.target.closest("[data-menu]"))) return;
      event.preventDefault();
      setTheater(false);
    };
    document.addEventListener("keydown", onKey);
    // A call that rings or starts is drawn under it: it makes way, as a contact's app drawn over the app does.
    const stop = onCallWindowShown(() => setTheater(false));
    // One already in its small window stays over it.
    const unfill = windowFilled();
    return () => {
      stop();
      unfill();
      document.removeEventListener("keydown", onKey);
      void fullscreen(false).catch(() => {});
    };
  }, [theater, platform]);

  const play = useCallback(async () => {
    if (!platform || phase === "loading") return;
    if (videoRef.current && srcRef.current) { void videoRef.current.play().catch(() => {}); return; }
    setProblem(null);
    setPhase("loading");
    claimPlayback(file.id);
    // Desktop streams its files from Rust, in ranges, as a video seeks; elsewhere the bytes come as a Blob. One on
    // its way from here streams too once it has been copied (WebKitGTK stops a large one from a Blob partway), and
    // plays from what the page holds where nothing streams it.
    const source = await openStoredMedia(platform, file.id, file.mime, { bytes: fellBack.current || (!ready && sender !== "me") });
    if (!mounted.current) { if (source !== "no-room") source?.release(); return; }
    // Locked while it opened: no player under the lock (see below).
    if (lockedRef.current) { if (source !== "no-room") source?.release(); releasePlayback(file.id); setPhase("poster"); return; }
    // No room on the disk for the copy the player makes of it (Linux): it is offered to save instead.
    if (source === "no-room") { releasePlayback(file.id); setPhase("poster"); setProblem("no-room"); return; }
    if (!source) {
      releasePlayback(file.id);
      setPhase("poster");
      // Desktop hands out a file only by saving it when nothing streams it; a file still being sent from here may
      // not be readable yet.
      // Too large to hand out here only when this device holds it: gone, or left out of a light backup, says so.
      const held = ready ? await fileHeld(platform, file.id, true) : null;
      setProblem(!ready ? "not-yet" : held === "left-out" ? "left-out" : held === "here" && platform.saveFile ? "too-large" : "missing");
      return;
    }
    sourceRef.current = source;
    srcRef.current = source.url;
    setSrc(source.url);
    setPhase("playing");
  }, [platform, phase, file.id, file.mime, ready, sender]);

  /**
   * The player refused it: a stream is tried again from the file's bytes, once; anything else is unplayable here. A
   * failed source both fires `error` and rejects its pending play(): the second finds nothing loaded and is ignored.
   */
  const refused = useCallback(() => {
    if (!sourceRef.current) return;
    const retry = sourceRef.current?.streamed && !fellBack.current;
    const at = videoRef.current?.currentTime ?? 0;
    unload();
    if (!retry) { setProblem("unsupported"); return; }
    fellBack.current = true;
    resumeAt.current = at;
    void play();
  }, [unload, play]);
  const refusedRef = useRef(refused);
  refusedRef.current = refused;

  // The element is there: from where it was, and playing.
  useEffect(() => {
    const video = videoRef.current;
    if (phase !== "playing" || !video || !src) return;
    if (resumeAt.current > 0) video.currentTime = resumeAt.current;
    if (focusOnStart.current) { focusOnStart.current = false; rootRef.current?.focus(); }
    video.play().catch((error: Error) => {
      // Not allowed to start by itself: its controls are there for a tap.
      if (error?.name === "NotAllowedError" || error?.name === "AbortError") return;
      refusedRef.current();
    });
  }, [phase, src]);

  // Out of the full window with the keyboard on the player: it goes to Full screen. WebKitGTK's player drops the
  // control that had it as it shrinks back into the chat, and the focus fell to the page.
  const filled = useRef(false);
  useLayoutEffect(() => {
    const left = filled.current && !theater;
    filled.current = theater;
    if (left && videoRef.current && document.activeElement === videoRef.current) (fullRef.current ?? rootRef.current)?.focus({ preventScroll: true });
  }, [theater]);

  // The app locks: the player goes, paused too (the lock's pause stops only the one playing). A browser's own
  // picture-in-picture window, which the page cannot close (Firefox's), closes with its element, and would otherwise
  // stay over the lock with a play button. At the unlock it is offered again, from where it was.
  useEffect(() => { if (locked && srcRef.current) unload(); }, [locked, unload]);

  // Another video or voice message starts: this one stops and lets go of its bytes, so only one is ever held.
  useEffect(() => registerVoicePlayer(file.id, { play: () => void play(), pause: () => { if (srcRef.current) unload(); } }), [file.id, play, unload]);

  // Scrolled away: it stops, and its bytes go (a Blob in memory, or the platform stops serving the stream). Not for a
  // moment out of view: a phone turned on its side lays the chat out again, and the video is below the fold until the
  // chat brings its place back, a few frames later. Nor while it fills the screen (iOS plays it full screen itself), or
  // the window: fixed over it, the frame is out of the list's containing blocks, so the list never sees it then.
  useEffect(() => {
    if (visible !== false || phase !== "playing" || theater) return;
    const timer = setTimeout(() => { if (!fullScreen(videoRef.current)) unload(); }, OUT_OF_VIEW_MS);
    return () => clearTimeout(timer);
  }, [visible, phase, theater, unload]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      releasePlayback(file.id);
      sourceRef.current?.release();
      sourceRef.current = null;
      srcRef.current = null;
    };
  }, [file.id]);

  useEffect(() => setBusy(false), [transfer?.state, transfer?.stalled]);
  // Sent now: "It plays once it has been sent" is over, and the play button is back.
  useEffect(() => { if (ready) setProblem((was) => (was === "not-yet" ? null : was)); }, [ready]);

  const save = () => {
    if (!platform) return;
    setActionError("");
    void downloadFile(platform, file, sanitizeFileName(file.name)).then(async (result) => { if (result === "missing") setProblem((await fileHeld(platform, file.id, false)) === "left-out" ? "left-out" : "missing"); })
      .catch((error: Error) => setActionError(saveProblemLine(error, t)));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Keys on the box itself; the controls inside keep their own.
    if (event.target !== event.currentTarget) return;
    const video = videoRef.current;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (!video) { if (ready && playable) void play(); return; }
      if (video.paused) void video.play().catch(() => {}); else video.pause();
    } else if (event.key === "Escape" && typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
  };

  const moving = transfer?.state === "transferring";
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
  const status = moving || failed ? fileStatus(file, transfer, named, false, t) : null;
  // The engine's words (why it failed, why a click did not work) are behind the ⓘ, not in the bubble.
  const reason = actionError ? { text: actionError } : failedReason(transfer, t);
  const hint = reason ? null : groupFileHint(file, transfer, t);
  const again = (action: () => Promise<unknown>) => {
    setActionError("");
    setBusy(true);
    void action().catch((error: Error) => setActionError(problemLine(error, t))).finally(() => setBusy(false));
  };
  const percent = moving ? Math.floor((transfer.transferred / Math.max(1, transfer.size)) * 100) : 0;
  // A video sent from here can be watched while it goes, once it has been copied.
  const canPlay = playable && (ready || (sender === "me" && transfer?.stage !== "preparing" && transfer?.state !== "failed"));
  const showRing = moving && !offered && !(sender === "me" && canPlay);

  const problemText = problem === "unsupported" ? t("chat.video.cantPlay", { format: formatOf(file.mime) })
    : problem === "too-large" ? t("chat.video.tooLarge")
    : problem === "no-room" ? t("chat.media.noRoomToPlay")
    : problem === "missing" ? t("chat.file.gone")
    : problem === "left-out" ? t("chat.file.notInBackup")
    : problem === "not-yet" ? t("chat.media.notYet")
    : !playable && ready ? t("chat.video.cantPlay", { format: formatOf(file.mime) })
    : null;

  return (
    <div ref={bubbleRef} className="max-w-full rounded-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" data-testid="video-bubble" data-stage={transfer?.stage ?? transfer?.state ?? (restoring ? "restoring" : "done")} data-phase={phase} data-playable={playable ? "true" : "false"}>
      {/* Without a status line the refusal is on screen as an alert (at the foot), said already. */}
      <RefusalSaid text={status ? actionError : ""} testId="video-refusal-said" />
      <div
        ref={rootRef}
        tabIndex={phase === "playing" ? 0 : -1}
        role="group"
        aria-label={t("chat.video.label", { length: durationMs ? formatVideoDuration(durationMs) : formatFileSize(file.size, t) })}
        onKeyDown={onKeyDown}
        className={`${theater ? "fixed inset-0 z-[2147483000] rounded-none" : "relative rounded-[4px] max-w-full"} overflow-hidden bg-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent`}
        style={theater ? { width: "100vw", height: "100vh" } : { width: box.width, aspectRatio: `${box.width} / ${box.height}` }}
        data-testid="video-frame"
        data-theater={theater ? "true" : undefined}
      >
        {phase === "playing" && src ? (
          <>
            <video
              ref={videoRef}
              src={src}
              poster={poster}
              controls
              // A stop of the frame's own Tab round: its controls are inside it. WebKit reaches it, but says tabIndex -1.
              tabIndex={theater ? 0 : undefined}
              playsInline
              preload="auto"
              aria-label={file.name}
              data-testid="video-player"
              className="w-full h-full object-contain block bg-black"
              // The engine's own menu would copy, open or save the stream's address, a token meant for this window alone.
              onContextMenu={(event) => event.preventDefault()}
              onPlay={() => claimPlayback(file.id)}
              onPause={() => releasePlayback(file.id)}
              onEnded={() => { resumeAt.current = 0; unload(); }}
              onError={refused}
              // A picture it has no decoder for (HEVC in Chromium, Vanadium): no error, the sound plays over black.
              onLoadedData={(event) => { if (event.currentTarget.videoWidth === 0) refused(); }}
            />
            {canTheater && (
              <button
                ref={fullRef}
                type="button"
                data-testid="video-fullscreen"
                aria-label={theater ? t("chat.video.exitFullScreen") : t("chat.video.fullScreen")}
                // Named for what it does next, so it is no toggle: "Exit full screen, pressed" read as left already.
                title={theater ? t("chat.video.exitFullScreen") : t("chat.video.fullScreen")}
                onClick={() => setTheater(!theater)}
                className="absolute top-[6px] end-[6px] w-8 h-8 rounded-full bg-black/50 hover:bg-black/70 text-white flex items-center justify-center border-none cursor-pointer"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {theater
                    ? <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
                    : <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />}
                </svg>
              </button>
            )}
          </>
        ) : (
          <>
            {poster ? (
              <img src={poster} alt="" data-testid="video-poster" className="w-full h-full object-contain block" draggable={false} />
            ) : (
              <div className="w-full h-full bg-gradient-to-br from-black/80 to-black/40" data-testid="video-blank" />
            )}
            {/* No gap on a touch screen: Decline's 44 px box keeps its word clear of Download, and both (88 px) fit the
                shortest frame (videoBox's 96 px, less the bubble's edge). */}
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 touch:gap-0 bg-black/10">
              {offered ? (
                <>
                  {/* Not turned off by a room shown less than its size: that room may be old, and the engine reads it again. */}
                  <button
                    ref={acceptRef}
                    type="button"
                    data-testid="video-accept"
                    onClick={() => act("accept")}
                    className={`flex items-center gap-2 max-w-[calc(100%-8px)] px-3 py-2 touch:min-h-11 rounded-full bg-black/60 hover:bg-black/75 text-white text-[14px] font-medium border-none ${FORCED_EDGE} cursor-pointer disabled:opacity-50 disabled:cursor-default`}
                  >
                    <DownloadIcon size={18} />
                    {t("chat.media.downloadSize", { size: statusSize(file.size, t) })}
                  </button>
                  {/* A group's video (WISP 503) is downloaded or not: nothing to decline. On a phone 44 px tall, as a file's
                      Decline: a bare word took taps on 16 px. */}
                  {!group && <button type="button" data-testid="video-decline" onClick={() => act("decline")} className="touch:min-h-11 touch:px-3 text-[12px] text-white/90 underline bg-transparent border-none cursor-pointer">{t("chat.file.decline")}</button>}
                </>
              ) : showRing ? (
                <ProgressRing percent={percent} paused={transfer?.stage === "paused" || transfer?.stage === "waiting" || !!transfer?.stalled} name={file.name}
                  // Read as the status says it: on its way ("Sending" for one of mine), or what it waits for ("Paused · …").
                  said={transfer.stage || transfer.stalled ? status ?? ""
                    : t(sender === "me" ? "chat.video.sendingOf" : "chat.video.arrivingOf", { progress: t("chat.file.of", { done: `${percent}%`, size: statusSize(file.size, t) }) })} />
              ) : canPlay && !problem ? (
                <button
                  type="button"
                  data-testid="video-play"
                  aria-label={t("chat.video.play")}
                  disabled={phase === "loading"}
                  onClick={(event) => { focusOnStart.current = event.detail === 0; void play(); }}
                  className="w-14 h-14 rounded-full bg-black/55 hover:bg-black/70 text-white flex items-center justify-center border-none cursor-pointer disabled:opacity-60 disabled:cursor-default"
                >
                  {phase === "loading" ? <Spinner /> : (
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z" /></svg>
                  )}
                </button>
              ) : null}
            </div>
            <span className="absolute bottom-[5px] start-[6px] inline-flex items-center gap-1 bg-[rgba(11,20,26,0.6)] text-white/90 rounded-full px-[7px] py-[2px] text-[11px] tabular-nums" data-testid="video-duration">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z" /></svg>
              {durationMs ? formatVideoDuration(durationMs) : formatFileSize(file.size, t)}
            </span>
            {ready && (
              // On a phone a tap lands on 44 × 44 px around it (.tap-target), all inside the video: 6 px from its corner.
              <button
                type="button"
                data-testid="video-save"
                title={t("common.save")}
                aria-label={t("chat.video.save")}
                onClick={save}
                className="tap-target absolute top-[6px] end-[6px] w-8 h-8 rounded-full bg-black/50 hover:bg-black/70 text-white flex items-center justify-center border-none cursor-pointer"
              >
                <DownloadIcon size={16} />
              </button>
            )}
          </>
        )}
      </div>
      {offered && typeof transfer.room === "number" && (
        <p className={`chat-text-media-meta m-0 mt-1 px-1 ${noRoom ? "text-danger-ink" : "text-text-primary/75"}`} data-testid="video-room">
          {noRoom ? t("chat.media.noRoom", { size: formatFileSize(transfer.room, t) }) : withName(t("chat.media.wantsToSend", { name: NAME, size: formatFileSize(transfer.room, t) }), peerName)}
        </p>
      )}
      {offered && !group && (heldRoom || noRoom) && <div className="px-1"><FilesStillComing except={file.id} open={heldRoom} accept={acceptRef} /></div>}
      {(status || canRetry || stuck) && (!offered || reason) && (
        <div className="flex items-center gap-2 mt-1 px-1">
          {canRetry ? (
            <RoundRetry danger busy={busy} testId="video-retry" label={t("chat.message.retry")} hint={t("chat.file.notSentHint")}
              onClick={() => again(() => platform!.retryFile!(file.id))} />
          ) : stuck ? (
            <RoundRetry busy={busy} testId={`video-${stuck.action}`} label={stuck.label} hint={stuck.hint}
              onClick={() => again(() => platform!.fileAction!(file.id, stuck.action))} />
          ) : null}
          {status && (
            <p className={`flex items-center gap-1 min-w-0 chat-text-media-meta m-0 ${failed ? "text-danger-ink" : "text-text-primary/75"}`}>
              {/* Wraps, as a file's line: cut, it lost its speed and time left. */}
              <span className="min-w-0 [overflow-wrap:anywhere]" data-testid="video-status">{status}</span>
              {(reason || hint) && <WhyButton open={why} onToggle={() => setWhy(!why)} controls={whyId} testId="video-why" danger={!!reason} />}
            </p>
          )}
        </div>
      )}
      {controls && !offered && !group && (canPause || pausedHere || canCancel) && (
        <div className="flex flex-wrap gap-1.5 mt-1 px-1">
          {/* One button that turns from Pause to Resume and back: two, the focus on the one pressed went with it. */}
          {(canPause || pausedHere) && <button type="button" className={linkButton} data-testid={pausedHere ? "video-resume-transfer" : "video-pause-transfer"}
            onClick={() => act(pausedHere ? "resume" : "pause")}>{t(pausedHere ? "chat.file.resume" : "chat.file.pause")}</button>}
          {canCancel && <button type="button" className={linkButton} data-testid="video-cancel" onClick={() => act("cancel")}>{t("common.cancel")}</button>}
        </div>
      )}
      {(reason || hint) && why && <WhyText id={whyId} testId="video-why-text" english={reason?.english}>{reason?.text ?? hint}</WhyText>}
      {problemText && (
        <p className={`chat-text-media-line m-0 mt-1 px-1 ${problem === "not-yet" ? "text-text-primary/75" : "text-danger-ink"}`} role={problem === "not-yet" ? undefined : "alert"} data-testid="video-problem">
          {problemText}{" "}
          {(problem === "unsupported" || problem === "too-large" || problem === "no-room" || (!playable && ready)) && (
            <button type="button" data-testid="video-download" onClick={save} className="tap-target underline text-inherit bg-transparent border-none p-0 cursor-pointer">{t("chat.message.download")}</button>
          )}
        </p>
      )}
      {actionError && !status && <p className="chat-text-media-line text-danger-ink px-1 m-0" role="alert" dir={ownDirection(actionError)}>{actionError}</p>}
    </div>
  );
}

function DownloadIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function Spinner() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true" className="animate-spin">
      <path d="M12 3a9 9 0 1 0 9 9" strokeLinecap="round" />
    </svg>
  );
}

/** How much of it is here, around its percentage. Named by its file, as a file's bar; `said` is its value read out. */
function ProgressRing({ percent, paused, name, said }: { percent: number; paused: boolean; name: string; said: string }) {
  const radius = 22, circumference = 2 * Math.PI * radius;
  return (
    <div className="relative w-14 h-14 rounded-full bg-black/55 text-white flex items-center justify-center" data-testid="video-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={said}>
      <svg width="56" height="56" viewBox="0 0 56 56" className="absolute inset-0 -rotate-90" aria-hidden="true">
        <circle cx="28" cy="28" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
        <circle cx="28" cy="28" r={radius} fill="none" stroke="currentColor" strokeOpacity={paused ? 0.5 : 1} strokeWidth="3" strokeLinecap="round"
          strokeDasharray={circumference} strokeDashoffset={circumference * (1 - percent / 100)} className="transition-[stroke-dashoffset] duration-200" />
      </svg>
      <span className="text-[12px] font-medium tabular-nums">{percent}%</span>
    </div>
  );
}
