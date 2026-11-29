import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex as toHex, bytesToNumberBE, hexToBytes as fromHex, numberToBytesBE } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32m } from "@scure/base";
import { decodeBitcoinAddress, type Tx, type TxOutput, compactSize, u32, u64, varBytes } from "./bitcoinScript";
import { bytesEqual, concatBytes, isZ32Key, utf8Encode } from "./bytes";
import { PLS_ESCROW_CAPABILITY } from "./pairedCapabilities";
import { MESSAGE_CLOCK_SKEW_MS } from "./messageTime";
import { sanitizeDisplayText } from "./text";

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
  /** Minimum P2TR settlement output in satoshis (matches `pls-core` `>= 330` floor). */
  p2trOutputDustSats: 330,
  /** 21,000,000 BTC in satoshis (well within IEEE-754 safe integers). */
  maxSats: 2_100_000_000_000_000,
  /** Default maximum miner fee share of collateral (`pls-core::spend::DEFAULT_MAX_FEE_PERCENT`). */
  defaultMaxFeePercent: 10,
  /** Minimum Bitcoin network relay fee rate in sat/vB. */
  minRelaySatPerVb: 1,
  /** Maximum relative CSV timelock (~1 year at 10-minute blocks). */
  maxTimelockBlocks: 52_560,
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
  constructor(
    public readonly code: EscrowErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlsEscrowError";
  }
}

