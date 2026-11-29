import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import {
  bytesToHex as toHex,
  bytesToNumberBE,
  hexToBytes as fromHex,
  numberToBytesBE,
} from "@noble/curves/utils.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32m } from "@scure/base";
import { BITCOIN_NETWORKS, type BitcoinNetwork } from "./bitcoinAddress";
import {
  BitcoinAddressError,
  compactSize,
  decodeBitcoinAddress,
  decodeTx,
  encodeTx,
  hash160,
  txHash,
  u32,
  u64,
  varBytes,
  type BitcoinAddressInfo,
  type Tx,
  type TxOutput,
} from "./bitcoinScript";
import { decodeBolt11, type Bolt11Invoice } from "./bolt11";
import { bytesEqual, concatBytes, randomBytes, utf8Encode } from "./bytes";
import { isWalletNetwork, type WalletNetwork } from "./paymentIntent";
import { computeTapBranchHash, computeTapLeafHash } from "./plsEscrow";

/**
 * Non-custodial Cashu-to-Bitcoin Layer 1 withdrawal primitives (`v1.17`):
 * - Boltz API v2 Taproot Reverse Submarine Swap (`BTC` Lightning -> `BTC` On-Chain) secret generation,
 *   BOLT11 `paymentHash` + amount verification, BIP-327 MuSig2 internal-key derivation, Tapscript HTLC
 *   `swapTree` + `lockupAddress` verification, and script-path Taproot claim transaction builder/verifier.
 * - Cashu NUT-05 / NUT-30 `method: "onchain"` capability detection and melt quote/execution codecs.
 * - Fee, dust-floor, and safety-cap calculators across both NUT-05 on-chain melts and Boltz reverse swaps,
 *   with strict Testnet/Signet/Regtest vs Mainnet network isolation.
 */

export const TAPROOT_LEAF_VERSION = 0xc0;
const SIGHASH_DEFAULT = 0x00;

export const ALLOWED_ONCHAIN_DESTINATION_TYPES = [
  "p2tr",
  "p2wpkh",
  "p2wsh",
  "p2pkh",
  "p2sh",
] as const;

export type AllowedOnchainDestinationType = (typeof ALLOWED_ONCHAIN_DESTINATION_TYPES)[number];

export const CASHU_ONCHAIN_LIMITS = {
  /** Conservative dust floor in satoshis enforced across all L1 withdrawal outputs. */
  minDustSats: 546,
  /** 21,000,000 BTC in satoshis (safe IEEE-754 integer). */
  maxSats: 2_100_000_000_000_000,
  /** Highest consensus block-height `nLockTime` before `>= 500_000_000` is interpreted as Unix time. */
  maxBlockHeightLockTime: 499_999_999,
  /** Minimum block delta required between current chain tip and Boltz `timeoutBlockHeight`. */
  defaultMinTimeoutDeltaBlocks: 12,
  /** Minimum relay fee rate in sat/vB for L1 claim transactions. */
  defaultMinRelaySatPerVb: 1,
  /** Maximum miner fee share of lockup UTXO allowed by default on L1 claim transactions (20%). */
  defaultMaxClaimFeePercent: 20,
  /** Maximum combined fee share (Cashu + Boltz + miner) allowed by default on L1 withdrawals (25%). */
  defaultMaxTotalFeePercent: 25,
  /** Minimum remaining BOLT11 expiry window (seconds) required before melting Cashu proofs. */
  defaultMinInvoiceExpiryBufferSec: 60,
  /** Maximum BOLT11 hold-invoice lifetime (24 hours) accepted by default to prevent proof-lockup griefing. */
  defaultMaxInvoiceExpirySec: 86_400,
  /** Hard upper ceiling (7 days) on caller-overridden `maxExpirySec`. */
  maxAllowedInvoiceExpirySec: 604_800,
  /** Maximum serialized hex/JSON string size accepted by swap/quote parsers. */
  maxPayloadChars: 65_536,
  /** Maximum fee options accepted in a single NUT-30 `fee_options` response. */
  maxFeeOptions: 32,
} as const;

export type CashuOnchainSwapErrorCode =
  | "invalid_input"
  | "invalid_address"
  | "unsupported_address_type"
  | "network_mismatch"
  | "invalid_pubkey"
  | "duplicate_pubkey"
  | "invalid_tweak"
  | "invalid_preimage"
  | "preimage_mismatch"
  | "invalid_invoice"
  | "payment_hash_mismatch"
  | "invoice_amount_mismatch"
  | "invoice_expired"
  | "unexpected_swap_tree_leaf"
  | "invalid_swap_tree"
  | "invalid_timelock"
  | "timelock_too_close"
  | "lockup_address_mismatch"
  | "lockup_script_mismatch"
  | "underfunded_lockup"
  | "dust_amount"
  | "amount_below_minimum"
  | "amount_above_maximum"
  | "fee_below_relay_floor"
  | "fee_above_cap"
  | "invalid_tx_or_witness"
  | "invalid_signature"
  | "unsupported_onchain_melt"
  | "quote_amount_mismatch"
  | "destination_mismatch"
  | "invalid_quote";

export type CashuOnchainResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: CashuOnchainSwapErrorCode; reason: string };

const HEX_EVEN_RE = /^(?:[0-9a-fA-F]{2})+$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const HEX66_COMPRESSED_RE = /^0[23][0-9a-fA-F]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SEGWIT_HRP_BY_BITCOIN_NETWORK: Record<BitcoinNetwork, "bc" | "tb" | "bcrt"> = {
  bitcoin: "bc",
  signet: "tb",
  testnet: "tb",
  mutinynet: "tb",
  regtest: "bcrt",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKey(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

function isSafeSats(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= CASHU_ONCHAIN_LIMITS.maxSats
  );
}

function isPositiveSafeSats(value: unknown): value is number {
  return isSafeSats(value) && value > 0;
}

/** Zeroizes a secret buffer (`preimage` or `claimSecretKey`) in-place once no longer needed. */
export function zeroizeSwapSecret(secret: Uint8Array | null | undefined): void {
  if (secret instanceof Uint8Array) {
    secret.fill(0);
  }
}

/** Maps a `BitcoinNetwork` to Ghostly's `WalletNetwork` (`"mainnet"` vs `"testnet"`). */
export function walletModeForBitcoinNetwork(network: BitcoinNetwork): WalletNetwork {
  return network === "bitcoin" ? "mainnet" : "testnet";
}

function parseBytes32(
  input: unknown,
  errorCode: CashuOnchainSwapErrorCode,
  label: string,
): CashuOnchainResult<{ bytes: Uint8Array; hex: string }> {
  if (input instanceof Uint8Array) {
    if (input.length !== 32) {
      return { ok: false, code: errorCode, reason: `${label} must be exactly 32 bytes` };
    }
    const copy = new Uint8Array(input);
    return { ok: true, bytes: copy, hex: toHex(copy) };
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!HEX64_RE.test(trimmed)) {
      return { ok: false, code: errorCode, reason: `${label} must be 64 hex characters` };
    }
    const lower = trimmed.toLowerCase();
    return { ok: true, bytes: fromHex(lower), hex: lower };
  }
  return { ok: false, code: errorCode, reason: `${label} must be a 32-byte Uint8Array or 64-char hex string` };
}

function parseCompressedPubkey33(
  input: unknown,
  label: string,
): CashuOnchainResult<{ compressed: Uint8Array; compressedHex: string; xonly: Uint8Array; xonlyHex: string }> {
  let raw: Uint8Array;
  if (input instanceof Uint8Array) {
    if (input.length !== 33 || (input[0] !== 0x02 && input[0] !== 0x03)) {
      return { ok: false, code: "invalid_pubkey", reason: `${label} must be a 33-byte compressed secp256k1 public key` };
    }
    raw = new Uint8Array(input);
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (!HEX66_COMPRESSED_RE.test(trimmed)) {
      return { ok: false, code: "invalid_pubkey", reason: `${label} must be 66-character compressed secp256k1 hex` };
    }
    raw = fromHex(trimmed.toLowerCase());
  } else {
    return { ok: false, code: "invalid_pubkey", reason: `${label} must be a 33-byte compressed public key` };
  }

  const hexLower = toHex(raw);
  try {
    const x = bytesToNumberBE(raw.subarray(1, 33));
    if (x <= 0n || x >= secp256k1.Point.Fp.ORDER) {
      return { ok: false, code: "invalid_pubkey", reason: `${label} x-coordinate out of field range` };
    }
    const pt = secp256k1.Point.fromHex(hexLower);
    if (pt.equals(secp256k1.Point.ZERO)) {
      return { ok: false, code: "invalid_pubkey", reason: `${label} cannot be point at infinity` };
    }
  } catch {
    return { ok: false, code: "invalid_pubkey", reason: `${label} is not a valid secp256k1 curve point` };
  }

  const xonly = raw.subarray(1, 33);
  return {
    ok: true,
    compressed: raw,
    compressedHex: hexLower,
    xonly,
    xonlyHex: toHex(xonly),
  };
}

function parseSecretKey32(
  input: unknown,
  label = "claimSecretKey",
): CashuOnchainResult<{ secretKey: Uint8Array; compressedPubkey: Uint8Array; xonlyPubkey: Uint8Array }> {
  const parsed = parseBytes32(input, "invalid_pubkey", label);
  if (!parsed.ok) return parsed;
  const scalar = bytesToNumberBE(parsed.bytes);
  if (scalar <= 0n || scalar >= secp256k1.Point.Fn.ORDER) {
    return { ok: false, code: "invalid_pubkey", reason: `${label} scalar is outside secp256k1 curve order` };
  }
  const compressedPubkey = secp256k1.getPublicKey(parsed.bytes, true);
  const xonlyPubkey = schnorr.getPublicKey(parsed.bytes);
  return { ok: true, secretKey: parsed.bytes, compressedPubkey, xonlyPubkey };
}

