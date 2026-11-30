import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex as toHex, bytesToNumberBE, hexToBytes as fromHex, numberToBytesBE } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32m } from "@scure/base";
import {
  ByteReader,
  decodeBitcoinAddress,
  decodeTx,
  encodeTx,
  type BitcoinAddressInfo,
  type Tx,
  type TxOutput,
  compactSize,
  u32,
  u64,
  varBytes,
} from "./bitcoinScript";
import { bytesEqual, concatBytes, isZ32Key, utf8Encode } from "./bytes";
import { PLS_ESCROW_CAPABILITY } from "./pairedCapabilities";
import { MESSAGE_CLOCK_SKEW_MS } from "./messageTime";
import { hasVisible, sanitizeDisplayText } from "./text";

/**
 * WISP 208: Taproot Escrow, Agent Settlement Cards (`pls-escrow/1`), and Marketplace Listings (`pls-market/1`).
 *
 * Pure, deterministic, zero-WASM implementation of the Private Law Society (`pls-agent` 0.1.0 / `pls-bitcoin-lib` 0.4.1)
 * 2-of-3 Taproot script-path lockbox, optional CSV unilateral safety recovery (`taproot-csv-v1`), `hashFromJSON`
 * canonical contract digest, BIP-340 role-binding proofs, BIP-342 Tapscript witness verification, spend fee/reuse
 * guardrails, wire frame codecs, monotonic lifecycle reducer, and BIP-340 signed marketplace listings.
 */

export { PLS_ESCROW_CAPABILITY };
export const PLS_ESCROW_PAYMENT_METHOD = "payments.escrow.taproot/1" as const;

/** Hard policy guardrail: Mainnet (`bitcoin` / `mainnet`) is disabled for escrow contracts. */
export const ESCROW_MAINNET_ENABLED = false as const;

/** BIP-341 NUMS internal pubkey pinned by `pls-bjp` and `pls-agent` (`lift_x(SHA256(uncompressed(G)))`). */
export const PLS_INTERNAL_PUBKEY_COMPRESSED =
  "0250929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0" as const;
export const PLS_INTERNAL_PUBKEY_XONLY =
  "50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0" as const;

export const ESCROW_NETWORKS = ["signet", "mutinynet", "testnet", "testnet4", "regtest"] as const;
export type EscrowNetwork = (typeof ESCROW_NETWORKS)[number];
export type EscrowNetworkInput = EscrowNetwork | "bitcoin" | "mainnet";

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
  /** Reserved policy options bag; Mainnet remains unconditionally disabled while `ESCROW_MAINNET_ENABLED` is `false`. */
  readonly _reserved?: never;
}

export interface PlsEscrowSpec {
  buyerXonly: string;
  sellerXonly: string;
  /** Primary arbitrator for 2-of-3 contracts; ignored when `arbitrators` is explicitly provided. */
  arbitratorXonly?: string;
  /** Ordered arbitrator x-only pubkeys (1 to `ESCROW_LIMITS.maxArbitrators`). */
  arbitrators?: readonly string[];
  /** Arbitrator signatures required alongside one client in a dispute (default `1`). */
  quorum?: number;
  /** 64-character hex SHA-256 of the exact contract terms document. */
  termsHash: string;
  /** Buyer collateral in satoshis (`>= 546`). */
  amountSats: number;
  /** Optional seller guarantee bond in satoshis (`0`, or `>= 546`). */
  sellerBondSats?: number;
  /** Relative CSV blocks (`0` for `taproot-v0`, `1..52560` for `taproot-csv-v1`). */
  timelockBlocks?: number;
  collateralType?: EscrowCollateralType;
  network: EscrowNetworkInput;
}

export type PlsTapLeafKind = "cooperative" | "buyer_dispute" | "seller_dispute" | "csv_recovery";

export interface PlsTaprootLeaf {
  index: number;
  kind: PlsTapLeafKind;
  weight: number;
  /** Ordered x-only public keys required by this leaf. */
  keys: string[];
  script: Uint8Array;
  scriptHex: string;
  leafHash: Uint8Array;
  leafHashHex: string;
  merkleProof: Uint8Array[];
  controlBlock: Uint8Array;
  controlBlockHex: string;
}

export interface PlsEscrowTaprootTree {
  network: EscrowNetwork | "bitcoin";
  plsNetwork: "bitcoin_signet" | "bitcoin_testnet" | "bitcoin_regtest" | "bitcoin";
  hrp: "tb" | "bcrt" | "bc";
  collateralType: EscrowCollateralType;
  quorum: number;
  timelockBlocks: number;
  amountSats: number;
  sellerBondSats: number;
  totalCollateralSats: number;
  termsHash: string;
  buyerXonly: string;
  sellerXonly: string;
  arbitrators: string[];
  internalPubkeyXonly: string;
  merkleRoot: Uint8Array;
  merkleRootHex: string;
  outputPubkey: Uint8Array;
  outputPubkeyHex: string;
  outputParity: 0 | 1;
  scriptPubKey: Uint8Array;
  scriptPubKeyHex: string;
  address: string;
  leaves: PlsTaprootLeaf[];
}

export type VerifyEscrowAddressResult =
  | { ok: true; derived: PlsEscrowTaprootTree }
  | { ok: false; code: EscrowErrorCode; reason: string };

const HEX64_ANY_RE = /^[0-9a-fA-F]{64}$/;
const HEX66_ANY_RE = /^0[23][0-9a-fA-F]{64}$/;
const HEX128_ANY_RE = /^[0-9a-fA-F]{128}$/;
const CONTRACT_ID_RE = /^esc_[a-z0-9]{8,48}$/;
const PROPOSAL_ID_RE = /^sp_[a-z0-9_-]{8,48}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** BIP-342 Tapscript leaf version (`0xc0`), shared with the Cashu-L1 Boltz swap tree. */
export const TAPLEAF_VERSION = 0xc0;
const SIGHASH_DEFAULT = 0x00;
const INTERNAL_XONLY_BYTES = fromHex(PLS_INTERNAL_PUBKEY_XONLY);

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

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

function safeTokenPreview(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 64);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return typeof value;
}

/** Iterative `O(n)` UTF-16 JSON container nesting check (`O(1)` call stack) run before `JSON.parse`. */
function exceedsJsonNestingDepth(jsonText: string, maxDepth: number): boolean {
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
function exceedsObjectDepthOrNodeCap(root: unknown, maxDepth: number, maxNodes = 4_096): boolean {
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

function resolveEscrowNetwork(
  network: unknown,
  _options?: EscrowPolicyOptions,
): {
  network: EscrowNetwork | "bitcoin";
  plsNetwork: "bitcoin_signet" | "bitcoin_testnet" | "bitcoin_regtest" | "bitcoin";
  hrp: "tb" | "bcrt" | "bc";
} {
  if (network === "bitcoin" || network === "mainnet") {
    if (!ESCROW_MAINNET_ENABLED) {
      throw new PlsEscrowError(
        "mainnet_disabled",
        "Mainnet escrow is disabled by policy (ESCROW_MAINNET_ENABLED = false); use signet, mutinynet, or testnet",
      );
    }
    return { network: "bitcoin", plsNetwork: "bitcoin", hrp: "bc" };
  }
  if (network === "signet" || network === "mutinynet") {
    return { network, plsNetwork: "bitcoin_signet", hrp: "tb" };
  }
  if (network === "testnet" || network === "testnet4") {
    return { network, plsNetwork: "bitcoin_testnet", hrp: "tb" };
  }
  if (network === "regtest") {
    return { network: "regtest", plsNetwork: "bitcoin_regtest", hrp: "bcrt" };
  }
  throw new PlsEscrowError("unknown_network", `Unsupported escrow network: ${safeTokenPreview(network)}`);
}

/** Minimal Bitcoin CScriptNum push encoding (matches `bitcoin::script::Builder::push_int`). */
export function encodeBitcoinScriptInt(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new PlsEscrowError("invalid_timelock", "Script integer must be a non-negative safe integer");
  }
  if (n === 0) return Uint8Array.of(0x00);
  if (n >= 1 && n <= 16) return Uint8Array.of(0x50 + n);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.push(v & 0xff);
    v = Math.floor(v / 256);
  }
  if ((bytes[bytes.length - 1]! & 0x80) !== 0) {
    bytes.push(0x00);
  }
  return Uint8Array.of(bytes.length, ...bytes);
}

function buildMultisigTapscript(xonlyKeys: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  xonlyKeys.forEach((keyHex, i) => {
    parts.push(Uint8Array.of(0x20), fromHex(keyHex), Uint8Array.of(i === 0 ? 0xac : 0xba));
  });
  parts.push(encodeBitcoinScriptInt(xonlyKeys.length), Uint8Array.of(0x9c));
  return concatBytes(...parts);
}

function buildCsvRecoveryTapscript(timelockBlocks: number, buyerXonly: string): Uint8Array {
  // <timelockBlocks> OP_CHECKSEQUENCEVERIFY (0xb2) OP_DROP (0x75) <0x20> <buyerXonly> OP_CHECKSIG (0xac)
  return concatBytes(
    encodeBitcoinScriptInt(timelockBlocks),
    Uint8Array.of(0xb2, 0x75, 0x20),
    fromHex(buyerXonly),
    Uint8Array.of(0xac),
  );
}

function combinations<T>(items: readonly T[], k: number): T[][] {
  if (k <= 0 || k > items.length) return [];
  const out: T[][] = [];
  const cur: T[] = [];
  const walk = (start: number): void => {
    if (cur.length === k) {
      out.push([...cur]);
      return;
    }
    for (let i = start; i <= items.length - (k - cur.length); i++) {
      cur.push(items[i]!);
      walk(i + 1);
      cur.pop();
    }
  };
  walk(0);
  return out;
}

export function computeTapLeafHash(script: Uint8Array, leafVersion = TAPLEAF_VERSION): Uint8Array {
  return schnorr.utils.taggedHash(
    "TapLeaf",
    concatBytes(Uint8Array.of(leafVersion), compactSize(script.length), script),
  );
}

export function computeTapBranchHash(a: Uint8Array, b: Uint8Array): Uint8Array {
  return compareBytes(a, b) < 0
    ? schnorr.utils.taggedHash("TapBranch", concatBytes(a, b))
    : schnorr.utils.taggedHash("TapBranch", concatBytes(b, a));
}

/**
 * Exact port of `rust-bitcoin`'s `TaprootBuilder::with_huffman_tree`:
 * pops the smallest weight first, breaking equal-weight ties by descending `TapNodeHash`
 * (matching `BinaryHeap<(Reverse<u32>, NodeInfo)>`), and records each leaf's Merkle proof.
 */
function buildHuffmanTapTree(
  leaves: readonly { weight: number; leafHash: Uint8Array }[],
): { root: Uint8Array; proofs: Uint8Array[][] } {
  const pool = leaves.map((leaf, index) => ({
    weight: leaf.weight,
    hash: leaf.leafHash,
    members: new Map<number, Uint8Array[]>([[index, []]]),
  }));
  while (pool.length > 1) {
    pool.sort((x, y) => x.weight - y.weight || -compareBytes(x.hash, y.hash));
    const a = pool.shift()!;
    const b = pool.shift()!;
    const merged = new Map<number, Uint8Array[]>();
    for (const [idx, path] of a.members) merged.set(idx, [...path, b.hash]);
    for (const [idx, path] of b.members) merged.set(idx, [...path, a.hash]);
    pool.push({
      weight: a.weight + b.weight,
      hash: computeTapBranchHash(a.hash, b.hash),
      members: merged,
    });
  }
  const top = pool[0]!;
  return {
    root: top.hash,
    proofs: leaves.map((_, i) => top.members.get(i) ?? []),
  };
}

function validateSats(value: unknown, field: string, allowZero = false): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new PlsEscrowError("amount_out_of_range", `${field} must be a whole number of satoshis`);
  }
  if (allowZero && value === 0) return 0;
  if (value < ESCROW_LIMITS.dustSats) {
    throw new PlsEscrowError(
      "dust_amount",
      `${field} (${value} sats) is below the ${ESCROW_LIMITS.dustSats}-sat dust floor`,
    );
  }
  if (value > ESCROW_LIMITS.maxSats) {
    throw new PlsEscrowError("amount_out_of_range", `${field} exceeds 21,000,000 BTC`);
  }
  return value;
}

/**
 * Deterministically derives the `pls-agent` 2-of-3 (or `k`-of-`n` arbitrator) Taproot script tree,
 * Merkle proofs, control blocks, output scriptPubKey, and bech32m `tb1p...` address.
 */
export function derivePlsEscrowTaproot(
  spec: PlsEscrowSpec,
  options?: EscrowPolicyOptions,
): PlsEscrowTaprootTree {
  if (!spec || typeof spec !== "object") {
    throw new PlsEscrowError("invalid_frame", "Escrow spec must be an object");
  }
  const net = resolveEscrowNetwork(spec.network, options);

  if (typeof spec.termsHash !== "string" || !HEX64_ANY_RE.test(spec.termsHash.trim())) {
    throw new PlsEscrowError("invalid_terms_hash", "termsHash must be 64 hexadecimal characters (SHA-256)");
  }
  const termsHash = spec.termsHash.trim().toLowerCase();

  const amountSats = validateSats(spec.amountSats, "amountSats", false);
  const sellerBondSats = validateSats(spec.sellerBondSats ?? 0, "sellerBondSats", true);
  const totalCollateralSats = amountSats + sellerBondSats;
  if (totalCollateralSats > ESCROW_LIMITS.maxSats) {
    throw new PlsEscrowError("amount_out_of_range", "Total collateral exceeds 21,000,000 BTC");
  }

  const collateralType: EscrowCollateralType = spec.collateralType ?? "taproot-v0";
  if (!ESCROW_COLLATERAL_TYPES.includes(collateralType)) {
    throw new PlsEscrowError("invalid_collateral_type", `Unsupported collateralType: ${safeTokenPreview(collateralType)}`);
  }

  const timelockBlocks = spec.timelockBlocks ?? 0;
  if (!Number.isSafeInteger(timelockBlocks) || timelockBlocks < 0 || timelockBlocks > ESCROW_LIMITS.maxTimelockBlocks) {
    throw new PlsEscrowError(
      "invalid_timelock",
      `timelockBlocks must be an integer between 0 and ${ESCROW_LIMITS.maxTimelockBlocks}`,
    );
  }
  if (collateralType === "taproot-v0" && timelockBlocks !== 0) {
    throw new PlsEscrowError("invalid_timelock", "taproot-v0 requires timelockBlocks = 0; use taproot-csv-v1 for CSV timelocks");
  }
  if (collateralType === "taproot-csv-v1") {
    if (timelockBlocks < 1) {
      throw new PlsEscrowError("invalid_timelock", "taproot-csv-v1 requires timelockBlocks >= 1");
    }
    if (sellerBondSats > 0) {
      throw new PlsEscrowError(
        "invalid_timelock",
        "taproot-csv-v1 unilateral buyer recovery is not allowed when sellerBondSats > 0",
      );
    }
  }

  const buyerXonly = normalizeEscrowXonlyPubkey(spec.buyerXonly);
  const sellerXonly = normalizeEscrowXonlyPubkey(spec.sellerXonly);
  if (buyerXonly === sellerXonly) {
    throw new PlsEscrowError("duplicate_pubkey", "Buyer and seller public keys must be distinct");
  }

  const rawArbitrators: string[] = [];
  if (spec.arbitrators !== undefined) {
    if (!Array.isArray(spec.arbitrators)) {
      throw new PlsEscrowError("invalid_quorum", "arbitrators must be an array of public keys");
    }
    for (let i = 0; i < spec.arbitrators.length; i++) {
      if (!(i in spec.arbitrators)) {
        throw new PlsEscrowError("invalid_pubkey", "Sparse arbitrators array is forbidden");
      }
      rawArbitrators.push(spec.arbitrators[i]!);
    }
  } else if (spec.arbitratorXonly !== undefined) {
    rawArbitrators.push(spec.arbitratorXonly);
  }
  if (rawArbitrators.length < 1 || rawArbitrators.length > ESCROW_LIMITS.maxArbitrators) {
    throw new PlsEscrowError(
      "invalid_quorum",
      `arbitrators list must contain 1 to ${ESCROW_LIMITS.maxArbitrators} public keys`,
    );
  }

  const arbitrators = rawArbitrators.map(normalizeEscrowXonlyPubkey);
  const seen = new Set<string>([buyerXonly, sellerXonly]);
  for (const arb of arbitrators) {
    if (seen.has(arb)) {
      throw new PlsEscrowError("duplicate_pubkey", "Every buyer, seller, and arbitrator public key must be distinct");
    }
    seen.add(arb);
  }

  const quorum = spec.quorum ?? 1;
  if (!Number.isSafeInteger(quorum) || quorum < 1 || quorum > arbitrators.length) {
    throw new PlsEscrowError(
      "invalid_quorum",
      `quorum (${quorum}) must be between 1 and arbitrators.length (${arbitrators.length})`,
    );
  }

  const rawLeaves: { kind: PlsTapLeafKind; weight: number; keys: string[]; script: Uint8Array }[] = [];
  rawLeaves.push({
    kind: "cooperative",
    weight: 5,
    keys: [buyerXonly, sellerXonly],
    script: buildMultisigTapscript([buyerXonly, sellerXonly]),
  });

  const arbCombos = combinations(arbitrators, quorum);
  for (const combo of arbCombos) {
    const keys = [buyerXonly, ...combo];
    rawLeaves.push({
      kind: "buyer_dispute",
      weight: 1,
      keys,
      script: buildMultisigTapscript(keys),
    });
  }
  for (const combo of arbCombos) {
    const keys = [sellerXonly, ...combo];
    rawLeaves.push({
      kind: "seller_dispute",
      weight: 1,
      keys,
      script: buildMultisigTapscript(keys),
    });
  }
  if (collateralType === "taproot-csv-v1") {
    rawLeaves.push({
      kind: "csv_recovery",
      weight: 1,
      keys: [buyerXonly],
      script: buildCsvRecoveryTapscript(timelockBlocks, buyerXonly),
    });
  }

  const hashedLeaves = rawLeaves.map((leaf) => ({
    ...leaf,
    leafHash: computeTapLeafHash(leaf.script),
  }));

  const { root: merkleRoot, proofs } = buildHuffmanTapTree(hashedLeaves);
  const tweak = schnorr.utils.taggedHash("TapTweak", concatBytes(INTERNAL_XONLY_BYTES, merkleRoot));
  const tweakScalar = bytesToNumberBE(tweak);
  if (tweakScalar === 0n || tweakScalar >= secp256k1.Point.Fn.ORDER) {
    throw new PlsEscrowError("invalid_pubkey", "TapTweak scalar out of curve order");
  }

  const internalPoint = schnorr.utils.lift_x(bytesToNumberBE(INTERNAL_XONLY_BYTES));
  const outputPoint = internalPoint.add(secp256k1.Point.BASE.multiply(tweakScalar));
  if (outputPoint.equals(secp256k1.Point.ZERO)) {
    throw new PlsEscrowError("invalid_pubkey", "Tweaked Taproot output point at infinity");
  }

  const outputParity: 0 | 1 = (outputPoint.y & 1n) === 1n ? 1 : 0;
  const outputPubkey = numberToBytesBE(outputPoint.x, 32);
  const scriptPubKey = concatBytes(Uint8Array.of(0x51, 0x20), outputPubkey);
  const address = bech32m.encode(net.hrp, [1, ...bech32m.toWords(outputPubkey)]);

  const leaves: PlsTaprootLeaf[] = hashedLeaves.map((leaf, index) => {
    const merkleProof = proofs[index]!;
    const controlBlock = concatBytes(
      Uint8Array.of(TAPLEAF_VERSION | outputParity),
      INTERNAL_XONLY_BYTES,
      ...merkleProof,
    );
    return {
      index,
      kind: leaf.kind,
      weight: leaf.weight,
      keys: leaf.keys,
      script: leaf.script,
      scriptHex: toHex(leaf.script),
      leafHash: leaf.leafHash,
      leafHashHex: toHex(leaf.leafHash),
      merkleProof,
      controlBlock,
      controlBlockHex: toHex(controlBlock),
    };
  });

  return {
    network: net.network,
    plsNetwork: net.plsNetwork,
    hrp: net.hrp,
    collateralType,
    quorum,
    timelockBlocks,
    amountSats,
    sellerBondSats,
    totalCollateralSats,
    termsHash,
    buyerXonly,
    sellerXonly,
    arbitrators,
    internalPubkeyXonly: PLS_INTERNAL_PUBKEY_XONLY,
    merkleRoot,
    merkleRootHex: toHex(merkleRoot),
    outputPubkey,
    outputPubkeyHex: toHex(outputPubkey),
    outputParity,
    scriptPubKey,
    scriptPubKeyHex: toHex(scriptPubKey),
    address,
    leaves,
  };
}

