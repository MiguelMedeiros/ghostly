import { useEffect, useRef, useState } from "react";
import { decodeBolt11, parseEngineError, parseLightningDestination } from "@ghostly/core";
import type { LightningAddressInfo, WalletPlatform } from "../../lib/platform";
import { CASHU_MINT_SOURCE, holdsLess, pendingPayEnd, spendable } from "../walletCardData";
import { useWalletPlatform } from "../../hooks/useServicesPlatform";
import { ConfirmRealMoney } from "../ConfirmRealMoney";
import { externalLinkProps } from "../../lib/externalLink";
import { useI18n } from "../../contexts/I18nContext";
import { fillNodes } from "../../lib/fillNodes";
import { formatAmount } from "../../lib/amount";
import { useComposition } from "../../hooks/useComposition";
import { satsIn } from "../NetworkTag";
import { useAmountText } from "../../hooks/useAmountText";
import { problemText, type Problem } from "../../lib/problemText";
import { Notice } from "../ui/Notice";
import { shownUrl } from "../../lib/parse/links";
import { FocusSafeButton } from "../ui/FocusSafeButton";
import { providerLabel } from "./providers/providerText";
import { SecretGuardDialog } from "../SecretGuardDialog";
import { findSecret, type SecretFinding } from "../../lib/parse/secrets";

interface Quote { quote: string; mint: string; amount: number; feeReserve: number; source?: string }
interface Invoice { invoice: string; note: string; successAction?: { tag: "message" | "url"; message?: string; description?: string; url?: string } }

/**
 * Paying a Lightning address or an LNURL, step by step: the domain that will learn of it, then what it
 * asks for and the amount, then the invoice it answered with (checked) as a normal review through the
 * Lightning source, then the payment. Used by the wallet's Send tab and by an address pasted in a chat.
 * `via: "cashu"`: the Cashu mints pay, whatever the Lightning source (the Cashu card).
 */
