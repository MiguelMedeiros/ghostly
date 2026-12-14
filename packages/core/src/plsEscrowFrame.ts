import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hexToBytes as fromHex } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBitcoinAddress, type BitcoinAddressInfo } from "./bitcoinScript";
import { utf8Encode } from "./bytes";
import { MESSAGE_CLOCK_SKEW_MS } from "./messageTime";
import { hasVisible, sanitizeDisplayText } from "./text";

/**
 * WISP 208 (`pls-escrow/1`) as a message reads it: the escrow constants and limits, the wire frames and their strict
 * parser (`parseEscrowFrame`, which checks the role-binding signatures it carries), and the one fence scan for
 * ```` ```pls-escrow ````, ```` ```pls-escrow-card ```` and ```` ```pls-market ```` blocks.
 *
 * Kept apart from `plsEscrow.ts` (the Taproot tree, PSBTs, sighashes, the state machine, market listings) so a status card
 * and the timeline's escrow filter, which run for every message, don't bring the whole escrow machine into an app's
 * first load: `plsEscrow.ts` passes all of this on, and loads with the escrow engine.
 */

export const PLS_ESCROW_PAYMENT_METHOD = "payments.escrow.taproot/1" as const;

/** Default policy guardrail: Mainnet (`bitcoin`) is off unless a caller explicitly opts in via `options.allowMainnet`. */
export const ESCROW_MAINNET_ENABLED = false as const;

export const ESCROW_TEST_NETWORKS = ["signet", "mutinynet", "testnet", "testnet4", "regtest"] as const;
export const ESCROW_NETWORKS = [...ESCROW_TEST_NETWORKS, "bitcoin"] as const;
export type EscrowNetwork = (typeof ESCROW_NETWORKS)[number];
export type EscrowNetworkInput = EscrowNetwork | "mainnet";

export const ESCROW_COLLATERAL_TYPES = ["taproot-v0", "taproot-csv-v1"] as const;
export type EscrowCollateralType = (typeof ESCROW_COLLATERAL_TYPES)[number];

export const ESCROW_ROLES = ["buyer", "seller", "arbitrator"] as const;
export type EscrowRole = (typeof ESCROW_ROLES)[number];

export const ESCROW_STATES = [
  "proposed",
  "joined",
  "funded_mempool",
  "funded_confirmed",
  "settling",
  "disputed",
  "settled",
  "cancelled",
] as const;
export type EscrowState = (typeof ESCROW_STATES)[number];

export const ESCROW_SPEND_INTENTS = ["release", "refund", "dispute_award"] as const;
export type EscrowSpendIntent = (typeof ESCROW_SPEND_INTENTS)[number];

export const ESCROW_LIMITS = {
  /** Minimum contract collateral (and optional seller bond when non-zero) in satoshis. */
  dustSats: 546,
  /** Minimum P2TR settlement output in satoshis (aligned with `pls-agent` `DUST_FLOOR_SATS = 546`). */
  p2trOutputDustSats: 546,
  /** 21,000,000 BTC in satoshis (well within IEEE-754 safe integers). */
  maxSats: 2_100_000_000_000_000,
  /** Default maximum miner fee share of collateral (`pls-core::spend::DEFAULT_MAX_FEE_PERCENT`). */
  defaultMaxFeePercent: 10,
  /** Minimum Bitcoin network relay fee rate in sat/vB. */
  minRelaySatPerVb: 1,
  /** Maximum relative CSV timelock (~1 year at 10-minute blocks). */
  maxTimelockBlocks: 52_560,
  /** Bounds of an escrow's `minConfirmations` (144 blocks is about a day). */
  minMinConfirmations: 1,
  maxMinConfirmations: 144,
  /** Highest block-height `nLockTime` before Bitcoin consensus interprets `>= 500_000_000` as Unix time. */
  maxBlockHeightLockTime: 499_999_999,
  /** Bounds `C(arbitrators, quorum)` leaf generation so peers cannot trigger combinatorial tree DoS. */
  maxArbitrators: 7,
  maxUtxos: 64,
  maxOutputs: 8,
  maxPsbtCandidates: 32,
  maxPsbtHexChars: 48 * 1024,
  maxEvidence: 8,
  maxFrameBytes: 32 * 1024,
  maxTitleChars: 120,
  maxReasonChars: 500,
  maxFileNameChars: 255,
  maxJsonDepth: 12,
  maxMarketTitleChars: 140,
  maxMarketSummaryChars: 280,
  maxMarketDescriptionChars: 2000,
  /** Upper ceiling on `pls-market/1` Unix-second `createdAt` (`< 1e10`, rejecting ms values and `MAX_SAFE_INTEGER`). */
  maxMarketCreatedAtSec: 9_999_999_999,
  /** Default future clock skew tolerance in seconds (`300s`, matching `MESSAGE_CLOCK_SKEW_MS`). */
  marketClockSkewSec: Math.floor(MESSAGE_CLOCK_SKEW_MS / 1000),
} as const;

export type EscrowErrorCode =
  | "mainnet_disabled"
  | "unknown_network"
  | "network_mismatch"
  | "invalid_pubkey"
  | "duplicate_pubkey"
  | "invalid_quorum"
  | "invalid_terms_hash"
  | "dust_amount"
  | "amount_out_of_range"
  | "invalid_timelock"
  | "invalid_collateral_type"
  | "address_mismatch"
  | "invalid_address"
  | "address_in_use"
  | "invalid_signature"
  | "incomplete_signatures"
  | "invalid_psbt_or_tx"
  | "foreign_utxo"
  | "mismatched_outputs"
  | "fee_below_relay_floor"
  | "fee_above_cap"
  | "invalid_frame"
  | "invalid_transition";

export class PlsEscrowError extends Error {
  readonly code: EscrowErrorCode;

  constructor(code: EscrowErrorCode, message: string) {
    super(message);
    this.name = "PlsEscrowError";
    this.code = code;
  }
}

export interface EscrowPolicyOptions {
  /** Explicit per-profile opt-in for Mainnet (`bitcoin`) Protected Payments (`false` when omitted). */
  readonly allowMainnet?: boolean;
}

export function isEscrowMainnetAllowed(options?: EscrowPolicyOptions): boolean {
  return options?.allowMainnet === true || ESCROW_MAINNET_ENABLED;
}

// The exported `*_RE` patterns and the helpers below without a doc comment are shared with plsEscrow.ts only: it passes
// on this module's public names one by one, not these.
export const HEX64_ANY_RE = /^[0-9a-fA-F]{64}$/;
const HEX66_ANY_RE = /^0[23][0-9a-fA-F]{64}$/;
export const HEX128_ANY_RE = /^[0-9a-fA-F]{128}$/;
export const CONTRACT_ID_RE = /^esc_[a-z0-9]{8,48}$/;
export const PROPOSAL_ID_RE = /^sp_[a-z0-9_-]{8,48}$/;
export const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Safe-JSON guard: a plain `{}` / `Object.create(null)` object (no array, class instance or exotic prototype). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Safe-JSON guard: true when `obj` has an own `__proto__`, `constructor` or `prototype` key. */
export function hasForbiddenKey(obj: Record<string, unknown>): boolean {
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
  }
  return false;
}

export function safeTokenPreview(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 64);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return typeof value;
}

/** Iterative `O(n)` UTF-16 JSON container nesting check (`O(1)` call stack) run before `JSON.parse`. */
export function exceedsJsonNestingDepth(jsonText: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < jsonText.length; i++) {
    const ch = jsonText.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 0x5c) {
        escaped = true;
      } else if (ch === 0x22) {
        inString = false;
      }
      continue;
    }
    if (ch === 0x22) {
      inString = true;
    } else if (ch === 0x7b || ch === 0x5b) {
      depth++;
      if (depth > maxDepth) return true;
    } else if (ch === 0x7d || ch === 0x5d) {
      if (depth > 0) depth--;
    }
  }
  return false;
}

