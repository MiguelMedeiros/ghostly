import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useI18n } from "../../contexts/I18nContext";
import { ReloadButton } from "../ui/ReloadButton";
import { SearchStatus } from "../ui/SearchStatus";
import { emojiCategories, emojiFailedAgain, emojiLoaded, emojiName, emojiNamesLoaded, emojiOf, loadEmoji, loadEmojiNames, recentEmoji, rememberEmoji, searchEmoji, setSkinTone, skinTone, withSkin, type Emoji } from "../../lib/emoji";
import type { Language } from "../../lib/settings";
import { radioGroupKeys } from "../../lib/radioGroup";
import { EMOJI_CATEGORY_ICONS } from "./icons";
import { CategoryBar, PanelSearch, type TabPanel } from "./PanelParts";

interface Cell { native: string; name: string }
interface Section { id: string; title: string; cells: Cell[] }

/** The grid scrolled so a category's heading is at its top. */
function scrollToSection(box: HTMLElement | null, id: string) {
  const section = box?.querySelector<HTMLElement>(`[data-section="${id}"]`);
  if (box && section) box.scrollTop = section.offsetTop;
}

const TONES = ["✋", "✋🏻", "✋🏼", "✋🏽", "✋🏾", "✋🏿"];

/** An emoji in the chosen tone, or in its default form where that does not fit. */
const fitting = (emoji: Emoji, skin: number, fits?: (emoji: string) => boolean) => {
  const native = withSkin(emoji, skin);
  return !fits || fits(native) ? native : emoji.skins[0];
};

type EmojiTabProps = {
  onPick: (emoji: string) => void; autoFocus?: boolean; panel?: TabPanel;
  /**
   * What the pick may be, where not every emoji goes (a reaction's 32 bytes, WISP 400 § Reactions): an emoji whose chosen
   * tone does not fit is offered in its default form, a recent one that does not fit is left out.
   */
  fits?: (emoji: string) => boolean;
};

/**
 * The language the emoji are named and found in: the app's once its names are here (`loadEmojiNames`, fetched with the
 * panel, and again when the app's language changes), English meanwhile or where they could not be fetched.
 */
function useEmojiNames(language: Language): Language {
  const [, arrived] = useState(0);
  useEffect(() => {
    if (emojiNamesLoaded(language)) return;
    let live = true;
    void loadEmojiNames(language).then(() => { if (live) arrived((n) => n + 1); });
    return () => { live = false; };
  }, [language]);
  return emojiNamesLoaded(language) ? language : "en";
}

/**
 * The panel's emoji, once their data set is here (`loadEmoji`: the first panel shown loads it, not the first screen).
 * While it comes the tab is empty and busy; a load that failed says so, with Try again, and Reload once it failed again.
 * Try again keeps that notice up, busy, while it loads, so a focused Try again keeps the focus.
 */
export function EmojiTab(props: EmojiTabProps) {
  const { t, language } = useI18n();
  const names = useEmojiNames(language);
  const [state, setState] = useState<"ready" | "loading" | "failed" | "retrying">(() => (emojiLoaded() ? "ready" : "loading"));
  useEffect(() => {
    if (state !== "loading" && state !== "retrying") return;
    let live = true;
    loadEmoji().then(() => { if (live) setState("ready"); }, () => { if (live) setState("failed"); });
    return () => { live = false; };
  }, [state]);
  if (state === "ready") return <LoadedEmojiTab {...props} names={names} />;
  const busy = state === "loading" || state === "retrying";
  return (
    <div className="expression-tab" data-testid="emoji-tab" aria-busy={busy || undefined} {...props.panel}>
      {(state === "failed" || state === "retrying") && <div className="expression-trouble" data-testid="emoji-trouble" role="status">
        <p>{t("composer.emojiNotLoading")}</p>
        <button type="button" className="expression-retry" data-testid="emoji-retry" aria-busy={busy || undefined}
          onClick={() => { if (!busy) setState("retrying"); }}>{t("composer.retry")}</button>
        {emojiFailedAgain() && <ReloadButton testId="emoji-reload" className="expression-retry" />}
      </div>}
    </div>
  );
}