/**
 * Recomputes the Taproot script tree from `spec` and verifies `claimedAddress` fails closed on any mismatch,
 * wrong network prefix, mixed-case/non-bech32m address, duplicate pubkey, dust amount, or Mainnet address.
 */
export function verifyEscrowAddress(
  spec: PlsEscrowSpec,
  claimedAddress: unknown,
  options?: EscrowPolicyOptions,
): VerifyEscrowAddressResult {
  let derived: PlsEscrowTaprootTree;
  try {
    derived = derivePlsEscrowTaproot(spec, options);
  } catch (err) {
    if (err instanceof PlsEscrowError) return { ok: false, code: err.code, reason: err.message };
    return { ok: false, code: "invalid_address", reason: err instanceof Error ? err.message : "Invalid escrow spec" };
  }

  if (typeof claimedAddress !== "string" || claimedAddress.length < 14 || claimedAddress.length > 90) {
    return { ok: false, code: "invalid_address", reason: "Claimed address is missing or out of bounds" };
  }
  if (claimedAddress !== claimedAddress.toLowerCase() && claimedAddress !== claimedAddress.toUpperCase()) {
    return { ok: false, code: "invalid_address", reason: "Claimed bech32m address mixes upper and lower case" };
  }
  const lower = claimedAddress.toLowerCase();
  if (lower.startsWith("bc1") && !ESCROW_MAINNET_ENABLED) {
    return { ok: false, code: "mainnet_disabled", reason: "Mainnet bc1 addresses are disabled by policy" };
  }

  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32m.decode(lower as `${string}1${string}`, 90);
  } catch {
    return { ok: false, code: "invalid_address", reason: "Claimed address is not valid bech32m" };
  }
  if (decoded.prefix !== derived.hrp) {
    return {
      ok: false,
      code: "network_mismatch",
      reason: `Claimed address prefix "${decoded.prefix}" does not match expected "${derived.hrp}"`,
    };
  }
  if (decoded.words.length < 1 || decoded.words[0] !== 1) {
    return { ok: false, code: "invalid_address", reason: "Claimed address is not witness version 1 (P2TR)" };
  }
  let program: Uint8Array;
  try {
    program = bech32m.fromWords(decoded.words.slice(1));
  } catch {
    return { ok: false, code: "invalid_address", reason: "Claimed address has invalid witness program padding" };
  }
  if (program.length !== 32) {
    return { ok: false, code: "invalid_address", reason: "Claimed P2TR witness program is not 32 bytes" };
  }
  if (!bytesEqual(program, derived.outputPubkey) || lower !== derived.address) {
    return {
      ok: false,
      code: "address_mismatch",
      reason: `Claimed address ${lower} does not match recomputed Taproot address ${derived.address}`,
    };
  }
  return { ok: true, derived };
}

// ---- `pls-core` canonical JSON (`hashFromJSON`) & UnsignedContract ----

function arrayIndexKey(key: string): number | undefined {
  if (!key || !/^\d+$/.test(key)) return undefined;
  if (key.length > 1 && key.startsWith("0")) return undefined;
  const n = Number(key);
  return Number.isSafeInteger(n) && n < 4_294_967_295 ? n : undefined;
}

function compareUtf16Units(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function writePlsCanonicalJson(value: unknown, depth: number): string {
  if (depth > ESCROW_LIMITS.maxJsonDepth) {
    throw new PlsEscrowError("invalid_frame", "JSON nesting exceeds maximum depth");
  }
  if (value === null || value === undefined) {
    throw new PlsEscrowError("invalid_frame", "null and undefined are forbidden in PLS canonical JSON");
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new PlsEscrowError("invalid_frame", "Only safe integer numbers are supported in PLS contracts");
    }
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const entries: [string, unknown][] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) {
        throw new PlsEscrowError("invalid_frame", "Sparse arrays are forbidden in PLS canonical JSON");
      }
      entries.push([String(i), value[i]]);
    }
    return writePlsObjectEntries(entries, depth + 1);
  }
  if (isPlainObject(value)) {
    if (hasForbiddenKey(value)) {
      throw new PlsEscrowError("invalid_frame", "Forbidden prototype key in PLS JSON");
    }
    return writePlsObjectEntries(Object.entries(value), depth + 1);
  }
  throw new PlsEscrowError("invalid_frame", "Unsupported value in PLS canonical JSON");
}

function writePlsObjectEntries(entries: [string, unknown][], depth: number): string {
  const sorted = [...entries].sort(([a], [b]) => {
    const ia = arrayIndexKey(a);
    const ib = arrayIndexKey(b);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return compareUtf16Units(a, b);
  });
  return `{${sorted.map(([k, v]) => `${JSON.stringify(k)}:${writePlsCanonicalJson(v, depth)}`).join(",")}}`;
}

/** Byte-for-byte port of `pls_core::hash::canonical_json` and `hash_from_json`. */
export function plsCanonicalJson(value: unknown): string {
  if (!isPlainObject(value)) {
    throw new PlsEscrowError("invalid_frame", "plsHashFromJson expects a plain JSON object at the top level");
  }
  if (exceedsObjectDepthOrNodeCap(value, ESCROW_LIMITS.maxJsonDepth)) {
    throw new PlsEscrowError("invalid_frame", "JSON nesting exceeds maximum depth");
  }
  return writePlsCanonicalJson(value, 0);
}

export function plsHashFromJson(value: unknown): Uint8Array {
  return sha256(utf8Encode(plsCanonicalJson(value)));
}

export function plsHashFromJsonHex(value: unknown): string {
  return toHex(plsHashFromJson(value));
}

export interface PlsPartyPubkeys {
  clients: [string, string];
  arbitrators: string[];
}

export interface PlsUnsignedContract {
  collateral: {
    network: string;
    arbitratorsQuorum: number;
    multisigAddress: string;
    pubkeys: PlsPartyPubkeys;
    type: EscrowCollateralType;
  };
  communication: {
    type: "nostr";
    identifiers: PlsPartyPubkeys;
  };
  document: {
    fileHash: string;
    pubkeys: PlsPartyPubkeys;
  };
  version: 0;
}

export interface PlsSignedContract extends PlsUnsignedContract {
  signatures: Record<string, string>;
}

/** Builds the canonical `version: 0` `UnsignedContract` matching `pls-agent` and `pls-bjp`. */
export function buildPlsUnsignedContract(
  spec: PlsEscrowSpec,
  options?: EscrowPolicyOptions,
): { contract: PlsUnsignedContract; derived: PlsEscrowTaprootTree; digest: Uint8Array; digestHex: string } {
  const derived = derivePlsEscrowTaproot(spec, options);
  const pubkeys: PlsPartyPubkeys = {
    clients: [derived.buyerXonly, derived.sellerXonly],
    arbitrators: [...derived.arbitrators],
  };
  const contract: PlsUnsignedContract = {
    collateral: {
      network: derived.plsNetwork,
      arbitratorsQuorum: derived.quorum,
      multisigAddress: derived.address,
      pubkeys: { clients: [...pubkeys.clients] as [string, string], arbitrators: [...pubkeys.arbitrators] },
      type: derived.collateralType,
    },
    communication: {
      type: "nostr",
      identifiers: { clients: [...pubkeys.clients] as [string, string], arbitrators: [...pubkeys.arbitrators] },
    },
    document: {
      fileHash: derived.termsHash,
      pubkeys: { clients: [...pubkeys.clients] as [string, string], arbitrators: [...pubkeys.arbitrators] },
    },
    version: 0,
  };
  const digest = plsHashFromJson(contract);
  return { contract, derived, digest, digestHex: toHex(digest) };
}

/** Formats a signed contract identically to `pls-core::Contract::to_file_string` (4-space indent, no trailing newline). */
export function formatPlsContractFile(contract: PlsSignedContract): string {
  if (!contract || typeof contract !== "object" || !isPlainObject(contract.signatures)) {
    throw new PlsEscrowError("invalid_frame", "Invalid signed PLS contract object");
  }
  const orderedSigs: Record<string, string> = {};
  for (const k of Object.keys(contract.signatures).sort(compareUtf16Units)) {
    orderedSigs[k] = contract.signatures[k]!;
  }
  return JSON.stringify(
    {
      collateral: contract.collateral,
      communication: contract.communication,
      document: contract.document,
      version: contract.version,
      signatures: orderedSigs,
    },
    null,
    4,
  );
}

// ---- BIP-340 Role-Binding, Contract Signatures & BIP-342 Tapscript Witnesses ----

function assertSecretKey32(secretKey: Uint8Array): void {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) {
    throw new PlsEscrowError("invalid_pubkey", "Secret key must be a 32-byte Uint8Array");
  }
  const scalar = bytesToNumberBE(secretKey);
  if (scalar <= 0n || scalar >= secp256k1.Point.Fn.ORDER) {
    throw new PlsEscrowError("invalid_pubkey", "Secret key scalar out of secp256k1 range");
  }
}

export function escrowXonlyPubkeyFromSecret(secretKey: Uint8Array): string {
  assertSecretKey32(secretKey);
  return toHex(schnorr.getPublicKey(secretKey));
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

export function signEscrowRoleBind(
  secretKey: Uint8Array,
  params: { contractId: string; role: EscrowRole; ghostlyPeerKey: string; termsHash: string },
): { xonly: string; roleBindSig: string } {
  assertSecretKey32(secretKey);
  const digest = escrowRoleBindDigest(params.contractId, params.role, params.ghostlyPeerKey, params.termsHash);
  const xonly = toHex(schnorr.getPublicKey(secretKey));
  const sig = schnorr.sign(digest, secretKey);
  return { xonly, roleBindSig: toHex(sig) };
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

export const computeEscrowRoleBindDigest = escrowRoleBindDigest;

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

export const computeEscrowPayoutBindDigest = escrowPayoutBindDigest;

export function signEscrowPayoutBind(
  secretKey: Uint8Array,
  params: { contractId: string; role: EscrowRole; payoutAddress: string; termsHash: string },
): { xonly: string; payoutBindSig: string } {
  assertSecretKey32(secretKey);
  if (!params || typeof params !== "object") {
    throw new PlsEscrowError("invalid_frame", "Invalid payout-bind parameters");
  }
  const addrCheck = validateEscrowPayoutAddress(params.payoutAddress);
  if (!addrCheck.ok) {
    throw new PlsEscrowError(addrCheck.code, addrCheck.reason);
  }
  const digest = escrowPayoutBindDigest(params.contractId, params.role, params.payoutAddress, params.termsHash);
  const xonly = toHex(schnorr.getPublicKey(secretKey));
  const sig = schnorr.sign(digest, secretKey);
  return { xonly, payoutBindSig: toHex(sig) };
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

export function signPlsContractDigest(secretKey: Uint8Array, digest: Uint8Array): { xonly: string; signature: string } {
  assertSecretKey32(secretKey);
  if (!(digest instanceof Uint8Array) || digest.length !== 32) {
    throw new PlsEscrowError("invalid_signature", "Contract digest must be 32 bytes");
  }
  return {
    xonly: toHex(schnorr.getPublicKey(secretKey)),
    signature: toHex(schnorr.sign(digest, secretKey)),
  };
}

export function verifyPlsContractSignature(xonly: string, digest: Uint8Array, signatureHex: string): boolean {
  try {
    if (!(digest instanceof Uint8Array) || digest.length !== 32) return false;
    const norm = normalizeEscrowXonlyPubkey(xonly);
    if (typeof signatureHex !== "string" || !HEX128_ANY_RE.test(signatureHex)) return false;
    return schnorr.verify(fromHex(signatureHex.toLowerCase()), digest, fromHex(norm));
  } catch {
    return false;
  }
}

/**
 * BIP-341 / BIP-342 `TapSighash` for Taproot script-path spends (`ext_flag = 1`, no annex, `codesep_pos = 0xffffffff`).
 * Enforces `SIGHASH_DEFAULT (0x00)` so every signature commits to all inputs and all outputs.
 */
export function computeTapscriptSighash(
  tx: Tx,
  prevouts: readonly TxOutput[],
  inputIndex: number,
  leafHash: Uint8Array,
  hashType = SIGHASH_DEFAULT,
): Uint8Array {
  if (hashType !== SIGHASH_DEFAULT) {
    throw new PlsEscrowError("invalid_signature", "Only SIGHASH_DEFAULT (0x00) is permitted in PLS escrow spends");
  }
  return computeTaprootSighashDefault(tx, prevouts, inputIndex, { leafHash });
}

/** BIP-341 `TapSighash` for key-path spends (`ext_flag = 0`, no annex, `SIGHASH_DEFAULT = 0x00`). */
export function computeTaprootKeyPathSighash(
  tx: Tx,
  prevouts: readonly TxOutput[],
  inputIndex: number,
): Uint8Array {
  return computeTaprootSighashDefault(tx, prevouts, inputIndex, null);
}

/**
 * The one BIP-341 `SIGHASH_DEFAULT` message body behind both entry points above: `scriptPath === null` is the key
 * path (`spend_type = 0x00`, the message ends at `input_index`); otherwise BIP-342 appends `tapleaf_hash`,
 * `key_version = 0x00` and `codesep_pos = 0xffffffff` (`spend_type = 0x02`).
 */
function computeTaprootSighashDefault(
  tx: Tx,
  prevouts: readonly TxOutput[],
  inputIndex: number,
  scriptPath: { leafHash: Uint8Array } | null,
): Uint8Array {
  if (tx.inputs.length === 0 || prevouts.length !== tx.inputs.length) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "prevouts length must equal tx.inputs length");
  }
  if (!Number.isSafeInteger(inputIndex) || inputIndex < 0 || inputIndex >= tx.inputs.length) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "inputIndex out of range");
  }
  const leafHash = scriptPath?.leafHash;
  if (scriptPath !== null && (!(leafHash instanceof Uint8Array) || leafHash.length !== 32)) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "leafHash must be 32 bytes");
  }

  const shaPrevouts = sha256(concatBytes(...tx.inputs.map((i) => concatBytes(i.txid, u32(i.vout)))));
  const shaAmounts = sha256(concatBytes(...prevouts.map((o) => u64(o.value))));
  const shaScriptPubKeys = sha256(concatBytes(...prevouts.map((o) => varBytes(o.script))));
  const shaSequences = sha256(concatBytes(...tx.inputs.map((i) => u32(i.sequence))));
  const shaOutputs = sha256(concatBytes(...tx.outputs.map((o) => concatBytes(u64(o.value), varBytes(o.script)))));

  return schnorr.utils.taggedHash(
    "TapSighash",
    concatBytes(
      Uint8Array.of(0x00, SIGHASH_DEFAULT), // epoch = 0x00, hash_type
      u32(tx.version),
      u32(tx.lockTime),
      shaPrevouts,
      shaAmounts,
      shaScriptPubKeys,
      shaSequences,
      shaOutputs,
      // spend_type = ext_flag * 2 + (annex_present = 0): ext_flag = 1 on the script path, 0 on the key path
      Uint8Array.of(leafHash === undefined ? 0x00 : 0x02),
      u32(inputIndex),
      ...(leafHash === undefined
        ? []
        : [
            leafHash,
            Uint8Array.of(0x00), // key_version = 0
            u32(0xffffffff), // codesep_pos = none
          ]),
    ),
  );
}

/** Signs every input of `tx` under `leafHash` with `SIGHASH_DEFAULT` (64-byte BIP-340 signature per input). */
export function signEscrowTapscriptSpend(
  secretKey: Uint8Array,
  tx: Tx,
  prevouts: readonly TxOutput[],
  leafHash: Uint8Array,
): { signerXonly: string; signaturesHex: string[] } {
  assertSecretKey32(secretKey);
  const signerXonly = toHex(schnorr.getPublicKey(secretKey));
  const signaturesHex = tx.inputs.map((_, idx) => {
    const sighash = computeTapscriptSighash(tx, prevouts, idx, leafHash, SIGHASH_DEFAULT);
    return toHex(schnorr.sign(sighash, secretKey));
  });
  return { signerXonly, signaturesHex };
}

export type EscrowCosignProof =
  | {
      mode: "partial";
      signerXonly: string;
      leafHashHex: string;
      /** One 64-byte hex Schnorr signature (`SIGHASH_DEFAULT`) per transaction input. */
      signaturesHex: readonly string[];
    }
  | {
      mode: "finalized_witness";
    };

function checkCsvRecoveryInputConsensus(
  tx: Tx,
  inputIndex: number,
  timelockBlocks: number,
): { ok: true } | { ok: false; code: "invalid_timelock"; reason: string } {
  // BIP-68 / BIP-112 EvalCheckSequenceVerify fails if unsigned uint32 nVersion < 2.
  if ((tx.version >>> 0) < 2) {
    return {
      ok: false,
      code: "invalid_timelock",
      reason: "CSV recovery requires transaction version >= 2 (BIP-68)",
    };
  }
  const sequence = tx.inputs[inputIndex]!.sequence >>> 0;
  if ((sequence & 0x80000000) !== 0) {
    return { ok: false, code: "invalid_timelock", reason: "CSV recovery input disables relative locktime" };
  }
  if ((sequence & 0x00400000) !== 0) {
    return {
      ok: false,
      code: "invalid_timelock",
      reason: "CSV recovery input sets SEQUENCE_LOCKTIME_TYPE_FLAG (time units) on a block-height CSV leaf",
    };
  }
  if ((sequence & 0x0000ffff) < timelockBlocks) {
    return { ok: false, code: "invalid_timelock", reason: "CSV recovery input sequence is below timelockBlocks" };
  }
  return { ok: true };
}

