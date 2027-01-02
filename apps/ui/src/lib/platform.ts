import type { AppFileAt } from "@ghostly/browser/engine/apps";
import type { PaymentMethodName } from "@ghostly/core";
import type { UsdtWalletView, UsdtCreate } from "@ghostly/browser/engine/paymentAdapters/usdtWallet";
import type { PaymentReview, PaymentTarget } from "@ghostly/core";
import type { ArkCreate, ArkWalletView } from "@ghostly/browser/engine/paymentAdapters/arkWallet";
import type { ArkConfig } from "@ghostly/browser/engine/paymentAdapters/arkade";
import type { BarkCreate, BarkWalletView } from "@ghostly/browser/engine/paymentAdapters/barkWallet";
import type { BarkConfig } from "@ghostly/browser/engine/paymentAdapters/bark";
import type { FedimintFederationView, FedimintWalletView } from "@ghostly/browser/engine/paymentAdapters/fedimintWallet";
import type { FederationInfo } from "@ghostly/browser/engine/paymentAdapters/fedimintSdk";
import type { SparkCreate, SparkWalletView } from "@ghostly/browser/engine/paymentAdapters/sparkWallet";
import type { SparkNetwork, WalletNetwork } from "@ghostly/core";
import type { CashuOnchainQuoteRequest, CashuOnchainQuoteView, CashuOnchainSwapView, CashuOnchainWithdrawRequest, NetworkWalletsView, PendingOnchainSwapView, TestCoinsResult, WalletCreate, WalletInstanceView, WalletOffer, WalletRemove, WalletSetupView, WalletAwaitingView, WalletTestCoins, WalletType } from "@ghostly/browser/shared/types";
export type { CashuOnchainQuoteRequest, CashuOnchainQuoteView, CashuOnchainSwapView, CashuOnchainWithdrawRequest, NetworkWalletsView, PendingOnchainSwapView, TestCoinsResult, WalletCreate, WalletInstanceView, WalletOffer, WalletRemove, WalletSetupView, WalletTestCoins, WalletType, WalletNetwork };
import type { LightningView } from "@ghostly/browser/engine/paymentAdapters/providers/lightningService";
import type { LightningCardView } from "@ghostly/browser/engine/paymentAdapters/providers/lightningCards";
import type { BitcoinView } from "@ghostly/browser/engine/paymentAdapters/providers/bitcoinService";
import type { BackupReminders } from "@ghostly/browser/shared/backupReminder";
import type { AppFrameEvent, AppSendError, DataLinkState, ServiceAd, PairingState, TransportWait } from "@ghostly/core";
import type { MiniAppJson, MiniAppLinkedFile } from "@ghostly/core/miniApp";
import type { ChatFile } from "./types";

/**
 * Ephemeral services, files, wallets and network settings exposed to the shared UI
 * through `registerPlatformHost()` in `lib/platformHost.ts`.
 */
export interface SharedService {
  id: string;
  name: string;
  /** Loopback address, e.g. `http://localhost:3400` */
  target: string;
  enabled: boolean;
  requests: number;
  /** Contacts granted access, by participation key. Absent or empty means nobody. */
  sharedWith?: string[];
}

export interface PeerLinkState {
  id?: string;
  deliveryMode?: "stream" | "dht";
  /** `hold`: the contact is away and what is sent now waits in this device's storage for it (WISP 404). */
  textDelivery?: "stream" | "dht" | "hold" | "unavailable";
  canSendText?: boolean;
  /** Store-and-forward in this chat: the switch, what the contact said, storage and what is waiting. */
  hold?: PeerHoldState;
  /**
   * `forwardSecrecy` (WISP 4xx): `on`, texts over the DHT and held items have keys used once; `starting`, both apps can
   * and it is on once both wrote; `unsupported`, the contact's app cannot; `stopped`, it no longer says it can.
   */
  dhtDelivery?: { mode: "stream" | "dht"; peerMode?: "stream" | "dht"; authenticated: boolean; error?: string; pendingUntil?: number; maxTextBytes: number; forwardSecrecy?: "on" | "starting" | "unsupported" | "stopped" };
  pairing?: PairingState;
  /** The transport the chat waits for, and why (WISP 100): the chat's status says so rather than a connection issue. */
  transportWait?: TransportWait;
  /**
   * `methods`: ways of paying both sides allow in this chat right now. `calls` / `services`: both sides offer
   * `calls/1` / `services/1` on the open session (paired chats; they need a live connection).
   */
  capabilities?: {
    files: boolean; payments: boolean; methods?: Record<PaymentMethodName, boolean>; calls?: boolean; services?: boolean;
    /** The networks the contact has a wallet on, per way of paying. Absent: it said none (an older app): any may meet. */
    networks?: Partial<Record<PaymentMethodName, readonly WalletNetwork[]>>;
  };
  /** Paired chats: what each side offers after the handshake; `peer` is null until it says. */
  sessionOffers?: { mine: string[]; peer: string[] | null };
  /** Paired chats: why a call cannot be placed right now, or null when it can. */
  callsUnavailable?: string | null;
  /** 1:1 chats: its contact is blocked here (`setContactBlocked`); nothing it sends is taken, its apps' frames neither. */
  blocked?: true;
  /** Ways of paying this device allows in this chat. */
  paymentMethods?: Record<PaymentMethodName, boolean>;
  /** For each way of paying, the networks this chat takes it on (its cards on the Accept side). */
  paymentNetworks?: Partial<Record<PaymentMethodName, readonly WalletNetwork[]>>;
  dataLink: DataLinkState;
  online: boolean;
  /** `null` while the peer advertises nothing (offline, or an older client). */
  services: ServiceAd[] | null;
}

