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
const LOOKS_LIKE_HOST =
  /\.\p{M}*\p{L}[\p{L}\p{N}\p{M}-]{1,62}$|^\d{1,3}(?:\.\d{1,3}){3}$/u;
/** File extensions no top-level domain uses: "report.pdf", "Node.js" and "package.json" are names, not hosts. */
const NOT_A_TLD =
  /\.(?:[cm]?js|jsx|tsx?|json|css|html?|txt|log|csv|png|jpe?g|gif|svg|webp|toml|ya?ml|lock|wasm|pdf|rb|go)$/i;
/** Extensions that are country domains too (Moldova, Paraguay…): a file only as a path's last part ("docs/CHAT.md"). */
const FILE_IN_PATH = /\.(?:md|py|rs|sh)$/i;
/**
 * A word all in Chinese, Japanese or Arabic letters: after a dot that follows another such word ("ジョン・スミス",
 * "点击这里。更多信息", "٢٠كم") or a host ("paypal.com・ログイン") it is a sentence's next word, unless it is drawn like
 * one of their top-level domains (`SCRIPT_TLDS`, `tldSkeleton`) or like a Latin one (`LATIN_LOOK`). After a Latin
 * word that is no host ("paypal・コム") it is still a top-level domain.
 */
const SCRIPT_WORD = /^[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Arab}]+$/u;
/** A word only of letters and digits of those scripts drawn like Latin ones or digits: "丨〇丨" and "ا٥ا" read as "lol". */
const LATIN_LOOK = /^[〇丨工エ口ロ乂乙丁卜トノ一ー二ニا١٥٧٨ه۱۵۷۸]+$/u;
/**
 * Letters drawn like one a top-level domain in those scripts uses, and the one they are read as: "コ厶" is "コム",
 * "セ一ル" is "セール", "کوم" is "كوم". Small kana are read as their big ones first ("ッ" as "ツ", then "シ").
 */
const TLD_LOOKS: [RegExp, string][] = [
  [/[一―─]/gu, "ー"],
  [/厶/gu, "ム"],
  [/卜/gu, "ト"],
  [/口/gu, "ロ"],
  [/二/gu, "ニ"],
  [/工/gu, "エ"],
  [/力/gu, "カ"],
  [/夕/gu, "タ"],
  [/八/gu, "ハ"],
  [/ソ/gu, "ン"],
  [/ツ/gu, "シ"],
  [/へ/gu, "ヘ"],
  [/囯/gu, "国"],
  [/[کڪګڬڭڮػؼ]/gu, "ك"],
  [/[یىېۍێؠ]/gu, "ي"],
  [/[ۃەھہة]/gu, "ه"],
  [/[ۆۇۈۉۋۏ]/gu, "و"],
  [/[ٱٲٳ]/gu, "ا"],
];
/** A word as the eye reads it against a top-level domain: no marks or tatweel ("كَـوم", "コム゙"), look-alikes read. */
function tldSkeleton(word: string): string {
  const bare = word
    .normalize("NFKD")
    .replace(/[\p{M}ـ]/gu, "")
    .replace(/[ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ]/gu, (small) =>
      String.fromCharCode(small.charCodeAt(0) + 1),
    );
  // Katakana and Hiragana draw many letters alike ("ミんな" reads as "みんな"), so both are read as Hiragana last.
  return TLD_LOOKS.reduce((w, [look, as]) => w.replace(look, as), bare).replace(
    /[ァ-ヶ]/gu,
    (kana) => String.fromCharCode(kana.charCodeAt(0) - 0x60),
  );
}
/** The top-level domains (ICANN) written in those letters. */
const SCRIPT_TLDS = new Set(
  (
    "ابوظبي ارامكو الاردن البحرين الجزائر السعودية السعوديه السعودیة السعودیۃ العليان المغرب اليمن امارات ايران ایران " +
    "بارت بازار بيتك بھارت تونس سودان سوريا سورية شبكة عراق عرب عمان فلسطين قطر كاثوليك كوم مصر مليسيا موريتانيا موقع " +
    "همراه پاكستان پاکستان ڀارت みんな アマゾン クラウド グーグル コム ストア セール ファッション ポイント 世界 中信 中国 中國 " +
    "中文网 亚马逊 企业 佛山 信息 健康 八卦 公司 公益 台湾 台灣 商城 商店 商标 嘉里 嘉里大酒店 在线 大拿 天主教 娱乐 家電 广东 " +
    "微博 慈善 我爱你 手机 招聘 政务 政府 新加坡 新闻 时尚 書籍 机构 淡马锡 游戏 澳門 澳门 点看 移动 组织机构 网址 网店 网站 " +
    "网络 联通 臺灣 谷歌 购物 通販 集团 電訊盈科 飞利浦 食品 餐厅 香格里拉 香港"
  )
    .split(" ")
    .map(tldSkeleton),
);
/** Whether `word`, after a dot, is a sentence's next word rather than a top-level domain (`SCRIPT_WORD`). */
const sentenceWord = (word: string) =>
  SCRIPT_WORD.test(word) &&
  !LATIN_LOOK.test(word) &&
  !SCRIPT_TLDS.has(tldSkeleton(word));
