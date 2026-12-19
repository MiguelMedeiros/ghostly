import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { error, ghostly, home } from "./support/cli";
// covers: headless.cli

/**
 * `engine <method> [json-params | -]` takes an object: JSON of another kind (a number, null, a list, a text, true) is a
 * usage error (exit 2) before the profile opens, as JSON that does not parse is. Before, only the parse was checked
 * here: the API refused the rest once the profile had opened, a one-shot online first, as `bad_request` (exit 1) with
 * "params must be an object", and made the profile on the way.
 */
describe("engine params that are no object", { timeout: 120_000 }, () => {
  it.each([
    ["5", "a number"],
    ["null", "null"],
    ["[1]", "a list"],
    ['"x"', "a text"],
    ["true", "true or false"],
  ])("%s is a usage error before the profile opens", async (params, kind) => {
    const dir = home("engine-params");
    for (const [args, input] of [[["engine", "sendMessage", params]], [["engine", "getState", "-"], params]] as [string[], string?][]) {
      const failure = error(await ghostly(["--home", dir, ...args], { input }), "usage", 2);
      expect(failure.message, args.join(" ")).toBe(`The parameters must be JSON (an object), not ${kind}`);
    }
    expect(existsSync(join(dir, "profiles"))).toBe(false);
  });

  it("an object, or none, goes on to the call", async () => {
    const dir = home("engine-params");
    // Past the object check, an object the call cannot run with is the command line's to refuse too (usage, exit 2).
    expect(error(await ghostly(["--home", dir, "engine", "getMessages", "{}"]), "usage", 2).message).toContain("getMessages takes { linkId }");
    expect((await ghostly(["--home", dir, "engine", "getState", " "])).code).toBe(0);
  });
});
