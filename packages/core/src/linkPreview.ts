import { jpegSize } from "./avatar";

/**
 * A link preview as it travels with a chat message (WISP 401 § Link previews): what the sender's app read from the
 * page when the message was written, carried in the message so the reader never contacts the site. Every field
 * but the link is optional. The receiver checks it here and drops it, never the message, when anything is off.
 */
export interface LinkPreview {
  /** The link the preview is of: a link of the message's text, without its tracking parameters (`canonicalUrl`). */
  u: string;
  /** The page's title. */
  t?: string;
  /** Its description. */
  d?: string;
  /** The site's name ("YouTube"). */
  s?: string;
  /** A thumbnail redrawn by the sender: a JPEG `data:` URL (`LINK_PREVIEW_LIMITS.imageBytes`, `imageSide`). */
  i?: string;
}

export const LINK_PREVIEW_LIMITS = {
  urlChars: 2048,
  titleChars: 200,
  descriptionChars: 300,
  siteChars: 80,
  /** The thumbnail's JPEG bytes. Ghostly draws it at most 320 pixels wide and fits it under this. */
  imageBytes: 20_000,
  /** The largest side a thumbnail may declare in its header (a tiny file can claim a huge image). */
  imageSide: 640,
  /** The preview as JSON. With a text of 16 KiB the message frame stays under the 60 KiB a session takes. */
  jsonChars: 30 * 1024,
} as const;

const JPEG_PREFIX = "data:image/jpeg;base64,";

/**
 * Query parameters that only say where a click came from. They are dropped from a previewed link, and the card
 * shows and opens the link without them.
 */
const TRACKING_PARAMS = new Set([
  "fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "yclid", "twclid", "ttclid", "li_fat_id", "igshid", "igsh",
  "mc_cid", "mc_eid", "_hsenc", "_hsmi", "mkt_tok", "oly_anon_id", "oly_enc_id", "vero_id", "rb_clickid", "srsltid",
  "ref_src", "ref_url", "si", "__s", "s_cid", "spm",
]);
const isTracking = (name: string) => /^utm_/i.test(name) || TRACKING_PARAMS.has(name.toLowerCase());

const LINK_CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/**
 * Punctuation a sentence in Chinese, Japanese or Arabic puts right after a link, with no space: the ideographic comma
 * and full stop, the full-width ! , : ; ? and brackets, the corner quotes, the Arabic comma, semicolon and question
 * mark, the Urdu full stop. No address holds one as typed, so a link stops at the first.
 */
export const LINK_STOP_CHARS = "、。〈-】！（），：；？،؛؟۔";
const LINK_STOP = new RegExp(`[${LINK_STOP_CHARS}]`);

/**
 * What a link leaves out at its end: a sentence's punctuation ("…", "»", "”" too), never a path's "/". The closing
 * quotes are each language's: "“", "‘", "«" and "‹" close a quote in German, Czech or Danish ("„…“", "»…«"), "›" a
 * Swiss or French one ("‹…›"). The full-width full stop too: it is no `LINK_STOP_CHARS` one, as a host can be
 * written with it ("a．example" opens a.example).
 */
export const LINK_TRAILING = /[.,;:!?'"*_>…»’”“‘«‹›．]/;

/** Closing quotes a sentence puts after a link, and the opener that makes one the link's own. */
const QUOTE_OPENERS: Record<string, string> = { "”": "“", "»": "«", "›": "‹" };

/**
 * A link up to the first closing quote it did not open: in "打开“https://x.example/a”后" or "«https://x.example/a»و"
 * the quote ends the link though a word follows it with no space. A raw "”", "»" or "›" typed in an address is lost,
 * and so is the rest of a payment link after one in its label ("…?label=Joe”s&amount=1" asks no amount): a label
 * carries it percent-encoded.
 */
function quoteEnd(url: string): string {
  const open: Record<string, number> = { "“": 0, "«": 0, "‹": 0 };
  for (let at = 0; at < url.length; at++) {
    const c = url[at];
    if (c in open) open[c]++;
    const opener = QUOTE_OPENERS[c];
    if (opener && open[opener]-- === 0) return url.slice(0, at);
  }
  return url;
}

/**
 * What a chat puts right after a link with no space and no address ends with: an emoji ("https://x.example/a🔥", with
 * its skin tone, presentation selector, joiners and flag tags) and characters that draw as nothing (zero-width ones,
 * the direction marks and isolates a right-to-left sentence puts around a link, the soft hyphen). Read one code point
 * at a time from the end, so an emoji inside an address stays in it.
 */
const LINK_TAIL = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\p{Cf}|\p{Default_Ignorable_Code_Point})$/u;

