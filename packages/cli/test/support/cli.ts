import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, onTestFinished } from "vitest";
import { dropRuntimeFolder, privateFolder } from "../../src/privateFolder";
import { testNetworkEnv } from "./network";

/** The built CLI (test/support/build.ts builds it before the tests). */
export const BIN = resolve(import.meta.dirname, "../../dist/ghostly.mjs");

/**
 * The environment of every `ghostly` a test starts: on this machine only (./network.ts), its own over that. A test
 * that needs Pkarr, the HyperDHT or the Mainline DHT to work starts them on loopback and gives their addresses here.
 */
export const testEnv = (...layers: (NodeJS.ProcessEnv | undefined)[]): NodeJS.ProcessEnv => testNetworkEnv(...layers);

export interface Result { code: number; stdout: string; stderr: string; json: Record<string, unknown> }

/** Runs `ghostly` to its end (asynchronously: the relay these tests serve lives in this process). */
/** `bin`: another build of the CLI (an older release, for compatibility tests); this one by default. */
export function ghostly(args: string[], options: { env?: NodeJS.ProcessEnv; input?: string; bin?: string; cwd?: string } = {}): Promise<Result> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [options.bin ?? BIN, ...args], { env: testEnv(options.env), cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(options.input ?? "");
    child.on("close", (code) => {
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(stdout.trim().split("\n").pop() ?? "{}"); } catch { /* not JSON */ }
      done({ code: code ?? -1, stdout, stderr, json });
    });
  });
}

/** Exit 0 and a JSON answer; otherwise the failure says why. */
export function ok(result: Result): Record<string, unknown> {
  expect(result.code, `exit ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`).toBe(0);
  return result.json;
}

/** A JSON error with this code and exit status. */
export function error(result: Result, code: string, exit: number): { code: string; message: string } {
  expect(result.code, `stdout: ${result.stdout}\nstderr: ${result.stderr}`).toBe(exit);
  const failure = result.json.error as { code: string; message: string };
  expect(failure?.code).toBe(code);
  return failure;
}

