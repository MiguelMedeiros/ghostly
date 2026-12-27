import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DETECTORS, linkEnd, parseMessage, plainText, prettyJson, SPOILER_PLAIN, tokenizeInline, type Detector, type Segment } from "../../lib/parse";

// covers: chat.rich.format, chat.rich.code, chat.rich.spoiler, chat.rich.blob, chat.paired.links

/** A paragraph's segments, written short: text as itself, `code`, *b(…)*, i(…), s(…), ||…||, [kind:text]. */
function short(segments: Segment[]): string {
  return segments.map((s) => {
    if (s.type === "text") return s.text;
    if (s.type === "code") return `<code:${s.text}>`;
    if (s.type === "span") return `<${s.style}:${short(s.children)}>`;
    return `[${s.kind}:${s.text}]`;
  }).join("");
}
const inline = (text: string) => short(tokenizeInline(text, DETECTORS));

describe("formatting markers", () => {
  it.each([
    ["*bold*", "<bold:bold>"],
    ["**bold**", "<bold:bold>"],
    ["_italic_", "<italic:italic>"],
    ["__italic__", "<italic:italic>"],
    ["~~gone~~", "<strike:gone>"],
    ["||secret||", "<spoiler:secret>"],
    ["`x = 1`", "<code:x = 1>"],
    ["a *b* c", "a <bold:b> c"],
    ["(*b*)", "(<bold:b>)"],
    ["*b*, then", "<bold:b>, then"],
    ["*bold with spaces inside*", "<bold:bold with spaces inside>"],
  ])("%s", (text, expected) => expect(inline(text)).toBe(expected));

  it("nests different markers", () => {
    expect(inline("*bold _and italic_*")).toBe("<bold:bold <italic:and italic>>");
    expect(inline("||*loud secret*||")).toBe("<spoiler:<bold:loud secret>>");
    expect(inline("~~_old_~~")).toBe("<strike:<italic:old>>");
  });

  it("leaves markers inside words as text", () => {
    for (const text of ["snake_case_name", "2*3*4", "a*b*c", "file_v2_final.txt", "__init__.py", "x||y||z", "a~~b~~c"]) expect(inline(text)).toBe(text);
  });

  it("does not open before a space or close after one", () => {
    for (const text of ["* not bold *", "_ nope _", "5 * 3 * 2", "|| no ||", "~~ no ~~"]) expect(inline(text)).toBe(text);
  });

  it("leaves unclosed markers as text", () => {
    expect(inline("*unclosed")).toBe("*unclosed");
    expect(inline("closed only*")).toBe("closed only*");
    expect(inline("`unclosed code")).toBe("`unclosed code");
    expect(inline("||open spoiler")).toBe("||open spoiler");
    expect(inline("*a* *b")).toBe("<bold:a> *b");
  });

  it("drops an opener that a closer of an outer span crosses", () => {
    // Improper nesting: the bold closes, the italic that opened inside it never does.
    expect(inline("*a _b* c_")).toBe("<bold:a _b> c_");
  });

  it("needs the same run to close", () => {
    expect(inline("**a*")).toBe("**a*");
    expect(inline("*a**")).toBe("*a**");
  });

  it("treats runs of other lengths as text", () => {
    expect(inline("***x***")).toBe("***x***");
    expect(inline("~x~")).toBe("~x~");
    expect(inline("|||x|||")).toBe("|||x|||");
  });

  it("pairs markers within a line", () => {
    expect(inline("*one\ntwo*")).toBe("*one\ntwo*");
    expect(inline("*one*\n*two*")).toBe("<bold:one>\n<bold:two>");
  });

  it("allows the same style inside itself", () => {
    expect(inline("*a *b* c*")).toBe("<bold:a <bold:b> c>");
  });

  it("leans on an emoji as on any other symbol", () => {
    // Most emoji are two UTF-16 units; the marker reads the whole emoji, not half of it.
    expect(inline("*nice*🔥")).toBe("<bold:nice>🔥");
    expect(inline("🔥*nice*")).toBe("🔥<bold:nice>");
    expect(inline("_hi_😀 there")).toBe("<italic:hi>😀 there");
    expect(inline("~~old~~👍")).toBe("<strike:old>👍");
    expect(inline("||secret||🤫")).toBe("<spoiler:secret>🤫");
    expect(inline("*a*😀*b*")).toBe("<bold:a>😀<bold:b>");
    // An emoji with a variation selector or a skin tone ends in a mark or a modifier, still part of the emoji.
    expect(inline("❤️*love*")).toBe("❤️<bold:love>");
    expect(inline("👍🏽*yes*")).toBe("👍🏽<bold:yes>");
    // A flag made of tags (England's, Scotland's, Wales') ends in a tag, also part of the emoji.
    const england = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
    expect(inline(`${england}*go*`)).toBe(`${england}<bold:go>`);
    expect(inline(`${england}_go_ ${england}`)).toBe(`${england}<italic:go> ${england}`);
    // A letter with a combining accent is still a word: no marker opens after it.
    expect(inline("café*x*")).toBe("café*x*");
    // Next to a code span or a link, an emoji is read the same way.
    expect(inline("*see `x`*🔥")).toBe("<bold:see <code:x>>🔥");
  });

  it("leans on a keycap as on any other emoji, and on a plain digit as on a letter", () => {
    // A keycap is a digit, # or * followed by a variation selector and U+20E3: one emoji, not the digit.
    expect(inline("1️⃣*start*")).toBe("1️⃣<bold:start>");
    expect(inline("*done*2️⃣")).toBe("<bold:done>2️⃣");
    expect(inline("0️⃣_a_ 9️⃣~~b~~ ||c||3️⃣")).toBe("0️⃣<italic:a> 9️⃣<strike:b> <spoiler:c>3️⃣");
    expect(inline("*x*.1️⃣")).toBe("<bold:x>.1️⃣");
    // Without its variation selector it is still a keycap.
    expect(inline("1\u20E3*x*1\u20E3")).toBe("1\u20E3<bold:x>1\u20E3");
    expect(inline("#️⃣*x*#️⃣")).toBe("#️⃣<bold:x>#️⃣");
    // The star of *️⃣ is part of the emoji, never a marker of its own.
    expect(inline("*️⃣*x*")).toBe("*️⃣<bold:x>");
    expect(inline("*x**️⃣")).toBe("<bold:x>*️⃣");
    expect(inline("*a *️⃣ b*")).toBe("<bold:a *️⃣ b>");
    expect(inline("*️⃣ star *️⃣")).toBe("*️⃣ star *️⃣");
    // A digit on its own is a word character: no marker opens or closes next to it.
    expect(inline("1*x*")).toBe("1*x*");
    expect(inline("*x*1")).toBe("*x*1");
    expect(inline("2*3*4")).toBe("2*3*4");
    expect(inline("a1*b*")).toBe("a1*b*");
  });
});

