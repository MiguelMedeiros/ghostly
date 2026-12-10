import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout, proofs.page

const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/identities/contact-panel.css"), "utf8");

function blockOf(source: string, query: string): string {
  const start = source.indexOf(`${query}{`);
  if (start < 0) return "";
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return "";
}

describe("ContactIdentitiesPanel phone sheet safe areas and 44px targets", () => {
  it("pads left, right, and bottom safe areas and bounds top safe-area height", () => {
    const mobile = blockOf(css, "@media (max-width: 767px)");
    expect(mobile).toMatch(/padding-left:\s*env\(safe-area-inset-left\)/);
    expect(mobile).toMatch(/padding-right:\s*env\(safe-area-inset-right\)/);
    expect(mobile).toMatch(/padding-bottom:\s*env\(safe-area-inset-bottom\)/);
    expect(mobile).toMatch(/max-height:\s*min\(90dvh,\s*calc\(100dvh\s*-\s*env\(safe-area-inset-top\)\s*-\s*1rem\)\)/);
    expect(mobile).not.toMatch(/padding-inline-(?:start|end)/);
  });

  // A phone on its side is 768 px wide or more (874 × 402), as is a tablet: the panel lies beside or over the chat,
  // still under a thumb and over the home indicator.
  it("sizes the controls to 44px on a phone and on any touch screen, after their base sizes", () => {
    const touch = blockOf(css, "@media (max-width: 767px), (pointer: coarse)");
    expect(touch).toMatch(/\.contact-panel-close\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/);
    expect(touch).toMatch(/\.contact-card-action[^{]*\{[^}]*min-height:\s*44px/);
    expect(touch).toMatch(/\.contact-card-nostr\s+button[^{]*\{[^}]*min-height:\s*44px/);
    // Back to cards (FlipTurnButton) is 44 px tall only under 768 px of its own (max-md).
    expect(touch).toMatch(/\.contact-card-back\s+\.deck-flip-turn[^{]*\{[^}]*min-height:\s*44px/);
    expect(css.indexOf("@media (max-width: 767px), (pointer: coarse)")).toBeGreaterThan(css.indexOf(".contact-card-nostr button"));
  });

  it("ends the scrolled body clear of the bottom safe area from 768px wide", () => {
    expect(blockOf(css, "@media (min-width: 768px)")).toMatch(
      /\.contact-panel-body\s*\{[^}]*padding-bottom:\s*calc\(20px\s*\+\s*env\(safe-area-inset-bottom\)\)/,
    );
  });
});
