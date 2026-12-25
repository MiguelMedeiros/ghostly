import { STORES, store, transact, wrap } from "../../../shared/idb";
import type { WalletMode } from "../../../shared/mints";
import { ModeChanged, ModeGate } from "../modeGate";
import { openRecordSecret, recordSealer, type RecordSecret } from "../../dataKey";
import { requireTurn } from "../away";
import { AskBackoff } from "../../askBackoff";
import { describeProvider, networkMode, offeredIn, redact, sourceProblem, type ProviderDescriptor, type ProviderDescriptorView, type ProviderHost, type ProviderKind, type ProviderNetwork, type ProviderSettings, type SourceProblem } from "./types";

/**
 * What is stored for a source, under `<kind>Source-<mode>` (or `<kind>Source-<mode>-<key>`, one Lightning card of
 * several) in the settings store: never in the Settings object (which the UI sees), and its secrets sealed like the
 * Ark and USDT seeds (`dataKey.ts`): with a device key beside them, or under the profile's data key with none.
 */
interface StoredSource {
  providerId: string;
  config: Record<string, string>;
  secrets?: RecordSecret;
  deviceKey?: string;
  savedAt: number;
}
const SECRETS = "providerSource.secrets";

/** The last balance a source read, under `<kind>SourceSeen-<mode>`: shown while it reconnects after a restart. */
interface SeenBalance { providerId: string; balance?: number; unconfirmed?: number; at: number }

export interface SourceView {
  mode: WalletMode;
  /** Absent: no source (on-chain has none until one is chosen). */
  providerId?: string;
  label?: string;
  /** The built-in default of this kind (the Cashu mints for Lightning). */
  isDefault?: boolean;
  custodial?: boolean;
  /** The non-secret settings, as saved. */
  config?: Record<string, string>;
  /** The names of the secret fields that are saved. Their values never leave the engine. */
  secrets?: string[];
  status: "none" | "connecting" | "ready" | "error";
  network?: ProviderNetwork;
  alias?: string;
  /** Spendable sats, when the source says. */
  balance?: number;
  /** What the source holds was read once since it connected (or it says it shows none): until then `balance` says nothing. */
  read?: true;
  /** On-chain: sats in the mempool. */
  unconfirmed?: number;
  /**
   * The balance shown is the last one read (at this time), not a fresh one: the source is not connected.
   * Absent once it reads again.
   */
  balanceAt?: number;
  /**
   * While `connecting` after a failed attempt, why it failed (it is being tried again by itself); while
   * `error`, why the source is unavailable.
   */
  error?: string;
  /** What kind of failure `error` is: no answer (tried again by itself), a setting to change, or other. */
  problem?: SourceProblem;
  /** Attempts that failed in a row, and when the next one starts (it also starts on Retry, or on waking). */
  failures?: number;
  retryAt?: number;
  /** The providers that can be picked here (this platform, this mode), in registry order. */
  offered: ProviderDescriptorView[];
}

interface Connectable { info(): Promise<{ network: ProviderNetwork; alias?: string }>; close(): Promise<void> }

export interface SourcesOptions<P> {
  kind: ProviderKind;
  /** The network this source belongs to: Mainnet and Testnet each have their own, both connected at once. */
  network: WalletMode;
  descriptors: () => readonly ProviderDescriptor<P>[];
  /** Read each time a source connects. */
  host: () => Omit<ProviderHost, "mode" | "signal">;
  changed: () => void;
  /** Used while nothing is stored for the mode. */
  defaultId?: string;
  /** One of several sources of this kind and mode (a Lightning card): its own storage keys. Absent: the mode's one. */
  key?: string;
  /** Asked before the source of a mode changes: a refusal (money in flight through it) stops the change. */
  refuseReplacing?: (providerId: string, mode: WalletMode) => Promise<string | undefined>;
  /**
   * Balance and the like, read after connecting and then every `refreshMs` while it answers; a read with no answer
   * is tried again twice as late each time, up to `REFRESH_SLOW_MS`.
   */
  refresh?: (provider: P) => Promise<Partial<Pick<SourceView, "balance" | "unconfirmed">>>;
  refreshMs?: number;
  /** How long to wait before the next attempt after `failures` failed ones (tests shorten it). */
  backoff?: (failures: number) => number;
}

