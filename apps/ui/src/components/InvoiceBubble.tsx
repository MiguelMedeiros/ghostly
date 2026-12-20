import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { sha256 } from "@noble/hashes/sha2.js";
import { MoneyQr } from "./MoneyQr";
import { isNamedUnit, parseEngineError, type Bolt11Invoice, type LightningDestination, type PaymentMethodName } from "@ghostly/core";
import { lazyPart } from "./LazyPart";
const LightningAddressPay = lazyPart(
  () => import("./wallet/LightningAddressPay").then((m) => m.LightningAddressPay),
  { closeOf: (p) => p.onDone },
);
import { CASHU_MINT_SOURCE, holdsLess, lightningNetworkFor } from "./walletCardData";
import { NetworkTag, satsIn, unitFor } from "./NetworkTag";
import { useI18n, type Translate } from "../contexts/I18nContext";
import { ConfirmRealMoney } from "./ConfirmRealMoney";
import { LightningPayWith, useLightningPayer } from "./LightningPayWith";
import { usePlatformValue, useWalletPlatform } from "../hooks/useServicesPlatform";
import { servicesPlatform, type CashuInspection, type WalletNetwork, type WalletState } from "../lib/platform";
import { mintNetwork } from "@ghostly/browser/shared/mints";
import { cardOn } from "../lib/chatPayments";
import type { MoneyInText } from "../lib/money";
import { MoneyFormatsBubble } from "./MoneyFormatsBubble";
import { RichText } from "./rich/RichText";
import { moreMoneyMethod } from "../lib/parse/money-more";
import { formatAmount } from "../lib/amount";
import { OpenInWallet } from "./OpenInWallet";
import { MoneyCopyRefused } from "./MoneyCopy";
import { useMoneyCopy } from "../hooks/useMoneyCopy";
import { rawError } from "../lib/errorText";
import { qrFits } from "../lib/qrFits";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { focusLost, working } from "../lib/focus";
import { getPrefix } from "../lib/storage";
import { FocusSafeButton } from "./ui/FocusSafeButton";
import { namesText } from "../lib/listText";

/**
 * The one list every profile of the device kept before: it cannot be told apart by profile, so it goes, unread. Money
 * settled before then is offered once more, and its press says it was paid or spent already.
 */
const SHARED_SETTLED_KEY = "ghostly_settled_money";
/**
 * The marks are the profile's own (WISP 04), under its prefix: another profile neither reads nor clears them, and
 * Clear all data and Delete profile take them with its other keys.
 */
function settledKey(): string {
  localStorage.removeItem(SHARED_SETTLED_KEY);
  return `${getPrefix()}settled_marks`;
}

// Which invoices and tokens this profile already dealt with on this device, so the card does not offer them again.
function isSettled(id: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(settledKey()) ?? "[]") as string[]).includes(id);
  } catch {
    return false;
  }
}
/**
 * The mark's key: a digest of the whole invoice or token, so it belongs to that money only. A part of it (a token's
 * tail, an invoice's payment hash) is shared by other money a contact can write, which would then read as settled.
 */
function settledMoneyId(text: string): string {
  return Array.from(sha256(new TextEncoder().encode(text.trim())), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** Told a mark's id when this device settles money, so every card of the same money says so at once. */
const SETTLED_EVENT = "ghostly-settled-money";
function markSettled(id: string) {
  try {
    const key = settledKey();
    const all = JSON.parse(localStorage.getItem(key) ?? "[]") as string[];
    localStorage.setItem(key,JSON.stringify([...all.filter((entry) => entry !== id), id].slice(-200)));
  } catch {
    // only a convenience
  }
  window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: id }));
}
/**
 * Whether this device settled the money `id` names, and a way to say it did. Another card of the same money (a token
 * sent twice, or in two chats) settled here turns this one too: it offered Redeem still, and its press said "Already
 * spent" for a token this device had just redeemed (agents#1588).
 */
function useSettled(id: string): [boolean, (settled: boolean) => void] {
  const [settled, setSettled] = useState(() => isSettled(id));
  useEffect(() => {
    if (isSettled(id)) setSettled(true);
    const heard = (event: Event) => { if ((event as CustomEvent<string>).detail === id) setSettled(true); };
    window.addEventListener(SETTLED_EVENT, heard);
    return () => window.removeEventListener(SETTLED_EVENT, heard);
  }, [id]);
  return [settled, setSettled];
}