function isValidTxShape(tx: unknown): tx is Tx {
  if (!tx || typeof tx !== "object") return false;
  const cand = tx as Partial<Tx>;
  if (typeof cand.version !== "number" || !Number.isSafeInteger(cand.version)) return false;
  if (typeof cand.lockTime !== "number" || !Number.isSafeInteger(cand.lockTime) || cand.lockTime < 0 || cand.lockTime > 0xffffffff) {
    return false;
  }
  if (!Array.isArray(cand.inputs) || !Array.isArray(cand.outputs)) return false;
  for (let i = 0; i < cand.inputs.length; i++) {
    if (!(i in cand.inputs)) return false;
    const inp = cand.inputs[i];
    if (
      !inp ||
      typeof inp !== "object" ||
      !(inp.txid instanceof Uint8Array) ||
      inp.txid.length !== 32 ||
      typeof inp.vout !== "number" ||
      !Number.isSafeInteger(inp.vout) ||
      inp.vout < 0 ||
      inp.vout > 0xffffffff ||
      !(inp.scriptSig instanceof Uint8Array) ||
      typeof inp.sequence !== "number" ||
      !Number.isSafeInteger(inp.sequence)
    ) {
      return false;
    }
  }
  for (let i = 0; i < cand.outputs.length; i++) {
    if (!(i in cand.outputs)) return false;
    const out = cand.outputs[i];
    if (
      !out ||
      typeof out !== "object" ||
      typeof out.value !== "bigint" ||
      out.value < 0n ||
      out.value > BigInt(ESCROW_LIMITS.maxSats) ||
      !(out.script instanceof Uint8Array)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Verifies either a 1-of-2 partial Tapscript co-signature across all inputs of `tx` OR a finalized `tx` witness stack
 * (`[...sigsReversed, leafScript, controlBlock]`) against the recomputed `PlsEscrowTaprootTree`.
 */
export function verifyEscrowCosign(params: {
  derived: PlsEscrowTaprootTree;
  tx: Tx;
  prevoutValuesSats: readonly number[];
  proof: EscrowCosignProof;
}): { ok: true; leaf: PlsTaprootLeaf } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (!params || typeof params !== "object") {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid cosign verification parameters" };
  }
  const { derived, tx, prevoutValuesSats, proof } = params;
  if (
    !derived ||
    typeof derived !== "object" ||
    !(derived.scriptPubKey instanceof Uint8Array) ||
    !Array.isArray(derived.leaves) ||
    !isValidTxShape(tx) ||
    !Array.isArray(prevoutValuesSats) ||
    !proof ||
    typeof proof !== "object" ||
    (proof.mode !== "partial" && proof.mode !== "finalized_witness")
  ) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed derived tree, transaction, prevouts, or proof" };
  }
  if (tx.inputs.length === 0 || tx.inputs.length !== prevoutValuesSats.length) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "Input count does not match prevoutValuesSats" };
  }
  for (let i = 0; i < prevoutValuesSats.length; i++) {
    if (!(i in prevoutValuesSats)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Sparse prevoutValuesSats array" };
    }
    const val = prevoutValuesSats[i];
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val <= 0 || val > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "amount_out_of_range", reason: "Invalid prevout satoshi value" };
    }
  }
  const prevouts: TxOutput[] = prevoutValuesSats.map((sats) => ({
    value: BigInt(sats),
    script: derived.scriptPubKey,
  }));

  if (proof.mode === "partial") {
    let signer: string;
    try {
      signer = normalizeEscrowXonlyPubkey(proof.signerXonly);
    } catch {
      return { ok: false, code: "invalid_pubkey", reason: "Invalid signer x-only public key" };
    }
    const leafHashLower = typeof proof.leafHashHex === "string" ? proof.leafHashHex.toLowerCase() : "";
    const leaf = derived.leaves.find((l) => l.leafHashHex === leafHashLower);
    if (!leaf) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Leaf hash does not belong to this escrow contract" };
    }
    if (!leaf.keys.includes(signer)) {
      return { ok: false, code: "invalid_signature", reason: "Signer public key is not part of the selected Tapscript leaf" };
    }
    if (!Array.isArray(proof.signaturesHex) || proof.signaturesHex.length !== tx.inputs.length) {
      return { ok: false, code: "invalid_signature", reason: "Partial signature count does not match input count" };
    }
    for (let i = 0; i < tx.inputs.length; i++) {
      if (!(i in proof.signaturesHex)) {
        return { ok: false, code: "invalid_signature", reason: `Missing partial signature on input ${i}` };
      }
      if (leaf.kind === "csv_recovery") {
        const csvCheck = checkCsvRecoveryInputConsensus(tx, i, derived.timelockBlocks);
        if (!csvCheck.ok) return csvCheck;
      }
      const sigHex = proof.signaturesHex[i];
      if (typeof sigHex !== "string" || !HEX128_ANY_RE.test(sigHex)) {
        return { ok: false, code: "invalid_signature", reason: `Input ${i} signature must be 64-byte SIGHASH_DEFAULT hex` };
      }
      try {
        const sighash = computeTapscriptSighash(tx, prevouts, i, leaf.leafHash, SIGHASH_DEFAULT);
        if (!schnorr.verify(fromHex(sigHex.toLowerCase()), sighash, fromHex(signer))) {
          return { ok: false, code: "invalid_signature", reason: `Invalid BIP-342 Schnorr signature on input ${i}` };
        }
      } catch {
        return { ok: false, code: "invalid_signature", reason: `Failed to verify partial signature on input ${i}` };
      }
    }
    return { ok: true, leaf };
  }

  let matchedLeaf: PlsTaprootLeaf | undefined;
  for (let i = 0; i < tx.inputs.length; i++) {
    const w = tx.inputs[i]!.witness;
    if (!Array.isArray(w) || w.length < 3) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: `Input ${i} witness has fewer than 3 elements` };
    }
    for (let k = 0; k < w.length; k++) {
      if (!(k in w) || !(w[k] instanceof Uint8Array)) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: `Input ${i} witness element ${k} is not a Uint8Array` };
      }
    }
    const controlBlock = w[w.length - 1]!;
    const scriptBytes = w[w.length - 2]!;
    const leaf = derived.leaves.find(
      (l) => bytesEqual(l.script, scriptBytes) && bytesEqual(l.controlBlock, controlBlock),
    );
    if (!leaf) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: `Input ${i} script or control block does not match escrow tree` };
    }
    if (matchedLeaf && matchedLeaf.index !== leaf.index) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Inputs spend through inconsistent Tapscript leaves" };
    }
    matchedLeaf = leaf;
    if (leaf.kind === "csv_recovery") {
      const csvCheck = checkCsvRecoveryInputConsensus(tx, i, derived.timelockBlocks);
      if (!csvCheck.ok) return csvCheck;
    }

    const sigCount = w.length - 2;
    if (sigCount !== leaf.keys.length) {
      return { ok: false, code: "incomplete_signatures", reason: `Expected ${leaf.keys.length} witness signatures, got ${sigCount}` };
    }
    let sighash: Uint8Array;
    try {
      sighash = computeTapscriptSighash(tx, prevouts, i, leaf.leafHash, SIGHASH_DEFAULT);
    } catch {
      return { ok: false, code: "invalid_psbt_or_tx", reason: `Failed to compute TapSighash on input ${i}` };
    }
    // Witness stack pushes signatures in reverse key order so the first key in script pops the top signature.
    const reversedKeys = [...leaf.keys].reverse();
    for (let s = 0; s < reversedKeys.length; s++) {
      const sigBytes = w[s]!;
      if (sigBytes.length !== 64) {
        return { ok: false, code: "invalid_signature", reason: `Input ${i} signature ${s} is not 64-byte SIGHASH_DEFAULT` };
      }
      try {
        if (!schnorr.verify(sigBytes, sighash, fromHex(reversedKeys[s]!))) {
          return { ok: false, code: "invalid_signature", reason: `Invalid finalized witness signature for key ${reversedKeys[s]!.slice(0, 8)}...` };
        }
      } catch {
        return { ok: false, code: "invalid_signature", reason: `Malformed finalized witness signature on input ${i}` };
      }
    }
  }
  return { ok: true, leaf: matchedLeaf! };
}

// ---- BIP-174 / BIP-371 PSBT Codec for Tapscript Escrow Co-Signing ----

const PSBT_MAGIC = Uint8Array.of(0x70, 0x73, 0x62, 0x74, 0xff);

export interface DecodedEscrowPsbtInput {
  witnessUtxo: TxOutput;
  tapLeafScripts: {
    controlBlock: Uint8Array;
    script: Uint8Array;
    leafVersion: number;
  }[];
  tapScriptSigs: {
    pubkeyXonly: string;
    leafHash: Uint8Array;
    leafHashHex: string;
    signature: Uint8Array;
    signatureHex: string;
  }[];
}

export interface DecodedEscrowPsbt {
  tx: Tx;
  inputs: DecodedEscrowPsbtInput[];
}

function readPsbtKeyValueMap(r: ByteReader): { key: Uint8Array; val: Uint8Array }[] {
  const entries: { key: Uint8Array; val: Uint8Array }[] = [];
  const seenKeys = new Set<string>();
  for (;;) {
    const keyLen = r.compactSize();
    if (keyLen === 0) break;
    const key = r.take(keyLen);
    const keyHex = toHex(key);
    if (seenKeys.has(keyHex)) {
      throw new PlsEscrowError("invalid_psbt_or_tx", "Duplicate key in PSBT map");
    }
    seenKeys.add(keyHex);
    const val = r.varBytes();
    entries.push({ key, val });
  }
  return entries;
}

/**
 * Strictly decodes a BIP-174 / BIP-371 PSBT (v0) carrying an unsigned transaction, per-input `witnessUtxo`,
 * `tapLeafScript` (`0x16`), and `tapScriptSig` (`0x14`) entries, rejecting non-default sighashes and key-path sigs.
 */
export function decodeEscrowPsbt(
  psbtBytesOrHex: Uint8Array | string,
): { ok: true; psbt: DecodedEscrowPsbt } | { ok: false; code: EscrowErrorCode; reason: string } {
  let rawBytes: Uint8Array;
  if (typeof psbtBytesOrHex === "string") {
    if (
      psbtBytesOrHex.length < 10 ||
      psbtBytesOrHex.length > ESCROW_LIMITS.maxPsbtHexChars ||
      psbtBytesOrHex.length % 2 !== 0 ||
      !/^[0-9a-fA-F]+$/.test(psbtBytesOrHex)
    ) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT must be valid even-length hex within size bounds" };
    }
    rawBytes = fromHex(psbtBytesOrHex);
  } else if (psbtBytesOrHex instanceof Uint8Array) {
    if (psbtBytesOrHex.length < 5 || psbtBytesOrHex.length > ESCROW_LIMITS.maxPsbtHexChars / 2) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT byte length out of bounds" };
    }
    rawBytes = psbtBytesOrHex;
  } else {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT must be a hex string or Uint8Array" };
  }

  try {
    const r = new ByteReader(rawBytes);
    const magic = r.take(5);
    if (!bytesEqual(magic, PSBT_MAGIC)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Missing BIP-174 PSBT magic bytes" };
    }
    const globalEntries = readPsbtKeyValueMap(r);
    let unsignedTxBytes: Uint8Array | undefined;
    for (const { key, val } of globalEntries) {
      if (key[0] === 0x00) {
        if (key.length !== 1) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed PSBT_GLOBAL_UNSIGNED_TX key" };
        }
        unsignedTxBytes = val;
      } else if (key[0] === 0xfb) {
        if (key.length !== 1 || val.length !== 4 || new DataView(val.buffer, val.byteOffset, 4).getUint32(0, true) !== 0) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: "Unsupported PSBT version (expected BIP-174 v0)" };
        }
      }
    }
    if (!unsignedTxBytes) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT is missing PSBT_GLOBAL_UNSIGNED_TX" };
    }
    const tx = decodeTx(unsignedTxBytes);
    if (tx.inputs.length === 0 || tx.inputs.length > ESCROW_LIMITS.maxUtxos) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT input count out of bounds" };
    }
    if (tx.outputs.length === 0 || tx.outputs.length > ESCROW_LIMITS.maxOutputs) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT output count out of bounds" };
    }
    if (tx.inputs.some((inp) => inp.scriptSig.length !== 0 || inp.witness.length !== 0)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT_GLOBAL_UNSIGNED_TX must have empty scriptSig and witness" };
    }

    const inputs: DecodedEscrowPsbtInput[] = [];
    for (let i = 0; i < tx.inputs.length; i++) {
      const inEntries = readPsbtKeyValueMap(r);
      let witnessUtxo: TxOutput | undefined;
      const tapLeafScripts: DecodedEscrowPsbtInput["tapLeafScripts"] = [];
      const tapScriptSigs: DecodedEscrowPsbtInput["tapScriptSigs"] = [];

      for (const { key, val } of inEntries) {
        const keyType = key[0]!;
        if (keyType === 0x01) {
          if (key.length !== 1) {
            return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed PSBT_IN_WITNESS_UTXO key" };
          }
          const ur = new ByteReader(val);
          const value = ur.u64();
          const script = ur.varBytes();
          ur.end();
          witnessUtxo = { value, script };
        } else if (keyType === 0x03) {
          if (key.length !== 1 || val.length !== 4 || new DataView(val.buffer, val.byteOffset, 4).getUint32(0, true) !== SIGHASH_DEFAULT) {
            return { ok: false, code: "invalid_signature", reason: "Only SIGHASH_DEFAULT (0x00) is permitted in PSBT inputs" };
          }
        } else if (keyType === 0x13) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: "Key-path Taproot spends are forbidden in PLS escrow PSBTs" };
        } else if (keyType === 0x14) {
          if (key.length !== 65) {
            return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed PSBT_IN_TAP_SCRIPT_SIG key length" };
          }
          const pubkeyXonly = normalizeEscrowXonlyPubkey(toHex(key.slice(1, 33)));
          const leafHash = key.slice(33, 65);
          if (val.length !== 64) {
            return {
              ok: false,
              code: "invalid_signature",
              reason: "Only 64-byte SIGHASH_DEFAULT Tapscript signatures are permitted in PSBT",
            };
          }
          tapScriptSigs.push({
            pubkeyXonly,
            leafHash,
            leafHashHex: toHex(leafHash),
            signature: val,
            signatureHex: toHex(val),
          });
        } else if (keyType === 0x16) {
          const controlBlock = key.slice(1);
          if (controlBlock.length < 33 || (controlBlock.length - 33) % 32 !== 0 || val.length < 1) {
            return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed PSBT_IN_TAP_LEAF_SCRIPT entry" };
          }
          const script = val.slice(0, val.length - 1);
          const leafVersion = val[val.length - 1]!;
          tapLeafScripts.push({ controlBlock, script, leafVersion });
        }
      }

      if (!witnessUtxo) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: `PSBT input ${i} is missing witness_utxo` };
      }
      inputs.push({ witnessUtxo, tapLeafScripts, tapScriptSigs });
    }

    for (let j = 0; j < tx.outputs.length; j++) {
      readPsbtKeyValueMap(r);
    }
    r.end();
    return { ok: true, psbt: { tx, inputs } };
  } catch (err) {
    if (err instanceof PlsEscrowError) return { ok: false, code: err.code, reason: err.message };
    return { ok: false, code: "invalid_psbt_or_tx", reason: err instanceof Error ? err.message : "Invalid PSBT encoding" };
  }
}

/** Serializes a canonical BIP-174 / BIP-371 v0 PSBT matching `pls-bitcoin-lib` and `rust-bitcoin`. */
export function encodeEscrowPsbt(params: {
  tx: Tx;
  witnessUtxos: readonly TxOutput[];
  leaf: Pick<PlsTaprootLeaf, "script" | "controlBlock">;
  tapScriptSigs?: readonly (readonly { pubkeyXonly: string; leafHash: Uint8Array; signatureHex: string }[])[];
}): Uint8Array {
  if (!isValidTxShape(params.tx) || params.tx.inputs.length === 0 || params.witnessUtxos.length !== params.tx.inputs.length) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "Invalid transaction or witnessUtxos for PSBT encoding");
  }
  const unsignedTx: Tx = {
    version: params.tx.version,
    lockTime: params.tx.lockTime,
    inputs: params.tx.inputs.map((inp) => ({ ...inp, scriptSig: new Uint8Array(0), witness: [] })),
    outputs: params.tx.outputs,
  };
  const unsignedBytes = encodeTx(unsignedTx, false);
  const parts: Uint8Array[] = [
    PSBT_MAGIC,
    varBytes(Uint8Array.of(0x00)),
    varBytes(unsignedBytes),
    Uint8Array.of(0x00),
  ];

  const leafKey = concatBytes(Uint8Array.of(0x16), params.leaf.controlBlock);
  const leafVal = concatBytes(params.leaf.script, Uint8Array.of(TAPLEAF_VERSION));

  for (let i = 0; i < unsignedTx.inputs.length; i++) {
    const wu = params.witnessUtxos[i]!;
    const inKv: { key: Uint8Array; val: Uint8Array }[] = [
      { key: Uint8Array.of(0x01), val: concatBytes(u64(wu.value), varBytes(wu.script)) },
      { key: leafKey, val: leafVal },
    ];
    const sigsForInput = params.tapScriptSigs?.[i] ?? [];
    for (const s of sigsForInput) {
      const normPub = normalizeEscrowXonlyPubkey(s.pubkeyXonly);
      if (!(s.leafHash instanceof Uint8Array) || s.leafHash.length !== 32 || !HEX128_ANY_RE.test(s.signatureHex)) {
        throw new PlsEscrowError("invalid_signature", "Invalid Tapscript signature entry for PSBT");
      }
      inKv.push({
        key: concatBytes(Uint8Array.of(0x14), fromHex(normPub), s.leafHash),
        val: fromHex(s.signatureHex.toLowerCase()),
      });
    }
    inKv.sort((a, b) => compareBytes(a.key, b.key));
    for (const kv of inKv) {
      parts.push(varBytes(kv.key), varBytes(kv.val));
    }
    parts.push(Uint8Array.of(0x00));
  }

  for (let j = 0; j < unsignedTx.outputs.length; j++) {
    parts.push(Uint8Array.of(0x00));
  }
  return concatBytes(...parts);
}

/**
 * Builds 1-of-2 signed `psbtsMetadata` entries matching `pls_core::spend::start` across all Tapscript
 * multisig leaves containing `secretKey`'s x-only public key (or restricted to `leafKinds`).
 */
export function buildSignedEscrowPsbtMetadata(
  params: {
    secretKey: Uint8Array;
    derived: PlsEscrowTaprootTree;
    utxos: readonly EscrowUtxo[];
    outputs: readonly EscrowOutput[];
    lockTime?: number;
    sequence?: number;
    leafKinds?: readonly PlsTapLeafKind[];
  },
  options?: EscrowPolicyOptions,
): EscrowPsbtMetaWire[] {
  assertSecretKey32(params.secretKey);
  const signerXonly = escrowXonlyPubkeyFromSecret(params.secretKey);
  const allowedKinds = params.leafKinds ?? (["cooperative", "buyer_dispute", "seller_dispute"] as const);
  const candidateLeaves = params.derived.leaves.filter(
    (l) => allowedKinds.includes(l.kind) && l.keys.includes(signerXonly),
  );
  if (candidateLeaves.length === 0) {
    throw new PlsEscrowError("invalid_pubkey", "Signer key does not participate in any matching Tapscript leaf");
  }
  if (!Array.isArray(params.utxos) || params.utxos.length === 0) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "utxos must not be empty");
  }
  if (!Array.isArray(params.outputs) || params.outputs.length === 0) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "outputs must not be empty");
  }
  const lockTime = params.lockTime ?? 0;
  if (!Number.isSafeInteger(lockTime) || lockTime < 0 || lockTime > 0xffffffff) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "Invalid transaction lockTime");
  }
  const defaultSequence = lockTime > 0 ? 0xfffffffd : 0xffffffff;
  const sequence = params.sequence ?? defaultSequence;

  const txInputs = params.utxos.map((u) => {
    if (typeof u.txid !== "string" || !HEX64_ANY_RE.test(u.txid) || !Number.isSafeInteger(u.vout) || u.vout < 0 || u.vout > 0xffffffff) {
      throw new PlsEscrowError("invalid_psbt_or_tx", "Invalid UTXO outpoint");
    }
    if (!Number.isSafeInteger(u.sats) || u.sats <= 0 || u.sats > ESCROW_LIMITS.maxSats) {
      throw new PlsEscrowError("amount_out_of_range", "Invalid UTXO sats");
    }
    const txidInternal = fromHex(u.txid.toLowerCase()).slice().reverse();
    return {
      txid: txidInternal,
      vout: u.vout,
      scriptSig: new Uint8Array(0),
      sequence,
      witness: [] as Uint8Array[],
    };
  });
  const witnessUtxos: TxOutput[] = params.utxos.map((u) => ({
    value: BigInt(u.sats),
    script: params.derived.scriptPubKey,
  }));
  const txOutputs: TxOutput[] = params.outputs.map((o) => {
    const addrRes = decodeAllowedEscrowAddress(o.address, params.derived.network, options);
    if (!addrRes.ok) throw new PlsEscrowError(addrRes.code, addrRes.reason);
    if (!Number.isSafeInteger(o.sats) || o.sats <= 0 || o.sats > ESCROW_LIMITS.maxSats) {
      throw new PlsEscrowError("dust_amount", "Invalid output sats");
    }
    return { value: BigInt(o.sats), script: addrRes.info.scriptPubKey };
  });
  const unsignedTx: Tx = {
    version: 2,
    inputs: txInputs,
    outputs: txOutputs,
    lockTime,
  };

  return candidateLeaves.map((leaf) => {
    const signed = signEscrowTapscriptSpend(params.secretKey, unsignedTx, witnessUtxos, leaf.leafHash);
    const tapScriptSigs = signed.signaturesHex.map((signatureHex) => [
      { pubkeyXonly: signed.signerXonly, leafHash: leaf.leafHash, signatureHex },
    ]);
    const psbtBytes = encodeEscrowPsbt({
      tx: unsignedTx,
      witnessUtxos,
      leaf,
      tapScriptSigs,
    });
    return {
      psbtHex: toHex(psbtBytes),
      pubkeys: leaf.keys.map((k) => `02${k}`),
    };
  });
}

// ---- Spend Plan, Fee Bounds & Address-Reuse Guardrails ----

export interface EscrowUtxo {
  txid: string;
  vout: number;
  sats: number;
  scriptPubKeyHex?: string;
  confirmations?: number;
}

export interface EscrowOutput {
  address: string;
  sats: number;
}

