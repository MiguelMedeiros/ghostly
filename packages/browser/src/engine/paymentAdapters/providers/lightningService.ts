import { decodeBolt11, engineError, requestLnurlInvoice, resolveLightningDestination, type LnurlPayParams, type LnurlSuccessAction } from "@ghostly/core";
import { STORES, store, transact, wrap } from "../../../shared/idb";
import { BITCOIN_INVOICE_ON_TESTNET, checkInvoiceNetwork, type WalletMode } from "../../../shared/mints";
import { CASHU_MINT_SOURCE, CashuMintLightning } from "./cashuMint";
import type { LightningInvoice, LightningProvider, LightningProviderDescriptor } from "./lightning";
import { ProviderSources, type SourceView } from "./sources";
import { isNothingSpentError, redact, type ProviderHost } from "./types";
import { AskBackoff } from "../../askBackoff";
import { INVOICE_PACE, nextInvoiceAsk } from "../../invoicePace";

/**
 * One Lightning operation, journaled under `lightningOp-<direction>-<payment hash>` in the settings store
 * BEFORE the provider is asked to spend: after a crash or a lost answer it is only ever reconciled (asked
 * about), never paid again. Incoming invoices are journaled too, so whoever paid a chat request is told
 * once the source sees it paid.
 */
export interface LightningOp {
  direction: "in" | "out";
  providerId: string;
  mode: WalletMode;
  paymentHash: string;
  invoice: string;
  amount: number;
  /** The chat payment request this pays, or is the invoice of. */
  paymentId?: string;
  note?: string;
  ref?: string;
  expiresAt: number;
  createdAt: number;
  /** The source books and reports this itself (the Cashu wallet): the engine does not poll it. */
  selfSettled?: boolean;
  /**
   * The Lightning card it went through (see `lightningCards.ts`). Absent on operations journaled before a network could
   * have several cards: those belong to the card that took over the network's one source (`legacyCard`).
   */
  card?: string;
  /** in: open → paid | expired. out: sending → paid | pending | failed | unknown (a lost answer). */
  state: "open" | "paid" | "expired" | "sending" | "pending" | "failed" | "unknown";
  maxFee?: number;
  fee?: number;
  error?: string;
  settledAt?: number;
}
export type LightningOpView = Omit<LightningOp, "ref" | "note" | "selfSettled">;

/** Options of one Lightning card's service. Without `card`, it is the network's only one (tests, older callers). */
export interface LightningServiceOptions {
  fetch?: typeof fetch;
  /** The card this service is: its operations carry the id, and it reads only its own. */
  card?: string;
  /** Where its source is stored: `lightningSource-<network>-<key>`; absent, the network's one key. */
  key?: string;
  /** Whether a journaled operation is this card's. Default: one carrying its id, or one carrying none. */
  owns?: (op: LightningOp) => boolean;
}
export interface LightningView extends SourceView {
  capabilities?: LightningProvider["capabilities"];
  /** This mode's latest operations, newest first. */
  recent: LightningOpView[];
}
/** `mint`: the Cashu mint that will pay, when the source is the mints; otherwise the source's id. */
export interface LightningQuote { quote: string; mint: string; amount: number; feeReserve: number; source: string }
/** What a person sees of a resolved Lightning address or LNURL before choosing an amount. Amounts are whole sats. */
export interface LnurlView {
  id: string;
  kind: "address" | "lnurl";
  /** The address or LNURL, as normalised. */
  text: string;
  /** The host that learned of the request. */
  domain: string;
  /** The host the invoice is asked from, when it is another. */
  callbackDomain: string;
  minSat: number;
  maxSat: number;
  /** What the service says the payment is for. */
  description: string;
  /** How long a comment may be (LUD-12); 0 when none is taken. */
  commentAllowed: number;
}
/** Who an event is about. `mint`: the Cashu mint it went through, when it did. `invoice`: what it paid or was paid. */
export interface LightningEventOp { paymentId?: string; providerId: string; mint?: string; invoice?: string }

export interface LightningEvents {
  changed(): void;
  /** One of our invoices was paid. `paymentId`: the chat request it belongs to. */
  received(op: LightningEventOp): void;
  /** A payment left pending or unknown ended, one way or the other. */
  resolved(op: LightningEventOp, paid: boolean): void;
  /**
   * Whether the chat request an invoice of ours belongs to was closed (withdrawn, closed, or paid some other way): the
   * source is then asked about it only once more, after it expired (`nextInvoiceAsk`).
   */
  requestClosed?(paymentId: string): boolean;
}