const button =
  "px-3 py-1.5 touch:min-h-11 bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] text-on-accent rounded-lg text-xs font-bold hover:bg-accent-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed data-[loading]:opacity-80 data-[loading]:cursor-progress";
const quiet = "px-3 py-1.5 touch:min-h-11 bg-black/20 hover:bg-black/30 rounded-lg text-xs font-bold transition-colors cursor-pointer inline-flex items-center";

function Card({ label, tag, amount, unit, otherUnit, lines, qr, children, testId }: {
  label: string;
  /** Which money: the network's tag beside the label. */
  tag?: React.ReactNode;
  amount: number | null;
  unit: string;
  /** Said instead of the amount: ecash of a unit this wallet does not take, whose amount is in that unit's cents. */
  otherUnit?: string;
  lines: (string | undefined)[];
  qr: string;
  children: React.ReactNode;
  testId: string;
}) {
  const { t } = useI18n();
  const [showQr, setShowQr] = useState(true);
  // A token of many proofs, or a long invoice, holds more than one QR code: said in words, the card and its actions stay.
  const fits = useMemo(() => qrFits(qr), [qr]);
  // The code and the QR button take each other's place, and the keys with it: not the page, whose next Tab starts from
  // the top.
  const qrCode = useRef<HTMLButtonElement>(null);
  const qrButton = useRef<HTMLButtonElement>(null);
  const shownQr = useRef(showQr);
  useEffect(() => {
    if (shownQr.current === showQr) return;
    shownQr.current = showQr;
    if (focusLost()) (showQr ? qrCode : qrButton).current?.focus({ preventScroll: true });
  }, [showQr]);
  return (
    <div className="min-w-[230px] max-md:min-w-[min(230px,68vw)] max-w-[min(300px,72vw)] px-1 py-0.5" data-testid={testId}>
      <p className="chat-text-pay-label uppercase tracking-wider text-text-primary/65 m-0 flex items-center gap-2">{label}{tag}</p>
      <p className="m-0 mt-0.5 leading-tight">
        {otherUnit ? (
          <span className="text-[15px] font-semibold" data-testid="money-other-unit">{otherUnit}</span>
        ) : amount === null ? (
          <span className="text-[15px] font-semibold">{t("payments.invoice.anyAmount")}</span>
        ) : (
          <>
            <span className="text-accent me-1">⚡</span>
            {/* Only the number isolated: in a right-to-left page a Latin unit beside it was one run with it, glued to it,
                and one isolate around both read "تجريبية sats 250,000". The unit stays in the line's direction. */}
            <bdi className="text-[22px] font-semibold" data-testid="money-amount">{formatAmount(amount, t.language)}</bdi>
            <span className="text-text-primary/65 text-xs ms-1">{unit === "sat" ? (amount === 1 ? "sat" : "sats") : unitFor(t, unit, amount)}</span>
          </>
        )}
      </p>
      {/* A memo or a mint's address is text someone else wrote, in any script: laid out by its own direction, as a message is. */}
      {lines.filter(Boolean).map((line) => (
        <p key={line} dir="auto" className="chat-text-pay-detail leading-snug m-0 mt-1 wrap-break-word text-text-primary/80">{line}</p>
      ))}
      {!fits && <p className="chat-text-pay-detail leading-snug m-0 mt-1 text-text-primary/65" data-testid="qr-too-long">{t("payments.invoice.qrTooLong")}</p>}
      {fits && showQr && (
        <button
          ref={qrCode}
          onClick={() => setShowQr(false)}
          className="block mt-2 bg-white p-2.5 rounded-lg cursor-pointer border-none"
          title={t("payments.invoice.hideQr")}
        >
          <MoneyQr value={qr} />
        </button>
      )}
      <div className="flex flex-wrap gap-1.5 mt-2">
        {children}
        {fits && !showQr && (
          <button ref={qrButton} className={quiet} onClick={() => setShowQr(true)}>QR</button>
        )}
      </div>
    </div>
  );
}

