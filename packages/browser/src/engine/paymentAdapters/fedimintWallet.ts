import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { awayFrom, refuseAway, requireTurn } from "./away";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { decodeBolt11, engineError, engineText, isFederationId, type BitcoinNetwork, type PaymentTarget, type WalletNetwork } from "@ghostly/core";
import { store, STORES, transact, wrap } from "../../shared/idb";
import type { WalletMode } from "../../shared/mints";
import { fedimintDatabase, loadFedimintSdk, type FederationInfo, type FedimintClient, type FedimintOperation, type FedimintSdk, type RedeemState, type SpendState } from "./fedimintSdk";
import { ModeChanged, ModeGate, WrongNetworkError } from "./modeGate";
import { AskBackoff } from "../askBackoff";
import { intentRepository, sealSeed, unsealSeed } from "./persistence";
import { hasDataKey, openRecordSecret, recordSealer, type RecordSecret } from "../dataKey";

/**
 * The Fedimint wallet of a profile: federations joined with an invite code, per network, each holding ecash
 * of its own. Joining a federation is trusting its guardians with the sats (custodial, like a Cashu mint, but
 * run by several guardians who must agree), so the person joins each one themselves; nothing is joined by default.
 *
 * One mnemonic per profile and network, sealed with a device key like the other wallets' seeds, set on the database
 * of every federation of that network (the client derives a secret per federation from it). A federation is never
 * joined fresh twice with the same mnemonic: joining one again, or restoring, goes through the federation's own
 * recovery, which rebuilds the ecash from the backup the client keeps with the guardians.
 */
export interface StoredFederation extends Omit<FederationInfo, "federationId"> {
  id: string;
  /** Its client database (a file of the origin-private file system). */
  database: string;
  invite: string;
  joinedAt: number;
}
/** `deviceKey`: the key of a version 1 mnemonic; one sealed under the profile's data key has none. */
interface StoredFedimint { seed: RecordSecret; deviceKey?: string; federations: StoredFederation[] }

export interface FedimintFederationView extends Omit<StoredFederation, "database" | "invite"> {
  /** Sats (the client counts msats; what is below a sat is not shown). */
  balance: number;
  status: "connecting" | "ready" | "error";
  /** The balance was read once since the client opened. */
  read?: true;
  error?: string;
  /** It has a Lightning gateway module (`ln`): invoices in and out through a gateway. */
  lightning: boolean;
  invite: string;
}
export type FedimintTxKind = "notes-out" | "notes-in" | "lightning-in" | "lightning-out" | "onchain";
export interface FedimintTx {
  id: string;
  federation: string;
  kind: FedimintTxKind;
  /** Sats; absent when the client did not say. */
  amount?: number;
  fee?: number;
  state: "pending" | "done" | "failed" | "taken-back";
  createdAt: number;
  /** The chat payment it belongs to. */
  paymentId?: string;
}
export interface FedimintWalletView {
  federations: FedimintFederationView[];
  /** Sats, every federation of the network. */
  balance: number;
  history: FedimintTx[];
  error?: string;
}

export const MAX_FEDERATIONS = 8;
/** How long to wait before asking again about an invoice the client answered about at once (tests shorten it). */
export const fedimintTiming = { pollMs: 10_000 };
/** Notes nobody redeemed come back by themselves after this (the SDK's refund timer), whatever happens to the chat. */
export const NOTES_REFUND_SECS = 7 * 24 * 60 * 60;
const MAX_SATS = 10_000_000;
/** A federation that could not be opened is tried again after this. */
const RETRY_MS = 30_000;
/**
 * A federation that still cannot be opened (a restored one whose guardians do not answer its recovery join, the device
 * offline) is tried twice as late after each failure, up to this (`AskBackoff`, as a USDT or Ark wallet's server). At
 * the fixed 30 s it was joined again 120 times an hour for as long as the app ran. Opening it, and the app coming back
 * (`wake`) or asked to start again (`ensureReady`), go back to 30 s.
 */
export const FEDIMINT_SLOW_MS = 5 * 60_000;
export const fedimintMode = (network: BitcoinNetwork): WalletMode => network === "bitcoin" ? "mainnet" : "testnet";
const key = (mode: WalletMode) => `fedimintWallet-${mode}`;
/** The mnemonic is bound to its wallet's own key, and stays so once that wallet is retired. */
const seedAt = (mode: WalletMode) => ({ store: STORES.settings, key: key(mode), field: "fedimint.seed" });
/** Sealed as the profile wants it now: beside a device key, or under its data key. */
async function sealMnemonic(mnemonic: string, mode: WalletMode): Promise<Pick<StoredFedimint, "seed" | "deviceKey">> {
  const { field, ...at } = seedAt(mode), sealer = recordSealer(at);
  return { seed: await sealer.seal(mnemonic, field), ...sealer.beside };
}
/**
 * A federation's client file keeps the phrase and the notes in the clear, so none is joined while the profile is
 * encrypted (its data key is in the slot): WISP 04, What is encrypted. Before anything is written.
 */
