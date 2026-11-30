// covers: desktop.bundle-wiring
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../../..");
const TRANSLATE = "apps/ui/src/desktop/translate.ts";
/** What translate.ts asks of Rust, through its own `ask` around `invoke`. */
const TRANSLATE_COMMANDS = ["translate_texts", "translation_status", "translation_download", "translation_remove"];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => (statSync(join(dir, entry)).isDirectory() ? walk(join(dir, entry)) : [join(dir, entry)]));
}

/**
 * A copy of the check and the files it reads, in a repository of its own, with an apps/ui/dist/ whose one chunk holds
 * the text of every Desktop module the check reads but those `without` (so every string they name, and none of the
 * others'), and the boot guard's line. `edit` changes a copied file's text.
 */
function repo({ without = [], edit = {} }: { without?: string[]; edit?: Record<string, (text: string) => string> } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-desktop-bundle-"));
  dirs.push(dir);
  const own = ["apps/ui/src/main.tsx", "packages/browser/src/platform/desktopSqliteStorage.ts", ...walk(join(ROOT, "apps/ui/src/desktop")).map((path) => path.slice(ROOT.length + 1))];
  for (const file of ["tools/scripts/check-desktop-bundle.mjs", "packages/browser/vite-plugin.ts", "apps/desktop/capabilities/default.json", "apps/desktop/capabilities/app.json", ...own]) {
    cpSync(join(ROOT, file), join(dir, file));
  }
  for (const [file, change] of Object.entries(edit)) writeFileSync(join(dir, file), change(readFileSync(join(dir, file), "utf8")));
  const bundle = own.filter((file) => !without.includes(file)).map((file) => readFileSync(join(dir, file), "utf8"));
  mkdirSync(join(dir, "apps/ui/dist/assets"), { recursive: true });
  writeFileSync(join(dir, "apps/ui/dist/assets/index.js"), [...bundle, '"No platform host registered: call registerPlatformHost() before mounting the UI"'].join("\n"));
  return dir;
}

const check = (dir: string, env: Record<string, string> = {}) => {
  const { VITE_TRANSLATE: _, ...rest } = process.env;
  const run = spawnSync(process.execPath, [join(dir, "tools/scripts/check-desktop-bundle.mjs")], { encoding: "utf8", env: { ...rest, ...env } });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
};

it("passes on a bundle that holds what every Desktop module asks of Rust", () => {
  expect(check(repo(), { VITE_TRANSLATE: "1" })).toMatchObject({ status: 0 });
});

it("with VITE_TRANSLATE=1, as the build had it, a bundle without translate.ts's commands fails and names them", () => {
  const { status, output } = check(repo({ without: [TRANSLATE] }), { VITE_TRANSLATE: "1" });
  expect(status).toBe(1);
  for (const command of TRANSLATE_COMMANDS) expect(output).toContain(`"${command}", from ${TRANSLATE}, is not in the built app.`);
});

it("without the flag, translate.ts's commands are not asked of the bundle", () => {
  expect(check(repo({ without: [TRANSLATE] }))).toMatchObject({ status: 0 });
});

it("a module behind a build flag in which it finds no command fails, flag on or off: the check would ask nothing of it", () => {
  const silent = { [TRANSLATE]: (text: string) => text.replace(/\bask(<[^>]*>)?\("/g, 'request$1("') };
  for (const env of [{ VITE_TRANSLATE: "1" }, {}]) {
    const { status, output } = check(repo({ edit: silent }), env);
    expect(status, JSON.stringify(env)).toBe(1);
    expect(output).toContain(`${TRANSLATE} is behind VITE_TRANSLATE, and the check finds no command of it`);
  }
});