const PREFIX = "lightningOp-";
const opKey = (direction: LightningOp["direction"], hash: string) => `${PREFIX}${direction}-${hash}`;
const RANGE = () => IDBKeyRange.bound(PREFIX, `${PREFIX}\uffff`);
/** Every Lightning operation journaled, of every network and card. */
/** Lightning payments whose call to the source has not returned, on any card of this page (WISP 06 § Payments in flight). */
let paying = 0;
export const lightningPaying = (): number => paying;

/**
 * The journal as last read, for the database it was read from, while nothing wrote it since (`journalVersion`, moved
 * by `LightningService.put`, its one writer). A start read the whole journal 38 times, 8 of them one after another
 * before the chat list could show: with 5,000 past payments the list showed 0.25 s later (0.5-0.75 s at 4x CPU), and
 * a CLI daemon took 0.5 s and 125 MB more to start (agents#1687). Reads in flight together share one.
 */
let journal: { db: IDBDatabase; version: number; ops: Promise<LightningOp[]> } | undefined;
let journalVersion = 0;
const journalWritten = () => { journalVersion++; journal = undefined; };
/** The journal was written outside `LightningService.put` (a test seeding or clearing the store): read it again. */
export const lightningJournalWritten = (): void => journalWritten();

/** Every Lightning operation journaled, as copies: a caller may change what it got. */
export async function readLightningJournal(): Promise<LightningOp[]> {
  const settings = await store(STORES.settings, "readonly"), db = settings.transaction.db;
  let read = journal;
  if (!read || read.db !== db || read.version !== journalVersion) {
    const ops = wrap<LightningOp[]>(settings.getAll(RANGE()));
    const made = read = { db, version: journalVersion, ops };
    journal = made;
    ops.catch(() => { if (journal === made) journal = undefined; });
  }
  return (await read.ops).map((op) => ({ ...op }));
}

/**
 * What the journal says of the payments of one chat request (`DeskLightning.interrupted`): "pending" while one has not
 * ended (sending, pending, unknown: its card settles it and says so), "paid" once one went through, undefined when
 * none left the wallet (none journaled, or only failed ones).
 */
export async function journaledPayment(paymentId: string): Promise<"pending" | "paid" | undefined> {
  const ops = (await readLightningJournal()).filter((op) => op.direction === "out" && op.paymentId === paymentId);
  if (ops.some((op) => op.state === "sending" || op.state === "pending" || op.state === "unknown")) return "pending";
  return ops.some((op) => op.state === "paid") ? "paid" : undefined;
}
/** A payment whose answer was lost is asked about this often while it is new (OUT_FAST_FOR_MS)... */
const OUT_POLL_MS = 15_000;
const OUT_FAST_FOR_MS = 5 * 60_000;
/** ...then, while its source keeps it pending or cannot be reached, twice as late each time up to this. */
const OUT_SLOW_POLL_MS = 1_800_000;
const RECENT = 20;
/** Resolved Lightning addresses are kept this long for the amount to be chosen; this many at most. */
const LNURL_TTL_MS = 10 * 60_000;
const LNURL_KEPT = 20;
/** A source that cannot tell its fee beforehand gets this ceiling, the same one chat requests are paid under. */
export const defaultFeeCap = (amount: number) => Math.max(10, Math.ceil(amount * 0.03));

/**
 * Lightning of one network: its Lightning card, the invoice a chat request on that network carries and paying a
 * contact's invoice on it all come here, and go to this network's active source. The engine has one per network.
 */
export class LightningService {
  readonly sources: ProviderSources<LightningProvider>;
  private readonly quotes = new Map<string, { providerId: string; provider: LightningProvider; invoice: string; amount: number; maxFee: number; paymentHash: string }>();
  private readonly mode: WalletMode;
  private timer?: ReturnType<typeof setTimeout>;
  /** When `timer` fires: a pass that would fire later leaves it as it is. */
  private timerAt = 0;
  /** Per open invoice of ours (payment hash): when the source was last asked about it, in this run. */
  private readonly asked = new Map<string, number>();
  /** Per invoice the screen shows (payment hash): until when (`watch`). */
  private readonly watched = new Map<string, number>();
  /**
   * Per open invoice whose source did not answer about it, or answered with an error (payment hash): as Cashu quotes',
   * on top of its own pace. Asked every minute for good, one invoice cost 60 lookups an hour at a dead node, 20 cost 1,200.
   */
  private readonly invoiceAsk = new AskBackoff(INVOICE_PACE.missedMs, INVOICE_PACE.missedCapMs);
  /** When an open invoice in `recent` next reads as expired (`shownExpiredAt`): the view is read again then. */
  private recentTurns = Infinity;
  /** Per outgoing payment left pending or unknown (payment hash): when its source is asked next, in this run. */
  private readonly outAsk = new AskBackoff(OUT_POLL_MS, OUT_SLOW_POLL_MS);
  private passes: Promise<void> = Promise.resolve();
  private stopped = false;
  private recent: LightningOpView[] = [];
  /** Operations written in this run (`put`): a reconcile pass that wrote one is news, recent or not. */
  private writes = 0;
  /** Lightning addresses and LNURLs resolved, until an amount is chosen for them. */
  private readonly lnurls = new Map<string, { params: LnurlPayParams; at: number }>();

