import { bech32 } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { deriveKeysetId } from "@cashu/cashu-ts";
import type { BrowserContext, Route } from "@playwright/test";
import { buildBoltzReverseSwapTree, encodeTx, txHash, verifyBoltzReverseClaimTx, type Tx } from "@ghostly/core";
import { fakeInvoice } from "../../packages/browser/src/engine/paymentAdapters/providers/testing";

/**
 * Local doubles for the Cashu -> Bitcoin Layer 1 withdrawal (WISP 201): the suite's test mint with a Lightning melt
 * that waits for its preimage (a hold invoice, as Boltz pays it), and Boltz v2 plus the Esplora of the network a pasted
 * `tb1…` address lands on (mutinynet: api.boltz.mutinynet.com, mutinynet.com/api). Every answer is made here by
 * `context.route`: no request leaves the machine. Boltz builds a real Taproot swap tree from the claim key the app
 * sends, and Esplora accepts a claim only once `verifyBoltzReverseClaimTx` says it spends that lockup to the address
 * the person typed. The app no longer asks this Boltz by default (Boltz turned its swaps off): the double stays to
 * catch any request that still reaches it, and for a swap service given explicitly.
 */

const TEST_MINT_ROUTE = /^https:\/\/testnut\.cashu\.space(\/|$)/;
export const BOLTZ_HOST = "api.boltz.mutinynet.com";
export const ESPLORA_HOST = "mutinynet.com";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};
const json = (body: unknown, status = 200) => ({ status, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify(body) });
const text = (body: string, status = 200) => ({ status, headers: { ...CORS, "content-type": "text/plain" }, body });
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** A route whose page went away under it (a reload mid-request) has nobody to answer: that is not the test's failure. */
async function answer(route: Route, response: Parameters<Route["fulfill"]>[0]): Promise<void> {
  await route.fulfill(response).catch(() => {});
}

/** A valid address of nobody's on Testnet (`tb1…`) or Mainnet (`bc1…`). */
export function segwitAddress(network: "testnet" | "mainnet"): string {
  return bech32.encode(network === "mainnet" ? "bc" : "tb", [0, ...bech32.toWords(crypto.getRandomValues(new Uint8Array(20)))]);
}

/** A BOLT11 invoice on signet (`lntbs`, what Boltz on mutinynet hands out), unsigned: the app reads it, nobody pays it. */
function signetInvoice(amountSats: number, paymentHash: Uint8Array, expirySeconds = 3600): string {
  const uint = (value: number, length?: number) => {
    const words: number[] = [];
    for (let v = value; v > 0; v = Math.floor(v / 32)) words.unshift(v % 32);
    while (length !== undefined && words.length < length) words.unshift(0);
    return words.length ? words : [0];
  };
  const words = uint(Math.floor(Date.now() / 1000), 7);
  const field = (tag: number, data: number[]) => words.push(tag, data.length >> 5, data.length & 31, ...data);
  field(1, bech32.toWords(paymentHash));
  field(6, uint(expirySeconds));
  return bech32.encode(`lntbs${amountSats * 10}n`, [...words, ...new Array<number>(104).fill(0)], false);
}

interface BlindedOutput { amount: number; id: string; B_: string }

/** Where a melt stands at the mint. `held`: Lightning took it and waits for the preimage (Boltz's hold invoice). */
type MeltState = "UNPAID" | "PENDING" | "PAID";

interface Melt {
  quote: string;
  request: string;
  amount: number;
  feeReserve: number;
  state: MeltState;
  paymentHash: string;
  outputs: BlindedOutput[];
  inputSum: number;
  preimage?: string;
}

export interface MintDouble {
  /** Lightning melts asked for, by quote id. */
  readonly melts: Map<string, Melt>;
  /** How many `POST /v1/melt/bolt11` arrived. */
  meltCalls: number;
  /** Boltz gave up on the swap: every melt still held is cancelled (the hold invoice expired unpaid). */
  cancelHeldMelts(): void;
  /** The preimage became public (the claim spends the lockup with it): the held melt with this hash is paid. */
  settleByPreimage(paymentHash: string, preimage: string): void;
}

