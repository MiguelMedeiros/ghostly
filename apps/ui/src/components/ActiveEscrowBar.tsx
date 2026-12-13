import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { EscrowNetwork, EscrowRole, EscrowState } from "@ghostly/core/plsEscrow";
import type { EscrowView } from "@ghostly/browser/engine/escrowOps";
import { engine } from "@ghostly/browser/platform/engine";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { focusLost } from "../lib/focus";
import { useEngineValue } from "../lib/engineState";
import { isolate } from "../lib/ownStatus";
import { settingsPath } from "../lib/settingsSections";
import {
  EscrowCard,
  type EscrowCardActionTrigger,
} from "./EscrowCard";
import {
  pickFeaturedEscrow,
  summaryToEscrowCard,
} from "./escrowCard/activeBarModel";
import {
  localizeEscrowError,
  useEscrowCardI18n,
  type EscrowCardKey,
} from "./escrowCard/i18n";
import {
  evaluateEscrowCardSecurity,
  formatEscrowSats,
  selectActionableProposal,
  type EscrowRoleKeysInput,
  type ExpectedEscrowContractParams,
} from "./escrowCard/verify";

const MINIMIZED_STORAGE_KEY = "ghostly_minimized_escrow_bars_v1";
const memoryMinimizedMap = new Map<string, string>();

// A filled button's edge in forced colors, as wallet/ui.tsx Button primary: its fill is gone there, and it would read
// as bare text beside the title.
const FILLED_FORCED_COLORS =
  "forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText]";

