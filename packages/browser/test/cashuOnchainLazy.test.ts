// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CashuWallet } from "../src/engine/wallet";
import type { CashuOnchainSwapState, StoredOnchainSwap } from "../src/engine/cashuOnchain";

// The Cashu -> Bitcoin Layer 1 swap engine (engine/cashuOnchain.ts with core's Boltz, MuSig2 and NUT-05 codecs) is
// a chunk of its own on the web: a wallet loads it for a withdrawal, or at start when one is stored to resume, and
// not on the first load of every Cashu user. Each test starts from a fresh module registry, so "loaded" is per test.

const engine = { loads: 0 };
/** Counts the engine module's evaluations: registered again for every test's fresh module registry. */
function countEngineLoads(): void {
  engine.loads = 0;
  vi.doMock("../src/engine/cashuOnchain", async (importOriginal) => {
    engine.loads++;
    return importOriginal();
  });
}

const MINT = "https://testnut.cashu.space";
const OTHER_MINT = "https://other-mint.example";
const SWAP_PREFIX = "cashuOnchainSwap-";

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

type Idb = typeof import("../src/shared/idb");
let idb: Idb;
let wallet: CashuWallet | undefined;
/** The mint never answers: a stored withdrawal it is asked about stays as it was. */
const fetcher = vi.fn(async (_url: string | URL | Request) => new Response("unavailable", { status: 503 }));

async function seed(swaps: StoredOnchainSwap[]): Promise<void> {
  await idb.transact([idb.STORES.settings], (stores) => {
    for (const s of swaps) stores[idb.STORES.settings].put(s, `${SWAP_PREFIX}${s.id}`);
  });
}

async function storedIds(): Promise<string[]> {
  const rows = await idb.wrap<{ id?: string; route?: string }[]>((await idb.store(idb.STORES.settings, "readonly")).getAll());
  return rows.filter((row) => !!row && typeof row === "object" && typeof row.route === "string").map((row) => row.id!).sort();
}