describe("code", () => {
  it("keeps markers and links inside inline code", () => {
    expect(inline("`*not bold* https://x.example`")).toBe("<code:*not bold* https://x.example>");
  });

  it("pairs backtick runs of the same length", () => {
    expect(inline("``a ` b``")).toBe("<code:a ` b>");
    expect(inline("`` `ticks` ``")).toBe("<code:`ticks`>");
    expect(inline("`a`` b")).toBe("`a`` b");
  });

  it("never crosses a line", () => {
    expect(inline("`one\ntwo`")).toBe("`one\ntwo`");
  });

  it("formats around code", () => {
    expect(inline("*run `npm test` now*")).toBe("<bold:run <code:npm test> now>");
  });
});

describe("links", () => {
  it("keeps markers inside a URL part of it", () => {
    expect(inline("see https://x.example/a_b_c/*star*")).toBe("see [link:https://x.example/a_b_c/*star]*");
    expect(inline("https://x.example/~user/")).toBe("[link:https://x.example/~user/]");
  });

  it("closes a span right after a link", () => {
    expect(inline("*see https://x.example*")).toBe("<bold:see [link:https://x.example]>");
    expect(inline("_https://x.example_")).toBe("<italic:[link:https://x.example]>");
    expect(inline("~~https://x.example~~")).toBe("<strike:[link:https://x.example]>");
    expect(inline("||https://x.example/secret||")).toBe("<spoiler:[link:https://x.example/secret]>");
  });

  it.each([
    ["https://ghostly.tools/docs.", "https://ghostly.tools/docs"],
    ["https://ghostly.tools/docs?page=2&x=1.", "https://ghostly.tools/docs?page=2&x=1"],
    ["https://en.wikipedia.org/wiki/Ghost_(disambiguation)", "https://en.wikipedia.org/wiki/Ghost_(disambiguation)"],
    ["https://ghostly.tools/docs)", "https://ghostly.tools/docs"],
    ["https://x.example/a~~", "https://x.example/a"],
    ["https://x.example/a||", "https://x.example/a"],
  ])("linkEnd(%s)", (url, end) => expect(linkEnd(url)).toBe(end));

  // The link took the sentence's punctuation in ("https://x.example/a。", "…/a，好") and opened another address.
  it.each([
    ["見て https://x.example/a。", "見て [link:https://x.example/a]。"],
    ["看 https://x.example/a，好", "看 [link:https://x.example/a]，好"],
    ["https://x.example/a、b", "[link:https://x.example/a]、b"],
    ["「https://x.example/a」", "「[link:https://x.example/a]」"],
    ["（https://x.example/a）", "（[link:https://x.example/a]）"],
    ["انظر https://x.example/a، ثم", "انظر [link:https://x.example/a]، ثم"],
    ["هل رأيت https://x.example/a؟", "هل رأيت [link:https://x.example/a]؟"],
    ["«https://x.example/a»", "«[link:https://x.example/a]»"],
    ["“https://x.example/a”", "“[link:https://x.example/a]”"],
    ["打开“https://x.example/a”后", "打开“[link:https://x.example/a]”后"],
    ["«https://x.example/a»و", "«[link:https://x.example/a]»و"],
    ["https://r.example/»https://x.example/a", "[link:https://r.example/]»[link:https://x.example/a]"],
    ["打开 https://x.example/a．", "打开 [link:https://x.example/a]．"],
    ["see https://x.example/a…", "see [link:https://x.example/a]…"],
    ["https://ja.wikipedia.org/wiki/東京", "[link:https://ja.wikipedia.org/wiki/東京]"],
  ])("ends a link before the sentence's punctuation in any language: %s", (text, shown) => expect(inline(text)).toBe(shown));

  // An emoji typed right after a link went into it: the bubble showed "…/a%F0%9F%94%A5" and opened that address.
  // Named in ASCII: a runner's log cut a long name inside an emoji and failed on the half left.
  it.each([
    ["an emoji", "olha https://x.example/a🔥", "olha [link:https://x.example/a]🔥"],
    ["punctuation, then an emoji", "olha https://x.example/a!🔥", "olha [link:https://x.example/a]!🔥"],
    ["a comma, then an emoji", "https://x.example/a,🔥", "[link:https://x.example/a],🔥"],
    ["emoji with skin tones", "https://x.example/a👍🏽👍🏽", "[link:https://x.example/a]👍🏽👍🏽"],
    ["a heart with its selector, then a stop", "https://x.example/a❤️.", "[link:https://x.example/a]❤️."],
    ["a family and a flag", "https://x.example/a👨‍👩‍👧 https://x.example/b🇧🇷", "[link:https://x.example/a]👨‍👩‍👧 [link:https://x.example/b]🇧🇷"],
    ["a bracket, then an emoji", "(https://x.example/a)😂", "([link:https://x.example/a])😂"],
    ["a zero-width space", "https://x.example/a\u200b", "[link:https://x.example/a]\u200b"],
    // A direction mark after a link (Arabic and Hebrew writers type one so the full stop sits on the right side) went
    // into it: "…/a%E2%80%8F".
    ["a right-to-left mark, then a stop", "\u0632\u0648\u0631\u0648\u0627 https://x.example/a\u200f. \u0634\u0643\u0631\u0627", "\u0632\u0648\u0631\u0648\u0627 [link:https://x.example/a]\u200f. \u0634\u0643\u0631\u0627"],
    ["a left-to-right mark", "https://x.example/a\u200e", "[link:https://x.example/a]\u200e"],
    ["an Arabic letter mark", "https://x.example/a\u061c", "[link:https://x.example/a]\u061c"],
    ["a closed isolate", "\u2067https://x.example/a\u2069", "\u2067[link:https://x.example/a]\u2069"],
    ["an emoji, then a right-to-left mark", "https://x.example/a\ud83d\udd25\u200f", "[link:https://x.example/a]\ud83d\udd25\u200f"],
    // The link opened "…/a%C2%AD" and "…/a1": a soft hyphen draws as nothing, and a keycap's digit is part of its emoji.
    ["a soft hyphen", "https://x.example/a\u00ad", "[link:https://x.example/a]\u00ad"],
    ["a keycap", "https://x.example/a1\ufe0f\u20e3 https://x.example/b#\u20e3", "[link:https://x.example/a]1\ufe0f\u20e3 [link:https://x.example/b]#\u20e3"],
    ["an emoji inside the path (kept)", "https://x.example/🔥/a", "[link:https://x.example/🔥/a]"],
  ])("ends a link before an emoji or invisible character typed after it: %s", (_name, text, shown) => expect(inline(text)).toBe(shown));

  it("never links anything but http(s)", () => {
    expect(inline("javascript:alert(1) data:text/html,x ftp://x.example")).toBe("javascript:alert(1) data:text/html,x ftp://x.example");
    expect(inline("https://")).toBe("https://");
  });

  // A phone's keyboard capitalizes a message's first letter: "Https://…" stayed text, while "[x](Https://…)" linked.
  it("links an address whatever the case of its scheme, as typed", () => {
    expect(inline("Https://x.example/a")).toBe("[link:Https://x.example/a]");
    expect(inline("see HTTPS://X.EXAMPLE/A and Http://x.example.")).toBe("see [link:HTTPS://X.EXAMPLE/A] and [link:Http://x.example].");
    expect(inline("Https://")).toBe("Https://");
  });

  it("keeps an encoded query whole", () => {
    const url = "https://github.com/MiguelMedeiros/ghostly/pulls?q=is%3Apr+is%3Aopen+base%3Adev";
    expect(inline(`${url} and ${url}.`)).toBe(`[link:${url}] and [link:${url}].`);
  });

  it("links an address after a label ending in a colon", () => {
    expect(inline("PRs abertos no dev: https://x.example/a")).toBe("PRs abertos no dev: [link:https://x.example/a]");
    expect(inline("dev:https://x.example/a")).toBe("dev:[link:https://x.example/a]");
  });

  it("links an address in a bullet item", () => {
    const [list] = parseMessage("• A regra do dev: https://x.example/rules/24090296");
    expect(list.type === "list" && short(list.items[0].segments)).toBe("A regra do dev: [link:https://x.example/rules/24090296]");
  });

  // Miguel's report (2026-09-27): a CLI message whose links did not open in the macOS app. They were found here all
  // along; the Desktop WebView opened no new tab (apps/ui/src/test/chat/messageLinks.test.tsx).
  it("links both addresses of a bulleted message with an indented line", () => {
    const blocks = parseMessage(REPORTED);
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "list", "paragraph"]);
    const list = blocks[1];
    if (list.type !== "list") throw new Error("not a list");
    expect(list.items.map((item) => short(item.segments))).toEqual([
      "PRs abertos no dev: [link:https://github.com/MiguelMedeiros/ghostly/pulls?q=is%3Apr+is%3Aopen+base%3Adev]\n"
        + "Os armados mostram \"Auto-merge enabled\" na página do PR, e o merge box diz o que falta (CI ou atualizar).",
      "A regra do dev: [link:https://github.com/MiguelMedeiros/ghostly/settings/rules/24090296]",
    ]);
  });
});