/** What a chat shows of store-and-forward (WISP 404). */
export interface PeerHoldState {
  enabled: boolean;
  peerAllows?: boolean;
  storage: boolean;
  canHold: boolean;
  outstanding: number;
  bytes: number;
  maxBytes: number;
  maxItems: number;
  ttlMs: number;
  refused: number;
  error?: string;
}

export interface NetworkSettings {
  /** How this client reaches Pkarr, as the engine words it in English (logs, the CLI). The page shows `kind` instead. */
  protocol: string;
  /**
   * How this client reaches the Mainline DHT, for a line in the page's language: `relays`, only through the Pkarr
   * relays over HTTP (a browser); `direct`, the DHT itself over UDP and the relays too (Desktop, Android).
   */
  kind: "relays" | "direct";
  relays: string[];
  defaultRelays: string[];
  /** Optional TURN server, used only when no direct path exists. */
  turn: { urls: string; username?: string; credential?: string } | null;
  /** Where Iroh runs in the page (web app, extension): its relays (empty: the defaults) and the defaults. */
  iroh?: { relays: string[]; defaultRelays: string[] };
  /** The HyperDHT relay (wss://) paired chats reach HyperDHT through; empty for none. */
  hyperdhtRelay: string;
  /** The push relay (https://) wake-ups go through when this app may not post them itself; empty for none. */
  pushRelay: string;
  /**
   * The push relay answered the last wake-up, but not as a push relay: its HTTP status and its own error text, when it
   * gave one (`EngineState.pushRelayRefused`); `http` 0 when its address answered without CORS, which the page may not
   * read. Absent while it forwards them, or where this app posts them itself.
   */
  pushRelayRefused?: { http: number; text?: string };
  /**
   * The Pkarr relays of `relays` whose last answer refused this app's origin (a self-hosted relay's `403 Origin not
   * allowed`, `RelayHealth.refused`), which only whoever runs them can let in. Absent while none does.
   */
  relaysRefusingOrigin?: string[];
  /**
   * "Hide my IP from contacts" (WISP 100 § Relay only): calls, chat connections and group links go through the TURN
   * server only, and this app's own direct Iroh and HyperDHT endpoints are not offered. Needs `turn`. Where the DHT
   * is reached directly (Desktop), reads and writes then go through the Pkarr relays alone, and nothing goes to the
   * DHT itself.
   */
  relayOnly?: boolean;
  /**
   * Present where the DHT is reached directly (Desktop): whether reads use the relays too, "Also use Pkarr
   * relays". Writes go to the relays either way, so contacts on the web see this app's packets.
   */
  readRelays?: boolean;
  /** This device's own attempts say direct connections are blocked on its network (a VPN, a firewall): chats go through relays. */
  directBlocked?: boolean;
  /** This device's clock seems to be off by this much (ms, positive when it is ahead), as relays and several contacts say. */
  clockOffMs?: number;
}

/** Whether a stored file's bytes are on this device (see `ServicesPlatform.fileHeld`). */
export type FileHeld = "here" | "gone" | "left-out";

/** What a person can do to a files/3 transfer: `resend` a stuck one they send, `request` again one they receive. */
export type FileAction = "accept" | "decline" | "pause" | "resume" | "cancel" | "resend" | "request";

export interface FileTransferState {
  state: "transferring" | "done" | "failed";
  transferred: number;
  size: number;
  error?: string;
  /**
   * While `transferring`, where it stands when it is not moving: `preparing` (a large file being copied
   * before it is offered), `waiting` (no live connection; it goes on by itself), `asking` (the receiver's
   * person has not decided; when receiving, this person), `queued`, `paused`, `verifying` (checking the digest).
   */
  stage?: "preparing" | "waiting" | "asking" | "queued" | "paused" | "verifying";
  /** Present for files that can be paused, resumed and cancelled (files/3). */
  direction?: "in" | "out";
  pausedBy?: "me" | "peer";
  /**
   * files/3, receiving from a contact blocked here, unfinished: `paused`, held where it stands until they are unblocked.
   * Not asked for, resumed or taken meanwhile (the engine refuses), and it holds no room among the files still coming.
   */
  blocked?: true;
  /** Bytes per second lately. */
  rate?: number;
  /** Receiving, `asking`: bytes this device can still take for files, when it says. */
  room?: number | null;
  /** Failed, and it can be sent again. */
  retry?: boolean;  /**
   * files/3, unfinished and not moving for a while (or not since the app started): the sender can send it again
   * (`resend`), the receiver ask for it again (`request`). Either goes on from what the receiver holds.
   */
  stalled?: boolean;
  /**
   * A group's file, `waiting`: why. `nobody` connected has it, only its `author` has it (out of reach, on hubs), its
   * holders are `busy`, or what came was `damaged` (it was dropped; `stalled`, so its person can ask again).
   */
  wait?: "nobody" | "author" | "busy" | "day" | "damaged";
  /** The same, in the engine's words. */
  note?: string;
}

export interface MintInfo {
  version?: string;
  motd?: string;
  /** Fee for spending ecash, in sats per thousand proofs; 0 means free. */
  inputFeePpk: number;
  /** Lightning in / out: allowed amounts in sats. */
  receive: { min: number | null; max: number | null } | null;
  send: { min: number | null; max: number | null } | null;
}

