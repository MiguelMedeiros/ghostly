import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { error, ghostly, home, ok } from "./support/cli";
// @ts-expect-error Native fixture is deliberately directly executable JavaScript.
import { startTestBunker } from "../../browser/test/helpers/nostrBunker.mjs";
// covers: headless.identities

/** A Pkarr relay on loopback that counts each request. */
async function countingRelay() {
  const packets = new Map<string, Buffer>();
  const relay = { url: "", requests: [] as string[], close: () => {} };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (c: Buffer) => chunks.push(c));
    request.on("end", () => {
      relay.requests.push(request.method ?? "?");
      const key = new URL(request.url ?? "/", "http://relay").pathname.slice(1);
      if (request.method === "PUT") {
        packets.set(key, Buffer.concat(chunks));
        response.writeHead(204).end();
        return;
      }
      const packet = packets.get(key);
      response.writeHead(packet ? 200 : 404).end(packet);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  relay.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  relay.close = () => { server.closeAllConnections(); server.close(); };
  return relay;
}

/**
 * One-shot `identity add` and `identity complete` never tell a saved chat or group anything (`identity share` does).
 * Before, `identity complete` opened online with every saved chat started to say `not_found`, and `identity add`
 * checked only the provider id before opening online with every saved chat and group started (22 relay requests at 4
 * chats), even when refusing a two-step proof, a browser-only or unknown signer, a missing or malformed bunker link, a
 * bad subject, or Pubky's max timeout.
 */
describe("one-shot identity add and identity complete start no saved chat", { timeout: 120_000 }, () => {
  let relay: Awaited<ReturnType<typeof countingRelay>>;
  const dir = home("identity-oneshot-no-chat-start");
  let env: NodeJS.ProcessEnv;
  const sshKey = `SHA256:${"A".repeat(43)}`;

  beforeAll(async () => {
    relay = await countingRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    for (const label of ["bob", "carol", "dave", "erin"]) {
      ok(await ghostly(["--home", dir, "invite", "create", "--label", label], { env }));
    }
    ok(await ghostly(["--home", dir, "group", "create", "Crew"], { env }));
  }, 60_000);
  afterAll(() => {
    relay?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    [
      "identity complete",
      ["identity", "complete", "draft-123"],
      "not_found",
      3,
      "No such draft here: it is kept by the daemon that made it, for 30 minutes and while fewer than 4 newer ones wait",
    ],
    [
      "two-step ssh proof",
      ["identity", "add", "ssh", sshKey],
      "unavailable",
      1,
      "A proof made in two steps waits in the daemon between them: start `ghostly daemon --detach`, then run this again",
    ],
    [
      "two-step domain proof",
      ["identity", "add", "domain", "example.com"],
      "unavailable",
      1,
      "A proof made in two steps waits in the daemon between them: start `ghostly daemon --detach`, then run this again",
    ],
    [
      "browser-only provider (oidc)",
      ["identity", "add", "oidc", "alice@example.com"],
      "unavailable",
      1,
      "Account at a provider: this kind of proof needs a browser window, make it in the app",
    ],
    [
      "browser-only signer (nostr nip07)",
      ["identity", "add", "nostr", "--signer", "nip07"],
      "unavailable",
      1,
      "Browser extension (NIP-07) needs a browser window: make this proof in the app (here: --signer nip46)",
    ],
    [
      "unknown signer",
      ["identity", "add", "ssh", sshKey, "--signer", "nope"],
      "not_found",
      3,
      "SSH key has no signer nope",
    ],
    [
      "missing required in-app field",
      ["identity", "add", "nostr"],
      "usage",
      2,
      "Remote signer (NIP-46) needs bunker (Signer connection link): give it on stdin (--stdin, a bunker=... line), or --field bunker=...",
    ],
    [
      "malformed bunker link",
      ["identity", "add", "nostr", "--stdin"],
      "bad_request",
      1,
      "bunker (Signer connection link): Enter a bunker:// connection URL from your signer",
    ],
    [
      "invalid in-app expected subject",
      ["identity", "add", "nostr", "not-an-npub", "--stdin"],
      "bad_request",
      1,
      "Enter a Nostr public key: npub1… or 64 hex characters",
    ],
    [
      "invalid two-step subject",
      ["identity", "add", "ssh", "not-a-key"],
      "bad_request",
      1,
      "Paste your public key (the one line in ~/.ssh/id_ed25519.pub) or its SHA256: fingerprint",
    ],
    [
      "timeout past Pubky's limit",
      ["identity", "add", "pubky", "--timeout", "600"],
      "bad_request",
      1,
      "timeout must be a number from 5 to 300: Pubky Ring or Pubky Passport waits at most 300 s for an approval",
    ],
  ])("refuses %s with zero relay requests", async (label, args, code, exit, message) => {
    relay.requests.length = 0;
    const input = label === "malformed bunker link"
      ? "bunker=not-a-link\n"
      : label === "invalid in-app expected subject"
        ? `bunker=bunker://${"a".repeat(64)}?relay=ws://127.0.0.1:9\n`
        : undefined;
    expect(error(await ghostly(["--home", dir, ...args], { env, input }), code, exit).message).toBe(message);
    expect(relay.requests).toEqual([]);
  });

  it("completes a valid one-shot in-app Nostr proof and saves it without starting saved chats or groups", async () => {
    const fixture = await startTestBunker(0);
    try {
      relay.requests.length = 0;
      const added = ok(await ghostly(["--home", dir, "identity", "add", "nostr", "--stdin"], {
        env,
        input: `bunker=${fixture.bunker}\n`,
      })) as { done: boolean; proof: { id: string; provider: string; verified: { source: string } } };
      expect(added.done).toBe(true);
      expect(added.proof.provider).toBe("nostr");
      expect(added.proof.verified).toMatchObject({ source: "Nostr signature (NIP-01, BIP-340)" });
      expect(relay.requests).toEqual([]);

      const listed = ok(await ghostly(["--home", dir, "identity", "list"], { env })) as { proofs: { id: string }[] };
      expect(listed.proofs.map((p) => p.id)).toContain(added.proof.id);
    } finally {
      await fixture.close();
    }
  });
});
