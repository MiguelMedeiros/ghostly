import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ghostly, home, localRelay, ok, type LocalRelay } from "./support/cli";
// covers: headless.cli

/**
 * A one-shot that only reads (status, a chat list, the settings) answers from the profile's store and says nothing to
 * the network. Opened online, each started every chat, put the profile's records on the relays again and waited for
 * its leave packet to be taken: 3 s and more with a slow relay, 10 s with one that does not answer.
 */
describe("a one-shot that only reads", { timeout: 90_000 }, () => {
  let relay: LocalRelay;
  const dir = home("one-shot-reads");
  let env: NodeJS.ProcessEnv;
  let chat: string;
  const reads = () => [
    ["status"], ["chat", "list"], ["chat", "show", chat], ["chat", "history", chat], ["settings", "get"], ["group", "list"], ["profile", "show"], ["events"],
    ["call", "list"], ["call", "auto"], ["app", "served"], ["identity", "providers"], ["identity", "contact", chat], ["service", "peer", chat],
    ["profile", "backup", "--out", join(dir, `full-${++backups}.bak`), "--no-passphrase"], ["profile", "backup", "--out", join(dir, `light-${backups}.bak`), "--no-passphrase", "--light"],
  ];
  let backups = 0;

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    chat = ok(await ghostly(["--home", dir, "invite", "create", "--label", "bob"], { env })).chat as string;
  });
  afterAll(() => relay?.close());

  it("asks the relays nothing", async () => {
    relay.requests.length = 0;
    for (const args of reads()) ok(await ghostly(["--home", dir, ...args], { env }));
    expect(relay.requests).toEqual([]);
  });

  it("refuses a backup with no passphrase before the profile opens", async () => {
    relay.requests.length = 0;
    const missing = await ghostly(["--home", dir, "profile", "backup", "--out", join(dir, "none.bak")], { env: { ...env, GHOSTLY_BACKUP_PASSPHRASE: "" } });
    expect(missing.code).toBe(2);
    expect(relay.requests).toEqual([]);
  });

  it("answers at once when the relay does not answer", async () => {
    relay.silent = true;
    for (const args of reads().slice(0, 3)) {
      const started = Date.now();
      ok(await ghostly(["--home", dir, ...args], { env }));
      expect(Date.now() - started, args.join(" ")).toBeLessThan(5_000);
    }
  });
});
