// covers: wallet.cashu.onchain-swap.cli
import { describe, expect, it, vi } from "vitest";
import { CashuOnchainSwapError } from "@ghostly/browser/engine/cashuOnchain";
import { normalizeMintUrl } from "@ghostly/browser/engine/wallet";
import type { EngineState } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { parseArgs } from "../src/args";
import { COMMANDS, idSlot, positionals } from "../src/commands";
import { asCliError } from "../src/errors";
import { chatViewOf } from "./support/chatView";

function fakeCliContext() {
  const node = {
    chatView: chatViewOf,
    getState: () =>
      ({
        links: [],
        groups: [],
        payments: {},
        settings: {},
        wallet: {
          wallets: [{ id: "cashu:testnet", type: "cashu", network: "testnet", config: {} }],
          offers: [],
          networks: {
            testnet: { mints: [], balance: 50_000, history: [], feesPaid: 0 },
            mainnet: { mints: [], balance: 50_000, history: [], feesPaid: 0 },
          },
        },
      }) as unknown as EngineState,
    quoteCashuToOnchain: vi.fn(async (req: Record<string, unknown>) => ({
      route: "boltz_reverse_swap",
      network: req.network ?? "testnet",
      bitcoinNetwork: "signet",
      mint: req.mint ?? "https://testnut.cashu.space",
      destinationAddress: req.destination === "bdk" ? "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx" : req.destination,
      destinationSource: req.destination === "bdk" ? "bdk" : "explicit",
      feeRateSatPerVb: req.feeRateSatPerVb ?? 2,
      quote: {
        route: "boltz_reverse_swap",
        totalCashuSats: 10_420,
        invoiceAmountSats: 10_380,
        onchainLockupSats: 10_178,
        netReceiveOnchainSats: Number(req.amountSats),
        boltzServiceFeeSats: 52,
        boltzLockupMinerFeeSats: 150,
        claimMinerFeeSats: 178,
        cashuMeltFeeReserveSats: 40,
        keysetInputFeeSats: 0,
        totalFeeSats: 420,
        totalFeePercent: 4.0307,
      },
      summary: "Cashu L1 withdrawal (boltz_reverse_swap): send 10420 sats -> receive 10000 sats",
      requiresConfirmation: req.network === "mainnet",
    })),
    withdrawCashuToOnchain: vi.fn(async (req: Record<string, unknown>) => ({
      id: "boltz_cli_1",
      route: "boltz_reverse_swap",
      state: "claimed",
      network: req.network ?? "testnet",
      bitcoinNetwork: "signet",
      mint: req.mint ?? "https://testnut.cashu.space",
      destinationAddress: req.destination === "bdk" ? "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx" : req.destination,
      destinationSource: req.destination === "bdk" ? "bdk" : "explicit",
      invoiceAmountSats: 10_380,
      expectedOnchainAmountSats: 10_178,
      payoutSats: Number(req.amountSats),
      totalCashuSats: 10_420,
      totalFeeSats: 420,
      feeRateSatPerVb: req.feeRateSatPerVb ?? 2,
      meltQuoteId: "melt_cli_1",
      txid: "cc".repeat(32),
      createdAt: 1_000,
      updatedAt: 2_000,
      settledAt: 2_000,
    })),
    walletAddMint: vi.fn(async (p: { url: string }) => ({ url: normalizeMintUrl(p.url) })),
  };
  const ctx = {
    runtime: { server: { node }, paths: { name: "default" } },
    hub: { onEvent: () => () => {}, onState: () => () => {} },
    mode: "daemon",
    version: "t",
  } as unknown as ApiContext;
  return { ctx, node };
}

function parseWithdrawCommand(argv: string[]) {
  const command = COMMANDS["wallet withdraw-onchain"];
  const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: "wallet withdraw-onchain" });
  const pos = positionals(command, parsed.positionals);
  return command.params!(parsed, pos);
}

