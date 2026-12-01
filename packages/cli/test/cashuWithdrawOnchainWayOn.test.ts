// covers: wallet.cashu.onchain-swap.cli
import { describe, expect, it, vi } from "vitest";
import { CashuOnchainSwapError } from "@ghostly/browser/engine/cashuOnchain";
import type { EngineState } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { asCliError } from "../src/errors";
import { ghostly, home } from "./support/cli";

/**
 * `wallet withdraw-onchain` passed the swap engine's refusals on in the app's words: "switch the wallets to Mainnet"
 * (the app's Wallet toggle), "No Bitcoin source is set up", "No Testnet Cashu mint is configured", none with a command
 * to go on. Each keeps its code and says the CLI's way on: `--network`, an `<address>`, `ghostly wallet create`. A
 * profile with no wallet: every one of these is refused before a mint, Boltz or Esplora is asked.
 */
describe("wallet withdraw-onchain says the CLI's way on", () => {
  it("a wrong network's address or mint, no Bitcoin wallet for the address, no Cashu wallet to spend from", async () => {
    const dir = home("withdraw-way-on");
    expect((await ghostly(["--home", dir, "profile", "create", "me"])).code).toBe(0);
    const test = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", main = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
    const cases: [string[], string, string][] = [
      [["1000", main], "refused", "This is a Mainnet address: withdraw to it with --network mainnet --confirm-real, or give a Testnet one"],
      [["1000", test, "--network", "mainnet", "--confirm-real"], "refused", "This is a test-network address: withdraw to it with --network testnet, or give a Mainnet one"],
      [["1000", test, "--mint", "https://mint.example.com", "--fee-rate", "2"], "refused", "Cashu mint mint.example.com belongs to mainnet, not testnet: withdraw from it with --network mainnet --confirm-real"],
      [["1000", "--fee-rate", "2"], "unavailable", "You have no Testnet Bitcoin wallet to give the address: give the <address> to withdraw to, or make one (ghostly wallet create bitcoin)"],
      [["1000", "--network", "mainnet", "--quote-only", "--fee-rate", "2"], "unavailable", "You have no Mainnet Bitcoin wallet to give the address: give the <address> to withdraw to, or make one (ghostly wallet create bitcoin --network mainnet)"],
      [["1000", test, "--fee-rate", "2"], "unavailable", "You have no Testnet Cashu wallet to withdraw from: ghostly wallet create cashu"],
    ];
    const seen = [];
    for (const [args] of cases) {
      const result = await ghostly(["--home", dir, "-p", "me", "wallet", "withdraw-onchain", ...args]);
      seen.push({ args, code: result.code, json: result.json });
    }
    expect(seen).toMatchObject(cases.map(([args, code, message]) => ({ args, code: 1, json: { error: { code, message } } })));
  }, 60_000);

  it("with a wallet of that kind, the engine's words: a Bitcoin wallet with no address to give is told to give one", async () => {
    const refusals = [
      new CashuOnchainSwapError("no_bitcoin_wallet", "No Bitcoin source is set up"),
      new CashuOnchainSwapError("no_mint", "No Testnet Cashu mint is configured"),
      new CashuOnchainSwapError("network_mismatch", "Bitcoin network \"bitcoin\" does not match \"testnet\" wallet mode"),
    ];
    const node = {
      getState: () => ({ links: [], groups: [], settings: {}, wallet: { wallets: [{ type: "bitcoin", network: "testnet" }, { type: "cashu", network: "testnet" }], offers: [] } }) as unknown as EngineState,
      withdrawCashuToOnchain: vi.fn(async () => { throw refusals.shift(); }),
    };
    const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {} }, mode: "daemon", version: "t" } as unknown as ApiContext;
    const said = [];
    for (let i = 0; i < 3; i++) said.push(await callApi(ctx, "wallet.withdrawOnchain", { amount: 1000 }).catch((error: unknown) => asCliError(error)));
    expect(said).toMatchObject([
      { code: "unavailable", message: "No Bitcoin source is set up: give the <address> to withdraw to" },
      { code: "unavailable", message: "No Testnet Cashu mint is configured" },
      { code: "refused", message: "Bitcoin network \"bitcoin\" does not match \"testnet\" wallet mode" },
    ]);
  });
});
