// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { buildBoltzReverseSwapTree, encodeTx, txHash, type Tx } from "@ghostly/core";
import { CashuOnchainManager, type CashuWalletOnchainHost, type StoredOnchainSwap } from "../src/engine/cashuOnchain";
import { STORES, transact } from "../src/shared/idb";

// A new Boltz withdrawal's watch asks for its lockup every 1.5 s, for up to 2 minutes. Its claim waits for the
// lockup's first confirmation, which takes a block (about 10 minutes): once the watch sees the lockup out but not yet
// mined, it ends there and leaves the withdrawal pending to recovery, which asks once a minute and claims once it is
// mined. The watch does not keep reading Esplora and Boltz every 1.5 s to its deadline for nothing.

const ESPLORA = "https://esplora.example/api";
const BOLTZ = "https://boltz.example/api";
const SWAP_PREFIX = "cashuOnchainSwap-";
const TIMEOUT_BLOCK = 900;

const preimage = new Uint8Array(32).fill(7);
const claimSecretKey = new Uint8Array(32).fill(0x11);
const refundSecretKey = new Uint8Array(32).fill(0x22);
const claimPublicKeyHex = bytesToHex(secp256k1.getPublicKey(claimSecretKey, true));
const refundPublicKeyHex = bytesToHex(secp256k1.getPublicKey(refundSecretKey, true));
const preimageHashHex = bytesToHex(sha256(preimage));

const built = buildBoltzReverseSwapTree({
  preimageHash: preimageHashHex,
  claimPublicKey: claimPublicKeyHex,
  refundPublicKey: refundPublicKeyHex,
  timeoutBlockHeight: TIMEOUT_BLOCK,
  bitcoinNetwork: "regtest",
});
if (!built.ok) throw new Error(built.reason);
const tree = built.tree;

const lockupTx: Tx = {
  version: 2,
  lockTime: 0,
  inputs: [{ txid: new Uint8Array(32).fill(0x42), vout: 0, scriptSig: new Uint8Array(0), sequence: 0xfffffffd, witness: [new Uint8Array(64).fill(1)] }],
  outputs: [{ value: 6_000n, script: tree.scriptPubKey }],
};
const LOCKUP_HEX = bytesToHex(encodeTx(lockupTx, true));
const LOCKUP_TXID = bytesToHex(txHash(lockupTx).slice().reverse());

function boltzSwap(boltz: boolean): StoredOnchainSwap {
  return {
    id: "boltz-swap1",
    boltzSwapId: "swap1",
    route: "boltz_reverse_swap",
    state: "melting",
    network: "testnet",
    bitcoinNetwork: "regtest",
    mint: "https://testnut.cashu.space",
    destinationAddress: "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080",
    destinationSource: "explicit",
    invoiceAmountSats: 6_100,
    expectedOnchainAmountSats: 6_000,
    totalCashuSats: 6_200,
    feeRateSatPerVb: 2,
    meltQuoteId: "quote-swap1",
    outlaySats: 6_200,
    createdAt: 1,
    updatedAt: 1,
    ...(boltz ? { boltzUrl: BOLTZ } : {}),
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
    timeoutBlockHeight: TIMEOUT_BLOCK,
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** `listed`: in Esplora's address list; `named`: Boltz names its txid and Esplora has it. Mined or in the mempool. */
const chain = { listed: false, named: false, confirmed: false };
const fetcher = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url === `${ESPLORA}/block-height/0`) return new Response("0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206");
  if (url === `${ESPLORA}/blocks/tip/height`) return new Response("500");
  if (url === `${ESPLORA}/address/${tree.lockupAddress}/utxo`) {
    return json(chain.listed ? [{ txid: LOCKUP_TXID, vout: 0, value: 6_000, status: { confirmed: chain.confirmed } }] : []);
  }
  if (url === `${BOLTZ}/v2/swap/reverse/swap1/transaction`) return chain.named ? json({ id: LOCKUP_TXID }) : new Response("", { status: 404 });
  if (url === `${BOLTZ}/v2/swap/swap1`) return json({ status: chain.named ? "transaction.mempool" : "swap.created" });
  if (url === `${ESPLORA}/tx/${LOCKUP_TXID}/hex`) return chain.named ? new Response(LOCKUP_HEX) : new Response("", { status: 404 });
  if (url === `${ESPLORA}/tx/${LOCKUP_TXID}/outspend/0`) return json({ spent: false });
  if (url === `${ESPLORA}/tx/${LOCKUP_TXID}/status`) return json(chain.confirmed ? { confirmed: true, block_height: 499 } : { confirmed: false });
  return new Response("not found", { status: 404 });
});

