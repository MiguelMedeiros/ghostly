import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "../../components/Sidebar";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { renderApp } from "../render";
import { windowIs } from "../viewport";

// covers: app.mobile-layout

/*
 * The chat list's header on a touch screen 768px wide or more (a phone on its side, 874 × 402, and a tablet): two panes,
 * so the list is the desktop's, and its logo, New, New's arrow, Join and the fold toggle took taps on the mouse's 40px
 * (the arrow 24px wide), where a phone held upright gives each a thumb's 44. The header is rendered as the app draws it,
 * its classes built by Tailwind from index.css, and each control's size read from the rules a screen of that kind meets.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");

type Rule = { selector: string; after: boolean; media: string[]; layered: boolean; order: number; decls: Map<string, string> };

/** index.css built with `candidates`, as rules: each with its selector, the `@media` around it and whether it is in a layer. */
async function rulesOf(candidates: string[]): Promise<Rule[]> {
  const compiler = await compile(readFileSync(join(SRC, "index.css"), "utf8"), { base: SRC, onDependency() {} });
  const css = compiler.build(candidates).replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  const stack: { prelude: string; rule?: Rule }[] = [];
  let text = "";
  for (const char of css) {
    if (char === "{") {
      const prelude = text.trim();
      text = "";
      let rule: Rule | undefined;
      if (!prelude.startsWith("@")) {
        // A nested `&::after` is its parent's selector with the pseudo-element.
        const parent = [...stack].reverse().find((s) => s.rule)?.rule;
        const after = prelude.includes("::after") || !!parent?.after;
        // Not the `\:after` of a class's name (`.touch\:after\:-end-3`).
        const own = prelude.replace(/&/g, parent?.selector ?? "").replace(/(?<!\\)::?(after|before)/g, "");
        rule = { selector: own, after, media: stack.filter((s) => s.prelude.startsWith("@media")).map((s) => s.prelude.slice(6).trim()), layered: stack.some((s) => s.prelude.startsWith("@layer")), order: rules.length, decls: new Map() };
        rules.push(rule);
      }
      stack.push({ prelude, rule });
    } else if (char === "}") {
      const own = stack[stack.length - 1]?.rule;
      if (own && text.includes(":")) own.decls.set(text.slice(0, text.indexOf(":")).trim(), text.slice(text.indexOf(":") + 1).trim());
      stack.pop();
      text = "";
    } else if (char === ";") {
      const own = [...stack].reverse().find((s) => s.rule)?.rule;
      if (own && text.includes(":")) own.decls.set(text.slice(0, text.indexOf(":")).trim(), text.slice(text.indexOf(":") + 1).trim());
      text = "";
    } else text += char;
  }
  return rules;
}

type Screen = { width: number; coarse: boolean };

/** Whether `query` (a comma list of `and`ed conditions) holds on `screen`; anything else asked of it does not. */
function holds(query: string, { width, coarse }: Screen): boolean {
  return query.split(",").some((one) => one.trim().split(/\s+and\s+/).every((condition) => {
    const c = condition.trim().replace(/^\(|\)$/g, "").trim();
    let m: RegExpMatchArray | null;
    if ((m = c.match(/^width\s*<\s*([\d.]+)px$/)) || (m = c.match(/^max-width:\s*([\d.]+)px$/))) return c.startsWith("max") ? width <= Number(m[1]) : width < Number(m[1]);
    if ((m = c.match(/^width\s*>=\s*([\d.]+)px$/)) || (m = c.match(/^min-width:\s*([\d.]+)px$/))) return width >= Number(m[1]);
    if ((m = c.match(/^pointer:\s*(coarse|fine)$/))) return (m[1] === "coarse") === coarse;
    return false;
  }));
}

/** A length in px: Tailwind's `calc(var(--spacing) * n)` (4px a step) or px. */
function px(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const steps = value.match(/^calc\(var\(--spacing\)\s*\*\s*(-?[\d.]+)\)$/);
  if (steps) return Number(steps[1]) * 4;
  const plain = value.match(/^(-?[\d.]+)px$/);
  return plain ? Number(plain[1]) : undefined;
}

/** `property` of `el` (or of its ::after) on `screen`: an unlayered rule over a layered one, else the later one. */
function valueOf(rules: Rule[], el: Element, property: string, screen: Screen, after = false): number | undefined {
  const met = rules.filter((r) => r.after === after && r.decls.has(property) && r.media.every((q) => holds(q, screen)) && r.selector.split(",").some((s) => {
    try { return el.matches(s.trim()); } catch { return false; }
  }));
  met.sort((a, b) => Number(a.layered) - Number(b.layered) || b.order - a.order);
  return px(met.find((r) => !r.layered)?.decls.get(property) ?? met[0]?.decls.get(property));
}

describe("the chat list's header on a touch screen", () => {
  afterEach(() => vi.restoreAllMocks());

  const controls = () => ({
    logo: screen.getByRole("link", { name: "Ghostly" }),
    "New chat": screen.getByTestId("sidebar-new-chat"),
    Join: screen.getByRole("button", { name: "Join chat" }),
    "fold toggle": screen.getByTestId("chat-list-toggle"),
  });

  /** Each control's height and width where a tap lands (New's arrow: its own width and its ::after past its end). */
  async function sizes(screenIs: Screen) {
    const all = { ...controls(), arrow: screen.getByTestId("sidebar-new-more") };
    const classes = [...new Set(Object.values(all).flatMap((el) => [...el.classList]))];
    const rules = await rulesOf(classes);
    const out: Record<string, { height: number; width: number }> = {};
    for (const [name, el] of Object.entries(all)) {
      const height = Math.max(valueOf(rules, el, "min-height", screenIs) ?? 0, valueOf(rules, el, "height", screenIs) ?? 0);
      let width = Math.max(valueOf(rules, el, "min-width", screenIs) ?? 0, valueOf(rules, el, "width", screenIs) ?? 0);
      if (name === "arrow") width -= Math.min(0, valueOf(rules, el, "inset-inline-end", screenIs, true) ?? 0);
      out[name] = { height, width };
    }
    return out;
  }

  it("gives the logo, New, its arrow, Join and the fold toggle a thumb's 44px on a phone on its side, and leaves a mouse's 40", async () => {
    windowIs(false);
    renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    expect(screen.getByTestId("sidebar")).not.toHaveAttribute("data-collapsed");

    // The logo and New hold their words: their widths are the words', not a rule's, and only their heights are asked.
    const touch = await sizes({ width: 874, coarse: true });
    const small = Object.entries(touch).filter(([name, { height, width }]) => height < 44 || (!["logo", "New chat"].includes(name) && width < 44)).map(([name, s]) => `${name} ${s.width}×${s.height}`);
    expect(small, "on a 874px touch screen").toEqual([]);
    expect((await sizes({ width: 1024, coarse: true })).arrow, "a tablet").toEqual({ height: 44, width: 44 });

    // A mouse keeps the header as it was.
    const mouse = await sizes({ width: 1280, coarse: false });
    expect(mouse.arrow).toEqual({ height: 40, width: 24 });
    expect(mouse.Join.height).toBe(40);
  });
});
