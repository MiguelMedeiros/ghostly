import { replySnippet, type StatusCard } from "@ghostly/core";
import { replyRef, replyTo, type ReplyTarget } from "@ghostly/browser/shared/replies";
import type { MessageReply } from "@ghostly/browser/shared/types";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { sharedRows, sharedTail } from "./chatRows";
import { revealMessage } from "../hooks/useRowWindow";
import { reducedMotion } from "./motion";
import { filePreview, previewText } from "./chatList";
import { appCardLine, cardLine, plsEscrowPreviewLine, showsCard } from "./statusCards";
import type { ChatFile, ChatMessage } from "./types";
import { englishT, type Translate } from "../locales/translate";

/*
 * Replies in the chat's view (WISP 400 § Replies): which message a reply's quote stands for, and how it reads.
 */

/**
 * - `found`: the original is in this chat; the quote shows it as it is here, and a tap goes to it.
 * - `deleted`: it was here when the reply came, and is gone.
 * - `unverified`: it is not here; the line is only what the replier's app said.
 * - `missing`: it is not here, and nothing came with the reply but its id (a reply over the DHT).
 * - `loading`: the engine found it (`messageId`) but it is not here yet: the chat's older messages have not come in
 *   (just started, the engine's history not in). The line is what the reply carries until they do.
 */
export type QuoteState = "found" | "deleted" | "unverified" | "missing" | "loading";

export interface QuoteView {
  state: QuoteState;
  /** Who wrote the original, as this chat names them; absent when nothing says. */
  name?: string;
  /** A line of it; empty when there is none to show. */
  snippet: string;
  /** Mine: the quote takes my colour. */
  mine: boolean;
  /** A group member's original, not mine: its author's key, whose colour the name takes (lib/memberColors.ts). */
  member?: string;
  /** The original's row, to scroll to. */
  targetId?: string;
}

/** What a quote needs of a message: the UI's copy of a paired chat's, or a group's row as the engine keeps it. */
export type Quotable = ReplyTarget & { sender: string; text: string; member?: string; card?: StatusCard; file?: ChatFile } & Partial<Pick<ChatMessage, "escrowProtocol" | "edit" | "timestamp">>;

/**
 * A message's line where it is quoted or pinned: its text's, a bot's card's title (the text is only its fallback), or
 * a voice message's or a video's line in the reader's language (its text is kept in English, `fileMessageText`). An
 * app card's line only where the chat's bubbles draw it as a card (`appCards`: `appCardsShown`), its text elsewhere.
 * `installed`: the installed apps as a page that subscribes to them has them (`useInstalledApps`), so the line changes
 * when the card's does; none, the list as last read. An escrow's protocol line, which the chat hides, by the chat list's
 * name for it (`plsEscrowPreviewLine`), never its frame: a contact's pin or reply may name one.
 */
export function messageSnippet(message: { text: string; card?: StatusCard; file?: ChatFile } & Partial<Pick<ChatMessage, "escrowProtocol" | "edit" | "timestamp">>, t: Translate = englishT, appCards = false, installed?: readonly InstalledAppView[] | null): string {
  const escrow = plsEscrowPreviewLine(message, t("chat.preview.escrow"));
  if (escrow) return replySnippet(escrow);
  if (showsCard(message.card)) return replySnippet(cardLine(message.card));
  return replySnippet(appCardLine(message.card, appCards, t, installed) ?? filePreview(message.file, t) ?? plainLine(message.text, t));
}

/** A picture sent inline: `replySnippet` names it, its data is no line to read. */
const INLINE_PICTURE = /^data:image\//i;

/**
 * A text as the chat list reads it (`previewText`): markdown markers and a link's address gone, spoilers covered, a link
 * whose words look like another address shown by where it goes. Only what this side draws: the line a reply sends
 * (`replyTo` in shared/replies) is the core's `replySnippet` of the text, as before.
 */
const plainLine = (text: string, t: Translate): string => INLINE_PICTURE.test(text.trimStart()) ? text : previewText(text, t);

/** A line a reply carried (`r.s`, from any app's version) as this side draws it: plain, as an original here reads. */
const wireLine = (snippet: string, t: Translate): string => snippet && replySnippet(plainLine(snippet, t));

/**
 * A chat's messages by their id here and by the id a reply names (`replyRef`). `partial`: its older messages are not
 * all here yet (a session read without them, `older` in lib/storage), so one missing may only be not loaded.
 */