function decodeAllowedEscrowAddress(
  address: unknown,
  expectedNetwork?: EscrowNetwork | "bitcoin",
  _options?: EscrowPolicyOptions,
): { ok: true; info: BitcoinAddressInfo } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (typeof address !== "string" || address.length < 14 || address.length > 90) {
    return { ok: false, code: "invalid_address", reason: "Invalid Bitcoin address" };
  }
  const allowMainnet = expectedNetwork === "bitcoin" && ESCROW_MAINNET_ENABLED;
  if (!allowMainnet && !ESCROW_MAINNET_ENABLED) {
    try {
      decodeBitcoinAddress(address, "mainnet");
      return { ok: false, code: "mainnet_disabled", reason: "Mainnet Bitcoin address is disabled by policy" };
    } catch {
      // Not a mainnet address; continue to testnet decode.
    }
  }
  const proofNetwork = expectedNetwork === "bitcoin" ? "mainnet" : "testnet";
  let info: BitcoinAddressInfo;
  try {
    info = decodeBitcoinAddress(address, proofNetwork);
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
    const expectedHrp = expectedNetwork === "bitcoin" ? "bc" : expectedNetwork === "regtest" ? "bcrt" : "tb";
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

/** Matches `pls_core::spend::estimate_vsize` for a Tapscript leaf spend. */
export function estimateEscrowSpendVsize(params: {
  inputCount: number;
  leaf: Pick<PlsTaprootLeaf, "keys" | "script" | "controlBlock">;
  outputScriptLengths: readonly number[];
}): number {
  let weight = (4 + 4 + 1 + 1) * 4 + 2;
  for (const scriptLen of params.outputScriptLengths) {
    weight += (8 + 1 + scriptLen) * 4;
  }
  const inputWitnessWeight =
    1 + params.leaf.keys.length * 65 + (params.leaf.script.length + 3) + (params.leaf.controlBlock.length + 1);
  weight += params.inputCount * (41 * 4 + inputWitnessWeight);
  return weight / 4;
}

/** Fails closed if the collateral address holds any UTXO not belonging to `contractId`. */
export function checkEscrowAddressReuse(params: {
  observedUtxos: readonly Pick<EscrowUtxo, "txid" | "vout" | "sats">[];
  allowedOutpoints?: ReadonlySet<string>;
}): { ok: true } | { ok: false; code: "address_in_use" | "invalid_psbt_or_tx"; reason: string } {
  if (!params || typeof params !== "object" || !Array.isArray(params.observedUtxos)) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "observedUtxos must be an array" };
  }
  let normalizedAllowed: Set<string> | undefined;
  if (params.allowedOutpoints !== undefined) {
    if (!(params.allowedOutpoints instanceof Set)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "allowedOutpoints must be a Set" };
    }
    normalizedAllowed = new Set<string>();
    for (const item of params.allowedOutpoints) {
      if (typeof item !== "string") {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "allowedOutpoints entries must be strings" };
      }
      normalizedAllowed.add(item.toLowerCase());
    }
  }
  for (let i = 0; i < params.observedUtxos.length; i++) {
    if (!(i in params.observedUtxos)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Sparse observedUtxos array" };
    }
    const u = params.observedUtxos[i];
    if (
      !u ||
      typeof u !== "object" ||
      typeof u.txid !== "string" ||
      !HEX64_ANY_RE.test(u.txid) ||
      typeof u.vout !== "number" ||
      !Number.isSafeInteger(u.vout) ||
      u.vout < 0 ||
      u.vout > 0xffffffff ||
      typeof u.sats !== "number" ||
      !Number.isSafeInteger(u.sats) ||
      u.sats < 0 ||
      u.sats > ESCROW_LIMITS.maxSats
    ) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed UTXO in checkEscrowAddressReuse" };
    }
    const key = `${u.txid.toLowerCase()}:${u.vout}`;
    if (!normalizedAllowed?.has(key)) {
      return {
        ok: false,
        code: "address_in_use",
        reason: `Taproot collateral address already holds UTXO ${key} (${u.sats} sats); derive per-contract keys or settle existing contract first`,
      };
    }
  }
  return { ok: true };
}

export type ValidateEscrowSpendResult =
  | {
      ok: true;
      inputsSats: number;
      outputsSats: number;
      feeSats: number;
      feePercent: number;
      minRelayFeeSats: number;
    }
  | { ok: false; code: EscrowErrorCode; reason: string };

/**
 * Validates collateral UTXOs, destination output addresses/dust, `>= 1 sat/vB` relay floor,
 * `<= maxFeePercent` (default 10%) ceiling, optional expected recipient payout, and cross-PSBT output equality.
 */
export function validateEscrowSpendPlan(
  params: {
    derived: PlsEscrowTaprootTree;
    utxos: readonly EscrowUtxo[];
    outputs: readonly EscrowOutput[];
    candidateLeaves?: readonly PlsTaprootLeaf[];
    candidateOutputsList?: readonly (readonly EscrowOutput[])[];
    candidateLockTimes?: readonly number[];
    maxLockTime?: number;
    maxFeePercent?: number;
    expectedRecipient?: { address: string; minSats: number };
  },
  options?: EscrowPolicyOptions,
): ValidateEscrowSpendResult {
  if (!params || typeof params !== "object") {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid spend plan parameters" };
  }
  const { derived, utxos, outputs } = params;
  if (
    !derived ||
    typeof derived !== "object" ||
    typeof derived.scriptPubKeyHex !== "string" ||
    !(derived.scriptPubKey instanceof Uint8Array) ||
    !Array.isArray(derived.leaves) ||
    derived.leaves.length === 0 ||
    derived.leaves.length > 512
  ) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid derived Taproot tree" };
  }
  for (let i = 0; i < derived.leaves.length; i++) {
    const lf = derived.leaves[i];
    if (
      !(i in derived.leaves) ||
      !lf ||
      typeof lf !== "object" ||
      !Array.isArray(lf.keys) ||
      !(lf.script instanceof Uint8Array) ||
      !(lf.controlBlock instanceof Uint8Array)
    ) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid leaf in derived Taproot tree" };
    }
  }
  if (derived.network === "bitcoin" && !ESCROW_MAINNET_ENABLED) {
    return { ok: false, code: "mainnet_disabled", reason: "Mainnet spends are disabled by policy" };
  }
  if (!Array.isArray(utxos) || utxos.length === 0 || utxos.length > ESCROW_LIMITS.maxUtxos) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: `utxos must contain 1 to ${ESCROW_LIMITS.maxUtxos} entries` };
  }
  if (!Array.isArray(outputs) || outputs.length === 0 || outputs.length > ESCROW_LIMITS.maxOutputs) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: `outputs must contain 1 to ${ESCROW_LIMITS.maxOutputs} entries` };
  }

  const maxFeePercent = params.maxFeePercent ?? ESCROW_LIMITS.defaultMaxFeePercent;
  if (typeof maxFeePercent !== "number" || !Number.isFinite(maxFeePercent) || maxFeePercent <= 0 || maxFeePercent > 100) {
    return { ok: false, code: "fee_above_cap", reason: "maxFeePercent must be > 0 and <= 100" };
  }

  const seenOutpoints = new Set<string>();
  let inputsSats = 0;
  for (let i = 0; i < utxos.length; i++) {
    if (!(i in utxos)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Sparse utxos array" };
    }
    const u = utxos[i];
    if (
      !u ||
      typeof u !== "object" ||
      typeof u.txid !== "string" ||
      !HEX64_ANY_RE.test(u.txid) ||
      typeof u.vout !== "number" ||
      !Number.isSafeInteger(u.vout) ||
      u.vout < 0 ||
      u.vout > 0xffffffff
    ) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed UTXO outpoint" };
    }
    const key = `${u.txid.toLowerCase()}:${u.vout}`;
    if (seenOutpoints.has(key)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: `Duplicate UTXO outpoint ${key}` };
    }
    seenOutpoints.add(key);
    if (typeof u.sats !== "number" || !Number.isSafeInteger(u.sats) || u.sats <= 0 || u.sats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "amount_out_of_range", reason: "UTXO satoshi amount out of bounds" };
    }
    if (typeof u.scriptPubKeyHex !== "string" || u.scriptPubKeyHex.toLowerCase() !== derived.scriptPubKeyHex) {
      return {
        ok: false,
        code: "foreign_utxo",
        reason: "UTXO scriptPubKeyHex is missing or does not belong to this escrow contract",
      };
    }
    inputsSats += u.sats;
    if (inputsSats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "amount_out_of_range", reason: "Total input sats exceed 21,000,000 BTC" };
    }
  }

  const decodedOutputSpks: Uint8Array[] = [];
  const outputScriptLengths: number[] = [];
  let outputsSats = 0;
  for (let i = 0; i < outputs.length; i++) {
    if (!(i in outputs)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Sparse outputs array" };
    }
    const o = outputs[i];
    if (!o || typeof o !== "object") {
      return { ok: false, code: "invalid_address", reason: "Output entry must be an object" };
    }
    const addrRes = decodeAllowedEscrowAddress(o.address, derived.network, options);
    if (!addrRes.ok) return addrRes;
    const { info } = addrRes;
    const minOutSats = info.type === "p2tr" ? ESCROW_LIMITS.p2trOutputDustSats : ESCROW_LIMITS.dustSats;
    if (typeof o.sats !== "number" || !Number.isSafeInteger(o.sats) || o.sats < minOutSats || o.sats > ESCROW_LIMITS.maxSats) {
      return {
        ok: false,
        code: "dust_amount",
        reason: `Output to ${o.address} (${safeTokenPreview(o.sats)} sats) is below ${minOutSats}-sat dust minimum`,
      };
    }
    decodedOutputSpks.push(info.scriptPubKey);
    outputScriptLengths.push(info.scriptPubKey.length);
    outputsSats += o.sats;
  }

  if (outputsSats > inputsSats) {
    return { ok: false, code: "amount_out_of_range", reason: `Outputs (${outputsSats} sats) exceed inputs (${inputsSats} sats)` };
  }

  if (params.candidateOutputsList !== undefined) {
    if (!Array.isArray(params.candidateOutputsList)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "candidateOutputsList must be an array" };
    }
    for (let c = 0; c < params.candidateOutputsList.length; c++) {
      if (!(c in params.candidateOutputsList) || !Array.isArray(params.candidateOutputsList[c])) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid entry in candidateOutputsList" };
      }
      const candidate = params.candidateOutputsList[c]!;
      if (candidate.length !== outputs.length) {
        return {
          ok: false,
          code: "mismatched_outputs",
          reason: "Candidate PSBTs pay different output counts; refusing to sign",
        };
      }
      for (let j = 0; j < candidate.length; j++) {
        if (!(j in candidate) || !candidate[j] || typeof candidate[j] !== "object") {
          return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid candidate output entry" };
        }
        const co = candidate[j]!;
        const coAddrRes = decodeAllowedEscrowAddress(co.address, derived.network, options);
        if (!coAddrRes.ok) return coAddrRes;
        if (
          typeof co.sats !== "number" ||
          !Number.isSafeInteger(co.sats) ||
          co.sats !== outputs[j]!.sats ||
          !bytesEqual(coAddrRes.info.scriptPubKey, decodedOutputSpks[j]!)
        ) {
          return {
            ok: false,
            code: "mismatched_outputs",
            reason: "Candidate PSBTs pay different outputs; refusing to sign",
          };
        }
      }
    }
  }
  if (params.candidateLockTimes !== undefined) {
    if (!Array.isArray(params.candidateLockTimes) || params.candidateLockTimes.length > ESCROW_LIMITS.maxPsbtCandidates) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "candidateLockTimes must be a bounded array" };
    }
    for (let i = 0; i < params.candidateLockTimes.length; i++) {
      const lt = params.candidateLockTimes[i];
      if (!(i in params.candidateLockTimes) || typeof lt !== "number" || !Number.isSafeInteger(lt) || lt < 0 || lt > 0xffffffff) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid lockTime in candidateLockTimes" };
      }
    }
    if (params.candidateLockTimes.length > 1) {
      const firstLock = params.candidateLockTimes[0]!;
      if (params.candidateLockTimes.some((lt) => lt !== firstLock)) {
        return { ok: false, code: "mismatched_outputs", reason: "Candidate PSBTs carry different lock_time values" };
      }
    }
    if (params.candidateLockTimes.length > 0) {
      const lockTimeVal = params.candidateLockTimes[0]!;
      if (lockTimeVal > ESCROW_LIMITS.maxBlockHeightLockTime) {
        return {
          ok: false,
          code: "invalid_timelock",
          reason: `Timestamp-based nLockTime (${lockTimeVal}) is forbidden in escrow spends`,
        };
      }
      if (params.maxLockTime !== undefined) {
        if (
          typeof params.maxLockTime !== "number" ||
          !Number.isSafeInteger(params.maxLockTime) ||
          params.maxLockTime < 0 ||
          params.maxLockTime > ESCROW_LIMITS.maxBlockHeightLockTime
        ) {
          return { ok: false, code: "invalid_timelock", reason: "Invalid maxLockTime bound" };
        }
        if (lockTimeVal > params.maxLockTime) {
          return {
            ok: false,
            code: "invalid_timelock",
            reason: `PSBT nLockTime (${lockTimeVal}) exceeds allowed maximum (${params.maxLockTime})`,
          };
        }
      }
    }
  }

  if (params.expectedRecipient !== undefined) {
    if (!params.expectedRecipient || typeof params.expectedRecipient !== "object") {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "expectedRecipient must be an object" };
    }
    const { minSats } = params.expectedRecipient;
    if (typeof minSats !== "number" || !Number.isSafeInteger(minSats) || minSats < 0 || minSats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "amount_out_of_range", reason: "expectedRecipient.minSats must be a non-negative safe integer" };
    }
    const expAddrRes = decodeAllowedEscrowAddress(params.expectedRecipient.address, derived.network, options);
    if (!expAddrRes.ok) return expAddrRes;
    let paid = 0;
    for (let i = 0; i < outputs.length; i++) {
      if (bytesEqual(decodedOutputSpks[i]!, expAddrRes.info.scriptPubKey)) {
        paid += outputs[i]!.sats;
      }
    }
    if (paid < minSats) {
      return {
        ok: false,
        code: "mismatched_outputs",
        reason: `Expected recipient ${params.expectedRecipient.address} receives ${paid} sats, need >= ${minSats}`,
      };
    }
  }

  let leavesToMeasure: readonly Pick<PlsTaprootLeaf, "keys" | "script" | "controlBlock">[] = derived.leaves;
  if (params.candidateLeaves !== undefined) {
    if (!Array.isArray(params.candidateLeaves) || params.candidateLeaves.length > 512) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "candidateLeaves must be a bounded array" };
    }
    for (let i = 0; i < params.candidateLeaves.length; i++) {
      const lf = params.candidateLeaves[i];
      if (
        !(i in params.candidateLeaves) ||
        !lf ||
        typeof lf !== "object" ||
        !Array.isArray(lf.keys) ||
        !(lf.script instanceof Uint8Array) ||
        !(lf.controlBlock instanceof Uint8Array)
      ) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid leaf in candidateLeaves" };
      }
    }
    if (params.candidateLeaves.length > 0) {
      leavesToMeasure = params.candidateLeaves;
    }
  }
  let maxVsize = 0;
  for (let i = 0; i < leavesToMeasure.length; i++) {
    const vsize = estimateEscrowSpendVsize({
      inputCount: utxos.length,
      leaf: leavesToMeasure[i]!,
      outputScriptLengths,
    });
    if (vsize > maxVsize) maxVsize = vsize;
  }
  const minRelayFeeSats = Math.ceil(maxVsize * ESCROW_LIMITS.minRelaySatPerVb);
  const feeSats = inputsSats - outputsSats;
  if (feeSats < minRelayFeeSats) {
    return {
      ok: false,
      code: "fee_below_relay_floor",
      reason: `Fee (${feeSats} sats) is below the 1 sat/vB minimum network relay fee (~${minRelayFeeSats} sats)`,
    };
  }
  const feePercent = (feeSats * 100) / inputsSats;
  if (feePercent > maxFeePercent) {
    return {
      ok: false,
      code: "fee_above_cap",
      reason: `Fee (${feeSats} sats, ${feePercent.toFixed(1)}%) exceeds ${maxFeePercent}% collateral fee limit`,
    };
  }

  return { ok: true, inputsSats, outputsSats, feeSats, feePercent, minRelayFeeSats };
}