export interface WalletTransaction {
  id: string;
  timestamp: number;
  mint: string;
  kind: "lightning-in" | "lightning-out" | "onchain-out" | "ecash-in" | "ecash-out" | "reclaimed" | "fee";
  /** Always positive; the kind gives the direction. */
  amount: number;
  /** What this movement cost, exactly. */
  fee: number;
  note?: string;
  /**
   * `lightning-in`: the mint quote of the invoice paid (what `receiveLightning` returned as `quote`). `lightning-out`, and
   * the `fee` of a failed one: the melt quote paid (what `quoteInvoice` returned on the Cashu card).
   */
  quote?: string;
  /** `onchain-out`: Bitcoin Layer 1 transaction id. */
  txid?: string;
}

export interface WalletState {
  /**
   * The network of these wallets: a platform bound to one network (`wallet.forNetwork`) shows that network's. The
   * profile's own state names the network older pages showed. Absent means mainnet.
   */
  mode?: WalletNetwork;
  /** Both networks' wallets, open side by side. */
  networks?: Record<WalletNetwork, NetworkWalletsView>;
  /** The wallets this profile has, one type on one network each, in the deck's order. */
  wallets?: WalletInstanceView[];
  /** What New can make on each network, and why not where it cannot. */
  offers?: WalletOffer[];
  /** A new profile's first-run setup of its default Mainnet wallets: while it runs, and what it could not make. */
  setup?: WalletSetupView;
  ark?: ArkWalletView;
  bark?: BarkWalletView;
  fedimint?: FedimintWalletView;
  spark?: SparkWalletView;
  usdt?: UsdtWalletView;
  /**
   * The Lightning card of this network the calls act on: the one a platform is bound to (`forLightning`), else the
   * network's default for receiving. Its source (the Cashu mints by default) and its latest operations.
   */
  lightning?: LightningView & Partial<Pick<LightningCardView, "card" | "name" | "receive" | "sameWalletAs">>;
  /** Every Lightning card of this network, in the order they were added. */
  lightnings?: LightningCardView[];
  /** The on-chain Bitcoin source of this network, if one is set up. */
  bitcoin?: BitcoinView;
  intents?: PaymentReview[];
  /** `awaiting`: what the mint still waits for, when it does (removing it asks about these first). */
  mints: { url: string; name: string; balance: number; info: MintInfo | null; awaiting?: WalletAwaitingView[] }[];
  balance: number;
  /** Cashu: sats held for a payment the mints have not settled yet. Not in `balance`. */
  setAside?: number;
  /** Cashu: sats in an exchange whose mint took them and cannot say what it gave back. */
  unconfirmed?: number;
  /** Cashu -> Bitcoin Layer 1 withdrawals currently in flight. */
  pendingOnchainSwaps?: PendingOnchainSwapView[];
  /** Newest first. */
  history: WalletTransaction[];
  feesPaid: number;
  /** Each Mainnet wallet's backup reminder, by wallet id (`backupDue` says which asks now). */
  backupReminders?: BackupReminders;
}

export interface ChatPayment {
  mints?: string[];
  /** Cashu: the mint the ecash came from, or went out on. */
  mint?: string;
  linkId?: string;
  target?: PaymentTarget;
  txid?: string;
  id: string;
  kind: "payment" | "request";
  direction: "in" | "out";
  amount: number;
  unit: string;
  memo?: string;
  state: "pending" | "settled" | "failed" | "reclaimed";
  createdAt: number;
  error?: string;
  /** Requests: a Lightning invoice anyone can pay. */
  invoice?: string;
  /** Requests we pay: our Lightning payment is still pending at the mint. */
  lightningPending?: boolean;
  /** Requests: closed by the one who made it (the wallet it was paid to was removed), so it cannot be paid. */
  closed?: boolean;
  /** Fedimint requests: the federations the payee takes ecash of. */
  federations?: string[];
  /** Fedimint payments: the federation of the notes. */
  federation?: string;
  /** Real money or test coins: only a wallet of this network pays it. Absent on older records. */
  network?: WalletNetwork;
}

/** A Lightning address or LNURL, resolved: what the person sees before choosing an amount (whole sats). */
export interface LightningAddressInfo {
  id: string;
  kind: "address" | "lnurl";
  text: string;
  /** The host that learned of the request. */
  domain: string;
  /** The host the invoice comes from, when it is another. */
  callbackDomain: string;
  minSat: number;
  maxSat: number;
  description: string;
  /** How long a comment may be; 0 when none is taken. */
  commentAllowed: number;
}

/** What a pasted piece of ecash says about itself, read without contacting any mint. */
export type CashuInspection =
  | { kind: "token"; amount: number; unit: string; mint: string; memo?: string; accepted: boolean }
  | { kind: "request"; amount: number | null; unit: string; mints: string[]; description?: string };

/**
 * The profile's wallets. Each call acts on one network's wallet: the one this platform is bound to
 * (`forNetwork`), or, unbound, the network older pages showed. A payment always goes through the wallet of its
 * own network, whatever this is bound to.
 */
