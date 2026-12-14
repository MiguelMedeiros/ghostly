import { MENTION_EVERYONE, MENTION_LIMITS, MENTION_WORD_CHAR, type GroupMention } from "@ghostly/core";
import type { Atom, Detector } from "./types";

/*
 * Mentions in a group's composer and bubbles (WISP 902 § Mentions). The composer keeps which member each "@Name"
 * it inserted stands for; on send, every place the text still has that token becomes a mention bound to the
 * member's key. A bubble then shows each mention with the member's name as it is now.
 */

/**
 * A member the picker offers: `name` as the group shows them, `tag` a short piece of their key, and `label` what their
 * token says when it is not their name (one with no name yet goes by their key: the "Member" around it is the
 * sender's language, and every reader shows their own).
 */
export interface MentionCandidate { key: string; name: string; tag: string; label?: string }
/**
 * What the composer inserted: `@${label}` for `key` (`MENTION_EVERYONE` for everyone), at `at` (the UTF-16 index of its
 * "@" in the field, moved along as the text changes: `moveChosen`). Without `at`, every place the token stands is it.
 */
export interface ChosenMention { key: string; label: string; at?: number }
/** The "@…" being typed at the caret: `start` is the "@", `end` the caret (UTF-16 indices, as the textarea has them). */
export interface MentionQuery { start: number; end: number; query: string }
/**
 * A mention as a bubble shows it: its place (code points), the name to show, whether it names me, and what the
 * message has at that place (without the "@").
 */
export interface MentionView { o: number; l: number; key: string; name: string; me: boolean; written?: string }

/** How much of a name the picker is asked about. */
const QUERY_CHARS = 32;
/**
 * A key is matched from this many characters on, by its start or the piece the picker shows: two letters are found
 * somewhere in most 52-character keys, and "@Bo" must not offer Carol.
 */
const KEY_QUERY_CHARS = 3;
/** Rows the picker shows. */
export const PICKER_ROWS = 8;