  constructor(readonly network: WalletMode, descriptors: () => readonly LightningProviderDescriptor[], host: () => Omit<ProviderHost, "mode" | "signal">, private readonly events: LightningEvents, defaultId?: string, private readonly options: LightningServiceOptions = {}) {
    this.mode = network;
    this.sources = new ProviderSources<LightningProvider>({
      kind: "lightning", network, descriptors, host, defaultId, key: options.key,
      changed: () => { this.schedule(0); events.changed(); },
      refuseReplacing: (providerId, mode) => this.refusal(providerId, mode),
      refresh: async (provider) => (provider.capabilities.balance ? { balance: provider.readBalance ? await provider.readBalance() : (await provider.info()).balance } : {}),
    });
  }

  /** The card this service is, when the network has several. */
  get card(): string | undefined { return this.options.card; }
  /** Whether a journaled operation went through this card (and this network). */
  owns(op: LightningOp): boolean {
    if (op.mode !== this.mode) return false;
    return this.options.owns ? this.options.owns(op) : op.card === undefined || op.card === this.options.card;
  }

  get view(): LightningView {
    return { ...this.sources.view, capabilities: this.sources.active?.capabilities, recent: this.recent };
  }

  async start() { await this.sources.start(); await this.loadRecent(); }
  ensureReady() { return this.sources.ensureReady(); }
  async stop() { this.stopped = true; clearTimeout(this.timer); this.timer = undefined; await this.sources.stop(); }
  refreshOffered() { this.sources.refreshOffered(); }

  // -- receiving -----------------------------------------------------------------

  async createInvoice(amount: number, context: { memo?: string; paymentId?: string } = {}): Promise<LightningInvoice & { source: string }> {
    const { provider, descriptor } = await this.sources.use();
    if (!provider.capabilities.receive) throw new Error(`${descriptor.label} cannot create invoices`);
    // Receiving needs looking up, as paying does: an invoice the source cannot be asked about would never be seen
    // paid nor expire, and its chat request would wait for good. A source that reports its own (the mints) is told.
    if (!provider.capabilities.lookup && !provider.settlesItself) throw new Error(`${descriptor.label} cannot look up its invoices, so a payment to it would never be seen: receive with another Lightning card, or connect it with invoice lookup allowed`);
    // The mints keep the chat request on their quote: the ecash minted is booked with its note, and a withdrawn
    // request's quote is asked about at the closed pace. The journal op below keeps it for every source.
    const memo = context.memo ?? "Ghostly";
    const created = await (provider instanceof CashuMintLightning ? provider.createInvoice(amount, memo, context.paymentId) : provider.createInvoice(amount, memo));
    this.sources.answered(provider);
    const decoded = decodeBolt11(created.invoice);
    // What goes to a contact must be the invoice we asked for: this amount, this hash, the right chain.
    if (!decoded || decoded.amountSat !== amount || (decoded.paymentHash && decoded.paymentHash !== created.paymentHash) || created.amount !== amount) throw new Error(`${descriptor.label} returned an invoice that does not match the request`);
    this.checkNetwork(decoded.network);
    await this.put({ direction: "in", providerId: descriptor.id, mode: this.mode, ...this.cardField(), paymentHash: created.paymentHash, invoice: created.invoice, amount, paymentId: context.paymentId, ref: created.ref, expiresAt: created.expiresAt, createdAt: Date.now(), selfSettled: !!provider.settlesItself, state: "open" });
    // Nobody paid it yet: it is first asked about after the fast pace's gap.
    this.asked.set(created.paymentHash, Date.now());
    this.schedule(INVOICE_PACE.fastMs);
    return { ...created, source: descriptor.id };
  }

