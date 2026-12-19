import { describe, expect, it } from "vitest";
import { LINK_PREVIEW_LIMITS, canonicalUrl, linkEnd, linksIn, parseLinkPreview, previewImageSize, sanitizePreviewImage, uriEnd, type LinkPreview } from "../src/linkPreview";
import { MAX_PAIRED_MESSAGE_FRAME, pairedMessageFrame } from "../src/ghostlink";
// covers: chat.link-preview.wire

/** Just enough JPEG for its header: SOI, a baseline frame header, then scan data padded to `padding` bytes. */
function jpeg(width: number, height: number, padding = 0): string {
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const bytes = [0xff, 0xd8, ...sof, 0xff, 0xda, 0x00, 0x02, ...new Array(padding).fill(0), 0xff, 0xd9];
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return "data:image/jpeg;base64," + btoa(binary);
}

describe("canonicalUrl", () => {
  it("drops tracking parameters and keeps the others as written", () => {
    expect(canonicalUrl("https://news.example/a?utm_source=x&id=7&utm_medium=y&fbclid=abc#top")).toBe("https://news.example/a?id=7#top");
    expect(canonicalUrl("https://youtu.be/dQw4w9WgXcQ?si=share123")).toBe("https://youtu.be/dQw4w9WgXcQ");
    expect(canonicalUrl("https://x.example/?q=a%20b&GCLID=1&page=2")).toBe("https://x.example/?q=a%20b&page=2");
    expect(canonicalUrl("https://Example.COM/Path")).toBe("https://example.com/Path");
  });

  it("names only http(s) links without credentials", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://x.example/", "https://user:pw@x.example/", "not a url", `https://x.example/${"a".repeat(5000)}`])
      expect(canonicalUrl(bad), bad.slice(0, 30)).toBeNull();
  });
});

describe("linksIn", () => {
  it("finds a link whose scheme a phone's keyboard capitalized, as the bubble does", () => {
    expect(linksIn("Https://a.example/x and HTTP://b.example/y")).toEqual(["Https://a.example/x", "HTTP://b.example/y"]);
  });

  it("finds the links of a text as the bubble ends them", () => {
    expect(linksIn("see (https://a.example/x), and https://b.example/y.")).toEqual(["https://a.example/x", "https://b.example/y"]);
    expect(linksIn("no links here")).toEqual([]);
    // An emoji typed right after a link was previewed as part of it ("…/a%F0%9F%94%A5").
    expect(linksIn("olha https://a.example/x🔥 e https://b.example/y!👍🏽")).toEqual(["https://a.example/x", "https://b.example/y"]);
    // A direction mark typed after a link was previewed as part of it ("…/x%E2%80%8F").
    expect(linksIn("\u0632\u0648\u0631\u0648\u0627 https://a.example/x\u200f. https://b.example/y\u200e")).toEqual(["https://a.example/x", "https://b.example/y"]);
    // A keycap or a soft hyphen after it too ("…/y3", "…/z%C2%AD").
    expect(linksIn("https://a.example/y3\ufe0f\u20e3 https://b.example/z\u00ad")).toEqual(["https://a.example/y", "https://b.example/z"]);
  });

  // The preview was fetched from /a%E3%80%82, a page the person never linked.
  it("ends a link at a Chinese, Japanese or Arabic sentence's punctuation, as the bubble does", () => {
    expect(linksIn("見て https://a.example/x。看 https://b.example/y，好")).toEqual(["https://a.example/x", "https://b.example/y"]);
    expect(linksIn("هل رأيت https://a.example/x؟ «https://b.example/y»")).toEqual(["https://a.example/x", "https://b.example/y"]);
  });

  // The closing quote stayed in the link: the bubble opened and the preview fetched "…/a%E2%80%9C".
  it("ends a link before a German, Czech or Danish closing quote", () => {
    for (const [open, close] of [["„", "“"], ["‚", "‘"], ["»", "«"], ["›", "‹"], ["‹", "›"]])
      expect(linksIn(`Lies ${open}https://x.example/a${close}.`), close).toEqual(["https://x.example/a"]);
  });

  // A word right after the closing quote kept the quote in the link: the bubble opened and the preview fetched
  // "…/a%E2%80%9D%E5%90%8E".
  it("ends a link at a closing quote it did not open, with a word right after it", () => {
    expect(linksIn("打开“https://x.example/a”后看看")).toEqual(["https://x.example/a"]);
    expect(linksIn("انظر «https://x.example/a»وشاهد")).toEqual(["https://x.example/a"]);
    // A quote the link opens is its own.
    expect(linksIn("https://x.example/?q=“a”b https://x.example/«a»b")).toEqual(["https://x.example/?q=“a”b", "https://x.example/«a»b"]);
    // Its own quote closed, the one around it still ends it.
    expect(linksIn("“https://x.example/?q=“a”b”后")).toEqual(["https://x.example/?q=“a”b"]);
    expect(linksIn("‹https://x.example/a›و")).toEqual(["https://x.example/a"]);
  });

  // The bubble drew both links; the second was never read, so it could get no preview.
  it("finds a link written right after a closing quote the first one did not open, as the bubble does", () => {
    expect(linksIn("看“https://a.example/x”和“https://b.example/y”")).toEqual(["https://a.example/x", "https://b.example/y"]);
    expect(linksIn("https://a.example/x»https://b.example/y")).toEqual(["https://a.example/x", "https://b.example/y"]);
  });

  it("leaves out a full-width full stop at a link's end", () => {
    expect(linksIn("打开 https://x.example/a．")).toEqual(["https://x.example/a"]);
  });

  // The bubble drew both links; the second was never read, so it could get no preview.
  it("finds a link written right after that punctuation with no space, as the bubble does", () => {
    expect(linksIn("見て https://a.example/x。https://b.example/y")).toEqual(["https://a.example/x", "https://b.example/y"]);
    for (const stop of ["、", "،", "؟"])
      expect(linksIn(`https://a.example/x${stop}https://b.example/y`), stop).toEqual(["https://a.example/x", "https://b.example/y"]);
    // A bare scheme before the stop is no link, and leaves the next one whole.
    expect(linksIn("https://。https://b.example/y")).toEqual(["https://b.example/y"]);
  });

  it("keeps one link where the bubble does: a path in Chinese or Japanese, a full-width full stop, a space", () => {
    expect(linksIn("見て https://ja.wikipedia.org/wiki/東京タワー")).toEqual(["https://ja.wikipedia.org/wiki/東京タワー"]);
    // \uff0e is no stop: a host can be written with it ("a．example" opens a.example), and the bubble reads on.
    expect(linksIn("https://a.example/x\uff0ehttps://b.example/y")).toEqual(["https://a.example/x\uff0ehttps://b.example/y"]);
    expect(linksIn("https://a.example/x https://b.example/y")).toEqual(["https://a.example/x", "https://b.example/y"]);
  });

  // The preview was fetched from /a~~, and its card opened it: another page than the bubble's link.
  it("leaves out the ~~ or || closing a strike or spoiler around a link, as the bubble does", () => {
    expect(linksIn("~~https://news.example/a~~ and ||https://news.example/ending||.")).toEqual(["https://news.example/a", "https://news.example/ending"]);
    expect(linksIn("https://x.example/~user/ https://x.example/a~b")).toEqual(["https://x.example/~user/", "https://x.example/a~b"]);
  });
});

