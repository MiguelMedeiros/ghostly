import { buildBreezKey, breezKey } from "./breezKey";
import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { awayFrom, refuseAway, requireTurn } from "./away";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { SPARK_NETWORKS, SPARK_PROVIDER, type PaymentTarget, type SparkNetwork, type WalletNetwork } from "@ghostly/core";
import { store, STORES, transact, wrap } from "../../shared/idb";
import { redact } from "./providers/types";
import { SPARK_MAINNET_NEEDS_KEY, sparkMode, sparkNetworkFor } from "./walletModes";
import { ModeChanged, ModeGate, WrongNetworkError, networkLabel } from "./modeGate";
import { walletKey } from "./walletNetworks";
import { viewNews } from "./viewNews";
import { AskBackoff } from "../askBackoff";
import { intentRepository, sealSeed, unsealSeed } from "./persistence";
import { openRecordSecret, recordSealer, type RecordSecret } from "../dataKey";
import { forgetBreez, loadBreezSdk, type BreezSdkModule } from "./providers/breezSdk";
import { breezDatabaseInUse, breezDatabasesFor } from "./providers/breezDatabases";
import { SPARK_INVOICE_SECS, SparkAdapter, type SparkHistoryEntry } from "./spark";
import type { SavedIntent } from "./coordinator";
import { ALWAYS_PACE, type WalletPace, type WalletTick } from "./walletPace";

export interface SparkWalletView {
  configured: boolean; locked: boolean;
  /** The balance was read once since this wallet opened (until then `balance` says nothing). */
  read?: true;
  /** Why there is no Spark wallet on this network yet (Mainnet without a Breez API key), shown instead of one. */
  unavailable?: string;
  /** Mainnet: a Breez API key would make one. */
  needsKey?: boolean;
  network?: SparkNetwork;
  /** The wallet's Spark address (`spark1…`, `sparkrt1…`): the same every time. */
  address?: string;
  balance: number;
  history?: SparkHistoryEntry[];
  /** Quiet (`StoredSpark.quiet`): it opens only when asked, and holds nothing yet. */
  quiet?: true;
  error?: string;
}
/**
 * `deviceKey`: the one key of a version 1 phrase and API key; sealed under the profile's data key, there is none.
 * `quiet`: a default wallet the setup made that has held nothing and was never opened (see `SparkWallet.shown`).
 */
interface StoredSpark { network: SparkNetwork; seed: RecordSecret; deviceKey?: string; apiKey?: RecordSecret; createdAt: number; quiet?: true }
/** Each secret is bound to its wallet's own key (`sparkWallet-mode-<network>`), and stays so once that wallet is retired. */
const SEED = "spark.seed", API_KEY = "spark.apiKey";
export interface SparkCreate { network: SparkNetwork; mnemonic?: string; apiKey?: string }

export { SPARK_MAINNET_NEEDS_KEY, sparkMode, sparkNetworkFor };
/**
 * How often the page's balance and history are read while the wallet is open. A quiet one (`StoredSpark.quiet`) is not
 * even opened at start, so the Breez WebAssembly is not loaded for it: it opens while the Wallet page is open, and when
 * a payment needs it.
 */
export const sparkTiming = { pollMs: 10_000, retryMs: 30_000 };
/**
 * Spark that does not answer (down, the device offline) is asked twice as late after each failed refresh or connect,
 * up to this (`AskBackoff`, as a USDT wallet's RPC): at the fixed pace it was 360 refreshes an hour, each several
 * failed requests. An answer, and the app coming back (`wake`), go back to the pace.
 */
export const SPARK_SLOW_MS = 5 * 60_000;

/**
 * The Spark wallet of one network, under its own key: Testnet's runs on Breez's regtest with no key; Mainnet's needs
 * a Breez API key.
 */
