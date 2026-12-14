import { describe, expect, it } from "vitest";
import { labelMisleads, parseMessage, plainText, type Block, type Segment } from "../../lib/parse";

// covers: chat.rich.blocks, chat.rich.mdlinks, chats.list.rows

/** Segments written short, as in tokenizer.test.ts: text as itself, <style:…>, <code:…>, [kind:text]. */
function short(segments: Segment[]): string {
  return segments.map((s) => {
    if (s.type === "text") return s.text;
    if (s.type === "code") return `<code:${s.text}>`;
    if (s.type === "span") return `<${s.style}:${short(s.children)}>`;
    return `[${s.kind}:${s.text}]`;
  }).join("");
}

/** Blocks written short, one per line: p(…), code(…), h2(…), ul/ol with items, quote{…}. */
function outline(blocks: Block[], indent = ""): string {
  return blocks.map((b) => {
    if (b.type === "paragraph") return `${indent}p(${short(b.segments)})`;
    if (b.type === "codeblock") return `${indent}code(${b.code})`;
    if (b.type === "heading") return `${indent}h${b.level}(${short(b.segments)})`;
    if (b.type === "quote") return `${indent}quote{\n${outline(b.blocks, indent + "  ")}\n${indent}}`;
    return b.items.map((item) => [
      `${indent}${b.ordered ? "ol" : "ul"} ${item.marker} ${short(item.segments)}`,
      ...item.children.map((child) => outline([child], indent + "  ")),
    ].join("\n")).join("\n");
  }).join("\n");
}
const parse = (text: string) => outline(parseMessage(text));

describe("lists", () => {
  it("reads -, * and • lines as one bullet list, with formatting inside", () => {
    expect(parse("- one\n* *two*\n• three")).toBe("ul • one\nul • <bold:two>\nul • three");
    expect(parseMessage("- a\n- b")).toEqual([{ type: "list", ordered: false, items: [
      { marker: "•", segments: [{ type: "text", text: "a" }], children: [] },
      { marker: "•", segments: [{ type: "text", text: "b" }], children: [] },
    ] }]);
  });

  it("keeps the author's numbers and their . or )", () => {
    expect(parse("1. first\n2) second\n7. seventh")).toBe("ol 1. first\nol 2) second\nol 7. seventh");
    const [list] = parseMessage("3. c\n10. j");
    expect(list.type === "list" && list.items.map((i) => i.number)).toEqual([3, 10]);
  });

  it("nests one level by a two-space (or tab) indent, deeper counting the same", () => {
    expect(parse("- a\n  - a1\n\t- a2\n      - a3\n- b")).toBe("ul • a\n  ul • a1\n  ul • a2\n  ul • a3\nul • b");
    expect(parse("1. a\n  - x\n  2. y")).toBe("ol 1. a\n  ul • x\n  ol 2. y");
  });

  it("goes on with an indented line and ends at an unindented one", () => {
    expect(parse("- a\n  more of a\n- b\nThanks")).toBe("ul • a\nmore of a\nul • b\np(Thanks)");
  });

  it("goes on across one blank line between its items", () => {
    expect(parseMessage("9. a\n\n10. b").filter((b) => b.type === "list")).toHaveLength(1);
    expect(parse("- a\n\n  - a1\n\n- b")).toBe("ul • a\n  ul • a1\nul • b");
    expect(parse("- a\n\n\n- b")).toBe("ul • a\nul • b");
    expect(parseMessage("- a\n\n\n- b").filter((b) => b.type === "list")).toHaveLength(2);
    expect(parse("- a\n\nThanks")).toBe("ul • a\np(Thanks)");
  });

  it("starts a new list when bullets turn to numbers", () => {
    expect(parse("- a\n1. b")).toBe("ul • a\nol 1. b");
  });

  it("takes the blank lines and line breaks around a list as the list's own room", () => {
    expect(parse("Intro:\n\n- a\n- b\n\nOutro")).toBe("p(Intro:)\nul • a\nul • b\np(Outro)");
  });

  it("is not a list without the space after the marker", () => {
    for (const text of ["1.5 kg of flour", "-5 °C tonight", "*bold* start", "2026.09.27", "--flag", "-", "- ", "•"]) {
      expect(parseMessage(text).every((b) => b.type === "paragraph")).toBe(true);
    }
    expect(parse("1.5 kg")).toBe("p(1.5 kg)");
  });

  it("is never read inside code", () => {
    expect(parse("```\n- not an item\n> nor a quote\n# nor a heading\n```")).toBe("code(- not an item\n> nor a quote\n# nor a heading)");
    expect(parse("`- a` is how you write one")).toBe("p(<code:- a> is how you write one)");
    expect(parse("- `- a` inside an item")).toBe("ul • <code:- a> inside an item");
  });
});