describe("linkEnd and uriEnd", () => {
  // The bubble's run already stops at a closing quote its link did not open; a payment link, a draft's kept link and
  // a Lightning address are ended here alone.
  it("end at a closing quote the link did not open, and keep one it opened", () => {
    for (const close of ["”", "»", "›"]) expect(linkEnd(`https://x.example/a${close}后`), close).toBe("https://x.example/a");
    expect(linkEnd("https://x.example/?q=“a”b”后")).toBe("https://x.example/?q=“a”b");
    expect(linkEnd("https://x.example/?q=«a»b»و")).toBe("https://x.example/?q=«a»b");
    expect(uriEnd("bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.1”后")).toBe("bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.1");
  });
});

describe("sanitizePreviewImage", () => {
  it("keeps a small JPEG and refuses anything else", () => {
    const good = jpeg(320, 180);
    expect(sanitizePreviewImage(good)).toBe(good);
    for (const bad of [
      undefined, 42, "https://tracker.example/pixel.jpg",
      "data:image/png;base64," + btoa("\x89PNG\r\n\x1a\n"),
      "data:image/svg+xml;base64," + btoa("<svg onload=alert(1)>"),
      "data:image/jpeg;base64,not base64!",
      jpeg(4096, 4096), // a tiny file declaring a huge picture
      jpeg(0, 10),
      jpeg(320, 180, LINK_PREVIEW_LIMITS.imageBytes), // over the byte cap
    ]) expect(sanitizePreviewImage(bad), String(bad).slice(0, 40)).toBeUndefined();
  });
});

describe("previewImageSize", () => {
  it("reads a thumbnail's size from its header, and nothing from anything else", () => {
    expect(previewImageSize(jpeg(320, 180))).toEqual({ width: 320, height: 180 });
    expect(previewImageSize(jpeg(240, 320))).toEqual({ width: 240, height: 320 });
    for (const bad of [undefined, "https://x.example/a.jpg", "data:image/jpeg;base64,not base64!", jpeg(320, 180, LINK_PREVIEW_LIMITS.imageBytes)])
      expect(previewImageSize(bad), String(bad).slice(0, 40)).toBeUndefined();
  });
});