function refuseEncrypted(): void {
  if (hasDataKey()) throw engineError("fedimintEncrypted");
}
const sats = (msats: number) => Math.floor(msats / 1000);
export function assertFedimintAmount(amount: number) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Enter an amount in sats");
  if (amount > MAX_SATS) throw new Error(`Amounts above ${MAX_SATS.toLocaleString("en-US")} sats are not supported`);
}
/** An invite code as the client takes it: bech32m with the prefix `fed1` (so `fed11…`), one line, bounded. */
export function normalizeInvite(text: string): string {
  const invite = text.trim();
  if (!/^fed11[02-9ac-hj-np-z]{20,2000}$/i.test(invite)) throw engineError("fedimintNotInvite");
  return invite.toLowerCase();
}

/** A client operation as a line of history. */
export function historyEntry(federation: string, op: FedimintOperation): FedimintTx | undefined {
  const outcome = op.outcome;
  const text = typeof outcome === "string" ? outcome : outcome && typeof outcome === "object" ? Object.keys(outcome)[0] : undefined;
  const base = { id: op.id, federation, createdAt: op.createdAt, paymentId: op.ghostly };
  const invoiceSats = () => { const decoded = op.invoice ? decodeBolt11(op.invoice) : null; return decoded?.amountMsat ? sats(Number(decoded.amountMsat)) : undefined; };
  if (op.kind === "mint" && op.variant === "spend_o_o_b") {
    const state = text === "UserCanceledSuccess" || text === "Refunded" ? "taken-back" : text === "UserCanceledFailure" || text === "Success" ? "done" : "pending";
    return { ...base, kind: "notes-out", amount: op.amountMsats !== undefined ? sats(op.amountMsats) : undefined, state };
  }
  if (op.kind === "mint" && op.variant === "reissuance") {
    return { ...base, kind: "notes-in", amount: op.amountMsats !== undefined ? sats(op.amountMsats) : undefined, state: text === "Done" ? "done" : text === "Failed" ? "failed" : "pending" };
  }
  if (op.kind === "ln" && op.variant === "receive") {
    return { ...base, kind: "lightning-in", amount: invoiceSats(), state: text === "claimed" ? "done" : text === "canceled" ? "failed" : "pending" };
  }
  if (op.kind === "ln" && op.variant === "pay") {
    const state = text === "success" || text === "preimage" ? "done" : text === "refunded" || text === "canceled" || text === "refund_success" || text === "funding_failed" ? "failed" : "pending";
    return { ...base, kind: "lightning-out", amount: invoiceSats(), fee: op.feeMsats !== undefined ? Math.ceil(op.feeMsats / 1000) : undefined, state };
  }
  if (op.kind === "wallet") return { ...base, kind: "onchain", amount: op.amountMsats !== undefined ? sats(op.amountMsats) : undefined, state: "pending" };
  return undefined;
}

interface Receive { federation: string; operationId: string; paymentId: string; expiresAt: number }
export interface FedimintEvents {
  changed(): void;
  /** An invoice made for a chat request was paid into the federation. */
  received(paymentId: string, federation: string): void;
}

/** The Fedimint wallet of one network: its federations and their ecash, under `fedimintWallet-<network>`. */
export class FedimintWallet {
  private saved?: StoredFedimint;
  private readonly clients = new Map<string, FedimintClient>();
  private readonly opening = new Map<string, Promise<FedimintClient>>();
  /** Per database, a restored federation's recovery join until it settles, its failure's removal included (`joinAgain`). */
  private readonly joins = new Map<string, Promise<void>>();
  private readonly problems = new Map<string, string>();
  private readonly balances = new Map<string, number>();
  private readonly unsubscribe = new Map<string, () => void>();
  private history: FedimintTx[] = [];
  private readonly watching = new Set<string>();
  private retry?: ReturnType<typeof setTimeout>;
  /** Per federation id: when one that failed to open is tried again. */
  private readonly retries = new AskBackoff(RETRY_MS, FEDIMINT_SLOW_MS);
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly gate = new ModeGate();
  view: FedimintWalletView = { federations: [], balance: 0, history: [] };