export class SparkWallet {
  private readonly key: string;
  private saved?: StoredSpark;
  private timer?: WalletTick;
  private retry?: WalletTick;
  /** What the waiting retry makes when it runs (`ready`'s `create`); undefined while none waits. */
  private retrying?: boolean;
  private readonly reads = new AskBackoff(sparkTiming.pollMs, SPARK_SLOW_MS);
  private readonly connects = new AskBackoff(sparkTiming.retryMs, SPARK_SLOW_MS);
  private readying?: Promise<void>;
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();
  private gate = new ModeGate();
  /** The Wallet page is open (`shown`). */
  private pageOpen = false;
  adapter?: SparkAdapter;
  view: SparkWalletView = { configured: false, locked: true, balance: 0 };
  /** `changed(false)`: a balance read that found nothing new; the receipts are checked, the wallet view stays. */
  /** `pace`: when its own timers may ask Spark (walletPace.ts). */
  constructor(readonly network: WalletNetwork, private changed: (viewChanged?: boolean) => void, private sdk: () => Promise<BreezSdkModule> = loadBreezSdk, private pace: WalletPace = ALWAYS_PACE) { this.key = walletKey("sparkWallet", network); }
  private serial<T>(run: () => Promise<T>): Promise<T> { const next = this.queue.then(run, run); this.queue = next.catch(() => {}); return next; }
  private idle(saved?: StoredSpark): SparkWalletView {
    const needsKey = !saved && this.network === "mainnet" && !buildBreezKey();
    return { configured: !!saved, locked: true, balance: 0, network: saved?.network ?? sparkNetworkFor(this.network), ...(needsKey ? { needsKey, unavailable: SPARK_MAINNET_NEEDS_KEY } : {}), ...(saved?.quiet ? { quiet: true as const } : {}) };
  }
  /** Quiet, and nobody asks for it now: it stays closed. */
  private get resting() { return !!this.saved?.quiet && !this.pageOpen; }
  async start() { this.saved = await wrap<StoredSpark | undefined>((await store(STORES.settings, "readonly")).get(this.key)); this.view = this.idle(this.saved); }
  get configured() { return !!this.saved; }
  /** A creation waiting on Spark gives up now, saving nothing. */
  cutShort() { this.gate.interrupt(); }
  resume() { this.gate.resume(); }

  /** Opens the wallet; `create`: makes Testnet's regtest wallet first when there is none. Retries while Spark is unreachable. */
  ensureReady(create = false): Promise<void> {
    // At home on another device (WISP 06 § Wallets that stay home): never opened here.
    if (awayFrom(`spark:${this.network}`) !== undefined) return Promise.resolve();
    if (this.readying) return this.readying.then(() => this.needsReady(create) ? this.startReady(create) : undefined);
    return this.startReady(create);
  }
  private startReady(create: boolean): Promise<void> { return this.readying ??= this.ready(create).finally(() => { this.readying = undefined; }); }
  private needsReady(create: boolean) { return !this.stopped && (this.saved ? !this.adapter && !this.resting : create && this.network === "testnet"); }
  private async ready(create: boolean) {
    this.pace.cancel(this.retry); this.retrying = undefined;
    // Quiet and not asked for: not opened, its WebAssembly not loaded.
    if (this.resting) return;
    try {
      await requireTurn();
      if (!this.saved) { if (create) await this.serial(async () => { if (!this.saved && this.network === "testnet") await this.createNow({ network: "regtest" }); }); }
      else if (!this.adapter) await this.serial(() => this.stopped || this.resting ? Promise.resolve() : this.open());
      this.connects.forget("server");
    } catch (error) {
      if (this.stopped || error instanceof ModeChanged) return;
      this.view = { ...this.view, error: `Connecting to Spark… ${error instanceof Error ? error.message : ""}`.trim() }; this.changed();
      this.retrying = create; this.retry = this.pace.after(() => void this.ensureReady(create), this.connects.missed("server", Date.now()));
    }
  }

