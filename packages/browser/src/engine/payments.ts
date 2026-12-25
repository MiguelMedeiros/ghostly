import type { UsdtWallet } from "./paymentAdapters/usdtWallet";
import { EngineError, RateWindow, WALLET_NETWORKS, assertTokenUnits, decodeBolt11, engineError, formatPaymentAmount, fromBase64Url, hasVisible, sparkInvoiceDetails, stripHidden, validatePaymentTarget, walletNetworkOf, type SparkNetwork, type PaymentMethodName, type PaymentReview, type PaymentTarget, type WalletNetwork } from "@ghostly/core";
import { eachNetwork, perNetwork, type PerNetwork } from "./paymentAdapters/perNetwork";
import { assertConfirmedReal, crossNetwork, paymentNetwork } from "./paymentAdapters/walletInstances";
import { paymentAlias, paymentWireId } from "../shared/paymentIds";
import { networkLabel } from "./paymentAdapters/modeGate";
import type { ArkWallet } from "./paymentAdapters/arkWallet";
import type { BarkWallet } from "./paymentAdapters/barkWallet";
import type { BarkAdapter, BarkReceipts } from "./paymentAdapters/bark";
import type { FedimintWallet } from "./paymentAdapters/fedimintWallet";
import {
  ENDPOINT,
  cashuRequestPayload,
  fedimintRequestPayload,
  findEndpoint,
  parseCashuRequestPayload,
  parseFedimintRequestPayload,
  randomBytes,
  toBase64Url,
  type GhostLink,
  type Payment,
  type PaymentAsk,
  type PaymentRequest,
  type PaymentResult,
} from "@ghostly/core";
import { STORES, store, wrap, committed } from "../shared/idb";
import { digestHex } from "./messageDetails";
import { isWorthlessMint, mintNetwork } from "../shared/mints";
import { refusedRow } from "../shared/refusals";
import { openRow, openRows, sealRow } from "./sealedRows";
import type { PaymentView, PendingMelt, PendingSwap, StoredMessage, StoredPayment, StoredQuote } from "../shared/types";
import { SwapUnsettledError, assertAmount, type CashuWallet } from "./wallet";
import { AskBackoff } from "./askBackoff";
import { INVOICE_PACE } from "./invoicePace";

/**
 * Payments in a chat. The protocol only carries requests, ecash and receipts
 * between the two peers; the wallet does the paying. Every outgoing token is
 * kept until the peer confirms it, so ecash a contact never redeemed can be
 * taken back.
 */
const UNIT = "sat";
/** A contact's requests in one chat: the new ones taken per minute, and how many may wait to be paid. */
const REQUESTS_PER_MINUTE = 20;
const OPEN_REQUESTS = 50;
/**
 * A contact's ecash in one chat (Cashu and Fedimint `pay` frames): the new ones taken per minute. Each asks the mint
 * (under its lock, which this side's own payments there wait on) or the federation. One past it is refused unredeemed,
 * so the contact takes it back and can send it again a minute later.
 */
const PAYMENTS_PER_MINUTE = 10;
const PAYMENTS_BUSY = "Too many payments at once: send it again in a minute";
/** Refusal lines one chat gets in an hour; past it the contact is still told, and the chat stays as it is. */
const REFUSAL_LINES_PER_HOUR = 5;

/** The longest reason of a contact's kept: no wallet's reason is longer, and the app reads none past it (errorText `readable`). */
const CONTACT_REASON_MAX = 120;
/** An address in a reason: a link or URI ("https://…", "lightning:…"), a "www.", a host ("evil.example/…", any dot). */
const ADDRESS = /[a-z][a-z0-9+.-]*:(?:\/\/|[a-z0-9])|\bwww[.．。｡]|[\p{L}\p{N}-][.．。｡]\p{L}{2,}/iu;
/** The one reason of a wallet's that names a host: our own ecash's mint, which the contact does not take (wallet.ts). */
const MINT_REFUSED = /^Ecash from [a-z0-9-]+(?:\.[a-z0-9-]+)+ is not accepted$/i;

/**
 * A contact's reason for a payment result (`pay-res` `err`), as this app keeps it; undefined for the app's own words.
 * It is said after the app's words in the payment's state line and its chat line, so it gets a display text's check:
 * invisible and direction characters out, and nothing that names an address (but a mint's host in `MINT_REFUSED`) or
 * is longer than a wallet's reason.
 */
export function contactReason(error: string | undefined): string | undefined {
  if (!error) return undefined;
  const reason = stripHidden(error.replace(/\s+/g, " ")).replace(/ {2,}/g, " ").trim();
  return hasVisible(reason) && reason.length <= CONTACT_REASON_MAX && (MINT_REFUSED.test(reason) || !ADDRESS.test(reason)) ? reason : undefined;
}

/**
 * "I paid your invoice" (`sayInvoicePaid`) that has not reached the contact's app yet, kept in `STORES.settings` under
 * `INVOICE_CLAIMS_KEY` until it does: said again each time the chat is up (`replay`). `pending`: the payment had not
 * settled, so nothing is said until it does (`onLightningResolved`). Kept until a minute after the invoice expires,
 * when the payee's wallet lets go of a held invoice anyway.
 */
/** On-chain requests answered to asks, in an hour, across every chat (`onPaymentAsk`): each hands out an address. */
export const ASKED_ONCHAIN_PER_HOUR = 10;
interface InvoiceClaim { linkId: string; invoice: string; pending?: boolean; expiresAt: number }
const INVOICE_CLAIMS_KEY = "invoicePaidClaims";
const sameClaim = (a: InvoiceClaim, b: InvoiceClaim) => a.linkId === b.linkId && a.invoice.toLowerCase() === b.invoice.toLowerCase();

/**
 * What the desk needs of a link: a chat's or an edge's GhostLink, or a member of a community group reached
 * through the group (see communityPay.ts).
 */
export type PaymentLink = Pick<GhostLink, "isDataLinkOpen" | "paymentEnabled" | "allowsPayment" | "supportsPayments" | "supportsArkPayments" | "supportsUsdtPayments"
  | "supportsBarkPayments" | "supportsBitcoinPayments" | "supportsFedimintPayments" | "supportsSparkPayments" | "requirePaymentSupport" | "sendPaymentRequest" | "sendPaymentAsk" | "sendPayment" | "sendPaymentResult">;

/** What came back to the wallet of ecash taken back, and what the mint kept of it for taking it in. */
export interface Reclaimed { amount: number; fee: number }
const satsWord = (n: number) => `${n} sat${n === 1 ? "" : "s"}`;
/**
 * A refused send's review, once its ecash came back: why, and exactly what came back. Taking ecash back is a swap at
 * the mint, which can keep a fee: "The sats came back" said nothing of it. Without `back` (Fedimint, or not known),
 * the plain sentence.
 */
export const refusedLine = (reason: string, back?: Reclaimed): string => {
  const why = `Refused: ${reason.replace(/\.+$/, "")}.`;
  if (!back) return `${why} The sats came back.`;
  return back.fee > 0 ? `${why} ${satsWord(back.amount)} came back; the mint kept ${back.fee} as its fee.` : `${why} All ${satsWord(back.amount)} came back.`;
};

export interface PaymentDeskHost {
  getLink(linkId: string): PaymentLink | null;
  storeMessage(message: StoredMessage): Promise<void>;
  onChange(): void;
  /**
   * Store-and-forward (WISP 404): the ways of paying a request may name while the contact is away and
   * this device can hold it for them (null when it cannot), and holding the request itself.
   */
  heldPaymentMethods?(linkId: string): PaymentMethodName[] | null;
  /**
   * The chat is not live and nothing holds a request: the ways of paying a request may name that waits here
   * and goes when the chat is live ("Sends when live", WISP 400), or null when a request cannot wait.
   */
  waitingPaymentMethods?(linkId: string): PaymentMethodName[] | null;
  holdRequest?(linkId: string, request: PaymentRequest, messageId: string): Promise<void>;
  onReviewedPaymentResult?(id:string):Promise<void>;
  /** The group an edge link belongs to (WISP 902), for requests to a whole group. */
  groupOf?(linkId: string): string | undefined;
  /** The edge links of a group, to its other members, that exist. */
  groupLinks?(groupId: string): string[];
  /**
   * A reviewed send the contact refused, whose ecash came back: its review is closed as failed. `back`: what came back
   * to the wallet and what the mint kept for taking it in, when the wallet knows (Cashu).
   */
  onReviewedPaymentRefused?(id:string,reason:string,back?:Reclaimed):Promise<void>;
  /** The network of a request or a send that names none (a caller from before wallets had their own). Default: Mainnet. */
  defaultNetwork?(): WalletNetwork;
  /** This chat takes this way of paying on this network (its Accept side). Absent: every network. */
  acceptsNetwork?(linkId: string, method: PaymentMethodName, network: WalletNetwork): boolean;
}

/**
 * Lightning as the desk needs it: the invoice a request carries, and paying a contact's invoice. The
 * engine hands it the active Lightning source; alone (tests), the desk uses the Cashu mints directly.
 */
export interface DeskLightning {
  /** `card`: the Lightning card the invoice comes from; absent, the network's default for receiving. */
  createInvoice(amount: number, paymentId: string, card?: string): Promise<{ invoice: string }>;
  /** `mint`: the Cashu mint that will pay, when it is one. `card`: the card that pays; absent, the default one. */
  quote(invoice: string, card?: string): Promise<{ quote: string; mint?: string; amount: number; feeReserve: number }>;
  /** True once paid, false while pending. Throws only when the sats did not go out. */
  pay(quote: { quote: string; mint?: string }, note: string, paymentId: string): Promise<boolean>;
  /**
   * Asks the source (and the mints) about this invoice of ours now, and no other: a contact said it paid its request.
   * `named`: the contact named this invoice, so one a test mint holds for a payer's word (StoredQuote `held`) is let go.
   */
  check?(invoice: string, named: boolean): Promise<void>;
  /**
   * What the source wrote down of the Lightning payments of a contact's request (written before the source is asked to
   * spend, so one cut off by a restart is there): "pending" while one has not ended (settled and reported later,
   * `onLightningResolved`), "paid" once one went through, undefined when none left the wallet. Absent: the source keeps
   * no such record (the mints alone: a finished melt leaves none), and a request left pending stays so.
   */
  interrupted?(paymentId: string): Promise<"pending" | "paid" | undefined>;
}
export const mintLightning = (wallet: CashuWallet, network?: WalletNetwork): DeskLightning => ({
  createInvoice: (amount, paymentId) => wallet.receiveLightning(amount, paymentId, network),
  quote: (invoice) => wallet.quoteInvoice(invoice, network),
  pay: (quote, note, paymentId) => wallet.payQuote(quote.quote, quote.mint!, note, paymentId),
});

const newId = () => toBase64Url(randomBytes(12));

/** Whole sats only: that is all ecash in `sat` can represent. */
function parseSats(value: string, asset: string): number | null {
  if (asset !== UNIT || !/^[1-9]\d{0,8}$/.test(value)) return null;
  return Number(value);
}

/**
 * On-chain Bitcoin as the desk needs it (the engine's BitcoinService, through the active on-chain source).
 */
export interface DeskBitcoin {
  /** Where to be paid: a fresh address of the active source, as a request carries it. */
  requestTarget(): Promise<PaymentTarget>;
  /**
   * A transaction of the active source that pays this target at least `amount`, and is none of `claimed`.
   * Undefined while there is none. The contact's txid is never asked: it proves nothing.
   */
  received(target: PaymentTarget, amount: number, claimed: ReadonlySet<string>): Promise<{ txid: string; confirmations: number } | undefined>;
}

/** Spark as the desk needs it (the engine's SparkWallet): an invoice per request, and the wallet's own receives. */
export interface DeskSpark {
  /** Open (connected) now: requests can be made and receipts looked up. */
  ready(): boolean;
  /** Where to be paid for one request: a Spark invoice of this amount, made for it. */
  requestTarget(amount: number, memo?: string): Promise<PaymentTarget>;
  /** A completed receive on this request's invoice of at least `amount`, and none of `claimed`: its transfer id. */
  received(target: PaymentTarget, amount: number, since: number, claimed: ReadonlySet<string>): Promise<string | undefined>;
  /** Asks Spark for what arrived. */
  sync(): Promise<void>;
}

/**
 * Paying in ecash failed before any token existed, so nothing reached the contact and Lightning is safe to try. The
 * wallet's `engineCode` and `values` stay on it: a host reads why by them (the CLI's `refused`, the app's words).
 */
class NoEcashError extends Error {
  declare readonly engineCode?: unknown;
  declare readonly values?: unknown;
  /** The mint took the split and has not answered: the sats it set aside come back once it does (`SwapUnsettledError`). */
  readonly unsettled: boolean;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.unsettled = cause instanceof SwapUnsettledError;
    const { engineCode, values } = (cause ?? {}) as { engineCode?: unknown; values?: unknown };
    if (engineCode !== undefined) Object.assign(this, { engineCode });
    if (values !== undefined) Object.assign(this, { values });
  }
}

const arkSats=(network:string)=>network==="bitcoin"?"sats":"test sats";
/** The English line kept with a payment message (the CLI and older apps show it): test sats say so. */
const satsOn=(network:WalletNetwork)=>network==="testnet"?"test sats":"sats";
/** An amount in that line, "21,000" whatever digits the device's own language writes numbers with. */
const englishAmount=(amount:number)=>amount.toLocaleString("en-US");
/** The sender's chat line of ecash sent in a chat, from its record: one id, whether written as it goes or on a later start. */
const ecashLine=(payment:StoredPayment):StoredMessage=>({linkId:payment.linkId,id:`me_${payment.createdAt}`,text:`⚡ ${englishAmount(payment.amount)} ${satsOn(paymentNetwork(payment))}`,
  sender:"me",timestamp:payment.createdAt,via:"datalink",paymentId:payment.id});
type AskMethod = "arkade" | "usdt" | "bark" | "bitcoin" | "spark" | "fedimint";
const ENDPOINT_OF: Record<Exclude<AskMethod, "usdt" | "fedimint">, string> = { arkade: ENDPOINT.arkade, bark: ENDPOINT.bark, bitcoin: ENDPOINT.bitcoin, spark: ENDPOINT.spark };
/**
 * Every USDT request carries the wallet's one address: a transfer to it says which request it pays only by its amount.
 * So each asks for a little more than typed, 1 to USDT_TAG_SPAN-1 base units (under a thousandth of a USDT), an amount
 * no other open request of that network asks for; a transfer settles only the request of its exact amount.
 */
const USDT_TAG_SPAN = 1000;
const USDT_TX_USED = "This transaction already paid another request";
/** A `pay` frame that carries no receipt, only "I paid this from another wallet: look now". */
const CHECK_PAYLOAD = JSON.stringify({ check: true });
const isCheck = (payload: string) => { try { return JSON.parse(payload)?.check === true; } catch { return false; } };
const RAIL_NAME: Record<AskMethod, string> = { arkade: "Ark", usdt: "USDT", bark: "Bark", bitcoin: "on-chain Bitcoin", fedimint: "Fedimint", spark: "Spark" };
const METHOD_NAME: Record<PaymentMethodName, string> = { cashu: "Cashu", lightning: "Lightning", arkade: "Ark", usdt: "USDT", bark: "Bark", bitcoin: "on-chain Bitcoin", fedimint: "Fedimint", spark: "Spark" };
/** Both sides allow this way of paying on the open data link. */
const allows = (link: PaymentLink, method: AskMethod) => method === "arkade" ? link.supportsArkPayments : method === "bark" ? link.supportsBarkPayments : method === "bitcoin" ? link.supportsBitcoinPayments : method === "fedimint" ? link.supportsFedimintPayments : method === "spark" ? link.supportsSparkPayments : link.supportsUsdtPayments;
/** Federation ecash is counted in msats; a chat counts whole sats. */
const fedimintSats = (msats: number) => Math.floor(msats / 1000);
/**
 * The bytes of notes as the Fedimint client reads them (OOBNotes::from_str), whitespace already dropped: base32hex
 * after a `fedimint` prefix in any case (least significant bits first, a short last group dropped), else URL-safe
 * or standard base64. Undefined: no such text.
 */