/** Minimal Bitcoin CScriptNum push encoding (matches `bitcoin::script::Builder::push_int` and `@scure/btc-signer`). */
export function encodeBitcoinScriptIntPush(value: number): Uint8Array {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid Bitcoin script integer: ${String(value)}`);
  }
  if (value === 0) return Uint8Array.of(0x00);
  if (value === -1) return Uint8Array.of(0x4f);
  if (value >= 1 && value <= 16) return Uint8Array.of(0x50 + value);

  const negative = value < 0;
  let abs = Math.abs(value);
  const bytes: number[] = [];
  while (abs > 0) {
    bytes.push(abs & 0xff);
    abs = Math.floor(abs / 256);
  }
  if ((bytes[bytes.length - 1]! & 0x80) !== 0) {
    bytes.push(negative ? 0x80 : 0x00);
  } else if (negative) {
    bytes[bytes.length - 1]! |= 0x80;
  }
  return concatBytes(Uint8Array.of(bytes.length), Uint8Array.from(bytes));
}

function encodePushData(data: Uint8Array): Uint8Array {
  if (data.length > 75) {
    throw new Error(`Unexpected Tapscript push length: ${data.length}`);
  }
  return concatBytes(Uint8Array.of(data.length), data);
}

// ---- 1. Strict Network & Destination Address Validation ----

export interface ValidatedOnchainDestination {
  address: string;
  type: AllowedOnchainDestinationType;
  walletMode: WalletNetwork;
  bitcoinNetwork?: BitcoinNetwork;
  scriptPubKey: Uint8Array;
  scriptPubKeyHex: string;
  program: Uint8Array;
  witnessVersion?: number;
}

/**
 * Validates a Bitcoin Layer 1 withdrawal destination address:
 * - Allows ONLY standard `p2tr | p2wpkh | p2wsh | p2pkh | p2sh` scripts.
 * - Rejects `witness-unknown` (`v2..v16` and BIP-431 `P2A` `OP_1 <0x4e73>`).
 * - Enforces strict `testnet` vs `mainnet` isolation (plus SegWit `tb1` vs `bcrt1` match when `bitcoinNetwork` is given).
 */
export function validateCashuOnchainDestination(
  address: unknown,
  walletMode: WalletNetwork,
  bitcoinNetwork?: BitcoinNetwork,
): CashuOnchainResult<{ destination: ValidatedOnchainDestination }> {
  if (!isWalletNetwork(walletMode)) {
    return { ok: false, code: "invalid_input", reason: "walletMode must be \"mainnet\" or \"testnet\"" };
  }
  if (bitcoinNetwork !== undefined) {
    if (typeof bitcoinNetwork !== "string" || !BITCOIN_NETWORKS.includes(bitcoinNetwork)) {
      return { ok: false, code: "invalid_input", reason: "Unsupported Bitcoin network" };
    }
    if (walletModeForBitcoinNetwork(bitcoinNetwork) !== walletMode) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Bitcoin network "${bitcoinNetwork}" cannot be used while walletMode is "${walletMode}"`,
      };
    }
  }
  if (typeof address !== "string") {
    return { ok: false, code: "invalid_address", reason: "Bitcoin destination address must be a string" };
  }
  const trimmed = address.trim();
  if (trimmed.length < 14 || trimmed.length > 90) {
    return { ok: false, code: "invalid_address", reason: "Not a valid Bitcoin address" };
  }

  let decoded: BitcoinAddressInfo;
  try {
    decoded = decodeBitcoinAddress(trimmed, walletMode);
  } catch (err) {
    if (err instanceof BitcoinAddressError && /switch the wallets to (Testnet|Mainnet)/i.test(err.message)) {
      return { ok: false, code: "network_mismatch", reason: err.message };
    }
    return {
      ok: false,
      code: "invalid_address",
      reason: err instanceof Error ? err.message : "Invalid Bitcoin address",
    };
  }

  if (
    decoded.type === "witness-unknown" ||
    !(ALLOWED_ONCHAIN_DESTINATION_TYPES as readonly string[]).includes(decoded.type)
  ) {
    return {
      ok: false,
      code: "unsupported_address_type",
      reason: "Unsupported witness program (BIP-431 P2A and SegWit v2..v16 addresses cannot receive withdrawals)",
    };
  }

  if (bitcoinNetwork !== undefined && decoded.witnessVersion !== undefined) {
    const expectedHrp = SEGWIT_HRP_BY_BITCOIN_NETWORK[bitcoinNetwork];
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith(`${expectedHrp}1`)) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Address prefix does not match expected ${bitcoinNetwork} prefix (${expectedHrp}1...)`,
      };
    }
  }

  return {
    ok: true,
    destination: {
      address: trimmed,
      type: decoded.type as AllowedOnchainDestinationType,
      walletMode,
      ...(bitcoinNetwork !== undefined && { bitcoinNetwork }),
      scriptPubKey: decoded.scriptPubKey,
      scriptPubKeyHex: toHex(decoded.scriptPubKey),
      program: decoded.program,
      ...(decoded.witnessVersion !== undefined && { witnessVersion: decoded.witnessVersion }),
    },
  };
}

// ---- 2. Boltz v2 Preimage, Claim Keypair & BOLT11 Invoice Verification ----

export interface BoltzReverseSwapSecrets {
  preimage: Uint8Array;
  preimageHex: string;
  preimageHash: Uint8Array;
  preimageHashHex: string;
  /** `ripemd160(sha256(preimage))` == `OP_HASH160(preimage)` committed in `boltz-core`'s `claimLeaf`. */
  preimageHash160: Uint8Array;
  preimageHash160Hex: string;
  claimSecretKey: Uint8Array;
  /** 33-byte compressed secp256k1 public key sent in `POST /v2/swap/reverse` (`claimPublicKey`). */
  claimPublicKey: Uint8Array;
  claimPublicKeyHex: string;
  /** 32-byte BIP-340 x-only public key committed in `claimLeaf`. */
  claimXonlyPubkey: Uint8Array;
  claimXonlyPubkeyHex: string;
}

/**
 * Generates (or validates caller-supplied) 32-byte CSPRNG `preimage` and secp256k1 `claimSecretKey`
 * for a non-custodial Boltz v2 Reverse Submarine Swap.
 */
export function generateBoltzReverseSwapSecrets(options?: {
  preimage?: Uint8Array | string;
  claimSecretKey?: Uint8Array | string;
}): CashuOnchainResult<{ secrets: BoltzReverseSwapSecrets }> {
  if (options !== undefined && (!isPlainObject(options) || hasForbiddenKey(options))) {
    return { ok: false, code: "invalid_input", reason: "Invalid secret generation options" };
  }

  let preimage: Uint8Array;
  if (options?.preimage !== undefined) {
    const parsedPre = parseBytes32(options.preimage, "invalid_preimage", "preimage");
    if (!parsedPre.ok) return parsedPre;
    preimage = parsedPre.bytes;
  } else {
    preimage = randomBytes(32);
  }

  let skInfo: { secretKey: Uint8Array; compressedPubkey: Uint8Array; xonlyPubkey: Uint8Array };
  if (options?.claimSecretKey !== undefined) {
    const parsedSk = parseSecretKey32(options.claimSecretKey, "claimSecretKey");
    if (!parsedSk.ok) return parsedSk;
    skInfo = parsedSk;
  } else {
    let generated: { secretKey: Uint8Array; compressedPubkey: Uint8Array; xonlyPubkey: Uint8Array } | null = null;
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = randomBytes(32);
      const res = parseSecretKey32(candidate, "claimSecretKey");
      if (res.ok) {
        generated = res;
        break;
      }
    }
    if (!generated) {
      return { ok: false, code: "invalid_pubkey", reason: "Failed to sample valid secp256k1 secret key" };
    }
    skInfo = generated;
  }

  const preimageHash = sha256(preimage);
  const preimageHash160 = ripemd160(preimageHash);
  return {
    ok: true,
    secrets: {
      preimage,
      preimageHex: toHex(preimage),
      preimageHash,
      preimageHashHex: toHex(preimageHash),
      preimageHash160,
      preimageHash160Hex: toHex(preimageHash160),
      claimSecretKey: skInfo.secretKey,
      claimPublicKey: skInfo.compressedPubkey,
      claimPublicKeyHex: toHex(skInfo.compressedPubkey),
      claimXonlyPubkey: skInfo.xonlyPubkey,
      claimXonlyPubkeyHex: toHex(skInfo.xonlyPubkey),
    },
  };
}

export interface VerifyBoltzReverseInvoiceParams {
  invoice: unknown;
  expectedPreimageHash: Uint8Array | string;
  expectedInvoiceAmountSats: number;
  walletMode: WalletNetwork;
  bitcoinNetwork?: BitcoinNetwork;
  /** Current Unix timestamp in seconds (defaults to `Math.floor(Date.now() / 1000)`). */
  nowSec?: number;
  /** Minimum remaining lifetime in seconds required on the BOLT11 invoice (defaults to `60`). */
  minExpiryBufferSec?: number;
  /** Maximum total BOLT11 lifetime (`expiresAt - createdAt`) allowed in seconds (defaults to `86_400`, max `604_800`). */
  maxExpirySec?: number;
  /** Explicit opt-in ONLY for fake-Lightning test mints (`testnut.cashu.space`) paying `lnbc` test invoices. */
  allowMainnetInvoiceInTestnet?: boolean;
}

/**
 * Verifies a Boltz Reverse Swap BOLT11 hold invoice BEFORE melting Cashu proofs:
 * - Rejects mixed-case Bech32 BOLT11 strings, `x`-tag overflows, and multi-day hold-invoice lockup griefing.
 * - Enforces exact `decoded.paymentHash === sha256(preimage)` (`payment_hash_mismatch` hard block).
 * - Enforces exact `decoded.amountMsat === BigInt(expectedInvoiceAmountSats) * 1000n` (`invoice_amount_mismatch`).
 * - Enforces `testnet` / `signet` / `regtest` vs `mainnet` network isolation and minimum remaining expiry buffer.
 */
export function verifyBoltzReverseSwapInvoice(
  params: VerifyBoltzReverseInvoiceParams,
): CashuOnchainResult<{ decodedInvoice: Bolt11Invoice; amountSats: number; paymentHashHex: string }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid invoice verification parameters" };
  }
  if (!isWalletNetwork(params.walletMode)) {
    return { ok: false, code: "invalid_input", reason: "walletMode must be \"mainnet\" or \"testnet\"" };
  }
  if (params.bitcoinNetwork !== undefined) {
    if (typeof params.bitcoinNetwork !== "string" || !BITCOIN_NETWORKS.includes(params.bitcoinNetwork)) {
      return { ok: false, code: "invalid_input", reason: "Unsupported Bitcoin network" };
    }
    if (walletModeForBitcoinNetwork(params.bitcoinNetwork) !== params.walletMode) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Bitcoin network "${params.bitcoinNetwork}" cannot be used with walletMode "${params.walletMode}"`,
      };
    }
  }
  if (!isPositiveSafeSats(params.expectedInvoiceAmountSats)) {
    return { ok: false, code: "invalid_input", reason: "expectedInvoiceAmountSats must be a positive safe integer" };
  }
  const expectedHash = parseBytes32(params.expectedPreimageHash, "invalid_preimage", "expectedPreimageHash");
  if (!expectedHash.ok) return expectedHash;

  if (typeof params.invoice !== "string" || params.invoice.trim().length === 0 || params.invoice.length > 8192) {
    return { ok: false, code: "invalid_invoice", reason: "Invalid or missing BOLT11 invoice string" };
  }
  const rawBody = params.invoice.trim().replace(/^lightning:/i, "");
  if (rawBody.length === 0 || (rawBody !== rawBody.toLowerCase() && rawBody !== rawBody.toUpperCase())) {
    return { ok: false, code: "invalid_invoice", reason: "Mixed-case BOLT11 invoice is invalid per BIP-173" };
  }

  const decoded = decodeBolt11(params.invoice);
  if (!decoded) {
    return { ok: false, code: "invalid_invoice", reason: "Malformed BOLT11 invoice or invalid checksum" };
  }
  if (!decoded.paymentHash || !HEX64_RE.test(decoded.paymentHash)) {
    return { ok: false, code: "payment_hash_mismatch", reason: "BOLT11 invoice is missing a 32-byte payment hash" };
  }
  if (decoded.paymentHash.toLowerCase() !== expectedHash.hex) {
    return {
      ok: false,
      code: "payment_hash_mismatch",
      reason: `BOLT11 paymentHash (${decoded.paymentHash}) does not match sha256(preimage) (${expectedHash.hex})`,
    };
  }

  if (decoded.amountMsat === null || decoded.amountSat === null) {
    return { ok: false, code: "invoice_amount_mismatch", reason: "Boltz reverse swap invoice cannot be amountless" };
  }
  const expectedMsat = BigInt(params.expectedInvoiceAmountSats) * 1000n;
  if (decoded.amountMsat !== expectedMsat) {
    return {
      ok: false,
      code: "invoice_amount_mismatch",
      reason: `BOLT11 invoice amount (${decoded.amountMsat.toString()} msat) does not match expected ${expectedMsat.toString()} msat`,
    };
  }

  if (params.walletMode === "mainnet") {
    if (decoded.network !== "bitcoin") {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Mainnet Cashu wallet cannot pay a ${decoded.network} Lightning invoice`,
      };
    }
  } else {
    if (decoded.network === "bitcoin" && params.allowMainnetInvoiceInTestnet !== true) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: "Testnet Cashu wallet cannot pay a Mainnet (lnbc) Lightning invoice",
      };
    }
    if (params.bitcoinNetwork === "regtest" && decoded.network !== "regtest") {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Regtest swap requires an lnbcrt invoice (got ${decoded.network})`,
      };
    }
    if (
      (params.bitcoinNetwork === "signet" ||
        params.bitcoinNetwork === "mutinynet" ||
        params.bitcoinNetwork === "testnet") &&
      decoded.network === "regtest"
    ) {
      return {
        ok: false,
        code: "network_mismatch",
        reason: `Cannot pay a regtest (lnbcrt) invoice on ${params.bitcoinNetwork}`,
      };
    }
  }

  const maxExpirySec = params.maxExpirySec ?? CASHU_ONCHAIN_LIMITS.defaultMaxInvoiceExpirySec;
  if (
    typeof maxExpirySec !== "number" ||
    !Number.isSafeInteger(maxExpirySec) ||
    maxExpirySec <= 0 ||
    maxExpirySec > CASHU_ONCHAIN_LIMITS.maxAllowedInvoiceExpirySec
  ) {
    return { ok: false, code: "invalid_input", reason: "Invalid maxExpirySec bound" };
  }
  if (
    !Number.isSafeInteger(decoded.createdAt) ||
    !Number.isSafeInteger(decoded.expiresAt) ||
    decoded.createdAt <= 0
  ) {
    return { ok: false, code: "invalid_invoice", reason: "BOLT11 timestamp or expiry overflows safe integer bounds" };
  }
  const lifetimeSec = decoded.expiresAt - decoded.createdAt;
  if (lifetimeSec <= 0 || lifetimeSec > maxExpirySec) {
    return {
      ok: false,
      code: "invalid_invoice",
      reason: `BOLT11 expiry duration (${lifetimeSec}s) is outside allowed range 1..${maxExpirySec}s`,
    };
  }

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const bufferSec = params.minExpiryBufferSec ?? CASHU_ONCHAIN_LIMITS.defaultMinInvoiceExpiryBufferSec;
  if (
    typeof nowSec !== "number" ||
    !Number.isFinite(nowSec) ||
    typeof bufferSec !== "number" ||
    !Number.isFinite(bufferSec) ||
    bufferSec < 0
  ) {
    return { ok: false, code: "invalid_input", reason: "Invalid invoice clock bounds" };
  }
  if (decoded.expiresAt <= nowSec + bufferSec) {
    return {
      ok: false,
      code: "invoice_expired",
      reason: `BOLT11 invoice expires too soon (expiresAt ${decoded.expiresAt} <= ${Math.floor(nowSec + bufferSec)})`,
    };
  }

  return {
    ok: true,
    decodedInvoice: decoded,
    amountSats: params.expectedInvoiceAmountSats,
    paymentHashHex: expectedHash.hex,
  };
}

// ---- 3. BIP-327 MuSig2 Key Aggregation & Boltz v2 Taproot Swap Tree Verification ----

export interface Bip327KeyAggResult {
  /** 32-byte x-only aggregate public key (`bytes_from_int(x(Q))`). */
  aggPubkeyXonly: Uint8Array;
  aggPubkeyXonlyHex: string;
  /** Parity (`0` even, `1` odd) of the aggregate point `Q`'s Y coordinate. */
  parity: 0 | 1;
}

/**
 * Pure BIP-327 `KeyAgg` + sequential plain/x-only `apply_tweak` over 33-byte compressed secp256k1 public keys.
 * Note: In Boltz v2 swaps, Boltz's server public key ALWAYS comes first: `[refundPublicKey, claimPublicKey]`.
 */
export function aggregateBoltzMusigPubkeys(
  pubkeys: readonly (Uint8Array | string)[],
  tweaks?: readonly (Uint8Array | string)[],
  isXonly?: readonly boolean[],
): CashuOnchainResult<{ keyAgg: Bip327KeyAggResult }> {
  if (!Array.isArray(pubkeys) || pubkeys.length < 2 || pubkeys.length > 32) {
    return { ok: false, code: "invalid_pubkey", reason: "MuSig2 KeyAgg requires at least 2 public keys" };
  }
  const parsedKeys: { compressed: Uint8Array; point: ReturnType<typeof secp256k1.Point.fromHex> }[] = [];
  for (let i = 0; i < pubkeys.length; i++) {
    if (!(i in pubkeys)) {
      return { ok: false, code: "invalid_pubkey", reason: "Sparse publicKeys array in MuSig2 KeyAgg" };
    }
    const pkRes = parseCompressedPubkey33(pubkeys[i], `publicKeys[${i}]`);
    if (!pkRes.ok) return pkRes;
    parsedKeys.push({
      compressed: pkRes.compressed,
      point: secp256k1.Point.fromHex(pkRes.compressedHex),
    });
  }

  const n = secp256k1.Point.Fn.ORDER;
  const listHash = schnorr.utils.taggedHash(
    "KeyAgg list",
    concatBytes(...parsedKeys.map((k) => k.compressed)),
  );
  const pk0 = parsedKeys[0]!.compressed;
  let pk2: Uint8Array | undefined;
  for (let i = 1; i < parsedKeys.length; i++) {
    if (!bytesEqual(parsedKeys[i]!.compressed, pk0)) {
      pk2 = parsedKeys[i]!.compressed;
      break;
    }
  }

  let Q = secp256k1.Point.ZERO;
  for (const item of parsedKeys) {
    const coeff =
      pk2 !== undefined && bytesEqual(item.compressed, pk2)
        ? 1n
        : bytesToNumberBE(schnorr.utils.taggedHash("KeyAgg coefficient", concatBytes(listHash, item.compressed))) % n;
    if (coeff !== 0n) {
      const term = coeff === 1n ? item.point : item.point.multiply(coeff);
      Q = Q.add(term);
    }
  }
  if (Q.equals(secp256k1.Point.ZERO)) {
    return { ok: false, code: "invalid_pubkey", reason: "Aggregated MuSig2 public key is point at infinity" };
  }

  if (tweaks !== undefined) {
    if (!Array.isArray(tweaks) || !Array.isArray(isXonly) || tweaks.length !== isXonly.length || tweaks.length > 16) {
      return { ok: false, code: "invalid_tweak", reason: "tweaks and isXonly must be arrays of equal length" };
    }
    for (let i = 0; i < tweaks.length; i++) {
      if (!(i in tweaks) || !(i in isXonly) || typeof isXonly[i] !== "boolean") {
        return { ok: false, code: "invalid_tweak", reason: `Invalid tweak entry at index ${i}` };
      }
      const parsedTweak = parseBytes32(tweaks[i], "invalid_tweak", `tweaks[${i}]`);
      if (!parsedTweak.ok) return parsedTweak;
      const t = bytesToNumberBE(parsedTweak.bytes);
      if (t >= n) {
        return { ok: false, code: "invalid_tweak", reason: `Tweak scalar at index ${i} exceeds secp256k1 order` };
      }
      if (isXonly[i] && (Q.y & 1n) === 1n) {
        Q = Q.negate();
      }
      if (t !== 0n) {
        Q = Q.add(secp256k1.Point.BASE.multiply(t));
      }
      if (Q.equals(secp256k1.Point.ZERO)) {
        return { ok: false, code: "invalid_tweak", reason: "Tweaked MuSig2 public key is point at infinity" };
      }
    }
  }

  const aggPubkeyXonly = numberToBytesBE(Q.x, 32);
  const parity: 0 | 1 = (Q.y & 1n) === 1n ? 1 : 0;
  return {
    ok: true,
    keyAgg: {
      aggPubkeyXonly,
      aggPubkeyXonlyHex: toHex(aggPubkeyXonly),
      parity,
    },
  };
}

export type BoltzClaimHashMode = "hash160" | "sha256";
export type BoltzRefundScriptMode = "boltz-v2-checksigverify" | "cltv-drop-checksig";

export interface BoltzSwapTreeWire {
  claimLeaf: { version: number; output: string };
  refundLeaf: { version: number; output: string };
}

export interface VerifiedBoltzTapLeaf {
  version: number;
  script: Uint8Array;
  scriptHex: string;
  leafHash: Uint8Array;
  leafHashHex: string;
}

export interface VerifiedBoltzReverseSwapTree {
  walletMode: WalletNetwork;
  bitcoinNetwork: BitcoinNetwork;
  claimHashMode: BoltzClaimHashMode;
  refundScriptMode: BoltzRefundScriptMode;
  preimageHash: Uint8Array;
  preimageHashHex: string;
  preimageHash160: Uint8Array;
  preimageHash160Hex: string;
  claimPublicKey: Uint8Array;
  claimPublicKeyHex: string;
  claimXonlyPubkey: Uint8Array;
  claimXonlyPubkeyHex: string;
  refundPublicKey: Uint8Array;
  refundPublicKeyHex: string;
  refundXonlyPubkey: Uint8Array;
  refundXonlyPubkeyHex: string;
  timeoutBlockHeight: number;
  internalPubkeyXonly: Uint8Array;
  internalPubkeyXonlyHex: string;
  claimLeaf: VerifiedBoltzTapLeaf;
  refundLeaf: VerifiedBoltzTapLeaf;
  merkleRoot: Uint8Array;
  merkleRootHex: string;
  outputPubkeyXonly: Uint8Array;
  outputPubkeyXonlyHex: string;
  outputParity: 0 | 1;
  scriptPubKey: Uint8Array;
  scriptPubKeyHex: string;
  lockupAddress: string;
  /** 65-byte BIP-341 Taproot script-path control block spending `claimLeaf`. */
  claimControlBlock: Uint8Array;
  claimControlBlockHex: string;
  swapTreeWire: BoltzSwapTreeWire;
}

