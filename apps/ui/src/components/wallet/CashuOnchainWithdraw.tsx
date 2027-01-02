import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CASHU_ONCHAIN_LIMITS, type WalletNetwork } from "@ghostly/core";
import type {
  CashuOnchainQuoteView,
  PendingOnchainSwapView,
  WalletPlatform,
  WalletState,
} from "../../lib/platform";
import { ConfirmRealMoney } from "../ConfirmRealMoney";
import { satsIn, unitFor } from "../NetworkTag";
import { holdsLess } from "../walletCardData";
import { useI18n, type Translate } from "../../contexts/I18nContext";
import { formatAmount } from "../../lib/amount";
import { externalLinkProps } from "../../lib/externalLink";
import { focusInPlace, focusLost } from "../../lib/focus";
import { useCopyKey } from "../../hooks/useCopyKey";
import { FocusSafeButton } from "../ui/FocusSafeButton";
import { Amount, Button, Notice } from "./ui";
import { useRun } from "./run";
import {
  onchainExplorerTxUrl,
  shortTxid,
  type CashuOnchainSwapItem,
  type CashuOnchainTarget,
  type CashuOnchainUiSwapState,
} from "./cashuOnchainRoute";

const QUOTE_EXPIRY_MS = 90_000;

function extractMinSatsFromError(error: unknown): number | null {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  const msg = error instanceof Error ? error.message : String(error);
  const dustMatch = /below\s+(\d+)-sat\s+dust\s+floor/i.exec(msg);
  if (code === "dust_amount" || dustMatch) {
    return dustMatch ? Number(dustMatch[1]) : CASHU_ONCHAIN_LIMITS.minDustSats;
  }
  const minMatch =
    /below\s+[^()]*minimum\s*\((\d+)\s*sats\)/i.exec(msg) ?? /minimum[:\s]+(\d+)\s*sats/i.exec(msg);
  if (code === "amount_below_minimum" || minMatch) {
    const parsed = minMatch ? Number(minMatch[1]) : NaN;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 25_000;
  }
  return null;
}

function classifyOnchainError(
  error: unknown,
  t: Translate,
  walletMode: WalletNetwork,
  unit: string,
): { title: string; next?: string; details: string } {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  const msg = error instanceof Error ? error.message : String(error);
  if (code === "no_bitcoin_wallet" || /No .*Bitcoin wallet is configured/i.test(msg)) {
    return { title: t("wallet.cashu.onchain.noBitcoinWallet"), details: msg };
  }
  if (code === "network_mismatch" || /cannot be used while walletMode|does not match|Refusing to contact/i.test(msg)) {
    return {
      title:
        walletMode === "testnet"
          ? t("wallet.cashu.onchain.networkMismatchTestnet")
          : t("wallet.cashu.onchain.networkMismatchMainnet"),
      details: msg,
    };
  }
  const discoveredMin = extractMinSatsFromError(error);
  if (discoveredMin !== null) {
    return {
      title: t("wallet.cashu.onchain.minAmount", {
        amount: formatAmount(discoveredMin, t.language),
        unit: unitFor(t, unit, discoveredMin),
      }),
      details: msg,
    };
  }
  if (code === "fee_above_cap" || /exceeds send budget|Required Cashu spend|fee_above_cap/i.test(msg)) {
    return { title: t("wallet.cashu.onchain.feeAboveCap"), details: msg };
  }
  if (code === "insufficient_funds") {
    // A withdrawal is paid from one mint: the engine names what the fullest one that could pay it holds ("have N sats").
    const most = /\bha(?:s|ve) (\d+) sats\b/.exec(msg);
    return {
      title: t("wallet.cashu.onchain.notEnoughAtOneMint"),
      next: most
        ? t("wallet.cashu.onchain.notEnoughAtOneMintMost", {
            amount: formatAmount(Number(most[1]), t.language),
            unit: unitFor(t, unit, Number(most[1])),
          })
        : t("wallet.cashu.onchain.notEnoughAtOneMintNext"),
      details: msg,
    };
  }
  if (code === "unsupported_onchain_melt") {
    return {
      title: t("wallet.cashu.onchain.mintNoOnchain"),
      next: t("wallet.cashu.onchain.mintNoOnchainNext"),
      details: msg,
    };
  }
  return {
    title: t("wallet.cashu.onchain.errorTitle"),
    next: t("wallet.cashu.onchain.errorNext"),
    details: code ? `${code}: ${msg}` : msg,
  };
}

