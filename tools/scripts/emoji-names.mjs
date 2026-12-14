#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

/*
 * Development only: writes the emoji's names and keywords in each of the app's languages but English,
 * apps/ui/src/lib/emojiNames/<language>.json, which the emoji panel loads for the app's language (lib/emoji.ts,
 * `loadEmojiNames`). Nothing runs this at build or test time.
 *
 *   npm run sync:emoji-names
 *
 * The words are Unicode CLDR's emoji annotations (the names and keywords phones' emoji keyboards search by), read from
 * the cldr-annotations-full and cldr-annotations-derived-full tarballs on npm, each checked against the sha512 pinned
 * below and read in memory: no package is installed, none is in a lock file, and nothing of them but these words is in
 * the app. Their licence, Unicode's v3, is in THIRD-PARTY-NOTICES.md. emojibase-data, built from the same annotations,
 * has no Arabic.
 *
 * Each file maps every emoji of emoji-mart's set (@emoji-mart/data, the one lib/emoji.ts offers, as its default tone's
 * character) to `[name, ...keywords]`, in the set's order, one emoji a line. English needs no file: emoji-mart's own
 * names and keywords are English. Run it again with new pins when CLDR or @emoji-mart/data changes;
 * apps/ui/src/test/chat/emojiNames.test.tsx fails when an emoji of the set has no name in a language.
 */
const CLDR = [
  ["cldr-annotations-full", "49.0.0", "sha512-AYFll+64o58nWlCq+EEmQE1G+zyw6avVdYlsr4edLEQ3tTb7tVldu2ICD4bbCyx62cchP4j5lUtXLbFqajqgbg=="],
  ["cldr-annotations-derived-full", "49.0.0", "sha512-dao837mPbiEytwUeJSEBs6lE/83mWf6v5fE/9SUMLDttkHMr0M8TPjsixkTeKSHA0u5nDGeoHOBoGzlEHAG7Aw=="],
];
/** The app's languages but English (lib/settings.ts), each as CLDR names its folder. */
const LANGUAGES = ["pt", "es", "fr", "it", "zh", "ja", "ar"];

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = join(root, "apps/ui/src/lib/emojiNames");

/** The files of a .tgz by path, from its bytes (ustar: a 512-byte header, then the file padded to 512). */
function untar(tgz) {
  const tar = gunzipSync(tgz);
  const files = new Map();
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (from, length) => header.subarray(from, from + length).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    if (field(156, 1) === "0" || field(156, 1) === "") files.set(name, tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function tarball([name, version, integrity]) {
  const response = await fetch(`https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`);
  if (!response.ok) throw new Error(`${name}@${version}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const got = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (got !== integrity) throw new Error(`${name}@${version}: ${got}, not the pinned ${integrity}`);
  return untar(bytes);
}

const [annotations, derived] = await Promise.all(CLDR.map(tarball));
const set = JSON.parse(readFileSync(createRequire(import.meta.url).resolve("@emoji-mart/data"), "utf8"));
/** CLDR writes some emoji with the variation selector U+FE0F and emoji-mart others: they are matched without it. */
const bare = (emoji) => emoji.replace(/\uFE0F/g, "");

mkdirSync(out, { recursive: true });
for (const language of LANGUAGES) {
  const words = new Map();
  for (const [files, path, key] of [[derived, "annotationsDerived", "annotationsDerived"], [annotations, "annotations", "annotations"]]) {
    const file = files.get(`package/${path}/${language}/annotations.json`);
    if (!file) throw new Error(`CLDR has no ${path} for ${language}`);
    for (const [emoji, { tts, default: keywords = [] }] of Object.entries(JSON.parse(file.toString("utf8"))[key].annotations)) {
      if (tts?.[0]) words.set(bare(emoji), [tts[0], ...keywords.filter((word) => word !== tts[0])]);
    }
  }
  const lines = [];
  const missing = [];
  for (const emoji of Object.values(set.emojis)) {
    const native = emoji.skins[0].native;
    const found = words.get(bare(native));
    if (found) lines.push(`${JSON.stringify(native)}:${JSON.stringify(found)}`);
    else missing.push(`${native} ${emoji.id}`);
  }
  writeFileSync(join(out, `${language}.json`), `{\n${lines.join(",\n")}\n}\n`);
  console.log(`${language}: ${lines.length} emoji${missing.length ? `; no CLDR name for ${missing.join(", ")}` : ""}`);
}