export interface EscrowPolicyOptions {
  /** Internal test-only override to verify Mainnet `bc1p...` test vectors from `pls-core`. Never set in production. */
  __unsafeAllowMainnetForTests?: boolean;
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
const PROPOSAL_ID_RE = /^sp_[a-z0-9]{8,48}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TAPLEAF_VERSION = 0xc0;
const SIGHASH_DEFAULT = 0x00;
const INTERNAL_XONLY_BYTES = fromHex(PLS_INTERNAL_PUBKEY_XONLY);

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKey(obj: Record<string, unknown>): boolean {
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
  }
  return false;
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
  options?: EscrowPolicyOptions,
): {
  network: EscrowNetwork | "bitcoin";
  plsNetwork: "bitcoin_signet" | "bitcoin_testnet" | "bitcoin_regtest" | "bitcoin";
  hrp: "tb" | "bcrt" | "bc";
} {
  if (network === "bitcoin" || network === "mainnet") {
    if (!ESCROW_MAINNET_ENABLED && !options?.__unsafeAllowMainnetForTests) {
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
  throw new PlsEscrowError("unknown_network", `Unsupported escrow network: ${String(network)}`);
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
    throw new PlsEscrowError("invalid_collateral_type", `Unsupported collateralType: ${String(collateralType)}`);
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

  const rawArbitrators =
    spec.arbitrators !== undefined
      ? [...spec.arbitrators]
      : spec.arbitratorXonly !== undefined
        ? [spec.arbitratorXonly]
        : [];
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
  if (lower.startsWith("bc1") && !options?.__unsafeAllowMainnetForTests) {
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
    const entries: [string, unknown][] = value.map((item, i) => [String(i), item]);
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
  if (tx.inputs.length === 0 || prevouts.length !== tx.inputs.length) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "prevouts length must equal tx.inputs length");
  }
  if (!Number.isSafeInteger(inputIndex) || inputIndex < 0 || inputIndex >= tx.inputs.length) {
    throw new PlsEscrowError("invalid_psbt_or_tx", "inputIndex out of range");
  }
  if (!(leafHash instanceof Uint8Array) || leafHash.length !== 32) {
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
      Uint8Array.of(0x00, hashType),
      u32(tx.version),
      u32(tx.lockTime),
      shaPrevouts,
      shaAmounts,
      shaScriptPubKeys,
      shaSequences,
      shaOutputs,
      Uint8Array.of(0x02), // spend_type = (ext_flag = 1) * 2 + (annex_present = 0)
      u32(inputIndex),
      leafHash,
      Uint8Array.of(0x00), // key_version = 0
      u32(0xffffffff), // codesep_pos = none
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
  // BIP-68 / BIP-112 require nVersion >= 2 for relative locktime consensus enforcement.
  if (tx.version < 2) {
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
  const { derived, tx, prevoutValuesSats, proof } = params;
  if (tx.inputs.length === 0 || tx.inputs.length !== prevoutValuesSats.length) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: "Input count does not match prevoutValuesSats" };
  }
  for (const val of prevoutValuesSats) {
    if (!Number.isSafeInteger(val) || val <= 0 || val > ESCROW_LIMITS.maxSats) {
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
    if (proof.signaturesHex.length !== tx.inputs.length) {
      return { ok: false, code: "invalid_signature", reason: "Partial signature count does not match input count" };
    }
    for (let i = 0; i < tx.inputs.length; i++) {
      if (leaf.kind === "csv_recovery") {
        const csvCheck = checkCsvRecoveryInputConsensus(tx, i, derived.timelockBlocks);
        if (!csvCheck.ok) return csvCheck;
      }
      const sigHex = proof.signaturesHex[i]!;
      if (typeof sigHex !== "string" || !HEX128_ANY_RE.test(sigHex)) {
        return { ok: false, code: "invalid_signature", reason: `Input ${i} signature must be 64-byte SIGHASH_DEFAULT hex` };
      }
      const sighash = computeTapscriptSighash(tx, prevouts, i, leaf.leafHash, SIGHASH_DEFAULT);
      if (!schnorr.verify(fromHex(sigHex.toLowerCase()), sighash, fromHex(signer))) {
        return { ok: false, code: "invalid_signature", reason: `Invalid BIP-342 Schnorr signature on input ${i}` };
      }
    }
    return { ok: true, leaf };
  }

  let matchedLeaf: PlsTaprootLeaf | undefined;
  for (let i = 0; i < tx.inputs.length; i++) {
    const w = tx.inputs[i]!.witness;
    if (w.length < 3) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: `Input ${i} witness has fewer than 3 elements` };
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
    const sighash = computeTapscriptSighash(tx, prevouts, i, leaf.leafHash, SIGHASH_DEFAULT);
    // Witness stack pushes signatures in reverse key order so the first key in script pops the top signature.
    const reversedKeys = [...leaf.keys].reverse();
    for (let s = 0; s < reversedKeys.length; s++) {
      const sigBytes = w[s]!;
      if (sigBytes.length !== 64) {
        return { ok: false, code: "invalid_signature", reason: `Input ${i} signature ${s} is not 64-byte SIGHASH_DEFAULT` };
      }
      if (!schnorr.verify(sigBytes, sighash, fromHex(reversedKeys[s]!))) {
        return { ok: false, code: "invalid_signature", reason: `Invalid finalized witness signature for key ${reversedKeys[s]!.slice(0, 8)}...` };
      }
    }
  }
  return { ok: true, leaf: matchedLeaf! };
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
}): { ok: true } | { ok: false; code: "address_in_use"; reason: string } {
  for (const u of params.observedUtxos) {
    const key = `${u.txid.toLowerCase()}:${u.vout}`;
    if (!params.allowedOutpoints?.has(key)) {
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
    maxFeePercent?: number;
    expectedRecipient?: { address: string; minSats: number };
  },
  options?: EscrowPolicyOptions,
): ValidateEscrowSpendResult {
  const { derived, utxos, outputs } = params;
  if (derived.network === "bitcoin" && !ESCROW_MAINNET_ENABLED && !options?.__unsafeAllowMainnetForTests) {
    return { ok: false, code: "mainnet_disabled", reason: "Mainnet spends are disabled by policy" };
  }
  if (utxos.length === 0 || utxos.length > ESCROW_LIMITS.maxUtxos) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: `utxos must contain 1 to ${ESCROW_LIMITS.maxUtxos} entries` };
  }
  if (outputs.length === 0 || outputs.length > ESCROW_LIMITS.maxOutputs) {
    return { ok: false, code: "invalid_psbt_or_tx", reason: `outputs must contain 1 to ${ESCROW_LIMITS.maxOutputs} entries` };
  }

  const maxFeePercent = params.maxFeePercent ?? ESCROW_LIMITS.defaultMaxFeePercent;
  if (typeof maxFeePercent !== "number" || !Number.isFinite(maxFeePercent) || maxFeePercent <= 0 || maxFeePercent > 100) {
    return { ok: false, code: "fee_above_cap", reason: "maxFeePercent must be > 0 and <= 100" };
  }

  const seenOutpoints = new Set<string>();
  let inputsSats = 0;
  for (const u of utxos) {
    if (typeof u.txid !== "string" || !HEX64_ANY_RE.test(u.txid) || !Number.isSafeInteger(u.vout) || u.vout < 0 || u.vout > 0xffffffff) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Malformed UTXO outpoint" };
    }
    const key = `${u.txid.toLowerCase()}:${u.vout}`;
    if (seenOutpoints.has(key)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: `Duplicate UTXO outpoint ${key}` };
    }
    seenOutpoints.add(key);
    if (!Number.isSafeInteger(u.sats) || u.sats <= 0 || u.sats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "amount_out_of_range", reason: "UTXO satoshi amount out of bounds" };
    }
    if (u.scriptPubKeyHex !== undefined && u.scriptPubKeyHex.toLowerCase() !== derived.scriptPubKeyHex) {
      return { ok: false, code: "foreign_utxo", reason: "UTXO scriptPubKey does not belong to this escrow contract" };
    }
    inputsSats += u.sats;
    if (inputsSats > ESCROW_LIMITS.maxSats) {
      return { ok: false, code: "amount_out_of_range", reason: "Total input sats exceed 21,000,000 BTC" };
    }
  }

  const proofNetwork = derived.network === "bitcoin" ? "mainnet" : "testnet";
  const outputScriptLengths: number[] = [];
  let outputsSats = 0;
  for (const o of outputs) {
    if (typeof o.address !== "string") {
      return { ok: false, code: "invalid_address", reason: "Output address must be a string" };
    }
    if (proofNetwork === "testnet" && !ESCROW_MAINNET_ENABLED && !options?.__unsafeAllowMainnetForTests) {
      try {
        decodeBitcoinAddress(o.address, "mainnet");
        return { ok: false, code: "mainnet_disabled", reason: "Mainnet output address refused by policy" };
      } catch {
        // Not a mainnet address; continue to testnet decode.
      }
    }
    let info;
    try {
      info = decodeBitcoinAddress(o.address, proofNetwork);
    } catch (err) {
      return { ok: false, code: "invalid_address", reason: err instanceof Error ? err.message : "Invalid output address" };
    }
    // Enforce exact regtest vs testnet/signet HRP match on SegWit outputs so funds never cross `tb1` <-> `bcrt1`.
    if (info.witnessVersion !== undefined) {
      const lowerAddr = o.address.toLowerCase();
      if (!lowerAddr.startsWith(`${derived.hrp}1`)) {
        return {
          ok: false,
          code: "network_mismatch",
          reason: `Output address ${o.address} does not match contract HRP "${derived.hrp}"`,
        };
      }
    }
    const minOutSats = info.type === "p2tr" ? ESCROW_LIMITS.p2trOutputDustSats : ESCROW_LIMITS.dustSats;
    if (!Number.isSafeInteger(o.sats) || o.sats < minOutSats || o.sats > ESCROW_LIMITS.maxSats) {
      return {
        ok: false,
        code: "dust_amount",
        reason: `Output to ${o.address} (${o.sats} sats) is below ${minOutSats}-sat dust minimum`,
      };
    }
    outputScriptLengths.push(info.scriptPubKey.length);
    outputsSats += o.sats;
  }

  if (outputsSats > inputsSats) {
    return { ok: false, code: "amount_out_of_range", reason: `Outputs (${outputsSats} sats) exceed inputs (${inputsSats} sats)` };
  }

  if (params.candidateOutputsList) {
    const canonical = JSON.stringify(outputs.map((o) => ({ a: o.address.toLowerCase(), s: o.sats })));
    for (const candidate of params.candidateOutputsList) {
      const cur = JSON.stringify(candidate.map((o) => ({ a: o.address.toLowerCase(), s: o.sats })));
      if (cur !== canonical) {
        return {
          ok: false,
          code: "mismatched_outputs",
          reason: "Candidate PSBTs pay different outputs; refusing to sign",
        };
      }
    }
  }
  if (params.candidateLockTimes && params.candidateLockTimes.length > 1) {
    const firstLock = params.candidateLockTimes[0]!;
    if (params.candidateLockTimes.some((lt) => lt !== firstLock)) {
      return { ok: false, code: "mismatched_outputs", reason: "Candidate PSBTs carry different lock_time values" };
    }
  }

  if (params.expectedRecipient) {
    const paid = outputs
      .filter((o) => o.address.toLowerCase() === params.expectedRecipient!.address.toLowerCase())
      .reduce((acc, o) => acc + o.sats, 0);
    if (paid < params.expectedRecipient.minSats) {
      return {
        ok: false,
        code: "mismatched_outputs",
        reason: `Expected recipient ${params.expectedRecipient.address} receives ${paid} sats, need >= ${params.expectedRecipient.minSats}`,
      };
    }
  }

  const leavesToMeasure = params.candidateLeaves?.length ? params.candidateLeaves : derived.leaves;
  const maxVsize = Math.max(
    ...leavesToMeasure.map((leaf) =>
      estimateEscrowSpendVsize({ inputCount: utxos.length, leaf, outputScriptLengths }),
    ),
  );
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
  xonly?: string;
  payoutAddress?: string;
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
  xonly: string;
  payoutAddress?: string;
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
}