const host = {
  // Boltz holds the Lightning payment until the claim shows the preimage: the melt stays in flight.
  executePreparedBoltzMelt: vi.fn(() => new Promise(() => {})),
  reconcileBoltzMelt: vi.fn(async () => ({ outcome: "pending" as const })),
  notifyChanged: vi.fn(),
} as unknown as CashuWalletOnchainHost;

type Internals = {
  openSwapSecrets(swap: StoredOnchainSwap): Promise<unknown>;
  buildAndBroadcastBoltzClaim(params: { swap: StoredOnchainSwap; utxo: { txid: string; vout: number } }): Promise<StoredOnchainSwap>;
  driveBoltzSwap(params: {
    initialSwap: StoredOnchainSwap;
    verifiedTree: typeof tree;
    preimageHex: string;
    claimSecretKeyHex: string;
    preview: unknown;
  }): Promise<StoredOnchainSwap>;
};

let manager: CashuOnchainManager | undefined;
let claim: ReturnType<typeof vi.fn>;

async function newManager(boltz: boolean): Promise<Internals> {
  await transact([STORES.settings], (stores) => stores[STORES.settings].put(boltzSwap(boltz), `${SWAP_PREFIX}boltz-swap1`));
  manager = new CashuOnchainManager(host, { fetch: fetcher as unknown as typeof fetch });
  const internals = manager as unknown as Internals;
  internals.openSwapSecrets = async () => ({
    kind: "boltz",
    preimageHex: bytesToHex(preimage),
    claimSecretKeyHex: bytesToHex(claimSecretKey),
  });
  claim = vi.fn(async ({ swap }: { swap: StoredOnchainSwap }) => swap);
  internals.buildAndBroadcastBoltzClaim = claim as unknown as Internals["buildAndBroadcastBoltzClaim"];
  return internals;
}

/** Lets storage reads (fake-indexeddb, on real setImmediate) finish without moving the clock. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function elapse(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    await vi.advanceTimersByTimeAsync(Math.min(500, left));
    await flush();
  }
}

beforeEach(async () => {
  Object.assign(chain, { listed: false, named: false, confirmed: false });
  fetcher.mockClear();
  vi.mocked(host.reconcileBoltzMelt).mockClear();
  await transact([STORES.settings], (stores) => stores[STORES.settings].clear());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_700_000_000_000 });
});

afterEach(async () => {
  await manager?.stop();
  manager = undefined;
  vi.useRealTimers();
});

describe("a new Boltz withdrawal's watch, once its lockup is out but not yet mined", () => {
  it.each([
    ["Esplora lists the lockup in the mempool", false],
    ["Boltz names the lockup, Esplora has it unconfirmed", true],
  ])("%s: the watch ends at once, the withdrawal pending, and recovery claims once it is mined", async (_, named) => {
    const m = await newManager(named);
    if (named) chain.named = true;
    else chain.listed = true;

    let ended: StoredOnchainSwap | undefined;
    void m
      .driveBoltzSwap({
        initialSwap: boltzSwap(named),
        verifiedTree: tree,
        preimageHex: bytesToHex(preimage),
        claimSecretKeyHex: bytesToHex(claimSecretKey),
        preview: {},
      })
      .then((swap) => {
        ended = swap;
      });
    await flush();
    await elapse(3_000);
    expect(ended, "the watch hands the withdrawal to recovery").toBeDefined();
    expect(ended).toMatchObject({ id: "boltz-swap1", state: "melting" });

    // The watch's 2 minutes: one look by the watch, then recovery's own asks (30 s, then once a minute). Before, the
    // watch asked every 1.5 s for the whole 2 minutes: 325 reads (568 with Boltz naming the lockup).
    await elapse(120_000);
    const reads = fetcher.mock.calls.length;
    expect(reads).toBeLessThanOrEqual(named ? 30 : 10);
    expect(claim).not.toHaveBeenCalled();

    chain.confirmed = true;
    await elapse(60_000);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim.mock.calls[0]![0]).toMatchObject({ utxo: { txid: LOCKUP_TXID, vout: 0 } });
  });

  it("still claims within the watch a lockup already mined", async () => {
    const m = await newManager(false);
    chain.listed = true;
    chain.confirmed = true;
    const ended = m.driveBoltzSwap({
      initialSwap: boltzSwap(false),
      verifiedTree: tree,
      preimageHex: bytesToHex(preimage),
      claimSecretKeyHex: bytesToHex(claimSecretKey),
      preview: {},
    });
    await flush();
    await elapse(1_000);
    await ended;
    expect(claim).toHaveBeenCalledTimes(1);
  });
});