/** A long-running `ghostly` (daemon, listen): its JSON lines as they come. */
export class Running {
  readonly lines: Record<string, unknown>[] = [];
  readonly child: ChildProcess;
  stderr = "";
  /** What it runs and its pid: what a test says of one that did not stop in time. */
  readonly name: string;
  constructor(args: string[], env: NodeJS.ProcessEnv = {}, bin = BIN) {
    this.child = spawn(process.execPath, [bin, ...args], { env: testEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    this.name = `ghostly ${args.join(" ")} (pid ${this.child.pid})`;
    createInterface({ input: this.child.stdout! }).on("line", (line) => { try { this.lines.push(JSON.parse(line)); } catch { /* not JSON */ } });
    this.child.stderr!.on("data", (d) => (this.stderr += d));
  }
  async waitFor(match: (line: Record<string, unknown>) => boolean, ms = 60_000): Promise<Record<string, unknown>> {
    const until = Date.now() + ms;
    for (;;) {
      const found = this.lines.find(match);
      if (found) return found;
      if (this.child.exitCode !== null) throw new Error(`exited ${this.child.exitCode}: ${this.stderr}`);
      if (this.child.signalCode !== null) throw new Error(`ended by ${this.child.signalCode}: ${this.stderr}`);
      if (Date.now() > until) throw new Error(`not seen in ${ms} ms; lines: ${JSON.stringify(this.lines).slice(0, 2000)}\n${this.stderr}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  /** Its exit code once it is gone: another process can see it end a moment before this one hears of it. */
  exited(ms = 10_000): Promise<number | null> {
    if (this.gone) return Promise.resolve(this.child.exitCode);
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`still running after ${ms} ms`)), ms);
      this.child.once("exit", (code) => { clearTimeout(timer); done(code); });
    });
  }
  /**
   * Gone by its own exit or by a signal. One a signal ended has no exit code, only the signal's name: a stop that
   * looked at the code alone waited for an `exit` that had already come, for good (a `listen` that printed a replayed
   * event before it had its SIGTERM handler, stopped by its test and then again by the file's `afterAll`).
   */
  private get gone(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
  stop(): Promise<number | null> {
    if (this.gone) return Promise.resolve(this.child.exitCode);
    return new Promise((done) => { this.child.once("exit", (code) => done(code)); this.child.kill("SIGTERM"); setTimeout(() => this.child.kill("SIGKILL"), 20_000).unref(); });
  }
}

export interface LocalRelay {
  url: string;
  server: Server;
  /** The largest packet each key published, in bytes (its signature and timestamp included). */
  largest: Map<string, number>;
  /** Each request's method in the order they came ("PUT", "GET"): a test empties it, runs a command, reads it. */
  requests: string[];
  /** The key of each PUT, in the order they came. */
  puts: string[];
  /** How long it takes to answer each request, as a public relay that asks its DHT does. A test may change it. */
  delayMs: number;
  /** It takes each request (and logs it) and never answers it, as a relay that hangs does. */
  silent: boolean;
  /** Closes it, open connections (a silent relay's) included. */
  close(): void;
}

/**
 * A Pkarr relay in this process (as e2e/support/relay.ts), with the public relays' rules: a PUT under 72 bytes (a
 * signature and a timestamp) is refused with 400, and a packet older than the one it has (its sequence at byte 64) is
 * answered 204 and dropped, so a test sees a CLI that publishes an older or a cut packet as a relay would.
 */
export async function localRelay(delayMs = 0): Promise<LocalRelay> {
  const packets = new Map<string, Buffer>();
  const server = createServer();
  const relay: LocalRelay = {
    url: "", server, largest: new Map(), requests: [], puts: [], delayMs, silent: false,
    close: () => { server.closeAllConnections(); server.close(); },
  };
  server.on("request", (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (c: Buffer) => chunks.push(c));
    request.on("end", async () => {
      const key = new URL(request.url ?? "/", "http://relay").pathname.slice(1);
      relay.requests.push(request.method ?? "?");
      if (request.method === "PUT") relay.puts.push(key);
      if (relay.silent) return;
      if (relay.delayMs) await new Promise((r) => setTimeout(r, relay.delayMs));
      if (request.method === "PUT") {
        const body = Buffer.concat(chunks), known = packets.get(key);
        relay.largest.set(key, Math.max(relay.largest.get(key) ?? 0, body.length));
        if (body.length >= 72 && (!known || body.readBigUInt64BE(64) >= known.readBigUInt64BE(64))) packets.set(key, body);
        response.writeHead(body.length >= 72 ? 204 : 400).end();
        return;
      }
      const packet = packets.get(key);
      response.writeHead(packet ? 200 : 404).end(packet);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  relay.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return relay;
}

/** A HyperDHT network on loopback: the value of GHOSTLY_HYPERDHT_BOOTSTRAP. */
export async function hyperdhtTestnet(): Promise<{ bootstrap: string; destroy(): Promise<void> }> {
  const { default: createTestnet } = await import("hyperdht/testnet.js");
  const testnet = await createTestnet(3, { host: "127.0.0.1" });
  return { bootstrap: testnet.bootstrap.map((node: { host: string; port: number }) => `${node.host}:${node.port}`).join(","), destroy: () => testnet.destroy() };
}

export const home = (name: string) => mkdtempSync(join(tmpdir(), `ghostly-${name}-`));

/**
 * A profile's daemon socket, for a test that stands in for the daemon: its folder made as the daemon makes it (host.ts).
 * Under a long temp folder (a Mac's /var/folders/…) the profile's path is too long for a socket, so it goes to a folder
 * of its own (`runtimePath`) that nobody has made until a daemon starts, and a listen there fails (EACCES or ENOENT).
 */
export function daemonSocket(paths: { dir: string; socket: string }): string {
  if (dirname(paths.socket) !== paths.dir) {
    privateFolder(dirname(paths.socket), "the test's daemon will not put its socket there");
    // As a daemon that stops removes it: after the test's own cleanups (afterEach), so the socket is gone by then.
    onTestFinished(() => dropRuntimeFolder(paths.socket));
  }
  return paths.socket;
}
