// covers: wallet.cashu.onchain-swap.cli
import { describe, expect, it, vi } from "vitest";
import type { EngineState, PendingOnchainSwapView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { chatViewOf } from "./support/chatView";

/**
 * `wallet withdraw-onchain` with a withdrawal the engine answers before it ended (a mint that did not answer, a claim
 * that did not go out, a watch that ran out of time), and `wallet list` with one still open. A fake engine: nothing is
 * spent, Testnet only.
 */

const ADDRESS = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";

function swap(over: Partial<PendingOnchainSwapView> = {}): PendingOnchainSwapView {
  return {
    id: "nut05_1", route: "nut05_onchain", state: "melting", network: "testnet", bitcoinNetwork: "signet",
    mint: "https://testnut.cashu.space", destinationAddress: ADDRESS, destinationSource: "explicit",
    invoiceAmountSats: 10_000, expectedOnchainAmountSats: 10_000, totalCashuSats: 10_150, feeRateSatPerVb: 2,
    meltQuoteId: "melt_1", createdAt: 1_000, updatedAt: 1_000, ...over,
  };
}

/** Boltz's view: `expectedOnchainAmountSats` is its lockup, the payout (10,000) plus the claim's miner fee (178). */
const boltz = (over: Partial<PendingOnchainSwapView> = {}) => swap({
  id: "boltz_1", route: "boltz_reverse_swap", invoiceAmountSats: 10_380, expectedOnchainAmountSats: 10_178, totalCashuSats: 10_420,
  lockupAddress: "tb1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297", timeoutBlockHeight: 200_000, ...over,
});

function fakeContext(mode: "daemon" | "one-shot", answer: PendingOnchainSwapView | Record<string, unknown>, open: Partial<Record<"testnet" | "mainnet", PendingOnchainSwapView[]>> = {}) {
  const net = (n: "testnet" | "mainnet") => ({ mints: [], balance: 50_000, history: [], feesPaid: 0, ...(open[n] ? { pendingOnchainSwaps: open[n] } : {}) });
  const node = {
    chatView: chatViewOf,
    getState: () => ({
      links: [], groups: [], payments: {}, settings: {},
      wallet: { wallets: [{ id: "cashu:testnet", type: "cashu", network: "testnet", config: {} }], offers: [], networks: { testnet: net("testnet"), mainnet: net("mainnet") } },
    }) as unknown as EngineState,
    // The engine's wallets alone, what its state lists as `wallet` (a one-shot's wait for federations reads it).
    get walletView() { return this.getState().wallet; },
    withdrawCashuToOnchain: vi.fn(async () => answer),
  };
  const ctx = {
    runtime: { server: { node }, paths: { name: "default" } },
    hub: { onEvent: () => () => {}, onState: () => () => {} },
    mode, version: "t",
  } as unknown as ApiContext;
  return { ctx, node };
}

const withdraw = (ctx: ApiContext) => callApi(ctx, "wallet.withdrawOnchain", { amount: 10_000, address: ADDRESS }) as Promise<Record<string, unknown>>;

describe("wallet withdraw-onchain: a withdrawal that has not ended", () => {
  it("says a NUT-05 melt the mint has not settled is pending, what is set aside and that a daemon resumes it", async () => {
    const { ctx } = fakeContext("one-shot", swap());
    const answer = await withdraw(ctx);
    expect(answer).toMatchObject({ id: "nut05_1", state: "melting", pending: true, expectedOnchainAmountSats: 10_000 });
    expect(answer.note).toMatch(/^Not settled yet: the mint has not paid this withdrawal out/);
    expect(answer.note).toContain("10150 test sats are set aside for it");
    expect(answer.note).toContain("`ghostly daemon --detach`");
    expect(answer.note).toContain("`ghostly wallet list` shows it under `withdrawals`");
  });

  it("names the reason a Boltz claim did not go out, and a daemon's answer does not tell it to start one", async () => {
    const { ctx } = fakeContext("daemon", boltz({ state: "lockup_seen", lockupTxid: "aa".repeat(32), lockupVout: 0, error: "Esplora did not answer" }));
    const answer = await withdraw(ctx);
    expect(answer).toMatchObject({ pending: true, state: "lockup_seen", lockupSats: 10_178, expectedOnchainAmountSats: 10_000 });
    expect(answer.note).toMatch(/^Not settled yet: Boltz has locked up the coins .* has not gone out \(Esplora did not answer\)\./);
    expect(answer.note).not.toContain("daemon --detach");
  });

  it("says a claim broadcast and not confirmed yet is pending, with its transaction", async () => {
    const { ctx } = fakeContext("daemon", boltz({ state: "claim_pending", txid: "cc".repeat(32), payoutSats: 10_001 }));
    const answer = await withdraw(ctx);
    expect(answer).toMatchObject({ pending: true, txid: "cc".repeat(32), payoutSats: 10_001, expectedOnchainAmountSats: 10_001, lockupSats: 10_178 });
    expect(answer.note).toMatch(new RegExp(`^Not confirmed yet: the transaction ${"cc".repeat(32)} pays it to ${ADDRESS}`));
  });

  it("answers a settled withdrawal as before, with no note, and the payout on both routes", async () => {
    const settled = { state: "claimed" as const, txid: "dd".repeat(32), payoutSats: 10_000, totalFeeSats: 420, settledAt: 2_000, updatedAt: 2_000 };
    const viaBoltz = await withdraw(fakeContext("one-shot", boltz(settled)).ctx);
    expect(viaBoltz).toMatchObject({ id: "boltz_1", state: "claimed", pending: false, txid: "dd".repeat(32), payoutSats: 10_000, expectedOnchainAmountSats: 10_000, lockupSats: 10_178, settledAt: 2_000 });
    expect(viaBoltz).not.toHaveProperty("note");
    const viaMint = await withdraw(fakeContext("one-shot", swap(settled)).ctx);
    expect(viaMint).toMatchObject({ state: "claimed", pending: false, expectedOnchainAmountSats: 10_000, payoutSats: 10_000 });
    expect(viaMint).not.toHaveProperty("lockupSats");
    expect(viaMint).not.toHaveProperty("note");
  });

  it("answers the view's fields only: a row the engine answers as it stored it keeps its sealed secrets and claim out", async () => {
    const stored = { ...swap(), sealedSecrets: "sealed", preimageHashHex: "ab".repeat(32), claimTxHex: "02000000", outlaySats: 10_150 };
    const answer = await withdraw(fakeContext("daemon", stored).ctx);
    expect(answer).toMatchObject({ pending: true });
    for (const field of ["sealedSecrets", "preimageHashHex", "claimTxHex", "outlaySats"]) expect(answer).not.toHaveProperty(field);
  });
});

describe("wallet list: open on-chain withdrawals", () => {
  it("lists the withdrawals not ended, newest first, and never a settled one", async () => {
    const open = {
      testnet: [boltz({ state: "lockup_seen", updatedAt: 3_000 }), swap({ id: "nut05_done", state: "claimed", updatedAt: 4_000 })],
      mainnet: [swap({ id: "nut05_main", network: "mainnet", bitcoinNetwork: "bitcoin", updatedAt: 5_000 })],
    };
    const { ctx } = fakeContext("daemon", swap(), open);
    const listed = await callApi(ctx, "wallet.list", {}) as { withdrawals: Record<string, unknown>[] };
    expect(listed.withdrawals.map((w) => [w.id, w.network, w.state, w.pending])).toEqual([["nut05_main", "mainnet", "melting", true], ["boltz_1", "testnet", "lockup_seen", true]]);
    // Boltz's payout is known once its claim is built: before, null, and its lockup apart.
    expect(listed.withdrawals[1]).toMatchObject({ route: "boltz_reverse_swap", expectedOnchainAmountSats: null, lockupSats: 10_178, totalCashuSats: 10_420, createdAt: 1_000 });
    const testnet = await callApi(ctx, "wallet.list", { network: "testnet" }) as { withdrawals: Record<string, unknown>[] };
    expect(testnet.withdrawals.map((w) => w.id)).toEqual(["boltz_1"]);
  });

  it("answers an empty list with none open", async () => {
    const listed = await callApi(fakeContext("daemon", swap()).ctx, "wallet.list", {}) as { withdrawals: unknown[] };
    expect(listed.withdrawals).toEqual([]);
  });
});
