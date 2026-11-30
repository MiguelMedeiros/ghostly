/* eslint-disable-next-line @typescript-eslint/triple-slash-reference */
/// <reference path="./plsEscrowLazy.d.ts" />
import { sha256 } from "@noble/hashes/sha2.js";
import { isZ32Key as isValidZ32PeerKey } from "@ghostly/core";
import {
  ESCROW_LIMITS,
  ESCROW_MAINNET_ENABLED,
  PLS_ESCROW_CAPABILITY,
  PLS_INTERNAL_PUBKEY_COMPRESSED,
  PLS_INTERNAL_PUBKEY_XONLY,
  PLS_MARKET_KIND,
  PlsEscrowError,
  buildPlsUnsignedContract,
  computePlsMarketListingDigest,
  derivePlsEscrowTaproot,
  encodeEscrowFrame,
  escrowXonlyPubkeyFromSecret,
  formatPlsContractFile,
  formatPlsMarketBlock,
  normalizeEscrowXonlyPubkey,
  parseEscrowFrame,
  parsePlsMarketBlock,
  plsHashFromJsonHex,
  reducePlsMarketListings,
  signEscrowDispute,
  signEscrowPayoutBind,
  signEscrowRoleBind,
  signPlsMarketListing,
  validateEscrowPayoutAddress,
  verifyEscrowAddress,
  verifyEscrowDispute,
  verifyEscrowPayoutBind,
  verifyEscrowRoleBind,
  verifyPlsMarketListing,
  type EscrowCollateralType,
  type EscrowDisputeFrame,
  type EscrowErrorCode,
  type EscrowEvidenceWire,
  type EscrowNetwork,
  type EscrowProposeFrame,
  type EscrowRole,
  type EscrowRoleSlotWire,
  type PlsEscrowSpec,
  type PlsEscrowTaprootTree,
  type PlsMarketListingFrame,
  type PlsMarketListingType,
  type PlsMarketSourcedEntry,
  type PlsMarketStatus,
  type PlsTapLeafKind,
  type PlsUnsignedContract,
} from "../../../../../packages/core/src/plsEscrow.ts?plsStudio";