/**
 * Encodes `claimLeaf` Tapscript:
 * - `"hash160"` (`boltz-core` `ReverseSwapTree.ts` standard):
 *   `OP_SIZE <32> OP_EQUALVERIFY OP_HASH160 <ripemd160(preimageHash)> OP_EQUALVERIFY <claimXonly> OP_CHECKSIG`
 * - `"sha256"` (32-byte SHA-256 variant):
 *   `OP_SIZE <32> OP_EQUALVERIFY OP_SHA256 <preimageHash> OP_EQUALVERIFY <claimXonly> OP_CHECKSIG`
 */
export function encodeBoltzReverseClaimLeafScript(
  preimageHash: Uint8Array,
  claimXonlyPubkey: Uint8Array,
  mode: BoltzClaimHashMode = "hash160",
): Uint8Array {
  if (!(preimageHash instanceof Uint8Array) || preimageHash.length !== 32) {
    throw new Error("preimageHash must be a 32-byte Uint8Array");
  }
  if (!(claimXonlyPubkey instanceof Uint8Array) || claimXonlyPubkey.length !== 32) {
    throw new Error("claimXonlyPubkey must be a 32-byte x-only Uint8Array");
  }
  if (mode === "sha256") {
    return concatBytes(
      Uint8Array.of(0x82), // OP_SIZE
      encodeBitcoinScriptIntPush(32),
      Uint8Array.of(0x88, 0xa8), // OP_EQUALVERIFY OP_SHA256
      encodePushData(preimageHash),
      Uint8Array.of(0x88), // OP_EQUALVERIFY
      encodePushData(claimXonlyPubkey),
      Uint8Array.of(0xac), // OP_CHECKSIG
    );
  }
  return concatBytes(
    Uint8Array.of(0x82), // OP_SIZE
    encodeBitcoinScriptIntPush(32),
    Uint8Array.of(0x88, 0xa9), // OP_EQUALVERIFY OP_HASH160
    encodePushData(ripemd160(preimageHash)),
    Uint8Array.of(0x88), // OP_EQUALVERIFY
    encodePushData(claimXonlyPubkey),
    Uint8Array.of(0xac), // OP_CHECKSIG
  );
}

/**
 * Encodes `refundLeaf` Tapscript:
 * - `"boltz-v2-checksigverify"` (`boltz-core` `SwapTree.ts` standard):
 *   `<refundXonly> OP_CHECKSIGVERIFY <timeoutBlockHeight> OP_CHECKLOCKTIMEVERIFY`
 * - `"cltv-drop-checksig"` (classic BIP-65 CLTV template):
 *   `<timeoutBlockHeight> OP_CHECKLOCKTIMEVERIFY OP_DROP <refundXonly> OP_CHECKSIG`
 */
export function encodeBoltzReverseRefundLeafScript(
  refundXonlyPubkey: Uint8Array,
  timeoutBlockHeight: number,
  mode: BoltzRefundScriptMode = "boltz-v2-checksigverify",
): Uint8Array {
  if (!(refundXonlyPubkey instanceof Uint8Array) || refundXonlyPubkey.length !== 32) {
    throw new Error("refundXonlyPubkey must be a 32-byte x-only Uint8Array");
  }
  if (
    !Number.isSafeInteger(timeoutBlockHeight) ||
    timeoutBlockHeight < 1 ||
    timeoutBlockHeight > CASHU_ONCHAIN_LIMITS.maxBlockHeightLockTime
  ) {
    throw new Error("timeoutBlockHeight must be an integer in 1..499_999_999");
  }
  if (mode === "cltv-drop-checksig") {
    return concatBytes(
      encodeBitcoinScriptIntPush(timeoutBlockHeight),
      Uint8Array.of(0xb1, 0x75), // OP_CHECKLOCKTIMEVERIFY OP_DROP
      encodePushData(refundXonlyPubkey),
      Uint8Array.of(0xac), // OP_CHECKSIG
    );
  }
  return concatBytes(
    encodePushData(refundXonlyPubkey),
    Uint8Array.of(0xad), // OP_CHECKSIGVERIFY
    encodeBitcoinScriptIntPush(timeoutBlockHeight),
    Uint8Array.of(0xb1), // OP_CHECKLOCKTIMEVERIFY
  );
}

export interface BuildBoltzReverseSwapTreeParams {
  preimageHash: Uint8Array | string;
  claimPublicKey: Uint8Array | string;
  refundPublicKey: Uint8Array | string;
  timeoutBlockHeight: number;
  bitcoinNetwork: BitcoinNetwork;
  claimHashMode?: BoltzClaimHashMode;
  refundScriptMode?: BoltzRefundScriptMode;
}

/** Deterministically constructs a Boltz v2 Taproot Reverse Swap tree, MuSig2 internal key, and `lockupAddress`. */
export function buildBoltzReverseSwapTree(
  params: BuildBoltzReverseSwapTreeParams,
): CashuOnchainResult<{ tree: VerifiedBoltzReverseSwapTree }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid swap tree build parameters" };
  }
  if (typeof params.bitcoinNetwork !== "string" || !BITCOIN_NETWORKS.includes(params.bitcoinNetwork)) {
    return { ok: false, code: "invalid_input", reason: "Unsupported Bitcoin network" };
  }
  const parsedHash = parseBytes32(params.preimageHash, "invalid_preimage", "preimageHash");
  if (!parsedHash.ok) return parsedHash;
  const claimPk = parseCompressedPubkey33(params.claimPublicKey, "claimPublicKey");
  if (!claimPk.ok) return claimPk;
  const refundPk = parseCompressedPubkey33(params.refundPublicKey, "refundPublicKey");
  if (!refundPk.ok) return refundPk;

  if (bytesEqual(claimPk.compressed, refundPk.compressed) || bytesEqual(claimPk.xonly, refundPk.xonly)) {
    return { ok: false, code: "duplicate_pubkey", reason: "claimPublicKey and refundPublicKey must be distinct" };
  }

  if (
    typeof params.timeoutBlockHeight !== "number" ||
    !Number.isSafeInteger(params.timeoutBlockHeight) ||
    params.timeoutBlockHeight < 1 ||
    params.timeoutBlockHeight > CASHU_ONCHAIN_LIMITS.maxBlockHeightLockTime
  ) {
    return {
      ok: false,
      code: "invalid_timelock",
      reason: "timeoutBlockHeight must be a consensus block height in 1..499_999_999",
    };
  }

  const claimHashMode: BoltzClaimHashMode = params.claimHashMode ?? "hash160";
  const refundScriptMode: BoltzRefundScriptMode = params.refundScriptMode ?? "boltz-v2-checksigverify";
  if (claimHashMode !== "hash160" && claimHashMode !== "sha256") {
    return { ok: false, code: "invalid_input", reason: "Unsupported claimHashMode" };
  }
  if (refundScriptMode !== "boltz-v2-checksigverify" && refundScriptMode !== "cltv-drop-checksig") {
    return { ok: false, code: "invalid_input", reason: "Unsupported refundScriptMode" };
  }

  const claimScript = encodeBoltzReverseClaimLeafScript(parsedHash.bytes, claimPk.xonly, claimHashMode);
  const refundScript = encodeBoltzReverseRefundLeafScript(
    refundPk.xonly,
    params.timeoutBlockHeight,
    refundScriptMode,
  );
  const claimLeafHash = computeTapLeafHash(claimScript, TAPROOT_LEAF_VERSION);
  const refundLeafHash = computeTapLeafHash(refundScript, TAPROOT_LEAF_VERSION);
  const merkleRoot = computeTapBranchHash(claimLeafHash, refundLeafHash);

  // Boltz v2 MuSig2 key order: Boltz server (`refundPublicKey`) ALWAYS first, client (`claimPublicKey`) second.
  const untweakedAgg = aggregateBoltzMusigPubkeys([refundPk.compressed, claimPk.compressed]);
  if (!untweakedAgg.ok) return untweakedAgg;

  const internalPubkeyXonly = untweakedAgg.keyAgg.aggPubkeyXonly;
  const tapTweak = schnorr.utils.taggedHash("TapTweak", concatBytes(internalPubkeyXonly, merkleRoot));
  const tweakedAgg = aggregateBoltzMusigPubkeys(
    [refundPk.compressed, claimPk.compressed],
    [tapTweak],
    [true],
  );
  if (!tweakedAgg.ok) return tweakedAgg;

  const outputPubkeyXonly = tweakedAgg.keyAgg.aggPubkeyXonly;
  const outputParity = tweakedAgg.keyAgg.parity;
  const scriptPubKey = concatBytes(Uint8Array.of(0x51, 0x20), outputPubkeyXonly);
  const hrp = SEGWIT_HRP_BY_BITCOIN_NETWORK[params.bitcoinNetwork];
  const lockupAddress = bech32m.encode(hrp, [1, ...bech32m.toWords(outputPubkeyXonly)]);
  const claimControlBlock = concatBytes(
    Uint8Array.of(TAPROOT_LEAF_VERSION | outputParity),
    internalPubkeyXonly,
    refundLeafHash,
  );
  const preimageHash160 = ripemd160(parsedHash.bytes);

  return {
    ok: true,
    tree: {
      walletMode: walletModeForBitcoinNetwork(params.bitcoinNetwork),
      bitcoinNetwork: params.bitcoinNetwork,
      claimHashMode,
      refundScriptMode,
      preimageHash: parsedHash.bytes,
      preimageHashHex: parsedHash.hex,
      preimageHash160,
      preimageHash160Hex: toHex(preimageHash160),
      claimPublicKey: claimPk.compressed,
      claimPublicKeyHex: claimPk.compressedHex,
      claimXonlyPubkey: claimPk.xonly,
      claimXonlyPubkeyHex: claimPk.xonlyHex,
      refundPublicKey: refundPk.compressed,
      refundPublicKeyHex: refundPk.compressedHex,
      refundXonlyPubkey: refundPk.xonly,
      refundXonlyPubkeyHex: refundPk.xonlyHex,
      timeoutBlockHeight: params.timeoutBlockHeight,
      internalPubkeyXonly,
      internalPubkeyXonlyHex: toHex(internalPubkeyXonly),
      claimLeaf: {
        version: TAPROOT_LEAF_VERSION,
        script: claimScript,
        scriptHex: toHex(claimScript),
        leafHash: claimLeafHash,
        leafHashHex: toHex(claimLeafHash),
      },
      refundLeaf: {
        version: TAPROOT_LEAF_VERSION,
        script: refundScript,
        scriptHex: toHex(refundScript),
        leafHash: refundLeafHash,
        leafHashHex: toHex(refundLeafHash),
      },
      merkleRoot,
      merkleRootHex: toHex(merkleRoot),
      outputPubkeyXonly,
      outputPubkeyXonlyHex: toHex(outputPubkeyXonly),
      outputParity,
      scriptPubKey,
      scriptPubKeyHex: toHex(scriptPubKey),
      lockupAddress,
      claimControlBlock,
      claimControlBlockHex: toHex(claimControlBlock),
      swapTreeWire: {
        claimLeaf: { version: TAPROOT_LEAF_VERSION, output: toHex(claimScript) },
        refundLeaf: { version: TAPROOT_LEAF_VERSION, output: toHex(refundScript) },
      },
    },
  };
}

export interface VerifyBoltzReverseSwapTreeParams {
  swapTree: unknown;
  lockupAddress: unknown;
  refundPublicKey: Uint8Array | string;
  claimPublicKey: Uint8Array | string;
  expectedPreimageHash: Uint8Array | string;
  timeoutBlockHeight: unknown;
  bitcoinNetwork: BitcoinNetwork;
  walletMode?: WalletNetwork;
  currentBlockHeight?: number;
  minTimeoutDeltaBlocks?: number;
}

function parseWireTapLeaf(
  raw: unknown,
  label: string,
): CashuOnchainResult<{ version: number; script: Uint8Array }> {
  if (!isPlainObject(raw) || hasForbiddenKey(raw)) {
    return { ok: false, code: "invalid_swap_tree", reason: `${label} must be a plain object` };
  }
  for (const key of Object.keys(raw)) {
    if (key !== "version" && key !== "output") {
      return { ok: false, code: "unexpected_swap_tree_leaf", reason: `Unexpected field "${key}" in ${label}` };
    }
  }
  if (raw.version !== TAPROOT_LEAF_VERSION) {
    return {
      ok: false,
      code: "invalid_swap_tree",
      reason: `${label}.version must be ${TAPROOT_LEAF_VERSION} (0xc0)`,
    };
  }
  if (typeof raw.output !== "string" || raw.output.length === 0 || raw.output.length > 512 || !HEX_EVEN_RE.test(raw.output)) {
    return { ok: false, code: "invalid_swap_tree", reason: `${label}.output must be valid hex` };
  }
  return { ok: true, version: TAPROOT_LEAF_VERSION, script: fromHex(raw.output.toLowerCase()) };
}

/**
 * Independently verifies a Boltz API v2 `swapTree` and `lockupAddress` against our own `preimageHash`
 * and `claimPublicKey` BEFORE melting Cashu proofs:
 * - Rejects any extra leaves (`covenantClaimLeaf`, extra keys), non-0xc0 leaf versions, tampered preimage hashes,
 *   wrong `claimXonlyPubkey`, wrong `refundXonlyPubkey`, or `timeoutBlockHeight` too close to `currentBlockHeight`.
 * - Recomputes the BIP-327 MuSig2 `[refundPublicKey, claimPublicKey]` internal key + TapBranch Merkle root
 *   and enforces an exact byte-for-byte match against `lockupAddress` on `bitcoinNetwork`.
 */
