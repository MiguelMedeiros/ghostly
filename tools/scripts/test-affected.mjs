#!/usr/bin/env node
// Run only the checks a change can affect, with few workers, so parallel sessions do not starve each other.
// CI runs everything once a pull request leaves draft (a draft gets this, unit tests only); run it locally before pushing.
//
//   npm run test:affected                        # vs origin/dev: unit, lint, typecheck, Rust; e2e only with a port
//   npm run test:affected -- --port 50310        # also build the web app, serve it on 50310, run the e2e picked
//   E2E_WEB_URL=http://localhost:50310 npm run test:affected   # e2e against a build you serve yourself
//   npm run test:affected -- --list              # print what would run, run nothing
//   npm run test:affected -- --base HEAD~3       # diff against another base
//   npm run test:affected -- --files a.ts b.tsx  # these files instead of the diff
//   npm run test:affected -- --no-e2e --no-rust  # leave those out (also --no-lint, --no-typecheck)
//   npm run test:affected -- --no-stack          # @gated tests: .env.e2e as it is, the shared stack not asked
//   npm run test:affected -- --unit-group 3/4    # only CI draft runner 3's unit tests (cli half 1/2)
//   npm run test:affected -- --integration       # also the integration tests the change reaches (real peers, daemons,
//                                                # a DHT: tools/scripts/integration-tests.json, CI's Integration tests job)
//
// JOBS (default 2): vitest workers, cargo test threads. E2E_WORKERS (default 2): Playwright workers.
// What is picked and why: tools/scripts/affected/select.mjs. The e2e mapping is e2e/features.json "paths".
// @gated tests picked: the shared stack on "one" is checked and joined first (tools/scripts/affected/stack.mjs).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_PORTS, REMOTE, VARIABLES } from "../../e2e/infra/env.mjs";
import { codeFiles as repoCode, knownFiles, workspacePackages } from "./affected/files.mjs";
import { draftUnitJob, integrationReached, plan as makePlan, parseUnitGroup, UNIT_START_SECONDS, unitLoads, unitPartsOf } from "./affected/select.mjs";
import { COMMANDS, SHARED, blanked, envTarget, gatedTests, stackDecision, statusWhy } from "./affected/stack.mjs";
import { duration } from "./affected/summary.mjs";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
// --help: the comment block at the top of this file, whatever its length.
const usage = () => {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
  return lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n");
};
if (flag("--help") || flag("-h")) {
  console.log(usage());
  process.exit(0);
}
// An argument it does not take is refused before anything runs: a mistyped --list or --no-e2e, or a path without
// --files, would otherwise be dropped and start the full run.
const FLAGS = ["--list", "--no-e2e", "--no-rust", "--no-lint", "--no-typecheck", "--no-stack", "--integration"];
const OPTIONS = ["--base", "--port", "--unit-group"];
const unknown = [];
for (let i = 0; i < argv.length; i++) {
  if (OPTIONS.includes(argv[i])) i++;
  else if (argv[i] === "--files") while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) i++;
  else if (!FLAGS.includes(argv[i])) unknown.push(argv[i]);
}
if (unknown.length) {
  console.error(`test:affected does not take ${unknown.join(" ")}\n\n${usage()}`);
  process.exit(2);
}
// `npm run test:affected --list`, without the `--`: npm keeps the flag for itself (npm_config_list=true, `--no-e2e` as
// npm_config_e2e="") and passes none, so the full run would start. An option's value still arrives, refused above.
const kept = FLAGS.filter((f) => process.env[`npm_config_${f.replace(/^--(no-)?/, "").replaceAll("-", "_")}`] !== undefined);
if (kept.length) {
  console.error(`npm kept ${kept.join(" ")} for itself: put a -- before the script's arguments (npm run test:affected -- ${kept.join(" ")})`);
  process.exit(2);
}

