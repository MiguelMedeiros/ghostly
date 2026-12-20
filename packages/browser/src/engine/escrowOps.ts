import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex as toHex, bytesToNumberBE, hexToBytes as fromHex, numberToBytesBE } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32m } from "@scure/base";
import {
  ESCROW_LIMITS,
  ESCROW_ROLES,
  PLS_MARKET_KIND,
  PlsEscrowError,
  RateWindow,
  buildPlsUnsignedContract,
  buildSignedEscrowPsbtMetadata,
  bytesEqual,
  checkEscrowAddressReuse,
  checkStatusCard,
  computeTaprootKeyPathSighash,
  concatBytes,
  createEscrowMachineState,
  decodeBitcoinAddress,
  decodeEscrowPsbt,
  decodeTx,
  derivePlsEscrowTaproot,
  encodeEscrowFrame,
  encodeTx,
  escrowXonlyPubkeyFromSecret,
  estimateEscrowSpendVsize,
  extractFenceBodies,
  formatPlsMarketBlock,
  hasAllJoinedPrerequisites,
  isUnpinnedEscrowPeer,
  isZ32Key,
  normalizeEscrowXonlyPubkey,
  parseEscrowFrame,
  parsePlsMarketBlock,
  plsHashFromJsonHex,
  randomBytes,
  reduceEscrowState,
  reducePlsMarketListings,
  signEscrowCancel,
  signEscrowDispute,
  signEscrowPayoutBind,
  signEscrowRoleBind,
  signEscrowSettled,
  signEscrowTapscriptSpend,
  signPlsContractDigest,
  signPlsMarketListing,
  statusCardText,
  toBase64Url,
  txHash,
  utf8Encode,
  validateEscrowPayoutAddress,
  validateEscrowSpendPlan,
  verifyEscrowAddress,
  verifyEscrowCosign,
  type ButtonsCard,
  type CardLink,
  type EscrowCard,
  type EscrowCollateralType,
  type EscrowCosignFrame,
  type EscrowDisputeFrame,
  type EscrowErrorCode,
  type EscrowEvidenceWire,
  type EscrowJoinFrame,
  type EscrowMachineState,
  type EscrowNetwork,
  type EscrowOutput,
  type EscrowPolicyOptions,
  type EscrowProposeFrame,
  type EscrowPsbtMetaWire,
  type EscrowRole,
  type EscrowSpendIntent,
  type EscrowState,
  type EscrowUtxo,
  type EscrowWireFrame,
  type PlsEscrowTaprootTree,
  type PlsMarketListingFrame,
  type PlsMarketListingType,
  type PlsMarketSourcedEntry,
  type PlsTaprootLeaf,
  type Tx,
  type TxOutput,
} from "@ghostly/core";
import { ESCROW_MARKET_SEED_KEY, ESCROW_MASTER_SEED_KEY, STORES, store, transact, wrap } from "../shared/idb";
import { buttonPress } from "../shared/buttons";
import { carriesEscrowBlock, isPurePlsEscrowEnvelope } from "../shared/plsEscrowFilter";
import type { StoredMessage } from "../shared/types";
import { openSecret, sealSecret, whenDataKeyDropped, type SealedSecret } from "./dataKey";
import {
  EscrowEsploraClient,
  EscrowExplorerError,
  assertAllowedEscrowNetwork,
  escrowExplorerTxUrl,
  normalizeEscrowEsploraUrl,
} from "./escrowEsplora";
import { ESCROW_APPROVALS_KEY, ESCROW_RECORDS_KEY } from "./escrowLazy";
import type { GhostlyNode } from "./node";
import { LIMITED_MODE_ERROR, participationKeyOf } from "./nodeTypes";

export { ESCROW_MARKET_SEED_KEY, ESCROW_MASTER_SEED_KEY };

/** Minimum Bitcoin Mainnet settlement fee rate in sat/vB (`>= 1 sat/vB` relay floor). */
export const MAINNET_MIN_SETTLEMENT_SAT_PER_VB = 1;
/** Maximum Bitcoin Mainnet settlement fee rate accepted from live Esplora `/fee-estimates` or per-call `feeRate` (sat/vB). */
export const MAINNET_MAX_SETTLEMENT_SAT_PER_VB = 500;
/** Safe fallback Bitcoin Mainnet settlement fee rate (sat/vB) when `/fee-estimates` returns no positive entries. */
export const MAINNET_FALLBACK_SETTLEMENT_SAT_PER_VB = 2;
/** Bitcoin consensus P2TR Taproot output dust floor in satoshis (`ESCROW_LIMITS.p2trOutputDustSats` = 546 is `>= 330`). */
export const TAPROOT_CONSENSUS_DUST_SATS = 330;

function addrProofNet(network: EscrowNetwork): "mainnet" | "testnet" {
  return network === "bitcoin" ? "mainnet" : "testnet";
}

function satsUnitWord(network: EscrowNetwork): "sats" | "test sats" {
  return network === "bitcoin" ? "sats" : "test sats";
}

export function clampMainnetSettlementFeeRate(rawEstimate: number | undefined): number {
  if (typeof rawEstimate !== "number" || !Number.isFinite(rawEstimate) || rawEstimate <= 0) {
    return MAINNET_FALLBACK_SETTLEMENT_SAT_PER_VB;
  }
  return Math.min(
    MAINNET_MAX_SETTLEMENT_SAT_PER_VB,
    Math.max(MAINNET_MIN_SETTLEMENT_SAT_PER_VB, rawEstimate),
  );
}

const ESCROW_USED_ADDRESSES_KEY = "escrowUsedAddresses";
const ESCROW_PROCESSED_MSGS_KEY = "escrowProcessedMsgs";
/**
 * The messages whose frames are all held for a frame not read yet, oldest first: left out of the processed list and
 * read again by the next start (`rereadHeldMessages`), since a plain start reads no history and held frames live in memory.
 */
const ESCROW_HELD_MSGS_KEY = "escrowHeldMsgs";
/** At most this many messages wait with held frames (the oldest is dropped), in memory and in `ESCROW_HELD_MSGS_KEY`. */
const MAX_HELD_MESSAGES = 512;

/** A message whose frames are all held, and when it was first held (the hold's TTL counts from then, across restarts). */
interface HeldMessageRef {
  linkId: string;
  messageId: string;
  heldAt: number;
}

/** `ESCROW_HELD_MSGS_KEY`'s rows that are well formed, the newest `MAX_HELD_MESSAGES`. */
function storedHeldMessages(raw: unknown): HeldMessageRef[] {
  if (!Array.isArray(raw)) return [];
  const out: HeldMessageRef[] = [];
  for (const item of raw.slice(-MAX_HELD_MESSAGES) as Partial<HeldMessageRef>[]) {
    if (
      item &&
      typeof item.linkId === "string" &&
      typeof item.messageId === "string" &&
      typeof item.heldAt === "number" &&
      Number.isFinite(item.heldAt)
    ) {
      out.push({ linkId: item.linkId, messageId: item.messageId, heldAt: Math.min(item.heldAt, Date.now()) });
    }
  }
  return out;
}

const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const BASE_POLL_MS = 15_000;
const MAX_BACKOFF_MS = 120_000;
const APPROVAL_TTL_MS = 30 * 60_000;
/** New escrow proposals kept from one member of one chat in a minute, and never joined at once (as payment requests). */
const PROPOSALS_PER_MINUTE = 20;
const OPEN_PROPOSALS = 50;
/**
 * A proposal of mine said again to a group's newcomer while the current epoch's key has not arrived: asked again this
 * often, this many times (a minute), then left to the next change of the roster.
 */
const NEWCOMER_RETRY_MS = 5_000;
const NEWCOMER_RETRIES = 12;

/**
 * Esplora poll interval for an escrow that has gone `quietMs` without a change: 15 s right after one, then backing
 * off so an escrow left joined, funded or disputed for days does not read the same address every 15 s. Frames about
 * the escrow reset the quiet time and poll at once.
 */
function watchIntervalMs(state: EscrowMachineState["state"], quietMs: number): number {
  // Nobody is expected to pay a cancelled escrow: read its address only at the slow pace.
  if (state === "cancelled") return quietMs < 24 * 60 * 60_000 ? 5 * 60_000 : 60 * 60_000;
  if (quietMs < 10 * 60_000) return BASE_POLL_MS;
  if (quietMs < 60 * 60_000) return 60_000;
  if (quietMs < 24 * 60 * 60_000) return 5 * 60_000;
  return state === "joined" ? 60 * 60_000 : 15 * 60_000;
}

/** The longest wait the watcher gives an escrow between two looks: its slowest pace, or the backoff after failures. */
const MAX_WATCH_WAIT_MS = Math.max(60 * 60_000, MAX_BACKOFF_MS);

/**
 * When the watcher looks at `rec` next (undefined: never set). A time further off than the wait it was given is a
 * device clock set back (NTP, a manual change): it is due now, not held for the whole step.
 */
function nextPollOf(rec: EscrowStoredRecord, now: number): number | undefined {
  const at = rec.nextPollAt;
  if (at === undefined) return undefined;
  const given = rec.pollWaitMs;
  const wait =
    typeof given === "number" && Number.isFinite(given) && given >= 0
      ? Math.min(given, MAX_WATCH_WAIT_MS)
      : MAX_WATCH_WAIT_MS;
  return at - now > wait ? now : at;
}

export type EscrowGatedAction = "fund" | "release" | "refund" | "arbitrate" | "sweep";

export interface EscrowStoredRecord {
  id: string;
  linkId: string;
  machine: EscrowMachineState;
  cardMessageId?: string;
  cardOwnerIsMe: boolean;
  allowSharedAddress?: boolean;
  esploraUrl?: string;
  addressMismatch: boolean;
  addressMismatchReason?: string;
  claimedCardAddress?: string;
  /**
   * Set when the proposer's card shows an address this engine does not derive. Unlike `addressMismatch` it refuses only
   * what a card's address can mislead (join, contract signing, funding), never a spend or the watcher: those use the
   * address derived here.
   */
  cardAddressMismatchReason?: string;
  usesFallbackPayout?: boolean;
  payoutSweptTxid?: string;
  explorerUrls: string[];
  rejectedFrames: number;
  pollFailures: number;
  lastPolledAt?: number;
  nextPollAt?: number;
  /** The wait `nextPollAt` was set with; a record stored without it is held to the longest wait the watcher gives. */
  pollWaitMs?: number;
  /**
   * My own proposal in a private group: the message its `escrow.propose` went in, said again to a member let in while
   * it is still `proposed` (`groupMembersChanged`), and the frame's `deadlineAt`, past which it is not.
   */
  ownProposal?: { messageId: string; deadlineAt?: number };
}

export interface PendingEscrowApproval {
  approvalId: string;
  nonce: string;
  commitment: string;
  escrowId: string;
  escrowLinkId: string;
  ownerLinkId: string;
  ownerPeerKey?: string;
  messageId: string;
  action: EscrowGatedAction;
  network: EscrowNetwork;
  amountSats: number;
  feeSats: number;
  outputs: EscrowOutput[];
  status: "pending" | "approved" | "rejected";
  consumed: boolean;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: string;
}

export interface EscrowSummaryView {
  id: string;
  linkId: string;
  title: string;
  state: EscrowState;
  network: EscrowNetwork;
  /** The Esplora explorer this escrow reads (normalized), when it was given its own; its tx links point there. */
  esploraUrl?: string;
  collateralType: EscrowCollateralType;
  amountSats: number;
  sellerBondSats: number;
  totalCollateralSats: number;
  minConfirmations: number;
  confirmations: number;
  timelockBlocks: number;
  termsHash: string;
  recomputedAddress?: string;
  addressMismatch: boolean;
  addressMismatchReason?: string;
  myRole?: EscrowRole;
  cardMessageId?: string;
  fundingTxid?: string;
  fundingVout?: number;
  settlementTxid?: string;
  resolution?: EscrowSpendIntent;
  activeProposalId?: string;
  activeProposalIntent?: EscrowSpendIntent;
  disputeOpenedBy?: "buyer" | "seller";
  disputeReason?: string;
  evidenceNames?: string[];
  cancelReason?: string;
  boundKeysCount?: number;
  fallbackPayoutAddress?: string;
  canSweepFallbackPayout?: boolean;
  payoutSweptTxid?: string;
  roleSlots?: Record<
    EscrowRole,
    {
      label: string;
      bound: boolean;
      signed: boolean;
      open: boolean;
      isMe?: boolean;
    }
  >;
  updatedAt: number;
}

export interface EscrowView extends EscrowSummaryView {
  roles: EscrowMachineState["roles"];
  verifiedUtxos: EscrowUtxo[];
  peerClaimedTxid?: string;
  activeProposal?: EscrowCosignFrame;
  clientProposal?: EscrowCosignFrame;
  arbitratorProposal?: EscrowCosignFrame;
  dispute?: EscrowDisputeFrame;
  explorerUrls: string[];
  rejectedFrames: number;
  /** `escrowStatus({ refresh: true })` only: the refresh reached no explorer, and the state above is the stored one. */
  refreshError?: EscrowRefreshError;
}

/** Why a refresh kept the stored state: the explorer asked, what went wrong, and when one last answered. */
export interface EscrowRefreshError {
  code: "explorer_unreachable" | "explorer_error";
  explorer?: string;
  message: string;
  /** When an explorer last answered for this escrow on this device (ms since the epoch), if one ever did. */
  lastRefreshedAt?: number;
}

export interface EscrowProposeRequest {
  linkId: string;
  id?: string;
  title: string;
  network?: EscrowNetwork;
  collateralType?: EscrowCollateralType;
  amountSats: number;
  sellerBondSats?: number;
  minConfirmations?: number;
  timelockBlocks?: number;
  deadlineAt?: number;
  terms?: string;
  termsHash?: string;
  termsFileId?: string;
  role?: "buyer";
  sellerPeer?: string;
  arbitratorPeer?: string;
  payoutAddress?: string;
  allowSharedAddress?: boolean;
  esploraUrl?: string;
}

export interface EscrowJoinRequest {
  linkId: string;
  id: string;
  role: EscrowRole;
  payoutAddress?: string;
  allowSharedAddress?: boolean;
  esploraUrl?: string;
}

export interface EscrowFundRequest {
  id: string;
  linkId?: string;
  amountSats?: number;
  txHex?: string;
  feeRate?: number;
  allowSharedAddress?: boolean;
  esploraUrl?: string;
  ownerLinkId?: string;
  autoApproveSats?: number;
  approvalId?: string;
  confirmedOwner?: boolean;
  /**
   * With `confirmedOwner`: the miner fee the confirmed preview showed, the most this deposit may pay. One the wallet now
   * prices higher is not sent: the call answers `approval_required` again with the new fee. Left out, no such cap.
   */
  maxFeeSats?: number;
  waitForApproval?: boolean;
  approvalTimeoutMs?: number;
}

export interface EscrowSettleRequest {
  id: string;
  linkId?: string;
  proposalId?: string;
  deliveryDigest?: string;
  deliveryFileId?: string;
  feeRate?: number;
  maxFeePercent?: number;
  useCsvRecovery?: boolean;
  esploraUrl?: string;
  ownerLinkId?: string;
  autoApproveSats?: number;
  approvalId?: string;
  confirmedOwner?: boolean;
  waitForApproval?: boolean;
  approvalTimeoutMs?: number;
}

export interface EscrowDisputeRequest {
  id: string;
  linkId?: string;
  reason: string;
  evidence?: EscrowEvidenceWire[];
  requestedSplit?: { role: "buyer" | "seller"; sats: number }[];
}

export interface EscrowArbitrateRequest {
  id: string;
  linkId?: string;
  award?: "buyer" | "seller";
  outputs?: EscrowOutput[];
  restTo?: string;
  proposalId?: string;
  feeRate?: number;
  maxFeePercent?: number;
  esploraUrl?: string;
  ownerLinkId?: string;
  autoApproveSats?: number;
  approvalId?: string;
  confirmedOwner?: boolean;
  waitForApproval?: boolean;
  approvalTimeoutMs?: number;
}

export interface EscrowSweepRequest {
  id: string;
  linkId?: string;
  toAddress?: string;
  feeRate?: number;
  maxFeePercent?: number;
  esploraUrl?: string;
  ownerLinkId?: string;
  autoApproveSats?: number;
  approvalId?: string;
  confirmedOwner?: boolean;
  waitForApproval?: boolean;
  approvalTimeoutMs?: number;
}

export interface EscrowMarketPostRequest {
  linkId: string;
  id?: string;
  listingType: PlsMarketListingType;
  title: string;
  summary?: string;
  description?: string;
  priceSats?: number | null;
}

export interface EscrowActionResult {
  status: "completed" | "proposed" | "pending_owner_approval" | "approval_required";
  escrow: EscrowView;
  txid?: string;
  proposalId?: string;
  messageId?: string;
  pendingApproval?: {
    approvalId: string;
    nonce: string;
    ownerLinkId: string;
    messageId: string;
    action: EscrowGatedAction;
    amountSats: number;
    feeSats: number;
    outputs: EscrowOutput[];
  };
  preview?: {
    escrowId: string;
    action: EscrowGatedAction;
    network: EscrowNetwork;
    amountSats: number;
    feeSats: number;
    outputs: EscrowOutput[];
    /** The open proposal a confirm co-signs; the confirm names it as `proposalId`. Absent when it proposes a new spend. */
    proposalId?: string;
  };
}

export interface EscrowCommandResult {
  escrow: EscrowView;
  messageId?: string;
  cardMessageId?: string;
}

export interface EscrowMarketPostResult {
  listing: PlsMarketListingFrame;
  messageId: string;
}

/**
 * `escrowMarketClose` of an id that names no listing of mine in that chat or group (a typo, another member's listing,
 * one that was never posted there): nothing is posted. The CLI answers it as `not_found`.
 */
export class MarketListingNotFoundError extends Error {
  readonly listingId: string;

  constructor(listingId: string) {
    super(`No active marketplace listing of yours with id ${JSON.stringify(listingId)} in this chat or group`);
    this.name = "MarketListingNotFoundError";
    this.listingId = listingId;
  }
}

function generateEscrowId(): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(16);
  let suffix = "";
  for (const b of bytes) suffix += alphabet[b % alphabet.length];
  return `esc_${suffix}`;
}

function generateProposalId(): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(12);
  let suffix = "";
  for (const b of bytes) suffix += alphabet[b % alphabet.length];
  return `sp_${suffix}`;
}

function generateMarketId(): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(10);
  let suffix = "";
  for (const b of bytes) suffix += alphabet[b % alphabet.length];
  return `pls-${suffix}`;
}

function deriveScalar32(domain: string, seedHex: string, ...parts: string[]): Uint8Array {
  for (let counter = 0; counter < 256; counter++) {
    const preimage = `${domain}\n${seedHex}\n${parts.join("\n")}\n${counter}`;
    const hash = sha256(utf8Encode(preimage));
    const scalar = bytesToNumberBE(hash);
    if (scalar > 0n && scalar < SECP256K1_ORDER) {
      return hash;
    }
  }
  throw new Error("Failed to derive valid secp256k1 key");
}

export interface DerivedTaprootKeyPathPayout {
  internalXonly: Uint8Array;
  tweakedXonly: Uint8Array;
  tweakedSecretKey: Uint8Array;
  scriptPubKey: Uint8Array;
  address: string;
}

/**
 * Derives a BIP-341 key-path P2TR output key and its signing scalar.
 * Negates `d0` when `d0 * G` has odd Y so `d * G === lift_x(internalXonly)`.
 * When `options?.tweaked !== false` (default), adds `TapTweak(internalXonly)` (BIP-86);
 * when `options?.tweaked === false`, derives the legacy `v1.16.0` untweaked key-path scalar directly.
 */
export function deriveTaprootKeyPathPayout(
  secretKey: Uint8Array,
  network: EscrowNetwork,
  options?: { tweaked?: boolean },
): DerivedTaprootKeyPathPayout {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) {
    throw new PlsEscrowError("invalid_pubkey", "Taproot payout secret key must be 32 bytes");
  }
  const d0 = bytesToNumberBE(secretKey);
  if (d0 <= 0n || d0 >= SECP256K1_ORDER) {
    throw new PlsEscrowError("invalid_pubkey", "Taproot payout secret key scalar out of range");
  }
  const internalPointFull = secp256k1.Point.BASE.multiply(d0);
  const internalXonly = numberToBytesBE(internalPointFull.x, 32);
  const evenScalar = (internalPointFull.y & 1n) === 1n ? SECP256K1_ORDER - d0 : d0;

  let tweakedSecretKey: Uint8Array;
  let tweakedXonly: Uint8Array;
  if (options?.tweaked === false) {
    tweakedSecretKey = numberToBytesBE(evenScalar, 32);
    tweakedXonly = internalXonly;
  } else {
    const tweak = schnorr.utils.taggedHash("TapTweak", internalXonly);
    const tweakScalar = bytesToNumberBE(tweak);
    if (tweakScalar === 0n || tweakScalar >= SECP256K1_ORDER) {
      throw new Error("TapTweak scalar out of curve order");
    }
    const tweakedScalar = (evenScalar + tweakScalar) % SECP256K1_ORDER;
    if (tweakedScalar === 0n) {
      throw new Error("Tweaked Taproot secret key is zero");
    }
    tweakedSecretKey = numberToBytesBE(tweakedScalar, 32);
    const outputPoint = secp256k1.Point.BASE.multiply(tweakedScalar);
    if (outputPoint.equals(secp256k1.Point.ZERO)) {
      throw new Error("Tweaked Taproot output point at infinity");
    }
    tweakedXonly = numberToBytesBE(outputPoint.x, 32);
  }
  const scriptPubKey = concatBytes(Uint8Array.of(0x51, 0x20), tweakedXonly);
  const hrp = network === "bitcoin" ? "bc" : network === "regtest" ? "bcrt" : "tb";
  const address = bech32m.encode(hrp, [1, ...bech32m.toWords(tweakedXonly)]);
  return {
    internalXonly,
    tweakedXonly,
    tweakedSecretKey,
    scriptPubKey,
    address,
  };
}

function p2trAddressFromSecret(secretKey: Uint8Array, network: EscrowNetwork): string {
  return deriveTaprootKeyPathPayout(secretKey, network).address;
}

/**
 * The network an on-chain payment to (or from) an `escrowNetwork` escrow is addressed on for a wallet source that
 * reports `sourceNetwork`, or `undefined` when that source is on another chain. The target carries the source's own
 * name for the chain, which is what the source checks before it builds anything. A custom signet is named by its
 * source: the in-app BDK wallet on Mutinynet says `mutinynet`, Bitcoin Core on a Mutinynet node says `signet` (a BDK
 * wallet that says `signet` is on the public signet, another chain).
 */
export function escrowWalletNetwork<N extends string>(
  sourceNetwork: N,
  escrowNetwork: EscrowNetwork,
  sourceId?: string,
): N | undefined {
  switch (escrowNetwork) {
    case "bitcoin":
      return sourceNetwork === "bitcoin" || sourceNetwork === "mainnet" ? sourceNetwork : undefined;
    case "regtest":
    case "signet":
      return sourceNetwork === escrowNetwork ? sourceNetwork : undefined;
    case "testnet":
    case "testnet4":
      return sourceNetwork === "testnet" || sourceNetwork === "testnet4" ? sourceNetwork : undefined;
    case "mutinynet":
      return sourceNetwork === "mutinynet" || (sourceNetwork === "signet" && sourceId !== "bdk") ? sourceNetwork : undefined;
    default:
      return undefined;
  }
}

/** Builds and self-verifies a BIP-341 key-path sweep transaction spending `utxos` at `secretKey`'s P2TR output. */
export function buildSignedTaprootKeyPathSweepTx(params: {
  secretKey: Uint8Array;
  network: EscrowNetwork;
  utxos: readonly EscrowUtxo[];
  toAddress: string;
  feeRate?: number;
  maxFeePercent?: number;
  tweaked?: boolean;
  allowMainnet?: boolean;
}): {
  txHex: string;
  txid: string;
  feeSats: number;
  outputSats: number;
  totalInputSats: number;
  outputs: EscrowOutput[];
  tweakedXonly: Uint8Array;
} {
  if (params.utxos.length === 0) {
    throw new PlsEscrowError("invalid_transition", "No unspent payout UTXOs found to sweep");
  }
  if (params.utxos.length > ESCROW_LIMITS.maxUtxos) {
    throw new PlsEscrowError("invalid_psbt_or_tx", `Too many payout UTXOs (${params.utxos.length})`);
  }
  if (
    params.feeRate !== undefined &&
    (!Number.isFinite(params.feeRate) || params.feeRate < ESCROW_LIMITS.minRelaySatPerVb)
  ) {
    throw new PlsEscrowError(
      "fee_below_relay_floor",
      `feeRate must be >= ${ESCROW_LIMITS.minRelaySatPerVb} sat/vB`,
    );
  }
  if (
    params.network === "bitcoin" &&
    params.feeRate !== undefined &&
    params.feeRate > MAINNET_MAX_SETTLEMENT_SAT_PER_VB
  ) {
    throw new PlsEscrowError(
      "fee_above_cap",
      `Mainnet feeRate (${params.feeRate} sat/vB) exceeds safety cap (${MAINNET_MAX_SETTLEMENT_SAT_PER_VB} sat/vB)`,
    );
  }
  const destCheck = validateEscrowPayoutAddress(params.toAddress, params.network, {
    allowMainnet: params.allowMainnet,
  });
  if (!destCheck.ok) {
    throw new PlsEscrowError(destCheck.code, destCheck.reason);
  }
  const kp = deriveTaprootKeyPathPayout(params.secretKey, params.network, {
    tweaked: params.tweaked,
  });
  if (destCheck.address.toLowerCase() === kp.address.toLowerCase()) {
    throw new PlsEscrowError(
      "invalid_address",
      "Sweep destination must be an external wallet address, not the fallback payout address itself",
    );
  }
  const destInfo = decodeBitcoinAddress(destCheck.address, addrProofNet(params.network));
  const destSpk = destInfo.scriptPubKey;

  const totalInputSats = params.utxos.reduce((sum, u) => sum + u.sats, 0);
  const baseInputs = params.utxos.map((u) => ({
    txid: fromHex(u.txid.toLowerCase()).slice().reverse(),
    vout: u.vout,
    scriptSig: new Uint8Array(0),
    sequence: 0xfffffffd,
    witness: [] as Uint8Array[],
  }));
  const minOutSats = Math.max(
    TAPROOT_CONSENSUS_DUST_SATS,
    destInfo.type === "p2tr" ? ESCROW_LIMITS.p2trOutputDustSats : ESCROW_LIMITS.dustSats,
  );
  const dummyOut: TxOutput = { value: BigInt(minOutSats), script: destSpk };
  const baseBytes = encodeTx({ version: 2, lockTime: 0, inputs: baseInputs, outputs: [dummyOut] }).length;
  const totalBytes = encodeTx({
    version: 2,
    lockTime: 0,
    inputs: baseInputs.map((i) => ({ ...i, witness: [new Uint8Array(64)] })),
    outputs: [dummyOut],
  }).length;
  const vsize = Math.ceil((baseBytes * 3 + totalBytes) / 4);
  const rate = Math.max(
    ESCROW_LIMITS.minRelaySatPerVb,
    params.feeRate ?? (params.network === "bitcoin" ? MAINNET_FALLBACK_SETTLEMENT_SAT_PER_VB : 1.2),
  );
  const feeSats = Math.ceil(vsize * rate);
  const maxFeePct = params.maxFeePercent ?? ESCROW_LIMITS.defaultMaxFeePercent;
  const feeCapSats = Math.max(Math.ceil(vsize * 2.5), Math.floor((totalInputSats * maxFeePct) / 100));
  if (feeSats > feeCapSats) {
    throw new PlsEscrowError(
      "fee_above_cap",
      `Sweep miner fee (${feeSats} sats) exceeds safety cap (${feeCapSats} sats)`,
    );
  }
  const outputSats = totalInputSats - feeSats;
  if (outputSats < minOutSats) {
    throw new PlsEscrowError(
      "dust_amount",
      `Sweep output (${outputSats} sats after ${feeSats}-sat fee) is below ${minOutSats}-sat dust floor`,
    );
  }

  const unsignedTx: Tx = {
    version: 2,
    lockTime: 0,
    inputs: baseInputs,
    outputs: [{ value: BigInt(outputSats), script: destSpk }],
  };
  const prevouts: TxOutput[] = params.utxos.map((u) => ({
    value: BigInt(u.sats),
    script: kp.scriptPubKey,
  }));
  const signedInputs = unsignedTx.inputs.map((inp, idx) => {
    const sighash = computeTaprootKeyPathSighash(unsignedTx, prevouts, idx);
    const sig = schnorr.sign(sighash, kp.tweakedSecretKey);
    if (!schnorr.verify(sig, sighash, kp.tweakedXonly)) {
      throw new PlsEscrowError(
        "invalid_signature",
        `BIP-341 key-path Schnorr signature self-verification failed for input ${idx}`,
      );
    }
    return { ...inp, witness: [sig] };
  });
  const finalizedTx: Tx = { ...unsignedTx, inputs: signedInputs };
  const outputs: EscrowOutput[] = [{ address: destCheck.address, sats: outputSats }];
  return {
    txHex: toHex(encodeTx(finalizedTx)),
    txid: toHex(Uint8Array.from(txHash(finalizedTx)).reverse()),
    feeSats,
    outputSats,
    totalInputSats,
    outputs,
    tweakedXonly: kp.tweakedXonly,
  };
}

