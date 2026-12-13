import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ESCROW_LIMITS,
  validateEscrowPayoutAddress,
  type EscrowCollateralType,
  type EscrowNetwork,
} from "@ghostly/core/plsEscrow";
import { stripHidden } from "@ghostly/core";
import { fitText } from "../lib/fitText";

const Z32_KEY_RE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/;
import { engine } from "@ghostly/browser/platform/engine";
import { useI18n } from "../contexts/I18nContext";
import { useAmountText } from "../hooks/useAmountText";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { useEngineValue } from "../lib/engineState";
import { settingsPath } from "../lib/settingsSections";
import { Button, chosenInForcedColors, input as fieldInput } from "./wallet/ui";
import {
  localizeEscrowError,
  useEscrowCardI18n,
  type EscrowCardKey,
} from "./escrowCard/i18n";
import { formatEscrowSats } from "./escrowCard/verify";

const QUICK_AMOUNTS = [5_000, 21_000, 100_000] as const;
const TESTNET_CHAINS: readonly EscrowNetwork[] = ["signet", "mutinynet", "testnet4"];

function defaultCreateEscrowNetwork(walletNetwork: string | undefined): EscrowNetwork {
  if (walletNetwork === "mutinynet") return "mutinynet";
  if (walletNetwork === "testnet" || walletNetwork === "testnet4") return "testnet4";
  return "signet";
}

export interface CreateEscrowModalProps {
  linkId: string;
  onClose: () => void;
}