export function verifyBoltzReverseSwapTree(
  params: VerifyBoltzReverseSwapTreeParams,
): CashuOnchainResult<{ tree: VerifiedBoltzReverseSwapTree }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid swap tree verification parameters" };
  }
  if (typeof params.bitcoinNetwork !== "string" || !BITCOIN_NETWORKS.includes(params.bitcoinNetwork)) {
    return { ok: false, code: "invalid_input", reason: "Unsupported Bitcoin network" };
  }
  const expectedWalletMode = walletModeForBitcoinNetwork(params.bitcoinNetwork);
  if (params.walletMode !== undefined && params.walletMode !== expectedWalletMode) {
    return {
      ok: false,
      code: "network_mismatch",
      reason: `Bitcoin network "${params.bitcoinNetwork}" cannot be used with walletMode "${params.walletMode}"`,
    };
  }

  if (
    typeof params.timeoutBlockHeight !== "number" ||
    !Number.isSafeInteger(params.timeoutBlockHeight) ||
    params.timeoutBlockHeight < 1 ||
    params.timeoutBlockHeight > CASHU_ONCHAIN_LIMITS.maxBlockHeightLockTime
  ) {
    return {
      ok: false,
      code: "invalid_timelock",
      reason: "timeoutBlockHeight must be a valid block height in 1..499_999_999",
    };
  }

  if (params.currentBlockHeight !== undefined) {
    if (
      typeof params.currentBlockHeight !== "number" ||
      !Number.isSafeInteger(params.currentBlockHeight) ||
      params.currentBlockHeight < 0
    ) {
      return { ok: false, code: "invalid_input", reason: "currentBlockHeight must be a non-negative integer" };
    }
    const minDelta = params.minTimeoutDeltaBlocks ?? CASHU_ONCHAIN_LIMITS.defaultMinTimeoutDeltaBlocks;
    if (typeof minDelta !== "number" || !Number.isSafeInteger(minDelta) || minDelta < 1) {
      return { ok: false, code: "invalid_input", reason: "minTimeoutDeltaBlocks must be a positive integer" };
    }
    if (params.timeoutBlockHeight - params.currentBlockHeight < minDelta) {
      return {
        ok: false,
        code: "timelock_too_close",
        reason: `Swap timeoutBlockHeight (${params.timeoutBlockHeight}) is within ${minDelta} blocks of current tip (${params.currentBlockHeight})`,
      };
    }
  }

  let rawTreeObj: unknown = params.swapTree;
  if (typeof rawTreeObj === "string") {
    if (rawTreeObj.length > CASHU_ONCHAIN_LIMITS.maxPayloadChars) {
      return { ok: false, code: "invalid_swap_tree", reason: "Serialized swapTree exceeds size limit" };
    }
    try {
      rawTreeObj = JSON.parse(rawTreeObj);
    } catch {
      return { ok: false, code: "invalid_swap_tree", reason: "swapTree is not valid JSON" };
    }
  }
  if (!isPlainObject(rawTreeObj) || hasForbiddenKey(rawTreeObj)) {
    return { ok: false, code: "invalid_swap_tree", reason: "swapTree must be a plain object with claimLeaf and refundLeaf" };
  }
  for (const key of Object.keys(rawTreeObj)) {
    if (key !== "claimLeaf" && key !== "refundLeaf") {
      return {
        ok: false,
        code: "unexpected_swap_tree_leaf",
        reason: `Unexpected leaf or property "${key}" in Bitcoin reverse swapTree`,
      };
    }
  }

  const wireClaim = parseWireTapLeaf(rawTreeObj.claimLeaf, "claimLeaf");
  if (!wireClaim.ok) return wireClaim;
  const wireRefund = parseWireTapLeaf(rawTreeObj.refundLeaf, "refundLeaf");
  if (!wireRefund.ok) return wireRefund;

  const parsedHash = parseBytes32(params.expectedPreimageHash, "invalid_preimage", "expectedPreimageHash");
  if (!parsedHash.ok) return parsedHash;
  const claimPk = parseCompressedPubkey33(params.claimPublicKey, "claimPublicKey");
  if (!claimPk.ok) return claimPk;
  const refundPk = parseCompressedPubkey33(params.refundPublicKey, "refundPublicKey");
  if (!refundPk.ok) return refundPk;

  const expectedClaimHash160 = encodeBoltzReverseClaimLeafScript(parsedHash.bytes, claimPk.xonly, "hash160");
  const expectedClaimSha256 = encodeBoltzReverseClaimLeafScript(parsedHash.bytes, claimPk.xonly, "sha256");
  let matchedClaimMode: BoltzClaimHashMode;
  if (bytesEqual(wireClaim.script, expectedClaimHash160)) {
    matchedClaimMode = "hash160";
  } else if (bytesEqual(wireClaim.script, expectedClaimSha256)) {
    matchedClaimMode = "sha256";
  } else {
    return {
      ok: false,
      code: "invalid_swap_tree",
      reason: "claimLeaf script does not match expected preimage hash and client claimXonlyPubkey",
    };
  }

  const expectedRefundBoltz = encodeBoltzReverseRefundLeafScript(
    refundPk.xonly,
    params.timeoutBlockHeight,
    "boltz-v2-checksigverify",
  );
  const expectedRefundCltvDrop = encodeBoltzReverseRefundLeafScript(
    refundPk.xonly,
    params.timeoutBlockHeight,
    "cltv-drop-checksig",
  );
  let matchedRefundMode: BoltzRefundScriptMode;
  if (bytesEqual(wireRefund.script, expectedRefundBoltz)) {
    matchedRefundMode = "boltz-v2-checksigverify";
  } else if (bytesEqual(wireRefund.script, expectedRefundCltvDrop)) {
    matchedRefundMode = "cltv-drop-checksig";
  } else {
    return {
      ok: false,
      code: "invalid_swap_tree",
      reason: "refundLeaf script does not match expected refundPublicKey and timeoutBlockHeight",
    };
  }

  const lockupDestRes = validateCashuOnchainDestination(
    params.lockupAddress,
    expectedWalletMode,
    params.bitcoinNetwork,
  );
  if (!lockupDestRes.ok) {
    return lockupDestRes.code === "network_mismatch"
      ? lockupDestRes
      : { ok: false, code: "lockup_address_mismatch", reason: lockupDestRes.reason };
  }
  if (lockupDestRes.destination.type !== "p2tr") {
    return {
      ok: false,
      code: "lockup_address_mismatch",
      reason: `Boltz v2 lockupAddress must be a P2TR Taproot address (got ${lockupDestRes.destination.type})`,
    };
  }

  const built = buildBoltzReverseSwapTree({
    preimageHash: parsedHash.bytes,
    claimPublicKey: claimPk.compressed,
    refundPublicKey: refundPk.compressed,
    timeoutBlockHeight: params.timeoutBlockHeight,
    bitcoinNetwork: params.bitcoinNetwork,
    claimHashMode: matchedClaimMode,
    refundScriptMode: matchedRefundMode,
  });
  if (!built.ok) return built;

  if (!bytesEqual(lockupDestRes.destination.scriptPubKey, built.tree.scriptPubKey)) {
    return {
      ok: false,
      code: "lockup_address_mismatch",
      reason: `Claimed lockupAddress (${lockupDestRes.destination.address}) does not match recomputed Taproot address (${built.tree.lockupAddress})`,
    };
  }

  return { ok: true, tree: built.tree };
}

// ---- 4. Boltz API v2 Pair & Created-Swap Codecs ----

export interface BoltzReversePairInfo {
  pairHash: string;
  minInvoiceSats: number;
  maxInvoiceSats: number;
  feePercentage: number;
  lockupMinerFeeSats: number;
  claimMinerFeeSats: number;
}

/** Safely parses `GET /v2/swap/reverse` (`raw.BTC.BTC` or direct pair entry) against hostile JSON. */
export function parseBoltzReversePairInfo(
  raw: unknown,
): CashuOnchainResult<{ pair: BoltzReversePairInfo }> {
  if (!isPlainObject(raw) || hasForbiddenKey(raw)) {
    return { ok: false, code: "invalid_input", reason: "Boltz reverse pair payload must be an object" };
  }
  let target: unknown = raw;
  if (isPlainObject(raw.BTC) && !hasForbiddenKey(raw.BTC) && isPlainObject(raw.BTC.BTC)) {
    target = raw.BTC.BTC;
  }
  if (!isPlainObject(target) || hasForbiddenKey(target)) {
    return { ok: false, code: "invalid_input", reason: "Missing BTC->BTC pair in Boltz reverse swap response" };
  }
  if (typeof target.hash !== "string" || !SAFE_ID_RE.test(target.hash)) {
    return { ok: false, code: "invalid_input", reason: "Invalid Boltz pair hash" };
  }
  if (!isPlainObject(target.limits) || hasForbiddenKey(target.limits)) {
    return { ok: false, code: "invalid_input", reason: "Missing Boltz pair limits" };
  }
  const minSats = target.limits.minimal;
  const maxSats = target.limits.maximal;
  if (!isPositiveSafeSats(minSats) || !isPositiveSafeSats(maxSats) || minSats > maxSats) {
    return { ok: false, code: "invalid_input", reason: "Invalid Boltz pair minimal/maximal limits" };
  }
  if (!isPlainObject(target.fees) || hasForbiddenKey(target.fees)) {
    return { ok: false, code: "invalid_input", reason: "Missing Boltz pair fees" };
  }
  const pct = target.fees.percentage;
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct >= 100) {
    return { ok: false, code: "invalid_input", reason: "Invalid Boltz fee percentage" };
  }
  if (!isPlainObject(target.fees.minerFees) || hasForbiddenKey(target.fees.minerFees)) {
    return { ok: false, code: "invalid_input", reason: "Missing Boltz reverse minerFees" };
  }
  const lockupFee = target.fees.minerFees.lockup;
  const claimFee = target.fees.minerFees.claim;
  if (!isSafeSats(lockupFee) || !isSafeSats(claimFee)) {
    return { ok: false, code: "invalid_input", reason: "Invalid Boltz lockup/claim miner fees" };
  }

  return {
    ok: true,
    pair: {
      pairHash: target.hash,
      minInvoiceSats: minSats,
      maxInvoiceSats: maxSats,
      feePercentage: pct,
      lockupMinerFeeSats: lockupFee,
      claimMinerFeeSats: claimFee,
    },
  };
}

export interface BoltzReverseSwapCreateRequestWire {
  from: "BTC";
  to: "BTC";
  invoiceAmount: number;
  preimageHash: string;
  claimPublicKey: string;
  pairHash?: string;
  referralId?: string;
}

/** Validates and constructs the `POST /v2/swap/reverse` request body. */
export function buildBoltzReverseSwapRequest(params: {
  invoiceAmountSats: number;
  preimageHash: Uint8Array | string;
  claimPublicKey: Uint8Array | string;
  pairHash?: string;
  referralId?: string;
}): CashuOnchainResult<{ body: BoltzReverseSwapCreateRequestWire }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid reverse swap request parameters" };
  }
  if (!isPositiveSafeSats(params.invoiceAmountSats) || params.invoiceAmountSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return { ok: false, code: "dust_amount", reason: "invoiceAmountSats is below dust floor" };
  }
  const hashRes = parseBytes32(params.preimageHash, "invalid_preimage", "preimageHash");
  if (!hashRes.ok) return hashRes;
  const pkRes = parseCompressedPubkey33(params.claimPublicKey, "claimPublicKey");
  if (!pkRes.ok) return pkRes;
  if (params.pairHash !== undefined && (typeof params.pairHash !== "string" || !SAFE_ID_RE.test(params.pairHash))) {
    return { ok: false, code: "invalid_input", reason: "Invalid pairHash" };
  }
  if (params.referralId !== undefined && (typeof params.referralId !== "string" || !SAFE_ID_RE.test(params.referralId))) {
    return { ok: false, code: "invalid_input", reason: "Invalid referralId" };
  }

  return {
    ok: true,
    body: {
      from: "BTC",
      to: "BTC",
      invoiceAmount: params.invoiceAmountSats,
      preimageHash: hashRes.hex,
      claimPublicKey: pkRes.compressedHex,
      ...(params.pairHash !== undefined && { pairHash: params.pairHash }),
      ...(params.referralId !== undefined && { referralId: params.referralId }),
    },
  };
}

export interface VerifiedBoltzReverseSwap {
  id: string;
  invoice: string;
  decodedInvoice: Bolt11Invoice;
  invoiceAmountSats: number;
  onchainAmountSats: number;
  timeoutBlockHeight: number;
  lockupAddress: string;
  refundPublicKeyHex: string;
  tree: VerifiedBoltzReverseSwapTree;
}

/**
 * Full MITM-proof validator for `POST /v2/swap/reverse` JSON responses:
 * Verifies BOLT11 `paymentHash === sha256(preimage)`, exact `invoiceAmountSats`, minimum expected `onchainAmount`,
 * `timeoutBlockHeight` safety delta, Tapscript `swapTree`, and BIP-327 MuSig2 `lockupAddress`.
 */
export function verifyBoltzReverseSwapResponse(params: {
  response: unknown;
  expectedPreimageHash: Uint8Array | string;
  claimPublicKey: Uint8Array | string;
  expectedInvoiceAmountSats: number;
  expectedMinOnchainAmountSats?: number;
  bitcoinNetwork: BitcoinNetwork;
  walletMode?: WalletNetwork;
  currentBlockHeight?: number;
  minTimeoutDeltaBlocks?: number;
  nowSec?: number;
  minInvoiceExpiryBufferSec?: number;
  maxInvoiceExpirySec?: number;
  allowMainnetInvoiceInTestnet?: boolean;
}): CashuOnchainResult<{ swap: VerifiedBoltzReverseSwap }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid reverse swap verification parameters" };
  }
  if (typeof params.bitcoinNetwork !== "string" || !BITCOIN_NETWORKS.includes(params.bitcoinNetwork)) {
    return { ok: false, code: "invalid_input", reason: "Unsupported Bitcoin network" };
  }
  const walletMode = params.walletMode ?? walletModeForBitcoinNetwork(params.bitcoinNetwork);
  if (walletMode !== walletModeForBitcoinNetwork(params.bitcoinNetwork)) {
    return { ok: false, code: "network_mismatch", reason: "walletMode does not match bitcoinNetwork" };
  }

  let raw = params.response;
  if (typeof raw === "string") {
    if (raw.length > CASHU_ONCHAIN_LIMITS.maxPayloadChars) {
      return { ok: false, code: "invalid_input", reason: "Boltz response exceeds maximum size" };
    }
    try {
      raw = JSON.parse(raw);
    } catch {
      return { ok: false, code: "invalid_input", reason: "Boltz response is not valid JSON" };
    }
  }
  if (!isPlainObject(raw) || hasForbiddenKey(raw)) {
    return { ok: false, code: "invalid_input", reason: "Boltz reverse swap response must be a plain object" };
  }
  if (typeof raw.id !== "string" || !SAFE_ID_RE.test(raw.id)) {
    return { ok: false, code: "invalid_input", reason: "Invalid Boltz swap id" };
  }
  if (!isPositiveSafeSats(params.expectedInvoiceAmountSats)) {
    return { ok: false, code: "invalid_input", reason: "expectedInvoiceAmountSats must be a positive safe integer" };
  }
  if (
    params.expectedMinOnchainAmountSats !== undefined &&
    !isPositiveSafeSats(params.expectedMinOnchainAmountSats)
  ) {
    return { ok: false, code: "invalid_input", reason: "expectedMinOnchainAmountSats must be a positive safe integer" };
  }
  if (!isPositiveSafeSats(raw.onchainAmount)) {
    return { ok: false, code: "invalid_input", reason: "Invalid onchainAmount in Boltz response" };
  }
  if (raw.onchainAmount < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return { ok: false, code: "dust_amount", reason: `Boltz onchainAmount (${raw.onchainAmount}) is below 546-sat dust floor` };
  }
  if (raw.onchainAmount > params.expectedInvoiceAmountSats) {
    return {
      ok: false,
      code: "invoice_amount_mismatch",
      reason: "Boltz onchainAmount cannot exceed invoiceAmountSats",
    };
  }
  if (
    params.expectedMinOnchainAmountSats !== undefined &&
    raw.onchainAmount < params.expectedMinOnchainAmountSats
  ) {
    return {
      ok: false,
      code: "underfunded_lockup",
      reason: `Boltz quoted onchainAmount (${raw.onchainAmount}) below expected minimum (${params.expectedMinOnchainAmountSats})`,
    };
  }
  if (typeof raw.refundPublicKey !== "string") {
    return { ok: false, code: "invalid_pubkey", reason: "Boltz v2 Taproot reverse swap response is missing refundPublicKey" };
  }

  const invCheck = verifyBoltzReverseSwapInvoice({
    invoice: raw.invoice,
    expectedPreimageHash: params.expectedPreimageHash,
    expectedInvoiceAmountSats: params.expectedInvoiceAmountSats,
    walletMode,
    bitcoinNetwork: params.bitcoinNetwork,
    nowSec: params.nowSec,
    minExpiryBufferSec: params.minInvoiceExpiryBufferSec,
    maxExpirySec: params.maxInvoiceExpirySec,
    allowMainnetInvoiceInTestnet: params.allowMainnetInvoiceInTestnet,
  });
  if (!invCheck.ok) return invCheck;

  const treeCheck = verifyBoltzReverseSwapTree({
    swapTree: raw.swapTree,
    lockupAddress: raw.lockupAddress,
    refundPublicKey: raw.refundPublicKey,
    claimPublicKey: params.claimPublicKey,
    expectedPreimageHash: params.expectedPreimageHash,
    timeoutBlockHeight: raw.timeoutBlockHeight,
    bitcoinNetwork: params.bitcoinNetwork,
    walletMode,
    currentBlockHeight: params.currentBlockHeight,
    minTimeoutDeltaBlocks: params.minTimeoutDeltaBlocks,
  });
  if (!treeCheck.ok) return treeCheck;

  return {
    ok: true,
    swap: {
      id: raw.id,
      invoice: invCheck.decodedInvoice.invoice,
      decodedInvoice: invCheck.decodedInvoice,
      invoiceAmountSats: params.expectedInvoiceAmountSats,
      onchainAmountSats: raw.onchainAmount,
      timeoutBlockHeight: treeCheck.tree.timeoutBlockHeight,
      lockupAddress: treeCheck.tree.lockupAddress,
      refundPublicKeyHex: treeCheck.tree.refundPublicKeyHex,
      tree: treeCheck.tree,
    },
  };
}

// ---- 5. Script-Path Taproot Claim Transaction Builder & Verifier ----

export interface BoltzLockupUtxo {
  txid: string;
  vout: number;
  amountSats: number;
  scriptPubKeyHex?: string;
}

export interface BuiltBoltzReverseClaimTx {
  tx: Tx;
  txHex: string;
  txid: string;
  weight: number;
  vsize: number;
  feeSats: number;
  effectiveFeeRateSatPerVb: number;
  payoutSats: number;
  destinationAddress: string;
  destinationScriptPubKeyHex: string;
}