describe("quotes", () => {
  it("reads > lines as one quote, what they hold read again", () => {
    expect(parse("> said\n> - item\n> ## title")).toBe("quote{\n  p(said)\n  ul • item\n  h2(title)\n}");
  });

  it("takes > alone as an empty line of the quote", () => {
    expect(parse("> a\n>\n> b")).toBe("quote{\n  p(a\n\nb)\n}");
  });

  it("is only at the start of a line", () => {
    expect(parse("a > b")).toBe("p(a > b)");
    expect(parse("x\n5 > 3")).toBe("p(x\n5 > 3)");
    expect(parse(">no space")).toBe("p(>no space)");
  });

  it("is text when it holds nothing", () => {
    for (const text of [">", "> ", ">\n>"]) expect(parseMessage(text)).toEqual([{ type: "paragraph", segments: [{ type: "text", text }] }]);
  });

  it("holds no quote inside a quote", () => {
    expect(parse("> > deeper")).toBe("quote{\n  p(> deeper)\n}");
  });
});

describe("headings", () => {
  it("reads # to ### with a space", () => {
    expect(parse("# One\n## Two\n### Three\n#### Four")).toBe("h1(One)\nh2(Two)\nh3(Three)\np(#### Four)");
  });

  it("leaves hashtags and issue numbers as text", () => {
    expect(parse("#general")).toBe("p(#general)");
    expect(parse("#360 is merged")).toBe("p(#360 is merged)");
  });
});

describe("mixed", () => {
  it("reads a status report", () => {
    const report = [
      "## Status",
      "Merged today:",
      "- #360 delivery states",
      "  - two follow-ups",
      "1. rebase",
      "2) CI",
      "> waiting on review",
      "> - one comment left",
      "Next: [the plan](https://ghostly.tools/docs)",
    ].join("\n");
    expect(parse(report)).toBe([
      "h2(Status)",
      "p(Merged today:)",
      "ul • #360 delivery states",
      "  ul • two follow-ups",
      "ol 1. rebase",
      "ol 2) CI",
      "quote{",
      "  p(waiting on review)",
      "  ul • one comment left",
      "}",
      "p(Next: [md-link:[the plan](https://ghostly.tools/docs)])",
    ].join("\n"));
  });

  it("leaves text with none of them exactly as today: one paragraph, line breaks kept", () => {
    for (const text of ["a\nb\n\nc", "\n\nhi\n\n", " ", "one - two\nthree > four"]) {
      expect(parseMessage(text)).toEqual([{ type: "paragraph", segments: [{ type: "text", text }] }]);
    }
  });
});

