import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RichText } from "../../components/rich/RichText";
import { parseMessage, type Segment } from "../../lib/parse";
import { renderApp } from "../render";

// covers: chat.rich.mdlinks

const EVIL = "https://evil.example/login";
/** Every markdown link of the message's paragraphs, in order, spans included. */
const links = (text: string) => {
  const out: Segment[] = [];
  const walk = (segs: Segment[]) => segs.forEach((s) => (s.type === "span" ? walk(s.children) : s.type === "atom" && s.kind === "md-link" ? out.push(s) : null));
  parseMessage(text).forEach((b) => b.type === "paragraph" && walk(b.segments));
  return out.map((s) => (s as { data: { showUrl: boolean } }).data.showUrl);
};

describe("links drawn touching each other or a word", () => {
  it("read as one text: a host split across them shows the address", () => {
    expect(links(`[paypal](${EVIL})[.com](${EVIL})`)).toEqual([true, true]);
    expect(links(`[https://paypal](${EVIL})[.com/login](${EVIL})`)).toEqual([true, true]);
    expect(links(`[paypal.](${EVIL})[com](${EVIL})`)).toEqual([true, true]);
    expect(links(`_[paypal](${EVIL})[.com](${EVIL})_`)).toEqual([true, true]);
    expect(links(`[**paypal**](${EVIL})[.com](${EVIL})`)).toEqual([true, true]);
    expect(links(`Log in at [paypal](${EVIL}).com`)).toEqual([true]);
    expect(links(`paypal[.com](${EVIL})`)).toEqual([true]);
    expect(links(`‮moc.[lapyap](${EVIL})`)).toEqual([true]);
  });

  it("leave links apart, and a split of the link's own host, alone", () => {
    expect(links(`[paypal](${EVIL}) [.com](${EVIL})`)).toEqual([false, false]);
    expect(links(`See [the docs](https://ghostly.tools/docs).`)).toEqual([false]);
    expect(links(`([docs](https://ghostly.tools/docs))`)).toEqual([false]);
    expect(links(`[ghostly](https://ghostly.tools)[.tools](https://ghostly.tools)`)).toEqual([false, false]);
  });

  it("read thousands of touching links in bounded time, the address shown past a host's length", () => {
    const many = Array.from({ length: 3000 }, (_, i) => `[a${i}](https://h${i}.example)`).join("");
    const started = performance.now();
    const shows = links(many);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(shows.every(Boolean)).toBe(true);
    expect(links(`${"x".repeat(300)}[docs](https://ghostly.tools)`)).toEqual([true]);
  });

  it("draw the address in the bubble, not the joined text", () => {
    renderApp(<RichText text={`[paypal](${EVIL})[.com](${EVIL})`} testId="post" />);
    expect(screen.getByTestId("post")).not.toHaveTextContent("paypal.com");
    expect(screen.getAllByTestId("rich-md-link").map((a) => a.getAttribute("data-shows"))).toEqual(["url", "url"]);
  });
});
