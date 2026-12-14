import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout, apps.view

const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8");

describe("standalone full-screen Mini-App phone safe areas", () => {
  it("pads .app-alone with physical left, right, and bottom safe areas and never uses logical inline padding for physical notches", () => {
    const appAloneBlock = css.match(/(?:^|\n)\.app-alone\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(appAloneBlock).toMatch(/padding-left:\s*env\(safe-area-inset-left\)/);
    expect(appAloneBlock).toMatch(/padding-right:\s*env\(safe-area-inset-right\)/);
    expect(appAloneBlock).toMatch(/padding-bottom:\s*env\(safe-area-inset-bottom\)/);

    const barBlock = css.match(/(?:^|\n)\.alone-bar\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(barBlock).toMatch(/padding-top:\s*max\(0\.5rem,\s*env\(safe-area-inset-top\)\)/);
    expect(barBlock).not.toMatch(/padding-inline-(?:start|end)/);

    const kbBlock = css.match(/html\[data-keyboard="true"\]\s+\.fixed\.inset-0\.app-alone\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(kbBlock).toMatch(/bottom:\s*calc\(100%\s*-\s*var\(--app-height,\s*100%\)\)/);
    expect(kbBlock).toMatch(/padding-bottom:\s*0\b/);
  });
});
