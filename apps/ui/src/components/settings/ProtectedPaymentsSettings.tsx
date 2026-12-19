import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { engine } from "@ghostly/browser/platform/engine";
import { useI18n } from "../../contexts/I18nContext";
import { useBackdropDismiss, useDialogFocus } from "../../hooks/useDismiss";
import { useEngineValue } from "../../lib/engineState";
import { problemText } from "../../lib/problemText";
import { Row, Section } from "../layout";
import { Notice } from "../ui/Notice";
import { Button, Switch } from "../wallet/ui";

function MainnetBetaConfirmDialog({
  acknowledged,
  busy,
  error,
  onChangeAcknowledged,
  onClose,
  onConfirm,
}: {
  acknowledged: boolean;
  busy: boolean;
  error: unknown;
  onChangeAcknowledged: (checked: boolean) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t, dir } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const dialogTitleId = useId();
  const ackId = useId();
  const backdrop = useBackdropDismiss(onClose);
  useDialogFocus(panelRef, onClose);

  return createPortal(
    <div
      {...backdrop}
      dir={dir}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:pt-[max(1rem,env(safe-area-inset-top))] sm:pb-[max(1rem,env(safe-area-inset-bottom))] sm:pl-[max(1rem,env(safe-area-inset-left))] sm:pr-[max(1rem,env(safe-area-inset-right))]"
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        tabIndex={-1}
        data-testid="escrow-mainnet-beta-confirm-dialog"
        className="w-full max-w-md max-h-[min(90dvh,100%)] overflow-y-auto rounded-2xl border border-amber-500/40 bg-sidebar-bg p-4 sm:p-5 text-text-primary shadow-2xl focus:outline-none"
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center rounded-md border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 text-[11px] font-bold tracking-wide text-warn-ink">
            {t("settings.escrowMainnetBetaBadge")}
          </span>
        </div>

        <h2
          id={dialogTitleId}
          className="m-0 mt-2.5 text-base font-semibold text-text-primary"
        >
          {t("settings.escrowMainnetBetaDialogTitle")}
        </h2>

        <p className="m-0 mt-2 text-xs leading-relaxed text-text-secondary">
          {t("settings.escrowMainnetBetaDialogBody")}
        </p>

        <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed text-warn-ink">
          {t("settings.escrowMainnetBetaDialogSeed")}
        </div>

        <label
          htmlFor={ackId}
          className="mt-3.5 flex min-h-11 items-start gap-2.5 rounded-xl border border-border bg-surface-alt/70 p-3 text-xs text-text-primary cursor-pointer"
        >
          <input
            id={ackId}
            type="checkbox"
            data-testid="escrow-mainnet-beta-ack"
            checked={acknowledged}
            onChange={(ev) => onChangeAcknowledged(ev.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-accent cursor-pointer"
          />
          <span className="leading-snug">{t("settings.escrowMainnetBetaAck")}</span>
        </label>

        {/* A Notice, an alert: a FieldError has no live role and nothing here points at it, so a refused Enable was not said. */}
        {error !== null && (
          <div className="mt-2">
            <Notice problem={problemText(error, t)} testId="escrow-mainnet-beta-dialog-error" />
          </div>
        )}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            data-testid="escrow-mainnet-beta-confirm"
            disabled={!acknowledged}
            loading={busy}
            onClick={onConfirm}
          >
            {t("settings.escrowMainnetBetaConfirm")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Settings -> Security & Privacy -> **Protected Payments**: per-profile device-local opt-in toggle for
 * 2-of-3 Taproot Protected Payment contracts on Bitcoin Mainnet (Beta). Off by default; enabling requires
 * an explicit confirmation dialog reminding the user to verify their recovery seed backup.
 */
export function ProtectedPaymentsSettings() {
  const { t } = useI18n();
  const mainnetBeta = useEngineValue((state) => state?.settings.escrowMainnetBeta === true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const switchRef = useRef<HTMLButtonElement>(null);

  const closeDialog = () => {
    if (busy) return;
    setDialogOpen(false);
    setAcknowledged(false);
    requestAnimationFrame(() => {
      switchRef.current?.focus({ preventScroll: true });
    });
  };

  const handleSwitchChange = async (next: boolean) => {
    setError(null);
    if (next) {
      setAcknowledged(false);
      setDialogOpen(true);
      return;
    }
    setBusy(true);
    try {
      await engine.call("updateSettings", {
        settings: { escrowMainnetBeta: false },
      });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmEnable = async () => {
    if (!acknowledged || busy) return;
    setError(null);
    setBusy(true);
    try {
      await engine.call("updateSettings", {
        settings: { escrowMainnetBeta: true },
      });
      setDialogOpen(false);
      setAcknowledged(false);
      requestAnimationFrame(() => {
        switchRef.current?.focus({ preventScroll: true });
      });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const label = t("settings.escrowMainnetBeta");

  return (
    <div id="settings-escrow-mainnet-beta">
      <Section title={t("settings.escrowSection")} testId="settings-protected-payments">
        <Row
          label={label}
          hint={
            <>
              <span>{t("settings.escrowMainnetBetaHint")}</span>
              {error !== null && !dialogOpen && (
                <div className="mt-1">
                  <Notice problem={problemText(error, t)} testId="settings-escrow-mainnet-beta-error" />
                </div>
              )}
            </>
          }
          testId="settings-escrow-mainnet-beta-row"
        >
          {mainnetBeta && (
            <span
              data-testid="settings-escrow-mainnet-beta-badge"
              className="inline-flex shrink-0 items-center rounded-md border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 text-[11px] font-bold tracking-wide text-warn-ink"
            >
              {t("settings.escrowMainnetBetaBadge")}
            </span>
          )}
          <Switch
            ref={switchRef}
            testId="settings-escrow-mainnet-beta"
            label={label}
            checked={mainnetBeta}
            busy={busy}
            onChange={(on) => void handleSwitchChange(on)}
          />
        </Row>
      </Section>

      {dialogOpen && (
        <MainnetBetaConfirmDialog
          acknowledged={acknowledged}
          busy={busy}
          error={error}
          onChangeAcknowledged={setAcknowledged}
          onClose={closeDialog}
          onConfirm={() => void handleConfirmEnable()}
        />
      )}
    </div>
  );
}
