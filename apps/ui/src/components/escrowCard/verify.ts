import { bytesToHex } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  ESCROW_MAINNET_ENABLED,
  PlsEscrowError,
  decodeEscrowPsbt,
  derivePlsEscrowTaproot,
  normalizeEscrowXonlyPubkey,
  validateEscrowPayoutAddress,
  verifyEscrowAddress,
  type EscrowCollateralType,
  type EscrowCosignFrame,
  type EscrowNetwork,
  type EscrowRole,
  type EscrowState,
} from "@ghostly/core/plsEscrow";
import type { EscrowCard } from "@ghostly/core/statusCards";
import { formatAmount } from "../../lib/amount";
import type { Language } from "../../lib/settings";

export const MAX_ESCROW_EVIDENCE_BYTES = 100 * 1024 * 1024;

export interface EscrowRoleKeysInput {
  buyerXonly?: string;
  sellerXonly?: string;
  arbitratorXonly?: string;
  buyerPayoutAddress?: string;
  sellerPayoutAddress?: string;
  arbitratorPayoutAddress?: string;
}

export interface ExpectedEscrowContractParams {
  network: EscrowNetwork;
  collateralType: EscrowCollateralType;
  amountSats: number;
  sellerBondSats: number;
  timelockBlocks: number;
  termsHash: string;
}

export interface EscrowSecurityInput {
  card: EscrowCard & { addressMismatch?: boolean; addressMismatchReason?: string };
  effectiveState?: EscrowState;
  roleKeys?: EscrowRoleKeysInput;
  /** True only while the initial `escrowStatus` RPC for a scoped card is still in flight. */
  keysPending?: boolean;
  /** Authenticated protocol parameters from engine state/view to detect tampered peer card metadata. */
  expectedContract?: ExpectedEscrowContractParams;
  engineRecomputedAddress?: string;
  engineAddressMismatch?: boolean;
  engineAddressMismatchReason?: string;
  /** True when per-profile Mainnet (Beta) is enabled (or when recovering an already-funded Mainnet contract). */
  allowMainnet?: boolean;
}

export interface EscrowSecurityEvaluation {
  blocked: boolean;
  code?: string;
  reason?: string;
  derivedAddress?: string;
  verified: boolean;
  hasAllRoleKeys: boolean;
}

const FUNDED_OR_LATER: ReadonlySet<EscrowState> = new Set(["funded_mempool", "funded_confirmed", "settling", "disputed", "settled"]);

/**
 * Whether an escrow is past what Mainnet (Beta) holds back, joining and funding: funded or later, or cancelled. A
 * Mainnet one is then checked and shown with the Beta off too, and its card and bar ask for nothing.
 */
export function pastMainnetOptIn(state: EscrowState): boolean {
  return FUNDED_OR_LATER.has(state) || state === "cancelled";
}

function looksLikeMainnetAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const trimmed = addr.trim();
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("bc1") ||
    trimmed.startsWith("1") ||
    trimmed.startsWith("3")
  );
}

/**
 * Independently recomputes the WISP 208 2-of-3 Taproot script-tree address in the UI
 * and fails closed whenever Mainnet (`bc1...` / `mainnet`), parameter tampering, `< 3` bound keys,
 * or any Taproot address discrepancy is detected.
 */
