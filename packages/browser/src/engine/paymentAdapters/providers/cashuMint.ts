import { decodeBolt11, engineError } from "@ghostly/core";
import type { WalletMode } from "../../../shared/mints";
import type { CashuWallet } from "../../wallet";
import type { LightningInvoice, LightningPaymentRef, LightningProvider, LightningProviderDescriptor } from "./lightning";
import { CASHU_MINT_SOURCE } from "./ids";
import { NothingSpentError, PROVIDER_PLATFORMS } from "./types";

export { CASHU_MINT_SOURCE };

interface MintRef { mint: string; quote: string }
const parseRef = (ref: string | undefined): MintRef => {
  const parsed = JSON.parse(ref ?? "null") as MintRef | null;
  if (!parsed?.mint || !parsed.quote) throw new Error("Unknown Cashu quote");
  return parsed;
};

/**
 * The wallet's refusal, said as nothing spent. Its `engineCode` and `values` stay on it, as on a chat payment's
 * `NoEcashError`: a host reads why by them (the CLI's `refused` for a melt the mint refused, `unavailable` for a mint
 * that did not answer the quote). Its words are the wallet's.
 */
function nothingSpent(error: unknown): NothingSpentError {
  const spent = new NothingSpentError(error instanceof Error ? error.message : String(error));
  const { engineCode, values } = (error ?? {}) as { engineCode?: unknown; values?: unknown };
  if (engineCode !== undefined) Object.assign(spent, { engineCode });
  if (values !== undefined) Object.assign(spent, { values });
  return spent;
}

/**
 * Lightning through the Cashu mints: invoices are mint quotes that turn into ecash once paid, and
 * invoices are paid by melting ecash. The default source, and what Lightning was before sources.
 *
 * The Cashu wallet already polls its quotes and pending melts, mints and books them and says so
 * (`onQuotePaid`, `onMeltResolved`): the engine forwards those, and never polls this source itself.
 */
export class CashuMintLightning implements LightningProvider {
  readonly capabilities = { receive: true, send: true, balance: true, lookup: true };
  readonly settlesItself = true;
  /** The melt quote shown to the person is the one paid: quoting again could change the fee. */
  private readonly quotes = new Map<string, { quote: string; mint: string; amount: number; feeReserve: number }>();

  /** `lastBalance`: the balance in the engine's last wallet view, once there is one (see `ProviderHost.cashuBalance`). */
  constructor(private readonly wallet: CashuWallet, private readonly mode: WalletMode, private readonly lastBalance?: () => number | undefined) {}

  async info() {
    // Test mints issue invoices for worthless sats (often with a mainnet prefix): the mode says which it is.
    // The balance is the wallets' view's, made again whenever the wallet changes: read for itself, it was a whole read
    // of the proofs, the swaps and the history, as each card opened and every 15 s.
    return { network: this.mode === "mainnet" ? "bitcoin" as const : "testnet" as const, balance: this.lastBalance?.() ?? await this.wallet.balance(this.mode) };
  }

  /**
   * `paymentId`: the chat request the invoice answers, kept on the mint quote: the wallet books the ecash minted with
   * the request's note, and asks about a withdrawn request's quote at the closed pace.
   */
  async createInvoice(amount: number, _memo?: string, paymentId?: string): Promise<LightningInvoice> {
    const quote = await this.wallet.receiveLightning(amount, paymentId, this.mode);
    const decoded = decodeBolt11(quote.invoice);
    if (!decoded?.paymentHash) throw new Error("The mint returned an invoice that cannot be read");
    return { invoice: quote.invoice, paymentHash: decoded.paymentHash, amount, expiresAt: quote.expiresAt ?? decoded.expiresAt * 1000, ref: JSON.stringify({ mint: quote.mint, quote: quote.quote }) };
  }