/**
 * Characters a browser reads as the dot between a host's labels, and ones that only look like it (Unicode's
 * confusables of "." and the middle, raised and word-separator dots fonts draw like it). Read before NFKC ("˙" would
 * become a space and an accent) and after it ("･" becomes "・").
 */
const DOTS =
  /[\u00b7\u02d9\u0660\u06d4\u06f0\u0701\u0702\u0f0b\u0f0c\u1427\u16eb\u2022\u2024\u2027\u2219\u22c5\u2e30\u2e31\u2e33\u2e3c\u3002\u30fb\u318d\ua4f8\ua60e\ua78f\uff0e\uff61\u{10a50}\u{10101}\u2981\u2b1d]/gu;
/**
 * Combining dots below a letter ("paypaḷcom") and the ring below, which draws as one at a label's size, several on one
 * letter included: they draw in one place, so they are one dot, and none beside a written one ("paypaḷ.com"). Only
 * other marks between two of them, so the run has one reading.
 */
const MARK_DOTS =
  /(\.\p{M}*)?[̣̥\u{1d16d}](?:[^\P{M}̣̥\u{1d16d}]*[̣̥\u{1d16d}])*(\p{M}*\.)?/gu;
/**
 * A word: letters with their marks, and digits, across the narrow spaces that read as no gap (as `SPACE_BY_DOT` has
 * them), so a space of a pixel or two cannot set a stroke letter and its mark off as a word of their own script.
 */
const WORD = /[\p{L}\p{M}\p{N}\u2000-\u200a\u202f\u205f]+/gu;
/** A script's dot below marks: a dot unless the word they sit in has a letter of that script and of no other. */
const scriptDot = (script: string, marks: string) => ({
  marks: new RegExp(`[${marks}]`, "gu"),
  own: new RegExp(`(?=\\p{L})\\p{sc=${script}}`, "u"),
  other: new RegExp(
    `(?=\\p{L})[^\\p{sc=${script}}\\p{sc=Common}\\p{sc=Inherited}]`,
    "u",
  ),
});
/**
 * Thai and Lao phinthu, the Hebrew hiriq and lower dot and the Arabic dot below and tone dot below draw on an "l" like
 * U+0323. "ภิกฺขุ" and "שִׁיר" keep theirs; on a letter of the script that looks like an "l", in a Latin word, it is a
 * dot ("paypaๅฺcom").
 */
const SCRIPT_DOTS = [
  scriptDot("Thai", "ฺ"),
  scriptDot("Lao", "຺"),
  scriptDot("Hebrew", "ִׅ"),
  scriptDot("Arabic", "ٜ࣭"),
];

/** The label with each thing that reads as the dot between a host's labels written as one ".". */
function readDots(text: string): string {
  text = text.replace(WORD, (word) =>
    SCRIPT_DOTS.reduce(
      (w, s) =>
        s.own.test(w) && !s.other.test(w) ? w : w.replace(s.marks, "̣"),
      word,
    ),
  );
  return text
    .replace(DOTS, ".")
    .replace(MARK_DOTS, (_, before?: string, after?: string) =>
      before || after ? (before ?? "") + (after ?? "") : ".",
    );
}

/**
 * The typographic spaces (en quad to hair space, the narrow no-break and the medium mathematical space) beside a dot:
 * a gap of a pixel or two that reads as none ("paypal .com"). Read before NFKC, which makes them a word's space; a
 * word's space, a no-break one and an ideographic one show their gap and are left alone.
 */
const SPACE_BY_DOT =
  /[\u2000-\u200a\u202f\u205f]+(?=\.)|(?<=\.)[\u2000-\u200a\u202f\u205f]+/gu;
/**
 * Bars a font can draw as an "l" ("paypa\u2223.com"): the vertical line, divides, Hebrew paseq, the vertical line extension,
 * the broken-circle bar, box drawing light vertical, the light vertical bar and the danda. Read after NFKC, which makes
 * the fullwidth and halfwidth ones two of these.
 */
