import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio, app.accessibility, app.theme

const TABS = ["builder", "inspector", "market", "evidence"] as const;
/** The keyboard focus's mark on a tab: an accent outline 2px off the tab, so the list's own surface shows between. */
const MARK = ["focus-visible:outline-2", "focus-visible:outline-offset-2", "focus-visible:outline-accent"];

const classes = (el: Element) => el.className.split(/\s+/);
const CSS = readFileSync(join(fileURLToPath(import.meta.url), "../../..", "index.css"), "utf8");

/**
 * The Studio's chosen tab is filled with the accent, and the keyboard focus was an accent ring right on its edge
 * (`ring-2 ring-accent`, no offset): on the tab that has the focus most of the time it read only as a pill 2px
 * bigger. Every tab now shows the focus with an accent outline 2px off its edge, as the app's skip link does on its
 * accent fill: a band of the tab list's surface between the outline and the fill.
 */
describe("PLS Escrow Studio's tabs, the keyboard focus's mark", () => {
  it("is an outline 2px off every tab, the chosen (filled) one too, not a ring on its edge", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    const tab = (id: (typeof TABS)[number]) => screen.getByTestId(`pls-tab-${id}`);
    for (const id of TABS) {
      expect(classes(tab(id)), id).toEqual(expect.arrayContaining(MARK));
      expect(classes(tab(id)), id).not.toContain("focus-visible:outline-none");
      expect(classes(tab(id)).filter(c => c.startsWith("focus-visible:ring")), id).toEqual([]);
    }

    // The chosen tab, filled, keeps the mark when the arrows move the focus and the choice onto it.
    tab("builder").focus();
    await user.keyboard("{ArrowRight}");
    expect(tab("inspector")).toHaveFocus();
    expect(tab("inspector")).toHaveAttribute("aria-selected", "true");
    expect(classes(tab("inspector"))).toEqual(expect.arrayContaining(["bg-accent", ...MARK]));
  });

  it("sits on the tab list's surface, inside the list's padding and gaps", () => {
    renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    const list = classes(screen.getByRole("tablist"));
    // The 2px band and the 2px outline (4px off the tab) fit in the list's 6px padding and 6px gaps: the mark never
    // lands on a neighbouring tab or on the panel around the list.
    expect(list).toEqual(expect.arrayContaining(["bg-surface", "p-1.5", "gap-1.5"]));
  });

  it("in forced colors, keeps its 2px band between the Highlight outline and the chosen tab's Highlight fill", () => {
    renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    const chosen = classes(screen.getByTestId("pls-tab-builder"));
    expect(chosen).toEqual(expect.arrayContaining(["forced-colors:bg-[color:Highlight]", "focus-visible:outline-offset-2"]));
    expect(chosen).not.toContain("focus-visible:ring-inset");
    // The app's forced-colors focus rule draws the mark with the `outline` shorthand, which leaves the offset alone.
    const rule = CSS.match(/:focus-visible:not\(\[tabindex="-1"\]\)\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("outline: 2px solid Highlight");
    expect(rule).not.toContain("outline-offset");
  });
});

/** Each theme block's custom properties by its selector list, and the 8 themes over their scheme's base (as colorSwatches.test.tsx). */
function themes(): { name: string; vars: Record<string, string> }[] {
  const all = CSS.split("}").map(chunk => chunk.split("{")).filter(parts => parts.length === 2).map(([selector, body]) => ({
    selector: selector.replace(/\/\*[\s\S]*?\*\//g, "").split(";").pop()!.trim(),
    vars: Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])),
  })).filter(block => block.selector.startsWith(":root"));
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

describe("PLS Escrow Studio's tabs, the keyboard focus's mark, seen", () => {
  it("reaches 3:1 against the band of surface on both its sides (the outline, and the chosen tab's fill), in every theme", () => {
    const list = themes();
    expect(list).toHaveLength(8);
    // Outline (accent) | band (surface) | fill (accent): one pair, accent on surface, on both edges of the band.
    const below = list
      .map(({ name, vars }) => ({ name, ratio: Math.round(contrast(vars["theme-accent"], vars["theme-surface"]) * 100) / 100 }))
      .filter(({ ratio }) => ratio < 3);
    expect(below).toEqual([]);
  });
});
