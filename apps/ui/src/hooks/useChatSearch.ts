import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { isLetterKey } from "../lib/appCommands";
import { searchable, searchMessages, shownText, type Searchable } from "../lib/chatSearch";
import { jumpToMessage } from "../lib/replies";
import type { Translate } from "../locales/translate";
import type { ChatMessage } from "../lib/types";
import { revealMessage } from "./useRowWindow";
import { useShownTranslations } from "./useTranslation";
import { useIsLocked } from "../contexts/LockScreenContext";
import { modalOpen } from "./useAppCommands";

/** How long typing rests before the chat is searched: a long chat is searched once per pause, not once per key. */
export const SEARCH_DEBOUNCE_MS = 150;

/** Scrolls to a message and marks it, as a quote's tap does, bringing the rows around it in first when it is not in the page. */
function jump(id: string) {
  if (!jumpToMessage(id) && revealMessage(id)) jumpToMessage(id);
}

/**
 * Jumps to a message and puts the keyboard's focus on its row, a stop of its own only while it holds that focus: Tab goes
 * on from there into its buttons. Not in the page: the rows around it first, then go.
 */
function land(id: string) {
  const focus = () => {
    if (!jumpToMessage(id)) return false;
    const row = [...document.querySelectorAll<HTMLElement>("[data-message-id]")].find((el) => el.dataset.messageId === id);
    if (!row) return false;
    if (!row.hasAttribute("tabindex")) {
      row.tabIndex = -1;
      row.addEventListener("blur", () => row.removeAttribute("tabindex"), { once: true });
    }
    row.focus({ preventScroll: true });
    return true;
  };
  if (!focus() && revealMessage(id)) requestAnimationFrame(focus);
}

/**
 * Where a match no longer among `now` stood in it: the place of the first one older than it (`before`, newest first, as
 * the matches were while it was among them) that still is, or the end. Matches that came since are newer, before it.
 * -1 when it was never among `before`.
 */
function placeOf(id: string, before: readonly string[], now: readonly string[]): number {
  const was = before.indexOf(id);
  if (was < 0) return -1;
  for (let i = was + 1; i < before.length; i++) {
    const at = now.indexOf(before[i]);
    if (at >= 0) return at;
  }
  return now.length;
}

/**
 * Search inside a chat (apps/ui/src/lib/chatSearch.ts): its messages as this device keeps them, never the page's text, so a
 * chat of thousands of messages answers as fast as a short one. Ctrl/Cmd+F opens it while `active` (the chat on
 * screen), Escape in its field closes it, another chat closes it. The newest match comes first; `older` and `newer`
 * go through the rest, round, each one scrolled to and marked. Put away (Escape, ✕), it gives the focus back to what had
 * it as it opened (the composer, for Ctrl/Cmd+F there), or to `returnFocus` (the chat's ⋮, whose row went with its menu).
 */