export function TxidInlineActions({
  txid,
  walletMode,
  bitcoinNetwork,
  copyTestId,
  explorerTestId,
}: {
  txid: string;
  walletMode: WalletNetwork;
  bitcoinNetwork?: string;
  copyTestId: string;
  explorerTestId: string;
}) {
  const { t } = useI18n();
  const { copied, failed, copy } = useCopyKey(txid);
  const explorerUrl = onchainExplorerTxUrl(txid, walletMode, bitcoinNetwork);
  const copyFeedback = copied ? t("wallet.cashu.onchain.txidCopied") : failed ? t("common.notCopied") : "";
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-testid="wallet-tx-txid">
      <span className="text-text-muted">{t("wallet.cashu.onchain.txidLabel")}:</span>
      <code dir="ltr" translate="no" className="font-mono text-[11px] text-text-secondary break-all">
        {shortTxid(txid)}
      </code>
      <button
        type="button"
        onClick={copy}
        data-testid={copyTestId}
        className="min-h-6 touch:min-h-11 inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium text-accent bg-surface-alt hover:bg-surface-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        {copyFeedback || t("wallet.cashu.onchain.copyTxid")}
      </button>
      <span role="status" className="sr-only">
        {copyFeedback}
      </span>
      {explorerUrl && (
        <a
          {...externalLinkProps(explorerUrl)}
          data-testid={explorerTestId}
          className="min-h-6 touch:min-h-11 inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium text-accent bg-surface-alt hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {t("wallet.cashu.onchain.explorerLink")}
        </a>
      )}
    </div>
  );
}

