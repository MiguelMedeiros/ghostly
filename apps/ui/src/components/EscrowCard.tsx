import { QRCodeSVG } from "qrcode.react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  validateEscrowPayoutAddress,
  type EscrowCollateralType,
  type EscrowCosignFrame,
  type EscrowDisputeFrame,
  type EscrowEvidenceWire,
  type EscrowNetwork,
  type EscrowOutput,
  type EscrowRole,
  type EscrowState,
} from "@ghostly/core/plsEscrow";
import type { EscrowCard as EscrowCardModel } from "@ghostly/core/statusCards";
import type {
  EscrowActionResult,
  EscrowGatedAction,
  EscrowView,
} from "@ghostly/browser/engine/escrowOps";
import { escrowExplorerTxUrl } from "@ghostly/browser/engine/escrowEsplora";
import { engine } from "@ghostly/browser/platform/engine";
import { useT } from "../contexts/I18nContext";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { useCopyKey } from "../hooks/useCopyKey";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { useHandler } from "../hooks/useHandler";
import { useEngineValue } from "../lib/engineState";
import { externalLinkProps } from "../lib/externalLink";
import { fillNodes } from "../lib/fillNodes";
import { ownDirection } from "../lib/ownDirection";
import type { Language } from "../lib/settings";
import { settingsPath } from "../lib/settingsSections";
import { Button, input as fieldInput } from "./wallet/ui";
import {
  localizeEscrowError,
  useEscrowCardI18n,
  type EscrowCardKey,
  type EscrowCardTranslate,
} from "./escrowCard/i18n";
import {
  MAX_ESCROW_EVIDENCE_BYTES,
  computeBytesSha256Hex,
  evaluateEscrowCardSecurity,
  formatEscrowSats,
  networkFaucetUrl,
  safeHttpsUrl,
  sanitizeEvidenceFileName,
  selectActionableProposal,
  shortenMiddle,
  type EscrowRoleKeysInput,
  type ExpectedEscrowContractParams,
} from "./escrowCard/verify";

export interface EscrowCardActionTrigger {
  escrowId: string;
  kind: "fund" | "release" | "refund" | "cosign" | "sweep";
  seq: number;
}

export interface EscrowCardProps {
  card: EscrowCardModel & { addressMismatch?: boolean; addressMismatchReason?: string };
  linkId?: string;
  messageId?: string;
  mine?: boolean;
  time?: ReactNode;
  marks?: ReactNode;
  roleKeys?: EscrowRoleKeysInput;
  myRoleOverride?: EscrowRole;
  activeProposalOverride?: EscrowCosignFrame;
  disputeOverride?: EscrowDisputeFrame;
  requestedAction?: EscrowCardActionTrigger | null;
  onRequestedActionConsumed?: (seq: number) => void;
}

const STATE_TONE: Record<
  EscrowState,
  { dot: string; pill: string; mark?: string }
> = {
  proposed: {
    dot: "bg-accent",
    pill: "bg-accent/15 text-accent border-accent/30",
  },
  joined: {
    dot: "bg-accent",
    pill: "bg-accent/15 text-accent border-accent/30",
  },
  funded_mempool: {
    dot: "bg-amber-500",
    pill: "bg-amber-500/15 text-warn-ink border-amber-500/30",
  },
  funded_confirmed: {
    dot: "bg-success",
    pill: "bg-success/15 text-success border-success/30",
  },
  settling: {
    dot: "bg-amber-500",
    pill: "bg-amber-500/15 text-warn-ink border-amber-500/30",
  },
  disputed: {
    dot: "bg-danger",
    pill: "bg-danger/15 text-danger-ink border-danger/35",
  },
  settled: {
    dot: "bg-success",
    pill: "bg-success/15 text-success border-success/30",
    mark: "✓",
  },
  cancelled: {
    dot: "bg-text-muted",
    pill: "bg-surface-alt text-text-secondary border-border",
  },
};

function isOpenRolePeer(peer: string | undefined): boolean {
  if (!peer) return true;
  const trimmed = peer.trim();
  return trimmed === "*" || trimmed.startsWith("open:");
}

/** The dispute sheet's evidence fields' own labels (a placeholder goes away once typed in, and names nothing). */
const EVIDENCE_FIELD_LABEL = "block text-[11px] font-medium text-text-secondary";