export interface ReplyIndex { byId: Map<string, Quotable>; byRef: Map<string, Quotable>; partial?: boolean }

export function replyIndex(messages: readonly Quotable[], group = false, partial = false): ReplyIndex {
  const byId = new Map<string, Quotable>(), byRef = new Map<string, Quotable>();
  for (const message of messages) {
    byId.set(message.id, message);
    const ref = replyRef(message, group);
    if (ref && !byRef.has(ref)) byRef.set(ref, message);
  }
  return { byId, byRef, ...(partial && { partial }) };
}

/**
 * `replyIndex` for one chat's list as it changes, for the page that shows it (it gets a new list with each message). Its
 * rows keep their objects from one list to the next, but for the newest ones (`withWhole` in lib/storage), so only the
 * rows from the first that differs are read: a message arriving in a chat of thousands costs what it does in a short
 * one. So does a text I just sent taking its wire id in its row's place (`me_<time>`, which no reply can name, becomes
 * `me_<wire id>`), and a row of a list as long changing (a reaction on an old message): the rows after it, the same, are
 * not read either. Any other list with a row gone, moved or named otherwise is read whole. An index it gave before
 * shares its maps and sees the rows that came since: it is for the list being drawn.
 */
export function replyIndexer(group = false): (messages: readonly Quotable[], partial?: boolean) => ReplyIndex {
  let list: readonly Quotable[] = [];
  let maps: ReplyIndex = { byId: new Map(), byRef: new Map() };
  return (messages, partial = false) => {
    const same = sharedRows(list, messages);
    // A list as long as the one before: the rows after the last that differs are in their place, as indexed.
    const end = messages.length === list.length ? list.length - sharedTail(list, messages) : list.length;
    let kept = messages.length >= list.length;
    for (let i = same; kept && i < end; i++) {
      const was = list[i], now = messages[i], ref = replyRef(now, group);
      kept = was.id === now.id ? replyRef(was, group) === ref : !replyRef(was, group) && !maps.byId.has(now.id) && !(ref && maps.byRef.has(ref));
    }
    if (kept) {
      for (let i = same; i < end + messages.length - list.length; i++) {
        const message = messages[i], was = list[i], ref = replyRef(message, group), inPlace = was?.id === message.id;
        if (was && !inPlace) maps.byId.delete(was.id);
        maps.byId.set(message.id, message);
        // The first row with a ref holds it, as `replyIndex` has it: a row in its place takes over only what it held.
        if (ref && (inPlace ? maps.byRef.get(ref) === was : !maps.byRef.has(ref))) maps.byRef.set(ref, message);
      }
    } else maps = replyIndex(messages, group);
    list = messages;
    return { byId: maps.byId, byRef: maps.byRef, ...(partial && { partial }) };
  };
}

/** The id a reply to this message names; none when it cannot be replied to (a notice, a group payment line). */
export function replyTarget(message: Quotable & Pick<ChatMessage, "systemEvent" | "callEvent">, group = false): string | undefined {
  if (message.sender === "system" || message.systemEvent || message.callEvent) return undefined;
  return replyRef(message, group);
}

/**
 * A reply to `original` as the sender's own copy of a file keeps it, the way the engine keeps a reply sent here
 * (`replyTo` in shared/replies): found, since it is here. None when it cannot be replied to.
 */
export function sentReply(original: Quotable, group = false): MessageReply | undefined {
  const ref = replyRef(original, group);
  return ref ? replyTo(original, ref) : undefined;
}

/**
 * The message a composer answers, as the chat has it now: an edit's new text, or none once it is gone (deleted here or
 * for everyone), so the bar never shows words the chat no longer holds and Send carries no reply to them.
 */
export function heldOriginal<T extends Quotable>(held: T, index: ReplyIndex, group = false): T | undefined {
  const ref = replyRef(held, group);
  return (index.byId.get(held.id) ?? (ref ? index.byRef.get(ref) : undefined)) as T | undefined;
}

/** Who wrote a message or an original, as the page names people: me, the contact, a member. */
export type NameOf = (from: "me" | "peer" | undefined, member?: string) => string | undefined;

/**
 * The quote a reply shows. The original found here wins over what the wire said about it. `appCards`: the chat draws
 * an app card as a card (`appCardsShown`), so its quote reads as one too, naming an installed app from `installed`
 * (`messageSnippet`).
 */
