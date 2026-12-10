import type { EscrowRole, EscrowState } from "@ghostly/core/plsEscrow";
import type { EscrowCard as EscrowCardModel } from "@ghostly/core/statusCards";
import type { EscrowSummaryView } from "@ghostly/browser/engine/escrowOps";
import { escrowExplorerTxUrl } from "@ghostly/browser/engine/escrowEsplora";
import { escrowCardTranslatorFor, type EscrowCardTranslate } from "./i18n";

const defaultEscrowTranslate = escrowCardTranslatorFor("en");

const FUNDED_AT_STAKE_STATES: ReadonlySet<EscrowState> = new Set([
  "disputed",
  "settling",
  "funded_confirmed",
  "funded_mempool",
]);

/**
 * Anti-griefing priority tier for `ActiveEscrowBar` (lower tier number = higher priority):
 * - Tier 0: Funded / at-stake active states (`disputed`, `settling`, `funded_confirmed`, `funded_mempool`) where `myRole` is bound.
 * - Tier 1: Other funded / at-stake active states in this chat/group.
 * - Tier 2: Unfunded `joined` / `proposed` contracts where `myRole` is bound.
 * - Tier 3: Unbound open `joined` / `proposed` contracts (`myRole === undefined`).
 * - Tier 4: `settled` contracts with an un-swept fallback payout (`canSweepFallbackPayout`).
 * - Tier 5: Other `settled` contracts (`Settled ✓`).
 * - Tier 6: `cancelled` contracts.
 */
export function escrowPriorityTier(item: EscrowSummaryView): number {
  if (FUNDED_AT_STAKE_STATES.has(item.state)) {
    return item.myRole !== undefined ? 0 : 1;
  }
  if (item.state === "joined" || item.state === "proposed") {
    return item.myRole !== undefined ? 2 : 3;
  }
  if (item.state === "settled") {
    return item.canSweepFallbackPayout ? 4 : 5;
  }
  return 6;
}

export interface FeaturedEscrowSelection {
  featured: EscrowSummaryView | undefined;
  selectable: EscrowSummaryView[];
  selectedIndex: number;
}

/**
 * Selects the featured escrow and switcher list for `ActiveEscrowBar` in `linkId`,
 * ranking funded/my-role escrows ahead of unbound proposals so a dummy 546-sat proposal
 * can never eclipse an active funded or disputed contract.
 */
export function pickFeaturedEscrow(
  escrows: readonly EscrowSummaryView[] | undefined,
  linkId: string,
  selectedEscrowId?: string,
): FeaturedEscrowSelection {
  if (!escrows || escrows.length === 0) {
    return {
      featured: undefined,
      selectable: [],
      selectedIndex: 0,
    };
  }
  const inScope = escrows
    .filter((item) => item.linkId === linkId)
    .sort(
      (a, b) =>
        escrowPriorityTier(a) - escrowPriorityTier(b) ||
        b.updatedAt - a.updatedAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  if (inScope.length === 0) {
    return {
      featured: undefined,
      selectable: [],
      selectedIndex: 0,
    };
  }
  const nonCancelled = inScope.filter((item) => item.state !== "cancelled");
  const selectable = nonCancelled.length > 0 ? nonCancelled : inScope;

  if (selectedEscrowId) {
    const idx = selectable.findIndex((item) => item.id === selectedEscrowId);
    if (idx >= 0) {
      return {
        featured: selectable[idx],
        selectable,
        selectedIndex: idx,
      };
    }
  }
  return {
    featured: selectable[0],
    selectable,
    selectedIndex: 0,
  };
}

export function summaryToEscrowCard(
  summary: EscrowSummaryView,
  e: EscrowCardTranslate = defaultEscrowTranslate,
): EscrowCardModel & { addressMismatch?: boolean; addressMismatchReason?: string } {
  const links: { url: string; label: string }[] = [];
  if (summary.fundingTxid) {
    const fundUrl = escrowExplorerTxUrl(summary.network, summary.fundingTxid, summary.esploraUrl);
    if (fundUrl) links.push({ url: fundUrl, label: e("card.fundingTx") });
  }
  if (summary.settlementTxid) {
    const settleUrl = escrowExplorerTxUrl(summary.network, summary.settlementTxid, summary.esploraUrl);
    if (settleUrl) links.push({ url: settleUrl, label: e("card.settlementTx") });
  }
  const safeAddress =
    !summary.addressMismatch &&
    summary.state !== "proposed" &&
    summary.recomputedAddress
      ? summary.recomputedAddress
      : undefined;

  const slotLabel = (
    slot: NonNullable<EscrowSummaryView["roleSlots"]>[EscrowRole] | undefined,
    role: EscrowRole,
  ): string => {
    if (!slot) return role === "buyer" ? e("roles.buyer") : e("roles.open");
    if (slot.open) return e("roles.open");
    if (slot.isMe) return slot.label || e("roles.me");
    return slot.label || e(`roles.${role}`);
  };

  return {
    kind: "escrow",
    id: summary.id,
    title: summary.title,
    state: summary.state,
    network: summary.network,
    collateralType: summary.collateralType,
    amountSats: summary.amountSats,
    ...(summary.sellerBondSats > 0 && { sellerBondSats: summary.sellerBondSats }),
    termsHash: summary.termsHash,
    ...(safeAddress && { address: safeAddress }),
    roles: {
      buyer: {
        label: slotLabel(summary.roleSlots?.buyer, "buyer"),
        signed: Boolean(summary.roleSlots?.buyer.signed),
      },
      seller: {
        label: slotLabel(summary.roleSlots?.seller, "seller"),
        signed: Boolean(summary.roleSlots?.seller.signed),
      },
      arbitrator: {
        label: slotLabel(summary.roleSlots?.arbitrator, "arbitrator"),
        signed: Boolean(summary.roleSlots?.arbitrator.signed),
      },
    },
    ...(summary.fundingTxid && { fundingTxid: summary.fundingTxid }),
    ...(summary.fundingVout !== undefined && { fundingVout: summary.fundingVout }),
    confirmations: summary.confirmations,
    minConfirmations: summary.minConfirmations,
    ...(summary.timelockBlocks > 0 && { timelockBlocks: summary.timelockBlocks }),
    ...(summary.settlementTxid && { settlementTxid: summary.settlementTxid }),
    updatedAt: summary.updatedAt,
    ...(links.length > 0 && { links }),
    ...(summary.addressMismatch && { addressMismatch: true }),
    ...(summary.addressMismatchReason && {
      addressMismatchReason: summary.addressMismatchReason,
    }),
  };
}