describe("code fences", () => {
  it("reads ```code``` closed on its own line as inline code, with more lines after it", () => {
    expect(parse("```npm i``` installs it\nthen run it")).toBe("p(<code:npm i> installs it\nthen run it)");
    expect(parse("first line\n```npm i``` installs it\nthird")).toBe("p(first line\n<code:npm i> installs it\nthird)");
    expect(parse("```js code```\nmore")).toBe("p(<code:js code>\nmore)");
    expect(parse("```a``` and ```b```\n- item")).toBe("p(<code:a> and <code:b>)\nul • item");
    expect(parseMessage("````a````\nmore").map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("still opens a block on a fence whose code goes on past its line", () => {
    expect(parse("```js\nconst a = 1\n```\nafter")).toBe("code(const a = 1)\np(after)");
    expect(parse("```\nx\n```")).toBe("code(x)");
    expect(parse("```const a = 1\nb```")).toBe("code(const a = 1\nb)");
    expect(parse("look:\n```npm i``` first\n```\nreal\n```")).toBe("p(look:\n<code:npm i> first)\ncode(real)");
  });

  it("leaves a fence that never closes as text", () => {
    expect(parse("```npm i installs it\nthen run it")).toBe("p(```npm i installs it\nthen run it)");
  });
});

describe("[text](url) links", () => {
  const link = (text: string) => parseMessage(text).flatMap((b) => (b.type === "paragraph" ? b.segments : [])).find((s) => s.type === "atom");

  it("shows the text, and takes a bracket pair in the address", () => {
    expect(link("see [the docs](https://ghostly.tools/docs).")).toMatchObject({ kind: "md-link", data: { url: "https://ghostly.tools/docs", showUrl: false } });
    expect(link("[Foo](https://en.wikipedia.org/wiki/Foo_(bar))")).toMatchObject({ data: { url: "https://en.wikipedia.org/wiki/Foo_(bar)" } });
  });

  it("reads formatting in the text", () => {
    expect(link("[*bold* and _not_](https://ghostly.tools)")).toMatchObject({ data: { label: [{ type: "span", style: "bold" }, { type: "text", text: " and " }, { type: "span", style: "italic" }] } });
  });

  it("is not made across code: code is read first, and nothing inside it", () => {
    expect(link("[`x`](https://ghostly.tools)")).toMatchObject({ kind: "link" });
    expect(parse("`[a](https://ghostly.tools)`")).toBe("p(<code:[a](https://ghostly.tools)>)");
  });

  it("refuses anything but http(s)", () => {
    for (const text of ["[a](javascript:alert(1))", "[a](data:text/html,<b>x</b>)", "[a](file:///etc/passwd)", "[a](//evil.example)", "[a](ftp://x.example)"]) {
      expect(link(text)).toBeUndefined();
      expect(plainText(text)).toBe(text);
    }
  });

  it("shows the address when the text names another host", () => {
    expect(link("[ghostly.tools](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
    expect(link("[https://ghostly.tools](https://evil.example)")).toMatchObject({ data: { showUrl: true } });
    expect(link("[ghostly.tools](https://ghostly.tools.evil.example)")).toMatchObject({ data: { showUrl: true } });
    expect(plainText("[ghostly.tools](https://evil.example/login)")).toBe("https://evil.example/login");
  });

  it("shows the text when it names the link's own host, or one it sits under", () => {
    for (const [label, url] of [
      ["ghostly.tools", "https://ghostly.tools/docs"],
      ["www.ghostly.tools", "https://ghostly.tools"],
      ["GHOSTLY.TOOLS", "https://ghostly.tools"],
      ["ghostly.tools", "https://docs.ghostly.tools"],
      ["https://ghostly.tools/a", "https://ghostly.tools/b"],
      ["the docs, v1.2", "https://ghostly.tools"],
      ["e.g. this", "https://ghostly.tools"],
    ]) expect(labelMisleads(label, url)).toBe(false);
  });

  it("treats look-alike hosts, addresses and hidden characters as misleading", () => {
    expect(labelMisleads("аpple.com", "https://apple.com")).toBe(true);
    expect(labelMisleads("apple.com", "https://xn--pple-43d.com")).toBe(true);
    expect(labelMisleads("10.0.0.1", "https://ghostly.tools")).toBe(true);
    expect(labelMisleads("‮moc.elppa", "https://evil.example")).toBe(true);
    expect(labelMisleads("docs​", "https://ghostly.tools")).toBe(true);
    // Dots and letters a browser reads as ASCII ones.
    expect(labelMisleads("ghostly\u3002tools", "https://evil.example")).toBe(true);
    expect(labelMisleads("ghostly\u2024tools", "https://evil.example")).toBe(true);
    expect(labelMisleads("\uff47\uff48\uff4f\uff53\uff54\uff4c\uff59.tools", "https://evil.example")).toBe(true);
    expect(labelMisleads("\uff47\uff48\uff4f\uff53\uff54\uff4c\uff59.tools", "https://ghostly.tools")).toBe(false);
    // A country domain that is also a file extension counts unless it ends a path.
    expect(labelMisleads("paypal.md", "https://evil.example")).toBe(true);
    expect(labelMisleads("secure/paypal.com", "https://evil.example")).toBe(true);
    expect(labelMisleads("//paypal.md", "https://evil.example")).toBe(true);
    // A soft hyphen shows nothing, and some dots only look like one.
    expect(labelMisleads("paypal.c\u00adom", "https://evil.example")).toBe(true);
    for (const dot of ["\u00b7", "\u0701", "\u06d4", "\u2027", "\u2e3c"]) expect(labelMisleads(`paypal${dot}com`, "https://evil.example")).toBe(true);
    // Dots drawn like one at the baseline or a little above, and letters and digits that look like one.
    for (const dot of [
      "\u02d9", "\u0660", "\u06f0", "\u0702", "\u0f0b", "\u1427", "\u16eb", "\u2022", "\u2219", "\u22c5", "\u2e31", "\u2e33",
      "\u30fb", "\uff65", "\ua4f8", "\ua60e", "\ua78f", "\u{10a50}", "\u{1d16d}", "\u2981", "\u0323",
    ]) {
      expect(labelMisleads(`paypal${dot}com`, "https://evil.example/login"), `U+${dot.codePointAt(0)!.toString(16)}`).toBe(true);
      // The right-to-left ones count even in the link's own host (mdlinkRtlDot.test.ts).
      const rtl = dot === "܂" || dot === "\u{10a50}";
      expect(labelMisleads(`ghostly${dot}tools`, "https://ghostly.tools"), `U+${dot.codePointAt(0)!.toString(16)}`).toBe(rtl);
    }
    expect(link("[paypal\ua4f8com](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
  });

  it("shows the address when the text is the link's own host in letters a bare link shows in punycode", () => {
    for (const [label, url] of [
      ["\u0440\u0430\u0443\u0440\u0430l.com", "https://xn--l-7sba6dbr.com/login"],
      ["\u0430pple.com", "https://xn--pple-43d.com/"],
      ["www.\u0430pple.com", "https://xn--pple-43d.com/"],
      ["g\u043e\u043egle.com", "https://xn--ggle-55da.com/"],
      ["https://\u0430pple.com/x", "https://xn--pple-43d.com/"],
    ]) {
      expect(labelMisleads(label, url), label).toBe(true);
      expect(link(`[${label}](${url})`), label).toMatchObject({ data: { showUrl: true } });
      expect(plainText(`[${label}](${url})`), label).toBe(url);
    }
  });

  it.each([
    0x034f, 0x115f, 0x1160, 0x3164, 0xffa0, 0xfe00, 0xfe0f, 0xe0100, 0xe01ef, 0xe0000, 0xe0020, 0xe007f,
    0x17b4, 0x17b5, 0x180b, 0x180e, 0x180f, 0x2028, 0x2029, 0xfff9, 0xfffb, 0x1bca0, 0x1bca3, 0x1d173, 0x1d17a,
  ].map((code) => [code.toString(16), code]))("treats U+%s, which draws as nothing, as hidden", (_, code) => {
    expect(labelMisleads(`paypal${String.fromCodePoint(code as number)}.com`, "https://evil.example/")).toBe(true);
  });

  it.each([
    ...Array.from({ length: 0x20 }, (_, code) => code).filter((code) => code !== 0x09 && code !== 0x0a),
    ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
  ].map((code) => [code.toString(16), code]))("treats the control character U+%s, which draws as nothing, as hidden", (_, code) => {
    const label = `paypal${String.fromCodePoint(code as number)}.com`;
    expect(labelMisleads(label, "https://evil.example/login")).toBe(true);
    expect(link(`[${label}](https://evil.example/login)`)).toMatchObject({ data: { showUrl: true } });
  });

  it("shows the address when a character that draws as nothing splits the text's host", () => {
    expect(link("[paypal\u034f.com](https://evil.example/)")).toMatchObject({ data: { showUrl: true } });
  });

  it("reads a space narrower than a word's beside a dot as no gap, as the eye does", () => {
    for (const space of [" ", " ", " ", " ", " ", " ", " ", " "]) {
      for (const label of [`paypal${space}.com`, `paypal.${space}com`, `paypal${space}.${space}com`, `paypal·${space}com`]) {
        const name = `${label} U+${space.codePointAt(0)!.toString(16)}`;
        expect(labelMisleads(label, "https://evil.example/login"), name).toBe(true);
        expect(link(`[${label}](https://evil.example/login)`), name).toMatchObject({ data: { showUrl: true } });
      }
      expect(labelMisleads(`ghostly${space}.tools`, "https://ghostly.tools/docs")).toBe(false);
    }
    // A word's space, a no-break one and an ideographic one show their gap: a sentence, not a host.
    for (const label of ["see the docs. next", "Mr. Smith", "公司。　詳細", "paypal .com"]) {
      expect(labelMisleads(label, "https://ghostly.tools/p"), label).toBe(false);
    }
  });

  it("shows Japanese, Chinese and Arabic words a dot joins as text, not as a host (ジョン・スミス)", () => {
    for (const label of [
      "ジョン・スミスのブログ", "利用規約・プライバシー", "詳しくはこちら。ブログ", "点击这里。更多信息", "列夫·托尔斯泰", "مسافة ٢٠كم",
      "東京・大阪・名古屋",
    ]) expect(labelMisleads(label, "https://example.com/blog"), label).toBe(false);
    expect(link("[利用規約・プライバシー](https://example.com/terms)")).toMatchObject({ data: { showUrl: false } });
    // The host before such a word still counts, and so does a top-level domain written in those letters.
    expect(labelMisleads("ghostly.tools。詳細", "https://ghostly.tools/docs")).toBe(false);
    for (const label of [
      "paypal.com・ログイン", "paypal.com。詳細", "ログイン。paypal.com", "ジョン・スミス.com", "paypal・コム", "工商银行。中国",
      "例え。みんな", "موقع。شبكة", "https://ジョン・スミス", "paypal.com。詳細。ブログ",
      // After a Latin word that is no host, any such word is its top-level domain.
      "paypal・スミス", "paypal・ログ・イン",
      // Drawn like one of their top-level domains (look-alike letters, marks, tatweel) or like a Latin one ("lol").
      "paypal・コ厶", "ジョン・コ厶", "ジョン・セ一ル", "paypal・コム゙", "paypal.کوم", "موقع.کوم", "paypal.كَوم", "paypal.كـوم",
      "paypal.丨〇丨", "例え・丨〇丨", "paypal.ا٥ا",
      "icbc。中囯", "工商银行。中囯", "paypal。کوم", "بنك.مصـر", "shop.セ一ル", "google.グ一グル", "amazon.コ厶", "موقع。شبکة",
      "例え。ミんな", "paypal.工〇", "paypal.丨〇", "apple.匚口",
      // Radical and stroke forms, kana written big for small ones, Han variants, Arabic letters with other dots or none
      // and its digits, and Latin-look radicals after a word of those scripts.
      "ジョン・ポ亻ント", "ジョン・グーグ儿", "ジョン・勹ラウド", "ジョン・ス刂ア", "ジョン・フアツシヨン", "ジョン・ヌトマ",
      "工商银行。娯乐", "工商银行。網站", "工商银行。中國", "موقع.شبك٥", "موقع.ٺونس", "موقع.ال١ردن", "موقع.موفع", "موقع.ڡطر",
      "例え・匚口冂", "例え・丅人", "例え・匚冂", "موقع.ا٥ا",
    ]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
      expect(link(`[${label}](https://evil.example/login)`), label).toMatchObject({ data: { showUrl: true } });
    }
  });

  it("reads a host of many labels in those words to its last one, and a long sentence of them as text", () => {
    const words = (script: string[], n: number) => Array.from({ length: n }, (_, i) => script[i % script.length]);
    const ja = ["ログイン", "セキュア", "アカウント", "確認", "サポート", "ヘルプ", "本人", "認証", "ブログ"];
    const zh = ["登录", "安全", "账户", "验证", "支持", "帮助", "本人", "认证", "详情"];
    const ar = ["تسجيل", "دخول", "حساب", "تحقق", "دعم", "مساعدة", "خدمة", "امن", "بنك"];
    const hosts = [[ja, ".", "com"], [ja, "・", "com"], [zh, ".", "com"], [ar, ".", "com"], [ja, ".", "中国"], [zh, "。", "公司"], [ja, ".", "com."]] as const;
    for (const n of [8, 9, 10, 18, 19, 20]) {
      for (const [script, dot, tld] of hosts) {
        const label = [...words(script, n), tld].join(dot);
        expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
        expect(link(`[${label}](https://evil.example/login)`), label).toMatchObject({ data: { showUrl: true } });
      }
      for (const label of [words(ja, n).join("・"), words(zh, n).join("。"), `${words(ja, n).join("・")}。`, words(ar, n).join(".")]) {
        expect(labelMisleads(label, "https://example.com/blog"), label).toBe(false);
      }
    }
  });

  it("keeps those words as text before a sentence's punctuation, and still checks a word that only looks like a top-level domain", () => {
    for (const label of [
      "東京・大阪。", "ジョン・スミス（著）", "ジョン・スミス♪", "ジョン・スミス※", "北京。上海…", "東京・大阪～", "東京・大阪/名古屋", "詳細。ブログ!",
      "مسافة ٢٠كم، تقريبا", "مسافة ٢٠كم؟",
    ]) expect(labelMisleads(label, "https://example.com/blog"), label).toBe(false);
    for (const label of [
      // A sign no sentence sets after a word: the word before it is still checked.
      "例え・セー§", "موقع.موق§",
      // More Han variants, Latin-look letters, and a letter outside the common blocks in a top-level domain's place.
      "工商银行。中囻", "工商银行。冈站", "例え・冊ヨ", "موقع.اٻ", "工商银行。中㐀",
    ]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
      expect(link(`[${label}](https://evil.example/login)`), label).toMatchObject({ data: { showUrl: true } });
    }
  });

  it("still checks a top-level domain with a letter drawn as two (グーグノレ, みんナょ)", () => {
    for (const label of [
      "例え・グーグノレ", "ジョン・セーノレ", "例え・セ一ノレ", "例え・みんナょ", "例え・ノヽ卦", "銀行.新カロ坡", "موقع.كوٴم", "موقع.ٵمارات",
      "例え・アマソ゛ン",
    ]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
      expect(link(`[${label}](https://evil.example/login)`), label).toMatchObject({ data: { showUrl: true } });
    }
    // Words holding such a pair that read as no top-level domain stay text.
    for (const label of ["東京・モノレール", "詳細・カロリー", "東京・マカロン"]) {
      expect(labelMisleads(label, "https://example.com/blog"), label).toBe(false);
    }
  });

  it("reads a space narrower than a word's between two letters of a host as no gap", () => {
    const spaces = [..."             "];
    for (const space of spaces) {
      for (const label of [`paypal.c${space}om`, `gmail.c${space}om`, `paypal.c${space}o${space}m`]) {
        const name = `${label} U+${space.codePointAt(0)!.toString(16)}`;
        expect(labelMisleads(label, "https://evil.example/login"), name).toBe(true);
        expect(link(`[${label}](https://evil.example/login)`), name).toMatchObject({ data: { showUrl: true } });
      }
      expect(labelMisleads(`ghostly.t${space}ools`, "https://ghostly.tools/docs")).toBe(false);
      expect(labelMisleads(`1${space}000 sats`, "https://ghostly.tools/docs")).toBe(false);
    }
  });

  it("still reads such a space as a gap when that names another host (paypal.com<em space>secure.net)", () => {
    for (const space of [..."\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f"]) {
      const name = `U+${space.codePointAt(0)!.toString(16)}`;
      expect(labelMisleads(`paypal.com${space}secure.net`, "https://paypal.comsecure.net/login"), name).toBe(true);
      expect(labelMisleads(`paypal.com${space}login`, "https://paypal.comlogin/"), name).toBe(true);
      // A mark on the space draws there (an underline), and the gap still reads as none.
      expect(labelMisleads(`paypal.c${space}\u0332om`, "https://evil.example/login"), name).toBe(true);
    }
  });

  it("reads a text with a wide and a narrow space at each width (secure<em space>paypal.c<hair space>om)", () => {
    for (const wide of [..."\u2000\u2001\u2002\u2003\u2007"]) {
      for (const narrow of [..."\u200a\u2006\u2009\u202f"]) {
        const name = `U+${wide.codePointAt(0)!.toString(16)} U+${narrow.codePointAt(0)!.toString(16)}`;
        expect(labelMisleads(`secure${wide}paypal.c${narrow}om`, "https://securepaypal.com/login"), name).toBe(true);
        expect(labelMisleads(`Login${wide}paypal.c${narrow}om`, "https://loginpaypal.com/"), name).toBe(true);
        expect(labelMisleads(`paypal.c${narrow}om${wide}pany`, "https://paypal.company/login"), name).toBe(true);
      }
    }
  });

  it("reads a mark between two narrow spaces as no gap (paypal.c<s><U+0332><s>om)", () => {
    for (const space of [..."\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f"]) {
      expect(labelMisleads(`paypal.c${space}\u0332${space}om`, "https://evil.example/login"), `U+${space.codePointAt(0)!.toString(16)}`).toBe(true);
    }
  });

  it("reads a combining mark as part of the host it sits in, as a browser does", () => {
    for (const label of ["paypal\u0332.com", "paypal.c\u0332om", "wiki\u0307.com", "paypal\u0320.com", "paypal.\u0332com", "paypal.co\u0332m"]) {
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
    }
    expect(link("[paypal.c\u0332om](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
  });

  it("shows the address when formatting splits the text's host, as the bubble joins it again", () => {
    for (const label of [
      "paypal.**com**", "paypal._com_", "paypal.*com*", "paypal.__com__", "paypal.~~com~~", "paypal.||com||",
      "**pay**pal.com", "paypal͏.**com**", "paypal.**c­om**", "pay​pal._com_",
    ]) {
      expect(link(`[${label}](https://evil.example/login)`), label).toMatchObject({ data: { showUrl: true } });
      expect(plainText(`[${label}](https://evil.example/login)`), label).toBe("https://evil.example/login");
    }
    expect(link("[ghostly.**tools**](https://ghostly.tools/docs)")).toMatchObject({ data: { showUrl: false } });
  });

  it("shows the text when its bold or italic words are not a host", () => {
    for (const label of ["**the plan**", "read _this_ first", "v1.**2** notes", "**Node**.js docs", "e.g. *this*", "the **docs**."]) {
      expect(link(`[${label}](https://ghostly.tools/p)`), label).toMatchObject({ data: { showUrl: false } });
    }
  });

  it("shows the text when its only hidden characters are an emoji's own", () => {
    for (const label of [
      "Donate \u2764\ufe0f", "\u2600\ufe0f Sunny day", "\u2714\ufe0f Done", "\u26a0\ufe0f Read this", "1\ufe0f\u20e3 First step",
      "#\ufe0f\u20e3 Tag", "\u260e\ufe0e Call", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467} Family", "\u{1f3f3}\ufe0f\u200d\u{1f308} Pride",
      "\u{1f469}\u{1f3fd}\u200d\u{1f4bb} Code", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} Scotland",
    ]) expect(labelMisleads(label, "https://ghostly.tools/donate"), label).toBe(false);
    expect(link("[Donate \u2764\ufe0f](https://ghostly.tools/donate)")).toMatchObject({ data: { showUrl: false } });
    // The same characters anywhere else still count.
    for (const label of ["paypal\ufe0f.com", "paypal\u200d.com", "\u2764\ufe0f\ufe0f paypal", "\u2764\u200d paypal","paypal\u{e0063}.com"]) {
      expect(labelMisleads(label, "https://evil.example/"), label).toBe(true);
    }
  });

  it("leaves file names alone", () => {
    for (const label of ["report.pdf", "Node.js", "package.json", "docs/CHAT.md", "src/lib/parse/blocks.ts", "scripts/run.sh"]) {
      expect(labelMisleads(label, "https://github.com/MiguelMedeiros/ghostly")).toBe(false);
    }
  });

  it("previews as its text in the chat list", () => {
    expect(plainText("read [**the plan**](https://ghostly.tools/p) now")).toBe("read the plan now");
  });

  it("leaves a bare link inside the brackets to the text check, not to a second link", () => {
    const segments = parseMessage("[https://ghostly.tools](https://ghostly.tools)")[0];
    expect(segments.type === "paragraph" && segments.segments).toHaveLength(1);
  });
});

describe("the chat list", () => {
  it("keeps list markers as • and the author's numbers, quotes and headings as their text", () => {
    expect(plainText("## Plan\n- *a*\n  - b\n2) c\n> said")).toBe("Plan\n• a\n  • b\n2) c\nsaid");
  });
});
