import { createElement, useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../contexts/I18nContext";
import { useIsLocked } from "../contexts/LockScreenContext";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { focusLost } from "../lib/focus";
import { reloadIfServed } from "../lib/reloadIfServed";
import { Button, Spinner } from "../components/wallet/ui";
import { loadPlsEscrowStudio, studioLauncherCopy, type StudioChatContext, type StudioMode, type StudioTabId } from "./studioRegistry";

type StudioProps = {
  chat?: StudioChatContext | null;
  initialTab?: StudioTabId;
  initialMode?: StudioMode;
  onClose: () => void;
};

const studioListeners = new Set<() => void>();
const subscribeStudio = (listener: () => void) => {
  studioListeners.add(listener);
  return () => {
    studioListeners.delete(listener);
  };
};
let LoadedStudio: ComponentType<StudioProps> | null = null;
let studioInFlight: Promise<ComponentType<StudioProps>> | null = null;
let studioFailures = 0;

function isStudioLoaded(): boolean {
  return LoadedStudio !== null;
}

function LoadedStudioView(props: StudioProps) {
  return LoadedStudio ? createElement(LoadedStudio, props) : null;
}

function requestStudio(): Promise<ComponentType<StudioProps>> {
  if (LoadedStudio) return Promise.resolve(LoadedStudio);
  if (!studioInFlight) {
    studioInFlight = loadPlsEscrowStudio().then(
      (mod) => {
        studioInFlight = null;
        LoadedStudio = mod.PlsEscrowStudio;
        for (const listener of studioListeners) listener();
        return LoadedStudio;
      },
      (error: unknown) => {
        studioInFlight = null;
        studioFailures += 1;
        console.warn("PLS Escrow Studio did not load:", error);
        throw error;
      },
    );
  }
  return studioInFlight;
}

/**
 * Accessible modal host for `PLS Escrow Studio`: traps Tab focus (`useDialogFocus`), closes on Escape,
 * backdrop click, or profile lock (`useIsLocked`), moves focus onto the active Studio tab once loaded,
 * and recovers locally with Try again / Reload if the Studio chunk fails to fetch.
 */
export function PlsEscrowStudioHost({
  chat,
  initialTab,
  initialMode,
  onClose,
}: StudioProps) {
  const { t, language } = useI18n();
  const copy = studioLauncherCopy(language);
  const locked = useIsLocked();
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  const studioReady = useSyncExternalStore(subscribeStudio, isStudioLoaded);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<"retry" | "reload" | null>(null);
  const [failedAgain, setFailedAgain] = useState(false);

  useDialogFocus(dialogRef, onClose);

  useEffect(() => {
    if (locked) onClose();
  }, [locked, onClose]);

  useEffect(() => {
    if (studioReady) return;
    let active = true;
    requestStudio().catch(() => {
      if (!active) return;
      setFailed(true);
      setFailedAgain(studioFailures > 1);
    });
    return () => {
      active = false;
    };
  }, [studioReady]);

  useEffect(() => {
    if (!studioReady) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (document.activeElement === dialog || focusLost()) {
      (
        dialog.querySelector<HTMLElement>("[role='tab'][aria-selected='true']") ??
        dialog.querySelector<HTMLElement>("[data-testid='pls-studio-close']")
      )?.focus({ preventScroll: true });
    }
  }, [studioReady]);

  const retry = async () => {
    if (busy) return;
    setBusy("retry");
    try {
      await requestStudio();
      setFailed(false);
      setBusy(null);
    } catch {
      setFailedAgain(true);
      setBusy(null);
    }
  };

  const reload = async () => {
    if (busy) return;
    setBusy("reload");
    await reloadIfServed(location.hash || undefined);
    setBusy(null);
  };

  return createPortal(
    <div
      data-testid="pls-escrow-studio-backdrop"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 pt-[max(0.75rem,env(safe-area-inset-top))] sm:p-4 animate-fade-in"
      {...backdrop}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
        className="flex flex-col max-h-[calc(100dvh-max(0.75rem,env(safe-area-inset-top)))] sm:max-h-[92dvh] w-full sm:max-w-2xl min-w-0 overflow-hidden rounded-t-3xl sm:rounded-2xl border border-border bg-panel-header shadow-2xl focus:outline-none pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      >
        {studioReady ? (
          <LoadedStudioView chat={chat} initialTab={initialTab} initialMode={initialMode} onClose={onClose} />
        ) : failed ? (
          <div
            role="alert"
            data-testid="pls-studio-not-loaded"
            className="p-5 space-y-3 text-start min-w-0 overflow-y-auto"
          >
            <div className="space-y-1 min-w-0">
              <p className="text-sm font-semibold text-text-primary break-words">{t("errors.app.partNotLoaded")}</p>
              <p className="text-xs text-text-secondary break-words">{t("app.pageNotLoaded.hint")}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                data-testid="pls-studio-retry"
                loading={busy === "retry"}
                disabled={busy !== null}
                onClick={() => void retry()}
              >
                {t("app.pageNotLoaded.tryAgain")}
              </Button>
              {failedAgain && (
                <Button
                  data-testid="pls-studio-reload"
                  loading={busy === "reload"}
                  disabled={busy !== null}
                  onClick={() => void reload()}
                >
                  {t("boot.reload")}
                </Button>
              )}
              <Button data-testid="pls-studio-not-loaded-close" disabled={busy !== null} onClick={onClose}>
                {t("common.close")}
              </Button>
            </div>
          </div>
        ) : (
          <div
            role="status"
            data-testid="pls-escrow-studio-loading"
            className="flex items-center justify-center gap-2.5 p-10 text-sm text-text-secondary"
          >
            <Spinner size={18} />
            <span>{copy.title}</span>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