export function evaluateEscrowCardSecurity(input: EscrowSecurityInput): EscrowSecurityEvaluation {
  const {
    roleKeys,
    keysPending,
    expectedContract,
    engineRecomputedAddress,
    engineAddressMismatch,
    engineAddressMismatchReason,
  } = input;
  const effectiveState = input.effectiveState ?? input.card.state;
  // Once the engine has the coins at the address it derives itself, every action spends from that address: the card,
  // which its sender can edit at will, no longer decides. Its address, terms and mismatch claim give way to the engine's.
  const card =
    engineRecomputedAddress && expectedContract && input.effectiveState && FUNDED_OR_LATER.has(input.effectiveState)
      ? {
          ...input.card,
          ...expectedContract,
          address: engineRecomputedAddress,
          addressMismatch: undefined,
          addressMismatchReason: undefined,
        }
      : input.card;
  const buyerXonly = roleKeys?.buyerXonly?.trim();
  const sellerXonly = roleKeys?.sellerXonly?.trim();
  const arbitratorXonly = roleKeys?.arbitratorXonly?.trim();
  const hasAllRoleKeys = Boolean(buyerXonly && sellerXonly && arbitratorXonly);

  const allowMainnet = Boolean(input.allowMainnet || ESCROW_MAINNET_ENABLED);
  const rawNetwork = String(card.network ?? "").trim().toLowerCase();
  if (rawNetwork === "mainnet" || rawNetwork === "bitcoin_mainnet") {
    return {
      blocked: true,
      code: allowMainnet ? "unknown_network" : "mainnet_disabled",
      reason: allowMainnet
        ? `Non-canonical Mainnet network identifier (${rawNetwork}); expected "bitcoin".`
        : "Mainnet Protected Payments (Beta) are disabled in Settings.",
      verified: false,
      hasAllRoleKeys,
    };
  }

  const isMainnetContract =
    rawNetwork === "bitcoin" || expectedContract?.network === "bitcoin";
  const cryptoAllowMainnet =
    rawNetwork === "bitcoin" &&
    (!expectedContract || expectedContract.network === "bitcoin");

  const candidateAddresses = [
    card.address,
    engineRecomputedAddress,
    roleKeys?.buyerPayoutAddress,
    roleKeys?.sellerPayoutAddress,
    roleKeys?.arbitratorPayoutAddress,
  ];
  for (const addr of candidateAddresses) {
    if (!isMainnetContract && looksLikeMainnetAddress(addr)) {
      return {
        blocked: true,
        code: allowMainnet ? "network_mismatch" : "mainnet_disabled",
        reason: allowMainnet
          ? "Mainnet Bitcoin addresses (bc1/1/3) cannot be used on a test-network contract."
          : "Mainnet Bitcoin addresses (bc1/1/3) are disabled by policy.",
        verified: false,
        hasAllRoleKeys,
      };
    }
  }
  if (cryptoAllowMainnet) {
    const rolePayouts = [
      roleKeys?.buyerPayoutAddress,
      roleKeys?.sellerPayoutAddress,
      roleKeys?.arbitratorPayoutAddress,
    ];
    for (const addr of rolePayouts) {
      if (!addr) continue;
      const check = validateEscrowPayoutAddress(addr, "bitcoin", { allowMainnet: true });
      if (!check.ok) {
        return {
          blocked: true,
          code: check.code,
          reason: check.reason,
          verified: false,
          hasAllRoleKeys,
        };
      }
    }
  }

  if (expectedContract) {
    const cardCollateralType = card.collateralType ?? "taproot-v0";
    const cardSellerBond = card.sellerBondSats ?? 0;
    const cardTimelock = card.timelockBlocks ?? 0;
    const cardTermsHash = card.termsHash.trim().toLowerCase();
    const expectedTermsHash = expectedContract.termsHash.trim().toLowerCase();
    if (
      card.network !== expectedContract.network ||
      cardCollateralType !== expectedContract.collateralType ||
      card.amountSats !== expectedContract.amountSats ||
      cardSellerBond !== expectedContract.sellerBondSats ||
      cardTimelock !== expectedContract.timelockBlocks ||
      cardTermsHash !== expectedTermsHash
    ) {
      return {
        blocked: true,
        code: "address_mismatch",
        reason: "Card contract parameters do not match authenticated protocol state.",
        verified: false,
        hasAllRoleKeys,
      };
    }
  }

  let derivedAddress: string | undefined;
  if (hasAllRoleKeys) {
    const spec = {
      buyerXonly: buyerXonly!,
      sellerXonly: sellerXonly!,
      arbitratorXonly: arbitratorXonly!,
      quorum: 1,
      termsHash: expectedContract?.termsHash ?? card.termsHash,
      amountSats: expectedContract?.amountSats ?? card.amountSats,
      sellerBondSats: expectedContract?.sellerBondSats ?? card.sellerBondSats ?? 0,
      timelockBlocks: expectedContract?.timelockBlocks ?? card.timelockBlocks ?? 0,
      collateralType: (expectedContract?.collateralType ?? card.collateralType ?? "taproot-v0") as EscrowCollateralType,
      network: (expectedContract?.network ?? card.network) as EscrowNetwork,
    };

    try {
      const derived = derivePlsEscrowTaproot(spec, {
        allowMainnet: cryptoAllowMainnet || allowMainnet,
      });
      derivedAddress = derived.address;
    } catch (err) {
      return {
        blocked: true,
        code: err instanceof PlsEscrowError ? err.code : "invalid_address",
        reason: err instanceof Error ? err.message : "Invalid 2-of-3 Taproot escrow parameters.",
        verified: false,
        hasAllRoleKeys: true,
      };
    }

    if (card.address !== undefined) {
      const verified = verifyEscrowAddress(spec, card.address, {
        allowMainnet: cryptoAllowMainnet || allowMainnet,
      });
      if (!verified.ok || card.address.trim().toLowerCase() !== derivedAddress.toLowerCase()) {
        return {
          blocked: true,
          code: !verified.ok ? verified.code : "address_mismatch",
          reason: !verified.ok
            ? verified.reason
            : `Card address ${card.address} does not match recomputed Taproot address ${derivedAddress}.`,
          derivedAddress,
          verified: false,
          hasAllRoleKeys: true,
        };
      }
    }

    if (
      engineRecomputedAddress !== undefined &&
      engineRecomputedAddress.trim().toLowerCase() !== derivedAddress.toLowerCase()
    ) {
      return {
        blocked: true,
        code: "address_mismatch",
        reason: `Engine address ${engineRecomputedAddress} does not match UI recomputed Taproot address ${derivedAddress}.`,
        derivedAddress,
        verified: false,
        hasAllRoleKeys: true,
      };
    }
  }

  if (card.addressMismatch || engineAddressMismatch) {
    return {
      blocked: true,
      code: "address_mismatch",
      reason:
        card.addressMismatchReason ??
        engineAddressMismatchReason ??
        "Independent Taproot script-tree verification failed.",
      derivedAddress,
      verified: false,
      hasAllRoleKeys,
    };
  }

  if (effectiveState === "proposed" && card.address) {
    return {
      blocked: true,
      code: "address_mismatch",
      reason: "Card published a Taproot funding address before all 3 participant keys were bound.",
      derivedAddress,
      verified: false,
      hasAllRoleKeys,
    };
  }

  if (!hasAllRoleKeys && card.address !== undefined) {
    const check = validateEscrowPayoutAddress(card.address, card.network, {
      allowMainnet: cryptoAllowMainnet || allowMainnet,
    });
    const lower = card.address.trim().toLowerCase();
    const expectedPrefix =
      card.network === "bitcoin" ? "bc1p" : card.network === "regtest" ? "bcrt1p" : "tb1p";
    if (!check.ok || !lower.startsWith(expectedPrefix)) {
      return {
        blocked: true,
        code: !check.ok ? check.code : "invalid_address",
        reason: !check.ok ? check.reason : `Expected witness v1 Taproot address (${expectedPrefix}...).`,
        verified: false,
        hasAllRoleKeys: false,
      };
    }
  }

  if (
    !hasAllRoleKeys &&
    !keysPending &&
    (card.address !== undefined || (effectiveState !== "proposed" && effectiveState !== "cancelled"))
  ) {
    return {
      blocked: true,
      code: "address_mismatch",
      reason:
        "Cannot verify Taproot escrow address: fewer than 3 participant x-only public keys are bound.",
      verified: false,
      hasAllRoleKeys: false,
    };
  }

  if (isMainnetContract && !allowMainnet) {
    return {
      blocked: true,
      code: "mainnet_disabled",
      reason: "Mainnet Protected Payments (Beta) are disabled in Settings.",
      derivedAddress,
      verified: false,
      hasAllRoleKeys,
    };
  }

  return {
    blocked: false,
    derivedAddress,
    verified: Boolean(hasAllRoleKeys && derivedAddress && effectiveState !== "proposed"),
    hasAllRoleKeys,
  };
}