/**
 * Iterative heap-worklist depth and node-count check (`O(1)` JS call stack) run before `JSON.stringify`
 * or `writePlsCanonicalJson` so deeply nested arrays/objects or cycles never throw `RangeError`.
 */
export function exceedsObjectDepthOrNodeCap(root: unknown, maxDepth: number, maxNodes = 4_096): boolean {
  if (typeof root !== "object" || root === null) return false;
  const stack: { node: unknown; depth: number; ancestors: Set<object> }[] = [
    { node: root, depth: 0, ancestors: new Set<object>() },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const { node, depth, ancestors } = cur;
    if (typeof node !== "object" || node === null) continue;
    if (depth > maxDepth) return true;
    if (ancestors.has(node)) return true;
    visited++;
    if (visited > maxNodes) return true;

    if (Array.isArray(node)) {
      if (node.length > maxNodes) return true;
      if (depth + 1 > maxDepth && node.length > 0) {
        for (let i = 0; i < node.length; i++) {
          const item = node[i];
          if (typeof item === "object" && item !== null) return true;
        }
        continue;
      }
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(node);
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (typeof item === "object" && item !== null) {
          stack.push({ node: item, depth: depth + 1, ancestors: nextAncestors });
        }
      }
    } else if (isPlainObject(node)) {
      const keys = Object.keys(node);
      if (keys.length > maxNodes) return true;
      if (depth + 1 > maxDepth && keys.length > 0) {
        for (const k of keys) {
          const item = node[k];
          if (typeof item === "object" && item !== null) return true;
        }
        continue;
      }
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(node);
      for (const k of keys) {
        const item = node[k];
        if (typeof item === "object" && item !== null) {
          stack.push({ node: item, depth: depth + 1, ancestors: nextAncestors });
        }
      }
    }
  }
  return false;
}

/** True when a role peer slot in `escrow.propose` is an unpinned open placeholder (`"*"` or `"open:<role>"`). */
export function isUnpinnedEscrowPeer(peer: string, role?: EscrowRole): boolean {
  if (typeof peer !== "string") return false;
  const trimmed = peer.trim();
  if (trimmed === "*") return true;
  if (role !== undefined) return trimmed === `open:${role}`;
  return trimmed === "open:buyer" || trimmed === "open:seller" || trimmed === "open:arbitrator";
}

/** Validates and normalizes a 64-char x-only hex or 66-char compressed secp256k1 pubkey to 64-char lowercase hex. */
export function normalizeEscrowXonlyPubkey(input: string): string {
  if (typeof input !== "string") {
    throw new PlsEscrowError("invalid_pubkey", "Public key must be a hex string");
  }
  const trimmed = input.trim();
  let xHex: string;
  if (HEX66_ANY_RE.test(trimmed)) {
    xHex = trimmed.slice(2).toLowerCase();
  } else if (HEX64_ANY_RE.test(trimmed)) {
    xHex = trimmed.toLowerCase();
  } else {
    throw new PlsEscrowError("invalid_pubkey", "Public key must be 64 x-only or 66 compressed hex characters");
  }
  try {
    const x = BigInt(`0x${xHex}`);
    if (x <= 0n || x >= secp256k1.Point.Fp.ORDER) {
      throw new Error("x out of field range");
    }
    const point = schnorr.utils.lift_x(x);
    if (point.equals(secp256k1.Point.ZERO)) {
      throw new Error("point at infinity");
    }
  } catch {
    throw new PlsEscrowError("invalid_pubkey", `Invalid secp256k1 public key: ${xHex.slice(0, 12)}...`);
  }
  return xHex;
}

/** Domain-separated digest binding a Ghostly peer/member key to a secp256k1 x-only role key on a contract. */
export function escrowRoleBindDigest(
  contractId: string,
  role: EscrowRole,
  ghostlyPeerKey: string,
  termsHash: string,
): Uint8Array {
  if (!CONTRACT_ID_RE.test(contractId)) {
    throw new PlsEscrowError("invalid_frame", "Invalid contractId format");
  }
  if (!ESCROW_ROLES.includes(role)) {
    throw new PlsEscrowError("invalid_frame", "Invalid escrow role");
  }
  if (!SAFE_TOKEN_RE.test(ghostlyPeerKey)) {
    throw new PlsEscrowError("invalid_frame", "Invalid ghostlyPeerKey format");
  }
  if (!HEX64_ANY_RE.test(termsHash)) {
    throw new PlsEscrowError("invalid_terms_hash", "Invalid termsHash format");
  }
  const preimage = `ghostly-pls-escrow/1 role-bind\n${contractId}\n${role}\n${ghostlyPeerKey}\n${termsHash.toLowerCase()}`;
  return sha256(utf8Encode(preimage));
}

export function verifyEscrowRoleBind(params: {
  xonly: string;
  roleBindSig: string;
  contractId: string;
  role: EscrowRole;
  ghostlyPeerKey: string;
  termsHash: string;
}): boolean {
  try {
    const xonly = normalizeEscrowXonlyPubkey(params.xonly);
    if (typeof params.roleBindSig !== "string" || !HEX128_ANY_RE.test(params.roleBindSig)) return false;
    const digest = escrowRoleBindDigest(params.contractId, params.role, params.ghostlyPeerKey, params.termsHash);
    return schnorr.verify(fromHex(params.roleBindSig.toLowerCase()), digest, fromHex(xonly));
  } catch {
    return false;
  }
}

/**
 * Domain-separated digest binding a role's Bitcoin `payoutAddress` to its secp256k1 `xonly` key on a contract
 * (`SHA256("ghostly-pls-escrow/1 payout-bind\n" + contractId + "\n" + role + "\n" + payoutAddress + "\n" + termsHash)`),
 * matching `pls_core::wisp208::payout_bind_digest`.
 */
export function escrowPayoutBindDigest(
  contractId: string,
  role: EscrowRole,
  payoutAddress: string,
  termsHash: string,
): Uint8Array {
  if (typeof contractId !== "string" || !CONTRACT_ID_RE.test(contractId)) {
    throw new PlsEscrowError("invalid_frame", "Invalid contractId format");
  }
  if (!ESCROW_ROLES.includes(role)) {
    throw new PlsEscrowError("invalid_frame", "Invalid escrow role");
  }
  if (typeof payoutAddress !== "string" || payoutAddress.trim().length === 0) {
    throw new PlsEscrowError("invalid_address", "payoutAddress must not be empty");
  }
  if (typeof termsHash !== "string" || !HEX64_ANY_RE.test(termsHash.trim())) {
    throw new PlsEscrowError("invalid_terms_hash", "Invalid termsHash format");
  }
  const preimage = `ghostly-pls-escrow/1 payout-bind\n${contractId}\n${role}\n${payoutAddress.trim()}\n${termsHash.trim().toLowerCase()}`;
  return sha256(utf8Encode(preimage));
}