  /**
   * A new wallet (or one restored from `mnemonic`) on `network`; Mainnet only with an API key. `quiet`: made by the
   * setup, it closes once made and opens only when asked, until it holds something or is opened (`StoredSpark.quiet`).
   */
  create(params: SparkCreate, quiet = false) { return this.serial(() => this.createNow(params, quiet)); }
  private async createNow(params: SparkCreate, quiet = false) {
    // At home on another device (WISP 06 § Wallets that stay home): never made again, unlocked or restored over here.
    refuseAway(`spark:${this.network}`, "Spark");
    if (!SPARK_NETWORKS.includes(params.network)) throw new Error("Unsupported Spark network");
    if (sparkMode(params.network) !== this.network) throw new WrongNetworkError(sparkMode(params.network), `${params.network === "bitcoin" ? "Bitcoin" : params.network} is a ${networkLabel(sparkMode(params.network))} network: this is the ${networkLabel(this.network)} Spark wallet`);
    const apiKey = params.apiKey?.trim() || undefined;
    if (params.network === "bitcoin" && !breezKey(params.network, apiKey)) throw new Error(SPARK_MAINNET_NEEDS_KEY);
    const mnemonic = params.mnemonic?.trim().toLowerCase().split(/\s+/).join(" ") || generateMnemonic(wordlist);
    if (!validateMnemonic(mnemonic, wordlist)) throw new Error("Invalid recovery phrase");
    const replaced = this.saved && await this.retirable("This Spark wallet already has funds or payments; it will not be replaced");
    let adapter: SparkAdapter | undefined;
    try {
      // Opened before it is saved: a key Breez refuses, or no Spark at all, leaves nothing behind.
      adapter = await this.connect(params.network, mnemonic, apiKey);
      const saved: StoredSpark = { ...await this.sealed(params.network, mnemonic, apiKey), ...(quiet ? { quiet } : {}) };
      await this.save(saved, replaced || undefined);
      this.saved = saved;
    } catch (error) {
      await adapter?.close();
      if (replaced) void this.ensureReady();
      throw error;
    }
    this.adapter = adapter; this.view = { ...this.idle(this.saved), locked: false }; await this.refresh();
    // Made quietly, read once: closed until asked for.
    if (this.resting) await this.lock();
  }
  private async open() {
    if (!this.saved || this.adapter) return;
    const { mnemonic, apiKey } = await this.secrets();
    this.adapter = await this.connect(this.saved.network, mnemonic, apiKey);
    this.view = { ...this.view, locked: false }; await this.refresh();
  }
  /** A quiet wallet held something, was opened or made a payment target: from now on it opens and reads as any other. */
  private warm(): Promise<void> {
    return this.serial(async () => {
      const saved = this.saved;
      if (!saved?.quiet) return;
      const { quiet: _quiet, ...rest } = saved;
      await transact([STORES.settings], (s) => { s[STORES.settings].put(rest, this.key); });
      this.saved = rest;
      if (this.view.quiet) { const { quiet: _shown, ...view } = this.view; this.view = view; this.changed(); }
    });
  }
  /**
   * The Wallet page opened (`open`) or closed, `chosen`: with this wallet's card the one shown. A quiet wallet opens
   * while the page is open and closes again with it; one whose card is shown is no longer quiet.
   */
  shown(open: boolean, chosen = false) {
    const was = this.pageOpen; this.pageOpen = open;
    if (chosen) void this.warm().catch(() => {});
    if (!this.saved?.quiet) return;
    if (open && !was) void this.ensureReady();
    else if (!open) void (this.readying ?? Promise.resolve()).then(() => this.serial(async () => { if (this.resting) await this.lock(); }));
  }
  /** The SDK's error comes back with the phrase and the key blanked out, as a Breez Lightning card's does: it is shown and stored. */
  private connect(network: SparkNetwork, mnemonic: string, apiKey?: string) {
    return this.gate.within(SparkAdapter.connect({ network, mnemonic, apiKey }, this.sdk), (a) => a.close())
      .catch((error: unknown) => { throw error instanceof ModeChanged ? error : new Error(redact(error, { mnemonic, apiKey: breezKey(network, apiKey) ?? "" })); });
  }
  private async secrets() {
    const saved = this.saved!;
    return { mnemonic: await this.unseal(saved, saved.seed, SEED), apiKey: saved.apiKey ? await this.unseal(saved, saved.apiKey, API_KEY) : undefined };
  }
  /** Sealed as the profile wants them now: the phrase and the API key beside one device key, or each under its data key. */
  private async sealed(network: SparkNetwork, mnemonic: string, apiKey?: string): Promise<StoredSpark> {
    const sealer = recordSealer({ store: STORES.settings, key: this.key });
    return { network, seed: await sealer.seal(mnemonic, SEED), ...sealer.beside, apiKey: apiKey ? await sealer.seal(apiKey, API_KEY) : undefined, createdAt: Date.now() };
  }
  private unseal(saved: StoredSpark, secret: RecordSecret, field: string) { return openRecordSecret(secret, saved.deviceKey, { store: STORES.settings, key: this.key, field }); }

  /**
   * The Breez database this wallet's SDK keeps on this device for this profile (the one it opened, else the one this
   * profile noted for its phrase, `breezDatabaseInUse`): a device that hands the wallet over deletes it (WISP 06 §
   * Wallets). Undefined with no wallet.
   */
  async breezDatabase(): Promise<string | undefined> {
    if (!this.saved) return undefined;
    if (this.adapter) return this.adapter.storage;
    const { mnemonic } = await this.secrets();
    return breezDatabaseInUse(this.saved.network, mnemonic);
  }

