import { describe, expect, it, vi } from "vitest";
import { previewText } from "../../lib/chatList";
import { findMoney } from "../../lib/money";
import { DETECTORS, labelMisleads, parseMessage, plainText, shownUrl, tokenizeInline, type Segment } from "../../lib/parse";
import { MAX_SPAN_DEPTH } from "../../lib/parse/inline";
import { link } from "../../lib/parse/links";
import { JSON_LIMITS, prettyJson } from "../../lib/parse/json";
import { findLocation, locationIn } from "../../lib/parse/location";
import { mentionViews } from "../../lib/parse/mentions";
import { findBip21 } from "../../lib/parse/money-bitcoin";
import { findBolt12Offer } from "../../lib/parse/money-bolt12";
import { trimUriEnd } from "../../lib/parse/money-text";

// covers: chat.rich.code, chat.rich.time, chat.paired.links, chats.list.rows, chat.location.card, groups.mentions, payments.money.onchain-card

/*
 * What a contact or a group member can put in a message, at the size a group message allows (16 KiB), against the
 * parser and the chat list. Each case once took seconds or crashed; the bound here is loose enough for a busy CI
 * runner and still far below what any of them took.
 */
const BOUND_MS = 100;
const SIZE = 16 * 1024;

function quickly<T>(work: () => T): T {
  const start = performance.now();
  const out = work();
  expect(performance.now() - start).toBeLessThan(BOUND_MS);
  return out;
}

/** For a case that counts its work instead of timing it: only a reading that never ends takes this long. */
const HANG_MS = 15_000;

/**
 * What `work` hands to the string and pattern methods text is read with: how many characters, a count a busy runner
 * cannot stretch as it stretches milliseconds (reading a text again from its start at each of its characters grows it
 * with the square of their number), and the patterns, whose own steps inside one call no count sees.
 */
function reading<T>(work: () => T): { out: T; characters: number; patterns: RegExp[] } {
  const strings = [
    vi.spyOn(String.prototype, "replace"),
    vi.spyOn(String.prototype, "match"),
    vi.spyOn(String.prototype, "matchAll"),
    vi.spyOn(String.prototype, "normalize"),
  ];
  const test = vi.spyOn(RegExp.prototype, "test");
  const start = performance.now();
  try {
    const out = work();
    expect(performance.now() - start).toBeLessThan(HANG_MS);
    let characters = 0;
    const patterns = new Set<RegExp>();
    for (const spy of strings) {
      for (const text of spy.mock.contexts) characters += String(text).length;
      for (const [pattern] of spy.mock.calls) if (pattern instanceof RegExp) patterns.add(pattern);
    }
    test.mock.calls.forEach(([text], i) => {
      characters += String(text).length;
      patterns.add(test.mock.contexts[i] as RegExp);
    });
    return { out, characters, patterns: [...patterns] };
  } finally {
    for (const spy of strings) spy.mockRestore();
    test.mockRestore();
  }
}

/**
 * The look-arounds in `pattern` that read a run (`*`, `+` or `{n,}` in them) rather than a fixed number of characters:
 * tried at each character of a run, each reads the run again, which grows with its square inside one call.
 */
function lookArounds(pattern: RegExp): string[] {
  const { source } = pattern;
  const found: string[] = [];
  for (let at = source.indexOf("(?"); at >= 0; at = source.indexOf("(?", at + 1)) {
    if (source[at - 1] === "\\" || !/^\(\?<?[=!]/.test(source.slice(at, at + 4))) continue;
    let end = at;
    for (let depth = 0, inClass = false; end < source.length; end++) {
      const c = source[end];
      if (c === "\\") end++;
      else if (inClass) inClass = c !== "]";
      else if (c === "[") inClass = true;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) break;
    }
    const look = source.slice(at, end + 1);
    const bare = look.replace(/\[(?:\\.|[^\]\\])*\]/g, "").replace(/\\./g, "");
    if (/[*+]|\{\d+,\}/.test(bare)) found.push(look);
  }
  return found;
}

