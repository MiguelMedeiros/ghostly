import { decodeBolt11, isBitcoinAddress, type BitcoinNetwork, type Bolt11Invoice, type WalletNetwork } from "@ghostly/core";
import { aroundAddress, insideUrl, trimUriEnd, URI_MAX_CHARS } from "./money-text";

/**
 * The chain an address is for, as far as its prefix says. `tb1…` and the base58 test prefixes are shared by
 * testnet, signet and Mutinynet (and a base58 test address by regtest too), so `testnet` means "one of those".
 */
export type AddressChain = "bitcoin" | "testnet" | "regtest";

export interface OnchainRequest {
  address: string;
  chain: AddressChain;
  /** Real money or test coins: `bc1…`, `1…`, `3…` are real money; every other prefix is a test network. */
  network: WalletNetwork;
  /** BIP 21 `amount`, in whole sats. */
  amountSat?: number;
  label?: string;
  message?: string;
  /**
   * BIP 21 `lightning=`: the same payment as a BOLT 11 invoice, for a wallet that pays Lightning. Only kept when it
   * is the same payment: the address's network, the link's amount, and a link that may be paid at all.
   */
  lightning?: Bolt11Invoice;
  /** A `req-` parameter this app does not understand: BIP 21 says such a link must not be paid. */
  unsupported?: string[];
  /**
   * When the address came in a `bitcoin:` link: that link rebuilt from what was read above, never the text as
   * written, so a wallet that scans or opens it gets what the card shows (no dropped leg, no second amount).
   */
  uri?: string;
}

/** Which chain an address is valid on (checksum, witness version, length), or null when it is none. */
export function addressChain(address: string): AddressChain | null {
  if (isBitcoinAddress(address, "bitcoin")) return "bitcoin";
  // Regtest first: `bcrt1…` is only regtest, and a base58 test address is testnet's as much as regtest's.
  if (/^bcrt1/i.test(address) && isBitcoinAddress(address, "regtest")) return "regtest";
  if (isBitcoinAddress(address, "testnet")) return "testnet";
  return null;
}

/** Whether a wallet on `walletChain` can pay an address of `chain`: `tb1…` works on testnet, signet and Mutinynet. */
export function chainAccepts(walletChain: string, address: string): boolean {
  return isBitcoinAddress(address, walletChain as BitcoinNetwork);
}

/** Words shaped like a Bitcoin address: bech32 (one case) and base58. The checksum decides. */
const SEGWIT_WORD = /(?<![A-Za-z0-9])(?:bc|tb|bcrt)1[02-9ac-hj-np-z]{8,87}(?![A-Za-z0-9])|(?<![A-Za-z0-9])(?:BC|TB|BCRT)1[02-9AC-HJ-NP-Z]{8,87}(?![A-Za-z0-9])/g;
const BASE58_WORD = /(?<![A-Za-z0-9])[123mn][1-9A-HJ-NP-Za-km-z]{25,34}(?![A-Za-z0-9])/g;

/** A bare address anywhere in a message, checksum-validated; among other words it stays in the text (`aroundAddress`). */
export function findBitcoinAddress(text: string): { request: OnchainRequest; rest: string } | null {
  for (const pattern of [SEGWIT_WORD, BASE58_WORD]) {
    for (const match of text.matchAll(pattern)) {
      const chain = insideUrl(text, match.index!) ? null : addressChain(match[0]);
      if (!chain) continue;
      return { request: { address: match[0], chain, network: chain === "bitcoin" ? "mainnet" : "testnet" }, rest: aroundAddress(text, match.index!, match[0].length) };
    }
  }
  return null;
}

/** BIP 21 `amount`: decimal bitcoin, at most 8 decimals, no exponent. Whole sats, or null when it is not one. */
export function btcToSats(value: string): number | null {
  const match = /^(\d{1,8})(?:\.(\d{0,8}))?$/.exec(value) ?? /^()\.(\d{1,8})$/.exec(value);
  if (!match) return null;
  const sats = Number(match[1] || "0") * 100_000_000 + Number((match[2] ?? "").padEnd(8, "0"));
  return sats > 0 && sats <= 21_000_000 * 100_000_000 ? sats : null;
}

/** Whole sats as a BIP 21 `amount`: decimal bitcoin, no trailing zeros. */
export function satsToBtc(sats: number): string {
  const fraction = String(sats % 100_000_000).padStart(8, "0").replace(/0+$/, "");
  return String(Math.floor(sats / 100_000_000)) + (fraction ? `.${fraction}` : "");
}