const BARS = /[|\u2223\u05c0\u23d0\u23fd\u2502\u2758\u0964]/gu;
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
const BY_WIDTH = [
  "\u200a",
  "\u2006",
  "\u2009\u202f",
  "\u2008\u205f",
  "\u2005",
  "\u2004",
  "\u2000\u2002\u2007",
  "\u2001\u2003",
].map((_, i, all) => {
  const set = all.slice(0, i + 1).join("");
  return new RegExp(
    `[${set}]+(?=\\.)|(?<=\\.)[${set}]+|(?<=[\\p{L}\\p{N}\\p{M}])[${set}]+(?=[\\p{L}\\p{N}\\p{M}])`,
    "gu",
  );
});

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
  label = label.normalize("NFD");
  const target = hostOf(url);
  if (!target) return true;
  if (
    CONTROL.test(label) ||
    new RegExp(INVISIBLE.source, "u").test(label.replace(EMOJI, ""))
  )
    return true;
  const read = (spaces: RegExp) =>
    readDots(readDots(label).replace(spaces, "").normalize("NFKC"));
  // Two kinds of those spaces in one text can be one gap the eye sees and one it does not: read it at each width too.
  // Only then, so a text with one kind costs two readings.
  const kinds = new Set(label.match(TYPO_SPACE));
  const readings = new Set([
    read(SPACE_BY_DOT),
    read(NARROW_SPACE),
    ...(kinds.size > 1 ? BY_WIDTH.map(read) : []),
  ]);
  // A bar reads as an "l" in some fonts and as a bar in others: either reading naming another host counts.
  for (const text of readings)
    for (const t of new Set([text, text.replace(BARS, "l")]))
      if (namesAnotherHost(t, target)) return true;
  return false;
}

/** Whether one reading of a link's text names a host that is not the link's `target` (nor one it sits under). */
function namesAnotherHost(text: string, target: string): boolean {
  for (const found of text.matchAll(ADDRESS)) {
    const written = found[0];
    let bare = written.replace(/^[a-z][a-z\d+.-]*:\/\//i, "");
    if (bare === written) {
      // A sentence's word after one of its own ("ジョン・スミス") or after a host ("paypal.com・ログイン") is no label of
      // a host; after any other word it is that word's top-level domain ("paypal・スミス").
      const labels = bare.split(".");
      while (labels.length > 1 && sentenceWord(labels[labels.length - 1])) {
        const before = labels.slice(0, -1);
        if (
          !SCRIPT_WORD.test(before[before.length - 1]) &&
          !LOOKS_LIKE_HOST.test(before.join("."))
        )
          break;
        labels.pop();
      }
      bare = labels.join(".");
      if (!LOOKS_LIKE_HOST.test(bare) || NOT_A_TLD.test(bare)) continue;
      // "docs/CHAT.md": after a path's slash (not the "//" of an address).
      const at = found.index;
      if (
        FILE_IN_PATH.test(bare) &&
        text[at - 1] === "/" &&
        at > 1 &&
        !/[/:]/.test(text[at - 2])
      )
        continue;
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
    .map((s) =>
      s.type === "span"
        ? s.style === "spoiler" && !revealed
          ? SPOILER_PLAIN
          : labelText(s.children, revealed)
        : s.text,
    )
    .join("");
}

/**
 * `[text](https://…)`: the text as a link, over http(s) only (`[a](javascript:…)` stays text). The address may hold
 * one pair of brackets ("…/Foo_(bar)"); both parts are bounded, so the pattern stays linear.
 */
export const mdLink: Detector<"md-link", MdLinkData> = {
  kind: "md-link",
  pattern:
    /\[([^[\]\n]{1,200})\]\((https?:\/\/[^\s()<>]{1,4096}(?:\([^\s()<>]{0,256}\)[^\s()<>]{0,1024})?)\)/gi,
  accept(match) {
    const [, text, url] = match;
    if (!text.trim() || !hostOf(url)) return null;
    const label = tokenizeInline(text, []);
    // The written text, and the words the bubble draws: markers can split a host ("paypal.**com**") it shows whole.
    const showUrl =
      labelMisleads(text, url) || labelMisleads(labelText(label, true), url);
    return { data: { url, label, showUrl } };
  },
  plain(atom: Atom<"md-link", MdLinkData>) {
    return atom.data.showUrl
      ? shownUrl(atom.data.url)
      : labelText(atom.data.label);
  },
};