  constructor(readonly network: WalletNetwork, private readonly events: FedimintEvents, private readonly sdk: () => Promise<FedimintSdk> = loadFedimintSdk) {}
  /** Joining, leaving and restoring never interleave: two joins could each think the profile had no mnemonic. */
  private serial<T>(run: () => Promise<T>): Promise<T> { const next = this.queue.then(run, run); this.queue = next.catch(() => {}); return next; }

  async start() { this.saved = await this.load(this.network); this.render(); }
  private async load(mode: WalletMode) { return wrap<StoredFedimint | undefined>((await store(STORES.settings, "readonly")).get(key(mode))); }

  /**
   * Opens every federation of this network now. One that does not answer is tried again, later after each failure
   * (`retries`), the others work meanwhile.
   */
  ensureReady(): Promise<void> {
    this.retries.keepOnly(new Set());
    return this.openDue();
  }
  /** The app is back (in front, online, the computer woke), or asked to read again: a federation waiting to be tried again is tried now. */
  wake() {
    if (this.stopped || this.retry === undefined) return;
    void this.ensureReady();
  }
  private holdRetries() { clearTimeout(this.retry); this.retry = undefined; }

  /** Opens the federations not open whose time came; the next try waits for the first of the others. */
  private openDue(): Promise<void> {
    // At home on another device (WISP 06 § Wallets that stay home): never opened here.
    if (awayFrom(`fedimint:${this.network}`) !== undefined) return Promise.resolve();
    this.holdRetries();
    if (this.stopped) return Promise.resolve();
    // No good turn read under a minute old: nothing opens now, and it is tried again (WISP 06 § Wallets).
    return requireTurn().then(() => Promise.all((this.saved?.federations ?? []).filter((f) => this.retries.due(f.id, Date.now())).map((f) => this.open(f).catch(() => undefined))), () => undefined).then(() => {
      if (this.stopped) return;
      void this.refresh();
      const now = Date.now(), waiting = (this.saved?.federations ?? []).filter((f) => !this.clients.has(f.id));
      if (!waiting.length) return;
      // One not tried (no turn read, the mode gate gave up on it) or due again: after 30 s, as always.
      const wait = Math.min(...waiting.map((f) => this.retries.due(f.id, now) ? RETRY_MS : this.retries.at(f.id, now) - now));
      this.holdRetries();
      this.retry = setTimeout(() => { this.retry = undefined; void this.openDue(); }, wait);
    });
  }

  private open(federation: StoredFederation): Promise<FedimintClient> {
    const ready = this.clients.get(federation.id);
    if (ready) return Promise.resolve(ready);
    let opening = this.opening.get(federation.id);
    if (!opening) {
      opening = (async () => {
        try {
          const mnemonic = await this.mnemonic(this.saved!);
          const sdk = await this.sdk();
          // A join the mode gate gave up on still runs, and removes its database if it fails: never under a later try's.
          // The wait itself goes through the gate, so a mode switch or a cut ends it too.
          await this.gate.within(this.joins.get(federation.database) ?? Promise.resolve());
          // Restored from a profile backup (the records came, the client's files did not): joined again, recovering.
          const client = await this.gate.within((await sdk.exists(federation.database))
            ? sdk.open({ database: federation.database, mnemonic })
            : this.joinAgain(sdk, federation, mnemonic), (c) => c.close());
          if (client.federationId !== federation.id) { await client.close(); throw new Error("This federation's database belongs to another federation"); }
          this.attach(federation.id, client);
          return client;
        } catch (error) {
          // A failure, once per try (callers share it): the next one waits longer. A try the mode gate gave up on says nothing.
          if (!(error instanceof ModeChanged)) { this.retries.missed(federation.id, Date.now()); this.problems.set(federation.id, error instanceof Error ? error.message : String(error)); this.render(); }
          throw error;
        } finally { this.opening.delete(federation.id); }
      })();
      this.opening.set(federation.id, opening);
    }
    return opening;
  }

  /**
   * A restored federation's recovery join on its saved database, which `exists` said is not there. One that fails (the
   * guardians not answering, the device offline) leaves the database it made, which never joined: it goes, as `join`
   * removes its own, so the next try joins again. Left, every later try opened it and failed, every 30 s and at each
   * start, and the federation's ecash never came back.
   */
  private joinAgain(sdk: FedimintSdk, federation: StoredFederation, mnemonic: string): Promise<FedimintClient> {
    const { database } = federation;
    const joining = sdk.join({ database, mnemonic, invite: federation.invite, recover: true }).catch(async (error: unknown) => {
      await sdk.remove(database).catch(() => {});
      throw error;
    });
    const settled: Promise<void> = joining.then(() => {}, () => {}).finally(() => { if (this.joins.get(database) === settled) this.joins.delete(database); });
    this.joins.set(database, settled);
    return joining;
  }

