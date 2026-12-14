import type { Translate } from "../locales/translate";
import { sharedRows, sharedTail } from "./chatRows";
import type { Language } from "./settings";
import { forgetFormats, formatAt } from "./time";

/** The local midnight starting the day `at` is on. */
export function dayOf(at: number): number {
  return new Date(at).setHours(0, 0, 0, 0);
}

/**
 * The local midnight of the day after the one starting at `day` (a day of 23 or 25 hours where the clocks change). Its
 * own midnight: a day whose midnight the clocks skipped (Cairo, Santiago) starts at 01:00, and the next one at 00:00.
 */
export function nextDay(day: number): number {
  const date = new Date(day);
  date.setDate(date.getDate() + 1);
  return date.setHours(0, 0, 0, 0);
}

/**
 * The day each row of a timeline goes under, by its time (`NaN` for none: rows before any dated one). Never a day before
 * the row above's: a row dated earlier than the day it follows (a member's clock behind, a late catch-up) stays in that
 * day, so the rows keep their order and each day has one label. The last day is kept as its two midnights: a history
 * comes in time order, so a Date is made once a day, not once a row (local time is slow).
 */
export function rowDays(times: readonly number[]): number[] {
  return daysOn([], times.length, i => times[i]!);
}

/**
 * The device's time zone now, as a key that changes with it: its name and its offset from UTC now. A browser follows a
 * change of the device's zone with the page open (a trip), and the local midnights found before are then another
 * zone's.
 */
export function zoneNow(): string {
  return `${Intl.DateTimeFormat().resolvedOptions().timeZone} ${new Date().getTimezoneOffset()}`;
}

/**
 * `rowDays` for one chat's rows as its list changes, each row's time by `timeOf`: a row's day comes from the rows above
 * it, so the days of the rows a new list has the same from its start are the ones found before, and only the rest are
 * found. All of them again when the zone changed (`zoneNow`), even for the same list. A new array for each new list
 * but one whose rows changed in their places, each with its time; it is never changed once given.
 */
export function rowDaysReader<R>(timeOf: (row: R) => number): (rows: readonly R[]) => readonly number[] {
  let list: readonly R[] = [];
  let days: readonly number[] = [];
  let zone = zoneNow();
  return rows => {
    const now = zoneNow();
    if (now !== zone) {
      zone = now;
      // The days are named by formatters kept in the zone they were built in: built again in this one.
      forgetFormats();
      list = [];
      days = [];
    }
    if (rows === list) return days;
    const same = sharedRows(list, rows);
    // Rows that changed in their places with their times (a reaction, an edit, a delivery mark): every day as it was.
    let end = rows.length === list.length ? list.length - sharedTail(list, rows) : -1;
    for (let i = same; i < end; i++) if (timeOf(rows[i]!) !== timeOf(list[i]!)) end = -1;
    if (end < 0) days = daysOn(days.slice(0, same), rows.length, i => timeOf(rows[i]!));
    list = rows;
    return days;
  };
}

/** `days`, the days of the first rows, with those of the rest up to `count`, each row's time by `timeAt`. */
function daysOn(days: number[], count: number, timeAt: (i: number) => number): number[] {
  let day = days.length ? days[days.length - 1]! : NaN, from = 0, to = -1;
  for (let i = days.length; i < count; i++) {
    const at = timeAt(i);
    if (Number.isFinite(at) && at > 0 && !(at < day)) {
      if (at < from || at >= to) {
        from = dayOf(at);
        to = nextDay(from);
      }
      day = from;
    }
    days.push(day);
  }
  return days;
}

/** The rows of a timeline's page (`rows`, from its row `from` on) in runs of one day, each with its day from `days`. */
export function byDay<R>(rows: readonly R[], days: readonly number[], from = 0): { day: number; rows: R[] }[] {
  const out: { day: number; rows: R[] }[] = [];
  rows.forEach((row, i) => {
    const day = days[from + i];
    const last = out[out.length - 1];
    if (last && (last.day === day || (Number.isNaN(last.day) && Number.isNaN(day)))) last.rows.push(row);
    else out.push({ day, rows: [row] });
  });
  return out;
}

/**
 * How a day of a chat is named above its messages: Today, Yesterday, else its weekday and date, with the year when it is
 * not this year's, in the interface's language. One formatter per language and year or none: a chat with a message a day
 * has a hundred days in its page, named again on each render. Yesterday is the day whose next is today: a day before
 * today's at today's hour is an hour into it where the clocks skipped today's midnight.
 */
export function dayLabel(day: number, today: number, language: Language, t: Translate): string {
  if (day === today) return t("chat.today");
  if (nextDay(day) === today) return t("chat.yesterday");
  const year = new Date(day).getFullYear() !== new Date(today).getFullYear();
  return formatAt(day, { weekday: "long", day: "numeric", month: "long", ...(year && { year: "numeric" }) }, language);
}
