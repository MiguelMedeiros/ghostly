import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  CASHU_ONCHAIN_LIMITS,
  buildBoltzReverseClaimTx,
  buildBoltzReverseSwapRequest,
  buildCashuMeltOnchainRequest,
  buildCashuMeltQuoteOnchainRequest,
  calculateCashuL1WithdrawalQuote,
  decodeTx,
  detectMintOnchainMeltSupport,
  estimateBoltzReverseClaimVsize,
  formatCashuL1WithdrawalSummary,
  generateBoltzReverseSwapSecrets,
  isHoldUrl,
  parseBoltzReversePairInfo,
  parseCashuMeltQuoteOnchainResponse,
  txHash,
  validateCashuOnchainDestination,
  verifyBoltzReverseClaimTx,
  verifyBoltzReverseSwapResponse,
  verifyBoltzReverseSwapTree,
  walletModeForBitcoinNetwork,
  zeroizeSwapSecret,
  type BitcoinNetwork,
  type BoltzLockupUtxo,
  type BoltzReversePairInfo,
  type BoltzSwapTreeWire,
  type CashuL1WithdrawalQuote,
  type CashuOnchainSwapErrorCode,
  type ParsedCashuMeltQuoteOnchain,
  type ValidatedOnchainDestination,
  type VerifiedBoltzReverseSwapTree,
  type WalletNetwork,
} from "@ghostly/core";
import type { MeltPreview, MeltQuoteBolt11Response, SerializedBlindedSignature, Wallet } from "@cashu/cashu-ts";
import { STORES, committed, store, wrap } from "../shared/idb";
import { mintNetwork } from "../shared/mints";
import { normalizeMintUrl } from "./wallet";
import { assertConfirmedReal } from "./paymentAdapters/walletInstances";
import { openSecret, sealSecret, type SealedSecret } from "./dataKey";
import { AskBackoff } from "./askBackoff";
import type { StoredProof, WalletTx } from "../shared/types";
import {
  CashuOnchainSwapError,
  deleteOnchainSwapsAtMints,
  hasActiveOnchainSwapsAtMints,
  isTerminalOnchainSwapState,
  listStoredOnchainSwaps,
  readStoredOnchainSwaps,
  swapStorageKey,
  toSwapView,
} from "./cashuOnchainRows";

// Kept importable from here: the rows module holds them so a wallet reads its stored withdrawals without this engine.
export { CashuOnchainSwapError, isTerminalOnchainSwapState, swapStorageKey };
/** For the wallet's NUT-05 melt, built only once this engine is loaded (the codec is core's, which loads with it). */
export { buildCashuMeltOnchainRequest };

export type CashuOnchainRoute = "nut05_onchain" | "boltz_reverse_swap";

export type CashuOnchainSwapState =
  | "melting"
  | "lockup_seen"
  | "claiming"
  | "claim_pending"
  | "claimed"
  | "refunded"
  | "failed";

export type CashuOnchainDestinationSource = "explicit" | "bdk";

export type CashuOnchainErrorCode =
  | CashuOnchainSwapErrorCode
  | "unconfirmed_real_money"
  | "no_mint"
  | "no_bitcoin_wallet"
  | "insufficient_funds"
  | "network_unreachable"
  | "swap_failed";

export interface CashuOnchainQuoteRequest {
  amountSats: number;
  /** Explicit Bitcoin address (`bc1...` / `tb1...` / `bcrt1...`), `"bdk"`, or omitted (defaults to `"bdk"`). */
  destination?: string;
  /** Optional Cashu mint URL; defaults to the first configured mint on `network` that holds enough sats. */
  mint?: string;
  network?: WalletNetwork;
  bitcoinNetwork?: BitcoinNetwork;
  feeRateSatPerVb?: number;
  /** `"receive"` (default): `amountSats` is the target L1 payout; `"send"`: `amountSats` is the total Cashu budget. */
  amountMode?: "receive" | "send";
  /** Optional explicit route override; defaults to `"nut05_onchain"` when supported by the mint, else `"boltz_reverse_swap"`. */
  route?: CashuOnchainRoute;
  boltzUrl?: string;
  esploraUrls?: readonly string[];
}

export interface CashuOnchainWithdrawRequest extends CashuOnchainQuoteRequest {
  /** Required (`true`) when `network === "mainnet"`. */
  confirmedReal?: boolean;
  note?: string;
  /** Wait for claim broadcast / direct melt settlement before resolving (`true` by default). */
  waitForClaim?: boolean;
  /** The reviewed quote's `totalCashuSats`: refused (`fee_above_cap`) when the quote at confirm would spend more. */
  maxTotalCashuSats?: number;
  /** The reviewed quote's `netReceiveOnchainSats`: refused (`fee_above_cap`) when the quote at confirm would pay out less. */
  minPayoutSats?: number;
  /** The reviewed quote's `boltzPairHash`: refused (`fee_above_cap`) when Boltz's pair (its fees) changed since. */
  boltzPairHash?: string;
}

export interface CashuOnchainQuoteView {
  route: CashuOnchainRoute;
  network: WalletNetwork;
  bitcoinNetwork: BitcoinNetwork;
  mint: string;
  destinationAddress: string;
  destinationSource: CashuOnchainDestinationSource;
  feeRateSatPerVb: number;
  quote: CashuL1WithdrawalQuote;
  summary: string;
  nut05QuoteId?: string;
  nut05FeeIndex?: number;
  boltzUrl?: string;
  boltzPairHash?: string;
  requiresConfirmation: boolean;
}

export interface PendingOnchainSwapView {
  id: string;
  route: CashuOnchainRoute;
  state: CashuOnchainSwapState;
  network: WalletNetwork;
  bitcoinNetwork: BitcoinNetwork;
  mint: string;
  destinationAddress: string;
  destinationSource: CashuOnchainDestinationSource;
  invoiceAmountSats: number;
  expectedOnchainAmountSats: number;
  payoutSats?: number;
  totalCashuSats: number;
  totalFeeSats?: number;
  feeRateSatPerVb: number;
  meltQuoteId: string;
  lockupAddress?: string;
  timeoutBlockHeight?: number;
  lockupTxid?: string;
  lockupVout?: number;
  txid?: string;
  note?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
}

export type CashuOnchainSwapView = PendingOnchainSwapView;

interface SealedBoltzSecrets {
  kind: "boltz";
  preimageHex: string;
  claimSecretKeyHex: string;
}

interface SealedNut05Secrets {
  kind: "nut05";
  secrets: string[];
  outputs: unknown[];
}

type SwapSecretPayload = SealedBoltzSecrets | SealedNut05Secrets;

export interface StoredOnchainSwap extends PendingOnchainSwapView {
  outlaySats: number;
  boltzSwapId?: string;
  boltzUrl?: string;
  esploraUrls?: string[];
  invoice?: string;
  preimageHashHex?: string;
  claimPublicKeyHex?: string;
  refundPublicKeyHex?: string;
  swapTree?: BoltzSwapTreeWire;
  lockupAmountSats?: number;
  lockupScriptPubKeyHex?: string;
  claimTxHex?: string;
  claimTxids?: string[];
  claimFeeSats?: number;
  claimFeeRateSatPerVb?: number;
  nut05FeeIndex?: number;
  nut05FeeReserveSats?: number;
  cashuSettledSpentSats?: number;
  sealedSecrets?: SealedSecret;
}

export interface CashuWalletOnchainHost {
  getMints(network?: WalletNetwork): string[];
  getKnownMints(): string[];
  loadMintWallet(mint: string): Promise<Wallet>;
  freeProofsAt(mint: string): Promise<StoredProof[]>;
  estimateOutlay(mint: string, wallet: Wallet, proofs: StoredProof[], neededSats: number): Promise<number | undefined>;
  prepareAndPersistNut05Melt(params: {
    mint: string;
    storageKey: string;
    parsedQuote: ParsedCashuMeltQuoteOnchain;
    feeIndex: number;
    maxOutlaySats?: number;
    buildSwap: (details: {
      outlaySats: number;
      inputSumSats: number;
      keysetInputFeeSats: number;
      secrets: string[];
      serializedOutputs: unknown[];
    }) => Promise<{ swap: StoredOnchainSwap; storageKey: string }>;
  }): Promise<{
    swap: StoredOnchainSwap;
    requestBody: ReturnType<typeof buildCashuMeltOnchainRequest> extends { ok: true; body: infer B } | { ok: false } ? B : never;
  }>;
  settleNut05MeltPaid(params: {
    mint: string;
    swap: StoredOnchainSwap;
    storageKey: string;
    secrets: string[];
    serializedOutputs: unknown[];
    changeSignatures: SerializedBlindedSignature[];
    txid?: string;
  }): Promise<StoredOnchainSwap>;
  settleNut05MeltUnpaid(params: {
    mint: string;
    swap: StoredOnchainSwap;
    storageKey: string;
    secrets: string[];
    error: string;
    forceUnpaid?: boolean;
  }): Promise<StoredOnchainSwap | null>;
  prepareAndPersistBoltzMelt(params: {
    mint: string;
    storageKey: string;
    meltQuote: MeltQuoteBolt11Response;
    maxOutlaySats?: number;
    note?: string;
    buildSwap: (details: { outlaySats: number; secrets: string[] }) => Promise<{ swap: StoredOnchainSwap; storageKey: string }>;
  }): Promise<{
    swap: StoredOnchainSwap;
    preview: MeltPreview<MeltQuoteBolt11Response>;
  }>;
  executePreparedBoltzMelt(params: {
    mint: string;
    meltQuoteId: string;
    preview: MeltPreview<MeltQuoteBolt11Response>;
  }): Promise<{ outcome: "paid" | "pending" | "unpaid"; actualSpentSats?: number; error?: unknown }>;
  reconcileBoltzMelt(params: {
    mint: string;
    meltQuoteId: string;
    forceAnswered?: boolean;
  }): Promise<{ outcome: "paid" | "pending" | "unpaid" | "gone"; actualSpentSats?: number }>;
  recordBoltzClaimed(params: {
    swap: StoredOnchainSwap;
    storageKey: string;
    tx: WalletTx;
  }): Promise<StoredOnchainSwap>;
  notifyChanged(): void;
}

export interface BdkDestinationResolution {
  address: string;
  bitcoinNetwork?: BitcoinNetwork;
  esploraUrls?: readonly string[];
}

export interface CashuOnchainOptions {
  fetch?: typeof fetch;
  resolveBdkDestination?: (network: WalletNetwork) => Promise<BdkDestinationResolution>;
  configuredChainContext?: (network: WalletNetwork) => { bitcoinNetwork?: BitcoinNetwork; esploraUrls?: readonly string[] } | undefined;
  pollIntervalMs?: number;
  watchTimeoutMs?: number;
  recoveryIntervalMs?: number;
  httpTimeoutMs?: number;
}

const secretPlace = (id: string) => ({ store: STORES.settings, key: swapStorageKey(id), field: "secrets" }) as const;

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_WATCH_TIMEOUT_MS = 120_000;
const DEFAULT_RECOVERY_INTERVAL_MS = 30_000;
/**
 * The longest wait between two recovery asks about one stored withdrawal that keeps giving no news (its mint forgot
 * the quote, is down or hangs, or keeps a slow on-chain melt PENDING): the wait doubles from the recovery interval.
 */
const RECOVERY_BACKOFF_CAP_MS = 10 * 60_000;
/**
 * The longest wait between two recovery asks about a Boltz withdrawal whose lockup is seen unspent but not yet mined:
 * its claim is built at the first confirmation, which a 10-minute backoff would put off by up to 10 minutes, closer to
 * the swap's timeout.
 */
const LOCKUP_CONFIRMATION_PACE_CAP_MS = 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
const MAX_HTTP_RESPONSE_CHARS = 256 * 1024;
const MELT_ONCHAIN_HTTP_TIMEOUT_MS = 120_000;

/**
 * The Boltz a new withdrawal asks when none is given. No public network has one: Boltz turned its swaps off on
 * 2026-08-03 (its API answers only refunds), so a mint without NUT-05 `onchain` is refused instead of a swap that can
 * only fail. Regtest keeps the local one the tests run. An explicit `boltzUrl` (a self-hosted Boltz) still works, and
 * a withdrawal already started keeps the `boltzUrl` it stored for its claim or refund.
 */
const DEFAULT_BOLTZ_URLS: Partial<Record<BitcoinNetwork, string>> = {
  regtest: "http://127.0.0.1:9001",
};

const DEFAULT_ESPLORA_URLS: Record<BitcoinNetwork, readonly string[]> = {
  bitcoin: ["https://blockstream.info/api", "https://mempool.space/api"],
  mutinynet: ["https://mutinynet.com/api"],
  signet: ["https://blockstream.info/signet/api", "https://mempool.space/signet/api"],
  testnet: ["https://blockstream.info/testnet/api", "https://mempool.space/testnet/api"],
  regtest: ["http://127.0.0.1:47002"],
};

const URGENT_RBF_HEADROOM_BLOCKS = 18;

/**
 * About how long each chain takes to mine a block. Mutinynet's signet mines one every 30 s; the others aim for 10
 * minutes. Regtest mines on demand: it is paced like Mutinynet, so a local test chain is asked often.
 */
const BLOCK_INTERVAL_MS: Record<BitcoinNetwork, number> = {
  bitcoin: 10 * 60_000,
  testnet: 10 * 60_000,
  signet: 10 * 60_000,
  mutinynet: 30_000,
  regtest: 30_000,
};

/**
 * The longest wait between two recovery asks about a Boltz withdrawal whose claim waits in the mempool, `blocksLeft`
 * blocks before its timeout block (`undefined`: the tip could not be read). Its fee bump runs only on an ask within
 * `URGENT_RBF_HEADROOM_BLOCKS` of that block, so the wait is counted in the chain's blocks: at most a third of that
 * window while it is ahead (several asks land inside it), no further than its first block, and one block inside it or
 * past the timeout. On 10-minute blocks that is `RECOVERY_BACKOFF_CAP_MS` throughout; on Mutinynet's 30-second blocks
 * the 10-minute backoff alone skipped most of the window.
 */
function claimInMempoolPaceCapMs(bitcoinNetwork: BitcoinNetwork, blocksLeft: number | undefined): number {
  const blockMs = BLOCK_INTERVAL_MS[bitcoinNetwork] ?? RECOVERY_BACKOFF_CAP_MS;
  const third = Math.max(1, Math.floor(URGENT_RBF_HEADROOM_BLOCKS / 3));
  const blocks =
    blocksLeft === undefined ? third : Math.max(1, Math.min(third, blocksLeft - URGENT_RBF_HEADROOM_BLOCKS));
  return Math.min(RECOVERY_BACKOFF_CAP_MS, blocks * blockMs);
}

const MAINNET_GENESIS = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
const TESTNET3_GENESIS = "000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943";
const TESTNET4_GENESIS = "00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043";
/** Every signet, Mutinynet too, starts from the same block 0 (BIP 325). */
const SIGNET_GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
const REGTEST_GENESIS = "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206";

/**
 * The block 0 an Esplora server must answer (`/block-height/0`) to be read for a withdrawal on each network: the
 * same hashes the BDK provider names chains by. `testnet` is testnet3 or testnet4: the providers file both as it.
 */
const GENESIS_BY_NETWORK: Record<BitcoinNetwork, readonly string[]> = {
  bitcoin: [MAINNET_GENESIS],
  testnet: [TESTNET3_GENESIS, TESTNET4_GENESIS],
  signet: [SIGNET_GENESIS],
  mutinynet: [SIGNET_GENESIS],
  regtest: [REGTEST_GENESIS],
};

/** Block 1 of the signets that share block 0: it tells public signet from Mutinynet (`/block-height/1`). */
const BLOCK_1_BY_NETWORK: Partial<Record<BitcoinNetwork, string>> = {
  signet: "00000086d6b2636cb2a392d45edc4ec544a10024d30141c9adf4bfd9de533b53",
  mutinynet: "000002855893a0a9b24eaffc5efc770558a326fee4fc10c9da22fc19cd2954f9",
};

/** Path segments that name a test network on a shared explorer host (`mempool.space/testnet4/api`, `/api/signet`). */
const TEST_NETWORK_PATH = /(?:^|\/)(?:testnet|testnet3|testnet4|signet|mutinynet|regtest)(?:\/|$)/i;
/** Public Mainnet Esplora hosts: their API outside a test-network path serves Mainnet. */
const MAINNET_ESPLORA_HOSTS = new Set(["blockstream.info", "www.blockstream.info", "mempool.space", "www.mempool.space"]);

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function normalizeServiceUrl(raw: string, label: string, walletMode: WalletNetwork): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new CashuOnchainSwapError("invalid_input", `${label} is not a valid URL`);
  }
  if (parsed.username || parsed.password) {
    throw new CashuOnchainSwapError("invalid_input", `Do not include credentials in ${label}`);
  }
  if (parsed.search || parsed.hash) {
    throw new CashuOnchainSwapError("invalid_input", `${label} must not include query parameters or fragments`);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const testPath = TEST_NETWORK_PATH.test(parsed.pathname);
  if (walletMode === "testnet" && host === "api.boltz.exchange") {
    throw new CashuOnchainSwapError("network_mismatch", "Refusing to contact Mainnet Boltz endpoint in Testnet mode");
  }
  if (walletMode === "testnet" && MAINNET_ESPLORA_HOSTS.has(host) && !testPath) {
    throw new CashuOnchainSwapError("network_mismatch", "Refusing to contact a Mainnet explorer in Testnet mode");
  }
  if (
    walletMode === "mainnet" &&
    (host.includes("mutinynet") || host.includes("testnet") || host.includes("signet") || testPath || isLocalHostname(host))
  ) {
    throw new CashuOnchainSwapError("network_mismatch", "Refusing to contact Testnet/local endpoint in Mainnet mode");
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  const cleaned = parsed.href.replace(/\/+$/, "");
  if (!isHoldUrl(cleaned, walletMode === "testnet")) {
    throw new CashuOnchainSwapError(
      "invalid_input",
      walletMode === "mainnet"
        ? `${label} on Mainnet must be a public https:// endpoint`
        : `${label} must be a public https:// endpoint (or http:// on localhost for Testnet/Regtest)`,
    );
  }
  return cleaned;
}

interface ReviewedQuoteBounds {
  maxTotalCashuSats?: number;
  minPayoutSats?: number;
}

/** Refuses a withdrawal whose quote at confirm spends more, or pays out less, than the one the user reviewed. */
function assertWithinReviewedQuote(reviewed: ReviewedQuoteBounds, totalCashuSats: number, payoutSats: number): void {
  if (reviewed.maxTotalCashuSats !== undefined && totalCashuSats > reviewed.maxTotalCashuSats) {
    throw new CashuOnchainSwapError(
      "fee_above_cap",
      `Total Cashu spend (${totalCashuSats} sats) is more than the reviewed quote (${reviewed.maxTotalCashuSats} sats); review the new quote`,
    );
  }
  if (reviewed.minPayoutSats !== undefined && payoutSats < reviewed.minPayoutSats) {
    throw new CashuOnchainSwapError(
      "fee_above_cap",
      `On-chain payout (${payoutSats} sats) is less than the reviewed quote (${reviewed.minPayoutSats} sats); review the new quote`,
    );
  }
}

/** The tighter of the send budget and the reviewed total, as the outlay ceiling the melt is prepared under. */
function outlayCeiling(amountMode: "receive" | "send", amountSats: number, reviewed: ReviewedQuoteBounds): number | undefined {
  const caps = [amountMode === "send" ? amountSats : undefined, reviewed.maxTotalCashuSats].filter(
    (cap): cap is number => cap !== undefined,
  );
  return caps.length > 0 ? Math.min(...caps) : undefined;
}

function cleanErrorMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.replace(/[\r\n\t]+/g, " ").trim().slice(0, 240) || "Swap failed";
}

