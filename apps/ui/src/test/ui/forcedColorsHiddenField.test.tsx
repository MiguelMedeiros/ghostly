import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { JoinDialog } from "../../components/JoinDialog";
import { renderApp } from "../render";

// covers: app.accessibility, app.theme

/**
 * A field hidden for its label's sake (`sr-only`): Join's "Open image", Profile's picture, a group's picture,
 * Wallet Send's picture, the status picker's choices. Its label drew the keyboard focus with a Tailwind ring, a
 * box-shadow, which forced colors (Windows Contrast themes) drop, and forced colors' own outline (index.css) went on the
 * field, which `sr-only` clips to nothing: with the focus on it, nothing on screen said where it was. What the browser
 * draws is e2e/web/forced-colors-focus.spec.ts.
 */
/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const SRC = join(fileURLToPath(import.meta.url), "../../..");
const CSS = readFileSync(join(SRC, "index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const FORCED = "@media (forced-colors: active)";

/** Every `@media (forced-colors: active)` block's rules: selector -> declarations. */
function forcedRules(): Map<string, Record<string, string>> {
  const rules = new Map<string, Record<string, string>>();
  for (let start = CSS.indexOf(FORCED); start >= 0; start = CSS.indexOf(FORCED, start + 1)) {
    const open = CSS.indexOf("{", start);
    let depth = 1, i = open + 1;
    for (; depth > 0; i++) depth += CSS[i] === "{" ? 1 : CSS[i] === "}" ? -1 : 0;
    for (const [, selector, body] of CSS.slice(open + 1, i - 1).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const decls: Record<string, string> = {};
      for (const [, name, value] of body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) decls[name] = value.trim();
      rules.set(selector.trim(), decls);
    }
  }
  return rules;
}

describe("a field hidden for its label's sake, with the keyboard focus, in forced colors", () => {
  it("draws the focus's outline on the label that holds it (index.css)", () => {
    const label = [...forcedRules()].find(([selector]) => /:has\(>\s*\.sr-only:focus-visible/.test(selector));
    expect(label, `a label holding a focused .sr-only field, inside ${FORCED}`).toBeDefined();
    expect(label![1].outline).toMatch(/^2px solid Highlight/);
  });

  it("Join's Open image is such a field, right inside its label", () => {
    renderApp(<JoinDialog onJoin={() => {}} onClose={() => {}} />);
    const field = screen.getByLabelText("Open image");
    expect(field).toHaveAttribute("type", "file");
    expect(field).toHaveClass("sr-only");
    expect(field.parentElement?.tagName).toBe("LABEL");
  });
});
