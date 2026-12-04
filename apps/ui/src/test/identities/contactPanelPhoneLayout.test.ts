import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout, proofs.page

const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/identities/contact-panel.css"), "utf8");

function mobileBlockOf(source: string): string {
  const start = source.indexOf("@media (max-width: 767px)");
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
  it("pads left, right, and bottom safe areas, bounds top safe-area height, and sizes phone controls to at least 44px", () => {
    const mobile = mobileBlockOf(css);
    expect(mobile).toMatch(/padding-left:\s*env\(safe-area-inset-left\)/);
    expect(mobile).toMatch(/padding-right:\s*env\(safe-area-inset-right\)/);
    expect(mobile).toMatch(/padding-bottom:\s*env\(safe-area-inset-bottom\)/);
    expect(mobile).toMatch(/max-height:\s*min\(90dvh,\s*calc\(100dvh\s*-\s*env\(safe-area-inset-top\)\s*-\s*1rem\)\)/);
    expect(mobile).not.toMatch(/padding-inline-(?:start|end)/);

    expect(mobile).toMatch(/\.contact-panel-close\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/);
    expect(mobile).toMatch(/\.contact-card-action[^{]*\{[^}]*min-height:\s*44px/);
    expect(mobile).toMatch(/\.contact-card-nostr\s+button[^{]*\{[^}]*min-height:\s*44px/);
    expect(css.lastIndexOf("@media (max-width: 767px)")).toBeGreaterThan(css.indexOf(".contact-card-nostr button"));
  });
});
