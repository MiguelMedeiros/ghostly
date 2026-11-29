import { Suspense, lazy, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../contexts/I18nContext";
import { useIsLocked } from "../contexts/LockScreenContext";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { Spinner } from "../components/wallet/ui";
import { loadPlsEscrowStudio, studioLauncherCopy, type StudioChatContext, type StudioTabId } from "./studioRegistry";

const LazyPlsEscrowStudio = lazy(() =>
  loadPlsEscrowStudio().then((m) => ({ default: m.PlsEscrowStudio })),
);

/**
 * Accessible modal host for `PLS Escrow Studio`: traps Tab focus (`useDialogFocus`), closes on Escape,
 * backdrop click, or profile lock (`useIsLocked`), and loads the Studio chunk on demand inside `<Suspense>`.
 */
export function PlsEscrowStudioHost({
  chat,
  initialTab,
  onClose,
}: {
  chat?: StudioChatContext | null;
  initialTab?: StudioTabId;
  onClose: () => void;
}) {
  const { language } = useI18n();
  const copy = studioLauncherCopy(language);
  const locked = useIsLocked();
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropDismiss(onClose);

  useDialogFocus(dialogRef, onClose);

  useEffect(() => {
    if (locked) onClose();
  }, [locked, onClose]);

  return createPortal(
    <div
      data-testid="pls-escrow-studio-backdrop"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4 animate-fade-in"
      {...backdrop}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
        className="w-full sm:max-w-3xl min-w-0 overflow-hidden rounded-t-2xl sm:rounded-2xl border border-border bg-panel-header shadow-2xl focus:outline-none pb-[env(safe-area-inset-bottom)]"
      >
        <Suspense
          fallback={
            <div
              role="status"
              data-testid="pls-escrow-studio-loading"
              className="flex items-center justify-center gap-2.5 p-10 text-sm text-text-secondary"
            >
              <Spinner size={18} />
              <span>{copy.title}</span>
            </div>
          }
        >
          <LazyPlsEscrowStudio chat={chat} initialTab={initialTab} onClose={onClose} />
        </Suspense>
      </div>
    </div>,
    document.body,
  );
}