const UTF8_ENCODER = new TextEncoder();
export function studioUtf8Encode(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

export {
  ESCROW_LIMITS,
  ESCROW_MAINNET_ENABLED,
  PLS_ESCROW_CAPABILITY,
  PLS_INTERNAL_PUBKEY_COMPRESSED,
  PLS_INTERNAL_PUBKEY_XONLY,
  PLS_MARKET_KIND,
  PlsEscrowError,
  buildPlsUnsignedContract,
  computePlsMarketListingDigest,
  derivePlsEscrowTaproot,
  encodeEscrowFrame,
  escrowXonlyPubkeyFromSecret,
  formatPlsContractFile,
  formatPlsMarketBlock,
  isValidZ32PeerKey,
  normalizeEscrowXonlyPubkey,
  parseEscrowFrame,
  parsePlsMarketBlock,
  plsHashFromJsonHex,
  reducePlsMarketListings,
  signEscrowRoleBind,
  signPlsMarketListing,
  validateEscrowPayoutAddress,
  verifyEscrowAddress,
  verifyEscrowRoleBind,
  verifyPlsMarketListing,
  type EscrowCollateralType,
  type EscrowDisputeFrame,
  type EscrowErrorCode,
  type EscrowEvidenceWire,
  type EscrowNetwork,
  type EscrowProposeFrame,
  type EscrowRole,
  type EscrowRoleSlotWire,
  type PlsEscrowSpec,
  type PlsEscrowTaprootTree,
  type PlsMarketListingFrame,
  type PlsMarketListingType,
  type PlsMarketSourcedEntry,
  type PlsMarketStatus,
  type PlsTapLeafKind,
  type PlsUnsignedContract,
};

export const PLS_ESCROW_KIND = PLS_ESCROW_CAPABILITY;
export const PLS_ESCROW_FENCE = "pls-escrow" as const;

/** Networks surfaced in the Studio builder selector (Signet, Mutinynet, Testnet4). */
export const STUDIO_NETWORKS = ["signet", "mutinynet", "testnet4"] as const;
export type StudioNetwork = (typeof STUDIO_NETWORKS)[number];

/** Pinned WISP 208 section 3.2 golden vector (verified byte-for-byte against `pls-bitcoin-lib` 0.4.1). */
export const WISP208_GOLDEN_VECTOR = {
  title: "Landing page copy and SVG illustrations",
  network: "signet" as StudioNetwork,
  collateralType: "taproot-v0" as EscrowCollateralType,
  amountSats: 85_000,
  sellerBondSats: 0,
  timelockBlocks: 0,
  minConfirmations: 1,
  termsHash: "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e",
  buyerXonly: "b55f16363d70ae5034cc39554e8ce151254ab380bed2029cc7344807c22e6c1b",
  sellerXonly: "8677177e7ce4f8090f07661ac39636e4ea921bf28f7e45ba24dcf6ea56aa5f97",
  arbitratorXonly: "017f1ce0d34892be7e930c8eea77f54ce300386dea5e883bf1da60f47d64f547",
  expectedDigest: "b5bf4b6cb0e63c8503b9bd6f1eebb97df16e98800d8bc20197f5ff72637bb061",
  expectedAddress: "tb1pszsrfeavu5cauef6sfq0e03mykprtyfrd86p2pecpw4jgvwaf4eqdr7v64",
} as const;

export type StudioTemplateId = "freelance" | "otc" | "bounty" | "csv_split";

export interface StudioTemplatePreset {
  id: StudioTemplateId;
  collateralType: EscrowCollateralType;
  amountSats: number;
  sellerBondSats: number;
  timelockBlocks: number;
  minConfirmations: number;
  defaultTitle: string;
  defaultTerms: string;
}

export const STUDIO_TEMPLATES: readonly StudioTemplatePreset[] = [
  {
    id: "freelance",
    collateralType: "taproot-v0",
    amountSats: 85_000,
    sellerBondSats: 0,
    timelockBlocks: 0,
    minConfirmations: 1,
    defaultTitle: "Landing page copy and SVG illustrations",
    defaultTerms:
      "Deliver responsive landing page copy and 3 original SVG illustrations within 5 days. Buyer and Seller co-sign cooperative release upon acceptance; Arbitrator resolves disputes from SHA-256 pinned chat files.",
  },
  {
    id: "otc",
    collateralType: "taproot-v0",
    amountSats: 250_000,
    sellerBondSats: 25_000,
    timelockBlocks: 0,
    minConfirmations: 2,
    defaultTitle: "Signet P2P OTC liquidity swap",
    defaultTerms:
      "2-of-3 Signet OTC settlement with 25,000 test-sat Seller execution bond. Both parties fund the shared Taproot lockbox before off-chain settlement leg executes.",
  },
  {
    id: "bounty",
    collateralType: "taproot-v0",
    amountSats: 50_000,
    sellerBondSats: 0,
    timelockBlocks: 0,
    minConfirmations: 1,
    defaultTitle: "AI agent deterministic test-fix bounty",
    defaultTerms:
      "Agent submits reproducible patch artifact pinned by WISP 501 SHA-256 digest and passing test log. Buyer co-signs release once CI check digest matches.",
  },
  {
    id: "csv_split",
    collateralType: "taproot-csv-v1",
    amountSats: 120_000,
    sellerBondSats: 0,
    timelockBlocks: 144,
    minConfirmations: 1,
    defaultTitle: "Time-bounded milestone with 144-block CSV safety recovery",
    defaultTerms:
      "2-of-3 Taproot escrow with a fourth BIP-68 OP_CHECKSEQUENCEVERIFY leaf (144 blocks, ~24 hours) allowing unilateral Buyer recovery if both Seller and Arbitrator become permanently unreachable.",
  },
];

export function bytesToHexLower(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytesStrict(hex: string): Uint8Array | null {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function sha256HexBytes(bytes: Uint8Array): string {
  return bytesToHexLower(sha256(bytes));
}

export function sha256HexUtf8(text: string): string {
  return sha256HexBytes(studioUtf8Encode(text));
}

export function shortHex(hex: string, edge = 8): string {
  if (hex.length <= edge * 2 + 3) return hex;
  return `${hex.slice(0, edge)}...${hex.slice(-edge)}`;
}

/**
 * Validates an optional Bitcoin payout address in the Studio builder.
 * Explicitly flags Mainnet SegWit (`bc1...`) and Mainnet Base58 (`1...`, `3...`) inputs as `mainnet_disabled`,
 * even when pasted partially, so users immediately see the Testnet/Signet policy guardrail.
 */
export function validateStudioPayoutInput(
  raw: string,
  network: EscrowNetwork,
): { ok: true; address?: string } | { ok: false; code: EscrowErrorCode; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("bc1") || /^[13][a-km-zA-HJ-NP-Z1-9]{12,}$/.test(trimmed)) {
    return {
      ok: false,
      code: "mainnet_disabled",
      reason: "Mainnet Bitcoin addresses (bc1, 1..., 3...) are disabled while ESCROW_MAINNET_ENABLED = false.",
    };
  }
  const checked = validateEscrowPayoutAddress(trimmed, network);
  if (!checked.ok) return checked;
  return { ok: true, address: checked.address };
}

export interface StudioRoleSlotWire extends EscrowRoleSlotWire {
  payoutBindSig?: string;
}

export interface StudioProposeFrame extends Omit<EscrowProposeFrame, "roles"> {
  roles: {
    buyer: StudioRoleSlotWire;
    seller: StudioRoleSlotWire;
    arbitrator: StudioRoleSlotWire;
  };
}

export interface StudioDisputeFrame extends EscrowDisputeFrame {
  by?: "buyer" | "seller";
  sig?: string;
}

export const MAX_EVIDENCE_FILE_BYTES = 100 * 1024 * 1024;

export interface PlsEscrowBlockSpecSummary {
  title: string;
  network: EscrowNetwork;
  collateralType: EscrowCollateralType;
  amountSats: number;
  sellerBondSats: number;
  minConfirmations: number;
  timelockBlocks: number;
  termsHash: string;
  buyerPayoutAddress?: string;
  sellerPayoutAddress?: string;
  arbitratorPayoutAddress?: string;
  arbitratorFeeSats?: number;
}

export interface PlsEscrowBlockEnvelope {
  kind: typeof PLS_ESCROW_KIND;
  address: string;
  unsignedContractDigest: string;
  spec: PlsEscrowBlockSpecSummary;
  contract: PlsUnsignedContract;
  propose?: StudioProposeFrame;
}

function demoPubkeyFromLabel(label: string): string {
  const sk = demoTestSecretKey(label);
  try {
    return escrowXonlyPubkeyFromSecret(sk);
  } finally {
    sk.fill(0);
  }
}

/** Author x-only pubkeys of the 3 built-in Signet sample market listings (public secrets; never selectable into contracts). */
export const SEEDED_DEMO_AUTHOR_XONLY_KEYS: ReadonlySet<string> = new Set([
  demoPubkeyFromLabel("arb-civic-desk"),
  demoPubkeyFromLabel("arb-code-audit"),
  demoPubkeyFromLabel("offer-svg-design"),
]);

export function isSeededDemoMarketListing(item: Pick<PlsMarketListingFrame, "authorXonly">): boolean {
  return SEEDED_DEMO_AUTHOR_XONLY_KEYS.has(item.authorXonly.trim().toLowerCase());
}

/**
 * Every sample or spec-vector x-only pubkey shipped in Studio (`WISP208_GOLDEN_VECTOR`, seeded market authors, and
 * `"Fill Sample Test Keys"`). Any contract referencing one of these keys disables Copy and Send so sample lockboxes
 * can never be shared or funded.
 */
export const STUDIO_SAMPLE_XONLY_PUBKEYS: ReadonlySet<string> = new Set([
  WISP208_GOLDEN_VECTOR.buyerXonly,
  WISP208_GOLDEN_VECTOR.sellerXonly,
  WISP208_GOLDEN_VECTOR.arbitratorXonly,
  ...SEEDED_DEMO_AUTHOR_XONLY_KEYS,
  demoPubkeyFromLabel("studio-default-buyer"),
  demoPubkeyFromLabel("studio-default-seller"),
  demoPubkeyFromLabel("studio-sample-buyer"),
  demoPubkeyFromLabel("studio-sample-seller"),
]);

export function isKnownStudioSampleXonly(rawPubkey: string): boolean {
  const trimmed = rawPubkey.trim();
  if (!trimmed) return false;
  try {
    const normalized = normalizeEscrowXonlyPubkey(trimmed);
    return STUDIO_SAMPLE_XONLY_PUBKEYS.has(normalized);
  } catch {
    return STUDIO_SAMPLE_XONLY_PUBKEYS.has(trimmed.toLowerCase());
  }
}

export const signStudioPayoutBind = signEscrowPayoutBind;
export const verifyStudioPayoutBind = verifyEscrowPayoutBind;

export function signStudioDispute(
  secretKey: Uint8Array,
  params: {
    id: string;
    ts: number;
    openedBy: "buyer" | "seller";
    reason: string;
    evidence: EscrowEvidenceWire[];
  },
): { xonly: string; sig: string } {
  const signed = signEscrowDispute(secretKey, {
    contractId: params.id,
    ts: params.ts,
    openedBy: params.openedBy,
    reason: params.reason,
    evidence: params.evidence,
  });
  return { xonly: escrowXonlyPubkeyFromSecret(secretKey), sig: signed.sig };
}

export function verifyStudioDisputeSig(params: {
  xonly: string;
  sig: string;
  id: string;
  ts: number;
  openedBy: "buyer" | "seller";
  reason: string;
  evidence: readonly Pick<EscrowEvidenceWire, "sha256">[];
}): boolean {
  return verifyEscrowDispute({
    xonly: params.xonly,
    sig: params.sig,
    contractId: params.id,
    ts: params.ts,
    openedBy: params.openedBy,
    reason: params.reason,
    evidence: params.evidence,
  });
}

/**
 * Formats a verified 2-of-3 Taproot contract proposal and its derived `tb1p...` lockbox address
 * into a deterministic fenced ```` ```pls-escrow ```` block suitable for sharing in Ghostly chats or groups.
 * When a proposer secret key matching `buyerXonly` is available, embeds a BIP-340 `roleBindSig` (and `payoutBindSig`
 * when `buyerPayoutAddress` is set) proposer-slot-isolated `escrow.propose` wire frame with open counterparty slots.
 */
export function formatPlsEscrowBlock(params: {
  id?: string;
  ts?: number;
  title: string;
  network: EscrowNetwork;
  collateralType: EscrowCollateralType;
  amountSats: number;
  sellerBondSats?: number;
  minConfirmations?: number;
  timelockBlocks?: number;
  termsHash: string;
  buyerXonly: string;
  sellerXonly: string;
  arbitratorXonly: string;
  buyerPayoutAddress?: string;
  sellerPayoutAddress?: string;
  arbitratorPayoutAddress?: string;
  arbitratorFeeSats?: number;
  proposerSecretKey?: Uint8Array;
  buyerPeer?: string;
  sellerPeer?: string;
  arbitratorPeer?: string;
}): { block: string; envelope: PlsEscrowBlockEnvelope; derived: PlsEscrowTaprootTree; contract: PlsUnsignedContract } {
  let cleanTitle = "";
  for (let i = 0; i < params.title.length; i++) {
    const c = params.title.charCodeAt(i);
    cleanTitle += c < 0x20 || (c >= 0x7f && c <= 0x9f) ? " " : params.title[i]!;
  }
  cleanTitle = cleanTitle.replace(/\s+/g, " ").trim();
  if (!cleanTitle || cleanTitle.length > ESCROW_LIMITS.maxTitleChars) {
    throw new PlsEscrowError("invalid_frame", "Missing or invalid contract title");
  }
  const minConfirmations = params.minConfirmations ?? 1;
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1 || minConfirmations > 144) {
    throw new PlsEscrowError("invalid_frame", "minConfirmations must be 1..144");
  }

  const built = buildPlsUnsignedContract({
    buyerXonly: params.buyerXonly,
    sellerXonly: params.sellerXonly,
    arbitratorXonly: params.arbitratorXonly,
    quorum: 1,
    termsHash: params.termsHash,
    amountSats: params.amountSats,
    sellerBondSats: params.sellerBondSats ?? 0,
    timelockBlocks: params.timelockBlocks ?? 0,
    collateralType: params.collateralType,
    network: params.network,
  });

  const idSuffix = built.digestHex.slice(0, 16);
  const id = params.id && /^esc_[a-z0-9]{8,48}$/.test(params.id) ? params.id : `esc_${idSuffix}`;
  const ts = params.ts ?? Date.now();

  const buyerPayoutRaw = params.buyerPayoutAddress?.trim() || undefined;
  const sellerPayoutRaw = params.sellerPayoutAddress?.trim() || undefined;
  const arbPayoutRaw = params.arbitratorPayoutAddress?.trim() || undefined;

  let buyerPayout: string | undefined;
  let sellerPayout: string | undefined;
  let arbPayout: string | undefined;
  if (buyerPayoutRaw) {
    const c = validateStudioPayoutInput(buyerPayoutRaw, params.network);
    if (!c.ok) throw new PlsEscrowError(c.code, c.reason);
    buyerPayout = c.address;
  }
  if (sellerPayoutRaw) {
    const c = validateStudioPayoutInput(sellerPayoutRaw, params.network);
    if (!c.ok) throw new PlsEscrowError(c.code, c.reason);
    sellerPayout = c.address;
  }
  if (arbPayoutRaw) {
    const c = validateStudioPayoutInput(arbPayoutRaw, params.network);
    if (!c.ok) throw new PlsEscrowError(c.code, c.reason);
    arbPayout = c.address;
  }

  const proposerSk = params.proposerSecretKey;
  let verifiedPropose: StudioProposeFrame | undefined;
  if (proposerSk && escrowXonlyPubkeyFromSecret(proposerSk) === built.derived.buyerXonly) {
    const safeTokenRe = /^[A-Za-z0-9_.:-]{1,128}$/;
    const buyerPeer =
      params.buyerPeer && safeTokenRe.test(params.buyerPeer)
        ? params.buyerPeer
        : `buyer_${built.derived.buyerXonly.slice(0, 16)}`;
    const sellerPeer =
      params.sellerPeer && safeTokenRe.test(params.sellerPeer)
        ? params.sellerPeer
        : "open:seller";
    const arbitratorPeer =
      params.arbitratorPeer && safeTokenRe.test(params.arbitratorPeer)
        ? params.arbitratorPeer
        : "open:arbitrator";
    const { roleBindSig } = signEscrowRoleBind(proposerSk, {
      contractId: id,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: built.derived.termsHash,
    });
    const payoutBindSig = buyerPayout
      ? signStudioPayoutBind(proposerSk, {
          contractId: id,
          role: "buyer",
          payoutAddress: buyerPayout,
          termsHash: built.derived.termsHash,
        }).payoutBindSig
      : undefined;
    const rawPropose: StudioProposeFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.propose",
      id,
      ts,
      title: cleanTitle,
      network: params.network,
      collateralType: params.collateralType,
      amountSats: built.derived.amountSats,
      sellerBondSats: built.derived.sellerBondSats,
      minConfirmations,
      timelockBlocks: built.derived.timelockBlocks,
      termsHash: built.derived.termsHash,
      quorum: 1,
      roles: {
        buyer: {
          peer: buyerPeer,
          xonly: built.derived.buyerXonly,
          roleBindSig,
          ...(buyerPayout && { payoutAddress: buyerPayout }),
          ...(payoutBindSig && { payoutBindSig }),
        },
        seller: {
          peer: sellerPeer,
        },
        arbitrator: {
          peer: arbitratorPeer,
          ...(params.arbitratorFeeSats !== undefined && params.arbitratorFeeSats >= 0 && { feeSats: params.arbitratorFeeSats }),
        },
      },
    };
    const checked = parseEscrowFrame(encodeEscrowFrame(rawPropose as EscrowProposeFrame), Date.now());
    if (!checked.ok || checked.frame.op !== "escrow.propose") {
      throw new PlsEscrowError(checked.ok ? "invalid_frame" : checked.code, checked.ok ? "Unexpected op" : checked.reason);
    }
    verifiedPropose = {
      ...checked.frame,
      roles: {
        ...checked.frame.roles,
        buyer: {
          ...checked.frame.roles.buyer,
          ...(payoutBindSig && { payoutBindSig }),
        },
      },
    };
  }

  const envelope: PlsEscrowBlockEnvelope = {
    kind: PLS_ESCROW_KIND,
    address: built.derived.address,
    unsignedContractDigest: built.digestHex,
    spec: {
      title: cleanTitle,
      network: params.network,
      collateralType: params.collateralType,
      amountSats: built.derived.amountSats,
      sellerBondSats: built.derived.sellerBondSats,
      minConfirmations,
      timelockBlocks: built.derived.timelockBlocks,
      termsHash: built.derived.termsHash,
      ...(buyerPayout && { buyerPayoutAddress: buyerPayout }),
      ...(sellerPayout && { sellerPayoutAddress: sellerPayout }),
      ...(arbPayout && { arbitratorPayoutAddress: arbPayout }),
      ...(params.arbitratorFeeSats !== undefined && params.arbitratorFeeSats >= 0 && { arbitratorFeeSats: params.arbitratorFeeSats }),
    },
    contract: built.contract,
    ...(verifiedPropose && { propose: verifiedPropose }),
  };

  return {
    block: `\`\`\`${PLS_ESCROW_FENCE}\n${JSON.stringify(envelope, null, 2)}\n\`\`\``,
    envelope,
    derived: built.derived,
    contract: built.contract,
  };
}

