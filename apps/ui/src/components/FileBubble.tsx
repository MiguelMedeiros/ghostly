import { useEffect, useId, useRef, useState } from "react";
import { PREVIEWABLE_IMAGE, previewable, readImageMeta, sanitizeFileName, type ImageMeta } from "@ghostly/core";
import { useFileActions } from "../hooks/useFileActions";
import { useFocusKept } from "../hooks/useFocusKept";
import { useTransfer } from "../hooks/useServicesPlatform";
import { formatFileSize } from "../lib/format";
import { downloadFile } from "../lib/fileDownload";
import { canRetryFile, failedReason, fileHeld, filePercent, fileStatus, groupFileHint, isGroupFile, sentWhole, stalledAction, statusSize } from "../lib/fileStatus";
import { knownPictureSize, MAX_EDGE, pictureBox, PLACEHOLDER_BOX, rememberPictureSize, sameShape } from "../lib/pictureBox";
import { forgetPicture, readPicture, type HeldPicture } from "../lib/pictureReads";
import { AvatarViewer } from "./AvatarViewer";
import { Highlight } from "./chat/ChatSearch";
import { FORCED_EDGE, RefusalSaid, RoundRetry, WhyButton, WhyText } from "./chat/RoundRetry";
import { useT } from "../contexts/I18nContext";
import { NAME, SECOND_NAME, withNames } from "./apps/aroundName";
import type { ChatFile } from "../lib/types";
import { problemLine, saveProblemLine } from "../lib/problemText";
import { FilesStillComing } from "./chat/FilesStillComing";

/** A press this long is the message's long press (`LONG_PRESS_MS` in MessageBubble.tsx), not a tap. */
const HELD_MS = 500;

// A thumb's 44 px on any touch screen (`touch:`): a phone on its side and a tablet are 768 px or wider, and with
// `max-md:` took taps on 21-24 px.
const linkButton = `text-xs px-2.5 py-0.5 touch:min-h-11 touch:px-4 rounded-full bg-black/20 hover:bg-black/30 border-none ${FORCED_EDGE} text-inherit cursor-pointer transition-colors`;
const answerButton = `text-xs px-3 py-1 touch:min-h-11 touch:px-4 rounded-full border-none ${FORCED_EDGE} cursor-pointer`;

