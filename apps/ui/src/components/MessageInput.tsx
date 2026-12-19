import { flushSessionDraft, getSessionDraft, getSessionDraftMentions, setSessionDraft, setSessionDraftLater } from "../lib/storage";
import { useState, useRef, useEffect, useLayoutEffect, useCallback, useId, type ClipboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PaymentComposer } from "./PaymentComposer";
import { useSharedIdentityCount } from "./identities/sharedIdentityCount";
import { lazyPart } from "./LazyPart";
const ComposerIdentityPicker = lazyPart(
  () => import("./identities/ComposerIdentities").then((m) => m.ComposerIdentityPicker),
  { dialog: true, closeOf: (p) => p.onClose, fallbackOf: (p) => p.anchorRef },
);
import { VoiceRecorderButton } from "./voice/VoiceRecorderButton";
import { canRecordVoice } from "../lib/voiceRecorder";
import { sanitizeFileName, type LinkPreview, type TypingKind, type VoiceMeta } from "@ghostly/core";
import { useI18n } from "../contexts/I18nContext";
import { NAME, withName } from "./apps/aroundName";
import { isolate } from "../lib/ownStatus";
import { useIsLocked } from "../contexts/LockScreenContext";
import { useIsMobile } from "../hooks/useIsMobile";
import { ComposerMenu, type ComposerAction } from "./composer/ComposerMenu";
import { SecretGuardDialog } from "./SecretGuardDialog";
import { findSecret, type SecretFinding } from "../lib/parse/secrets";
import { ExpressionPanel } from "./composer/ExpressionPanel";
import { CameraCapture, cameraByFileInput, useHasCamera } from "./composer/CameraCapture";
import { openAppSettings, useCameraRefusal } from "../desktop/androidCameraRefusal";
import { AppsGlyph, CameraGlyph, DocumentGlyph, EscrowGlyph, IdentityGlyph, MediaGlyph, PaymentGlyph, ServicesGlyph, SmileIcon, TranslateIcon } from "./composer/icons";
import type { ComposerServices } from "./composer/servicesRow";
import { useMentionPicker, type ComposerMentions } from "./composer/MentionPicker";
import { dhtTextBytes, type GroupMention } from "@ghostly/core";
import { LinkPreviewDraftCard } from "./composer/LinkPreviewDraft";
import { EditBar, ReplyBar } from "./chat/ReplyQuote";
import { useLinkPreviewDraft } from "../hooks/useLinkPreviewDraft";
import { useEngineValue } from "../lib/engineState";
import { AttachmentSheet } from "./composer/AttachmentSheet";
import { dragCarriesFiles, droppedFiles, pastedFiles, pasteIsPictureOnly, pasteKeepsFiles, pasteNamesFiles, pasteShowsNothing, PLATFORM_PASTE_FILES, platformDroppedFiles, platformPastedFiles, someNames, type PlatformFiles } from "../lib/pastedFiles";
import { keepEditWords, keptEditPicks, keptEditWords } from "../lib/keptEdits";
import { keepShareFor, onShareChange, peekShareFor, shareFiles, shareText, takeShareFor, type IncomingShare } from "../lib/incomingShare";
import { SEARCH_STATUS_SETTLE_MS } from "./ui/SearchStatus";
import { fitFieldHeight, useFieldFitsView } from "./composer/fieldHeight";
import { useKeptOnScreen } from "./composer/keptOnScreen";
import { useComposition } from "../hooks/useComposition";
import { draftLanguage } from "../lib/translateDraft";
import { useTranslatesWhatISend } from "../lib/chatTranslateSend";
import "./composer/composer.css";
import { touchOnly } from "../lib/touchOnly";
import { formatAmount } from "../lib/amount";
import { problemLine } from "../lib/problemText";
import { readingTime } from "../lib/readingTime";
import { TranslatePreview } from "./composer/TranslatePreview";
import { translationStale, useDraftTranslation, type ComposerTranslation, type DraftTranslationFailure } from "../hooks/useDraftTranslation";
import { draftDirection, languageName } from "../lib/documentLanguage";
import { carryMentions } from "../lib/translateDraft";
import { chosenIn, type ChosenMention } from "../lib/parse/mentions";
import { translateEnabled } from "../lib/translateFlag";
import { isConvertibleVideo, prepareVideo, type PreparedVideo } from "../lib/videoSend";
import { cancelConverting, claimFiles, converted, endConverting, endPreparing, releaseFiles, sayInChat, startConverting, startPreparing, useFilesOnTheirWay } from "../lib/filesOnTheirWay";