/**
 * The intent of the verified proposal whose transaction is `settlementTxid` (its PSBT's unsigned tx has that txid), or
 * `undefined` when no proposal held here is that spend: a CSV recovery, or a spend signed outside these proposals.
 */
function settlementResolutionOf(m: EscrowMachineState, settlementTxid: string): EscrowSpendIntent | undefined {
  const want = settlementTxid.toLowerCase();
  for (const proposal of [m.activeProposal, m.arbitratorProposal, m.clientProposal]) {
    if (!proposal) continue;
    for (const meta of proposal.psbtsMetadata) {
      const decoded = decodeEscrowPsbt(meta.psbtHex);
      if (decoded.ok && toHex(Uint8Array.from(txHash(decoded.psbt.tx)).reverse()) === want) return proposal.intent;
    }
  }
  return undefined;
}

function roleMayHaveReceivedSettlement(
  m: EscrowMachineState,
  role: "buyer" | "seller",
  payoutAddress: string,
): boolean {
  // A spend made outside the verified proposals may have paid anyone.
  if (m.resolution === undefined) return true;
  const lowerAddr = payoutAddress.toLowerCase();
  const matchingProposal =
    m.resolution === "dispute_award"
      ? (m.arbitratorProposal ??
          (m.activeProposal?.intent === "dispute_award" ? m.activeProposal : undefined))
      : m.activeProposal?.intent === m.resolution
        ? m.activeProposal
        : m.clientProposal?.intent === m.resolution
          ? m.clientProposal
          : undefined;
  if (matchingProposal && matchingProposal.outputs.length > 0) {
    return matchingProposal.outputs.some(
      (o) => o.sats > 0 && o.address.toLowerCase() === lowerAddr,
    );
  }
  if (m.resolution === "release") return role === "seller";
  if (m.resolution === "refund") return role === "buyer";
  return true;
}

function approvalCommitment(params: {
  escrowId: string;
  action: EscrowGatedAction;
  network: EscrowNetwork;
  amountSats: number;
  feeSats: number;
  outputs: readonly EscrowOutput[];
  nonce?: string;
}): string {
  return plsHashFromJsonHex({
    action: params.action,
    amountSats: params.amountSats,
    escrowId: params.escrowId,
    feeSats: params.feeSats,
    network: params.network,
    ...(params.nonce !== undefined && { nonce: params.nonce }),
    outputs: params.outputs.map((o) => ({ address: o.address.toLowerCase(), sats: o.sats })),
  });
}

/** Core's one fence scan, the same the timeline filter and PLS Escrow Studio read messages with. */
function extractFencedBodies(text: string, fenceInfo: string): string[] | null {
  return extractFenceBodies(text, fenceInfo);
}

function normalizeSlotPeer(peer: string | undefined, role: EscrowRole): string {
  const trimmed = peer?.trim();
  if (!trimmed || trimmed === "*") return `open:${role}`;
  return trimmed;
}

/** Formats an `EscrowWireFrame` inside a ```` ```pls-escrow ```` fenced markdown block (wire-compatible with `pls --via ghostly`). */
export function formatPlsEscrowBlock(frame: EscrowWireFrame, summary?: string): string {
  const wire = encodeEscrowFrame(frame);
  const prefix = summary?.trim() ? `${summary.trim()}\n` : "";
  return `${prefix}\`\`\`pls-escrow\n${wire}\n\`\`\``;
}

/** Extracts and parses a single top-level ```` ```pls-escrow ```` fenced protocol block from chat or group text. */
export function parsePlsEscrowBlock(
  text: string,
  now = Date.now(),
  options?: EscrowPolicyOptions,
): { ok: true; frame: EscrowWireFrame } | { ok: false; code: EscrowErrorCode; reason: string } {
  if (typeof text !== "string" || utf8Encode(text).length > ESCROW_LIMITS.maxFrameBytes * 2) {
    return { ok: false, code: "invalid_frame", reason: "pls-escrow message is empty or exceeds size limit" };
  }
  const bodies = extractFencedBodies(text, "pls-escrow");
  if (!bodies || bodies.length === 0) {
    return { ok: false, code: "invalid_frame", reason: "No top-level ```pls-escrow fenced block found" };
  }
  if (bodies.length > 1) {
    return { ok: false, code: "invalid_frame", reason: "Multiple ```pls-escrow blocks in one message are rejected" };
  }
  return parseEscrowFrame(bodies[0]!.trim(), now, options);
}

