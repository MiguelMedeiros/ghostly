import { SPOILER_PLAIN, tokenizeInline } from "./inline";
import { INVISIBLE, shownUrl } from "./links";
import type { Atom, Detector, Segment } from "./types";

export interface MdLinkData {
  url: string;
  /** What the author wrote between the brackets, formatting read (no links or other atoms inside). */
  label: Segment[];
  /** True when the label reads as another address than the link's: the bubble shows the address instead. */
  showUrl: boolean;
}

/** The link's host as a browser reads it: lower case, punycode, without a leading "www.". */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Something in a label that reads as a web address or a domain: "ghostly.tools", "https://a.example/x", "1.2.3.4".
 * A combining mark NFKC leaves alone is part of the label it sits in, as a browser reads it ("paypal.c̲om").
 */
const ADDRESS =
  /(?:[a-z][a-z\d+.-]{0,20}:\/\/)?[\p{L}\p{N}][\p{L}\p{N}\p{M}-]{0,62}(?:\.\p{M}*[\p{L}\p{N}][\p{L}\p{N}\p{M}-]{0,62}){1,8}/giu;
/** Ends in a top-level domain (letters), or is an IPv4 address. "v1.2", "3.14" and "e.g." are not hosts. */
const LOOKS_LIKE_HOST = /\.\p{M}*\p{L}[\p{L}\p{N}\p{M}-]{1,62}$|^\d{1,3}(?:\.\d{1,3}){3}$/u;
/** File extensions no top-level domain uses: "report.pdf", "Node.js" and "package.json" are names, not hosts. */
const NOT_A_TLD = /\.(?:[cm]?js|jsx|tsx?|json|css|html?|txt|log|csv|png|jpe?g|gif|svg|webp|toml|ya?ml|lock|wasm|pdf|rb|go)$/i;
/** Extensions that are country domains too (Moldova, Paraguay…): a file only as a path's last part ("docs/CHAT.md"). */
const FILE_IN_PATH = /\.(?:md|py|rs|sh)$/i;
/**
 * A word as drawn: no gap a reader sees, the narrow spaces that read as none (as `NARROW_SPACE` takes them) included,
 * so a hair space cannot start a path of its own.
 */
const DRAWN_WORD = /(?:\S|[\u2000-\u200a\u202f\u205f])+/gu;
/**
 * A path's start as drawn, in ASCII: an opening quote, bracket or marker, a real "scheme://" or a "/" if any, and its
 * first folder ("docs/", "`../", "https://github.com/"). The first folder is not a file: it may be the host.
 */
const PATH_START = /^[`'"(<*]*(?:([a-z][a-z\d+.-]*:\/\/)|\/)?([\w.~-]+)\//i;
/** A host as a reading takes it, in ASCII: labels joined by dots ("github.com", "10.0.0.1"). */
const ASCII_HOST = /^[a-z\d-]+(?:\.[a-z\d-]+)+$/i;
/** A folder's or a file's name in ASCII. */
const PATH_NAME = /^[\w.~-]+$/;
/** What may close a path's last name ("docs/CHAT.md.", "(docs/CHAT.md)"). */
const PATH_END = ".,;:!?'\"`)*>";

/**
 * The text with each file name in a path taken out of the reading ("docs/CHAT.md" reads "docs/CHAT_md"). Only in a
 * path drawn in ASCII, read before any look-alike becomes a dot, a colon or a slash: "https︰/̣/paypal.md" reads
 * "https.././paypal.md", but is drawn as a scheme, a colon and two slashes. A word is read once, left to right.
 */
