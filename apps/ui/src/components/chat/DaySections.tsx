import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../contexts/I18nContext";
import { onPageBack } from "../../hooks/useZone";
import { byDay, dayLabel, dayOf, nextDay } from "../../lib/chatDays";

/**
 * Today's local midnight, again at each midnight while the chat stays open: its Today becomes Yesterday then. Timers
 * stand still while the device sleeps or the page is frozen in the background, so the midnight one can come hours
 * late: the day is also checked when the page comes back (shown or focused) and on each draw, and set only when it
 * moved on. Another time zone has other midnights: the day is found again in it at the same points.
 */
function useToday(): number {
  const [today, setToday] = useState(() => dayOf(Date.now()));
  // A draw (a message coming in) can come before the page says it is back: it reads the day too.
  const now = dayOf(Date.now());
  if (now !== today) setToday(now);
  useEffect(() => {
    const check = () => {
      const day = dayOf(Date.now());
      if (day !== today) setToday(day);
    };
    const timer = window.setTimeout(check, Math.max(1_000, nextDay(today) - Date.now()));
    const stop = onPageBack(check);
    return () => {
      window.clearTimeout(timer);
      stop();
    };
  }, [today]);
  return today;
}

/** How long a date floating over its day's messages stays once the list stops scrolling. */
export const FLOATING_DATE_MS = 1_200;
const NONE: ReadonlySet<number> = new Set();

/**
 * The days whose date floats over their messages while the list rests: stuck at the top of the view, away from its own
 * room at the top of its day, where it would sit on a message's text. Those are hidden at rest; a scroll of the list
 * shows every date again until the list has rested FLOATING_DATE_MS. Layout is read only at rest (after a draw, and when
 * the rest begins), never on each scroll.
 */
function useFloatingDates(sections: Map<number, HTMLElement>): ReadonlySet<number> {
  const [floating, setFloating] = useState(NONE);
  const scrolling = useRef(false);
  const measure = useCallback(() => {
    const found = new Set<number>();
    for (const [day, section] of sections) {
      const date = section.firstElementChild;
      if (date && date.getBoundingClientRect().top - section.getBoundingClientRect().top > 1) found.add(day);
    }
    setFloating(old => old.size === found.size && [...found].every(day => old.has(day)) ? old : found);
  }, [sections]);
  // After each draw at rest (a message in, older history above): before the page shows it.
  useLayoutEffect(() => {
    if (!scrolling.current) measure();
  });
  useEffect(() => {
    let timer = 0;
    const onScroll = (event: Event) => {
      const first = sections.values().next().value;
      if (!first || !(event.target instanceof Node) || !event.target.contains(first)) return;
      scrolling.current = true;
      setFloating(NONE);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        scrolling.current = false;
        measure();
      }, FLOATING_DATE_MS);
    };
    // A scroll event does not bubble: the list's own reaches the document on the way down.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      window.clearTimeout(timer);
    };
  }, [sections, measure]);
  return floating;
}

/**
 * A chat's rows in the page, each day's under its date (`rowDays` over the whole timeline, `from` the first row's place
 * in it). The date is at the top of its day and stays at the top of the list while its day scrolls under it, until the
 * next day's pushes it out (sticky inside its day's section, no script). It takes no clicks, and its room at the top of
 * its day is its own: at rest it covers no message. Floating over its day's messages it is there while the list scrolls
 * and fades once the list rests, so it never sits on a message's text to read. A day whose rows all draw nothing
 * (`draw` gives null) has no date.
 */
export function DaySections<R>({ rows, days, from, draw }: { rows: readonly R[]; days: readonly number[]; from: number; draw: (row: R) => ReactNode }) {
  const { t, language } = useI18n();
  const today = useToday();
  const [sections] = useState(() => new Map<number, HTMLElement>());
  const floating = useFloatingDates(sections);
  return byDay(rows, days, from).map(({ day, rows }) => {
    const drawn = rows.map(draw).filter(node => node !== null && node !== undefined && node !== false);
    if (drawn.length === 0) return null;
    if (Number.isNaN(day)) return <Fragment key="day:none">{drawn}</Fragment>;
    const date = new Date(day);
    return (
      <section key={`day:${day}`} data-day={day} ref={el => { if (el) sections.set(day, el); else sections.delete(day); }}>
        <div data-testid="chat-day" className={`pointer-events-none sticky top-2 z-[2] mb-3 flex justify-center px-6 transition-opacity duration-300${floating.has(day) ? " opacity-0" : ""}`}>
          <time dateTime={`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`} className="rounded-lg bg-surface-alt/90 px-3 py-1 text-center chat-text-day font-medium text-text-muted shadow-sm">
            {dayLabel(day, today, language, t)}
          </time>
        </div>
        {drawn}
      </section>
    );
  });
}