  private attach(id: string, client: FedimintClient) {
    this.clients.set(id, client);
    this.retries.forget(id);
    this.problems.delete(id);
    this.unsubscribe.set(id, client.onBalance((msats) => { this.balances.set(id, msats); this.render(); }));
    void this.resumeReceives();
    this.render();
  }

  async stop() { this.stopped = true; this.holdRetries(); this.gate.close(); await this.serial(() => this.closeAll()); }
  /** Joined at least one federation: a card of its own on the wallet page. */
  get configured() { return !!this.saved?.federations.length; }
  /** A join waiting on its federation gives up now, saving nothing. */
  cutShort() { this.gate.interrupt(); }
  resume() { this.gate.resume(); }
  private async closeAll() {
    this.holdRetries();
    this.retries.keepOnly(new Set());
    for (const stop of this.unsubscribe.values()) stop();
    this.unsubscribe.clear();
    const clients = [...this.clients.values()];
    this.clients.clear(); this.balances.clear(); this.problems.clear(); this.watching.clear();
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  }

  private render() {
    const federations: FedimintFederationView[] = (this.saved?.federations ?? []).map(({ database: _database, ...f }) => ({
      ...f,
      balance: sats(this.balances.get(f.id) ?? 0),
      // The balance was read from the federation's client: until then 0 says nothing.
      ...(this.balances.has(f.id) ? { read: true as const } : {}),
      status: this.clients.has(f.id) ? "ready" : this.problems.has(f.id) ? "error" : "connecting",
      error: this.problems.get(f.id),
      lightning: f.modules.includes("ln"),
    }));
    this.view = { federations, balance: federations.reduce((sum, f) => sum + f.balance, 0), history: this.history, error: this.view.error };
    this.events.changed();
  }

  /** Balances and history, read again from every open client. */
  async refresh(): Promise<void> {
    const history: FedimintTx[] = [];
    for (const [id, client] of this.clients) {
      try {
        this.balances.set(id, await client.balance());
        for (const op of await client.operations(50)) { const entry = historyEntry(id, op); if (entry) history.push(entry); }
      } catch (error) { this.problems.set(id, error instanceof Error ? error.message : String(error)); }
    }
    history.sort((a, b) => b.createdAt - a.createdAt);
    this.history = history.slice(0, 100);
    this.render();
  }

  // ── Federations ──────────────────────────────────────────────────────────────────────────────────────────

  /** What an invite code leads to, before anything is joined: name, guardians, version, network, modules. */
  async preview(invite: string): Promise<FederationInfo> {
    const info = await (await this.sdk()).preview(normalizeInvite(invite));
    this.checkFederation(info);
    return info;
  }
  private checkFederation(info: FederationInfo) {
    if (!isFederationId(info.federationId)) throw new Error("The federation answered with an invalid id");
    if (!info.modules.includes("mint")) throw new Error("This federation has no ecash module this app can use (the v1 mint module)");
    if (!info.network) throw new Error("Could not tell which Bitcoin network this federation is on");
    if (fedimintMode(info.network) !== this.network) throw new WrongNetworkError(fedimintMode(info.network), fedimintMode(info.network) === "mainnet" ? engineText("fedimintRealOnTestnet") : engineText("fedimintTestOnMainnet", { chain: info.network }));
  }