function hideFileNames(text: string): string {
  return text.replace(DRAWN_WORD, (word) => {
    const start = PATH_START.exec(word);
    if (!start) return word;
    // After a scheme, the first folder is the host: one no reading takes ("https://./paypal.md", "https://localhost/")
    // leaves the name after it as the host the text names.
    if (start[1] && !(ASCII_HOST.test(start[2]) && LOOKS_LIKE_HOST.test(start[2]))) return word;
    const parts = word.slice(start[0].length).split("/");
    for (let i = 0; i < parts.length; i++) {
      let end = parts[i].length;
      if (i === parts.length - 1) while (end > 0 && PATH_END.includes(parts[i][end - 1])) end--;
      const name = parts[i].slice(0, end);
      if (!PATH_NAME.test(name)) break;
      if (FILE_IN_PATH.test(name)) parts[i] = name.replace(/\./g, "_") + parts[i].slice(end);
    }
    return start[0] + parts.join("/");
  });
}
/**
 * Characters a browser reads as the dot between a host's labels, and ones that only look like it (Unicode's
 * confusables of "." and the middle, raised, baseline, low, ring, sesame and word-separator dots fonts draw like it). Read
 * before NFKC ("˙" would become a space and an accent) and after it ("･" becomes "・").
 */
const DOTS =
  /[\u00b0\u00b7\u02d9\u02f3\u0589\u0660\u06f0\u0888\u0f0b\u0f0c\u1427\u16eb\u2022\u2024\u2027\u2218\u2219\u22c5\u25e6\u2d70\u2e1f\u2e30\u2e31\u2e33\u2e3c\u3002\u30fb\u318d\ua4f8\ua60e\ua78f\ufbb2\ufbb3\ufe45\uff0e\uff61\u{1091f}\u{10af4}\u{10101}\u{11049}\u{1123a}\u{115c4}\u{11a41}\u{1f784}\u2981\u2b1d]/gu;
/**
 * The dots that are right-to-left letters (the Arabic full stop, the Syriac supralinear and sublinear full stops, the
 * Kharoshthi dot): on screen they turn the words around them over ("paypal.com\u06d4evil.net" draws as
 * "evil.net\u06d4paypal.com"). Read as a dot and a grapheme joiner, so a host read through one is not ASCII and counts
 * even as the link's own.
 */
const RTL_DOTS = /[\u06d4\u0701\u0702\u{10a50}]/gu;
/**
 * Combining dots below a letter ("paypaḷcom") and the ring below, which draws as one at a label's size, several on one
 * letter included: they draw in one place, so they are one dot, and none beside a written one ("paypaḷ.com"). Only
 * other marks between two of them, so the run has one reading.
 */
const MARK_DOTS = /(\.\p{M}*)?[̣̥\u{1d16d}](?:[^\P{M}̣̥\u{1d16d}]*[̣̥\u{1d16d}])*(\p{M}*\.)?/gu;
/**
 * A word: letters with their marks, and digits, across the narrow spaces that read as no gap (as `SPACE_BY_DOT` has
 * them), so a space of a pixel or two cannot set a stroke letter and its mark off as a word of their own script.
 */
const WORD = /[\p{L}\p{M}\p{N}\u2000-\u200a\u202f\u205f]+/gu;
/** A script's dot below marks: a dot unless the word they sit in has a letter of that script and of no other. */
const scriptDot = (script: string, marks: string) => ({
  marks: new RegExp(`[${marks}]`, "gu"),
  own: new RegExp(`(?=\\p{L})\\p{sc=${script}}`, "u"),
  other: new RegExp(`(?=\\p{L})[^\\p{sc=${script}}\\p{sc=Common}\\p{sc=Inherited}]`, "u"),
});
/**
 * Thai and Lao phinthu, the Hebrew hiriq and lower dot and the Arabic dot below and tone dot below draw on an "l" like
 * U+0323. "ภิกฺขุ" and "שִׁיר" keep theirs; on a letter of the script that looks like an "l", in a Latin word, it is a
 * dot ("paypaๅฺcom").
 */
const SCRIPT_DOTS = [scriptDot("Thai", "ฺ"), scriptDot("Lao", "຺"), scriptDot("Hebrew", "ִׅ"), scriptDot("Arabic", "ٜ࣭")];

/** The label with each thing that reads as the dot between a host's labels written as one ".". */
function readDots(text: string): string {
  text = text.replace(WORD, (word) =>
    SCRIPT_DOTS.reduce((w, s) => (s.own.test(w) && !s.other.test(w) ? w : w.replace(s.marks, "̣")), word),
  );
  return text
    .replace(DOTS, ".")
    .replace(RTL_DOTS, ".͏")
    .replace(MARK_DOTS, (_, before?: string, after?: string) => (before || after ? (before ?? "") + (after ?? "") : "."));
}