export function verifyEscrowPayoutBind(params: {
  xonly: string;
  payoutBindSig: string;
  contractId: string;
  role: EscrowRole;
  payoutAddress: string;
  termsHash: string;
}): boolean {
  try {
    if (!params || typeof params !== "object") return false;
    const xonly = normalizeEscrowXonlyPubkey(params.xonly);
    if (typeof params.payoutBindSig !== "string" || !HEX128_ANY_RE.test(params.payoutBindSig)) return false;
    if (typeof params.payoutAddress !== "string") return false;
    const sigBytes = fromHex(params.payoutBindSig.toLowerCase());
    const pubBytes = fromHex(xonly);
    const trimmed = params.payoutAddress.trim();
    const digestRaw = escrowPayoutBindDigest(params.contractId, params.role, trimmed, params.termsHash);
    if (schnorr.verify(sigBytes, digestRaw, pubBytes)) return true;
    const lower = trimmed.toLowerCase();
    if (lower !== trimmed) {
      const digestLower = escrowPayoutBindDigest(params.contractId, params.role, lower, params.termsHash);
      return schnorr.verify(sigBytes, digestLower, pubBytes);
    }
    return false;
  } catch {
    return false;
  }
}

export interface EscrowOutput {
  address: string;
  sats: number;
}

export function decodeAllowedEscrowAddress(
  address: unknown,
  expectedNetwork?: EscrowNetwork,
  options?: EscrowPolicyOptions,
): { ok: true; info: BitcoinAddressInfo } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (typeof address !== "string" || address.length < 14 || address.length > 90) {
    return { ok: false, code: "invalid_address", reason: "Invalid Bitcoin address" };
  }
  const mainnetAllowed = isEscrowMainnetAllowed(options);
  if (expectedNetwork === "bitcoin" && !mainnetAllowed) {
    return { ok: false, code: "mainnet_disabled", reason: "Mainnet Bitcoin address is disabled by policy" };
  }

  let mainnetInfo: BitcoinAddressInfo | undefined;
  try {
    mainnetInfo = decodeBitcoinAddress(address, "mainnet");
  } catch {
    mainnetInfo = undefined;
  }

  if (mainnetInfo !== undefined) {
    if (!mainnetAllowed) {
      return { ok: false, code: "mainnet_disabled", reason: "Mainnet Bitcoin address is disabled by policy" };
    }
    if (expectedNetwork !== undefined && expectedNetwork !== "bitcoin") {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Mainnet address ${address} cannot be used on ${expectedNetwork}`,
      };
    }
    if (mainnetInfo.type === "witness-unknown") {
      return {
        ok: false,
        code: "invalid_address",
        reason: "Unsupported SegWit witness version or program length (witness-unknown refused)",
      };
    }
    if (mainnetInfo.witnessVersion !== undefined && !address.toLowerCase().startsWith("bc1")) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Address ${address} does not match bitcoin HRP "bc"`,
      };
    }
    return { ok: true, info: mainnetInfo };
  }

  if (expectedNetwork === "bitcoin") {
    try {
      decodeBitcoinAddress(address, "testnet");
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Testnet or Regtest address ${address} cannot be used on bitcoin`,
      };
    } catch (err) {
      return {
        ok: false,
        code: "invalid_address",
        reason: err instanceof Error ? err.message : "Invalid Bitcoin address",
      };
    }
  }

  let info: BitcoinAddressInfo;
  try {
    info = decodeBitcoinAddress(address, "testnet");
  } catch (err) {
    return {
      ok: false,
      code: "invalid_address",
      reason: err instanceof Error ? err.message : "Invalid Bitcoin address",
    };
  }
  // Reject SegWit v2..v16 and non-32-byte v1 witness programs (`witness-unknown` is anyone-can-spend pre-softfork).
  if (info.type === "witness-unknown") {
    return {
      ok: false,
      code: "invalid_address",
      reason: "Unsupported SegWit witness version or program length (witness-unknown refused)",
    };
  }
  if (expectedNetwork !== undefined && info.witnessVersion !== undefined) {
    const expectedHrp = expectedNetwork === "regtest" ? "bcrt" : "tb";
    if (!address.toLowerCase().startsWith(`${expectedHrp}1`)) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Address ${address} does not match ${expectedNetwork} HRP "${expectedHrp}"`,
      };
    }
  }
  return { ok: true, info };
}

export interface EscrowRoleSlotWire {
  peer: string;
  label?: string;
  xonly?: string;
  payoutAddress?: string;
  payoutBindSig?: string;
  roleBindSig?: string;
  feeSats?: number;
}

export interface EscrowProposeFrame {
  t: "escrow";
  v: 1;
  op: "escrow.propose";
  id: string;
  ts: number;
  cardMsgId?: string;
  title: string;
  network: EscrowNetwork;
  collateralType: EscrowCollateralType;
  amountSats: number;
  sellerBondSats: number;
  minConfirmations: number;
  timelockBlocks: number;
  deadlineAt?: number;
  termsHash: string;
  termsFileId?: string;
  quorum: 1;
  roles: {
    buyer: EscrowRoleSlotWire;
    seller: EscrowRoleSlotWire;
    arbitrator: EscrowRoleSlotWire;
  };
}

export interface EscrowJoinFrame {
  t: "escrow";
  v: 1;
  op: "escrow.join";
  id: string;
  ts: number;
  role: EscrowRole;
  peer?: string;
  label?: string;
  xonly: string;
  payoutAddress?: string;
  payoutBindSig?: string;
  roleBindSig: string;
  recomputedAddress?: string;
  contractSig?: string;
}

export interface EscrowTxStatusFrame {
  t: "escrow";
  v: 1;
  op: "escrow.tx_status";
  id: string;
  ts: number;
  utxos: { txid: string; vout: number; sats: number; confirmations: number }[];
}

export interface EscrowPsbtMetaWire {
  psbtHex: string;
  pubkeys: string[];
}

export interface EscrowCosignFrame {
  t: "escrow";
  v: 1;
  op: "escrow.cosign";
  id: string;
  ts: number;
  proposalId: string;
  intent: EscrowSpendIntent;
  deliveryDigest?: string;
  deliveryFileId?: string;
  maxFeePercent: number;
  outputs: EscrowOutput[];
  feeSats: number;
  psbtsMetadata: EscrowPsbtMetaWire[];
}

export interface EscrowEvidenceWire {
  fileId: string;
  name: string;
  size: number;
  sha256: string;
}

export interface EscrowDisputeFrame {
  t: "escrow";
  v: 1;
  op: "escrow.dispute";
  id: string;
  ts: number;
  openedBy: "buyer" | "seller";
  reason: string;
  requestedSplit?: { role: "buyer" | "seller"; sats: number }[];
  evidence: EscrowEvidenceWire[];
  sig?: string;
}

export interface EscrowSettledFrame {
  t: "escrow";
  v: 1;
  op: "escrow.settled";
  id: string;
  ts: number;
  by?: EscrowRole;
  proposalId?: string;
  resolution: EscrowSpendIntent;
  settlementTxid: string;
  sig?: string;
}

export interface EscrowCancelFrame {
  t: "escrow";
  v: 1;
  op: "escrow.cancel";
  id: string;
  ts: number;
  by?: "buyer" | "seller";
  reason?: string;
  sig?: string;
}

export type EscrowWireFrame =
  | EscrowProposeFrame
  | EscrowJoinFrame
  | EscrowTxStatusFrame
  | EscrowCosignFrame
  | EscrowDisputeFrame
  | EscrowSettledFrame
  | EscrowCancelFrame;

// Rejects NUL, C0/C1 control chars (except \n and \t when multiline is permitted), lone UTF-16 surrogates,
// line/paragraph separators, and invisible/bidi format characters (`\p{Cf}` other than ZWJ/ZWNJ).
export function hasUnsafeTextChars(text: string, allowMultiline: boolean): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      if (code <= 0xdbff) {
        const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      return true;
    }
  }
  for (const match of text.matchAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu)) {
    const ch = match[0];
    if (allowMultiline && (ch === "\n" || ch === "\t")) continue;
    if (ch === "\u200c" || ch === "\u200d") continue;
    return true;
  }
  return false;
}