const JOBS = Math.max(1, Number(process.env.JOBS) || 2);
const E2E_WORKERS = Math.max(1, Number(process.env.E2E_WORKERS) || 2);
const base = option("--base") ?? "origin/dev";
const list = flag("--list");
const noE2e = flag("--no-e2e");
const noRust = flag("--no-rust");
// CI's draft tier (ci.yml, affected-tests) runs the whole lint and typecheck in a job of its own.
const noLint = flag("--no-lint");
const noTypecheck = flag("--no-typecheck");
const noStack = flag("--no-stack");
const port = option("--port") ?? process.env.E2E_WEB_PORT;
// A mistyped port would only show at the e2e step, after the unit tests, lint, typecheck and the web build.
if (port && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
  console.error(`${flag("--port") ? `--port ${port}` : `E2E_WEB_PORT=${port}`}: give a port number from 1 to 65535 (e.g. --port 50310)`);
  process.exit(2);
}
const webUrl = process.env.E2E_WEB_URL;
// --unit-group <i>/<n>: only the unit projects of group i of n (CI's draft tier runs one group per runner; select.mjs
// UNIT_ALONE says which project goes where, UNIT_HALVED which run in two halves, `vitest --shard`, in two groups: the
// cli always, the ui when its run is predicted long, its second half on the group predicted lightest).
// Lint, typecheck, Rust and e2e are as without it.
const unitGroupText = flag("--unit-group") ? option("--unit-group") ?? "" : null;
const unitGroup = unitGroupText === null ? null : parseUnitGroup(unitGroupText);
if (unitGroupText !== null && !unitGroup) {
  console.error(`--unit-group ${unitGroupText}: give <i>/<n>, 1 ≤ i ≤ n (e.g. --unit-group 2/4)`);
  process.exit(2);
}
/** This group's part of a unit project: { shard } (null: all of it), or null when only other groups run it. */
const partHere = (u) => (unitGroup === null ? { shard: null } : unitPartsOf(u.name, unitGroup.count, p.unit).find((part) => part.group === unitGroup.index) ?? null);
// One nothing reaches is skipped in every group: "group N runs it" would send the reader to a group that skips it too.
const otherGroup = (u) => u.mode !== "skip" && partHere(u) === null;
/** Where the other halves of a halved project run, for the plan's line: "; group 4 runs 2/2". */
const otherParts = (u) => (unitGroup === null ? "" : unitPartsOf(u.name, unitGroup.count, p.unit).filter((part) => part.group !== unitGroup.index && part.shard).map((part) => `; group ${part.group} runs ${part.shard}`).join(""));
/** Where a project this group leaves out runs: "group 2 runs it", or "groups 3 and 4 run it in halves". */
const runsIt = (u) => {
  const parts = unitPartsOf(u.name, unitGroup.count, p.unit);
  return parts.length === 1 ? `group ${parts[0].group} runs it` : `groups ${parts.map((part) => part.group).join(" and ")} run it in halves`;
};

const git = (...args) => {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
};

