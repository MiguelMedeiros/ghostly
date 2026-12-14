#!/usr/bin/env node
// `npm run typecheck`: every tsc program of TYPECHECKS (tools/scripts/affected/select.mjs, the list test:affected
// types a change against), up to --jobs at a time, the longest first. Each one's output is printed whole as it ends;
// the exit code is 1 when any failed.
//
// Each tsc is one thread. One after another they took 144 s of CI's lint job on a 4-core runner, eslint on one core
// beside them and two cores idle; three at a time the longest (the root tsconfig, ~2.3 GB at its peak) sets the
// length. The default is the cores but one, at most 3; --jobs 1 runs them in a row.
//
// --build-info <dir>: each tsc runs --incremental and keeps its .tsbuildinfo in <dir> (CI restores dev's): with it
// warm, tsc reads again only what changed and what depends on it (cli: 16.8 s cold, 4.4 s warm).
//
//   node tools/scripts/typecheck.mjs [--jobs <n>] [--build-info <dir>]
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TYPECHECKS } from "./affected/select.mjs";

const root = resolve(import.meta.dirname, "../..");

/**
 * Runs `checks` ({ name, cmd, seconds }), at most `jobs` at once, by `seconds` longest first, and resolves each
 * one's result in the order given. `log` gets each one's header and output once it ended.
 */
export function runChecks(checks, { jobs, cwd = root, log = console.log }) {
  const queue = [...checks].sort((a, b) => b.seconds - a.seconds);
  const results = new Map();
  const one = (check) => new Promise((done) => {
    const started = Date.now();
    let output = "";
    log(`▶ ${check.name} started`);
    const child = spawn(check.cmd[0], check.cmd.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });
    const end = (code, error) => {
      const seconds = (Date.now() - started) / 1000;
      const ok = code === 0;
      log(`${check.name}: ${ok ? "passed" : "failed"} in ${seconds.toFixed(1)} s ($ ${check.cmd.join(" ")})${output ? `\n${output.trimEnd()}` : ""}${error ? `\n${error.message}` : ""}`);
      results.set(check, { name: check.name, ok, seconds });
      done();
    };
    child.on("error", (error) => end(1, error));
    child.on("close", (code) => end(code));
  });
  const lane = async () => { for (let check = queue.shift(); check; check = queue.shift()) await one(check); };
  return Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, checks.length)) }, lane)).then(() => checks.map((c) => results.get(c)));
}

/** `checks` with each tsc incremental, its build info in `dir` under a file of its own name ("ui (root tsconfig)" → ui-root-tsconfig.tsbuildinfo). */
export function withBuildInfo(checks, dir) {
  return checks.map((check) => {
    const file = `${check.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.tsbuildinfo`;
    return { ...check, cmd: [...check.cmd, "--incremental", "--tsBuildInfoFile", join(dir, file)] };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const at = process.argv.indexOf("--jobs");
  const jobs = at < 0 ? Math.max(1, Math.min(3, availableParallelism() - 1)) : Number(process.argv[at + 1]);
  const infoAt = process.argv.indexOf("--build-info");
  const info = infoAt < 0 ? null : process.argv[infoAt + 1];
  if (!Number.isInteger(jobs) || jobs < 1 || info === undefined || info?.startsWith("-")) {
    console.error("usage: node tools/scripts/typecheck.mjs [--jobs <n>] [--build-info <dir>], n a whole number of at least 1");
    process.exit(2);
  }
  const started = Date.now();
  const results = await runChecks(info ? withBuildInfo(TYPECHECKS, resolve(info)) : TYPECHECKS, { jobs });
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  console.log(`\ntypecheck: ${results.length - failed.length} of ${results.length} passed in ${((Date.now() - started) / 1000).toFixed(1)} s, ${jobs} at a time${failed.length ? `; failed: ${failed.join(", ")}` : ""}`);
  process.exit(failed.length ? 1 : 0);
}
