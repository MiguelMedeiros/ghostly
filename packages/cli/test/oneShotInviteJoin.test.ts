import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ghostly, home, hyperdhtTestnet, localRelay, ok, Running, type LocalRelay } from "./support/cli";
// covers: headless.cli

/**
 * A one-shot `invite join` (no daemon) starts the joined chat only. It started every saved chat too, each of which put
 * its records and its leave packet on the relays: from about 10 saved chats that was the relays' whole minute, the
 * join's own publishes and reads waited behind them, and the one-shot waited its whole 60 s and left unpaired.
 */
describe("a one-shot invite join in a profile with many chats", { timeout: 240_000 }, () => {
  let relay: LocalRelay;
  let dht: Awaited<ReturnType<typeof hyperdhtTestnet>>;
  const inviter = home("one-shot-join-inviter"), joiner = home("one-shot-join-joiner");
  const running: Running[] = [];
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    relay = await localRelay();
    dht = await hyperdhtTestnet();
    env = { GHOSTLY_PKARR_RELAYS: relay.url, GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap };
    // Twelve saved chats on the joiner's side (invites nobody used yet), made through a daemon, then stopped.
    const daemon = new Running(["--home", joiner, "daemon"], env);
    await daemon.waitFor((line) => line.daemon === "ready");
    for (let i = 0; i < 12; i++) ok(await ghostly(["--home", joiner, "invite", "create", "--label", `saved${i}`], { env }));
    ok(await ghostly(["--home", joiner, "daemon", "stop"], { env }));
    await daemon.exited(30_000);
    // The inviter stays online on its daemon.
    const online = new Running(["--home", inviter, "daemon"], env);
    running.push(online);
    await online.waitFor((line) => line.daemon === "ready");
  }, 180_000);
  afterAll(async () => {
    await Promise.all(running.map((r) => r.stop()));
    await dht?.destroy();
    relay?.close();
  }, 30_000);

  it("pairs in a few seconds", async () => {
    const { link } = ok(await ghostly(["--home", inviter, "invite", "create", "--label", "joiner"], { env })) as { link: string };
    const started = Date.now();
    const joined = ok(await ghostly(["--home", joiner, "invite", "join", link, "--label", "inviter"], { env }));
    expect({ paired: joined.paired, fast: Date.now() - started < 20_000 }).toEqual({ paired: true, fast: true });
    // The inviter has it paired too. The join answered `paired` as soon as it had the inviter's key, which comes in the
    // invite, and left: its goodbye replaced its knock on the relays before the inviter read it, so the inviter's chat
    // stayed `waiting` for good ("Nobody joined this chat yet").
    ok(await ghostly(["--home", inviter, "chat", "wait", "joiner", "--until", "paired", "--timeout", "15"], { env }));
    // Joined again (the same invite, now a saved chat of this profile): that chat starts, and the answer is the same chat.
    const again = ok(await ghostly(["--home", joiner, "invite", "join", link], { env }));
    expect(again).toMatchObject({ chat: joined.chat, paired: true });
    expect((ok(await ghostly(["--home", joiner, "chat", "list"], { env })).chats as unknown[]).length).toBe(13);
  });
});
