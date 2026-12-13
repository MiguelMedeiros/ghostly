import { decodeBolt11 } from "@ghostly/core";
import { isWorthlessMint } from "@ghostly/browser/shared/mints";
import type { GroupPayNote, GroupView } from "@ghostly/browser/shared/types";
import { groupPayStatus, groupPayTitle } from "../lib/groupPayments";
import type { Translate } from "../contexts/I18nContext";
import { formatAmount, formatDecimal, formatTokenAmount } from "../lib/amount";
import { problemLine } from "../lib/problemText";
import type { ChatPayment, WalletNetwork, WalletState } from "../lib/platform";
import { satsIn } from "./NetworkTag";

/** A payment's state in the app's language, as a review and a wallet's list of payments say it. */
const STATE_KEY = {
  pending: "payments.review.states.pending",
  submitted: "payments.review.states.submitted",
  settled: "payments.review.states.settled",
  failed: "payments.review.states.failed",
  unknown: "payments.review.states.unknown",
  cancelled: "payments.review.states.cancelled",
  confirmed: "payments.review.states.confirmed",
} as const;

/** The engine's state word (`pending`, `settled`) in words the person reads; a state this app does not know stays as it is. */
export const paymentStateLabel = (t: Translate, state: string): string =>
  state in STATE_KEY ? t(STATE_KEY[state as keyof typeof STATE_KEY]) : state;

/** A Lightning operation's state (an invoice of ours, or a payment through a Lightning card) in the app's language. */
const LIGHTNING_KEY = {
  open: "wallet.lightning.opState.open",
  paid: "wallet.lightning.opState.paid",
  expired: "wallet.lightning.opState.expired",
  sending: "wallet.lightning.opState.sending",
  pending: "wallet.lightning.opState.pending",
  failed: "wallet.lightning.opState.failed",
  unknown: "wallet.lightning.opState.unknown",
} as const;

export const lightningStateLabel = (t: Translate, state: string): string =>
  state in LIGHTNING_KEY ? t(LIGHTNING_KEY[state as keyof typeof LIGHTNING_KEY]) : state;

/**
 * A test chain's own name, where the network tag ("Test money") does not say which chain it is. None for Bitcoin,
 * Ethereum and the test mints: the tag says all there is. Names of chains are not translated.
 */
const CHAIN_NAME: Partial<Record<string, string>> = { signet: "Signet", testnet: "Testnet", mutinynet: "Mutinynet", regtest: "Regtest", sepolia: "Sepolia", "evm-local": "Local EVM" };

/** How a payment's way of paying reads next to its amount: "Cashu", "Ark · Regtest", "Bitcoin on-chain · Signet", "USDT · Sepolia". */
export function railLine(t: Translate, method: string, network: string): string {
  const rail = RAIL_NAME[method] ?? (method === "bitcoin" ? t("payments.bubble.bitcoinOnchain") : method);
  const chain = CHAIN_NAME[network];
  return chain ? `${rail} · ${chain}` : rail;
}
const RAIL_NAME: Partial<Record<string, string>> = { cashu: "Cashu", lightning: "Lightning", arkade: "Ark", bark: "Bark", spark: "Spark", fedimint: "Fedimint", usdt: "USDT" };

/**
 * Whether a payment or a request moves test money. Test sats are worth nothing, and wherever the payment shows it says
 * so: a contact must not pass them off as money, nor real money as test sats. A target's chain says it; else the payment
 * says its network; one from before networks carries it (a test mint, an invoice's chain). Fedimint: the network of the federation it names, when we joined it.
 */
export function paymentIsTest(payment: ChatPayment, state: WalletState | null | undefined): boolean {
  // A target's chain first: a Bitcoin address is real money whatever the record says.
  const method = payment.target?.method;
  if (method === "arkade" || method === "bark" || method === "bitcoin" || method === "fedimint" || method === "spark") return payment.target!.network !== "bitcoin";
  if (payment.network) return payment.network === "testnet";
  const fedimint = payment.federation ?? payment.federations?.[0];
  if (fedimint) {
    const networks = state?.networks;
    const federation = [...(networks?.mainnet.fedimint?.federations ?? []), ...(networks?.testnet.fedimint?.federations ?? []), ...(state?.fedimint?.federations ?? [])].find((f) => f.id === fedimint);
    return !!federation?.network && federation.network !== "bitcoin";
  }
  if (method === "cashu") return payment.target!.network === "cashu-test";
  if (method === "usdt") return payment.target!.network !== "ethereum";
  if (payment.mint) return isWorthlessMint(payment.mint);
  if (payment.mints?.length) return payment.mints.every(isWorthlessMint);
  // A request with only an invoice: its chain says (test mints use lnbc, but they come with their mints).
  return !!payment.invoice && (decodeBolt11(payment.invoice)?.network ?? "bitcoin") !== "bitcoin";
}

/** The network of a payment's money, as its bubble says it (paymentIsTest). */
export const paymentNetwork = (payment: ChatPayment, state: WalletState | null | undefined): WalletNetwork =>
  paymentIsTest(payment, state) ? "testnet" : "mainnet";

/** What a payment's bubble is titled: who sent or asked whom. */
export const paymentTitle = (t: Translate, payment: Pick<ChatPayment, "kind" | "direction">): string =>
  t(payment.kind === "request" ? (payment.direction === "out" ? "payments.bubble.title.youRequested" : "payments.bubble.title.requests") : payment.direction === "out" ? "payments.bubble.title.youSent" : "payments.bubble.title.sentYou");