function matchFenceLine(line: string): { marker: string; char: "`" | "~"; len: number; info: string } | null {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  const char = marker[0] as "`" | "~";
  const info = m[2]!;
  if (char === "`" && info.includes("`")) return null;
  return { marker, char, len: marker.length, info };
}

function extractSingleFence(text: string, fenceName: string): { found: boolean; multiple?: boolean; unclosed?: boolean; body?: string } {
  const blocks: string[] = [];
  const lines = text.split("\n");
  let inTarget = false;
  let targetChar: "`" | "~" = "`";
  let targetLen = 3;
  let outerFence: { char: "`" | "~"; len: number } | null = null;
  let buf: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const fence = matchFenceLine(line);
    if (outerFence) {
      if (fence && fence.char === outerFence.char && fence.len >= outerFence.len && fence.info.trim() === "") {
        outerFence = null;
      }
      continue;
    }
    if (!inTarget) {
      if (!fence) continue;
      if (fence.char === "`" && fence.len === 3 && fence.info.trim() === fenceName) {
        inTarget = true;
        targetChar = fence.char;
        targetLen = fence.len;
        buf = [];
      } else {
        outerFence = { char: fence.char, len: fence.len };
      }
      continue;
    }
    if (fence && fence.char === targetChar && fence.len >= targetLen && fence.info.trim() === "") {
      blocks.push(buf.join("\n"));
      inTarget = false;
      buf = [];
    } else {
      buf.push(line);
    }
  }
  if (inTarget) return { found: true, unclosed: true };
  if (blocks.length === 0) return { found: false };
  if (blocks.length > 1) return { found: true, multiple: true };
  return { found: true, body: blocks[0]! };
}