  /**
   * The screen shows this invoice of ours (Receive): the source is asked about it at the fast pace for
   * `INVOICE_PACE.watchMs`, and now if it was not just asked. Returns whether it is an open invoice of this card's.
   */
  async watch(invoice: string): Promise<boolean> {
    const hash = decodeBolt11(invoice)?.paymentHash;
    const op = hash ? await this.get("in", hash) : undefined;
    if (!op || !this.owns(op) || op.state !== "open") return false;
    this.watched.set(op.paymentHash, Date.now() + INVOICE_PACE.watchMs);
    // Its source may be back: the screen asks whatever wait its silence earned.
    this.invoiceAsk.forget(op.paymentHash);
    this.schedule(0);
    return true;
  }

  /**
   * A payer says it paid this invoice of ours: the source is asked about it now, and at the fast pace for
   * `INVOICE_PACE.watchMs`. The other open invoices keep their pace. Returns whether it is an open invoice of this card's.
   */
  async check(invoice: string): Promise<boolean> {
    const hash = decodeBolt11(invoice)?.paymentHash;
    const op = hash ? await this.get("in", hash) : undefined;
    if (!op || !this.owns(op) || op.state !== "open") return false;
    this.watched.set(op.paymentHash, Date.now() + INVOICE_PACE.watchMs);
    this.invoiceAsk.forget(op.paymentHash);
    await this.reconcile(false, op.paymentHash);
    return true;
  }

  /** The Cashu wallet minted the ecash of one of its invoices (it polls its own quotes). */
  async reportInvoicePaid(invoice: string, context: { paymentId?: string; mint?: string } = {}) {
    const hash = decodeBolt11(invoice)?.paymentHash;
    const op = hash ? await this.get("in", hash) : undefined;
    if (op && op.state !== "paid") await this.put({ ...op, state: "paid", settledAt: Date.now() });
    // Quotes made before sources carry their chat request themselves.
    this.events.received({ paymentId: op?.paymentId ?? context.paymentId, providerId: op?.providerId ?? CASHU_MINT_SOURCE, mint: context.mint });
    await this.loadRecent(); this.events.changed();
  }

  // -- Lightning addresses and LNURLs (LUD-16, LUD-06) -----------------------------

  /**
   * Fetches what a Lightning address or LNURL asks for, and keeps it until an amount is chosen. The
   * service's domain learns of the request: the caller says so before asking.
   */
  async resolveDestination(text: string): Promise<LnurlView> {
    const params = await resolveLightningDestination(text, { fetch: this.options.fetch });
    // On the monotonic clock: a device clock set back does not keep an old resolution, nor one set forward drop a new one.
    const now = performance.now();
    for (const [id, entry] of this.lnurls) if (entry.at + LNURL_TTL_MS < now) this.lnurls.delete(id);
    while (this.lnurls.size >= LNURL_KEPT) this.lnurls.delete(this.lnurls.keys().next().value!);
    const id = crypto.randomUUID();
    this.lnurls.set(id, { params, at: now });
    const { destination, callbackDomain, minSat, maxSat, description, commentAllowed } = params;
    return { id, kind: destination.kind, text: destination.text, domain: destination.domain, callbackDomain, minSat, maxSat, description, commentAllowed };
  }

  /**
   * The invoice for `amountSat` from a resolved destination: checked (the amount, a commitment to what
   * was shown, not expired, a network of this mode) before it is quoted and paid like any other invoice.
   */
  async destinationInvoice(id: string, amountSat: number, comment?: string): Promise<{ invoice: string; successAction?: LnurlSuccessAction; note: string }> {
    const entry = this.lnurls.get(id);
    if (!entry || entry.at + LNURL_TTL_MS < performance.now()) { this.lnurls.delete(id); throw new Error("That address was resolved too long ago: check it again"); }
    const { invoice, successAction } = await requestLnurlInvoice(entry.params, amountSat, comment, { fetch: this.options.fetch });
    this.checkNetwork(invoice.network);
    return { invoice: invoice.invoice, successAction, note: entry.params.destination.text };
  }

  /** Whether this card resolved that address (the invoice is asked where it was resolved). */
  hasDestination(id: string) { return this.lnurls.has(id); }

  // -- paying --------------------------------------------------------------------

