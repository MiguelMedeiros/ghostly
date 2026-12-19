// What a change needs tested: the pure half of `npm run test:affected` (tools/scripts/test-affected.mjs runs it).
//
// Input: the changed files (paths relative to the repository root, with whether each still exists), the feature
// inventory (e2e/features.json, whose `paths` map source globs to features) and the e2e test files with their
// sources. Output: a plan of unit, lint, typecheck, Rust and e2e steps, each with the reason it runs, runs whole,
// or is skipped. Nothing here touches the disk or the process, so tools/scripts/test/affected.test.ts can drive it.

// ---------- globs ----------

/** `*` any characters but `/`, `**` + `/` zero or more directories, `?` one character, `{a,b}` alternatives. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) throw new Error(`glob ${glob}: { without }`);
      re += `(?:${glob.slice(i + 1, end).split(",").map((alt) => globToRegExp(alt).source.slice(1, -1)).join("|")})`;
      i = end;
    } else re += /[.+^$()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${re}$`);
}

/**
 * What each `{a,b}` alternative of a glob names on its own: the glob with that one group narrowed to it, the other
 * groups kept (`{a,b}/{c,d}` gives a/{c,d}, b/{c,d}, {a,b}/c, {a,b}/d). A group ends at its first `}`, as in
 * globToRegExp, so groups don't nest. None for a glob without braces.
 * @param {string} glob
 * @returns {string[]}
 */
export function braceAlternatives(glob) {
  const out = new Set();
  for (let i = glob.indexOf("{"); i >= 0; i = glob.indexOf("{", i + 1)) {
    const end = glob.indexOf("}", i);
    if (end < 0) break;
    for (const alt of glob.slice(i + 1, end).split(",")) out.add(glob.slice(0, i) + alt + glob.slice(end + 1));
    i = end;
  }
  return [...out];
}

/** A feature pattern: an id, `area.*` (the id `area` and everything under it), or `*` (everything). */
export function featureMatcher(pattern) {
  if (pattern === "*") return () => true;
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1);
    return (id) => id === prefix.slice(0, -1) || id.startsWith(prefix);
  }
  return (id) => id === pattern;
}

// ---------- the repository's shape ----------

/** Files that change what every workspace installs, resolves or builds: nothing below can be narrowed. */
export const EVERYTHING = ["package.json", "package-lock.json", "tools/patches/**"];

/**
 * The unit test projects. `sources`: a change there can change what these tests import, so `vitest related` looks
 * at it. `whole`: a change there (config, setup, install) is not in any import graph, so the project runs whole.
 * `tests`: the project's test files (its vitest `include`). A test there may import a file outside `sources` by
 * relative path (packages/browser/test/chatConnection.test.ts imports apps/ui/src/components/ChatConnection.tsx), so a
 * change outside `sources` still runs the tests whose relative imports reach it (testsReaching).
 * A test that reads a file from disk by its name (a config, a doc, a crate's Rust) is in no import graph: a change to
 * that file runs it (testsReading). `reads` (scripts only, whose tests name repository paths as data): the files its
 * tests read outside `sources`, listed instead; its own files (a JSON list, a fixture) are found by their names.
 */