export interface ProposalCosignInspection {
  hasProposal: boolean;
  canCosign: boolean;
  alreadySignedByMe: boolean;
  cosignMethod: "escrowRelease" | "escrowRefund";
  existingSigners: string[];
}

export function inspectActiveProposal(
  proposal: EscrowCosignFrame | undefined,
  myRole: EscrowRole | undefined,
  myXonly: string | undefined,
  myPayoutAddress?: string,
): ProposalCosignInspection {
  if (!proposal) {
    return {
      hasProposal: false,
      canCosign: false,
      alreadySignedByMe: false,
      cosignMethod: "escrowRelease",
      existingSigners: [],
    };
  }

  const cosignMethod: "escrowRelease" | "escrowRefund" =
    proposal.intent === "refund" || (proposal.intent === "dispute_award" && myRole === "buyer")
      ? "escrowRefund"
      : "escrowRelease";

  let normMine: string | undefined;
  if (myXonly) {
    try {
      normMine = normalizeEscrowXonlyPubkey(myXonly);
    } catch {
      normMine = undefined;
    }
  }

  const normMyPayout = myPayoutAddress?.trim().toLowerCase();
  const awardPaysMe =
    proposal.intent !== "dispute_award" ||
    !normMyPayout ||
    proposal.outputs.some(
      (out) => out.sats > 0 && out.address.trim().toLowerCase() === normMyPayout,
    );

  const signers = new Set<string>();
  let canCosign = false;
  let alreadySignedByMe = false;

  for (const meta of proposal.psbtsMetadata) {
    let leafKeys: string[];
    try {
      leafKeys = meta.pubkeys.map((pk) => normalizeEscrowXonlyPubkey(pk));
    } catch {
      continue;
    }

    const metaSigners = new Set<string>();
    const dec = decodeEscrowPsbt(meta.psbtHex);
    if (dec.ok) {
      for (const inp of dec.psbt.inputs) {
        for (const sig of inp.tapScriptSigs) {
          metaSigners.add(sig.pubkeyXonly.toLowerCase());
          signers.add(sig.pubkeyXonly.toLowerCase());
        }
      }
    }

    if (normMine && leafKeys.includes(normMine)) {
      if (metaSigners.has(normMine)) {
        alreadySignedByMe = true;
      } else if ((myRole === "buyer" || myRole === "seller") && awardPaysMe) {
        if (!dec.ok || metaSigners.size > 0) {
          canCosign = true;
        }
      }
    }
  }

  if (alreadySignedByMe) {
    canCosign = false;
  }

  return {
    hasProposal: true,
    canCosign,
    alreadySignedByMe,
    cosignMethod,
    existingSigners: [...signers],
  };
}