  /** What paying this invoice costs at most, from the active source. Nothing is spent. */
  async quote(text: string): Promise<LightningQuote> {
    const decoded = decodeBolt11(text);
    if (!decoded) throw new Error("That is not a Lightning invoice");
    if (decoded.amountSat === null) throw new Error("Invoices without an amount are not supported");
    if (!decoded.paymentHash) throw new Error("That invoice has no payment hash");
    if (decoded.expiresAt * 1000 < Date.now()) throw engineError("invoiceExpired");
    this.checkNetwork(decoded.network);
    const { provider, descriptor } = await this.sources.use();
    // A Bitcoin invoice on Testnet: only the mints can tell test sats from real ones (`fakesLightning`, checked when
    // they quote it). Any other Testnet source that pays one is a real node, and would pay it with real money.
    if (this.mode === "testnet" && decoded.network === "bitcoin" && !(provider instanceof CashuMintLightning)) throw new Error(BITCOIN_INVOICE_ON_TESTNET);
    if (!provider.capabilities.send) throw new Error(`${descriptor.label} cannot pay invoices`);
    const maxFee = provider.estimateFee ? await provider.estimateFee(decoded.invoice, decoded.amountSat) : defaultFeeCap(decoded.amountSat);
    if (provider.estimateFee) this.sources.answered(provider);
    if (!Number.isSafeInteger(maxFee) || maxFee < 0) throw new Error(`${descriptor.label} returned an invalid fee`);
    const id = crypto.randomUUID();
    this.quotes.set(id, { providerId: descriptor.id, provider, invoice: decoded.invoice, amount: decoded.amountSat, maxFee, paymentHash: decoded.paymentHash });
    const mint = provider instanceof CashuMintLightning ? provider.quoteFor(decoded.invoice)?.mint : undefined;
    return { quote: id, mint: mint ?? descriptor.id, amount: decoded.amountSat, feeReserve: maxFee, source: descriptor.id };
  }

  hasQuote(id: string) { return this.quotes.has(id); }

  /**
   * Pays a quote. True once paid; false while in flight or unknown (reconciled in the background, never
   * paid again). Throws only when nothing left the wallet.
   */
  async pay(quoteId: string, context: { note?: string; paymentId?: string } = {}): Promise<boolean> {
    const quote = this.quotes.get(quoteId);
    if (!quote) throw new Error("This quote is no longer valid: check the invoice again");
    if (this.sources.active !== quote.provider) { this.quotes.delete(quoteId); throw new Error("The Lightning source changed: check the invoice again"); }
    this.quotes.delete(quoteId);
    // Expired while its quote was shown: refused before the source sees it, as the quote refuses one.
    if ((decodeBolt11(quote.invoice)?.expiresAt ?? 0) * 1000 < Date.now()) throw engineError("invoiceExpired");
    const existing = await this.get("out", quote.paymentHash);
    if (existing && existing.state !== "failed") throw new Error(existing.state === "paid" ? "This invoice is already paid" : "This invoice is already being paid");
    let op: LightningOp = { direction: "out", providerId: quote.providerId, mode: this.mode, ...this.cardField(), paymentHash: quote.paymentHash, invoice: quote.invoice, amount: quote.amount, paymentId: context.paymentId, note: context.note?.slice(0, 140), expiresAt: 0, createdAt: Date.now(), selfSettled: !!quote.provider.settlesItself, state: "sending", maxFee: quote.maxFee, ref: quote.provider.paymentRef?.(quote.invoice) };
    // Written down before the provider sees it: from here on the sats may be gone.
    await this.put(op);
    paying += 1;
    try {
      const result = await quote.provider.payInvoice(quote.invoice, quote.maxFee, context.note);
      // The source answered: a card that could not read its balance reads it now; one paid reads it now anyway (it changed).
      if (result.state === "paid") this.sources.balanceChanged(quote.provider); else this.sources.answered(quote.provider);
      op = result.state === "paid" ? { ...op, state: "paid", fee: result.fee, ref: result.ref ?? op.ref, settledAt: Date.now() } : { ...op, state: "pending", ref: result.ref ?? op.ref };
    } catch (error) {
      if (isNothingSpentError(error)) { await this.put({ ...op, state: "failed", error: redact(error) }); await this.showRecent(); throw error; }
      // A source that cannot look payments up never settles this by itself: say so rather than "being checked".
      op = { ...op, state: "unknown", error: quote.provider.capabilities.lookup ? "No answer from the source. It is being checked; nothing is paid again." : "No answer from the source, and it cannot be asked: check this payment in the wallet itself. It is never paid again." };
    } finally { paying -= 1; }
    await this.put(op);
    await this.showRecent();
    if (op.state !== "paid") this.schedule(OUT_POLL_MS);
    return op.state === "paid";
  }