function cleanLine(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return sanitizeDisplayText(value.replace(/\s+/gu, " "), max);
}

export function cleanExactReason(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return undefined;
  if (hasUnsafeTextChars(trimmed, false) || !hasVisible(trimmed)) return undefined;
  return trimmed;
}

/**
 * Validates a Bitcoin payout address for Testnet/Signet/Regtest escrow contracts.
 * Rejects Mainnet SegWit (`bc1...`) and Mainnet Base58 (`1...`, `3...`) with `mainnet_disabled`,
 * SegWit v2..v16 or non-32-byte v1 (`witness-unknown`) and malformed strings with `invalid_address`,
 * and cross-network SegWit HRPs (`bcrt1` vs `tb1`) with `network_mismatch`.
 */
export function validateEscrowPayoutAddress(
  address: unknown,
  network?: EscrowNetwork,
  options?: EscrowPolicyOptions,
): { ok: true; address: string } | { ok: false; code: EscrowErrorCode; reason: string } {
  const checked = decodeAllowedEscrowAddress(address, network, options);
  if (!checked.ok) return checked;
  return { ok: true, address: address as string };
}

function parseRoleSlot(
  raw: unknown,
  role: EscrowRole,
  network: EscrowNetwork,
  options?: EscrowPolicyOptions,
): { ok: true; slot: EscrowRoleSlotWire } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (!isPlainObject(raw) || hasForbiddenKey(raw)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid buyer, seller, or arbitrator role slot" };
  }
  if (typeof raw.peer !== "string") {
    return { ok: false, code: "invalid_frame", reason: "Invalid role peer identifier" };
  }
  const unpinned = isUnpinnedEscrowPeer(raw.peer, role);
  if (!unpinned && (isUnpinnedEscrowPeer(raw.peer) || !SAFE_TOKEN_RE.test(raw.peer))) {
    return { ok: false, code: "invalid_frame", reason: "Invalid role peer identifier" };
  }
  const out: EscrowRoleSlotWire = { peer: raw.peer };
  if (raw.label !== undefined) {
    if (typeof raw.label !== "string") {
      return { ok: false, code: "invalid_frame", reason: "Invalid role label" };
    }
    const label = cleanLine(raw.label, 64);
    if (label) out.label = label;
  }
  if (raw.xonly !== undefined) {
    if (unpinned) {
      return { ok: false, code: "invalid_frame", reason: "Unpinned open role slot cannot pre-bind xonly" };
    }
    if (typeof raw.xonly !== "string") {
      return { ok: false, code: "invalid_pubkey", reason: "Invalid x-only public key in role slot" };
    }
    try {
      out.xonly = normalizeEscrowXonlyPubkey(raw.xonly);
    } catch {
      return { ok: false, code: "invalid_pubkey", reason: "Invalid x-only public key in role slot" };
    }
  }
  if (raw.payoutAddress !== undefined) {
    if (unpinned) {
      return { ok: false, code: "invalid_frame", reason: "Unpinned open role slot cannot pre-bind payoutAddress" };
    }
    const addrCheck = validateEscrowPayoutAddress(raw.payoutAddress, network, options);
    if (!addrCheck.ok) return addrCheck;
    out.payoutAddress = addrCheck.address;
  }
  if (raw.payoutBindSig !== undefined) {
    if (unpinned || raw.payoutAddress === undefined) {
      return { ok: false, code: "invalid_signature", reason: "payoutBindSig requires a bound payoutAddress" };
    }
    if (typeof raw.payoutBindSig !== "string" || !HEX128_ANY_RE.test(raw.payoutBindSig)) {
      return { ok: false, code: "invalid_signature", reason: "Invalid payoutBindSig in role slot" };
    }
    out.payoutBindSig = raw.payoutBindSig.toLowerCase();
  }
  if (raw.roleBindSig !== undefined) {
    if (unpinned) {
      return { ok: false, code: "invalid_frame", reason: "Unpinned open role slot cannot pre-bind roleBindSig" };
    }
    if (typeof raw.roleBindSig !== "string" || !HEX128_ANY_RE.test(raw.roleBindSig)) {
      return { ok: false, code: "invalid_signature", reason: "Invalid roleBindSig in role slot" };
    }
    out.roleBindSig = raw.roleBindSig.toLowerCase();
  }
  if (raw.feeSats !== undefined) {
    if (typeof raw.feeSats !== "number" || !Number.isSafeInteger(raw.feeSats) || raw.feeSats < 0 || raw.feeSats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "amount_out_of_range", reason: "Invalid feeSats in role slot" };
    }
    out.feeSats = raw.feeSats;
  }
  return { ok: true, slot: out };
}

export function encodeEscrowFrame(frame: EscrowWireFrame): string {
  if (!frame || typeof frame !== "object") {
    throw new PlsEscrowError("invalid_frame", "Escrow frame must be an object");
  }
  if (exceedsObjectDepthOrNodeCap(frame, ESCROW_LIMITS.maxJsonDepth)) {
    throw new PlsEscrowError("invalid_frame", "Escrow frame object nesting exceeds maximum depth");
  }
  const json = JSON.stringify(frame);
  if (utf8Encode(json).length > ESCROW_LIMITS.maxFrameBytes) {
    throw new PlsEscrowError("invalid_frame", `Escrow frame exceeds ${ESCROW_LIMITS.maxFrameBytes} bytes`);
  }
  return json;
}

