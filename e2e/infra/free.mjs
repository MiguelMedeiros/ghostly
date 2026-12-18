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
  const found = run("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Label "com.docker.compose.project.working_dir"}}'], { env, encoding: "utf8" });
  if (found.status !== 0) return [];
  return found.stdout.split("\n").filter(Boolean).map((line) => line.split("\t"))
    .filter(([, , , from]) => from !== dir)
    .map(([id, name, state, from]) => ({ id, name, state, running: !STOPPED.has(state), owner: (from && basename(from.replace(/\/e2e\/infra\/?$/, ""))) || "no checkout" }));
}

const listed = (stacks) => `${stacks.slice(0, 3).map((s) => `${s.name} (${s.state}, checkout ${s.owner})`).join(", ")}${stacks.length > 3 ? ` and ${stacks.length - 3} more` : ""}`;

/** The same containers (by ID: one made again under its name is another), each in the same state. */
const key = (stacks) => stacks.map((s) => `${s.id}\t${s.state}`).sort().join("\n");

/**
 * Waits, up to `timeoutMs`, until no other stack runs, then takes this checkout's own leftovers down (`down`, once),
 * then waits until no port is held. Returns null once there is room, or why it gave up. A stopped container whose
 * checkout still runs others is part of a live run (booting, a service restarted, a `down` under way), so this waits
 * for it; one whose checkout runs nothing, still the same on the next poll, is left behind, which no wait clears and
 * only its owner may remove, so this gives up then.
 */
export async function waitForRoom({ others, held, down, log, timeoutMs = 20 * 60_000, every = 15_000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const deadline = now() + timeoutMs;
  let downed = false, said = "", lastStopped = "";
  for (;;) {
    const stacks = others();
    const live = new Set(stacks.filter((s) => s.running).map((s) => s.owner));
    const stopped = stacks.filter((s) => !s.running && !live.has(s.owner));
    if (stopped.length && key(stopped) === lastStopped) {
      return `another checkout's ${PROJECT} containers are stopped, not removed: ${listed(stopped)}. `
        + `Their owner removes them from that checkout (npm run e2e:infra:down there), or, if that folder is gone, with docker compose -p ${PROJECT} down -v `
        + "from any copy of the repo: this run removes no other checkout's containers or volumes";
    }
    lastStopped = stopped.length ? key(stopped) : "";
    if (!stacks.length && !downed) { await down(); downed = true; }
    const ports = stacks.length ? [] : await held();
    if (!stacks.length && !ports.length) return null;
    const why = stacks.length ? `another ${PROJECT} stack runs: ${listed(stacks)}` : `127.0.0.1:${ports.join(",")} held by something else`;
    if (now() >= deadline) {
      const route = stacks.length ? ". It is that checkout's run: this one leaves it alone" : "";
      return `gave up after ${Math.round(timeoutMs / 60_000)} min waiting for room: ${why}${route}`;
    }
    if (why !== said) { log(`waiting (up to ${Math.round(timeoutMs / 60_000)} min): ${why}`); said = why; }
    await sleep(every);
  }
}
