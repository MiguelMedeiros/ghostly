import { contactTag, publicKeyLabel } from "../lib/publicKeyLabel";
import React, { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { sameValue } from "../lib/sameValue";
import { clockTime } from "../lib/time";
import { useI18n } from "../contexts/I18nContext";
import { FileBubble } from "./FileBubble";
import { focusLost } from "../lib/focus";
import { Menu, MenuItem } from "./Menu";
import { useContextMenu, type MenuPoint } from "../lib/contextMenu";
import { MessageBoundary } from "./MessageBoundary";
import { lazyPart } from "./LazyPart";
import { MessageDetailsPanel } from "./MessageDetailsPanel";
import { VoiceBubble } from "./voice/VoiceBubble";
import { VideoBubble } from "./video/VideoBubble";
import { IMAGE_LIMITS, imageSize, isPlayableAudioType, isPlayableVideoType, previewable, shownTime, type ImageMeta } from "@ghostly/core";
import { AudioBubble } from "./audio/AudioBubble";
import { InvoiceBubble } from "./InvoiceBubble";
import { findMoney } from "../lib/money";
import { PaymentBubble } from "./PaymentBubble";
import { RichText } from "./rich/RichText";
import { EntityCards } from "./chat/EntityCards";
import { MessageLinkCards } from "./LinkPreviewBubble";
import { CardTime, StatusCardView } from "./chat/StatusCard";
import { STATUS_TONE, appCardsShown, cardLabel, isHiddenPlsEscrowProtocolMessage, isPurePlsEscrowEnvelope, showsCard, type ShownCard } from "../lib/statusCards";
import { engine } from "@ghostly/browser/platform/engine";
import { playCue, useCueChat } from "../lib/cues";
import { ConverterNotLoaded, downloadFile, downloadName, downloadState, Unconverted, type DownloadFormat } from "../lib/fileDownload";
import { canRetryFile, fileHeld, fileNeverSent } from "../lib/fileStatus";
import { holdFull, rawError, SAVE_REFUSED } from "../lib/errorText";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { useDhtOnly, useLiveBlocked, waitsForLive } from "../lib/delivery";
import { useEngineValue } from "../lib/engineState";
import { useFocusKept } from "../hooks/useFocusKept";
import { useTransfer, useTransferValue } from "../hooks/useServicesPlatform";
import { servicesPlatform } from "../lib/platform";
import { holdRow } from "../hooks/useRowWindow";
import type { ChatFile, ChatMessage } from "../lib/types";
import { callEventText } from "../lib/callLines";
import { refusedLine, shownRefusal } from "../lib/refusedLine";
import { callLineCount } from "../lib/storage";
import { formatCallLength } from "../lib/messageDetails";
import type { QuoteView } from "../lib/replies";
import { ReplyQuote } from "./chat/ReplyQuote";
import { ButtonPress, MessageButtons } from "./chat/MessageButtons";
import { isButtonPress, type ButtonsView } from "../lib/buttons";
import { SmileIcon } from "./composer/icons";
import { ReactAction, ReactionBar, ReactionChips } from "./chat/Reactions";
import { myReaction, reactionChips } from "../lib/reactions";
import { DeliveryStatus } from "./chat/DeliveryStatus";
import { forwardedLabel } from "../lib/forward";
import { isolate } from "../lib/ownStatus";
import { PinIcon } from "./PinIcon";
import { MessageCopyNote } from "./chat/MessageCopy";
import { useMessageCopy } from "../hooks/useMessageCopy";
import { originalMentions, setShowsOriginal, showsOriginal, useSentOriginal, type SentOriginal } from "../lib/sentOriginals";
import { languageName } from "../lib/documentLanguage";
import { translateEnabled } from "../lib/translateFlag";
import { pictureLinkRead, pictureLinkUrl, type PictureRead } from "../lib/pictureLink";
import { SenderAvatar, type MessageAuthor } from "./chat/SenderAvatar";
import { AdminMark } from "./chat/AdminMark";
import { useMemberText } from "../contexts/MemberColorsContext";
const AppCardView = lazyPart(() => import("./apps/AppCardView").then((m) => m.AppCardView));
import { useAppsAvailable } from "../lib/apps/flag";
import { useInstalledApp } from "../lib/apps/installed";
import { SavedIcon } from "./saved/SavedIcon";
import { useTranslation, type ShownTranslation } from "../hooks/useTranslation";

interface MessageBubbleProps {
  message: ChatMessage;
  peerAck?: number;
  /** Needed by payment bubbles, which can act on a request. */
  peerPubKey?: string;
  /** The contact's current name, for messages that do not carry one of their own. */
  peerNick?: string;
  /**
   * A 1:1 chat's name for the contact, as its header and the chat list show it ("" when they have none): the name over
   * their messages, plain. Left out in a group, where a member's own name goes over theirs with a "~".
   */
  contactName?: string;
  /** Forgets this message on this device; a rejection is a delete refused (Cancel sending says it). Left out where a chat cannot be edited. */
  onDelete?: () => void | Promise<void>;
  /**
   * Deletes this message of mine from every member's device (WISP 400 § Delete for everyone). Left out where it can't.
   * A rejection is the delete refused (limited mode): said under the message, which stays.
   */
  onDeleteForEveryone?: () => void | Promise<void>;
  /** The engine's link for the message's details; found from `peerPubKey` when left out (groups name theirs). */
  linkId?: string;
  /** Answers this message: its ⋮ says Reply, a pointer finds a reply button beside it, a finger swipes it right. */
  onReply?: () => void;
  /** The message this one answers, as the chat shows it (`quoteFor`). */
  quote?: QuoteView;
  /**
   * Reacts to this message (WISP 400 § Reactions), "" taking mine back: a pointer finds a React button beside it and
   * its ⋮ says React; a long press on a touch screen opens the quick bar. Left out where a message takes none.
   */
  onReact?: (emoji: string) => void;
  /** Who reacted, as the chat names them: `peer`, or a member's key. */
  reactionName?: (by: string) => string;
  /** Edits this message (WISP 400 § Edits): its ⋮ says Edit. Only a text of mine in a 1:1 chat. */
  onEdit?: () => void;
  /** Forwards this message (WISP 400 § Forwards): its ⋮ says Forward. Left out for what cannot be forwarded. */
  onForward?: () => void;
  /** Pins this message, or unpins it when it is the chat's pinned one (`pinned`), from its ⋮ (WISP 400 § Pinned message). */
  onPin?: () => void;
  pinned?: boolean;
  /** Saves this message on this device, or unsaves it when it is saved (`saved`), from its ⋮: the Saved view lists it. */
  onSave?: () => void;
  saved?: boolean;
  /** Starts choosing messages with this one chosen: its ⋮, and the bar a long press opens, say Select. */
  onSelect?: () => void;
  /**
   * The chat is choosing messages: the row is a checkbox (`onToggle`, left out for one that cannot be chosen), and its
   * menus, gestures and controls wait until the choice is over.
   */
  selection?: { selected: boolean; onToggle?: () => void };
  /** A chat search's words, marked in the text or the file's name: given only to the messages that hold them. */
  highlight?: string;
  /**
   * Who wrote a group member's message: their name takes their colour, and their picture sits beside the last bubble
   * of a run of theirs (`SenderAvatar`). Left out in a 1:1 chat and for my own messages.
   */
  author?: MessageAuthor;
  /** Opens what the chat knows of `author` (the group's members, theirs marked): a tap on their name or picture. */
  onOpenAuthor?: () => void;
  /**
   * In a group, the contact who wrote the message (`author`, when they are one): told when an invoice in it is paid from
   * its card, as a 1:1 chat's contact is. Their choice of ways of paying is not this chat's, so nothing else reads it.
   */
  payee?: string;
  /**
   * A bot's buttons under the message (WISP 406 · Message Buttons), as the chat's history has them (`buttonsViews`).
   * Left out, a message with buttons shows them, and none of them answers.
   */
  buttons?: ButtonsView;
  /**
   * This reply is a press of a button the question still has, on the question as the presser saw it (`compactPresses`):
   * it reads "↩ Yes". Otherwise it is drawn as any reply, with its quote.
   */
  compactPress?: boolean;
}

/** How long a finger holds a message before its quick bar (or, where it takes no reaction, its details) opens. */
export const LONG_PRESS_MS = 500;

/**
 * A press on a control inside a message is the control's, not a gesture's: except on one that is most of the message
 * and says so (`data-press-through`: a status card's line, which a tap opens).
 */
const onControl = (target: EventTarget) => {
  const control = (target as HTMLElement).closest("button, a, input, audio, video");
  return !!control && !control.hasAttribute("data-press-through");
};

/**
 * A long press on a touch screen (or a pen): the reactions' quick bar opens, with the details one tap under it; the
 * details at once where there is nothing to react with. A finger that moves on, or a press on a control inside the
 * message, is not one. The click a long press can end with is swallowed: it would open a card under the finger.
 */
function useLongPress(fire: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const clear = () => { clearTimeout(timer.current); timer.current = undefined; start.current = null; };
  useEffect(() => clear, []);
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      fired.current = false;
      if (e.pointerType === "mouse" || e.button !== 0 || onControl(e.target)) return;
      start.current = { x: e.clientX, y: e.clientY };
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { timer.current = undefined; fired.current = true; fire(); }, LONG_PRESS_MS);
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => { if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) clear(); },
    onPointerUp: clear,
    onPointerCancel: clear,
    // The browser's own long-press menu would sit on top of the details. Android asks here; iOS never does, so a
    // message's text is not selectable on a touch screen (index.css) and the bar has Copy.
    onContextMenu: (e: React.MouseEvent) => { if (fired.current || start.current) e.preventDefault(); },
    // Only on the control the press went through: the quick bar it opened takes its taps.
    onClickCapture: (e: React.MouseEvent) => {
      if (!fired.current || !(e.target as HTMLElement).closest("[data-press-through]")) return;
      fired.current = false; e.preventDefault(); e.stopPropagation();
    },
  };
}

/** How far a finger drags a message towards the reading direction's end before letting go answers it. */
export const SWIPE_REPLY_PX = 56;
/** The furthest a swiped message follows the finger. */
const SWIPE_MAX_PX = 80;

/**
 * Swipe to reply on a touch screen (or a pen), as in WhatsApp: the message follows the finger sideways and, let go
 * past `SWIPE_REPLY_PX`, answers. A drag that starts up or down is the list scrolling, and is left alone.
 */