export function CreateEscrowModal({ linkId, onClose }: CreateEscrowModalProps) {
  const { e, language, dir } = useEscrowCardI18n();
  const { t } = useI18n();
  const nav = useAppNavigation();
  const titleId = useId();
  const amountHintId = useId();
  const mainnetConfirmId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useDialogFocus(panelRef, onClose);

  const mainnetBetaEnabled = useEngineValue(
    (st) => st?.settings.escrowMainnetBeta === true,
  );
  const connectedTestnetBitcoinNetwork = useEngineValue((st) => {
    const btc =
      st?.wallet?.networks?.testnet?.bitcoin ??
      (st?.wallet?.bitcoin?.mode === "testnet" ? st.wallet.bitcoin : undefined);
    return btc && btc.status !== "none" ? btc.network : undefined;
  });
  // The sats the field means ("" while what was typed means nothing clear), read the app language's way: "600.000" is
  // six hundred thousand in Portuguese, and no whole number of sats in English, never 600.
  const [amountInput, setAmountInput] = useState("21000");
  const amountField = useAmountText(amountInput, setAmountInput, t.language ?? "en", 0, t);
  const [termsInput, setTermsInput] = useState("");
  const [pickedNetwork, setPickedNetwork] = useState<EscrowNetwork | null>(null);
  const effectivePickedNetwork =
    pickedNetwork === "bitcoin" && !mainnetBetaEnabled ? null : pickedNetwork;
  const network: EscrowNetwork =
    effectivePickedNetwork ?? defaultCreateEscrowNetwork(connectedTestnetBitcoinNetwork);
  const isMainnet = network === "bitcoin";
  const availableNetworks: readonly EscrowNetwork[] = mainnetBetaEnabled
    ? [...TESTNET_CHAINS, "bitcoin"]
    : TESTNET_CHAINS;
  const [mainnetConfirmed, setMainnetConfirmed] = useState(false);
  const [collateralType, setCollateralType] = useState<EscrowCollateralType>("taproot-v0");
  const [csvBlocksInput, setCsvBlocksInput] = useState("144");
  const [payoutAddress, setPayoutAddress] = useState("");
  const [arbitratorPeer, setArbitratorPeer] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const networkLabel = e(`network.${network}` as EscrowCardKey);
  const trimmedAmountInput = amountInput.trim();
  const parsedQuickAmount = /^\d+$/.test(trimmedAmountInput)
    ? Number(trimmedAmountInput)
    : -1;

  const handleSelectMode = (nextMode: EscrowCollateralType) => {
    setError(null);
    setCollateralType(nextMode);
  };

  const handleSubmit = async () => {
    setError(null);

    const amountSats = Number(amountInput.trim());
    if (
      !Number.isSafeInteger(amountSats) ||
      amountSats < ESCROW_LIMITS.dustSats ||
      amountSats > ESCROW_LIMITS.maxSats
    ) {
      setError(e(isMainnet ? "create.errorAmountMainnet" : "create.errorAmount"));
      return;
    }

    const trimmedTerms = termsInput.trim();
    if (trimmedTerms.length < 1 || trimmedTerms.length > 500) {
      setError(e("create.errorTerms"));
      return;
    }

    if (isMainnet && !mainnetConfirmed) {
      setError(e("create.errorMainnetConfirm"));
      return;
    }

    let timelockBlocks = 0;
    if (collateralType === "taproot-csv-v1") {
      const parsedBlocks = Number(csvBlocksInput.trim());
      if (
        !Number.isSafeInteger(parsedBlocks) ||
        parsedBlocks < 1 ||
        parsedBlocks > ESCROW_LIMITS.maxTimelockBlocks
      ) {
        setAdvancedOpen(true);
        setError(e("create.errorCsvBlocks"));
        return;
      }
      timelockBlocks = parsedBlocks;
    }

    const trimmedArbitrator = arbitratorPeer.trim();
    if (trimmedArbitrator && !Z32_KEY_RE.test(trimmedArbitrator)) {
      setAdvancedOpen(true);
      setError(e("create.arbitratorInvalid"));
      return;
    }

    const trimmedPayout = payoutAddress.trim();
    if (trimmedPayout) {
      const payoutCheck = validateEscrowPayoutAddress(trimmedPayout, network, {
        allowMainnet: isMainnet,
      });
      if (!payoutCheck.ok) {
        setAdvancedOpen(true);
        setError(localizeEscrowError(payoutCheck, e));
        return;
      }
    }

    const firstLine = trimmedTerms.split(/\r?\n/, 1)[0]?.trim() || trimmedTerms;
    // As the card counts it (`cardLine`): spaces folded, hidden characters dropped; cut between whole characters.
    const titleLength = (s: string) => [...stripHidden(s.replace(/\s+/gu, " "))].length;
    const derivedTitle = fitText(firstLine, (s) => titleLength(s) <= ESCROW_LIMITS.maxTitleChars).trimEnd();

    setSubmitting(true);
    try {
      await engine.call("escrowPropose", {
        linkId,
        title: derivedTitle,
        terms: trimmedTerms,
        amountSats,
        network,
        collateralType,
        timelockBlocks,
        ...(trimmedPayout ? { payoutAddress: trimmedPayout } : {}),
        ...(trimmedArbitrator ? { arbitratorPeer: trimmedArbitrator } : {}),
      });
      onClose();
    } catch (err) {
      setError(localizeEscrowError(err, e));
    } finally {
      setSubmitting(false);
    }
  };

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
        data-testid="create-escrow-modal"
        className="w-full max-w-md max-h-[min(90dvh,100%)] overflow-y-auto overflow-x-hidden rounded-2xl border border-border bg-sidebar-bg p-4 sm:p-5 text-text-primary shadow-2xl focus:outline-none"
      >
        {/* Header + Network / Mainnet Beta Badge */}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 id={titleId} className="m-0 flex min-w-0 items-center gap-1.5 text-base font-semibold">
            <span aria-hidden="true">🔒</span>
            <span className="truncate">{e("create.modalTitle")}</span>
          </h2>
          <span
            data-testid="create-escrow-network-badge"
            className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
              isMainnet
                ? "border-amber-500/45 bg-amber-500/15 font-bold tracking-wide text-warn-ink"
                : "border-accent/35 bg-accent/10 text-accent"
            }`}
          >
            {isMainnet
              ? e("create.mainnetBadge")
              : e("create.networkBadge", { network: networkLabel })}
          </span>
        </div>

        {/* Amount (sats) + Quick Chips */}
        <div className="mt-3.5 space-y-1.5 min-w-0">
          <label
            htmlFor={`${titleId}-amount`}
            className="block text-xs font-medium text-text-secondary"
          >
            {e(isMainnet ? "create.amountLabelMainnet" : "create.amountLabel")}
          </label>
          <input
            id={`${titleId}-amount`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            dir="ltr"
            data-testid="create-escrow-amount"
            value={amountField.text}
            aria-invalid={amountField.hint ? true : undefined}
            aria-describedby={amountField.hint ? amountHintId : undefined}
            onChange={(ev) => {
              setError(null);
              amountField.change(ev.target.value);
            }}
            className={`${fieldInput} tabular-nums text-sm`}
          />
          {amountField.hint && (
            <p
              id={amountHintId}
              data-testid="create-escrow-amount-hint"
              className="m-0 text-[11px] text-danger-ink [overflow-wrap:anywhere]"
            >
              {amountField.hint}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5 max-md:gap-x-3 max-md:gap-y-3 pt-0.5 max-md:pt-1.5">
            {QUICK_AMOUNTS.map((amt) => {
              const selected = parsedQuickAmount === amt;
              return (
                <button
                  key={amt}
                  type="button"
                  data-testid={`create-escrow-chip-${amt}`}
                  aria-pressed={selected}
                  onClick={() => {
                    setError(null);
                    setAmountInput(String(amt));
                  }}
                  className={`tap-target inline-flex min-h-8 items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold tabular-nums cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${
                    selected
                      ? `border-accent bg-accent/15 text-accent ${chosenInForcedColors}`
                      : "border-border bg-surface-alt text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  }`}
                >
                  {e("card.satsUnit", { sats: formatEscrowSats(amt, language) })}
                </button>
              );
            })}
          </div>
        </div>

        {/* Terms / Deliverables */}
        <div className="mt-3.5 space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={`${titleId}-terms`}
              className="block text-xs font-medium text-text-secondary"
            >
              {e("create.termsLabel")}
            </label>
            <span className="text-[11px] tabular-nums text-text-muted">
              {termsInput.trim().length}/500
            </span>
          </div>
          <textarea
            id={`${titleId}-terms`}
            rows={3}
            maxLength={500}
            data-testid="create-escrow-terms"
            value={termsInput}
            onChange={(ev) => {
              setError(null);
              setTermsInput(ev.target.value);
            }}
            placeholder={e("create.termsPlaceholder")}
            className={`${fieldInput} text-sm [overflow-wrap:anywhere]`}
          />
        </div>

        {/* Contract Template Mode */}
        <div className="mt-3.5 space-y-1.5 min-w-0">
          <span className="block text-xs font-medium text-text-secondary">
            {e("create.modeLabel")}
          </span>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
            {(["taproot-v0", "taproot-csv-v1"] as const).map((mode) => {
              const active = collateralType === mode;
              const titleKey =
                mode === "taproot-v0" ? "create.mode2of3" : "create.mode2of3Csv";
              const hintKey =
                mode === "taproot-v0"
                  ? "create.mode2of3Hint"
                  : "create.mode2of3CsvHint";
              return (
                <button
                  key={mode}
                  type="button"
                  data-testid={`create-escrow-mode-${mode}`}
                  aria-pressed={active}
                  onClick={() => handleSelectMode(mode)}
                  className={`tap-target min-h-11 min-w-0 rounded-xl border px-3 py-2 text-start transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${
                    active
                      ? `border-accent bg-accent/15 text-text-primary ${chosenInForcedColors}`
                      : "border-border bg-surface-alt text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  }`}
                >
                  <span className="block text-xs font-semibold text-text-primary [overflow-wrap:anywhere]">
                    {e(titleKey)}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-text-muted [overflow-wrap:anywhere]">
                    {e(hintKey)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Optional Advanced Accordion */}
        <div className="mt-3.5 min-w-0">
          <button
            type="button"
            data-testid="create-escrow-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="tap-target inline-flex min-h-8 items-center gap-1 text-xs font-medium text-text-muted hover:text-text-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
          >
            <span>{e("create.advancedToggle")}</span>
            <span aria-hidden="true">{advancedOpen ? "▴" : "▾"}</span>
          </button>

          {advancedOpen && (
            <div
              data-testid="create-escrow-advanced-panel"
              className="mt-2 space-y-3 rounded-xl border border-border bg-surface-alt/60 p-3 text-xs min-w-0"
            >
              <div className="space-y-1 min-w-0">
                <span className="block text-[11px] font-medium text-text-secondary">
                  {e(mainnetBetaEnabled ? "create.networkLabelAny" : "create.networkLabel")}
                </span>
                <div className="flex flex-wrap gap-1.5 max-md:gap-x-3 max-md:gap-y-3 max-md:pt-1">
                  {availableNetworks.map((net) => {
                    const active = network === net;
                    const isBitcoinChip = net === "bitcoin";
                    return (
                      <button
                        key={net}
                        type="button"
                        data-testid={`create-escrow-network-${net}`}
                        aria-pressed={active}
                        onClick={() => {
                          setError(null);
                          if (net !== "bitcoin") setMainnetConfirmed(false);
                          setPickedNetwork(net);
                        }}
                        className={`tap-target inline-flex min-h-8 items-center rounded-lg border px-2.5 py-1 text-[11px] font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${
                          active
                            ? isBitcoinChip
                              ? `border-amber-500 bg-amber-500/15 text-warn-ink ${chosenInForcedColors}`
                              : `border-accent bg-accent/15 text-accent ${chosenInForcedColors}`
                            : isBitcoinChip
                              ? "border-amber-500/35 bg-sidebar-bg text-warn-ink hover:bg-amber-500/10"
                              : "border-border bg-sidebar-bg text-text-secondary hover:bg-surface-hover"
                        }`}
                      >
                        {e(`network.${net}` as EscrowCardKey)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {collateralType === "taproot-csv-v1" && (
                <div className="space-y-1 min-w-0">
                  <label
                    htmlFor={`${titleId}-csv`}
                    className="block text-[11px] font-medium text-text-secondary"
                  >
                    {e("create.csvBlocksLabel")}
                  </label>
                  <input
                    id={`${titleId}-csv`}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={ESCROW_LIMITS.maxTimelockBlocks}
                    dir="ltr"
                    data-testid="create-escrow-csv-blocks"
                    value={csvBlocksInput}
                    onChange={(ev) => {
                      setError(null);
                      setCsvBlocksInput(ev.target.value);
                    }}
                    className={`${fieldInput} tabular-nums text-xs`}
                  />
                  <p className="m-0 text-[11px] text-text-muted">
                    {e("create.csvBlocksHint")}
                  </p>
                </div>
              )}

              <div className="space-y-1 min-w-0">
                <label
                  htmlFor={`${titleId}-arb`}
                  className="block text-[11px] font-medium text-text-secondary"
                >
                  {e("create.arbitratorLabel")}
                </label>
                <input
                  id={`${titleId}-arb`}
                  type="text"
                  dir="ltr"
                  translate="no"
                  data-testid="create-escrow-arbitrator"
                  value={arbitratorPeer}
                  onChange={(ev) => {
                    setError(null);
                    setArbitratorPeer(ev.target.value);
                  }}
                  placeholder={e("create.arbitratorPlaceholder")}
                  className={`${fieldInput} font-mono text-xs`}
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label
                  htmlFor={`${titleId}-payout`}
                  className="block text-[11px] font-medium text-text-secondary"
                >
                  {e("create.payoutLabel")}
                </label>
                <input
                  id={`${titleId}-payout`}
                  type="text"
                  dir="ltr"
                  translate="no"
                  data-testid="create-escrow-payout"
                  value={payoutAddress}
                  onChange={(ev) => {
                    setError(null);
                    setPayoutAddress(ev.target.value);
                  }}
                  placeholder={e(
                    isMainnet ? "join.payoutPlaceholderMainnet" : "join.payoutPlaceholder",
                  )}
                  className={`${fieldInput} font-mono text-xs`}
                />
                <p className="m-0 text-[11px] text-text-muted">
                  {e("create.payoutHint")}
                </p>
              </div>
            </div>
          )}
        </div>

        {!mainnetBetaEnabled && (
          <div
            data-testid="create-escrow-enable-mainnet-hint"
            className="mt-2.5 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-alt/50 px-3 py-2 text-[11px] text-text-secondary"
          >
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {e("create.enableMainnetHint")}
            </span>
            <button
              type="button"
              data-testid="create-escrow-open-settings"
              onClick={() => {
                onClose();
                nav.open(settingsPath("privacy"), {
                  field: "settings-escrow-mainnet-beta",
                });
              }}
              className="tap-target inline-flex min-h-7 shrink-0 items-center font-semibold text-accent underline decoration-dotted hover:text-accent-hover cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
            >
              {e("actions.enableMainnetInSettings")}
            </button>
          </div>
        )}

        {isMainnet && (
          <div
            data-testid="create-escrow-mainnet-warning"
            className="mt-3 space-y-2.5 rounded-xl border border-amber-500/45 bg-amber-500/10 p-3 text-xs"
          >
            <div className="font-bold tracking-wide text-warn-ink">
              {e("create.mainnetWarningTitle")}
            </div>
            <p className="m-0 leading-relaxed text-text-primary [overflow-wrap:anywhere]">
              {e("create.mainnetWarningBody")}
            </p>
            <label
              htmlFor={mainnetConfirmId}
              className="flex min-h-10 items-start gap-2 rounded-lg border border-amber-500/35 bg-sidebar-bg/80 p-2.5 text-xs text-text-primary cursor-pointer"
            >
              <input
                id={mainnetConfirmId}
                type="checkbox"
                data-testid="create-escrow-mainnet-confirm"
                checked={mainnetConfirmed}
                onChange={(ev) => {
                  setError(null);
                  setMainnetConfirmed(ev.target.checked);
                }}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent cursor-pointer"
              />
              <span className="leading-snug [overflow-wrap:anywhere]">
                {e("create.mainnetConfirmCheck")}
              </span>
            </label>
          </div>
        )}

        {error && (
          <p
            role="alert"
            data-testid="create-escrow-error"
            className="m-0 mt-2.5 text-xs text-danger-ink [overflow-wrap:anywhere]"
          >
            {error}
          </p>
        )}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            {e("actions.cancel")}
          </Button>
          <Button
            variant="primary"
            data-testid="create-escrow-submit"
            loading={submitting}
            onClick={() => void handleSubmit()}
          >
            {e("create.submit")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default CreateEscrowModal;
