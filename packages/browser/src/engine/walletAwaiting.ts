import { decodeBolt11, type WalletNetwork } from "@ghostly/core";
import type { StoredPayment, StoredQuote, WalletAwaitingView, WalletType } from "../shared/types";
import { paymentNetwork } from "./paymentAdapters/walletInstances";
import { CASHU_MINT_SOURCE } from "./paymentAdapters/providers/cashuMint";
import type { LightningOp } from "./paymentAdapters/providers/lightningService";
import { invoiceLifetime } from "./invoicePace";

/** What one network's wallets are read from to tell what they still wait for. */
export interface AwaitingSources {
  network: WalletNetwork;
  /** This network's Cashu mints: the Cashu wallet. */
  mints: readonly string[];
  /** Every stored Cashu quote (every network's). */
  quotes: readonly StoredQuote[];
  /** The Lightning journal (every network's). */
  lightningOps: readonly LightningOp[];
  /** This network's default Lightning card for receiving, and its source: the Cashu mints unless the person chose another. */
  lightningSource?: string;
  lightningCard?: string;
  /** The Lightning card an operation went through. */
  lightningOwner?: (op: LightningOp) => string | undefined;
  payments: readonly StoredPayment[];
  now: number;
  /**
   * Whether the chat line of a payment (by its id) is in no chat the person can open (`WalletAwaitingView.chatGone`);
   * absent while the chats are not loaded yet.
   */
  chatGone?: (paymentId: string) => boolean;
}

/** An invoice or a quote a minute past its expiry can no longer be paid (the mints poll with the same grace). */
const GRACE_MS = 60_000;
const TARGETED = new Set<WalletType>(["arkade", "bark", "spark", "bitcoin", "usdt"]);

/**
 * Ecash sent that can still be taken back: not taken yet, or refused by the contact while the mint did not answer the
 * automatic take back (`failed`, its token kept). Its bubble offers both, and `PaymentDesk.forgetLink` keeps both.
 */
export const sentUntaken = (p: StoredPayment): boolean =>
  p.kind === "payment" && p.direction === "out" && (p.state === "pending" || p.state === "failed") && !!p.token;

/**
 * What the wallets of one network still wait for (see `WalletAwaitingView`): what removing one of them would lose, or
 * close. A request of ours counts only for the wallet it can be paid through, and only when there is one: a request a
 * Cashu mint and another Lightning source can both be paid through is not lost when one of them goes.
 */