const STUDIO_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafePlainObject(val: unknown): val is Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Object.keys(val)) {
    if (STUDIO_FORBIDDEN_KEYS.has(k)) return false;
  }
  return true;
}

function hasForbiddenKeysDeep(val: unknown, depth = 0): boolean {
  if (depth > 16) return true;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (!(i in val) || hasForbiddenKeysDeep(val[i], depth + 1)) return true;
    }
    return false;
  }
  if (typeof val === "object" && val !== null) {
    if (!isSafePlainObject(val)) return true;
    for (const k of Object.keys(val)) {
      if (hasForbiddenKeysDeep(val[k], depth + 1)) return true;
    }
  }
  return false;
}

export type ParsePlsEscrowBlockResult =
  | {
      ok: true;
      derived: PlsEscrowTaprootTree;
      claimedAddress: string;
      unsignedContractDigest: string;
      propose?: StudioProposeFrame;
    }
  | {
      ok: false;
      code: EscrowErrorCode;
      reason: string;
      claimedAddress?: string;
      recomputedAddress?: string;
      /** Set when no escrow payload was found at all (no block, not JSON, unrecognised object): nothing here to fund. */
      noBlock?: true;
    };

// Any address-like token in the paste keeps the funding warning, even when no block could be read.
const ADDRESS_LIKE = /\b(?:bc|tb|bcrt)1[02-9ac-hj-np-z]{11,}|\b[123mn][1-9A-HJ-NP-Za-km-z]{25,34}\b/i;
function noBlockUnlessAddress(input: unknown): { noBlock?: true } {
  return typeof input === "string" && ADDRESS_LIKE.test(input) ? {} : { noBlock: true };
}

/**
 * Independently parses and verifies a ```` ```pls-escrow ```` fenced block or raw JSON (`pls-escrow/1` envelope or
 * `pls-agent` `UnsignedContract`/`SignedContract`), recomputing the Taproot script tree from scratch and failing closed
 * on Mainnet (`bc1...` / `"bitcoin"` / `"mainnet"`), tampered `address`, tampered `contract`, or tampered `unsignedContractDigest`.
 */