export const UNIT_PROJECTS = [
  {
    name: "core", cwd: "packages/core", args: [],
    sources: ["packages/core/**"],
    whole: ["packages/core/package.json", "packages/core/vitest.config.ts", "packages/core/src/index.ts", "tools/vitest.shared.ts"],
    tests: ["packages/core/test/**"],
  },
  {
    name: "browser", cwd: "packages/browser", args: [],
    sources: ["packages/core/src/**", "packages/browser/**"],
    whole: ["packages/browser/package.json", "packages/browser/vitest.config.ts", "packages/core/src/index.ts", "tools/vitest.shared.ts"],
    tests: ["packages/browser/test/**"],
  },
  {
    name: "sdk", cwd: "packages/sdk", args: [],
    sources: ["packages/core/src/**", "packages/browser/src/**", "packages/sdk/**"],
    whole: ["packages/sdk/package.json", "packages/sdk/vite.config.ts", "packages/core/src/index.ts", "tools/vitest.shared.ts"],
    tests: ["packages/sdk/test/**"],
  },
  {
    name: "extension", cwd: "apps/extension", args: [],
    sources: ["packages/core/src/**", "packages/browser/src/**", "packages/react/src/**", "apps/ui/src/**", "apps/extension/**"],
    whole: ["apps/extension/package.json", "apps/extension/vitest.config.ts", "packages/browser/vite-plugin.ts", "packages/core/src/index.ts", "tools/vitest.shared.ts"],
    tests: ["apps/extension/test/**"],
  },
  {
    name: "ui", cwd: ".", args: ["-c", "apps/ui/vitest.ui.config.ts"],
    sources: ["packages/core/src/**", "packages/browser/src/**", "packages/react/**", "apps/ui/src/**"],
    whole: ["apps/ui/vitest.ui.config.ts", "apps/ui/src/test/setup.ts", "packages/browser/vite-plugin.ts", "packages/core/src/index.ts", "tools/vitest.shared.ts", "tools/vitest.shards.ts"],
    tests: ["apps/ui/src/**", "packages/react/test/**"],
    // Its config reads the locale files from disk (localesAtOnce), so they are in no import graph: a changed area file
    // runs the tests of the code that names its keys, and the tests that load the locales themselves (usingStrings).
    strings: { files: "apps/ui/src/locales/*/*.json", in: ["apps/ui/src/**", "packages/react/**"], readers: ["apps/ui/src/locales{,/index}", "apps/ui/src/locales/??{,/index}", "apps/ui/src/test/i18n/locales"] },
  },
  {
    name: "matrix", cwd: ".", args: ["-c", "e2e/matrix/vitest.config.ts"],
    sources: ["e2e/matrix/**"],
    whole: ["e2e/matrix/vitest.config.ts", "tools/vitest.shared.ts"],
    tests: ["e2e/matrix/*"],
  },
  {
    name: "scripts", cwd: ".", args: ["-c", "tools/scripts/vitest.config.ts"],
    sources: ["tools/scripts/**"],
    // Also the files its tests read from disk: `vitest related` finds no test for those (the whole suite is ~20 s).
    whole: [
      "tools/scripts/vitest.config.ts", "tools/vitest.shared.ts",
      ".github/workflows/**", ".github/dependabot.yml", "e2e/features.json", "apps/web/nginx*.conf", "apps/web/Dockerfile",
      "apps/desktop/tauri.conf.json", "apps/desktop/gen/android/gradle/wrapper/**",
    ],
    // Docs, crates and configs a few of its tests read from disk: a change there runs those tests, not the suite.
    // affected.test.ts fails on a test that reads a repository file by name and is in neither list.
    reads: {
      "README.md": ["readme", "androidReleased"],
      "docs/INSTALLATION.md": ["readme", "androidReleased", "bumpVersion"],
      "{docs/README.md,docs/FEATURES.md,docs/WEB.md,docs/APPS.md,docs/ANDROID.md,docs/wisps/ADAPTER-ROADMAP.md,apps/website/content/*.ts}": ["androidReleased"],
      "docs/RELEASING.md": ["chromeWebStore", "npmPublish", "webLatest"],
      "{CHANGELOG.md,apps/desktop/Cargo.toml,apps/website/lib/release.ts,apps/extension/public/manifest.json,packages/browser/src/shared/features.ts}": ["bumpVersion"],
      "packages/cli/package.json": ["npmPublish", "cliShrinkwrap"],
      "apps/website/package.json": ["websiteSteps"],
      ".gitignore": ["cliShrinkwrap"],
      "apps/desktop/src/{translate,translate_models}.rs": ["translationRuntimes"],
      "e2e/playwright.config.ts": ["e2eWorkflow"],
      ".github/security-allowlist.json": ["securityScanAllowlist"],
      "rust-toolchain.toml": ["rustToolchain", "irohWebBuild"],
      ".github/actions/node-npm/action.yml": ["npmCacheWorkflow"],
      "Cargo.toml": ["androidNativeWorkflow"],
      "{apps/desktop/tauri.e2e.conf.json,tsconfig.json}": ["desktopMacBuild"],
      // Its postinstall: matched even when its "scripts" alone changed (a change elsewhere in it runs everything).
      "package.json": ["releaseInstallScripts", "webAppsTestFlag"],      "{native/transports/Cargo.toml,native/transports/iroh-web/**,packages/iroh-web/pkg/**}": ["irohWebBuild"],
      "{packages/cli/vite.config.ts,packages/cli/vitest.config.ts,packages/cli/test/support/cli.ts}": ["affected"],
      "{packages/cli/vite.config.ts,e2e/fixtures/chess/**}": ["storeKeys"],
      "{eslint.config.mjs,tools/eslint/**}": ["eslintRules"],
      // The relays' servers run in their own folder (`spawn(process.execPath, ["server.mjs"], { cwd })`): no import.
      "infra/services/{push-relay,hyperdht-relay}/server.mjs": ["relayListen", "relayLogWriteError", "relaySettings", "relayStop"],
      "{infra/services/pkarr-relay/server.mjs,packages/core/test/vectors/turn-record.json}": ["pkarrRelay"],
      "infra/services/hyperdht-relay/README.md": ["hyperdhtRelayLimitLines"],
      // Imported after the test takes the patched punch clock off hyperdht, so by a path, not an import.
      "infra/services/hyperdht-relay/relay.mjs": ["hyperdhtRandomPunchClock"],
      "infra/services/hyperdht-relay/{Dockerfile,docker-compose.yml}": ["relaySettings"],
      "apps/desktop/gen/android/app/src/main/AndroidManifest.xml": ["androidConfigChanges", "androidTaskAffinity"],
      "apps/desktop/gen/android/app/build.gradle.kts": ["androidConfigChanges"],
      "apps/desktop/Cargo.toml": ["updaterManifest"],
      "apps/web/public/app-frame.html": ["webAppsTestFlag"],
      "e2e/desktop/compat.spec.ts": ["fetchCompatDesktop"],
      "e2e/infra/docker-compose.yml": ["e2eInfra"],
      // The macOS Desktop gate's test follows what the macOS specs, their setup and support and the voice check import
      // and name.
      "{e2e/desktop-macos/**,e2e/playwright.desktop-macos.config.ts,e2e/support/**,e2e/matrix/**,tools/scripts/voice-media/**}": ["ci-changes"],
      "{e2e/infra/sfu-token,e2e/infra/atproto,infra/services/hyperdht-relay,infra/services/pkarr-relay}/{package.json,package-lock.json,Dockerfile}": ["sfuToken"],
      // Named through a list or a parameter, so the by-name guard can't see them.
      "{infra/docker-compose.yml,apps/website/docker-compose.yml}": ["composePorts"],
      "{packages/browser,packages/cli,native/transports/hyperdht,infra/services/hyperdht-relay}/{package.json,package-lock.json}": ["hyperdhtOneVersion"],
      // Found by walking the tree: a Dockerfile's `FROM node:N`, and which folders hold a lockfile.
      "{**/Dockerfile,**/settings.gradle,**/settings.gradle.kts,.github/actions/*/action.yml,.github/actions/*/action.yaml}": ["dependabotCoverage"],
      "**/{package-lock.json,Cargo.lock}": ["dependabotCoverage", "securityScanCoverage"],
      // The Android build has no lockfile: the scan reads the Maven coordinates of its build files.
      "**/*.{gradle,gradle.kts}": ["securityScanCoverage", "securityScanAllowlist"],
      // Each workspace's src and manifest (and the shared UI's src, the root's), listed by git: no path in its text.
      "{packages/*/src/**,packages/*/package.json,apps/extension/src/**,apps/extension/package.json,apps/mini/*/src/**,apps/mini/*/package.json,apps/web/src/**,apps/web/package.json,apps/ui/src/**}": ["workspaceDepsDeclared"],
    },
    tests: ["tools/scripts/test/**"],
  },
  {
    name: "cli", cwd: "packages/cli", args: [],
    sources: ["packages/core/src/**", "packages/browser/src/**", "packages/cli/**"],
    whole: ["packages/cli/package.json", "packages/cli/vitest.config.ts", "packages/cli/vite.config.ts", "packages/cli/test/support/build.ts", "packages/core/src/index.ts", "tools/vitest.shared.ts", "tools/vitest.shards.ts"],
    tests: ["packages/cli/test/**"],
    // Most CLI tests run dist/ghostly.mjs (built by the globalSetup) through `runner`, which imports none of what
    // the binary is built from. A change the build takes in (bundleReaches from `entry`; without the sources, one
    // under `sources`) hands vitest the runner too, and vitest runs the tests that import it.
    bundle: { entry: "packages/cli/src/bin.ts", runner: "packages/cli/test/support/cli.ts", sources: ["packages/core/src/**", "packages/browser/src/**", "packages/cli/src/**"] },
  },
  {
    // The Chess mini-app: its tests import only its own code and the mini-app API types (packages/core/src/miniApp.ts).
    name: "chess", cwd: "apps/mini/chess", args: [],
    sources: ["packages/core/src/miniApp.ts", "apps/mini/chess/**"],
    whole: ["apps/mini/chess/package.json", "apps/mini/chess/vitest.config.ts", "apps/mini/chess/vite.config.ts", "tools/vitest.shared.ts"],
    tests: ["apps/mini/chess/test/**"],
  },
  {
    // The pinned Chess the e2e runs (e2e/fixtures/chess, from Chess's signed bundle): its test reads the fixture from
    // disk, which no import graph shows, so a change to it runs it (whole: that one file).
    name: "chess fixture", cwd: ".", args: ["-c", "tools/scripts/vitest.config.ts", "test/chessFixture.test.ts"],
    sources: [],
    whole: ["e2e/fixtures/chess/**"],
    tests: [],
  },
  {
    // CI's path gates (tools/scripts/ci-changes.mjs) must cover every file the website's scripts and code (browser
    // checks, lib, app, components), the packages' and the extension's code and the crates' Rust name, every local
    // action CI's workflows use, and every file a document the site publishes links to. Its test reads those from disk
    // for the paths they name, which no import graph shows, so a change to one runs it (whole: that one file, about
    // 150 ms). A draft's tier is all the merge train waits for: without this, a website script naming an uncovered file
    // went red only in batches (2026-11-03). A workflow change runs it through the scripts project, which holds it and
    // runs whole.
    name: "ci gates", cwd: ".", args: ["-c", "tools/scripts/vitest.config.ts", "test/ci-changes.test.ts"],
    sources: [],
    whole: ["apps/website/scripts/**", "apps/website/**/*.{ts,tsx,mts,js,mjs}", "docs/wisps/**", "docs/{PROTOCOL,SDK,USDT-INTEGRATION,DHT-DELIVERY}.md", "packages/**/*.{ts,tsx,mts,js,mjs}", "apps/extension/**/*.{ts,tsx,mts,js,mjs}", "apps/desktop/**/*.rs", "native/transports/**/*.rs", ".github/actions/**"],
    tests: [],
  },
  {
    // The Android app's Kotlin: only the APK builds compile it, and they are not part of CI Success. Its test reads
    // the sources from disk for a comment Kotlin would never close (whole: that one file).
    name: "android kotlin", cwd: ".", args: ["-c", "tools/scripts/vitest.config.ts", "test/androidKotlinComments.test.ts"],
    sources: [],
    whole: ["apps/desktop/gen/android/**/*.{kt,kts}"],
    tests: [],
  },
];

/**
 * CI's draft tier splits the unit projects over a few runners (`--unit-group <i>/<n>`): a change to core reaches most
 * of ui, browser and cli, minutes each, and one after another they passed the job's 20 minutes. Each of these gets a
 * group of its own while there are groups for it; the last group takes every other project.
 */
export const UNIT_ALONE = ["ui", "browser", "cli"];

