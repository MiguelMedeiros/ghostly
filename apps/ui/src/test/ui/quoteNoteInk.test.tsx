import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MessageBubble } from "../../components/MessageBubble";
import type { ChatMessage } from "../../lib/types";
import { renderApp } from "../render";

// covers: app.accessibility

/**
 * A reply's quote in my own bubble says "Not found in this chat" or, tapped, "The original is not in this chat". It is
 * small print in a bubble, so it reads at 3:1 or more there (e2e/web/bubble-contrast.spec.ts), on the sent bubble under
 * the quote's own tint, in every colour theme. The muted ink is made for the pages and the received bubble only
 * (mutedInk.test.ts): on Classic and Cyan dark's sent bubble it read 2.6-2.8:1.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const CSS = readFileSync(join(SRC, "index.css"), "utf8");

/** Each theme block's custom properties, by its selector list (as mutedInk.test.ts reads them). */
function blocks(): { selector: string; vars: Record<string, string> }[] {
  const out: { selector: string; vars: Record<string, string> }[] = [];
  for (const match of CSS.matchAll(/(:root[^{,]*(?:,\s*:root[^{,]*)*)\{([^}]*)\}/g)) {
    const vars: Record<string, string> = {};
    for (const [, name, value] of match[2].matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[name] = value.trim();
    out.push({ selector: match[1].trim(), vars });
  }
  return out;
}

/** The 8 themes (4 colour themes, dark and light): each one's own block over its scheme's base block. */
function themes(): { name: string; vars: Record<string, string> }[] {
  const all = blocks();
  const base = (scheme: "dark" | "light") => all.find(b => scheme === "dark" ? b.selector.startsWith(":root,") : b.selector.startsWith(':root[data-theme="light"],'))!.vars;
  return ["classic", "monochrome", "cyan", "purple"].flatMap(color => (["dark", "light"] as const).map(scheme => {
    const own = all.find(b => b.selector.includes(`[data-theme="${scheme}"][data-color-theme="${color}"]`))!.vars;
    return { name: `${color} ${scheme}`, vars: { ...base(scheme), ...own } };
  }));
}

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** `color` at `alpha` over `under`, as the page paints `bg-text-primary/5`. */
const over = (color: string, alpha: number, under: string) => {
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map(i => Math.round(channel(color, i) * alpha + channel(under, i) * (1 - alpha)).toString(16).padStart(2, "0")).join("")}`;
};

/** A `text-<token>` or `bg-<token>/<percent>` class of `element`, as the token and its alpha. */
function paint(element: HTMLElement, prefix: "text" | "bg"): { token: string; alpha: number } {
  const found = [...element.classList].map(c => new RegExp(`^${prefix}-(text-[a-z]+)(?:/(\\d+))?$`).exec(c)).find(Boolean);
  if (!found) throw new Error(`no ${prefix}-text-* class on ${element.outerHTML}`);
  return { token: `theme-${found[1]}`, alpha: found[2] ? Number(found[2]) / 100 : 1 };
}

const WIRE = "A".repeat(22), OTHER = "B".repeat(22);

describe("the note under a reply's quote in my own bubble", () => {
  it("reads at 3:1 or more on the sent bubble under the quote's tint, in every colour theme", () => {
    // My reply names a line of the contact's never here: the quote says it was not found in this chat.
    const reply: ChatMessage = { id: `me_${OTHER}`, text: "as you said", sender: "me", timestamp: 1_700_000_000_000, replyTo: { id: WIRE, snippet: "lunch at noon?", from: "peer" } };
    renderApp(<MessageBubble message={reply} peerPubKey="peer" quote={{ state: "unverified", name: "Alice", snippet: "lunch at noon?", mine: false }} />);
    const ink = paint(screen.getByTestId("reply-quote-note"), "text");
    const tint = paint(screen.getByTestId("message-quote"), "bg");
    const list = themes();
    expect(list).toHaveLength(8);
    const weak = list.flatMap(({ name, vars }) => {
      const under = over(vars[tint.token], tint.alpha, vars["theme-sent-bg"]);
      const ratio = contrast(over(vars[ink.token], ink.alpha, under), under);
      return ratio < 3 ? [`${name}: ${ratio.toFixed(2)}:1`] : [];
    });
    expect(weak).toEqual([]);
  });
});
