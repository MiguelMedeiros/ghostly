// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { buildBoltzReverseSwapTree, txHash, type BitcoinNetwork, type Tx } from "@ghostly/core";
import { CashuOnchainManager, type CashuWalletOnchainHost, type StoredOnchainSwap } from "../src/engine/cashuOnchain";
import { STORES, transact } from "../src/shared/idb";

// A Boltz withdrawal whose claim waits in the mempool gives recovery no news, so its asks back off; but the claim's fee
// is bumped only on an ask within 18 blocks of the swap's timeout block, where Boltz may take the lockup back. Its asks
// are therefore paced in its chain's blocks: on Mutinynet's 30-second blocks the 10-minute backoff alone (20 blocks)
// skipped most of that window, while on 10-minute blocks the pace stays what it was.

const ESPLORA = "https://esplora.example/api";
const SWAP_PREFIX = "cashuOnchainSwap-";
const SIGNET_GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
/** Block 1 tells the signets apart. */
const BLOCK_1: Partial<Record<BitcoinNetwork, string>> = {
  signet: "00000086d6b2636cb2a392d45edc4ec544a10024d30141c9adf4bfd9de533b53",
  mutinynet: "000002855893a0a9b24eaffc5efc770558a326fee4fc10c9da22fc19cd2954f9",
};
const START_TIP = 500;
const HEADROOM = 18;
const CLAIM_TXID = "c".repeat(64);

const preimage = new Uint8Array(32).fill(7);
const claimSecretKey = new Uint8Array(32).fill(0x11);
const refundSecretKey = new Uint8Array(32).fill(0x22);
const claimPublicKeyHex = bytesToHex(secp256k1.getPublicKey(claimSecretKey, true));
const refundPublicKeyHex = bytesToHex(secp256k1.getPublicKey(refundSecretKey, true));
const preimageHashHex = bytesToHex(sha256(preimage));

function swapOn(bitcoinNetwork: BitcoinNetwork, timeoutBlockHeight: number) {
  const built = buildBoltzReverseSwapTree({
    preimageHash: preimageHashHex,
    claimPublicKey: claimPublicKeyHex,
    refundPublicKey: refundPublicKeyHex,
    timeoutBlockHeight,
    bitcoinNetwork,
  });
  if (!built.ok) throw new Error(built.reason);
  const tree = built.tree;
  const lockupTx: Tx = {
    version: 2,
    lockTime: 0,
    inputs: [{ txid: new Uint8Array(32).fill(0x42), vout: 0, scriptSig: new Uint8Array(0), sequence: 0xfffffffd, witness: [new Uint8Array(64).fill(1)] }],
    outputs: [{ value: 6_000n, script: tree.scriptPubKey }],
  };
  const lockupTxid = bytesToHex(txHash(lockupTx).slice().reverse());
  const row: StoredOnchainSwap = {
    id: "boltz-swap1",
    boltzSwapId: "swap1",
    route: "boltz_reverse_swap",
    state: "claim_pending",
    network: "testnet",
    bitcoinNetwork,
    mint: "https://testnut.cashu.space",
    destinationAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    destinationSource: "explicit",
    invoiceAmountSats: 6_100,
    expectedOnchainAmountSats: 6_000,
    totalCashuSats: 6_200,
    feeRateSatPerVb: 2,
    meltQuoteId: "quote-swap1",
    outlaySats: 6_200,
    createdAt: 1,
    updatedAt: 1,
    esploraUrls: [ESPLORA],
    preimageHashHex,
    claimPublicKeyHex,
    refundPublicKeyHex,
    swapTree: {
      claimLeaf: { version: 0xc0, output: tree.claimLeaf.scriptHex },
      refundLeaf: { version: 0xc0, output: tree.refundLeaf.scriptHex },
    },
    lockupAddress: tree.lockupAddress,
    lockupScriptPubKeyHex: tree.scriptPubKeyHex,
    timeoutBlockHeight,
    txid: CLAIM_TXID,
    claimTxids: [CLAIM_TXID],
    lockupTxid,
    lockupVout: 0,
    lockupAmountSats: 6_000,
  };
  return { row, lockupTxid };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** The chain as Esplora tells it: a block every `blockMs` from `START_TIP`, and the claim in the mempool or mined. */
const chain = { blockMs: 30_000, t0: 0, claimConfirmed: false, lockupTxid: "", block1: "" };
const tip = () => START_TIP + Math.floor((Date.now() - chain.t0) / chain.blockMs);
/** The tip at each ask about the claim's status. */
const claimAsks: number[] = [];
const fetcher = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url === `${ESPLORA}/block-height/0`) return new Response(SIGNET_GENESIS);
  if (url === `${ESPLORA}/block-height/1`) return new Response(chain.block1);
  if (url === `${ESPLORA}/blocks/tip/height`) return new Response(String(tip()));
  if (url === `${ESPLORA}/tx/${CLAIM_TXID}/status`) {
    claimAsks.push(tip());
    return json(chain.claimConfirmed ? { confirmed: true, block_height: tip() } : { confirmed: false });
  }
  return new Response("not found", { status: 404 });
});

const host = {
  reconcileBoltzMelt: vi.fn(async () => ({ outcome: "pending" as const })),
  notifyChanged: vi.fn(),
  recordBoltzClaimed: vi.fn(async ({ swap }: { swap: StoredOnchainSwap }) => {
    await putRow(swap);
    return swap;
  }),
} as unknown as CashuWalletOnchainHost;

