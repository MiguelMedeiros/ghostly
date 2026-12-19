import { act, screen, waitFor, within, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { MessageInput } from "../../components/MessageInput";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { SharePicker } from "../../pages/SharePicker";
import { SEARCH_STATUS_SETTLE_MS } from "../../components/ui/SearchStatus";
import { groupChat } from "../../lib/chatMute";
import { incomingShare, receiveShare, resetIncomingShare, sendShareTo, sharePreview, shareText, takeShareFor, type IncomingShare, peekShareFor } from "../../lib/incomingShare";
import { saveSession, setSessionDraft } from "../../lib/storage";
import { linkEnd, parseMessage, plainText, type Block, type Segment } from "../../lib/parse";
import type { ChatSession } from "../../lib/types";
import type { Language } from "../../lib/settings";
import { engineState, fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import type { GroupMemberView, StoredMessage } from "@ghostly/browser/shared/types";
import { Chat } from "../../pages/Chat";
import { GroupChat } from "../../pages/GroupChat";

vi.unmock("@ghostly/browser/platform/sync");
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));
// The real one, counted: the picker reads a share's text (up to 64 MiB) once, not on each letter typed in its search.
vi.mock("../../lib/incomingShare", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/incomingShare")>();
  return { ...real, sharePreview: vi.fn(real.sharePreview) };
});