/** A wallet with no mint to poll at start: nothing but the swap engine's own start can ask the network. */
async function newWallet(): Promise<CashuWallet> {
  const { CashuWallet } = await import("../src/engine/wallet");
  wallet = new CashuWallet(
    () => [],
    { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
    () => [],
    { fetch: fetcher as unknown as typeof fetch, recoveryIntervalMs: 60_000 },
  );
  return wallet;
}

/** Real time for the start's storage count and, when there is one, the engine's import. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

const askedAbout = (id: string) => fetcher.mock.calls.some(([url]) => String(url).endsWith(`/v1/melt/quote/onchain/quote-${id}`));

describe("Cashu wallet's on-chain withdrawal engine, loaded on first need", () => {
  beforeEach(async () => {
    vi.resetModules();
    countEngineLoads();
    fetcher.mockClear();
    idb = await import("../src/shared/idb");
    await idb.transact([idb.STORES.settings], (stores) => stores[idb.STORES.settings].clear());
  });

  afterEach(async () => {
    await wallet?.stop();
    wallet = undefined;
    vi.restoreAllMocks();
    vi.doUnmock("../src/engine/cashuOnchain");
  });

  it("starts, shows its view and removes a mint without loading the engine while no withdrawal is stored", async () => {
    const w = await newWallet();
    w.start();
    await settle();

    expect(engine.loads).toBe(0);
    const view = await w.view();
    expect(view.pendingOnchainSwaps).toBeUndefined();
    await expect(w.recoverPendingOnchainSwaps()).resolves.toEqual([]);
    await expect(w.forget([MINT])).resolves.toBeUndefined();
    expect(engine.loads).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("loads the engine at start when a withdrawal is stored, and resumes it by asking its mint", async () => {
    await seed([swapRow("open", MINT, "melting")]);
    const w = await newWallet();
    w.start();

    await vi.waitFor(() => expect(askedAbout("open")).toBe(true));
    expect(engine.loads).toBe(1);
    expect((await w.view()).pendingOnchainSwaps?.map((s) => s.id)).toEqual(["open"]);
  });

  it("lists settled withdrawals without loading the engine at start or asking their mint anything", async () => {
    await seed([swapRow("done", MINT, "claimed"), swapRow("lost", MINT, "failed"), swapRow("back", MINT, "refunded")]);
    const w = await newWallet();
    w.start();
    await settle();

    expect(engine.loads).toBe(0);
    expect((await w.listPendingOnchainSwaps({ includeTerminal: true })).map((s) => s.id).sort()).toEqual(["back", "done", "lost"]);
    expect(await w.listPendingOnchainSwaps()).toEqual([]);
    await expect(w.recoverPendingOnchainSwaps()).resolves.toHaveLength(3);
    expect(engine.loads).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("loads the engine at start for the one open withdrawal among settled ones", async () => {
    await seed([swapRow("done", MINT, "claimed"), swapRow("open", MINT, "melting")]);
    const w = await newWallet();
    w.start();

    await vi.waitFor(() => expect(askedAbout("open")).toBe(true));
    expect(engine.loads).toBe(1);
    expect(askedAbout("done")).toBe(false);
  });

  it("answers a recovery for a mint with no open withdrawal from the stored rows, and loads the engine for one that has", async () => {
    await seed([swapRow("done", MINT, "claimed"), swapRow("elsewhere", OTHER_MINT, "melting")]);
    const w = await newWallet();

    await expect(w.onchain.recoverPendingOnchainSwaps({ mints: [MINT] })).resolves.toHaveLength(2);
    expect(engine.loads).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();

    await w.onchain.recoverPendingOnchainSwaps({ mints: [OTHER_MINT] });
    expect(engine.loads).toBe(1);
    expect(askedAbout("elsewhere")).toBe(true);
  });

  it("loads the engine for a withdrawal", async () => {
    const w = await newWallet();
    w.start();
    await settle();
    expect(engine.loads).toBe(0);

    await expect(w.withdrawCashuToOnchain({ amountSats: 6_000, destination: "bcrt1qexampleexampleexampleexampleexample0", network: "testnet" }))
      .rejects.toMatchObject({ name: "CashuOnchainSwapError" });
    expect(engine.loads).toBe(1);
  });

  it("removes a mint whose open withdrawal's loss is accepted, its other rows kept, and refuses it otherwise", async () => {
    await seed([swapRow("open", MINT, "melting"), swapRow("done", MINT, "claimed"), swapRow("elsewhere", OTHER_MINT, "melting")]);
    const w = await newWallet();

    await expect(w.forget([MINT])).rejects.toThrow(/still in flight/i);
    expect(await storedIds()).toEqual(["done", "elsewhere", "open"]);
    await expect(w.forget([MINT], true)).resolves.toBeUndefined();

    expect(await storedIds()).toEqual(["elsewhere"]);
    // The removal asked the mint once more about its open withdrawal first, through the engine.
    expect(askedAbout("open")).toBe(true);
    expect(engine.loads).toBe(1);
  });

  it("refuses a withdrawal plainly when the engine's code does not load, and loads it on the next try", async () => {
    const { cashuOnchainChunk } = await import("../src/engine/cashuOnchainLazy");
    const load = vi.spyOn(cashuOnchainChunk, "load").mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"));
    const w = await newWallet();
    const ask = () => w.withdrawCashuToOnchain({ amountSats: 6_000, destination: "bcrt1qexampleexampleexampleexampleexample0", network: "testnet" });

    await expect(ask()).rejects.toMatchObject({
      name: "CashuOnchainSwapError",
      code: "network_unreachable",
      message: expect.stringMatching(/could not be loaded/),
    });
    expect(engine.loads).toBe(0);

    // The next try imports it again: the failed load was not kept.
    const next: { name?: string; code?: string } = await ask().then(() => ({}), (error: unknown) => error as { name?: string; code?: string });
    expect(load).toHaveBeenCalledTimes(2);
    expect(engine.loads).toBe(1);
    expect(next).toMatchObject({ name: "CashuOnchainSwapError" });
    expect(next.code).not.toBe("network_unreachable");
  });

  it("starts with a stored withdrawal while the engine's code does not load, then resumes it once asked", async () => {
    await seed([swapRow("open", MINT, "melting")]);
    const { cashuOnchainChunk } = await import("../src/engine/cashuOnchainLazy");
    vi.spyOn(cashuOnchainChunk, "load").mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"));
    const w = await newWallet();

    w.start();
    await settle();
    expect(engine.loads).toBe(0);
    expect(askedAbout("open")).toBe(false);

    await w.recoverPendingOnchainSwaps();
    expect(engine.loads).toBe(1);
    expect(askedAbout("open")).toBe(true);
  });
});