function relativeExpiry(t: Translate, expiresAt: number, now: number): string {
  const left = expiresAt - now;
  if (left <= 0) return t("payments.invoice.expired");
  if (left < 90) return t("payments.invoice.expiresSeconds", { n: left });
  if (left < 5400) return t("payments.invoice.expiresMinutes", { n: Math.round(left / 60) });
  if (left < 172800) return t("payments.invoice.expiresHours", { n: Math.round(left / 3600) });
  return t("payments.invoice.expiresDays", { n: Math.round(left / 86400) });
}
/**
 * Seconds until `relativeExpiry`'s text changes, or Infinity once it says Expired. The last 90 seconds are told every
 * 15 seconds, and the expiry itself on time.
 */
function expiryChangesIn(expiresAt: number, now: number): number {
  const left = expiresAt - now;
  if (left <= 0) return Infinity;
  if (left < 90) return Math.min(15, left);
  // Rounded, a count of n units holds down to (n - 0.5) units, and each step ends where the one below starts.
  const [unit, below] = left < 5400 ? [60, 90] : left < 172800 ? [3600, 5400] : [86400, 172800];
  const n = Math.round(left / unit);
  return left - Math.max(Math.ceil((n - 0.5) * unit) - 1, below - 1);
}

type JournaledOp = NonNullable<WalletState["lightning"]>["recent"][number];
/**
 * The newest payment of this invoice the network's Lightning cards journaled (by payment hash), and the card's name.
 * Not the card's own state: drawn again (another chat and back, a reload) it forgot a payment still in flight, and
 * offered Pay and Open wallet as if nobody had paid it.
 */
function journaledPayment(state: WalletState | null | undefined, invoice: Bolt11Invoice): { op: JournaledOp; card?: string } | undefined {
  const text = invoice.invoice.toLowerCase();
  let found: { op: JournaledOp; card?: string } | undefined;
  for (const card of [...(state?.lightnings ?? []), ...(state?.lightning ? [state.lightning] : [])]) {
    for (const op of card.recent ?? []) {
      const same = invoice.paymentHash ? op.paymentHash === invoice.paymentHash : op.invoice.toLowerCase() === text;
      if (op.direction === "out" && same && (!found || op.createdAt > found.op.createdAt)) found = { op, card: card.name };
    }
  }
  return found;
}
const IN_FLIGHT: JournaledOp["state"][] = ["sending", "pending", "unknown"];

/**
 * `peerPubKey`: the contact told once it is paid (a test mint's invoice counts only on the payer's word): the chat's,
 * or in a group the writer's.
 */