  /**
   * A payment ended (paid, refused, or left to be checked): the recent list says so now. It was read again only by a
   * later pass, which a balance that changed brought: one refused right after a paid one kept the paid one first. A
   * read that fails leaves it to the next pass: the payment's own outcome is what the caller hears.
   */
  private async showRecent() { if (await this.loadRecent().catch(() => false)) this.events.changed(); }

  /**
   * The Cashu wallet settled a melt it had left pending. `fee`: what a failed one cost, kept by the mint. Written on the
   * entry so the card that paid it says it; the Cashu balance already lost it (the wallet's own `fee` row), and nothing
   * adds it up from here.
   */
  async reportPaymentResolved(invoice: string, paid: boolean, context: { paymentId?: string; mint?: string; fee?: number } = {}) {
    const hash = decodeBolt11(invoice)?.paymentHash;
    const op = hash ? await this.get("out", hash) : undefined;
    const fee = !paid && context.fee && context.fee > 0 ? { fee: context.fee } : {};
    if (op) await this.put({ ...op, state: paid ? "paid" : "failed", ...fee, settledAt: Date.now() });
    this.events.resolved({ paymentId: op?.paymentId ?? context.paymentId, providerId: op?.providerId ?? CASHU_MINT_SOURCE, mint: context.mint, invoice }, paid);
    await this.loadRecent(); this.events.changed();
  }

  // -- reconciling ---------------------------------------------------------------

  /**
   * Asks the active source about everything of its that is open, pending or unknown. One pass at a time. `paced`: an
   * open invoice only when its pace says so (`nextInvoiceAsk`, and not before the wait its source's silence earned,
   * `invoiceAsk`), and a payment left pending or unknown only when its own does (`outAsk`); otherwise every one now.
   * Once one open invoice got no answer in a pass, the others due in it wait as that one does, unasked. `only`: the
   * open invoice with this payment hash alone (a payer says it paid it, `check`).
   */
  reconcile(paced = false, only?: string): Promise<void> {
    const pass = this.passes.then(() => this.reconcileOnce(paced, only));
    this.passes = pass.catch(() => {});
    return pass;
  }