  async stop() { this.stopped = true; this.gate.close(); await this.serial(() => this.lock()); }
  /**
   * The person removes this wallet (see ArkWallet.remove): closed, its record with its sealed seed deleted, and its
   * Breez databases on this device too, unless a Breez Lightning card of this profile on the same phrase has them open.
   */
  remove(): Promise<void> {
    this.gate.interrupt();
    return this.serial(async () => {
      const saved = this.saved;
      const storages = this.adapter ? [this.adapter.storage] : saved ? await this.secrets().then(({ mnemonic }) => breezDatabasesFor(saved.network, mnemonic)).catch(() => []) : [];
      await this.lock();
      await transact([STORES.settings], (s) => { s[STORES.settings].delete(this.key); });
      for (const storage of storages) await forgetBreez(storage);
      this.saved = undefined;
      this.view = this.idle(); this.changed();
    }).finally(() => this.gate.resume());
  }
  async lock() { this.pace.cancel(this.timer); this.pace.cancel(this.retry); this.retrying = undefined; this.reads.forget("server"); const adapter = this.adapter; this.adapter = undefined; this.view = { ...this.view, locked: true }; this.changed(); await adapter?.close(); }

  async refresh() { await this.poll().catch((error) => { if (!(error instanceof ModeChanged)) throw error; }); }
  private async poll() {
    this.pace.cancel(this.timer);
    const adapter = this.adapter;
    if (!adapter) return;
    const failed: string[] = [];
    const read = async <T>(what: string, work: () => Promise<T>, previous: T): Promise<T> => { try { return await this.gate.within(work()); } catch (error) { if (error instanceof ModeChanged) throw error; failed.push(what); console.warn(`Spark ${what}:`, error instanceof Error ? error.message : error); return previous; } };
    const address = await read("address", () => adapter.address(), this.view.address);
    if (this.adapter !== adapter) return;
    if (address !== this.view.address) { this.view = { ...this.view, locked: false, address }; this.changed(); }
    const balance = await read("balance", () => adapter.balance(), this.view.balance);
    const history = await read("history", () => adapter.history(), this.view.history);
    if (this.adapter !== adapter) return;
    const balancesRead = this.view.read || !failed.includes("balance");
    const before = this.view;
    this.view = { ...this.idle(this.saved), locked: false, ...(balancesRead ? { read: true as const } : {}), address, balance, history, error: failed.length ? `Could not read the ${failed.join(", ")} from Spark. Last values may be stale.` : undefined };
    // Every poll: a read that says what the view already did is no news for the wallet view (`changed(false)`).
    this.changed(viewNews(before, this.view));
    const wait = failed.length ? this.reads.missed("server", Date.now()) : sparkTiming.pollMs;
    if (!failed.length) this.reads.forget("server");
    // A quiet wallet that holds something now is no longer quiet; one still quiet and not asked for is closed after this read.
    if (balance > 0 || history?.length) void this.warm().catch(() => {});
    else if (this.resting) return;
    if (this.adapter) { this.pace.cancel(this.timer); this.timer = this.pace.after(() => void this.refresh(), wait); }
  }
  /**
   * The app is back (in front, online, the computer woke): a wallet whose last refresh or connect failed tries now,
   * not at the end of its wait. One that reads fine keeps its pace. Nothing while the wallets may not ask (walletPace.ts).
   */
  wake() {
    if (this.stopped || !this.pace.allowed()) return;
    if (this.adapter) { if (this.view.error) { this.reads.forget("server"); void this.refresh(); } return; }
    if (this.retrying !== undefined && !this.readying) { const create = this.retrying; this.connects.forget("server"); void this.ensureReady(create); }
  }

