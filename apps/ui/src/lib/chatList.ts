import { formatVideoDuration, formatVoiceDuration } from "@ghostly/core";
import { findMoney } from "./money";
import { plainText } from "./parse";
import { invoicePreview, moreMoneyPreview } from "./parse/money-preview";
import { plsEscrowPreviewLine } from "./statusCards";
import { englishT, type Translate } from "../locales/translate";
import { formatAt } from "./time";
import type { Language } from "./settings";

/**
 * A voice message's or a video's line in the person's language: the history keeps it in English (`fileMessageText`).
 * Undefined for any other file, whose line is its name. A message's file, or its length as a reaction's note keeps it.
 */
export function filePreview(file: { voice?: { duration: number }; video?: { duration: number } } | undefined, t: Translate): string | undefined {
  if (file?.voice) return t("chat.preview.voice", { duration: formatVoiceDuration(file.voice.duration) });
  if (file?.video) return t("chat.preview.video", { duration: formatVideoDuration(file.video.duration) });
  return undefined;
}

/** Previews already worked out, by language and message text: the list draws each row again on every change anywhere. */
const CACHES = new WeakMap<Translate, Map<string, string>>();
const PREVIEWS_KEPT = 256;

/**
 * A pasted invoice or token reads as what it is, not as its first characters; formatted text reads without its
 * markers, and a spoiler stays hidden. Worked out once per text.
 */
export function previewText(text: string, t: Translate = englishT): string {
  let previews = CACHES.get(t);
  if (!previews) CACHES.set(t, previews = new Map());
  const known = previews.get(text);
  if (known !== undefined) return known;
  const preview = readPreview(text, t);
  if (previews.size >= PREVIEWS_KEPT) previews.delete(previews.keys().next().value!);
  previews.set(text, preview);
  return preview;
}

function readPreview(text: string, t: Translate): string {
  const escrowLine = plsEscrowPreviewLine(text, t("chat.preview.escrow"));
  if (escrowLine) return escrowLine;
  const money = findMoney(text);
  if (!money) return plainText(text);
  if (money.type === "cashu") return t("chat.preview.ecash");
  if (money.type === "onchain" || money.type === "bolt12" || money.type === "ark" || money.type === "usdt" || money.type === "monero") return moreMoneyPreview(money, t);
  if (money.type === "lnurl") return `⚡ ${money.destination.kind === "address" ? t("chat.preview.lightningAddress") : "LNURL"} · ${money.destination.text}`;
  return invoicePreview(money.invoice, t);
}

/** How long ago, as short as a list's column allows ("now", "5m", "3h", "2d" in English), then the date. */
export function formatListTime(ts: number, now = Date.now(), language?: Language, t: Translate = englishT): string {
  const diff = now - ts;
  const minutes = Math.floor(diff / 60_000);
  const hours = Math.floor(diff / 3_600_000);
  const days = Math.floor(diff / 86_400_000);
  if (minutes < 1) return t("chat.listTime.now");
  if (minutes < 60) return t("chat.listTime.minutes", { count: minutes });
  if (hours < 24) return t("chat.listTime.hours", { count: hours });
  if (days < 7) return t("chat.listTime.days", { count: days });
  // A date from another year says which, as a chat's day labels do: "Dec 3" alone reads as this December.
  return formatAt(ts, new Date(ts).getFullYear() === new Date(now).getFullYear() ? LIST_DATE : LIST_DATE_YEAR, language);
}
/** A row's date, written by one formatter per language (`formatAt`): `toLocaleDateString` built one per row per render. */
const LIST_DATE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const LIST_DATE_YEAR: Intl.DateTimeFormatOptions = { ...LIST_DATE, year: "numeric" };
