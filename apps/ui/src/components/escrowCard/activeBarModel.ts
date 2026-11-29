import type { EscrowState } from "@ghostly/core/plsEscrow";
import type { EscrowCard as EscrowCardModel } from "@ghostly/core/statusCards";
import type { EscrowSummaryView } from "@ghostly/browser/engine/escrowOps";
import { escrowExplorerTxUrl } from "@ghostly/browser/engine/escrowEsplora";

const ACTIVE_STATES: ReadonlySet<EscrowState> = new Set([
  "proposed",
  "joined",
  "funded_mempool",
  "funded_confirmed",
  "settling",
  "disputed",
]);

/**
 * Selects the single escrow to feature in `ActiveEscrowBar` for `linkId`:
 * 1. Newest active contract (`proposed`, `joined`, `funded_mempool`, `funded_confirmed`, `settling`, `disputed`),
 *    ignoring older `cancelled` or `settled` contracts.
 * 2. Otherwise the newest `settled` contract (`Settled ✓`).
 * 3. Otherwise the newest `cancelled` contract.
 */
export function pickFeaturedEscrow(
  escrows: readonly EscrowSummaryView[] | undefined,
  linkId: string,
): { featured: EscrowSummaryView | undefined; activeCount: number } {
  if (!escrows || escrows.length === 0) {
    return { featured: undefined, activeCount: 0 };
  }
  const inScope = escrows
    .filter((item) => item.linkId === linkId)
    .sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  if (inScope.length === 0) {
    return { featured: undefined, activeCount: 0 };
  }
  const active = inScope.filter((item) => ACTIVE_STATES.has(item.state));
  if (active.length > 0) {
    return { featured: active[0], activeCount: active.length };
  }
  const settled = inScope.find((item) => item.state === "settled");
  if (settled) {
    return { featured: settled, activeCount: 0 };
  }
  return { featured: inScope[0], activeCount: 0 };
}

export function summaryToEscrowCard(
  summary: EscrowSummaryView,
): EscrowCardModel & { addressMismatch?: boolean; addressMismatchReason?: string } {
  const links: { url: string; label: string }[] = [];
  if (summary.fundingTxid) {
    const fundUrl = escrowExplorerTxUrl(summary.network, summary.fundingTxid);
    if (fundUrl) links.push({ url: fundUrl, label: "Funding TX" });
  }
  if (summary.settlementTxid) {
    const settleUrl = escrowExplorerTxUrl(summary.network, summary.settlementTxid);
    if (settleUrl) links.push({ url: settleUrl, label: "Settlement TX" });
  }
  const safeAddress =
    !summary.addressMismatch &&
    summary.state !== "proposed" &&
    summary.recomputedAddress
      ? summary.recomputedAddress
      : undefined;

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
        label: summary.roleSlots?.buyer.label ?? "Buyer",
        signed: Boolean(summary.roleSlots?.buyer.signed),
      },
      seller: {
        label: summary.roleSlots?.seller.label ?? "Open",
        signed: Boolean(summary.roleSlots?.seller.signed),
      },
      arbitrator: {
        label: summary.roleSlots?.arbitrator.label ?? "Open",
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