function computeTapscriptSighashSingle(
  tx: Tx,
  prevouts: readonly TxOutput[],
  inputIndex: number,
  leafHash: Uint8Array,
): Uint8Array {
  const shaPrevouts = sha256(concatBytes(...tx.inputs.map((i) => concatBytes(i.txid, u32(i.vout)))));
  const shaAmounts = sha256(concatBytes(...prevouts.map((o) => u64(o.value))));
  const shaScriptPubKeys = sha256(concatBytes(...prevouts.map((o) => varBytes(o.script))));
  const shaSequences = sha256(concatBytes(...tx.inputs.map((i) => u32(i.sequence))));
  const shaOutputs = sha256(
    concatBytes(...tx.outputs.map((o) => concatBytes(u64(o.value), varBytes(o.script)))),
  );

  return schnorr.utils.taggedHash(
    "TapSighash",
    concatBytes(
      Uint8Array.of(0x00, SIGHASH_DEFAULT),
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

/** Exact SegWit v1 virtual size (`Math.ceil(weight / 4)`) for a 1-in, 1-out Boltz Reverse Swap script-path claim tx. */
export function estimateBoltzReverseClaimVsize(
  destinationScriptLength: number,
  claimScriptLength = 61,
): number {
  const baseBytes = 60 + destinationScriptLength;
  const witnessBytes =
    2 + // segwit marker + flag
    1 + // witness stack count (4)
    1 + 64 + // schnorr signature (SIGHASH_DEFAULT)
    compactSize(32).length + 32 + // 32-byte preimage
    compactSize(claimScriptLength).length + claimScriptLength + // claimLeaf script
    compactSize(65).length + 65; // 65-byte controlBlock
  const weight = baseBytes * 4 + witnessBytes;
  return Math.ceil(weight / 4);
}

export interface BuildBoltzReverseClaimTxParams {
  verifiedTree: VerifiedBoltzReverseSwapTree;
  utxo: BoltzLockupUtxo;
  preimage: Uint8Array | string;
  claimSecretKey: Uint8Array | string;
  destinationAddress: string;
  /** Target miner fee rate in sat/vB (mutually optional with `feeSats`; defaults to `2` sat/vB if neither is set). */
  feeRateSatPerVb?: number;
  /** Explicit miner fee in satoshis (takes precedence over `feeRateSatPerVb` when provided). */
  feeSats?: number;
  /** Minimum relay fee rate floor in sat/vB (defaults to `1`). */
  minRelaySatPerVb?: number;
  /** Maximum miner fee in satoshis. */
  maxFeeSats?: number;
  /** Maximum miner fee percentage of `utxo.amountSats` (defaults to `20`). */
  maxFeePercent?: number;
  /** Optional minimum expected lockup UTXO amount (refuses underfunded lockups). */
  expectedOnchainAmountSats?: number;
  /** Optional anti-fee-sniping block height `nLockTime` (`0` by default). */
  currentBlockHeight?: number;
  /** Signal BIP-125 RBF (`0xfffffffd`) so stuck claim txs can be fee-bumped before `timeoutBlockHeight` (default `true`). */
  enableRbf?: boolean;
}

/**
 * Constructs, BIP-341 `TapSighash` (`SIGHASH_DEFAULT`) signs, consensus-verifies, and serializes a raw
 * SegWit v1 script-path claim transaction sweeping a Boltz v2 Reverse Swap lockup UTXO to `destinationAddress`.
 */
export function buildBoltzReverseClaimTx(
  params: BuildBoltzReverseClaimTxParams,
): CashuOnchainResult<{ claim: BuiltBoltzReverseClaimTx }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid claim transaction parameters" };
  }
  const tree = params.verifiedTree;
  if (
    !tree ||
    typeof tree !== "object" ||
    !(tree.scriptPubKey instanceof Uint8Array) ||
    !(tree.claimLeaf?.script instanceof Uint8Array) ||
    !(tree.claimControlBlock instanceof Uint8Array) ||
    !(tree.preimageHash instanceof Uint8Array) ||
    !(tree.claimXonlyPubkey instanceof Uint8Array)
  ) {
    return { ok: false, code: "invalid_swap_tree", reason: "Invalid verifiedTree object" };
  }

  const { utxo } = params;
  if (!isPlainObject(utxo as unknown) || hasForbiddenKey(utxo as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid lockup UTXO object" };
  }
  if (typeof utxo.txid !== "string" || !HEX64_RE.test(utxo.txid)) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Lockup UTXO txid must be 64 hex characters" };
  }
  if (
    typeof utxo.vout !== "number" ||
    !Number.isSafeInteger(utxo.vout) ||
    utxo.vout < 0 ||
    utxo.vout > 0xffffffff
  ) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Lockup UTXO vout out of range" };
  }
  if (!isPositiveSafeSats(utxo.amountSats) || utxo.amountSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return { ok: false, code: "dust_amount", reason: "Lockup UTXO amountSats is below dust floor" };
  }
  if (
    params.expectedOnchainAmountSats !== undefined &&
    utxo.amountSats < params.expectedOnchainAmountSats
  ) {
    return {
      ok: false,
      code: "underfunded_lockup",
      reason: `Lockup UTXO (${utxo.amountSats} sats) is below expected ${params.expectedOnchainAmountSats} sats`,
    };
  }
  if (utxo.scriptPubKeyHex !== undefined) {
    if (
      typeof utxo.scriptPubKeyHex !== "string" ||
      utxo.scriptPubKeyHex.trim().toLowerCase() !== tree.scriptPubKeyHex
    ) {
      return {
        ok: false,
        code: "lockup_script_mismatch",
        reason: "Lockup UTXO scriptPubKeyHex does not match verified Taproot lockup scriptPubKey",
      };
    }
  }

  const parsedPre = parseBytes32(params.preimage, "invalid_preimage", "preimage");
  if (!parsedPre.ok) return parsedPre;
  if (!bytesEqual(sha256(parsedPre.bytes), tree.preimageHash)) {
    return {
      ok: false,
      code: "preimage_mismatch",
      reason: "sha256(preimage) does not match verifiedTree.preimageHash",
    };
  }

  const parsedSk = parseSecretKey32(params.claimSecretKey, "claimSecretKey");
  if (!parsedSk.ok) return parsedSk;
  if (!bytesEqual(parsedSk.xonlyPubkey, tree.claimXonlyPubkey)) {
    return {
      ok: false,
      code: "invalid_pubkey",
      reason: "claimSecretKey does not match verifiedTree.claimXonlyPubkey",
    };
  }

  const destRes = validateCashuOnchainDestination(
    params.destinationAddress,
    tree.walletMode,
    tree.bitcoinNetwork,
  );
  if (!destRes.ok) return destRes;
  const dest = destRes.destination;

  const lockTime = params.currentBlockHeight ?? 0;
  if (
    typeof lockTime !== "number" ||
    !Number.isSafeInteger(lockTime) ||
    lockTime < 0 ||
    lockTime > CASHU_ONCHAIN_LIMITS.maxBlockHeightLockTime
  ) {
    return { ok: false, code: "invalid_timelock", reason: "Invalid anti-fee-sniping currentBlockHeight" };
  }
  if (lockTime >= tree.timeoutBlockHeight) {
    return {
      ok: false,
      code: "timelock_too_close",
      reason: `Claim nLockTime (${lockTime}) must be strictly below swap timeoutBlockHeight (${tree.timeoutBlockHeight})`,
    };
  }

  const minRelayRate = params.minRelaySatPerVb ?? CASHU_ONCHAIN_LIMITS.defaultMinRelaySatPerVb;
  if (typeof minRelayRate !== "number" || !Number.isFinite(minRelayRate) || minRelayRate <= 0) {
    return { ok: false, code: "invalid_input", reason: "Invalid minRelaySatPerVb" };
  }

  const estVsize = estimateBoltzReverseClaimVsize(dest.scriptPubKey.length, tree.claimLeaf.script.length);
  let feeSats: number;
  if (params.feeSats !== undefined) {
    if (!isPositiveSafeSats(params.feeSats)) {
      return { ok: false, code: "invalid_input", reason: "feeSats must be a positive safe integer" };
    }
    feeSats = params.feeSats;
  } else {
    const rate = params.feeRateSatPerVb ?? 2;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
      return { ok: false, code: "invalid_input", reason: "feeRateSatPerVb must be a positive number" };
    }
    if (rate < minRelayRate) {
      return {
        ok: false,
        code: "fee_below_relay_floor",
        reason: `feeRateSatPerVb (${rate}) is below minimum relay floor (${minRelayRate} sat/vB)`,
      };
    }
    feeSats = Math.ceil(estVsize * rate);
  }

  const minRelayFeeSats = Math.ceil(estVsize * minRelayRate);
  if (feeSats < minRelayFeeSats) {
    return {
      ok: false,
      code: "fee_below_relay_floor",
      reason: `Miner fee (${feeSats} sats) is below minimum relay fee (${minRelayFeeSats} sats for ${estVsize} vB)`,
    };
  }
  if (params.maxFeeSats !== undefined) {
    if (!isPositiveSafeSats(params.maxFeeSats)) {
      return { ok: false, code: "invalid_input", reason: "maxFeeSats must be a positive safe integer" };
    }
    if (feeSats > params.maxFeeSats) {
      return {
        ok: false,
        code: "fee_above_cap",
        reason: `Miner fee (${feeSats} sats) exceeds maxFeeSats (${params.maxFeeSats} sats)`,
      };
    }
  }
  const maxFeePercent = params.maxFeePercent ?? CASHU_ONCHAIN_LIMITS.defaultMaxClaimFeePercent;
  if (typeof maxFeePercent !== "number" || !Number.isFinite(maxFeePercent) || maxFeePercent <= 0 || maxFeePercent > 100) {
    return { ok: false, code: "invalid_input", reason: "maxFeePercent must be in (0, 100]" };
  }
  if (feeSats * 100 > utxo.amountSats * maxFeePercent) {
    return {
      ok: false,
      code: "fee_above_cap",
      reason: `Miner fee (${feeSats} sats) exceeds ${maxFeePercent}% cap of ${utxo.amountSats} sats`,
    };
  }

  const payoutSats = utxo.amountSats - feeSats;
  if (payoutSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return {
      ok: false,
      code: "dust_amount",
      reason: `Net payout (${payoutSats} sats) after ${feeSats}-sat fee is below 546-sat dust floor`,
    };
  }

  const enableRbf = params.enableRbf !== false;
  const sequence = enableRbf ? 0xfffffffd : lockTime > 0 ? 0xfffffffe : 0xffffffff;
  const internalTxid = fromHex(utxo.txid.toLowerCase()).slice().reverse();

  const unsignedTx: Tx = {
    version: 2,
    lockTime,
    inputs: [
      {
        txid: internalTxid,
        vout: utxo.vout,
        scriptSig: new Uint8Array(0),
        sequence,
        witness: [],
      },
    ],
    outputs: [
      {
        value: BigInt(payoutSats),
        script: dest.scriptPubKey,
      },
    ],
  };

  const prevouts: TxOutput[] = [
    {
      value: BigInt(utxo.amountSats),
      script: tree.scriptPubKey,
    },
  ];
  const sighash = computeTapscriptSighashSingle(unsignedTx, prevouts, 0, tree.claimLeaf.leafHash);
  const sig64 = schnorr.sign(sighash, parsedSk.secretKey);

  const signedTx: Tx = {
    ...unsignedTx,
    inputs: [
      {
        ...unsignedTx.inputs[0]!,
        witness: [sig64, parsedPre.bytes, tree.claimLeaf.script, tree.claimControlBlock],
      },
    ],
  };

  const noWitnessBytes = encodeTx(signedTx, false);
  const withWitnessBytes = encodeTx(signedTx, true);
  const weight = noWitnessBytes.length * 3 + withWitnessBytes.length;
  const vsize = Math.ceil(weight / 4);
  const txHex = toHex(withWitnessBytes);
  const txid = toHex(txHash(signedTx).slice().reverse());

  const selfCheck = verifyBoltzReverseClaimTx({
    txHex,
    verifiedTree: tree,
    utxo,
    expectedDestinationAddress: dest.address,
    minRelaySatPerVb: minRelayRate,
    maxFeePercent,
    ...(params.maxFeeSats !== undefined && { maxFeeSats: params.maxFeeSats }),
  });
  if (!selfCheck.ok) return selfCheck;

  return {
    ok: true,
    claim: {
      tx: signedTx,
      txHex,
      txid,
      weight,
      vsize,
      feeSats,
      effectiveFeeRateSatPerVb: Number((feeSats / vsize).toFixed(2)),
      payoutSats,
      destinationAddress: dest.address,
      destinationScriptPubKeyHex: dest.scriptPubKeyHex,
    },
  };
}

function isStandardAllowedOutputScript(script: Uint8Array): boolean {
  if (script.length === 34 && script[0] === 0x51 && script[1] === 0x20) return true; // P2TR
  if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) return true; // P2WPKH
  if (script.length === 34 && script[0] === 0x00 && script[1] === 0x20) return true; // P2WSH
  if (
    script.length === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 0x14 &&
    script[23] === 0x88 &&
    script[24] === 0xac
  ) {
    return true; // P2PKH
  }
  if (script.length === 23 && script[0] === 0xa9 && script[1] === 0x14 && script[22] === 0x87) {
    return true; // P2SH
  }
  return false;
}

/**
 * Consensus-level verifier for a raw SegWit v1 Boltz Reverse Swap script-path claim transaction:
 * Verifies outpoint, output script & dust floor, 4-element Tapscript witness (`[sig64, preimage32, claimScript, controlBlock65]`),
 * `sha256(preimage)` / `hash160(preimage)` preimage lock, BIP-341 Taproot Merkle control block against `verifiedTree.scriptPubKey`,
 * and BIP-340 Schnorr signature over `TapSighash` (`SIGHASH_DEFAULT`).
 */
