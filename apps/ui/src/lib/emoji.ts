import type { Language } from "./settings";
import { getPrefix } from "./storage";

/**
 * The emoji the composer's panel offers: emoji-mart's data set (the one its picker used), filtered to what this
 * device can draw, searched by name and keywords (in the app's language and in English), with this profile's recent
 * ones and skin tone remembered.
 */

export interface Emoji {
  id: string;
  /** Its English name (emoji-mart's); `emojiName` gives it in the app's language. */
  name: string;
  /** Each skin tone's character; one entry for an emoji without tones. */
  skins: string[];
  /** Name, id, keywords and emoticons, in English and in search's form (`fold`). */
  search: string;
}

/**
 * Words as search compares them: compatibility forms joined (full-width letters, half-width kana, Arabic presentation
 * forms), Latin accents and Arabic vowel marks dropped (so "coracao" finds "coração" and "أ" is "ا"), lower case,
 * katakana as hiragana: an input method shows "ねこ" until it is converted, and CLDR writes "ネコ" (but "いいね").
 * The kana's voicing marks stay: "ハ" and "バ" are different words. Arabic-Indic digits are ASCII ones ("١٠٠" is
 * "100", as CLDR writes it), and the letters many type for one another are one: "ة" is "ه", "ى" is "ي".
 */
const fold = (text: string) =>
  text.normalize("NFKD").replace(/[\u0300-\u036f\u064b-\u065f\u0670]/g, "").normalize("NFC").toLowerCase().replace(/œ/g, "oe").replace(/æ/g, "ae")
    .replace(/[ァ-ヶ]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) - 0x60))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660)).replace(/ة/g, "ه").replace(/ى/g, "ي");

export interface EmojiCategory {
  id: string;
  emojis: Emoji[];
}

interface Data {
  categories: { id: string; emojis: string[] }[];
  emojis: Record<string, { id: string; name: string; keywords?: string[]; emoticons?: string[]; skins: { native: string }[]; version: number }>;
}

let data: Data | null = null;
let loading: Promise<void> | null = null;
let failures = 0;

/**
 * Loads the data set (about 420 KiB), the first time an emoji panel shows: the first screen does without it. Loaded
 * once; a load that failed is tried again the next time.
 */
export function loadEmoji(): Promise<void> {
  return (loading ??= import("@emoji-mart/data").then((module) => { data = module.default as unknown as Data; },
    (cause: unknown) => { loading = null; failures++; throw cause; }));
}

/**
 * Whether the data set failed to load more than once: Chromium keeps a failed import for as long as the page lives,
 * so there only a reload brings it.
 */
export const emojiFailedAgain = (): boolean => failures > 1;

/** Whether the data set is here (`loadEmoji`): until then there is no emoji to offer, find or name. */
export const emojiLoaded = (): boolean => data !== null;

/**
 * Each language's names and keywords of the emoji but English's, emojiNames/<language>.json: Unicode CLDR's, the words
 * phones' emoji keyboards search by, `{ "<emoji>": [name, ...keywords] }` (written by tools/scripts/emoji-names.mjs).
 * Each is a chunk of its own, 30-50 KB gzip, loaded with the panel for the app's language only.
 */
const nameFiles = import.meta.glob<Record<string, string[]>>("./emojiNames/*.json", { import: "default" });
const names: Partial<Record<Language, Record<string, string[]>>> = {};
const loadingNames: Partial<Record<Language, Promise<void>>> = {};

/**
 * Loads `language`'s emoji names, once. While they come, or where they could not be fetched (asked for again next
 * time), the emoji are named and found in English.
 */
export function loadEmojiNames(language: Language): Promise<void> {
  const load = nameFiles[`./emojiNames/${language}.json`];
  if (!load || names[language]) return Promise.resolve();
  return (loadingNames[language] ??= load().then((file) => { names[language] = file; },
    (cause: unknown) => { console.warn(`The emoji names in ${language} did not load:`, cause); })
    .finally(() => { delete loadingNames[language]; }));
}

/** Whether `language`'s emoji names are here (`loadEmojiNames`); English's always are. */
export const emojiNamesLoaded = (language: Language): boolean => !nameFiles[`./emojiNames/${language}.json`] || !!names[language];

interface Words { name: string; label: string; search: string }
const wordsByLanguage = new Map<Language, Map<string, Words | null>>();

/** An emoji's name and keywords in `language` once they are loaded, in search's form too; none for English's. */
function wordsOf(emoji: Emoji, language: Language): Words | undefined {
  const file = names[language];
  if (!file) return undefined;
  let known = wordsByLanguage.get(language);
  if (!known) wordsByLanguage.set(language, known = new Map());
  let words = known.get(emoji.id);
  if (words === undefined) {
    const entry = file[emoji.skins[0]!];
    words = entry?.[0] ? { name: entry[0], label: fold(entry[0]), search: fold(entry.join(",")) } : null;
    known.set(emoji.id, words);
  }
  return words ?? undefined;
}

