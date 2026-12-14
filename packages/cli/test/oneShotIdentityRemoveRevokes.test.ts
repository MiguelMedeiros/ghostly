import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ghostly, home, localRelay, ok, Running, type LocalRelay } from "./support/cli";
// covers: headless.identities, headless.one-shot

/**
 * `identity remove` of a proof shared in a chat revokes it: a record its proof key publishes on Pkarr, for contacts the
 * app never reconnects to. The engine published it without waiting, and a one-shot ended before it reached any relay:
 * someone who only runs one-shots never revoked a removed proof (the next daemon start was the first to publish it).
 *
 * A one-shot remove starts only the chats the proof is still shared in: it started every saved chat and group, which
 * put their records and leave packets on the relays, 34 requests with 12 chats and 3 groups for a proof shared nowhere.
 */
describe("a one-shot identity remove", { timeout: 180_000 }, () => {
  const dir = home("one-shot-identity-remove");
  let relay: LocalRelay;
  let env: NodeJS.ProcessEnv;
  let daemon: Running | undefined;
  const ids: string[] = [];
  const proofKeys: string[] = [];
  afterAll(async () => { await daemon?.stop(); relay?.close(); });

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    for (const label of ["bob", "carol", "dave", "erin", "frank"]) ok(await ghostly(["--home", dir, "invite", "create", "--label", label], { env }));
    ok(await ghostly(["--home", dir, "group", "create", "Crew"], { env }));
    // A draft lives in the engine: the proofs are made through a daemon, then everything else is one-shots.
    daemon = new Running(["--home", dir, "daemon"], env);
    await daemon.waitFor((l) => l.daemon === "ready");
    for (const name of ["shared", "never"]) {
      const key = join(dir, `id_${name}`);
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "bot", "-f", key]);
      const pub = readFileSync(`${key}.pub`, "utf8").trim();
      const started = ok(await ghostly(["--home", dir, "identity", "add", "ssh", pub, "--signer", "ssh-keygen", "--days", "30"], { env }));
      const signature = execFileSync("ssh-keygen", ["-Y", "sign", "-n", "ghostly", "-f", key], { input: started.statement as string }).toString();
      ids.push((ok(await ghostly(["--home", dir, "identity", "complete", started.draft as string], { env, input: signature })).proof as { id: string }).id);
      proofKeys.push(/the Ghostly key (\S+)/.exec(started.statement as string)![1].replace(/[.,;]$/, ""));
    }
    await daemon.stop();
    daemon = undefined;
  }, 120_000);

  it("publishes the revocation of a shared proof before it ends, and starts no chat it was not shared in", async () => {
    ok(await ghostly(["--home", dir, "identity", "share", "bob", ids[0]], { env }));
    // The one chat it is shared in, alone: what `identity share` to that chat asks of the relay.
    relay.requests.length = 0;
    ok(await ghostly(["--home", dir, "identity", "share", "bob", ids[0]], { env }));
    const oneChat = relay.requests.length;
    relay.requests.length = 0;
    relay.puts.length = 0;
    expect(ok(await ghostly(["--home", dir, "identity", "remove", ids[0]], { env }))).toEqual({ removed: ids[0] });
    expect(relay.puts).toContain(proofKeys[0]);
    // Five chats and a group started made three to four times as many.
    expect(relay.requests.length).toBeLessThanOrEqual(oneChat + 2);
  });

  it("asks nothing of the relays for a proof never shared", async () => {
    relay.requests.length = 0;
    expect(ok(await ghostly(["--home", dir, "identity", "remove", ids[1]], { env }))).toEqual({ removed: ids[1] });
    expect(relay.requests).toEqual([]);
  });

});
