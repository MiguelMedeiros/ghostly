import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout

const here = fileURLToPath(import.meta.url);
const css = readFileSync(join(here, "../../../index.css"), "utf8");
const tabBar = readFileSync(join(here, "../../../components/MobileTabBar.tsx"), "utf8");
const composer = readFileSync(join(here, "../../../components/MessageInput.tsx"), "utf8");

type Rule = { media: string; selector: string; body: string };

/** Every style rule of the sheet with the at-rules around it (comments dropped), enough to find one declaration. */
function rules(text: string): Rule[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") {
      const head = src.slice(start, i).trim();
      if (head.startsWith("@")) {
        stack.push(head);
        start = i + 1;
      } else {
        const end = src.indexOf("}", i);
        out.push({ media: stack.join(" "), selector: head, body: src.slice(i + 1, end) });
        i = end;
        start = end + 1;
      }
    } else if (ch === "}") {
      stack.pop();
      start = i + 1;
    } else if (ch === ";" && stack.length === 0) {
      start = i + 1;
    }
  }
  return out;
}

function paddingBottom(media: string, selector: string): string {
  const rule = rules(css).find((r) => r.media === media && r.selector === selector && /padding-bottom\s*:/.test(r.body));
  const value = rule?.body.match(/padding-bottom\s*:\s*([^;]+)/)?.[1].trim();
  if (!value) throw new Error(`no padding-bottom for ${selector} in ${media}`);
  return value;
}

/** What the browser computes for a length made of rem, px, env(safe-area-inset-bottom), calc(), max() and min(). */
function px(value: string, inset: number): number {
  const expr = value
    .replace(/env\(\s*safe-area-inset-bottom\s*\)/g, `${inset}px`)
    .replace(/(\d*\.?\d+)rem/g, (_, n: string) => `${Number(n) * 16}px`)
    .replace(/(\d*\.?\d+)px/g, "$1")
    .replace(/calc\(/g, "(")
    .replace(/max\(/g, "Math.max(")
    .replace(/min\(/g, "Math.min(");
  if (!/^(?:[\d\s.+\-*/(),]|Math\.max|Math\.min)+$/.test(expr)) throw new Error(`cannot compute ${value}`);
  return Function(`"use strict"; return (${expr});`)() as number;
}

const PHONE = "@media (width < 768px)";
const HOME_INDICATOR = 34; // An iPhone with Face ID, held upright.

describe("the space under the composer on a phone", () => {
  it("the composer is the one that carries the bottom inset", () => {
    expect(composer).toMatch(/data-composer className="[^"]*\bcomposer-safe\b/);
  });

  it("takes the home indicator's inset once, with no full padding on top of it", () => {
    const value = paddingBottom(PHONE, ".composer-safe");
    const under = px(value, HOME_INDICATOR);
    expect(under).toBeGreaterThanOrEqual(HOME_INDICATOR);
    expect(under).toBeLessThanOrEqual(HOME_INDICATOR + 8);
  });

  it("keeps today's 10px where there is no inset (Android, a browser tab)", () => {
    expect(px(paddingBottom(PHONE, ".composer-safe"), 0)).toBe(10);
  });

  it("stands on the keyboard with 10px under the field, and no inset left over", () => {
    const value = paddingBottom(PHONE, 'html[data-keyboard="true"] .composer-safe');
    expect(px(value, HOME_INDICATOR)).toBe(10);
    expect(px(value, 0)).toBe(10);
  });

  it("the tab bar takes the inset once too", () => {
    expect(tabBar).toMatch(/className="mobile-tabs [^"]*\bpb-safe\b/);
    expect(tabBar).not.toMatch(/className="mobile-tabs [^"]*\bpb-\d/);
    expect(px(paddingBottom("", ".pb-safe"), HOME_INDICATOR)).toBe(HOME_INDICATOR);
  });
});