/** Strict wire parser for `escrow.*` frames; rejects oversized, malformed, prototype-polluted, or unauthorized Mainnet payloads. */
export function parseEscrowFrame(
  input: unknown,
  now = Date.now(),
  options?: EscrowPolicyOptions,
): { ok: true; frame: EscrowWireFrame } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (typeof now !== "number" || !Number.isFinite(now)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid reference timestamp" };
  }
  let raw: unknown;
  if (typeof input === "string") {
    if (utf8Encode(input).length > ESCROW_LIMITS.maxFrameBytes) {
      return { ok: false, code: "invalid_frame", reason: "Escrow frame exceeds 32 KiB limit" };
    }
    if (exceedsJsonNestingDepth(input, ESCROW_LIMITS.maxJsonDepth)) {
      return { ok: false, code: "invalid_frame", reason: "Escrow frame JSON nesting exceeds maximum depth" };
    }
    try {
      raw = JSON.parse(input);
    } catch {
      return { ok: false, code: "invalid_frame", reason: "Escrow frame is not valid JSON" };
    }
  } else if (isPlainObject(input)) {
    if (exceedsObjectDepthOrNodeCap(input, ESCROW_LIMITS.maxJsonDepth)) {
      return { ok: false, code: "invalid_frame", reason: "Escrow frame object nesting exceeds maximum depth" };
    }
    raw = input;
    try {
      if (utf8Encode(JSON.stringify(raw) ?? "").length > ESCROW_LIMITS.maxFrameBytes) {
        return { ok: false, code: "invalid_frame", reason: "Escrow frame exceeds 32 KiB limit" };
      }
    } catch {
      return { ok: false, code: "invalid_frame", reason: "Unserializable escrow frame" };
    }
  } else {
    return { ok: false, code: "invalid_frame", reason: "Escrow frame must be a JSON string or plain object" };
  }

  if (!isPlainObject(raw) || hasForbiddenKey(raw)) {
    return { ok: false, code: "invalid_frame", reason: "Escrow frame must be a plain object" };
  }
  if (raw.t !== "escrow" || raw.v !== 1) {
    return { ok: false, code: "invalid_frame", reason: "Unsupported escrow frame discriminator or version" };
  }
  if (typeof raw.id !== "string" || !CONTRACT_ID_RE.test(raw.id)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid escrow contract id" };
  }
  if (typeof raw.ts !== "number" || !Number.isSafeInteger(raw.ts) || raw.ts <= 0 || raw.ts > now + MESSAGE_CLOCK_SKEW_MS) {
    return { ok: false, code: "invalid_frame", reason: "Invalid or future escrow frame timestamp" };
  }

  const base = { t: "escrow" as const, v: 1 as const, id: raw.id, ts: raw.ts };

  if (raw.op === "escrow.propose") {
    if (raw.network === "bitcoin" || raw.network === "mainnet") {
      if (!isEscrowMainnetAllowed(options)) {
        return { ok: false, code: "mainnet_disabled", reason: "Mainnet escrow proposals are disabled by policy" };
      }
      if (raw.network !== "bitcoin") {
        return { ok: false, code: "unknown_network", reason: "Use canonical network \"bitcoin\" for Mainnet escrow proposals" };
      }
    }
    if (typeof raw.network !== "string" || !(ESCROW_NETWORKS as readonly string[]).includes(raw.network)) {
      return { ok: false, code: "unknown_network", reason: "Unknown escrow network" };
    }
    const collateralType = raw.collateralType ?? "taproot-v0";
    if (typeof collateralType !== "string" || !(ESCROW_COLLATERAL_TYPES as readonly string[]).includes(collateralType)) {
      return { ok: false, code: "invalid_collateral_type", reason: "Invalid collateralType" };
    }
    const title = cleanLine(raw.title, ESCROW_LIMITS.maxTitleChars);
    if (!title) return { ok: false, code: "invalid_frame", reason: "Missing contract title" };
    if (typeof raw.amountSats !== "number" || !Number.isSafeInteger(raw.amountSats) || raw.amountSats < ESCROW_LIMITS.dustSats || raw.amountSats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "dust_amount", reason: "amountSats below dust floor or out of bounds" };
    }
    const sellerBondSats = raw.sellerBondSats ?? 0;
    if (typeof sellerBondSats !== "number" || !Number.isSafeInteger(sellerBondSats) || (sellerBondSats !== 0 && sellerBondSats < ESCROW_LIMITS.dustSats) || raw.amountSats + sellerBondSats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "dust_amount", reason: "sellerBondSats must be 0 or >= 546 sats" };
    }
    const minConfirmations = raw.minConfirmations ?? 1;
    if (typeof minConfirmations !== "number" || !Number.isSafeInteger(minConfirmations) || minConfirmations < ESCROW_LIMITS.minMinConfirmations || minConfirmations > ESCROW_LIMITS.maxMinConfirmations) {
      return { ok: false, code: "invalid_frame", reason: `minConfirmations must be ${ESCROW_LIMITS.minMinConfirmations}..${ESCROW_LIMITS.maxMinConfirmations}` };
    }
    const timelockBlocks = raw.timelockBlocks ?? 0;
    if (typeof timelockBlocks !== "number" || !Number.isSafeInteger(timelockBlocks) || timelockBlocks < 0 || timelockBlocks > ESCROW_LIMITS.maxTimelockBlocks) {
      return { ok: false, code: "invalid_timelock", reason: "timelockBlocks out of range" };
    }
    if ((collateralType === "taproot-v0" && timelockBlocks !== 0) || (collateralType === "taproot-csv-v1" && (timelockBlocks < 1 || sellerBondSats > 0))) {
      return { ok: false, code: "invalid_timelock", reason: "timelockBlocks incompatible with collateralType" };
    }
    if (typeof raw.termsHash !== "string" || !HEX64_ANY_RE.test(raw.termsHash)) {
      return { ok: false, code: "invalid_terms_hash", reason: "termsHash must be 64 hex chars" };
    }
    if (raw.quorum !== 1) {
      return { ok: false, code: "invalid_quorum", reason: "Wire v1 escrow.propose requires quorum = 1" };
    }
    if (!isPlainObject(raw.roles) || hasForbiddenKey(raw.roles)) {
      return { ok: false, code: "invalid_frame", reason: "Missing roles map" };
    }
    const network = raw.network as EscrowNetwork;
    const buyerRes = parseRoleSlot(raw.roles.buyer, "buyer", network, options);
    if (!buyerRes.ok) return buyerRes;
    const sellerRes = parseRoleSlot(raw.roles.seller, "seller", network, options);
    if (!sellerRes.ok) return sellerRes;
    const arbitratorRes = parseRoleSlot(raw.roles.arbitrator, "arbitrator", network, options);
    if (!arbitratorRes.ok) return arbitratorRes;
    const buyer = buyerRes.slot;
    const seller = sellerRes.slot;
    const arbitrator = arbitratorRes.slot;
    const pinnedPeers = [buyer.peer, seller.peer, arbitrator.peer].filter((p) => !isUnpinnedEscrowPeer(p));
    if (new Set(pinnedPeers).size !== pinnedPeers.length) {
      return { ok: false, code: "duplicate_pubkey", reason: "Buyer, seller, and arbitrator peers must be distinct" };
    }

    const termsHashLower = raw.termsHash.toLowerCase();
    const slotsByRole: Record<EscrowRole, EscrowRoleSlotWire> = { buyer, seller, arbitrator };
    const boundRoles: EscrowRole[] = [];
    for (const r of ESCROW_ROLES) {
      const sl = slotsByRole[r];
      if ((sl.xonly !== undefined) !== (sl.roleBindSig !== undefined)) {
        return { ok: false, code: "invalid_signature", reason: "Proposer xonly and roleBindSig must be provided together" };
      }
      if (sl.xonly !== undefined) boundRoles.push(r);
    }
    if (boundRoles.length === 0) {
      return { ok: false, code: "invalid_signature", reason: "escrow.propose must carry proposer xonly and roleBindSig" };
    }
    if (boundRoles.length > 1) {
      return { ok: false, code: "invalid_signature", reason: "escrow.propose may only bind the proposer role's key" };
    }
    const boundProposer = boundRoles[0]!;
    const proposerSlot = slotsByRole[boundProposer];
    if (isUnpinnedEscrowPeer(proposerSlot.peer, boundProposer)) {
      return { ok: false, code: "invalid_frame", reason: "Proposer slot peer must be pinned" };
    }
    if (
      !verifyEscrowRoleBind({
        xonly: proposerSlot.xonly!,
        roleBindSig: proposerSlot.roleBindSig!,
        contractId: raw.id,
        role: boundProposer,
        ghostlyPeerKey: proposerSlot.peer,
        termsHash: termsHashLower,
      })
    ) {
      return { ok: false, code: "invalid_signature", reason: "Invalid proposer roleBindSig in escrow.propose" };
    }
    if (
      proposerSlot.payoutBindSig !== undefined &&
      !verifyEscrowPayoutBind({
        xonly: proposerSlot.xonly!,
        payoutBindSig: proposerSlot.payoutBindSig,
        contractId: raw.id,
        role: boundProposer,
        payoutAddress: proposerSlot.payoutAddress!,
        termsHash: termsHashLower,
      })
    ) {
      return { ok: false, code: "invalid_signature", reason: "Invalid proposer payoutBindSig in escrow.propose" };
    }
    for (const r of ESCROW_ROLES) {
      if (r !== boundProposer && (slotsByRole[r].payoutAddress !== undefined || slotsByRole[r].payoutBindSig !== undefined)) {
        return {
          ok: false,
          code: "invalid_frame",
          reason: `escrow.propose may only set payoutAddress on the proposer (${boundProposer}) slot`,
        };
      }
    }

    const cardMsgId = raw.cardMsgId !== undefined ? (typeof raw.cardMsgId === "string" && SAFE_TOKEN_RE.test(raw.cardMsgId) ? raw.cardMsgId : null) : undefined;
    if (cardMsgId === null) return { ok: false, code: "invalid_frame", reason: "Invalid cardMsgId" };
    const termsFileId = raw.termsFileId !== undefined ? (typeof raw.termsFileId === "string" && SAFE_TOKEN_RE.test(raw.termsFileId) ? raw.termsFileId : null) : undefined;
    if (termsFileId === null) return { ok: false, code: "invalid_frame", reason: "Invalid termsFileId" };
    const deadlineAt = raw.deadlineAt !== undefined ? (typeof raw.deadlineAt === "number" && Number.isSafeInteger(raw.deadlineAt) && raw.deadlineAt > 0 ? raw.deadlineAt : null) : undefined;
    if (deadlineAt === null) return { ok: false, code: "invalid_frame", reason: "Invalid deadlineAt" };

    return {
      ok: true,
      frame: {
        ...base,
        op: "escrow.propose",
        ...(cardMsgId && { cardMsgId }),
        title,
        network,
        collateralType: collateralType as EscrowCollateralType,
        amountSats: raw.amountSats,
        sellerBondSats,
        minConfirmations,
        timelockBlocks,
        ...(deadlineAt !== undefined && { deadlineAt }),
        termsHash: termsHashLower,
        ...(termsFileId && { termsFileId }),
        quorum: 1,
        roles: { buyer, seller, arbitrator },
      },
    };
  }

  if (raw.op === "escrow.join") {
    if (typeof raw.role !== "string" || !(ESCROW_ROLES as readonly string[]).includes(raw.role)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid role in escrow.join" };
    }
    if (raw.peer !== undefined && (typeof raw.peer !== "string" || isUnpinnedEscrowPeer(raw.peer) || !SAFE_TOKEN_RE.test(raw.peer))) {
      return { ok: false, code: "invalid_frame", reason: "Invalid peer in escrow.join" };
    }
    let label: string | undefined;
    if (raw.label !== undefined) {
      if (typeof raw.label !== "string") {
        return { ok: false, code: "invalid_frame", reason: "Invalid label in escrow.join" };
      }
      label = cleanLine(raw.label, 64);
    }
    if (typeof raw.xonly !== "string") {
      return { ok: false, code: "invalid_pubkey", reason: "Invalid xonly pubkey" };
    }
    let xonly: string;
    try {
      xonly = normalizeEscrowXonlyPubkey(raw.xonly);
    } catch (err) {
      return { ok: false, code: "invalid_pubkey", reason: err instanceof Error ? err.message : "Invalid xonly pubkey" };
    }
    if (typeof raw.roleBindSig !== "string" || !HEX128_ANY_RE.test(raw.roleBindSig)) {
      return { ok: false, code: "invalid_signature", reason: "Missing or invalid 64-byte roleBindSig" };
    }
    if (raw.payoutAddress !== undefined) {
      const payoutCheck = validateEscrowPayoutAddress(raw.payoutAddress, undefined, options);
      if (!payoutCheck.ok) return payoutCheck;
    }
    if (raw.payoutBindSig !== undefined) {
      if (raw.payoutAddress === undefined || typeof raw.payoutBindSig !== "string" || !HEX128_ANY_RE.test(raw.payoutBindSig)) {
        return { ok: false, code: "invalid_signature", reason: "Invalid payoutBindSig in escrow.join" };
      }
    }
    if (raw.recomputedAddress !== undefined) {
      const recomputedCheck = decodeAllowedEscrowAddress(raw.recomputedAddress, undefined, options);
      if (!recomputedCheck.ok) return recomputedCheck;
      if (recomputedCheck.info.type !== "p2tr") {
        return { ok: false, code: "invalid_address", reason: "recomputedAddress must be a Taproot P2TR address" };
      }
    }
    if (raw.contractSig !== undefined && (typeof raw.contractSig !== "string" || !HEX128_ANY_RE.test(raw.contractSig))) {
      return { ok: false, code: "invalid_signature", reason: "Invalid 64-byte contractSig" };
    }
    return {
      ok: true,
      frame: {
        ...base,
        op: "escrow.join",
        role: raw.role as EscrowRole,
        ...(typeof raw.peer === "string" && { peer: raw.peer }),
        ...(label && { label }),
        xonly,
        ...(typeof raw.payoutAddress === "string" && { payoutAddress: raw.payoutAddress }),
        ...(typeof raw.payoutBindSig === "string" && { payoutBindSig: raw.payoutBindSig.toLowerCase() }),
        roleBindSig: raw.roleBindSig.toLowerCase(),
        ...(typeof raw.recomputedAddress === "string" && { recomputedAddress: raw.recomputedAddress.toLowerCase() }),
        ...(typeof raw.contractSig === "string" && { contractSig: raw.contractSig.toLowerCase() }),
      },
    };
  }

  if (raw.op === "escrow.tx_status") {
    if (!Array.isArray(raw.utxos) || raw.utxos.length === 0 || raw.utxos.length > ESCROW_LIMITS.maxUtxos) {
      return { ok: false, code: "invalid_frame", reason: "Invalid utxos list in escrow.tx_status" };
    }
    const utxos: EscrowTxStatusFrame["utxos"] = [];
    for (let i = 0; i < raw.utxos.length; i++) {
      if (!(i in raw.utxos)) {
        return { ok: false, code: "invalid_frame", reason: "Sparse utxos list in escrow.tx_status" };
      }
      const u = raw.utxos[i];
      if (!isPlainObject(u) || typeof u.txid !== "string" || !HEX64_ANY_RE.test(u.txid)) {
        return { ok: false, code: "invalid_frame", reason: "Invalid txid in escrow.tx_status" };
      }
      if (typeof u.vout !== "number" || !Number.isSafeInteger(u.vout) || u.vout < 0 || u.vout > 0xffffffff) {
        return { ok: false, code: "invalid_frame", reason: "Invalid vout in escrow.tx_status" };
      }
      if (typeof u.sats !== "number" || !Number.isSafeInteger(u.sats) || u.sats <= 0 || u.sats > ESCROW_LIMITS.maxSats) {
        return { ok: false, code: "amount_out_of_range", reason: "Invalid sats in escrow.tx_status" };
      }
      if (typeof u.confirmations !== "number" || !Number.isSafeInteger(u.confirmations) || u.confirmations < 0 || u.confirmations > 10_000_000) {
        return { ok: false, code: "invalid_frame", reason: "Invalid confirmations in escrow.tx_status" };
      }
      utxos.push({ txid: u.txid.toLowerCase(), vout: u.vout, sats: u.sats, confirmations: u.confirmations });
    }
    return { ok: true, frame: { ...base, op: "escrow.tx_status", utxos } };
  }

  if (raw.op === "escrow.cosign") {
    if (typeof raw.proposalId !== "string" || !PROPOSAL_ID_RE.test(raw.proposalId)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid proposalId" };
    }
    if (typeof raw.intent !== "string" || !(ESCROW_SPEND_INTENTS as readonly string[]).includes(raw.intent)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid spend intent" };
    }
    const maxFeePercent = raw.maxFeePercent ?? ESCROW_LIMITS.defaultMaxFeePercent;
    if (typeof maxFeePercent !== "number" || !Number.isFinite(maxFeePercent) || maxFeePercent <= 0 || maxFeePercent > 100) {
      return { ok: false, code: "fee_above_cap", reason: "Invalid maxFeePercent" };
    }
    if (typeof raw.feeSats !== "number" || !Number.isSafeInteger(raw.feeSats) || raw.feeSats <= 0 || raw.feeSats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "fee_below_relay_floor", reason: "Invalid feeSats" };
    }
    if (!Array.isArray(raw.outputs) || raw.outputs.length === 0 || raw.outputs.length > ESCROW_LIMITS.maxOutputs) {
      return { ok: false, code: "invalid_frame", reason: "Invalid outputs in escrow.cosign" };
    }
    const outputs: EscrowOutput[] = [];
    let firstOutputProofNetwork: "mainnet" | "testnet" | undefined;
    for (let i = 0; i < raw.outputs.length; i++) {
      if (!(i in raw.outputs)) {
        return { ok: false, code: "invalid_frame", reason: "Sparse outputs in escrow.cosign" };
      }
      const o = raw.outputs[i];
      if (!isPlainObject(o)) {
        return { ok: false, code: "invalid_address", reason: "Invalid output entry" };
      }
      const outAddrCheck = decodeAllowedEscrowAddress(o.address, undefined, options);
      if (!outAddrCheck.ok) return outAddrCheck;
      if (firstOutputProofNetwork === undefined) {
        firstOutputProofNetwork = outAddrCheck.info.network;
      } else if (outAddrCheck.info.network !== firstOutputProofNetwork) {
        return { ok: false, code: "network_mismatch", reason: "Mixed Mainnet and Testnet outputs in escrow.cosign" };
      }
      const minOutSats = outAddrCheck.info.type === "p2tr" ? ESCROW_LIMITS.p2trOutputDustSats : ESCROW_LIMITS.dustSats;
      if (typeof o.sats !== "number" || !Number.isSafeInteger(o.sats) || o.sats < minOutSats || o.sats > ESCROW_LIMITS.maxSats) {
        return { ok: false, code: "dust_amount", reason: "Output sats below dust floor" };
      }
      outputs.push({ address: o.address as string, sats: o.sats });
    }
    if (!Array.isArray(raw.psbtsMetadata) || raw.psbtsMetadata.length === 0 || raw.psbtsMetadata.length > ESCROW_LIMITS.maxPsbtCandidates) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid psbtsMetadata array" };
    }
    const psbtsMetadata: EscrowPsbtMetaWire[] = [];
    for (let i = 0; i < raw.psbtsMetadata.length; i++) {
      if (!(i in raw.psbtsMetadata)) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Sparse psbtsMetadata array" };
      }
      const m = raw.psbtsMetadata[i];
      if (!isPlainObject(m) || typeof m.psbtHex !== "string" || m.psbtHex.length < 20 || m.psbtHex.length > ESCROW_LIMITS.maxPsbtHexChars || m.psbtHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(m.psbtHex)) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid psbtHex in psbtsMetadata" };
      }
      if (!Array.isArray(m.pubkeys) || m.pubkeys.length < 1 || m.pubkeys.length > ESCROW_LIMITS.maxArbitrators + 2) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid pubkeys in psbtsMetadata" };
      }
      const pubkeys: string[] = [];
      for (let k = 0; k < m.pubkeys.length; k++) {
        if (!(k in m.pubkeys) || typeof m.pubkeys[k] !== "string") {
          return { ok: false, code: "invalid_pubkey", reason: "Invalid pubkey in psbtsMetadata" };
        }
        try {
          const x = normalizeEscrowXonlyPubkey(m.pubkeys[k] as string);
          pubkeys.push(`02${x}`);
        } catch {
          return { ok: false, code: "invalid_pubkey", reason: "Invalid pubkey in psbtsMetadata" };
        }
      }
      psbtsMetadata.push({ psbtHex: m.psbtHex.toLowerCase(), pubkeys });
    }
    if (raw.deliveryDigest !== undefined && (typeof raw.deliveryDigest !== "string" || !HEX64_ANY_RE.test(raw.deliveryDigest))) {
      return { ok: false, code: "invalid_frame", reason: "Invalid deliveryDigest" };
    }
    if (raw.deliveryFileId !== undefined && (typeof raw.deliveryFileId !== "string" || !SAFE_TOKEN_RE.test(raw.deliveryFileId))) {
      return { ok: false, code: "invalid_frame", reason: "Invalid deliveryFileId" };
    }
    return {
      ok: true,
      frame: {
        ...base,
        op: "escrow.cosign",
        proposalId: raw.proposalId,
        intent: raw.intent as EscrowSpendIntent,
        ...(typeof raw.deliveryDigest === "string" && { deliveryDigest: raw.deliveryDigest.toLowerCase() }),
        ...(typeof raw.deliveryFileId === "string" && { deliveryFileId: raw.deliveryFileId }),
        maxFeePercent,
        outputs,
        feeSats: raw.feeSats,
        psbtsMetadata,
      },
    };
  }

  if (raw.op === "escrow.dispute") {
    if (raw.openedBy !== "buyer" && raw.openedBy !== "seller") {
      return { ok: false, code: "invalid_frame", reason: "openedBy must be buyer or seller" };
    }
    const reason = cleanExactReason(raw.reason, ESCROW_LIMITS.maxReasonChars);
    if (!reason) return { ok: false, code: "invalid_frame", reason: "Missing dispute reason" };
    if (!Array.isArray(raw.evidence) || raw.evidence.length > ESCROW_LIMITS.maxEvidence) {
      return { ok: false, code: "invalid_frame", reason: "Invalid evidence list" };
    }
    const evidence: EscrowEvidenceWire[] = [];
    for (let i = 0; i < raw.evidence.length; i++) {
      if (!(i in raw.evidence)) {
        return { ok: false, code: "invalid_frame", reason: "Sparse evidence list" };
      }
      const ev = raw.evidence[i];
      if (!isPlainObject(ev) || typeof ev.fileId !== "string" || !SAFE_TOKEN_RE.test(ev.fileId)) {
        return { ok: false, code: "invalid_frame", reason: "Invalid evidence fileId" };
      }
      const name = cleanLine(ev.name, ESCROW_LIMITS.maxFileNameChars);
      if (!name || name.includes("/") || name.includes("\\")) {
        return { ok: false, code: "invalid_frame", reason: "Invalid evidence file name" };
      }
      if (typeof ev.size !== "number" || !Number.isSafeInteger(ev.size) || ev.size <= 0 || ev.size > 100 * 1024 * 1024) {
        return { ok: false, code: "invalid_frame", reason: "Invalid evidence byte size" };
      }
      if (typeof ev.sha256 !== "string" || !HEX64_ANY_RE.test(ev.sha256)) {
        return { ok: false, code: "invalid_frame", reason: "Invalid evidence SHA-256 hex" };
      }
      evidence.push({ fileId: ev.fileId, name, size: ev.size, sha256: ev.sha256.toLowerCase() });
    }
    let requestedSplit: EscrowDisputeFrame["requestedSplit"];
    if (raw.requestedSplit !== undefined) {
      if (!Array.isArray(raw.requestedSplit) || raw.requestedSplit.length > 2) {
        return { ok: false, code: "invalid_frame", reason: "Invalid requestedSplit" };
      }
      if (raw.requestedSplit.length > 0) {
        requestedSplit = [];
        for (let i = 0; i < raw.requestedSplit.length; i++) {
          if (!(i in raw.requestedSplit)) {
            return { ok: false, code: "invalid_frame", reason: "Sparse requestedSplit" };
          }
          const s = raw.requestedSplit[i];
          if (!isPlainObject(s) || (s.role !== "buyer" && s.role !== "seller") || typeof s.sats !== "number" || !Number.isSafeInteger(s.sats) || s.sats < 0 || s.sats > ESCROW_LIMITS.maxSats) {
            return { ok: false, code: "invalid_frame", reason: "Invalid requestedSplit entry" };
          }
          requestedSplit.push({ role: s.role, sats: s.sats });
        }
      }
    }
    if ("sig" in raw && raw.sig !== undefined && (typeof raw.sig !== "string" || !HEX128_ANY_RE.test(raw.sig))) {
      return { ok: false, code: "invalid_signature", reason: "Invalid 64-byte signature on escrow.dispute" };
    }
    return {
      ok: true,
      frame: {
        ...base,
        op: "escrow.dispute",
        openedBy: raw.openedBy,
        reason,
        ...(requestedSplit && { requestedSplit }),
        evidence,
        ...(typeof raw.sig === "string" && { sig: raw.sig.toLowerCase() }),
      },
    };
  }

  if (raw.op === "escrow.settled") {
    if (raw.by !== undefined && (typeof raw.by !== "string" || !(ESCROW_ROLES as readonly string[]).includes(raw.by))) {
      return { ok: false, code: "invalid_frame", reason: "Invalid by role in escrow.settled" };
    }
    if (typeof raw.resolution !== "string" || !(ESCROW_SPEND_INTENTS as readonly string[]).includes(raw.resolution)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid resolution in escrow.settled" };
    }
    if (typeof raw.settlementTxid !== "string" || !HEX64_ANY_RE.test(raw.settlementTxid)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid settlementTxid" };
    }
    let proposalId: string | undefined;
    if (raw.proposalId !== undefined && raw.proposalId !== "") {
      if (typeof raw.proposalId !== "string" || !PROPOSAL_ID_RE.test(raw.proposalId)) {
        return { ok: false, code: "invalid_frame", reason: "Invalid proposalId" };
      }
      proposalId = raw.proposalId;
    }
    if ("sig" in raw && raw.sig !== undefined && (typeof raw.sig !== "string" || !HEX128_ANY_RE.test(raw.sig))) {
      return { ok: false, code: "invalid_signature", reason: "Invalid 64-byte signature on escrow.settled" };
    }
    return {
      ok: true,
      frame: {
        ...base,
        op: "escrow.settled",
        ...(typeof raw.by === "string" && { by: raw.by as EscrowRole }),
        ...(proposalId && { proposalId }),
        resolution: raw.resolution as EscrowSpendIntent,
        settlementTxid: raw.settlementTxid.toLowerCase(),
        ...(typeof raw.sig === "string" && { sig: raw.sig.toLowerCase() }),
      },
    };
  }

  if (raw.op === "escrow.cancel") {
    if (raw.by !== undefined && raw.by !== "buyer" && raw.by !== "seller") {
      return { ok: false, code: "invalid_frame", reason: "Invalid by role in escrow.cancel" };
    }
    let reason: string | undefined;
    if (raw.reason !== undefined && raw.reason !== "") {
      reason = cleanExactReason(raw.reason, ESCROW_LIMITS.maxReasonChars);
      if (reason === undefined) {
        return { ok: false, code: "invalid_frame", reason: "Invalid cancel reason" };
      }
    }
    if ("sig" in raw && raw.sig !== undefined && (typeof raw.sig !== "string" || !HEX128_ANY_RE.test(raw.sig))) {
      return { ok: false, code: "invalid_signature", reason: "Invalid 64-byte signature on escrow.cancel" };
    }
    return {
      ok: true,
      frame: {
        ...base,
        op: "escrow.cancel",
        ...(typeof raw.by === "string" && { by: raw.by as "buyer" | "seller" }),
        ...(reason && { reason }),
        ...(typeof raw.sig === "string" && { sig: raw.sig.toLowerCase() }),
      },
    };
  }

  return { ok: false, code: "invalid_frame", reason: `Unknown escrow operation: ${safeTokenPreview(raw.op)}` };
}

