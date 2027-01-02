import { buildBreezKey } from "@ghostly/browser/engine/paymentAdapters/breezKey";
import { Fragment, useState } from "react";
import { SPARK_PROVIDER, hasVisible, sparkAddressKind, sparkInvoiceDetails, stripHidden, type PaymentReview as Review } from "@ghostly/core";
import type { WalletPlatform, WalletState } from "../lib/platform";
import { PaymentReview } from "./PaymentReview";
import { paymentStateLabel } from "./paymentWords";
import { BackupRows } from "./wallet/BackupRows";
import { Actions, Address, Amount, Block, Button, Notice, Row, Section, Signed, input, type Action } from "./wallet/ui";
import { useRun } from "./wallet/run";
import { SendScan } from "./wallet/SendScan";
import { useHandedSend, type HandedSend } from "./wallet/handedSend";
import { useI18n, type Translate } from "../contexts/I18nContext";
import { satsIn, unitFor } from "./NetworkTag";
import { fillNodes } from "../lib/fillNodes";
import { formatAmount } from "../lib/amount";
import { formatAt } from "../lib/time";
import { problemText } from "../lib/problemText";
import { exactText } from "../lib/exactText";

/** Spark transfers cost nothing today; the cap only stops a surprise, and the review shows the real fee. */
const feeCap = (amount: number) => Math.max(100, Math.ceil(amount / 100));
const WHEN: Intl.DateTimeFormatOptions = { dateStyle: "short", timeStyle: "short" };
/** What a history row says of a movement that is not completed, in the app's language; a completed one says nothing. */
const statusOf = (t: Translate, status: string) => {
 switch (status) {
  case "completed": return "";
  case "pending": return t("wallet.spark.status.pending");
  case "failed": return t("wallet.spark.status.failed");
  default: return status;
 }
};
/**
 * An invoice's memo, as shown: the text of whoever made the invoice, so without its invisible and direction-changing
 * characters, on one line, and none when nothing visible is left. Shown in its own `<bdi>`, as the Cashu wallet's memos
 * are: an Arabic memo keeps its direction, and neither it nor anything in it turns the status and fee after it around.
 */
const memoText = (memo: string | undefined) => {
 const clean = memo && stripHidden(memo.replace(/\s+/g, " ")).replace(/\s+/g, " ").trim();
 return clean && hasVisible(clean) ? clean : undefined;
};

/**
 * Spark: wallet to wallet, instant and off-chain, through the Breez SDK. Its address is the wallet's identity, the
 * same every time; a chat request is paid on a Spark invoice made for it instead.
 */
