// Whether this machine has room for `npm run e2e:full`'s own stack: no other checkout's ghostly-e2e containers, running
// or stopped (the project and container names are fixed, so `down -v` would remove them and their volumes under that
// checkout), and none of the ports the stack publishes held by anything else (`up` would fail at once: "address
// already in use").
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { basename } from "node:path";
import { PROJECT } from "./env.mjs";

/** Docker's states of a container nobody runs: it stays until someone removes it, however long this waits. */
const STOPPED = new Set(["created", "exited", "dead"]);

/** The ports of `ports` that cannot be listened on at `host` just now. */
export async function heldPorts(ports, host = "127.0.0.1") {
  const held = await Promise.all(ports.map((port) => new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(port));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(null)));
  })));
  return held.filter((port) => port !== null);
}

/**
 * The containers of PROJECT, running or not, started from another checkout than `dir` (Compose's working-dir label).
 * Each names its checkout by the folder alone (`owner`): what it says goes into logs, the path stays out.
 */
export function otherStacks(dir, { env = process.env, run = spawnSync } = {}) {
  const found = run("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", '{{.Names}}\t{{.State}}\t{{.Label "com.docker.compose.project.working_dir"}}'], { env, encoding: "utf8" });
  if (found.status !== 0) return [];
  return found.stdout.split("\n").filter(Boolean).map((line) => line.split("\t"))
    .filter(([, , from]) => from !== dir)
    .map(([name, state, from]) => ({ name, state, running: !STOPPED.has(state), owner: (from && basename(from.replace(/\/e2e\/infra\/?$/, ""))) || "no checkout" }));
}

const listed = (stacks) => `${stacks.slice(0, 3).map((s) => `${s.name} (${s.state}, checkout ${s.owner})`).join(", ")}${stacks.length > 3 ? ` and ${stacks.length - 3} more` : ""}`;

/**
 * Waits, up to `timeoutMs`, until no other stack runs, then takes this checkout's own leftovers down (`down`, once),
 * then waits until no port is held. Returns null once there is room, or why it gave up: at once while another
 * checkout's containers are stopped there, which no wait clears and only their owner may remove.
 */
export async function waitForRoom({ others, held, down, log, timeoutMs = 20 * 60_000, every = 15_000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const deadline = now() + timeoutMs;
  let downed = false, said = "";
  for (;;) {
    const stacks = others();
    const stopped = stacks.filter((s) => !s.running);
    if (stopped.length) {
      return `another checkout's ${PROJECT} containers are stopped, not removed: ${listed(stopped)}. `
        + "Their owner removes them from that checkout (npm run e2e:infra:down there): this run removes no other checkout's containers or volumes";
    }
    if (!stacks.length && !downed) { await down(); downed = true; }
    const ports = stacks.length ? [] : await held();
    if (!stacks.length && !ports.length) return null;
    const why = stacks.length ? `another ${PROJECT} stack runs: ${listed(stacks)}` : `127.0.0.1:${ports.join(",")} held by something else`;
    if (now() >= deadline) {
      const route = stacks.length ? ". It is that checkout's run: this one waits, and its owner stops it there (npm run e2e:infra:down) if it was left up" : "";
      return `gave up after ${Math.round(timeoutMs / 60_000)} min waiting for room: ${why}${route}`;
    }
    if (why !== said) { log(`waiting (up to ${Math.round(timeoutMs / 60_000)} min): ${why}`); said = why; }
    await sleep(every);
  }
}