function extractInlineEscrowCards(text: string): Record<string, unknown>[] {
  if (typeof text !== "string" || !text.includes("```pls-escrow-card")) return [];
  const bodies = extractFencedBodies(text, "pls-escrow-card");
  if (!bodies) return [];
  const out: Record<string, unknown>[] = [];
  for (const body of bodies) {
    try {
      const parsed = JSON.parse(body.trim()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed inline card preview.
    }
  }
  return out;
}

/** Co-signs a 1-of-2 PSBT candidate from `psbtsMetadata` using `@ghostly/core`'s `decodeEscrowPsbt` + `verifyEscrowCosign`. */
function finalizeCosignedEscrowSpend(params: {
  derived: PlsEscrowTaprootTree;
  secretKey: Uint8Array;
  utxos: readonly EscrowUtxo[];
  expectedOutputs: readonly EscrowOutput[];
  psbtsMetadata: readonly EscrowPsbtMetaWire[];
  maxFeePercent?: number;
  allowMainnet?: boolean;
}): {
  complete: boolean;
  finalizedTxHex?: string;
  txid?: string;
  leaf?: PlsTaprootLeaf;
} {
  const myXonly = escrowXonlyPubkeyFromSecret(params.secretKey);
  const spendCheck = validateEscrowSpendPlan(
    {
      derived: params.derived,
      utxos: params.utxos.map((u) => ({ ...u, scriptPubKeyHex: u.scriptPubKeyHex ?? params.derived.scriptPubKeyHex })),
      outputs: params.expectedOutputs,
      maxFeePercent: params.maxFeePercent,
    },
    { allowMainnet: params.allowMainnet },
  );
  if (!spendCheck.ok) {
    throw new PlsEscrowError(spendCheck.code, spendCheck.reason);
  }
  const proofNet = addrProofNet(params.derived.network);
  const expectedSpks = params.expectedOutputs.map(
    (o) => decodeBitcoinAddress(o.address, proofNet).scriptPubKey,
  );
  const utxoByOutpoint = new Map<string, EscrowUtxo>();
  for (const u of params.utxos) {
    utxoByOutpoint.set(`${u.txid.toLowerCase()}:${u.vout}`, u);
  }

  for (const meta of params.psbtsMetadata) {
    const psbtRes = decodeEscrowPsbt(meta.psbtHex);
    if (!psbtRes.ok) {
      throw new PlsEscrowError(psbtRes.code, psbtRes.reason);
    }
    const { psbt } = psbtRes;
    if (psbt.tx.inputs.length !== params.utxos.length) {
      throw new PlsEscrowError("invalid_psbt_or_tx", "PSBT input count does not match verified UTXOs");
    }
    if (psbt.tx.outputs.length !== expectedSpks.length) {
      throw new PlsEscrowError("mismatched_outputs", "PSBT output count does not match proposal outputs");
    }
    for (let j = 0; j < expectedSpks.length; j++) {
      if (
        psbt.tx.outputs[j]!.value !== BigInt(params.expectedOutputs[j]!.sats) ||
        !bytesEqual(psbt.tx.outputs[j]!.script, expectedSpks[j]!)
      ) {
        throw new PlsEscrowError("mismatched_outputs", `PSBT output ${j} does not match proposal outputs`);
      }
    }

    let candidateLeaf: PlsTaprootLeaf | undefined;
    const witnessUtxos: TxOutput[] = [];
    const prevoutValuesSats: number[] = [];

    for (let i = 0; i < psbt.tx.inputs.length; i++) {
      const txIn = psbt.tx.inputs[i]!;
      const psbtIn = psbt.inputs[i]!;
      const displayTxid = toHex(Uint8Array.from(txIn.txid).reverse());
      const u = utxoByOutpoint.get(`${displayTxid}:${txIn.vout}`);
      if (!u || BigInt(u.sats) !== psbtIn.witnessUtxo.value) {
        throw new PlsEscrowError("foreign_utxo", `PSBT input ${i} does not match verified collateral UTXO`);
      }
      if (!bytesEqual(psbtIn.witnessUtxo.script, params.derived.scriptPubKey)) {
        throw new PlsEscrowError("foreign_utxo", "PSBT witness_utxo script does not match escrow contract");
      }
      if (psbtIn.tapLeafScripts.length !== 1) {
        throw new PlsEscrowError("invalid_psbt_or_tx", "PSBT input must carry exactly one Tapscript leaf");
      }
      const lf = psbtIn.tapLeafScripts[0]!;
      const matched = params.derived.leaves.find(
        (l) => bytesEqual(l.script, lf.script) && bytesEqual(l.controlBlock, lf.controlBlock),
      );
      if (!matched || matched.kind === "csv_recovery") {
        throw new PlsEscrowError("invalid_psbt_or_tx", "Invalid Tapscript leaf in co-sign PSBT");
      }
      if (candidateLeaf && candidateLeaf.index !== matched.index) {
        throw new PlsEscrowError("invalid_psbt_or_tx", "Inconsistent Tapscript leaves across PSBT inputs");
      }
      candidateLeaf = matched;
      witnessUtxos.push(psbtIn.witnessUtxo);
      prevoutValuesSats.push(u.sats);
    }

    const leaf = candidateLeaf!;
    if (!leaf.keys.includes(myXonly)) continue;

    const mySigned = signEscrowTapscriptSpend(params.secretKey, psbt.tx, witnessUtxos, leaf.leafHash);
    const sigMapsPerInput: Map<string, Uint8Array>[] = psbt.inputs.map((inp, idx) => {
      const map = new Map<string, Uint8Array>();
      for (const s of inp.tapScriptSigs) {
        if (s.leafHashHex === leaf.leafHashHex && leaf.keys.includes(s.pubkeyXonly)) {
          map.set(s.pubkeyXonly, s.signature);
        }
      }
      map.set(myXonly, fromHex(mySigned.signaturesHex[idx]!));
      return map;
    });

    if (sigMapsPerInput.every((m) => leaf.keys.every((k) => m.has(k)))) {
      const reversedKeys = [...leaf.keys].reverse();
      const finalizedTx: Tx = {
        version: psbt.tx.version,
        lockTime: psbt.tx.lockTime,
        inputs: psbt.tx.inputs.map((inp, idx) => ({
          ...inp,
          witness: [
            ...reversedKeys.map((k) => sigMapsPerInput[idx]!.get(k)!),
            leaf.script,
            leaf.controlBlock,
          ],
        })),
        outputs: psbt.tx.outputs,
      };
      const verified = verifyEscrowCosign({
        derived: params.derived,
        tx: finalizedTx,
        prevoutValuesSats,
        proof: { mode: "finalized_witness" },
      });
      if (!verified.ok) {
        throw new PlsEscrowError(verified.code, verified.reason);
      }
      return {
        complete: true,
        finalizedTxHex: toHex(encodeTx(finalizedTx)),
        txid: toHex(Uint8Array.from(txHash(finalizedTx)).reverse()),
        leaf,
      };
    }
  }

  return { complete: false };
}

/** Builds and signs a unilateral `taproot-csv-v1` recovery transaction after `timelockBlocks` confirmations. */
function buildFinalizedCsvRecoveryTx(params: {
  derived: PlsEscrowTaprootTree;
  secretKey: Uint8Array;
  utxos: readonly EscrowUtxo[];
  outputs: readonly EscrowOutput[];
  maxFeePercent?: number;
  allowMainnet?: boolean;
}): { finalizedTxHex: string; txid: string } {
  const myXonly = escrowXonlyPubkeyFromSecret(params.secretKey);
  const csvLeaf = params.derived.leaves.find(
    (l) => l.kind === "csv_recovery" && l.keys.includes(myXonly),
  );
  if (!csvLeaf) {
    throw new PlsEscrowError("invalid_timelock", "Contract has no buyer CSV recovery leaf");
  }
  const spendCheck = validateEscrowSpendPlan(
    {
      derived: params.derived,
      utxos: params.utxos.map((u) => ({ ...u, scriptPubKeyHex: u.scriptPubKeyHex ?? params.derived.scriptPubKeyHex })),
      outputs: params.outputs,
      candidateLeaves: [csvLeaf],
      maxFeePercent: params.maxFeePercent,
    },
    { allowMainnet: params.allowMainnet },
  );
  if (!spendCheck.ok) {
    throw new PlsEscrowError(spendCheck.code, spendCheck.reason);
  }
  const proofNet = addrProofNet(params.derived.network);
  const unsignedTx: Tx = {
    version: 2,
    lockTime: 0,
    inputs: params.utxos.map((u) => ({
      txid: fromHex(u.txid.toLowerCase()).slice().reverse(),
      vout: u.vout,
      scriptSig: new Uint8Array(0),
      sequence: params.derived.timelockBlocks,
      witness: [],
    })),
    outputs: params.outputs.map((o) => ({
      value: BigInt(o.sats),
      script: decodeBitcoinAddress(o.address, proofNet).scriptPubKey,
    })),
  };
  const witnessUtxos: TxOutput[] = params.utxos.map((u) => ({
    value: BigInt(u.sats),
    script: params.derived.scriptPubKey,
  }));
  const signed = signEscrowTapscriptSpend(params.secretKey, unsignedTx, witnessUtxos, csvLeaf.leafHash);
  const finalizedTx: Tx = {
    ...unsignedTx,
    inputs: unsignedTx.inputs.map((inp, idx) => ({
      ...inp,
      witness: [fromHex(signed.signaturesHex[idx]!), csvLeaf.script, csvLeaf.controlBlock],
    })),
  };
  const verified = verifyEscrowCosign({
    derived: params.derived,
    tx: finalizedTx,
    prevoutValuesSats: params.utxos.map((u) => u.sats),
    proof: { mode: "finalized_witness" },
  });
  if (!verified.ok) {
    throw new PlsEscrowError(verified.code, verified.reason);
  }
  return {
    finalizedTxHex: toHex(encodeTx(finalizedTx)),
    txid: toHex(Uint8Array.from(txHash(finalizedTx)).reverse()),
  };
}

/** The group views one pass has read, by group id (`summaries` reads each escrow's roster several times). */
type GroupViewMemo = Map<string, ReturnType<GhostlyNode["groups"]["view"]>>;

/**
 * Engine manager for WISP 208 (`pls-escrow/1` and `pls-market/1`):
 * - Authenticates inbound frames against Ghostly sender peer/member keys
 * - Independently recomputes Taproot addresses and latches `addressMismatch` on any discrepancy
 * - Polls Signet/Mutinynet/Testnet4 Esplora with bounded concurrency, backoff, and `outspend` settlement proof
 * - Enforces WISP 406 human-in-the-loop owner approval (`escrowAutoApproveSats = 0` default)
 * - Edits live `kind: "escrow"` status cards in-place and manages signed `pls-market/1` listings
 */
export class EscrowOps {
  readonly esplora: EscrowEsploraClient;
  private readonly records = new Map<string, EscrowStoredRecord>();
  private readonly approvals = new Map<string, PendingEscrowApproval>();
  private readonly usedAddresses = new Map<string, string>(); // address -> first contractId
  private readonly proposalsFrom = new Map<string, RateWindow>(); // `${linkId}\n${peer}` -> its proposals lately
  private readonly processedMessageKeys = new Set<string>();
  private readonly acceptedProtocolMsgKeys = new Set<string>();
  private readonly pendingFramesByEscrow = new Map<
    string,
    { messageId: string; senderPeer: string; frame: EscrowWireFrame; queuedAt: number }[]
  >();
  /**
   * Messages with held frames, by message key. `applied`: one of its frames has already changed a record, so reading
   * the message again would refuse that frame as a replay; until then the message is stored in `ESCROW_HELD_MSGS_KEY`
   * instead of as processed (`persist`), and the next start reads it again and holds it again. `heldAt`: its first hold.
   */
  private readonly pendingProtocolMessages = new Map<
    string,
    {
      linkId: string;
      messageId: string;
      remaining: number;
      failed: boolean;
      pureEnvelope: boolean;
      applied: boolean;
      heldAt: number;
    }
  >();
  private readonly pendingOwnProtocolCardIds = new Set<string>();
  private readonly inFlightAutoContractSigs = new Set<string>();
  private readonly pendingCardEditIds = new Set<string>();
  private readonly liveMarketByScope = new Map<string, PlsMarketSourcedEntry[]>();
  private readonly approvalWaiters = new Map<
    string,
    Set<{ resolve: (status: "approved" | "rejected") => void }>
  >();

  private masterSeedHex: string | null = null;
  /** `fallbackPayoutAddressOf`'s addresses, from `fallbackPayoutSeedHex` (`masterSeedHex`): cleared with it. */
  private readonly fallbackPayoutAddresses = new Map<string, string>();
  private fallbackPayoutSeedHex: string | null = null;
  private marketSeedHex: string | null = null;
  private offDataKeyDrop: (() => void) | null = null;
  private abortController = new AbortController();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightPolls = new Map<string, Promise<EscrowView | undefined>>();
  /** Intent of a spend this engine built and broadcast outside any proposal (CSV recovery), by txid. */
  private ownSpendIntents = new Map<string, EscrowSpendIntent>();
  /** The last poll of each escrow that failed (cleared when one answers): a refresh says it instead of passing off the stored state. */
  private readonly pollErrors = new Map<string, EscrowRefreshError>();
  /** When each escrow last changed (a frame or a chain change), pacing its Esplora polls by `watchIntervalMs`. */
  private watchChangedAt = new Map<string, number>();
  private lastEmittedTs = 0;
  /** Groups whose proposals of mine wait for the current epoch's key to be said again to a newcomer: the retry and its count. */
  private readonly newcomerRetries = new Map<string, { timer: ReturnType<typeof setTimeout>; tries: number }>();
  private started = false;
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly node: GhostlyNode) {
    this.esplora = new EscrowEsploraClient({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        (this.node.options.lnurlFetch ?? globalThis.fetch)(input, init),
      maxConcurrent: 2,
    });
    this.offDataKeyDrop = whenDataKeyDropped(() => {
      this.masterSeedHex = null;
      this.fallbackPayoutAddresses.clear();
      this.fallbackPayoutSeedHex = null;
      this.marketSeedHex = null;
    });
  }

  /** Allows tests to override the Esplora HTTP fetch implementation cleanly. */
  setEsploraClient(client: EscrowEsploraClient): void {
    (this as { esplora: EscrowEsploraClient }).esplora = client;
  }

  get isMainnetBetaEnabled(): boolean {
    return this.node.settings.escrowMainnetBeta === true;
  }

  private async resolveSettlementFeeRate(
    network: EscrowNetwork,
    explicitFeeRate: number | undefined,
    esploraUrl?: string,
  ): Promise<number> {
    if (explicitFeeRate !== undefined) {
      if (!Number.isFinite(explicitFeeRate) || explicitFeeRate < ESCROW_LIMITS.minRelaySatPerVb) {
        throw new PlsEscrowError(
          "fee_below_relay_floor",
          `feeRate must be >= ${ESCROW_LIMITS.minRelaySatPerVb} sat/vB`,
        );
      }
      if (network === "bitcoin" && explicitFeeRate > MAINNET_MAX_SETTLEMENT_SAT_PER_VB) {
        throw new PlsEscrowError(
          "fee_above_cap",
          `Mainnet feeRate (${explicitFeeRate} sat/vB) exceeds safety cap (${MAINNET_MAX_SETTLEMENT_SAT_PER_VB} sat/vB)`,
        );
      }
      return explicitFeeRate;
    }
    if (network !== "bitcoin") {
      return 1.2;
    }
    try {
      const { feeEstimates } = await this.esplora.fetchFeeEstimates({
        network: "bitcoin",
        esploraUrl,
        signal: this.abortController.signal,
        allowMainnet: true,
      });
      const picked =
        feeEstimates["3"] ??
        feeEstimates["6"] ??
        feeEstimates["2"] ??
        feeEstimates["1"] ??
        feeEstimates["12"] ??
        Object.values(feeEstimates)[0];
      return clampMainnetSettlementFeeRate(picked);
    } catch {
      return MAINNET_FALLBACK_SETTLEMENT_SAT_PER_VB;
    }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.abortController = new AbortController();
    let held: HeldMessageRef[] = [];
    await this.serial(async () => {
      try {
        const storedRecords = await wrap<EscrowStoredRecord[] | undefined>(
          (await store(STORES.settings, "readonly")).get(ESCROW_RECORDS_KEY),
        );
        if (Array.isArray(storedRecords)) {
          for (const rec of storedRecords) {
            if (rec && typeof rec.id === "string" && rec.machine) {
              this.records.set(rec.id, rec);
              this.watchChangedAt.set(rec.id, Math.min(rec.machine.updatedAt, Date.now()));
            }
          }
        }
        const storedUsed = await wrap<Record<string, string> | undefined>(
          (await store(STORES.settings, "readonly")).get(ESCROW_USED_ADDRESSES_KEY),
        );
        if (storedUsed && typeof storedUsed === "object") {
          for (const [addr, cid] of Object.entries(storedUsed)) {
            if (typeof cid === "string") this.usedAddresses.set(addr.toLowerCase(), cid);
          }
        }
        const storedApprovals = await wrap<PendingEscrowApproval[] | undefined>(
          (await store(STORES.settings, "readonly")).get(ESCROW_APPROVALS_KEY),
        );
        if (Array.isArray(storedApprovals)) {
          for (const app of storedApprovals) {
            if (app && typeof app.approvalId === "string") {
              this.approvals.set(app.approvalId, app);
            }
          }
        }
        const storedProcessed = await wrap<string[] | undefined>(
          (await store(STORES.settings, "readonly")).get(ESCROW_PROCESSED_MSGS_KEY),
        );
        if (Array.isArray(storedProcessed)) {
          for (const k of storedProcessed) {
            if (typeof k === "string") this.processedMessageKeys.add(k);
          }
        }
        held = storedHeldMessages(
          await wrap<unknown>((await store(STORES.settings, "readonly")).get(ESCROW_HELD_MSGS_KEY)),
        );
        for (const h of held) this.processedMessageKeys.delete(`${h.linkId}\n${h.messageId}`);
      } catch {
        // Storage unavailable in minimal harnesses; continue with in-memory maps.
      }
      if (this.records.size > 0) {
        await this.loadExistingMasterSeedHex().catch(() => {});
        if (
          this.masterSeedHex &&
          [...this.records.values()].some((r) => r.usesFallbackPayout === undefined)
        ) {
          await this.persist();
        }
      }
      this.started = true;
    });
    await this.rereadHeldMessages(held);
    this.scheduleWatcher(250);
  }

  /**
   * Reads again, at start, the stored messages whose frames were all held when the state was last stored: a plain start
   * reads no history, and held frames live only in memory. Each is held again from its first hold's time, so the hold's
   * TTL runs as without the restart; one refused now is stamped as `onStoredMessage` stamps it. A message no longer
   * stored is skipped. At most `MAX_HELD_MESSAGES` rows, each read by its id.
   */
  private async rereadHeldMessages(held: HeldMessageRef[]): Promise<void> {
    const storage = this.node.storage;
    if (held.length === 0 || typeof storage?.getMessage !== "function") return;
    for (const h of held) {
      if (this.stopped) return;
      const row = await storage.getMessage(h.linkId, h.messageId).catch(() => undefined);
      if (!row) continue;
      const prevProto = row.escrowProtocol;
      const res = await this.ingestEscrowFrames(row, h.heldAt);
      const stamped = row.escrowProtocol;
      if (res.processed && prevProto === undefined && stamped !== undefined) {
        await storage
          .patchMessage?.(row.linkId, row.id, (cur) =>
            cur.escrowProtocol === undefined ? { escrowProtocol: stamped } : null,
          )
          .catch(() => undefined);
      }
    }
  }

  isAcceptedProtocolMessage(linkId: string, messageId: string): boolean {
    return this.acceptedProtocolMsgKeys.has(`${linkId}\n${messageId}`);
  }

  /**
   * A private group's roster changed: each proposal of mine there that is still `proposed` (its `deadlineAt`, if any,
   * not past) is said again to the members let in after it (WISP 208 § 4.1, Proposals and newcomers): a new member gets
   * no history, and a mediator who joins by the group's link could never take the open slot. The group layer sends the
   * very message again, under its own id, to those members alone, once per member key and at most 8 times
   * (`Groups.sayAgainToNewcomers`), so the card and the members who have it get nothing more. Only the buyer, whose
   * proposal it is, says it. While the current epoch's key has not arrived, asked again a few times
   * (`NEWCOMER_RETRY_MS`).
   */
  async groupMembersChanged(groupId: string): Promise<void> {
    if (this.stopped) return;
    const linkId = `group:${groupId}`;
    const me = this.myPeerKeyIn(linkId);
    if (!me || typeof this.node.groups?.sayAgainToNewcomers !== "function") return;
    let wait = false;
    for (const rec of [...this.records.values()]) {
      const own = rec.ownProposal;
      if (
        !own ||
        rec.linkId !== linkId ||
        rec.machine.state !== "proposed" ||
        rec.machine.roles.buyer.peer !== me ||
        rec.addressMismatch ||
        (own.deadlineAt !== undefined && own.deadlineAt <= Date.now())
      ) {
        continue;
      }
      const said = await this.node.groups.sayAgainToNewcomers(groupId, own.messageId).catch(() => "gone" as const);
      if (said === "wait") wait = true;
    }
    const retry = this.newcomerRetries.get(groupId);
    if (!wait || this.stopped) {
      if (retry) clearTimeout(retry.timer);
      this.newcomerRetries.delete(groupId);
      return;
    }
    const tries = (retry?.tries ?? 0) + 1;
    if (retry) clearTimeout(retry.timer);
    if (tries > NEWCOMER_RETRIES) {
      this.newcomerRetries.delete(groupId);
      return;
    }
    const timer = setTimeout(() => void this.groupMembersChanged(groupId).catch(() => {}), NEWCOMER_RETRY_MS);
    this.newcomerRetries.set(groupId, { timer, tries });
  }

  wake(): void {
    if (this.stopped || !this.started) return;
    // Only an escrow whose last poll failed polls at once; the others keep their pace (an app return is no news).
    for (const rec of this.records.values()) {
      if (rec.pollFailures === 0) continue;
      rec.pollFailures = 0;
      rec.nextPollAt = 0;
    }
    this.scheduleWatcher(100);
  }

  stop(): void {
    this.stopped = true;
    this.abortController.abort();
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const { timer } of this.newcomerRetries.values()) clearTimeout(timer);
    this.newcomerRetries.clear();
    this.masterSeedHex = null;
    this.fallbackPayoutAddresses.clear();
    this.fallbackPayoutSeedHex = null;
    this.marketSeedHex = null;
    // Held frames are dropped here: their messages are read again (and held again) by the next start.
    for (const h of this.unappliedHeldMessages()) this.processedMessageKeys.delete(`${h.linkId}\n${h.messageId}`);
    this.pendingFramesByEscrow.clear();
    this.pendingProtocolMessages.clear();
    this.inFlightAutoContractSigs.clear();
    this.offDataKeyDrop?.();
    this.offDataKeyDrop = null;
    for (const waiters of this.approvalWaiters.values()) {
      for (const w of waiters) w.resolve("rejected");
    }
    this.approvalWaiters.clear();
  }

  private async persist(): Promise<void> {
    try {
      if (!this.masterSeedHex && this.records.size > 0) {
        await this.loadExistingMasterSeedHex().catch(() => null);
      }
      if (this.masterSeedHex) {
        for (const rec of this.records.values()) {
          rec.usesFallbackPayout = this.recordUsesFallbackPayoutSync(rec);
        }
      }
      const recordsArr = [...this.records.values()];
      const usedObj = Object.fromEntries(this.usedAddresses.entries());
      const approvalsArr = [...this.approvals.values()].slice(-256);
      const heldArr = this.unappliedHeldMessages();
      const unapplied = new Set(heldArr.map((h) => `${h.linkId}\n${h.messageId}`));
      const processedArr = [...this.processedMessageKeys].filter((k) => !unapplied.has(k)).slice(-4096);
      await transact([STORES.settings], (s) => {
        s[STORES.settings].put(recordsArr, ESCROW_RECORDS_KEY);
        s[STORES.settings].put(usedObj, ESCROW_USED_ADDRESSES_KEY);
        s[STORES.settings].put(approvalsArr, ESCROW_APPROVALS_KEY);
        s[STORES.settings].put(processedArr, ESCROW_PROCESSED_MSGS_KEY);
        s[STORES.settings].put(heldArr, ESCROW_HELD_MSGS_KEY);
      });
    } catch {
      // Non-fatal in transient/closed DB states during shutdown.
    }
  }

  private async loadExistingMasterSeedHex(): Promise<string | null> {
    if (this.masterSeedHex) return this.masterSeedHex;
    const place = { store: STORES.settings, key: ESCROW_MASTER_SEED_KEY, field: "seed" } as const;
    try {
      const existing = await wrap<SealedSecret | undefined>(
        (await store(STORES.settings, "readonly")).get(ESCROW_MASTER_SEED_KEY),
      );
      if (existing) {
        const opened = await openSecret(existing, place);
        if (/^[0-9a-f]{64}$/.test(opened)) {
          this.masterSeedHex = opened;
          return opened;
        }
      }
    } catch {
      // No stored master seed yet.
    }
    return null;
  }

  private async getMasterSeedHex(): Promise<string> {
    const existing = await this.loadExistingMasterSeedHex();
    if (existing) return existing;
    const place = { store: STORES.settings, key: ESCROW_MASTER_SEED_KEY, field: "seed" } as const;
    const fresh = toHex(randomBytes(32));
    try {
      const sealed = await sealSecret(fresh, place);
      await transact([STORES.settings], (s) => {
        s[STORES.settings].put(sealed, ESCROW_MASTER_SEED_KEY);
      });
    } catch {
      // Keep in-memory for ephemeral test nodes without IDB.
    }
    this.masterSeedHex = fresh;
    return fresh;
  }

  private async getMarketSeedHex(): Promise<string> {
    if (this.marketSeedHex) return this.marketSeedHex;
    const place = { store: STORES.settings, key: ESCROW_MARKET_SEED_KEY, field: "seed" } as const;
    try {
      const existing = await wrap<SealedSecret | undefined>(
        (await store(STORES.settings, "readonly")).get(ESCROW_MARKET_SEED_KEY),
      );
      if (existing) {
        const opened = await openSecret(existing, place);
        if (/^[0-9a-f]{64}$/.test(opened)) {
          this.marketSeedHex = opened;
          return opened;
        }
      }
    } catch {
      // Generate fresh market seed below.
    }
    const fresh = toHex(randomBytes(32));
    try {
      const sealed = await sealSecret(fresh, place);
      await transact([STORES.settings], (s) => {
        s[STORES.settings].put(sealed, ESCROW_MARKET_SEED_KEY);
      });
    } catch {
      // Keep in-memory for ephemeral test nodes without IDB.
    }
    this.marketSeedHex = fresh;
    return fresh;
  }

  private async contractSecretKey(contractId: string, role: EscrowRole): Promise<Uint8Array> {
    const seedHex = await this.getMasterSeedHex();
    return deriveScalar32("ghostly-pls-escrow/1 contract-key", seedHex, contractId, role);
  }

  async payoutSecretKey(
    network: EscrowNetwork,
    contractId: string,
    role: EscrowRole,
  ): Promise<Uint8Array> {
    const seedHex = await this.getMasterSeedHex();
    return deriveScalar32("ghostly-pls-escrow-payout-v1", seedHex, network, contractId, role);
  }

  async legacyPayoutSecretKey(
    network: EscrowNetwork,
    contractId: string,
    role: EscrowRole,
  ): Promise<Uint8Array> {
    const seedHex = await this.getMasterSeedHex();
    return deriveScalar32("ghostly-pls-escrow/1 payout-key", seedHex, network, contractId, role);
  }

  private fallbackPayoutSecretKeySync(
    seedHex: string,
    tweaked: boolean,
    network: EscrowNetwork,
    contractId: string,
    role: EscrowRole,
  ): Uint8Array {
    const domain = tweaked ? "ghostly-pls-escrow-payout-v1" : "ghostly-pls-escrow/1 payout-key";
    return deriveScalar32(domain, seedHex, network, contractId, role);
  }

  /**
   * A fallback payout address. It costs a hash and one or two curve multiplications (~0.3 ms each), and every engine
   * state asks for each escrow's (`summaries`), so it is kept per seed, network, contract and role until the seed is
   * dropped. Only the address is kept: the secret key is derived again where a spend needs it.
   */
  private fallbackPayoutAddressOf(
    seedHex: string,
    tweaked: boolean,
    network: EscrowNetwork,
    contractId: string,
    role: EscrowRole,
  ): string {
    if (this.fallbackPayoutSeedHex !== seedHex) {
      this.fallbackPayoutAddresses.clear();
      this.fallbackPayoutSeedHex = seedHex;
    }
    const key = `${tweaked ? "v1" : "legacy"}\n${network}\n${contractId}\n${role}`;
    let address = this.fallbackPayoutAddresses.get(key);
    if (address === undefined) {
      const secretKey = this.fallbackPayoutSecretKeySync(seedHex, tweaked, network, contractId, role);
      address = deriveTaprootKeyPathPayout(secretKey, network, { tweaked }).address;
      this.fallbackPayoutAddresses.set(key, address);
    }
    return address;
  }

  private matchingFallbackPayoutSync(
    network: EscrowNetwork,
    contractId: string,
    role: "buyer" | "seller",
    boundPayout?: string,
  ): { address: string; tweaked: boolean } | undefined {
    if (!this.masterSeedHex) return undefined;
    const v1 = this.fallbackPayoutAddressOf(this.masterSeedHex, true, network, contractId, role);
    if (!boundPayout || boundPayout.toLowerCase() === v1.toLowerCase()) {
      return { address: v1, tweaked: true };
    }
    const legacy = this.fallbackPayoutAddressOf(this.masterSeedHex, false, network, contractId, role);
    if (boundPayout.toLowerCase() === legacy.toLowerCase()) {
      return { address: legacy, tweaked: false };
    }
    return undefined;
  }

  private recordUsesFallbackPayoutSync(rec: EscrowStoredRecord): boolean {
    const m = rec.machine;
    const myRole = this.myRoleIn(rec);
    if (myRole !== "buyer" && myRole !== "seller") return false;
    const boundPayout = m.roles[myRole].payoutAddress?.trim();
    if (!boundPayout) return false;
    const matched = this.matchingFallbackPayoutSync(m.network, m.id, myRole, boundPayout);
    if (!matched) return false;
    if (m.state === "settled") {
      return !rec.payoutSweptTxid && roleMayHaveReceivedSettlement(m, myRole, matched.address);
    }
    return true;
  }

  private fallbackPayoutAddressSync(
    network: EscrowNetwork,
    contractId: string,
    role: EscrowRole,
  ): string | undefined {
    if (!this.masterSeedHex) return undefined;
    return this.fallbackPayoutAddressOf(this.masterSeedHex, true, network, contractId, role);
  }

  async fallbackPayoutAddress(
    network: EscrowNetwork,
    contractId: string,
    role: EscrowRole,
  ): Promise<string> {
    const sk = await this.payoutSecretKey(network, contractId, role);
    return p2trAddressFromSecret(sk, network);
  }

  private isCompatibleWalletChain(providerNetwork: string, escrowNetwork: EscrowNetwork, activeId?: string): boolean {
    return escrowWalletNetwork(providerNetwork, escrowNetwork, activeId) !== undefined;
  }

  private async tryConnectedWalletReceiveAddress(network: EscrowNetwork): Promise<string | undefined> {
    type BitcoinSlotLike = {
      sources?: {
        active?: { info: () => Promise<{ network: string }> };
        activeId?: string;
      };
      receiveAddress?: () => Promise<string>;
    };
    const bitcoins = (
      this.node as {
        bitcoins?: {
          mainnet?: BitcoinSlotLike;
          testnet?: BitcoinSlotLike;
        };
      }
    ).bitcoins;
    const bitcoinSvc = network === "bitcoin" ? bitcoins?.mainnet : bitcoins?.testnet;
    const active = bitcoinSvc?.sources?.active;
    if (!bitcoinSvc || !active || typeof bitcoinSvc.receiveAddress !== "function") {
      return undefined;
    }
    try {
      const info = await active.info();
      if (!this.isCompatibleWalletChain(info.network, network, bitcoinSvc.sources?.activeId)) {
        return undefined;
      }
      const addr = (await bitcoinSvc.receiveAddress())?.trim();
      if (!addr) return undefined;
      const checked = validateEscrowPayoutAddress(addr, network, { allowMainnet: network === "bitcoin" });
      return checked.ok ? checked.address : undefined;
    } catch {
      return undefined;
    }
  }

  async resolveAutoPayoutAddress(
    network: EscrowNetwork,
    contractId: string,
    role: EscrowRole,
  ): Promise<string> {
    if (role === "buyer" || role === "seller") {
      const walletAddr = await this.tryConnectedWalletReceiveAddress(network);
      if (walletAddr) return walletAddr;
    }
    return this.fallbackPayoutAddress(network, contractId, role);
  }

  private async marketSecretKey(): Promise<Uint8Array> {
    const seedHex = await this.getMarketSeedHex();
    return deriveScalar32("ghostly-pls-market/1 author-key", seedHex, "default");
  }

  /** Authenticates our Ghostly peer or group member key for `linkId` (matching `participationKeyOf(live)` on 1:1 paired sessions). */
  myPeerKeyIn(linkId: string, views?: GroupViewMemo): string | undefined {
    if (linkId.startsWith("group:")) {
      const group = this.groupViewOf(linkId.slice("group:".length), views);
      return group?.members.find((m) => m.me)?.key;
    }
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return undefined;
    return participationKeyOf(live) ?? live.myPubKeyZ32;
  }

  private groupViewOf(groupId: string, views?: GroupViewMemo): ReturnType<GhostlyNode["groups"]["view"]> {
    if (!views) return this.node.groups.view(groupId);
    if (!views.has(groupId)) views.set(groupId, this.node.groups.view(groupId));
    return views.get(groupId);
  }

  private remotePeerKeyOfLink(live: NonNullable<ReturnType<GhostlyNode["links"]["get"]>>): string | undefined {
    if (live.stored.group) return undefined;
    return live.stored.pairedPeerKey ?? live.stored.peerPubKeyZ32;
  }

  private senderPeerOf(message: StoredMessage): string | undefined {
    const { linkId } = message;
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length);
      const group = this.node.groups.view(groupId);
      if (message.sender === "me") {
        return message.member ?? group?.members.find((m) => m.me)?.key;
      }
      if (typeof message.member !== "string" || !message.member) return undefined;
      if (group && !group.members.some((m) => m.key === message.member)) {
        // Reject spoofed/unknown sender keys not in the group's authenticated roster.
        return undefined;
      }
      return message.member;
    }
    const live = this.node.links.get(linkId);
    if (!live || live.stored.group) return undefined;
    return message.sender === "me"
      ? participationKeyOf(live) ?? live.myPubKeyZ32
      : this.remotePeerKeyOfLink(live);
  }

  private labelForPeer(linkId: string, peerKey: string, fallbackLabel?: string, views?: GroupViewMemo): string {
    if (isUnpinnedEscrowPeer(peerKey)) return "";
    if (linkId.startsWith("group:")) {
      const group = this.groupViewOf(linkId.slice("group:".length), views);
      const member = group?.members.find((m) => m.key === peerKey);
      if (member?.me) return this.node.settings.nick?.trim() || "";
      if (member?.nick?.trim()) return member.nick.trim();
      const former = group?.formerNames?.[peerKey]?.trim();
      if (former) return former;
      return fallbackLabel?.trim() || peerKey.slice(0, 10);
    }
    const live = this.node.links.get(linkId);
    if (live) {
      const myKey = participationKeyOf(live) ?? live.myPubKeyZ32;
      const peerRemoteKey = this.remotePeerKeyOfLink(live);
      if (peerKey === myKey || peerKey === live.myPubKeyZ32) {
        return this.node.settings.nick?.trim() || "";
      }
      if (peerKey === peerRemoteKey || peerKey === live.stored.peerPubKeyZ32) {
        const localName = live.stored.label?.trim() || live.stored.peerNick?.trim();
        if (localName) return localName;
      }
    }
    return fallbackLabel?.trim() || peerKey.slice(0, 10);
  }

  private wireCardRoleLabel(linkId: string, peerKey: string, fallbackLabel?: string): string {
    return (
      this.labelForPeer(linkId, peerKey, fallbackLabel) ||
      (isUnpinnedEscrowPeer(peerKey) ? "*" : peerKey.slice(0, 10))
    );
  }

  private myRoleIn(record: EscrowStoredRecord, views?: GroupViewMemo): EscrowRole | undefined {
    const me = this.myPeerKeyIn(record.linkId, views);
    if (!me) return undefined;
    return ESCROW_ROLES.find(
      (r) => !isUnpinnedEscrowPeer(record.machine.roles[r].peer) && record.machine.roles[r].peer === me,
    );
  }

  private buildDerivedTree(machine: EscrowMachineState): PlsEscrowTaprootTree | undefined {
    const { buyer, seller, arbitrator } = machine.roles;
    if (!buyer.xonly || !seller.xonly || !arbitrator.xonly) return undefined;
    return derivePlsEscrowTaproot(
      {
        buyerXonly: buyer.xonly,
        sellerXonly: seller.xonly,
        arbitratorXonly: arbitrator.xonly,
        quorum: 1,
        termsHash: machine.termsHash,
        amountSats: machine.amountSats,
        sellerBondSats: machine.sellerBondSats,
        timelockBlocks: machine.timelockBlocks,
        collateralType: machine.collateralType,
        network: machine.network,
      },
      { allowMainnet: machine.network === "bitcoin" },
    );
  }

  private nextFrameTs(record?: EscrowStoredRecord): number {
    const floor = Math.max(
      Date.now(),
      this.lastEmittedTs + 1,
      (record?.machine.updatedAt ?? 0) + 1,
    );
    this.lastEmittedTs = floor;
    return floor;
  }

  private buildEscrowCard(record: EscrowStoredRecord): EscrowCard {
    const m = record.machine;
    const links: CardLink[] = [];
    const primaryUtxo = m.verifiedUtxos[0];
    if (primaryUtxo) {
      const fundUrl = escrowExplorerTxUrl(m.network, primaryUtxo.txid, record.esploraUrl);
      if (fundUrl) links.push({ url: fundUrl, label: "Funding TX" });
    }
    if (m.settlementTxid) {
      const settleUrl = escrowExplorerTxUrl(m.network, m.settlementTxid, record.esploraUrl);
      if (settleUrl) links.push({ url: settleUrl, label: "Settlement TX" });
    }
    const safeAddress =
      !record.addressMismatch && m.state !== "proposed" && m.recomputedAddress
        ? m.recomputedAddress
        : undefined;

    const rawCard: EscrowCard = {
      kind: "escrow",
      id: m.id,
      title: m.title,
      state: m.state,
      network: m.network,
      collateralType: m.collateralType,
      amountSats: m.amountSats,
      ...(m.sellerBondSats > 0 && { sellerBondSats: m.sellerBondSats }),
      termsHash: m.termsHash,
      ...(safeAddress && { address: safeAddress }),
      roles: {
        buyer: {
          label: this.wireCardRoleLabel(record.linkId, m.roles.buyer.peer, m.roles.buyer.label),
          signed: Boolean(m.roles.buyer.contractSig),
        },
        seller: {
          label: this.wireCardRoleLabel(record.linkId, m.roles.seller.peer, m.roles.seller.label),
          signed: Boolean(m.roles.seller.contractSig),
        },
        arbitrator: {
          label: this.wireCardRoleLabel(record.linkId, m.roles.arbitrator.peer, m.roles.arbitrator.label),
          signed: Boolean(m.roles.arbitrator.contractSig),
        },
      },
      ...(primaryUtxo && { fundingTxid: primaryUtxo.txid, fundingVout: primaryUtxo.vout }),
      confirmations: m.confirmations,
      minConfirmations: m.minConfirmations,
      ...(m.timelockBlocks > 0 && { timelockBlocks: m.timelockBlocks }),
      ...(m.settlementTxid && { settlementTxid: m.settlementTxid }),
      updatedAt: Math.min(m.updatedAt, Date.now()),
      ...(links.length > 0 && { links }),
    };
    const checked = checkStatusCard(rawCard);
    return "card" in checked && checked.card.kind === "escrow" ? checked.card : rawCard;
  }

  private async updateInPlaceCardIfMine(record: EscrowStoredRecord): Promise<void> {
    if (!record.cardOwnerIsMe || !record.cardMessageId || this.stopped) return;
    const card = this.buildEscrowCard(record);
    const text = record.addressMismatch
      ? `⚠️ Address verification failed: do not fund (${record.id})`
      : statusCardText(card);
    await this.node
      .editMessage({
        linkId: record.linkId,
        messageId: record.cardMessageId,
        text,
        card,
      })
      .catch(() => {});
  }

  private queueCardEditIfMine(record: EscrowStoredRecord): void {
    if (!record.cardOwnerIsMe || !record.cardMessageId || this.stopped) return;
    this.pendingCardEditIds.add(record.id);
    queueMicrotask(() => {
      void this.flushPendingCardEdits().catch(() => {});
    });
  }

  private async flushPendingCardEdits(): Promise<void> {
    if (this.stopped || this.pendingCardEditIds.size === 0) return;
    const ids = [...this.pendingCardEditIds];
    this.pendingCardEditIds.clear();
    for (const id of ids) {
      const rec = this.records.get(id);
      if (rec) await this.updateInPlaceCardIfMine(rec);
    }
  }

  private async publishChatOrGroupMessage(
    linkId: string,
    text: string,
    card?: unknown,
  ): Promise<{ messageId?: string; error: string | null }> {
    const res = linkId.startsWith("group:")
      ? await this.node.sendGroupMessage({
          groupId: linkId.slice("group:".length),
          text,
          ...(card !== undefined && { card }),
        })
      : await this.node.sendMessage({
          linkId,
          text,
          ...(card !== undefined && { card }),
        });
    await this.flushPendingCardEdits();
    return { messageId: res.messageId, error: res.error };
  }

  /** Summary list included in `EngineState.escrows` for UI views and `EventHub` / `listen --turns`. */
  summaries(): EscrowSummaryView[] {
    const views: GroupViewMemo = new Map();
    return [...this.records.values()]
      .map((rec) => this.summaryOf(rec, views))
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  private summaryOf(record: EscrowStoredRecord, views: GroupViewMemo = new Map()): EscrowSummaryView {
    const m = record.machine;
    // A card's mark shows only while a card's address is what anyone acts on: once funded, the coins are at the address
    // derived here and every action spends from it.
    const cardMismatch = m.state === "proposed" || m.state === "joined" ? record.cardAddressMismatchReason : undefined;
    const primary = m.verifiedUtxos[0];
    const me = this.myPeerKeyIn(record.linkId, views);
    const buildSlot = (role: EscrowRole) => {
      const peer = m.roles[role].peer;
      const isMe = Boolean(me && !isUnpinnedEscrowPeer(peer, role) && peer === me);
      return {
        label: this.labelForPeer(record.linkId, peer, m.roles[role].label, views),
        bound: Boolean(m.roles[role].xonly),
        signed: Boolean(m.roles[role].contractSig),
        open: isUnpinnedEscrowPeer(peer, role) && !m.roles[role].xonly,
        ...(isMe && { isMe: true }),
      };
    };
    const roleSlots: NonNullable<EscrowSummaryView["roleSlots"]> = {
      buyer: buildSlot("buyer"),
      seller: buildSlot("seller"),
      arbitrator: buildSlot("arbitrator"),
    };
    const boundKeysCount =
      (roleSlots.buyer.bound ? 1 : 0) +
      (roleSlots.seller.bound ? 1 : 0) +
      (roleSlots.arbitrator.bound ? 1 : 0);
    const myRole = this.myRoleIn(record, views);
    const boundMyPayout =
      myRole === "buyer" || myRole === "seller"
        ? m.roles[myRole].payoutAddress?.trim()
        : undefined;
    const matchedFallback =
      myRole === "buyer" || myRole === "seller"
        ? this.matchingFallbackPayoutSync(m.network, m.id, myRole, boundMyPayout)
        : undefined;
    const fallbackPayoutAddress =
      matchedFallback?.address ??
      (myRole === "buyer" || myRole === "seller"
        ? this.fallbackPayoutAddressSync(m.network, m.id, myRole)
        : undefined);
    const canSweepFallbackPayout =
      m.state === "settled" &&
      !record.payoutSweptTxid &&
      (myRole === "buyer" || myRole === "seller") &&
      Boolean(
        boundMyPayout &&
          matchedFallback &&
          roleMayHaveReceivedSettlement(m, myRole, matchedFallback.address),
      );
    // Only a URL that validates is shown: one set from a call's raw parameter that does not is left out.
    let esploraUrl: string | undefined;
    try {
      esploraUrl = record.esploraUrl ? normalizeEscrowEsploraUrl(record.esploraUrl, m.network) : undefined;
    } catch {
      esploraUrl = undefined;
    }
    return {
      id: m.id,
      linkId: record.linkId,
      title: m.title,
      state: m.state,
      network: m.network,
      ...(esploraUrl && { esploraUrl }),
      collateralType: m.collateralType,
      amountSats: m.amountSats,
      sellerBondSats: m.sellerBondSats,
      totalCollateralSats: m.totalCollateralSats,
      minConfirmations: m.minConfirmations,
      confirmations: m.confirmations,
      timelockBlocks: m.timelockBlocks,
      termsHash: m.termsHash,
      ...(m.recomputedAddress && { recomputedAddress: m.recomputedAddress }),
      addressMismatch: record.addressMismatch || Boolean(cardMismatch),
      ...((record.addressMismatchReason ?? cardMismatch) && {
        addressMismatchReason: record.addressMismatchReason ?? cardMismatch,
      }),
      ...(myRole && { myRole }),
      ...(record.cardMessageId && { cardMessageId: record.cardMessageId }),
      ...(primary && { fundingTxid: primary.txid, fundingVout: primary.vout }),
      ...(m.settlementTxid && { settlementTxid: m.settlementTxid }),
      ...(m.resolution && { resolution: m.resolution }),
      ...(m.activeProposal && {
        activeProposalId: m.activeProposal.proposalId,
        activeProposalIntent: m.activeProposal.intent,
      }),
      ...(m.dispute && {
        disputeOpenedBy: m.dispute.openedBy,
        disputeReason: m.dispute.reason,
        evidenceNames: m.dispute.evidence.map((e) => e.name),
      }),
      ...(m.cancelReason && { cancelReason: m.cancelReason }),
      boundKeysCount,
      ...(fallbackPayoutAddress && { fallbackPayoutAddress }),
      ...(canSweepFallbackPayout && { canSweepFallbackPayout: true }),
      ...(record.payoutSweptTxid && { payoutSweptTxid: record.payoutSweptTxid }),
      roleSlots,
      updatedAt: m.updatedAt,
    };
  }

  private viewOf(record: EscrowStoredRecord): EscrowView {
    const m = record.machine;
    return {
      ...this.summaryOf(record),
      roles: structuredClone(m.roles),
      verifiedUtxos: structuredClone(m.verifiedUtxos),
      ...(m.peerClaimedTxid && { peerClaimedTxid: m.peerClaimedTxid }),
      ...(m.activeProposal && { activeProposal: structuredClone(m.activeProposal) }),
      ...(m.clientProposal && { clientProposal: structuredClone(m.clientProposal) }),
      ...(m.arbitratorProposal && { arbitratorProposal: structuredClone(m.arbitratorProposal) }),
      ...(m.dispute && { dispute: structuredClone(m.dispute) }),
      explorerUrls: [...record.explorerUrls],
      rejectedFrames: record.rejectedFrames,
    };
  }

  /**
   * Inspects a peer's `kind: "escrow"` card (live message or edit) and marks `cardAddressMismatchReason` on any spoofed
   * address. Only the proposer's cards count: any other member of the chat can post card-shaped text. And only before
   * funding, while the card's address is what a depositor reads. The mark refuses joining and funding only: release,
   * refund, award, sweep and the watcher spend from or watch the address derived here, so a card can never stop them.
   */
  async onPeerCardObserved(message: StoredMessage, rawCard: unknown): Promise<void> {
    if (!rawCard || typeof rawCard !== "object" || Array.isArray(rawCard)) return;
    const card = rawCard as Record<string, unknown>;
    if (card.kind !== "escrow" || typeof card.id !== "string") return;
    const claimedAddr = typeof card.address === "string" ? card.address.trim() : undefined;
    if (!claimedAddr) return;

    const { linkId } = message;
    const senderPeer = this.senderPeerOf(message);
    if (!senderPeer) return;

    await this.serial(async () => {
      const record = this.records.get(card.id as string);
      if (!record || record.linkId !== linkId) return;
      // Only Buyer proposes (`applyAuthenticatedFrame`), so the proposer is the buyer slot's pinned peer.
      if (record.machine.roles.buyer.peer !== senderPeer) return;
      const m = record.machine;
      if (m.state !== "proposed" && m.state !== "joined") return;
      record.claimedCardAddress = claimedAddr;
      if (card.state === "proposed" && m.state === "proposed") {
        record.cardAddressMismatchReason =
          "Card published a Taproot funding address while contract is still in proposed state";
        await this.persist();
        this.node.metaChanged();
        return;
      }
      const hasAllThreeKeys = Boolean(
        m.roles.buyer.xonly && m.roles.seller.xonly && m.roles.arbitrator.xonly,
      );
      if (!hasAllThreeKeys) {
        // Card edit arrived ahead of the 3rd join frame in P2P gossip; `applyAuthenticatedFrame`
        // verifies `record.claimedCardAddress` as soon as the 3rd x-only key arrives.
        await this.persist();
        return;
      }
      const verified = verifyEscrowAddress(
        {
          buyerXonly: m.roles.buyer.xonly!,
          sellerXonly: m.roles.seller.xonly!,
          arbitratorXonly: m.roles.arbitrator.xonly!,
          quorum: 1,
          termsHash: m.termsHash,
          amountSats: m.amountSats,
          sellerBondSats: m.sellerBondSats,
          timelockBlocks: m.timelockBlocks,
          collateralType: m.collateralType,
          network: m.network,
        },
        claimedAddr,
        { allowMainnet: m.network === "bitcoin" },
      );
      if (!verified.ok) {
        record.cardAddressMismatchReason = verified.reason;
        await this.persist();
        this.node.metaChanged();
      }
    });
  }

  /** Inspects peer-edited message text for inline `pls-escrow-card` blocks so tampered in-place edits latch `addressMismatch`. */
  async onPeerTextCardEdited(message: StoredMessage): Promise<void> {
    const { text } = message;
    if (this.stopped || typeof text !== "string" || !text.includes("```pls-escrow-card")) return;
    for (const inlineCard of extractInlineEscrowCards(text)) {
      await this.onPeerCardObserved(message, inlineCard);
    }
  }

  /**
   * Evaluates and ingests pure WISP 208 (`pls-escrow/1`) protocol messages right before `storeNewMessage` writes
   * the row to durable storage so `escrowProtocol` (`true` when accepted, `false` when rejected) is stamped
   * ahead of `messageAttention`, sidebar previews, and 1:1 / group unread counters.
   */
  async ingestIncomingProtocolBeforeStore(message: StoredMessage): Promise<boolean | undefined> {
    if (this.stopped || !isPurePlsEscrowEnvelope(message)) return undefined;
    const msgKey = `${message.linkId}\n${message.id}`;
    if (message.card?.kind === "escrow") {
      if (message.sender === "peer") {
        await this.onPeerCardObserved(message, message.card);
      }
      const cardId = typeof message.card.id === "string" ? message.card.id : "";
      if (message.sender === "me" && this.pendingOwnProtocolCardIds.has(cardId)) {
        this.acceptedProtocolMsgKeys.add(msgKey);
        return true;
      }
      const rec = this.records.get(cardId);
      if (rec && rec.linkId === message.linkId && (!rec.cardMessageId || rec.cardMessageId === message.id)) {
        this.acceptedProtocolMsgKeys.add(msgKey);
        return true;
      }
      return undefined;
    }
    const res = await this.ingestEscrowFrames(message);
    if (res.deferred) return undefined;
    return res.processed ? res.accepted : false;
  }

  private async patchDeferredProtocolMessage(
    linkId: string,
    messageId: string,
    accepted: boolean,
  ): Promise<void> {
    if (this.stopped) return;
    const msgKey = `${linkId}\n${messageId}`;
    if (accepted) {
      this.acceptedProtocolMsgKeys.add(msgKey);
    }
    const row = await this.node.storage.getMessage?.(linkId, messageId).catch(() => undefined);
    if (row && !isPurePlsEscrowEnvelope(row)) return;
    if (row && row.escrowProtocol !== accepted && typeof this.node.storage.patchMessage === "function") {
      await this.node.storage
        .patchMessage(linkId, messageId, (cur) =>
          isPurePlsEscrowEnvelope(cur) ? { escrowProtocol: accepted } : null,
        )
        .catch(() => undefined);
    }
    if (accepted && row && linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length);
      await this.node.groups.unmark?.(groupId, row).catch(() => {});
      this.node.groupChanged?.(groupId);
    }
    await this.node.messagesChanged?.(linkId, [messageId]).catch?.(() => {});
  }

  private deferredFrameRank(frame: EscrowWireFrame): number {
    switch (frame.op) {
      case "escrow.propose":
        return 0;
      case "escrow.join":
        return frame.contractSig ? 2 : 1;
      case "escrow.tx_status":
      case "escrow.cancel":
        return 3;
      case "escrow.dispute":
        return 4;
      case "escrow.cosign":
        return frame.intent === "dispute_award" ? 6 : 5;
      case "escrow.settled":
        return 7;
    }
  }

  private shouldDeferAgainstExisting(
    existing: EscrowStoredRecord,
    senderPeer: string,
    frame: EscrowWireFrame,
    reduced: { ok: false; code: EscrowErrorCode; reason: string },
  ): boolean {
    if (frame.op === "escrow.propose") return false;
    const m = existing.machine;
    if (existing.addressMismatch || m.state === "settled" || m.state === "cancelled") return false;

    const boundRole = ESCROW_ROLES.find(
      (r) => !isUnpinnedEscrowPeer(m.roles[r].peer, r) && m.roles[r].peer === senderPeer,
    );
    if (boundRole) {
      const prevTs = m.lastFrameTsByRoleOp?.[`${boundRole}:${frame.op}`];
      if (prevTs !== undefined && frame.ts <= prevTs) return false;
    }

    const missingBoundKey = Boolean(boundRole && !m.roles[boundRole].xonly);
    if (
      reduced.code !== "incomplete_signatures" &&
      reduced.code !== "invalid_transition" &&
      !(reduced.code === "invalid_signature" && missingBoundKey)
    ) {
      return false;
    }

    let allowedRoles: readonly EscrowRole[];
    switch (frame.op) {
      case "escrow.join":
        allowedRoles = [frame.role];
        break;
      case "escrow.cancel":
        allowedRoles =
          frame.by !== undefined
            ? frame.by === "buyer" || frame.by === "seller"
              ? [frame.by]
              : []
            : ["buyer", "seller"];
        break;
      case "escrow.dispute":
        allowedRoles = [frame.openedBy];
        break;
      case "escrow.cosign":
        allowedRoles = frame.intent === "dispute_award" ? ["arbitrator"] : ["buyer", "seller"];
        break;
      case "escrow.settled":
        allowedRoles = frame.by !== undefined ? [frame.by] : ESCROW_ROLES;
        break;
      case "escrow.tx_status":
        allowedRoles = ESCROW_ROLES;
        break;
    }
    if (allowedRoles.length === 0) return false;

    if (boundRole) {
      if (!allowedRoles.includes(boundRole)) return false;
    } else {
      if (m.state !== "proposed") return false;
      const canStillJoinAllowedRole = allowedRoles.some(
        (r) => isUnpinnedEscrowPeer(m.roles[r].peer, r) && !m.roles[r].xonly,
      );
      if (!canStillJoinAllowedRole) return false;
    }

    switch (frame.op) {
      case "escrow.join":
        return m.state === "proposed" && reduced.code === "incomplete_signatures";
      case "escrow.cancel":
      case "escrow.tx_status":
      case "escrow.settled":
        return m.state === "proposed" && (!boundRole || !m.roles[boundRole].xonly);
      case "escrow.dispute":
        return m.state === "proposed" || m.state === "joined";
      case "escrow.cosign":
        if (frame.intent === "dispute_award") {
          return (
            m.state === "proposed" ||
            m.state === "joined" ||
            m.state === "funded_mempool" ||
            (m.state === "funded_confirmed" && !m.dispute)
          );
        }
        return m.state === "proposed" || m.state === "joined" || m.state === "funded_mempool";
    }
  }

  private enqueueDeferredFrame(
    linkId: string,
    messageId: string,
    senderPeer: string,
    frame: EscrowWireFrame,
    queuedAt: number,
    protocolPatches: { linkId: string; messageId: string; accepted: boolean }[],
  ): void {
    const MAX_DEFERRED_ESCROWS = 64;
    const MAX_DEFERRED_FRAMES_PER_ESCROW = 16;
    const bucketKey = `${linkId}\n${frame.id}`;
    let bucket = this.pendingFramesByEscrow.get(bucketKey);
    if (!bucket) {
      if (this.pendingFramesByEscrow.size >= MAX_DEFERRED_ESCROWS) {
        const oldestKey = this.pendingFramesByEscrow.keys().next().value as string | undefined;
        if (oldestKey !== undefined) {
          const evicted = this.pendingFramesByEscrow.get(oldestKey) ?? [];
          this.pendingFramesByEscrow.delete(oldestKey);
          const evictLinkId = oldestKey.split("\n", 1)[0] ?? "";
          for (const item of evicted) {
            this.failDeferredTracker(evictLinkId, item.messageId, protocolPatches);
          }
        }
      }
      bucket = [];
      this.pendingFramesByEscrow.set(bucketKey, bucket);
    } else if (bucket.length >= MAX_DEFERRED_FRAMES_PER_ESCROW) {
      const dropped = bucket.shift();
      if (dropped) {
        this.failDeferredTracker(linkId, dropped.messageId, protocolPatches);
      }
    }
    bucket.push({ messageId, senderPeer, frame, queuedAt });
  }

  /** The messages whose held frames have changed nothing yet, oldest first: stored in `ESCROW_HELD_MSGS_KEY`. */
  private unappliedHeldMessages(): HeldMessageRef[] {
    return [...this.pendingProtocolMessages.values()]
      .filter((t) => !t.applied)
      .map(({ linkId, messageId, heldAt }) => ({ linkId, messageId, heldAt }));
  }

  private failDeferredTracker(
    linkId: string,
    messageId: string,
    protocolPatches: { linkId: string; messageId: string; accepted: boolean }[],
  ): void {
    const key = `${linkId}\n${messageId}`;
    const tracker = this.pendingProtocolMessages.get(key);
    if (!tracker) return;
    this.pendingProtocolMessages.delete(key);
    tracker.failed = true;
    if (tracker.pureEnvelope) {
      protocolPatches.push({ linkId, messageId, accepted: false });
    }
  }

  private completeDeferredFrame(
    linkId: string,
    messageId: string,
    protocolPatches: { linkId: string; messageId: string; accepted: boolean }[],
  ): void {
    const key = `${linkId}\n${messageId}`;
    const tracker = this.pendingProtocolMessages.get(key);
    if (!tracker) return;
    tracker.applied = true;
    tracker.remaining = Math.max(0, tracker.remaining - 1);
    if (tracker.remaining === 0) {
      this.pendingProtocolMessages.delete(key);
      if (!tracker.failed && tracker.pureEnvelope) {
        this.acceptedProtocolMsgKeys.add(key);
        protocolPatches.push({ linkId, messageId, accepted: true });
      }
    }
  }

  private async drainDeferredFramesForEscrow(
    linkId: string,
    escrowId: string,
  ): Promise<{
    changed: boolean;
    pollIds: Set<string>;
    autoSignIds: Set<string>;
    protocolPatches: { linkId: string; messageId: string; accepted: boolean }[];
  }> {
    const DEFERRED_FRAME_TTL_MS = 10 * 60_000;
    const bucketKey = `${linkId}\n${escrowId}`;
    const out = {
      changed: false,
      pollIds: new Set<string>(),
      autoSignIds: new Set<string>(),
      protocolPatches: [] as { linkId: string; messageId: string; accepted: boolean }[],
    };
    const bucket = this.pendingFramesByEscrow.get(bucketKey);
    if (!bucket || bucket.length === 0) return out;

    const now = Date.now();
    let remaining = bucket.filter((entry) => {
      if (now - entry.queuedAt > DEFERRED_FRAME_TTL_MS) {
        this.failDeferredTracker(linkId, entry.messageId, out.protocolPatches);
        return false;
      }
      return true;
    });

    remaining.sort(
      (a, b) =>
        this.deferredFrameRank(a.frame) - this.deferredFrameRank(b.frame) || a.frame.ts - b.frame.ts,
    );

    let progressed = true;
    while (progressed && remaining.length > 0) {
      progressed = false;
      const nextRemaining: typeof remaining = [];
      for (const entry of remaining) {
        const applied = await this.applyAuthenticatedFrame(
          linkId,
          entry.messageId,
          entry.senderPeer,
          entry.frame,
          true,
        );
        if (applied.changed) out.changed = true;
        if (applied.pollNow) out.pollIds.add(entry.frame.id);
        if (applied.checkAutoSign) out.autoSignIds.add(entry.frame.id);
        if (applied.deferred) {
          nextRemaining.push(entry);
        } else if (applied.accepted) {
          progressed = true;
          this.completeDeferredFrame(linkId, entry.messageId, out.protocolPatches);
        } else {
          this.failDeferredTracker(linkId, entry.messageId, out.protocolPatches);
        }
      }
      remaining = nextRemaining;
    }

    if (remaining.length > 0) {
      this.pendingFramesByEscrow.set(bucketKey, remaining);
    } else {
      this.pendingFramesByEscrow.delete(bucketKey);
    }
    return out;
  }

  private async markLinkedCardProtocolMessage(
    linkId: string,
    escrowId: string,
    cardMessageId: string,
  ): Promise<void> {
    if (this.stopped) return;
    const msgKey = `${linkId}\n${cardMessageId}`;
    const cardRow = await this.node.storage.getMessage?.(linkId, cardMessageId).catch(() => undefined);
    if (
      !cardRow ||
      !isPurePlsEscrowEnvelope(cardRow) ||
      cardRow.card?.kind !== "escrow" ||
      cardRow.card.id !== escrowId
    ) {
      return;
    }
    this.acceptedProtocolMsgKeys.add(msgKey);
    if (cardRow.escrowProtocol !== true && typeof this.node.storage.patchMessage === "function") {
      await this.node.storage
        .patchMessage(linkId, cardMessageId, (cur) =>
          isPurePlsEscrowEnvelope(cur) ? { escrowProtocol: true } : null,
        )
        .catch(() => undefined);
    }
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length);
      await this.node.groups.unmark?.(groupId, cardRow).catch(() => {});
      this.node.groupChanged?.(groupId);
    }
    await this.node.messagesChanged?.(linkId, [cardMessageId]).catch?.(() => {});
  }

  /** Called whenever a chat or group message is stored (`storeNewMessage`). Never throws into message ingestion. */
  async onStoredMessage(message: StoredMessage): Promise<void> {
    if (this.stopped) return;

    // 1. Check WISP 406 owner approval button presses in owner chats.
    if (message.sender === "peer" && message.replyTo?.messageId) {
      await this.handlePotentialApprovalReply(message);
    }

    // 2. Check `kind: "escrow"` status card or inline `pls-escrow-card` block for spoofed addresses.
    if (message.sender === "peer") {
      if (message.card?.kind === "escrow") {
        await this.onPeerCardObserved(message, message.card);
      }
      for (const inlineCard of extractInlineEscrowCards(message.text)) {
        await this.onPeerCardObserved(message, inlineCard);
      }
    }
    if (message.card?.kind === "escrow" && isPurePlsEscrowEnvelope(message)) {
      const cardId = typeof message.card.id === "string" ? message.card.id : "";
      const rec = this.records.get(cardId);
      if (rec && rec.linkId === message.linkId && (!rec.cardMessageId || rec.cardMessageId === message.id)) {
        this.acceptedProtocolMsgKeys.add(`${message.linkId}\n${message.id}`);
        message.escrowProtocol = true;
      }
    }

    // 3. Ingest signed `pls-market/1` listing blocks with strict z32 sender provenance verification.
    if (typeof message.text === "string" && message.text.includes("```pls-market")) {
      const marketSender = this.senderPeerOf(message);
      if (marketSender && isZ32Key(marketSender)) {
        const parsedMarket = parsePlsMarketBlock(message.text, {
          senderPeer: marketSender,
          requireSenderPeer: true,
        });
        if (parsedMarket.ok) {
          const existing = this.liveMarketByScope.get(message.linkId) ?? [];
          this.liveMarketByScope.set(message.linkId, [
            ...existing,
            { senderPeer: marketSender, listing: parsedMarket.listing },
          ]);
        }
      }
    }

    // 4. Ingest authenticated `pls-escrow` protocol frames (idempotent across history replays).
    const prevProto = message.escrowProtocol;
    const res = await this.ingestEscrowFrames(message);
    if (
      res.processed &&
      prevProto === undefined &&
      message.escrowProtocol !== undefined &&
      typeof this.node.storage?.patchMessage === "function"
    ) {
      const stamped = message.escrowProtocol;
      await this.node.storage
        .patchMessage(message.linkId, message.id, (cur) =>
          cur.escrowProtocol === undefined ? { escrowProtocol: stamped } : null,
        )
        .catch(() => undefined);
    }
  }

  private async ingestEscrowFrames(
    message: StoredMessage,
    heldAt?: number,
  ): Promise<{ processed: boolean; accepted: boolean; deferred?: boolean }> {
    if (typeof message.text !== "string" || !message.text.includes("```pls-escrow")) {
      return { processed: false, accepted: false };
    }
    const msgKey = `${message.linkId}\n${message.id}`;
    if (this.processedMessageKeys.has(msgKey)) {
      if (this.pendingProtocolMessages.has(msgKey)) {
        return { processed: true, accepted: false, deferred: true };
      }
      return { processed: true, accepted: this.acceptedProtocolMsgKeys.has(msgKey) };
    }
    const senderPeer = this.senderPeerOf(message);
    if (!senderPeer) {
      if (isPurePlsEscrowEnvelope(message)) message.escrowProtocol = false;
      return { processed: false, accepted: false };
    }

    const refNow = Math.max(Date.now(), message.timestamp, this.lastEmittedTs);
    const rawBodies =
      utf8Encode(message.text).length <= ESCROW_LIMITS.maxFrameBytes * 2
        ? extractFencedBodies(message.text, "pls-escrow")
        : null;
    if (!rawBodies || rawBodies.length === 0) {
      return { processed: false, accepted: false };
    }
    this.processedMessageKeys.add(msgKey);

    const frames: EscrowWireFrame[] = [];
    const malformedTargetIds: string[] = [];
    for (const body of rawBodies) {
      const trimmed = body.trim();
      // Parse inbound peer protocol frames even when local Mainnet Beta is off so proposals still display in chat.
      const parsed = parseEscrowFrame(trimmed, refNow, { allowMainnet: true });
      if (parsed.ok) {
        frames.push(parsed.frame);
      } else {
        try {
          const cand = JSON.parse(trimmed) as Record<string, unknown>;
          if (cand && typeof cand === "object" && typeof cand.id === "string") {
            malformedTargetIds.push(cand.id);
          }
        } catch {
          // Ignore non-JSON fence body.
        }
      }
    }
    if (frames.length === 0 && malformedTargetIds.length === 0) {
      if (isPurePlsEscrowEnvelope(message)) message.escrowProtocol = false;
      return { processed: true, accepted: false };
    }

    // If a peer opens a dispute or offers a 1-of-2 co-signature right after funding/mining before our
    // periodic Esplora timer ticked, verify on-chain UTXOs & confirmations via Esplora first so valid frames are not dropped.
    for (const frame of frames) {
      if (frame.op === "escrow.dispute" || frame.op === "escrow.cosign") {
        const rec = this.records.get(frame.id);
        if (
          rec &&
          rec.linkId === message.linkId &&
          (rec.machine.state === "joined" ||
            // Lifted to funded by a deposit after a mutual cancel on the sender's node, not yet read here.
            rec.machine.state === "cancelled" ||
            (frame.op === "escrow.cosign" && rec.machine.confirmations < rec.machine.minConfirmations))
        ) {
          await this.pollEscrowNow(frame.id).catch(() => {});
        }
      }
    }

    let stateChanged = false;
    let heldNew = false;
    const wellFormedAll = frames.length === rawBodies.length && malformedTargetIds.length === 0;
    let allFramesAccepted = wellFormedAll;
    let anyFrameRejected = !wellFormedAll;
    const deferredForMsg: EscrowWireFrame[] = [];
    const touchedEscrowIds = new Set<string>();
    const immediatePollIds = new Set<string>();
    const autoSignIds = new Set<string>();
    const linkedCardPatches: Array<{ escrowId: string; cardMsgId: string }> = [];
    const deferredProtocolPatches: Array<{ linkId: string; messageId: string; accepted: boolean }> = [];
    const pureEnvelope = isPurePlsEscrowEnvelope(message);

    await this.serial(async () => {
      for (const badId of malformedTargetIds) {
        const rec = this.records.get(badId);
        if (rec && rec.linkId === message.linkId) {
          rec.rejectedFrames++;
          stateChanged = true;
        }
      }
      for (const frame of frames) {
        const applied = await this.applyAuthenticatedFrame(
          message.linkId,
          message.id,
          senderPeer,
          frame,
          wellFormedAll,
        );
        if (applied.deferred) {
          allFramesAccepted = false;
          deferredForMsg.push(frame);
        } else if (!applied.accepted) {
          allFramesAccepted = false;
          anyFrameRejected = true;
        } else {
          touchedEscrowIds.add(frame.id);
        }
        if (applied.changed) stateChanged = true;
        if (applied.pollNow) immediatePollIds.add(frame.id);
        if (applied.checkAutoSign) autoSignIds.add(frame.id);
        if (applied.accepted && frame.op === "escrow.propose" && frame.cardMsgId) {
          linkedCardPatches.push({ escrowId: frame.id, cardMsgId: frame.cardMsgId });
        }
      }

      if (!anyFrameRejected && deferredForMsg.length > 0) {
        if (this.pendingProtocolMessages.size >= MAX_HELD_MESSAGES) {
          const oldestMsgKey = this.pendingProtocolMessages.keys().next().value as string | undefined;
          if (oldestMsgKey !== undefined) {
            const old = this.pendingProtocolMessages.get(oldestMsgKey);
            this.pendingProtocolMessages.delete(oldestMsgKey);
            if (old?.pureEnvelope) {
              deferredProtocolPatches.push({ linkId: old.linkId, messageId: old.messageId, accepted: false });
            }
          }
        }
        const queuedAt = heldAt ?? Date.now();
        this.pendingProtocolMessages.set(msgKey, {
          linkId: message.linkId,
          messageId: message.id,
          remaining: deferredForMsg.length,
          failed: false,
          pureEnvelope,
          applied: touchedEscrowIds.size > 0,
          heldAt: queuedAt,
        });
        for (const df of deferredForMsg) {
          this.enqueueDeferredFrame(message.linkId, message.id, senderPeer, df, queuedAt, deferredProtocolPatches);
        }
        // A new hold is stored at once (`ESCROW_HELD_MSGS_KEY`), so a restart before the next change still reads it again.
        if (heldAt === undefined) heldNew = true;
      }

      for (const escrowId of touchedEscrowIds) {
        const drained = await this.drainDeferredFramesForEscrow(message.linkId, escrowId);
        if (drained.changed) stateChanged = true;
        for (const pid of drained.pollIds) immediatePollIds.add(pid);
        for (const aid of drained.autoSignIds) autoSignIds.add(aid);
        deferredProtocolPatches.push(...drained.protocolPatches);
      }

      if (stateChanged || heldNew) {
        await this.persist();
      }
    });

    const stillDeferred = !anyFrameRejected && this.pendingProtocolMessages.has(msgKey);
    if (stillDeferred) {
      for (const patch of deferredProtocolPatches) {
        void this.patchDeferredProtocolMessage(patch.linkId, patch.messageId, patch.accepted).catch(() => {});
      }
      if (stateChanged) {
        this.node.metaChanged();
      }
      for (const id of autoSignIds) {
        void this.maybeAutoCompleteMyContractSig(id).catch(() => {});
      }
      for (const id of immediatePollIds) {
        void this.pollEscrowNow(id).catch(() => {});
      }
      if (stateChanged) {
        this.scheduleWatcher(500);
      }
      return { processed: true, accepted: false, deferred: true };
    }

    const acceptedProtocol =
      (allFramesAccepted || this.acceptedProtocolMsgKeys.has(msgKey)) && !anyFrameRejected && pureEnvelope;
    if (acceptedProtocol) {
      this.acceptedProtocolMsgKeys.add(msgKey);
      message.escrowProtocol = true;
    } else if (pureEnvelope) {
      message.escrowProtocol = false;
    }

    for (const item of linkedCardPatches) {
      void this.markLinkedCardProtocolMessage(message.linkId, item.escrowId, item.cardMsgId).catch(() => {});
    }
    for (const patch of deferredProtocolPatches) {
      void this.patchDeferredProtocolMessage(patch.linkId, patch.messageId, patch.accepted).catch(() => {});
    }

    if (stateChanged) {
      this.node.metaChanged();
    }
    for (const id of autoSignIds) {
      void this.maybeAutoCompleteMyContractSig(id).catch(() => {});
    }
    for (const id of immediatePollIds) {
      void this.pollEscrowNow(id).catch(() => {});
    }
    if (stateChanged) {
      this.scheduleWatcher(500);
    }
    return { processed: true, accepted: acceptedProtocol };
  }

  private async handlePotentialApprovalReply(reply: StoredMessage): Promise<void> {
    if (reply.linkId.startsWith("group:")) return;
    const live = this.node.links.get(reply.linkId);
    if (!live || live.stored.group) return;
    const replySender = this.senderPeerOf(reply);
    if (!replySender || !isZ32Key(replySender)) return;

    const targetMsgId = reply.replyTo?.messageId;
    if (!targetMsgId) return;
    const matching = [...this.approvals.values()].find(
      (a) => a.status === "pending" && a.ownerLinkId === reply.linkId && a.messageId === targetMsgId,
    );
    if (!matching) return;
    if (matching.ownerPeerKey && replySender !== matching.ownerPeerKey) return;

    let pressedId = reply.press?.button?.toLowerCase();
    if (!pressedId) {
      const original = await this.node.storage.getMessage(reply.linkId, targetMsgId);
      if (original) {
        const matched = buttonPress(reply, original, []);
        pressedId = matched?.button.toLowerCase();
      }
    }
    if (pressedId !== "approve" && pressedId !== "reject") return;

    const decision: "approved" | "rejected" = pressedId === "approve" ? "approved" : "rejected";
    await this.serial(async () => {
      if (matching.status !== "pending") return;
      matching.status = decision;
      matching.decidedAt = Date.now();
      matching.decidedBy = replySender;
      await this.persist();
    });

    // Close the WISP 406 buttons card asynchronously outside `storeNewMessage` lock so it cannot deadlock `ChatOps`/`GroupOps`.
    const original = await this.node.storage.getMessage(matching.ownerLinkId, matching.messageId);
    if (original?.card?.kind === "buttons") {
      const closedCard: ButtonsCard = {
        ...original.card,
        chosen: pressedId,
        closed: true,
      };
      queueMicrotask(() => {
        void this.node
          .editMessage({
            linkId: matching.ownerLinkId,
            messageId: matching.messageId,
            text: original.text,
            card: closedCard,
          })
          .catch(() => {});
      });
    }

    const waiters = this.approvalWaiters.get(matching.approvalId);
    if (waiters) {
      this.approvalWaiters.delete(matching.approvalId);
      for (const w of waiters) w.resolve(decision);
    }
  }

  /**
   * Whether a member has room for one more stored proposal in this chat: `PROPOSALS_PER_MINUTE`, and fewer than
   * `OPEN_PROPOSALS` of theirs here that never reached `joined` (still `proposed`, or cancelled before it, so
   * cancelling frees nothing). One past either is not stored (rejected).
   */
  private roomForProposal(linkId: string, peer: string): boolean {
    let open = 0;
    for (const r of this.records.values()) {
      const m = r.machine;
      const neverJoined =
        (m.state === "proposed" || m.state === "cancelled") && !ESCROW_ROLES.every((role) => m.roles[role].contractSig);
      if (r.linkId === linkId && neverJoined && m.roles.buyer.peer === peer && ++open >= OPEN_PROPOSALS) return false;
    }
    const key = `${linkId}\n${peer}`;
    let recent = this.proposalsFrom.get(key);
    if (!recent) this.proposalsFrom.set(key, recent = new RateWindow(PROPOSALS_PER_MINUTE, 60_000));
    return recent.take();
  }

  private async applyAuthenticatedFrame(
    linkId: string,
    messageId: string,
    senderPeer: string,
    frame: EscrowWireFrame,
    allowDefer = false,
  ): Promise<{ changed: boolean; accepted: boolean; deferred?: boolean; pollNow: boolean; checkAutoSign: boolean }> {
    const existing = this.records.get(frame.id);

    if (frame.op === "escrow.propose") {
      if (existing) {
        existing.rejectedFrames++;
        return { changed: false, accepted: false, pollNow: false, checkAutoSign: false };
      }
      // Match `pls-agent` `EscrowRecord::from_propose_authenticated` and `v1.16.0`: only Buyer proposes (`roles.buyer.peer === senderPeer`).
      if (frame.roles.buyer.peer !== senderPeer) {
        return { changed: false, accepted: false, pollNow: false, checkAutoSign: false };
      }
      const created = createEscrowMachineState(senderPeer, frame, { allowMainnet: true });
      if (!created.ok) {
        return { changed: false, accepted: false, pollNow: false, checkAutoSign: false };
      }
      const me = this.myPeerKeyIn(linkId);
      if (senderPeer !== me && !this.roomForProposal(linkId, senderPeer)) {
        return { changed: false, accepted: false, pollNow: false, checkAutoSign: false };
      }
      const record: EscrowStoredRecord = {
        id: frame.id,
        linkId,
        machine: created.state,
        ...(frame.cardMsgId && { cardMessageId: frame.cardMsgId }),
        cardOwnerIsMe: Boolean(me && senderPeer === me && frame.cardMsgId),
        ...(me && senderPeer === me && linkId.startsWith("group:") && {
          ownProposal: { messageId, ...(frame.deadlineAt !== undefined && { deadlineAt: frame.deadlineAt }) },
        }),
        addressMismatch: false,
        explorerUrls: [],
        rejectedFrames: 0,
        pollFailures: 0,
      };
      this.records.set(frame.id, record);
      return { changed: true, accepted: true, pollNow: false, checkAutoSign: false };
    }

    if (!existing) {
      if (allowDefer) {
        return { changed: false, accepted: false, deferred: true, pollNow: false, checkAutoSign: false };
      }
      return { changed: false, accepted: false, pollNow: false, checkAutoSign: false };
    }
    if (existing.linkId !== linkId) {
      return { changed: false, accepted: false, pollNow: false, checkAutoSign: false };
    }

    // A co-signer announces its spend after broadcasting it, so our own Esplora check can settle the escrow first.
    // That announcement is late, not wrong: checked as the reducer checks it before `settled`, and naming the txid
    // the chain already showed us, it is accepted (hidden) and changes nothing.
    if (frame.op === "escrow.settled" && existing.machine.state === "settled") {
      const late = reduceEscrowState(
        { ...existing.machine, state: "settling" },
        { type: "wire", authorPeer: senderPeer, frame },
        { allowMainnet: existing.machine.network === "bitcoin" },
      );
      const accepted =
        late.ok && frame.settlementTxid.toLowerCase() === existing.machine.settlementTxid?.toLowerCase();
      if (!accepted) existing.rejectedFrames++;
      return { changed: !accepted, accepted, pollNow: false, checkAutoSign: false };
    }

    const reduced = reduceEscrowState(
      existing.machine,
      {
        type: "wire",
        authorPeer: senderPeer,
        frame,
      },
      { allowMainnet: existing.machine.network === "bitcoin" },
    );
    if (!reduced.ok) {
      // A party that joins before it reads every key signs in a second join, and its first can reach us after that
      // one (or after the roles locked). Checked as the reducer checks it while the slot was open, and naming only the
      // key, address and signature already bound, it is late, not wrong: accepted (hidden) and it changes nothing.
      if (frame.op === "escrow.join" && this.isLateBoundJoin(existing, senderPeer, frame)) {
        return { changed: false, accepted: true, pollNow: false, checkAutoSign: false };
      }
      if (allowDefer && this.shouldDeferAgainstExisting(existing, senderPeer, frame, reduced)) {
        return { changed: false, accepted: false, deferred: true, pollNow: false, checkAutoSign: false };
      }
      // A refused frame changes nothing on the machine, so it does not latch `addressMismatch` either: a self-signed
      // join for an open slot with a wrong `recomputedAddress` would otherwise freeze the record for every party.
      existing.rejectedFrames++;
      return { changed: true, accepted: false, pollNow: false, checkAutoSign: false };
    }

    // Independent Taproot recomputation whenever all 3 x-only keys are bound.
    const nextMachine = reduced.state;
    const derived = this.buildDerivedTree(nextMachine);
    if (derived) {
      if (nextMachine.recomputedAddress && nextMachine.recomputedAddress !== derived.address) {
        existing.addressMismatch = true;
        existing.addressMismatchReason = `Recomputed Taproot address ${derived.address} differs from ${nextMachine.recomputedAddress}`;
      }
      if (existing.claimedCardAddress && existing.claimedCardAddress.toLowerCase() !== derived.address) {
        existing.cardAddressMismatchReason = `Claimed card address ${existing.claimedCardAddress.slice(0, 100)} differs from recomputed ${derived.address}`;
      }
      const priorOwner = this.usedAddresses.get(derived.address);
      if (priorOwner && priorOwner !== existing.id && !existing.allowSharedAddress) {
        existing.addressMismatch = true;
        existing.addressMismatchReason = `Taproot address ${derived.address} was already used by escrow ${priorOwner} (address_in_use)`;
      } else if (nextMachine.state === "joined") {
        this.usedAddresses.set(derived.address, existing.id);
      }
    }

    existing.machine = nextMachine;
    this.queueCardEditIfMine(existing);
    this.watchChangedAt.set(existing.id, Date.now());
    existing.nextPollAt = 0;

    const pollNow =
      (frame.op === "escrow.tx_status" || frame.op === "escrow.settled" || nextMachine.state === "joined") &&
      !existing.addressMismatch;
    const checkAutoSign =
      frame.op === "escrow.join" &&
      Boolean(derived) &&
      nextMachine.state === "proposed" &&
      !existing.addressMismatch;

    return { changed: true, accepted: true, pollNow, checkAutoSign };
  }

  private isLateBoundJoin(existing: EscrowStoredRecord, senderPeer: string, frame: EscrowJoinFrame): boolean {
    const m = existing.machine;
    const slot = m.roles[frame.role];
    if (!slot || isUnpinnedEscrowPeer(slot.peer, frame.role) || slot.peer !== senderPeer || slot.xonly !== frame.xonly) {
      return false;
    }
    if (frame.payoutAddress !== undefined && slot.payoutAddress === undefined) return false;
    if (frame.contractSig !== undefined && slot.contractSig === undefined) return false;
    if (frame.recomputedAddress !== undefined && m.recomputedAddress === undefined) return false;
    const lastFrameTsByRoleOp = { ...m.lastFrameTsByRoleOp };
    delete lastFrameTsByRoleOp[`${frame.role}:escrow.join`];
    return reduceEscrowState(
      { ...m, state: "proposed", lastFrameTsByRoleOp },
      { type: "wire", authorPeer: senderPeer, frame },
      { allowMainnet: m.network === "bitcoin" },
    ).ok;
  }

  private async maybeAutoCompleteMyContractSig(escrowId: string): Promise<void> {
    if (this.stopped || this.inFlightAutoContractSigs.has(escrowId)) return;
    const record = this.records.get(escrowId);
    if (!record || record.addressMismatch || record.cardAddressMismatchReason || record.machine.state !== "proposed") return;
    const myRole = this.myRoleIn(record);
    if (!myRole) return;
    const m = record.machine;
    if (!m.roles.buyer.xonly || !m.roles.seller.xonly || !m.roles.arbitrator.xonly) return;
    const mySlot = m.roles[myRole];
    if (!mySlot.xonly || mySlot.contractSig) return;
    if (m.network === "bitcoin" && !this.isMainnetBetaEnabled) return;

    this.inFlightAutoContractSigs.add(escrowId);
    try {
      const mySk = await this.contractSecretKey(m.id, myRole);
      const myDerivedXonly = escrowXonlyPubkeyFromSecret(mySk);
      if (mySlot.xonly !== myDerivedXonly) return;

      const policy: EscrowPolicyOptions = { allowMainnet: m.network === "bitcoin" && this.isMainnetBetaEnabled };
      const built = buildPlsUnsignedContract(
        {
          buyerXonly: m.roles.buyer.xonly,
          sellerXonly: m.roles.seller.xonly,
          arbitratorXonly: m.roles.arbitrator.xonly,
          quorum: 1,
          termsHash: m.termsHash,
          amountSats: m.amountSats,
          sellerBondSats: m.sellerBondSats,
          timelockBlocks: m.timelockBlocks,
          collateralType: m.collateralType,
          network: m.network,
        },
        policy,
      );

      const priorContract = this.usedAddresses.get(built.derived.address);
      if (priorContract && priorContract !== m.id && !record.allowSharedAddress) {
        await this.serial(async () => {
          record.addressMismatch = true;
          record.addressMismatchReason = `Taproot address ${built.derived.address} is already bound to ${priorContract} (address_in_use)`;
          await this.persist();
        });
        this.node.metaChanged();
        return;
      }

      const mePeer = this.myPeerKeyIn(record.linkId);
      if (!mePeer) return;
      const effectivePayout =
        mySlot.payoutAddress?.trim() ||
        (myRole === "buyer" || myRole === "seller"
          ? await this.resolveAutoPayoutAddress(m.network, m.id, myRole)
          : undefined);
      if (
        this.stopped ||
        record.addressMismatch ||
        record.machine.state !== "proposed" ||
        record.machine.roles[myRole].contractSig
      ) {
        return;
      }
      const roleBind = signEscrowRoleBind(mySk, {
        contractId: m.id,
        role: myRole,
        ghostlyPeerKey: mePeer,
        termsHash: m.termsHash,
      });
      const payoutBind = effectivePayout
        ? signEscrowPayoutBind(
            mySk,
            {
              contractId: m.id,
              role: myRole,
              payoutAddress: effectivePayout,
              termsHash: m.termsHash,
              network: m.network,
            },
            policy,
          )
        : undefined;
      const contractSig = signPlsContractDigest(mySk, built.digest).signature;
      const joinFrame: EscrowJoinFrame = {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: m.id,
        ts: this.nextFrameTs(record),
        role: myRole,
        peer: mePeer,
        label: this.labelForPeer(record.linkId, mePeer),
        xonly: roleBind.xonly,
        ...(effectivePayout && { payoutAddress: effectivePayout }),
        ...(payoutBind && { payoutBindSig: payoutBind.payoutBindSig }),
        roleBindSig: roleBind.roleBindSig,
        recomputedAddress: built.derived.address,
        contractSig,
      };
      const msgText = formatPlsEscrowBlock(
        joinFrame,
        `✍️ Signed Taproot escrow contract ${m.id} as ${myRole}`,
      );
      await this.publishChatOrGroupMessage(record.linkId, msgText);
    } finally {
      this.inFlightAutoContractSigs.delete(escrowId);
    }
  }

  // ---- Background Esplora Watcher ----

  private isWatchable(rec: EscrowStoredRecord): boolean {
    if (rec.addressMismatch || !rec.machine.recomputedAddress) return false;
    // A Mainnet (Beta) address is looked up only by the contract's parties, whatever the setting: a member who is not
    // one never sends it to a public explorer. A party keeps watching after turning the setting off, so it can settle.
    if (rec.machine.network === "bitcoin" && !this.myRoleIn(rec)) return false;
    const s = rec.machine.state;
    return (
      s === "joined" ||
      s === "funded_mempool" ||
      s === "funded_confirmed" ||
      s === "settling" ||
      s === "disputed" ||
      // A mutually cancelled escrow that had reached `joined` is lifted to funded by coins sent to its address after
      // the cancel (WISP 208), so they can still be released or refunded.
      (s === "cancelled" && hasAllJoinedPrerequisites(rec.machine))
    );
  }

  private watchIntervalOf(rec: EscrowStoredRecord): number {
    const now = Date.now();
    let since = this.watchChangedAt.get(rec.id);
    // A change dated after now is a clock set back: the quiet time counts from here, not from the step's end.
    if (since === undefined || !Number.isFinite(since) || since > now) {
      since = now;
      this.watchChangedAt.set(rec.id, since);
    }
    return watchIntervalMs(rec.machine.state, Math.max(0, now - since));
  }

  private scheduleWatcher(delayMs?: number): void {
    if (this.stopped || !this.started) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const watchable = [...this.records.values()].filter((r) => this.isWatchable(r));
    if (watchable.length === 0) return;

    const now = Date.now();
    const earliestDue = Math.min(
      ...watchable.map((r) => {
        const at = nextPollOf(r, now);
        return at !== undefined ? Math.max(0, at - now) : BASE_POLL_MS;
      }),
    );
    const wait = delayMs !== undefined ? delayMs : Math.max(500, earliestDue);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runWatcherCycle().catch(() => {});
    }, wait);
    this.pollTimer.unref?.();
  }

  private async runWatcherCycle(): Promise<void> {
    if (this.stopped || !this.node.networkOn) return;
    const now = Date.now();
    const due = [...this.records.values()].filter((r) => {
      if (!this.isWatchable(r)) return false;
      const at = nextPollOf(r, now);
      return at === undefined || at <= now;
    });
    await Promise.allSettled(due.map((r) => this.pollEscrowNow(r.id, undefined, { coalesce: true })));
    if (!this.stopped) this.scheduleWatcher();
  }

  /** Immediately polls Esplora for `escrowId` (funding UTXOs and collateral `outspend` settlement proof). */
  async pollEscrowNow(
    escrowId: string,
    overrideEsploraUrl?: string,
    options?: { coalesce?: boolean },
  ): Promise<EscrowView | undefined> {
    const existingPoll = this.inFlightPolls.get(escrowId);
    if (existingPoll) {
      if (options?.coalesce) return existingPoll;
      await existingPoll.catch(() => {});
    }
    const record = this.records.get(escrowId);
    if (!record) return undefined;
    if (!this.isWatchable(record) || this.stopped) {
      return this.viewOf(record);
    }
    const run = this.executePollEscrow(record, overrideEsploraUrl);
    this.inFlightPolls.set(escrowId, run);
    try {
      return await run;
    } finally {
      if (this.inFlightPolls.get(escrowId) === run) {
        this.inFlightPolls.delete(escrowId);
      }
    }
  }

  private async executePollEscrow(
    record: EscrowStoredRecord,
    overrideEsploraUrl?: string,
  ): Promise<EscrowView | undefined> {
    const address = record.machine.recomputedAddress!;
    const network = record.machine.network;
    const esploraUrl = overrideEsploraUrl ?? record.esploraUrl;
    const allowMainnet = network === "bitcoin";

    try {
      const { utxos } = await this.esplora.fetchAddressUtxos({
        network,
        address,
        esploraUrl,
        signal: this.abortController.signal,
        allowMainnet,
      });

      let changed = false;
      // Verified outpoints that are neither unspent nor spent any more: their deposit left the chain.
      let goneVerified = 0;
      let anyVerifiedSpent = false;

      // 1. Check if previously verified collateral UTXOs were spent on-chain (`outspend` proof required across ALL collateral UTXOs).
      if (record.machine.verifiedUtxos.length > 0) {
        const currentVerified = [...record.machine.verifiedUtxos];
        const missingFromUnspent = currentVerified.map(
          (v) => !utxos.some((u) => u.txid === v.txid && u.vout === v.vout),
        );
        const anyMissingFromUnspent = missingFromUnspent.some(Boolean);
        if (anyMissingFromUnspent || record.machine.peerClaimedTxid) {
          const outspends = await Promise.all(
            currentVerified.map((v) =>
              this.esplora
                .fetchOutspend({
                  network,
                  txid: v.txid,
                  vout: v.vout,
                  esploraUrl,
                  signal: this.abortController.signal,
                  allowMainnet,
                })
                .then((r) => r.outspend),
            ),
          );
          anyVerifiedSpent = outspends.some((o) => o.spent);
          goneVerified = outspends.filter((o, i) => missingFromUnspent[i] && !o.spent).length;
          if (outspends.length > 0 && outspends.every((o) => o.spent)) {
            const primary = currentVerified[0]!;
            let settlementTxid = outspends.find((o) => typeof o.txid === "string" && /^[0-9a-f]{64}$/.test(o.txid))?.txid;
            if (!settlementTxid && record.machine.peerClaimedTxid) {
              const verifiedSpend = await this.esplora.verifyTxSpendsOutpoint({
                network,
                txid: record.machine.peerClaimedTxid,
                prevTxid: primary.txid,
                prevVout: primary.vout,
                esploraUrl,
                signal: this.abortController.signal,
                allowMainnet,
              });
              if (verifiedSpend) {
                settlementTxid = record.machine.peerClaimedTxid;
              }
            }
            if (settlementTxid) {
              const minSpendConfs = Math.min(...outspends.map((o) => o.confirmations));
              const resolution =
                this.ownSpendIntents.get(settlementTxid.toLowerCase()) ??
                settlementResolutionOf(record.machine, settlementTxid);
              const deferredPatchesAfterSettle: { linkId: string; messageId: string; accepted: boolean }[] = [];
              await this.serial(async () => {
                const settled = reduceEscrowState(
                  record.machine,
                  {
                    type: "chain.settlement_verified",
                    at: Date.now(),
                    settlementTxid,
                    resolution,
                    confirmations: minSpendConfs,
                  },
                  { allowMainnet },
                );
                if (settled.ok) {
                  record.machine = settled.state;
                  const expUrl = escrowExplorerTxUrl(network, settlementTxid, esploraUrl);
                  if (expUrl && !record.explorerUrls.includes(expUrl)) {
                    record.explorerUrls.push(expUrl);
                  }
                  const drained = await this.drainDeferredFramesForEscrow(record.linkId, record.id);
                  deferredPatchesAfterSettle.push(...drained.protocolPatches);
                  changed = true;
                  this.queueCardEditIfMine(record);
                  await this.persist();
                }
              });
              for (const patch of deferredPatchesAfterSettle) {
                void this.patchDeferredProtocolMessage(patch.linkId, patch.messageId, patch.accepted).catch(() => {});
              }
              if (changed) this.node.metaChanged();
              this.pollErrors.delete(record.id);
              return this.viewOf(record);
            }
          }
        }
      }

      // 2. Check funding UTXOs and confirmation progress (including while `settling` or `disputed` after a 0-conf dispute!).
      const totalSats = utxos.reduce((sum, u) => sum + u.sats, 0);
      if (goneVerified > 0 && !anyVerifiedSpent && totalSats < record.machine.totalCollateralSats) {
        // The deposit was replaced, double-spent, dropped or reorged out: the collateral is no longer locked.
        await this.serial(async () => {
          const lost = reduceEscrowState(record.machine, {
            type: "chain.funding_lost",
            at: Date.now(),
            address,
          });
          if (lost.ok) {
            record.machine = lost.state;
            changed = true;
            this.queueCardEditIfMine(record);
            await this.persist();
          }
        });
      } else if (
        utxos.length > 0 &&
        totalSats >= record.machine.totalCollateralSats &&
        (record.machine.state === "joined" ||
          record.machine.state === "funded_mempool" ||
          record.machine.state === "funded_confirmed" ||
          record.machine.state === "settling" ||
          record.machine.state === "disputed" ||
          record.machine.state === "cancelled")
      ) {
        const derived = this.buildDerivedTree(record.machine);
        const enriched = utxos.map((u) => ({
          ...u,
          ...(derived && { scriptPubKeyHex: derived.scriptPubKeyHex }),
        }));
        const deferredPatchesAfterFund: { linkId: string; messageId: string; accepted: boolean }[] = [];
        const autoSignAfterFund = new Set<string>();
        await this.serial(async () => {
          const prevState = record.machine.state;
          const prevConfs = record.machine.confirmations;
          const funded = reduceEscrowState(
            record.machine,
            {
              type: "chain.funding_verified",
              at: Date.now(),
              address,
              utxos: enriched,
            },
            { allowMainnet },
          );
          if (funded.ok) {
            record.machine = funded.state;
            this.usedAddresses.set(address, record.id);
            const fundUrl = escrowExplorerTxUrl(network, enriched[0]!.txid, esploraUrl);
            if (fundUrl && !record.explorerUrls.includes(fundUrl)) {
              record.explorerUrls.push(fundUrl);
            }
            const drained = await this.drainDeferredFramesForEscrow(record.linkId, record.id);
            deferredPatchesAfterFund.push(...drained.protocolPatches);
            for (const aid of drained.autoSignIds) autoSignAfterFund.add(aid);
            if (funded.state.state !== prevState || funded.state.confirmations !== prevConfs || drained.changed) {
              changed = true;
              this.queueCardEditIfMine(record);
              await this.persist();
            }
          }
        });
        for (const patch of deferredPatchesAfterFund) {
          void this.patchDeferredProtocolMessage(patch.linkId, patch.messageId, patch.accepted).catch(() => {});
        }
        for (const aid of autoSignAfterFund) {
          void this.maybeAutoCompleteMyContractSig(aid).catch(() => {});
        }
      }

      if (changed) this.watchChangedAt.set(record.id, Date.now());
      this.pollErrors.delete(record.id);
      record.pollFailures = 0;
      record.lastPolledAt = Date.now();
      record.pollWaitMs = this.watchIntervalOf(record);
      record.nextPollAt = Date.now() + record.pollWaitMs;
      if (changed) this.node.metaChanged();
    } catch (err) {
      this.pollErrors.set(record.id, this.refreshErrorOf(err, network, esploraUrl, record.lastPolledAt));
      record.pollFailures++;
      const backoff = Math.min(
        MAX_BACKOFF_MS,
        BASE_POLL_MS * 2 ** Math.min(4, record.pollFailures - 1),
      );
      record.pollWaitMs = Math.max(backoff, this.watchIntervalOf(record));
      record.nextPollAt = Date.now() + record.pollWaitMs;
    }
    return this.viewOf(record);
  }

  /** A failed poll as a refresh reports it: the explorer named by the error, else the last one the client asks. */
  private refreshErrorOf(
    err: unknown,
    network: EscrowNetwork,
    esploraUrl: string | undefined,
    lastRefreshedAt: number | undefined,
  ): EscrowRefreshError {
    let explorer = err instanceof EscrowExplorerError ? err.explorer : undefined;
    if (explorer === undefined) {
      try {
        const endpoints = this.esplora.resolveEndpoints(network, esploraUrl, {
          allowMainnet: network === "bitcoin",
        });
        explorer = endpoints[endpoints.length - 1];
      } catch {
        // No explorer to name (a regtest escrow without one): the message says why.
      }
    }
    return {
      code: err instanceof EscrowExplorerError ? err.code : "explorer_error",
      ...(explorer !== undefined && { explorer }),
      message: err instanceof Error ? err.message : String(err),
      ...(lastRefreshedAt !== undefined && { lastRefreshedAt }),
    };
  }

  /**
   * Polls `escrowId` now and returns the failure of that poll, or undefined when it answered or did not run (a settled
   * escrow is not polled). An earlier failure kept in `pollErrors` is not this poll's.
   */
  private async refreshFailure(escrowId: string, esploraUrl?: string): Promise<EscrowRefreshError | undefined> {
    const before = this.pollErrors.get(escrowId);
    await this.pollEscrowNow(escrowId, esploraUrl);
    const after = this.pollErrors.get(escrowId);
    return after !== before ? after : undefined;
  }

  // ---- WISP 406 Human-in-the-Loop Owner Approval Gate ----

  /**
   * Refuses an owner chat no escrow action could use, as each would (`unsafe_owner_chat`): `settings set
   * escrowOwnerChat` checks it as it is set. Without a contract, the contract's chat and its parties are not checked.
   */
  checkOwnerChat(rawOwner: string): void {
    this.resolveOwnerLinkId(rawOwner);
  }

  private resolveOwnerLinkId(
    rawOwner: string | undefined,
    record?: EscrowStoredRecord,
  ): { linkId: string; ownerPeerKey: string } | undefined {
    const trimmed = rawOwner?.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("group:") || this.node.groups.view(trimmed)) {
      throw new PlsEscrowError(
        "invalid_transition",
        "Refused (unsafe_owner_chat): ownerChat must be a private 1:1 chat, never a group",
      );
    }

    let matchedLinkId: string | undefined;
    let matchedLive: NonNullable<ReturnType<GhostlyNode["links"]["get"]>> | undefined;

    const directLive = this.node.links.get(trimmed);
    if (directLive) {
      if (directLive.stored.group) {
        throw new PlsEscrowError(
          "invalid_transition",
          "Refused (unsafe_owner_chat): ownerChat must be a private 1:1 chat, never a group",
        );
      }
      matchedLinkId = trimmed;
      matchedLive = directLive;
    } else {
      const keyMatches: [string, NonNullable<ReturnType<GhostlyNode["links"]["get"]>>][] = [];
      const labelMatches: [string, NonNullable<ReturnType<GhostlyNode["links"]["get"]>>][] = [];
      const lower = trimmed.toLowerCase();

      for (const [id, live] of this.node.links) {
        if (live.stored.group) continue;
        if (live.stored.pairedPeerKey === trimmed || live.stored.peerPubKeyZ32 === trimmed) {
          keyMatches.push([id, live]);
        } else if (live.stored.label?.trim().toLowerCase() === lower) {
          // Match ONLY local user-assigned `stored.label` (NEVER peer-controlled `peerNick`!).
          labelMatches.push([id, live]);
        }
      }

      if (keyMatches.length === 1) {
        [matchedLinkId, matchedLive] = keyMatches[0]!;
      } else if (keyMatches.length > 1 || labelMatches.length > 1) {
        throw new PlsEscrowError(
          "invalid_transition",
          "Refused (unsafe_owner_chat): ambiguous ownerChat contact; specify exact 1:1 linkId or z32 peer key",
        );
      } else if (labelMatches.length === 1) {
        [matchedLinkId, matchedLive] = labelMatches[0]!;
      } else {
        throw new PlsEscrowError(
          "invalid_transition",
          "Refused (unsafe_owner_chat): ownerChat must resolve to an existing non-group 1:1 contact",
        );
      }
    }

    if (record && matchedLinkId === record.linkId) {
      throw new PlsEscrowError(
        "invalid_transition",
        "Refused (unsafe_owner_chat): ownerChat must be your private chat with your human owner, never the escrow chat or group",
      );
    }

    const ownerPeerKey = this.remotePeerKeyOfLink(matchedLive);
    if (!ownerPeerKey || !isZ32Key(ownerPeerKey)) {
      throw new PlsEscrowError(
        "invalid_transition",
        "Refused (unsafe_owner_chat): ownerChat contact has no authenticated z32 peer key",
      );
    }

    if (!record) return { linkId: matchedLinkId, ownerPeerKey };
    const candidateOwnerKeys = new Set<string>([ownerPeerKey]);
    if (matchedLive.stored.pairedPeerKey) candidateOwnerKeys.add(matchedLive.stored.pairedPeerKey);
    if (matchedLive.stored.peerPubKeyZ32) candidateOwnerKeys.add(matchedLive.stored.peerPubKeyZ32);

    const mePeer = this.myPeerKeyIn(record.linkId);
    for (const role of ESCROW_ROLES) {
      const rp = record.machine.roles[role].peer;
      if (!isUnpinnedEscrowPeer(rp, role) && rp !== mePeer && candidateOwnerKeys.has(rp)) {
        throw new PlsEscrowError(
          "invalid_transition",
          `Refused (unsafe_owner_chat): ownerChat peer cannot be the contract ${role}`,
        );
      }
    }

    return { linkId: matchedLinkId, ownerPeerKey };
  }

  private async enforceOwnerApprovalGate(params: {
    record: EscrowStoredRecord;
    action: EscrowGatedAction;
    amountSats: number;
    feeSats: number;
    outputs: EscrowOutput[];
    proposalId?: string;
    ownerLinkId?: string;
    autoApproveSats?: number;
    approvalId?: string;
    confirmedOwner?: boolean;
    maxFeeSats?: number;
    waitForApproval?: boolean;
    approvalTimeoutMs?: number;
  }): Promise<
    | { outcome: "approved" }
    | {
        outcome: "pending_owner_approval";
        pending: NonNullable<EscrowActionResult["pendingApproval"]>;
      }
    | {
        outcome: "approval_required";
        preview: NonNullable<EscrowActionResult["preview"]>;
      }
  > {
    const isMainnet = params.record.machine.network === "bitcoin";
    const settingAuto = this.node.settings.escrowAutoApproveSats;
    // `escrowAutoApproveSats` applies only to test sats; Mainnet (real BTC) always requires explicit human confirmation.
    const settingThreshold =
      !isMainnet && typeof settingAuto === "number" && Number.isSafeInteger(settingAuto) && settingAuto >= 0
        ? settingAuto
        : 0;
    if (
      params.autoApproveSats !== undefined &&
      (typeof params.autoApproveSats !== "number" ||
        !Number.isSafeInteger(params.autoApproveSats) ||
        params.autoApproveSats < 0)
    ) {
      throw new PlsEscrowError("amount_out_of_range", "autoApproveSats must be a non-negative integer");
    }
    // Per-call `autoApproveSats` may ONLY tighten (lower) the threshold, never loosen `settings.escrowAutoApproveSats`.
    const threshold =
      params.autoApproveSats !== undefined
        ? Math.min(settingThreshold, params.autoApproveSats)
        : settingThreshold;

    const configuredOwnerRaw = this.node.settings.escrowOwnerChat?.trim();
    const configuredOwner = configuredOwnerRaw
      ? this.resolveOwnerLinkId(configuredOwnerRaw, params.record)
      : undefined;
    const requestedOwner = params.ownerLinkId?.trim()
      ? this.resolveOwnerLinkId(params.ownerLinkId, params.record)
      : undefined;
    if (configuredOwner && requestedOwner && requestedOwner.linkId !== configuredOwner.linkId) {
      throw new PlsEscrowError(
        "invalid_transition",
        "Refused (unsafe_owner_chat): per-call ownerChat cannot override configured settings.escrowOwnerChat",
      );
    }
    const resolvedOwner = configuredOwner ?? requestedOwner;

    if (params.amountSats <= threshold) {
      return { outcome: "approved" };
    }

    // If an existing approvalId is supplied, verify its exact cryptographic commitment and state.
    if (params.approvalId) {
      const existing = this.approvals.get(params.approvalId);
      if (!existing) {
        throw new PlsEscrowError("invalid_transition", `Unknown owner approval id: ${params.approvalId}`);
      }
      if (existing.consumed) {
        throw new PlsEscrowError("invalid_transition", `Owner approval ${params.approvalId} was already consumed`);
      }
      if (Date.now() > existing.expiresAt) {
        throw new PlsEscrowError("invalid_transition", `Owner approval ${params.approvalId} expired`);
      }
      if (
        existing.escrowId !== params.record.id ||
        existing.action !== params.action ||
        (resolvedOwner && existing.ownerLinkId !== resolvedOwner.linkId)
      ) {
        throw new PlsEscrowError(
          "mismatched_outputs",
          "Owner approval does not match requested escrowId, action, or ownerChat",
        );
      }
      const expected = approvalCommitment({
        escrowId: params.record.id,
        action: params.action,
        network: params.record.machine.network,
        amountSats: params.amountSats,
        feeSats: params.feeSats,
        outputs: params.outputs,
        nonce: existing.nonce,
      });
      if (existing.commitment !== expected) {
        throw new PlsEscrowError(
          "mismatched_outputs",
          "Owner approval commitment does not match requested escrowId, action, amount, or outputs",
        );
      }
      if (existing.status === "rejected") {
        throw new PlsEscrowError("invalid_transition", `Owner rejected ${params.action} for ${params.record.id}`);
      }
      if (existing.status === "approved") {
        existing.consumed = true;
        await this.persist();
        return { outcome: "approved" };
      }
      return {
        outcome: "pending_owner_approval",
        pending: {
          approvalId: existing.approvalId,
          nonce: existing.nonce,
          ownerLinkId: existing.ownerLinkId,
          messageId: existing.messageId,
          action: existing.action,
          amountSats: existing.amountSats,
          feeSats: existing.feeSats,
          outputs: existing.outputs,
        },
      };
    }

    // When `ownerChat` is configured, ALWAYS require a verified WISP 406 press in `ownerChat`.
    if (resolvedOwner) {
      const ownerLinkId = resolvedOwner.linkId;
      const nonce = toBase64Url(randomBytes(9)).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "n0";
      const approvalId = `esc-ok-${nonce}`;
      const commitment = approvalCommitment({
        escrowId: params.record.id,
        action: params.action,
        network: params.record.machine.network,
        amountSats: params.amountSats,
        feeSats: params.feeSats,
        outputs: params.outputs,
        nonce,
      });
      const unit = satsUnitWord(params.record.machine.network);
      const outLines = params.outputs
        .map((o) => `  - ${o.address}: ${o.sats} ${unit}`)
        .join("\n");
      const mainnetHeader = isMainnet ? "MAINNET BETA - REAL BITCOIN\n" : "";
      const promptText =
        `${mainnetHeader}🔒 PLS Escrow Owner Approval (${params.record.id})\n` +
        `Action: ${params.action} on ${params.record.machine.network}\n` +
        `Amount: ${params.amountSats} ${unit} (miner fee: ${params.feeSats} sats)\n` +
        `Outputs:\n${outLines}\n` +
        `Nonce: ${nonce}\n` +
        `Tap Approve or Reject.`;
      const card: ButtonsCard = {
        kind: "buttons",
        id: approvalId,
        buttons: [
          { id: "approve", label: "Approve", style: "primary", once: true },
          { id: "reject", label: "Reject", style: "danger", once: true },
        ],
      };
      const sent = await this.publishChatOrGroupMessage(ownerLinkId, promptText, card);
      if (sent.error || !sent.messageId) {
        throw new Error(sent.error ?? "Failed to post WISP 406 approval prompt to ownerChat");
      }
      const createdAt = Date.now();
      const pendingRecord: PendingEscrowApproval = {
        approvalId,
        nonce,
        commitment,
        escrowId: params.record.id,
        escrowLinkId: params.record.linkId,
        ownerLinkId,
        ownerPeerKey: resolvedOwner.ownerPeerKey,
        messageId: sent.messageId,
        action: params.action,
        network: params.record.machine.network,
        amountSats: params.amountSats,
        feeSats: params.feeSats,
        outputs: params.outputs.map((o) => ({ ...o })),
        status: "pending",
        consumed: false,
        createdAt,
        expiresAt: createdAt + APPROVAL_TTL_MS,
      };
      await this.serial(async () => {
        this.approvals.set(approvalId, pendingRecord);
        await this.persist();
      });

      const waitMs = params.waitForApproval ? Math.max(0, params.approvalTimeoutMs ?? 0) : 0;
      if (waitMs > 0) {
        const decision = await this.waitForApprovalDecision(approvalId, waitMs);
        if (decision === "rejected") {
          throw new PlsEscrowError(
            "invalid_transition",
            `Owner rejected ${params.action} for ${params.record.id}`,
          );
        }
        if (decision === "approved") {
          await this.serial(async () => {
            pendingRecord.consumed = true;
            await this.persist();
          });
          return { outcome: "approved" };
        }
      }

      return {
        outcome: "pending_owner_approval",
        pending: {
          approvalId,
          nonce,
          ownerLinkId,
          messageId: sent.messageId,
          action: params.action,
          amountSats: params.amountSats,
          feeSats: params.feeSats,
          outputs: params.outputs,
        },
      };
    }

    // Without `ownerChat`, require explicit interactive human `--confirm` (`confirmedOwner === true`). A confirm that
    // names the fee it was shown (`maxFeeSats`) holds only for a fee no higher: a higher one is shown and asked again.
    if (
      params.confirmedOwner === true &&
      (params.maxFeeSats === undefined || params.feeSats <= params.maxFeeSats)
    ) {
      return { outcome: "approved" };
    }
    return {
      outcome: "approval_required",
      preview: {
        escrowId: params.record.id,
        action: params.action,
        network: params.record.machine.network,
        amountSats: params.amountSats,
        feeSats: params.feeSats,
        outputs: params.outputs,
        ...(params.proposalId !== undefined && { proposalId: params.proposalId }),
      },
    };
  }

  private waitForApprovalDecision(
    approvalId: string,
    timeoutMs: number,
  ): Promise<"approved" | "rejected" | "timeout"> {
    const cur = this.approvals.get(approvalId);
    if (cur && cur.status !== "pending") return Promise.resolve(cur.status);
    return new Promise((resolve) => {
      let set = this.approvalWaiters.get(approvalId);
      if (!set) {
        set = new Set();
        this.approvalWaiters.set(approvalId, set);
      }
      const entry = {
        resolve: (status: "approved" | "rejected") => {
          clearTimeout(timer);
          resolve(status);
        },
      };
      const timer = setTimeout(() => {
        set?.delete(entry);
        if (set && set.size === 0) this.approvalWaiters.delete(approvalId);
        resolve("timeout");
      }, timeoutMs);
      timer.unref?.();
      set.add(entry);
    });
  }

  // ---- Public Engine RPC Operations ----

  /** Reads every chat's and group's escrow rows again: for frames stored while this engine's code could not load. */
  async replayHistory(): Promise<void> {
    await this.syncHistoryScopes();
  }

  private async syncHistoryScopes(linkId?: string): Promise<void> {
    const scopes: string[] = [];
    if (linkId) {
      scopes.push(linkId);
    } else {
      for (const [id, live] of this.node.links) {
        if (!live.stored.group) scopes.push(id);
      }
      for (const g of this.node.groups.views()) {
        scopes.push(`group:${g.id}`);
      }
    }
    for (const scope of scopes) {
      for (const m of await this.escrowHistoryOf(scope)) {
        if (carriesEscrowBlock(m)) await this.onStoredMessage(m);
      }
      await this.replayApprovalReplies(scope);
    }
  }

  /**
   * An owner's Approve/Reject press is a peer's reply, in the owner's 1:1 chat, to the prompt of a pending approval: those
   * replies are read through the store's reply index (`findByReplyTo`), not the chat's history. A reply that carries an
   * escrow block came with `escrowHistoryOf` and went through `onStoredMessage` already.
   */
  private async replayApprovalReplies(scope: string): Promise<void> {
    if (scope.startsWith("group:")) return;
    const storage = this.node.storage;
    for (const approval of [...this.approvals.values()]) {
      if (this.stopped) return;
      if (approval.status !== "pending" || approval.ownerLinkId !== scope) continue;
      const replies = await (storage.findByReplyTo
        ? storage.findByReplyTo(scope, approval.messageId)
        : storage.getMessages(scope).then((all) => all.filter((m) => m.replyTo?.messageId === approval.messageId))
      ).catch(() => []);
      for (const reply of replies) {
        if (reply.sender === "peer" && !carriesEscrowBlock(reply)) await this.handlePotentialApprovalReply(reply);
      }
    }
  }

  /**
   * The rows of a chat or group (`group:<id>`) that `onStoredMessage` can learn from, oldest first: from the store's
   * escrow index when it keeps one (`StoragePort.getEscrowBlockMessages`), else the whole history (callers filter).
   */
  private async escrowHistoryOf(scope: string): Promise<StoredMessage[]> {
    const storage = this.node.storage;
    const rows = storage.getEscrowBlockMessages ? storage.getEscrowBlockMessages(scope) : storage.getMessages(scope);
    return rows.catch(() => []);
  }

  private async requireRecordAsync(id: string, linkId?: string): Promise<EscrowStoredRecord> {
    if (!this.records.has(id)) {
      await this.syncHistoryScopes(linkId);
    }
    return this.requireRecord(id, linkId);
  }

  private requireRecord(id: string, linkId?: string): EscrowStoredRecord {
    const rec = this.records.get(id);
    if (!rec || (linkId !== undefined && rec.linkId !== linkId)) {
      throw new Error(`Escrow ${id} not found`);
    }
    return rec;
  }

  /** `card`: the action reads the address a depositor sees (join, fund), so a mismatched proposer card refuses it too. */
  private assertNotMismatched(rec: EscrowStoredRecord, card = false): void {
    if (rec.addressMismatch) {
      throw new PlsEscrowError(
        "address_mismatch",
        rec.addressMismatchReason ?? `Escrow ${rec.id} failed independent Taproot address verification`,
      );
    }
    if (card && rec.cardAddressMismatchReason) {
      throw new PlsEscrowError("address_mismatch", rec.cardAddressMismatchReason);
    }
  }

  /** Keeps a command's Esplora URL for `rec`'s watcher once it passes the check `escrowPropose` makes; else throws `invalid_frame`. */
  private takeEsploraUrl(rec: EscrowStoredRecord, esploraUrl: string | undefined): void {
    if (!esploraUrl) return;
    this.esplora.resolveEndpoints(rec.machine.network, esploraUrl, { allowMainnet: rec.machine.network === "bitcoin" });
    rec.esploraUrl = esploraUrl;
  }

  async escrowPropose(params: EscrowProposeRequest): Promise<EscrowCommandResult> {
    if (params.role !== undefined && params.role !== "buyer") {
      throw new PlsEscrowError(
        "invalid_frame",
        "escrow.propose requires proposer role buyer; sellers advertise via pls-market and join via escrow.join",
      );
    }
    const policy: EscrowPolicyOptions = { allowMainnet: this.isMainnetBetaEnabled };
    const network = assertAllowedEscrowNetwork(params.network ?? "mutinynet", policy);
    if (params.esploraUrl) {
      this.esplora.resolveEndpoints(network, params.esploraUrl, policy);
    }
    const mePeer = this.myPeerKeyIn(params.linkId);
    if (!mePeer) {
      throw new Error("Cannot resolve authenticated sender key for this chat or group");
    }
    const id = params.id ?? generateEscrowId();
    if (this.records.has(id)) {
      throw new PlsEscrowError("invalid_frame", `Escrow ${id} already exists`);
    }
    const termsHash = params.termsHash
      ? params.termsHash.trim().toLowerCase()
      : params.terms !== undefined
        ? toHex(sha256(utf8Encode(params.terms)))
        : undefined;
    if (!termsHash || !/^[0-9a-f]{64}$/.test(termsHash)) {
      throw new PlsEscrowError("invalid_terms_hash", "Provide terms text or a 64-character hex termsHash");
    }

    const timelockBlocks = params.timelockBlocks ?? 0;
    const collateralType: EscrowCollateralType =
      params.collateralType ?? (timelockBlocks > 0 ? "taproot-csv-v1" : "taproot-v0");
    const sellerBondSats = params.sellerBondSats ?? 0;
    const minConfirmations = params.minConfirmations ?? 1;

    const mySk = await this.contractSecretKey(id, "buyer");
    const explicitPayout = params.payoutAddress?.trim();
    const payoutAddress =
      explicitPayout || (await this.resolveAutoPayoutAddress(network, id, "buyer"));
    const payoutCheck = validateEscrowPayoutAddress(payoutAddress, network, policy);
    if (!payoutCheck.ok) throw new PlsEscrowError(payoutCheck.code, payoutCheck.reason);

    const roleBind = signEscrowRoleBind(mySk, {
      contractId: id,
      role: "buyer",
      ghostlyPeerKey: mePeer,
      termsHash,
    });
    const payoutBind = signEscrowPayoutBind(
      mySk,
      {
        contractId: id,
        role: "buyer",
        payoutAddress: payoutCheck.address,
        termsHash,
        network,
      },
      policy,
    );

    // Determine counterparty peer slots: in 1:1 chats the contact takes the seller slot; in groups use `"open:<role>"`.
    let defaultSeller: string | undefined;
    if (!params.linkId.startsWith("group:")) {
      const live = this.node.links.get(params.linkId);
      if (live) defaultSeller = this.remotePeerKeyOfLink(live);
    }
    const sellerPeer = normalizeSlotPeer(params.sellerPeer ?? defaultSeller, "seller");
    const arbitratorPeer = normalizeSlotPeer(params.arbitratorPeer, "arbitrator");
    const ownLabel = this.labelForPeer(params.linkId, mePeer);

    const initialCard: EscrowCard = {
      kind: "escrow",
      id,
      title: params.title.trim(),
      state: "proposed",
      network,
      collateralType,
      amountSats: params.amountSats,
      ...(sellerBondSats > 0 && { sellerBondSats }),
      termsHash,
      roles: {
        buyer: { label: this.wireCardRoleLabel(params.linkId, mePeer), signed: false },
        seller: { label: this.wireCardRoleLabel(params.linkId, sellerPeer), signed: false },
        arbitrator: { label: this.wireCardRoleLabel(params.linkId, arbitratorPeer), signed: false },
      },
      confirmations: 0,
      minConfirmations,
      ...(timelockBlocks > 0 && { timelockBlocks }),
      ...(params.deadlineAt !== undefined && { deadlineAt: params.deadlineAt }),
      updatedAt: Date.now(),
    };
    const checkedCard = checkStatusCard(initialCard);
    if ("error" in checkedCard || checkedCard.card.kind !== "escrow") {
      throw new PlsEscrowError("invalid_frame", "error" in checkedCard ? checkedCard.error : "Expected escrow status card");
    }

    this.pendingOwnProtocolCardIds.add(id);
    try {
      // 1. Post the live `kind: "escrow"` status card message first so `propose` can bind `cardMsgId`.
      const cardSent = await this.publishChatOrGroupMessage(
        params.linkId,
        statusCardText(checkedCard.card),
        checkedCard.card,
      );
      if (cardSent.error || !cardSent.messageId) {
        throw new Error(cardSent.error ?? "Failed to post escrow status card");
      }

      const proposeFrame: EscrowProposeFrame = {
        t: "escrow",
        v: 1,
        op: "escrow.propose",
        id,
        ts: this.nextFrameTs(),
        cardMsgId: cardSent.messageId,
        title: checkedCard.card.title,
        network,
        collateralType,
        amountSats: params.amountSats,
        sellerBondSats,
        minConfirmations,
        timelockBlocks,
        ...(params.deadlineAt !== undefined && { deadlineAt: params.deadlineAt }),
        termsHash,
        ...(params.termsFileId && { termsFileId: params.termsFileId }),
        quorum: 1,
        roles: {
          buyer: {
            peer: mePeer,
            ...(ownLabel && { label: ownLabel }),
            xonly: roleBind.xonly,
            payoutAddress: payoutCheck.address,
            payoutBindSig: payoutBind.payoutBindSig,
            roleBindSig: roleBind.roleBindSig,
          },
          seller: { peer: sellerPeer },
          arbitrator: { peer: arbitratorPeer },
        },
      };

      const frameText = formatPlsEscrowBlock(
        proposeFrame,
        `🔒 Proposed 2-of-3 Taproot escrow ${id} (${params.amountSats} ${satsUnitWord(network)} on ${network})`,
      );
      const frameSent = await this.publishChatOrGroupMessage(params.linkId, frameText);
      if (frameSent.error) {
        throw new Error(frameSent.error);
      }

      const rec = await this.requireRecordAsync(id, params.linkId);
      if (params.allowSharedAddress) rec.allowSharedAddress = true;
      if (params.esploraUrl) rec.esploraUrl = params.esploraUrl;
      await this.serial(() => this.persist());
      return {
        escrow: this.viewOf(rec),
        messageId: frameSent.messageId,
        cardMessageId: cardSent.messageId,
      };
    } finally {
      this.pendingOwnProtocolCardIds.delete(id);
    }
  }

  async escrowJoin(params: EscrowJoinRequest): Promise<EscrowCommandResult> {
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    this.assertNotMismatched(rec, true);
    this.takeEsploraUrl(rec, params.esploraUrl);
    if (params.allowSharedAddress) rec.allowSharedAddress = true;

    const mePeer = this.myPeerKeyIn(rec.linkId);
    if (!mePeer) throw new Error("Cannot resolve authenticated sender key for this chat or group");

    const m = rec.machine;
    const policy: EscrowPolicyOptions = { allowMainnet: this.isMainnetBetaEnabled };
    assertAllowedEscrowNetwork(m.network, policy);
    if (m.state !== "proposed") {
      throw new PlsEscrowError("invalid_transition", `Escrow ${m.id} is already in state ${m.state}`);
    }
    const existingMyRole = this.myRoleIn(rec);
    if (existingMyRole && existingMyRole !== params.role) {
      throw new PlsEscrowError(
        "duplicate_pubkey",
        `You are already bound as ${existingMyRole} on escrow ${m.id}; another participant must join as ${params.role}`,
      );
    }
    const currentSlotPeer = m.roles[params.role].peer;
    if (!isUnpinnedEscrowPeer(currentSlotPeer, params.role) && currentSlotPeer !== mePeer) {
      throw new PlsEscrowError("invalid_signature", `Role ${params.role} is pinned to another participant`);
    }

    const mySk = await this.contractSecretKey(m.id, params.role);
    const myXonly = escrowXonlyPubkeyFromSecret(mySk);
    const explicitPayout = params.payoutAddress?.trim();
    const payoutAddress =
      explicitPayout ||
      m.roles[params.role].payoutAddress?.trim() ||
      (await this.resolveAutoPayoutAddress(m.network, m.id, params.role));
    const payoutCheck = validateEscrowPayoutAddress(payoutAddress, m.network, policy);
    if (!payoutCheck.ok) throw new PlsEscrowError(payoutCheck.code, payoutCheck.reason);

    // Check if joining completes all 3 x-only keys so we can compute and sign `UnsignedContract` immediately.
    const nextXonly: Record<EscrowRole, string | undefined> = {
      buyer: m.roles.buyer.xonly,
      seller: m.roles.seller.xonly,
      arbitrator: m.roles.arbitrator.xonly,
      [params.role]: myXonly,
    };
    const allThreeKeysReady = Boolean(nextXonly.buyer && nextXonly.seller && nextXonly.arbitrator);

    if (
      m.roles[params.role].peer === mePeer &&
      m.roles[params.role].xonly === myXonly &&
      (!explicitPayout ||
        explicitPayout.toLowerCase() === m.roles[params.role].payoutAddress?.toLowerCase()) &&
      (Boolean(m.roles[params.role].contractSig) || !allThreeKeysReady)
    ) {
      return {
        escrow: this.viewOf(rec),
      };
    }

    const roleBind = signEscrowRoleBind(mySk, {
      contractId: m.id,
      role: params.role,
      ghostlyPeerKey: mePeer,
      termsHash: m.termsHash,
    });
    const payoutBind = signEscrowPayoutBind(
      mySk,
      {
        contractId: m.id,
        role: params.role,
        payoutAddress: payoutCheck.address,
        termsHash: m.termsHash,
        network: m.network,
      },
      policy,
    );

    let recomputedAddress: string | undefined;
    let contractSig: string | undefined;
    if (nextXonly.buyer && nextXonly.seller && nextXonly.arbitrator) {
      const built = buildPlsUnsignedContract(
        {
          buyerXonly: nextXonly.buyer,
          sellerXonly: nextXonly.seller,
          arbitratorXonly: nextXonly.arbitrator,
          quorum: 1,
          termsHash: m.termsHash,
          amountSats: m.amountSats,
          sellerBondSats: m.sellerBondSats,
          timelockBlocks: m.timelockBlocks,
          collateralType: m.collateralType,
          network: m.network,
        },
        policy,
      );
      const priorOwner = this.usedAddresses.get(built.derived.address);
      if (priorOwner && priorOwner !== m.id && !rec.allowSharedAddress) {
        throw new PlsEscrowError(
          "address_in_use",
          `Taproot address ${built.derived.address} was already used by escrow ${priorOwner}`,
        );
      }
      if (this.node.networkOn && !rec.allowSharedAddress) {
        const existingUtxos = await this.esplora
          .fetchAddressUtxos({
            network: m.network,
            address: built.derived.address,
            esploraUrl: rec.esploraUrl,
            signal: this.abortController.signal,
            allowMainnet: policy.allowMainnet,
          })
          .then((r) => r.utxos)
          .catch(() => []);
        const reuse = checkEscrowAddressReuse({ observedUtxos: existingUtxos });
        if (!reuse.ok) throw new PlsEscrowError(reuse.code, reuse.reason);
      }
      recomputedAddress = built.derived.address;
      contractSig = signPlsContractDigest(mySk, built.digest).signature;
    }

    const ownLabel = this.labelForPeer(rec.linkId, mePeer);
    const joinFrame: EscrowJoinFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.join",
      id: m.id,
      ts: this.nextFrameTs(rec),
      role: params.role,
      peer: mePeer,
      ...(ownLabel && { label: ownLabel }),
      xonly: myXonly,
      payoutAddress: payoutCheck.address,
      payoutBindSig: payoutBind.payoutBindSig,
      roleBindSig: roleBind.roleBindSig,
      ...(recomputedAddress && { recomputedAddress }),
      ...(contractSig && { contractSig }),
    };

    const sent = await this.publishChatOrGroupMessage(
      rec.linkId,
      formatPlsEscrowBlock(joinFrame, `🤝 Joined Taproot escrow ${m.id} as ${params.role}`),
    );
    if (sent.error) throw new Error(sent.error);
    return {
      escrow: this.viewOf(this.requireRecord(m.id, rec.linkId)),
      messageId: sent.messageId,
    };
  }

  async escrowStatus(params: { id: string; linkId?: string; refresh?: boolean; esploraUrl?: string }): Promise<EscrowView> {
    await this.loadExistingMasterSeedHex().catch(() => {});
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    this.takeEsploraUrl(rec, params.esploraUrl);
    if (params.refresh) {
      // A refresh that reached no explorer keeps the stored state and says so, instead of passing it off as fresh.
      const refreshError = await this.refreshFailure(rec.id, params.esploraUrl);
      if (refreshError) return { ...this.viewOf(rec), refreshError };
    }
    return this.viewOf(rec);
  }

  async escrowList(params?: { linkId?: string; state?: string }): Promise<EscrowView[]> {
    await this.loadExistingMasterSeedHex().catch(() => {});
    await this.syncHistoryScopes(params?.linkId);
    return [...this.records.values()]
      .filter((r) => (!params?.linkId || r.linkId === params.linkId) && (!params?.state || r.machine.state === params.state))
      .map((r) => this.viewOf(r))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async escrowFund(params: EscrowFundRequest): Promise<EscrowActionResult> {
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    this.assertNotMismatched(rec, true);
    this.takeEsploraUrl(rec, params.esploraUrl);
    if (params.allowSharedAddress) rec.allowSharedAddress = true;

    const m = rec.machine;
    const policy: EscrowPolicyOptions = { allowMainnet: this.isMainnetBetaEnabled };
    assertAllowedEscrowNetwork(m.network, policy);
    const myRole = this.myRoleIn(rec);
    if (myRole !== "buyer" && !(myRole === "seller" && m.sellerBondSats > 0)) {
      throw new PlsEscrowError("invalid_transition", "Only buyer (or seller when sellerBondSats > 0) may fund collateral");
    }
    if (m.state !== "joined" && m.state !== "funded_mempool") {
      throw new PlsEscrowError("invalid_transition", `Cannot fund escrow in state ${m.state}`);
    }
    const derived = this.buildDerivedTree(m);
    if (!derived || !m.recomputedAddress) {
      throw new PlsEscrowError("incomplete_signatures", "Escrow Taproot address is not ready for funding");
    }
    const verifyRes = verifyEscrowAddress(
      {
        buyerXonly: m.roles.buyer.xonly!,
        sellerXonly: m.roles.seller.xonly!,
        arbitratorXonly: m.roles.arbitrator.xonly!,
        quorum: 1,
        termsHash: m.termsHash,
        amountSats: m.amountSats,
        sellerBondSats: m.sellerBondSats,
        timelockBlocks: m.timelockBlocks,
        collateralType: m.collateralType,
        network: m.network,
      },
      m.recomputedAddress,
      policy,
    );
    if (!verifyRes.ok) {
      rec.addressMismatch = true;
      rec.addressMismatchReason = verifyRes.reason;
      throw new PlsEscrowError(verifyRes.code, verifyRes.reason);
    }

    const priorOwner = this.usedAddresses.get(derived.address);
    if (priorOwner && priorOwner !== m.id && !rec.allowSharedAddress) {
      throw new PlsEscrowError(
        "address_in_use",
        `Taproot address ${derived.address} was already funded by escrow ${priorOwner}`,
      );
    }

    const preUtxos = await this.esplora
      .fetchAddressUtxos({
        network: m.network,
        address: derived.address,
        esploraUrl: rec.esploraUrl,
        signal: this.abortController.signal,
        allowMainnet: policy.allowMainnet,
      })
      .then((r) => r.utxos)
      .catch(() => []);
    if (!rec.allowSharedAddress && m.state === "joined" && preUtxos.length > 0 && !params.txHex) {
      const reuse = checkEscrowAddressReuse({ observedUtxos: preUtxos });
      if (!reuse.ok) throw new PlsEscrowError(reuse.code, reuse.reason);
    }

    const depositSats =
      params.amountSats ?? (myRole === "seller" ? m.sellerBondSats : m.amountSats);
    if (!Number.isSafeInteger(depositSats) || depositSats < ESCROW_LIMITS.dustSats) {
      throw new PlsEscrowError("dust_amount", `Deposit amount (${depositSats} sats) is below 546-sat dust floor`);
    }
    if (params.maxFeeSats !== undefined && (!Number.isSafeInteger(params.maxFeeSats) || params.maxFeeSats < 0)) {
      throw new PlsEscrowError("amount_out_of_range", "maxFeeSats must be a non-negative integer");
    }

    // Pre-validate `--tx-hex` (or active wallet availability) BEFORE `enforceOwnerApprovalGate` so bad calls never consume an approval!
    let foundVout = 0;
    let decodedTx: Tx | undefined;
    if (params.txHex !== undefined) {
      try {
        decodedTx = decodeTx(fromHex(params.txHex.trim().toLowerCase()));
      } catch {
        throw new PlsEscrowError("invalid_psbt_or_tx", "Invalid raw funding transaction hex");
      }
      const matchIdx = decodedTx.outputs.findIndex(
        (o) => toHex(o.script) === derived.scriptPubKeyHex && Number(o.value) >= depositSats,
      );
      if (matchIdx < 0) {
        throw new PlsEscrowError(
          "mismatched_outputs",
          `Raw funding transaction does not pay >= ${depositSats} sats to ${derived.address}`,
        );
      }
      foundVout = matchIdx;
    } else {
      const bitcoinSlot = m.network === "bitcoin" ? this.node.bitcoins?.mainnet : this.node.bitcoins?.testnet;
      if (!bitcoinSlot?.sources?.active) {
        const tierLabel = m.network === "bitcoin" ? "Mainnet" : "Testnet";
        throw new Error(
          `No ${tierLabel} on-chain Bitcoin source connected and no --tx-hex provided; fund ${derived.address} with ${depositSats} ${satsUnitWord(m.network)} on ${m.network}`,
        );
      }
    }

    const outputs: EscrowOutput[] = [{ address: derived.address, sats: depositSats }];

    // The approval states the miner fee the deposit really pays (WISP 208 § 2.4), so it is known before the gate: the
    // connected wallet prepares (and reserves the coins of) the transaction first, and a pasted one is priced from the
    // coins it spends.
    type WalletAdapter = NonNullable<typeof this.node.bitcoins>["testnet"]["adapter"];
    let walletSend:
      | {
          wallet: WalletAdapter;
          review: Parameters<WalletAdapter["execute"]>[0];
          prepared: Parameters<WalletAdapter["execute"]>[1];
        }
      | undefined;
    // An approval for this deposit caps its fee (one used or expired is refused by the gate for that).
    const approval = params.approvalId ? this.approvals.get(params.approvalId) : undefined;
    const approvedFee =
      approval?.escrowId === rec.id &&
      approval.action === "fund" &&
      !approval.consumed &&
      Date.now() <= approval.expiresAt
        ? approval.feeSats
        : undefined;
    let feeSats: number;
    if (decodedTx) {
      // An unknown fee is not 0: no approval or `maxFeeSats` can stand for a fee nobody has seen.
      const rawFee = await this.rawFundingFeeSats(m.network, decodedTx, rec.esploraUrl, policy.allowMainnet);
      if (rawFee === undefined) {
        throw new PlsEscrowError(
          "invalid_psbt_or_tx",
          "The miner fee of this funding transaction is unknown: Esplora could not show every coin it spends. Nothing was broadcast; try again once Esplora answers",
        );
      }
      feeSats = rawFee;
    } else {
      // The deposit is addressed on the network the paying source names this chain (the same pairs the payout
      // address accepts): the in-app BDK wallet calls Mutinynet `mutinynet`, Bitcoin Core on it `signet`.
      const bitcoinSlot = (m.network === "bitcoin" ? this.node.bitcoins.mainnet : this.node.bitcoins.testnet)!;
      const sources = bitcoinSlot.sources;
      const sourceNetwork = (await sources.active!.info()).network;
      const paymentNet = escrowWalletNetwork(sourceNetwork, m.network, sources.activeId);
      if (!paymentNet) throw new Error(`Your Bitcoin source is on ${sourceNetwork}, not ${m.network}`);
      const target = {
        method: "bitcoin" as const,
        network: paymentNet,
        provider: "onchain",
        asset: "BTC" as const,
        unit: "sat" as const,
        address: derived.address,
        expiresAt: Date.now() + 15 * 60_000,
      };
      const feeCap = Math.min(Math.max(2_000, Math.ceil(depositSats * 0.1)), approvedFee ?? Infinity);
      const wallet = bitcoinSlot.adapter;
      const prep = await wallet.prepare(target, depositSats, feeCap);
      feeSats = prep.fee;
      walletSend = {
        wallet,
        review: {
          id: `esc_fund_${m.id}`,
          method: "bitcoin" as const,
          network: paymentNet,
          address: derived.address,
          amount: depositSats,
          fee: prep.fee,
          feeCap,
          state: "pending" as const,
          submittedAt: Date.now(),
        } as unknown as Parameters<WalletAdapter["execute"]>[0],
        prepared: prep.prepared,
      };
    }
    // A deposit that does not go out now (approval asked or refused) unlocks the coins its preparation reserved.
    const releaseWalletSend = async () => {
      if (walletSend) await walletSend.wallet.release?.(walletSend.review, walletSend.prepared).catch(() => {});
    };
    // The owner approved paying up to `approvedFee`: a deposit priced again at no more than that (a new block's fee
    // estimate, another pick of coins) still matches the approval.
    if (approvedFee !== undefined && feeSats <= approvedFee) feeSats = approvedFee;

    let gate: Awaited<ReturnType<typeof this.enforceOwnerApprovalGate>>;
    try {
      gate = await this.enforceOwnerApprovalGate({
        record: rec,
        action: "fund",
        amountSats: depositSats,
        feeSats,
        outputs,
        ownerLinkId: params.ownerLinkId,
        autoApproveSats: params.autoApproveSats,
        approvalId: params.approvalId,
        confirmedOwner: params.confirmedOwner,
        maxFeeSats: params.maxFeeSats,
        waitForApproval: params.waitForApproval,
        approvalTimeoutMs: params.approvalTimeoutMs,
      });
    } catch (err) {
      await releaseWalletSend();
      throw err;
    }
    if (gate.outcome === "pending_owner_approval") {
      await releaseWalletSend();
      return { status: "pending_owner_approval", escrow: this.viewOf(rec), pendingApproval: gate.pending };
    }
    if (gate.outcome === "approval_required") {
      await releaseWalletSend();
      return { status: "approval_required", escrow: this.viewOf(rec), preview: gate.preview };
    }

    // Mainnet (Beta) may have been turned off while the deposit waited for the owner's approval: read it again.
    const allowMainnet = this.isMainnetBetaEnabled;
    try {
      assertAllowedEscrowNetwork(m.network, { allowMainnet });
    } catch (err) {
      await releaseWalletSend();
      throw err;
    }

    let broadcastTxid: string | undefined;

    if (params.txHex !== undefined) {
      const bcast = await this.esplora.broadcastTx({
        network: m.network,
        txHex: params.txHex,
        esploraUrl: rec.esploraUrl,
        signal: this.abortController.signal,
        allowMainnet,
      });
      broadcastTxid = bcast.txid;
    } else {
      const exec = await walletSend!.wallet.execute(walletSend!.review, walletSend!.prepared);
      broadcastTxid = exec.txid;
    }

    const txStatusFrame: EscrowWireFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.tx_status",
      id: m.id,
      ts: this.nextFrameTs(rec),
      utxos: [{ txid: broadcastTxid!, vout: foundVout, sats: depositSats, confirmations: 0 }],
    };
    const sent = await this.publishChatOrGroupMessage(
      rec.linkId,
      formatPlsEscrowBlock(
        txStatusFrame,
        `⛓️ Broadcast ${depositSats} ${satsUnitWord(m.network)} deposit to Taproot escrow ${m.id} (${broadcastTxid!.slice(0, 12)}...)`,
      ),
    );
    await this.pollEscrowNow(rec.id, params.esploraUrl);
    return {
      status: "completed",
      escrow: this.viewOf(rec),
      txid: broadcastTxid,
      messageId: sent.messageId,
    };
  }

  /**
   * The miner fee a pasted funding transaction pays: the coins it spends (looked up on Esplora) minus its outputs, or
   * `undefined` when one of those coins can't be read.
   */
  private async rawFundingFeeSats(
    network: EscrowNetwork,
    tx: Tx,
    esploraUrl?: string,
    allowMainnet?: boolean,
  ): Promise<number | undefined> {
    if (tx.inputs.length === 0 || tx.inputs.length > 64) return undefined;
    const inputs = await Promise.all(
      tx.inputs.map((input) =>
        this.esplora.fetchTxOutputSats({
          network,
          txid: toHex(Uint8Array.from(input.txid).reverse()),
          vout: input.vout,
          esploraUrl,
          signal: this.abortController.signal,
          allowMainnet,
        }),
      ),
    );
    if (inputs.some((sats) => sats === undefined)) return undefined;
    const fee =
      (inputs as number[]).reduce((sum, sats) => sum + sats, 0) -
      tx.outputs.reduce((sum, o) => sum + Number(o.value), 0);
    return Number.isSafeInteger(fee) && fee >= 0 ? fee : undefined;
  }

  async escrowRelease(params: EscrowSettleRequest): Promise<EscrowActionResult> {
    return this.proposeOrCosignClientSpend("release", params);
  }

  async escrowRefund(params: EscrowSettleRequest): Promise<EscrowActionResult> {
    return this.proposeOrCosignClientSpend("refund", params);
  }

  private async ensureVerifiedUtxos(
    rec: EscrowStoredRecord,
    esploraUrl?: string,
    requireConfirmed = false,
  ): Promise<EscrowUtxo[]> {
    let refreshError: EscrowRefreshError | undefined;
    if (
      rec.machine.verifiedUtxos.length === 0 ||
      (requireConfirmed && rec.machine.confirmations < rec.machine.minConfirmations)
    ) {
      refreshError = await this.refreshFailure(rec.id, esploraUrl);
    }
    // With the explorer not answering, the stored count is only the last one seen: say that, not "currently 0".
    const notRefreshed = (failure: EscrowRefreshError, what: string) =>
      new EscrowExplorerError(
        failure.code,
        failure.explorer,
        `Escrow ${rec.id} ${what} from ${failure.explorer ?? "the explorer"} (${failure.message})`,
      );
    if (rec.machine.verifiedUtxos.length === 0) {
      if (refreshError) throw notRefreshed(refreshError, "has no verified collateral UTXOs here: could not look its address up");
      throw new PlsEscrowError("invalid_transition", `Escrow ${rec.id} has no verified collateral UTXOs on Esplora`);
    }
    if (requireConfirmed && rec.machine.confirmations < rec.machine.minConfirmations) {
      if (refreshError) {
        throw notRefreshed(
          refreshError,
          `collateral requires >= ${rec.machine.minConfirmations} confirmation(s) before spending, ${rec.machine.confirmations} when last seen: could not refresh the confirmation count`,
        );
      }
      throw new PlsEscrowError(
        "invalid_transition",
        `Escrow ${rec.id} collateral requires >= ${rec.machine.minConfirmations} confirmation(s) before spending (currently ${rec.machine.confirmations})`,
      );
    }
    return rec.machine.verifiedUtxos;
  }

  private computeDefaultSinglePayoutOutputs(params: {
    derived: PlsEscrowTaprootTree;
    utxos: readonly EscrowUtxo[];
    recipientAddress: string;
    feeRate?: number;
    maxFeePercent?: number;
    allowMainnet?: boolean;
  }): { outputs: EscrowOutput[]; feeSats: number } {
    const totalInputs = params.utxos.reduce((sum, u) => sum + u.sats, 0);
    const policy: EscrowPolicyOptions = { allowMainnet: params.allowMainnet };
    const outInfo = validateEscrowPayoutAddress(
      params.recipientAddress,
      params.derived.network,
      policy,
    );
    if (!outInfo.ok) throw new PlsEscrowError(outInfo.code, outInfo.reason);
    const decodedOut = decodeBitcoinAddress(outInfo.address, addrProofNet(params.derived.network));
    const outSpkLen = decodedOut.scriptPubKey.length;
    const maxVsize = Math.max(
      ...params.derived.leaves.map((leaf) =>
        estimateEscrowSpendVsize({
          inputCount: params.utxos.length,
          leaf,
          outputScriptLengths: [outSpkLen],
        }),
      ),
    );
    const rate = Math.max(ESCROW_LIMITS.minRelaySatPerVb, params.feeRate ?? 1.2);
    const feeSats = Math.ceil(maxVsize * rate);
    const payoutSats = totalInputs - feeSats;
    const minOutSats = Math.max(
      TAPROOT_CONSENSUS_DUST_SATS,
      decodedOut.type === "p2tr" ? ESCROW_LIMITS.p2trOutputDustSats : ESCROW_LIMITS.dustSats,
    );
    if (payoutSats < minOutSats) {
      throw new PlsEscrowError(
        "dust_amount",
        `Settlement output (${payoutSats} sats after ${feeSats}-sat fee) is below ${minOutSats}-sat dust floor`,
      );
    }
    const outputs: EscrowOutput[] = [{ address: outInfo.address, sats: payoutSats }];
    const check = validateEscrowSpendPlan(
      {
        derived: params.derived,
        utxos: params.utxos.map((u) => ({ ...u, scriptPubKeyHex: u.scriptPubKeyHex ?? params.derived.scriptPubKeyHex })),
        outputs,
        maxFeePercent: params.maxFeePercent,
      },
      policy,
    );
    if (!check.ok) throw new PlsEscrowError(check.code, check.reason);
    return { outputs, feeSats: check.feeSats };
  }

  private async proposeOrCosignClientSpend(
    action: "release" | "refund",
    params: EscrowSettleRequest,
  ): Promise<EscrowActionResult> {
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    this.assertNotMismatched(rec);
    this.takeEsploraUrl(rec, params.esploraUrl);

    const myRole = this.myRoleIn(rec);
    if (myRole !== "buyer" && myRole !== "seller") {
      throw new PlsEscrowError("invalid_transition", `Only buyer or seller may ${action} collateral`);
    }

    const utxos = await this.ensureVerifiedUtxos(rec, params.esploraUrl, true);
    const m = rec.machine;
    // Already-funded contracts remain releasable/refundable/recoverable even if the user later toggles Mainnet Beta off.
    const allowMainnet = m.network === "bitcoin";
    const derived = this.buildDerivedTree(m);
    if (!derived) throw new PlsEscrowError("incomplete_signatures", "Missing role keys");

    const mySk = await this.contractSecretKey(m.id, myRole);
    const myXonly = escrowXonlyPubkeyFromSecret(mySk);
    const totalInputs = utxos.reduce((sum, u) => sum + u.sats, 0);

    // Unilateral CSV safety recovery path when `useCsvRecovery` is requested.
    if (params.useCsvRecovery) {
      if (action !== "refund" || myRole !== "buyer" || m.collateralType !== "taproot-csv-v1" || m.timelockBlocks <= 0) {
        throw new PlsEscrowError(
          "invalid_timelock",
          "CSV recovery requires buyer refund on a taproot-csv-v1 contract with timelockBlocks > 0",
        );
      }
      if (!utxos.every((u) => (u.confirmations ?? 0) >= m.timelockBlocks)) {
        throw new PlsEscrowError(
          "invalid_timelock",
          `CSV recovery requires >= ${m.timelockBlocks} confirmations on every collateral UTXO`,
        );
      }
      const recipient =
        m.roles.buyer.payoutAddress ?? (await this.resolveAutoPayoutAddress(m.network, m.id, "buyer"));
      const effectiveFeeRate = await this.resolveSettlementFeeRate(
        m.network,
        params.feeRate,
        params.esploraUrl ?? rec.esploraUrl,
      );
      const { outputs, feeSats } = this.computeDefaultSinglePayoutOutputs({
        derived,
        utxos,
        recipientAddress: recipient,
        feeRate: effectiveFeeRate,
        maxFeePercent: params.maxFeePercent,
        allowMainnet,
      });
      // Pre-validate & build CSV witness transaction BEFORE `enforceOwnerApprovalGate` so invalid calls never consume an approval.
      const finalizedCsv = buildFinalizedCsvRecoveryTx({
        derived,
        secretKey: mySk,
        utxos,
        outputs,
        maxFeePercent: params.maxFeePercent,
        allowMainnet,
      });

      const gate = await this.enforceOwnerApprovalGate({
        record: rec,
        action: "refund",
        amountSats: totalInputs,
        feeSats,
        outputs,
        ownerLinkId: params.ownerLinkId,
        autoApproveSats: params.autoApproveSats,
        approvalId: params.approvalId,
        confirmedOwner: params.confirmedOwner,
        waitForApproval: params.waitForApproval,
        approvalTimeoutMs: params.approvalTimeoutMs,
      });
      if (gate.outcome === "pending_owner_approval") {
        return { status: "pending_owner_approval", escrow: this.viewOf(rec), pendingApproval: gate.pending };
      }
      if (gate.outcome === "approval_required") {
        return { status: "approval_required", escrow: this.viewOf(rec), preview: gate.preview };
      }

      const bcast = await this.esplora.broadcastTx({
        network: m.network,
        txHex: finalizedCsv.finalizedTxHex,
        esploraUrl: rec.esploraUrl,
        signal: this.abortController.signal,
        allowMainnet,
      });
      this.ownSpendIntents.set(bcast.txid.toLowerCase(), "refund");
      const settledFrame = signEscrowSettled(mySk, {
        contractId: m.id,
        ts: this.nextFrameTs(rec),
        by: myRole,
        resolution: "refund",
        settlementTxid: bcast.txid,
      });
      const sent = await this.publishChatOrGroupMessage(
        rec.linkId,
        formatPlsEscrowBlock(settledFrame, `⏱️ Broadcast CSV timelock recovery for ${m.id}`),
      );
      await this.pollEscrowNow(rec.id, params.esploraUrl);
      return { status: "completed", escrow: this.viewOf(rec), txid: bcast.txid, messageId: sent.messageId };
    }

    // Inspect both dual proposal slots (`clientProposal`, `arbitratorProposal`, plus `activeProposal`) so neither hides the other!
    const proofNet = addrProofNet(m.network);
    const myBoundPayout = m.roles[myRole].payoutAddress;
    let myBoundPayoutSpk: Uint8Array | undefined;
    if (myBoundPayout) {
      try {
        myBoundPayoutSpk = decodeBitcoinAddress(myBoundPayout, proofNet).scriptPubKey;
      } catch {
        myBoundPayoutSpk = undefined;
      }
    }

    const seenCandidateIds = new Set<string>();
    const proposalSlots: EscrowCosignFrame[] = [];
    for (const slot of [m.clientProposal, m.arbitratorProposal, m.activeProposal]) {
      if (slot && !seenCandidateIds.has(slot.proposalId)) {
        seenCandidateIds.add(slot.proposalId);
        proposalSlots.push(slot);
      }
    }

    const isAllowedIntentAndPayout = (cand: EscrowCosignFrame): boolean => {
      if (cand.intent === action) return true;
      if (cand.intent !== "dispute_award") return false;
      if (params.proposalId !== undefined && params.proposalId === cand.proposalId) return true;
      const directionMatchesMyRole =
        (action === "refund" && myRole === "buyer") || (action === "release" && myRole === "seller");
      if (!directionMatchesMyRole || !myBoundPayoutSpk) return false;
      return cand.outputs.some((o) => {
        if (o.sats <= 0) return false;
        try {
          return bytesEqual(decodeBitcoinAddress(o.address, proofNet).scriptPubKey, myBoundPayoutSpk!);
        } catch {
          return false;
        }
      });
    };

    const canFinalizeProposal = (cand: EscrowCosignFrame): boolean =>
      cand.psbtsMetadata.some((meta) => {
        const keys = meta.pubkeys.map((pk) => normalizeEscrowXonlyPubkey(pk));
        if (!keys.includes(myXonly)) return false;
        try {
          const dec = finalizeCosignedEscrowSpend({
            derived,
            secretKey: mySk,
            utxos,
            expectedOutputs: cand.outputs,
            psbtsMetadata: [meta],
            maxFeePercent: params.maxFeePercent ?? cand.maxFeePercent,
            allowMainnet,
          });
          return dec.complete;
        } catch {
          return false;
        }
      });

    let matchedProposal: EscrowCosignFrame | undefined;
    for (const cand of proposalSlots) {
      if (params.proposalId && cand.proposalId !== params.proposalId) continue;
      if (!isAllowedIntentAndPayout(cand)) continue;
      if (canFinalizeProposal(cand)) {
        matchedProposal = cand;
        break;
      }
    }

    if (!matchedProposal && params.proposalId && seenCandidateIds.has(params.proposalId)) {
      throw new PlsEscrowError(
        "invalid_transition",
        `Proposal ${params.proposalId} cannot be co-signed by ${myRole} for ${action}`,
      );
    }
    // A proposal id already used names a proposal that has been replaced or closed: never a new proposal's id.
    if (!matchedProposal && params.proposalId && m.seenProposalDigests?.[params.proposalId] !== undefined) {
      throw new PlsEscrowError("invalid_transition", `Proposal ${params.proposalId} is no longer open`);
    }

    if (matchedProposal) {
      const gate = await this.enforceOwnerApprovalGate({
        record: rec,
        action,
        amountSats: totalInputs,
        feeSats: matchedProposal.feeSats,
        outputs: matchedProposal.outputs,
        proposalId: matchedProposal.proposalId,
        ownerLinkId: params.ownerLinkId,
        autoApproveSats: params.autoApproveSats,
        approvalId: params.approvalId,
        // A confirm co-signs only the proposal it names (the one its preview showed): the slots can change between the
        // preview and the confirm, so one that names none is shown the open proposal again.
        confirmedOwner: params.confirmedOwner === true && params.proposalId === matchedProposal.proposalId,
        waitForApproval: params.waitForApproval,
        approvalTimeoutMs: params.approvalTimeoutMs,
      });
      if (gate.outcome === "pending_owner_approval") {
        return { status: "pending_owner_approval", escrow: this.viewOf(rec), pendingApproval: gate.pending };
      }
      if (gate.outcome === "approval_required") {
        return { status: "approval_required", escrow: this.viewOf(rec), preview: gate.preview };
      }

      const finalized = finalizeCosignedEscrowSpend({
        derived,
        secretKey: mySk,
        utxos,
        expectedOutputs: matchedProposal.outputs,
        psbtsMetadata: matchedProposal.psbtsMetadata,
        maxFeePercent: params.maxFeePercent ?? matchedProposal.maxFeePercent,
        allowMainnet,
      });
      if (!finalized.complete || !finalized.finalizedTxHex || !finalized.txid) {
        throw new PlsEscrowError("incomplete_signatures", "PSBT still requires an additional co-signature");
      }

      const bcast = await this.esplora.broadcastTx({
        network: m.network,
        txHex: finalized.finalizedTxHex,
        esploraUrl: rec.esploraUrl,
        signal: this.abortController.signal,
        allowMainnet,
      });
      const settledFrame = signEscrowSettled(mySk, {
        contractId: m.id,
        ts: this.nextFrameTs(rec),
        by: myRole,
        proposalId: matchedProposal.proposalId,
        resolution: matchedProposal.intent,
        settlementTxid: bcast.txid,
      });
      const sent = await this.publishChatOrGroupMessage(
        rec.linkId,
        formatPlsEscrowBlock(
          settledFrame,
          `✅ Co-signed and broadcast Taproot escrow ${m.id} settlement (${bcast.txid.slice(0, 12)}...)`,
        ),
      );
      await this.pollEscrowNow(rec.id, params.esploraUrl);
      return {
        status: "completed",
        escrow: this.viewOf(rec),
        txid: bcast.txid,
        proposalId: matchedProposal.proposalId,
        messageId: sent.messageId,
      };
    }

    // Step 1: Propose a new 1-of-2 cooperative `release` (pays Seller) or `refund` (pays Buyer).
    if (m.state !== "funded_confirmed" && m.state !== "settling" && m.state !== "disputed") {
      throw new PlsEscrowError("invalid_transition", `Cannot propose ${action} in state ${m.state}`);
    }
    if (m.state === "settling" && m.activeProposal?.intent === "dispute_award") {
      throw new PlsEscrowError(
        "mismatched_outputs",
        `Active arbitrator dispute_award (${m.activeProposal.proposalId}) does not pay ${myRole} for ${action}; pass --proposal-id to co-sign or open a new dispute first`,
      );
    }

    const payeeRole: EscrowRole = action === "release" ? "seller" : "buyer";
    const recipient = m.roles[payeeRole].payoutAddress;
    if (!recipient) {
      throw new PlsEscrowError("invalid_address", `Role ${payeeRole} has no bound payoutAddress`);
    }
    const effectiveFeeRate = await this.resolveSettlementFeeRate(
      m.network,
      params.feeRate,
      params.esploraUrl ?? rec.esploraUrl,
    );
    const { outputs, feeSats } = this.computeDefaultSinglePayoutOutputs({
      derived,
      utxos,
      recipientAddress: recipient,
      feeRate: effectiveFeeRate,
      maxFeePercent: params.maxFeePercent,
      allowMainnet,
    });

    const gate = await this.enforceOwnerApprovalGate({
      record: rec,
      action,
      amountSats: totalInputs,
      feeSats,
      outputs,
      ownerLinkId: params.ownerLinkId,
      autoApproveSats: params.autoApproveSats,
      approvalId: params.approvalId,
      confirmedOwner: params.confirmedOwner,
      waitForApproval: params.waitForApproval,
      approvalTimeoutMs: params.approvalTimeoutMs,
    });
    if (gate.outcome === "pending_owner_approval") {
      return { status: "pending_owner_approval", escrow: this.viewOf(rec), pendingApproval: gate.pending };
    }
    if (gate.outcome === "approval_required") {
      return { status: "approval_required", escrow: this.viewOf(rec), preview: gate.preview };
    }

    const psbtsMetadata = buildSignedEscrowPsbtMetadata(
      {
        derived,
        secretKey: mySk,
        utxos,
        outputs,
      },
      { allowMainnet },
    );
    const proposalId = params.proposalId ?? generateProposalId();
    const cosignFrame: EscrowCosignFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: m.id,
      ts: this.nextFrameTs(rec),
      proposalId,
      intent: action,
      ...(params.deliveryDigest && { deliveryDigest: params.deliveryDigest.toLowerCase() }),
      ...(params.deliveryFileId && { deliveryFileId: params.deliveryFileId }),
      maxFeePercent: params.maxFeePercent ?? ESCROW_LIMITS.defaultMaxFeePercent,
      outputs,
      feeSats,
      psbtsMetadata,
    };
    const sent = await this.publishChatOrGroupMessage(
      rec.linkId,
      formatPlsEscrowBlock(
        cosignFrame,
        `📝 Proposed 1-of-2 Taproot ${action} (${proposalId}) for ${m.id}`,
      ),
    );
    if (sent.error) throw new Error(sent.error);
    return {
      status: "proposed",
      escrow: this.viewOf(this.requireRecord(m.id, rec.linkId)),
      proposalId,
      messageId: sent.messageId,
    };
  }

  async escrowDispute(params: EscrowDisputeRequest): Promise<EscrowCommandResult> {
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    const myRole = this.myRoleIn(rec);
    if (myRole !== "buyer" && myRole !== "seller") {
      throw new PlsEscrowError("invalid_transition", "Only buyer or seller may open a dispute");
    }
    const mySk = await this.contractSecretKey(rec.id, myRole);
    const disputeFrame = signEscrowDispute(mySk, {
      contractId: rec.id,
      ts: this.nextFrameTs(rec),
      openedBy: myRole,
      reason: params.reason.trim(),
      ...(params.requestedSplit && params.requestedSplit.length > 0 && { requestedSplit: params.requestedSplit }),
      evidence: params.evidence ?? [],
    });
    const sent = await this.publishChatOrGroupMessage(
      rec.linkId,
      formatPlsEscrowBlock(disputeFrame, `⚖️ Opened dispute on Taproot escrow ${rec.id}`),
    );
    if (sent.error) throw new Error(sent.error);
    return {
      escrow: this.viewOf(this.requireRecord(rec.id, rec.linkId)),
      messageId: sent.messageId,
    };
  }

  async escrowArbitrate(params: EscrowArbitrateRequest): Promise<EscrowActionResult> {
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    this.assertNotMismatched(rec);
    this.takeEsploraUrl(rec, params.esploraUrl);

    const myRole = this.myRoleIn(rec);
    if (myRole !== "arbitrator") {
      throw new PlsEscrowError("invalid_transition", "Only the contract arbitrator may arbitrate a dispute");
    }
    const utxos = await this.ensureVerifiedUtxos(rec, params.esploraUrl, true);
    const m = rec.machine;
    const canArbitrate =
      m.state === "disputed" ||
      (m.state === "settling" && (m.dispute !== undefined || m.activeProposal?.intent === "dispute_award"));
    if (!canArbitrate) {
      throw new PlsEscrowError(
        "invalid_transition",
        `Arbitrator can only rule during an active dispute (current state: ${m.state})`,
      );
    }
    const derived = this.buildDerivedTree(m);
    if (!derived) throw new PlsEscrowError("incomplete_signatures", "Missing role keys");
    const allowMainnet = m.network === "bitcoin";
    const proofNet = addrProofNet(m.network);
    const effectiveFeeRate = await this.resolveSettlementFeeRate(
      m.network,
      params.feeRate,
      params.esploraUrl ?? rec.esploraUrl,
    );

    const totalInputs = utxos.reduce((sum, u) => sum + u.sats, 0);
    let outputs: EscrowOutput[];
    let feeSats: number;

    if (params.award) {
      const winnerAddr = m.roles[params.award].payoutAddress;
      if (!winnerAddr) {
        throw new PlsEscrowError("invalid_address", `Winning role ${params.award} has no bound payoutAddress`);
      }
      const computed = this.computeDefaultSinglePayoutOutputs({
        derived,
        utxos,
        recipientAddress: winnerAddr,
        feeRate: effectiveFeeRate,
        maxFeePercent: params.maxFeePercent,
        allowMainnet,
      });
      outputs = computed.outputs;
      feeSats = computed.feeSats;
    } else if (params.outputs && params.outputs.length > 0) {
      const fixedOutputs = [...params.outputs];
      for (const fo of fixedOutputs) {
        const foCheck = validateEscrowPayoutAddress(fo.address, m.network, { allowMainnet });
        if (!foCheck.ok) throw new PlsEscrowError(foCheck.code, foCheck.reason);
      }
      if (params.restTo) {
        const restCheck = validateEscrowPayoutAddress(params.restTo, m.network, { allowMainnet });
        if (!restCheck.ok) throw new PlsEscrowError(restCheck.code, restCheck.reason);
        const fixedSum = fixedOutputs.reduce((s, o) => s + o.sats, 0);
        const outSpkLengths = [
          ...fixedOutputs.map((o) => decodeBitcoinAddress(o.address, proofNet).scriptPubKey.length),
          decodeBitcoinAddress(restCheck.address, proofNet).scriptPubKey.length,
        ];
        const maxVsize = Math.max(
          ...derived.leaves.map((leaf) =>
            estimateEscrowSpendVsize({
              inputCount: utxos.length,
              leaf,
              outputScriptLengths: outSpkLengths,
            }),
          ),
        );
        const rate = Math.max(ESCROW_LIMITS.minRelaySatPerVb, effectiveFeeRate);
        const estFee = Math.ceil(maxVsize * rate);
        const remainder = totalInputs - fixedSum - estFee;
        fixedOutputs.push({ address: restCheck.address, sats: remainder });
      }
      const check = validateEscrowSpendPlan(
        {
          derived,
          utxos: utxos.map((u) => ({ ...u, scriptPubKeyHex: u.scriptPubKeyHex ?? derived.scriptPubKeyHex })),
          outputs: fixedOutputs,
          maxFeePercent: params.maxFeePercent,
        },
        { allowMainnet },
      );
      if (!check.ok) throw new PlsEscrowError(check.code, check.reason);
      outputs = fixedOutputs;
      feeSats = check.feeSats;
    } else {
      throw new PlsEscrowError("invalid_frame", "Specify award (buyer or seller) or custom outputs");
    }

    const gate = await this.enforceOwnerApprovalGate({
      record: rec,
      action: "arbitrate",
      amountSats: totalInputs,
      feeSats,
      outputs,
      ownerLinkId: params.ownerLinkId,
      autoApproveSats: params.autoApproveSats,
      approvalId: params.approvalId,
      confirmedOwner: params.confirmedOwner,
      waitForApproval: params.waitForApproval,
      approvalTimeoutMs: params.approvalTimeoutMs,
    });
    if (gate.outcome === "pending_owner_approval") {
      return { status: "pending_owner_approval", escrow: this.viewOf(rec), pendingApproval: gate.pending };
    }
    if (gate.outcome === "approval_required") {
      return { status: "approval_required", escrow: this.viewOf(rec), preview: gate.preview };
    }

    const mySk = await this.contractSecretKey(m.id, "arbitrator");
    const psbtsMetadata = buildSignedEscrowPsbtMetadata(
      {
        derived,
        secretKey: mySk,
        utxos,
        outputs,
        leafKinds: ["buyer_dispute", "seller_dispute"],
      },
      { allowMainnet },
    );
    const proposalId = params.proposalId ?? generateProposalId();
    const cosignFrame: EscrowCosignFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: m.id,
      ts: this.nextFrameTs(rec),
      proposalId,
      intent: "dispute_award",
      maxFeePercent: params.maxFeePercent ?? ESCROW_LIMITS.defaultMaxFeePercent,
      outputs,
      feeSats,
      psbtsMetadata,
    };
    const sent = await this.publishChatOrGroupMessage(
      rec.linkId,
      formatPlsEscrowBlock(cosignFrame, `⚖️ Arbitrator issued dispute ruling (${proposalId}) for ${m.id}`),
    );
    if (sent.error) throw new Error(sent.error);
    return {
      status: "proposed",
      escrow: this.viewOf(this.requireRecord(m.id, rec.linkId)),
      proposalId,
      messageId: sent.messageId,
    };
  }

  async escrowCancel(params: { id: string; linkId?: string; reason?: string }): Promise<EscrowCommandResult> {
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    const myRole = this.myRoleIn(rec);
    if (myRole !== "buyer" && myRole !== "seller") {
      throw new PlsEscrowError("invalid_transition", "Only buyer or seller may cancel before funding");
    }
    const m = rec.machine;
    if (m.state === "cancelled") {
      throw new PlsEscrowError("invalid_transition", `Escrow ${m.id} is already cancelled`);
    }
    // Same rule the receivers apply to `escrow.cancel`: refuse before posting a frame they would reject.
    const preFunding = m.state === "proposed" || m.state === "joined";
    if (!preFunding || m.verifiedUtxos.length > 0) {
      const funded = preFunding || m.state === "funded_mempool" || m.state === "funded_confirmed";
      throw new PlsEscrowError(
        "invalid_transition",
        `Escrow ${m.id} can only be cancelled before funding (current state: ${m.state})` +
          (funded ? "; use escrow refund to return the collateral" : ""),
      );
    }
    const mySk = await this.contractSecretKey(rec.id, myRole);
    const cancelFrame = signEscrowCancel(mySk, {
      contractId: rec.id,
      ts: this.nextFrameTs(rec),
      by: myRole,
      ...(params.reason?.trim() && { reason: params.reason.trim() }),
    });
    const sent = await this.publishChatOrGroupMessage(
      rec.linkId,
      formatPlsEscrowBlock(cancelFrame, `🚫 Cancelled Taproot escrow ${rec.id}`),
    );
    if (sent.error) throw new Error(sent.error);
    return {
      escrow: this.viewOf(this.requireRecord(rec.id, rec.linkId)),
      messageId: sent.messageId,
    };
  }

  async escrowSweepPayout(params: EscrowSweepRequest): Promise<EscrowActionResult> {
    if (this.node.limitedMode) {
      throw new Error(LIMITED_MODE_ERROR);
    }
    await this.loadExistingMasterSeedHex().catch(() => {});
    const rec = await this.requireRecordAsync(params.id, params.linkId);
    this.assertNotMismatched(rec);
    this.takeEsploraUrl(rec, params.esploraUrl);

    const m = rec.machine;
    const allowMainnet = m.network === "bitcoin";
    assertAllowedEscrowNetwork(m.network, { allowMainnet });
    if (m.state !== "settled") {
      throw new PlsEscrowError(
        "invalid_transition",
        `Escrow ${m.id} must be settled before sweeping fallback payout UTXOs (current state: ${m.state})`,
      );
    }
    const myRole = this.myRoleIn(rec);
    if (myRole !== "buyer" && myRole !== "seller") {
      throw new PlsEscrowError("invalid_transition", "Only buyer or seller may sweep a fallback escrow payout");
    }
    await this.loadExistingMasterSeedHex().catch(() => null);
    const boundPayout = m.roles[myRole].payoutAddress?.trim();
    // Taken before any await, so the key derived below is the one `matched` came from.
    const seedHex = this.masterSeedHex;
    const matched = boundPayout && seedHex
      ? this.matchingFallbackPayoutSync(m.network, m.id, myRole, boundPayout)
      : undefined;
    if (!boundPayout || !seedHex || !matched) {
      throw new PlsEscrowError(
        "invalid_address",
        `Role ${myRole} payout address (${boundPayout ?? "none"}) was provided by your external/connected wallet, not the fallback escrow payout address`,
      );
    }
    const payoutSecretKey = this.fallbackPayoutSecretKeySync(seedHex, matched.tweaked, m.network, m.id, myRole);

    const resolvedDest =
      params.toAddress?.trim() || (await this.tryConnectedWalletReceiveAddress(m.network));
    if (!resolvedDest) {
      const tierLabel = m.network === "bitcoin" ? "Mainnet" : "Testnet/Signet";
      throw new PlsEscrowError(
        "invalid_address",
        `Provide a destination ${tierLabel} Bitcoin address (or connect a ${tierLabel} Bitcoin wallet first)`,
      );
    }

    const effectiveEsplora = params.esploraUrl ?? rec.esploraUrl;
    const { utxos } = await this.esplora.fetchAddressUtxos({
      network: m.network,
      address: matched.address,
      esploraUrl: effectiveEsplora,
      signal: this.abortController.signal,
      allowMainnet,
    });
    if (utxos.length === 0) {
      throw new PlsEscrowError(
        "invalid_transition",
        `No unspent payout UTXOs found at fallback address ${matched.address}`,
      );
    }

    const effectiveFeeRate = await this.resolveSettlementFeeRate(
      m.network,
      params.feeRate,
      effectiveEsplora,
    );

    // Build and verify every BIP-341 key-path Schnorr signature BEFORE `enforceOwnerApprovalGate` so invalid calls never consume an approval.
    const signedSweep = buildSignedTaprootKeyPathSweepTx({
      secretKey: payoutSecretKey,
      tweaked: matched.tweaked,
      network: m.network,
      utxos,
      toAddress: resolvedDest,
      feeRate: effectiveFeeRate,
      maxFeePercent: params.maxFeePercent,
      allowMainnet,
    });

    const gate = await this.enforceOwnerApprovalGate({
      record: rec,
      action: "sweep",
      amountSats: signedSweep.totalInputSats,
      feeSats: signedSweep.feeSats,
      outputs: signedSweep.outputs,
      ownerLinkId: params.ownerLinkId,
      autoApproveSats: params.autoApproveSats,
      approvalId: params.approvalId,
      confirmedOwner: params.confirmedOwner,
      waitForApproval: params.waitForApproval,
      approvalTimeoutMs: params.approvalTimeoutMs,
    });
    if (gate.outcome === "pending_owner_approval") {
      return { status: "pending_owner_approval", escrow: this.viewOf(rec), pendingApproval: gate.pending };
    }
    if (gate.outcome === "approval_required") {
      return { status: "approval_required", escrow: this.viewOf(rec), preview: gate.preview };
    }

    const bcast = await this.esplora.broadcastTx({
      network: m.network,
      txHex: signedSweep.txHex,
      esploraUrl: effectiveEsplora,
      signal: this.abortController.signal,
      allowMainnet,
    });
    await this.serial(async () => {
      rec.payoutSweptTxid = bcast.txid;
      await this.persist();
    });
    this.node.metaChanged();
    return {
      status: "completed",
      escrow: this.viewOf(rec),
      txid: bcast.txid,
    };
  }

  // ---- Signed `pls-market/1` Arbitrator & Offer Marketplace ----

  async escrowMarketPost(params: EscrowMarketPostRequest): Promise<EscrowMarketPostResult> {
    const sk = await this.marketSecretKey();
    const myPeer = this.myPeerKeyIn(params.linkId);
    const listing = signPlsMarketListing(sk, {
      kind: PLS_MARKET_KIND,
      id: params.id ?? generateMarketId(),
      listingType: params.listingType,
      title: params.title.trim(),
      summary: (params.summary ?? "").trim(),
      description: (params.description ?? "").trim(),
      ...(params.priceSats !== undefined && { priceSats: params.priceSats }),
      status: "active",
      ...(myPeer && isZ32Key(myPeer) && { ghostlyPeer: myPeer }),
      createdAt: Math.floor(Date.now() / 1000),
    });
    const priceLabel =
      listing.priceSats != null ? `${listing.priceSats} test sats` : "free / negotiable";
    const text = `📋 [${listing.listingType.toUpperCase()}] ${listing.title} (${priceLabel})\n${formatPlsMarketBlock(listing)}`;
    const sent = await this.publishChatOrGroupMessage(params.linkId, text);
    if (sent.error || !sent.messageId) {
      throw new Error(sent.error ?? "Failed to post pls-market listing");
    }
    return { listing, messageId: sent.messageId };
  }

  async escrowMarketList(params?: {
    linkId?: string;
    listingType?: PlsMarketListingType;
    search?: string;
  }): Promise<PlsMarketListingFrame[]> {
    const candidates: PlsMarketSourcedEntry[] = [];
    const scopes: string[] = [];

    if (params?.linkId) {
      scopes.push(params.linkId);
    } else {
      for (const id of this.node.links.keys()) {
        const live = this.node.links.get(id);
        if (live && !live.stored.group) scopes.push(id);
      }
      for (const g of this.node.groups.views()) {
        scopes.push(`group:${g.id}`);
      }
    }

    for (const scope of scopes) {
      const cached = this.liveMarketByScope.get(scope);
      if (cached) candidates.push(...cached);
      for (const m of await this.escrowHistoryOf(scope)) {
        if (typeof m.text === "string" && m.text.includes("```pls-market")) {
          const sender = this.senderPeerOf(m);
          if (sender && isZ32Key(sender)) {
            candidates.push({ senderPeer: sender, content: m.text });
          }
        }
      }
    }

    let active = reducePlsMarketListings(candidates, { requireSenderPeer: true });
    if (params?.listingType) {
      active = active.filter((l) => l.listingType === params.listingType);
    }
    if (params?.search?.trim()) {
      const q = params.search.trim().toLowerCase();
      active = active.filter(
        (l) =>
          l.id.toLowerCase().includes(q) ||
          l.title.toLowerCase().includes(q) ||
          l.summary.toLowerCase().includes(q) ||
          l.description.toLowerCase().includes(q) ||
          l.authorXonly.includes(q),
      );
    }
    return active;
  }

  async escrowMarketClose(params: { linkId: string; id: string }): Promise<EscrowMarketPostResult> {
    let sk = await this.marketSecretKey();
    const myXonly = escrowXonlyPubkeyFromSecret(sk);
    const allListings = await this.escrowMarketList({ linkId: params.linkId });
    let current = allListings.find((l) => l.id === params.id && l.authorXonly === myXonly);
    const myAuthors = [myXonly];
    if (!current) {
      const existingMaster = await this.loadExistingMasterSeedHex().catch(() => null);
      if (existingMaster) {
        const legacySk = deriveScalar32("ghostly-pls-market/1 author-key", existingMaster, "default");
        const legacyXonly = escrowXonlyPubkeyFromSecret(legacySk);
        myAuthors.push(legacyXonly);
        const legacyMatch = allListings.find(
          (l) => l.id === params.id && l.authorXonly === legacyXonly,
        );
        if (legacyMatch) {
          sk = legacySk;
          current = legacyMatch;
        }
      }
    }
    if (!current) {
      // No listing of mine is open under that id here. One I closed already answers as that close did (its closed
      // frame and message), so a retry after a lost answer posts nothing; any other id (a typo, another member's
      // listing, one never posted here) is not found, and nothing is posted either.
      const closedBefore = await this.myClosedMarketListingIn(params.linkId, params.id, myAuthors);
      if (closedBefore) return closedBefore;
      throw new MarketListingNotFoundError(params.id);
    }
    const myPeer = this.myPeerKeyIn(params.linkId);
    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = Math.max(nowSec, current.createdAt);
    const closed = signPlsMarketListing(sk, {
      kind: PLS_MARKET_KIND,
      id: params.id,
      listingType: current.listingType,
      title: current.title,
      summary: current.summary,
      description: current.description,
      ...(current.priceSats !== undefined && { priceSats: current.priceSats }),
      status: "closed",
      ...(myPeer && isZ32Key(myPeer) && { ghostlyPeer: myPeer }),
      createdAt,
    });
    const text = `🔒 Closed marketplace listing ${closed.id}\n${formatPlsMarketBlock(closed)}`;
    const sent = await this.publishChatOrGroupMessage(params.linkId, text);
    if (sent.error || !sent.messageId) {
      throw new Error(sent.error ?? "Failed to post closed pls-market listing");
    }
    return { listing: closed, messageId: sent.messageId };
  }

  /** The newest closed `pls-market/1` frame by one of `authors` for `id` in `linkId`'s history, with its message. */
  private async myClosedMarketListingIn(
    linkId: string,
    id: string,
    authors: readonly string[],
  ): Promise<EscrowMarketPostResult | null> {
    let found: EscrowMarketPostResult | null = null;
    for (const m of await this.escrowHistoryOf(linkId)) {
      if (typeof m.text !== "string" || !m.text.includes("```pls-market")) continue;
      const sender = this.senderPeerOf(m);
      if (!sender || !isZ32Key(sender)) continue;
      const parsed = parsePlsMarketBlock(m.text, { senderPeer: sender, requireSenderPeer: true });
      if (!parsed.ok) continue;
      const l = parsed.listing;
      if (l.id !== id || l.status !== "closed" || !authors.includes(l.authorXonly)) continue;
      if (!found || l.createdAt >= found.listing.createdAt) found = { listing: l, messageId: m.id };
    }
    return found;
  }
}
