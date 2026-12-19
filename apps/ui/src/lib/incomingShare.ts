import { useSyncExternalStore } from "react";
import { LINK_STOP_CHARS } from "@ghostly/core";
import { DETECTORS } from "./parse/detectors";
import { tokenizeInline } from "./parse/inline";
import { prettyJson } from "./parse/json";
import { link, linkEnd } from "./parse/links";
import { mdLink } from "./parse/mdlink";
import type { Segment } from "./parse/types";

/*
 * Something another app shared into Ghostly (the installed web app is a share target): text, a link, images,
 * files. It is held here, in memory only, from the moment the page receives it until a chat is picked (a profile
 * switch hands it to the next page, `carryIncomingShare`); then it waits for that chat's composer, which puts the
 * text in the draft and the files on the attachment sheet (the same sheet a paste or a drop opens, #349). Nothing is
 * sent until the person sends it there.
 */

/**
 * Most files one share brings, on the web (sw/policy.ts `MAX_SHARED_FILES`) and on Android (GhostlyHostPlugin.kt
 * `MAX_SHARED_FILES`): keep the three alike.
 */
export const MAX_SHARE_FILES = 32;

/** A file of a share as the picker shows it: a browser's File, or one not read into the page yet. */
export type SharedFile = Pick<File, "name" | "size" | "type">;

export interface IncomingShare {
  title: string;
  text: string;
  url: string;
  files: SharedFile[];
  /** The names of files left out as too large to bring into the page (`""`: name not known); the picker says so. */
  leftOut?: string[];
  /** The names of files Android could not read (a revoked permission, a broken stream); the picker says so. */
  unread?: string[];
  /** The names of files Android had no room to copy (the device is full); the picker says so. */
  noRoom?: string[];
  /** The names of files left out past the most one share brings (`MAX_SHARE_FILES`); the picker says so on a line of its own. */
  pastLimit?: string[];
  /**
   * How many shares came while this one waited and could not be kept, past the most that can wait
   * (`MAX_WAITING_SHARES`, here or in the web app's worker); the picker says so with this one.
   */
  dropped?: number;
  /**
   * Reads `files` into the page where they are only names and sizes (the Android app's share: its bytes are read
   * when a chat's composer takes it, not before the picker shows). Without it, `files` are the Files.
   */
  read?: () => Promise<File[]>;
  /**
   * Keeps the share for the page that loads next (a profile switch restarts the app), which shows it in its picker
   * again. False where it could not be kept. Without it, the share goes with this page. Called with the share as it
   * is now: the names a later notice joined to it (`receiveShare`) and its `dropped` (those not kept counted since it
   * came), which the next page says with it, and `to`: the profile that page is of (a switch's), else this page's own.
   */
  carry?: (now: IncomingShare, to?: string) => boolean;
  /**
   * Told when the share is sent to a chat: it no longer waits in the picker, so a later share does not take its place
   * (the Android app's copies stay until that chat's composer reads them, or the page goes).
   */
  sent?: () => void;
  /**
   * Told when the share is put aside in the picker (Cancel): nothing of it is taken, so the Android app's copies go
   * now, not at the app's next start.
   */
  putAside?: () => void;
}

/** A share's files as Files, read now where they were not yet. */
export function shareFiles(share: IncomingShare): Promise<File[]> {
  return share.read ? share.read() : Promise.resolve(share.files.filter((file): file is File => file instanceof File));
}

/**
 * Most shares the picker holds at once, the one shown and those behind it (the web app's worker holds as many,
 * sw/messages.ts `MAX_HELD_SHARES`: keep the two alike).
 */
export const MAX_WAITING_SHARES = 3;

let pending: IncomingShare | null = null;
/** Shares that came while `pending` waited (`receiveShare` with `behind`), oldest first: each is shown once the one before it goes. */
let behind: IncomingShare[] = [];
/** Shares sent to a chat whose composer has not taken them yet, oldest first (one chat may be picked for several). */
const forChat = new Map<string, IncomingShare[]>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