/** A keycap emoji ("1\ufe0f\u20e3", "#\u20e3"): its digit, `#` or `*` goes with it, and the link is "\u2026/a", not "\u2026/a1". */
const KEYCAP = /[0-9#*]\ufe0f?\u20e3$/;

/** The direction marks and isolates alone: a payment link, which keeps an emoji at its end, still ends before these. */
const DIRECTION_TAIL = /^[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]$/;

/** How many UTF-16 units of `url` before `end` are an emoji's or an invisible character's last code point (0: none). */
export function linkTail(url: string, end: number): number {
  if (url[end - 1] === "\u20e3") return KEYCAP.exec(url.slice(Math.max(0, end - 3), end))?.[0].length ?? 1;
  const units = end > 1 && /[\udc00-\udfff]/.test(url[end - 1]) && /[\ud800-\udbff]/.test(url[end - 2]) ? 2 : 1;
  return end > 0 && LINK_TAIL.test(url.slice(end - units, end)) ? units : 0;
}

function directionTail(url: string, end: number): number {
  return end > 0 && DIRECTION_TAIL.test(url[end - 1]) ? 1 : 0;
}

/** A link up to the first `LINK_STOP`: "https://x.example/a。" opens /a, not /a%E3%80%82. */
export function linkStop(url: string): string {
  const at = url.search(LINK_STOP);
  return at < 0 ? url : url.slice(0, at);
}

/**
 * A link ends where the sentence around it takes over: trailing punctuation ("see https://x.example/a.", in any of
 * the app's languages), an emoji or invisible character (`linkTail`) and a closing bracket or quote the link did not
 * open ("(https://x.example/a)") are left as text, and so is a doubled `~~` or `||` closing the strike or spoiler the
 * link sits in. The message bubble's links, the composer's preview and the receiver's check of it all end a link here,
 * so a card opens the link the bubble does.
 */
export function linkEnd(whole: string): string {
  return trimEnd(whole, true);
}

/**
 * A payment link (`bitcoin:`, `monero:`…) ends as a web link does, but keeps an emoji at its end: its label or message
 * is text written as it is ("…&label=Pizza 🍕"), cut at 140 characters wherever that falls. A direction mark or
 * isolate typed after it is still left out, so "bitcoin:bc1q…\u200f." pays bc1q….
 */
export function uriEnd(whole: string): string {
  return trimEnd(whole, false);
}

function trimEnd(whole: string, tails: boolean): string {
  const url = quoteEnd(linkStop(whole));
  // Brackets counted once, then taken off as they go: linear in the link, however many ")" a peer puts at its end.
  const count: Record<string, number> = { "(": 0, ")": 0, "[": 0, "]": 0, "{": 0, "}": 0 };
  for (const c of url) if (c in count) count[c]++;
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1];
    const opener = LINK_CLOSERS[last];
    const tail = tails ? linkTail(url, end) : directionTail(url, end);
    if (tail) { end -= tail; continue; }
    if (LINK_TRAILING.test(last) || (opener && count[last] > count[opener])) {
      if (opener) count[last]--;
      end--;
    } else if ((last === "~" || last === "|") && url[end - 2] === last) end -= 2;
    else break;
  }
  return url.slice(0, end);
}

/** Characters of a link worth reading: a longer one is no address anyone shares, and is left as text. */
export const LINK_MAX_CHARS = 4 * 1024;

/**
 * An http(s) link's run in a text, as a `RegExp` source: up to a space or a `LINK_STOP_CHARS` character, as the bubble
 * reads it. A link written right after another one's "。" or "،", with no space, is a run of its own. So is one after
 * a closing quote the link did not open ("“https://a.example/x”和“https://b.example/y”"): the run ends there, so a word
 * of links each ended by "”" is read once, not again from each link to its end. A quote pair the link opens stays in
 * it, one level deep: "?q=“a“b”c”d" ends before the last "”d", where `quoteEnd` would keep it. A pair's inside holds
 * no other kind's closer either ("“»”" ends at "»", as `quoteEnd` cuts it), so no run reads past where its link ends.
 */