function useSwipeReply(fire?: () => void) {
  const start = useRef<{ x: number; y: number; sign: 1 | -1 } | null>(null);
  const swiping = useRef(false);
  const [dx, setDx] = useState(0);
  const [sign, setSign] = useState<1 | -1>(1);
  const reset = () => { start.current = null; swiping.current = false; setDx(0); };
  if (!fire) return { dx: 0, offset: 0, handlers: {} };
  // Towards the end of the line: right, or left in a right-to-left language.
  const along = (e: ReactPointerEvent<HTMLElement>) => start.current!.sign * (e.clientX - start.current!.x);
  return {
    dx,
    offset: sign * dx,
    handlers: {
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (e.pointerType === "mouse" || e.button !== 0 || onControl(e.target)) return;
        const rtl = getComputedStyle(e.currentTarget).direction === "rtl" ? -1 : 1;
        start.current = { x: e.clientX, y: e.clientY, sign: rtl }; swiping.current = false; setSign(rtl);
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        if (!start.current) return;
        const x = along(e), y = Math.abs(e.clientY - start.current.y);
        if (!swiping.current) {
          if (y > 12 && y > Math.abs(x)) { start.current = null; return; }
          if (x < 12 || x < y * 1.5) return;
          swiping.current = true;
          try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer has none */ }
        }
        setDx(Math.max(0, Math.min(SWIPE_MAX_PX, x)));
      },
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
        const done = swiping.current && start.current && along(e) >= SWIPE_REPLY_PX;
        reset();
        if (done) fire();
      },
      onPointerCancel: reset,
    },
  };
}

/**
 * What happens in the row itself. A window opened from a message (its picture, large) is drawn elsewhere, on the body,
 * but React passes its events up to the message it was opened from: a pinch there was a swipe of the message, which
 * took one of the fingers away from the picture, and a drag of the zoomed picture answered the message.
 */
const inRow = (e: React.SyntheticEvent<HTMLElement>) => e.currentTarget.contains(e.target as Node);

/** Both gestures on one row: each handler of each, in turn, for what happens in the row itself (`inRow`). */
function mergeHandlers<T extends Record<string, ((e: never) => void) | undefined>>(...all: Partial<T>[]): Partial<T> {
  const merged: Record<string, (e: never) => void> = {};
  for (const handlers of all) for (const [name, handler] of Object.entries(handlers)) {
    if (!handler) continue;
    const before = merged[name];
    merged[name] = (e: never) => { if (!inRow(e)) return; before?.(e); (handler as (e: never) => void)(e); };
  }
  return merged as Partial<T>;
}

function ReplyGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="rtl:-scale-x-100">
      <path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </svg>
  );
}

function ForwardGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="rtl:-scale-x-100">
      <path d="m15 14 5-5-5-5" /><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5 5.5 5.5 0 0 0 9.5 20H13" />
    </svg>
  );
}

function SelectGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" />
    </svg>
  );
}

/**
 * "Not confirmed" above a contact request's text until the requester's app confirms, in the chat, that it sent it
 * (WISP 8xx § Accept): the chat is whoever made the request's invite, who may not be who asked.
 */
function UnconfirmedMark() {
  const { t } = useI18n();
  return (
    <div data-testid="message-unconfirmed" title={t("chat.unconfirmed.hint")}
      className="chat-text-mark italic text-text-primary/65 mb-[2px] px-[3px]">
      <span>{t("chat.unconfirmed.label")}</span>
      <span className="sr-only">{t("chat.unconfirmed.hint")}</span>
    </div>
  );
}

/** "Forwarded" above a forwarded message (WISP 400 § Forwards), "Forwarded many times" past a few hops. Never from whom. */
function ForwardedMark({ hops }: { hops?: number }) {
  const { t } = useI18n();
  const label = forwardedLabel(hops);
  if (!label) return null;
  return (
    <div data-testid="message-forwarded" data-many={label === "chat.forward.many" || undefined}
      className="flex items-center gap-1 chat-text-mark italic text-text-primary/65 mb-[2px] px-[3px]">
      <ForwardGlyph size={13} />
      <span>{t(label)}</span>
    </div>
  );
}

function EditGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

/**
 * "edited" beside the time of an edited text (WISP 400 § Edits); the time of the edit on hover, or that the contact has
 * not been shown it yet, or that no member of the group confirmed it. The earlier versions are in the message's
 * details. On a picture's dark chip, light as its time.
 */
function EditedMark({ edit, group, onPicture }: { edit: NonNullable<ChatMessage["edit"]>; group?: boolean; onPicture?: boolean }) {
  const { t, language } = useI18n();
  const time = clockTime(edit.at, language);
  return (
    <span data-testid="message-edited" data-pending={edit.pending || undefined} data-unconfirmed={edit.unconfirmed || undefined} className={`chat-text-tag italic ${onPicture ? "text-[hsla(0,0%,100%,0.9)]" : "text-text-primary/65"}`}
      title={edit.pending ? t(group ? "chat.message.editPendingGroup" : "chat.message.editPending") : edit.unconfirmed ? t("chat.message.editUnconfirmedGroup") : t("chat.message.editedAt", { time })}>
      {t("chat.message.edited")}
    </span>
  );
}

/**
 * "Translated from Portuguese · Show original" under a received text shown in the app's language, quiet as `EditedMark`;
 * Show original swaps the text in place, and Show translation back. A message too long to be translated by itself
 * has Translate instead.
 */
function TranslatedMark({ translation }: { translation: ShownTranslation }) {
  const { t, dir } = useI18n();
  const quiet = "chat-text-note text-text-primary/65";
  if (translation.long) {
    return (
      <div dir={dir} className={`mt-[2px] ${quiet}`}>
        <button type="button" data-testid="message-translate" onClick={translation.translate} className="cursor-pointer hover:underline">
          {t("chat.translated.translate")}
        </button>
      </div>
    );
  }
  if (translation.text === undefined) return null;
  return (
    <div dir={dir} data-testid="message-translated" data-original={translation.original || undefined} className={`mt-[2px] italic ${quiet}`}>
      <span>{t("chat.translated.from", { language: translation.language })}</span>
      <span aria-hidden="true"> · </span>
      <button type="button" data-testid="message-translated-toggle" onClick={translation.toggle} className="italic cursor-pointer hover:underline">
        {t(translation.original ? "chat.translated.showTranslation" : "chat.translated.showOriginal")}
      </button>
    </div>
  );
}

/**
 * Under a message I sent translated from this device (lib/sentOriginals.ts): "Translated to Italian · Show original",
 * quiet like "edited". A screen reader reads the text, then the line; Show original is a button, and swaps the text in
 * place (Show translation brings it back).
 */
function SentTranslationLine({ sent, showing, onToggle }: { sent: SentOriginal; showing: boolean; onToggle: () => void }) {
  const { t, language, dir } = useI18n();
  return (
    <div dir={dir} data-testid="message-sent-translation" className="mt-[2px] chat-text-note text-text-primary/65 italic">
      <span>{t("chat.sentTranslation.line", { language: languageName(sent.to, language) })}</span>
      <span aria-hidden="true"> · </span>
      {/* Named for what it does next, so it is no toggle: "Show translation, pressed" read with the original shown. */}
      <button type="button" data-testid="message-show-original" onClick={onToggle} className="italic cursor-pointer hover:underline">
        {t(showing ? "chat.translated.showTranslation" : "chat.translated.showOriginal")}
      </button>
    </div>
  );
}

/** Reply, beside a message, for a pointer: shown while the message is hovered or the button has the focus. A wide touch
 * screen (a phone in landscape) shows it too, so it gets the same 24 px tap target as the ⋮. */
function ReplyAction({ onReply }: { onReply: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" data-testid="message-reply-action" onClick={onReply} title={t("chat.message.reply")} aria-label={t("chat.message.reply")}
      className="relative self-center shrink-0 p-1 rounded-full text-text-muted before:absolute before:-inset-px before:content-[''] hover:text-text-primary transition-all cursor-pointer max-md:hidden md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100">
      <ReplyGlyph />
    </button>
  );
}

const IMAGE_URL_RE =
  /^https:\/\/\S+\.(gif|png|jpe?g|webp)(\?\S*)?$/i;
/** The whole message, as the other picture links: words after the link would show on neither side under a picture. */
const GIPHY_RE = /^https:\/\/media\d*\.giphy\.com\/\S+$/i;
/** A Wayback Machine capture of a GIF: `/web/`, an optional timestamp (and `im_`/`id_`), then the archived http(s) URL. */
const WAYBACK_GIF_PATH_RE = /^\/web\/(?:\d{1,14}(?:im_|id_)?\/)?https?:\/\/[^/?#\s]+\/[^?#\s]*\.gif$/i;

/**
 * GeoCities GIFs from the Wayback Machine (the picker's "Retro" source): tiny pixel art. Only a capture of a GIF: the
 * URL must be exactly what it parses to (no `../` or `%2e%2e` resolved away, no query, no fragment, no credentials, no
 * port), so no other path of web.archive.org loads without "Show picture".
 */
function isWaybackGif(input: string): boolean {
  let url: URL;
  try { url = new URL(input); } catch { return false; }
  return url.protocol === "https:" && url.hostname === "web.archive.org" && !url.port && !url.username && !url.password
    && !url.search && !url.hash && url.href === input && WAYBACK_GIF_PATH_RE.test(url.pathname);
}
const DATA_IMAGE_SAFE_RE = /^data:image\/(png|jpe?g|gif|webp);/i;
/** The base64 characters that hold a picture's first `IMAGE_LIMITS.headBytes` bytes. */
const HEAD_CHARS = Math.ceil(IMAGE_LIMITS.headBytes / 3) * 4;

/**
 * Whether an inline picture may be drawn: only plain base64 whose own bytes say a size `previewable` takes, as a
 * picture file (FileBubble). A few characters can declare a picture of gigabytes once decoded.
 */
function previewableData(url: string): boolean {
  const comma = url.indexOf(",");
  if (comma < 0 || !/;\x20*base64$/i.test(url.slice(0, comma))) return false;
  try {
    const head = atob(url.slice(comma + 1).replace(/[\t\n\f\r ]/g, "").slice(0, HEAD_CHARS));
    return previewable(imageSize(Uint8Array.from(head, (c) => c.charCodeAt(0))));
  } catch {
    return false;
  }
}

type ContentType = "text" | "image";

function detectContentType(text: string): ContentType {
  const trimmed = text.trim();
  if (DATA_IMAGE_SAFE_RE.test(trimmed)) return previewableData(trimmed) ? "image" : "text";
  if (GIPHY_RE.test(trimmed)) return "image";
  if (IMAGE_URL_RE.test(trimmed)) return "image";
  return "text";
}

/** Pictures the page loads itself: inline data, and Giphy's (its own transcodes, never the sender's bytes). */
const autoLoads = (url: string) => (DATA_IMAGE_SAFE_RE.test(url) && previewableData(url)) || GIPHY_RE.test(url);
/**
 * Pictures that need no click: those, and the picker's Wayback Machine GIFs. Anyone can have the archive keep a GIF,
 * so the app reads those and checks their size first (lib/pictureLink.ts), as any picture link's.
 */
const needsNoClick = (url: string) => autoLoads(url) || isWaybackGif(url);
/**
 * A read picture's box before it is decoded, as the <img>'s classes size it once it is (at most 330 px and 72% of the
 * window wide, 330 px high, at least 120 px wide): a picture that lays out late moves nothing under it.
 */
const linkPictureBox = ({ width, height }: ImageMeta): React.CSSProperties => ({
  width: `max(120px, min(${width}px, 330px, 72vw, ${(330 * width) / height}px))`, height: "auto", aspectRatio: `${width} / ${height}`,
});
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return "picture"; } };

