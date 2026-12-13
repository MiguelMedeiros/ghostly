// covers: app.home

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Home } from "../../pages/Home";
import { renderApp } from "../render";

/*
 * The home pane's welcome (the ghost, the name, the three promises, New chat, Join, "I already use Ghostly") sits in a
 * box that scrolls. Centred by the box, it spilled out of both ends on a short wide window, and what spilled above the
 * box's top is out of any scroll's reach: 29px of it at 844 × 390 (a phone on its side), 44px at 1280 × 360 (the ghost's
 * top). Centred by its own auto margins, it starts at the box's top when it does not fit and scrolls whole, and stays
 * centred when it does. jsdom lays nothing out, so the welcome's and the box's classes are built by Tailwind from
 * index.css, and where the welcome's top lands is worked out from the rules they get, as a browser's flex layout does.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");

type Rule = { selector: string; media: string[]; decls: Map<string, string> };

/** index.css built with `candidates`, as rules: each with its selector and the `@media` conditions around it. */
async function rulesOf(candidates: string[]): Promise<Rule[]> {
  const compiler = await compile(readFileSync(join(SRC, "index.css"), "utf8"), { base: SRC, onDependency() {} });
  const css = compiler.build(candidates).replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  const stack: { prelude: string; rule?: Rule }[] = [];
  const declare = (text: string) => {
    const own = [...stack].reverse().find((s) => s.rule)?.rule;
    const colon = text.indexOf(":");
    if (own && colon > 0) own.decls.set(text.slice(0, colon).trim(), text.slice(colon + 1).trim());
  };
  let text = "";
  for (const char of css) {
    if (char === "{") {
      const prelude = text.trim();
      text = "";
      const rule = prelude.startsWith("@") ? undefined
        : { selector: prelude, media: stack.filter((s) => s.prelude.startsWith("@media")).map((s) => s.prelude.slice(6).trim()), decls: new Map<string, string>() };
      if (rule) rules.push(rule);
      stack.push({ prelude, rule });
    } else if (char === "}") {
      declare(text);
      stack.pop();
      text = "";
    } else if (char === ";") {
      declare(text);
      text = "";
    } else text += char;
  }
  return rules;
}

type Screen = { width: number; coarse: boolean };

/** Whether `query` (a comma list of `and`ed conditions) holds on `screen`; anything else it asks does not. */
function holds(query: string, { width, coarse }: Screen): boolean {
  return query.split(",").some((one) => one.trim().split(/\s+and\s+/).every((condition) => {
    const c = condition.trim().replace(/^\(|\)$/g, "").trim();
    let m: RegExpMatchArray | null;
    if ((m = c.match(/^max-width:\s*([\d.]+)px$/))) return width <= Number(m[1]);
    if ((m = c.match(/^width\s*<\s*([\d.]+)px$/))) return width < Number(m[1]);
    if ((m = c.match(/^(?:min-width:|width\s*>=)\s*([\d.]+)px$/))) return width >= Number(m[1]);
    if ((m = c.match(/^pointer:\s*(coarse|fine)$/))) return (m[1] === "coarse") === coarse;
    return false;
  }));
}

/** `el`'s declarations on `screen` from `rules` (all Tailwind utilities, one layer: the later rule wins). */
function styleOf(rules: Rule[], el: Element, screenIs: Screen): Map<string, string> {
  const style = new Map<string, string>();
  for (const rule of rules) {
    if (!rule.media.every((q) => holds(q, screenIs))) continue;
    if (!rule.selector.split(",").some((s) => { try { return el.matches(s.trim()); } catch { return false; } })) continue;
    for (const [property, value] of rule.decls) style.set(property, value);
  }
  return style;
}

/** A length in px: Tailwind's `calc(var(--spacing) * n)` (4px a step) or px. */
function px(value: string | undefined): number {
  const steps = value?.match(/^calc\(var\(--spacing\)\s*\*\s*(-?[\d.]+)\)$/);
  if (steps) return Number(steps[1]) * 4;
  const plain = value?.match(/^(-?[\d.]+)px$/);
  return plain ? Number(plain[1]) : 0;
}

/**
 * Where the top of a flex box's only child lands, in a box `box` px high for a child `child` px high: below 0 is above
 * the box's top, which its scroll never reaches. As CSS flexbox places it: the vertical axis is the main axis of a
 * column (auto margins take only free room, then `justify-content`) and the cross axis of a row (auto margins never go
 * below 0; else `align-items`/`align-self`, where `center` overflows both ends).
 */