/**
 * Projects of UNIT_ALONE too slow for one runner even alone: they run in two halves (`vitest --shard 1/2` and `2/2`,
 * cut by time: tools/vitest.shards.ts), the first in their own group. The cli's second half goes beside the last
 * group's small projects; one of UNIT_HALVED_FROM's to the group the plan predicts lightest. A change reaching the CLI's
 * bundle ran ~130 of its files for 6-8 minutes while the other groups took 1-2; one reaching core code the UI imports
 * ran all ~795 UI files for 7-12 minutes on one runner, 2-6 minutes past every other group.
 */
export const UNIT_HALVED = ["cli", "ui"];

/**
 * A project of UNIT_HALVED listed here is cut only when it runs whole or the plan predicts its run long: its estimate
 * (unitEstimate, the seconds CI took for the test files it reaches) at least this many seconds. A UI change usually
 * reaches a few files, run in well under two minutes, where a second Vitest start would only cost a runner its start.
 * Its second half goes to the group the plan predicts lightest (unitLoads) rather than the last, which holds the cli's
 * second half and every small project already. The cli, not listed, is always cut and its second half is the last's.
 */
export const UNIT_HALVED_FROM = { ui: 180 };

/** unitLoads' seconds for each Vitest a group starts, before its first test (the UI's took about 15 s). */
export const UNIT_START_SECONDS = 15;

/** `<i>/<n>` (1 ≤ i ≤ n) → { index, count }, or null. */
export function parseUnitGroup(text) {
  const m = /^(\d+)\/(\d+)$/.exec(text ?? "");
  if (!m) return null;
  const index = Number(m[1]);
  const count = Number(m[2]);
  return index >= 1 && index <= count ? { index, count } : null;
}

/** ci.yml's name for the draft tier's job that runs `group` ({ index, count }): the name the run page shows. */
export const draftUnitJob = (group) => `Affected unit tests (draft ${group.index}/${group.count})`;

/** The group (1-based, of `count`) a unit project runs in: the one of its first half for a project of UNIT_HALVED. */
export function unitGroupOf(name, count) {
  const alone = UNIT_ALONE.indexOf(name);
  return alone >= 0 && alone < count - 1 ? alone + 1 : count;
}

/**
 * Every group (of `count`) a unit project runs in, each with the `--shard` it takes there (null: all of it). One
 * group, unsharded, unless the project is halved and has a group of its own besides the last; one of UNIT_HALVED_FROM
 * also needs `units` (the plan's unit projects, with their estimates) to say its run is long, and they place its second
 * half. Every group's runner plans the same change, so each computes the same parts.
 * @param {string} name
 * @param {number} count
 * @param {{ name: string, mode: string, estimate?: { tests: number, seconds: number } }[]} [units]
 * @returns {{ group: number, shard: string | null }[]}
 */
export function unitPartsOf(name, count, units = []) {
  const group = unitGroupOf(name, count);
  if (!UNIT_HALVED.includes(name) || group === count) return [{ group, shard: null }];
  if (!(name in UNIT_HALVED_FROM)) return [{ group, shard: "1/2" }, { group: count, shard: "2/2" }];
  const unit = units.find((u) => u.name === name);
  const long = unit?.mode === "whole" || (unit?.mode === "related" && (unit.estimate?.seconds ?? 0) >= UNIT_HALVED_FROM[name]);
  if (!long) return [{ group, shard: null }];
  // The lightest of the other groups without it, the first of those on a tie.
  const loads = unitLoads(units.filter((u) => u.name !== name), count);
  let second = group === 1 ? 2 : 1;
  for (let g = 1; g <= count; g++) if (g !== group && loads[g - 1] < loads[second - 1]) second = g;
  return [{ group, shard: "1/2" }, { group: second, shard: "2/2" }];
}

/**
 * The seconds the plan predicts for each group of `count` (index 0 is group 1): the estimate of every part of a unit
 * project it runs (half of it for a half), plus UNIT_START_SECONDS for each. A project without an estimate counts its
 * start only.
 * @param {{ name: string, mode: string, estimate?: { tests: number, seconds: number } }[]} units
 * @param {number} count
 * @returns {number[]}
 */
export function unitLoads(units, count) {
  const loads = Array.from({ length: count }, () => 0);
  for (const u of units) {
    if (u.mode === "skip") continue;
    for (const part of unitPartsOf(u.name, count, units)) loads[part.group - 1] += (u.estimate?.seconds ?? 0) / (part.shard ? 2 : 1) + UNIT_START_SECONDS;
  }
  return loads;
}

/**
 * About how long a unit project's run takes: the test files the import graph reaches from what vitest is given
 * (testsReaching by the imports left at run time, as vitest follows them, and the test files among them), or all of
 * the project's test files when it runs whole, and the
 * seconds CI took for those (`seconds`: tools/scripts/test-durations.json; a file with no time counts as a typical one,
 * the median, as tools/vitest.shards.ts weighs it). Vitest also follows core's barrel, so it may run a few more: a
 * core change whose plan reached 735 UI test files (762 s recorded) ran 795 of them in 512 s on a draft runner.
 * @param {{ mode: string, tests: string[], files?: string[] }} unit  a unit project of `plan`
 * @param {Record<string, string>} files  path → text of the files to follow
 * @param {Record<string, number>} seconds
 * @param {Record<string, [string, string][]>} [packages]  the workspaces' exports (workspaceExports)
 * @returns {{ tests: number, seconds: number }}
 */
export function unitEstimate(unit, files, seconds, packages) {
  const globs = unit.tests.map(globToRegExp);
  const mine = (f) => isTest(f) && globs.some((re) => re.test(f));
  const tests = unit.mode === "whole"
    ? Object.keys(files).filter(mine)
    : [...new Set([...(unit.files ?? []).filter(mine), ...testsReaching(unit.files ?? [], files, unit.tests, packages, { types: false })])];
  const known = Object.values(seconds).sort((a, b) => a - b);
  const typical = known.length ? known[Math.floor(known.length / 2)] : 1;
  return { tests: tests.length, seconds: Math.round(tests.reduce((sum, f) => sum + (seconds[f] ?? typical), 0)) };
}

/** `npm run lint`'s scope: what eslint is given, and what makes the whole lint run. */
export const LINT = {
  scope: ["apps/ui/src/**", "packages/**", "apps/extension/src/**", "apps/extension/test/*.ts", "apps/web/src/**", "apps/mini/**", "e2e/**"],
  ext: /\.(?:[cm]?[jt]sx?)$/,
  whole: ["eslint.config.mjs", "tools/eslint/**"],
};

/**
 * Type checks: every tsc program `npm run typecheck` runs (tools/scripts/typecheck.mjs), one per tsconfig.
 * `sources`: every file the program reaches from its tsconfig's `include` (its package and what that imports), so a
 * change to @ghostly/core rechecks its importers too (an API change breaks them, not core); affected.test.ts walks the
 * imports and names a file left out. `seconds`: about what each took alone on a 4-core machine, so
 * `npm run typecheck` starts the longest first.
 */