function isAlreadyInChainOrMempool(body: string): boolean {
  return /\b(txn-already-known|txn-already-in-mempool|transaction already in block chain|outputs already in utxo set|already in (mempool|block chain))\b/i.test(
    body,
  );
}

/**
 * This swap's preimage is out: a claim was accepted once (`claim_pending`), or the melt settled paid. A claim only
 * signed (`claiming`, its broadcast refused) published nothing.
 */
function claimWentOut(swap: StoredOnchainSwap): boolean {
  return swap.state === "claim_pending" || swap.cashuSettledSpentSats !== undefined;
}

interface HttpResponse {
  status: number;
  body: string;
}

async function boundedFetch(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  parentSignal?: AbortSignal,
): Promise<HttpResponse> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onAbort, { once: true });
  if (parentSignal?.aborted) controller.abort();
  try {
    let response: Response;
    try {
      response = await fetcher(url, { redirect: "error", ...init, signal: controller.signal });
    } catch (error) {
      if (parentSignal?.aborted && !timedOut) throw error;
      if (timedOut) {
        throw new CashuOnchainSwapError(
          "network_unreachable",
          `${new URL(url).host} did not answer within ${Math.round(timeoutMs / 1000)} s`,
          { cause: error },
        );
      }
      throw new CashuOnchainSwapError(
        "network_unreachable",
        `${new URL(url).host} could not be reached: ${cleanErrorMessage(error)}`,
        { cause: error },
      );
    }
    const reader = response.body?.getReader();
    let body = "";
    if (reader) {
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        body += decoder.decode(value, { stream: true });
        if (body.length > MAX_HTTP_RESPONSE_CHARS) {
          await reader.cancel().catch(() => {});
          throw new CashuOnchainSwapError("invalid_input", `Response from ${new URL(url).host} exceeded size limit`);
        }
      }
      body += decoder.decode();
    } else {
      body = await response.text();
      if (body.length > MAX_HTTP_RESPONSE_CHARS) {
        throw new CashuOnchainSwapError("invalid_input", `Response from ${new URL(url).host} exceeded size limit`);
      }
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}

function parseJsonSafe(body: string, label: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new CashuOnchainSwapError("invalid_input", `${label} returned invalid JSON`);
  }
}

function extractMintRefusal(status: number, body: string): { refused: boolean; message: string } {
  if (status >= 500 || status === 408 || status === 429) {
    return { refused: false, message: `Mint answered HTTP ${status}` };
  }
  try {
    const parsed = JSON.parse(body) as { code?: unknown; detail?: unknown; error?: unknown };
    const detail =
      typeof parsed?.detail === "string"
        ? parsed.detail
        : typeof parsed?.error === "string"
          ? parsed.error
          : `Mint answered HTTP ${status}`;
    const refused = status >= 400 && status < 500 && typeof parsed?.code === "number";
    return { refused: refused || status === 400 || status === 422, message: cleanErrorMessage(detail) };
  } catch {
    return { refused: status === 400 || status === 422, message: cleanErrorMessage(body || `Mint answered HTTP ${status}`) };
  }
}

