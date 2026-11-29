import { ACTIVE_TASK_STATUSES, taskProgress, usageLeft, type AppCard, type EscrowCard, type RoutineCard, type RunResult, type StatusCard, type TaskCard, type TaskStatus, type UsageCard } from "@ghostly/core";
import type { Translate } from "../contexts/I18nContext";
import { installedApps } from "./apps/installed";
import { sharedRows, sharedTail } from "./chatRows";
import { isolate } from "./ownStatus";

/*
 * The status cards of a chat or group, as its Tasks panel lists them (WISP 405 · Status Cards): the newest message of
 * each card (per author, kind and id) stands for it; per sender, its tasks still going, then its routines; the
 * finished tasks last.
 */

/** What the panel needs of a row: a 1:1 chat's and a group's messages both have it. */
export interface CardRow { id: string; card?: StatusCard; sender: string; member?: string; timestamp: number; edit?: { at: number } }

export interface CardEntry {
  messageId: string;
  card: PanelCard;
  /** Who sent it: `me`, `peer`, or a group member's key. */
  author: string;
  /** When it last changed: its last update, else when it was sent. */
  at: number;
  /** A task still going (queued, running, blocked): counted on the Tasks button. */
  active: boolean;
}

const author = (row: CardRow) => row.member ?? row.sender;

export function isActiveCard(card: StatusCard): boolean {
  return card.kind === "task" && ACTIVE_TASK_STATUSES.includes(card.status);
}

/** Every card of these rows (oldest first, as a chat keeps them), the newest message of each, in the panel's order. */
export function cardEntries(rows: readonly CardRow[]): CardEntry[] {
  const latest = new Map<string, CardEntry>();
  for (const row of rows) {
    // Only tasks and routines: a message's buttons are not a status the panel follows, nor is a bot's usage.
    if (!panelCard(row.card)) continue;
    const key = `${author(row)}\n${row.card.kind}\n${row.card.id}`;
    latest.delete(key);
    latest.set(key, { messageId: row.id, card: row.card, author: author(row), at: row.edit?.at ?? row.timestamp, active: isActiveCard(row.card) });
  }
  const rank = (e: CardEntry) => (e.card.kind === "routine" ? 2 : e.active ? 0 : 1);
  return [...latest.values()].sort((a, b) => rank(a) - rank(b) || b.at - a.at);
}

/** A group's cards, one list per sender: senders with more tasks going first, then the most recently changed. */
export function cardsBySender(entries: readonly CardEntry[]): { author: string; active: number; entries: CardEntry[] }[] {
  const by = new Map<string, CardEntry[]>();
  for (const entry of entries) by.set(entry.author, [...(by.get(entry.author) ?? []), entry]);
  const latest = (list: CardEntry[]) => Math.max(...list.map((e) => e.at));
  return [...by].map(([author, list]) => ({ author, active: activeTaskCount(list), entries: list }))
    .sort((a, b) => b.active - a.active || latest(b.entries) - latest(a.entries));
}

/** A sender's part of the Tasks panel: its tasks still going, then its routines. */
export interface PanelSection {
  /** The sender; empty in a 1:1 chat, where the panel has one section and no names. */
  author: string;
  active: CardEntry[];
  routines: CardEntry[];
}

/**
 * The Tasks panel, top to bottom: one section per sender (in a group; one without a name in a 1:1 chat), each with its
 * tasks still going and then its routines, the senders with more going first; the finished tasks of everyone after.
 */
export function panelModel(entries: readonly CardEntry[], grouped: boolean): { active: number; routines: number; sections: PanelSection[]; finished: CardEntry[] } {
  const going = entries.filter((e) => e.card.kind !== "task" || e.active);
  const senders = grouped ? cardsBySender(going) : going.length ? [{ author: "", entries: going }] : [];
  return {
    active: activeTaskCount(entries),
    routines: entries.filter((e) => e.card.kind === "routine").length,
    sections: senders.map(({ author, entries: list }) => ({
      author,
      active: list.filter((e) => e.active),
      routines: sortRoutines(list.filter((e) => e.card.kind === "routine")),
    })),
    finished: entries.filter((e) => e.card.kind === "task" && !e.active),
  };
}

/** Routines in the order the panel lists them: a failed last run first, then the next to run, the paused ones last. */
export function sortRoutines<E extends { card: PanelCard }>(entries: readonly E[]): E[] {
  const rank = (card: RoutineCard) => (card.state === "paused" ? 2 : card.lastRun?.result === "failed" ? 0 : 1);
  const next = (card: RoutineCard) => (card.state === "active" && card.nextRunAt) || Number.MAX_SAFE_INTEGER;
  return [...entries].sort((a, b) => {
    const x = a.card as RoutineCard, y = b.card as RoutineCard;
    return rank(x) - rank(y) || next(x) - next(y);
  });
}