export const TYPECHECKS = [
  { name: "core", cmd: ["npx", "tsc", "--noEmit", "-p", "packages/core/tsconfig.json"], sources: ["packages/core/**", "apps/website/lib/invite.ts"], seconds: 24 },
  { name: "browser", cmd: ["npx", "tsc", "--noEmit", "-p", "packages/browser/tsconfig.json"], sources: ["packages/core/src/**", "packages/browser/**", "apps/ui/src/{contexts,hooks,lib,locales}/**", "packages/iroh-web/pkg/**"], seconds: 18 },
  { name: "sdk", cmd: ["npx", "tsc", "--noEmit", "-p", "packages/sdk/tsconfig.json"], sources: ["packages/core/src/**", "packages/browser/src/**", "packages/sdk/**"], seconds: 8 },
  { name: "ui (root tsconfig)", cmd: ["npx", "tsc", "--noEmit"], sources: ["packages/core/src/**", "packages/browser/src/**", "packages/react/**", "apps/ui/src/**", "apps/ui/scripts/built-in-apps.mjs", "apps/web/**", "packages/iroh-web/pkg/**", "tsconfig.json", "apps/ui/vite-env.d.ts"], seconds: 76 },
  { name: "extension", cmd: ["npx", "tsc", "--noEmit", "-p", "apps/extension/tsconfig.json"], sources: ["packages/core/src/**", "packages/browser/src/**", "packages/react/src/**", "apps/ui/src/**", "packages/iroh-web/pkg/**", "apps/extension/src/**", "apps/extension/tsconfig.json"], seconds: 40 },
  { name: "extension tests", cmd: ["npx", "tsc", "--noEmit", "-p", "apps/extension/tsconfig.test.json"], sources: ["packages/core/src/**", "packages/browser/**", "packages/react/src/**", "apps/ui/src/**", "packages/iroh-web/pkg/**", "tools/vitest.shared.ts", "apps/extension/**"], seconds: 63 },
  { name: "web", cmd: ["npx", "tsc", "--noEmit", "-p", "apps/web/tsconfig.json"], sources: ["packages/core/src/**", "packages/browser/src/**", "packages/react/src/**", "apps/ui/src/**", "packages/iroh-web/pkg/**", "apps/web/**"], seconds: 55 },
  { name: "cli", cmd: ["npx", "tsc", "--noEmit", "-p", "packages/cli/tsconfig.json"], sources: ["packages/core/{src,test/support}/**", "packages/browser/{src,test/helpers}/**", "apps/ui/src/**", "apps/web/appsTestFlag.ts", "packages/iroh-web/pkg/**", "native/transports/hyperdht/**", "native/translation/package.json", "tools/vitest.{shared,shards}.ts", "packages/cli/**"], seconds: 28 },
  { name: "e2e", cmd: ["npx", "tsc", "--noEmit", "-p", "e2e"], sources: ["e2e/**", "packages/core/src/**", "packages/browser/{src,test/helpers}/**", "packages/cli/test/support/**", "apps/extension/test/atlas.mjs", "apps/ui/src/lib/mp3Encode.ts", "apps/ui/src/test/**", "apps/web/{appsTestFlag,runnerPolicy}.ts", "tools/vitest.shared.ts"], seconds: 21 },
  { name: "chess", cmd: ["npx", "tsc", "--noEmit", "-p", "apps/mini/chess/tsconfig.json"], sources: ["packages/core/src/**", "apps/mini/chess/**", "tools/vitest.shared.ts"], seconds: 3 },
];
export const TYPECHECK_WHOLE = ["tsconfig.json", "packages/*/tsconfig*.json"];