// covers: app.pwa.share-target
describe("a share into the app", () => {
  const share = (patch: Partial<IncomingShare> = {}): IncomingShare => ({ title: "", text: "", url: "", files: [], ...patch });
  const file = (name = "ghost.txt") => new File(["boo"], name, { type: "text/plain" });

  beforeEach(() => {
    resetIncomingShare();
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => resetIncomingShare());

  describe("the text a share puts in the draft", () => {
    it("its text, and its link where the text does not carry it already", () => {
      expect(shareText(share({ text: "Look", url: "https://a.example" }))).toBe("Look\nhttps://a.example");
      expect(shareText(share({ text: "Look at https://a.example", url: "https://a.example" }))).toBe("Look at https://a.example");
      expect(shareText(share({ url: "https://a.example", title: "A page" }))).toBe("https://a.example");
      expect(shareText(share({ title: "Only a title" }))).toBe("Only a title");
      expect(shareText(share())).toBe("");
    });

    it("its link is kept when the text carries only a longer address that starts with it", () => {
      expect(shareText(share({ text: "Compare with https://example.com/page2", url: "https://example.com/page" })))
        .toBe("Compare with https://example.com/page2\nhttps://example.com/page");
      expect(shareText(share({ text: "See https://x.example/?u=https://a.example", url: "https://a.example" })))
        .toBe("See https://x.example/?u=https://a.example\nhttps://a.example");
      // Nor right after a quote or bracket inside that longer address: the bubble draws only the first link there.
      for (const text of ["See https://r.example/(https://a.example/p)", "See HTTPS://R.EXAMPLE/«https://a.example/p"]) {
        expect(shareText(share({ text, url: "https://a.example/p" }))).toBe(`${text}\nhttps://a.example/p`);
      }
      expect(shareText(share({ text: "See https://r.example/«https://a.example/Bücher", url: "https://a.example/B%C3%BCcher" })))
        .toBe("See https://r.example/«https://a.example/Bücher\nhttps://a.example/B%C3%BCcher");
      // But a markdown link, a code span or a closing quote the earlier address did not open ends it before the link:
      // the bubble draws the link on its own.
      for (const text of ["[docs](https://r.example/)(https://a.example/p)", "`https://r.example/`(https://a.example/p)", "See `see https://r.example/`»https://a.example/p", "https://r.example/»https://a.example/p", "See https://r.example/”https://a.example/p"]) {
        expect(shareText(share({ text, url: "https://a.example/p" }))).toBe(text);
      }
      // A backtick that closes no code span ends nothing.
      expect(shareText(share({ text: "https://r.example/`(https://a.example/p)", url: "https://a.example/p" })))
        .toBe("https://r.example/`(https://a.example/p)\nhttps://a.example/p");
      // A link of its own after another one's sentence is still found; after a run too long to read back, it goes in once more.
      expect(shareText(share({ text: "See https://r.example. »https://a.example/p«", url: "https://a.example/p" }))).toBe("See https://r.example. »https://a.example/p«");
      expect(shareText(share({ text: `${"»".repeat(5000)}https://a.example/p`, url: "https://a.example/p" })))
        .toBe(`${"»".repeat(5000)}https://a.example/p\nhttps://a.example/p`);
      // The link as the text's own, with the punctuation or bracket a sentence puts around it, is not repeated.
      expect(shareText(share({ text: "Look at https://a.example/p.", url: "https://a.example/p" }))).toBe("Look at https://a.example/p.");
      expect(shareText(share({ text: "Look (https://a.example/p)", url: "https://a.example/p" }))).toBe("Look (https://a.example/p)");
      expect(shareText(share({ text: "https://a.example/p\nvia app", url: "https://a.example/p" }))).toBe("https://a.example/p\nvia app");
      // Nor in a language's own quotes: »…« and ›…‹ open on a closing quote.
      for (const text of ["Lies „https://a.example/p“.", "Lies ‚https://a.example/p‘.", "Lies »https://a.example/p«.", "Lies ›https://a.example/p‹.", "Lire ‹https://a.example/p›."]) {
        expect(shareText(share({ text, url: "https://a.example/p" }))).toBe(text);
      }
    });

    it("its link is kept when the text only mentions it inside code or another markdown link's label", () => {
      const url = "https://a.example/p";
      for (const text of [
        "Run `curl https://a.example/p --head`",
        "`(https://a.example/p)`",
        "`` https://a.example/p ``",
        "`[docs](https://a.example/p)`",
        "Example:\n```\nhttps://a.example/p\n```",
        "Example:\n```sh\ncurl https://a.example/p\n```",
        "```https://a.example/p\nbody\n```",
        "[See https://a.example/p here](https://r.example/)",
        "[https://a.example/p](https://r.example/)",
      ]) {
        expect(shareText(share({ text, url })), text).toBe(`${text}\n${url}`);
      }
      // Also when the text writes it as typed and the url is escaped.
      expect(shareText(share({ text: "Run `curl https://a.example/Bücher`", url: "https://a.example/B%C3%BCcher" })))
        .toBe("Run `curl https://a.example/Bücher`\nhttps://a.example/B%C3%BCcher");
      expect(shareText(share({ text: "[See https://a.example/Bücher](https://r.example/)", url: "https://a.example/B%C3%BCcher" })))
        .toBe("[See https://a.example/Bücher](https://r.example/)\nhttps://a.example/B%C3%BCcher");
      // When the bubble does draw a link to that address (after code, as a markdown link's own target, or in an unclosed fence), it is not repeated.
      for (const text of [
        "See `code` and https://a.example/p",
        "See `x` *https://a.example/p*",
        "[Read this](https://a.example/p)",
        "[https://a.example/p](https://a.example/p)",
        "[See https://r.example/](https://a.example/p)",
        "```\nhttps://a.example/p\n```\nSee https://a.example/p",
        "```\nhttps://a.example/p",
      ]) {
        expect(shareText(share({ text, url })), text).toBe(text);
      }
      // Megabytes of fences stay bounded too (any website can post a share).
      const started = performance.now();
      const fenced = `${"```\na\n```\n".repeat(200_000)}${url}`;
      expect(shareText(share({ text: fenced, url })).endsWith(`\n${url}`)).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    it("its link ending in a period or ! is not added again after a markdown link to it", () => {
      // A markdown link's target keeps its last character, which a bare link in a sentence leaves out.
      for (const url of ["https://en.wikipedia.org/wiki/Washington,_D.C.", "https://en.wikipedia.org/wiki/Yahoo!"]) {
        const text = `[Read this](${url})`;
        expect(shareText(share({ text, url })), url).toBe(text);
      }
      // A markdown link to the address without it is another page.
      expect(shareText(share({ text: "[Read this](https://a.example/p)", url: "https://a.example/p." })))
        .toBe("[Read this](https://a.example/p)\nhttps://a.example/p.");
    });

    it("its link is kept when the text is JSON the bubble draws whole as one code block, with no link in it", () => {
      const url = "https://a.example/p";
      /** The addresses the bubble draws as links. */
      const links = (text: string): string[] => {
        const found: string[] = [];
        const walk = (segments: Segment[]) => segments.forEach((segment) => {
          if (segment.type === "span") walk(segment.children);
          else if (segment.type === "atom" && (segment.kind === "link" || segment.kind === "md-link")) found.push((segment.data as { url: string }).url);
        });
        const block = (b: Block): void => {
          if (b.type === "paragraph" || b.type === "heading") walk(b.segments);
          else if (b.type === "quote") b.blocks.forEach(block);
          else if (b.type === "list") b.items.forEach((item) => { walk(item.segments); item.children.forEach(block); });
        };
        parseMessage(text).forEach(block);
        return found;
      };
      for (const text of [
        `{"link": "${url}"}`,
        `["${url}"]`,
        `{\n  "title": "A page",\n  "links": ["https://r.example/", "${url}"]\n}`,
        `[{"url": "${url}"}, 2]`,
      ]) {
        expect(parseMessage(text).map((b) => b.type), text).toEqual(["codeblock"]);
        const draft = shareText(share({ text, url }));
        expect(draft, text).toBe(`${text}\n${url}`);
        // The bubble now draws the shared link, and the JSON as it was written.
        expect(links(draft), text).toContain(url);
        expect(plainText(draft), text).toContain(text.split("\n")[0]);
      }
      // JSON too large for the bubble to lay out is drawn as written, links and all: a link of its own there is not repeated.
      const large = `{"pad": "${"x".repeat(5000)}", "link": "${url}"}`;
      expect(parseMessage(large).map((b) => b.type)).not.toContain("codeblock");
      expect(links(large)).toContain(url);
      expect(shareText(share({ text: large, url }))).toBe(large);
      // Nor is it in what only looks like JSON, which the bubble draws as text.
      for (const text of [`See {"link": "${url}"}`, `{"link": "${url}"} via app`, `{link: ${url} }`]) {
        expect(parseMessage(text).map((b) => b.type), text).not.toContain("codeblock");
        expect(links(text), text).toContain(url);
        expect(shareText(share({ text, url })), text).toBe(text);
      }
      // A JSON text shared with no url is left as it is.
      expect(shareText(share({ text: `{"link": "${url}"}` }))).toBe(`{"link": "${url}"}`);
    });

    it("its link is not repeated when the text carries it between CJK or Arabic punctuation, which no address holds", () => {
      const url = "https://a.example/p";
      // Also right after another link's 。 or ، (no space), which the bubble reads as a link of its own since #8104.
      for (const text of [`链接：${url}`, `記事、${url}。`, `見て ${url}。${"とても面白い記事です".repeat(10)}`, `رابط،${url}؟ ${"ممتاز".repeat(20)}`, `看 https://b.example/x。${url}`, `رابط https://b.example/x،${url}`]) {
        expect(shareText(share({ text, url }))).toBe(text);
      }
      // A longer address after the punctuation still does not carry it.
      expect(shareText(share({ text: `链接：${url}2`, url }))).toBe(`链接：${url}2\n${url}`);
    });

    /** How many times the bubble draws a link to `url`'s address from `text` (the address as the browser reads it). */
    const drawn = (text: string, url: string): number => {
      const address = (link: string) => { try { return new URL(link).href; } catch { return link; } };
      const own = address(linkEnd(url));
      let count = 0;
      const walk = (segments: Segment[]) => segments.forEach((segment) => {
        if (segment.type === "span") walk(segment.children);
        else if (segment.type === "atom" && (segment.kind === "link" || segment.kind === "md-link")
          && address((segment.data as { url: string }).url) === own) count += 1;
      });
      const block = (b: Block): void => {
        if (b.type === "paragraph" || b.type === "heading") walk(b.segments);
        else if (b.type === "quote") b.blocks.forEach(block);
        else if (b.type === "list") b.items.forEach((item) => { walk(item.segments); item.children.forEach(block); });
      };
      parseMessage(text).forEach(block);
      return count;
    };

    it("its link is not repeated when the bubble draws it right after a direction mark, a colon, an arrow or other punctuation", () => {
      const url = "https://a.example/p";
      // A right-to-left sentence isolates a Latin link (U+2066…U+2069) or marks its direction (U+200E, U+200F, U+061C).
      const texts = [
        `رابط: \u2066${url}\u2069`, `رابط: \u2067${url}\u2069`, `رابط: \u2068${url}\u2069`, `اقرأ \u2066${url}\u2069 الآن`,
        `رابط: \u200e${url}`, `رابط: \u200f${url}`, `رابط: \u061c${url}`, `رابط:\u2066${url}\u2069`,
        `Link:${url}`, `URL:${url}`, `Read more→${url}`, `Look x/${url}`, `Look\u200b${url}`, `Look\u2060${url}`, `Look \`${url}`,
        ...["—", "–", "•", "·", ";", ",", "!", "?", "@", "=", "+", "&", "%"].map((mark) => `See${mark}${url}`),
      ];
      for (const text of texts) {
        expect(drawn(text, url), text).toBe(1);
        expect(shareText(share({ text, url })), text).toBe(text);
      }
      // The same as the browser writes it, or a site's root without its "/".
      expect(shareText(share({ text: "رابط: \u2066https://a.example/Bücher\u2069", url: "https://a.example/B%C3%BCcher" })))
        .toBe("رابط: \u2066https://a.example/Bücher\u2069");
      expect(shareText(share({ text: "Link:HTTPS://A.EXAMPLE", url: "https://a.example/" }))).toBe("Link:HTTPS://A.EXAMPLE");
      // On a line too long to read whole, too, unless a code span may run across what is read.
      const long = `${"word ".repeat(2000)}رابط: \u2066${url}\u2069 ${"word ".repeat(2000)}`.trim();
      expect(drawn(long, url)).toBe(1);
      expect(shareText(share({ text: long, url }))).toBe(long);
      const coded = `\`${"word ".repeat(2000)}Link:${url}\``;
      expect(drawn(coded, url)).toBe(0);
      expect(shareText(share({ text: coded, url }))).toBe(`${coded}\n${url}`);
      // Where the bubble draws something else there, the link still goes in: inside another address, a long word of
      // letters and digits it draws as one block, a code span or another link's label.
      for (const text of [
        `See https://r.example/x/${url}`, `See https://r.example/?u=\u2066${url}`, `${"A".repeat(80)}${url}`,
        `Run \`curl\u2066${url}\``, `[See:${url}](https://r.example/)`, `\`\`\`\na\n\`\`\`x\`\`\` ${url} \`\`\``,
      ]) {
        expect(drawn(text, url), text).toBe(0);
        expect(shareText(share({ text, url })), text).toBe(`${text}\n${url}`);
      }
    });

    it("its link goes in the draft once, whatever the text around it: once from the text where the bubble draws it there, once added where not", () => {
      // Differential: a few thousand texts built from what stands around a link, each against the bubble's own parser.
      let seed = 10686;
      const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
      const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
      const urls = ["https://a.example/p", "https://a.example/", "https://a.example", "https://a.example/p?q=1", "https://a.example/p_(x)"];
      const spell = (url: string) => pick([url, url.replace("https://a.example", "HTTPS://A.EXAMPLE"), url.endsWith("/") ? url.slice(0, -1) : /^https:\/\/[^/]+$/.test(url) ? `${url}/` : url]);
      const before = [
        "", " ", "Look ", "رابط: ", "看：", "\u2066", "\u2067", "\u2068", "\u2069", "\u200e", "\u200f", "\u061c", "\u200b", "\u2060",
        ":", "Link:", "→", "—", "–", "•", "·", ";", ",", "!", "?", "@", "=", "+", "&", "%", "`", "``", "[", "[x](", "[x y ", "](",
        "*", "**", "_", "~~", "||", "<", "(", "«", "»", "„", "\"", "'", "> ", "- ", "1. ", "# ", "\n", "```\n", "```js\n", "x/", "x",
        "https://r.example/", "https://r.example/?u=", "https://r.example ", "bitcoin:", "A".repeat(80), "。", "،", "`x` ", "12:30",
        "```\na\n```x``` ", "```\na\n``` ",
      ];
      const after = [
        "", " ", "\u2069", "\u200f", ".", ",", ")", "`", "``", "*", "**", "_", "~~", "||", ">", "](https://r.example/)", "]", "2", "/x",
        "。", "?", "!", "»", "«", "\"", " via app", "\n", "\n```", "```", " ```", ":", "x",
      ];
      let carried = 0;
      let added = 0;
      for (let i = 0; i < 3000; i += 1) {
        const url = pick(urls);
        const text = `${pick(before)}${pick(before)}${spell(url)}${pick(after)}${pick(after)}`.trim();
        const shown = drawn(text, url);
        const draft = shareText(share({ text, url }));
        expect(draft, JSON.stringify({ text, url })).toBe(shown ? text : `${text}\n${url}`);
        expect(drawn(draft, url), JSON.stringify({ text, url })).toBe(Math.max(1, shown));
        if (shown) carried += 1;
        else added += 1;
      }
      // Both sides are exercised.
      expect(carried).toBeGreaterThan(1000);
      expect(added).toBeGreaterThan(300);
    });

    it("its link is not repeated when the text carries it in a bold, italic, strike or spoiler marker, or in < >", () => {
      const url = "https://a.example/p";
      // The bubble draws each as that link (`linkEnd` leaves the closing marker out): a second copy was put under it.
      for (const text of [`Read *${url}*`, `Read **${url}**`, `Read _${url}_`, `Read ~~${url}~~`, `Read ||${url}||`, `Read <${url}>`]) {
        expect(shareText(share({ text, url }))).toBe(text);
      }
      // A longer address in a marker still does not carry it.
      expect(shareText(share({ text: `Read *${url}2*`, url }))).toBe(`Read *${url}2*\n${url}`);
      // Nor does another address that holds it right after one of them: the bubble draws only that address.
      for (const mark of ["_", "*", "~~", "||", "<"]) {
        const text = `Go https://r.example/x${mark}${url}`;
        expect(shareText(share({ text, url }))).toBe(`${text}\n${url}`);
      }
    });

    it("its link is not repeated when the text's differs only by a site's closing '/' or the scheme and host's case", () => {
      expect(shareText(share({ text: "Check this https://x.example", url: "https://x.example/" }))).toBe("Check this https://x.example");
      expect(shareText(share({ text: "Check this https://x.example/.", url: "https://x.example" }))).toBe("Check this https://x.example/.");
      expect(shareText(share({ text: "HTTPS://X.EXAMPLE/a", url: "https://x.example/a" }))).toBe("HTTPS://X.EXAMPLE/a");
      expect(shareText(share({ text: "Look https://x.example/ab", url: "https://x.example/a" }))).toBe("Look https://x.example/ab\nhttps://x.example/a");
      // The path's case is the page's own.
      expect(shareText(share({ text: "Look https://x.example/A", url: "https://x.example/a" }))).toBe("Look https://x.example/A\nhttps://x.example/a");
      // What is no web address is compared as typed.
      expect(shareText(share({ text: "Code: GHOST-42 here", url: "ghost-42" }))).toBe("Code: GHOST-42 here\nghost-42");
      expect(shareText(share({ text: "Code: ghost-42 here", url: "ghost-42" }))).toBe("Code: ghost-42 here");
    });

    it("its link is not repeated when a capital Σ ends a word of it, whatever else the text holds", () => {
      // Lowered alone, the link's last Σ is a final "ς"; in a text with an "İ" it was lowered one letter at a time ("σ").
      const url = "https://a.example/ΟΔΟΣ";
      for (const text of [`İzmir ${url}`, `${url} İzmir`, `İzmir ${url}.`, `İzmir (${url})`, `İzmir *${url}*`, `Ζ ${url}`]) {
        expect(shareText(share({ text, url }))).toBe(text);
      }
      expect(shareText(share({ text: "İzmir https://a.example/ΑΣ/x", url: "https://a.example/ΑΣ/x" }))).toBe("İzmir https://a.example/ΑΣ/x");
      // In the host, which is read in any case.
      expect(shareText(share({ text: "Look HTTPS://ΟΔΟΣ", url: "https://οδοσ" }))).toBe("Look HTTPS://ΟΔΟΣ");
      expect(shareText(share({ text: "İzmir https://οδοσ", url: "https://ΟΔΟΣ/" }))).toBe("İzmir https://οδοσ");
      // A final ς is another letter: in the path, or in the host, it is another page.
      expect(shareText(share({ text: "Look https://a.example/ΟΔΟς", url }))).toBe(`Look https://a.example/ΟΔΟς\n${url}`);
      expect(shareText(share({ text: `Look ${url}`, url: "https://a.example/ΟΔΟς" }))).toBe(`Look ${url}\nhttps://a.example/ΟΔΟς`);
      expect(shareText(share({ text: "İzmir https://a.example/οδοσ", url: "https://a.example/οδος" })))
        .toBe("İzmir https://a.example/οδοσ\nhttps://a.example/οδος");
      expect(shareText(share({ text: "Look https://οδος/", url: "https://ΟΔΟΣ/" }))).toBe("Look https://οδος/\nhttps://ΟΔΟΣ/");
    });

    it("its link's host is compared as the browser reads it, in the scripts whose case is not plain", () => {
      const same: [string, string][] = [
        ["İzmir HTTPS://ΟΔΟΣ.EXAMPLE/p", "https://οδοσ.example/p"],
        ["Look https://ıstanbul.example/p", "https://ıstanbul.example/p"],
        ["Look HTTPS://İSTANBUL.EXAMPLE/p", "https://İstanbul.example/p"],
        ["Look HTTPS://I\u0307.EXAMPLE/p", "https://i\u0307.example/p"],
        ["Look HTTPS://ﬁ.EXAMPLE/p", "https://ﬁ.example/p"],
        ["Look https://Ꭰ.example/p", "https://ꭰ.example/p"],
        ["İzmir https://ꭰ.example/p", "https://Ꭰ.example/p"],
        ["Look https://Ა.example/p", "https://ა.example/p"],
        ["İzmir https://ა.example/p", "https://Ა.example/p"],
        ["İzmir HTTPS://𐐀.EXAMPLE/p", "https://𐐨.example/p"],
      ];
      for (const [text, url] of same) expect(shareText(share({ text, url }))).toBe(text);
      // Another host or page as the browser reads it: a path's "ẞ" is not "ß"; "I" is "i", not "ı".
      const other: [string, string][] = [
        ["Look https://a.example/STRAẞE", "https://a.example/STRAßE"],
        ["Look HTTPS://ISTANBUL.EXAMPLE/p", "https://ıstanbul.example/p"],
        ["Look https://a.example/e\u0301", "https://a.example/é"],
      ];
      for (const [text, url] of other) expect(shareText(share({ text, url }))).toBe(`${text}\n${url}`);
    });

    it("its link is not repeated when the text spells it as typed and the url as the browser writes it", () => {
      // A page's share sends its url encoded: the draft read "Look …/Bücher\n…/B%C3%BCcher".
      const same: [string, string][] = [
        ["Look https://de.example/wiki/Bücher", "https://de.example/wiki/B%C3%BCcher"],
        ["Look https://de.example/wiki/B%C3%BCcher.", "https://de.example/wiki/Bücher"],
        ["Look https://bücher.example/p", "https://xn--bcher-kva.example/p"],
        ["Look (https://a.example:443/p)", "https://a.example/p"],
        // Some sites write escapes in small letters: the same "é".
        ["Look https://a.example/café", "https://a.example/caf%c3%a9"],
        ["Look https://a.example/caf%C3%A9", "https://a.example/caf%c3%a9"],
        ["Look https://a.example/caf%c3%a9", "https://a.example/café"],
        [`${"x/https://a.example/q ".repeat(40)}see https://a.example/Bücher`, "https://a.example/B%C3%BCcher"],
      ];
      for (const [text, url] of same) expect(shareText(share({ text, url })), url).toBe(text);
      // Inside a longer address, or another page, it is not the link.
      expect(shareText(share({ text: "Look https://a.example/Bücher2", url: "https://a.example/B%C3%BCcher" })))
        .toBe("Look https://a.example/Bücher2\nhttps://a.example/B%C3%BCcher");
      expect(shareText(share({ text: "Look https://r.example/x/https://a.example/Bücher", url: "https://a.example/B%C3%BCcher" })))
        .toBe("Look https://r.example/x/https://a.example/Bücher\nhttps://a.example/B%C3%BCcher");
      // After a word with no address in it, the bubble draws it as a link of its own.
      expect(shareText(share({ text: "Look x/https://a.example/Bücher", url: "https://a.example/B%C3%BCcher" })))
        .toBe("Look x/https://a.example/Bücher");
      // Only the first 64 web links are read (any website can post a share).
      const started = performance.now();
      const many = `${"https://a.example/x ".repeat(200_000)}https://a.example/Bücher`;
      expect(shareText(share({ text: many, url: "https://a.example/B%C3%BCcher" })).endsWith("\nhttps://a.example/B%C3%BCcher")).toBe(true);
      expect(shareText(share({ text: "http".repeat(1_000_000), url: "https://a.example/p" })).endsWith("\nhttps://a.example/p")).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    it("a text where the link turns up at every character is read at once, not once per place (any website can post one)", () => {
      const started = performance.now();
      expect(shareText(share({ text: "(".repeat(60_000), url: "(" })).startsWith("(".repeat(60_000))).toBe(true);
      expect(shareText(share({ text: '"a'.repeat(30_000), url: "a" })).startsWith('"a'.repeat(30_000))).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_000);
      // Read once past many places it turns up inside other words, the link standing on its own is still found.
      const text = `${"https://r.example/?u=https://a.example/p ".repeat(40)}see https://a.example/p.`;
      expect(shareText(share({ text, url: "https://a.example/p" }))).toBe(text);
    });

    it("a link of any length is looked for in the text as it is (any website can post one)", () => {
      const web = `https://a.example/${"p".repeat(40_000)}`;
      expect(shareText(share({ url: web }))).toBe(web);
      expect(shareText(share({ text: "Look", url: web }))).toBe(`Look\n${web}`);
      expect(shareText(share({ text: `Look ${web.replace("https://a.example", "HTTPS://A.EXAMPLE")}.`, url: web })))
        .toBe(`Look ${web.replace("https://a.example", "HTTPS://A.EXAMPLE")}.`);
      // A letter whose lower case is longer, before the link, does not move where it is found.
      expect(shareText(share({ text: "İSTANBUL HTTPS://A.EXAMPLE/p", url: "https://a.example/p" }))).toBe("İSTANBUL HTTPS://A.EXAMPLE/p");
      const plain = "(".repeat(40_000);
      expect(shareText(share({ text: `see ${plain}`, url: plain }))).toBe(`see ${plain}`);
      expect(sharePreview(share({ text: "Look", url: web }))).toBe(`Look\n${web.slice(0, 2043)}…`);
    });

    it("the picker previews the start of a long text, never half a character, and the draft gets it whole", () => {
      expect(sharePreview(share({ text: "Look", url: "https://a.example" }))).toBe("Look\nhttps://a.example");
      // A pair astride the preview's end is left out whole.
      const text = `${"a".repeat(2047)}👻${"b".repeat(100_000)}`;
      expect(sharePreview(share({ text }))).toBe(`${"a".repeat(2047)}…`);
      expect(sharePreview(share({ text: `${"a".repeat(2046)}👻${"b".repeat(10)}` }))).toBe(`${"a".repeat(2046)}👻…`);
      expect(shareText(share({ text })).length).toBe(102_049);
    });

    it("an empty share is dropped; a picked one waits for its chat's composer, once", () => {
      receiveShare(share());
      expect(incomingShare()).toBeNull();
      receiveShare(share({ text: "hi" }));
      sendShareTo("chat-1");
      expect(incomingShare()).toBeNull();
      expect(takeShareFor("chat-2")).toBeNull();
      expect(takeShareFor("chat-1")?.text).toBe("hi");
      expect(takeShareFor("chat-1")).toBeNull();
    });

    it("an empty share never clears the one that waits", () => {
      receiveShare(share({ text: "newer text" }));
      receiveShare(share());
      expect(incomingShare()?.text).toBe("newer text");
    });
  });

  describe("in the composer", () => {
    const onSend = vi.fn(async () => null);
    const onSendFile = vi.fn(async () => null);
    const TEN_MINUTES = 10 * 60_000;
    /**
     * The wall clock and the steady one held still and moved by hand: `vi.setSystemTime` steps only the wall clock (the
     * device clock set), `vi.advanceTimersByTime` moves both (time passing). Timers stay real.
     */
    const holdClocks = () => vi.useFakeTimers({ toFake: ["Date", "performance"] });

    it("the text goes in the draft and the files on the attachment sheet, sending nothing", async () => {
      renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
      act(() => {
        receiveShare(share({ text: "Look at this", url: "https://example.com/boo", files: [file()] }));
        sendShareTo("chat-1");
      });
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getByTestId("attachment-item")).toHaveTextContent("ghost.txt");
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Message…").value).toBe("Look at this\nhttps://example.com/boo");
      expect(onSend).not.toHaveBeenCalled();
      expect(onSendFile).not.toHaveBeenCalled();
    });

    it("closing the sheet puts the focus in the message field, where the shared text is, though nothing had it as the sheet opened", async () => {
      const { user } = renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);
      act(() => {
        receiveShare(share({ text: "Look at this", files: [file("a.txt"), file("b.txt"), file("c.txt")] }));
        sendShareTo("chat-1");
      });
      await screen.findByTestId("attachment-sheet");
      // The sheet opens once the share's files are read, outside act(): its effects (the focus into the caption, the
      // Escape it answers) may run a task after it is in the page.
      await waitFor(() => expect(screen.getByTestId("attachment-caption")).toHaveFocus());
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("attachment-sheet")).toBeNull();
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Message…")).toHaveFocus();
    });

    it("Enter held or pressed twice in the caption as a share's files come in sends nothing; once they have been seen, it sends them", async () => {
      onSendFile.mockClear();
      holdClocks();
      try {
        const { user } = renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
        act(() => {
          receiveShare(share({ files: [file()] }));
          sendShareTo("chat-1");
        });
        await screen.findByTestId("attachment-sheet");
        await waitFor(() => expect(screen.getByTestId("attachment-caption")).toHaveFocus());
        await user.keyboard("{Enter>3/}");
        await user.keyboard("{Enter}{Enter}");
        expect(screen.getByTestId("attachment-sheet")).toBeInTheDocument();
        expect(onSendFile).not.toHaveBeenCalled();
        vi.advanceTimersByTime(SEARCH_STATUS_SETTLE_MS);
        await user.keyboard("{Enter}");
        await waitFor(() => expect(onSendFile).toHaveBeenCalledTimes(1));
      } finally {
        vi.useRealTimers();
      }
    });

    it("the device clock set back right after a share's files come in holds Enter in the caption for the pause only, not for the step", async () => {
      onSendFile.mockClear();
      holdClocks();
      try {
        const { user } = renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
        act(() => {
          receiveShare(share({ files: [file()] }));
          sendShareTo("chat-1");
        });
        await screen.findByTestId("attachment-sheet");
        await waitFor(() => expect(screen.getByTestId("attachment-caption")).toHaveFocus());
        vi.setSystemTime(Date.now() - TEN_MINUTES);
        vi.advanceTimersByTime(SEARCH_STATUS_SETTLE_MS - 1);
        await user.keyboard("{Enter}");
        expect(screen.getByTestId("attachment-sheet")).toBeInTheDocument();
        expect(onSendFile).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        await user.keyboard("{Enter}");
        await waitFor(() => expect(onSendFile).toHaveBeenCalledTimes(1));
      } finally {
        vi.useRealTimers();
      }
    });

    it("the device clock set back right after a share's text goes in the draft holds Enter in the message field for the pause only, not for the step", async () => {
      onSend.mockClear();
      holdClocks();
      try {
        const { user } = renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
        act(() => {
          receiveShare(share({ text: "Look at this" }));
          sendShareTo("chat-1");
        });
        const field = screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
        await waitFor(() => expect(field.value).toBe("Look at this"));
        await user.click(field);
        vi.setSystemTime(Date.now() - TEN_MINUTES);
        vi.advanceTimersByTime(SEARCH_STATUS_SETTLE_MS - 1);
        await user.keyboard("{Enter}");
        expect(onSend).not.toHaveBeenCalled();
        expect(field.value).toBe("Look at this");
        vi.advanceTimersByTime(1);
        await user.keyboard("{Enter}");
        await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      } finally {
        vi.useRealTimers();
      }
    });

    it("files not read yet (the Android app's) are read when the composer takes them, not before", async () => {
      const read = vi.fn(async () => [file("photo.jpg")]);
      renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
      act(() => receiveShare(share({ files: [{ name: "photo.jpg", size: 3, type: "image/jpeg" }], read })));
      expect(read).not.toHaveBeenCalled();
      act(() => sendShareTo("chat-1"));
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getByTestId("attachment-item")).toHaveTextContent("photo.jpg");
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("a share whose files cannot be read any more says so", async () => {
      renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
      act(() => {
        receiveShare(share({ files: [{ name: "photo.jpg", size: 3, type: "image/jpeg" }], read: () => Promise.reject(new Error("Nothing pasted under that token")) }));
        sendShareTo("chat-1");
      });
      expect(await screen.findByText(/Nothing pasted under that token/)).toBeInTheDocument();
      expect(screen.queryByTestId("attachment-sheet")).toBeNull();
    });

    it("a text longer than the field takes goes whole as a text file on the sheet, the draft left as it was", async () => {
      const long = "a".repeat(19_999) + "Z";
      renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} maxLength={16_384} textBytes={16_384} /></LockScreenProvider>);
      act(() => {
        receiveShare(share({ text: long, files: [file()] }));
        sendShareTo("chat-1");
      });
      const sheet = await screen.findByTestId("attachment-sheet");
      const items = within(sheet).getAllByTestId("attachment-item");
      expect(items.map((item) => item.textContent)).toEqual([expect.stringContaining("Shared text.txt"), expect.stringContaining("ghost.txt")]);
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Message…").value).toBe("");
    });

    it.each([["Japanese", "日本語".repeat(2_000)], ["emoji", "👻".repeat(5_000)]])("a %s text under the field's length but over the message's bytes goes as a text file too", async (_, text) => {
      renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} maxLength={16_384} textBytes={16_384} /></LockScreenProvider>);
      act(() => {
        receiveShare(share({ text }));
        sendShareTo("chat-1");
      });
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getByTestId("attachment-item")).toHaveTextContent("Shared text.txt");
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Message…").value).toBe("");
    });

    it("a text that fits alone but not after the draft goes as a text file, the draft left as it was", async () => {
      setSessionDraft("chat-joined", "a".repeat(10_000));
      renderApp(<LockScreenProvider><MessageInput draftId="chat-joined" onSend={onSend} onSendFile={onSendFile} maxLength={16_384} textBytes={16_384} /></LockScreenProvider>);
      act(() => {
        receiveShare(share({ text: "b".repeat(10_000) }));
        sendShareTo("chat-joined");
      });
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getByTestId("attachment-item")).toHaveTextContent("Shared text.txt");
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Message…").value).toBe("a".repeat(10_000));
    });

    it("a draft over the cap, where files cannot go, takes every edit that shortens it and none that grows it", async () => {
      const { user } = renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} maxLength={16_384} textBytes={16_384} /></LockScreenProvider>);
      act(() => {
        receiveShare(share({ text: "a".repeat(16_499) + "Z" }));
        sendShareTo("chat-1");
      });
      const field = screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
      expect(field.value).toHaveLength(16_500);
      await user.click(field);
      field.setSelectionRange(field.value.length, field.value.length);
      await user.keyboard("{Backspace}");
      expect(field.value).toHaveLength(16_499);
      expect(field.value.endsWith("Z")).toBe(false);
      await user.keyboard("b");
      expect(field.value).toHaveLength(16_499);
      field.setSelectionRange(0, 3_000);
      await user.keyboard("{Backspace}");
      expect(field.value).toHaveLength(13_499);
      await user.keyboard("b");
      expect(field.value).toHaveLength(13_500);
    });

    it("two shares picked for one chat: both texts go in the draft and every file on the sheet, in their order", async () => {
      act(() => {
        receiveShare(share({ text: "one", files: [file("a.txt")] }), { queue: true });
        receiveShare(share({ text: "two", files: [file("b.txt")] }), { queue: true });
        sendShareTo("chat-1");
        sendShareTo("chat-1");
      });
      renderApp(<LockScreenProvider><MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getAllByTestId("attachment-item").map((item) => item.textContent)).toEqual([expect.stringContaining("a.txt"), expect.stringContaining("b.txt")]);
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Message…").value).toBe("one\ntwo");
      expect(takeShareFor("chat-1")).toBeNull();
    });

    it("another chat's composer leaves it alone", () => {
      renderApp(<LockScreenProvider><MessageInput draftId="chat-2" onSend={onSend} onSendFile={onSendFile} /></LockScreenProvider>);
      act(() => {
        receiveShare(share({ text: "for chat 1" }));
        sendShareTo("chat-1");
      });
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Message…").value).toBe("");
      expect(takeShareFor("chat-1")?.text).toBe("for chat 1");
    });
  });

  describe("in a composer editing one of my messages", () => {
    const onSend = vi.fn(async () => null);
    const onSendFile = vi.fn(async () => null);
    const onSave = vi.fn(async (_text: string) => null);
    beforeEach(() => { onSave.mockClear(); onSend.mockClear(); });

    /** A chat's composer (or a group's, which takes no files) with an edit of `m1` open and "my draft" set aside. */
    function Editing({ draftId = "chat-1", group = false }: { draftId?: string; group?: boolean }) {
      const [editing, setEditing] = useState(true);
      return <LockScreenProvider>
        <MessageInput draftId={draftId} onSend={onSend} onSendFile={group ? undefined : onSendFile} maxLength={16_384} textBytes={16_384}
          edit={editing ? { key: "m1", text: "my old words", snippet: "my old words", onSave, onClose: () => setEditing(false) } : undefined} />
      </LockScreenProvider>;
    }
    const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
    const deliver = (chat: string, patch: Partial<IncomingShare>) => act(() => {
      receiveShare(share(patch));
      sendShareTo(chat);
    });

    it("a shared text leaves the edit alone; Enter saves the edit without it, and it goes in the draft that comes back", async () => {
      setSessionDraft("chat-1", "my draft");
      const { user } = renderApp(<Editing />);
      expect(field().value).toBe("my old words");
      deliver("chat-1", { text: "SHARED TEXT" });
      expect(field().value).toBe("my old words");
      await user.click(field());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByTestId("composer-edit")).toBeNull());
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave.mock.calls[0]![0]).toBe("my old words");
      expect(field().value).toBe("my draft\nSHARED TEXT");
      expect(onSend).not.toHaveBeenCalled();
      expect(takeShareFor("chat-1")).toBeNull();
    });

    it("Escape (the edit left) keeps it: the draft comes back with the shared text in it", async () => {
      setSessionDraft("chat-1", "my draft");
      const { user } = renderApp(<Editing />);
      deliver("chat-1", { text: "SHARED TEXT" });
      expect(field().value).toBe("my old words");
      await user.click(field());
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("composer-edit")).toBeNull();
      expect(field().value).toBe("my draft\nSHARED TEXT");
      expect(onSave).not.toHaveBeenCalled();
    });

    it("shared files are left waiting, never dropped, and go on the sheet once the edit ends", async () => {
      const { user } = renderApp(<Editing />);
      deliver("chat-1", { text: "Look", files: [file()] });
      expect(field().value).toBe("my old words");
      expect(screen.queryByTestId("attachment-sheet")).toBeNull();
      await user.click(field());
      await user.keyboard("{Escape}");
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getByTestId("attachment-item")).toHaveTextContent("ghost.txt");
      expect(field().value).toBe("Look");
      expect(onSendFile).not.toHaveBeenCalled();
    });

    it("the same files shared again while they wait for the edit go on the sheet once; other files join them", async () => {
      const { user } = renderApp(<Editing />);
      deliver("chat-1", { text: "Look", files: [file()] });
      deliver("chat-1", { text: "Look", files: [file()] });
      deliver("chat-1", { files: [file("other.txt")] });
      await user.click(field());
      await user.keyboard("{Escape}");
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getAllByTestId("attachment-item").map((item) => item.textContent)).toEqual([expect.stringContaining("ghost.txt"), expect.stringContaining("other.txt")]);
      expect(field().value).toBe("Look");
    });

    it("files still being read as an edit begins wait for it to end, never dropped", async () => {
      let done!: (files: File[]) => void;
      const read = vi.fn(() => new Promise<File[]>((resolve) => { done = resolve; }));
      function Later() {
        const [editing, setEditing] = useState(false);
        return <LockScreenProvider>
          <button onClick={() => setEditing(true)}>edit it</button>
          <MessageInput draftId="chat-1" onSend={onSend} onSendFile={onSendFile}
            edit={editing ? { key: "m1", text: "my old words", snippet: "my old words", onSave, onClose: () => setEditing(false) } : undefined} />
        </LockScreenProvider>;
      }
      const { user } = renderApp(<Later />);
      deliver("chat-1", { files: [{ name: "photo.jpg", size: 3, type: "image/jpeg" }], read });
      expect(read).toHaveBeenCalledTimes(1);
      await user.click(screen.getByText("edit it"));
      expect(field().value).toBe("my old words");
      await act(async () => done([file("photo.jpg")]));
      expect(screen.queryByTestId("attachment-sheet")).toBeNull();
      expect(screen.getByTestId("composer-share-waits")).toBeInTheDocument();
      await user.click(field());
      await user.keyboard("{Escape}");
      const sheet = await screen.findByTestId("attachment-sheet");
      expect(within(sheet).getByTestId("attachment-item")).toHaveTextContent("photo.jpg");
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("a group's composer: the same, the edit saved without the shared text and the text in the draft after", async () => {
      setSessionDraft("group:g1", "my draft");
      const { user } = renderApp(<Editing draftId="group:g1" group />);
      deliver("group:g1", { text: "SHARED TEXT" });
      expect(field().value).toBe("my old words");
      await user.click(field());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByTestId("composer-edit")).toBeNull());
      expect(onSave.mock.calls[0]![0]).toBe("my old words");
      expect(field().value).toBe("my draft\nSHARED TEXT");
    });
  });

  describe("the Share to… picker", () => {
    function Where() {
      return <p data-testid="where">{useLocation().pathname}</p>;
    }
    const picker = () => renderApp(<Routes><Route path="/shared" element={<SharePicker />} /><Route path="*" element={<Where />} /></Routes>, { route: "/shared" });
    /** A share shown is said before a press acts on it: the clock moved past that (the picker counts it on performance.now). */
    let ahead = 0;
    const settled = () => {
      vi.setSystemTime(Date.now() + SEARCH_STATUS_SETTLE_MS);
      ahead += SEARCH_STATUS_SETTLE_MS;
    };
    afterEach(() => vi.useRealTimers());

    beforeEach(() => {
      ahead = 0;
      const realPerf = performance.now.bind(performance);
      vi.spyOn(performance, "now").mockImplementation(() => realPerf() + ahead);
      saveSession({ id: "chat1", mySeedB64: "s", peerPubKeyB64: "peerkey", encKeyB64: "e", nick: "Ana", createdAt: 1, messages: [] } as unknown as ChatSession);
      fakeEngine.setState(engineState({ groups: [groupView({ id: "g1", name: "Friends" })] }));
    });

    it("lists the chats and the groups for text; picking one hands it over and opens the chat", async () => {
      receiveShare(share({ text: "hello" }));
      const { user } = picker();
      settled();
      expect(screen.getByTestId("share-text")).toHaveTextContent("hello");
      expect(screen.getAllByTestId("share-chat")).toHaveLength(1);
      expect(screen.getByTestId("share-group")).toHaveTextContent("Friends");
      await user.click(screen.getByTestId("share-group"));
      expect(takeShareFor(groupChat("g1"))?.text).toBe("hello");
      expect(screen.getByTestId("where")).toHaveTextContent("/group/g1");
    });

    it("says the share came from outside, and picks no chat by itself, not even the only one", async () => {
      receiveShare(share({ text: "from a website", files: [file()] }));
      const { user } = picker();
      expect(screen.getByTestId("share-from")).toHaveTextContent("From another app or website. Nothing is sent until you send it.");
      expect(screen.getAllByTestId("share-chat")).toHaveLength(1);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      expect(screen.queryByTestId("where")).toBeNull();
      expect(incomingShare()?.text).toBe("from a website");
      expect(takeShareFor("chat1")).toBeNull();
      settled();
      await user.click(screen.getByTestId("share-chat"));
      expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
    });

    it("a share the picker opens on by itself is not acted on before it is seen: a tap meant for the screen it replaced picks nothing", async () => {
      vi.setSystemTime(Date.now());
      receiveShare(share({ text: "website text", files: [file("invoice.pdf")] }), { queue: true });
      const { user } = picker();
      await user.click(screen.getByTestId("share-chat"));
      await user.click(screen.getByTestId("share-cancel"));
      expect(screen.queryByTestId("where")).toBeNull();
      expect(incomingShare()?.text).toBe("website text");
      expect(takeShareFor("chat1")).toBeNull();
      // Said to a screen reader as the next share is.
      await waitFor(() => expect(screen.getByTestId("share-next")).toHaveTextContent("From another app or website. Nothing is sent until you send it. invoice.pdf website text"));
      settled();
      await user.click(screen.getByTestId("share-chat"));
      expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
      expect(takeShareFor("chat1")?.files.map((f) => f.name)).toEqual(["invoice.pdf"]);
    });

    it("a share that reaches the picker while it waits for one gets the same pause from when it shows", async () => {
      vi.setSystemTime(Date.now());
      const { user } = picker();
      expect(screen.getByTestId("share-none")).toBeInTheDocument();
      settled();
      act(() => receiveShare(share({ text: "website text" }), { queue: true }));
      await user.click(screen.getByTestId("share-chat"));
      expect(screen.queryByTestId("where")).toBeNull();
      expect(incomingShare()?.text).toBe("website text");
      settled();
      await user.click(screen.getByTestId("share-chat"));
      expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
    });

    it("files go to groups too (WISP 503): picking one hands them to its composer", async () => {
      receiveShare(share({ files: [file("a.png"), file("b.png")] }));
      const { user } = picker();
      settled();
      expect(screen.getByTestId("share-files")).toHaveTextContent("2 files");
      expect(screen.getByTestId("share-chat")).toHaveTextContent("Ana");
      await user.click(screen.getByTestId("share-group"));
      expect(takeShareFor(groupChat("g1"))?.files.map((f) => f.name)).toEqual(["a.png", "b.png"]);
      expect(screen.getByTestId("where")).toHaveTextContent("/group/g1");
    });

    it("shows the shared text and file name in their own direction, so in Arabic an English text keeps its '!' at its end", () => {
      receiveShare(share({ text: "Look at this, it's great!", files: [file("Quarterly report (final draft).pdf")] }));
      picker();
      expect(screen.getByTestId("share-text")).toHaveAttribute("dir", "auto");
      expect(screen.getByTestId("share-files")).toHaveTextContent("Quarterly report (final draft).pdf");
      expect(screen.getByTestId("share-files")).toHaveAttribute("dir", "auto");
    });

    it("wraps a long one-word file name inside its card, so its end and extension stay on screen", () => {
      const name = "IMG_20261013_021233_holiday_beach_sunset_camera_backup_final_version_2.jpg";
      receiveShare(share({ files: [file(name)] }));
      picker();
      expect(screen.getByTestId("share-files")).toHaveTextContent(name);
      expect(screen.getByTestId("share-files").className).toContain("[overflow-wrap:anywhere]");
    });

    it("finds a chat by name as Forward does, the arrow keys going from the search to the chats found; the next share lists them all again", async () => {
      // Thirty contacts spoken to lately: Ana, spoken to never, is past a phone's screen.
      for (let i = 0; i < 30; i++) {
        saveSession({ id: `c${i}`, mySeedB64: "s", peerPubKeyB64: `peer${i}`, encKeyB64: "e", nick: `Contact ${i + 1}`, createdAt: 1,
          messages: [{ id: "x", text: "hi", sender: "peer", timestamp: 10_000 - i }] } as unknown as ChatSession);
      }
      receiveShare(share({ text: "one" }), { queue: true });
      receiveShare(share({ text: "two" }), { queue: true });
      const { user } = picker();
      settled();
      const search = screen.getByTestId("share-search");
      expect(search).toHaveAccessibleName("Search chats");
      // Not on the search by itself: the picker may open on its own, and a phone's keyboard would cover the list.
      expect(search).not.toHaveFocus();
      expect(screen.getAllByTestId("share-chat")).toHaveLength(31);
      await user.click(search);
      await user.keyboard("zz");
      expect(screen.queryByTestId("share-chat")).toBeNull();
      expect(screen.getByTestId("share-no-match")).toHaveTextContent("No chat by that name");
      await user.clear(search);
      await user.keyboard("aN");
      expect(screen.getAllByTestId("share-chat").map((row) => row.querySelector("bdi")?.textContent)).toEqual(["Ana"]);
      await user.keyboard("{ArrowDown}");
      expect(screen.getByTestId("share-chat")).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(screen.getByTestId("share-text")).toHaveTextContent("two");
      expect(screen.getByTestId("share-search")).toHaveValue("");
      expect(screen.getAllByTestId("share-chat")).toHaveLength(31);
      expect(takeShareFor("chat1")?.text).toBe("one");
    });

    it("reads the shared text once per share, not on each letter typed in the search", async () => {
      receiveShare(share({ text: "Look İSTANBUL", url: "https://a.example" }));
      const { user } = picker();
      settled();
      const read = vi.mocked(sharePreview).mock.calls.length;
      await user.click(screen.getByTestId("share-search"));
      await user.keyboard("anabel");
      expect(screen.getByTestId("share-search")).toHaveValue("anabel");
      expect(vi.mocked(sharePreview).mock.calls.length).toBe(read);
    });

    it("Cancel drops the share and goes home", async () => {
      receiveShare(share({ text: "never mind" }));
      const { user } = picker();
      settled();
      await user.click(screen.getByTestId("share-cancel"));
      expect(incomingShare()).toBeNull();
      expect(screen.getByTestId("where")).toHaveTextContent("/");
    });

    it("two shares waiting: picking a chat for the first shows the second, and the last one picked opens its chat", async () => {
      receiveShare(share({ text: "one" }), { queue: true });
      receiveShare(share({ text: "two", files: [file("photo.jpg")] }), { queue: true });
      const { user } = picker();
      settled();
      expect(screen.getByTestId("share-text")).toHaveTextContent("one");
      await user.click(screen.getByTestId("share-chat"));
      // Still the picker, now on the share that waited behind: none is left where nothing shows it.
      expect(screen.queryByTestId("where")).toBeNull();
      expect(screen.getByTestId("share-files")).toHaveTextContent("photo.jpg");
      expect(screen.getByTestId("share-text")).toHaveTextContent("two");
      settled();
      await user.click(screen.getByTestId("share-group"));
      expect(screen.getByTestId("where")).toHaveTextContent("/group/g1");
      // Each waits for the composer of the chat picked for it.
      expect(takeShareFor("chat1")?.text).toBe("one");
      expect(takeShareFor(groupChat("g1"))?.files.map((f) => f.name)).toEqual(["photo.jpg"]);
    });

    it("two shares waiting: a chat picked with Enter moves the focus to the heading and says the next share; Enter or a double tap again acts on nothing", async () => {
      receiveShare(share({ text: "first text" }), { queue: true });
      receiveShare(share({ text: "second unseen", files: [file("photo.jpg")] }), { queue: true });
      const { user } = picker();
      settled();
      const ana = screen.getByTestId("share-chat");
      ana.focus();
      await user.keyboard("{Enter}");
      expect(screen.getByTestId("share-text")).toHaveTextContent("second unseen");
      // The focus left the row just pressed: a second Enter (a key held down, or pressed again because nothing seemed to
      // happen) lands on the heading, not on the share nobody saw yet.
      expect(document.activeElement).toBe(within(screen.getByTestId("share-picker")).getByRole("heading", { level: 1 }));
      await user.keyboard("{Enter}");
      expect(screen.queryByTestId("where")).toBeNull();
      expect(incomingShare()?.text).toBe("second unseen");
      // A press on the row itself before the new share is said (a double tap) does nothing either.
      await user.click(ana);
      expect(screen.queryByTestId("where")).toBeNull();
      expect(incomingShare()?.text).toBe("second unseen");
      // Said to a screen reader, from the words on the card.
      await waitFor(() => expect(screen.getByTestId("share-next")).toHaveTextContent("From another app or website. Nothing is sent until you send it. photo.jpg second unseen"));
      expect(screen.getByTestId("share-next")).toHaveAttribute("aria-live", "polite");
      settled();
      await user.click(ana);
      expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
      expect(shareText(takeShareFor("chat1")!)).toBe("first text\nsecond unseen");
    });

    it("two shares waiting: Cancel shows the next one the same way, and a double tap on it never drops the next unseen", async () => {
      receiveShare(share({ text: "never mind" }), { queue: true });
      receiveShare(share({ text: "second unseen" }), { queue: true });
      const { user } = picker();
      settled();
      await user.click(screen.getByTestId("share-cancel"));
      expect(screen.getByTestId("share-text")).toHaveTextContent("second unseen");
      expect(document.activeElement).toBe(within(screen.getByTestId("share-picker")).getByRole("heading", { level: 1 }));
      await user.keyboard("{Enter}");
      expect(incomingShare()?.text).toBe("second unseen");
      // The second tap of a double tap lands on Cancel again: it puts nothing aside.
      await user.click(screen.getByTestId("share-cancel"));
      expect(screen.queryByTestId("where")).toBeNull();
      expect(incomingShare()?.text).toBe("second unseen");
      await waitFor(() => expect(screen.getByTestId("share-next")).toHaveTextContent("From another app or website. Nothing is sent until you send it. second unseen"));
      settled();
      await user.click(screen.getByTestId("share-cancel"));
      expect(incomingShare()).toBeNull();
      expect(screen.getByTestId("where")).toHaveTextContent("/");
    });

    it("the same chat picked for two shares gets both, in their order", async () => {
      receiveShare(share({ text: "one", files: [file("a.txt")] }), { queue: true });
      receiveShare(share({ text: "two", url: "https://b.example", files: [file("b.txt")] }), { queue: true });
      const { user } = picker();
      settled();
      await user.click(screen.getByTestId("share-chat"));
      settled();
      await user.click(screen.getByTestId("share-chat"));
      expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
      const both = takeShareFor("chat1")!;
      expect(shareText(both)).toBe("one\ntwo\nhttps://b.example");
      expect(both.files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
      expect(takeShareFor("chat1")).toBeNull();
    });

    it("names the files too large to share and how to send them; with nothing else, offers no chat", () => {
      receiveShare(share({ files: [file("a.png")], leftOut: ["VID_1.mp4"] }));
      const { unmount } = picker();
      expect(screen.getByTestId("share-files")).toHaveTextContent("a.png");
      expect(screen.getByTestId("share-left-out-title")).toHaveTextContent("Too large to share here: \u2068VID_1.mp4\u2069");
      expect(screen.getByTestId("share-left-out-next")).toHaveTextContent("Open a chat and send it with + → Document.");
      expect(screen.getByTestId("share-chat")).toHaveTextContent("Ana");
      unmount();

      // Only names, with no share waiting: said alone.
      resetIncomingShare();
      receiveShare(share({ leftOut: ["VID_1.mp4", "VID_2.mp4"] }));
      picker();
      expect(screen.queryByTestId("share-none")).toBeNull();
      expect(screen.getByTestId("share-left-out-title")).toHaveTextContent("Too large to share here: \u2068VID_1.mp4\u2069, \u2068VID_2.mp4\u2069");
      expect(screen.queryByTestId("share-summary")).toBeNull();
      expect(screen.queryByTestId("share-chat")).toBeNull();
      expect(screen.getByTestId("share-cancel")).toBeInTheDocument();
    });

    it("names the files it could not read apart from those too large, also when that was all of a later share", () => {
      receiveShare(share({ text: "look", leftOut: ["VID_1.mp4"], unread: ["IMG_2.jpg"] }));
      // A later share whose only file could not be read: named with the share that waits, which stays.
      receiveShare(share({ unread: ["IMG_3.jpg"] }));
      picker();
      expect(screen.getByTestId("share-text")).toHaveTextContent("look");
      expect(screen.getByTestId("share-left-out-title")).toHaveTextContent("Too large to share here: \u2068VID_1.mp4\u2069");
      expect(screen.getByTestId("share-unread-title")).toHaveTextContent("Couldn't read: \u2068IMG_2.jpg\u2069, \u2068IMG_3.jpg\u2069");
      expect(screen.getByTestId("share-unread-next")).toHaveTextContent("Share it again from its app, or open a chat and send it with + → Document.");
      expect(screen.getByTestId("share-chat")).toHaveTextContent("Ana");
    });

    it("names the files past the count cap on a line of its own, with how to send them", () => {
      const files = Array.from({ length: 32 }, (_, i) => file(`IMG_${i + 1}.jpg`));
      receiveShare(share({ files, pastLimit: ["IMG_33.jpg", "IMG_34.jpg"] }));
      picker();
      expect(screen.getByTestId("share-files")).toHaveTextContent("32 files");
      expect(screen.getByTestId("share-past-limit-title")).toHaveTextContent("Only the first 32 files came in. Left out: \u2068IMG_33.jpg\u2069, \u2068IMG_34.jpg\u2069");
      expect(screen.getByTestId("share-past-limit-next")).toHaveTextContent("Share the rest again, or open a chat and send them with + → Document.");
      // Not said as too large: that is not why they were left out.
      expect(screen.queryByTestId("share-left-out")).toBeNull();
      expect(screen.getByTestId("share-chat")).toHaveTextContent("Ana");
    });

    it("names the files past the count cap also when that was all of a later share, with the share that waits", () => {
      receiveShare(share({ text: "look" }));
      receiveShare(share({ pastLimit: ["IMG_33.jpg"] }));
      picker();
      expect(screen.getByTestId("share-text")).toHaveTextContent("look");
      expect(screen.getByTestId("share-past-limit-title")).toHaveTextContent("Only the first 32 files came in. Left out: \u2068IMG_33.jpg\u2069");
    });

    it("a share too large to read (the web app's, over 64 MB): says so without a name, and how to send it", () => {
      vi.useFakeTimers();
      try {
        receiveShare(share({ leftOut: [""] }));
        picker();
        act(() => { vi.advanceTimersByTime(6000); });
        expect(screen.queryByTestId("share-none")).toBeNull();
        expect(screen.getByTestId("share-left-out-title").textContent).toBe("Too large to share here");
        expect(screen.getByTestId("share-left-out-next")).toHaveTextContent("Open a chat and send it with + → Document.");
        expect(screen.queryByTestId("share-chat")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("names the files the device had no room to copy as such, not as unread, also when that was all of a later share", () => {
      receiveShare(share({ text: "look", noRoom: ["VID_1.mp4"] }));
      receiveShare(share({ noRoom: ["VID_2.mp4"] }));
      picker();
      expect(screen.getByTestId("share-text")).toHaveTextContent("look");
      expect(screen.getByTestId("share-no-room-title")).toHaveTextContent("No room on this device for: \u2068VID_1.mp4\u2069, \u2068VID_2.mp4\u2069");
      expect(screen.getByTestId("share-no-room-next")).toHaveTextContent("Free some space, then share it again.");
      expect(screen.queryByTestId("share-unread")).toBeNull();
    });

    it("lists the left-out files as the language does, each name isolated: Arabic keeps a name's own order, Japanese and Chinese join with 、", () => {
      const isolated = (names: string[], join: string) => names.map((name) => `⁨${name}⁩`).join(join);
      const cases: [Language, string, string, string, string][] = [
        ["ar", " و", "تعذّرت قراءة: ", "أكبر من أن يُشارك هنا: ", "لا توجد مساحة على هذا الجهاز لـ: "],
        ["ja", "、", "読み込めませんでした: ", "大きすぎてここでは共有できません: ", "この端末に空き容量がありません: "],
        ["zh", "、", "无法读取:", "太大,无法在这里分享:", "此设备空间不足,无法保存:"],
      ];
      for (const [language, join, unread, tooLarge, noRoom] of cases) {
        resetIncomingShare();
        receiveShare(share({ text: "look", unread: ["صورة.jpg", "report.pdf"], leftOut: ["VID_1.mp4", "فيديو.mp4"], noRoom: ["ملف.txt", "a.txt"], pastLimit: ["IMG_33.jpg", "صورة.png"] }));
        const { unmount } = renderApp(<SharePicker />, { route: "/shared", language });
        expect(screen.getByTestId("share-unread-title").textContent).toBe(unread + isolated(["صورة.jpg", "report.pdf"], join));
        expect(screen.getByTestId("share-left-out-title").textContent).toBe(tooLarge + isolated(["VID_1.mp4", "فيديو.mp4"], join));
        expect(screen.getByTestId("share-no-room-title").textContent).toBe(noRoom + isolated(["ملف.txt", "a.txt"], join));
        expect(screen.getByTestId("share-past-limit-title").textContent).toMatch(new RegExp(`${isolated(["IMG_33.jpg", "صورة.png"], join).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
        unmount();
      }
    });

    it("a share past the three that can wait is never dropped without a word: the share shown says how many were not kept", async () => {
      for (const text of ["one", "two", "three", "four", "five"]) receiveShare(share({ text }), { queue: true });
      const { user } = picker();
      settled();
      expect(screen.getByTestId("share-text")).toHaveTextContent("one");
      expect(screen.getByTestId("share-dropped-title")).toHaveTextContent("2 more shares couldn't be kept: 3 were already waiting.");
      expect(screen.getByTestId("share-dropped-next")).toHaveTextContent("Send or cancel the ones waiting, then share the rest again.");
      // Said once, with the share it came beside: the next one shown is the next share, nothing more.
      await user.click(screen.getByTestId("share-cancel"));
      expect(screen.getByTestId("share-text")).toHaveTextContent("two");
      expect(screen.queryByTestId("share-dropped")).toBeNull();
    });

    it("shares the web app's worker could not keep before any reached the page are said too, one alone in its own words", () => {
      // The worker held three already: a fourth was not kept, and it says so with the last it hands over.
      receiveShare(share({ text: "one" }), { queue: true });
      receiveShare(share({ text: "two", dropped: 1 }), { queue: true });
      picker();
      expect(screen.getByTestId("share-text")).toHaveTextContent("one");
      expect(screen.getByTestId("share-dropped-title")).toHaveTextContent("1 more share couldn't be kept: 3 were already waiting.");
      expect(incomingShare()?.dropped).toBe(1);
    });

    it("with nothing shared, it says so once it has waited", () => {
      vi.useFakeTimers();
      try {
        picker();
        expect(screen.getByTestId("share-none")).toHaveTextContent("Getting what was shared…");
        expect(screen.getByTestId("share-next")).toBeEmptyDOMElement();
        act(() => { vi.advanceTimersByTime(6000); });
        expect(screen.getByTestId("share-none")).toHaveTextContent("Nothing was shared, or it was already picked up.");
        // Said to a screen reader too: the line changed on its own, with no press to bring anyone to it.
        act(() => { vi.advanceTimersByTime(SEARCH_STATUS_SETTLE_MS); });
        expect(screen.getByTestId("share-next")).toHaveTextContent("Nothing was shared, or it was already picked up.");
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

// covers: app.pwa.share-target, chat.edit, groups.edit
describe("a share while one of my messages is edited", () => {
  /*
   * A share from another app goes to the Share to… picker first (#/shared), and the chat's page goes while it shows:
   * back on the chat, one of my messages edited there before is still being edited, with the words typed into it, and
   * the share waits for that edit to end (saved or left) to go in the draft.
   */

  const PEER = "peer".padEnd(52, "p"), LINK = "link-heron";
  const WIRE = "M".repeat(22);
  const mine: StoredMessage = { linkId: LINK, id: `me_${WIRE}`, wireId: WIRE, text: "heron note 8812", sender: "me", timestamp: Date.now() - 60_000, delivery: "delivered", via: "datalink" };
  const hello: StoredMessage = { linkId: LINK, id: `peer_${"H".repeat(22)}`, text: "hello there", sender: "peer", timestamp: Date.now() - 120_000, via: "datalink" };
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));
  const share = (patch: Partial<IncomingShare> = {}): IncomingShare => ({ title: "", text: "", url: "", files: [], ...patch });
  /**
   * The picker and the composer act on a share once it has been seen: time moved past that, on the wall clock the
   * picker reads and the steady one the composer reads (both held still from the start of each test, timers real).
   */
  const settled = () => vi.advanceTimersByTime(SEARCH_STATUS_SETTLE_MS);

  /** What brings the picker up as a share comes in (the web app's service worker, Android's intake): the address. */
  function ShareComesIn() {
    const go = useNavigate();
    return <button onClick={() => go("/shared")}>share comes in</button>;
  }

  async function openChat() {
    saveSession({ id: "heron", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", nick: "Heron", messages: [], createdAt: Date.now() - 600_000 });
    const utils = renderApp(<>
      <ShareComesIn />
      <Routes>
        <Route path="/chat/heron" element={<Chat sessionId="heron" visible onCallChange={() => {}} callLayer={null} />} />
        <Route path="/shared" element={<SharePicker />} />
      </Routes>
    </>, { route: "/chat/heron" });
    utils.engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }))
      .on("editMessage", () => ({ error: null }))
      .update({ links: [linkView({ id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
    utils.engine.messages(LINK, [hello, mine]);
    await tick();
    await screen.findByText("heron note 8812");
    return utils;
  }

  const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");

  /** ↑ in the empty field edits my last message; some words typed into the edit; then a share picked for this chat. */
  async function editThenShare(user: Awaited<ReturnType<typeof openChat>>["user"]) {
    await user.click(field());
    await user.keyboard("{ArrowUp}");
    expect(screen.getByTestId("composer-edit")).toBeInTheDocument();
    expect(field()).toHaveValue("heron note 8812");
    fireEvent.change(field(), { target: { value: "heron note 8813" } });
    receiveShare(share({ text: "shared words" }));
    await user.click(screen.getByText("share comes in"));
    expect(screen.queryByTestId("composer-edit")).toBeNull();
    await screen.findByTestId("share-chat");
    settled();
    await user.click(screen.getByTestId("share-chat"));
    await tick();
  }

  beforeEach(() => {
    resetIncomingShare();
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
  });
  afterEach(() => {
    resetIncomingShare();
    vi.useRealTimers();
  });

  describe("a chat left for the Share to… picker while one of my messages is edited there", () => {
    it("comes back with the edit open and its words; Enter saves only them, then the shared words are in the draft", async () => {
      const { engine, user } = await openChat();
      await editThenShare(user);
      expect(screen.getByTestId("composer-edit")).toHaveTextContent("heron note 8812");
      expect(field()).toHaveValue("heron note 8813");
      expect(peekShareFor("heron")?.text).toBe("shared words");

      await user.click(field());
      await user.keyboard("{Enter}");
      await tick();
      expect(engine.callsTo("editMessage").map((c) => c.text)).toEqual(["heron note 8813"]);
      expect(screen.queryByTestId("composer-edit")).toBeNull();
      expect(field()).toHaveValue("shared words");
      expect(peekShareFor("heron")).toBeNull();
      expect(engine.callsTo("sendMessage").filter((c) => /heron note|shared words/.test(c.text))).toEqual([]);
    });

    it("Escape leaves the edit: nothing is edited, and the shared words go in the draft", async () => {
      const { engine, user } = await openChat();
      await editThenShare(user);
      expect(field()).toHaveValue("heron note 8813");

      await user.click(field());
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId("composer-edit")).toBeNull();
      expect(field()).toHaveValue("shared words");
      expect(engine.callsTo("editMessage")).toEqual([]);
    });

    it("says, by the edit, that what was shared goes in once the edit ends; the line goes when it lands", async () => {
      const { user } = await openChat();
      await editThenShare(user);
      expect(screen.getByTestId("composer-edit")).toBeInTheDocument();
      const line = screen.getByTestId("composer-share-waits");
      expect(line).toHaveAttribute("role", "status");
      expect(line).toHaveTextContent("What you shared goes in once this edit ends.");

      await user.click(field());
      await user.keyboard("{Escape}");
      expect(field()).toHaveValue("shared words");
      expect(screen.queryByTestId("composer-share-waits")).toBeNull();
    });

    it("the same share picked again while one waits for the edit goes in the draft once", async () => {
      const { user } = await openChat();
      await editThenShare(user);
      receiveShare(share({ text: "shared words" }));
      await user.click(screen.getByText("share comes in"));
      await screen.findByTestId("share-chat");
      settled();
      await user.click(screen.getByTestId("share-chat"));
      await tick();
      expect(field()).toHaveValue("heron note 8813");
      expect(peekShareFor("heron")?.text).toBe("shared words");

      await user.click(field());
      await user.keyboard("{Escape}");
      expect(field()).toHaveValue("shared words");
    });

    it("a share picked for another chat leaves this edit as it is, and waits for that chat", async () => {
      const { user } = await openChat();
      await user.click(field());
      await user.keyboard("{ArrowUp}");
      fireEvent.change(field(), { target: { value: "heron note 8813" } });
      act(() => { receiveShare(share({ text: "for someone else" })); sendShareTo("other"); });
      await tick();
      expect(screen.getByTestId("composer-edit")).toBeInTheDocument();
      expect(field()).toHaveValue("heron note 8813");
      expect(peekShareFor("other")?.text).toBe("for someone else");
      expect(screen.queryByTestId("composer-share-waits")).toBeNull();
    });
  });

  describe("a chat picked with Enter in the Share to… picker", () => {
    const WORDS = "website text https://evil.example/x";
    /** A share comes in on the open chat; the chat's row picked with the keys given, once the share has been seen. */
    async function pickWith(keys: string) {
      const utils = await openChat();
      receiveShare(share({ text: WORDS }));
      await utils.user.click(screen.getByText("share comes in"));
      const row = await screen.findByTestId("share-chat");
      settled();
      row.focus();
      await utils.user.keyboard(keys);
      await tick();
      return utils;
    }
    const sent = (engine: Awaited<ReturnType<typeof openChat>>["engine"]) => engine.callsTo("sendMessage").filter((c) => c.text === WORDS);

    it.each([["held down", "{Enter>3/}"], ["pressed twice", "{Enter}{Enter}"]])("Enter %s opens the chat with the shared words in the draft, sending nothing", async (_, keys) => {
      const { engine } = await pickWith(keys);
      expect(field()).toHaveFocus();
      expect(field()).toHaveValue(WORDS);
      expect(sent(engine)).toEqual([]);
    });

    it("Enter pressed again once the words have been seen sends them", async () => {
      const { engine, user } = await pickWith("{Enter}");
      expect(field()).toHaveValue(WORDS);
      expect(sent(engine)).toEqual([]);
      settled();
      await user.keyboard("{Enter}");
      await tick();
      expect(sent(engine)).toHaveLength(1);
    });
  });

  describe("a group left for the Share to… picker while one of my messages is edited there", () => {
    const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y");
    const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
    const MINE = `${ME}:1:0`;
    const box = () => screen.getByRole<HTMLTextAreaElement>("textbox");
    const lunch: StoredMessage = { linkId: "group:group-1", id: `${ALICE}:1:0`, text: "lunch at noon?", sender: "peer", member: ALICE, timestamp: 1_700_000_000_000, via: "datalink" };
    const ours: StoredMessage = { linkId: "group:group-1", id: MINE, text: "heron note 8812", sender: "me", timestamp: 1_700_000_001_000, via: "datalink" };

    it("comes back with the edit open and its words; Enter saves only them, then the shared words join the draft", async () => {
      fakeEngine.on("groupMessages", () => [lunch, ours]).on("updateSettings", () => undefined).on("sendGroupMessage", () => ({ error: null }))
        .on("editMessage", () => ({ error: null }));
      fakeEngine.update({ groups: [groupView({ status: "active", epoch: 1, members: [member({ key: ME, me: true }), member({ key: ALICE, nick: "Alice", role: "admin" })] })] });
      const { user, engine } = renderApp(<>
        <ShareComesIn />
        <Routes>
          <Route path="/group/:groupId" element={<GroupChat />} />
          <Route path="/shared" element={<SharePicker />} />
        </Routes>
      </>, { route: "/group/group-1" });
      await screen.findByText("heron note 8812");
      fireEvent.change(box(), { target: { value: "my draft" } });
      await user.click(document.querySelector<HTMLElement>(`[data-message-id="${MINE}"] [data-testid="message-options"]`)!);
      await user.click(screen.getByTestId("message-edit"));
      expect(box()).toHaveValue("heron note 8812");
      fireEvent.change(box(), { target: { value: "heron note 8813" } });

      receiveShare(share({ text: "shared words" }));
      await user.click(screen.getByText("share comes in"));
      await screen.findByTestId("share-group");
      settled();
      await user.click(screen.getByTestId("share-group"));
      expect(await screen.findByTestId("composer-edit")).toHaveTextContent("heron note 8812");
      await tick();
      expect(screen.getByTestId("composer-edit")).toHaveTextContent("heron note 8812");
      expect(box()).toHaveValue("heron note 8813");

      await user.click(box());
      await user.keyboard("{Enter}");
      await tick();
      expect(engine.callsTo("editMessage").map((c) => c.text)).toEqual(["heron note 8813"]);
      expect(screen.queryByTestId("composer-edit")).toBeNull();
      expect(box()).toHaveValue("my draft\nshared words");
      expect(engine.callsTo("sendGroupMessage")).toEqual([]);
    });
  });
});