/**
 * The Testnet mint (testnut.cashu.space) as the suite's own: test coins over Lightning, swaps, and a bolt11 melt that
 * answers PENDING and stays so until `settleByPreimage` (or `cancelHeldMelts`). No NUT-05 `onchain` method: with no
 * swap service given, the app refuses a Layer 1 withdrawal from it.
 */
export async function serveHoldInvoiceMint(context: BrowserContext): Promise<MintDouble> {
  const keys: Record<string, string> = {};
  const secretByAmount = new Map<number, bigint>();
  for (let i = 0; i <= 20; i++) {
    const amount = 2 ** i;
    secretByAmount.set(amount, BigInt(i + 1));
    keys[String(amount)] = secp256k1.Point.BASE.multiply(BigInt(i + 1)).toHex(true);
  }
  const keysetId = deriveKeysetId(keys);
  const sign = (outputs: readonly BlindedOutput[], amounts?: readonly number[]) =>
    outputs.slice(0, amounts?.length ?? outputs.length).map((out, i) => {
      const amount = amounts ? amounts[i]! : Number(out.amount);
      const sk = secretByAmount.get(amount);
      if (!sk) throw new Error(`no key for ${amount}`);
      return { id: out.id || keysetId, amount, C_: secp256k1.Point.fromHex(out.B_).multiply(sk).toHex(true) };
    });
  const denominations = (sats: number) => {
    const out: number[] = [];
    for (let bit = 20; bit >= 0; bit--) if (sats >= 2 ** bit) { out.push(2 ** bit); sats -= 2 ** bit; }
    return out;
  };
  const melts = new Map<string, Melt>();
  const mintQuotes = new Map<string, { quote: string; request: string; amount: number }>();
  let seq = 1;
  const meltBody = (melt: Melt) => ({
    quote: melt.quote,
    request: melt.request,
    amount: melt.amount,
    fee_reserve: melt.feeReserve,
    unit: "sat",
    state: melt.state,
    paid: melt.state === "PAID",
    expiry: Math.floor(Date.now() / 1000) + 3600,
    ...(melt.state === "PAID"
      ? { payment_preimage: melt.preimage ?? null, change: sign(melt.outputs, denominations(melt.inputSum - melt.amount)) }
      : {}),
  });
  const double: MintDouble = {
    melts,
    meltCalls: 0,
    cancelHeldMelts() {
      for (const melt of melts.values()) if (melt.state === "PENDING") melt.state = "UNPAID";
    },
    settleByPreimage(paymentHash, preimage) {
      for (const melt of melts.values()) {
        if (melt.paymentHash === paymentHash && melt.state === "PENDING") { melt.state = "PAID"; melt.preimage = preimage; }
      }
    },
  };

  await context.route(TEST_MINT_ROUTE, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return answer(route, { status: 204, headers: CORS });
    const { pathname } = new URL(req.url());
    const body = (req.postData() ? JSON.parse(req.postData()!) : {}) as Record<string, unknown>;
    const get = req.method() === "GET";
    if (get && pathname === "/v1/info") {
      return answer(route, json({
        name: "Local Testnet Mint",
        version: "cdk/0.18.0",
        nuts: {
          4: { methods: [{ method: "bolt11", unit: "sat", min_amount: 1, max_amount: 500_000 }], disabled: false },
          5: { methods: [{ method: "bolt11", unit: "sat", min_amount: 1, max_amount: 500_000 }], disabled: false },
          7: { supported: true }, 8: { supported: true }, 9: { supported: true },
        },
      }));
    }
    if (get && pathname === "/v1/keysets") return answer(route, json({ keysets: [{ id: keysetId, unit: "sat", active: true, input_fee_ppk: 0 }] }));
    if (get && (pathname === "/v1/keys" || pathname === `/v1/keys/${keysetId}`)) return answer(route, json({ keysets: [{ id: keysetId, unit: "sat", keys }] }));
    // Test coins: an invoice of the mint's own, paid as soon as it is made.
    if (req.method() === "POST" && pathname === "/v1/mint/quote/bolt11") {
      const amount = Number(body.amount);
      const quote = { quote: `mq-${seq++}`, request: fakeInvoice(amount, crypto.getRandomValues(new Uint8Array(32)), "Test coins"), amount };
      mintQuotes.set(quote.quote, quote);
      return answer(route, json({ ...quote, unit: "sat", state: "PAID", paid: true, expiry: Math.floor(Date.now() / 1000) + 3600 }));
    }
    if (get && pathname.startsWith("/v1/mint/quote/bolt11/")) {
      const quote = mintQuotes.get(decodeURIComponent(pathname.split("/").pop()!));
      return answer(route, quote ? json({ ...quote, unit: "sat", state: "PAID", paid: true, expiry: Math.floor(Date.now() / 1000) + 3600 }) : json({ detail: "Unknown quote", code: 20004 }, 400));
    }
    if (req.method() === "POST" && (pathname === "/v1/mint/bolt11" || pathname === "/v1/swap")) {
      return answer(route, json({ signatures: sign((body.outputs as BlindedOutput[] | undefined) ?? []) }));
    }
    if (req.method() === "POST" && pathname === "/v1/checkstate") {
      return answer(route, json({ states: ((body.Ys as string[] | undefined) ?? []).map((Y) => ({ Y, state: "UNSPENT", witness: null })) }));
    }
    if (req.method() === "POST" && pathname === "/v1/melt/quote/bolt11") {
      const request = String(body.request);
      const decoded = bech32.decode(request as `${string}1${string}`, 2048);
      const amount = Number(/^lntbs(\d+)n$/.exec(decoded.prefix)?.[1] ?? 0) / 10;
      // The payment hash: the first tagged field after the 7-word timestamp (tag 1, length 52 words).
      const hashWords = decoded.words.slice(10, 62);
      const melt: Melt = { quote: `melt-${seq++}`, request, amount, feeReserve: 100, state: "UNPAID", paymentHash: hex(bech32.fromWords(hashWords)), outputs: [], inputSum: 0 };
      melts.set(melt.quote, melt);
      return answer(route, json(meltBody(melt)));
    }
    if (req.method() === "POST" && pathname === "/v1/melt/bolt11") {
      double.meltCalls++;
      const melt = melts.get(String(body.quote));
      if (!melt) return answer(route, json({ detail: "Unknown quote", code: 20007 }, 400));
      melt.outputs = (body.outputs as BlindedOutput[] | undefined) ?? [];
      melt.inputSum = ((body.inputs as { amount: number }[] | undefined) ?? []).reduce((sum, p) => sum + Number(p.amount), 0);
      melt.state = "PENDING";
      return answer(route, json(meltBody(melt)));
    }
    if (get && pathname.startsWith("/v1/melt/quote/bolt11/")) {
      const melt = melts.get(decodeURIComponent(pathname.split("/").pop()!));
      return answer(route, melt ? json(meltBody(melt)) : json({ detail: "Unknown quote", code: 20007 }, 400));
    }
    return answer(route, json({ detail: `not in the double: ${req.method()} ${pathname}` }, 404));
  });
  return double;
}