export interface WalletPlatform {
  /** The network this platform's calls and state are for; absent on the profile's own, unbound one. */
  network?: WalletNetwork;
  /** The same wallet calls, acting on one network's wallets, and that network's state. */
  forNetwork(network: WalletNetwork): WalletPlatform;
  /** The Lightning card the calls act on, when bound to one (`forLightning`). */
  lightningCard?: string;
  /** The same wallet calls, their Lightning ones through one card of the bound network; `state.lightning` is that card's. */
  forLightning(card: string): WalletPlatform;
  /** Makes the bound Lightning card its network's default for receiving. */
  lightningSetReceive(): Promise<void>;
  /** Renames the bound Lightning card. */
  lightningRename(name: string): Promise<void>;
  /** New → a type → a network: made in one click and checked before its card appears; nothing saved on failure. */
  create(params: WalletCreate): Promise<WalletInstanceView>;
  /** Removes one wallet (its keys, its config, what chats keep about it); refused while it holds money on this device unless `acceptLoss`. */
  remove(params: WalletRemove): Promise<void>;
  /** "Get test coins" (Testnet only): a small fixed amount from the wallet's own test faucet, pressed for on purpose. */
  testCoins(params: WalletTestCoins): Promise<TestCoinsResult>;
  /** The first-run setup tries again to make a default Mainnet wallet it could not make. */
  setupRetry(type: WalletType): Promise<void>;
  /** The first-run setup leaves a default Mainnet wallet unmade from now on. */
  setupDismiss(type: WalletType): Promise<void>;
  usdtCreate(params:UsdtCreate):Promise<void>;
  usdtUnlock(password:string):Promise<void>;
  /** The recovery phrase; a wallet that opens by itself needs no password. */
  usdtReveal(password?:string):Promise<string>;
  usdtLock():Promise<void>;
  usdtRefresh():Promise<void>;
  usdtExportBackup(password:string):Promise<string>;
  usdtRestoreBackup(text:string,password:string):Promise<void>;
  arkCreate(params: ArkCreate):Promise<void>;
  arkUnlock(password:string):Promise<void>;
  arkLock():Promise<void>;
  arkBackup(password?:string):Promise<{mnemonic:string;config:ArkConfig}>;
  arkExportBackup(password:string):Promise<string>;
  arkRestoreBackup(text:string,password:string):Promise<void>;
  arkRefresh():Promise<void>;
  /** Expired Ark outputs back into the balance; returns the settlement txid. */
  arkRecover():Promise<string>;
  barkCreate(params: BarkCreate):Promise<void>;
  barkBackup():Promise<{mnemonic:string;config:BarkConfig}>;
  barkExportBackup(password:string):Promise<string>;
  barkRestoreBackup(text:string,password:string):Promise<void>;
  barkRefresh():Promise<void>;
  /** On-chain coins of the Bark wallet into Ark; returns the board txid. */
  barkBoard():Promise<string>;
  /** What an invite code leads to, before joining: the federation's name, guardians, version, network, modules. */
  fedimintPreview(invite: string): Promise<FederationInfo>;
  fedimintJoin(invite: string, recover?: boolean): Promise<FedimintFederationView>;
  fedimintLeave(federation: string): Promise<void>;
  fedimintRefresh(): Promise<void>;
  /** Out-of-band notes, to hand over; they come back by themselves if nobody redeems them in a week. `confirmedReal`: required on Mainnet, as for `payQuote`. */
  fedimintSpendNotes(federation: string, amount: number, confirmedReal?: boolean): Promise<{ notes: string; operation: string }>;
  fedimintReceiveNotes(notes: string): Promise<{ federation: string; amount: number }>;
  fedimintInvoice(federation: string, amount: number, memo?: string): Promise<{ invoice: string }>;
  fedimintTakeBack(federation: string, operation: string): Promise<"canceled" | "taken" | "pending">;
  fedimintBackup(): Promise<{ mnemonic: string; federations: { id: string; name?: string; invite: string }[] }>;
  fedimintExportBackup(password: string): Promise<string>;
  fedimintRestoreBackup(text: string, password: string): Promise<{ joined: number; failed: string[] }>;
  fedimintRestorePhrase(mnemonic: string, invites: string[]): Promise<{ joined: number; failed: string[] }>;
  sparkCreate(params: SparkCreate):Promise<void>;
  sparkBackup():Promise<{mnemonic:string;network:SparkNetwork}>;
  sparkExportBackup(password:string):Promise<string>;
  sparkRestoreBackup(text:string,password:string,apiKey?:string):Promise<void>;
  sparkRefresh():Promise<void>;
  /** The Spark wallet becomes the Breez Lightning source too (one seed). */
  sparkUseForLightning():Promise<void>;
  preparePayment(params:{target:PaymentTarget;amount:number;feeCap:number;payee:string;linkId?:string;requestId?:string;memo?:string}):Promise<PaymentReview>;
  /** `confirmedReal`: the person confirmed a Mainnet review as real money (ConfirmRealMoney); the engine refuses one without it. */
  approvePayment(id:string,confirmedReal?:boolean):Promise<PaymentReview>;
  reconcilePayment(id:string):Promise<PaymentReview>;
  cancelPayment(id:string):Promise<PaymentReview>;

