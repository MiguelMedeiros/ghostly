import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// The site's TypeScript imports its neighbours without `.ts`, as the bundler reads them; Node needs the extension.
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.startsWith(".") && !specifier.endsWith(".ts") && context.parentURL?.endsWith(".ts") ? next(`${specifier}.ts`, context) : next(specifier, context),
});
const { descriptionParagraphs } = await import("../lib/appDescription.ts");

// An app page (components/apps/AppPage.tsx) draws the publisher's description as these paragraphs. The manifest takes
// 2000 characters with any line break but control characters (lib/store-core/appBundle.ts), and its text is the
// publisher's: its blank lines are its paragraphs, and nothing it holds draws an empty one.

test("a blank line starts a paragraph, a single line break stays inside one", () => {
  assert.deepEqual(descriptionParagraphs("One.\nTwo.\n\nThree."), ["One.\nTwo.", "Three."]);
  assert.deepEqual(descriptionParagraphs("One.\n\n\n\nTwo."), ["One.", "Two."]);
  assert.deepEqual(descriptionParagraphs("One.\r\n\r\nTwo.\rThree."), ["One.", "Two.\nThree."]);
  assert.deepEqual(descriptionParagraphs("One. Two.  Three."), ["One.\nTwo.", "Three."]);
});

test("a line break at either end draws no empty paragraph", () => {
  assert.deepEqual(descriptionParagraphs("One.\n"), ["One."]);
  assert.deepEqual(descriptionParagraphs("\n\nOne.\n\n"), ["One."]);
  assert.deepEqual(descriptionParagraphs("One."), ["One."]);
});

test("a line where nothing shows is blank", () => {
  for (const blank of ["   ", "  ", "​", "ㅤ", "⠀", " ‍ "]) {
    assert.deepEqual(descriptionParagraphs(`One.\n${blank}\nTwo.\n${blank}`), ["One.", "Two."], JSON.stringify(blank));
  }
  assert.deepEqual(descriptionParagraphs(" \n \n"), []);
});

test("a line keeps its own spaces and marks", () => {
  assert.deepEqual(descriptionParagraphs("  Indented.\n  ✓ Kept"), ["  Indented.\n  ✓ Kept"]);
});