describe("ghostly wallet withdraw-onchain CLI", () => {
  it("defaults omitted <address> to 'bdk' and supports --quote-only without spending proofs", async () => {
    const { ctx, node } = fakeCliContext();
    const params = parseWithdrawCommand(["10000", "--quote-only", "--fee-rate", "3"]);
    const result = await callApi(ctx, "wallet.withdrawOnchain", params);

    expect(node.quoteCashuToOnchain).toHaveBeenCalledWith({
      amountSats: 10_000,
      network: "testnet",
      destination: "bdk",
      feeRateSatPerVb: 3,
    });
    expect(node.withdrawCashuToOnchain).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      route: "boltz_reverse_swap",
      destinationSource: "bdk",
    });
  });

  it("a fee rate sent as null is left out: the engine picks the rate, not 0 sat/vB (refused as invalid_input)", async () => {
    const { ctx, node } = fakeCliContext();
    await callApi(ctx, "wallet.withdrawOnchain", { amount: 10_000, quoteOnly: true, feeRate: null });
    expect(node.quoteCashuToOnchain.mock.lastCall![0]).not.toHaveProperty("feeRateSatPerVb", expect.anything());
    await callApi(ctx, "wallet.withdrawOnchain", { amount: 10_000, feeRate: null });
    expect(node.withdrawCashuToOnchain.mock.lastCall![0]).not.toHaveProperty("feeRateSatPerVb", expect.anything());
  });

  it("executes Testnet withdrawal to an explicit tb1 address and normalizes --mint", async () => {
    const { ctx, node } = fakeCliContext();
    const addr = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    const params = parseWithdrawCommand(["15000", addr, "--mint", "https://testnut.cashu.space"]);
    const result = await callApi(ctx, "wallet.withdrawOnchain", params);

    expect(node.withdrawCashuToOnchain).toHaveBeenCalledWith({
      amountSats: 15_000,
      network: "testnet",
      destination: addr,
      mint: "https://testnut.cashu.space",
    });
    expect(result).toMatchObject({
      id: "boltz_cli_1",
      state: "claimed",
      txid: "cc".repeat(32),
    });
  });

  it("refuses Mainnet withdrawal without --confirm-real, allows --quote-only on Mainnet, and passes confirmedReal when confirmed", async () => {
    const { ctx, node } = fakeCliContext();
    const mainnetAddr = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

    // Quote-only on Mainnet needs no confirmation because zero proofs move.
    const quoteParams = parseWithdrawCommand(["25000", mainnetAddr, "--network", "mainnet", "--quote-only"]);
    await expect(callApi(ctx, "wallet.withdrawOnchain", quoteParams)).resolves.toMatchObject({
      network: "mainnet",
      requiresConfirmation: true,
    });

    // Actual Mainnet withdrawal without --confirm-real fails with code `confirm` (exit 5), worded as the other spends.
    const unconfirmedParams = parseWithdrawCommand(["25000", mainnetAddr, "--network", "mainnet"]);
    const err = await callApi(ctx, "wallet.withdrawOnchain", unconfirmedParams).catch((e: unknown) => asCliError(e));
    expect(err).toMatchObject({ code: "confirm", message: "This withdraws real money (Mainnet): pass --confirm-real to confirm this withdrawal" });
    expect(node.withdrawCashuToOnchain).not.toHaveBeenCalled();

    // Passing --confirm-real forwards confirmedReal: true.
    const confirmedParams = parseWithdrawCommand(["25000", mainnetAddr, "--network", "mainnet", "--confirm-real"]);
    await callApi(ctx, "wallet.withdrawOnchain", confirmedParams);
    expect(node.withdrawCashuToOnchain).toHaveBeenCalledWith({
      amountSats: 25_000,
      network: "mainnet",
      destination: mainnetAddr,
      confirmedReal: true,
    });
  });

  it("takes only --confirm-real as the Mainnet confirmation: a plain --confirm is no option of this command", () => {
    const mainnetAddr = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    let err: unknown;
    try {
      parseWithdrawCommand(["25000", mainnetAddr, "--network", "mainnet", "--confirm"]);
    } catch (e) {
      err = asCliError(e);
    }
    expect(err).toMatchObject({ code: "usage", message: "Unknown option --confirm for ghostly wallet withdraw-onchain (ghostly help wallet withdraw-onchain)" });
    expect(COMMANDS["wallet withdraw-onchain"].usage).not.toMatch(/--confirm\]/);
  });

  it("over the socket, confirm: true is no Mainnet confirmation (refused as a key it does not take); confirmReal: true is", async () => {
    const { ctx, node } = fakeCliContext();
    const mainnetAddr = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

    const err = await callApi(ctx, "wallet.withdrawOnchain", { amount: 25_000, address: mainnetAddr, network: "mainnet", confirm: true })
      .catch((e: unknown) => asCliError(e));
    expect(err).toMatchObject({ code: "bad_request", message: 'wallet.withdrawOnchain takes no "confirm": it takes amount, address, mint, network, feeRate, quoteOnly, confirmReal' });
    expect(node.withdrawCashuToOnchain).not.toHaveBeenCalled();

    await callApi(ctx, "wallet.withdrawOnchain", { amount: 25_000, address: mainnetAddr, network: "mainnet", confirmReal: true });
    expect(node.withdrawCashuToOnchain).toHaveBeenCalledWith({
      amountSats: 25_000,
      network: "mainnet",
      destination: mainnetAddr,
      confirmedReal: true,
    });
  });

  it("Testnet needs no confirmation; a socket confirm flag there is refused, nothing withdrawn", async () => {
    const { ctx, node } = fakeCliContext();
    const addr = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    await expect(callApi(ctx, "wallet.withdrawOnchain", { amount: 12_000, address: addr, network: "testnet", confirm: true })).rejects.toMatchObject({ code: "bad_request" });
    expect(node.withdrawCashuToOnchain).not.toHaveBeenCalled();
    await callApi(ctx, "wallet.withdrawOnchain", { amount: 12_000, address: addr, network: "testnet" });
    expect(node.withdrawCashuToOnchain).toHaveBeenCalledWith({ amountSats: 12_000, network: "testnet", destination: addr });
  });

  it("over the socket, a misspelt quoteOnly is refused naming it and what the method takes: nothing quoted, nothing withdrawn", async () => {
    const { ctx, node } = fakeCliContext();
    for (const key of ["quote_only", "quoteonly", "QuoteOnly", "quote-only"]) {
      const err = await callApi(ctx, "wallet.withdrawOnchain", { amount: 5000, [key]: true }).catch((e: unknown) => asCliError(e));
      expect(err, key).toMatchObject({
        code: "bad_request",
        message: `wallet.withdrawOnchain takes no "${key}": it takes amount, address, mint, network, feeRate, quoteOnly, confirmReal`,
        details: { unknown: [key], takes: ["amount", "address", "mint", "network", "feeRate", "quoteOnly", "confirmReal"] },
      });
    }
    // A misspelt fee rate or mint too: before, the withdrawal went out at the default rate, from the default mint.
    await expect(callApi(ctx, "wallet.withdrawOnchain", { amount: 5000, fee_rate: 3 })).rejects.toMatchObject({ code: "bad_request", details: { unknown: ["fee_rate"] } });
    expect(node.withdrawCashuToOnchain).not.toHaveBeenCalled();
    expect(node.quoteCashuToOnchain).not.toHaveBeenCalled();

    // Spelt right, it quotes and spends nothing.
    await expect(callApi(ctx, "wallet.withdrawOnchain", { amount: 5000, quoteOnly: true })).resolves.toMatchObject({ route: "boltz_reverse_swap" });
    expect(node.quoteCashuToOnchain).toHaveBeenCalledWith({ amountSats: 5000, network: "testnet", destination: "bdk" });
    expect(node.withdrawCashuToOnchain).not.toHaveBeenCalled();
  });

  it("every key the CLI command sends is one the method takes: all of its flags at once still quote", async () => {
    const { ctx, node } = fakeCliContext();
    const params = parseWithdrawCommand(["25000", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "--mint", "https://mint.example.com", "--network", "mainnet", "--fee-rate", "4", "--quote-only", "--confirm-real"]);
    await expect(callApi(ctx, "wallet.withdrawOnchain", params)).resolves.toMatchObject({ network: "mainnet" });
    expect(node.quoteCashuToOnchain).toHaveBeenCalledTimes(1);
    expect(node.withdrawCashuToOnchain).not.toHaveBeenCalled();
  });

  it("maps CashuOnchainSwapError codes cleanly to CLI error categories", async () => {
    const { ctx, node } = fakeCliContext();
    node.withdrawCashuToOnchain.mockRejectedValueOnce(
      new CashuOnchainSwapError("network_mismatch", "Mainnet address cannot be used in Testnet mode"),
    );
    const params = parseWithdrawCommand(["10000", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"]);
    const err = await callApi(ctx, "wallet.withdrawOnchain", params).catch((e: unknown) => asCliError(e));
    expect(err).toMatchObject({
      code: "refused",
      message: "Mainnet address cannot be used in Testnet mode",
    });
  });

  it("refuses a mint that can't pay out on-chain with no swap service: refused, in the engine's words", async () => {
    const { ctx, node } = fakeCliContext();
    const words =
      "This Cashu mint can't pay out to Bitcoin Layer 1 directly (no NUT-05 method=onchain), and no swap service is configured for Bitcoin network \"mutinynet\": use a mint that pays out on-chain, or send over Lightning";
    node.withdrawCashuToOnchain.mockRejectedValueOnce(new CashuOnchainSwapError("unsupported_onchain_melt", words));
    const params = parseWithdrawCommand(["10000", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx"]);
    const err = await callApi(ctx, "wallet.withdrawOnchain", params).catch((e: unknown) => asCliError(e));
    expect(err).toMatchObject({ code: "refused", message: words });
  });
});