export function verifyBoltzReverseClaimTx(params: {
  txHex: string | Uint8Array;
  verifiedTree: VerifiedBoltzReverseSwapTree;
  utxo: BoltzLockupUtxo;
  expectedDestinationAddress?: string;
  minRelaySatPerVb?: number;
  maxFeePercent?: number;
  maxFeeSats?: number;
}): CashuOnchainResult<{ payoutSats: number; feeSats: number; txid: string; preimageHex: string }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid claim verification parameters" };
  }
  const minRelayRate = params.minRelaySatPerVb ?? CASHU_ONCHAIN_LIMITS.defaultMinRelaySatPerVb;
  if (typeof minRelayRate !== "number" || !Number.isFinite(minRelayRate) || minRelayRate <= 0) {
    return { ok: false, code: "invalid_input", reason: "Invalid minRelaySatPerVb" };
  }
  const maxFeePercent = params.maxFeePercent ?? CASHU_ONCHAIN_LIMITS.defaultMaxClaimFeePercent;
  if (typeof maxFeePercent !== "number" || !Number.isFinite(maxFeePercent) || maxFeePercent <= 0 || maxFeePercent > 100) {
    return { ok: false, code: "invalid_input", reason: "maxFeePercent must be in (0, 100]" };
  }
  if (params.maxFeeSats !== undefined && !isPositiveSafeSats(params.maxFeeSats)) {
    return { ok: false, code: "invalid_input", reason: "maxFeeSats must be a positive safe integer" };
  }
  const { verifiedTree: tree, utxo } = params;
  if (
    !tree ||
    typeof tree !== "object" ||
    !(tree.scriptPubKey instanceof Uint8Array) ||
    !(tree.claimLeaf?.script instanceof Uint8Array) ||
    !(tree.internalPubkeyXonly instanceof Uint8Array) ||
    !(tree.preimageHash instanceof Uint8Array) ||
    !(tree.claimXonlyPubkey instanceof Uint8Array) ||
    typeof tree.timeoutBlockHeight !== "number"
  ) {
    return { ok: false, code: "invalid_swap_tree", reason: "Invalid verifiedTree object" };
  }
  if (!isPlainObject(utxo as unknown) || hasForbiddenKey(utxo as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid lockup UTXO object" };
  }
  if (
    typeof utxo.txid !== "string" ||
    !HEX64_RE.test(utxo.txid) ||
    typeof utxo.vout !== "number" ||
    !Number.isSafeInteger(utxo.vout) ||
    utxo.vout < 0 ||
    utxo.vout > 0xffffffff
  ) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Invalid lockup UTXO outpoint" };
  }
  if (!isPositiveSafeSats(utxo.amountSats) || utxo.amountSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return { ok: false, code: "dust_amount", reason: "Lockup UTXO amountSats is below dust floor" };
  }
  if (utxo.scriptPubKeyHex !== undefined) {
    if (
      typeof utxo.scriptPubKeyHex !== "string" ||
      utxo.scriptPubKeyHex.trim().toLowerCase() !== tree.scriptPubKeyHex
    ) {
      return {
        ok: false,
        code: "lockup_script_mismatch",
        reason: "Lockup UTXO scriptPubKeyHex does not match verified Taproot lockup scriptPubKey",
      };
    }
  }

  let rawBytes: Uint8Array;
  if (params.txHex instanceof Uint8Array) {
    rawBytes = params.txHex;
  } else if (
    typeof params.txHex === "string" &&
    params.txHex.length > 0 &&
    params.txHex.length <= CASHU_ONCHAIN_LIMITS.maxPayloadChars &&
    HEX_EVEN_RE.test(params.txHex)
  ) {
    rawBytes = fromHex(params.txHex.toLowerCase());
  } else {
    return { ok: false, code: "invalid_tx_or_witness", reason: "txHex must be valid raw transaction hex" };
  }

  let tx: Tx;
  try {
    tx = decodeTx(rawBytes);
  } catch (err) {
    return {
      ok: false,
      code: "invalid_tx_or_witness",
      reason: err instanceof Error ? err.message : "Failed to decode claim transaction",
    };
  }

  if (tx.version !== 2 || tx.inputs.length !== 1 || tx.outputs.length !== 1) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Claim transaction must be version 2 with 1 input and 1 output" };
  }
  if (tx.lockTime < 0 || tx.lockTime > CASHU_ONCHAIN_LIMITS.maxBlockHeightLockTime) {
    return { ok: false, code: "invalid_timelock", reason: "Claim transaction lockTime out of block-height range" };
  }

  const inp = tx.inputs[0]!;
  if (inp.sequence !== 0xfffffffd && inp.sequence !== 0xfffffffe && inp.sequence !== 0xffffffff) {
    return {
      ok: false,
      code: "invalid_tx_or_witness",
      reason: "Claim input sequence must be 0xfffffffd, 0xfffffffe, or 0xffffffff (BIP-68 relative locktimes are forbidden)",
    };
  }
  if (tx.lockTime > 0 && inp.sequence === 0xffffffff) {
    return {
      ok: false,
      code: "invalid_timelock",
      reason: "Claim transaction with non-zero nLockTime cannot use final sequence 0xffffffff",
    };
  }
  if (tx.lockTime >= tree.timeoutBlockHeight) {
    return {
      ok: false,
      code: "timelock_too_close",
      reason: `Claim transaction nLockTime (${tx.lockTime}) must be strictly below swap timeoutBlockHeight (${tree.timeoutBlockHeight})`,
    };
  }
  const prevTxidDisplay = toHex(inp.txid.slice().reverse());
  if (prevTxidDisplay !== utxo.txid.toLowerCase() || inp.vout !== utxo.vout || inp.scriptSig.length !== 0) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Claim transaction input does not match lockup UTXO" };
  }

  const out = tx.outputs[0]!;
  if (!isStandardAllowedOutputScript(out.script)) {
    return {
      ok: false,
      code: "unsupported_address_type",
      reason: "Claim output script is not one of P2TR, P2WPKH, P2WSH, P2PKH, or P2SH",
    };
  }
  if (out.value < BigInt(CASHU_ONCHAIN_LIMITS.minDustSats)) {
    return { ok: false, code: "dust_amount", reason: "Claim output value is below 546-sat dust floor" };
  }
  if (out.value > BigInt(utxo.amountSats)) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Claim output value exceeds lockup UTXO amount" };
  }

  const payoutSats = Number(out.value);
  const feeSats = utxo.amountSats - payoutSats;
  const weight = encodeTx(tx, false).length * 3 + encodeTx(tx, true).length;
  const vsize = Math.ceil(weight / 4);
  const minRelayFeeSats = Math.ceil(vsize * minRelayRate);
  if (feeSats < minRelayFeeSats) {
    return {
      ok: false,
      code: "fee_below_relay_floor",
      reason: `Claim miner fee (${feeSats} sats) is below minimum relay floor (${minRelayFeeSats} sats for ${vsize} vB)`,
    };
  }
  if (params.maxFeeSats !== undefined && feeSats > params.maxFeeSats) {
    return {
      ok: false,
      code: "fee_above_cap",
      reason: `Claim miner fee (${feeSats} sats) exceeds maxFeeSats (${params.maxFeeSats} sats)`,
    };
  }
  if (feeSats * 100 > utxo.amountSats * maxFeePercent) {
    return {
      ok: false,
      code: "fee_above_cap",
      reason: `Claim miner fee (${feeSats} sats) exceeds ${maxFeePercent}% cap of ${utxo.amountSats} sats`,
    };
  }

  if (params.expectedDestinationAddress !== undefined) {
    const destRes = validateCashuOnchainDestination(
      params.expectedDestinationAddress,
      tree.walletMode,
      tree.bitcoinNetwork,
    );
    if (!destRes.ok) return destRes;
    if (!bytesEqual(out.script, destRes.destination.scriptPubKey)) {
      return { ok: false, code: "destination_mismatch", reason: "Claim output script does not match expected destinationAddress" };
    }
  }

  if (inp.witness.length !== 4) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Taproot reverse claim witness must contain exactly 4 elements" };
  }
  const [sigBytes, preimageBytes, leafScriptBytes, controlBlockBytes] = inp.witness;
  if (sigBytes!.length !== 64) {
    return { ok: false, code: "invalid_signature", reason: "Claim signature must be 64 bytes (SIGHASH_DEFAULT)" };
  }
  if (preimageBytes!.length !== 32) {
    return { ok: false, code: "invalid_preimage", reason: "Claim witness preimage must be 32 bytes" };
  }
  if (!bytesEqual(sha256(preimageBytes!), tree.preimageHash)) {
    return { ok: false, code: "preimage_mismatch", reason: "Witness preimage does not hash to expected preimageHash" };
  }
  if (tree.claimHashMode === "hash160" && !bytesEqual(hash160(preimageBytes!), tree.preimageHash160)) {
    return { ok: false, code: "preimage_mismatch", reason: "Witness OP_HASH160(preimage) mismatch" };
  }
  if (!bytesEqual(leafScriptBytes!, tree.claimLeaf.script)) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Witness leaf script does not match verified claimLeaf" };
  }
  if (controlBlockBytes!.length !== 65) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Control block must be 65 bytes for a 2-leaf Boltz swapTree" };
  }

  const cbHeader = controlBlockBytes![0]!;
  const cbLeafVer = cbHeader & 0xfe;
  const cbParity = cbHeader & 0x01;
  if (cbLeafVer !== TAPROOT_LEAF_VERSION) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Control block leaf version is not 0xc0" };
  }
  const cbInternalKey = controlBlockBytes!.subarray(1, 33);
  const cbSiblingHash = controlBlockBytes!.subarray(33, 65);
  if (!bytesEqual(cbInternalKey, tree.internalPubkeyXonly)) {
    return { ok: false, code: "invalid_tx_or_witness", reason: "Control block internal key does not match MuSig2 internal key" };
  }

  const computedLeafHash = computeTapLeafHash(leafScriptBytes!, cbLeafVer);
  const computedRoot = computeTapBranchHash(computedLeafHash, cbSiblingHash);
  const computedTweak = schnorr.utils.taggedHash("TapTweak", concatBytes(cbInternalKey, computedRoot));
  const tweakScalar = bytesToNumberBE(computedTweak);
  if (tweakScalar === 0n || tweakScalar >= secp256k1.Point.Fn.ORDER) {
    return { ok: false, code: "invalid_tweak", reason: "Control block TapTweak scalar out of range" };
  }
  let internalPt: ReturnType<typeof schnorr.utils.lift_x>;
  try {
    internalPt = schnorr.utils.lift_x(bytesToNumberBE(cbInternalKey));
  } catch {
    return { ok: false, code: "invalid_pubkey", reason: "Control block internal key is invalid" };
  }
  const tweakedPt = internalPt.add(secp256k1.Point.BASE.multiply(tweakScalar));
  if (tweakedPt.equals(secp256k1.Point.ZERO)) {
    return { ok: false, code: "invalid_tweak", reason: "Tweaked Taproot output key is point at infinity" };
  }
  const expectedParity = (tweakedPt.y & 1n) === 1n ? 1 : 0;
  const tweakedXonly = numberToBytesBE(tweakedPt.x, 32);
  const recomputedSpk = concatBytes(Uint8Array.of(0x51, 0x20), tweakedXonly);
  if (cbParity !== expectedParity || !bytesEqual(recomputedSpk, tree.scriptPubKey)) {
    return {
      ok: false,
      code: "lockup_script_mismatch",
      reason: "Control block Merkle path does not commit to verified lockup scriptPubKey",
    };
  }

  const prevouts: TxOutput[] = [{ value: BigInt(utxo.amountSats), script: tree.scriptPubKey }];
  const sighash = computeTapscriptSighashSingle(tx, prevouts, 0, computedLeafHash);
  let sigValid: boolean;
  try {
    sigValid = schnorr.verify(sigBytes!, sighash, tree.claimXonlyPubkey);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    return { ok: false, code: "invalid_signature", reason: "Invalid BIP-340 Schnorr signature on Taproot claim input" };
  }

  const txid = toHex(txHash(tx).slice().reverse());
  return {
    ok: true,
    payoutSats,
    feeSats,
    txid,
    preimageHex: toHex(preimageBytes!),
  };
}

// ---- 6. Cashu NUT-05 / NUT-30 `method: "onchain"` Capability Detector & Codecs ----

export interface CashuMintOnchainMeltSupport {
  supported: true;
  method: "onchain";
  unit: string;
  minAmountSats: number | null;
  maxAmountSats: number | null;
  confirmations?: number;
}

function parseOptionalBoundSats(raw: unknown): { valid: true; value: number | null } | { valid: false } {
  if (raw === undefined || raw === null) return { valid: true, value: null };
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0 || raw > CASHU_ONCHAIN_LIMITS.maxSats) return { valid: false };
    return { valid: true, value: raw };
  }
  if (typeof raw === "bigint") {
    if (raw < 0n || raw > BigInt(CASHU_ONCHAIN_LIMITS.maxSats)) return { valid: false };
    return { valid: true, value: Number(raw) };
  }
  if (typeof raw === "object" && raw !== null && typeof (raw as { toNumber?: unknown }).toNumber === "function") {
    try {
      const num = (raw as { toNumber: () => unknown }).toNumber();
      if (typeof num === "number" && Number.isSafeInteger(num) && num >= 0 && num <= CASHU_ONCHAIN_LIMITS.maxSats) {
        return { valid: true, value: num };
      }
    } catch {
      return { valid: false };
    }
  }
  return { valid: false };
}

/**
 * Inspects a Cashu `/v1/info` (`GetInfoResponse`) payload for NUT-05 / NUT-30 `method: "onchain"` melt support.
 * Defensively handles malformed, prototype-polluted, or hostile mint JSON without throwing.
 */
export function detectMintOnchainMeltSupport(
  mintInfo: unknown,
  unit = "sat",
): { supported: false } | CashuMintOnchainMeltSupport {
  if (!isPlainObject(mintInfo) || hasForbiddenKey(mintInfo)) return { supported: false };
  const nuts = mintInfo.nuts;
  if (!isPlainObject(nuts) || hasForbiddenKey(nuts)) return { supported: false };
  const nut5 = nuts["5"];
  if (!isPlainObject(nut5) || hasForbiddenKey(nut5)) return { supported: false };
  if (nut5.disabled === true) return { supported: false };
  if (!Array.isArray(nut5.methods) || nut5.methods.length > 64) return { supported: false };

  const targetUnit = typeof unit === "string" && unit.trim() ? unit.trim().toLowerCase() : "sat";

  for (let i = 0; i < nut5.methods.length; i++) {
    if (!(i in nut5.methods)) continue;
    const entry = nut5.methods[i];
    if (!isPlainObject(entry) || hasForbiddenKey(entry)) continue;
    if (typeof entry.method !== "string" || entry.method.trim().toLowerCase() !== "onchain") continue;
    if (typeof entry.unit !== "string" || entry.unit.trim().toLowerCase() !== targetUnit) continue;

    const minRes = parseOptionalBoundSats(entry.min_amount);
    const maxRes = parseOptionalBoundSats(entry.max_amount);
    if (!minRes.valid || !maxRes.valid) continue;
    if (minRes.value !== null && maxRes.value !== null && minRes.value > maxRes.value) continue;

    let confirmations: number | undefined;
    if (entry.options !== undefined) {
      if (!isPlainObject(entry.options) || hasForbiddenKey(entry.options)) continue;
      if (entry.options.confirmations !== undefined) {
        if (
          typeof entry.options.confirmations !== "number" ||
          !Number.isSafeInteger(entry.options.confirmations) ||
          entry.options.confirmations < 0 ||
          entry.options.confirmations > 10_000
        ) {
          continue;
        }
        confirmations = entry.options.confirmations;
      }
    }

    return {
      supported: true,
      method: "onchain",
      unit: targetUnit,
      minAmountSats: minRes.value,
      maxAmountSats: maxRes.value,
      ...(confirmations !== undefined && { confirmations }),
    };
  }

  return { supported: false };
}

export interface CashuMeltQuoteOnchainRequestWire {
  /** Bitcoin Layer 1 destination address (`NUT-30` standard field). */
  request: string;
  unit: "sat";
  amount: number;
  options?: {
    feerate?: number;
  };
}

/** Validates and builds a `POST /v1/melt/quote/onchain` request body. */
export function buildCashuMeltQuoteOnchainRequest(params: {
  address: string;
  amountSats: number;
  walletMode: WalletNetwork;
  bitcoinNetwork?: BitcoinNetwork;
  feerateSatPerVb?: number;
  minAmountSats?: number | null;
  maxAmountSats?: number | null;
}): CashuOnchainResult<{ body: CashuMeltQuoteOnchainRequestWire; destination: ValidatedOnchainDestination }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid onchain melt quote parameters" };
  }
  const destRes = validateCashuOnchainDestination(params.address, params.walletMode, params.bitcoinNetwork);
  if (!destRes.ok) return destRes;

  if (!isPositiveSafeSats(params.amountSats)) {
    return { ok: false, code: "invalid_input", reason: "amountSats must be a positive safe integer" };
  }
  if (params.amountSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return {
      ok: false,
      code: "dust_amount",
      reason: `Withdrawal amount (${params.amountSats} sats) is below 546-sat dust floor`,
    };
  }
  if (
    params.minAmountSats !== undefined &&
    params.minAmountSats !== null &&
    params.amountSats < params.minAmountSats
  ) {
    return {
      ok: false,
      code: "amount_below_minimum",
      reason: `Amount (${params.amountSats} sats) is below mint minimum (${params.minAmountSats} sats)`,
    };
  }
  if (
    params.maxAmountSats !== undefined &&
    params.maxAmountSats !== null &&
    params.amountSats > params.maxAmountSats
  ) {
    return {
      ok: false,
      code: "amount_above_maximum",
      reason: `Amount (${params.amountSats} sats) exceeds mint maximum (${params.maxAmountSats} sats)`,
    };
  }

  let feerate: number | undefined;
  if (params.feerateSatPerVb !== undefined) {
    if (
      typeof params.feerateSatPerVb !== "number" ||
      !Number.isSafeInteger(params.feerateSatPerVb) ||
      params.feerateSatPerVb < 1 ||
      params.feerateSatPerVb > 10_000
    ) {
      return { ok: false, code: "invalid_input", reason: "feerateSatPerVb must be a positive integer in 1..10000" };
    }
    feerate = params.feerateSatPerVb;
  }

  return {
    ok: true,
    destination: destRes.destination,
    body: {
      request: destRes.destination.address,
      unit: "sat",
      amount: params.amountSats,
      ...(feerate !== undefined && { options: { feerate } }),
    },
  };
}

export type CashuOnchainMeltState = "UNPAID" | "PENDING" | "PAID";

export interface CashuOnchainFeeOption {
  feeIndex: number;
  feeReserveSats: number;
  estimatedBlocks: number;
}

export interface ParsedCashuMeltQuoteOnchain {
  quote: string;
  amountSats: number;
  unit: string;
  state: CashuOnchainMeltState;
  expiry: number;
  requestAddress?: string;
  feeOptions: CashuOnchainFeeOption[];
  selectedFeeIndex: number | null;
  /** Effective `fee_reserve` for the chosen (or default) fee option. */
  feeReserveSats: number;
  outpoint: string | null;
  txid?: string;
  vout?: number;
}

function coerceSatsNumber(value: unknown): number | null {
  const res = parseOptionalBoundSats(value);
  return res.valid && res.value !== null ? res.value : null;
}

function extractSegwitHrp(address: string, dest: ValidatedOnchainDestination): string | undefined {
  if (dest.witnessVersion === undefined) return undefined;
  const sep = address.lastIndexOf("1");
  return sep > 0 ? address.slice(0, sep).toLowerCase() : undefined;
}