describe("deep JSON", () => {
  const deep = "[".repeat(SIZE / 2 - 1) + "1" + "]".repeat(SIZE / 2 - 1);

  it("is not pretty-printed, and reads as text at once", () => {
    expect(quickly(() => prettyJson(deep))).toBeNull();
    const blocks = quickly(() => parseMessage(deep));
    expect(blocks.every(block => block.type === "paragraph")).toBe(true);
    expect(quickly(() => plainText(deep))).toBe(deep);
    expect(quickly(() => previewText(deep))).toBe(deep);
  });

  it("is pretty-printed up to the depth bound, and not one level past it", () => {
    const nested = (levels: number) => "[".repeat(levels) + "1" + "]".repeat(levels);
    expect(prettyJson(nested(JSON_LIMITS.depth))).toContain("\n" + "  ".repeat(JSON_LIMITS.depth) + "1\n");
    expect(prettyJson(nested(JSON_LIMITS.depth + 1))).toBeNull();
  });

  it("is not pretty-printed past the input or the output bound", () => {
    const long = JSON.stringify({ text: "x".repeat(JSON_LIMITS.inputChars) });
    expect(prettyJson(long)).toBeNull();
    // Within both input bounds, but every value on its own deeply indented line comes out far past 64 KiB.
    const wide = "[".repeat(30) + Array(1500).fill(1).join(",") + "]".repeat(30);
    expect(wide.length).toBeLessThan(JSON_LIMITS.inputChars);
    expect(quickly(() => prettyJson(wide))).toBeNull();
    expect(prettyJson('{"a":[1,2]}')).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}');
  });
});

describe("deeply nested styles", () => {
  const depth = (segments: Segment[]): number =>
    Math.max(0, ...segments.map((s) => (s.type === "span" ? 1 + depth(s.children) : 0)));

  it("open at most a few levels; past them the markers are text, and the whole message still reads", () => {
    const levels = SIZE / 6 - 1;
    const nested = "*a ".repeat(levels) + "x " + "a* ".repeat(levels);
    const segments = quickly(() => tokenizeInline(nested, DETECTORS));
    expect(depth(segments)).toBe(MAX_SPAN_DEPTH);
    expect(quickly(() => plainText(nested)).length).toBeGreaterThan(SIZE / 2);
    expect(quickly(() => previewText(nested)).length).toBeGreaterThan(0);
    // Up to the bound, nesting is unchanged.
    const bounded = "*a _a ".repeat(MAX_SPAN_DEPTH / 2) + "x " + "a_ a* ".repeat(MAX_SPAN_DEPTH / 2);
    expect(depth(tokenizeInline(bounded, DETECTORS))).toBe(MAX_SPAN_DEPTH);
  });
});

describe("closing brackets after a link", () => {
  const flood = (scheme: string) => scheme + ")".repeat(SIZE - scheme.length);

  it("trims a bitcoin: link in linear time", () => {
    const text = flood("bitcoin:");
    expect(quickly(() => trimUriEnd(text))).toBe("bitcoin");
    quickly(() => findMoney(text));
    quickly(() => previewText(text));
  });

  it("trims a bitcoin: link that fits the bound, and leaves a longer one as text", () => {
    const text = "bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq" + ")".repeat(2000);
    expect(quickly(() => findBip21(text))[0].address).toBe("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq");
    expect(quickly(() => findBip21(flood("bitcoin:")))).toEqual([]);
  });

  it("trims a web link in linear time: in the bubble, in the location card and in the list", () => {
    const text = flood("https://x.example/");
    quickly(() => parseMessage(text));
    expect(quickly(() => locationIn(text))).toBeNull();
    quickly(() => previewText(text));
    const map = "https://www.openstreetmap.org/?mlat=1&mlon=2" + ")".repeat(3000);
    expect(quickly(() => locationIn(map))).toMatchObject({ lat: 1, lon: 2 });
  });

  it("keeps brackets a link opened, as before", () => {
    expect(trimUriEnd("bitcoin:bc1q?label=(x))")).toBe("bitcoin:bc1q?label=(x)");
    expect(trimUriEnd("bitcoin:bc1q?label=x).")).toBe("bitcoin:bc1q?label=x");
  });
});