// ---------- what changed ----------
let mergeBase = null;
function changedFiles() {
  const i = argv.indexOf("--files");
  if (i >= 0) {
    const files = [];
    for (const a of argv.slice(i + 1)) { if (a.startsWith("--")) break; files.push(a); }
    return { from: `--files (${files.length})`, files };
  }
  mergeBase = git("merge-base", base, "HEAD").trim();
  // Committed since the base, staged, unstaged and untracked: what the push would carry once it is committed.
  // -z: each name as it is, NUL after it. Without it git quotes a name with a byte above 0x7f, a `"`, a `\` or a
  // control character ("caf\303\251.ts"), which is no file on disk, so it read as deleted and selected nothing.
  const tracked = git("diff", "-z", "--name-only", "--no-renames", mergeBase).split("\0");
  const untracked = git("ls-files", "-z", "--others", "--exclude-standard").split("\0");
  return { from: `${base} (merge base ${mergeBase.slice(0, 8)}) + working tree`, files: [...tracked, ...untracked] };
}
const IGNORED = [/^notes-local\//, /(^|\/)tsconfig\.tsbuildinfo$/];
const { from, files: rawFiles } = changedFiles();
const changed = [...new Set(rawFiles.map((f) => f.trim()).filter(Boolean))]
  .filter((p) => !IGNORED.some((re) => re.test(p)))
  .sort()
  .map((path) => ({ path, exists: existsSync(join(ROOT, path)), scriptsOnly: scriptsOnly(path) }));

/** A package.json whose "scripts" alone changed since the merge base (with --files there is no base: false). */
function scriptsOnly(path) {
  if (!mergeBase || !/(^|\/)package\.json$/.test(path) || !existsSync(join(ROOT, path))) return false;
  try {
    const strip = (text) => JSON.stringify({ ...JSON.parse(text), scripts: undefined });
    return strip(git("show", `${mergeBase}:${path}`)) === strip(readFileSync(join(ROOT, path), "utf8"));
  } catch {
    return false;
  }
}

/** path → text of every TypeScript/JavaScript file under these directories. */
function sources(...dirs) {
  const out = {};
  const walk = (dir) => {
    if (!existsSync(join(ROOT, dir))) return;
    for (const name of readdirSync(join(ROOT, dir))) {
      if (["node_modules", "dist", "dist-e2e", "coverage", ".next", "target"].includes(name)) continue;
      const path = `${dir}/${name}`;
      if (statSync(join(ROOT, path)).isDirectory()) walk(path);
      else if (/\.[cm]?[jt]sx?$/.test(name)) out[path.split(sep).join("/")] = readFileSync(join(ROOT, path), "utf8");
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
}
const inventory = JSON.parse(readFileSync(join(ROOT, "e2e/features.json"), "utf8"));
const e2eFiles = sources("e2e");
// Tests import across workspaces by relative path (packages/browser/test → apps/ui/src/, → native/transports/) and by
// package name (@ghostly/iroh-web), so the plan reads every file git knows and the workspaces' exports
// (tools/scripts/affected/files.mjs).
const known = knownFiles(ROOT);
const codeFiles = { ...repoCode(ROOT, known), ...e2eFiles };
const packages = workspacePackages(ROOT, known);
// The package tests that start real peers, daemons or a DHT: named, and left to CI's Integration tests job unless
// --integration (the unit runs below set GHOSTLY_INTEGRATION, tools/vitest.shared.ts).
const integration = flag("--integration");
const integrationList = JSON.parse(readFileSync(join(ROOT, "tools/scripts/integration-tests.json"), "utf8")).map((entry) => entry.file);
// The seconds CI took per test file, for each run's estimate (--unit-group cuts a long UI run in halves by it): a file
// this run leaves out takes none.
const recorded = JSON.parse(readFileSync(join(ROOT, "tools/scripts/test-durations.json"), "utf8"));
const seconds = integration ? recorded : { ...recorded, ...Object.fromEntries(integrationList.map((f) => [f, 0])) };
const p = makePlan({ changed, inventory, e2eFiles, codeFiles, packages, seconds });

// ---------- the plan, printed ----------
const skipped = [];
const short = (xs, n = 8) => (xs.length <= n ? xs.join(", ") : `${xs.slice(0, n).join(", ")} … (+${xs.length - n})`);
console.log(`test:affected — ${changed.length} changed file(s) from ${from}`);
for (const c of changed.slice(0, 40)) console.log(`  ${c.exists ? " " : "-"} ${c.path}`);
if (changed.length > 40) console.log(`  … and ${changed.length - 40} more`);
for (const s of p.scriptsOnly) console.log(`\nnote: only the "scripts" of ${s} changed: nothing here tests a script, so run the ones you changed yourself`);
console.log(`\nworkers: vitest ${JOBS} (JOBS), playwright ${E2E_WORKERS} (E2E_WORKERS)\n`);

console.log(`unit (vitest)${unitGroup ? `: group ${unitGroup.index} of ${unitGroup.count} (--unit-group)` : ""}`);
// Padded to the longest project name ("android kotlin"), so every reason starts in one column.
const nameWidth = Math.max(9, ...p.unit.map((u) => u.name.length));
for (const u of p.unit) {
  if (otherGroup(u)) console.log(`  ${"other".padEnd(7)} ${u.name.padEnd(nameWidth)} ${runsIt(u)} (${u.mode}: ${u.reason})`);
  else console.log(`  ${u.mode.padEnd(7)} ${u.name.padEnd(nameWidth)} ${u.mode !== "skip" && partHere(u).shard ? `half ${partHere(u).shard} (vitest --shard${otherParts(u)}): ` : ""}${u.reason}`);
  const reached = otherGroup(u) ? [] : integrationReached(u, integrationList, codeFiles, packages);
  if (reached.length) console.log(`  ${"integ".padEnd(7)} ${u.name.padEnd(nameWidth)} ${reached.length} integration test file(s) it reaches, ${integration ? "run with it (--integration)" : "not run (CI's Integration tests job runs them; --integration runs them here)"}: ${short(reached.map((f) => f.split("/").pop()), 6)}`);
  if (reached.length && !integration) skipped.push(`integration ${u.name}: ${reached.length} file(s) the change reaches (--integration runs them)`);
}
// What each group is predicted to take (the recorded seconds of the tests its runs reach): where a long UI run's halves go.
if (unitGroup) console.log(`  ${"groups".padEnd(7)} predicted ${unitLoads(p.unit, unitGroup.count).map((s, i) => `${i + 1}/${unitGroup.count} ${Math.round(s)} s`).join(", ")} (recorded seconds of the tests each reaches, ${UNIT_START_SECONDS} s a Vitest start)`);
console.log("lint (eslint)");
if (noLint && p.lint.mode !== "skip") console.log(`  ${"off".padEnd(7)} --no-lint`);
else console.log(`  ${p.lint.mode.padEnd(7)} ${p.lint.reason}${p.lint.files ? `: ${short(p.lint.files)}` : ""}`);
console.log("typecheck (tsc)");
for (const t of p.typecheck) console.log(`  ${(noTypecheck && t.mode !== "skip" ? "off" : t.mode).padEnd(7)} ${t.name.padEnd(18)} ${noTypecheck && t.mode !== "skip" ? "--no-typecheck" : t.reason}`);
console.log("rust (cargo)");
for (const r of p.rust) console.log(`  ${(noRust && r.mode === "run" ? "off" : r.mode).padEnd(7)} ${r.name.padEnd(9)} ${noRust && r.mode === "run" ? "--no-rust" : r.reason}`);
console.log("e2e (playwright)");
const e2eSelected = p.e2e.mode === "whole" ? p.e2e.specs : [...p.e2e.wholeSpecs ?? [], ...p.e2e.taggedSpecs ?? []];
if (p.e2e.mode === "whole") {
  console.log(`  whole   every web and extension spec (${p.e2e.specs.length}), because:`);
  for (const r of p.e2e.reasons) console.log(`            ${r}`);
} else if (p.e2e.mode === "skip") {
  console.log(`  skip    ${p.e2e.reasons.join("; ")}`);
} else {
  for (const r of p.e2e.reasons) console.log(`            ${r}`);
  if (p.e2e.wholeSpecs.length) console.log(`  whole   ${p.e2e.wholeSpecs.length} spec(s): ${short(p.e2e.wholeSpecs, 20)}`);
  if (p.e2e.taggedSpecs.length) console.log(`  tagged  ${p.e2e.features.length} feature(s) in ${p.e2e.taggedSpecs.length} spec(s): ${short(p.e2e.taggedSpecs, 20)}`);
  if (p.e2e.features.length) console.log(`            features: ${short(p.e2e.features, 30)}`);
  if (p.e2e.featuresWithoutE2e.length) console.log(`            no e2e test tagged for: ${short(p.e2e.featuresWithoutE2e, 12)}`);
}
if (p.e2e.none?.length) console.log(`            reaches no spec: ${short(p.e2e.none)}`);
if (p.e2e.desktop?.length) console.log(`  note    Desktop (e2e/desktop) is touched by ${short(p.e2e.desktop, 4)}: it runs on Linux only (npm run tauri -- build --debug --no-bundle && npm run test:e2e:desktop); CI's E2E workflow runs it`);
const e2eWanted = !noE2e && p.e2e.mode !== "skip" && e2eSelected.length > 0;
const e2eTarget = webUrl ? `E2E_WEB_URL=${webUrl}` : port ? `a fresh build served on port ${port}` : null;
if (noE2e && p.e2e.mode !== "skip") console.log("  off     --no-e2e");
else if (e2eWanted && !e2eTarget) console.log("  off     no --port <n> (or E2E_WEB_PORT / E2E_WEB_URL) given: pass one from your session's port range to run these");
else if (e2eWanted) console.log(`  target  ${e2eTarget}`);

// ---------- @gated tests and the shared stack ----------
const ENV_FILE = join(ROOT, ".env.e2e");
const envNow = () => envTarget(existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : null);
/** What `.env.e2e` holds (DOCKER_HOST aside: the shell's Docker is not the suite's to blank). */
const STACK_VARIABLES = [...Object.keys(VARIABLES).filter((n) => !HARNESS_PORTS.includes(n)), ...Object.keys(REMOTE).filter((n) => n !== "DOCKER_HOST")];
const gated = gatedTests(p.e2e, e2eFiles, Object.keys(VARIABLES).filter((n) => n.startsWith("GHOSTLY_")));
const e2eRuns = e2eWanted && Boolean(e2eTarget) && !list;
/** `node e2e/infra/infra.mjs <command> --host one`, quietly: the exit code and what it printed. */
function infra(command) {
  const r = spawnSync(process.execPath, ["e2e/infra/infra.mjs", command, "--host", SHARED.name], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
  return { code: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}` };
}
let stack = { use: false, blank: false, lines: [] };
if (!noE2e && gated.stackTests + gated.otherTests) {
  console.log("gated (@gated)");
  const specs = (xs) => short(xs.map((g) => `${g.spec.replace(/^e2e\//, "")}${g.tests > 1 ? ` ×${g.tests}` : ""}`), 6);
  if (gated.stackTests) console.log(`  stack   ${gated.stackTests} test(s) need the e2e stack: ${specs(gated.stack)}`);
  if (gated.otherTests) console.log(`  other   ${gated.otherTests} test(s) wait on something the stack does not provide, and skip unless it is set: ${specs(gated.other)}`);
  if (gated.stackTests && noStack) {
    console.log(`            --no-stack: .env.e2e as it is (${envNow() === "none" ? "none: they skip" : `points at ${envNow() === "local" ? "this machine" : envNow()}`})`);
  } else if (gated.stackTests) {
    let check = "unchecked";
    let why;
    // --list stays read-only: `check` uses the connection this machine already has and opens none. A run asks
    // `status`, which opens the connection and the port forwards `use` needs anyway. Neither starts a stack.
    if (list || e2eRuns) {
      const { code, output } = infra(list ? "check" : "status");
      check = code === 0 ? "answers" : list && code === 3 ? "unchecked" : "silent";
      why = code === 0 ? undefined : list && code === 3 ? `--list opens no connection to ${SHARED.name}, and none runs` : statusWhy(output);
    } else why = "the e2e does not run";
    stack = stackDecision({ tests: gated.stackTests, env: envNow(), check, why, list });
    for (const line of stack.lines) console.log(`            ${line}`);
  }
}

if (list) process.exit(0);

// ---------- running ----------
const results = [];
function run(label, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    console.log(`\n▶ ${label}\n  $ ${[cmd, ...args].map((a) => (/[\s|()?*]/.test(a) ? JSON.stringify(a) : a)).join(" ")}${opts.cwd && opts.cwd !== ROOT ? `   (in ${opts.cwd.slice(ROOT.length + 1)})` : ""}`);
    const child = spawn(cmd, args, { cwd: opts.cwd ?? ROOT, stdio: "inherit", env: { ...process.env, ...opts.env } });
    child.on("close", (code) => {
      const seconds = (Date.now() - start) / 1000;
      results.push({ label, ok: code === 0, seconds });
      resolve(code === 0);
    });
  });
}
const started = Date.now();

// unit
for (const u of p.unit) {
  if (otherGroup(u)) { skipped.push(`unit ${u.name}: ${runsIt(u)} (--unit-group ${unitGroup.index}/${unitGroup.count})`); continue; }
  if (u.mode === "skip") { skipped.push(`unit ${u.name}: ${u.reason}`); continue; }
  const cwd = join(ROOT, u.cwd);
  const { shard } = partHere(u);
  const common = [...u.args, `--maxWorkers=${JOBS}`, "--passWithNoTests", ...(shard ? [`--shard=${shard}`] : [])];
  const half = shard ? `, half ${shard}` : "";
  const env = { GHOSTLY_INTEGRATION: integration ? "1" : "0" };
  const ok = u.mode === "whole"
    ? await run(`unit ${u.name} (whole: ${u.reason}${half})`, "npx", ["vitest", "run", ...common], { cwd, env })
    : await run(`unit ${u.name} (related${half})`, "npx", ["vitest", "related", ...u.files.map((f) => join(ROOT, f)), "--run", ...common], { cwd, env });
  // CI Success can only say that one of the groups failed: the group's job says which project.
  if (!ok && unitGroup && process.env.GITHUB_ACTIONS === "true") console.log(`::error::${draftUnitJob(unitGroup)}: unit ${u.name}${shard ? ` (half ${shard})` : ""} failed`);
}

// lint
if (noLint) skipped.push("lint: --no-lint");
else if (p.lint.mode === "whole") await run(`lint (whole: ${p.lint.reason})`, "npm", ["run", "lint"]);
else if (p.lint.mode === "files") await run("lint (changed files)", "npx", ["eslint", "--no-warn-ignored", ...p.lint.files]);
else skipped.push(`lint: ${p.lint.reason}`);

// typecheck: one tsc at a time; each is a single process
for (const t of p.typecheck) {
  if (t.mode === "skip") { skipped.push(`typecheck ${t.name}: ${t.reason}`); continue; }
  if (noTypecheck) { skipped.push(`typecheck ${t.name}: --no-typecheck`); continue; }
  await run(`typecheck ${t.name}`, t.cmd[0], t.cmd.slice(1));
}

// Rust
for (const r of p.rust) {
  if (r.mode === "skip") { skipped.push(`rust ${r.name}: ${r.reason}`); continue; }
  if (noRust) { skipped.push(`rust ${r.name}: --no-rust`); continue; }
  const cargoJobs = String(Math.max(2, JOBS * 2));
  if (r.name === "desktop") {
    mkdirSync(join(ROOT, "apps/desktop/native-runtime"), { recursive: true });
    await run("rust desktop fmt", "cargo", ["fmt", "--manifest-path", "apps/desktop/Cargo.toml", "--", "--check"]);
    await run("rust desktop clippy", "cargo", ["clippy", "-j", cargoJobs, "--manifest-path", "apps/desktop/Cargo.toml", "--", "-D", "warnings"]);
    await run("rust desktop test", "cargo", ["test", "-j", cargoJobs, "--manifest-path", "apps/desktop/Cargo.toml", "--", `--test-threads=${JOBS}`]);
    await run("rust native/transports test", "cargo", ["test", "-j", cargoJobs, "--manifest-path", "native/transports/Cargo.toml", "--", `--test-threads=${JOBS}`]);
  }
}

// e2e
if (!e2eWanted || !e2eTarget) {
  if (p.e2e.mode === "skip") skipped.push(`e2e: ${p.e2e.reasons.join("; ")}`);
  else skipped.push(`e2e: ${noE2e ? "--no-e2e" : "no --port / E2E_WEB_URL given"} (${e2eSelected.length} spec(s) would run)`);
} else {
  await runE2e();
}

async function waitFor(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function runE2e() {
  const needsExt = e2eSelected.some((s) => s.startsWith("e2e/extension/"));
  let url = webUrl;
  let preview = null;
  // The suite's build: the local OIDC issuer, the SDK example's adapters and a services host on this port, so a
  // contact's shared app opens on `<label>.localhost` (see e2e/playwright.config.ts).
  const issuer = /OIDC_TEST_ISSUER\s*=.*?"([^"]+)"/.exec(readFileSync(join(ROOT, "e2e/support/oidcIssuer.ts"), "utf8"))?.[1];
  const suiteEnv = { VITE_OIDC_TEST_ISSUER: process.env.E2E_OIDC_ISSUER ?? issuer, VITE_ATPROTO_TEST_PLC: "https://plc.ghostly.test", GHOSTLY_PLUGINS: "packages/sdk/examples/adapter/src/index.ts", VITE_APPS_TEST: "1",
    VITE_SERVICES_HOST: `http://*.localhost:${port}`, VITE_SERVICES_APP_ORIGIN: `http://localhost:${port}` };
  // Extension specs pair with the web app too (interop), so a build is served whatever was picked.
  if (!url) {
    // Something already answering there is another session's build: testing it would test the wrong app.
    if (await fetch(`http://localhost:${port}`).then(() => true, () => false)) {
      results.push({ label: `e2e: port ${port} is taken by another server; pick a free one in your range`, ok: false, seconds: 0 });
      return;
    }
    if (!(await run("e2e: build the web app", "npm", ["run", "build:web"], { env: suiteEnv }))) return;
    url = `http://localhost:${port}`;
    console.log(`\n▶ e2e: serve apps/web/dist on ${url}`);
    preview = spawn("npx", ["vite", "preview", "apps/web", "--port", String(port), "--strictPort"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"], detached: true });
    if (!(await waitFor(url, 60_000))) {
      results.push({ label: `e2e: serve on port ${port}`, ok: false, seconds: 60 });
      try { process.kill(-preview.pid); } catch { /* gone */ }
      return;
    }
  }
  const stop = () => { if (preview) { try { process.kill(-preview.pid); } catch { /* gone */ } preview = null; } };
  process.on("SIGINT", () => { stop(); process.exit(130); });
  try {
    if (needsExt && !(await run("e2e: build the extension", "npm", ["run", "build:extension"]))) return;
    if (stack.use) await joinStack();
    // A stack .env.e2e names that does not answer: its variables go empty, so the gated tests skip.
    const env = { E2E_WEB_URL: url, E2E_WORKERS: String(E2E_WORKERS), ...(stack.blank ? blanked(STACK_VARIABLES) : {}) };
    const pw = ["playwright", "test", "-c", "e2e/playwright.config.ts", `--workers=${E2E_WORKERS}`];
    if (p.e2e.mode === "whole") {
      await run(`e2e: every web and extension spec (${p.e2e.specs.length})`, "npx", [...pw, "--project=web", "--project=extension"], { env });
    } else {
      if (p.e2e.wholeSpecs.length) await run(`e2e: ${p.e2e.wholeSpecs.length} changed or helper-reached spec(s)`, "npx", [...pw, ...p.e2e.wholeSpecs], { env });
      if (p.e2e.taggedSpecs.length) await run(`e2e: tests tagged with ${p.e2e.features.length} affected feature(s)`, "npx", [...pw, ...p.e2e.taggedSpecs, "--grep", p.e2e.grep], { env });
    }
  } finally {
    stop();
  }
}

/** `npm run e2e:infra:use -- --host one`: port forwards and .env.e2e. It never starts a stack. */
async function joinStack() {
  console.log(`\n▶ e2e: join the shared stack on ${SHARED.name}\n  $ ${COMMANDS.use}`);
  const start = Date.now();
  const joined = spawnSync("npm", ["run", "e2e:infra:use", "--", "--host", SHARED.name], { cwd: ROOT, stdio: "inherit" }).status === 0 && envNow() === SHARED.host;
  if (joined) {
    results.push({ label: `e2e: joined the shared stack on ${SHARED.name}`, ok: true, seconds: (Date.now() - start) / 1000 });
    stack = stackDecision({ tests: gated.stackTests, env: envNow(), check: "answers" });
    return;
  }
  stack = stackDecision({ tests: gated.stackTests, env: envNow(), check: "unjoined", why: `${COMMANDS.use} failed, see above` });
  for (const line of stack.lines) console.log(`  ${line}`);
  skipped.push(`gated: ${stack.lines[0]}`);
}

// ---------- the summary ----------
console.log(`\n── test:affected summary (${duration((Date.now() - started) / 1000)}) ──`);
for (const r of results) console.log(`  ${r.ok ? "✓" : "✗"} ${r.label}  ${duration(r.seconds)}`);
for (const s of skipped) console.log(`  · skipped ${s}`);
if (e2eRuns && stack.lines.length && !skipped.some((s) => s.startsWith("gated:"))) console.log(`  · gated: ${stack.lines[0]}`);
const failed = results.filter((r) => !r.ok);
// In CI this is the draft tier's job (ci.yml, affected-tests): the full suite waits for the pull request to leave draft.
const full = process.env.GITHUB_ACTIONS === "true" ? "Leaving draft runs the full suite." : "CI runs the full suite once the pull request leaves draft.";
const verdict = failed.length ? `${failed.length} step(s) failed.` : results.length ? "All affected checks passed." : "Nothing ran: every step was skipped (see above).";
console.log(`\n${verdict} ${full}`);
process.exit(failed.length ? 1 : 0);