function validateDestinationAutoOrMode(
  address: string,
  walletMode?: WalletNetwork,
  bitcoinNetwork?: BitcoinNetwork,
): CashuOnchainResult<{ destination: ValidatedOnchainDestination }> {
  if (walletMode !== undefined) {
    return validateCashuOnchainDestination(address, walletMode, bitcoinNetwork);
  }
  const mainRes = validateCashuOnchainDestination(address, "mainnet");
  if (mainRes.ok) return mainRes;
  if (mainRes.code !== "network_mismatch") return mainRes;
  return validateCashuOnchainDestination(address, "testnet", bitcoinNetwork);
}

/**
 * Validates and normalizes a Cashu `POST /v1/melt/quote/onchain` or `POST /v1/melt/onchain` response
 * (supporting both NUT-30 `fee_options` + `outpoint` and legacy NUT-05 `fee_reserve` + `txid` / `payment_preimage`).
 * Rejects quotes where the mint substituted a different `amount` or `request` address.
 */
export function parseCashuMeltQuoteOnchainResponse(
  raw: unknown,
  expected?: {
    address?: string;
    amountSats?: number;
    walletMode?: WalletNetwork;
    bitcoinNetwork?: BitcoinNetwork;
    preferredFeeIndex?: number;
    nowSec?: number;
  },
): CashuOnchainResult<{ quote: ParsedCashuMeltQuoteOnchain }> {
  let obj = raw;
  if (typeof obj === "string") {
    if (obj.length > CASHU_ONCHAIN_LIMITS.maxPayloadChars) {
      return { ok: false, code: "invalid_quote", reason: "Onchain melt quote exceeds size limit" };
    }
    try {
      obj = JSON.parse(obj);
    } catch {
      return { ok: false, code: "invalid_quote", reason: "Onchain melt quote is not valid JSON" };
    }
  }
  if (!isPlainObject(obj) || hasForbiddenKey(obj)) {
    return { ok: false, code: "invalid_quote", reason: "Onchain melt quote must be a plain object" };
  }
  if (expected !== undefined && (!isPlainObject(expected as unknown) || hasForbiddenKey(expected as Record<string, unknown>))) {
    return { ok: false, code: "invalid_input", reason: "Invalid expected quote check options" };
  }

  if (typeof obj.quote !== "string" || !SAFE_ID_RE.test(obj.quote.trim())) {
    return { ok: false, code: "invalid_quote", reason: "Invalid or missing melt quote id" };
  }
  const amountSats = coerceSatsNumber(obj.amount);
  if (amountSats === null || amountSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return { ok: false, code: "invalid_quote", reason: "Invalid or dust amount in onchain melt quote" };
  }
  if (expected?.amountSats !== undefined && amountSats !== expected.amountSats) {
    return {
      ok: false,
      code: "quote_amount_mismatch",
      reason: `Mint quoted amount (${amountSats} sats) does not match requested ${expected.amountSats} sats`,
    };
  }

  const unit = typeof obj.unit === "string" ? obj.unit.trim().toLowerCase() : "sat";
  if (unit !== "sat") {
    return { ok: false, code: "invalid_quote", reason: `Unsupported melt quote unit "${unit}" (expected "sat")` };
  }

  if (obj.state !== "UNPAID" && obj.state !== "PENDING" && obj.state !== "PAID") {
    return { ok: false, code: "invalid_quote", reason: "Invalid melt quote state" };
  }

  if (typeof obj.expiry !== "number" || !Number.isSafeInteger(obj.expiry) || obj.expiry <= 0) {
    return { ok: false, code: "invalid_quote", reason: "Invalid melt quote expiry timestamp" };
  }
  if (obj.state === "UNPAID" && expected?.nowSec !== undefined) {
    if (typeof expected.nowSec !== "number" || !Number.isFinite(expected.nowSec)) {
      return { ok: false, code: "invalid_input", reason: "Invalid expected.nowSec" };
    }
    if (obj.expiry <= expected.nowSec) {
      return { ok: false, code: "invalid_quote", reason: "Onchain melt quote has already expired" };
    }
  }

  if (obj.request !== undefined && obj.request !== null) {
    if (typeof obj.request !== "string" || obj.request.trim().length === 0) {
      return { ok: false, code: "invalid_quote", reason: "Melt quote request field must be a non-empty Bitcoin address" };
    }
  }
  if (obj.address !== undefined && obj.address !== null) {
    if (typeof obj.address !== "string" || obj.address.trim().length === 0) {
      return { ok: false, code: "invalid_quote", reason: "Melt quote address field must be a non-empty Bitcoin address" };
    }
  }
  if (typeof obj.request === "string" && typeof obj.address === "string") {
    const reqTrim = obj.request.trim();
    const addrTrim = obj.address.trim();
    const reqDecoded = validateDestinationAutoOrMode(reqTrim, expected?.walletMode, expected?.bitcoinNetwork);
    if (!reqDecoded.ok) return reqDecoded;
    const addrDecoded = validateDestinationAutoOrMode(addrTrim, expected?.walletMode, expected?.bitcoinNetwork);
    if (!addrDecoded.ok) return addrDecoded;
    if (
      reqDecoded.destination.walletMode !== addrDecoded.destination.walletMode ||
      !bytesEqual(reqDecoded.destination.scriptPubKey, addrDecoded.destination.scriptPubKey) ||
      extractSegwitHrp(reqTrim, reqDecoded.destination) !== extractSegwitHrp(addrTrim, addrDecoded.destination)
    ) {
      return {
        ok: false,
        code: "destination_mismatch",
        reason: "Conflicting request and address fields in melt quote",
      };
    }
  }

  const rawAddress =
    typeof obj.request === "string"
      ? obj.request.trim()
      : typeof obj.address === "string"
        ? obj.address.trim()
        : undefined;

  let validatedQuoteDest: ValidatedOnchainDestination | undefined;
  if (rawAddress !== undefined) {
    const addrRes = validateDestinationAutoOrMode(rawAddress, expected?.walletMode, expected?.bitcoinNetwork);
    if (!addrRes.ok) return addrRes;
    validatedQuoteDest = addrRes.destination;
  }

  if (expected?.address !== undefined) {
    const expTrimmed = typeof expected.address === "string" ? expected.address.trim() : "";
    const expRes = validateDestinationAutoOrMode(expTrimmed, expected.walletMode, expected.bitcoinNetwork);
    if (!expRes.ok) return expRes;
    if (rawAddress !== undefined && validatedQuoteDest !== undefined) {
      const gotHrp = extractSegwitHrp(rawAddress, validatedQuoteDest);
      const expHrp = extractSegwitHrp(expTrimmed, expRes.destination);
      if (
        validatedQuoteDest.walletMode !== expRes.destination.walletMode ||
        !bytesEqual(validatedQuoteDest.scriptPubKey, expRes.destination.scriptPubKey) ||
        gotHrp !== expHrp
      ) {
        return {
          ok: false,
          code: "destination_mismatch",
          reason: "Mint melt quote destination address does not match requested address",
        };
      }
    }
  }

  const feeOptions: CashuOnchainFeeOption[] = [];
  if (Array.isArray(obj.fee_options)) {
    if (obj.fee_options.length === 0 || obj.fee_options.length > CASHU_ONCHAIN_LIMITS.maxFeeOptions) {
      return { ok: false, code: "invalid_quote", reason: "fee_options must be a non-empty bounded array" };
    }
    const seenIndices = new Set<number>();
    for (let i = 0; i < obj.fee_options.length; i++) {
      if (!(i in obj.fee_options)) {
        return { ok: false, code: "invalid_quote", reason: "Sparse fee_options array" };
      }
      const opt = obj.fee_options[i];
      if (!isPlainObject(opt) || hasForbiddenKey(opt)) {
        return { ok: false, code: "invalid_quote", reason: "Malformed entry in fee_options" };
      }
      const feeIndex = opt.fee_index;
      const feeReserve = coerceSatsNumber(opt.fee_reserve);
      const estBlocks = opt.estimated_blocks;
      if (
        typeof feeIndex !== "number" ||
        !Number.isSafeInteger(feeIndex) ||
        feeIndex < 0 ||
        seenIndices.has(feeIndex) ||
        feeReserve === null ||
        typeof estBlocks !== "number" ||
        !Number.isSafeInteger(estBlocks) ||
        estBlocks < 1 ||
        estBlocks > 100_000
      ) {
        return { ok: false, code: "invalid_quote", reason: "Invalid fee_index, fee_reserve, or estimated_blocks in fee_options" };
      }
      seenIndices.add(feeIndex);
      feeOptions.push({
        feeIndex,
        feeReserveSats: feeReserve,
        estimatedBlocks: estBlocks,
      });
    }
  } else {
    const singleFeeReserve = coerceSatsNumber(obj.fee_reserve);
    if (singleFeeReserve === null) {
      return { ok: false, code: "invalid_quote", reason: "Onchain melt quote is missing fee_options or fee_reserve" };
    }
    feeOptions.push({
      feeIndex: 0,
      feeReserveSats: singleFeeReserve,
      estimatedBlocks: 6,
    });
  }

  let selectedFeeIndex: number | null = null;
  if (obj.selected_fee_index !== undefined && obj.selected_fee_index !== null) {
    if (
      typeof obj.selected_fee_index !== "number" ||
      !Number.isSafeInteger(obj.selected_fee_index) ||
      !feeOptions.some((o) => o.feeIndex === obj.selected_fee_index)
    ) {
      return { ok: false, code: "invalid_quote", reason: "selected_fee_index does not match any fee_options entry" };
    }
    selectedFeeIndex = obj.selected_fee_index;
  }

  const chosenIndex = selectedFeeIndex ?? expected?.preferredFeeIndex ?? feeOptions[0]!.feeIndex;
  const chosenOption = feeOptions.find((o) => o.feeIndex === chosenIndex);
  if (!chosenOption) {
    return { ok: false, code: "invalid_quote", reason: `Requested fee_index ${chosenIndex} is not in quote fee_options` };
  }

  let outpoint: string | null = null;
  let txid: string | undefined;
  let vout: number | undefined;
  if (obj.outpoint !== undefined && obj.outpoint !== null) {
    if (typeof obj.outpoint !== "string") {
      return { ok: false, code: "invalid_quote", reason: "Invalid outpoint in melt quote" };
    }
    const match = /^([0-9a-fA-F]{64}):(\d+)$/.exec(obj.outpoint.trim());
    if (!match) {
      return { ok: false, code: "invalid_quote", reason: "Melt quote outpoint must have format txid:vout" };
    }
    const parsedVout = Number(match[2]);
    if (!Number.isSafeInteger(parsedVout) || parsedVout < 0 || parsedVout > 0xffffffff) {
      return { ok: false, code: "invalid_quote", reason: "Melt quote outpoint vout out of range" };
    }
    txid = match[1]!.toLowerCase();
    vout = parsedVout;
    outpoint = `${txid}:${vout}`;
  } else {
    const rawTxid =
      typeof obj.txid === "string"
        ? obj.txid.trim()
        : typeof obj.payment_preimage === "string"
          ? obj.payment_preimage.trim()
          : undefined;
    if (rawTxid) {
      if (!HEX64_RE.test(rawTxid)) {
        return { ok: false, code: "invalid_quote", reason: "Invalid 64-hex txid in melt quote" };
      }
      txid = rawTxid.toLowerCase();
    }
  }

  return {
    ok: true,
    quote: {
      quote: obj.quote.trim(),
      amountSats,
      unit,
      state: obj.state,
      expiry: obj.expiry,
      ...(rawAddress !== undefined && { requestAddress: rawAddress }),
      feeOptions,
      selectedFeeIndex,
      feeReserveSats: chosenOption.feeReserveSats,
      outpoint,
      ...(txid !== undefined && { txid }),
      ...(vout !== undefined && { vout }),
    },
  };
}

export interface CashuProofWire {
  id: string;
  amount: number;
  secret: string;
  C: string;
  witness?: string;
  dleq?: { e: string; s: string; r?: string };
}

export interface CashuBlindedMessageWire {
  amount: number;
  id: string;
  B_: string;
}

export interface CashuMeltOnchainRequestWire {
  quote: string;
  fee_index?: number;
  inputs: CashuProofWire[];
  outputs?: CashuBlindedMessageWire[];
}

/** Validates and constructs a `POST /v1/melt/onchain` execution payload (`quote`, `fee_index`, `inputs`, `outputs`). */
export function buildCashuMeltOnchainRequest(params: {
  quote: ParsedCashuMeltQuoteOnchain;
  feeIndex?: number;
  inputs: readonly CashuProofWire[];
  outputs?: readonly CashuBlindedMessageWire[];
  keysetInputFeeSats?: number;
}): CashuOnchainResult<{ body: CashuMeltOnchainRequestWire; inputSumSats: number; requiredSats: number }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid onchain melt execution parameters" };
  }
  const { quote } = params;
  if (!quote || typeof quote !== "object" || typeof quote.quote !== "string" || !SAFE_ID_RE.test(quote.quote)) {
    return { ok: false, code: "invalid_quote", reason: "Invalid parsed melt quote" };
  }
  const chosenFeeIndex = params.feeIndex ?? quote.selectedFeeIndex ?? quote.feeOptions[0]?.feeIndex ?? 0;
  const matchedOpt = quote.feeOptions.find((o) => o.feeIndex === chosenFeeIndex);
  if (!matchedOpt) {
    return { ok: false, code: "invalid_quote", reason: `feeIndex ${chosenFeeIndex} is not present in quote.feeOptions` };
  }
  if (quote.selectedFeeIndex !== null && quote.selectedFeeIndex !== chosenFeeIndex) {
    return {
      ok: false,
      code: "invalid_quote",
      reason: `Quote already locked selected_fee_index=${quote.selectedFeeIndex}`,
    };
  }

  if (!Array.isArray(params.inputs) || params.inputs.length === 0 || params.inputs.length > 1024) {
    return { ok: false, code: "invalid_input", reason: "inputs must be a non-empty bounded array of Cashu proofs" };
  }
  const cleanInputs: CashuProofWire[] = [];
  let inputSumSats = 0;
  for (let i = 0; i < params.inputs.length; i++) {
    if (!(i in params.inputs)) {
      return { ok: false, code: "invalid_input", reason: "Sparse Cashu proofs array" };
    }
    const p = params.inputs[i];
    if (!isPlainObject(p as unknown) || hasForbiddenKey(p as unknown as Record<string, unknown>)) {
      return { ok: false, code: "invalid_input", reason: `Invalid proof at index ${i}` };
    }
    if (
      typeof p.id !== "string" ||
      !SAFE_ID_RE.test(p.id) ||
      !isPositiveSafeSats(p.amount) ||
      typeof p.secret !== "string" ||
      p.secret.length === 0 ||
      p.secret.length > 4096
    ) {
      return { ok: false, code: "invalid_input", reason: `Malformed proof fields at index ${i}` };
    }
    const parsedC = parseCompressedPubkey33(p.C, `inputs[${i}].C`);
    if (!parsedC.ok) return parsedC;

    if (p.witness !== undefined && (typeof p.witness !== "string" || p.witness.length > 16_384)) {
      return { ok: false, code: "invalid_input", reason: `Malformed proof witness at index ${i}` };
    }

    let cleanDleq: { e: string; s: string; r?: string } | undefined;
    if (p.dleq !== undefined) {
      if (!isPlainObject(p.dleq as unknown) || hasForbiddenKey(p.dleq as unknown as Record<string, unknown>)) {
        return { ok: false, code: "invalid_input", reason: `Invalid proof dleq object at index ${i}` };
      }
      for (const k of Object.keys(p.dleq)) {
        if (k !== "e" && k !== "s" && k !== "r") {
          return { ok: false, code: "invalid_input", reason: `Unexpected field "${k}" in proof dleq at index ${i}` };
        }
      }
      if (
        typeof p.dleq.e !== "string" ||
        !HEX64_RE.test(p.dleq.e) ||
        typeof p.dleq.s !== "string" ||
        !HEX64_RE.test(p.dleq.s)
      ) {
        return { ok: false, code: "invalid_input", reason: `Invalid 64-hex dleq.e or dleq.s at index ${i}` };
      }
      if (p.dleq.r !== undefined && (typeof p.dleq.r !== "string" || !HEX64_RE.test(p.dleq.r))) {
        return { ok: false, code: "invalid_input", reason: `Invalid 64-hex dleq.r at index ${i}` };
      }
      cleanDleq = {
        e: p.dleq.e.toLowerCase(),
        s: p.dleq.s.toLowerCase(),
        ...(p.dleq.r !== undefined && { r: p.dleq.r.toLowerCase() }),
      };
    }

    inputSumSats += p.amount;
    if (inputSumSats > CASHU_ONCHAIN_LIMITS.maxSats) {
      return { ok: false, code: "amount_above_maximum", reason: "Proof input sum exceeds 21,000,000 BTC" };
    }
    cleanInputs.push({
      id: p.id,
      amount: p.amount,
      secret: p.secret,
      C: parsedC.compressedHex,
      ...(p.witness !== undefined && { witness: p.witness }),
      ...(cleanDleq !== undefined && { dleq: cleanDleq }),
    });
  }

  const keysetFee = params.keysetInputFeeSats ?? 0;
  if (!isSafeSats(keysetFee)) {
    return { ok: false, code: "invalid_input", reason: "Invalid keysetInputFeeSats" };
  }
  const requiredSats = quote.amountSats + matchedOpt.feeReserveSats + keysetFee;
  if (inputSumSats < requiredSats) {
    return {
      ok: false,
      code: "amount_below_minimum",
      reason: `Cashu proof sum (${inputSumSats} sats) is below required ${requiredSats} sats (amount + fee_reserve + input_fee)`,
    };
  }

  let cleanOutputs: CashuBlindedMessageWire[] | undefined;
  if (params.outputs !== undefined) {
    if (!Array.isArray(params.outputs) || params.outputs.length > 256) {
      return { ok: false, code: "invalid_input", reason: "Invalid NUT-08 change outputs array" };
    }
    cleanOutputs = [];
    for (let i = 0; i < params.outputs.length; i++) {
      if (!(i in params.outputs)) {
        return { ok: false, code: "invalid_input", reason: "Sparse NUT-08 outputs array" };
      }
      const b = params.outputs[i];
      if (
        !isPlainObject(b as unknown) ||
        hasForbiddenKey(b as unknown as Record<string, unknown>) ||
        !isSafeSats(b.amount) ||
        typeof b.id !== "string" ||
        !SAFE_ID_RE.test(b.id)
      ) {
        return { ok: false, code: "invalid_input", reason: `Invalid NUT-08 blinded message at index ${i}` };
      }
      const parsedB = parseCompressedPubkey33(b.B_, `outputs[${i}].B_`);
      if (!parsedB.ok) return parsedB;
      cleanOutputs.push({ amount: b.amount, id: b.id, B_: parsedB.compressedHex });
    }
  }

  return {
    ok: true,
    inputSumSats,
    requiredSats,
    body: {
      quote: quote.quote,
      fee_index: chosenFeeIndex,
      inputs: cleanInputs,
      ...(cleanOutputs !== undefined && { outputs: cleanOutputs }),
    },
  };
}

