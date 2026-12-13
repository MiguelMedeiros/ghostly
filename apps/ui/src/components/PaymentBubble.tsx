import { decodeBolt11, MESSAGE_CLOCK_SKEW_MS, parsePaymentAmount, paymentUri, walletNetworkOf } from "@ghostly/core";
import { PayExternally } from "./PayExternally";
import type { PaymentReview as Review } from "@ghostly/core";
import { PaymentReview } from "./PaymentReview";
import { useEffect, useRef, useState } from "react";
import { useCountUp } from "../hooks/useCountUp";
import { usePlatformValue, useWalletPlatform } from "../hooks/useServicesPlatform";
import { servicesPlatform } from "../lib/platform";
import { mintNetwork } from "@ghostly/browser/shared/mints";
import { ONCHAIN_FEE_CAP, holdsLess } from "./walletCardData";
import { LightningPayWith, lightningPayer as payerOf } from "./LightningPayWith";
import { Select } from "./ui/Select";
import { NetworkTag, satsIn } from "./NetworkTag";
import { useI18n } from "../contexts/I18nContext";
import { ConfirmRealMoney } from "./ConfirmRealMoney";
import { paymentNetwork, paymentStateLine, paymentTitle, railLine, storedPaymentLine } from "./paymentWords";
import { formatAmount, formatTokenAmount } from "../lib/amount";
import { useAmountText } from "../hooks/useAmountText";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { focusLost, working } from "../lib/focus";
import { useFocusKept } from "../hooks/useFocusKept";
import { revealInChat } from "../hooks/useChatScroll";
import { FocusSafeButton } from "./ui/FocusSafeButton";
import { providerLabel } from "./wallet/providers/providerText";

/** A mint as a person knows it: its own name, else its host (the full URL says nothing more to them). */
const mintLabel = (m: { url: string; name: string }) => {
  if (m.name && m.name !== m.url) return m.name;
  try { return new URL(m.url).host; } catch { return m.url; }
};

/** The bubble's fee limit, typed the person's way: `value` is what it means ("0.001", or "" while unclear). */
function FeeCapInput({ label, value, onChange, decimals }: { label: string; value: string; onChange: (value: string) => void; decimals: number }) {
  const { t } = useI18n();
  const field = useAmountText(value, onChange, t.language ?? "en", decimals, t);
  return <>
    <input aria-label={label} aria-invalid={field.hint ? true : undefined} className="block w-20 bg-input-bg rounded p-1 max-md:min-h-11" inputMode={decimals ? "decimal" : "numeric"} value={field.text} onChange={(e) => field.change(e.target.value)} />
    {field.hint && <span role="alert" className="block text-danger-ink" data-testid="amount-unclear">{field.hint}</span>}
  </>;
}