type Segmenter = { segment(text: string): Iterable<{ segment: string }> };
const SegmenterCtor = (globalThis as { Intl?: { Segmenter?: new (locale?: string, options?: { granularity: string }) => Segmenter } }).Intl?.Segmenter;
const graphemeSegmenter = SegmenterCtor ? new SegmenterCtor(undefined, { granularity: "grapheme" }) : null;
/**
 * The emoji a person sees, spaces aside: a family, a flag or a skin-toned thumb is one, however many UTF-16 units it
 * takes. Where the browser cannot tell characters apart, code points.
 */
const emojiCount = (text: string) => {
  const parts = graphemeSegmenter ? Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment) : Array.from(text);
  return parts.filter((part) => part.trim()).length;
};

/**
 * Up to 6 emoji and nothing else show big. Besides the pictures: a keycap (a digit, # or * with U+20E3) and a tag
 * sequence's tags (the flags of England, Scotland and Wales), which the emoji panel offers too.
 */
function isOnlyEmojis(text: string): boolean {
  const emojiPattern =
    /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}]|[0-9#*]\uFE0F?\u20E3|[\u{E0020}-\u{E007F}]|\u200d|\uFE0F|\s)+$/u;
  return emojiPattern.test(text.trim()) && emojiCount(text) <= 6;
}

function TailSvg({ side }: { side: "left" | "right" }) {
  if (side === "right") {
    return (
      <span className="bubble-tail absolute top-0 -end-[8px] rtl:-scale-x-100 block w-[8px] h-[13px] overflow-hidden">
        <svg viewBox="0 0 8 13" width="8" height="13" className="block" aria-hidden="true" focusable="false">
          <path d="M5 0H0V13C0 13 1.8 8.5 5 4.5C6.4 2.7 8 1 8 1L5 0Z" className="fill-sent-bg" />
        </svg>
      </span>
    );
  }
  return (
    <span className="bubble-tail absolute top-0 -start-[8px] rtl:-scale-x-100 block w-[8px] h-[13px] overflow-hidden">
      <svg viewBox="0 0 8 13" width="8" height="13" className="block" aria-hidden="true" focusable="false">
        <path d="M3 0H8V13C8 13 6.2 8.5 3 4.5C1.6 2.7 0 1 0 1L3 0Z" className="fill-received-bg" />
      </svg>
    </span>
  );
}

function CallEventIcon({ type, hasVideo }: { type: string; hasVideo?: boolean }) {
  const isVideo = hasVideo;
  const isMissed = type === "call_missed" || type === "call_rejected" || type === "call_failed" || type === "call_unanswered";
  const isIncoming = type === "call_received" || type === "call_missed";
  
  return (
    <span className="inline-flex items-center justify-center me-2">
      {isVideo ? (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={isMissed ? "text-danger" : "text-accent"}
        >
          <path d="M23 7l-7 5 7 5V7z" />
          <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
        </svg>
      ) : (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={isMissed ? "text-danger" : "text-accent"}
        >
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
        </svg>
      )}
      {isIncoming && (
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`ms-[-4px] mt-[6px] ${isMissed ? "text-danger" : "text-accent"}`}
        >
          <line x1="17" y1="7" x2="7" y2="17" />
          <polyline points="17 17 7 17 7 7" />
        </svg>
      )}
      {!isIncoming && type !== "call_ended" && type !== "call_connected" && (
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="ms-[-4px] mt-[6px] text-accent"
        >
          <line x1="7" y1="17" x2="17" y2="7" />
          <polyline points="7 7 17 7 17 17" />
        </svg>
      )}
    </span>
  );
}

/** The chat's scrolling list of messages: a message's menus stay inside it (see `Menu`'s `within`). */
export const MESSAGE_LIST = "[data-message-list]";

/** The ⋮ of the message after the one `from` is in, then of the one before it: where the focus goes once it is deleted. */
export function neighbourOptions(from: HTMLElement | null): HTMLElement[] {
  const list = from?.closest(MESSAGE_LIST);
  if (!from || !list) return [];
  const options = [...list.querySelectorAll<HTMLElement>("[data-message-row] [data-testid=message-options]")];
  const at = options.findIndex((el) => from.contains(el));
  return at < 0 ? [] : [options[at + 1], options[at - 1]].filter((el): el is HTMLElement => !!el);
}

const downloadIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

const retryIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
  </svg>
);

const cancelIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" /><path d="m15 9-6 6M9 9l6 6" />
  </svg>
);

/**
 * Saves a copy of the file a message carries (a voice message, a picture, a document), or a voice message
 * converted to MP3 here. Greyed with the reason while the file is still arriving, when it did not arrive, when
 * its bytes are gone from this device, or when this device could not convert it.
 */
function DownloadItem({ file, name, sender, format = "original", onDone }: { file: ChatFile; name: string; sender: "me" | "peer"; format?: DownloadFormat; onDone: () => void }) {
  const { t } = useI18n();
  const { platform, transfer, restoring } = useTransfer(file.id);
  const [problem, setProblem] = useState<"missing" | "left-out" | "unconverted" | "unloaded" | "unsaved" | null>(null);
  // The system's own words for a refused save (or the next step for a converter that did not load), in the row's hover text.
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const state = downloadState(transfer, sender, restoring);
  const reason = problem === "missing" ? t("chat.message.downloadMissing")
    : problem === "left-out" ? t("chat.file.notInBackup")
    : problem === "unconverted" ? t("chat.message.downloadUnconverted")
    : problem === "unloaded" ? t("errors.app.partNotLoaded")
    : problem === "unsaved" ? t("chat.message.downloadUnsaved")
    : state === "preparing" ? t("chat.message.downloadPreparing")
    : state === "restoring" ? t("common.loading")
    : state === "arriving" ? t("chat.message.downloadArriving")
    : state === "failed" ? t("chat.message.downloadFailed")
    : busy && format === "mp3" ? t("chat.message.downloadConverting")
    : undefined;
  const run = () => {
    if (!platform || busy) return;
    setBusy(true);
    // A conversion goes on when the menu closes: the file is still saved once it is made.
    void downloadFile(platform, file, name, format)
      .then(async (result) => {
        if (!mounted.current) return;
        if (result !== "missing") { onDone(); return; }
        const held = await fileHeld(platform, file.id, false);
        if (mounted.current) setProblem(held === "left-out" ? "left-out" : "missing");
      })
      // Bytes gone resolve `missing`; a rejection is the save refused where it was to be (Android's picker, a folder the
      // desktop cannot write to, a full disk): it can be saved again, somewhere else. A converter whose file did not
      // load can be tried again too, once the connection is back; the browser's words for it stay out of the row.
      .catch((error: unknown) => {
        if (!mounted.current) return;
        if (error instanceof ConverterNotLoaded) {
          setProblem("unloaded");
          setRefusal(t("app.pageNotLoaded.hint"));
          return;
        }
        const unconverted = error instanceof Unconverted;
        setProblem(unconverted ? "unconverted" : "unsaved");
        setRefusal(unconverted || SAVE_REFUSED.test(rawError(error)) ? null : rawError(error));
      })
      .finally(() => { if (mounted.current) setBusy(false); });
  };
  return (
    <MenuItem testId={format === "mp3" ? "message-download-mp3" : "message-download"} onClick={run} disabled={!platform || (!!reason && problem !== "unsaved" && problem !== "unloaded")} hint={reason}
      title={reason && refusal ? `${reason}\n${refusal}` : reason ?? name}
      data={{ "data-download-state": problem ?? (busy ? "busy" : state) }} icon={downloadIcon}>
      {t(format === "mp3" ? "chat.message.downloadMp3" : "chat.message.download")}
    </MenuItem>
  );
}

/**
 * Forward, in a message's ⋮: greyed with the reason while its file is still being prepared or arriving, or did not
 * arrive; the file goes from the bytes on this device, so they must all be here.
 */
function ForwardItem({ file, sender, onForward }: { file?: ChatFile; sender: "me" | "peer"; onForward: () => void }) {
  const { t } = useI18n();
  const { transfer, restoring } = useTransfer(file?.id);
  const state = file ? downloadState(transfer, sender, restoring) : "ready";
  const reason = state === "preparing" ? t("chat.message.downloadPreparing") : state === "restoring" ? t("common.loading")
    : state === "arriving" ? t("chat.message.downloadArriving")
    : state === "failed" ? t("chat.message.downloadFailed") : undefined;
  return (
    <MenuItem testId="message-forward" onClick={onForward} disabled={!!reason} hint={reason} icon={<ForwardGlyph />}>
      {t("chat.forward.forward")}
    </MenuItem>
  );
}

/**
 * What Delete for everyone does, said in its confirmation. A removal goes on the live session only, never on the DHT
 * nor held (WISP 400 § Delete for everyone), and is given up a week after the delete (`RESEND_POLICY`): in a 1:1 chat
 * that one side keeps on DHT only, the contact's copy goes only if that side leaves it within the week. Read only while
 * the confirmation shows. A group's removal goes over its members' edges.
 */
function EveryoneHint({ group, peerPubKey }: { group?: boolean; peerPubKey?: string }) {
  const { t } = useI18n();
  const blocked = useLiveBlocked(peerPubKey);
  return <>{t(group ? "chat.deleteForEveryoneGroupHint" : blocked === "you" ? "chat.deleteForEveryoneHintDhtYou"
    : blocked === "contact" ? "chat.deleteForEveryoneHintDhtContact" : "chat.deleteForEveryoneHint")}</>;
}

/**
 * What can be done to a message, behind its ⋮: answering it, sending it again or not at all, saving the file it carries,
 * its details, and forgetting it here.
 * The deletion is local, so the menu says so before it happens: nothing is sent, and the contact keeps their copy.
 * Both popovers are drawn over the page (the list scrolls and would cut them off) and kept inside the message list.
 */
