import { keepTabInside, useBackdropDismiss, useBackCloses } from "../hooks/useDismiss";
import { useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { decodeCommunityLink, decodeGroupEntryLink, readDeviceInvite } from "@ghostly/core";
import { mediaProblem } from "@ghostly/react";
import { mediaDeniedOnAndroid } from "../desktop/androidMediaDenied";
import { openAppSettings } from "../desktop/androidCameraRefusal";
import { enrollErrorKey, failureKey, offerDeviceLink } from "../lib/devices";
import { INVITE_REFUSAL_MESSAGE, classifyInvite, readInvite } from "../lib/url";
import { unwrapPasted } from "@ghostly/core";
import { showJoinNotice } from "../lib/joinNotice";
import { pasteShortcut, readClipboardText } from "../lib/clipboard";
import { isolate } from "../lib/ownStatus";
import { dragCarriesFiles, droppedFiles, pastedFiles, pasteIsPictureOnly, pasteNamesFiles, pasteShowsNothing, platformDroppedImage, platformPastedImage } from "../lib/pastedFiles";
import { rawError } from "../lib/errorText";
import { touchOnly } from "../lib/touchOnly";
import { useI18n } from "../contexts/I18nContext";
import { useMediaRef } from "../hooks/useMediaRef";
import type { SessionKeys } from "../lib/storage";
import { problemText, type Problem } from "../lib/problemText";
import { FocusSafeButton } from "./ui/FocusSafeButton";
import { Notice } from "./ui/Notice";
import { ReloadButton } from "./ui/ReloadButton";
import { QR_IMAGE_MAX as IMAGE_MAX, QrReaderNotLoaded, qrCamera, qrFrameReader, qrReaderFailures, readQrImage, scanQrFrames } from "../lib/qrReader";

/**
 * Scanned data is only parsed as an invite; never opened as a URL or executed. A picture pasted or dropped on the
 * dialog (a screenshot of an invite's QR) is read as "Open image" reads one. A group's link
 * (`group1/…`) goes to `onJoinGroup`, which the dialog waits for, so a refusal is shown here.
 *
 * An invite this profile already has a chat for makes no second chat (WISP 801 Q9): one it made itself
 * is refused here, with the way to that chat (`onOpenChat`); one it already joined by opens that chat.
 */
/**
 * `focusScan`: Scan has the focus, not Paste (the installed app's "Scan invite" shortcut); the camera still starts only on
 * a press, since any site can open the shortcut's address. `onDevice`: the dialog reads the
 * code that adds this device to a profile (WISP 06) instead of a chat invite, and waits for it to be taken.
 */
export function JoinDialog({ onJoin, onOpenChat, onJoinGroup, onDevice, onClose, focusScan = false }: { onJoin?(keys: SessionKeys): void; onOpenChat?(sessionId: string): void; onJoinGroup?(link: string): Promise<void>; onDevice?(code: string): Promise<void>; onClose(): void; focusScan?: boolean }) {
  const { t } = useI18n();
  const closed = useRef(false);
  const busyRef = useRef(false);
  const primary = useRef<HTMLButtonElement>(null), scanButton = useRef<HTMLButtonElement>(null), cancelButton = useRef<HTMLButtonElement>(null);
  /** Scan or the camera's Cancel had the focus as it was pressed: the one that takes its place gets it. */
  const focusSwap = useRef<"scan" | "cancel" | null>(null);
  const manualInput = useRef<HTMLTextAreaElement>(null);
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const media = useMediaRef(video);
  const stream = useRef<MediaStream | null>(null);
  const generation = useRef(0), joined = useRef(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<Problem | null>(null);
  const [own, setOwn] = useState<string | null>(null);
  const openChat = useRef<HTMLButtonElement>(null), ownFocused = useRef(false), formFocused = useRef(false);
  // What was read next takes the notice's place; the keys on its Open that chat go to Paste, not to the page.
  const clearOwn = () => { if (document.activeElement === openChat.current) ownFocused.current = true; setOwn(null); };
  useEffect(() => {
    // The notice takes the field's place: the keys on its Join go to Open that chat.
    if (own && formFocused.current) { formFocused.current = false; openChat.current?.focus(); return; }
    if (own || !ownFocused.current) return;
    ownFocused.current = false;
    primary.current?.focus();
  }, [own]);
  const [scanning, setScanning] = useState(false);
  const [starting, setStarting] = useState(false);
  // The preview stays in the dialog, hidden: it gives the stream back here, and as the dialog closes (`useMediaRef`).
  const stop = () => {
    generation.current++;
    busyRef.current = false; setBusy(false);
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
    setScanning(false); setStarting(false);
  };
  const close = () => { closed.current = true; stop(); onClose(); };
  // The notice for a QR reader that did not load; once it failed again, the one Reload goes with.
  const [reloadProblem, setReloadProblem] = useState<Problem | null>(null);
  const readerFailed = (): Problem => {
    if (qrReaderFailures() < 2) return said(t("join.qrReaderNotLoaded"));
    const problem = said(t("join.qrReaderReload"));
    setReloadProblem(problem);
    return problem;
  };
  // The camera refused in the Android app: once Android stops asking, only its settings for Ghostly allow it again.
  const [settingsProblem, setSettingsProblem] = useState<Problem | null>(null);
  const cameraFailed = (cause: unknown): Problem => {
    if (cause instanceof QrReaderNotLoaded) return readerFailed();
    if (!mediaDeniedOnAndroid() || mediaProblem(cause) !== "denied") return said(t(onDevice ? "devices.join.cameraUnavailable" : "join.cameraUnavailable"));
    const problem = said(t("composer.cameraBlocked"));
    setSettingsProblem(problem);
    return problem;
  };
  const backdrop = useBackdropDismiss(close);
  useBackCloses(close);
  useEffect(() => {
    closed.current = false;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    (focusScan ? scanButton : primary).current?.focus();
    return () => {
      closed.current = true;
      // This counter deliberately tracks work begun after mounting.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
      stream.current?.getTracks().forEach(track => track.stop());
      if (previous?.isConnected) previous.focus();
    };
    // Once, on opening: the focus a press would move from is not taken back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A refused paste is left in the field, caret at its end, to be checked in place; a second one takes the focus back.
  const [pastes, setPastes] = useState(0);
  const pastedRef = useRef(false);
  const errorId = useId();
  const hadDialogFocus = () => !document.activeElement || document.activeElement === document.body || !!dialog.current?.contains(document.activeElement);
  useEffect(() => {
    const field = manualInput.current;
    if (!manual || !field || joined.current || busyRef.current) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [manual, pastes]);
  // Scan and the camera's Cancel take each other's place: the keys that were on one go to the other.
  const camera = scanning || starting;
  useEffect(() => {
    const next = focusSwap.current === "cancel" && camera ? cancelButton : focusSwap.current === "scan" && !camera ? scanButton : null;
    if (!next) return;
    focusSwap.current = null;
    next.current?.focus();
  }, [camera]);
  const accept = (value: string) => {
    const fromPaste = pastedRef.current;
    pastedRef.current = false;
    if (joined.current || closed.current) return;
    const refuseToField = () => {
      setManual(true);
      if (fromPaste) setPastes(count => count + 1);
    };
    if (onDevice) {
      // A code that adds this device to a profile: read as one, and nothing else.
      const device = readDeviceInvite(value);
      if (!device.ok) { setError({ tone: "error", title: t(failureKey(device.reason)) }); refuseToField(); return; }
      joined.current = true; stop(); busyRef.current = true; setBusy(true);
      onDevice(value.trim()).catch((cause: unknown) => {
        if (closed.current) return;
        joined.current = false; busyRef.current = false; setBusy(false);
        const key = enrollErrorKey(cause);
        setError(key ? said(t(key)) : cause instanceof Error ? problemText(cause, t) : said(t("devices.fail.failed"))); refuseToField();
      });
      return;
    }
    if (onJoinGroup && (decodeGroupEntryLink(value) || decodeCommunityLink(value))) {
      joined.current = true; stop(); busyRef.current = true; setBusy(true);
      onJoinGroup(value.trim()).catch((cause: unknown) => {
        if (closed.current) return;
        joined.current = false; busyRef.current = false; setBusy(false);
        setOwn(null); setError(cause instanceof Error ? problemText(cause, t) : said(t("join.invalid"))); refuseToField();
      });
      return;
    }
    // A group's link that does not read (a character lost): said as one, with what to do, not as "not an invite".
    // Its bare code is found in any quotes a working one is read in (`unwrapPasted`: „…“, ‹…›, `…`).
    if (onJoinGroup && (/(?:^|[\s/#<("'«“[])group[12]\//.test(value) || /^group[12]\//.test(unwrapPasted(value)))) {
      setOwn(null); setError({ tone: "error", title: t("group.link.broken"), next: t("group.link.brokenNext") }); refuseToField(); return;
    }
    const reading = readInvite(value);
    // A good code that adds a device (WISP 06), scanned from the active device with Join: it goes where such a code goes.
    if (!reading.ok && reading.reason === "device" && readDeviceInvite(value).ok) { joined.current = true; close(); offerDeviceLink(value.trim()); return; }
    // The reason, as WISP 801 words it: a typo, a newer version, not an invite at all, or a damaged one.
    // A refusal takes the place of a notice for this profile's own invite, as Paste and Scan clear it; the field it
    // opens takes the focus (from that notice's Open that chat too).
    if (!reading.ok) { setOwn(null); setError({ tone: "error", title: t(INVITE_REFUSAL_MESSAGE[reading.reason]) }); refuseToField(); return; }
    const outcome = classifyInvite(reading.keys);
    // The camera stops here as on a join, so no later frame's refusal shows beside the notice; keys on its Cancel go to Scan.
    if (outcome.kind === "own") {
      if (manualInput.current?.form?.contains(document.activeElement)) formFocused.current = true;
      else if (stream.current && hadDialogFocus()) focusSwap.current = "scan";
      stop(); setError(null); setManual(false); setOwn(outcome.sessionId); return;
    }
    joined.current = true; stop();
    if (outcome.kind === "joined") { showJoinNotice("join.alreadyIn", outcome.sessionId); (onOpenChat ?? (() => onJoin?.(reading.keys)))(outcome.sessionId); return; }
    // A chat that could not be stored (no room left) is said here, the dialog still open: the invite was good.
    try { onJoin?.(reading.keys); } catch (cause) { joined.current = false; setOwn(null); setError(problemText(cause, t)); refuseToField(); }
  };
  const paste = async () => {
    if (busyRef.current || joined.current || closed.current) return;
    pastedRef.current = false;
    stop(); busyRef.current = true; setBusy(true); setError(null); setOwn(null);
    const current = generation.current;
    try {
      // One click: the desktop app reads natively (no WebKit "Paste" callout); a refusal leaves the field and the shortcut.
      const value = await readClipboardText();
      if (current !== generation.current || closed.current) return;
      // A phone has no keys to press: there the field pastes with a long press.
      const touch = touchOnly();
      // A device code is not an invite: the words say which one to paste.
      if (value === null) { setError(said(touch ? t("join.clipboardUnavailableTouch") : t(onDevice ? "devices.join.codeUnavailable" : "join.clipboardUnavailable", { keys: isolate(pasteShortcut()) }))); setManual(true); return; }
      if (!value.trim()) {
        const empty = () => { setError(said(touch ? t(onDevice ? "devices.join.codeEmptyTouch" : "join.emptyTouch") : t(onDevice ? "devices.join.codeEmpty" : "join.empty", { keys: isolate(pasteShortcut()) }))); setManual(true); };
        // No text, but the app may hold a picture there (a screenshot of the QR): read as Ctrl+V on the dialog reads one.
        const picture = platformPastedImage(IMAGE_MAX);
        if (picture) readHeld(picture, false, empty); else empty();
        return;
      }
      const trimmed = value.trim();
      setInput(trimmed);
      pastedRef.current = true;
      accept(trimmed);
    } finally {
      if (current === generation.current && !closed.current) { busyRef.current = false; setBusy(false); }
    }
  };
  const scan = async () => {
    if (busyRef.current || joined.current || closed.current) return;
    pastedRef.current = false;
    focusSwap.current = hadDialogFocus() ? "cancel" : null;
    stop(); busyRef.current = true; setError(null); setOwn(null); setStarting(true);
    const current = generation.current;
    // The decoder loads while the camera starts.
    const decode = qrFrameReader();
    try {
      const camera = await qrCamera();
      if (current !== generation.current) { camera.getTracks().forEach(track => track.stop()); return; }
      stream.current = camera; setScanning(true); setStarting(false);
      const element = video.current!;
      element.srcObject = camera; await element.play();
      if (current !== generation.current || closed.current) return;
      await scanQrFrames(element, decode, () => current === generation.current, (data) => { accept(data); return joined.current; });
    } catch (cause) {
      if (current !== generation.current) return;
      stop(); setError(cameraFailed(cause)); setManual(true);
    } finally { decode.close(); }
  };
  // `weighed`: a picture the app read from the clipboard, already checked there (`platformPastedImage`).
  const readImage = async (file?: File, weighed = false) => {
    if (!file || busyRef.current || joined.current || closed.current) return;
    stop(); setError(null); clearOwn();
    if (!weighed && file.size > IMAGE_MAX) { setError({ tone: "error", title: t("join.imageSize") }); return; }
    busyRef.current = true; setBusy(true);
    const current = generation.current;
    try {
      const qr = await readQrImage(file);
      if (current !== generation.current) return;
      if (qr !== null) accept(qr); else setError({ tone: "error", title: t("join.noQr") });
    } catch (cause) { if (current === generation.current) setError(cause instanceof QrReaderNotLoaded ? readerFailed() : { tone: "error", title: t("join.imageFailed") }); }
    finally { if (current === generation.current && !closed.current) { busyRef.current = false; setBusy(false); } }
  };
  // A screenshot of the QR, pasted (the Mac app's WebKit hands it as a file) or dropped: read as "Open image" reads
  // one. A paste of text is left to the field.
  const pastedImage = (event: ClipboardEvent) => {
    const image = pastedFiles(event.clipboardData)?.find(file => file.type.startsWith("image/"));
    if (image) { event.preventDefault(); void readImage(image); return; }
    // The Linux app's webview shows the page nothing of a copied picture (no files, no text; a browser's copy, its HTML
    // and address only): the app reads it.
    const picture = pasteIsPictureOnly(event.clipboardData);
    if (busyRef.current || joined.current || closed.current || !(picture || pasteShowsNothing(event.clipboardData))) return;
    const reading = platformPastedImage(IMAGE_MAX);
    if (!reading) return;
    event.preventDefault();
    readHeld(reading, picture || pasteNamesFiles(event.clipboardData));
  };
  // A picture the app holds (pasted, or dropped from another app), weighed as it was read. `named`: files or a picture
  // were offered, so finding none is said; otherwise `none` says it, if anything.
  const readHeld = (reading: NonNullable<ReturnType<typeof platformPastedImage>>, named: boolean, none?: () => void) => {
    stop(); setError(null); clearOwn(); busyRef.current = true; setBusy(true);
    const current = generation.current;
    const ended = () => { if (current !== generation.current || closed.current) return false; busyRef.current = false; setBusy(false); return true; };
    reading.then(found => {
      if (!ended()) return;
      if (found === "tooLarge") setError(said(t("join.imageSize")));
      else if (found === "tooManyPixels") setError(said(t("join.pastedTooLarge")));
      else if (found) void readImage(found, true);
      // Copied files with no picture among them are said, as a dropped one is; an empty clipboard stays quiet.
      else if (named) setError(said(t("join.imageFailed")));
      else none?.();
    }, (cause: unknown) => {
      // In the dialog's own words: the composer's point at its +, which Join has none of.
      if (ended()) setError(said(t(rawError(cause) === "That picture is too large to paste" ? "join.pastedTooLarge" : "join.imageFailed")));
    });
  };
  const draggedOver = (event: DragEvent) => {
    if (!dragCarriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };
  const droppedImage = (event: DragEvent) => {
    if (!dragCarriesFiles(event.dataTransfer)) return;
    // Taken here, so the window does not open the file in place of the app.
    event.preventDefault();
    // Another app's files the Linux app's webview names by address only: the app holds them, and reads the picture.
    const held = busyRef.current || joined.current || closed.current ? null : platformDroppedImage(event.dataTransfer, IMAGE_MAX);
    if (held) { readHeld(held, true); return; }
    const file = droppedFiles(event.dataTransfer)[0];
    if (file?.type.startsWith("image/")) void readImage(file);
    else if (file) { clearOwn(); setError({ tone: "error", title: t("join.imageFailed") }); }
  };
  const button = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40 disabled:cursor-not-allowed";
  // Only the dialog's own cancel (Escape): Open image's picker closed with nothing picked sends one too, and it bubbles.
  return <dialog ref={dialog} {...backdrop} onCancel={event => { event.preventDefault(); if (event.target === event.currentTarget) close(); }}
    onPaste={pastedImage} onDragOver={draggedOver} onDrop={droppedImage}
    onKeyDown={event => keepTabInside(event.nativeEvent, dialog.current)}
    aria-labelledby="join-title" className="m-auto w-[calc(100%_-_2rem)] max-w-sm max-h-[85dvh] overflow-y-auto rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    {/* The title beside the × while it has room for its longest word ("dispositivo"); at a larger text size on a phone
        the × goes above it, and the title takes the whole width instead of breaking inside its words. */}
    <div className="mb-4 flex flex-wrap-reverse items-center justify-between gap-3">
      <h2 id="join-title" className="min-w-0 grow basis-[6.5em] break-words font-semibold">{onDevice ? t("devices.join.addThis") : t("join.title")}</h2>
      <button onClick={close} aria-label={t(onDevice ? "common.close" : "join.close")} className="tap-target ms-auto h-10 w-10 shrink-0 cursor-pointer rounded-lg text-xl hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">×</button>
    </div>
    <video ref={media} muted playsInline aria-label={t("join.cameraPreview")} className={`${scanning ? "block" : "hidden"} mb-3 aspect-square w-full rounded-xl bg-black object-cover`} />
    {camera ? <button ref={cancelButton} onClick={() => { focusSwap.current = hadDialogFocus() ? "scan" : null; stop(); }} className={`${button} mb-3 w-full border border-border`}>{t("common.cancel")}</button> : <>
      {/* Busy, not disabled: a press from the keys keeps the focus here through a refusal, as `paste` ignores a second one. */}
      <button ref={primary} aria-disabled={busy || undefined} aria-busy={busy || undefined} onClick={() => void paste()} className={`${button} min-h-12 w-full bg-accent text-panel-header forced-colors:border forced-colors:border-[color:ButtonText] aria-disabled:opacity-40 aria-disabled:cursor-progress`}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0"><rect x="8" y="3" width="8" height="4" rx="1"/><path d="M8 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M8 12h8M8 16h5"/></svg>
        {t("join.paste")}
      </button>
      {/* Side by side while each word fits its half; stacked once a larger text size (or a long word) would cut one. */}
      <div className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-3">
        <FocusSafeButton ref={scanButton} disabled={busy} onClick={() => void scan()} className={`${button} border border-border text-text-secondary`}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/><rect x="7" y="7" width="3" height="3"/><rect x="14" y="7" width="3" height="3"/><rect x="7" y="14" width="3" height="3"/><path d="M14 14h3v3h-3z"/></svg>
          {t("join.scan")}
        </FocusSafeButton>
        {/* Busy, not disabled: picked from the keys, the field keeps the focus while the picture is read and after a refusal. */}
        <label className={`${button} border border-border text-text-secondary focus-within:ring-2 focus-within:ring-accent ${busy ? "opacity-40" : ""}`}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>
          {t("join.image")}<input aria-disabled={busy || undefined} aria-label={t("join.image")} type="file" accept="image/*" className="sr-only" onClick={event => { if (busyRef.current) event.preventDefault(); }} onChange={event => { void readImage(event.target.files?.[0]); event.target.value = ""; }} />
        </label>
      </div>
      <p className="mt-2 text-center text-xs text-text-secondary">{t("join.pasteScreenshot")}</p>
    </>}
    {error && <Notice problem={error} textId={errorId} className="mt-3 text-sm" />}
    {/* A chat's Join comes back open, Scan focused (`#/scan`, the "Scan invite" shortcut); a device's code where it was. */}
    {error && error === reloadProblem && <ReloadButton testId="join-reload" to={onDevice ? undefined : "#/scan"} className={`${button} mt-3 w-full border border-border aria-disabled:opacity-60 aria-disabled:cursor-not-allowed`} noteClassName="mt-2 text-center text-sm text-text-secondary" />}
    {error && error === settingsProblem && <button type="button" data-testid="join-camera-settings" onClick={() => void openAppSettings()} className={`${button} mt-3 w-full border border-border`}>{t("settings.noticesOpenSettings")}</button>}
    {own && <div data-testid="join-own-invite" className="mt-3 rounded-lg border border-border bg-input-bg p-3">
      <p role="alert" className="text-sm text-text-primary">{t("join.own")}</p>
      <button ref={openChat} type="button" data-testid="join-open-chat" onClick={() => { joined.current = true; stop(); (onOpenChat ?? onClose)(own); }} className={`${button} mt-3 w-full bg-accent text-panel-header forced-colors:border forced-colors:border-[color:ButtonText]`}>{t("join.openChat")}</button>
    </div>}
    {manual && <form className="mt-3" onSubmit={event => { event.preventDefault(); if (!busyRef.current) accept(input.trim()); }}>
      <textarea ref={manualInput} aria-label={onDevice ? t("devices.join.code") : t("join.invite")} autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-invalid={error && input.trim() ? true : undefined} aria-describedby={error ? errorId : undefined} value={input} onChange={event => { setInput(event.target.value); setError(null); }} placeholder={onDevice ? t("devices.join.codePlaceholder") : t("join.placeholder")} rows={3} className="w-full resize-none rounded-lg bg-input-bg p-3 border border-field-border placeholder-text-muted font-mono text-xs focus:outline-none focus:ring-2 focus:ring-accent" />
      <div className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-3"><button type="button" onClick={close} className={`${button} border border-border`}>{t("common.cancel")}</button><FocusSafeButton disabled={!input.trim() || busy || starting || scanning} className={`${button} bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] text-panel-header`}>{onDevice ? t("devices.join.anotherButton") : t("join.submit")}</FocusSafeButton></div>
    </form>}
  </dialog>;
}

/** A line of the app's own as an error notice. */
const said = (title: string): Problem => ({ tone: "error", title });