/** Whether a share has anything in it for a chat. */
export function isEmptyShare(share: IncomingShare): boolean {
  return !share.files.length && !share.text.trim() && !share.url.trim() && !share.title.trim();
}

/**
 * A share arrived: it waits for a chat to be picked. An empty one is dropped, and never clears one that waits; one
 * that only names files left out (too large, not read, no room for them, or past the most one share brings) is said
 * all the same, with the share that waits when there is one. A share with something replaces the one that waits, but
 * still names what a waiting notice named (Android may hand an older share still copying over after a newer notice).
 *
 * `queue` (the web app, whose share target any website can post to): a share never replaces or changes the one that
 * waits; it waits behind it, and is shown once that one is sent to a chat or put aside. Past `MAX_WAITING_SHARES` the
 * newest is dropped, never without a word: the share shown counts it (`dropped`), as it counts those the worker could
 * not keep before this one reached the page (this one's `dropped`).
 */
export function receiveShare(share: IncomingShare, { queue = false } = {}): void {
  if (queue) {
    const { dropped: before = 0, ...rest } = share;
    const said = !isEmptyShare(rest) || !!(rest.leftOut?.length || rest.unread?.length || rest.noRoom?.length || rest.pastLimit?.length);
    if (!said && !before) return;
    if (!pending) pending = share;
    else {
      let dropped = before;
      if (said) {
        if (behind.length + 1 < MAX_WAITING_SHARES) behind.push(rest);
        else dropped += 1;
      }
      if (dropped) pending = { ...pending, dropped: (pending.dropped ?? 0) + dropped };
    }
    emit();
    return;
  }
  if (isEmptyShare(share)) {
    if (!share.leftOut?.length && !share.unread?.length && !share.noRoom?.length && !share.pastLimit?.length) return;
    pending = pending ? withNames(pending, share) : share;
  } else pending = pending && isEmptyShare(pending) ? withNames(share, pending, true) : share;
  emit();
}

/** `share` naming `names`' files left out too: after its own, or before them (`first`). */
function withNames(share: IncomingShare, names: IncomingShare, first = false): IncomingShare {
  const join = (own: string[] = [], more: string[] = []) => first ? [...more, ...own] : [...own, ...more];
  return {
    ...share,
    leftOut: join(share.leftOut, names.leftOut),
    unread: join(share.unread, names.unread),
    noRoom: join(share.noRoom, names.noRoom),
    pastLimit: join(share.pastLimit, names.pastLimit),
  };
}

export function incomingShare(): IncomingShare | null {
  return pending;
}

/** The share was put aside (Cancel): it is gone, its copies with it, and the next one behind it, if any, is shown. */
export function dropIncomingShare(): void {
  try { pending?.putAside?.(); } catch { /* the share goes all the same */ }
  pending = behind.shift() ?? null;
  emit();
}

/**
 * The page is about to go (a profile switch restarts it; on the web, a share into the same window replaces it): the
 * shares that wait for a chat to be picked are kept for the next page, in their order, after those sent to a chat
 * whose composer has not taken them yet (the next page shows them in its picker again). Those kept are the next
 * page's, no longer this one's, so a second call keeps nothing twice. Whether the next page has one to show. Nothing
 * is redrawn: the page is going. `to`: the profile the next page is of (a profile switch's): only a page of it gets them.
 */
export function carryIncomingShare(to?: string): boolean {
  const carry = (share: IncomingShare | null) => { try { return share?.carry?.(share, to) ?? false; } catch { return false; } };
  let sent = false;
  for (const [chat, shares] of forChat) {
    const left = shares.filter((share) => !carry(share));
    sent ||= left.length < shares.length;
    if (left.length) forChat.set(chat, left);
    else forChat.delete(chat);
  }
  const kept = carry(pending);
  behind = behind.filter((share) => !carry(share));
  if (kept) pending = behind.shift() ?? null;
  return kept || sent;
}

