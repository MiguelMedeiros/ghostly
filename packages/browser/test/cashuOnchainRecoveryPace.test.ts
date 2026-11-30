// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CashuOnchainManager,
  type CashuOnchainSwapState,
  type CashuWalletOnchainHost,
  type StoredOnchainSwap,
} from "../src/engine/cashuOnchain";
import { STORES, store, transact, wrap } from "../src/shared/idb";

// A stored Cashu on-chain withdrawal the recovery timer asks its mint about goes on its own pace: at the recovery
// interval (30 s), then twice as late after every pass that brought no news, up to 10 minutes. One whose mint forgot
// the quote (404) was asked every 30 s for as long as the app ran: 121 asks an hour, about 2,900 a day each. A start,
// or a caller asking now, still asks at once, and a withdrawal its mint keeps PENDING is still settled once it pays.

const MINT = "https://mint-a.example";
const SWAP_PREFIX = "cashuOnchainSwap-";
const HOUR = 60 * 60_000;

function swapRow(id: string, state: CashuOnchainSwapState = "melting"): StoredOnchainSwap {
  return {
    id,
    route: "nut05_onchain",
    state,
    network: "testnet",
    bitcoinNetwork: "testnet",
    mint: MINT,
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

async function put(swap: StoredOnchainSwap): Promise<void> {
  await transact([STORES.settings], (stores) => {
    stores[STORES.settings].put(swap, `${SWAP_PREFIX}${swap.id}`);
  });
}

async function storedState(id: string): Promise<string | undefined> {
  const s = await store(STORES.settings, "readonly");
  return (await wrap<StoredOnchainSwap | undefined>(s.get(`${SWAP_PREFIX}${id}`)))?.state;
}

/** The mint's answer about a quote: an HTTP status, or a NUT-05 on-chain melt quote in `state`. */
let mintAnswer: number | "PENDING" | "PAID" = 404;
const fetcher = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (typeof mintAnswer === "number") return new Response("Quote not found", { status: mintAnswer });
  const quote = url.split("/").pop();
  return new Response(JSON.stringify({ quote, amount: 6_000, unit: "sat", state: mintAnswer, expiry: 4_000_000_000, fee_reserve: 100 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
});
const asks = () => fetcher.mock.calls.length;

const settleNut05MeltPaid = vi.fn(async ({ swap }: { swap: StoredOnchainSwap }) => {
  const claimed: StoredOnchainSwap = { ...swap, state: "claimed", updatedAt: Date.now(), settledAt: Date.now() };
  await put(claimed);
  return claimed;
});
const host = { settleNut05MeltPaid, notifyChanged: vi.fn() } as unknown as CashuWalletOnchainHost;

let manager: CashuOnchainManager | undefined;
const newManager = () => (manager = new CashuOnchainManager(host, { fetch: fetcher as unknown as typeof fetch }));

/** Lets a pass's storage reads (fake-indexeddb, on real setImmediate) finish without moving the clock. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Moves the clock `ms` forward, one second at a time, letting each pass the timer starts finish. */
async function elapse(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await flush();
  }
}

describe("Cashu on-chain withdrawal recovery pace", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_700_000_000_000 });
    fetcher.mockClear();
    settleNut05MeltPaid.mockClear();
    mintAnswer = 404;
    await transact([STORES.settings], (stores) => stores[STORES.settings].clear());
  });

  afterEach(async () => {
    await manager?.stop();
    manager = undefined;
    vi.useRealTimers();
  });

  it("asks a mint that forgot the quote at once on start, then ever less often, about 10 times in an hour", async () => {
    await put(swapRow("lost"));
    newManager().start();
    await flush();
    expect(asks()).toBe(1);

    await elapse(HOUR);
    // 0 s, then 30 s, 60 s, 2, 4, 8 minutes apart, then every 10 minutes: 10 asks, where it was 121.
    expect(asks()).toBe(10);
    expect(await storedState("lost")).toBe("melting");
  });

  it("keeps asking about a withdrawal its mint keeps PENDING, and settles it within one wait once it is paid", async () => {
    mintAnswer = "PENDING";
    await put(swapRow("slow"));
    newManager().start();
    await elapse(30 * 60_000);
    const pendingAsks = asks();
    // Still asked while PENDING, on the same growing pace: 0 s, 30 s, 1.5, 3.5, 7.5, 15.5 and 25.5 minutes in.
    expect(pendingAsks).toBe(7);

    mintAnswer = "PAID";
    await elapse(10 * 60_000);
    expect(settleNut05MeltPaid).toHaveBeenCalledTimes(1);
    expect(await storedState("slow")).toBe("claimed");

    // Settled: nobody asks about it any more.
    const settledAsks = asks();
    await elapse(HOUR);
    expect(asks()).toBe(settledAsks);
  });

  it("asks at once when a caller asks now or the engine starts again, whatever the pace reached", async () => {
    await put(swapRow("lost"));
    const m = newManager();
    m.start();
    await elapse(HOUR);
    const before = asks();

    await m.recoverPendingOnchainSwaps();
    expect(asks()).toBe(before + 1);

    await m.stop();
    m.start();
    await flush();
    expect(asks()).toBe(before + 2);
    // The new run's pace starts over: its next ask is 30 s later.
    await elapse(30_000);
    expect(asks()).toBe(before + 3);
  });
});
