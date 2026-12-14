import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout, proofs.composer

const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/composer-sheet.css"), "utf8");

describe("ComposerSheet phone 44px touch targets", () => {
  it("sizes .composer-sheet-action and phone .composer-identities-manage to at least 44px", () => {
    expect(css).toMatch(/\.composer-sheet-action\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/@media\s*\(width\s*<\s*768px\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*\.composer-sheet\s+\.composer-identities-manage\s*\{[^}]*min-height:\s*44px;[^}]*min-width:\s*44px/);
  });
});
