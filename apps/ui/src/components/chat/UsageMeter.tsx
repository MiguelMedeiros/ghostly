import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { usageLeft, type UsageCard } from "@ghostly/core";
import { useI18n, type Translate } from "../../contexts/I18nContext";
import { useOutsideDismiss, useTabTrap } from "../../hooks/useDismiss";
import { safeAreaInsets } from "../../hooks/useFloatingBox";
import { useIsMobile } from "../../hooks/useIsMobile";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { agoIn } from "../../lib/relativeTime";
import { untilIn } from "../../lib/statusCards";
import { USAGE_TONE, resetTime, usageLevel, usageReadAt, type UsageEntry, type UsageLevel } from "../../lib/usage";
import { InfoButton } from "../layout/Section";

/*
 * A bot's usage (WISP 405 § Usage): how much of its quota is left, at a glance. A small meter and the percent on its
 * chat's row (`UsagePill`); the same in the chat's header, with when it resets where there is room, a tap opening the
 * details (`UsageButton`); and the card itself in the chat, one quiet line that opens in place (`UsageView`). Colour only when
 * it runs low; muted once the numbers are stale. Every string is the card's as the reader kept it, as plain text.
 */

const icon = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

/** A small horizontal gauge, filled to what is left: a fuel bar, the colour of its level. */
export function UsageGauge({ left, level, className = "" }: { left: number; level: UsageLevel; className?: string }) {
  return (
    <span aria-hidden="true" data-testid="usage-gauge" className={`relative inline-block h-1.5 w-4 shrink-0 overflow-hidden rounded-full bg-text-primary/15 ${className}`}>
      <span className={`absolute inset-y-0 start-0 rounded-full ${USAGE_TONE[level].bar}`} style={{ width: `${Math.max(left, left > 0 ? 8 : 0)}%` }} />
    </span>
  );
}

/** The card's name: its label, or "Usage". */
const nameOf = (card: UsageCard, t: Translate) => card.label ?? t("cards.usage.title");

/** What a screen reader says of the meter: "Claude: 62% left, resets 18:00", "… (not updated lately)". */
function meterLabel(entry: UsageEntry, level: UsageLevel, now: number, t: Translate, language: ReturnType<typeof useI18n>["language"]): string {
  const { card } = entry;
  const said = card.resetsAt && card.resetsAt > now
    ? t("cards.usage.labelResets", { name: nameOf(card, t), left: usageLeft(card), time: resetTime(card.resetsAt, now, language) })
    : t("cards.usage.label", { name: nameOf(card, t), left: usageLeft(card) });
  return level === "stale" ? `${said} (${t("cards.usage.stale")})` : said;
}

/**
 * The meter on a chat's row: the gauge and the percent, in the level's colour (none while there is plenty). `reset`:
 * with when the window starts again ("62% · 18:00"), as a wide header shows it (a phone's keeps to the percent).
 */