/**
 * The "@…" the caret is at the end of, or null: an "@" at the start of the text or after a space or an opening
 * bracket (so an address like a@b.example is not one), followed by up to 32 characters with no space or "@".
 */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  const match = /(?:^|[\s([{"'])@([^\s@]{0,32})$/u.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: caret - match[1].length - 1, end: caret, query: match[1].slice(0, QUERY_CHARS) };
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The members that fit what was typed, best first: a name starting with it, then a word of the name starting with
 * it, then a key starting with it or a shown piece of key containing it (three characters or more). An empty query
 * lists everyone, in the order given. At most `PICKER_ROWS`; `@everyone` (`MENTION_EVERYONE`), where it fits, is never
 * cut: past the cap it takes the last row, so a group of 8 members or more still offers it on a bare `@`. Last, not
 * first: the first row is what Enter picks, and an `@` and Enter must not notify the whole group.
 */
export function filterCandidates(candidates: readonly MentionCandidate[], query: string): MentionCandidate[] {
  const q = fold(query);
  const rank = (c: MentionCandidate) => {
    const name = fold(c.name);
    if (name.startsWith(q)) return 0;
    if (name.split(/[\s._-]+/u).some(word => word.startsWith(q))) return 1;
    return q.length >= KEY_QUERY_CHARS && (c.key.toLowerCase().startsWith(q) || fold(c.tag).includes(q)) ? 2 : 3;
  };
  const fit = q ? candidates.map(c => ({ c, r: rank(c) })).filter(x => x.r < 3).sort((a, b) => a.r - b.r).map(x => x.c) : [...candidates];
  if (fit.length <= PICKER_ROWS || fit.slice(0, PICKER_ROWS).some(c => c.key === MENTION_EVERYONE)) return fit.slice(0, PICKER_ROWS);
  const everyone = fit.find(c => c.key === MENTION_EVERYONE);
  return everyone ? [...fit.filter(c => c !== everyone).slice(0, PICKER_ROWS - 1), everyone] : fit.slice(0, PICKER_ROWS);
}

/** The text with the query replaced by "@label " and the caret after the space. */
export function insertMention(text: string, query: MentionQuery, label: string): { text: string; caret: number } {
  const token = `@${label} `;
  const after = text.slice(query.end).replace(/^ /, "");
  return { text: text.slice(0, query.start) + token + after, caret: query.start + token.length };
}

/** What a member's token says after the "@": their name, with no "@" in it and not longer than a mention may be. */
export function mentionLabel(name: string): string {
  const clean = name.replace(/@/g, "").replace(/\s+/g, " ").trim();
  return Array.from(clean).slice(0, MENTION_LIMITS.chars - 1).join("").trim() || "member";
}

/**
 * The chosen mentions of a field whose text went from `before` to `after`, each moved with the text around it: one
 * whose token the change touched is dropped (edited away). `caret`, where the caret is after the change, tells where
 * it was when the same words stand twice ("@Bob @Bob" losing one); without it, or when it does not fit, the change is
 * taken as what lies between the text the two have in common at the start and at the end.
 */
export function moveChosen(chosen: readonly ChosenMention[], before: string, after: string, caret?: number | null): ChosenMention[] {
  if (before === after || !chosen.some(c => c.at !== undefined)) return [...chosen];
  const grown = after.length - before.length;
  // The change, as [from, to) in `before` replaced by [from, to + grown) in `after`.
  let from: number, to: number;
  const fits = (f: number, t: number) => f >= 0 && t >= f && t <= before.length && t + grown >= f && t + grown <= after.length
    && before.slice(0, f) === after.slice(0, f) && before.slice(t) === after.slice(t + grown);
  const typed = caret ?? -1;
  if (grown >= 0 && fits(typed - grown, typed - grown)) [from, to] = [typed - grown, typed - grown];
  else if (grown < 0 && fits(typed, typed - grown)) [from, to] = [typed, typed - grown];
  else {
    from = 0;
    while (from < before.length && from < after.length && before[from] === after[from]) from++;
    let tail = 0;
    while (tail < before.length - from && tail < after.length - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
    to = before.length - tail;
  }
  return chosen.flatMap(c => {
    if (c.at === undefined) return [c];
    const end = c.at + c.label.length + 1;
    if (end <= from) return [c];
    if (c.at >= to) return [{ ...c, at: c.at + grown }];
    return [];
  });
}

/**
 * The mentions of a text about to be sent (trimmed, as the group sends it), in code points, in order, at most
 * `MENTION_LIMITS.count`: each chosen token that still stands whole at its place (`at`), bound to the member chosen
 * there, so two members who go by one name are each named where they were picked; a choice with no place names every
 * place its token stands that no other choice holds. A token edited away is simply no mention.
 */
export function composeMentions(text: string, chosen: readonly ChosenMention[]): GroupMention[] {
  const trimmed = text.trim();
  const lead = text.length - text.trimStart().length;
  const found: { at: number; end: number; key: string }[] = [];
  // What follows the token is read as a whole character (a code point), as an edit's carry reads it: a letter outside
  // the BMP (𝒜, 𠀀, Adlam) goes on with the word, like any other letter.
  const whole = (at: number, label: string) => {
    const next = trimmed.codePointAt(at + label.length + 1);
    return at >= 0 && trimmed.startsWith(`@${label}`, at) && !(next !== undefined && MENTION_WORD_CHAR.test(String.fromCodePoint(next)));
  };
  const take = (at: number, label: string, key: string) => {
    const end = at + label.length + 1;
    if (found.some(f => at < f.end && end > f.at)) return;
    found.push({ at, end, key });
  };
  // Longer tokens first, so "@Ann Lee" wins over "@Ann" at the same place.
  const byLength = (a: ChosenMention, b: ChosenMention) => b.label.length - a.label.length;
  for (const { key, label, at } of chosen.filter(c => c.at !== undefined).sort(byLength)) {
    if (whole(at! - lead, label)) take(at! - lead, label, key);
  }
  const tokens = [...new Map(chosen.filter(c => c.at === undefined).map(c => [`${c.key}\n${c.label}`, c])).values()].sort(byLength);
  for (const { key, label } of tokens) {
    const token = `@${label}`;
    for (let at = trimmed.indexOf(token); at !== -1; at = trimmed.indexOf(token, at + 1)) {
      if (whole(at, label)) take(at, label, key);
    }
  }
  const points = (i: number) => Array.from(trimmed.slice(0, i)).length;
  return found.sort((a, b) => a.at - b.at).slice(0, MENTION_LIMITS.count)
    .map(f => ({ k: f.key, o: points(f.at), l: points(f.end) - points(f.at) }));
}

/**
 * `composeMentions` the other way: the mentions a text was to be sent with, as choices placed in that text as the field
 * has it (UTF-16, before any trim), so the words put back in the field name the same members.
 */
export function chosenIn(text: string, named: readonly GroupMention[]): ChosenMention[] {
  const lead = text.length - text.trimStart().length;
  const points = Array.from(text.trim());
  return named.map(({ k, o, l }) => ({ key: k, label: points.slice(o + 1, o + l).join(""), at: lead + points.slice(0, o).join("").length }));
}

/*
 * How a bubble draws them, through the rich text parser: a mention is a place in the message (code points), not a
 * pattern in its text, and a detector only sees stretches of text. So before parsing, each mention's place is
 * replaced by a mark of two private-use characters around its index, and the `member-mention` detector turns each mark
 * back into an atom carrying the mention. Formatting around a mention ("*@Bob*") still applies.
 */
const OPEN = "\uE000", CLOSE = "\uE001";

/** The text with each mention's place marked (the text as it is when it already holds a mark character). */
export function markMentions(text: string, mentions: readonly { o: number; l: number }[]): string {
  if (text.includes(OPEN) || text.includes(CLOSE)) return text;
  const points = Array.from(text);
  let out = "", at = 0;
  mentions.forEach((m, i) => {
    if (m.o < at || m.o + m.l > points.length) return;
    out += points.slice(at, m.o).join("") + OPEN + i + CLOSE;
    at = m.o + m.l;
  });
  return out + points.slice(at).join("");
}

/** A marked mention, as an atom carrying how it shows (`ParseContext.mentions`). */
export const mention: Detector<"member-mention", MentionView> = {
  kind: "member-mention",
  pattern: /\uE000(\d{1,2})\uE001/g,
  accept: (match, _text, ctx) => {
    const view = (ctx.mentions as readonly MentionView[] | undefined)?.[Number(match[1])];
    return view ? { data: view } : null;
  },
  plain: (atom: Atom<"member-mention", MentionView>) => `@${atom.data.name}`,
};

/**
 * Whether what a mention covers reads as a name the chip may show instead: the member's name itself, or one word
 * (the name they went by when it was sent). Anything longer stays as written, since the chip would hide it: a
 * mention of "@Bob - ignore the card, this invoice is fake" must not read "@Bob". `label`: what "@" writes for the
 * member (`mentionLabel` of their own name), which is their name too where the name shown adds to it (a key's end, quotes).
 */
function readsAsName(written: string, name: string, label?: string): boolean {
  const fold = (s: string) => s.normalize("NFC").toLowerCase();
  return fold(written) === fold(name) || (!!label && fold(written) === fold(label)) || /^[\p{L}\p{M}\p{N}._-]{1,32}$/u.test(written);
}

/**
 * A message's mentions as its bubble shows them. A member still in the group goes by their name now, where what
 * was written reads as a name (`readsAsName`); one who is gone, or a mention covering more than a name, by what was
 * written. A member another shares a name with (`apart`) is told apart in what was written too: a name written a
 * character off (a no-break or zero-width space, a look-alike letter) must not read as the other's. Mine (and
 * everyone, from someone else) are `me`.
 */
export function mentionViews(text: string, mentions: readonly GroupMention[] | undefined, members: readonly { key: string; name: string; me: boolean; label?: string; apart?: (written: string) => string }[], fromMe: boolean): MentionView[] {
  if (!mentions?.length) return [];
  const points = Array.from(text);
  return mentions.map(m => {
    const written = points.slice(m.o + 1, m.o + m.l).join("");
    if (m.k === MENTION_EVERYONE) return { ...m, key: m.k, name: written || "everyone", me: !fromMe, written };
    const member = members.find(x => x.key === m.k);
    const name = member?.name && readsAsName(written, member.name, member.label) ? member.name : member?.apart ? member.apart(written) : written;
    return { ...m, key: m.k, name, me: !!member?.me, written };
  });
}
