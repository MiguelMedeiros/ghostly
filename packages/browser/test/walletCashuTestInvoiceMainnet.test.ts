// covers: wallet.cashu.pay-invoice
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNewMintKeys, serializeMintKeys } from "@cashu/cashu-ts";
import { bech32 } from "@scure/base";
import { CashuWallet } from "../src/engine/wallet";
import { fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";
import { STORES, transact } from "../src/shared/idb";

/**
 * The Cashu wallet's Pay on Mainnet quoted an invoice of a test chain (lntb, lntbs, lnbcrt) at the real mints: the
 * person was shown a quote and a fee for something that cannot be paid, where every other Lightning source on Mainnet
 * refuses it. It is now refused with the same words before any mint is asked. Real cashu-ts in front of an in-memory
 * mint that quotes whatever it is asked.
 */
const MINT = "https://mint.example";
const json = { "content-type": "application/json" };
const answer = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: json });

function fakeMint() {
  const made = createNewMintKeys(8, undefined, { versionByte: 0 });
  const keyset = { id: made.keysetId, keys: serializeMintKeys(made.pubKeys) };
  const invoices = new Map<string, number>();
  /** Every path the wallet asked the mint for, in order. */
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    asked.push(path);
    if (path === "/v1/info") {
      const bolt11 = { methods: [{ method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 }], disabled: false };
      return answer({ name: "Fake", version: "nutshell/0.17.0", nuts: { 4: bolt11, 5: bolt11, 7: { supported: true }, 8: { supported: true }, 9: { supported: true } } });
    }
    if (path === "/v1/keysets") return answer({ keysets: [{ id: keyset.id, unit: "sat", active: true, input_fee_ppk: 0 }] });
    if (path === "/v1/keys" || path === `/v1/keys/${keyset.id}`) return answer({ keysets: [{ id: keyset.id, unit: "sat", keys: keyset.keys }] });
    if (path === "/v1/melt/quote/bolt11") {
      return answer({ quote: "melt-1", request: body.request, amount: invoices.get(body.request)!, fee_reserve: 2, unit: "sat", state: "UNPAID", expiry: 4_000_000_000, change: [] });
    }
    return new Response("not found", { status: 404 });
  }));
  return {
    asked,
    /** An invoice for `amount` sats under this chain's prefix (`bc` Bitcoin, `tb` testnet, `tbs` signet, `bcrt` regtest). */
    invoice: (amount: number, chain: "bc" | "tb" | "tbs" | "bcrt") => {
      const { words } = bech32.decode(fakeInvoice(amount, new Uint8Array(32).fill(7)) as `${string}1${string}`, false);
      const invoice = bech32.encode(`ln${chain}${amount * 10}n`, words, false);
      invoices.set(invoice, amount);
      return invoice;
    },
  };
}
let mint: ReturnType<typeof fakeMint>;

const events = () => ({ onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn(), onSwapSettled: vi.fn() });
const wallets: CashuWallet[] = [];
const openWallet = () => { const wallet = new CashuWallet(() => [MINT], events()); wallets.push(wallet); return wallet; };

beforeEach(async () => {
  await transact([STORES.proofs, STORES.payments, STORES.walletTx, STORES.swaps, STORES.melts, STORES.quotes, STORES.settings, STORES.intents], (s) => { for (const name of Object.keys(s)) s[name].clear(); });
  mint = fakeMint();
});
afterEach(async () => {
  for (const wallet of wallets.splice(0)) await wallet.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Cashu wallet's Pay on Mainnet of an invoice of a test chain", () => {
  it.each([["tb", "testnet"], ["tbs", "signet"], ["bcrt", "regtest"]] as const)("ln%s: refused as every Mainnet Lightning source refuses it, before any mint is asked", async (chain, network) => {
    const wallet = openWallet();
    await expect(wallet.quoteInvoice(mint.invoice(30, chain), "mainnet")).rejects.toThrow(`That invoice is for ${network}, a test network: pay it from a Testnet wallet`);
    expect(mint.asked).not.toContain("/v1/melt/quote/bolt11");
  });

  it("a Bitcoin invoice on Mainnet, and a test-chain one on Testnet, are still asked of the mint", async () => {
    const wallet = openWallet();
    // No coins here: the mint quotes it, and the wallet then says it holds too little, not that the chain is wrong.
    await expect(wallet.quoteInvoice(mint.invoice(30, "bc"), "mainnet")).rejects.toThrow(/not enough|Not enough/i);
    await expect(wallet.quoteInvoice(mint.invoice(30, "bcrt"), "testnet")).rejects.toThrow(/not enough|Not enough/i);
    expect(mint.asked.filter((path) => path === "/v1/melt/quote/bolt11")).toHaveLength(2);
  });
});