function MessageMenu({ onDelete, onDeleteForEveryone, group, peerPubKey, onDetails, onReply, onEdit, onReact, onPin, pinned, onSave, saved, onForward, onSelect, align, download, sender, onCancelSend, onRetry }: {
  onDelete?: () => void;
  onDeleteForEveryone?: () => void;
  /** A group's message: Delete for everyone takes it off the members' devices, not a contact's. */
  group?: boolean;
  /** A 1:1 chat's contact: whether its chat goes live, which Delete for everyone's removal waits for (`EveryoneHint`). */
  peerPubKey?: string;
  onDetails: () => void;
  /** Answers the message (WISP 400 § Replies): the first row. */
  onReply?: () => void;
  /** Edits it (WISP 400 § Edits): after Reply. */
  onEdit?: () => void;
  /** Opens the reactions' quick bar (WISP 400 § Reactions): after Reply. */
  onReact?: () => void;
  /** Pins it, or unpins it (`pinned`) (WISP 400 § Pinned message): after React. */
  onPin?: () => void;
  pinned?: boolean;
  /** Saves it on this device, or unsaves it (`saved`): after Pin. */
  onSave?: () => void;
  saved?: boolean;
  /** Forwards it (WISP 400 § Forwards): after React. */
  onForward?: () => void;
  /** Starts choosing messages, with this one: after Forward. */
  onSelect?: () => void;
  align: "left" | "right";
  /** Whose message it is: a file of mine is here to forward, one of theirs once it arrived. */
  sender?: "me" | "peer";
  /** A message carrying a file: the file, the name to save it under and who sent it (and, for a voice message, the MP3's name). */
  download?: { file: ChatFile; name: string; sender: "me" | "peer"; mp3Name?: string };
  /** Drops a message of mine that waits to be sent: in the place of Delete, which would say the contact keeps a copy. */
  onCancelSend?: () => void;
  /** Sends a message of mine that was not sent again. */
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const chat = useCueChat();
  const [open, setOpen] = useState(false);
  // Which delete waits for its confirmation: this device's, or everyone's.
  const [confirm, setConfirm] = useState<"here" | "everyone" | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // A right-click on the message: this menu, at the pointer, with the focus on ⋮ as a click on it would leave it (the
  // keys work, Escape goes back there). Each one opens it afresh, and closes any other menu open (Menu.tsx's openMenus).
  const [pointed, setPointed] = useState<MenuPoint & { n: number }>();
  useContextMenu(ref, "[data-message-row]", (at) => {
    button.current?.focus({ preventScroll: true });
    setConfirm(null);
    setPointed((was) => ({ ...at, n: (was?.n ?? 0) + 1 }));
    setOpen(true);
  });
  const side = align === "left" ? "end" : "start";
  // A delete (or Cancel sending, which asks nothing) takes this row away with its ⋮, where the confirmation gives the
  // focus back: once the row is gone, the focus goes to the ⋮ of the message now in its place (the one before it at the
  // end), not to the page.
  const after = useRef<HTMLElement[]>([]);
  useEffect(() => () => {
    const next = after.current;
    if (next.length && focusLost()) next.find((el) => el.isConnected)?.focus({ preventScroll: true });
  }, []);
  // A file still on its way stops on both sides when its message is deleted (the engine's deleteMessage): the contact
  // keeps no copy of it, so the hint says what happens instead.
  const { transfer } = useTransfer(download?.file.id);
  const deleteHint = confirm === "everyone" ? <EveryoneHint group={group} peerPubKey={peerPubKey} /> : transfer?.state !== "transferring" ? t("chat.deleteMessageHint")
    : t(download?.sender === "me" ? "chat.deleteSendingFileHint" : "chat.deleteArrivingFileHint");
  const confirmed = confirm === "everyone" ? onDeleteForEveryone : onDelete;
  // The hint describes the confirmation and its Delete: the focus lands on Cancel, and a screen reader said only the
  // group's name and the button, never what the delete does to the other side.
  const hintId = useId();
  const trash = <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18" /><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /></svg>;

  return (
    <div ref={ref} className="relative self-center shrink-0">
      <button
        ref={button}
        type="button"
        data-testid="message-options"
        title={t("chat.message.options")}
        aria-label={t("chat.message.options")}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => { setPointed(undefined); setOpen((v) => !v); }}
        // Faint but always reachable by touch; on a pointer it waits for the message to be hovered. The pseudo-element takes
        // its 22 px to the 24 px a finger needs without moving the row, and on a phone to a thumb's 44 px: away from the
        // message, which is drawn over its own side. With the keyboard's focus it is whole at every width: faint, its ring was too.
        className={`relative p-1 rounded-full before:absolute before:-inset-px max-md:before:-inset-y-3 ${align === "left" ? "max-md:before:-start-[22px]" : "max-md:before:-end-[22px]"} before:content-[''] transition-all cursor-pointer hover:text-text-primary md:group-hover:opacity-100 focus-visible:opacity-100 ${
          open || confirm ? "text-text-primary opacity-100" : "text-text-muted max-md:opacity-40 md:opacity-0"
        }`}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="12" cy="5" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="12" cy="19" r="2" />
        </svg>
      </button>
      <Menu key={pointed?.n} open={open} onClose={() => setOpen(false)} anchorRef={ref} testId="message-menu" align={side} prefer="up" portal within={MESSAGE_LIST} at={pointed} focusFirst label={t("chat.message.options")}>
        {onReply && <MenuItem testId="message-reply" onClick={() => { setOpen(false); onReply(); }} icon={<ReplyGlyph />}>
          {t("chat.message.reply")}
        </MenuItem>}
        {onEdit && <MenuItem testId="message-edit" onClick={() => { setOpen(false); onEdit(); }} icon={<EditGlyph />}>
          {t("chat.message.edit")}
        </MenuItem>}
        {onReact && <MenuItem testId="message-react" onClick={() => { setOpen(false); onReact(); }} icon={<SmileIcon size={16} />}>
          {t("chat.reactions.react")}
        </MenuItem>}
        {onPin && <MenuItem testId="message-pin" onClick={() => { setOpen(false); onPin(); }} icon={<PinIcon active={pinned} size={16} />}>
          {pinned ? t("chat.pinned.unpin") : t("chat.pinned.pin")}
        </MenuItem>}
        {onSave && <MenuItem testId="message-save" onClick={() => { setOpen(false); onSave(); }} icon={<SavedIcon filled={saved} />}>
          {saved ? t("saved.unsave") : t("saved.save")}
        </MenuItem>}
        {onForward && <ForwardItem file={download?.file} sender={sender ?? "me"} onForward={() => { setOpen(false); onForward(); }} />}
        {onSelect && <MenuItem testId="message-select-start" onClick={() => { setOpen(false); onSelect(); }} icon={<SelectGlyph />}>
          {t("chat.forward.select")}
        </MenuItem>}
        {onRetry && <MenuItem testId="message-retry" onClick={() => { setOpen(false); onRetry(); }} icon={retryIcon}>
          {t("chat.message.retry")}
        </MenuItem>}
        {download && <DownloadItem file={download.file} name={download.name} sender={download.sender} onDone={() => setOpen(false)} />}
        {download?.mp3Name && <DownloadItem file={download.file} name={download.mp3Name} sender={download.sender} format="mp3" onDone={() => setOpen(false)} />}
        <MenuItem testId="message-details" onClick={() => { setOpen(false); onDetails(); }}
          icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 16v-4M12 8h.01" /></svg>}>
          {t("chat.message.details")}
        </MenuItem>
        {onCancelSend && <MenuItem testId="message-cancel-sending" danger onClick={() => { setOpen(false); after.current = neighbourOptions(ref.current); onCancelSend(); }} icon={cancelIcon}>
          {t("chat.message.cancelSending")}
        </MenuItem>}
        {onDelete && !onCancelSend && <MenuItem testId="message-delete" danger onClick={() => { setOpen(false); setConfirm("here"); }} icon={trash}>
          {t("chat.deleteMessage")}
        </MenuItem>}
        {onDeleteForEveryone && !onCancelSend && <MenuItem testId="message-delete-everyone" danger onClick={() => { setOpen(false); setConfirm("everyone"); }} icon={trash}>
          {t("chat.deleteForEveryone")}
        </MenuItem>}
      </Menu>
      {confirmed && (
        <Menu open={!!confirm} onClose={() => setConfirm(null)} anchorRef={ref} testId="message-delete-menu" align={side} prefer="up" portal within={MESSAGE_LIST} focusFirst label={t(confirm === "everyone" ? "chat.deleteForEveryone" : "chat.deleteMessage")} describedBy={hintId}>
          <div className="px-3 py-2 md:w-[210px]">
            <p id={hintId} className="m-0 mb-2 whitespace-normal text-[11px] leading-snug text-text-muted">{deleteHint}</p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {/* Rows of the menu: Cancel takes the focus as it opens (Enter at once never deletes), the arrow keys move. */}
              <button
                type="button"
                data-menu-item
                onClick={() => setConfirm(null)}
                className="px-2 py-0.5 rounded border border-border bg-surface-hover text-text-muted text-xs font-bold hover:text-text-secondary transition-colors cursor-pointer touch:min-h-11 touch:px-4"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                data-menu-item
                data-testid="message-delete-confirm"
                aria-describedby={hintId}
                onClick={() => {
                  setConfirm(null);
                  playCue("deleted", { chat });
                  after.current = neighbourOptions(ref.current);
                  confirmed();
                }}
                // Filled, as the other destructive confirmations: red on a pink fill read at 3.98:1 in the light theme.
                className="px-2 py-0.5 rounded border border-danger-fill bg-danger-fill text-white text-xs font-bold hover:bg-danger-fill/90 transition-colors cursor-pointer touch:min-h-11 touch:px-4"
              >
                {t("common.delete")}
              </button>
            </div>
          </div>
        </Menu>
      )}
    </div>
  );
}

/** What a bubble draws with: `reactionName`'s answers for the reactions it has, so a change of names redraws it. */
type BubbleViewProps = MessageBubbleProps & { names: string };

/**
 * A message's bubble, behind its own error boundary: one message that fails to draw never takes the chat down.
 *
 * A chat draws every one of its messages again on each change of its page (the engine's state, a delivery tick, a
 * name), and a long chat has thousands. So a bubble is drawn again only when what it shows changes: its message and
 * its quote by content (they are read again from storage, as new objects with the same data), the other values as
 * they are, and each callback only by whether it is there. The callbacks it gets call the latest ones given.
 */
export function MessageBubble(props: MessageBubbleProps) {
  const latest = useRef(props);
  // Set while drawing: `reactionName` is called while the bubble draws, with this very draw's props.
  latest.current = props;
  const stable = useMemo(() => ({
    onDelete: () => latest.current.onDelete?.(),
    onDeleteForEveryone: () => latest.current.onDeleteForEveryone?.(),
    onReply: () => latest.current.onReply?.(),
    onEdit: () => latest.current.onEdit?.(),
    onReact: (emoji: string) => latest.current.onReact?.(emoji),
    onForward: () => latest.current.onForward?.(),
    onPin: () => latest.current.onPin?.(),
    onSave: () => latest.current.onSave?.(),
    onSelect: () => latest.current.onSelect?.(),
    onOpenAuthor: () => latest.current.onOpenAuthor?.(),
    onToggle: () => latest.current.selection?.onToggle?.(),
    reactionName: (by: string) => latest.current.reactionName?.(by) ?? by.slice(0, 8),
  }), []);
  const { message, selection } = props;
  const needEscrowLookup =
    message.escrowProtocol === undefined &&
    message.card?.kind === "escrow" &&
    isPurePlsEscrowEnvelope(message);
  const legacyCardIngested = useEngineValue((s) => {
    if (!needEscrowLookup || !s?.escrows?.length) return false;
    const targetLinkId = props.linkId;
    const cardId = message.card?.id;
    return Boolean(
      cardId &&
        s.escrows.some((e) => (!targetLinkId || e.linkId === targetLinkId) && e.id === cardId),
    );
  });
  if (
    isHiddenPlsEscrowProtocolMessage(
      message,
      legacyCardIngested && message.card?.id ? new Set([message.card.id]) : undefined,
    )
  ) {
    return null;
  }
  // Only a message of mine without its own delivery state reads the contact's acknowledgement: one number per bubble.
  const acked = ackedBy(props);
  const names = message.reactions ? Object.keys(message.reactions).map(stable.reactionName).join("\n") : "";
  return (
    <SameBubble
      message={message} peerAck={acked ? message.timestamp : message.timestamp - 1}
      peerPubKey={props.peerPubKey} peerNick={props.peerNick} contactName={props.contactName} linkId={props.linkId} quote={props.quote} names={names}
      onDelete={props.onDelete && stable.onDelete} onDeleteForEveryone={props.onDeleteForEveryone && stable.onDeleteForEveryone} onReply={props.onReply && stable.onReply} onEdit={props.onEdit && stable.onEdit}
      onReact={props.onReact && stable.onReact} onForward={props.onForward && stable.onForward} onSelect={props.onSelect && stable.onSelect}
      onPin={props.onPin && stable.onPin} pinned={props.pinned} onSave={props.onSave && stable.onSave} saved={props.saved} author={props.author} onOpenAuthor={props.onOpenAuthor && stable.onOpenAuthor} payee={props.payee}
      reactionName={stable.reactionName} highlight={props.highlight} buttons={props.buttons} compactPress={props.compactPress}
      selection={selection && { selected: selection.selected, ...(selection.onToggle && { onToggle: stable.onToggle }) }}
    />
  );
}