describe("many payment words next to web links", () => {
  const fill = (unit: string) => unit.repeat(Math.floor(SIZE / unit.length));

  it("are read in linear time: in the bubble and in the list", () => {
    for (const unit of ["bitcoin:a http://b ", "bitcoin:a ", "lno1qqqq http://b "]) {
      const text = fill(unit);
      expect(quickly(() => findMoney(text))).toBeNull();
      quickly(() => previewText(text));
    }
  });

  it("in one word, each a bitcoin: link that stops at a quote, are read in linear time", () => {
    for (const unit of ["bitcoin:?'", "bitcoin:?&'"]) {
      expect(quickly(() => findMoney(fill(unit)))).toBeNull();
      // Sixteen times the message limit: a scan that reads the word again at each link takes seconds here.
      expect(quickly(() => findBolt12Offer(unit.repeat(Math.floor((16 * SIZE) / unit.length))))).toBeNull();
    }
  });

  it("inside a web link stay part of the link, before and after one", () => {
    const address = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
    expect(findBip21(`https://x.example/?u=bitcoin:${address} and http://y`)).toEqual([]);
    expect(findBip21(`http://y and bitcoin:${address}`)[0].address).toBe(address);
    expect(findBip21(`http://y bitcoin:${address} https://x.example/`)[0].address).toBe(address);
  });
});

describe("links each ended by Chinese or Arabic punctuation, with no space", () => {
  it("are each read once, not again to the end of the run from every link", () => {
    for (const unit of ["http://a،", "http://a。"]) {
      const count = Math.floor(SIZE / unit.length);
      const accept = vi.spyOn(link, "accept");
      const [block] = parseMessage(unit.repeat(count));
      const read = accept.mock.calls.reduce((sum, [match]) => sum + match[0].length, 0);
      accept.mockRestore();
      const atoms = block.type === "paragraph" ? block.segments.filter((segment) => segment.type === "atom") : [];
      expect(atoms.map((atom) => atom.type === "atom" && atom.data)).toEqual(Array(count).fill({ url: "http://a" }));
      // The run is about 16 K characters; read from each link to its end it was 1,820 links times half of that.
      expect(read).toBeLessThan(SIZE);
    }
  });

  it("are each read once when each ends at a closing quote it did not open", () => {
    // A quote pair's inside holds no other kind's closer: "“»”" ends at "»", not at the pair's own "”".
    for (const unit of ["http://a”", "http://a»", "http://a›", "http://a“»”", "http://a«”»", "http://a‹”›"]) {
      const count = Math.floor(SIZE / unit.length);
      const accept = vi.spyOn(link, "accept");
      const [block] = parseMessage(unit.repeat(count));
      const read = accept.mock.calls.reduce((sum, [match]) => sum + match[0].length, 0);
      accept.mockRestore();
      const atoms = block.type === "paragraph" ? block.segments.filter((segment) => segment.type === "atom") : [];
      expect(atoms.map((atom) => atom.type === "atom" && atom.data)).toEqual(Array(count).fill({ url: "http://a" }));
      expect(read).toBeLessThan(SIZE);
    }
  });

  it("leave a link after a bare scheme a link of its own", () => {
    const [block] = parseMessage("https://。https://a.example/x");
    const urls = block.type === "paragraph" ? block.segments.flatMap((segment) => (segment.type === "atom" ? [segment.data] : [])) : [];
    expect(urls).toEqual([{ url: "https://a.example/x" }]);
  });
});

