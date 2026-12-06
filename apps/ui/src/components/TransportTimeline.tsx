import { useEffect, useId, useRef, useState } from "react";
import { CONTACT, transportEventText, transportLineDetails, transportLineText, type TransportEntry, type TransportEvent } from "../lib/transportEvents";
import { focus } from "../lib/connection";
import { clockTime, formatAt } from "../lib/time";
import { useI18n } from "../contexts/I18nContext";
import { fillNames } from "../lib/fillNodes";


/**
 * One change of the chat's live transport: a small centred line, not a bubble. Tapping it shows the details.
 * Local only: it is not a message, never counted as unread, never sent. `earlier`: the rows it stands for, with no
 * message between them (see `mergeTimeline`); its details list them. The contact's name is its own <bdi> in each line.
 */
export function TransportLine({ entry, contact, earlier = [] }: { entry: TransportEntry; contact: string; earlier?: readonly TransportEntry[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { t, language } = useI18n();
  const named = (text: string) => fillNames(text, { contact });
  const warn = entry.kind === "failed" || entry.kind === "lost" || (entry.kind === "flapping" && !entry.live);
  return (
    // Not part of the conversation: a run of voice messages goes on past it (lib/voicePlayback.ts).
    <div className="mb-3.5 flex flex-col items-center message-row-x" data-testid="transport-line" data-kind={entry.kind} data-voice-passes>
      <button type="button" aria-expanded={open} aria-controls={`${id}-details`} onClick={() => setOpen(!open)}
        className={`tap-target inline-flex max-w-full items-center gap-1.5 rounded-lg px-3 py-1.5 text-start chat-text-system transition-colors ${warn ? "bg-surface-alt/80 text-text-muted" : "bg-surface-alt/80 text-text-secondary"} hover:bg-surface-hover ${focus}`}>
        <TransportLineIcon entry={entry} />
        <span className="min-w-0 break-words" data-testid="transport-line-text">{named(transportLineText(entry, CONTACT, t))}</span>
        {earlier.length > 0 && <span className="shrink-0 text-[10px] text-text-muted" data-testid="transport-line-earlier-count"
          aria-label={earlier.length === 1 ? t("connection.history.earlierOne") : t("connection.history.earlierMany", { count: earlier.length })}>+{earlier.length}</span>}
        <time dateTime={new Date(entry.at).toISOString()} className="shrink-0 text-[10px] text-text-muted">{clockTime(entry.at, language)}</time>
      </button>
      {open && (
        <dl id={`${id}-details`} data-testid="transport-line-details"
          className="mt-1 grid w-full max-w-sm grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg border border-border bg-surface-alt/90 px-3 py-2 text-[11px] text-text-secondary">
          {transportLineDetails(entry, CONTACT, (at) => formatAt(at, { dateStyle: "medium", timeStyle: "medium" }, language), t).map(row => (
            <div key={row.label} className="contents">
              <dt className="text-text-muted">{row.label}</dt>
              <dd className="min-w-0 break-words text-text-primary">{named(row.value)}</dd>
            </div>
          ))}
          {earlier.length > 0 && <div className="contents">
            <dt className="text-text-muted">{t("connection.history.before")}</dt>
            <dd className="min-w-0 text-text-primary">
              <span>{earlier.length === 1 ? t("connection.history.moreOne") : t("connection.history.moreMany", { count: earlier.length })}</span>
              <ul className="mt-0.5 space-y-0.5 text-text-secondary" data-testid="transport-line-earlier">
                {[...earlier].reverse().map(e => <li key={e.id} className="break-words">
                  <time dateTime={new Date(e.at).toISOString()} className="text-text-muted">{clockTime(e.at, language)}</time> <span>{named(transportLineText(e, CONTACT, t))}</span>
                </li>)}
              </ul>
            </dd>
          </div>}
        </dl>
      )}
    </div>
  );
}

/** Shown this many at first; the rest a tap away. */
const HISTORY_SHOWN = 20;

/**
 * The connection panel's "Connection history": every event of the chat's connection, newest first, including
 * what the timeline leaves out (drops it came back from, restarts, failed attempts, round trips). The contact's name
 * is its own <bdi> in each line.
 */
export function ConnectionHistory({ events, contact }: { events: readonly TransportEvent[]; contact: string | undefined }) {
  // Show all removes itself: the focus goes to the first entry it showed (kept by its key), not to the page (Escape on
  // the panel's <details> would no longer reach it).
  const [first, setFirst] = useState<string>();
  const all = first !== undefined;
  const firstMore = useRef<HTMLLIElement>(null);
  useEffect(() => { if (first !== undefined) firstMore.current?.focus(); }, [first]);
  const { t, language } = useI18n();
  // Keyed by event (its time and its place among those of the same time), not by row: a new event, or the oldest
  // dropped at the cap, would remount every row, the focused one too.
  const seen = new Map<number, number>();
  const keyed = events.map(e => { const n = seen.get(e.at) ?? 0; seen.set(e.at, n + 1); return { e, key: `${e.at}-${n}` }; });
  const newest = keyed.reverse(), shown = all ? newest : newest.slice(0, HISTORY_SHOWN);
  const day = new Date().toDateString();
  const stamp = (at: number) => new Date(at).toDateString() === day
    ? formatAt(at, { hour: "2-digit", minute: "2-digit", second: "2-digit" }, language)
    : formatAt(at, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }, language);
  return (
    <details className="mt-2 border-t border-border pt-1 text-[11px]" data-testid="connection-history">
      <summary className={`w-fit cursor-pointer rounded-md py-2 pe-2 max-md:min-h-[44px] max-md:py-[12px] text-text-secondary ${focus}`}>{t("connection.history.title", { count: events.length })}</summary>
      <ol className="space-y-1 pb-2" aria-label={t("connection.history.list")}>
        {shown.map(({ e, key }) => (
          <li key={key} className={`grid grid-cols-[auto_1fr] gap-x-2 ${key === first ? `rounded-sm ${focus}` : ""}`} data-testid="connection-history-event" data-kind={e.kind}
            ref={key === first ? firstMore : undefined} tabIndex={key === first ? -1 : undefined}>
            <time dateTime={new Date(e.at).toISOString()} className="tabular-nums text-text-muted">{stamp(e.at)}</time>
            <span className="min-w-0 break-words text-text-primary">{fillNames(transportEventText(e, contact && CONTACT, t), { contact: contact ?? "" })}</span>
          </li>
        ))}
      </ol>
      {!all && newest.length > shown.length && <button type="button" onClick={() => setFirst(newest[HISTORY_SHOWN].key)} data-testid="connection-history-more"
        className={`mb-2 min-h-9 rounded-md px-2 max-md:min-h-[44px] text-accent hover:bg-surface-hover ${focus}`}>{t("connection.history.showAll", { count: newest.length })}</button>}
    </details>
  );
}

function TransportLineIcon({ entry }: { entry: TransportEntry }) {
  const path = entry.kind === "chose" ? <><circle cx="12" cy="12" r="3" /><path d="M12 2v4m0 12v4M2 12h4m12 0h4" /></>
    : entry.kind === "dht-only" ? <><path d="m3 7 9-4 9 4-9 4Z" /><path d="m3 12 9 4 9-4M3 17l9 4 9-4" /></>
    : entry.kind === "failed" ? <><circle cx="12" cy="12" r="9" /><path d="M12 8v5m0 3h.01" /></>
    : entry.kind === "lost" || (entry.kind === "flapping" && !entry.live) ? <><path d="m18.8 12.3 1.7-1.8a5 5 0 0 0-7-7l-1.7 1.7" /><path d="m5.2 11.7-1.7 1.8a5 5 0 0 0 7 7l1.7-1.7" /><path d="M8 2v3M2 8h3m11 11v3m3-6h3" /></>
    : entry.kind === "switched" || entry.kind === "flapping" || entry.kind === "dht-left" ? <><path d="M4 8h13l-3-3M20 16H7l3 3" /></>
    : <><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></>;
  return <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">{path}</svg>;
}