function parseCommonMarkFenceLine(line: string): {
  fenceChar: "`" | "~";
  fenceLen: number;
  rest: string;
} | null {
  let i = 0;
  while (i < line.length && line.charCodeAt(i) === 0x20 && i < 4) i++;
  // 4+ leading spaces denote an indented code block line, not a top-level fence.
  if (i >= 4 || i >= line.length) return null;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let fenceLen = 0;
  while (i + fenceLen < line.length && line[i + fenceLen] === ch) {
    fenceLen++;
  }
  if (fenceLen < 3) return null;
  return { fenceChar: ch, fenceLen, rest: line.slice(i + fenceLen) };
}

/** One top-level fenced block {@link scanCommonMarkFences} found. */
export interface CommonMarkFencedBlock {
  /** The block's info string: one of the names the scan looked for. */
  info: string;
  /** The lines between its opening and closing fence lines, each without a trailing `\r`. */
  bodyLines: string[];
  /** Its closing fence line, without a trailing `\r`. */
  closeLine: string;
}

/** What {@link scanCommonMarkFences} found in a text. */
export interface CommonMarkFenceScan {
  /** The closed blocks named in `infos`, in text order. */
  blocks: CommonMarkFencedBlock[];
  /** The lines outside every fence (fence lines excluded), each without a trailing `\r`. */
  outsideLines: string[];
  /** A block named in `infos` is still open at the end of the text. */
  unclosed: boolean;
}