// ---- Wire Frame Codecs (`escrow.*`) & Monotonic Lifecycle Reducer ----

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
function hasUnsafeTextChars(text: string, allowMultiline: boolean): boolean {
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

function cleanExactReason(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return undefined;
  if (hasUnsafeTextChars(trimmed, false) || !hasVisible(trimmed)) return undefined;
  return trimmed;
}

/**
 * Computes `SHA256("ghostly-pls-escrow/1 dispute\n" + contractId + "\n" + ts + "\n" + openedBy + "\n" + reason.trim() + "\n" + evHashesCsv)`
 * matching `pls_core::wisp208::dispute_digest`.
 */
export function escrowDisputeDigest(params: {
  contractId: string;
  ts: number;
  openedBy: "buyer" | "seller";
  reason: string;
  evidence: readonly Pick<EscrowEvidenceWire, "sha256">[];
}): Uint8Array {
  if (!params || typeof params !== "object") {
    throw new PlsEscrowError("invalid_frame", "Invalid dispute digest parameters");
  }
  if (typeof params.contractId !== "string" || !CONTRACT_ID_RE.test(params.contractId)) {
    throw new PlsEscrowError("invalid_frame", "Invalid contractId format");
  }
  if (typeof params.ts !== "number" || !Number.isSafeInteger(params.ts) || params.ts <= 0) {
    throw new PlsEscrowError("invalid_frame", "Invalid dispute timestamp");
  }
  if (params.openedBy !== "buyer" && params.openedBy !== "seller") {
    throw new PlsEscrowError("invalid_frame", "openedBy must be buyer or seller");
  }
  const reason = cleanExactReason(params.reason, ESCROW_LIMITS.maxReasonChars);
  if (!reason) {
    throw new PlsEscrowError("invalid_frame", "Invalid or empty dispute reason");
  }
  if (!Array.isArray(params.evidence) || params.evidence.length > ESCROW_LIMITS.maxEvidence) {
    throw new PlsEscrowError("invalid_frame", "Invalid dispute evidence list");
  }
  const evHashes: string[] = [];
  for (let i = 0; i < params.evidence.length; i++) {
    const ev = params.evidence[i];
    if (!(i in params.evidence) || !ev || typeof ev !== "object" || typeof ev.sha256 !== "string" || !HEX64_ANY_RE.test(ev.sha256.trim())) {
      throw new PlsEscrowError("invalid_frame", "Invalid evidence SHA-256 hex");
    }
    evHashes.push(ev.sha256.trim().toLowerCase());
  }
  const preimage = `ghostly-pls-escrow/1 dispute\n${params.contractId}\n${String(params.ts)}\n${params.openedBy}\n${reason}\n${evHashes.join(",")}`;
  return sha256(utf8Encode(preimage));
}

export const computeEscrowDisputeDigest = escrowDisputeDigest;

export function signEscrowDispute(
  secretKey: Uint8Array,
  params: {
    contractId: string;
    ts: number;
    openedBy: "buyer" | "seller";
    reason: string;
    requestedSplit?: { role: "buyer" | "seller"; sats: number }[];
    evidence: EscrowEvidenceWire[];
  },
): EscrowDisputeFrame & { sig: string } {
  assertSecretKey32(secretKey);
  const digest = escrowDisputeDigest(params);
  const reason = cleanExactReason(params.reason, ESCROW_LIMITS.maxReasonChars)!;
  const sig = toHex(schnorr.sign(digest, secretKey));
  return {
    t: "escrow",
    v: 1,
    op: "escrow.dispute",
    id: params.contractId,
    ts: params.ts,
    openedBy: params.openedBy,
    reason,
    ...(params.requestedSplit && params.requestedSplit.length > 0 && { requestedSplit: params.requestedSplit }),
    evidence: params.evidence.map((e) => ({
      fileId: e.fileId,
      name: e.name,
      size: e.size,
      sha256: e.sha256.trim().toLowerCase(),
    })),
    sig,
  };
}

export function verifyEscrowDispute(params: {
  xonly: string;
  sig: string;
  contractId: string;
  ts: number;
  openedBy: "buyer" | "seller";
  reason: string;
  evidence: readonly Pick<EscrowEvidenceWire, "sha256">[];
}): boolean {
  try {
    if (!params || typeof params !== "object") return false;
    const xonly = normalizeEscrowXonlyPubkey(params.xonly);
    if (typeof params.sig !== "string" || !HEX128_ANY_RE.test(params.sig)) return false;
    const digest = escrowDisputeDigest(params);
    return schnorr.verify(fromHex(params.sig.toLowerCase()), digest, fromHex(xonly));
  } catch {
    return false;
  }
}

/**
 * Computes `SHA256("ghostly-pls-escrow/1 settled\n" + contractId + "\n" + ts + "\n" + by + "\n" + proposalId + "\n" + resolution + "\n" + settlementTxid)`
 * matching `pls_core::wisp208::settled_digest`.
 */
export function escrowSettledDigest(params: {
  contractId: string;
  ts: number;
  by: EscrowRole;
  proposalId?: string;
  resolution: EscrowSpendIntent;
  settlementTxid: string;
}): Uint8Array {
  if (!params || typeof params !== "object") {
    throw new PlsEscrowError("invalid_frame", "Invalid settled digest parameters");
  }
  if (typeof params.contractId !== "string" || !CONTRACT_ID_RE.test(params.contractId)) {
    throw new PlsEscrowError("invalid_frame", "Invalid contractId format");
  }
  if (typeof params.ts !== "number" || !Number.isSafeInteger(params.ts) || params.ts <= 0) {
    throw new PlsEscrowError("invalid_frame", "Invalid settled timestamp");
  }
  if (!ESCROW_ROLES.includes(params.by)) {
    throw new PlsEscrowError("invalid_frame", "Invalid escrow role");
  }
  const propTrimmed = typeof params.proposalId === "string" ? params.proposalId.trim() : "";
  if (propTrimmed.length > 0 && !PROPOSAL_ID_RE.test(propTrimmed)) {
    throw new PlsEscrowError("invalid_frame", "Invalid proposalId");
  }
  if (!ESCROW_SPEND_INTENTS.includes(params.resolution)) {
    throw new PlsEscrowError("invalid_frame", "Invalid resolution");
  }
  if (typeof params.settlementTxid !== "string" || !HEX64_ANY_RE.test(params.settlementTxid.trim())) {
    throw new PlsEscrowError("invalid_frame", "Invalid settlementTxid");
  }
  const preimage = `ghostly-pls-escrow/1 settled\n${params.contractId}\n${String(params.ts)}\n${params.by}\n${propTrimmed}\n${params.resolution}\n${params.settlementTxid.trim().toLowerCase()}`;
  return sha256(utf8Encode(preimage));
}

export const computeEscrowSettledDigest = escrowSettledDigest;

export function signEscrowSettled(
  secretKey: Uint8Array,
  params: {
    contractId: string;
    ts: number;
    by: EscrowRole;
    proposalId?: string;
    resolution: EscrowSpendIntent;
    settlementTxid: string;
  },
): EscrowSettledFrame & { by: EscrowRole; sig: string } {
  assertSecretKey32(secretKey);
  const digest = escrowSettledDigest(params);
  const propTrimmed = typeof params.proposalId === "string" ? params.proposalId.trim() : "";
  const sig = toHex(schnorr.sign(digest, secretKey));
  return {
    t: "escrow",
    v: 1,
    op: "escrow.settled",
    id: params.contractId,
    ts: params.ts,
    by: params.by,
    ...(propTrimmed.length > 0 && { proposalId: propTrimmed }),
    resolution: params.resolution,
    settlementTxid: params.settlementTxid.trim().toLowerCase(),
    sig,
  };
}

export function verifyEscrowSettled(params: {
  xonly: string;
  sig: string;
  contractId: string;
  ts: number;
  by: EscrowRole;
  proposalId?: string;
  resolution: EscrowSpendIntent;
  settlementTxid: string;
}): boolean {
  try {
    if (!params || typeof params !== "object") return false;
    const xonly = normalizeEscrowXonlyPubkey(params.xonly);
    if (typeof params.sig !== "string" || !HEX128_ANY_RE.test(params.sig)) return false;
    const digest = escrowSettledDigest(params);
    return schnorr.verify(fromHex(params.sig.toLowerCase()), digest, fromHex(xonly));
  } catch {
    return false;
  }
}

/**
 * Computes `SHA256("ghostly-pls-escrow/1 cancel\n" + contractId + "\n" + ts + "\n" + by + "\n" + reason.trim())`
 * matching `pls_core::wisp208::cancel_digest`.
 */
export function escrowCancelDigest(params: {
  contractId: string;
  ts: number;
  by: EscrowRole;
  reason?: string;
}): Uint8Array {
  if (!params || typeof params !== "object") {
    throw new PlsEscrowError("invalid_frame", "Invalid cancel digest parameters");
  }
  if (typeof params.contractId !== "string" || !CONTRACT_ID_RE.test(params.contractId)) {
    throw new PlsEscrowError("invalid_frame", "Invalid contractId format");
  }
  if (typeof params.ts !== "number" || !Number.isSafeInteger(params.ts) || params.ts <= 0) {
    throw new PlsEscrowError("invalid_frame", "Invalid cancel timestamp");
  }
  if (!ESCROW_ROLES.includes(params.by)) {
    throw new PlsEscrowError("invalid_frame", "Invalid escrow role");
  }
  let reason = "";
  if (params.reason !== undefined && params.reason !== "") {
    const cleaned = cleanExactReason(params.reason, ESCROW_LIMITS.maxReasonChars);
    if (!cleaned) {
      throw new PlsEscrowError("invalid_frame", "Invalid cancel reason");
    }
    reason = cleaned;
  }
  const preimage = `ghostly-pls-escrow/1 cancel\n${params.contractId}\n${String(params.ts)}\n${params.by}\n${reason}`;
  return sha256(utf8Encode(preimage));
}

export const computeEscrowCancelDigest = escrowCancelDigest;

export function signEscrowCancel(
  secretKey: Uint8Array,
  params: {
    contractId: string;
    ts: number;
    by: "buyer" | "seller";
    reason?: string;
  },
): EscrowCancelFrame & { by: "buyer" | "seller"; sig: string } {
  assertSecretKey32(secretKey);
  if (!params || typeof params !== "object" || (params.by !== "buyer" && params.by !== "seller")) {
    throw new PlsEscrowError("invalid_frame", "Cancel signer role must be buyer or seller");
  }
  const digest = escrowCancelDigest(params);
  const cleanedReason =
    params.reason !== undefined && params.reason !== ""
      ? cleanExactReason(params.reason, ESCROW_LIMITS.maxReasonChars)
      : undefined;
  const sig = toHex(schnorr.sign(digest, secretKey));
  return {
    t: "escrow",
    v: 1,
    op: "escrow.cancel",
    id: params.contractId,
    ts: params.ts,
    by: params.by,
    ...(cleanedReason && { reason: cleanedReason }),
    sig,
  };
}

export function verifyEscrowCancel(params: {
  xonly: string;
  sig: string;
  contractId: string;
  ts: number;
  by: EscrowRole;
  reason?: string;
}): boolean {
  try {
    if (!params || typeof params !== "object") return false;
    const xonly = normalizeEscrowXonlyPubkey(params.xonly);
    if (typeof params.sig !== "string" || !HEX128_ANY_RE.test(params.sig)) return false;
    const digest = escrowCancelDigest(params);
    return schnorr.verify(fromHex(params.sig.toLowerCase()), digest, fromHex(xonly));
  } catch {
    return false;
  }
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
    const addrCheck = validateEscrowPayoutAddress(raw.payoutAddress, network);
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

/** Strict wire parser for `escrow.*` frames; rejects oversized, malformed, prototype-polluted, or Mainnet payloads. */
export function parseEscrowFrame(
  input: unknown,
  now = Date.now(),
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
      return { ok: false, code: "mainnet_disabled", reason: "Mainnet escrow proposals are disabled by policy" };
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
    const buyerRes = parseRoleSlot(raw.roles.buyer, "buyer", network);
    if (!buyerRes.ok) return buyerRes;
    const sellerRes = parseRoleSlot(raw.roles.seller, "seller", network);
    if (!sellerRes.ok) return sellerRes;
    const arbitratorRes = parseRoleSlot(raw.roles.arbitrator, "arbitrator", network);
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
      const payoutCheck = validateEscrowPayoutAddress(raw.payoutAddress);
      if (!payoutCheck.ok) return payoutCheck;
    }
    if (raw.payoutBindSig !== undefined) {
      if (raw.payoutAddress === undefined || typeof raw.payoutBindSig !== "string" || !HEX128_ANY_RE.test(raw.payoutBindSig)) {
        return { ok: false, code: "invalid_signature", reason: "Invalid payoutBindSig in escrow.join" };
      }
    }
    if (raw.recomputedAddress !== undefined) {
      const recomputedCheck = validateEscrowPayoutAddress(raw.recomputedAddress);
      if (!recomputedCheck.ok) return recomputedCheck;
      if (decodeBitcoinAddress(recomputedCheck.address, "testnet").type !== "p2tr") {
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
    for (let i = 0; i < raw.outputs.length; i++) {
      if (!(i in raw.outputs)) {
        return { ok: false, code: "invalid_frame", reason: "Sparse outputs in escrow.cosign" };
      }
      const o = raw.outputs[i];
      if (!isPlainObject(o)) {
        return { ok: false, code: "invalid_address", reason: "Invalid output entry" };
      }
      const outAddrCheck = decodeAllowedEscrowAddress(o.address);
      if (!outAddrCheck.ok) return outAddrCheck;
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

export interface EscrowBoundRoleState {
  peer: string;
  label?: string;
  xonly?: string;
  payoutAddress?: string;
  payoutBindSig?: string;
  roleBindSig?: string;
  contractSig?: string;
}

export interface EscrowMachineState {
  id: string;
  state: EscrowState;
  title: string;
  network: EscrowNetwork;
  collateralType: EscrowCollateralType;
  amountSats: number;
  sellerBondSats: number;
  totalCollateralSats: number;
  minConfirmations: number;
  timelockBlocks: number;
  termsHash: string;
  quorum: 1;
  roles: Record<EscrowRole, EscrowBoundRoleState>;
  recomputedAddress?: string;
  unsignedContractDigestHex?: string;
  verifiedUtxos: EscrowUtxo[];
  confirmations: number;
  /** Advisory peer hint only; never advances state without a `chain.*` event. */
  peerClaimedTxid?: string;
  activeProposal?: EscrowCosignFrame;
  /** Receiver-clamped timestamp watermark (`Math.min(frame.ts, receiverNow)`) for `activeProposal` so future clock skew cannot lock out other roles. */
  activeProposalAcceptedAt?: number;
  /** Latest verified cooperative client (`buyer`/`seller`) spend proposal. */
  clientProposal?: EscrowCosignFrame;
  /** Latest verified `arbitrator` `dispute_award` ruling proposal. */
  arbitratorProposal?: EscrowCosignFrame;
  dispute?: EscrowDisputeFrame;
  /** Receiver-clamped timestamp watermark (`Math.min(frame.ts, receiverNow)`) for `dispute` so future clock skew cannot lock out other roles. */
  disputeAcceptedAt?: number;
  settlementTxid?: string;
  resolution?: EscrowSpendIntent;
  cancelReason?: string;
  /** Mutual cancel approvals recorded in `joined` before collateral is observed on-chain. */
  cancelApprovals?: Partial<Record<"buyer" | "seller", { ts: number; reason?: string }>>;
  /** Monotonic per-`(role:op)` timestamp watermarks preventing frame replay rollback. */
  lastFrameTsByRoleOp?: Record<string, number>;
  /** Digests of previously accepted `proposalId`s so IDs cannot be replayed or reused with mutated contents. */
  seenProposalDigests?: Record<string, string>;
  updatedAt: number;
}

export type EscrowMachineEvent =
  | { type: "wire"; authorPeer: string; frame: EscrowWireFrame; receivedAt?: number }
  | {
      type: "chain.funding_verified";
      at: number;
      address: string;
      utxos: readonly EscrowUtxo[];
      observedUtxos?: readonly Pick<EscrowUtxo, "txid" | "vout" | "sats">[];
      allowedOutpoints?: ReadonlySet<string>;
    }
  | {
      type: "chain.settlement_verified";
      at: number;
      settlementTxid: string;
      resolution: EscrowSpendIntent;
      confirmations: number;
    };

export interface ReduceEscrowOptions extends EscrowPolicyOptions {
  /** Local receiver reference timestamp in ms (defaults to `Date.now()`). */
  now?: number;
  /** Local policy ceiling on miner fee share of collateral (defaults to `ESCROW_LIMITS.defaultMaxFeePercent` = 10%). */
  maxFeePercent?: number;
  /** Maximum block-height `nLockTime` permitted on 2-of-2 `escrow.cosign` PSBTs (defaults to `0`). */
  maxLockTime?: number;
  /** When true, requires 64-byte BIP-340 `sig` on `escrow.dispute`, `escrow.settled`, and `escrow.cancel`. */
  requireActionSignatures?: boolean;
  /** Optional chain-observed UTXOs on `recomputedAddress` checked via `checkEscrowAddressReuse` before `joined` or funding. */
  observedUtxos?: readonly Pick<EscrowUtxo, "txid" | "vout" | "sats">[];
  /** Outpoints (`txid:vout`) owned by this contract when checking `observedUtxos` for address reuse. */
  allowedOutpoints?: ReadonlySet<string>;
}

export type ReduceEscrowResult =
  | { ok: true; state: EscrowMachineState }
  | { ok: false; code: EscrowErrorCode; reason: string };

/** Initializes a verified `proposed` state from an authenticated `escrow.propose` frame. */
export function createEscrowMachineState(
  authorPeer: string,
  propose: EscrowProposeFrame,
  options?: ReduceEscrowOptions,
): ReduceEscrowResult {
  if (typeof authorPeer !== "string" || isUnpinnedEscrowPeer(authorPeer) || !SAFE_TOKEN_RE.test(authorPeer)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid proposer peer identifier" };
  }
  if (!propose || typeof propose !== "object") {
    return { ok: false, code: "invalid_frame", reason: "Invalid escrow.propose frame" };
  }
  const receiverNow = options?.now !== undefined ? options.now : Date.now();
  if (typeof receiverNow !== "number" || !Number.isFinite(receiverNow) || receiverNow <= 0) {
    return { ok: false, code: "invalid_frame", reason: "Invalid receiver reference timestamp" };
  }
  const parsedRes = parseEscrowFrame(propose as unknown as Record<string, unknown>, receiverNow);
  if (!parsedRes.ok) return parsedRes;
  if (parsedRes.frame.op !== "escrow.propose") {
    return { ok: false, code: "invalid_frame", reason: "Expected escrow.propose frame" };
  }
  const validPropose = parsedRes.frame;

  const proposerRole = ESCROW_ROLES.find(
    (r) => !isUnpinnedEscrowPeer(validPropose.roles[r].peer, r) && validPropose.roles[r].peer === authorPeer,
  );
  if (!proposerRole) {
    return { ok: false, code: "invalid_transition", reason: "Proposer peer is not one of the contract roles" };
  }
  for (const role of ESCROW_ROLES) {
    const slot = validPropose.roles[role];
    if (role !== proposerRole) {
      if (slot.xonly !== undefined || slot.roleBindSig !== undefined) {
        return { ok: false, code: "invalid_signature", reason: "Proposer may only bind its own x-only key in escrow.propose" };
      }
      if (slot.payoutAddress !== undefined || slot.payoutBindSig !== undefined) {
        return { ok: false, code: "invalid_frame", reason: "Proposer may only set its own payoutAddress in escrow.propose" };
      }
    }
  }
  const ownSlot = validPropose.roles[proposerRole];
  if (!ownSlot.xonly || !ownSlot.roleBindSig) {
    return { ok: false, code: "invalid_signature", reason: "escrow.propose must carry proposer xonly and roleBindSig" };
  }
  if (
    !verifyEscrowRoleBind({
      xonly: ownSlot.xonly,
      roleBindSig: ownSlot.roleBindSig,
      contractId: validPropose.id,
      role: proposerRole,
      ghostlyPeerKey: ownSlot.peer,
      termsHash: validPropose.termsHash,
    })
  ) {
    return { ok: false, code: "invalid_signature", reason: "Invalid proposer roleBindSig" };
  }
  if (
    ownSlot.payoutBindSig !== undefined &&
    !verifyEscrowPayoutBind({
      xonly: ownSlot.xonly,
      payoutBindSig: ownSlot.payoutBindSig,
      contractId: validPropose.id,
      role: proposerRole,
      payoutAddress: ownSlot.payoutAddress!,
      termsHash: validPropose.termsHash,
    })
  ) {
    return { ok: false, code: "invalid_signature", reason: "Invalid proposer payoutBindSig" };
  }

  // Only the proposer's own slot may supply `payoutAddress` here; other roles bind theirs in `escrow.join`.
  const roles: Record<EscrowRole, EscrowBoundRoleState> = {
    buyer: {
      peer: validPropose.roles.buyer.peer,
      ...(validPropose.roles.buyer.label && { label: validPropose.roles.buyer.label }),
    },
    seller: {
      peer: validPropose.roles.seller.peer,
      ...(validPropose.roles.seller.label && { label: validPropose.roles.seller.label }),
    },
    arbitrator: {
      peer: validPropose.roles.arbitrator.peer,
      ...(validPropose.roles.arbitrator.label && { label: validPropose.roles.arbitrator.label }),
    },
  };
  roles[proposerRole] = {
    peer: ownSlot.peer,
    ...(ownSlot.label && { label: ownSlot.label }),
    xonly: ownSlot.xonly,
    roleBindSig: ownSlot.roleBindSig,
    ...(ownSlot.payoutAddress !== undefined && { payoutAddress: ownSlot.payoutAddress }),
    ...(ownSlot.payoutBindSig !== undefined && { payoutBindSig: ownSlot.payoutBindSig }),
  };

  const effectiveTs = Math.min(validPropose.ts, receiverNow);
  return {
    ok: true,
    state: {
      id: validPropose.id,
      state: "proposed",
      title: validPropose.title,
      network: validPropose.network,
      collateralType: validPropose.collateralType,
      amountSats: validPropose.amountSats,
      sellerBondSats: validPropose.sellerBondSats,
      totalCollateralSats: validPropose.amountSats + validPropose.sellerBondSats,
      minConfirmations: validPropose.minConfirmations,
      timelockBlocks: validPropose.timelockBlocks,
      termsHash: validPropose.termsHash,
      quorum: 1,
      roles,
      verifiedUtxos: [],
      confirmations: 0,
      lastFrameTsByRoleOp: { [`${proposerRole}:escrow.propose`]: effectiveTs },
      seenProposalDigests: {},
      updatedAt: effectiveTs,
    },
  };
}

function hashCosignProposalContents(authorRole: EscrowRole, frame: EscrowCosignFrame): string {
  return plsHashFromJsonHex({
    authorRole,
    deliveryDigest: frame.deliveryDigest ?? "",
    deliveryFileId: frame.deliveryFileId ?? "",
    feeSats: frame.feeSats,
    intent: frame.intent,
    maxFeePermille: Math.round(frame.maxFeePercent * 1000),
    outputs: frame.outputs.map((o) => ({ address: o.address, sats: o.sats })),
    psbtsMetadata: frame.psbtsMetadata.map((m) => ({ psbtHex: m.psbtHex, pubkeys: [...m.pubkeys] })),
  });
}

function hasAllJoinedPrerequisites(current: EscrowMachineState): boolean {
  return Boolean(
    current.recomputedAddress &&
      current.roles.buyer.xonly &&
      current.roles.seller.xonly &&
      current.roles.arbitrator.xonly &&
      current.roles.buyer.roleBindSig &&
      current.roles.seller.roleBindSig &&
      current.roles.arbitrator.roleBindSig &&
      current.roles.buyer.contractSig &&
      current.roles.seller.contractSig &&
      current.roles.arbitrator.contractSig &&
      current.roles.buyer.payoutAddress &&
      current.roles.seller.payoutAddress &&
      !ESCROW_ROLES.some((r) => isUnpinnedEscrowPeer(current.roles[r].peer, r)),
  );
}

function utxoSetFingerprint(list: readonly EscrowUtxo[]): string {
  return list
    .map((u) => `${u.txid.toLowerCase()}:${u.vout}:${u.sats}`)
    .sort()
    .join(",");
}

/**
 * Pure monotonic state machine reducer for WISP 208 contracts.
 * Enforces author pinning, 3-of-3 role + contract Schnorr signatures before `joined`,
 * and independent chain verification before `funded_mempool`, `funded_confirmed`, or `settled`.
 */
export function reduceEscrowState(
  current: EscrowMachineState,
  event: EscrowMachineEvent,
  options?: ReduceEscrowOptions,
): ReduceEscrowResult {
  if (
    !current ||
    typeof current !== "object" ||
    !isPlainObject(current.roles) ||
    !ESCROW_ROLES.every(
      (r) => isPlainObject(current.roles[r]) && typeof current.roles[r].peer === "string",
    ) ||
    !Array.isArray(current.verifiedUtxos) ||
    !event ||
    typeof event !== "object"
  ) {
    return { ok: false, code: "invalid_frame", reason: "Invalid escrow reducer state or event" };
  }
  if (current.state === "settled") {
    return { ok: false, code: "invalid_transition", reason: `Escrow ${current.id} is already terminal (settled)` };
  }
  if (current.state === "cancelled") {
    if (event.type !== "chain.funding_verified") {
      return { ok: false, code: "invalid_transition", reason: `Escrow ${current.id} is already terminal (cancelled)` };
    }
    if (!hasAllJoinedPrerequisites(current)) {
      return {
        ok: false,
        code: "incomplete_signatures",
        reason: "Cannot lift cancelled escrow into funded state without all 3 contract signatures and bound buyer/seller payout addresses",
      };
    }
  }

  if (event.type === "chain.funding_verified") {
    const canApplyFunding =
      current.state === "joined" ||
      current.state === "funded_mempool" ||
      current.state === "funded_confirmed" ||
      current.state === "disputed" ||
      current.state === "settling" ||
      current.state === "cancelled";
    if (!canApplyFunding) {
      return { ok: false, code: "invalid_transition", reason: `Cannot apply funding in state ${current.state}` };
    }
    if (!hasAllJoinedPrerequisites(current)) {
      return {
        ok: false,
        code: "incomplete_signatures",
        reason: "Cannot verify funding before all 3 contract signatures and buyer/seller payout addresses are bound",
      };
    }
    if (typeof event.at !== "number" || !Number.isSafeInteger(event.at) || event.at <= 0) {
      return { ok: false, code: "invalid_frame", reason: "Invalid chain.funding_verified timestamp" };
    }
    if (!current.recomputedAddress || typeof event.address !== "string" || event.address.toLowerCase() !== current.recomputedAddress) {
      return { ok: false, code: "address_mismatch", reason: "Verified chain address does not match recomputedAddress" };
    }
    if (!Array.isArray(event.utxos) || event.utxos.length === 0 || event.utxos.length > ESCROW_LIMITS.maxUtxos) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Verified chain UTXOs must be a non-empty bounded array" };
    }
    let derived: PlsEscrowTaprootTree;
    try {
      derived = derivePlsEscrowTaproot(
        {
          buyerXonly: current.roles.buyer.xonly!,
          sellerXonly: current.roles.seller.xonly!,
          arbitratorXonly: current.roles.arbitrator.xonly!,
          quorum: 1,
          termsHash: current.termsHash,
          amountSats: current.amountSats,
          sellerBondSats: current.sellerBondSats,
          timelockBlocks: current.timelockBlocks,
          collateralType: current.collateralType,
          network: current.network,
        },
        options,
      );
    } catch (err) {
      if (err instanceof PlsEscrowError) return { ok: false, code: err.code, reason: err.message };
      return { ok: false, code: "invalid_pubkey", reason: "Failed to derive Taproot tree for funding check" };
    }
    if (derived.address !== current.recomputedAddress) {
      return { ok: false, code: "address_mismatch", reason: "Derived Taproot address does not match recomputedAddress" };
    }

    const observedForReuse = event.observedUtxos ?? options?.observedUtxos;
    const allowedForReuse = event.allowedOutpoints ?? options?.allowedOutpoints;
    if (observedForReuse !== undefined) {
      const reuseCheck = checkEscrowAddressReuse({
        observedUtxos: observedForReuse,
        allowedOutpoints: allowedForReuse,
      });
      if (!reuseCheck.ok) return reuseCheck;
    } else if (allowedForReuse !== undefined) {
      const reuseCheck = checkEscrowAddressReuse({
        observedUtxos: event.utxos,
        allowedOutpoints: allowedForReuse,
      });
      if (!reuseCheck.ok) return reuseCheck;
    }

    const seenOutpoints = new Set<string>();
    const normalizedUtxos: EscrowUtxo[] = [];
    let total = 0;
    for (let i = 0; i < event.utxos.length; i++) {
      if (!(i in event.utxos)) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Sparse UTXO list in chain.funding_verified" };
      }
      const u = event.utxos[i];
      if (
        !u ||
        typeof u !== "object" ||
        typeof u.txid !== "string" ||
        !HEX64_ANY_RE.test(u.txid) ||
        typeof u.vout !== "number" ||
        !Number.isSafeInteger(u.vout) ||
        u.vout < 0 ||
        u.vout > 0xffffffff
      ) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed UTXO outpoint in chain.funding_verified" };
      }
      const outKey = `${u.txid.toLowerCase()}:${u.vout}`;
      if (seenOutpoints.has(outKey)) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: `Duplicate UTXO outpoint ${outKey}` };
      }
      seenOutpoints.add(outKey);
      if (typeof u.sats !== "number" || !Number.isSafeInteger(u.sats) || u.sats <= 0 || u.sats > ESCROW_LIMITS.maxSats) {
        return { ok: false, code: "amount_out_of_range", reason: "Invalid UTXO sats in chain.funding_verified" };
      }
      if (u.scriptPubKeyHex !== undefined && (typeof u.scriptPubKeyHex !== "string" || u.scriptPubKeyHex.toLowerCase() !== derived.scriptPubKeyHex)) {
        return { ok: false, code: "foreign_utxo", reason: "UTXO scriptPubKeyHex does not match recomputedScriptPubKey" };
      }
      const confs = u.confirmations ?? 0;
      if (typeof confs !== "number" || !Number.isSafeInteger(confs) || confs < 0 || confs > 10_000_000) {
        return { ok: false, code: "invalid_frame", reason: "Invalid UTXO confirmations in chain.funding_verified" };
      }
      total += u.sats;
      if (total > ESCROW_LIMITS.maxSats) {
        return { ok: false, code: "amount_out_of_range", reason: "Total funded sats exceed 21,000,000 BTC" };
      }
      normalizedUtxos.push({
        txid: u.txid.toLowerCase(),
        vout: u.vout,
        sats: u.sats,
        scriptPubKeyHex: derived.scriptPubKeyHex,
        confirmations: confs,
      });
    }

    if (total < current.totalCollateralSats) {
      return {
        ok: false,
        code: "dust_amount",
        reason: `Verified chain balance (${total} sats) is below required ${current.totalCollateralSats} sats`,
      };
    }
    let minConfs = normalizedUtxos[0]!.confirmations ?? 0;
    for (let i = 1; i < normalizedUtxos.length; i++) {
      const c = normalizedUtxos[i]!.confirmations ?? 0;
      if (c < minConfs) minConfs = c;
    }
    const utxoSetChanged =
      current.verifiedUtxos.length > 0 &&
      utxoSetFingerprint(current.verifiedUtxos) !== utxoSetFingerprint(normalizedUtxos);
    const droppedBelowMinConfs = minConfs < current.minConfirmations;
    const invalidateProposals = utxoSetChanged || droppedBelowMinConfs;

    let nextState: EscrowState;
    if (current.state === "disputed") {
      nextState = "disputed";
    } else if (current.state === "settling") {
      if (invalidateProposals) {
        nextState =
          current.dispute !== undefined
            ? "disputed"
            : minConfs >= current.minConfirmations
              ? "funded_confirmed"
              : "funded_mempool";
      } else {
        nextState = "settling";
      }
    } else {
      nextState = minConfs >= current.minConfirmations ? "funded_confirmed" : "funded_mempool";
    }

    const nextMachineState: EscrowMachineState = {
      ...current,
      state: nextState,
      verifiedUtxos: normalizedUtxos,
      confirmations: minConfs,
      updatedAt: Math.max(current.updatedAt, event.at),
    };
    if (invalidateProposals) {
      delete nextMachineState.activeProposal;
      delete nextMachineState.activeProposalAcceptedAt;
      delete nextMachineState.clientProposal;
      delete nextMachineState.arbitratorProposal;
    }
    if (current.state === "cancelled" || current.state === "joined") {
      delete nextMachineState.cancelReason;
      delete nextMachineState.cancelApprovals;
    }
    return { ok: true, state: nextMachineState };
  }

  if (event.type === "chain.settlement_verified") {
    if (
      current.state !== "funded_mempool" &&
      current.state !== "funded_confirmed" &&
      current.state !== "settling" &&
      current.state !== "disputed"
    ) {
      return { ok: false, code: "invalid_transition", reason: `Cannot settle from state ${current.state}` };
    }
    if (typeof event.at !== "number" || !Number.isSafeInteger(event.at) || event.at <= 0) {
      return { ok: false, code: "invalid_frame", reason: "Invalid chain.settlement_verified timestamp" };
    }
    if (typeof event.settlementTxid !== "string" || !HEX64_ANY_RE.test(event.settlementTxid)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid settlementTxid" };
    }
    if (typeof event.resolution !== "string" || !(ESCROW_SPEND_INTENTS as readonly string[]).includes(event.resolution)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid settlement resolution" };
    }
    if (typeof event.confirmations !== "number" || !Number.isSafeInteger(event.confirmations) || event.confirmations < 0) {
      return { ok: false, code: "invalid_frame", reason: "Invalid settlement confirmations" };
    }
    return {
      ok: true,
      state: {
        ...current,
        state: "settled",
        settlementTxid: event.settlementTxid.toLowerCase(),
        resolution: event.resolution,
        confirmations: event.confirmations,
        updatedAt: Math.max(current.updatedAt, event.at),
      },
    };
  }

  if (event.type !== "wire") {
    return { ok: false, code: "invalid_frame", reason: "Unhandled escrow event" };
  }

  const { authorPeer } = event;
  if (typeof authorPeer !== "string" || isUnpinnedEscrowPeer(authorPeer) || !SAFE_TOKEN_RE.test(authorPeer)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid wire event authorPeer" };
  }
  if (!event.frame || typeof event.frame !== "object") {
    return { ok: false, code: "invalid_frame", reason: "Invalid wire event frame" };
  }
  if (event.frame.id !== current.id) {
    return { ok: false, code: "invalid_frame", reason: "Frame contract id mismatch" };
  }
  let authorRole = ESCROW_ROLES.find(
    (r) => !isUnpinnedEscrowPeer(current.roles[r].peer, r) && current.roles[r].peer === authorPeer,
  );
  if (
    !authorRole &&
    current.state === "proposed" &&
    event.frame.op === "escrow.join" &&
    typeof event.frame.role === "string" &&
    (ESCROW_ROLES as readonly string[]).includes(event.frame.role)
  ) {
    const candidateRole = event.frame.role as EscrowRole;
    if (isUnpinnedEscrowPeer(current.roles[candidateRole].peer, candidateRole)) {
      authorRole = candidateRole;
    }
  }
  if (!authorRole) {
    return { ok: false, code: "invalid_transition", reason: "Frame author is not a party in this contract" };
  }
  if (event.frame.op === "escrow.propose") {
    return { ok: false, code: "invalid_transition", reason: "Contract is already proposed" };
  }

  const receiverNow =
    event.receivedAt !== undefined ? event.receivedAt : options?.now !== undefined ? options.now : Date.now();
  if (typeof receiverNow !== "number" || !Number.isFinite(receiverNow) || receiverNow <= 0) {
    return { ok: false, code: "invalid_frame", reason: "Invalid receiver reference timestamp" };
  }
  const parsedWire = parseEscrowFrame(event.frame as unknown as Record<string, unknown>, receiverNow);
  if (!parsedWire.ok) return parsedWire;
  const frame = parsedWire.frame;
  if (frame.op === "escrow.propose") {
    return { ok: false, code: "invalid_transition", reason: "Contract is already proposed" };
  }
  const effectiveTs = Math.min(frame.ts, receiverNow);

  const roleOpKey = `${authorRole}:${frame.op}`;
  const prevRoleOpTs = current.lastFrameTsByRoleOp?.[roleOpKey];
  if (prevRoleOpTs !== undefined && frame.ts <= prevRoleOpTs) {
    return {
      ok: false,
      code: "invalid_transition",
      reason: `Replay or out-of-order ${frame.op} from ${authorRole} (ts ${frame.ts} <= ${prevRoleOpTs})`,
    };
  }
  const nextLastFrameTs: Record<string, number> = {
    ...current.lastFrameTsByRoleOp,
    [roleOpKey]: frame.ts,
  };

  if (frame.op === "escrow.cancel") {
    if ((current.state !== "proposed" && current.state !== "joined") || current.verifiedUtxos.length > 0) {
      return { ok: false, code: "invalid_transition", reason: "Cannot cancel after collateral is observed" };
    }
    if (authorRole !== "buyer" && authorRole !== "seller") {
      return { ok: false, code: "invalid_transition", reason: "Only buyer or seller may cancel before funding" };
    }
    if (frame.by !== undefined && frame.by !== authorRole) {
      return { ok: false, code: "invalid_signature", reason: "cancel by role does not match authenticated author" };
    }
    if (frame.sig !== undefined || options?.requireActionSignatures) {
      const roleXonly = current.roles[authorRole].xonly;
      if (
        !roleXonly ||
        !frame.sig ||
        !verifyEscrowCancel({
          xonly: roleXonly,
          sig: frame.sig,
          contractId: current.id,
          ts: frame.ts,
          by: frame.by ?? authorRole,
          reason: frame.reason,
        })
      ) {
        return { ok: false, code: "invalid_signature", reason: "Invalid or missing BIP-340 signature on escrow.cancel" };
      }
    }
    if (current.state === "proposed") {
      return {
        ok: true,
        state: {
          ...current,
          state: "cancelled",
          ...(frame.reason && { cancelReason: frame.reason }),
          lastFrameTsByRoleOp: nextLastFrameTs,
          updatedAt: Math.max(current.updatedAt, effectiveTs),
        },
      };
    }
    // In `joined` (once the 2-of-3 Taproot address is live), require mutual buyer + seller cancellation.
    const nextApprovals: Partial<Record<"buyer" | "seller", { ts: number; reason?: string }>> = {
      ...current.cancelApprovals,
      [authorRole]: { ts: effectiveTs, ...(frame.reason && { reason: frame.reason }) },
    };
    const bothClientsCancelled = Boolean(nextApprovals.buyer && nextApprovals.seller);
    return {
      ok: true,
      state: {
        ...current,
        state: bothClientsCancelled ? "cancelled" : "joined",
        cancelApprovals: nextApprovals,
        ...(frame.reason && { cancelReason: frame.reason }),
        lastFrameTsByRoleOp: nextLastFrameTs,
        updatedAt: Math.max(current.updatedAt, effectiveTs),
      },
    };
  }

  if (frame.op === "escrow.join") {
    if (current.state !== "proposed") {
      return { ok: false, code: "invalid_transition", reason: "Roles are already locked" };
    }
    for (const r of ESCROW_ROLES) {
      if (r !== frame.role && !isUnpinnedEscrowPeer(current.roles[r].peer, r) && current.roles[r].peer === authorPeer) {
        return { ok: false, code: "duplicate_pubkey", reason: `Ghostly peer ${authorPeer} is already bound to ${r}` };
      }
    }
    if (frame.role !== authorRole) {
      return { ok: false, code: "invalid_signature", reason: "Peer attempted to join a role assigned to another peer" };
    }
    if (frame.peer !== undefined && frame.peer !== authorPeer) {
      return { ok: false, code: "invalid_signature", reason: "escrow.join peer does not match authenticated authorPeer" };
    }
    const existingXonly = current.roles[authorRole].xonly;
    if (existingXonly && existingXonly !== frame.xonly) {
      return { ok: false, code: "duplicate_pubkey", reason: "Role cannot swap x-only public key once bound" };
    }
    for (const r of ESCROW_ROLES) {
      if (r !== authorRole && current.roles[r].xonly === frame.xonly) {
        return { ok: false, code: "duplicate_pubkey", reason: "x-only public key already bound to another role" };
      }
    }
    if (frame.payoutAddress !== undefined) {
      const payoutCheck = decodeAllowedEscrowAddress(frame.payoutAddress, current.network, options);
      if (!payoutCheck.ok) return payoutCheck;
      const existingPayout = current.roles[authorRole].payoutAddress;
      if (existingPayout !== undefined) {
        const existingRes = decodeAllowedEscrowAddress(existingPayout, current.network, options);
        if (!existingRes.ok || !bytesEqual(existingRes.info.scriptPubKey, payoutCheck.info.scriptPubKey)) {
          return {
            ok: false,
            code: "invalid_transition",
            reason: `${authorRole} payoutAddress cannot be changed once bound`,
          };
        }
      } else if (existingXonly !== undefined && frame.payoutBindSig === undefined) {
        return {
          ok: false,
          code: "invalid_signature",
          reason: `${authorRole} payoutAddress cannot be set after initial key binding without payoutBindSig`,
        };
      }
      if (
        frame.payoutBindSig !== undefined &&
        !verifyEscrowPayoutBind({
          xonly: frame.xonly,
          payoutBindSig: frame.payoutBindSig,
          contractId: current.id,
          role: authorRole,
          payoutAddress: frame.payoutAddress,
          termsHash: current.termsHash,
        })
      ) {
        return { ok: false, code: "invalid_signature", reason: "Invalid payoutBindSig on escrow.join" };
      }
    }
    if (
      !verifyEscrowRoleBind({
        xonly: frame.xonly,
        roleBindSig: frame.roleBindSig,
        contractId: current.id,
        role: authorRole,
        ghostlyPeerKey: authorPeer,
        termsHash: current.termsHash,
      })
    ) {
      return { ok: false, code: "invalid_signature", reason: "Invalid roleBindSig on escrow.join" };
    }

    const nextRoles: Record<EscrowRole, EscrowBoundRoleState> = {
      buyer: { ...current.roles.buyer },
      seller: { ...current.roles.seller },
      arbitrator: { ...current.roles.arbitrator },
    };
    nextRoles[authorRole] = {
      ...nextRoles[authorRole],
      peer: authorPeer,
      ...(frame.label && { label: frame.label }),
      xonly: frame.xonly,
      roleBindSig: frame.roleBindSig,
      ...(frame.payoutAddress && { payoutAddress: frame.payoutAddress }),
      ...(frame.payoutBindSig && { payoutBindSig: frame.payoutBindSig }),
    };

    const allKeysPresent = Boolean(
      nextRoles.buyer.xonly && nextRoles.seller.xonly && nextRoles.arbitrator.xonly,
    );
    let recomputedAddress = current.recomputedAddress;
    let unsignedContractDigestHex = current.unsignedContractDigestHex;
    if (allKeysPresent) {
      let built;
      try {
        built = buildPlsUnsignedContract(
          {
            buyerXonly: nextRoles.buyer.xonly!,
            sellerXonly: nextRoles.seller.xonly!,
            arbitratorXonly: nextRoles.arbitrator.xonly!,
            quorum: 1,
            termsHash: current.termsHash,
            amountSats: current.amountSats,
            sellerBondSats: current.sellerBondSats,
            timelockBlocks: current.timelockBlocks,
            collateralType: current.collateralType,
            network: current.network,
          },
          options,
        );
      } catch (err) {
        if (err instanceof PlsEscrowError) return { ok: false, code: err.code, reason: err.message };
        return { ok: false, code: "invalid_pubkey", reason: "Failed to derive Taproot contract" };
      }
      recomputedAddress = built.derived.address;
      unsignedContractDigestHex = built.digestHex;

      if (options?.observedUtxos !== undefined) {
        const reuseCheck = checkEscrowAddressReuse({
          observedUtxos: options.observedUtxos,
          allowedOutpoints: options.allowedOutpoints,
        });
        if (!reuseCheck.ok) return reuseCheck;
      }

      if (frame.recomputedAddress && frame.recomputedAddress.toLowerCase() !== recomputedAddress) {
        return {
          ok: false,
          code: "address_mismatch",
          reason: `Peer claimed Taproot address ${frame.recomputedAddress}, expected ${recomputedAddress}`,
        };
      }
      if (frame.contractSig) {
        if (!verifyPlsContractSignature(frame.xonly, built.digest, frame.contractSig)) {
          return { ok: false, code: "invalid_signature", reason: "Invalid BIP-340 contractSig over unsignedContractDigest" };
        }
        nextRoles[authorRole].contractSig = frame.contractSig;
      }
    } else if (frame.contractSig) {
      return { ok: false, code: "incomplete_signatures", reason: "Cannot verify contractSig before all 3 role keys are known" };
    }

    const allSigned = Boolean(
      allKeysPresent &&
        nextRoles.buyer.contractSig &&
        nextRoles.seller.contractSig &&
        nextRoles.arbitrator.contractSig &&
        !ESCROW_ROLES.some((r) => isUnpinnedEscrowPeer(nextRoles[r].peer, r)),
    );
    if (allSigned && (!nextRoles.buyer.payoutAddress || !nextRoles.seller.payoutAddress)) {
      return {
        ok: false,
        code: "invalid_address",
        reason: "Buyer and seller must each bind a payoutAddress before entering joined",
      };
    }
    return {
      ok: true,
      state: {
        ...current,
        state: allSigned ? "joined" : "proposed",
        roles: nextRoles,
        ...(recomputedAddress && { recomputedAddress }),
        ...(unsignedContractDigestHex && { unsignedContractDigestHex }),
        lastFrameTsByRoleOp: nextLastFrameTs,
        updatedAt: Math.max(current.updatedAt, effectiveTs),
      },
    };
  }

  if (frame.op === "escrow.tx_status") {
    // Peer funding hints never advance state to `funded_*`; they only record the hint for the local Esplora watcher.
    return {
      ok: true,
      state: {
        ...current,
        peerClaimedTxid: frame.utxos[0]!.txid,
        lastFrameTsByRoleOp: nextLastFrameTs,
        updatedAt: Math.max(current.updatedAt, effectiveTs),
      },
    };
  }

  if (frame.op === "escrow.settled") {
    if (frame.by !== undefined && frame.by !== authorRole) {
      return { ok: false, code: "invalid_signature", reason: "settled by role does not match authenticated author" };
    }
    if (frame.sig !== undefined || options?.requireActionSignatures) {
      const roleXonly = current.roles[authorRole].xonly;
      if (
        !roleXonly ||
        !frame.sig ||
        !verifyEscrowSettled({
          xonly: roleXonly,
          sig: frame.sig,
          contractId: current.id,
          ts: frame.ts,
          by: frame.by ?? authorRole,
          proposalId: frame.proposalId,
          resolution: frame.resolution,
          settlementTxid: frame.settlementTxid,
        })
      ) {
        return { ok: false, code: "invalid_signature", reason: "Invalid or missing BIP-340 signature on escrow.settled" };
      }
    }
    // Peer settlement claims never mark `settled` without `chain.settlement_verified`.
    return {
      ok: true,
      state: {
        ...current,
        peerClaimedTxid: frame.settlementTxid,
        lastFrameTsByRoleOp: nextLastFrameTs,
        updatedAt: Math.max(current.updatedAt, effectiveTs),
      },
    };
  }

  if (frame.op === "escrow.cosign") {
    if (
      current.state !== "funded_confirmed" &&
      current.state !== "settling" &&
      current.state !== "disputed"
    ) {
      return { ok: false, code: "invalid_transition", reason: `Cannot propose spend in state ${current.state}` };
    }
    if (current.verifiedUtxos.length === 0 || current.confirmations < current.minConfirmations) {
      return {
        ok: false,
        code: "invalid_transition",
        reason: `Collateral requires at least ${current.minConfirmations} confirmation(s) before proposing a spend (currently ${current.confirmations})`,
      };
    }
    if ((frame.intent === "dispute_award") !== (authorRole === "arbitrator")) {
      return {
        ok: false,
        code: "invalid_transition",
        reason:
          frame.intent === "dispute_award"
            ? "Only arbitrator may propose dispute_award"
            : "Arbitrator may only propose dispute_award",
      };
    }
    if (authorRole === "arbitrator") {
      const canArbitrate =
        current.state === "disputed" ||
        (current.state === "settling" &&
          (current.dispute !== undefined || current.activeProposal?.intent === "dispute_award"));
      if (!canArbitrate) {
        return {
          ok: false,
          code: "invalid_transition",
          reason: "Arbitrator may only propose or replace dispute_award during a dispute",
        };
      }
    } else if (current.state === "settling" && current.activeProposal?.intent === "dispute_award") {
      // Unilateral client cosign cannot clobber an active ruling in `settling`, whereas once re-disputed (`state === "disputed"`)
      // a client cooperative proposal may supersede `activeProposal` so buyer + seller are never locked out.
      return {
        ok: false,
        code: "invalid_transition",
        reason: "Client spend proposal cannot overwrite an active arbitrator dispute_award in settling",
      };
    }

    const activeWatermark =
      current.activeProposalAcceptedAt ??
      (current.activeProposal ? Math.min(current.activeProposal.ts, receiverNow) : undefined);
    if (current.activeProposal && activeWatermark !== undefined && frame.ts <= activeWatermark) {
      return {
        ok: false,
        code: "invalid_transition",
        reason: `Stale cosign frame timestamp (${frame.ts}) is not newer than activeProposal (${activeWatermark})`,
      };
    }
    const disputeWatermark =
      current.disputeAcceptedAt ?? (current.dispute ? Math.min(current.dispute.ts, receiverNow) : undefined);
    if (current.state === "disputed" && current.dispute && disputeWatermark !== undefined && frame.ts <= disputeWatermark) {
      return {
        ok: false,
        code: "invalid_transition",
        reason: `Stale cosign frame timestamp (${frame.ts}) is not newer than active dispute (${disputeWatermark})`,
      };
    }
    const proposalDigest = hashCosignProposalContents(authorRole, frame);
    const existingProposalDigest = current.seenProposalDigests?.[frame.proposalId];
    if (existingProposalDigest !== undefined) {
      return {
        ok: false,
        code: "invalid_transition",
        reason:
          existingProposalDigest !== proposalDigest
            ? `proposalId ${frame.proposalId} was already used with different spend contents`
            : `Duplicate replay of proposalId ${frame.proposalId}`,
      };
    }

    let derived: PlsEscrowTaprootTree;
    try {
      derived = derivePlsEscrowTaproot(
        {
          buyerXonly: current.roles.buyer.xonly!,
          sellerXonly: current.roles.seller.xonly!,
          arbitratorXonly: current.roles.arbitrator.xonly!,
          quorum: 1,
          termsHash: current.termsHash,
          amountSats: current.amountSats,
          sellerBondSats: current.sellerBondSats,
          timelockBlocks: current.timelockBlocks,
          collateralType: current.collateralType,
          network: current.network,
        },
        options,
      );
    } catch (err) {
      if (err instanceof PlsEscrowError) return { ok: false, code: err.code, reason: err.message };
      return { ok: false, code: "invalid_pubkey", reason: "Failed to derive Taproot tree for cosign verification" };
    }

    const buyerPayout = current.roles.buyer.payoutAddress;
    const sellerPayout = current.roles.seller.payoutAddress;
    if (!buyerPayout || !sellerPayout) {
      return {
        ok: false,
        code: "mismatched_outputs",
        reason: "Buyer and seller payout addresses must be bound before proposing a spend",
      };
    }
    const buyerAddrRes = decodeAllowedEscrowAddress(buyerPayout, current.network, options);
    if (!buyerAddrRes.ok) return buyerAddrRes;
    const sellerAddrRes = decodeAllowedEscrowAddress(sellerPayout, current.network, options);
    if (!sellerAddrRes.ok) return sellerAddrRes;

    const decodedFrameOutputSpks: Uint8Array[] = [];
    for (const o of frame.outputs) {
      const oRes = decodeAllowedEscrowAddress(o.address, current.network, options);
      if (!oRes.ok) return oRes;
      if (
        !bytesEqual(oRes.info.scriptPubKey, buyerAddrRes.info.scriptPubKey) &&
        !bytesEqual(oRes.info.scriptPubKey, sellerAddrRes.info.scriptPubKey)
      ) {
        return {
          ok: false,
          code: "mismatched_outputs",
          reason: `Spend output address ${o.address} does not belong to bound buyer or seller payoutAddress`,
        };
      }
      decodedFrameOutputSpks.push(oRes.info.scriptPubKey);
    }

    const localMaxFeePercent = options?.maxFeePercent ?? ESCROW_LIMITS.defaultMaxFeePercent;
    if (
      typeof localMaxFeePercent !== "number" ||
      !Number.isFinite(localMaxFeePercent) ||
      localMaxFeePercent <= 0 ||
      localMaxFeePercent > 100
    ) {
      return { ok: false, code: "fee_above_cap", reason: "Invalid local maxFeePercent cap" };
    }
    const effectiveMaxFeePercent = Math.min(frame.maxFeePercent, localMaxFeePercent);

    const normalizedVerifiedUtxos: EscrowUtxo[] = current.verifiedUtxos.map((u) => ({
      ...u,
      scriptPubKeyHex: u.scriptPubKeyHex ?? derived.scriptPubKeyHex,
    }));

    const expectedRecipient =
      frame.intent === "release"
        ? { address: sellerPayout, minSats: Math.max(0, current.totalCollateralSats - frame.feeSats) }
        : frame.intent === "refund"
          ? { address: buyerPayout, minSats: Math.max(0, current.amountSats - frame.feeSats) }
          : undefined;

    const preSpendCheck = validateEscrowSpendPlan(
      {
        derived,
        utxos: normalizedVerifiedUtxos,
        outputs: frame.outputs,
        maxFeePercent: effectiveMaxFeePercent,
        ...(expectedRecipient && { expectedRecipient }),
      },
      options,
    );
    if (!preSpendCheck.ok) return preSpendCheck;
    if (preSpendCheck.feeSats !== frame.feeSats) {
      return { ok: false, code: "mismatched_outputs", reason: "Frame feeSats does not equal inputs minus outputs" };
    }

    // Decode every candidate PSBT, verify exact inputs == verifiedUtxos, outputs == frame.outputs, lockTime equality,
    // contract leaf membership, and the proposer's BIP-342 Tapscript signature.
    const authorXonly = current.roles[authorRole].xonly;
    if (!authorXonly) {
      return { ok: false, code: "incomplete_signatures", reason: `${authorRole} x-only key is not bound` };
    }
    const utxoByOutpoint = new Map<string, EscrowUtxo>();
    for (const u of normalizedVerifiedUtxos) {
      utxoByOutpoint.set(`${u.txid.toLowerCase()}:${u.vout}`, u);
    }

    const candidateLeaves: PlsTaprootLeaf[] = [];
    const candidateOutputsList: EscrowOutput[][] = [];
    const candidateLockTimes: number[] = [];
    const seenLeafIndices = new Set<number>();

    for (const meta of frame.psbtsMetadata) {
      const psbtRes = decodeEscrowPsbt(meta.psbtHex);
      if (!psbtRes.ok) return psbtRes;
      const { psbt } = psbtRes;

      if (psbt.tx.version !== 1 && psbt.tx.version !== 2) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT unsigned transaction version must be 1 or 2" };
      }
      if (psbt.tx.inputs.length !== normalizedVerifiedUtxos.length) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT input count does not match verifiedUtxos" };
      }
      if (psbt.tx.lockTime > 0 && psbt.tx.inputs.every((inp) => (inp.sequence >>> 0) === 0xffffffff)) {
        return {
          ok: false,
          code: "invalid_timelock",
          reason: "PSBT non-zero lockTime is disabled because every input sequence is 0xffffffff",
        };
      }
      if (
        psbt.tx.version === 2 &&
        psbt.tx.inputs.some(
          (inp) => ((inp.sequence >>> 0) & 0x80000000) === 0 && ((inp.sequence >>> 0) & 0x0040ffff) !== 0,
        )
      ) {
        return {
          ok: false,
          code: "invalid_timelock",
          reason: "2-of-2 cosign PSBT input enables unexpected BIP-68 relative locktime",
        };
      }
      const seenPsbtInputs = new Set<string>();
      const prevoutValuesSats: number[] = [];
      let candidateLeaf: PlsTaprootLeaf | undefined;

      for (let i = 0; i < psbt.tx.inputs.length; i++) {
        const txIn = psbt.tx.inputs[i]!;
        const psbtIn = psbt.inputs[i]!;
        const displayTxid = toHex(txIn.txid.slice().reverse());
        const outKey = `${displayTxid}:${txIn.vout}`;
        if (seenPsbtInputs.has(outKey)) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: `Duplicate input ${outKey} in PSBT` };
        }
        seenPsbtInputs.add(outKey);
        const matchedUtxo = utxoByOutpoint.get(outKey);
        if (!matchedUtxo) {
          return { ok: false, code: "foreign_utxo", reason: `PSBT spends unverified outpoint ${outKey}` };
        }
        if (!bytesEqual(psbtIn.witnessUtxo.script, derived.scriptPubKey)) {
          return { ok: false, code: "foreign_utxo", reason: `PSBT input ${i} witness_utxo script does not match escrow contract` };
        }
        if (psbtIn.witnessUtxo.value !== BigInt(matchedUtxo.sats)) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: `PSBT input ${i} witness_utxo amount does not match verified UTXO` };
        }
        prevoutValuesSats.push(matchedUtxo.sats);

        if (psbtIn.tapLeafScripts.length !== 1) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: `PSBT input ${i} must specify exactly one Tapscript leaf` };
        }
        const leafEntry = psbtIn.tapLeafScripts[0]!;
        if (leafEntry.leafVersion !== TAPLEAF_VERSION) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: `Unsupported Tapscript leaf version ${leafEntry.leafVersion}` };
        }
        const matchedTreeLeaf = derived.leaves.find(
          (l) => bytesEqual(l.script, leafEntry.script) && bytesEqual(l.controlBlock, leafEntry.controlBlock),
        );
        if (!matchedTreeLeaf) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: `PSBT input ${i} leaf script or control block does not belong to this contract` };
        }
        if (candidateLeaf && candidateLeaf.index !== matchedTreeLeaf.index) {
          return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT inputs spend through inconsistent Tapscript leaves" };
        }
        candidateLeaf = matchedTreeLeaf;
      }

      if (!candidateLeaf) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "PSBT has no matched Tapscript leaf" };
      }
      if (candidateLeaf.kind === "csv_recovery") {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Unilateral csv_recovery leaf is not valid in 2-of-2 escrow.cosign" };
      }
      if (seenLeafIndices.has(candidateLeaf.index)) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Duplicate Tapscript leaf candidate in psbtsMetadata" };
      }
      seenLeafIndices.add(candidateLeaf.index);

      const metaXonlyKeys = meta.pubkeys.map(normalizeEscrowXonlyPubkey);
      if (
        metaXonlyKeys.length !== candidateLeaf.keys.length ||
        metaXonlyKeys.some((k, idx) => k !== candidateLeaf!.keys[idx])
      ) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "psbtsMetadata pubkeys do not match PSBT Tapscript leaf keys" };
      }
      if (!candidateLeaf.keys.includes(authorXonly)) {
        return { ok: false, code: "invalid_signature", reason: "PSBT candidate leaf does not contain proposer's public key" };
      }

      if (psbt.tx.outputs.length !== frame.outputs.length) {
        return { ok: false, code: "mismatched_outputs", reason: "PSBT output count does not match frame.outputs" };
      }
      const mappedOutputs: EscrowOutput[] = [];
      for (let j = 0; j < psbt.tx.outputs.length; j++) {
        const txOut = psbt.tx.outputs[j]!;
        if (
          txOut.value !== BigInt(frame.outputs[j]!.sats) ||
          !bytesEqual(txOut.script, decodedFrameOutputSpks[j]!)
        ) {
          return { ok: false, code: "mismatched_outputs", reason: `PSBT output ${j} does not match frame.outputs[${j}]` };
        }
        mappedOutputs.push({ address: frame.outputs[j]!.address, sats: Number(txOut.value) });
      }

      // Verify every Tapscript signature carried on the PSBT and ensure the proposer signed every input.
      const sigsBySigner = new Map<string, string[]>();
      for (let i = 0; i < psbt.inputs.length; i++) {
        const seenSignersOnInput = new Set<string>();
        for (const sigEntry of psbt.inputs[i]!.tapScriptSigs) {
          if (sigEntry.leafHashHex !== candidateLeaf.leafHashHex || !candidateLeaf.keys.includes(sigEntry.pubkeyXonly)) {
            return { ok: false, code: "invalid_signature", reason: "PSBT carries signature for a key or leaf outside its path" };
          }
          if (seenSignersOnInput.has(sigEntry.pubkeyXonly)) {
            return { ok: false, code: "invalid_signature", reason: "Duplicate signer on PSBT input" };
          }
          seenSignersOnInput.add(sigEntry.pubkeyXonly);
          let arr = sigsBySigner.get(sigEntry.pubkeyXonly);
          if (!arr) {
            arr = new Array<string>(psbt.inputs.length);
            sigsBySigner.set(sigEntry.pubkeyXonly, arr);
          }
          arr[i] = sigEntry.signatureHex;
        }
      }
      if (!sigsBySigner.has(authorXonly)) {
        return { ok: false, code: "invalid_signature", reason: "Proposer signature is missing from PSBT" };
      }
      for (const [signerPub, sigsHex] of sigsBySigner) {
        for (let i = 0; i < psbt.inputs.length; i++) {
          if (!(i in sigsHex) || typeof sigsHex[i] !== "string") {
            return { ok: false, code: "incomplete_signatures", reason: `Signer ${signerPub.slice(0, 8)}... did not sign all PSBT inputs` };
          }
        }
        const cosignVerify = verifyEscrowCosign({
          derived,
          tx: psbt.tx,
          prevoutValuesSats,
          proof: {
            mode: "partial",
            signerXonly: signerPub,
            leafHashHex: candidateLeaf.leafHashHex,
            signaturesHex: sigsHex,
          },
        });
        if (!cosignVerify.ok) return cosignVerify;
      }

      candidateLeaves.push(candidateLeaf);
      candidateOutputsList.push(mappedOutputs);
      candidateLockTimes.push(psbt.tx.lockTime);
    }

    if (frame.intent !== "dispute_award" && !candidateLeaves.some((l) => l.kind === "cooperative")) {
      return {
        ok: false,
        code: "invalid_psbt_or_tx",
        reason: "Cooperative release/refund proposal must include the buyer+seller cooperative Tapscript leaf",
      };
    }

    const maxLockTime = options?.maxLockTime ?? 0;
    const spendCheck = validateEscrowSpendPlan(
      {
        derived,
        utxos: normalizedVerifiedUtxos,
        outputs: frame.outputs,
        candidateLeaves,
        candidateOutputsList,
        candidateLockTimes,
        maxLockTime,
        maxFeePercent: effectiveMaxFeePercent,
        ...(expectedRecipient && { expectedRecipient }),
      },
      options,
    );
    if (!spendCheck.ok) return spendCheck;
    if (spendCheck.feeSats !== frame.feeSats) {
      return { ok: false, code: "mismatched_outputs", reason: "Frame feeSats does not equal inputs minus outputs" };
    }

    const nextSeenDigests: Record<string, string> = {
      ...current.seenProposalDigests,
      [frame.proposalId]: proposalDigest,
    };

    return {
      ok: true,
      state: {
        ...current,
        state: current.state === "disputed" && frame.intent !== "dispute_award" ? "disputed" : "settling",
        activeProposal: frame,
        activeProposalAcceptedAt: effectiveTs,
        ...(frame.intent === "dispute_award" ? { arbitratorProposal: frame } : { clientProposal: frame }),
        lastFrameTsByRoleOp: nextLastFrameTs,
        seenProposalDigests: nextSeenDigests,
        updatedAt: Math.max(current.updatedAt, effectiveTs),
      },
    };
  }

  if (frame.op === "escrow.dispute") {
    if (
      current.state !== "funded_mempool" &&
      current.state !== "funded_confirmed" &&
      current.state !== "settling" &&
      current.state !== "disputed"
    ) {
      return { ok: false, code: "invalid_transition", reason: `Cannot open dispute in state ${current.state}` };
    }
    if (authorRole !== "buyer" && authorRole !== "seller") {
      return { ok: false, code: "invalid_transition", reason: "Only buyer or seller may open a dispute" };
    }
    if (frame.openedBy !== authorRole) {
      return { ok: false, code: "invalid_signature", reason: "openedBy does not match authenticated frame author" };
    }
    if (frame.sig !== undefined || options?.requireActionSignatures) {
      const roleXonly = current.roles[authorRole].xonly;
      if (
        !roleXonly ||
        !frame.sig ||
        !verifyEscrowDispute({
          xonly: roleXonly,
          sig: frame.sig,
          contractId: current.id,
          ts: frame.ts,
          openedBy: frame.openedBy,
          reason: frame.reason,
          evidence: frame.evidence,
        })
      ) {
        return { ok: false, code: "invalid_signature", reason: "Invalid or missing BIP-340 signature on escrow.dispute" };
      }
    }
    const disputeWatermark =
      current.disputeAcceptedAt ?? (current.dispute ? Math.min(current.dispute.ts, receiverNow) : undefined);
    if (current.dispute && disputeWatermark !== undefined && frame.ts <= disputeWatermark) {
      return {
        ok: false,
        code: "invalid_transition",
        reason: `Stale dispute frame timestamp (${frame.ts}) is not newer than active dispute (${disputeWatermark})`,
      };
    }
    const activeWatermark =
      current.activeProposalAcceptedAt ??
      (current.activeProposal ? Math.min(current.activeProposal.ts, receiverNow) : undefined);
    if (current.state === "settling" && current.activeProposal && activeWatermark !== undefined && frame.ts <= activeWatermark) {
      return {
        ok: false,
        code: "invalid_transition",
        reason: `Stale dispute frame timestamp (${frame.ts}) is not newer than activeProposal (${activeWatermark})`,
      };
    }
    return {
      ok: true,
      state: {
        ...current,
        state: "disputed",
        dispute: frame,
        disputeAcceptedAt: effectiveTs,
        lastFrameTsByRoleOp: nextLastFrameTs,
        updatedAt: Math.max(current.updatedAt, effectiveTs),
      },
    };
  }

  return { ok: false, code: "invalid_frame", reason: "Unhandled escrow event" };
}