export const LINK_RUN = String.raw`https?:\/\/(?:“[^\s${LINK_STOP_CHARS}“”»›]*”|«[^\s${LINK_STOP_CHARS}«»”›]*»|‹[^\s${LINK_STOP_CHARS}‹›”»]*›|[^\s${LINK_STOP_CHARS}”»›])+`;

/** The http(s) links of a text, in order, each ending as the bubble ends it. */
export function linksIn(text: string): string[] {
  const links: string[] = [];
  const run = new RegExp(LINK_RUN, "gi");
  for (let match = run.exec(text); match; match = run.exec(text)) {
    if (match[0].length > LINK_MAX_CHARS) continue;
    const url = linkEnd(match[0]);
    if (url.length <= 8) continue;
    links.push(url);
    run.lastIndex = match.index + url.length;
  }
  return links;
}

/**
 * The link as a preview names it: parsed, http(s) only, without tracking parameters (`utm_*`, `fbclid`, …). The
 * other parameters keep their order and spelling. Null for anything that is not an http(s) URL.
 */
export function canonicalUrl(link: string): string | null {
  if (link.length > LINK_PREVIEW_LIMITS.urlChars * 2) return null;
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const kept = url.search.slice(1).split("&").filter(pair => {
    if (!pair) return false;
    const name = pair.split("=")[0];
    let decoded = name;
    try { decoded = decodeURIComponent(name.replace(/\+/g, " ")); } catch { /* the name as written */ }
    return !isTracking(decoded);
  });
  url.search = kept.length ? `?${kept.join("&")}` : "";
  const out = url.href;
  return out.length <= LINK_PREVIEW_LIMITS.urlChars ? out : null;
}

/** Text as a preview carries it: one line, control characters out, cut at `max` characters. */
function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/**
 * A thumbnail's size in pixels, from its JPEG header: a card keeps its box before the picture decodes. Undefined for
 * anything but a JPEG data URL within the limits.
 */
export function previewImageSize(value: unknown): { width: number; height: number } | undefined {
  if (typeof value !== "string" || !value.startsWith(JPEG_PREFIX)) return;
  const data = value.slice(JPEG_PREFIX.length);
  if (data.length > Math.ceil(LINK_PREVIEW_LIMITS.imageBytes / 3) * 4 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  let binary: string;
  try { binary = atob(data); } catch { return; }
  if (binary.length > LINK_PREVIEW_LIMITS.imageBytes) return;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return jpegSize(bytes);
}

/** The thumbnail if it is one Ghostly shows: a JPEG data URL within the limits whose header declares a sane size. */
export function sanitizePreviewImage(value: unknown): string | undefined {
  const size = previewImageSize(value);
  const side = LINK_PREVIEW_LIMITS.imageSide;
  if (!size || size.width < 1 || size.height < 1 || size.width > side || size.height > side) return;
  return value as string;
}

/**
 * A preview as a message may carry it, or undefined. `text` is the message's: the preview must be of one of its
 * links (compared without tracking parameters), so a card can never point somewhere the text does not. Titles and
 * descriptions are cut to their limits; a bad thumbnail is dropped and the rest kept.
 */
export function parseLinkPreview(raw: unknown, text: string): LinkPreview | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const value = raw as Record<string, unknown>;
  if (typeof value.u !== "string") return;
  const u = canonicalUrl(value.u);
  if (!u || !linksIn(text).some(link => canonicalUrl(link) === u)) return;
  const preview: LinkPreview = { u };
  const t = clip(value.t, LINK_PREVIEW_LIMITS.titleChars), d = clip(value.d, LINK_PREVIEW_LIMITS.descriptionChars);
  const s = clip(value.s, LINK_PREVIEW_LIMITS.siteChars), i = sanitizePreviewImage(value.i);
  if (t) preview.t = t;
  if (d) preview.d = d;
  if (s) preview.s = s;
  if (i) preview.i = i;
  // A card with nothing but the link says no more than the link does.
  if (!t && !d && !i) return;
  if (JSON.stringify(preview).length > LINK_PREVIEW_LIMITS.jsonChars) return;
  return preview;
}
