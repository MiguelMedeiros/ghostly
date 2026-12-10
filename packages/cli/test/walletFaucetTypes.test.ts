// covers: headless.cli
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMANDS, positionals } from "../src/commands";
import { ghostly } from "./support/cli";

/**
 * `wallet faucet` asks only the faucets Ghostly asks itself: the test mint (Cashu, Lightning through the mints) and
 * Aave's Sepolia faucet (USDT). Before, it took all 8 wallet types, and bitcoin, arkade, spark, fedimint and bark
 * opened the profile to answer `unavailable` (exit 1) in the app's words, "open it instead", even with no such wallet.
 */
describe("wallet faucet <type>", { timeout: 60_000 }, () => {
  it("takes cashu, lightning and usdt, on Testnet", () => {
    const faucet = COMMANDS["wallet faucet"];
    expect(faucet.usage).toBe("wallet faucet <cashu|lightning|usdt> [--card <id>]");
    for (const type of ["cashu", "lightning", "usdt"]) {
      expect(faucet.params!({ positionals: [type], options: {} }, positionals(faucet, [type]))).toEqual({ type, network: "testnet", card: undefined });
    }
  });

  it("refuses another wallet as a usage error that says where its test coins come from, before the profile opens", async () => {
    const home = mkdtempSync(join(tmpdir(), "ghostly-faucet-"));
    const takes = "<type> takes cashu, lightning or usdt, not";
    for (const [type, message] of [
      ["bitcoin", `${takes} "bitcoin": a Testnet bitcoin wallet gets test coins from its network's own faucet, paid to ghostly wallet address bitcoin`],
      ["arkade", `${takes} "arkade": a Testnet arkade wallet gets test coins from its network's own faucet, paid to ghostly wallet address arkade`],
      ["spark", `${takes} "spark": a Testnet spark wallet gets test coins from its network's own faucet, paid to ghostly wallet address spark`],
      ["fedimint", `${takes} "fedimint": a Testnet fedimint wallet gets test coins from its federation, which has no faucet Ghostly asks`],
      ["bark", `${takes} "bark": a bark wallet is made in the app, which links to its network's faucet`],
      // A word that names no wallet gets no hint.
      ["weird", `${takes} "weird"`],
    ]) {
      const result = await ghostly(["--home", home, "wallet", "faucet", type]);
      expect(result.code, `${type}: ${result.stdout}${result.stderr}`).toBe(2);
      expect(result.json, type).toEqual({ error: { code: "usage", message } });
    }
    // Nothing was opened or made: no profile, no daemon.
    expect(readdirSync(home)).toEqual([]);
  });

  it("help shows the words it takes", async () => {
    const result = await ghostly(["help", "wallet", "faucet"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ghostly wallet faucet <cashu|lightning|usdt> [--card <id>]");
  });
});
