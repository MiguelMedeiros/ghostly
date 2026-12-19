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
/**
 * The labels right after an `ADDRESS` match that its 9-label cap left out, up to the 127 a host can hold (so a long run
 * of dots costs no more than that per match).
 */
const MORE_LABELS = /^(?:\.\p{M}*[\p{L}\p{N}][\p{L}\p{N}\p{M}-]{0,62}){1,118}/u;
/** Ends in a top-level domain (letters), or is an IPv4 address. "v1.2", "3.14" and "e.g." are not hosts. */
const LOOKS_LIKE_HOST = /\.\p{M}*\p{L}[\p{L}\p{N}\p{M}-]{1,62}$|^\d{1,3}(?:\.\d{1,3}){3}$/u;
/** File extensions no top-level domain uses: "report.pdf", "Node.js" and "package.json" are names, not hosts. */
const NOT_A_TLD = /\.(?:[cm]?js|jsx|tsx?|json|css|html?|txt|log|csv|png|jpe?g|gif|svg|webp|toml|ya?ml|lock|wasm|pdf|rb|go)$/i;
/** Extensions that are country domains too (Moldova, Paraguay…): a file only as a path's last part ("docs/CHAT.md"). */
const FILE_IN_PATH = /\.(?:md|py|rs|sh)$/i;
/**
 * A word all in Chinese, Japanese or Arabic letters: after a dot that follows another such word ("ジョン・スミス",
 * "点击这里。更多信息", "٢٠كم") or a host ("paypal.com・ログイン") it is a sentence's next word, unless it is drawn like
 * one of their top-level domains (`SCRIPT_TLDS`, `tldSkeleton`), like a Latin one (`LATIN_LOOK`) or with parts of
 * letters (`DRAWN_ONLY`). After a Latin word that is no host ("paypal・コム") it is still a top-level domain.
 */
const SCRIPT_WORD = /^[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Arab}]+$/u;
/**
 * Radicals and strokes: parts of a Han letter no sentence writes alone, which draw like kana or Latin letters ("⺊" like
 * "ト", "亻" like "イ", "匚" like "C"). A word holding one is never a sentence's.
 */
const DRAWN_ONLY = /[⺀-⿟㇀-㇯㆐-㆟亻勹匚匸冂冖凵丨丿乚亅亠冫宀氵彐刂讠忄扌犭纟钅饣阝卩廴彳攵爫疒癶罒艹虍覀辶丶]/u;
/**
 * A word only of letters and digits of those scripts drawn like Latin ones or digits: "丨〇丨" and "ا٥ا" read as "lol",
 * "匚口冂" as "COM".
 */
const LATIN_LOOK = /^[〇丨工エ口ロ囗乂乙丁丅卜トノ丿一ー二ニ匚冂人入儿凵山十丫了亅己已巳弓几匕乚日曰冊コヒレリハメユヨム厶ソンاٻ٠-٩۰-۹ه]+$/u;
/**
 * Letters drawn alike, the first of each group being how they are read: kana and the Han letters drawn like them
 * ("コ厶" is "コム", "セ一ル" is "セール"), the traditional, simplified and Japanese forms of the Han letters top-level
 * domains use ("娯乐" is "娱乐"), and Arabic letters by their shape without dots ("کوم" and "ڪوم" are "كوم", "موفع" is
 * "موقع") and the digits drawn like one ("١" like "ا", "٥" like "ه").
 */
const LOOK_AS = new Map(
  [
    "ー一", "ム厶", "ト卜", "ロ口囗", "ニ二", "エ工", "カ力刀", "ク夕タ勹ケ", "ハ八", "ンソ", "シツ氵", "ヘへ", "イ亻", "ル儿レ",
    "ウ宀ワ", "ヨ彐", "スヌ又", "ノ丿", "ヒ匕", "チ千テ", "オ才", "アマ了", "フラヲ", "コユ", "ホ木",
    "国國囯圀囻", "网網罔冈", "亚亞亜", "马馬", "逊遜", "业業", "佛仏", "台臺", "湾灣", "商啇", "标標", "里裏裡", "大太", "线線綫",
    "天夭", "教敎", "娱娛娯", "乐樂楽", "电電", "广廣広", "东東", "博愽", "爱愛", "你妳", "机機", "务務", "闻聞", "时時", "书書",
    "构構", "锡錫", "游遊", "戏戲戯", "门門", "点點", "动動", "组組", "织織", "络絡", "联聯", "购購", "贩販", "团團団", "讯訊",
    "飞飛", "厅廳庁", "世丗卋", "酒洒",
    "اٱٲٳٵ١۱", "بتثنيىیئٮپٹٺٻټٽٿڀںڻڼڽېێۍؠؽؾؿ", "حجخچځڂڃڄڅڇڿ", "دذڈډڊڋڌڍڎڏڐۮ", "رزڑڒړڔڕږڗژڙۯ", "سشښڛڜۺ", "صضڝڞۻ", "طظڟ",
    "عغڠۼ", "فقڡڢڣڤڥڦڧڨٯ", "كکڪګڬڭڮػؼگڰڱڲڳڴ", "لڵڶڷڸ", "م۾", "هةۃەھہۀۂ٥۵ۿ", "وؤۄۅۆۇۈۉۊۋۏٶٷ",
  ].flatMap((group) => [...group].map((look) => [look, group[0]] as const)),
);
/**
 * Letters no group reads, which could be drawn like any: other Arabic letters and digits, rare kana and Han letters
 * outside the common block. Each matches any letter of a top-level domain.
 */
