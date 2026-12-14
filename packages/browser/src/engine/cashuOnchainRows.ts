import type { WalletNetwork } from "@ghostly/core";
import { STORES, store, transact, wrap } from "../shared/idb";
import type { CashuOnchainErrorCode, CashuOnchainSwapState, PendingOnchainSwapView, StoredOnchainSwap } from "./cashuOnchain";

/**
 * The stored rows of the Cashu -> Bitcoin Layer 1 withdrawals (`cashuOnchainSwap-<id>` in the settings store), read
 * and removed without the swap engine. The engine (`./cashuOnchain`, with core's Boltz and NUT-05 codecs) loads only
 * when a withdrawal is asked for or one is stored (`./cashuOnchainLazy`): a wallet's view, a removal's check and its
 * deletion of a mint's rows read them here.
 */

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

const SWAP_PREFIX = "cashuOnchainSwap-";
export const swapStorageKey = (id: string): string => `${SWAP_PREFIX}${id}`;
/** The settings keys the withdrawal rows are stored under. */
export const swapRange = (): IDBKeyRange | undefined =>
  typeof IDBKeyRange !== "undefined" ? IDBKeyRange.bound(SWAP_PREFIX, `${SWAP_PREFIX}\uffff`) : undefined;

/** Whether a settings row reads as a withdrawal (an id, a known route, a mint). */
export function isStoredOnchainSwap(row: unknown): row is StoredOnchainSwap {
  return (
    !!row &&
    typeof row === "object" &&
    typeof (row as StoredOnchainSwap).id === "string" &&
    ((row as StoredOnchainSwap).route === "nut05_onchain" || (row as StoredOnchainSwap).route === "boltz_reverse_swap") &&
    typeof (row as StoredOnchainSwap).mint === "string"
  );
}

/**
 * The sats these rows hold in withdrawals not yet claimed, refunded or failed: their proofs are spent or reserved, so a
 * wallet's balance does not count them, and the row is what gets them back.
 */
export function satsInOpenOnchainSwaps(rows: readonly unknown[]): number {
  let sats = 0;
  for (const row of rows) {
    if (!isStoredOnchainSwap(row) || isTerminalOnchainSwapState(row.state)) continue;
    const total = row.totalCashuSats;
    if (typeof total === "number" && Number.isSafeInteger(total) && total > 0) sats += total;
  }
  return sats;
}

const TERMINAL_STATES: ReadonlySet<CashuOnchainSwapState> = new Set(["claimed", "refunded", "failed"]);

export function isTerminalOnchainSwapState(state: CashuOnchainSwapState): boolean {
  return TERMINAL_STATES.has(state);
}

export function toSwapView(swap: StoredOnchainSwap): PendingOnchainSwapView {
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

/** Every stored withdrawal row that reads as one (an id, a known route, a mint). */
export async function readStoredOnchainSwaps(): Promise<StoredOnchainSwap[]> {
  const s = await store(STORES.settings, "readonly");
  const range = swapRange();
  const rows = await wrap<unknown[]>(range ? s.getAll(range) : s.getAll());
  return rows.filter(isStoredOnchainSwap);
}

/**
 * Whether a stored withdrawal is still open (on this network, at one of these mints, when given): a settled one leaves
 * the engine nothing to resume.
 */
export async function hasOpenStoredOnchainSwap(network?: WalletNetwork, mints?: readonly string[]): Promise<boolean> {
  const wanted = mints ? new Set(mints) : undefined;
  return (await readStoredOnchainSwaps()).some(
    (s) => (!network || s.network === network) && (!wanted || wanted.has(s.mint)) && !isTerminalOnchainSwapState(s.state),
  );
}

/** Whether a withdrawal row is stored under this id. */
export async function hasStoredOnchainSwap(id: string): Promise<boolean> {
  return (await wrap<number>((await store(STORES.settings, "readonly")).count(swapStorageKey(id)))) > 0;
}

export async function listStoredOnchainSwaps(params?: {
  network?: WalletNetwork;
  includeTerminal?: boolean;
}): Promise<PendingOnchainSwapView[]> {
  const all = await readStoredOnchainSwaps();
  const includeTerminal = params?.includeTerminal === true;
  return all
    .filter((s) => (!params?.network || s.network === params.network) && (includeTerminal || !isTerminalOnchainSwapState(s.state)))
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
    .map(toSwapView);
}

/** Whether a withdrawal from one of these mints is stored and not settled. */
export async function hasActiveOnchainSwapsAtMints(mints: readonly string[]): Promise<boolean> {
  const wanted = new Set(mints);
  const all = await readStoredOnchainSwaps();
  return all.some((s) => wanted.has(s.mint) && !isTerminalOnchainSwapState(s.state));
}

/** Deletes every stored withdrawal row of these mints, settled or not. */
export async function deleteOnchainSwapsAtMints(mints: readonly string[]): Promise<void> {
  const wanted = new Set(mints);
  const all = await readStoredOnchainSwaps();
  const targets = all.filter((s) => wanted.has(s.mint));
  if (targets.length === 0) return;
  // One transaction for every row: `committed` waits for the transaction to end, so a delete after it would fail.
  await transact([STORES.settings], (stores) => {
    for (const swap of targets) stores[STORES.settings].delete(swapStorageKey(swap.id));
  });
}
