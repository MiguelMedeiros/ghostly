// One wallet's seed (its support script's `ready`) as infra.mjs runs it: a child process, bounded in time. Each
// `docker exec` it makes is bounded already (chain.mjs), but a seed polls and retries many of them: one wallet whose
// service stopped answering held the whole seeding for 68 minutes, while every other one was ready in 83 s.
import { spawn as spawnChild } from "node:child_process";

/** How long one wallet's seed may run (each attempt) before it is stopped and counted as FAILED. */
export const SEED_DEADLINE_MS = 10 * 60_000;

/**
 * Runs `node <args>` and resolves with its exit code and everything it printed. A child still running after
 * `deadlineMs` is killed and resolves with code 1, its output, and a last line that says so: the caller retries it
 * as any failed seed.
 */
export function runSeed(args, { cwd, env, deadlineMs = SEED_DEADLINE_MS, spawn = spawnChild } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", late = false;
    const deadline = setTimeout(() => { late = true; child.kill("SIGKILL"); }, deadlineMs);
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => { output += String(error); });
    child.on("close", (code) => {
      clearTimeout(deadline);
      if (late) output += `\nstopped: still running after ${Math.round(deadlineMs / 1000)}s\n`;
      resolve({ code: late ? 1 : (code ?? 1), output });
    });
  });
}