  async invoiceStatus(invoice: LightningInvoice) {
    const { mint, quote } = parseRef(invoice.ref);
    // A test mint's invoice reads paid by itself: until a payer says it paid, it is open (see CashuWallet.vouch).
    const state = await this.wallet.isHeld(quote) ? "UNPAID" : await this.wallet.mintQuoteState(mint, quote);
    if (state === "PAID" || state === "ISSUED") return { state: "paid" as const, amount: invoice.amount };
    return { state: invoice.expiresAt < Date.now() ? "expired" as const : "open" as const };
  }

  /** A real melt quote: its fee reserve is what paying may cost at most. It is kept for `payInvoice`. */
  async estimateFee(invoice: string) {
    const quote = await this.wallet.quoteInvoice(invoice, this.mode);
    this.quotes.set(invoice.trim().toLowerCase(), quote);
    return quote.feeReserve;
  }

  /** The quote behind a fee just shown, when there is one: `payQuote` pays exactly that. */
  quoteFor(invoice: string) {
    return this.quotes.get(invoice.trim().toLowerCase());
  }

  /** The melt quote `payInvoice` pays, when its fee was shown first: what the mint is asked about later. */
  paymentRef(invoice: string) {
    const quote = this.quotes.get(invoice.trim().toLowerCase());
    return quote ? JSON.stringify({ mint: quote.mint, quote: quote.quote } satisfies MintRef) : undefined;
  }

  /**
   * A payment the app was cut off from (the tab closed while it was being paid). A melt written down is the wallet's
   * to settle and report. With none, the mint's word on the quote decides: paid, or never melted (the melt is written
   * down before the mint is handed anything, so an unpaid quote with no melt spent nothing).
   */
  async interruptedPayment(payment: LightningPaymentRef) {
    if (await this.wallet.meltInFlight(payment.invoice)) return "pending" as const;
    if (!payment.ref) return "unknown" as const;
    const { mint, quote } = parseRef(payment.ref);
    const state = await this.wallet.meltQuoteState(mint, quote);
    // Asked again: a melt written while the mint was being asked is the wallet's to settle.
    if (await this.wallet.meltInFlight(payment.invoice)) return "pending" as const;
    return state === "PAID" ? "paid" as const : state === "PENDING" ? "pending" as const : "failed" as const;
  }

  async payInvoice(invoice: string, maxFee: number, note?: string) {
    const key = invoice.trim().toLowerCase();
    let quote = this.quotes.get(key);
    // Nothing reaches the mint's melt before `payQuote`, and it throws only when the sats did not leave.
    try {
      quote ??= await this.wallet.quoteInvoice(invoice, this.mode);
      if (quote.feeReserve > maxFee) throw engineError("lightningFeeTooHigh", { fee: quote.feeReserve });
    } catch (error) {
      throw nothingSpent(error);
    }
    this.quotes.delete(key);
    const ref = JSON.stringify({ mint: quote.mint, quote: quote.quote });
    let paid: boolean;
    try { paid = await this.wallet.payQuote(quote.quote, quote.mint, note); }
    catch (error) { throw nothingSpent(error); }
    return paid ? { state: "paid" as const, ref } : { state: "pending" as const, ref };
  }

  async paymentStatus(payment: LightningPaymentRef) {
    const { mint, quote } = parseRef(payment.ref);
    const state = await this.wallet.meltQuoteState(mint, quote);
    return { state: state === "PAID" ? "paid" as const : state === "PENDING" ? "pending" as const : "failed" as const };
  }

  async close() { this.quotes.clear(); }
}

export const cashuMint: LightningProviderDescriptor = {
  id: CASHU_MINT_SOURCE,
  label: "Cashu mints",
  kind: "lightning",
  description: "Invoices are paid into, and paid from, your Cashu balance. The mints hold the sats.",
  networks: ["bitcoin", "testnet"],
  platforms: PROVIDER_PLATFORMS,
  fields: [],
  custodial: true,
  async create(_settings, host) { return new CashuMintLightning(host.cashu as CashuWallet, host.mode, host.cashuBalance); },
};
