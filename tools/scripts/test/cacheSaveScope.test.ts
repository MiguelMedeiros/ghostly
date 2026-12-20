import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// guards: #8399

/**
 * Where these workflows save their caches. A run's entries can be restored by runs of the same pull request, branch or
 * tag, and by everyone from dev; the repository's cache holds 10 GB and GitHub empties it by last use. A plain
 * `actions/cache` step, or setup-node's `cache: "npm"`, saves on any miss: each pull request saved its own Cargo sources
 * (desktop-macos, desktop-media) and npm cache (desktop-media), and E2E saved about 570 MB per dispatched branch and
 * into each release's own tag, which no later run could read. Over 6 GB of the cache sat there, pushing dev's out.
 * Now each restores, and saves only in a run on dev. E2E's compatibility job (e2e-compat.yml, called from e2e.yml)
 * runs under its caller's event and ref, so it is held to the same rule: it saved about 500 MB per dispatched branch.
 * The translation runtime's builds run on pull requests and tags only, so they restore and never save.
 */
const root = resolve(import.meta.dirname, "../../..");
const WORKFLOWS = [
  ".github/workflows/desktop-macos.yml",
  ".github/workflows/desktop-media.yml",
  ".github/workflows/e2e.yml",
  ".github/workflows/e2e-compat.yml",
  ".github/workflows/translation-runtime.yml",
];
// Workflows that never run on dev (pull requests, tags and runs by hand only): they restore dev's entries, never save.
const RESTORE_ONLY = new Set([".github/workflows/translation-runtime.yml"]);

const steps = (text: string) => text.split(/^(?= *- name: )/m).filter((s) => /^ *- name: /.test(s));
const field = (step: string, name: string) => step.match(new RegExp(`^[ -]+${name}: (.+)$`, "m"))?.[1]?.trim();

type Ctx = { event_name: string; ref: string };
/**
 * A step's condition as JavaScript: the `${{ }}` expressions these use (==, !=, &&, ||, !) behave as in JavaScript for
 * these strings. A step that ran succeeded whenever its own condition held (steps.<id>.outcome == 'success' is that
 * step's `if`), and every cache missed (a step's outputs are "").
 */
function condition(list: string[], step: string): string {
  return (field(step, "if") ?? "true")
    .replace(/^\$\{\{|\}\}$/g, "")
    .replace(/steps\.([\w-]+)\.outcome == 'success'/g, (_, id: string) => `(${condition(list, list.find((s) => field(s, "id") === id) ?? "")})`)
    .replace(/cancelled\(\)/g, "false")
    .replace(/runner\.os/g, "'Windows'")
    .replace(/steps\.[\w-]+\.outputs\.[\w-]+/g, "''");
}
const evaluate = (body: string, github: Ctx) =>
  Boolean(new Function("github", `return (${body.replace(/([!=])=/g, "$1==")});`)(github));
const DEV: Ctx[] = [
  { event_name: "push", ref: "refs/heads/dev" },
  { event_name: "schedule", ref: "refs/heads/dev" },
];
const ELSEWHERE: Ctx[] = [
  { event_name: "pull_request", ref: "refs/pull/7/merge" },
  { event_name: "workflow_dispatch", ref: "refs/heads/issue-7-something" },
  // A release calls E2E: the caller's event and its tag.
  { event_name: "push", ref: "refs/tags/v1.17.6" },
  { event_name: "push", ref: "refs/heads/epic/x" },
];

describe.each(WORKFLOWS)("%s", (file) => {
  const list = steps(readFileSync(resolve(root, file), "utf8"));

  it("has no step that saves a cache on its own: actions/cache's post step, or setup-node's cache", () => {
    for (const s of list) {
      expect([field(s, "name"), field(s, "uses")?.split("@")[0]]).not.toEqual([field(s, "name"), "actions/cache"]);
      if (field(s, "uses")?.startsWith("actions/setup-node@")) expect([field(s, "name"), field(s, "cache")]).toEqual([field(s, "name"), undefined]);
    }
  });

  it("saves only in a run on dev: never in a pull request, a dispatched branch or a release's tag", () => {
    const saves = list.filter((s) => field(s, "uses")?.startsWith("actions/cache/save@"));
    if (RESTORE_ONLY.has(file)) return expect(saves.map((s) => field(s, "name"))).toEqual([]);
    expect(saves.length).toBeGreaterThan(0);
    for (const s of saves) {
      const body = condition(list, s);
      for (const c of ELSEWHERE) expect([field(s, "name"), c, evaluate(body, c)]).toEqual([field(s, "name"), c, false]);
      expect([field(s, "name"), DEV.some((c) => evaluate(body, c))]).toEqual([field(s, "name"), true]);
    }
  });

  it("saves each cache under the key it restored, so dev's entry is the one every run looks up", () => {
    for (const s of list.filter((x) => field(x, "uses")?.startsWith("actions/cache/save@"))) {
      const key = field(s, "key") ?? "";
      const id = key.match(/steps\.([\w-]+)\.outputs\.cache-primary-key/)?.[1];
      const restore = list.find((x) => (id ? field(x, "id") === id : field(x, "key") === key && x !== s)) ?? "";
      expect([field(s, "name"), field(restore, "uses")?.split("@")[0]]).toEqual([field(s, "name"), "actions/cache/restore"]);
      const paths = (x: string) => x.match(/^ +path: (\|\n(?: {12}.+\n?)+|.+)$/m)?.[1]?.trim();
      expect([field(s, "name"), paths(s)]).toEqual([field(s, "name"), paths(restore)]);
    }
  });
});