/**
 * The one scan for top-level ```` ```<info> ```` blocks in chat or group text (`pls-escrow`, `pls-escrow-card`,
 * `pls-market`), a CommonMark subset: lines split on `\n`, one trailing `\r` dropped; a fence line is up to 3 spaces,
 * then 3+ backticks or tildes (a backtick fence's info has no backtick); a block named in `infos` opens on exactly
 * three backticks and that trimmed info; any other fence hides what it holds. A fence closes on a line of its
 * character, at least as long, with only whitespace after.
 */
export function scanCommonMarkFences(text: string, infos: readonly string[]): CommonMarkFenceScan {
  const blocks: CommonMarkFencedBlock[] = [];
  const outsideLines: string[] = [];
  let activeFence: { info: string | null; fenceChar: "`" | "~"; fenceLen: number } | null = null;
  let bodyLines: string[] = [];

  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const f = parseCommonMarkFenceLine(line);
    if (!activeFence) {
      // Per CommonMark, a backtick fence opening info string cannot contain backticks (inline code span).
      if (!f || (f.fenceChar === "`" && f.rest.includes("`"))) {
        outsideLines.push(line);
        continue;
      }
      const info = f.rest.trim();
      if (f.fenceChar === "`" && f.fenceLen === 3 && infos.includes(info)) {
        activeFence = { info, fenceChar: "`", fenceLen: 3 };
        bodyLines = [];
      } else {
        activeFence = { info: null, fenceChar: f.fenceChar, fenceLen: f.fenceLen };
      }
      continue;
    }

    if (f && f.fenceChar === activeFence.fenceChar && f.fenceLen >= activeFence.fenceLen && f.rest.trim().length === 0) {
      if (activeFence.info !== null) {
        blocks.push({ info: activeFence.info, bodyLines, closeLine: line });
        bodyLines = [];
      }
      activeFence = null;
      continue;
    }

    if (activeFence.info !== null) {
      bodyLines.push(line);
    }
  }

  return { blocks, outsideLines, unclosed: activeFence !== null && activeFence.info !== null };
}

/** The bodies of the top-level ```` ```<info> ```` blocks in `text` ({@link scanCommonMarkFences}), or `null` while one is open at the end. */
export function extractFenceBodies(text: string, info: string): string[] | null {
  const scan = scanCommonMarkFences(text, [info]);
  return scan.unclosed ? null : scan.blocks.map((block) => block.bodyLines.join("\n"));
}