interface MessageInputProps {
  draftId?: string;
  /**
   * `mentions`: in a group, the places of the text that name members (see `mentions` below). `extra.preview`: in a
   * paired chat, the link preview shown in the composer when it was sent (`linkPreviews`). `extra.translated`: the
   * text is the draft translated into `to` from the preview; `original` is the draft as typed, kept on this device.
   */
  onSend: (text: string, mentions?: GroupMention[], extra?: { preview?: LinkPreview; translated?: SentTranslation }) => Promise<string | null>;
  disabled?: boolean;
  disabledPlaceholder?: string;
  maxLength?: number;
  maxBytes?: number;
  /**
   * What the DHT carries while the chat is not live, counted as its packet counts a text (`dhtTextBytes`, escaped): past
   * it the counter turns amber, and its title says what becomes of a text that long (`softTitle`; else that it waits
   * for a live connection).
   */
  softBytes?: number;
  softTitle?: string;
  /**
   * The most UTF-8 bytes a message may have (the engine's 16 KiB): the counter near the end counts bytes then, not
   * characters, and a longer text stays in the field with why. An accented letter takes two, most CJK three, an emoji four.
   */
  textBytes?: number;
  /** Present when the platform can send files; returns an error message or null. */
  fileUnavailable?: string;
  /**
   * Why paying is not possible in this chat now. The + row is greyed with it, unless the chat chooses its own ways of
   * paying (`payments.onSaveMethods`): then the row still opens, on the cards that say why, and on Accept.
   */
  paymentsUnavailable?: string;
  /** `paymentsUnavailable` is about the contact's side: the payment cards say "Not accepted" rather than "Off here". */
  paymentsUnavailableContact?: boolean;
  /** With `voice`, the file is a voice message recorded here (the mic replaces send while the text is empty). */
  onSendFile?: (file: File, voice?: VoiceMeta) => Promise<string | null>;
  /** Present when the platform has a wallet. */
  payments?: {
    reviewContext?: {wallet:import("../lib/platform").WalletPlatform;peer:string;linkId:string};
    balance: number;
    /** Who the chat is with, as the chat shows them. */
    contact?: string;
    /** `network`: the card's; a card of one network never pays the other's. */
    onSend: (amount: number, memo: string, network?: import("../lib/platform").WalletNetwork) => Promise<string | import("../lib/problemText").Problem | null>;
    onRequest: (amount: number, memo: string, method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark", rail?: import("./walletCardTypes").ChatRail, network?: import("../lib/platform").WalletNetwork) => Promise<string | import("../lib/problemText").Problem | null>;
    /** Why paying is not possible now (a request still is): shown on the Pay side. */
    sendUnavailable?: string;
    /** Saves which ways of paying this chat accepts, from the composer's Accept side. */
    onSaveMethods?: (accepts: import("../lib/chatPayments").ChatAccepts) => Promise<void>;
  };
  /** A composer of its own for payments instead of the chat's (a group chooses whom to pay first). */
  paymentComposer?: (close: () => void) => ReactNode;
  /** A paired chat: which of this profile's identities its contact sees, from the + menu. */
  /** `open`: the picker opens on this identity of mine (a share of mine tapped in the timeline); a new `at` opens it again. */
  identities?: { peerKey: string; contact: string; open?: { id: string; at: number } };
  /** A 1:1 chat's shared services, from the + menu: which of yours the contact can open, and theirs (`composerServices`). */
  services?: ComposerServices;
  /** A 1:1 chat's mini-apps (WISP 1200), from the + menu where Apps shows: one to open with this contact. */
  apps?: { onOpen: () => void; hint?: string };
  /** A 1:1 chat's or group's WISP 208 Taproot Escrow Contract creator, opened from the + menu. */
  escrow?: { onOpen: () => void; unavailable?: string };
  /** Who reads what is sent here, for the secret guard's Cashu question (a group's name); the contact otherwise. */
  recipient?: string;
  /** A group's members: "@" opens a picker of them, and a choice names the member by key. */
  mentions?: ComposerMentions;
  /** A link in the draft gets a preview made here, sent with the message (a paired chat, with the setting on). */
  linkPreviews?: boolean;
  /**
   * Typing (a paired chat): true on a keystroke that leaves text, false when the text is cleared or sent; with
   * `"recording"` while a voice note is recorded, false when it is paused, sent or thrown away.
   */
  onTyping?: (typing: boolean, kind?: TypingKind) => void;
  /**
   * The message being answered (WISP 400 § Replies), shown above the field with ✕; Escape cancels too. The page keeps
   * it and sends it with the text. A new `key` (another message) brings the focus to the field.
   */
  reply?: { key: string; name?: string; snippet: string; mine: boolean; member?: string; onCancel: () => void };
  /**
   * A message of mine being edited (WISP 400 § Edits): its text fills the field, the draft waits and comes back after.
   * Enter saves through `onSave`; ✕ or Escape leaves it. Either way `onClose` ends it. A new `key` edits another one.
   * `preview`: the message's link preview, which goes with the edit while its link stays and is not removed.
   */
  edit?: { key: string; text: string; snippet: string; preview?: LinkPreview; onSave: (text: string, extra?: { preview?: LinkPreview; mentions?: GroupMention[] }) => Promise<string | null>; onClose: () => void };
  /** ↑ in an empty field: edit my last message, as in Slack and Telegram. */
  onEditLast?: () => void;
  /**
   * False while the chat is kept loaded behind another page (a call under way, an app running in it): a paste made
   * with no field focused is then for the chat on screen, never for this one.
   */
  onScreen?: boolean;
  /**
   * The chat translates what I write on request (docs/AUTO-TRANSLATE.md § Outgoing translation): a Translate button
   * beside Send, and the translation shown above the field before it goes. Only in a build with translation.
   */
  translation?: ComposerTranslation;
}

/** A draft sent translated: the language it went in, and the draft as it was typed. */
export interface SentTranslation { to: string; original: string }

/** A message sent from the field, waiting for the one before it to go. */
/** `originalNamed`: with a translation, the mentions of the draft it was made from, which is what comes back if refused. */
interface Outgoing { words: string; named: GroupMention[]; preview?: LinkPreview; translated?: SentTranslation; originalNamed?: GroupMention[] }

const DEFAULT_MAX = 500;
const TOAST_DURATION = 5_000;
/** How often the line takes a video conversion's progress: the converter tells each sample. */
const PROGRESS_EVERY_MS = 250;
/** The pause in the typing after which the draft is written (and the secret guard reads it). */
const DRAFT_SAVE_PAUSE = 400;

/** What could not go: each message's words, with the members it named. */
type Failed = { words: string; named: GroupMention[] }[];
/**
 * The composers showing each draft, the last mounted taking back what a composer of that chat left behind could not
 * send: the chat opened again meanwhile, its field holds the draft and writes it over the stored one.
 */
const takers = new Map<string, ((failed: Failed) => void)[]>();

/** The same file on disk, picked again: a picker gives a new File each time. */

/**
 * The chat's composer, laid out as WhatsApp's: [+] [emoji/GIF] [message] in one rounded field, and the mic (send
 * once there is text) beside it. The + opens what else can go into the chat (a payment, an identity, shared services, a
 * document, photos, the camera); the smiley opens one panel with emoji and GIFs.
 */
export function MessageInput({
  draftId,
  onSend,
  disabled,
  disabledPlaceholder,
  maxLength = DEFAULT_MAX,
  maxBytes,
  softBytes,
  softTitle,
  textBytes,
  onSendFile,
  payments,
  paymentComposer,
  identities,
  services,
  apps,
  escrow,
  mentions,
  fileUnavailable,
  paymentsUnavailable,
  paymentsUnavailableContact,
  recipient,
  linkPreviews = false,
  onTyping,
  reply,
  edit,
  onEditLast,
  onScreen = true,
  translation,
}: MessageInputProps) {
  const { t, language } = useI18n();
  const phone = useIsMobile();
  const locked = useIsLocked();
  const [showPayment, setShowPayment] = useState(false);
  const [showIdentities, setShowIdentities] = useState(false);
  /** The picker closed because an identity was shared: the keys go back to the message, not to the +. */
  const sharedIdentity = useRef(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showPanel, setShowPanel] = useState(false);
  /** The panel was opened from the keyboard: it takes the focus, and Escape gives it back to its button. */
  const [panelByKey, setPanelByKey] = useState(false);
  const [showCamera, setShowCamera] = useState(false);
  const plusRef = useRef<HTMLButtonElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  /** What stands above the composer: its refusal card, a paste being read, a file being prepared. */
  const aboveRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const panelButtonRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(() => draftId ? getSessionDraft(draftId) : "");
  const textRef = useRef(text); textRef.current = text;
  const [toast, setToast] = useState<string | null>(null);
  /** What the card offers to do about what it says (a camera blocked: Android's settings). */
  const [toastAction, setToastAction] = useState<{ label: string; run: () => void } | null>(null);
  /**
   * `caption`: the guard asks about a pasted file's caption, not the draft; `translated`: about the translation shown;
   * `translate`: about the draft, before it is translated (what Send anyway does then); `files`: about a picked file's
   * name; `sheet`: about a name in the sheet, which sends with this caption.
   */
  const [secret, setSecret] = useState<{ finding: SecretFinding; caption?: string; translated?: boolean; translate?: () => void; files?: File[]; sheet?: string } | null>(null);
  /** The draft the guard was answered Send for before Translate: its translation does not ask again. */
  const guardedDraft = useRef<string | null>(null);
  /** Files pasted or dropped here, waiting on the sheet for Send. */
  const [attached, setAttached] = useState<File[] | null>(null);
  /** A paste the platform is reading: one at a time, and said on screen (the sheet opens only once every byte is here). */
  const [reading, setReading] = useState(false);
  const readingRef = useRef(false);
  /** Drops the platform is reading (another app's files, on Linux), said on screen as a paste is. */
  const [dropsReading, setDropsReading] = useState(0);
  /** A share from the "Share to…" picker waits for this chat's edit to end: said by the edit bar. */
  const [shareWaits, setShareWaits] = useState(false);
  /**
   * When a share last landed here (its text in the draft, its files on the sheet), the focus with it. As in the picker
   * it came from, Enter sends it only once it has settled: the press that picked the chat (a key held down, a double
   * tap) never sends what nobody saw yet. Timed by the steady clock: the device clock set back right after a share
   * does not hold Enter for the length of the step. None yet: nothing settles (a page can be younger than the pause).
   */
  const sharedAt = useRef(-Infinity);
  const shareSettling = () => performance.now() - sharedAt.current < SEARCH_STATUS_SETTLE_MS;
  const [dragging, setDragging] = useState<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastRef = useRef<HTMLDivElement>(null);
  const toastMs = useRef(TOAST_DURATION);
  /** The card is pointed at, or has the focus: its time waits. */
  const toastHeld = useRef({ pointer: false, focus: false });
  const caretRef = useRef<number | null>(null);
  /**
   * Each Enter is a message of its own: its words leave the field at once and wait here, and they go one at a time, in
   * the order they were sent. A double press finds the field empty and sends nothing more.
   */
  const outbox = useRef<Outgoing[]>([]);
  const sending = useRef(false);
  /** An edit being saved: Enter again meanwhile saves nothing more. */
  const saving = useRef(false);
  const readingDraft = useRef(false);
  const onSendRef = useRef(onSend); onSendRef.current = onSend;
  const draftIdRef = useRef(draftId); draftIdRef.current = draftId;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // The secret guard's seed words in the app's other languages (`seedLists.ts`), fetched as the composer opens.
  useEffect(() => { void import("../lib/parse/seedLists").catch(() => {}); }, []);
  const composition = useComposition();
  const [canRecord] = useState(canRecordVoice);
  /** A voice message being recorded: the mic stays (and its recording with it) even if an edit or a reply fills the field. */
  const [recording, setRecording] = useState(false);
  const sharedIdentities = useSharedIdentityCount(identities?.peerKey);
  const hasCamera = useHasCamera();
  // The members picked in the draft and in an edit are each kept apart: an edit opened over the draft replaces the
  // field's words, which took the draft's picks with them. While the draft is set aside (`draftAside`, below), its
  // picker reads the words set aside, so they come back named as the edit ends (Escape, Cancel, a save, taken away).
  // The draft's picks are the ones stored with the draft, and taken back from it when the chat opens again.
  const draftAside = useRef<string | null>(null);
  const draftPicker = useMentionPicker({ mentions, text: draftAside.current ?? text, setText, textareaRef, caretRef, kept: () => draftId ? getSessionDraftMentions(draftId) : [] });
  const editPicker = useMentionPicker({ mentions, text, setText, textareaRef, caretRef });
  const editPickerRef = useRef(editPicker); editPickerRef.current = editPicker;
  const editPicks = editPicker.picked;
  const picker = edit ? editPicker : draftPicker;
  const pickerRef = useRef(picker); pickerRef.current = picker;
  const pickedNow = draftPicker.chosen;
  // Translate what I send, this chat's choice on this device (the Translation sheet).
  const translatesSend = useTranslatesWhatISend(draftId);
  // Hide my IP from contacts: reading a link's page tells its site this device's address, and a pasted link may be a
  // contact's server. With it on no preview is made; the link goes as text (a picture link someone sent is not read either).
  // Until the engine's first state it counts as on: a kept draft's link would otherwise be read before the engine says.
  const relayOnly = useEngineValue((state) => !state || state.settings.relayOnly === true);
  const linkPreview = useLinkPreviewDraft(text, linkPreviews && !disabled && !relayOnly, edit?.preview);

  // Ready to type when the chat opens, where that costs nothing: on a touch screen the keyboard would come up over
  // the chat before the person asked for it, so there the field waits for a tap (apps/ui/src/lib/touchOnly.ts).
  useEffect(() => {
    if (!touchOnly()) textareaRef.current?.focus();
  }, []);

  // Disabled for a moment under the caret (a 1:1 chat's send under way): the browser takes the focus from a disabled
  // field and never gives it back, so the next message went nowhere. It comes back unless something else took it.
  const focusedWhenDisabled = useRef(false);
  useLayoutEffect(() => {
    const input = textareaRef.current;
    if (disabled) { focusedWhenDisabled.current = !!input && document.activeElement === input; return; }
    if (!focusedWhenDisabled.current) return;
    focusedWhenDisabled.current = false;
    const active = document.activeElement;
    if (input && (!active || active === document.body || active === input)) input.focus({ preventScroll: true });
  }, [disabled]);

  // A conversion's Cancel goes with it, also in a chat opened again meanwhile, and its focus would drop to the page. The
  // ref's cleanup runs while the button is still there. On a touch screen the field would bring up the keyboard: the +.
  const cancelHadFocus = useRef(false);
  const cancelRef = useCallback((button: HTMLButtonElement) => () => { cancelHadFocus.current = document.activeElement === button; }, []);
  useLayoutEffect(() => {
    if (!cancelHadFocus.current) return;
    cancelHadFocus.current = false;
    const active = document.activeElement;
    if (!locked && (!active || active === document.body)) (touchOnly() ? plusRef : textareaRef).current?.focus({ preventScroll: true });
  });

  // Send pressed from the keyboard (a click never takes the focus from the field): the field empties, so the mic takes
  // Send's place, or Send is disabled where nothing records, and the focus fell to the page. It goes back to the field;
  // one disabled for the send gets it once it is enabled again. On a touch screen the field would bring up the
  // keyboard: the +. A send refused with its words kept leaves Send as it was, with the focus.
  const sendButtonRef = useRef<HTMLButtonElement | null>(null);
  const sendHadFocus = useRef(false);
  const sendRef = useCallback((button: HTMLButtonElement) => {
    sendButtonRef.current = button;
    return () => { sendHadFocus.current = document.activeElement === button; sendButtonRef.current = null; };
  }, []);
  useLayoutEffect(() => {
    const gone = sendHadFocus.current;
    sendHadFocus.current = false;
    const active = document.activeElement, send = sendButtonRef.current;
    const lost = gone ? !active || active === document.body || !active.isConnected : !!send && active === send && send.disabled;
    if (!lost || locked) return;
    const input = textareaRef.current;
    if (touchOnly()) plusRef.current?.focus({ preventScroll: true });
    else if (input?.disabled) focusedWhenDisabled.current = true;
    else input?.focus({ preventScroll: true });
  });

  // Answering a message: the words go in the field at once, as in WhatsApp.
  const replyKey = reply?.key;
  useEffect(() => {
    if (replyKey) textareaRef.current?.focus({ preventScroll: true });
  }, [replyKey]);

  // Editing: the message's words in the field, the caret at their end; the draft is kept aside until the edit ends.
  // An edit open as this composer went (the chat left for the Share to… picker) comes back with the words typed into it
  // and the members picked in them (lib/keptEdits.ts); the draft set aside is the one in storage, the field's as the
  // composer opens.
  const editKey = edit?.key, editText = edit?.text;
  /** The words an edit opened with, until the field shows them: before that, the field still holds the draft. */
  const editOpening = useRef<string | null>(null);
  useEffect(() => {
    if (!editKey || editText === undefined) return;
    if (draftAside.current === null) draftAside.current = textareaRef.current?.value ?? "";
    const words = (draftId && keptEditWords(draftId, editKey)) ?? editText;
    editOpening.current = words;
    caretRef.current = words.length;
    // Placed in these words: another message's edit opened over this one names none of its members.
    editPickerRef.current.restore(words, draftId ? keptEditPicks(draftId, editKey) : []);
    setText(words);
    textareaRef.current?.focus({ preventScroll: true });
  }, [draftId, editKey, editText]);
  useEffect(() => {
    if (!draftId || !editKey || draftAside.current === null) return;
    if (editOpening.current !== null) {
      if (text !== editOpening.current) return;
      editOpening.current = null;
    }
    keepEditWords(draftId, editKey, text, editPicks);
  }, [draftId, editKey, text, editPicks]);
  /** `typed`: what the person wrote while the edit was being saved, which is not the edit: it joins the draft set aside. */
  const endEdit = (typed = "") => {
    const aside = draftAside.current ?? "";
    const draft = aside && typed ? `${aside}${/\s$/.test(aside) ? "" : " "}${typed}` : aside || typed;
    draftAside.current = null;
    editOpening.current = null;
    if (draftId) keepEditWords(draftId, null);
    editPicker.reset();
    setText(draft);
    edit?.onClose();
  };
  // The edit taken away (its message deleted meanwhile): it ends as Cancel ends it, the draft set aside back in the field.
  useEffect(() => {
    if (editKey || draftAside.current === null) return;
    const draft = draftAside.current;
    draftAside.current = null;
    editOpening.current = null;
    if (draftId) keepEditWords(draftId, null);
    editPickerRef.current.reset();
    setText(draft);
  }, [draftId, editKey]);

  const editing = !!edit;
  // The draft is written after a pause in the typing (the guard reads all of it: per key, a long draft cost a frame on a
  // slow phone), and at once as the page goes or is hidden, or the chat closes. Sent or cleared meanwhile (its chat
  // deleted, its group left), it is not written back (storage.ts setSessionDraftLater).
  useEffect(() => {
    // A draft holding a seed or a key is not written to storage; ecash is, since the draft may be its only copy.
    // Not while editing: the draft is the one kept aside.
    if (!draftId) return;
    if (!editing) setSessionDraftLater(draftId, () => { const found = findSecret(text); setSessionDraft(draftId, found && found.kind !== "cashu" ? "" : text, pickedNow()); });
    const pause = setTimeout(() => flushSessionDraft(draftId), DRAFT_SAVE_PAUSE);
    return () => clearTimeout(pause);
  }, [draftId,text,editing,pickedNow]);
  useEffect(() => {
    if (!draftId) return;
    const flush = () => flushSessionDraft(draftId);
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("pagehide", flush); document.removeEventListener("visibilitychange", hidden); flush(); };
  }, [draftId]);
  useEffect(() => {
    // Text put in by the app (an emoji, an edit, a share): the field fits it. A keystroke was fitted already.
    // Emptied by the app (an edit ended, saved or not) after it grew: back to one line.
    const input=textareaRef.current;
    if(input && (text || input.style.height)) fitFieldHeight(input);
  }, [draftId,text,editing]);

