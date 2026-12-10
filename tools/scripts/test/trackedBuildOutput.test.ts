import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Build output stays out of the tree: a folder like packages/cli/dista (a build kept for an A/B) is 100 MB of bundles,
 * wasm and source maps that every CI checkout fetches and lint reads, and nobody can review. .gitignore covers them;
 * this catches the ones committed anyway (`git add -f`, or committed before the rule), without reading a machine's own
 * `.git/info/exclude` or global `core.excludesFile` (`--exclude-standard` reads all three).
 */
const root = resolve(import.meta.dirname, "../../..");

const trackedIgnored = (cwd: string, env: NodeJS.ProcessEnv = process.env) =>
  execFileSync("git", ["ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore"], { cwd, env, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

describe("tracked files", () => {
  it("none of them is one .gitignore ignores", () => {
    expect(trackedIgnored(root)).toEqual([]);
  });

  it("catches a tracked file .gitignore ignores while ignoring .git/info/exclude and global excludes", () => {
    const work = mkdtempSync(join(tmpdir(), "tracked-build-output-"));
    try {
      const repo = join(work, "repo");
      const globalIgnore = join(work, "global-ignore");
      const globalConfig = join(work, "gitconfig");
      writeFileSync(globalIgnore, "");
      writeFileSync(globalConfig, `[core]\n\texcludesFile = ${globalIgnore}\n`);
      const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: "/dev/null" };

      execFileSync("git", ["init", "-q", repo], { env });
      writeFileSync(join(repo, ".gitignore"), "dist*/\n");
      mkdirSync(join(repo, "dista"), { recursive: true });
      mkdirSync(join(repo, "media"), { recursive: true });
      mkdirSync(join(repo, "local"), { recursive: true });
      writeFileSync(join(repo, "dista", "bundle.js"), "export {};\n");
      writeFileSync(join(repo, "media", "sample.test.ts"), "export {};\n");
      writeFileSync(join(repo, "local", "note.ts"), "export {};\n");

      execFileSync("git", ["add", ".gitignore", "media/sample.test.ts", "local/note.ts"], { cwd: repo, env });
      execFileSync("git", ["add", "-f", "dista/bundle.js"], { cwd: repo, env });
      writeFileSync(join(repo, ".git", "info", "exclude"), "media/\n");
      writeFileSync(globalIgnore, "local/\n");

      expect(trackedIgnored(repo, env)).toEqual(["dista/bundle.js"]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