  private async reconcileOnce(paced: boolean, only?: string): Promise<void> {
    if (this.stopped) return;
    let again = 0;
    const later = (ms: number) => { again = again ? Math.min(again, ms) : ms; };
    /** An outgoing payment asked with no answer (pending, or the source unreachable): asked less and less often. */
    const missed = (op: LightningOp) => later(this.outAsk.missed(op.paymentHash, Date.now(), Date.now() < op.createdAt + OUT_FAST_FOR_MS));
    /** Whether a paced pass leaves this outgoing payment for later. */
    const notYet = (op: LightningOp) => {
      if (!paced || this.outAsk.due(op.paymentHash, Date.now())) return false;
      later(Math.max(0, this.outAsk.at(op.paymentHash, Date.now()) - Date.now()));
      return true;
    };
    /** When the next open invoice is due. */
    let invoiceDue = Infinity;
    /** An open invoice got no answer in this pass: the source is taken as down until the next one. */
    let down = false;
    /** An open invoice of ours got no answer: asked again later, and later each time (on top of its own pace). */
    const unanswered = (op: LightningOp) => {
      this.invoiceAsk.missed(op.paymentHash, Date.now());
      invoiceDue = Math.min(invoiceDue, this.nextAsk(op, Date.now()));
    };
    const writes = this.writes;
    try {
      const provider = this.sources.active, providerId = this.sources.activeId;
      const ops = await this.list();
      // What this run knows of invoices that are no longer open goes with them.
      const open = new Set(ops.filter((op) => op.direction === "in" && op.state === "open").map((op) => op.paymentHash));
      for (const pace of [this.asked, this.watched]) for (const hash of pace.keys()) if (!open.has(hash)) pace.delete(hash);
      this.invoiceAsk.keepOnly(open);
      this.outAsk.keepOnly(new Set(ops.filter((op) => op.direction === "out" && ["pending", "unknown"].includes(op.state)).map((op) => op.paymentHash)));
      for (const op of ops) {
        if (!this.owns(op) || (only !== undefined && (op.direction !== "in" || op.paymentHash !== only))) continue;
        if (op.selfSettled) {
          // The source settles and reports its own. One cut off before its answer was written (`recover`) it may
          // never have heard of, and would never report: the source is asked what became of it.
          if (op.direction !== "out" || op.state !== "unknown") continue;
          // No source connected yet: asked again. Another source's waits until its own is active again.
          if (!provider) { later(OUT_POLL_MS); continue; }
          if (op.providerId !== providerId || !provider.interruptedPayment || notYet(op)) continue;
          try {
            const outcome = await provider.interruptedPayment({ invoice: op.invoice, paymentHash: op.paymentHash, ref: op.ref });
            this.sources.answered(provider);
            if (outcome === "pending") missed(op);
            if (outcome !== "paid" && outcome !== "failed") continue;
            this.outAsk.forget(op.paymentHash);
            // Written only over the state that was asked about: the source's own report wins.
            if ((await this.get("out", op.paymentHash))?.state !== "unknown") continue;
            await this.put({ ...op, state: outcome, error: outcome === "failed" ? "The payment did not go through" : undefined, settledAt: Date.now() });
            if (outcome === "paid") this.sources.balanceChanged(provider);
            this.events.resolved(op, outcome === "paid");
          } catch { missed(op); }
          continue;
        }
        // `sending` is a spend under way in this process: its own answer decides. One left by a crash is
        // made `unknown` by `recover` at the next start, and only then asked about.
        const waiting = op.direction === "in" ? op.state === "open" : ["pending", "unknown"].includes(op.state);
        if (!waiting) continue;
        // Another source's operation waits until that source is active again: only it can answer.
        if (!provider || op.providerId !== providerId || !provider.capabilities.lookup) continue;
        if (op.direction === "in") {
          const due = this.nextAsk(op, Date.now());
          if (paced && due > Date.now() + INVOICE_PACE.dueSlackMs) { invoiceDue = Math.min(invoiceDue, due); continue; }
          this.asked.set(op.paymentHash, Date.now());
          // Its source did not answer about another invoice just now: this one waits as that one does.
          if (down) { unanswered(op); continue; }
        } else if (notYet(op)) continue;
        try {
          const unchanged = async () => (await this.get(op.direction, op.paymentHash))?.state === op.state;
          if (op.direction === "in") {
            const status = await provider.invoiceStatus({ invoice: op.invoice, paymentHash: op.paymentHash, amount: op.amount, expiresAt: op.expiresAt, ref: op.ref });
            this.invoiceAsk.forget(op.paymentHash);
            this.sources.answered(provider);
            if (!(await unchanged())) continue;
            if (status.state === "paid") { await this.put({ ...op, state: "paid", settledAt: Date.now() }); this.sources.balanceChanged(provider); this.events.received(op); }
            // The source decides when its invoice is over. Its "open" holds whatever this device's clock reads: a clock
            // ahead, even for a minute, made the invoice final here and a payment inside its real hour was never seen
            // (the view still shows it expired past the expiry, `shownExpiredAt`, and it is asked about at its pace).
            // A source says "expired" as soon as its clock passes the expiry: a payment settling at the boundary (an
            // HTLC in flight, a node's clock behind) would never be seen. It counts past the grace, as the view's. One
            // said before the expiry is the node's final word (LND CANCELED, NWC failed, Fedimint canceled): at once.
            else if (status.state === "expired" && (op.expiresAt + INVOICE_PACE.expiryGraceMs < Date.now() || Date.now() < op.expiresAt)) await this.put({ ...op, state: "expired" });
            else invoiceDue = Math.min(invoiceDue, this.nextAsk(op, Date.now()));
          } else {
            const status = await provider.paymentStatus({ invoice: op.invoice, paymentHash: op.paymentHash, ref: op.ref });
            this.sources.answered(provider);
            if (status.state === "pending") { missed(op); continue; }
            this.outAsk.forget(op.paymentHash);
            // Written only over the state that was asked about: anything newer wins.
            if (!(await unchanged())) continue;
            await this.put({ ...op, state: status.state, fee: status.fee ?? op.fee, error: status.state === "failed" ? "The payment did not go through" : undefined, settledAt: Date.now() });
            if (status.state === "paid") this.sources.balanceChanged(provider);
            this.events.resolved(op, status.state === "paid");
          }
        } catch {
          // The source cannot be asked right now: ask again later (later each time for an invoice), nothing changes.
          if (op.direction === "in") { down = true; unanswered(op); }
          else missed(op);
        }
      }
    } finally {
      // Only a pass that settled something, or whose recent list reads otherwise, is news to the wallet view.
      if (await this.loadRecent() || this.writes !== writes) this.events.changed();
      const wait = Math.min(again || Infinity, invoiceDue - Date.now(), this.recentTurns - Date.now());
      if (wait < Infinity) this.schedule(Math.max(0, wait));
    }
  }

