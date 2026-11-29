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
import type { StoredProof, WalletTx } from "../shared/types";

export type CashuOnchainRoute = "nut05_onchain" | "boltz_reverse_swap";

export type CashuOnchainSwapState =
  | "melting"
  | "lockup_seen"
  | "claiming"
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

export class CashuOnchainSwapError extends Error {
  readonly cause?: unknown;

  constructor(
    readonly code: CashuOnchainErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = "CashuOnchainSwapError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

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
  claimFeeSats?: number;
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
    parsedQuote: ParsedCashuMeltQuoteOnchain;
    feeIndex: number;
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
    meltQuote: MeltQuoteBolt11Response;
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

const SWAP_PREFIX = "cashuOnchainSwap-";
export const swapStorageKey = (id: string): string => `${SWAP_PREFIX}${id}`;
const swapRange = (): IDBKeyRange | undefined =>
  typeof IDBKeyRange !== "undefined" ? IDBKeyRange.bound(SWAP_PREFIX, `${SWAP_PREFIX}\uffff`) : undefined;
const secretPlace = (id: string) => ({ store: STORES.settings, key: swapStorageKey(id), field: "secrets" }) as const;

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_WATCH_TIMEOUT_MS = 120_000;
const DEFAULT_RECOVERY_INTERVAL_MS = 30_000;
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
const MAX_HTTP_RESPONSE_CHARS = 256 * 1024;
const MELT_ONCHAIN_HTTP_TIMEOUT_MS = 120_000;

const DEFAULT_BOLTZ_URLS: Record<BitcoinNetwork, string> = {
  bitcoin: "https://api.boltz.exchange",
  mutinynet: "https://api.boltz.mutinynet.com",
  signet: "https://api.boltz.mutinynet.com",
  testnet: "https://api.testnet.boltz.exchange",
  regtest: "http://127.0.0.1:9001",
};

const DEFAULT_ESPLORA_URLS: Record<BitcoinNetwork, readonly string[]> = {
  bitcoin: ["https://blockstream.info/api", "https://mempool.space/api"],
  mutinynet: ["https://mutinynet.com/api"],
  signet: ["https://blockstream.info/signet/api", "https://mempool.space/signet/api"],
  testnet: ["https://mempool.space/testnet4/api"],
  regtest: ["http://127.0.0.1:47002"],
};

const TERMINAL_STATES: ReadonlySet<CashuOnchainSwapState> = new Set(["claimed", "refunded", "failed"]);

export function isTerminalOnchainSwapState(state: CashuOnchainSwapState): boolean {
  return TERMINAL_STATES.has(state);
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function normalizeServiceUrl(raw: string, label: string, walletMode: WalletNetwork): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim().replace(/\/+$/, ""));
  } catch {
    throw new CashuOnchainSwapError("invalid_input", `${label} is not a valid URL`);
  }
  if (parsed.username || parsed.password) {
    throw new CashuOnchainSwapError("invalid_input", `Do not include credentials in ${label}`);
  }
  const allowLocalHttp = walletMode === "testnet" && parsed.protocol === "http:" && isLocalHostname(parsed.hostname);
  if (parsed.protocol !== "https:" && !allowLocalHttp) {
    throw new CashuOnchainSwapError(
      "invalid_input",
      walletMode === "mainnet"
        ? `${label} on Mainnet must use https://`
        : `${label} must use https:// (or http:// on localhost for Testnet/Regtest)`,
    );
  }
  if (walletMode === "testnet" && parsed.hostname === "api.boltz.exchange") {
    throw new CashuOnchainSwapError("network_mismatch", "Refusing to contact Mainnet Boltz endpoint in Testnet mode");
  }
  if (
    walletMode === "mainnet" &&
    (parsed.hostname.includes("mutinynet") || parsed.hostname.includes("testnet") || isLocalHostname(parsed.hostname))
  ) {
    throw new CashuOnchainSwapError("network_mismatch", "Refusing to contact Testnet/local endpoint in Mainnet mode");
  }
  return parsed.href.replace(/\/+$/, "");
}

function toSwapView(swap: StoredOnchainSwap): PendingOnchainSwapView {
  return {
    id: swap.id,
    route: swap.route,
    state: swap.state,
    network: swap.network,
    bitcoinNetwork: swap.bitcoinNetwork,
    mint: swap.mint,
    destinationAddress: swap.destinationAddress,
    destinationSource: swap.destinationSource,
    invoiceAmountSats: swap.invoiceAmountSats,
    expectedOnchainAmountSats: swap.expectedOnchainAmountSats,
    ...(swap.payoutSats !== undefined ? { payoutSats: swap.payoutSats } : {}),
    totalCashuSats: swap.totalCashuSats,
    ...(swap.totalFeeSats !== undefined ? { totalFeeSats: swap.totalFeeSats } : {}),
    feeRateSatPerVb: swap.feeRateSatPerVb,
    meltQuoteId: swap.meltQuoteId,
    ...(swap.lockupAddress !== undefined ? { lockupAddress: swap.lockupAddress } : {}),
    ...(swap.timeoutBlockHeight !== undefined ? { timeoutBlockHeight: swap.timeoutBlockHeight } : {}),
    ...(swap.lockupTxid !== undefined ? { lockupTxid: swap.lockupTxid } : {}),
    ...(swap.lockupVout !== undefined ? { lockupVout: swap.lockupVout } : {}),
    ...(swap.txid !== undefined ? { txid: swap.txid } : {}),
    ...(swap.note !== undefined ? { note: swap.note } : {}),
    ...(swap.error !== undefined ? { error: swap.error } : {}),
    createdAt: swap.createdAt,
    updatedAt: swap.updatedAt,
    ...(swap.settledAt !== undefined ? { settledAt: swap.settledAt } : {}),
  };
}

function cleanErrorMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.replace(/[\r\n\t]+/g, " ").trim().slice(0, 240) || "Swap failed";
}

function isAlreadyInChainOrMempool(body: string): boolean {
  return /already[ -](in|known)|txn-already-known|outputs already in utxo set|transaction already in block chain|-27\b/i.test(
    body,
  );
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
  private readonly activeSwaps = new Map<string, Promise<StoredOnchainSwap>>();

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

  private get httpTimeoutMs(): number {
    return this.options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  }

  get running(): boolean {
    return this.activeSwaps.size > 0;
  }

  start(): void {
    this.stopped = false;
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

  private scheduleRecovery(delayMs = this.recoveryIntervalMs): void {
    if (this.stopped || this.recoveryTimer) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (!this.stopped) void this.recoverPendingOnchainSwaps().catch(() => {});
    }, Math.max(50, delayMs));
  }

  async listPendingOnchainSwaps(params?: {
    network?: WalletNetwork;
    includeTerminal?: boolean;
  }): Promise<PendingOnchainSwapView[]> {
    const all = await this.readAllStoredSwaps();
    const includeTerminal = params?.includeTerminal === true;
    return all
      .filter((s) => (!params?.network || s.network === params.network) && (includeTerminal || !isTerminalOnchainSwapState(s.state)))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .map(toSwapView);
  }

  async hasActiveSwapsAtMints(mints: readonly string[]): Promise<boolean> {
    const wanted = new Set(mints);
    const all = await this.readAllStoredSwaps();
    return all.some((s) => wanted.has(s.mint) && !isTerminalOnchainSwapState(s.state));
  }

  private async readAllStoredSwaps(): Promise<StoredOnchainSwap[]> {
    const s = await store(STORES.settings, "readonly");
    const range = swapRange();
    const rows = await wrap<unknown[]>(range ? s.getAll(range) : s.getAll());
    return rows.filter(
      (row): row is StoredOnchainSwap =>
        !!row &&
        typeof row === "object" &&
        typeof (row as StoredOnchainSwap).id === "string" &&
        ((row as StoredOnchainSwap).route === "nut05_onchain" || (row as StoredOnchainSwap).route === "boltz_reverse_swap") &&
        typeof (row as StoredOnchainSwap).mint === "string",
    );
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
    boltzUrl: string;
    esploraUrls: string[];
  }> {
    const rawDest = params.destination?.trim();
    const useBdk = !rawDest || rawDest.toLowerCase() === "bdk";
    const configuredCtx = this.options.configuredChainContext?.(params.network);
    let resolvedAddress: string;
    let destinationSource: CashuOnchainDestinationSource;
    let hintedBitcoinNetwork: BitcoinNetwork | undefined = params.bitcoinNetwork ?? configuredCtx?.bitcoinNetwork;
    let bdkEsploras: readonly string[] = configuredCtx?.esploraUrls ?? [];

    if (useBdk) {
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
          : "signet";
    const finalBitcoinNetwork: BitcoinNetwork = hintedBitcoinNetwork ?? inferredNetwork;

    const validated = validateCashuOnchainDestination(resolvedAddress, params.network, finalBitcoinNetwork);
    if (!validated.ok) throw new CashuOnchainSwapError(validated.code, validated.reason);

    const boltzUrl = normalizeServiceUrl(
      params.boltzUrl ?? DEFAULT_BOLTZ_URLS[finalBitcoinNetwork],
      "Boltz API URL",
      params.network,
    );

    const candidateEsploras = params.esploraUrls?.length
      ? [...params.esploraUrls]
      : [...bdkEsploras, ...DEFAULT_ESPLORA_URLS[finalBitcoinNetwork]];
    const esploraUrls = [...new Set(candidateEsploras.map((u) => normalizeServiceUrl(u, "Esplora URL", params.network)))];

    return {
      destination: validated.destination,
      destinationSource,
      bitcoinNetwork: finalBitcoinNetwork,
      boltzUrl,
      esploraUrls,
    };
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
    boltzUrl: string,
    esploraUrls: readonly string[],
  ): Promise<number> {
    if (requestedFeeRate !== undefined) {
      if (typeof requestedFeeRate !== "number" || !Number.isFinite(requestedFeeRate) || requestedFeeRate < 1 || requestedFeeRate > 5_000) {
        throw new CashuOnchainSwapError("invalid_input", "feeRateSatPerVb must be between 1 and 5000 sat/vB");
      }
      return requestedFeeRate;
    }
    for (const esplora of esploraUrls) {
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
    return 2;
  }

  private async fetchCurrentBlockHeight(boltzUrl: string | undefined, esploraUrls: readonly string[]): Promise<number | undefined> {
    for (const esplora of esploraUrls) {
      try {
        const res = await boundedFetch(this.fetcher, `${esplora}/blocks/tip/height`, {}, 6_000);
        if (res.status === 200) {
          const height = Number(res.body.trim());
          if (Number.isSafeInteger(height) && height >= 0) return height;
        }
      } catch {
        // Try next source.
      }
    }
    if (boltzUrl) {
      try {
        const res = await boundedFetch(this.fetcher, `${boltzUrl}/v2/chain/BTC/heights`, {}, 6_000);
        if (res.status === 200) {
          const parsed = JSON.parse(res.body) as { BTC?: unknown };
          if (typeof parsed?.BTC === "number" && Number.isSafeInteger(parsed.BTC) && parsed.BTC >= 0) {
            return parsed.BTC;
          }
        }
      } catch {
        // Unknown height.
      }
    }
    return undefined;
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
    requestedRoute?: CashuOnchainRoute,
  ): boolean {
    if (requestedRoute === "boltz_reverse_swap") return false;
    const info = wallet.getMintInfo() as unknown as { cache?: unknown };
    const rawInfo = info?.cache ?? info;
    const support = detectMintOnchainMeltSupport(rawInfo, "sat");
    if (!support.supported) {
      if (requestedRoute === "nut05_onchain") {
        throw new CashuOnchainSwapError("unsupported_onchain_melt", "Selected Cashu mint does not advertise NUT-05 method=onchain");
      }
      return false;
    }
    if (support.minAmountSats !== null && amountSats < support.minAmountSats) {
      if (requestedRoute === "nut05_onchain") {
        throw new CashuOnchainSwapError(
          "amount_below_minimum",
          `Amount (${amountSats} sats) is below mint on-chain minimum (${support.minAmountSats} sats)`,
        );
      }
      return false;
    }
    if (support.maxAmountSats !== null && amountSats > support.maxAmountSats) {
      if (requestedRoute === "nut05_onchain") {
        throw new CashuOnchainSwapError(
          "amount_above_maximum",
          `Amount (${amountSats} sats) exceeds mint on-chain maximum (${support.maxAmountSats} sats)`,
        );
      }
      return false;
    }
    return true;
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
    const reqRes = buildCashuMeltQuoteOnchainRequest({
      amountSats: params.amountSats,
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
      amountSats: params.amountSats,
      walletMode: params.network,
      bitcoinNetwork: params.bitcoinNetwork,
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (!parsedRes.ok) throw new CashuOnchainSwapError(parsedRes.code, parsedRes.reason);
    const parsedQuote = parsedRes.quote;
    const feeIndex = parsedQuote.selectedFeeIndex ?? parsedQuote.feeOptions[0]?.feeIndex ?? 0;

    const proofs = await this.host.freeProofsAt(params.mint);
    const neededBeforeInputFee = parsedQuote.amountSats + parsedQuote.feeReserveSats;
    const estimatedOutlay = await this.host.estimateOutlay(params.mint, params.wallet, proofs, neededBeforeInputFee);
    const keysetInputFeeSats = estimatedOutlay !== undefined ? Math.max(0, estimatedOutlay - neededBeforeInputFee) : 0;

    const calc = calculateCashuL1WithdrawalQuote({
      route: "nut05_onchain",
      ...(params.amountMode === "send"
        ? { sendCashuSats: params.amountSats + parsedQuote.feeReserveSats + keysetInputFeeSats }
        : { receiveOnchainSats: parsedQuote.amountSats }),
      mintFeeReserveSats: parsedQuote.feeReserveSats,
      keysetInputFeeSats,
    });
    if (!calc.ok) throw new CashuOnchainSwapError(calc.code, calc.reason);

    return {
      parsedQuote,
      feeIndex,
      withdrawalQuote: calc.quote,
    };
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
    const feeRateSatPerVb = await this.estimateFeeRate(request.feeRateSatPerVb, boltzUrl, esploraUrls);

    let lastError: unknown;
    let cachedPair: BoltzReversePairInfo | undefined;

    for (const mint of mints) {
      try {
        const wallet = await this.host.loadMintWallet(mint);
        const proofs = await this.host.freeProofsAt(mint);
        const freeBalance = proofs.reduce((sum, p) => sum + p.amount, 0);

        if (this.canUseMintNut05Onchain(wallet, request.amountSats, request.route)) {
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
            lastError = new CashuOnchainSwapError(
              "insufficient_funds",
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

        cachedPair ??= await this.fetchBoltzPairInfo(boltzUrl);
        const claimVsize = estimateBoltzReverseClaimVsize(destination.scriptPubKey.length);
        const claimMinerFeeSats = Math.ceil(claimVsize * feeRateSatPerVb);
        const calc = calculateCashuL1WithdrawalQuote({
          route: "boltz_reverse_swap",
          ...(amountMode === "send"
            ? { sendCashuSats: request.amountSats }
            : { receiveOnchainSats: request.amountSats }),
          pair: cachedPair,
          claimMinerFeeSats,
        });
        if (!calc.ok) throw new CashuOnchainSwapError(calc.code, calc.reason);
        if (freeBalance < calc.quote.totalCashuSats && mints.length > 1) {
          lastError = new CashuOnchainSwapError(
            "insufficient_funds",
            `Need ${calc.quote.totalCashuSats} sats at ${new URL(mint).host}, have ${freeBalance} sats`,
          );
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
          quote: calc.quote,
          summary: formatCashuL1WithdrawalSummary(calc.quote, destination.address),
          boltzUrl,
          boltzPairHash: cachedPair.pairHash,
          requiresConfirmation: network === "mainnet",
        };
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new CashuOnchainSwapError("swap_failed", "Unable to quote Cashu to Bitcoin Layer 1 withdrawal");
  }

  async withdrawCashuToOnchain(request: CashuOnchainWithdrawRequest): Promise<CashuOnchainSwapView> {
    const network: WalletNetwork = request.network ?? "testnet";
    // Hard Mainnet confirmation gate before contacting Boltz, Esplora, or any mint.
    assertConfirmedReal(network, request.confirmedReal);

    if (!Number.isSafeInteger(request.amountSats) || request.amountSats <= 0) {
      throw new CashuOnchainSwapError("invalid_input", "amountSats must be a positive whole number of sats");
    }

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
    const feeRateSatPerVb = await this.estimateFeeRate(request.feeRateSatPerVb, boltzUrl, esploraUrls);

    let chosenMint: string | undefined;
    let chosenWallet: Wallet | undefined;
    let chosenRoute: CashuOnchainRoute | undefined;

    let lastError: unknown;
    for (const mint of mints) {
      try {
        const wallet = await this.host.loadMintWallet(mint);
        const proofs = await this.host.freeProofsAt(mint);
        const balance = proofs.reduce((sum, p) => sum + p.amount, 0);
        if (balance < (amountMode === "send" ? request.amountSats : CASHU_ONCHAIN_LIMITS.minDustSats)) {
          lastError = new CashuOnchainSwapError(
            "insufficient_funds",
            `Not enough sats at ${new URL(mint).host} (${balance} sats available)`,
          );
          continue;
        }
        chosenMint = mint;
        chosenWallet = wallet;
        chosenRoute = this.canUseMintNut05Onchain(wallet, request.amountSats, request.route)
          ? "nut05_onchain"
          : "boltz_reverse_swap";
        break;
      } catch (error) {
        lastError = error;
      }
    }

    if (!chosenMint || !chosenWallet || !chosenRoute) {
      throw lastError instanceof Error
        ? lastError
        : new CashuOnchainSwapError("insufficient_funds", "Not enough spendable Cashu sats for withdrawal");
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
      boltzUrl,
      esploraUrls,
      amountSats: request.amountSats,
      amountMode,
      feeRateSatPerVb,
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
    note?: string;
  }): Promise<StoredOnchainSwap> {
    const { parsedQuote, feeIndex } = await this.quoteNut05AtMint({
      mint: params.mint,
      wallet: params.wallet,
      amountSats: params.amountSats,
      amountMode: params.amountMode,
      destination: params.destination,
      bitcoinNetwork: params.bitcoinNetwork,
      network: params.network,
      feeRateSatPerVb: params.feeRateSatPerVb,
    });

    const swapId = `nut05-${parsedQuote.quote}`;
    const prepared = await this.host.prepareAndPersistNut05Melt({
      mint: params.mint,
      parsedQuote,
      feeIndex,
      buildSwap: async ({ outlaySats, keysetInputFeeSats, secrets, serializedOutputs }) => {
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
        return { swap, storageKey: swapStorageKey(swapId) };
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

  private async executeBoltzWithdrawal(params: {
    mint: string;
    wallet: Wallet;
    network: WalletNetwork;
    bitcoinNetwork: BitcoinNetwork;
    destination: ValidatedOnchainDestination;
    destinationSource: CashuOnchainDestinationSource;
    boltzUrl: string;
    esploraUrls: string[];
    amountSats: number;
    amountMode: "receive" | "send";
    feeRateSatPerVb: number;
    note?: string;
    waitForClaim: boolean;
  }): Promise<StoredOnchainSwap> {
    const pair = await this.fetchBoltzPairInfo(params.boltzUrl);
    const currentBlockHeight = await this.fetchCurrentBlockHeight(params.boltzUrl, params.esploraUrls);
    const claimVsize = estimateBoltzReverseClaimVsize(params.destination.scriptPubKey.length);
    const claimMinerFeeSats = Math.ceil(claimVsize * params.feeRateSatPerVb);

    const initialQuoteRes = calculateCashuL1WithdrawalQuote({
      route: "boltz_reverse_swap",
      ...(params.amountMode === "send"
        ? { sendCashuSats: params.amountSats }
        : { receiveOnchainSats: params.amountSats }),
      pair,
      claimMinerFeeSats,
    });
    if (!initialQuoteRes.ok) {
      throw new CashuOnchainSwapError(initialQuoteRes.code, initialQuoteRes.reason);
    }

    const secretsRes = generateBoltzReverseSwapSecrets();
    if (!secretsRes.ok) throw new CashuOnchainSwapError(secretsRes.code, secretsRes.reason);
    const { secrets } = secretsRes;

    try {
      const createReqRes = buildBoltzReverseSwapRequest({
        invoiceAmountSats: initialQuoteRes.quote.invoiceAmountSats,
        preimageHash: secrets.preimageHash,
        claimPublicKey: secrets.claimPublicKey,
        pairHash: pair.pairHash,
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

      // Cryptographically verify BOLT11 paymentHash === sha256(preimage), amount, network, expiry,
      // Tapscript leaves, timeoutBlockHeight, and BIP-327 MuSig2 lockupAddress BEFORE touching any Cashu proof.
      const verifiedRes = verifyBoltzReverseSwapResponse({
        response: rawCreated,
        expectedPreimageHash: secrets.preimageHash,
        claimPublicKey: secrets.claimPublicKey,
        expectedInvoiceAmountSats: initialQuoteRes.quote.invoiceAmountSats,
        expectedMinOnchainAmountSats: initialQuoteRes.quote.onchainLockupSats,
        bitcoinNetwork: params.bitcoinNetwork,
        walletMode: params.network,
        ...(currentBlockHeight !== undefined ? { currentBlockHeight } : {}),
      });
      if (!verifiedRes.ok) {
        throw new CashuOnchainSwapError(verifiedRes.code, verifiedRes.reason);
      }
      const verifiedSwap = verifiedRes.swap;
      const rawSwapTree = rawCreated.swapTree as BoltzSwapTreeWire;

      // Quote BOLT11 melt on the Cashu mint and verify fee bounds BEFORE reserving proofs.
      const meltQuote = await params.wallet.createMeltQuoteBolt11(verifiedSwap.invoice);
      const quotedInvoice = meltQuote.request.trim().toLowerCase().replace(/^lightning:/, "");
      if (quotedInvoice !== verifiedSwap.invoice || meltQuote.amount.toNumber() !== verifiedSwap.invoiceAmountSats) {
        throw new CashuOnchainSwapError(
          "quote_amount_mismatch",
          "Cashu mint quoted a different BOLT11 invoice or amount than verified Boltz swap",
        );
      }

      const proofs = await this.host.freeProofsAt(params.mint);
      const neededBeforeInputFee = verifiedSwap.invoiceAmountSats + meltQuote.fee_reserve.toNumber();
      const estimatedOutlay = await this.host.estimateOutlay(params.mint, params.wallet, proofs, neededBeforeInputFee);
      if (estimatedOutlay === undefined) {
        throw new CashuOnchainSwapError(
          "insufficient_funds",
          `Not enough Cashu sats at ${new URL(params.mint).host} to cover ${neededBeforeInputFee} sats (invoice + fee reserve)`,
        );
      }
      const keysetInputFeeSats = Math.max(0, estimatedOutlay - neededBeforeInputFee);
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

      // Durable write-ahead: seal preimage + claimSecretKey and commit PendingOnchainSwap + PendingMelt
      // BEFORE initiating completeMelt on the Cashu mint.
      const claimSecretKeyHex = bytesToHex(secrets.claimSecretKey);
      const prepared = await this.host.prepareAndPersistBoltzMelt({
        mint: params.mint,
        meltQuote,
        note: params.note,
        buildSwap: async ({ outlaySats }) => {
          const secretPayload: SealedBoltzSecrets = {
            kind: "boltz",
            preimageHex: secrets.preimageHex,
            claimSecretKeyHex,
          };
          const sealedSecrets = await sealSecret(JSON.stringify(secretPayload), secretPlace(verifiedSwap.id));
          const now = Date.now();
          const swap: StoredOnchainSwap = {
            id: verifiedSwap.id,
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
          return { swap, storageKey: swapStorageKey(verifiedSwap.id) };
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
    const swap = params.initialSwap;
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
        claimedSwap = await this.buildAndBroadcastBoltzClaim({
          swap,
          verifiedTree: params.verifiedTree,
          utxo: found.utxo,
          preimageHex: params.preimageHex,
          claimSecretKeyHex: params.claimSecretKeyHex,
          tipHeight: found.tipHeight,
          meltPromise,
          getMeltActualSpentSats: () => meltActualSpentSats,
        });
        break;
      }
      if (found?.terminalFailure) {
        stopWatch.abort();
        meltDefinitivelyUnpaid ??= { unpaid: true, reason: found.terminalFailure };
        break;
      }
      if (stopWatch.signal.aborted || this.stopped) break;
      await this.sleepOrAbort(this.pollIntervalMs, stopWatch.signal);
    }

    if (claimedSwap) {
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
        await this.putStoredSwap({
          ...swap,
          state: "failed",
          error: meltDefinitivelyUnpaid.reason,
          updatedAt: Date.now(),
          settledAt: Date.now(),
        });
        this.host.notifyChanged();
        throw new CashuOnchainSwapError("swap_failed", meltDefinitivelyUnpaid.reason);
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

  private async inspectBoltzLockup(
    swap: StoredOnchainSwap,
    verifiedTree: VerifiedBoltzReverseSwapTree,
    signal?: AbortSignal,
  ): Promise<{ utxo?: BoltzLockupUtxo; tipHeight?: number; terminalFailure?: string }> {
    const esploraUrls = swap.esploraUrls ?? DEFAULT_ESPLORA_URLS[swap.bitcoinNetwork];
    const boltzUrl = swap.boltzUrl;
    const tipHeight = await this.fetchCurrentBlockHeight(boltzUrl, esploraUrls);

    // 1. Check Esplora unspent UTXOs at `lockupAddress` first (independent of Boltz API availability).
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
            const match = utxos.find(
              (u): u is { txid: string; vout: number; value: number } =>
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
            if (match) {
              return {
                utxo: {
                  txid: match.txid.toLowerCase(),
                  vout: match.vout,
                  amountSats: match.value,
                  scriptPubKeyHex: verifiedTree.scriptPubKeyHex,
                },
                tipHeight,
              };
            }
          }
        }
      } catch {
        // Continue to next Esplora or Boltz API.
      }
    }

    // 2. Check Boltz `/v2/swap/reverse/{id}/transaction` and `/v2/swap/{id}`, cryptographically verifying raw tx hex.
    if (boltzUrl) {
      try {
        const txRes = await boundedFetch(
          this.fetcher,
          `${boltzUrl}/v2/swap/reverse/${encodeURIComponent(swap.id)}/transaction`,
          {},
          this.httpTimeoutMs,
          signal,
        );
        if (txRes.status === 200) {
          const parsed = parseJsonSafe(txRes.body, "Boltz reverse swap transaction") as {
            hex?: unknown;
            transactionHex?: unknown;
          };
          const rawHex =
            typeof parsed?.hex === "string"
              ? parsed.hex
              : typeof parsed?.transactionHex === "string"
                ? parsed.transactionHex
                : undefined;
          if (rawHex) {
            const utxo = extractLockupUtxoFromRawTxHex(rawHex, verifiedTree.scriptPubKeyHex);
            if (utxo && utxo.amountSats >= swap.expectedOnchainAmountSats) {
              return { utxo, tipHeight };
            }
          }
        }
      } catch {
        // Fall through to status check.
      }

      try {
        const statusRes = await boundedFetch(
          this.fetcher,
          `${boltzUrl}/v2/swap/${encodeURIComponent(swap.id)}`,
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
          if (typeof parsed?.transaction?.hex === "string") {
            const utxo = extractLockupUtxoFromRawTxHex(parsed.transaction.hex, verifiedTree.scriptPubKeyHex);
            if (utxo && utxo.amountSats >= swap.expectedOnchainAmountSats) {
              return { utxo, tipHeight };
            }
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
    }

    if (tipHeight !== undefined && swap.timeoutBlockHeight !== undefined && tipHeight >= swap.timeoutBlockHeight) {
      return {
        tipHeight,
        terminalFailure: `Boltz reverse swap reached timeoutBlockHeight (${swap.timeoutBlockHeight}) without lockup`,
      };
    }

    return { tipHeight };
  }

  private async buildAndBroadcastBoltzClaim(params: {
    swap: StoredOnchainSwap;
    verifiedTree: VerifiedBoltzReverseSwapTree;
    utxo: BoltzLockupUtxo;
    preimageHex: string;
    claimSecretKeyHex: string;
    tipHeight?: number;
    meltPromise?: Promise<{ outcome: "paid" | "pending" | "unpaid"; actualSpentSats?: number; error?: unknown }>;
    getMeltActualSpentSats?: () => number | undefined;
  }): Promise<StoredOnchainSwap> {
    let { swap } = params;
    const preimageBytes = hexToBytes(params.preimageHex.toLowerCase());
    const claimSecretBytes = hexToBytes(params.claimSecretKeyHex.toLowerCase());

    try {
      let claimTxHex = swap.claimTxHex;
      let claimTxid = swap.txid;
      let payoutSats = swap.payoutSats;
      let claimFeeSats = swap.claimFeeSats;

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

      if (!claimTxHex || !claimTxid || payoutSats === undefined) {
        if (params.tipHeight !== undefined && params.tipHeight >= params.verifiedTree.timeoutBlockHeight) {
          throw new CashuOnchainSwapError(
            "timelock_too_close",
            `Current block height (${params.tipHeight}) reached swap timeoutBlockHeight (${params.verifiedTree.timeoutBlockHeight})`,
          );
        }
        const safeLockTime =
          params.tipHeight !== undefined && params.tipHeight > 0 && params.tipHeight < params.verifiedTree.timeoutBlockHeight
            ? params.tipHeight
            : 0;
        const built = buildBoltzReverseClaimTx({
          verifiedTree: params.verifiedTree,
          utxo: params.utxo,
          preimage: preimageBytes,
          claimSecretKey: claimSecretBytes,
          destinationAddress: swap.destinationAddress,
          feeRateSatPerVb: swap.feeRateSatPerVb,
          expectedOnchainAmountSats: swap.expectedOnchainAmountSats,
          currentBlockHeight: safeLockTime,
          enableRbf: true,
        });
        if (!built.ok) throw new CashuOnchainSwapError(built.code, built.reason);
        claimTxHex = built.claim.txHex;
        claimTxid = built.claim.txid;
        payoutSats = built.claim.payoutSats;
        claimFeeSats = built.claim.feeSats;

        // Persist the signed claim tx BEFORE network broadcast so retries never sign a different txid unless bumping fee.
        swap = await this.putStoredSwap({
          ...swap,
          state: "claiming",
          lockupTxid: params.utxo.txid,
          lockupVout: params.utxo.vout,
          lockupAmountSats: params.utxo.amountSats,
          claimTxHex,
          txid: claimTxid,
          payoutSats,
          claimFeeSats,
          updatedAt: Date.now(),
        });
      }

      await this.broadcastRawClaimTx(claimTxHex, claimTxid, swap.boltzUrl, swap.esploraUrls ?? DEFAULT_ESPLORA_URLS[swap.bitcoinNetwork]);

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
      if (actualCashuSpentSats === undefined) {
        const reconciled = await this.host
          .reconcileBoltzMelt({ mint: swap.mint, meltQuoteId: swap.meltQuoteId })
          .catch(() => ({ outcome: "pending" as const, actualSpentSats: undefined }));
        if (reconciled.actualSpentSats !== undefined) {
          actualCashuSpentSats = reconciled.actualSpentSats;
        }
      }

      const effectiveSpent = actualCashuSpentSats ?? swap.outlaySats;
      const totalFeeSats = Math.max(0, effectiveSpent - payoutSats);
      const now = Date.now();
      const claimedRecord: StoredOnchainSwap = {
        ...swap,
        state: "claimed",
        txid: claimTxid,
        payoutSats,
        totalCashuSats: effectiveSpent,
        totalFeeSats,
        ...(actualCashuSpentSats !== undefined ? { cashuSettledSpentSats: actualCashuSpentSats } : {}),
        updatedAt: now,
        settledAt: now,
      };
      const tx: WalletTx = {
        id: `onchain-${swap.id}`,
        timestamp: swap.settledAt ?? now,
        mint: swap.mint,
        kind: "onchain-out",
        amount: payoutSats,
        fee: totalFeeSats,
        quote: swap.meltQuoteId,
        txid: claimTxid,
        ...(swap.note ? { note: swap.note } : {}),
      };
      return await this.host.recordBoltzClaimed({
        swap: claimedRecord,
        storageKey: swapStorageKey(swap.id),
        tx,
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
    let accepted = false;

    if (boltzUrl) {
      try {
        const res = await boundedFetch(
          this.fetcher,
          `${boltzUrl}/v2/chain/BTC/transaction`,
          {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ hex: txHex }),
          },
          this.httpTimeoutMs,
        );
        if (res.status === 200 || res.status === 201 || isAlreadyInChainOrMempool(res.body)) {
          accepted = true;
        } else {
          errors.push(`Boltz broadcast HTTP ${res.status}: ${cleanErrorMessage(res.body)}`);
        }
      } catch (error) {
        errors.push(`Boltz broadcast: ${cleanErrorMessage(error)}`);
      }
    }

    for (const esplora of esploraUrls) {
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
        if ((res.status === 200 && (!trimmed || trimmed === expectedTxid)) || isAlreadyInChainOrMempool(res.body)) {
          accepted = true;
          break;
        }
        errors.push(`Esplora (${new URL(esplora).host}) HTTP ${res.status}: ${cleanErrorMessage(res.body)}`);
      } catch (error) {
        errors.push(`Esplora (${new URL(esplora).host}): ${cleanErrorMessage(error)}`);
      }
    }

    if (!accepted) {
      throw new CashuOnchainSwapError(
        "network_unreachable",
        `Claim transaction broadcast did not succeed (${errors.join("; ") || "no broadcast endpoint answered"})`,
      );
    }
  }

  private async isClaimAlreadyBroadcastOnEsplora(
    claimTxid: string,
    esploraUrls: readonly string[],
  ): Promise<boolean> {
    for (const esplora of esploraUrls) {
      try {
        const res = await boundedFetch(this.fetcher, `${esplora}/tx/${claimTxid}/status`, {}, 8_000);
        if (res.status === 200) return true;
      } catch {
        // Try next Esplora.
      }
    }
    return false;
  }

  /**
   * Crash & expiry recovery: runs automatically on wallet start and periodically while any non-terminal
   * `PendingOnchainSwap` exists in IndexedDB.
   * - Rebuilds and broadcasts `buildBoltzReverseClaimTx` whenever an unspent lockup UTXO is found at `lockupAddress`
   *   before `timeoutBlockHeight`.
   * - Reconciles expired/failed swaps with `CashuWallet` so `UNSPENT` Cashu proofs are automatically unreserved.
   * - Wipes sealed secrets from storage and zeroizes transient `Uint8Array` buffers once terminal.
   */
  async recoverPendingOnchainSwaps(params?: { network?: WalletNetwork }): Promise<PendingOnchainSwapView[]> {
    const stored = await this.readAllStoredSwaps();
    const pending = stored.filter(
      (s) => (!params?.network || s.network === params.network) && !isTerminalOnchainSwapState(s.state),
    );
    let hasRemaining = false;

    for (const swap of pending) {
      if (this.activeSwaps.has(swap.id)) {
        hasRemaining = true;
        continue;
      }
      try {
        const updated =
          swap.route === "nut05_onchain"
            ? await this.recoverSingleNut05Swap(swap)
            : await this.recoverSingleBoltzSwap(swap);
        if (!updated || !isTerminalOnchainSwapState(updated.state)) {
          hasRemaining = true;
        }
      } catch {
        hasRemaining = true;
      }
    }

    if (hasRemaining && !this.stopped) {
      this.scheduleRecovery();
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

    if (parsed.quote.state === "UNPAID") {
      const nowSec = Math.floor(Date.now() / 1000);
      const expired = parsed.quote.expiry <= nowSec;
      if (forceUnpaid || expired) {
        return this.host.settleNut05MeltUnpaid({
          mint: swap.mint,
          swap,
          storageKey: swapStorageKey(swap.id),
          secrets,
          error: fallbackError ?? "On-chain melt quote expired unpaid",
          forceUnpaid: forceUnpaid || expired,
        });
      }
    }
    return swap;
  }

  private async recoverSingleBoltzSwap(swap: StoredOnchainSwap): Promise<StoredOnchainSwap> {
    const esploraUrls = swap.esploraUrls ?? DEFAULT_ESPLORA_URLS[swap.bitcoinNetwork];

    // If a signed claim transaction was persisted right before a crash and already landed on Esplora, finalize immediately.
    if (swap.claimTxHex && swap.txid && swap.payoutSats !== undefined) {
      if (await this.isClaimAlreadyBroadcastOnEsplora(swap.txid, esploraUrls)) {
        const reconciled = await this.host
          .reconcileBoltzMelt({ mint: swap.mint, meltQuoteId: swap.meltQuoteId })
          .catch(() => ({ outcome: "pending" as const, actualSpentSats: undefined }));
        const spent = reconciled.actualSpentSats ?? swap.cashuSettledSpentSats ?? swap.outlaySats;
        const fee = Math.max(0, spent - swap.payoutSats);
        const now = Date.now();
        const claimedRecord: StoredOnchainSwap = {
          ...swap,
          state: "claimed",
          totalCashuSats: spent,
          totalFeeSats: fee,
          updatedAt: now,
          settledAt: swap.settledAt ?? now,
        };
        return this.host.recordBoltzClaimed({
          swap: claimedRecord,
          storageKey: swapStorageKey(swap.id),
          tx: {
            id: `onchain-${swap.id}`,
            timestamp: claimedRecord.settledAt!,
            mint: swap.mint,
            kind: "onchain-out",
            amount: swap.payoutSats,
            fee,
            quote: swap.meltQuoteId,
            txid: swap.txid,
            ...(swap.note ? { note: swap.note } : {}),
          },
        });
      }
    }

    if (
      !swap.swapTree ||
      !swap.lockupAddress ||
      !swap.refundPublicKeyHex ||
      !swap.claimPublicKeyHex ||
      !swap.preimageHashHex ||
      swap.timeoutBlockHeight === undefined
    ) {
      return swap;
    }

    const treeRes = verifyBoltzReverseSwapTree({
      swapTree: swap.swapTree,
      lockupAddress: swap.lockupAddress,
      refundPublicKey: swap.refundPublicKeyHex,
      claimPublicKey: swap.claimPublicKeyHex,
      expectedPreimageHash: swap.preimageHashHex,
      timeoutBlockHeight: swap.timeoutBlockHeight,
      bitcoinNetwork: swap.bitcoinNetwork,
      walletMode: swap.network,
    });
    if (!treeRes.ok) return swap;

    const secretPayload = (await this.openSwapSecrets(swap)) as SealedBoltzSecrets | undefined;
    const inspected = await this.inspectBoltzLockup(swap, treeRes.tree);

    if (inspected.utxo && secretPayload?.kind === "boltz") {
      if (inspected.tipHeight === undefined || inspected.tipHeight < swap.timeoutBlockHeight) {
        return this.buildAndBroadcastBoltzClaim({
          swap,
          verifiedTree: treeRes.tree,
          utxo: inspected.utxo,
          preimageHex: secretPayload.preimageHex,
          claimSecretKeyHex: secretPayload.claimSecretKeyHex,
          tipHeight: inspected.tipHeight,
        });
      }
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
   * after the claim transaction already broadcast, keeping total fee accounting exact once NUT-08 change arrives.
   */
  async onBoltzMeltSettledInBackground(swapId: string, paid: boolean, actualSpentSats?: number): Promise<void> {
    const swap = await this.readStoredSwap(swapId);
    if (!swap) return;
    if (paid && swap.state === "claimed" && swap.payoutSats !== undefined && swap.txid && actualSpentSats !== undefined) {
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
          timestamp: swap.settledAt ?? swap.updatedAt,
          mint: swap.mint,
          kind: "onchain-out",
          amount: swap.payoutSats,
          fee,
          quote: swap.meltQuoteId,
          txid: swap.txid,
          ...(swap.note ? { note: swap.note } : {}),
        },
      });
    } else if (!paid && !isTerminalOnchainSwapState(swap.state)) {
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