/**
 * The chat picked: the share waits for its composer, and the next one waiting, if any, is shown. `chat` is the
 * composer's draft id (a session id, `group:<id>`). The same share picked again for a chat where it still waits (an
 * edit open there, which the composer says) is not kept twice: shared again as it looked lost, it would go in twice.
 */
export function sendShareTo(chat: string): void {
  if (!pending) return;
  const waiting = forChat.get(chat) ?? [];
  const share = pending;
  if (!waiting.some((kept) => sameShare(kept, share))) {
    forChat.set(chat, [...waiting, share]);
    share.sent?.();
  }
  pending = behind.shift() ?? null;
  emit();
}

/** Whether two shares bring the same: the same text and the same files (by name, size and type), in their order. */
function sameShare(a: IncomingShare, b: IncomingShare): boolean {
  return shareText(a) === shareText(b) && a.files.length === b.files.length
    && a.files.every((file, i) => file.name === b.files[i]!.name && file.size === b.files[i]!.size && file.type === b.files[i]!.type);
}

/** The shares sent to one chat as one: their texts one under the other, and all their files, in their order. */
function joinShares(shares: IncomingShare[]): IncomingShare {
  if (shares.length === 1) return shares[0]!;
  return {
    title: "",
    text: shares.map(shareText).filter(Boolean).join("\n"),
    url: "",
    files: shares.flatMap((share) => share.files),
    ...(shares.some((share) => share.read) && { read: async () => (await Promise.all(shares.map(shareFiles))).flat() }),
  };
}

/** The share waiting for this chat's composer, left in place. */
export function peekShareFor(chat: string): IncomingShare | null {
  const shares = forChat.get(chat);
  return shares ? joinShares(shares) : null;
}

/** The share waiting for this chat's composer, taken: it is handed over once. */
export function takeShareFor(chat: string): IncomingShare | null {
  const share = peekShareFor(chat);
  forChat.delete(chat);
  return share;
}

/**
 * A share a composer took but could not keep (its files read only once an edit had begun there): it waits for that
 * chat's composer again, ahead of any sent there since. The composer says it waits by the edit, and looks again once
 * it can take files (the edit ended); a share made meanwhile is still shown in the picker as usual.
 */
export function keepShareFor(chat: string, share: IncomingShare): void {
  forChat.set(chat, [share, ...forChat.get(chat) ?? []]);
}

/** How many places `carriesLink` reads, and how far past the link: a sentence's punctuation and closing brackets. */
const MAX_LINK_LOOKS = 64;
const MAX_LINK_TAIL = 64;
/** What may stand right before and right after a link of its own in a shared text. */
const LINK_BEFORE = new RegExp(`[\\s\\p{Ps}\\p{Pi}\\p{Pf}"'${LINK_STOP_CHARS}]`, "u");
const LINK_AFTER = new RegExp(`[\\s${LINK_STOP_CHARS}]`);
/**
 * A bold, italic, strike or spoiler marker ("*https://a.example/p*", lib/parse/inline.ts) or "<": the bubble draws the
 * link after them as one of its own only where the run of them opens after `LINK_BEFORE` or the text's start.
 */
