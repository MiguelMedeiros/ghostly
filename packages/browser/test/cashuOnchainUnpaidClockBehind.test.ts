// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, OutputData, type Proof } from "@cashu/cashu-ts";
import { CashuWallet } from "../src/engine/wallet";
import { dropDataKey } from "../src/engine/dataKey";
import { fakeAddress } from "../src/engine/paymentAdapters/providers/testing";
import { MELT_REQUEST_TIMEOUT_MS, SWAP_SETTLED_MS } from "../src/engine/paymentAdapters/cashu";
import { TEST_MINT } from "../src/shared/mints";
import { STORES, transact } from "../src/shared/idb";

const KEYSET = "009a1f293253e41e";
const PROOF_C = `02${"ab".repeat(32)}`;

const mint = vi.hoisted(() => ({
  checkProofsStates: vi.fn(),
}));

// The Cashu library as cashuOnchainSwap.test.ts scripts it, cut to what a NUT-05 on-chain melt asks of it.
vi.mock("@cashu/cashu-ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cashu/cashu-ts")>();
  return {
    ...real,
    Wallet: class {
      constructor(readonly url: string) {}
      mint = { _request: async (opts: unknown) => opts };
      async loadMint(): Promise<void> {}
      keyChain = { getKeysets: () => [{ id: KEYSET, isActive: true, fee: 0 }] };
      getKeyset = () => ({ id: KEYSET, keys: { 1: PROOF_C, 2: PROOF_C, 4: PROOF_C } });
      getMintInfo = () => {
        const methods = [
          { method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 },
          { method: "onchain", unit: "sat", min_amount: 1_000, max_amount: 500_000 },
        ];
        const cache = { name: "Test Mint", version: "cdk/0.18.0", nuts: { 4: { methods: [{ method: "bolt11", unit: "sat" }], disabled: false }, 5: { methods, disabled: false }, 9: { supported: true } } };
        return {
          name: "Test Mint", version: "cdk/0.18.0", cache, nuts: cache.nuts,
          isSupported: (nut: number) => (nut === 9 ? { supported: true, params: [] } : { supported: true, params: methods }),
          supportsNut04Description: () => true,
          supportsAmountless: () => false,
        };
      };
      getFeesForProofs = () => real.Amount.from(0);
      getFeesToInclude = () => real.Amount.from(0);
      selectProofsToSend = (proofs: { id: string; amount: number; secret: string; C: string }[], amount: number) => {
        let sum = 0;
        const send: Proof[] = [], keep: Proof[] = [];
        for (const p of proofs) {
          const proof = { id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof;
          if (sum < amount) { send.push(proof); sum += p.amount; } else keep.push(proof);
        }
        return { keep, send: sum >= amount ? send : [] };
      };
      sendOffline = (amount: number, proofs: { id: string; amount: number; secret: string; C: string }[]) => {
        let sum = 0;
        const send: Proof[] = [];
        for (const p of proofs) {
          if (sum + p.amount <= amount) { send.push({ id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof); sum += p.amount; }
          if (sum === amount) return { keep: [], send };
        }
        throw new Error("No exact offline match");
      };
      prepareSwapToSend = async (amount: number, proofs: { id: string; amount: number; secret: string; C: string }[]) => {
        let sum = 0;
        const inputs: Proof[] = [];
        for (const p of proofs) {
          inputs.push({ id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof);
          sum += p.amount;
          if (sum >= amount) break;
        }
        return {
          amount: real.Amount.from(amount), fees: real.Amount.from(0), keysetId: KEYSET, inputs,
          keepOutputs: sum > amount ? [real.OutputData.createSingleRandomData(sum - amount, KEYSET)] : [],
          sendOutputs: [real.OutputData.createSingleRandomData(amount, KEYSET)],
        };
      };
      completeSwap = async (preview: { keepOutputs?: OutputData[]; sendOutputs?: OutputData[] }) => {
        const proof = (o: OutputData) => ({ id: KEYSET, amount: real.Amount.from(o.blindedMessage.amount), secret: new TextDecoder().decode(o.secret), C: PROOF_C });
        return { keep: (preview.keepOutputs ?? []).map(proof), send: (preview.sendOutputs ?? []).map(proof) };
      };
      ensureOperableKeysets = async () => {};
      prepareMelt = async (method: string, quote: { quote: string; amount: Amount }, inputs: Proof[]) => ({
        method, quote, inputs,
        outputData: [OutputData.createSingleRandomData(1, KEYSET), OutputData.createSingleRandomData(1, KEYSET)],
      });
      checkProofsStates = (proofs: unknown) => mint.checkProofsStates(proofs);
    },
  };
});

/** The mint's clock, a day ahead of this device's (or this device's set a day back). */
const SKEW_S = 24 * 3600;
const QUOTE_LIFE_S = 1800;

describe("an on-chain withdrawal the mint never received, whatever the device clock reads", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    dropDataKey();
    mint.checkProofsStates.mockImplementation(async (inputs: unknown[]) => inputs.map(() => ({ state: "UNSPENT" })));
    await transact([STORES.proofs, STORES.payments, STORES.walletTx, STORES.swaps, STORES.melts, STORES.quotes, STORES.settings], (stores) => {
      for (const s of Object.values(stores)) s.clear();
    });
    await transact([STORES.proofs], (stores) => {
      for (const [amount, secret] of [[10_000, "p-10000"], [2_000, "p-2000"], [500, "p-500"]] as const) {
        stores[STORES.proofs].put({ mint: TEST_MINT, id: KEYSET, amount, secret, C: PROOF_C });
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    dropDataKey();
  });

  async function withdrawLost(skewS: number, whileSending?: () => void) {
    const destination = fakeAddress();
    const mintNow = () => Math.floor(Date.now() / 1000) + skewS;
    let expiry = 0;
    const quote = (state: string) => ({
      quote: "nut05_q_lost", amount: 10_000, unit: "sat", state, expiry, address: destination,
      fee_options: [{ fee_index: 0, fee_reserve: 2_000, estimated_blocks: 3 }],
    });
    const fetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/block-height/0")) return new Response("0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206");
      if (url.endsWith("/fee-estimates")) return json({ "3": 2 });
      if (url === `${TEST_MINT}/v1/melt/quote/onchain`) { expiry = mintNow() + QUOTE_LIFE_S; return json(quote("UNPAID")); }
      // The melt request never reaches the mint: the connection drops.
      if (url === `${TEST_MINT}/v1/melt/onchain`) {
        whileSending?.();
        throw new TypeError("Failed to fetch");
      }
      // The mint never saw it: the quote is still unpaid, and its proofs unspent.
      if (url === `${TEST_MINT}/v1/melt/quote/onchain/nut05_q_lost`) return json(quote("UNPAID"));
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const wallet = new CashuWallet(() => [TEST_MINT], { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() }, () => [TEST_MINT], {
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const swap = await wallet.withdrawCashuToOnchain({ amountSats: 10_000, destination, network: "testnet", bitcoinNetwork: "regtest" });
    expect(swap.state).toBe("melting");
    expect(await wallet.balance("testnet")).toBe(500);
    return wallet;
  }

  it("with both clocks right, gives the sats back once no request can reach the mint and the quote has expired", async () => {
    const wallet = await withdrawLost(0);
    vi.advanceTimersByTime(QUOTE_LIFE_S * 1000 + 1000);
    const after = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(after[0]?.state).toBe("failed");
    expect(await wallet.balance("testnet")).toBe(12_500);
    await wallet.stop();
  });

  it("gives the sats back once no request can reach the mint, as a Lightning payment's do, on a device clock a day behind the mint's", async () => {
    const wallet = await withdrawLost(SKEW_S);
    // Past the melt request's longest life and its margin, and past the quote's life on the mint's clock.
    vi.advanceTimersByTime(Math.max(MELT_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS, QUOTE_LIFE_S * 1000) + 1000);
    const after = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(after[0]?.state).toBe("failed");
    expect(await wallet.balance("testnet")).toBe(12_500);
    await wallet.stop();
  });

  it("holds the sats while a request may still reach the mint, though the device clock steps a day forward meanwhile", async () => {
    const wallet = await withdrawLost(0);
    vi.advanceTimersByTime(30_000);
    expect((await wallet.recoverPendingOnchainSwaps({ network: "testnet" }))[0]?.state).toBe("melting");
    // The wall clock jumps a day ahead (set by hand, or a time server's step): the quote reads long expired on this
    // device a minute after the request went, while the mint may still be working on it.
    vi.setSystemTime(Date.now() + SKEW_S * 1000);
    vi.advanceTimersByTime(30_000);
    const soon = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(soon[0]?.state).toBe("melting");
    expect(await wallet.balance("testnet")).toBe(500);
    vi.advanceTimersByTime(MELT_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS);
    const after = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(after[0]?.state).toBe("failed");
    expect(await wallet.balance("testnet")).toBe(12_500);
    await wallet.stop();
  });

  it("holds the sats while a request may still reach the mint, though the device clock steps a day forward while the request is out", async () => {
    // The step lands before any recovery pass has asked about the withdrawal.
    const wallet = await withdrawLost(0, () => {
      vi.advanceTimersByTime(60_000);
      vi.setSystemTime(Date.now() + SKEW_S * 1000);
    });
    vi.advanceTimersByTime(30_000);
    const soon = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(soon[0]?.state).toBe("melting");
    expect(await wallet.balance("testnet")).toBe(500);
    vi.advanceTimersByTime(MELT_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS);
    const after = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(after[0]?.state).toBe("failed");
    expect(await wallet.balance("testnet")).toBe(12_500);
    await wallet.stop();
  });
});
