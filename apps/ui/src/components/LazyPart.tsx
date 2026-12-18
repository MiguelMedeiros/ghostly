import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useT } from "../contexts/I18nContext";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { reloadIfServed } from "../lib/reloadIfServed";
import { Button } from "./wallet/ui";

export interface LazyPartOptions<P> {
  /** Renders the failure notice as a modal dialog (with backdrop, Escape, and Tab trap). */
  dialog?: boolean;
  /** Optional close handler read from the component's own props (e.g. `onClose`, `onDone`). */
  closeOf?: (props: P) => (() => void) | undefined;
  /** Optional element ref to return focus to when `dialog` closes after its opener menu row unmounted. */
  fallbackOf?: (props: P) => RefObject<HTMLElement | null> | undefined;
  /** Optional placeholder drawn while its file loads (nothing by default). */
  pending?: ReactNode;
  /** Optional place the failure notice is drawn in, read from the component's own props (e.g. a modal panel's focus). */
  notLoadedIn?: (props: P, notice: ReactNode) => ReactNode;
}

export type LazyPartProps<P> = P & {
  /** Optional dismiss handler used only while the lazy part's file failed to load. */
  onNotLoadedClose?: () => void;
};

/**
 * A sub-surface loaded on demand (Companion Sync on Profile, the composer's identity picker, Add an identity,
 * a Lightning address's payment steps, a chat's Apps, an app's card and panel, a group's Create escrow, a chat's escrow bar). Once loaded, it renders immediately with no Suspense reveal delay.
 *
 * When its file cannot be fetched (the connection dropped before its first use, or a deploy replaced the build's
 * files under an open tab), it catches the failure in its own place and offers Try again (plus Reload once that
 * fails, and Close where dismissible) instead of letting an uncaught Suspense rejection take down the whole app.
 */
export function lazyPart<P extends object>(
  load: () => Promise<ComponentType<P>>,
  options?: LazyPartOptions<P>,
): ComponentType<LazyPartProps<P>> {
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  let Loaded: ComponentType<P> | null = null;
  let inFlight: Promise<ComponentType<P>> | null = null;
  let failures = 0;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const request = (): Promise<ComponentType<P>> => {
    if (Loaded) return Promise.resolve(Loaded);
    if (!inFlight) {
      inFlight = load().then(
        (component) => {
          inFlight = null;
          Loaded = component;
          notify();
          return component;
        },
        (error: unknown) => {
          inFlight = null;
          failures += 1;
          console.warn("A part of Ghostly did not load:", error);
          throw error;
        },
      );
    }
    return inFlight;
  };

  return function LazyPart(allProps: LazyPartProps<P>) {
    const { onNotLoadedClose, ...rest } = allProps;
    const props = rest as P;
    const Shown = useSyncExternalStore(subscribe, () => Loaded);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
      if (Loaded) return;
      let active = true;
      setFailed(false);
      request().catch(() => {
        if (active) setFailed(true);
      });
      return () => {
        active = false;
      };
    }, [Shown]);

    if (Shown) return <Shown {...props} />;
    if (!failed) return options?.pending ?? null;

    const close = onNotLoadedClose ?? options?.closeOf?.(props);
    const notice = (
      <PartNotLoaded
        again={() => request().then(() => undefined)}
        retried={failures > 1}
        dialog={options?.dialog}
        onClose={close}
        fallback={options?.fallbackOf?.(props)}
      />
    );
    return options?.notLoadedIn ? options.notLoadedIn(props, notice) : notice;
  };
}

function PartNotLoaded({
  again,
  retried,
  dialog = false,
  onClose,
  fallback,
}: {
  again: () => Promise<void>;
  retried: boolean;
  dialog?: boolean;
  onClose?: () => void;
  fallback?: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const [busy, setBusy] = useState<"retry" | "reload" | null>(null);
  const [failedAgain, setFailedAgain] = useState(retried);

  const retry = async (button: HTMLButtonElement) => {
    if (busy) return;
    setBusy("retry");
    const region = button.closest<HTMLElement>("main, [role='dialog']");
    try {
      await again();
      if (document.activeElement === button || document.activeElement === document.body) {
        region?.focus({ preventScroll: true });
      }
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

  const content = (
    <div
      role="alert"
      data-testid="part-not-loaded"
      className="rounded-xl border border-border bg-surface p-4 text-start space-y-3 min-w-0"
    >
      <div className="space-y-1 min-w-0">
        <p className="text-sm font-semibold text-text-primary break-words">{t("errors.app.partNotLoaded")}</p>
        <p className="text-xs text-text-secondary break-words">{t("app.pageNotLoaded.hint")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          data-testid="part-not-loaded-retry"
          loading={busy === "retry"}
          disabled={busy !== null}
          onClick={(event) => void retry(event.currentTarget)}
        >
          {t("app.pageNotLoaded.tryAgain")}
        </Button>
        {failedAgain && (
          <Button
            data-testid="part-not-loaded-reload"
            loading={busy === "reload"}
            disabled={busy !== null}
            onClick={() => void reload()}
          >
            {t("boot.reload")}
          </Button>
        )}
        {onClose && (
          <Button data-testid="part-not-loaded-close" disabled={busy !== null} onClick={onClose}>
            {t("common.close")}
          </Button>
        )}
      </div>
    </div>
  );

  if (!dialog) return content;
  return <PartNotLoadedDialog onClose={onClose} fallback={fallback}>{content}</PartNotLoadedDialog>;
}

function PartNotLoadedDialog({
  onClose,
  fallback,
  children,
}: {
  onClose?: () => void;
  fallback?: RefObject<HTMLElement | null>;
  children: React.ReactNode;
}) {
  const t = useT();
  const noop = () => {};
  const close = onClose ?? noop;
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropDismiss(close);
  useDialogFocus(dialogRef, close, () => true, fallback);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4 animate-fade-in"
      {...backdrop}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("errors.app.partNotLoaded")}
        data-testid="part-not-loaded-dialog"
        // Below `sm` a sheet across the whole screen: its words and buttons keep clear of the side cutouts, as the Apps
        // sheets' do (ChatAppsDialog.tsx); centred from `sm`, the layer's padding keeps it clear.
        className="w-full sm:max-w-md min-w-0 rounded-t-2xl sm:rounded-2xl border border-border bg-panel-header pt-4 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] sm:px-4 shadow-2xl focus:outline-none pb-[calc(1rem+env(safe-area-inset-bottom))]"
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
