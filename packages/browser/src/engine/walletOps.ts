import { buildBreezKey } from "./paymentAdapters/breezKey";
import type { UsdtPrepared } from "./paymentAdapters/usdt";
import { arkMode, barkMode, sparkMode, sparkNetworkFor, usdtMode } from "./paymentAdapters/walletModes";
import { lazyArkWallet, lazyBarkWallet, lazyFedimintWallet, lazySparkWallet, lazyUsdtWallet } from "./paymentAdapters/lazyWallet";
import { WalletPace } from "./paymentAdapters/walletPace";
import type { FedimintWallet } from "./paymentAdapters/fedimintWallet";
import type { FedimintPrepared } from "./paymentAdapters/fedimint";
import type { BarkPrepared } from "./paymentAdapters/bark";
import type { SparkPrepared } from "./paymentAdapters/spark";
import { PaymentCoordinator } from "./paymentAdapters/coordinator";
import { intentRepository } from "./paymentAdapters/persistence";
import type { ArkPrepared } from "./paymentAdapters/arkade";
import { CashuAdapter, swapSettledAt } from "./paymentAdapters/cashu";
import { AskBackoff } from "./askBackoff";
import type { CashuPrepared } from "./wallet";
import { CASHU_CARD, LightningCards } from "./paymentAdapters/providers/lightningCards";
import { BitcoinService, type BitcoinPrepared } from "./paymentAdapters/providers/bitcoinService";
import { cashuMint } from "./paymentAdapters/providers/cashuMint";
import { BREEZ_SOURCE, CASHU_MINT_SOURCE, normalizePhrase } from "./paymentAdapters/providers/ids";
import { hasSavedCustomProviders, loadedProviderRegistry, loadProviderRegistry } from "./paymentAdapters/providers/load";
import type { ProviderRegistry } from "./paymentAdapters/providers/registry";
import { onAdaptersChanged, registeredLightningProviders, registeredOnchainProviders } from "../plugins/registry";
import type { EngineApi } from "../shared/rpc";
import { BITCOIN_NETWORKS, TEST_USDT_FAUCET_AMOUNT, WALLET_NETWORKS, walletNetworkOf, type BitcoinNetwork, type PaymentNetworks, type PaymentReview, type PaymentTarget, type WalletNetwork } from "@ghostly/core";
import { ModeChanged, networkLabel, WrongNetworkError } from "./paymentAdapters/modeGate";
import { assertConfirmedReal, createTiming, WALLET_NAMES, createFailure, crossNetwork, paymentNetwork, paymentNetworksOf, walletInstances } from "./paymentAdapters/walletInstances";
import { migrateWalletNetworks } from "./paymentAdapters/walletNetworks";
import { perNetwork, type PerNetwork } from "./paymentAdapters/perNetwork";
import { engineError, engineText, parseEngineError } from "@ghostly/core";
import { type PaymentMethodName } from "@ghostly/core";
import { databaseName } from "../shared/idb";
import { readDeviceRecord } from "../devices/store";
import { sameValue } from "../../../../apps/ui/src/lib/sameValue";
import { type WalletHome } from "../devices/handoffWallets";
import { clearWalletHomes, readWalletHomes } from "../devices/walletHomes";
import { awayFrom, setAwayWallets, setSingleWriterGate, refuseAway } from "./paymentAdapters/away";
import { breezDatabaseInUse } from "./paymentAdapters/providers/breezDatabases";
import { journaledPayment } from "./paymentAdapters/providers/lightningService";
import { DEFAULT_MINTS, TEST_MINT, mintNetwork } from "../shared/mints";
import type {
  CashuOnchainQuoteRequest,
  CashuOnchainQuoteView,
  CashuOnchainSwapView,
  CashuOnchainWithdrawRequest,
  MintView,
  NetworkWalletsView,
  PendingOnchainSwapView,
  StoredLink,
  StoredPayment,
  TestCoinsResult,
  WalletAwaitingView,
  WalletCreate,
  WalletInstanceView,
  WalletOffer,
  WalletRemove,
  WalletTestCoins,
  WalletTx,
  WalletType,
  WalletView,
} from "../shared/types";
import { WALLET_TYPES } from "../shared/types";
import { forgetWallet, mainnetBalances, markBackedUp, observeBalances, putOff, type BackupReminders } from "../shared/backupReminder";
import { ENGLISH_REMOVAL, removalRisksFunds, walletRemoval } from "../shared/walletRemoval";
import { mintAwaiting, sentUntaken, walletAwaiting } from "./walletAwaiting";
import { TEST_COINS_SATS, faucetError } from "./paymentAdapters/testCoins";
import { groupLinkId, parsePayLink } from "./communityPay";
import { PaymentDesk, refusedLine } from "./payments";
import { CashuWallet, TEST_COINS_NOTE, normalizeMintUrl } from "./wallet";
import { paymentCue } from "./cues";
import { SETUP_NETWORK, WalletSetup } from "./walletSetup";
import { WALLET_CHANGE_MS, removalTiming, lossRefusal, PAYMENT_METHODS } from "./nodeTypes";
import type { GhostlyNode } from "./node";