// ---- 7. Cashu -> Bitcoin Layer 1 Fee, Amount & Safety Calculator ----

export interface CashuL1WithdrawalQuote {
  route: "boltz_reverse_swap" | "nut05_onchain";
  /** Total Cashu ecash proofs needed (including fee reserves and keyset input fees). */
  totalCashuSats: number;
  /** BOLT11 invoice amount melted at the Cashu mint (equals `netReceiveOnchainSats` on `nut05_onchain`). */
  invoiceAmountSats: number;
  /** Amount locked in the Boltz Taproot HTLC UTXO before the client's claim miner fee. */
  onchainLockupSats: number;
  /** Final net satoshis delivered to the recipient's Bitcoin Layer 1 `destinationAddress`. */
  netReceiveOnchainSats: number;
  boltzServiceFeeSats: number;
  boltzLockupMinerFeeSats: number;
  claimMinerFeeSats: number;
  cashuMeltFeeReserveSats: number;
  keysetInputFeeSats: number;
  totalFeeSats: number;
  totalFeePercent: number;
}

export type CalculateCashuL1WithdrawalParams =
  | {
      route: "boltz_reverse_swap";
      /** Specify EITHER `receiveOnchainSats` (exact L1 delivery) OR `sendCashuSats` (sweep/budget). */
      receiveOnchainSats?: number;
      sendCashuSats?: number;
      pair: BoltzReversePairInfo;
      claimMinerFeeSats: number;
      cashuMeltFeeReserveSats?: number;
      keysetInputFeeSats?: number;
      maxTotalFeePercent?: number;
    }
  | {
      route: "nut05_onchain";
      receiveOnchainSats?: number;
      sendCashuSats?: number;
      mintFeeReserveSats: number;
      keysetInputFeeSats?: number;
      minAmountSats?: number | null;
      maxAmountSats?: number | null;
      maxTotalFeePercent?: number;
    };

/**
 * Computes exact Cashu -> Bitcoin Layer 1 withdrawal breakdowns for either `boltz_reverse_swap` or `nut05_onchain`.
 * Never throws on `NaN`, `Infinity`, negative values, or malformed objects; enforces dust, pair/mint min/max, and fee-cap guardrails.
 */
export function calculateCashuL1WithdrawalQuote(
  params: CalculateCashuL1WithdrawalParams,
): CashuOnchainResult<{ quote: CashuL1WithdrawalQuote }> {
  if (!isPlainObject(params as unknown) || hasForbiddenKey(params as unknown as Record<string, unknown>)) {
    return { ok: false, code: "invalid_input", reason: "Invalid withdrawal quote parameters" };
  }

  const hasReceive = params.receiveOnchainSats !== undefined;
  const hasSend = params.sendCashuSats !== undefined;
  if (hasReceive === hasSend) {
    return {
      ok: false,
      code: "invalid_input",
      reason: "Specify exactly one of receiveOnchainSats or sendCashuSats",
    };
  }
  if (hasReceive && !isPositiveSafeSats(params.receiveOnchainSats)) {
    return { ok: false, code: "invalid_input", reason: "receiveOnchainSats must be a positive safe integer" };
  }
  if (hasSend && !isPositiveSafeSats(params.sendCashuSats)) {
    return { ok: false, code: "invalid_input", reason: "sendCashuSats must be a positive safe integer" };
  }

  const keysetInputFeeSats = params.keysetInputFeeSats ?? 0;
  if (!isSafeSats(keysetInputFeeSats)) {
    return { ok: false, code: "invalid_input", reason: "Invalid keysetInputFeeSats" };
  }

  const maxTotalFeePercent = params.maxTotalFeePercent ?? CASHU_ONCHAIN_LIMITS.defaultMaxTotalFeePercent;
  if (
    typeof maxTotalFeePercent !== "number" ||
    !Number.isFinite(maxTotalFeePercent) ||
    maxTotalFeePercent <= 0 ||
    maxTotalFeePercent > 100
  ) {
    return { ok: false, code: "invalid_input", reason: "maxTotalFeePercent must be in (0, 100]" };
  }

  if (params.route === "nut05_onchain") {
    if (!isSafeSats(params.mintFeeReserveSats)) {
      return { ok: false, code: "invalid_input", reason: "Invalid mintFeeReserveSats" };
    }
    const netReceiveOnchainSats = hasReceive
      ? params.receiveOnchainSats!
      : params.sendCashuSats! - params.mintFeeReserveSats - keysetInputFeeSats;
    if (netReceiveOnchainSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
      return {
        ok: false,
        code: "dust_amount",
        reason: `Net on-chain payout (${netReceiveOnchainSats} sats) is below 546-sat dust floor`,
      };
    }
    if (
      params.minAmountSats !== undefined &&
      params.minAmountSats !== null &&
      (!isSafeSats(params.minAmountSats) || netReceiveOnchainSats < params.minAmountSats)
    ) {
      return !isSafeSats(params.minAmountSats)
        ? { ok: false, code: "invalid_input", reason: "Invalid minAmountSats" }
        : {
            ok: false,
            code: "amount_below_minimum",
            reason: `Withdrawal amount (${netReceiveOnchainSats} sats) is below mint minimum (${params.minAmountSats} sats)`,
          };
    }
    if (
      params.maxAmountSats !== undefined &&
      params.maxAmountSats !== null &&
      (!isSafeSats(params.maxAmountSats) || netReceiveOnchainSats > params.maxAmountSats)
    ) {
      return !isSafeSats(params.maxAmountSats)
        ? { ok: false, code: "invalid_input", reason: "Invalid maxAmountSats" }
        : {
            ok: false,
            code: "amount_above_maximum",
            reason: `Withdrawal amount (${netReceiveOnchainSats} sats) exceeds mint maximum (${params.maxAmountSats} sats)`,
          };
    }

    const totalFeeSats = params.mintFeeReserveSats + keysetInputFeeSats;
    const totalCashuSats = netReceiveOnchainSats + totalFeeSats;
    if (totalCashuSats > CASHU_ONCHAIN_LIMITS.maxSats) {
      return { ok: false, code: "amount_above_maximum", reason: "Total Cashu amount exceeds 21,000,000 BTC" };
    }
    const totalFeePercent = Number(((totalFeeSats / totalCashuSats) * 100).toFixed(4));
    if (totalFeeSats * 100 > totalCashuSats * maxTotalFeePercent) {
      return {
        ok: false,
        code: "fee_above_cap",
        reason: `Total withdrawal fee (${totalFeeSats} sats, ${totalFeePercent.toFixed(2)}%) exceeds ${maxTotalFeePercent}% safety cap`,
      };
    }

    return {
      ok: true,
      quote: {
        route: "nut05_onchain",
        totalCashuSats,
        invoiceAmountSats: netReceiveOnchainSats,
        onchainLockupSats: netReceiveOnchainSats,
        netReceiveOnchainSats,
        boltzServiceFeeSats: 0,
        boltzLockupMinerFeeSats: 0,
        claimMinerFeeSats: 0,
        cashuMeltFeeReserveSats: params.mintFeeReserveSats,
        keysetInputFeeSats,
        totalFeeSats,
        totalFeePercent,
      },
    };
  }

  if (params.route !== "boltz_reverse_swap") {
    return { ok: false, code: "invalid_input", reason: "Unsupported withdrawal route" };
  }

  const { pair } = params;
  if (
    !isPlainObject(pair as unknown) ||
    !isPositiveSafeSats(pair.minInvoiceSats) ||
    !isPositiveSafeSats(pair.maxInvoiceSats) ||
    pair.minInvoiceSats > pair.maxInvoiceSats ||
    typeof pair.feePercentage !== "number" ||
    !Number.isFinite(pair.feePercentage) ||
    pair.feePercentage < 0 ||
    pair.feePercentage >= 100 ||
    !isSafeSats(pair.lockupMinerFeeSats) ||
    !isSafeSats(pair.claimMinerFeeSats)
  ) {
    return { ok: false, code: "invalid_input", reason: "Invalid Boltz reverse pair parameters" };
  }

  if (!isPositiveSafeSats(params.claimMinerFeeSats)) {
    return { ok: false, code: "invalid_input", reason: "claimMinerFeeSats must be a positive safe integer" };
  }
  const cashuMeltFeeReserveSats = params.cashuMeltFeeReserveSats ?? 0;
  if (!isSafeSats(cashuMeltFeeReserveSats)) {
    return { ok: false, code: "invalid_input", reason: "Invalid cashuMeltFeeReserveSats" };
  }

  const rateFraction = pair.feePercentage / 100;
  const onchainFromInvoice = (invSats: number): { serviceFee: number; lockupSats: number } => {
    const serviceFee = Math.ceil(invSats * rateFraction);
    return {
      serviceFee,
      lockupSats: invSats - serviceFee - pair.lockupMinerFeeSats,
    };
  };

  let invoiceAmountSats: number;
  let boltzServiceFeeSats: number;
  let onchainLockupSats: number;
  let netReceiveOnchainSats: number;

  if (hasReceive) {
    const targetReceive = params.receiveOnchainSats!;
    if (targetReceive < CASHU_ONCHAIN_LIMITS.minDustSats) {
      return {
        ok: false,
        code: "dust_amount",
        reason: `Requested on-chain payout (${targetReceive} sats) is below 546-sat dust floor`,
      };
    }
    const requiredLockup = targetReceive + params.claimMinerFeeSats;
    if (onchainFromInvoice(CASHU_ONCHAIN_LIMITS.maxSats).lockupSats < requiredLockup) {
      return {
        ok: false,
        code: "amount_above_maximum",
        reason: "Required swap invoice amount exceeds 21,000,000 BTC maximum",
      };
    }
    // Invert monotonic `inv - ceil(inv * r) - lockupFee >= requiredLockup` via bounded 51-step binary search.
    let low = 1;
    let high: number = CASHU_ONCHAIN_LIMITS.maxSats;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (onchainFromInvoice(mid).lockupSats >= requiredLockup) {
        high = mid;
      } else {
        low = mid + 1;
      }
    }
    invoiceAmountSats = low;
    const computed = onchainFromInvoice(invoiceAmountSats);
    boltzServiceFeeSats = computed.serviceFee;
    onchainLockupSats = computed.lockupSats;
    netReceiveOnchainSats = onchainLockupSats - params.claimMinerFeeSats;
  } else {
    const budget = params.sendCashuSats!;
    invoiceAmountSats = budget - cashuMeltFeeReserveSats - keysetInputFeeSats;
    if (invoiceAmountSats <= 0) {
      return {
        ok: false,
        code: "amount_below_minimum",
        reason: "sendCashuSats is insufficient to cover Cashu melt fee reserve and input fees",
      };
    }
    const computed = onchainFromInvoice(invoiceAmountSats);
    boltzServiceFeeSats = computed.serviceFee;
    onchainLockupSats = computed.lockupSats;
    netReceiveOnchainSats = onchainLockupSats - params.claimMinerFeeSats;
  }

  if (invoiceAmountSats < pair.minInvoiceSats) {
    return {
      ok: false,
      code: "amount_below_minimum",
      reason: `Swap invoice amount (${invoiceAmountSats} sats) is below Boltz minimum (${pair.minInvoiceSats} sats)`,
    };
  }
  if (invoiceAmountSats > pair.maxInvoiceSats) {
    return {
      ok: false,
      code: "amount_above_maximum",
      reason: `Swap invoice amount (${invoiceAmountSats} sats) exceeds Boltz maximum (${pair.maxInvoiceSats} sats)`,
    };
  }
  if (netReceiveOnchainSats < CASHU_ONCHAIN_LIMITS.minDustSats) {
    return {
      ok: false,
      code: "dust_amount",
      reason: `Net on-chain payout (${netReceiveOnchainSats} sats) after swap and miner fees is below 546-sat dust floor`,
    };
  }

  const totalCashuSats = invoiceAmountSats + cashuMeltFeeReserveSats + keysetInputFeeSats;
  if (totalCashuSats > CASHU_ONCHAIN_LIMITS.maxSats) {
    return { ok: false, code: "amount_above_maximum", reason: "Total Cashu amount exceeds 21,000,000 BTC" };
  }
  const totalFeeSats = totalCashuSats - netReceiveOnchainSats;
  const totalFeePercent = Number(((totalFeeSats / totalCashuSats) * 100).toFixed(4));
  if (totalFeeSats * 100 > totalCashuSats * maxTotalFeePercent) {
    return {
      ok: false,
      code: "fee_above_cap",
      reason: `Total withdrawal fee (${totalFeeSats} sats, ${totalFeePercent.toFixed(2)}%) exceeds ${maxTotalFeePercent}% safety cap`,
    };
  }

  return {
    ok: true,
    quote: {
      route: "boltz_reverse_swap",
      totalCashuSats,
      invoiceAmountSats,
      onchainLockupSats,
      netReceiveOnchainSats,
      boltzServiceFeeSats,
      boltzLockupMinerFeeSats: pair.lockupMinerFeeSats,
      claimMinerFeeSats: params.claimMinerFeeSats,
      cashuMeltFeeReserveSats,
      keysetInputFeeSats,
      totalFeeSats,
      totalFeePercent,
    },
  };
}

/** Encodes a deterministic UTF-8 label for swap logs without control characters. */
export function formatCashuL1WithdrawalSummary(quote: CashuL1WithdrawalQuote, destinationAddress: string): string {
  const safeDest = utf8Encode(destinationAddress).length <= 128 ? destinationAddress.trim() : destinationAddress.slice(0, 64);
  return `Cashu L1 withdrawal (${quote.route}): send ${quote.totalCashuSats} sats -> receive ${quote.netReceiveOnchainSats} sats at ${safeDest} (total fee ${quote.totalFeeSats} sats)`;
}