export function LightningAddressPay({ wallet, text, via, onDone, dense, initialAmount }: { wallet: WalletPlatform; text: string; via?: "cashu"; onDone?: () => void; dense?: boolean; initialAmount?: string }) {
  const { t } = useI18n();
  const [info, setInfo] = useState<LightningAddressInfo | null>(null);
  // `initialAmount`: chosen before, on Send from the Bitcoin total.
  const [amount, setAmount] = useState(initialAmount ?? "");
  const [comment, setComment] = useState("");
  /**
   * The comment reaches the address's owner with the invoice request, as a chat payment's memo reaches the contact: one
   * that looks like a seed or a private key is asked about first (`SecretGuardDialog`, as the memo and the CLI's
   * `pay --comment` are), and Send anyway asks for the invoice.
   */
  const [secret, setSecret] = useState<SecretFinding | null>(null);
  const composition = useComposition();
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [outcome, setOutcome] = useState<"paid" | "pending" | null>(null);
  /** What a payment left pending is followed by (`pendingPayEnd`): the mints' melt quote, or the paying card's invoice. */
  const [follow, setFollow] = useState<{ quote?: string; hash?: string; held?: boolean; ended?: { paid: boolean; fee: number } } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  /** Real money: Pay opens the second step, and only it pays. A wallet naming no network is Mainnet's. */
  const [confirming, setConfirming] = useState(false);
  /** The amount typed the person's way ("1.000" sats in Portuguese); `amount` is what it means, or "" while unclear. */
  const amountField = useAmountText(amount, setAmount, t.language ?? "en", 0, t);
  /** Max was pressed and the amount not typed over: it comes down by the fee, as all the card holds leaves none for it. */
  const maxed = useRef(false);
  const real = wallet.getState()?.mode !== "testnet";
  /** Test sats say so wherever an amount shows, as the Cashu panel does. */
  const unit = satsIn(t, real ? "mainnet" : "testnet");
  const ln = wallet.getState()?.lightning;
  // Drawn again with each wallet state, as the Cashu card is: a payment left pending ends here once its wallet says.
  useWalletPlatform();
  const setAside = wallet.getState()?.setAside;
  // Once it ended it stays so: its History row or journal entry may later leave the newest ones the view keeps.
  const ended = outcome === "pending" && follow ? follow.ended ?? pendingPayEnd(follow, wallet.getState()) : undefined;
  useEffect(() => {
    if (!follow || follow.ended) return;
    if (ended) setFollow({ ...follow, ended });
    else if (follow.quote && !follow.held && setAside) setFollow({ ...follow, held: true });
  }, [follow, ended, setAside]);
  const shown = ended ? (ended.paid ? "paid" : "failed") : outcome;
  const sourceName = (source?: string) => (via === "cashu" || !source || source === CASHU_MINT_SOURCE ? t("wallet.lightning.cashuMints") : source === ln?.providerId ? ln.alias ?? (ln.label ? providerLabel(t, ln.providerId, ln.label) : source) : source);

  const run = async (task: () => Promise<void>) => {
    setError(null); setBusy(true);
    try { await task(); } catch (e) { setError(problemText(e, t)); } finally { setBusy(false); }
  };
  // The button pressed stays focusable while it works (busy, not disabled): a disabled one drops the keys to the page,
  // and they stay there when the server or the wallet refuses. A press while busy does nothing.
  const working = busy ? { "aria-disabled": true, "aria-busy": true, "data-loading": true } as const : {};

  // A step that comes takes the place of the button that asked for it: its first line takes the keys, so they go on
  // from there (to the amount, to Pay, to Done). Not when they went somewhere else meanwhile, nor on the first step.
  // A pending payment's end is a step too: its line takes the place of the waiting one, and the keys with it.
  const step = shown ? `done:${shown}` : !info ? "resolve" : quote && invoice ? "review" : "amount";
  const stepLine = useRef<HTMLParagraphElement>(null);
  /** A payment left pending: its notice takes the keys in the step line's place. */
  const waitLine = useRef<HTMLDivElement>(null);
  const shownStep = useRef(step);
  /** A pending payment ended while the keys were elsewhere (on Done, say): its line is said by the status, not by focus. */
  const [sayEnd, setSayEnd] = useState(false);
  useEffect(() => {
    if (shownStep.current === step) return;
    const was = shownStep.current;
    shownStep.current = step;
    if (!document.activeElement || document.activeElement === document.body) (stepLine.current ?? waitLine.current)?.focus();
    else if (was === "done:pending") setSayEnd(true);
  }, [step]);
  const primary = `${dense ? "px-3 py-1.5 text-xs" : "px-4 py-2 min-h-10 text-sm"} touch:min-h-11 rounded-lg font-bold bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] text-on-accent hover:bg-accent-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed data-[loading]:opacity-80 data-[loading]:cursor-progress`;
  const quiet = `${dense ? "px-3 py-1.5 text-xs" : "px-4 py-2 min-h-10 text-sm"} touch:min-h-11 rounded-lg font-bold bg-black/20 hover:bg-black/30 transition-colors cursor-pointer disabled:opacity-40`;
  const field = `w-full min-w-0 bg-black/20 rounded-lg px-3 py-2 ${dense ? "text-xs" : "text-sm"} placeholder-current/50 focus:outline-none focus:ring-1 focus:ring-accent`;
  const muted = `${dense ? "text-[11px]" : "text-xs"} opacity-70 m-0`;

  if (shown) {
    // Left pending, it reads as waiting, never as paid (it may still come back), as an invoice's Pay does: paid by the
    // mints, it says the mint holds it and that the amount shows as set aside meanwhile. Followed, it says how it ended.
    const byMints = via === "cashu" || !quote?.source || quote.source === CASHU_MINT_SOURCE;
    const failedNext = !byMints || !ended ? undefined : ended.fee > 0
      ? t("wallet.cashu.payFailedFee", { amount: formatAmount(ended.fee, t.language), unit: satsIn(t, real ? "mainnet" : "testnet", ended.fee) })
      : t("wallet.cashu.payFailedBack");
    const paidLine = t("wallet.lightning.paidTo", { amount: quote ? formatAmount(quote.amount, t.language) : "", unit, to: text });
    return (
      <div className="space-y-1.5" data-testid="lnurl-done">
        {/* Mounted from the waiting line on, so its end is said once it comes even with the keys on Done. */}
        <p role="status" className="sr-only" data-testid="lnurl-said">{sayEnd ? shown === "paid" ? paidLine : [t("wallet.cashu.payFailed"), failedNext].filter(Boolean).join(" ") : ""}</p>
        {shown === "paid"
          ? <p ref={stepLine} tabIndex={-1} className={`${dense ? "text-xs" : "text-sm"} font-semibold text-accent m-0 focus:outline-none`} data-testid="lnurl-paid">{paidLine}</p>
          : <div key={shown} ref={waitLine} tabIndex={-1} className="focus:outline-none">
            {shown === "failed"
              ? <Notice tone="warning" testId="lnurl-failed" className={dense ? "text-xs" : "text-sm"} title={t("wallet.cashu.payFailed")} next={failedNext} />
              : <Notice tone="wait" testId="lnurl-pending" className={dense ? "text-xs" : "text-sm"} title={byMints ? t("wallet.cashu.pendingMint") : t("wallet.lightning.pending")} next={byMints ? t("wallet.cashu.pendingMintNext") : undefined} />}
          </div>}
        {/* What the service leaves for a paid invoice (its thanks, a receipt's link) waits for the payment to have gone. */}
        {shown === "paid" && invoice?.successAction?.tag === "message" && invoice.successAction.message && <p className={muted} data-testid="lnurl-success">{t("wallet.lightning.says", { domain: info?.domain ?? "", message: invoice.successAction.message })}</p>}
        {/* The service's link reads as the address it opens, as a chat's does, and its words cannot reorder it. */}
        {shown === "paid" && invoice?.successAction?.tag === "url" && invoice.successAction.url && <p className={muted}>{fillNodes(t("wallet.lightning.linkLine"), { what: invoice.successAction.description ? <bdi>{invoice.successAction.description}</bdi> : t("wallet.lightning.leftLink", { domain: info?.domain ?? "" }), link: <a className="underline" dir="ltr" {...externalLinkProps(invoice.successAction.url)}>{shownUrl(invoice.successAction.url)}</a> })}</p>}
        {onDone && <button type="button" className={quiet} onClick={onDone}>{t("wallet.lightning.done")}</button>}
      </div>
    );
  }

  if (!info) {
    return (
      <div className="space-y-2" data-testid="lnurl-resolve">
        <p ref={stepLine} tabIndex={-1} className={`${muted} focus:outline-none`}>{fillNodes(t("wallet.lightning.lookupAsks"), { domain: <b>{domainOf(text) ?? t("wallet.lightning.lnurlServer")}</b> })}</p>
        <button type="button" className={primary} {...working} data-testid="lnurl-lookup" onClick={() => { if (!busy) void run(async () => {
          const resolved = await wallet.resolveLightningAddress(text);
          setInfo(resolved);
          if (resolved.minSat === resolved.maxSat) setAmount(String(resolved.minSat));
        }); }}>{busy ? t("wallet.lightning.lookingUp") : t("wallet.lightning.lookUp")}</button>
        {error && <Notice problem={error} testId="lnurl-error" className={`${dense ? "text-[11px]" : "text-xs"} m-0`} />}
      </div>
    );
  }

  if (quote && invoice) {
    // More than the paying card holds is never approved: the node or the mint would only refuse it afterwards.
    const over = holdsLess(via === "cashu" ? "cashu" : "lightning", wallet.getState(), quote.amount);
    const pay = (confirmedReal: boolean) => { if (!busy) void run(async () => {
      const paid = await wallet.payQuote(quote.quote, quote.mint, invoice.note, confirmedReal);
      // The mints' melt quote (the Cashu card) or the invoice in the paying Lightning card's journal, as the Cashu card's Send.
      if (!paid) setFollow(via === "cashu" ? { quote: quote.quote } : { hash: decodeBolt11(invoice.invoice)?.paymentHash });
      setOutcome(paid ? "paid" : "pending");
    }); };
    return (
      <div className="space-y-2" data-testid="lnurl-review">
        <p ref={stepLine} tabIndex={-1} className={`${dense ? "text-xs" : "text-sm"} m-0 focus:outline-none`}>{fillNodes(t("wallet.lightning.payTo", { to: info.text }), {
          amount: <b>{t("wallet.cards.amount", { amount: formatAmount(quote.amount, t.language), unit })}</b>,
          fees: <span className="opacity-70"> {t("wallet.lightning.feesThrough", { fee: formatAmount(quote.feeReserve, t.language), source: sourceName(quote.source) })}</span>,
        })}</p>
        {/* The server's own words, in any script: laid out by their own direction. */}
        {info.description && <p className={muted} dir="auto">{info.description}</p>}
        {over !== undefined && <p className={`${dense ? "text-[11px]" : "text-xs"} text-danger-ink m-0`} data-testid="lnurl-over">{t("payments.composer.tooMuch", { amount: formatAmount(over, t.language), unit })}</p>}
        {confirming && over === undefined ? <ConfirmRealMoney what={t("wallet.lightning.confirmWhat", { amount: formatAmount(quote.amount, t.language), unit, fee: formatAmount(quote.feeReserve, t.language), feeUnit: satsIn(t, real ? "mainnet" : "testnet", quote.feeReserve) })} busy={busy} onSend={() => pay(true)} onBack={() => setConfirming(false)} /> : (
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primary} disabled={over !== undefined} {...working} data-testid="lnurl-pay" onClick={() => real ? setConfirming(true) : pay(false)}>{busy ? t("wallet.lightning.paying") : t("wallet.lightning.pay")}</button>
            <FocusSafeButton type="button" className={quiet} disabled={busy} onClick={() => { setError(null); setQuote(null); setInvoice(null); }}>{t("common.cancel")}</FocusSafeButton>
          </div>
        )}
        {error && <Notice problem={error} testId="lnurl-error" className={`${dense ? "text-[11px]" : "text-xs"} m-0`} />}
      </div>
    );
  }

  const fixed = info.minSat === info.maxSat;
  // What the paying card holds, and the most of it this address takes (Max): asking for its invoice takes the fee off.
  const state = wallet.getState();
  const holds = state ? spendable(via === "cashu" ? "cashu" : "lightning", state) : undefined;
  const max = holds === undefined ? undefined : Math.min(holds, info.maxSat);
  // Not a <form>: this panel lives inside the wallet's Send form, and a form in a form submits the page.
  const getInvoice = () => {
    if (busy || !Number(amount)) return;
    const found = comment.trim() ? findSecret(comment) : null;
    if (found) setSecret(found); else askInvoice();
  };
  const askInvoice = () => { if (!busy && Number(amount)) void run(async () => {
    // The fee is known only from a quote of an invoice, so a Max asks again for what it leaves: twice at most, as a fee
    // may grow a little with another invoice. What is left below the address's least is the refusal, or the review's say.
    let sats = Number(amount);
    for (let again = maxed.current ? 2 : 0; ; again--) {
      let room: number;
      try {
        const got = await wallet.lightningAddressInvoice(info.id, sats, comment || undefined);
        const quoted = await wallet.quoteInvoice(got.invoice, via);
        if (quoted.amount !== sats) throw new Error(t("wallet.lightning.mismatch"));
        room = maxed.current && holds !== undefined && sats + quoted.feeReserve > holds ? holds - quoted.feeReserve : sats;
        if (room === sats || !again || room < info.minSat) { setAmount(String(sats)); setInvoice(got); setQuote(quoted); return; }
      } catch (cause) {
        const refusal = parseEngineError(cause instanceof Error ? cause.message : String(cause));
        room = refusal?.code === "notEnoughForFee" ? Number(refusal.values.amount) : 0;
        if (!maxed.current || !again || room < info.minSat || room >= sats) throw cause;
      }
      sats = room;
    }
  }); };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === "Enter" && !composition.composing(e)) { e.preventDefault(); e.stopPropagation(); getInvoice(); } };
  return (
    <div className="space-y-2" data-testid="lnurl-amount-form">
      <p ref={stepLine} tabIndex={-1} className={`${dense ? "text-xs" : "text-sm"} m-0 focus:outline-none`}><b>{info.text}</b>{info.description && <> · <bdi>{info.description}</bdi></>}</p>
      <p className={muted} data-testid="lnurl-domain">{t("wallet.lightning.domainLine", {
        answered: info.callbackDomain !== info.domain ? t("wallet.lightning.answeredVia", { domain: info.domain, callback: info.callbackDomain }) : t("wallet.lightning.answeredBy", { domain: info.domain }),
        limits: fixed ? t("wallet.lightning.asksExactly", { amount: formatAmount(info.minSat, t.language), unit }) : t("wallet.lightning.takesRange", { min: formatAmount(info.minSat, t.language), max: formatAmount(info.maxSat, t.language), unit }),
      })}</p>
      <label className="flex items-baseline gap-2 bg-black/20 rounded-lg px-3 py-2 focus-within:ring-1 focus-within:ring-accent">
        <input data-testid="lnurl-amount" inputMode="numeric" placeholder="0" aria-label={t("wallet.ui.amountIn", { unit })} autoFocus={!fixed} disabled={fixed}
          className={`min-w-0 flex-1 bg-transparent border-none outline-none ${dense ? "text-lg" : "text-2xl"} font-semibold tabular-nums`}
          aria-invalid={amountField.hint ? true : undefined} value={fixed ? amount : amountField.text} onChange={(e) => { maxed.current = false; amountField.change(e.target.value); }} onKeyDown={onEnter} />
        <span className="text-xs opacity-70 shrink-0">{unit}</span>
      </label>
      {amountField.hint && <p role="alert" className="text-xs m-0 text-danger-ink" data-testid="amount-unclear">{amountField.hint}</p>}
      {/* The line's dim is its text's only: Max keeps full-strength ink and the panel's phone-sized target. */}
      {holds !== undefined && <p className={`${dense ? "text-[11px]" : "text-xs"} m-0 flex flex-wrap items-center gap-2`} data-testid="lnurl-balance">
        <span className="opacity-70">{t("wallet.send.balance", { amount: formatAmount(holds, t.language), unit })}</span>
        {!fixed && max !== undefined && max >= info.minSat && <FocusSafeButton type="button" className="min-h-6 touch:min-h-11 rounded-md px-2.5 py-1 font-bold bg-black/20 hover:bg-black/30 cursor-pointer disabled:opacity-40" disabled={busy} data-testid="lnurl-max" onClick={() => { maxed.current = true; setAmount(String(max)); }}>{t("wallet.send.max")}</FocusSafeButton>}
      </p>}
      {info.commentAllowed > 0 && <input data-testid="lnurl-comment" className={field} placeholder={t("wallet.lightning.commentFor", { to: info.text })} maxLength={info.commentAllowed} value={comment} onChange={(e) => setComment(e.target.value)} {...composition.inputProps} onKeyDown={onEnter} />}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primary} disabled={!Number(amount)} {...working} data-testid="lnurl-invoice" onClick={getInvoice}>{busy ? t("wallet.lightning.askingInvoice") : t("wallet.lightning.getInvoice")}</button>
        <FocusSafeButton type="button" className={quiet} disabled={busy} onClick={() => { setError(null); setInfo(null); setAmount(""); setComment(""); }}>{t("common.back")}</FocusSafeButton>
      </div>
      {error && <Notice problem={error} testId="lnurl-error" className={`${dense ? "text-[11px]" : "text-xs"} m-0`} />}
      {secret && <SecretGuardDialog finding={secret} recipient={info.text} onCancel={() => setSecret(null)} onConfirm={() => { setSecret(null); askInvoice(); }} />}
    </div>
  );
}

/** The host that will be asked, read as the lookup reads it: an address's domain, or an LNURL's host, bech32 or plain (null: not readable). */
function domainOf(text: string): string | null {
  try { return parseLightningDestination(text)?.domain ?? null; } catch { return null; }
}