function LightningCard({ invoice, mine, off, peerPubKey }: { invoice: Bolt11Invoice; mine: boolean; off: boolean; peerPubKey?: string }) {
  const { t } = useI18n();
  const all = useWalletPlatform();
  // Paid by the Lightning wallet of the invoice's network: a test invoice never meets real money. An invoice on
  // Bitcoin (a test mint's look the same) goes to the Mainnet wallet when there is one, else the Testnet one; the
  // money named is that wallet's, since that is what leaves.
  const network = lightningNetworkFor(all?.getState(), invoice.network);
  const onNetwork = all?.forNetwork(network);
  // The Lightning card that pays, on a network with several: the first eligible one until another is picked.
  const lightningPayer = useLightningPayer(onNetwork, invoice.amountSat ?? undefined);
  const wallet = lightningPayer.payer;
  // No Lightning wallet of that network (the profile's wallets are known): said in words, nothing here pays it.
  const known = all?.getState()?.wallets;
  const noWallet = !!known && !known.some((w) => w.type === "lightning" && w.network === network);
  const id = useMemo(() => settledMoneyId(invoice.invoice.toLowerCase()), [invoice.invoice]);
  const [settledHere, setPaid] = useSettled(id);
  const [error, setError] = useState<Problem | null>(null);
  // Handed to the paying card, which has not settled it yet: paying again could pay twice. The wallet's journal says so
  // for as long as it lasts; until it has this payment (one that started at `pendingSince` or later), the card does.
  const [pendingSince, setPendingSince] = useState<number | null>(null);
  const journaled = journaledPayment(onNetwork?.getState(), invoice);
  const current = journaled && (pendingSince === null || journaled.op.createdAt >= pendingSince) ? journaled.op : undefined;
  const pending = current ? IN_FLIGHT.includes(current.state) : pendingSince !== null;
  const paid = settledHere || current?.state === "paid";
  // The wallet paid it: kept like a payment this card saw through, once the journal's recent list no longer has it.
  useEffect(() => { if (paid && !settledHere) markSettled(id); }, [paid, settledHere, id]);
  // Who holds it: the mint only when the Cashu mints pay, else the card by its name.
  const holder = current ? { source: current.providerId, name: journaled?.card } : { source: wallet?.getState()?.lightning?.providerId, name: wallet?.getState()?.lightning?.name };
  const pendingAt = !holder.source || holder.source === CASHU_MINT_SOURCE ? t("payments.invoice.pendingAtMint")
    : holder.name ? t("payments.invoice.pendingAtCard", { card: holder.name }) : t("payments.invoice.pending");
  // It ended unpaid while shown: Pay comes back, with why.
  const failedOp = pending ? undefined : current?.state === "failed" ? current : undefined;
  const wasPending = useRef(pending);
  useEffect(() => {
    if (wasPending.current && failedOp) setError(problemText(new Error(failedOp.error ?? "The Lightning payment did not go through."), t));
    wasPending.current = pending;
  }, [pending, failedOp, t]);
  // The invoice quoted rides with its quote: Paid is only ever kept for the invoice that was paid.
  const [quote, setQuote] = useState<{ quote: string; mint: string; amount: number; feeReserve: number; id: string } | null>(null);
  /** Real money: Pay opens the second step, and only it pays. */
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const { copied, failed, copy, status: copyStatus } = useMoneyCopy(invoice.invoice);
  const expired = invoice.expiresAt <= now;
  // Drawn again only when the expiry line changes: never once it is paid, pending or expired, when nothing on it does.
  const clockStill = paid || pending || expired;
  useEffect(() => {
    if (clockStill) return;
    // Back from pending (a payment that failed): the line is worked out from the time it is now.
    const current = Math.floor(Date.now() / 1000);
    if (current !== now) {
      setNow(current);
      return;
    }
    // Checked against the wall clock at least once a minute, without drawing: a timer stands still while the computer
    // sleeps, and the invoice's expiry does not.
    const due = now + expiryChangesIn(invoice.expiresAt, now);
    if (!Number.isFinite(due)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      const left = due * 1000 - Date.now();
      if (left <= 0) setNow(Math.floor(Date.now() / 1000));
      else timer = setTimeout(wait, Math.min(left, 60_000));
    };
    wait();
    return () => clearTimeout(timer);
  }, [clockStill, invoice.expiresAt, now]);

  // More than the paying card says it holds is never approved (read live: it can change while the review is open).
  const over = quote ? holdsLess("lightning", wallet?.getState(), quote.amount) : undefined;
  const run = async (task: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await task();
    } catch (e) {
      setError(problemText(e, t));
    } finally {
      setBusy(false);
    }
  };

  // A step that comes takes the place of the button that asked for it (Pay, the quote's Pay, Cancel): what it shows
  // takes the keys, so they go on from there. Not when they went somewhere else meanwhile, nor when the card is drawn.
  // The busy button keeps them (busy, not disabled), and so does a refusal.
  const step = paid ? "paid" : pending ? "pending" : quote && confirming && over === undefined ? "confirm" : quote ? "quote" : "pay";
  const stepTarget = useRef<HTMLElement | null>(null);
  const target = (el: HTMLElement | null) => { stepTarget.current = el; };
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    if (focusLost()) stepTarget.current?.focus({ preventScroll: true });
  }, [step]);

  const pay = (payable: { quote: string; mint: string; id: string }, confirmedReal: boolean) =>
    run(async () => {
      const started = Date.now();
      try {
        if (!(await wallet!.payQuote(payable.quote, payable.mint, undefined, confirmedReal, peerPubKey ? { peerPubKey, invoice: invoice.invoice } : undefined))) {
          // Pending: the wallet settles it, or gives the sats back, on its own.
          setQuote(null);
          setConfirming(false);
          setPendingSince(started);
          return;
        }
      } catch (e) {
        // Someone else got there first. The mint refused, so it is not paid twice, and there is nothing left to pay.
        // Not a recipient that refused an invoice it does not know or already settled (LND's "unknown or already paid"):
        // nobody is known to have paid it.
        if (!/already paid/i.test(rawError(e)) || /unknown or already paid/i.test(rawError(e))) throw e;
      }
      markSettled(payable.id);
      if (payable.id === id) setPaid(true);
    });

  return (
    <Card
      testId="invoice-bubble"
      label={invoice.network === "bitcoin" ? t("payments.invoice.label") : t("payments.invoice.labelNetwork", { network: invoice.network })}
      tag={<NetworkTag network={network} testId="invoice-network" />}
      amount={invoice.amountSat}
      unit={satsIn(t, network)}
      lines={[invoice.description, paid || pending ? undefined : relativeExpiry(t, invoice.expiresAt, now), !mine && !paid && !pending && noWallet ? t(`payments.invoice.noWallet.${network}`) : undefined]}
      qr={`lightning:${invoice.invoice}`.toUpperCase()}
    >
      {/* Out of the branches below: the Copy goes while a payment is confirmed, what it says stays. */}
      {copyStatus}
      {paid ? (
        <span ref={target} tabIndex={-1} className="text-accent-hover chat-text-card-line font-bold self-center focus:outline-none" data-testid="invoice-paid">{t("payments.invoice.paid")}</span>
      ) : pending ? (
        <span ref={target} tabIndex={-1} className="chat-text-card-line self-center text-text-primary/80 focus:outline-none" data-testid="invoice-pending">{pendingAt}</span>
      ) : quote && confirming && over === undefined ? (
        <ConfirmRealMoney what={t("payments.invoice.confirmWhat", { amount: formatAmount(quote.amount, t.language), unit: satsIn(t, network), fee: formatAmount(quote.feeReserve, t.language), feeUnit: satsIn(t, network, quote.feeReserve) })} busy={busy} onSend={() => pay(quote, true)} onBack={() => setConfirming(false)} />
      ) : quote ? (
        // Each step's own buttons (keyed): reused across steps, the Cancel pressed would come back as Copy, focused.
        <Fragment key="quote">
          {over !== undefined && <p className="text-danger-ink chat-text-card-line m-0 basis-full" data-testid="invoice-over">{t("payments.composer.tooMuch", { amount: formatAmount(over, t.language), unit: satsIn(t, network) })}</p>}
          <button ref={target} className={button} disabled={over !== undefined} {...working(busy)} data-testid="invoice-confirm" onClick={() => { if (busy) return; if (network === "mainnet") setConfirming(true); else void pay(quote, false); }}>
            {busy ? t("payments.invoice.paying") : t("payments.invoice.payWithFee", { amount: formatAmount(quote.amount, t.language), unit: satsIn(t, network), fee: formatAmount(quote.feeReserve, t.language) })}
          </button>
          <FocusSafeButton className={quiet} disabled={busy} onClick={() => setQuote(null)}>{t("common.cancel")}</FocusSafeButton>
        </Fragment>
      ) : (
        <Fragment key="pay">
          {wallet && !mine && !off && !expired && !noWallet && invoice.amountSat !== null && <LightningPayWith payer={lightningPayer} unit={satsIn(t, network)} disabled={busy} testId="invoice-lightning-card" />}
          {wallet && !mine && !off && !expired && !noWallet && invoice.amountSat !== null && (
            <button ref={target} className={button} {...working(busy)} data-testid="invoice-pay" onClick={() => { if (!busy) void run(async () => setQuote({ ...(await wallet.quoteInvoice(invoice.invoice)), id })); }}>
              {busy ? t("payments.invoice.checking") : t("payments.invoice.pay")}
            </button>
          )}
          <button className={quiet} onClick={copy}>{copied ? t("payments.invoice.copied") : t("common.copy")}</button>
          {!expired && (
            <OpenInWallet className={`${quiet} no-underline text-inherit`} uri={`lightning:${invoice.invoice}`} title={t("payments.invoice.openTitle")} testId="invoice-open-wallet">
              {t("payments.invoice.openWallet")}
            </OpenInWallet>
          )}
        </Fragment>
      )}
      {failed && <MoneyCopyRefused value={invoice.invoice} />}
      {error && <Notice problem={error} className="chat-text-card-line m-0 basis-full" />}
    </Card>
  );
}