function extractLockupUtxoFromRawTxHex(
  rawTxHex: string,
  expectedScriptPubKeyHex: string,
): BoltzLockupUtxo | undefined {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(rawTxHex) || rawTxHex.length > CASHU_ONCHAIN_LIMITS.maxPayloadChars) {
    return undefined;
  }
  try {
    const bytes = hexToBytes(rawTxHex.toLowerCase());
    const tx = decodeTx(bytes);
    const computedTxid = bytesToHex(txHash(tx).slice().reverse());
    const wanted = expectedScriptPubKeyHex.toLowerCase();
    for (let vout = 0; vout < tx.outputs.length; vout++) {
      const output = tx.outputs[vout]!;
      const scriptHex = bytesToHex(output.script);
      if (scriptHex === wanted && output.value > 0n && output.value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return {
          txid: computedTxid,
          vout,
          amountSats: Number(output.value),
          scriptPubKeyHex: scriptHex,
        };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Whether a run over several mints passes a mint without asking it for an on-chain quote: when the amount is what
 * arrives on-chain, the mint's fees come on top, so a mint holding less than the amount is short whatever it quotes.
 * A send budget can be quoted below itself (a mint's maximum), so that mint is still asked.
 */
function shortBeforeQuote(
  mintCount: number,
  amountMode: "receive" | "send",
  freeBalance: number,
  amountSats: number,
): boolean {
  return mintCount > 1 && amountMode === "receive" && freeBalance < amountSats;
}

/**
 * The error a withdrawal's run over several mints ends with, by what it says rather than by which mint was tried last.
 * A failure at a mint that could have paid (unreachable, a minimum, fees) comes first, then "not enough sats at that
 * mint", then what a mint that could never pay said ("can't pay out on-chain", or anything at a mint holding less than
 * the amount). Two or more mints that pay out on-chain short of sats end with one error naming the most one holds.
 */
class MintRunErrors {
  private kept: unknown;
  private keptRank = -1;
  private readonly short: { host: string; have: number }[] = [];

  /** A mint that pays out on-chain, holding `have` sats: fewer than this withdrawal needs there (`message`). */
  shortAt(mint: string, have: number, message: string): void {
    this.short.push({ host: new URL(mint).host, have });
    this.keep(1, new CashuOnchainSwapError("insufficient_funds", message));
  }

  /** `error` at a mint holding `freeBalance` sats (undefined: not read), for a withdrawal of `amountSats`. */
  failedAt(error: unknown, freeBalance: number | undefined, amountSats: number): void {
    const code = error instanceof CashuOnchainSwapError ? error.code : undefined;
    const couldPay = freeBalance === undefined || freeBalance >= amountSats;
    this.keep(code === "unsupported_onchain_melt" || !couldPay ? 0 : code === "insufficient_funds" ? 1 : 2, error);
  }

  /** The error to throw, or `fallback` when no mint said anything. */
  final(fallback: CashuOnchainSwapError): Error {
    if (this.keptRank === 1 && this.short.length > 1) {
      const have = Math.max(...this.short.map((s) => s.have));
      return new CashuOnchainSwapError(
        "insufficient_funds",
        `No one Cashu mint that pays out on-chain holds enough for this withdrawal: the fullest has ${have} sats (${this.short.map((s) => `${s.host} ${s.have}`).join(", ")})`,
      );
    }
    return this.kept instanceof Error ? this.kept : fallback;
  }

  private keep(rank: number, error: unknown): void {
    if (rank < this.keptRank) return;
    this.kept = error;
    this.keptRank = rank;
  }
}

const BOLTZ_FAILED_STATUSES = new Set([
  "swap.expired",
  "invoice.expired",
  "invoice.failedToPay",
  "transaction.failed",
  "transaction.refunded",
  "transaction.lockupFailed",
]);

export class CashuOnchainManager {
  private stopped = false;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** When `recoveryTimer` fires: a pass due sooner replaces it, one due later leaves it. */
  private recoveryTimerAt = 0;
  private readonly activeSwaps = new Map<string, Promise<StoredOnchainSwap>>();
  /** Boltz withdrawals whose lockup the last check saw unspent but not yet mined: their claim waits for it. */
  private readonly unconfirmedLockups = new Set<string>();
  /**
   * Boltz withdrawals whose claim the last check saw in the mempool, with the blocks left before their timeout block
   * (`undefined`: the tip could not be read): their recovery is paced in their chain's blocks (`claimInMempoolPaceCapMs`).
   */
  private readonly unconfirmedClaims = new Map<string, number | undefined>();
  /**
   * Each stored withdrawal's own recovery pace: asked at the recovery interval, then twice as late after every pass
   * that brought no news about it, up to `RECOVERY_BACKOFF_CAP_MS`. In memory: an app start asks every one at once.
   */
  private recoveryPaces?: AskBackoff<string>;
  /** Each withdrawal's row as the last recovery pass left it (`state|updatedAt`): a row changed since asks at once. */
  private readonly recoveryMarks = new Map<string, string>();
  /**
   * The block 0 hash each Esplora server answered, asked once per run. A server that could not be asked is not kept:
   * it is left out until a later read gets its answer.
   */
  private readonly esploraBlockHashes = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly host: CashuWalletOnchainHost,
    private readonly options: CashuOnchainOptions = {},
  ) {}

  private get fetcher(): typeof fetch {
    return this.options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  }

  private get pollIntervalMs(): number {
    return this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  private get watchTimeoutMs(): number {
    return this.options.watchTimeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS;
  }

  private get recoveryIntervalMs(): number {
    return this.options.recoveryIntervalMs ?? DEFAULT_RECOVERY_INTERVAL_MS;
  }

  private get recoveryPace(): AskBackoff<string> {
    return (this.recoveryPaces ??= new AskBackoff<string>(
      this.recoveryIntervalMs,
      Math.max(this.recoveryIntervalMs, RECOVERY_BACKOFF_CAP_MS),
    ));
  }

  private get httpTimeoutMs(): number {
    return this.options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  }

  get running(): boolean {
    return this.activeSwaps.size > 0;
  }

  start(): void {
    this.stopped = false;
    // A start asks every stored withdrawal at once, whatever pace an earlier run had reached.
    this.recoveryPaces = undefined;
    this.recoveryMarks.clear();
    this.esploraBlockHashes.clear();
    void this.recoverPendingOnchainSwaps().catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    await Promise.allSettled([...this.activeSwaps.values()]);
  }

  /** Runs a recovery pass in `delayMs`, unless one is already set to run by then. */
  private scheduleRecovery(delayMs = this.recoveryIntervalMs): void {
    if (this.stopped) return;
    const wait = Math.max(50, delayMs);
    const at = Date.now() + wait;
    if (this.recoveryTimer) {
      if (this.recoveryTimerAt <= at) return;
      clearTimeout(this.recoveryTimer);
    }
    this.recoveryTimerAt = at;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (!this.stopped) void this.recoverDueOnchainSwaps().catch(() => {});
    }, wait);
  }

  async listPendingOnchainSwaps(params?: {
    network?: WalletNetwork;
    includeTerminal?: boolean;
  }): Promise<PendingOnchainSwapView[]> {
    return listStoredOnchainSwaps(params);
  }

  async hasActiveSwapsAtMints(mints: readonly string[]): Promise<boolean> {
    return hasActiveOnchainSwapsAtMints(mints);
  }

  async deleteSwapsAtMints(mints: readonly string[]): Promise<void> {
    return deleteOnchainSwapsAtMints(mints);
  }

  private async readAllStoredSwaps(): Promise<StoredOnchainSwap[]> {
    return readStoredOnchainSwaps();
  }

  private async readStoredSwap(id: string): Promise<StoredOnchainSwap | undefined> {
    const s = await store(STORES.settings, "readonly");
    return wrap<StoredOnchainSwap | undefined>(s.get(swapStorageKey(id)));
  }

  private async putStoredSwap(swap: StoredOnchainSwap): Promise<StoredOnchainSwap> {
    const sanitized: StoredOnchainSwap = isTerminalOnchainSwapState(swap.state)
      ? (() => {
          const { sealedSecrets: _wiped, ...rest } = swap;
          return rest;
        })()
      : swap;
    await committed((await store(STORES.settings, "readwrite")).put(sanitized, swapStorageKey(sanitized.id)));
    return sanitized;
  }

  private async openSwapSecrets(swap: StoredOnchainSwap): Promise<SwapSecretPayload | undefined> {
    if (!swap.sealedSecrets) return undefined;
    const json = await openSecret(swap.sealedSecrets, secretPlace(swap.id));
    return JSON.parse(json) as SwapSecretPayload;
  }

  private async resolveTargetAndEndpoints(params: {
    destination?: string;
    network: WalletNetwork;
    bitcoinNetwork?: BitcoinNetwork;
    boltzUrl?: string;
    esploraUrls?: readonly string[];
  }): Promise<{
    destination: ValidatedOnchainDestination;
    destinationSource: CashuOnchainDestinationSource;
    bitcoinNetwork: BitcoinNetwork;
    boltzUrl?: string;
    esploraUrls: string[];
  }> {
    const rawDest = params.destination?.trim();
    const useBdk = !rawDest || rawDest.toLowerCase() === "bdk";
    let resolvedAddress: string;
    let destinationSource: CashuOnchainDestinationSource;
    let hintedBitcoinNetwork: BitcoinNetwork | undefined = params.bitcoinNetwork;
    let bdkEsploras: readonly string[] = [];

    if (useBdk) {
      const configuredCtx = this.options.configuredChainContext?.(params.network);
      hintedBitcoinNetwork ??= configuredCtx?.bitcoinNetwork;
      bdkEsploras = configuredCtx?.esploraUrls ?? [];
      if (!this.options.resolveBdkDestination) {
        throw new CashuOnchainSwapError(
          "no_bitcoin_wallet",
          `No ${params.network === "mainnet" ? "Mainnet" : "Testnet"} Bitcoin wallet is configured to provide a receive address`,
        );
      }
      let resolved: BdkDestinationResolution;
      try {
        resolved = await this.options.resolveBdkDestination(params.network);
      } catch (error) {
        throw new CashuOnchainSwapError("no_bitcoin_wallet", cleanErrorMessage(error), { cause: error });
      }
      resolvedAddress = resolved.address.trim();
      destinationSource = "bdk";
      if (!params.bitcoinNetwork && resolved.bitcoinNetwork) hintedBitcoinNetwork = resolved.bitcoinNetwork;
      if (resolved.esploraUrls?.length) bdkEsploras = resolved.esploraUrls;
    } else {
      resolvedAddress = rawDest;
      destinationSource = "explicit";
    }

    if (hintedBitcoinNetwork && walletModeForBitcoinNetwork(hintedBitcoinNetwork) !== params.network) {
      throw new CashuOnchainSwapError(
        "network_mismatch",
        `Bitcoin network "${hintedBitcoinNetwork}" does not match "${params.network}" wallet mode`,
      );
    }

    const initialCheck = validateCashuOnchainDestination(resolvedAddress, params.network);
    if (!initialCheck.ok) {
      throw new CashuOnchainSwapError(initialCheck.code, initialCheck.reason);
    }

    const inferredNetwork: BitcoinNetwork =
      params.network === "mainnet"
        ? "bitcoin"
        : resolvedAddress.toLowerCase().startsWith("bcrt1")
          ? "regtest"
          : "mutinynet";
    const finalBitcoinNetwork: BitcoinNetwork = hintedBitcoinNetwork ?? inferredNetwork;

    const validated = validateCashuOnchainDestination(resolvedAddress, params.network, finalBitcoinNetwork);
    if (!validated.ok) throw new CashuOnchainSwapError(validated.code, validated.reason);

    const rawBoltzUrl = params.boltzUrl ?? DEFAULT_BOLTZ_URLS[finalBitcoinNetwork];
    const boltzUrl = rawBoltzUrl !== undefined ? normalizeServiceUrl(rawBoltzUrl, "Boltz API URL", params.network) : undefined;

    let esploraUrls: string[];
    if (params.esploraUrls?.length) {
      esploraUrls = [...new Set(params.esploraUrls.map((u) => normalizeServiceUrl(u, "Esplora URL", params.network)))];
    } else {
      const safeBdkEsploras: string[] = [];
      for (const candidate of bdkEsploras) {
        try {
          safeBdkEsploras.push(normalizeServiceUrl(candidate, "Esplora URL", params.network));
        } catch {
          // Drop local/non-public BDK server (e.g. local Umbrel HTTP) and fall back to public Esplora defaults.
        }
      }
      const defaults = DEFAULT_ESPLORA_URLS[finalBitcoinNetwork].map((u) =>
        normalizeServiceUrl(u, "Esplora URL", params.network),
      );
      esploraUrls = [...new Set([...safeBdkEsploras, ...defaults])];
    }

    return {
      destination: validated.destination,
      destinationSource,
      bitcoinNetwork: finalBitcoinNetwork,
      boltzUrl,
      esploraUrls,
    };
  }

  private requireBoltzUrl(boltzUrl: string | undefined, bitcoinNetwork: BitcoinNetwork): string {
    if (boltzUrl) return boltzUrl;
    throw new CashuOnchainSwapError(
      "unsupported_onchain_melt",
      `This Cashu mint can't pay out to Bitcoin Layer 1 directly (no NUT-05 method=onchain), and no swap service is configured for Bitcoin network "${bitcoinNetwork}": use a mint that pays out on-chain, or send over Lightning`,
    );
  }

  private resolveCandidateMints(network: WalletNetwork, requestedMint?: string): string[] {
    if (requestedMint !== undefined) {
      const normalized = normalizeMintUrl(requestedMint);
      const mintMode = mintNetwork(normalized);
      if (mintMode !== network) {
        throw new CashuOnchainSwapError(
          "network_mismatch",
          `Cashu mint ${new URL(normalized).host} belongs to ${mintMode}, not ${network}`,
        );
      }
      if (!this.host.getKnownMints().includes(normalized)) {
        throw new CashuOnchainSwapError("no_mint", `Cashu mint ${new URL(normalized).host} is not configured in this wallet`);
      }
      return [normalized];
    }
    const mints = this.host.getMints(network).filter((m) => mintNetwork(m) === network);
    if (mints.length === 0) {
      throw new CashuOnchainSwapError(
        "no_mint",
        `No ${network === "mainnet" ? "Mainnet" : "Testnet"} Cashu mint is configured`,
      );
    }
    return mints;
  }

  private async estimateFeeRate(
    requestedFeeRate: number | undefined,
    boltzUrl: string | undefined,
    esploraUrls: readonly string[],
    bitcoinNetwork: BitcoinNetwork,
  ): Promise<number> {
    if (requestedFeeRate !== undefined) {
      if (typeof requestedFeeRate !== "number" || !Number.isFinite(requestedFeeRate) || requestedFeeRate < 1 || requestedFeeRate > 5_000) {
        throw new CashuOnchainSwapError("invalid_input", "feeRateSatPerVb must be between 1 and 5000 sat/vB");
      }
      return requestedFeeRate;
    }
    for (const esplora of await this.esplorasOnChain(esploraUrls, bitcoinNetwork)) {
      try {
        const res = await boundedFetch(this.fetcher, `${esplora}/fee-estimates`, {}, 6_000);
        if (res.status === 200) {
          const estimates = JSON.parse(res.body) as Record<string, unknown>;
          const picked = estimates["3"] ?? estimates["6"] ?? estimates["1"];
          if (typeof picked === "number" && Number.isFinite(picked) && picked > 0) {
            return Math.max(1, Math.ceil(picked));
          }
        }
      } catch {
        // Try next estimator.
      }
    }
    if (boltzUrl) {
      try {
        const res = await boundedFetch(this.fetcher, `${boltzUrl}/v2/chain/BTC/fee`, {}, 6_000);
        if (res.status === 200) {
          const parsed = JSON.parse(res.body) as { BTC?: unknown } | number;
          const rate = typeof parsed === "number" ? parsed : typeof parsed?.BTC === "number" ? parsed.BTC : undefined;
          if (rate !== undefined && Number.isFinite(rate) && rate > 0) {
            return Math.max(1, Math.ceil(rate));
          }
        }
      } catch {
        // Default relay floor below.
      }
    }
    return 2;
  }

  /**
   * The servers of `esploraUrls`, in their order, that are on `bitcoinNetwork`'s chain: each answers its block 0 once
   * per run (`/block-height/0`), and a signet's server its block 1 too (`BLOCK_1_BY_NETWORK`). One on another chain is
   * left out for the run; one that could not be asked is left out of this read and asked again by the next. None left:
   * nothing is read from Esplora, as when every server is down.
   */
  private async esplorasOnChain(esploraUrls: readonly string[], bitcoinNetwork: BitcoinNetwork): Promise<string[]> {
    const wanted = GENESIS_BY_NETWORK[bitcoinNetwork];
    const block1 = BLOCK_1_BY_NETWORK[bitcoinNetwork];
    const onChain = await Promise.all(
      esploraUrls.map(async (esplora) => {
        const genesis = await this.esploraBlockHash(esplora, 0);
        if (genesis === undefined || !wanted.includes(genesis)) return false;
        return block1 === undefined || (await this.esploraBlockHash(esplora, 1)) === block1;
      }),
    );
    return esploraUrls.filter((_, i) => onChain[i]);
  }

  /** The Esplora servers a stored withdrawal is read from: its own (or its network's defaults) that are on its chain. */
  private swapEsploras(swap: StoredOnchainSwap): Promise<string[]> {
    return this.esplorasOnChain(swap.esploraUrls ?? DEFAULT_ESPLORA_URLS[swap.bitcoinNetwork], swap.bitcoinNetwork);
  }

  private esploraBlockHash(esplora: string, height: number): Promise<string | undefined> {
    const key = `${height}@${esplora}`;
    const known = this.esploraBlockHashes.get(key);
    if (known) return known;
    const asked = boundedFetch(this.fetcher, `${esplora}/block-height/${height}`, {}, 6_000)
      .then((res) => {
        const hash = res.body.trim().toLowerCase();
        return res.status === 200 && /^[0-9a-f]{64}$/.test(hash) ? hash : undefined;
      })
      .catch(() => undefined)
      .then((hash) => {
        if (hash === undefined && this.esploraBlockHashes.get(key) === asked) this.esploraBlockHashes.delete(key);
        return hash;
      });
    this.esploraBlockHashes.set(key, asked);
    return asked;
  }

  /** The highest tip the servers answer: how close a timeout is, which one server can't hide by answering low. */
  private async fetchCurrentBlockHeight(esploraUrls: readonly string[]): Promise<number | undefined> {
    return (await this.fetchChainTips(esploraUrls))?.highest;
  }

  /**
   * The tip each server of `esploraUrls` answers, all asked at once: `highest` says how close a timeout is, `lowest`
   * is a claim's lock time, so one server answering a tip past the real one can't keep the claim out of the next block.
   */
  private async fetchChainTips(esploraUrls: readonly string[]): Promise<{ highest: number; lowest: number } | undefined> {
    const tips = await Promise.all(
      esploraUrls.map(async (esplora) => {
        try {
          const res = await boundedFetch(this.fetcher, `${esplora}/blocks/tip/height`, {}, 6_000);
          if (res.status !== 200) return undefined;
          const height = Number(res.body.trim());
          return Number.isSafeInteger(height) && height >= 0 ? height : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    const heights = tips.filter((h): h is number => h !== undefined);
    return heights.length ? { highest: Math.max(...heights), lowest: Math.min(...heights) } : undefined;
  }

  private async fetchBoltzPairInfo(boltzUrl: string): Promise<BoltzReversePairInfo> {
    const res = await boundedFetch(this.fetcher, `${boltzUrl}/v2/swap/reverse`, {}, this.httpTimeoutMs);
    if (res.status !== 200) {
      throw new CashuOnchainSwapError(
        "network_unreachable",
        `Boltz reverse swap endpoint answered HTTP ${res.status}`,
      );
    }
    const parsed = parseBoltzReversePairInfo(parseJsonSafe(res.body, "Boltz /v2/swap/reverse"));
    if (!parsed.ok) throw new CashuOnchainSwapError(parsed.code, parsed.reason);
    return parsed.pair;
  }

  private canUseMintNut05Onchain(
    wallet: Wallet,
    amountSats: number,
    amountMode: "receive" | "send",
    requestedRoute: CashuOnchainRoute | undefined,
    canSwap: boolean,
  ): boolean {
    if (requestedRoute === "boltz_reverse_swap") return false;
    // An amount outside the mint's on-chain limits says so when no swap service could take it instead.
    const refuseLimits = requestedRoute === "nut05_onchain" || !canSwap;
    const info = wallet.getMintInfo() as unknown as { cache?: unknown };
    const rawInfo = info?.cache ?? info;
    const support = detectMintOnchainMeltSupport(rawInfo, "sat");
    if (!support.supported) {
      if (requestedRoute === "nut05_onchain") {
        throw new CashuOnchainSwapError("unsupported_onchain_melt", "Selected Cashu mint does not advertise NUT-05 method=onchain");
      }
      return false;
    }
    if (amountMode === "receive") {
      if (support.minAmountSats !== null && amountSats < support.minAmountSats) {
        if (refuseLimits) {
          throw new CashuOnchainSwapError(
            "amount_below_minimum",
            `Amount (${amountSats} sats) is below mint on-chain minimum (${support.minAmountSats} sats)`,
          );
        }
        return false;
      }
      if (support.maxAmountSats !== null && amountSats > support.maxAmountSats) {
        if (refuseLimits) {
          throw new CashuOnchainSwapError(
            "amount_above_maximum",
            `Amount (${amountSats} sats) exceeds mint on-chain maximum (${support.maxAmountSats} sats)`,
          );
        }
        return false;
      }
    } else if (support.minAmountSats !== null && amountSats < support.minAmountSats) {
      if (refuseLimits) {
        throw new CashuOnchainSwapError(
          "amount_below_minimum",
          `Send budget (${amountSats} sats) is below mint on-chain minimum (${support.minAmountSats} sats)`,
        );
      }
      return false;
    }
    return true;
  }

  private async requestMintNut05Quote(params: {
    mint: string;
    onchainAmountSats: number;
    destination: ValidatedOnchainDestination;
    bitcoinNetwork: BitcoinNetwork;
    network: WalletNetwork;
    feeRateSatPerVb: number;
  }): Promise<{ parsedQuote: ParsedCashuMeltQuoteOnchain; feeIndex: number }> {
    const reqRes = buildCashuMeltQuoteOnchainRequest({
      amountSats: params.onchainAmountSats,
      address: params.destination.address,
      walletMode: params.network,
      bitcoinNetwork: params.bitcoinNetwork,
      feerateSatPerVb: Math.max(1, Math.round(params.feeRateSatPerVb)),
    });
    if (!reqRes.ok) throw new CashuOnchainSwapError(reqRes.code, reqRes.reason);

    const res = await boundedFetch(
      this.fetcher,
      `${params.mint}/v1/melt/quote/onchain`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(reqRes.body),
      },
      this.httpTimeoutMs,
    );
    if (res.status !== 200) {
      const refusal = extractMintRefusal(res.status, res.body);
      throw new CashuOnchainSwapError(refusal.refused ? "invalid_quote" : "network_unreachable", refusal.message);
    }
    const parsedRes = parseCashuMeltQuoteOnchainResponse(parseJsonSafe(res.body, "Mint /v1/melt/quote/onchain"), {
      address: params.destination.address,
      amountSats: params.onchainAmountSats,
      walletMode: params.network,
      bitcoinNetwork: params.bitcoinNetwork,
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (!parsedRes.ok) throw new CashuOnchainSwapError(parsedRes.code, parsedRes.reason);
    const parsedQuote = parsedRes.quote;
    const feeIndex = parsedQuote.selectedFeeIndex ?? parsedQuote.feeOptions[0]?.feeIndex ?? 0;
    return { parsedQuote, feeIndex };
  }

  private async quoteNut05AtMint(params: {
    mint: string;
    wallet: Wallet;
    amountSats: number;
    amountMode: "receive" | "send";
    destination: ValidatedOnchainDestination;
    bitcoinNetwork: BitcoinNetwork;
    network: WalletNetwork;
    feeRateSatPerVb: number;
  }): Promise<{
    parsedQuote: ParsedCashuMeltQuoteOnchain;
    feeIndex: number;
    withdrawalQuote: CashuL1WithdrawalQuote;
  }> {
    const info = params.wallet.getMintInfo() as unknown as { cache?: unknown };
    const support = detectMintOnchainMeltSupport(info?.cache ?? info, "sat");
    if (!support.supported) {
      throw new CashuOnchainSwapError("unsupported_onchain_melt", "Selected Cashu mint does not advertise NUT-05 method=onchain");
    }
    const proofs = await this.host.freeProofsAt(params.mint);

    if (params.amountMode === "send") {
      const budgetSats = params.amountSats;
      if (budgetSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
        throw new CashuOnchainSwapError(
          "dust_amount",
          `Send budget (${budgetSats} sats) is below 546-sat dust floor`,
        );
      }
      const probeTarget =
        support.maxAmountSats !== null ? Math.min(budgetSats, support.maxAmountSats) : budgetSats;
      const probe = await this.requestMintNut05Quote({
        mint: params.mint,
        onchainAmountSats: probeTarget,
        destination: params.destination,
        bitcoinNetwork: params.bitcoinNetwork,
        network: params.network,
        feeRateSatPerVb: params.feeRateSatPerVb,
      });

      const probeInputOutlay = await this.host.estimateOutlay(
        params.mint,
        params.wallet,
        proofs,
        Math.min(budgetSats, proofs.reduce((sum, p) => sum + p.amount, 0) || budgetSats),
      );
      const probeInputFee =
        probeInputOutlay !== undefined
          ? Math.max(0, probeInputOutlay - Math.min(budgetSats, proofs.reduce((sum, p) => sum + p.amount, 0) || budgetSats))
          : params.wallet.getFeesForProofs(proofs as unknown as Parameters<Wallet["getFeesForProofs"]>[0]).toNumber();

      let targetOnchain = budgetSats - probe.parsedQuote.feeReserveSats - probeInputFee;
      if (support.maxAmountSats !== null && targetOnchain > support.maxAmountSats) {
        targetOnchain = support.maxAmountSats;
      }
      if (targetOnchain < CASHU_ONCHAIN_LIMITS.minDustSats) {
        throw new CashuOnchainSwapError(
          "dust_amount",
          `Net on-chain payout (${targetOnchain} sats) after ${probe.parsedQuote.feeReserveSats + probeInputFee}-sat fees is below 546-sat dust floor`,
        );
      }

      let quoted = await this.requestMintNut05Quote({
        mint: params.mint,
        onchainAmountSats: targetOnchain,
        destination: params.destination,
        bitcoinNetwork: params.bitcoinNetwork,
        network: params.network,
        feeRateSatPerVb: params.feeRateSatPerVb,
      });
      let neededBeforeInputFee = quoted.parsedQuote.amountSats + quoted.parsedQuote.feeReserveSats;
      let estimatedOutlay = await this.host.estimateOutlay(params.mint, params.wallet, proofs, neededBeforeInputFee);
      let keysetInputFeeSats = estimatedOutlay !== undefined ? Math.max(0, estimatedOutlay - neededBeforeInputFee) : probeInputFee;

      if (neededBeforeInputFee + keysetInputFeeSats > budgetSats) {
        const steppedDown = budgetSats - quoted.parsedQuote.feeReserveSats - keysetInputFeeSats;
        if (steppedDown < CASHU_ONCHAIN_LIMITS.minDustSats) {
          throw new CashuOnchainSwapError(
            "dust_amount",
            `Net on-chain payout (${steppedDown} sats) after fees is below 546-sat dust floor`,
          );
        }
        quoted = await this.requestMintNut05Quote({
          mint: params.mint,
          onchainAmountSats: steppedDown,
          destination: params.destination,
          bitcoinNetwork: params.bitcoinNetwork,
          network: params.network,
          feeRateSatPerVb: params.feeRateSatPerVb,
        });
        neededBeforeInputFee = quoted.parsedQuote.amountSats + quoted.parsedQuote.feeReserveSats;
        estimatedOutlay = await this.host.estimateOutlay(params.mint, params.wallet, proofs, neededBeforeInputFee);
        keysetInputFeeSats = estimatedOutlay !== undefined ? Math.max(0, estimatedOutlay - neededBeforeInputFee) : keysetInputFeeSats;
      }

      const totalSpend = quoted.parsedQuote.amountSats + quoted.parsedQuote.feeReserveSats + keysetInputFeeSats;
      if (totalSpend > budgetSats) {
        throw new CashuOnchainSwapError(
          "fee_above_cap",
          `Total Cashu spend (${totalSpend} sats) exceeds send budget (${budgetSats} sats)`,
        );
      }
      const calc = calculateCashuL1WithdrawalQuote({
        route: "nut05_onchain",
        sendCashuSats: totalSpend,
        mintFeeReserveSats: quoted.parsedQuote.feeReserveSats,
        keysetInputFeeSats,
        minAmountSats: support.minAmountSats,
        maxAmountSats: support.maxAmountSats,
      });
      if (!calc.ok) throw new CashuOnchainSwapError(calc.code, calc.reason);
      return {
        parsedQuote: quoted.parsedQuote,
        feeIndex: quoted.feeIndex,
        withdrawalQuote: calc.quote,
      };
    }

    const { parsedQuote, feeIndex } = await this.requestMintNut05Quote({
      mint: params.mint,
      onchainAmountSats: params.amountSats,
      destination: params.destination,
      bitcoinNetwork: params.bitcoinNetwork,
      network: params.network,
      feeRateSatPerVb: params.feeRateSatPerVb,
    });

    const neededBeforeInputFee = parsedQuote.amountSats + parsedQuote.feeReserveSats;
    const estimatedOutlay = await this.host.estimateOutlay(params.mint, params.wallet, proofs, neededBeforeInputFee);
    const keysetInputFeeSats = estimatedOutlay !== undefined ? Math.max(0, estimatedOutlay - neededBeforeInputFee) : 0;

    const calc = calculateCashuL1WithdrawalQuote({
      route: "nut05_onchain",
      receiveOnchainSats: parsedQuote.amountSats,
      mintFeeReserveSats: parsedQuote.feeReserveSats,
      keysetInputFeeSats,
      minAmountSats: support.minAmountSats,
      maxAmountSats: support.maxAmountSats,
    });
    if (!calc.ok) throw new CashuOnchainSwapError(calc.code, calc.reason);

    return {
      parsedQuote,
      feeIndex,
      withdrawalQuote: calc.quote,
    };
  }

  private async quoteBoltzAtMint(params: {
    mint: string;
    wallet: Wallet;
    proofs: StoredProof[];
    amountSats: number;
    amountMode: "receive" | "send";
    pair: BoltzReversePairInfo;
    claimMinerFeeSats: number;
  }): Promise<CashuL1WithdrawalQuote> {
    if (params.amountMode === "send") {
      const budgetSats = params.amountSats;
      const freeBalance = params.proofs.reduce((sum, p) => sum + p.amount, 0);
      const estimatedReserveSats = Math.max(2, Math.ceil(budgetSats * 0.01));
      const baseNeeded = Math.max(1, budgetSats - estimatedReserveSats);
      const probeOutlay =
        freeBalance >= baseNeeded
          ? await this.host.estimateOutlay(params.mint, params.wallet, params.proofs, baseNeeded)
          : undefined;
      const keysetInputFeeSats =
        probeOutlay !== undefined ? Math.max(0, probeOutlay - baseNeeded) : 0;
      const calc = calculateCashuL1WithdrawalQuote({
        route: "boltz_reverse_swap",
        sendCashuSats: budgetSats,
        pair: params.pair,
        claimMinerFeeSats: params.claimMinerFeeSats,
        cashuMeltFeeReserveSats: estimatedReserveSats,
        keysetInputFeeSats,
      });
      if (!calc.ok) throw new CashuOnchainSwapError(calc.code, calc.reason);
      return calc.quote;
    }

    const baseCalc = calculateCashuL1WithdrawalQuote({
      route: "boltz_reverse_swap",
      receiveOnchainSats: params.amountSats,
      pair: params.pair,
      claimMinerFeeSats: params.claimMinerFeeSats,
    });
    if (!baseCalc.ok) throw new CashuOnchainSwapError(baseCalc.code, baseCalc.reason);
    const probeOutlay = await this.host.estimateOutlay(
      params.mint,
      params.wallet,
      params.proofs,
      baseCalc.quote.invoiceAmountSats,
    );
    const keysetInputFeeSats =
      probeOutlay !== undefined ? Math.max(0, probeOutlay - baseCalc.quote.invoiceAmountSats) : 0;
    if (keysetInputFeeSats === 0) return baseCalc.quote;

    const withInputFee = calculateCashuL1WithdrawalQuote({
      route: "boltz_reverse_swap",
      receiveOnchainSats: params.amountSats,
      pair: params.pair,
      claimMinerFeeSats: params.claimMinerFeeSats,
      keysetInputFeeSats,
    });
    if (!withInputFee.ok) throw new CashuOnchainSwapError(withInputFee.code, withInputFee.reason);
    return withInputFee.quote;
  }

  async quoteCashuToOnchain(request: CashuOnchainQuoteRequest): Promise<CashuOnchainQuoteView> {
    if (!Number.isSafeInteger(request.amountSats) || request.amountSats <= 0) {
      throw new CashuOnchainSwapError("invalid_input", "amountSats must be a positive whole number of sats");
    }
    const network: WalletNetwork = request.network ?? "testnet";
    const amountMode = request.amountMode ?? "receive";
    const { destination, destinationSource, bitcoinNetwork, boltzUrl, esploraUrls } =
      await this.resolveTargetAndEndpoints({
        destination: request.destination,
        network,
        bitcoinNetwork: request.bitcoinNetwork,
        boltzUrl: request.boltzUrl,
        esploraUrls: request.esploraUrls,
      });

    const mints = this.resolveCandidateMints(network, request.mint);
    const feeRateSatPerVb = await this.estimateFeeRate(request.feeRateSatPerVb, boltzUrl, esploraUrls, bitcoinNetwork);

    const errors = new MintRunErrors();
    let cachedPair: BoltzReversePairInfo | undefined;

    for (const mint of mints) {
      let freeBalance: number | undefined;
      try {
        const wallet = await this.host.loadMintWallet(mint);
        const proofs = await this.host.freeProofsAt(mint);
        freeBalance = proofs.reduce((sum, p) => sum + p.amount, 0);

        if (this.canUseMintNut05Onchain(wallet, request.amountSats, amountMode, request.route, Boolean(boltzUrl))) {
          if (shortBeforeQuote(mints.length, amountMode, freeBalance, request.amountSats)) {
            errors.shortAt(mint, freeBalance, `Need more than ${request.amountSats} sats at ${new URL(mint).host}, have ${freeBalance} sats`);
            continue;
          }
          const { parsedQuote, feeIndex, withdrawalQuote } = await this.quoteNut05AtMint({
            mint,
            wallet,
            amountSats: request.amountSats,
            amountMode,
            destination,
            bitcoinNetwork,
            network,
            feeRateSatPerVb,
          });
          if (freeBalance < withdrawalQuote.totalCashuSats && mints.length > 1) {
            errors.shortAt(
              mint,
              freeBalance,
              `Need ${withdrawalQuote.totalCashuSats} sats at ${new URL(mint).host}, have ${freeBalance} sats`,
            );
            continue;
          }
          return {
            route: "nut05_onchain",
            network,
            bitcoinNetwork,
            mint,
            destinationAddress: destination.address,
            destinationSource,
            feeRateSatPerVb,
            quote: withdrawalQuote,
            summary: formatCashuL1WithdrawalSummary(withdrawalQuote, destination.address),
            nut05QuoteId: parsedQuote.quote,
            nut05FeeIndex: feeIndex,
            requiresConfirmation: network === "mainnet",
          };
        }

        const activeBoltzUrl = this.requireBoltzUrl(boltzUrl, bitcoinNetwork);
        cachedPair ??= await this.fetchBoltzPairInfo(activeBoltzUrl);
        const claimVsize = estimateBoltzReverseClaimVsize(destination.scriptPubKey.length);
        const claimMinerFeeSats = Math.ceil(claimVsize * feeRateSatPerVb);
        const quote = await this.quoteBoltzAtMint({
          mint,
          wallet,
          proofs,
          amountSats: request.amountSats,
          amountMode,
          pair: cachedPair,
          claimMinerFeeSats,
        });
        if (freeBalance < quote.totalCashuSats && mints.length > 1) {
          errors.shortAt(mint, freeBalance, `Need ${quote.totalCashuSats} sats at ${new URL(mint).host}, have ${freeBalance} sats`);
          continue;
        }
        return {
          route: "boltz_reverse_swap",
          network,
          bitcoinNetwork,
          mint,
          destinationAddress: destination.address,
          destinationSource,
          feeRateSatPerVb,
          quote,
          summary: formatCashuL1WithdrawalSummary(quote, destination.address),
          boltzUrl: activeBoltzUrl,
          boltzPairHash: cachedPair.pairHash,
          requiresConfirmation: network === "mainnet",
        };
      } catch (error) {
        errors.failedAt(error, freeBalance, request.amountSats);
      }
    }

    throw errors.final(new CashuOnchainSwapError("swap_failed", "Unable to quote Cashu to Bitcoin Layer 1 withdrawal"));
  }

  async withdrawCashuToOnchain(request: CashuOnchainWithdrawRequest): Promise<CashuOnchainSwapView> {
    const network: WalletNetwork = request.network ?? "testnet";
    // Hard Mainnet confirmation gate before contacting Boltz, Esplora, or any mint.
    try {
      assertConfirmedReal(network, request.confirmedReal);
    } catch (error) {
      throw new CashuOnchainSwapError("unconfirmed_real_money", cleanErrorMessage(error), { cause: error });
    }

    if (!Number.isSafeInteger(request.amountSats) || request.amountSats <= 0) {
      throw new CashuOnchainSwapError("invalid_input", "amountSats must be a positive whole number of sats");
    }
    for (const bound of [request.maxTotalCashuSats, request.minPayoutSats]) {
      if (bound !== undefined && (!Number.isSafeInteger(bound) || bound <= 0)) {
        throw new CashuOnchainSwapError("invalid_input", "maxTotalCashuSats and minPayoutSats must be positive whole numbers of sats");
      }
    }
    const reviewed = {
      maxTotalCashuSats: request.maxTotalCashuSats,
      minPayoutSats: request.minPayoutSats,
    };

    const amountMode = request.amountMode ?? "receive";
    const { destination, destinationSource, bitcoinNetwork, boltzUrl, esploraUrls } =
      await this.resolveTargetAndEndpoints({
        destination: request.destination,
        network,
        bitcoinNetwork: request.bitcoinNetwork,
        boltzUrl: request.boltzUrl,
        esploraUrls: request.esploraUrls,
      });

    const mints = this.resolveCandidateMints(network, request.mint);
    const feeRateSatPerVb = await this.estimateFeeRate(request.feeRateSatPerVb, boltzUrl, esploraUrls, bitcoinNetwork);

    let chosenMint: string | undefined;
    let chosenWallet: Wallet | undefined;
    let chosenRoute: CashuOnchainRoute | undefined;
    let prefetchedNut05:
      | { parsedQuote: ParsedCashuMeltQuoteOnchain; feeIndex: number; withdrawalQuote: CashuL1WithdrawalQuote }
      | undefined;
    let cachedPair: BoltzReversePairInfo | undefined;
    const errors = new MintRunErrors();

    for (const mint of mints) {
      let freeBalance: number | undefined;
      try {
        const wallet = await this.host.loadMintWallet(mint);
        const proofs = await this.host.freeProofsAt(mint);
        freeBalance = proofs.reduce((sum, p) => sum + p.amount, 0);

        if (this.canUseMintNut05Onchain(wallet, request.amountSats, amountMode, request.route, Boolean(boltzUrl))) {
          if (shortBeforeQuote(mints.length, amountMode, freeBalance, request.amountSats)) {
            errors.shortAt(
              mint,
              freeBalance,
              `Not enough spendable Cashu sats at ${new URL(mint).host} (need more than ${request.amountSats} sats, have ${freeBalance} sats)`,
            );
            continue;
          }
          const quotedNut05 = await this.quoteNut05AtMint({
            mint,
            wallet,
            amountSats: request.amountSats,
            amountMode,
            destination,
            bitcoinNetwork,
            network,
            feeRateSatPerVb,
          });
          const neededBeforeInputFee =
            quotedNut05.parsedQuote.amountSats + quotedNut05.parsedQuote.feeReserveSats;
          const outlay = await this.host.estimateOutlay(mint, wallet, proofs, neededBeforeInputFee);
          if (freeBalance < quotedNut05.withdrawalQuote.totalCashuSats || outlay === undefined) {
            errors.shortAt(
              mint,
              freeBalance,
              `Not enough spendable Cashu sats at ${new URL(mint).host} (need ${quotedNut05.withdrawalQuote.totalCashuSats} sats, have ${freeBalance} sats)`,
            );
            continue;
          }
          chosenMint = mint;
          chosenWallet = wallet;
          chosenRoute = "nut05_onchain";
          prefetchedNut05 = quotedNut05;
          break;
        }

        const activeBoltzUrl = this.requireBoltzUrl(boltzUrl, bitcoinNetwork);
        cachedPair ??= await this.fetchBoltzPairInfo(activeBoltzUrl);
        const claimVsize = estimateBoltzReverseClaimVsize(destination.scriptPubKey.length);
        const claimMinerFeeSats = Math.ceil(claimVsize * feeRateSatPerVb);
        const boltzQuote = await this.quoteBoltzAtMint({
          mint,
          wallet,
          proofs,
          amountSats: request.amountSats,
          amountMode,
          pair: cachedPair,
          claimMinerFeeSats,
        });
        const neededInvoicePlusReserve =
          boltzQuote.invoiceAmountSats + boltzQuote.cashuMeltFeeReserveSats;
        const outlay = await this.host.estimateOutlay(mint, wallet, proofs, neededInvoicePlusReserve);
        if (freeBalance < boltzQuote.totalCashuSats || outlay === undefined) {
          errors.shortAt(
            mint,
            freeBalance,
            `Not enough spendable Cashu sats at ${new URL(mint).host} (need ${boltzQuote.totalCashuSats} sats, have ${freeBalance} sats)`,
          );
          continue;
        }
        chosenMint = mint;
        chosenWallet = wallet;
        chosenRoute = "boltz_reverse_swap";
        break;
      } catch (error) {
        errors.failedAt(error, freeBalance, request.amountSats);
      }
    }

    if (!chosenMint || !chosenWallet || !chosenRoute) {
      throw errors.final(new CashuOnchainSwapError("insufficient_funds", "Not enough spendable Cashu sats for withdrawal"));
    }

    // The mint and Boltz are asked again at confirm: what they answer now must not cost more than what was reviewed.
    if (chosenRoute === "boltz_reverse_swap" && request.boltzPairHash !== undefined && cachedPair?.pairHash !== request.boltzPairHash) {
      throw new CashuOnchainSwapError("fee_above_cap", "Boltz fees changed since the quote was reviewed; review the new quote");
    }
    if (prefetchedNut05) {
      assertWithinReviewedQuote(reviewed, prefetchedNut05.withdrawalQuote.totalCashuSats, prefetchedNut05.parsedQuote.amountSats);
    }

    if (chosenRoute === "nut05_onchain") {
      const settled = await this.executeNut05Withdrawal({
        mint: chosenMint,
        wallet: chosenWallet,
        network,
        bitcoinNetwork,
        destination,
        destinationSource,
        amountSats: request.amountSats,
        amountMode,
        feeRateSatPerVb,
        prefetchedQuote: prefetchedNut05,
        reviewed,
        note: request.note,
      });
      return toSwapView(settled);
    }

    const settled = await this.executeBoltzWithdrawal({
      mint: chosenMint,
      wallet: chosenWallet,
      network,
      bitcoinNetwork,
      destination,
      destinationSource,
      boltzUrl: this.requireBoltzUrl(boltzUrl, bitcoinNetwork),
      esploraUrls,
      pair: cachedPair,
      amountSats: request.amountSats,
      amountMode,
      feeRateSatPerVb,
      reviewed,
      note: request.note,
      waitForClaim: request.waitForClaim !== false,
    });
    return toSwapView(settled);
  }

  private async executeNut05Withdrawal(params: {
    mint: string;
    wallet: Wallet;
    network: WalletNetwork;
    bitcoinNetwork: BitcoinNetwork;
    destination: ValidatedOnchainDestination;
    destinationSource: CashuOnchainDestinationSource;
    amountSats: number;
    amountMode: "receive" | "send";
    feeRateSatPerVb: number;
    prefetchedQuote?: { parsedQuote: ParsedCashuMeltQuoteOnchain; feeIndex: number; withdrawalQuote: CashuL1WithdrawalQuote };
    reviewed?: ReviewedQuoteBounds;
    note?: string;
  }): Promise<StoredOnchainSwap> {
    const { parsedQuote, feeIndex } =
      params.prefetchedQuote ??
      (await this.quoteNut05AtMint({
        mint: params.mint,
        wallet: params.wallet,
        amountSats: params.amountSats,
        amountMode: params.amountMode,
        destination: params.destination,
        bitcoinNetwork: params.bitcoinNetwork,
        network: params.network,
        feeRateSatPerVb: params.feeRateSatPerVb,
      }));

    const swapId = `nut05-${parsedQuote.quote}`;
    const storageKey = swapStorageKey(swapId);
    const prepared = await this.host.prepareAndPersistNut05Melt({
      mint: params.mint,
      storageKey,
      parsedQuote,
      feeIndex,
      maxOutlaySats: outlayCeiling(params.amountMode, params.amountSats, params.reviewed ?? {}),
      buildSwap: async ({ outlaySats, keysetInputFeeSats, secrets, serializedOutputs }) => {
        if (params.amountMode === "send" && outlaySats > params.amountSats) {
          throw new CashuOnchainSwapError(
            "fee_above_cap",
            `Total Cashu spend (${outlaySats} sats) exceeds send budget (${params.amountSats} sats)`,
          );
        }
        const calc = calculateCashuL1WithdrawalQuote({
          route: "nut05_onchain",
          receiveOnchainSats: parsedQuote.amountSats,
          mintFeeReserveSats: parsedQuote.feeReserveSats,
          keysetInputFeeSats,
        });
        if (!calc.ok) throw new CashuOnchainSwapError(calc.code, calc.reason);
        const secretPayload: SealedNut05Secrets = {
          kind: "nut05",
          secrets,
          outputs: serializedOutputs,
        };
        const sealedSecrets = await sealSecret(JSON.stringify(secretPayload), secretPlace(swapId));
        const now = Date.now();
        const swap: StoredOnchainSwap = {
          id: swapId,
          route: "nut05_onchain",
          state: "melting",
          network: params.network,
          bitcoinNetwork: params.bitcoinNetwork,
          mint: params.mint,
          destinationAddress: params.destination.address,
          destinationSource: params.destinationSource,
          invoiceAmountSats: parsedQuote.amountSats,
          expectedOnchainAmountSats: parsedQuote.amountSats,
          totalCashuSats: outlaySats,
          outlaySats,
          feeRateSatPerVb: params.feeRateSatPerVb,
          meltQuoteId: parsedQuote.quote,
          nut05FeeIndex: feeIndex,
          nut05FeeReserveSats: parsedQuote.feeReserveSats,
          ...(params.note ? { note: params.note.slice(0, 140) } : {}),
          sealedSecrets,
          createdAt: now,
          updatedAt: now,
        };
        return { swap, storageKey };
      },
    });

    const secretPayload = (await this.openSwapSecrets(prepared.swap)) as SealedNut05Secrets | undefined;
    const savedSecrets = secretPayload?.secrets ?? [];
    const savedOutputs = secretPayload?.outputs ?? [];

    let res: HttpResponse;
    try {
      res = await boundedFetch(
        this.fetcher,
        `${params.mint}/v1/melt/onchain`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(prepared.requestBody),
        },
        MELT_ONCHAIN_HTTP_TIMEOUT_MS,
      );
    } catch {
      this.scheduleRecovery();
      return prepared.swap;
    }

    if (res.status !== 200) {
      const refusal = extractMintRefusal(res.status, res.body);
      if (!refusal.refused) {
        this.scheduleRecovery();
        return prepared.swap;
      }
      const checked = await this.recoverSingleNut05Swap(prepared.swap, refusal.message, true).catch(() => null);
      if (checked?.state === "claimed") return checked;
      if (checked?.state === "failed") {
        throw new CashuOnchainSwapError("swap_failed", checked.error ?? refusal.message);
      }
      this.scheduleRecovery();
      return prepared.swap;
    }

    const rawBody = parseJsonSafe(res.body, "Mint /v1/melt/onchain") as Record<string, unknown>;
    const parsedMelt = parseCashuMeltQuoteOnchainResponse(rawBody, {
      address: params.destination.address,
      amountSats: parsedQuote.amountSats,
      walletMode: params.network,
      bitcoinNetwork: params.bitcoinNetwork,
    });
    if (!parsedMelt.ok) {
      this.scheduleRecovery();
      return prepared.swap;
    }

    if (parsedMelt.quote.state === "PAID") {
      const changeSigs = Array.isArray(rawBody.change) ? (rawBody.change as SerializedBlindedSignature[]) : [];
      return this.host.settleNut05MeltPaid({
        mint: params.mint,
        swap: prepared.swap,
        storageKey: swapStorageKey(prepared.swap.id),
        secrets: savedSecrets,
        serializedOutputs: savedOutputs,
        changeSignatures: changeSigs,
        txid: parsedMelt.quote.txid,
      });
    }

    if (parsedMelt.quote.state === "UNPAID") {
      const unpaid = await this.host.settleNut05MeltUnpaid({
        mint: params.mint,
        swap: prepared.swap,
        storageKey: swapStorageKey(prepared.swap.id),
        secrets: savedSecrets,
        error: "Mint reported on-chain melt quote UNPAID",
        forceUnpaid: true,
      });
      if (unpaid) {
        throw new CashuOnchainSwapError("swap_failed", unpaid.error ?? "Mint refused on-chain melt");
      }
    }

    this.scheduleRecovery();
    return prepared.swap;
  }

  private async createAndVerifyBoltzReverseSwap(params: {
    boltzUrl: string;
    pairHash: string;
    invoiceAmountSats: number;
    expectedMinOnchainAmountSats: number;
    preimageHash: Uint8Array;
    claimPublicKey: Uint8Array;
    bitcoinNetwork: BitcoinNetwork;
    network: WalletNetwork;
    currentBlockHeight: number;
  }): Promise<{
    verifiedSwap: ReturnType<typeof verifyBoltzReverseSwapResponse> extends { ok: true; swap: infer S } | { ok: false } ? S : never;
    rawSwapTree: BoltzSwapTreeWire;
  }> {
    const createReqRes = buildBoltzReverseSwapRequest({
      invoiceAmountSats: params.invoiceAmountSats,
      preimageHash: params.preimageHash,
      claimPublicKey: params.claimPublicKey,
      pairHash: params.pairHash,
    });
    if (!createReqRes.ok) throw new CashuOnchainSwapError(createReqRes.code, createReqRes.reason);

    const createRes = await boundedFetch(
      this.fetcher,
      `${params.boltzUrl}/v2/swap/reverse`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(createReqRes.body),
      },
      this.httpTimeoutMs,
    );
    if (createRes.status !== 200 && createRes.status !== 201) {
      throw new CashuOnchainSwapError(
        "swap_failed",
        `Boltz POST /v2/swap/reverse answered HTTP ${createRes.status}`,
      );
    }

    const rawCreated = parseJsonSafe(createRes.body, "Boltz POST /v2/swap/reverse") as Record<string, unknown>;
    const minTimeoutDeltaBlocks = params.bitcoinNetwork === "regtest" ? 12 : 36;
    const verifiedRes = verifyBoltzReverseSwapResponse({
      response: rawCreated,
      expectedPreimageHash: params.preimageHash,
      claimPublicKey: params.claimPublicKey,
      expectedInvoiceAmountSats: params.invoiceAmountSats,
      expectedMinOnchainAmountSats: params.expectedMinOnchainAmountSats,
      bitcoinNetwork: params.bitcoinNetwork,
      walletMode: params.network,
      currentBlockHeight: params.currentBlockHeight,
      minTimeoutDeltaBlocks,
    });
    if (!verifiedRes.ok) {
      throw new CashuOnchainSwapError(verifiedRes.code, verifiedRes.reason);
    }
    return {
      verifiedSwap: verifiedRes.swap,
      rawSwapTree: rawCreated.swapTree as BoltzSwapTreeWire,
    };
  }

  private async executeBoltzWithdrawal(params: {
    mint: string;
    wallet: Wallet;
    network: WalletNetwork;
    bitcoinNetwork: BitcoinNetwork;
    destination: ValidatedOnchainDestination;
    destinationSource: CashuOnchainDestinationSource;
    boltzUrl: string;
    esploraUrls: string[];
    pair?: BoltzReversePairInfo;
    amountSats: number;
    amountMode: "receive" | "send";
    feeRateSatPerVb: number;
    reviewed?: ReviewedQuoteBounds;
    note?: string;
    waitForClaim: boolean;
  }): Promise<StoredOnchainSwap> {
    const pair = params.pair ?? (await this.fetchBoltzPairInfo(params.boltzUrl));
    // Fail closed if Esplora cannot confirm current chain tip height (never trust Boltz for tip height).
    const currentBlockHeight = await this.fetchCurrentBlockHeight(
      await this.esplorasOnChain(params.esploraUrls, params.bitcoinNetwork),
    );
    if (currentBlockHeight === undefined) {
      throw new CashuOnchainSwapError(
        "network_unreachable",
        "Unable to verify current Bitcoin block height from Esplora before starting swap",
      );
    }

    const claimVsize = estimateBoltzReverseClaimVsize(params.destination.scriptPubKey.length);
    const claimMinerFeeSats = Math.ceil(claimVsize * params.feeRateSatPerVb);
    const proofs = await this.host.freeProofsAt(params.mint);
    const initialQuote = await this.quoteBoltzAtMint({
      mint: params.mint,
      wallet: params.wallet,
      proofs,
      amountSats: params.amountSats,
      amountMode: params.amountMode,
      pair,
      claimMinerFeeSats,
    });

    let activeSecretsRes = generateBoltzReverseSwapSecrets();
    if (!activeSecretsRes.ok) throw new CashuOnchainSwapError(activeSecretsRes.code, activeSecretsRes.reason);
    let secrets = activeSecretsRes.secrets;

    try {
      let { verifiedSwap, rawSwapTree } = await this.createAndVerifyBoltzReverseSwap({
        boltzUrl: params.boltzUrl,
        pairHash: pair.pairHash,
        invoiceAmountSats: initialQuote.invoiceAmountSats,
        expectedMinOnchainAmountSats: initialQuote.onchainLockupSats,
        preimageHash: secrets.preimageHash,
        claimPublicKey: secrets.claimPublicKey,
        bitcoinNetwork: params.bitcoinNetwork,
        network: params.network,
        currentBlockHeight,
      });

      // Quote BOLT11 melt on the Cashu mint and verify fee bounds BEFORE reserving proofs.
      let meltQuote = await params.wallet.createMeltQuoteBolt11(verifiedSwap.invoice);
      let quotedInvoice = meltQuote.request.trim().toLowerCase().replace(/^lightning:/, "");
      if (quotedInvoice !== verifiedSwap.invoice || meltQuote.amount.toNumber() !== verifiedSwap.invoiceAmountSats) {
        throw new CashuOnchainSwapError(
          "quote_amount_mismatch",
          "Cashu mint quoted a different BOLT11 invoice or amount than verified Boltz swap",
        );
      }

      let neededBeforeInputFee = verifiedSwap.invoiceAmountSats + meltQuote.fee_reserve.toNumber();
      let estimatedOutlay = await this.host.estimateOutlay(params.mint, params.wallet, proofs, neededBeforeInputFee);
      if (estimatedOutlay === undefined) {
        throw new CashuOnchainSwapError(
          "insufficient_funds",
          `Not enough Cashu sats at ${new URL(params.mint).host} to cover ${neededBeforeInputFee} sats (invoice + fee reserve)`,
        );
      }
      let keysetInputFeeSats = Math.max(0, estimatedOutlay - neededBeforeInputFee);

      // In `amountMode === "send"`, if the mint's actual `fee_reserve + keysetInputFeeSats` exceeds the upfront
      // estimate, re-create once with fresh secrets at the exact remaining invoice budget so `totalCashuSats <= amountSats`.
      if (params.amountMode === "send" && estimatedOutlay > params.amountSats) {
        const adjustedQuoteRes = calculateCashuL1WithdrawalQuote({
          route: "boltz_reverse_swap",
          sendCashuSats: params.amountSats,
          pair,
          claimMinerFeeSats,
          cashuMeltFeeReserveSats: meltQuote.fee_reserve.toNumber(),
          keysetInputFeeSats,
        });
        if (!adjustedQuoteRes.ok) {
          throw new CashuOnchainSwapError(adjustedQuoteRes.code, adjustedQuoteRes.reason);
        }
        zeroizeSwapSecret(secrets.preimage);
        zeroizeSwapSecret(secrets.claimSecretKey);
        activeSecretsRes = generateBoltzReverseSwapSecrets();
        if (!activeSecretsRes.ok) throw new CashuOnchainSwapError(activeSecretsRes.code, activeSecretsRes.reason);
        secrets = activeSecretsRes.secrets;

        const recreated = await this.createAndVerifyBoltzReverseSwap({
          boltzUrl: params.boltzUrl,
          pairHash: pair.pairHash,
          invoiceAmountSats: adjustedQuoteRes.quote.invoiceAmountSats,
          expectedMinOnchainAmountSats: adjustedQuoteRes.quote.onchainLockupSats,
          preimageHash: secrets.preimageHash,
          claimPublicKey: secrets.claimPublicKey,
          bitcoinNetwork: params.bitcoinNetwork,
          network: params.network,
          currentBlockHeight,
        });
        verifiedSwap = recreated.verifiedSwap;
        rawSwapTree = recreated.rawSwapTree;

        meltQuote = await params.wallet.createMeltQuoteBolt11(verifiedSwap.invoice);
        quotedInvoice = meltQuote.request.trim().toLowerCase().replace(/^lightning:/, "");
        if (quotedInvoice !== verifiedSwap.invoice || meltQuote.amount.toNumber() !== verifiedSwap.invoiceAmountSats) {
          throw new CashuOnchainSwapError(
            "quote_amount_mismatch",
            "Cashu mint quoted a different BOLT11 invoice or amount than verified Boltz swap",
          );
        }
        neededBeforeInputFee = verifiedSwap.invoiceAmountSats + meltQuote.fee_reserve.toNumber();
        estimatedOutlay = await this.host.estimateOutlay(params.mint, params.wallet, proofs, neededBeforeInputFee);
        if (estimatedOutlay === undefined || estimatedOutlay > params.amountSats) {
          throw new CashuOnchainSwapError(
            "fee_above_cap",
            `Required Cashu spend (${estimatedOutlay ?? neededBeforeInputFee} sats) exceeds send budget (${params.amountSats} sats)`,
          );
        }
        keysetInputFeeSats = Math.max(0, estimatedOutlay - neededBeforeInputFee);
      }

      const finalQuoteCheck = calculateCashuL1WithdrawalQuote({
        route: "boltz_reverse_swap",
        receiveOnchainSats: verifiedSwap.onchainAmountSats - claimMinerFeeSats,
        pair,
        claimMinerFeeSats,
        cashuMeltFeeReserveSats: meltQuote.fee_reserve.toNumber(),
        keysetInputFeeSats,
      });
      if (!finalQuoteCheck.ok) {
        throw new CashuOnchainSwapError(finalQuoteCheck.code, finalQuoteCheck.reason);
      }
      assertWithinReviewedQuote(params.reviewed ?? {}, estimatedOutlay, verifiedSwap.onchainAmountSats - claimMinerFeeSats);

      // Durable write-ahead: seal preimage + claimSecretKey and commit PendingOnchainSwap + PendingMelt
      // BEFORE initiating completeMelt on the Cashu mint.
      const swapId = `boltz-${verifiedSwap.id}`;
      const storageKey = swapStorageKey(swapId);
      const claimSecretKeyHex = bytesToHex(secrets.claimSecretKey);
      const prepared = await this.host.prepareAndPersistBoltzMelt({
        mint: params.mint,
        storageKey,
        meltQuote,
        maxOutlaySats: outlayCeiling(params.amountMode, params.amountSats, params.reviewed ?? {}),
        note: params.note,
        buildSwap: async ({ outlaySats }) => {
          if (params.amountMode === "send" && outlaySats > params.amountSats) {
            throw new CashuOnchainSwapError(
              "fee_above_cap",
              `Total Cashu spend (${outlaySats} sats) exceeds send budget (${params.amountSats} sats)`,
            );
          }
          const secretPayload: SealedBoltzSecrets = {
            kind: "boltz",
            preimageHex: secrets.preimageHex,
            claimSecretKeyHex,
          };
          const sealedSecrets = await sealSecret(JSON.stringify(secretPayload), secretPlace(swapId));
          const now = Date.now();
          const swap: StoredOnchainSwap = {
            id: swapId,
            boltzSwapId: verifiedSwap.id,
            route: "boltz_reverse_swap",
            state: "melting",
            network: params.network,
            bitcoinNetwork: params.bitcoinNetwork,
            mint: params.mint,
            boltzUrl: params.boltzUrl,
            esploraUrls: params.esploraUrls,
            destinationAddress: params.destination.address,
            destinationSource: params.destinationSource,
            invoice: verifiedSwap.invoice,
            invoiceAmountSats: verifiedSwap.invoiceAmountSats,
            expectedOnchainAmountSats: verifiedSwap.onchainAmountSats,
            totalCashuSats: outlaySats,
            outlaySats,
            feeRateSatPerVb: params.feeRateSatPerVb,
            meltQuoteId: meltQuote.quote,
            preimageHashHex: secrets.preimageHashHex,
            claimPublicKeyHex: secrets.claimPublicKeyHex,
            refundPublicKeyHex: verifiedSwap.refundPublicKeyHex,
            swapTree: rawSwapTree,
            lockupAddress: verifiedSwap.lockupAddress,
            lockupScriptPubKeyHex: verifiedSwap.tree.scriptPubKeyHex,
            timeoutBlockHeight: verifiedSwap.timeoutBlockHeight,
            ...(params.note ? { note: params.note.slice(0, 140) } : {}),
            sealedSecrets,
            createdAt: now,
            updatedAt: now,
          };
          return { swap, storageKey };
        },
      });

      const runPromise = this.driveBoltzSwap({
        initialSwap: prepared.swap,
        verifiedTree: verifiedSwap.tree,
        preimageHex: secrets.preimageHex,
        claimSecretKeyHex,
        preview: prepared.preview,
      });
      this.activeSwaps.set(prepared.swap.id, runPromise);
      void runPromise
        .finally(() => {
          if (this.activeSwaps.get(prepared.swap.id) === runPromise) {
            this.activeSwaps.delete(prepared.swap.id);
          }
        })
        .catch(() => {});

      if (!params.waitForClaim) {
        void runPromise.catch(() => {});
        return prepared.swap;
      }
      return await runPromise;
    } finally {
      zeroizeSwapSecret(secrets.preimage);
      zeroizeSwapSecret(secrets.claimSecretKey);
    }
  }

  private async driveBoltzSwap(params: {
    initialSwap: StoredOnchainSwap;
    verifiedTree: VerifiedBoltzReverseSwapTree;
    preimageHex: string;
    claimSecretKeyHex: string;
    preview: MeltPreview<MeltQuoteBolt11Response>;
  }): Promise<StoredOnchainSwap> {
    let swap = params.initialSwap;
    const stopWatch = new AbortController();
    let meltDefinitivelyUnpaid: { unpaid: true; reason: string } | undefined;
    let meltActualSpentSats: number | undefined;

    // Boltz holds the HODL invoice open while broadcasting the on-chain lockup UTXO and settles the HODL
    // invoice once our claim transaction reveals `preimage` on-chain, so melt and lockup watching MUST run concurrently.
    const meltPromise = this.host
      .executePreparedBoltzMelt({
        mint: swap.mint,
        meltQuoteId: swap.meltQuoteId,
        preview: params.preview,
      })
      .then((res) => {
        if (res.actualSpentSats !== undefined) meltActualSpentSats = res.actualSpentSats;
        if (res.outcome === "unpaid") {
          meltDefinitivelyUnpaid = {
            unpaid: true,
            reason: res.error ? cleanErrorMessage(res.error) : "Cashu Lightning melt ended unpaid",
          };
          stopWatch.abort();
        }
        return res;
      })
      .catch((error: unknown) => {
        return { outcome: "pending" as const, actualSpentSats: undefined, error };
      });

    const deadline = Date.now() + this.watchTimeoutMs;
    let claimedSwap: StoredOnchainSwap | undefined;

    while (!this.stopped && !stopWatch.signal.aborted && Date.now() <= deadline) {
      const found = await this.inspectBoltzLockup(swap, params.verifiedTree, stopWatch.signal).catch(() => undefined);
      if (found?.utxo) {
        if (swap.state === "melting") {
          swap = await this.putStoredSwap({
            ...swap,
            state: "lockup_seen",
            lockupTxid: found.utxo.txid,
            lockupVout: found.utxo.vout,
            lockupAmountSats: found.utxo.amountSats,
            updatedAt: Date.now(),
          });
          this.host.notifyChanged();
        }
        try {
          claimedSwap = await this.buildAndBroadcastBoltzClaim({
            swap,
            verifiedTree: params.verifiedTree,
            utxo: found.utxo,
            preimageHex: params.preimageHex,
            claimSecretKeyHex: params.claimSecretKeyHex,
            tipHeight: found.tipHeight,
            lockTimeHeight: found.lockTimeHeight,
            meltPromise,
            getMeltActualSpentSats: () => meltActualSpentSats,
          });
          break;
        } catch (error) {
          const latest = (await this.readStoredSwap(swap.id)) ?? swap;
          swap = await this.putStoredSwap({
            ...latest,
            error: cleanErrorMessage(error),
            updatedAt: Date.now(),
          });
          this.scheduleRecovery();
          this.host.notifyChanged();
          return swap;
        }
      }
      if (found?.terminalFailure) {
        stopWatch.abort();
        meltDefinitivelyUnpaid ??= { unpaid: true, reason: found.terminalFailure };
        break;
      }
      // The lockup is out but not yet mined, which takes a block (about 10 minutes): the claim waits for it in
      // recovery, which asks once a minute (`LOCKUP_CONFIRMATION_PACE_CAP_MS`), not on this watch's every poll. The
      // withdrawal stays `melting`, and is returned as pending.
      if (this.unconfirmedLockups.has(swap.id)) break;
      if (stopWatch.signal.aborted || this.stopped) break;
      await this.sleepOrAbort(this.pollIntervalMs, stopWatch.signal);
    }

    if (claimedSwap) {
      if (!isTerminalOnchainSwapState(claimedSwap.state)) {
        this.scheduleRecovery();
      }
      this.host.notifyChanged();
      return claimedSwap;
    }

    if (meltDefinitivelyUnpaid) {
      const reconciled = await this.host
        .reconcileBoltzMelt({
          mint: swap.mint,
          meltQuoteId: swap.meltQuoteId,
          forceAnswered: true,
        })
        .catch(() => ({ outcome: "pending" as const, actualSpentSats: undefined }));

      if (reconciled.outcome === "unpaid" || reconciled.outcome === "gone") {
        const current = (await this.readStoredSwap(swap.id)) ?? swap;
        if (
          current.state !== "lockup_seen" &&
          current.state !== "claiming" &&
          current.state !== "claim_pending" &&
          !current.lockupTxid &&
          !current.txid
        ) {
          await this.putStoredSwap({
            ...current,
            state: "failed",
            error: meltDefinitivelyUnpaid.reason,
            updatedAt: Date.now(),
            settledAt: Date.now(),
          });
          this.host.notifyChanged();
          throw new CashuOnchainSwapError("swap_failed", meltDefinitivelyUnpaid.reason);
        }
      }
    }

    this.scheduleRecovery();
    return (await this.readStoredSwap(swap.id)) ?? swap;
  }

  private sleepOrAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * A lockup Boltz names, as Esplora has it: unspent, at the swap's script, and mined. One Esplora shows unspent but
   * not yet mined is `{ unconfirmed: true }` unless another one has it mined: the claim, which shows the preimage, waits
   * for the lockup's first confirmation.
   */
  private async verifyLockupCandidateOnEsplora(params: {
    candidateTxid: string;
    expectedScriptPubKeyHex: string;
    minAmountSats: number;
    esploraUrls: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ utxo?: BoltzLockupUtxo; unconfirmed?: boolean }> {
    const wantedTxid = params.candidateTxid.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(wantedTxid)) return {};
    let unconfirmed = false;

    for (const esplora of params.esploraUrls) {
      try {
        const hexRes = await boundedFetch(
          this.fetcher,
          `${esplora}/tx/${wantedTxid}/hex`,
          {},
          this.httpTimeoutMs,
          params.signal,
        );
        if (hexRes.status !== 200) continue;
        const utxo = extractLockupUtxoFromRawTxHex(hexRes.body.trim(), params.expectedScriptPubKeyHex);
        if (!utxo || utxo.txid !== wantedTxid || utxo.amountSats < params.minAmountSats) continue;

        const outspendRes = await boundedFetch(
          this.fetcher,
          `${esplora}/tx/${wantedTxid}/outspend/${utxo.vout}`,
          {},
          this.httpTimeoutMs,
          params.signal,
        );
        if (outspendRes.status !== 200) continue;
        const outspend = parseJsonSafe(outspendRes.body, "Esplora /tx/outspend") as { spent?: unknown };
        if (outspend?.spent !== false) continue;

        const statusRes = await boundedFetch(
          this.fetcher,
          `${esplora}/tx/${wantedTxid}/status`,
          {},
          this.httpTimeoutMs,
          params.signal,
        );
        if (statusRes.status !== 200) continue;
        const status = parseJsonSafe(statusRes.body, "Esplora /tx/status") as { confirmed?: unknown };
        if (status?.confirmed === true) return { utxo };
        unconfirmed = true;
      } catch {
        // Try next Esplora endpoint.
      }
    }
    return unconfirmed ? { unconfirmed } : {};
  }

  /**
   * One check of a Boltz withdrawal's lockup. The claim, which shows the preimage, is built only on a lockup with at
   * least one confirmation: one seen unspent in the mempool only puts the withdrawal in `unconfirmedLockups`, which
   * keeps its recovery at a steady pace (`LOCKUP_CONFIRMATION_PACE_CAP_MS`) until it is mined.
   */
  private async inspectBoltzLockup(
    swap: StoredOnchainSwap,
    verifiedTree: VerifiedBoltzReverseSwapTree,
    signal?: AbortSignal,
  ): Promise<{ utxo?: BoltzLockupUtxo; tipHeight?: number; lockTimeHeight?: number; terminalFailure?: string }> {
    const esploraUrls = await this.swapEsploras(swap);
    const boltzUrl = swap.boltzUrl;
    const tips = await this.fetchChainTips(esploraUrls);
    const tipHeight = tips?.highest;
    const lockTimeHeight = tips?.lowest;
    this.unconfirmedLockups.delete(swap.id);
    let lockupUnconfirmed = false;

    // 1. Check Esplora unspent UTXOs at `lockupAddress` first (authoritative chain proof; a mempool-only one waits).
    for (const esplora of esploraUrls) {
      try {
        const res = await boundedFetch(
          this.fetcher,
          `${esplora}/address/${encodeURIComponent(verifiedTree.lockupAddress)}/utxo`,
          {},
          this.httpTimeoutMs,
          signal,
        );
        if (res.status === 200) {
          const utxos = parseJsonSafe(res.body, "Esplora /address/utxo");
          if (Array.isArray(utxos)) {
            const matches = utxos.filter(
              (u): u is { txid: string; vout: number; value: number; status?: { confirmed?: unknown } } =>
                !!u &&
                typeof u === "object" &&
                typeof (u as { txid?: unknown }).txid === "string" &&
                /^[0-9a-fA-F]{64}$/.test((u as { txid: string }).txid) &&
                typeof (u as { vout?: unknown }).vout === "number" &&
                Number.isSafeInteger((u as { vout: number }).vout) &&
                (u as { vout: number }).vout >= 0 &&
                typeof (u as { value?: unknown }).value === "number" &&
                Number.isSafeInteger((u as { value: number }).value) &&
                (u as { value: number }).value >= swap.expectedOnchainAmountSats,
            );
            const match = matches.find((u) => u.status?.confirmed === true);
            if (match) {
              return {
                utxo: {
                  txid: match.txid.toLowerCase(),
                  vout: match.vout,
                  amountSats: match.value,
                  scriptPubKeyHex: verifiedTree.scriptPubKeyHex,
                },
                tipHeight,
                lockTimeHeight,
              };
            }
            if (matches.length > 0) lockupUnconfirmed = true;
          }
        }
      } catch {
        // Continue to next Esplora.
      }
    }

    // 2. Query Boltz ONLY to learn candidate `txid` or terminal failure status; NEVER sign or reveal `preimage`
    // unless independent `esploraUrls` confirms `GET /tx/{txid}/hex` + `GET /tx/{txid}/outspend/{vout}` (`spent: false`).
    if (boltzUrl) {
      const remoteSwapId = swap.boltzSwapId ?? swap.id.replace(/^boltz-/, "");
      const candidateTxids = new Set<string>();
      // Candidates already looked up on Esplora in this check: one Boltz names but Esplora does not have yet (mempool
      // lag) is not asked about twice, once in the status block and again after it.
      const checkedTxids = new Set<string>();
      try {
        const txRes = await boundedFetch(
          this.fetcher,
          `${boltzUrl}/v2/swap/reverse/${encodeURIComponent(remoteSwapId)}/transaction`,
          {},
          this.httpTimeoutMs,
          signal,
        );
        if (txRes.status === 200) {
          const parsed = parseJsonSafe(txRes.body, "Boltz reverse swap transaction") as {
            id?: unknown;
            hex?: unknown;
            transactionHex?: unknown;
          };
          if (typeof parsed?.id === "string" && /^[0-9a-fA-F]{64}$/.test(parsed.id)) {
            candidateTxids.add(parsed.id.toLowerCase());
          }
          const rawHex =
            typeof parsed?.hex === "string"
              ? parsed.hex
              : typeof parsed?.transactionHex === "string"
                ? parsed.transactionHex
                : undefined;
          if (rawHex) {
            const parsedFromHex = extractLockupUtxoFromRawTxHex(rawHex, verifiedTree.scriptPubKeyHex);
            if (parsedFromHex && parsedFromHex.amountSats >= swap.expectedOnchainAmountSats) {
              candidateTxids.add(parsedFromHex.txid);
            }
          }
        }
      } catch {
        // Fall through to status check.
      }

      try {
        const statusRes = await boundedFetch(
          this.fetcher,
          `${boltzUrl}/v2/swap/${encodeURIComponent(remoteSwapId)}`,
          {},
          this.httpTimeoutMs,
          signal,
        );
        if (statusRes.status === 200) {
          const parsed = parseJsonSafe(statusRes.body, "Boltz swap status") as {
            status?: unknown;
            failureReason?: unknown;
            transaction?: { id?: unknown; hex?: unknown };
          };
          if (typeof parsed?.transaction?.id === "string" && /^[0-9a-fA-F]{64}$/.test(parsed.transaction.id)) {
            candidateTxids.add(parsed.transaction.id.toLowerCase());
          }
          if (typeof parsed?.transaction?.hex === "string") {
            const parsedFromHex = extractLockupUtxoFromRawTxHex(parsed.transaction.hex, verifiedTree.scriptPubKeyHex);
            if (parsedFromHex && parsedFromHex.amountSats >= swap.expectedOnchainAmountSats) {
              candidateTxids.add(parsedFromHex.txid);
            }
          }
          for (const candidateTxid of candidateTxids) {
            checkedTxids.add(candidateTxid);
            const verifiedOnEsplora = await this.verifyLockupCandidateOnEsplora({
              candidateTxid,
              expectedScriptPubKeyHex: verifiedTree.scriptPubKeyHex,
              minAmountSats: swap.expectedOnchainAmountSats,
              esploraUrls,
              signal,
            });
            if (verifiedOnEsplora.utxo) {
              return { utxo: verifiedOnEsplora.utxo, tipHeight, lockTimeHeight };
            }
            if (verifiedOnEsplora.unconfirmed) lockupUnconfirmed = true;
          }
          if (typeof parsed?.status === "string" && BOLTZ_FAILED_STATUSES.has(parsed.status)) {
            const reason =
              typeof parsed.failureReason === "string" && parsed.failureReason.trim()
                ? `Boltz swap ${parsed.status}: ${parsed.failureReason.trim()}`
                : `Boltz swap ended with status ${parsed.status}`;
            return { tipHeight, terminalFailure: reason };
          }
        }
      } catch {
        // Ignore transient status read error.
      }

      for (const candidateTxid of candidateTxids) {
        if (checkedTxids.has(candidateTxid)) continue;
        const verifiedOnEsplora = await this.verifyLockupCandidateOnEsplora({
          candidateTxid,
          expectedScriptPubKeyHex: verifiedTree.scriptPubKeyHex,
          minAmountSats: swap.expectedOnchainAmountSats,
          esploraUrls,
          signal,
        });
        if (verifiedOnEsplora.utxo) {
          return { utxo: verifiedOnEsplora.utxo, tipHeight, lockTimeHeight };
        }
        if (verifiedOnEsplora.unconfirmed) lockupUnconfirmed = true;
      }
    }

    if (lockupUnconfirmed) this.unconfirmedLockups.add(swap.id);
    if (tipHeight !== undefined && swap.timeoutBlockHeight !== undefined && tipHeight >= swap.timeoutBlockHeight) {
      return {
        tipHeight,
        terminalFailure: `Boltz reverse swap reached timeoutBlockHeight (${swap.timeoutBlockHeight}) without ${lockupUnconfirmed ? "a confirmed lockup" : "lockup"}`,
      };
    }

    return { tipHeight };
  }

  private computeRbfBumpedFeeRate(
    swap: StoredOnchainSwap,
    verifiedTree: VerifiedBoltzReverseSwapTree,
    utxoAmountSats: number,
  ): number | undefined {
    const destCheck = validateCashuOnchainDestination(
      swap.destinationAddress,
      swap.network,
      swap.bitcoinNetwork,
    );
    if (!destCheck.ok) return undefined;
    const estVsize = estimateBoltzReverseClaimVsize(
      destCheck.destination.scriptPubKey.length,
      verifiedTree.claimLeaf.script.length,
    );
    const currentRate = swap.claimFeeRateSatPerVb ?? swap.feeRateSatPerVb;
    const maxFeeByPercent = Math.floor(
      (utxoAmountSats * CASHU_ONCHAIN_LIMITS.defaultMaxClaimFeePercent) / 100,
    );
    const maxFeeByDust = utxoAmountSats - CASHU_ONCHAIN_LIMITS.minDustSats;
    const maxSafeFeeSats = Math.min(maxFeeByPercent, maxFeeByDust);
    const maxSafeRate = Math.floor(maxSafeFeeSats / estVsize);
    if (maxSafeRate <= currentRate) return undefined;
    const desiredRate = Math.min(5_000, Math.max(currentRate + 1, currentRate * 2));
    const bumpedRate = Math.min(desiredRate, maxSafeRate);
    const currentFeeSats = swap.claimFeeSats ?? Math.ceil(estVsize * currentRate);
    if (bumpedRate <= currentRate || Math.ceil(estVsize * bumpedRate) <= currentFeeSats) {
      return undefined;
    }
    return bumpedRate;
  }

  /**
   * Inspects `/tx/{lockupTxid}/outspend/{lockupVout}` on independent Esplora endpoints when the lockup output
   * is no longer unspent, verifying the spending transaction's raw hex via `verifyBoltzReverseClaimTx` against
   * `swap.destinationAddress` so our mined claim (`our_claim`) is always distinguished from Boltz's refund (`boltz_refund`).
   */
  private async inspectSpentLockupOnEsplora(
    swap: StoredOnchainSwap,
    verifiedTree: VerifiedBoltzReverseSwapTree,
    esploraUrls: readonly string[],
  ): Promise<
    | {
        kind: "our_claim";
        txid: string;
        txHex: string;
        payoutSats: number;
        feeSats: number;
        confirmed: boolean;
      }
    | { kind: "boltz_refund"; txid: string }
    | undefined
  > {
    if (!swap.lockupTxid || swap.lockupVout === undefined) return undefined;
    const lockupTxid = swap.lockupTxid.trim().toLowerCase();
    const lockupVout = swap.lockupVout;
    const lockupAmountSats = swap.lockupAmountSats ?? swap.expectedOnchainAmountSats;

    for (const esplora of esploraUrls) {
      try {
        const outspendRes = await boundedFetch(
          this.fetcher,
          `${esplora}/tx/${lockupTxid}/outspend/${lockupVout}`,
          {},
          this.httpTimeoutMs,
        );
        if (outspendRes.status !== 200) continue;
        const outspend = parseJsonSafe(outspendRes.body, "Esplora /tx/outspend") as {
          spent?: unknown;
          txid?: unknown;
          status?: { confirmed?: unknown };
        };
        if (outspend?.spent !== true || typeof outspend.txid !== "string" || !/^[0-9a-fA-F]{64}$/.test(outspend.txid)) {
          continue;
        }
        const spendingTxid = outspend.txid.toLowerCase();
        const hexRes = await boundedFetch(this.fetcher, `${esplora}/tx/${spendingTxid}/hex`, {}, this.httpTimeoutMs);
        if (hexRes.status !== 200) continue;
        const spendingHex = hexRes.body.trim().toLowerCase();

        let confirmed = outspend.status?.confirmed === true;
        if (!confirmed) {
          const st = await this.checkEsploraTxStatus(spendingTxid, [esplora]);
          confirmed = st.confirmed;
        }

        const verified = verifyBoltzReverseClaimTx({
          txHex: spendingHex,
          verifiedTree,
          utxo: {
            txid: lockupTxid,
            vout: lockupVout,
            amountSats: lockupAmountSats,
            scriptPubKeyHex: verifiedTree.scriptPubKeyHex,
          },
          expectedDestinationAddress: swap.destinationAddress,
        });
        if (verified.ok && verified.txid === spendingTxid) {
          return {
            kind: "our_claim",
            txid: verified.txid,
            txHex: spendingHex,
            payoutSats: verified.payoutSats,
            feeSats: verified.feeSats,
            confirmed,
          };
        }
        if (confirmed && /^(?:[0-9a-f]{2})+$/.test(spendingHex) && spendingHex.length <= CASHU_ONCHAIN_LIMITS.maxPayloadChars) {
          const decoded = decodeTx(hexToBytes(spendingHex));
          const computedTxid = bytesToHex(txHash(decoded).slice().reverse());
          const spendsLockup = decoded.inputs.some(
            (inp) => bytesToHex(inp.txid.slice().reverse()) === lockupTxid && inp.vout === lockupVout && inp.sequence < 0xffffffff,
          );
          if (computedTxid === spendingTxid && spendsLockup && decoded.lockTime >= verifiedTree.timeoutBlockHeight) {
            return { kind: "boltz_refund", txid: spendingTxid };
          }
        }
      } catch {
        // Try next Esplora.
      }
    }
    return undefined;
  }

  private async resolveClaimPayoutOnEsplora(
    swap: StoredOnchainSwap,
    txid: string,
    verifiedTree: VerifiedBoltzReverseSwapTree | undefined,
    esploraUrls: readonly string[],
  ): Promise<{ payoutSats: number; txHex?: string; feeSats?: number } | undefined> {
    if (txid === swap.txid && swap.payoutSats !== undefined) {
      return { payoutSats: swap.payoutSats, txHex: swap.claimTxHex, feeSats: swap.claimFeeSats };
    }
    if (!verifiedTree || !swap.lockupTxid || swap.lockupVout === undefined) {
      return swap.payoutSats !== undefined ? { payoutSats: swap.payoutSats } : undefined;
    }
    const lockupAmountSats = swap.lockupAmountSats ?? swap.expectedOnchainAmountSats;
    for (const esplora of esploraUrls) {
      try {
        const hexRes = await boundedFetch(this.fetcher, `${esplora}/tx/${txid}/hex`, {}, this.httpTimeoutMs);
        if (hexRes.status !== 200) continue;
        const rawHex = hexRes.body.trim().toLowerCase();
        const verified = verifyBoltzReverseClaimTx({
          txHex: rawHex,
          verifiedTree,
          utxo: {
            txid: swap.lockupTxid,
            vout: swap.lockupVout,
            amountSats: lockupAmountSats,
            scriptPubKeyHex: verifiedTree.scriptPubKeyHex,
          },
          expectedDestinationAddress: swap.destinationAddress,
        });
        if (verified.ok) {
          return { payoutSats: verified.payoutSats, txHex: rawHex, feeSats: verified.feeSats };
        }
      } catch {
        // Try next Esplora.
      }
    }
    return swap.payoutSats !== undefined ? { payoutSats: swap.payoutSats } : undefined;
  }

  private async finalizeBoltzClaimState(params: {
    swap: StoredOnchainSwap;
    txid: string;
    payoutSats: number;
    confirmed: boolean;
    claimTxHex?: string;
    claimFeeSats?: number;
    claimFeeRateSatPerVb?: number;
    claimTxids?: string[];
    actualCashuSpentSats?: number;
  }): Promise<StoredOnchainSwap> {
    const { swap } = params;
    let actualSpent = params.actualCashuSpentSats ?? swap.cashuSettledSpentSats;
    if (actualSpent === undefined) {
      const reconciled = await this.host
        .reconcileBoltzMelt({ mint: swap.mint, meltQuoteId: swap.meltQuoteId })
        .catch(() => ({ outcome: "pending" as const, actualSpentSats: undefined }));
      if (reconciled.actualSpentSats !== undefined) {
        actualSpent = reconciled.actualSpentSats;
      }
    }
    const nextState: CashuOnchainSwapState = params.confirmed ? "claimed" : "claim_pending";
    const effectiveSpent = actualSpent ?? swap.outlaySats;
    const totalFeeSats = Math.max(0, effectiveSpent - params.payoutSats);
    const now = Date.now();
    const mergedTxids = [
      ...new Set([...(swap.claimTxids ?? []), ...(swap.txid ? [swap.txid] : []), ...(params.claimTxids ?? []), params.txid]),
    ];
    const nextRecord: StoredOnchainSwap = {
      ...swap,
      state: nextState,
      txid: params.txid,
      payoutSats: params.payoutSats,
      ...(params.claimTxHex !== undefined ? { claimTxHex: params.claimTxHex } : {}),
      ...(params.claimFeeSats !== undefined ? { claimFeeSats: params.claimFeeSats } : {}),
      ...(params.claimFeeRateSatPerVb !== undefined ? { claimFeeRateSatPerVb: params.claimFeeRateSatPerVb } : {}),
      claimTxids: mergedTxids,
      totalCashuSats: effectiveSpent,
      totalFeeSats,
      ...(actualSpent !== undefined ? { cashuSettledSpentSats: actualSpent } : {}),
      error: undefined,
      updatedAt: now,
      ...(nextState === "claimed" ? { settledAt: swap.settledAt ?? now } : {}),
    };
    const tx: WalletTx = {
      id: `onchain-${swap.id}`,
      timestamp: nextRecord.settledAt ?? swap.settledAt ?? swap.createdAt,
      mint: swap.mint,
      kind: "onchain-out",
      amount: params.payoutSats,
      fee: totalFeeSats,
      quote: swap.meltQuoteId,
      txid: params.txid,
      ...(swap.note ? { note: swap.note } : {}),
    };
    const saved = await this.host.recordBoltzClaimed({
      swap: nextRecord,
      storageKey: swapStorageKey(swap.id),
      tx,
    });
    if (saved.state !== "claimed") {
      this.scheduleRecovery();
    }
    return saved;
  }

  private async buildAndBroadcastBoltzClaim(params: {
    swap: StoredOnchainSwap;
    verifiedTree: VerifiedBoltzReverseSwapTree;
    utxo: BoltzLockupUtxo;
    preimageHex: string;
    claimSecretKeyHex: string;
    tipHeight?: number;
    /** The lowest tip the servers answer (`fetchChainTips`): the claim's lock time when below the timeout block. */
    lockTimeHeight?: number;
    forceFeeRateSatPerVb?: number;
    meltPromise?: Promise<{ outcome: "paid" | "pending" | "unpaid"; actualSpentSats?: number; error?: unknown }>;
    getMeltActualSpentSats?: () => number | undefined;
  }): Promise<StoredOnchainSwap> {
    let { swap } = params;
    const preimageBytes = hexToBytes(params.preimageHex.toLowerCase());
    const claimSecretBytes = hexToBytes(params.claimSecretKeyHex.toLowerCase());
    const esploraUrls = await this.swapEsploras(swap);
    const hadAcceptedClaimPending = swap.state === "claim_pending" && Boolean(swap.txid);
    const hasExistingClaimForUtxo =
      Boolean(swap.txid) && swap.lockupTxid === params.utxo.txid && swap.lockupVout === params.utxo.vout;

    try {
      let claimTxHex = params.forceFeeRateSatPerVb === undefined ? swap.claimTxHex : undefined;
      let claimTxid = params.forceFeeRateSatPerVb === undefined ? swap.txid : undefined;
      let payoutSats = params.forceFeeRateSatPerVb === undefined ? swap.payoutSats : undefined;
      let claimFeeSats = params.forceFeeRateSatPerVb === undefined ? swap.claimFeeSats : undefined;
      const targetFeeRateSatPerVb =
        params.forceFeeRateSatPerVb ?? swap.claimFeeRateSatPerVb ?? swap.feeRateSatPerVb;

      if (
        claimTxHex &&
        claimTxid &&
        payoutSats !== undefined &&
        swap.lockupTxid === params.utxo.txid &&
        swap.lockupVout === params.utxo.vout
      ) {
        const recheck = verifyBoltzReverseClaimTx({
          txHex: claimTxHex,
          verifiedTree: params.verifiedTree,
          utxo: params.utxo,
          expectedDestinationAddress: swap.destinationAddress,
        });
        if (!recheck.ok) {
          claimTxHex = undefined;
          claimTxid = undefined;
        }
      } else {
        claimTxHex = undefined;
        claimTxid = undefined;
      }

      let nextClaimTxids = [...new Set([...(swap.claimTxids ?? []), ...(swap.txid ? [swap.txid] : [])])];

      if (!claimTxHex || !claimTxid || payoutSats === undefined) {
        if (
          params.tipHeight !== undefined &&
          params.tipHeight >= params.verifiedTree.timeoutBlockHeight &&
          !claimWentOut(swap)
        ) {
          throw new CashuOnchainSwapError(
            "timelock_too_close",
            `Current block height (${params.tipHeight}) reached swap timeoutBlockHeight (${params.verifiedTree.timeoutBlockHeight})`,
          );
        }
        const safeLockTime =
          params.lockTimeHeight !== undefined &&
          params.lockTimeHeight > 0 &&
          params.lockTimeHeight < params.verifiedTree.timeoutBlockHeight
            ? params.lockTimeHeight
            : 0;
        const built = buildBoltzReverseClaimTx({
          verifiedTree: params.verifiedTree,
          utxo: params.utxo,
          preimage: preimageBytes,
          claimSecretKey: claimSecretBytes,
          destinationAddress: swap.destinationAddress,
          feeRateSatPerVb: targetFeeRateSatPerVb,
          expectedOnchainAmountSats: swap.expectedOnchainAmountSats,
          currentBlockHeight: safeLockTime,
          enableRbf: true,
        });
        if (!built.ok) throw new CashuOnchainSwapError(built.code, built.reason);
        claimTxHex = built.claim.txHex;
        claimTxid = built.claim.txid;
        payoutSats = built.claim.payoutSats;
        claimFeeSats = built.claim.feeSats;
        nextClaimTxids = [...new Set([...nextClaimTxids, claimTxid])];

        if (hadAcceptedClaimPending || hasExistingClaimForUtxo) {
          // Never overwrite the already-signed `swap.txid` / `claim_pending` state BEFORE `tx2` is accepted:
          // if `tx1` just confirmed in a block, `tx2` will be rejected (`missingorspent`) and `tx1` stays authoritative.
          swap = await this.putStoredSwap({
            ...swap,
            claimTxids: nextClaimTxids,
            updatedAt: Date.now(),
          });
        } else {
          // First claim attempt: persist the signed claim tx BEFORE network broadcast so retries reuse the same txid.
          swap = await this.putStoredSwap({
            ...swap,
            state: "claiming",
            lockupTxid: params.utxo.txid,
            lockupVout: params.utxo.vout,
            lockupAmountSats: params.utxo.amountSats,
            claimTxHex,
            txid: claimTxid,
            claimTxids: nextClaimTxids,
            payoutSats,
            claimFeeSats,
            claimFeeRateSatPerVb: targetFeeRateSatPerVb,
            error: undefined,
            updatedAt: Date.now(),
          });
        }
      } else {
        nextClaimTxids = [...new Set([...nextClaimTxids, claimTxid])];
      }

      try {
        await this.broadcastRawClaimTx(claimTxHex, claimTxid, swap.boltzUrl, esploraUrls);
      } catch (broadcastErr) {
        // If an RBF replacement lost the race to an earlier claim tx (`tx1` just mined), check `swap.txid` + all `claimTxids`
        // and `/tx/{lockup}/outspend/{vout}` immediately so we transition straight to `claimed` on `tx1`!
        const orderedCandidates = [
          ...new Set([...(swap.txid ? [swap.txid] : []), ...nextClaimTxids.slice().reverse()]),
        ];
        for (const candidateId of orderedCandidates) {
          const st = await this.checkEsploraTxStatus(candidateId, esploraUrls);
          if (st.seen && st.confirmed) {
            const resolved = await this.resolveClaimPayoutOnEsplora(swap, candidateId, params.verifiedTree, esploraUrls);
            if (resolved) {
              return await this.finalizeBoltzClaimState({
                swap,
                txid: candidateId,
                payoutSats: resolved.payoutSats,
                confirmed: true,
                claimTxHex: resolved.txHex,
                claimFeeSats: resolved.feeSats,
                claimTxids: nextClaimTxids,
              });
            }
          }
        }
        const spent = await this.inspectSpentLockupOnEsplora(swap, params.verifiedTree, esploraUrls);
        if (spent?.kind === "our_claim") {
          return await this.finalizeBoltzClaimState({
            swap,
            txid: spent.txid,
            payoutSats: spent.payoutSats,
            confirmed: spent.confirmed,
            claimTxHex: spent.txHex,
            claimFeeSats: spent.feeSats,
            claimTxids: nextClaimTxids,
          });
        }
        if (hadAcceptedClaimPending) {
          return swap;
        }
        throw broadcastErr;
      }

      // Give the concurrent HODL melt a moment to settle now that Boltz has the preimage on-chain, or reconcile once.
      let actualCashuSpentSats = params.getMeltActualSpentSats?.() ?? swap.cashuSettledSpentSats;
      if (params.meltPromise && actualCashuSpentSats === undefined) {
        const settledMelt = await Promise.race([
          params.meltPromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        if (settledMelt && settledMelt.actualSpentSats !== undefined) {
          actualCashuSpentSats = settledMelt.actualSpentSats;
        }
      }

      const txStatus = await this.checkEsploraTxStatus(claimTxid, esploraUrls);
      return await this.finalizeBoltzClaimState({
        swap: {
          ...swap,
          lockupTxid: params.utxo.txid,
          lockupVout: params.utxo.vout,
          lockupAmountSats: params.utxo.amountSats,
        },
        txid: claimTxid,
        payoutSats,
        confirmed: txStatus.confirmed,
        claimTxHex,
        claimFeeSats,
        claimFeeRateSatPerVb: targetFeeRateSatPerVb,
        claimTxids: nextClaimTxids,
        actualCashuSpentSats,
      });
    } finally {
      zeroizeSwapSecret(preimageBytes);
      zeroizeSwapSecret(claimSecretBytes);
    }
  }

  private async broadcastRawClaimTx(
    txHex: string,
    expectedTxid: string,
    boltzUrl: string | undefined,
    esploraUrls: readonly string[],
  ): Promise<void> {
    const errors: string[] = [];
    const wantedTxid = expectedTxid.trim().toLowerCase();

    // Broadcast to independent Esplora endpoints FIRST so a rogue Boltz server cannot harvest `preimage`
    // without an on-chain/mempool-accepted claim transaction. Every server gets it: one that answers it took the claim
    // but keeps it to itself can't hold it back from the others' mempools.
    const accepted = await Promise.all(
      esploraUrls.map(async (esplora) => {
        try {
          const res = await boundedFetch(
            this.fetcher,
            `${esplora}/tx`,
            {
              method: "POST",
              headers: { "content-type": "text/plain" },
              body: txHex,
            },
            this.httpTimeoutMs,
          );
          const trimmed = res.body.trim().toLowerCase();
          if (res.status === 200 && trimmed === wantedTxid) return true;
          if (res.status === 400 && isAlreadyInChainOrMempool(res.body)) {
            const verified = await this.checkEsploraTxStatus(wantedTxid, [esplora]);
            if (verified.seen) return true;
          }
          errors.push(`Esplora (${new URL(esplora).host}) HTTP ${res.status}: ${cleanErrorMessage(res.body)}`);
        } catch (error) {
          errors.push(`Esplora (${new URL(esplora).host}): ${cleanErrorMessage(error)}`);
        }
        return false;
      }),
    );

    if (!accepted.includes(true)) {
      throw new CashuOnchainSwapError(
        "network_unreachable",
        `Claim transaction broadcast was not accepted by Esplora (${errors.join("; ") || "no Esplora endpoint answered"})`,
      );
    }

    // Optional secondary relay to Boltz ONLY after Esplora accepted the claim transaction.
    if (boltzUrl) {
      await boundedFetch(
        this.fetcher,
        `${boltzUrl}/v2/chain/BTC/transaction`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ hex: txHex }),
        },
        this.httpTimeoutMs,
      ).catch(() => {});
    }
  }

  /**
   * A transaction's status across `esploraUrls`: seen (or confirmed) only when two servers say so, or the one server
   * when there is only one, so a single server can't stop a claim's rebroadcast or end its watch. Not seen sends the
   * caller on to the lockup's own outputs, which a claim that is out still shows.
   */
  private async checkEsploraTxStatus(
    txid: string,
    esploraUrls: readonly string[],
  ): Promise<{ seen: boolean; confirmed: boolean; blockHeight?: number }> {
    const quorum = Math.min(2, esploraUrls.length);
    const answers = await Promise.all(
      esploraUrls.map(async (esplora) => {
        try {
          const res = await boundedFetch(this.fetcher, `${esplora}/tx/${txid}/status`, {}, 8_000);
          if (res.status !== 200) return undefined;
          const parsed = parseJsonSafe(res.body, "Esplora /tx/status") as {
            confirmed?: unknown;
            block_height?: unknown;
          };
          if (parsed?.confirmed === true) {
            const blockHeight =
              typeof parsed.block_height === "number" && Number.isSafeInteger(parsed.block_height)
                ? parsed.block_height
                : undefined;
            return { confirmed: true, blockHeight };
          }
          return parsed?.confirmed === false ? { confirmed: false, blockHeight: undefined } : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    const seen = answers.filter((a) => a !== undefined);
    const confirmed = seen.filter((a) => a.confirmed);
    if (quorum > 0 && confirmed.length >= quorum) {
      const blockHeight = confirmed.find((a) => a.blockHeight !== undefined)?.blockHeight;
      return { seen: true, confirmed: true, ...(blockHeight !== undefined ? { blockHeight } : {}) };
    }
    return { seen: quorum > 0 && seen.length >= quorum, confirmed: false };
  }

  /**
   * Crash & expiry recovery: runs automatically on wallet start and periodically while any non-terminal
   * `PendingOnchainSwap` exists in IndexedDB.
   * - Polls all candidate `claimTxids` until confirmed (`confirmed: true`), rebroadcasting on mempool eviction (`404`),
   *   verifying spent lockup outputs via `/tx/{lockup}/outspend/{vout}` + `verifyBoltzReverseClaimTx`, and RBF fee-bumping
   *   when `timeoutBlockHeight - currentTipHeight <= 18`.
   * - Rebuilds and broadcasts `buildBoltzReverseClaimTx` whenever an Esplora-verified unspent lockup UTXO is found
   *   at `lockupAddress` before `timeoutBlockHeight`.
   * - Reconciles expired/failed swaps with `CashuWallet` so `UNSPENT` Cashu proofs are automatically unreserved.
   * - Wipes sealed secrets from storage only once terminal (`claimed`, `refunded`, `failed`).
   */
  async recoverPendingOnchainSwaps(params?: {
    network?: WalletNetwork;
    /** Only the withdrawals of these mints (a mint's removal waits for its own, not for every mint's). */
    mints?: readonly string[];
  }): Promise<PendingOnchainSwapView[]> {
    return this.recoveryPass(params, true);
  }

  /** The recovery timer's pass: asks only the withdrawals whose own pace is due (see `recoveryPace`). */
  private recoverDueOnchainSwaps(): Promise<PendingOnchainSwapView[]> {
    return this.recoveryPass(undefined, false);
  }

  /**
   * One recovery pass. `everyOne`: an app start, or a caller asking now (the wallet's check, a mint's removal), asks
   * every stored withdrawal whatever its pace. Each asked withdrawal's next timer ask is due at the recovery interval
   * when the pass moved it, else twice as late as the last one, up to `RECOVERY_BACKOFF_CAP_MS`; the timer is set for
   * the earliest one.
   */
  private async recoveryPass(
    params: { network?: WalletNetwork; mints?: readonly string[] } | undefined,
    everyOne: boolean,
  ): Promise<PendingOnchainSwapView[]> {
    const stored = await this.readAllStoredSwaps();
    const open = stored.filter((s) => !isTerminalOnchainSwapState(s.state));
    const openIds = new Set(open.map((s) => s.id));
    this.recoveryPace.keepOnly(openIds);
    for (const id of this.recoveryMarks.keys()) if (!openIds.has(id)) this.recoveryMarks.delete(id);
    for (const id of this.unconfirmedLockups) if (!openIds.has(id)) this.unconfirmedLockups.delete(id);
    for (const id of this.unconfirmedClaims.keys()) if (!openIds.has(id)) this.unconfirmedClaims.delete(id);
    const wantedMints = params?.mints ? new Set(params.mints) : undefined;
    const pending = open.filter(
      (s) => (!params?.network || s.network === params.network) && (!wantedMints || wantedMints.has(s.mint)),
    );
    const rowMark = (s: StoredOnchainSwap) => `${s.state}|${s.updatedAt}`;
    let nextAt = Number.POSITIVE_INFINITY;

    const recoverOne = async (swap: StoredOnchainSwap): Promise<void> => {
      if (this.activeSwaps.has(swap.id)) {
        nextAt = Math.min(nextAt, Date.now() + this.recoveryIntervalMs);
        return;
      }
      const mark = rowMark(swap);
      // Changed since the last pass (a watch, a background settle): asked at once.
      if (this.recoveryMarks.get(swap.id) !== mark) this.recoveryPace.forget(swap.id);
      if (!everyOne && !this.recoveryPace.due(swap.id, Date.now())) {
        nextAt = Math.min(nextAt, this.recoveryPace.at(swap.id, Date.now()));
        return;
      }
      let updated: StoredOnchainSwap | null;
      try {
        updated =
          swap.route === "nut05_onchain"
            ? await this.recoverSingleNut05Swap(swap)
            : await this.recoverSingleBoltzSwap(swap);
      } catch {
        updated = null;
      }
      if (updated && isTerminalOnchainSwapState(updated.state)) {
        this.recoveryPace.forget(swap.id);
        this.recoveryMarks.delete(swap.id);
        return;
      }
      const after = updated ? rowMark(updated) : mark;
      // A lockup seen but not yet mined: asked at least every minute, so the claim follows its first confirmation. A
      // claim waiting in the mempool: asked at a pace counted in its chain's blocks, so its fee bump near the timeout
      // block runs early in that window and at every block inside it.
      const lockupCap = this.unconfirmedLockups.has(swap.id) ? LOCKUP_CONFIRMATION_PACE_CAP_MS : Infinity;
      const claimCap = this.unconfirmedClaims.has(swap.id)
        ? claimInMempoolPaceCapMs(swap.bitcoinNetwork, this.unconfirmedClaims.get(swap.id))
        : Infinity;
      const paceCap = Math.min(lockupCap, claimCap);
      this.recoveryPace.missed(
        swap.id,
        Date.now(),
        after !== mark,
        paceCap === Infinity ? undefined : Math.max(this.recoveryIntervalMs, paceCap),
      );
      this.recoveryMarks.set(swap.id, after);
      nextAt = Math.min(nextAt, this.recoveryPace.at(swap.id, Date.now()));
    };

    // One mint that hangs (up to 20 s an ask) holds up only its own withdrawals: a mint's NUT-05 withdrawals are asked
    // one after another, in stored order, while other mints' lines and each Boltz withdrawal (it waits on its own swap
    // at Boltz and on Esplora) run beside them.
    const lines = new Map<string, StoredOnchainSwap[]>();
    for (const swap of pending) {
      const line = swap.route === "nut05_onchain" ? `mint ${swap.mint}` : `boltz ${swap.id}`;
      const queued = lines.get(line);
      if (queued) queued.push(swap);
      else lines.set(line, [swap]);
    }
    await Promise.allSettled(
      [...lines.values()].map(async (line) => {
        for (const swap of line) await recoverOne(swap);
      }),
    );

    if (nextAt !== Number.POSITIVE_INFINITY && !this.stopped) {
      this.scheduleRecovery(nextAt - Date.now());
    }
    return this.listPendingOnchainSwaps({ network: params?.network, includeTerminal: true });
  }

  private async recoverSingleNut05Swap(
    swap: StoredOnchainSwap,
    fallbackError?: string,
    forceUnpaid = false,
  ): Promise<StoredOnchainSwap | null> {
    const secretPayload = (await this.openSwapSecrets(swap)) as SealedNut05Secrets | undefined;
    const secrets = secretPayload?.secrets ?? [];
    const outputs = secretPayload?.outputs ?? [];

    const res = await boundedFetch(
      this.fetcher,
      `${swap.mint}/v1/melt/quote/onchain/${encodeURIComponent(swap.meltQuoteId)}`,
      {},
      this.httpTimeoutMs,
    );
    if (res.status !== 200) return swap;

    const rawBody = parseJsonSafe(res.body, "Mint GET /v1/melt/quote/onchain") as Record<string, unknown>;
    const parsed = parseCashuMeltQuoteOnchainResponse(rawBody, {
      address: swap.destinationAddress,
      amountSats: swap.invoiceAmountSats,
      walletMode: swap.network,
      bitcoinNetwork: swap.bitcoinNetwork,
    });
    if (!parsed.ok) return swap;

    if (parsed.quote.state === "PAID") {
      const changeSigs = Array.isArray(rawBody.change) ? (rawBody.change as SerializedBlindedSignature[]) : [];
      return this.host.settleNut05MeltPaid({
        mint: swap.mint,
        swap,
        storageKey: swapStorageKey(swap.id),
        secrets,
        serializedOutputs: outputs,
        changeSignatures: changeSigs,
        txid: parsed.quote.txid,
      });
    }

    // UNPAID is final once no request of this melt can reach the mint any more (`settleNut05MeltUnpaid` waits for that
    // on this device's own running time), as a Lightning payment's is: never by the quote's expiry against the device
    // clock, which held the sats a day longer on a clock a day behind the mint's, and let them go after a step forward
    // while the request could still land.
    if (parsed.quote.state === "UNPAID") {
      return this.host.settleNut05MeltUnpaid({
        mint: swap.mint,
        swap,
        storageKey: swapStorageKey(swap.id),
        secrets,
        error: fallbackError ?? "On-chain melt quote unpaid at the mint",
        forceUnpaid,
      });
    }
    return swap;
  }

  private async recoverSingleBoltzSwap(swap: StoredOnchainSwap): Promise<StoredOnchainSwap> {
    this.unconfirmedClaims.delete(swap.id);
    const esploraUrls = await this.swapEsploras(swap);

    const hasTreeMetadata =
      Boolean(swap.swapTree) &&
      Boolean(swap.lockupAddress) &&
      Boolean(swap.refundPublicKeyHex) &&
      Boolean(swap.claimPublicKeyHex) &&
      Boolean(swap.preimageHashHex) &&
      swap.timeoutBlockHeight !== undefined;

    const verifiedTreeRes = hasTreeMetadata
      ? verifyBoltzReverseSwapTree({
          swapTree: swap.swapTree!,
          lockupAddress: swap.lockupAddress!,
          refundPublicKey: swap.refundPublicKeyHex!,
          claimPublicKey: swap.claimPublicKeyHex!,
          expectedPreimageHash: swap.preimageHashHex!,
          timeoutBlockHeight: swap.timeoutBlockHeight!,
          bitcoinNetwork: swap.bitcoinNetwork,
          walletMode: swap.network,
        })
      : undefined;
    const verifiedTree = verifiedTreeRes?.ok ? verifiedTreeRes.tree : undefined;

    // 1. Check status across ALL signed candidate `claimTxids` (`claiming` or `claim_pending`), checking `swap.txid` first.
    const candidateClaimTxids = [
      ...new Set([...(swap.txid ? [swap.txid] : []), ...(swap.claimTxids ?? []).slice().reverse()]),
    ];
    if (candidateClaimTxids.length > 0) {
      let seenUnconfirmedTxid: string | undefined;
      for (const candidateId of candidateClaimTxids) {
        const txStatus = await this.checkEsploraTxStatus(candidateId, esploraUrls);
        if (txStatus.seen && txStatus.confirmed) {
          const resolved = await this.resolveClaimPayoutOnEsplora(swap, candidateId, verifiedTree, esploraUrls);
          if (resolved) {
            return this.finalizeBoltzClaimState({
              swap,
              txid: candidateId,
              payoutSats: resolved.payoutSats,
              confirmed: true,
              claimTxHex: resolved.txHex,
              claimFeeSats: resolved.feeSats,
              claimTxids: candidateClaimTxids,
            });
          }
        }
        if (txStatus.seen && !txStatus.confirmed && !seenUnconfirmedTxid) {
          seenUnconfirmedTxid = candidateId;
        }
      }

      if (seenUnconfirmedTxid) {
        // Unconfirmed in mempool: ensure state is `claim_pending` and fee-bump via RBF if approaching timeoutBlockHeight.
        if (swap.state !== "claim_pending" || swap.txid !== seenUnconfirmedTxid) {
          swap = await this.putStoredSwap({
            ...swap,
            state: "claim_pending",
            txid: seenUnconfirmedTxid,
            claimTxids: candidateClaimTxids,
            error: undefined,
            updatedAt: Date.now(),
          });
          this.host.notifyChanged();
        }
        const tips = await this.fetchChainTips(esploraUrls);
        const tipHeight = tips?.highest;
        this.unconfirmedClaims.set(
          swap.id,
          tipHeight !== undefined && swap.timeoutBlockHeight !== undefined ? swap.timeoutBlockHeight - tipHeight : undefined,
        );
        if (
          verifiedTree &&
          tipHeight !== undefined &&
          swap.timeoutBlockHeight !== undefined &&
          // Past the timeout block too: Boltz's refund now races this claim, whose preimage is out.
          swap.timeoutBlockHeight - tipHeight <= URGENT_RBF_HEADROOM_BLOCKS &&
          swap.lockupTxid &&
          swap.lockupVout !== undefined &&
          swap.lockupAmountSats !== undefined
        ) {
          const secretPayload = (await this.openSwapSecrets(swap).catch(() => undefined)) as SealedBoltzSecrets | undefined;
          const bumpedRate = this.computeRbfBumpedFeeRate(swap, verifiedTree, swap.lockupAmountSats);
          if (secretPayload?.kind === "boltz" && bumpedRate !== undefined) {
            return this.buildAndBroadcastBoltzClaim({
              swap,
              verifiedTree,
              utxo: {
                txid: swap.lockupTxid,
                vout: swap.lockupVout,
                amountSats: swap.lockupAmountSats,
                scriptPubKeyHex: verifiedTree.scriptPubKeyHex,
              },
              preimageHex: secretPayload.preimageHex,
              claimSecretKeyHex: secretPayload.claimSecretKeyHex,
              tipHeight,
              lockTimeHeight: tips?.lowest,
              forceFeeRateSatPerVb: bumpedRate,
            });
          }
        }
        return swap;
      }
      // None of `candidateClaimTxids` returned `/tx/{id}/status` 200: either evicted from mempool (`404`) or
      // replaced/spent on-chain -> fall through to inspect `/address/{lockupAddress}/utxo` and `/tx/{lockup}/outspend/{vout}`!
    }

    if (!verifiedTree || swap.timeoutBlockHeight === undefined) {
      return swap;
    }

    const inspected = await this.inspectBoltzLockup(swap, verifiedTree);

    if (inspected.utxo) {
      const secretPayload = (await this.openSwapSecrets(swap).catch(() => undefined)) as SealedBoltzSecrets | undefined;
      // Past the timeout block a claim is sent only when the preimage is already out (the melt paid): the claim racing
      // Boltz's refund is then the only way to the coins. Otherwise the preimage stays in.
      if (
        secretPayload?.kind === "boltz" &&
        (inspected.tipHeight === undefined || inspected.tipHeight < swap.timeoutBlockHeight || claimWentOut(swap))
      ) {
        const urgentRbfRate =
          inspected.tipHeight !== undefined &&
          swap.timeoutBlockHeight - inspected.tipHeight <= URGENT_RBF_HEADROOM_BLOCKS
            ? this.computeRbfBumpedFeeRate(swap, verifiedTree, inspected.utxo.amountSats)
            : undefined;
        return this.buildAndBroadcastBoltzClaim({
          swap,
          verifiedTree,
          utxo: inspected.utxo,
          preimageHex: secretPayload.preimageHex,
          claimSecretKeyHex: secretPayload.claimSecretKeyHex,
          tipHeight: inspected.tipHeight,
          lockTimeHeight: inspected.lockTimeHeight,
          ...(urgentRbfRate !== undefined ? { forceFeeRateSatPerVb: urgentRbfRate } : {}),
        });
      }
    }

    // Check `/tx/{lockupTxid}/outspend/{lockupVout}` via `verifyBoltzReverseClaimTx` so our mined claim is
    // ALWAYS distinguished from Boltz's post-timeout refund even if an unseen/older claim tx spent the lockup output.
    const spentLockup = await this.inspectSpentLockupOnEsplora(swap, verifiedTree, esploraUrls);
    if (spentLockup?.kind === "our_claim") {
      return this.finalizeBoltzClaimState({
        swap,
        txid: spentLockup.txid,
        payoutSats: spentLockup.payoutSats,
        confirmed: spentLockup.confirmed,
        claimTxHex: spentLockup.txHex,
        claimFeeSats: spentLockup.feeSats,
      });
    }
    if (spentLockup?.kind === "boltz_refund") {
      await this.host
        .reconcileBoltzMelt({ mint: swap.mint, meltQuoteId: swap.meltQuoteId, forceAnswered: true })
        .catch(() => {});
      const refunded = await this.putStoredSwap({
        ...swap,
        state: "refunded",
        error: `Boltz refunded lockup output on-chain (${spentLockup.txid})`,
        updatedAt: Date.now(),
        settledAt: Date.now(),
      });
      this.host.notifyChanged();
      return refunded;
    }

    // Never mark a swap that already reached `claim_pending` / `claiming` as failed without timeout expiry.
    if (
      (swap.state === "claim_pending" || swap.state === "claiming") &&
      (inspected.tipHeight === undefined || inspected.tipHeight < swap.timeoutBlockHeight)
    ) {
      return swap;
    }

    // A lockup out but not yet mined: Boltz holds the Lightning payment until the claim shows the preimage, so the melt
    // is pending by construction and the mint has nothing to tell yet (the wallet's own melt poll still asks it).
    if (this.unconfirmedLockups.has(swap.id) && !inspected.terminalFailure) {
      return swap;
    }

    // Check if the swap expired or failed without an active claim, and reconcile Cashu proofs with the mint.
    const forceAnswered = Boolean(inspected.terminalFailure);
    const reconciled = await this.host.reconcileBoltzMelt({
      mint: swap.mint,
      meltQuoteId: swap.meltQuoteId,
      forceAnswered,
    });

    if (reconciled.outcome === "unpaid" || (reconciled.outcome === "gone" && inspected.terminalFailure)) {
      const timedOutRefund =
        inspected.tipHeight !== undefined &&
        swap.timeoutBlockHeight !== undefined &&
        inspected.tipHeight >= swap.timeoutBlockHeight &&
        Boolean(swap.lockupTxid);
      const nextState: CashuOnchainSwapState = timedOutRefund ? "refunded" : "failed";
      const updated = await this.putStoredSwap({
        ...swap,
        state: nextState,
        error: inspected.terminalFailure ?? "Cashu melt remained unpaid and proofs were reclaimed",
        updatedAt: Date.now(),
        settledAt: Date.now(),
      });
      this.host.notifyChanged();
      return updated;
    }

    return swap;
  }

  /**
   * Called by `CashuWallet` when a background `pollMelts` pass settles a `PendingMelt` carrying `onchainSwapId`
   * after the claim transaction already broadcast, keeping total fee accounting exact once NUT-08 change arrives
   * without wiping `sealedSecrets` while `claim_pending`.
   */
  async onBoltzMeltSettledInBackground(swapId: string, paid: boolean, actualSpentSats?: number): Promise<void> {
    const inFlight = this.activeSwaps.get(swapId);
    if (inFlight) {
      await inFlight.catch(() => {});
    }
    let swap = await this.readStoredSwap(swapId);
    if (!swap) return;
    if (paid && actualSpentSats !== undefined) {
      if ((swap.state === "claim_pending" || swap.state === "claimed") && swap.payoutSats !== undefined && swap.txid) {
        if (swap.cashuSettledSpentSats === actualSpentSats) return;
        const fee = Math.max(0, actualSpentSats - swap.payoutSats);
        const updated: StoredOnchainSwap = {
          ...swap,
          totalCashuSats: actualSpentSats,
          totalFeeSats: fee,
          cashuSettledSpentSats: actualSpentSats,
          updatedAt: Date.now(),
        };
        await this.host.recordBoltzClaimed({
          swap: updated,
          storageKey: swapStorageKey(swap.id),
          tx: {
            id: `onchain-${swap.id}`,
            timestamp: swap.settledAt ?? swap.createdAt,
            mint: swap.mint,
            kind: "onchain-out",
            amount: swap.payoutSats,
            fee,
            quote: swap.meltQuoteId,
            txid: swap.txid,
            ...(swap.note ? { note: swap.note } : {}),
          },
        });
        return;
      }
      if (!isTerminalOnchainSwapState(swap.state) && swap.cashuSettledSpentSats !== actualSpentSats) {
        swap = await this.readStoredSwap(swapId);
        if (!swap || isTerminalOnchainSwapState(swap.state)) return;
        await this.putStoredSwap({
          ...swap,
          cashuSettledSpentSats: actualSpentSats,
          updatedAt: Date.now(),
        });
      }
      return;
    }
    if (
      !paid &&
      swap.state === "melting" &&
      !swap.lockupTxid &&
      !swap.txid
    ) {
      await this.putStoredSwap({
        ...swap,
        state: "failed",
        error: swap.error ?? "Cashu Lightning melt ended unpaid",
        updatedAt: Date.now(),
        settledAt: Date.now(),
      });
      this.host.notifyChanged();
    }
  }
}
