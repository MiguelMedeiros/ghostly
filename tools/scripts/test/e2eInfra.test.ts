import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";

/** A service's lines in e2e/infra/docker-compose.yml, up to the next service (read as text: no YAML parser here). */
function service(name: string): string {
  const lines = readFileSync(resolve(import.meta.dirname, "../../../e2e/infra/docker-compose.yml"), "utf8").split("\n");
  const start = lines.indexOf(`  ${name}:`);
  expect(start, `no service ${name}`).toBeGreaterThan(-1);
  const end = lines.findIndex((line, i) => i > start && /^ {2}[a-z0-9-]+:$|^\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

describe("the e2e stack (e2e/infra)", () => {
  it("Anvil's memory stays bounded while the stack stays up, and it comes back if it dies", () => {
    const anvil = service("anvil");
    // A count of states, not the bare flag: that keeps the newest state alone, and a read of "latest" a block overtakes fails.
    expect(anvil).toMatch(/"--prune-history", "\d+"/);
    expect(anvil).toMatch(/^ {4}restart: on-failure$/m);
  });
});

describe("room for e2e:full's own stack (e2e/infra/free.mjs)", () => {
  /** A clock the waits move on: each sleep advances it, nothing really waits. */
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  }

  it("waits while another checkout's stack runs, never taking it down, then downs its own and waits for the ports", async () => {
    const { waitForRoom } = await import("../../../e2e/infra/free.mjs");
    const time = clock(), said: string[] = [], events: string[] = [];
    // Another checkout's stack for a minute, then its ports for half a minute more (Docker letting go of them).
    const others = () => (time.now() < 60_000 ? [{ name: "ghostly-e2e-arkd", state: "running", running: true, owner: "other" }] : []);
    const held = async () => (time.now() < 90_000 ? [47010] : []);
    const down = () => { events.push(`down at ${time.now() / 1000}s`); };
    expect(await waitForRoom({ others, held, down, log: (m: string) => said.push(m), every: 15_000, ...time })).toBeNull();
    expect(events).toEqual(["down at 60s"]);
    expect(time.now()).toBe(90_000);
    expect(said).toEqual([
      "waiting (up to 20 min): another ghostly-e2e stack runs: ghostly-e2e-arkd (running, checkout other)",
      "waiting (up to 20 min): 127.0.0.1:47010 held by something else",
    ]);
  });

  it("gives up after the bound and says why, without a down while the other stack runs", async () => {
    const { waitForRoom } = await import("../../../e2e/infra/free.mjs");
    const time = clock(), events: string[] = [];
    const down = () => { events.push("down"); };
    const busy = await waitForRoom({ others: () => [{ name: "ghostly-e2e-arkd", state: "running", running: true, owner: "elsewhere" }], held: async () => [], down, log: () => {}, ...time });
    expect(busy).toBe("gave up after 20 min waiting for room: another ghostly-e2e stack runs: ghostly-e2e-arkd (running, checkout elsewhere). "
      + "It is that checkout's run: this one leaves it alone");
    expect(events).toEqual([]);
    const ports = await waitForRoom({ others: () => [], held: async () => [47010, 47011], down, log: () => {}, timeoutMs: 60_000, ...clock() });
    expect(ports).toBe("gave up after 1 min waiting for room: 127.0.0.1:47010,47011 held by something else");
    expect(events).toEqual(["down"]);
  });

  it("counts another checkout's stopped containers as well as its running ones, naming the checkout by its folder alone", async () => {
    const { otherStacks } = await import("../../../e2e/infra/free.mjs");
    const asked: string[][] = [];
    // `docker ps -a` as it answers on a host where a release checkout's bitcoind exited, with its volume still attached.
    const run = (file: string, args: string[]) => {
      asked.push([file, ...args]);
      return { status: 0, stdout: [
        "c1\tghostly-e2e-bitcoind\texited\t/home/x/code/ghostly-1.18.0/e2e/infra",
        "c2\tghostly-e2e-arkd\trunning\t/home/x/wt/other/e2e/infra",
        "c3\tghostly-e2e-lnd-alice\texited\t/home/x/wt/mine/e2e/infra",
        "c4\tghostly-e2e-s3\tcreated\t",
      ].join("\n") + "\n" };
    };
    expect(otherStacks("/home/x/wt/mine/e2e/infra", { run: run as never })).toEqual([
      { id: "c1", name: "ghostly-e2e-bitcoind", state: "exited", running: false, owner: "ghostly-1.18.0" },
      { id: "c2", name: "ghostly-e2e-arkd", state: "running", running: true, owner: "other" },
      { id: "c4", name: "ghostly-e2e-s3", state: "created", running: false, owner: "no checkout" },
    ]);
    expect(asked[0].slice(0, 3)).toEqual(["docker", "ps", "-a"]);
    expect(otherStacks("/home/x/wt/mine/e2e/infra", { run: (() => ({ status: 1, stdout: "" })) as never }), "no Docker here").toEqual([]);
  });

  /** Another checkout's container as `otherStacks` gives it. */
  const box = (name: string, state: string, owner: string, id = name) => ({ id, name, state, running: !["created", "exited", "dead"].includes(state), owner });
  /** `others` answering one list per poll, the last one from then on. */
  const polls = (...lists: ReturnType<typeof box>[][]) => { let i = 0; return () => lists[Math.min(i++, lists.length - 1)]; };

  it("waits while a stopped container's checkout still runs others (booting, a service restarted, a down under way)", async () => {
    const { waitForRoom } = await import("../../../e2e/infra/free.mjs");
    const time = clock(), events: string[] = [];
    const arkd = box("ghostly-e2e-arkd", "running", "other"), bitcoind = box("ghostly-e2e-bitcoind", "exited", "other");
    const others = polls([arkd, bitcoind], [arkd, bitcoind], [arkd], []);
    expect(await waitForRoom({ others, held: async () => [], down: () => { events.push("down") }, log: () => {}, ...time })).toBeNull();
    expect(events, "its own leftovers only, once the other stack is gone").toEqual(["down"]);
    expect(time.now()).toBe(45_000);
  });

  it("waits through a stop that does not last: stopped on one poll, running or gone on the next", async () => {
    const { waitForRoom } = await import("../../../e2e/infra/free.mjs");
    const time = clock();
    const others = polls([box("ghostly-e2e-bitcoind", "exited", "other")], [box("ghostly-e2e-bitcoind", "running", "other")], [box("ghostly-e2e-bitcoind", "exited", "other")], []);
    expect(await waitForRoom({ others, held: async () => [], down: () => {}, log: () => {}, ...time })).toBeNull();
    expect(time.now()).toBe(45_000);
  });

  it("does not count a container made again under the same name as the same stop", async () => {
    const { waitForRoom } = await import("../../../e2e/infra/free.mjs");
    const time = clock();
    const first = box("ghostly-e2e-bitcoind", "exited", "other", "a1"), again = box("ghostly-e2e-bitcoind", "exited", "other", "b2");
    const why = await waitForRoom({ others: polls([first], [again]), held: async () => [], down: () => {}, log: () => {}, ...time });
    expect(why).toMatch(/^another checkout's ghostly-e2e containers are stopped, not removed: ghostly-e2e-bitcoind \(exited, checkout other\)/);
    expect(time.now(), "the new one seen twice, from its first poll").toBe(30_000);
  });

  it("stopped with nothing of its checkout running, seen twice: gives up after one poll, naming the owner and the way out; never a down", async () => {
    const { waitForRoom } = await import("../../../e2e/infra/free.mjs");
    const time = clock(), events: string[] = [];
    const stopped = box("ghostly-e2e-bitcoind", "exited", "ghostly-1.18.0");
    const why = await waitForRoom({ others: () => [box("ghostly-e2e-arkd", "running", "other"), stopped], held: async () => [], down: () => { events.push("down") }, log: () => {}, ...time });
    expect(why).toBe("another checkout's ghostly-e2e containers are stopped, not removed: ghostly-e2e-bitcoind (exited, checkout ghostly-1.18.0). "
      + "Their owner removes them from that checkout (npm run e2e:infra:down there), or, if that folder is gone, with docker compose -p ghostly-e2e down -v "
      + "from any copy of the repo: this run removes no other checkout's containers or volumes");
    expect(why).not.toMatch(/\/home|\/wt\//);
    expect(events).toEqual([]);
    expect(time.now(), "one poll apart").toBe(15_000);
  });

  it("finds a port something listens on, and only that one", async () => {
    const { heldPorts } = await import("../../../e2e/infra/free.mjs");
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      expect(await heldPorts([port])).toEqual([port]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(await heldPorts([port])).toEqual([]);
  });
});

describe("the HyperDHT relay (e2e/infra/env.mjs)", () => {
  it("is ready once its own HyperDHT node is reachable, not merely when it answers", async () => {
    const { hyperdhtRelayReady } = await import("../../../e2e/infra/env.mjs");
    const { startRelay } = await import("../../../infra/services/hyperdht-relay/relay.mjs");
    const { default: DHT } = await import("hyperdht");
    const reachable = await startRelay({ testnet: 3 });
    // A node made as any new one is: firewalled until dht-rpc's first network check, about 20 minutes in. Two browsers
    // on such a relay never reach each other until then (a relay image from before it was made reachable on loopback).
    const node = new DHT({ bootstrap: reachable.bootstrap, host: "127.0.0.1" });
    const firewalled = await startRelay({ dht: node });
    try {
      expect(await hyperdhtRelayReady(reachable.url)).toBe(true);
      expect(await hyperdhtRelayReady(firewalled.url)).toBe(false);
      expect(await hyperdhtRelayReady("ws://127.0.0.1:1")).toBe(false);
    } finally {
      await firewalled.close();
      await node.destroy();
      await reachable.close();
    }
  }, 30_000);
});

describe("the regtest chain (e2e/infra/chain.mjs)", () => {
  it("mines one block when the shared chain's tip is old, so a Lightning node counts as synced; never when it is fresh", async () => {
    const { freshTip, TIP_MAX_AGE_S } = await import("../../../e2e/infra/chain.mjs");
    const now = 1_800_000_000_000, mined: number[] = [];
    const mineOne = () => { mined.push(1); };
    expect(freshTip(now, () => now / 1000 - 60, mineOne), "a block a minute old").toBe(false);
    expect(freshTip(now, () => now / 1000 - TIP_MAX_AGE_S, mineOne), "just at the limit").toBe(false);
    expect(mined).toEqual([]);
    expect(freshTip(now, () => now / 1000 - 4 * 24 * 3600, mineOne), "a chain idle for days").toBe(true);
    expect(mined).toEqual([1]);
  });

  it("kills a docker exec that does not return, and throws naming the command with its secrets masked", async () => {
    const { dockerRun } = await import("../../../e2e/infra/chain.mjs");
    const { execFileSync } = await import("node:child_process");
    // A real child that does not answer, under the options dockerRun gives the docker CLI: Node's own ETIMEDOUT. It
    // ends by itself after 8 s, so a dockerRun that waits for it fails this test instead of hanging the run.
    const hang = (_args: string[], options: object) => execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], options);
    const args = ["exec", "ghostly-e2e-bitcoind", "bitcoin-cli", "-rpcpassword=hunter2", "--bitcoind-pass", "hunter3", "getblockcount"];
    const since = Date.now();
    let thrown: (Error & { code?: string }) | undefined;
    try { dockerRun(args, { timeoutMs: 300, exec: hang }); } catch (error) { thrown = error as Error; }
    expect(Date.now() - since, "stopped at its bound, not when the child gave up").toBeLessThan(6_000);
    expect(thrown?.message).toBe("docker exec ghostly-e2e-bitcoind bitcoin-cli -rpcpassword=*** --bitcoind-pass *** getblockcount did not return within 0.3s: killed");
    expect(thrown?.code).toBe("ETIMEDOUT");
  }, 15_000);

  it("bounds every docker call it makes, longer for a restart, and passes any other failure on as it was", async () => {
    vi.resetModules();
    // This machine's docker, not another host's over SSH (remote.mjs reads it at load).
    vi.stubEnv("E2E_INFRA_HOST", "");
    const calls: { file: string; args: string[]; options: { timeout?: number; killSignal?: string } }[] = [];
    let answer: () => string = () => " 123\n";
    vi.doMock("node:child_process", async (actual) => ({
      ...(await actual<typeof import("node:child_process")>()),
      execFileSync: (file: string, args: string[], options: { timeout?: number; killSignal?: string }) => { calls.push({ file, args, options }); return answer(); },
    }));
    try {
      const { run, restart, height, DOCKER_TIMEOUT_MS } = await import("../../../e2e/infra/chain.mjs");
      expect(DOCKER_TIMEOUT_MS).toBe(120_000);
      expect(height()).toBe(123);
      expect(run("bark-funder", ["bark", "balance"])).toBe("123");
      restart("nwc-hub-bob");
      expect(calls.map((c) => [c.file, c.args.slice(0, 2).join(" "), c.options.timeout, c.options.killSignal])).toEqual([
        ["docker", "exec ghostly-e2e-bitcoind", 120_000, "SIGKILL"],
        ["docker", "exec ghostly-e2e-bark-funder", 120_000, "SIGKILL"],
        ["docker", "restart ghostly-e2e-nwc-hub-bob", 180_000, "SIGKILL"],
      ]);
      // As execFileSync throws it when the docker CLI is killed at its timeout.
      answer = () => { throw Object.assign(new Error("spawnSync docker ETIMEDOUT"), { code: "ETIMEDOUT", signal: "SIGKILL", stderr: "" }); };
      expect(() => run("bark-funder", ["bark", "board", "900000sat"])).toThrow("docker exec ghostly-e2e-bark-funder bark board 900000sat did not return within 120s: killed");
      // A command that failed is not a timeout: its stderr stays for retry() to say.
      const refused = Object.assign(new Error("Command failed: docker exec"), { status: 1, stderr: "bad user input" });
      answer = () => { throw refused; };
      let caught: unknown;
      try { run("bark-funder", ["bark", "board", "900000sat"]); } catch (error) { caught = error; }
      expect(caught).toBe(refused);
    } finally {
      vi.doUnmock("node:child_process");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("each wallet's seed, bounded (e2e/infra/seeds.mjs)", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** A seed's child process: what it prints is emitted by the test, and it runs until killed or closed by the test. */
  function stuckChild() {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kills: [] as string[], kill: (signal: string) => { child.kills.push(signal); queueMicrotask(() => child.emit("close", null, signal)); return true; } });
    return child;
  }

  it("stops a wallet's seed still running at its deadline, says so, and counts it as failed", async () => {
    vi.useFakeTimers();
    const { runSeed, SEED_DEADLINE_MS } = await import("../../../e2e/infra/seeds.mjs");
    expect(SEED_DEADLINE_MS).toBe(10 * 60_000);
    const child = stuckChild();
    const spawned: unknown[][] = [];
    const result = runSeed(["e2e/support/bark-regtest/regtest.mjs", "ready"], { cwd: "/repo", env: {}, spawn: ((...a: unknown[]) => { spawned.push(a); return child; }) as never });
    child.stdout.emit("data", "boarding\n");
    await vi.advanceTimersByTimeAsync(SEED_DEADLINE_MS - 1);
    expect(child.kills, "not before its deadline").toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(["SIGKILL"]);
    await expect(result).resolves.toEqual({ code: 1, output: "boarding\n\nstopped: still running after 600s\n" });
    expect(spawned[0].slice(1)).toEqual([["e2e/support/bark-regtest/regtest.mjs", "ready"], { cwd: "/repo", env: {}, stdio: ["ignore", "pipe", "pipe"] }]);
  });

  it("leaves a seed that finishes in time alone, with its own exit code, and no timer behind", async () => {
    vi.useFakeTimers();
    const { runSeed } = await import("../../../e2e/infra/seeds.mjs");
    for (const code of [0, 3]) {
      const child = stuckChild();
      const result = runSeed(["x.mjs"], { deadlineMs: 60_000, spawn: (() => child) as never });
      child.stderr.emit("data", "done\n");
      await vi.advanceTimersByTimeAsync(59_000);
      child.emit("close", code);
      await expect(result).resolves.toEqual({ code, output: "done\n" });
      expect(vi.getTimerCount()).toBe(0);
      expect(child.kills).toEqual([]);
    }
  });

  it("really kills a node child that hangs", async () => {
    const { runSeed } = await import("../../../e2e/infra/seeds.mjs");
    const dir = mkdtempSync(join(tmpdir(), "seed-"));
    // It ends by itself after 8 s: a deadline that does not kill fails this test instead of leaving it running.
    writeFileSync(join(dir, "hang.mjs"), "console.log('started'); setTimeout(() => {}, 8000);\n");
    const since = Date.now();
    const { code, output } = await runSeed(["hang.mjs"], { cwd: dir, env: process.env, deadlineMs: 500 });
    expect(Date.now() - since).toBeLessThan(6_000);
    expect(code).toBe(1);
    expect(output).toBe("started\n\nstopped: still running after 1s\n");
  }, 15_000);
});

describe("the Fedimint federation (e2e/support/fedimint-regtest/regtest.mjs)", () => {
  const FEDERATION = "f".repeat(64), NODE = "02".repeat(33);
  /** The stack's answers, as `status` asks for them: the gateway's CLI and each LND node's. A missing one throws, as a container that is not up does. */
  function stack(answers: { info?: unknown; balances?: unknown; peerChannels?: unknown[]; gatewayChannels?: unknown[] }) {
    const asked: string[] = [];
    const gateway = (...args: string[]) => {
      asked.push(`gateway ${args.join(" ")}`);
      const answer = args[0] === "info" ? answers.info : answers.balances;
      if (answer === undefined) throw new Error("Error response from daemon: container is not running");
      return answer;
    };
    const node = (name: string, ...args: string[]) => {
      asked.push(`${name} ${args.join(" ")}`);
      if (args[0] === "getinfo") return { identity_pubkey: NODE };
      const channels = name === "fedimint-lnd-peer" ? answers.peerChannels : answers.gatewayChannels;
      if (!channels) throw new Error("Error response from daemon: container is not running");
      return { channels };
    };
    return { gateway, node, asked };
  }
  const serving = {
    info: { federations: [{ federation_id: FEDERATION }] },
    balances: { ecash_balances: [{ federation_id: FEDERATION, ecash_balance_msats: 4_999_000_000 }] },
    peerChannels: [{ remote_pubkey: NODE, active: true }],
    gatewayChannels: [{ active: true }],
  };

  it("says whether Lightning routes in and out of the federation, by reading only", async () => {
    const { status } = await import("../../../e2e/support/fedimint-regtest/regtest.mjs");
    const of = (answers: Parameters<typeof stack>[0]) => { const s = stack(answers); return { ...status(s.gateway, s.node), asked: s.asked }; };

    const up = of(serving);
    expect(up).toMatchObject({ federation: FEDERATION, channel: true, gatewayEcashMsats: 4_999_000_000, routes: true });
    // Nothing that sets the stack up: no connect-fed, no channel opened, no peg-in.
    expect(up.asked.sort()).toEqual(["fedimint-lnd getinfo", "fedimint-lnd listchannels", "fedimint-lnd-peer listchannels", "gateway get-balances", "gateway info"]);

    // The guardian answers and has its invite code, but the gateway is not serving the federation yet.
    expect(of({}), "the gateway's container is not up").toMatchObject({ federation: null, routes: false });
    expect(of({ ...serving, info: { federations: [] } }), "the gateway has not joined the federation").toMatchObject({ federation: null, routes: false });
    expect(of({ ...serving, peerChannels: [] }), "no channel from the peer").toMatchObject({ federation: FEDERATION, channel: false, routes: false });
    expect(of({ ...serving, peerChannels: [{ remote_pubkey: NODE, active: false }] }), "the channel is not active yet").toMatchObject({ channel: false, routes: false });
    expect(of({ ...serving, gatewayChannels: undefined }), "the gateway's node is not up").toMatchObject({ channel: false, routes: false });
    expect(of({ ...serving, balances: { ecash_balances: [] } }), "the gateway has no ecash to pay in with").toMatchObject({ channel: true, gatewayEcashMsats: 0, routes: false });
  });
});

describe("the Bark server's chain view (e2e/support/bark-regtest/regtest.mjs)", () => {
  it("boards only once captaind follows bitcoind's tip, restarting a captaind whose sync stalled, once", async () => {
    const { captaindSynced } = await import("../../../e2e/support/bark-regtest/regtest.mjs");
    // The nightly's stall: captaind 113 blocks behind until it is restarted, then still booting (no answer), then caught up.
    let restarts = 0, reads = 0;
    const tip = () => {
      reads++;
      if (restarts === 0) return 202;
      if (reads % 2) throw new Error("psql: connection refused");
      return 315;
    };
    await expect(captaindSynced({ tip, chain: () => 315, restart: () => { restarts++; }, tries: 10, stuck: 3, every: 0 })).resolves.toBe(315);
    expect(restarts).toBe(1);

    // Following, or a block behind (one just mined): nothing to restart.
    for (const own of [315, 314]) {
      await expect(captaindSynced({ tip: () => own, chain: () => 315, restart: () => { restarts++; }, tries: 3, stuck: 1, every: 0 })).resolves.toBe(own);
    }
    expect(restarts).toBe(1);
  });

  it("says how far behind captaind stayed, or that it never answered, when it gives up", async () => {
    const { captaindSynced } = await import("../../../e2e/support/bark-regtest/regtest.mjs");
    let restarts = 0;
    const stalled = captaindSynced({ tip: () => 202, chain: () => 315, restart: () => { restarts++; }, tries: 6, stuck: 3, every: 0 });
    await expect(stalled).rejects.toThrow("Timed out waiting for captaind to follow the chain: at block 202, bitcoind at 315, even after a restart");
    expect(restarts).toBe(1);

    const down = captaindSynced({ tip: () => { throw new Error("container is not running"); }, chain: () => 315, restart: () => { restarts++; }, tries: 3, every: 0 });
    await expect(down).rejects.toThrow("Timed out waiting for captaind to follow the chain: it never answered");
    expect(restarts).toBe(1);
  });
});

describe("the NWC hubs (e2e/support/nwc-regtest/regtest.mjs)", () => {
  const RELAY = "ws://nwc-relay:7777";
  const state = (online: boolean) => ({ running: true, network: "regtest", relays: [{ url: RELAY, online }] });

  it("restarts a running hub whose relay stays offline, once, and goes on when it is back", async () => {
    const { hubRunning } = await import("../../../e2e/support/nwc-regtest/regtest.mjs");
    // A hub with no app yet never dials the relay again once it dropped: only a restart brings it back.
    let restarts = 0;
    const info = async () => state(restarts > 0);
    const restart = () => { restarts++; };
    await expect(hubRunning("bob", { info, restart, tries: 10, stuck: 3, every: 0 })).resolves.toMatchObject({ running: true });
    expect(restarts).toBe(1);

    // Booting, then running with no relay reported yet, then online on its own: nothing to restart.
    const states = [Promise.reject(new Error("ECONNREFUSED")), { running: false, startupState: "Launching" }, { running: true, relays: null }, state(false), state(true)];
    let n = 0;
    const own = await hubRunning("alice", { info: async () => states[Math.min(n++, states.length - 1)], restart, tries: 10, stuck: 3, every: 0 });
    expect(own.relays).toEqual([{ url: RELAY, online: true }]);
    expect(restarts).toBe(1);
  });

  it("says which relay stayed offline, or why the hub is not running, when it gives up", async () => {
    const { hubRunning } = await import("../../../e2e/support/nwc-regtest/regtest.mjs");
    let restarts = 0;
    const offline = hubRunning("bob", { info: async () => state(false), restart: () => { restarts++; }, tries: 6, stuck: 3, every: 0 });
    await expect(offline).rejects.toThrow(`Timed out waiting for bob's hub to run: relay offline: ${RELAY}, even after a restart`);
    expect(restarts).toBe(1);

    const failed = hubRunning("bob", { info: async () => ({ running: false, startupError: "LND unreachable" }), restart: () => {}, tries: 3, every: 0 });
    await expect(failed).rejects.toThrow("Timed out waiting for bob's hub to run: LND unreachable");
  });
});

describe("NWC pairing URIs (e2e/support/nwc-regtest/regtest.mjs)", () => {
  type Info = { kind: number; pubkey: string };
  const servers: WebSocketServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => { for (const client of s.clients) client.terminate(); return new Promise((done) => s.close(done)); }));
  });

  /** A strfry stand-in: stored events, REQ answered with them then EOSE, live events to open subscriptions. */
  async function fakeRelay({ silent = false } = {}) {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    await new Promise((ready) => server.once("listening", ready));
    const stored: Info[] = [], reqs: unknown[] = [];
    const subs = new Set<{ socket: WebSocket; id: string; filter: { kinds: number[]; authors: string[] } }>();
    const matches = (filter: { kinds: number[]; authors: string[] }, event: Info) => filter.kinds.includes(event.kind) && filter.authors.includes(event.pubkey);
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const [type, id, filter] = JSON.parse(String(raw));
        if (type !== "REQ") return;
        reqs.push(filter);
        if (silent) return;
        const sub = { socket, id, filter };
        subs.add(sub);
        socket.on("close", () => subs.delete(sub));
        for (const event of stored) if (matches(filter, event)) socket.send(JSON.stringify(["EVENT", id, event]));
        socket.send(JSON.stringify(["EOSE", id]));
      });
    });
    return {
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      reqs,
      open: () => server.clients.size,
      publish(event: Info) {
        stored.push(event);
        for (const { socket, id, filter } of subs) if (matches(filter, event)) socket.send(JSON.stringify(["EVENT", id, event]));
      },
      /** strfry back from a crash with an empty database. */
      wipe: () => { stored.splice(0); },
      stop: () => new Promise((done) => server.close(done)),
    };
  }

  /** An Alby Hub stand-in: each app connection gets its own wallet key, and its info event a moment after the answer. */
  function fakeHub(relay: Awaited<ReturnType<typeof fakeRelay>>, { publishes = true } = {}) {
    let posts = 0;
    return {
      posts: () => posts,
      create: async () => {
        const wallet = (++posts).toString(16).padStart(64, "a");
        if (publishes) setTimeout(() => relay.publish({ kind: 13194, pubkey: wallet }), 20);
        return `nostr+walletconnect://${wallet}?relay=${encodeURIComponent(relay.url)}&secret=${"1".repeat(64)}`;
      },
    };
  }

  it("reuses a cached URI while its wallet's info event is on the relay, without a new app connection", async () => {
    const { pairingUri } = await import("../../../e2e/support/nwc-regtest/regtest.mjs");
    const relay = await fakeRelay(), hub = fakeHub(relay), cache: Record<string, string> = {};
    const first = await pairingUri("alice", {}, { create: hub.create, cache, ms: 2000 });
    expect(cache.alice).toBe(first);
    expect(await pairingUri("alice", {}, { create: hub.create, cache, ms: 2000 })).toBe(first);
    expect(hub.posts()).toBe(1);
    expect(relay.reqs).toEqual([{ kinds: [13194], authors: [new URL(first).host], limit: 1 }, { kinds: [13194], authors: [new URL(first).host], limit: 1 }]);
    await vi.waitFor(() => expect(relay.open()).toBe(0));
  });

  it("replaces a cached URI whose info event the relay lost (strfry restarted empty) with one new app connection", async () => {
    const { pairingUri } = await import("../../../e2e/support/nwc-regtest/regtest.mjs");
    const relay = await fakeRelay(), hub = fakeHub(relay), cache: Record<string, string> = {};
    const lost = await pairingUri("alice", {}, { create: hub.create, cache, ms: 2000 });
    relay.wipe();
    const renewed = await pairingUri("alice", {}, { create: hub.create, cache, ms: 2000 });
    expect(renewed).not.toBe(lost);
    expect(cache.alice).toBe(renewed);
    expect(hub.posts()).toBe(2);
    // And that one is reused in turn.
    expect(await pairingUri("alice", {}, { create: hub.create, cache, ms: 2000 })).toBe(renewed);
    expect(hub.posts()).toBe(2);
    // A budget connection is still new each time and never cached.
    const budget = await pairingUri("alice", { budgetSat: 100 }, { create: hub.create, cache, ms: 2000 });
    expect(budget).not.toBe(renewed);
    expect(cache.alice).toBe(renewed);
    await vi.waitFor(() => expect(relay.open()).toBe(0));
  });

  it("gives up, naming the relay, when a new app connection's info event never reaches it: once for a lost cache, twice for a new URI", async () => {
    const { pairingUri } = await import("../../../e2e/support/nwc-regtest/regtest.mjs");
    const relay = await fakeRelay(), hub = fakeHub(relay, { publishes: false });
    const cache: Record<string, string> = { alice: `nostr+walletconnect://${"b".repeat(64)}?relay=${encodeURIComponent(relay.url)}` };
    await expect(pairingUri("alice", {}, { create: hub.create, cache, ms: 200 })).rejects.toThrow(`alice's hub made an app connection, but its NWC info (kind 13194) never reached ${relay.url} within 0.2s`);
    expect(hub.posts()).toBe(1);
    expect(cache.alice).toBeUndefined();
    await expect(pairingUri("alice", { fresh: true }, { create: hub.create, cache, ms: 200 })).rejects.toThrow(relay.url);
    expect(hub.posts()).toBe(3);
    await vi.waitFor(() => expect(relay.open()).toBe(0));
  });

  it("answers within its bound and closes its socket when the relay is silent or unreachable", async () => {
    const { nwcInfoOn } = await import("../../../e2e/support/nwc-regtest/regtest.mjs");
    const silent = await fakeRelay({ silent: true });
    const uri = (relay: string) => `nostr+walletconnect://${"c".repeat(64)}?relay=${encodeURIComponent(relay)}`;
    expect(await nwcInfoOn(uri(silent.url), { ms: 200 })).toBe(false);
    expect(silent.reqs).toHaveLength(1);
    await vi.waitFor(() => expect(silent.open()).toBe(0));
    // A refused connection answers at once: a bound this long would outlast the test's own.
    const gone = await fakeRelay();
    await gone.stop();
    expect(await nwcInfoOn(uri(gone.url), { ms: 60_000 })).toBe(false);
  }, 15_000);
});