export function UsagePill({ entry, testId, reset = false, className = "" }: { entry: UsageEntry; testId: string; reset?: boolean; className?: string }) {
  const { t, language } = useI18n();
  const ref = useRef<HTMLSpanElement>(null);
  const now = useMinuteClock(ref);
  const level = usageLevel(entry, now);
  const left = usageLeft(entry.card);
  const tone = USAGE_TONE[level];
  const label = meterLabel(entry, level, now, t, language);
  const resets = reset && level !== "stale" && entry.card.resetsAt ? resetTime(entry.card.resetsAt, now, language) : undefined;
  return (
    <span ref={ref} role="img" aria-label={label} title={label} data-testid={testId} data-level={level} data-left={left}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 h-[18px] text-[11px] font-medium leading-none tabular-nums whitespace-nowrap ${tone.pill} ${tone.text} ${className}`}>
      <UsageGauge left={left} level={level} />
      <span dir="ltr">{left}%</span>
      {/* A phone's header has no room for the time beside the contact's status: there the details say it. */}
      {resets && <span data-testid={`${testId}-resets`} className="inline-flex items-center gap-1 max-md:hidden"><span aria-hidden="true" className="opacity-60">·</span><span>{resets}</span></span>}
    </span>
  );
}

/** The details: what is left of which window and when it resets, the account, the other windows, when it was said. */
export function UsageDetails({ entry, now }: { entry: UsageEntry; now: number }) {
  const { t, language } = useI18n();
  const { card } = entry;
  const level = usageLevel(entry, now);
  const ago = agoIn(language);
  // "18:00 · in 3 h": the time, and how long until then.
  const when = (at: number) => `${resetTime(at, now, language)} · ${untilIn(language)(at, now)}`;
  // A reset that has passed is no time to come: "reset 1 d ago", muted, as what was left before it says nothing now.
  const past = (at: number | undefined): at is number => at !== undefined && at <= now;
  const wasReset = (at: number) => t("cards.usage.wasReset", { ago: ago(at / 1000, now / 1000) });
  type Row = [term: string, value: ReactNode, key: string, past?: boolean];
  const rows: Row[] = [
    [t("cards.usage.leftLabel"), <><span dir="ltr">{usageLeft(card)}%</span>{card.window && <> · <bdi>{card.window}</bdi></>}</>, "left"],
    ...(card.used !== undefined && card.limit !== undefined ? [[t("cards.usage.usedLabel"), t("cards.usage.used", { used: card.used, limit: card.limit }), "used"] as Row] : []),
    ...(card.resetsAt ? [[t("cards.usage.resetsLabel"), past(card.resetsAt) ? wasReset(card.resetsAt) : when(card.resetsAt), "resets", past(card.resetsAt)] as Row] : []),
    ...(card.account ? [[t("cards.usage.accountLabel"), <bdi>{card.account}</bdi>, "account"] as Row] : []),
    ...(card.windows ?? []).map((w, i) => [w.window, <>{t("cards.usage.left", { left: w.left })}{w.resetsAt && <> · {past(w.resetsAt) ? wasReset(w.resetsAt) : t("cards.usage.resets", { time: resetTime(w.resetsAt, now, language) })}</>}</>, `window-${i}`, past(w.resetsAt)] as Row),
    [t("cards.usage.updatedLabel"), ago(usageReadAt(entry) / 1000, now / 1000), "updated"],
  ];
  return (
    <div data-testid="usage-details" data-level={level} className="flex flex-col gap-1.5 text-xs leading-snug">
      {level === "stale" && <p data-testid="usage-details-stale" className="m-0 text-text-muted">{t("cards.usage.staleHint")}</p>}
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {rows.map(([term, value, key, old]) => (
          <div key={key} data-testid={`usage-details-${key}`} data-past={old ? "" : undefined} className="contents">
            <dt className="text-text-muted"><bdi>{term}</bdi></dt>
            <dd className={`m-0 min-w-0 [overflow-wrap:anywhere] ${old ? "text-text-muted" : "text-text-primary"}`}>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Where the popover goes: under the pill, from its start edge, inside the window and its safe area. */
function usePlace(phone: boolean, anchorRef: RefObject<HTMLElement | null>, width: number) {
  const [place, setPlace] = useState<{ left: number; top: number; width: number; maxHeight?: number }>();
  useLayoutEffect(() => {
    if (phone) return;
    const fit = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const vw = document.documentElement.clientWidth || window.innerWidth, vh = window.innerHeight;
      const safe = safeAreaInsets();
      const leftEdge = safe.left + 8, rightEdge = safe.right + 8, bottomEdge = safe.bottom + 8;
      const opener = anchor.getBoundingClientRect();
      const w = Math.min(width, Math.max(0, vw - leftEdge - rightEdge));
      const start = getComputedStyle(anchor).direction === "rtl" ? opener.right - w : opener.left;
      const top = opener.bottom + 4;
      const maxHeight = vh > 0 ? Math.max(0, vh - top - bottomEdge) : undefined;
      setPlace({ left: Math.max(leftEdge, Math.min(start, vw - rightEdge - w)), top, width: w, maxHeight });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [phone, anchorRef, width]);
  return place;
}

function UsagePanel({ entry, anchorRef, onClose }: { entry: UsageEntry; anchorRef: RefObject<HTMLElement | null>; onClose: () => void }) {
  const { t } = useI18n();
  const phone = useIsMobile();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId(), infoId = useId();
  const [info, setInfo] = useState(false);
  const now = useMinuteClock(ref);
  const place = usePlace(phone, anchorRef, 300);
  useOutsideDismiss(ref, true, onClose, anchorRef);
  useTabTrap(ref);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
  const body = <>
    <div className={`flex shrink-0 items-center gap-1.5 ps-3 pe-1.5 ${phone ? "pt-4" : "pt-2"}`}>
      {phone && <div aria-hidden="true" className="absolute inset-x-0 top-1.5 mx-auto h-1 w-9 rounded-full bg-border-bright" />}
      {/* The name cuts itself, in its own direction: cut by the title in the page's, a Latin name lost its start in Arabic. */}
      <h2 id={titleId} className="m-0 min-w-0 flex-1 text-sm font-semibold text-text-primary"><bdi className="block truncate">{nameOf(entry.card, t)}</bdi></h2>
      <InfoButton open={info} onToggle={() => setInfo(!info)} controls={infoId} testId="chat-usage-info" />
      <button type="button" data-testid="chat-usage-close" onClick={onClose} aria-label={t("cards.panel.close")} title={t("cards.panel.close")}
        className="tap-target max-md:ms-3 grid h-8 w-8 shrink-0 place-items-center rounded-full text-text-muted hover:text-text-primary hover:bg-surface-hover cursor-pointer">
        <svg {...icon}><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
    </div>
    <div className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${phone ? "pb-safe" : ""}`}>
      {info && <p id={infoId} data-testid="chat-usage-info-text" className="m-0 px-3 pt-1 text-xs leading-relaxed text-text-secondary">{t("cards.usage.info")}</p>}
      <div className={`px-3 pt-2 ${phone ? "pb-5" : "pb-3"}`}><UsageDetails entry={entry} now={now} /></div>
    </div>
  </>;
  // One tree for the sheet and the popover: a phone turned across 768 px keeps the same panel and the focus in it.
  return createPortal(<>
    {phone && <div aria-hidden="true" className="fixed inset-0 z-50 bg-black/40 animate-fade-in" />}
    <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-testid="chat-usage-panel" data-layout={phone ? "sheet" : "popover"}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}
      style={phone ? undefined : place ? { left: place.left, top: place.top, width: place.width, maxHeight: place.maxHeight } : { visibility: "hidden" }}
      className={phone
        ? "fixed inset-x-0 bottom-0 z-50 flex max-h-[calc(100dvh_-_2.5rem_-_env(safe-area-inset-top))] flex-col rounded-t-2xl border-t border-border bg-surface-alt pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] shadow-2xl outline-none animate-fade-in"
        : "fixed z-50 flex flex-col overflow-hidden rounded-lg border border-border bg-surface-alt shadow-lg outline-none animate-fade-in"}>{body}</div>
  </>, document.body);
}

