import { englishT, type Translate } from "../locales/translate";
import { languageTag } from "./documentLanguage";

/** Not in this build's TypeScript library, but in every browser the app runs in. */
type ListPart = { type: "element" | "literal"; value: string };
type ListFormatter = { format(list: readonly string[]): string; formatToParts(list: readonly string[]): ListPart[] };
const ListFormat = (Intl as unknown as { ListFormat?: new (locale: string, options: object) => ListFormatter }).ListFormat;
const formats = new Map<string, ListFormatter | null>();
/** `narrow` for a short line of items ("Dark, English"); `long` for people named in a sentence ("Carol, Dave, and Erin"). */
export type ListStyle = "narrow" | "long";

function listFormat(t: Translate, style: ListStyle = "narrow"): ListFormatter | null {
  const tag = languageTag(t.language ?? "en"), key = `${tag} ${style}`;
  if (!formats.has(key)) {
    let format: ListFormatter | null = null;
    try { if (ListFormat) format = new ListFormat(tag, { style, type: "conjunction" }); } catch { /* below */ }
    formats.set(key, format);
  }
  return formats.get(key) ?? null;
}

/**
 * A few short items as one line, the way the app's language lists them: "Dark, English", "深色、中文", "داكن وعربية".
 * The narrow conjunction list of the language (Intl.ListFormat), not a comma every language would read as English.
 */
export function listText(items: readonly string[], t: Translate = englishT): string {
  return listFormat(t)?.format(items) ?? items.join(", ");
}

/**
 * The same line in pieces, for items shown each in its own element (a name in its `<bdi>`): `item` false for what the
 * language puts between them. `style` "long" for names in a sentence.
 */
export function listParts(items: readonly string[], t: Translate = englishT, style: ListStyle = "narrow"): { item: boolean; text: string }[] {
  const format = listFormat(t, style);
  if (!format) return items.flatMap((text, i) => i ? [{ item: false, text: ", " }, { item: true, text }] : [{ item: true, text }]);
  return format.formatToParts(items).map(part => ({ item: part.type === "element", text: part.value }));
}

/**
 * Names (hosts, relays, files) in a sentence, as the language lists them, each isolated (U+2068…U+2069): Latin hosts
 * in an Arabic sentence keep their own order, and the language's 、 or و comes between them, not an English comma.
 */
export function namesText(names: readonly string[], t: Translate = englishT): string {
  return listText(names.map((name) => `⁨${name}⁩`), t);
}