// ---- Signed `pls-market/1` Arbitrator & Offer Marketplace Codec ----

export const PLS_MARKET_KIND = "pls-market/1" as const;
export const PLS_MARKET_LISTING_TYPES = ["arbitrator", "offer", "request"] as const;
export type PlsMarketListingType = (typeof PLS_MARKET_LISTING_TYPES)[number];
export const PLS_MARKET_STATUSES = ["active", "closed"] as const;
export type PlsMarketStatus = (typeof PLS_MARKET_STATUSES)[number];

export interface PlsMarketListingUnsigned {
  kind?: typeof PLS_MARKET_KIND;
  id: string;
  listingType: PlsMarketListingType;
  title: string;
  summary: string;
  description: string;
  priceSats?: number | null;
  status: PlsMarketStatus;
  authorXonly: string;
  ghostlyPeer?: string;
  createdAt: number;
}

export interface PlsMarketListingFrame {
  kind: typeof PLS_MARKET_KIND;
  id: string;
  listingType: PlsMarketListingType;
  title: string;
  summary: string;
  description: string;
  priceSats?: number | null;
  status: PlsMarketStatus;
  authorXonly: string;
  ghostlyPeer?: string;
  createdAt: number;
  sig: string;
}

export interface PlsMarketVerifyOptions {
  /** Authenticated Ghostly z32 peer key of the message sender from the paired/group transport. */
  senderPeer?: string;
  /** Reference Unix timestamp in seconds (defaults to `Math.floor(Date.now() / 1000)`). */
  now?: number;
  /** Maximum future clock skew in seconds (defaults to `ESCROW_LIMITS.marketClockSkewSec` = `300`). */
  maxSkewSec?: number;
  /** Backwards-compatible flag; `ghostlyPeer` sender binding is now enforced by default unless `allowUnboundSender: true` is set. */
  requireSenderPeer?: boolean;
  /** Explicit opt-out for offline/CLI inspection of listings carrying `ghostlyPeer` without transport sender context. */
  allowUnboundSender?: boolean;
}