/** `encodeURIComponent` that never throws: half of a character pair (a label cut at its limit, or sent that way) is left out. */
function encoded(text: string): string {
  // `encodeURIComponent` leaves ! ' ( ) * ~ as they are; the extension and Desktop open a link made of letters, digits
  // and ?=&%.:_- only (apps/extension/src/background.ts, apps/desktop/src/commands.rs `is_payment_link`).
  return encodeURIComponent(text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (found) => (found.length === 2 ? found : "")))
    .replace(/[!'()*~]/g, (found) => `%${found.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** A `bitcoin:` link from read fields only: what a card hands to a wallet (QR, Open in wallet). */
export function bip21Uri(address: string, fields: { amountSat?: number; label?: string; message?: string; lightning?: string; ark?: string; unsupported?: [string, string][] }): string {
  const params: string[] = [];
  if (fields.ark) params.push(`ark=${fields.ark}`);
  if (fields.amountSat !== undefined) params.push(`amount=${satsToBtc(fields.amountSat)}`);
  // What made the card refuse to pay (an unreadable amount, an unknown `req-`) goes along, so a wallet refuses too.
  for (const [name, value] of fields.unsupported ?? []) params.push(`${encoded(name)}=${encoded(value)}`);
  if (fields.label) params.push(`label=${encoded(fields.label)}`);
  if (fields.message) params.push(`message=${encoded(fields.message)}`);
  if (fields.lightning) params.push(`lightning=${fields.lightning}`);
  return `bitcoin:${address}${params.length ? `?${params.join("&")}` : ""}`;
}

/** What a `bitcoin:` link carries, before this app picks what to show. */
export interface Bip21 {
  uri: string;
  address: string;
  params: Map<string, string>;
  index: number;
}

const BIP21 = /(?<![A-Za-z0-9])bitcoin:[^\s<>"'`]+/gi;

/** Every `bitcoin:` link in the text, parameters decoded (names lower-cased, the first of a repeated one kept). */
export function findBip21(text: string): Bip21[] {
  const found: Bip21[] = [];
  for (const match of text.matchAll(BIP21)) {
    if (match[0].length > URI_MAX_CHARS || insideUrl(text, match.index!)) continue;
    const uri = trimUriEnd(match[0]);
    const body = uri.slice("bitcoin:".length);
    const query = body.indexOf("?");
    const address = (query < 0 ? body : body.slice(0, query)).replace(/^\/\//, "");
    const params = new Map<string, string>();
    if (query >= 0) {
      for (const pair of body.slice(query + 1).split("&")) {
        if (!pair) continue;
        const eq = pair.indexOf("=");
        const name = (eq < 0 ? pair : pair.slice(0, eq)).toLowerCase();
        let value = eq < 0 ? "" : pair.slice(eq + 1);
        try { value = decodeURIComponent(value.replace(/\+/g, "%20")); } catch { /* kept as written */ }
        if (!params.has(name)) params.set(name, value);
      }
    }
    // A parameter this app reads, written as required (`req-amount`), is read as that parameter: a value left unread
    // would make a link for an amount one for any amount. Given both ways with two values, the `req-` one stays, so
    // the link is not paid.
    for (const [name, value] of [...params]) {
      const known = name.slice(4);
      if (!name.startsWith("req-") || !KNOWN.has(known)) continue;
      if (!params.has(known)) params.set(known, value);
      if (params.get(known) === value) params.delete(name);
    }
    found.push({ uri, address, params, index: match.index! });
  }
  return found;
}

/** Whether the text holds a `bitcoin:` link too long to read (`findBip21` leaves it out). */
export function hasLongBip21(text: string): boolean {
  for (const match of text.matchAll(BIP21)) if (match[0].length > URI_MAX_CHARS && !insideUrl(text, match.index!)) return true;
  return false;
}

/** Parameters this app reads, also written as required (`findBip21` reads `req-amount` as `amount`). */
const KNOWN = new Set(["amount", "label", "message", "lightning", "lno", "ark"]);

/**
 * The `req-` parameters of a link this app does not understand (BIP 21), or a known one given twice with two values:
 * with any, no leg of the link is paid.
 */
export function unknownRequired(link: Bip21): string[] {
  return [...link.params.keys()].filter((name) => name.startsWith("req-"));
}

/**
 * A `bitcoin:` link to an address: its amount, label, message and Lightning fallback. Null when the address is
 * missing or its checksum is wrong (a link carrying only `lightning=`, `lno=` or `ark=` is read by those parsers).
 */
export function onchainFromBip21(link: Bip21): OnchainRequest | null {
  const chain = link.address ? addressChain(link.address) : null;
  if (!chain) return null;
  const network: WalletNetwork = chain === "bitcoin" ? "mainnet" : "testnet";
  const request: OnchainRequest = { address: link.address, chain, network };
  const amount = link.params.get("amount");
  if (amount !== undefined) {
    const sats = btcToSats(amount);
    // An amount this cannot read is not guessed at: the link is shown, not paid.
    if (sats === null) request.unsupported = ["amount"];
    else request.amountSat = sats;
  }
  const label = link.params.get("label")?.trim(), message = link.params.get("message")?.trim();
  if (label) request.label = label.slice(0, 140);
  if (message) request.message = message.slice(0, 140);
  const invoice = link.params.get("lightning");
  const decoded = invoice ? decodeBolt11(invoice) : null;
  // A fallback on another network than the address, or for another amount than the link's (or for any amount when
  // the link names one), is not the same payment: left out. So is the fallback of a link that must not be paid.
  const samePayment = !!decoded && (decoded.network === "bitcoin") === (network === "mainnet") && (decoded.amountSat ?? undefined) === request.amountSat;
  if (decoded && samePayment && !request.unsupported && !unknownRequired(link).length) request.lightning = decoded;
  const unknown = unknownRequired(link);
  if (unknown.length) request.unsupported = [...(request.unsupported ?? []), ...unknown];
  // Rebuilt, not the contact's text: a leg left out above (`lno=`, `ark=`, a fallback on another network) or a
  // repeated parameter must not reach a wallet that reads the link its own way.
  const unsupported = (request.unsupported ?? []).map((name): [string, string] => [name, link.params.get(name) ?? ""]);
  request.uri = bip21Uri(link.address, { amountSat: request.amountSat, label: request.label, message: request.message, lightning: request.lightning?.invoice, unsupported });
  return request;
}
