import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { greeting, newDaemonSecret, proof } from "../src/daemonProof";
import { privateFolder } from "../src/privateFolder";
import { createProfile, lockOwner, profilePaths } from "../src/profiles";
import { daemonSocket, error, ghostly, home, hyperdhtTestnet, localRelay, ok, Running } from "./support/cli";
// covers: headless.daemon, headless.cli

/** A daemon started before an upgrade: commands say so, and `daemon restart` runs the new code. */
let relay: { url: string; server: HttpServer };
let dht: { bootstrap: string; destroy(): Promise<void> };
let env: NodeJS.ProcessEnv;
const dir = home("restart");

beforeAll(async () => {
  relay = await localRelay();
  dht = await hyperdhtTestnet();
  env = { GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap, GHOSTLY_PKARR_RELAYS: relay.url };
}, 30_000);

afterAll(async () => {
  await ghostly(["--home", dir, "daemon", "stop"], { env });
  await dht?.destroy();
  relay?.server.close();
}, 30_000);

describe("the daemon's version", { timeout: 120_000 }, () => {
  it("a command warns on stderr when the daemon runs another release, and still answers", async () => {
    const other = home("old-daemon");
    createProfile(other, "default");
    const { socket, dir: profileDir } = profilePaths(other, "default");
    // Where a long temp folder puts the socket (macOS's /var/folders/…): in a folder of /tmp, made as the daemon makes it.
    const outside = dirname(socket) !== profileDir;
    if (outside) privateFolder(dirname(socket), "the test's daemon will not put its socket there");
    // A daemon of another release that has the greeting and the hello already: it proves itself, then answers as an
    // older one. It runs in this process, which holds the profile as a daemon does.
    const secret = newDaemonSecret(profileDir);
    writeFileSync(profilePaths(other, "default").lock, String(process.pid));
    const methods: string[] = [];
    const server: Server = createServer((connection) => {
      connection.write(JSON.stringify(greeting(secret)) + "\n");
      createInterface({ input: connection }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line) as { id: number; method: string; params: { nonce?: string } };
        methods.push(method);
        if (method === "daemon.hello") { connection.write(JSON.stringify({ id, result: { proof: proof(secret, "daemon", params.nonce!) } }) + "\n"); return; }
        // Its clock off too: `daemon status` says the note on stderr and keeps it out of the JSON.
        const status = { version: "0.0.1", profile: "default", clockOffMs: 1_800_000, warning: "the clock note" };
        connection.write(JSON.stringify({ id, result: method === "status" ? status : { chats: [] } }) + "\n");
      });
    });
    await new Promise<void>((listening, failed) => { server.once("error", failed); server.listen(socket, listening); });
    try {
      const listed = await ghostly(["--home", other, "chat", "list"]);
      expect(ok(listed)).toEqual({ chats: [] });
      expect(listed.stderr).toContain(`the daemon runs 0.0.1 and this command is ${packageJson.version}`);
      expect(listed.stderr).toContain("ghostly daemon restart");
      // A daemon whose hello says no version (one before it did) is asked `status` for it, after the read went.
      expect(methods).toEqual(["daemon.hello", "chat.list", "status"]);
      const status = await ghostly(["--home", other, "daemon", "status"]);
      expect(ok(status)).toMatchObject({ running: true, clockOffMs: 1_800_000 });
      expect(status.json).not.toHaveProperty("warning");
      expect(status.stderr).toContain("ghostly: the clock note");
    } finally {
      server.close();
      rmSync(outside ? dirname(socket) : socket, { recursive: true, force: true });
    }
  });

  it("a daemon whose hello says its version is asked no `status` ahead of a command: that built every chat's view", async () => {
    for (const version of ["0.0.1", packageJson.version]) {
      const other = home(`hello-version-${version}`);
      createProfile(other, "default");
      const { socket, dir: profileDir } = profilePaths(other, "default");
      const outside = dirname(socket) !== profileDir;
      if (outside) privateFolder(dirname(socket), "the test's daemon will not put its socket there");
      const secret = newDaemonSecret(profileDir);
      writeFileSync(profilePaths(other, "default").lock, String(process.pid));
      const methods: string[] = [];
      const server: Server = createServer((connection) => {
        connection.write(JSON.stringify(greeting(secret)) + "\n");
        createInterface({ input: connection }).on("line", (line) => {
          const { id, method, params } = JSON.parse(line) as { id: number; method: string; params: { nonce?: string } };
          methods.push(method);
          if (method === "daemon.hello") { connection.write(JSON.stringify({ id, result: { proof: proof(secret, "daemon", params.nonce!), version } }) + "\n"); return; }
          connection.write(JSON.stringify({ id, result: method === "status" ? { version } : { sent: true } }) + "\n");
        });
      });
      await new Promise<void>((listening, failed) => { server.once("error", failed); server.listen(socket, listening); });
      try {
        // A write waits for the check before it goes; a read goes at once.
        const sent = await ghostly(["--home", other, "send", "bob", "hi", "--wait", "none"]);
        expect(ok(sent)).toEqual({ sent: true });
        const listed = await ghostly(["--home", other, "chat", "list"]);
        expect(ok(listed)).toEqual({ sent: true });
        expect(methods).toEqual(["daemon.hello", "chat.send", "daemon.hello", "chat.list"]);
        if (version === packageJson.version) {
          expect(sent.stderr).toBe("");
          expect(listed.stderr).toBe("");
        } else {
          expect(sent.stderr).toContain(`the daemon runs 0.0.1 and this command is ${packageJson.version}`);
          expect(listed.stderr).toContain(`the daemon runs 0.0.1 and this command is ${packageJson.version}`);
        }
      } finally {
        server.close();
        rmSync(outside ? dirname(socket) : socket, { recursive: true, force: true });
      }
    }
  });

  it("daemon restart stops the running one and starts this release; with none running it starts one", async () => {
    ok(await ghostly(["--home", dir, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    // The socket, running or not: the examples on the socket API are told to take it from here.
    expect(ok(await ghostly(["--home", dir, "daemon", "status"], { env }))).toEqual({ running: false, profile: "default", socket: profilePaths(dir, "default").socket });
    const first = ok(await ghostly(["--home", dir, "daemon", "restart"], { env }));
    expect(first).toMatchObject({ restarted: true, stopped: null, before: null, version: packageJson.version, daemon: "started" });
    const second = await ghostly(["--home", dir, "daemon", "restart"], { env });
    expect(ok(second)).toMatchObject({ restarted: true, stopped: first.pid, before: packageJson.version, version: packageJson.version });
    expect(second.json.pid).not.toBe(first.pid);
    const status = await ghostly(["--home", dir, "daemon", "status"], { env });
    expect(ok(status)).toMatchObject({ running: true, pid: second.json.pid, version: packageJson.version, socket: second.json.socket });
    expect(status.stderr).not.toContain("the daemon runs");
    const listed = await ghostly(["--home", dir, "chat", "list"], { env });
    expect(ok(listed)).toEqual({ chats: [] });
    expect(listed.stderr).toBe("");
  });

  it("daemon restart on a daemon that does not answer ends it, SIGTERM then SIGKILL, and starts a fresh one", async () => {
    const wedged = home("wedged-restart");
    ok(await ghostly(["--home", wedged, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    const paths = profilePaths(wedged, "default");
    // A daemon whose event loop wedged: its socket accepts and never answers, and it holds the profile; one that
    // ignores SIGTERM, as a loop that runs no handler does. The version probe ahead of the stop gets no answer either.
    const stuck = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); require("node:net").createServer(() => {}).listen(process.argv[1], () => process.stdout.write("ready\\n"))', daemonSocket(paths)], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => stuck.stdout!.once("data", () => resolve()));
      writeFileSync(paths.lock, String(stuck.pid));
      const ended = new Promise<string | null>((resolve) => stuck.once("exit", (_, signalName) => resolve(signalName)));
      const restarted = await ghostly(["--home", wedged, "daemon", "restart", "--timeout", "1"], { env });
      // One second a step, the fresh daemon's start too: on a busy machine it is still starting when that ends, and the
      // restart says so (`timeout`, its pid) as documented; it is up a moment later. A train batch's runner, 2026-11-07.
      let fresh: number;
      if (restarted.code === 0) {
        expect(ok(restarted)).toMatchObject({ restarted: true, stopped: stuck.pid, before: null, version: packageJson.version, daemon: "started" });
        fresh = restarted.json.pid as number;
      } else {
        expect(error(restarted, "timeout", 4).message).toContain("is still starting");
        fresh = (restarted.json.error as { details: { pid: number } }).details.pid;
      }
      expect(fresh).not.toBe(stuck.pid);
      expect(restarted.stderr).toContain(`process ${stuck.pid}) did not answer daemon.stop in 1 s: stopping it with SIGTERM`);
      expect(restarted.stderr).toContain("did not stop on SIGTERM in 1 s: killing it");
      expect(await ended).toBe("SIGKILL");
      await expect.poll(async () => (await ghostly(["--home", wedged, "daemon", "status"], { env })).json, { timeout: 20_000 }).toMatchObject({ running: true, pid: fresh });
    } finally {
      stuck.kill("SIGKILL");
      await ghostly(["--home", wedged, "daemon", "stop"], { env });
    }
  });

  it("daemon status and daemon stop on a profile that does not exist say so; `default` is not made by asking", async () => {
    const typo = home("no-such-profile");
    createProfile(typo, "bot");
    const message = 'No profile "nobody" (ghostly profile list, or ghostly profile create nobody)';
    expect(error(await ghostly(["--home", typo, "-p", "nobody", "daemon", "status"], { env }), "not_found", 3).message).toBe(message);
    expect(error(await ghostly(["--home", typo, "-p", "nobody", "daemon", "stop"], { env }), "not_found", 3).message).toBe(message);
    expect(existsSync(profilePaths(typo, "nobody").dir)).toBe(false);
    // A profile that exists and `default`, which is made on first use, are only not running.
    expect(ok(await ghostly(["--home", typo, "-p", "bot", "daemon", "status"], { env }))).toMatchObject({ running: false, profile: "bot" });
    expect(ok(await ghostly(["--home", typo, "-p", "default", "daemon", "status"], { env }))).toMatchObject({ running: false, profile: "default" });
    expect(error(await ghostly(["--home", typo, "-p", "default", "daemon", "stop"], { env }), "not_found", 3).message).toBe("No daemon runs profile default");
    expect(existsSync(profilePaths(typo, "default").dir)).toBe(false);
  });

  it("daemon --detach on a profile another process holds says busy and names that process", async () => {
    const held = home("held");
    createProfile(held, "default");
    // This test's own process stands in for a one-shot command that opened the profile in process.
    writeFileSync(profilePaths(held, "default").lock, String(process.pid));
    // It is waited for until the timeout, as a one-shot that ends in a moment is: this one never lets go.
    const started = await ghostly(["--home", held, "daemon", "--detach", "--timeout", "1"], { env });
    expect(error(started, "busy", 1).message).toContain(`in use by process ${process.pid}`);
    expect(started.json.error).toMatchObject({ details: { pid: process.pid } });
  });

  it("daemon restart waits for a one-shot that holds the profile for a moment, and starts the daemon once it let go", async () => {
    const moment = home("restart-one-shot");
    ok(await ghostly(["--home", moment, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    // A one-shot command (a bot's `send`) that opened the profile and ends 1.5 s later.
    const oneShot = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], { stdio: "ignore" });
    try {
      writeFileSync(profilePaths(moment, "default").lock, String(oneShot.pid));
      const restarted = await ghostly(["--home", moment, "daemon", "restart"], { env });
      expect(ok(restarted)).toMatchObject({ restarted: true, stopped: null, daemon: "started" });
      expect(ok(await ghostly(["--home", moment, "daemon", "status"], { env }))).toMatchObject({ running: true, pid: restarted.json.pid });
    } finally {
      oneShot.kill("SIGKILL");
      await ghostly(["--home", moment, "daemon", "stop"], { env });
    }
  });

  it("a foreground daemon waits for a one-shot that holds the profile for a moment, as a service manager starts it", async () => {
    const moment = home("foreground-one-shot");
    ok(await ghostly(["--home", moment, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    // A one-shot command (a bot's `send` in the gap of a service restart) that opened the profile and ends 1.5 s later.
    const oneShot = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], { stdio: "ignore" });
    writeFileSync(profilePaths(moment, "default").lock, String(oneShot.pid));
    const daemon = new Running(["--home", moment, "daemon"], env);
    try {
      expect(await daemon.waitFor((line) => "daemon" in line)).toMatchObject({ daemon: "ready", profile: "default" });
      expect(ok(await ghostly(["--home", moment, "daemon", "status"], { env }))).toMatchObject({ running: true });
    } finally {
      oneShot.kill("SIGKILL");
      await daemon.stop();
    }
  });

  it("a foreground daemon on a profile still held at its --timeout says busy and names the holder", async () => {
    const held = home("foreground-held");
    createProfile(held, "default");
    // This test's own process stands in for a one-shot command that never lets go.
    writeFileSync(profilePaths(held, "default").lock, String(process.pid));
    const started = await ghostly(["--home", held, "daemon", "--timeout", "1"], { env });
    expect(error(started, "busy", 1).message).toContain(`in use by process ${process.pid}`);
    expect(started.json.error).toMatchObject({ details: { pid: process.pid } });
  });

  it("daemon restart whose start loses the profile after the stop says the daemon was stopped and how to start it", async () => {
    const lost = home("restart-lost");
    ok(await ghostly(["--home", lost, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    const daemon = ok(await ghostly(["--home", lost, "daemon", "--detach"], { env }));
    const paths = profilePaths(lost, "default");
    // A process that takes the profile the moment the stopped daemon frees it, and keeps it.
    const taker = spawn(process.execPath, ["-e", 'const fs = require("node:fs"); const t = setInterval(() => { try { const fd = fs.openSync(process.argv[1], "wx", 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); clearInterval(t); } catch {} }, 5); setTimeout(() => {}, 120000)', paths.lock], { stdio: "ignore" });
    try {
      const restarted = await ghostly(["--home", lost, "daemon", "restart", "--timeout", "5"], { env });
      const failure = error(restarted, "busy", 1);
      expect(failure.message).toBe(`Profile default is in use by process ${taker.pid}. The daemon (process ${daemon.pid}) was stopped: start it again with ghostly daemon --detach`);
      expect(restarted.json.error).toMatchObject({ details: { pid: taker.pid, stopped: daemon.pid } });
    } finally {
      taker.kill("SIGKILL");
      await ghostly(["--home", lost, "daemon", "stop"], { env });
    }
  });

  it("daemon --detach with a timeout shorter than the start says the daemon is still starting, with its pid; 0 or less is a usage error", async () => {
    const slow = home("detach-timeout");
    ok(await ghostly(["--home", slow, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    try {
      for (const timeout of ["0", "-1"]) {
        for (const command of [["daemon", "--detach"], ["daemon", "stop"], ["daemon", "restart"]]) {
          expect(error(await ghostly(["--home", slow, ...command, "--timeout", timeout], { env }), "usage", 2).message).toBe("--timeout takes a number of seconds above 0");
        }
      }
      expect(ok(await ghostly(["--home", slow, "daemon", "status"], { env }))).toMatchObject({ running: false });
      const started = await ghostly(["--home", slow, "daemon", "--detach", "--timeout", "0.01"], { env });
      const failure = error(started, "timeout", 4);
      const pid = (started.json.error as { details?: { pid?: number } }).details?.pid;
      expect(pid).toBeTypeOf("number");
      expect(failure.message).toBe(`The daemon (process ${pid}) is still starting; ghostly daemon status shows when it is up`);
      // It was not given up on: it comes up, and it is the one named.
      const until = Date.now() + 60_000;
      let status = ok(await ghostly(["--home", slow, "daemon", "status"], { env }));
      while (!status.running && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        status = ok(await ghostly(["--home", slow, "daemon", "status"], { env }));
      }
      expect(status).toMatchObject({ running: true, pid });
    } finally {
      // A daemon started in the background is stopped, once it is up (it may still be starting).
      const until = Date.now() + 60_000;
      while (Date.now() < until && !(await ghostly(["--home", slow, "daemon", "status"], { env })).json.running && lockOwner(profilePaths(slow, "default")) !== null) await new Promise((resolve) => setTimeout(resolve, 250));
      await ghostly(["--home", slow, "daemon", "stop"], { env });
    }
  });

  it("a daemon whose terminal closes (SIGHUP) stops cleanly and frees its profile", async () => {
    const hung = home("hangup");
    ok(await ghostly(["--home", hung, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    const daemon = new Running(["--home", hung, "daemon"], env);
    try {
      const ready = await daemon.waitFor((l) => l.daemon === "ready");
      daemon.child.kill("SIGHUP");
      expect(await daemon.exited(30_000)).toBe(0);
      expect(existsSync(ready.socket as string)).toBe(false);
      expect(existsSync(profilePaths(hung, "default").lock)).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("a daemon whose output nobody reads any more (the process that started it died) still answers and stops on SIGTERM", async () => {
    // A relay that hangs up on every request: after three the daemon says on stderr that it leaves it alone.
    let asked = 0;
    const dead = createHttpServer((request) => { asked++; request.socket.destroy(); });
    await new Promise<void>((listening) => dead.listen(0, "127.0.0.1", listening));
    const deaf = home("deaf"), deafEnv = { ...env, GHOSTLY_PKARR_RELAYS: `http://127.0.0.1:${(dead.address() as AddressInfo).port}` };
    const daemon = new Running(["--home", deaf, "daemon"], deafEnv);
    try {
      await daemon.waitFor((l) => l.daemon === "ready");
      // The read end of its stderr closes, as when its parent is killed: what it writes there fails from now on.
      daemon.child.stderr!.destroy();
      // An invite to publish: what makes the daemon ask its relay. A daemon that turns in circles answers no command.
      const asks = (...args: string[]) => Promise.race([ghostly(["--home", deaf, ...args], { env: deafEnv }), new Promise<never>((_, late) => setTimeout(() => late(new Error(`no answer to ${args.join(" ")} in 15 s`)), 15_000))]);
      ok(await asks("invite", "create", "--label", "nobody"));
      const until = Date.now() + 30_000;
      while (asked < 3 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(asked).toBeGreaterThanOrEqual(3);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(ok(await asks("status")).mode).toBe("daemon");
      daemon.child.kill("SIGTERM");
      expect(await daemon.exited(10_000)).toBe(0);
    } finally {
      daemon.child.kill("SIGKILL");
      dead.close();
    }
  });

  it("engine clearProfileData asks for --yes, says what it removed, and a daemon stops instead of showing what is gone", async () => {
    const cleared = home("clear-profile");
    ok(await ghostly(["--home", cleared, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    ok(await ghostly(["--home", cleared, "invite", "create", "--label", "bob"], { env }));
    ok(await ghostly(["--home", cleared, "group", "create", "team", "--mesh"], { env }));
    const daemon = new Running(["--home", cleared, "daemon"], env);
    try {
      await daemon.waitFor((l) => l.daemon === "ready");
      expect(error(await ghostly(["--home", cleared, "engine", "clearProfileData"], { env }), "confirm", 5).message).toContain("--yes");
      expect(ok(await ghostly(["--home", cleared, "status"], { env }))).toMatchObject({ mode: "daemon", chats: 1, groups: 1 });
      expect(ok(await ghostly(["--home", cleared, "engine", "clearProfileData", "--yes"], { env }))).toEqual({ cleared: { chats: 1, groups: 1 }, stopped: true });
      expect(await daemon.exited(30_000)).toBe(0);
      // The next command opens the emptied profile itself: nothing the daemon held in memory comes back.
      expect(ok(await ghostly(["--home", cleared, "status"], { env }))).toMatchObject({ mode: "one-shot", chats: 0, groups: 0 });
    } finally {
      await daemon.stop();
    }
  });

  it("a listen whose reader leaves (`listen | head -n 1`) stops quietly with exit 0, through a daemon and on its own profile, which it frees", async () => {
    const piped = home("listen-head");
    // A relay that takes its time, as on a loaded host: the poke's invite waits to be published after its event is out.
    const slow = await localRelay(300), slowEnv = { ...env, GHOSTLY_PKARR_RELAYS: slow.url };
    ok(await ghostly(["--home", piped, "settings", "set", "relays", JSON.stringify([slow.url])], { env: slowEnv }));
    for (const withDaemon of [true, false]) {
      if (withDaemon) ok(await ghostly(["--home", piped, "daemon", "--detach"], { env: slowEnv }));
      const listen = new Running(["--home", piped, "listen", "--since", "0"], slowEnv);
      try {
        await listen.waitFor(() => true);
        // The reader takes its one line and goes, as `head -n 1` does: the next event is written to a closed pipe.
        listen.child.stdout!.destroy();
        const poke = await ghostly(["--home", piped, "invite", "create", "--label", "poke"], { env: slowEnv });
        // Through a daemon the poke is answered, whoever stopped reading. With none, the listen is the profile's daemon:
        // the poke's own event stops it, and with it the connection the poke still waits on: after it read the poke's call,
        // which may be done, so a timeout told to check (`daemon-stopped`, exit 4), or before, "The daemon went away". Or an
        // event `--since 0` replays from the pass before stopped it already: its socket is gone and its profile not freed
        // yet, so the poke finds the profile in use by the listen.
        const failed = (poke.json.error as { code?: string } | undefined)?.code;
        if (withDaemon || poke.code === 0) ok(poke);
        else if (failed === "busy") expect(error(poke, "busy", 1).message).toContain(`in use by process ${listen.child.pid}`);
        else if (failed === "timeout") expect((error(poke, "timeout", 4) as { details?: unknown }).details).toEqual({ method: "invite.create", reason: "daemon-stopped" });
        else expect(error(poke, "unavailable", 1).message).toBe("The daemon went away");
        expect(await listen.exited(20_000), `${withDaemon ? "through a daemon" : "no daemon"}: ${listen.stderr}`).toBe(0);
        expect(listen.stderr).not.toContain("EPIPE");
        expect(lockOwner(profilePaths(piped, "default")) !== null).toBe(withDaemon);
      } finally {
        await listen.stop();
        if (withDaemon) await ghostly(["--home", piped, "daemon", "stop"], { env: slowEnv });
      }
    }
    slow.server.close();
  });

  it("a listen that ran the profile and is stopped by daemon stop or restart says so and fails, and the stop says what it ended", async () => {
    const own = home("listen-runs");
    ok(await ghostly(["--home", own, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    for (const sub of ["restart", "stop"] as const) {
      // No daemon: the listen runs the profile.
      const listen = new Running(["--home", own, "listen", "--since", "0"], env);
      try {
        await listen.waitFor((l) => l.type === "daemon.started" && l.listen === true && l.pid === listen.child.pid);
        const result = await ghostly(["--home", own, "daemon", sub], { env });
        expect(ok(result)).toMatchObject({ ...(sub === "restart" ? { restarted: true, stopped: listen.child.pid } : { stopped: true, pid: listen.child.pid }), listen: true });
        expect(result.stderr).toContain(`ghostly: the daemon (process ${listen.child.pid}) was a ghostly listen running the profile: it ended with it.`);
        // Not exit 0 and silence, read as done: a service manager's Restart=on-failure starts it again.
        expect(await listen.exited(20_000)).toBe(1);
        expect(listen.stderr).toContain("ghostly: This listen ran profile default as its daemon, and was stopped over the socket");
        expect(listen.lines.at(-1)).toMatchObject({ error: { code: "unavailable" } });
      } finally {
        await listen.stop();
        if (sub === "restart") ok(await ghostly(["--home", own, "daemon", "stop"], { env }));
      }
    }
    // A daemon that is no listen is stopped as before: no listen in its answer, nothing on stderr about one.
    ok(await ghostly(["--home", own, "daemon", "--detach"], { env }));
    const plain = await ghostly(["--home", own, "daemon", "stop"], { env });
    expect(ok(plain)).not.toHaveProperty("listen");
    expect(plain.stderr).not.toContain("listen");
  });

  it("a listen that runs the profile after a crash hands the gap past the journal's end once, not once per replay", async () => {
    // Found in a bug hunt: the seqs the killed run reserved are a gap numbered as the journal's last event, so each replay
    // of the catch-up gave it again: ~1,000 copies printed (and as many hook runs) before the feed paused.
    const own = home("listen-crash");
    ok(await ghostly(["--home", own, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    const first = new Running(["--home", own, "listen", "--since", "0"], env);
    let last: number;
    try {
      last = (await first.waitFor((l) => l.type === "daemon.started" && l.pid === first.child.pid)).seq as number;
      first.child.kill("SIGKILL");
      await first.exited(20_000);
    } finally { await first.stop(); }
    const again = new Running(["--home", own, "listen", "--since", String(last)], env);
    try {
      await again.waitFor((l) => l.type === "daemon.started" && l.pid === again.child.pid);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const gaps = again.lines.filter((l) => l.type === "events.gap");
      expect(gaps).toHaveLength(1);
      expect(gaps[0]).toMatchObject({ seq: last, from: last + 1 });
    } finally { await again.stop(); }
  });

  it("daemon status says when the daemon is a listen running the profile, as its stop does", async () => {
    const own = home("listen-status");
    ok(await ghostly(["--home", own, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    const listen = new Running(["--home", own, "listen", "--since", "0"], env);
    try {
      await listen.waitFor((l) => l.type === "daemon.started" && l.listen === true && l.pid === listen.child.pid);
      // A `daemon --detach` refused for the listen is looked up here: the restart that would end the listen is not a surprise.
      expect(ok(await ghostly(["--home", own, "daemon", "status"], { env }))).toMatchObject({ running: true, pid: listen.child.pid, listen: true });
      expect(ok(await ghostly(["--home", own, "status"], { env }))).toMatchObject({ mode: "daemon", pid: listen.child.pid, listen: true });
      // Found in a bug hunt: `daemon --detach` (and `daemon`) said "A daemon already runs profile default" of a listen
      // nobody started as one, with no pid and no way out. It names the listen and the step that puts a daemon in its place.
      for (const args of [["daemon", "--detach"], ["daemon"]]) {
        const refused = error(await ghostly(["--home", own, ...args], { env }), "busy", 1) as { message: string; details?: unknown };
        expect(refused.message).toBe(`Profile default is run by a ghostly listen (process ${listen.child.pid}) as its daemon, not by a daemon: ghostly daemon restart starts one in its place and ends that listen; then listen again, through the daemon`);
        expect(refused.details).toEqual({ pid: listen.child.pid, listen: true });
      }
    } finally {
      await listen.stop();
    }
    ok(await ghostly(["--home", own, "daemon", "--detach"], { env }));
    try {
      expect(ok(await ghostly(["--home", own, "daemon", "status"], { env }))).not.toHaveProperty("listen");
    } finally {
      ok(await ghostly(["--home", own, "daemon", "stop"], { env }));
    }
  });

  it("a listen through a daemon that stops says so once on stderr, waits, and says when a daemon answers again", async () => {
    const orphan = home("listen-orphan");
    ok(await ghostly(["--home", orphan, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    ok(await ghostly(["--home", orphan, "daemon", "--detach"], { env }));
    // From the journal's start: on a loaded host the listen subscribes after the invite's `chat.created` is out, and a
    // live-only listen never sees it.
    const listen = new Running(["--home", orphan, "listen", "--since", "0"], env);
    const gone = "ghostly: the daemon of profile default stopped; waiting for it to start again (ghostly daemon --detach)\n";
    const back = "ghostly: the daemon of profile default answers again\n";
    try {
      ok(await ghostly(["--home", orphan, "invite", "create", "--label", "first"], { env }));
      const created = await listen.waitFor((l) => l.type === "chat.created");
      ok(await ghostly(["--home", orphan, "daemon", "stop"], { env }));
      const until = Date.now() + 15_000;
      while (!listen.stderr.includes(gone) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
      // Once, however long the wait: a few more failed tries add nothing.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(listen.stderr).toBe(gone);
      expect(listen.child.exitCode).toBeNull();
      ok(await ghostly(["--home", orphan, "daemon", "--detach"], { env }));
      await listen.waitFor((l) => l.type === "daemon.started" && (l.seq as number) > (created.seq as number));
      expect(listen.stderr).toBe(gone + back);
    } finally {
      await listen.stop();
      await ghostly(["--home", orphan, "daemon", "stop"], { env });
    }
  });
});