export function parsePlsEscrowBlock(input: string, now = Date.now()): ParsePlsEscrowBlockResult {
  if (typeof input !== "string" || studioUtf8Encode(input).length > ESCROW_LIMITS.maxFrameBytes) {
    return { ok: false, code: "invalid_frame", reason: "Input is empty or exceeds 32 KiB limit", ...noBlockUnlessAddress(input) };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, code: "invalid_frame", reason: "Paste a pls-escrow block or contract JSON to verify", noBlock: true };
  }

  const fence = extractSingleFence(trimmed, PLS_ESCROW_FENCE);
  if (fence.unclosed) {
    return { ok: false, code: "invalid_frame", reason: "Unclosed ```pls-escrow code fence", ...noBlockUnlessAddress(input) };
  }
  if (fence.multiple) {
    return { ok: false, code: "invalid_frame", reason: "Multiple ```pls-escrow blocks in a single input are rejected" };
  }

  const jsonBody = fence.found ? fence.body!.trim() : trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBody);
  } catch {
    return { ok: false, code: "invalid_frame", reason: "Input is not valid JSON or a valid ```pls-escrow block", ...noBlockUnlessAddress(input) };
  }
  if (!isSafePlainObject(parsed) || hasForbiddenKeysDeep(parsed)) {
    // An object with forbidden keys may still be a (tampered) escrow block, so only a non-object counts as no block.
    const notAnObject = typeof parsed !== "object" || parsed === null || Array.isArray(parsed);
    return {
      ok: false,
      code: "invalid_frame",
      reason: "Escrow payload must be a safe JSON object",
      ...(notAnObject && noBlockUnlessAddress(input)),
    };
  }
  const obj = parsed;

  // Case 1: `pls-escrow/1` Studio envelope (`{ kind: "pls-escrow/1", address, unsignedContractDigest, spec, contract, propose? }`)
  if (obj.kind === PLS_ESCROW_KIND) {
    let verifiedPropose: StudioProposeFrame | undefined;
    let rawBuyerPayoutBindSig: string | undefined;
    if (obj.propose !== undefined) {
      if (!isSafePlainObject(obj.propose)) {
        return { ok: false, code: "invalid_frame", reason: "Invalid propose object inside pls-escrow/1 block" };
      }
      const rawPropose = obj.propose;
      const rawRoles = isSafePlainObject(rawPropose.roles) ? rawPropose.roles : undefined;
      const rawBuyer = rawRoles && isSafePlainObject(rawRoles.buyer) ? rawRoles.buyer : undefined;
      if (rawBuyer?.payoutBindSig !== undefined) {
        if (typeof rawBuyer.payoutBindSig !== "string") {
          return { ok: false, code: "invalid_signature", reason: "Invalid payoutBindSig format" };
        }
        rawBuyerPayoutBindSig = rawBuyer.payoutBindSig;
      }
      const frameCheck = parseEscrowFrame(rawPropose, now);
      if (!frameCheck.ok) {
        return { ok: false, code: frameCheck.code, reason: frameCheck.reason };
      }
      if (frameCheck.frame.op !== "escrow.propose") {
        return { ok: false, code: "invalid_frame", reason: "Expected escrow.propose inside pls-escrow/1 block" };
      }
      verifiedPropose = {
        ...frameCheck.frame,
        roles: {
          ...frameCheck.frame.roles,
          buyer: {
            ...frameCheck.frame.roles.buyer,
            ...(rawBuyerPayoutBindSig && { payoutBindSig: rawBuyerPayoutBindSig.toLowerCase() }),
          },
        },
      };
    }

    if (!isSafePlainObject(obj.contract) || !isSafePlainObject(obj.spec)) {
      return { ok: false, code: "invalid_frame", reason: "pls-escrow/1 block requires contract and spec objects" };
    }
    const rawContract = obj.contract;
    const rawSpec = obj.spec;
    if (!isSafePlainObject(rawContract.collateral) || !isSafePlainObject(rawContract.document)) {
      return { ok: false, code: "invalid_frame", reason: "pls-escrow/1 contract requires collateral and document objects" };
    }
    const col = rawContract.collateral;
    const doc = rawContract.document;
    const pubkeys = isSafePlainObject(col.pubkeys) ? col.pubkeys : {};
    const clients = Array.isArray(pubkeys.clients) ? pubkeys.clients : [];
    const arbitrators = Array.isArray(pubkeys.arbitrators) ? pubkeys.arbitrators : [];
    if (clients.length !== 2 || arbitrators.length !== 1) {
      return { ok: false, code: "invalid_quorum", reason: "pls-escrow/1 requires 2 clients and 1 arbitrator" };
    }
    const rawNet = String(rawSpec.network ?? "");
    if (rawNet === "bitcoin" || rawNet === "mainnet") {
      return { ok: false, code: "mainnet_disabled", reason: "Mainnet escrow proposals are disabled by policy" };
    }
    if (!["signet", "mutinynet", "testnet", "testnet4", "regtest"].includes(rawNet)) {
      return { ok: false, code: "unknown_network", reason: `Unknown escrow network: ${rawNet}` };
    }
    const network = rawNet as EscrowNetwork;

    if (rawSpec.collateralType !== "taproot-v0" && rawSpec.collateralType !== "taproot-csv-v1") {
      return {
        ok: false,
        code: "invalid_collateral_type",
        reason: `Unsupported collateralType: ${String(rawSpec.collateralType)}`,
      };
    }
    const collateralType: EscrowCollateralType = rawSpec.collateralType;
    if (col.type !== collateralType) {
      return {
        ok: false,
        code: "invalid_collateral_type",
        reason: "contract.collateral.type does not match spec.collateralType",
      };
    }

    const normalizedPayouts: Partial<Record<"buyerPayoutAddress" | "sellerPayoutAddress" | "arbitratorPayoutAddress", string>> = {};
    for (const addrKey of ["buyerPayoutAddress", "sellerPayoutAddress", "arbitratorPayoutAddress"] as const) {
      if (rawSpec[addrKey] !== undefined) {
        if (typeof rawSpec[addrKey] !== "string") {
          return { ok: false, code: "invalid_address", reason: `Invalid ${addrKey}` };
        }
        const chk = validateStudioPayoutInput(rawSpec[addrKey] as string, network);
        if (!chk.ok) return { ok: false, code: chk.code, reason: chk.reason };
        if (chk.address) normalizedPayouts[addrKey] = chk.address;
      }
    }

    if (typeof rawSpec.termsHash !== "string" || typeof doc.fileHash !== "string" || rawSpec.termsHash.toLowerCase() !== doc.fileHash.toLowerCase()) {
      return {
        ok: false,
        code: "invalid_terms_hash",
        reason: "spec.termsHash does not match contract.document.fileHash",
      };
    }

    const buyerXonly = String(clients[0] ?? "");
    const sellerXonly = String(clients[1] ?? "");
    const arbitratorXonly = String(arbitrators[0] ?? "");
    const termsHash = rawSpec.termsHash;
    const amountSats = typeof rawSpec.amountSats === "number" ? rawSpec.amountSats : NaN;
    const sellerBondSats = typeof rawSpec.sellerBondSats === "number" ? rawSpec.sellerBondSats : 0;
    const timelockBlocks = typeof rawSpec.timelockBlocks === "number" ? rawSpec.timelockBlocks : 0;

    if (verifiedPropose) {
      const proposeBuyerPayout = verifiedPropose.roles.buyer.payoutAddress ?? undefined;
      if (
        (verifiedPropose.roles.buyer.xonly && verifiedPropose.roles.buyer.xonly !== buyerXonly.toLowerCase()) ||
        proposeBuyerPayout !== normalizedPayouts.buyerPayoutAddress ||
        verifiedPropose.termsHash !== termsHash.toLowerCase() ||
        verifiedPropose.network !== network ||
        verifiedPropose.collateralType !== collateralType ||
        verifiedPropose.amountSats !== amountSats ||
        verifiedPropose.sellerBondSats !== sellerBondSats ||
        verifiedPropose.timelockBlocks !== timelockBlocks
      ) {
        return {
          ok: false,
          code: "invalid_frame",
          reason: "propose frame parameters do not match contract/spec inside pls-escrow/1 block",
        };
      }
      if (proposeBuyerPayout !== undefined) {
        if (
          !rawBuyerPayoutBindSig ||
          !verifyStudioPayoutBind({
            xonly: buyerXonly,
            payoutBindSig: rawBuyerPayoutBindSig,
            contractId: verifiedPropose.id,
            role: "buyer",
            payoutAddress: proposeBuyerPayout,
            termsHash,
          })
        ) {
          return {
            ok: false,
            code: "invalid_signature",
            reason: "Missing or invalid buyer payoutBindSig in escrow.propose",
          };
        }
      } else if (rawBuyerPayoutBindSig !== undefined) {
        return {
          ok: false,
          code: "invalid_signature",
          reason: "Unexpected payoutBindSig without buyer payoutAddress",
        };
      }
    }

    const spec: PlsEscrowSpec = {
      buyerXonly,
      sellerXonly,
      arbitratorXonly,
      quorum: 1,
      termsHash,
      amountSats,
      sellerBondSats,
      timelockBlocks,
      collateralType,
      network,
    };
    const claimedAddress = typeof obj.address === "string" ? obj.address.trim() : "";
    let recomputedAddress: string | undefined;
    try {
      recomputedAddress = derivePlsEscrowTaproot(spec).address;
    } catch {
      recomputedAddress = undefined;
    }
    const verified = verifyEscrowAddress(spec, claimedAddress);
    if (!verified.ok) {
      return {
        ok: false,
        code: verified.code,
        reason: verified.reason,
        ...(claimedAddress && { claimedAddress }),
        ...(recomputedAddress && { recomputedAddress }),
      };
    }
    const built = buildPlsUnsignedContract(spec);
    let rawContractDigest: string;
    try {
      rawContractDigest = plsHashFromJsonHex(rawContract);
    } catch {
      return {
        ok: false,
        code: "invalid_frame",
        reason: "Contract JSON is not canonically hashable",
      };
    }
    if (rawContractDigest !== built.digestHex) {
      return {
        ok: false,
        code: "invalid_terms_hash",
        reason: `Embedded contract JSON digest (${rawContractDigest}) does not match recomputed contract (${built.digestHex})`,
        claimedAddress,
        recomputedAddress: built.derived.address,
      };
    }
    if (
      typeof obj.unsignedContractDigest !== "string" ||
      obj.unsignedContractDigest.toLowerCase() !== built.digestHex
    ) {
      return {
        ok: false,
        code: "invalid_terms_hash",
        reason: `Claimed unsignedContractDigest does not match recomputed hashFromJSON digest ${built.digestHex}`,
        claimedAddress,
        recomputedAddress: built.derived.address,
      };
    }
    return {
      ok: true,
      derived: built.derived,
      claimedAddress: claimedAddress.toLowerCase(),
      unsignedContractDigest: built.digestHex,
      ...(verifiedPropose && { propose: verifiedPropose }),
    };
  }

  // Case 2: `pls-agent` / `pls-core` `UnsignedContract` or `SignedContract` (`{ version: 0, collateral, document, ... }`)
  if (obj.version === 0 && isSafePlainObject(obj.collateral) && isSafePlainObject(obj.document)) {
    const col = obj.collateral;
    const doc = obj.document;
    const pubkeys = isSafePlainObject(col.pubkeys) ? col.pubkeys : {};
    const clients = Array.isArray(pubkeys.clients) ? pubkeys.clients : [];
    const arbitrators = Array.isArray(pubkeys.arbitrators) ? pubkeys.arbitrators : [];
    const rawNet = String(col.network ?? "");
    const mappedNet =
      rawNet === "bitcoin" || rawNet === "mainnet"
        ? ("bitcoin" as const)
        : rawNet === "bitcoin_signet" || rawNet === "signet" || rawNet === "mutinynet"
          ? ("signet" as const)
          : rawNet === "bitcoin_testnet" || rawNet === "testnet" || rawNet === "testnet4"
            ? ("testnet4" as const)
            : rawNet === "bitcoin_regtest" || rawNet === "regtest"
              ? ("regtest" as const)
              : null;
    if (!mappedNet) {
      return { ok: false, code: "unknown_network", reason: `Unsupported contract network: ${rawNet}` };
    }
    if (col.type !== "taproot-v0" && col.type !== "taproot-csv-v1") {
      return { ok: false, code: "invalid_collateral_type", reason: `Unsupported collateral.type: ${String(col.type)}` };
    }
    if (clients.length !== 2 || arbitrators.length < 1) {
      return { ok: false, code: "invalid_quorum", reason: "Contract must list 2 clients and at least 1 arbitrator" };
    }
    const claimedAddress = typeof col.multisigAddress === "string" ? col.multisigAddress.trim() : "";
    const spec: PlsEscrowSpec = {
      buyerXonly: String(clients[0] ?? ""),
      sellerXonly: String(clients[1] ?? ""),
      arbitrators: arbitrators.map((a) => String(a)),
      quorum: typeof col.arbitratorsQuorum === "number" ? col.arbitratorsQuorum : 1,
      termsHash: String(doc.fileHash ?? ""),
      amountSats: ESCROW_LIMITS.dustSats,
      collateralType: col.type,
      timelockBlocks: col.type === "taproot-csv-v1" ? 144 : 0,
      network: mappedNet,
    };
    let recomputedAddress: string | undefined;
    try {
      recomputedAddress = derivePlsEscrowTaproot(spec).address;
    } catch {
      recomputedAddress = undefined;
    }
    const verified = verifyEscrowAddress(spec, claimedAddress);
    if (!verified.ok) {
      return {
        ok: false,
        code: verified.code,
        reason: verified.reason,
        ...(claimedAddress && { claimedAddress }),
        ...(recomputedAddress && { recomputedAddress }),
      };
    }
    const built = buildPlsUnsignedContract(spec);
    const comm = obj.communication !== undefined ? obj.communication : built.contract.communication;
    if (!isSafePlainObject(comm)) {
      return { ok: false, code: "invalid_frame", reason: "Contract communication must be an object" };
    }
    let rawUnsignedDigest: string;
    try {
      rawUnsignedDigest = plsHashFromJsonHex({ version: 0, collateral: col, communication: comm, document: doc });
    } catch {
      return { ok: false, code: "invalid_frame", reason: "Contract JSON is not canonically hashable" };
    }
    if (rawUnsignedDigest !== built.digestHex) {
      return {
        ok: false,
        code: "invalid_terms_hash",
        reason: `Contract fields digest (${rawUnsignedDigest}) does not match canonical contract (${built.digestHex})`,
        claimedAddress,
        recomputedAddress: built.derived.address,
      };
    }
    return {
      ok: true,
      derived: built.derived,
      claimedAddress: claimedAddress.toLowerCase(),
      unsignedContractDigest: built.digestHex,
    };
  }

  return {
    ok: false,
    code: "invalid_frame",
    reason: "Unrecognized payload: expected a ```pls-escrow block or PLS version-0 contract JSON",
    ...noBlockUnlessAddress(input),
  };
}

