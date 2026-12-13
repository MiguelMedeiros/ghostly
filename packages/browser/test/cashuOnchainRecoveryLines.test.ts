// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CashuOnchainManager, type CashuWalletOnchainHost, type StoredOnchainSwap } from "../src/engine/cashuOnchain";
import { STORES, transact } from "../src/shared/idb";

// A recovery pass asks each stored Cashu on-chain withdrawal's mint about it. One mint that hangs costs up to 20 s an
// ask, and the pass asked every withdrawal in turn: three stored at a hanging mint held the fourth, at a live mint,
// back for a minute. Now each mint's withdrawals are asked in order, beside the other mints'.

const HANGING = "https://hanging-mint.example";
const LIVE = "https://live-mint.example";
const SWAP_PREFIX = "cashuOnchainSwap-";
const HTTP_TIMEOUT_MS = 20_000;

function swapRow(id: string, mint: string): StoredOnchainSwap {
  return {
    id,
    route: "nut05_onchain",
    state: "melting",
    network: "testnet",
    bitcoinNetwork: "testnet",
    mint,
    destinationAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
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

async function seed(swaps: StoredOnchainSwap[]): Promise<void> {
  await transact([STORES.settings], (stores) => {
    for (const s of swaps) stores[STORES.settings].put(s, `${SWAP_PREFIX}${s.id}`);
  });
}

let t0 = 0;
/** Each ask: the quote asked about and when, in ms since the pass started. */
const asked: { quote: string; at: number }[] = [];
/** The hanging mint never answers (until the ask's own timeout aborts it); the live one says 503 at once. */
const fetcher = vi.fn((input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  asked.push({ quote: url.split("/").pop()!, at: Date.now() - t0 });
  if (new URL(url).origin === LIVE) return Promise.resolve(new Response("unavailable", { status: 503 }));
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
});
const firstAsk = (quote: string) => asked.find((a) => a.quote === quote)?.at;

let manager: CashuOnchainManager | undefined;

/** Lets storage reads (fake-indexeddb, on real setImmediate) finish without moving the clock. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function elapse(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await flush();
  }
}

describe("Cashu on-chain withdrawal recovery across mints", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_700_000_000_000 });
    asked.length = 0;
    fetcher.mockClear();
    await transact([STORES.settings], (stores) => stores[STORES.settings].clear());
    // Stored (and read back) in key order: the hanging mint's three first.
    await seed([swapRow("a1", HANGING), swapRow("a2", HANGING), swapRow("a3", HANGING), swapRow("b1", LIVE)]);
    manager = new CashuOnchainManager({ notifyChanged: vi.fn() } as unknown as CashuWalletOnchainHost, {
      fetch: fetcher as unknown as typeof fetch,
      httpTimeoutMs: HTTP_TIMEOUT_MS,
    });
    t0 = Date.now();
  });

  afterEach(async () => {
    await manager?.stop();
    manager = undefined;
    vi.useRealTimers();
  });

  it("asks a live mint at once while another mint hangs, and the hanging mint's withdrawals one after another", async () => {
    const pass = manager!.recoverPendingOnchainSwaps();
    await flush();
    // The live mint is asked at 0 ms, where it waited for the three hanging asks first (60 s).
    expect(firstAsk("quote-b1")).toBe(0);

    await elapse(3 * HTTP_TIMEOUT_MS);
    await pass;
    // Within one mint, in stored order, each after the one before gave up.
    expect(asked.filter((a) => a.quote.startsWith("quote-a"))).toEqual([
      { quote: "quote-a1", at: 0 },
      { quote: "quote-a2", at: HTTP_TIMEOUT_MS },
      { quote: "quote-a3", at: 2 * HTTP_TIMEOUT_MS },
    ]);
  });

  it("asks only the named mints' withdrawals when asked for those mints (a mint's removal)", async () => {
    let done = false;
    const pass = manager!.recoverPendingOnchainSwaps({ mints: [LIVE] }).then(() => (done = true));
    await flush();

    expect(done).toBe(true);
    expect(asked.map((a) => a.quote)).toEqual(["quote-b1"]);
    await pass;
  });
});