export function useChatSearch({ messages, chat, active, t, returnFocus }: { messages: readonly ChatMessage[]; chat: string; active: boolean; t?: Translate; returnFocus?: RefObject<HTMLElement | null> }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [pick, setPick] = useState<{ term: string; id: string | null }>({ term: "", id: null });
  const inputRef = useRef<HTMLInputElement>(null);
  /** What had the focus as the search opened, to have it back: not a menu's row (it goes with the menu), not the bar. */
  const before = useRef<HTMLElement | null>(null);
  // Behind the lock screen the chat stays mounted: Ctrl/Cmd+F typed there is the lock screen's, not the chat's.
  const locked = useIsLocked();

  const close = useCallback(() => { setOpen(false); setQuery(""); setTerm(""); setPick({ term: "", id: null }); }, []);
  const show = useCallback(() => {
    const at = document.activeElement;
    const bar = inputRef.current?.closest("[data-testid=chat-search]");
    if (!bar?.contains(at)) before.current = at instanceof HTMLElement && at !== document.body && !at.closest("[data-menu]") ? at : null;
    // Already open: back to its field, the words in it chosen, so typing replaces them.
    const field = inputRef.current;
    if (field) { field.focus(); field.select(); return; }
    setOpen(true);
    // The new field takes the focus as it mounts (autoFocus); the frame after only makes sure. Choosing its words there
    // chose the keys typed meanwhile (a late frame on a busy phone), and the next key replaced them.
    requestAnimationFrame(() => { if (document.activeElement !== inputRef.current) inputRef.current?.focus(); });
  }, []);

  /**
   * Closed by the person (Escape, ✕): the focus goes back where it was, so the keys go on from there. Before, it fell to
   * the page. Focus that went somewhere else meanwhile (a click in the chat) stays there.
   */
  const dismiss = () => {
    const at = document.activeElement;
    const inside = !at || at === document.body || !!inputRef.current?.closest("[data-testid=chat-search]")?.contains(at);
    close();
    if (!inside) return;
    const back = before.current?.isConnected ? before.current : returnFocus?.current;
    before.current = null;
    back?.focus({ preventScroll: true });
  };

  // Another chat: closed, the focus left alone (the chat that opens decides). `shown`: the chat as last drawn, so the render
  // a group's page draws the next group in (still open, the old words) is not taken for a late match there.
  const shown = useRef(chat);
  useEffect(() => { shown.current = chat; return close; }, [chat, close]);

  useEffect(() => {
    if (!active || locked) return;
    const onKey = (e: KeyboardEvent) => {
      // F's key on a keyboard that types no Latin letter there too (Arabic, Russian): the browser's own Find opened.
      if (e.defaultPrevented || !isLetterKey(e, "f") || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      // A dialog over the chat keeps its keys and its focus, as the app's other shortcuts leave it.
      if (modalOpen()) return;
      e.preventDefault();
      show();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, locked, show]);

  useEffect(() => {
    if (!query.trim()) { setTerm(""); return; }
    const timer = setTimeout(() => setTerm(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  // Folded once while the search is open, not on each key; a closed search costs nothing. `t`: a voice message, a video
  // or a picture is found by its kind in the profile's language too. `translated`: a received text shown translated is
  // found by the words shown (folded again when a translation comes or Show original is pressed).
  // A change of the chat folds only the texts it brings (`searchable`'s `before`).
  const translated = useShownTranslations(chat, open);
  const folded = useRef<Searchable[]>([]);
  const items = useMemo(() => (folded.current = open ? searchable(messages, t, translated, folded.current) : []), [open, messages, t, translated]);
  const results = useMemo(() => searchMessages(items, term), [items, term]);
  const found = useMemo(() => new Set(results), [results]);
  const latest = useRef(results);
  latest.current = results;
  // The match being read is the newest one from the render the new words come in, not after it.
  const current = pick.term === term ? pick.id : (results[0] ?? null);

  /** Alt+Enter before the pause was over: the focus goes to the newest match of the words it searched. */
  const landing = useRef(false);
  // New words: the newest match. A message coming in meanwhile moves nothing.
  useEffect(() => {
    const first = latest.current[0] ?? null;
    setPick({ term, id: first });
    if (!first) { landing.current = false; return; }
    // Its own task: drawing every row (a long chat still drawing its older ones) cannot happen inside an effect.
    const timer = setTimeout(() => { (landing.current ? land : jump)(first); landing.current = false; }, 0);
    return () => clearTimeout(timer);
  }, [term]);

  // Words that found nothing yet, and then a match came (the rest of a long chat's history, read once it opened, or a
  // message): on its newest, as new words are. Before, the count said "1 of 1" with no message shown or marked, and a
  // screen reader heard the count alone. Not cleared with the pick it sets: that would stop its own jump. Only in the chat
  // the words were searched in: a group's page switching groups with the search open closes it instead.
  const late = pick.term === term && pick.id === null && shown.current === chat ? (results[0] ?? null) : null;
  useEffect(() => {
    if (!late) return;
    setPick({ term, id: late });
    setTimeout(() => jump(late), 0);
  }, [late, term]);

  const index = current ? results.indexOf(current) : -1;
  /**
   * The match being read, as the chat has it now: what a screen reader is told with the count. A text as its bubble shows
   * it, the words it was found by (a group's mentions by the names they show, a translation shown in its place). None
   * once it is gone.
   */
  const match = useMemo(() => {
    if (index < 0) return undefined;
    let message: ChatMessage | undefined;
    for (let at = messages.length - 1; at >= 0 && !message; at--) if (messages[at].id === current) message = messages[at];
    if (!message || message.file || message.card) return message;
    const translation = translated?.(message);
    return { ...message, text: translation !== undefined ? shownText(translation) : shownText(message.text, message.mentions) };
  }, [messages, current, index, translated]);
  /** The matches as they were while the one being read was among them: where it stood, once it is gone. */
  const held = useRef(results);
  if (index >= 0) held.current = results;
  /**
   * The place the count shows: the one being read, or where it stood once it is gone (deleted, edited away), so the count
   * stays where Older and Newer go on from. Before, it read "1 of N" there. Past the end (the oldest went): the last.
   */
  const place = index >= 0 || !current ? index : Math.min(placeOf(current, held.current, results), results.length - 1);
  const step = useCallback((by: 1 | -1) => {
    // Enter before the pause is over: these words now, on their newest match.
    if (query.trim() && query !== term) { setTerm(query); return; }
    const list = latest.current;
    if (!list.length) return;
    const at = current ? list.indexOf(current) : -1;
    // The one being read went (deleted here or for everyone, edited so it no longer matches): on from where it stood,
    // to the one older or newer than it. Before, the search began again at the newest.
    const gone = at < 0 && current ? placeOf(current, held.current, list) : -1;
    const next = gone >= 0 ? list[(by === 1 ? gone : gone - 1 + list.length) % list.length]
      : list[at < 0 ? 0 : (at + by + list.length) % list.length];
    setPick({ term, id: next });
    jump(next);
  }, [current, query, term]);
  const older = useCallback(() => step(1), [step]);
  const newer = useCallback(() => step(-1), [step]);
  /**
   * The keyboard to the match being read (Alt+Enter): the focus on its row, the search left open. Enter and Shift+Enter
   * keep the focus in the field, Escape gives it back to where it was before the search. Nothing found: it stays.
   */
  const focusMatch = useCallback(() => {
    if (query.trim() && query !== term) { landing.current = true; setTerm(query); return; }
    if (current && index >= 0) land(current);
  }, [current, index, query, term]);

  /** The words to mark in a message: the search's, when that message is one of its matches. */
  const highlight = useCallback((id: string) => (found.has(id) ? term : undefined), [found, term]);

  return { open, show, close, dismiss, query, setQuery, term, results, index, place, current, match, older, newer, focusMatch, highlight, inputRef };
}

export type ChatSearch = ReturnType<typeof useChatSearch>;