/** What some routines come to, on one line: how many, the soonest next run, and how their last runs went. */
export interface RoutineSummary { count: number; next?: number; failed: number; ran: number }

export function routineSummary(cards: readonly RoutineCard[]): RoutineSummary {
  const nexts = cards.filter((c) => c.state === "active" && c.nextRunAt).map((c) => c.nextRunAt!);
  return {
    count: cards.length,
    ...(nexts.length && { next: Math.min(...nexts) }),
    failed: cards.filter((c) => c.lastRun?.result === "failed").length,
    ran: cards.filter((c) => c.lastRun).length,
  };
}

/** Routine cards in a row from one sender, from this many, fold into one row of the chat. */
export const ROUTINE_STACK_MIN = 3;

/**
 * The chat's runs of routine cards from one sender, at least `ROUTINE_STACK_MIN` in a row, by the id of each run's first
 * message: the chat draws a run as one row (`RoutineStack`). `messageOf` is a row's message, if it is one.
 */
export function routineStacks<R, M extends { id: string; card?: StatusCard; sender: string; member?: string }>(rows: readonly R[], messageOf: (row: R) => M | undefined): Map<string, M[]> {
  return stacksOf(routineRuns(rows, messageOf, [], 0));
}

/**
 * `routineStacks` for one chat's rows as its list changes: the runs before the first row a new list does not have the
 * same (or before the run still going there, which the new rows may go on) are the ones found before, and only the
 * rows after are read.
 */
export function routineStacksReader<R, M extends { id: string; card?: StatusCard; sender: string; member?: string }>(messageOf: (row: R) => M | undefined): (rows: readonly R[]) => Map<string, M[]> {
  let list: readonly R[] = [];
  let runs: RoutineRun<M>[] = [];
  let stacks = new Map<string, M[]>();
  return rows => {
    if (rows === list) return stacks;
    let from = sharedRows(list, rows);
    // Rows that changed in their places, none of them a routine card before or after: the runs are the ones found before.
    const end = rows.length === list.length ? list.length - sharedTail(list, rows) : -1;
    const routine = (row: R) => messageOf(row)?.card?.kind === "routine";
    let alike = end >= 0;
    for (let i = from; alike && i < end; i++) alike = !routine(rows[i]!) && !routine(list[i]!);
    if (alike) {
      list = rows;
      return stacks;
    }
    const last = from ? messageOf(rows[from - 1]!) : undefined;
    if (last?.card?.kind === "routine") {
      while (from > 0) {
        const m = messageOf(rows[from - 1]!);
        if (m?.card?.kind !== "routine" || (m.member ?? m.sender) !== (last.member ?? last.sender)) break;
        from--;
      }
    }
    let kept = runs.length;
    while (kept > 0 && runs[kept - 1]!.at >= from) kept--;
    runs = routineRuns(rows, messageOf, runs.slice(0, kept), from);
    list = rows;
    stacks = stacksOf(runs);
    return stacks;
  };
}

/** A run of routine cards from one sender, at least `ROUTINE_STACK_MIN`, and the index of its first row. */
interface RoutineRun<M> { at: number; run: M[] }

/** `runs`, the runs before row `from` (none going on there), with those of the rows from it on. */
function routineRuns<R, M extends { id: string; card?: StatusCard; sender: string; member?: string }>(rows: readonly R[], messageOf: (row: R) => M | undefined, runs: RoutineRun<M>[], from: number): RoutineRun<M>[] {
  let run: M[] = [], at = from;
  const end = () => { if (run.length >= ROUTINE_STACK_MIN) runs.push({ at, run }); run = []; };
  for (let i = from; i < rows.length; i++) {
    const m = messageOf(rows[i]!);
    if (m?.card?.kind !== "routine") { end(); continue; }
    if (run.length && (run[0].member ?? run[0].sender) !== (m.member ?? m.sender)) end();
    if (!run.length) at = i;
    run.push(m);
  }
  end();
  return runs;
}

function stacksOf<M extends { id: string }>(runs: readonly RoutineRun<M>[]): Map<string, M[]> {
  return new Map(runs.map(({ run }) => [run[0]!.id, run]));
}

/** How many tasks are still going: the number on the Tasks button. */
export function activeTaskCount(entries: readonly CardEntry[]): number {
  return entries.filter((e) => e.active).length;
}