/** An emoji's name in `language` (CLDR's, its first letter capitalised as emoji-mart's are), or in English where it has none. */
export function emojiName(emoji: Emoji, language: Language): string {
  const name = wordsOf(emoji, language)?.name;
  return name ? name.charAt(0).toLocaleUpperCase(language) + name.slice(1) : emoji.name;
}

/** The newest emoji of each Unicode emoji version: a device that draws it draws the rest of that version. */
const VERSIONS: [number, string][] = [
  [15, "🫨"], [14, "🫠"], [13.1, "😶‍🌫️"], [13, "🥸"], [12.1, "🧑‍🦰"], [12, "🥱"], [11, "🥰"], [5, "🤩"], [4, "👱‍♀️"], [3, "🤣"], [2, "👋🏻"], [1, "🙃"],
];

let drawable: ((emoji: string) => boolean) | null | undefined;

/** Whether this device draws `emoji` as one coloured glyph (the check emoji-mart makes, from is-emoji-supported). */
function draws(emoji: string): boolean | undefined {
  if (drawable === undefined) {
    let ctx: CanvasRenderingContext2D | null = null;
    try { ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true }); } catch { /* no canvas */ }
    drawable = ctx && typeof ctx.getImageData === "function" ? (text) => {
      const w = 20, h = 25;
      ctx.canvas.width = w * 2; ctx.canvas.height = h;
      ctx.font = `${Math.floor(h / 2)}px Arial, Sans-Serif`; ctx.textBaseline = "top";
      ctx.clearRect(0, 0, w * 2, h);
      ctx.fillStyle = "#FF0000"; ctx.fillText(text, 0, 22);
      ctx.fillStyle = "#0000FF"; ctx.fillText(text, w, 22);
      const a = ctx.getImageData(0, 0, w, h).data;
      let i = 0;
      for (; i < a.length && !a[i + 3]; i += 4);
      if (i >= a.length) return false;
      // A colour emoji keeps its colours whatever the fill; a glyph drawn in the fill colour is not one.
      const b = ctx.getImageData(w + (i / 4) % w, Math.floor(i / 4 / w), 1, 1).data;
      if (a[i] !== b[0] || a[i + 2] !== b[2]) return false;
      // An unsupported sequence falls apart into several characters.
      return ctx.measureText(text).width < w;
    } : null;
  }
  return drawable ? drawable(emoji) : undefined;
}

let catalog: EmojiCategory[] | null = null;

/** Every category with the emoji this device can draw (all of them where it cannot be checked, as in tests); none before `loadEmoji`. */
export function emojiCategories(): EmojiCategory[] {
  if (catalog) return catalog;
  const set = data;
  if (!set) return [];
  const latest = VERSIONS.find(([, emoji]) => draws(emoji) !== false)?.[0] ?? Infinity;
  const flags = draws("🇨🇦") !== false;
  catalog = set.categories.map(({ id, emojis }) => ({
    id,
    emojis: emojis.flatMap((key) => {
      const e = set.emojis[key];
      if (!e || e.version > latest) return [];
      // Windows draws country flags as two letters: keep only the flags that are pictures there.
      if (id === "flags" && !flags && /[\u{1F1E6}-\u{1F1FF}]/u.test(e.skins[0].native)) return [];
      return [{ id: e.id, name: e.name, skins: e.skins.map((s) => s.native),
        search: fold([e.id.replace(/[-_]/g, " "), e.name, ...(e.keywords ?? []), ...(e.emoticons ?? [])].join(",")) }];
    }),
  })).filter((c) => c.emojis.length);
  return catalog;
}

/** The emoji as drawn in the chosen tone, when it has tones. */
export const withSkin = (emoji: Emoji, skin: number) => emoji.skins[skin] ?? emoji.skins[0];

/** Whether `char` is part of a word (a letter, digit or mark of any script) rather than a space, comma or the like. */
const inWord = (char: string | undefined) => {
  if (char === undefined) return false;
  // Most of what search reads is folded ASCII: told apart without the Unicode classes, each letter typed.
  const code = char.charCodeAt(0);
  if (code < 0x80) return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a);
  return WORD_CHAR.test(char);
};
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

interface Match { tier: number; score: number }

/**
 * How well every word typed matches `text` (one language's words of an emoji, comma separated): `score` adds up where
 * each first appears, and `tier` is 2 when each is a whole word of it, 3 when each at least starts a word, 4 when one
 * is only inside another word (Japanese and Chinese put no spaces between words: there a keyword of its own is whole).
 */
function matchOf(text: string, words: string[]): Match | null {
  let tier = 2;
  let score = 0;
  for (const word of words) {
    const first = text.indexOf(word);
    if (first < 0) return null;
    score += first;
    let best = 4;
    for (let at = first; at >= 0 && best > 2; at = text.indexOf(word, at + 1)) {
      if (!inWord(text[at - 1])) best = Math.min(best, inWord(text[at + word.length]) ? 3 : 2);
    }
    tier = Math.max(tier, best);
  }
  return { tier, score };
}

/** What may follow an English word in a name and still be that word: "flags", "sleepy", "partying". */
const inflected = /^(?:s|es|y|ies|ing|ed|er|ers)?(?![\p{L}\p{N}\p{M}])/u;