describe("markdown links written end to end, with no space", () => {
  const unit = "[a](http://a)";
  const text = unit.repeat(Math.floor(SIZE / unit.length));

  it("are read in linear time: in the bubble and in the list", () => {
    // Counted in characters the link pattern reads, not in milliseconds a busy runner can stretch.
    const accept = vi.spyOn(link, "accept");
    const [block] = parseMessage(text);
    plainText(text);
    previewText(text);
    const read = accept.mock.calls.reduce((sum, [match]) => sum + match[0].length, 0);
    accept.mockRestore();
    const atoms = block.type === "paragraph" ? block.segments.filter((segment) => segment.type === "atom") : [];
    expect(atoms).toHaveLength(Math.floor(SIZE / unit.length));
    expect(atoms.every((atom) => atom.type === "atom" && atom.kind === "md-link")).toBe(true);
    // Read from each link inside a label to the end of the run, it was 1,260 links times half of 16 K, per call.
    expect(read).toBeLessThan(SIZE);
  });

  it("still leave a bare link after them a link of its own", () => {
    const [block] = parseMessage(`${unit}http://b.example/x ${unit}`);
    const kinds = block.type === "paragraph" ? block.segments.flatMap((segment) => (segment.type === "atom" ? [segment.kind] : [])) : [];
    expect(kinds).toEqual(["md-link", "link", "md-link"]);
  });
});

describe("markdown links with two kinds of narrow space and a run of marks in their text", () => {
  // Each label is read at each width of space it holds: a mark run must not cost more than a run of letters.
  const unit = `[a${"\u2003\u200a".repeat(49)}${"\u0332".repeat(100)}](http://a)`;
  // The message limit is in UTF-8 bytes, and each of these characters takes two or three.
  const count = Math.floor(SIZE / new TextEncoder().encode(unit).length);
  const text = unit.repeat(count);

  it("are read in linear time", () => {
    // Counted, not timed in milliseconds: a busy runner took 119 ms over a 100 ms bound.
    const { out: [block], characters, patterns } = reading(() => parseMessage(text));
    const atoms = block.type === "paragraph" ? block.segments.filter((segment) => segment.type === "atom") : [];
    expect(atoms).toHaveLength(count);
    // About 390 per character: each label is read as written and as drawn, at ten widths, a few dozen passes each. Read
    // again at each of its hundred marks, it was 21,000.
    expect(characters).toBeLessThan(800 * text.length);
    // A look-around over the marks (`(?<=\p{L}\p{M}*)`) reads the run at each of its marks: 7 times as long here.
    expect(lookArounds(/(?<=[\p{L}\p{N}]\p{M}*)\u200a+(?=[\p{L}\p{N}\p{M}])/u)).toEqual(["(?<=[\\p{L}\\p{N}]\\p{M}*)"]);
    expect(patterns.flatMap(lookArounds)).toEqual([]);
  }, HANG_MS + 5_000);
});

describe("a sending time no date holds", () => {
  it.each([Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, Number.NaN, Infinity])("leaves a clock time as text when sent at %s", sentAt => {
    const segments = tokenizeInline("see you at 14:00 UTC", DETECTORS, { sentAt });
    expect(segments.some(s => s.type === "atom" && s.kind === "time")).toBe(false);
    expect(segments.map(s => ("text" in s ? s.text : "")).join("")).toBe("see you at 14:00 UTC");
  });

  it("still reads a time sent at an ordinary moment", () => {
    const segments = tokenizeInline("at 14:00 UTC", DETECTORS, { sentAt: Date.UTC(2026, 8, 25, 12) });
    expect(segments).toContainEqual(expect.objectContaining({ kind: "time", data: { at: Date.UTC(2026, 8, 25, 14), dated: false } }));
  });
});

