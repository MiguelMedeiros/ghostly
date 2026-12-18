// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { buildBoltzReverseSwapTree, encodeTx, txHash, type Tx } from "@ghostly/core";
import { CashuOnchainManager, type CashuWalletOnchainHost, type StoredOnchainSwap } from "../src/engine/cashuOnchain";
import { STORES, transact } from "../src/shared/idb";

// A Boltz withdrawal's claim shows the preimage, which settles the Lightning payment Boltz holds. It is signed and sent
// only once the lockup it spends has a confirmation: a lockup Esplora lists in the mempool only, or names by txid with
// `confirmed: false`, leaves the withdrawal waiting, and its recovery keeps asking at least once a minute until it is
// mined (not on the backoff that reaches 10 minutes for a withdrawal with no news).

const ESPLORA = "https://esplora.example/api";
const BOLTZ = "https://boltz.example/api";
const SWAP_PREFIX = "cashuOnchainSwap-";
const HOUR = 60 * 60_000;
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

/** Boltz's lockup: one output of 6,000 sats to the swap's script. */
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

/**
 * The chain as Esplora (and Boltz) tell it. `listed`: the lockup is in Esplora's address list; `named`: Boltz names its
 * txid and Esplora has it unspent. Either way it is `confirmed` or in the mempool only.
 */
const chain = { listed: false, named: false, confirmed: false, tip: 500 };
const fetcher = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  // Block 0 of regtest: every Esplora here is on the withdrawal's chain.
  if (url === `${ESPLORA}/block-height/0`) return new Response("0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206");
  if (url === `${ESPLORA}/blocks/tip/height`) return new Response(String(chain.tip));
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
const addressAsks = () => fetcher.mock.calls.filter(([url]) => String(url).includes("/address/")).length;

const host = {
  reconcileBoltzMelt: vi.fn(async () => ({ outcome: "pending" as const })),
  notifyChanged: vi.fn(),
} as unknown as CashuWalletOnchainHost;

type Internals = {
  openSwapSecrets(swap: StoredOnchainSwap): Promise<unknown>;
  buildAndBroadcastBoltzClaim(params: { swap: StoredOnchainSwap; utxo: { txid: string; vout: number } }): Promise<StoredOnchainSwap>;
  readStoredSwap(id: string): Promise<StoredOnchainSwap | undefined>;
};

let manager: CashuOnchainManager | undefined;
let claim: ReturnType<typeof vi.fn>;

async function newManager(boltz: boolean): Promise<CashuOnchainManager> {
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
  return manager;
}

beforeEach(async () => {
  Object.assign(chain, { listed: false, named: false, confirmed: false, tip: 500 });
  fetcher.mockClear();
  await transact([STORES.settings], (stores) => stores[STORES.settings].clear());
});

afterEach(async () => {
  await manager?.stop();
  manager = undefined;
  vi.useRealTimers();
});

describe("a Boltz withdrawal's claim and its lockup's confirmation", () => {
  it("does not sign or send the claim on a lockup Esplora lists in the mempool only, and does once it is mined", async () => {
    const m = await newManager(false);
    chain.listed = true;

    await m.recoverPendingOnchainSwaps();
    expect(claim).not.toHaveBeenCalled();

    chain.confirmed = true;
    await m.recoverPendingOnchainSwaps();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim.mock.calls[0]![0]).toMatchObject({ utxo: { txid: LOCKUP_TXID, vout: 0 } });
  });

  it("does not sign or send the claim on a lockup Boltz names that Esplora has unconfirmed, and does once it is mined", async () => {
    const m = await newManager(true);
    chain.named = true;

    await m.recoverPendingOnchainSwaps();
    expect(claim).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.some(([url]) => String(url) === `${ESPLORA}/tx/${LOCKUP_TXID}/status`)).toBe(true);

    chain.confirmed = true;
    await m.recoverPendingOnchainSwaps();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim.mock.calls[0]![0]).toMatchObject({ utxo: { txid: LOCKUP_TXID, vout: 0 } });
  });
});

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

describe("the recovery pace of a Boltz withdrawal waiting for its lockup's confirmation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_700_000_000_000 });
  });

  it("asks at least once a minute while the lockup is in the mempool, then claims at the next ask once it is mined", async () => {
    chain.listed = true;
    (await newManager(false)).start();
    await flush();
    await elapse(HOUR);
    // 0 s, 30 s, then every 60 s: about 60 asks in an hour, where the backoff would have made it 10.
    expect(addressAsks()).toBeGreaterThanOrEqual(59);
    expect(addressAsks()).toBeLessThanOrEqual(62);
    expect(claim).not.toHaveBeenCalled();

    chain.confirmed = true;
    await elapse(60_000);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("still backs off for a withdrawal whose lockup is not seen at all", async () => {
    (await newManager(false)).start();
    await flush();
    await elapse(HOUR);
    // 0 s, then 30 s, 60 s, 2, 4, 8 minutes apart, then every 10 minutes.
    expect(addressAsks()).toBe(10);
  });
});

// While the lockup waits for its confirmation, Boltz holds the Lightning payment: the melt is pending by construction,
// so recovery's once-a-minute ask does not also ask the mint about it (each such ask refreshed the whole wallet).
describe("the melt check of a Boltz withdrawal waiting for its lockup's confirmation", () => {
  const reconciles = () => vi.mocked(host.reconcileBoltzMelt).mock.calls.length;

  beforeEach(() => {
    vi.mocked(host.reconcileBoltzMelt).mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_700_000_000_000 });
  });

  it.each([
    ["Esplora lists the lockup in the mempool", false],
    ["Boltz names the lockup, Esplora has it unconfirmed", true],
  ])("%s: an hour of asks, no melt check, then the claim once it is mined", async (_, named) => {
    if (named) chain.named = true;
    else chain.listed = true;
    (await newManager(named)).start();
    await flush();
    await elapse(HOUR);
    expect(addressAsks()).toBeGreaterThanOrEqual(59);
    expect(reconciles()).toBe(0);

    chain.confirmed = true;
    await elapse(60_000);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("still checks the melt of a withdrawal whose lockup is not seen at all", async () => {
    (await newManager(false)).start();
    await flush();
    await elapse(HOUR);
    expect(reconciles()).toBe(10);
  });
});

// At the lockup's timeout block Boltz takes it back, so a lockup still in the mempool there no longer means the melt is
// pending: recovery asks the mint for its final answer, which releases the melt's proofs, and ends the withdrawal.
describe("a Boltz withdrawal whose lockup is still in the mempool at its timeout block", () => {
  beforeEach(() => {
    vi.mocked(host.reconcileBoltzMelt).mockClear();
  });

  it("asks the mint for the melt's final answer and ends the withdrawal as failed", async () => {
    chain.listed = true;
    chain.tip = TIMEOUT_BLOCK;
    vi.mocked(host.reconcileBoltzMelt).mockResolvedValueOnce({ outcome: "unpaid" } as never);
    const m = await newManager(false);

    await m.recoverPendingOnchainSwaps();

    expect(host.reconcileBoltzMelt).toHaveBeenCalledWith(expect.objectContaining({ meltQuoteId: "quote-swap1", forceAnswered: true }));
    expect(claim).not.toHaveBeenCalled();
    const stored = await (m as unknown as Internals).readStoredSwap("boltz-swap1");
    expect(stored?.state).toBe("failed");
    expect(stored?.lockupTxid).toBeUndefined();
  });
});