const LINK_MARKS = /[*_~|<]/;
/** Where a bubble's link run ends (lib/parse/links.ts), and how far back a link that runs on to `at` is looked for. */
const LINK_RUN_END = new RegExp(`[\\s${LINK_STOP_CHARS}]`);
const LINK_LEAD = /https?:\/\//iy;
const MAX_LINK_RUN = 4096;
/** What may follow an opening code fence as a language name (lib/parse/blocks.ts), and how far fence scanning reads. */
const FENCE_LANG = /^[A-Za-z][\w+#.-]{0,19}$/;
const MAX_FENCE_SCAN = 65_536;

/**
 * Where the prose `at` sits in starts: the end of the fenced code block (` ``` `, lib/parse/blocks.ts) before it, or
 * the text's start; `null` where `at` sits inside one, where the bubble draws no links. Read once per share when
 * needed, up to `MAX_FENCE_SCAN` (four times a message's cap): past a fence beyond that, the url goes in once more.
 */
function fencedCodeAt(text: string): (at: number) => number | null {
  let firstFence: number | undefined;
  let ranges: [number, number][] | undefined;
  return (at: number): number | null => {
    firstFence ??= text.indexOf("```");
    if (firstFence < 0 || firstFence > at) return 0;
    if (at >= MAX_FENCE_SCAN) return null;
    if (!ranges) {
      ranges = [];
      const fence = /(^|\n)```/g;
      let cursor = 0;
      for (let found = fence.exec(text); found; found = fence.exec(text)) {
        const open = found.index + found[1]!.length;
        if (open >= MAX_FENCE_SCAN) break;
        if (open < cursor) continue;
        const lineEnd = text.indexOf("\n", open);
        if (lineEnd < 0) break;
        const info = text.slice(open + 3, lineEnd).trim();
        const start = FENCE_LANG.test(info) || !info ? lineEnd + 1 : open + 3;
        const close = text.indexOf("```", start);
        if (close < 0) break;
        if (close < lineEnd) { fence.lastIndex = lineEnd; continue; }
        let code = text.slice(start, close);
        if (code.endsWith("\n")) code = code.slice(0, -1);
        if (!code.trim()) { fence.lastIndex = close; continue; }
        ranges.push([open, close + 3]);
        fence.lastIndex = close + 3;
        cursor = close + 3;
        if (text[cursor] === "\n") cursor += 1;
      }
    }
    let prose = 0;
    for (const [from, to] of ranges) {
      if (at >= from && at < to) return null;
      if (to <= at) prose = to;
    }
    return prose;
  };
}

/**
 * Whether what stands right before `at` lets the link there be one of its own (at most 4 markers looked past), and
 * nothing earlier on `at`'s line swallows it: an earlier link in the same run ("https://r.example/»https://a.example/p"),
 * a code span ("Run `curl https://a.example/p`") or another markdown link's label ("[See https://a.example/p](…)").
 * Where any of those starts on `at`'s line, the bubble's parser says whether `at` stays plain text (`apartFromLink`).
 */
function opensLink(text: string, at: number, own: string, address: (link: string) => string): boolean {
  let before = at - 1;
  while (before >= 0 && at - before <= 4 && LINK_MARKS.test(text[before]!)) before -= 1;
  if (before >= 0 && !LINK_BEFORE.test(text[before]!)) return false;
  let inRun = true;
  for (let start = before; start >= 0; start -= 1) {
    const ch = text[start]!;
    if (ch === "\n") return true;
    if (at - start > MAX_LINK_RUN) {
      if (inRun || start >= MAX_FENCE_SCAN) return false;
      const backtick = text.lastIndexOf("`", start);
      return backtick < 0 || backtick < text.lastIndexOf("\n", start);
    }
    if (ch === "`" || ch === "[") return apartFromLink(text, at, own, address);
    if (inRun) {
      if (LINK_RUN_END.test(ch)) inRun = false;
      else {
        LINK_LEAD.lastIndex = start;
        if (LINK_LEAD.test(text)) return apartFromLink(text, at, own, address);
      }
    }
  }
  return true;
}

/** Marks `at` while the parser reads its line: a character no link, code span or markdown link stops at. */
const LINK_AT = "";

/**
 * Whether the bubble's parser leaves `at` as a link to `own`, not inside an earlier link, code span or another
 * markdown link's label: a markdown link ("[docs](https://r.example/)(https://a.example/p)") or a code span
 * ("`https://r.example/`(…)") ends the link before it, while "[See https://a.example/p](https://r.example/)" links to
 * r.example. Only links and markdown links are looked for, over `at`'s line; a line running past `MAX_LINK_RUN` either
 * side of it, or a text holding `LINK_AT`, is taken as a link running on, so the url goes in once more.
 */
