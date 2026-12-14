// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { CashuOnchainManager, type CashuWalletOnchainHost, type StoredOnchainSwap } from "../src/engine/cashuOnchain";

// One check of a Boltz withdrawal's lockup asks Esplora for the transaction Boltz names. While Esplora does not have
// it yet (the usual mempool lag), each Esplora is asked once for it, not once inside Boltz's status answer and again
// after it. The check runs every 1.5 s while a withdrawal is watched, and on every recovery pass.

const ESPLORAS = ["https://esplora-a.example/api", "https://esplora-b.example/api"];
const BOLTZ = "https://boltz.example/api";
const LOCKUP_TXID = "ab".repeat(32);
const LOCKUP_ADDRESS = "bcrt1plockuplockuplockuplockuplockuplockuplockuplockupq0";

function boltzSwap(): StoredOnchainSwap {
  return {
    id: "boltz-swap1",
    route: "boltz_reverse_swap",
    state: "melting",
    network: "testnet",
    bitcoinNetwork: "regtest",
    mint: "https://testnut.cashu.space",
    destinationAddress: "bcrt1qexampleexampleexampleexampleexample0",
    destinationSource: "explicit",
    invoiceAmountSats: 6_000,
    expectedOnchainAmountSats: 6_000,
    totalCashuSats: 6_100,
    feeRateSatPerVb: 2,
    meltQuoteId: "quote-swap1",
    outlaySats: 6_100,
    createdAt: 1,
    updatedAt: 1,
    boltzUrl: BOLTZ,
    boltzSwapId: "swap1",
    esploraUrls: ESPLORAS,
    timeoutBlockHeight: 500,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Esplora has no lockup yet; Boltz names it in its transaction answer and, unless `statusFails`, in its status. */
function network(statusFails: boolean) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/block-height/0")) return new Response("0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206");
    if (url.endsWith("/blocks/tip/height")) return new Response("100");
    if (url.includes("/address/")) return json([]);
    if (url === `${BOLTZ}/v2/swap/reverse/swap1/transaction`) return json({ id: LOCKUP_TXID });
    if (url === `${BOLTZ}/v2/swap/swap1`) {
      return statusFails ? new Response("busy", { status: 503 }) : json({ status: "transaction.mempool", transaction: { id: LOCKUP_TXID } });
    }
    return new Response("Transaction not found", { status: 404 });
  });
}

type Inspect = { inspectBoltzLockup(swap: StoredOnchainSwap, tree: { lockupAddress: string; scriptPubKeyHex: string }): Promise<unknown> };

async function checkOnce(statusFails: boolean) {
  const fetcher = network(statusFails);
  const manager = new CashuOnchainManager({} as CashuWalletOnchainHost, { fetch: fetcher as unknown as typeof fetch });
  const result = await (manager as unknown as Inspect).inspectBoltzLockup(boltzSwap(), {
    lockupAddress: LOCKUP_ADDRESS,
    scriptPubKeyHex: `5120${"cd".repeat(32)}`,
  });
  const urls = fetcher.mock.calls.map(([url]) => String(url));
  return { result, urls, txAsks: urls.filter((url) => url.includes("/tx/")) };
}

describe("a Boltz withdrawal's lockup check", () => {
  it("asks each Esplora once for a lockup Boltz names that Esplora does not have yet", async () => {
    const { result, urls, txAsks } = await checkOnce(false);

    expect(result).toEqual({ tipHeight: 100 });
    expect(txAsks).toEqual(ESPLORAS.map((esplora) => `${esplora}/tx/${LOCKUP_TXID}/hex`));
    // Block 0, the tip height and the address on each Esplora, Boltz's transaction and status, the transaction on each
    // Esplora.
    expect(urls).toHaveLength(10);
  });

  it("still asks each Esplora once about Boltz's lockup when its status call fails", async () => {
    const { result, txAsks } = await checkOnce(true);

    expect(result).toEqual({ tipHeight: 100 });
    expect(txAsks).toEqual(ESPLORAS.map((esplora) => `${esplora}/tx/${LOCKUP_TXID}/hex`));
  });
});