function readMinimizedToken(scopeKey: string): string | undefined {
  const mem = memoryMinimizedMap.get(scopeKey);
  if (mem !== undefined) return mem;
  try {
    const raw = sessionStorage.getItem(MINIMIZED_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const val = parsed?.[scopeKey];
    return typeof val === "string" ? val : undefined;
  } catch {
    return undefined;
  }
}

function writeMinimizedToken(scopeKey: string, token: string | null): void {
  if (token === null) {
    memoryMinimizedMap.delete(scopeKey);
  } else {
    memoryMinimizedMap.set(scopeKey, token);
  }
  try {
    const raw = sessionStorage.getItem(MINIMIZED_STORAGE_KEY);
    const parsed: Record<string, string> = raw
      ? (JSON.parse(raw) as Record<string, string>)
      : {};
    if (token === null) {
      delete parsed[scopeKey];
    } else {
      parsed[scopeKey] = token;
    }
    sessionStorage.setItem(MINIMIZED_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ephemeral fallback handled via memoryMinimizedMap.
  }
}

function isOpenPeer(peer: string | undefined): boolean {
  if (!peer) return true;
  const trimmed = peer.trim();
  return trimmed === "*" || trimmed.startsWith("open:");
}

export interface ActiveEscrowBarProps {
  linkId: string;
  returnFocus?: RefObject<HTMLElement | null>;
}

export function ActiveEscrowBar({ linkId, returnFocus }: ActiveEscrowBarProps) {
  const { e, language, dir } = useEscrowCardI18n();
  const nav = useAppNavigation();
  const mainnetBetaEnabled = useEngineValue(
    (state) => state?.settings.escrowMainnetBeta === true,
  );
  const scopedEscrows = useEngineValue((state) =>
    state?.escrows?.filter((item) => item.linkId === linkId),
  );

  const [selectedEscrowId, setSelectedEscrowId] = useState<string | undefined>(
    undefined,
  );
  const seenScopeRef = useRef<{ linkId: string; ids: Set<string> } | null>(null);

  useEffect(() => {
    const list = scopedEscrows ?? [];
    if (!seenScopeRef.current || seenScopeRef.current.linkId !== linkId) {
      seenScopeRef.current = {
        linkId,
        ids: new Set(list.map((item) => item.id)),
      };
      setSelectedEscrowId(undefined);
      return;
    }
    const prevIds = seenScopeRef.current.ids;
    const newlyCreatedMine = list.find(
      (item) =>
        !prevIds.has(item.id) &&
        item.myRole !== undefined &&
        item.state === "proposed",
    );
    for (const item of list) prevIds.add(item.id);
    if (newlyCreatedMine) {
      setSelectedEscrowId(newlyCreatedMine.id);
    }
  }, [scopedEscrows, linkId]);

  const { featured, selectable, selectedIndex } = useMemo(
    () => pickFeaturedEscrow(scopedEscrows, linkId, selectedEscrowId),
    [scopedEscrows, linkId, selectedEscrowId],
  );

  const [view, setView] = useState<EscrowView | null>(null);
  const [statusFetchedForKey, setStatusFetchedForKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [joiningRole, setJoiningRole] = useState<EscrowRole | null>(null);
  const [barError, setBarError] = useState<string | null>(null);
  const [requestedAction, setRequestedAction] =
    useState<EscrowCardActionTrigger | null>(null);
  const [minimizedSnapshot, setMinimizedSnapshot] = useState<{
    scopeKey: string;
    token: string;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const toggleBtnRef = useRef<HTMLButtonElement>(null);
  const restorePillRef = useRef<HTMLButtonElement>(null);
  const autoExpandedAlertIdRef = useRef<string | null>(null);

  const escrowId = featured?.id;
  const statusLoadKey = `${escrowId ?? ""}\n${linkId}\n${featured?.state ?? ""}\n${featured?.boundKeysCount ?? 0}`;
  const scopedView =
    view && view.id === escrowId && view.linkId === linkId ? view : null;
  const freshView =
    scopedView && (!featured || scopedView.updatedAt >= featured.updatedAt)
      ? scopedView
      : null;
  const effectiveState: EscrowState =
    freshView?.state ?? featured?.state ?? scopedView?.state ?? "proposed";
  const keysLoaded = !escrowId || statusFetchedForKey === statusLoadKey;

  useEffect(() => {
    setBarError(null);
  }, [escrowId, featured?.state]);

  useEffect(() => {
    setRequestedAction(null);
  }, [escrowId]);

  useEffect(() => {
    if (!escrowId) return;
    let active = true;
    void engine
      .call("escrowStatus", { id: escrowId, linkId })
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
    escrowId,
    linkId,
    statusLoadKey,
    featured?.updatedAt,
    featured?.state,
    featured?.activeProposalId,
    featured?.addressMismatch,
    featured?.disputeReason,
    featured?.boundKeysCount,
  ]);

  const cardModel = useMemo(
    () => (featured ? summaryToEscrowCard(featured, e) : null),
    [featured, e],
  );

  const roleKeys: EscrowRoleKeysInput | undefined = useMemo(() => {
    if (!scopedView) return undefined;
    return {
      buyerXonly: scopedView.roles.buyer.xonly,
      sellerXonly: scopedView.roles.seller.xonly,
      arbitratorXonly: scopedView.roles.arbitrator.xonly,
      buyerPayoutAddress: scopedView.roles.buyer.payoutAddress,
      sellerPayoutAddress: scopedView.roles.seller.payoutAddress,
      arbitratorPayoutAddress: scopedView.roles.arbitrator.payoutAddress,
    };
  }, [scopedView]);

  const expectedContract: ExpectedEscrowContractParams | undefined = useMemo(() => {
    const auth = scopedView ?? featured;
    if (!auth) return undefined;
    return {
      network: auth.network,
      collateralType: auth.collateralType,
      amountSats: auth.amountSats,
      sellerBondSats: auth.sellerBondSats,
      timelockBlocks: auth.timelockBlocks,
      termsHash: auth.termsHash,
    };
  }, [scopedView, featured]);

  const currentNetwork = (scopedView?.network ?? featured?.network) as
    | EscrowNetwork
    | undefined;
  const isMainnet = currentNetwork === "bitcoin";
  const isFundedOrLater =
    effectiveState === "funded_mempool" ||
    effectiveState === "funded_confirmed" ||
    effectiveState === "settling" ||
    effectiveState === "disputed" ||
    effectiveState === "settled";
  const allowMainnetForSecurity = isMainnet
    ? mainnetBetaEnabled || isFundedOrLater
    : mainnetBetaEnabled;

  const security = useMemo(() => {
    if (!cardModel || !featured) {
      return {
        blocked: false,
        code: undefined,
        verified: false,
        hasAllRoleKeys: false,
      };
    }
    return evaluateEscrowCardSecurity({
      card: cardModel,
      effectiveState,
      roleKeys,
      keysPending: !keysLoaded,
      expectedContract,
      engineRecomputedAddress:
        freshView?.recomputedAddress ??
        featured.recomputedAddress ??
        scopedView?.recomputedAddress,
      engineAddressMismatch: Boolean(
        scopedView?.addressMismatch || featured.addressMismatch,
      ),
      engineAddressMismatchReason:
        scopedView?.addressMismatchReason ?? featured.addressMismatchReason,
      allowMainnet: allowMainnetForSecurity,
    });
  }, [
    cardModel,
    featured,
    effectiveState,
    scopedView,
    freshView,
    roleKeys,
    keysLoaded,
    expectedContract,
    allowMainnetForSecurity,
  ]);
  const mainnetNeedsEnable =
    isMainnet &&
    !mainnetBetaEnabled &&
    !isFundedOrLater &&
    security.code === "mainnet_disabled";
  const hardSecurityAlert = security.blocked && !mainnetNeedsEnable;

  // Automatically surface the expanded red Security Block Banner once if an address mismatch latches!
  useEffect(() => {
    if (escrowId && hardSecurityAlert && autoExpandedAlertIdRef.current !== escrowId) {
      autoExpandedAlertIdRef.current = escrowId;
      setMinimizedSnapshot(null);
      writeMinimizedToken(`${linkId}\n${escrowId}`, null);
      setExpanded(true);
    }
  }, [escrowId, linkId, hardSecurityAlert]);

  // Close floating dropdown on Escape or outside pointerdown (ignoring portaled modal dialogs).
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      ev.stopPropagation();
      setExpanded(false);
      toggleBtnRef.current?.focus({ preventScroll: true });
    };
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[role="dialog"][aria-modal="true"]')
      ) {
        return;
      }
      setExpanded(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [expanded]);

  const myRole: EscrowRole | undefined = scopedView?.myRole ?? featured?.myRole;
  const myXonly = myRole && roleKeys
    ? myRole === "buyer"
      ? roleKeys.buyerXonly
      : myRole === "seller"
        ? roleKeys.sellerXonly
        : roleKeys.arbitratorXonly
    : undefined;
  const myPayoutAddress = myRole && roleKeys
    ? myRole === "buyer"
      ? roleKeys.buyerPayoutAddress
      : myRole === "seller"
        ? roleKeys.sellerPayoutAddress
        : roleKeys.arbitratorPayoutAddress
    : undefined;

  const { info: proposalInfo } = useMemo(
    () =>
      selectActionableProposal(
        [
          scopedView?.arbitratorProposal,
          scopedView?.clientProposal,
          scopedView?.activeProposal,
        ],
        myRole,
        myXonly,
        myPayoutAddress,
      ),
    [
      scopedView?.arbitratorProposal,
      scopedView?.clientProposal,
      scopedView?.activeProposal,
      myRole,
      myXonly,
      myPayoutAddress,
    ],
  );

  const buyerBound = Boolean(
    scopedView?.roles.buyer.xonly || featured?.roleSlots?.buyer.bound,
  );
  const sellerBound = Boolean(
    scopedView?.roles.seller.xonly || featured?.roleSlots?.seller.bound,
  );
  const arbitratorBound = Boolean(
    scopedView?.roles.arbitrator.xonly || featured?.roleSlots?.arbitrator.bound,
  );
  const buyerOpen = scopedView
    ? isOpenPeer(scopedView.roles.buyer.peer)
    : Boolean(featured?.roleSlots?.buyer.open);
  const sellerOpen = scopedView
    ? isOpenPeer(scopedView.roles.seller.peer)
    : (featured?.roleSlots?.seller.open ?? true);
  const arbitratorOpen = scopedView
    ? isOpenPeer(scopedView.roles.arbitrator.peer)
    : (featured?.roleSlots?.arbitrator.open ?? true);

  const canJoinBuyer =
    !security.blocked &&
    effectiveState === "proposed" &&
    !buyerBound &&
    (myRole === "buyer" || (myRole === undefined && buyerOpen));

  const canJoinSeller =
    !security.blocked &&
    effectiveState === "proposed" &&
    !sellerBound &&
    (myRole === "seller" || (myRole === undefined && sellerOpen));

  const canJoinArbitrator =
    !security.blocked &&
    effectiveState === "proposed" &&
    !arbitratorBound &&
    (myRole === "arbitrator" || (myRole === undefined && arbitratorOpen));

  const openJoinCount =
    (canJoinBuyer ? 1 : 0) +
    (canJoinSeller ? 1 : 0) +
    (canJoinArbitrator ? 1 : 0);

  const effectiveBondSats = scopedView?.sellerBondSats ?? featured?.sellerBondSats ?? 0;

  const canFund =
    !security.blocked &&
    security.verified &&
    Boolean(security.derivedAddress) &&
    effectiveState === "joined" &&
    (myRole === "buyer" || (myRole === "seller" && effectiveBondSats > 0));

  const canCosign =
    !security.blocked &&
    security.verified &&
    proposalInfo.canCosign &&
    effectiveState !== "settled" &&
    effectiveState !== "cancelled";

  const isSpendable =
    effectiveState === "funded_confirmed" || effectiveState === "settling";

  const canRelease =
    !security.blocked &&
    security.verified &&
    myRole === "buyer" &&
    (isSpendable || effectiveState === "disputed") &&
    !proposalInfo.canCosign &&
    !proposalInfo.alreadySignedByMe;

  const canRefund =
    !security.blocked &&
    security.verified &&
    myRole === "seller" &&
    (isSpendable || effectiveState === "disputed") &&
    !proposalInfo.canCosign &&
    !proposalInfo.alreadySignedByMe;

  const canArbitrate =
    !security.blocked &&
    security.verified &&
    myRole === "arbitrator" &&
    effectiveState === "disputed" &&
    !proposalInfo.alreadySignedByMe;

  const canSweep =
    !security.blocked &&
    effectiveState === "settled" &&
    Boolean(scopedView?.canSweepFallbackPayout ?? featured?.canSweepFallbackPayout);

  // Compute an action-turn token: if the user minimizes the bar, it stays minimized during passive updates
  // and automatically re-opens only when a new action requires their signature (or hardSecurityAlert triggers)!
  const myActionTurn = hardSecurityAlert
    ? "alert:blocked"
    : mainnetNeedsEnable
      ? "mainnet:disabled"
      : canJoinBuyer || canJoinSeller || canJoinArbitrator
        ? `join:${canJoinBuyer ? "b" : ""}${canJoinSeller ? "s" : ""}${canJoinArbitrator ? "a" : ""}`
        : canFund
          ? "fund"
          : canCosign
            ? `cosign:${scopedView?.activeProposal?.proposalId ?? featured?.activeProposalId ?? "active"}`
            : canArbitrate
              ? "arbitrate"
              : canRelease
                ? `release:${effectiveState}`
                : canRefund
                  ? `refund:${effectiveState}`
                  : canSweep
                    ? "sweep"
                    : "passive";

  const scopeKey = `${linkId}\n${escrowId ?? ""}`;
  const persistedMinToken = escrowId ? readMinimizedToken(scopeKey) : undefined;
  const activeMinToken =
    minimizedSnapshot?.scopeKey === scopeKey
      ? minimizedSnapshot.token
      : persistedMinToken;

  const isMinimized = useMemo(() => {
    if (!activeMinToken || hardSecurityAlert) return false;
    if (activeMinToken === myActionTurn) return true;
    // Stay minimized across passive non-actionable state changes unless the contract just settled or requires my signature!
    if (myActionTurn === "passive" && effectiveState !== "settled") {
      return true;
    }
    return false;
  }, [activeMinToken, myActionTurn, effectiveState, hardSecurityAlert]);

  const handleMinimize = () => {
    if (!escrowId) return;
    setExpanded(false);
    setMinimizedSnapshot({ scopeKey, token: myActionTurn });
    writeMinimizedToken(scopeKey, myActionTurn);
    requestAnimationFrame(() => {
      if (restorePillRef.current) {
        restorePillRef.current.focus({ preventScroll: true });
      } else if (focusLost()) {
        returnFocus?.current?.focus({ preventScroll: true });
      }
    });
  };

  // The pressed pill or Join button leaves the page; keep the focus in the bar on the ▾ toggle.
  const keepFocusInBar = () => {
    requestAnimationFrame(() => {
      if (focusLost()) toggleBtnRef.current?.focus({ preventScroll: true });
    });
  };

  const handleRestore = () => {
    if (!escrowId) return;
    setMinimizedSnapshot(null);
    writeMinimizedToken(scopeKey, null);
    keepFocusInBar();
  };

  const handleCycleEscrow = (delta: -1 | 1) => {
    if (selectable.length <= 1) return;
    const nextIdx =
      (selectedIndex + delta + selectable.length) % selectable.length;
    const nextItem = selectable[nextIdx];
    if (nextItem) {
      setSelectedEscrowId(nextItem.id);
    }
  };

  const handleQuickJoin = async (role: EscrowRole) => {
    if (!featured || security.blocked) return;
    setBarError(null);
    setJoiningRole(role);
    try {
      const res = await engine.call("escrowJoin", {
        linkId,
        id: featured.id,
        role,
      });
      if (res.escrow) setView(res.escrow);
    } catch (err) {
      setBarError(localizeEscrowError(err, e));
      setExpanded(true);
    } finally {
      setJoiningRole(null);
      keepFocusInBar();
    }
  };

  const triggerSeqRef = useRef<number>(0);
  const triggerCardAction = (kind: EscrowCardActionTrigger["kind"]) => {
    if (!featured) return;
    triggerSeqRef.current += 1;
    setExpanded(true);
    setRequestedAction({
      escrowId: featured.id,
      kind,
      seq: triggerSeqRef.current,
    });
  };

  if (!featured || !cardModel) return null;

  const effectiveNetwork = (scopedView?.network ?? featured.network) as EscrowNetwork;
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

  const boundKeysCount = freshView
    ? (freshView.roles.buyer.xonly ? 1 : 0) +
      (freshView.roles.seller.xonly ? 1 : 0) +
      (freshView.roles.arbitrator.xonly ? 1 : 0)
    : Math.max(
        featured.boundKeysCount ?? 1,
        scopedView
          ? (scopedView.roles.buyer.xonly ? 1 : 0) +
            (scopedView.roles.seller.xonly ? 1 : 0) +
            (scopedView.roles.arbitrator.xonly ? 1 : 0)
          : 0,
      );

  const stepLabel = hardSecurityAlert
    ? `✕ ${e("bar.blocked")}`
    : effectiveState === "proposed"
      ? e("bar.keysProgress", { count: boundKeysCount })
      : effectiveState === "joined"
        ? e("state.joined")
        : effectiveState === "funded_mempool"
          ? e("state.funded_mempool")
          : effectiveState === "funded_confirmed"
            ? e("state.funded_confirmed")
            : effectiveState === "settling"
              ? e("bar.settling")
              : effectiveState === "disputed"
                ? e("state.disputed")
                : effectiveState === "settled"
                  ? e("bar.settledCheck")
                  : e("state.cancelled");

  const stepPillClass = hardSecurityAlert
    ? "border-danger/50 bg-danger/15 text-danger-ink"
    : mainnetNeedsEnable
      ? "border-amber-500/45 bg-amber-500/15 text-warn-ink"
      : effectiveState === "settled" || effectiveState === "funded_confirmed"
        ? "border-success/35 bg-success/15 text-success"
        : effectiveState === "disputed"
          ? "border-danger/40 bg-danger/15 text-danger-ink"
          : effectiveState === "funded_mempool" || effectiveState === "settling"
            ? "border-amber-500/35 bg-amber-500/15 text-warn-ink"
            : effectiveState === "cancelled"
              ? "border-border bg-surface-alt text-text-muted"
              : "border-accent/35 bg-accent/15 text-accent";

  if (isMinimized) {
    return (
      <div
        dir={dir}
        data-testid="active-escrow-minimized-row"
        className="w-full min-w-0 shrink-0 border-b border-border bg-panel-header/95 px-3 py-1 max-md:px-2 flex items-center justify-end"
      >
        <button
          ref={restorePillRef}
          type="button"
          data-testid="active-escrow-restore-pill"
          data-card-id={featured.id}
          data-state={effectiveState}
          onClick={handleRestore}
          className="tap-target inline-flex min-h-8 max-md:min-h-[44px] max-w-full items-center gap-1.5 rounded-full border border-border bg-surface-alt/90 px-3 py-1 text-[11px] font-semibold text-text-secondary hover:border-accent/40 hover:text-accent cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
        >
          <span aria-hidden="true">
            {effectiveState === "settled" ? "✓" : "🔒"}
          </span>
          <span className="truncate">{e("bar.restorePill")}</span>
          {selectable.length > 1 && (
            <span className="shrink-0 tabular-nums text-[10px] text-text-muted">
              {e("bar.switcherLabel", {
                current: selectedIndex + 1,
                total: selectable.length,
              })}
            </span>
          )}
          <span
            className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-semibold ${stepPillClass}`}
          >
            {stepLabel}
          </span>
        </button>
      </div>
    );
  }

  const amountSats = scopedView?.amountSats ?? featured.amountSats;
  const titleText = scopedView?.title ?? featured.title;

  return (
    <div
      ref={containerRef}
      dir={dir}
      data-testid="active-escrow-bar"
      data-card-id={featured.id}
      data-state={effectiveState}
      data-network={effectiveNetwork}
      data-blocked={hardSecurityAlert ? "true" : undefined}
      data-expanded={expanded ? "true" : "false"}
      className={`relative z-20 w-full min-w-0 shrink-0 border-b ${
        hardSecurityAlert
          ? "border-danger/50 bg-danger/10"
          : effectiveState === "settled"
            ? "border-success/30 bg-panel-header"
            : "border-border bg-panel-header"
      }`}
    >
      <div className="flex min-h-[48px] w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 py-1.5 max-md:px-2">
        {/* Left: Lock/Status icon + Contract Title + Live Step Pill + Amount/Network */}
        <button
          type="button"
          data-testid="active-escrow-summary-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="tap-target flex min-w-0 flex-[1_1_9.5rem] max-md:min-h-[44px] items-center gap-2 overflow-hidden rounded-lg px-1 py-0.5 text-start hover:bg-surface-hover transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
        >
          <span
            aria-hidden="true"
            className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
              hardSecurityAlert
                ? "bg-danger/20 text-danger-ink"
                : effectiveState === "settled"
                  ? "bg-success/20 text-success"
                  : isMainnet
                    ? "bg-amber-500/20 text-warn-ink"
                    : "bg-accent/15 text-accent"
            }`}
          >
            {hardSecurityAlert ? "✕" : effectiveState === "settled" ? "✓" : "🔒"}
          </span>

          <div className="min-w-0 flex-1 overflow-hidden">
            <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
              <bdi
                data-testid="active-escrow-title"
                title={titleText}
                className="block min-w-0 truncate text-xs sm:text-[13px] font-semibold text-text-primary"
              >
                {titleText}
              </bdi>
              {isMainnet && (
                <span
                  data-testid="active-escrow-mainnet-badge"
                  className="inline-flex shrink-0 items-center rounded-md border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 text-[10px] leading-tight font-bold tracking-wide text-warn-ink"
                >
                  {e("bar.mainnetBetaBadge")}
                </span>
              )}
              <span
                data-testid="active-escrow-step"
                className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] leading-tight font-semibold ${stepPillClass}`}
              >
                {stepLabel}
              </span>
            </div>
            <div
              data-testid="active-escrow-meta"
              className="block min-w-0 truncate text-[11px] tabular-nums text-text-muted"
            >
              {e(isMainnet ? "bar.amountNetworkMainnet" : "bar.amountNetwork", {
                sats: formatEscrowSats(amountSats, language),
                network: isolate(networkLabel),
              })}
            </div>
          </div>
        </button>

        {/* Right: Multi-escrow Switcher + Primary 1-Click Role CTA + Expand/Collapse (▾/▴) + Minimize (✕) */}
        <div className="ms-auto flex max-w-full min-w-0 shrink-0 flex-wrap items-center justify-end gap-1">
          {selectable.length > 1 && (
            <div
              data-testid="active-escrow-switcher"
              className="inline-flex shrink-0 items-center rounded-lg border border-border bg-surface-alt/70 text-[11px] font-semibold tabular-nums text-text-secondary"
            >
              <button
                type="button"
                data-testid="active-escrow-prev"
                aria-label={e("bar.prevEscrow")}
                title={e("bar.prevEscrow")}
                onClick={() => handleCycleEscrow(-1)}
                className="tap-target grid h-7 w-6 max-md:h-[44px] max-md:w-8 place-items-center rounded-s-lg hover:bg-surface-hover hover:text-text-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
              >
                <span aria-hidden="true">‹</span>
              </button>
              <span
                data-testid="active-escrow-position"
                className="px-1 text-[10px] leading-none"
              >
                {e("bar.switcherLabel", {
                  current: selectedIndex + 1,
                  total: selectable.length,
                })}
              </span>
              <button
                type="button"
                data-testid="active-escrow-next"
                aria-label={e("bar.nextEscrow")}
                title={e("bar.nextEscrow")}
                onClick={() => handleCycleEscrow(1)}
                className="tap-target grid h-7 w-6 max-md:h-[44px] max-md:w-8 place-items-center rounded-e-lg hover:bg-surface-hover hover:text-text-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
              >
                <span aria-hidden="true">›</span>
              </button>
            </div>
          )}

          {mainnetNeedsEnable && (
            <button
              type="button"
              data-testid="active-escrow-enable-mainnet"
              onClick={() =>
                nav.open(settingsPath("privacy"), {
                  field: "settings-escrow-mainnet-beta",
                })
              }
              className="tap-target inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg border border-amber-500/45 bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-warn-ink hover:bg-amber-500/25 cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
            >
              {e("bar.enableInSettings")}
            </button>
          )}

          {/* On < 480px when > 1 open role exists, render a single Join ▾ button so mobile Arbitrators never mis-tap Join as Seller */}
          {!security.blocked && openJoinCount > 1 && (
            <button
              type="button"
              data-testid="active-escrow-choose-role"
              onClick={() => setExpanded(true)}
              className={`tap-target min-[480px]:hidden inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS}`}
            >
              <span>{e("bar.chooseRole")}</span>
              <span aria-hidden="true">▾</span>
            </button>
          )}

          {!security.blocked && canJoinBuyer && (
            <button
              type="button"
              data-testid="active-escrow-join-buyer"
              disabled={joiningRole !== null}
              onClick={() => void handleQuickJoin("buyer")}
              className={`tap-target min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-50 cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS} ${
                openJoinCount > 1 ? "hidden min-[480px]:inline-flex" : "inline-flex"
              }`}
            >
              {e("actions.joinBuyer")}
            </button>
          )}
          {!security.blocked && canJoinSeller && (
            <button
              type="button"
              data-testid="active-escrow-join-seller"
              disabled={joiningRole !== null}
              onClick={() => void handleQuickJoin("seller")}
              className={`tap-target min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg px-2.5 py-1 text-xs font-semibold disabled:opacity-50 cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${
                openJoinCount > 1 ? "hidden min-[480px]:inline-flex " : "inline-flex "
              }${
                canJoinBuyer
                  ? "border border-border bg-surface-alt text-text-primary hover:bg-surface-hover"
                  : `bg-accent text-on-accent hover:bg-accent-hover ${FILLED_FORCED_COLORS}`
              }`}
            >
              {e("actions.joinSeller")}
            </button>
          )}
          {!security.blocked && canJoinArbitrator && (
            <button
              type="button"
              data-testid="active-escrow-join-arbitrator"
              disabled={joiningRole !== null}
              onClick={() => void handleQuickJoin("arbitrator")}
              className={`tap-target min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg px-2.5 py-1 text-xs font-semibold disabled:opacity-50 cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${
                openJoinCount > 1 ? "hidden min-[480px]:inline-flex " : "inline-flex "
              }${
                canJoinBuyer || canJoinSeller
                  ? "border border-border bg-surface-alt text-text-primary hover:bg-surface-hover"
                  : `bg-accent text-on-accent hover:bg-accent-hover ${FILLED_FORCED_COLORS}`
              }`}
            >
              {e("actions.joinArbitrator")}
            </button>
          )}
          {!security.blocked && canFund && (
            <button
              type="button"
              data-testid="active-escrow-cta-fund"
              onClick={() => triggerCardAction("fund")}
              className={`tap-target inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS}`}
            >
              {e("bar.ctaFund")}
            </button>
          )}
          {!security.blocked && canCosign && (
            <button
              type="button"
              data-testid="active-escrow-cta-cosign"
              onClick={() => triggerCardAction("cosign")}
              className={`tap-target inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS}`}
            >
              {e("bar.ctaCosign")}
            </button>
          )}
          {!security.blocked && canRelease && (
            <button
              type="button"
              data-testid="active-escrow-cta-release"
              onClick={() => triggerCardAction("release")}
              className={`tap-target inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS}`}
            >
              {e("bar.ctaRelease")}
            </button>
          )}
          {!security.blocked && canRefund && (
            <button
              type="button"
              data-testid="active-escrow-cta-refund"
              onClick={() => triggerCardAction("refund")}
              className={`tap-target inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS}`}
            >
              {e("bar.ctaRefund")}
            </button>
          )}
          {!security.blocked && canArbitrate && (
            <button
              type="button"
              data-testid="active-escrow-cta-arbitrate"
              onClick={() => setExpanded(true)}
              className={`tap-target inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS}`}
            >
              {e("bar.ctaArbitrate")}
            </button>
          )}
          {!security.blocked && canSweep && (
            <button
              type="button"
              data-testid="active-escrow-cta-sweep"
              onClick={() => triggerCardAction("sweep")}
              className={`tap-target inline-flex min-h-8 max-md:min-h-[40px] shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent hover:bg-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${FILLED_FORCED_COLORS}`}
            >
              {e("bar.ctaSweep")}
            </button>
          )}

          <button
            ref={toggleBtnRef}
            type="button"
            data-testid="active-escrow-toggle"
            aria-expanded={expanded}
            aria-label={expanded ? e("bar.collapse") : e("bar.expand")}
            title={expanded ? e("bar.collapse") : e("bar.expand")}
            onClick={() => setExpanded((prev) => !prev)}
            className="tap-target grid h-8 w-8 max-md:h-[44px] max-md:w-[44px] shrink-0 place-items-center rounded-full text-text-secondary hover:bg-surface-hover hover:text-accent transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
          >
            <span aria-hidden="true" className="text-xs leading-none">
              {expanded ? "▴" : "▾"}
            </span>
          </button>

          <button
            type="button"
            data-testid="active-escrow-minimize"
            aria-label={e("bar.minimize")}
            title={e("bar.minimize")}
            onClick={handleMinimize}
            className="tap-target grid h-8 w-8 max-md:h-[44px] max-md:w-[44px] shrink-0 place-items-center rounded-full text-text-secondary hover:bg-surface-hover hover:text-accent transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      {barError && (
        <p
          role="alert"
          data-testid="active-escrow-bar-error"
          className="m-0 px-3 pb-1.5 text-xs text-danger-ink [overflow-wrap:anywhere]"
        >
          {barError}
        </p>
      )}

      {/* Floating Overlay Dropdown Card (max-h-[70vh] overflow-y-auto shadow-lg) */}
      {expanded && (
        <div
          data-testid="active-escrow-dropdown"
          className="absolute inset-x-0 top-full z-30 max-w-full px-2 pt-1.5 sm:px-4 pointer-events-none"
        >
          <div className="mx-auto w-full max-w-xl max-h-[70vh] overflow-y-auto overflow-x-hidden rounded-2xl border border-border bg-sidebar-bg shadow-2xl pointer-events-auto">
            <EscrowCard
              card={cardModel}
              linkId={linkId}
              requestedAction={requestedAction}
              onRequestedActionConsumed={() => setRequestedAction(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
