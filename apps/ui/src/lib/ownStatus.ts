import { STATUS_TEXT_MAX, type StatusAvailability } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import type { Language } from "./settings";
import { formatAt } from "./time";

/*
 * This profile's own status and presence (WISP 401 § Presence and status): what the account menu's picker offers and
 * the Settings switch writes. The engine keeps the status and says it to every contact; nothing is kept here.
 */

/** In the order the picker shows them: the green, the reds, the amber. */
export const AVAILABILITIES: readonly StatusAvailability[] = ["available", "busy", "dnd", "away"];

/** The dot's colour by availability, from the theme's tokens: green, red, amber. */
export const AVAILABILITY_DOT: Record<StatusAvailability, string> = { available: "bg-success", busy: "bg-danger", dnd: "bg-danger", away: "bg-warn-ink" };

/** A few emoji a status often starts with; any other one from the full panel. */
export const STATUS_EMOJI = ["📅", "🍕", "🏠", "🚗", "🤒", "🌴", "🎧", "💻"] as const;

/** When a status ends: after a while, at the end of today or of this week, at a chosen time, never, or as it was. */
export const STATUS_ENDS = ["30m", "1h", "4h", "today", "week", "custom", "never"] as const;
export type StatusEnd = (typeof STATUS_ENDS)[number] | "keep";

const LENGTH: Partial<Record<StatusEnd, number>> = { "30m": 30 * 60_000, "1h": 60 * 60_000, "4h": 4 * 60 * 60_000 };

/** The day's first day of the week in this language (1 Monday … 7 Sunday), Monday where the browser cannot say. */
function firstDayOfWeek(language: string): number {
  try {
    const locale = new Intl.Locale(language) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    return locale.getWeekInfo?.().firstDay ?? locale.weekInfo?.firstDay ?? 1;
  } catch { return 1; }
}

/** When a status chosen now ends (Unix ms), undefined for no end. `custom` and `keep` are the picker's own. */
export function statusEnd(choice: Exclude<StatusEnd, "custom" | "keep">, language: string, now = Date.now()): number | undefined {
  if (choice === "never") return undefined;
  const length = LENGTH[choice];
  if (length) return now + length;
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  if (choice === "today") return midnight.getTime();
  // This week: up to the start of the next one, as the language counts weeks. Its own midnight: tomorrow's is 01:00
  // where the clocks skipped it (Cairo, Santiago), and moving the date keeps that hour.
  const day = midnight.getDay() || 7;
  midnight.setDate(midnight.getDate() + ((firstDayOfWeek(language) - day + 7) % 7));
  return midnight.setHours(0, 0, 0, 0);
}

/**
 * A status text's length as core counts it, in code points (an emoji like 😀 is one, a flag two). The field keeps whole
 * characters only (`useFittedNameField`): with one left, a flag does not go in at all rather than as half of itself.
 */
export const statusTextLength = (text: string) => [...text].length;
export const fitsStatusText = (text: string) => statusTextLength(text) <= STATUS_TEXT_MAX;

/**
 * "11:00", "Fri 18:00", or "Dec 3, 18:00" further on: when a status ends, in the app's language. An end at midnight
 * (Today's, This week's) is the last minute of the day before, "23:59": the next day's "00:00" reads as tomorrow.
 */
export function statusEndText(until: number, language: Language, now = Date.now()): string {
  const midnight = new Date(until).setHours(0, 0, 0, 0) === until;
  const end = new Date(midnight ? until - 60_000 : until), days = (end.getTime() - now) / 86_400_000;
  if (end.toDateString() === new Date(now).toDateString()) return formatAt(end.getTime(), { hour: "numeric", minute: "2-digit" }, language);
  return formatAt(end.getTime(), { ...(days < 6 ? { weekday: "short" } : { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" }, language);
}

/** A time as a datetime-local field writes it (local, to the minute). */
export function localDateTime(at: number): string {
  const d = new Date(at), two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The person's own words in a sentence: isolated, so a text in another direction cannot turn the sentence around. */
export const isolate = (text: string) => `⁨${text}⁩`;

export const STATUS_PICKER_EVENT = "open-status-picker";
/** Opens the picker over the app (StatusPickerHost), from wherever the account menu is. */
export function openStatusPicker(): void {
  window.dispatchEvent(new Event(STATUS_PICKER_EVENT));
}

/** Settings, "Share when I'm online": per profile, on unless switched off. */
export function setSharePresence(on: boolean): Promise<void> {
  return engine.call("updateSettings", { settings: { sharePresence: on } });
}