/** A Lightning address or LNURL: resolved and paid through the Lightning source, step by step, when tapped. */
function LightningAddressCard({ destination, mine, off }: { destination: LightningDestination; mine: boolean; off: boolean }) {
  const { t } = useI18n();
  const all = useWalletPlatform();
  const network = lightningNetworkFor(all?.getState());
  const lightningPayer = useLightningPayer(all?.forNetwork(network));
  const wallet = lightningPayer.payer;
  const [paying, setPaying] = useState(false);
  const { copied, failed, copy, status: copyStatus } = useMoneyCopy(destination.text);
  // Done takes the payment away with the button pressed: the keys go back to Pay, drawn again, not to the page.
  const payOpen = useRef<HTMLButtonElement>(null);
  const wasPaying = useRef(paying);
  useEffect(() => {
    if (wasPaying.current && !paying && focusLost()) payOpen.current?.focus({ preventScroll: true });
    wasPaying.current = paying;
  }, [paying]);
  return (
    <div className="min-w-[230px] max-md:min-w-[min(230px,68vw)] max-w-[min(300px,72vw)] px-1 py-0.5" data-testid="lnurl-bubble">
      <p className="chat-text-pay-label uppercase tracking-wider text-text-primary/65 m-0">{destination.kind === "address" ? t("payments.invoice.lightningAddress") : "LNURL"}</p>
      <p className="m-0 mt-0.5 leading-tight"><span className="text-accent me-1">⚡</span><span className="chat-text-pay-title font-semibold break-all" data-testid="lnurl-text">{destination.text}</span></p>
      <p className="chat-text-pay-detail leading-snug m-0 mt-1 text-text-primary/80">{t("payments.invoice.paysThrough", { domain: destination.domain })}</p>
      {copyStatus}
      {paying && wallet ? (
        <div className="mt-2"><LightningAddressPay wallet={wallet} text={destination.text} dense onDone={() => setPaying(false)} /></div>
      ) : (
        <div className="flex flex-wrap gap-1.5 mt-2">
          {wallet && !mine && !off && <LightningPayWith payer={lightningPayer} unit={satsIn(t, network)} testId="lnurl-lightning-card" />}
          {wallet && !mine && !off && <button ref={payOpen} className={button} data-testid="lnurl-pay-open" onClick={() => setPaying(true)}>{t("payments.invoice.pay")}</button>}
          <button className={quiet} onClick={copy}>{copied ? t("payments.invoice.copied") : t("common.copy")}</button>
          {failed && <MoneyCopyRefused value={destination.text} />}
        </div>
      )}
    </div>
  );
}