export class WalletOps {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
  }

  paymentTimer:ReturnType<typeof setTimeout>|null=null;

  /**
   * The reviews whose outcome is still open (submitted, unknown), by id: what the payment poll asks about, so that it
   * does not read every review ever made every 10 s. `null` until the store was read once. An id is only ever added
   * from a read of the store or a change of a review, and leaves when the poll finds its review ended or gone.
   */
  openReviews: Set<string> | null = null;

  /**
   * The pace of each submitted payment whose outcome is still open: asked at 10 s while new, then twice as late up to
   * 10 min (as a payee retries a redeem). At the poll's own 10 s, a contact online whose redeems fail cost the mint 12
   * checkstates a minute for each such Cashu payment, and an on-chain payment waiting in the mempool its source 360
   * reads an hour (each with the Ark, Bark, Spark and USDT wallets read again), for as long as it stayed so. The
   * contact taking one says so at once.
   */
  readonly payAsk = new AskBackoff(10_000, 600_000);

  noteOpenReviews(reviews: readonly PaymentReview[]): void {
    const open = this.openReviews ??= new Set();
    for (const review of reviews) if (review.state === "submitted" || review.state === "unknown") open.add(review.id);
  }

  /** Every minute, the reviews no Approve can send any more are cancelled (dropStaleReviews). */
  staleReviewTimer?: ReturnType<typeof setInterval>;

  walletView: WalletView = { mints: [], balance: 0, history: [], feesPaid: 0 };

  /**
   * The kinds the setup is making now: an Ark, Bark or Spark wallet it makes is quiet, read on demand until it holds
   * something or is opened (see `ArkWallet.shown`).
   */
  readonly quietly = new Set<WalletType>();

  /** The Wallet page is open (`walletPage`), and the card it shows. */
  walletPageOpen = false;
  walletPageCard?: string;

  /** Every profile's default Mainnet wallets, each kind made once in the background (`NodeOptions.defaultWallets`). */
  readonly walletSetup = new WalletSetup({
    record: () => this.node.settings.walletSetup,
    save: async (record) => { this.node.settings = { ...this.node.settings, walletSetup: record }; await this.node.storage.putSettings(this.node.settings); },
    offer: async (type) => { await this.node.refreshWallet(); return this.walletView.offers?.find((o) => o.type === type && o.network === SETUP_NETWORK); },
    create: async (type) => { this.quietly.add(type); try { await this.node.walletCreate({ type, network: SETUP_NETWORK }); } finally { this.quietly.delete(type); } },
    changed: () => { this.walletView = { ...this.walletView, setup: this.walletSetup.view() }; this.node.metaChanged(); },
  });

  /**
   * When the Ark, Bark, Spark and USDT wallets' own timers may ask their servers: with the network switch on and the
   * window shown (walletPace.ts). The engine's `wake` and the switch turned on catch up what came due meanwhile.
   */
  readonly walletPace = new WalletPace(() => this.node.networkOn && !this.node.options.pageHidden?.());


  /**
   * Every wallet twice, one per network (real money, test coins), both open at once. Nothing is parked: a payment
   * goes through the wallet of its own network, and a wallet of one network never pays for the other.
   */
  // A balance read that found nothing new (`viewChanged` false, every 8-10 s) checks the receipts still waiting, and
  // leaves the wallet view as it is: making it again reads every review ever made. Ark, Bark, Spark and USDT then ask
  // only about the requests and receipts whose turn came (`reconcileArkReceipts(paced)`); a read that found news asks
  // every one.
  // Each kind's class loads with its first saved wallet, or when one is made (lazyWallet.ts): until then it answers empty.
  readonly usdtWallets = perNetwork((network) => lazyUsdtWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileUsdtReceipts(!viewChanged).catch(()=>{}); }, this.walletPace, () => this.walletPageOpen || this.desk.usdtReceiptWaiting(network)));

  readonly arkWallets = perNetwork((network) => lazyArkWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileArkReceipts(!viewChanged).catch(()=>{}); }, this.walletPace));

  readonly barkWallets = perNetwork((network) => lazyBarkWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileBarkReceipts(!viewChanged).catch(()=>{}); }, this.walletPace));

  readonly fedimintWallets = perNetwork((network) => lazyFedimintWallet(network, {
    changed: () => this.walletChanged(),
    // An invoice of a chat request was paid into the federation: the request is paid.
    received: (paymentId) => void this.desk.onLightningPaid({ paymentId }),
  }, () => this.node.options.fedimintSdk));

  readonly sparkWallets = perNetwork((network) => lazySparkWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileSparkReceipts(!viewChanged).catch(()=>{}); }, this.walletPace));

  /** What a call naming no network acts on (a caller from before wallets had their own): Mainnet. */
  net(network?: WalletNetwork): WalletNetwork { return network === "testnet" ? "testnet" : "mainnet"; }

  /** The Fedimint wallet that joined this federation, whichever network it is on. */
  fedimintOf(federation: string | undefined): FedimintWallet | undefined { return federation ? WALLET_NETWORKS.map((n) => this.fedimintWallets[n]).find((w) => w.federation(federation)) : undefined; }

  /** Fedimint ecash in a chat, through the wallet of the target's network: loaded with the first such payment. */
  async fedimintAdapter(target: { network: string }) {
    const { FedimintAdapter } = await import("./paymentAdapters/fedimint");
    return new FedimintAdapter(this.fedimintWallets[walletNetworkOf(target.network)], this.desk.fedimintPublisher);
  }

  /**
   * Every way of paying through the wallet of the payment's own network: the target's chain says which. A
   * network with no wallet refuses, so a test wallet never settles a request for real money.
   */
  readonly paymentCoordinator = new PaymentCoordinator(intentRepository, [{
    method:"usdt",
    prepare:(target,amount,feeCap)=>this.onNetworkOf(this.usdtWallets,"USDT",target).require().prepare(target,amount,feeCap),
    execute:(review,prepared,persist)=>this.onNetworkOf(this.usdtWallets,"USDT",review).require().execute(review,prepared as UsdtPrepared,persist),
    reconcile:(review,prepared)=>this.onNetworkOf(this.usdtWallets,"USDT",review).require().reconcile(review,prepared as UsdtPrepared),
  }, {
    method: "arkade",
    prepare: (target, amount, feeCap) => this.onNetworkOf(this.arkWallets,"Ark",target).require().prepare(target, amount, feeCap),
    execute: (review, prepared, persist) => this.onNetworkOf(this.arkWallets,"Ark",review).require().execute(review, prepared as ArkPrepared, persist),
    reconcile: (review, prepared,persist) => this.onNetworkOf(this.arkWallets,"Ark",review).require().reconcile(review, prepared as ArkPrepared,persist),
  }, {
    method: "bark",
    prepare: (target, amount, feeCap) => this.onNetworkOf(this.barkWallets,"Bark",target).require().prepare(target, amount, feeCap),
    execute: (review, prepared, persist) => this.onNetworkOf(this.barkWallets,"Bark",review).require().execute(review, prepared as BarkPrepared, persist),
    reconcile: (review, prepared) => this.onNetworkOf(this.barkWallets,"Bark",review).require().reconcile(review, prepared as BarkPrepared),
  }, {
    method: "spark",
    prepare: (target, amount, feeCap) => this.onNetworkOf(this.sparkWallets,"Spark",target).require().prepare(target, amount, feeCap),
    execute: (review, prepared, persist) => this.onNetworkOf(this.sparkWallets,"Spark",review).require().execute(review, prepared as SparkPrepared, persist),
    reconcile: (review, prepared) => this.onNetworkOf(this.sparkWallets,"Spark",review).require().reconcile(review, prepared as SparkPrepared),
  }, {
    method:"bitcoin",
    prepare:(target,amount,feeCap)=>this.bitcoins[walletNetworkOf(target.network)].adapter.prepare(target,amount,feeCap),
    execute:(review,prepared,persist)=>this.bitcoins[walletNetworkOf(review.network)].adapter.execute(review,prepared as BitcoinPrepared,persist),
    reconcile:(review,prepared,persist)=>this.bitcoins[walletNetworkOf(review.network)].adapter.reconcile(review,prepared as BitcoinPrepared,persist),
    release:(review,prepared)=>this.bitcoins[walletNetworkOf(review.network)].adapter.release!(review,prepared as BitcoinPrepared),
  }, {
    method:"fedimint",
    prepare:async(target,amount,feeCap)=>(await this.fedimintAdapter(target)).prepare(target,amount,feeCap),
    execute:async(review,prepared,persist)=>(await this.fedimintAdapter(review)).execute(review,prepared as FedimintPrepared,persist),
    reconcile:async(review)=>(await this.fedimintAdapter(review)).reconcile(review),
  }, {
    method:"cashu",
    prepare:(target,amount,feeCap)=>new CashuAdapter(this.wallet,(r,t)=>this.desk.recordCashu(r,t)).prepare(target,amount,feeCap),
    execute:(review,prepared,persist)=>new CashuAdapter(this.wallet,(r,t)=>this.desk.recordCashu(r,t),(id)=>this.desk.takingBack(id)).execute(review,prepared as CashuPrepared,persist),
    // With the intent's own save: a payment that never reached the mint is marked abandoned before its sats come back.
    reconcile:(review,prepared,persist)=>{
      if(!persist)throw new Error("A Cashu payment is reconciled with its intent saved");
      return new CashuAdapter(this.wallet,(r,t)=>this.desk.resendCashu(r,t),(id)=>this.desk.takingBack(id)).reconcile(review,prepared as CashuPrepared,persist);
    },
  }], (review) => {
    if (this.openReviews) this.node.noteOpenReviews([review]);
    if (review.state === "settled") this.node.feedback("confirmed", review.id);
    if (review.state === "failed") this.node.cueFeedback({ cue: "failed", key: review.id }, this.node.chatOf(review.linkId));
    void this.node.refreshWallet();
  });

  /**
   * The wallet of a payment's network, or a refusal naming what is missing: "no Testnet Ark wallet". The chain of
   * the target (or of the review, which is its target) decides; nothing else can.
   */
  onNetworkOf<W>(wallets: PerNetwork<W>, rail: string, target: { network: string }): W {
    const network = walletNetworkOf(target.network), wallet = wallets[network] as W & { configured?: boolean };
    if (wallet.configured === false) throw new Error(`This is a ${networkLabel(network)} payment, and you have no ${networkLabel(network)} ${rail} wallet: create one in Wallet → New`);
    return wallet;
  }

  /** One network's Cashu mints, primary first (the network the legacy page shows when none is named). */
  networkMints(network?: WalletNetwork): string[] {
    const wanted = this.node.net(network);
    return this.node.settings.mints.filter((mint) => mintNetwork(mint) === wanted);
  }

  readonly wallet = new CashuWallet(
    (network) => this.node.networkMints(network),
    {
      onChange: () => this.walletChanged(),
      // The mints settle their own invoices and payments; the Lightning journal learns it from here.
      onQuotePaid: (quote) => void this.lightnings[mintNetwork(quote.mint)].reportInvoicePaid(quote.invoice, { paymentId: quote.paymentId, mint: quote.mint }),
      onMeltResolved: (melt, paid, fee) => void this.lightnings[mintNetwork(melt.mint)].reportPaymentResolved(melt.request, paid, { paymentId: melt.paymentId, mint: melt.mint, fee }),
      onTestMintNeeded: async (mint) => void (await this.node.walletAddMint({ url: mint })),
      // A redeem finished after its call was over: the chat it belongs to learns of it, and ecash of ours that came
      // back this way ends its review as any ecash taken back does. The wallet waits for this before it lets the swap go.
      onSwapSettled: (swap, done) => this.desk.onSwapSettled(swap, done).then(() => (swap.payment?.direction === "out" ? this.reviewTakenBack(swap.payment.id) : undefined)),
      requestClosed: (paymentId) => this.node.requestClosed(paymentId),
    },
    () => this.node.settings.mints,
    {
      fetch: (...request) => (this.node.options.lnurlFetch ?? globalThis.fetch)(...request),
      resolveBdkDestination: async (network) => {
        await this.ensureProviders();
        const address = await this.bitcoins[network].receiveAddress();
        const view = this.bitcoins[network].view;
        const bitcoinNetwork =
          view.network && BITCOIN_NETWORKS.includes(view.network as BitcoinNetwork)
            ? (view.network as BitcoinNetwork)
            : undefined;
        const esplora = view.config?.esplora?.trim();
        return {
          address,
          ...(bitcoinNetwork ? { bitcoinNetwork } : {}),
          ...(esplora ? { esploraUrls: [esplora] } : {}),
        };
      },
      configuredChainContext: (network) => {
        const view = this.bitcoins[network]?.view;
        if (!view) return undefined;
        const bitcoinNetwork =
          view.network && BITCOIN_NETWORKS.includes(view.network as BitcoinNetwork)
            ? (view.network as BitcoinNetwork)
            : undefined;
        const esplora = view.config?.esplora?.trim();
        if (!bitcoinNetwork && !esplora) return undefined;
        return {
          ...(bitcoinNetwork ? { bitcoinNetwork } : {}),
          ...(esplora ? { esploraUrls: [esplora] } : {}),
        };
      },
    },
  );

  /** A chat request of ours that nobody is meant to pay any more: its invoice is asked about only once it expired. */
  requestClosed(paymentId: string): boolean {
    const request = this.desk.payment(paymentId);
    return request?.kind === "request" && request.direction === "out" && request.state !== "pending";
  }

  registry?: ProviderRegistry;

  providers(): ProviderRegistry {
    if (this.registry) return this.registry;
    if (this.node.options.providers) return this.registry = this.node.options.providers;
    const loaded = loadedProviderRegistry();
    if (loaded) return this.registry = loaded;
    return {
      get lightning() { return [cashuMint, ...registeredLightningProviders()]; },
      get onchain() { return [...registeredOnchainProviders()]; },
    };
  }

  async ensureProviders(): Promise<ProviderRegistry> {
    if (this.registry) return this.registry;
    if (this.node.options.providers) return this.registry = this.node.options.providers;
    this.registry = await loadProviderRegistry();
    for (const network of WALLET_NETWORKS) {
      this.lightnings[network].refreshOffered();
      this.bitcoins[network].refreshOffered();
    }
    return this.registry;
  }

  async loadWalletProviders(): Promise<void> {
    if (this.registry) return;
    await this.ensureProviders();
    if (this.walletsStarted) {
      for (const network of WALLET_NETWORKS) {
        void this.lightnings[network].ensureReady().catch(() => {});
        void this.bitcoins[network].ensureReady().catch(() => {});
      }
    }
    await this.node.refreshWallet();
  }

  /** A plugin registered or left after start: the pickers show the new list. */
  stopWatchingAdapters?: () => void;

  /** Read when a source connects, once the constructor has run. */
  readonly providerHost = (network: WalletNetwork) => ({ platform: this.node.options.platform ?? "web" as const, cashu: this.wallet, cashuBalance: () => this.walletView.networks?.[network].balance, fedimint: this.fedimintWallets[network], invoke: this.node.options.invoke });

  /**
   * The Lightning cards of each network, each through its own source (the Cashu mints, a node, a wallet connection).
   * A payment goes through the card picked for it; a request's invoice comes from the network's default for receiving.
   */
  readonly lightnings: PerNetwork<LightningCards> = perNetwork((network) => new LightningCards(network, {
    descriptors: () => this.node.providers().lightning,
    host: () => this.providerHost(network),
    hasMints: () => this.node.networkMints(network).length > 0,
    fetch: (...request) => (this.node.options.lnurlFetch ?? globalThis.fetch)(...request),
    sparkStorage: () => this.sparkWallets[network].adapter?.storage,
    events: {
      changed: () => this.walletChanged(),
      received: (op) => void this.desk.onLightningPaid(op),
      resolved: (op, paid) => void this.desk.onLightningResolved(op, paid),
      requestClosed: (paymentId) => this.node.requestClosed(paymentId),
    },
  }));

  /** On-chain Bitcoin of each network, through its active source: none until the person sets one up. */
  readonly bitcoins: PerNetwork<BitcoinService> = perNetwork((network) => new BitcoinService(network, () => this.node.providers().onchain, () => this.providerHost(network), () => { this.walletChanged(); void this.desk.reconcileBitcoinReceipts().catch(()=>{}); }));

  /**
   * The payments' sounds already said in this run (`confirmed:<id>`, `<cue>:<id>`). Every payment change walks every
   * payment: the engine's own window (`FEEDBACK_KEPT` facts of every kind) forgets the early ones after a day in busy
   * chats, and they would sound again. As many as the payments made in this run.
   */
  readonly paymentsHeard = new Set<string>();

  /** Whether this payment sound is said for the first time in this run (and from now on, it was). */
  heardOnce(key: string): boolean {
    if (this.paymentsHeard.has(key)) return false;
    this.paymentsHeard.add(key);
    return true;
  }


  readonly desk: PaymentDesk = new PaymentDesk(this.wallet, {
    onReviewedPaymentResult:async(id)=>{await this.node.reconcilePayment({id});},
    onReviewedPaymentRefused:async(id,reason,back)=>{
      const intent=await intentRepository.get(id);
      if(intent && ["submitted","unknown"].includes(intent.review.state))await intentRepository.put({...intent,review:{...intent.review,state:"failed",error:refusedLine(reason,back),...(back?{returned:back}:{})}});
      this.node.metaChanged();
    },
    getLink: (linkId) => this.node.paymentLink(linkId),
    groupOf: (linkId) => { const stored = this.node.links.get(linkId)?.stored; return stored?.group && !stored.groupEntry ? stored.group : parsePayLink(linkId)?.groupId; },
    // A community has no edges to its members: one frame the whole group carries.
    groupLinks: (groupId) => this.node.groups.isCommunityGroup(groupId) ? [groupLinkId(groupId)] : [...this.node.groupOps.memberEdges(groupId).values()],
    storeMessage: (message) => this.node.storeMessage(message),
    heldPaymentMethods: (linkId): PaymentMethodName[] | null => { const live = this.node.links.get(linkId); return live && this.node.deviceOps.holdingFor(live) ? this.node.hold.heldPaymentMethods(linkId) : null; },
    // What the contact allowed at the last session; before any, Cashu and Lightning, as a chat that negotiated nothing.
    acceptsNetwork: (linkId, method, network) => this.node.acceptsNetwork(this.node.links.get(linkId)?.stored, method, network),
    waitingPaymentMethods: (linkId): PaymentMethodName[] | null => {
      const live = this.node.links.get(linkId);
      if (!live?.stored.profile || !live.link || live.link.isDataLinkOpen || live.stored.group || this.node.chatOps.chatStopped(live)) return null;
      return (this.node.hold.lastPeerMethods(linkId) ?? ["cashu", "lightning"]).filter(m => m === "cashu" || m === "lightning");
    },
    holdRequest: (linkId, request, messageId) => this.node.hold.hold(linkId, { kind: "pay-req", id: request.id, messageId, ref: request.id, bytes: 1024, timestamp: request.timestamp }),
    onChange: () => {
      for (const payment of Object.values(this.desk.views())) {
        if (payment.kind === "payment" && payment.direction === "out" && payment.state === "settled" && payment.createdAt >= this.node.feedbackStartedAt) {
          if (this.heardOnce(`confirmed:${payment.id}`)) this.node.feedback("confirmed", payment.id);
        }
        const cue = paymentCue(payment, this.node.feedbackStartedAt);
        if (cue && this.heardOnce(`${cue.cue}:${cue.key}`)) this.node.cueFeedback(cue, this.node.chatOf(payment.group ? `group:${payment.group}` : payment.linkId));
      }
      void this.node.groupPayments.sync().catch(() => {});
      this.awaitingSoon();
      this.node.stateSnapshot.communityPaidMembers();
      this.node.metaChanged();
    },
    defaultNetwork: () => "mainnet",
  }, this.arkWallets, this.usdtWallets, this.barkWallets, perNetwork((network) => ({
    createInvoice: async (amount: number, paymentId: string, card?: string) => (await this.lightningCard(network, card)).createInvoice(amount, { paymentId }),
    quote: async (invoice: string, card?: string) => { const quote = await (await this.lightningCard(network, card)).quote(invoice); return { ...quote, mint: quote.source === CASHU_MINT_SOURCE ? quote.mint : undefined }; },
    pay: (quote: { quote: string }, note: string, paymentId: string) => this.lightningQuote(network, quote.quote).pay(quote.quote, { note, paymentId }),
    // "I paid": the source and the mints are asked now about this invoice alone (the others keep their pace), and the
    // federations; the request is paid only once one of them saw it. A test mint's invoice waits for that word
    // (StoredQuote `held`): it is let go when the contact named it.
    check: async (invoice: string, named: boolean) => { await Promise.all([this.lightnings[network].check(invoice), this.wallet.vouch(invoice, named), this.fedimintWallets[network].checkReceives()]); },
    // Every card journals a payment before its source is asked to spend: a restart reads what became of it there.
    interrupted: journaledPayment,
  })), this.bitcoins, this.fedimintWallets, perNetwork((network) => ({
    ready: () => !!this.sparkWallets[network].adapter,
    requestTarget: (amount: number, memo?: string) => this.sparkWallets[network].target(amount, memo),
    received: (target: PaymentTarget, amount: number, since: number, claimed: ReadonlySet<string>) => {
      const adapter = this.sparkWallets[network].adapter;
      return adapter && target.network === adapter.network ? adapter.received(target.address, amount, since, claimed) : Promise.resolve(undefined);
    },
    sync: async () => { await this.sparkWallets[network].adapter?.sync(); },
  })));


  /**
   * What each network's wallets still wait for (see `walletAwaiting`): open requests and invoices, paid invoices not
   * claimed yet, ecash sent and not taken. Read from the Cashu quotes, the Lightning journals and the payments.
   */
  /** What each network's wallets still wait for, and each mint on its own (`mints`, only the mints that wait for something). */
  async readAwaiting(): Promise<{ networks: Record<WalletNetwork, WalletAwaitingView[]>; mints: Map<string, WalletAwaitingView[]> }> {
    const quotes = await this.wallet.quotes(), payments = this.desk.records(), now = Date.now();
    // A chat is known gone only once the chats are loaded (`transfersRestored`): at a start, every chat is missing for a moment.
    const lost = this.node.transfersRestored ? await this.sentWithoutLine(payments) : undefined;
    const chatGone = lost && ((paymentId: string) => lost.has(paymentId));
    const out = {} as Record<WalletNetwork, WalletAwaitingView[]>;
    const mints = new Map<string, WalletAwaitingView[]>();
    for (const network of WALLET_NETWORKS) {
      const lightning = this.lightnings[network];
      out[network] = walletAwaiting({ network, mints: this.node.networkMints(network), quotes, lightningOps: await lightning.list(), lightningSource: lightning.view?.providerId, lightningCard: lightning.receivingId, lightningOwner: (op) => lightning.owner(op), payments, now, chatGone });
      for (const url of this.node.networkMints(network)) {
        const waits = mintAwaiting(url, { network, quotes, payments, now });
        if (waits.length) mints.set(url, waits);
      }
    }
    return { networks: out, mints };
  }


  /**
   * The ecash sent and not taken yet whose chat line, the bubble with its Take it back, is in no chat the person can
   * open (`WalletAwaitingView.chatGone`): its 1:1 chat deleted, or joined again by the same invite (the same id) without
   * its old history, or its group gone. Asked of the line itself, not of the link it went over: a member's edge closes
   * when they leave the group, and the line stays in the group's history.
   *
   * The line's id is the payment's own (`me_<createdAt>`, as `paymentMessage` reads it first); a member's is filed in
   * the group under the edge's id (`storeNewMessage`). An edge closed since says no more which group it was: every
   * group here is asked, one row each. A community's payment link with no member is no chat: never said gone.
   */
  async sentWithoutLine(payments: readonly StoredPayment[]): Promise<Set<string>> {
    const lost = new Set<string>();
    const sent = payments.filter(sentUntaken);
    if (!sent.length) return lost;
    let groups: string[] | undefined;
    const everyGroup = () => groups ??= this.node.groups.views().map((g) => g.id);
    const groupHere = (groupId: string) => !!this.node.groups.view(groupId);
    // Per chat, the rows to read: their ids and the payment each would carry.
    const asked = new Map<string, Map<string, string[]>>();
    const ask = (chat: string, id: string, paymentId: string) => {
      const ids = asked.get(chat) ?? new Map<string, string[]>();
      asked.set(chat, ids.set(id, [...ids.get(id) ?? [], paymentId]));
    };
    for (const p of sent) {
      const line = `me_${p.createdAt}`, stored = this.node.links.get(p.linkId)?.stored, pay = parsePayLink(p.linkId);
      if (pay && !pay.member) continue;
      lost.add(p.id);
      if (stored && !stored.group) ask(p.linkId, line, p.id);
      else if (stored?.group && stored.groupPeer && !stored.groupEntry) { if (groupHere(stored.group)) ask(`group:${stored.group}`, `${p.linkId}:${line}`, p.id); }
      else if (pay) { if (groupHere(pay.groupId)) ask(`group:${pay.groupId}`, `${p.linkId}:${line}`, p.id); }
      else if (!stored) for (const groupId of everyGroup()) ask(`group:${groupId}`, `${p.linkId}:${line}`, p.id);
    }
    for (const [chat, ids] of asked) {
      const keys = [...ids.keys()];
      const rows = await this.node.storage.getMessagesById(chat, keys);
      rows.forEach((row, i) => { for (const paymentId of ids.get(keys[i])!) if (row?.sender === "me" && row.paymentId === paymentId) lost.delete(paymentId); });
    }
    return lost;
  }


  /** A mint as the wallet page shows it, with what it still waits for when it does (asked about before it is removed). */
  withWaits(mints: readonly MintView[], waits: Map<string, WalletAwaitingView[]>): MintView[] {
    return mints.map(({ awaiting: _, ...mint }) => (waits.has(mint.url) ? { ...mint, awaiting: waits.get(mint.url) } : mint));
  }


  awaitingTimer?: ReturnType<typeof setTimeout>;

  /** A payment changed (a request made, paid or closed): what the wallets wait for is read again, soon. */
  awaitingSoon(): void {
    if (this.node.shuttingDown || !this.walletView.networks) return;
    clearTimeout(this.awaitingTimer);
    this.awaitingTimer = setTimeout(() => void this.readAwaiting().then((awaiting) => {
      const networks = this.walletView.networks;
      if (this.node.shuttingDown || !networks) return;
      // A new object: the page holds the state it was sent (on the web, this very one) and draws the wallets again only
      // when they differ from it; written into it, nothing would differ.
      const next = { ...networks };
      for (const network of WALLET_NETWORKS) next[network] = { ...networks[network], mints: this.withWaits(networks[network].mints, awaiting.mints), awaiting: awaiting.networks[network] };
      // Read again the same, the view stays the same object: each page is sent the wallet only when it is a new one.
      if (sameValue(next, networks)) return;
      this.walletView = { ...this.walletView, networks: next };
      this.node.metaChanged();
    }).catch(() => {}), 250);
  }


  /** The wallets' view being made, and the one more run asked for while it is (see `refreshWallet`). */
  walletRefresh: Promise<void> | undefined;

  walletRefreshAgain: Promise<void> | undefined;

  /**
   * The wallets' view made again. Every wallet that changes asks for it: a start asked 11 times in its first seconds,
   * each run reading every Cashu proof and every payment review ever made. A run in flight may have read
   * before what the caller changed, so callers meanwhile share one more run after it: each still waits for a view made
   * after it asked.
   */
  refreshWallet(): Promise<void> {
    if (!this.walletRefresh) {
      const run = this.walletRefresh = this.node.refreshWalletNow().finally(() => { if (this.walletRefresh === run) this.walletRefresh = undefined; });
      return run;
    }
    return this.walletRefreshAgain ??= this.walletRefresh.catch(() => {}).then(() => { this.walletRefreshAgain = undefined; return this.node.refreshWallet(); });
  }


  /** While `startWallets` opens the wallets: what they say changed is in the view it makes once they are open. */
  walletsOpening = false;

  walletChangeTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * A wallet says what it shows changed, and nobody waits for the view: the changes said within `WALLET_CHANGE_MS`
   * make one view. Opening, the wallets and their sources say so a dozen times within 150 ms.
   */
  walletChanged(): void {
    if (this.walletsOpening || this.walletChangeTimer) return;
    this.walletChangeTimer = setTimeout(() => { this.walletChangeTimer = undefined; if (!this.node.shuttingDown) void this.node.refreshWallet().catch(() => {}); }, WALLET_CHANGE_MS);
  }


  async refreshWalletNow(): Promise<void> {
    const networks = {} as Record<WalletNetwork, NetworkWalletsView>;
    let everything: WalletTx[] = [];
    const awaiting = await this.readAwaiting();
    const stored = await this.wallet.readStored();
    for (const network of WALLET_NETWORKS) {
      const view = await this.wallet.view(network, stored);
      everything = everything.concat(view.history);
      // A network's own story: test ecash is not mixed into the story of real money, nor the reverse.
      const history = view.history.filter((tx) => !tx.mint || mintNetwork(tx.mint) === network);
      networks[network] = { mints: this.withWaits(view.mints, awaiting.mints), balance: view.balance, setAside: view.setAside, openSwaps: view.openSwaps, swapsAmount: view.swapsAmount, unconfirmed: view.unconfirmed, ...(view.pendingOnchainSwaps ? { pendingOnchainSwaps: view.pendingOnchainSwaps } : {}), history, feesPaid: history.reduce((sum, tx) => sum + tx.fee, 0),
        ark: this.arkWallets[network].view, bark: this.barkWallets[network].view, fedimint: this.fedimintWallets[network].view, spark: this.sparkWallets[network].view,
        usdt: this.usdtWallets[network].view, lightning: this.lightnings[network].view, lightnings: this.lightnings[network].views(), bitcoin: this.bitcoins[network].view, awaiting: awaiting.networks[network] };
    }
    const wallets = this.withHomes(walletInstances(networks));
    // The flat fields are Mainnet's, for a caller from before wallets had their own network; `networks` has both.
    const intents = await intentRepository.reviews();
    // A review written past the coordinator (a wallet's backup restores its own) reaches the poll and the sweep from here.
    this.node.noteOpenReviews(intents);
    this.paymentCoordinator.notePending(intents);
    const before = this.walletView;
    this.walletView = { ...networks.mainnet, networks, wallets, offers: this.walletOffers(networks, wallets), intents, setup: this.walletSetup.view() };
    this.announcePaymentNetworks(wallets);
    for (const tx of everything) {
      const fresh = !this.node.walletFeedbackIds.has(tx.id);
      this.node.walletFeedbackIds.add(tx.id);
      if (this.node.walletFeedbackReady && fresh && tx.amount > 0 && tx.timestamp >= this.node.feedbackStartedAt) {
        // Get test coins is a Lightning receipt: ecash in carries a contact's memo, which may read the same.
        if (tx.kind === "lightning-in" || tx.kind === "ecash-in") this.node.feedback("coin", tx.id, undefined, false, tx.kind === "lightning-in" && tx.note === TEST_COINS_NOTE ? "testcoins" : undefined);
        if (tx.kind === "lightning-out" || tx.kind === "onchain-out") this.node.feedback("confirmed", tx.id);
      }
    }
    this.node.walletFeedbackReady = true;
    await this.node.observeBackups();
    // A view made again with nothing in it changed is the one before, the same object: every open page is sent the
    // whole wallet, its history included, each time it is a new one (`copyingSink`), and each payment saved asks for
    // one (`walletChanged`). Comparing costs a fraction of sending it to one page.
    if (this.walletView !== before && sameValue(this.walletView, before)) this.walletView = before;
    this.node.metaChanged();
  }


  /** Whether this profile's settings are read: before that, a reminder saved would write the defaults over them. */
  backupsLoaded = false;

  /** The backup reminders (shared/backupReminder): what the Mainnet balances change in them, saved when they do. */
  async observeBackups(): Promise<void> {
    if (this.backupsLoaded) {
      const view = this.walletView;
      const { records, changed } = observeBalances(this.node.settings.backupReminders ?? {}, mainnetBalances(view.wallets ?? [], view.networks?.mainnet), Date.now());
      if (changed) await this.saveBackups(records);
    }
    this.walletView = { ...this.walletView, backupReminders: this.node.settings.backupReminders ?? {} };
  }

  async saveBackups(records: BackupReminders): Promise<void> {
    this.node.settings = { ...this.node.settings, backupReminders: records };
    this.walletView = { ...this.walletView, backupReminders: records };
    await this.node.storage.putSettings(this.node.settings);
  }

  /** A wallet's phrase shown or its backup file made (once it answered): a copy of it exists, its reminder is over. */
  async copied<T>(type: WalletType, network: WalletNetwork | undefined, work: () => T | Promise<T>): Promise<T> {
    const result = await work();
    const net = this.node.net(network);
    if (net === "mainnet" && this.backupsLoaded) {
      await this.saveBackups(markBackedUp(this.node.settings.backupReminders ?? {}, { kind: "phrase", id: `${type}:${net}` }, Date.now()));
      this.node.metaChanged();
    }
    return result;
  }


  /** The backup reminder's "Later" on one Mainnet wallet, or a profile backup just made (see `EngineApi`). */
  async walletBackupReminder(params: { event: "later"; wallet: string } | { event: "profile" }): Promise<void> {
    const records = this.node.settings.backupReminders ?? {}, now = Date.now();
    if (params?.event === "profile") await this.saveBackups(markBackedUp(records, { kind: "profile" }, now));
    else if (params?.event === "later" && typeof params.wallet === "string") {
      const view = this.walletView;
      const held = mainnetBalances(view.wallets ?? [], view.networks?.mainnet).find((b) => b.id === params.wallet);
      if (!held) throw new Error("There is no such Mainnet wallet");
      await this.saveBackups(putOff(records, held.id, held.balance, now));
    } else throw new Error("Unknown backup reminder event");
    this.node.metaChanged();
  }

  async pollPaymentStatus():Promise<void> {
    if(this.node.shuttingDown)return;
    try {
      // The whole store once, when nothing has read it yet; after that, the open reviews alone.
      if(!this.openReviews)this.node.noteOpenReviews(await intentRepository.reviews());
      const open=this.openReviews!;
      this.payAsk.keepOnly(open);
      for(const id of [...open]){
        if(!this.payAsk.due(id,Date.now()))continue;
        const saved=await intentRepository.get(id),review=saved?.review;
        if(!review || !["submitted","unknown"].includes(review.state)){open.delete(id);continue;}
        // Each through its own network's wallet, once that one is open.
        const network=walletNetworkOf(review.network);
        // A Cashu payment at a mint that could not be loaded waits for that mint's next try, its own pace untouched: the
        // failure would be its read's only answer, and its mint is then asked at a pace of its own, whatever is due.
        const prepared=saved!.prepared as CashuPrepared;
        if(review.method==="cashu" && !prepared.abandoned && !prepared.spentElsewhere && !this.wallet.mintDue(prepared.mint,Date.now()))continue;
        if((review.method==="arkade" && !this.arkWallets[network].adapter) || (review.method==="bark" && !this.barkWallets[network].adapter) || (review.method==="spark" && !this.sparkWallets[network].adapter) || (review.method==="usdt" && !this.usdtWallets[network].adapter) || (review.method==="bitcoin" && !this.bitcoins[network].sources.active) || (review.method==="fedimint" && !this.fedimintWallets[network].federation(review.provider)))continue;
        const after=await this.node.reconcilePayment({id:review.id}).catch(()=>review);
        // Any payment, and a token out and not taken yet: new for its first minute. A swap with no token yet (its mint
        // gave no answer): new while it may still land, so the mint's word that it never did is asked at once after that.
        if(["submitted","unknown"].includes(after.state)){
          const sent=review.submittedAt ?? review.createdAt;
          this.payAsk.missed(id,Date.now(),Date.now()<(review.method==="cashu" && !prepared.token?swapSettledAt(review,prepared):sent+60_000));
        }
      }
    } finally {if(!this.node.shuttingDown)this.paymentTimer=setTimeout(()=>void this.node.pollPaymentStatus(),10000);}
  }


  /** Every wallet's stored state, loaded: the first half of what `start()` does for money. */
  async startWallets(): Promise<void> {
    // Which wallets are at home on another device (WISP 06 § Wallets that stay home): none of them opens here.
    await this.loadWalletHomes();
    // Every single-writer wallet asks before it opens its SDK, its retries included (WISP 06 § Wallets). Not before the
    // home marks were read (`homesUnknown`): until then any of them may be at home on another device.
    setSingleWriterGate(() => (this.homesUnknown ? Promise.resolve(false) : this.node.singleWriterTurn()));
    // Wallets stored the way they were before each had its own network take their network's key first. Nothing
    // is deleted: see walletNetworks.ts. The report names keys only.
    const migrated = await migrateWalletNetworks();
    if (migrated.moved.length || migrated.unreadable.length) console.info("[wallet] wallets moved to their network's key:", migrated.moved.map((m) => m.key).join(", ") || "none", migrated.unreadable.length ? `; left as they were: ${migrated.unreadable.join(", ")}` : "");
    this.walletsOpening = true;
    try {
      if (!this.node.options.providers && await hasSavedCustomProviders()) {
        await this.ensureProviders().catch((error: unknown) => console.warn("[wallet] wallet providers did not load:", error));
      }
      for (const network of WALLET_NETWORKS) {
        await this.arkWallets[network].start();
        await this.barkWallets[network].start();
        await this.fedimintWallets[network].start();
        await this.sparkWallets[network].start();
        await this.usdtWallets[network].start();
        await this.lightnings[network].start();
        await this.bitcoins[network].start();
      }
      await this.desk.start();
    } finally { this.walletsOpening = false; }
    // A Wallet page opened while they loaded reached the ones not loaded yet as nothing: they hear of it now.
    if (this.walletPageOpen) this.walletPage({ open: true, wallet: this.walletPageCard });
    await this.node.refreshWallet();
    // A run that stays off the network (`NodeOptions.offline`: a one-shot that only reads the store) asks the mints
    // nothing: their info, keysets and keys (three requests a read) and the polls went out, and no answer was waited for.
    if (!this.node.options.offline) this.wallet.start();
    void this.node.dropStaleReviews();
    this.staleReviewTimer ??= setInterval(() => void this.node.dropStaleReviews(), 60_000);
    this.stopWatchingAdapters ??= onAdaptersChanged(() => { if (!this.node.shuttingDown) for (const network of WALLET_NETWORKS) { this.lightnings[network].refreshOffered(); this.bitcoins[network].refreshOffered(); } });
    this.walletsStarted = true;
  }


  /** The wallets that exist, opened, and what was in flight looked at again: the second half. */
  openStartedWallets(): void {
    void this.node.pollPaymentStatus().catch(()=>{});
    this.openSourceWallets();
    // A wallet with one writer in the world opens only after a good turn read under 60 seconds old (WISP 06 § Wallets).
    void this.node.openSingleWriters();
    // Every profile gets the default Mainnet wallets it does not have yet, in the background (`WalletSetup`).
    void this.startWalletSetup().catch(() => {});
  }


  /** Wallets whose start waits for the home marks (`homesUnknown`): opened by the first good read. */
  sourcesWaiting = false;


  /** The Bitcoin source the person set up, and the token wallet: not single-writer wallets, but they have homes too. */
  openSourceWallets(): void {
    if (this.homesUnknown) { this.sourcesWaiting = true; return; }
    this.sourcesWaiting = false;
    for (const network of WALLET_NETWORKS) {
      void this.bitcoins[network].ensureReady();
      if (this.node.options.automaticWallets !== false) void this.usdtWallets[network].ensureReady();
    }
  }


  /**
   * The wallet setup, where the app runs it (`NodeOptions.defaultWallets`): a profile is brought to the current default
   * list once, then what is left is made. Where the app does not run it (the CLI, under test) nothing is made, and the
   * record is written only to remember a removed default wallet (`walletRemove`).
   */
  async startWalletSetup(): Promise<void> {
    const option = this.node.options.defaultWallets;
    const on = typeof option === "function" ? await option() : option === true;
    if (!on || this.node.shuttingDown) return;
    await this.walletSetup.begin();
  }


  /** Wallet page: try again to make a default wallet the setup could not make. */
  async walletSetupRetry({ type }: { type: WalletType }): Promise<void> {
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    await this.walletSetup.run(type);
  }


  /** Wallet page: the person does not want this default wallet made for them; it is not tried again. */
  async walletSetupDismiss({ type }: { type: WalletType }): Promise<void> {
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    await this.walletSetup.dismiss(type);
  }


  /**
   * Wallets at home on a device just removed (`afterDeviceRemoved`), by `walletHomes.ts` id: the next good read of the
   * home marks (`loadWalletHomes`) opens those it does not list away, so a read that fails opens none and the read
   * again opens them.
   */
  cameHome = new Set<string>();


  /**
   * Opens the wallets these ids name (`walletHomes.ts` ids), as start opens them: wallets at home on a device just
   * removed, here again (`cameHome`). Each still asks for its turn read where it has one writer in the world.
   */
  openCameHome(ids: string[]): void {
    if (!this.walletsStarted || this.node.limitedMode || this.node.shuttingDown) return;
    for (const id of ids) {
      const [type, network] = id.split(":") as [string, WalletNetwork];
      if (!WALLET_NETWORKS.includes(network)) continue;
      if (type === "lightning") void this.lightnings[network].recover().then(() => this.lightnings[network].ensureReady());
      else if (type === "bitcoin") void this.bitcoins[network].ensureReady();
      else if (type === "fedimint") void this.fedimintWallets[network].ensureReady().then(() => this.desk.resumeFedimint());
      else if (this.node.options.automaticWallets === false) continue;
      else if (type === "arkade") void this.arkWallets[network].ensureReady();
      else if (type === "bark") void this.barkWallets[network].ensureReady();
      else if (type === "spark") void this.sparkWallets[network].ensureReady();
      else if (type === "usdt") void this.usdtWallets[network].ensureReady();
    }
  }


  /** The wallet of a kind that can be quiet (Ark, Bark, Spark) on a network; undefined for any other kind. */
  quietWallet(type: WalletType, network: WalletNetwork): { shown(open: boolean, chosen?: boolean): void } | undefined {
    return type === "arkade" ? this.arkWallets[network] : type === "bark" ? this.barkWallets[network] : type === "spark" ? this.sparkWallets[network] : undefined;
  }


  /**
   * The Wallet page opened, showing the card `wallet` (a wallet's id, `bark:mainnet`), or closed (`open` false). A
   * quiet wallet is read while it is open, and the one whose card it shows is quiet no more. A USDT wallet is read at
   * once as it opens, and every 8 s while it is open.
   */
  walletPage({ open, wallet }: { open: boolean; wallet?: string }): void {
    const opened = open && !this.walletPageOpen;
    this.walletPageOpen = open;
    if (opened) for (const network of WALLET_NETWORKS) this.usdtWallets[network].hurry();
    this.walletPageCard = open ? wallet : undefined;
    for (const network of WALLET_NETWORKS) for (const type of ["arkade", "bark", "spark"] as const) this.quietWallet(type, network)!.shown(open, open && wallet === `${type}:${network}`);
  }


  /** Opens the wallets of a network that exist. None is made here: wallets are made one at a time, with New. */
  openWallets(network: WalletNetwork) {
    if (this.node.options.automaticWallets === false) return;
    void this.arkWallets[network].ensureReady();
    void this.barkWallets[network].ensureReady();
    void this.sparkWallets[network].ensureReady();
  }


  // -- wallets at home on another device (WISP 06 § Wallets that stay home) -------------------------------------------

  /** The home marks on this profile's wallet records, by wallet id. */
  walletHomes: Record<string, WalletHome> = {};

  /** The wallets at home on another device: their home's name, and when their coins expire. */
  awayWallets = new Map<string, { device: string; key: string; expiresAt?: number }>();


  /**
   * Reads the home marks and says which wallets are away from this device. A profile with no device set has no other
   * device: its marks are ignored, and every wallet is here.
   *
   * A read that fails (a storage error) never counts as "no marks", which would open here a wallet at home on another
   * device. The marks and the away wallets of the last good read stay as they were. Before any good read (at start, or
   * at the end of limited mode) there is nothing to keep, so it fails closed: `homesUnknown`, and no single-writer
   * wallet opens (the gate says no, `openSingleWriters` waits) nor the Bitcoin source or the token wallet, none
   * of them shown as away either. Either way it is read again, after 1 s, then twice as long each time up to a minute;
   * the first good read opens what waited, the wallets away from this device staying closed.
   */
  async loadWalletHomes(): Promise<boolean> {
    let homes: Record<string, WalletHome>;
    const away = new Map<string, { device: string; key: string; expiresAt?: number }>();
    try {
      homes = await readWalletHomes();
      if (!this.node.options.singleDevice) {
        const record = await readDeviceRecord(databaseName());
        const own = record?.ownSlot !== undefined ? record.deviceSet[record.ownSlot]?.key : undefined;
        // A mark that names a device the set no longer lists (a removal that stopped before it cleared the marks): taken off.
        const listed = new Set(record?.deviceSet.flatMap((slot) => (slot ? [slot.key] : [])) ?? []);
        if (record?.state === "active" && own && Object.values(homes).some((home) => !listed.has(home.key))) {
          if (await clearWalletHomes((key) => !listed.has(key)).catch(() => false)) homes = await readWalletHomes();
        }
        if (record && own) for (const [id, home] of Object.entries(homes)) {
          if (home.key === own) continue;
          const device = record.deviceSet.find((slot) => slot?.key === home.key)?.name ?? "";
          away.set(id, { device, key: home.key, ...(home.expiresAt !== undefined ? { expiresAt: home.expiresAt } : {}) });
        }
      }
    } catch {
      if (!this.homesRead) this.homesUnknown = true;
      this.readHomesAgain();
      return false;
    }
    this.walletHomes = homes;
    this.awayWallets = away;
    setAwayWallets(new Map([...away].map(([id, home]) => [id, home.device])));
    this.homesRead = true;
    this.homesUnknown = false;
    this.homesTries = 0;
    clearTimeout(this.homesTimer);
    this.homesTimer = undefined;
    if (this.walletsStarted && !this.node.limitedMode && !this.node.shuttingDown) {
      if (this.sourcesWaiting) this.openSourceWallets();
      if (this.node.singleWritersWaiting) void this.node.openSingleWriters();
      if (this.cameHome.size) {
        const ids = [...this.cameHome].filter((id) => !away.has(id));
        this.cameHome.clear();
        this.openCameHome(ids);
      }
    }
    return true;
  }


  /** A good read of the home marks was made (`loadWalletHomes`): a failed one keeps what it said. */
  homesRead = false;

  /** No good read of the home marks yet, and one failed: the wallets that may be away wait (`loadWalletHomes`). */
  homesUnknown = false;

  homesTries = 0;
  homesTimer: ReturnType<typeof setTimeout> | undefined;


  /** The home marks read again after a failed read, sooner the first times (1 s, 2 s, 4 s... a minute at most). */
  readHomesAgain(): void {
    if (this.homesTimer || this.node.shuttingDown) return;
    const wait = Math.min(60_000, 1_000 * 2 ** this.homesTries++);
    this.homesTimer = setTimeout(() => {
      this.homesTimer = undefined;
      if (this.node.shuttingDown) return;
      void this.loadWalletHomes().then((read) => { if (read && this.walletsStarted) return this.node.refreshWallet(); }).catch(() => {});
    }, wait);
  }


  /** The wallets as the deck shows them: one at home on another device says where. */
  withHomes(wallets: WalletInstanceView[]): WalletInstanceView[] {
    return wallets.map((wallet) => {
      const away = this.awayWallets.get(wallet.id);
      return away ? { ...wallet, home: away } : wallet;
    });
  }


  /** Which ways of paying one chat allows. */
  /** `networks`: for a way of paying, the networks this chat takes it on (the Accept side's cards); the others are kept. */
  async setChatPaymentMethods({ linkId, methods, networks }: { linkId: string; methods: Partial<Record<PaymentMethodName, boolean>>; networks?: Partial<Record<PaymentMethodName, WalletNetwork[]>> }): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live || !methods || Object.entries(methods).some(([m, on]) => !PAYMENT_METHODS.includes(m as PaymentMethodName) || typeof on !== "boolean")) throw new Error("Chat not found");
    if (networks && Object.entries(networks).some(([m, list]) => !PAYMENT_METHODS.includes(m as PaymentMethodName) || !Array.isArray(list) || !list.every((n) => n === "mainnet" || n === "testnet"))) throw new Error("Chat not found");
    const paymentMethods = { ...live.stored.paymentMethods, ...methods };
    const paymentNetworks = networks ? { ...live.stored.paymentNetworks, ...Object.fromEntries(Object.entries(networks).map(([m, list]) => [m, [...new Set(list)]])) } : live.stored.paymentNetworks;
    await this.node.storage.patchLink(linkId, { paymentMethods, ...(networks ? { paymentNetworks } : {}) });
    live.stored = { ...live.stored, paymentMethods, paymentNetworks };
    // A connected contact is told on the open session; nothing reconnects.
    live.link?.setPaymentMethods(paymentMethods);
    live.link?.setPaymentNetworks?.(this.chatNetworks(live.stored));
    this.node.capsChanged(linkId);
    this.node.chatChanged(linkId);
  }


  // -- wallet and payments --------------------------------------------------

  /**
   * `network`: the Cashu wallet it is added from. A mint's network is its own (a test mint is Testnet's, any other
   * Mainnet's): one of the other network is refused, never filed into that network's wallet (which it would make,
   * unseen from the wallet it was added from). A test mint or one on this machine is known by its address, and is
   * refused from Mainnet before it is contacted. Any other address is Mainnet's only by default: from Testnet it is
   * contacted first, so a typo or a server that is not a mint is named as such, and it is called a mint of real sats
   * only once it answered as a mint.
   */
  async walletAddMint({ url, primary, network }: { url: string; primary?: boolean; network?: WalletNetwork }): Promise<{ url: string; name: string }> {
    const other = !!network && mintNetwork(normalizeMintUrl(url)) !== network;
    if (other && network === "mainnet") throw engineError("testMintOnMainnet");
    const mint = await this.wallet.checkMint(url);
    if (other) throw engineError("realMintOnTestnet");
    const others = this.node.settings.mints.filter((m) => m !== mint.url);
    const known = others.length !== this.node.settings.mints.length;
    if (primary) await this.node.updateSettings({ settings: { mints: [mint.url, ...others] } });
    else if (!known) await this.node.updateSettings({ settings: { mints: [...others, mint.url] } });
    await this.node.refreshWallet();
    return mint;
  }


  /**
   * New → a type → a network: the wallet is made in one click, with the known-good defaults of that network, and
   * checked before its card appears: the server answers, the mint says who it is, the chain is the right one. On
   * failure nothing is saved and the error says what to try again. Types that need one thing (a Fedimint invite,
   * a Lightning or on-chain source's form) take it in `invite` or `providerId` + `values`.
   */
  async walletCreate(params: WalletCreate): Promise<WalletInstanceView> {
    const { type, network } = params;
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    if (network !== "mainnet" && network !== "testnet") throw new Error("Choose Mainnet or Testnet");
    // A wallet at home on another device is neither made again nor joined to here.
    if (type !== "lightning" && type !== "cashu") refuseAway(`${type}:${network}`, WALLET_NAMES[type]);
    if (type === "lightning" || type === "bitcoin") await this.ensureProviders();
    await this.node.refreshWallet();
    const offer = this.walletView.offers?.find((o) => o.type === type && o.network === network);
    if (offer && !offer.available) throw new Error(offer.reason ?? "This wallet cannot be made here");
    if (offer?.exists && type !== "lightning" && type !== "fedimint") throw new Error(`You already have a ${networkLabel(network)} ${WALLET_NAMES[type]} wallet`);
    const label = `${networkLabel(network)} ${WALLET_NAMES[type]}`;
    const quiet = this.quietly.has(type);
    let card: string | undefined;
    try {
      if (type === "cashu") await this.createCashu(network);
      else if (type === "arkade") await this.creating(this.arkWallets[network], () => this.arkWallets[network].createDefaultNow(quiet));
      else if (type === "usdt") await this.creating(this.usdtWallets[network], () => this.usdtWallets[network].createDefaultNow());
      else if (type === "bark") await this.creating(this.barkWallets[network], () => this.barkWallets[network].createDefaultNow(quiet));
      else if (type === "spark") await this.creating(this.sparkWallets[network], () => this.sparkWallets[network].create({ network: sparkNetworkFor(network), apiKey: params.apiKey }, quiet));
      else if (type === "fedimint") {
        if (!params.invite?.trim()) throw new Error("Paste the federation's invite code (fed11…)");
        await this.creating(this.fedimintWallets[network], () => this.fedimintWallets[network].join(params.invite!));
        void this.lightnings[network].ensureReady();
      } else {
        const sources = type === "lightning" ? (await this.lightningCard(network, undefined, true)).sources : this.bitcoins[network].sources;
        const providerId = params.providerId ?? "";
        const descriptor = sources.view.offered.find((d) => d.id === providerId);
        if (!descriptor) throw new Error(`Choose a ${type === "lightning" ? "Lightning" : "Bitcoin"} source that runs on ${networkLabel(network)}`);
        // What the person left blank takes the network's default (a BDK wallet's chain), the rest as typed.
        const values = { ...Object.fromEntries(descriptor.fields.flatMap((f) => f.defaults?.[network] ? [[f.name, f.defaults[network]!]] : [])), ...(params.values ?? {}) };
        if (type === "lightning" && providerId === BREEZ_SOURCE) await this.refuseAwayBreez(network, values.mnemonic);
        // Lightning: one more card, next to the network's others (the same source may be added again, not the same wallet).
        if (type === "lightning") card = await this.creating(this.lightnings[network], () => this.lightnings[network].add(providerId, values));
        else await this.creating(sources, () => sources.set(providerId, values));
      }
    } catch (error) {
      await this.node.refreshWallet();
      throw Object.assign(new Error(createFailure(label, error)), { cause: error });
    }
    await this.node.refreshWallet();
    const made = this.walletView.wallets?.find((w) => w.type === type && w.network === network && (card === undefined || w.card === card));
    if (!made) throw new Error(`The ${label} wallet did not come up. Nothing was lost: try again.`);
    // Made quietly while the Wallet page is open: it is read while the page stays open, as the others.
    if (quiet && this.walletPageOpen) this.quietWallet(type, network)?.shown(true, this.walletPageCard === made.id);
    // Made, by the first-run setup or by hand: the setup has nothing left to make of it (and never makes it again).
    await this.walletSetup.made(type, network);
    this.walletView = { ...this.walletView, setup: this.walletSetup.view() };
    return made;
  }


  /**
   * A creation that waits on the network gets `createTiming.timeoutMs`; then its waits are cut short, and what it did
   * decides (a wait cut short saves nothing). It is never raced: a wallet saved just in time is reported as made.
   */
  async creating<T>(wallet: { cutShort(): void; resume(): void }, work: () => Promise<T>): Promise<T> {
    let late = false;
    const timer = setTimeout(() => { late = true; wallet.cutShort(); }, createTiming.timeoutMs);
    try { return await work(); }
    catch (error) { throw late && error instanceof ModeChanged ? new Error("It did not answer in time") : error; }
    finally { clearTimeout(timer); wallet.resume(); }
  }


  /** A network's `limit` newest Cashu movements, as its wallet view's history, which keeps only the newest 100 (`wallet history --limit`). */
  walletHistory({ network, limit }: { network: WalletNetwork; limit: number }): Promise<WalletTx[]> {
    return this.wallet.history(network, limit);
  }


  /**
   * "Get test coins", pressed by the person on a Testnet wallet: a small fixed amount from that wallet's own faucet.
   * Cashu, and Lightning through the mints: the test mint pays an invoice asked of it on purpose. USDT: Aave's Sepolia
   * faucet, paid with the wallet's own test ETH. Never Mainnet; nothing else asks a faucet, Receive included.
   */
  async walletTestCoins({ type, network, card }: WalletTestCoins): Promise<TestCoinsResult> {
    if (network !== "testnet") throw new Error("Test coins are for Testnet wallets only");
    if (type === "cashu" || (type === "lightning" && ((await this.lightningCard("testnet", card)).view.providerId ?? CASHU_MINT_SOURCE) === CASHU_MINT_SOURCE)) {
      let got: { amount: number };
      try { got = await this.wallet.testCoins(TEST_COINS_SATS, "testnet"); }
      catch (error) { throw faucetError(error); }
      await this.node.refreshWallet();
      return { amount: got.amount, unit: "test sats" };
    }
    if (type === "usdt") {
      try { await this.usdtWallets.testnet.getTestTokens(); }
      catch (error) { throw faucetError(error); }
      // Aave's test USDT has 6 decimals, like USDT.
      return { amount: TEST_USDT_FAUCET_AMOUNT / 1e6, unit: "TEST-USDT", pending: true };
    }
    throw new Error("Ghostly cannot ask this wallet's faucet by itself: open it instead");
  }


  /**
   * Removes the `type` wallet of `network`, asked for by the person: its keys, its ecash and its config go, and so does
   * what every chat keeps about it (the network's place in its accepted ways of paying); every other wallet stays.
   * What was already paid to it is claimed first, then what it holds and what it still waits for are checked here
   * again, whatever the page showed: money on this device (or a balance that could not be read), and open requests or
   * invoices whose money would come to this device, are removed only with `acceptLoss`, the person's own confirmation
   * that it becomes unreachable. A payment through it that has not finished stops the removal. Its open requests are
   * closed, and their contacts told, so nobody pays them afterwards. Never logs a seed or a key.
   */
  async walletRemove({ type, network, acceptLoss, card: asked }: WalletRemove): Promise<void> {
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    if (network !== "mainnet" && network !== "testnet") throw new Error("Choose Mainnet or Testnet");
    await this.lightnings[network].start();
    // A Cashu swap its mint can settle now is settled first: what the removal says is then what is still open.
    if (type === "cashu") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.wallet.settleSwaps(this.node.networkMints(network)).catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, removalTiming.claimMs); })]);
      clearTimeout(timer);
    }
    await this.node.refreshWallet();
    // A Lightning card: the one named, else the network's default for receiving (a caller from before cards).
    const card = type === "lightning" ? asked ?? this.lightnings[network].receivingId : undefined;
    const lightningName = card !== undefined ? this.walletView.networks?.[network].lightnings?.find((c) => c.card === card)?.name : undefined;
    // What goes, as a noun: a card is a card, not "the … card wallet".
    const label = lightningName ? `${networkLabel(network)} Lightning card “${lightningName}”` : `${networkLabel(network)} ${WALLET_NAMES[type]} wallet`;
    if (!this.walletView.wallets?.some((w) => w.type === type && w.network === network && (card === undefined || w.card === card))) throw new Error(`There is no ${label} to remove`);
    // Its database is on its home device: removed there, never from here.
    refuseAway(type === "lightning" ? `lightning:${network}:${card}` : `${type}:${network}`, lightningName ?? WALLET_NAMES[type]);
    const first = walletRemoval(type, network, this.walletView.networks?.[network], this.walletView.intents, card);
    if (first.comesWith) throw new Error(`Lightning through the Cashu mints comes with your ${networkLabel(network)} Cashu wallet: remove that wallet to remove it`);
    // Ecash minted now is counted in what it holds, not deleted with its invoice.
    if (first.awaiting.length) { await this.claimPaid(type, network, card); await this.node.refreshWallet(); }
    const removal = first.awaiting.length ? walletRemoval(type, network, this.walletView.networks?.[network], this.walletView.intents, card) : first;
    if (removal.pending) throw new Error(`A payment through this wallet is not finished yet (${removal.pending}). Cancel it or wait for it to settle, then remove the wallet.`);
    if (removalRisksFunds(removal) && acceptLoss !== true) throw new Error(lossRefusal(label, removal));
    // Its open requests close first, while the chats still carry payment frames: once its last wallet goes, a chat
    // may have no way of paying left, and the contact would never hear of it.
    for (const item of removal.awaiting) if (item.kind === "request" && item.paymentId) await this.closeRequest(item.paymentId, `you removed the ${label} it was paid to`).catch(() => {});
    try {
      if (type === "cashu") {
        const mints = this.node.networkMints(network);
        // An open swap was named in what the person agreed to lose (`walletRemoval`'s `swap` item).
        await this.wallet.forget(mints, acceptLoss === true);
        await this.node.updateSettings({ settings: { mints: this.node.settings.mints.filter((m) => !mints.includes(m)) } });
      }
      else if (type === "arkade") await this.arkWallets[network].remove();
      else if (type === "bark") await this.barkWallets[network].remove();
      else if (type === "spark") await this.sparkWallets[network].remove();
      else if (type === "usdt") await this.usdtWallets[network].remove();
      else if (type === "fedimint") await this.fedimintWallets[network].remove();
      else if (type === "lightning") await this.lightnings[network].remove(card!);
      else await this.bitcoins[network].sources.clear();
    } finally {
      await this.node.refreshWallet();
    }
    // A default Mainnet kind removed is never made again by the setup (`WalletSetup.removed`), wherever it runs.
    await this.walletSetup.removed(type, network);
    // Another Lightning card of the network still takes what the chats accept on it.
    if (!this.walletView.wallets?.some((w) => w.type === type && w.network === network)) await this.forgetChatNetwork(type as PaymentMethodName, network);
    // Its backup reminder goes with it: another wallet of the kind has its own phrase, and asks again.
    const reminders = this.node.settings.backupReminders;
    if (reminders && type !== "lightning" && `${type}:${network}` in reminders) { await this.saveBackups(forgetWallet(reminders, `${type}:${network}`)); this.node.metaChanged(); }
  }


  /**
   * Before a wallet goes: its own rail is asked about what was paid to it (the mints about its quotes, the source about
   * its invoices, the chain or server about its requests), so money already there is claimed. Bounded: a mint or a
   * server that does not answer leaves what it holds as it was, still counted as awaited.
   */
  async claimPaid(type: WalletType, network: WalletNetwork, card?: string): Promise<void> {
    const work = type === "cashu" ? this.wallet.checkQuotes(this.node.networkMints(network))
      : type === "lightning" ? this.lightnings[network].card(card).reconcile()
      : type === "fedimint" ? this.fedimintWallets[network].checkReceives()
      : type === "bitcoin" ? this.desk.reconcileBitcoinReceipts()
      : type === "arkade" ? this.desk.reconcileArkReceipts()
      : type === "bark" ? this.desk.reconcileBarkReceipts()
      : type === "spark" ? this.desk.reconcileSparkReceipts()
      : this.desk.reconcileUsdtReceipts();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([work.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, removalTiming.claimMs); })]);
    clearTimeout(timer);
  }


  /** A request of ours closes for good (its wallet was removed): never sent again, taken back from the contact's storage too. */
  async closeRequest(paymentId: string, reason: string): Promise<void> {
    const request = this.desk.payment(paymentId);
    if (!request || !(await this.desk.close(paymentId, reason))) return;
    const message = await this.node.chatOps.paymentMessage(request.linkId, paymentId);
    if (message) await this.node.hold.forget(request.linkId, message.id).catch(() => {});
  }


  /**
   * What the chats keep about a way of paying on a network whose wallet was removed goes back to the default: a chat
   * that had that network off takes it again if a wallet of it is made later, and a way with no wallet left on any
   * network loses its on/off too. The choices about the other network stay. The contacts hear of it from the
   * paired-payments offer, which already names only the ways with a wallet.
   */
  async forgetChatNetwork(method: PaymentMethodName, network: WalletNetwork) {
    const left = (this.walletView.wallets ?? []).some((w) => w.type === method);
    for (const live of this.node.links.values()) {
      const stored = live.stored, list = stored.paymentNetworks?.[method];
      const paymentMethods = { ...stored.paymentMethods }, paymentNetworks = { ...stored.paymentNetworks };
      if (!left) { delete paymentMethods[method]; delete paymentNetworks[method]; }
      else if (list && !list.includes(network)) {
        const next = [...list, network];
        if (WALLET_NETWORKS.every((n) => next.includes(n))) delete paymentNetworks[method]; else paymentNetworks[method] = WALLET_NETWORKS.filter((n) => next.includes(n));
      }
      if (JSON.stringify([paymentMethods, paymentNetworks]) === JSON.stringify([{ ...stored.paymentMethods }, { ...stored.paymentNetworks }])) continue;
      await this.node.storage.patchLink(stored.id, { paymentMethods, paymentNetworks });
      live.stored = { ...stored, paymentMethods, paymentNetworks };
      live.link?.setPaymentMethods(paymentMethods);
      live.link?.setPaymentNetworks?.(this.chatNetworks(live.stored));
      this.node.capsChanged(stored.id);
      this.node.chatChanged(stored.id);
    }
    this.node.metaChanged();
  }


  /** Cashu of one network: its default mints, only those that answer. None answering is a failure, nothing added. */
  async createCashu(network: WalletNetwork) {
    if (this.node.networkMints(network).length) throw new Error(`You already have a ${networkLabel(network)} Cashu wallet`);
    const defaults = network === "testnet" ? [TEST_MINT] : DEFAULT_MINTS;
    const answered: string[] = [];
    let last: unknown;
    for (const url of defaults) {
      try { answered.push((await this.wallet.checkMint(url)).url); } catch (error) {
        // The app chose this mint: nobody typed its address, so there is none to check. It did not answer, as any server.
        const unreachable = error instanceof Error ? parseEngineError(error.message) : null;
        last = unreachable?.code === "mintUnreachable" ? Object.assign(engineError("hostUnreachable", unreachable.values), { cause: error }) : error;
      }
    }
    if (!answered.length) throw last instanceof Error ? last : new Error("No mint answered");
    // A mint of the other network stays where it is; these become this network's, the first one primary.
    await this.node.updateSettings({ settings: { mints: [...this.node.settings.mints.filter((m) => !answered.includes(m)), ...answered], mintsInitialized: true } });
  }


  /** What New can make on each network, and what is already there. */
  walletOffers(networks: Record<WalletNetwork, NetworkWalletsView>, wallets: WalletInstanceView[]): WalletOffer[] {
    const has = (type: WalletType, network: WalletNetwork) => wallets.some((w) => w.type === type && w.network === network);
    const offers: WalletOffer[] = [];
    for (const type of WALLET_TYPES) for (const network of WALLET_NETWORKS) {
      const view = networks[network];
      const base = { type, network, exists: has(type, network) };
      // Self-hosted builds without a Breez key ask for one.
      if (type === "spark" && network === "mainnet" && !buildBreezKey()) offers.push({ ...base, available: true, needs: "apiKey" });
      else if (type === "fedimint") offers.push({ ...base, available: true, needs: "invite" });
      else if (type === "lightning") {
        // A network takes several Lightning cards. The Cashu mints' one comes with a Cashu wallet, and is offered again
        // only to a network that has mints and no such card.
        const cards = this.lightnings[network], cashuCard = !cards.has(CASHU_CARD) && this.node.networkMints(network).length > 0;
        const providers = view.lightning?.offered.filter((d) => d.id !== CASHU_MINT_SOURCE || cashuCard) ?? [];
        const custom = (view.lightnings ?? []).some((c) => c.providerId !== CASHU_MINT_SOURCE);
        offers.push(providers.length ? { ...base, exists: custom, several: true, available: true, needs: "provider", providers } : { ...base, exists: custom, several: true, available: false, reason: `No Lightning source runs on ${networkLabel(network)} here yet` });
      } else if (type === "bitcoin") {
        const providers = view.bitcoin?.offered ?? [];
        offers.push(providers.length ? { ...base, available: true, needs: "provider", providers } : { ...base, available: false, reason: `No on-chain wallet runs on ${networkLabel(network)} here yet` });
      } else offers.push({ ...base, available: true });
    }
    return offers;
  }


  /** The networks of this profile's wallets, per way of paying: every chat tells its contact (paired-payments). */
  announcePaymentNetworks(wallets: WalletInstanceView[]) {
    // A wallet at home on another device takes no payment here: it is not offered to contacts.
    const key = JSON.stringify(paymentNetworksOf(wallets.filter((w) => !w.home)));
    if (key === this.announcedNetworks) return;
    this.announcedNetworks = key;
    for (const live of this.node.links.values()) live.link?.setPaymentNetworks?.(this.chatNetworks(live.stored));
  }

  announcedNetworks = "";

  /** What a chat announces: the networks of this profile's wallets, per way of paying, that the chat accepts. */
  chatNetworks(stored: StoredLink): PaymentNetworks {
    const mine = paymentNetworksOf((this.walletView.wallets ?? []).filter((w) => !w.home));
    return Object.fromEntries(Object.entries(mine).map(([method, networks]) => [method, networks!.filter((n) => this.node.acceptsNetwork(stored, method as PaymentMethodName, n))]));
  }

  /** This chat takes this way of paying on this network (a card on its Accept side). */
  acceptsNetwork(stored: StoredLink | undefined, method: PaymentMethodName, network: WalletNetwork): boolean {
    return stored?.paymentNetworks?.[method]?.includes(network) ?? true;
  }


  async walletSetPrimaryMint({ url }: { url: string }): Promise<void> {
    if (!this.node.settings.mints.includes(url)) return;
    await this.node.updateSettings({ settings: { mints: [url, ...this.node.settings.mints.filter((m) => m !== url)] } });
    await this.node.refreshWallet();
  }


  /**
   * Removes one mint of a Cashu wallet. Never one that holds sats, nor a network's last mint (that removes the Cashu
   * wallet: `walletRemove`). One that still waits for money (an invoice not paid yet, paid ecash not claimed) goes
   * only with `acceptLoss`: what is paid to it afterwards is claimed, but shows only once the mint is added again.
   */
  async walletRemoveMint({ url, acceptLoss }: { url: string; acceptLoss?: boolean }): Promise<void> {
    const network = mintNetwork(url);
    const mints = this.node.networkMints(network);
    if (mints.length === 1 && mints[0] === url) throw engineError("lastMint", { network: networkLabel(network) });
    if ((await this.wallet.balanceAt(url)) > 0) throw engineError("mintHoldsSats");
    const waits = async () => mintAwaiting(url, { network, quotes: await this.wallet.quotes(), payments: this.desk.records(), now: Date.now() });
    if ((await waits()).length) {
      // What was already paid to it is claimed first, even when the person agreed: sats that came in meanwhile are
      // what it holds now, and it is never removed holding them.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.wallet.checkQuotes([url]).catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, removalTiming.claimMs); })]);
      clearTimeout(timer);
      if ((await this.wallet.balanceAt(url)) > 0) { await this.node.refreshWallet(); throw engineError("mintHoldsSats"); }
      const awaiting = await waits();
      if (awaiting.length && acceptLoss !== true) {
        const listed = awaiting.map((a) => { const text = ENGLISH_REMOVAL.item(a.kind, ENGLISH_REMOVAL.sats(a.amount, network)); return text.charAt(0).toLowerCase() + text.slice(1); }).join("; ");
        throw new Error(`This mint still waits for money: ${listed}. Confirm that what is paid to it afterwards shows only once you add the mint again to remove it.`);
      }
    }
    await this.node.updateSettings({ settings: { mints: this.node.settings.mints.filter((m) => m !== url) } });
    await this.node.refreshWallet();
  }


  /**
   * `via: "cashu"`: ecash straight from the network's mints (the Cashu card). Otherwise the Lightning card named, or the
   * network's default for receiving.
   */
  async walletReceiveLightning({ amount, via, network, card }: { amount: number; via?: "cashu"; network?: WalletNetwork; card?: string }) {
    const n = this.node.net(network);
    // A new invoice is money the wallet now waits for: removing it must say so at once, not after something else changed.
    if (via === "cashu") {
      const quote = await this.wallet.receiveLightning(amount, undefined, n);
      this.awaitingSoon();
      return { quote: quote.quote, invoice: quote.invoice, expiresAt: quote.expiresAt, source: CASHU_MINT_SOURCE };
    }
    const created = await (await this.lightningCard(n, card)).createInvoice(amount);
    this.awaitingSoon();
    return { quote: created.paymentHash, invoice: created.invoice, expiresAt: created.expiresAt, paymentHash: created.paymentHash, source: created.source };
  }


  /**
   * The screen shows this invoice of ours (Receive): its mint or its Lightning card asks about it at the fast pace for a
   * while (`INVOICE_PACE.watchMs`), so a payment shows within seconds. The screen says it again while it shows it.
   */
  async walletWatchInvoice({ invoice, network }: { invoice: string; network?: WalletNetwork }) {
    if (typeof invoice !== "string" || !invoice.trim()) throw new Error("invoice is required");
    if (await this.wallet.watch(invoice)) return;
    await this.lightnings[this.node.net(network)].watch(invoice);
  }


  /**
   * `card`: the Lightning card that will pay; absent, the network's default one. `amount`: the sats chosen for an
   * invoice with no amount, which only the mints pay (`via: "cashu"`); a Lightning source refuses one.
   */
  walletQuoteInvoice({ invoice, via, network, card, amount }: { invoice: string; via?: "cashu"; network?: WalletNetwork; card?: string; amount?: number }) {
    const n = this.node.net(network);
    return via === "cashu" ? this.wallet.quoteInvoice(invoice, n, amount) : this.lightningCard(n, card).then((c) => c.quote(invoice));
  }


  /**
   * `confirmedReal`: the person confirmed a Mainnet payment as real money; without it one is refused. `linkId` +
   * `invoice`: the chat whose message held the invoice. Paid on Testnet, its contact is told (`sayInvoicePaid`): a test
   * mint's invoice counts only on the payer's word. Still pending, it is told once the payment settles.
   */
  async walletPayQuote({ quote, mint, note, confirmedReal, linkId, invoice }: { quote: string; mint: string; note?: string; confirmedReal?: boolean; linkId?: string; invoice?: string }) {
    // A quote of a Lightning card (each knows its own), or a melt quote the Cashu card asked the mints for.
    const network = WALLET_NETWORKS.find((n) => this.lightnings[n].withQuote(quote));
    const lightning = network && this.lightnings[network].withQuote(quote);
    assertConfirmedReal(network ?? mintNetwork(mint), confirmedReal);
    const paid = lightning ? await lightning.pay(quote, { note }) : await this.wallet.payQuote(quote, mint, note);
    if (linkId && invoice && (network ?? mintNetwork(mint)) === "testnet") this.desk.sayInvoicePaid(linkId, invoice, { pending: !paid });
    // Answered with the wallets' view made after the payment: a view started while the mints split the coins for it
    // could read their inputs as set aside, and the card's recent list as it is now. A caller that reads the view next
    // (the CLI's `pay` and `wallet list`) reads what the payment left.
    await this.node.refreshWallet().catch(() => {});
    return { paid };
  }


  /** A Lightning address or LNURL (LUD-16, LUD-06): resolved here, in the engine, so every platform fetches the same way. */
  lnurlResolve({ text, network }: { text: string; network?: WalletNetwork }) { return this.lightnings[this.node.net(network)].resolveDestination(text); }

  lnurlInvoice({ id, amount, comment, network }: { id: string; amount: number; comment?: string; network?: WalletNetwork }) { return this.lightnings[this.node.net(network)].destinationInvoice(id, amount, comment); }

  /** A Lightning card of a network (the default for receiving without `card`), once the network's cards are open. */
  /**
   * A Lightning card of the network (the default for receiving without `card`). One at home on another device is
   * refused (WISP 06 § Wallets that stay home): its source is never connected, paid through or changed here.
   * `anyCard`: only the network's list of sources is wanted (New), not a card to use.
   */
  async lightningCard(network: WalletNetwork, card?: string, anyCard = false) {
    const cards = this.lightnings[network];
    await cards.start();
    const id = card ?? cards.receivingId;
    if (!anyCard) refuseAway(`lightning:${network}:${id}`, this.walletView.networks?.[network].lightnings?.find((c) => c.card === id)?.name || WALLET_NAMES.lightning);
    return cards.card(card);
  }


  /**
   * A Breez Lightning card from this phrase would open the Breez wallet of a Spark wallet or Breez card at home on
   * another device (one phrase, one database in a profile, `breezDatabaseInUse`): two writers. Refused.
   */
  async refuseAwayBreez(network: WalletNetwork, mnemonic: string | undefined): Promise<void> {
    if (!mnemonic) return;
    const name = await breezDatabaseInUse(network === "mainnet" ? "bitcoin" : "regtest", normalizePhrase(mnemonic));
    if (awayFrom(`spark:${network}`) !== undefined && (await this.sparkWallets[network].breezDatabase().catch(() => undefined)) === name) refuseAway(`spark:${network}`, WALLET_NAMES.spark);
    for (const [id, other] of (await this.lightnings[network].handoffFacts().catch(() => null))?.breez ?? []) if (other === name) refuseAway(id, WALLET_NAMES.lightning);
  }

  /** The Lightning card that holds this quote, or a refusal: nothing is paid without one. */
  lightningQuote(network: WalletNetwork, quote: string) {
    const card = this.lightnings[network].withQuote(quote);
    if (!card) throw new Error("This quote is no longer valid: check the invoice again");
    return card;
  }


  checkPayment(params: { linkId: string; paymentId: string }) { return this.desk.checkPayment(params); }


  /**
   * A card's source with new values of its form (secrets are sealed): the same provider only, a card keeps its source.
   * Without `card` (a caller from before cards), "this network's Lightning goes through `providerId`": the card of
   * that very wallet, or a new one, becomes the default for receiving.
   */
  async lightningSetSource({ providerId, values, network, card }: { providerId: string; values: Record<string, string>; network?: WalletNetwork; card?: string }) {
    if (providerId !== CASHU_MINT_SOURCE) await this.ensureProviders();
    const cards = this.lightnings[this.node.net(network)];
    if (providerId === BREEZ_SOURCE) await this.refuseAwayBreez(this.node.net(network), values?.mnemonic);
    const target = await this.lightningCard(this.node.net(network), card, card === undefined);
    if (card !== undefined) {
      if (target.view.providerId !== providerId || providerId === CASHU_MINT_SOURCE) throw new Error("A card keeps its source: add another card with New");
      await target.sources.set(providerId, values);
    } else if (providerId === CASHU_MINT_SOURCE) await this.node.lightningClearSource({ network });
    else {
      const same = await cards.findSame(providerId, values);
      // A card at home on another device is never this device's default for receiving (as in lightningSetReceive).
      if (same) refuseAway(`lightning:${this.node.net(network)}:${same}`, this.walletView.networks?.[this.node.net(network)].lightnings?.find((c) => c.card === same)?.name || WALLET_NAMES.lightning);
      await cards.setReceive(same ?? (await cards.add(providerId, values)));
    }
    await this.node.refreshWallet();
  }

  /**
   * Back to the Cashu mints (a caller from before cards): the card named, else the default for receiving, is removed,
   * and the Cashu card becomes the default for receiving. A card at home on another device is removed there, never
   * from here (as `walletRemove`).
   */
  async lightningClearSource(params?: { network?: WalletNetwork; card?: string }) {
    const network = this.node.net(params?.network), cards = this.lightnings[network];
    await cards.start();
    const id = params?.card ?? cards.receivingId;
    refuseAway(`lightning:${network}:${id}`, this.walletView.networks?.[network].lightnings?.find((c) => c.card === id)?.name || WALLET_NAMES.lightning);
    if (id !== CASHU_CARD) await cards.remove(id);
    if (!cards.has(CASHU_CARD) && this.node.networkMints(network).length) await cards.add(CASHU_MINT_SOURCE, {});
    if (cards.has(CASHU_CARD) && this.node.networkMints(network).length) await cards.setReceive(CASHU_CARD);
    await this.node.refreshWallet();
  }

  async lightningRetrySource(params?: { network?: WalletNetwork; card?: string }) { await this.ensureProviders(); await (await this.lightningCard(this.node.net(params?.network), params?.card)).sources.retryNow(); await this.node.refreshWallet(); }

  async lightningReconfigureSource({ values, network, card }: { values: Record<string, string>; network?: WalletNetwork; card?: string }) { await this.ensureProviders(); await (await this.lightningCard(this.node.net(network), card)).sources.reconfigure(values); await this.node.refreshWallet(); }

  async lightningRefresh(params?: { network?: WalletNetwork; card?: string }) { const lightning = await this.lightningCard(this.node.net(params?.network), params?.card); await lightning.sources.refresh(); await lightning.reconcile(); }

  /** Makes a card its network's default for receiving: chat requests and Receive use it unless another is picked. */
  async lightningSetReceive({ network, card }: { network: WalletNetwork; card: string }) {
    // A card at home on another device cannot receive here, so it is never this device's default for receiving.
    refuseAway(`lightning:${this.node.net(network)}:${card}`, this.walletView.networks?.[this.node.net(network)].lightnings?.find((c) => c.card === card)?.name || WALLET_NAMES.lightning);
    await this.lightnings[this.node.net(network)].setReceive(card); await this.node.refreshWallet();
  }

  async lightningRename({ network, card, name }: { network: WalletNetwork; card: string; name: string }) { await this.lightnings[this.node.net(network)].rename(card, name); await this.node.refreshWallet(); }

  /**
   * The on-chain source of a network at home on another device (a Bitcoin Core wallet stays home, WISP 06 § Wallets
   * that stay home) is never set, cleared, retried or reconfigured here: each would write over the record its home
   * device runs from, or connect to a wallet only that device may use.
   */
  refuseAwayBitcoin(network: WalletNetwork): void {
    refuseAway(`bitcoin:${network}`, WALLET_NAMES.bitcoin);
  }

  async bitcoinSetSource({ providerId, values, network }: { providerId: string; values: Record<string, string>; network?: WalletNetwork }) { this.refuseAwayBitcoin(this.node.net(network)); await this.ensureProviders(); await this.bitcoins[this.node.net(network)].sources.set(providerId, values); await this.node.refreshWallet(); }

  async bitcoinClearSource(params?: { network?: WalletNetwork }) { this.refuseAwayBitcoin(this.node.net(params?.network)); await this.bitcoins[this.node.net(params?.network)].sources.clear(); await this.node.refreshWallet(); }

  async bitcoinRetrySource(params?: { network?: WalletNetwork }) { this.refuseAwayBitcoin(this.node.net(params?.network)); await this.ensureProviders(); await this.bitcoins[this.node.net(params?.network)].sources.retryNow(); await this.node.refreshWallet(); }

  async bitcoinReconfigureSource({ values, network }: { values: Record<string, string>; network?: WalletNetwork }) { this.refuseAwayBitcoin(this.node.net(network)); await this.ensureProviders(); await this.bitcoins[this.node.net(network)].sources.reconfigure(values); await this.node.refreshWallet(); }

  async bitcoinReceiveAddress(params?: { network?: WalletNetwork }) { const address = await this.bitcoins[this.node.net(params?.network)].receiveAddress(); await this.node.refreshWallet(); return address; }

  bitcoinRefresh(params?: { network?: WalletNetwork }) { return this.bitcoins[this.node.net(params?.network)].sources.refresh(); }


  async walletInspectCashu({ text }: { text: string }) {
    return { inspection: await this.wallet.inspect(text) };
  }


  async walletReceiveToken({ token }: { token: string }) {
    const { amount, fee } = await this.wallet.receiveToken(token.trim());
    return { amount, fee };
  }


  /** `network`: only that network's Cashu wallet (its mints). */
  walletExport(params?: { network?: WalletNetwork }) {
    return this.wallet.exportTokens(params?.network ? this.node.networkMints(params.network) : undefined);
  }


  /**
   * A backup goes into the wallet of its own network, whichever was asked: the file says which, and a wallet of the
   * other network refuses it untouched (WrongNetworkError) before this hands it on.
   */
  async restoreInto<W, R>(wallets: PerNetwork<W>, network: WalletNetwork | undefined, restore: (wallet: W) => Promise<R>): Promise<{ wallet: W; result: R }> {
    const kind = wallets === (this.arkWallets as unknown) ? "arkade" : wallets === (this.barkWallets as unknown) ? "bark" : wallets === (this.sparkWallets as unknown) ? "spark" : wallets === (this.usdtWallets as unknown) ? "usdt" : wallets === (this.fedimintWallets as unknown) ? "fedimint" : null;
    if (kind) refuseAway(`${kind}:${this.node.net(network)}`, WALLET_NAMES[kind]);
    const first = wallets[this.node.net(network)];
    try { return { wallet: first, result: await restore(first) }; }
    catch (error) {
      if (!(error instanceof WrongNetworkError)) throw error;
      const wallet = wallets[error.network];
      return { wallet, result: await restore(wallet) };
    }
  }


  // Each wallet call acts on one network's wallet: the one named, else the legacy page's. A create names its chain,
  // and so its network.
  usdtCreate(params: Parameters<EngineApi["usdtCreate"]>[0]) { return this.usdtWallets[usdtMode(params.network)].create(params); }

  usdtUnlock(params: { password: string; network?: WalletNetwork }) { return this.usdtWallets[this.node.net(params.network)].unlock(params.password); }

  usdtReveal(params: { password?: string; network?: WalletNetwork }) { return this.node.copied("usdt", params?.network, () => this.usdtWallets[this.node.net(params?.network)].reveal(params?.password)); }

  usdtLock(params?: { network?: WalletNetwork }) { return this.usdtWallets[this.node.net(params?.network)].lock(); }

  usdtRefresh(params?: { network?: WalletNetwork }) { return this.usdtWallets[this.node.net(params?.network)].refresh(); }

  usdtExportBackup(params: { password: string; network?: WalletNetwork }) { return this.node.copied("usdt", params.network, () => this.usdtWallets[this.node.net(params.network)].exportBackup(params.password)); }

  async usdtRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.usdtWallets, params.network, (w) => w.restoreBackup(params.text, params.password)); await wallet.ensureReady(); }

  arkCreate(params: Parameters<EngineApi["arkCreate"]>[0]) { return this.arkWallets[arkMode(params.network)].create(params); }

  arkUnlock(params: { password: string; network?: WalletNetwork }) { return this.arkWallets[this.node.net(params.network)].unlock(params.password); }

  arkLock(params?: { network?: WalletNetwork }) { return this.arkWallets[this.node.net(params?.network)].lock(); }

  arkBackup(params: { password?: string; network?: WalletNetwork }) { return this.node.copied("arkade", params?.network, () => this.arkWallets[this.node.net(params?.network)].backup(params?.password)); }

  arkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.node.copied("arkade", params.network, () => this.arkWallets[this.node.net(params.network)].exportBackup(params.password)); }

  async arkRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.arkWallets, params.network, (w) => w.restoreBackup(params.text, params.password)); await wallet.ensureReady(); }

  arkRefresh(params?: { network?: WalletNetwork }) { return this.arkWallets[this.node.net(params?.network)].refresh(); }

  arkRecover(params?: { network?: WalletNetwork }) { return this.arkWallets[this.node.net(params?.network)].recover(); }

  barkCreate(params: Parameters<EngineApi["barkCreate"]>[0]) { return this.barkWallets[barkMode(params.network)].create(params); }

  barkBackup(params?: { network?: WalletNetwork }) { return this.node.copied("bark", params?.network, () => this.barkWallets[this.node.net(params?.network)].backup()); }

  barkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.node.copied("bark", params.network, () => this.barkWallets[this.node.net(params.network)].exportBackup(params.password)); }

  async barkRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.barkWallets, params.network, (w) => w.restoreBackup(params.text, params.password)); await wallet.ensureReady(); }

  barkRefresh(params?: { network?: WalletNetwork }) { return this.barkWallets[this.node.net(params?.network)].refresh(); }

  barkBoard(params?: { network?: WalletNetwork }) { return this.barkWallets[this.node.net(params?.network)].board(); }

  /** An invite's federation is on one network: the wallet of that network previews and joins it. */
  async fedimintPreview(params: { invite: string; network?: WalletNetwork }) { return (await this.restoreInto(this.fedimintWallets, params.network, (w) => w.preview(params.invite))).result; }

  async fedimintJoin(params: { invite: string; recover?: boolean; network?: WalletNetwork }) {
    const { wallet, result } = await this.restoreInto(this.fedimintWallets, params.network, (w) => w.join(params.invite, { recover: !!params.recover }));
    void this.lightnings[wallet.network].ensureReady();
    return result;
  }

  fedimintLeave(params: { federation: string }) { return (this.node.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet).leave(params.federation); }

  /** Asked to read again: a federation waiting to be opened again is tried now too. */
  async fedimintRefresh(params?: { network?: WalletNetwork }) { for (const network of params?.network ? [params.network] : WALLET_NETWORKS) { this.fedimintWallets[network].wake(); await this.fedimintWallets[network].refresh(); } }

  /** `confirmedReal`: notes of a Mainnet federation are real money, handed over as text; without it they are refused. */
  async fedimintSpendNotes(params: { federation: string; amount: number; confirmedReal?: boolean }) {
    const wallet = this.node.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet;
    // Mainnet when the wallet is, or when the federation itself says Bitcoin: either one is real money.
    const network = wallet.network === "mainnet" || wallet.federation(params.federation)?.network === "bitcoin" ? "mainnet" : wallet.network;
    assertConfirmedReal(network, params.confirmedReal);
    const { notes, operationId } = await wallet.spendNotes(params.federation, params.amount);
    return { notes, operation: operationId };
  }

  /** Pasted notes go to the wallet that joined their federation, whichever network it is on. */
  async fedimintReceiveNotes(params: { notes: string; network?: WalletNetwork }) {
    for (const network of WALLET_NETWORKS) {
      const wallet = this.fedimintWallets[network];
      if (await wallet.inspectNotes(params.notes).catch(() => null)) return wallet.receiveNotes(params.notes);
    }
    return this.fedimintWallets[this.node.net(params.network)].receiveNotes(params.notes);
  }

  fedimintInvoice(params: { federation: string; amount: number; memo?: string }) { return (this.node.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet).createInvoice(params.federation, params.amount, params.memo ?? "").then(({ invoice }) => ({ invoice })); }

  fedimintTakeBack(params: { federation: string; operation: string }) { return (this.node.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet).takeBack(params.federation, params.operation); }

  fedimintBackup(params?: { network?: WalletNetwork }) { return this.node.copied("fedimint", params?.network, () => this.fedimintWallets[this.node.net(params?.network)].backup()); }

  fedimintExportBackup(params: { password: string; network?: WalletNetwork }) { return this.node.copied("fedimint", params.network, () => this.fedimintWallets[this.node.net(params.network)].exportBackup(params.password)); }

  async fedimintRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { return (await this.restoreInto(this.fedimintWallets, params.network, (w) => w.restoreBackup(params.text, params.password))).result; }

  fedimintRestorePhrase(params: { mnemonic: string; invites: string[]; network?: WalletNetwork }) { return this.fedimintWallets[this.node.net(params.network)].restorePhrase(params.mnemonic, params.invites); }

  /** A Spark wallet on the chain named (Mainnet with a Breez API key), or one restored from a phrase. */
  async sparkCreate(params: Parameters<EngineApi["sparkCreate"]>[0]) { await this.sparkWallets[sparkMode(params.network)].create(params); }

  async sparkBackup(params?: { network?: WalletNetwork }) { const { mnemonic, network } = await this.node.copied("spark", params?.network, () => this.sparkWallets[this.node.net(params?.network)].backup()); return { mnemonic, network }; }

  sparkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.node.copied("spark", params.network, () => this.sparkWallets[this.node.net(params.network)].exportBackup(params.password)); }

  async sparkRestoreBackup(params: { text: string; password: string; apiKey?: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.sparkWallets, params.network, (w) => w.restoreBackup(params.text, params.password, params.apiKey)); await wallet.ensureReady(); }

  sparkRefresh(params?: { network?: WalletNetwork }) { return this.sparkWallets[this.node.net(params?.network)].refresh(); }

  /**
   * One seed for both: the Spark wallet of a network becomes that network's Breez Lightning source too. The SDK is
   * shared (same seed, same storage), so there is one wallet and one balance behind the Spark and Lightning cards.
   */
  async sparkUseForLightning(params?: { network?: WalletNetwork }) {
    const network = this.node.net(params?.network);
    // A Spark wallet at home on another device: its Breez wallet is opened there only.
    refuseAway(`spark:${network}`, WALLET_NAMES.spark);
    const { mnemonic, apiKey } = await this.sparkWallets[network].backup();
    await this.node.lightningSetSource({ providerId: BREEZ_SOURCE, values: { mnemonic, ...(apiKey ? { apiKey } : {}) }, network });
  }

  async preparePayment(params: Parameters<EngineApi["preparePayment"]>[0]) {
    // The card chosen and what it pays are on one network, or nothing is prepared: test coins never pay for real money.
    const paying = params.target.method === "cashu" ? mintNetwork(params.target.provider) : walletNetworkOf(params.target.network);
    if (params.network && params.network !== paying) throw new Error(crossNetwork(params.network, paying));
    if (params.linkId) {
      await this.node.chatOps.linkWhenAdded(params.linkId);
      const link=this.node.paymentLink(params.linkId); if(!link)throw new Error("The peer is offline");
      // Whom the link pays: the chat's contact, or the community member it names.
      const payee=this.node.links.get(params.linkId)?.stored.peerPubKeyZ32 ?? parsePayLink(params.linkId)?.member ?? "";
      await link.requirePaymentSupport();
      if(params.target.method==="cashu" && !link.allowsPayment("cashu"))throw new Error("Cashu is off in this chat");
      if(params.target.method==="usdt" && !link.supportsUsdtPayments)throw new Error("This peer does not support USDT payments");
      if(params.target.method==="arkade" && !link.supportsArkPayments)throw new Error("This peer does not support Ark payments");
      if(params.target.method==="bark" && !link.supportsBarkPayments)throw new Error("This peer does not support Bark payments");
      if(params.target.method==="bitcoin" && !link.supportsBitcoinPayments)throw new Error("This peer does not take on-chain Bitcoin in this chat");
      if(params.target.method==="fedimint" && !link.supportsFedimintPayments)throw new Error("This peer does not take Fedimint in this chat");
      if(params.target.method==="spark" && !link.supportsSparkPayments)throw new Error("This peer does not take Spark in this chat");
      // A way this chat has off on that network (its Accept side) pays nothing here, as it takes nothing.
      if(!this.node.acceptsNetwork(this.node.links.get(params.linkId)?.stored, params.target.method, paying))throw new Error(`${networkLabel(paying)} ${WALLET_NAMES[params.target.method]} is off in this chat`);
      const request=params.requestId ? this.desk.payment(params.requestId) : undefined;
      if(params.requestId){
        if(!request || request.linkId!==params.linkId || request.direction!=="in" || request.state!=="pending" || request.amount!==params.amount)throw new Error("Payment review does not match the authenticated request");
        if(params.target.method!=="cashu" ? JSON.stringify(request.target)!==JSON.stringify(params.target) : !!request.target || params.target.address!==request.id || !request.mints?.includes(params.target.provider))throw new Error("Selected method or mint does not match the authenticated request");
        // A failed payment still holding its token was not taken back yet: the contact may still redeem it.
        if(request.lightningPending || this.requestPaidHere(request.id, params.linkId))throw engineError("requestPaymentInFlight");
        const asked=paymentNetwork(request);
        if(asked!==paying)throw new Error(crossNetwork(paying, asked));
      } else if(params.target.method!=="cashu" || !payee || params.target.address!==payee)throw new Error("Destination does not match the authenticated peer");
      params={...params,payee};
    }
    if(params.target.method==="cashu" && !params.linkId)throw new Error("Select a Cashu chat request first");
    if(params.target.method==="fedimint" && !params.requestId)throw new Error("Fedimint ecash is paid on a contact's request in a chat");
    const memo=typeof params.memo==="string" ? params.memo.trim().slice(0,140) || undefined : undefined;
    return this.paymentCoordinator.prepare(params.target,params.amount,params.feeCap,{payee:params.payee,linkId:params.linkId,requestId:params.requestId,memo});
  }

  /**
   * A payment of mine for this request is out, or failed with its ecash not taken back yet (the contact may still
   * redeem it), or a pay-request for it is running (asking the mint for its Lightning quote, nothing saved yet): paying
   * the request again would pay it twice.
   */
  requestPaidHere(requestId: string, linkId: string): boolean {
    return this.desk.payingRequest(linkId, requestId) || this.desk.records().some(p=>p.kind==="payment" && p.requestId===requestId && p.linkId===linkId && p.state!=="reclaimed" && (p.state!=="failed" || !!p.token));
  }

  /** The wallets of a review's network read again after it moved money. */
  async refreshNetwork(review: PaymentReview) {
    const network = review.method === "cashu" ? mintNetwork(review.provider) : walletNetworkOf(review.network);
    await this.arkWallets[network].refresh(); await this.barkWallets[network].refresh(); await this.sparkWallets[network].refresh(); await this.usdtWallets[network].refresh();
  }

  /** `confirmedReal`: the person confirmed a Mainnet payment as real money; without it one is refused. */
  async approvePayment(params: {id:string;confirmedReal?:boolean}) {
    const intent=await intentRepository.get(params.id);
    if(intent)assertConfirmedReal(intent.review.method==="cashu" ? mintNetwork(intent.review.provider) : walletNetworkOf(intent.review.network), params.confirmedReal);
    if(intent?.review.linkId) {
      const link=this.node.paymentLink(intent.review.linkId);
      if(!link || (intent.review.method==="arkade" && !link.supportsArkPayments))throw engineError("reconnectBeforeApprove");
      // A request closed or paid meanwhile says so first: the contact may have turned that way of paying off because of it.
      const requestAwaits = (requestId: string, linkId: string) => {
        const request = this.desk.payment(requestId);
        if (!request || request.state !== "pending" || request.lightningPending) throw engineError("requestNotAwaiting");
        // Paid since this review was made (`chat pay-request`, ecash waiting on the contact's answer): it would pay twice.
        if (this.requestPaidHere(request.id, linkId)) throw engineError("requestPaymentInFlight");
      };
      if (intent.review.requestId) requestAwaits(intent.review.requestId, intent.review.linkId);
      // Reach the contact first, as preparing does: until the chat is live again (after a restart, say), its ways of
      // paying are not known, and Cashu would read as off.
      await link.requirePaymentSupport();
      // The chat was maybe opened for it, and the contact's app says at once what it settled or closed meanwhile.
      if (intent.review.requestId) requestAwaits(intent.review.requestId, intent.review.linkId);
      if(intent.review.method==="usdt" && !link.supportsUsdtPayments)throw new Error("Reconnect a peer supporting USDT before approving");
      if(intent.review.method==="bark" && !link.supportsBarkPayments)throw new Error("Reconnect a peer supporting Bark before approving");
      if(intent.review.method==="bitcoin" && !link.supportsBitcoinPayments)throw new Error("Reconnect a peer taking on-chain Bitcoin before approving");
      if(intent.review.method==="fedimint" && !link.supportsFedimintPayments)throw new Error("Reconnect a peer taking Fedimint before approving");
      if(intent.review.method==="spark" && !link.supportsSparkPayments)throw new Error("Reconnect a peer taking Spark before approving");
      if(intent.review.method==="cashu" && !link.allowsPayment("cashu"))throw new Error("Cashu is off in this chat");
    }
    const review=await this.paymentCoordinator.approve(params.id);
    await this.desk.confirmReviewedCashu(review);
    if(review.state==="settled")await this.desk.recordArk(review).catch(()=>{});
    await this.desk.recordBark(review).catch(()=>{});
    await this.desk.recordBitcoin(review).catch(()=>{});
    await this.desk.recordSpark(review).catch(()=>{});
    await this.desk.recordUsdt(review).catch(()=>{});
    await this.node.refreshNetwork(review);return review;
  }

  async reconcilePayment(params: {id:string}) {
    const review=await this.paymentCoordinator.reconcile(params.id);
    await this.desk.confirmReviewedCashu(review);
    if(review.state==="settled")await this.desk.recordArk(review).catch(()=>{});
    await this.desk.recordBark(review).catch(()=>{});
    await this.desk.recordBitcoin(review).catch(()=>{});
    await this.desk.recordSpark(review).catch(()=>{});
    await this.desk.recordUsdt(review).catch(()=>{});
    await this.node.refreshNetwork(review);return review;
  }

  cancelPayment(params: {id:string}) { return this.paymentCoordinator.cancel(params.id); }

  /**
   * Reviews left pending that no Approve can send: past their expiry (a direct send reviewed and never approved, say),
   * or for a request paid some other way or closed meanwhile. Cancelled as Cancel does, so nothing they reserved stays
   * held and they leave the wallet's list of payments to finish; each stays in the store as cancelled. A review
   * approved, submitted or of unknown outcome is never touched.
   */
  async dropStaleReviews(now = Date.now()): Promise<PaymentReview[]> {
    if (this.node.shuttingDown) return [];
    return this.paymentCoordinator.dropStale(now, (review) => {
      const request = review.requestId ? this.desk.payment(review.requestId) : undefined;
      return !!request && request.linkId === review.linkId && (request.state === "settled" || !!request.closed);
    }).catch(() => []);
  }


  /** `network`: the Cashu card of that network sends (its mints). `confirmedReal`: required on Mainnet. */
  async sendPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; network?: WalletNetwork; confirmedReal?: boolean }) {
    const live = await this.node.chatOps.linkWhenAdded(params.linkId);
    // Ecash is a bearer token: it is never held for an away contact, only a request for it is.
    if (live && this.node.deviceOps.holdingFor(live)) throw new Error("Ecash is not held for an away contact. Send a request instead, or wait until they are back.");
    const sent = await this.desk.send({ ...params, network: this.node.net(params.network) });
    // Sent, as a text is: whatever this side was typing is done.
    this.node.setTyping({ linkId: params.linkId, typing: false });
    return sent;
  }


  /** `network`: the card's network; the request is paid only by a wallet of that network. */
  /** `card`: the Lightning card the request's invoice comes from; absent, the network's default for receiving. */
  async requestPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark"; rail?: "cashu" | "lightning"; network?: WalletNetwork; card?: string }) {
    await this.node.chatOps.linkWhenAdded(params.linkId);
    return this.desk.request({ linkId: params.linkId, amount: params.amount, memo: params.memo, timestamp: params.timestamp, method: params.method, network: this.node.net(params.network), card: params.card,
      ...(params.rail === "cashu" || params.rail === "lightning" ? { rail: params.rail } : {}) });
  }


  /** A request any member of a group may pay, once (WISP 902 § Payments). */
  requestGroupPayment(params: { groupId: string; amount: number; memo?: string; timestamp: number; rail: "cashu" | "lightning"; network?: WalletNetwork; card?: string }) {
    const group = this.node.groups.view(params.groupId);
    if (group?.status !== "active") throw new Error("You are not in this group");
    if (group.members.length < 2) throw new Error("Nobody else is in the group yet");
    return this.desk.requestFromGroup({ ...params, network: this.node.net(params.network) });
  }


  /** Paying on a card without a request (Ark, Bark, Spark, USDT, on-chain): the contact's app answers with one, on this card's network. */
  async askToPay(params: { linkId: string; amount: number; method: "arkade" | "usdt" | "bark" | "bitcoin" | "spark" | "fedimint"; memo?: string; timestamp: number; network?: WalletNetwork }) {
    if (params.method !== "arkade" && params.method !== "usdt" && params.method !== "bark" && params.method !== "bitcoin" && params.method !== "fedimint" && params.method !== "spark") throw new Error("Only Ark, Bark, Spark, USDT, on-chain Bitcoin and Fedimint are paid this way");
    await this.node.chatOps.linkWhenAdded(params.linkId);
    return this.desk.ask({ ...params, network: this.node.net(params.network) });
  }


  /**
   * `network`: the card chosen to pay; a request of the other network is refused, nothing spent. `card`: the Lightning card
   * that pays; absent, the network's default one. `confirmedReal`: required on Mainnet.
   */
  async payRequest(params: { linkId: string; paymentId: string; via?: "lightning"; maxFee?: number; network?: WalletNetwork; confirmedReal?: boolean; card?: string }) {
    // A review made for this open request could still be approved once this paid it, and pay it twice (a Cashu review
    // reserves no ecash). One still pending is cancelled first, so no Approve sends it; one approved or sent may
    // hold money, and nothing is paid here. A request that names where to pay (`target`) is paid only through its
    // review, and the desk refuses it below: its review is left alone.
    const request = this.desk.payment(params.paymentId);
    if (request?.kind === "request" && request.direction === "in" && request.linkId === params.linkId && request.state === "pending" && !request.target) {
      for (const review of await intentRepository.reviews()) {
        if (review.requestId !== request.id || review.linkId !== params.linkId || review.state === "failed" || review.state === "cancelled") continue;
        if (review.state === "pending" && await this.paymentCoordinator.cancel(review.id).then(() => true, () => false)) continue;
        throw engineError("requestHasPayment");
      }
    }
    return this.desk.payRequest(params);
  }


  async reclaimPayment({ paymentId }: { paymentId: string }): Promise<void> {
    await this.desk.reclaim(paymentId);
    await this.reviewTakenBack(paymentId);
  }

  async quoteCashuToOnchain(params: CashuOnchainQuoteRequest): Promise<CashuOnchainQuoteView> {
    return this.wallet.quoteCashuToOnchain(params);
  }

  async withdrawCashuToOnchain(params: CashuOnchainWithdrawRequest): Promise<CashuOnchainSwapView> {
    const view = await this.wallet.withdrawCashuToOnchain(params);
    await this.node.refreshWallet();
    return view;
  }

  async listPendingOnchainSwaps(params?: { network?: WalletNetwork; includeTerminal?: boolean }): Promise<PendingOnchainSwapView[]> {
    return this.wallet.listPendingOnchainSwaps(params);
  }

  async recoverPendingOnchainSwaps(params?: { network?: WalletNetwork }): Promise<PendingOnchainSwapView[]> {
    const swaps = await this.wallet.recoverPendingOnchainSwaps(params);
    await this.node.refreshWallet();
    return swaps;
  }


  /**
   * A reviewed payment whose ecash this wallet took back: its review ends failed, at once. The mint reads that ecash
   * spent (this wallet redeemed it), which the review would otherwise take for the contact being paid, and a request
   * whose review reads paid can never be reviewed again. Only when the ecash is back for certain (`reclaimed`).
   */
  async reviewTakenBack(id: string): Promise<void> {
    if (this.desk.payment(id)?.state !== "reclaimed") return;
    const intent = await intentRepository.get(id);
    if (!intent || intent.review.method !== "cashu" || !["submitted", "unknown", "settled"].includes(intent.review.state)) return;
    await intentRepository.put({ ...intent, review: { ...intent.review, state: "failed", error: engineText("paymentTakenBack") } });
    this.node.metaChanged();
  }

  /** Every wallet's stored state was loaded (`startWallets`): before that, a wallet view says nothing of what it holds. */
  walletsStarted = false;

  stopTimers(): void {
    if (this.paymentTimer) { clearTimeout(this.paymentTimer); this.paymentTimer = null; }
    clearTimeout(this.awaitingTimer);
    clearTimeout(this.walletChangeTimer);
    clearInterval(this.staleReviewTimer);
    clearTimeout(this.homesTimer);
    this.stopWatchingAdapters?.();
  }

  stopAsync(): Promise<unknown>[] {
    return [
      ...WALLET_NETWORKS.flatMap((network) => [this.arkWallets, this.barkWallets, this.fedimintWallets, this.sparkWallets, this.usdtWallets, this.lightnings, this.bitcoins]
        .map((wallets) => wallets[network].stop())),
      this.wallet.stop(),
    ];
  }
}