/** The Rust crates, as CI's Tauri job checks them. */
export const RUST = [
  { name: "desktop", sources: ["apps/desktop/**", "native/transports/**", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"] },
];

/** The Playwright config of the web and extension projects: a change there can change every spec. */
export const E2E_WHOLE = ["e2e/playwright.config.ts", "e2e/tsconfig.json"];
/** Desktop specs run through tauri-driver on Linux and Windows only (e2e/playwright.desktop.config.ts). */
export const DESKTOP = ["e2e/desktop/**", "e2e/playwright.desktop.config.ts", "e2e/support/desktop.ts", "apps/desktop/**", "apps/ui/src/desktop/**", "native/transports/**"];

const isTest = (p) => /\.test\.[cm]?[jt]sx?$/.test(p);
/** Prose: no test imports it and no compiler reads it. */
const isDoc = (p) => /\.(?:md|mdx|txt)$/i.test(p) || p.startsWith("docs/");
const isSpec = (p) => p.startsWith("e2e/") && /\.spec\.[cm]?[jt]sx?$/.test(p);
/** The specs of e2e/playwright.config.ts (web and extension); Desktop and the matrix have configs of their own. */
const isSuiteSpec = (p) => isSpec(p) && /^e2e\/(?:web|extension)\//.test(p);

// ---------- e2e specs ----------

/** The feature ids a spec's `tag: [...]` literals name (the same reading as tools/scripts/test-map.mjs). */
export function specFeatures(text) {
  const ids = new Set();
  for (const m of text.matchAll(/\btag\s*:\s*(\[[^\]]*\]|"[^"]*"|'[^']*'|`[^`]*`)/g)) {
    for (const t of m[1].matchAll(/["'`]@feature:([^"'`]+)["'`]/g)) ids.add(t[1]);
  }
  return ids;
}

/** The relative imports of a TypeScript file, resolved against it (no extension, as they are written). */
export function relativeImports(file, text) {
  const dir = file.split("/").slice(0, -1);
  const out = [];
  for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
    const parts = [...dir];
    for (const seg of m[1].split("/")) {
      if (seg === "..") parts.pop();
      else if (seg !== ".") parts.push(seg);
    }
    out.push(parts.join("/").replace(/\.(?:[cm]?[jt]sx?)$/, ""));
  }
  return out;
}

/**
 * The workspace packages' entry points, from their package.json files (path → text): name → [subpath, file] pairs,
 * each file relative to the repository root. "exports" as Node reads it (a string, a map of subpaths, conditions:
 * `import`, then `default`), or "main" without it. A `*` in a subpath stands for the rest of the specifier.
 *
 * @param {Record<string, string>} manifests
 * @returns {Record<string, [string, string][]>}
 */
export function workspaceExports(manifests) {
  /** @type {Record<string, [string, string][]>} */
  const out = {};
  const target = (t) => (typeof t === "string" ? t : t && typeof t === "object" ? target(t.import ?? t.default) : null);
  for (const [path, text] of Object.entries(manifests)) {
    let pkg;
    try { pkg = JSON.parse(text); } catch { continue; }
    const entry = pkg?.exports ?? pkg?.main;
    if (typeof pkg?.name !== "string" || entry === undefined) continue;
    const dir = path.split("/").slice(0, -1).join("/");
    const map = entry && typeof entry === "object" && Object.keys(entry).some((k) => k.startsWith(".")) ? entry : { ".": entry };
    out[pkg.name] = Object.entries(map)
      .map(([sub, t]) => [sub, target(t)])
      .filter(([, t]) => typeof t === "string")
      .map(([sub, t]) => [sub, [dir, t.replace(/^\.\//, "")].filter(Boolean).join("/")]);
  }
  return out;
}

/** What following package names meant before plan() was given the workspaces' exports: core's barrel, browser's src. */
/** @type {Record<string, [string, string][]>} */
const KNOWN_PACKAGES = { "@ghostly/core": [[".", "packages/core/src/index.ts"]], "@ghostly/browser": [["./*", "packages/browser/src/*.ts"]] };

/**
 * The workspace files a file imports by package name (`@ghostly/iroh-web`, `@ghostly/browser/engine/node`) or resolves
 * that way (`require.resolve("@ghostly/iroh-web/wasm")`), as `packages` (workspaceExports) maps them: paths without
 * extension, as relativeImports gives them. A name no workspace has (a dependency) is left out.
 *
 * @param {string} text
 * @param {Record<string, [string, string][]>} [packages]
 * @returns {string[]}
 */
export function packageImports(text, packages = KNOWN_PACKAGES) {
  const out = [];
  for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\.resolve\(\s*)["']([^"'./][^"']*)["']/g)) {
    const spec = m[1];
    const name = Object.keys(packages).filter((n) => spec === n || spec.startsWith(`${n}/`)).sort((a, b) => b.length - a.length)[0];
    if (!name) continue;
    const sub = `.${spec.slice(name.length)}`;
    for (const [key, file] of packages[name]) {
      const star = key.indexOf("*");
      if (key === sub) { out.push(stripExt(file)); break; }
      if (star < 0 || sub.length < key.length - 1 || !sub.startsWith(key.slice(0, star)) || !sub.endsWith(key.slice(star + 1))) continue;
      const part = stripExt(sub.slice(star, sub.length - (key.length - star - 1)));
      out.push(stripExt(file.replaceAll("*", () => part)));
      break;
    }
  }
  return out;
}

/**
 * The e2e specs a changed e2e helper reaches, following relative imports inside e2e/.
 * `e2eFiles`: { path: text } of every TypeScript file under e2e/.
 */
export function specsImporting(changed, e2eFiles) {
  const strip = (p) => p.replace(/\.(?:[cm]?[jt]sx?)$/, "");
  const importers = new Map();
  for (const [path, text] of Object.entries(e2eFiles)) {
    for (const dep of relativeImports(path, text)) {
      if (!importers.has(dep)) importers.set(dep, new Set());
      importers.get(dep).add(path);
    }
  }
  const seen = new Set();
  const queue = [strip(changed)];
  const specs = new Set();
  while (queue.length) {
    const cur = queue.pop();
    for (const imp of importers.get(cur) ?? []) {
      if (seen.has(imp)) continue;
      seen.add(imp);
      if (isSpec(imp)) specs.add(imp);
      queue.push(strip(imp));
    }
  }
  return specs;
}

// ---------- tests that import across workspaces ----------

/**
 * The test files that reach one of `changed` through imports, directly or through other files: relative paths, and
 * workspace package names (`@ghostly/iroh-web`, packageImports). `@ghostly/core`'s barrel is not followed: through it
 * every test reaches every core module, and throughCoreBarrel reads it name by name instead.
 * `./x`, `./x.js` and `./x.ts` all name x.ts, and `./dir` names dir/index.ts; other extensions (`.json`) are kept.
 *
 * @param {string[]} changed  changed files (deleted ones too: their importers break)
 * @param {Record<string, string>} files  path → text of the files to follow
 * @param {string[]} tests  globs of the test files wanted
 * @param {Record<string, [string, string][]>} [packages]  the workspaces' exports (workspaceExports)
 * @param {{ types?: boolean }} [options]  types: false follows only the imports left at run time (withoutTypeImports),
 *   as `vitest related` does; the plan's estimate counts those
 * @returns {string[]} those test files, sorted
 */
export function testsReaching(changed, files, tests, packages, { types = true } = {}) {
  const importers = importersOf(files, packages, types);
  const wanted = tests.map(globToRegExp);
  const seen = new Set(changed);
  const queue = changed.map(stripExt);
  const out = new Set();
  while (queue.length) {
    for (const imp of importers.get(queue.pop()) ?? []) {
      if (seen.has(imp)) continue;
      seen.add(imp);
      if (isTest(imp) && wanted.some((re) => re.test(imp))) out.add(imp);
      queue.push(stripExt(imp));
    }
  }
  return [...out].sort();
}

/** testsReaching's graphs, by `files` record, exports map and `types`: plan() asks once per unit project with the same. */
const importerGraphs = new WeakMap();

/**
 * `text` without its type-only imports and re-exports (`import type`, `export type … from`, an import whose every name
 * is `type`): esbuild drops them, so Vitest's graph never follows them. A browser devices/store.ts change reached 571
 * browser test files through them, 237 without; `vitest related` ran 230 (931 s recorded predicted, 387 s ran).
 */
export function withoutTypeImports(text) {
  return text
    .replace(/\b(?:import|export)\s+type\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+)\s*from\s*["'][^"']*["']/g, "")
    .replace(/\bimport\s*\{([^}]*)\}\s*from\s*["'][^"']*["']/g, (all, names) => {
      const list = names.split(",").map((n) => n.trim()).filter(Boolean);
      return list.length && list.every((n) => /^type\s/.test(n)) ? "" : all;
    });
}

/**
 * Module (no extension, and its `/index`) → the files that import it; with `types` false, by the imports left at run
 * time only. Both graphs are made in one pass, so `files` is read once: change none after.
 */
function importersOf(files, packages, types = true) {
  let graphs = importerGraphs.get(files);
  if (!graphs) importerGraphs.set(files, (graphs = new Map()));
  let pair = graphs.get(packages);
  if (!pair) {
    pair = { true: new Map(), false: new Map() };
    const add = (importers, deps, path) => {
      for (const dep of deps) {
        for (const key of [dep, `${dep}/index`]) {
          if (!importers.has(key)) importers.set(key, new Set());
          importers.get(key).add(path);
        }
      }
    };
    const depsOf = (path, text) => [...relativeImports(path, text), ...packageImports(text, packages).filter((d) => d !== CORE_INDEX)];
    for (const [path, text] of Object.entries(files)) {
      add(pair.true, depsOf(path, text), path);
      add(pair.false, depsOf(path, withoutTypeImports(text)), path);
    }
    graphs.set(packages, pair);
  }
  return pair[types];
}

/**
 * The integration test files (tools/scripts/integration-tests.json, repository paths) a unit project's plan reaches:
 * all of the project's when it runs whole, those among its related files or importing one of them otherwise. As
 * `vitest related` would pick them; `test:affected` leaves them out unless --integration is given.
 *
 * @param {{ mode: string, tests: string[], files?: string[] }} unit  a unit project of `plan`
 * @param {string[]} list  the integration files
 * @param {Record<string, string>} [files]  path → text of the files to follow
 * @param {Record<string, [string, string][]>} [packages]  the workspaces' exports (workspaceExports)
 * @returns {string[]}
 */
export function integrationReached(unit, list, files, packages) {
  const mine = list.filter((f) => unit.tests.some((g) => globToRegExp(g).test(f)));
  if (unit.mode === "skip" || !mine.length) return [];
  if (unit.mode === "whole" || !files) return mine;
  const hit = new Set([...unit.files.filter((f) => mine.includes(f)), ...testsReaching(unit.files, files, mine, packages)]);
  return mine.filter((f) => hit.has(f));
}

// ---------- tests that read a file from disk ----------

/**
 * The repository paths a test file names as string literals, as it would read them from disk: `"apps/web/nginx.conf"`
 * (from the repository root or any folder above the test), `"index.css"` joined to a folder above it,
 * `"../../sdk/src/app.ts"` (from the test, or from its folder), `join(import.meta.dirname, "..", "public", "_locales")`
 * (adjacent literals joined) and the fixed head of a template (`` `apps/web/public${icon}` ``). Names that are
 * no file of the repository come out too; they never match a changed file. `dir`: a folder (two or more named parts,
 * no extension), so a change anywhere under it counts.
 *
 * @param {string} file  the test file
 * @param {string} text  its text
 * @returns {{path: string, dir: boolean}[]}
 */
export function namedPaths(file, text) {
  // Every quote may open a literal (a regex literal's quotes would throw a left-to-right reading off by one).
  const literals = new Map();
  for (const m of text.matchAll(/(?=(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1)/g)) literals.set(m.index, { value: m[2], end: m.index + m[2].length + 2, template: m[1] === "`" });
  const names = [];
  for (const [start, literal] of literals) {
    // A module it imports is vitest's to follow, not a read.
    if (/(?:\bfrom|\bimport\s*\(?|\b(?:mock|doMock|importActual|importOriginal|require)\s*\()\s*$/.test(text.slice(Math.max(0, start - 24), start))) continue;
    if (literal.template && literal.value.includes("${")) {
      names.push(literal.value.slice(0, literal.value.indexOf("${")));
      continue;
    }
    names.push(literal.value);
    // `join(root, "..", "web", "src", "main.tsx")`: the literals in a row, one path.
    let joined = literal.value;
    for (let cur = literal; ;) {
      const comma = /^\s*,\s*/.exec(text.slice(cur.end, cur.end + 40));
      const next = comma && literals.get(cur.end + comma[0].length);
      if (!next || (next.template && next.value.includes("${"))) break;
      joined += `/${next.value}`;
      names.push(joined);
      cur = next;
    }
  }
  const dir = file.split("/").slice(0, -1);
  const out = new Map();
  for (const name of names) {
    if (!name || name.length > 200 || !/[./]/.test(name) || /[\s*?{}[\]()|^$\\:@<>,;=!#%&+~]/.test(name)) continue;
    const segs = name.split("/").filter((s) => s && s !== ".");
    const named = segs.filter((s) => s !== "..");
    if (!named.length) continue;
    const folder = named.length >= 2 && !named[named.length - 1].includes(".");
    // A relative name is joined to the test (`fileURLToPath(import.meta.url)`) or its folder; a bare one to a folder above.
    const bases = segs[0] === ".." || name.startsWith("./") ? [[...dir, file.split("/").pop()], dir] : dir.map((_, k) => dir.slice(0, dir.length - k)).concat([[]]);
    for (const base of bases) {
      const parts = [...base];
      let outside = false;
      for (const s of segs) {
        if (s !== "..") parts.push(s);
        else if (parts.length) parts.pop();
        else { outside = true; break; }
      }
      if (!outside && parts.length) out.set(parts.join("/"), out.get(parts.join("/")) || folder);
    }
  }
  return [...out].map(([path, isDir]) => ({ path, dir: isDir }));
}

/**
 * The test files (`*.test.*` in `files`) that name one of `changed` by path (namedPaths): they read it from disk, and
 * no import graph shows that, so `vitest related` finds none of them.
 *
 * @param {string[]} changed  changed files (deleted ones too: the test that reads one fails)
 * @param {Record<string, string>} files  path → text of the files to look in
 * @returns {string[]} those test files, sorted
 */
export function testsReading(changed, files) {
  return filesNaming(changed, files, isTest);
}

/**
 * The files in `files` that `keep` takes and that name one of `changed` by path (namedPaths), as testsReading.
 *
 * @param {string[]} changed
 * @param {Record<string, string>} files  path → text
 * @param {(path: string) => boolean} keep
 * @param {boolean} [folders]  a folder named counts for the files in it (false: only the file's own name counts)
 * @returns {string[]} sorted
 */
export function filesNaming(changed, files, keep, folders = true) {
  if (!changed.length) return [];
  const exact = new Set(changed);
  // A file is read only when it holds the name of a changed file or of a folder one is in.
  const words = [...new Set(changed.flatMap((p) => (folders ? p.split("/") : [p.split("/").pop()])))];
  // The folders a changed file is in, at every depth: one lookup per folder named, not one pass over `changed`.
  const above = new Set(folders ? changed.flatMap((p) => p.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))) : []);
  const out = [];
  for (const [path, text] of Object.entries(files)) {
    if (!keep(path) || !words.some((w) => text.includes(w))) continue;
    if (namedPaths(path, text).some((n) => exact.has(n.path) || (n.dir && above.has(n.path)))) out.push(path);
  }
  return out.sort();
}

// ---------- locale strings ----------

/**
 * The files that use a changed locale file's strings: those in `strings.in` naming a key of its area (`"chat.…"`,
 * `` `chat.${x}` `` for apps/ui/src/locales/<language>/chat.json, in any language: some tests render another), and the
 * tests importing one of `strings.readers` (a locale whole: key parity, placeholders, plurals). vitest runs those
 * tests, and the ones importing the others.
 *
 * @param {string[]} changed  changed files (deleted ones too: their keys go missing)
 * @param {Record<string, string>} files  path → text of the files to look in
 * @param {{files: string, in: string[], readers: string[]}} strings
 * @returns {string[]} those files, sorted
 */
export function usingStrings(changed, files, strings) {
  const locale = globToRegExp(strings.files);
  const areas = [...new Set(changed.filter((p) => locale.test(p)).map((p) => p.split("/").pop().slice(0, -".json".length)))];
  if (!areas.length) return [];
  const key = new RegExp(`["'\`](?:${areas.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\.[\\w$]`);
  const within = strings.in.map(globToRegExp);
  const readers = strings.readers.map(globToRegExp);
  const out = [];
  for (const [path, text] of Object.entries(files)) {
    if (!within.some((re) => re.test(path))) continue;
    if (key.test(text) || (isTest(path) && relativeImports(path, text).some((d) => readers.some((re) => re.test(d))))) out.push(path);
  }
  return out.sort();
}

// ---------- what a bundle is built from ----------

/**
 * The modules a bundle is built from (paths without extension): `entry` and what it imports, by relative path or
 * through a workspace package (packageImports: `@ghostly/core` is core's barrel, `@ghostly/browser/x` is
 * packages/browser/src/x). A module not in `files` (a .json, a deleted file) is kept but not followed.
 *
 * @param {string | string[]} entry  the bundle's entry file, or several (a tsc program's included files)
 * @param {Record<string, string>} files  path → text of the files to follow
 * @param {Record<string, [string, string][]>} [packages]  the workspaces' exports (workspaceExports)
 * @returns {Set<string>}
 */
export function bundleReaches(entry, files, packages) {
  const byModule = new Map(Object.keys(files).map((p) => [stripExt(p), p]));
  const out = new Set();
  const queue = [entry].flat().map(stripExt);
  while (queue.length) {
    const mod = queue.pop();
    const path = byModule.get(mod) ?? byModule.get(`${mod}/index`);
    const id = path ? stripExt(path) : mod;
    if (out.has(id)) continue;
    out.add(id);
    if (!path) continue;
    queue.push(...relativeImports(path, files[path]), ...packageImports(files[path], packages));
  }
  return out;
}

// ---------- seeing through @ghostly/core's barrel ----------

const CORE_SRC = "packages/core/src/";
const CORE_INDEX = "packages/core/src/index";
const stripExt = (p) => p.replace(/\.(?:d\.ts|[cm]?[jt]sx?)$/, "");
const nameOf = (spec) => spec.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop().trim();
const namesIn = (list) => list.split(",").map(nameOf).filter(Boolean);
const origNameOf = (spec) => spec.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();

/** Names a core module exports: its own declarations, `export { a, b }` lists, and what it re-exports. */
function exportedNames(module, coreFiles, seen = new Set()) {
  if (seen.has(module)) return new Set();
  seen.add(module);
  const text = coreFiles[module] ?? "";
  const names = new Set();
  for (const m of text.matchAll(/^export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const|let|var|class|interface|type|enum|namespace)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of text.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)) for (const n of namesIn(m[1])) names.add(n);
  for (const m of text.matchAll(/^export\s*\*\s*from\s*["'](\.{1,2}\/[^"']+)["']/gm)) {
    for (const n of exportedNames(relativeImports(module, `from "${m[1]}"`)[0], coreFiles, seen)) names.add(n);
  }
  return names;
}

/**
 * Everything imports @ghostly/core through its barrel (packages/core/src/index.ts), so to vitest's module graph
 * every test depends on every core module and `vitest related packages/core/src/sshsig.ts` runs them all. This reads
 * the imports instead: the core modules that change (the changed ones and the core modules importing them), the
 * names they export through the barrel, and the files outside core that import one of those names (or the whole
 * barrel: `import * as`, `export *`, `import("@ghostly/core")`) or import a changed module by path.
 *
 * @param {string[]} changedCore  changed files under packages/core/src (not index.ts: that is everything)
 * @param {Record<string, string>} files  path → text of every TypeScript file that may import core (core included)
 * @returns {string[]} the files outside packages/core/src that depend on the change
 */
export function throughCoreBarrel(changedCore, files) {
  const coreFiles = Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith(CORE_SRC)).map(([p, t]) => [stripExt(p), t]));
  // The core modules affected: the changed ones and, transitively, the core modules that import them.
  const affected = new Set(changedCore.map(stripExt));
  for (let grew = true; grew;) {
    grew = false;
    for (const [mod, text] of Object.entries(coreFiles)) {
      if (affected.has(mod) || mod === CORE_INDEX) continue;
      if (relativeImports(mod, text).some((d) => affected.has(d))) { affected.add(mod); grew = true; }
    }
  }
  // The barrel names those modules provide.
  const exposed = new Set();
  const index = coreFiles[CORE_INDEX] ?? "";
  for (const m of index.matchAll(/^export\s*\*\s*from\s*["'](\.{1,2}\/[^"']+)["']/gm)) {
    const mod = relativeImports(CORE_INDEX, `from "${m[1]}"`)[0];
    if (affected.has(mod)) for (const n of exportedNames(mod, coreFiles)) exposed.add(n);
  }
  for (const m of index.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/gm)) {
    if (affected.has(relativeImports(CORE_INDEX, `from "${m[2]}"`)[0])) for (const n of namesIn(m[1])) exposed.add(n);
  }
  const isBarrel = (file, spec) => spec === "@ghostly/core" || (spec.startsWith(".") && [CORE_INDEX, CORE_SRC.slice(0, -1)].includes(relativeImports(file, `from "${spec}"`)[0]));
  const out = [];
  for (const [path, text] of Object.entries(files)) {
    if (path.startsWith(CORE_SRC)) continue;
    let hit = relativeImports(path, text).some((d) => affected.has(d));
    // Type-only imports are left out: they change no test's behaviour, and the typecheck step covers them.
    for (const m of text.matchAll(/\b(import|export)\s+(type\s+)?(\*\s*(?:as\s+[A-Za-z0-9_$]+\s*)?|\{([^}]*)\}\s*)from\s*["']([^"']+)["']/g)) {
      if (hit) break;
      // A subpath of the package (`@ghostly/core/miniApp`, its package.json "exports") is that one module.
      if (!m[2] && m[5].startsWith("@ghostly/core/") && affected.has(`${CORE_SRC}${m[5].slice("@ghostly/core/".length)}`)) hit = true;
      if (m[2] || !isBarrel(path, m[5])) continue;
      if (m[3].trim().startsWith("*")) hit = true;
      else if (m[4] !== undefined && m[4].split(",").filter((n) => !/^\s*type\s/.test(n)).map(origNameOf).some((n) => exposed.has(n))) hit = true;
    }
    // `await import("@ghostly/core")` may use anything; `import("@ghostly/core").Name` and `typeof import(...)` are types.
    if (!hit) for (const m of text.matchAll(/(\btypeof\s+)?\bimport\s*\(\s*["']([^"']+)["']\s*\)(\s*\.)?/g)) if (isBarrel(path, m[2]) && !m[1] && !m[3]) hit = true;
    if (hit) out.push(path);
  }
  return out.sort();
}

// ---------- the plan ----------

/**
 * @param {object} input
 * @param {{path: string, exists: boolean, scriptsOnly?: boolean}[]} input.changed  scriptsOnly: a package.json whose
 *   "scripts" alone changed (it installs nothing new, so it is left out; run the script you changed yourself)
 * @param {{features: {id: string}[], paths?: Record<string, string[]>}} input.inventory
 * @param {Record<string, string>} input.e2eFiles  every .ts under e2e/ (path → text); specs are the *.spec.ts
 * @param {Record<string, string>} [input.codeFiles]  every TypeScript/JavaScript file of the workspaces (path →
 *   text), core's own included: with it, a change in packages/core/src reaches the tests of what imports it
 *   (throughCoreBarrel) instead of every test behind the barrel, and a change outside a project's `sources` (or a
 *   file deleted anywhere) reaches the project's tests that import it by relative path or package name (testsReaching)
 * @param {Record<string, [string, string][]>} [input.packages]  the workspaces' exports (workspaceExports), for the
 *   imports by package name; without it, @ghostly/core and @ghostly/browser's src
 * @param {Record<string, number>} [input.seconds]  the seconds CI took per test file (tools/scripts/test-durations.json;
 *   0 for one the run leaves out): with codeFiles, each unit project that runs gets its `estimate` (unitEstimate), which
 *   cuts a project of UNIT_HALVED_FROM in halves and places them (unitPartsOf)
 */
export function plan({ changed: all, inventory, e2eFiles, codeFiles, packages, seconds }) {
  const scriptsOnly = all.filter((c) => c.scriptsOnly).map((c) => c.path);
  const changed = all.filter((c) => !c.scriptsOnly);
  const match = (globs, path) => globs.some((g) => globToRegExp(g).test(path));
  const matching = (globs) => changed.filter((c) => match(globs, c.path));
  const code = changed.filter((c) => !isDoc(c.path));
  const everything = matching(EVERYTHING);
  const why = (files) => files.map((c) => c.path).join(", ");
  const everythingWhy = everything.length ? `${why(everything)} changed (dependencies for every workspace)` : null;

  // unit
  const coreChanged = changed.filter((c) => c.exists && c.path.startsWith(CORE_SRC) && /\.[cm]?tsx?$/.test(c.path)).map((c) => c.path);
  const coreDependents = coreChanged.length && codeFiles ? throughCoreBarrel(coreChanged, codeFiles) : [];
  // The tests that read a changed file from disk by its name (docs included): no import graph shows those.
  const readers = codeFiles ? testsReading(changed.map((c) => c.path), codeFiles) : [];
  const planned = UNIT_PROJECTS.map((p) => {
    const whole = matching(p.whole);
    if (everythingWhy || whole.length) return { ...p, mode: "whole", reason: everythingWhy ?? `${why(whole)} changed` };
    // Without codeFiles a core module goes to vitest as it is (and reaches every test behind the barrel).
    const direct = code.filter((c) => c.exists && match(p.sources, c.path) && !(codeFiles && coreChanged.includes(c.path))).map((c) => c.path);
    const viaCore = coreDependents.filter((f) => match(p.sources, f) && !direct.includes(f));
    // Outside `sources` vitest is not asked (it would transform every test to find none), so the tests that reach
    // a change there by relative path are found here and handed over themselves. So are those importing a file
    // deleted (or renamed away: the diff has no renames) inside `sources`: vitest is given only files that exist.
    const outside = [...code.filter((c) => !c.exists || !match(p.sources, c.path)).map((c) => c.path), ...coreDependents.filter((f) => !match(p.sources, f))];
    const viaPath = outside.length && codeFiles ? testsReaching(outside, codeFiles, p.tests, packages).filter((f) => !direct.includes(f) && !viaCore.includes(f)) : [];
    // Its own files are read from disk too (test-durations.json, a fixture, a shell script a test runs): `vitest
    // related` finds no test for those, so a changed one under `sources` runs the tests naming it, and the tests
    // importing a script that names a changed non-code one (test-shards.mjs reads integration-tests.json). Found, not
    // listed: `reads` holds only the files outside `sources`, whose names its tests also write as made-up data. By the
    // file's own name only: a test naming tools/scripts or its test folder as a whole would run on every change.
    const own = p.reads && codeFiles ? all.map((c) => c.path).filter((f) => match(p.sources, f)) : [];
    const ownReaders = own.length
      ? [
        ...filesNaming(own, codeFiles, (f) => isTest(f) && match(p.tests, f), false),
        ...testsReaching(filesNaming(own.filter((f) => !/\.[cm]?[jt]sx?$/.test(f)), codeFiles, (f) => !isTest(f) && match(p.sources, f), false), codeFiles, p.tests, packages),
      ]
      : [];
    // A deleted file counts too: the test that reads it fails. So does a package.json whose "scripts" alone changed.
    const read = Object.entries(p.reads ?? {})
      .filter(([glob]) => all.some((c) => match([glob], c.path)))
      .flatMap(([, names]) => names.map((n) => `tools/scripts/test/${n}.test.ts`))
      .concat(p.reads ? ownReaders : readers.filter((f) => match(p.tests, f)))
      .filter((f, i, all) => all.indexOf(f) === i && !direct.includes(f) && !viaCore.includes(f) && !viaPath.includes(f));
    const strings = p.strings && codeFiles ? usingStrings(changed.map((c) => c.path), codeFiles, p.strings).filter((f) => ![...direct, ...viaCore, ...viaPath, ...read].includes(f)) : [];
    const files = [...direct, ...viaCore, ...viaPath, ...read, ...strings];
    const reach = p.bundle && codeFiles ? bundleReaches(p.bundle.entry, codeFiles, packages) : null;
    const bundled = p.bundle ? code.filter((c) => (reach ? reach.has(stripExt(c.path)) : match(p.bundle.sources, c.path))) : [];
    if (bundled.length && !files.includes(p.bundle.runner)) files.push(p.bundle.runner);
    if (!files.length) return { ...p, mode: "skip", reason: coreChanged.length && match(p.sources, coreChanged[0]) ? "nothing it tests imports the changed core code" : "nothing it imports changed" };
    const tests = files.filter(isTest).length;
    const parts = [];
    if (direct.length) parts.push(`${direct.length} changed file(s)`);
    if (viaCore.length) parts.push(`${viaCore.length} importer(s) of the changed core code`);
    if (viaPath.length) parts.push(`${viaPath.length} test file(s) importing the change by relative path`);
    if (read.length) parts.push(`${read.length} test file(s) reading a changed file from disk`);
    if (strings.length) parts.push(`${strings.length} file(s) using a changed locale file's strings`);
    if (bundled.length) parts.push(`the tests of the built CLI (${bundled.length} changed file(s) it is built from)`);
    return { ...p, mode: "related", files, reason: `vitest related over ${parts.join(" + ")}${tests ? ` (${tests} test file(s) among them)` : ""}` };
  });
  // About how long each run takes: the draft tier cuts a long one of UNIT_HALVED_FROM in halves by it, and places them.
  const unit = seconds && codeFiles ? planned.map((u) => (u.mode === "skip" ? u : { ...u, estimate: unitEstimate(u, codeFiles, seconds, packages) })) : planned;

  // lint
  let lint;
  const lintWhole = matching(LINT.whole);
  if (everythingWhy || lintWhole.length) lint = { mode: "whole", reason: everythingWhy ?? `${why(lintWhole)} changed` };
  else {
    const files = changed.filter((c) => c.exists && LINT.ext.test(c.path) && match(LINT.scope, c.path)).map((c) => c.path);
    lint = files.length ? { mode: "files", files, reason: `eslint over ${files.length} changed file(s)` } : { mode: "skip", reason: "no linted file changed" };
  }

  // typecheck
  const tcWhole = matching(TYPECHECK_WHOLE);
  const typecheck = TYPECHECKS.map((t) => {
    if (everythingWhy || tcWhole.length) return { ...t, mode: "run", reason: everythingWhy ?? `${why(tcWhole)} changed` };
    const hits = code.filter((c) => match(t.sources, c.path));
    return hits.length ? { ...t, mode: "run", reason: `${hits.length} changed file(s) it checks` } : { ...t, mode: "skip", reason: "nothing it checks changed" };
  });

  // Rust
  const rust = RUST.map((r) => {
    const hits = matching(r.sources);
    return hits.length ? { ...r, mode: "run", reason: `${hits.length} changed file(s)` } : { ...r, mode: "skip", reason: "no Rust change" };
  });

  // e2e
  const specs = Object.keys(e2eFiles).filter(isSuiteSpec);
  const tagsOf = new Map(specs.map((s) => [s, specFeatures(e2eFiles[s])]));
  const ids = inventory.features.map((f) => f.id);
  const paths = inventory.paths ?? {};
  const globs = Object.entries(paths).map(([g, pats]) => ({ re: globToRegExp(g), pats }));
  const e2e = { mode: "select", whole: [], specs: new Set(), features: new Set(), because: [], unmapped: [], desktop: [], none: [] };
  const wholeBecause = [];
  if (everythingWhy) wholeBecause.push(everythingWhy);
  for (const c of changed) {
    const p = c.path;
    if (match(DESKTOP, p)) e2e.desktop.push(p);
    if (p.startsWith("e2e/desktop/") || p === "e2e/playwright.desktop.config.ts") continue;
    if (p.startsWith("e2e/matrix/") || p === "e2e/playwright.matrix.config.ts") { e2e.none.push(p); continue; }
    if (match(EVERYTHING, p)) continue;
    if (match(E2E_WHOLE, p)) { wholeBecause.push(`${p} changed (every spec uses it)`); continue; }
    if (isSuiteSpec(p)) {
      if (c.exists) { e2e.specs.add(p); e2e.because.push(`${p}: the spec itself`); } else e2e.none.push(p);
      continue;
    }
    if (p.startsWith("e2e/")) {
      const reach = /\.[cm]?[jt]sx?$/.test(p) ? [...specsImporting(p, e2eFiles)].filter(isSuiteSpec).sort() : [];
      for (const s of reach) e2e.specs.add(s);
      if (reach.length) { e2e.because.push(`${p}: imported by ${reach.join(", ")}`); continue; }
      // A file the specs read from disk (e2e/fixtures/chess) reaches them through the paths map, as source does.
      if (!globs.some((g) => g.re.test(p))) { e2e.none.push(p); continue; }
    }
    const hits = globs.filter((g) => g.re.test(p));
    if (!hits.length) { e2e.unmapped.push(p); continue; }
    const pats = [...new Set(hits.flatMap((g) => g.pats))];
    if (pats.includes("*")) { wholeBecause.push(`${p} is shared by most of the app (paths map says "*")`); continue; }
    if (!pats.length) { e2e.none.push(p); continue; }
    const got = ids.filter((id) => pats.some((pat) => featureMatcher(pat)(id)));
    for (const id of got) e2e.features.add(id);
    e2e.because.push(`${p} → ${pats.join(", ")}`);
  }
  for (const p of e2e.unmapped) wholeBecause.push(`${p} has no entry in e2e/features.json "paths"`);
  if (wholeBecause.length) {
    return { scriptsOnly, unit, lint, typecheck, rust, e2e: { mode: "whole", reasons: wholeBecause, desktop: e2e.desktop, specs: specs.sort() } };
  }
  const tagged = specs.filter((s) => [...tagsOf.get(s)].some((id) => e2e.features.has(id)) && !e2e.specs.has(s)).sort();
  const withTests = [...e2e.features].filter((id) => specs.some((s) => tagsOf.get(s).has(id))).sort();
  const out = {
    mode: e2e.specs.size || tagged.length ? "select" : "skip",
    wholeSpecs: [...e2e.specs].sort(),
    taggedSpecs: tagged,
    features: withTests,
    featuresWithoutE2e: [...e2e.features].filter((id) => !withTests.includes(id)).sort(),
    grep: withTests.length ? featureGrep(withTests) : null,
    reasons: e2e.because,
    none: e2e.none,
    desktop: e2e.desktop,
  };
  if (out.mode === "skip") out.reasons.push(changed.length ? "no changed file reaches an e2e spec" : "nothing changed");
  return { scriptsOnly, unit, lint, typecheck, rust, e2e: out };
}

/** A Playwright --grep for the tests tagged with any of these features (tags are part of what --grep reads). */
export function featureGrep(ids) {
  return `@feature:(?:${ids.map((id) => id.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")).join("|")})(?![\\w.-])`;
}

/**
 * Problems in inventory.paths: a glob with no feature pattern list, or a pattern no feature matches. Given the
 * repository's files (`files`), also a glob none of them matches: the file it named was renamed or deleted, and the one
 * that took its place lost those features (a dialog's `nostr.*` stayed on its deleted name for months). The same for
 * each `{a,b}` alternative of a glob that matches some file: one live alternative must not hide a dead one.
 * @param {{ features: { id: string }[], paths?: Record<string, unknown> }} inventory
 * @param {string[]} [files]
 */
export function checkPaths(inventory, files) {
  const problems = [];
  const ids = inventory.features.map((f) => f.id);
  const matchesAny = (re) => files.some((f) => re.test(f));
  for (const [glob, pats] of Object.entries(inventory.paths ?? {})) {
    let re;
    try { re = globToRegExp(glob); } catch (error) { problems.push(error.message); continue; }
    if (files && !matchesAny(re)) problems.push(`paths["${glob}"]: matches no file of the repository`);
    else if (files) {
      for (const alt of braceAlternatives(glob)) {
        if (!matchesAny(globToRegExp(alt))) problems.push(`paths["${glob}"]: "${alt}" matches no file of the repository`);
      }
    }
    if (!Array.isArray(pats)) { problems.push(`paths["${glob}"]: a list of feature ids, area.* prefixes or "*"`); continue; }
    for (const pat of pats) {
      if (typeof pat !== "string" || !ids.some(featureMatcher(pat))) problems.push(`paths["${glob}"]: "${pat}" matches no feature`);
    }
  }
  return problems;
}
