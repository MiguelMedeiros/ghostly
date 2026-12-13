import { keccak_256 } from "@noble/hashes/sha3.js";
import { ETHEREUM_USDT, SEPOLIA_TEST_USDT, trimEndOf, type WalletNetwork } from "@ghostly/core";
import { aroundAddress, cut, insideUrl, trimUriEnd, URI_MAX_CHARS } from "./money-text";

/** The EVM chains a USDT wallet here runs on, by EIP-155 chain ID. */
export const USDT_CHAINS: Record<number, { name: string; network: WalletNetwork }> = {
  1: { name: "Ethereum", network: "mainnet" },
  11155111: { name: "Sepolia", network: "testnet" },
  31337: { name: "Local chain", network: "testnet" },
};

/**
 * A USDT payment address. A bare `0x…` string could be anything on any EVM chain, so it only counts with USDT
 * named next to it, and then its chain is unknown (`network` absent): shown, never paid. An EIP-681 link says
 * its chain; a `transfer` link names the token and the amount too.
 */
export interface UsdtRequest {
  recipient: string;
  chainId?: number;
  /** Absent: the chain is not stated, or not one of `USDT_CHAINS`. */
  network?: WalletNetwork;
  /** The token contract a `transfer` link names. */
  token?: string;
  /** In USDT's base units (6 decimals), from a `transfer` link of the chain's known USDT only. */
  amount?: bigint;
  /**
   * When it came in an `ethereum:` link: that link rebuilt from what was read here (no `value`, no second amount).
   * Absent for a `transfer` link on a chain whose USDT is not known: its contract can't be checked.
   */
  uri?: string;
}

/**
 * EIP-55: an all-lower or all-upper address has no checksum; a mixed-case one must match it. The zero address is
 * refused: whatever is sent there is burnt.
 */
export function isEvmAddress(address: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || /^0x0{40}$/.test(address)) return false;
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  const hash = keccak_256(new TextEncoder().encode(body.toLowerCase()));
  for (let i = 0; i < 40; i++) {
    const nibble = (hash[i >> 1] >> (i % 2 ? 0 : 4)) & 0xf;
    const c = body[i];
    if (/[a-f]/.test(c) && nibble >= 8) return false;
    if (/[A-F]/.test(c) && nibble < 8) return false;
  }
  return true;
}

/** An EIP-681 number (`1500000`, `1.5e6`): an exact whole number, or null. */
export function eip681Number(value: string): bigint | null {
  const match = /^(\d+)(?:\.(\d+))?(?:e(\d{1,3}))?$/i.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? "", exponent = Number(match[3] ?? "0");
  // Its zeros off in one pass (`trimEndOf`): a `/0+$/` retried from every zero of a long run that does not end it.
  if (trimEndOf(fraction, "0").length > exponent) return null;
  return BigInt(match[1] + fraction.padEnd(exponent, "0").slice(0, exponent));
}

const KNOWN_USDT: Record<number, string> = { 1: ETHEREUM_USDT.toLowerCase(), 11155111: SEPOLIA_TEST_USDT.toLowerCase() };
const USDT_WORD = /(?<![A-Za-z0-9])usdt(?![A-Za-z0-9])/i;
const EIP681 = /(?<![A-Za-z0-9])ethereum:(?:pay-)?(0x[0-9a-fA-F]{40})(?:@(\d{1,12}))?(?:\/([A-Za-z_]\w*))?(\?[^\s<>"'`]*)?/gi;
const BARE = /(?<![A-Za-z0-9])0x[0-9a-fA-F]{40}(?![A-Za-z0-9])/g;

function chainOf(chainId: number | undefined): Pick<UsdtRequest, "chainId" | "network"> {
  if (chainId === undefined) return {};
  const known = USDT_CHAINS[chainId];
  return known ? { chainId, network: known.network } : { chainId };
}

/** A USDT address in a message: an `ethereum:` link, or a bare `0x…` address with "USDT" in the message. */
export function findUsdtAddress(text: string): { request: UsdtRequest; rest: string } | null {
  const mentioned = USDT_WORD.test(text);
  for (const match of text.matchAll(EIP681)) {
    if (match[0].length > URI_MAX_CHARS) continue;
    const uri = trimUriEnd(match[0]);
    const [, target, chain, fn, query] = match;
    const params = new URLSearchParams((query ?? "").slice(1).replace(/\+/g, "%2B"));
    const chainId = chain === undefined ? undefined : Number(chain);
    let request: UsdtRequest | null = null;
    if (fn?.toLowerCase() === "transfer") {
      const recipient = params.get("address") ?? "";
      if (!isEvmAddress(target) || !isEvmAddress(recipient)) continue;
      const token = target.toLowerCase();
      const usdt = chainId === undefined ? undefined : KNOWN_USDT[chainId];
      // Where this chain's USDT is known, another token is not this card's, whatever the message says. Elsewhere
      // only USDT named makes it one, and the contract can't be checked: no amount read with USDT's decimals, and
      // the QR is the recipient's address, never that contract's transfer.
      if (usdt ? usdt !== token : !mentioned) continue;
      if (!usdt) {
        request = { recipient, ...chainOf(chainId), token };
      } else {
        const raw = params.get("uint256");
        const amount = raw === null ? null : eip681Number(trimUriEnd(raw));
        const kept = amount && amount > 0n ? amount : undefined;
        const rebuilt = `ethereum:${token}@${chainId}/transfer?address=${recipient}${kept ? `&uint256=${kept}` : ""}`;
        request = { recipient, ...chainOf(chainId), token, ...(kept ? { amount: kept } : {}), uri: rebuilt };
      }
    } else if (!fn && mentioned && isEvmAddress(target)) {
      // A plain `ethereum:` link to an address, with USDT named: its `value` is ether, not USDT, so no amount.
      request = { recipient: target, ...chainOf(chainId), uri: `ethereum:${target}${chainId === undefined ? "" : `@${chainId}`}` };
    }
    if (request) return { request, rest: cut(text, match.index!, uri.length) };
  }
  // A link this could not read is not searched for a bare address: it would find the token's or a mangled one.
  if (!mentioned || /(?<![A-Za-z0-9])ethereum:/i.test(text)) return null;
  for (const match of text.matchAll(BARE)) {
    if (!insideUrl(text, match.index!) && isEvmAddress(match[0])) return { request: { recipient: match[0] }, rest: aroundAddress(text, match.index!, match[0].length) };
  }
  return null;
}
