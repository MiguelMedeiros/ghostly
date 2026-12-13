import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { profilePaths, startingPath } from "../src/profiles";
import { error, ghostly, home, localRelay, ok, Running } from "./support/cli";
// covers: headless.cli

/**
 * A daemon takes the profile's lock, starts its engine, and only then listens on its socket: seconds on a large
 * profile. A command run in that gap found the lock taken and no socket, and took the daemon for another command.
 * Each test stops a foreground daemon (SIGSTOP) the moment the lock holds its pid, runs the command, and resumes it.
 */
describe.skipIf(process.platform === "win32")("a command run while the profile's daemon is starting", { timeout: 120_000 }, () => {
  let relay: Awaited<ReturnType<typeof localRelay>>;
  let env: NodeJS.ProcessEnv;
  const running: Running[] = [];

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
  });
  afterAll(async () => {
    for (const r of running) { r.child.kill("SIGCONT"); await r.stop(); }
    relay?.server.close();
  });

  /** A profile whose foreground daemon is stopped between the lock it took (and its start mark) and the socket it listens on. */
  async function daemonStopped(name: string) {
    const dir = home(name);
    ok(await ghostly(["--home", dir, "settings", "get"], { env }));
    const paths = profilePaths(dir, "default");
    const daemon = new Running(["--home", dir, "daemon"], env);
    running.push(daemon);
    const pid = String(daemon.child.pid);
    const until = Date.now() + 30_000;
    const holds = (file: string) => { try { return readFileSync(file, "utf8").trim() === pid; } catch { return false; } };
    // The lock, then the start mark the daemon writes right after it: a stop between the two is a daemon not marked yet.
    while (!holds(paths.lock) || !holds(startingPath(paths.dir))) {
      if (Date.now() > until) throw new Error(`the daemon never took the profile: ${daemon.stderr}`);
      await new Promise((r) => setTimeout(r, 2));
    }
    daemon.child.kill("SIGSTOP");
    expect(existsSync(paths.socket)).toBe(false);
    return { dir, paths, daemon, resume: () => daemon.child.kill("SIGCONT") };
  }

  it("listen waits for it and follows it once its socket answers, instead of failing busy at once", async () => {
    const { dir, daemon, resume } = await daemonStopped("listen-daemon-starting");
    const listen = new Running(["--home", dir, "listen", "--since", "0"], env);
    running.push(listen);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(listen.child.exitCode).toBeNull();
    resume();
    // The daemon's own start, replayed from its journal through its socket.
    await listen.waitFor((line) => line.type === "daemon.started" && (line as { pid?: number }).pid === daemon.child.pid, 10_000);
    expect(listen.child.exitCode).toBeNull();
  });

  it("daemon status says it is starting, with its pid, and running once its socket answers", async () => {
    const { dir, paths, daemon, resume } = await daemonStopped("status-daemon-starting");
    expect(ok(await ghostly(["--home", dir, "daemon", "status"], { env }))).toMatchObject({ running: false, starting: true, pid: daemon.child.pid });
    resume();
    await daemon.waitFor((line) => line.daemon === "ready", 30_000);
    expect(existsSync(startingPath(paths.dir))).toBe(false);
    expect(ok(await ghostly(["--home", dir, "daemon", "status"], { env }))).toMatchObject({ running: true, pid: daemon.child.pid });
  });

  it("a profile a one-shot holds, or with the mark of a daemon that died, is not a daemon starting", async () => {
    const dir = home("status-not-starting");
    ok(await ghostly(["--home", dir, "settings", "get"], { env }));
    const paths = profilePaths(dir, "default");
    // This test's own process stands in for a one-shot that holds the profile; the mark names a pid that is gone.
    writeFileSync(paths.lock, String(process.pid));
    writeFileSync(startingPath(paths.dir), "999999999");
    const status = ok(await ghostly(["--home", dir, "daemon", "status"], { env }));
    expect(status).toMatchObject({ running: false });
    expect(status).not.toHaveProperty("starting");
  });

  it("daemon stop waits for its socket and stops it, instead of saying no daemon runs", async () => {
    const { dir, daemon, resume } = await daemonStopped("stop-daemon-starting");
    const stop = ghostly(["--home", dir, "daemon", "stop"], { env });
    await new Promise((r) => setTimeout(r, 1_500));
    resume();
    const stopped = await stop;
    expect(ok(stopped)).toEqual({ stopped: true, pid: daemon.child.pid });
    // On a pipe (a script's, a bot's) stderr stays clean.
    expect(stopped.stderr).toBe("");
    expect(await daemon.exited()).toBe(0);
  });

  /** A file that makes the CLI take its stderr for a terminal's: it reads `process.stderr.isTTY`, which a test's pipe never is. */
  function onTerminal(dir: string): NodeJS.ProcessEnv {
    const tty = `${dir}/tty-stderr.cjs`;
    writeFileSync(tty, "Object.defineProperty(process.stderr, \"isTTY\", { value: true });\n");
    return { ...env, NODE_OPTIONS: `--require "${tty}"` };
  }

  /** Waits until `run` has written a whole line on stderr, or 5 s. */
  async function saidLine(run: Running): Promise<string> {
    const until = Date.now() + 5_000;
    while (!run.stderr.includes("\n") && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    return run.stderr;
  }

  it("on a terminal, daemon stop says it waits for the start", async () => {
    const { dir, daemon, resume } = await daemonStopped("stop-daemon-starting-tty");
    const stop = new Running(["--home", dir, "daemon", "stop"], onTerminal(dir));
    running.push(stop);
    // Before: nothing on the terminal for the whole start (12 s at 2,000 chats), then the answer.
    expect(await saidLine(stop)).toBe(`ghostly: the daemon (process ${daemon.child.pid}) is starting: waiting for it to be up to stop it (up to 20 s; Ctrl-C stops waiting, the daemon goes on starting)\n`);
    resume();
    expect(await stop.exited(30_000)).toBe(0);
    expect(stop.lines).toEqual([{ stopped: true, pid: daemon.child.pid }]);
  });

  it("on a terminal, daemon --detach says it waits for the daemon it started; on a pipe nothing", async () => {
    for (const terminal of [true, false]) {
      const dir = home(`detach-starting-${terminal ? "tty" : "pipe"}`);
      ok(await ghostly(["--home", dir, "settings", "get"], { env }));
      const paths = profilePaths(dir, "default");
      const detach = new Running(["--home", dir, "daemon", "--detach"], terminal ? onTerminal(dir) : env);
      running.push(detach);
      // Its child stopped between the lock it took and the socket it listens on.
      const marked = () => { try { const pid = readFileSync(startingPath(paths.dir), "utf8").trim(); return pid !== "" && readFileSync(paths.lock, "utf8").trim() === pid ? Number(pid) : null; } catch { return null; } };
      const until = Date.now() + 30_000;
      let child: number | null;
      while ((child = marked()) === null) {
        if (Date.now() > until) throw new Error(`the daemon never marked its start: ${detach.stderr}`);
        await new Promise((r) => setTimeout(r, 2));
      }
      process.kill(child, "SIGSTOP");
      try {
        if (terminal) {
          // Before: nothing on the terminal for the whole start, then the answer.
          expect(await saidLine(detach)).toBe(`ghostly: the daemon (process ${child}) is starting: waiting for its socket to answer (up to 60 s; Ctrl-C stops waiting, the daemon goes on starting)\n`);
        } else await new Promise((r) => setTimeout(r, 1_500));
      } finally { process.kill(child, "SIGCONT"); }
      expect(await detach.exited(30_000)).toBe(0);
      expect(detach.lines).toEqual([expect.objectContaining({ daemon: "started", pid: child })]);
      if (!terminal) expect(detach.stderr).toBe("");
      ok(await ghostly(["--home", dir, "daemon", "stop"], { env }));
    }
  });

  it("daemon stop still starting at --timeout is answered timeout with its pid, and the daemon is left as it is", async () => {
    const { dir, daemon, resume } = await daemonStopped("stop-daemon-still-starting");
    const run = await ghostly(["--home", dir, "daemon", "stop", "--timeout", "1"], { env });
    expect(error(run, "timeout", 4).message).toBe(`The daemon (process ${daemon.child.pid}) is still starting after 1 s; ghostly daemon status shows when it is up`);
    resume();
    await daemon.waitFor((line) => line.daemon === "ready", 30_000);
    expect(ok(await ghostly(["--home", dir, "daemon", "status"], { env }))).toMatchObject({ running: true, pid: daemon.child.pid });
  });

  it("daemon restart stops it once its socket answers and starts a fresh one, instead of failing busy", async () => {
    const { dir, daemon, resume } = await daemonStopped("restart-daemon-starting");
    const restart = ghostly(["--home", dir, "daemon", "restart"], { env });
    await new Promise((r) => setTimeout(r, 1_500));
    resume();
    const restarted = ok(await restart);
    try {
      expect(restarted).toMatchObject({ restarted: true, stopped: daemon.child.pid, daemon: "started" });
      expect(restarted.pid).not.toBe(daemon.child.pid);
      expect(await daemon.exited()).toBe(0);
      expect(ok(await ghostly(["--home", dir, "daemon", "status"], { env }))).toMatchObject({ running: true, pid: restarted.pid });
    } finally {
      await ghostly(["--home", dir, "daemon", "stop"], { env });
    }
  });

  it("a one-shot waits past its 5 s for a daemon that takes longer to start, and goes through it", async () => {
    const { dir, resume } = await daemonStopped("one-shot-slow-daemon-start");
    const run = ghostly(["--home", dir, "chat", "list"], { env });
    await new Promise((r) => setTimeout(r, 7_000));
    resume();
    expect(ok(await run)).toEqual({ chats: [] });
  });

  it("a one-shot that finds the daemon still starting after its wait is answered busy naming the daemon, not another command", async () => {
    const dir = home("one-shot-daemon-never-up");
    ok(await ghostly(["--home", dir, "settings", "get"], { env }));
    const paths = profilePaths(dir, "default");
    // This test's own process stands in for a daemon that marked its start and never listens.
    writeFileSync(paths.lock, String(process.pid));
    writeFileSync(startingPath(paths.dir), String(process.pid));
    const started = Date.now();
    const run = await ghostly(["--home", dir, "chat", "list"], { env });
    expect(Date.now() - started).toBeGreaterThanOrEqual(30_000);
    expect(error(run, "busy", 1).message).toBe(`Profile default is in use by its daemon (process ${process.pid}), which was still starting after 30 s: ghostly daemon status shows when it is up`);
    expect(run.json.error).toMatchObject({ details: { pid: process.pid } });
  });
});
