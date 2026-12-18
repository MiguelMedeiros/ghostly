import { spawnSync } from "node:child_process";
import { type Dirent, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DRAFT_GATE, HOLD, PACKAGES_READ_FROM_SITE, QUEUE, RUST_INPUTS, TESTED_PAGES, WEBSITE_INPUTS, covers, draftBehind, plan, queuedBehind, supersededBy, testedAs } from "../ci-changes.mjs";
import { docLinks } from "../../../apps/website/scripts/doc-links.mjs";
import { FILES as DECK } from "../../../apps/website/scripts/sync-app-deck.mjs";
import { FILES as STORE_CORE } from "../../../apps/website/scripts/sync-store-core.mjs";
import { readChanges, withRevisions } from "../../../apps/website/scripts/wisp-changes.mjs";

const root = resolve(import.meta.dirname, "../../..");

describe("the website gate", () => {
  it("covers every app file the deck check compares", () => {
    for (const file of DECK) expect(covers(WEBSITE_INPUTS, `apps/ui/src/components/${file}`), `apps/ui/src/components/${file}`).toBe(true);
  });

  it("covers every core file the store readers' check compares", () => {
    for (const file of STORE_CORE) expect(covers(WEBSITE_INPUTS, `packages/core/src/${file}`), `packages/core/src/${file}`).toBe(true);
  });

  it("covers every repository file and folder the site's scripts name", () => {
    // The site's own scripts (not capture/, a manual tool) read the repository by root-relative literals:
    // sync-references.mjs's documents, folder and excerpts, check-dashes.mjs's list. Any that names an existing file
    // or folder outside apps/website/ is an input. The deck's folder, apps/ui/src/components, is read file by file (above).
    const dir = join(root, "apps/website/scripts");
    const named = readdirSync(dir)
      .filter((f) => f.endsWith(".mjs"))
      .flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(/["'`]([\w.-]+(?:\/[\w.-]+)*)["'`]/g)].map((m) => m[1]))
      .filter((p) => p.includes("/") || p.endsWith(".md"))
      .filter((p) => !/^\.\.?\//.test(p) && !p.startsWith("apps/website/") && p !== "apps/ui/src/components");
    const kind = (p: string) => {
      try {
        return statSync(join(root, p)).isDirectory() ? "folder" : "file";
      } catch {
        return null;
      }
    };
    const files = named.filter((p) => kind(p) === "file");
    const folders = named.filter((p) => kind(p) === "folder");
    expect(files).toEqual(expect.arrayContaining(["packages/core/src/invite.ts", "packages/core/src/pairedTransports.ts", "docs/PROTOCOL.md", ".github/CONTRIBUTING.md"]));
    expect(folders).toContain("docs/wisps");
    for (const file of files) expect(covers(WEBSITE_INPUTS, file), file).toBe(true);
    for (const folder of folders) expect(covers(WEBSITE_INPUTS, `${folder}/any.md`), `${folder}/`).toBe(true);
  });

  it("covers every repository file and folder the site's code opens from a folder: its tests, browser checks and build", () => {
    // `resolve(__dirname, "../../../docs/…")` in a browser check, `join(root, "package.json")` in a test: a path joined
    // to the file's own folder, or to a folder the file declares from it (`const root = fileURLToPath(new URL("../../../",
    // import.meta.url))`, `const root = join(website, "../..")`). Its leading literals name the file or folder.
    const site = "apps/website";
    const code: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (["node_modules", ".next", "public", "test-results"].includes(entry.name) || path === `${site}/scripts/capture`) continue;
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) code.push(path);
      }
    };
    walk(site);
    const named: { file: string; path: string }[] = [];
    const here = "dirname(fileURLToPath(import.meta.url))";
    for (const file of code) {
      const source = readFileSync(join(root, file), "utf8");
      const folders = new Map([["__dirname", posix.dirname(file)], ["import.meta.dirname", posix.dirname(file)], [here, posix.dirname(file)]]);
      /** The repository path an expression names, when it is a declared folder or one joined from it by literals. */
      const at = (expr: string): string | undefined => {
        const url = /^fileURLToPath\(new URL\("([^"]*)", import\.meta\.url\)\)$/.exec(expr);
        if (url) return posix.join(posix.dirname(file), url[1]);
        const joined = /^(?:join|resolve)\((.+?)((?:,\s*["'`][^"'`$]*["'`])+)\)$/.exec(expr);
        const from = joined ? folders.get(joined[1].trim()) : folders.get(expr);
        return joined && from !== undefined ? posix.join(from, ...[...joined[2].matchAll(/["'`]([^"'`]*)["'`]/g)].map((m) => m[1])) : from;
      };
      for (const m of source.matchAll(/^(?:export )?const (\w+) = (.+);$/gm)) {
        const path = at(m[2]);
        if (path !== undefined) folders.set(m[1], path);
      }
      for (const m of source.matchAll(/\b(?:join|resolve)\(\s*([\w.]+|dirname\(fileURLToPath\(import\.meta\.url\)\))((?:\s*,\s*["'`][^"'`$]*["'`])+)/g)) {
        const from = folders.get(m[1]);
        if (from !== undefined) named.push({ file, path: posix.join(from, ...[...m[2].matchAll(/["'`]([^"'`]*)["'`]/g)].map((l) => l[1])).replace(/\/$/, "") });
      }
    }
    // Not the site itself, nor the root or apps/ it starts from. The deck's and the store readers' folders are read file
    // by file (above).
    const byFile = ["apps/ui/src/components", "packages/core/src"];
    const outside = named.filter(({ path }) => path !== "." && !path.startsWith("../") && !`${site}/`.startsWith(`${path}/`) && !path.startsWith(`${site}/`) && !byFile.includes(path));
    expect(outside).toEqual(
      expect.arrayContaining([
        { file: `${site}/e2e/launch-checklist.spec.ts`, path: "docs/assets/social-preview.png" },
        { file: `${site}/e2e/agents-page.spec.ts`, path: "docs/AI-AGENTS.md" },
        { file: `${site}/e2e/single-source.spec.ts`, path: "docs/wisps" },
        { file: `${site}/scripts/shots-version.test.mjs`, path: "package.json" },
      ]),
    );
    const uncovered = outside.filter(({ path }) => {
      const kind = (() => { try { return statSync(join(root, path)).isDirectory() ? "folder" : "file"; } catch { return null; } })();
      return !covers(WEBSITE_INPUTS, kind === "file" ? path : `${path}/any`);
    });
    expect(uncovered).toEqual([]);
  });

  it("covers every file a published document links to", () => {
    // sync-references.mjs stops the Website job at a published document's relative .md link to a file that is gone,
    // so renaming or deleting one breaks the site. Published: the WISPs but the GitHub-only and generated ones, each
    // with its change files' revision log, as sync-references.mjs builds it (their links read from the WISP's folder),
    // and the documents it adds by name.
    const wisps = join(root, "docs/wisps");
    const numbering: { oldFile: string; file: string }[] = JSON.parse(readFileSync(join(wisps, "numbering.json"), "utf8"));
    const stems = new Set(numbering.map((e) => e.file.replace(/\.md$/, "")));
    const moved = new Set(numbering.filter((e) => e.oldFile !== e.file).map((e) => e.oldFile));
    const published = readdirSync(wisps)
      .filter((name) => name.endsWith(".md") && !["README.md", "IMPLEMENTATION.md", "NUMBERING.md"].includes(name) && !moved.has(name) && !/^(HANDOFF|QA)-CLAUDE/.test(name))
      .map((name) => `docs/wisps/${name}`);
    published.push("docs/PROTOCOL.md", "docs/SDK.md", "docs/USDT-INTEGRATION.md", "docs/DHT-DELIVERY.md");
    const linked = new Map<string, string>();
    for (const path of published) {
      const stem = posix.basename(path, ".md");
      const text = readFileSync(join(root, path), "utf8");
      const changes = path.startsWith("docs/wisps/") && stems.has(stem) ? readChanges(wisps, stem) : [];
      const body = changes.length ? withRevisions(text, stem, changes) : text;
      for (const url of docLinks(body)) linked.set(posix.join(posix.dirname(path), url.split("#")[0]), path);
    }
    expect([...linked.keys()]).toEqual(expect.arrayContaining(["docs/PROTOCOL.md", "docs/BROWSER.md", "packages/browser/src/proofs/PROOFS.md"]));
    const uncovered = [...linked].filter(([path]) => !covers(WEBSITE_INPUTS, path)).map(([path, from]) => `${path} (linked from ${from})`);
    expect(uncovered).toEqual([]);
  });
});

describe("the packages gate", () => {
  it("covers every site file and document the packages' tests and sources name", () => {
    // What `npm run test:packages` runs: packages/* and apps/extension/, their sources, tests and configs. A path into
    // apps/website/ or docs/ is written relative ("../../../apps/website/lib/invite") or from the root ("apps/website/...").
    const code: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".turbo"].includes(entry.name) || entry.name.startsWith("dist")) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) code.push(path);
      }
    };
    for (const dir of readdirSync(join(root, "packages"))) walk(join(root, "packages", dir));
    walk(join(root, "apps", "extension"));
    const named = code.flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/(?:\.\.\/)+((?:apps\/website|docs)\/[^"'`\s)]*)|["'`]((?:apps\/website|docs)\/[^"'`\s)]*)/g)].map((m) => ({ file, path: m[1] ?? m[2] })),
    );
    expect(named.map((n) => n.path)).toEqual(expect.arrayContaining(["apps/website/lib/invite", "apps/website/public/oauth/client-metadata.json"]));
    for (const { file, path } of named) {
      // An import names a module without its extension.
      const real = [path, ...[".ts", ".tsx", ".mjs", ".js"].map((ext) => path + ext)].find((p) => { try { statSync(join(root, p)); return true; } catch { return false; } });
      const covered = real !== undefined && (statSync(join(root, real)).isDirectory() ? covers(PACKAGES_READ_FROM_SITE, `${real}/any`) : covers(PACKAGES_READ_FROM_SITE, real));
      expect(covered, `${file.slice(root.length + 1)} names ${path}`).toBe(true);
    }
  });
});

describe("the Rust gate", () => {
  it("covers every repository file and folder the crates' code names by include_str!, include_bytes! or CARGO_MANIFEST_DIR", () => {
    // include_str!/include_bytes! name a path from the file's own folder; env!("CARGO_MANIFEST_DIR") one from the
    // crate's, joined (`.join("…")`), concatenated (`concat!(env!(…), "/…")`) or formatted (`format!("{}/…", env!(…))`).
    const named: { file: string; path: string }[] = [];
    for (const crate of ["apps/desktop", "native/transports"]) {
      const walk = (dir: string) => {
        for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
          if (["target", "node_modules", "native-runtime", "gen"].includes(entry.name)) continue;
          const path = `${dir}/${entry.name}`;
          if (entry.isDirectory()) walk(path);
          else if (entry.name.endsWith(".rs")) {
            const source = readFileSync(join(root, path), "utf8");
            for (const m of source.matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"/g)) named.push({ file: path, path: posix.join(posix.dirname(path), m[1]) });
            for (const m of source.matchAll(/env!\("CARGO_MANIFEST_DIR"\)(?:\s*\)\s*\.join\(\s*"([^"]*)"|\s*,\s*"([^"]*)")?/g)) named.push({ file: path, path: posix.join(crate, m[1] ?? m[2] ?? "") });
            for (const m of source.matchAll(/"\{\}([^"]*)",\s*env!\("CARGO_MANIFEST_DIR"\)/g)) named.push({ file: path, path: posix.join(crate, m[1].replace(/\{.*$/, "")) });
          }
        }
      };
      walk(crate);
    }
    expect(named.map((n) => n.path)).toEqual(
      expect.arrayContaining(["apps/web/public/app-frame.html", "packages/core/src/miniApp.ts", "native/translation/package.json", "native/translation/dist", "native/transports/hyperdht", "Cargo.lock", "packages/core/test/vectors/turn-record.json"]),
    );
    for (const { file, path } of named) {
      const isFile = (() => { try { return statSync(join(root, path)).isFile(); } catch { return false; } })();
      expect(covers(RUST_INPUTS, isFile ? path : `${path}/any`), `${file} names ${path}`).toBe(true);
    }
  });

  it("a ready pull request runs Tauri Backend only when it changes something the job reads", () => {
    const ready = { draft: false };
    for (const file of ["apps/ui/src/App.tsx", "packages/core/src/invite.ts", "docs/TESTING.md", "native/README.md", "tools/scripts/merge-train.mjs"]) expect(plan([file], ready).rust, file).toBe(false);
    for (const file of ["apps/desktop/src/clipboard.rs", "native/transports/src/lib.rs", "Cargo.lock", "Cargo.toml", "apps/web/public/app-frame.html", "packages/core/src/miniApp.ts", "native/translation/protocol.mjs", "packages/core/test/vectors/turn-record.json", ".github/workflows/ci.yml", "tools/scripts/ci-changes.mjs"]) {
      expect(plan(["apps/ui/src/App.tsx", file], ready).rust, file).toBe(true);
    }
    expect(plan(["apps/ui/src/App.tsx"], ready).why).toContain("Nothing the Rust job reads changed: Tauri Backend skipped");
  });

  it("a draft runs it for what the crates read, but not for a change to the workflow alone", () => {
    expect(plan(["packages/core/src/miniApp.ts"], { draft: true }).rust).toBe(true);
    expect(plan([".github/workflows/ci.yml", "tools/scripts/ci-changes.mjs"], { draft: true }).rust).toBe(false);
  });
});

describe("the local actions and workflows the gated jobs use", () => {
  // A job also reads every local action and reusable workflow it names by `uses: ./…`, and the ones those name in turn:
  // a change to one must turn on every gate the job's `if:` names, or it merges untested there (the Website jobs
  // install with .github/actions/node-npm).
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const localUses = (text: string) => [...text.matchAll(/^[ \t]*(?:- )?uses:[ \t]*["']?\.\/([^\s"'#]+?)\/?["']?[ \t]*(?:#.*)?$/gm)].map((m) => m[1]);
  const filesIn = (dir: string): string[] =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e: Dirent) => (e.isDirectory() ? filesIn(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
  /** What a `uses: ./<path>` reads: a workflow's file, or an action's whole folder, and what those use in turn. */
  const reads = (path: string, seen = new Set<string>()): string[] => {
    if (seen.has(path)) return [];
    seen.add(path);
    const own = /\.ya?ml$/.test(path) ? [path] : filesIn(path);
    const definition = own.find((f) => f === path || /\/action\.ya?ml$/.test(f));
    if (!definition) throw new Error(`./${path} is neither a workflow nor a folder with an action.yml`);
    return [...own, ...localUses(readFileSync(join(root, definition), "utf8")).flatMap((p) => reads(p, seen))];
  };
  const jobs = [...ci.slice(ci.search(/^jobs:\n/m)).matchAll(/^ {2}([\w-]+):\n([\s\S]*?)(?=^ {2}[\w-]+:\n|^\S|(?![\s\S]))/gm)].map((m) => {
    const condition = m[2].match(/^ {4}if:(.*)$/m)?.[1] ?? "";
    const gates = [...condition.matchAll(/needs\.changes\.outputs\.(\w+)/g)].map((g) => g[1]);
    return { id: m[1], gates, uses: localUses(m[2]).map((use) => ({ use, files: reads(use) })) };
  });
  // A job on `affected` runs only in a draft; every other gate is read as a ready pull request's.
  const tier = (gate: string) => ({ draft: gate === "affected" });

  it("reads each job's gates and the local actions and workflows it uses, in steps and as the job", () => {
    const pairs = jobs.flatMap((j) => j.gates.flatMap((gate) => j.uses.map((u) => `${j.id} ${gate} ./${u.use}`)));
    expect(pairs).toEqual(
      expect.arrayContaining([
        "website website ./.github/actions/node-npm",
        "website-e2e website_e2e ./.github/actions/node-npm",
        "packages-tests packages ./.github/actions/node-npm",
        "desktop-macos app ./.github/workflows/desktop-macos.yml",
      ]),
    );
    // The reusable workflow's own setup action counts too.
    expect(jobs.find((j) => j.id === "desktop-macos")?.uses[0].files).toEqual([".github/workflows/desktop-macos.yml", ".github/actions/node-npm/action.yml"]);
    const planned = Object.keys(plan([], { draft: false }));
    for (const j of jobs) for (const gate of j.gates) expect(planned, `${j.id}'s gate ${gate}`).toContain(gate);
  });

  it("every gate a job runs on covers every file of the local actions and workflows it uses", () => {
    const gaps = jobs.flatMap((j) =>
      j.gates.flatMap((gate) => j.uses.flatMap(({ use, files }) => files.filter((file) => !(plan([file], tier(gate)) as Record<string, unknown>)[gate]).map((file) => `${j.id} (${gate}) uses ./${use}: ${file}`))),
    );
    expect(gaps).toEqual([]);
  });

  it("a change to the Node setup action alone runs the Website jobs", () => {
    expect(plan([".github/actions/node-npm/action.yml"], { draft: false })).toMatchObject({ website: true, website_e2e: true, app: true, packages: true, full: true });
    expect(plan([".github/actions/node-npm/action.yml"], { draft: true })).toMatchObject({ website: true, website_e2e: false });
  });
});

describe("plan", () => {
  const ready = { draft: false };
  const draft = { draft: true };

  it("an app change skips the website and Tauri Backend, and runs the Desktop jobs", () => {
    expect(plan(["apps/ui/src/components/ChatRow.tsx", "packages/browser/src/engine.ts"], ready)).toMatchObject({ rust: false, website: false, app: true });
  });

  it("a site change runs the website and skips the Desktop jobs", () => {
    expect(plan(["apps/website/app/page.tsx", "apps/website/e2e/bubbles.spec.ts"], ready)).toMatchObject({ website: true, app: false });
    expect(plan(["docs/wisps/101-webrtc.md"], ready)).toMatchObject({ website: true, app: false });
  });

  it("a file outside the site that its checks read runs them: the social preview, the root version", () => {
    // launch-checklist.spec.ts checks the preview's size; shots-version.test.mjs the root package.json's version.
    expect(plan(["docs/assets/social-preview.png"], ready)).toMatchObject({ website: true, website_e2e: true });
    expect(plan(["package.json"], ready)).toMatchObject({ website: true, website_e2e: true, app: true, packages: true });
  });

  it("a document the site does not publish runs neither", () => {
    expect(plan(["docs/TESTING.md"], ready)).toMatchObject({ website: false, app: false });
  });

  it("an app file the site copies or quotes runs both", () => {
    expect(plan(["apps/ui/src/components/deck/Deck.tsx"], ready)).toMatchObject({ website: true, app: true });
    expect(plan(["packages/core/src/invite.ts"], ready)).toMatchObject({ website: true, app: true });
  });

  it("a ready pull request runs the full tier, whatever it changes", () => {
    expect(plan(["apps/ui/src/App.tsx"], ready)).toMatchObject({ rust: false, full: true, affected: false, packages: true, app: true });
    expect(plan([".github/workflows/ci.yml"], ready)).toMatchObject({ rust: true, website: true, website_e2e: true, app: true, packages: true, full: true, affected: false });
  });

  it("a draft runs the fast tier only, even when it changes the workflow", () => {
    const fast = { full: false, affected: true, packages: false, app: false, website_e2e: false };
    expect(plan(["packages/core/src/invite.ts"], draft)).toMatchObject({ ...fast, rust: false, website: true });
    expect(plan([".github/workflows/ci.yml"], draft)).toMatchObject({ ...fast, rust: false, website: true });
    expect(plan(["apps/ui/src/App.tsx"], draft)).toMatchObject({ ...fast, rust: false, website: false });
  });

  it("a draft's notice names the jobs its fast tier runs: Website and Tauri Backend when their gates are on", () => {
    const notice = (files: string[] | null) => plan(files, draft).why.find((w) => w.startsWith("Draft:"));
    expect(notice(["apps/ui/src/App.tsx"])).toBe("Draft: the fast tier only (lint and types, the affected unit tests). Leaving draft runs everything");
    expect(notice(["apps/website/app/page.tsx"])).toBe("Draft: the fast tier only (lint and types, the affected unit tests, Website). Leaving draft runs everything");
    expect(notice(["apps/desktop/src/lib.rs"])).toBe("Draft: the fast tier only (lint and types, the affected unit tests, Tauri Backend). Leaving draft runs everything");
    expect(notice(["apps/website/app/page.tsx", "apps/desktop/src/lib.rs"])).toBe(
      "Draft: the fast tier only (lint and types, the affected unit tests, Website, Tauri Backend). Leaving draft runs everything",
    );
    expect(notice(null)).toBe("Draft: the fast tier only (lint and types, the affected unit tests, Website). Leaving draft runs everything");
  });

  it("draft or ready, the Rust jobs run only when Rust changed", () => {
    expect(plan(["apps/ui/src/App.tsx"], draft).rust).toBe(false);
    expect(plan(["apps/ui/src/App.tsx"], ready).rust).toBe(false);
    expect(plan(["apps/desktop/src/lib.rs"], ready).rust).toBe(true);
    expect(plan(["apps/desktop/src/lib.rs"], draft).rust).toBe(true);
    expect(plan(["Cargo.lock"], draft).rust).toBe(true);
  });

  it("a Rust toolchain bump alone runs the Rust jobs, so the new clippy and rustfmt are met before it merges", () => {
    expect(plan(["rust-toolchain.toml"], ready).rust).toBe(true);
    expect(plan(["rust-toolchain.toml"], draft).rust).toBe(true);
  });

  it("no file list (a push, too many files) turns every path gate on, and the tier still applies", () => {
    expect(plan(null, ready)).toMatchObject({ rust: true, website: true, website_e2e: true, app: true, packages: true, full: true, affected: false });
    expect(plan(null, draft)).toMatchObject({ rust: false, website: true, website_e2e: false, app: false, packages: false, full: false, affected: true });
  });

  it("only docs/ and the site's own files skip the packages' tests", () => {
    expect(plan(["docs/TESTING.md", "docs/wisps/101-webrtc.md"], ready).packages).toBe(false);
    expect(plan(["apps/website/app/page.tsx"], ready).packages).toBe(false);
    expect(plan(["apps/website/lib/invite.ts"], ready).packages).toBe(true);
    expect(plan(["apps/website/public/oauth/client-metadata.json"], ready).packages).toBe(true);
    expect(plan(["docs/TESTING.md", "e2e/support/avatar-fixtures/avatar-extended.webp"], ready).packages).toBe(true);
    expect(plan(["README.md"], ready).packages).toBe(true);
  });

  it("the Desktop workflow is not the site", () => {
    expect(plan([".github/workflows/desktop-macos.yml"], ready)).toMatchObject({ website: false, app: true });
  });
});

describe("the Desktop jobs on macOS", () => {
  const ready = { draft: false };
  const app = (files: string[]) => plan(files, ready).app;

  it("skip a change to unit tests, the other e2e suites, the extension or another workflow alone", () => {
    expect(app(["packages/cli/test/callManager.test.ts"])).toBe(false);
    expect(app(["apps/ui/src/components/ChatRow.test.tsx", "packages/core/test/invite.test.ts", "tools/scripts/test/ci-changes.test.ts"])).toBe(false);
    expect(app(["apps/website/scripts/llms.test.mjs"])).toBe(false);
    expect(app([".github/workflows/security.yml"])).toBe(false);
    expect(app(["e2e/web/contact-identities-phone-safe-area.spec.ts"])).toBe(false);
    expect(app(["e2e/extension/popup.spec.ts", "e2e/desktop/native-upgrade.spec.ts"])).toBe(false);
    expect(app(["apps/extension/src/background.ts"])).toBe(false);
    expect(app(["packages/browser/test/escrow.regtest.test.ts", "docs/changelog/unreleased/x.md"])).toBe(false);
    expect(plan([".github/workflows/security.yml"], ready).why).toContain(
      "Only unit tests, the other e2e suites, the extension or other workflows changed (and docs/, apps/website/): the Desktop jobs on macOS skipped",
    );
  });

  it("leave the other gates as they were", () => {
    expect(plan(["packages/cli/test/callManager.test.ts"], ready)).toMatchObject({ full: true, packages: true, app: false });
    expect(plan(["apps/extension/src/background.ts"], ready)).toMatchObject({ full: true, packages: true, app: false });
  });

  it("run for what the build, the specs, their bots and the voice check read", () => {
    for (const file of [
      "apps/ui/src/x.ts",
      "packages/core/src/x.ts",
      "packages/browser/src/x.ts",
      // The specs' bots run the headless CLI, built from source (e2e/support/headlessBuild.ts), with its test support.
      "packages/cli/src/calls/manager.ts",
      "packages/cli/test/support/network.ts",
      "e2e/desktop-macos/x.spec.ts",
      "e2e/support/x.ts",
      "e2e/matrix/people.ts",
      "e2e/playwright.desktop-macos.config.ts",
      "tools/scripts/voice-media/x.mjs",
      "apps/extension/test/atlas.mjs",
      "apps/extension/package.json",
      ".github/workflows/ci.yml",
      ".github/workflows/desktop-macos.yml",
      ".github/actions/node-npm/action.yml",
      "package-lock.json",
      "apps/desktop/src/lib.rs",
      "apps/desktop/tauri.e2e.conf.json",
      "native/transports/src/lib.rs",
    ])
      expect(app([file]), file).toBe(true);
  });

  it("run when any file they read changed beside the ones they cannot", () => {
    expect(app(["packages/cli/test/callManager.test.ts", "packages/cli/src/calls/manager.ts"])).toBe(true);
    expect(app([".github/workflows/security.yml", "apps/ui/src/App.tsx"])).toBe(true);
    expect(app(["e2e/web/x.spec.ts", "e2e/support/fixtures.ts"])).toBe(true);
  });

  it("run for every file the macOS specs, their setup and the voice check import, and every repository path they name", () => {
    // What e2e/desktop-macos/ and tools/scripts/voice-media/ read: their relative imports, followed, and the
    // root-relative paths they name (packages/cli/dist, apps/desktop/tauri.conf.json, ...).
    const seeds = [
      ...readdirSync(join(root, "e2e/desktop-macos")).map((f) => `e2e/desktop-macos/${f}`),
      ...readdirSync(join(root, "tools/scripts/voice-media")).map((f) => `tools/scripts/voice-media/${f}`),
      "e2e/playwright.desktop-macos.config.ts",
    ];
    const config = readFileSync(join(root, "e2e/playwright.desktop-macos.config.ts"), "utf8");
    seeds.push(posix.join("e2e", config.match(/globalSetup:\s*"([^"]+)"/)?.[1] ?? "missing"));
    const isFile = (p: string) => {
      try {
        return statSync(join(root, p)).isFile();
      } catch {
        return false;
      }
    };
    const seen = new Set<string>();
    const named = new Set<string>();
    const queue = [...seeds];
    while (queue.length) {
      const file = queue.pop() as string;
      if (seen.has(file) || !isFile(file)) continue;
      seen.add(file);
      if (!/\.(ts|tsx|mjs|js)$/.test(file)) continue;
      const text = readFileSync(join(root, file), "utf8");
      for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|require\(\s*)["'`](\.[^"'`]+)["'`]/g)) {
        const base = posix.join(posix.dirname(file), m[1]);
        const hit = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts"].map((e) => base + e).find(isFile);
        if (hit) queue.push(hit);
      }
      for (const m of text.matchAll(/["'`]((?:apps|packages|e2e|tools|native)\/[\w./-]*[\w-])\/?["'`]/g)) named.add(m[1]);
    }
    expect(seen.size).toBeGreaterThan(30);
    expect([...seen]).toEqual(expect.arrayContaining(["apps/extension/test/atlas.mjs", "packages/cli/test/support/network.ts", "e2e/support/headless.ts"]));
    expect([...named]).toEqual(expect.arrayContaining(["packages/cli/dist/ghostly.mjs", "apps/desktop/tauri.conf.json"]));
    const missed = [...seen, ...[...named].map((p) => (isFile(p) ? p : `${p}/x.ts`))].filter((f) => !app([f]));
    expect(missed).toEqual([]);
  });

  it("no source the packages or the macOS specs read imports a unit test file", () => {
    const files = (dir: string): string[] =>
      readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e: Dirent) =>
        e.name === "node_modules" || e.name === "dist" ? [] : e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
      );
    const dirs = ["e2e/desktop-macos", "e2e/support", "e2e/matrix", "tools/scripts/voice-media", ...readdirSync(join(root, "packages")).map((p) => `packages/${p}/src`)];
    const sources = dirs
      .filter((d) => statSync(join(root, d), { throwIfNoEntry: false })?.isDirectory())
      .flatMap(files)
      .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !/\.test\.(ts|tsx|mjs)$/.test(f));
    expect(sources.length).toBeGreaterThan(500);
    const importsTest = sources.filter((f) => /(?:from\s+|import\s*\(\s*|require\(\s*)["'`][^"'`]*\.test(?:\.(?:ts|tsx|mjs|js))?["'`]/.test(readFileSync(join(root, f), "utf8")));
    expect(importsTest).toEqual([]);
  });
});

describe("a push to dev whose tree a pull request already tested", () => {
  it("runs only Tauri Backend, which saves the Cargo cache, and CI Success accepts that plan", () => {
    expect(plan(null, { draft: false, tested: true })).toMatchObject({ lint: false, rust: true, website: false, website_e2e: false, app: false, packages: false, full: false, affected: false, tested: true });
    expect(plan(null, { draft: false }).tested).toBe(false);
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain('if [[ "$DRAFT" != "true" && "$TESTED" != "true" && ( "$FULL" != "true"');
    expect(ci).toContain('if [[ "$TESTED" == "true" && "$PUSH_TO_DEV" != "true" ]]; then');
  });

  // agents#1830: lint and types ran again on a tree they had passed (2 to 3.5 min), and Tauri Backend built and tested
  // it (3 to 4 min) to save a Cargo cache that was already there on 29 of 33 pushes.
  it("skips lint and types but for their daily cache, and Tauri Backend stops at the cache lookup when dev's Cargo cache for its key is saved", () => {
    expect(plan(null, { draft: false }).lint).toBe(true);
    expect(plan(null, { draft: true }).lint).toBe(true);
    expect(plan(["docs/A.md"], { draft: false }).lint).toBe(true);
    expect(plan(null, { draft: false, superseded: true }).lint).toBe(false);
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const job = (id: string) => ci.match(new RegExp(`^  ${id}:\n[\\s\\S]*?(?=^  [\\w-]+:\n|(?![\\s\\S]))`, "m"))?.[0] ?? "";
    expect(job("changes")).toContain("lint: ${{ steps.plan.outputs.lint }}");
    expect(job("frontend-checks")).toMatch(/^ {4}needs: changes\n {4}if: needs\.changes\.outputs\.lint == 'true' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/dev'\)$/m);
    expect(job("ci-success")).toContain("LINT: ${{ needs.changes.outputs.lint }}");
    expect(job("ci-success")).toContain('check "Frontend lint and types" "$FRONTEND_CHECKS" "$LINT"');

    // A tested push runs Frontend lint and types only to fill dev's lint and types cache, once a day: it stops at the
    // lookup when that day's is saved, and runs none of the job's other checks.
    const lintSteps = job("frontend-checks").split(/^(?= {6}- name: )/m).slice(1);
    const lintStep = (name: string) => lintSteps.findIndex((s) => s.startsWith(`      - name: ${name}\n`));
    const lintLookup = lintSteps[lintStep("Is the lint and types cache saved already")] ?? "";
    expect(lintLookup).toContain("if: needs.changes.outputs.tested == 'true'");
    expect(lintLookup).toContain("lookup-only: true");
    expect(lintLookup).toContain("key: ${{ steps.lint-key.outputs.key }}");
    expect(lintLookup).not.toContain("restore-keys");
    const restore = lintStep("Restore the lint and types cache");
    const check = lintStep("ESLint and TypeScript check");
    expect(restore).toBeGreaterThan(lintStep("Is the lint and types cache saved already"));
    expect(check).toBeGreaterThan(restore);
    for (const step of lintSteps.slice(restore, check + 1)) expect(step).toMatch(/^ {8}if: steps\.lint-saved\.outputs\.cache-hit != 'true'$/m);
    expect(lintSteps[check]).toContain('--cache --cache-strategy content --cache-location "$RUNNER_TEMP/lint-types/eslint"');
    expect(lintSteps[check]).toContain('--build-info "$RUNNER_TEMP/lint-types/tsc"');
    const save = lintSteps[lintStep("Save the lint and types cache")] ?? "";
    expect(save).toContain("steps.lint-types.outcome == 'success'");
    expect(save).toContain("github.event_name == 'push' && github.ref == 'refs/heads/dev'");
    expect(save).toContain("key: ${{ steps.lint-key.outputs.key }}");
    for (const step of lintSteps.slice(lintStep("Save the lint and types cache") + 1)) expect(step).toMatch(/^ {8}if: needs\.changes\.outputs\.lint == 'true'$/m);
    // ESLint's cache does not see the code of our own rules: a change to them is a new key.
    expect(lintSteps[lintStep("Lint and types cache key")]).toMatch(/hashFiles\('package-lock\.json', 'eslint\.config\.mjs', 'tools\/eslint\/\*\*'/);

    const steps = job("tauri").split(/^(?= {6}- name: )/m).slice(1);
    const named = (name: string) => steps.findIndex((s) => s.startsWith(`      - name: ${name}\n`));
    const lookup = steps[named("Is the Cargo cache saved already")] ?? "";
    // Only on a tested push, the exact key Restore Cargo and Save Cargo use, and no download.
    expect(lookup).toContain("if: needs.changes.outputs.tested == 'true'");
    expect(lookup).toContain("lookup-only: true");
    expect(lookup).toContain("key: ${{ steps.cargo-key.outputs.key }}");
    expect(lookup).not.toContain("restore-keys");
    expect(steps[named("Restore Cargo")]).toContain("key: ${{ steps.cargo-key.outputs.key }}");
    expect(steps[named("Save Cargo")]).toContain("key: ${{ steps.cargo-cache.outputs.cache-primary-key }}");
    // Every step from Restore Cargo to the last test is off on a hit; pruning and saving already need the tests to pass.
    const from = named("Restore Cargo");
    const to = named("Test (native/transports)");
    expect(from).toBeGreaterThan(named("Is the Cargo cache saved already"));
    expect(to).toBeGreaterThan(from);
    for (const step of steps.slice(from, to + 1)) expect(step).toMatch(/^ {8}if: steps\.cargo-saved\.outputs\.cache-hit != 'true'( &&.*)?$/m);
    expect(steps[named("Keep only what this build used in the saved Cargo cache")]).toContain("steps.test.outcome == 'success'");
  });

  // dev's new commit, its tree, and the batch's head that holds that tree (tested at 20:54, landed at 21:01).
  const sha = "c".repeat(40);
  const tree = "t".repeat(40);
  const head = "h".repeat(40);
  const repo = "o/r";
  const run = (over: object = {}) => ({
    id: 7,
    html_url: "https://github.com/o/r/actions/runs/7",
    path: ".github/workflows/ci.yml",
    head_sha: head,
    head_branch: "batch/dev-20261012205400",
    head_repository: { full_name: repo },
    head_commit: { tree_id: tree },
    created_at: "2026-10-12T20:54:22Z",
    ...over,
  });
  const landed = (date: string) => ({ commit: { committer: { date } } });
  // The batch, closed by the time dev's last push runs.
  const into = (ref: string, state = "closed", number = 41) => ({ number, state, base: { ref, repo: { full_name: repo } } });
  const fake = ({ runs = [[run()]], pulls = [into("dev")], events = {}, jobs = [{ name: "CI Success", conclusion: "success" }], compare = { ahead_by: 2, commits: [landed("2026-10-12T21:00:50Z"), landed("2026-10-12T21:01:05Z")] } }: { runs?: object[][]; pulls?: object[]; events?: Record<number, object[]>; jobs?: object[]; compare?: object } = {}) => {
    const asked: string[] = [];
    const api = async (path: string) => {
      asked.push(path);
      const page = /[?&]page=(\d+)/.exec(path);
      if (page) return { workflow_runs: runs[Number(page[1]) - 1] ?? [] };
      if (path.startsWith("pulls?")) return pulls;
      const issue = /^issues\/(\d+)\/events\?per_page=100$/.exec(path);
      if (issue) return events[Number(issue[1])] ?? [{ event: "closed" }];
      if (path.startsWith("actions/runs/")) return { jobs };
      if (path.startsWith("compare/")) return compare;
      throw new Error(path);
    };
    return { api, asked };
  };

  it("finds the green run whose head holds the same tree", async () => {
    const { api, asked } = fake();
    expect(await testedAs({ sha, tree, repo, api })).toBe("https://github.com/o/r/actions/runs/7");
    expect(asked).toContain(`compare/${head}...${sha}`);
    expect(asked[0]).toContain("event=pull_request&status=success");
    expect(asked).toContain(`pulls?state=all&per_page=100&head=${encodeURIComponent("o:batch/dev-20261012205400")}`);
  });

  it("does not take a run into an epic: it ran the epic's ci.yml, which may be a stub", async () => {
    const { api, asked } = fake({ pulls: [into("epic/x", "open")] });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
    expect(asked.some((p) => p.startsWith("actions/runs/"))).toBe(false);
  });

  it("does not take a run whose branch also has a pull request into another base, even a closed one", async () => {
    const { api } = fake({ pulls: [into("dev"), into("epic/x")] });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
  });

  it("does not take a run of a pull request moved to dev: its run may have run the old base's ci.yml", async () => {
    const moved = [{ event: "base_ref_changed" }, { event: "closed" }];
    const { api, asked } = fake({ pulls: [into("dev", "open", 77)], events: { 77: moved } });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
    expect(asked).toContain("issues/77/events?per_page=100");
    expect(asked.some((p) => p.startsWith("actions/runs/"))).toBe(false);
    // Any one of the branch's pull requests, and a page too full to read whole, count the same.
    expect(await testedAs({ sha, tree, repo, api: fake({ pulls: [into("dev"), into("dev", "closed", 77)], events: { 77: moved } }).api })).toBe(null);
    const full = Array.from({ length: 100 }, () => ({ event: "labeled" }));
    expect(await testedAs({ sha, tree, repo, api: fake({ events: { 41: full } }).api })).toBe(null);
  });

  it("does not take a run of a pull request GitHub moved to dev when its old base was deleted", async () => {
    for (const event of ["automatic_base_change_succeeded", "automatic_base_change_failed"]) {
      const moved = [{ event: "head_ref_deleted" }, { event }, { event: "head_ref_restored" }];
      const { api, asked } = fake({ pulls: [into("dev", "open", 77)], events: { 77: moved } });
      expect(await testedAs({ sha, tree, repo, api })).toBe(null);
      expect(asked.some((p) => p.startsWith("actions/runs/"))).toBe(false);
    }
  });

  it("does not take a run whose branch has no pull request it can name", async () => {
    const { api } = fake({ pulls: [] });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
  });

  it("does not take a fork's run, whatever its branch is named", async () => {
    const { api, asked } = fake({ runs: [[run({ head_repository: { full_name: "someone/r" } })]] });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
    expect(asked).toHaveLength(1);
  });

  it("does not take a run of another workflow file", async () => {
    const { api } = fake({ runs: [[run({ path: ".github/workflows/other.yml" })]] });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
  });

  it("does not take a run of another tree", async () => {
    const { api } = fake({ runs: [[run({ head_commit: { tree_id: "x".repeat(40) } })]] });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
  });

  it("does not take a draft's green run: only CI Success counts", async () => {
    const { api } = fake({ jobs: [{ name: "CI Success (draft)", conclusion: "success" }] });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
  });

  it("does not take a run that started when dev already held a commit its head lacks (it tested their merge)", async () => {
    const { api } = fake({ compare: { ahead_by: 2, commits: [landed("2026-10-12T20:50:00Z"), landed("2026-10-12T21:01:05Z")] } });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
  });

  it("does not take a run when the commits its head lacks are too many to list", async () => {
    const { api } = fake({ compare: { ahead_by: 300, commits: [landed("2026-10-12T21:01:05Z")] } });
    expect(await testedAs({ sha, tree, repo, api })).toBe(null);
  });

  it("takes the next match when the newest one does not count", async () => {
    const other = run({ id: 8, html_url: "https://github.com/o/r/actions/runs/8", head_sha: "g".repeat(40) });
    const calls: string[] = [];
    const api = async (path: string) => {
      calls.push(path);
      if (path.startsWith("actions/workflows/")) return { workflow_runs: [run(), other] };
      if (path.startsWith("pulls?")) return [into("dev")];
      if (path.startsWith("issues/")) return [];
      if (path === "actions/runs/7/jobs?per_page=100") return { jobs: [{ name: "CI Success", conclusion: "failure" }] };
      if (path.startsWith("actions/runs/")) return { jobs: [{ name: "CI Success", conclusion: "success" }] };
      return { ahead_by: 1, commits: [landed("2026-10-12T21:01:05Z")] };
    };
    expect(await testedAs({ sha, tree, repo, api })).toBe("https://github.com/o/r/actions/runs/8");
  });

  // A batch of two lands as two pushes: the first holds the tree of the batch's first commit, which no run has as its
  // head. The landing may stop right there (the second changed or left the line), and then that push is dev's tip.
  it("does not count a push that holds a commit of a green batch below its head: the landing may stop there", async () => {
    const first = "f".repeat(40);
    const built = [
      { sha: "1".repeat(40), commit: { tree: { sha: first } } },
      { sha: head, commit: { tree: { sha: tree } } },
    ];
    const asked: string[] = [];
    const api = async (path: string) => {
      asked.push(path);
      if (path.startsWith("actions/workflows/")) return { workflow_runs: [run()] };
      if (path.startsWith("pulls?")) return [into("dev")];
      if (path.startsWith("issues/")) return [];
      if (path.startsWith("actions/runs/")) return { jobs: [{ name: "CI Success", conclusion: "success" }] };
      if (path === `compare/${sha}...${head}`) return { ahead_by: built.length, behind_by: 1, commits: built };
      if (path === `compare/${head}...${sha}`) return { ahead_by: 1, commits: [landed("2026-10-12T21:00:50Z")] };
      throw new Error(path);
    };
    expect(await testedAs({ sha, tree: first, repo, api })).toBe(null);
    expect(asked).toHaveLength(1);
    // CI then plans the push as any other: all of it runs.
    expect(plan(null, { draft: false })).toMatchObject({ full: true, app: true, packages: true, website: true, rust: true, tested: false });
  });

  it("reads at most TESTED_PAGES pages, and stops at a short one", async () => {
    const full = Array.from({ length: 100 }, (_, i) => run({ id: i, head_branch: "issue-1-x", head_commit: { tree_id: "x".repeat(40) } }));
    const many = fake({ runs: Array.from({ length: TESTED_PAGES + 2 }, () => full) });
    expect(await testedAs({ sha, tree, repo, api: many.api })).toBe(null);
    expect(many.asked).toHaveLength(TESTED_PAGES);
    const short = fake({ runs: [[run({ head_branch: "issue-1-x", head_commit: { tree_id: "x".repeat(40) } })], full] });
    expect(await testedAs({ sha, tree, repo, api: short.api })).toBe(null);
    expect(short.asked).toHaveLength(1);
  });
});

// A batch of two lands as two pushes 3 to 6 s apart. The first one's run is already going when the second arrives, so
// the push-dev group cannot cancel it; the second one's run waits in that group and tests a tree that holds the first.
describe("a push to dev that dev already moved past", () => {
  const sha = "1".repeat(40);
  const tip = "2".repeat(40);
  const ciRun = (over: object = {}) => ({ head_sha: tip, path: ".github/workflows/ci.yml", html_url: "https://github.com/o/r/actions/runs/9", ...over });
  const fake = ({ heads = [tip], status = "ahead", runs = [ciRun()] }: { heads?: string[]; status?: string; runs?: object[] } = {}) => {
    const asked: string[] = [];
    let reads = 0;
    let settled = 0;
    const api = async (path: string) => {
      asked.push(path);
      if (path === "branches/dev") return { commit: { sha: heads[Math.min(reads++, heads.length - 1)] } };
      if (path.startsWith("compare/")) return { status };
      if (path.startsWith("actions/workflows/ci.yml/runs?")) return { workflow_runs: runs };
      throw new Error(path);
    };
    const settle = async () => {
      settled++;
    };
    return { api, asked, settle, settled: () => settled };
  };

  it("is covered by the newer head's push run, and is planned as tested (only Tauri Backend)", async () => {
    const { api, asked, settle, settled } = fake();
    expect(await supersededBy({ sha, api, settle })).toBe("https://github.com/o/r/actions/runs/9");
    expect(asked).toEqual(["branches/dev", `compare/${sha}...${tip}`, `actions/workflows/ci.yml/runs?event=push&branch=dev&head_sha=${tip}&per_page=10`]);
    expect(settled()).toBe(0);
    expect(plan(null, { draft: false, superseded: true })).toMatchObject({ rust: true, website: false, website_e2e: false, app: false, packages: false, full: false, affected: false, tested: true });
  });

  it("asks once more after settling when its plan starts before the next push lands", async () => {
    const { api, settle, settled } = fake({ heads: [sha, tip] });
    expect(await supersededBy({ sha, api, settle })).toBe("https://github.com/o/r/actions/runs/9");
    expect(settled()).toBe(1);
  });

  it("runs everything while it is still dev's head: the landing may have stopped there", async () => {
    const { api, asked, settle, settled } = fake({ heads: [sha] });
    expect(await supersededBy({ sha, api, settle })).toBe(null);
    expect(settled()).toBe(1);
    expect(asked).toEqual(["branches/dev", "branches/dev"]);
  });

  it("runs everything when dev's head does not hold it (a force push)", async () => {
    for (const status of ["diverged", "behind", "identical"]) {
      const { api, settle } = fake({ status });
      expect(await supersededBy({ sha, api, settle })).toBe(null);
    }
  });

  it("runs everything when CI has no push run for the newer head, or only another workflow's", async () => {
    for (const runs of [[], [ciRun({ head_sha: "3".repeat(40) })], [ciRun({ path: ".github/workflows/other.yml" })]]) {
      const { api, settle } = fake({ runs });
      expect(await supersededBy({ sha, api, settle })).toBe(null);
    }
  });

  it("says in its plan why it skips, apart from a tested tree", () => {
    expect(plan(null, { draft: false, superseded: true }).why[0]).toContain("dev already moved past this commit");
    expect(plan(null, { draft: false, tested: true }).why[0]).toContain("This tree already passed CI Success");
  });
});

// "Open as draft, `gh pr ready` seconds later": the draft event's run plans after the pull request left draft. Leaving
// draft's run cancels nothing (ci.yml's concurrency) and waits behind it, so this run stays the fast tier.
describe("a draft run whose pull request left draft after its event", () => {
  const sha = "4".repeat(40);
  const repo = "o/r";
  const own = 500;
  const ciRun = (over: object = {}) => ({
    id: 501,
    head_sha: sha,
    status: "queued",
    path: ".github/workflows/ci.yml",
    head_repository: { full_name: repo },
    pull_requests: [{ number: 7 }],
    html_url: "https://github.com/o/r/actions/runs/501",
    ...over,
  });
  const fake = (...reads: object[][]) => {
    const asked: string[] = [];
    let settled = 0;
    const api = async (path: string) => {
      asked.push(path);
      if (path.startsWith("actions/workflows/ci.yml/runs?")) return { workflow_runs: reads[Math.min(asked.length - 1, reads.length - 1)] };
      throw new Error(path);
    };
    const settle = async () => {
      settled++;
    };
    return { api, asked, settle, settled: () => settled };
  };
  const self = ciRun({ id: own, status: "in_progress", html_url: "https://github.com/o/r/actions/runs/500" });

  it("plans the fast tier when leaving draft's run waits behind it on the same head", async () => {
    const { api, asked, settle, settled } = fake([self, ciRun()]);
    expect(await draftBehind({ sha, run: own, pull: 7, repo, api, settle })).toBe("https://github.com/o/r/actions/runs/501");
    expect(asked).toEqual([`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`]);
    expect(settled()).toBe(0);
  });

  it("asks once more after settling when leaving draft's run does not exist yet", async () => {
    const { api, settle, settled } = fake([self], [self, ciRun()]);
    expect(await draftBehind({ sha, run: own, pull: 7, repo, api, settle })).toBe("https://github.com/o/r/actions/runs/501");
    expect(settled()).toBe(1);
  });

  it("runs everything when a run on this head is older: GitHub created leaving draft's first, and this one cancelled it", async () => {
    const { api, settle, settled } = fake([self, ciRun({ id: 499, status: "completed" })]);
    expect(await draftBehind({ sha, run: own, pull: 7, repo, api, settle })).toBe(null);
    expect(settled()).toBe(0);
  });

  it("runs everything when no run waits behind it (a rerun of an old draft run, a ready left by a token that starts no workflow)", async () => {
    for (const runs of [[self], [self, ciRun({ status: "completed" })]]) {
      const { api, settle, settled } = fake(runs);
      expect(await draftBehind({ sha, run: own, pull: 7, repo, api, settle })).toBe(null);
      expect(settled()).toBe(1);
    }
  });

  it("counts only this repository's ci.yml runs of this pull request on this head", async () => {
    for (const other of [
      ciRun({ head_sha: "5".repeat(40) }),
      ciRun({ path: ".github/workflows/other.yml" }),
      ciRun({ head_repository: { full_name: "fork/r" } }),
      ciRun({ pull_requests: [{ number: 8 }] }),
      ciRun({ pull_requests: [] }),
    ]) {
      const { api, settle } = fake([self, other]);
      expect(await draftBehind({ sha, run: own, pull: 7, repo, api, settle })).toBe(null);
    }
  });
});

// A ready pull request that already has `queue` boards the merge train on its fast tier, and the batch's full run on the
// base's tip is its gate: its own full run would only be cancelled by the train. One at the base's tip keeps the full
// tier, since the train lands a lone pull request on its own run there.
describe("a ready pull request labelled queue", () => {
  const sha = "6".repeat(40);
  type Run = { id: number; status?: string; conclusion?: string | null; repo?: string; path?: string };
  /** `runs`: its head's ci.yml runs (none by default: nothing red). */
  type Open = { number: number; labels: string[]; draft?: boolean; fork?: boolean; branch?: string; runs?: Run[] };
  /** Each open pull request's head in the fakes. */
  const headOf = (number: number) => String(number).padStart(40, "a");
  const runsOf = (number: number) => `actions/workflows/ci.yml/runs?event=pull_request&head_sha=${headOf(number)}&per_page=100`;
  const workflowRuns = (runs: Run[] = [], number: number) => ({
    workflow_runs: runs.map((r) => ({
      id: r.id,
      status: r.status ?? "completed",
      conclusion: r.conclusion === undefined ? "success" : r.conclusion,
      head_sha: headOf(number),
      path: r.path ?? ".github/workflows/ci.yml",
      head_repository: { full_name: r.repo ?? "o/r" },
    })),
  });
  /** `line`: the base's open pull requests, one page or a list of pages. */
  /** `comments`: the pull request's comment bodies, one page or a list of pages. */
  type File = { filename: string; previous_filename?: string };
  /** `files`: what the pull request changes, one page or a list of pages. */
  /** `from`: the repository of the pull request's head. */
  const fake = (labels: string[], behind: number | undefined, base = "dev", line: Open[] | Open[][] = [], comments: string[] | string[][] = [], files: File[] | File[][] = [], from = "o/r") => {
    const asked: string[] = [];
    const pages = (Array.isArray(line[0]) ? line : [line]) as Open[][];
    const said = (Array.isArray(comments[0]) ? comments : [comments]) as string[][];
    const changed = (Array.isArray(files[0]) ? files : [files]) as File[][];
    const api = async (path: string) => {
      asked.push(path);
      const file = path.match(/^pulls\/7\/files\?per_page=100&page=(\d+)$/);
      if (file) return changed[Number(file[1]) - 1] ?? [];
      const comment = path.match(/^issues\/7\/comments\?per_page=100&page=(\d+)$/);
      if (comment) return (said[Number(comment[1]) - 1] ?? []).map((body) => ({ body }));
      if (path === "pulls/7") return { labels: labels.map((name) => ({ name })), base: { ref: base }, head: { repo: { full_name: from } } };
      if (path === `compare/${base}...${sha}`) return { behind_by: behind };
      const runs = path.match(/^actions\/workflows\/ci\.yml\/runs\?event=pull_request&head_sha=(a*)(\d+)&per_page=100$/);
      const member = runs && pages.flat().find((p) => p.number === Number(runs[2]));
      if (member) return workflowRuns(member.runs, member.number);
      const page = path.match(/^pulls\?base=(.+)&state=open&per_page=100&page=(\d+)$/);
      if (page && page[1] === base)
        return (pages[Number(page[2]) - 1] ?? []).map((p) => ({
          number: p.number,
          draft: p.draft ?? false,
          labels: p.labels.map((name) => ({ name })),
          head: { ref: p.branch ?? `issue-${p.number}`, sha: headOf(p.number), repo: { full_name: p.fork ? "fork/r" : "o/r" } },
        }));
      throw new Error(path);
    };
    return { api, asked };
  };

  it("plans the fast tier when its head is behind its base", async () => {
    const { api, asked } = fake(["kind:fix", "queue"], 3);
    expect(await queuedBehind({ pull: 7, sha, api })).toEqual({ behind: 3, line: [] });
    expect(asked).toEqual(["pulls/7", `compare/dev...${sha}`]);
    expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 1, "epic/calls").api })).toEqual({ behind: 1, line: [] });
  });

  it("keeps the full tier without `queue`, so the merge train never sees a ready one it did not queue on the fast tier", async () => {
    for (const labels of [[], ["queue:priority"], ["queue:hold"], ["queue:failed"]]) {
      const { api, asked } = fake(labels, 3);
      expect(await queuedBehind({ pull: 7, sha, api })).toBe(null);
      expect(asked).toEqual(["pulls/7"]);
    }
  });

  it("keeps the full tier at the base's tip with nobody else in line: a lone pull request lands on its own run there", async () => {
    const { api, asked } = fake(["queue"], 0);
    expect(await queuedBehind({ pull: 7, sha, api })).toBe(null);
    expect(asked).toEqual(["pulls/7", `compare/dev...${sha}`, "pulls?base=dev&state=open&per_page=100&page=1"]);
    expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], undefined).api })).toBe(null);
    // Who is not in line: itself, held, a draft, not queued, a fork (never boards), the train's own batch.
    const notInLine = [
      { number: 7, labels: ["queue"] },
      { number: 8, labels: ["queue", "queue:hold"] },
      { number: 9, labels: ["queue"], draft: true },
      { number: 10, labels: ["queue:priority"] },
      { number: 11, labels: ["queue"], fork: true },
      { number: 12, labels: ["queue"], branch: "batch/dev-20261130120000" },
    ];
    expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 0, "dev", notInLine).api, repo: "o/r" })).toBe(null);
  });

  // The train lands a pull request alone on its own run only when it is the front of a short line: behind another one
  // in line, it rides the next batch, which cancels that run (2026-11-30: 22 full runs at dev's tip with others in
  // line, 1,084 runner-min, none landed alone).
  it("plans the fast tier at the base's tip when others are in line, and says who", async () => {
    const line = [
      { number: 7, labels: ["queue"] },
      { number: 20, labels: ["kind:fix", "queue"] },
      { number: 21, labels: ["queue", "queue:priority"] },
      { number: 22, labels: ["queue", "queue:hold"] },
    ];
    const { api, asked } = fake(["queue"], 0, "epic/calls", line);
    expect(await queuedBehind({ pull: 7, sha, api, repo: "o/r" })).toEqual({ behind: 0, line: [20] });
    expect(asked).toEqual([
      "pulls/7",
      `compare/epic/calls...${sha}`,
      "pulls?base=epic/calls&state=open&per_page=100&page=1",
      runsOf(20),
      "pulls/7/files?per_page=100&page=1",
      "issues/7/comments?per_page=100&page=1",
    ]);
  });

  // The train never boards one whose head is red in CI: it waits in line until a re-run or a push. 2026-11-30: #9580 at
  // dev's tip planned the fast tier "behind #9564, #9406 in line", both red, rode no batch, and waited an hour for the
  // train's rebase and its full run.
  it("counts no one red in CI on its head as in line: at the tip with only such ones it plans everything", async () => {
    const red = (number: number, conclusion = "failure") => ({ number, labels: ["queue"], runs: [{ id: 5, conclusion: "success" }, { id: 9, conclusion }] });
    const { api, asked } = fake(["queue"], 0, "dev", [red(20), red(21, "timed_out")]);
    expect(await queuedBehind({ pull: 7, sha, api, repo: "o/r" })).toBe(null);
    expect(asked).toEqual(["pulls/7", `compare/dev...${sha}`, "pulls?base=dev&state=open&per_page=100&page=1", runsOf(20), runsOf(21)]);
    // Can board, or may soon: no run yet, green, still going (a re-run of its red one too), or red only before a newer
    // run that was cancelled or skipped after a green one. Runs of another workflow or repository say nothing.
    for (const runs of [
      [],
      [{ id: 9 }],
      [{ id: 9, status: "in_progress", conclusion: null }],
      [{ id: 9, status: "queued", conclusion: null }, { id: 4, conclusion: "failure" }],
      [{ id: 4, conclusion: "failure" }, { id: 6 }, { id: 9, conclusion: "cancelled" }, { id: 8, conclusion: "skipped" }],
      [{ id: 6 }, { id: 9, conclusion: "failure", path: ".github/workflows/e2e.yml" }, { id: 10, conclusion: "failure", repo: "fork/r" }],
    ] as Run[][]) {
      const line = [red(20), { number: 21, labels: ["queue"], runs }, red(22)];
      const { api, asked } = fake(["queue"], 0, "dev", line);
      expect(await queuedBehind({ pull: 7, sha, api, repo: "o/r" }), JSON.stringify(runs)).toEqual({ behind: 0, line: [21] });
      // It stops at the first one that can board.
      expect(asked.includes(runsOf(22))).toBe(false);
    }
    // Red past a newer cancelled run is still red.
    const cancelled = { number: 20, labels: ["queue"], runs: [{ id: 4 }, { id: 6, conclusion: "failure" }, { id: 9, conclusion: "cancelled" }] };
    expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 0, "dev", [cancelled]).api, repo: "o/r" })).toBe(null);
  });

  it("plans everything when a line member's runs do not read", async () => {
    const { api } = fake(["queue"], 0, "dev", [{ number: 20, labels: ["queue"] }]);
    const failing = async (path: string) => {
      if (path === runsOf(20)) throw new Error(`${path}: HTTP 502`);
      return api(path);
    };
    await expect(queuedBehind({ pull: 7, sha, api: failing, repo: "o/r" })).rejects.toThrow("HTTP 502");
  });

  // The train never boards or rebases one that changes a workflow (the queue app may not push workflows): it lands it
  // only alone on its own CI Success at the tip, and nothing would start that run again.
  it("keeps the full tier at the base's tip for one that changes a workflow, whoever is in line", async () => {
    const line = [{ number: 20, labels: ["queue"] }];
    const app = { filename: "apps/ui/src/App.tsx" };
    for (const files of [
      [app, { filename: ".github/workflows/ci.yml" }],
      [{ filename: ".github/workflows/new.yml", previous_filename: ".github/old.yml" }],
      [{ filename: ".github/old.yml", previous_filename: ".github/workflows/old.yml" }],
      // More files than it reads: a doubt.
      [Array(100).fill(app), Array(100).fill(app), Array(100).fill(app)],
    ] as (File[] | File[][])[]) {
      expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 0, "dev", line, [], files).api, repo: "o/r" }), JSON.stringify(files).slice(0, 80)).toBe(null);
    }
    // Others in .github/ are no workflow; behind its base the answer is today's (the train sends it to a person).
    expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 0, "dev", line, [], [{ filename: ".github/dependabot.yml" }]).api, repo: "o/r" })).toEqual({ behind: 0, line: [20] });
    const { api, asked } = fake(["queue"], 2, "dev", line, [], [{ filename: ".github/workflows/ci.yml" }]);
    expect(await queuedBehind({ pull: 7, sha, api, repo: "o/r" })).toEqual({ behind: 2, line: [] });
    expect(asked.some((p) => p.includes("/files"))).toBe(false);
  });

  // The train sends one alone when the others in line cannot board yet (CI pending, a review hold), rebased onto the tip
  // with a fresh commit, and lands it only on that commit's full run: planned fast, it never would, and nothing else
  // boards while it flies.
  it("keeps the full tier for the merge train's own rebase of a lone pull request, whoever is in line", async () => {
    const { positionText } = await import("../merge-train.mjs");
    const line = [{ number: 20, labels: ["queue"] }];
    const pr = { number: 7, sha: "5".repeat(40) };
    const flying = positionText("dev", pr, 0, 0, pr.sha, { sha, baseSha: "4".repeat(40), at: "2026-11-30T15:00:00.000Z", retried: false });
    expect(flying).toContain(sha);
    expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 0, "dev", line, ["Review: approved", flying]).api, repo: "o/r" })).toBe(null);
    // Its mark for another head (an earlier flight, an author's push since), one that does not read, or the mark
    // outside the train's position comment say nothing.
    const earlier = positionText("dev", pr, 0, 0, pr.sha, { sha: "3".repeat(40), baseSha: "4".repeat(40), at: "2026-11-30T15:00:00.000Z", retried: false });
    for (const comments of [[earlier], ["<!-- merge-train:position --> <!-- merge-train:alone {sha: nope} -->"], [`<!-- merge-train:alone {"sha":"${sha}"} -->`]]) {
      expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 0, "dev", line, comments).api, repo: "o/r" })).toEqual({ behind: 0, line: [20] });
    }
    // More comments than it reads: a doubt, so everything runs.
    const full = Array.from({ length: 100 }, () => "LGTM");
    const { api, asked } = fake(["queue"], 0, "dev", line, [full, full, full]);
    expect(await queuedBehind({ pull: 7, sha, api, repo: "o/r" })).toBe(null);
    expect(asked.filter((p) => p.startsWith("issues/"))).toHaveLength(3);
  });

  // The train never boards a fork: planned fast, its full run would never come, and landing it by hand would need
  // `queue` off and a run again.
  it("keeps the full tier for a pull request from a fork, behind its base or at the tip with others in line", async () => {
    const line = [{ number: 20, labels: ["queue"] }];
    for (const behind of [0, 3]) {
      const { api, asked } = fake(["queue"], behind, "dev", line, [], [], "fork/r");
      expect(await queuedBehind({ pull: 7, sha, api, repo: "o/r" })).toBe(null);
      expect(asked).toEqual(["pulls/7"]);
    }
    // A head whose repository is gone reads as one.
    const gone = async (path: string) => (path === "pulls/7" ? { labels: [{ name: "queue" }], base: { ref: "dev" }, head: { repo: null } } : { behind_by: 3 });
    expect(await queuedBehind({ pull: 7, sha, api: gone, repo: "o/r" })).toBe(null);
  });

  // The CLI catches a throw and runs everything: a read that fails must not count as "nobody in line", "no workflow" or
  // "not rebased".
  it("throws when the line, the files or the comments cannot be read, so everything runs", async () => {
    const line = [{ number: 20, labels: ["queue"] }];
    for (const broken of ["pulls?base=", "pulls/7/files", "issues/7/comments"]) {
      const { api: base } = fake(["queue"], 0, "dev", line);
      const api = async (path: string) => {
        if (path.startsWith(broken)) throw new Error(`${path}: HTTP 502`);
        return base(path);
      };
      await expect(queuedBehind({ pull: 7, sha, api, repo: "o/r" })).rejects.toThrow("HTTP 502");
    }
  });

  it("reads the line past a full page, and at most three pages: past them it plans everything", async () => {
    const page = (from: number) => Array.from({ length: 100 }, (_, i) => ({ number: from + i, labels: ["kind:fix"] }));
    const pages = [page(100), page(200), [{ number: 300, labels: ["queue"] }]];
    expect(await queuedBehind({ pull: 7, sha, api: fake(["queue"], 0, "dev", pages).api, repo: "o/r" })).toEqual({ behind: 0, line: [300] });
    const far = [page(100), page(200), page(300), [{ number: 400, labels: ["queue"] }]];
    const { api, asked } = fake(["queue"], 0, "dev", far);
    expect(await queuedBehind({ pull: 7, sha, api, repo: "o/r" })).toBe(null);
    expect(asked.filter((p) => p.startsWith("pulls?"))).toHaveLength(3);
  });

  // Leaving draft once its fast tier passed: the feeder adds `queue` on its next pass, and the train would cancel a full
  // run planned before that.
  describe("without `queue` yet, its fast tier green on this head", () => {
    const repo = "o/r";
    const own = 900;
    const runsPath = `actions/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`;
    const draftRun = (over: object = {}) => ({
      id: 899,
      head_sha: sha,
      status: "completed",
      conclusion: "success",
      path: ".github/workflows/ci.yml",
      head_repository: { full_name: repo },
      pull_requests: [{ number: 7 }],
      html_url: "https://github.com/o/r/actions/runs/899",
      ...over,
    });
    /** `reads`: the pull request as each read of it finds it. */
    const waiting = (reads: { labels?: string[]; draft?: boolean; head?: string }[], { behind = 3, runs = [draftRun()], gate = "CI Success (draft)", line = [] as number[] } = {}) => {
      const asked: string[] = [];
      let settled = 0;
      let read = 0;
      const api = async (path: string) => {
        asked.push(path);
        if (path === "pulls/7") {
          const pr = reads[Math.min(read++, reads.length - 1)];
          return { labels: (pr.labels ?? []).map((name) => ({ name })), draft: pr.draft ?? false, head: { sha: pr.head ?? sha, repo: { full_name: repo } }, base: { ref: "dev" } };
        }
        if (path === `compare/dev...${sha}`) return { behind_by: behind };
        if (path === "pulls?base=dev&state=open&per_page=100&page=1")
          return line.map((number) => ({ number, draft: false, labels: [{ name: "queue" }], head: { ref: `issue-${number}`, sha: headOf(number), repo: { full_name: repo } } }));
        if (line.some((number) => path === runsOf(number))) return { workflow_runs: [] };
        if (path === "issues/7/comments?per_page=100&page=1") return [];
        if (path === "pulls/7/files?per_page=100&page=1") return [{ filename: "apps/ui/src/App.tsx" }];
        if (path === runsPath) return { workflow_runs: runs };
        const job = path.match(/^actions\/runs\/(\d+)\/jobs\?per_page=100$/);
        if (job) return { jobs: [{ name: gate, conclusion: "success" }] };
        throw new Error(path);
      };
      const settle = async () => {
        settled++;
      };
      return { asked, settled: () => settled, ask: () => queuedBehind({ pull: 7, sha, api, run: own, repo, settle, polls: 4 }) };
    };

    it("names the labels and the gate as the merge train does", async () => {
      const train = await import("../merge-train.mjs");
      expect([QUEUE, HOLD, DRAFT_GATE]).toEqual([train.LABEL.queue, train.HOLD, train.DRAFT_GATE]);
    });

    it("plans the fast tier when the feeder adds `queue` while it waits", async () => {
      const { ask, asked, settled } = waiting([{}, {}, { labels: ["queue"] }]);
      expect(await ask()).toEqual({ behind: 3, line: [] });
      expect(settled()).toBe(2);
      expect(asked.slice(0, 4)).toEqual(["pulls/7", `compare/dev...${sha}`, runsPath, "actions/runs/899/jobs?per_page=100"]);
    });

    // 2026-11-30: #9522, #9469, #9468, #9498 and #9472 got `queue` 1 to 51 s after planning everything at dev's tip.
    it("waits at the base's tip too when others are in line", async () => {
      const { ask, asked, settled } = waiting([{}, {}, { labels: ["queue"] }], { behind: 0, line: [20] });
      expect(await ask()).toEqual({ behind: 0, line: [20] });
      expect(settled()).toBe(2);
      expect(asked.slice(0, 6)).toEqual([
        "pulls/7",
        `compare/dev...${sha}`,
        "pulls?base=dev&state=open&per_page=100&page=1",
        runsOf(20),
        "pulls/7/files?per_page=100&page=1",
        "issues/7/comments?per_page=100&page=1",
      ]);
    });

    it("runs everything when `queue` does not come in time", async () => {
      const { ask, settled } = waiting([{}]);
      expect(await ask()).toBe(null);
      expect(settled()).toBe(4);
    });

    it("stops waiting, and runs everything, on `queue:hold`, a draft again or another head", async () => {
      for (const then of [{ labels: ["queue:hold"] }, { draft: true }, { head: "7".repeat(40) }]) {
        const { ask, settled } = waiting([{}, then, { labels: ["queue"] }]);
        expect(await ask()).toBe(null);
        expect(settled()).toBe(1);
      }
    });

    it("does not wait at the base's tip with nobody in line, held, or without a green fast tier of this pull request on this head", async () => {
      for (const [reads, opts] of [
        [[{}], { behind: 0 }],
        [[{ labels: ["queue:hold"] }], {}],
        [[{ labels: ["queue:priority", "queue:hold"] }], {}],
        [[{}], { runs: [] }],
        [[{}], { gate: "CI Success" }],
        [[{}], { runs: [draftRun({ conclusion: "failure" })] }],
        [[{}], { runs: [draftRun({ status: "in_progress", conclusion: null })] }],
        [[{}], { runs: [draftRun({ id: own })] }],
        [[{}], { runs: [draftRun({ pull_requests: [{ number: 8 }] })] }],
        [[{}], { runs: [draftRun({ head_repository: { full_name: "fork/r" } })] }],
        [[{}], { runs: [draftRun({ path: ".github/workflows/other.yml" })] }],
      ] as const) {
        const { ask, settled } = waiting([...reads, { labels: ["queue"] }], opts);
        expect(await ask(), JSON.stringify([reads, opts])).toBe(null);
        expect(settled()).toBe(0);
      }
    });
  });

  it("names the queue and the batch in its notice, not leaving draft", () => {
    const notice = plan(["apps/website/app/page.tsx"], { draft: true, queued: true }).why.find((w) => w.startsWith("Queued"));
    expect(notice).toBe(
      "Queued, behind its base or behind others in line: the fast tier only (lint and types, the affected unit tests, Website). The merge train boards it on this run, and its batch's full run is the gate",
    );
    expect(plan(["apps/ui/src/App.tsx"], { draft: true, queued: true })).toMatchObject({ full: false, affected: true, packages: false, app: false });
  });
});

// A green "CI Success (draft)" lets a ready pull request board the merge train, which then cancels its full run: the
// notice must not send a ready one to `gh pr ready`, nor name that full run as where the required check comes from.
describe("the notice of a green fast tier", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const job = (id: string) => ci.match(new RegExp(`^  ${id}:\n[\\s\\S]*?(?=^  [\\w-]+:\n|(?![\\s\\S]))`, "m"))?.[0] ?? "";
  /** A step's `run: |` script, unindented. */
  const script = (jobId: string, step: string) => {
    const body = job(jobId).split(`      - name: ${step}\n`)[1]?.split(/^ {8}run: \|\n/m)[1] ?? "";
    return body.split(/\n(?! {10}| *\n)/)[0].replace(/^ {10}/gm, "");
  };
  const bash = (text: string, env: Record<string, string>, path?: string) =>
    spawnSync("bash", ["-c", text], { encoding: "utf8", env: { PATH: path ?? process.env.PATH ?? "", ...env } });

  /**
   * `changes`' outputs when the API says the pull request is ready, with leaving draft's run behind or not, and queued
   * behind its base or not.
   */
  const planned = (payloadDraft: string, apiDraft: string, behind: boolean, queued = false) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-notice-"));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho ${apiDraft}\n`, { mode: 0o755 });
    writeFileSync(join(dir, "node"), `#!/bin/sh\ncase "$*" in *--draft-behind*) exit ${behind ? 0 : 1};; *--queued-behind*) exit ${queued ? 0 : 1};; esac\n`, { mode: 0o755 });
    const output = join(dir, "output");
    writeFileSync(output, "");
    const run = bash(script("changes", "Which jobs this change needs"), { EVENT: "pull_request", PAYLOAD_DRAFT: payloadDraft, CHANGED: "0", GITHUB_OUTPUT: output }, `${dir}:${process.env.PATH}`);
    expect(run.status, run.stderr).toBe(0);
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((l) => l.split("=")));
  };

  const gate = (draft: string, leftDraft: string, queued = "") => {
    // The fast tier: lint and the affected tests passed, every other job skipped as its gate said.
    const skipped = ["FRONTEND_TESTS", "FRONTEND_BUILD", "PACKAGES_TESTS", "INTEGRATION_TESTS", "CLI_ARM64", "TAURI", "WEBSITE", "WEBSITE_E2E", "DESKTOP_MEDIA", "DESKTOP_MACOS"].map((j) => [j, "skipped"]);
    const off = ["RUST", "WEBSITE_GATE", "WEBSITE_E2E_GATE", "APP", "PACKAGES"].map((g) => [g, "false"]);
    const ok = { ...Object.fromEntries([...skipped, ...off]), CHANGES: "success", FRONTEND_CHECKS: "success", AFFECTED: "success", LINT: "true", AFFECTED_GATE: "true" };
    const run = bash(script("ci-success", "Check all jobs passed"), { ...ok, DRAFT: draft, LEFT_DRAFT: leftDraft, QUEUED: queued, FULL: "false", TESTED: "false" });
    expect(run.status, run.stdout).toBe(0);
    return run.stdout.split("\n").filter((l) => l.startsWith("::notice::"));
  };

  it("tells a draft that the train may board it on this run once it is ready, and cancel the full run", () => {
    expect(planned("true", "true", false)).toEqual({ draft: "true" });
    expect(gate("true", "")).toEqual([
      "::notice::Draft: the fast tier passed. Once you mark it ready (gh pr ready), the merge train may board it on this run and cancel the full run; the batch's run is the check that counts.",
    ]);
  });

  it("tells one that left draft after this run started that the full run waits behind it, and does not ask for gh pr ready", () => {
    expect(planned("true", "false", true)).toEqual({ draft: "true", left_draft: "true" });
    expect(planned("true", "false", false)).toEqual({ draft: "false" });
    expect(job("changes")).toContain("left_draft: ${{ steps.plan.outputs.left_draft }}");
    expect(job("ci-success")).toContain("LEFT_DRAFT: ${{ needs.changes.outputs.left_draft }}");
    const notices = gate("true", "true");
    expect(notices).toEqual([
      "::notice::Left draft after this run started: the fast tier passed, and the full run waits behind this one. The merge train may board it on this run and cancel that full run; the batch's run is the check that counts.",
    ]);
    expect(notices.join()).not.toContain("gh pr ready");
  });

  it("gives a ready one with `queue` behind its base the fast tier and the draft's gate, and one without the full tier", () => {
    expect(planned("false", "false", false, true)).toEqual({ draft: "true", queued: "true" });
    expect(planned("false", "false", false, false)).toEqual({ draft: "false" });
    // A draft, or one that left draft with leaving draft's run behind, is the fast tier already: the queue is not asked.
    expect(planned("true", "true", false, true)).toEqual({ draft: "true" });
    expect(planned("true", "false", true, true)).toEqual({ draft: "true", left_draft: "true" });
    expect(job("changes")).toContain("queued: ${{ steps.plan.outputs.queued }}");
    expect(job("ci-success")).toContain("QUEUED: ${{ needs.changes.outputs.queued }}");
    const notices = gate("true", "", "true");
    expect(notices).toEqual([
      "::notice::Queued, behind its base or behind others in line: the fast tier passed. The merge train boards it on this run, and its batch's full run is the check that counts (alone, the train rebases it onto the tip, where it gets the full tier).",
    ]);
    expect(notices.join()).not.toContain("gh pr ready");
  });
});

// A merge group's plan lists what the group changes with git: a name git would quote ("caf\303\251") is no path
// ci-changes.mjs knows, so it turned the wrong gates.
describe("the changed files of a merge group", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const job = ci.match(/^ {2}changes:\n[\s\S]*?(?=^ {2}[\w-]+:\n|(?![\s\S]))/m)?.[0] ?? "";
  const body = job.split("      - name: Which jobs this change needs\n")[1]?.split(/^ {8}run: \|\n/m)[1] ?? "";
  const script = body.split(/\n(?! {10}| *\n)/)[0].replace(/^ {10}/gm, "");
  /** What `node` got (its arguments, then its stdin) when git lists these two names, or fails after the first. */
  const planned = (fail: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-merge-group-"));
    try {
      // A git that prints names as git does: quoted on separate lines, or as they are with NUL after each under -z.
      writeFileSync(
        join(dir, "git"),
        [
          "#!/bin/sh",
          '[ "$1" = fetch ] && exit 0',
          '[ "$1" = diff ] || exit 1',
          'case " $* " in *" -z "*) z=1;; esac',
          `if [ -n "${fail ? 1 : ""}" ]; then printf 'docs/a.md\\0'; exit 1; fi`,
          `if [ -n "$z" ]; then printf 'apps/ui/src/caf\\303\\251.ts\\0docs/a "b".md\\0'; else printf '%s\\n' '"apps/ui/src/caf\\303\\251.ts"' '"docs/a \\"b\\".md"'; fi`,
        ].join("\n") + "\n",
        { mode: 0o755 },
      );
      writeFileSync(join(dir, "node"), `#!/bin/sh\necho "$*" >> "${dir}/node.txt"\ncat >> "${dir}/node.txt"\n`, { mode: 0o755 });
      const env = { PATH: `${dir}:${process.env.PATH ?? ""}`, EVENT: "merge_group", BASE_SHA: "b".repeat(40), HEAD_SHA: "h".repeat(40), GITHUB_OUTPUT: join(dir, "output") };
      const run = spawnSync("bash", ["-e", "-c", script], { encoding: "utf8", env });
      expect(run.status, run.stderr).toBe(0);
      return readFileSync(join(dir, "node.txt"), "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("gives ci-changes.mjs each name as it is, one per line, not in git's quotes", () => {
    expect(planned(false)).toBe('tools/scripts/ci-changes.mjs --draft=false\napps/ui/src/café.ts\ndocs/a "b".md\n');
  });

  it("runs everything when git fails after listing part of the change", () => {
    expect(planned(true)).toBe("tools/scripts/ci-changes.mjs --draft=false --all\n");
  });
});

// The run page shows the gate's ::error:: lines and "exit code 1": a plain echo of every job's result was not among them.
describe("the errors of a red CI Success", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const job = (id: string) => ci.match(new RegExp(`^  ${id}:\n[\\s\\S]*?(?=^  [\\w-]+:\n|(?![\\s\\S]))`, "m"))?.[0] ?? "";
  const body = job("ci-success").split("      - name: Check all jobs passed\n")[1]?.split(/^ {8}run: \|\n/m)[1] ?? "";
  const script = body.split(/\n(?! {10}| *\n)/)[0].replace(/^ {10}/gm, "");
  /** The full tier on a ready pull request with app changes: every job ran and passed, but for `results`. */
  const gate = (results: Record<string, string>) => {
    const jobs = ["FRONTEND_CHECKS", "FRONTEND_TESTS", "PACKAGES_TESTS", "INTEGRATION_TESTS", "CLI_ARM64", "FRONTEND_BUILD", "TAURI", "WEBSITE", "WEBSITE_E2E", "DESKTOP_MEDIA", "DESKTOP_MACOS"];
    const plan = { CHANGES: "success", DRAFT: "false", TESTED: "false", FULL: "true", AFFECTED_GATE: "false", AFFECTED: "skipped", LINT: "true", PACKAGES: "true", RUST: "true", WEBSITE_GATE: "true", WEBSITE_E2E_GATE: "true", APP: "true" };
    const run = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...plan, ...Object.fromEntries(jobs.map((j) => [j, "success"])), ...results } });
    return { status: run.status, errors: run.stdout.split("\n").filter((l) => l.startsWith("::error::")) };
  };

  it("names each job that failed, or was skipped while the change needs it", () => {
    expect(gate({})).toEqual({ status: 0, errors: [] });
    expect(gate({ TAURI: "failure", WEBSITE_E2E: "skipped" })).toEqual({
      status: 1,
      errors: ["::error::Tauri Backend ended failure", "::error::Website browser checks (1/4 to 4/4) was skipped, but this change needs it"],
    });
    // The package tests that start real peers run in their own job: a run that skipped it did not test the packages.
    // Its two runners share one result, so the error names their range.
    expect(gate({ INTEGRATION_TESTS: "skipped" })).toEqual({ status: 1, errors: ["::error::Integration tests (1/2 to 2/2) was skipped, but this change needs it"] });
    expect(gate({ INTEGRATION_TESTS: "failure" })).toEqual({ status: 1, errors: ["::error::Integration tests (1/2 to 2/2): one or more shards ended failure"] });
  });

  it("names the range of the draft's unit test groups, since their one result does not say which failed", () => {
    const draft = { DRAFT: "true", FULL: "false", AFFECTED_GATE: "true", FRONTEND_TESTS: "skipped", FRONTEND_BUILD: "skipped" };
    expect(gate({ ...draft, AFFECTED: "failure" })).toEqual({ status: 1, errors: ["::error::Affected unit tests (draft 1/4 to 4/4): one or more groups ended failure"] });
    expect(gate({ ...draft, AFFECTED: "skipped" })).toEqual({ status: 1, errors: ["::error::Affected unit tests (draft 1/4 to 4/4) was skipped, but this change needs it"] });
  });

  it("names each job as the run page does, and a matrix by its range", () => {
    // `check "<name>" "$VAR" ...`, and the job whose result VAR holds (`VAR: ${{ needs.<job>.result }}`).
    const checks = [...script.matchAll(/^check "([^"]+)" "\$(\w+)"/gm)];
    expect(checks.length).toBeGreaterThan(10);
    for (const [, name, env] of checks) {
      const id = new RegExp(`^ {10}${env}: \\$\\{\\{ needs\\.([\\w-]+)\\.result \\}\\}$`, "m").exec(job("ci-success"))?.[1] ?? "";
      const shown = /^ {4}name: (.+)$/m.exec(job(id))?.[1] ?? "";
      const matrix = /\$\{\{ matrix\.(\w+) \}\}\/(\d+)/.exec(shown);
      if (!matrix) {
        expect(shown.startsWith(name), `${name} is not the start of ${shown}`).toBe(true);
        continue;
      }
      const [, key, count] = matrix;
      expect(job(id)).toMatch(new RegExp(`^ {8}${key}: \\[${Array.from({ length: Number(count) }, (_, i) => i + 1).join(", ")}\\]$`, "m"));
      const range = shown.replace(matrix[0], `1/${count} to ${count}/${count}`);
      expect(name).toBe(range);
      // The gate is the draft's for the draft's groups, the full tier's for the rest.
      const draft = key === "group" ? { DRAFT: "true", FULL: "false", AFFECTED_GATE: "true", FRONTEND_TESTS: "skipped", FRONTEND_BUILD: "skipped" } : {};
      expect(gate({ ...draft, [env]: "failure" }).errors).toEqual([`::error::${range}: one or more ${key}s ended failure`]);
    }
  });

  it("blames Changed paths, not the plan, when that job did not pass", () => {
    // Every output of `changes` is empty then.
    const empty = { DRAFT: "", FULL: "", AFFECTED_GATE: "", LINT: "", PACKAGES: "", RUST: "", WEBSITE_GATE: "", WEBSITE_E2E_GATE: "", APP: "", TESTED: "" };
    expect(gate({ ...empty, CHANGES: "failure" })).toEqual({ status: 1, errors: ["::error::Changed paths ended failure, so this run has no plan: see that job"] });
  });
});
