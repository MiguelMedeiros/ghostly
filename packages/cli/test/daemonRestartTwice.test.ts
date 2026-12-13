// covers: headless.daemon
import { existsSync, writeFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ghostly, home, hyperdhtTestnet, localRelay, ok } from "./support/cli";

/**
 * Two `daemon restart` at once: the first one's claim on the profile stood for both, so the second one's child was
 * refused, and the second answered busy with "The daemon (process <old>) was stopped: start it again with ghostly
 * daemon --detach" while the first one's new daemon, of this release, ran. Following that advice only answered busy.
 *
 * Whichever order their steps take, both answer restarted and exit 0, and the daemon the last answer names runs. Each
 * order is taken on purpose here (GHOSTLY_TEST_GATE holds a restart at a step until the test lets it go), and once as
 * the machine runs them.
 */
describe.skipIf(process.platform === "win32")("two daemon restarts at once", { timeout: 180_000 }, () => {
  let relay: { url: string; server: HttpServer };
  let dht: { bootstrap: string; destroy(): Promise<void> };
  let env: NodeJS.ProcessEnv;
  const dirs: string[] = [];

  beforeAll(async () => {
    relay = await localRelay();
    dht = await hyperdhtTestnet();
    env = { GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap, GHOSTLY_PKARR_RELAYS: relay.url };
  }, 30_000);

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => ghostly(["--home", dir, "daemon", "stop"], { env })));
    await dht?.destroy();
    relay?.server.close();
  }, 30_000);

  /** A profile whose daemon runs: its folder and that daemon's pid. */
  async function withDaemon(name: string): Promise<{ dir: string; old: number }> {
    const dir = home(name);
    dirs.push(dir);
    ok(await ghostly(["--home", dir, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    const first = ok(await ghostly(["--home", dir, "daemon", "--detach", "--timeout", "30"], { env }));
    return { dir, old: first.pid as number };
  }

  const STEPS = ["restart", "stop", "spawn", "spawned", "kept"] as const;
  type Step = (typeof STEPS)[number];

  /** The gates of one restart, every step open but `held`. */
  function gates(dir: string, who: string, ...held: Step[]) {
    const base = join(dir, `gate-${who}`);
    const open = (...steps: Step[]) => { for (const step of steps) writeFileSync(`${base}.${step}`, ""); };
    open(...STEPS.filter((step) => !held.includes(step)));
    return { base, open, reached: (step: Step) => existsSync(`${base}.${step}.reached`) };
  }

  const restart = (dir: string, gate?: string) =>
    ghostly(["--home", dir, "daemon", "restart", "--timeout", "30"], { env: gate ? { ...env, GHOSTLY_TEST_GATE: gate } : env });
  const status = async (dir: string) => ok(await ghostly(["--home", dir, "daemon", "status"], { env }));

  async function until(what: string, check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`not seen in ${ms} ms: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  /**
   * What two restarts at once promise, in any order: both restarted, and the daemon `daemon status` shows is the one the
   * last answer names. One daemon started: the other answer names it, `concurrent`, having stopped the old one too or
   * nothing. Two started (the second came once the first was done): the second stopped the first's.
   */
  function expectBothRestarted(old: number, answers: Record<string, unknown>[], running: Record<string, unknown>): void {
    expect(running).toMatchObject({ running: true, mode: "daemon" });
    for (const answer of answers) {
      expect(answer).toMatchObject({ restarted: true, daemon: "started", pid: expect.any(Number) });
      expect(answer.pid).not.toBe(old);
    }
    expect(answers.map((answer) => answer.stopped)).toContain(old);
    const [a, b] = answers;
    if (a.pid === b.pid) {
      expect(running.pid).toBe(a.pid);
      expect(answers.filter((answer) => answer.concurrent === true)).toHaveLength(1);
      for (const answer of answers) expect([old, null]).toContain(answer.stopped);
      return;
    }
    for (const answer of answers) expect(answer).not.toHaveProperty("concurrent");
    const [first, second] = a.stopped === old ? [a, b] : [b, a];
    expect(first.stopped).toBe(old);
    expect(second.stopped).toBe(first.pid);
    expect(running.pid).toBe(second.pid);
  }

  it("the second comes once the first stopped the old daemon, before the first started its own: it names that one, having stopped nothing", async () => {
    const { dir, old } = await withDaemon("restart-twice-gap");
    const a = gates(dir, "a", "spawn"), b = gates(dir, "b", "restart");
    const second = restart(dir, b.base);
    await until("the second restart waits", () => b.reached("restart"));
    const first = restart(dir, a.base);
    await until("the first restart stopped the old daemon", () => a.reached("spawn"));
    expect(alive(old)).toBe(false);
    b.open("restart");
    await until("the second restart starts a daemon of its own", () => b.reached("spawn"));
    a.open("spawn");
    const answers = [ok(await first), ok(await second)];
    const running = await status(dir);
    expectBothRestarted(old, answers, running);
    expect(answers[0]).toMatchObject({ stopped: old, pid: running.pid });
    expect(answers[0]).not.toHaveProperty("concurrent");
    expect(answers[1]).toMatchObject({ stopped: null, pid: running.pid, concurrent: true });
  });

  it("both find the old daemon: the first stops it, the second waits for the first and names its daemon", async () => {
    const { dir, old } = await withDaemon("restart-twice-old");
    const a = gates(dir, "a", "stop"), b = gates(dir, "b", "restart");
    const second = restart(dir, b.base);
    await until("the second restart waits", () => b.reached("restart"));
    const first = restart(dir, a.base);
    await until("the first restart found the old daemon", () => a.reached("stop"));
    b.open("restart");
    await until("the second restart found the old daemon", () => b.reached("kept") || b.reached("stop"));
    a.open("stop");
    const answers = [ok(await first), ok(await second)];
    const running = await status(dir);
    expectBothRestarted(old, answers, running);
    expect(answers[0]).toMatchObject({ stopped: old, pid: running.pid });
    expect(answers[1]).toMatchObject({ stopped: null, pid: running.pid, concurrent: true });
  });

  it("the second finds the first's new daemon before the first saw it answer: it does not stop it under the first", async () => {
    const { dir, old } = await withDaemon("restart-twice-new");
    const a = gates(dir, "a", "spawned"), b = gates(dir, "b", "restart");
    const second = restart(dir, b.base);
    await until("the second restart waits", () => b.reached("restart"));
    const first = restart(dir, a.base);
    await until("the first restart started its daemon", () => a.reached("spawned"));
    let started = 0;
    await until("the first restart's daemon answers", async () => {
      const now = await status(dir);
      started = now.pid as number;
      return now.running === true && started !== old;
    });
    b.open("restart");
    // Stopping it there failed the first restart ("start it again") while the second one's daemon came up.
    await until("the second restart found that daemon", () => b.reached("kept") || !alive(started));
    a.open("spawned");
    const answers = [ok(await first), ok(await second)];
    const running = await status(dir);
    expectBothRestarted(old, answers, running);
    expect(answers[0]).toMatchObject({ stopped: old, pid: started });
  });

  it("the second comes once the first answered: it restarts the first one's daemon", async () => {
    const { dir, old } = await withDaemon("restart-twice-after");
    const b = gates(dir, "b", "restart");
    const second = restart(dir, b.base);
    await until("the second restart waits", () => b.reached("restart"));
    const first = ok(await restart(dir));
    b.open("restart");
    const answers = [first, ok(await second)];
    const running = await status(dir);
    expectBothRestarted(old, answers, running);
    expect(answers[1]).toMatchObject({ stopped: first.pid, pid: running.pid });
  });

  it("both answer restarted, naming the daemon that runs; a restart alone answers as before", async () => {
    const { dir, old } = await withDaemon("restart-twice");
    const answers = (await Promise.all([0, 1].map(() => restart(dir)))).map(ok);
    const running = await status(dir);
    expectBothRestarted(old, answers, running);

    const alone = ok(await restart(dir));
    expect(alone).toMatchObject({ restarted: true, stopped: running.pid, daemon: "started" });
    expect(alone).not.toHaveProperty("concurrent");
    expect(await status(dir)).toMatchObject({ running: true, pid: alone.pid });
  });
});