function childTop(boxStyle: Map<string, string>, childStyle: Map<string, string>, box: number, child: number): number {
  const free = box - child;
  const autoTop = /^auto\b/.test(childStyle.get("margin-block") ?? childStyle.get("margin-top") ?? "");
  const autoBottom = /\bauto$/.test(childStyle.get("margin-block") ?? childStyle.get("margin-bottom") ?? "");
  const column = /^column/.test(boxStyle.get("flex-direction") ?? "row");
  const centred = (value: string | undefined) => value === "center";
  if (column) {
    if (autoTop || autoBottom) return free > 0 ? (autoTop && autoBottom ? free / 2 : autoTop ? free : 0) : 0;
    if (centred(boxStyle.get("justify-content"))) return free / 2;
    return boxStyle.get("justify-content") === "flex-end" ? free : 0;
  }
  if (autoTop || autoBottom) return free > 0 ? (autoTop && autoBottom ? free / 2 : autoTop ? free : 0) : 0;
  if (centred(childStyle.get("align-self") ?? boxStyle.get("align-items"))) return free / 2;
  return 0;
}

/** The welcome and the box that scrolls it, as the home pane renders them. */
function welcome() {
  const heading = screen.getByRole("heading", { level: 1 });
  const box = [...document.querySelectorAll(".overflow-y-auto")].find((el) => el.contains(heading));
  if (!box) throw new Error("no scrolling box around the welcome");
  const child = [...box.children].find((el) => el.contains(heading));
  if (!child) throw new Error("no welcome in its box");
  return { box, child };
}

const classesOf = (...els: Element[]) => [...new Set(els.flatMap((el) => [...el.classList]))];

describe("the home pane's welcome on a short window", () => {
  // The welcome's height, and the box's on each window: the box was 58px and 88px short of it on the two short ones.
  const WELCOME = 396;
  const WINDOWS = [
    { name: "844 × 390 (a phone on its side)", screen: { width: 844, coarse: true }, box: WELCOME - 58 },
    { name: "1280 × 360", screen: { width: 1280, coarse: false }, box: WELCOME - 88 },
  ];

  it.each(WINDOWS)("scrolls to the welcome's top at $name", async ({ screen: screenIs, box: boxHeight }) => {
    renderApp(<Home />);
    const { box, child } = welcome();
    const rules = await rulesOf(classesOf(box, child));
    const top = childTop(styleOf(rules, box, screenIs), styleOf(rules, child, screenIs), boxHeight, WELCOME);
    expect(top).toBe(0);
  });

  it.each([
    { name: "1280 × 800", screen: { width: 1280, coarse: false }, box: 700 },
    { name: "375 × 667", screen: { width: 375, coarse: true }, box: 560 },
  ])("stays centred where it fits, at $name", async ({ screen: screenIs, box: boxHeight }) => {
    renderApp(<Home />);
    const { box, child } = welcome();
    const rules = await rulesOf(classesOf(box, child));
    expect(childTop(styleOf(rules, box, screenIs), styleOf(rules, child, screenIs), boxHeight, WELCOME)).toBe((boxHeight - WELCOME) / 2);
    // Across, it is centred as before: the box centres a full-width welcome of at most 388px.
    expect(styleOf(rules, box, screenIs).get("align-items")).toBe("center");
    expect(styleOf(rules, child, screenIs).get("max-width")).toBe("388px");
  });

  it("is never centred by the box that scrolls it, which would push its top out of reach", () => {
    renderApp(<Home />);
    const { box, child } = welcome();
    const boxClasses = [...box.classList];
    const vertical = boxClasses.includes("flex-col") ? /^(justify-(center|end|around|evenly)|place-content-center)$/ : /^(items-(center|end)|place-items-center)$/;
    expect(boxClasses.filter((name) => vertical.test(name))).toEqual([]);
    // It does not shrink to the box either, which would squeeze it instead of letting it scroll.
    expect([...child.classList]).toEqual(expect.arrayContaining(["my-auto", "shrink-0"]));
  });
});

describe("I already use Ghostly on the home pane", () => {
  it.each([
    { name: "a touch screen two panes wide (a phone on its side)", screen: { width: 844, coarse: true }, height: 44 },
    { name: "a tablet", screen: { width: 1024, coarse: true }, height: 44 },
    { name: "a mouse", screen: { width: 1280, coarse: false }, height: 40 },
  ])("takes taps on $height px on $name", async ({ screen: screenIs, height }) => {
    renderApp(<Home />);
    const button = screen.getByTestId("home-already");
    const rules = await rulesOf([...button.classList]);
    expect(px(styleOf(rules, button, screenIs).get("min-height"))).toBe(height);
  });
});
