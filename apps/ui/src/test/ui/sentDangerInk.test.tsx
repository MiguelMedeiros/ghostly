// covers: app.accessibility
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MessageBubble } from "../../components/MessageBubble";
import type { ChatMessage } from "../../lib/types";
import { renderApp } from "../render";

/**
 * Red words on my own bubble (a voice, a file or a video that failed, a mark's line) are small text: 4.5:1 or more on
 * the sent bubble in every colour theme. Danger's ink read 3.9:1 on Classic dark's green; a sent bubble there takes a
 * lighter ink of its own, and nothing else changes: the palette, the received bubble, a card (which stands on a received
 * bubble's colour on both sides) and the pages keep danger's ink.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const CSS = readFileSync(join(SRC, "index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const rules = () => [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1].trim(), body: m[2] }));
const vars = (body: string) => Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));

/** The 8 themes: each one's own block over its scheme's base block (the first block naming it, as the other ink tests). */
function themes(): { color: string; scheme: "dark" | "light"; vars: Record<string, string> }[] {
  const all = rules().filter(r => r.selector.startsWith(":root"));
  const base = (scheme: "dark" | "light") => vars(all.find(r => scheme === "dark" ? r.selector.startsWith(":root,") : r.selector.startsWith(':root[data-theme="light"],'))!.body);
  return ["classic", "monochrome", "cyan", "purple"].flatMap(color => (["dark", "light"] as const).map(scheme => {
    const own = vars(all.find(r => r.selector.split(",").some(s => s.trim() === `:root[data-theme="${scheme}"][data-color-theme="${color}"]`))!.body);
    return { color, scheme, vars: { ...base(scheme), ...own } };
  }));
}

/** The rules that set danger's ink below the root, by selector. */
const scoped = () => rules().filter(r => /--color-danger-ink\s*:/.test(r.body) && !r.selector.includes("@theme"));

/** The danger ink a sent bubble's words take in a theme: the scoped override when its selector names that theme. */
function sentInk(color: string, scheme: string, fallback: string): string {
  const own = scoped().find(r => r.selector.split(",").some(s => s.trim() === `:root[data-theme="${scheme}"][data-color-theme="${color}"] .bg-sent-bg`));
  return own ? vars(own.body)["color-danger-ink"] : fallback;
}

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

describe("red words on my own bubble", () => {
  it("read at 4.5:1 or more on the sent bubble in every colour theme, Classic dark included", () => {
    const list = themes();
    expect(list).toHaveLength(8);
    const weak = list.flatMap(({ color, scheme, vars: v }) => {
      const ink = sentInk(color, scheme, v["theme-danger-ink"]);
      const ratio = contrast(ink, v["theme-sent-bg"]);
      return ratio < 4.5 ? [`${color} ${scheme}: ${ink} on ${v["theme-sent-bg"]} is ${ratio.toFixed(2)}:1`] : [];
    });
    expect(weak).toEqual([]);
  });

  it("the lighter ink is scoped to Classic dark's sent bubble only; the palette and every other surface keep danger's ink", () => {
    expect(scoped().map(r => r.selector)).toEqual([':root[data-theme="dark"][data-color-theme="classic"] .bg-sent-bg']);
    expect(CSS).toContain("--color-danger-ink: var(--theme-danger-ink);");
    // Received bubbles and a card on either side (`.status-card-surface`, a received bubble's colour: an app card's
    // Stopped and its error line) take the theme's own ink, at 4.5:1 or more.
    const weak = themes().flatMap(({ color, scheme, vars: v }) => {
      const ratio = contrast(v["theme-danger-ink"], v["theme-received-bg"]);
      return ratio < 4.5 ? [`${color} ${scheme}: ${ratio.toFixed(2)}:1`] : [];
    });
    expect(weak).toEqual([]);
    expect(rules().find(r => r.selector === ".status-card-surface")!.body).toMatch(/background-color:\s*var\(--color-received-bg\)/);
  });

  it("the scope is the class my own bubble draws: a failed message's red mark sits inside it", () => {
    const failed: ChatMessage = { id: "me_1", text: "lunch at noon?", sender: "me", timestamp: 1_700_000_000_000, delivery: "failed", deliveryError: "The contact's app is closed" };
    const { container } = renderApp(<MessageBubble message={failed} peerPubKey="peer" />);
    const red = container.querySelectorAll(".text-danger-ink");
    expect(red.length).toBeGreaterThan(0);
    for (const element of red) expect(element.closest(".bg-sent-bg"), element.outerHTML).toBe(screen.getByText("lunch at noon?").closest("[data-message-bubble]"));
  });
});
