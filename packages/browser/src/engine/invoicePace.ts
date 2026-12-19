import { decodeBolt11 } from "@ghostly/core";

/**
 * How often an open invoice of ours is asked about, at its Cashu mint or at a Lightning card's source (agents#2447).
 * Someone pays an invoice soon after it is shown, or not at all: it is asked about every few seconds at first, then
 * less and less. Asked every 4 s for the hour a mint or a node keeps it open, an invoice nobody paid cost about 900
 * requests (on NWC each one signed, encrypted and carried by the wallet's relay); on this pace it costs about 100.
 *
 * Whoever knows a payment may have happened asks at once, whatever the pace: a payer's "I paid" (`vouch`), the
 * request's check, a wallet about to be removed. The screen showing an invoice keeps it `watched`, at the fast pace.
 */
export const INVOICE_PACE = {
  /** While the invoice is new, or watched: a payment shows within seconds. */
  fastMs: 4_000,
  fastForMs: 2 * 60_000,
  /** Then, until it is this old. */
  midMs: 15_000,
  midForMs: 5 * 60_000,
  /** From then on, until it expires. */
  slowMs: 60_000,
  /** How long one word from the screen keeps an invoice watched: the screen says it again while it shows it. */
  watchMs: 90_000,
  /** A quote or an invoice goes only this long after its expiry, once its mint or source says it is unpaid. */
  expiryGraceMs: 60_000,
  /**
   * A mint or a Lightning card's source that does not answer about an invoice, or answers with an error, is asked again
   * after this, then twice as late each time up to `missedCapMs` (`AskBackoff`): the pace above never looked at whether
   * it answered, and a dead mint or node was asked every minute (every 4 s about a paid invoice) for good.
   */
  missedMs: 30_000,
  missedCapMs: 30 * 60_000,
  /** Due this close to now counts as due: a timer may fire a moment before the clock reads its time. */
  dueSlackMs: 250,
} as const;

/**
 * How long an invoice of ours can be paid from when it was made here (`createdAt`, this device's clock): its expiry
 * (`expiresAt`, the mint's or the node's clock) less the invoice's own timestamp, or its own expiry when longer. Read
 * against this device's clock, the expiry alone dropped a quote still payable when the device ran ahead of the mint by
 * more than what was left of its life, and the payment made to it stayed at the mint. Null: it does not expire.
 */
export function invoiceLifetime(invoice: string, expiresAt: number | null, createdAt: number): number | null {
  const decoded = decodeBolt11(invoice);
  if (!decoded) return expiresAt === null ? null : expiresAt - createdAt;
  const own = (decoded.expiresAt - decoded.createdAt) * 1000;
  return expiresAt === null ? own : Math.max(own, expiresAt - decoded.createdAt * 1000);
}

export interface PacedInvoice {
  createdAt: number;
  /** Null: an invoice that does not expire. */
  expiresAt: number | null;
  /** Until when the screen shows it (`watch`). */
  watchedUntil?: number;
  /**
   * The chat request it is the invoice of was closed (withdrawn, closed, or paid some other way): nobody is meant to
   * pay it any more. It is asked about once more after it expired, so money that came all the same is claimed, and
   * the quote goes.
   */
  closed?: boolean;
  /** The money is there and only its claim is left (a paid quote not minted yet): asked at the fast pace. */
  paid?: boolean;
}

/**
 * When the invoice is next asked about. `asked`: when it was last, in this run; never, it is due now. A last ask after
 * `now` is a device clock set back (NTP, a manual change): it is due now, not held for the whole step. Nor does the step
 * keep the fast pace: a watch further off than one `watchMs` was said on the old clock (the screen says it again while
 * it shows the invoice), and an invoice made after `now` is not new, whatever its real age.
 */
export function nextInvoiceAsk(invoice: PacedInvoice, asked: number | undefined, now: number): number {
  const { fastMs, fastForMs, midMs, midForMs, slowMs, watchMs, expiryGraceMs } = INVOICE_PACE;
  if (asked !== undefined && asked > now) asked = undefined;
  const watchedUntil = invoice.watchedUntil ?? 0;
  const fast = invoice.paid || (watchedUntil > now && watchedUntil - now <= watchMs);
  if (invoice.closed && !fast) {
    if (invoice.expiresAt !== null) return Math.max(asked === undefined ? now : asked + slowMs, invoice.expiresAt + expiryGraceMs + 1);
    return asked === undefined ? now : asked + slowMs;
  }
  if (asked === undefined) return now;
  const age = invoice.createdAt > now ? midForMs : now - invoice.createdAt;
  return asked + (fast || age < fastForMs ? fastMs : age < midForMs ? midMs : slowMs);
}