/**
 * The typographic spaces (en quad to hair space, the narrow no-break and the medium mathematical space) beside a dot:
 * a gap of a pixel or two that reads as none ("paypal .com"). Read before NFKC, which makes them a word's space; a
 * word's space, a no-break one and an ideographic one show their gap and are left alone.
 */
const SPACE_BY_DOT = /[\u2000-\u200a\u202f\u205f]+(?=\.)|(?<=\.)[\u2000-\u200a\u202f\u205f]+/gu;
/**
 * Bars a font can draw as an "l" ("paypa\u2223.com"): the vertical line, divides, Hebrew paseq, the vertical line extension,
 * the vertical box lines, the bracket and parenthesis extensions, the broken-circle bar, box drawing light, heavy and
 * double vertical, the light, medium and heavy vertical bars, the dandas and shads of Devanagari and other scripts, the
 * Aegean word separator line, the musical single barline, the CJK stroke, the broken bar, the extra-low tone bar and
 * the vertical and side one-eighth blocks. Read after NFKC, which makes the fullwidth and halfwidth ones two of these.
 */
const BARS =
  /[|\u00a6\u02e9\u05c0\u0964\u0965\u0f0d\u0f0e\u2223\u239c\u239f\u23a2\u23a5\u23aa\u23b8\u23b9\u23d0\u23fd\u2502\u2503\u2551\u258f\u2595\u2758\u2759\u275a\u31d1\ua8ce\uaa5d\u{10100}\u{10a56}\u{11047}\u{110c0}\u{11141}\u{111c5}\u{11238}\u{1144b}\u{115c2}\u{11641}\u{11c41}\u{16a6e}\u{1d100}\u{1fb70}-\u{1fb75}]/gu;
/**
 * Rings a font draws like an "o" ("paypal.c\u25cbm"): the white, large, heavy and medium bold white circles, the medium
 * small white circle, the ring operator, the white bullet and the degree sign. Some are dots too (`DOTS`): a label is
 * read with them as written and as an "o", before NFKC, and either reading naming another host counts.
 */
const RINGS = /[\u00b0\u2218\u25cb\u25e6\u25ef\u26ac\u2b58\u{1f785}]/gu;
/** The presentation forms for vertical dashes, drawn as a bar: NFKC makes them dashes, so they are read as one before. */
const VERTICAL_DASHES = /[\ufe31-\ufe33]/gu;
/**
 * A mark on an ASCII letter that composes no letter with it (NFC leaves it apart: "paypal\u1dfacom", a nukta on an
 * "l"), before a letter or digit of the same word: drawn beside the letter, it reads as the dot between a host's labels
 * at least as well as one below. "Configurações" composes. Variation selectors and the keycap are an emoji's.
 */
const STRAY_MARK = /(?<=[A-Za-z\d])[^\P{M}\ufe00-\ufe0f\u20e3\u{e0100}-\u{e01ef}]+(?=[\p{L}\p{N}])/gu;
/**
 * The same spaces between two letters or digits too ("paypal.c om"), a mark beside the space included (a
 * one-character look either side, so a run of marks costs no more than a run of letters). Some of them read as no
 * gap, others (the em space) as a word's: a label is read both with `SPACE_BY_DOT` and with this, and either reading
 * naming another host counts, so neither "paypal.c om" nor "paypal.com secure.net" passes.
 */
const NARROW_SPACE =
  /[\u2000-\u200a\u202f\u205f]+(?=\.)|(?<=\.)[\u2000-\u200a\u202f\u205f]+|(?<=[\p{L}\p{N}\p{M}])[\u2000-\u200a\u202f\u205f]+(?=[\p{L}\p{N}\p{M}])/gu;
/** Any of those spaces, to tell how many kinds a label holds. */
const TYPO_SPACE = /[\u2000-\u200a\u202f\u205f]/gu;
/**
 * The same spaces, narrowest first (hair, six-per-em, thin and narrow no-break, punctuation and medium mathematical,
 * four-per-em, three-per-em, en and figure, em): a reading takes out those up to one width and keeps the wider ones as
 * gaps, as the eye does when one text holds an em space and a hair space ("secure paypal.c om").
 */
