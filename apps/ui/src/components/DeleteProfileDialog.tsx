import { useEffect, useState, useRef, type RefObject } from "react";
import { useI18n } from "../contexts/I18nContext";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { deleteProfile, profileLock, profileSummary, type ProfileSummary } from "../lib/profileData";
import { lockRetryAt } from "../lib/lockAttempts";
import { backupFileName, isCancelled } from "../lib/profileBackup";
import { backUpToFile } from "../lib/backupFile";
import { useBackupJob } from "../hooks/useBackupJob";
import { BackupProgress } from "./BackupProgress";
import { baseProfileName, type ProfileEntry } from "../lib/profiles";
import { input } from "./wallet/ui";
import { InputGroup } from "./layout";
import { formatAmount } from "../lib/amount";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { fillNames } from "../lib/fillNodes";
import { isolate } from "../lib/ownStatus";
import { FocusSafeButton } from "./ui/FocusSafeButton";

/**
 * Deleting a profile removes its chats, keys and wallets for good. The dialog says what is inside, offers
 * a backup first, and asks for the profile's name. Deleted, the control that asked goes with its row: `returnFocus`
 * has the focus then.
 */
export function DeleteProfileDialog({ entry, onClose, returnFocus }: { entry: ProfileEntry; onClose: () => void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { t, language } = useI18n();
  const backdrop = useBackdropDismiss(onClose);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, onClose, undefined, returnFocus);
  const [summary, setSummary] = useState<ProfileSummary | null>(null);
  const [typed, setTyped] = useState(""), [passphrase, setPassphrase] = useState("");
  const [backingUp, setBackingUp] = useState(false), [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState<Problem | null>(null);
  const { job, start, saving, end, cancel } = useBackupJob();
  const locked = !!profileLock(entry.id);
  // Its name without the word the app adds to a restored one: what the backup file is named after and what to type.
  const plain = baseProfileName(entry.id) ?? entry.name;
  const [lockPassword, setLockPassword] = useState("");
  // Wrong lock passwords wait as on that profile's lock screen (lib/lockAttempts.ts), counted down the same way.
  const [retryAt, setRetryAt] = useState(() => (locked ? lockRetryAt(entry.id) : null));
  const [now, setNow] = useState(Date.now);
  const waitSeconds = retryAt ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;
  useEffect(() => { void profileSummary(entry.id).then(setSummary, () => setSummary(null)); }, [entry.id]);
  useEffect(() => {
    if (!retryAt || retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= retryAt) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [retryAt]);

  const parts = summary ? [
    summary.chats === 1 ? t("profile.chatOne") : t("profile.chatCount", { count: summary.chats }),
    summary.cashuSats ? t("profile.delete.cashuSats", { amount: formatAmount(summary.cashuSats, language) }) : "",
    // Sats a withdrawal has taken from Cashu and not yet paid out, and escrows only this profile's keys spend.
    summary.withdrawalSats ? t("profile.delete.withdrawalSats", { amount: formatAmount(summary.withdrawalSats, language) }) : "",
    summary.escrows ? t("profile.delete.escrowCount", { count: summary.escrows }) : "",
    ...summary.wallets.map((name) => t("profile.delete.wallet", { name })),
    summary.services ? (summary.services === 1 ? t("profile.delete.serviceOne") : t("profile.delete.serviceCount", { count: summary.services })) : "",
  ].filter(Boolean) : [];
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (e) {
      setError(problemText(e, t));
      if (locked) { setNow(Date.now()); setRetryAt(lockRetryAt(entry.id)); }
    } finally { setBusy(false); }
  };
  const button = "px-4 py-2 min-h-10 touch:min-h-11 whitespace-nowrap rounded-lg text-sm cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed";

  // Padded clear of the notch, the home bar and the sides, as Set status is (StatusPicker.tsx).
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:pb-2 animate-fade-in" {...backdrop}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="delete-profile-title" data-testid="delete-profile" className="focus:outline-none w-full max-w-sm max-h-full overflow-y-auto bg-panel-header border border-border rounded-2xl shadow-2xl p-5 space-y-4">
        {job && <BackupProgress job={job} onCancel={cancel} />}
        <div className="space-y-1">
          <h2 id="delete-profile-title" className="text-base font-semibold text-text-primary break-words">{fillNames(t("profile.delete.title"), { name: entry.name })}</h2>
          <p className="text-sm text-text-muted" data-testid="delete-profile-summary">{summary ? parts.join(" · ") : t("profile.delete.reading")}</p>
          {!!summary?.removalsPending && <p className="text-sm text-text-muted" data-testid="delete-profile-removals">{t("profile.delete.removalsPending", { count: summary.removalsPending })}</p>}
          <p className="text-sm text-danger">{t("profile.delete.warning")}</p>
        </div>

        {!backingUp ? (
          <button type="button" onClick={() => setBackingUp(true)} className="min-h-10 touch:min-h-11 text-sm text-accent hover:underline cursor-pointer">{saved ? t("profile.delete.downloaded") : t("profile.delete.backupFirst")}</button>
        ) : (
          <InputGroup>
            <input type="password" autoComplete="new-password" aria-label={t("profile.delete.backupPassphrase")} className={input} placeholder={t("profile.backups.passphraseNew")} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
            <FocusSafeButton type="button" disabled={busy || passphrase.length < 12 || (locked && (!lockPassword || waitSeconds > 0))} className={`${button} bg-surface-alt text-text-primary border border-border`}
              onClick={() => void run(async () => {
                // The desktop app asks where to save it; closing that dialog, or Cancel, saves nothing, and the passphrase stays to try again.
                try {
                  const { how } = await backUpToFile({ passphrase, id: entry.id, lockPassword, ...start("backup", true) }, backupFileName(plain), saving);
                  if (how === "cancelled") return;
                } catch (e) { if (isCancelled(e)) return; throw e; } finally { end(); }
                setSaved(true); setBackingUp(false); setPassphrase("");
              })}>{t("common.save")}</FocusSafeButton>
          </InputGroup>
        )}

        {locked && <input data-testid="delete-profile-password" type="password" autoComplete="current-password" aria-label={t("profile.delete.lockPasswordLabel", { name: isolate(entry.name) })} className={input} placeholder={t("profile.delete.lockPassword")} value={lockPassword} onChange={(e) => setLockPassword(e.target.value)} />}
        <input data-testid="delete-profile-confirm" aria-label={t("profile.delete.confirmLabel")} className={input} placeholder={t("profile.delete.confirmPlaceholder", { name: isolate(plain) })} value={typed} onChange={(e) => setTyped(e.target.value)} />
        {waitSeconds > 0 ? (
          <p className="text-xs text-danger" role="alert">{t("lockScreen.tooManyAttempts", { seconds: waitSeconds })}</p>
        ) : error && <Notice problem={error} className="text-xs" />}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className={`${button} bg-surface-alt text-text-primary border border-border`}>{t("common.cancel")}</button>
          <FocusSafeButton type="button" data-testid="delete-profile-go" disabled={busy || typed.trim() !== plain || (locked && (!lockPassword || waitSeconds > 0))} onClick={() => void run(async () => { await deleteProfile(entry.id, lockPassword); onClose(); })}
            className={`${button} bg-danger-fill text-white font-semibold forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText]`}>{busy ? t("profile.delete.deleting") : t("common.delete")}</FocusSafeButton>
        </div>
      </div>
    </div>
  );
}