/** How many cards are going: the tasks still going and the routines not paused. A phone's ⋮ counts these, and has Tasks only with one. */
export function goingCardCount(entries: readonly CardEntry[]): number {
  return entries.filter((e) => e.active || (e.card.kind === "routine" && e.card.state === "active")).length;
}

/**
 * A status's dot, bar and word: the accent while it runs, success with ✓ when done, red with ✕ when it failed, amber
 * when blocked (the word in the warn ink, which a light theme darkens to 4.5:1), muted while queued or once cancelled.
 */
export const STATUS_TONE: Record<TaskStatus, { dot: string; bar: string; label: string; mark?: string }> = {
  queued: { dot: "bg-text-muted", bar: "bg-text-muted", label: "text-text-primary/65" },
  running: { dot: "bg-accent", bar: "bg-accent", label: "text-accent" },
  blocked: { dot: "bg-amber-500", bar: "bg-amber-500", label: "text-warn-ink" },
  done: { dot: "bg-success", bar: "bg-success", label: "text-success", mark: "✓" },
  failed: { dot: "bg-danger", bar: "bg-danger", label: "text-danger-ink", mark: "✕" },
  cancelled: { dot: "bg-text-muted", bar: "bg-text-muted", label: "text-text-primary/65" },
};

/** A task that is over: done, failed or cancelled. It no longer says what it is doing now. */
export const isFinished = (status: TaskStatus) => status === "done" || status === "failed" || status === "cancelled";

/** A routine run's dot, word and mark: green ✓ when it went well, red ✕ when it failed, muted – when it was skipped. */
export const RESULT_TONE: Record<RunResult, { dot: string; label: string; mark: string }> = {
  ok: { dot: "bg-success", label: "text-success", mark: "✓" },
  failed: { dot: "bg-danger", label: "text-danger-ink", mark: "✕" },
  skipped: { dot: "bg-text-muted", label: "text-text-primary/65", mark: "–" },
};

/** "in 3 h", "tomorrow" in the interface's language: a routine's next run from now. */
export function untilIn(language: string): (at: number, now?: number) => string {
  return (at, now = Date.now()) => {
    const d = Math.max(0, (at - now) / 1000);
    const rtf = new Intl.RelativeTimeFormat(language, { numeric: "auto", style: "short" });
    if (d < 60) return rtf.format(0, "second");
    if (d < 3600) return rtf.format(Math.round(d / 60), "minute");
    if (d < 86_400) return rtf.format(Math.round(d / 3600), "hour");
    return rtf.format(Math.round(d / 86_400), "day");
  };
}

/**
 * A card a message shows as, instead of its text: a task, a routine, a bot's usage (WISP 405 § Usage) or a 2-of-3
 * Taproot escrow (WISP 208). A message with buttons shows its text.
 */
export type ShownCard = TaskCard | RoutineCard | UsageCard | EscrowCard;

/** Whether a message shows as its card: a kind this app draws. Anything else shows the message's text. */
export function showsCard(card: StatusCard | undefined): card is ShownCard {
  return card?.kind === "task" || card?.kind === "routine" || card?.kind === "usage" || card?.kind === "escrow";
}

/** Status edge stripe colour for a 2-of-3 Taproot escrow card. */
export function escrowEdgeTone(card: EscrowCard): string {
  if (card.state === "disputed") return "bg-danger";
  if (card.state === "settled" || card.state === "funded_confirmed") return "bg-success";
  if (card.state === "funded_mempool" || card.state === "settling") return "bg-amber-500";
  if (card.state === "cancelled") return "bg-text-muted";
  return "bg-accent";
}

/** A card the Tasks panel and board follow: a task or a routine. A bot's usage is its chat's meter instead. */
export type PanelCard = TaskCard | RoutineCard;

export function panelCard(card: StatusCard | undefined): card is PanelCard {
  return card?.kind === "task" || card?.kind === "routine";
}

/**
 * "1 hr 20 min", "12 min", "2 days 3 hr" in the interface's language: how long something took, to the minute (at least
 * one), in at most two units. Intl's own unit words (`NumberFormat`), as not every engine has `Intl.DurationFormat`
 * yet. The formats are made once per language.
 */
