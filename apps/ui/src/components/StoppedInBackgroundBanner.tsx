import { useRef } from "react";
import { useI18n } from "../contexts/I18nContext";
import { openAppSettings } from "../desktop/androidCameraRefusal";
import { tabbables } from "../hooks/useDismiss";
import { dismissStoppedInBackground, useStoppedInBackground } from "../lib/stayConnected";
import { touchOnly } from "../lib/touchOnly";

/**
 * Above the chat list once Android ended the app while "Stay connected in the background" held it (lib/stayConnected):
 * its battery saving stops apps out of sight, so the next step is the app's settings, where Battery → Unrestricted lets
 * it stay. Never on a first run, nor when the person stopped it: only after the system did, and once a run.
 */
export function StoppedInBackgroundBanner() {
  const { t } = useI18n();
  const stopped = useStoppedInBackground();
  const banner = useRef<HTMLDivElement>(null);
  /**
   * Its buttons take the banner out with the focus in it: the focus goes on to what Tab would reach next, not the page.
   * On a touch screen (the Android app always is) a field would bring the keyboard up: there it goes past fields.
   */
  const dismiss = () => {
    const box = banner.current;
    if (box?.contains(document.activeElement)) {
      const all = tabbables(document.body).filter((el) => !box.contains(el) && !(touchOnly() && el.matches("input, textarea, select, [contenteditable=true]")));
      const after = all.find((el) => box.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      (after ?? all[all.length - 1])?.focus({ preventScroll: true });
    }
    dismissStoppedInBackground();
  };
  if (!stopped) return null;
  return (
    <div ref={banner} role="status" data-testid="stopped-in-background-banner" className="shrink-0 border-b border-border bg-surface px-4 py-2 flex items-start gap-2.5">
      <span aria-hidden="true" className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-yellow-500" />
      <p className="m-0 min-w-0 flex-1 text-xs text-text-secondary">
        <span className="font-semibold text-text-primary">{t("settings.stayConnectedStopped")}</span>
        <span className="text-text-muted"> · {t("settings.stayConnectedStoppedNext")}</span>
      </p>
      <button type="button" data-testid="stopped-in-background-settings" onClick={() => { dismiss(); void openAppSettings(); }}
        className="tap-target shrink-0 text-xs font-semibold text-accent hover:underline cursor-pointer">
        {t("settings.noticesOpenSettings")}
      </button>
      <button type="button" data-testid="stopped-in-background-dismiss" aria-label={t("common.close")} title={t("common.close")} onClick={dismiss}
        className="tap-target max-md:ms-1 shrink-0 grid place-items-center w-5 h-5 rounded text-text-muted hover:text-text-primary cursor-pointer">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
  );
}
