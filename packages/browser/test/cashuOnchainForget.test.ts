// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CashuWallet } from "../src/engine/wallet";
import { swapStorageKey, type CashuOnchainSwapState, type StoredOnchainSwap } from "../src/engine/cashuOnchain";
import { dropDataKey } from "../src/engine/dataKey";
import { TEST_MINT } from "../src/shared/mints";
import { STORES, store, transact, wrap } from "../src/shared/idb";
import type { StoredProof, StoredQuote } from "../src/shared/types";

// A Cashu wallet's removal deletes every on-chain withdrawal row of its mints in one transaction: a delete awaited
// once per row lands on a transaction that already ended, and the removal stopped partway.

const OTHER_MINT = "https://other-mint.example";
const KEYSET = "009a1f293253e41e";
const PROOF_C = `02${"ab".repeat(32)}`;

function swapRow(id: string, mint: string, state: CashuOnchainSwapState): StoredOnchainSwap {
  return {
    id,
    route: "nut05_onchain",
    state,
    network: "testnet",
    bitcoinNetwork: "regtest",
    mint,
    destinationAddress: "bcrt1qexampleexampleexampleexampleexample0",
    destinationSource: "explicit",
    invoiceAmountSats: 6_000,
    expectedOnchainAmountSats: 6_000,
    totalCashuSats: 6_100,
    feeRateSatPerVb: 2,
    meltQuoteId: `quote-${id}`,
    outlaySats: 6_100,
    createdAt: 1,
    updatedAt: 1,
  };
}

function proof(mint: string, secret: string, reserved = false): StoredProof {
  return { mint, id: KEYSET, amount: 8, secret, C: PROOF_C, ...(reserved ? { reserved: true } : {}) };
}

function quote(mint: string, id: string): StoredQuote {
  return { quote: id, mint, amount: 21, invoice: `lnbcrt210n1${id}`, createdAt: 1, expiresAt: null };
}

async function seed(rows: { swaps?: StoredOnchainSwap[]; proofs?: StoredProof[]; quotes?: StoredQuote[] }): Promise<void> {
  await transact([STORES.settings, STORES.proofs, STORES.quotes], (stores) => {
    for (const s of rows.swaps ?? []) stores[STORES.settings].put(s, swapStorageKey(s.id));
    for (const p of rows.proofs ?? []) stores[STORES.proofs].put(p);
    for (const q of rows.quotes ?? []) stores[STORES.quotes].put(q);
  });
}

async function allRows<T>(name: string): Promise<T[]> {
  return wrap<T[]>((await store(name, "readonly")).getAll());
}

async function swapIds(): Promise<string[]> {
  return (await allRows<{ id?: string; route?: string }>(STORES.settings))
    .filter((row) => !!row && typeof row === "object" && typeof row.route === "string")
    .map((row) => row.id!)
    .sort();
}

function newWallet(): CashuWallet {
  // The mint never answers: a withdrawal it is asked about stays open, as one whose mint is gone.
  const fetcher = vi.fn(async () => new Response("unavailable", { status: 503 }));
  return new CashuWallet(
    () => [TEST_MINT, OTHER_MINT],
    { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
    () => [TEST_MINT, OTHER_MINT],
    { fetch: fetcher as unknown as typeof fetch, recoveryIntervalMs: 60_000 },
  );
}

describe("Cashu wallet removal with stored on-chain withdrawals", () => {
  let wallet: CashuWallet;

  beforeEach(async () => {
    dropDataKey();
    await transact([STORES.proofs, STORES.payments, STORES.walletTx, STORES.swaps, STORES.melts, STORES.quotes, STORES.settings], (stores) => {
      for (const s of Object.values(stores)) s.clear();
    });
    wallet = newWallet();
  });

  afterEach(async () => {
    await wallet.stop();
    dropDataKey();
  });

  it("deletes every stored withdrawal row of the mint at once, and none of another mint", async () => {
    await seed({ swaps: [swapRow("done", TEST_MINT, "claimed"), swapRow("open", TEST_MINT, "melting"), swapRow("elsewhere", OTHER_MINT, "melting")] });

    await expect(wallet.onchain.deleteSwapsAtMints([TEST_MINT])).resolves.toBeUndefined();

    expect(await swapIds()).toEqual(["elsewhere"]);
  });

  it("removes the whole wallet when the loss of an open withdrawal is accepted and the mint holds a second row", async () => {
    await seed({
      swaps: [swapRow("open", TEST_MINT, "melting"), swapRow("done", TEST_MINT, "claimed"), swapRow("failed", TEST_MINT, "failed"), swapRow("elsewhere", OTHER_MINT, "melting")],
      proofs: [proof(TEST_MINT, "here-free"), proof(TEST_MINT, "here-reserved", true), proof(OTHER_MINT, "there-free")],
      quotes: [quote(TEST_MINT, "here-quote"), quote(OTHER_MINT, "there-quote")],
    });

    await expect(wallet.forget([TEST_MINT])).rejects.toThrow(/still in flight/i);
    await expect(wallet.forget([TEST_MINT], true)).resolves.toBeUndefined();

    expect(await swapIds()).toEqual(["elsewhere"]);
    expect((await allRows<StoredProof>(STORES.proofs)).map((p) => p.secret)).toEqual(["there-free"]);
    expect((await allRows<StoredQuote>(STORES.quotes)).map((q) => q.quote)).toEqual(["there-quote"]);
    expect(await allRows(STORES.melts)).toEqual([]);
  });
});