async function putRow(row: StoredOnchainSwap): Promise<void> {
  await transact([STORES.settings], (stores) => stores[STORES.settings].put(row, `${SWAP_PREFIX}${row.id}`));
}

type Internals = Record<string, unknown> & { readStoredSwap(id: string): Promise<StoredOnchainSwap | undefined> };

let manager: CashuOnchainManager | undefined;
/** The tip at each fee bump (a claim sent again at a forced fee rate). */
const bumps: number[] = [];

async function startOn(bitcoinNetwork: BitcoinNetwork, blockMs: number, blocksToTimeout: number): Promise<number> {
  chain.blockMs = blockMs;
  chain.block1 = BLOCK_1[bitcoinNetwork]!;
  const timeout = START_TIP + blocksToTimeout;
  const { row, lockupTxid } = swapOn(bitcoinNetwork, timeout);
  chain.lockupTxid = lockupTxid;
  await putRow(row);
  manager = new CashuOnchainManager(host, { fetch: fetcher as unknown as typeof fetch });
  const internals = manager as unknown as Internals;
  internals.openSwapSecrets = async () => ({
    kind: "boltz",
    preimageHex: bytesToHex(preimage),
    claimSecretKeyHex: bytesToHex(claimSecretKey),
  });
  internals.computeRbfBumpedFeeRate = () => 5;
  internals.resolveClaimPayoutOnEsplora = async () => ({ payoutSats: 5_800, txHex: "00", feeSats: 200 });
  // The bump leaves the row as it was: the pace alone brings the next ask (no "news" resets it).
  internals.buildAndBroadcastBoltzClaim = async ({ swap, forceFeeRateSatPerVb }: { swap: StoredOnchainSwap; forceFeeRateSatPerVb?: number }) => {
    if (forceFeeRateSatPerVb !== undefined) bumps.push(tip());
    return swap;
  };
  manager.start();
  await flush();
  return timeout;
}

/** Lets a pass's storage reads (fake-indexeddb, on real setImmediate) finish without moving the clock. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function elapse(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await flush();
  }
}

const unique = (tips: number[]) => [...new Set(tips)];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

beforeEach(async () => {
  claimAsks.length = 0;
  bumps.length = 0;
  chain.claimConfirmed = false;
  fetcher.mockClear();
  vi.mocked(host.recordBoltzClaimed).mockClear();
  await transact([STORES.settings], (stores) => stores[STORES.settings].clear());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_700_000_000_000 });
  chain.t0 = Date.now();
});

afterEach(async () => {
  await manager?.stop();
  manager = undefined;
  vi.useRealTimers();
});

describe("the recovery pace of a Boltz withdrawal whose claim waits in the mempool", () => {
  it("on 30-second blocks: asks a few blocks apart, bumps the fee at the window's first block, then at every block", async () => {
    const timeout = await startOn("mutinynet", 30_000, 60);
    await elapse(62 * 30_000);

    const asked = unique(claimAsks);
    // Before the window: never more than 6 blocks (a third of it) between two asks.
    const before = asked.filter((t) => t < timeout - HEADROOM);
    for (let i = 1; i < before.length; i++) expect(before[i]! - before[i - 1]!).toBeLessThanOrEqual(6);
    // The first bump lands in the window's first blocks (it was 9 blocks before the timeout), and every block in it
    // and past the timeout is asked and bumped.
    expect(bumps[0]).toBeGreaterThanOrEqual(timeout - HEADROOM);
    expect(bumps[0]).toBeLessThanOrEqual(timeout - 15);
    expect(asked).toEqual(expect.arrayContaining(range(bumps[0]!, timeout + 1)));
    expect(unique(bumps).filter((t) => t <= timeout + 1)).toEqual(range(bumps[0]!, timeout + 1));
  }, 60_000);

  it("on 10-minute blocks: keeps the backoff up to every 10 minutes, and asks and bumps at every block in the window", async () => {
    const timeout = await startOn("signet", 600_000, 30);
    await elapse(60 * 60_000);
    // 0 s, then 30 s, 60 s, 2, 4, 8 minutes apart, then every 10 minutes: as for any withdrawal with no news.
    expect(claimAsks).toHaveLength(10);

    await elapse((32 - 6) * 600_000);
    expect(bumps[0]).toBe(timeout - HEADROOM);
    expect(unique(bumps).filter((t) => t <= timeout + 1)).toEqual(range(timeout - HEADROOM, timeout + 1));
    expect(unique(claimAsks)).toEqual(expect.arrayContaining(range(timeout - HEADROOM, timeout + 1)));
  }, 60_000);

  it("stops asking once the claim is mined", async () => {
    const timeout = await startOn("mutinynet", 30_000, 30);
    await elapse(16 * 30_000);
    expect(bumps.length).toBeGreaterThan(0);
    expect(tip()).toBeLessThan(timeout);

    chain.claimConfirmed = true;
    await elapse(60_000);
    expect(host.recordBoltzClaimed).toHaveBeenCalled();
    expect((await (manager as unknown as Internals).readStoredSwap("boltz-swap1"))?.state).toBe("claimed");
    const asksAtMined = claimAsks.length;
    const bumpsAtMined = bumps.length;

    await elapse(20 * 60_000);
    expect(claimAsks).toHaveLength(asksAtMined);
    expect(bumps).toHaveLength(bumpsAtMined);
  }, 60_000);
});
