// covers: headless.groups, headless.group-admin
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { error, ghostly, home, hyperdhtTestnet, localRelay, ok, Running } from "./support/cli";

/**
 * A one-shot `group accept` (an invitation that came over a 1:1 chat) and `group invite` over a paired chat, with no
 * daemon: the one-shot started its chats and called the engine at once, before the chat had connected, and was refused
 * every time with the contact online ("The contact who invited you is not connected", "This contact is not connected
 * right now"), a retry hitting the same race. They wait for the chat now, bounded, and say so when it never came.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("one-shot group accept and invite over a paired chat", { timeout: 240_000 }, () => {
  const dave = home("link-dave"), erin = home("link-erin");
  const ids: Record<string, string> = {};
  let relays: Awaited<ReturnType<typeof localRelay>>[], dht: Awaited<ReturnType<typeof hyperdhtTestnet>>;
  let daveEnv: NodeJS.ProcessEnv, erinEnv: NodeJS.ProcessEnv, erinDaemon: Running;
  const running: Running[] = [];
  const D = (args: string[], env: NodeJS.ProcessEnv = {}) => ghostly(["--home", dave, ...args], { env: { ...daveEnv, ...env } });
  const E = (...args: string[]) => ghostly(["--home", erin, ...args], { env: erinEnv });
  /** Asks `read` again each second until `done`, for up to `seconds`. */
  async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, seconds = 60): Promise<T> {
    for (let i = 0; ; i++) {
      const value = await read();
      if (done(value)) return value;
      if (i >= seconds) throw new Error(`not yet: ${JSON.stringify(value)}`);
      await sleep(1000);
    }
  }
  const groupsOf = async (run: (...a: string[]) => Promise<Awaited<ReturnType<typeof ghostly>>>) =>
    ok(await run("group", "list")).groups as { id: string; status: string | null; members?: unknown }[];

  beforeAll(async () => {
    relays = [await localRelay()];
    dht = await hyperdhtTestnet();
    daveEnv = erinEnv = { GHOSTLY_PKARR_RELAYS: relays[0].url, GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap, GHOSTLY_TEST_RELAY_REQUESTS_PER_MINUTE: "Infinity" };
    ok(await D(["profile", "set", "--name", "Dave"]));
    ok(await E("profile", "set", "--name", "Erin"));
    erinDaemon = new Running(["--home", erin, "daemon"], erinEnv);
    const daveDaemon = new Running(["--home", dave, "daemon"], daveEnv);
    running.push(erinDaemon, daveDaemon);
    await Promise.all([erinDaemon, daveDaemon].map((d) => d.waitFor((l) => l.daemon === "ready")));
    const invite = ok(await E("invite", "create", "--label", "dave"));
    ok(await D(["invite", "join", invite.link as string, "--label", "erin"]));
    ok(await D(["chat", "wait", "erin", "--until", "live", "--timeout", "90"]));
    ok(await E("chat", "wait", "dave", "--until", "live", "--timeout", "90"));
    ids.erin = ok(await D(["chat", "show", "erin"])).id as string;
    // Erin's invitations to Dave, over their chat; Dave's groups, Erin in none of them.
    for (const name of ["Inv", "Inv2", "Inv3"]) {
      ids[name] = ok(await E("group", "create", name, "--mesh")).group as string;
      ok(await E("group", "invite", name, "dave"));
    }
    await until(() => groupsOf((...a) => D(a)), (gs) => ["Inv", "Inv2", "Inv3"].every((n) => gs.some((g) => g.id === ids[n] && g.status === "invited")));
    for (const name of ["Desk", "Desk2"]) ids[name] = ok(await D(["group", "create", name, "--mesh"])).group as string;
    ok(await D(["daemon", "stop"]));
    await daveDaemon.exited(20_000);
  }, 240_000);

  afterAll(async () => {
    await Promise.all(running.map((r) => r.stop()));
    await dht?.destroy();
    for (const relay of relays ?? []) { relay.server.closeAllConnections(); relay.server.close(); }
  }, 30_000);

  it("accepts with the inviter online, and the inviter lets them in", async () => {
    expect(ok(await D(["group", "accept", "Inv"]))).toEqual({ group: ids.Inv });
    const members = await until(async () => ok(await E("group", "show", "Inv")).members as unknown[], (m) => m.length === 2);
    expect(members).toHaveLength(2);
  });

  it("invites with the contact online, and the contact is invited", async () => {
    expect(ok(await D(["group", "invite", "Desk", "erin"])).id).toBe(ids.Desk);
    await until(() => groupsOf(E), (gs) => gs.some((g) => g.id === ids.Desk && g.status === "invited"));
  });

  it("declines as before", async () => {
    expect(ok(await D(["group", "decline", "Inv3"]))).toEqual({ group: ids.Inv3 });
  });

  it("with the contact away, waits a bounded time and says the chat did not connect", async () => {
    await erinDaemon.stop();
    const short = { GHOSTLY_TEST_ONE_SHOT_LINK_MS: "3000" };
    const accepted = error(await D(["group", "accept", "Inv2"], short), "engine", 1);
    expect(accepted.message).toBe(`Chat ${ids.erin}, which the invitation came over, did not connect within 3 s, so it was not accepted: ghostly chat wait ${ids.erin} --until live waits for it, then accept again, or keep this profile online (ghostly daemon --detach)`);
    const invited = error(await D(["group", "invite", "Desk2", "erin"], short), "unavailable", 1);
    expect(invited.message).toBe("Chat erin did not connect within 3 s, so no invitation went out: ghostly chat wait erin --until live waits for it, then invite again, or keep this profile online (ghostly daemon --detach)");
    // Nothing was answered or sent: the invitation still waits, and Desk2 still has Dave alone.
    expect((await groupsOf((...a) => D(a))).find((g) => g.id === ids.Inv2)?.status).toBe("invited");
    expect(ok(await D(["group", "show", "Desk2"])).members).toHaveLength(1);
  });

  // A chat on DHT only never opens a session: nothing to wait for, refused at once as before.
  it("does not wait on a chat kept on DHT only", async () => {
    ok(await D(["chat", "transport", "erin", "dht"]));
    const started = Date.now();
    const refused = error(await D(["group", "invite", "Desk2", "erin"], { GHOSTLY_TEST_ONE_SHOT_LINK_MS: "90000" }), "unavailable", 1);
    expect(refused.message).toBe("This contact is not connected right now. Invite them when they are online.");
    expect(Date.now() - started).toBeLessThan(45_000);
  });
});
