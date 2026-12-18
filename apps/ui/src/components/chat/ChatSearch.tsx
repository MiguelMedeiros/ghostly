import { useId, useState, type ReactNode } from "react";
import type { GroupPayNote } from "@ghostly/browser/shared/types";
import { useI18n } from "../../contexts/I18nContext";
import type { ChatSearch } from "../../hooks/useChatSearch";
import { matchRanges } from "../../lib/chatSearch";
import { altKeyPrefix } from "../../lib/keyLabels";
import type { ChatMessage } from "../../lib/types";
import { spokenShort } from "./spokenMessage";
import { draftDirection } from "../../lib/documentLanguage";
import { useComposition } from "../../hooks/useComposition";
import { FocusSafeButton } from "../ui/FocusSafeButton";

/**
 * `text` with the places that hold `term` marked; the text itself when there is no term or no match. The mark's tint is
 * faint enough for the bubble's words to read at 4.5:1 on it in every theme (at 35% they didn't on the dark sent bubbles).
 * Forced colors (Windows Contrast themes) keep that tint's 25% but draw the words in MarkText: black on a dark olive in a
 * dark Contrast theme, about 2:1. There the mark is the system's own, whole: MarkText on Mark.
 */
export function Highlight({ text, term }: { text: string; term?: string }) {
  return <Marked text={text} start={0} ranges={term ? matchRanges(text, term) : []} />;
}

/**
 * `text`, a piece of a longer text that starts at `start` in it, with what falls in it of that text's matches (`ranges`)
 * marked: a match that runs across formatting is marked in each piece it covers.
 */
export function Marked({ text, start, ranges }: { text: string; start: number; ranges: readonly [number, number][] }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [matchFrom, matchTo] of ranges) {
    const from = Math.max(matchFrom - start, at), to = Math.min(matchTo - start, text.length);
    if (to <= from) continue;
    if (from > at) parts.push(text.slice(at, from));
    parts.push(<mark key={from} data-search-match className="rounded-[2px] bg-accent/25 text-inherit forced-colors:bg-[color:Mark] forced-colors:text-[color:MarkText]">{text.slice(from, to)}</mark>);
    at = to;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}

const icon = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
/** A magnifier: the search's own, and its row in a chat's ⋮. */
export function SearchIcon({ className }: { className?: string }) {
  return <svg {...icon} className={className}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>;
}

// On a touch screen a thumb's 44 px, as every other control there (a phone on its side and a tablet too): px, not rem,
// so a larger text size leaves them that size (at 2.75rem, four of them took 352 px of a 375 px phone at 32 px text,
// and the field kept 55 px).
const button = "shrink-0 grid place-items-center w-8 h-8 touch:w-[44px] touch:h-[44px] rounded-full text-text-secondary enabled:hover:text-accent enabled:hover:bg-surface-hover disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-default";

/**
 * The bar under a chat's header while its search is open (useChatSearch): the words, how many messages hold them and
 * which one is shown, ↑ for an older match and ↓ for a newer one (Enter and Shift+Enter), Alt+Enter to the message shown
 * (the focus on its row), ✕ or Escape to close (the focus goes back to what had it before). A screen reader hears the count with the match: who wrote it and the start of what
 * it says, as the chat reads out a message that comes in (`nameOf`, `appCards`, `noteLine`: MessageAnnouncer's).
 */