function apartFromLink(text: string, at: number, own: string, address: (link: string) => string): boolean {
  const head = text.slice(Math.max(0, at - MAX_LINK_RUN), at);
  const tail = text.slice(at, at + MAX_LINK_RUN);
  const headStart = head.lastIndexOf("\n");
  const tailEnd = tail.indexOf("\n");
  if ((headStart < 0 && at > MAX_LINK_RUN) || (tailEnd < 0 && at + MAX_LINK_RUN < text.length)) return false;
  if (head.includes(LINK_AT) || tail.includes(LINK_AT)) return false;
  const lineHead = head.slice(headStart + 1);
  const lineTail = tailEnd < 0 ? tail : tail.slice(0, tailEnd);
  // When `at` opens a markdown link's `(url)`, mark its `[label]` instead so `mdLink` still matches `[…](https://…)`.
  const bracket = lineHead.endsWith("](") ? lineHead.lastIndexOf("[", lineHead.length - 3) : -1;
  const label = bracket >= 0 ? lineHead.slice(bracket + 1, -2) : "";
  const inTarget = bracket >= 0 && label.length < 200 && !label.includes("]") && label.trim().length > 0;
  const line = inTarget ? `${lineHead.slice(0, -2)}${LINK_AT}](${lineTail}` : `${lineHead}${LINK_AT}${lineTail}`;
  const holder = (segments: Segment[]): Segment | undefined => {
    for (const segment of segments) {
      const found = segment.type === "span" ? holder(segment.children) : segment.text.includes(LINK_AT) ? segment : undefined;
      if (found) return found;
    }
    return undefined;
  };
  const found = holder(tokenizeInline(line, [mdLink, link]));
  if (inTarget && found?.type === "atom" && found.kind === "md-link") {
    return address((found.data as { url: string }).url) === own;
  }
  return found?.type === "text";
}

/** What ends a word, where a line too long to read whole is cut (`drawnAt`). */
const WORD_END = /\s/;

/**
 * Whether the bubble draws a link to `own` (as `address` reads it), or a markdown link to `whole` (its target is the
 * url as written, with the last character a bare link leaves off), on the line around `at`: the bubble's own inline
 * parser (`tokenizeInline` with its detectors) reads that line, so a link it draws after a direction mark, a colon or
 * any other character counts, while one inside a code span, another address, another markdown link's label or a long
 * word it draws as a block does not. The line is read from `prose` on where a fenced code block closes on it; fenced
 * code and JSON are left to the caller. A line is read whole up to `MAX_LINK_RUN` before `at` and `reach` after it;
 * a longer one is cut at a space, and only where nothing before the cut (or, cut after `at`, nothing in what is read)
 * opens a code span or a markdown link that could run across it. Otherwise the url goes in once more. `read` keeps
 * what each stretch read, so a line is parsed once.
 */