  /** Where a contact pays one request: a Spark invoice made for it (its amount, its memo, a quarter of an hour). */
  async target(amount: number, memo?: string): Promise<PaymentTarget> {
    // A payment to this wallet will come: a quiet one is quiet no more, and opens for it.
    if (this.saved?.quiet) { await this.warm().catch(() => {}); if (!this.adapter) await this.ensureReady(); }
    const adapter = this.require();
    const expiresAt = Date.now() + SPARK_INVOICE_SECS * 1000;
    return { method: "spark", network: adapter.network, provider: SPARK_PROVIDER, asset: "BTC", unit: "sat", address: await adapter.invoice(amount, memo, expiresAt), expiresAt };
  }
  require() { if (!this.adapter) throw new Error(this.view.unavailable ?? "Wait for your Spark wallet to connect"); return this.adapter; }
  /** The phrase (and Mainnet's API key): what the Breez Lightning source needs to be this same wallet. */
  async backup(): Promise<{ mnemonic: string; network: SparkNetwork; apiKey?: string }> {
    if (!this.saved) throw new Error("No Spark wallet to back up");
    return { ...await this.secrets(), network: this.saved.network };
  }
  /** The phrase and the Spark payments, sealed with a password. Spark keeps the coins: the phrase brings them back. */
  async exportBackup(password: string): Promise<string> {
    if (password.length < 12) throw new Error("Use at least 12 characters for the backup password");
    const { mnemonic, network } = await this.backup();
    const intents = (await intentRepository.list()).filter((i) => i.review.method === "spark" && sparkMode(i.review.network as SparkNetwork) === this.network);
    return JSON.stringify({ format: "ghostly-spark-encrypted", version: 1, vault: await sealSeed(JSON.stringify({ format: "ghostly-spark", version: 1, mnemonic, network, intents }), password) });
  }
  /** The API key is not in the file: it is Breez's to Ghostly's user, asked again on Mainnet. */
  restoreBackup(text: string, password: string, apiKey?: string): Promise<void> { return this.serial(async () => { refuseAway(`spark:${this.network}`, "Spark");
    if (text.length > 16 * 1024 * 1024) throw new Error("Spark backup is too large");
    const envelope = JSON.parse(text);
    if (envelope.format !== "ghostly-spark-encrypted" || envelope.version !== 1) throw new Error("Unsupported Spark backup");
    const payload = JSON.parse(await unsealSeed(envelope.vault, password)) as { format: string; version: number; mnemonic: string; network: SparkNetwork; intents: SavedIntent[] };
    if (payload.format !== "ghostly-spark" || payload.version !== 1 || !validateMnemonic(payload.mnemonic, wordlist) || !Array.isArray(payload.intents)) throw new Error("Invalid Spark backup");
    if (!SPARK_NETWORKS.includes(payload.network)) throw new Error("Unsupported Spark network in backup");
    if (sparkMode(payload.network) !== this.network) throw new WrongNetworkError(sparkMode(payload.network), `This backup is a ${networkLabel(sparkMode(payload.network))} Spark wallet`);
    if (payload.intents.some((i) => i.review.method !== "spark" || i.review.network !== payload.network)) throw new Error("Backup payments do not match its wallet");
    const key = apiKey?.trim() || (this.saved?.apiKey ? await this.unseal(this.saved, this.saved.apiKey, API_KEY) : undefined);
    if (payload.network === "bitcoin" && !breezKey(payload.network, key)) throw new Error(SPARK_MAINNET_NEEDS_KEY);
    const replaced = this.saved && await this.retirable("Restore into a fresh profile or an unused wallet; this wallet will not be replaced");
    const saved = await this.sealed(payload.network, payload.mnemonic, key);
    await this.save(saved, replaced || undefined, payload.intents.map((intent) => ({ ...intent, review: { ...intent.review, state: ["pending", "submitted", "unknown"].includes(intent.review.state) ? "unknown" : intent.review.state } })));
    this.saved = saved; this.view = this.idle(saved); this.changed();
  }); }
  /**
   * The current wallet may make way for a restore only while it has never paid or been paid and holds nothing. It
   * is archived, not deleted, so its phrase survives a mistake.
   */
  private async retirable(refusal: string): Promise<StoredSpark> {
    const saved = this.saved!;
    if ((await intentRepository.list()).some((i) => i.review.method === "spark" && i.review.network === saved.network)) throw new Error(refusal);
    if (this.adapter && (await this.gate.within(this.adapter.balance()) > 0 || (await this.gate.within(this.adapter.history(1))).length)) throw new Error(refusal);
    await this.lock();
    return saved;
  }
  private async save(saved: StoredSpark, retired?: StoredSpark, intents: SavedIntent[] = []) {
    await transact([STORES.settings, STORES.intents], (stores) => {
      if (retired) stores[STORES.settings].put(retired, `sparkWallet-retired-${Date.now()}`);
      stores[STORES.settings].put(saved, this.key);
      for (const intent of intents) stores[STORES.intents].add(intent);
    });
  }
}