export interface EscrowSettledFrame {
  t: "escrow";
  v: 1;
  op: "escrow.settled";
  id: string;
  ts: number;
  proposalId?: string;
  resolution: EscrowSpendIntent;
  settlementTxid: string;
}

export interface EscrowCancelFrame {
  t: "escrow";
  v: 1;
  op: "escrow.cancel";
  id: string;
  ts: number;
  reason?: string;
}

export type EscrowWireFrame =
  | EscrowProposeFrame
  | EscrowJoinFrame
  | EscrowTxStatusFrame
  | EscrowCosignFrame
  | EscrowDisputeFrame
  | EscrowSettledFrame
  | EscrowCancelFrame;

function cleanLine(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return sanitizeDisplayText(value.replace(/\s+/gu, " "), max);
}

/**
 * Validates a Bitcoin payout address for Testnet/Signet/Regtest escrow contracts.
 * Rejects Mainnet SegWit (`bc1...`) and Mainnet Base58 (`1...`, `3...`) with `mainnet_disabled`,
 * malformed strings with `invalid_address`, and cross-network SegWit HRPs (`bcrt1` vs `tb1`) with `network_mismatch`.
 */
export function validateEscrowPayoutAddress(
  address: unknown,
  network?: EscrowNetwork,
  options?: EscrowPolicyOptions,
): { ok: true; address: string } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (typeof address !== "string" || address.length < 14 || address.length > 90) {
    return { ok: false, code: "invalid_address", reason: "Invalid Bitcoin payout address" };
  }
  if (!ESCROW_MAINNET_ENABLED && !options?.__unsafeAllowMainnetForTests) {
    try {
      decodeBitcoinAddress(address, "mainnet");
      return { ok: false, code: "mainnet_disabled", reason: "Mainnet payout address is disabled by policy" };
    } catch {
      // Expected for test-network or malformed addresses; verify testnet encoding next.
    }
  }
  let info;
  try {
    info = decodeBitcoinAddress(address, "testnet");
  } catch (err) {
    return {
      ok: false,
      code: "invalid_address",
      reason: err instanceof Error ? err.message : "Invalid test-network Bitcoin payout address",
    };
  }
  if (network !== undefined && info.witnessVersion !== undefined) {
    const expectedHrp = network === "regtest" ? "bcrt" : "tb";
    if (!address.toLowerCase().startsWith(`${expectedHrp}1`)) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Payout address ${address} does not match ${network} HRP "${expectedHrp}"`,
      };
    }
  }
  return { ok: true, address };
}

function parseRoleSlot(
  raw: unknown,
  network: EscrowNetwork,
): { ok: true; slot: EscrowRoleSlotWire } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (!isPlainObject(raw) || hasForbiddenKey(raw)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid buyer, seller, or arbitrator role slot" };
  }
  if (typeof raw.peer !== "string" || !SAFE_TOKEN_RE.test(raw.peer)) {
    return { ok: false, code: "invalid_frame", reason: "Invalid role peer identifier" };
  }
  const out: EscrowRoleSlotWire = { peer: raw.peer };
  if (raw.xonly !== undefined) {
    try {
      out.xonly = normalizeEscrowXonlyPubkey(String(raw.xonly));
    } catch {
      return { ok: false, code: "invalid_pubkey", reason: "Invalid x-only public key in role slot" };
    }
  }
  if (raw.payoutAddress !== undefined) {
    const addrCheck = validateEscrowPayoutAddress(raw.payoutAddress, network);
    if (!addrCheck.ok) return addrCheck;
    out.payoutAddress = addrCheck.address;
  }
  if (raw.roleBindSig !== undefined) {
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
  const json = JSON.stringify(frame);
  if (utf8Encode(json).length > ESCROW_LIMITS.maxFrameBytes) {
    throw new PlsEscrowError("invalid_frame", `Escrow frame exceeds ${ESCROW_LIMITS.maxFrameBytes} bytes`);
  }
  return json;
}

/** Strict wire parser for `escrow.*` frames; rejects oversized, malformed, prototype-polluted, or Mainnet payloads. */
export function parseEscrowFrame(
  input: string | Record<string, unknown>,
  now = Date.now(),
): { ok: true; frame: EscrowWireFrame } | { ok: false; code: EscrowErrorCode; reason: string } {
  let raw: unknown;
  if (typeof input === "string") {
    if (utf8Encode(input).length > ESCROW_LIMITS.maxFrameBytes) {
      return { ok: false, code: "invalid_frame", reason: "Escrow frame exceeds 32 KiB limit" };
    }
    try {
      raw = JSON.parse(input);
    } catch {
      return { ok: false, code: "invalid_frame", reason: "Escrow frame is not valid JSON" };
    }
  } else {
    raw = input;
    try {
      if (utf8Encode(JSON.stringify(raw) ?? "").length > ESCROW_LIMITS.maxFrameBytes) {
        return { ok: false, code: "invalid_frame", reason: "Escrow frame exceeds 32 KiB limit" };
      }
    } catch {
      return { ok: false, code: "invalid_frame", reason: "Unserializable escrow frame" };
    }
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
    if (typeof minConfirmations !== "number" || !Number.isSafeInteger(minConfirmations) || minConfirmations < 1 || minConfirmations > 144) {
      return { ok: false, code: "invalid_frame", reason: "minConfirmations must be 1..144" };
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
    const buyerRes = parseRoleSlot(raw.roles.buyer, network);
    if (!buyerRes.ok) return buyerRes;
    const sellerRes = parseRoleSlot(raw.roles.seller, network);
    if (!sellerRes.ok) return sellerRes;
    const arbitratorRes = parseRoleSlot(raw.roles.arbitrator, network);
    if (!arbitratorRes.ok) return arbitratorRes;
    const buyer = buyerRes.slot;
    const seller = sellerRes.slot;
    const arbitrator = arbitratorRes.slot;
    if (new Set([buyer.peer, seller.peer, arbitrator.peer]).size !== 3) {
      return { ok: false, code: "duplicate_pubkey", reason: "Buyer, seller, and arbitrator peers must be distinct" };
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
        termsHash: raw.termsHash.toLowerCase(),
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
    let xonly: string;
    try {
      xonly = normalizeEscrowXonlyPubkey(String(raw.xonly));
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
        xonly,
        ...(typeof raw.payoutAddress === "string" && { payoutAddress: raw.payoutAddress }),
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
    for (const u of raw.utxos) {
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
    for (const o of raw.outputs) {
      if (!isPlainObject(o)) {
        return { ok: false, code: "invalid_address", reason: "Invalid output entry" };
      }
      const outAddrCheck = validateEscrowPayoutAddress(o.address);
      if (!outAddrCheck.ok) return outAddrCheck;
      if (typeof o.sats !== "number" || !Number.isSafeInteger(o.sats) || o.sats < ESCROW_LIMITS.p2trOutputDustSats || o.sats > ESCROW_LIMITS.maxSats) {
        return { ok: false, code: "dust_amount", reason: "Output sats below dust floor" };
      }
      outputs.push({ address: outAddrCheck.address, sats: o.sats });
    }
    if (!Array.isArray(raw.psbtsMetadata) || raw.psbtsMetadata.length === 0 || raw.psbtsMetadata.length > ESCROW_LIMITS.maxPsbtCandidates) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid psbtsMetadata array" };
    }
    const psbtsMetadata: EscrowPsbtMetaWire[] = [];
    for (const m of raw.psbtsMetadata) {
      if (!isPlainObject(m) || typeof m.psbtHex !== "string" || m.psbtHex.length < 20 || m.psbtHex.length > ESCROW_LIMITS.maxPsbtHexChars || m.psbtHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(m.psbtHex)) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid psbtHex in psbtsMetadata" };
      }
      if (!Array.isArray(m.pubkeys) || m.pubkeys.length < 1 || m.pubkeys.length > ESCROW_LIMITS.maxArbitrators + 2) {
        return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid pubkeys in psbtsMetadata" };
      }
      const pubkeys: string[] = [];
      for (const pk of m.pubkeys) {
        try {
          const x = normalizeEscrowXonlyPubkey(String(pk));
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
    const reason = cleanLine(raw.reason, ESCROW_LIMITS.maxReasonChars);
    if (!reason) return { ok: false, code: "invalid_frame", reason: "Missing dispute reason" };
    if (!Array.isArray(raw.evidence) || raw.evidence.length > ESCROW_LIMITS.maxEvidence) {
      return { ok: false, code: "invalid_frame", reason: "Invalid evidence list" };
    }
    const evidence: EscrowEvidenceWire[] = [];
    for (const ev of raw.evidence) {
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
      if (!Array.isArray(raw.requestedSplit) || raw.requestedSplit.length === 0 || raw.requestedSplit.length > 2) {
        return { ok: false, code: "invalid_frame", reason: "Invalid requestedSplit" };
      }
      requestedSplit = [];
      for (const s of raw.requestedSplit) {
        if (!isPlainObject(s) || (s.role !== "buyer" && s.role !== "seller") || typeof s.sats !== "number" || !Number.isSafeInteger(s.sats) || s.sats < 0 || s.sats > ESCROW_LIMITS.maxSats) {
          return { ok: false, code: "invalid_frame", reason: "Invalid requestedSplit entry" };
        }
        requestedSplit.push({ role: s.role, sats: s.sats });
      }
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
      },
    };
  }

  if (raw.op === "escrow.settled") {
    if (typeof raw.resolution !== "string" || !(ESCROW_SPEND_INTENTS as readonly string[]).includes(raw.resolution)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid resolution in escrow.settled" };
    }
    if (typeof raw.settlementTxid !== "string" || !HEX64_ANY_RE.test(raw.settlementTxid)) {
      return { ok: false, code: "invalid_frame", reason: "Invalid settlementTxid" };
    }
    if (raw.proposalId !== undefined && (typeof raw.proposalId !== "string" || !PROPOSAL_ID_RE.test(raw.proposalId))) {
      return { ok: false, code: "invalid_frame", reason: "Invalid proposalId" };
    }
    return {
      ok: true,
      frame: {
        ...base,
        op: "escrow.settled",
        ...(typeof raw.proposalId === "string" && { proposalId: raw.proposalId }),
        resolution: raw.resolution as EscrowSpendIntent,
        settlementTxid: raw.settlementTxid.toLowerCase(),
      },
    };
  }

  if (raw.op === "escrow.cancel") {
    const reason = raw.reason !== undefined ? cleanLine(raw.reason, ESCROW_LIMITS.maxReasonChars) : undefined;
    return { ok: true, frame: { ...base, op: "escrow.cancel", ...(reason && { reason }) } };
  }

  return { ok: false, code: "invalid_frame", reason: `Unknown escrow operation: ${String(raw.op)}` };
}

export interface EscrowBoundRoleState {
  peer: string;
  xonly?: string;
  payoutAddress?: string;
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
  dispute?: EscrowDisputeFrame;
  settlementTxid?: string;
  resolution?: EscrowSpendIntent;
  cancelReason?: string;
  updatedAt: number;
}

export type EscrowMachineEvent =
  | { type: "wire"; authorPeer: string; frame: EscrowWireFrame }
  | {
      type: "chain.funding_verified";
      at: number;
      address: string;
      utxos: readonly EscrowUtxo[];
    }
  | {
      type: "chain.settlement_verified";
      at: number;
      settlementTxid: string;
      resolution: EscrowSpendIntent;
      confirmations: number;
    };

export type ReduceEscrowResult =
  | { ok: true; state: EscrowMachineState }
  | { ok: false; code: EscrowErrorCode; reason: string };

/** Initializes a verified `proposed` state from an authenticated `escrow.propose` frame. */
export function createEscrowMachineState(
  authorPeer: string,
  propose: EscrowProposeFrame,
): ReduceEscrowResult {
  const proposerRole = ESCROW_ROLES.find((r) => propose.roles[r].peer === authorPeer);
  if (!proposerRole) {
    return { ok: false, code: "invalid_transition", reason: "Proposer peer is not one of the contract roles" };
  }
  const roles: Record<EscrowRole, EscrowBoundRoleState> = {
    buyer: { peer: propose.roles.buyer.peer, payoutAddress: propose.roles.buyer.payoutAddress },
    seller: { peer: propose.roles.seller.peer, payoutAddress: propose.roles.seller.payoutAddress },
    arbitrator: { peer: propose.roles.arbitrator.peer, payoutAddress: propose.roles.arbitrator.payoutAddress },
  };

  for (const role of ESCROW_ROLES) {
    const slot = propose.roles[role];
    if (slot.payoutAddress !== undefined) {
      const addrCheck = validateEscrowPayoutAddress(slot.payoutAddress, propose.network);
      if (!addrCheck.ok) return addrCheck;
    }
    if (slot.xonly || slot.roleBindSig) {
      if (role !== proposerRole) {
        return { ok: false, code: "invalid_signature", reason: "Proposer may only bind its own x-only key in escrow.propose" };
      }
      if (!slot.xonly || !slot.roleBindSig) {
        return { ok: false, code: "invalid_signature", reason: "Proposer xonly and roleBindSig must be provided together" };
      }
      if (
        !verifyEscrowRoleBind({
          xonly: slot.xonly,
          roleBindSig: slot.roleBindSig,
          contractId: propose.id,
          role,
          ghostlyPeerKey: slot.peer,
          termsHash: propose.termsHash,
        })
      ) {
        return { ok: false, code: "invalid_signature", reason: "Invalid proposer roleBindSig" };
      }
      roles[role].xonly = slot.xonly;
      roles[role].roleBindSig = slot.roleBindSig;
    }
  }

  return {
    ok: true,
    state: {
      id: propose.id,
      state: "proposed",
      title: propose.title,
      network: propose.network,
      collateralType: propose.collateralType,
      amountSats: propose.amountSats,
      sellerBondSats: propose.sellerBondSats,
      totalCollateralSats: propose.amountSats + propose.sellerBondSats,
      minConfirmations: propose.minConfirmations,
      timelockBlocks: propose.timelockBlocks,
      termsHash: propose.termsHash,
      quorum: 1,
      roles,
      verifiedUtxos: [],
      confirmations: 0,
      updatedAt: propose.ts,
    },
  };
}

/**
 * Pure monotonic state machine reducer for WISP 208 contracts.
 * Enforces author pinning, 3-of-3 role + contract Schnorr signatures before `joined`,
 * and independent chain verification before `funded_mempool`, `funded_confirmed`, or `settled`.
 */
export function reduceEscrowState(
  current: EscrowMachineState,
  event: EscrowMachineEvent,
): ReduceEscrowResult {
  if (current.state === "settled" || current.state === "cancelled") {
    return { ok: false, code: "invalid_transition", reason: `Escrow ${current.id} is already terminal (${current.state})` };
  }

  if (event.type === "chain.funding_verified") {
    if (
      current.state !== "joined" &&
      current.state !== "funded_mempool" &&
      current.state !== "funded_confirmed"
    ) {
      return { ok: false, code: "invalid_transition", reason: `Cannot apply funding in state ${current.state}` };
    }
    if (!current.recomputedAddress || event.address.toLowerCase() !== current.recomputedAddress) {
      return { ok: false, code: "address_mismatch", reason: "Verified chain address does not match recomputedAddress" };
    }
    const total = event.utxos.reduce((sum, u) => sum + u.sats, 0);
    if (total < current.totalCollateralSats) {
      return {
        ok: false,
        code: "dust_amount",
        reason: `Verified chain balance (${total} sats) is below required ${current.totalCollateralSats} sats`,
      };
    }
    const minConfs = Math.min(...event.utxos.map((u) => u.confirmations ?? 0));
    const nextState: EscrowState =
      minConfs >= current.minConfirmations ? "funded_confirmed" : "funded_mempool";
    if (current.state === "funded_confirmed" && nextState === "funded_mempool") {
      return { ok: false, code: "invalid_transition", reason: "Confirmed escrow cannot regress to mempool" };
    }
    return {
      ok: true,
      state: {
        ...current,
        state: nextState,
        verifiedUtxos: event.utxos.map((u) => ({ ...u })),
        confirmations: minConfs,
        updatedAt: Math.max(current.updatedAt, event.at),
      },
    };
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
    if (!HEX64_ANY_RE.test(event.settlementTxid)) {
      return { ok: false, code: "invalid_psbt_or_tx", reason: "Invalid settlementTxid" };
    }
    return {
      ok: true,
      state: {
        ...current,
        state: "settled",
        settlementTxid: event.settlementTxid.toLowerCase(),
        resolution: event.resolution,
        confirmations: Math.max(0, event.confirmations),
        updatedAt: Math.max(current.updatedAt, event.at),
      },
    };
  }

  const { authorPeer, frame } = event;
  if (frame.id !== current.id) {
    return { ok: false, code: "invalid_frame", reason: "Frame contract id mismatch" };
  }
  const authorRole = ESCROW_ROLES.find((r) => current.roles[r].peer === authorPeer);
  if (!authorRole) {
    return { ok: false, code: "invalid_transition", reason: "Frame author is not a party in this contract" };
  }

  if (frame.op === "escrow.propose") {
    return { ok: false, code: "invalid_transition", reason: "Contract is already proposed" };
  }

  if (frame.op === "escrow.cancel") {
    if ((current.state !== "proposed" && current.state !== "joined") || current.verifiedUtxos.length > 0) {
      return { ok: false, code: "invalid_transition", reason: "Cannot cancel after collateral is observed" };
    }
    if (authorRole !== "buyer" && authorRole !== "seller") {
      return { ok: false, code: "invalid_transition", reason: "Only buyer or seller may cancel before funding" };
    }
    return {
      ok: true,
      state: {
        ...current,
        state: "cancelled",
        ...(frame.reason && { cancelReason: frame.reason }),
        updatedAt: Math.max(current.updatedAt, frame.ts),
      },
    };
  }

  if (frame.op === "escrow.join") {
    if (current.state !== "proposed") {
      return { ok: false, code: "invalid_transition", reason: "Roles are already locked" };
    }
    if (frame.role !== authorRole) {
      return { ok: false, code: "invalid_signature", reason: "Peer attempted to join a role assigned to another peer" };
    }
    if (frame.payoutAddress !== undefined) {
      const payoutCheck = validateEscrowPayoutAddress(frame.payoutAddress, current.network);
      if (!payoutCheck.ok) return payoutCheck;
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
      xonly: frame.xonly,
      roleBindSig: frame.roleBindSig,
      ...(frame.payoutAddress && { payoutAddress: frame.payoutAddress }),
    };

    const allKeysPresent = Boolean(
      nextRoles.buyer.xonly && nextRoles.seller.xonly && nextRoles.arbitrator.xonly,
    );
    let recomputedAddress = current.recomputedAddress;
    let unsignedContractDigestHex = current.unsignedContractDigestHex;
    if (allKeysPresent) {
      let built;
      try {
        built = buildPlsUnsignedContract({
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
        });
      } catch (err) {
        if (err instanceof PlsEscrowError) return { ok: false, code: err.code, reason: err.message };
        return { ok: false, code: "invalid_pubkey", reason: "Failed to derive Taproot contract" };
      }
      recomputedAddress = built.derived.address;
      unsignedContractDigestHex = built.digestHex;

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
        nextRoles.arbitrator.contractSig,
    );
    return {
      ok: true,
      state: {
        ...current,
        state: allSigned ? "joined" : "proposed",
        roles: nextRoles,
        ...(recomputedAddress && { recomputedAddress }),
        ...(unsignedContractDigestHex && { unsignedContractDigestHex }),
        updatedAt: Math.max(current.updatedAt, frame.ts),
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
        updatedAt: Math.max(current.updatedAt, frame.ts),
      },
    };
  }

  if (frame.op === "escrow.settled") {
    // Peer settlement claims never mark `settled` without `chain.settlement_verified`.
    return {
      ok: true,
      state: {
        ...current,
        peerClaimedTxid: frame.settlementTxid,
        updatedAt: Math.max(current.updatedAt, frame.ts),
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
    } else if (current.activeProposal?.intent === "dispute_award") {
      return {
        ok: false,
        code: "invalid_transition",
        reason: "Client spend proposal cannot overwrite an active arbitrator dispute_award",
      };
    }
    const derived = derivePlsEscrowTaproot({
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
    });
    const spendCheck = validateEscrowSpendPlan({
      derived,
      utxos: current.verifiedUtxos,
      outputs: frame.outputs,
      maxFeePercent: frame.maxFeePercent,
    });
    if (!spendCheck.ok) return spendCheck;
    if (spendCheck.feeSats !== frame.feeSats) {
      return { ok: false, code: "mismatched_outputs", reason: "Frame feeSats does not equal inputs minus outputs" };
    }

    return {
      ok: true,
      state: {
        ...current,
        state: current.state === "disputed" && frame.intent !== "dispute_award" ? "disputed" : "settling",
        activeProposal: frame,
        updatedAt: Math.max(current.updatedAt, frame.ts),
      },
    };
  }

  if (frame.op === "escrow.dispute") {
    if (
      current.state !== "funded_mempool" &&
      current.state !== "funded_confirmed" &&
      current.state !== "settling"
    ) {
      return { ok: false, code: "invalid_transition", reason: `Cannot open dispute in state ${current.state}` };
    }
    if (authorRole !== "buyer" && authorRole !== "seller") {
      return { ok: false, code: "invalid_transition", reason: "Only buyer or seller may open a dispute" };
    }
    if (frame.openedBy !== authorRole) {
      return { ok: false, code: "invalid_signature", reason: "openedBy does not match authenticated frame author" };
    }
    return {
      ok: true,
      state: {
        ...current,
        state: "disputed",
        dispute: frame,
        updatedAt: Math.max(current.updatedAt, frame.ts),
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

const PLS_MARKET_ID_RE = /^pls-[a-z0-9_-]{4,48}$/;
const HEX64_LOWER_RE = /^[0-9a-f]{64}$/;

// Reject NUL, C0/C1 control chars (except \n and \t when multiline is permitted), and Unicode bidi overrides.
function hasUnsafeMarketText(text: string, allowMultiline: boolean): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20) {
      if (allowMultiline && (c === 0x09 || c === 0x0a)) continue;
      return true;
    }
    if ((c >= 0x7f && c <= 0x9f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) {
      return true;
    }
  }
  return false;
}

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
    hasUnsafeMarketText(raw.title, false)
  ) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market title" };
  }
  if (
    typeof raw.summary !== "string" ||
    raw.summary.length > ESCROW_LIMITS.maxMarketSummaryChars ||
    hasUnsafeMarketText(raw.summary, false)
  ) {
    return { ok: false, code: "invalid_frame", reason: "Invalid pls-market summary" };
  }
  if (
    typeof raw.description !== "string" ||
    raw.description.length > ESCROW_LIMITS.maxMarketDescriptionChars ||
    hasUnsafeMarketText(raw.description, true)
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
  if (typeof raw.createdAt !== "number" || !Number.isSafeInteger(raw.createdAt) || raw.createdAt < 0) {
    return { ok: false, code: "invalid_frame", reason: "createdAt must be a non-negative safe integer (Unix seconds)" };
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

/** Verifies schema bounds, optional `ghostlyPeer` z32 key, `authorXonly`, and BIP-340 signature on a `pls-market/1` listing. */
export function verifyPlsMarketListing(candidate: unknown): candidate is PlsMarketListingFrame {
  return validateSignedPlsMarketListing(candidate).ok;
}

/** Formats a verified `pls-market/1` listing as a fenced ```` ```pls-market ```` markdown block for chat/group messages. */
export function formatPlsMarketBlock(listing: PlsMarketListingFrame): string {
  const verified = validateSignedPlsMarketListing(listing);
  if (!verified.ok) {
    throw new PlsEscrowError(verified.code, verified.reason);
  }
  return `\`\`\`pls-market\n${JSON.stringify(verified.listing)}\n\`\`\``;
}

function extractPlsMarketFenceBodies(text: string): string[] | null {
  const blocks: string[] = [];
  const lines = text.split("\n");
  let inBlock = false;
  let bodyLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!inBlock) {
      if (line.trim() === "```pls-market") {
        inBlock = true;
        bodyLines = [];
      }
      continue;
    }
    const trimmedEnd = line.trimEnd();
    if (trimmedEnd.trimStart() === "```") {
      blocks.push(bodyLines.join("\n"));
      inBlock = false;
      bodyLines = [];
    } else if (trimmedEnd.endsWith("```")) {
      bodyLines.push(trimmedEnd.slice(0, -3));
      blocks.push(bodyLines.join("\n"));
      inBlock = false;
      bodyLines = [];
    } else {
      bodyLines.push(line);
    }
  }

  if (inBlock) return null;
  return blocks;
}

