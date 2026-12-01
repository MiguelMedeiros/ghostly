import {
  validateCashuOnchainDestination,
  type BitcoinNetwork,
  type WalletNetwork,
} from "@ghostly/core";
import type { PendingOnchainSwapView } from "../../lib/platform";
import { btcToSats, findBip21, hasLongBip21 } from "../../lib/parse/money-bitcoin";
import { cut } from "../../lib/parse/money-text";

export type CashuOnchainUiSwapState =
  | PendingOnchainSwapView["state"]
  | "quoting"
  | "htlc_locked"
  | "claim_pending"
  | "failed_recoverable";

export type CashuOnchainSwapItem = Omit<PendingOnchainSwapView, "state"> & {
  state: CashuOnchainUiSwapState;
};

export type CashuOnchainTarget =
  | { source: "bdk"; openedViaPill?: boolean }
  | {
      source: "explicit";
      address: string;
      bitcoinNetwork?: BitcoinNetwork;
      initialAmountSat?: number;
      initialNote?: string;
    };

export type CashuOnchainInputRoute =
  | { kind: "none" }
  | { kind: "refused" }
  | {
      kind: "onchain";
      address: string;
      bitcoinNetwork?: BitcoinNetwork;
      amountSat?: number;
      note?: string;
    }
  | {
      kind: "network-mismatch";
      address: string;
      addressMode: WalletNetwork;
    }
  | {
      kind: "invalid-address";
      reason: string;
    };

const ALLOWED_BIP21_REQ_PARAMS = new Set(["req-amount", "req-label", "req-message"]);

const CANDIDATE_ADDRESS_RE =
  /^(?:(?:bc|tb|bcrt)1[02-9ac-hj-np-z]{6,90}|(?:BC|TB|BCRT)1[02-9AC-HJ-NP-Z]{6,90}|[123mn][1-9A-HJ-NP-Za-km-z]{24,36})$/;
const BECH32_PREFIX_RE = /^(?:bc|tb|bcrt)1/i;

function decodeBip21ParamValue(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, "%20"));
  } catch {
    return raw;
  }
}

/**
 * Inspects Cashu Send text for a Bitcoin Layer 1 address or `bitcoin:` BIP-21 URI (without `lightning=`),
 * keeping `routeSend` for Lightning cards completely unchanged.
 */
export function detectCashuOnchainInput(input: string, walletMode: WalletNetwork): CashuOnchainInputRoute {
  const trimmed = input.trim();
  if (!trimmed) return { kind: "none" };

  if (/^bitcoin:/i.test(trimmed)) {
    if (hasLongBip21(trimmed)) return { kind: "refused" };
    const links = findBip21(trimmed);
    if (links.length !== 1) return { kind: "none" };
    const link = links[0]!;
    if (cut(trimmed, link.index, link.uri.length).trim() !== "") return { kind: "none" };
    // If a `lightning=` parameter was supplied, `routeSend` owns validating or rejecting it.
    if (link.params.has("lightning") || link.params.has("req-lightning")) return { kind: "none" };
    if (!link.address) return { kind: "refused" };

    const body = link.uri.slice("bitcoin:".length);
    const queryIdx = body.indexOf("?");
    let parsedAmountSat: number | undefined;
    if (queryIdx >= 0) {
      for (const pair of body.slice(queryIdx + 1).split("&")) {
        if (!pair) continue;
        const eq = pair.indexOf("=");
        const name = (eq < 0 ? pair : pair.slice(0, eq)).toLowerCase();
        const value = eq < 0 ? "" : decodeBip21ParamValue(pair.slice(eq + 1));

        // BIP-21: reject any mandatory `req-*` parameter other than `req-amount`, `req-label`, `req-message`.
        if (name.startsWith("req-") && !ALLOWED_BIP21_REQ_PARAMS.has(name)) {
          return { kind: "refused" };
        }
        // Reject unreadable or duplicate conflicting `amount` / `req-amount` values.
        if (name === "amount" || name === "req-amount") {
          const sats = btcToSats(value);
          if (sats === null) return { kind: "refused" };
          if (parsedAmountSat !== undefined && parsedAmountSat !== sats) {
            return { kind: "refused" };
          }
          parsedAmountSat = sats;
        }
      }
    }

    const validated = validateCashuOnchainDestination(link.address, walletMode);
    if (!validated.ok) {
      if (validated.code === "network_mismatch") {
        return {
          kind: "network-mismatch",
          address: link.address,
          addressMode: walletMode === "mainnet" ? "testnet" : "mainnet",
        };
      }
      return { kind: "invalid-address", reason: validated.reason };
    }

    const note = (link.params.get("message") ?? link.params.get("label") ?? "").trim();
    return {
      kind: "onchain",
      address: validated.destination.address,
      ...(validated.destination.bitcoinNetwork !== undefined
        ? { bitcoinNetwork: validated.destination.bitcoinNetwork }
        : {}),
      ...(parsedAmountSat !== undefined ? { amountSat: parsedAmountSat } : {}),
      ...(note ? { note } : {}),
    };
  }

  if (!CANDIDATE_ADDRESS_RE.test(trimmed)) {
    if (BECH32_PREFIX_RE.test(trimmed) && !/\s/.test(trimmed)) {
      return { kind: "invalid-address", reason: "Invalid bech32 Bitcoin address" };
    }
    return { kind: "none" };
  }

  const validated = validateCashuOnchainDestination(trimmed, walletMode);
  if (!validated.ok) {
    if (validated.code === "network_mismatch") {
      return {
        kind: "network-mismatch",
        address: trimmed,
        addressMode: walletMode === "mainnet" ? "testnet" : "mainnet",
      };
    }
    if (BECH32_PREFIX_RE.test(trimmed)) {
      return { kind: "invalid-address", reason: validated.reason };
    }
    return { kind: "none" };
  }

  return {
    kind: "onchain",
    address: validated.destination.address,
    ...(validated.destination.bitcoinNetwork !== undefined
      ? { bitcoinNetwork: validated.destination.bitcoinNetwork }
      : {}),
  };
}

/** Public mempool explorer URL for an on-chain Bitcoin transaction id, or null on local regtest. */
export function onchainExplorerTxUrl(
  txid: string | undefined,
  walletMode: WalletNetwork,
  bitcoinNetwork?: string,
): string | null {
  const clean = txid?.trim().toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(clean)) return null;
  if (walletMode !== "testnet") return `https://mempool.space/tx/${clean}`;
  if (bitcoinNetwork === "regtest") return null;
  if (bitcoinNetwork === "mutinynet") return `https://mutinynet.com/tx/${clean}`;
  if (bitcoinNetwork === "testnet") return `https://mempool.space/testnet4/tx/${clean}`;
  return `https://mempool.space/signet/tx/${clean}`;
}

export function shortTxid(txid: string): string {
  const clean = txid.trim();
  return clean.length > 18 ? `${clean.slice(0, 10)}…${clean.slice(-8)}` : clean;
}