export function CashuOnchainWithdrawPanel({
  wallet,
  state,
  target,
  spendableBalance,
  maxSendSats,
  onClearTarget,
  onSwapCreated,
}: {
  wallet: WalletPlatform;
  state: WalletState;
  target: CashuOnchainTarget;
  spendableBalance: number;
  /** The most one withdrawal can spend: it is paid from a single mint, so the fullest that pays out on-chain. */
  maxSendSats: number;
  onClearTarget: () => void;
  onSwapCreated: (swap: PendingOnchainSwapView) => void;
}) {
  const { t } = useI18n();
  const walletMode: WalletNetwork = state.mode === "testnet" ? "testnet" : "mainnet";
  const testnet = walletMode === "testnet";
  const unit = satsIn(t, walletMode);
  const { busy, running, run } = useRun(walletMode);

  const initialAmount =
    target.source === "explicit" && target.initialAmountSat !== undefined ? String(target.initialAmountSat) : "";
  const [amountText, setAmountText] = useState(initialAmount);
  const [amountMode, setAmountMode] = useState<"receive" | "send">("receive");
  const [routeMinSats, setRouteMinSats] = useState<number>(CASHU_ONCHAIN_LIMITS.minDustSats);
  const [quoteView, setQuoteView] = useState<CashuOnchainQuoteView | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [panelError, setPanelError] = useState<{ title: string; next?: string; details: string } | null>(null);
  const [settledSwap, setSettledSwap] = useState<PendingOnchainSwapView | null>(null);
  // A quote that ran out of time while shown: said, so it doesn't just vanish from under the person reading it.
  const [quoteExpired, setQuoteExpired] = useState(false);
  const autoQuotedKey = useRef<string | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const quoteBoxRef = useRef<HTMLDivElement>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);
  const focusReviewNext = useRef(false);
  const focusSubmitNext = useRef(false);

  const destinationParam = target.source === "bdk" ? "bdk" : target.address;
  const noteParam = target.source === "explicit" ? target.initialNote : undefined;
  const parsedAmount = Number(amountText);
  const validPositiveSats = Number.isSafeInteger(parsedAmount) && parsedAmount > 0;
  const belowMinGuard = amountMode === "receive" && validPositiveSats && parsedAmount < routeMinSats;
  const over = quoteView ? holdsLess("cashu", state, quoteView.quote.totalCashuSats) : undefined;
  // Never over a withdrawal that is sending: a press in the same instant as the expiry may still have started it.
  const sayExpired = quoteExpired && running !== "onchain-withdraw";

  // Hand focus into the amount field when this panel replaces SendScan (e.g. after pressing the BDK pill).
  useLayoutEffect(() => {
    if ((target.source === "bdk" && target.openedViaPill) || focusLost()) {
      focusInPlace(panelRef.current?.querySelector<HTMLInputElement>("[data-testid=cashu-onchain-amount]"));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep keyboard focus continuous across Review -> Quote, Cancel -> Review, Back -> Withdraw, and Withdraw -> Done.
  useLayoutEffect(() => {
    if (settledSwap) {
      if (focusLost()) focusInPlace(doneButtonRef.current);
      return;
    }
    if (quoteView) {
      if (focusSubmitNext.current) {
        focusSubmitNext.current = false;
        focusInPlace(submitButtonRef.current ?? quoteBoxRef.current);
      } else if (focusLost()) {
        focusInPlace(over === undefined ? submitButtonRef.current : quoteBoxRef.current);
      }
      return;
    }
    if (focusReviewNext.current) {
      focusReviewNext.current = false;
      focusInPlace(reviewButtonRef.current);
    }
  }, [settledSwap, quoteView, confirming, over]);

  // Expire stale quotes if the connected BDK chain changes or after 90 seconds so fees/rates never execute stale.
  useEffect(() => {
    if (
      target.source === "bdk" &&
      quoteView &&
      state.bitcoin?.network &&
      state.bitcoin.network !== quoteView.bitcoinNetwork
    ) {
      setQuoteView(null);
      setConfirming(false);
    }
  }, [target.source, quoteView, state.bitcoin?.network]);

  useEffect(() => {
    if (!quoteView || busy) return;
    const timer = setTimeout(() => {
      if (focusLost() || document.activeElement?.closest("[data-testid=cashu-onchain-quote]")) {
        focusReviewNext.current = true;
      }
      setQuoteView(null);
      setConfirming(false);
      setQuoteExpired(true);
    }, QUOTE_EXPIRY_MS);
    return () => clearTimeout(timer);
  }, [quoteView, busy]);

  const requestQuote = (satsAmount: number, mode: "receive" | "send") => {
    if (!wallet.quoteCashuToOnchain) return;
    setPanelError(null);
    setQuoteExpired(false);
    setConfirming(false);
    void run(async () => {
      try {
        const quoted = await wallet.quoteCashuToOnchain!({
          amountSats: satsAmount,
          destination: destinationParam,
          amountMode: mode,
          ...(target.source === "explicit" && target.bitcoinNetwork === "regtest"
            ? { bitcoinNetwork: "regtest" }
            : {}),
        });
        setQuoteView(quoted);
      } catch (err) {
        setQuoteView(null);
        const discoveredMin = extractMinSatsFromError(err);
        if (discoveredMin !== null && mode === "receive" && satsAmount < discoveredMin) {
          setRouteMinSats((prev) => Math.max(prev, discoveredMin));
          return;
        }
        setPanelError(classifyOnchainError(err, t, walletMode, unit));
      }
    }, "onchain-quote");
  };

  // Auto-quote once when a BIP-21 URI supplies an explicit valid amount >= dust floor.
  useEffect(() => {
    if (target.source !== "explicit" || target.initialAmountSat === undefined) return;
    const key = `${target.address}:${target.initialAmountSat}`;
    if (autoQuotedKey.current === key) return;
    autoQuotedKey.current = key;
    setAmountText(String(target.initialAmountSat));
    setAmountMode("receive");
    if (target.initialAmountSat >= CASHU_ONCHAIN_LIMITS.minDustSats) {
      requestQuote(target.initialAmountSat, "receive");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const executeWithdraw = (confirmedReal: boolean) => {
    if (!quoteView || !wallet.withdrawCashuToOnchain) return;
    setPanelError(null);
    void run(async () => {
      try {
        const created = await wallet.withdrawCashuToOnchain!({
          amountSats: amountMode === "send" ? quoteView.quote.totalCashuSats : quoteView.quote.netReceiveOnchainSats,
          destination: quoteView.destinationAddress,
          amountMode: amountMode === "send" ? "send" : "receive",
          mint: quoteView.mint,
          bitcoinNetwork: quoteView.bitcoinNetwork,
          feeRateSatPerVb: quoteView.feeRateSatPerVb,
          route: quoteView.route,
          // Held to what was reviewed: Boltz's pair as quoted; on a mint's own on-chain melt, its total and payout too
          // (a Boltz preview can't know the Lightning melt's fee reserve, so its total is not a ceiling).
          ...(quoteView.route === "nut05_onchain"
            ? { maxTotalCashuSats: quoteView.quote.totalCashuSats, minPayoutSats: quoteView.quote.netReceiveOnchainSats }
            : {}),
          ...(quoteView.boltzPairHash ? { boltzPairHash: quoteView.boltzPairHash } : {}),
          confirmedReal,
          ...(noteParam ? { note: noteParam } : {}),
        });
        onSwapCreated(created);
        setQuoteView(null);
        setConfirming(false);
        setSettledSwap(created);
      } catch (err) {
        setConfirming(false);
        const discoveredMin = extractMinSatsFromError(err);
        if (discoveredMin !== null && amountMode === "receive" && parsedAmount < discoveredMin) {
          if (focusLost() || document.activeElement?.closest("[data-testid=cashu-onchain-quote]")) {
            focusReviewNext.current = true;
          }
          setQuoteView(null);
          setRouteMinSats((prev) => Math.max(prev, discoveredMin));
          return;
        }
        setPanelError(classifyOnchainError(err, t, walletMode, unit));
      }
    }, "onchain-withdraw");
  };

  const settledLine = !settledSwap
    ? ""
    : settledSwap.state === "claimed" || settledSwap.state === "claim_pending"
      ? t("wallet.cashu.onchain.settledDone")
      : swapStepText(t, settledSwap.state, Boolean(settledSwap.error));
  // Done takes the keys when the withdrawal goes through, so only a line that was there, empty, before its text says
  // how it went. First in both views (each a `div` root), so it stays the same node across the change; the Notice
  // below is only drawn, so the line is said once.
  const settledStatus = (
    <p role="status" className="sr-only" data-testid="cashu-onchain-settled-status">
      {settledLine}
    </p>
  );

  if (settledSwap) {
    return (
      <div className="space-y-3" data-testid="cashu-onchain-settled">
        {settledStatus}
        <Notice
          tone={settledSwap.state === "claimed" ? "success" : "wait"}
          testId="cashu-onchain-settled-notice"
          title={settledLine}
        />
        {settledSwap.txid && (
          <TxidInlineActions
            txid={settledSwap.txid}
            walletMode={walletMode}
            bitcoinNetwork={settledSwap.bitcoinNetwork}
            copyTestId="cashu-onchain-settled-copy-txid"
            explorerTestId="cashu-onchain-settled-explorer"
          />
        )}
        <Button
          ref={doneButtonRef}
          data-testid="cashu-onchain-done"
          onClick={() => {
            setSettledSwap(null);
            onClearTarget();
          }}
        >
          {t("wallet.lightning.done")}
        </Button>
      </div>
    );
  }

  const mintFeeTotal = quoteView ? quoteView.quote.cashuMeltFeeReserveSats + quoteView.quote.keysetInputFeeSats : 0;
  const swapAndMinerFeeTotal = quoteView
    ? quoteView.quote.boltzServiceFeeSats + quoteView.quote.boltzLockupMinerFeeSats + quoteView.quote.claimMinerFeeSats
    : 0;

  return (
    <div ref={panelRef} className="space-y-3" data-testid="cashu-onchain-panel">
      {settledStatus}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-alt px-3 py-2">
        <div className="min-w-0 flex-1 space-y-0.5" data-testid="cashu-onchain-target">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-text-primary">{t("wallet.cashu.onchain.heading")}</span>
            {target.source === "bdk" && (
              <span
                data-testid="cashu-onchain-bdk-active"
                className="rounded-md bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-accent"
              >
                {t("wallet.cashu.onchain.bdkBadge")}
              </span>
            )}
          </div>
          <p className="m-0 text-xs text-text-secondary break-all">
            {target.source === "bdk" ? (
              quoteView?.destinationAddress || state.bitcoin?.address ? (
                <code dir="ltr" translate="no" className="font-mono text-[11px]">
                  {quoteView?.destinationAddress ?? state.bitcoin?.address}
                </code>
              ) : (
                <span>{t("wallet.cashu.onchain.destinationLabel")}</span>
              )
            ) : (
              <code dir="ltr" translate="no" className="font-mono text-[11px]">
                {target.address}
              </code>
            )}
          </p>
        </div>
        <Button data-testid="cashu-onchain-clear-target" disabled={busy} onClick={onClearTarget}>
          {t("wallet.cashu.onchain.changeTarget")}
        </Button>
      </div>

      {/* Always on the page, so the expiry is said as it appears; above the amount and Review, where to go on. While
          empty it is `sr-only`, not hidden: still in the accessibility tree, and out of the flow, so it adds no gap. */}
      <div role="status" data-testid="cashu-onchain-quote-expired-region" className={sayExpired ? undefined : "sr-only"}>
        {sayExpired && (
          <Notice
            testId="cashu-onchain-quote-expired"
            title={t("wallet.cashu.onchain.quoteExpired")}
            next={t("wallet.cashu.onchain.quoteExpiredNext")}
          />
        )}
      </div>

      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!validPositiveSats || belowMinGuard) return;
          requestQuote(parsedAmount, amountMode);
        }}
      >
        <Amount
          value={amountText}
          onChange={(next) => {
            setAmountText(next);
            setAmountMode("receive");
            setQuoteView(null);
            setConfirming(false);
            setPanelError(null);
            setQuoteExpired(false);
          }}
          unit={unit}
          testId="cashu-onchain-amount"
          autoFocus={target.source === "bdk" && Boolean(target.openedViaPill)}
        />

        <p className="text-xs m-0 flex flex-wrap items-center gap-2" data-testid="cashu-onchain-balance">
          <span className="text-text-muted">
            {t("wallet.send.balance", { amount: formatAmount(spendableBalance, t.language), unit })}
          </span>
          {maxSendSats >= CASHU_ONCHAIN_LIMITS.minDustSats && (
            <FocusSafeButton
              type="button"
              data-testid="cashu-onchain-max"
              disabled={busy}
              onClick={() => {
                setAmountText(String(maxSendSats));
                setAmountMode("send");
                setQuoteView(null);
                setConfirming(false);
                setPanelError(null);
                setQuoteExpired(false);
              }}
              className="min-h-6 touch:min-h-11 rounded-md px-2.5 py-1 font-bold text-text-primary bg-surface-alt hover:bg-border cursor-pointer disabled:opacity-40"
            >
              {t("wallet.send.max")}
            </FocusSafeButton>
          )}
        </p>

        {belowMinGuard && (
          <Notice
            tone="warning"
            testId="cashu-onchain-min-guard"
            title={t("wallet.cashu.onchain.minAmount", {
              amount: formatAmount(routeMinSats, t.language),
              unit: unitFor(t, unit, routeMinSats),
            })}
          />
        )}

        {!quoteView && (
          <Button
            ref={reviewButtonRef}
            type="submit"
            variant="primary"
            className="w-full !whitespace-normal"
            data-testid="cashu-onchain-quote-btn"
            loading={running === "onchain-quote"}
            disabled={busy || !validPositiveSats || belowMinGuard || !state.mints.length}
          >
            {running === "onchain-quote" ? t("wallet.cashu.onchain.quoting") : t("wallet.cashu.onchain.reviewQuote")}
          </Button>
        )}
      </form>

      {quoteView && (
        <div
          ref={quoteBoxRef}
          tabIndex={-1}
          className="rounded-xl border border-border bg-surface-alt p-3.5 space-y-2.5 focus:outline-none"
          data-testid="cashu-onchain-quote"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              data-testid="cashu-onchain-route-badge"
              data-route={quoteView.route}
              className="rounded-md bg-accent/15 px-2.5 py-1 text-xs font-semibold text-accent break-words"
            >
              {quoteView.route === "nut05_onchain"
                ? t("wallet.cashu.onchain.routeNut05")
                : t("wallet.cashu.onchain.routeBoltz")}
            </span>
          </div>

          <div className="text-xs text-text-muted break-all" data-testid="cashu-onchain-resolved-address">
            <span className="block">{t("wallet.cashu.onchain.destinationLabel")}</span>
            <code dir="ltr" translate="no" className="font-mono text-[11px] text-text-secondary">
              {quoteView.destinationAddress}
            </code>
          </div>

          <dl className="m-0 space-y-1.5 border-t border-border pt-2.5 text-xs">
            <div className="flex flex-wrap items-baseline justify-between gap-2" data-testid="cashu-onchain-total-spent">
              <dt className="text-text-secondary">{t("wallet.cashu.onchain.cashuSpent")}</dt>
              <dd className="m-0 font-medium text-text-primary tabular-nums">
                <bdi>{formatAmount(quoteView.quote.totalCashuSats, t.language)}</bdi>{" "}
                <span className="text-text-muted">{unitFor(t, unit, quoteView.quote.totalCashuSats)}</span>
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2" data-testid="cashu-onchain-mint-fee">
              <dt className="text-text-secondary">{t("wallet.cashu.onchain.mintFeeReserve")}</dt>
              <dd className="m-0 text-text-primary tabular-nums">
                <bdi>{formatAmount(mintFeeTotal, t.language)}</bdi>{" "}
                <span className="text-text-muted">{unitFor(t, unit, mintFeeTotal)}</span>
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2" data-testid="cashu-onchain-network-fee">
              <dt className="text-text-secondary">
                {t("wallet.cashu.onchain.swapAndMinerFee", {
                  rate: formatAmount(quoteView.feeRateSatPerVb, t.language),
                })}
              </dt>
              <dd className="m-0 text-text-primary tabular-nums">
                <bdi>{formatAmount(swapAndMinerFeeTotal, t.language)}</bdi>{" "}
                <span className="text-text-muted">{unitFor(t, unit, swapAndMinerFeeTotal)}</span>
              </dd>
            </div>
            <div
              className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border pt-2 text-sm font-semibold"
              data-testid="cashu-onchain-net-receive"
            >
              <dt className="text-text-primary">{t("wallet.cashu.onchain.netArriving")}</dt>
              <dd className="m-0 text-accent tabular-nums">
                <bdi>{formatAmount(quoteView.quote.netReceiveOnchainSats, t.language)}</bdi>{" "}
                <span className="text-xs font-normal text-text-muted">
                  {unitFor(t, unit, quoteView.quote.netReceiveOnchainSats)}
                </span>
              </dd>
            </div>
          </dl>

          {over !== undefined && (
            <p className="m-0 text-danger-ink text-xs" data-testid="cashu-onchain-over">
              {t("payments.composer.tooMuch", { amount: formatAmount(over, t.language), unit })}
            </p>
          )}

          {confirming && over === undefined ? (
            <ConfirmRealMoney
              what={t("wallet.cashu.onchain.confirmWhat", {
                amount: formatAmount(quoteView.quote.netReceiveOnchainSats, t.language),
                unit: unitFor(t, unit, quoteView.quote.netReceiveOnchainSats),
                fee: formatAmount(quoteView.quote.totalFeeSats, t.language),
                feeUnit: unitFor(t, unit, quoteView.quote.totalFeeSats),
              })}
              busy={busy}
              onSend={() => executeWithdraw(true)}
              onBack={() => {
                focusSubmitNext.current = true;
                setConfirming(false);
              }}
            />
          ) : (
            <div className="flex flex-wrap gap-2 pt-1">
              <Button
                ref={submitButtonRef}
                variant="primary"
                className="flex-1 !whitespace-normal"
                data-testid="cashu-onchain-submit"
                loading={running === "onchain-withdraw"}
                disabled={busy || over !== undefined}
                onClick={() => (testnet ? executeWithdraw(false) : setConfirming(true))}
              >
                {running === "onchain-withdraw"
                  ? t("wallet.cashu.onchain.withdrawing")
                  : t("wallet.cashu.onchain.withdrawButton", {
                      amount: formatAmount(quoteView.quote.netReceiveOnchainSats, t.language),
                      unit: unitFor(t, unit, quoteView.quote.netReceiveOnchainSats),
                    })}
              </Button>
              <Button
                data-testid="cashu-onchain-cancel-quote"
                disabled={busy}
                onClick={() => {
                  focusReviewNext.current = true;
                  setQuoteView(null);
                  setConfirming(false);
                }}
              >
                {t("common.cancel")}
              </Button>
            </div>
          )}
        </div>
      )}

      {panelError && (
        <Notice
          tone="error"
          testId="cashu-onchain-error"
          title={panelError.title}
          next={panelError.next}
          details={panelError.details}
        />
      )}
    </div>
  );
}

function swapStepText(t: Translate, state: CashuOnchainUiSwapState, hasError: boolean): string {
  switch (state) {
    case "quoting":
      return t("wallet.cashu.onchain.stateQuoting");
    case "melting":
      return hasError ? t("wallet.cashu.onchain.stateFailedRecoverable") : t("wallet.cashu.onchain.stateMelting");
    case "lockup_seen":
    case "htlc_locked":
      return hasError ? t("wallet.cashu.onchain.stateFailedRecoverable") : t("wallet.cashu.onchain.stateLockupSeen");
    case "claiming":
    case "claim_pending":
      return hasError ? t("wallet.cashu.onchain.stateFailedRecoverable") : t("wallet.cashu.onchain.stateClaiming");
    case "claimed":
      return t("wallet.cashu.onchain.stateClaimed");
    case "refunded":
      return t("wallet.cashu.onchain.stateRefunded");
    case "failed_recoverable":
      return t("wallet.cashu.onchain.stateFailedRecoverable");
    case "failed":
      return hasError ? t("wallet.cashu.onchain.stateFailedRecoverable") : t("wallet.cashu.onchain.stateFailed");
  }
}

export function CashuOnchainSwapsList({
  swaps,
  wallet,
  walletMode,
  onRecovered,
}: {
  swaps: readonly CashuOnchainSwapItem[];
  wallet: WalletPlatform;
  walletMode: WalletNetwork;
  onRecovered: (updated: PendingOnchainSwapView[]) => void;
}) {
  const { t } = useI18n();
  const unit = satsIn(t, walletMode);
  const { busy, running, error, run } = useRun(walletMode);

  if (swaps.length === 0) return null;

  const canRecoverAny = swaps.some((s) => s.state !== "claimed" && s.state !== "refunded");

  return (
    <div className="bg-surface rounded-xl p-3.5 space-y-2.5 border border-border" data-testid="cashu-onchain-swaps">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
          {t("wallet.cashu.onchain.swapsHeading")}
        </span>
        {canRecoverAny && wallet.recoverPendingOnchainSwaps && (
          <Button
            data-testid="cashu-onchain-recover"
            loading={running === "recover"}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const next = await wallet.recoverPendingOnchainSwaps!();
                onRecovered(next);
              }, "recover")
            }
          >
            {running === "recover" ? t("wallet.cashu.onchain.recovering") : t("wallet.cashu.onchain.recover")}
          </Button>
        )}
      </div>

      <div className="divide-y divide-border">
        {swaps.map((swap) => {
          const payout = swap.payoutSats ?? swap.expectedOnchainAmountSats;
          const recoverable =
            swap.state === "failed_recoverable" ||
            (swap.state !== "claimed" && swap.state !== "refunded" && Boolean(swap.error));
          return (
            <div
              key={swap.id}
              className="py-2 first:pt-0 last:pb-0 space-y-1"
              data-testid="cashu-onchain-swap-row"
              data-swap-state={swap.state}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                <span
                  className={`font-medium ${
                    swap.state === "claimed"
                      ? "text-accent"
                      : recoverable || swap.state === "failed"
                        ? "text-warn-ink"
                        : "text-text-primary"
                  }`}
                  data-testid="cashu-onchain-swap-status"
                >
                  {swapStepText(t, swap.state, Boolean(swap.error))}
                </span>
                <span className="font-semibold text-text-primary tabular-nums">
                  <bdi>{formatAmount(payout, t.language)}</bdi>{" "}
                  <span className="font-normal text-text-muted">{unitFor(t, unit, payout)}</span>
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-muted">
                <code dir="ltr" translate="no" className="font-mono break-all">
                  {swap.destinationAddress}
                </code>
                <span>
                  {swap.route === "nut05_onchain"
                    ? t("wallet.cashu.onchain.routeNut05")
                    : t("wallet.cashu.onchain.routeBoltz")}
                </span>
              </div>
              {swap.error && swap.state !== "claimed" && (
                <Notice tone="warning" details={swap.error}>
                  {t("wallet.cashu.onchain.stateFailedRecoverable")}
                </Notice>
              )}
              {swap.txid && (
                <TxidInlineActions
                  txid={swap.txid}
                  walletMode={walletMode}
                  bitcoinNetwork={swap.bitcoinNetwork}
                  copyTestId={`cashu-swap-copy-txid-${swap.id}`}
                  explorerTestId={`cashu-swap-explorer-${swap.id}`}
                />
              )}
            </div>
          );
        })}
      </div>

      {error && <Notice problem={error} testId="cashu-onchain-recover-error" />}
    </div>
  );
}