  /** A public mint with worthless test sats, for trying things out. */
  testMintUrl: string;
  /** Every mint whose sats are worthless; their balance is never shown as money. */
  testMintUrls: readonly string[];
  getState(): WalletState | null;
  addMint(url: string): Promise<void>;
  /** `acceptLoss`: the person confirmed removing a mint that still waits for money (the engine refuses it otherwise). */
  removeMint(url: string, acceptLoss?: boolean): Promise<void>;
  /** The primary mint (first in the list) is where Lightning invoices are created. */
  setPrimaryMint(url: string): Promise<void>;
  /** An invoice from the bound Lightning card (else the default for receiving); `via: "cashu"` asks the Cashu mints. */
  receiveLightning(amount: number, via?: "cashu"): Promise<{ quote?: string; invoice: string; expiresAt: number | null; paymentHash?: string; source?: string }>;
  /** The screen shows this invoice of ours: its mint or source is asked about it every few seconds for a while. Said again while it shows. */
  watchInvoice?(invoice: string): Promise<void>;
  quoteCashuToOnchain?(params: Omit<CashuOnchainQuoteRequest, "network">): Promise<CashuOnchainQuoteView>;
  withdrawCashuToOnchain?(params: Omit<CashuOnchainWithdrawRequest, "network">): Promise<CashuOnchainSwapView>;
  listPendingOnchainSwaps?(includeTerminal?: boolean): Promise<PendingOnchainSwapView[]>;
  recoverPendingOnchainSwaps?(): Promise<PendingOnchainSwapView[]>;
  quoteInvoice(invoice: string, via?: "cashu", amount?: number): Promise<{ quote: string; mint: string; amount: number; feeReserve: number; source?: string }>;
  /**
   * True when paid, false while the payment is pending (or its answer lost). Throws when the sats did not leave. `note`: what it was for, kept with the wallet's record.
   * `confirmedReal`: the person confirmed a Mainnet payment as real money; the engine refuses one without it.
   * `chat`: the invoice was in a message of this contact's chat; paid on Testnet, they are told (a test mint's invoice
   * counts only on the payer's word).
   */
  payQuote(quote: string, mint: string, note?: string, confirmedReal?: boolean, chat?: { peerPubKey: string; invoice: string }): Promise<boolean>;
  /**
   * Reads a Lightning address (`name@domain`) or an LNURL and fetches what it asks for. The address's
   * domain learns of the request: say so before calling.
   */
  resolveLightningAddress(text: string): Promise<LightningAddressInfo>;
  /** The invoice for `amount` sats from a resolved address, checked (its amount, and that it commits to what was shown). */
  lightningAddressInvoice(id: string, amount: number, comment?: string): Promise<{ invoice: string; successAction?: { tag: "message" | "url"; message?: string; description?: string; url?: string }; note: string }>;
  /** "I paid it from another wallet": the contact's app looks at its wallet now. Only that wallet marks the request paid. */
  checkPayment(peerPubKeyZ32: string, paymentId: string): Promise<void>;
  /** Loads built-in optional wallet provider descriptors when the Wallet page opens. */
  loadProviders?(): Promise<void>;
  /** The Wallet page opened showing the card `wallet` (its id), or closed: a quiet default wallet is read only while it is open. */
  walletPage?(open: boolean, wallet?: string): Promise<void>;
  /** Makes a provider this mode's Lightning source, with the values typed in its form. */
  lightningSetSource(providerId: string, values: Record<string, string>): Promise<void>;
  /** Back to the Cashu mints. */
  lightningClearSource(): Promise<void>;
  /** Tries the Lightning source again now. */
  lightningRetrySource(): Promise<void>;
  /** Changes the server of the saved Lightning source, keeping its secrets. */
  lightningReconfigureSource(values: Record<string, string>): Promise<void>;
  bitcoinSetSource(providerId: string, values: Record<string, string>): Promise<void>;
  bitcoinClearSource(): Promise<void>;
  /** Tries the Bitcoin source again now. */
  bitcoinRetrySource(): Promise<void>;
  /** Changes the server of the saved Bitcoin source (a BDK wallet's Esplora), keeping the wallet. */
  bitcoinReconfigureSource(values: Record<string, string>): Promise<void>;
  /** A fresh address of the Bitcoin source to be paid on. */
  bitcoinReceiveAddress(): Promise<string>;
  bitcoinRefresh(): Promise<void>;
  /** `amount`: what arrived; `fee`: what the mint kept of the token's face value to take it in. */
  receiveToken(token: string): Promise<{ amount: number; fee: number }>;
  /** Null when the text is neither an ecash token nor a Cashu payment request. */
  inspectCashu(text: string): Promise<CashuInspection | null>;
  exportTokens(): Promise<{ mint: string; token: string; amount: number }[]>;
  /** The backup reminder: "Later" on one Mainnet wallet's (its id), or a profile backup was just made. */
  backupReminder(event: { event: "later"; wallet: string } | { event: "profile" }): Promise<void>;
  /** `confirmedReal`: required on Mainnet, as for `payQuote`. */
  send(peerPubKeyZ32: string, amount: number, memo?: string, confirmedReal?: boolean): Promise<{ timestamp: number; paymentId: string }>;
  /** `rail`: a request carrying only ecash, or only an invoice. */
  request(peerPubKeyZ32: string, amount: number, memo?: string, method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark", rail?: "cashu" | "lightning"): Promise<{ timestamp: number; paymentId: string }>;
  /** Paying on Ark, Bark, Spark or USDT without a request: asks the contact's app for one. */
  askToPay(peerPubKeyZ32: string, amount: number, method: "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark", memo?: string): Promise<{ askId: string }>;
  /** The contact's request answering an ask, once it arrived. */
  answerTo(askId: string): ChatPayment | null;
  /** The contact's payment of one of our requests that is still on its way (an on-chain one waits for a confirmation). */
  paymentOnItsWay(requestId: string): ChatPayment | null;
  /**
   * Pays a contact's request. `via: "lightning"`: its invoice through the Lightning source, as reviewed, within `maxFee`.
   * `confirmedReal`: required for a Mainnet request, as for `payQuote`.
   */
  payRequest(peerPubKeyZ32: string, paymentId: string, options?: { via?: "lightning"; maxFee?: number; confirmedReal?: boolean }): Promise<void>;
  reclaim(paymentId: string): Promise<void>;
  getPayment(paymentId: string): ChatPayment | null;
}

/**
 * Mini-apps (WISP 1200): what the broker (`lib/apps/broker.ts`) reaches of the engine for an app it runs. Every call
 * names the app by its reference (`<publisher key in z-base32>/<name>`), which the broker takes from the app's port,
 * never from the app. A storage `scope` is a 1:1 chat's link id, or `alone`.
 */
export interface AppsPlatform {
  /** The runner page apps are framed in, served with the runner's policy as a header (`/app-frame.html` on the web). */
  runnerUrl: string;
  /**
   * The runner for an app the person granted `internet`: the same page under a policy that allows HTTPS and WSS
   * (`/app-frame-net.html` on the web). Absent where this client cannot give an app the internet: such an app does not run.
   */
  netRunnerUrl?: string;
  /**
   * The client serves the runner itself, always with its policy (Desktop's `ghostly-app` scheme): nothing to ask of a
   * server. Absent where a web server serves it, whose header is checked once (`runnerCheck.ts`).
   */
  runnerServed?: boolean;
  /** The entry of an installed app, checked again: refused when revoked, or removed unless `runAnyway`. */
  entry(ref: string, runAnyway?: boolean): Promise<AppEntry>;
  /**
   * This platform for one running app, whose every call names the version it runs (`AppEntry.digest`): an update
   * installed while it runs does not make it the new version (WISP 1200 § Takedowns). Absent where no engine judges versions.
   */
  running?(digest: string): AppsPlatform;
  /**
   * Refused (`stopped`) once the version this platform runs is revoked, or removed unless run anyway, as its storage is:
   * the broker asks it before the calls the client answers itself (linked files). Absent where no engine judges versions.
   */
  runnable?(ref: string): Promise<void>;
  /** One file of an installed app's bundle: a copy the caller owns, which the broker hands to the app (transferred). */
  file(ref: string, path: string): Promise<Uint8Array>;
  /**
   * Where that file lies in this device's file storage, for an opener that hands its bytes to the app itself (Desktop):
   * null where it cannot say (the icon, a bundle kept in the browser), and absent where nothing reads it.
   */
  fileAt?(ref: string, path: string): Promise<AppFileAt | null>;
  storage: {
    /** Null when the key is not set. */
    get(ref: string, scope: string, key: string): Promise<{ value: MiniAppJson } | null>;
    set(ref: string, scope: string, key: string, value: MiniAppJson): Promise<void>;
    delete(ref: string, scope: string, key: string): Promise<void>;
    keys(ref: string, scope: string): Promise<string[]>;
  };
  chat: {
    /** This side opened the app in a 1:1 chat: `open` goes to the contact; the app's chat app id there. */
    open(linkId: string, ref: string, version: string): Promise<{ app: string }>;
    close(linkId: string, ref: string): Promise<void>;
    /** One data frame to the same app on the contact's side; null when it went, else why not. */
    send(linkId: string, ref: string, data: MiniAppJson): Promise<AppSendError | null>;
    /** The contact's frames, in every chat: the caller keeps those of its own app (`app`, from `open`). */
    onFrame(listener: (linkId: string, frame: AppFrameEvent) => void): () => void;
    /** The contact's app as last heard: open (its version) or not. Heard since the client started, before any app ran. */
    peer(linkId: string, app: string): { version: string } | null;
  };
  /** Linked files, where this client keeps them; absent where it cannot, and `files.*` is then `not-allowed`. */
  linkedFiles?: LinkedFilesHost;
  /** The read lane to the contact (`app-ranges/1`), where the engine has it; absent: an app gets no `ghostly.remote`. */
  ranges?: AppRangesHost;
}

/** A range the contact's app asks of a file an app here serves: `app` is the chat app id, `file` the linked file's id. */
export interface AppRangeAsk { app: string; request: number; serve: string; file: string; offset: number; length: number }

/**
 * The read lane of mini-apps in 1:1 chats (WISP 1200 § A read lane to the contact): serving a linked file to the same
 * app on the contact's side, and reading what that one serves. A refusal is answered as `{error}`, a broker code.
 */
export interface AppRangesHost {
  serve(linkId: string, ref: string, file: string): Promise<{ serve: string } | { error: "not-open" | "offline" | "peer-closed" }>;
  unserve(linkId: string, serve: string): Promise<void>;
  read(linkId: string, ref: string, serve: string, offset: number, length: number): Promise<{ bytes: Uint8Array; size: number } | { error: string }>;
  /** Ranges the contact's apps ask, in every chat: the caller answers those of its own serves. */
  onAsk(listener: (linkId: string, ask: AppRangeAsk) => void): () => void;
  answer(linkId: string, answer: { app: string; request: number; bytes?: Uint8Array; size?: number; error?: "changed" | "gone" }): Promise<void>;
}

/**
 * Files the person picks for an app (WISP 1200 · Linked files), kept by the client as links, never copies, per app.
 * Its refusals are thrown as `"<code>: words"`: `cancelled`, `changed`, `gone`, `too-large`, `too-fast`.
 */
export interface LinkedFilesHost {
  /**
   * Asks the person with the client's own sheet and picker, then keeps links to what was picked. `signal` aborts when
   * the app stops: its sheet goes with it, and the pick is `cancelled`. A dialog the client cannot take back (Desktop's)
   * keeps nothing, and the app gets no other one until it is answered (`too-fast`).
   */
  pick(ref: string, title: string, options: { folder: boolean; accept: string[] }, signal?: AbortSignal): Promise<MiniAppLinkedFile[]>;
  /**
   * Every link the app keeps; where the browser must be asked again to read kept ones, the person is asked once (a sheet
   * that goes on `signal`, as pick's). `ask` false (the app is not on screen): nobody is asked, and a later list may ask.
   */
  list(ref: string, title: string, signal?: AbortSignal, ask?: boolean): Promise<MiniAppLinkedFile[]>;
  /**
   * The asking part of `list` alone: the person is asked about kept picks as `list` asks (once, a sheet that goes on
   * `signal`), and it answers once they did. The broker waits for it apart from the app's other reads, then lists
   * without asking. Absent: `list` asks itself, or asks nothing (Desktop).
   */
  askKept?(ref: string, title: string, signal?: AbortSignal): Promise<void>;
  /**
   * One link as `list` gives it (the person is not asked), or null for an id the app does not keep: what `files.serve`
   * reads, so serving one file of a library does not list every file. Absent: the broker finds it in `list`.
   */
  entry?(ref: string, id: string): Promise<MiniAppLinkedFile | null>;
  /** Bytes from `offset`, at most `length`: fewer at the end of the file. A copy the caller owns, which the broker hands to the app (transferred). */
  read(ref: string, id: string, offset: number, length: number): Promise<Uint8Array>;
  /** One link, or all of the app's with "all". */
  forget(ref: string, id: string): Promise<void>;
}

/** An installed app's entry, ready for the runner (the engine's `appEntry`). */
export interface AppEntry {
  ref: string;
  digest: string;
  version: string;
  title: string;
  permissions: string[];
  /** Where it shows (the manifest's `view`): in a 1:1 chat only, or full screen. Absent: `chat`. */
  view?: "chat" | "full";
  entry: string;
}

export interface ServicesPlatform {
  /** Mini-apps (WISP 1200), where this client runs them; absent or null where it does not (yet). */
  apps?: AppsPlatform | null;
  /** Something the user should know about this client, shown in the sidebar. */
  notice?: string;
  features: {
    /** Whether this client can reach web apps on the user's machine to share them. */
    shareLocalServices: boolean;
    /** Whether this client can display a contact's web app. */
    openServices: boolean;
    /**
     * Whether a contact's app opened here has its cookies kept by this client's page (the web, WISP 701): its script
     * reads none of them, and cookies its script sets never reach the app.
     */
    appCookiesInPage?: boolean;
    /** Whether this client can switch between local profiles (WISP 04). */
    profiles?: boolean;
  };
  subscribe(listener: () => void): () => void;
  /** Whether this peer is reachable at all right now. */
  isOnline(): boolean;
  setOnline(online: boolean): Promise<void>;
  getSharedServices(): SharedService[];
  /** Throws with a readable message when the target is not acceptable or access was denied. */
  shareService(name: string, target: string): Promise<void>;
  /**
   * Is a shared app's address not yet allowed on this device (the extension: one that came with a restored or moved
   * profile)? Its contacts are refused until `allowLocalAccess`, from a click. Left out where the share asked already.
   */
  localAccessNeeded?(target: string): Promise<boolean>;
  allowLocalAccess?(target: string): Promise<void>;
  removeService(id: string): Promise<void>;
  setServiceEnabled(id: string, enabled: boolean): Promise<void>;
  /** Grants or withdraws one contact's access to one service. Nobody is granted by default. */
  setServiceShared(id: string, peerPubKeyZ32: string, shared: boolean): Promise<void>;
  getPeer(peerPubKeyZ32: string): PeerLinkState | null;
  /** Which ways of paying the chat with this peer allows. */
  /** `networks`: for a way of paying, the networks this chat takes it on; the others are kept as they are. */
  setChatPaymentMethods(peerPubKeyZ32: string, methods: Partial<Record<PaymentMethodName, boolean>>, networks?: Partial<Record<PaymentMethodName, WalletNetwork[]>>): Promise<void>;
  /** Store-and-forward in the chat with this peer: accept held items from them, and hold items for them while they are away. */
  setChatHold(peerPubKeyZ32: string, enabled: boolean): Promise<void>;
  /** Where held items live: this profile's S3 storage and space (Profile → Backups); null turns holding off. */
  setHoldStorage(storage: { s3: import("@ghostly/browser/backup/s3").S3Config; space: string } | null): Promise<void>;
  connect(peerPubKeyZ32: string): void;
  openService(peerPubKeyZ32: string, serviceId: string): Promise<void>;
  /**
   * Opens a `lightning:` or `bitcoin:` link in a wallet on this device, where the platform has to do it
   * itself (the desktop app, the extension). Null where a plain link does it: the caller leaves the link alone.
   */
  openPaymentLink(uri: string): Promise<void> | null;
  /** Puts the app's window in or out of full screen, where the page's own full screen is off (Desktop on Linux). */
  readonly fullscreenWindow?: ((on: boolean) => Promise<void>) | null;
  /**
   * The system's share sheet for a link, where the platform has to show it itself (the desktop app).
   * Null where it does not: the page uses the Web Share API, or copies. Resolves to false when no sheet was shown.
   */
  shareText(text: string, anchor?: { x: number; y: number; width: number; height: number }): Promise<boolean> | null;
  /**
   * The clipboard's text read by the platform itself (the desktop app), for a paste button the user
   * just clicked. Null where the page reads it with `navigator.clipboard` instead. Use
   * `readClipboardText` in `clipboard.ts`, which picks the way and checks the click.
   */
  readClipboardText(): Promise<string> | null;
  /**
   * Files or a picture on the clipboard read by the platform itself (the desktop app), for a paste whose
   * event carried neither. Null where the paste event is the way. Use `nativePastedFiles` in `pastedFiles.ts`.
   */
  readClipboardFiles(): Promise<import("@ghostly/browser/host").ClipboardFiles> | null;
  /** Where calls get their media, when not from the page's own WebRTC (Ghostly Desktop on Linux). Null: the page's. */
  callMedia?(): import("@ghostly/core").CallMedia | null;
  /** Largest file that can be sent, in bytes. */
  maxFileBytes: number;
  /**
   * Starts sending and returns what to show in the chat. Progress comes through `getTransfer`.
   * `voice` makes it a voice message: the file then plays in the chat instead of being saved. `replyTo`: the id of the
   * message of this chat it answers, as a text reply names it (WISP 400 § Replies).
   */
  sendFile(peerPubKeyZ32: string, file: File, options?: { voice?: ChatFile["voice"]; video?: ChatFile["video"]; replyTo?: string }): Promise<{ timestamp: number; file: ChatFile }>;
  /**
   * Announces a file or a voice message in a group (WISP 503): its bytes are kept on this device first, then every
   * member sees it and fetches it from here, then from each other. Throws, with nothing kept, when the group refuses it.
   * `messageId`: the announcement's.
   */
  sendGroupFile?(groupId: string, file: File, options?: { voice?: ChatFile["voice"]; video?: ChatFile["video"]; replyTo?: string }): Promise<{ file: ChatFile; messageId?: string }>;
  /** Null when nothing is known about the transfer, e.g. after a restart. */
  retryFile?(fileId: string): Promise<void>;
  getTransfer(fileId: string): FileTransferState | null;
  /**
   * False for the first moments after the app starts, until the engine has its kept transfers back: until then a
   * file with no transfer may still be moving. Where left out, `getTransfer` always knows.
   */
  transfersRestored?(): boolean;
  /**
   * A transfer the engine shows none of, read from the file's record: a group's file waiting for its person's Download
   * (the engine keeps no transfer for it), a 1:1 file that ended failed, declined or cancelled before this run or long
   * enough ago in it. Null for any other file.
   */
  storedTransfer?(fileId: string): Promise<FileTransferState | null>;
  /** files/3: answers an offer, or pauses, resumes, cancels, sends again or asks again for a transfer. */
  fileAction?(fileId: string, action: FileAction): Promise<void>;
  /** Why a file of this size cannot go to this contact now, or null when it can (checked before sending). */
  fileTooLarge?(peerPubKeyZ32: string, size: number): string | null;
  /** The file to show or save, backed by storage. Null when it is gone, or too large to hand out here (see `saveFile`). */
  getFile(fileId: string): Promise<Blob | null>;
  /**
   * Whether this device holds a stored file's bytes: `here` (perhaps too large for `getFile`; `saveFile` saves it),
   * `gone`, or `left-out` (left out of the light backup this profile was restored from, WISP 05).
   */
  fileHeld?(fileId: string): Promise<FileHeld>;
  /**
   * A URL a `<video>` plays a stored file from without the page holding it (Desktop: served in ranges by Rust), for
   * a file `getFile` cannot hand out. Null where the platform cannot, or the file is gone. Call `release` when done.
   * Rejects with `NO_ROOM_TO_PLAY` (@ghostly/browser/shared/fileBytes) when the disk has no room for the copy the
   * player makes of it (Desktop on Linux): the file is offered to save instead.
   */
  streamFile?(fileId: string): Promise<{ url: string; release(): void } | null>;
  /**
   * Saves a copy through the system's save dialog, where the platform keeps files as real files (the desktop
   * app): true when saved, false when the person cancelled, null where the platform has no such dialog.
   * `name` is the name to suggest; the file's own name when left out.
   */
  saveFile?(fileId: string, name?: string): Promise<boolean | null>;
  /** Saves bytes made here (a voice message as MP3) the same way as `saveFile`: true, false, or null. */
  saveBlob?(blob: Blob, name: string): Promise<boolean | null>;
  /** Forgets a message this device deleted: the peer's copy of it and the bytes of any file it carried. */
  deleteMessage(peerPubKeyZ32: string, messageId: string): Promise<void>;
  wallet: WalletPlatform;
  getNetwork(): NetworkSettings | null;
  /** Saves the network settings given; `turn` left out keeps the TURN server as it is. */
  setNetwork(settings: Pick<NetworkSettings, "relays"> & { irohRelays?: string[] } & Partial<Pick<NetworkSettings, "turn" | "hyperdhtRelay" | "readRelays" | "pushRelay" | "relayOnly">>): Promise<void>;
}

export { servicesPlatform } from "./platformHost";