/** A payment or a payment request in the chat. The amounts are live: they follow what the wallet knows. */
export function PaymentBubble({ paymentId, peerPubKey, fallbackText, mine = false, contact, arrivedAt }: { paymentId: string; peerPubKey: string; fallbackText: string; mine?: boolean; contact?: string; arrivedAt?: number }) {
  const { t } = useI18n();
  // Drawn again when the wallets, this payment or the chat's ways of paying change, not on every engine state.
  const wallet = useWalletPlatform();
  const payment = usePlatformValue(() => wallet?.getPayment(paymentId) ?? null);
  /** Its way of paying is off in this chat: the request stays readable, but nothing here can pay it. */
  const allowed = usePlatformValue(() => servicesPlatform?.getPeer(peerPubKey)?.paymentMethods);
  const paymentsOff = !!allowed && !!payment && (payment.target ? !(allowed as Partial<Record<string, boolean>>)[payment.target.method] : !(allowed.cashu || allowed.lightning));
  const [review,setReview] = useState<Review|null>(null);
  /** The unfinished payment of this request that was put away with Close: shown again only once it moves on. */
  const [putAway,setPutAway] = useState<string|null>(null);
  /** A Lightning payment of the request's invoice, reviewed here before the Lightning source is asked to pay. */
  const [lnReview,setLnReview] = useState<{ fee: number; source: string } | null>(null);
  /** Real money over Lightning: Approve opens the second step, and only it pays. */
  const [lnConfirming,setLnConfirming] = useState(false);
  /** The Lightning card that pays, when the network has several (the first eligible one until another is picked). */
  const lnCard = useState("");
  const [mint,setMint] = useState("");
  const [feeCap,setFeeCap] = useState<string|null>(null);
  /** What is under way: the button that started it is busy (it keeps the keys), the others wait, disabled. */
  const [running, setRunning] = useState<"review" | "lightning" | "reclaim" | null>(null);
  const busy = running !== null;
  const [error, setError] = useState<Problem | null>(null);
  const [external, setExternal] = useState(false);
  // The Lightning review takes Review payment's place (disabled while it is open), and its first line takes the keys;
  // Cancel gives them back to Review payment. Not when they went somewhere else meanwhile.
  const lnLine = useRef<HTMLParagraphElement>(null), reviewButton = useRef<HTMLButtonElement>(null);
  const lnOpen = !!lnReview, shownLn = useRef(lnOpen);
  useEffect(() => {
    if (shownLn.current === lnOpen) return;
    shownLn.current = lnOpen;
    if (focusLost()) (lnOpen ? lnLine.current : reviewButton.current)?.focus({ preventScroll: true });
  }, [lnOpen]);
  // Its review's Close and Take it back go with the bubble's own renders, which its message's row does not see: the keys
  // go back to Review payment when it is there to press again, else to the bubble.
  const rootRef = useRef<HTMLDivElement>(null);
  useFocusKept(rootRef, () => (reviewButton.current?.disabled ? null : reviewButton.current));
  // The review Review payment asked for comes in above that button: shown from its top, where its title takes the keys.
  // A chat at its bottom would keep the bubble's end in view and push it up, out of sight.
  useEffect(() => { if (review) revealInChat(rootRef.current?.querySelector<HTMLElement>("[data-testid=payment-review]")); }, [review]);

  // Feedback for what happens while you watch: a payment landing, a request coming in, a confirmation.
  const state = payment?.state;
  const incomingMoney = payment ? (payment.kind === "payment" ? payment.direction === "in" : payment.direction === "out") : false;
  // Just arrived: its message's row was placed on this device a moment ago. A contact's payment is dated by its clock,
  // which runs ahead or behind; the row's place is this device's own time (as the bubble's slide-in reads it).
  // The skew bound guards only the `createdAt` fallback (no row time given): a row's place is never minutes ahead.
  const [fresh] = useState(() => payment !== null && Date.now() - (arrivedAt ?? payment.createdAt) < 8000 && (arrivedAt ?? payment.createdAt) - Date.now() < MESSAGE_CLOCK_SKEW_MS);
  const [celebrate, setCelebrate] = useState(false);
  const previous = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!payment || !state) return;
    const first = previous.current === undefined;
    const settledNow = state === "settled" && (first ? fresh : previous.current === "pending");
    if (settledNow) {
      setCelebrate(incomingMoney);
    }
    previous.current = state;
    // `payment` only matters through the fields above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  const amountShown = useCountUp(celebrate ? (payment?.amount ?? 0) : 0, 650);

  // An open request is payable only until its target's deadline, or its invoice's: the bubble is drawn again then.
  const deadline = payment?.kind === "request" && (payment.state === "pending" || payment.state === "failed") && !payment.closed && !payment.lightningPending
    ? payment.target ? payment.target.expiresAt : payment.invoice ? (decodeBolt11(payment.invoice)?.expiresAt ?? NaN) * 1000 : NaN
    : NaN;
  const [now, setNow] = useState(() => Date.now());
  // One of ours the contact paid: their payment of it can still be on its way after the deadline (an on-chain one
  // waits for a confirmation, and settles the request even then). Looked for only once the deadline passed: it goes
  // through every payment, on each change of the engine's state.
  const paidOnItsWay = usePlatformValue(() => deadline <= now && payment?.direction === "out" && !!wallet?.paymentOnItsWay(payment.id));
  useEffect(() => {
    if (!(deadline > now)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(deadline - now + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [deadline, now]);

  // The message's own line, said in the app's language, until the wallet is there (or once its record is gone).
  if (!wallet || !payment) return <span className="chat-text-message">{storedPaymentLine(t, fallbackText, mine)}</span>;

  const run = async (task: () => Promise<void>, key: NonNullable<typeof running>) => {
    if (busy) return;
    setError(null);
    setRunning(key);
    try {
      await task();
    } catch (e) {
      setError(problemText(e, t, "generic", network));
    } finally {
      setRunning(null);
    }
  };

  // A payment of this request not finished is shown again after the chat was left and opened again (or the app
  // restarted): one approved, with its state and Check (its outcome unknown, or on its way), and one reviewed but not
  // approved yet, with Approve and Cancel. The engine refuses a second review of the request while either is open.
  // A review not approved yet only while the request can still be paid: one paid some other way (or closed) meanwhile
  // has nothing left to approve, and the engine cancels that review (dropStaleReviews). One approved stays, with Check.
  const payable = (payment.state === "pending" || payment.state === "failed") && !payment.closed;
  const intents = wallet.getState()?.intents;
  const unfinished = payment.kind === "request" && payment.direction === "in"
    ? intents?.find((r) => r.requestId === payment.id && r.linkId === payment.linkId && ((r.state === "pending" && payable) || r.state === "submitted" || r.state === "unknown"))
    : undefined;
  const ownReview = review && (payable || (intents?.find((i) => i.id === review.id) ?? review).state !== "pending") ? review : null;
  const shownReview = ownReview ?? (unfinished && `${unfinished.id}:${unfinished.state}` !== putAway ? unfinished : null);
  const tokenPayment=payment.target?.method==='usdt';
  const outgoing = payment.direction === "out";
  const isRequest = payment.kind === "request";
  const title = paymentTitle(t, payment);
  // Test sats are worth nothing, and the bubble says so (paymentIsTest).
  const fedimint = payment.federation ?? payment.federations?.[0];
  const network = paymentNetwork(payment, wallet.getState());
  const sats = satsIn(t, network);
  /** The wallets of the payment's own network: only they pay it, quote its invoice or show its mints. */
  const onNet = wallet.forNetwork(network);
  const lightningPayer = payerOf(onNet, payment.amount, lnCard);
  const payer = lightningPayer.payer ?? onNet, payerCard = lightningPayer.card;
  // A request for money of a network this profile has no wallet on: said in words, and nothing here can pay it.
  const known = wallet.getState()?.wallets;
  const noWallet = isRequest && !outgoing && !!known && !known.some((w) => w.network === network);
  const sharedMints=(onNet.getState()?.mints??[]).filter(m=>payment.mints?.includes(m.url));
  const selectedMint=sharedMints.find(m=>m.url===mint)?.url ?? sharedMints[0]?.url;
  // Its invoice, through the Lightning source, when ecash cannot pay it here: no shared mint, or Cashu off.
  const viaLightning = !payment.target && !!payment.invoice && allowed?.lightning !== false && (!sharedMints.length || allowed?.cashu === false);
  // Lightning's default ceiling is the one the engine pays requests under.
  const feeInput=feeCap??(tokenPayment?'0.001':payment.target?.method==='bitcoin'?String(ONCHAIN_FEE_CAP):viaLightning?String(Math.max(10,Math.ceil(payment.amount*0.03))):'10');
  // What the paying card holds, when it says (read live: it can change while the review is open). More than that is never
  // approved: the node would only refuse it afterwards. A card that does not say is left to its node, as before.
  // Nobody can pay it any more: its target lapsed, or its invoice did and no ecash pays it instead (on the payer's side a
  // mint it shares and may use here, on the requester's any mint or federation it named). Not while a payment of it is
  // on its way: that one may still have gone through.
  const expired = deadline <= now && !(unfinished && unfinished.state !== "pending") && !paidOnItsWay
    && (!!payment.target || (outgoing ? !payment.mints?.length && !payment.federations?.length : !sharedMints.length || allowed?.cashu === false));
  const lnHolds = viaLightning ?holdsLess("lightning", payer.getState(), payment.amount) : undefined;
  const lnOver = lnHolds !== undefined;
  const payLightning = (confirmedReal: boolean) => run(async () => {
    await payer.payRequest(peerPubKey, payment.id, { via: "lightning", maxFee: Number(feeInput), ...(confirmedReal ? { confirmedReal } : {}) });
    setLnReview(null); setLnConfirming(false);
  }, "lightning");
  /** What another wallet can pay: the request's invoice, or the address it carries. Ecash-only requests have nothing to show. */
  const externalUri = (() => {
    // Only an invoice for exactly what the bubble shows (and, beside an address, of the address's network), like the
    // text cards: one stored before the engine checked it is not handed to another wallet, nor one that expired.
    const decoded = payment.invoice ? decodeBolt11(payment.invoice) : null;
    const invoice = decoded && decoded.amountSat === payment.amount && decoded.expiresAt * 1000 > now && (payment.target?.method !== "bitcoin" || (decoded.network === "bitcoin") === (walletNetworkOf(payment.target.network) === "mainnet")) ? payment.invoice : undefined;
    try {
      if (payment.target?.method === "bitcoin") return { uri: paymentUri({ kind: "bitcoin", address: payment.target.address, amountSat: payment.amount, lightning: invoice }), value: payment.target.address };
      if (payment.target?.method === "arkade" || payment.target?.method === "bark") return { uri: paymentUri({ kind: "ark", address: payment.target.address, amountSat: payment.amount }), value: payment.target.address };
      // A Spark invoice has no URI scheme wallets agree on: the invoice itself is what another Spark wallet pastes.
      if (payment.target?.method === "spark") return { uri: payment.target.address, value: payment.target.address };
      if ((!payment.target || payment.target.method === "fedimint") && invoice) return { uri: paymentUri({ kind: "lightning", invoice }), value: invoice };
    } catch { /* not something another wallet can open */ }
    return null;
  })();
  // A thumb's height on a phone, as the app's other buttons there.
  const button =
    "px-3 py-1.5 max-md:min-h-11 bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] text-on-accent rounded-lg text-xs font-bold hover:bg-accent-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed data-[loading]:opacity-80 data-[loading]:cursor-progress";
  const quiet = "px-3 py-1.5 max-md:min-h-11 bg-black/20 hover:bg-black/30 rounded-lg text-xs font-bold transition-colors cursor-pointer data-[loading]:opacity-80 data-[loading]:cursor-progress";

  return (
    <div
      ref={rootRef}
      className={`min-w-[210px] max-md:min-w-[min(210px,68vw)] max-w-[min(300px,72vw)] px-1 py-0.5 rounded-md ${celebrate ? "animate-sats-shine" : ""} ${
        fresh && isRequest && !outgoing && payment.state === "pending" ? "animate-nudge" : ""
      }`}
      data-testid="payment-bubble"
      data-state={payment.state}
      data-closed={payment.closed ? "" : undefined}
      data-expired={expired ? "" : undefined}
    >
      <p className="chat-text-pay-label uppercase tracking-wider text-text-primary/65 m-0 flex items-center gap-2">{title}<NetworkTag network={network} testId="payment-network" /></p>
      <p className="m-0 leading-tight">
        <span className="text-[22px] font-semibold">

          {tokenPayment?formatTokenAmount(payment.amount,payment.target?.decimals,t.language):formatAmount(celebrate ? amountShown : payment.amount, t.language)}
        </span>
        {" "}<span className="text-xs ms-1 text-text-primary/75">{tokenPayment?payment.target?.asset:satsIn(t, network, payment.amount)}</span>
      </p>
      {payment.target && <p className="chat-text-card-line text-text-primary/65" data-testid="payment-rail">{railLine(t, payment.target.method, payment.target.network)}</p>}
      {!payment.target && fedimint && <p className="chat-text-card-line text-text-primary/65" data-testid="payment-fedimint">{isRequest && !outgoing && payment.state === "pending" ? t("payments.bubble.fedimintNoFederation") : "Fedimint"}</p>}
      {shownReview && <PaymentReview key={shownReview.id} review={shownReview} wallet={wallet} to={shownReview.method === "cashu" ? contact || t("payments.composer.yourContact") : undefined} onClose={()=>{ setReview(null); if (!review && unfinished) setPutAway(`${unfinished.id}:${unfinished.state}`); }}/>}
      {payment.memo && <p className="chat-text-pay-memo m-0 mt-0.5 wrap-break-word">{payment.memo}</p>}
      <p
        className={`chat-text-pay-label m-0 mt-1 ${payment.state === "failed" ? "text-danger-ink" : payment.state === "settled" ? "text-accent-hover" : "text-text-primary/65"}`}
        data-testid="payment-state"
      >
        {/* Not live: a change of it is said once by the chat's announcer (MessageAnnouncer), not by each bubble. */}
        {paymentStateLine(t, payment, expired, network)}
      </p>

      {/* An expired request offers nothing to pay it with, not even its dead invoice to another wallet. */}
      {isRequest && !outgoing && !payment.closed && !expired && paymentsOff && (payment.state === "pending" || payment.state === "failed") && (
        <p className="chat-text-card-line text-text-primary/65 mt-2" data-testid="payment-off">{t("payments.bubble.off")}</p>
      )}
      {isRequest && !outgoing && !payment.closed && !expired && !paymentsOff && noWallet && (payment.state === "pending" || payment.state === "failed") && (
        <p className="chat-text-card-line text-text-primary/65 mt-2" data-testid="payment-network-missing">{t(`payments.bubble.noWallet.${network}`)}<span className="block">{t(`payments.bubble.noWallet.${network}Next`)}</span></p>
      )}
      {isRequest && !outgoing && !payment.closed && !expired && !paymentsOff && (payment.state === "pending" || payment.state === "failed") && !payment.lightningPending && (
        <div className="flex flex-col gap-2 mt-2">
          {/* Paying from here needs a wallet of the request's network; another wallet can still be pointed at it. */}
          {!noWallet && <>
          {!payment.target && !viaLightning && <label className="block space-y-1 text-xs">{t("payments.bubble.cashuMint")}<Select size="sm" aria-label={t("payments.bubble.cashuMint")} value={selectedMint ?? ""} onChange={setMint} disabled={!sharedMints.length} placeholder={t("payments.bubble.noSharedMint")} options={sharedMints.map(m => ({ value: m.url, label: mintLabel(m), description: t("payments.bubble.balance", { amount: formatAmount(m.balance, t.language), unit: sats }) }))} /></label>}
          {viaLightning && <LightningPayWith payer={lightningPayer} unit={sats} disabled={busy || !!lnReview} testId="payment-lightning-card" />}
          <label className="text-xs">{tokenPayment?t("payments.bubble.maxGas"):t("payments.bubble.maxFee",{unit:sats})}<FeeCapInput label={tokenPayment?t("payments.bubble.maxGas"):t("payments.bubble.maxFee",{unit:sats})} value={feeInput} onChange={setFeeCap} decimals={tokenPayment?18:0}/></label>
          {lnReview && (
            <div data-testid="payment-review" className="rounded-lg bg-black/20 p-2 space-y-1 text-xs">
              <p ref={lnLine} tabIndex={-1} className="m-0 flex items-center gap-2 focus:outline-none" data-testid="payment-lightning-line">{t("payments.bubble.payOverLightning", { amount: formatAmount(payment.amount, t.language), unit: sats })}<NetworkTag network={network} testId="payment-lightning-network" /></p>
              <p className="m-0 text-text-primary/75">{t("payments.bubble.through", { source: lnReview.source, fee: formatAmount(lnReview.fee, t.language), unit: sats })}</p>
              {lnOver && <p className="m-0 text-danger-ink" data-testid="payment-lightning-over">{t("payments.composer.tooMuch", { amount: formatAmount(lnHolds!, t.language), unit: sats })}</p>}
              {lnConfirming && !lnOver ? <ConfirmRealMoney what={t("payments.bubble.amountSats", { amount: formatAmount(payment.amount, t.language) })} busy={busy} onSend={() => payLightning(true)} onBack={() => setLnConfirming(false)} /> : (
                <div className="flex gap-2">
                  <button className={button} data-testid="payment-lightning-approve" disabled={lnOver} {...working(running === "lightning")} onClick={() => { if (busy) return; if (network === "mainnet") setLnConfirming(true); else void payLightning(false); }}>{t("payments.bubble.approve")}</button>
                  <FocusSafeButton className={quiet} disabled={busy} onClick={() => setLnReview(null)}>{t("common.cancel")}</FocusSafeButton>
                </div>
              )}
            </div>
          )}
          <FocusSafeButton ref={reviewButton} data-testid="payment-pay" className={button} {...working(running === "review")} disabled={(busy && running !== "review") || !feeInput || (!payment.target && !viaLightning && !selectedMint) || !!review || !!unfinished || !!lnReview} onClick={() => run(async () => {
            if (viaLightning) {
              // What the Lightning source would spend, shown before anything is asked of it.
              const quote = await payer.quoteInvoice(payment.invoice!);
              if (quote.amount !== payment.amount) throw new Error(t("payments.bubble.error.amountMismatch"));
              if (quote.feeReserve > Number(feeInput)) throw new Error(t("payments.bubble.error.feeAbove", { fee: formatAmount(quote.feeReserve, t.language), unit: sats }));
              const ln = payer.getState()?.lightning;
              setLnReview({ fee: quote.feeReserve, source: quote.source && quote.source === ln?.providerId ? (payerCard && ln.name) || ln.alias || (ln.label && providerLabel(t, ln.providerId, ln.label)) || quote.source : quote.source ?? t("payments.bubble.cashuMints") });
              return;
            }
            const target=payment.target ?? {method:"cashu" as const,network:mintNetwork(selectedMint!) === "testnet" ? "cashu-test" as const : "bitcoin" as const,provider:selectedMint!,asset:"BTC" as const,unit:"sat" as const,address:payment.id,expiresAt:Date.now()+15*60*1000};
            setReview(await onNet.preparePayment({target,amount:payment.amount,feeCap:tokenPayment?parsePaymentAmount(feeInput,18):Number(feeInput),payee:peerPubKey,linkId:payment.linkId,requestId:payment.id}));
          }, "review")}>
            {running === "review" ? t("payments.bubble.preparing") : t("payments.bubble.review")}
          </FocusSafeButton>
          </>}
          {externalUri && (
            <button className={quiet} data-testid="payment-external" aria-expanded={external} title={t("payments.bubble.externalTitle")} onClick={() => setExternal((open) => !open)}>
              {external ? t("payments.bubble.hide") : t("payments.bubble.payElsewhere")}
            </button>
          )}
          {external && externalUri && (
            <PayExternally uri={externalUri.uri} value={externalUri.value} testId="payment-external" size={128}
              note={t(payment.target?.method === "bitcoin" ? "payments.bubble.externalNote.bitcoin" : payment.target && payment.target.method !== "fedimint" ? "payments.bubble.externalNote.ark" : "payments.bubble.externalNote.lightning")}
              onPaid={() => wallet.checkPayment(peerPubKey, payment.id)} />
          )}
        </div>
      )}
      {/* Ecash nobody picked up is still ours, whether it went out through a review or not. */}
      {(!payment.target || payment.target.method === "cashu" || payment.target.method === "fedimint") && !isRequest && outgoing && (payment.state === "pending" || payment.state === "failed") && (
        <button className={`${quiet} mt-2`} {...working(running === "reclaim")} onClick={() => run(() => wallet.reclaim(payment.id), "reclaim")} title={t("payments.bubble.takeBackTitle")}>
          {t("payments.bubble.takeBack")}
        </button>
      )}
      {/* What went wrong with an attempt here: gone once the request is paid, however it was paid. */}
      {error && payment.state !== "settled" && <Notice problem={error} className="chat-text-pay-label m-0 mt-1" />}
    </div>
  );
}