const CALLBACKS = ["onDelete", "onDeleteForEveryone", "onReply", "onEdit", "onReact", "onForward", "onSelect", "onPin", "onSave", "onOpenAuthor"] as const;

/** What both comparisons below read alike: everything a bubble draws with but its acknowledgement and reactions' names. */
function sameShown(a: MessageBubbleProps, b: MessageBubbleProps): boolean {
  return a.peerPubKey === b.peerPubKey && a.payee === b.payee && a.peerNick === b.peerNick && a.contactName === b.contactName && a.linkId === b.linkId && a.highlight === b.highlight && !a.pinned === !b.pinned && !a.saved === !b.saved && !a.compactPress === !b.compactPress
    && CALLBACKS.every(name => !a[name] === !b[name])
    && !a.selection === !b.selection && a.selection?.selected === b.selection?.selected && !a.selection?.onToggle === !b.selection?.onToggle
    && sameValue(a.quote, b.quote) && sameValue(a.author, b.author) && sameValue(a.buttons, b.buttons) && sameValue(a.message, b.message);
}

/** The same bubble to draw: see `MessageBubble`. */
function sameBubble(a: BubbleViewProps, b: BubbleViewProps): boolean {
  return a.peerAck === b.peerAck && a.names === b.names && sameShown(a, b);
}

/** Whether the contact's acknowledgement covers this message of mine: what `MessageBubble` draws of `peerAck`. */
const ackedBy = ({ message, peerAck = 0 }: MessageBubbleProps) => message.sender === "me" && !message.delivery && peerAck >= message.timestamp;

/**
 * The same `MessageBubble` to draw again, for a list that keeps its rows from drawing when nothing of them changed
 * (`memo(MessageBubble, sameMessageRow)`). As `sameBubble`, callbacks only by whether they are there, so the list's
 * callbacks must do what the list says when called (one function for its life, or one closing over the row's values),
 * not what it said when the row was last drawn. `reactionName` by identity: the names it answers are drawn.
 */
export function sameMessageRow(a: MessageBubbleProps, b: MessageBubbleProps): boolean {
  return ackedBy(a) === ackedBy(b) && a.reactionName === b.reactionName && sameShown(a, b);
}

const SameBubble = memo(function SameBubble(props: BubbleViewProps) {
  const { message } = props;
  return (
    <MessageBoundary key={message.id} text={message.text} fromMe={message.sender === "me"}>
      <MessageBubbleView {...props} />
    </MessageBoundary>
  );
}, sameBubble);