export function quoteFor(reply: MessageReply, index: ReplyIndex, nameOf: NameOf, t: Translate = englishT, appCards = false, installed?: readonly InstalledAppView[] | null): QuoteView {
  const original = (reply.messageId ? index.byId.get(reply.messageId) : undefined) ?? index.byRef.get(reply.id);
  if (original) {
    const from = original.sender === "me" ? "me" : "peer";
    const member = from === "peer" ? original.member ?? reply.member : undefined;
    // A button press quotes the question as the presser answered it, even if its bot changed it after (WISP 406 · Message Buttons):
    // only when the engine found the question as the press came (`messageId`), so that line is its own. One that came
    // before its original kept the wire's line, which is only what the replier said: the original here wins.
    const snippet = reply.button && reply.messageId && reply.snippet ? wireLine(reply.snippet, t) : messageSnippet(original, t, appCards, installed);
    return { state: "found", name: nameOf(from, original.member ?? reply.member), snippet, mine: from === "me", targetId: original.id, ...(member && { member }) };
  }
  const name = reply.from ? nameOf(reply.from, reply.member) : undefined;
  // Not deleted while the older messages are still on their way: it may be among them. Only a reply the engine found
  // its original for (`messageId`, `resolveReply` reads the whole chat): one with none was not found, so its line is
  // the replier's word and says so at once, older messages here or not.
  const state: QuoteState = reply.messageId ? index.partial ? "loading" : "deleted" : reply.snippet ? "unverified" : "missing";
  const member = reply.from === "peer" ? reply.member : undefined;
  return { state, name, snippet: state === "unverified" || state === "loading" ? wireLine(reply.snippet, t) : "", mine: reply.from === "me", ...(member && { member }) };
}

/** How long a message a quote jumped to stays marked. */
export const REPLY_FLASH_MS = 1600;

/** Fired on a row just before a jump scrolls to it, for the list to follow it there (useChatScroll). */
export const JUMP_EVENT = "ghostly:jump-to-message";

/**
 * Whether a jump to this row glides there. Not when the person asked for less motion, nor far away (a search's match a
 * thousand messages up): a smooth scroll that long takes seconds, so it goes at once.
 */
export function jumpGlides(row: Element): boolean {
  return !reducedMotion() && Math.abs(row.getBoundingClientRect().top) <= 3 * window.innerHeight;
}

/**
 * Scrolls a message into the middle of the chat and marks it for a moment (`data-reply-flash`). False when it is not
 * in the page (a history never holds more than what is loaded, which is all of it).
 */
export function jumpToMessage(id: string, root: ParentNode = document): boolean {
  const row = [...root.querySelectorAll<HTMLElement>("[data-message-id]")].find(el => el.dataset.messageId === id);
  if (!row) return false;
  row.dispatchEvent(new Event(JUMP_EVENT, { bubbles: true }));
  row.scrollIntoView?.({ block: "center", behavior: jumpGlides(row) ? "smooth" : "auto" });
  row.removeAttribute("data-reply-flash");
  // A second jump while it is still marked starts the mark again.
  void row.offsetWidth;
  row.setAttribute("data-reply-flash", "");
  const timer = Number(row.dataset.replyFlashTimer);
  if (timer) clearTimeout(timer);
  row.dataset.replyFlashTimer = String(setTimeout(() => { row.removeAttribute("data-reply-flash"); delete row.dataset.replyFlashTimer; }, REPLY_FLASH_MS));
  return true;
}

/**
 * Goes to a status card's message (a row of the Tasks panel, a card of the Tasks board) and puts the focus on the card.
 * In a long chat its row may not be in the page (useRowWindow): the rows around it first, then go. False when no open
 * chat has it.
 */
export function jumpToCard(messageId: string): boolean {
  const land = () => {
    if (!jumpToMessage(messageId)) return false;
    const row = [...document.querySelectorAll<HTMLElement>("[data-message-id]")].find((el) => el.dataset.messageId === messageId);
    row?.querySelector<HTMLElement>("[data-testid=status-card-toggle]")?.focus({ preventScroll: true });
    return true;
  };
  if (land()) return true;
  if (!revealMessage(messageId)) return false;
  requestAnimationFrame(land);
  return true;
}

/**
 * Goes to the message a reply answers. Not in the page (a long chat has a window of its rows, useRowWindow): the rows
 * around it first, and again. False when it is not in this chat.
 */
export function jumpToQuoted(targetId: string | undefined): boolean {
  return !!targetId && (jumpToMessage(targetId) || (revealMessage(targetId) && jumpToMessage(targetId)));
}
