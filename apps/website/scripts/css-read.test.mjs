import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A `@keyframes` no animation names and a custom property no `var()` reads are bytes every visitor downloads for
// nothing, and they read as live to the next person who edits the file. Tailwind's `@theme` tokens are left out: a
// utility class reads those, and globals.css keeps some as the brand's named theme tokens (lib/brand/brand.json).
const website = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = /\.(css|tsx?|mjs|json)$/;

function walk(dir) {
  return readdirSync(website + dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return walk(path);
    return SOURCE.test(entry.name) ? [path] : [];
  });
}

const sources = ["app", "components", "lib"].flatMap(walk).map((path) => ({
  path,
  text: readFileSync(website + path, "utf8").replace(/\/\*[\s\S]*?\*\//g, ""),
}));
const stylesheets = sources.filter(({ path }) => /^app\/[^/]+\.css$/.test(path));
const everything = sources.map(({ text }) => text).join("\n");
const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The file's text without its `@theme` blocks. */
function withoutTheme(text) {
  let out = text;
  for (let m = /@theme[^{]*\{/.exec(out); m; m = /@theme[^{]*\{/.exec(out)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; depth > 0; i++) depth += out[i] === "{" ? 1 : out[i] === "}" ? -1 : 0;
    out = out.slice(0, m.index) + out.slice(i);
  }
  return out;
}

for (const { path, text } of stylesheets) {
  for (const [, name] of text.matchAll(/@keyframes\s+([\w-]+)/g)) {
    test(`@keyframes ${name} (${path}) is named by an animation`, () => {
      const uses = everything.replace(new RegExp(`@keyframes\\s+${escape(name)}(?![\\w-])`, "g"), "");
      // Named in an `animation`, or by Tailwind's `animate-<name>` class.
      const named = new RegExp(`(?:(?<![\\w-])|(?<=(?<![\\w-])animate-))${escape(name)}(?![\\w-])`);
      assert.ok(named.test(uses), `nothing names ${name}: delete it`);
    });
  }
  for (const name of new Set([...withoutTheme(text).matchAll(/(?<![\w-])(--[\w-]+)\s*:/g)].map((m) => m[1]))) {
    test(`${name} (${path}) is read`, () => {
      // Read by a `var()`, by script, or named as a brand token on the brand page (lib/brand/brand.json).
      const read = new RegExp(
        `var\\(\\s*${escape(name)}(?![\\w-])|getPropertyValue\\(\\s*["'\`]${escape(name)}["'\`]|"token":\\s*"${escape(name)}"`,
      );
      assert.ok(read.test(everything), `nothing reads ${name}: delete it`);
    });
  }
}
