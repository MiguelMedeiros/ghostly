import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.theme

/**
 * Every colour a theme sets is read somewhere. Each theme block of index.css repeats its `--theme-*` colours, and the
 * app's CSS carries every one of them whether or not anything reads it: the accent's dim shade and the chat pattern
 * were set in all 8 themes with nothing reading either. A `--color-*` token of `@theme` is read through a class or a
 * `var()`; Tailwind writes a class only for a name it finds spelled out in the sources (`@source "./"`, not the tests),
 * so the same search over the same files tells which tokens a class reads.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const CSS = readFileSync(join(SRC, "index.css"), "utf8");

/** The app's sources as Tailwind reads them: everything under src but the tests. */
function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === join(SRC, "test") ? [] : sources(path);
    return /\.(tsx?|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && path !== join(SRC, "index.css") ? [readFileSync(path, "utf8")] : [];
  });
}
const OTHERS = sources().join("\n");
const ALL = `${CSS}\n${OTHERS}`;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const declared = (prefix: string, text: string) => [...new Set([...text.matchAll(new RegExp(`(?<![\\w-])--(${prefix}-[\\w-]+)\\s*:`, "g"))].map(m => m[1]))];
/** Where a custom property is read rather than set: in a `var()`, or named as a string (getPropertyValue). */
const readIn = (text: string, name: string) => new RegExp(`--${escape(name)}(?![\\w-])(?!\\s*:)`).test(text);
const read = (name: string) => readIn(ALL, name);
/** The utilities that take a colour, as in `bg-x`, `hover:text-x`, `ring-x/50` (not a test id such as `chat-row-unread`). */
const UTILITIES = "bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|inset-ring|shadow|inset-shadow|outline|fill|stroke|from|via|to|divide|placeholder|decoration|accent|caret";
const classOf = (color: string) => new RegExp(`(?:^|[\\s"'\`:!])(?:${UTILITIES})-${escape(color)}(?:/[\\w.%[\\]]+)?(?=[\\s"'\`]|$)`, "m").test(ALL);

const THEME = CSS.match(/@theme\s*\{([\s\S]*?)\n\}/)![1];
/** The @theme tokens something reads, each with what it is set to. */
const usedColors = () => [...THEME.matchAll(/(?<![\w-])--(color-[\w-]+)\s*:([^;]+);/g)]
  .filter(([, name]) => read(name) || classOf(name.slice("color-".length)));

describe("theme tokens", () => {
  it("uses every --color-* token of @theme in a class or a var()", () => {
    const colors = declared("color", THEME);
    expect(colors).toContain("color-accent");
    const used = usedColors().map(([, name]) => name);
    expect(colors.filter(name => !used.includes(name))).toEqual([]);
  });

  it("reads every --theme-* colour a theme block sets, other than through a token nothing uses", () => {
    const themeVars = declared("theme", CSS);
    expect(themeVars.length).toBeGreaterThan(30);
    // index.css with @theme cut down to the tokens something uses, and every other source.
    const readers = `${CSS.replace(THEME, usedColors().map(([, , value]) => value).join("\n"))}\n${OTHERS}`;
    expect(themeVars.filter(name => !readIn(readers, name))).toEqual([]);
  });

  it("finds a token's class or var() the way the app writes them", () => {
    expect(classOf("member-0")).toBe(true);
    expect(classOf("danger-fill")).toBe(true);
    expect(read("theme-panel-header")).toBe(true);
    expect(classOf("not-a-token")).toBe(false);
    expect(classOf("row-unread")).toBe(false);
  });
});