/** Normalizes a 64-hex x-only or 66-hex compressed pubkey to lowercase 64-hex x-only, or returns null if invalid. */
export function tryNormalizeStudioXonly(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return normalizeEscrowXonlyPubkey(trimmed);
  } catch {
    return null;
  }
}

/** Deterministic 32-byte test-only secret key from a label so seeded demo listings have real BIP-340 signatures. */
export function demoTestSecretKey(seedLabel: string): Uint8Array {
  return sha256(studioUtf8Encode(`ghostly-pls-studio-testnet-demo-only:${seedLabel}`));
}

let cachedDemoListings: readonly PlsMarketListingFrame[] | null = null;

/**
 * Returns 3 cryptographically signed (`signPlsMarketListing` + `verifyPlsMarketListing`) Signet/Testnet demo listings
 * so the Arbitrator Directory showcases real BIP-340 verification and 1-click arbitrator selection out of the box.
 */
export function getSeededDemoMarketListings(): readonly PlsMarketListingFrame[] {
  if (cachedDemoListings) return cachedDemoListings;
  const k1 = demoTestSecretKey("arb-civic-desk");
  const k2 = demoTestSecretKey("arb-code-audit");
  const k3 = demoTestSecretKey("offer-svg-design");
  try {
    const list: PlsMarketListingFrame[] = [
      signPlsMarketListing(k1, {
        id: "pls-demo-arb-signet-1",
        listingType: "arbitrator",
        title: "Signet Commercial & OTC Desk Arbitrator",
        summary: "24h response SLA on Signet & Mutinynet 2-of-3 Taproot contracts; deterministic WISP 501 hash review.",
        description:
          "Independent Signet/Mutinynet test arbitrator for P2P OTC trades and milestone deliverables. Reviews SHA-256 pinned evidence bundles only; never holds unilateral custody.",
        priceSats: 1_500,
        status: "active",
        createdAt: 1_760_000_100,
      }),
      signPlsMarketListing(k2, {
        id: "pls-demo-arb-agents-2",
        listingType: "arbitrator",
        title: "Autonomous Agent & CI Bounty Arbitrator",
        summary: "Verifies reproducible build digests, test logs, and Git patch hashes for AI agent bounties.",
        description:
          "Specialized Testnet4 & Signet arbitrator for software bounties and agent-to-agent tasks. Evaluates WISP 501/503 deliverable digests against contract termsHash.",
        priceSats: 1_000,
        status: "active",
        createdAt: 1_760_000_200,
      }),
      signPlsMarketListing(k3, {
        id: "pls-demo-offer-ui-3",
        listingType: "offer",
        title: "Responsive UI & Accessibility Audit (Signet Demo)",
        summary: "WCAG 2.2 AA + 320px/RTL review settled over 2-of-3 Taproot escrow on Signet.",
        description:
          "Sample pls-market/1 service offer demonstrating signed marketplace discovery over Ghostly groups without public Nostr relays.",
        priceSats: 45_000,
        status: "active",
        createdAt: 1_760_000_300,
      }),
    ];

    const reduced = reducePlsMarketListings(list, { requireSenderPeer: true });
    cachedDemoListings = reduced;
    return reduced;
  } finally {
    k1.fill(0);
    k2.fill(0);
    k3.fill(0);
  }
}