/** Extracts, parses, and cryptographically verifies a ```` ```pls-market ```` fenced listing block from chat or group text. */
export function parsePlsMarketBlock(
  text: string,
): { ok: true; listing: PlsMarketListingFrame } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (typeof text !== "string" || utf8Encode(text).length > ESCROW_LIMITS.maxFrameBytes) {
    return { ok: false, code: "invalid_frame", reason: "pls-market message is empty or exceeds 32 KiB limit" };
  }
  const bodies = extractPlsMarketFenceBodies(text);
  if (!bodies || bodies.length === 0) {
    return { ok: false, code: "invalid_frame", reason: "No ```pls-market fenced block found" };
  }
  if (bodies.length > 1) {
    return { ok: false, code: "invalid_frame", reason: "Multiple ```pls-market blocks in one message are rejected" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodies[0]!.trim());
  } catch {
    return { ok: false, code: "invalid_frame", reason: "Invalid JSON inside ```pls-market block" };
  }
  return validateSignedPlsMarketListing(parsed);
}

/**
 * Deduplicates signed `pls-market/1` listings (objects or ```` ```pls-market ```` message texts) by `${authorXonly}:${id}`,
 * keeping the newest `createdAt` (with `"closed"` beating `"active"` at equal timestamps so same-second closes win),
 * ignoring invalid/unsigned entries, and returning active listings newest-first.
 */
export function reducePlsMarketListings(listings: Iterable<unknown>): PlsMarketListingFrame[] {
  const byKey = new Map<string, PlsMarketListingFrame>();
  for (const entry of listings) {
    const res =
      typeof entry === "string" ? parsePlsMarketBlock(entry) : validateSignedPlsMarketListing(entry);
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
