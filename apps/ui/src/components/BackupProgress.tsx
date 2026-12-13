import { useEffect, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../contexts/I18nContext";
import { useBackCloses, useTabTrap } from "../hooks/useDismiss";
import { useIsMobile } from "../hooks/useIsMobile";
import type { BackupJob } from "../hooks/useBackupJob";
import { byteSize } from "../lib/backupFile";
import { Button } from "./wallet/ui";

/**
 * The progress of a backup or restore: what is being done, how many files and bytes are through, and Cancel. A dialog
 * in the middle of the window; on a phone a sheet from the bottom, like the app's other sheets. It takes the window
 * (nothing else should change the profile meanwhile) but the bar keeps moving: the work never blocks the page.
 */
export function BackupProgress({ job, onCancel, returnTo }: { job: BackupJob; onCancel: () => void; returnTo?: RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const phone = useIsMobile();
  const ref = useRef<HTMLDivElement>(null);
  // Closed, the focus goes back to the button that opened it, as the work's end enables it again (a frame later): it
  // was left on the page, and a refused restore had the next Tab start from the top. Not if it went on elsewhere.
  // When that button stays off (a finished backup empties the passphrase, so Download is), `returnTo` takes it: a
  // disabled button refuses the focus, and it stayed on the page.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Read when the progress has closed, not now: the line it points at is drawn by the work's end.
    const then = returnTo;
    ref.current?.focus({ preventScroll: true });
    return () => {
      requestAnimationFrame(() => {
        const lost = !document.activeElement || document.activeElement === document.body;
        if (!lost) return;
        if (opener?.isConnected) opener.focus({ preventScroll: true });
        if (document.activeElement !== opener) then?.current?.focus({ preventScroll: true });
      });
    };
  }, [returnTo]);
  // Tab and Shift+Tab stay on Cancel (or the dialog, once Cancel is gone): from Cancel they went on to the page behind.
  useTabTrap(ref);
  // Back (Android's back gesture) leaves it, and the page under it, as they are while the work runs: it takes an entry
  // again. It moved the page hidden under the sheet, or left the app.
  useBackCloses(() => {});
  const moving = job.bytesTotal > 0 && (job.stage === "writing" || job.stage === "restoring");
  const percent = job.stage === "saving" || job.stage === "verifying" ? 100 : moving ? Math.min(100, Math.floor((job.bytes / job.bytesTotal) * 100)) : null;
  const stage = job.stage === "writing" && !job.sealed ? t("profile.backups.progress.stage.writingPlain") : t(`profile.backups.progress.stage.${job.stage}`);
  const title = job.kind === "backup" ? t("profile.backups.progress.backingUp") : t("profile.backups.progress.restoring");
  // The file being worked on is the one after those already through.
  const fileNow = Math.min(job.filesTotal, job.files + (moving && job.files < job.filesTotal ? 1 : 0));
  return createPortal(<>
    <div aria-hidden="true" className="fixed inset-0 z-50 bg-black/50 animate-fade-in" />
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="backup-progress-title" data-testid="backup-progress" data-stage={job.stage} data-side={phone ? "bottom" : "center"}
      className={`fixed z-50 bg-panel-header border-border shadow-2xl outline-none space-y-3 overflow-y-auto ${phone
        ? "inset-x-0 bottom-0 max-h-[calc(100dvh_-_env(safe-area-inset-top)_-_1rem)] rounded-t-2xl border-t pt-5 pb-[calc(1rem+env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]"
        : "left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(26rem,calc(100vw_-_2_*_max(1rem,env(safe-area-inset-left),env(safe-area-inset-right))))] max-h-[calc(100dvh_-_2_*_max(0.75rem,env(safe-area-inset-top),env(safe-area-inset-bottom)))] rounded-2xl border p-5"}`}>
      {phone && <div aria-hidden="true" className="absolute top-1.5 inset-x-0 mx-auto h-1 w-9 rounded-full bg-border-bright" />}
      <h2 id="backup-progress-title" className="m-0 text-base font-semibold text-text-primary">{title}</h2>
      <p data-testid="backup-progress-stage" aria-live="polite" className="text-sm text-text-secondary">{stage}</p>
      <div role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} data-testid="backup-progress-bar"
        className="progress-track h-2 w-full overflow-hidden rounded-full bg-surface-alt">
        <div className={`progress-fill h-full rounded-full bg-accent ${percent === null ? "w-1/3 animate-pulse" : "transition-[width] duration-150"}`} style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-text-muted min-h-4">
        <span data-testid="backup-progress-files">{job.filesTotal > 0 ? t("profile.backups.progress.files", { done: fileNow, total: job.filesTotal }) : ""}</span>
        <span data-testid="backup-progress-bytes">{job.bytesTotal > 0 ? t("profile.backups.progress.bytes", { done: byteSize(job.bytes, t), total: byteSize(job.bytesTotal, t) }) : ""}</span>
      </div>
      <div className="flex justify-end min-h-10">
        {job.stage !== "saving" && <Button data-testid="backup-progress-cancel" onClick={onCancel}>{t("common.cancel")}</Button>}
      </div>
    </div>
  </>, document.body);
}
