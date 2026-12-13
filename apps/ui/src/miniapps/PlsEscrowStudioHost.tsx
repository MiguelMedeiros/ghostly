import { createElement, useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../contexts/I18nContext";
import { useIsLocked } from "../contexts/LockScreenContext";
import type { Language } from "../lib/settings";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { focusLost } from "../lib/focus";
import { reloadIfServed } from "../lib/reloadIfServed";
import { useTryAgain } from "../lib/apps/tryAgain";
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
/** `headingId`: the id the Studio gives its visible heading, the one that names the host's dialog. */
type LoadedStudioProps = StudioProps & { headingId?: string };

let LoadedStudio: ComponentType<LoadedStudioProps> | null = null;
let loadLocale: ((language: Language) => Promise<void>) | null = null;
let studioInFlight: Promise<void> | null = null;
let studioFailures = 0;
/**
 * The languages whose Studio strings were asked for and are here (or could not be fetched: the Studio then keeps the
 * one it showed before). The Studio opens once the language it opens in is one of them, a reopen after the app's
 * language changed as the first open: never a frame in the language it showed last.
 */
const localesAsked = new Set<Language>();

function isStudioLoaded(language: Language): boolean {
  return LoadedStudio !== null && localesAsked.has(language);
}

function studioChanged(): void {
  for (const listener of studioListeners) listener();
}

function LoadedStudioView(props: LoadedStudioProps) {
  return LoadedStudio ? createElement(LoadedStudio, props) : null;
}

function requestStudio(language: Language): Promise<void> {
  if (LoadedStudio && loadLocale) {
    if (localesAsked.has(language)) return Promise.resolve();
    return loadLocale(language).then(() => {
      localesAsked.add(language);
      studioChanged();
    });
  }
  if (!studioInFlight) {
    studioInFlight = loadPlsEscrowStudio(language).then(
      (mod) => {
        studioInFlight = null;
        LoadedStudio = mod.PlsEscrowStudio;
        loadLocale = mod.loadStudioLocale;
        localesAsked.add(language);
        studioChanged();
      },
      (error: unknown) => {
        studioInFlight = null;
        studioFailures += 1;
        console.warn("PLS Escrow Studio did not load:", error);
        throw error;
      },
    );
  }
  // Another language's load under way: its chunk is this one's too, then this language's strings.
  return studioInFlight.then(() => requestStudio(language));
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
  // Once loaded, the dialog is named by the heading it shows (Protected Payment, or the Studio's in Developer tools).
  const headingId = useId();
  const backdrop = useBackdropDismiss(onClose);
  // The language it opens in: one chosen while it is open is the Studio's own to load (useStudioI18n), its page kept.
  const [openedIn] = useState(language);
  const studioReady = useSyncExternalStore(subscribeStudio, () => isStudioLoaded(openedIn));
  const [failed, setFailed] = useState(false);
  const [failedAgain, setFailedAgain] = useState(false);
  // Try again as the Apps page's: each try that ends counted, and why it failed keyed on it, a new alert read out again.
  const tryAgain = useTryAgain(() => requestStudio(openedIn).then(() => setFailed(false), () => setFailedAgain(true)));
  const [reloading, setReloading] = useState(false);
  const busy = tryAgain.busy ? "retry" : reloading ? "reload" : null;

  useDialogFocus(dialogRef, onClose);

  useEffect(() => {
    if (locked) onClose();
  }, [locked, onClose]);

  useEffect(() => {
    if (studioReady) return;
    let active = true;
    requestStudio(openedIn).catch(() => {
      if (!active) return;
      setFailed(true);
      setFailedAgain(studioFailures > 1);
    });
    return () => {
      active = false;
    };
  }, [studioReady, openedIn]);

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

  const retry = () => {
    if (busy) return;
    tryAgain.again();
  };

  const reload = async () => {
    if (busy) return;
    setReloading(true);
    await reloadIfServed(location.hash || undefined);
    setReloading(false);
  };

  return createPortal(
    <div
      data-testid="pls-escrow-studio-backdrop"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 pt-[max(0.75rem,env(safe-area-inset-top))] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] sm:pt-[max(1rem,env(safe-area-inset-top))] sm:pb-[max(1rem,env(safe-area-inset-bottom))] sm:pl-[max(1rem,env(safe-area-inset-left))] sm:pr-[max(1rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:sm:pb-2 animate-fade-in"
      {...backdrop}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={studioReady ? undefined : copy.title}
        aria-labelledby={studioReady ? headingId : undefined}
        className="flex flex-col max-h-[min(100%,calc(100dvh-max(0.75rem,env(safe-area-inset-top))))] sm:max-h-[min(92dvh,100%)] w-full sm:max-w-2xl min-w-0 overflow-hidden rounded-t-3xl sm:rounded-2xl border border-border bg-panel-header shadow-2xl focus:outline-none pb-[max(0.75rem,env(safe-area-inset-bottom))] [[data-keyboard=true]_&]:pb-2"
      >
        {studioReady ? (
          <LoadedStudioView
            chat={chat}
            initialTab={initialTab}
            initialMode={initialMode}
            headingId={headingId}
            onClose={onClose}
          />
        ) : failed ? (
          <div
            data-testid="pls-studio-not-loaded"
            className="p-5 space-y-3 text-start min-w-0 overflow-y-auto"
          >
            <div key={tryAgain.tries} role="alert" data-testid="pls-studio-not-loaded-why" className="space-y-1 min-w-0">
              <p className="text-sm font-semibold text-text-primary break-words">{t("errors.app.partNotLoaded")}</p>
              <p className="text-xs text-text-secondary break-words">{t("app.pageNotLoaded.hint")}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                data-testid="pls-studio-retry"
                loading={busy === "retry"}
                disabled={busy !== null}
                onClick={retry}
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