/**
 * A payment or a request as one line, the chat list's for a chat whose last message it is: "⚡ You requested 1,234 test
 * sats", in the app's language. The line the engine keeps with the message is English, for the CLI and older apps.
 */
export function paymentLine(t: Translate, payment: ChatPayment, state: WalletState | null | undefined): string {
  const amount = payment.target?.method === "usdt"
    ? `${formatTokenAmount(payment.amount, payment.target.decimals, t.language)} ${payment.target.asset}`
    : t("wallet.cards.amount", { amount: formatAmount(payment.amount, t.language), unit: satsIn(t, paymentIsTest(payment, state) ? "testnet" : "mainnet") });
  return t("chat.preview.payment", { what: paymentTitle(t, payment), amount });
}

/**
 * Where a payment or a request stands, as its bubble's state line says it: "Paid", "Taken back · <why>", "Lightning
 * payment pending…". Empty for a request taken back with nothing to say (its bubble shows no state then). `network`:
 * the payment's (paymentIsTest), for the sats its error names.
 */
export function paymentStateLine(t: Translate, payment: ChatPayment, expired = false, network?: WalletNetwork): string {
  const outgoing = payment.direction === "out";
  // An expired request says so and what is left to do; its old error is no longer the news.
  if (expired) return `${t("payments.bubble.state.request.expired")} · ${t(outgoing ? "payments.bubble.expiredNext.mine" : "payments.bubble.expiredNext.theirs")}`;
  const label = payment.lightningPending && payment.state === "pending" ? t("payments.bubble.state.lightningPending")
    : payment.kind === "payment" && payment.state === "pending" && payment.target?.method === "bitcoin" ? t("payments.bubble.state.waitingConfirmation")
    // One the contact sent: their part is done, what is left is this wallet's own check of it.
    : payment.kind === "payment" && payment.state === "pending" && !outgoing ? t("payments.bubble.state.checking")
    : payment.closed ? t("payments.bubble.state.closed")
    : payment.kind === "payment" ? t(`payments.bubble.state.payment.${payment.state}`)
    : payment.state === "reclaimed" ? "" : t(`payments.bubble.state.request.${payment.state}`);
  return payment.error && payment.state !== "settled" ? `${label} · ${problemLine(payment.error, t, "generic", network)}` : label;
}

/** How much a group's payment note is for: "21 test sats", "1.5 USDT". */
export const groupPayAmount = (note: GroupPayNote, t: Translate): string => note.decimals
  ? `${formatTokenAmount(note.amount, note.decimals, t.language)} ${note.unit === "testusdt" ? t("payments.group.testUsdt") : "USDT"}`
  : `${formatAmount(Number(note.amount), t.language)} ${satsIn(t, note.test ? "testnet" : "mainnet", Number(note.amount))}`;

/**
 * A group's payment note read out as it changes (MessageAnnouncer): who pays whom, how much, and where it stands now.
 * `mine`: every key I held in the group (`groupPayTitle`).
 */
export const groupPayNoteLine = (note: GroupPayNote, group: GroupView, t: Translate, mine?: ReadonlySet<string>): string =>
  `${groupPayTitle(note, group, t, mine)} · ${groupPayAmount(note, t)} · ${groupPayStatus(note, group, t, mine).text}`;

/**
 * The English line the app keeps with a payment's message (Chat.tsx, the engine's payments.ts): "⚡ 1,000 sats",
 * "⚡ Requested 1,000 test sats", "Requested 2100 test sats on Ark", "Requested 1.5 TEST-USDT". Lines written before
 * the amount was always "en-US" carry the device's digits (any script: ২১,০০০, ၂၁,၀၀၀) and grouping (Safari's Swiss ’).
 */
const STORED_LINE = /^(?:⚡ )?(Requested )?(\p{Nd}[\p{Nd}.,'’٫٬\s]*?) (test sats|sats|[A-Z][A-Z0-9-]*)(?: on (?:Ark|Bark|Fedimint|Spark)| on-chain| from the group)?$/u;
const DIGIT = /^\p{Nd}$/u;
/** A token amount as the engine writes it (`formatPaymentAmount`): Latin digits, a point, no grouping. */
const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;
/** A decimal digit's value: Unicode keeps each script's digits as a run of ten from 0, runs side by side. */
function digitValue(digit: string): number {
  const code = digit.codePointAt(0)!;
  let first = code;
  while (DIGIT.test(String.fromCodePoint(first - 1))) first--;
  return (code - first) % 10;
}
/** A whole number of sats as written there, whatever its digits and grouping marks. */
const satsWritten = (number: string) => Number([...number].filter((c) => DIGIT.test(c)).map(digitValue).join(""));

/**
 * A payment's stored line said as `paymentLine` says it, for when the wallet does not know the payment (not loaded yet,
 * or its record is gone): `mine` is who sent the message. A line the app did not write this way stays as it is.
 */
export function storedPaymentLine(t: Translate, text: string, mine: boolean): string {
  const direction = mine ? "out" : "in";
  if (text === "Token payment request") return `⚡ ${paymentTitle(t, { kind: "request", direction })}`;
  const line = STORED_LINE.exec(text);
  if (!line) return text;
  const [, requested, number, unit] = line;
  const what = paymentTitle(t, { kind: requested ? "request" : "payment", direction });
  const amount = unit === "sats" || unit === "test sats"
    ? t("wallet.cards.amount", { amount: formatAmount(satsWritten(number), t.language), unit: satsIn(t, unit === "sats" ? "mainnet" : "testnet") })
    : `${PLAIN_DECIMAL.test(number) ? formatDecimal(number, t.language) : number} ${unit}`;
  return t("chat.preview.payment", { what, amount });
}