/**
 * The panel's emoji: category icons over a search field, then this profile's recent emoji and every category
 * in one scrolling grid. The icons jump to their category and follow the scroll. The recent row is the one the
 * panel opened with, so the grid does not move under a pointer while picking several. Each emoji's tooltip is its name in
 * `names`, the language its words are loaded in, which the search also reads.
 */
function LoadedEmojiTab({ onPick, autoFocus, panel, fits, names }: EmojiTabProps & { names: Language }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [skin, setSkin] = useState(skinTone);
  const [choosingSkin, setChoosingSkin] = useState(false);
  const [recent] = useState(() => fits ? recentEmoji().filter(fits) : recentEmoji());
  const scroller = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const skinButton = useRef<HTMLButtonElement>(null);
  const jumpTo = useRef<string | null>(null);

  const sections = useMemo<Section[]>(() => [
    ...(recent.length ? [{ id: "recent", title: t("composer.category.recent"), cells: recent.map((native) => {
      const emoji = emojiOf(native);
      return { native, name: emoji ? emojiName(emoji, names) : native };
    }) }] : []),
    ...emojiCategories().map((c) => ({ id: c.id, title: t(`composer.category.${c.id}` as Parameters<typeof t>[0]), cells: c.emojis.map((e) => ({ native: fitting(e, skin, fits), name: emojiName(e, names) })) })),
  ], [recent, skin, fits, t, names]);
  const results = useMemo<Section | null>(() => query.trim()
    ? { id: "search", title: t("composer.searchResults"), cells: searchEmoji(query, names).map((e) => ({ native: fitting(e, skin, fits), name: emojiName(e, names) })) }
    : null, [query, skin, fits, t, names]);
  const [active, setActive] = useState(sections[0]?.id ?? null);

  useEffect(() => { if (autoFocus) search.current?.focus({ preventScroll: true }); }, [autoFocus]);

  // A category chosen while searching is scrolled to once the search is gone and the grid is back.
  useEffect(() => {
    if (!jumpTo.current || results) return;
    scrollToSection(scroller.current, jumpTo.current);
    jumpTo.current = null;
  }, [results]);

  const choose = (id: string) => {
    setActive(id);
    if (query) { jumpTo.current = id; setQuery(""); }
    else scrollToSection(scroller.current, id);
  };

  const followScroll = () => {
    const box = scroller.current;
    if (!box || results) return;
    let current = sections[0]?.id ?? null;
    for (const el of box.querySelectorAll<HTMLElement>("[data-section]")) if (el.offsetTop <= box.scrollTop + 8) current = el.dataset.section!;
    setActive(current);
  };

  const pick = (native: string) => { rememberEmoji(native); onPick(native); };
  const click = (e: MouseEvent) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-emoji]");
    if (cell) pick(cell.dataset.emoji!);
  };

  const cells = () => [...(scroller.current?.querySelectorAll<HTMLElement>("[data-emoji]") ?? [])];
  // One tab stop for the whole grid; the arrows move within it.
  const rove = (to: HTMLElement) => {
    for (const cell of cells()) if (cell.tabIndex === 0 && cell !== to) cell.tabIndex = -1;
    to.tabIndex = 0;
    to.focus();
  };
  const keys = (e: KeyboardEvent) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-emoji]");
    if (!cell || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const all = cells(), at = all.indexOf(cell);
    const grid = cell.parentElement!;
    const columns = Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").filter((c) => /px$/.test(c)).length || 8);
    const rtl = getComputedStyle(grid).direction === "rtl";
    const step = { ArrowLeft: rtl ? 1 : -1, ArrowRight: rtl ? -1 : 1, ArrowUp: -columns, ArrowDown: columns, Home: -at, End: all.length - 1 - at }[e.key]!;
    if (e.key === "ArrowUp" && at < columns) { search.current?.focus(); return; }
    rove(all[Math.min(all.length - 1, Math.max(0, at + step))]);
  };
  const searchKeys = (e: KeyboardEvent<HTMLInputElement>) => {
    const first = cells()[0];
    if (e.key === "Enter" && results?.cells[0]) { e.preventDefault(); pick(results.cells[0].native); }
    else if (e.key === "ArrowDown" && first) { e.preventDefault(); rove(first); }
  };

  // The tone row is a layer of its own inside the panel: closing it (a tone chosen, or Escape) gives the focus back to
  // its button, before the row it sat in is gone, and its Escape closes only the row, not the panel around it.
  const closeSkins = () => {
    skinButton.current?.focus({ preventScroll: true });
    setChoosingSkin(false);
  };
  const skinEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !choosingSkin) return;
    e.preventDefault();
    e.stopPropagation();
    closeSkins();
  };

  const shown = results ? [results] : sections;
  return (
    <div className="expression-tab" data-testid="emoji-tab" {...panel}>
      <CategoryBar label={t("composer.emojiCategories")} testIdPrefix="emoji-category" active={results ? null : active} onChoose={choose}
        items={sections.map((s) => ({ id: s.id, label: s.title, icon: EMOJI_CATEGORY_ICONS[s.id] }))} />
      <PanelSearch value={query} onChange={setQuery} placeholder={t("composer.searchEmoji")} inputRef={search} onKeyDown={searchKeys}
        after={<div className="relative" onKeyDown={skinEscape}>
          <button ref={skinButton} type="button" data-testid="emoji-skin" aria-label={t("composer.skinTone")} title={t("composer.skinTone")} aria-expanded={choosingSkin}
            onClick={() => setChoosingSkin((v) => !v)} className="expression-skin tap-target">{TONES[skin]}</button>
          {/* Choosing closes the row, so the arrows only move; Space or Enter chooses. */}
          {choosingSkin && <div role="radiogroup" aria-label={t("composer.skinTone")} className="expression-skins" data-testid="emoji-skins" onKeyDown={radioGroupKeys}>
            {TONES.map((tone, i) => <button key={tone} type="button" role="radio" aria-checked={i === skin} aria-label={tone} data-testid={`emoji-skin-${i}`} tabIndex={i === skin ? 0 : -1}
              onClick={() => { setSkin(i); setSkinTone(i); closeSkins(); }}>{tone}</button>)}
          </div>}
        </div>} />
      <div ref={scroller} className="expression-scroll" data-testid="emoji-grid" onScroll={followScroll} onClick={click} onKeyDown={keys}
        onFocus={(e) => { const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-emoji]"); if (cell && cell.tabIndex !== 0) rove(cell); }}>
        {shown.map((section, i) => <EmojiSection key={section.id} section={section} first={i === 0} />)}
        {results && !results.cells.length && <p className="expression-empty">{t("composer.noEmoji")}</p>}
      </div>
      <SearchStatus testId="emoji-found" text={!results ? "" : results.cells.length ? t("composer.emojiFound", { count: results.cells.length }) : t("composer.noEmoji")} />
    </div>
  );
}

/** One category's heading and grid; unchanged sections are not drawn again while picking. */
const EmojiSection = memo(function EmojiSection({ section, first }: { section: Section; first: boolean }) {
  return (
    <section data-section={section.id} data-testid={`emoji-section-${section.id}`} aria-label={section.title}>
      <h3 className="expression-section-title">{section.title}</h3>
      <div className="emoji-grid">
        {section.cells.map((cell, i) => (
          <button key={cell.native} type="button" className="emoji-cell" data-emoji={cell.native} aria-label={cell.native} title={cell.name}
            tabIndex={first && i === 0 ? 0 : -1}>{cell.native}</button>
        ))}
      </div>
    </section>
  );
});