export function SparkWalletPanel({ wallet, state, backupNow = false, send }: { wallet: WalletPlatform; state: WalletState; backupNow?: boolean; send?: HandedSend }) {
 const spark = state.spark;
 const { t } = useI18n();
 // The button pressed is busy while it works and keeps the keys (`loading`, by the key `run` was given); the others wait.
 const { busy, running, error, run } = useRun((spark?.network ?? (state.mode === "testnet" ? "regtest" : "bitcoin")) === "bitcoin" ? "mainnet" : "testnet");
 const [action, setAction] = useState<Action>("receive");
 const [to, setTo] = useState(""), [amount, setAmount] = useState(""), [review, setReview] = useState<Review | null>(null);
 const [apiKey, setApiKey] = useState("");
 const network = spark?.network ?? (state.mode === "testnet" ? "regtest" : "bitcoin");
 const mainnet = network === "bitcoin";
 const unit = satsIn(t, mainnet ? "mainnet" : "testnet");
 const ready = !!spark?.configured && !spark.locked;
 const intents = (state.intents ?? []).filter(i => i.method === "spark");
 const canReplace = intents.length === 0 && ready && !spark.balance && !spark.history?.length;
 const kind = to ? sparkAddressKind(to, network) : undefined;
 // An invoice names its amount (Spark checks it again at review): it is not asked for.
 const invoice = kind === "invoice" ? sparkInvoiceDetails(to, network) : undefined;
 const sats = invoice?.amount ?? Number(amount);
 const breezIsLightning = state.lightning?.providerId === "breez";
 // Scanned, pasted or read from a picture: it fills the form, where it is shown, reviewed or refused as a typed one is. A
 // QR's text is often upper case, and Spark writes lower case. The amount typed for the last address is not for this one.
 const given = (text: string) => { setTo(text === text.toUpperCase() ? text.toLowerCase() : text); setAmount(""); };
 const handed = useHandedSend(send, action, s => { setAction("send"); given(s.text); if (s.amount) setAmount(String(s.amount)); });

 if (spark?.needsKey) return <div className="space-y-4" data-testid="spark-wallet">
  <div className="bg-surface rounded-xl p-6 space-y-3" data-testid="spark-needs-key">
   <p className="text-text-primary">{t("wallet.spark.mainnetTitle")}</p>
   <Notice tone="warning">{t("wallet.spark.mainnetWarning")}</Notice>
   <input aria-label={t("wallet.spark.apiKey")} type="password" autoComplete="off" spellCheck={false} placeholder={t("wallet.spark.apiKey")} className={`${input} font-mono text-xs`} value={apiKey} onChange={e => setApiKey(e.target.value)} />
   <Button variant="primary" className="w-full" data-testid="spark-mainnet-create" disabled={busy || !apiKey.trim()} loading={running === "create"} onClick={() => void run(async () => { await wallet.sparkCreate({ network: "bitcoin", apiKey }); setApiKey(""); }, "create")}>{t("wallet.spark.openMainnet")}</Button>
   <Notice>{t("wallet.spark.orTestnet")}</Notice>
  </div>
  {error && <Notice problem={error} />}
 </div>;

 return <div className="space-y-6" data-testid="spark-wallet">
  {!ready ? <div className="bg-surface rounded-xl p-6 text-center space-y-2" data-testid="spark-connecting"><p className="text-text-primary">{t("wallet.panel.connecting", { wallet: "Spark" })}</p>{spark?.error ? <Notice problem={problemText(spark.error, t)} tone="muted" /> : <Notice>{t("wallet.spark.connectingNote")}</Notice>}</div>
  : <div className="space-y-4">
   <p className="text-text-primary" data-testid="spark-balance"><bdi className="text-4xl font-semibold tabular-nums">{formatAmount(spark.balance, t.language)}</bdi><span className="text-text-muted text-sm ms-2">{unitFor(t, unit, spark.balance)}</span>
    {mainnet ? <span className="block text-xs text-danger mt-1" data-testid="spark-mainnet-label">{t("wallet.spark.mainnetLabel")}</span> : <span className="block text-xs text-warn-ink mt-1">{t("wallet.spark.regtestLabel")}</span>}</p>
   <Actions value={action} onChange={setAction} />
   {action === "receive" && <div className="bg-surface rounded-xl p-4 space-y-4 animate-fade-in">
    <Address value={spark.address} testId="spark-address" note={t("wallet.spark.addressNote")} />
   </div>}
   {action === "send" && <div className="bg-surface rounded-xl p-4 space-y-3 animate-fade-in">
    <SendScan onText={given} disabled={busy} scanOnOpen={!handed}>
    <input aria-label={t("wallet.spark.to")} placeholder={t("wallet.spark.toPlaceholder", { prefix: mainnet ? "spark1…" : "sparkrt1…" })} {...exactText} className={`${input} font-mono text-xs`} value={to} onChange={e => setTo(e.target.value.trim())} />
    {to && (!kind || invoice?.token) && <Notice tone="warning" testId="spark-address-invalid">{invoice?.token ? t("wallet.spark.tokenInvoice") : mainnet ? t("wallet.spark.notMainnet") : t("wallet.spark.notRegtest")}</Notice>}
    {invoice && !invoice.token && invoice.amount !== undefined ? <p className="text-sm text-text-primary" data-testid="spark-invoice-summary">{fillNodes(memoText(invoice.memo) ? t("wallet.spark.invoiceForMemo", { unit: unitFor(t, unit, invoice.amount) }) : t("wallet.spark.invoiceFor", { unit: unitFor(t, unit, invoice.amount) }), { amount: <span className="font-semibold tabular-nums">{formatAmount(invoice.amount, t.language)}</span>, memo: <bdi>{memoText(invoice.memo)}</bdi> })}</p>
     : <Amount value={amount} onChange={setAmount} unit={unit} testId="spark-amount" />}
    <Button variant="primary" className="w-full" data-testid="spark-review" loading={running === "review"} disabled={busy || !!review || !spark.balance || !kind || !!invoice?.token || !sats} onClick={() => void run(async () => {
     setReview(await wallet.preparePayment({ target: { method: "spark", network, provider: SPARK_PROVIDER, asset: "BTC", unit: "sat", address: to, expiresAt: Date.now() + 5 * 60 * 1000 }, amount: sats, feeCap: feeCap(sats), payee: to }));
    }, "review")}>{spark.balance ? t("wallet.panel.review") : t("wallet.panel.noBalance")}</Button>
    <Notice>{t("wallet.spark.approve")}</Notice>
    </SendScan>
   </div>}
   {review && <PaymentReview key={review.id} review={review} wallet={wallet} onClose={() => { setReview(null); setTo(""); setAmount(""); }} />}
   {intents.filter(i => i.id !== review?.id && i.state !== "settled").map(i => <Button key={i.id} className="block w-full text-start" data-review-of={i.id} onClick={() => setReview(i)}>{t("wallet.panel.intent", { amount: formatAmount(i.amount, t.language), unit, state: paymentStateLabel(t, i.state) })}</Button>)}
   {!!spark.history?.length && <Section title={t("wallet.spark.history")}>
    <ul className="divide-y divide-border" data-testid="spark-history">
     {spark.history.map(entry => <li key={entry.id} className="flex items-center gap-3 py-2 text-sm" data-testid="spark-history-row">
      <span className={entry.direction === "in" ? "text-green-500" : "text-text-primary"}><Signed sign={entry.direction === "in" ? "+" : "−"} amount={formatAmount(entry.amount, t.language)} /> <span className="text-xs text-text-muted">{unitFor(t, unit, entry.amount)}</span></span>
      <span className="flex-1 min-w-0 truncate text-text-muted text-xs">{[entry.via === "spark" ? "Spark" : entry.via === "lightning" ? "Lightning" : entry.via === "onchain" ? t("wallet.spark.via.onchain") : t("wallet.spark.via.other"), memoText(entry.memo) && <bdi>{memoText(entry.memo)}</bdi>, statusOf(t, entry.status), entry.fee ? t("wallet.spark.fee", { fee: formatAmount(entry.fee, t.language) }) : ""].filter(Boolean).map((part, i) => <Fragment key={i}>{i > 0 && " · "}{part}</Fragment>)}</span>
      <span className="text-text-muted text-xs tabular-nums">{formatAt(entry.at, WHEN, t.language)}</span>
     </li>)}
    </ul>
   </Section>}
  </div>}
  {error && <Notice problem={error} />}
  {spark?.error && ready && <Notice tone="warning" problem={problemText(spark.error, t)} />}

  {ready && <Section title={t("wallet.panel.settings")}>
   <Row label={t("wallet.panel.network")} hint={mainnet ? t("wallet.spark.networkHintMainnet") : t("wallet.spark.networkHintRegtest")}><span className="text-sm text-text-secondary">{mainnet ? "Mainnet" : "Regtest"}</span></Row>
   {(!mainnet || !!buildBreezKey()) && <Row label="Lightning" hint={breezIsLightning ? t("wallet.spark.lnHintOn") : t("wallet.spark.lnHint")}>
    {breezIsLightning ? <span className="text-sm text-text-secondary" data-testid="spark-lightning-on">{t("wallet.panel.inUse")}</span>
     : <Button data-testid="spark-use-lightning" disabled={busy} loading={running === "lightning"} onClick={() => void run(() => wallet.sparkUseForLightning(), "lightning")}>{t("wallet.spark.useForLightning")}</Button>}
   </Row>}
   <BackupRows name="Spark" busy={busy} running={running} run={run} canReplace={canReplace} focusFirst={backupNow}
    reveal={async () => (await wallet.sparkBackup()).mnemonic} exportBackup={pw => wallet.sparkExportBackup(pw)}
    restorePhrase={mnemonic => wallet.sparkCreate({ network, mnemonic })} restoreFile={(text, pw) => wallet.sparkRestoreBackup(text, pw)} />
   <Block><Notice>{t("wallet.spark.phraseNote")}</Notice></Block>
  </Section>}
 </div>;
}