export interface PlsMarketSourcedEntry {
  /** Authenticated Ghostly z32 peer key of the message sender. */
  senderPeer: string;
  /** Raw chat/group message text or parsed listing object. */
  content?: unknown;
  text?: string;
  listing?: unknown;
}

const PLS_MARKET_ID_RE = /^pls-[a-z0-9_-]{4,48}$/;
const HEX64_LOWER_RE = /^[0-9a-f]{64}$/;

function validateMarketUnsignedFields(
  raw: Record<string, unknown>,
  requireLowerAuthorHex: boolean,
): { ok: true; unsigned: PlsMarketListingUnsigned & { kind: typeof PLS_MARKET_KIND } } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (raw.kind !== undefined && raw.kind !== PLS_MARKET_KIND) {
    return { ok: false, code: "invalid_frame", reason: `Listing kind must be "${PLS_MARKET_KIND}"` };
  }
  if (typeof raw.id !== "string" || !PLS_MARKET_ID_RE.test(raw.id)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market listing id" };
  }
  if (typeof raw.listingType !== "string" || !(PLS_MARKET_LISTING_TYPES as readonly string[]).includes(raw.listingType)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market listingType" };
  }
  if (typeof raw.status !== "string" || !(PLS_MARKET_STATUSES as readonly string[]).includes(raw.status)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market status" };
  }
  if (
    typeof raw.title !== "string" ||
    raw.title.length < 1 ||
    raw.title.length > ESCROW_LIMITS.maxMarketTitleChars ||
    raw.title.trim().length === 0 ||
    !hasVisible(raw.title) ||
    hasUnsafeTextChars(raw.title, false)
  ) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market title" };
  }
  if (
    typeof raw.summary !== "string" ||
    raw.summary.length > ESCROW_LIMITS.maxMarketSummaryChars ||
    (raw.summary.length > 0 && !hasVisible(raw.summary)) ||
    hasUnsafeTextChars(raw.summary, false)
  ) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market summary" };
  }
  if (
    typeof raw.description !== "string" ||
    raw.description.length > ESCROW_LIMITS.maxMarketDescriptionChars ||
    (raw.description.length > 0 && !hasVisible(raw.description)) ||
    hasUnsafeTextChars(raw.description, true)
  ) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market description" };
  }
  let priceSats: number | null | undefined;
  if (raw.priceSats === null) {
    priceSats = null;
  } else if (raw.priceSats !== undefined) {
    if (
      typeof raw.priceSats !== "number" ||
      !Number.isSafeInteger(raw.priceSats) ||
      raw.priceSats < 0 ||
      raw.priceSats > ESCROW_LIMITS.maxSats
    ) {
      return { ok: false, code: "amount_out_of_range", reason: "Invalid pls-market priceSats" };
    }
    priceSats = raw.priceSats;
  }
  if (
    typeof raw.authorXonly !== "string" ||
    !(requireLowerAuthorHex ? HEX64_LOWER_RE.test(raw.authorXonly) : HEX64_ANY_RE.test(raw.authorXonly))
  ) {
    return { ok: false, code: "invalid_pubkey", reason: "authorXonly must be a 64-character hex x-only pubkey" };
  }
  let authorXonly: string;
  try {
    authorXonly = normalizeEscrowXonlyPubkey(raw.authorXonly);
  } catch (err) {
    return { ok: false, code: "invalid_pubkey", reason: err instanceof Error ? err.message : "Invalid authorXonly" };
  }
  let ghostlyPeer: string | undefined;
  if (raw.ghostlyPeer !== undefined) {
    if (!isZ32Key(raw.ghostlyPeer)) {
      return { ok: false, code: "invalid_frame", reason: "ghostlyPeer must be a valid 52-character Ghostly z32 peer key" };
    }
    ghostlyPeer = raw.ghostlyPeer;
  }
  if (
    typeof raw.createdAt !== "number" ||
    !Number.isSafeInteger(raw.createdAt) ||
    raw.createdAt < 0 ||
    raw.createdAt > ESCROW_LIMITS.maxMarketCreatedAtSec
  ) {
    return {
      ok: false,
      code: "invalid_frame",
      reason: `createdAt must be a Unix-seconds safe integer between 0 and ${ESCROW_LIMITS.maxMarketCreatedAtSec}`,
    };
  }

  return {
    ok: true,
    unsigned: {
      kind: PLS_MARKET_KIND,
      id: raw.id,
      listingType: raw.listingType as PlsMarketListingType,
      title: raw.title,
      summary: raw.summary,
      description: raw.description,
      ...(priceSats !== undefined && { priceSats }),
      status: raw.status as PlsMarketStatus,
      authorXonly,
      ...(ghostlyPeer !== undefined && { ghostlyPeer }),
      createdAt: raw.createdAt,
    },
  };
}