const BY_WIDTH = ["\u200a", "\u2006", "\u2009\u202f", "\u2008\u205f", "\u2005", "\u2004", "\u2000\u2002\u2007", "\u2001\u2003"].map(
  (_, i, all) => {
    const set = all.slice(0, i + 1).join("");
    return new RegExp(`[${set}]+(?=\\.)|(?<=\\.)[${set}]+|(?<=[\\p{L}\\p{N}\\p{M}])[${set}]+(?=[\\p{L}\\p{N}\\p{M}])`, "gu");
  },
);

/**
 * A whole emoji: a keycap ("1️⃣"), a flag drawn from tags (🏴 and its tag letters), or pictographs joined by zero-width
 * joiners, each with its variation selector or skin tone ("❤️", "👩🏽‍💻"). Their invisible parts are drawn as part of
 * the emoji, so they hide nothing; the same characters anywhere else still count.
 */
const EMOJI =
  /[#*0-9]️?⃣|\u{1f3f4}[\u{e0020}-\u{e007e}]+\u{e007f}|\p{Extended_Pictographic}(?:[︎️]|\p{Emoji_Modifier})?(?:‍\p{Extended_Pictographic}(?:[︎️]|\p{Emoji_Modifier})?)*/gu;

/**
 * A control character other than a tab, which draws as a space: browsers draw NUL, CR, DEL and the C1 controls as
 * nothing ("paypal\0.com"). A label holds no line break.
 */
const CONTROL = /(?!\t)\p{Cc}/u;

/**
 * Whether a link's text would make a reader think it goes somewhere else: it names a host that is not the link's (nor
 * one the link's host sits under), or it holds an invisible or direction character, which can turn "moc.lapyap"
 * into "paypal.com" on screen. The text is read as a browser would read a host ("ghostly。tools" and "ｇｈｏｓｔｌｙ.tools"
 * are "ghostly.tools"); a host still not ASCII after that counts even when it is the link's own, as a bare link shows
 * it in punycode. File names are left alone ("report.pdf", "docs/CHAT.md"); anything else that reads as a host
 * counts, which errs on the safe side: the bubble shows the address.
 */
export function labelMisleads(label: string, url: string): boolean {
  // A letter with a dot below ("ḷ") is drawn as the letter and U+0323, which reads as a dot: split it into both.
  const hidden = hideFileNames(label);
  const composed = hidden.normalize("NFC");
  label = hidden.normalize("NFD").replace(VERTICAL_DASHES, "|");
  const target = hostOf(url);
  if (!target) return true;
  if (CONTROL.test(label) || new RegExp(INVISIBLE.source, "u").test(label.replace(EMOJI, ""))) return true;
  // A mark that composes no letter with the ASCII letter it sits on is read as written and as a dot: only then, so a
  // text without one costs no more readings.
  const dotted = composed.replace(STRAY_MARK, ".");
  const texts = dotted === composed ? [label] : [label, dotted.normalize("NFD").replace(VERTICAL_DASHES, "|")];
  // A ring reads as an "o" in some fonts and as a ring or a dot in others: read it both ways, only when there is one.
  const ringed = texts.map((text) => text.replace(RINGS, "o"));
  if (ringed[0] !== label) texts.push(...ringed);
  const read = (text: string, spaces: RegExp) => readDots(readDots(text).replace(spaces, "").normalize("NFKC"));
  // Two kinds of those spaces in one text can be one gap the eye sees and one it does not: read it at each width too.
  // Only then, so a text with one kind costs two readings.
  const kinds = new Set(label.match(TYPO_SPACE));
  const spaces = [SPACE_BY_DOT, NARROW_SPACE, ...(kinds.size > 1 ? BY_WIDTH : [])];
  const readings = new Set(texts.flatMap((text) => spaces.map((s) => read(text, s))));
  // A bar reads as an "l" in some fonts and as a bar in others: either reading naming another host counts.
  for (const text of readings) for (const t of new Set([text, text.replace(BARS, "l")])) if (namesAnotherHost(t, target)) return true;
  return false;
}

/** Whether one reading of a link's text names a host that is not the link's `target` (nor one it sits under). */
function namesAnotherHost(text: string, target: string): boolean {
  for (const found of text.matchAll(ADDRESS)) {
    const written = found[0];
    const bare = written.replace(/^[a-z][a-z\d+.-]*:\/\//i, "");
    if (bare === written) {
      if (!LOOKS_LIKE_HOST.test(bare) || NOT_A_TLD.test(bare)) continue;
    }
    // A host in other letters than ASCII: even the link's own is drawn as written ("раураl.com"), while a bare link
    // of it shows its punycode.
    if (/[\u0080-\uffff]/.test(bare)) return true;
    const host = hostOf(`https://${bare}`);
    if (!host) return true;
    if (host !== target && !target.endsWith(`.${host}`)) return true;
  }
  return false;
}

/** A label's words without its markers, for the chat list; `revealed` reads a spoiler's words as a tap shows them. */
function labelText(label: Segment[], revealed = false): string {
  return label
    .map((s) => (s.type === "span" ? (s.style === "spoiler" && !revealed ? SPOILER_PLAIN : labelText(s.children, revealed)) : s.text))
    .join("");
}

type MdLinkAtom = Atom<"md-link", MdLinkData>;

/** How much text touching a link either side `checkTouchingLinks` reads before it shows the address instead. */
const MAX_TOUCHING = 256;

/**
 * Links drawn touching each other or a word read as one text: "[paypal](…)[.com](…)" draws "paypal.com", each half
 * passing alone. Each link whose text shows is read again with what touches it (no space between, across links,
 * spans and plain text, as the bubble draws them), and shows its address when that whole text misleads. A paragraph's
 * segments in, changed in place.
 */
export function checkTouchingLinks(segments: Segment[]): Segment[] {
  let text = "";
  const shown: { atom: MdLinkAtom; start: number; end: number }[] = [];
  const walk = (segs: readonly Segment[]) => {
    for (const s of segs) {
      if (s.type === "span") {
        if (s.style === "spoiler") text += SPOILER_PLAIN;
        else walk(s.children);
      } else if (s.type === "atom" && s.kind === "md-link") {
        const atom = s as MdLinkAtom;
        if (atom.data.showUrl) text += shownUrl(atom.data.url);
        else {
          const start = text.length;
          text += labelText(atom.data.label, true);
          shown.push({ atom, start, end: text.length });
        }
      } else text += s.text;
    }
  };
  walk(segments);
  for (const { atom, start, end } of shown) {
    let from = start;
    let to = end;
    while (from > 0 && start - from <= MAX_TOUCHING && !/\s/u.test(text[from - 1])) from--;
    while (to < text.length && to - end <= MAX_TOUCHING && !/\s/u.test(text[to])) to++;
    if (from === start && to === end) continue;
    // Longer than any host: the address shows, so thousands of touching links cost a bounded read each.
    if (start - from > MAX_TOUCHING || to - end > MAX_TOUCHING || labelMisleads(text.slice(from, to), atom.data.url)) atom.data.showUrl = true;
  }
  return segments;
}


/**
 * `[text](https://…)`: the text as a link, over http(s) only (`[a](javascript:…)` stays text). The address may hold
 * one pair of brackets ("…/Foo_(bar)"); both parts are bounded, so the pattern stays linear.
 */
export const mdLink: Detector<"md-link", MdLinkData> = {
  kind: "md-link",
  pattern: /\[([^[\]\n]{1,200})\]\((https?:\/\/[^\s()<>]{1,4096}(?:\([^\s()<>]{0,256}\)[^\s()<>]{0,1024})?)\)/gi,
  accept(match) {
    const [, text, url] = match;
    if (!text.trim() || !hostOf(url)) return null;
    const label = tokenizeInline(text, []);
    // The written text, and the words the bubble draws: markers can split a host ("paypal.**com**") it shows whole.
    const showUrl = labelMisleads(text, url) || labelMisleads(labelText(label, true), url);
    return { data: { url, label, showUrl } };
  },
  plain(atom: Atom<"md-link", MdLinkData>) {
    return atom.data.showUrl ? shownUrl(atom.data.url) : labelText(atom.data.label);
  },
};
