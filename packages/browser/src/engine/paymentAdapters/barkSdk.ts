/**
 * The part of Second's Bark SDK (`@secondts/bark`, WebAssembly) Ghostly uses, behind an interface small
 * enough to fake in tests. The SDK keeps its wallet in IndexedDB and reaches the Ark server over gRPC-web,
 * so the same build runs in the web app, the extension's offscreen page and Desktop's WebView.
 */
export type BarkNetwork = "bitcoin" | "signet" | "regtest";

export interface BarkBalance {
  spendableSats: number;
  pendingInRoundSats: number;
  pendingExitSats: number;
  pendingLightningSendSats: number;
  claimableLightningReceiveSats: number;
  pendingBoardSats: number;
}
/** One entry of the wallet's history. Addresses come as JSON `{"type":"ark","value":"tark1…"}`. */
export interface BarkMovement {
  id: number;
  status: string;
  subsystemKind: string;
  intendedBalanceSats: number;
  effectiveBalanceSats: number;
  offchainFeeSats: number;
  sentToAddresses: string[];
  receivedOnAddresses: string[];
  outputVtxoIds: string[];
  createdAt: string;
}
export interface BarkWalletHandle {
  /** Empty until the wallet has reached its server (right after an open, for a few seconds). */
  arkInfo(): Promise<{ network: string; serverPubkey: string; vtxoLifetime?: number } | undefined>;
  reconnectServer(): Promise<void>;
  balance(): Promise<BarkBalance>;
  peekAddress(index: number): Promise<string>;
  newAddressWithIndex(): Promise<{ address: string; index: number }>;
  validateArkoorAddress(address: string): Promise<boolean>;
  estimateArkoorPaymentFee(amountSats: number): Promise<{ feeSats: number }>;
  /** The id of the movement that records the payment (SDK 0.26 on). */
  sendArkoorPayment(address: string, amountSats: number): Promise<number>;
  history(): Promise<BarkMovement[]>;
  sync(): Promise<void>;
  maintenance(): Promise<void>;
  boardAll(): Promise<{ amountSats: number; txid: string }>;
  /** The block height at which this wallet's first coin (VTXO) expires; none without coins. */
  getFirstExpiringVtxoBlockheight(): Promise<number | undefined>;
  stopDaemonWait(): Promise<void>;
  free(): void;
}
export interface BarkOnchainHandle {
  newAddress(): Promise<string>;
  balance(): Promise<{ confirmedSats: number; pendingSats: number; totalSats: number }>;
  sync(): Promise<number>;
  initialScan(birthdayHeight?: number | null): Promise<number>;
  /** The chain tip, from the wallet's chain source. */
  tipHeight(): Promise<number>;
  free(): void;
}
export interface BarkOpen {
  network: BarkNetwork;
  mnemonic: string;
  server: string;
  esplora: string;
  /** IndexedDB name of this wallet; its on-chain part lives next to it. */
  database: string;
}
export interface BarkSdk {
  open(params: BarkOpen): Promise<{ wallet: BarkWalletHandle; onchain: BarkOnchainHandle }>;
  /** Parses as a Bark address at all (any server). An Arkade address does not. */
  isArkAddress(address: string): boolean;
}

const NETWORK = { bitcoin: "Bitcoin", signet: "Signet", regtest: "Regtest" } as const;
/**
 * On Bitcoin, coins are renewed from 264 blocks (about 44 hours) before they expire, not Bark's default 144: Second
 * charges nothing for a refresh under 288 blocks (https://second.tech/pricing), and the renewal only happens while
 * Ghostly is open, so a wider free window gives the person twice the chance to be there. Test networks keep Bark's.
 */
export const MAINNET_REFRESH_THRESHOLD = 264;
let loading: Promise<BarkSdk> | undefined;

/**
 * Loads the WebAssembly once, on first use: as a Bark wallet is made, restored or opened. Every profile has a default
 * Bark wallet, but one that is quiet (empty, never opened: `StoredBark.quiet`) is not opened at start, so a profile
 * that never uses it fetches its 7.7 MB only as the setup makes it (its server key is read through it), not at each start.
 */
export function loadBarkSdk(): Promise<BarkSdk> {
  return loading ??= (async () => {
    const [bark, wasm] = await Promise.all([import("@secondts/bark/web"), import("@secondts/bark/web/bark_ffi_wasm_bg.wasm?url")]);
    await bark.default({ module_or_path: wasm.default });
    const sdk: BarkSdk = {
      async open({ network, mnemonic, server, esplora, database }) {
        const config = { serverAddress: server, esploraAddress: esplora, ...(network === "bitcoin" ? { vtxoRefreshExpiryThreshold: MAINNET_REFRESH_THRESHOLD } : {}) };
        const onchain = await bark.OnchainWallet.default({ network: NETWORK[network], mnemonic, config, dbName: `${database}-onchain` });
        try {
          // The daemon receives Ark payments (mailbox), follows rounds and syncs while Ghostly is open.
          const wallet = await bark.Wallet.openWithOnchain(NETWORK[network], mnemonic, config, onchain, { runDaemon: true, indexedDbName: database, createIfNotExists: true });
          return { wallet, onchain };
        } catch (error) { onchain.free(); throw error; }
      },
      isArkAddress(address) { try { return bark.validateArkAddress(address); } catch { return false; } },
    };
    return sdk;
  })().catch((error) => { loading = undefined; throw error; });
}
