/* eslint-disable-next-line @typescript-eslint/triple-slash-reference */
/// <reference path="./plsEscrowLazy.d.ts" />
import { sha256 } from "@noble/hashes/sha2.js";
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
  propose?: EscrowProposeFrame;
}

const STUDIO_KNOWN_BUYER_SEEDS = ["studio-default-buyer", "studio-sample-buyer"] as const;

/** Resolves a Studio test-only secret key when `buyerXonly` matches one of Studio's generated sample buyer keys. */
export function resolveStudioDemoSecretKeyForXonly(buyerXonly: string): Uint8Array | undefined {
  const lower = buyerXonly.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(lower)) return undefined;
  for (const label of STUDIO_KNOWN_BUYER_SEEDS) {
    const sk = demoTestSecretKey(label);
    if (escrowXonlyPubkeyFromSecret(sk) === lower) return sk;
  }
  return undefined;
}

/**
 * Formats a verified 2-of-3 Taproot contract proposal and its derived `tb1p...` lockbox address
 * into a deterministic fenced ```` ```pls-escrow ```` block suitable for sharing in Ghostly chats or groups.
 * When a proposer secret key matching `buyerXonly` is available, embeds a BIP-340 `roleBindSig`-authenticated,
 * proposer-slot-isolated `escrow.propose` wire frame validated by `parseEscrowFrame`.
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

  const proposerSk = params.proposerSecretKey ?? resolveStudioDemoSecretKeyForXonly(built.derived.buyerXonly);
  let verifiedPropose: EscrowProposeFrame | undefined;
  if (proposerSk && escrowXonlyPubkeyFromSecret(proposerSk) === built.derived.buyerXonly) {
    const buyerPeer =
      params.buyerPeer && /^[A-Za-z0-9_.:-]{1,128}$/.test(params.buyerPeer)
        ? params.buyerPeer
        : `buyer_${built.derived.buyerXonly.slice(0, 16)}`;
    const { roleBindSig } = signEscrowRoleBind(proposerSk, {
      contractId: id,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: built.derived.termsHash,
    });
    const rawPropose: EscrowProposeFrame = {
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
        },
        seller: {
          peer: `seller_${built.derived.sellerXonly.slice(0, 16)}`,
        },
        arbitrator: {
          peer: `arb_${built.derived.arbitrators[0]!.slice(0, 16)}`,
          ...(params.arbitratorFeeSats !== undefined && params.arbitratorFeeSats >= 0 && { feeSats: params.arbitratorFeeSats }),
        },
      },
    };
    const checked = parseEscrowFrame(encodeEscrowFrame(rawPropose), Math.max(ts, Date.now()));
    if (!checked.ok || checked.frame.op !== "escrow.propose") {
      throw new PlsEscrowError(checked.ok ? "invalid_frame" : checked.code, checked.ok ? "Unexpected op" : checked.reason);
    }
    verifiedPropose = checked.frame;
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

export type ParsePlsEscrowBlockResult =
  | {
      ok: true;
      derived: PlsEscrowTaprootTree;
      claimedAddress: string;
      unsignedContractDigest: string;
      propose?: EscrowProposeFrame;
    }
  | {
      ok: false;
      code: EscrowErrorCode;
      reason: string;
      claimedAddress?: string;
      recomputedAddress?: string;
    };

/**
 * Independently parses and verifies a ```` ```pls-escrow ```` fenced block or raw JSON (`pls-escrow/1` envelope or
 * `pls-agent` `UnsignedContract`/`SignedContract`), recomputing the Taproot script tree from scratch and failing closed
 * on Mainnet (`bc1...` / `"bitcoin"` / `"mainnet"`), tampered `address`, or tampered `unsignedContractDigest`.
 */