/**
 * Computes the domain-separated SHA-256 digest signed by `authorXonly` for a `pls-market/1` listing:
 * `SHA256("ghostly-pls-market/1\n" + id + "\n" + listingType + "\n" + status + "\n" + String(createdAt) + "\n" + (priceSats != null ? String(priceSats) : "") + "\n" + authorXonly + "\n" + (ghostlyPeer ?? "") + "\n" + plsHashFromJsonHex({ description, summary, title }))`.
 */
export function computePlsMarketListingDigest(listing: PlsMarketListingUnsigned): Uint8Array {
  if (!isPlainObject(listing) || hasForbiddenKey(listing)) {
    throw new PlsEscrowError("invalid_frame", "pls-market listing must be a plain object");
  }
  const checked = validateMarketUnsignedFields(listing, false);
  if (!checked.ok) {
    throw new PlsEscrowError(checked.code, checked.reason);
  }
  const u = checked.unsigned;
  const bodyHashHex = plsHashFromJsonHex({
    description: u.description,
    summary: u.summary,
    title: u.title,
  });
  const preimage =
    `ghostly-pls-market/1\n` +
    `${u.id}\n` +
    `${u.listingType}\n` +
    `${u.status}\n` +
    `${String(u.createdAt)}\n` +
    `${u.priceSats != null ? String(u.priceSats) : ""}\n` +
    `${u.authorXonly}\n` +
    `${u.ghostlyPeer ?? ""}\n` +
    `${bodyHashHex}`;
  return sha256(utf8Encode(preimage));
}

/** Signs a `pls-market/1` arbitrator, offer, or request listing with a 32-byte BIP-340 secret key. */
export function signPlsMarketListing(
  secretKey: Uint8Array,
  input: Omit<PlsMarketListingUnsigned, "authorXonly"> & { authorXonly?: string },
): PlsMarketListingFrame {
  assertSecretKey32(secretKey);
  if (!input || typeof input !== "object") {
    throw new PlsEscrowError("invalid_frame", "pls-market listing input must be an object");
  }
  const derivedAuthorXonly = toHex(schnorr.getPublicKey(secretKey));
  if (input.authorXonly !== undefined) {
    if (typeof input.authorXonly !== "string" || !HEX64_ANY_RE.test(input.authorXonly)) {
      throw new PlsEscrowError("invalid_pubkey", "authorXonly must be 64 hex characters");
    }
    if (normalizeEscrowXonlyPubkey(input.authorXonly) !== derivedAuthorXonly) {
      throw new PlsEscrowError("invalid_pubkey", "authorXonly does not match secretKey");
    }
  }
  const candidate: Record<string, unknown> = {
    ...input,
    kind: PLS_MARKET_KIND,
    authorXonly: derivedAuthorXonly,
  };
  if (hasForbiddenKey(candidate)) {
    throw new PlsEscrowError("invalid_frame", "Forbidden key in pls-market listing");
  }
  const checked = validateMarketUnsignedFields(candidate, true);
  if (!checked.ok) {
    throw new PlsEscrowError(checked.code, checked.reason);
  }
  const digest = computePlsMarketListingDigest(checked.unsigned);
  const sig = toHex(schnorr.sign(digest, secretKey));
  return {
    ...checked.unsigned,
    sig,
  };
}

function validateSignedPlsMarketListing(
  candidate: unknown,
  options?: PlsMarketVerifyOptions,
  enforceClockBound = true,
): { ok: true; listing: PlsMarketListingFrame } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (!isPlainObject(candidate) || hasForbiddenKey(candidate)) {
    return { ok: false, code: "invalid_frame", reason: "pls-market listing must be a plain object" };
  }
  if (candidate.kind !== PLS_MARKET_KIND) {
    return { ok: false, code: "invalid_frame", reason: `Listing kind must be "${PLS_MARKET_KIND}"` };
  }
  if (typeof candidate.sig !== "string" || !HEX128_ANY_RE.test(candidate.sig)) {
    return { ok: false, code: "invalid_signature", reason: "pls-market sig must be 128 hex characters" };
  }
  const checked = validateMarketUnsignedFields(candidate, true);
  if (!checked.ok) return checked;

  if (enforceClockBound) {
    const nowSec = options?.now !== undefined ? options.now : Math.floor(Date.now() / 1000);
    const skewSec = options?.maxSkewSec !== undefined ? options.maxSkewSec : ESCROW_LIMITS.marketClockSkewSec;
    if (typeof nowSec !== "number" || !Number.isFinite(nowSec) || nowSec < 0 || typeof skewSec !== "number" || !Number.isFinite(skewSec) || skewSec < 0) {
      return { ok: false, code: "invalid_frame", reason: "Invalid pls-market clock verification bounds" };
    }
    if (checked.unsigned.createdAt > nowSec + skewSec) {
      return {
        ok: false,
        code: "invalid_frame",
        reason: `pls-market createdAt (${checked.unsigned.createdAt}) exceeds upper bound (${Math.floor(nowSec + skewSec)})`,
      };
    }
  }

  if (options?.senderPeer !== undefined) {
    if (!isZ32Key(options.senderPeer)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid authenticated senderPeer z32 key" };
    }
    if (checked.unsigned.ghostlyPeer !== undefined && checked.unsigned.ghostlyPeer !== options.senderPeer) {
      return {
        ok: false,
        code: "invalid_signature",
        reason: "pls-market ghostlyPeer does not match authenticated transport senderPeer",
      };
    }
  } else if (checked.unsigned.ghostlyPeer !== undefined && (options?.requireSenderPeer || options?.allowUnboundSender !== true)) {
    return {
      ok: false,
      code: "invalid_signature",
      reason: "pls-market ghostlyPeer requires an authenticated matching senderPeer",
    };
  }

  const digest = computePlsMarketListingDigest(checked.unsigned);
  const sigLower = candidate.sig.toLowerCase();
  if (!schnorr.verify(fromHex(sigLower), digest, fromHex(checked.unsigned.authorXonly))) {
    return { ok: false, code: "invalid_signature", reason: "Invalid BIP-340 Schnorr signature on pls-market listing" };
  }
  return {
    ok: true,
    listing: {
      ...checked.unsigned,
      sig: sigLower,
    },
  };
}

/** Verifies schema bounds, clock skew, default `senderPeer` == `ghostlyPeer` binding, `authorXonly`, and BIP-340 signature. */
export function verifyPlsMarketListing(
  candidate: unknown,
  options?: PlsMarketVerifyOptions,
): candidate is PlsMarketListingFrame {
  return validateSignedPlsMarketListing(candidate, options, true).ok;
}

/** Formats a verified `pls-market/1` listing as a fenced ```` ```pls-market ```` markdown block for chat/group messages. */
export function formatPlsMarketBlock(listing: PlsMarketListingFrame): string {
  const verified = validateSignedPlsMarketListing(listing, { allowUnboundSender: true }, false);
  if (!verified.ok) {
    throw new PlsEscrowError(verified.code, verified.reason);
  }
  return `\`\`\`pls-market\n${JSON.stringify(verified.listing)}\n\`\`\``;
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

/** Extracts, parses, and cryptographically verifies a top-level ```` ```pls-market ```` fenced listing block from chat or group text. */
export function parsePlsMarketBlock(
  text: string,
  options?: PlsMarketVerifyOptions,
): { ok: true; listing: PlsMarketListingFrame } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (typeof text !== "string" || utf8Encode(text).length > ESCROW_LIMITS.maxFrameBytes) {
    return { ok: false, code: "invalid_frame", reason: "pls-market message is empty or exceeds 32 KiB limit" };
  }
  const bodies = extractFenceBodies(text, "pls-market");
  if (!bodies || bodies.length === 0) {
    return { ok: false, code: "invalid_frame", reason: "No top-level ```pls-market fenced block found" };
  }
  if (bodies.length > 1) {
    return { ok: false, code: "invalid_frame", reason: "Multiple ```pls-market blocks in one message are rejected" };
  }
  const bodyTrimmed = bodies[0]!.trim();
  if (exceedsJsonNestingDepth(bodyTrimmed, ESCROW_LIMITS.maxJsonDepth)) {
    return { ok: false, code: "invalid_frame", reason: "pls-market JSON nesting exceeds maximum depth" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyTrimmed);
  } catch {
    return { ok: false, code: "invalid_frame", reason: "Invalid JSON inside ```pls-market block" };
  }
  if (exceedsObjectDepthOrNodeCap(parsed, ESCROW_LIMITS.maxJsonDepth)) {
    return { ok: false, code: "invalid_frame", reason: "pls-market JSON nesting exceeds maximum depth" };
  }
  return validateSignedPlsMarketListing(parsed, options, true);
}

function isPlsMarketSourcedEntry(entry: unknown): entry is PlsMarketSourcedEntry {
  return (
    isPlainObject(entry) &&
    typeof entry.senderPeer === "string" &&
    entry.kind !== PLS_MARKET_KIND &&
    ("content" in entry || "text" in entry || "listing" in entry)
  );
}

/**
 * Deduplicates signed `pls-market/1` listings (objects, ```` ```pls-market ```` message texts, or `{ senderPeer, content }` envelopes)
 * by `${authorXonly}:${id}`, enforcing `createdAt <= now + maxSkewSec` and `ghostlyPeer === senderPeer` by default,
 * keeping the newest `createdAt` (with `"closed"` beating `"active"` at equal timestamps so same-second closes win),
 * ignoring invalid/unsigned entries, and returning active listings newest-first.
 */
export function reducePlsMarketListings(
  listings: Iterable<unknown>,
  options?: PlsMarketVerifyOptions,
): PlsMarketListingFrame[] {
  if (listings == null || typeof (listings as Iterable<unknown>)[Symbol.iterator] !== "function") {
    return [];
  }
  const items = [...listings];
  const hasSourcedEntries = items.some(isPlsMarketSourcedEntry);
  const byKey = new Map<string, PlsMarketListingFrame>();

  for (const entry of items) {
    let payload: unknown = entry;
    let entryOptions: PlsMarketVerifyOptions | undefined = options;

    if (isPlsMarketSourcedEntry(entry)) {
      payload = entry.content !== undefined ? entry.content : entry.text !== undefined ? entry.text : entry.listing;
      entryOptions = {
        ...options,
        senderPeer: entry.senderPeer,
        requireSenderPeer: true,
        allowUnboundSender: false,
      };
    } else if (hasSourcedEntries && options?.senderPeer === undefined) {
      entryOptions = {
        ...options,
        requireSenderPeer: true,
        allowUnboundSender: false,
      };
    }

    const res =
      typeof payload === "string"
        ? parsePlsMarketBlock(payload, entryOptions)
        : !exceedsObjectDepthOrNodeCap(payload, ESCROW_LIMITS.maxJsonDepth)
          ? validateSignedPlsMarketListing(payload, entryOptions, true)
          : { ok: false as const, code: "invalid_frame" as const, reason: "pls-market object nesting exceeds maximum depth" };
    if (!res.ok) continue;
    const cand = res.listing;
    const key = `${cand.authorXonly}:${cand.id}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, cand);
      continue;
    }
    if (cand.createdAt > prev.createdAt) {
      byKey.set(key, cand);
    } else if (cand.createdAt === prev.createdAt) {
      if (cand.status === "closed" && prev.status !== "closed") {
        byKey.set(key, cand);
      } else if (cand.status === prev.status && compareUtf16Units(cand.sig, prev.sig) > 0) {
        byKey.set(key, cand);
      }
    }
  }
  return [...byKey.values()]
    .filter((item) => item.status === "active")
    .sort((a, b) => b.createdAt - a.createdAt || compareUtf16Units(`${a.authorXonly}:${a.id}`, `${b.authorXonly}:${b.id}`));
}