  /**
   * Joins a federation. `recover`: the mnemonic was used with this federation before (a restore): the client rebuilds
   * its ecash from the federation's backup instead of starting empty.
   */
  join(invite: string, { recover = false }: { recover?: boolean } = {}): Promise<FedimintFederationView> { return this.serial(async () => { refuseAway(`fedimint:${this.network}`, "Fedimint");
    refuseEncrypted();
    const code = normalizeInvite(invite);
    const sdk = await this.sdk();
    const info = await this.gate.within(sdk.preview(code));
    this.checkFederation(info);
    const saved = this.saved ?? await this.newSeed();
    if (saved.federations.some((f) => f.id === info.federationId)) throw engineError("fedimintAlreadyJoined");
    if (saved.federations.length >= MAX_FEDERATIONS) throw new Error(`At most ${MAX_FEDERATIONS} federations per wallet`);
    const database = fedimintDatabase(crypto.randomUUID());
    const mnemonic = await this.mnemonic(saved);
    // Joined once before on this profile (left, then joined again): the same keys, so it must recover.
    const again = recover || (await this.retiredIds()).includes(info.federationId);
    let client: FedimintClient | undefined;
    try {
      client = await this.gate.within(sdk.join({ database, mnemonic, invite: code, recover: again }), (c) => c.close());
      if (client.federationId !== info.federationId) throw new Error("The federation changed its id while joining");
      const { federationId: _id, ...rest } = await client.info().catch(() => info);
      // The joined client's word wins where it says something: an empty name or guardian list keeps the preview's.
      const said = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0)));
      const federation: StoredFederation = { ...info, ...said, network: info.network, id: info.federationId, database, invite: code, joinedAt: Date.now() };
      delete (federation as Partial<FederationInfo>).federationId;
      const next = { ...saved, federations: [...saved.federations, federation] };
      await transact([STORES.settings], (stores) => { stores[STORES.settings].put(next, key(this.network)); });
      this.saved = next;
      this.attach(federation.id, client);
      void this.refresh();
      return this.view.federations.find((f) => f.id === federation.id)!;
    } catch (error) {
      await client?.close().catch(() => {});
      // Never saved: its database goes, or every failed attempt leaves one behind.
      await sdk.remove(database).catch(() => {});
      throw error;
    }
  }); }

  private async newSeed(): Promise<StoredFedimint> {
    const saved: StoredFedimint = { ...await sealMnemonic(generateMnemonic(wordlist), this.network), federations: [] };
    await transact([STORES.settings], (stores) => { stores[STORES.settings].put(saved, key(this.network)); });
    this.saved = saved;
    return saved;
  }
  private mnemonic(saved: StoredFedimint) { return openRecordSecret(saved.seed, saved.deviceKey, seedAt(this.network)); }
  private async retiredIds(): Promise<string[]> {
    const keys = await wrap<IDBValidKey[]>((await store(STORES.settings, "readonly")).getAllKeys());
    const retired = keys.filter((k): k is string => typeof k === "string" && k.startsWith(`fedimintRetired-${this.network}-`));
    return retired.map((k) => k.slice(`fedimintRetired-${this.network}-`.length));
  }

  /**
   * Leaves a federation that holds nothing and has nothing in flight. Its record is archived (its database stays),
   * so joining it again recovers instead of reusing the same keys fresh.
   */
  leave(federationId: string): Promise<void> { return this.serial(async () => {
    const saved = this.saved, federation = saved?.federations.find((f) => f.id === federationId);
    if (!saved || !federation) throw new Error("Unknown federation");
    const client = this.clients.get(federationId);
    if (!client) throw new Error("Wait for this federation to connect: its balance must be read before leaving it");
    if (sats(await client.balance()) > 0) throw new Error("This federation still holds your sats: spend or move them first");
    if ((await intentRepository.list()).some((i) => i.review.method === "fedimint" && i.review.provider === federationId && ["pending", "submitted", "unknown"].includes(i.review.state))) throw new Error("A payment through this federation is not finished yet");
    // Notes handed out stay "sent" until their refund timer, redeemed or not: taking them back is the only way to
    // know. Redeemed ones stay with whoever redeemed them; the others come back, and then there is money here.
    const out = (await client.operations(100)).filter((op) => historyEntry(federationId, op)?.kind === "notes-out" && historyEntry(federationId, op)?.state === "pending");
    for (const op of out) if (await this.takeBack(federationId, op.id, 15_000) === "pending") throw new Error("Notes you sent from this federation are still being settled: try again in a moment");
    if (sats(await client.balance()) > 0) throw new Error("Notes nobody redeemed came back to this federation: spend or move them first");
    this.unsubscribe.get(federationId)?.(); this.unsubscribe.delete(federationId);
    this.clients.delete(federationId); this.balances.delete(federationId);
    await client.close().catch(() => {});
    const next = { ...saved, federations: saved.federations.filter((f) => f.id !== federationId) };
    await transact([STORES.settings], (stores) => {
      stores[STORES.settings].put(federation, `fedimintRetired-${this.network}-${federationId}`);
      stores[STORES.settings].put(next, key(this.network));
    });
    this.saved = next;
    this.history = this.history.filter((tx) => tx.federation !== federationId);
    this.render();
  }); }

  /**
   * The person removes this wallet (the engine checked what it holds and what they confirmed): every federation is
   * closed, and the wallet's record (its sealed mnemonic and its federations), their client databases and their
   * open chat invoices are deleted. Federations left before, archived under their own keys, stay as they were.
   */
  remove(): Promise<void> {
    this.gate.interrupt();
    this.holdRetries();
    return this.serial(async () => {
      const federations = this.saved?.federations ?? [];
      await this.closeAll();
      const ids = new Set(federations.map((f) => f.id));
      const all = await wrap<IDBValidKey[]>((await store(STORES.settings, "readonly")).getAllKeys());
      const receives: string[] = [];
      for (const k of all) {
        if (typeof k !== "string" || !k.startsWith("fedimintReceive-")) continue;
        const r = await wrap<Partial<Receive> | undefined>((await store(STORES.settings, "readonly")).get(k));
        if (r?.federation && ids.has(r.federation)) receives.push(k);
      }
      await transact([STORES.settings], (stores) => {
        stores[STORES.settings].delete(key(this.network));
        for (const k of receives) stores[STORES.settings].delete(k);
      });
      this.saved = undefined;
      // A try that ended while the wallet closed may have set its retry: nothing is left to open.
      this.holdRetries();
      this.history = [];
      const sdk = federations.length ? await this.sdk().catch(() => undefined) : undefined;
      for (const f of federations) await sdk?.remove(f.database).catch(() => {});
      this.render();
    }).finally(() => this.gate.resume());
  }

  /** The open client of a federation of this network. */
  client(federationId: string): FedimintClient {
    const client = this.clients.get(federationId);
    if (client) return client;
    if (!this.saved?.federations.some((f) => f.id === federationId)) throw new Error(`You have not joined this federation in your ${this.network === "mainnet" ? "Mainnet" : "Testnet"} Fedimint wallet`);
    throw new Error(this.problems.get(federationId) ?? engineText("fedimintConnecting"));
  }
  federation(federationId: string): StoredFederation | undefined { return this.saved?.federations.find((f) => f.id === federationId); }
  /** Joined federations of this network that are open now, in the order they were joined. */
  ready(): StoredFederation[] { return (this.saved?.federations ?? []).filter((f) => this.clients.has(f.id)); }
  /** The ones a chat request names: the payee takes ecash of any of them. */
  requestFederations(): string[] { return this.ready().map((f) => f.id); }

  // ── Money ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Notes out of the wallet, as text to hand over (the wallet page's Send). They come back by themselves if nobody redeems them. */
  async spendNotes(federationId: string, amount: number, ghostly = `wallet-${crypto.randomUUID()}`): Promise<{ notes: string; operationId: string }> {
    assertFedimintAmount(amount);
    const client = this.client(federationId);
    if (sats(await client.balance()) < amount) throw engineError("fedimintNotEnough");
    const spent = await client.spend(amount * 1000, { cancelAfterSecs: NOTES_REFUND_SECS, ghostly });
    void this.refresh();
    return spent;
  }

  /** Which federation of this network issued these notes, and how much they are worth (msats). Null: none we joined. */
  async inspectNotes(notes: string): Promise<{ federation: string; amountMsats: number } | null> {
    const text = notes.trim();
    if (!text || text.length > 32 * 1024) return null;
    for (const [id, client] of this.clients) {
      const parsed = await client.parseNotes(text).catch(() => null);
      if (!parsed) continue;
      if (parsed.federationId ? parsed.federationId === id : id.startsWith(parsed.federationIdPrefix.toLowerCase())) return { federation: id, amountMsats: parsed.amountMsats };
    }
    return null;
  }

  /**
   * Redeems notes into the federation that issued them. `done` once the ecash is ours; `failed` when they were spent.
   * `error`: the redeem was asked for, but the client could not say how it stands (its operation is kept, to ask again).
   */
  async redeemNotes(federationId: string, notes: string, ghostly: string, waitMs = 60_000): Promise<{ operationId: string; state: RedeemState | undefined; error?: string }> {
    const client = this.client(federationId);
    const operationId = await client.redeem(notes.trim(), ghostly);
    const { state, error } = await client.redeemState(operationId, waitMs).then((state) => ({ state, error: undefined }), (e: unknown) => ({ state: undefined, error: e instanceof Error ? e.message : String(e) }));
    void this.refresh();
    return { operationId, state, error };
  }
  async redeemState(federationId: string, operationId: string, waitMs: number) { return this.client(federationId).redeemState(operationId, waitMs); }

  /** Pasted on the wallet page: notes of any federation of this network. */
  async receiveNotes(notes: string): Promise<{ federation: string; amount: number }> {
    const found = await this.inspectNotes(notes);
    if (!found) throw new Error(this.clients.size ? "These notes are not from a federation you joined in this wallet" : "Join the federation these notes are from first");
    const { state, error } = await this.redeemNotes(found.federation, notes, `wallet-${crypto.randomUUID()}`);
    if (error !== undefined) throw engineError("fedimintRedeemUnheard");
    if (state === "failed") throw new Error("These notes were already redeemed by someone");
    if (state !== "done") throw new Error("The federation is still redeeming these notes: they will show in the balance");
    return { federation: found.federation, amount: sats(found.amountMsats) };
  }

  /** Takes notes back. `canceled`: they are ours again; `taken`: the recipient redeemed them first; `pending`: not settled yet. */
  async takeBack(federationId: string, operationId: string, waitMs = 30_000): Promise<"canceled" | "taken" | "pending"> {
    const client = this.client(federationId);
    const before = await client.spendState(operationId, 1_500);
    if (before === undefined) throw new Error("This wallet has no record of those notes");
    if (!isFinal(before)) await client.cancelSpend(operationId);
    const state = isFinal(before) ? before : await client.spendState(operationId, waitMs);
    void this.refresh();
    return state === "canceled" || state === "refunded" ? "canceled" : state === "taken" ? "taken" : "pending";
  }
  spendState(federationId: string, operationId: string, waitMs: number) { return this.client(federationId).spendState(operationId, waitMs); }
  /** The spend Ghostly made for a payment, found by the id it put in the operation's meta (after an interruption). */
  async spendFor(federationId: string, paymentId: string): Promise<FedimintOperation | undefined> {
    return (await this.client(federationId).operations(100)).find((op) => op.kind === "mint" && op.variant === "spend_o_o_b" && op.ghostly === paymentId);
  }

  /**
   * An invoice paid into the federation (through its gateway). With `paymentId`, a chat request's: it is watched,
   * across restarts, until paid or expired, and `received` says so.
   */
  async createInvoice(federationId: string, amount: number, memo = "", paymentId?: string, expirySecs = 24 * 60 * 60): Promise<{ invoice: string; operationId: string }> {
    assertFedimintAmount(amount);
    const federation = this.federation(federationId);
    if (!federation?.modules.includes("ln")) throw new Error("This federation has no Lightning gateway module");
    const made = await this.client(federationId).createInvoice(amount * 1000, memo.slice(0, 140), expirySecs, paymentId ?? `wallet-${crypto.randomUUID()}`);
    if (paymentId) {
      const receive: Receive = { federation: federationId, operationId: made.operationId, paymentId, expiresAt: Date.now() + expirySecs * 1000 };
      await transact([STORES.settings], (stores) => { stores[STORES.settings].put(receive, `fedimintReceive-${made.operationId}`); });
      void this.watchReceive(receive);
    }
    return made;
  }
  /** The first federation of this network with a gateway module: where a chat request's invoice is made. */
  invoiceFederation(): string | undefined { return this.ready().find((f) => f.modules.includes("ln"))?.id; }

  private async resumeReceives() {
    const all = await wrap<unknown[]>((await store(STORES.settings, "readonly")).getAll());
    for (const value of all) {
      const r = value as Partial<Receive>;
      if (r && typeof r.operationId === "string" && typeof r.paymentId === "string" && typeof r.federation === "string" && this.clients.has(r.federation)) void this.watchReceive(r as Receive);
    }
  }
  private async watchReceive(receive: Receive) {
    if (this.watching.has(receive.operationId)) return;
    this.watching.add(receive.operationId);
    try {
      for (;;) {
        const client = this.clients.get(receive.federation);
        if (!client || this.stopped) return;
        const asked = Date.now();
        const state = await client.receiveState(receive.operationId, 60_000).catch(() => undefined);
        if (state === "claimed") { this.events.received(receive.paymentId, receive.federation); break; }
        if (state === "canceled" || Date.now() > receive.expiresAt + 60 * 60_000) break;
        // The client waits for a change by itself; one that answers at once (not open, not reachable) is asked again later.
        if (Date.now() - asked < 5_000) await new Promise((resolve) => setTimeout(resolve, fedimintTiming.pollMs));
      }
      await transact([STORES.settings], (stores) => { stores[STORES.settings].delete(`fedimintReceive-${receive.operationId}`); });
      void this.refresh();
    } finally { this.watching.delete(receive.operationId); }
  }
  /** Asks about every chat invoice now ("I paid it from another wallet"). */
  async checkReceives(): Promise<void> {
    const all = await wrap<unknown[]>((await store(STORES.settings, "readonly")).getAll());
    for (const value of all) {
      const r = value as Partial<Receive>;
      if (!r || typeof r.operationId !== "string" || typeof r.paymentId !== "string" || typeof r.federation !== "string") continue;
      const state = await this.clients.get(r.federation)?.receiveState(r.operationId, 1_500).catch(() => undefined);
      if (state === "claimed") this.events.received(r.paymentId, r.federation);
    }
  }

  /** A target naming one of our federations, for a review (the chat's Send answers a request with one). */
  target(federationId: string, address: string): PaymentTarget {
    const federation = this.federation(federationId);
    if (!federation?.network) throw new Error("You have not joined this federation in this wallet");
    return { method: "fedimint", network: federation.network, provider: federationId, asset: "BTC", unit: "sat", address, expiresAt: Date.now() + 23 * 60 * 60 * 1000 };
  }

  // ── Backup ────────────────────────────────────────────────────────────────────────────────────────────────

  async backup(): Promise<{ mnemonic: string; federations: { id: string; name?: string; invite: string }[] }> {
    if (!this.saved) throw new Error("No Fedimint wallet to back up: join a federation first");
    return { mnemonic: await this.mnemonic(this.saved), federations: this.saved.federations.map((f) => ({ id: f.id, name: f.name, invite: f.invite })) };
  }
  /**
   * The mnemonic and the federations' invite codes, sealed with a password the person chooses. The ecash itself is
   * not in the file: restoring re-joins each federation with the mnemonic, and the federation's recovery gives it back.
   */
  async exportBackup(password: string): Promise<string> {
    if (password.length < 12) throw new Error("Use at least 12 characters for the backup password");
    const { mnemonic, federations } = await this.backup();
    const intents = (await intentRepository.list()).filter((i) => i.review.method === "fedimint" && fedimintMode(i.review.network as BitcoinNetwork) === this.network);
    return JSON.stringify({ format: "ghostly-fedimint-encrypted", version: 1, mode: this.network, vault: await sealSeed(JSON.stringify({ format: "ghostly-fedimint", version: 1, mnemonic, federations, intents }), password) });
  }
  /** Into a network without a Fedimint wallet yet: the mnemonic is kept, and every federation is joined again through recovery. */
  restoreBackup(text: string, password: string): Promise<{ joined: number; failed: string[] }> {
    return this.restore(async () => {
      if (text.length > 1024 * 1024) throw new Error("Fedimint backup is too large");
      const envelope = JSON.parse(text);
      if (envelope.format !== "ghostly-fedimint-encrypted" || envelope.version !== 1) throw new Error("Unsupported Fedimint backup");
      if (envelope.mode !== this.network) throw new WrongNetworkError(envelope.mode === "mainnet" ? "mainnet" : "testnet", `This backup is a ${envelope.mode === "mainnet" ? "Mainnet" : "Testnet"} Fedimint wallet`);
      const payload = JSON.parse(await unsealSeed(envelope.vault, password)) as { format: string; version: number; mnemonic: string; federations: { invite: string }[] };
      if (payload.format !== "ghostly-fedimint" || payload.version !== 1 || !Array.isArray(payload.federations)) throw new Error("Invalid Fedimint backup");
      return { mnemonic: payload.mnemonic, invites: payload.federations.map((f) => f.invite) };
    });
  }
  /** The mnemonic and the invite codes typed in: the same recovery. */
  restorePhrase(mnemonic: string, invites: string[]): Promise<{ joined: number; failed: string[] }> { return this.restore(async () => ({ mnemonic, invites })); }
  private async restore(read: () => Promise<{ mnemonic: string; invites: string[] }>): Promise<{ joined: number; failed: string[] }> {
    // At home on another device (WISP 06 § Wallets that stay home): never made again, unlocked or restored over here.
    refuseAway(`fedimint:${this.network}`, "Fedimint");
    refuseEncrypted();
    const { mnemonic, invites } = await read();
    const phrase = mnemonic.trim().toLowerCase().split(/\s+/).join(" ");
    if (!validateMnemonic(phrase, wordlist)) throw new Error("Invalid recovery phrase");
    if (!invites.length || invites.length > MAX_FEDERATIONS) throw new Error("Add the invite code of each federation to restore");
    await this.serial(async () => {
      if (this.saved?.federations.length) throw new Error("Restore into a Fedimint wallet that has joined no federation yet; this one will not be replaced");
      if (this.saved) await transact([STORES.settings], (stores) => { stores[STORES.settings].put(this.saved!, `fedimintWallet-retired-${this.network}-${Date.now()}`); });
      const saved: StoredFedimint = { ...await sealMnemonic(phrase, this.network), federations: [] };
      await transact([STORES.settings], (stores) => { stores[STORES.settings].put(saved, key(this.network)); });
      this.saved = saved;
    });
    const failed: string[] = [];
    let joined = 0;
    for (const invite of invites) {
      try { await this.join(invite, { recover: true }); joined++; } catch (error) { failed.push(`${invite.slice(0, 16)}…: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return { joined, failed };
  }
}

const isFinal = (state: SpendState | undefined) => state === "canceled" || state === "taken" || state === "refunded";
