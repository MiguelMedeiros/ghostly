// covers: app.accessibility
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The success green (#22a55a, the same in every theme) reads about 2.8:1 as words on a light page. Wallets → New's
 * "Added" and "Ready" take a text colour that reads at WCAG AA (4.5:1) in every colour theme, dark and light, on the
 * pill's green tint over the card (and over the card's hover); the check beside them stays green, a mark that repeats
 * the word. Tech Info's forward secrecy "On" is a word too.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const CSS = readFileSync(join(SRC, "index.css"), "utf8");
const NEW_WALLET_CSS = readFileSync(join(SRC, "components/wallet/new-wallet.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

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

/** `color` at `alpha` over `under`, as `color-mix(in srgb, color 12%, transparent)` paints over a surface. */
const over = (color: string, alpha: number, under: string) => {
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map(i => Math.round(channel(color, i) * alpha + channel(under, i) * (1 - alpha)).toString(16).padStart(2, "0")).join("")}`;
};

/** The success green: a literal in index.css, the same in every theme. */
const SUCCESS = CSS.match(/--color-success:\s*(#[0-9a-f]{6});/i)?.[1];

/** The declarations of the rule whose selector list is exactly `selector`. */
function rule(css: string, selector: string): string | undefined {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g))
    if (match[1].trim() === selector) return match[2];
  return undefined;
}

/** A `var(--color-x)` colour as its hex in a theme; `--color-x: var(--theme-x)` in index.css. */
function resolve(value: string, vars: Record<string, string>): string {
  const token = value.match(/^var\(--color-([\w-]+)[,)]/)?.[1];
  if (!token) throw new Error(`not a theme colour: ${value}`);
  if (token === "success") return SUCCESS!;
  expect(CSS).toContain(`--color-${token}: var(--theme-${token});`);
  return vars[`theme-${token}`];
}

describe("words that say a thing is done", () => {
  const list = themes();
  const PILL = ".new-wallet-action[data-kind=added],.new-wallet-action[data-kind=done]";

  it("Wallets → New's Added and Ready read at WCAG AA (4.5:1) on their green tint over the card, in every colour theme", () => {
    expect(list).toHaveLength(8);
    expect(SUCCESS).toBe("#22a55a");
    const declarations = rule(NEW_WALLET_CSS, PILL);
    expect(declarations).toBeDefined();
    const words = declarations!.match(/(?:^|;)\s*color:\s*([^;]+)/)?.[1].trim();
    expect(words).toBeDefined();
    // The tint stays: green behind the words, 12 % of it.
    expect(declarations).toContain("background:color-mix(in srgb,var(--color-success,#34a853) 12%,transparent)");
    const low = list.flatMap(({ name, vars }) => ["surface", "surface-alt"].flatMap((surface) => {
      const on = over(SUCCESS!, 0.12, vars[`theme-${surface}`]);
      const ratio = contrast(resolve(words!, vars), on);
      return ratio < 4.5 ? [`${name}: ${words} on 12 % green over ${surface} is ${ratio.toFixed(2)}:1`] : [];
    }));
    // Was 2.60-2.80:1 in all four light themes.
    expect(low).toEqual([]);
  });

  it("keeps the green on the check beside them, a mark that repeats the word", () => {
    const check = rule(NEW_WALLET_CSS, ".new-wallet-action[data-kind=added] .new-wallet-check,.new-wallet-action[data-kind=done] .new-wallet-check");
    expect(check).toBeDefined();
    expect(check).toMatch(/color:\s*var\(--color-success/);
  });

  it("Tech Info's forward secrecy On is in the primary text colour, which reads on the dialog in every colour theme", () => {
    const chat = readFileSync(join(SRC, "pages/Chat.tsx"), "utf8");
    const row = chat.slice(chat.indexOf("function ForwardSecrecyRow"), chat.indexOf("function LastSyncRow"));
    expect(row).toContain('state === "on" ? "text-text-primary" : "text-text-secondary"');
    expect(row).not.toContain("text-success");
    // The dialog is bg-surface-alt.
    expect(chat).toMatch(/aria-labelledby="chat-tech-info-title"\s+className="[^"]*\bbg-surface-alt\b/);
    const low = list.map(({ name, vars }) => [name, contrast(vars["theme-text-primary"], vars["theme-surface-alt"])] as const).filter(([, ratio]) => ratio < 4.5);
    expect(low).toEqual([]);
  });
});