function drawnAt(text: string, at: number, prose: number, reach: number, own: string, whole: string, address: (link: string) => string, read: Map<string, boolean>): boolean {
  const opens = (from: number, to: number) => text.slice(from, to).search(/[`[]/) >= 0;
  const headFrom = Math.max(0, prose, at - MAX_LINK_RUN - 1);
  const headBreak = text.slice(headFrom, at).lastIndexOf("\n");
  let from = headBreak >= 0 ? headFrom + headBreak + 1 : headFrom;
  if (headBreak < 0 && headFrom > prose) {
    if (at >= MAX_FENCE_SCAN) return false;
    let cut = at - MAX_LINK_RUN;
    while (cut < at && !WORD_END.test(text[cut]!)) cut += 1;
    if (cut >= at || opens(Math.max(prose, text.lastIndexOf("\n", cut) + 1), cut)) return false;
    from = cut + 1;
  }
  const tailBreak = text.slice(at, at + reach + 1).indexOf("\n");
  let to = tailBreak >= 0 ? at + tailBreak : Math.min(text.length, at + reach + 1);
  if (tailBreak < 0 && to < text.length) {
    let cut = at + reach;
    while (cut > at && !WORD_END.test(text[cut]!)) cut -= 1;
    if (cut <= at || opens(from, cut)) return false;
    to = cut;
  }
  const key = `${from}:${to}`;
  let drawn = read.get(key);
  if (drawn === undefined) {
    const target = (segment: Extract<Segment, { type: "atom" }>) => address((segment.data as { url: string }).url);
    const walk = (segments: Segment[]): boolean => segments.some((segment) => segment.type === "span" ? walk(segment.children)
      : segment.type === "atom" && ((segment.kind === "link" && target(segment) === own)
        || (segment.kind === "md-link" && target(segment) === whole)));
    drawn = walk(tokenizeInline(text.slice(from, to), DETECTORS));
    read.set(key, drawn);
  }
  return drawn;
}

/**
 * Whether `text` carries `url` as a link of its own. A web address: where the bubble draws a link to it from the
 * text (`drawnAt`, the bubble's own parser), whatever stands before it ("رابط: ⁦https://a.example/p⁩", "Link:https://…")
 * and with what a sentence puts after it ("https://a.example/p.", "(https://a.example/p)", "https://a.example/p。見て").
 * A longer address that starts with it ("https://a.example/p2") or holds it ("…?u=https://a.example/p") does not.
 * Anything else: after the text's start, a space, an opening bracket or quote, a chat's marker or the CJK or Arabic
 * punctuation a link stops at, and ending at a space or that punctuation.
 * Any website can post a share, of megabytes: only the first `MAX_LINK_LOOKS` places it turns up are read, each up to
 * `MAX_LINK_TAIL` characters past it (a word longer than that is not taken for it), so the text is never read once per
 * place. Past those, the link goes in once more, which says nothing wrong.
 * A web address is the same one read as a URL: a site's root with or without its "/", the scheme and host in any case
 * ("HTTPS://A.EXAMPLE" carries "https://a.example/"); its path's case is the page's own. Anything else is as typed.
 * The same address spelled another way is found too, among the text's first `MAX_LINK_LOOKS` web links: a page's
 * share puts its link in `url` as the browser writes it ("https://a.example/B%C3%BCcher", "https://xn--bcher-kva.example")
 * and in `text` as typed ("https://a.example/Bücher", "https://bücher.example").
 * A text that is JSON the bubble draws whole as one pretty-printed code block (`prettyJson`, lib/parse/blocks.ts)
 * carries no link at all, whatever it holds.
 */
function carriesLink(text: string, url: string): boolean {
  if (prettyJson(text) !== null) return false;
  const web = webAddress(url) !== null;
  const stem = web ? url.replace(/^(https?:\/\/[^/?#]+)\/$/i, "$1") : url;
  // Looked for as a plain string, never a RegExp of the link: a link has any length, and a RegExp's source does not.
  const within = web ? foldCase(text) : text;
  const sought = web ? foldCase(stem) : stem;
  const address = (link: string) => webAddress(link) ?? link;
  const own = address(linkEnd(url));
  // A markdown link's target keeps what a bare link leaves off its end ("…/Washington,_D.C.", "…/Yahoo!").
  const whole = address(url);
  const proseAt = fencedCodeAt(text);
  const read = new Map<string, boolean>();
  const carriedAt = (at: number, longest: number): boolean => {
    const prose = proseAt(at);
    if (prose === null) return false;
    if (web) return drawnAt(text, at, prose, longest + MAX_LINK_TAIL + MAX_LINK_RUN, own, whole, address, read);
    if (!opensLink(text, at, own, address)) return false;
    const word = new RegExp(`[^\\s${LINK_STOP_CHARS}]{0,${longest + MAX_LINK_TAIL}}`, "y");
    word.lastIndex = at;
    const link = word.exec(text)![0];
    return LINK_AFTER.test(text[at + link.length] ?? " ") && address(linkEnd(link)) === own;
  };
  for (let at = within.indexOf(sought), looks = 0; at >= 0 && looks < MAX_LINK_LOOKS; at = within.indexOf(sought, at + 1), looks += 1) {
    if (carriedAt(at, url.length)) return true;
  }
  if (!web) return false;
  // Another spelling is never longer than the address the browser reads, whose every character is escaped or ASCII.
  for (let at = within.indexOf("http"), looks = 0; at >= 0 && looks < MAX_LINK_LOOKS; at = within.indexOf("http", at + 1)) {
    if (!/^https?:\/\//.test(within.slice(at, at + 8))) continue;
    looks += 1;
    if (carriedAt(at, own.length)) return true;
  }
  return false;
}

/**
 * `text` in lower case, each character at its place (one whose lower case is longer, as "İ", is kept as it is), with
 * every sigma as "σ": a capital Σ that ends a word is "ς" when the whole string is lowered but "σ" when it is lowered
 * alone, so the link and a text with an "İ" ("İzmir https://a.example/ΟΔΟΣ") would differ there. Only finds where to
 * look: the address found is still compared as the browser reads it.
 */
function foldCase(text: string): string {
  const lower = text.toLowerCase();
  const folded = lower.length === text.length ? lower : Array.from(text, (char) => {
    const low = char.toLowerCase();
    return low.length === char.length ? low : char;
  }).join("");
  return folded.replace(/ς/g, "σ");
}

/**
 * A web address as the browser reads it ("HTTPS://X.EXAMPLE" is "https://x.example/"), or nothing when it is none.
 * Its escapes in capitals: the browser keeps "%c3%a9" as written, yet it is the same "é" as "%C3%A9".
 */
function webAddress(link: string): string | null {
  if (!/^https?:\/\//i.test(link)) return null;
  try { return new URL(link).href.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase()); } catch { return null; }
}

/**
 * The text a share puts in the draft: its text, and its link where the text does not already carry it (apps
 * differ: some put the link in `text`, some in `url`, some in both). A title only when there is nothing else.
 */
export function shareText(share: Pick<IncomingShare, "title" | "text" | "url">): string {
  const text = share.text.trim();
  const url = share.url.trim();
  const parts = [text, url && !carriesLink(text, url) ? url : ""].filter(Boolean);
  if (!parts.length && share.title.trim()) parts.push(share.title.trim());
  return parts.join("\n");
}

/** How much of a share's text the picker lays out: it shows three lines of it, and a share's text may be megabytes. */
const PREVIEW_UNITS = 2048;

/** The start of a share's text, for the picker: never ending on half a character (a surrogate pair kept whole). */
export function sharePreview(share: Pick<IncomingShare, "title" | "text" | "url">): string {
  const text = shareText(share);
  if (text.length <= PREVIEW_UNITS) return text;
  const end = /[\uD800-\uDBFF]/.test(text[PREVIEW_UNITS - 1]!) ? PREVIEW_UNITS - 1 : PREVIEW_UNITS;
  return `${text.slice(0, end)}…`;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The share waiting for a chat to be picked. */
export function useIncomingShare(): IncomingShare | null {
  return useSyncExternalStore(subscribe, incomingShare, () => null);
}

/** Calls `listener` whenever a share moves (arrives, is sent to a chat, is dropped). */
export function onShareChange(listener: () => void): () => void {
  return subscribe(listener);
}

/**
 * Every share this page holds is dropped: those in the picker and those sent to a chat whose composer has not taken
 * them. The profile's data goes (Clear all data, Remove this profile here), and a share picked for a chat is a draft of
 * it: none is carried to the page that loads next.
 */
export function resetIncomingShare(): void {
  pending = null;
  behind = [];
  forChat.clear();
  emit();
}