export function parsePlsEscrowBlock(input: string): ParsePlsEscrowBlockResult {
  if (typeof input !== "string" || studioUtf8Encode(input).length > ESCROW_LIMITS.maxFrameBytes) {
    return { ok: false, code: "invalid_frame", reason: "Input is empty or exceeds 32 KiB limit" };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, code: "invalid_frame", reason: "Paste a pls-escrow block or contract JSON to verify" };
  }

  const fence = extractSingleFence(trimmed, PLS_ESCROW_FENCE);
  if (fence.unclosed) {
    return { ok: false, code: "invalid_frame", reason: "Unclosed ```pls-escrow code fence" };
  }
  if (fence.multiple) {
    return { ok: false, code: "invalid_frame", reason: "Multiple ```pls-escrow blocks in a single input are rejected" };
  }

  const jsonBody = fence.found ? fence.body!.trim() : trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBody);
  } catch {
    return { ok: false, code: "invalid_frame", reason: "Input is not valid JSON or a valid ```pls-escrow block" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, code: "invalid_frame", reason: "Escrow payload must be a JSON object" };
  }
  const obj = parsed as Record<string, unknown>;

  // Case 1: `pls-escrow/1` Studio envelope (`{ kind: "pls-escrow/1", address, unsignedContractDigest, spec, contract, propose? }`)
  if (obj.kind === PLS_ESCROW_KIND) {
    let verifiedPropose: EscrowProposeFrame | undefined;
    if (obj.propose !== undefined) {
      if (typeof obj.propose !== "object" || obj.propose === null) {
        return { ok: false, code: "invalid_frame", reason: "Invalid propose object inside pls-escrow/1 block" };
      }
      const rawPropose = obj.propose as Record<string, unknown>;
      const frameCheck = parseEscrowFrame(
        rawPropose,
        Math.max(Date.now(), typeof rawPropose.ts === "number" ? rawPropose.ts : 0),
      );
      if (!frameCheck.ok) {
        return { ok: false, code: frameCheck.code, reason: frameCheck.reason };
      }
      if (frameCheck.frame.op !== "escrow.propose") {
        return { ok: false, code: "invalid_frame", reason: "Expected escrow.propose inside pls-escrow/1 block" };
      }
      verifiedPropose = frameCheck.frame;
    }

    if (typeof obj.contract !== "object" || obj.contract === null || typeof obj.spec !== "object" || obj.spec === null) {
      return { ok: false, code: "invalid_frame", reason: "pls-escrow/1 block requires contract and spec objects" };
    }
    const rawContract = obj.contract as Record<string, unknown>;
    const rawSpec = obj.spec as Record<string, unknown>;
    const col = (rawContract.collateral ?? {}) as Record<string, unknown>;
    const doc = (rawContract.document ?? {}) as Record<string, unknown>;
    const pubkeys = (col.pubkeys ?? {}) as Record<string, unknown>;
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
    for (const addrKey of ["buyerPayoutAddress", "sellerPayoutAddress", "arbitratorPayoutAddress"] as const) {
      if (typeof rawSpec[addrKey] === "string") {
        const chk = validateStudioPayoutInput(rawSpec[addrKey] as string, network);
        if (!chk.ok) return { ok: false, code: chk.code, reason: chk.reason };
      }
    }

    const buyerXonly = String(clients[0] ?? "");
    const sellerXonly = String(clients[1] ?? "");
    const arbitratorXonly = String(arbitrators[0] ?? "");
    const termsHash = String(rawSpec.termsHash ?? doc.fileHash ?? "");
    const collateralType: EscrowCollateralType =
      rawSpec.collateralType === "taproot-csv-v1" ? "taproot-csv-v1" : "taproot-v0";
    const amountSats = typeof rawSpec.amountSats === "number" ? rawSpec.amountSats : NaN;
    const sellerBondSats = typeof rawSpec.sellerBondSats === "number" ? rawSpec.sellerBondSats : 0;
    const timelockBlocks = typeof rawSpec.timelockBlocks === "number" ? rawSpec.timelockBlocks : 0;

    if (verifiedPropose) {
      if (
        (verifiedPropose.roles.buyer.xonly && verifiedPropose.roles.buyer.xonly !== buyerXonly.toLowerCase()) ||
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
    if (
      typeof obj.unsignedContractDigest === "string" &&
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
  if (obj.version === 0 && typeof obj.collateral === "object" && obj.collateral !== null && typeof obj.document === "object" && obj.document !== null) {
    const col = obj.collateral as Record<string, unknown>;
    const doc = obj.document as Record<string, unknown>;
    const pubkeys = (col.pubkeys ?? {}) as Record<string, unknown>;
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
      collateralType: col.type === "taproot-csv-v1" ? "taproot-csv-v1" : "taproot-v0",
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
  };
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

  const reduced = reducePlsMarketListings(list);
  cachedDemoListings = reduced;
  return reduced;
}

/** Extracts any ```pls-market fenced blocks from an arbitrary multi-message paste or chat log. */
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
      const parsed = parsePlsMarketBlock(candidate);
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
    const single = parsePlsMarketBlock(raw.trim());
    if (single.ok) valid.push(single.listing);
    else errors.push({ index: 0, code: single.code, reason: single.reason });
  }

  return { valid, errors };
}

/** Builds a WISP 501/503 content-addressed evidence entry (`EscrowEvidenceWire`) from local bytes with zero upload. */
export function buildStudioEvidenceFromBytes(name: string, bytes: Uint8Array, index: number): EscrowEvidenceWire {
  const safeBytes = bytes.length > 0 ? bytes : studioUtf8Encode(" ");
  const digest = sha256HexBytes(safeBytes);
  const cleanName =
    name
      .replace(/[/\\]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, ESCROW_LIMITS.maxFileNameChars) || `evidence-${index + 1}.bin`;
  return {
    fileId: `ev_${digest.slice(0, 16)}`,
    name: cleanName,
    size: safeBytes.length,
    sha256: digest,
  };
}

/** Builds and validates an `escrow.dispute` wire frame preview from Studio inputs. */
export function buildStudioDisputePreview(params: {
  contractId: string;
  openedBy: "buyer" | "seller";
  reason: string;
  evidence: readonly EscrowEvidenceWire[];
  buyerSplitSats?: number;
  sellerSplitSats?: number;
}): { ok: true; frame: EscrowDisputeFrame; encoded: string } | { ok: false; code: EscrowErrorCode; reason: string } {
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
  return {
    ok: true,
    frame: checked.frame,
    encoded: JSON.stringify(checked.frame, null, 2),
  };
}