/** Extracts any ```pls-market fenced blocks from an arbitrary multi-message paste, failing closed on unauthenticated ghostlyPeer claims. */
export function extractPlsMarketBlocksFromText(raw: string): {
  valid: PlsMarketListingFrame[];
  errors: { index: number; code: EscrowErrorCode; reason: string }[];
} {
  const valid: PlsMarketListingFrame[] = [];
  const errors: { index: number; code: EscrowErrorCode; reason: string }[] = [];
  const lines = raw.split("\n");
  let inBlock = false;
  let outerFence: { char: "`" | "~"; len: number } | null = null;
  let buf: string[] = [];
  let blockIndex = 0;

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const fence = matchFenceLine(line);
    if (outerFence) {
      if (fence && fence.char === outerFence.char && fence.len >= outerFence.len && fence.info.trim() === "") {
        outerFence = null;
      }
      continue;
    }
    if (!inBlock) {
      if (!fence) continue;
      if (fence.char === "`" && fence.len === 3 && fence.info.trim() === "pls-market") {
        inBlock = true;
        buf = ["```pls-market"];
      } else {
        outerFence = { char: fence.char, len: fence.len };
      }
      continue;
    }
    buf.push(line);
    if (fence && fence.char === "`" && fence.len >= 3 && fence.info.trim() === "") {
      const candidate = buf.join("\n");
      const parsed = parsePlsMarketBlock(candidate, { requireSenderPeer: true });
      if (parsed.ok) valid.push(parsed.listing);
      else errors.push({ index: blockIndex, code: parsed.code, reason: parsed.reason });
      blockIndex++;
      inBlock = false;
      buf = [];
    }
  }

  if (inBlock) {
    errors.push({ index: blockIndex, code: "invalid_frame", reason: "Unclosed ```pls-market code fence" });
  } else if (blockIndex === 0 && raw.trim() && !raw.trim().startsWith("```") && !raw.trim().startsWith("~~~")) {
    const single = parsePlsMarketBlock(raw.trim(), { requireSenderPeer: true });
    if (single.ok) valid.push(single.listing);
    else errors.push({ index: 0, code: single.code, reason: single.reason });
  }

  return { valid, errors };
}

