import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ESCROW_LIMITS,
  validateEscrowPayoutAddress,
  type EscrowCollateralType,
  type EscrowNetwork,
} from "@ghostly/core/plsEscrow";

const Z32_KEY_RE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/;
import { engine } from "@ghostly/browser/platform/engine";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { Button, chosenInForcedColors, input as fieldInput } from "./wallet/ui";
import { useEscrowCardI18n, type EscrowCardKey } from "./escrowCard/i18n";
import { formatEscrowSats } from "./escrowCard/verify";

const QUICK_AMOUNTS = [5_000, 21_000, 100_000] as const;
const TESTNET_CHAINS: readonly EscrowNetwork[] = ["signet", "mutinynet", "testnet4"];

export interface CreateEscrowModalProps {
  linkId: string;
  onClose: () => void;
}

export function CreateEscrowModal({ linkId, onClose }: CreateEscrowModalProps) {
  const { e, language, dir } = useEscrowCardI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useDialogFocus(panelRef, onClose);

  const isGroup = linkId.startsWith("group:");

  const [role, setRole] = useState<"buyer" | "seller">("buyer");
  const [amountInput, setAmountInput] = useState("21000");
  const [termsInput, setTermsInput] = useState("");
  const [network, setNetwork] = useState<EscrowNetwork>("signet");
  const [collateralType, setCollateralType] = useState<EscrowCollateralType>(
    isGroup ? "taproot-v0" : "taproot-csv-v1",
  );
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
    if (!isGroup && nextMode === "taproot-v0") {
      setAdvancedOpen(true);
    }
  };

  const handleSubmit = async () => {
    setError(null);

    const amountSats = Number(amountInput.trim());
    if (
      !Number.isSafeInteger(amountSats) ||
      amountSats < ESCROW_LIMITS.dustSats ||
      amountSats > ESCROW_LIMITS.maxSats
    ) {
      setError(e("create.errorAmount"));
      return;
    }

    const trimmedTerms = termsInput.trim();
    if (trimmedTerms.length < 1 || trimmedTerms.length > 500) {
      setError(e("create.errorTerms"));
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
    if (!isGroup && collateralType === "taproot-v0" && !trimmedArbitrator) {
      setAdvancedOpen(true);
      setError(e("create.arbitratorRequired"));
      return;
    }
    if (trimmedArbitrator && !Z32_KEY_RE.test(trimmedArbitrator)) {
      setAdvancedOpen(true);
      setError(e("create.arbitratorRequired"));
      return;
    }

    const trimmedPayout = payoutAddress.trim();
    if (trimmedPayout) {
      const payoutCheck = validateEscrowPayoutAddress(trimmedPayout, network);
      if (!payoutCheck.ok) {
        setAdvancedOpen(true);
        setError(payoutCheck.reason);
        return;
      }
    }

    const firstLine = trimmedTerms.split(/\r?\n/, 1)[0]?.trim() || trimmedTerms;
    const derivedTitle = firstLine.slice(0, ESCROW_LIMITS.maxTitleChars);

    setSubmitting(true);
    try {
      await engine.call("escrowPropose", {
        linkId,
        title: derivedTitle,
        terms: trimmedTerms,
        role,
        amountSats,
        network,
        collateralType,
        timelockBlocks,
        ...(trimmedPayout ? { payoutAddress: trimmedPayout } : {}),
        ...(trimmedArbitrator ? { arbitratorPeer: trimmedArbitrator } : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      {...backdrop}
      dir={dir}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4"
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="create-escrow-modal"
        className="w-full max-w-md max-h-[90vh] overflow-y-auto overflow-x-hidden rounded-2xl border border-border bg-sidebar-bg p-4 sm:p-5 text-text-primary shadow-2xl focus:outline-none"
      >
        {/* Header + Locked Testnet Badge */}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 id={titleId} className="m-0 flex min-w-0 items-center gap-1.5 text-base font-semibold">
            <span aria-hidden="true">🔒</span>
            <span className="truncate">{e("create.modalTitle")}</span>
          </h2>
          <span
            data-testid="create-escrow-network-badge"
            className="shrink-0 rounded-md border border-accent/35 bg-accent/10 px-2 py-0.5 text-[11px] font-semibold text-accent"
          >
            {e("create.networkBadge", { network: networkLabel })}
          </span>
        </div>

        {/* My Role Toggle */}
        <div className="mt-3.5 space-y-1.5 min-w-0">
          <span className="block text-xs font-medium text-text-secondary">
            {e("create.roleLabel")}
          </span>
          <div className="grid grid-cols-2 gap-2 min-w-0">
            {(["buyer", "seller"] as const).map((r) => {
              const active = role === r;
              return (
                <button
                  key={r}
                  type="button"
                  data-testid={`create-escrow-role-${r}`}
                  aria-pressed={active}
                  onClick={() => {
                    setError(null);
                    setRole(r);
                  }}
                  className={`tap-target min-h-10 min-w-0 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${
                    active
                      ? `border-accent bg-accent/15 text-text-primary ${chosenInForcedColors}`
                      : "border-border bg-surface-alt text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  }`}
                >
                  {e(`roles.${r}`)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Amount (sats) + Quick Chips */}
        <div className="mt-3.5 space-y-1.5 min-w-0">
          <label
            htmlFor={`${titleId}-amount`}
            className="block text-xs font-medium text-text-secondary"
          >
            {e("create.amountLabel")}
          </label>
          <input
            id={`${titleId}-amount`}
            type="number"
            inputMode="numeric"
            min={ESCROW_LIMITS.dustSats}
            step={1}
            dir="ltr"
            data-testid="create-escrow-amount"
            value={amountInput}
            onChange={(ev) => {
              setError(null);
              setAmountInput(ev.target.value);
            }}
            className={`${fieldInput} tabular-nums text-sm`}
          />
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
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
            {(
              isGroup
                ? (["taproot-v0", "taproot-csv-v1"] as const)
                : (["taproot-csv-v1", "taproot-v0"] as const)
            ).map((mode) => {
              const active = collateralType === mode;
              const titleKey =
                mode === "taproot-v0" ? "create.mode2of3" : "create.mode2of2Csv";
              const hintKey =
                mode === "taproot-v0"
                  ? "create.mode2of3Hint"
                  : "create.mode2of2CsvHint";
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
                  {e("create.networkLabel")}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {TESTNET_CHAINS.map((net) => {
                    const active = network === net;
                    return (
                      <button
                        key={net}
                        type="button"
                        data-testid={`create-escrow-network-${net}`}
                        aria-pressed={active}
                        onClick={() => {
                          setError(null);
                          setNetwork(net);
                        }}
                        className={`tap-target inline-flex min-h-8 items-center rounded-lg border px-2.5 py-1 text-[11px] font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-accent ${
                          active
                            ? `border-accent bg-accent/15 text-accent ${chosenInForcedColors}`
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

              {(!isGroup || collateralType === "taproot-v0") && (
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
              )}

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
                  placeholder={e("join.payoutPlaceholder")}
                  className={`${fieldInput} font-mono text-xs`}
                />
                <p className="m-0 text-[11px] text-text-muted">
                  {e("create.payoutHint")}
                </p>
              </div>
            </div>
          )}
        </div>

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