function oobNotesBytes(text: string): Uint8Array | undefined {
  const lower = text.toLowerCase();
  if (lower.startsWith("fedimint")) {
    const out: number[] = [];
    let buffer = 0, bits = 0;
    for (const ch of lower.slice(8)) {
      const value = "0123456789abcdefghijklmnopqrstuv".indexOf(ch);
      if (value < 0) { out.length = 0; bits = -1; break; }
      buffer |= value << bits; bits += 5;
      while (bits >= 8) { out.push(buffer & 0xff); buffer >>>= 8; bits -= 8; }
    }
    if (bits >= 0) return Uint8Array.from(out);
  }
  try { return fromBase64Url(text.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")); } catch { return undefined; }
}
/** A BigSize number (Fedimint's consensus integer) at `at`, and where what follows it starts. */
function bigSize(bytes: Uint8Array, at: number): [number, number] {
  const first = bytes[at];
  const width = first === 0xfd ? 2 : first === 0xfe ? 4 : first === 0xff ? 8 : 0;
  if (first === undefined || at + 1 + width > bytes.length) throw new Error("short");
  let value = width ? 0 : first;
  for (let i = 1; i <= width; i++) value = value * 256 + bytes[at + i]!;
  return [value, at + 1 + width];
}
/**
 * The signatures of the notes the federation redeems, sorted, each once: OOBNotes are a list of parts (tag, length,
 * bytes) and the client takes the first Notes part (tag 0: tiers of amount, count, then 48-byte signature and 32-byte
 * key per note). Undefined: the bytes are no OOBNotes.
 */
function oobNoteSignatures(bytes: Uint8Array): string[] | undefined {
  try {
    let [parts, at] = bigSize(bytes, 0);
    let signatures: string[] | undefined;
    for (; parts > 0; parts--) {
      const [tag, sized] = bigSize(bytes, at);
      const [length, start] = bigSize(bytes, sized);
      const end = start + length;
      if (end > bytes.length) return undefined;
      if (tag === 0 && !signatures) {
        const found = new Set<string>();
        const part = bytes.subarray(0, end);
        let [tiers, i] = bigSize(part, start);
        for (; tiers > 0; tiers--) {
          let count: number;
          [, i] = bigSize(part, i);
          [count, i] = bigSize(part, i);
          if (i + count * 80 > end) return undefined;
          for (; count > 0; count--, i += 80) found.add(hexOf(bytes.subarray(i, i + 48)));
        }
        if (i !== end || !found.size) return undefined;
        signatures = [...found].sort();
      }
      at = end;
    }
    return at === bytes.length ? signatures : undefined;
  } catch { return undefined; }
}
const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/**
 * Which notes these are, whatever the encoding: the digest of the signatures of the notes the federation redeems, so
 * reordered or repeated parts, an unknown part, notes reordered in a tier and base32 or base64 spellings all give the
 * same one. Text that is no OOBNotes is digested as `fedimintBytesDigest` does.
 */
export function fedimintNotesDigest(notes: string): string {
  const text = notes.replace(/\s+/g, "");
  const bytes = oobNotesBytes(text);
  const signatures = bytes && oobNoteSignatures(bytes);
  return signatures ? digestHex(`fedimint-notes:${signatures.join(",")}`) : fedimintBytesDigest(notes);
}
/** What earlier versions wrote down for notes: the digest of their base64 bytes, or of the text without its whitespace. */
function fedimintBytesDigest(notes: string): string {
  const text = notes.replace(/\s+/g, "");
  try { return digestHex(toBase64Url(fromBase64Url(text.replace(/=+$/, "")))); } catch { return digestHex(text); }
}
/** A wallet for both networks (tests, older callers), or one per network. */
type Each<T extends object> = T | PerNetwork<T>;
/** The distinct wallets of a per-network set (one object may stand for both). */
/** A federation's wallet network; one whose network is not known holds test sats (never read as real money). */
const fedimintNetwork = (network: string | undefined): WalletNetwork => network === "bitcoin" ? "mainnet" : "testnet";
const distinct = <T>(each: PerNetwork<T>): T[] => [...new Set(WALLET_NETWORKS.map((n) => each[n]))];
/**
 * Every payment this device keeps, with the copy of them the pages get. The copy is made again only after a payment
 * changed: a state about anything else (typing, a file's progress) carries the one already made. In it, each payment
 * that did not change keeps its view object: the extension's port sends a page only the views that are not the ones it
 * sent last (`copyingSink`), and one status flip sent all 5,000 payments again (1.6 MB per page).
 */
class PaymentBook extends Map<string, StoredPayment> {
  private shown: Record<string, PaymentView> | null = null;
  private readonly viewOf = new Map<string, PaymentView>();
  override set(id: string, payment: StoredPayment): this { this.shown = null; this.viewOf.delete(id); return super.set(id, payment); }
  override delete(id: string): boolean { this.shown = null; this.viewOf.delete(id); return super.delete(id); }
  override clear(): void { this.shown = null; this.viewOf.clear(); super.clear(); }
  views(): Record<string, PaymentView> {
    // The token is money: it stays with the peer and never reaches a page.
    const made = (id: string, { token: _token, ...view }: StoredPayment): PaymentView => {
      this.viewOf.set(id, view);
      return view;
    };
    return this.shown ??= Object.fromEntries([...this].map(([id, payment]) => [id, this.viewOf.get(id) ?? made(id, payment)]));
  }
}
/** How many looks at the wallet's invoices a chat's "I paid your invoice" frames make every 3 s (`receiveInvoicePaid`). */
export const INVOICE_LOOKS_PER_CHAT = 5;
/**
 * How often a contact's "I paid it from another wallet" makes an on-chain, Ark, Bark or Spark wallet look
 * (`receiveCheck`): no more often than the wallet's own refresh, which runs the same look.
 */
export const RAIL_LOOK_MS = 10_000;
/**
 * Whether `at` was less than `ms` ago, for the desk's paces. A time later than now (the device clock went back) is long
 * ago: otherwise a pace stays shut for as long as the clock went back.
 */
const within = (now: number, at: number | undefined, ms: number): boolean => at !== undefined && at <= now && now - at < ms;
/**
 * How long a receipt of ours (an on-chain, Ark, Bark, Spark or USDT payment already made) the payee has not confirmed
 * goes again at every reconnect (`receiptOwed`): a week. After that, once per run of the app.
 */
export const RECEIPT_FRESH_MS = 7 * 86_400_000;
/** What a contact reads about a request of ours closed for good (`close`), when it closes and each time their chat opens again. */
const CLOSED_TOLD = "your contact removed the wallet it was paid to";
/**
 * How often a wallet's own refresh asks about an open Ark, Bark or Spark request (at its server's indexer, after a sync
 * with its server or Spark's operators) or a contact's pending Ark or USDT receipt (at the server or the chain) that
 * has no answer yet (`AskBackoff`): at the wallet's pace while the request is new (`INVOICE_PACE.fastForMs`) or the
 * transaction is seen confirming, then twice as late after each ask with nothing, up to `RECEIPT_ASK_CAP_MS`. Asked at
 * every refresh, 5 open Ark requests cost 30 indexer reads a minute, one open Bark or Spark request a server sync every
 * 10 s, and a receipt whose transaction never lands 3 RPC calls every 8 s, for as long as the app ran.
 * A refresh that read new money asks about every one at once, as do a contact's receipt or check and a wallet's removal,
 * so money that lands late, an expired request's included, is still seen.
 */
export const ARK_ASK_MS = 10_000;
export const BARK_ASK_MS = 10_000;
export const SPARK_ASK_MS = 10_000;
export const USDT_ASK_MS = 8_000;
export const RECEIPT_ASK_CAP_MS = INVOICE_PACE.missedCapMs;

export class PaymentDesk {
  private readonly payments = new PaymentBook();
  private readonly paying = new Map<string, Promise<void>>();
  private readonly receiving = new Map<string, Promise<void>>();
  private readonly reclaims = new Map<string, Promise<Reclaimed | undefined>>();
  /** Receipts older than `RECEIPT_FRESH_MS` said again in this run of the app, by payment id (`receiptOwed`). */
  private readonly receiptsSaid = new Set<string>();
  /**
   * Reviewed Cashu payments whose token went out in this run, by id: `replay` sends it again whenever the link opens
   * again, so reconciling one does not (`resendCashu`).
   */
  private readonly cashuSent = new Set<string>();
  private checkingArk=false;
  private checkingUsdt=false;
  /** Open Ark requests (by request id) and pending Ark receipts (by payment id) asked with nothing found yet. */
  private readonly arkAsk=new AskBackoff(ARK_ASK_MS,RECEIPT_ASK_CAP_MS);
  /** Pending USDT receipts (by payment id) whose transaction the chain does not show settled yet. */
  private readonly usdtAsk=new AskBackoff(USDT_ASK_MS,RECEIPT_ASK_CAP_MS);
  private checkingBark=false;
  /** Open Bark requests (by request id) asked with nothing found yet. */
  private readonly barkAsk=new AskBackoff(BARK_ASK_MS,RECEIPT_ASK_CAP_MS);
  private checkingBitcoin=false;
  private readonly redeeming = new Map<string, Promise<void>>();
  private checkingSpark=false;
  /** Open Spark requests (by request id) asked with nothing found yet. */
  private readonly sparkAsk=new AskBackoff(SPARK_ASK_MS,RECEIPT_ASK_CAP_MS);

  /** Each network's wallets: a request, a payment and a receipt all go through the wallet of their own network. */
  private readonly ark?: PerNetwork<ArkWallet>;
  private readonly usdt?: PerNetwork<UsdtWallet>;
  private readonly bark?: PerNetwork<BarkWallet>;
  private readonly lightning: PerNetwork<DeskLightning>;
  private readonly bitcoin?: PerNetwork<DeskBitcoin>;
  private readonly fedimint?: PerNetwork<FedimintWallet>;
  private readonly spark?: PerNetwork<DeskSpark>;

  constructor(
    private readonly wallet: CashuWallet,
    private readonly host: PaymentDeskHost,
    ark?: Each<ArkWallet>,
    usdt?: Each<UsdtWallet>,
    bark?: Each<BarkWallet>,
    lightning?: Each<DeskLightning>,
    bitcoin?: Each<DeskBitcoin>,
    fedimint?: Each<FedimintWallet>,
    spark?: Each<DeskSpark>,
  ) {
    this.ark = ark && eachNetwork(ark); this.usdt = usdt && eachNetwork(usdt); this.bark = bark && eachNetwork(bark);
    this.lightning = lightning ? eachNetwork(lightning) : perNetwork((network) => mintLightning(wallet, network));
    this.bitcoin = bitcoin && eachNetwork(bitcoin); this.fedimint = fedimint && eachNetwork(fedimint); this.spark = spark && eachNetwork(spark);
  }

  private defaultNetwork(): WalletNetwork { return this.host.defaultNetwork?.() ?? "mainnet"; }
  /** This chat takes the method on the network (its Accept side). */
  private accepts(linkId: string, method: PaymentMethodName, network: WalletNetwork): boolean { return this.host.acceptsNetwork?.(linkId, method, network) ?? true; }
  /**
   * The contact has a wallet of that network for the method, as it said on the open session; an older contact says
   * nothing, and may. With no session open its last word is old (it may have made a wallet since): it may too.
   */
  private meets(link: PaymentLink, method: PaymentMethodName, network: WalletNetwork): boolean {
    if (!link.isDataLinkOpen) return true;
    const theirs = (link as Partial<Pick<GhostLink, "peerPaymentNetworks">>).peerPaymentNetworks?.(method);
    return !theirs || theirs.includes(network);
  }
  /** Why a way of paying cannot be used with this contact on this network, or undefined when it can. */
  private offNetwork(linkId: string, link: PaymentLink, method: PaymentMethodName, network: WalletNetwork): string | undefined {
    if (!this.accepts(linkId, method, network)) return `${networkLabel(network)} ${METHOD_NAME[method]} is off in this chat`;
    if (!this.meets(link, method, network)) return `Your contact has no ${networkLabel(network)} ${METHOD_NAME[method]} wallet`;
    return undefined;
  }
  /** The Fedimint wallet that joined this federation, whichever network it is on. */
  private fedimintOf(federation: string | undefined): FedimintWallet | undefined {
    return federation && this.fedimint ? distinct(this.fedimint).find((w) => w.federation(federation)) : undefined;
  }

  async start(): Promise<void> {
    const stored = await openRows(STORES.payments, await wrap<StoredPayment[]>((await store(STORES.payments, "readonly")).getAll()));
    for (const payment of stored) this.payments.set(payment.id, payment);
    for (const payment of stored) if (payment.kind === "request" && payment.direction === "in" && payment.lightningPending) await this.settleInterrupted(payment);
    const claims = await wrap<InvoiceClaim[] | undefined>((await store(STORES.settings, "readonly")).get(INVOICE_CLAIMS_KEY));
    this.claims = [...(claims ?? []).filter((c) => !this.claims.some((d) => sameClaim(c, d))), ...this.claims];
  }

  /** Every payment as stored, tokens included: for the engine's own reading, never for a page. */
  records(): StoredPayment[] { return [...this.payments.values()]; }

  /** What the pages see of every payment. The same record until a payment changes: read it, never write to it. */
  views(): Readonly<Record<string, PaymentView>> { return this.payments.views(); }

  async forgetLink(linkId: string): Promise<void> {
    const paymentStore = await store(STORES.payments, "readwrite");
    for (const payment of [...this.payments.values()]) {
      // Ecash the peer has not taken yet is still the user's; keep it reclaimable.
      if (payment.linkId !== linkId || (payment.token && (payment.state === "pending" || payment.state === "failed"))) continue;
      this.payments.delete(payment.id);
      void wrap(paymentStore.delete(payment.id));
    }
    if (this.claims.some((c) => c.linkId === linkId)) void this.keepClaims(this.claims.filter((c) => c.linkId !== linkId));
    this.requestsFrom.delete(linkId);
  }

  // -- what the user does --------------------------------------------------------

  /** `confirmedReal`: the person confirmed a Mainnet send as real money; without it one is refused. */
  async send(params: { linkId: string; amount: number; memo?: string; timestamp: number; network?: WalletNetwork; confirmedReal?: boolean }): Promise<{ paymentId: string }> {
    assertAmount(params.amount);
    const link = this.requireLink(params.linkId);
    // Reach the peer before taking ecash out of the wallet.
    await link.requirePaymentSupport();
    if (!link.allowsPayment("cashu")) throw new Error("Cashu is off in this chat");
    const network = params.network ?? this.defaultNetwork();
    const off = this.offNetwork(params.linkId, link, "cashu", network);
    if (off) throw new Error(off);
    assertConfirmedReal(network, params.confirmedReal);
    const paymentId = await this.sendEcash(link, { linkId: params.linkId, amount: params.amount, memo: params.memo, timestamp: params.timestamp, network });
    return { paymentId };
  }

  /** `rail`: a Cashu request carries only ecash, a Lightning one only an invoice; without it, whatever the chat allows. */
  async request(params: { linkId: string; amount: number; memo?: string; timestamp: number; method?: "cashu" | AskMethod; ask?: string; rail?: "cashu" | "lightning"; network?: WalletNetwork; card?: string }): Promise<{ paymentId: string }> {
    const network = params.network ?? this.defaultNetwork();
    const mine = (label: string) => `You have no ${networkLabel(network)} ${label} wallet: create one in Wallet → New`;
    if(params.method === "usdt")assertTokenUnits(params.amount);else assertAmount(params.amount);
    const link = this.requireLink(params.linkId);
    // A Cashu/Lightning request that can be held for an away contact needs no session; anything else does.
    const held = !link.isDataLinkOpen ? this.host.heldPaymentMethods?.(params.linkId) ?? null : null;
    const waiting = !link.isDataLinkOpen && !held && (!params.method || params.method === "cashu") ? this.host.waitingPaymentMethods?.(params.linkId) ?? null : null;
    if ((!held && !waiting) || (params.method && params.method !== "cashu")) await link.requirePaymentSupport();

    const id = newId();
    const memo = params.memo?.trim().slice(0, 140) || undefined;
    if (params.method && params.method !== "cashu") { const off = this.offNetwork(params.linkId, link, params.method, network); if (off) throw new Error(off); }
    if (params.method === "usdt") {
      if(!link.supportsUsdtPayments || !this.usdt)throw new Error("Both peers need USDT support on a connected data link");
      const usdt=this.usdt[network];
      if(usdt.configured===false)throw new Error(mine("USDT"));
      const target=await usdt.target();
      const unit=target.asset === "USDT" ? "usdt" : "testusdt";
      const amount=this.uniqueUsdtAmount(params.amount,target.network);
      await this.save({id,linkId:params.linkId,kind:"request",direction:"out",amount,unit,memo,state:"pending",createdAt:params.timestamp,target,ask:params.ask,network});
      await this.host.storeMessage({linkId:params.linkId,id:`me_${params.timestamp}`,text:`Requested ${formatPaymentAmount(amount,target.decimals)} ${target.asset}`,sender:"me",timestamp:params.timestamp,via:"datalink",paymentId:id});
      await link.sendPaymentRequest({id,timestamp:params.timestamp,amount:{value:String(amount),asset:unit},memo,endpoints:[[ENDPOINT.usdt,JSON.stringify(target)]],ask:params.ask,network});
      return {paymentId:id};
    }
    if (params.method === "arkade") {
      if (!link.supportsArkPayments || !this.ark) throw new Error("Both peers need the Ark payment capability on a connected data link");
      if (this.ark[network].configured === false) throw new Error(mine("Ark"));
      const target = await this.ark[network].target();
      await this.save({id,linkId:params.linkId,kind:"request",direction:"out",amount:params.amount,unit:UNIT,memo,state:"pending",createdAt:params.timestamp,target,ask:params.ask,network});
      await this.host.storeMessage({linkId:params.linkId,id:`me_${params.timestamp}`,text:`Requested ${params.amount} ${arkSats(target.network)} on Ark`,sender:"me",timestamp:params.timestamp,via:"datalink",paymentId:id});
      await link.sendPaymentRequest({id,timestamp:params.timestamp,amount:{value:String(params.amount),asset:UNIT},memo,endpoints:[[ENDPOINT.arkade,JSON.stringify(target)]],ask:params.ask,network});
      return {paymentId:id};
    }
    if (params.method === "bark") {
      if (!link.supportsBarkPayments || !this.bark) throw new Error("Both peers need Bark on a connected data link");
      if (this.bark[network].configured === false) throw new Error(mine("Bark"));
      // A fresh address for this request only: what arrives on it is what pays it.
      const target = await this.bark[network].target();
      await this.save({id,linkId:params.linkId,kind:"request",direction:"out",amount:params.amount,unit:UNIT,memo,state:"pending",createdAt:params.timestamp,target,ask:params.ask,network});
      await this.host.storeMessage({linkId:params.linkId,id:`me_${params.timestamp}`,text:`Requested ${params.amount} ${arkSats(target.network)} on Bark`,sender:"me",timestamp:params.timestamp,via:"datalink",paymentId:id});
      await link.sendPaymentRequest({id,timestamp:params.timestamp,amount:{value:String(params.amount),asset:UNIT},memo,endpoints:[[ENDPOINT.bark,JSON.stringify(target)]],ask:params.ask,network});
      return {paymentId:id};
    }
    if (params.method === "fedimint") {
      if (!link.supportsFedimintPayments || !this.fedimint) throw new Error("Both peers need Fedimint on a connected data link");
      const fedimint = this.fedimint[network];
      const federations = fedimint.requestFederations();
      if (!federations.length) throw new Error(`Join a federation first (Wallet → New → ${networkLabel(network)} Fedimint)`);
      // A contact in another federation pays the invoice instead: made by one of ours, through its gateway.
      const invoiceFederation = link.allowsPayment("lightning") ? fedimint.invoiceFederation() : undefined;
      const invoice = invoiceFederation ? (await fedimint.createInvoice(invoiceFederation, params.amount, memo ?? "Ghostly request", id)).invoice : undefined;
      const test = fedimint.federation(federations[0])?.network !== "bitcoin";
      await this.save({id,linkId:params.linkId,kind:"request",direction:"out",amount:params.amount,unit:UNIT,memo,state:"pending",createdAt:params.timestamp,federations,invoice,federation:invoiceFederation,ask:params.ask,network});
      await this.host.storeMessage({linkId:params.linkId,id:`me_${params.timestamp}`,text:`Requested ${englishAmount(params.amount)} ${test ? "test sats" : "sats"} on Fedimint`,sender:"me",timestamp:params.timestamp,via:"datalink",paymentId:id});
      await link.sendPaymentRequest({id,timestamp:params.timestamp,amount:{value:String(params.amount),asset:UNIT},memo,ask:params.ask,network,
        endpoints:[[ENDPOINT.fedimint,fedimintRequestPayload(federations)],...(invoice ? [[ENDPOINT.bolt11,invoice] as [string,string]] : [])]});
      return {paymentId:id};
    }
    if (params.method === "spark") {
      if (!link.supportsSparkPayments || !this.spark) throw new Error("Both peers need Spark on a connected data link");
      // A Spark invoice for this request only: what arrives on it is what pays it.
      const target = await this.spark[network].requestTarget(params.amount, memo);
      await this.save({id,linkId:params.linkId,kind:"request",direction:"out",amount:params.amount,unit:UNIT,memo,state:"pending",createdAt:params.timestamp,target,ask:params.ask,network});
      await this.host.storeMessage({linkId:params.linkId,id:`me_${params.timestamp}`,text:`Requested ${params.amount} ${arkSats(target.network)} on Spark`,sender:"me",timestamp:params.timestamp,via:"datalink",paymentId:id});
      await link.sendPaymentRequest({id,timestamp:params.timestamp,amount:{value:String(params.amount),asset:UNIT},memo,endpoints:[[ENDPOINT.spark,JSON.stringify(target)]],ask:params.ask,network});
      return {paymentId:id};
    }
    if (params.method === "bitcoin") {
      if (!link.supportsBitcoinPayments || !this.bitcoin) throw new Error("Both peers need on-chain Bitcoin on a connected data link");
      // A fresh address for this request only: what arrives on it is what pays it.
      const target = await this.bitcoin[network].requestTarget();
      await this.save({id,linkId:params.linkId,kind:"request",direction:"out",amount:params.amount,unit:UNIT,memo,state:"pending",createdAt:params.timestamp,target,ask:params.ask,network});
      await this.host.storeMessage({linkId:params.linkId,id:`me_${params.timestamp}`,text:`Requested ${params.amount} ${arkSats(target.network)} on-chain`,sender:"me",timestamp:params.timestamp,via:"datalink",paymentId:id});
      await link.sendPaymentRequest({id,timestamp:params.timestamp,amount:{value:String(params.amount),asset:UNIT},memo,endpoints:[[ENDPOINT.bitcoin,JSON.stringify(target)]],ask:params.ask,network});
      return {paymentId:id};
    }
    // Each way of paying goes in only if this chat allows it on both sides. While the contact is away and the
    // request can be held for them, "both sides" is what their app allowed at the last session.
    const known = held ?? waiting;
    // And only on this request's network: a way this chat has off there, or the contact has no wallet of, is left out.
    const offHere = { cashu: this.offNetwork(params.linkId, link, "cashu", network), lightning: this.offNetwork(params.linkId, link, "lightning", network) };
    const ecash = params.rail !== "lightning" && !offHere.cashu && (known ? known.includes("cashu") && link.paymentEnabled("cashu") : link.allowsPayment("cashu"));
    const lightning = params.rail !== "cashu" && !offHere.lightning && (known ? known.includes("lightning") && link.paymentEnabled("lightning") : link.allowsPayment("lightning"));
    // Waiting for live, with a way on here: the contact's word at the last session says no (off, or no wallet then).
    const theirsOff = !!waiting && !waiting.includes("cashu") && !waiting.includes("lightning") && (link.paymentEnabled("cashu") || link.paymentEnabled("lightning"));
    if (!ecash && !lightning) throw new Error(params.rail && offHere[params.rail] ? offHere[params.rail]! : params.rail ? `${params.rail === "cashu" ? "Cashu" : "Lightning"} is not allowed by both of you here` : held ? "Your contact allowed neither Cashu nor Lightning in this chat" : offHere.cashu && offHere.lightning ? offHere.cashu : theirsOff ? "Your contact took no Cashu or Lightning last time. Try again once the chat is live" : "Cashu and Lightning are off in this chat");
    const quote = lightning ? await this.lightning[network].createInvoice(params.amount, id, params.card) : undefined;
    // A request is in real sats or in test sats, never both: ecash from a test mint, worth nothing, must
    // never settle a request for real money. Only this network's mints are named.
    const own = (await this.wallet.view(network)).mints.map((m) => m.url);
    const mints = ecash ? own.filter((url) => isWorthlessMint(url) === (network === "testnet")) : [];
    if (!quote && !mints.length) throw new Error(mine("Cashu"));

    await this.save({
      id,
      linkId: params.linkId,
      kind: "request",
      direction: "out",
      amount: params.amount,
      unit: UNIT,
      memo,
      state: "pending",
      createdAt: params.timestamp,
      invoice: quote?.invoice,
      mints,
      network,
    });
    await this.host.storeMessage({
      linkId: params.linkId,
      id: `me_${params.timestamp}`,
      text: `⚡ Requested ${englishAmount(params.amount)} ${network === "testnet" ? "test sats" : "sats"}`,
      sender: "me",
      timestamp: params.timestamp,
      via: held ? "hold" : "datalink",
      ...(held ? { delivery: "sending" as const } : waiting ? { delivery: "waiting" as const, deliveryError: "Sent when you are live." } : {}),
      paymentId: id,
    });
    const request: PaymentRequest = {
      id,
      timestamp: params.timestamp,
      amount: { value: String(params.amount), asset: UNIT },
      memo,
      // Anyone can pay the invoice from any Lightning wallet; a contact on one of these mints can pay in ecash.
      endpoints: [
        ...(quote ? [[ENDPOINT.bolt11, quote.invoice] as [string, string]] : []),
        ...(mints.length ? [[ENDPOINT.cashu, cashuRequestPayload(mints)] as [string, string]] : []),
      ],
      network,
    };
    if (held) await this.host.holdRequest!(params.linkId, request, `me_${params.timestamp}`);
    // A waiting request goes with the replay of pending requests when the session opens.
    else if (!waiting) await link.sendPaymentRequest(request);
    return { paymentId: id };
  }

  /**
   * A request to a whole group (WISP 902 § Payments): one request, on one rail, sent to every member over their
   * edge; the first payment that settles it wins. One rail only, because each enforces "once" by itself: a
   * Lightning invoice can be paid once, and ecash is checked here before it is redeemed (a later token is refused
   * unredeemed, so its payer takes it back). Two rails at once would let an invoice and a token both pay it.
   */
  async requestFromGroup(params: { groupId: string; amount: number; memo?: string; timestamp: number; rail: "cashu" | "lightning"; network?: WalletNetwork; card?: string }): Promise<{ paymentId: string }> {
    assertAmount(params.amount);
    if (params.rail !== "cashu" && params.rail !== "lightning") throw new Error("A request to the group is paid in Cashu or over Lightning");
    const network = params.network ?? this.defaultNetwork();
    const id = newId();
    const memo = params.memo?.trim().slice(0, 140) || undefined;
    const quote = params.rail === "lightning" ? await this.lightning[network].createInvoice(params.amount, id, params.card) : undefined;
    const own = (await this.wallet.view(network)).mints.map((m) => m.url);
    const mints = params.rail === "cashu" ? own.filter((url) => isWorthlessMint(url) === (network === "testnet")) : [];
    if (params.rail === "cashu" && !mints.length) throw new Error(`You have no ${networkLabel(network)} Cashu wallet: create one in Wallet → New`);
    const linkId = `group:${params.groupId}`;
    await this.save({ id, linkId, group: params.groupId, kind: "request", direction: "out", amount: params.amount, unit: UNIT, memo, state: "pending", createdAt: params.timestamp, invoice: quote?.invoice, mints, network });
    await this.host.storeMessage({ linkId, id: `me_${params.timestamp}`, text: `⚡ Requested ${englishAmount(params.amount)} ${satsOn(network)} from the group`, sender: "me", timestamp: params.timestamp, via: "datalink", paymentId: id });
    // Members whose edge is down get it when it opens (replay).
    for (const edge of this.host.groupLinks?.(params.groupId) ?? []) await this.sendGroupRequest(edge, this.payments.get(id)!).catch(() => {});
    return { paymentId: id };
  }

  /** A request to the group, on one member's edge, as long as that member takes its rail. */
  private async sendGroupRequest(linkId: string, request: StoredPayment): Promise<void> {
    const link = this.host.getLink(linkId);
    if (!link?.supportsPayments) return;
    const endpoints: [string, string][] = request.invoice
      ? (link.allowsPayment("lightning") ? [[ENDPOINT.bolt11, request.invoice]] : [])
      : (link.allowsPayment("cashu") && request.mints?.length ? [[ENDPOINT.cashu, cashuRequestPayload(request.mints)]] : []);
    if (!endpoints.length) return;
    await link.sendPaymentRequest({ id: request.id, timestamp: request.createdAt, amount: { value: String(request.amount), asset: UNIT }, memo: request.memo, endpoints, network: paymentNetwork(request) });
  }

  /** This link may pay this request of ours: its own chat, or, for a request to a group, any edge of that group. */
  private owns(request: StoredPayment, linkId: string): boolean {
    return request.linkId === linkId || (!!request.group && this.host.groupOf?.(linkId) === request.group);
  }

  /** The request a contact's payment names, kept only when this link may pay it: ecash naming one of our requests from elsewhere is a plain payment. */
  private paysRequest(requestId: string | undefined, linkId: string): string | undefined {
    const request = requestId ? this.payments.get(requestId) : undefined;
    return request?.kind === "request" && request.direction === "out" && !this.owns(request, linkId) ? undefined : requestId;
  }

  /**
   * Why a token cannot pay a request to the group, checked before anything is redeemed: closed (its wallet removed:
   * nobody paid it, so said as every member's copy reads it), already paid, another member's ecash for it still being
   * redeemed (the mint has not answered), or it would not settle it (too little, a mint the request did not name).
   * Undefined when it can.
   */
  private async refuseForGroup(request: StoredPayment, payment: Payment): Promise<string | undefined> {
    if (request.closed) return CLOSED_TOLD;
    if (request.state !== "pending") return "Already paid by another member of the group";
    if (await this.wallet.redeemingFor?.(request.id)) return "Another member of the group is paying it";
    const token = await this.wallet.inspect?.(payment.endpoint[1]);
    if (token && token.kind === "token" && (token.amount < request.amount || !(request.mints ?? []).includes(token.mint)))
      return "This ecash does not pay the request: the amount or the mint differs";
    return undefined;
  }

  /**
   * Pays a contact's request: ecash when we share a mint with funds, Lightning from any of our mints otherwise.
   * `confirmedReal`: the person confirmed a Mainnet payment as real money; without it one is refused.
   */
  payRequest(params: { linkId: string; paymentId: string; via?: "lightning"; maxFee?: number; network?: WalletNetwork; confirmedReal?: boolean; card?: string }): Promise<void> {
    const key = `${params.linkId}:${params.paymentId}`;
    const running = this.paying.get(key);
    if (running) return running;
    const operation = this.payRequestOnce(params).finally(() => this.paying.delete(key));
    this.paying.set(key, operation);
    return operation;
  }

  private async payRequestOnce(params: { linkId: string; paymentId: string; via?: "lightning"; maxFee?: number; network?: WalletNetwork; confirmedReal?: boolean; card?: string }): Promise<void> {
    const request = this.payments.get(params.paymentId);
    if (!request || request.kind !== "request" || request.direction !== "in" || request.linkId !== params.linkId) {
      throw new Error("Unknown payment request");
    }
    // Paid only by a wallet of the request's own network: a test card never settles a request for real money.
    const network = paymentNetwork(request);
    if (params.network && params.network !== network) throw new Error(crossNetwork(params.network, network));
    if (request.target) throw new Error("Review and explicitly approve this payment before sending");
    if (request.state !== "pending" || request.closed) throw new Error("This request is no longer open");
    if (request.lightningPending) throw new Error("A Lightning payment for this request is still pending");
    // Ecash already sent for it is waiting on the contact's answer; paying again would pay twice. A failed payment
    // still holding its token was not taken back yet: the contact may still redeem it.
    const inFlight = [...this.payments.values()].some(
      (p) => p.kind === "payment" && p.direction === "out" && p.requestId === request.id && p.state !== "reclaimed" && (p.state !== "failed" || !!p.token),
    );
    if (inFlight) throw new Error("You already paid this request");
    // Real money only once the person confirmed it as such: nothing below runs without it.
    assertConfirmedReal(network, params.confirmedReal);
    const link = this.requireLink(params.linkId);
    await link.requirePaymentSupport();
    // The chat was maybe opened for it, and the contact's app says at once what it settled or closed meanwhile.
    if (this.current(request).state !== "pending") throw new Error("This request is no longer open");
    const lightning = !!request.invoice && link.allowsPayment("lightning");
    // The person reviewed a Lightning payment: that is what is paid, never ecash in its place.
    if (params.via === "lightning" && !lightning) throw new Error("This request cannot be paid over Lightning in this chat");
    // Ecash whose mint has not answered yet: why the payment was not made when Lightning finds nothing to pay with either.
    let unsettled: NoEcashError | undefined;
    // A Fedimint request names no mint: ecash of a shared federation goes through a review, anything else is its invoice.
    if (params.via !== "lightning" && link.allowsPayment("cashu") && !request.federations) {
      try {
        await this.sendEcash(link, {
          linkId: params.linkId,
          amount: request.amount,
          timestamp: Date.now(),
          requestId: request.id,
          mints: request.mints ?? [],
          network,
        });
        return;
      } catch (error) {
        // Lightning only when no ecash left the wallet: a token that exists may already be the contact's.
        if (!lightning || !(error instanceof NoEcashError)) throw error;
        if (error.unsettled) unsettled = error;
      }
    } else if (!lightning) throw new Error("No way of paying this request is allowed in this chat");

    // Through the Lightning card the person picked; the network's default one otherwise.
    // Said as the mint that has not answered only when Lightning found nothing to pay with: any other reason is its own.
    const quote = await this.lightning[network].quote(request.invoice!, params.card).catch((error: unknown) => {
      const code = (error as { engineCode?: unknown } | undefined)?.engineCode;
      throw unsettled && (code === "notEnoughSats" || code === "notEnoughForFee") ? unsettled : error;
    });
    if (quote.amount !== request.amount) throw new Error("The invoice does not match the requested amount");
    // Never above the ceiling the person approved, when they set one.
    const feeLimit = Math.min(Math.max(10, Math.ceil(request.amount * 0.03)), params.maxFee ?? Infinity);
    if (quote.feeReserve > feeLimit) throw engineError("lightningFeeTooHigh", { fee: quote.feeReserve });
    // The contact's word may have come while the invoice was quoted: closed (its wallet is gone) or paid elsewhere.
    const now = this.current(request);
    if (now.state !== "pending" || now.closed) throw new Error("This request is no longer open");
    // Marked before the mint is asked to pay, so a pending payment is never paid a second time.
    await this.save({ ...now, lightningPending: true, paidHere: true, paidHereAt: Date.now(), error: undefined });
    let paid: boolean;
    try {
      paid = await this.lightning[network].pay(quote, request.memo ?? "Paid a contact's request", request.id);
    } catch (error) {
      // The wallet throws only when the sats did not go out. Closed by the contact meanwhile: it does not open again.
      const after = this.current(request);
      await this.save({ ...after, lightningPending: undefined, ...(after.closed && { state: "failed" as const }) });
      throw error;
    }
    // Still pending (or its answer lost): the source settles it later, through onLightningResolved.
    if (paid) {
      await this.save({ ...this.current(request), state: "settled", mint: quote.mint, lightningPending: undefined, closed: undefined });
      this.sayPaid(link, request);
    }
  }

  /**
   * A test mint marks every invoice paid by itself, so the payee's wallet does not take its word on a Testnet invoice
   * and waits for the payer's (StoredQuote `held`). Once a Testnet request is paid over Lightning, the payee is told,
   * as "I paid from another wallet" does. Real money needs no word: the payee's own wallet sees it.
   */
  private sayPaid(link: PaymentLink | null, request: StoredPayment): void {
    if (!link || !request.invoice || paymentNetwork(request) !== "testnet") return;
    void this.sendTo(link, { id: newId(), timestamp: Date.now(), requestId: request.id, amount: { value: String(request.amount), asset: UNIT }, endpoint: [ENDPOINT.bolt11, request.invoice] }).catch(() => {});
  }

  /**
   * A Testnet invoice found in a chat message, paid from its card: the chat's contact is told as `sayPaid` does, with
   * no request (it may be one from their Receive screen, held until a payer says it paid). Kept until it gets through
   * (`InvoiceClaim`); `pending`: the payment has not settled yet, and it is said once it does.
   */
  sayInvoicePaid(linkId: string, invoice: string, { pending }: { pending?: boolean } = {}): void {
    const decoded = decodeBolt11(invoice);
    if (!decoded?.amountSat) return;
    const claim: InvoiceClaim = { linkId, invoice: invoice.trim(), ...(pending ? { pending } : {}), expiresAt: (decoded.expiresAt + 60) * 1000 };
    void this.keepClaims([...this.claims.filter((c) => !sameClaim(c, claim)), claim]).then(() => (pending ? undefined : this.tellClaim(claim)));
  }

  private claims: InvoiceClaim[] = [];
  private claimWrites = Promise.resolve();

  /** Says one `InvoiceClaim`, and forgets it once it went out; one that did not is said again when the chat is up. */
  private async tellClaim(claim: InvoiceClaim): Promise<void> {
    const link = this.host.getLink(claim.linkId);
    const amount = decodeBolt11(claim.invoice)?.amountSat;
    if (!link || !amount) return;
    try {
      await this.sendTo(link, { id: newId(), timestamp: Date.now(), amount: { value: String(amount), asset: UNIT }, endpoint: [ENDPOINT.bolt11, claim.invoice] });
    } catch { return; }
    await this.keepClaims(this.claims.filter((c) => c.pending || !sameClaim(c, claim)));
  }

  /** The claims from now on, expired ones left out, written in the order they were made. */
  private keepClaims(next: InvoiceClaim[]): Promise<void> {
    const now = Date.now();
    const kept = this.claims = next.filter((c) => c.expiresAt > now);
    return this.claimWrites = this.claimWrites.then(async () => { await wrap((await store(STORES.settings, "readwrite")).put(kept, INVOICE_CLAIMS_KEY)); }).catch(() => {});
  }

  /** A payment left pending ended: the chats whose invoice it paid are told now, and none when it failed. */
  private settleClaims(invoice: string | undefined, paid: boolean): void {
    const wanted = invoice?.trim().toLowerCase();
    const settled = wanted ? this.claims.filter((c) => c.pending && c.invoice.toLowerCase() === wanted) : [];
    if (!settled.length) return;
    const told = settled.map(({ pending: _pending, ...claim }) => claim);
    const rest = this.claims.filter((c) => !settled.includes(c) && !(paid && told.some((t) => sameClaim(c, t))));
    void this.keepClaims(paid ? [...rest, ...told] : rest).then(() => { if (paid) for (const claim of told) void this.tellClaim(claim); });
  }

  /**
   * Takes back ecash the peer never redeemed. If they did redeem it, the mint says so and the payment is settled.
   * Resolves to what came back of Cashu ecash (and the mint's fee for it); undefined when nothing did, or not Cashu.
   */
  reclaim(paymentId: string): Promise<Reclaimed | undefined> {
    // One at a time per payment: a second redeem of the same token fails "spent" and would call it settled.
    let running = this.reclaims.get(paymentId);
    if (!running) {
      running = this.reclaimOnce(paymentId).finally(() => this.reclaims.delete(paymentId));
      this.reclaims.set(paymentId, running);
    }
    return running;
  }

  /**
   * The Take it back of this payment under way, if one is: settles, never rejects, once it is over, with the
   * payment's state then (`reclaimed` when the ecash came back, `settled` when the contact had taken it first).
   * A status check waits for it: the mint reads ecash this wallet is taking back as spent too.
   */
  takingBack(paymentId: string): Promise<StoredPayment["state"] | undefined> | undefined {
    const running = this.reclaims.get(paymentId);
    const after = () => this.payments.get(paymentId)?.state;
    return running?.then(after, after);
  }

  private async reclaimOnce(paymentId: string): Promise<Reclaimed | undefined> {
    const payment = this.payments.get(paymentId);
    if (payment?.target?.method === "fedimint" && payment.direction === "out" && payment.kind === "payment") {
      const fedimint = this.fedimintOf(payment.federation);
      if (!fedimint || !payment.federation || !payment.fedimintOp) throw new Error("Nothing to take back");
      const state = await fedimint.takeBack(payment.federation, payment.fedimintOp);
      if (state === "pending") throw new Error("The federation has not answered yet: try again in a moment");
      const current = this.current(payment);
      if (state === "canceled") await this.save({ ...current, state: "reclaimed", token: undefined });
      // Redeemed by someone: the contact took it. Only a payment still waiting on them becomes settled.
      else if (current.state === "pending") await this.save({ ...current, state: "settled", token: undefined });
      return undefined;
    }
    if (!payment?.token || payment.direction !== "out") throw new Error("Nothing to reclaim");
    try {
      // The record goes in with the ecash, in one transaction: ecash that is back is never a payment still waiting.
      const { amount, fee } = await this.wallet.receiveToken(payment.token, "reclaimed", payment.memo, { payment: () => ({ ...this.current(payment), state: "reclaimed", token: undefined }) });
      await this.save({ ...this.current(payment), state: "reclaimed", token: undefined });
      return { amount, fee };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/spent/i.test(message)) throw error;
      // Spent by someone else: the contact took it. Only a payment still waiting on them becomes settled, or one they
      // refused while the automatic take back could not reach the mint (`failed` with its token) and redeemed anyway.
      const current = this.current(payment);
      if (current.state === "pending") await this.save({ ...current, state: "settled", token: undefined });
      else if (current.state === "failed" && current.token) await this.save({ ...current, state: "settled", token: undefined, error: undefined });
      else return undefined;
      // It paid the request, closed by the contact while this ecash was on its way included, as the payee's copy reads it.
      const request = current.requestId ? this.payments.get(current.requestId) : undefined;
      if (request?.kind === "request" && request.direction === "in" && request.linkId === current.linkId && (request.state === "pending" || (request.state === "failed" && request.closed))) {
        await this.save({ ...request, state: "settled", error: undefined });
      }
      return undefined;
    }
  }

  // -- what the peer does ----------------------------------------------------------

  /** Asks this side made to pay, until the contact answers with a request (or two minutes pass). */
  private readonly asks = new Map<string, { linkId: string; amount: number; method: AskMethod; network: WalletNetwork; expiresAt: number }>();
  private readonly lastAskFrom = new Map<string, number>();

  /**
   * Paying without a request (Ark, USDT): the contact's app is asked for an address, and answers with an
   * ordinary request carrying this ask's id. Nothing is paid here: the answer is reviewed and approved.
   */
  async ask(params: { linkId: string; amount: number; method: AskMethod; memo?: string; timestamp: number; network?: WalletNetwork }): Promise<{ askId: string }> {
    const network = params.network ?? this.defaultNetwork();
    if (params.method === "usdt") assertTokenUnits(params.amount); else assertAmount(params.amount);
    const link = this.requireLink(params.linkId);
    await link.requirePaymentSupport();
    if (!allows(link, params.method)) throw new Error(`Your contact does not accept ${RAIL_NAME[params.method]} in this chat`);
    const off = this.offNetwork(params.linkId, link, params.method, network);
    if (off) throw new Error(off);
    const askId = newId();
    this.asks.set(askId, { linkId: params.linkId, amount: params.amount, method: params.method, network, expiresAt: Date.now() + 2 * 60_000 });
    const memo = params.memo?.trim().slice(0, 140) || undefined;
    await link.sendPaymentAsk({ id: askId, timestamp: params.timestamp, amount: { value: String(params.amount), asset: params.method === "usdt" ? "usdtbase" : UNIT }, method: params.method, memo, network });
    return { askId };
  }

  /**
   * The ask a request answers, only if this side made it: same chat, way of paying and amount, still fresh, and the
   * network the request is of (what it says, else what it carries), never only what it says.
   */
  private answering(linkId: string, request: PaymentRequest, method: AskMethod, amount: number, network: WalletNetwork): string | undefined {
    const ask = request.ask ? this.asks.get(request.ask) : undefined;
    // An answer on the other network is not what was asked: it is an ordinary request, not paid by the ask's card.
    // A USDT answer asks a little more than was asked, under USDT_TAG_SPAN base units: its own amount.
    if (!ask || ask.linkId !== linkId || ask.method !== method || ask.expiresAt < Date.now() || network !== ask.network) return undefined;
    if (method === "usdt" ? amount < ask.amount || amount >= ask.amount + USDT_TAG_SPAN : amount !== ask.amount) return undefined;
    this.asks.delete(request.ask!);
    return request.ask;
  }

  /**
   * The contact wants to pay this side: answer with a request, as if Request had been pressed. Bounded: one
   * ask every 3 seconds per chat, and five unanswered asked-for requests at most.
   */
  async onPaymentAsk(linkId: string, ask: PaymentAsk): Promise<void> {
    const link = this.host.getLink(linkId);
    if (!link) return;
    const now = Date.now();
    if (within(now, this.lastAskFrom.get(linkId), 3_000)) return;
    this.lastAskFrom.set(linkId, now);
    const open = [...this.payments.values()].filter((p) => p.linkId === linkId && p.kind === "request" && p.direction === "out" && p.state === "pending" && p.ask).length;
    if (open >= 5 || !/^[1-9]\d{0,15}$/.test(ask.amount.value)) return;
    // An on-chain answer hands out an address of the wallet, which its sync reads from then on: at most
    // ASKED_ONCHAIN_PER_HOUR in an hour across every chat and community member, whoever asks. Forty members asking
    // five times each handed out 200 (agents#1633). The person's own Request is not counted, nor bounded.
    if (ask.method === "bitcoin" && [...this.payments.values()].filter((p) => p.kind === "request" && p.direction === "out" && p.ask
      && p.target?.method === "bitcoin" && now - p.createdAt < 3_600_000).length >= ASKED_ONCHAIN_PER_HOUR) return;
    if (ask.amount.asset !== (ask.method === "usdt" ? "usdtbase" : UNIT)) return;
    if (!allows(link, ask.method)) return;
    // Asked on a network this chat has off for that way of paying: no answer, as for a way that is off.
    if (!this.accepts(linkId, ask.method, ask.network ?? this.defaultNetwork())) return;
    // Answered from this side's wallet of the network the contact pays from (older apps say none: the default).
    await this.request({ linkId, amount: Number(ask.amount.value), method: ask.method, memo: ask.memo, timestamp: now, ask: ask.id, network: ask.network ?? this.defaultNetwork() }).catch(() => {});
  }

  /** A pending request of ours, as it went on the wire: what a held copy is rebuilt from. Cashu and Lightning only. */
  requestFor(paymentId: string): PaymentRequest | null {
    const payment = this.payments.get(paymentId);
    if (!payment || payment.kind !== "request" || payment.direction !== "out" || payment.target || payment.federations) return null;
    return { id: payment.id, timestamp: payment.createdAt, amount: { value: String(payment.amount), asset: payment.unit }, memo: payment.memo, ask: payment.ask, network: paymentNetwork(payment),
      endpoints: [...(payment.invoice ? [[ENDPOINT.bolt11, payment.invoice] as [string, string]] : []), ...(payment.mints?.length ? [[ENDPOINT.cashu, cashuRequestPayload(payment.mints)] as [string, string]] : [])] };
  }

  /** New requests taken from each chat's contact lately. */
  private readonly requestsFrom = new Map<string, RateWindow>();

  /**
   * Whether this chat has room for one more request of its contact: twenty new ones a minute, and fifty waiting to be
   * paid at most. One left out is not lost: the contact's app sends its open requests again on every session.
   */
  private roomForRequest(linkId: string): boolean {
    let recent = this.requestsFrom.get(linkId);
    if (!recent) this.requestsFrom.set(linkId, recent = new RateWindow(REQUESTS_PER_MINUTE, 60_000));
    if (!recent.take()) return false;
    let open = 0;
    for (const p of this.payments.values()) if (p.linkId === linkId && p.kind === "request" && p.direction === "in" && p.state === "pending" && ++open >= OPEN_REQUESTS) return false;
    return true;
  }

  /** New ecash taken from each chat's contact lately, and the refusal lines each chat got (with their latest ids). */
  private readonly paymentsFrom = new Map<string, RateWindow>();
  private readonly refusalLines = new Map<string, { recent: RateWindow; ids: string[] }>();

  /** Whether this chat has room for one more new payment of its contact's ecash (`PAYMENTS_PER_MINUTE`). */
  private roomForPayment(linkId: string): boolean {
    let recent = this.paymentsFrom.get(linkId);
    if (!recent) this.paymentsFrom.set(linkId, recent = new RateWindow(PAYMENTS_PER_MINUTE, 60_000));
    return recent.take();
  }

  /**
   * Stores a refusal line in its chat, unless the chat had `REFUSAL_LINES_PER_HOUR` already. One stored again under an
   * id the chat got lately (spent ecash sent again) adds no line, and is not counted. Never throws: the contact was told.
   */
  private async refusalLine(linkId: string, id: string, line: ReturnType<typeof refusedRow>, timestamp: number): Promise<void> {
    let lines = this.refusalLines.get(linkId);
    if (!lines) this.refusalLines.set(linkId, lines = { recent: new RateWindow(REFUSAL_LINES_PER_HOUR, 3_600_000), ids: [] });
    if (!lines.ids.includes(id)) {
      if (!lines.recent.take()) return;
      lines.ids = [...lines.ids, id].slice(-REFUSAL_LINES_PER_HOUR);
    }
    try { await this.host.storeMessage({ linkId, id, ...line, sender: "peer", timestamp, via: "datalink" }); } catch { /* the refusal already went to the contact */ }
  }

  /** `held`: picked up from the contact's storage while it was away (WISP 404): only what this device allows counts, and only Cashu or Lightning. */
  async onPaymentRequest(linkId: string, request: PaymentRequest, held = false): Promise<void> {
    // Already here from this contact (sent again, or held and live both): once. Another chat's id is not this one.
    if (this.find(linkId, request.id)?.linkId === linkId) return;
    if (!this.roomForRequest(linkId)) return;
    if (held && (findEndpoint(request.endpoints, ENDPOINT.usdt) || findEndpoint(request.endpoints, ENDPOINT.arkade) || findEndpoint(request.endpoints, ENDPOINT.bark) || findEndpoint(request.endpoints, ENDPOINT.bitcoin) || findEndpoint(request.endpoints, ENDPOINT.fedimint) || findEndpoint(request.endpoints, ENDPOINT.spark))) return;
    if(findEndpoint(request.endpoints,ENDPOINT.usdt))return this.receiveUsdtRequest(linkId,request);
    const amount = parseSats(request.amount.value, request.amount.asset);
    const link = this.host.getLink(linkId);
    if (amount === null) {
      link?.sendPaymentResult({ id: request.id, ok: false, error: "Only whole amounts in sats are supported" });
      return;
    }
    let target: PaymentTarget | undefined;
    let federations: string[] | undefined;
    const arkPayload=findEndpoint(request.endpoints,ENDPOINT.arkade), barkPayload=findEndpoint(request.endpoints,ENDPOINT.bark), bitcoinPayload=findEndpoint(request.endpoints,ENDPOINT.bitcoin), fedimintPayload=findEndpoint(request.endpoints,ENDPOINT.fedimint), sparkPayload=findEndpoint(request.endpoints,ENDPOINT.spark);
    if (fedimintPayload) {
      if(!link?.supportsFedimintPayments)return;
      federations=parseFedimintRequestPayload(fedimintPayload);
      if(!federations.length)return;
      // Ecash when we share a federation (the one we hold most in); the invoice, through any Lightning source, otherwise.
      const ours=new Map((this.fedimint ? distinct(this.fedimint) : []).flatMap(w=>w.view.federations).filter(f=>f.status==="ready").map(f=>[f.id,f.balance]));
      const shared=federations.filter(id=>ours.has(id)).sort((a,b)=>ours.get(b)!-ours.get(a)!);
      if(shared.length)target=this.fedimintOf(shared[0])!.target(shared[0],request.id);
    } else if (arkPayload) {
      if(!link?.supportsArkPayments)return;
      try {target=validatePaymentTarget(JSON.parse(arkPayload));if(target.method!=="arkade")return;} catch {return;}
    } else if (barkPayload) {
      if(!link?.supportsBarkPayments)return;
      try {target=validatePaymentTarget(JSON.parse(barkPayload));if(target.method!=="bark")return;} catch {return;}
    } else if (bitcoinPayload) {
      if(!link?.supportsBitcoinPayments)return;
      try {target=validatePaymentTarget(JSON.parse(bitcoinPayload));if(target.method!=="bitcoin")return;} catch {return;}
    } else if (sparkPayload) {
      if(!link?.supportsSparkPayments)return;
      // Only an invoice: a bare Spark address cannot tell this request's payment from any other.
      // Only an invoice for exactly this amount, in sats: what is asked is what the invoice asks.
      try {target=validatePaymentTarget(JSON.parse(sparkPayload));const asked=target.method==="spark" ? sparkInvoiceDetails(target.address,target.network as SparkNetwork) : undefined;if(!asked || asked.token || asked.amount!==amount)return;} catch {return;}
    }
    // A target's chain says its network; a request saying another is not what it carries (as a USDT request): dropped.
    // Our own federation saying another is only that way left out.
    if (target && request.network && request.network !== walletNetworkOf(target.network)) {
      if (!federations) return;
      federations = undefined; target = undefined;
    }
    // The network that pays it: what the contact said, else what it carries (older apps say nothing).
    const network = request.network ?? paymentNetwork({ target, mints: parseCashuRequestPayload(findEndpoint(request.endpoints, ENDPOINT.cashu) ?? ""), invoice: findEndpoint(request.endpoints, ENDPOINT.bolt11) });
    // A way of paying this chat has off on that network is left out, like one off altogether.
    if (target && !this.accepts(linkId, target.method, network)) return;
    if (federations && !this.accepts(linkId, "fedimint", network)) { federations = undefined; target = undefined; }
    // Keep only the ways of paying this chat allows; a request with none left is dropped.
    const allowed = (method: "lightning" | "cashu") => (held ? !!link?.paymentEnabled(method) : !!link?.allowsPayment(method)) && this.accepts(linkId, method, network);
    // And only what is of that network: a Testnet request naming a real mint never has real ecash spent on it. A
    // test mint's invoice reads like a Bitcoin one, so only an invoice of a test chain is known to be test money.
    const bolt11 = allowed("lightning") ? findEndpoint(request.endpoints, ENDPOINT.bolt11) : undefined;
    // An invoice for another amount than the request's, or (beside an on-chain or Ark target) of another network than
    // the target's, is not this payment: it is never offered, here or to another wallet.
    const decoded = bolt11 ? decodeBolt11(bolt11) : null;
    const chain = decoded?.network;
    const sameTarget = !(target?.method === "bitcoin" || target?.method === "arkade" || target?.method === "bark") || (chain === "bitcoin") === (walletNetworkOf(target.network) === "mainnet");
    const invoice = bolt11 && decoded?.amountSat === amount && sameTarget && !(network === "mainnet" && chain && chain !== "bitcoin") ? bolt11 : undefined;
    const mints = allowed("cashu") ? parseCashuRequestPayload(findEndpoint(request.endpoints, ENDPOINT.cashu) ?? "").filter((mint) => mintNetwork(mint) === network) : [];
    if (!target && !invoice && !mints.length && !federations) return;
    await this.save({
      target,
      federations,
      ask: federations ? this.answering(linkId, request, "fedimint", amount, network) : target?.method === "arkade" || target?.method === "bark" || target?.method === "bitcoin" || target?.method === "spark" ? this.answering(linkId, request, target.method, amount, network) : undefined,
      id: this.keyFor(linkId, request.id),
      linkId,
      kind: "request",
      direction: "in",
      amount,
      unit: UNIT,
      memo: request.memo,
      state: "pending",
      createdAt: request.timestamp,
      invoice,
      mints,
      network,
    });
    await this.host.storeMessage({
      linkId,
      id: `peer_${request.timestamp}`,
      text: `⚡ Requested ${englishAmount(amount)} ${satsOn(network)}`,
      sender: "peer",
      timestamp: request.timestamp,
      via: held ? "hold" : "datalink",
      paymentId: this.keyFor(linkId, request.id),
    });
  }

  onPayment(linkId: string, payment: Payment): Promise<void> {
    // Payments of one request to a group, from several members, one after the other: the first settles it, the
    // others then find it paid, or still being redeemed when the mint did not answer, and are refused before anything is redeemed.
    const key = payment.requestId && this.payments.get(payment.requestId)?.group ? `request:${payment.requestId}` : payment.id;
    const running = this.receiving.get(key);
    // Serialise even a collision from a different link, then re-check ownership.
    const operation = (running ?? Promise.resolve()).catch(() => {}).then(() => this.receivePayment(linkId, payment));
    this.receiving.set(key, operation);
    return operation.finally(() => { if (this.receiving.get(key) === operation) this.receiving.delete(key); });
  }

  private async receivePayment(linkId: string, payment: Payment): Promise<void> {
    // An invoice sent back is not money: it is the contact saying it paid our invoice from another wallet.
    if(payment.endpoint[0]===ENDPOINT.bolt11) { await this.receiveCheck(linkId,payment); return; }
    if(payment.endpoint[0]===ENDPOINT.usdt) { await this.receiveUsdt(linkId,payment); return; }
    if(payment.endpoint[0]===ENDPOINT.arkade) { await this.receiveArk(linkId,payment); return; }
    if(payment.endpoint[0]===ENDPOINT.bark) { await this.receiveBark(linkId,payment); return; }
    if(payment.endpoint[0]===ENDPOINT.bitcoin) { await this.receiveBitcoin(linkId,payment); return; }
    if(payment.endpoint[0]===ENDPOINT.fedimint) { await this.receiveFedimint(linkId,payment); return; }
    if(payment.endpoint[0]===ENDPOINT.spark) { await this.receiveSpark(linkId,payment); return; }
    const link = this.host.getLink(linkId);
    const known = this.payments.get(payment.id);
    if (known && (known.linkId !== linkId || known.direction !== "in" || known.kind !== "payment")) {
      // Another link's id. Answering from its record would tell this contact about that one.
      link?.sendPaymentResult({ id: payment.id, ok: false, error: "Unknown payment" });
      return;
    }
    if (known) {
      // A retransmission: say again what happened, redeem nothing twice.
      link?.sendPaymentResult({ id: payment.id, ok: known.state === "settled", credited: String(known.amount), error: known.error });
      return;
    }
    // Before the token is read or the mint asked: not redeemed, the contact takes it back.
    if (!this.roomForPayment(linkId)) { link?.sendPaymentResult({ id: payment.id, ok: false, error: PAYMENTS_BUSY }); return; }

    if (!link?.allowsPayment("cashu")) {
      // Not redeemed: the token stays the contact's, and they can take it back.
      link?.sendPaymentResult({ id: payment.id, ok: false, error: "Cashu is off in this chat" });
      return;
    }
    const inspected = await this.wallet.inspect?.(payment.endpoint[1]);
    // Ecash the network check cannot read (a `cashu:` prefix, say) is refused unredeemed, never let through unchecked.
    if (payment.endpoint[0] === ENDPOINT.cashu && inspected !== undefined && inspected?.kind !== "token") {
      link.sendPaymentResult({ id: payment.id, ok: false, error: "That is not a valid ecash token" });
      return;
    }
    if (inspected?.kind === "token" && !this.accepts(linkId, "cashu", mintNetwork(inspected.mint))) {
      link.sendPaymentResult({ id: payment.id, ok: false, error: `${networkLabel(mintNetwork(inspected.mint))} Cashu is off in this chat` });
      return;
    }
    const forGroup = payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if (forGroup?.group && forGroup.kind === "request" && forGroup.direction === "out" && this.owns(forGroup, linkId)) {
      const refused = await this.refuseForGroup(forGroup, payment);
      // Not redeemed either: the member takes it back.
      if (refused) { link.sendPaymentResult({ id: payment.id, ok: false, error: refused }); return; }
    }
    const [identifier, token] = payment.endpoint;
    try {
      if (identifier !== ENDPOINT.cashu) throw new Error("Unsupported payment method");
      if (parseSats(payment.amount.value, payment.amount.asset) === null) throw new Error("Unsupported amount");
      const record = (amount: number, mint: string): StoredPayment => ({
        id: payment.id,
        linkId,
        kind: "payment",
        direction: "in",
        amount,
        unit: UNIT,
        memo: payment.memo,
        state: "settled",
        createdAt: payment.timestamp,
        mint,
        requestId: this.paysRequest(payment.requestId, linkId),
      });
      // Ecash from the public test mint is worthless and is taken in; a real mint the user did not pick is refused.
      const { amount, mint } = await this.wallet.receiveToken(token, "ecash-in", payment.memo, { addTestMint: true, payment: record });
      await this.creditCashu(record(amount, mint), link);
    } catch (error) {
      // The mint has not said what became of the redeem: nothing failed, so the contact is not told it did. The wallet
      // keeps asking, and `onSwapSettled` answers the contact once the mint has spoken.
      if (error instanceof SwapUnsettledError) return;
      // Sent again while the wallet was finishing the first redeem: that one is in, and is what the contact is told.
      const settled = this.payments.get(payment.id);
      if (settled && settled.linkId === linkId && settled.direction === "in" && settled.kind === "payment" && settled.state === "settled") {
        link?.sendPaymentResult({ id: payment.id, ok: true, credited: String(settled.amount) });
        return;
      }
      const reason = error instanceof Error ? error.message : String(error);
      link?.sendPaymentResult({ id: payment.id, ok: false, error: reason });
      // Said once in the chat (same id on a retransmission), so a refusal is never silent. Spent ecash is said once
      // per token: the same token sent again under new ids is the same refusal.
      // What the token holds, never the amount the contact wrote beside it: ecash that could not be read, or is not sat
      // ecash, says none.
      const sats = inspected?.kind === "token" && inspected.unit === UNIT ? inspected.amount : undefined;
      const spent = error instanceof EngineError && error.engineCode === "ecashAlreadySpent";
      // The mint's network says whether these were test sats; ecash that could not be read says nothing of it.
      const network = inspected?.kind === "token" ? mintNetwork(inspected.mint) : undefined;
      await this.refusalLine(linkId, spent ? `peer_spent_${digestHex(token).slice(0, 32)}` : `peer_${payment.timestamp}_refused`, refusedRow({ amount: sats, network, reason }), payment.timestamp);
    }
  }

  /**
   * A contact's ecash is in the wallet, and its record was written with it in the same transaction: the request it
   * pays is settled, the chat shows it, and the contact is told.
   */
  private async creditCashu(record: StoredPayment, link: PaymentLink | null): Promise<void> {
    const { linkId, amount } = record;
    const mint = record.mint!;
    await this.save(record);
    // It settles our request only in full and in ecash from a mint the request named. Anything less is
    // received, and the request stays open (or closed).
    const request = record.requestId ? this.payments.get(record.requestId) : undefined;
    if (
      request?.kind === "request" &&
      request.direction === "out" &&
      this.owns(request, linkId) &&
      // Open, or closed (`close`) while this ecash was on its way: paid after all, as the payer's copy reads it, so it
      // is paid here too and its replays say so, not closed. Failed otherwise (`withdraw`: never sent) stays failed.
      (request.state === "pending" || (request.state === "failed" && request.closed)) &&
      amount >= request.amount &&
      (request.mints ?? []).includes(mint) &&
      (!isWorthlessMint(mint) || (request.mints ?? []).every(isWorthlessMint))
    ) {
      if (request.group) await this.settleRequest(request, { mint, error: undefined });
      else await this.save({ ...request, state: "settled", mint, error: undefined });
    }
    await this.host.storeMessage({
      linkId,
      id: `peer_${record.createdAt}`,
      text: `⚡ ${englishAmount(amount)} ${isWorthlessMint(mint) ? "test sats" : "sats"}`,
      sender: "peer",
      timestamp: record.createdAt,
      via: "datalink",
      paymentId: record.id,
    });
    link?.sendPaymentResult({ id: record.id, ok: true, credited: String(amount) });
  }

  /**
   * A redeem the mint had not answered is settled, after the call that made it was over (`CashuWallet.pollSwaps`).
   * Done: the ecash and its payment record are already stored, and the rest follows as if the answer had come in time.
   * Not done: the mint never made it, so a contact's ecash is still the contact's, and it is told so.
   */
  async onSwapSettled(swap: PendingSwap, done: boolean): Promise<void> {
    const record = swap.payment;
    if (!record) return;
    const link = this.host.getLink(record.linkId);
    if (record.direction === "out") {
      // Ecash of ours taken back: the record stored with it is the payment as it stands now.
      if (done) { this.payments.set(record.id, record); this.host.onChange(); }
      return;
    }
    if (done) { await this.creditCashu(record, link); return; }
    if (this.payments.has(record.id)) return;
    const reason = "The mint did not confirm the ecash";
    link?.sendPaymentResult({ id: record.id, ok: false, error: reason });
    // The chat line a refusal on the spot writes, under the same id: a redeem that ends without the ecash is never silent.
    await this.refusalLine(record.linkId, `peer_${record.createdAt}_refused`, refusedRow({ amount: record.amount, network: record.mint ? mintNetwork(record.mint) : undefined, reason }), record.createdAt);
  }

  async onPaymentResult(linkId: string, said: PaymentResult, { blocked = false }: { blocked?: boolean } = {}): Promise<void> {
    // The contact's reason, kept only as `contactReason` leaves it: without one the app's own words below are said.
    // A blocked contact's words are never kept, but its states are: a request it says is paid turns Paid (no second
    // Pay), one it closed stops being payable, and its refusal of our payment still gives our ecash back.
    const result: PaymentResult = { ...said, error: blocked ? undefined : contactReason(said.error) };
    const payment = this.find(linkId, result.id);
    if (payment?.target?.method === "fedimint" && payment.linkId === linkId && payment.direction === "out" && payment.kind === "payment") {
      if (payment.state !== "pending") return;
      if (!result.ok) {
        // Refused (a federation they did not join, Fedimint off): the notes come straight back.
        await this.save({ ...payment, error: result.error ?? "The payment was refused" });
        await this.reclaim(payment.id).catch(() => {});
        if (this.current(payment).state === "reclaimed") await this.host.onReviewedPaymentRefused?.(payment.id, result.error ?? "The payment was refused");
        return;
      }
      // The contact redeemed them: the notes are theirs now, and the copy kept here is worth nothing.
      await this.save({ ...payment, state: "settled", token: undefined, error: undefined });
      const request = payment.requestId ? this.payments.get(payment.requestId) : undefined;
      if (request?.linkId === linkId && request.state === "pending") await this.save({ ...request, state: "settled" });
      void Promise.resolve(this.host.onReviewedPaymentResult?.(payment.id)).catch(() => {});
      return;
    }
    if(payment?.target?.method==="cashu" && payment.linkId===linkId && payment.direction==="out"){
      if(!result.ok && payment.state==="pending"){
        // Refused: take the token back instead of offering it again, which would be refused again.
        await this.save({...payment,error:result.error ?? "The payment was refused"});
        const back=await this.reclaim(payment.id).catch(()=>undefined);
        if(this.current(payment).state==="reclaimed")await this.host.onReviewedPaymentRefused?.(payment.id,result.error ?? "The payment was refused",back);
        return;
      }
      // Not awaited: this runs in the chat's inbound queue, and reconciling can wait on the approval that
      // is itself waiting for this very result. Every later frame of the chat would stall behind it.
      void Promise.resolve(this.host.onReviewedPaymentResult?.(payment.id)).catch(() => {});
      return;
    }
    // Only the payee can declare a request paid, and only about a request it sent us. It says so once its own wallet
    // saw the money (its source, its chain, its Ark server), however the request was paid. Heard even when our copy
    // is paid already (our own payment confirmed first): our receipts for it are then not said again (`receiptOwed`).
    // Closed here first, and paid after all (ecash on its way when the payee closed it, `creditCashu`): paid, not closed.
    if (result.ok && payment?.kind === "request" && payment.direction === "in" && payment.linkId === linkId) {
      const settles = payment.state === "pending" || (payment.state === "failed" && !!payment.closed);
      if (settles || !payment.payeeConfirmed) await this.save({ ...payment, ...(settles && { state: "settled" as const, lightningPending: undefined, closed: undefined, error: undefined }), payeeConfirmed: true });
      return;
    }
    if (!payment || payment.linkId !== linkId || payment.state !== "pending") return;

    if (payment.kind === "request") {
      // Or closed, said so in as many words (`closed`, never a bare refusal): the wallet it was paid through is gone, so
      // paying it now would lose the money. A Lightning payment already in flight is left to settle; its own answer decides:
      // paid, it is paid; failed, the close kept here applies then, so the request never reads open again.
      if (payment.direction !== "in" || !result.closed) return;
      const closed = { ...payment, closed: true, error: result.error?.slice(0, 200) || "your contact closed it" };
      await this.save(payment.lightningPending ? closed : { ...closed, state: "failed" });
      return;
    }
    // A payment with a target reconciles through its own adapter, never on the contact's word.
    if (payment.target || payment.direction !== "out") return;

    if (result.ok) {
      await this.save({ ...payment, state: "settled", token: undefined });
      const request = payment.requestId ? this.payments.get(payment.requestId) : undefined;
      // Closed by the contact while this ecash was on its way, and redeemed anyway: it paid the request, as the payee's copy reads it.
      if (request?.state === "pending" || (request?.state === "failed" && request.closed)) await this.save({ ...request, state: "settled", error: undefined });
      return;
    }
    // Refused (a mint they do not use, for instance): the ecash comes straight back.
    await this.save({ ...payment, error: result.error ?? "The payment was refused" });
    await this.reclaim(payment.id).catch(async () => {
      await this.save({ ...this.payments.get(payment.id)!, state: "failed" });
    });
  }

  /** The Lightning source saw one of our invoices paid: if it was a chat request, tell the contact who paid it. */
  async onLightningPaid(op: { paymentId?: string; mint?: string }): Promise<void> {
    const request = op.paymentId ? this.payments.get(op.paymentId) : undefined;
    if (!request || request.state !== "pending") return;
    await this.settleRequest(request, { mint: op.mint });
  }

  /**
   * A request of ours is paid: our own wallet saw the money. The contact is told, so its bubble turns
   * Paid by itself, whatever wallet it paid from.
   */
  private async settleRequest(request: StoredPayment, extra: Partial<StoredPayment> = {}): Promise<void> {
    await this.save({ ...this.current(request), ...extra, state: "settled" });
    // A request to a group closes on every member's copy: nobody else pays it.
    const links = request.group ? this.host.groupLinks?.(request.group) ?? [] : [request.linkId];
    for (const linkId of links) this.host.getLink(linkId)?.sendPaymentResult({ id: request.id, ok: true });
  }

  // -- paid from another wallet -------------------------------------------------------

  private readonly lastCheck = new Map<string, number>();
  private readonly lastCheckFrom = new Map<string, number>();
  /** `receiveInvoicePaid`'s last look, by `<link id>:<invoice>`: only the last 3 seconds' are kept. */
  private readonly lastInvoiceCheck = new Map<string, number>();
  /** The looks `receiveInvoicePaid` made for each chat in the last 3 s (at most `INVOICE_LOOKS_PER_CHAT`). */
  private readonly invoiceLooks = new Map<string, number[]>();

  /**
   * "I paid it from another wallet": the contact's app is asked to look at its wallet now. Nothing here
   * marks anything paid; the request settles when the payee's wallet sees the money, with or without this.
   */
  async checkPayment(params: { linkId: string; paymentId: string }): Promise<void> {
    const request = this.payments.get(params.paymentId);
    if (!request || request.kind !== "request" || request.direction !== "in" || request.linkId !== params.linkId) throw new Error("Unknown payment request");
    if (request.state !== "pending") return;
    const endpoint: [string, string] | undefined = request.target
      ? request.target.method === "fedimint" ? request.invoice ? [ENDPOINT.bolt11, request.invoice] : undefined
      : request.target.method === "usdt" || request.target.method === "cashu" ? undefined : [ENDPOINT_OF[request.target.method], CHECK_PAYLOAD]
      : request.invoice ? [ENDPOINT.bolt11, request.invoice] : undefined;
    if (!endpoint) throw new Error("This request cannot be paid from another wallet");
    const now = Date.now();
    if (within(now, this.lastCheck.get(request.id), 5_000)) return;
    this.lastCheck.set(request.id, now);
    const link = this.requireLink(params.linkId);
    await this.sendTo(link, { id: newId(), timestamp: now, requestId: request.id, amount: { value: String(request.amount), asset: UNIT }, endpoint });
  }

  /**
   * The contact says it paid one of our requests from another wallet: our wallet is asked now, and it alone
   * decides. A request already paid is said so again (the first answer may have been lost). Bounded: one
   * look every 3 seconds per Lightning request, and one every `RAIL_LOOK_MS` per other rail: 300 frames a minute
   * about 5 Bark requests made 100 Bark server syncs and 500 history reads.
   */
  private async receiveCheck(linkId: string, payment: Payment): Promise<void> {
    const link = this.host.getLink(linkId);
    if (link && !payment.requestId && payment.endpoint[0] === ENDPOINT.bolt11) return this.receiveInvoicePaid(linkId, payment.endpoint[1]);
    const request = payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if (!link || !request || request.kind !== "request" || request.direction !== "out" || !this.owns(request, linkId)) return;
    const rail = request.target ? request.target.method : request.invoice ? "lightning" : undefined;
    if (!rail || rail === "usdt" || rail === "cashu" || rail === "fedimint" || payment.endpoint[0] !== (rail === "lightning" ? ENDPOINT.bolt11 : ENDPOINT_OF[rail])) return;
    if (request.state === "settled") { link.sendPaymentResult({ id: request.id, ok: true }); return; }
    const now = Date.now();
    // A Lightning look is at this request's invoice; any other looks at every open request of its rail, so one
    // look per rail, whatever the request or chat, and no sooner than the wallet's own refresh.
    const [key, every] = rail === "lightning" ? [request.id, 3_000] : [rail, RAIL_LOOK_MS];
    if (within(now, this.lastCheckFrom.get(key), every)) return;
    this.lastCheckFrom.set(key, now);
    try {
      // This request's invoice alone is asked about; it is let go only when the contact named it, the one it can speak for.
      if (rail === "lightning") { if (request.invoice) await this.lightning[paymentNetwork(request)].check?.(request.invoice, payment.endpoint[1].trim().toLowerCase() === request.invoice.toLowerCase()); }
      else if (rail === "bitcoin") await this.reconcileBitcoinReceipts();
      else if (rail === "bark") await this.reconcileBarkReceipts();
      else if (rail === "spark") await this.reconcileSparkReceipts();
      else await this.reconcileArkReceipts();
    } catch { /* the wallet could not be asked right now: the regular checks go on */ }
  }

  /**
   * The contact says it paid an invoice of ours it found in the chat, with no request: a Receive-screen invoice is
   * held on a test mint until then (StoredQuote `held`), and that one alone is let go. A request's invoice is spoken
   * for by its own contact only (`receiveCheck`). Bounded: one look every 3 seconds per invoice of a chat, so two
   * invoices paid one right after the other are both let go, and `INVOICE_LOOKS_PER_CHAT` looks every 3 seconds per
   * chat: the invoice is the contact's text, and a frame per text made each one a read of every invoice of the wallet
   * (2,000 frames, 2,000 reads), each also walking every key of the last 3 s (agents#1586). Taken whatever the chat's
   * Lightning choice: a group's card tells the writer through their 1:1 chat, and the word lets go of our own invoice only.
   */
  private async receiveInvoicePaid(linkId: string, invoice: string): Promise<void> {
    const now = Date.now();
    const wanted = invoice.trim().toLowerCase();
    const key = `${linkId}:${wanted}`;
    if (within(now, this.lastInvoiceCheck.get(key), 3_000)) return;
    const looks = (this.invoiceLooks.get(linkId) ?? []).filter((at) => within(now, at, 3_000));
    if (looks.length >= INVOICE_LOOKS_PER_CHAT) { this.invoiceLooks.set(linkId, looks); return; }
    this.invoiceLooks.set(linkId, [...looks, now]);
    // Oldest first (each key is set again only once it went, at the end): the ones gone are at the front.
    for (const [seen, at] of this.lastInvoiceCheck) { if (within(now, at, 3_000)) break; this.lastInvoiceCheck.delete(seen); }
    this.lastInvoiceCheck.delete(key);
    this.lastInvoiceCheck.set(key, now);
    for (const [chat, times] of this.invoiceLooks) if (chat !== linkId && times.every((at) => !within(now, at, 3_000))) this.invoiceLooks.delete(chat);
    try {
      const quote = (await this.wallet.quotes()).find((q) => q.held && !q.paymentId && q.invoice.toLowerCase() === wanted);
      if (quote) await this.wallet.vouch(quote.invoice);
    } catch { /* the wallet could not be asked right now: the invoice stays held until it expires */ }
  }

  /** A Lightning payment of a contact's request, or of a chat's invoice, that was left pending (or unknown) settled. */
  async onLightningResolved(op: { paymentId?: string; mint?: string; invoice?: string }, paid: boolean): Promise<void> {
    this.settleClaims(op.invoice, paid);
    const found = op.paymentId ? this.payments.get(op.paymentId) : undefined;
    if (found?.kind !== "request" || found.direction !== "in") return;
    const request = { ...found, lightningPending: undefined };
    if (paid) {
      await this.save(request.state === "pending" ? { ...request, state: "settled", mint: op.mint, closed: undefined } : request);
      this.sayPaid(this.host.getLink(request.linkId), request);
    }
    // Closed by the contact while it was in flight: failed for good, with the contact's reason, never open again.
    else if (request.closed && request.state === "pending") await this.save({ ...request, state: "failed" });
    else await this.save({ ...request, error: "The Lightning payment did not go through" });
  }

  /**
   * A contact's request marked as being paid over Lightning when the app was closed: the mark is written before the
   * source is asked, and only that run's answer cleared it. What the source and the mints wrote down decides: nothing
   * left the wallet and it can be paid again (and the group is not told it was sent), or it went through.
   */
  private async settleInterrupted(request: StoredPayment): Promise<void> {
    const lightning = this.lightning[paymentNetwork(request)];
    if (!lightning.interrupted || this.paying.has(`${request.linkId}:${request.id}`)) return;
    try {
      if (request.invoice && await this.wallet.meltInFlight?.(request.invoice)) return;
      const outcome = await lightning.interrupted(request.id);
      if (outcome !== "pending") await this.onLightningResolved({ paymentId: request.id }, outcome === "paid");
    } catch { /* not readable right now: it stays pending until the next start */ }
  }

  onQuotePaid(quote: StoredQuote): Promise<void> { return this.onLightningPaid(quote); }
  onMeltResolved(melt: PendingMelt, paid: boolean): Promise<void> { return this.onLightningResolved(melt, paid); }

  private async receiveUsdtRequest(linkId:string,request:PaymentRequest) {
    if(!this.host.getLink(linkId)?.supportsUsdtPayments)return;
    let target:PaymentTarget;
    try {target=validatePaymentTarget(JSON.parse(findEndpoint(request.endpoints,ENDPOINT.usdt)!));}catch{return;}
    const unit=target.asset==='USDT'?'usdt':'testusdt';
    if(target.method!=='usdt'||request.amount.asset!==unit||!/^[1-9]\d{0,15}$/.test(request.amount.value))return;
    // Its chain says its network; a request saying another is not what it carries. Off here on that network: dropped, as any way that is off.
    const network=walletNetworkOf(target.network);
    if((request.network&&request.network!==network)||!this.accepts(linkId,'usdt',network))return;
    const amount=Number(request.amount.value);if(!Number.isSafeInteger(amount))return;
    const key=this.keyFor(linkId,request.id);
    await this.save({id:key,linkId,kind:'request',direction:'in',amount,unit,target,memo:request.memo,state:'pending',createdAt:request.timestamp,ask:this.answering(linkId,request,'usdt',amount,network),network});
    await this.host.storeMessage({linkId,id:`peer_${request.timestamp}`,text:`Requested ${formatPaymentAmount(amount,target.decimals)} ${target.asset}`,sender:'peer',timestamp:request.timestamp,via:'datalink',paymentId:key});
  }
  async recordUsdt(review:PaymentReview) {
    if(review.method!=='usdt'||!review.linkId||!review.txid||!['submitted','settled','failed','unknown'].includes(review.state))return;
    const link=this.requireLink(review.linkId),unit=review.asset==='USDT'?'usdt':'testusdt';
    await this.save({id:review.id,linkId:review.linkId,kind:'payment',direction:'out',amount:review.amount,unit,state:review.state==='settled'?'settled':review.state==='failed'?'failed':'pending',error:review.error,createdAt:review.createdAt,requestId:review.requestId,target:review,txid:review.txid});
    if(review.state==='settled'&&review.requestId){const request=this.payments.get(review.requestId);if(request?.linkId===review.linkId)await this.save({...request,state:'settled'});}
    await this.host.storeMessage({linkId:review.linkId,id:`me_${review.createdAt}`,text:`${formatPaymentAmount(review.amount,review.decimals)} ${review.asset}`,sender:'me',timestamp:review.createdAt,via:'datalink',paymentId:review.id});
    if(link.supportsUsdtPayments&&review.state!=='failed')await this.sendTo(link, {id:review.id,timestamp:review.createdAt,requestId:review.requestId,amount:{value:String(review.amount),asset:unit},endpoint:[ENDPOINT.usdt,JSON.stringify({txid:review.txid})]});
  }
  /**
   * One payment pays one request: a receipt for a request that already has one, under another payment id,
   * is not another payment. Nothing is stored or shown for it; a paid request is answered again.
   */
  private repeatedReceipt(link:PaymentLink|null|undefined,request:StoredPayment,id:string):boolean {
    let repeated=false;
    for(const p of this.payments.values())if(p.id!==id && p.kind==="payment" && p.direction==="in" && p.requestId===request.id && p.linkId===request.linkId && p.state!=="failed"){repeated=true;break;}
    if(repeated && request.state==="settled")link?.sendPaymentResult({id:request.id,ok:true});
    return repeated;
  }
  private async receiveUsdt(linkId:string,payment:Payment) {
    const request=payment.requestId?this.payments.get(payment.requestId):undefined;
    if(!this.host.getLink(linkId)?.supportsUsdtPayments||request?.target?.method!=='usdt'||request.linkId!==linkId||request.direction!=='out'||request.kind!=='request'||payment.amount.asset!==request.unit||payment.amount.value!==String(request.amount))return;
    const existing=this.payments.get(payment.id);
    if(existing && (existing.direction!=='in'||existing.linkId!==linkId||existing.requestId!==request.id))return;
    // A receipt already recorded, sent again (under a new time): its first frame said it; a paid one is answered again.
    if(existing){if(request.state==='settled')this.host.getLink(linkId)?.sendPaymentResult({id:request.id,ok:true});return;}
    let txid:string;try{txid=JSON.parse(payment.endpoint[1]).txid;}catch{return;}
    if(typeof txid!=='string'||!/^0x[a-fA-F0-9]{64}$/.test(txid))return;
    if(this.repeatedReceipt(this.host.getLink(linkId),request,payment.id))return;
    // One transaction pays one request, however its hash is spelled. One that already paid another is said here, not
    // dropped; one only named for another (not paid yet) holds nothing: the chain says whose amount it carries.
    txid=txid.toLowerCase();
    const used=this.usdtTxUsed(txid,request.id);
    const paid=request.state==='settled';
    await this.save({id:payment.id,linkId,kind:'payment',direction:'in',amount:request.amount,unit:request.unit,state:used?'failed':'pending',error:used?USDT_TX_USED:undefined,createdAt:payment.timestamp,target:request.target,requestId:request.id,txid});
    await this.host.storeMessage({linkId,id:`peer_${payment.timestamp}`,text:`${formatPaymentAmount(request.amount,request.target.decimals)} ${request.target.asset} — ${used?USDT_TX_USED.toLowerCase():'checking chain'}`,sender:'peer',timestamp:payment.timestamp,via:'datalink',paymentId:payment.id});
    if(!used){await this.reconcileUsdtReceipts();this.usdt?.[walletNetworkOf(request.target.network)].hurry();}
    // Paid already (its wallet saw the money before the receipt came): said at once, so the payer stops saying it.
    if(paid)this.host.getLink(linkId)?.sendPaymentResult({id:request.id,ok:true});
  }
  /** Whether a USDT transaction already paid a request other than `requestId`. */
  private usdtTxUsed(txid:string,requestId:string|undefined):boolean {
    return [...this.payments.values()].some(p=>p.state==='settled'&&p.txid?.toLowerCase()===txid.toLowerCase()&&(p.kind==='request'?p.id!==requestId:p.requestId!==requestId));
  }
  /** An amount of `amount` plus 1 to USDT_TAG_SPAN-1 base units that no open USDT request of `network` asks for. */
  private uniqueUsdtAmount(amount:number,network:PaymentTarget["network"]):number {
    const taken=new Set<number>();
    for(const p of this.payments.values())if(p.kind==='request'&&p.direction==='out'&&p.state==='pending'&&p.target?.method==='usdt'&&p.target.network===network)taken.add(p.amount);
    const free:number[]=[];
    for(let tag=1;tag<USDT_TAG_SPAN;tag++)if(!taken.has(amount+tag))free.push(amount+tag);
    if(!free.length)throw new Error("Too many open USDT requests of this amount: wait for one to be paid");
    const unique=free[randomBytes(4).reduce((n,b)=>n*256+b,0)%free.length];
    assertTokenUnits(unique);
    return unique;
  }
  /** A USDT receipt of this network waits for the chain: its wallet reads every 8 s, the receipts after each read. */
  usdtReceiptWaiting(network:WalletNetwork):boolean {
    for(const p of this.payments.values())if(p.kind==='payment'&&p.direction==='in'&&p.state==='pending'&&p.txid&&p.target?.method==='usdt'&&walletNetworkOf(p.target.network)===network)return true;
    return false;
  }
  /**
   * Each pending USDT receipt asked at the chain. `paced` (a wallet refresh that read nothing new): only the receipts
   * whose turn came (`usdtAsk`); otherwise every one now.
   */
  async reconcileUsdtReceipts(paced=false) {
    if(this.checkingUsdt||!this.usdt)return;
    this.checkingUsdt=true;
    try {
      const open=new Set<string>();
      for(const payment of this.payments.values()) {
        if(payment.kind!=='payment'||payment.direction!=='in'||payment.state!=='pending'||!payment.txid||payment.target?.method!=='usdt')continue;
        open.add(payment.id);
        // Its own network's wallet reads the chain: the other's is not on it.
        const adapter=this.usdt[walletNetworkOf(payment.target.network)].adapter;if(!adapter)continue;
        if(paced&&!this.usdtAsk.due(payment.id,Date.now()))continue;
        const result=await adapter.receipt(payment.txid,{...payment.target,amount:payment.amount}).catch(()=>null);
        // Seen and confirming: asked again at the wallet's pace. Not seen, or not readable: less and less often.
        if(!result?.settled&&!result?.failed){this.usdtAsk.missed(payment.id,Date.now(),!!result?.pending);continue;}
        this.usdtAsk.forget(payment.id);
        // Named for two requests of one amount (older ones, from before each asked its own): the first pays, never both.
        if(result.settled&&this.usdtTxUsed(payment.txid,payment.requestId)){await this.save({...payment,state:'failed',error:USDT_TX_USED});continue;}
        await this.save({...payment,state:result.settled?'settled':'failed',error:result.error});
        if(result.settled){const request=payment.requestId?this.payments.get(payment.requestId):undefined;if(request?.linkId===payment.linkId)await this.save({...request,state:'settled',txid:payment.txid});}
      }
      this.usdtAsk.keepOnly(open);
    } finally {this.checkingUsdt=false;}
  }
  payment(id:string) { return this.payments.get(id); }
  /** A pay-request for this request is running: its Lightning quote may be out, with nothing saved on the request yet. */
  payingRequest(linkId: string, id: string): boolean { return this.paying.has(`${linkId}:${id}`); }
  async recordArk(review:PaymentReview):Promise<void> {
    if(review.method!=="arkade")return;
    if(!review.linkId || !review.txid || review.state!=="settled")return;
    const link=this.requireLink(review.linkId);
    const record:StoredPayment={id:review.id,linkId:review.linkId,kind:"payment",direction:"out",amount:review.amount,unit:UNIT,state:"settled",createdAt:review.createdAt,requestId:review.requestId,target:review,txid:review.txid};
    await this.save(record);
    if(review.requestId){const request=this.payments.get(review.requestId);if(request?.linkId===review.linkId)await this.save({...request,state:"settled"});}
    await this.host.storeMessage({linkId:review.linkId,id:`me_${review.createdAt}`,text:`${review.amount} ${arkSats(review.network)} on Ark`,sender:"me",timestamp:review.createdAt,via:"datalink",paymentId:review.id});
    // Receipt is replayable; it never causes another wallet spend.
    if(link.supportsArkPayments)await this.sendTo(link, {id:review.id,timestamp:review.createdAt,requestId:review.requestId,amount:{value:String(review.amount),asset:UNIT},endpoint:[ENDPOINT.arkade,JSON.stringify({txid:review.txid})]});
  }
  async recordCashu(review:PaymentReview,token:string):Promise<void> {
    if(!review.linkId || review.method!=="cashu")throw new Error("Cashu chat recipient missing");
    const link=this.requireLink(review.linkId);
    const existing=await openRow(STORES.payments,await wrap<StoredPayment|undefined>((await store(STORES.payments,"readonly")).get(review.id)));
    if(!existing || existing.linkId!==review.linkId || existing.requestId!==review.requestId)throw new Error("Cashu outbox does not match the reviewed payment");
    // Taken back (or being taken back), or settled: its token is not the contact's to have any more.
    if(!await this.cashuSendable(this.payments.get(existing.id) ?? existing))return;
    // Known before the link is asked for: a contact away now gets it from `replay` once its link opens.
    this.payments.set(existing.id,existing);
    this.host.onChange();
    await link.requirePaymentSupport();
    // Waiting for the chat can take a while (a restart dials the contact): Take it back may have run meanwhile.
    if(!await this.cashuSendable(this.payments.get(existing.id) ?? existing))return;
    await this.host.storeMessage({linkId:review.linkId,id:`me_${review.createdAt}`,text:`${review.amount} ${arkSats(review.network)} via Cashu`,sender:"me",timestamp:review.createdAt,via:"datalink",paymentId:review.id});
    await this.sendTo(link, {id:review.id,timestamp:review.createdAt,requestId:review.requestId,amount:{value:String(review.amount),asset:UNIT},memo:review.memo,endpoint:[ENDPOINT.cashu,token]});
    this.cashuSent.add(review.id);
  }
  private async cashuSendable(payment:StoredPayment):Promise<boolean> {
    return payment.state==="pending" && !await this.cashuTakingBack(payment.id);
  }
  /**
   * A Take it back of this payment under way: running here, or its redeem written down after the mint's answer was lost
   * (`CashuWallet.cashuTakingBack`), whose ecash the mint already reads spent. Unreadable: not sent now, asked again.
   */
  private async cashuTakingBack(id:string):Promise<boolean> {
    return this.reclaims.has(id) || await Promise.resolve(this.wallet.cashuTakingBack?.(id)).then(Boolean, () => true);
  }
  /**
   * A reviewed Cashu payment's token again, as reconciling it asks: only if it never went in this run. One that went is
   * the same token on the same link, and `replay` sends it again when the link opens again (a contact who missed it).
   */
  async resendCashu(review:PaymentReview,token:string):Promise<void> {
    if(!this.cashuSent.has(review.id))await this.recordCashu(review,token);
  }
  async confirmReviewedCashu(review:PaymentReview):Promise<void> {
    if(review.method!=="cashu" || review.state!=="settled")return;
    const payment=this.payments.get(review.id) ?? await openRow(STORES.payments,await wrap<StoredPayment|undefined>((await store(STORES.payments,"readonly")).get(review.id)));
    // Ecash we took back is spent too, by us: the mint saying "spent" then is not the contact being paid.
    if(!payment || payment.linkId!==review.linkId || payment.state==="reclaimed")return;
    await this.save({...payment,state:"settled",token:undefined});
    const request=payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if(request?.linkId===payment.linkId)await this.save({...request,state:"settled"});
  }
  private async receiveArk(linkId:string,payment:Payment):Promise<void> {
    if(isCheck(payment.endpoint[1])){await this.receiveCheck(linkId,payment);return;}
    const link=this.host.getLink(linkId),request=payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if(!link?.supportsArkPayments || request?.target?.method!=="arkade" || request.linkId!==linkId || request.direction!=="out" || request.kind!=="request")return;
    const existing=this.payments.get(payment.id);
    if(existing && (existing.linkId!==linkId || existing.direction!=="in" || existing.requestId!==request.id))return;
    // A receipt already recorded, sent again (under a new time): its first frame said it; a paid one is answered again.
    if(existing){if(request.state==="settled")link.sendPaymentResult({id:request.id,ok:true});return;}
    if(parseSats(payment.amount.value,payment.amount.asset)!==request.amount)return;
    let txid:string;try {txid=JSON.parse(payment.endpoint[1]).txid;}catch{return;}
    if([...this.payments.values()].some(p=>p.txid===txid && (p.linkId!==linkId || (p.kind==="request" ? p.id!==request.id : p.requestId!==request.id))))return;
    if(typeof txid!=="string" || !/^[a-f0-9]{64}$/.test(txid))return;
    if(this.repeatedReceipt(link,request,payment.id))return;
    const paid=request.state==="settled";
    await this.save({id:payment.id,linkId,kind:"payment",direction:"in",amount:request.amount,unit:UNIT,state:"pending",createdAt:payment.timestamp,target:request.target,requestId:request.id,txid});
    await this.host.storeMessage({linkId,id:`peer_${payment.timestamp}`,text:`${request.amount} ${arkSats(request.target.network)} on Ark — checking provider`,sender:"peer",timestamp:payment.timestamp,via:"datalink",paymentId:payment.id});
    await this.reconcileArkReceipts();
    // Paid already (its wallet saw the money before the receipt came): said at once, so the payer stops saying it.
    if(paid)link.sendPaymentResult({id:request.id,ok:true});
  }
  /**
   * An Ark request is paid when a virtual output of at least the amount reached the address made for it,
   * whoever sent it: with the contact's receipt (its txid, verified), or without one, through the indexer.
   * `paced` (a wallet refresh that read nothing new): only the requests and receipts whose turn came (`arkAsk`);
   * otherwise every one now.
   */
  async reconcileArkReceipts(paced=false):Promise<void> {
    if(this.checkingArk || !this.ark || !distinct(this.ark).some(w=>w.adapter))return;
    this.checkingArk=true;
    try {
      const open=new Set<string>();
      // Money that paid one request pays no other: every request's txid, read once for the pass.
      const claimers=new Map<string,number>();
      for(const p of this.payments.values())if(p.target?.method==="arkade" && p.kind==="request" && p.txid)claimers.set(p.txid,(claimers.get(p.txid) ?? 0)+1);
      let claimed=new Set(claimers.keys());
      for(const request of [...this.payments.values()]) {
        if(request.kind!=="request" || request.direction!=="out" || request.state!=="pending" || request.target?.method!=="arkade")continue;
        open.add(request.id);
        const adapter=this.ark[walletNetworkOf(request.target.network)].adapter;
        if(!adapter || request.target.provider!==adapter.config.provider || request.target.network!==adapter.config.network)continue;
        if(paced && !this.arkAsk.due(request.id,Date.now()))continue;
        const own=request.txid && claimers.get(request.txid)===1 ? request.txid : undefined;
        const txid=await adapter.received(request.target.address,request.amount,request.createdAt,own ? new Set([...claimed].filter(t=>t!==own)) : claimed).catch(()=>undefined);
        if(!txid){this.arkAsk.missed(request.id,Date.now(),Date.now()<request.createdAt+INVOICE_PACE.fastForMs);continue;}
        this.arkAsk.forget(request.id);
        claimers.set(txid,(claimers.get(txid) ?? 0)+1);claimed=new Set([...claimed,txid]);
        await this.settleRequest(request,{txid});
        for(const payment of this.payments.values())if(payment.kind==="payment" && payment.direction==="in" && payment.requestId===request.id && payment.state==="pending")await this.save({...payment,state:"settled",txid});
      }
      for(const payment of this.payments.values()) {
        if(payment.kind!=="payment" || payment.direction!=="in" || payment.state!=="pending" || !payment.txid || payment.target?.method!=="arkade")continue;
        open.add(payment.id);
        const adapter=this.ark[walletNetworkOf(payment.target.network)].adapter;
        if(!adapter || payment.target.provider!==adapter.config.provider || payment.target.network!==adapter.config.network)continue;
        if(paced && !this.arkAsk.due(payment.id,Date.now()))continue;
        if(!await adapter.verifyReceipt(payment.txid,payment.target.address,payment.amount).catch(()=>false)){this.arkAsk.missed(payment.id,Date.now());continue;}
        this.arkAsk.forget(payment.id);
        await this.save({...payment,state:"settled"});
        const request=payment.requestId ? this.payments.get(payment.requestId) : undefined;
        if(request?.linkId===payment.linkId && request.state==="pending")await this.settleRequest(request,{txid:payment.txid});
      }
      this.arkAsk.keepOnly(open);
    } finally {this.checkingArk=false;}
  }

  /** Our Bark payment went out: said in the chat, and the contact is told (a hint; their wallet is the proof). */
  async recordBark(review:PaymentReview):Promise<void> {
    if(review.method!=="bark" || !review.linkId || review.state!=="settled")return;
    const link=this.requireLink(review.linkId);
    await this.save({id:review.id,linkId:review.linkId,kind:"payment",direction:"out",amount:review.amount,unit:UNIT,state:"settled",createdAt:review.createdAt,requestId:review.requestId,target:review,txid:review.txid});
    if(review.requestId){const request=this.payments.get(review.requestId);if(request?.linkId===review.linkId)await this.save({...request,state:"settled"});}
    await this.host.storeMessage({linkId:review.linkId,id:`me_${review.createdAt}`,text:`${review.amount} ${arkSats(review.network)} on Bark`,sender:"me",timestamp:review.createdAt,via:"datalink",paymentId:review.id});
    // Replayable; it never causes another spend.
    if(link.supportsBarkPayments)await this.sendTo(link, {id:review.id,timestamp:review.createdAt,requestId:review.requestId,amount:{value:String(review.amount),asset:UNIT},endpoint:[ENDPOINT.bark,JSON.stringify({txid:review.txid})]});
  }
  /** The contact says it paid one of our Bark requests. Recorded as pending until our own wallet shows it. */
  private async receiveBark(linkId:string,payment:Payment):Promise<void> {
    if(isCheck(payment.endpoint[1])){await this.receiveCheck(linkId,payment);return;}
    const link=this.host.getLink(linkId),request=payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if(!link?.supportsBarkPayments || request?.target?.method!=="bark" || request.linkId!==linkId || request.direction!=="out" || request.kind!=="request")return;
    const existing=this.payments.get(payment.id);
    if(existing && (existing.linkId!==linkId || existing.direction!=="in" || existing.requestId!==request.id))return;
    // A receipt already recorded, sent again: a paid one is answered again, so the payer stops saying it (`receiptOwed`).
    if(existing){if(request.state==="settled")link.sendPaymentResult({id:request.id,ok:true});return;}
    if(parseSats(payment.amount.value,payment.amount.asset)!==request.amount)return;
    if(this.repeatedReceipt(link,request,payment.id))return;
    const settled=request.state==="settled";
    await this.save({id:payment.id,linkId,kind:"payment",direction:"in",amount:request.amount,unit:UNIT,state:settled?"settled":"pending",createdAt:payment.timestamp,target:request.target,requestId:request.id,txid:request.txid});
    await this.host.storeMessage({linkId,id:`peer_${payment.timestamp}`,text:`${request.amount} ${arkSats(request.target.network)} on Bark${settled?"":" — checking wallet"}`,sender:"peer",timestamp:payment.timestamp,via:"datalink",paymentId:payment.id});
    await this.reconcileBarkReceipts();
    // Paid already (its wallet saw the money before the receipt came): said at once, so the payer stops saying it.
    if(settled)link.sendPaymentResult({id:request.id,ok:true});
  }
  /**
   * A Bark request is paid when this wallet received, on the address made for it, at least the amount asked,
   * after asking. It settles with or without the contact's receipt, and one receive pays one request.
   * `paced` (a wallet refresh that read nothing new): only the requests whose turn came (`barkAsk`), and no sync at
   * all when none did; otherwise every one now.
   */
  async reconcileBarkReceipts(paced=false):Promise<void> {
    if(this.checkingBark || !this.bark || !distinct(this.bark).some(w=>w.adapter))return;
    this.checkingBark=true;
    try {
      const bark=this.bark,now=Date.now();
      const all=[...this.payments.values()].filter(r=>r.kind==="request" && r.direction==="out" && r.state==="pending" && r.target?.method==="bark");
      this.barkAsk.keepOnly(new Set(all.map(r=>r.id)));
      // A request whose wallet cannot be asked (another server, none open) is not asked about, nor its wallet synced.
      const open=all.filter(r=>{const adapter=bark[walletNetworkOf(r.target!.network)].adapter;return !!adapter && r.target!.provider===adapter.config.provider && r.target!.network===adapter.config.network && (!paced || this.barkAsk.due(r.id,now));});
      // Each wallet's history is read once for all its open requests, after one sync.
      const receipts=new Map<BarkAdapter,BarkReceipts|undefined>();
      for(const wallet of new Set(open.map(r=>bark[walletNetworkOf(r.target!.network)]))) {
        if(!wallet.adapter)continue;
        await wallet.adapter.sync().catch(()=>{});
        receipts.set(wallet.adapter,await wallet.adapter.receipts().catch(()=>undefined));
      }
      // Money that paid one request pays no other: every request's txid, read once for the pass.
      const claimed=new Set([...this.payments.values()].filter(p=>p.target?.method==="bark" && p.kind==="request" && p.txid).map(p=>p.txid!));
      for(const request of open) {
        if(request.kind!=="request" || request.direction!=="out" || request.state!=="pending" || request.target?.method!=="bark")continue;
        const adapter=this.bark[walletNetworkOf(request.target.network)].adapter;
        if(!adapter || request.target.provider!==adapter.config.provider || request.target.network!==adapter.config.network)continue;
        const txid=receipts.get(adapter)?.(request.target.address,request.amount,request.createdAt,claimed);
        if(!txid){this.barkAsk.missed(request.id,Date.now(),Date.now()<request.createdAt+INVOICE_PACE.fastForMs);continue;}
        this.barkAsk.forget(request.id);
        claimed.add(txid);
        await this.settleRequest(request,{txid});
        for(const payment of this.payments.values())if(payment.kind==="payment" && payment.direction==="in" && payment.requestId===request.id && payment.state==="pending")await this.save({...payment,state:"settled",txid});
      }
    } finally {this.checkingBark=false;}
  }

  /**
   * Our on-chain payment is out (broadcast) or confirmed: said in the chat once, and the contact is told the
   * txid (a hint; their own wallet is the proof). The request it answers is paid only once it confirms.
   */
  async recordBitcoin(review:PaymentReview):Promise<void> {
    if(review.method!=="bitcoin" || !review.linkId || !review.txid || !["submitted","settled","unknown","failed"].includes(review.state))return;
    const known=this.payments.get(review.id);
    if(known && (known.linkId!==review.linkId || known.kind!=="payment" || known.direction!=="out"))return;
    // Failed after it went out (another transaction spent its coins): only what was recorded is updated.
    if(review.state==="failed"){ if(known && known.state!=="failed")await this.save({...known,state:"failed",error:review.error}); return; }
    const state=review.state==="settled" ? "settled" : "pending";
    if(known?.state===state && known.txid===review.txid)return;
    await this.save({id:review.id,linkId:review.linkId,kind:"payment",direction:"out",amount:review.amount,unit:UNIT,state,createdAt:review.createdAt,requestId:review.requestId,target:review,txid:review.txid});
    if(state==="settled" && review.requestId){const request=this.payments.get(review.requestId);if(request?.linkId===review.linkId)await this.save({...request,state:"settled",txid:review.txid});}
    if(!known)await this.host.storeMessage({linkId:review.linkId,id:`me_${review.createdAt}`,text:`${review.amount} ${arkSats(review.network)} on-chain`,sender:"me",timestamp:review.createdAt,via:"datalink",paymentId:review.id});
    // Replayable; it never causes another spend.
    const link=this.host.getLink(review.linkId);
    if(link?.supportsBitcoinPayments)await this.sendTo(link, {id:review.id,timestamp:review.createdAt,requestId:review.requestId,amount:{value:String(review.amount),asset:UNIT},endpoint:[ENDPOINT.bitcoin,JSON.stringify({txid:review.txid})]});
  }
  /** The contact says it paid one of our on-chain requests. Pending until our own wallet sees it confirmed. */
  private async receiveBitcoin(linkId:string,payment:Payment):Promise<void> {
    if(isCheck(payment.endpoint[1])){await this.receiveCheck(linkId,payment);return;}
    const link=this.host.getLink(linkId),request=payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if(!link?.supportsBitcoinPayments || request?.target?.method!=="bitcoin" || request.linkId!==linkId || request.direction!=="out" || request.kind!=="request")return;
    const existing=this.payments.get(payment.id);
    if(existing && (existing.linkId!==linkId || existing.direction!=="in" || existing.requestId!==request.id))return;
    // A receipt already recorded, sent again: a paid one is answered again, so the payer stops saying it (`receiptOwed`).
    if(existing){if(request.state==="settled")link.sendPaymentResult({id:request.id,ok:true});return;}
    if(parseSats(payment.amount.value,payment.amount.asset)!==request.amount)return;
    let hint:unknown;try {hint=JSON.parse(payment.endpoint[1]).txid;}catch{return;}
    if(typeof hint!=="string" || !/^[0-9a-f]{64}$/.test(hint))return;
    if(this.repeatedReceipt(link,request,payment.id))return;
    const settled=request.state==="settled";
    await this.save({id:payment.id,linkId,kind:"payment",direction:"in",amount:request.amount,unit:UNIT,state:settled?"settled":"pending",createdAt:payment.timestamp,target:request.target,requestId:request.id,txid:settled?request.txid:hint});
    await this.host.storeMessage({linkId,id:`peer_${payment.timestamp}`,text:`${request.amount} ${arkSats(request.target.network)} on-chain${settled?"":" — waiting for a confirmation"}`,sender:"peer",timestamp:payment.timestamp,via:"datalink",paymentId:payment.id});
    await this.reconcileBitcoinReceipts();
    // Paid already (its wallet saw the money before the receipt came): said at once, so the payer stops saying it.
    if(settled)link.sendPaymentResult({id:request.id,ok:true});
  }
  /**
   * An on-chain request is paid when this wallet's source has a confirmed transaction paying the address made
   * for it at least the amount asked. It settles with or without the contact's receipt; one transaction pays
   * one request.
   */
  async reconcileBitcoinReceipts():Promise<void> {
    if(this.checkingBitcoin || !this.bitcoin)return;
    this.checkingBitcoin=true;
    try {
      // Money that paid one request pays no other: every request's txid, read once for the pass (once per open
      // request, 1,000 open requests among 10,000 payments took 95 ms a pass).
      const claimers=new Map<string,number>();
      for(const p of this.payments.values())if(p.target?.method==="bitcoin" && p.kind==="request" && p.txid)claimers.set(p.txid,(claimers.get(p.txid) ?? 0)+1);
      const claimed=new Set(claimers.keys());
      for(const request of [...this.payments.values()]) {
        if(request.kind!=="request" || request.direction!=="out" || request.state!=="pending" || request.target?.method!=="bitcoin")continue;
        // The request's own txid is claimed by no other.
        const own=request.txid && claimers.get(request.txid)===1 ? request.txid : undefined;
        const seen=await this.bitcoin[walletNetworkOf(request.target.network)].received(request.target,request.amount,own ? new Set([...claimed].filter(t=>t!==own)) : claimed).catch(()=>undefined);
        if(!seen || seen.confirmations<1)continue;
        if(request.txid){const left=(claimers.get(request.txid) ?? 1)-1;if(left)claimers.set(request.txid,left);else{claimers.delete(request.txid);claimed.delete(request.txid);}}
        claimers.set(seen.txid,(claimers.get(seen.txid) ?? 0)+1);claimed.add(seen.txid);
        await this.settleRequest(request,{txid:seen.txid});
        for(const payment of this.payments.values())if(payment.kind==="payment" && payment.direction==="in" && payment.requestId===request.id && payment.state==="pending")await this.save({...payment,state:"settled",txid:seen.txid});
      }
    } finally {this.checkingBitcoin=false;}
  }

  // -- Fedimint ------------------------------------------------------------------------

  /** What the Fedimint adapter writes through: the payment before the notes exist, then the notes, then the chat. */
  readonly fedimintPublisher = {
    payment: (id: string) => this.payments.get(id),
    journal: async (review: PaymentReview) => {
      if (!review.linkId) throw new Error("Fedimint ecash goes to a contact in a chat");
      const known = this.payments.get(review.id);
      if (known) return;
      await this.save({ id: review.id, linkId: review.linkId, kind: "payment", direction: "out", amount: review.amount, unit: UNIT, memo: review.memo, state: "pending", createdAt: review.createdAt, requestId: review.requestId, target: review, federation: review.provider });
    },
    publish: async (review: PaymentReview, notes: string, operationId: string) => {
      const known = this.payments.get(review.id);
      if (!known || known.linkId !== review.linkId) throw new Error("The Fedimint payment is not in the journal");
      // Written down first: from here on these notes are the only copy of that money.
      await this.save({ ...known, token: notes, fedimintOp: operationId });
      await this.host.storeMessage({ linkId: review.linkId!, id: `me_${review.createdAt}`, text: `${englishAmount(review.amount)} ${review.network === "bitcoin" ? "sats" : "test sats"} on Fedimint`, sender: "me", timestamp: review.createdAt, via: "datalink", paymentId: review.id });
      await this.sendFedimint(this.payments.get(review.id)!);
    },
    republish: async (review: PaymentReview) => { const known = this.payments.get(review.id); if (known?.token && known.state === "pending") await this.sendFedimint(known); },
    withdrawn: async (review: PaymentReview, reason: string) => {
      const known = this.payments.get(review.id);
      if (known && known.state === "pending") await this.save({ ...known, state: reason.startsWith("Redeemed") ? "settled" : "reclaimed", token: undefined, error: reason.startsWith("Redeemed") ? undefined : reason });
    },
  };

  private async sendFedimint(payment: StoredPayment): Promise<void> {
    const link = this.host.getLink(payment.linkId);
    if (!link?.supportsFedimintPayments || !payment.token) return;
    await this.sendTo(link, { id: payment.id, timestamp: payment.createdAt, requestId: payment.requestId, amount: { value: String(payment.amount), asset: UNIT }, memo: payment.memo, endpoint: [ENDPOINT.fedimint, payment.token] });
  }

  /**
   * Notes from the contact. Redeemed only when they are of a federation we joined and this chat allows Fedimint;
   * otherwise refused unredeemed, and the contact takes them back. Written down (with the notes) before redeeming:
   * an interrupted redeem is finished from the journal, never lost. The chat says it once the federation answered.
   */
  private async receiveFedimint(linkId: string, payment: Payment): Promise<void> {
    const link = this.host.getLink(linkId);
    const known = this.payments.get(payment.id);
    if (known && (known.linkId !== linkId || known.direction !== "in" || known.kind !== "payment")) { link?.sendPaymentResult({ id: payment.id, ok: false, error: "Unknown payment" }); return; }
    if (known) {
      // A retransmission: say again what happened, or finish what an interruption left.
      if (known.state === "pending" && known.token) await this.finishRedeem(known);
      const now = this.current(known);
      if (now.state !== "pending") link?.sendPaymentResult({ id: payment.id, ok: now.state === "settled", credited: now.state === "settled" ? String(now.amount) : undefined, error: now.error });
      return;
    }
    // The amount and network once the notes are read: never the amount the contact wrote beside them.
    const refuse = async (reason: string, read?: { amount: number; network?: WalletNetwork }) => {
      link?.sendPaymentResult({ id: payment.id, ok: false, error: reason });
      await this.refusalLine(linkId, `peer_${payment.timestamp}_refused`, refusedRow({ amount: read?.amount, network: read?.network, method: "fedimint", reason }), payment.timestamp);
    };
    if (!link?.allowsPayment("fedimint")) { await refuse("Fedimint is off in this chat"); return; }
    if (!this.fedimint) { await refuse("This app has no Fedimint wallet"); return; }
    if (parseSats(payment.amount.value, payment.amount.asset) === null) { await refuse("Unsupported amount"); return; }
    const notes = payment.endpoint[1];
    // The wallet that joined the notes' federation takes them, whichever network it is on.
    let found: Awaited<ReturnType<FedimintWallet["inspectNotes"]>> = null;
    for (const wallet of distinct(this.fedimint)) { found = await wallet.inspectNotes(notes).catch(() => null); if (found) break; }
    if (!found) { await refuse("These notes are from a federation I have not joined"); return; }
    const amount = fedimintSats(found.amountMsats);
    if (amount < 1) { await refuse("These notes are worth less than a sat"); return; }
    const network = this.fedimintOf(found.federation)?.federation(found.federation)?.network;
    if (network && !this.accepts(linkId, "fedimint", walletNetworkOf(network))) { await refuse(`${networkLabel(walletNetworkOf(network))} Fedimint is off in this chat`, { amount, network: walletNetworkOf(network) }); return; }
    // The same notes under another id: answered from what is known, with no new line and no new redeem.
    // Digested as the federation reads them (see fedimintNotesDigest); `bytes` and `spelled` find what earlier versions wrote down.
    const digest = fedimintNotesDigest(notes);
    const bytes = fedimintBytesDigest(notes);
    const spelled = digestHex(notes.trim());
    const before = [...this.payments.values()].find((p) => (p.notesDigest === digest || p.notesDigest === bytes || p.notesDigest === spelled) && p.direction === "in" && p.kind === "payment");
    if (before) { link.sendPaymentResult({ id: payment.id, ok: false, error: before.state === "failed" ? before.error ?? "These notes were already redeemed" : "These notes were already received" }); return; }
    // Before anything is written down or the federation asked (reading the notes asks no one): not redeemed, the contact takes them back.
    if (!this.roomForPayment(linkId)) { link.sendPaymentResult({ id: payment.id, ok: false, error: PAYMENTS_BUSY }); return; }
    // A request to the group names no federation, so notes never pay it: naming it, they are a plain payment.
    const requestId = this.paysRequest(payment.requestId, linkId);
    const paysGroup = !!requestId && !!this.payments.get(requestId)?.group;
    // The federation's network, read as the chat line reads it (unknown is test sats): every reader of the record says the same.
    await this.save({ id: payment.id, linkId, kind: "payment", direction: "in", amount, unit: UNIT, memo: payment.memo, state: "pending", createdAt: payment.timestamp, requestId: paysGroup ? undefined : requestId, federation: found.federation, token: notes, notesDigest: digest, network: fedimintNetwork(network) });
    await this.finishRedeem(this.payments.get(payment.id)!);
  }

  /** Redeems the notes of an incoming payment (once at a time), settles it, and tells the contact. */
  private finishRedeem(payment: StoredPayment): Promise<void> {
    let running = this.redeeming.get(payment.id);
    if (!running) {
      running = this.redeemOnce(payment.id).finally(() => this.redeeming.delete(payment.id));
      this.redeeming.set(payment.id, running);
    }
    return running;
  }
  private async redeemOnce(id: string): Promise<void> {
    const payment = this.payments.get(id);
    const fedimint = this.fedimintOf(payment?.federation);
    if (!payment?.token || !payment.federation || payment.state !== "pending" || !fedimint) return;
    let state: string | undefined;
    try {
      if (payment.fedimintOp) state = await fedimint.redeemState(payment.federation, payment.fedimintOp, 60_000);
      else {
        const redeemed = await fedimint.redeemNotes(payment.federation, payment.token, payment.id);
        // Asked, and the client could not say how it stands: the operation is kept, to ask it again (never a second redeem).
        await this.save({ ...this.current(payment), fedimintOp: redeemed.operationId, ...(redeemed.error !== undefined ? { error: redeemed.error } : {}) });
        state = redeemed.state;
      }
    } catch (error) {
      // The federation could not be asked: the notes stay in the journal, and the next retransmission (or start) tries again.
      await this.save({ ...this.current(payment), error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const link = this.host.getLink(payment.linkId);
    if (state === "failed") {
      await this.save({ ...this.current(payment), state: "failed", token: undefined, error: "These notes were already redeemed" });
      link?.sendPaymentResult({ id, ok: false, error: "These notes were already redeemed" });
      await this.refusalLine(payment.linkId, `peer_${payment.createdAt}_refused`, refusedRow({ amount: payment.amount, network: payment.network, method: "fedimint", reason: "These notes were already redeemed" }), payment.createdAt);
      return;
    }
    // Written once the federation took the notes (as Cashu's once the mint took the ecash); the same id on a retry.
    if (state) {
      const test = fedimintNetwork(fedimint.federation(payment.federation)?.network) === "testnet";
      await this.host.storeMessage({ linkId: payment.linkId, id: `peer_${payment.createdAt}`, text: `⚡ ${englishAmount(payment.amount)} ${test ? "test sats" : "sats"} on Fedimint`, sender: "peer", timestamp: payment.createdAt, via: "datalink", paymentId: id });
    }
    if (state !== "done") return;
    await this.save({ ...this.current(payment), state: "settled", token: undefined, error: undefined });
    // It settles our request only in full, in ecash of a federation the request named.
    const request = payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if (request?.kind === "request" && request.direction === "out" && request.linkId === payment.linkId && request.state === "pending" && payment.amount >= request.amount && (request.federations ?? []).includes(payment.federation!)) {
      await this.save({ ...request, state: "settled", federation: payment.federation });
    }
    link?.sendPaymentResult({ id, ok: true, credited: String(payment.amount) });
  }

  /** At start: incoming notes an interruption left unredeemed are redeemed now. */
  async resumeFedimint(): Promise<void> {
    for (const payment of [...this.payments.values()]) {
      // Received before the record carried its network (1.3.6 and older): its federation's, once the wallet knows it.
      if (payment.kind === "payment" && payment.direction === "in" && payment.federation && !payment.network && !payment.target) {
        const network = this.fedimintOf(payment.federation)?.federation(payment.federation)?.network;
        if (network) await this.save({ ...this.current(payment), network: fedimintNetwork(network) }).catch(() => {});
      }
      if (payment.kind === "payment" && payment.direction === "in" && payment.state === "pending" && payment.token && payment.federation) await this.finishRedeem(payment).catch(() => {});
    }
  }

  /** Our Spark payment went out: said in the chat, and the contact is told (a hint; their wallet is the proof). */
  async recordSpark(review:PaymentReview):Promise<void> {
    if(review.method!=="spark" || !review.linkId || review.state!=="settled")return;
    const known=this.payments.get(review.id);
    if(known?.state==="settled")return;
    if(known && (known.linkId!==review.linkId || known.kind!=="payment" || known.direction!=="out"))return;
    const link=this.requireLink(review.linkId);
    await this.save({id:review.id,linkId:review.linkId,kind:"payment",direction:"out",amount:review.amount,unit:UNIT,state:"settled",createdAt:review.createdAt,requestId:review.requestId,target:review,txid:review.txid});
    if(review.requestId){const request=this.payments.get(review.requestId);if(request?.linkId===review.linkId)await this.save({...request,state:"settled",txid:review.txid});}
    await this.host.storeMessage({linkId:review.linkId,id:`me_${review.createdAt}`,text:`${review.amount} ${arkSats(review.network)} on Spark`,sender:"me",timestamp:review.createdAt,via:"datalink",paymentId:review.id});
    // Replayable; it never causes another spend.
    if(link.supportsSparkPayments)await this.sendTo(link, {id:review.id,timestamp:review.createdAt,requestId:review.requestId,amount:{value:String(review.amount),asset:UNIT},endpoint:[ENDPOINT.spark,JSON.stringify({id:review.txid})]});
  }
  /** The contact says it paid one of our Spark requests. Recorded as pending until our own wallet shows it. */
  private async receiveSpark(linkId:string,payment:Payment):Promise<void> {
    if(isCheck(payment.endpoint[1])){await this.receiveCheck(linkId,payment);return;}
    const link=this.host.getLink(linkId),request=payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if(!link?.supportsSparkPayments || request?.target?.method!=="spark" || request.linkId!==linkId || request.direction!=="out" || request.kind!=="request")return;
    const existing=this.payments.get(payment.id);
    if(existing && (existing.linkId!==linkId || existing.direction!=="in" || existing.requestId!==request.id))return;
    // A receipt already recorded, sent again: a paid one is answered again, so the payer stops saying it (`receiptOwed`).
    if(existing){if(request.state==="settled")link.sendPaymentResult({id:request.id,ok:true});return;}
    if(parseSats(payment.amount.value,payment.amount.asset)!==request.amount)return;
    if(this.repeatedReceipt(link,request,payment.id))return;
    const settled=request.state==="settled";
    await this.save({id:payment.id,linkId,kind:"payment",direction:"in",amount:request.amount,unit:UNIT,state:settled?"settled":"pending",createdAt:payment.timestamp,target:request.target,requestId:request.id,txid:request.txid});
    await this.host.storeMessage({linkId,id:`peer_${payment.timestamp}`,text:`${request.amount} ${arkSats(request.target.network)} on Spark${settled?"":" — checking wallet"}`,sender:"peer",timestamp:payment.timestamp,via:"datalink",paymentId:payment.id});
    await this.reconcileSparkReceipts();
    // Paid already (its wallet saw the money before the receipt came): said at once, so the payer stops saying it.
    if(settled)link.sendPaymentResult({id:request.id,ok:true});
  }
  /**
   * A Spark request is paid when this wallet completed a receive on the invoice made for it, of at least the amount
   * asked. It settles with or without the contact's receipt, and one transfer pays one request.
   * `paced` (a wallet refresh that read nothing new): only the requests whose turn came (`sparkAsk`), and no sync at
   * all when none did; otherwise every one now.
   */
  async reconcileSparkReceipts(paced=false):Promise<void> {
    const spark=this.spark;
    if(this.checkingSpark || !spark || !distinct(spark).some(s=>s.ready()))return;
    this.checkingSpark=true;
    try {
      const now=Date.now();
      const all=[...this.payments.values()].filter(r=>r.kind==="request" && r.direction==="out" && r.state==="pending" && r.target?.method==="spark");
      this.sparkAsk.keepOnly(new Set(all.map(r=>r.id)));
      // A request whose wallet is not ready is not asked about, nor its wallet synced.
      const open=all.filter(r=>spark[walletNetworkOf(r.target!.network)].ready() && (!paced || this.sparkAsk.due(r.id,now)));
      const networks=new Set(open.map(r=>walletNetworkOf(r.target!.network)));
      for(const network of networks)if(spark[network].ready())await spark[network].sync().catch(()=>{});
      // A transfer that paid one request pays no other: every request's transfer id, read once for the pass.
      const claimed=new Set([...this.payments.values()].filter(p=>p.target?.method==="spark" && p.kind==="request" && p.txid).map(p=>p.txid!));
      for(const request of open) {
        const current=this.current(request);
        if(current.state!=="pending" || !current.target)continue;
        const wallet=spark[walletNetworkOf(current.target.network)];
        if(!wallet.ready())continue;
        const id=await wallet.received(current.target,current.amount,current.createdAt,claimed).catch(()=>undefined);
        if(!id){this.sparkAsk.missed(current.id,Date.now(),Date.now()<current.createdAt+INVOICE_PACE.fastForMs);continue;}
        this.sparkAsk.forget(current.id);
        claimed.add(id);
        await this.settleRequest(current,{txid:id});
        for(const payment of this.payments.values())if(payment.kind==="payment" && payment.direction==="in" && payment.requestId===current.id && payment.state==="pending")await this.save({...payment,state:"settled",txid:id});
      }
    } finally {this.checkingSpark=false;}
  }

  // -- internals -------------------------------------------------------------------

  private async sendEcash(
    link: PaymentLink,
    params: { linkId: string; amount: number; memo?: string; timestamp: number; requestId?: string; mints?: string[]; network?: WalletNetwork },
  ): Promise<string> {
    const id = newId();
    const memo = params.memo?.trim().slice(0, 140) || undefined;
    const record = (token: string, mint: string): StoredPayment => ({
      id,
      linkId: params.linkId,
      kind: "payment",
      direction: "out",
      amount: params.amount,
      unit: UNIT,
      memo,
      state: "pending",
      createdAt: params.timestamp,
      mint,
      token,
      requestId: params.requestId,
      network: mintNetwork(mint),
    });
    let sent: StoredPayment;
    try {
      // Written down in the same transaction that takes the ecash out of the wallet: from here on the
      // token is the only copy of that money.
      const created = await this.wallet.createToken(params.amount, params.mints, memo, record, params.network);
      sent = record(created.token, created.mint);
      this.payments.set(id, sent);
    } catch (error) {
      throw new NoEcashError(error);
    }
    this.host.onChange();
    await this.host.storeMessage(ecashLine(sent));

    try {
      await this.sendTo(link, {
        id,
        timestamp: params.timestamp,
        requestId: params.requestId,
        amount: { value: String(params.amount), asset: UNIT },
        memo,
        endpoint: [ENDPOINT.cashu, sent.token!],
      });
    } catch (error) {
      await this.reclaim(id).catch(() => {});
      throw error;
    }
    return id;
  }

  /** Re-send the same pending token/id, never make a second spend after a lost receipt. */
  /** A request of ours that was never sent (it waited for live): closed, so no replay sends it. */
  async withdraw(id: string): Promise<void> {
    const payment = this.payments.get(id);
    if (payment?.kind !== "request" || payment.direction !== "out" || payment.state !== "pending") return;
    await this.save({ ...payment, state: "failed" });
  }

  /**
   * A contact's receipt that still waits for its money, dropped by hand (its chat line was deleted here): the
   * request it answers can take another receipt. Money that does arrive still pays the request.
   */
  async dropReceipt(id: string): Promise<void> {
    const payment = this.payments.get(id), request = payment?.requestId ? this.payments.get(payment.requestId) : undefined;
    if (payment?.kind !== "payment" || payment.direction !== "in" || payment.state !== "pending" || !payment.target) return;
    if (request?.kind !== "request" || request.direction !== "out" || request.linkId !== payment.linkId || request.target?.method !== payment.target.method) return;
    await this.save({ ...payment, state: "failed", error: "Removed here" });
  }

  /**
   * A request of ours closed for good: the wallet it was paid through was removed. Nothing sends it again (replay,
   * a group edge opening), and the contact is told now when the chat is open (a request to a group: every member
   * reachable; one away is told when their chat opens, `replay`), so their app stops offering to pay it. `reason`: shown
   * here. Returns whether it was open.
   */
  async close(id: string, reason: string): Promise<boolean> {
    const request = this.payments.get(id);
    if (request?.kind !== "request" || request.direction !== "out" || request.state !== "pending") return false;
    await this.save({ ...request, state: "failed", closed: true, error: reason });
    const links = request.group ? this.host.groupLinks?.(request.group) ?? [] : [request.linkId];
    for (const linkId of links) {
      const link = this.host.getLink(linkId);
      if (link?.supportsPayments) { try { link.sendPaymentResult({ id, ok: false, error: CLOSED_TOLD, closed: true }); } catch { /* not reachable now */ } }
    }
    return true;
  }

  async replay(linkId: string): Promise<void> {
    const link = this.host.getLink(linkId);
    if (!link?.supportsPayments) return;
    // "I paid your invoice" that did not get through goes now (`InvoiceClaim`).
    for (const claim of this.claims) if (claim.linkId === linkId && !claim.pending && claim.expiresAt > Date.now()) await this.tellClaim(claim);
    // Our open requests to this edge's group reach the member now; one already paid is closed on their side while
    // fresh, as a 1:1 request is below: not the group's whole history at every edge opening.
    const group = this.host.groupOf?.(linkId);
    if (group) for (const request of this.payments.values()) {
      if (request.group !== group || request.kind !== "request" || request.direction !== "out") continue;
      if (request.state === "pending") await this.sendGroupRequest(linkId, request);
      else if (request.state === "settled" && Date.now() - request.createdAt < RECEIPT_FRESH_MS) link.sendPaymentResult({ id: request.id, ok: true });
      // Closed while this member was away: their copy is still open, with a Pay that would pay a wallet that is gone.
      // Said at every opening, whatever its age: only a wallet's removal closes one, so there are few.
      else if (request.closed) link.sendPaymentResult({ id: request.id, ok: false, error: CLOSED_TOLD, closed: true });
    }
    for (const payment of this.payments.values()) {
      if (payment.linkId !== linkId || payment.direction !== "out" || this.reclaims.has(payment.id)) continue;
      // A request of ours our wallet saw paid is said so again while fresh (as a receipt is, `receiptOwed`), whatever
      // its rail: the answer `settleRequest` sent is dropped with the chat down, and a request paid from another wallet
      // (a Fedimint request's invoice, an address paid from outside) has no token or receipt the payer says again, so
      // its copy would stay open with a Pay button that pays it twice.
      if (payment.kind === "request" && payment.state === "settled" && !payment.group && Date.now() - payment.createdAt < RECEIPT_FRESH_MS) { link.sendPaymentResult({ id: payment.id, ok: true }); continue; }
      // One closed while the contact was away, as for a group's above.
      if (payment.kind === "request" && payment.closed) { link.sendPaymentResult({ id: payment.id, ok: false, error: CLOSED_TOLD, closed: true }); continue; }
      if(payment.target?.method==='usdt') {
        if(!link.supportsUsdtPayments)continue;
        if(payment.kind==='request'&&payment.state==='pending'&&payment.target.expiresAt>Date.now())await link.sendPaymentRequest({id:payment.id,timestamp:payment.createdAt,amount:{value:String(payment.amount),asset:payment.unit},memo:payment.memo,endpoints:[[ENDPOINT.usdt,JSON.stringify(payment.target)]],ask:payment.ask});
        else if(payment.kind==='payment'&&payment.txid&&payment.state!=='failed'&&this.receiptOwed(payment))await this.sendTo(link, {id:payment.id,timestamp:payment.createdAt,requestId:payment.requestId,amount:{value:String(payment.amount),asset:payment.unit},endpoint:[ENDPOINT.usdt,JSON.stringify({txid:payment.txid})]});
        continue;
      }
      if (payment.target?.method === "bark") {
        if(!link.supportsBarkPayments)continue;
        if(payment.kind==="request" && payment.state==="pending" && payment.target.expiresAt>Date.now())await link.sendPaymentRequest({id:payment.id,timestamp:payment.createdAt,amount:{value:String(payment.amount),asset:UNIT},memo:payment.memo,endpoints:[[ENDPOINT.bark,JSON.stringify(payment.target)]],ask:payment.ask});
        else if(payment.kind==="payment" && payment.state==="settled" && this.receiptOwed(payment))await this.sendTo(link, {id:payment.id,timestamp:payment.createdAt,requestId:payment.requestId,amount:{value:String(payment.amount),asset:UNIT},endpoint:[ENDPOINT.bark,JSON.stringify({txid:payment.txid})]});
        continue;
      }
      if (payment.target?.method === "fedimint" || payment.federations) {
        if(!link.supportsFedimintPayments)continue;
        if(payment.kind==="payment" && payment.state==="pending" && payment.token)await this.sendFedimint(payment);
        else if(payment.kind==="request" && payment.state==="pending" && payment.federations?.length)await link.sendPaymentRequest({id:payment.id,timestamp:payment.createdAt,amount:{value:String(payment.amount),asset:UNIT},memo:payment.memo,ask:payment.ask,
          endpoints:[[ENDPOINT.fedimint,fedimintRequestPayload(payment.federations)],...(payment.invoice && link.allowsPayment("lightning") ? [[ENDPOINT.bolt11,payment.invoice] as [string,string]] : [])]});
        continue;
      }
      if (payment.target?.method === "spark") {
        if(!link.supportsSparkPayments)continue;
        if(payment.kind==="request" && payment.state==="pending" && payment.target.expiresAt>Date.now())await link.sendPaymentRequest({id:payment.id,timestamp:payment.createdAt,amount:{value:String(payment.amount),asset:UNIT},memo:payment.memo,endpoints:[[ENDPOINT.spark,JSON.stringify(payment.target)]],ask:payment.ask});
        else if(payment.kind==="payment" && payment.state==="settled" && this.receiptOwed(payment))await this.sendTo(link, {id:payment.id,timestamp:payment.createdAt,requestId:payment.requestId,amount:{value:String(payment.amount),asset:UNIT},endpoint:[ENDPOINT.spark,JSON.stringify({id:payment.txid})]});
        continue;
      }
      if (payment.target?.method === "bitcoin") {
        if(!link.supportsBitcoinPayments)continue;
        if(payment.kind==="request" && payment.state==="pending" && payment.target.expiresAt>Date.now())await link.sendPaymentRequest({id:payment.id,timestamp:payment.createdAt,amount:{value:String(payment.amount),asset:UNIT},memo:payment.memo,endpoints:[[ENDPOINT.bitcoin,JSON.stringify(payment.target)]],ask:payment.ask});
        else if(payment.kind==="payment" && payment.txid && payment.state!=="failed" && this.receiptOwed(payment))await this.sendTo(link, {id:payment.id,timestamp:payment.createdAt,requestId:payment.requestId,amount:{value:String(payment.amount),asset:UNIT},endpoint:[ENDPOINT.bitcoin,JSON.stringify({txid:payment.txid})]});
        continue;
      }
      if (payment.target?.method === "arkade") {
        if(!link.supportsArkPayments)continue;
        if(payment.kind==="request" && payment.state==="pending" && payment.target.expiresAt>Date.now())await link.sendPaymentRequest({id:payment.id,timestamp:payment.createdAt,amount:{value:String(payment.amount),asset:UNIT},memo:payment.memo,endpoints:[[ENDPOINT.arkade,JSON.stringify(payment.target)]],ask:payment.ask});
        else if(payment.kind==="payment" && payment.txid && payment.state==="settled" && this.receiptOwed(payment))await this.sendTo(link, {id:payment.id,timestamp:payment.createdAt,requestId:payment.requestId,amount:{value:String(payment.amount),asset:UNIT},endpoint:[ENDPOINT.arkade,JSON.stringify({txid:payment.txid})]});
        continue;
      }
      if(payment.state !== "pending")continue;
      if (payment.kind === "payment" && payment.token) {
        // Its Take it back reached the mint, whose answer was lost: the token is spent, by us.
        if (await this.cashuTakingBack(payment.id)) continue;
        // Its line, when the app ended after the token was written down and before the line was: a line already
        // there (or deleted here) stays as it is.
        await this.host.storeMessage(ecashLine(payment));
        await this.sendTo(link, {
          id: payment.id, timestamp: payment.createdAt, requestId: payment.requestId,
          amount: { value: String(payment.amount), asset: UNIT }, memo: payment.memo, endpoint: [ENDPOINT.cashu, payment.token],
        });
        this.cashuSent.add(payment.id);
      }
      else if (payment.kind === "request" && (payment.invoice || payment.mints?.length)) await link.sendPaymentRequest({
        id: payment.id, timestamp: payment.createdAt, amount: { value: String(payment.amount), asset: UNIT }, memo: payment.memo, network: paymentNetwork(payment),
        endpoints: [...(payment.invoice ? [[ENDPOINT.bolt11, payment.invoice] as [string, string]] : []), ...(payment.mints?.length ? [[ENDPOINT.cashu, cashuRequestPayload(payment.mints)] as [string, string]] : [])],
      });
    }
  }

  /**
   * Whether a receipt of ours (an on-chain, Ark, Bark, Spark or USDT payment already made) is said again on this
   * reconnect. Never once the payee said the request it answers is paid (`payeeConfirmed`): its own wallet saw the
   * money, and the receipt is only a hint. Otherwise at every reconnect while it is under `RECEIPT_FRESH_MS` old, so a
   * frame lost with a link that went down goes again, and once per run of the app after that: a payee that was away
   * when we paid still gets it the first time its chat opens, and a long history of payments made before the payee's
   * app answered them no longer goes out at every reconnect and transport switch. Call it last: it counts a send.
   */
  private receiptOwed(payment: StoredPayment): boolean {
    const request = payment.requestId ? this.payments.get(payment.requestId) : undefined;
    if (request?.payeeConfirmed && request.kind === "request" && request.direction === "in" && request.linkId === payment.linkId) return false;
    if (Date.now() - payment.createdAt < RECEIPT_FRESH_MS) return true;
    if (this.receiptsSaid.has(payment.id)) return false;
    this.receiptsSaid.add(payment.id);
    return true;
  }

  private requireLink(linkId: string): PaymentLink {
    const link = this.host.getLink(linkId);
    if (!link) throw new Error("You are offline");
    return link;
  }

  /** The latest copy: anything awaited in between may have changed the record. */
  private current(payment: StoredPayment): StoredPayment {
    return this.payments.get(payment.id) ?? payment;
  }

  private async save(payment: StoredPayment): Promise<void> {
    // A request paid after all (a payment out before the contact closed it confirmed since) is paid, not closed.
    if (payment.state === "settled" && payment.closed) payment = { ...payment, closed: undefined };
    this.payments.set(payment.id, payment);
    // Its token sealed when the profile is encrypted: ecash kept for Take it back can still be spent.
    const row = await sealRow(STORES.payments, payment);
    await committed((await store(STORES.payments, "readwrite")).put(row));
    this.host.onChange();
  }

  /**
   * The record a contact means by a payment id on the wire: the one of its own chat. A contact whose id another
   * chat's record already holds has its own under an alias (`paymentAlias`), so it never takes, hides or answers
   * for that record. Otherwise the record of that id, whichever chat it is (its caller checks the chat).
   */
  private find(linkId: string, id: string): StoredPayment | undefined {
    const plain = this.payments.get(id);
    return plain && plain.linkId !== linkId ? this.payments.get(paymentAlias(id, linkId)) ?? plain : plain;
  }

  /** Where a contact's request is kept: under its own id, unless another chat's record holds that id already. */
  private keyFor(linkId: string, id: string): string {
    const plain = this.payments.get(id);
    return plain && plain.linkId !== linkId ? paymentAlias(id, linkId) : id;
  }

  /** A payment on the wire: the request it answers named as the contact named it. */
  private sendTo(link: PaymentLink, payment: Payment): Promise<void> {
    return link.sendPayment(payment.requestId ? { ...payment, requestId: paymentWireId(payment.requestId) } : payment);
  }
}