const UNREAD = /[^\P{scx=Arab}ابحدرسصطعفكلمهو]|[ㇰ-ㇿ㐀-䶿ゝゞゟヽヾヿヷ-ヺ\u{1b000}-\u{1b16f}\u{20000}-\u{3134f}]/u;
/**
 * Letters of those top-level domains drawn in two parts side by side, each part a kana or a letter read as one: written
 * as two letters, the pair reads as the one ("ノレ" as "ル", "ナょ" as "な", "ノヽ" as "ハ" and so "八", "ヽノ" as "ソ",
 * "カロ" as "加").
 */
const HALVES: [RegExp, string][] = [
  [/[ノ丿][レ乚し]/gu, "ル"], [/[ナ十]よ/gu, "な"], [/[ノ丿][ヽ丶ゝ]/gu, "ハ"], [/[ヽ丶ゝ][ノ丿]/gu, "ソ"], [/[カ力][ロ口囗]/gu, "加"],
];
/**
 * A word as the eye reads it against a top-level domain: no marks, tatweel or high hamza ("كَـوم", "كوٴم", "コム゙"),
 * small kana as big ones ("ッ" as "ツ", then "シ"), a letter drawn in two parts as one (`HALVES`), look-alikes read,
 * unread letters as "?".
 */
function tldSkeleton(word: string): string[] {
  const bare = HALVES.reduce(
    (w, [halves, letter]) => w.replace(halves, letter),
    word
      .normalize("NFKD")
      .replace(/[\p{M}ـٴ]/gu, "")
      .replace(/[ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ]/gu, (small) => String.fromCharCode(small.charCodeAt(0) + 1)),
  );
  return [...bare].map((letter) => {
    const read = LOOK_AS.get(letter) ?? letter;
    if (UNREAD.test(read)) return "?";
    // Katakana and Hiragana draw many letters alike ("ミんな" reads as "みんな"), so both are read as Hiragana.
    return /[ァ-ヶ]/u.test(read) ? String.fromCharCode(read.charCodeAt(0) - 0x60) : read;
  });
}
/** The top-level domains (ICANN) written in those letters. */
const SCRIPT_TLDS = (
  "ابوظبي ارامكو الاردن البحرين الجزائر السعودية السعوديه السعودیة السعودیۃ العليان المغرب اليمن امارات ايران ایران " +
  "بارت بازار بيتك بھارت تونس سودان سوريا سورية شبكة عراق عرب عمان فلسطين قطر كاثوليك كوم مصر مليسيا موريتانيا موقع " +
  "همراه پاكستان پاکستان ڀارت みんな アマゾン クラウド グーグル コム ストア セール ファッション ポイント 世界 中信 中国 中國 " +
  "中文网 亚马逊 企业 佛山 信息 健康 八卦 公司 公益 台湾 台灣 商城 商店 商标 嘉里 嘉里大酒店 在线 大拿 天主教 娱乐 家電 广东 " +
  "微博 慈善 我爱你 手机 招聘 政务 政府 新加坡 新闻 时尚 書籍 机构 淡马锡 游戏 澳門 澳门 点看 移动 组织机构 网址 网店 网站 " +
  "网络 联通 臺灣 谷歌 购物 通販 集团 電訊盈科 飞利浦 食品 餐厅 香格里拉 香港"
)
  .split(" ")
  .map(tldSkeleton);
/** Whether `word` reads as one of `SCRIPT_TLDS`: as long, and each letter the same or unread. */
function drawnLikeTld(word: string): boolean {
  const read = tldSkeleton(word);
  return SCRIPT_TLDS.some((tld) => tld.length === read.length && tld.every((letter, i) => read[i] === "?" || read[i] === letter));
}
/**
 * A sign right after a word (or after a dot behind it) that a sentence does not set there: any but a space, an emoji, a
 * bracket or quote, a sentence's punctuation or a mark a sentence sets after a word ("※", "♪", "〜").
 */
