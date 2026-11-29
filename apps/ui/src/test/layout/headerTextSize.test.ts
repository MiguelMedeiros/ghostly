import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout, app.accessibility

/**
 * A chat's, a group's and the chat list's header (`h-14 header-safe`) at Android's largest font sizes. The app's
 * WebView takes the system's font size as textZoom (MainActivity.kt), which grows every font, px ones too, but no rem
 * box. On the API 35 emulator at font scale 1.8 and 2, a group's name (30px) and members line (24px) needed 70px in a
 * header held at 3.5rem (56px): the name was cut by the top of the screen and the line ran over the header's edge.
 * jsdom lays nothing out, so the stylesheet is read: no rule of `.header-safe` holds it at one height.
 */
const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of every rule whose subject (the last compound of a selector) is `.header-safe`. */
const headerRules = () => [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
  .filter(([, selectors]) => selectors.split(",").some((selector) => selector.trim().split(/\s+|>|~|\+/).filter(Boolean).pop() === ".header-safe"))
  .map(([, selectors, body]) => ({ selectors: selectors.trim(), body }));

describe("a header's height", () => {
  it("is at least a 3.5rem line, never held at one: it grows with the text Android's font size grows", () => {
    const rules = headerRules();
    expect(rules.length).toBeGreaterThan(0);
    for (const { selectors, body } of rules) {
      const fixed = [...body.matchAll(/(?:^|;|\s)height\s*:\s*([^;]+)/g)].map((m) => m[1].trim()).filter((value) => value !== "auto");
      expect(fixed, `${selectors} holds the header at one height`).toEqual([]);
    }
    // On every width (an Android tablet upright is 800px wide), over the utility's `h-14`.
    const base = rules.find(({ selectors, body }) => selectors === ".header-safe" && /(?:^|;|\s)height\s*:\s*auto/.test(body));
    expect(base, "the base rule: `height: auto`").toBeDefined();
    expect(base!.body).toMatch(/min-height\s*:\s*3\.5rem\s*(;|$)/);
  });
});
