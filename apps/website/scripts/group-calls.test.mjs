import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { headerRows } from "./wisp-header.mjs";
import { roadmapTracks } from "./roadmap-tracks.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const file = (path) => readFileSync(resolve(root, path), "utf8");

// The pages that say what groups and calls do: the home cards, /developers' notes and the composition map.
const CONTENT = ["apps/website/content/home.ts", "apps/website/content/developers.ts", "apps/website/lib/composition.ts"];
// And the documents the site renders or links for them: the WISPs' headers and the chat guide's group section.
const PAGES = [...CONTENT, "docs/wisps/602-group-calls.md", "docs/wisps/603-p2p-group-calls.md", "docs/wisps/600-media.md", "docs/CHAT.md"];

/** What a page says about groups: a WISP's header (the site shows it), CHAT.md's group section, a content file whole. */
function read(path) {
  const text = file(path);
  if (path.startsWith("docs/wisps/")) return headerRows(text).map((row) => row.join(" | ")).join("\n");
  if (path === "docs/CHAT.md") return text.slice(text.indexOf("### Files and voice messages in a group")).split(/\n#{2,3} /)[0];
  return text;
}

test("while a group's header has Join call, no page says groups have no calls", () => {
  assert.match(read("apps/ui/src/pages/GroupChat.tsx"), /<GroupCallButton\b/, "the group header mounts GroupCallButton");
  const stale = PAGES.flatMap((file) =>
    [...read(file).matchAll(/[^."|]*\b(?:no (?:group )?calls|not in groups)\b[^."|]*/gi)].map((m) => `${file}: ${m[0].trim()}`),
  );
  assert.deepEqual(stale, []);
});

// Since 1.18 a group whose admin named no call node (every private group) mounts the call of WISP 603, where up to
// 8 members' devices link directly: no page may still say private groups have no calls, or plan them.
const PRIVATE_NONE = /private groups? (?:ha(?:ve|s) (?:no calls|none)|stays? open)|\bcalls in private groups\b|private groups have none/i;

test("while a group with no call node mounts its direct call, no page says private groups have no calls", () => {
  assert.match(read("apps/ui/src/pages/GroupChat.tsx"), /!groupCallOf\(group\) && <P2PGroupCallSlot\b/, "a group with no call node mounts P2PGroupCallSlot");
  const docs = [...PAGES, "docs/wisps/ADAPTER-ROADMAP.md", "docs/wisps/IMPLEMENTATION.md", "docs/FEATURES.md"];
  const stale = docs.flatMap((path) => [...file(path).matchAll(new RegExp(`[^."|\\n]*(?:${PRIVATE_NONE.source})[^."|\\n]*`, "gi"))].map((m) => `${path}: ${m[0].trim()}`));
  assert.deepEqual(stale, []);
});

test("/roadmap shows calls in communities since 1.12 and direct calls in private groups since 1.18 as available, and plans no group call", () => {
  const items = roadmapTracks(file("docs/wisps/ADAPTER-ROADMAP.md")).flatMap((t) => [...t.now, ...t.next]);
  const calls = items.filter((i) => /\bcalls?\b/i.test(i.text) && /\b(?:groups?|communit(?:y|ies))\b/i.test(i.text));
  assert.ok(calls.some((i) => i.level === "available" && /\bcommunities\b/i.test(i.text) && /\b1\.12\b/.test(i.text)), "no Available item for calls in communities since 1.12");
  assert.ok(calls.some((i) => i.level === "available" && /\bprivate groups\b/i.test(i.text) && /\b1\.18\b/.test(i.text) && /\b8\b/.test(i.text)), "no Available item for direct calls of up to 8 in private groups since 1.18");
  assert.deepEqual(calls.filter((i) => i.level !== "available").map((i) => i.text), []);
});

test("the roadmap's inventory rows have calls in communities since 1.12 and in private groups since 1.18, not from Linux or the CLI", () => {
  const row = (name) => file("docs/wisps/ADAPTER-ROADMAP.md").split("\n").find((line) => line.startsWith(`| ${name}`));
  const sentence = (text, start) => text.split(/(?<=\.)\s/).find((s) => s.startsWith(start)) ?? "";
  const media = row("Voice/video");
  assert.match(sentence(media, "Group calls in communities since 1.12"), /\bLinux\b.*\bCLI\b/, "Voice/video row");
  assert.match(media, /\b1\.18\b[^.]*\[603\]/, "Voice/video row");
  const groups = row("Private groups");
  assert.match(groups, /Calls in communities since 1\.12/, "Private groups row");
  assert.match(groups, /private groups since 1\.18[^.]*\[603\]/, "Private groups row");
});

test("WISP 602's and 603's headers say group calls are built and available", () => {
  for (const wisp of ["602-group-calls", "603-p2p-group-calls"]) {
    const header = Object.fromEntries(headerRows(file(`docs/wisps/${wisp}.md`)));
    assert.equal(header.Availability, "Available", wisp);
    assert.doesNotMatch(header.Implementation, /not built/i, wisp);
    const listed = file("docs/wisps/README.md").split("\n").find((line) => line.includes(`(${wisp}.md)`));
    assert.match(listed ?? "", /\| Available \|$/, `${wisp} in the WISP list`);
  }
});

test("the composition map's Groups block names WISP 603 beside 602", () => {
  assert.match(file("apps/website/lib/composition.ts"), /b\("groups",[^\n]*"602-group-calls", "603-p2p-group-calls"\]/);
});

test("where the site says what group calls do, the same sentence names the Linux desktop app and the CLI, which cannot join them", () => {
  assert.match(read("apps/ui/src/desktop/groupCallSupport.ts"), /GROUP_CALLS_NOT_ON_LINUX/, "groupCallSupport refuses the Linux Desktop");
  for (const file of CONTENT) {
    // One sentence of one string at a time, so another string's "CLI" does not count. The plural only: "(group call --sfu)" is the CLI command, not a claim about who joins.
    const said = read(file).split(/(?<=\.)\s|"/).filter((s) => /\bgroup calls\b/i.test(s));
    assert.ok(said.length > 0, `${file} says what group calls do`);
    for (const s of said) {
      assert.match(s, /\bLinux\b/, `${file}: ${s.slice(0, 80)}`);
      assert.match(s, /\bCLI\b/, `${file}: ${s.slice(0, 80)}`);
    }
  }
});

test("who joins a group call is named app by app, and the CLI is not one of them", () => {
  assert.doesNotMatch(read("packages/cli/src/commands/groups.ts"), /joinGroupCall|GroupCallButton/, "the CLI has no group call media");
  for (const file of PAGES) {
    const text = read(file);
    assert.doesNotMatch(text, /joined from anywhere/i, `${file} says group calls are joined from anywhere`);
    for (const [sentence] of text.matchAll(/[^."|]*\bjoined from\b[^."|]*/gi)) {
      assert.match(sentence, /\bCLI\b/, `${file}: "${sentence.trim().slice(0, 100)}" does not say the CLI cannot join`);
      for (const app of ["web app", "extension", "Android", "macOS", "Windows"]) assert.ok(sentence.includes(app), `${file}: "${sentence.trim().slice(0, 100)}" does not name ${app}`);
    }
  }
});

test("while a group with no call node mounts its direct call, the WISP map's 600 Media row says 603 is built, not proposed", () => {
  assert.match(read("apps/ui/src/pages/GroupChat.tsx"), /!groupCallOf\(group\) && <P2PGroupCallSlot\b/, "a group with no call node mounts P2PGroupCallSlot");
  // MAP.md is linked from the site's llms.txt; its scope column lists what each contract does, one item per "; ".
  const media = file("docs/wisps/MAP.md").split("\n").find((line) => line.startsWith("| [600 Media]")) ?? "";
  const scope = media.split("|").at(-2) ?? "";
  const p2p = scope.split(/;\s/).filter((item) => /\b603\b/.test(item));
  assert.ok(p2p.length > 0, "the 600 Media row names 603 in its scope");
  for (const item of p2p) assert.doesNotMatch(item, /\b(?:proposed|planned|not built)\b/i, item.trim());
});