/** Where a source is stored: the mode's one, or one of several (`key`). */
export const sourceKey = (kind: ProviderKind, mode: WalletMode, key?: string) => `${kind}Source-${mode}${key ? `-${key}` : ""}`;
const seenKey = (kind: ProviderKind, mode: WalletMode, key?: string) => `${kind}SourceSeen-${mode}${key ? `-${key}` : ""}`;

/**
 * A source that does not answer is tried again by itself: 2 s, 4 s, 8 s… up to 5 minutes, ±20 % so
 * that many apps coming back online do not knock at once.
 */
export const RETRY_MAX_MS = 5 * 60_000;
export function retryDelay(failures: number, random = Math.random): number {
  const base = Math.min(RETRY_MAX_MS, 2_000 * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}
/**
 * "Unavailable" only once it has failed this many times in a row for at least this long: a slow server at
 * start-up is "Connecting…". A wrong setting is unavailable at once (waiting does not fix it).
 */
export const SUSTAINED_FAILURES = 3;
export const SUSTAINED_MS = 30_000;
/**
 * A connected source whose balance read gets no answer (its node went off, the relay is down) is read again twice as
 * late after each failed read, from `refreshMs` up to this (`AskBackoff`, as a Lightning card's pending payment): at
 * the fixed 15 s it was 240 failed requests an hour, for good. A read that answers, waking up and Retry read at once
 * and go back to `refreshMs`.
 */
export const REFRESH_SLOW_MS = 30 * 60_000;
const REFRESH_MS = 15_000;

/** What a source's errors must not show: its secrets as typed, and what it hands on in their place. */
function concealed(descriptor: ProviderDescriptor<unknown> | undefined, settings: ProviderSettings, mode: WalletMode): Record<string, string> {
  let hidden: string[] = [];
  try { hidden = descriptor?.hidden?.(settings, mode) ?? []; } catch { /* the typed secrets still are */ }
  return Object.fromEntries([...Object.values(settings.secrets), ...hidden].entries());
}

/**
 * Gives up on a connection when its signal aborts (a change of settings interrupts an attempt), even if the
 * provider does not listen to it; what still arrives afterwards is closed.
 */
function abortable<P extends Connectable>(work: Promise<P>, signal: AbortSignal): Promise<P> {
  return new Promise<P>((resolve, reject) => {
    const give = () => { reject(new Error("The connection attempt was interrupted")); void work.then((p) => p.close().catch(() => {}), () => {}); };
    if (signal.aborted) return give();
    signal.addEventListener("abort", give, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", give); if (!signal.aborted) resolve(value); },
      (error) => { signal.removeEventListener("abort", give); if (!signal.aborted) reject(error); },
    );
  });
}

/**
 * The active source of one kind (Lightning, on-chain) of one network: Mainnet and Testnet each have their
 * own, both connected at once. Every change is serialized.
 */
export class ProviderSources<P extends Connectable> {
  private readonly mode: WalletMode;
  private stored?: StoredSource;
  private descriptor?: ProviderDescriptor<P>;
  private provider?: P;
  /** The connected source's secrets, only to blank them out of error messages. */
  private secrets: Record<string, string> = {};
  private controller = new AbortController();
  private readonly gate = new ModeGate();
  private queue: Promise<unknown> = Promise.resolve();
  private connecting?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  /**
   * Failed attempts in a row, and since when (`performance.now()`): what makes a failure sustained. On the wall clock,
   * one set back kept a source that is down "Connecting…" until the clock caught up, its error never said.
   */
  private failures = 0;
  private failingSince?: number;
  private seen?: SeenBalance;
  private stopped = false;
  /** When the balance is read next, while reads get no answer (one key: this source). */
  private readonly reads: AskBackoff<"balance">;
  /** Balance reads under way, and whether another call to the source got its answer meanwhile (`answered`). */
  private reading = 0;
  private answeredMeanwhile = false;
  /** An answer to another call already brought a read since the last read that answered: the next ones wait their turn. */
  private answerRead = false;
  /** The balance changed while a read was under way (`balanceChanged`): it may say the old one, so one more follows it. */
  private changedMeanwhile = false;
  view: SourceView = { mode: "mainnet", status: "none", offered: [] };

  constructor(private readonly options: SourcesOptions<P>) {
    this.mode = options.network; this.view = { mode: options.network, status: "none", offered: [] };
    const every = options.refreshMs ?? REFRESH_MS;
    this.reads = new AskBackoff(every, Math.max(every, REFRESH_SLOW_MS));
  }

  private serial<T>(run: () => Promise<T>): Promise<T> { const next = this.queue.then(run, run); this.queue = next.catch(() => {}); return next; }
  private find(id: string) { return this.options.descriptors().find((d) => d.id === id); }
  private offered() { return this.options.descriptors().filter((d) => offeredIn(d, this.options.host().platform, this.mode)).map((d) => describeProvider(d as ProviderDescriptor<unknown>)); }
  private async load(mode: WalletMode) {
    const settings = await store(STORES.settings, "readonly");
    const [stored, seen] = await Promise.all([wrap<StoredSource | undefined>(settings.get(sourceKey(this.options.kind, mode, this.options.key))), wrap<SeenBalance | undefined>(settings.get(seenKey(this.options.kind, mode, this.options.key)))]);
    this.stored = stored; this.seen = seen;
    this.failures = 0; this.failingSince = undefined;
  }

  /** The source of the mode (stored, else the default), not connected yet: with the last balance it read. */
  private idle(): SourceView {
    const id = this.stored?.providerId ?? this.options.defaultId;
    const descriptor = id ? this.find(id) : undefined;
    const seen = id && this.seen?.providerId === id ? this.seen : undefined;
    return {
      mode: this.mode, offered: this.offered(), providerId: id, label: descriptor?.label ?? id, custodial: descriptor?.custodial,
      isDefault: !!id && id === this.options.defaultId, config: this.stored?.config,
      secrets: descriptor?.fields.filter((f) => f.kind === "secret" && this.stored?.secrets).map((f) => f.name),
      status: !id ? "none" : descriptor ? "connecting" : "error",
      error: id && !descriptor ? `${id} is not available in this version of Ghostly` : undefined,
      ...(seen ? { balance: seen.balance, unconfirmed: seen.unconfirmed, balanceAt: seen.at } : {}),
    };
  }

  async start() { await this.load(this.mode); this.view = this.idle(); }

  /** Where this source is stored, and what its secrets are bound to. */
  private get storageKey() { return sourceKey(this.options.kind, this.mode, this.options.key); }
  private async unsealed(stored: StoredSource): Promise<Record<string, string>> {
    return stored.secrets ? JSON.parse(await openRecordSecret(stored.secrets, stored.deviceKey, { store: STORES.settings, key: this.storageKey, field: SECRETS })) as Record<string, string> : {};
  }

  /**
   * One saved secret of the source (a handoff asks whether an LND card pins its certificate, and a Breez phrase), or
   * undefined. A connected source reads the secrets it connected with, as `holds` does; one that is not unseals them.
   */
  async secret(name: string): Promise<string | undefined> {
    const stored = this.stored;
    if (!stored?.secrets) return undefined;
    const secrets: Record<string, unknown> = this.provider ? this.secrets : await this.unsealed(stored);
    const value = secrets[name];
    return typeof value === "string" && value ? value : undefined;
  }

  /** The list of providers changed (a plugin registered): the picker is told, nothing reconnects. */
  refreshOffered() { this.view = { ...this.view, offered: this.offered() }; this.options.changed(); }

  /**
   * Connects the mode's source in the background, and keeps trying while it cannot be reached: "Connecting…"
   * (with the last balance it read) until the failure is sustained, then "Unavailable", still retrying with
   * backoff. `eager` (Retry, waking up): shows "Connecting…" again while it tries.
   */
  ensureReady(eager = false): Promise<void> {
    return this.connecting ??= this.serial(() => this.connect(eager)).finally(() => { this.connecting = undefined; });
  }

  /**
   * Retry, now: the wait before the next attempt is skipped (a connected source reads its balance now, whatever
   * the wait its failed reads earned). Resolves when the attempt ends. A read already under way may have started
   * before what Retry is for: one more comes right after it (this resolves at once), never two at once.
   */
  retryNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.provider) {
      this.reads.forget("balance");
      if (this.reading) { this.changedMeanwhile = true; return Promise.resolve(); }
      return this.refresh();
    }
    clearTimeout(this.retry);
    return this.ensureReady(true);
  }

  /**
   * The app is back (in front, online, the computer woke): a source that is not connected is tried now, and
   * a connected one reads its balance now, unless a read is under way: a slow source got one more read each time
   * the window came back to the front (every 5 s at most), up to three at once on a source taking 15 s.
   */
  wake() {
    if (this.stopped) return;
    if (this.provider) { this.reads.forget("balance"); if (!this.reading) void this.refresh(); return; }
    if (this.failures && !this.connecting) void this.retryNow();
  }

  /**
   * The connected source answered another call (a payment, a fee estimate, an invoice made or looked up): it is back.
   * While its balance reads get no answer, the balance is read now rather than when the wait they earned ends; a
   * read that answers forgets that wait, as any does. A read already under way is left to say it (if it gets no
   * answer, the next one is `refreshMs` later). Once per stretch of failed reads, and one that fails keeps doubling
   * the wait: a source that answers everything but its balance keeps the slow pace. A source whose reads answer:
   * nothing changes.
   */
  answered(provider: P) {
    if (this.stopped || provider !== this.provider || !this.options.refresh || !this.view.error || this.answerRead) return;
    this.answerRead = true;
    if (this.reading) { this.answeredMeanwhile = true; return; }
    void this.refresh();
  }

  /**
   * What the connected source holds changed (a payment through it went through, an invoice of ours was seen paid): its
   * balance is read now, failed reads or not, instead of on its timer: the card, the wallet's total and the Send
   * picker would show the balance from before it for up to `refreshMs`. A read already under way may have started
   * before: one more comes right after it, never two at once. It is also the one read an answer brings (`answered`).
   */
  balanceChanged(provider: P) {
    if (this.stopped || provider !== this.provider || !this.options.refresh) return;
    this.answerRead = true;
    if (this.reading) { this.changedMeanwhile = true; return; }
    void this.refresh();
  }

  private async connect(eager = false) {
    clearTimeout(this.retry);
    if (this.stopped || this.provider) return;
    const id = this.stored?.providerId ?? this.options.defaultId;
    const descriptor = id ? this.find(id) : undefined;
    if (!id || !descriptor) { this.view = this.idle(); this.options.changed(); return; }
    if (eager && this.view.status === "error") { this.view = { ...this.view, status: "connecting", retryAt: undefined }; this.options.changed(); }
    const signal = this.controller.signal;
    let secrets: Record<string, string> = {};
    try {
      if (this.stored?.secrets) secrets = await this.unsealed(this.stored);
      const { provider, network, alias } = await this.open(descriptor, { config: this.stored?.config ?? {}, secrets });
      this.descriptor = descriptor; this.provider = provider; this.secrets = secrets;
      this.failures = 0; this.failingSince = undefined;
      this.view = { ...this.idle(), status: "ready", network, alias };
      this.options.changed();
      void this.refresh();
    } catch (error) {
      // Stopped, another mode, or interrupted by a change of settings: whoever did it connects next.
      if (this.stopped || error instanceof ModeChanged || signal.aborted) return;
      const now = Date.now();
      this.failures++;
      const elapsed = performance.now();
      this.failingSince ??= elapsed;
      const problem = sourceProblem(error);
      const sustained = problem === "config" || (this.failures >= SUSTAINED_FAILURES && elapsed - this.failingSince >= SUSTAINED_MS);
      const delay = (this.options.backoff ?? retryDelay)(this.failures);
      this.view = { ...this.idle(), status: sustained ? "error" : "connecting", error: `Could not connect to ${descriptor.label}: ${redact(error, concealed(descriptor, { config: this.stored?.config ?? {}, secrets }, this.mode))}`, problem, failures: this.failures, retryAt: now + delay };
      this.options.changed();
      this.retry = setTimeout(() => void this.ensureReady(), delay);
    }
  }

  /** Creates a provider and checks it is on a network of this mode before anything uses it. */
  private async open(descriptor: ProviderDescriptor<P>, settings: ProviderSettings, controller = this.controller) {
    // The Breez source shares its database with the Spark wallet of its phrase: one writer, after a fresh turn read.
    if (descriptor.id === "breez") await requireTurn();
    const signal = controller.signal;
    const provider = await this.gate.within(abortable(descriptor.create(settings, { ...this.options.host(), mode: this.mode, signal }), signal), (p) => p.close());
    try {
      const { network, alias } = await this.gate.within(provider.info());
      if (!descriptor.networks.includes(network)) throw new Error(`it runs on ${network}, which ${descriptor.label} does not support here`);
      if (networkMode(network) !== this.mode) throw new Error(this.mode === "mainnet" ? `it runs on ${network}, a test network: set it up as a Testnet wallet instead` : "it runs on Bitcoin, real money: set it up as a Mainnet wallet instead");
      return { provider, network, alias };
    } catch (error) { await provider.close().catch(() => {}); throw error; }
  }

  /**
   * Makes `providerId` this mode's source, with the values typed in its form. It is connected and its
   * network checked first; only then are its settings saved (secrets sealed) and the old source closed.
   */
  set(providerId: string, values: Record<string, string>): Promise<void> {
    const interrupted = this.interrupt();
    return this.afterChange(interrupted, this.serial(async () => {
      const { descriptor, settings } = this.settingsOf(providerId, values);
      await this.guard();
      await this.apply(descriptor, settings, false);
    }));
  }

  /** The form's values as a source's settings, checked: its secrets apart. Throws what to fix. */
  settingsOf(providerId: string, values: Record<string, string>): { descriptor: ProviderDescriptor<P>; settings: ProviderSettings } {
    const descriptor = this.find(providerId);
    if (!descriptor || !offeredIn(descriptor, this.options.host().platform, this.mode)) throw new Error("That source is not available here");
    const settings: ProviderSettings = { config: {}, secrets: {} };
    for (const field of descriptor.fields) {
      const value = (values[field.name] ?? "").trim();
      if (!value && !field.optional) throw new Error(`Enter ${field.label.toLowerCase()}`);
      if (field.kind === "select" && value && !field.options?.some((o) => o.value === value)) throw new Error(`Choose ${field.label.toLowerCase()}`);
      if (value) (field.kind === "secret" ? settings.secrets : settings.config)[field.name] = value;
    }
    descriptor.validate?.(settings, this.mode);
    return { descriptor, settings };
  }

  /**
   * Whether the saved source is this provider reaching the same wallet (the same wallet added twice): the provider's
   * `wallet` says which one (an NWC URI spelled another way, or another app connection to it, is the same), else these
   * very settings. A connected source compares the secrets it connected with; one that is not unseals them here (a
   * 600,000-iteration key: once per card of the kind, each new card took 320 ms more). They never leave.
   */
  async holds(providerId: string, settings: ProviderSettings): Promise<boolean> {
    const stored = this.stored;
    if (!stored || stored.providerId !== providerId) return false;
    const connected = this.provider ? this.secrets : undefined;
    const unseal = async () => connected ?? await this.unsealed(stored);
    const wallet = this.find(providerId)?.wallet;
    if (wallet) {
      const secrets = await unseal();
      try { return wallet({ config: stored.config, secrets }) === wallet(settings); } catch { return false; }
    }
    const same = (a: Record<string, string>, b: Record<string, string>) => {
      const keys = Object.keys(a).sort();
      return JSON.stringify(keys) === JSON.stringify(Object.keys(b).sort()) && keys.every((k) => a[k] === b[k]);
    };
    return same(stored.config, settings.config) && same(await unseal(), settings.secrets);
  }

  /**
   * Changes the `changeable` fields (a server address) of this mode's saved source, keeping its sealed
   * secrets and whose money it is: the wallet stays, only where it reads the chain changes. Connected and
   * checked first, like `set`; a refusal leaves the saved source as it was.
   */
  reconfigure(values: Record<string, string>): Promise<void> {
    const interrupted = this.interrupt();
    return this.afterChange(interrupted, this.serial(async () => {
      const stored = this.stored;
      const descriptor = stored ? this.find(stored.providerId) : undefined;
      if (!stored || !descriptor) throw new Error("There is no saved source to change");
      const changeable = descriptor.fields.filter((f) => f.changeable);
      if (!changeable.length) throw new Error(`${descriptor.label} has no server to change`);
      const config = { ...stored.config };
      for (const field of changeable) {
        if (!(field.name in values)) continue;
        const value = (values[field.name] ?? "").trim();
        if (!value && !field.optional) throw new Error(`Enter ${field.label.toLowerCase()}`);
        if (value) config[field.name] = value; else delete config[field.name];
      }
      const settings: ProviderSettings = { config, secrets: await this.unsealed(stored) };
      descriptor.validate?.(settings, this.mode);
      await this.apply(descriptor, settings, true);
    }));
  }

  /** A change refused after interrupting an attempt: the saved source goes on connecting as before. */
  private afterChange(interrupted: boolean, change: Promise<void>): Promise<void> {
    return change.finally(() => { if (interrupted && !this.provider && !this.stopped) void this.ensureReady(); });
  }

  /**
   * A connection attempt under way (or waiting to try again) gives way to a change of settings, instead of
   * holding it for its time-out. Says whether there was one.
   */
  private interrupt(): boolean {
    if (this.provider || (!this.connecting && !this.failures)) return false;
    clearTimeout(this.retry);
    this.controller.abort(); this.controller = new AbortController();
    return true;
  }

  /** Connects `settings`, then saves them and replaces the current source. `same`: the same wallet, reconfigured. */
  private async apply(descriptor: ProviderDescriptor<P>, settings: ProviderSettings, same: boolean) {
    const providerId = descriptor.id;
    let opened: Awaited<ReturnType<typeof this.open>>;
    // Its own signal: closing the source it replaces aborts that one's, not this one's.
    const controller = new AbortController();
    try { opened = await this.open(descriptor, settings, controller); }
    catch (error) { throw error instanceof ModeChanged ? error : new Error(`Could not connect to ${descriptor.label}: ${redact(error, concealed(descriptor, settings, this.mode))}`); }
    const sealer = recordSealer({ store: STORES.settings, key: this.storageKey });
    const stored: StoredSource = { providerId, config: settings.config, savedAt: Date.now(),
      ...(Object.keys(settings.secrets).length ? { secrets: await sealer.seal(JSON.stringify(settings.secrets), SECRETS), ...sealer.beside } : {}) };
    // The default with nothing to configure is what an empty mode already uses: nothing to store.
    const plain = providerId === this.options.defaultId && !Object.keys(settings.config).length && !stored.secrets;
    // Another wallet's last balance is not this one's.
    if (!same) this.seen = undefined;
    try {
      await transact([STORES.settings], (s) => {
        if (plain) s[STORES.settings].delete(sourceKey(this.options.kind, this.mode, this.options.key)); else s[STORES.settings].put(stored, sourceKey(this.options.kind, this.mode, this.options.key));
        if (!same) s[STORES.settings].delete(seenKey(this.options.kind, this.mode, this.options.key));
      });
    }
    catch (error) { await opened.provider.close().catch(() => {}); throw error; }
    await this.disconnect();
    this.controller = controller;
    this.failures = 0; this.failingSince = undefined;
    this.stored = plain ? undefined : stored; this.descriptor = descriptor; this.provider = opened.provider; this.secrets = settings.secrets;
    this.view = { ...this.idle(), status: "ready", network: opened.network, alias: opened.alias };
    this.options.changed();
    void this.refresh();
  }

  /** Forgets this mode's source (and its sealed secrets): the default, if there is one, takes over. */
  clear(): Promise<void> {
    this.interrupt();
    return this.serial(async () => {
      await this.guard();
      await transact([STORES.settings], (s) => { s[STORES.settings].delete(sourceKey(this.options.kind, this.mode, this.options.key)); s[STORES.settings].delete(seenKey(this.options.kind, this.mode, this.options.key)); });
      await this.disconnect(true);
      this.stored = undefined; this.seen = undefined;
      this.failures = 0; this.failingSince = undefined;
      this.view = this.idle(); this.options.changed();
    }).then(() => this.ensureReady());
  }

  /**
   * Forgets this source for good (its card is removed): its settings, sealed secrets and last balance go, it is
   * closed, and nothing takes over. Refused while a payment through it has not ended.
   */
  forget(): Promise<void> {
    this.interrupt();
    return this.serial(async () => {
      await this.guard();
      await transact([STORES.settings], (s) => { s[STORES.settings].delete(sourceKey(this.options.kind, this.mode, this.options.key)); s[STORES.settings].delete(seenKey(this.options.kind, this.mode, this.options.key)); });
      this.stopped = true;
      this.gate.close();
      await this.disconnect(true);
      this.stored = undefined; this.seen = undefined;
      this.view = { mode: this.mode, status: "none", offered: [] };
    });
  }

  private async guard() {
    const current = this.stored?.providerId ?? this.options.defaultId;
    const refusal = current ? await this.options.refuseReplacing?.(current, this.mode) : undefined;
    if (refusal) throw new Error(refusal);
  }

  /** The connected source, waiting for a connection under way. Throws when there is none. */
  async use(): Promise<{ provider: P; descriptor: ProviderDescriptor<P> }> {
    if (!this.provider) await this.ensureReady();
    if (!this.provider || !this.descriptor) throw new Error(this.view.status === "none" ? `No ${this.options.kind === "onchain" ? "Bitcoin" : "Lightning"} source is set up` : this.view.error ?? "The source is still connecting");
    return { provider: this.provider, descriptor: this.descriptor };
  }

  /** A change waiting on its connection gives up now (a creation that took too long); nothing is saved. */
  cutShort() { this.gate.interrupt(); }
  resume() { this.gate.resume(); }

  /** The connected source's id, when one is connected right now. */
  get activeId(): string | undefined { return this.provider ? this.descriptor?.id : undefined; }
  get active(): P | undefined { return this.provider; }

  async refresh() {
    clearTimeout(this.timer);
    const provider = this.provider;
    if (!provider) return;
    // A kind of source with nothing to read shows no balance: what it shows is read.
    if (!this.options.refresh) { if (!this.view.read) { this.view = { ...this.view, read: true }; this.options.changed(); } return; }
    const before = this.view;
    let wait = this.options.refreshMs ?? REFRESH_MS;
    this.reading++;
    try {
      const details = await this.options.refresh(provider);
      if (provider !== this.provider) return;
      this.view = { ...this.view, ...details, read: true, balanceAt: undefined, error: undefined };
      this.remember(details);
      this.reads.forget("balance");
      this.answerRead = false;
    } catch (error) {
      if (provider !== this.provider) return;
      // Its error stays shown until a read answers.
      this.view = { ...this.view, error: `Could not read the balance: ${redact(error, concealed(this.descriptor, { config: this.stored?.config ?? {}, secrets: this.secrets }, this.mode))}` };
      wait = this.reads.missed("balance", Date.now());
      // The source answered another call while this read was under way (it may have started before the source was
      // back): the next read comes soon, once, and the wait goes on doubling from where it was.
      if (this.answeredMeanwhile) wait = this.options.refreshMs ?? REFRESH_MS;
    } finally {
      this.reading--;
      if (!this.reading) this.answeredMeanwhile = false;
    }
    // A read that says what the view already did (the same balance, or none) changes nothing: every 15 s it made a
    // whole wallet view and engine state, with no wallet at all.
    const after = this.view as unknown as Record<string, unknown>, was = before as unknown as Record<string, unknown>;
    if (Object.keys({ ...was, ...after }).some(key => was[key] !== after[key])) this.options.changed();
    if (!this.provider) return;
    clearTimeout(this.timer);
    // The balance changed while this read was under way: it may have said the old one.
    if (this.changedMeanwhile && !this.reading) { this.changedMeanwhile = false; void this.refresh(); return; }
    this.timer = setTimeout(() => void this.refresh(), wait);
  }

  /** Keeps the balance read, for the next start: written only when it changed. */
  private remember({ balance, unconfirmed }: Partial<Pick<SourceView, "balance" | "unconfirmed">>) {
    const providerId = this.descriptor?.id;
    // The default (the Cashu mints) connects without a network: nothing to show meanwhile.
    if (!providerId || providerId === this.options.defaultId || (balance === undefined && unconfirmed === undefined)) return;
    const was = this.seen;
    if (was?.providerId === providerId && was.balance === balance && was.unconfirmed === unconfirmed) return;
    const seen: SeenBalance = { providerId, balance, unconfirmed, at: Date.now() }, key = seenKey(this.options.kind, this.mode, this.options.key);
    this.seen = seen;
    void transact([STORES.settings], (s) => { s[STORES.settings].put(seen, key); }).catch(() => {});
  }

  /** `forget`: the source is removed, so what it keeps on this device goes too (a provider's own `forget`). */
  private async disconnect(forget = false) {
    clearTimeout(this.timer); clearTimeout(this.retry); this.reads.forget("balance"); this.answerRead = false; this.changedMeanwhile = false;
    this.controller.abort(); this.controller = new AbortController();
    const provider = this.provider as (P & { forget?: () => Promise<void> }) | undefined;
    this.provider = undefined; this.descriptor = undefined; this.secrets = {};
    await (forget && provider?.forget ? provider.forget() : provider?.close())?.catch(() => {});
  }

  /** Shutting down: nothing reconnects afterwards. */
  async stop() { this.stopped = true; this.gate.close(); await this.serial(() => this.disconnect()); }
}