const EVIDENCE_HASH_CHUNK_BYTES = 1024 * 1024; // 1 MiB

function sanitizeEvidenceName(name: string, index: number): string {
  return (
    name
      .replace(/[/\\]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, ESCROW_LIMITS.maxFileNameChars) || `evidence-${index + 1}.bin`
  );
}

/** Builds a WISP 501/503 content-addressed evidence entry (`EscrowEvidenceWire`) from non-empty local bytes (`1 B .. 100 MiB`). */
export function buildStudioEvidenceFromBytes(name: string, bytes: Uint8Array, index: number): EscrowEvidenceWire {
  if (!(bytes instanceof Uint8Array) || bytes.length <= 0 || bytes.length > MAX_EVIDENCE_FILE_BYTES) {
    throw new PlsEscrowError("invalid_frame", "Evidence file size must be between 1 byte and 100 MiB");
  }
  const digest = sha256HexBytes(bytes);
  return {
    fileId: `ev_${digest.slice(0, 16)}`,
    name: sanitizeEvidenceName(name, index),
    size: bytes.length,
    sha256: digest,
  };
}

/**
 * Hashes a local `File` (`1 B .. 100 MiB`) incrementally in `1 MiB` slices using `sha256.create()` / `.update()`,
 * yielding between chunks so large evidence files never read whole into memory or block the UI thread.
 */
export async function hashFileChunkedEvidence(file: File, index: number): Promise<EscrowEvidenceWire> {
  if (!file || file.size <= 0 || file.size > MAX_EVIDENCE_FILE_BYTES) {
    throw new PlsEscrowError("invalid_frame", "Evidence file size must be between 1 byte and 100 MiB");
  }
  const hasher = sha256.create();
  for (let offset = 0; offset < file.size; offset += EVIDENCE_HASH_CHUNK_BYTES) {
    const end = Math.min(offset + EVIDENCE_HASH_CHUNK_BYTES, file.size);
    const chunkBuf = await file.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(chunkBuf));
    if (end < file.size) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  const digest = bytesToHexLower(hasher.digest());
  return {
    fileId: `ev_${digest.slice(0, 16)}`,
    name: sanitizeEvidenceName(file.name, index),
    size: file.size,
    sha256: digest,
  };
}

/**
 * Builds and validates an `escrow.dispute` wire frame preview from Studio inputs.
 * Signs `by` + `sig` ONLY when an explicit user `signerSecretKey` is supplied; never auto-signs with sample secrets.
 */
export function buildStudioDisputePreview(params: {
  contractId: string;
  openedBy: "buyer" | "seller";
  reason: string;
  evidence: readonly EscrowEvidenceWire[];
  buyerSplitSats?: number;
  sellerSplitSats?: number;
  signerSecretKey?: Uint8Array;
}): { ok: true; frame: StudioDisputeFrame; signerXonly?: string; encoded: string } | { ok: false; code: EscrowErrorCode; reason: string } {
  const requestedSplit: { role: "buyer" | "seller"; sats: number }[] = [];
  if (params.buyerSplitSats !== undefined && params.buyerSplitSats > 0) {
    requestedSplit.push({ role: "buyer", sats: params.buyerSplitSats });
  }
  if (params.sellerSplitSats !== undefined && params.sellerSplitSats > 0) {
    requestedSplit.push({ role: "seller", sats: params.sellerSplitSats });
  }
  const now = Date.now();
  const candidate: EscrowDisputeFrame = {
    t: "escrow",
    v: 1,
    op: "escrow.dispute",
    id: /^esc_[a-z0-9]{8,48}$/.test(params.contractId) ? params.contractId : "esc_studio00000001",
    ts: now,
    openedBy: params.openedBy,
    reason: params.reason.trim(),
    ...(requestedSplit.length > 0 && { requestedSplit }),
    evidence: [...params.evidence],
  };
  let encodedRaw: string;
  try {
    encodedRaw = encodeEscrowFrame(candidate);
  } catch (err) {
    return { ok: false, code: "invalid_frame", reason: err instanceof Error ? err.message : "Frame too large" };
  }
  const checked = parseEscrowFrame(encodedRaw, now);
  if (!checked.ok || checked.frame.op !== "escrow.dispute") {
    return { ok: false, code: checked.ok ? "invalid_frame" : checked.code, reason: checked.ok ? "Invalid dispute frame" : checked.reason };
  }

  if (params.signerSecretKey) {
    const { xonly: signerXonly, sig } = signStudioDispute(params.signerSecretKey, {
      id: checked.frame.id,
      ts: checked.frame.ts,
      openedBy: checked.frame.openedBy,
      reason: checked.frame.reason,
      evidence: checked.frame.evidence,
    });
    const signedFrame: StudioDisputeFrame = {
      ...checked.frame,
      by: checked.frame.openedBy,
      sig,
    };
    return {
      ok: true,
      frame: signedFrame,
      signerXonly,
      encoded: JSON.stringify(signedFrame, null, 2),
    };
  }

  return {
    ok: true,
    frame: checked.frame,
    encoded: JSON.stringify(checked.frame, null, 2),
  };
}