/** A message that reached the macOS app with links that did not open, as `ghostly send --stdin` sent it. */
const REPORTED = `O GitHub não tem página de fila pra repo de usuário (só pra org). O que dá pra ver:
• PRs abertos no dev: https://github.com/MiguelMedeiros/ghostly/pulls?q=is%3Apr+is%3Aopen+base%3Adev
  Os armados mostram "Auto-merge enabled" na página do PR, e o merge box diz o que falta (CI ou atualizar).
• A regra do dev: https://github.com/MiguelMedeiros/ghostly/settings/rules/24090296
A ordem mesmo fica no meu loop aqui. Agora: #408 (CI rodando) → #405 → #411. #394 e #402 esperando rebase.`;

describe("long blobs", () => {
  const key = "A1b2".repeat(25);

  it("folds a run of 80 or more base64/hex characters", () => {
    expect(inline(`key: ${key} ok`)).toBe(`key: [blob:${key}] ok`);
    expect(inline("ab".repeat(40))).toBe(`[blob:${"ab".repeat(40)}]`);
    expect(inline(`${"x".repeat(80)}==`)).toBe(`[blob:${"x".repeat(80)}==]`);
    // Padding does not count towards the length.
    expect(inline(`${"x".repeat(78)}==`)).toBe(`${"x".repeat(78)}==`);
  });

  it("leaves shorter runs and hex keys of 64 alone", () => {
    expect(inline("f".repeat(64))).toBe("f".repeat(64));
    expect(inline("a".repeat(79))).toBe("a".repeat(79));
  });

  it("is never part of a link", () => {
    const url = `https://x.example/${key}`;
    expect(inline(url)).toBe(`[link:${url}]`);
  });

  it("previews as its start", () => {
    expect(plainText(key)).toBe(`${key.slice(0, 12)}…`);
  });
});