/**
 * `offOn`: whether this chat takes Cashu on a network, asked with the token's own once its mint is read (never Redeem
 * first, then gone). `onNetwork`: told that network, for the note under the card.
 */
function CashuCard({ value, mine, offOn, onNetwork }: { value: string; mine: boolean; offOn: (network: WalletNetwork | undefined) => boolean; onNetwork: (network: WalletNetwork | undefined) => void }) {
  const { t } = useI18n();
  const wallet = useWalletPlatform();
  const [inspection, setInspection] = useState<CashuInspection | null | undefined>(undefined);
  const tokenMint = inspection?.kind === "token" ? inspection.mint : undefined;
  useEffect(() => onNetwork(tokenMint === undefined ? undefined : mintNetwork(tokenMint)), [tokenMint, onNetwork]);
  const id = useMemo(() => settledMoneyId(value), [value]);
  const [redeemed, setRedeemed] = useSettled(id);
  const [spent, setSpent] = useState(false);
  // What the mint kept to take the token in, when this card redeemed it: the card shows the token's face value, which
  // is more than arrived (agents#2255).
  const [feeKept, setFeeKept] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const { copied, failed, copy, status: copyStatus } = useMoneyCopy(value, inspection?.kind === "token");
  // Redeemed (or Already spent) takes the place of the Redeem that was pressed, and its keys: not when the token was
  // redeemed before.
  const redeemedLine = useRef<HTMLSpanElement>(null);
  const settledLine = redeemed || spent;
  const shownRedeemed = useRef(settledLine);
  useEffect(() => {
    if (shownRedeemed.current === settledLine) return;
    shownRedeemed.current = settledLine;
    if (focusLost()) redeemedLine.current?.focus({ preventScroll: true });
  }, [settledLine]);

  useEffect(() => {
    let alive = true;
    (wallet ? wallet.inspectCashu(value) : Promise.resolve(null)).then((result) => alive && setInspection(result), () => alive && setInspection(null));
    return () => {
      alive = false;
    };
  }, [wallet, value]);

  if (!inspection) return <span className="chat-text-message wrap-break-word whitespace-pre-wrap">{value}</span>;

  const host = (url: string) => {
    try {
      return new URL(url).hostname;
    } catch {
      return url;
    }
  };

  // Which money, said as on every other card. A test mint's ecash is worth nothing whoever holds it; "Real money" is
  // said only where this wallet's own mints stand behind it, never on a contact's word for a mint it does not know.
  const moneyOf = (network: WalletNetwork | undefined) => ({
    tag: network && <NetworkTag network={network} testId="token-network" />,
    unit: network && inspection.unit === "sat" ? satsIn(t, network) : inspection.unit,
  });

  // A unit is its sender's text: named only when it looks like one, as a refusal names it (core `ecashUnitError`).
  const named = isNamedUnit(inspection.unit);

  if (inspection.kind === "request") {
    // Paid at one of the mints it names: the money that would leave is theirs, when they are all of one network.
    const networks = new Set(inspection.mints.map(mintNetwork));
    const money = moneyOf(networks.size === 1 ? [...networks][0] : undefined);
    return (
      <Card
        testId="cashu-request-bubble"
        label={t("payments.invoice.ecashRequest")}
        tag={money.tag}
        amount={inspection.amount}
        unit={money.unit}
        otherUnit={inspection.unit === "sat" ? undefined : named ? t("payments.invoice.otherUnitRequest", { unit: inspection.unit }) : t("payments.invoice.unnamedUnitRequest")}
        lines={[inspection.description, inspection.mints.length > 0 ? t("payments.invoice.mints", { mints: namesText(inspection.mints.map(host), t) }) : undefined]}
        qr={value}
      >
        {copyStatus}
        <button className={quiet} onClick={copy}>{copied ? t("payments.invoice.copied") : t("common.copy")}</button>
        {failed && <MoneyCopyRefused value={value} />}
      </Card>
    );
  }

  // Only sat ecash is redeemed here: a token of another unit is said as one, whatever its mint.
  const otherUnit = inspection.unit !== "sat";
  const network = mintNetwork(inspection.mint);
  const money = moneyOf(network === "testnet" || inspection.accepted ? network : undefined);
  return (
    <Card
      testId="cashu-token-bubble"
      label={t("payments.invoice.ecashToken")}
      tag={money.tag}
      amount={inspection.amount}
      unit={money.unit}
      otherUnit={otherUnit ? named ? t("payments.invoice.otherUnitToken", { unit: inspection.unit }) : t("payments.invoice.unnamedUnitToken") : undefined}
      lines={[inspection.memo, t("payments.invoice.mint", { mint: host(inspection.mint) }), !inspection.accepted && !mine ? t(otherUnit ? "payments.invoice.onlySat" : "payments.invoice.mintNotAdded") : undefined]}
      qr={value}
    >
      {copyStatus}
      {redeemed ? (
        <span ref={redeemedLine} tabIndex={-1} className="text-accent-hover chat-text-card-line font-bold self-center focus:outline-none" data-testid="token-redeemed">{feeKept > 0 ? t("payments.invoice.redeemedFee", { fee: formatAmount(feeKept, t.language) }) : t("payments.invoice.redeemed")}</span>
      ) : spent ? (
        <span ref={redeemedLine} tabIndex={-1} className="text-text-primary/65 chat-text-card-line font-bold self-center focus:outline-none" data-testid="token-spent">{t("payments.invoice.alreadySpent")}</span>
      ) : (
        wallet && !mine && !offOn(network) && inspection.accepted && (
          <button
            className={button}
            {...working(busy)}
            data-testid="token-redeem"
            onClick={async () => {
              if (busy) return;
              setError(null);
              setBusy(true);
              try {
                const { fee } = await wallet.receiveToken(value);
                setFeeKept(fee);
                markSettled(id);
                setRedeemed(true);
              } catch (e) {
                // Spent is spent: nothing is left to redeem. The mint does not say who spent it (the contact, someone
                // they sent it to, or this device on 1.3.2), so it reads spent, never Redeemed, and is not marked.
                // Unless this device redeemed it a moment ago, from another card of the same token: that is Redeemed.
                if (parseEngineError(rawError(e))?.code === "ecashAlreadySpent") { if (isSettled(id)) setRedeemed(true); else setSpent(true); }
                else setError(problemText(e, t));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? t("payments.invoice.redeeming") : t("payments.invoice.redeem")}
          </button>
        )
      )}
      <button className={quiet} onClick={copy}>{copied ? t("payments.invoice.copied") : t("common.copy")}</button>
      {failed && <MoneyCopyRefused value={value} />}
      {error && <Notice problem={error} className="chat-text-card-line m-0 basis-full" />}
    </Card>
  );
}

/** What a card pays: an edit to the message that changes it gives a new card, so nothing started for the old money carries over. */
function whatItPays(money: MoneyInText): string {
  if (money.type === "lightning") return money.invoice.invoice;
  if (money.type === "lnurl") return money.destination.text;
  if (money.type === "cashu") return money.value;
  const { rest: _rest, ...what } = money;
  return JSON.stringify(what, (_, value) => typeof value === "bigint" ? String(value) : value);
}

/** Brand names stay as they are; on-chain Bitcoin is said in the app's language. */
const METHOD_NAME = { cashu: "Cashu", lightning: "Lightning", arkade: "Ark", bark: "Bark", usdt: "USDT" } as const;

/** Money pasted into the chat, shown as something a person can read and act on. */
/**
 * `peerPubKey`: the chat it is in, whose choice of ways of paying, and of each one's networks, decides whether it can be
 * paid or redeemed here: the card's way of paying on the card's own network (Testnet Lightning off, Mainnet on: a
 * Testnet invoice is off here), as the composer and the engine decide.
 * `payee`: in a group, the contact who wrote it, told (as the chat's contact is) when its invoice is paid.
 */
export function InvoiceBubble({ money, mine, peerPubKey, payee }: { money: MoneyInText; mine: boolean; peerPubKey?: string; payee?: string }) {
  const { t } = useI18n();
  const told = peerPubKey || payee;
  const wallets = useWalletPlatform();
  const chat = usePlatformValue(() => {
    const peer = servicesPlatform?.getPeer(peerPubKey ?? "");
    return peer ? { paymentMethods: peer.paymentMethods, paymentNetworks: peer.paymentNetworks } : undefined;
  });
  // A network not known yet (a token before its mint is read, USDT of another chain): only the way of paying decides.
  const offHere = (method: PaymentMethodName, network: WalletNetwork | undefined) =>
    !!chat && ((!!chat.paymentMethods && !chat.paymentMethods[method]) || (!!network && !cardOn(chat, method, network)));
  const [tokenNetwork, setTokenNetwork] = useState<WalletNetwork>();
  const state = wallets?.getState();
  const method = money.type === "cashu" ? "cashu" : money.type === "lightning" || money.type === "lnurl" ? "lightning" : moreMoneyMethod(money);
  const network = money.type === "lightning" ? lightningNetworkFor(state, money.invoice.network) : money.type === "lnurl" ? lightningNetworkFor(state)
    : money.type === "cashu" ? tokenNetwork : money.type === "bolt12" ? money.offer.network : money.request.network;
  // No way of paying in the app (Monero): nothing for the chat's switches to turn off.
  const off = !!method && offHere(method, network);
  return (
    <>
      {/* The words around the money read as any message's text: a spoiler among them stays covered, and they are laid
          out by their own direction (an address typed in an Arabic UI still reads left to right). */}
      {money.rest && <div dir="auto"><RichText text={money.rest} className="chat-text-message wrap-break-word whitespace-pre-wrap block m-0 mb-1.5" /></div>}
      <Fragment key={whatItPays(money)}>
        {money.type === "lightning" ? <LightningCard invoice={money.invoice} mine={mine} off={off} peerPubKey={told} /> : money.type === "lnurl" ? <LightningAddressCard destination={money.destination} mine={mine} off={off} /> : money.type === "cashu" ? <CashuCard value={money.value} mine={mine} offOn={(network) => offHere("cashu", network)} onNetwork={setTokenNetwork} />
          : <MoneyFormatsBubble money={money} mine={mine} off={off} textAbove={money.rest} renderLightning={(invoice) => <LightningCard invoice={invoice} mine={mine} off={offHere("lightning", lightningNetworkFor(state, invoice.network))} peerPubKey={told} />} />}
      </Fragment>
      {off && method && !mine && <p className="chat-text-pay-label text-text-primary/65 mt-1" data-testid="money-off">{t("payments.invoice.methodOff", { method: method === "bitcoin" ? t("payments.invoice.onchainBitcoin") : METHOD_NAME[method] })}</p>}
    </>
  );
}
