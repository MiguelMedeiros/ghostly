import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { RELEASE_GUARDS, assembleChangelog, heldFor, parseFragment, readFragments, releaseChangelog, splitFragments, strayFragments, versionBefore } from "../changes.mjs";

const root = resolve(import.meta.dirname, "../../..");

const CHANGELOG = `# Changelog

## Unreleased

Ghostly next.

### For users

**Chat**

- One invite.
- Replies.

**Calls**

- Calls.

### For developers

- The CLI.

## 0.4.0

### Added

- Old things.
`;

const fragment = (section: string, body: string) => parseFragment("docs/changelog/unreleased/x.md", `---\nsection: ${section}\n---\n${body}\n`);

describe("changelog fragments", () => {
  it("reads the section and the items", () => {
    expect(fragment("For users / Chat", "- Forwards.")).toMatchObject({ heading: "For users", group: "Chat", body: "- Forwards.", problems: [] });
    expect(fragment("For developers", "- A flag.\n- Another.")).toMatchObject({ heading: "For developers", group: undefined, problems: [] });
  });

  it("refuses what the release could not place", () => {
    expect(parseFragment("docs/changelog/unreleased/x.md", "- no front matter\n").problems).toHaveLength(1);
    expect(fragment("For users / Chat", "Forwards.").problems[0]).toMatch(/list items/);
    expect(fragment("### For users", "- x").problems[0]).toMatch(/without #/);
    expect(fragment("A / B / C", "- x").problems[0]).toMatch(/section/);
    expect(fragment("For users / Chat", "- a — b").problems[0]).toMatch(/dashes/);
    expect(fragment("Fixed / Chats", "- x").problems).toEqual(['docs/changelog/unreleased/x.md: the group is written "Chat", not "Chats"']);
    expect(fragment("Fixed / Wallet", "- x").problems[0]).toMatch(/"Wallets", not "Wallet"/);
  });

  it("reads a fragment saved with Windows line endings or a byte order mark as written", () => {
    const text = "---\nsection: For users / Chat\n---\n- Forwards.\n- Replies.\n";
    const bom = String.fromCharCode(0xfeff); // a byte order mark, as some editors save one
    for (const saved of [text.replaceAll("\n", "\r\n"), bom + text, bom + text.replaceAll("\n", "\r\n")]) {
      expect(parseFragment("docs/changelog/unreleased/x.md", saved)).toMatchObject({ heading: "For users", group: "Chat", body: "- Forwards.\n- Replies.", problems: [] });
    }
  });

  it("refuses a heading the release notes do not use, naming the ones they do", () => {
    const x = "docs/changelog/unreleased/x.md";
    for (const heading of ["Security", "For users", "Fixed", "For developers"]) expect(fragment(`${heading} / Chat`, "- x").problems, heading).toEqual([]);
    // 1.8.0 put its wallet features under these two, after "For developers".
    for (const old of ["Changed", "Added", "Fixes"]) {
      expect(fragment(`${old} / Wallets`, "- x").problems, old).toEqual([
        `${x}: "${old}" is not a heading of the release notes: write Security, For users, Fixed or For developers`,
      ]);
    }
    expect(fragment("fixed / Chat", "- x").problems).toEqual([`${x}: the heading is written "Fixed", not "fixed"`]);
    expect(fragment("FOR USERS", "- x").problems).toEqual([`${x}: the heading is written "For users", not "FOR USERS"`]);
  });

  it("refuses a section without the spaces around /, naming the right spelling", () => {
    const x = "docs/changelog/unreleased/x.md";
    expect(fragment("For users/Chat", "- x").problems).toEqual([`${x}: "section" is written "For users / Chat", with a space on each side of /`]);
    expect(fragment("Fixed / Chat", "- x").problems).toEqual([`${x}: "section" is written "Fixed / Chat", with a space on each side of /`]);
    expect(fragment("Fixed /Chat", "- x").problems).toEqual([`${x}: "section" is written "Fixed / Chat", with a space on each side of /`]);
  });

  it("refuses a group that differs from the changelog's only by case", () => {
    const x = "docs/changelog/unreleased/x.md";
    expect(fragment("Fixed / chat", "- x").problems).toEqual([`${x}: the group is written "Chat", not "chat"`]);
    expect(fragment("Fixed / Cli", "- x").problems).toEqual([`${x}: the group is written "CLI", not "Cli"`]);
    expect(fragment("Fixed / wallet", "- x").problems).toEqual([`${x}: the group is written "Wallets", not "wallet"`]);
    expect(fragment("Fixed / newthing", "- x").problems).toEqual([`${x}: the group is written "Newthing", not "newthing"`]);
    expect(fragment("Fixed / Linux Desktop", "- x").problems).toEqual([]);
    expect(fragment("Fixed / A new group", "- x").problems).toEqual([]);
  });

  it("refuses a line of the text that would be a heading or the Unreleased note", () => {
    const x = "docs/changelog/unreleased/x.md";
    const line = (text: string) => `${x}: the line "${text}" would be a heading or a note in the changelog: write it as a list item ("- ...")`;
    expect(fragment("Fixed", "- First.\n<!-- note -->\n- Second.").problems).toEqual([line("<!-- note -->")]);
    expect(fragment("Fixed", "- First.\n\n## 9.9.9\n- second").problems).toEqual([line("## 9.9.9")]);
    expect(fragment("Fixed", "- First.\n  ### Inside").problems).toEqual([line("  ### Inside")]);
    expect(fragment("Fixed", "- First, with #1 and <!-- inline -->.\n  - A sub-item.").problems).toEqual([]);
  });

  it("refuses a line of the text that is not in a list item: a bold group, a heading's underline", () => {
    const x = "docs/changelog/unreleased/x.md";
    const item = (text: string, why = 'is not in a list item: start it with "- ", or indent it two spaces (or a tab) under its item') => `${x}: the line "${text}" ${why}`;
    const one = 'is indented one space: indent it two spaces (or a tab) under its item, or start it with "- "';
    const nbsp = 'starts with a no-break space (U+00A0), which Markdown reads as text, not as an indent: indent it with two spaces (or a tab) under its item, or start it with "- "';
    const rule = (text: string) => `${x}: the line "${text}" would be a heading or a rule in the changelog: write it as a list item ("- ...")`;
    expect(fragment("For users / Chat", "- Chat part.\n\n**Calls**\n\n- Calls part.").problems).toEqual([item("**Calls**")]);
    expect(fragment("Fixed", "- A fix.\n\nMore\n---").problems).toEqual([item("More"), rule("---")]);
    expect(fragment("Fixed", "- A fix.\n  More\n  ===").problems).toEqual([rule("  ===")]);
    expect(fragment("Fixed", "- A fix.\n\n- - -").problems).toEqual([rule("- - -")]);
    // One space (or a no-break space) is not enough: after a blank line the item's text needs two columns.
    expect(fragment("For users / Chat", "- Chat part.\n\n **Calls**\n\n- Calls part.").problems).toEqual([item(" **Calls**", one)]);
    expect(fragment("For users / Chat", "- Chat part.\n\n **Calls**").problems).toEqual([item(" **Calls**", nbsp)]);
    // Only spaces and tabs make a line blank: a no-break space alone is text at the margin, and it ends the list.
    expect(fragment("For users / Chat", "- Chat part.\n\n \n\n  **Calls**").problems).toEqual([item(" ", "is blank but for a no-break space (U+00A0), which Markdown reads as text, not as a blank line: delete it")]);
    // An item's text starts right after "- ": with "-  " a line under it needs three columns, and two leave it.
    expect(fragment("For users / Chat", "- One.\n-  Chat part.\n\n  **Calls**").problems).toEqual([item("-  Chat part.", 'has more than one space (or a tab) after "-": an item is "-", one space, then its text')]);
    expect(fragment("For users / Chat", "-  Chat part.\n\n  **Calls**").problems).toEqual([
      `${x}: the text is one or more list items ("- ..."), and its first line has more than one space (or a tab) after "-": an item is "-", one space, then its text`,
    ]);
    expect(fragment("Fixed", "- A fix,\n  over two lines.\n\n  A second paragraph.\n\t**Bold** in it.\n- Another, with **bold** -- and = in it.").problems).toEqual([]);
  });

  it("says what is wrong with a refused line, not to do what it already does", () => {
    const x = "docs/changelog/unreleased/x.md";
    const problems = (section: string, body: string) => fragment(section, body).problems;
    const spaced = `has more than one space (or a tab) after "-": an item is "-", one space, then its text`;
    expect(problems("Fixed", "-  The app opens.")).toEqual([`${x}: the text is one or more list items ("- ..."), and its first line ${spaced}`]);
    expect(problems("Fixed", "-\tThe app opens.")).toEqual([`${x}: the text is one or more list items ("- ..."), and its first line ${spaced}`]);
    expect(problems("Fixed", "- A.\n-  B.")).toEqual([`${x}: the line "-  B." ${spaced}`]);
    expect(problems("Fixed", "- A.\n-\tB.")).toEqual([`${x}: the line "-\tB." ${spaced}`]);
    expect(problems("Fixed", "- A\n continued.")).toEqual([`${x}: the line " continued." is indented one space: indent it two spaces (or a tab) under its item, or start it with "- "`]);
    expect(problems("Fixed", "- A\n\u00a0continued.")).toEqual([
      `${x}: the line "\u00a0continued." starts with a no-break space (U+00A0), which Markdown reads as text, not as an indent: indent it with two spaces (or a tab) under its item, or start it with "- "`,
    ]);
    expect(problems("Fixed", "- A\n\u2003continued.")).toEqual([
      `${x}: the line "\u2003continued." starts with an invisible space (U+2003), which Markdown reads as text, not as an indent: indent it with two spaces (or a tab) under its item, or start it with "- "`,
    ]);
    expect(problems("Fixed", "- A.\n* B.")).toEqual([`${x}: the line "* B." starts with "*": an item here starts with "- "`]);
    expect(problems("Fixed", "* A.")).toEqual([`${x}: the text is one or more list items ("- ..."), and its first line starts with "*": an item here starts with "- "`]);
    expect(problems("Fixed", "- A.\n-\n- B.")).toEqual([`${x}: the line "-" is an empty list item: write its text after "- ", or delete the line`]);
    expect(problems("Fixed", "- A.\n- \n- B.")).toEqual([`${x}: the line "- " is an empty list item: write its text after "- ", or delete the line`]);
    // Under an item's text, an indented "-" is that text's heading underline, not an empty item.
    expect(problems("Fixed", "- A.\n  -")).toEqual([`${x}: the line "  -" would be a heading or a rule in the changelog: write it as a list item ("- ...")`]);
    // "-" and a no-break space (Option+Space on a Mac) quotes as "- B.": the words name the character, not "- ".
    const gap = (code: string, what = "a no-break space") => `has ${what} (${code}) after "-": an item is "-", one plain space, then its text`;
    expect(problems("Fixed", "-\u00a0The app opens.")).toEqual([`${x}: the text is one or more list items ("- ..."), and its first line ${gap("U+00A0")}`]);
    expect(problems("Fixed", "- A.\n-\u00a0B.")).toEqual([`${x}: the line "-\u00a0B." ${gap("U+00A0")}`]);
    expect(problems("Fixed", "- A.\n- \u00a0B.")).toEqual([`${x}: the line "- \u00a0B." ${gap("U+00A0")}`]);
    expect(problems("Fixed", "- A.\n-\u202fB.")).toEqual([`${x}: the line "-\u202fB." ${gap("U+202F", "an invisible space")}`]);
    expect(problems("Fixed", "- A.\n- \tB.")).toEqual([`${x}: the line "- \tB." ${spaced}`]);
    // Only the first line's own characters count: the line end after a bare "-" is no space.
    expect(problems("Fixed", "-\n  The app opens.")).toEqual([`${x}: the text is one or more list items ("- ...")`]);
    expect(problems("Fixed", "-\n- The app opens.")).toEqual([`${x}: the text is one or more list items ("- ...")`]);
    expect(parseFragment(x, "---\r\nsection: Fixed\r\n---\r\n- \r\n  The app opens.\r\n").problems).toEqual([`${x}: the text is one or more list items ("- ...")`]);
    // A plain space first, then a no-break space: the indent holds it, the line does not start with it.
    expect(problems("Fixed", "- A\n \u00a0continued.")).toEqual([
      `${x}: the line " \u00a0continued." has a no-break space (U+00A0) in its indent, which Markdown reads as text, not as an indent: indent it with two spaces (or a tab) under its item, or start it with "- "`,
    ]);
    // Text at the margin that no marker explains keeps the general advice.
    expect(problems("Fixed", "- A.\n\nMore.")).toEqual([`${x}: the line "More." is not in a list item: start it with "- ", or indent it two spaces (or a tab) under its item`]);
  });

  it("reads a lone carriage return as the end of a line, as Markdown does", () => {
    const saved = "---\rsection: For users / Chat\r---\r- Chat part.\r\r## 9.9.8\r\r- Fake release.\r";
    expect(parseFragment("docs/changelog/unreleased/x.md", saved).problems).toEqual([
      `docs/changelog/unreleased/x.md: the line "## 9.9.8" would be a heading or a note in the changelog: write it as a list item ("- ...")`,
    ]);
    expect(fragment("For users / Chat", "- Chat part.\r\r**Calls**\r\r- Calls part.").problems).toEqual([
      `docs/changelog/unreleased/x.md: the line "**Calls**" is not in a list item: start it with "- ", or indent it two spaces (or a tab) under its item`,
    ]);
  });

  it("passes every entry waiting in docs/changelog/unreleased/", () => {
    expect(readFragments(root).flatMap((f: { problems: string[] }) => f.problems)).toEqual([]);
  });

  it("adds items at the end of their group, of their heading, or in a new one", () => {
    const out = assembleChangelog(CHANGELOG, [
      fragment("For users / Chat", "- Forwards."),
      fragment("For users / Groups", "- Groups of 32."),
      fragment("For developers", "- A flag."),
      fragment("Fixed", "- A crash."),
    ]);
    expect(out).toBe(`# Changelog

## Unreleased

Ghostly next.

### For users

**Chat**

- One invite.
- Replies.
- Forwards.

**Calls**

- Calls.

**Groups**

- Groups of 32.

### Fixed

- A crash.

### For developers

- The CLI.
- A flag.

## 0.4.0

### Added

- Old things.
`);
  });

  it("puts the headings in one order whatever the files' names: Security, For users, Fixed, For developers, then the others", () => {
    const empty = "# Changelog\n\n## Unreleased\n\nGhostly next.\n\n## 0.4.0\n\n- Old.\n";
    const headings = (fragments: unknown[]) => assembleChangelog(empty, fragments).split("\n").filter((line: string) => line.startsWith("### "));
    const order = ["### Security", "### For users", "### Fixed", "### For developers", "### Thanks"];
    // In name order the first file is a fix, as when the entry that used to come first is held for a later release.
    expect(headings([fragment("Fixed / Chat", "- A."), fragment("Thanks", "- T."), fragment("For developers", "- B."), fragment("For users / Chat", "- C."), fragment("Security", "- D.")])).toEqual(order);
    expect(headings([fragment("Thanks", "- T."), fragment("For developers", "- B."), fragment("Fixed", "- A.")])).toEqual(order.slice(2));
    const out = assembleChangelog(empty, [fragment("Fixed / Chat", "- A."), fragment("For users / Chat", "- C."), fragment("Fixed / Chat", "- A2.")]);
    expect(out).toBe("# Changelog\n\n## Unreleased\n\nGhostly next.\n\n### For users\n\n**Chat**\n\n- C.\n\n### Fixed\n\n**Chat**\n\n- A.\n- A2.\n\n## 0.4.0\n\n- Old.\n");
  });

  it("changes nothing without fragments", () => {
    expect(assembleChangelog(CHANGELOG, [])).toBe(CHANGELOG);
  });

  it("reads docs/changelog/unreleased/ in name order, without its README", () => {
    const root = mkdtempSync(join(tmpdir(), "changes-"));
    mkdirSync(join(root, "docs/changelog/unreleased"), { recursive: true });
    writeFileSync(join(root, "docs/changelog/unreleased/README.md"), "# How\n");
    writeFileSync(join(root, "docs/changelog/unreleased/b-second.md"), "---\nsection: Fixed\n---\n- B.\n");
    writeFileSync(join(root, "docs/changelog/unreleased/a-first.md"), "---\nsection: Fixed\n---\n- A.\n");
    expect(readFragments(root).map((f: { name: string }) => f.name)).toEqual(["docs/changelog/unreleased/a-first.md", "docs/changelog/unreleased/b-second.md"]);
  });

  it("refuses an entry no release would read: another extension or case, none, a folder, a symbolic link", () => {
    const root = mkdtempSync(join(tmpdir(), "changes-"));
    const dir = join(root, "docs/changelog/unreleased");
    mkdirSync(join(dir, "chat"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "# How\n");
    // What a Mac or an empty folder leaves there is not an entry: a local check must not fail on it.
    writeFileSync(join(dir, ".DS_Store"), "\0");
    writeFileSync(join(dir, ".gitkeep"), "");
    for (const name of ["a.md", "b.MD", "c.markdown", "d", "chat/e.md"]) writeFileSync(join(dir, name), "---\nsection: Fixed\n---\n- A.\n");
    symlinkSync("a.md", join(dir, "f.md"));
    const fragments = readFragments(root);
    expect(fragments.find((f: { name: string }) => f.name === "docs/changelog/unreleased/a.md")).toMatchObject({ heading: "Fixed", body: "- A.", problems: [] });
    expect(fragments.flatMap((f: { problems: string[] }) => f.problems)).toEqual([
      expect.stringMatching(/^docs\/changelog\/unreleased\/b\.MD: no release reads it: name it <slug>\.md, such as b\.md$/),
      expect.stringMatching(/^docs\/changelog\/unreleased\/c\.markdown: no release reads it: name it <slug>\.md, such as c\.md$/),
      expect.stringMatching(/^docs\/changelog\/unreleased\/chat\/: a folder, which no release reads: move its entries into docs\/changelog\/unreleased\/ as <slug>\.md$/),
      expect.stringMatching(/^docs\/changelog\/unreleased\/d: no release reads it: name it <slug>\.md, such as d\.md$/),
      expect.stringMatching(/^docs\/changelog\/unreleased\/f\.md: a symbolic link/),
    ]);
  });

  it("reads a release an entry is held for, as <major>.<minor>", () => {
    const held = (release: string) => parseFragment("docs/changelog/unreleased/x.md", `---\nsection: Fixed\nrelease: ${release}\n---\n- A.\n`);
    expect(held("1.2")).toMatchObject({ release: "1.2", problems: [] });
    expect(held("10.12")).toMatchObject({ release: "10.12", problems: [] });
    expect(fragment("Fixed", "- A.").release).toBeUndefined();
    for (const wrong of ["1.2.0", "1", "next", '"1.2"', "v1.2", ""]) expect(held(wrong).problems, wrong).toEqual([expect.stringMatching(/"release"/)]);
  });

  it("refuses a release that is already out, which would hold nothing", () => {
    const at = (release: string, version: string) =>
      parseFragment("docs/changelog/unreleased/x.md", `---\nsection: Fixed\nrelease: ${release}\n---\n- A.\n`, version);
    const out = (release: string, version: string, next: string) =>
      `release: ${release}" is out (package.json is ${version}): drop the line, or name the release that ships it, such as ${next}`;
    expect(at("1.10", "1.10.2").problems).toEqual([expect.stringContaining(out("1.10", "1.10.2", "1.11"))]);
    expect(at("1.9", "1.10.2").problems).toEqual([expect.stringContaining(out("1.9", "1.10.2", "1.11"))]);
    expect(at("0.1", "1.10.2").problems).toEqual([expect.stringContaining(out("0.1", "1.10.2", "1.11"))]);
    expect(at("1.10", "1.10.0").problems).toEqual([expect.stringContaining(out("1.10", "1.10.0", "1.11"))]);
    // The next minor or major is still to come, and a patch from here holds it.
    expect(at("1.11", "1.10.2")).toMatchObject({ release: "1.11", problems: [] });
    expect(at("2.0", "1.10.2")).toMatchObject({ release: "2.0", problems: [] });
    expect(heldFor("1.11", "1.10.3")).toBe(true);
    // Without the repository's version (no package.json) there is nothing to compare with.
    expect(parseFragment("docs/changelog/unreleased/x.md", "---\nsection: Fixed\nrelease: 1.1\n---\n- A.\n").problems).toEqual([]);
  });

  it("refuses a front matter key it does not know, or one given twice", () => {
    const front = (lines: string) => parseFragment("docs/changelog/unreleased/x.md", `---\n${lines}\n---\n- A.\n`).problems;
    expect(front("section: Fixed\nrelease: 1.2")).toEqual([]);
    expect(front("section: Fixed\nRelease: 1.2")).toEqual([expect.stringMatching(/"Release: 1\.2"/)]);
    expect(front("section: Fixed\nrelase: 1.2")).toEqual([expect.stringMatching(/"relase" is not a front matter key/)]);
    expect(front("section: Fixed\nreleases: 1.2")).toEqual([expect.stringMatching(/"releases" is not a front matter key/)]);
    expect(front("section: Fixed\n release: 1.2")).toEqual([expect.stringMatching(/" release: 1\.2"/)]);
    expect(front("section: Fixed\nrelease : 1.2")).toEqual([expect.stringMatching(/"release : 1\.2"/)]);
    expect(front("section: Fixed\nrelease: 1.2\nrelease: 1.1")).toEqual([expect.stringMatching(/"release" appears twice/)]);
  });

  it("holds an Apps entry for 1.2 while the repository is before it", () => {
    const entry = (section: string, body: string, version?: string, release?: string) =>
      parseFragment("docs/changelog/unreleased/x.md", `---\nsection: ${section}\n${release ? `release: ${release}\n` : ""}---\n${body}\n`, version).problems;
    const hold = /an Apps entry says "release: 1\.2"/;
    expect(entry("For developers / Apps", "- A store.", "1.1.6")).toEqual([expect.stringMatching(hold)]);
    expect(entry("For developers / Apps", "- A store.")).toEqual([expect.stringMatching(hold)]);
    expect(entry("For users / Chat", "- Behind the apps flag: a card.", "1.1.6")).toEqual([expect.stringMatching(hold)]);
    expect(entry("For developers / WISPs", "- WISP 1200 gains a field.", "1.1.6")).toEqual([expect.stringMatching(hold)]);
    expect(entry("For developers / Apps", "- A store.", "1.1.6", "1.1")).toEqual([expect.stringMatching(hold)]);
    expect(entry("For developers / Apps", "- A store.", "1.1.6", "1.2")).toEqual([]);
    expect(entry("For developers / Apps", "- A store.", "1.1.6", "1.3")).toEqual([]);
    // From 1.2.0 on, Apps ship: an entry about them goes out with the next release like any other.
    expect(entry("For developers / Apps", "- A store.", "1.2.0")).toEqual([]);
    expect(entry("For users / Chat", "- Shared apps open faster.", "1.1.6")).toEqual([]);
  });

  // The owner's decision (2026-10-10): the native Android app is in no release before 1.3.0.
  describe("an entry about the native Android app", () => {
    const entry = (section: string, body: string, version?: string, release?: string) =>
      parseFragment("docs/changelog/unreleased/x.md", `---\nsection: ${section}\n${release ? `release: ${release}\n` : ""}---\n${body}\n`, version).problems;
    const hold = /an Android app entry says "release: 1\.3" \(it is in no release before 1\.3\.0\)/;

    it("is held for 1.3 while the repository is before it", () => {
      expect(entry("Fixed / Android", "- A photo stays private.", "1.1.7")).toEqual([expect.stringMatching(hold)]);
      expect(entry("Fixed / Android", "- A photo stays private.", "1.2.3")).toEqual([expect.stringMatching(hold)]);
      expect(entry("Fixed / Identities", "- The Android app no longer offers Bluesky.", "1.2.0")).toEqual([expect.stringMatching(hold)]);
      expect(entry("For developers", "- The native Android app's e2e lane.", "1.2.0")).toEqual([expect.stringMatching(hold)]);
      expect(entry("For developers / CI", "- A release attaches no debug APK.", "1.2.0")).toEqual([expect.stringMatching(hold)]);
      expect(entry("Fixed / Android", "- A photo stays private.", "1.2.0", "1.2")).toEqual([expect.stringMatching(hold)]);
      expect(entry("Fixed / Android", "- A photo stays private.", "1.2.0", "1.3")).toEqual([]);
      expect(entry("Fixed / Android", "- A photo stays private.", "1.2.0", "2.0")).toEqual([]);
      // From 1.3.0 on, an entry about it goes out with the next release like any other.
      expect(entry("Fixed / Android", "- A photo stays private.", "1.3.0")).toEqual([]);
      // The web app on an Android phone is not the native app.
      expect(entry("Fixed / Chat", "- On Android, the message box sits on the keyboard.", "1.2.0")).toEqual([]);
      expect(entry("For users / Everywhere", "- Install it as an app on a computer, Android or iPhone.", "1.2.0")).toEqual([]);
    });

    it("follows the release workflow's ANDROID_FROM", () => {
      const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
      const guard = RELEASE_GUARDS.find((g: { about: string }) => g.about === "Android app");
      expect(guard.from).toBe(workflow.match(/^ {2}ANDROID_FROM: "(\d+\.\d+\.\d+)"$/m)?.[1]);
      expect(`${guard.release}.0`).toBe(guard.from);
    });

    it("is in none of the repository's notes for 1.2", () => {
      const fragments = readFragments(root);
      expect(fragments.flatMap((f: { problems: string[] }) => f.problems)).toEqual([]);
      // Once the repository is past 1.3.0 (1.6.0 shipped the first signed APK), an Android entry is an ordinary entry of
      // the next release: no fragment waits for 1.3 any more, and a 1.1.x/1.2.x notes run no longer exists to keep it out of.
      const guard = RELEASE_GUARDS.find((g: { about: string }) => g.about === "Android app");
      const repository = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
      if (!guard || !versionBefore(repository, guard.from)) return;
      // Until 1.3.0 is cut, the Android entries wait in the folder as `release: 1.3`; the 1.3.0 bump takes them out.
      const waiting = fragments.some((f: { release?: string }) => f.release === "1.3");
      for (const version of ["1.1.8", "1.2.0", "1.2.1"]) {
        const { released, held } = splitFragments(fragments, version);
        if (waiting) expect(held.filter((f: { release: string }) => f.release === "1.3").length, version).toBeGreaterThan(0);
        const notes = released.map((f: { name: string; group?: string; body: string }) => `${f.name} [${f.group ?? ""}] ${f.body}`);
        expect(notes.filter((note: string) => /\[Android\]|Android app|\bAPK\b|uninstall it before/i.test(note)), version).toEqual([]);
      }
    });
  });

  // The owner's decision (2026-10-27): auto-translation ships in 1.7.0, in the Desktop app.
  describe("an entry about auto-translation", () => {
    const entry = (section: string, body: string, version?: string, release?: string) =>
      parseFragment("docs/changelog/unreleased/x.md", `---\nsection: ${section}\n${release ? `release: ${release}\n` : ""}---\n${body}\n`, version).problems;
    const hold = /an auto-translation entry says "release: 1\.7" \(it is in no release before 1\.7\.0\)/;

    it("is held for 1.7 while the repository is before it", () => {
      for (const body of [
        "- On Desktop, Settings > Translate messages translates what your contacts write.",
        "- A translated message keeps Show original under it.",
        "- A chat can be set to Translate what I send.",
        "- The composer's Translate button waits for the model.",
        "- The translation runtime downloads again after a failed check.",
        "- Auto-translation reads emoji right.",
      ]) {
        expect(entry("For users / Chat", body, "1.6.0"), body).toEqual([expect.stringMatching(hold)]);
        expect(entry("Fixed / Chat", body, "1.6.3", "1.6"), body).toEqual([expect.stringMatching(hold)]);
        expect(entry("For users / Chat", body, "1.6.0", "1.7"), body).toEqual([]);
        // From 1.7.0 on, an entry about it goes out with the next release like any other.
        expect(entry("Fixed / Chat", body, "1.7.0"), body).toEqual([]);
      }
      // The app's own words in a language (its locales) are not the feature; nor is the CLI's --translate, which
      // ships with the CLI's own releases.
      expect(entry("For users / Wallets", "- The wallet screens are translated in all 8 languages.", "1.6.0")).toEqual([]);
      expect(entry("For developers / CLI", "- `ghostly listen` takes `--translate <lang>`, with the translation runtime the Desktop app downloads.", "1.6.0")).toEqual([]);
    });

    it("follows the release workflow's TRANSLATE_FROM", () => {
      const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
      const guard = RELEASE_GUARDS.find((g: { about: string }) => g.about === "auto-translation");
      expect(guard.from).toBe(workflow.match(/^ {2}TRANSLATE_FROM: "(\d+\.\d+\.\d+)"$/m)?.[1]);
      expect(`${guard.release}.0`).toBe(guard.from);
    });

    it("is in none of the repository's notes for 1.6.x", () => {
      const fragments = readFragments(root);
      expect(fragments.flatMap((f: { problems: string[] }) => f.problems)).toEqual([]);
      const guard = RELEASE_GUARDS.find((g: { about: string }) => g.about === "auto-translation");
      const repository = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
      if (!guard || !versionBefore(repository, guard.from)) return;
      for (const version of ["1.6.1", "1.6.9"]) {
        const { released, held } = splitFragments(fragments, version);
        expect(held.filter((f: { release: string }) => f.release === "1.7").length, version).toBeGreaterThan(0);
        expect(released.filter((f: { group?: string; body: string }) => guard.entry(f)).map((f: { name: string }) => f.name), version).toEqual([]);
      }
    });
  });

  it("keeps a new Unreleased heading, with its note, above the release", () => {
    const changelog = "# Changelog\n\n## Unreleased\n\n<!-- New entries: docs/changelog/unreleased/. -->\n\n## 0.4.0\n\n- Old.\n";
    const out = releaseChangelog(changelog, [fragment("Fixed", "- A crash.")], "0.5.0");
    expect(out).toBe("# Changelog\n\n## Unreleased\n\n<!-- New entries: docs/changelog/unreleased/. -->\n\n## 0.5.0\n\n### Fixed\n\n- A crash.\n\n## 0.4.0\n\n- Old.\n");
    // Twice in a row, nothing lost.
    expect(releaseChangelog(out, [fragment("Fixed", "- Another.")], "0.5.1")).toContain("## Unreleased\n\n<!-- New entries: docs/changelog/unreleased/. -->\n\n## 0.5.1\n\n### Fixed\n\n- Another.\n\n## 0.5.0");
    // A note on several lines stays whole.
    const long = "# Changelog\n\n## Unreleased\n\n<!-- New entries:\ndocs/changelog/unreleased/. -->\n\n## 0.4.0\n";
    expect(releaseChangelog(long, [fragment("Fixed", "- A crash.")], "0.5.0")).toBe(
      "# Changelog\n\n## Unreleased\n\n<!-- New entries:\ndocs/changelog/unreleased/. -->\n\n## 0.5.0\n\n### Fixed\n\n- A crash.\n\n## 0.4.0\n",
    );
    expect(() => releaseChangelog("# Changelog\n\n## 0.4.0\n", [], "0.5.0")).toThrow(/Unreleased/);
  });

  it("compares versions number by number", () => {
    expect(versionBefore("1.1.7", "1.2.0")).toBe(true);
    expect(versionBefore("1.9.0", "1.10.0")).toBe(true);
    expect(versionBefore("1.2.0", "1.2.0")).toBe(false);
    expect(versionBefore("1.2.1", "1.2.0")).toBe(false);
    expect(versionBefore("1.2", "1.2.0")).toBe(false);
    expect(versionBefore("0.9.9", "1.0.0")).toBe(true);
  });

  it("holds an entry until a version of its release or later", () => {
    expect(heldFor("1.2", "1.1.6")).toBe(true);
    expect(heldFor("1.2", "1.1.99")).toBe(true);
    expect(heldFor("1.2", "1.2.0")).toBe(false);
    expect(heldFor("1.2", "1.2.3")).toBe(false);
    expect(heldFor("1.2", "1.3.0")).toBe(false);
    expect(heldFor("1.2", "2.0.0")).toBe(false);
    expect(heldFor("1.10", "1.9.0")).toBe(true);
    expect(heldFor("2.0", "1.9.9")).toBe(true);
    expect(heldFor(undefined, "0.0.1")).toBe(false);

    const now = { name: "now", release: undefined };
    const later = { name: "later", release: "1.2" };
    expect(splitFragments([later, now], "1.1.7")).toEqual({ released: [now], held: [later] });
    expect(splitFragments([later, now], "1.2.0")).toEqual({ released: [later, now], held: [] });
  });

  it("finds entries left in the old changes/ folder", () => {
    const root = mkdtempSync(join(tmpdir(), "changes-"));
    expect(strayFragments(root)).toEqual([]);
    mkdirSync(join(root, "changes"));
    writeFileSync(join(root, "changes/README.md"), "# How\n");
    writeFileSync(join(root, "changes/late.md"), "---\nsection: Fixed\n---\n- Late.\n");
    expect(strayFragments(root)).toEqual(["changes/late.md"]);
  });
});
