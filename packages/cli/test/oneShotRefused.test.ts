import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { error, ghostly, home, localRelay, ok, type LocalRelay } from "./support/cli";
// covers: headless.one-shot

/**
 * A one-shot on a message its chat does not have (a mistyped id) is refused `not_found`, and the chat is never
 * started: it put its records on the relays and the close waited for its leave packet there, 4 to 10 s with relays
 * that are slow or do not answer, before "No message" was said. One on a message the chat has starts it, as before.
 */
describe("a one-shot on a message the chat does not have", { timeout: 120_000 }, () => {
  let relay: LocalRelay;
  const bob = home("one-shot-refused-bob");
  let env: NodeJS.ProcessEnv;
  let messageId: string;

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    ok(await ghostly(["--home", bob, "invite", "create", "--label", "carol"], { env }));
    messageId = ok(await ghostly(["--home", bob, "send", "carol", "kept for Carol", "--wait", "none"], { env })).messageId as string;
  }, 60_000);
  afterAll(() => relay?.close());

  /** The relay's requests while `args` runs as a one-shot on Bob's profile. */
  const counted = async (args: string[]) => {
    relay.requests.length = 0;
    const result = await ghostly(["--home", bob, ...args], { env });
    return { result, requests: relay.requests.length };
  };

  it("react, pin, edit, message delete and message retry say not_found without starting the chat", async () => {
    for (const args of [
      ["react", "carol", "nosuch", "👍"],
      ["pin", "carol", "nosuch"],
      ["edit", "carol", "nosuch", "new text"],
      ["message", "delete", "carol", "nosuch"],
      ["message", "delete", "carol", "nosuch", "--everyone"],
      ["message", "retry", "carol", "nosuch"],
    ]) {
      const { result, requests } = await counted(args);
      expect(error(result, "not_found", 3).message, args.join(" ")).toMatch(/^No message "nosuch"/);
      expect(requests, args.join(" ")).toBe(0);
    }
  });

  it("starts the chat for a message it has", async () => {
    const { result, requests } = await counted(["react", "carol", messageId, "👍"]);
    expect(ok(result)).toMatchObject({ messageId, emoji: "👍" });
    expect(requests).toBeGreaterThan(0);
  });
});