describe("the SSH connection of a run on another host (e2e/infra/remote.mjs)", () => {
  // Stubs first on PATH, so nothing leaves this machine: `ssh` logs its arguments and keeps "the connection" as a
  // file (-M starts it, -O exit ends it, -O check asks for it); `docker` logs too and answers `compose up` and `ps`
  // as each case wants. One HTTP server stands in for bitcoind and Esplora, so `full`'s `up` takes its "start what is
  // missing" path, then waits for health: a run still going when the signal comes.
  const repo = resolve(import.meta.dirname, "../../..");
  let dir = "";
  let server: Server | undefined;
  const hosts: string[] = [];

  afterEach(async () => {
    for (const host of hosts.splice(0)) rmSync(`/tmp/ghostly-e2e-ssh-${host}.joined`, { force: true });
    if (server) await new Promise((done) => server?.close(done));
    server = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  async function setup() {
    dir = mkdtempSync(join(tmpdir(), "e2e-ssh-"));
    // infra.mjs writes test-results/ next to e2e/: a copy of the folder keeps that out of this checkout.
    cpSync(join(repo, "e2e", "infra"), join(dir, "e2e", "infra"), { recursive: true, filter: (from) => !/[/\\](atproto|sfu-token)([/\\]|$)/.test(from) });
    // What `full` calls at its end, alone: a run that ends well, or on a bug nothing catches.
    mkdirSync(join(dir, "driver"));
    writeFileSync(join(dir, "driver", "infra.mjs"), [
      'import { closeAtExit } from "../e2e/infra/remote.mjs";',
      "closeAtExit();",
      'if (process.argv[2] === "throw") throw new Error("a bug in the run");',
    ].join("\n"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "ssh"), [
      "#!/bin/sh",
      'echo "ssh $*" >> "$STUB_LOG"',
      'case " $* " in',
      '  *" -O check "*) test -e "$STUB_CONNECTION" ;;',
      '  *" -O exit "*) rm -f "$STUB_CONNECTION" ;;',
      '  *" -M "*) : > "$STUB_CONNECTION" ;;',
      "esac",
      "",
    ].join("\n"), { mode: 0o755 });
    writeFileSync(join(bin, "docker"), [
      "#!/bin/sh",
      'echo "docker $*" >> "$STUB_LOG"',
      'case " $* " in',
      '  *" ps "*) printf \'%s\\n\' "$STUB_PS" ;;',
      '  *" up "*) exit "${STUB_UP:-0}" ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    const http = createServer((_request, response) => response.end("1"));
    server = http;
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const host = `stub${Math.random().toString(36).slice(2, 10)}@test`;
    hosts.push(host);
    const log = join(dir, "calls.log");
    const connection = join(dir, "connection");
    writeFileSync(log, "");
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of Object.keys(env)) if (/^(E2E_|GHOSTLY_)|^DOCKER_HOST$/.test(name)) delete env[name];
    Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, STUB_CONNECTION: connection, E2E_INFRA_ADDRESS: "100.64.0.9", GHOSTLY_BITCOIND_RPC_URL: url, GHOSTLY_ESPLORA_URL: url });

    function run(script: string, args: string[], extra: Record<string, string> = {}) {
      const child = spawn(process.execPath, [join(dir, script), ...args, "--host", host], { cwd: dir, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const exit = new Promise<{ code: number | null; output: string }>((done) => child.on("close", (code) => done({ code, output })));
      return { child, exit };
    }
    const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
    const closes = () => calls().filter((line) => line.startsWith("ssh ") && line.endsWith(` -O exit ${host}`));
    /** Resolves once `full` waits for health: `compose up` went, and `ps` was asked after it. */
    async function waitingForHealth() {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const lines = calls();
        const up = lines.findIndex((line) => line.includes(" up -d --no-recreate"));
        if (up >= 0 && lines.slice(up + 1).some((line) => line.includes(" ps -a "))) return;
        if (Date.now() > deadline) throw new Error(`full never waited for health:\n${lines.join("\n")}`);
        await new Promise((done) => setTimeout(done, 50));
      }
    }
    const full = (args: string[] = [], extra: Record<string, string> = {}) => run("e2e/infra/infra.mjs", ["full", "--no-vitest", ...args], extra);
    const driver = (how: "ok" | "throw") => run("driver/infra.mjs", [how]);
    // A container that is not up yet: `full` keeps waiting (every 3 s) until it is stopped.
    const starting = { STUB_PS: JSON.stringify({ Name: "ghostly-e2e-bitcoind", Service: "bitcoind", State: "created" }) };
    return { host, connection, calls, closes, waitingForHealth, full, driver, starting };
  }

  it("starts it with a bounded idle time, and a run that started it closes it when it fails", async () => {
    const t = await setup();
    const { code, output } = await t.full([], { STUB_UP: "1" }).exit;
    expect(code, output).toBe(1);
    const started = t.calls().filter((line) => line.startsWith("ssh ") && line.includes(" -M "));
    expect(started).toHaveLength(1);
    expect(started[0]).toContain(" ControlPersist=10m ");
    expect(started[0]).not.toContain("ControlPersist=yes");
    expect(t.closes(), t.calls().join("\n")).toHaveLength(1);
    expect(existsSync(t.connection)).toBe(false);
  }, 30_000);

  it("closes it when the run ends well, and when a bug nothing catches ends it", async () => {
    const t = await setup();
    const ok = await t.driver("ok").exit;
    expect(ok.code, ok.output).toBe(0);
    expect(t.closes()).toHaveLength(1);
    const thrown = await t.driver("throw").exit;
    expect(thrown.code).toBe(1);
    expect(thrown.output).toContain("a bug in the run");
    expect(t.closes()).toHaveLength(2);
    expect(existsSync(t.connection)).toBe(false);
  }, 30_000);

  it("closes it when a signal stops the run midway", async () => {
    const t = await setup();
    const run = t.full([], t.starting);
    await t.waitingForHealth();
    expect(t.closes()).toHaveLength(0);
    run.child.kill("SIGTERM");
    const { code, output } = await run.exit;
    expect(code, output).toBe(143);
    expect(t.closes()).toHaveLength(1);
    expect(existsSync(t.connection)).toBe(false);
  }, 30_000);

  it("leaves one that was running before the run, and one the run keeps (--keep)", async () => {
    const t = await setup();
    writeFileSync(t.connection, "");
    const reused = await t.full([], { STUB_UP: "1" }).exit;
    expect(reused.code, reused.output).toBe(1);
    expect(t.calls().some((line) => line.startsWith("ssh ") && line.includes(" -M "))).toBe(false);
    expect(t.closes()).toHaveLength(0);
    expect(existsSync(t.connection)).toBe(true);

    rmSync(t.connection);
    const kept = await t.full(["--keep"], { STUB_UP: "1" }).exit;
    expect(kept.code, kept.output).toBe(1);
    expect(t.calls().filter((line) => line.startsWith("ssh ") && line.includes(" -M "))).toHaveLength(1);
    expect(t.closes()).toHaveLength(0);
    expect(existsSync(t.connection)).toBe(true);
  }, 30_000);

  it("leaves the one it started once another command used it meanwhile: that one still needs its forwards", async () => {
    const t = await setup();
    const run = t.full([], t.starting);
    await t.waitingForHealth();
    // Another checkout's command on the same host finds the connection up and uses it (as `use` would).
    const other = await t.driver("ok").exit;
    expect(other.code, other.output).toBe(0);
    run.child.kill("SIGTERM");
    const { code, output } = await run.exit;
    expect(code, output).toBe(143);
    expect(t.closes()).toHaveLength(0);
    expect(existsSync(t.connection)).toBe(true);

    // The next run starts a new connection: the old mark says nothing about it, and it closes it as it ends.
    rmSync(t.connection);
    const next = await t.full([], { STUB_UP: "1" }).exit;
    expect(next.code, next.output).toBe(1);
    expect(t.closes()).toHaveLength(1);
  }, 30_000);
});