export function durationIn(language: string): (ms: number) => string {
  let units = DURATION_UNITS.get(language);
  if (!units) {
    const make = (unit: "day" | "hour" | "minute") => new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "short" });
    units = { day: make("day"), hour: make("hour"), minute: make("minute") };
    DURATION_UNITS.set(language, units);
  }
  const { day, hour, minute } = units;
  const two = (a: string, b: string | false) => (b ? `${a} ${b}` : a);
  return (ms) => {
    const minutes = Math.max(1, Math.floor(ms / 60_000));
    if (minutes < 60) return minute.format(minutes);
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return two(hour.format(hours), minutes % 60 > 0 && minute.format(minutes % 60));
    return two(day.format(Math.floor(hours / 24)), hours % 24 > 0 && hour.format(hours % 24));
  };
}
const DURATION_UNITS = new Map<string, Record<"day" | "hour" | "minute", Intl.NumberFormat>>();

/** How long a task has been at it (`taskElapsed`): waiting, running or blocked so far, or how long it took. */
export interface TaskElapsed { kind: "queued" | "running" | "blocked" | "took"; ms: number }

/**
 * How long a task has been at it, from when the bot said it started: while it waits, runs or is blocked, until now
 * (the card says nothing of when its status changed); once done or failed, until its last update (`end`, the
 * message's last change, when the card gives none). Nothing without a start, or for a cancelled task.
 */
export function taskElapsed(card: TaskCard, now: number, end?: number): TaskElapsed | undefined {
  if (!card.startedAt || card.status === "cancelled") return undefined;
  if (card.status === "done" || card.status === "failed") {
    const until = card.updatedAt ?? end;
    return until !== undefined && until >= card.startedAt ? { kind: "took", ms: until - card.startedAt } : undefined;
  }
  return { kind: card.status, ms: Math.max(0, now - card.startedAt) };
}

/** What a screen reader says of a card as a whole: "Task: Fix relay rotation, Running, 67%", "Routine: Nightly, Paused". */
export function cardLabel(t: Translate, card: ShownCard): string {
  if (card.kind === "escrow") return `🔒 ${isolate(card.title)} · ${card.amountSats.toLocaleString("en-US")} sats`;
  if (card.kind === "usage") return t("cards.usage.label", { name: card.label ?? t("cards.usage.title"), left: usageLeft(card) });
  if (card.kind === "routine") return t("cards.routine.label", { name: card.name, state: t(`cards.routine.state.${card.state}`) });
  const progress = taskProgress(card);
  const status = t(`cards.task.status.${card.status}`);
  return progress === undefined ? t("cards.task.label", { title: card.title, status }) : t("cards.task.labelProgress", { title: card.title, status, progress });
}

/**
 * A card's line where a message's text would be (a quote, the pinned bar, the chat list): its title, ↻ and a routine's
 * name, or a usage's label and percent left ("📊 Claude · 62%").
 */
export function cardLine(card: ShownCard): string {
  if (card.kind === "escrow") return `🔒 ${card.title}`;
  if (card.kind === "usage") return `📊 ${card.label ? `${card.label} · ` : ""}${usageLeft(card)}%`;
  return card.kind === "task" ? card.title : `↻ ${card.name}`;
}

/**
 * Whether a chat draws an app card as a card (WISP 405 § An app): a 1:1 chat, where Apps shows (`appsOn`,
 * `useAppsAvailable`). `chat` is the message's chat as its bubble is given it (`MessageBubble`'s `linkId`): a paired
 * chat's id, a group's `group:<id>`, or none (a v0.4 chat). In a group, a v0.4 chat or with Apps off, the message reads
 * as its text, as an older app shows it. The bubble and every other view of the message (a quote, the pinned bar, the
 * chat list, Saved, the screen reader) follow this one rule, so none of them says something the bubble does not.
 */
export function appCardsShown(chat: string | undefined, appsOn: boolean): boolean {
  return appsOn && !!chat && !chat.startsWith("group:");
}

/**
 * An app card's line where a message's text would be (the chat list, a quote, the pinned bar, Saved, the screen
 * reader): "🧩 App: Chess 1.2.0" in the reader's language. Its text is the English fallback an older app shows, with
 * the bundle's link (WISP 405 § An app). An app installed here is named as its card names it, by its own title and
 * version, never the sender's words for it (`installed`: the list as last read). None for any other message, and none
 * where its chat does not draw it as a card (`shown`: `appCardsShown`), where the message's text is read instead.
 * The title and the version are each isolated: in Arabic, a card with no version, "Chess!", read "!Chess", and an Arabic
 * title in an English line put the version before it; the version's own isolate keeps "1.2.0-beta.1" whole in Arabic.
 */
export function appCardLine(card: StatusCard | Pick<AppCard, "kind" | "ref" | "title" | "version"> | undefined, shown: boolean, t: Translate, installed = installedApps()): string | undefined {
  if (!shown || card?.kind !== "app") return undefined;
  const { title, version } = installed?.find((app) => app.ref === card.ref) ?? card;
  return `🧩 ${t("apps.card.label", { title: version ? `${isolate(title)} ${isolate(version)}` : isolate(title) })}`;
}

