import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { error, ghostly, home, localRelay, ok, type LocalRelay } from "./support/cli";
// covers: headless.one-shot

/**
 * A one-shot that names a proof, a service, a payment or a call by an id that names nothing (a typo, one removed) says
 * not_found, in the words, code and exit it always had, with no saved chat started. It started every one first: with 20
 * chats saved, 20 relay requests and 0.4-0.7 s more per typo. An id that names something still starts them.
 */
describe("a one-shot on an id that names nothing", { timeout: 120_000 }, () => {
  let relay: LocalRelay;
  const dir = home("one-shot-unknown-id");
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    for (const label of ["bob", "carol", "dave"]) ok(await ghostly(["--home", dir, "invite", "create", "--label", label], { env }));
  });
  afterAll(() => relay?.close());

  it.each([
    [["identity", "remove", "idx"], `No identity proof "idx" (ghostly identity list)`],
    [["service", "enable", "svcx"], `No service "svcx" (ghostly service list)`],
    [["service", "enable", "svcx", "--off"], `No service "svcx" (ghostly service list)`],
    [["service", "remove", "svcx"], `No service "svcx" (ghostly service list)`],
    [["payment", "reclaim", "payx"], `No payment "payx" (ghostly payment list)`],
    [["call", "hangup", "callx"], `No chat "callx" (ghostly chat list)`],
  ])("%j says not_found with no chat started", async (args, message) => {
    relay.requests.length = 0;
    expect(error(await ghostly(["--home", dir, ...args], { env }), "not_found", 3).message).toBe(message);
    expect(relay.requests).toEqual([]);
  });

  it("starts the saved chats for a service it has", async () => {
    const { service } = ok(await ghostly(["--home", dir, "service", "add", "Notes", "http://127.0.0.1:8080"], { env })) as { service: string };
    relay.requests.length = 0;
    expect(ok(await ghostly(["--home", dir, "service", "enable", service, "--off"], { env }))).toEqual({ service, enabled: false });
    expect(relay.requests.length).toBeGreaterThan(0);
  });
});