/** A file in the chat: progress while it travels, then a preview (images) and a way to save it. */
export function FileBubble({ file, peerName: named, highlight }: { file: ChatFile; peerName?: string; highlight?: string }) {
  const t = useT();
  const peerName = named ?? t("pairing.contact");
  const { platform, transfer, restoring } = useTransfer(file.id);
  /** The preview's object URL, for this file id. Held while the bubble shows it: never revoked under the <img>. */
  const [preview, setPreview] = useState<{ id: string; url: string; release: () => void } | null>(null);
  const picture = PREVIEWABLE_IMAGE.test(file.mime);
  /** On screen or near it: true, off it: false, not known yet: null. A picture is read only once it is. */
  const [visible, setVisible] = useState<boolean | null>(() => (typeof IntersectionObserver === "undefined" ? true : null));
  /** A picture's size found here (its first bytes, or as it loaded), when its sender said none or said wrong. */
  const [found, setFound] = useState<{ id: string; size: ImageMeta } | null>(null);
  /** The preview as it loaded, or that it could not be shown, for this URL. */
  const [loaded, setLoaded] = useState<{ url: string; ok: boolean } | null>(null);
  // Accept refused for the files still coming (`heldRoom`): which ones, from which chat, show under the offer.
  const { act, actionError, setActionError, heldRoom, acceptRef } = useFileActions(platform, file.id);
  /** A resend or a request asked for, until the transfer answers by moving on. */
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState(false);
  const whyId = useId();
  /** Its bytes are not on this device: gone, or (`left-out`) left out of the light backup this profile came from. */
  const [missing, setMissing] = useState<boolean | "left-out">(false);
  /** The file is kept, but nothing of it is shown here (not a picture, or one too large to read): Save without a preview. */
  const [saveOnly, setSaveOnly] = useState(false);
  // Right after a start the engine has not put its transfers back yet: a file still moving is not shown as finished.
  const settled = (transfer === null && !restoring) || transfer?.state === "done";
  // A transfer seen in progress ends with a little pop; files from history just show up.
  const [watched, setWatched] = useState(false);
  /** The picture open large (a tap on it). */
  const [viewing, setViewing] = useState(false);
  const opener = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // A Cancel in the list of files still coming, or the ⓘ, gone with the refusal: the focus goes to Accept.
  useFocusKept(rootRef, () => acceptRef.current);
  /** When a finger (or a pen) went down on the picture: held as long as a long press, its tap opens nothing. */
  const pressedAt = useRef<number | null>(null);
  useEffect(() => {
    if (transfer?.state === "transferring") setWatched(true);
  }, [transfer?.state]);
  useEffect(() => setBusy(false), [transfer?.state, transfer?.stalled]);

  // The sender holds its bytes from the start: its preview shows at once, not after the transfer. A received file is
  // read once it is all here. A small file can be announced before its transfer shows up: look again once it has.
  const readable = settled || file.id.includes("-out-");
  // Only while it is readable: a received file read before its transfer showed up (the app had just started) was a
  // part of it. Once the transfer shows it moving again that part is dropped, and read anew when it is all here.
  const blobUrl = preview?.id === file.id && readable ? preview.url : null;
  useEffect(() => {
    if (readable) return;
    setPreview(null);
    setSaveOnly(false);
    forgetPicture(file.id);
  }, [readable, file.id]);
  // A chat opens with up to a hundred bubbles: a picture is read once its bubble comes near the screen. Near the chat
  // list's own view: measured against the window, the margin stops at the list's edge and a picture is read only once
  // it shows. More than a fast wheel notch (400 px) ahead: with less, a notch takes a box from out of the margin to on
  // screen at once, and it shows grey while it is read.
  useEffect(() => {
    const root = rootRef.current;
    if (!picture || !root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setVisible(entries.some((entry) => entry.isIntersecting)), { root: root.closest("[data-message-list]"), rootMargin: "400px 0px" });
    observer.observe(root);
    return () => observer.disconnect();
  }, [picture]);
  useEffect(() => {
    if (!platform || !readable || blobUrl || (picture && !visible)) return;
    let cancelled = false;
    const gone = new AbortController();
    // Only a picture is read, to show it, a few at a time and once a run (lib/pictureReads.ts): any other file asks
    // whether it is here (its size), not for its bytes. A platform that cannot tell is asked for the file, as before.
    const read: Promise<HeldPicture | null> = picture ? readPicture(file.id, () => platform.getFile(file.id), gone.signal)
      : platform.fileHeld ? Promise.resolve(null)
      : platform.getFile(file.id).then((blob) => {
        if (!blob) return null;
        const url = URL.createObjectURL(blob);
        return { url, blob, release: () => URL.revokeObjectURL(url) };
      });
    void read.then(async (shown) => {
      if (cancelled) { shown?.release(); return; }
      if (!shown) {
        // A picture too large to hand out here, or not here at all: only a file this device holds offers Save.
        // Finished: done, or no transfer at all (a group's file all here shows none).
        const held = await fileHeld(platform, file.id, settled);
        if (cancelled) return;
        const saveable = held === "here" && (picture || !platform.fileHeld ? !!platform.saveFile && settled : true);
        if (!saveable && !settled) return;
        setSaveOnly(saveable);
        setMissing(saveable ? false : held === "left-out" ? "left-out" : true);
        return;
      }
      // A picture's size is read here from its own first bytes, every time: what its sender said only lays out the
      // box. One its bytes say is too large to draw (a few kilobytes can say gigabytes once decoded), or whose bytes
      // say no size at all, is not drawn: it offers Save only.
      const size = picture ? await readImageMeta(shown.blob, file.mime) : undefined;
      if (cancelled) { shown.release(); return; }
      if (picture && !previewable(size)) {
        shown.release();
        setMissing(false);
        setSaveOnly(true);
        return;
      }
      if (size && !file.image && !knownPictureSize(file.id)) { rememberPictureSize(file.id, size); setFound({ id: file.id, size }); }
      setPreview({ id: file.id, url: shown.url, release: shown.release });
      setMissing(false);
      setSaveOnly(false);
    });
    return () => { cancelled = true; gone.abort(); };
  }, [platform, file.id, file.mime, file.image, picture, visible, readable, settled, transfer?.state, blobUrl]);
  // Given back only once nothing shows it: another file in this bubble, or the bubble gone. A picture's address stays
  // kept for the run (lib/pictureReads.ts), so the chat opened again shows it without reading it.
  useEffect(() => () => { preview?.release(); }, [preview]);

  /** The same path as Download in the message's menu: the system's save dialog where there is one, else a download. */
  const save = () => {
    if (!platform) return;
    setActionError("");
    void downloadFile(platform, file, sanitizeFileName(file.name)).then(async (result) => { if (result === "missing") setMissing((await fileHeld(platform, file.id, false)) === "left-out" ? "left-out" : true); })
      .catch((error: Error) => setActionError(saveProblemLine(error, t)));
  };

  // A picture's box is there before it is: from the size its sender said, else from what this device found, else
  // a placeholder while it looks. Nothing is reserved for a picture that will not show (failed, awaiting consent, too
  // large to draw), and one that says it is one size but loads as another is shown as it loaded. One whose bytes are
  // no longer here ("No longer available", "Not in this backup") keeps the box its sender's size gave it: it was laid
  // out with it before the read found nothing, and dropped then, a row above the view shrank by its height mid-fling
  // and the glide jerked 107-210 px back for a frame (agents#1682).
  const gone = !!missing && !!file.image;
  const failedHere = transfer?.state === "failed" || (missing && !gone) || saveOnly || (loaded?.url === blobUrl && loaded?.ok === false);
  const awaiting = transfer?.state === "transferring" && transfer.stage === "asking";
  const size = (found?.id === file.id ? found.size : undefined) ?? file.image ?? knownPictureSize(file.id);
  const box = !picture || failedHere || awaiting ? null
    : size && (file.image || readable) ? pictureBox(size)
    : readable ? PLACEHOLDER_BOX : null;
  const onPictureLoad = (image: HTMLImageElement, url: string) => {
    const shown = { width: image.naturalWidth, height: image.naturalHeight };
    if (shown.width && shown.height && (!size || !sameShape(size, shown))) {
      rememberPictureSize(file.id, shown);
      setFound({ id: file.id, size: shown });
    }
    setLoaded({ url, ok: true });
  };

  /** The picture is drawn, so it can open large. */
  const drawn = !!blobUrl && loaded?.url === blobUrl && loaded.ok;
  const status = restoring ? t("chat.file.restoring", { size: statusSize(file.size, t) }) : fileStatus(file, transfer, named, missing, t);
  const moving = transfer?.state === "transferring";
  // A group's file (WISP 503) is downloaded or not: no Decline, no pause or cancel.
  const group = isGroupFile(file);
  const controls = moving && !!transfer.direction && !!platform?.fileAction;
  const offered = controls && transfer.direction === "in" && transfer.stage === "asking";
  const pausedHere = moving && transfer.stage === "paused" && transfer.pausedBy !== "peer" && !transfer.blocked;
  // Sent whole: too late to pause or cancel, the contact keeps it. Held for a blocked contact: nothing to pause or resume.
  const canPause = controls && !offered && !pausedHere && !transfer.blocked && transfer.stage !== "verifying" && transfer.stage !== "preparing" && transfer.stage !== "asking" && !sentWhole(transfer);
  const canCancel = controls && !sentWhole(transfer);
  const canRetry = canRetryFile(file, transfer, platform);
  const stuck = platform?.fileAction ? stalledAction(transfer, t) : null;
  const failed = transfer?.state === "failed";
  // The engine's words (why it failed, why a click did not work) are behind the ⓘ, not in the bubble; so is what a
  // group's file waits for.
  const reason = actionError ? { text: actionError } : failedReason(transfer, t);
  const hint = reason ? null : groupFileHint(file, transfer, t);
  const again = (action: () => Promise<unknown>) => {
    setActionError("");
    setBusy(true);
    // The ring turns until the transfer moves, or the request comes back without moving it.
    void action().catch((error: Error) => setActionError(problemLine(error, t))).finally(() => setBusy(false));
  };

  return (
    <div ref={rootRef} className="min-w-[220px] max-md:min-w-[min(220px,68vw)] max-w-[min(330px,72vw)] rounded-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" data-testid="file-bubble" data-stage={transfer?.stage ?? transfer?.state ?? (restoring ? "restoring" : "done")}>
      <RefusalSaid text={actionError} testId="file-refusal-said" />
      {box && (
        <div data-testid="file-picture" data-box={size ? "sized" : "placeholder"} {...(gone && { "data-gone": "" })}
          className={`rounded-[4px] overflow-hidden mb-1 ${blobUrl && loaded?.url === blobUrl ? "" : "bg-black/10"}`}
          style={{ width: box.width, maxWidth: "100%", maxHeight: MAX_EDGE, aspectRatio: box.ratio }}>
          {blobUrl && (
            // A tap opens it large. Not a <button>: a long press on a control is not the message's long press (the
            // reactions' bar), and on a picture it must stay one; the tap that ends a long press opens nothing.
            <div ref={opener} role="button" tabIndex={drawn ? 0 : -1} aria-disabled={!drawn} data-testid="file-picture-open"
              aria-label={t("chat.file.viewPicture", { name: file.name })}
              onPointerDown={(event) => { pressedAt.current = event.pointerType === "mouse" ? null : event.timeStamp; }}
              onClick={(event) => {
                const held = pressedAt.current !== null && event.timeStamp - pressedAt.current >= HELD_MS;
                pressedAt.current = null;
                if (drawn && !held) setViewing(true);
              }}
              onKeyDown={(event) => { if (drawn && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); setViewing(true); } }}
              className={`block w-full h-full ${drawn ? "cursor-zoom-in" : ""} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent`}>
              <img src={blobUrl} alt={file.name} className="block w-full h-full object-contain"
                onLoad={(event) => onPictureLoad(event.currentTarget, blobUrl)} onError={() => setLoaded({ url: blobUrl, ok: false })} />
            </div>
          )}
        </div>
      )}
      {viewing && blobUrl && <AvatarViewer picture src={blobUrl} name={file.name} returnFocus={opener} onClose={() => setViewing(false)} />}
      <div className="flex items-center gap-3 px-2 py-1.5">
        {canRetry ? (
          <RoundRetry danger busy={busy} testId="file-retry" label={t("chat.message.retry")} hint={t("chat.file.notSentHint")}
            onClick={() => again(() => platform!.retryFile!(file.id))} />
        ) : stuck ? (
          <RoundRetry busy={busy} testId={`file-${stuck.action}`} label={stuck.label} hint={stuck.hint}
            onClick={() => again(() => platform!.fileAction!(file.id, stuck.action))} />
        ) : (
          <span className="w-9 h-9 rounded-full bg-black/20 flex items-center justify-center shrink-0">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
            </svg>
          </span>
        )}
        <div className="min-w-0 flex-1">
          {/* In its own direction: an Arabic name in an English app was cut at its start, hiding what the file is. Whole,
              wrapping anywhere: cut with … at its end, a long name hid its extension on a phone (no tooltip there). */}
          <p dir="auto" data-testid="file-name" className="chat-text-media-name leading-tight [overflow-wrap:anywhere] m-0" title={file.name}>
            <Highlight text={file.name} term={highlight} />
          </p>
          {/* The status wraps: cut with … on a phone, it lost its end (how far the file is, its size). At 75 %, as words
              (4.5:1): at 65 % it read 3.8:1 on a sent bubble in Classic dark. */}
          <p className={`flex items-center gap-1 chat-text-media-meta m-0 ${failed || missing ? "text-danger-ink" : "text-text-primary/75"}`}>
            <span className="min-w-0 [overflow-wrap:anywhere]" data-testid="file-status">{status}</span>
            {(reason || hint) && <WhyButton open={why} onToggle={() => setWhy(!why)} controls={whyId} testId="file-why" danger={!!reason} />}
          </p>
        </div>
        {(blobUrl || saveOnly) && (
          // A button, not a link to the picture's address: a file that is no picture has none here, and a link
          // without one is no stop for Tab.
          <button
            type="button"
            onClick={save}
            data-testid="file-save"
            className={`tap-target w-9 h-9 rounded-full bg-black/20 hover:bg-black/30 border-none p-0 flex items-center justify-center shrink-0 text-inherit transition-colors cursor-pointer ${watched ? "animate-pop" : ""}`}
            title={t("common.save")}
            aria-label={t("common.save")}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </button>
        )}
      </div>
      {offered && group && (
        <div className="px-2 pb-1.5" data-testid="file-offer">
          <button type="button" className={`${answerButton} bg-accent text-on-accent`}
            data-testid="file-accept" onClick={() => act("accept")}>{t("chat.media.downloadSize", { size: formatFileSize(file.size, t) })}</button>
        </div>
      )}
      {offered && !group && (
        <div className="px-2 pb-1.5" data-testid="file-offer">
          {/* A name with nothing to break at (one long word) wraps anywhere, or it runs out of the bubble. The contact's
              and the file's names keep their own direction in a line in the page's. */}
          <p className="chat-text-media-line m-0 mb-1 [overflow-wrap:anywhere]">
            {withNames(t("chat.file.wantsToSend", { name: NAME, file: SECOND_NAME, size: formatFileSize(file.size, t) }), [peerName, file.name])}
          </p>
          {typeof transfer.room === "number" && (
            <p className={`chat-text-media-meta m-0 mb-1 ${transfer.room < file.size ? "text-danger-ink" : "text-text-primary/75"}`} data-testid="file-room">
              {transfer.room < file.size ? t("chat.file.noRoomDevice", { size: formatFileSize(transfer.room, t) }) : t("chat.file.roomDevice", { size: formatFileSize(transfer.room, t) })}
            </p>
          )}
          {/* Wraps: at a larger text size on a phone Decline ran out of the bubble beside Accept. */}
          <div className="flex flex-wrap gap-2">
            {/* Not turned off when the room shown is less than its size: that room may be old, and Accept reads it again
                (the engine refuses one that does not fit, and says so under the bubble). */}
            <button ref={acceptRef} type="button" className={`${answerButton} bg-accent text-on-accent disabled:opacity-50`}
              data-testid="file-accept" onClick={() => act("accept")}>{t("chat.file.accept")}</button>
            <button type="button" className={`${answerButton} bg-black/20 text-inherit`} data-testid="file-decline" onClick={() => act("decline")}>{t("chat.file.decline")}</button>
          </div>
          {(heldRoom || (typeof transfer.room === "number" && transfer.room < file.size)) && <FilesStillComing except={file.id} open={heldRoom} accept={acceptRef} />}
        </div>
      )}
      {(controls && !offered && !group && (canPause || pausedHere || canCancel)) && (
        <div className="flex flex-wrap gap-1.5 px-2 pb-1">
          {/* One button that turns from Pause to Resume and back: two, the focus on the one pressed went with it. */}
          {(canPause || pausedHere) && <button type="button" className={linkButton} data-testid={pausedHere ? "file-resume" : "file-pause"}
            onClick={() => act(pausedHere ? "resume" : "pause")}>{t(pausedHere ? "chat.file.resume" : "chat.file.pause")}</button>}
          {canCancel && <button type="button" className={linkButton} data-testid="file-cancel" onClick={() => act("cancel")}>{t("common.cancel")}</button>}
        </div>
      )}
      {(reason || hint) && why && <WhyText id={whyId} testId="file-why-text" english={reason?.english}>{reason?.text ?? hint}</WhyText>}
      {moving && transfer.stage !== "asking" && (
        // A progress bar to a screen reader too, named by its file, read as the status says it ("62% of 4.2 GB").
        // Not live: what is said as it goes is each step it takes (MessageAnnouncer), never each percent.
        <div className="progress-track h-1 mx-2 mb-1 rounded-full bg-black/20 overflow-hidden" data-testid="file-progress"
          role="progressbar" aria-label={file.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={filePercent(transfer)}
          aria-valuetext={t("chat.file.of", { done: `${filePercent(transfer)}%`, size: statusSize(file.size, t) })}>
          <div
            className={`progress-fill h-full origin-left rtl:origin-right ${transfer.stage === "paused" || transfer.stage === "waiting" ? "bg-text-primary/40" : "bg-accent"}`}
            style={{ transform: `scaleX(${Math.min(1, transfer.transferred / Math.max(1, transfer.size))})` }}
          />
        </div>
      )}
    </div>
  );
}