describe("parseLinkPreview", () => {
  const text = "look at https://news.example/story?utm_source=feed&id=9 !";
  const preview: LinkPreview = { u: "https://news.example/story?id=9", t: "A story", d: "What happened", s: "News", i: jpeg(320, 180) };

  it("keeps a preview of one of the text's links, compared without tracking parameters", () => {
    expect(parseLinkPreview(preview, text)).toEqual(preview);
    expect(parseLinkPreview({ ...preview, u: "https://news.example/story?id=9&utm_campaign=z" }, text)).toEqual(preview);
  });

  it("keeps a preview of a link written right after another one's 。, with no space", () => {
    const second = { ...preview, u: "https://b.example/y" };
    expect(parseLinkPreview(second, "見て https://a.example/x。https://b.example/y")).toEqual(second);
    // Still only a link the text has: the run's two links glued together are none of them.
    expect(parseLinkPreview({ ...preview, u: "https://a.example/x。https://b.example/y" }, "見て https://a.example/x。https://b.example/y")).toBeUndefined();
  });

  it("drops a preview whose link is not in the text, so a card never points elsewhere", () => {
    expect(parseLinkPreview({ ...preview, u: "https://bank.example/login" }, text)).toBeUndefined();
    expect(parseLinkPreview({ ...preview, u: "https://news.example/story?id=10" }, text)).toBeUndefined();
    expect(parseLinkPreview({ ...preview, u: "javascript:alert(1)" }, "javascript:alert(1)")).toBeUndefined();
  });

  it("matches a link in a strike or spoiler without the marks that close it, as the bubble shows it", () => {
    const spoiler = "||https://news.example/ending||";
    expect(parseLinkPreview({ ...preview, u: "https://news.example/ending" }, spoiler)?.u).toBe("https://news.example/ending");
    expect(parseLinkPreview({ ...preview, u: "https://news.example/ending||" }, spoiler)).toBeUndefined();
  });

  it("drops what is not an object, and a card with nothing but the link", () => {
    for (const bad of [null, "x", 3, [preview], { t: "no link" }, { u: 42 }, { u: preview.u }, { u: preview.u, s: "Only a site" }])
      expect(parseLinkPreview(bad, text)).toBeUndefined();
  });

  it("cuts long texts, flattens them to one line, and drops a bad thumbnail but keeps the rest", () => {
    const parsed = parseLinkPreview({
      ...preview, t: "T".repeat(500), d: "line one\n\n‮line\u0000two", s: 7, i: "data:image/png;base64,AAAA", extra: "ignored",
    }, text)!;
    expect(parsed.t).toHaveLength(LINK_PREVIEW_LIMITS.titleChars);
    expect(parsed.t!.endsWith("…")).toBe(true);
    expect(parsed.d).toBe("line one line two");
    expect(parsed).not.toHaveProperty("s");
    expect(parsed).not.toHaveProperty("i");
    expect(parsed).not.toHaveProperty("extra");
  });
});

describe("the paired-message frame", () => {
  const id = "A".repeat(22);
  const preview: LinkPreview = { u: "https://news.example/", t: "News", i: jpeg(320, 180, 15_000) };

  it("carries the preview as `pv`, next to the fields older apps read", () => {
    const frame = JSON.parse(pairedMessageFrame(id, 5, "https://news.example/", preview));
    expect(frame).toEqual({ t: "paired-message", id, ts: 5, m: "https://news.example/", pv: preview });
    // What an app before previews reads of it is exactly the frame it always got.
    const { t, id: fid, ts, m } = frame;
    expect(JSON.parse(pairedMessageFrame(id, 5, "https://news.example/"))).toEqual({ t, id: fid, ts, m });
    expect(parseLinkPreview(frame.pv, frame.m)).toEqual(preview);
  });

  it("leaves the preview out when the frame would pass what a session takes", () => {
    // Control characters are escaped to six characters each on the wire: 6,000 bytes of text, 36,000 in the frame.
    const long = "https://news.example/ " + "\u0001".repeat(6_000);
    const frame = pairedMessageFrame(id, 5, long, { ...preview, i: jpeg(320, 180, LINK_PREVIEW_LIMITS.imageBytes - 100) });
    expect(frame.length).toBeLessThanOrEqual(MAX_PAIRED_MESSAGE_FRAME);
    expect(JSON.parse(frame)).not.toHaveProperty("pv");
    // A 16 KiB ASCII text with the largest preview still fits.
    const full = pairedMessageFrame(id, 5, "https://news.example/ " + "a".repeat(16_000), { ...preview, i: jpeg(320, 180, LINK_PREVIEW_LIMITS.imageBytes - 100) });
    expect(JSON.parse(full)).toHaveProperty("pv");
  });
});