/**
 * 0 when the emoji's name (`label`) is the words typed, 1 when it starts with them as whole words (or, with
 * `english`, as an English inflection of them), else `tier`.
 */
const nameTier = (label: string, typed: string, tier: number, english = false) =>
  label === typed ? 0 : label.startsWith(typed) && (english ? inflected.test(label.slice(typed.length)) : !inWord(label[typed.length]))
    ? Math.min(tier, 1) : tier;

/**
 * An English match's tier (`nameTier`) by its name or its id ("partying face", "sleepy", "flags"), the better, where
 * one starting with an inflection of the words typed comes before keywords, as English search put it: so "party"
 * finds 🥳 first and "flag" 🎏 with the countries' flags. Not any word that starts with them: "carrot" and "large"
 * must not come before a whole word of the app's language ("car", a coach in French, or "lar", home in Portuguese).
 */
const englishTier = (emoji: Emoji, typed: string, tier: number) => {
  const [name, id] = englishLabels(emoji);
  return Math.min(nameTier(name, typed, tier, true), nameTier(id, typed, tier, true));
};

const labelsById = new Map<string, [name: string, id: string]>();

/** An emoji's English name and id in search's form, folded once: a search letter matches most emoji, each key typed. */
function englishLabels(emoji: Emoji): [name: string, id: string] {
  let labels = labelsById.get(emoji.id);
  if (!labels) labelsById.set(emoji.id, labels = [fold(emoji.name), fold(emoji.id.replace(/[-_]/g, " "))]);
  return labels;
}

/**
 * Emoji whose name, keywords or emoticons contain every word typed, in `language` (once its names are loaded,
 * `loadEmojiNames`) or in English, which many type whatever the app's language. Both are ranked alike, by how well
 * the words match (the name being them, then starting with them, then whole words, then words' starts, then inside
 * other words; an English name or id that starts with an inflection of them counts as starting with them, `englishTier`),
 * each emoji by its better language: so "car" still finds 🚗 near the top in Spanish, where every face is "cara …". The app's language wins a tie, and then the earlier the match, the higher. In English, or until the
 * language's names are here, English is ranked so too: "car" finds 🚗 before 🥕 Carrot.
 */
export function searchEmoji(query: string, language: Language = "en", limit = 96): Emoji[] {
  const words = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const typed = words.join(" ");
  const tiered = !!names[language];
  const found: { emoji: Emoji; tier: number; english: number; score: number }[] = [];
  for (const category of emojiCategories()) for (const emoji of category.emojis) {
    const local = tiered ? wordsOf(emoji, language) : undefined;
    const inLanguage = local && matchOf(local.search, words);
    const inEnglish = matchOf(emoji.search, words);
    if (local && inLanguage) inLanguage.tier = nameTier(local.label, typed, inLanguage.tier);
    if (inEnglish) inEnglish.tier = englishTier(emoji, typed, inEnglish.tier);
    if (inLanguage && (!inEnglish || inLanguage.tier <= inEnglish.tier)) found.push({ emoji, english: 0, ...inLanguage });
    else if (inEnglish) found.push({ emoji, english: 1, ...inEnglish });
  }
  return found.sort((a, b) => a.tier - b.tier || a.english - b.english || a.score - b.score).slice(0, limit).map((f) => f.emoji);
}

let byNative: Map<string, Emoji> | null = null;

/** The emoji a character is, in any tone. */
export function emojiOf(native: string): Emoji | undefined {
  if (!data) return undefined;
  if (!byNative) {
    byNative = new Map();
    for (const category of emojiCategories()) for (const emoji of category.emojis) for (const skin of emoji.skins) byNative.set(skin, emoji);
  }
  return byNative.get(native);
}

/** Three rows of eight, as WhatsApp keeps them. */
export const RECENT_MAX = 24;
const recentKey = () => `${getPrefix()}emoji_recent`;
const skinKey = () => `${getPrefix()}emoji_skin`;

/** This profile's recently used emoji, the latest first. */
export function recentEmoji(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(recentKey()) ?? "[]");
    return Array.isArray(stored) ? stored.filter((e): e is string => typeof e === "string" && !!emojiOf(e)).slice(0, RECENT_MAX) : [];
  } catch { return []; }
}

export function rememberEmoji(native: string): string[] {
  const next = [native, ...recentEmoji().filter((e) => e !== native)].slice(0, RECENT_MAX);
  try { localStorage.setItem(recentKey(), JSON.stringify(next)); } catch { /* recent only until the page reloads */ }
  return next;
}

/** The skin tone this profile chose: 0 is the default yellow, 1-5 the Fitzpatrick tones. */
export function skinTone(): number {
  try {
    const tone = Number(localStorage.getItem(skinKey()));
    return Number.isInteger(tone) && tone >= 0 && tone <= 5 ? tone : 0;
  } catch { return 0; }
}

export function setSkinTone(tone: number) {
  try { localStorage.setItem(skinKey(), String(tone)); } catch { /* this session only */ }
}