  // An emoji goes in where the caret was; the caret stays after it.
  useLayoutEffect(() => {
    const input = textareaRef.current, at = caretRef.current;
    if (input && at !== null) { caretRef.current = null; input.setSelectionRange(at, at); }
  }, [text]);

  /**
   * The card goes; the focus on its × goes to the message field (in the attachment sheet, to the sheet), not to the
   * page. On a touch screen the field would bring the keyboard up: there it stays where it falls.
   */
  const hideToast = useCallback(() => {
    // First: the card's blur would start its time again.
    const card = toastRef.current, at = document.activeElement;
    if (card && at && card.contains(at) && !touchOnly()) (card.closest<HTMLElement>("[role='dialog']") ?? textareaRef.current)?.focus({ preventScroll: true });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    toastHeld.current = { pointer: false, focus: false };
    setToast(null);
    setToastAction(null);
  }, []);

  // The composer goes (the chat closed): its card's wait goes with it, never to run on a page that is gone.
  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
  }, []);

  /** The card's time runs again, in full, unless it is pointed at or has the focus: it stays until it has been read. */
  const runToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    if (toastHeld.current.pointer || toastHeld.current.focus) return;
    toastTimerRef.current = setTimeout(hideToast, toastMs.current);
  }, [hideToast]);

  const showToast = useCallback((msg: string, action?: { label: string; run: () => void }) => {
    setToast(msg);
    setToastAction(action ?? null);
    // Long enough to read in the app's language: a line in Japanese or Chinese takes twice the 5 s and more.
    toastMs.current = readingTime(msg, language, TOAST_DURATION);
    runToast();
  }, [language, runToast]);

  /**
   * Files on their way, until the chat has them: said on screen (a group's large file is copied and hashed for seconds
   * before anything shows), and one picked again meanwhile is not sent twice (a group keeps both for good). A video is
   * converted to H.264 MP4 before it goes (`prepareVideo`): how far each is, and each one's Cancel (a second video chosen
   * while the first converts has its own, so Cancel stops the one the line names). Kept per chat, as its draft is:
   * they go on after the chat is left, and are on its line again when it is opened (lib/filesOnTheirWay.ts).
   */
  const ownFilesId = useId();
  const filesId = draftId ?? ownFilesId;
  const { preparing, converting } = useFilesOnTheirWay(filesId, showToast);
  // The phone's Camera refused by Android, which the file input takes as a cancel: said, with its settings once Android no longer asks.
  const askCamera = useCameraRefusal((blocked) => blocked
    ? showToast(t("composer.cameraBlocked"), { label: t("settings.noticesOpenSettings"), run: () => void openAppSettings() })
    : showToast(t("composer.cameraRefused")));

  // The draft translated on Translate, shown above the field until something is sent.
  const drafting = useDraftTranslation({ config: translation, appLanguage: language, onFailure: (reason: DraftTranslationFailure, pair: string) => {
    const [from = "", to = ""] = pair.split("-");
    showToast(reason === "no-model" ? t("composer.translate.noModel", { from: languageName(from, language), to: languageName(to, language) })
      : reason === "not-installed" ? t("composer.translate.notInstalled") : t("composer.translate.failed"));
  } });
  // An edit has no translation: the one shown waits for nothing.
  const previewOpen = !!drafting.state && !edit;
  const closeTranslation = drafting.close;
  // The draft emptied (by hand, or given to an edit): nothing left to translate.
  useEffect(() => { if (!text.trim() || editKey) closeTranslation(); }, [text, editKey, closeTranslation]);
  // The chat's translation turned off, or its language changed, while a preview was open: that preview is closed, so
  // Enter sends the draft again rather than wait on a translation nothing can make.
  // A group's list is ordered by use and recomputed as messages arrive, so it is compared as a set, and an open preview
  // stays while the language it shows is still offered: a reorder or a new language must not drop a picked translation.
  const offered = translation ? (translation.language ? [translation.language] : [...(translation.languages ?? [])].sort()).join(",") : null;
  const shownTo = drafting.state && drafting.state.step !== "choose" ? drafting.state.to : null;
  useEffect(() => {
    if (offered === null || (shownTo !== null && !offered.split(",").includes(shownTo))) closeTranslation();
  }, [offered, shownTo, closeTranslation]);

  /**
   * What could not go comes back to the field, before what is typed there now: the failed words, then those that waited
   * behind them. Nothing is dropped. With the chat left meanwhile, the composer it was opened again in gets them, or
   * else its draft, unless they hold a seed or a key (ecash stays): no draft holding one is written to storage. With an
   * edit open, the field holds the edit: they go to the draft set aside (and to storage, as the chat may be left before
   * the edit ends). The members each named come back with them, in their places, and so do those picked in what is
   * there now.
   */
  const giveBack = (failed: Failed) => {
    const back = (now: string, kept: ChosenMention[]) => {
      const parts = [...failed, { words: now, named: [] }].filter((part) => part.words.trim());
      const picks: ChosenMention[] = [];
      let at = 0;
      for (const part of parts) {
        picks.push(...chosenIn(part.words, part.named).map((pick) => ({ ...pick, at: pick.at! + at })));
        at += part.words.length + 1;
      }
      // What is there now was not sent: its picks are kept as they are, moved along by the words put before it.
      const before = at - now.length - 1;
      if (now.trim()) picks.push(...kept.map((pick) => pick.at === undefined ? pick : { ...pick, at: pick.at + before }));
      return { text: parts.map((part) => part.words).join("\n"), picks };
    };
    const aside = draftAside.current;
    if (mounted.current && aside !== null) {
      const { text: draft, picks } = back(aside, draftPicker.chosen());
      draftAside.current = draft;
      draftPicker.restore(draft, picks);
      const id = draftIdRef.current;
      if (id) setSessionDraftLater(id, () => { const found = findSecret(draft); setSessionDraft(id, found && found.kind !== "cashu" ? "" : draft, picks); });
      return;
    }
    if (mounted.current) {
      const { text: words, picks } = back(textRef.current, pickerRef.current.chosen());
      pickerRef.current.restore(words, picks);
      setText(words);
      return;
    }
    const id = draftIdRef.current;
    if (!id) return;
    const taker = takers.get(id)?.slice(-1)[0];
    if (taker) { taker(failed); return; }
    const { text: words, picks } = back(getSessionDraft(id), getSessionDraftMentions(id));
    const found = findSecret(words);
    setSessionDraft(id, found && found.kind !== "cashu" ? "" : words, picks);
  };
  const giveBackRef = useRef(giveBack); giveBackRef.current = giveBack;
  useEffect(() => {
    if (!draftId) return;
    const take = (failed: Failed) => giveBackRef.current(failed);
    takers.set(draftId, [...takers.get(draftId) ?? [], take]);
    return () => {
      const rest = (takers.get(draftId) ?? []).filter((other) => other !== take);
      if (rest.length) takers.set(draftId, rest); else takers.delete(draftId);
    };
  }, [draftId]);

  /**
   * The messages waiting, one after the other. It goes on after the chat is left (the component is keyed by chat), so
   * what was sent is not lost; `onSend` is the latest one given, since this loop outlives the render that started it.
   * The first that fails stops the rest: they come back to the field with it, in order, rather than go out of order.
   */
  const drain = async () => {
    if (sending.current) return;
    sending.current = true;
    try {
      for (let next = outbox.current[0]; next; next = outbox.current[0]) {
        let err: string | null;
        try {
          const send = onSendRef.current;
          err = await (next.translated ? send(next.words, next.named.length ? next.named : undefined, { ...(next.preview && { preview: next.preview }), translated: next.translated })
            : next.named.length ? send(next.words, next.named) : next.preview ? send(next.words, undefined, { preview: next.preview }) : send(next.words));
        } catch (e) {
          err = problemLine(e, t);
        }
        if (err) {
          // A translation comes back as the draft it was made from: sent from the field again, it would go as plain text.
          const failed = outbox.current.splice(0).map((o) => o.translated ? { words: o.translated.original, named: o.originalNamed ?? [] } : { words: o.words, named: o.named });
          // Its card too: on the composer showing the chat now, or on the next one.
          if (mounted.current) showToast(err); else if (draftIdRef.current) sayInChat(draftIdRef.current, err);
          giveBack(failed);
          return;
        }
        outbox.current.shift();
      }
    } finally {
      sending.current = false;
    }
  };

  /** `confirmed` once the secret guard was answered Send; until then text that looks like a secret asks first. */
  const handleSubmit = async (confirmed = false) => {
    if (!text.trim() || disabled) return;
    const bytes = new TextEncoder().encode(text.trim()).length;
    if (maxBytes && bytes > maxBytes) { showToast(t("composer.dhtTooLong", { bytes, max: maxBytes })); return; }
    if (textBytes && bytes > textBytes) { showToast(t("composer.tooLongBytes", { bytes: formatAmount(bytes, t.language), max: formatAmount(textBytes, t.language) })); return; }
    const found = confirmed ? null : findSecret(text);
    if (found) { setSecret({ finding: found }); return; }
    if (edit) {
      if (saving.current) return;
      saving.current = true;
      try {
        // In a group, members named with @ while editing go with it; those the message named already stay by themselves.
        const named = picker.compose(text);
        const extra = { ...(linkPreview.preview && { preview: linkPreview.preview }), ...(named.length && { mentions: named }) };
        const err = await edit.onSave(text, Object.keys(extra).length ? extra : undefined);
        // The field stays open while the save is on its way (a second or so while the extension's peer starts again):
        // what was typed on after the saved words, or in their place, is kept rather than wiped.
        const now = textRef.current;
        const typed = now === text ? "" : (now.startsWith(text) ? now.slice(text.length) : now).trim();
        // The edit's picks go with it (endEdit); the draft's, set aside, come back with its words.
        if (err) showToast(err); else { linkPreview.reset(); endEdit(typed); }
      } finally {
        saving.current = false;
      }
      return;
    }
    if (sendsTranslated && !previewOpen) {
      // A second press while the draft's language is read does nothing: the first decides.
      if (readingDraft.current) return;
      readingDraft.current = true;
      try { if (await sendTranslatedNow()) return; } finally { readingDraft.current = false; }
      // Changed meanwhile: it stays a draft, rather than send what was not seen.
      if (textRef.current !== text) return;
    }
    // The words leave the field now, with what goes with them (the members named, the preview), and wait their turn.
    await queue({ words: text, named: picker.compose(text), preview: linkPreview.preview ?? undefined });
  };

  /** The draft leaves the field for the outbox, and the translation shown with it. */
  const queue = async (outgoing: Outgoing) => {
    outbox.current.push(outgoing);
    drafting.close();
    picker.reset();
    linkPreview.reset();
    // Empty at once: a refusal that answers before the field renders again gives back the words, not them twice.
    setText("");
    textRef.current = "";
    onTyping?.(false);
    if (draftId) setSessionDraft(draftId, "");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    await drain();
  };

  /**
   * The translation shown goes in place of the draft, through the same checks; its mentions are the draft's, found
   * again in it. `confirmed` once the secret guard was answered Send.
   */
  const sendTranslation = async (confirmed = false) => {
    const shown = drafting.state;
    if (shown?.step !== "shown" || disabled || edit) return;
    const words = shown.text.trim();
    if (!words) return;
    const bytes = new TextEncoder().encode(words).length;
    if (maxBytes && bytes > maxBytes) { showToast(t("composer.dhtTooLong", { bytes, max: maxBytes })); return; }
    if (textBytes && bytes > textBytes) { showToast(t("composer.tooLongBytes", { bytes: formatAmount(bytes, t.language), max: formatAmount(textBytes, t.language) })); return; }
    const found = confirmed || guardedDraft.current === shown.source ? null : findSecret(words);
    if (found) { setSecret({ finding: found, translated: true }); return; }
    const named = carryMentions(text, picker.compose(text), words);
    // Already in that language: it goes as typed, with nothing to keep beside it. A draft holding a seed or a key is
    // not kept either, as it is not kept as a draft: only ecash is.
    await queue({ words, named, preview: linkPreview.preview ?? undefined, ...(!shown.same && keepsOriginal(shown.source) && {
      translated: { to: shown.to, original: shown.source }, originalNamed: carryMentions(text, picker.compose(text), shown.source) }) });
  };

  /** Whether a draft sent translated keeps its original: not one holding a seed or a key (ecash is kept, as drafts keep it). */
  const keepsOriginal = (source: string) => { const found = findSecret(source); return !found || found.kind === "cashu"; };

  /**
   * The secret guard on the draft as typed, before any of it is translated: Cancel leaves it untranslated, Send anyway
   * translates it (and the translation does not ask again).
   */
  const guardThen = (translate: () => void) => {
    const draft = text.trim();
    const found = guardedDraft.current === draft ? null : findSecret(draft);
    if (found) { setSecret({ finding: found, translate: () => { guardedDraft.current = draft; translate(); } }); return; }
    translate();
  };

  /**
   * Translate what I send: the draft goes translated, with no preview, when the chat has a single language and the
   * detector is sure of the draft's. Unsure of either, the preview opens instead (asking which language in a group
   * with several). False when the draft goes as typed: no words, or already in the chat's language.
   */
  const sendTranslatedNow = async (): Promise<boolean> => {
    const to = translation?.language ?? null;
    const source = text.trim(), named = picker.compose(text);
    const from = translation?.detect ? await draftLanguage(source, translation.detect, named) : null;
    if (from === undefined || from === to) return false;
    if (textRef.current !== text) return true;
    // Send already passed the guard on the draft: its translation does not ask again.
    guardedDraft.current = source;
    if (!to || from === null) { drafting.start(text, named); return true; }
    void drafting.translateInto(to, text, named, (words) => {
      // Changed while it was translated: the preview shows it, stale, rather than send what was not seen.
      if (textRef.current.trim() !== source) return false;
      const bytes = new TextEncoder().encode(words.trim()).length;
      if ((maxBytes && bytes > maxBytes) || (textBytes && bytes > textBytes)) return false;
      void queue({ words: words.trim(), named: carryMentions(source, named, words.trim()), preview: linkPreview.preview ?? undefined,
        ...(keepsOriginal(source) && { translated: { to, original: source }, originalNamed: named }) });
      return true;
    });
    return true;
  };

  const translateAgain = () => {
    const state = drafting.state;
    if (state && state.step !== "choose") guardThen(() => void drafting.translateInto(state.to, text, picker.compose(text)));
  };
  /**
   * Enter (or Send) with the preview open: the translation shown goes; a stale one is translated again first, and
   * nothing goes while it is made. Still asking which language, nothing is translated: the draft goes as typed.
   */
  const submitTranslated = () => {
    const state = drafting.state;
    if (state?.step === "choose") { void handleSubmit(); return; }
    if (state?.step !== "shown") return;
    if (translationStale(state, text)) translateAgain(); else void sendTranslation();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Keys an input method is using (Enter confirming a candidate, the arrows, Escape) are its own, not the composer's.
    if (composition.composing(e)) return;
    if (picker.onKeyDown(e)) return;
    // Whatever the composer has open over it closes first; then Escape lets go of the message being answered.
    const nothingOpen = !showPanel && !showMenu && !showPayment && !showIdentities;
    if (e.key === "Escape" && edit && nothingOpen) { e.preventDefault(); e.stopPropagation(); endEdit(); return; }
    if (e.key === "Escape" && previewOpen && nothingOpen) { e.preventDefault(); e.stopPropagation(); drafting.close(); return; }
    if (e.key === "Escape" && reply && nothingOpen) { e.preventDefault(); e.stopPropagation(); reply.onCancel(); return; }
    if (e.key === "ArrowUp" && onEditLast && !edit && !text && nothingOpen && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      onEditLast();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      // A key held down sends once, not again with each repeat; a share just in waits to be seen.
      if (e.repeat || shareSettling()) return;
      if (previewOpen) submitTranslated(); else handleSubmit();
    }
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    // A draft over the cap (a share, words given back after a failed send) takes every edit that shortens it.
    if (value.length <= Math.max(maxLength, 16_384, text.length)) {
      setText(value);
      // Editing a sent message is not writing a new one.
      if (!edit) onTyping?.(value.trim() !== "");
      picker.onCaret();
    } else if (value.length - text.length > 1) {
      showToast(
        maxLength > DEFAULT_MAX
          ? t("composer.tooLong", { count: formatAmount(value.length, t.language), max: formatAmount(maxLength, t.language) })
          : t("composer.tooLongDht"),
      );
    }
    if (textareaRef.current) fitFieldHeight(textareaRef.current);
  };

  /** Words into the draft at the caret; false where the draft cannot take them. */
  const insertText = (words: string): boolean => {
    const input = textareaRef.current, draft = textRef.current;
    const start = input?.selectionStart ?? draft.length, end = input?.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + words + draft.slice(end);
    if (next.length > Math.max(maxLength, 16_384)) return false;
    caretRef.current = start + words.length;
    setText(next);
    // As a typed key: editing a sent message is not writing a new one.
    if (!edit) onTyping?.(true);
    return true;
  };
  const insertRef = useRef(insertText); insertRef.current = insertText;

  const handleEmojiSelect = (emoji: string) => {
    if (!insertText(emoji)) return;
    // On a phone the keyboard would cover the panel: the field takes the focus only on a wide screen.
    if (!phone) textareaRef.current?.focus({ preventScroll: true });
  };

  const handleGifSelect = async (url: string) => {
    const err = await onSend(url);
    if (err) showToast(err);
    setShowPanel(false);
    if (!phone) textareaRef.current?.focus();
    else if (panelByKey) panelButtonRef.current?.focus();
  };

  // A share of mine tapped in the chat's timeline: the picker, on that card.
  const openOn = identities?.open;
  useEffect(() => {
    if (!openOn) return;
    setShowMenu(false);
    setShowIdentities(true);
  }, [openOn]);

  // After the picker's own cleanup (which gives the + the focus): on a phone the + keeps it, no keyboard popping up.
  useEffect(() => {
    if (showIdentities || !sharedIdentity.current) return;
    sharedIdentity.current = false;
    if (!phone) textareaRef.current?.focus({ preventScroll: true });
  }, [showIdentities, phone]);

  /**
   * The payment sheet closed (its Close, Escape, a click outside): the focus in it goes to the message field, as a sent
   * payment's does, not to the page. On a touch screen the field would bring the keyboard up: there it goes to the +.
   * A group's list of whom to pay is a sheet of its own.
   */
  const closePayment = () => {
    const at = document.activeElement;
    setShowPayment(false);
    if (at?.closest('.composer-sheet, [data-testid="group-pay-recipients"]')) (touchOnly() ? plusRef : textareaRef).current?.focus({ preventScroll: true });
  };

  /** Whatever the composer has open over it. */
  const closeAll = () => {
    setShowMenu(false);
    setShowPanel(false);
    setShowPayment(false);
    setShowIdentities(false);
  };

  /** One after the other, as + → Document sends them; the first that cannot go stops the rest. False then. */
  const sendChosen = async (chosen: File[]): Promise<boolean> => {
    if (!onSendFile || disabled || fileUnavailable) return false;
    // The same file picked again (another File, the same name, size and date) while the first is still on its way,
    // also from before the chat was left and opened again.
    const id = filesId;
    const fresh = claimFiles(id, chosen);
    try {
      for (const file of fresh) {
        startPreparing(id, file);
        const done = () => { releaseFiles(id, [file]); endPreparing(id, file); };
        // A video the receiver may not play goes as H.264 MP4; Cancel while it converts sends neither it nor the rest.
        let prepared: PreparedVideo = { file };
        if (isConvertibleVideo(file)) {
          const stopper = new AbortController();
          startConverting(id, file, stopper);
          // The line takes the latest progress at most every PROGRESS_EVERY_MS, not each sample: timed by the steady
          // clock, so the device clock set back meanwhile does not hold it for the length of the step.
          let latest = 0;
          let shownAt = -Infinity;
          let pending: ReturnType<typeof setTimeout> | undefined;
          const show = () => {
            pending = undefined;
            shownAt = performance.now();
            if (!stopper.signal.aborted) converted(id, file, latest);
          };
          const onProgress = (progress: number) => {
            latest = progress;
            if (pending !== undefined) return;
            const wait = shownAt + PROGRESS_EVERY_MS - performance.now();
            if (wait <= 0) show();
            else pending = setTimeout(show, wait);
          };
          try {
            prepared = await prepareVideo(file, { signal: stopper.signal, onProgress });
          } catch {
            done();
            return false;
          } finally {
            clearTimeout(pending);
            endConverting(id, file);
          }
        }
        const err = await onSendFile(prepared.file).finally(done);
        // Said in the chat, or there when it is opened again: the chat may have been left meanwhile.
        if (err) { sayInChat(id, err); return false; }
        if (prepared.asIs) sayInChat(id, t("composer.videoSentAsIs", { name: isolate(file.name) }));
      }
      return true;
    } finally {
      // The first that cannot go stops the rest: they can be picked again.
      releaseFiles(id, fresh);
    }
  };

  /**
   * A file's name reaches the contact as a message's text does: the first that looks like a secret, read as it goes
   * (`sanitizeFileName`: a key split by a `:` the name loses is whole), as the CLI's `file send` reads it.
   */
  const secretName = (files: File[]) => files.reduce<SecretFinding | null>((found, file) => found ?? findSecret(sanitizeFileName(file.name)), null);

  const sendFiles = (files: FileList | null, input: HTMLInputElement) => {
    const chosen = [...(files ?? [])];
    input.value = "";
    const found = secretName(chosen);
    if (found) { setSecret({ finding: found, files: chosen }); return; }
    void sendChosen(chosen);
  };

  /**
   * Files pasted or dropped: to the sheet, or the reason they cannot go. False where files have no place here. `left`:
   * the paste's or drop's files the platform left out, said beside the sheet.
   */
  const offerFiles = (files: File[], left?: Omit<PlatformFiles, "files">): boolean => {
    // An edit is text only: files wait until it ends.
    if (disabled || !files.length || edit) return false;
    // Where files cannot go, the reason is said: also in a group, which has no way to send one at all (no
    // `onSendFile`). A file pasted or dropped there did nothing and said nothing.
    if (fileUnavailable) { showToast(fileUnavailable); return true; }
    if (!onSendFile) return false;
    closeAll();
    setAttached((was) => [...(was ?? []), ...files]);
    const leftOut = left && [
      left.pastLimit.length ? t("errors.files.pastLimit", { count: String(PLATFORM_PASTE_FILES), names: someNames(left.pastLimit, t) }) : "",
      left.leftOut.length ? t("errors.files.leftOut", { names: someNames(left.leftOut, t) }) : "",
    ].filter(Boolean).join(" ");
    if (leftOut) showToast(leftOut);
    return true;
  };
  const offerRef = useRef(offerFiles); offerRef.current = offerFiles;
  /**
   * A share's files to the sheet: the Android app's are read into the page only now; a read that fails says so, as a
   * paste's. Read to its end where files cannot go any more (an edit began meanwhile), they wait for this chat again.
   */
  const offerShared = (share: IncomingShare) => {
    shareFiles(share).then((files) => {
      if (files.length && offerRef.current(files)) sharedAt.current = performance.now();
      else if (files.length && draftId) { keepShareFor(draftId, { title: "", text: "", url: "", files }); setShareWaits(true); }
    }, (error: unknown) => showToast(problemLine(error, t)));
  };
  const offerSharedRef = useRef(offerShared); offerSharedRef.current = offerShared;
  /**
   * A drop's files the platform read (another app's, on Linux), as a paste's are: what could not be read is said, and so
   * is a read that ends where files cannot go any more (an edit began meanwhile).
   */
  const offerHeld = (held: Promise<PlatformFiles>) => {
    // Up to 256 MB read in steps: the line says so until the sheet, or the reason there is none, takes its place.
    setDropsReading((was) => was + 1);
    const ended = () => setDropsReading((was) => was - 1);
    held.then(({ files, ...left }) => {
      ended();
      if (!files.length) showToast(t("errors.files.dropUnreadable"));
      else if (!offerRef.current(files, left)) showToast(t("errors.files.dropLate"));
    },
      (error: unknown) => { ended(); showToast(problemLine(error, t)); });
  };
  const offerHeldRef = useRef(offerHeld); offerHeldRef.current = offerHeld;

  /**
   * A paste's files to the sheet. True when the paste was taken; false leaves it to the field: no files, or a rich
   * copy, is text as it always was. A paste that showed nothing at all asks the platform (a webview may keep copied
   * files or a picture from the page), and so does a browser's copied picture: its address, if it came with one, goes
   * into the draft when the platform finds no picture (`intoDraft`: the paste was aimed at the draft's field).
   */
  const takePaste = (data: DataTransfer | null, intoDraft = false): boolean => {
    if (locked || edit) return false;
    const files = pastedFiles(data);
    if (files) return offerFiles(files);
    if (!onSendFile || disabled) return false;
    const plain = data?.getData("text/plain") ?? "";
    const picture = pasteIsPictureOnly(data) && (intoDraft || !plain);
    if (!picture && !pasteShowsNothing(data)) return false;
    // Ctrl+V again while the first is read would read the same clipboard beside it: every file twice on the sheet.
    if (readingRef.current) return true;
    const read = platformPastedFiles();
    if (!read) return keptFiles(data);
    readingRef.current = true;
    setReading(true);
    // With what it brought, in one go: the line gives way to the sheet, or to the reason there is none.
    const ended = () => { readingRef.current = false; setReading(false); };
    // Copied files the platform could not read either are said, not dropped in silence; an empty clipboard stays quiet.
    const named = pasteNamesFiles(data);
    read.then(({ files: found, ...left }) => {
      ended();
      // Read to its end where files cannot go any more (an edit began meanwhile): said, as a paste never read is.
      if (found.length) { if (!offerRef.current(found, left)) showToast(t("errors.files.pasteLate")); }
      else if (picture && plain) { if (!insertRef.current(plain)) showToast(t("errors.files.pasteUnreadable")); }
      else if (named || picture) showToast(t("errors.files.pasteUnreadable"));
    }, (error: unknown) => { ended(); showToast(problemLine(error, t)); });
    return true;
  };
  /**
   * A paste that says it carries files and hands the page none, where nothing else can read them (the web app): iOS
   * Safari's paste of a PDF copied in Files. Said, with the file picker one tap away (not beside the sheet, whose files
   * the picker would not join); anything else is left to the field.
   */
  const keptFiles = (data: DataTransfer | null): boolean => {
    if (!pasteKeepsFiles(data)) return false;
    if (fileUnavailable) showToast(fileUnavailable);
    else showToast(t("errors.files.pasteKept"), attached ? undefined : { label: t("composer.chooseFiles"), run: () => fileInputRef.current?.click() });
    return true;
  };
  const takeRef = useRef(takePaste); takeRef.current = takePaste;

  const handlePaste = (e: ClipboardEvent) => {
    if (takePaste(e.clipboardData, true)) e.preventDefault();
  };

  /** A caption goes as a message of its own after the files, through the same checks as the draft. */
  const sendCaption = async (caption: string, confirmed = false) => {
    if (!caption) return;
    const bytes = new TextEncoder().encode(caption).length;
    if (maxBytes && bytes > maxBytes) { showToast(t("composer.captionTooLong", { bytes, max: maxBytes })); return; }
    const found = confirmed ? null : findSecret(caption);
    if (found) { setSecret({ finding: found, caption }); return; }
    const err = await onSend(caption);
    if (err) showToast(err);
  };

  const sendAttached = async (caption: string, confirmed = false) => {
    const files = attached ?? [];
    // Asked with the sheet still open: Cancel keeps its files and caption.
    const found = confirmed ? null : secretName(files);
    if (found) { setSecret({ finding: found, sheet: caption }); return; }
    setAttached(null);
    if (await sendChosen(files)) await sendCaption(caption);
  };

  // Behind the lock screen nothing is pasted or dropped in (the composer stays mounted under it).
  const canAttach = !!onSendFile && !disabled && !locked;
  // Files are listened for where they can go, and where there is a reason to give for why they cannot (a group).
  const hearsFiles = canAttach || (!!fileUnavailable && !disabled && !locked);
  // Something shared into the app from another one, sent to this chat from the "Share to…" picker: its text into
  // the draft, its files onto the sheet a paste opens. Files wait until they can go (the composer unlocked). While
  // one of my messages is edited here, the whole share waits for the edit to end (saved or left): the field holds the
  // edit's words, the draft it goes into is set aside, and an edit takes no files. Said by the edit, until it lands.
  useEffect(() => {
    if (!draftId) return;
    const take = () => {
      const waiting = peekShareFor(draftId);
      setShareWaits(!!waiting && editing);
      if (!waiting || editing || (waiting.files.length && !canAttach && !fileUnavailable)) return;
      const share = takeShareFor(draftId)!;
      sharedAt.current = performance.now();
      const shared = shareText(share);
      // Longer than the field takes, or than one message can be once in the draft (counted in bytes, as Send counts):
      // whole, as a text file on the sheet, where files can go.
      const draft = textRef.current;
      const joined = draft.trim() ? `${draft}\n${shared}` : shared;
      const bytes = new TextEncoder().encode(joined.trim()).length;
      const tooLong = joined.length > Math.max(maxLength, 16_384) || (!!maxBytes && bytes > maxBytes) || (!!textBytes && bytes > textBytes);
      const asFile = !!shared && tooLong && canAttach;
      if (shared && !asFile) setText((was) => (was.trim() ? `${was}\n${shared}` : shared));
      if (asFile) {
        const file = new File([shared], `${t("composer.sharedTextFile")}.txt`, { type: "text/plain" });
        offerSharedRef.current({ ...share, read: async () => [file, ...await shareFiles(share)] });
      } else if (share.files.length) offerSharedRef.current(share);
      else if (!touchOnly()) textareaRef.current?.focus();
    };
    take();
    return onShareChange(take);
  }, [draftId, editing, canAttach, fileUnavailable, maxLength, maxBytes, textBytes, t]);

  // A paste where no field has the focus (the chat's messages clicked last) still brings its files here: to the chat
  // on screen only. Every loaded chat's composer is mounted, and the document has one paste for all of them. A dialog
  // over the chat keeps its paste: a panel that says so (`role`) or a native `<dialog>`, which has no role.
  useEffect(() => {
    if (!hearsFiles || !onScreen) return;
    const paste = (e: globalThis.ClipboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (e.defaultPrevented || target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog'], dialog")) return;
      if (takeRef.current(e.clipboardData)) e.preventDefault();
    };
    document.addEventListener("paste", paste);
    return () => document.removeEventListener("paste", paste);
  }, [hearsFiles, onScreen]);

  // Files dragged over the chat (its column, where the page marks one): a veil says they can be dropped.
  useEffect(() => {
    const zone = composerRef.current?.closest<HTMLElement>("[data-file-drop]") ?? composerRef.current;
    if (!hearsFiles || !zone) return;
    let depth = 0;
    const enter = (e: DragEvent) => {
      if (!dragCarriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      depth += 1;
      // The veil invites a drop: only where one can be sent. Elsewhere the drop is taken, and answered with the reason.
      if (canAttach) setDragging(zone);
    };
    const over = (e: DragEvent) => {
      if (!dragCarriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      // The platform may say a drag carries files after the page heard it enter (another app's, on Linux).
      if (!depth) { depth = 1; if (canAttach) setDragging(zone); }
    };
    const done = () => { depth = 0; setDragging(null); };
    const leave = (e: DragEvent) => {
      depth = Math.max(0, depth - 1);
      // Out of the column (where the browser says where to): gone, even if an enter went uncounted.
      const to = e.relatedTarget;
      if (!depth || (to instanceof Node && !zone.contains(to))) done();
    };
    const drop = (e: DragEvent) => {
      done();
      if (!dragCarriesFiles(e.dataTransfer)) return;
      // Never the files' addresses in the draft, nor the page leaving for them.
      e.preventDefault();
      const held = platformDroppedFiles(e.dataTransfer);
      if (held) offerHeldRef.current(held);
      else offerRef.current(droppedFiles(e.dataTransfer));
    };
    zone.addEventListener("dragenter", enter);
    zone.addEventListener("dragover", over);
    zone.addEventListener("dragleave", leave);
    zone.addEventListener("drop", drop);
    // A drag that ends anywhere else (dropped outside, Escape) takes the veil with it.
    window.addEventListener("drop", done);
    window.addEventListener("dragend", done);
    return () => {
      zone.removeEventListener("dragenter", enter);
      zone.removeEventListener("dragover", over);
      zone.removeEventListener("dragleave", leave);
      zone.removeEventListener("drop", drop);
      window.removeEventListener("drop", done);
      window.removeEventListener("dragend", done);
      setDragging(null);
    };
  }, [hearsFiles, canAttach]);

  const actions: ComposerAction[] = [];
  // A chat that chooses its own ways of paying always reaches them, to turn one on again: the reason is a hint then.
  const paymentsConfigurable = !paymentComposer && !!payments?.onSaveMethods;
  if (payments || paymentComposer) actions.push({ id: "payment", label: t("composer.payment"), icon: <PaymentGlyph />, testId: "payment-button",
    unavailable: paymentsConfigurable ? undefined : paymentsUnavailable, hint: paymentsConfigurable ? paymentsUnavailable : undefined, onSelect: () => setShowPayment(true) });
  if (escrow) actions.push({ id: "escrow", label: t("composer.escrow"), icon: <EscrowGlyph />, testId: "composer-escrow",
    unavailable: escrow.unavailable, oneLine: true,
    onSelect: () => { plusRef.current?.focus({ preventScroll: true }); escrow.onOpen(); } });
  if (identities) actions.push({ id: "identity", label: t("composer.identity"), icon: <IdentityGlyph />, testId: "composer-identities-button",
    hint: sharedIdentities ? t("composer.identityShared", { count: String(sharedIdentities) }) : undefined, data: { "data-count": sharedIdentities },
    onSelect: () => setShowIdentities(true) });
  if (apps) actions.push({ id: "apps", label: t("apps.composer.label"), icon: <AppsGlyph />, testId: "composer-apps", hint: apps.hint, oneLine: true,
    onSelect: () => { plusRef.current?.focus({ preventScroll: true }); apps.onOpen(); } });
  if (services) actions.push({ id: "services", label: t("composer.services"), icon: <ServicesGlyph />, testId: "composer-services",
    unavailable: services.unavailable, hint: services.hint, oneLine: true,
    // The chat's dialog gives the focus back to what had it when it opened: the +, as Escape from the menu does.
    onSelect: () => { plusRef.current?.focus({ preventScroll: true }); services.onOpen(); } });
  if (onSendFile) {
    actions.push({ id: "document", label: t("composer.document"), icon: <DocumentGlyph />, testId: "composer-file", unavailable: fileUnavailable,
      onSelect: () => fileInputRef.current?.click() });
    actions.push({ id: "media", label: t("composer.media"), icon: <MediaGlyph />, testId: "composer-media", unavailable: fileUnavailable,
      onSelect: () => mediaInputRef.current?.click() });
    if (hasCamera) actions.push({ id: "camera", label: t("composer.camera"), icon: <CameraGlyph />, testId: "composer-camera", unavailable: fileUnavailable,
      onSelect: () => { if (cameraByFileInput()) { askCamera(); cameraInputRef.current?.click(); } else setShowCamera(true); } });
  }

  // Translate (beside Send): in a chat with a language other than the app's, or a group with several, for a draft.
  const canTranslate = !!translation && translateEnabled() && !edit && !recording && !!text.trim()
    && (translation.language ? translation.language !== language : !!translation.languages?.some((code) => code !== language));
  const sendsTranslated = canTranslate && translatesSend;
  const translateLabel = translation?.language ? t("composer.translate.into", { language: languageName(translation.language, language) }) : t("composer.translate.button");

  const bytes = maxBytes || softBytes || textBytes ? new TextEncoder().encode(text.trim()).length : 0;
  const remaining = maxBytes ? maxBytes - bytes : textBytes ? textBytes - bytes : maxLength - text.length;
  // The DHT's count is on what its packet carries: a new line, a quote or a backslash takes one more byte there.
  const packetBytes = softBytes ? dhtTextBytes(text) : 0;
  const overSoft = !!softBytes && packetBytes > softBytes;
  // Near the limit that refuses, its count wins over the DHT's (past 16 KiB is past 256 B too).
  const nearHard = remaining < 100 && (!softBytes || !!maxBytes || !!textBytes);
  const dhtCounted = !!softBytes && !maxBytes && !nearHard && packetBytes > softBytes - 60;
  // What the count's colour says, in words the field carries (its description) and a screen reader hears once as it
  // changes: a `title` on the count reaches only a mouse.
  const countState = dhtCounted ? (overSoft ? "overSoft" : null)
    : nearHard && remaining < 50 ? (remaining < 0 ? "over" : "left") : null;
  const countNote = countState === "overSoft" ? softTitle ?? t("composer.overSoft", { bytes: softBytes! })
    : countState === "left" ? t(maxBytes || textBytes ? "composer.bytesLeft" : "composer.charactersLeft", { count: remaining })
    : countState !== "over" ? undefined
    : maxBytes ? t("composer.dhtTooLong", { bytes, max: maxBytes })
    : textBytes ? t("composer.tooLongBytes", { bytes: formatAmount(bytes, t.language), max: formatAmount(textBytes, t.language) })
    : t("composer.tooLong", { count: formatAmount(text.length, t.language), max: formatAmount(maxLength, t.language) });
  const countNoteId = useId();
  const [countSaid, setCountSaid] = useState<{ state: typeof countState; text: string }>({ state: null, text: "" });
  if (countSaid.state !== countState) setCountSaid({ state: countState, text: countNote ?? "" });

  // With the sheet open the composer is behind its veil, outside the dialog: what it has to say is said on the sheet.
  const sheetOpen = !!attached && !locked;
  // The Camera closes at the lock, its camera let go (CameraCapture's cleanup, a stream that comes later too): the app
  // stays mounted under the lock, and the camera stayed on there, its light lit. The unlock leaves it closed, the focus
  // where its close gives it back, the +.
  const cameraByLock = useRef(false);
  useEffect(() => {
    if (locked) {
      if (showCamera) { cameraByLock.current = true; setShowCamera(false); }
      return;
    }
    if (!cameraByLock.current) return;
    cameraByLock.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) plusRef.current?.focus({ preventScroll: true });
  }, [locked, showCamera]);
  // The card moves between the composer and the sheet, a new one: the pointer or the focus on the old one holds nothing.
  useEffect(() => {
    toastHeld.current = { pointer: false, focus: false };
    if (toastRef.current) runToast();
  }, [sheetOpen, runToast]);
  const toastBox = toast && (
    <div ref={toastRef} className="bg-[#3b2020] border border-danger/30 rounded-lg px-4 py-2.5 flex items-start gap-2 shadow-lg"
      onPointerEnter={() => { toastHeld.current.pointer = true; runToast(); }}
      onPointerLeave={() => { toastHeld.current.pointer = false; runToast(); }}
      onFocus={() => { toastHeld.current.focus = true; runToast(); }}
      onBlur={(e) => { if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return; toastHeld.current.focus = false; runToast(); }}>
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        className="text-danger shrink-0 mt-0.5"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      <span className="text-[13px] text-text-primary leading-snug flex-1 min-w-0 [overflow-wrap:anywhere]">
        {toast}
      </span>
      {toastAction && (
        <button type="button" data-testid="composer-toast-action" onClick={() => { toastAction.run(); hideToast(); }}
          className="-my-1.5 min-h-8 touch:min-h-[44px] shrink-0 cursor-pointer border-none bg-transparent px-1 py-0 text-[13px] font-medium text-accent hover:underline">
          {toastAction.label}
        </button>
      )}
      <button
        type="button"
        onClick={hideToast}
        aria-label={t("common.close")}
        className="tap-target -me-2 -my-1.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg text-text-muted hover:text-text-primary transition-colors cursor-pointer bg-transparent border-none p-0 text-lg leading-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        &times;
      </button>
    </div>
  );
  const readingLine = (reading || dropsReading > 0) && !locked && (
    <p role="status" data-testid="paste-reading" className="m-0 flex items-center gap-2 text-[13px] text-text-secondary animate-fade-in">
      <span aria-hidden="true" className="inline-block size-4 shrink-0 animate-spin rounded-full border-2 border-accent border-e-transparent motion-reduce:animate-none" />
      {t(reading ? "composer.pasteReading" : "composer.dropReading")}
    </p>
  );
  const shown = preparing[0];
  const shownConverting = shown !== undefined && converting.has(shown);
  const shownProgress = shown ? converting.get(shown) : undefined;
  const preparingLine = shown && !locked && (
    <div className="flex items-center gap-3 animate-fade-in">
      <p role="status" data-testid="file-preparing" className="m-0 flex min-w-0 items-center gap-2 text-[13px] text-text-secondary">
        <span aria-hidden="true" className="inline-block size-4 shrink-0 animate-spin rounded-full border-2 border-accent border-e-transparent motion-reduce:animate-none" />
        {/* The file's name keeps its own direction in a line in the page's. */}
        <span className="min-w-0 truncate">
          {withName(shownProgress !== undefined
            ? t("composer.videoConverting", { name: NAME })
            : t("composer.filePreparing", { name: NAME }), shown.name)}
        </span>
      </p>
      {/* Outside the status: a screen reader is told the conversion once, not each percent. */}
      {shownProgress !== undefined && (
        <span role="progressbar" data-testid="video-convert-progress" aria-label={t("composer.videoConverting", { name: shown.name })}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(shownProgress * 100)}
          className="shrink-0 text-[13px] tabular-nums text-text-secondary">
          {new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 0 }).format(shownProgress)}
        </span>
      )}
      {shownConverting && (
        <button ref={cancelRef} type="button" data-testid="video-convert-cancel" onClick={() => cancelConverting(filesId, shown)}
          className="min-h-6 touch:min-h-[44px] shrink-0 cursor-pointer border-none bg-transparent px-1 py-0 text-[13px] font-medium text-accent hover:underline">
          {t("common.cancel")}
        </button>
      )}
    </div>
  );

  // On a phone on its side with the keyboard up: the field no taller than a third of what is visible, and the cards
  // above the composer cut at the top of the screen rather than off it (composer/fieldHeight.ts, composer/keptOnScreen.ts).
  useFieldFitsView(textareaRef);
  const aboveShown = (toastBox || readingLine || preparingLine) && !sheetOpen;
  useKeptOnScreen(aboveRef, aboveShown ? `${toast ?? ""}|${reading}|${dropsReading}|${shown?.name ?? ""}|${shownProgress !== undefined}` : null);

  return (
    <div ref={composerRef} data-composer className="@container/composer bg-panel-header px-3 max-md:px-2 py-2 composer-safe shrink-0 relative">
      {aboveShown && (
        <div ref={aboveRef} className="absolute bottom-full left-4 right-4 mb-2 z-50 flex flex-col gap-2">
          {readingLine && <div className="self-start bg-panel-header border border-border rounded-lg px-3 py-2 shadow-lg">{readingLine}</div>}
          {preparingLine && <div className="self-start max-w-full bg-panel-header border border-border rounded-lg px-3 py-2 shadow-lg">{preparingLine}</div>}
          {toastBox && <div role="alert" className="animate-fade-in">{toastBox}</div>}
        </div>
      )}
      {edit && <EditBar snippet={edit.snippet} onCancel={() => { endEdit(); textareaRef.current?.focus({ preventScroll: true }); }} />}
      {edit && shareWaits && <p role="status" data-testid="composer-share-waits" className="m-0 mb-2 px-1 text-[13px] text-text-secondary animate-fade-in">{t("composer.shareWaitsForEdit")}</p>}
      {reply && !edit && <ReplyBar name={reply.name} snippet={reply.snippet} mine={reply.mine} member={reply.member} onCancel={() => { reply.onCancel(); textareaRef.current?.focus({ preventScroll: true }); }} />}
      {previewOpen && <TranslatePreview state={drafting.state!} stale={translationStale(drafting.state, text)} disabled={disabled} onEdit={drafting.edit}
        onChoose={(code) => guardThen(() => void drafting.translateInto(code, text, picker.compose(text)))} onAgain={translateAgain}
        onSendTranslation={() => void sendTranslation()} onSendOriginal={() => void handleSubmit()}
        onCancel={() => { drafting.close(); textareaRef.current?.focus({ preventScroll: true }); }} />}
      {linkPreview.draft && <LinkPreviewDraftCard draft={linkPreview.draft} onRemove={() => { linkPreview.remove(); textareaRef.current?.focus({ preventScroll: true }); }} />}
      <div className="composer-row flex items-end gap-2 relative">
        {/* One rounded field: the +, the emoji/GIF panel's smiley and the message. */}
        <div ref={fieldRef} className="composer-field" data-disabled={disabled || undefined}>
          <ComposerMenu actions={actions} open={showMenu} disabled={disabled} buttonRef={plusRef}
            onOpenChange={(open) => { if (open) closeAll(); setShowMenu(open); }} />
          <button
            ref={panelButtonRef}
            type="button"
            data-testid="composer-expressions"
            aria-expanded={showPanel}
            aria-haspopup="dialog"
            onClick={(e) => { const open = !showPanel; closeAll(); setShowPanel(open); setPanelByKey(e.detail === 0); }}
            disabled={disabled}
            className={`composer-icon-button ${showPanel ? "composer-icon-button-on" : ""}`}
            aria-label={t("composer.expressions")}
            title={t("composer.expressions")}
          >
            <SmileIcon size={24} />
          </button>

          <div className="flex-1 min-w-0 relative flex items-center self-stretch">
            <textarea
              ref={textareaRef}
              value={text}
              onChange={handleInput}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              onSelect={picker.onCaret}
              {...picker.inputProps}
              {...composition.inputProps}
              onFocus={() => { setShowMenu(false); setShowIdentities(false); if (phone) setShowPanel(false); }}
              placeholder={disabled ? disabledPlaceholder ?? t("composer.placeholder") : t("composer.placeholder")}
              disabled={disabled}
              rows={1}
              dir={draftDirection(text)}
              aria-describedby={countNote ? countNoteId : undefined}
              className="composer-textarea"
            />
            {countNote && <span id={countNoteId} className="sr-only">{countNote}</span>}
            {dhtCounted && (
              <span data-testid="dht-byte-count" title={countNote}
                className={`absolute end-2.5 bottom-1 text-[10px] ${overSoft ? "text-warn-ink" : "text-text-muted"}`}>
                {packetBytes} / {softBytes} B
              </span>
            )}
            {nearHard && (
              <span data-testid="composer-left"
                className={`absolute end-2.5 bottom-1 text-[10px] ${remaining < 50 ? "text-danger" : "text-text-muted"}`}
              >
                {remaining}{maxBytes || textBytes ? " B" : ""}
              </span>
            )}
          </div>
        </div>

        {canTranslate && (
          <button type="button" data-testid="composer-translate" aria-label={translateLabel} title={translateLabel}
            onMouseDown={(e) => e.preventDefault()} onClick={() => guardThen(() => drafting.start(text, picker.compose(text)))} disabled={disabled}
            className="composer-icon-button shrink-0"><TranslateIcon /></button>
        )}
        {/* Send button; the mic while there is nothing to send, as in WhatsApp. Not while editing: an edit is text only, so an emptied
            one keeps Send (disabled). Before, the mic took its place and sent a new voice message beside the edit. */}
        {onSendFile && canRecord && (recording || (!text.trim() && !edit)) ? (
          <VoiceRecorderButton
            onSend={(file, voice) => onSendFile(file, voice)}
            unavailable={fileUnavailable}
            disabled={disabled}
            onError={showToast}
            // Recording: the composer's pickers close, and the contact sees "recording audio…" while sound is taken.
            onActiveChange={(active) => { setRecording(active); if (active) closeAll(); }}
            onRecordingChange={(taking) => onTyping?.(taking, "recording")}
          />
        ) : <button
          ref={sendRef}
          aria-label={sendsTranslated && translation?.language ? t("composer.translate.sendTranslated", { language: languageName(translation.language, language) }) : t("composer.sendMessage")}
          // The field keeps the focus: a tap on Send would take it (and on a phone close the keyboard) mid-conversation.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => previewOpen ? submitTranslated() : handleSubmit()}
          disabled={disabled || !text.trim()}
          className="composer-send w-11 h-11 touch:w-12 touch:h-12 flex items-center justify-center bg-accent rounded-full text-on-accent hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] transition-colors disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer shrink-0"
        >
          {/* Points where the message goes: to the left where the app reads right to left. */}
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="rtl:-scale-x-100">
            <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
          </svg>
        </button>}

        {picker.element}

        {/* What the + opens */}
        {showPayment && paymentComposer && !paymentsUnavailable && !disabled && paymentComposer(closePayment)}
        {showPayment && !paymentComposer && payments && (paymentsConfigurable || !paymentsUnavailable) && !disabled && (
          <PaymentComposer
            reviewContext={payments.reviewContext}
            balance={payments.balance}
            contact={payments.contact}
            onSend={payments.onSend}
            onRequest={payments.onRequest}
            sendUnavailable={payments.sendUnavailable}
            payUnavailable={paymentsUnavailable}
            payUnavailableContact={paymentsUnavailableContact}
            onSaveMethods={payments.onSaveMethods}
            onClose={closePayment}
            // Sent or requested: back to the chat, where its bubble shows how it goes, and to writing.
            onDone={() => { setShowPayment(false); if (!touchOnly()) textareaRef.current?.focus({ preventScroll: true }); }}
          />
        )}

        {showIdentities && identities && (
          <ComposerIdentityPicker key={identities.open?.at} peerKey={identities.peerKey} contact={identities.contact} initial={identities.open?.id} anchorRef={plusRef}
            onClose={() => setShowIdentities(false)}
            onShared={() => { sharedIdentity.current = true; setShowIdentities(false); }} />
        )}
      </div>

      {onSendFile && <>
        <input ref={fileInputRef} type="file" multiple className="hidden" data-testid="file-input" disabled={disabled || !!fileUnavailable}
          onChange={(e) => void sendFiles(e.target.files, e.target)} />
        <input ref={mediaInputRef} type="file" accept="image/*,video/*" multiple className="hidden" data-testid="media-input" disabled={disabled || !!fileUnavailable}
          onChange={(e) => void sendFiles(e.target.files, e.target)} />
        <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" className="hidden" data-testid="camera-input" disabled={disabled || !!fileUnavailable}
          onChange={(e) => void sendFiles(e.target.files, e.target)} />
      </>}

      {showPanel && (
        <ExpressionPanel
          boundsRef={composerRef}
          dismissRef={fieldRef}
          onEmoji={handleEmojiSelect}
          onGif={handleGifSelect}
          focusOnOpen={panelByKey}
          onClose={() => {
            setShowPanel(false);
            const at = document.activeElement;
            if (at && at !== document.body && !at.closest("[data-testid='expression-panel']")) return;
            // Opened from the keyboard, the smiley takes it back: a button, so no on-screen keyboard on a phone either.
            if (panelByKey) panelButtonRef.current?.focus(); else if (!phone) textareaRef.current?.focus();
          }}
        />
      )}
      {secret && (
        <SecretGuardDialog finding={secret.finding} recipient={recipient ?? payments?.contact ?? identities?.contact}
          onCancel={() => setSecret(null)} onConfirm={() => {
            setSecret(null);
            if (secret.files) void sendChosen(secret.files);
            else if (secret.sheet !== undefined) void sendAttached(secret.sheet, true);
            else if (secret.caption !== undefined) void sendCaption(secret.caption, true);
            else if (secret.translate) secret.translate();
            else if (secret.translated) void sendTranslation(true);
            else void handleSubmit(true);
          }} />
      )}
      {sheetOpen && (
        <AttachmentSheet files={attached} alert={toastBox} status={readingLine} returnFocus={textareaRef} onPaste={takePaste} settling={shareSettling}
          onRemove={(index) => setAttached((was) => was && was.length > 1 ? was.filter((_, i) => i !== index) : null)}
          onCancel={() => setAttached(null)}
          onSend={(caption) => void sendAttached(caption)} />
      )}
      {dragging && createPortal(
        <div data-testid="file-drop-overlay" aria-hidden="true"
          className="absolute inset-0 z-40 pointer-events-none flex items-center justify-center bg-chat-bg/80 border-2 border-dashed border-accent rounded-lg m-2 animate-fade-in">
          <p className="flex items-center gap-2 text-sm font-medium text-text-primary bg-panel-header rounded-full px-4 py-2 shadow-lg">
            <DocumentGlyph />{t("composer.dropFiles")}
          </p>
        </div>, dragging)}
      {showCamera && !locked && onSendFile && (
        <CameraCapture onClose={() => setShowCamera(false)} onSend={(file) => {
          setShowCamera(false);
          void onSendFile(file).then((err) => { if (err) showToast(err); });
        }} />
      )}
      {/* Said once as the count's state changes (muted, near, over), not on each key. */}
      <span data-testid="composer-count-said" className="sr-only" aria-live="polite">{countSaid.text}</span>
    </div>
  );
}
