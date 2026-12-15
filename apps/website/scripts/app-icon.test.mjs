// covers: apps.page
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { iconLetter } from "../lib/appIcon.ts";

// An app whose bundle has no icon shows the first character of its title on a tile (components/apps/AppIcon.tsx). The
// title is the store's: it may start with a flag, an emoji family, a letter and its accents, or a space.

test("the tile shows the title's first character as a reader sees one", () => {
  assert.equal(iconLetter("chess"), "C");
  assert.equal(iconLetter("\u{1F1E7}\u{1F1F7} Futebol"), "\u{1F1E7}\u{1F1F7}");
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  assert.equal(iconLetter(`${family} Family`), family);
  assert.equal(iconLetter("e\u0301clair"), "E\u0301");
  assert.equal(iconLetter("شطرنج"), "ش");
});

test("a space before the title shows no blank tile", () => {
  assert.equal(iconLetter("  notes"), "N");
  assert.equal(iconLetter("\u00A0\u3000\tnotes"), "N");
  assert.equal(iconLetter("   "), "");
});

test("without Intl.Segmenter the tile shows the first code point", (t) => {
  const { Segmenter } = Intl;
  t.after(() => {
    Intl.Segmenter = Segmenter;
  });
  delete Intl.Segmenter;
  assert.equal(iconLetter(" e\u0301clair"), "E");
  assert.equal(iconLetter("\u{1F1E7}\u{1F1F7} Futebol"), "\u{1F1E7}");
});

// The store's words read in their own direction (dir="auto"): a description or release notes in Arabic still line up
// with the page, under their heading. e2e/apps-pages.spec.ts measures it in a browser; this pins the rule's selectors.
test("an app page's description and release notes line up with the page", () => {
  const css = readFileSync(new URL("../app/apps.css", import.meta.url), "utf8");
  const rule = css.match(/([^{}]*)\{\s*text-align: match-parent;\s*text-align: -webkit-match-parent;\s*\}/);
  assert.ok(rule, "no text-align: match-parent rule in app/apps.css");
  const selectors = rule[1].replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((s) => s.trim());
  for (const selector of [".ap-description p", ".ap-facts dd"]) assert.ok(selectors.includes(selector), `${selector} in ${selectors.join(", ")}`);
});