  /**
   * When the source is next asked about this open invoice of ours: at its pace, and not before the wait its silence
   * earned (read through `due`, so a wait the device clock was set back across is over).
   */
  private nextAsk(op: LightningOp, now: number): number {
    return Math.max(this.invoiceAsk.due(op.paymentHash, now) ? 0 : this.invoiceAsk.at(op.paymentHash, 0), nextInvoiceAsk({
      createdAt: op.createdAt,
      expiresAt: op.expiresAt,
      watchedUntil: this.watched.get(op.paymentHash),
      closed: !!op.paymentId && !!this.events.requestClosed?.(op.paymentId),
    }, this.asked.get(op.paymentHash), now));
  }

  /** The next pass in `ms`, unless one is due sooner. It asks only what is due (`reconcile(true)`). */
  private schedule(ms: number) {
    if (this.stopped) return;
    const at = Date.now() + ms;
    if (this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => { this.timer = undefined; void this.reconcile(true); }, ms);
  }

  /** Changing the source is refused while a payment through it has not ended: only it can say how. */
  private async refusal(providerId: string, mode: WalletMode) {
    const open = (await this.list()).filter((op) => op.direction === "out" && !op.selfSettled && op.providerId === providerId && op.mode === mode && this.owns(op) && ["sending", "pending", "unknown"].includes(op.state));
    return open.length ? `A Lightning payment through this source has not ended yet (${open.length}). Wait for it before changing the source.` : undefined;
  }

  private cardField(): Pick<LightningOp, "card"> { return this.options.card === undefined ? {} : { card: this.options.card }; }

  /** A Mainnet source refuses an invoice on a test chain. The reverse (test mints use lnbc) is `quote`'s to refuse. */
  private checkNetwork(network: string) {
    checkInvoiceNetwork(this.mode, network);
  }

  private async get(direction: LightningOp["direction"], hash: string) { return wrap<LightningOp | undefined>((await store(STORES.settings, "readonly")).get(opKey(direction, hash))); }
  private async put(op: LightningOp) {
    this.writes++;
    // Before and after: a read started while this writes may or may not see it, so it is not kept.
    journalWritten();
    try { await transact([STORES.settings], (s) => { s[STORES.settings].put(op, opKey(op.direction, op.paymentHash)); }); }
    finally { journalWritten(); }
  }
  list(): Promise<LightningOp[]> { return readLightningJournal(); }

  /** Crash recovery: a spend journaled as `sending` never got its answer written, so its outcome is unknown. */
  async recover() {
    for (const op of await this.list()) if (op.direction === "out" && op.state === "sending" && this.owns(op)) await this.put({ ...op, state: "unknown", error: "Interrupted. It is being checked; nothing is paid again." });
    this.schedule(0);
  }

  /** True when the recent list reads otherwise than before. */
  private async loadRecent(): Promise<boolean> {
    const was = this.recent, now = Date.now();
    const ops = (await this.list()).filter((op) => this.owns(op)).sort((a, b) => b.createdAt - a.createdAt).slice(0, RECENT);
    this.recentTurns = Math.min(Infinity, ...ops.map((op) => shownExpiredAt(op)).filter((at) => at > now));
    this.recent = ops.map((op) => {
      const { ref: _ref, note: _note, selfSettled: _self, ...view } = op;
      return shownExpiredAt(op) <= now ? { ...view, state: "expired" as const } : view;
    });
    return JSON.stringify(was) !== JSON.stringify(this.recent);
  }
}

/**
 * When an open invoice of ours that this engine asks about reads as expired, though no answer said so: past its expiry
 * and the grace a source's own "expired" gets. Its source may not answer for hours (a node that is off, an NWC relay
 * gone), and "waiting for payment" on an invoice nobody can pay any more is wrong. The journal keeps it open, and it is
 * still asked about (`invoiceAsk`), so a late "paid" counts. Infinity: shown as it is stored.
 */
function shownExpiredAt(op: LightningOp): number {
  return op.direction === "in" && op.state === "open" && !op.selfSettled && op.expiresAt > 0 ? op.expiresAt + INVOICE_PACE.expiryGraceMs + 1 : Infinity;
}