function MessageBubbleView({ message, peerAck = 0, peerPubKey = "", peerNick = "", contactName, onDelete: deleteIt, onDeleteForEveryone: deleteForEveryoneIt, linkId, onReply: replyIt, quote, onEdit: editIt, onReact: reactIt, reactionName, onForward: forwardIt, onSelect: selectIt, onPin: pinIt, pinned, onSave: saveIt, saved, selection: choice, names, highlight, author, onOpenAuthor, payee, buttons, compactPress }: BubbleViewProps) {
  // A file of mine whose bytes did not go has the red mark, not ticks beside its "Not sent". While they move, the
  // message keeps its own mark: the bytes' progress is the file's to show (held files travel by hold/1, not files/3).
  // One whose copy into this device failed never left it: the red mark too, but nothing to send again.
  // So only a transfer that failed is read here: read while it moved, each step of its progress drew the whole
  // message again (its mark, reactions and menu), up to 20 a second.
  const failedTransfer = useTransferValue(message.sender === "me" ? message.file?.id : undefined, (transfer) => (transfer?.state === "failed" ? transfer : null));
  const fileRetry = !!message.file && canRetryFile(message.file, failedTransfer, servicesPlatform);
  const fileUnsent = !!message.file && fileNeverSent(failedTransfer);
  const fileFailed = fileRetry || fileUnsent;
  // One that never left is a row the page made alone: the engine has none to reply to, react to, pin, forward or delete
  // for everyone, save or choose for a forward, and would refuse each (React, Pin and Save with nothing said; a forward
  // with it in fails whole). In a choice it is drawn as a row that cannot be chosen.
  const selection = fileUnsent && choice ? { selected: choice.selected } : choice;
  // While the chat is choosing messages, a row is a checkbox: nothing else on it answers.
  const choosing = !!selection;
  const kept = choosing || fileUnsent;
  const onPin = kept ? undefined : pinIt, onSave = kept ? undefined : saveIt;
  const onDelete = choosing ? undefined : deleteIt, onDeleteForEveryone = kept ? undefined : deleteForEveryoneIt, onReply = kept ? undefined : replyIt, onEdit = choosing ? undefined : editIt;
  const onReact = kept ? undefined : reactIt, onForward = kept ? undefined : forwardIt, onSelect = kept ? undefined : selectIt;
  const { t, language, dir } = useI18n();
  const memberText = useMemberText();
  const chat = useCueChat();
  // Only what arrives while you watch moves; history is just there. A row is dated by this clock when it came, so one
  // well ahead of it came before the clock went back: history too, not a whole chat sliding in at each open.
  const [enter] = useState(() =>
    Math.abs(Date.now() - message.timestamp) < 5000
      ? message.sender === "me"
        ? "animate-bubble-in-right"
        : "animate-bubble-in-left"
      : "",
  );
  // A button press (WISP 406 · Message Buttons) reads "↩ Yes": its label is never a sum, a picture or a quote.
  const pressed = !!compactPress && isButtonPress(message);
  const drawnCard = showsCard(message.card) && message.card.kind !== "escrow";
  const money = useMemo(() => (message.paymentId || message.file || pressed || drawnCard ? null : findMoney(message.text)), [message.paymentId, message.file, pressed, drawnCard, message.text]);
  const [details, setDetails] = useState(false);
  // Its row stays in the page while its details are open, however many messages come meanwhile.
  useEffect(() => (details ? holdRow(message.id) : undefined), [details, message.id]);
  // An app card (WISP 405 § An app) in a 1:1 chat, where Apps shows; elsewhere its text, as an older app shows it. The
  // same rule (`appCardsShown`) says what its quote, the pinned bar, the chat list, Saved and the screen reader read.
  const appsOn = useAppsAvailable();
  const appCard = message.card?.kind === "app" && appCardsShown(linkId, appsOn) ? message.card : undefined;
  // Installed here: the card names the installed app, so its name for a screen reader does too (never the sender's).
  const cardApp = useInstalledApp(appCard?.ref);
  const rowRef = useRef<HTMLDivElement>(null);
  // A control of the message taken out by its own press (my reaction's chip taken back, the red mark sent again): the
  // focus stays on the message, so Tab goes on from it.
  useFocusKept(rowRef);
  // The message taken out of the chat by someone else (the contact's delete for everyone) while the focus is on it or
  // in what it opened (its ⋮ menu, the delete confirmation, the reaction bar, the details): the focus goes where a
  // delete of mine leaves it (`MessageMenu`), to the ⋮ of the message now in its place, not to the page. React's focus
  // events come through the portals the menus and the details are drawn in; the row is still in the page when its
  // layout effects end, and gone when its passive ones do.
  const holds = useRef<EventTarget | null>(null);
  const goneTo = useRef<HTMLElement[]>([]);
  useLayoutEffect(() => () => {
    if (holds.current && holds.current === document.activeElement) goneTo.current = neighbourOptions(rowRef.current);
  }, []);
  useEffect(() => () => {
    if (goneTo.current.length && focusLost()) goneTo.current.find((el) => el.isConnected)?.focus({ preventScroll: true });
  }, []);
  const openDetails = () => setDetails(true);
  // A plain double or triple click is the words' own: it selects a word or the line, as anywhere else. Ctrl+double
  // click (⌘ on a Mac) opens the details. On a control in the message (a file's Accept, Pause or Save, a player's
  // Play, a link) it is that control's: two quick clicks on a button do not open the details too.
  const detailsKey = (e: React.MouseEvent) => e.ctrlKey || e.metaKey;
  const detailsOnDoubleClick = (e: React.MouseEvent) => {
    if (!detailsKey(e) || !inRow(e as React.MouseEvent<HTMLElement>)) return;
    const control = (e.target as Element).closest("button, a, input, [role=button]");
    if (!control || !e.currentTarget.contains(control)) openDetails();
  };
  // What Copy under a long press copies: a message's own words, not a file's name, a payment's or a card's.
  const copyable = message.file || message.paymentId || pressed || drawnCard ? "" : message.text.trim();
  const optionsButton = () => rowRef.current?.querySelector<HTMLElement>("[data-testid=message-options]") ?? rowRef.current;
  const [copyNote, copy, closeCopyNote] = useMessageCopy(optionsButton);
  // The reactions' quick bar: from the React button or the ⋮ (`button`), or a long press (`press`, with Details under it).
  const [bar, setBar] = useState<"button" | "press" | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const reactRef = useRef<HTMLSpanElement>(null);
  // The button's bar opens at the button, which is in sight where it was clicked: from the bubble's edges, a bubble
  // taller than the list opened it out of sight. It lines up towards the bubble (the button is on the bubble's far
  // side); a long press's bar keeps the bubble's own edge.
  const barAlign = (bar === "button") === (message.sender === "me") ? "start" : "end";
  const press = useLongPress(onReact ? () => setBar("press") : onSelect ?? openDetails);
  // `names`: the names `reactionName` gives now, which can change while the function stays the same.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `names` is what `reactionName` answers
  const chips = useMemo(() => reactionChips(message.reactions, by => reactionName?.(by) ?? by.slice(0, 8), t("chat.reply.you")), [message.reactions, reactionName, t, names]);
  const swipe = useSwipeReply(onReply);
  // Both name the address they were for: an edit to another one asks again, and is read again.
  /** The picture link that could not be read or drawn. */
  const [failed, setFailed] = useState<string | null>(null);
  /** The picture link Show picture was pressed for: never another, even of the same host (each read says the chat is open). */
  const [revealed, setRevealed] = useState<string | null>(null);
  /** The picture link whose picture has loaded: until it has, its box keeps a placeholder's height. */
  const [pictureLoaded, setPictureLoaded] = useState<string | null>(null);
  const relayOnly = useEngineValue((state) => state?.settings.relayOnly === true);
  const isMe = message.sender === "me";
  const isSystem = message.sender === "system";
  const isAcked = isMe && (message.delivery ? message.delivery === "delivered" : peerAck >= message.timestamp);
  const inGroup = !!linkId?.startsWith("group:");
  // Mine, sent translated from this device: the original kept beside it. An edit changed the sent text, so the
  // original no longer goes with it.
  const sent = useSentOriginal(chat, message.id, translateEnabled() && isMe && !message.edit && !message.file && !message.paymentId);
  const [showingOriginal, setShowingOriginal] = useState(() => !!chat && showsOriginal(chat, message.id));
  const toggleOriginal = () => { const next = !showingOriginal; setShowingOriginal(next); if (chat) setShowsOriginal(chat, message.id, next); };
  // The original in place of the sent text, with its own mention places: the message's are the translation's.
  const original = sent && showingOriginal ? sent.original.trim() : undefined;
  const originalMarks = useMemo(() => original === undefined ? undefined : originalMentions(original, message.text, message.mentions), [original, message.text, message.mentions]);
  const shown = fileFailed ? "failed" as const : message.delivery;
  // A file waiting in a DHT-only chat waits for a live connection, not for the contact to be online.
  const live = waitsForLive(isMe && !fileFailed ? message : undefined, useDhtOnly(peerPubKey));
  /** Why a Send again, a Cancel sending or a Delete was refused (no storage to hold it, a file gone, limited mode): shown while the mark it came from stays. */
  const [refused, setRefused] = useState<{ problem: Problem; on: typeof shown } | null>(null);
  const refuse = (on: typeof shown) => (error: unknown) => setRefused({ problem: problemText(error, t), on });
  /**
   * A message that was not sent, sent again: its red mark, or its ⋮. It rejects with a full storage of the contact's,
   * which the red mark says itself (again, on a refused tap); any other refusal is said under the message.
   */
  const retry = async () => {
    setRefused(null);
    if (fileRetry) { await servicesPlatform!.retryFile!(message.file!.id).catch(refuse(shown)); return; }
    const link = engine.linkByPeer(peerPubKey);
    if (!link) return;
    await engine.call("retryMessage", { linkId: link.id, messageId: message.id }).catch((error: unknown) => {
      if (holdFull(error)) throw error;
      refuse(shown)(error);
    });
  };
  /** What waits to be sent, dropped: it never left, so the chat's own delete (the list forgets it too), with no confirmation. */
  const cancelSending = () => {
    playCue("deleted", { chat });
    setRefused(null);
    if (onDelete) { void Promise.resolve(onDelete()).catch(refuse(shown)); return; }
    const link = engine.linkByPeer(peerPubKey);
    if (link) void engine.call("deleteMessage", { linkId: link.id, messageId: message.id }).catch(refuse(shown));
  };
  /** Delete for everyone, confirmed: a refused one stays, with why under it, as a refused Send again. */
  const deleteForEveryone = onDeleteForEveryone && (() => {
    setRefused(null);
    void Promise.resolve(onDeleteForEveryone()).catch(refuse(shown));
  });
  /** Delete, confirmed: refused in limited mode, the message stays, mine or the contact's, with why under it. */
  const deleteHere = onDelete && (() => {
    setRefused(null);
    void Promise.resolve(onDelete()).catch(refuse(shown));
  });
  const refusal = refused && refused.on === shown && (
    <Notice problem={refused.problem} testId="message-retry-error" className="max-w-full px-1 pt-1 chat-text-note" />
  );
  // The ⋮ has no mark to say a full storage on: it is said under the message, as any other refusal.
  // A group's text that reached nobody (I had been removed when I wrote it) has nothing to send it again: only its file's bytes do.
  const noRetry = fileUnsent || (inGroup && !fileRetry);
  const sending = isMe && message.delivery === "waiting" ? { onCancelSend: cancelSending } : isMe && shown === "failed" && !noRetry ? { onRetry: () => void retry().catch(refuse(shown)) } : {};
  /** What the red mark sends again: nothing for a file that never left this device, nor for a group's text. */
  const markRetry = noRetry ? undefined : retry;
  // What the sender's clock said, never later than when the message came (WISP 400, requirement 10).
  const shownAt = shownTime(message);
  const time = clockTime(shownAt, language);
  const detected = failed === message.text.trim() || message.file || message.paymentId || pressed ? "text" : detectContentType(message.text);
  const linked = detected === "image" && !isSystem && !drawnCard && !appCard ? message.text.trim() : null;
  // Hide my IP from contacts: a picture link someone else chose is never read, as a contact's public profile pictures
  // are not (engine/publicProfiles.ts): its server would learn this device's address. It stays a link that says why.
  const hiddenIp = linked !== null && relayOnly && (!isMe || !!message.forwarded) && !needsNoClick(linked);
  const contentType = hiddenIp ? "text" : detected;
  // The picture this bubble shows, if it shows one (a card or a system line never does).
  const picture = hiddenIp ? null : linked;
  // Whether a picture waits for Show picture: a contact's, or a copy of one I forwarded (mine here, never asked for).
  const asks = picture !== null && (!isMe || !!message.forwarded) && revealed !== picture && !needsNoClick(picture);
  // No shell's policy lets the page load a picture from any address but the GIF sources': the app reads the others
  // itself, once asked (my own at once), and the bubble shows what came (lib/pictureLink.ts).
  const readHere = picture !== null && !autoLoads(picture) && !asks ? picture : null;
  const [pictureRead, setPictureRead] = useState<{ link: string; read: PictureRead } | null>(null);
  useEffect(() => {
    if (!readHere) return;
    let shown = true;
    void pictureLinkUrl(readHere).then((read) => {
      if (!shown) return;
      if (read) setPictureRead({ link: readHere, read });
      else setFailed(readHere);
    });
    return () => { shown = false; };
  }, [readHere]);
  // A contact's or member's plain text, read in the app's language where the chat translates (docs/AUTO-TRANSLATE.md
  // § UI): asked for once the bubble is near the screen. Never a picture, a card, money, a file or emoji alone.
  const plainText = !isMe && !isSystem && contentType === "text" && !pressed && !money && !message.file && !message.paymentId && !drawnCard && !appCard && !isOnlyEmojis(message.text);
  const translation = useTranslation(message, bubbleRef, plainText);
  const translatedText = translation && !translation.original ? translation.text : undefined;
  // Read before (the chat opened again, the row drawn again): in the first frame, so nothing above a remembered place
  // grows after the view went back there.
  const linkPicture = readHere === null ? undefined : pictureRead?.link === readHere ? pictureRead.read : pictureLinkRead(readHere);
  const pictureSrc = picture === null ? null : autoLoads(picture) ? picture : linkPicture?.url ?? null;
  const download = message.file && !isSystem
    ? {
      file: message.file, name: downloadName(message.file, message.timestamp), sender: isMe ? "me" as const : "peer" as const,
      ...(message.file.voice ? { mp3Name: downloadName(message.file, message.timestamp, "mp3") } : {}),
    }
    : undefined;
  const detailsPanel = details && (
    <MessageDetailsPanel message={message} linkId={linkId ?? (peerPubKey ? engine.linkByPeer(peerPubKey)?.id : undefined)}
      picture={contentType === "image"} onClose={() => setDetails(false)}
      returnFocus={optionsButton()} />
  );
  const onFocus = (e: React.FocusEvent) => { holds.current = e.target; };
  const rowProps = choosing ? {
    ref: rowRef, onFocus, "data-message-id": message.id, "data-selected": selection.selected || undefined,
    // A click anywhere on the row (a player's button included) chooses it or not; nothing inside it runs.
    onClickCapture: (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); selection.onToggle?.(); },
  } : {
    ref: rowRef, onFocus, onDoubleClick: detailsOnDoubleClick, ...mergeHandlers(press, swipe.handlers), "data-details-open": details || undefined, "data-message-id": message.id,
    // The second click of a Ctrl+double click would select a word of the message under the details.
    onMouseDown: (e: React.MouseEvent) => { if (e.detail > 1 && detailsKey(e)) e.preventDefault(); },
  };
  const selectBox = selection && (
    <span role="checkbox" aria-checked={selection.selected} aria-disabled={!selection.onToggle || undefined} aria-label={t("chat.forward.select")}
      data-testid="message-select" tabIndex={selection.onToggle ? 0 : -1}
      onKeyDown={(e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); selection.onToggle?.(); } }}
      className={`self-center shrink-0 w-5 h-5 me-2 rounded-full border-2 flex items-center justify-center ${selection.onToggle ? "cursor-pointer" : "invisible"} ${selection.selected ? "bg-accent border-accent text-on-accent" : "border-text-muted"}`}>
      {selection.selected && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12l5 5L20 7" /></svg>}
    </span>
  );

  // A payment of the contact's this app refused: the app's own line, centred as a call's, never a bubble of theirs.
  // From the values the mirror put on the row (lib/refusedLine.ts `shownRefusal`).
  const refusedPayment = shownRefusal(message);
  if (refusedPayment) {
    return (
      <div {...rowProps} data-message-row data-sender="system" className={`group flex items-center justify-center gap-1 mb-3.5 message-row-x system-row-x ${enter}`}>
        <div data-testid="refused-line" className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg chat-text-system bg-surface-alt/80 text-text-secondary ${details ? "outline-2 outline-accent outline-offset-2" : ""}`}>
          <span>{refusedLine(refusedPayment, t)}</span>
          <span className="text-text-muted text-[10px] whitespace-nowrap shrink-0">{time}</span>
        </div>
        {!choosing && <MessageMenu onDelete={onDelete} onDetails={openDetails} align="right" />}
        {detailsPanel}
      </div>
    );
  }

  if (isSystem && message.systemEvent?.type === "join") {
    const joiner = message.systemEvent.pubKey ?? "";
    // Both sides announce themselves (useChat.ts), so a 1:1 chat has two lines: mine says so, the contact's names
    // them as the chat does. Only a contact with no name yet is shown by a short key.
    const mine = !!joiner && !!peerPubKey && joiner !== peerPubKey;
    const name = mine ? "" : peerNick || message.nick || "";
    const pubKeyShort = joiner ? publicKeyLabel(joiner) : "";

    // The pill's tint is laid on the theme's surface, not on the wallpaper: through a see-through tint the light
    // wallpaper's pattern took the words and their time under 4.5:1 (3.7-4.4:1 in every light theme).
    return (
      <div {...rowProps} data-message-row data-sender="system" className={`group flex items-center justify-center gap-1 mb-3.5 message-row-x system-row-x ${enter}`}>
        <div data-testid="join-line" title={joiner || undefined} className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg chat-text-system bg-[color-mix(in_srgb,var(--color-blue-500)_10%,var(--color-surface))] text-link ${details ? "outline-2 outline-accent outline-offset-2" : ""}`}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
            <polyline points="10 17 15 12 10 7" />
            <line x1="15" y1="12" x2="3" y2="12" />
          </svg>
          {mine ? <span>{t("chat.youJoined")}</span> : (
            // A name of one long word breaks inside the line: unbroken, the centred line ran off both sides of a phone.
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {name ? <span className="font-semibold" dir="auto">{name}</span> : <span className="font-mono font-semibold">{pubKeyShort}</span>}
              {" "}{t("chat.joined")}
            </span>
          )}
          {/* Whole on one line: "02:11 م" split at its space when the text took two lines at 320 px. */}
          <span className="text-text-muted text-[10px] whitespace-nowrap shrink-0">{time}</span>
        </div>
        {!choosing && <MessageMenu onDelete={onDelete} onDetails={openDetails} align="right" />}
        {detailsPanel}
      </div>
    );
  }

  if (isSystem && message.callEvent) {
    const { type, hasVideo, duration } = message.callEvent;
    const isMissed = type === "call_missed" || type === "call_rejected" || type === "call_failed" || type === "call_unanswered";
    
    return (
      <div {...rowProps} data-message-row data-sender="system" className={`group flex items-center justify-center gap-1 mb-3.5 message-row-x system-row-x ${enter}`}>
        <div
          className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg chat-text-system ${
            isMissed
              ? "bg-danger/10 text-danger-ink"
              : "bg-surface-alt/80 text-text-secondary"
          } ${details ? "outline-2 outline-accent outline-offset-2" : ""}`}
        >
          <CallEventIcon type={type} hasVideo={hasVideo} />
          <span>{callEventText(t, type, hasVideo, callLineCount(message.callEvent)) ?? message.text}</span>
          {duration !== undefined && duration >= 1000 && (
            // Whole on one line: on a narrow phone the line breaks between its words, never inside the length.
            <span className="text-text-muted whitespace-nowrap">({formatCallLength(duration, t)})</span>
          )}
          <span className="text-text-muted text-[10px] whitespace-nowrap shrink-0">{time}</span>
        </div>
        {!choosing && <MessageMenu onDelete={onDelete} onDetails={openDetails} align="right" />}
        {detailsPanel}
      </div>
    );
  }

  // A 1:1 chat names the contact over their messages as its header does, plain: it said "~Botty" under a header of
  // "Botty". In a group the "~" marks the name a member gave themselves, which no contact name of yours replaces.
  const own = contactName ?? (message.nick || peerNick);
  const nick = own && !isMe && (!author || author.first) ? `${contactName === undefined ? "~" : ""}${own}` : "";
  // Isolated, as on a routine row (RoutineCard.tsx): in a right-to-left chat a Latin name read "Carol~".
  const nickRun = <bdi>{nick}</bdi>;
  const opensAuthor = !!author && !!onOpenAuthor && !choosing;
  const nameEl = nick ? (
    // A group member's name takes their colour (lib/memberColors.ts), and a tap on it opens who they are.
    // One line, cut with an ellipsis inside the bubble, the whole name in the tooltip (as a chat's row and header do):
    // a long one-word name ran past the bubble and off a phone's screen. The box that cuts it takes the name's own
    // direction (as the header and a reply's quote do), on the side the app's language puts it: in Arabic a Latin
    // name's ellipsis was on its left, where the name starts, and the bubble showed only its end.
    // A name that opens who they are is cut inside its button, not by the box around it: on a phone the button's ::before
    // takes a tap past its line (index.css `.message-nick-open`), which a cutting box would clip.
    <div data-testid="message-nick" data-key={author?.key} title={nick} dir={opensAuthor ? undefined : "auto"} className={`${author ? memberText(author.key) : "text-accent-hover"} chat-text-nick font-medium mb-[2px] min-w-0 ${opensAuthor ? "" : "truncate"} [text-align:match-parent]`}>
      {opensAuthor
        ? <button type="button" data-testid="message-nick-open" dir="auto" onClick={onOpenAuthor} onDoubleClick={e => e.stopPropagation()} aria-haspopup="dialog" className="message-nick-open relative block max-w-full cursor-pointer [text-align:match-parent] hover:underline"><span className="block truncate">{nickRun}</span></button>
        : nickRun}
    </div>
  ) : null;
  // The admin's mark beside their name, out of it: a member can take the admin's name, never this.
  const nickEl = nameEl && author?.admin ? <div className="flex items-center gap-1.5">{nameEl}<AdminMark testId="message-nick-admin" /></div> : nameEl;
  const menu = !choosing && (
    <MessageMenu onDelete={deleteHere} onDeleteForEveryone={isMe ? deleteForEveryone : undefined} group={inGroup} peerPubKey={peerPubKey} onDetails={openDetails} onReply={onReply} onEdit={isMe ? onEdit : undefined} onReact={onReact && (() => setBar("button"))} onPin={onPin} pinned={pinned} onSave={onSave} saved={saved}
      onForward={onForward} onSelect={onSelect} align={isMe ? "left" : "right"} download={download} sender={isMe ? "me" : "peer"} {...(isMe ? sending : {})} />
  );

  if (drawnCard || appCard) {
    // A bot's task or routine (WISP 405 · Status Cards), or an app a person opened or shared here: not a bubble but a
    // card of its own, standing for the text (its fallback). Updates are its normal life, so no "edited": when it last
    // changed, in the card.
    const card = message.card!;
    const time = <CardTime sent={shownTime(message)} changed={message.edit?.at} />;
    const marks = isMe ? <DeliveryStatus delivery={shown} acked={isAcked} onRetry={markRetry} live={live} group={inGroup} error={message.deliveryError} /> : undefined;
    const edge = card.kind === "task" ? STATUS_TONE[card.status].bar
      : card.kind !== "routine" ? undefined : card.state === "paused" ? "bg-text-muted" : card.lastRun?.result === "failed" ? "bg-danger" : undefined;
    return (
      <div
        {...rowProps}
        data-message-row data-card-row
        data-sender={isMe ? "me" : "peer"} data-member={isMe ? undefined : author?.key}
        className={`group flex items-start gap-1 ${isMe ? "justify-end" : "justify-start"} mb-3.5 message-row-x ${onReply ? "touch-pan-y" : ""} ${swipe.dx > 0 ? "overflow-x-clip" : ""} ${choosing ? `cursor-pointer ${selection.selected ? "bg-accent/10" : ""}` : ""} ${enter}`}
      >
        {selectBox}
        {choosing && isMe && <span className="flex-1" aria-hidden="true" />}
        {swipe.dx > 0 && (
          <span data-testid="swipe-reply-hint" aria-hidden="true" className="self-center shrink-0 text-text-muted" style={{ opacity: Math.min(1, swipe.dx / SWIPE_REPLY_PX) }}>
            <ReplyGlyph />
          </span>
        )}
        {isMe && onReact && <ReactAction anchorRef={reactRef} open={bar === "button"} onOpen={() => setBar(bar ? null : "button")} />}
        {isMe && onReply && <ReplyAction onReply={onReply} />}
        {isMe && menu}
        {!isMe && author && <SenderAvatar author={author} onOpen={choosing ? undefined : onOpenAuthor} />}
        {/* The name over the card, the card, its reactions under it: as wide as a wide bubble. */}
        <div className={`flex flex-col min-w-0 w-[min(420px,85%)] ${isMe ? "items-end" : "items-start"}`}>
          {/* A group member's name, over the first of a run of theirs; a 1:1 chat has one sender, and no name. */}
          {author && nickEl && <div className="max-w-full px-1">{nickEl}</div>}
          <ForwardedMark hops={message.forwarded} />
          <div
            ref={bubbleRef}
            data-message-card
            role="group"
            aria-label={appCard ? t("apps.card.label", { title: isolate(cardApp ? cardApp.title : appCard.title) }) : cardLabel(t, card as ShownCard)}
            className={`status-card-surface w-full text-text-primary ${details ? "outline-2 outline-accent outline-offset-2" : ""}`}
            style={swipe.dx > 0 ? { transform: `translateX(${swipe.offset}px)` } : undefined}
          >
            {/* A thin mark of its status at its start, inside the edge: a task's status colour; a routine only when its
                last run failed (red) or it is paused (muted), as ten routines going well need no colour each. */}
            {edge && <span aria-hidden="true" data-testid="status-card-edge" className={`absolute inset-y-2 start-1 w-[3px] rounded-full opacity-80 ${edge}`} />}
            {quote && <div className="px-2 pt-2"><ReplyQuote quote={quote} /></div>}
            {appCard
              // A contact with no name goes by what the chat calls them ("Contact · 1kwb54"); "Anonymous" is my own profile's word.
              ? <AppCardView card={appCard} mine={isMe} contact={contactName || peerNick || t("common.unnamedContact", { key: contactTag(peerPubKey) })} linkId={linkId!} peerKey={peerPubKey} time={time} marks={marks} />
              : <StatusCardView card={card as Exclude<ShownCard, import("@ghostly/core").EscrowCard>} time={time} marks={marks} end={message.edit?.at ?? message.timestamp} />}
          </div>
          {refusal}
          <ReactionChips chips={chips} onReact={onReact} align={isMe ? "end" : "start"} />
        </div>
        {!isMe && menu}
        {!isMe && onReply && <ReplyAction onReply={onReply} />}
        {!isMe && onReact && <ReactAction anchorRef={reactRef} open={bar === "button"} onOpen={() => setBar(bar ? null : "button")} />}
        {onReact && <ReactionBar open={!!bar} onClose={() => setBar(null)} anchorRef={bar === "button" ? reactRef : bubbleRef} current={myReaction(message.reactions)} onReact={onReact}
          align={barAlign} onDetails={bar === "press" ? openDetails : undefined} onSelect={bar === "press" ? onSelect : undefined} />}
        {detailsPanel}
      </div>
    );
  }

  const bigEmoji = contentType === "text" && !pressed && isOnlyEmojis(message.text);
  // A message with buttons and no view from the chat (a chat that takes no replies): shown, none of them answers.
  const buttonsView = message.card?.kind === "buttons" ? buttons ?? { card: message.card, open: false } : undefined;

  // The float and its gap follow the text beside them (the body's `dir="auto"`), what is inside the app's: on one box,
  // an Arabic message in the English app floated the time to its left with the gap on the far side, the time touching it.
  // A question's buttons marked or closed by its bot is its normal life, not an edit to point out; a new text is.
  const edit = message.edit && (!buttonsView || !!message.edit.history?.length) ? message.edit : undefined;
  const timestampEl = (
    <span className="msg-meta flex float-end relative top-[4px] ms-[8px] select-none">
      <span dir={dir} className="inline-flex items-center gap-[3px]">
        {edit && <EditedMark edit={edit} group={linkId?.startsWith("group:")} />}
        <span data-testid="message-time" data-at={shownAt} className="text-[11px] leading-none text-text-primary/65">
          {time}
        </span>
        {isMe && <DeliveryStatus delivery={shown} acked={isAcked} onRetry={markRetry} live={live} group={inGroup} error={message.deliveryError} />}
      </span>
    </span>
  );

  return (
    <div
      {...rowProps}
      data-message-row
      data-sender={isMe ? "me" : "peer"} data-member={isMe ? undefined : author?.key}
      className={`group flex items-start gap-1 ${isMe ? "justify-end" : "justify-start"} mb-3.5 message-row-x ${onReply ? "touch-pan-y" : ""} ${swipe.dx > 0 ? "overflow-x-clip" : ""} ${choosing ? `cursor-pointer ${selection.selected ? "bg-accent/10" : ""}` : ""} ${enter}`}
    >
      {selectBox}
      {/* The checkbox at the start, the message at its side of the line. */}
      {choosing && isMe && <span className="flex-1" aria-hidden="true" />}
      {swipe.dx > 0 && (
        // What letting go does, uncovered as the message moves.
        <span data-testid="swipe-reply-hint" aria-hidden="true" className="self-center shrink-0 text-text-muted" style={{ opacity: Math.min(1, swipe.dx / SWIPE_REPLY_PX) }}>
          <ReplyGlyph />
        </span>
      )}
      {isMe && onReact && <ReactAction anchorRef={reactRef} open={bar === "button"} onOpen={() => setBar(bar ? null : "button")} />}
      {isMe && onReply && <ReplyAction onReply={onReply} />}
      {isMe && !choosing && <MessageMenu onDelete={deleteHere} onDeleteForEveryone={deleteForEveryone} group={inGroup} peerPubKey={peerPubKey} onDetails={openDetails} onReply={onReply} onEdit={onEdit} onReact={onReact && (() => setBar("button"))} onPin={onPin} pinned={pinned} onSave={onSave} saved={saved} onForward={onForward} onSelect={onSelect} align="left" download={download} sender="me" {...sending} />}
      {/* A group member's picture at the start of the line (the reading direction's), or its empty place. */}
      {!isMe && author && <SenderAvatar author={author} onOpen={choosing ? undefined : onOpenAuthor} />}
      {/* The bubble, and its reactions under it. */}
      <div className={`flex flex-col min-w-0 max-w-[85%] ${isMe ? "items-end" : "items-start"}`}>
      {/* Bubbles take the theme's colours; what is inside reads on either one (see e2e/web/bubble-contrast.spec.ts). */}
      <div
        ref={bubbleRef}
        data-message-bubble
        className={`relative max-w-full min-w-[80px] ${
          isMe
            ? "rounded-ss-[7.5px] rounded-es-[7.5px] rounded-ee-[7.5px]"
            : "rounded-se-[7.5px] rounded-es-[7.5px] rounded-ee-[7.5px]"
        } ${
          contentType === "image"
            ? "p-[3px] pb-[3px]"
            : "px-[9px] pt-[6px] pb-[8px]"
        } ${
          isMe
            ? "bg-sent-bg text-text-primary"
            : "bg-received-bg text-text-primary"
        } ${details ? "outline-2 outline-accent outline-offset-2" : ""}`}
        style={{
          boxShadow: "0 1px 0.5px rgba(11,20,26,0.13)",
          ...(swipe.dx > 0 && { transform: `translateX(${swipe.offset}px)` }),
        }}
      >
        <TailSvg side={isMe ? "right" : "left"} />
        {/* In a group, the name is over the first message of a run only. */}
        {nickEl}

        {message.unconfirmed && !isMe && <UnconfirmedMark />}
        <ForwardedMark hops={message.forwarded} />
        {quote && !pressed && <ReplyQuote quote={quote} />}

        {pressed ? (
          <div className="clearfix">
            <ButtonPress label={message.text} targetId={quote?.targetId} />
            {timestampEl}
          </div>
        ) : message.paymentId ? (
          <div className="clearfix">
            {/* Whom a payment of mine went to is the chat's contact; my own name is over mine in a group. */}
            <PaymentBubble paymentId={message.paymentId} peerPubKey={peerPubKey} fallbackText={message.text} mine={isMe} contact={(isMe ? contactName : own) || undefined} arrivedAt={message.timestamp} />
            {timestampEl}
          </div>
        ) : message.file?.voice ? (
          <div className="clearfix">
            <VoiceBubble file={{ ...message.file, voice: message.file.voice }} sender={isMe ? "me" : "peer"} peerName={message.nick || peerNick || undefined} timestamp={message.timestamp} />
            {timestampEl}
          </div>
        ) : message.file && isPlayableVideoType(message.file.mime) ? (
          <div className="clearfix">
            <VideoBubble file={message.file} sender={isMe ? "me" : "peer"} peerName={message.nick || peerNick || undefined} />
            {timestampEl}
          </div>
        ) : message.file && isPlayableAudioType(message.file.mime) ? (
          <div className="clearfix">
            <AudioBubble file={message.file} sender={isMe ? "me" : "peer"} peerName={message.nick || peerNick || undefined} highlight={highlight} />
            {timestampEl}
          </div>
        ) : message.file ? (
          <div className="clearfix">
            <FileBubble file={message.file} peerName={message.nick || peerNick || undefined} highlight={highlight} />
            {timestampEl}
          </div>
        ) : money ? (
          <div className="clearfix">
            <InvoiceBubble money={money} mine={isMe} peerPubKey={peerPubKey} payee={payee} />
            {timestampEl}
          </div>
        ) : asks ? (
          // Loading a picture tells its server this device's address: from anywhere but the GIF sources,
          // a contact's picture waits for a click.
          <div className="clearfix">
            <button type="button" data-testid="image-reveal" onClick={() => setRevealed(picture)}
              className="tap-target chat-text-link text-link underline decoration-dotted cursor-pointer break-all text-start">
              {t("chat.showPicture", { host: hostOf(message.text.trim()) })}
            </button>
            {timestampEl}
          </div>
        ) : contentType === "image" ? (
          <div className="relative">
            {/* A link says nothing of its picture's size: a placeholder 120 px high (as high as most GIFs and photos are
                at least, shown here) until it loads, so it grows less when it does. */}
            {pictureSrc ? (
              <img
                src={pictureSrc}
                alt=""
                data-testid="picture-link"
                className={`rounded-[4px] max-w-[min(330px,72vw)] min-w-[120px] max-h-[330px] object-contain block ${pictureLoaded === message.text.trim() ? "" : linkPicture ? "bg-black/10" : "min-h-[120px] bg-black/10"}`}
                style={{ ...(linkPicture && linkPictureBox(linkPicture)), ...(isWaybackGif(message.text.trim()) && { imageRendering: "pixelated" }) }}
                loading="lazy"
                onLoad={() => setPictureLoaded(message.text.trim())}
                onError={() => setFailed(message.text.trim())}
              />
            ) : (
              // Being read: the placeholder a picture has until it loads.
              <div data-testid="picture-link-reading" aria-busy="true" className="rounded-[4px] w-[120px] h-[120px] bg-black/10" />
            )}
            <span data-picture-time className="absolute bottom-[4px] end-[6px] inline-flex items-center gap-[3px] bg-[rgba(11,20,26,0.55)] rounded-full px-[6px] py-[3px]">
              {edit && <EditedMark edit={edit} group={linkId?.startsWith("group:")} onPicture />}
              <span className="text-[11px] leading-none text-[hsla(0,0%,100%,0.9)]">
                {time}
              </span>
              {isMe && <DeliveryStatus delivery={shown} acked={isAcked} onRetry={markRetry} live={live} group={inGroup} error={message.deliveryError} onPicture />}
            </span>
          </div>
        ) : bigEmoji ? (
          <div className="clearfix">
            <span className="chat-text-emoji block text-center py-[2px]">
              {message.text}
            </span>
            {timestampEl}
          </div>
        ) : (
          // What was written reads in its own direction (an English message in the Arabic app left to right, an Arabic
          // one in the English app right to left), with the time at its end; the cards and the time keep the app's.
          <div className="clearfix" dir="auto" data-testid="message-body">
            {/* A translation's words are its own: the original's mentions do not fall on them. */}
            <RichText testId="message-text" text={translatedText ?? original ?? message.text} sentAt={shownAt} mentions={translatedText !== undefined ? undefined : original !== undefined ? originalMarks : message.mentions} highlight={highlight} className="chat-text-message wrap-break-word whitespace-pre-wrap" />
            {translation && <TranslatedMark translation={translation} />}
            {hiddenIp && <span data-testid="picture-hidden-ip" className="block text-[12px] text-text-secondary">{t("chat.pictureHiddenIp")}</span>}
            {/* No box of its own: with no card the time still floats beside the last line of text. */}
            <div dir={dir} className="contents">
              <EntityCards text={message.text} mine={isMe} forwarded={!!message.forwarded} from={message.nick || peerNick || undefined} peerPubKey={peerPubKey} />
              <MessageLinkCards text={message.text} preview={message.preview} />
            </div>
            {sent && <SentTranslationLine sent={sent} showing={showingOriginal} onToggle={toggleOriginal} />}
            {timestampEl}
          </div>
        )}
      </div>
      {buttonsView && <MessageButtons view={buttonsView} messageId={message.id} linkId={linkId ?? (peerPubKey ? engine.linkByPeer(peerPubKey)?.id : undefined)} />}
      {refusal}
      <MessageCopyNote note={copyNote} onClose={closeCopyNote} />
      <ReactionChips chips={chips} onReact={onReact} align={isMe ? "end" : "start"} />
      </div>
      {!isMe && !choosing && <MessageMenu onDelete={deleteHere} onDetails={openDetails} onReply={onReply} onReact={onReact && (() => setBar("button"))} onPin={onPin} pinned={pinned} onSave={onSave} saved={saved} onForward={onForward} onSelect={onSelect} align="right" download={download} sender="peer" />}
      {!isMe && onReply && <ReplyAction onReply={onReply} />}
      {!isMe && onReact && <ReactAction anchorRef={reactRef} open={bar === "button"} onOpen={() => setBar(bar ? null : "button")} />}
      {onReact && <ReactionBar open={!!bar} onClose={() => setBar(null)} anchorRef={bar === "button" ? reactRef : bubbleRef} current={myReaction(message.reactions)} onReact={onReact}
        align={barAlign} onDetails={bar === "press" ? openDetails : undefined} onSelect={bar === "press" ? onSelect : undefined}
        onCopy={bar === "press" && copyable ? () => copy(copyable) : undefined}
        onCopyOriginal={bar === "press" && copyable && sent ? () => copy(sent.original.trim()) : undefined} />}
      {detailsPanel}
    </div>
  );
}