const RUNS_ON = /^\.?(?![\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{Extended_Pictographic}.、，,。！!？?：:；;،؛؟…‥・·"'/※♪★☆→〜～~])[^\p{L}\p{N}\p{M}]/u;
/** Whether `word`, after a dot, is a sentence's next word rather than a top-level domain (`SCRIPT_WORD`). */
const sentenceWord = (word: string) =>
  SCRIPT_WORD.test(word) && !DRAWN_ONLY.test(word) && !LATIN_LOOK.test(word) && !drawnLikeTld(word);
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

/** A run of letters and their marks, read on its own as a Vietnamese syllable or not. */
const LETTER_RUN = /[\p{L}\p{M}]+/gu;
/**
 * A Vietnamese syllable in the low tone, decomposed (NFD) and in lower case: its dot below is a tone mark on its vowel
 * ("Bệnh", "Mạng", "Lịch"), not a dot. Initial consonant, up to two vowels, the toned vowel (horn, dot below, then
 * circumflex or breve: NFD's order), then one ending: "ch" and "nh" only after a, ê, i or y, "ng" never after i or y,
 * as the language writes them. A syllable carries one tone, so no other tone mark (grave, acute, hook, tilde) fits.
 */
const VIETNAMESE_LOW_TONE =
  /^(?:ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdđghklmnprstvx])?(?:(?:a[\u0302\u0306]?|e\u0302?|o[\u0302\u031b]?|u\u031b?|i|y)){0,2}(?:(?:a\u0323|e\u0323\u0302|i\u0323|y\u0323)(?:ch|nh)|(?:a\u0323[\u0302\u0306]?|e\u0323\u0302?|o\u031b?\u0323\u0302?|u\u031b?\u0323)ng|(?:a\u0323[\u0302\u0306]?|e\u0323\u0302?|o\u031b?\u0323\u0302?|u\u031b?\u0323|i\u0323|y\u0323)[cmnptaeiouy]?)$/;

/**
 * A text decomposed (NFD), so a letter with a dot below ("ḷ") is the letter and U+0323, which reads as a dot; a
 * Vietnamese word keeps its letters whole ("Lịch" is a word, not "li.ch"). The presentation forms for vertical dashes
 * are read as a bar.
 */
function splitDotsBelow(text: string): string {
  return text
    .normalize("NFD")
    .replace(LETTER_RUN, (word) => (VIETNAMESE_LOW_TONE.test(word.toLowerCase()) ? word.normalize("NFC") : word))
    .replace(VERTICAL_DASHES, "|");
}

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
  // A letter with a dot below ("ḷ") is drawn as the letter and U+0323, which reads as a dot: split it into both. The
  // spacing voiced sound marks draw on the letter before them as the combining ones do ("ソ゛" is "ゾ"), where NFKC
  // would make them a space and a mark.
  const hidden = hideFileNames(label).replace(/゛/gu, "゙").replace(/゜/gu, "゚");
  const composed = hidden.normalize("NFC");
  label = splitDotsBelow(hidden);
  const target = hostOf(url);
  if (!target) return true;
  if (CONTROL.test(label) || new RegExp(INVISIBLE.source, "u").test(label.replace(EMOJI, ""))) return true;
  // A mark that composes no letter with the ASCII letter it sits on is read as written and as a dot: only then, so a
  // text without one costs no more readings.
  const dotted = composed.replace(STRAY_MARK, ".");
  const texts = dotted === composed ? [label] : [label, splitDotsBelow(dotted)];
  // A ring reads as an "o" in some fonts and as a ring or a dot in others: read it both ways, only when there is one.
  const ringed = texts.map((text) => text.replace(RINGS, "o"));
  if (ringed[0] !== label) texts.push(...ringed);
  // Two kinds of those spaces in one text can be one gap the eye sees and one it does not: read it at each width too.
  // Only then, so a text with one kind costs two readings. The dots are read once per text, and NFKC (which can make a
  // text many times longer) runs once for each distinct text the spaces leave.
  const kinds = new Set(label.match(TYPO_SPACE));
  const spaces = [SPACE_BY_DOT, NARROW_SPACE, ...(kinds.size > 1 ? BY_WIDTH : [])];
  const spaced = new Set(texts.map(readDots).flatMap((text) => spaces.map((s) => text.replace(s, ""))));
  const readings = new Set([...spaced].map((text) => readDots(text.normalize("NFKC"))));
  // A bar reads as an "l" in some fonts and as a bar in others: either reading naming another host counts.
  for (const text of readings) for (const t of new Set([text, text.replace(BARS, "l")])) if (namesAnotherHost(t, target)) return true;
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
      // `ADDRESS` takes at most 9 labels: the words are read up to the last one the dots join, which ends the host.
      const rest = text.slice(found.index + written.length);
      const more = MORE_LABELS.exec(rest)?.[0] ?? "";
      const labels = (bare + more).split(".");
      // With such a sign after it (`RUNS_ON`) the last word is still checked as a top-level domain; a sentence's own
      // punctuation after it ("東京・大阪。", "ジョン・スミス（著）") keeps it a sentence's word.
      const runsOn = RUNS_ON.test(rest.slice(more.length));
      while (labels.length > 1 && !runsOn && sentenceWord(labels[labels.length - 1])) {
        const before = labels.slice(0, -1);
        if (!SCRIPT_WORD.test(before[before.length - 1]) && !LOOKS_LIKE_HOST.test(before.join("."))) break;
        labels.pop();
      }
      bare = labels.join(".");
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
    // Without markers they are the same text, read once.
    const shown = labelText(label, true);
    const showUrl = labelMisleads(text, url) || (shown !== text && labelMisleads(shown, url));
    return { data: { url, label, showUrl } };
  },
  plain(atom: Atom<"md-link", MdLinkData>) {
    return atom.data.showUrl ? shownUrl(atom.data.url) : labelText(atom.data.label);
  },
};
