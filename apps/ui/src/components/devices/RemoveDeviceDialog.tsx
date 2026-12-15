import { type MouseEvent, type ReactNode, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { useI18n } from "../../contexts/I18nContext";
import { useSettings } from "../../contexts/SettingsContext";
import { lostWalletLines, removeErrorKey, walletsAtHomeOn } from "../../lib/devices";
import { DeviceDialog, dangerButton, primaryButton, quietButton } from "./DeviceDialog";
import { HomeWallets } from "./HomeWallets";
import { type Problem, problemText } from "../../lib/problemText";
import { Notice } from "../ui/Notice";
import { said } from "../../lib/notices";
import { fillNames } from "../../lib/fillNodes";
import { sizeText } from "../../lib/handoff";

/**
 * Remove (WISP 06 § User experience, Remove): "Remove <device>?", what it means, and "Lost or stolen", which shows the
 * money checklist first. A device that still holds files a move left for later (`later`) says so first, with "Get them
 * now": removed, that device's copy is the only one they had.
 */
export function RemoveDeviceDialog({ device, deviceKey, later, onClose, onRemoved }: { device: string; deviceKey: string; later?: { bytes: number }; onClose(): void; onRemoved?(): void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const [checklist, setChecklist] = useState(false);
  // The wallets at home on that device (WISP 06 § Wallets that stay home): once it is removed, they open here instead.
  const wallet = useSyncExternalStore(subscribe, walletOf);
  const homes = walletsAtHomeOn(wallet, deviceKey);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<Problem | null>(null);
  // Fetched, the next read of the set drops `later` and Get them now goes with its warning: had it the keyboard focus,
  // the focus fell to the page. Remove, the next step, takes it, unless the focus went somewhere else meanwhile. In the
  // commit that takes the warning away (a layout effect): a passive one ran after it, and a check in between found the
  // focus on the page.
  const go = useRef<HTMLButtonElement>(null);
  const focusGo = useRef(false);
  const fetchNow = (event: MouseEvent<HTMLButtonElement>) => {
    if (fetching || busy) return;
    focusGo.current = document.activeElement === event.currentTarget;
    setFetching(true); setFetchError(null);
    void engine.call("deviceFetchLeftFiles", { key: deviceKey }).catch((cause: unknown) => { focusGo.current = false; setFetching(false); setFetchError(problemText(cause, t)); });
  };
  useLayoutEffect(() => {
    if (later || !focusGo.current) return;
    focusGo.current = false;
    const at = document.activeElement;
    if (go.current && (!at || at === document.body || at === go.current.closest("dialog"))) go.current.focus();
  }, [later]);
  const remove = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await engine.call("deviceRemove", { key: deviceKey });
      onRemoved?.();
      onClose();
    } catch (cause) {
      const key = removeErrorKey(cause);
      setError(key ? said(key, t) : problemText(cause, t));
    } finally { setBusy(false); }
  };
  // While the removal runs × and Escape do nothing, as Rename's: closed, its refusal would be said nowhere and the
  // device would stay in the set with nothing said.
  const close = () => { if (!busy) onClose(); };
  // Before the removal the checklist goes Back to Remove: a Done there ended the flow with the device still in the set.
  if (checklist) return <LostChecklist device={device} onClose={onClose} onBack={() => setChecklist(false)} onRemove={() => { setChecklist(false); void remove(); }} />;
  return (
    <DeviceDialog title={fillNames(t("devices.remove.title"), { device })} onClose={close} testId="device-remove">
      <p className="text-text-secondary">{t("devices.remove.text")}</p>
      <p className="text-text-muted text-xs">{t("devices.remove.copy")}</p>
      <HomeWallets wallets={homes} device={device} testId="device-remove-homes" />
      {later && (
        <div data-testid="device-remove-later" className="space-y-2">
          <Notice tone="warning" className="" title={fillNames(t("devices.remove.later", { size: sizeText(later.bytes, t) }), { device })} next={t("devices.remove.laterNext")} />
          {/* Kept while it fetches, `aria-disabled` as Remove's: swapped for its line, the keyboard focus fell to the page
              and stayed there when the fetch failed. Its line is said from the dialog's live line below. */}
          <button type="button" data-testid="device-remove-fetch" aria-disabled={busy || fetching || undefined} aria-busy={fetching || undefined} onClick={fetchNow} className={`${quietButton} ${BUSY}`}>{t("devices.remove.fetch")}</button>
          {fetchError && fetchError.tone !== "wait" && <Notice problem={fetchError} testId="device-remove-fetch-error" className="" />}
        </div>
      )}
      {/* Said from a line there from the start, as Take over's: one that comes with its text is often not read. An error's
          notice is an alert of its own; a wait (no alert) is said here. */}
      <div role="status">
        {later && (fetching
          ? <p data-testid="device-remove-fetching" className="text-xs text-text-secondary">{t("devices.remove.fetching")}</p>
          : fetchError?.tone === "wait" && <Notice problem={fetchError} testId="device-remove-fetch-error" className="" />)}
        {busy && <p data-testid="device-remove-busy" className="text-text-secondary">{t("devices.remove.removing")}</p>}
      </div>
      {error && <Notice problem={error} testId="device-remove-error" className="" />}
      {/* `aria-disabled`, not `disabled`, while it runs: a disabled button drops the keyboard focus to the page, and a
          refusal left it there. A press while busy does nothing. */}
      <button ref={go} type="button" data-testid="device-remove-go" aria-disabled={busy || undefined} aria-busy={busy || undefined} onClick={() => void remove()} className={`${dangerButton} ${BUSY}`}>{t("devices.remove.go")}</button>
      <button type="button" data-testid="device-remove-lost" aria-disabled={busy || undefined} onClick={() => { if (!busy) setChecklist(true); }} className={`${quietButton} ${BUSY}`}>{t("devices.remove.lost")}</button>
    </DeviceDialog>
  );
}