export function selectActionableProposal(
  candidates: readonly (EscrowCosignFrame | undefined)[],
  myRole: EscrowRole | undefined,
  myXonly: string | undefined,
  myPayoutAddress?: string,
): { proposal?: EscrowCosignFrame; info: ProposalCosignInspection } {
  const seen = new Set<string>();
  const unique: { proposal: EscrowCosignFrame; info: ProposalCosignInspection }[] = [];
  for (const cand of candidates) {
    if (!cand || seen.has(cand.proposalId)) continue;
    seen.add(cand.proposalId);
    unique.push({
      proposal: cand,
      info: inspectActiveProposal(cand, myRole, myXonly, myPayoutAddress),
    });
  }
  const picked =
    unique.find((u) => u.info.canCosign) ??
    unique.find((u) => u.info.alreadySignedByMe) ??
    unique[0];
  if (!picked) {
    return {
      proposal: undefined,
      info: inspectActiveProposal(undefined, myRole, myXonly, myPayoutAddress),
    };
  }
  return picked;
}

const UTF8_ENC = new TextEncoder();

export function computeBytesSha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

export function computeTextSha256Hex(text: string): string {
  return computeBytesSha256Hex(UTF8_ENC.encode(text));
}

export function sanitizeEvidenceFileName(rawName: string): string {
  const cleaned = rawName.replace(/[/\\]+/g, "_").replace(/\s+/g, " ").trim();
  return (cleaned || "evidence.bin").slice(0, 200);
}

/** Sats as the rest of the app writes amounts (`formatAmount`: Latin digits, the app's language tag). */
export function formatEscrowSats(sats: number, language: Language): string {
  return formatAmount(sats, language);
}

export function shortenMiddle(value: string, head = 10, tail = 8): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

export function safeHttpsUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" || u.username || u.password) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

export function networkFaucetUrl(network: EscrowNetwork): string | undefined {
  switch (network) {
    case "mutinynet":
      return "https://faucet.mutinynet.com";
    case "signet":
      return "https://signetfaucet.com";
    case "testnet4":
      return "https://mempool.space/testnet4/faucet";
    case "testnet":
      return "https://coinfaucet.eu/en/btc-testnet/";
    case "bitcoin":
    case "regtest":
      return undefined;
  }
}