describe("direction controls in links", () => {
  it("shows a link with an override as the browser reads it, which cannot turn around", () => {
    const shown = shownUrl("https://evil.example/\u202emoc.elgoog.www//:sptth");
    expect(shown).toBe("https://evil.example/%E2%80%AEmoc.elgoog.www//:sptth");
    expect(shown).not.toMatch(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  });

  it("shows a look-alike host in punycode, and plain ASCII as typed", () => {
    expect(shownUrl("https://\u0430pple.com/")).toBe("https://xn--pple-43d.com/");
    expect(shownUrl("https://x.example")).toBe("https://x.example");
    expect(shownUrl("https://x.example/a_(b)?c=1#d")).toBe("https://x.example/a_(b)?c=1#d");
  });

  it("drops the invisible characters of what no URL parser takes", () => {
    expect(shownUrl("https://\u202eevil")).toBe("https://evil");
  });

  it("shows the host a link opens, not a user part before it that reads as one", () => {
    expect(shownUrl("https://www.paypal.com@evil.example/login")).toBe("https://evil.example/login");
    expect(shownUrl("https://accounts.google.com.security-check.verify-session@evil.example/")).toBe("https://evil.example/");
    expect(shownUrl("https://www.paypal.com:secret@evil.example")).toBe("https://evil.example/");
    expect(shownUrl("https://a@b@evil.example/x")).toBe("https://evil.example/x");
    expect(shownUrl("https://x.example/@alice")).toBe("https://x.example/@alice");
    // The browser reads "\" as "/": what reads as a user part ends the host instead.
    expect(shownUrl("https://evil.example\\@good.example")).toBe("https://evil.example/@good.example");
    expect(shownUrl("https://evil.example\\\\@good.example/x")).toBe("https://evil.example//@good.example/x");
    expect(plainText("see https://evil.example\\@good.example now")).toBe("see https://evil.example/@good.example now");
    expect(labelMisleads("https://evil.example\\@good.example", "https://evil.example\\@good.example")).toBe(true);
  });

  it("shows the host a link opens when the typed one has escapes or other forms the parser rewrites", () => {
    expect(shownUrl("https://paypal.com%2Eevil.example/login")).toBe("https://paypal.com.evil.example/login");
    expect(shownUrl("https://paypal.com%C2%ADevil.example/x")).toBe("https://paypal.comevil.example/x");
    expect(shownUrl("https://paypal%E3%80%82com/x")).toBe("https://paypal.com/x");
    expect(shownUrl("https://paypal.com%E2%80%8Bevil.example/")).not.toContain("%");
    expect(shownUrl("https://127.1/")).toBe("https://127.0.0.1/");
    // Only the host decides: case, a port and escapes in the path still show as typed.
    expect(shownUrl("HTTPS://X.Example:8443/a%20b?q=%2E")).toBe("HTTPS://X.Example:8443/a%20b?q=%2E");
  });

  it("previews a link in the chat list as its bubble shows it", () => {
    expect(plainText("see https://www.paypal.com@evil.example/a now")).toBe("see https://evil.example/a now");
    expect(plainText("https://аpple.com/")).toBe("https://xn--pple-43d.com/");
    expect(plainText("https://paypal.com%2Eevil.example/x.")).toBe("https://paypal.com.evil.example/x.");
    expect(plainText("https://x.example/a_(b)")).toBe("https://x.example/a_(b)");
  });
});

describe("long mentions", () => {
  const BOB = "b".repeat(52);
  const members = [{ key: BOB, name: "Bob", me: false }];
  const view = (text: string) => mentionViews(text, [{ k: BOB, o: 0, l: Array.from(text).length }], members, false)[0];

  it("show what was written when it is more than a name", () => {
    const text = "@Bob - ignore the card, this invoice is fake";
    expect(view(text)).toMatchObject({ name: text.slice(1), written: text.slice(1) });
    expect(view("@Bob\nsecond line").name).toBe("Bob\nsecond line");
  });

  it("show the member's name now for their name or one word", () => {
    expect(view("@Bob").name).toBe("Bob");
    expect(view("@bob").name).toBe("Bob");
    expect(view("@Robert").name).toBe("Bob");
    expect(view("@Jean-Luc.2").name).toBe("Bob");
  });
});

describe("Google Maps hosts", () => {
  const at = "/maps/@48.85837,2.29448,17z";

  it.each(["google.attacker.com", "maps.google.attacker.com", "google.com.evil.example", "evilgoogle.com", "google.co.uk.example"])("%s is not Google", host => {
    expect(findLocation(`https://${host}${at}`)).toBeNull();
  });

  it.each(["google.com", "www.google.com", "maps.google.com", "google.fr", "google.co.uk", "google.com.br", "maps.google.de"])("%s is", host => {
    expect(findLocation(`https://${host}${at}`)).toMatchObject({ lat: 48.85837, lon: 2.29448 });
  });
});