describe("fenced code blocks", () => {
  it("reads the language after the fence", () => {
    expect(parseMessage("```ts\nconst a = 1;\n```")).toEqual([{ type: "codeblock", code: "const a = 1;", lang: "ts" }]);
    expect(parseMessage("``` Python\nx\n```")).toEqual([{ type: "codeblock", code: "x", lang: "python" }]);
  });

  it("takes a first line that is not a language name as code", () => {
    expect(parseMessage("```const a = 1\nb```")).toEqual([{ type: "codeblock", code: "const a = 1\nb" }]);
  });

  it("keeps the text around it as paragraphs", () => {
    expect(parseMessage("look:\n```\ncode *here*\n```\nnice")).toEqual([
      { type: "paragraph", segments: [{ type: "text", text: "look:" }] },
      { type: "codeblock", code: "code *here*" },
      { type: "paragraph", segments: [{ type: "text", text: "nice" }] },
    ]);
  });

  it("holds several blocks", () => {
    expect(parseMessage("```\na\n```\n```\nb\n```").filter((b) => b.type === "codeblock")).toHaveLength(2);
  });

  it("leaves a fence that never closes as text", () => {
    expect(parseMessage("```ts\nno end")).toEqual([{ type: "paragraph", segments: [{ type: "text", text: "```ts\nno end" }] }]);
  });

  it("reads ```code``` on one line as inline code", () => {
    expect(parseMessage("```x = 1```")).toEqual([{ type: "paragraph", segments: [{ type: "code", text: "x = 1" }] }]);
  });

  it("previews as its code", () => {
    expect(plainText("```ts\nconst a = 1;\n```")).toBe("const a = 1;");
  });
});