function EscrowModalFrame({
  testId,
  titleId,
  onClose,
  dir,
  children,
}: {
  testId: string;
  titleId: string;
  onClose: () => void;
  dir: "ltr" | "rtl";
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useDialogFocus(panelRef, onClose);

  // Padded clear of the notch, the home bar and the sides, as Create escrow is (CreateEscrowModal.tsx), and no taller
  // than what that leaves.
  return createPortal(
    <div
      {...backdrop}
      dir={dir}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:pt-[max(1rem,env(safe-area-inset-top))] sm:pb-[max(1rem,env(safe-area-inset-bottom))] sm:pl-[max(1rem,env(safe-area-inset-left))] sm:pr-[max(1rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:pb-2"
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={testId}
        className="w-full max-w-md max-h-[min(90vh,100%)] overflow-y-auto rounded-2xl border border-border bg-sidebar-bg p-4 sm:p-5 text-text-primary shadow-2xl focus:outline-none"
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

function CopyInlineButton({
  value,
  label,
  copiedLabel,
  testId,
}: {
  value: string;
  label: string;
  copiedLabel: string;
  testId: string;
}) {
  const t = useT();
  // An address pasted into a wallet next, or a hash compared elsewhere: a refused copy left the clipboard as it was
  // (maybe another address) and said nothing. It says Not copied now, on its label and to a screen reader, which hears
  // Copied too from the status beside it (a focused button's new label is not said); the value is shown beside it.
  const { copied, failed, copy, status } = useCopyKey(value, { sayFailed: true });

  // `tap-target` (index.css): a thumb's 44px on a phone, drawn as small as before.
  return (<>
    {status}
    <button
      type="button"
      data-testid={testId}
      onClick={copy}
      className="tap-target inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-surface-alt px-2 py-1 text-[11px] font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
    >
      <span>{copied ? copiedLabel : failed ? t("common.notCopied") : label}</span>
    </button>
  </>);
}

function OutputBreakdownBox({
  outputs,
  feeSats,
  e,
  language,
  testIdPrefix,
}: {
  outputs: readonly EscrowOutput[];
  feeSats: number;
  e: EscrowCardTranslate;
  language: Language;
  testIdPrefix: string;
}) {
  return (
    <div
      data-testid={`${testIdPrefix}-outputs`}
      className="mt-2 space-y-1.5 rounded-lg border border-border bg-surface-alt/80 p-2.5 text-xs"
    >
      {outputs.map((out, i) => (
        <div
          key={`${out.address}-${i}`}
          data-testid={`${testIdPrefix}-output-${i}`}
          className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5"
        >
          <span
            dir="ltr"
            translate="no"
            className="min-w-0 flex-1 font-mono text-[11px] text-text-secondary [overflow-wrap:anywhere]"
          >
            {out.address}
          </span>
          <span className="shrink-0 font-semibold tabular-nums text-text-primary">
            {fillNodes(e("card.satsUnit"), {
              sats: <bdi dir="ltr">{formatEscrowSats(out.sats, language)}</bdi>,
            })}
          </span>
        </div>
      ))}
      <div
        data-testid={`${testIdPrefix}-fee`}
        className="border-t border-border/70 pt-1 text-[11px] text-text-muted tabular-nums"
      >
        {e("cosign.feeLine", { sats: formatEscrowSats(feeSats, language) })}
      </div>
    </div>
  );
}

type PendingActionKind =
  | { kind: "release" }
  | { kind: "refund" }
  | { kind: "cosign"; method: "escrowRelease" | "escrowRefund"; proposal: EscrowCosignFrame }
  | { kind: "arbitrate"; award: "buyer" | "seller" };

export function EscrowCard({
  card,
  linkId,
  time,
  marks,
  roleKeys,
  myRoleOverride,
  activeProposalOverride,
  disputeOverride,
  requestedAction,
  onRequestedActionConsumed,
}: EscrowCardProps) {
  const { e, language, dir } = useEscrowCardI18n();
  const appT = useT();
  const nav = useAppNavigation();
  const modalTitleId = useId();
  const mainnetBetaEnabled = useEngineValue(
    (state) => state?.settings.escrowMainnetBeta === true,
  );
  const summary = useEngineValue((state) =>
    state?.escrows?.find(
      (item) => item.id === card.id && (!linkId || item.linkId === linkId),
    ),
  );

  const [view, setView] = useState<EscrowView | null>(null);
  const [statusFetchedForKey, setStatusFetchedForKey] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [customPayoutOpen, setCustomPayoutOpen] = useState(false);
  const [joinPayout, setJoinPayout] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);

  const [fundModalOpen, setFundModalOpen] = useState(false);
  const [fundRawTx, setFundRawTx] = useState("");
  const [fundPreview, setFundPreview] = useState<
    NonNullable<EscrowActionResult["preview"]> | null
  >(null);
  const [fundError, setFundError] = useState<string | null>(null);

  const [sweepModalOpen, setSweepModalOpen] = useState(false);
  const [sweepToAddress, setSweepToAddress] = useState("");
  const [sweepPreview, setSweepPreview] = useState<
    NonNullable<EscrowActionResult["preview"]> | null
  >(null);
  const [sweepError, setSweepError] = useState<string | null>(null);
  const [sweptTxid, setSweptTxid] = useState<string | null>(null);

  const [confirmModal, setConfirmModal] = useState<PendingActionKind | null>(null);
  const [confirmPreview, setConfirmPreview] = useState<{
    outputs: EscrowOutput[];
    feeSats: number;
    amountSats: number;
    /** The open proposal the confirm co-signs (it names it, so it never co-signs one put in its place). */
    proposalId?: string;
  } | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [disputeModalOpen, setDisputeModalOpen] = useState(false);
  const customPayoutInputId = useId();
  const sweepAddressInputId = useId();
  const [disputeReason, setDisputeReason] = useState("");
  const [disputeStatement, setDisputeStatement] = useState("");
  const [manualFileId, setManualFileId] = useState("");
  const [manualFileName, setManualFileName] = useState("");
  const [manualSha256, setManualSha256] = useState("");
  const [stagedEvidence, setStagedEvidence] = useState<EscrowEvidenceWire[]>([]);
  const [disputeError, setDisputeError] = useState<string | null>(null);
  // The sheets' fields, named by their labels; the confirm's error line, read with its disabled button.
  const fieldId = useId();
  const evidenceBoxRef = useRef<HTMLDivElement>(null);
  // Remove keeps the focus in the sheet: on the next item's Remove, else the previous one's, else on Add.
  const removeStagedEvidence = (idx: number) => {
    const left = stagedEvidence.length - 1;
    flushSync(() => setStagedEvidence((prev) => prev.filter((_, i) => i !== idx)));
    evidenceBoxRef.current
      ?.querySelector<HTMLElement>(
        left > 0
          ? `[data-testid="escrow-dispute-staged-remove-${Math.min(idx, left - 1)}"]`
          : '[data-testid="escrow-dispute-hash-add"]',
      )
      ?.focus();
  };

  const [pendingOwnerApproval, setPendingOwnerApproval] = useState<
    NonNullable<EscrowActionResult["pendingApproval"]> | null
  >(null);
  const [pendingOwnerProposalId, setPendingOwnerProposalId] = useState<string | null>(
    null,
  );

  const [verifiedEvidenceMap, setVerifiedEvidenceMap] = useState<
    Record<number, "match" | "mismatch">
  >({});

  const effectiveScope =
    linkId ??
    summary?.linkId ??
    (view && (!linkId || view.linkId === linkId) ? view.linkId : undefined);

  const scopedView = view && (!linkId || view.linkId === linkId) ? view : null;

  const statusLoadKey = `${card.id}\n${effectiveScope ?? ""}\n${summary?.state ?? card.state}\n${summary?.boundKeysCount ?? ""}`;
  const keysLoaded =
    roleKeys !== undefined || !effectiveScope || statusFetchedForKey === statusLoadKey;

  const refreshView = useCallback(
    async (refreshChain = false) => {
      try {
        const res = await engine.call("escrowStatus", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          ...(refreshChain ? { refresh: true } : {}),
        });
        if (res && typeof res === "object" && "id" in res) {
          setView(res);
        }
      } catch {
        // Pure UI unit tests without an engine escrow record rely on card + props.
      }
    },
    [card.id, effectiveScope],
  );

  useEffect(() => {
    if (!effectiveScope) return;
    let active = true;
    void engine
      .call("escrowStatus", {
        id: card.id,
        linkId: effectiveScope,
      })
      .then((res) => {
        if (active && res && typeof res === "object" && "id" in res) {
          setView(res);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) {
          setStatusFetchedForKey(statusLoadKey);
        }
      });
    return () => {
      active = false;
    };
  }, [
    card.id,
    card.state,
    card.updatedAt,
    card.address,
    effectiveScope,
    statusLoadKey,
    summary?.updatedAt,
    summary?.state,
    summary?.activeProposalId,
    summary?.addressMismatch,
    summary?.disputeReason,
  ]);

  const effectiveState: EscrowState = scopedView?.state ?? summary?.state ?? card.state;
  const effectiveTitle = scopedView?.title ?? summary?.title ?? card.title;
  const effectiveNetwork = (scopedView?.network ?? summary?.network ?? card.network) as EscrowNetwork;
  const effectiveAmountSats = scopedView?.amountSats ?? summary?.amountSats ?? card.amountSats;
  const effectiveBondSats = scopedView?.sellerBondSats ?? summary?.sellerBondSats ?? card.sellerBondSats ?? 0;
  const effectiveConfirmations =
    scopedView?.confirmations ?? summary?.confirmations ?? card.confirmations ?? 0;
  const effectiveMinConfirmations =
    scopedView?.minConfirmations ?? summary?.minConfirmations ?? card.minConfirmations ?? 1;
  const effectiveTimelock =
    scopedView?.timelockBlocks ?? summary?.timelockBlocks ?? card.timelockBlocks ?? 0;
  const effectiveTermsHash =
    scopedView?.termsHash ?? summary?.termsHash ?? card.termsHash;
  const effectiveSettlementTxid =
    scopedView?.settlementTxid ?? summary?.settlementTxid ?? card.settlementTxid;
  const effectiveFundingTxid =
    scopedView?.fundingTxid ?? summary?.fundingTxid ?? card.fundingTxid;
  const effectiveFundingVout =
    scopedView?.fundingVout ?? summary?.fundingVout ?? card.fundingVout;

  const mergedRoleKeys: EscrowRoleKeysInput = useMemo(
    () => ({
      buyerXonly: roleKeys?.buyerXonly ?? scopedView?.roles.buyer.xonly,
      sellerXonly: roleKeys?.sellerXonly ?? scopedView?.roles.seller.xonly,
      arbitratorXonly: roleKeys?.arbitratorXonly ?? scopedView?.roles.arbitrator.xonly,
      buyerPayoutAddress:
        roleKeys?.buyerPayoutAddress ?? scopedView?.roles.buyer.payoutAddress,
      sellerPayoutAddress:
        roleKeys?.sellerPayoutAddress ?? scopedView?.roles.seller.payoutAddress,
      arbitratorPayoutAddress:
        roleKeys?.arbitratorPayoutAddress ?? scopedView?.roles.arbitrator.payoutAddress,
    }),
    [roleKeys, scopedView],
  );

  const expectedContract: ExpectedEscrowContractParams | undefined = useMemo(() => {
    const auth = scopedView ?? summary;
    if (!auth) return undefined;
    return {
      network: auth.network,
      collateralType: auth.collateralType as EscrowCollateralType,
      amountSats: auth.amountSats,
      sellerBondSats: auth.sellerBondSats,
      timelockBlocks: auth.timelockBlocks,
      termsHash: auth.termsHash,
    };
  }, [scopedView, summary]);

  const isMainnet = effectiveNetwork === "bitcoin";
  const isFundedOrLater =
    effectiveState === "funded_mempool" ||
    effectiveState === "funded_confirmed" ||
    effectiveState === "settling" ||
    effectiveState === "disputed" ||
    effectiveState === "settled";
  const allowMainnetForSecurity = isMainnet
    ? mainnetBetaEnabled || isFundedOrLater
    : mainnetBetaEnabled;

  const security = useMemo(
    () =>
      evaluateEscrowCardSecurity({
        card,
        effectiveState,
        roleKeys: mergedRoleKeys,
        keysPending: !keysLoaded,
        expectedContract,
        engineRecomputedAddress:
          scopedView?.recomputedAddress ?? summary?.recomputedAddress,
        engineAddressMismatch: Boolean(
          scopedView?.addressMismatch || summary?.addressMismatch,
        ),
        engineAddressMismatchReason:
          scopedView?.addressMismatchReason ?? summary?.addressMismatchReason,
        allowMainnet: allowMainnetForSecurity,
      }),
    [
      card,
      effectiveState,
      mergedRoleKeys,
      keysLoaded,
      expectedContract,
      scopedView,
      summary,
      allowMainnetForSecurity,
    ],
  );
  const mainnetNeedsEnable =
    isMainnet &&
    !mainnetBetaEnabled &&
    !isFundedOrLater &&
    security.code === "mainnet_disabled";
  const hardSecurityAlert = security.blocked && !mainnetNeedsEnable;

  // Fail closed immediately if a mismatch appears while any funding/signing dialog is open.
  useEffect(() => {
    if (security.blocked) {
      setFundModalOpen(false);
      setSweepModalOpen(false);
      setConfirmModal(null);
      setPendingOwnerApproval(null);
      setPendingOwnerProposalId(null);
    }
  }, [security.blocked]);

  const myRole: EscrowRole | undefined =
    myRoleOverride ?? scopedView?.myRole ?? summary?.myRole;
  const myXonly = myRole
    ? myRole === "buyer"
      ? mergedRoleKeys.buyerXonly
      : myRole === "seller"
        ? mergedRoleKeys.sellerXonly
        : mergedRoleKeys.arbitratorXonly
    : undefined;
  const myPayoutAddress = myRole
    ? myRole === "buyer"
      ? mergedRoleKeys.buyerPayoutAddress
      : myRole === "seller"
        ? mergedRoleKeys.sellerPayoutAddress
        : mergedRoleKeys.arbitratorPayoutAddress
    : undefined;

  const { proposal: activeProposal, info: proposalInfo } = useMemo(
    () =>
      selectActionableProposal(
        [
          activeProposalOverride,
          scopedView?.arbitratorProposal,
          scopedView?.clientProposal,
          scopedView?.activeProposal,
        ],
        myRole,
        myXonly,
        myPayoutAddress,
      ),
    [
      activeProposalOverride,
      scopedView?.arbitratorProposal,
      scopedView?.clientProposal,
      scopedView?.activeProposal,
      myRole,
      myXonly,
      myPayoutAddress,
    ],
  );

  const effectiveDispute = disputeOverride ?? scopedView?.dispute;

  const networkKey = (`network.${effectiveNetwork}` in
    {
      "network.bitcoin": 1,
      "network.signet": 1,
      "network.mutinynet": 1,
      "network.testnet4": 1,
      "network.testnet": 1,
      "network.regtest": 1,
    }
    ? `network.${effectiveNetwork}`
    : "network.signet") as EscrowCardKey;
  const networkLabel = e(networkKey);

  const roleLabelFor = (role: EscrowRole): string => e(`roles.${role}`);

  const buyerBound = Boolean(
    mergedRoleKeys.buyerXonly || summary?.roleSlots?.buyer.bound || card.roles.buyer.signed,
  );
  const sellerBound = Boolean(
    mergedRoleKeys.sellerXonly || summary?.roleSlots?.seller.bound || card.roles.seller.signed,
  );
  const arbitratorBound = Boolean(
    mergedRoleKeys.arbitratorXonly ||
      summary?.roleSlots?.arbitrator.bound ||
      card.roles.arbitrator.signed,
  );

  const buyerSlotOpen = scopedView
    ? isOpenRolePeer(scopedView.roles.buyer.peer)
    : Boolean(summary?.roleSlots?.buyer.open);
  const sellerSlotOpen = scopedView
    ? isOpenRolePeer(scopedView.roles.seller.peer)
    : (summary?.roleSlots?.seller.open ?? true);
  const arbitratorSlotOpen = scopedView
    ? isOpenRolePeer(scopedView.roles.arbitrator.peer)
    : (summary?.roleSlots?.arbitrator.open ?? true);

  const canJoinBuyer =
    !security.blocked &&
    effectiveState === "proposed" &&
    !buyerBound &&
    (myRole === "buyer" || (myRole === undefined && buyerSlotOpen));

  const canJoinSeller =
    !security.blocked &&
    effectiveState === "proposed" &&
    !sellerBound &&
    (myRole === "seller" || (myRole === undefined && sellerSlotOpen));

  const canJoinArbitrator =
    !security.blocked &&
    effectiveState === "proposed" &&
    !arbitratorBound &&
    (myRole === "arbitrator" || (myRole === undefined && arbitratorSlotOpen));

  const fallbackPayoutAddress =
    scopedView?.fallbackPayoutAddress ?? summary?.fallbackPayoutAddress;
  const canSweepPayout =
    !security.blocked &&
    effectiveState === "settled" &&
    Boolean(scopedView?.canSweepFallbackPayout ?? summary?.canSweepFallbackPayout) &&
    !sweptTxid;

  const canFund =
    !security.blocked &&
    security.verified &&
    Boolean(security.derivedAddress) &&
    effectiveState === "joined" &&
    (myRole === "buyer" || (myRole === "seller" && effectiveBondSats > 0));

  const isSpendableClientState =
    effectiveState === "funded_confirmed" || effectiveState === "settling";

  const canRelease =
    !security.blocked &&
    security.verified &&
    myRole === "buyer" &&
    (isSpendableClientState || effectiveState === "disputed") &&
    !proposalInfo.canCosign &&
    !proposalInfo.alreadySignedByMe;

  const canRefund =
    !security.blocked &&
    security.verified &&
    myRole === "seller" &&
    (isSpendableClientState || effectiveState === "disputed") &&
    !proposalInfo.canCosign &&
    !proposalInfo.alreadySignedByMe;

  const canOpenDispute =
    !security.blocked &&
    security.verified &&
    !effectiveDispute &&
    (myRole === "buyer" || myRole === "seller") &&
    (effectiveState === "funded_confirmed" || effectiveState === "settling");

  const canArbitrate =
    !security.blocked &&
    security.verified &&
    myRole === "arbitrator" &&
    effectiveState === "disputed" &&
    !proposalInfo.alreadySignedByMe;

  const canCancel =
    !security.blocked &&
    (myRole === "buyer" || myRole === "seller") &&
    (effectiveState === "proposed" || (effectiveState === "joined" && security.verified));

  const openConfirmFor = async (target: PendingActionKind) => {
    if (security.blocked || !security.verified) return;
    setConfirmError(null);
    setActionError(null);
    setConfirmModal(target);

    if (target.kind === "cosign") {
      const totalOut = target.proposal.outputs.reduce((s, o) => s + o.sats, 0);
      setConfirmPreview({
        outputs: target.proposal.outputs,
        feeSats: target.proposal.feeSats,
        amountSats: totalOut + target.proposal.feeSats,
      });
      return;
    }

    setConfirmPreview(null);
    setBusyAction("preview");
    try {
      let res: EscrowActionResult;
      if (target.kind === "release") {
        res = await engine.call("escrowRelease", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
        });
      } else if (target.kind === "refund") {
        res = await engine.call("escrowRefund", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
        });
      } else {
        res = await engine.call("escrowArbitrate", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          award: target.award,
        });
      }

      if (res.escrow) setView(res.escrow);

      if (res.status === "approval_required" && res.preview) {
        setConfirmPreview({
          outputs: res.preview.outputs,
          feeSats: res.preview.feeSats,
          amountSats: res.preview.amountSats,
          ...(res.preview.proposalId ? { proposalId: res.preview.proposalId } : {}),
        });
      } else if (res.status === "pending_owner_approval" && res.pendingApproval) {
        setPendingOwnerApproval(res.pendingApproval);
        setPendingOwnerProposalId(null);
        setConfirmModal(null);
      } else {
        setConfirmModal(null);
        await refreshView();
      }
    } catch (err) {
      setConfirmError(localizeEscrowError(err, e, appT));
    } finally {
      setBusyAction(null);
    }
  };

  const executeConfirmedAction = async () => {
    if (!confirmModal || !confirmPreview || security.blocked || !security.verified) {
      return;
    }
    setConfirmError(null);
    setBusyAction("confirm");
    try {
      let res: EscrowActionResult;
      if (confirmModal.kind === "release") {
        res = await engine.call("escrowRelease", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          ...(confirmPreview.proposalId ? { proposalId: confirmPreview.proposalId } : {}),
          confirmedOwner: true,
        });
      } else if (confirmModal.kind === "refund") {
        res = await engine.call("escrowRefund", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          ...(confirmPreview.proposalId ? { proposalId: confirmPreview.proposalId } : {}),
          confirmedOwner: true,
        });
      } else if (confirmModal.kind === "cosign") {
        res = await engine.call(confirmModal.method, {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          proposalId: confirmModal.proposal.proposalId,
          confirmedOwner: true,
        });
      } else {
        res = await engine.call("escrowArbitrate", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          award: confirmModal.award,
          confirmedOwner: true,
        });
      }

      if (res.escrow) setView(res.escrow);
      // What the confirm would sign changed since it was shown (another proposal is open now): show that one and ask again.
      if (res.status === "approval_required" && res.preview) {
        setConfirmPreview({
          outputs: res.preview.outputs,
          feeSats: res.preview.feeSats,
          amountSats: res.preview.amountSats,
          ...(res.preview.proposalId ? { proposalId: res.preview.proposalId } : {}),
        });
        return;
      }
      if (res.status === "pending_owner_approval" && res.pendingApproval) {
        setPendingOwnerApproval(res.pendingApproval);
        setPendingOwnerProposalId(
          confirmModal.kind === "cosign"
            ? confirmModal.proposal.proposalId
            : (confirmPreview.proposalId ?? null),
        );
      }
      setConfirmModal(null);
      setConfirmPreview(null);
      await refreshView();
    } catch (err) {
      setConfirmError(localizeEscrowError(err, e, appT));
    } finally {
      setBusyAction(null);
    }
  };

  const completeOwnerApproved = async () => {
    if (!pendingOwnerApproval || security.blocked || !security.verified) return;
    setActionError(null);
    setBusyAction("owner-complete");
    try {
      const act: EscrowGatedAction = pendingOwnerApproval.action;
      let res: EscrowActionResult;
      if (act === "fund") {
        res = await engine.call("escrowFund", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          approvalId: pendingOwnerApproval.approvalId,
          ...(fundRawTx.trim() ? { txHex: fundRawTx.trim() } : {}),
        });
      } else if (act === "release") {
        res = await engine.call("escrowRelease", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          ...(pendingOwnerProposalId ? { proposalId: pendingOwnerProposalId } : {}),
          approvalId: pendingOwnerApproval.approvalId,
        });
      } else if (act === "refund") {
        res = await engine.call("escrowRefund", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          ...(pendingOwnerProposalId ? { proposalId: pendingOwnerProposalId } : {}),
          approvalId: pendingOwnerApproval.approvalId,
        });
      } else if (act === "sweep") {
        res = await engine.call("escrowSweepPayout", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          ...(sweepToAddress.trim()
            ? { toAddress: sweepToAddress.trim() }
            : pendingOwnerApproval.outputs[0]?.address
              ? { toAddress: pendingOwnerApproval.outputs[0].address }
              : {}),
          approvalId: pendingOwnerApproval.approvalId,
        });
        if (res.status === "completed" && res.txid) {
          setSweptTxid(res.txid);
        }
      } else {
        res = await engine.call("escrowArbitrate", {
          id: card.id,
          ...(effectiveScope ? { linkId: effectiveScope } : {}),
          outputs: pendingOwnerApproval.outputs,
          approvalId: pendingOwnerApproval.approvalId,
        });
      }
      if (res.escrow) setView(res.escrow);
      if (res.status !== "pending_owner_approval") {
        setPendingOwnerApproval(null);
        setPendingOwnerProposalId(null);
      }
      await refreshView();
    } catch (err) {
      setActionError(localizeEscrowError(err, e, appT));
    } finally {
      setBusyAction(null);
    }
  };

  const submitJoinRole = async (role: EscrowRole) => {
    if (security.blocked || !effectiveScope) return;
    setJoinError(null);
    setActionError(null);
    const trimmedPayout = joinPayout.trim();
    if (trimmedPayout) {
      const payoutCheck = validateEscrowPayoutAddress(
        trimmedPayout,
        effectiveNetwork,
        { allowMainnet: isMainnet },
      );
      if (!payoutCheck.ok) {
        setJoinError(localizeEscrowError(payoutCheck, e));
        setCustomPayoutOpen(true);
        return;
      }
    }
    setBusyAction(`join-${role}`);
    try {
      const res = await engine.call("escrowJoin", {
        linkId: effectiveScope,
        id: card.id,
        role,
        ...(trimmedPayout ? { payoutAddress: trimmedPayout } : {}),
      });
      if (res.escrow) setView(res.escrow);
      setCustomPayoutOpen(false);
      setJoinPayout("");
      await refreshView();
    } catch (err) {
      const msg = localizeEscrowError(err, e);
      setJoinError(msg);
      setActionError(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const initiateFund = async (confirmedOwner: boolean) => {
    if (security.blocked || !security.verified || !security.derivedAddress) return;
    setFundError(null);
    setBusyAction("fund");
    try {
      const trimmedHex = fundRawTx.trim();
      const res = await engine.call("escrowFund", {
        id: card.id,
        ...(effectiveScope ? { linkId: effectiveScope } : {}),
        ...(trimmedHex ? { txHex: trimmedHex } : {}),
        // The confirm holds the deposit to the fee its preview showed: priced higher now, it comes back to ask again.
        ...(confirmedOwner
          ? { confirmedOwner: true, ...(fundPreview ? { maxFeeSats: fundPreview.feeSats } : {}) }
          : {}),
      });
      if (res.escrow) setView(res.escrow);
      if (res.status === "approval_required" && res.preview) {
        setFundPreview(res.preview);
      } else if (res.status === "pending_owner_approval" && res.pendingApproval) {
        setPendingOwnerApproval(res.pendingApproval);
        setPendingOwnerProposalId(null);
        setFundModalOpen(false);
        setFundPreview(null);
      } else {
        setFundModalOpen(false);
        setFundPreview(null);
        setFundRawTx("");
        await refreshView(true);
      }
    } catch (err) {
      setFundError(localizeEscrowError(err, e, appT));
    } finally {
      setBusyAction(null);
    }
  };

  const initiateSweep = async (confirmedOwner: boolean) => {
    if (security.blocked) return;
    setSweepError(null);
    const trimmedDest = sweepToAddress.trim();
    if (trimmedDest) {
      const check = validateEscrowPayoutAddress(trimmedDest, effectiveNetwork, {
        allowMainnet: isMainnet,
      });
      if (!check.ok) {
        setSweepError(localizeEscrowError(check, e));
        return;
      }
    }
    setBusyAction("sweep");
    try {
      const res = await engine.call("escrowSweepPayout", {
        id: card.id,
        ...(effectiveScope ? { linkId: effectiveScope } : {}),
        ...(trimmedDest ? { toAddress: trimmedDest } : {}),
        ...(confirmedOwner ? { confirmedOwner: true } : {}),
      });
      if (res.escrow) setView(res.escrow);
      if (res.status === "approval_required" && res.preview) {
        setSweepPreview(res.preview);
      } else if (res.status === "pending_owner_approval" && res.pendingApproval) {
        setPendingOwnerApproval(res.pendingApproval);
        setPendingOwnerProposalId(null);
        setSweepModalOpen(false);
        setSweepPreview(null);
      } else {
        if (res.txid) setSweptTxid(res.txid);
        setSweepModalOpen(false);
        setSweepPreview(null);
        await refreshView();
      }
    } catch (err) {
      setSweepError(localizeEscrowError(err, e, appT));
    } finally {
      setBusyAction(null);
    }
  };

  const handleEvidenceFileAttach = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setDisputeError(null);
    if (file.size <= 0 || file.size > MAX_ESCROW_EVIDENCE_BYTES) {
      setDisputeError(
        file.size <= 0
          ? e("dispute.errorEmptyFile")
          : e("dispute.errorFileTooLarge"),
      );
      return;
    }
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      if (buf.byteLength <= 0 || buf.byteLength > MAX_ESCROW_EVIDENCE_BYTES) {
        setDisputeError(
          buf.byteLength <= 0
            ? e("dispute.errorEmptyFile")
            : e("dispute.errorFileTooLarge"),
        );
        return;
      }
      const digest = computeBytesSha256Hex(buf);
      const safeName = sanitizeEvidenceFileName(file.name);
      const item: EscrowEvidenceWire = {
        fileId: `wisp503:${digest.slice(0, 16)}`,
        name: safeName,
        size: buf.byteLength,
        sha256: digest,
      };
      setStagedEvidence((prev) => [...prev.slice(0, 7), item]);
    } catch {
      // The browser could not read the file (moved, or a cloud placeholder): said in the card's words, not its own.
      setDisputeError(e("dispute.errorFileRead"));
    }
  };

  const handleAddStatementEvidence = () => {
    const text = disputeStatement.trim();
    if (!text) return;
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_ESCROW_EVIDENCE_BYTES) {
      setDisputeError(e("dispute.errorStatementSize"));
      return;
    }
    const digest = computeBytesSha256Hex(bytes);
    const idx = stagedEvidence.length + 1;
    const item: EscrowEvidenceWire = {
      fileId: `wisp501:stmt_${idx}_${digest.slice(0, 12)}`,
      name: `statement-${idx}.txt`,
      size: bytes.byteLength,
      sha256: digest,
    };
    setStagedEvidence((prev) => [...prev.slice(0, 7), item]);
    setDisputeStatement("");
  };

  const handleAddManualHash = () => {
    setDisputeError(null);
    const hash = manualSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      setDisputeError(e("dispute.errorHashFormat"));
      return;
    }
    const rawId = manualFileId.trim() || `wisp503:${hash.slice(0, 16)}`;
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(rawId)) {
      setDisputeError(e("dispute.errorFileId"));
      return;
    }
    const name = sanitizeEvidenceFileName(manualFileName || "evidence-ref.bin");
    setStagedEvidence((prev) => [
      ...prev.slice(0, 7),
      { fileId: rawId, name, size: 1024, sha256: hash },
    ]);
    setManualFileId("");
    setManualFileName("");
    setManualSha256("");
  };

  const submitDispute = async () => {
    if (security.blocked || !security.verified) return;
    const reason = disputeReason.trim();
    if (!reason) {
      setDisputeError(e("dispute.errorReasonRequired"));
      return;
    }
    setDisputeError(null);
    setBusyAction("dispute");
    try {
      const res = await engine.call("escrowDispute", {
        id: card.id,
        ...(effectiveScope ? { linkId: effectiveScope } : {}),
        reason,
        evidence: stagedEvidence,
      });
      if (res.escrow) setView(res.escrow);
      setDisputeModalOpen(false);
      setDisputeReason("");
      setStagedEvidence([]);
      await refreshView();
    } catch (err) {
      setDisputeError(localizeEscrowError(err, e, appT));
    } finally {
      setBusyAction(null);
    }
  };

  const verifyEvidenceFile = async (
    idx: number,
    expectedHash: string,
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size <= 0 || file.size > MAX_ESCROW_EVIDENCE_BYTES) {
      setVerifiedEvidenceMap((prev) => ({
        ...prev,
        [idx]: "mismatch",
      }));
      return;
    }
    const buf = new Uint8Array(await file.arrayBuffer());
    if (buf.byteLength <= 0 || buf.byteLength > MAX_ESCROW_EVIDENCE_BYTES) {
      setVerifiedEvidenceMap((prev) => ({
        ...prev,
        [idx]: "mismatch",
      }));
      return;
    }
    const actual = computeBytesSha256Hex(buf);
    setVerifiedEvidenceMap((prev) => ({
      ...prev,
      [idx]: actual.toLowerCase() === expectedHash.toLowerCase() ? "match" : "mismatch",
    }));
  };

  const handleCancelEscrow = async () => {
    setActionError(null);
    setBusyAction("cancel");
    try {
      const res = await engine.call("escrowCancel", {
        id: card.id,
        ...(effectiveScope ? { linkId: effectiveScope } : {}),
      });
      if (res.escrow) setView(res.escrow);
      await refreshView();
    } catch (err) {
      setActionError(localizeEscrowError(err, e, appT));
    } finally {
      setBusyAction(null);
    }
  };

  const triggerOpenConfirm = useHandler(openConfirmFor);
  const consumeTrigger = useHandler((seq: number) => {
    onRequestedActionConsumed?.(seq);
  });
  const lastHandledTriggerSeq = useRef<number>(0);
  useEffect(() => {
    if (
      !requestedAction ||
      requestedAction.escrowId !== card.id ||
      requestedAction.seq === lastHandledTriggerSeq.current
    ) {
      return;
    }
    if (security.blocked) return;
    if (requestedAction.kind === "sweep" && canSweepPayout) {
      lastHandledTriggerSeq.current = requestedAction.seq;
      consumeTrigger(requestedAction.seq);
      setSweepError(null);
      setSweepPreview(null);
      setSweepModalOpen(true);
      return;
    }
    if (!security.verified) return;
    if (requestedAction.kind === "fund" && canFund) {
      lastHandledTriggerSeq.current = requestedAction.seq;
      consumeTrigger(requestedAction.seq);
      setFundError(null);
      setFundPreview(null);
      setFundModalOpen(true);
    } else if (requestedAction.kind === "release" && canRelease) {
      lastHandledTriggerSeq.current = requestedAction.seq;
      consumeTrigger(requestedAction.seq);
      void triggerOpenConfirm({ kind: "release" });
    } else if (requestedAction.kind === "refund" && canRefund) {
      lastHandledTriggerSeq.current = requestedAction.seq;
      consumeTrigger(requestedAction.seq);
      void triggerOpenConfirm({ kind: "refund" });
    } else if (
      requestedAction.kind === "cosign" &&
      activeProposal &&
      proposalInfo.canCosign
    ) {
      lastHandledTriggerSeq.current = requestedAction.seq;
      consumeTrigger(requestedAction.seq);
      void triggerOpenConfirm({
        kind: "cosign",
        method: proposalInfo.cosignMethod,
        proposal: activeProposal,
      });
    }
  }, [
    card.id,
    requestedAction,
    security.blocked,
    security.verified,
    canFund,
    canRelease,
    canRefund,
    canSweepPayout,
    activeProposal,
    proposalInfo.canCosign,
    proposalInfo.cosignMethod,
    triggerOpenConfirm,
    consumeTrigger,
  ]);

  const tone = STATE_TONE[effectiveState];
  const stateLabel = e(`state.${effectiveState}`);
  const roleBadgeLabel = myRole
    ? e("roles.youRole", { role: roleLabelFor(myRole) })
    : e("roles.observer");

  // Built from the txid itself, never from the card's `links`: a sender could point the real-looking
  // txid at any https host. The engine's own explorer URL for this txid (custom esplora) wins.
  const txExplorerLink = (txid: string | undefined) => {
    const clean = txid?.trim().toLowerCase();
    if (!clean) return undefined;
    const own = scopedView?.explorerUrls.find((u) => u.toLowerCase().endsWith(`/tx/${clean}`));
    return safeHttpsUrl(own ?? escrowExplorerTxUrl(effectiveNetwork, clean, summary?.esploraUrl));
  };
  const settlementLink = txExplorerLink(effectiveSettlementTxid);
  const fundingLink = txExplorerLink(effectiveFundingTxid);

  const faucetUrl = safeHttpsUrl(networkFaucetUrl(effectiveNetwork));
  const depositTargetSats =
    myRole === "seller" && effectiveBondSats > 0 ? effectiveBondSats : effectiveAmountSats;

  const proposalIntentLabel = activeProposal
    ? activeProposal.intent === "release"
      ? e("cosign.intentRelease")
      : activeProposal.intent === "refund"
        ? e("cosign.intentRefund")
        : e("cosign.intentAward")
    : "";

  return (
    <div
      data-testid="escrow-card"
      data-kind="escrow"
      data-card-id={card.id}
      data-state={effectiveState}
      data-network={effectiveNetwork}
      data-blocked={hardSecurityAlert ? "true" : undefined}
      className="w-full min-w-0 overflow-x-hidden px-3.5 pt-2.5 pb-2 text-start"
    >
      {/* Header: contract title + live state pill */}
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-text-muted">
            {e("card.heading")}
          </div>
          <bdi
            data-testid="escrow-card-title"
            title={effectiveTitle}
            className="block min-w-0 chat-text-card-heading font-semibold chat-text-leading-5 text-text-primary [overflow-wrap:anywhere]"
          >
            {effectiveTitle}
          </bdi>
        </div>
        <span
          data-testid="escrow-card-state"
          data-state={effectiveState}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
            hardSecurityAlert
              ? "bg-danger/15 text-danger-ink border-danger/40"
              : tone.pill
          }`}
        >
          {tone.mark ? (
            <span aria-hidden="true">{tone.mark}</span>
          ) : (
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                hardSecurityAlert ? "bg-danger" : tone.dot
              }`}
            />
          )}
          <span>{stateLabel}</span>
        </span>
      </div>

      {/* Meta badges: Mainnet Beta, Network, Collateral (+ bond / CSV), Confirmations, Role */}
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
        {isMainnet && (
          <span
            data-testid="escrow-mainnet-beta-badge"
            className="inline-flex items-center rounded-md border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 font-bold tracking-wide text-warn-ink"
          >
            {e("card.mainnetBetaBadge")}
          </span>
        )}
        <span
          data-testid="escrow-card-network"
          className={`inline-flex items-center rounded-md border px-2 py-0.5 font-semibold ${
            isMainnet
              ? "border-amber-500/35 bg-amber-500/10 text-warn-ink"
              : "border-accent/30 bg-accent/10 text-accent"
          }`}
        >
          {networkLabel}
        </span>
        <span
          data-testid="escrow-card-amount"
          className="inline-flex items-center rounded-md border border-border bg-surface-alt px-2 py-0.5 font-semibold tabular-nums text-text-primary"
        >
          {e(isMainnet ? "card.collateralMainnet" : "card.collateral", {
            sats: formatEscrowSats(effectiveAmountSats, language),
          })}
        </span>
        {effectiveBondSats > 0 && (
          <span
            data-testid="escrow-card-bond"
            className="inline-flex items-center rounded-md border border-border bg-surface-alt px-2 py-0.5 tabular-nums text-text-secondary"
          >
            {e("card.bondPlus", {
              sats: formatEscrowSats(effectiveBondSats, language),
            })}
          </span>
        )}
        {effectiveTimelock > 0 && (
          <span
            data-testid="escrow-card-timelock"
            className="inline-flex items-center rounded-md border border-border bg-surface-alt px-2 py-0.5 tabular-nums text-text-secondary"
          >
            {e("card.csvTimelock", { blocks: effectiveTimelock })}
          </span>
        )}
        {(effectiveState === "funded_mempool" ||
          effectiveState === "funded_confirmed" ||
          effectiveState === "settling") && (
          <span
            data-testid="escrow-card-confirmations"
            className="inline-flex items-center rounded-md border border-border bg-surface-alt px-2 py-0.5 font-mono tabular-nums text-text-secondary"
          >
            {e("card.confirmations", {
              current: effectiveConfirmations,
              min: effectiveMinConfirmations,
            })}
          </span>
        )}
        <span
          data-testid="escrow-my-role"
          data-role={myRole ?? "observer"}
          className={`inline-flex items-center rounded-md border px-2 py-0.5 font-medium ${
            myRole
              ? "border-accent/30 bg-accent/10 text-accent"
              : "border-border bg-surface-alt text-text-muted"
          }`}
        >
          {roleBadgeLabel}
        </span>
      </div>

      {/* MAINNET BETA OPT-IN NOTICE (for untampered unfunded incoming Mainnet proposals when toggle is off) */}
      {mainnetNeedsEnable && (
        <div
          role="status"
          data-testid="escrow-mainnet-disabled-notice"
          className="mt-2.5 min-w-0 overflow-hidden rounded-xl border border-amber-500/45 bg-amber-500/10 p-3 text-xs"
        >
          <p className="m-0 font-bold leading-snug text-warn-ink [overflow-wrap:anywhere]">
            {e("card.mainnetDisabledTitle")}
          </p>
          <p className="m-0 mt-1 text-[11px] leading-snug text-text-secondary [overflow-wrap:anywhere]">
            {e("card.mainnetDisabledBody")}
          </p>
          <div className="mt-2">
            <Button
              variant="secondary"
              data-testid="escrow-enable-mainnet-btn"
              onClick={() =>
                nav.open(settingsPath("privacy"), {
                  field: "settings-escrow-mainnet-beta",
                })
              }
            >
              {e("actions.enableMainnetInSettings")}
            </Button>
          </div>
        </div>
      )}

      {/* HARD CRYPTOGRAPHIC SHIELD */}
      {hardSecurityAlert && (
        <div
          role="alert"
          data-testid="escrow-mismatch-banner"
          data-error-code={security.code ?? "address_mismatch"}
          className="mt-2.5 min-w-0 overflow-hidden rounded-xl border-2 border-danger bg-danger/15 p-3 text-danger-ink"
        >
          <div className="flex min-w-0 items-start gap-2">
            <span aria-hidden="true" className="shrink-0 text-sm font-bold">
              ✕
            </span>
            <div className="min-w-0 flex-1 overflow-hidden space-y-1">
              <p className="m-0 text-xs font-bold leading-snug [overflow-wrap:anywhere]">
                {e("card.mismatchTitle")}
              </p>
              <p className="m-0 text-[11px] leading-snug opacity-90 [overflow-wrap:anywhere]">
                {e("card.mismatchBody")}
              </p>
              {security.reason && (
                <p
                  dir="ltr"
                  translate="no"
                  className="m-0 min-w-0 break-all font-mono text-[10px] opacity-85 [overflow-wrap:anywhere]"
                >
                  {security.reason}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Verified 2-of-3 Taproot Lockbox Address Strip */}
      {!security.blocked && security.verified && security.derivedAddress && (
        <div
          data-testid="escrow-verified-shield"
          className="mt-2.5 rounded-xl border border-success/30 bg-success/10 p-2.5"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
            <span className="inline-flex min-w-0 items-center gap-1 text-[11px] font-semibold text-success">
              <span aria-hidden="true">✓</span>
              <span className="[overflow-wrap:anywhere]">{e("card.verifiedShield")}</span>
            </span>
            <CopyInlineButton
              value={security.derivedAddress}
              label={e("actions.copy")}
              copiedLabel={e("actions.copied")}
              testId="escrow-copy-address"
            />
          </div>
          <div
            dir="ltr"
            translate="no"
            data-testid="escrow-verified-address"
            className="mt-1 min-w-0 font-mono text-[11px] leading-snug text-text-primary [overflow-wrap:anywhere]"
          >
            {security.derivedAddress}
          </div>
        </div>
      )}

      {/* 3 Participant Role Slots */}
      <div
        data-testid="escrow-roles"
        className="mt-2.5 grid grid-cols-1 gap-1.5 rounded-xl border border-border/80 bg-surface-alt/60 p-2.5 text-xs"
      >
        {(["buyer", "seller", "arbitrator"] as const).map((role) => {
          const cardSlot = card.roles[role];
          const xonly =
            role === "buyer"
              ? mergedRoleKeys.buyerXonly
              : role === "seller"
                ? mergedRoleKeys.sellerXonly
                : mergedRoleKeys.arbitratorXonly;
          const bound =
            role === "buyer"
              ? buyerBound
              : role === "seller"
                ? sellerBound
                : arbitratorBound;
          const isMeRole = myRole === role;
          const viewSlot = scopedView?.roleSlots?.[role];
          const resolvedSlotLabel = !bound && (viewSlot?.open || cardSlot.label === "*" || cardSlot.label === "Open")
            ? e("roles.open")
            : viewSlot?.isMe || isMeRole
              ? viewSlot?.label || (cardSlot.label && cardSlot.label !== "*" && cardSlot.label !== "Open" && cardSlot.label !== "Me" ? cardSlot.label : e("roles.me"))
              : viewSlot?.label || (cardSlot.label && cardSlot.label !== "*" && cardSlot.label !== "Open" ? cardSlot.label : roleLabelFor(role));

          return (
            <div
              key={role}
              data-testid={`escrow-role-${role}`}
              data-bound={bound ? "true" : "false"}
              className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={`w-3.5 shrink-0 text-center font-bold ${
                    bound ? "text-success" : "text-text-muted"
                  }`}
                >
                  {bound ? "✓" : "○"}
                </span>
                <span
                  className={`shrink-0 font-semibold ${
                    isMeRole ? "text-accent" : "text-text-primary"
                  }`}
                >
                  {roleLabelFor(role)}:
                </span>
                <bdi className="min-w-0 truncate text-text-secondary">
                  {resolvedSlotLabel}
                </bdi>
              </div>
              <span
                dir="ltr"
                translate={xonly ? "no" : undefined}
                className="min-w-0 font-mono text-[10px] text-text-muted [overflow-wrap:anywhere]"
              >
                {xonly
                  ? shortenMiddle(xonly, 8, 6)
                  : bound
                    ? e("roles.bound")
                    : e("roles.open")}
              </span>
            </div>
          );
        })}
      </div>

      {/* Settled Transaction Strip */}
      {effectiveSettlementTxid && (
        <div
          data-testid="escrow-settlement-box"
          className="mt-2.5 rounded-xl border border-success/30 bg-success/10 p-2.5 text-xs"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
            <span className="font-semibold text-success">{e("card.settlementTx")}</span>
            {settlementLink && (
              <a
                {...externalLinkProps(settlementLink)}
                data-testid="escrow-settlement-link"
                dir="ltr"
                translate="no"
                className="text-[11px] font-medium text-link underline decoration-dotted"
              >
                {shortenMiddle(effectiveSettlementTxid, 8, 8)}
              </a>
            )}
          </div>
          <div
            dir="ltr"
            translate="no"
            data-testid="escrow-settlement-txid"
            className="mt-1 min-w-0 font-mono text-[11px] text-text-primary [overflow-wrap:anywhere]"
          >
            {effectiveSettlementTxid}
          </div>
        </div>
      )}

      {/* Dispute Reason & WISP 501/503 SHA-256 Evidence Links */}
      {(effectiveState === "disputed" || effectiveDispute) && (
        <div
          data-testid="escrow-dispute-panel"
          className="mt-2.5 rounded-xl border border-danger/35 bg-danger/10 p-2.5 text-xs"
        >
          <div className="font-semibold text-danger-ink">
            {e("dispute.bannerTitle", {
              role: roleLabelFor(
                effectiveDispute?.openedBy ??
                  scopedView?.disputeOpenedBy ??
                  summary?.disputeOpenedBy ??
                  "buyer",
              ),
            })}
          </div>
          {(effectiveDispute?.reason ??
            scopedView?.disputeReason ??
            summary?.disputeReason) && (
            <p
              data-testid="escrow-dispute-reason-text"
              className="m-0 mt-1 text-xs leading-snug text-text-primary [overflow-wrap:anywhere]"
            >
              <bdi>
                {effectiveDispute?.reason ??
                  scopedView?.disputeReason ??
                  summary?.disputeReason}
              </bdi>
            </p>
          )}

          <div className="mt-2 border-t border-danger/20 pt-2">
            <div className="text-[11px] font-semibold text-text-secondary">
              {e("dispute.evidenceHeading")}
            </div>
            {effectiveDispute && effectiveDispute.evidence.length > 0 ? (
              <ul
                data-testid="escrow-evidence-list"
                className="m-0 mt-1.5 list-none space-y-2 p-0"
              >
                {effectiveDispute.evidence.map((ev, idx) => {
                  const verifyState = verifiedEvidenceMap[idx];
                  return (
                    <li
                      key={`${ev.fileId}-${idx}`}
                      data-testid={`escrow-evidence-item-${idx}`}
                      className="rounded-lg border border-border bg-surface-alt/90 p-2"
                    >
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
                        <bdi className="min-w-0 font-medium text-text-primary [overflow-wrap:anywhere]">
                          {ev.name}
                        </bdi>
                        <span
                          dir="ltr"
                          translate="no"
                          className="rounded bg-sidebar-bg px-1.5 py-0.5 font-mono text-[10px] text-text-muted [overflow-wrap:anywhere]"
                        >
                          {ev.fileId}
                        </span>
                      </div>
                      <div
                        dir="ltr"
                        translate="no"
                        data-testid={`escrow-evidence-hash-${idx}`}
                        className="mt-1 min-w-0 font-mono text-[10px] text-text-secondary [overflow-wrap:anywhere]"
                      >
                        {ev.sha256}
                      </div>
                      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
                        <CopyInlineButton
                          value={ev.sha256}
                          label={e("actions.copyHash")}
                          copiedLabel={e("actions.copied")}
                          testId={`escrow-evidence-copy-${idx}`}
                        />
                        <label className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-surface-alt px-2 py-1 text-[11px] font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer focus-within:outline-2 focus-within:outline-accent">
                          <span>{e("actions.verifyFile")}</span>
                          <input
                            type="file"
                            data-testid={`escrow-evidence-verify-${idx}`}
                            className="sr-only"
                            onChange={(evChange) =>
                              void verifyEvidenceFile(idx, ev.sha256, evChange)
                            }
                          />
                        </label>
                        {verifyState && (
                          <span
                            data-testid={`escrow-evidence-status-${idx}`}
                            data-verified={verifyState === "match" ? "true" : "false"}
                            className={`text-[11px] font-semibold ${
                              verifyState === "match" ? "text-success" : "text-danger-ink"
                            }`}
                          >
                            {verifyState === "match"
                              ? `✓ ${e("dispute.verifiedMatch")}`
                              : `✕ ${e("dispute.verifiedMismatch")}`}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="m-0 mt-1 text-[11px] text-text-muted">
                {e("dispute.evidenceEmpty")}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Pending 1-of-2 Co-sign Proposal Banner */}
      {!security.blocked &&
        security.verified &&
        activeProposal &&
        effectiveState !== "settled" &&
        effectiveState !== "cancelled" && (
          <div
            data-testid="escrow-cosign-banner"
            className="mt-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-1">
              <span className="font-semibold text-warn-ink">
                {e("cosign.pendingTitle")}
              </span>
              <span className="text-[11px] text-text-secondary">
                {proposalIntentLabel}
              </span>
            </div>
            <p className="m-0 mt-1 text-[11px] text-text-secondary">
              {proposalInfo.alreadySignedByMe
                ? e("cosign.awaitingPeer")
                : e("cosign.reviewPrompt")}
            </p>
            <OutputBreakdownBox
              outputs={activeProposal.outputs}
              feeSats={activeProposal.feeSats}
              e={e}
              language={language}
              testIdPrefix="escrow-cosign"
            />
            {proposalInfo.canCosign && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  data-testid="escrow-action-cosign"
                  loading={busyAction === "confirm"}
                  onClick={() =>
                    void openConfirmFor({
                      kind: "cosign",
                      method: proposalInfo.cosignMethod,
                      proposal: activeProposal,
                    })
                  }
                >
                  {e("actions.cosignBroadcast")}
                </Button>
              </div>
            )}
          </div>
        )}

      {/* Pending WISP 406 Remote ownerChat Approval Banner */}
      {!security.blocked && security.verified && pendingOwnerApproval && (
        <div
          data-testid="escrow-pending-owner-banner"
          className="mt-2.5 rounded-xl border border-accent/40 bg-accent/10 p-2.5 text-xs"
        >
          <div className="font-semibold text-accent [overflow-wrap:anywhere]">
            {e("ownerApproval.awaitingOwner", {
              id: pendingOwnerApproval.approvalId,
            })}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-text-muted [overflow-wrap:anywhere]">
            {fillNodes(e("ownerApproval.nonceLabel"), {
              nonce: (
                <bdi dir="ltr" translate="no">
                  {pendingOwnerApproval.nonce}
                </bdi>
              ),
            })}
          </div>
          <OutputBreakdownBox
            outputs={pendingOwnerApproval.outputs}
            feeSats={pendingOwnerApproval.feeSats}
            e={e}
            language={language}
            testIdPrefix="escrow-owner-approval"
          />
          <div className="mt-2">
            <Button
              variant="primary"
              data-testid="escrow-action-complete-approved"
              loading={busyAction === "owner-complete"}
              onClick={() => void completeOwnerApproved()}
            >
              {e("actions.completeApproved")}
            </Button>
          </div>
        </div>
      )}

      {/* Role-Aware Interactive Action Bar (HARD-HIDDEN when security.blocked) */}
      {!security.blocked &&
        (canJoinBuyer ||
          canJoinSeller ||
          canJoinArbitrator ||
          canFund ||
          effectiveState === "funded_mempool" ||
          canRelease ||
          canRefund ||
          canOpenDispute ||
          canArbitrate ||
          canSweepPayout ||
          canCancel) && (
          <div
            data-testid="escrow-actions"
            className="mt-2.5 flex min-w-0 flex-wrap items-center gap-2"
          >
            {canJoinBuyer && (
              <Button
                variant="primary"
                data-testid="escrow-action-join-buyer"
                loading={busyAction === "join-buyer"}
                onClick={() => void submitJoinRole("buyer")}
              >
                {e("actions.joinBuyer")}
              </Button>
            )}
            {canJoinSeller && (
              <Button
                variant={canJoinBuyer ? "secondary" : "primary"}
                data-testid="escrow-action-join-seller"
                loading={busyAction === "join-seller"}
                onClick={() => void submitJoinRole("seller")}
              >
                {e("actions.joinSeller")}
              </Button>
            )}
            {canJoinArbitrator && (
              <Button
                variant={canJoinBuyer || canJoinSeller ? "secondary" : "primary"}
                data-testid="escrow-action-join-arbitrator"
                loading={busyAction === "join-arbitrator"}
                onClick={() => void submitJoinRole("arbitrator")}
              >
                {e("actions.joinArbitrator")}
              </Button>
            )}
            {canSweepPayout && (
              <Button
                variant="primary"
                data-testid="escrow-action-sweep"
                onClick={() => {
                  setSweepError(null);
                  setSweepPreview(null);
                  setSweepModalOpen(true);
                }}
              >
                {e("actions.sweepPayout")}
              </Button>
            )}
            {canFund && (
              <Button
                variant="primary"
                data-testid="escrow-action-fund"
                onClick={() => {
                  setFundError(null);
                  setFundPreview(null);
                  setFundModalOpen(true);
                }}
              >
                {e("actions.fundEscrow", { network: networkLabel })}
              </Button>
            )}
            {effectiveState === "funded_mempool" && (
              <Button
                variant="secondary"
                data-testid="escrow-action-refresh"
                loading={busyAction === "refresh"}
                onClick={() => {
                  setBusyAction("refresh");
                  void refreshView(true).finally(() => setBusyAction(null));
                }}
              >
                {e("actions.checkDeposit")}
              </Button>
            )}
            {canRelease && (
              <Button
                variant="primary"
                data-testid="escrow-action-release"
                loading={busyAction === "preview" && confirmModal?.kind === "release"}
                onClick={() => void openConfirmFor({ kind: "release" })}
              >
                {e("actions.releaseSeller")}
              </Button>
            )}
            {canRefund && (
              <Button
                variant="primary"
                data-testid="escrow-action-refund"
                loading={busyAction === "preview" && confirmModal?.kind === "refund"}
                onClick={() => void openConfirmFor({ kind: "refund" })}
              >
                {e("actions.refundBuyer")}
              </Button>
            )}
            {canArbitrate && (
              <>
                <Button
                  variant="primary"
                  data-testid="escrow-action-award-seller"
                  onClick={() =>
                    void openConfirmFor({ kind: "arbitrate", award: "seller" })
                  }
                >
                  {e("actions.awardSeller")}
                </Button>
                <Button
                  variant="secondary"
                  data-testid="escrow-action-award-buyer"
                  onClick={() =>
                    void openConfirmFor({ kind: "arbitrate", award: "buyer" })
                  }
                >
                  {e("actions.awardBuyer")}
                </Button>
              </>
            )}
            {canOpenDispute && (
              <Button
                variant="danger"
                data-testid="escrow-action-dispute"
                onClick={() => {
                  setDisputeError(null);
                  setDisputeModalOpen(true);
                }}
              >
                {e("actions.openDispute")}
              </Button>
            )}
            {canCancel && (
              <Button
                variant="secondary"
                data-testid="escrow-action-cancel"
                loading={busyAction === "cancel"}
                onClick={() => void handleCancelEscrow()}
              >
                {e("actions.cancelEscrow")}
              </Button>
            )}
          </div>
        )}

      {sweptTxid && (
        <div
          data-testid="escrow-swept-banner"
          className="mt-2 rounded-xl border border-success/35 bg-success/10 px-2.5 py-1.5 text-xs text-success [overflow-wrap:anywhere]"
        >
          {e("sweep.doneTx", { txid: shortenMiddle(sweptTxid, 10, 8) })}
        </div>
      )}

      {!security.blocked && (canJoinBuyer || canJoinSeller || canJoinArbitrator) && (
        <div className="mt-2 min-w-0">
          <button
            type="button"
            data-testid="escrow-custom-payout-toggle"
            aria-expanded={customPayoutOpen}
            onClick={() => {
              setJoinError(null);
              setCustomPayoutOpen((prev) => !prev);
            }}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-text-muted hover:text-text-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
          >
            <span>{e("join.customPayoutToggle")}</span>
            <span aria-hidden="true">{customPayoutOpen ? "▴" : "▾"}</span>
          </button>
          {customPayoutOpen && (
            <div
              data-testid="escrow-custom-payout-box"
              className="mt-1.5 space-y-1 rounded-xl border border-border bg-surface-alt/60 p-2.5 text-xs"
            >
              <label
                htmlFor={customPayoutInputId}
                className="block text-[11px] font-medium text-text-secondary"
              >
                {e("join.payoutLabel", { network: networkLabel })}
              </label>
              <input
                id={customPayoutInputId}
                type="text"
                dir="ltr"
                translate="no"
                data-testid="escrow-join-payout"
                value={joinPayout}
                onChange={(ev) => {
                  setJoinError(null);
                  setJoinPayout(ev.target.value);
                }}
                placeholder={e(
                  isMainnet ? "join.payoutPlaceholderMainnet" : "join.payoutPlaceholder",
                )}
                className={`${fieldInput} font-mono text-xs`}
              />
              <p className="m-0 text-[11px] text-text-muted">{e("join.payoutHint")}</p>
              {joinError && (
                <p
                  role="alert"
                  data-testid="escrow-join-error"
                  className="m-0 text-xs text-danger-ink [overflow-wrap:anywhere]"
                  dir={ownDirection(joinError)}
                >
                  {joinError}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {actionError && (
        <p
          role="alert"
          data-testid="escrow-action-error"
          className="m-0 mt-2 text-xs text-danger-ink [overflow-wrap:anywhere]"
          dir={ownDirection(actionError)}
        >
          {actionError}
        </p>
      )}

      {/* Expandable Contract Details + Footer (time & delivery marks) */}
      <div className="mt-2 border-t border-text-primary/10 pt-1.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-[11px] text-text-secondary">
          <button
            type="button"
            data-testid="escrow-details-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 font-medium text-text-secondary hover:text-text-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
          >
            <span>{e("card.detailsToggle")}</span>
            <span aria-hidden="true">{detailsOpen ? "▴" : "▾"}</span>
          </button>
          {(time || marks) && (
            <span className="ms-auto flex shrink-0 items-center gap-[3px] text-[11px]">
              {time}
              {marks}
            </span>
          )}
        </div>

        {detailsOpen && (
          <div
            data-testid="escrow-details-panel"
            className="mt-1.5 space-y-1 text-[11px] text-text-secondary"
          >
            <div className="min-w-0">
              <span className="font-semibold">{e("card.termsHash")}: </span>
              <span
                dir="ltr"
                translate="no"
                data-testid="escrow-terms-hash"
                className="font-mono text-[10px] [overflow-wrap:anywhere]"
              >
                {effectiveTermsHash}
              </span>
            </div>
            {effectiveFundingTxid && (
              <div className="min-w-0">
                <span className="font-semibold">{e("card.fundingTx")}: </span>
                {fundingLink ? (
                  <a
                    {...externalLinkProps(fundingLink)}
                    dir="ltr"
                    translate="no"
                    className="font-mono text-[10px] text-link underline decoration-dotted [overflow-wrap:anywhere]"
                  >
                    {effectiveFundingTxid}
                    {effectiveFundingVout !== undefined ? `:${effectiveFundingVout}` : ""}
                  </a>
                ) : (
                  <span
                    dir="ltr"
                    translate="no"
                    className="font-mono text-[10px] [overflow-wrap:anywhere]"
                  >
                    {effectiveFundingTxid}
                    {effectiveFundingVout !== undefined ? `:${effectiveFundingVout}` : ""}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Modal 2: Fund Taproot Escrow Sheet (on the escrow's own network) */}
      {fundModalOpen && !security.blocked && security.verified && security.derivedAddress && (
        <EscrowModalFrame
          testId="escrow-fund-modal"
          titleId={modalTitleId}
          onClose={() => {
            setFundModalOpen(false);
            setFundPreview(null);
          }}
          dir={dir}
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <h2 id={modalTitleId} className="m-0 text-base font-semibold">
              {e("fund.modalTitle", { network: networkLabel })}
            </h2>
            <span
              className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${
                isMainnet
                  ? "border-amber-500/45 bg-amber-500/15 font-bold tracking-wide text-warn-ink"
                  : "border-accent/30 bg-accent/10 text-accent"
              }`}
            >
              {isMainnet ? e("card.mainnetBetaBadge") : networkLabel}
            </span>
          </div>

          <p
            data-testid="escrow-fund-amount"
            className="m-0 mt-1.5 text-sm font-semibold tabular-nums text-text-primary"
          >
            {e(isMainnet ? "fund.amountExactMainnet" : "fund.amountExact", {
              sats: formatEscrowSats(depositTargetSats, language),
            })}
          </p>

          {/* Verified QR Code + Address */}
          <div className="mt-3 flex flex-col items-center gap-2.5 rounded-xl border border-border bg-surface-alt/70 p-3">
            <div
              data-testid="escrow-fund-qr"
              className="rounded-xl bg-white p-3 max-w-full forced-color-adjust-none [&_svg]:max-w-full [&_svg]:h-auto"
            >
              <QRCodeSVG
                value={`bitcoin:${security.derivedAddress}?amount=${(depositTargetSats / 100_000_000).toFixed(8).replace(/\.?0+$/, "")}`}
                size={176}
                marginSize={2}
                title={e("fund.qrTitle")}
                bgColor="#ffffff"
                fgColor="#0b0f1a"
                level="M"
              />
            </div>
            <div
              dir="ltr"
              translate="no"
              data-testid="escrow-fund-address"
              className="w-full min-w-0 rounded-lg bg-sidebar-bg px-2.5 py-2 text-center font-mono text-xs text-text-primary [overflow-wrap:anywhere]"
            >
              {security.derivedAddress}
            </div>
            <CopyInlineButton
              value={security.derivedAddress}
              label={e("actions.copyAddress")}
              copiedLabel={e("actions.copied")}
              testId="escrow-fund-copy"
            />
          </div>

          {isMainnet ? (
            <div
              data-testid="escrow-fund-mainnet-hint"
              className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-warn-ink"
            >
              <p className="m-0">{e("fund.mainnetHint")}</p>
            </div>
          ) : (
            <div
              data-testid="escrow-fund-faucet-hint"
              className="mt-3 rounded-lg border border-border bg-surface-alt/50 p-2.5 text-xs text-text-secondary"
            >
              <p className="m-0">{e("fund.faucetHint", { network: networkLabel })}</p>
              {faucetUrl && (
                <a
                  {...externalLinkProps(faucetUrl)}
                  data-testid="escrow-fund-faucet-link"
                  className="mt-1 inline-block font-medium text-link underline decoration-dotted"
                >
                  {e("fund.faucetLink", { network: networkLabel })}
                </a>
              )}
            </div>
          )}

          {/* Optional Raw Signed Tx Hex Input */}
          <div className="mt-3 space-y-1">
            <label
              htmlFor={`${fieldId}-raw-tx`}
              className="block text-xs font-medium text-text-secondary"
            >
              {e("fund.rawTxLabel")}
            </label>
            <textarea
              id={`${fieldId}-raw-tx`}
              dir="ltr"
              translate="no"
              rows={2}
              data-testid="escrow-fund-raw-tx"
              value={fundRawTx}
              onChange={(ev) => {
                setFundRawTx(ev.target.value);
                setFundPreview(null);
              }}
              placeholder={e("fund.rawTxPlaceholder")}
              className={`${fieldInput} font-mono text-xs [overflow-wrap:anywhere]`}
            />
          </div>

          {/* WISP 406 Human Confirmation Preview */}
          {fundPreview && (
            <div
              data-testid="escrow-wisp406-confirm"
              className="mt-3 rounded-xl border border-accent/40 bg-accent/10 p-3 text-xs"
            >
              <div className="font-semibold text-accent">
                {e("ownerApproval.confirmBody")}
              </div>
              <OutputBreakdownBox
                outputs={fundPreview.outputs}
                feeSats={fundPreview.feeSats}
                e={e}
                language={language}
                testIdPrefix="escrow-fund-preview"
              />
            </div>
          )}

          {fundError && (
            <p
              role="alert"
              data-testid="escrow-fund-error"
              className="m-0 mt-2 text-xs text-danger-ink [overflow-wrap:anywhere]"
              dir={ownDirection(fundError)}
            >
              {fundError}
            </p>
          )}

          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setFundModalOpen(false);
                setFundPreview(null);
              }}
            >
              {e("actions.close")}
            </Button>
            <Button
              variant="secondary"
              data-testid="escrow-fund-check-btn"
              loading={busyAction === "refresh"}
              onClick={() => {
                setBusyAction("refresh");
                void refreshView(true).finally(() => setBusyAction(null));
              }}
            >
              {e("actions.checkDeposit")}
            </Button>
            {fundPreview ? (
              <Button
                variant="primary"
                data-testid="escrow-wisp406-approve"
                loading={busyAction === "fund"}
                onClick={() => void initiateFund(true)}
              >
                {e("actions.confirmBroadcast")}
              </Button>
            ) : (
              <Button
                variant="primary"
                data-testid={
                  fundRawTx.trim()
                    ? "escrow-fund-raw-btn"
                    : "escrow-fund-wallet-btn"
                }
                loading={busyAction === "fund"}
                onClick={() => void initiateFund(false)}
              >
                {fundRawTx.trim()
                  ? e("fund.broadcastRaw")
                  : e(
                      isMainnet
                        ? "actions.fundFromWalletMainnet"
                        : "actions.fundFromWallet",
                    )}
              </Button>
            )}
          </div>
        </EscrowModalFrame>
      )}

      {/* Modal 3: Release / Refund / Co-sign / Arbitrate WISP 406 Confirmation */}
      {confirmModal && !security.blocked && security.verified && (
        <EscrowModalFrame
          testId="escrow-action-modal"
          titleId={modalTitleId}
          onClose={() => {
            setConfirmModal(null);
            setConfirmPreview(null);
          }}
          dir={dir}
        >
          <h2 id={modalTitleId} className="m-0 text-base font-semibold">
            {e("ownerApproval.confirmTitle", {
              action:
                confirmModal.kind === "release"
                  ? e("actions.releaseSeller")
                  : confirmModal.kind === "refund"
                    ? e("actions.refundBuyer")
                    : confirmModal.kind === "cosign"
                      ? e("actions.cosignBroadcast")
                      : confirmModal.award === "seller"
                        ? e("actions.awardSeller")
                        : e("actions.awardBuyer"),
            })}
          </h2>
          <p className="m-0 mt-1.5 text-xs text-text-secondary">
            {e("ownerApproval.confirmBody")}
          </p>

          {confirmPreview && (
            <div className="mt-3">
              <div className="text-xs font-semibold tabular-nums text-text-primary">
                {e(
                  isMainnet
                    ? "ownerApproval.totalAmountMainnet"
                    : "ownerApproval.totalAmount",
                  {
                    sats: formatEscrowSats(confirmPreview.amountSats, language),
                  },
                )}
              </div>
              <OutputBreakdownBox
                outputs={confirmPreview.outputs}
                feeSats={confirmPreview.feeSats}
                e={e}
                language={language}
                testIdPrefix="escrow-confirm"
              />
            </div>
          )}

          {/* What the confirm's disabled button points to when its preview failed. */}
          <div id={`${fieldId}-confirm-error`}>
          {confirmError && (
            <p
              role="alert"
              data-testid="escrow-confirm-error"
              className="m-0 mt-2 text-xs text-danger-ink [overflow-wrap:anywhere]"
              dir={ownDirection(confirmError)}
            >
              {confirmError}
            </p>
          )}
          </div>

          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setConfirmModal(null);
                setConfirmPreview(null);
              }}
            >
              {e("actions.cancel")}
            </Button>
            <Button
              variant="primary"
              data-testid="escrow-confirm-submit"
              disabled={!confirmPreview}
              aria-describedby={
                !confirmPreview && confirmError ? `${fieldId}-confirm-error` : undefined
              }
              loading={busyAction === "confirm" || busyAction === "preview"}
              onClick={() => void executeConfirmedAction()}
            >
              {confirmModal.kind === "cosign"
                ? e("actions.cosignBroadcast")
                : e("actions.confirmAction")}
            </Button>
          </div>
        </EscrowModalFrame>
      )}

      {/* Modal 4: Open Dispute with WISP 501 / 503 SHA-256 Evidence */}
      {disputeModalOpen && !security.blocked && security.verified && (
        <EscrowModalFrame
          testId="escrow-dispute-modal"
          titleId={modalTitleId}
          onClose={() => setDisputeModalOpen(false)}
          dir={dir}
        >
          <h2 id={modalTitleId} className="m-0 text-base font-semibold">
            {e("dispute.modalTitle")}
          </h2>
          <p className="m-0 mt-1.5 text-xs leading-relaxed text-text-secondary">
            {e("dispute.modalBody")}
          </p>

          <div className="mt-3 space-y-1.5">
            <label
              htmlFor={`${fieldId}-reason`}
              className="block text-xs font-medium text-text-primary"
            >
              {e("dispute.reasonLabel")}
            </label>
            <textarea
              id={`${fieldId}-reason`}
              rows={3}
              data-testid="escrow-dispute-reason"
              value={disputeReason}
              onChange={(ev) => setDisputeReason(ev.target.value)}
              placeholder={e("dispute.reasonPlaceholder")}
              className={fieldInput}
            />
          </div>

          {/* Local File SHA-256 + Statement SHA-256 + WISP 501/503 Ref */}
          <div
            ref={evidenceBoxRef}
            className="mt-3 space-y-2 rounded-xl border border-border bg-surface-alt/60 p-3 text-xs"
          >
            <div className="font-semibold text-text-primary">
              {e("dispute.evidenceHeading")}
            </div>

            <div>
              <label className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-border bg-sidebar-bg px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover cursor-pointer focus-within:outline-2 focus-within:outline-accent">
                <span>{e("dispute.attachFile")}</span>
                <input
                  type="file"
                  data-testid="escrow-dispute-file-input"
                  className="sr-only"
                  onChange={(ev) => void handleEvidenceFileAttach(ev)}
                />
              </label>
            </div>

            <div className="flex min-w-0 flex-wrap items-end gap-1.5">
              <div className="flex-1 min-w-[160px] space-y-1">
                <label htmlFor={`${fieldId}-statement`} className={EVIDENCE_FIELD_LABEL}>
                  {e("labels.disputeStatement")}
                </label>
                <input
                  id={`${fieldId}-statement`}
                  type="text"
                  data-testid="escrow-dispute-statement-input"
                  value={disputeStatement}
                  onChange={(ev) => setDisputeStatement(ev.target.value)}
                  placeholder={e("dispute.statementPlaceholder")}
                  className={`${fieldInput} text-xs`}
                />
              </div>
              <Button
                variant="secondary"
                data-testid="escrow-dispute-statement-add"
                onClick={handleAddStatementEvidence}
              >
                {e("dispute.addStatement")}
              </Button>
            </div>

            <div className="space-y-1.5 border-t border-border/70 pt-2">
              <div className="flex min-w-0 flex-wrap gap-1.5">
                <div className="flex-1 min-w-[130px] space-y-1">
                  <label htmlFor={`${fieldId}-file-id`} className={EVIDENCE_FIELD_LABEL}>
                    {e("labels.disputeFileId")}
                  </label>
                  <input
                    id={`${fieldId}-file-id`}
                    type="text"
                    dir="ltr"
                    translate="no"
                    data-testid="escrow-dispute-fileid-input"
                    value={manualFileId}
                    onChange={(ev) => setManualFileId(ev.target.value)}
                    placeholder={e("dispute.evidenceFileIdPlaceholder")}
                    className={`${fieldInput} font-mono text-xs`}
                  />
                </div>
                <div className="flex-1 min-w-[130px] space-y-1">
                  <label htmlFor={`${fieldId}-file-name`} className={EVIDENCE_FIELD_LABEL}>
                    {e("labels.disputeFileName")}
                  </label>
                  <input
                    id={`${fieldId}-file-name`}
                    type="text"
                    data-testid="escrow-dispute-filename-input"
                    value={manualFileName}
                    onChange={(ev) => setManualFileName(ev.target.value)}
                    placeholder={e("dispute.evidenceNamePlaceholder")}
                    className={`${fieldInput} text-xs`}
                  />
                </div>
              </div>
              <div className="flex min-w-0 flex-wrap items-end gap-1.5">
                <div className="flex-1 min-w-[180px] space-y-1">
                  <label htmlFor={`${fieldId}-hash`} className={EVIDENCE_FIELD_LABEL}>
                    {e("labels.disputeHash")}
                  </label>
                  <input
                    id={`${fieldId}-hash`}
                    type="text"
                    dir="ltr"
                    translate="no"
                    data-testid="escrow-dispute-hash-input"
                    value={manualSha256}
                    onChange={(ev) => setManualSha256(ev.target.value)}
                    placeholder={e("dispute.evidenceHashPlaceholder")}
                    className={`${fieldInput} font-mono text-xs`}
                  />
                </div>
                <Button
                  variant="secondary"
                  data-testid="escrow-dispute-hash-add"
                  onClick={handleAddManualHash}
                >
                  {e("dispute.addEvidenceHash")}
                </Button>
              </div>
            </div>

            {stagedEvidence.length > 0 && (
              <ul
                data-testid="escrow-dispute-staged-list"
                className="m-0 list-none space-y-1.5 p-0 pt-1"
              >
                {stagedEvidence.map((item, idx) => (
                  <li
                    key={`${item.fileId}-${idx}`}
                    data-testid={`escrow-dispute-staged-${idx}`}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-sidebar-bg px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-text-primary">
                        {item.name}
                      </div>
                      <div
                        dir="ltr"
                        translate="no"
                        className="font-mono text-[10px] text-text-muted [overflow-wrap:anywhere]"
                      >
                        {item.sha256}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid={`escrow-dispute-staged-remove-${idx}`}
                      aria-label={e("labels.removeEvidence", { name: item.name })}
                      onClick={() => removeStagedEvidence(idx)}
                      className="tap-target shrink-0 rounded text-[11px] font-medium text-danger-ink hover:underline cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      {e("dispute.removeEvidence")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {disputeError && (
            <p
              role="alert"
              data-testid="escrow-dispute-error"
              className="m-0 mt-2 text-xs text-danger-ink [overflow-wrap:anywhere]"
              dir={ownDirection(disputeError)}
            >
              {disputeError}
            </p>
          )}

          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => setDisputeModalOpen(false)}
            >
              {e("actions.cancel")}
            </Button>
            <Button
              variant="danger"
              data-testid="escrow-dispute-submit"
              loading={busyAction === "dispute"}
              onClick={() => void submitDispute()}
            >
              {e("actions.submitDispute")}
            </Button>
          </div>
        </EscrowModalFrame>
      )}

      {/* Modal 5: BIP-341 Key-Path Sweep Payout Sheet */}
      {sweepModalOpen && !security.blocked && (
        <EscrowModalFrame
          testId="escrow-sweep-modal"
          titleId={modalTitleId}
          onClose={() => {
            setSweepModalOpen(false);
            setSweepPreview(null);
          }}
          dir={dir}
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <h2 id={modalTitleId} className="m-0 text-base font-semibold">
              {e("sweep.modalTitle")}
            </h2>
            <span className="rounded-md border border-accent/30 bg-accent/10 px-2 py-0.5 text-xs font-semibold text-accent">
              {networkLabel}
            </span>
          </div>
          <p className="m-0 mt-1.5 text-xs text-text-secondary">
            {e("sweep.body")}
          </p>

          {fallbackPayoutAddress && (
            <div className="mt-3 rounded-xl border border-border bg-surface-alt/60 p-2.5 text-xs">
              <div className="text-[11px] font-medium text-text-muted">
                {e("sweep.sourceLabel")}
              </div>
              <div
                dir="ltr"
                translate="no"
                data-testid="escrow-sweep-source"
                className="mt-0.5 font-mono text-xs text-text-primary [overflow-wrap:anywhere]"
              >
                {fallbackPayoutAddress}
              </div>
            </div>
          )}

          <div className="mt-3 space-y-1">
            <label
              htmlFor={sweepAddressInputId}
              className="block text-xs font-medium text-text-secondary"
            >
              {e("sweep.addressLabel", { network: networkLabel })}
            </label>
            <input
              id={sweepAddressInputId}
              type="text"
              dir="ltr"
              translate="no"
              data-testid="escrow-sweep-address"
              value={sweepToAddress}
              onChange={(ev) => {
                setSweepError(null);
                setSweepPreview(null);
                setSweepToAddress(ev.target.value);
              }}
              placeholder={e(
                isMainnet ? "sweep.addressPlaceholderMainnet" : "sweep.addressPlaceholder",
              )}
              className={`${fieldInput} font-mono text-xs`}
            />
          </div>

          {sweepPreview && (
            <div
              data-testid="escrow-sweep-confirm"
              className="mt-3 rounded-xl border border-accent/40 bg-accent/10 p-3 text-xs"
            >
              <div className="font-semibold text-accent">
                {e("ownerApproval.confirmBody")}
              </div>
              <OutputBreakdownBox
                outputs={sweepPreview.outputs}
                feeSats={sweepPreview.feeSats}
                e={e}
                language={language}
                testIdPrefix="escrow-sweep-preview"
              />
            </div>
          )}

          {sweepError && (
            <p
              role="alert"
              data-testid="escrow-sweep-error"
              className="m-0 mt-2 text-xs text-danger-ink [overflow-wrap:anywhere]"
              dir={ownDirection(sweepError)}
            >
              {sweepError}
            </p>
          )}

          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setSweepModalOpen(false);
                setSweepPreview(null);
              }}
            >
              {e("actions.close")}
            </Button>
            {sweepPreview ? (
              <Button
                variant="primary"
                data-testid="escrow-sweep-approve"
                loading={busyAction === "sweep"}
                onClick={() => void initiateSweep(true)}
              >
                {e("actions.confirmBroadcast")}
              </Button>
            ) : (
              <Button
                variant="primary"
                data-testid="escrow-sweep-submit"
                loading={busyAction === "sweep"}
                onClick={() => void initiateSweep(false)}
              >
                {e("sweep.submit")}
              </Button>
            )}
          </div>
        </EscrowModalFrame>
      )}
    </div>
  );
}