/** The meter in a chat's header, with when it resets on a wide one: a tap opens the details (a sheet on a phone). */
export function UsageButton({ entry }: { entry: UsageEntry }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => {
    const at = document.activeElement;
    setOpen(false);
    if (!at || at === document.body || at.closest("[data-testid=chat-usage-panel]")) button.current?.focus({ preventScroll: true });
  };
  return (
    <span ref={ref} className="inline-flex shrink-0">
      <button ref={button} type="button" data-testid="chat-usage-open" aria-haspopup="dialog" aria-expanded={open} onClick={() => (open ? close() : setOpen(true))}
        className="relative inline-flex rounded-full cursor-pointer hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent">
        <UsagePill entry={entry} testId="chat-usage" reset />
      </button>
      {open && <UsagePanel entry={entry} anchorRef={ref} onClose={close} />}
    </span>
  );
}

/**
 * A usage card in the chat: one quiet line (the gauge, the name, what is left, when it resets) with the card's time and
 * marks at its end; a tap, a click or Enter opens the details in place. Updates are edits: it stays one message.
 */
export function UsageView({ card, at, time, marks }: { card: UsageCard; at: number; time?: ReactNode; marks?: ReactNode }) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const now = useMinuteClock(ref);
  const entry: UsageEntry = { card, messageId: "", at };
  const level = usageLevel(entry, now);
  const left = usageLeft(card);
  const resets = level !== "stale" && card.resetsAt ? t("cards.usage.resets", { time: resetTime(card.resetsAt, now, language) }) : undefined;
  return (
    <div ref={ref} data-testid="status-card" data-kind="usage" data-card-id={card.id} data-level={level} data-left={left} data-open={open ? "" : undefined} className="w-full min-w-0 text-start">
      {/* Two short lines, as a task's: the meter, the name and what is left; then when it resets, and the card's time. */}
      <button type="button" data-testid="status-card-toggle" data-press-through aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)}
        className="block w-full cursor-pointer rounded-t-[9px] px-3.5 pt-2.5 pb-1 text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
        <span className="flex min-w-0 items-center gap-2">
          <UsageGauge left={left} level={level} className="!w-6 !h-2" />
          <bdi data-testid="status-card-title" className="min-w-0 flex-1 truncate chat-text-card-heading font-semibold chat-text-leading-5">{nameOf(card, t)}</bdi>
          <span className={`shrink-0 chat-text-card-small font-medium chat-text-leading-5 tabular-nums ${USAGE_TONE[level].text}`}>{t("cards.usage.left", { left })}</span>
        </span>
      </button>
      {open && <div id={detailsId} className="mx-3.5 mt-1 border-t border-text-primary/10 pb-1 pt-2"><UsageDetails entry={entry} now={now} /></div>}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-3.5 pb-2 pt-1 chat-text-card-meta chat-text-leading-4 text-text-secondary">
        {resets && <span data-testid="status-card-resets" className="min-w-0 truncate">{resets}</span>}
        {(time || marks) && <span className="ms-auto flex shrink-0 items-center gap-[3px] text-[11px]">{time}{marks}</span>}
      </div>
    </div>
  );
}