/** A button busy by `aria-disabled` looks as a disabled one does. */
const BUSY = "aria-disabled:opacity-40 aria-disabled:cursor-not-allowed";

const subscribe = (listener: () => void) => engine.subscribe(listener);
const walletOf = () => engine.state?.wallet;
const holdOf = () => !!engine.state?.settings.holdStorage;

/**
 * "Lost or stolen?": the written checklist of phase 1. First the storage keys, when storage is set up (the copy holds
 * them); then one line per wallet the lost device could spend from; then the chats. "Remove <device>" at the end, and
 * Back to the Remove dialog when it comes before the removal (onBack), else Done.
 */
export function LostChecklist({ device, onClose, onRemove, onBack }: { device?: string; onClose(): void; onRemove?(): void; onBack?(): void }) {
  const { t } = useI18n();
  const { settings } = useSettings();
  const wallet = useSyncExternalStore(subscribe, walletOf);
  const hold = useSyncExternalStore(subscribe, holdOf);
  const lines = lostWalletLines(wallet);
  const storage = hold || !!settings.backupS3;
  return (
    <DeviceDialog title={t("devices.lost.title")} onClose={onClose} testId="device-lost">
      <p className="text-text-secondary">{t("devices.lost.hint")}</p>
      <ol className="space-y-2" data-testid="device-lost-lines">
        {([
          storage &&{ testId: "device-lost-storage", title: t("devices.lost.storage"), hint: t("devices.lost.storageHint") },
          lines.cashu && { testId: "device-lost-cashu", title: t("devices.lost.cashu"), hint: t("devices.lost.cashuHint") },
          // A Lightning card's name is the person's own, isolated: "Alby (old)" kept its brackets apart in an Arabic line.
          ...lines.phrase.map((name) => ({ testId: "device-lost-phrase", key: name, title: fillNames(t("devices.lost.phrase"), { wallet: name }) })),
          ...lines.remote.map((name) => ({ testId: "device-lost-lightning", key: name, title: fillNames(t("devices.lost.lightning"), { wallet: name }) })),
          { testId: "device-lost-chats", title: t("devices.lost.chats"), hint: t("devices.lost.chatsHint") },
        ] as (LineOf | false)[]).filter((line): line is LineOf => !!line).map(({ key, ...line }, index) => <Line key={`${line.testId}:${key ?? ""}`} n={index + 1} {...line} />)}
      </ol>
      {onRemove && device && <button type="button" data-testid="device-lost-remove" onClick={onRemove} className={primaryButton}><span>{fillNames(t("devices.lost.remove"), { device })}</span></button>}
      {onBack
        ? <button type="button" data-testid="device-lost-back" onClick={onBack} className={quietButton}>{t("common.back")}</button>
        : <button type="button" data-testid="device-lost-done" onClick={onClose} className={quietButton}>{t("devices.lost.done")}</button>}
    </DeviceDialog>
  );
}

/** A checklist line; `key` tells apart lines of one kind (one per wallet). */
type LineOf = { testId: string; key?: string; title: ReactNode; hint?: string };

function Line({ n, title, hint, testId }: { n: number; title: ReactNode; hint?: string; testId: string }) {
  return (
    <li data-testid={testId} className="flex gap-3 rounded-lg bg-surface-alt px-3 py-2.5">
      <span aria-hidden="true" className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-accent/15 text-[11px] font-bold text-accent tabular-nums">{n}</span>
      <span className="min-w-0 space-y-0.5">
        <span className="block text-text-primary">{title}</span>
        {hint && <span className="block text-xs text-text-muted">{hint}</span>}
      </span>
    </li>
  );
}