export function walletAwaiting({ network, mints, quotes, lightningOps, lightningSource, lightningCard, lightningOwner = (op) => op.card, payments, now, chatGone }: AwaitingSources): WalletAwaitingView[] {
  const at = new Set(mints);
  const live = (expiresAt: number | null | undefined) => !expiresAt || expiresAt + GRACE_MS > now;
  const invoiceKey = (invoice: string) => invoice.trim().toLowerCase();

  const pending = payments.filter((p) => p.kind === "request" && p.direction === "out" && p.state === "pending" && !p.closed && paymentNetwork(p) === network);
  const requests = new Set(pending.map((p) => p.id));
  // The request an invoice belongs to: named on it, or found by the invoice (the mints' source does not name it).
  const byInvoice = new Map(pending.filter((p) => p.invoice).map((p) => [invoiceKey(p.invoice!), p.id]));
  const ownerOf = (x: { paymentId?: string; invoice: string }) => x.paymentId ?? byInvoice.get(invoiceKey(x.invoice));
  const withOwner = (id: string | undefined) => (id ? { paymentId: id } : {});

  const cashuQuotes = quotes.filter((q) => at.has(q.mint) && !q.testCoins);
  const claimedBy = new Set<string>();
  const out: WalletAwaitingView[] = [];
  for (const q of cashuQuotes) {
    if (!q.issuedUnclaimed && !q.paid) continue;
    const owner = ownerOf(q);
    out.push({ type: "cashu", kind: q.issuedUnclaimed ? "unclaimed" : "paid", amount: q.amount, ...withOwner(owner) });
    if (owner) claimedBy.add(owner);
  }
  // A quote expires its invoice's lifetime after it was made here, as the wallet's polling takes it: its mint's expiry
  // read on this device's clock, which may run ahead of the mint's, did not count a quote still payable.
  const quoteExpiry = (q: StoredQuote) => {
    const lifetime = invoiceLifetime(q.invoice, q.expiresAt ?? null, q.createdAt);
    return lifetime === null ? null : q.createdAt + lifetime;
  };
  const openQuotes = cashuQuotes.filter((q) => !q.issuedUnclaimed && !q.paid && live(quoteExpiry(q)));
  const cashuInvoices = new Set(openQuotes.map((q) => invoiceKey(q.invoice)));
  const openOps = lightningOps.filter((op) => op.direction === "in" && op.mode === network && op.state === "open" && !op.selfSettled && op.providerId !== CASHU_MINT_SOURCE && live(op.expiresAt));
  /** Each open invoice's Lightning card. */
  const lightningInvoices = new Map(openOps.map((op) => [invoiceKey(op.invoice), lightningOwner(op)]));
  const onCard = (card: string | undefined) => (card !== undefined ? { card } : {});
  /** The Lightning card a request of ours goes through, when it is Lightning's. */
  const cardOf = new Map<string, string | undefined>();

  /** The wallets a request of ours can still be paid through. */
  const ways = (p: StoredPayment): Set<WalletType> => {
    const through = new Set<WalletType>();
    if (p.target?.method === "fedimint" || p.federations) { through.add("fedimint"); return through; }
    if (p.target && TARGETED.has(p.target.method as WalletType)) { through.add(p.target.method as WalletType); return through; }
    if (p.invoice) {
      const key = invoiceKey(p.invoice);
      if (cashuInvoices.has(key)) through.add("cashu");
      else if (lightningInvoices.has(key)) { through.add("lightning"); cardOf.set(p.id, lightningInvoices.get(key)); }
      else {
        // Not in a journal (made before sources journaled their invoices): the source of the network makes them.
        const decoded = decodeBolt11(p.invoice);
        const mints = (lightningSource ?? CASHU_MINT_SOURCE) === CASHU_MINT_SOURCE;
        if (decoded && live(decoded.expiresAt * 1000)) { through.add(mints ? "cashu" : "lightning"); if (!mints) cardOf.set(p.id, lightningCard); }
      }
    }
    if (p.mints?.some((m) => at.has(m))) through.add("cashu");
    return through;
  };

  for (const p of pending) {
    if (claimedBy.has(p.id)) continue;
    const through = ways(p);
    if (through.size !== 1) continue;
    const type = [...through][0];
    out.push({ type, kind: "request", amount: p.amount, paymentId: p.id, ...(type === "lightning" ? onCard(cardOf.get(p.id)) : {}) });
  }
  // A request of ours already paid another way (ecash, another rail): its invoice is still open at the mint or the
  // node, but nobody will pay it now, so it waits for nothing. By its id, or by the invoice when the quote names none.
  const paid = payments.filter((p) => p.kind === "request" && p.direction === "out" && p.state === "settled");
  const paidIds = new Set(paid.map((p) => p.id));
  const paidInvoices = new Set(paid.filter((p) => p.invoice).map((p) => invoiceKey(p.invoice!)));
  const answered = (x: { invoice: string }, owner: string | undefined) => (owner !== undefined && paidIds.has(owner)) || paidInvoices.has(invoiceKey(x.invoice));
  // Invoices of no open request: made on the wallet's Receive, or of a request already closed.
  for (const q of openQuotes) { const owner = ownerOf(q); if ((!owner || !requests.has(owner)) && !answered(q, owner)) out.push({ type: "cashu", kind: "invoice", amount: q.amount, ...withOwner(owner) }); }
  for (const op of openOps) { const owner = ownerOf(op); if ((!owner || !requests.has(owner)) && !answered(op, owner)) out.push({ type: "lightning", kind: "invoice", amount: op.amount, ...withOwner(owner), ...onCard(lightningOwner(op)) }); }

  // Ecash sent that the contact has not taken yet: only the wallet it came from can take it back. One whose chat was
  // deleted is kept for that (`PaymentDesk.forgetLink`), and one whose line is in no chat says so: nothing else offers it back.
  for (const p of payments) {
    if (!sentUntaken(p)) continue;
    const gone = chatGone?.(p.id) ? { chatGone: true as const } : {};
    if (p.target?.method === "fedimint" || p.federation) {
      if (paymentNetwork(p) === network) out.push({ type: "fedimint", kind: "sent", amount: p.amount, paymentId: p.id, ...gone });
      continue;
    }
    const mint = p.mint ?? (p.target?.method === "cashu" ? p.target.provider : undefined);
    if (mint && at.has(mint)) out.push({ type: "cashu", kind: "sent", amount: p.amount, paymentId: p.id, ...gone });
  }
  return out;
}

/**
 * What one Cashu mint still waits for: its invoices not paid yet, paid ones whose ecash is not claimed, and requests
 * of ours whose invoice is one of them. A request other mints or rails can still be paid through is not counted, nor
 * ecash sent from it (adding the mint again takes that back).
 */
export function mintAwaiting(mint: string, sources: Pick<AwaitingSources, "network" | "quotes" | "payments" | "now">): WalletAwaitingView[] {
  const key = (invoice: string) => invoice.trim().toLowerCase();
  const invoices = new Set(sources.quotes.filter((q) => q.mint === mint).map((q) => key(q.invoice)));
  const invoiceOf = new Map(sources.payments.map((p) => [p.id, p.invoice]));
  const ours = (a: WalletAwaitingView) => a.kind !== "request" || (!!a.paymentId && invoices.has(key(invoiceOf.get(a.paymentId) ?? "")));
  // No Lightning source is read: an invoice in no mint's journal is not this mint's.
  return walletAwaiting({ ...sources, mints: [mint], lightningOps: [], lightningSource: "none" }).filter((a) => a.type === "cashu" && a.kind !== "sent" && ours(a));
}
