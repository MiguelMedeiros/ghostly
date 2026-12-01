// covers: headless.daemon
import type { Server as HttpServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ghostly, home, hyperdhtTestnet, localRelay, ok } from "./support/cli";

/**
 * Two `daemon restart` at once: the first one's claim on the profile stood for both, so the second one's child was
 * refused, and the second answered busy with "The daemon (process <old>) was stopped: start it again with ghostly
 * daemon --detach" while the first one's new daemon, of this release, ran. Following that advice only answered busy.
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

  it("both answer restarted, naming the daemon that runs; a restart alone answers as before", async () => {
    const dir = home("restart-twice");
    dirs.push(dir);
    ok(await ghostly(["--home", dir, "settings", "set", "relays", JSON.stringify([relay.url])], { env }));
    const first = ok(await ghostly(["--home", dir, "daemon", "--detach", "--timeout", "30"], { env }));
    const [a, b] = await Promise.all([0, 1].map(() => ghostly(["--home", dir, "daemon", "restart", "--timeout", "30"], { env })));
    const answers = [ok(a), ok(b)];
    const running = ok(await ghostly(["--home", dir, "daemon", "status"], { env }));
    expect(running).toMatchObject({ running: true, mode: "daemon" });
    expect(running.pid).not.toBe(first.pid);
    for (const answer of answers) expect(answer).toMatchObject({ restarted: true, stopped: first.pid, daemon: "started", pid: running.pid });
    // The one whose start was refused says so: the daemon it names was started by the other.
    expect(answers.filter((answer) => answer.concurrent === true)).toHaveLength(1);

    const alone = ok(await ghostly(["--home", dir, "daemon", "restart", "--timeout", "30"], { env }));
    expect(alone).toMatchObject({ restarted: true, stopped: running.pid, daemon: "started" });
    expect(alone).not.toHaveProperty("concurrent");
    expect(ok(await ghostly(["--home", dir, "daemon", "status"], { env }))).toMatchObject({ running: true, pid: alone.pid });
  });
});