const PLS_GENERATED_SUMMARY_RE = /^(?:🔒|🤝|✍️|🔑|📝|⛓️|✅|⚖️|⏱️|🚫|⚠️)\s/u;
const PLS_CARD_HEADER_FIELD_RE = /^(?:state|role|address|funding|settlement|link|terms):/i;

function parsePlsEscrowFences(text: string): { validEscrowFences: number; outsideLines: string[] } | null {
  const lines = text.split("\n");
  const outsideLines: string[] = [];
  let activeFence:
    | { target: true; tag: "pls-escrow" | "pls-escrow-card"; buf: string[] }
    | { target: false; ch: "`" | "~"; len: number }
    | null = null;
  let validEscrowFences = 0;

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let indent = 0;
    while (indent < line.length && line.charCodeAt(indent) === 0x20 && indent < 4) indent++;
    const ch = indent < 4 && indent < line.length ? line[indent] : "";
    let len = 0;
    if (ch === "`" || ch === "~") {
      while (indent + len < line.length && line[indent + len] === ch) len++;
    }
    const isFence = len >= 3;
    const rest = isFence ? line.slice(indent + len).trim() : "";

    if (!activeFence) {
      if (isFence && !(ch === "`" && rest.includes("`"))) {
        if (ch === "`" && len === 3 && (rest === "pls-escrow" || rest === "pls-escrow-card")) {
          activeFence = { target: true, tag: rest, buf: [] };
        } else {
          activeFence = { target: false, ch: ch as "`" | "~", len };
        }
        continue;
      }
      const trimmed = line.trim();
      if (trimmed) outsideLines.push(trimmed);
      continue;
    }

    if (
      isFence &&
      ((activeFence.target && ch === "`" && len >= 3) ||
        (!activeFence.target && ch === activeFence.ch && len >= activeFence.len)) &&
      rest.length === 0
    ) {
      if (activeFence.target) {
        try {
          const parsed = JSON.parse(activeFence.buf.join("\n").trim()) as Record<string, unknown>;
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            (parsed.t === "escrow" || parsed.kind === "escrow")
          ) {
            validEscrowFences++;
          }
        } catch {
          return null;
        }
      }
      activeFence = null;
      continue;
    }

    if (activeFence.target) {
      activeFence.buf.push(line);
    }
  }

  if (activeFence?.target) return null;
  return { validEscrowFences, outsideLines };
}

/**
 * Fast synchronous check identifying pure WISP 208 (`pls-escrow/1`) protocol transport messages
 * so they are ingested by `EscrowOps` into the sticky top `ActiveEscrowBar` without cluttering
 * the chat or group message scroll with raw JSON code blocks or duplicate inline cards.
 * Human prose messages explaining or quoting a block in documentation remain visible (`false`).
 */
export function isHiddenPlsEscrowProtocolMessage(message: {
  text: string;
  card?: { kind?: string };
  event?: unknown;
  systemEvent?: unknown;
  callEvent?: unknown;
}): boolean {
  if (message.event || message.systemEvent || message.callEvent) return false;
  if (message.card?.kind === "escrow") return true;
  if (typeof message.text !== "string" || !message.text.includes("```pls-escrow")) return false;
  if (message.text.length > 96_000) return false;

  const parsed = parsePlsEscrowFences(message.text);
  if (!parsed || parsed.validEscrowFences === 0) return false;

  const { outsideLines } = parsed;
  if (outsideLines.length === 0) return true;

  if (/^\[escrow\s+esc_[a-z0-9]{8,48}\]/i.test(outsideLines[0]!) && outsideLines.length <= 10) {
    return outsideLines.slice(1).every((l) => PLS_CARD_HEADER_FIELD_RE.test(l));
  }

  if (outsideLines.length === 1 && outsideLines[0]!.length <= 240) {
    return PLS_GENERATED_SUMMARY_RE.test(outsideLines[0]!);
  }

  return false;
}

/** Clean 1-line summary for sidebar previews when the newest row is a WISP 208 protocol frame. */
export function plsEscrowPreviewLine(text: string): string | undefined {
  if (!text.includes("```pls-escrow")) return undefined;
  const parsed = parsePlsEscrowFences(text);
  if (!parsed || parsed.validEscrowFences === 0) return undefined;
  const head = parsed.outsideLines[0];
  if (head && !/^\[escrow\s/i.test(head)) return head;
  return "🔒 Taproot Escrow";
}