type Tree = Extract<ReturnType<typeof buildBoltzReverseSwapTree>, { ok: true }>["tree"];

interface Swap {
  id: string;
  tree: Tree;
  invoiceAmount: number;
  onchainAmount: number;
  timeoutBlockHeight: number;
  preimageHash: string;
  lockup: { hex: string; txid: string };
}

export interface BoltzDouble {
  readonly swaps: Swap[];
  /** Claims Esplora took: each one checked against its swap's tree, lockup and the address it must pay. */
  readonly claims: { swapId: string; txid: string; payoutSats: number; destination: string }[];
  /** Broadcasts Esplora refused, with why. */
  readonly refused: string[];
  /** Requests to these hosts the double does not know: a test fails on any. */
  readonly unknown: string[];
  /** Boltz has sent the lockup transaction and Esplora shows its first confirmation. */
  lockupVisible: boolean;
  /** Boltz gave up on every swap (`swap.expired`); its hold invoices are cancelled with it. */
  expired: boolean;
  /** A claim Esplora takes is mined at once. */
  mineClaims: boolean;
}

const BOLTZ_REFUND_KEY = secp256k1.getPublicKey(hexToBytes("22".repeat(32)), true);
const SIGNET_GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
const TIP = 2_000_000;
const PAIR = { hash: "pair-mutinynet", limits: { minimal: 1_000, maximal: 1_000_000 }, fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } } };

/**
 * Boltz v2 (reverse swaps) and Esplora on mutinynet, the network a `tb1…` address pasted on a Testnet Cashu card goes
 * to. `destination`: the address every claim must pay. `mint`: told the preimage once a claim reveals it, as Lightning
 * would be.
 */
export async function serveBoltzMutinynet(context: BrowserContext, destination: string, mint: MintDouble): Promise<BoltzDouble> {
  const swaps: Swap[] = [];
  const claimHex = new Map<string, string>();
  const double: BoltzDouble = { swaps, claims: [], refused: [], unknown: [], lockupVisible: false, expired: false, mineClaims: true };
  const swapStatus = (swap: Swap) =>
    double.claims.some((c) => c.swapId === swap.id) ? "transaction.claimed"
      : double.expired ? "swap.expired"
        : double.lockupVisible ? "transaction.confirmed"
          : "swap.created";

  await context.route(`https://${BOLTZ_HOST}/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return answer(route, { status: 204, headers: CORS });
    const { pathname } = new URL(req.url());
    let m: RegExpExecArray | null;
    if (req.method() === "GET" && pathname === "/v2/swap/reverse") return answer(route, json({ BTC: { BTC: PAIR } }));
    if (req.method() === "GET" && pathname === "/v2/chain/BTC/fee") return answer(route, json({ BTC: 2 }));
    if (req.method() === "POST" && pathname === "/v2/swap/reverse") {
      const body = JSON.parse(req.postData() ?? "{}") as { invoiceAmount: number; preimageHash: string; claimPublicKey: string };
      const timeoutBlockHeight = TIP + 144;
      const built = buildBoltzReverseSwapTree({ preimageHash: body.preimageHash, claimPublicKey: body.claimPublicKey, refundPublicKey: hex(BOLTZ_REFUND_KEY), timeoutBlockHeight, bitcoinNetwork: "mutinynet" });
      if (!built.ok) return answer(route, json({ error: built.reason }, 400));
      const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * PAIR.fees.percentage / 100) - PAIR.fees.minerFees.lockup;
      const tx: Tx = {
        version: 2,
        lockTime: 0,
        inputs: [{ txid: crypto.getRandomValues(new Uint8Array(32)), vout: 0, scriptSig: new Uint8Array(0), sequence: 0xfffffffd, witness: [new Uint8Array(64).fill(1)] }],
        outputs: [{ value: BigInt(onchainAmount), script: built.tree.scriptPubKey }],
      };
      const swap: Swap = {
        id: `swap${swaps.length + 1}`,
        tree: built.tree,
        invoiceAmount: body.invoiceAmount,
        onchainAmount,
        timeoutBlockHeight,
        preimageHash: body.preimageHash,
        lockup: { hex: hex(encodeTx(tx, true)), txid: hex(txHash(tx).slice().reverse()) },
      };
      swaps.push(swap);
      return answer(route, json({
        id: swap.id,
        invoice: signetInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
        onchainAmount,
        timeoutBlockHeight,
        lockupAddress: built.tree.lockupAddress,
        refundPublicKey: hex(BOLTZ_REFUND_KEY),
        swapTree: { claimLeaf: { version: 0xc0, output: built.tree.claimLeaf.scriptHex }, refundLeaf: { version: 0xc0, output: built.tree.refundLeaf.scriptHex } },
      }, 201));
    }
    if (req.method() === "GET" && (m = /^\/v2\/swap\/reverse\/([^/]+)\/transaction$/.exec(pathname))) {
      const swap = swaps.find((s) => s.id === m![1]);
      if (!swap || !double.lockupVisible) return answer(route, json({ error: "no lockup transaction yet" }, 404));
      return answer(route, json({ id: swap.lockup.txid, hex: swap.lockup.hex }));
    }
    if (req.method() === "GET" && (m = /^\/v2\/swap\/([^/]+)$/.exec(pathname))) {
      const swap = swaps.find((s) => s.id === m![1]);
      if (!swap) return answer(route, json({ error: "unknown swap" }, 404));
      if (double.expired) mint.cancelHeldMelts();
      return answer(route, json({ status: swapStatus(swap) }));
    }
    if (req.method() === "POST" && pathname === "/v2/chain/BTC/transaction") return answer(route, json({ id: "accepted" }, 201));
    double.unknown.push(`${req.method()} ${req.url()}`);
    return answer(route, json({ error: "not in the double" }, 404));
  });

  await context.route(`https://${ESPLORA_HOST}/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return answer(route, { status: 204, headers: CORS });
    const path = new URL(req.url()).pathname.replace(/^\/api/, "");
    let m: RegExpExecArray | null;
    const lockupOf = (txid: string) => (double.lockupVisible ? swaps.find((s) => s.lockup.txid === txid) : undefined);
    if (path === "/block-height/0") return answer(route, text(SIGNET_GENESIS));
    if (path === "/block-height/1") return answer(route, text("000002855893a0a9b24eaffc5efc770558a326fee4fc10c9da22fc19cd2954f9"));
    if (path === "/fee-estimates") return answer(route, json({ "1": 3, "3": 2, "6": 2 }));
    if (path === "/blocks/tip/height") return answer(route, text(String(TIP)));
    if ((m = /^\/address\/([^/]+)\/utxo$/.exec(path))) {
      const swap = double.lockupVisible ? swaps.find((s) => s.tree.lockupAddress === decodeURIComponent(m![1]!)) : undefined;
      return answer(route, json(swap && !double.claims.some((c) => c.swapId === swap.id) ? [{ txid: swap.lockup.txid, vout: 0, value: swap.onchainAmount, status: { confirmed: true, block_height: TIP } }] : []));
    }
    if (req.method() === "POST" && path === "/tx") {
      const raw = (req.postData() ?? "").trim();
      for (const swap of swaps) {
        const verified = verifyBoltzReverseClaimTx({
          txHex: raw,
          verifiedTree: swap.tree,
          utxo: { txid: swap.lockup.txid, vout: 0, amountSats: swap.onchainAmount, scriptPubKeyHex: swap.tree.scriptPubKeyHex },
          expectedDestinationAddress: destination,
        });
        if (!verified.ok) { double.refused.push(`${swap.id}: ${verified.reason}`); continue; }
        if (!double.lockupVisible) { double.refused.push(`${swap.id}: lockup not in the mempool`); continue; }
        if (!double.claims.some((c) => c.txid === verified.txid)) {
          double.claims.push({ swapId: swap.id, txid: verified.txid, payoutSats: verified.payoutSats, destination });
          claimHex.set(verified.txid, raw);
          mint.settleByPreimage(swap.preimageHash, verified.preimageHex);
        }
        return answer(route, text(verified.txid));
      }
      return answer(route, text("sendrawtransaction RPC error: {\"code\":-25,\"message\":\"bad-txns-inputs-missingorspent\"}", 400));
    }
    if ((m = /^\/tx\/([0-9a-f]{64})(\/hex|\/status|\/outspend\/(\d+))?$/.exec(path))) {
      const [, txid, what] = m;
      const claim = double.claims.find((c) => c.txid === txid);
      const lockup = lockupOf(txid!);
      if (what === "/hex") {
        if (claim) return answer(route, text(claimHex.get(txid!)!));
        if (lockup) return answer(route, text(lockup.lockup.hex));
        return answer(route, text("Transaction not found", 404));
      }
      if (what === "/status") {
        if (claim) return answer(route, json(double.mineClaims ? { confirmed: true, block_height: TIP + 1 } : { confirmed: false }));
        if (lockup) return answer(route, json({ confirmed: true, block_height: TIP }));
        return answer(route, text("Transaction not found", 404));
      }
      if (what?.startsWith("/outspend")) {
        const spentBy = lockup ? double.claims.find((c) => c.swapId === lockup.id) : undefined;
        return answer(route, json(spentBy ? { spent: true, txid: spentBy.txid, vin: 0, status: { confirmed: double.mineClaims } } : { spent: false }));
      }
    }
    double.unknown.push(`${req.method()} ${req.url()}`);
    return answer(route, text("not in the double", 404));
  });
  return double;
}