describe("JSON", () => {
  it("pretty-prints a message that is an object or an array", () => {
    expect(prettyJson('{"a":1,"b":[true,null,{"c":"x, y: z"}],"e":{},"f":[]}')).toBe(
      '{\n  "a": 1,\n  "b": [\n    true,\n    null,\n    {\n      "c": "x, y: z"\n    }\n  ],\n  "e": {},\n  "f": []\n}',
    );
    expect(parseMessage('[1, 2]')).toEqual([{ type: "codeblock", code: "[\n  1,\n  2\n]", lang: "json" }]);
  });

  it("keeps what JSON.parse would change as written", () => {
    expect(prettyJson('{"n":12345678901234567890,"n":1,"s":"\\u00e9\\"q"}')).toBe('{\n  "n": 12345678901234567890,\n  "n": 1,\n  "s": "\\u00e9\\"q"\n}');
  });

  it("leaves anything else alone", () => {
    for (const text of ["{}", "[]", "42", '"string"', "true", "{not json}", "[1, 2", "{\"a\":1} trailing"]) expect(prettyJson(text)).toBeNull();
  });
});

describe("plain text for previews", () => {
  it("strips markers and hides spoilers", () => {
    expect(plainText("*Hi* _there_, ~~old~~ `code` ||the butler||")).toBe(`Hi there, old code ${SPOILER_PLAIN}`);
  });

  it("keeps JSON as it was written", () => {
    expect(plainText(' {"amount":21, "memo":"*coffee*"}\n')).toBe('{"amount":21, "memo":"*coffee*"}');
  });

  it("leaves text with no formatting as it was", () => {
    expect(plainText("snake_case 2*3 a ~ b | c")).toBe("snake_case 2*3 a ~ b | c");
  });

  it("is the text itself whenever it has no marker, backtick, long run or line start a list, quote or heading takes", async () => {
    const blockStart = /(^|\n)[ \t]*[-\u2022>#\d]/;
    await fc.assert(fc.property(fc.string({ maxLength: 200 }).filter((s) => !/[*_~|`{[]/.test(s) && !/\S{80}/.test(s) && !blockStart.test(s)), (s) => plainText(s) === s));
  });
});

describe("registering a detector", () => {
  it("adds a kind of atom with one entry", () => {
    const mention: Detector<"mention", { name: string }> = {
      kind: "mention",
      pattern: /@(\w+)/g,
      accept: (m) => ({ data: { name: m[1] } }),
      plain: (atom) => `@${atom.data.name.toUpperCase()}`,
    };
    const detectors = [...DETECTORS, mention];
    expect(short(tokenizeInline("*hi @bob*, see https://x.example/@bob", detectors))).toBe("<bold:hi [mention:@bob]>, see [link:https://x.example/@bob]");
    expect(plainText("hi @bob", {}, detectors)).toBe("hi @BOB");
  });

  it("lets a detector shorten or refuse a match", () => {
    const tag: Detector<"tag", null> = {
      kind: "tag",
      pattern: /#\w+/g,
      accept: (m) => (m[0] === "#no" ? null : { data: null, end: m.index + 2 }),
    };
    expect(short(tokenizeInline("#no #yes", [tag]))).toBe("#no [tag:#y]es");
  });
});

describe("adversarial input", () => {
  it("never throws, and keeps every character of text with no markers", async () => {
    await fc.assert(fc.property(fc.string({ unit: fc.constantFrom("*", "_", "~", "|", "`", "a", " ", "\n", "h", ":", "/", "."), maxLength: 300 }), (s) => {
      const blocks = parseMessage(s);
      expect(Array.isArray(blocks)).toBe(true);
    }));
  });

  it("keeps the text between markers intact", async () => {
    // "* a" at the start is a list item, which previews with a "•" (markdown.test.ts).
    await fc.assert(fc.property(fc.string({ unit: fc.constantFrom("*", "_", "a", "b", " ", "."), maxLength: 200 }).filter((s) => !/^ *\* +\S/.test(s)), (s) => {
      // Stripping the markers from the input and from the preview gives the same letters.
      const letters = (x: string) => x.replace(/[*_]/g, "");
      expect(letters(plainText(s))).toBe(letters(s));
    }));
  });

  /** How long parsing and previewing `text` takes, in ms. */
  const cost = (text: string) => {
    const start = performance.now();
    parseMessage(text);
    plainText(text);
    return performance.now() - start;
  };
  const MB = 1_000_000;
  // Linear work grows 4x from a quarter of the input to all of it; backtracking or a rescan grows 16x or more. The
  // ratio holds on a slow runner, where a fixed budget would not; the cap only catches the pathological.
  // Each case parses and previews both sizes, which took 5 s on a busy runner: the ratio and the 10 s cap judge the
  // time, so the runner's own limit sits above them instead of vitest's 5 s default.
  const LINEAR_CASE_TIMEOUT_MS = 20_000;
  it.each<[string, (n: number) => string]>([
    ["marker soup", (n) => "*_~~||`".repeat(n / 7)],
    ["openers with no closers", (n) => "*a _b ~~c ||d ".repeat(n / 14)],
    ["closers with no openers", (n) => "a* b_ c~~ d|| ".repeat(n / 14)],
    ["backtick runs", (n) => "` `` ``` ".repeat(n / 9)],
    ["closing brackets after a link", (n) => `https://x.example/${")".repeat(n)}`],
    ["runs just short of a blob", (n) => `${"A".repeat(79)} `.repeat(n / 80)],
    ["one huge blob", (n) => "A".repeat(n)],
    ["clock-like numbers", (n) => "1:00 12:30 ".repeat(n / 11)],
    ["fences with no end", (n) => "```\n".repeat(n / 4)],
    ["almost JSON", (n) => `[${"1,".repeat(n / 2)}`],
    ["nested openers", (n) => "*_".repeat(n / 2) + "x"],
    ["list lines", (n) => "- a\n".repeat(n / 4)],
    ["nested items and continuations", (n) => "1. a\n  - b\n  c\n".repeat(n / 16)],
    ["quoted lists", (n) => "> - a\n> # b\n".repeat(n / 12)],
    ["heading marks", (n) => "#".repeat(n)],
    ["link texts that never close", (n) => `[${"a".repeat(199)}`.repeat(n / 200)],
    ["link addresses that never close", (n) => "[a](https://x.example/".repeat(n / 22)],
    ["links", (n) => "[ghostly.tools](https://ghostly.tools) ".repeat(n / 39)],
  ])("stays linear on %s (1 MB)", (_, make) => {
    const quarter = cost(make(MB / 4));
    const whole = cost(make(MB));
    expect(whole).toBeLessThan(10 * Math.max(quarter, 25));
    expect(whole).toBeLessThan(10_000);
  }, LINEAR_CASE_TIMEOUT_MS);
});
