import type { WalletNetwork } from "@ghostly/core";
import type {
  CashuOnchainManager,
  CashuOnchainOptions,
  CashuOnchainQuoteRequest,
  CashuOnchainQuoteView,
  CashuOnchainSwapView,
  CashuOnchainWithdrawRequest,
  CashuWalletOnchainHost,
  PendingOnchainSwapView,
} from "./cashuOnchain";
import {
  CashuOnchainSwapError,
  countStoredOnchainSwaps,
  deleteOnchainSwapsAtMints,
  hasActiveOnchainSwapsAtMints,
  hasStoredOnchainSwap,
  isTerminalOnchainSwapState,
  listStoredOnchainSwaps,
  readStoredOnchainSwaps,
} from "./cashuOnchainRows";

type CashuOnchainModule = typeof import("./cashuOnchain");

/** Where the swap engine's module comes from (a chunk of its own on the web). Tests replace `load`. */
export const cashuOnchainChunk = { load: (): Promise<CashuOnchainModule> => import("./cashuOnchain") };

let loading: Promise<CashuOnchainModule> | undefined;

/**
 * The Cashu -> Bitcoin Layer 1 swap engine with core's Boltz v2, MuSig2 and NUT-05 codecs, loaded once on first need.
 * A load that fails (offline, a deploy replaced the chunk) is refused as unreachable and tried again on the next call.
 */
export function loadCashuOnchain(): Promise<CashuOnchainModule> {
  return loading ??= cashuOnchainChunk.load().catch((error: unknown) => {
    loading = undefined;
    throw new CashuOnchainSwapError(
      "network_unreachable",
      "The on-chain withdrawal code could not be loaded: check the connection and try again",
      { cause: error },
    );
  });
}

/**
 * A Cashu wallet's on-chain withdrawals, as the wallet uses them: the swap engine (`CashuOnchainManager`) loads when a
 * withdrawal is quoted or asked for, or when one is stored at start (to resume it), not with the app. Until then the
 * stored rows answer: the pending list, a removal's check and its deletion read them without the engine.
 */
export class LazyCashuOnchain {
  private manager: CashuOnchainManager | undefined;
  private making: Promise<CashuOnchainManager> | undefined;
  /** As the engine's own flag: set by a stop, cleared by a start. An engine made meanwhile takes it. */
  private stopped = false;
  /** Bumped by every start and stop: a start's count answering after a later stop or start loads nothing. */
  private turn = 0;

  constructor(
    private readonly host: CashuWalletOnchainHost,
    private readonly options?: CashuOnchainOptions,
  ) {}

  private load(): Promise<CashuOnchainManager> {
    return this.making ??= loadCashuOnchain().then((module) => {
      const made = new module.CashuOnchainManager(this.host, this.options);
      if (this.stopped) void made.stop();
      this.manager = made;
      return made;
    }, (error: unknown) => {
      this.making = undefined;
      throw error;
    });
  }

  get running(): boolean {
    return this.manager?.running ?? false;
  }

  /** Resumes what a crash or a closed app left stored; with no withdrawal row stored, the engine stays unloaded. */
  start(): void {
    this.stopped = false;
    const turn = ++this.turn;
    if (this.manager) {
      this.manager.start();
      return;
    }
    void countStoredOnchainSwaps().then(async (stored) => {
      if (stored === 0 || turn !== this.turn) return;
      const made = await this.load();
      if (turn === this.turn) made.start();
    }).catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.turn++;
    const made = this.manager ?? await this.making?.catch(() => undefined);
    await made?.stop();
  }

  listPendingOnchainSwaps(params?: { network?: WalletNetwork; includeTerminal?: boolean }): Promise<PendingOnchainSwapView[]> {
    return listStoredOnchainSwaps(params);
  }

  hasActiveSwapsAtMints(mints: readonly string[]): Promise<boolean> {
    return hasActiveOnchainSwapsAtMints(mints);
  }

  deleteSwapsAtMints(mints: readonly string[]): Promise<void> {
    return deleteOnchainSwapsAtMints(mints);
  }

  async quoteCashuToOnchain(request: CashuOnchainQuoteRequest): Promise<CashuOnchainQuoteView> {
    return (await this.load()).quoteCashuToOnchain(request);
  }

  async withdrawCashuToOnchain(request: CashuOnchainWithdrawRequest): Promise<CashuOnchainSwapView> {
    return (await this.load()).withdrawCashuToOnchain(request);
  }

  /** With nothing pending stored (and no engine loaded), there is nothing to drive: the stored list is the answer. */
  async recoverPendingOnchainSwaps(params?: { network?: WalletNetwork; mints?: readonly string[] }): Promise<PendingOnchainSwapView[]> {
    if (!this.manager && !this.making) {
      const wanted = params?.mints ? new Set(params.mints) : undefined;
      const pending = (await readStoredOnchainSwaps()).some(
        (s) =>
          (!params?.network || s.network === params.network) &&
          (!wanted || wanted.has(s.mint)) &&
          !isTerminalOnchainSwapState(s.state),
      );
      if (!pending) return listStoredOnchainSwaps({ network: params?.network, includeTerminal: true });
    }
    return (await this.load()).recoverPendingOnchainSwaps(params);
  }

  /** A Boltz swap's Lightning melt settled in the background: only a stored swap has anything to record. */
  async onBoltzMeltSettledInBackground(swapId: string, paid: boolean, actualSpentSats?: number): Promise<void> {
    if (!this.manager && !this.making && !(await hasStoredOnchainSwap(swapId))) return;
    return (await this.load()).onBoltzMeltSettledInBackground(swapId, paid, actualSpentSats);
  }
}