export function ChatSearchBar({ search, nameOf, appCards = false, noteLine }: {
  search: ChatSearch;
  nameOf(message: ChatMessage): string;
  appCards?: boolean;
  noteLine?(note: GroupPayNote): string | null;
}) {
  const { t } = useI18n();
  const [info, setInfo] = useState(false);
  const infoId = useId();
  const composition = useComposition();
  if (!search.open) return null;
  const total = search.results.length;
  const searched = !!search.term.trim() && search.term === search.query;
  const count = searched ? (total ? t("chat.search.count", { current: String(Math.max(search.place, 0) + 1), total: String(total) }) : t("chat.search.none")) : "";
  // Before, only "2 of 5" was said, nothing of the message found. Once it is gone (deleted, edited away): the count alone.
  const said = count && search.match ? t("chat.search.found", { position: count, name: nameOf(search.match), text: spokenShort(search.match, t, appCards, noteLine) }) : count;
  const more = t("common.moreInfo");
  // A held ↑/↓ (FocusSafeButton) looks off as a disabled one does: index.css dims it, and a pointer on it changes nothing.
  const held = "aria-disabled:cursor-default aria-disabled:hover:text-text-secondary aria-disabled:hover:bg-transparent";
  return (
    <div data-testid="chat-search" className="chat-search-bar @container shrink-0 border-b border-border bg-panel-header px-3 py-1.5 max-md:px-2">
      {/* On a phone the buttons' own 44 px keep them apart: the gaps go to the words, on the narrowest phone too. There
          (under md, where they are 44 px) and under 28rem (a phone held upright) the count takes its own line under the
          field, which keeps the field's width for the words in every language ("Nenhum resultado" left it 12 px at
          320 px); under 20rem the magnifier gives its room too. Two panes keep one line, and the bar's height: a phone
          on its side has 162 px above the keyboard, where a taller bar hid the message found. With a mouse the buttons
          are 32 px; on a touch screen 44 px, the line taking the bar's padding (`-my-1.5`), so the bar is as tall, and
          the gaps go to the words as on a phone. In a column under 22rem there (a 768 px tablet upright, 324 px) the
          count takes its line ("Nenhum resultado" left the field 20 px); under 20rem (an iPad on its side with the
          identities docked, 244 px, where the field kept 0 px and ✕ ran out of the bar) the magnifier gives its room. */}
      <div role="search" className="flex items-center gap-1 max-md:gap-0 max-md:@max-[28rem]:flex-wrap md:pointer-coarse:-my-1.5 md:pointer-coarse:gap-0 md:pointer-coarse:@max-[22rem]:flex-wrap">
        <SearchIcon className="shrink-0 text-text-muted max-md:@max-[20rem]:hidden md:pointer-coarse:@max-[20rem]:hidden" />
        <input
          ref={search.inputRef}
          autoFocus
          type="search"
          data-testid="chat-search-input"
          value={search.query}
          dir={draftDirection(search.query)}
          onChange={(e) => search.setQuery(e.target.value)}
          {...composition.inputProps}
          onKeyDown={(e) => {
            if (composition.composing(e)) return;
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); search.dismiss(); }
            else if (e.key === "Enter") { e.preventDefault(); if (e.altKey) search.focusMatch(); else if (e.shiftKey) search.newer(); else search.older(); }
          }}
          placeholder={t("chat.search.placeholder")}
          aria-label={t("chat.search.placeholder")}
          aria-keyshortcuts="Enter Shift+Enter Alt+Enter Escape"
          className="min-w-0 flex-1 rounded-md bg-transparent px-1.5 py-1 text-sm text-text-primary placeholder:text-text-muted outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring [&::-webkit-search-cancel-button]:hidden"
        />
        {/* The count as it is seen; a screen reader reads the line under it, the same count with the match. */}
        <span data-testid="chat-search-count" aria-hidden="true" className="shrink-0 px-1 text-xs tabular-nums text-text-muted max-md:@max-[28rem]:order-last max-md:@max-[28rem]:basis-full max-md:@max-[28rem]:ps-5.5 max-md:@max-[20rem]:ps-1.5 md:pointer-coarse:@max-[22rem]:order-last md:pointer-coarse:@max-[22rem]:basis-full md:pointer-coarse:@max-[22rem]:ps-5.5 md:pointer-coarse:@max-[20rem]:ps-1.5">
          {count}
        </span>
        <span data-testid="chat-search-said" role="status" aria-live="polite" className="sr-only">{said}</span>
        <button type="button" data-testid="chat-search-info" aria-expanded={info} aria-controls={infoId} aria-label={more} title={more} onClick={() => setInfo(!info)}
          className={`${button} aria-expanded:text-accent`}>
          <svg {...icon} width={15} height={15}><circle cx="12" cy="12" r="9.5" /><path d="M12 11v5.5M12 7.5v.01" /></svg>
        </button>
        {/* Off while nothing is found, but held (`aria-disabled`) while one has the focus as its last match goes (deleted
            for everyone, edited away): natively disabled at once, it dropped the keyboard's focus to the page. */}
        <FocusSafeButton type="button" data-testid="chat-search-older" disabled={!total} onClick={search.older} aria-label={t("chat.search.older")} title={t("chat.search.older")} className={`${button} ${held}`}>
          <svg {...icon}><path d="m18 15-6-6-6 6" /></svg>
        </FocusSafeButton>
        <FocusSafeButton type="button" data-testid="chat-search-newer" disabled={!total} onClick={search.newer} aria-label={t("chat.search.newer")} title={t("chat.search.newer")} className={`${button} ${held}`}>
          <svg {...icon}><path d="m6 9 6 6 6-6" /></svg>
        </FocusSafeButton>
        <button type="button" data-testid="chat-search-close" onClick={search.dismiss} aria-label={t("chat.search.close")} title={t("chat.search.close")} className={button}>
          <svg {...icon}><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      </div>
      {info && <p id={infoId} data-testid="chat-search-info-text" className="m-0 mt-1 ps-7 text-xs leading-relaxed text-text-secondary">{t("chat.search.info")} {t("chat.search.keys", { alt: altKeyPrefix() })}</p>}
    </div>
  );
}
