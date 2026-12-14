import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { useI18n } from "../../contexts/I18nContext";
import { reloadIntoGate } from "../../lib/devices";
import { activeProfileId, listProfiles } from "../../lib/profiles";
import { InfoButton } from "../layout/Section";
import { SCREEN_BUTTON, SCREEN_QUIET } from "./DeviceDialog";
import { type Problem, problemText } from "../../lib/problemText";
import { Notice } from "../ui/Notice";
import { FocusSafeButton } from "../ui/FocusSafeButton";

/*
 * Limited mode (WISP 06 § When a device checks): the active device of a device set could not read which device is
 * active when it started, so its engine runs with nothing published, dialled, paid or settled until a good read (it
 * reads again every 30 seconds). Before the person sees the app in that state they are asked: "Try again" (start again)
 * or "Start anyway" (the app, offline). Once they went on, a line above the chat list says why nothing goes out. While
 * the read at start is out (`startCheck`) the app shows, and nothing is asked: if no source answers, the person is
 * already using the app, so it is not taken away and the line shows at once instead.
 */

/**
 * Whether the first answered state this page got from the engine was limited: a limited start, until the first good
 * read ends it. Later ones (going online) are not.
 */
let startedLimited: boolean | null = null;
/** "Start anyway" was pressed on this page, or the app showed while the read at start was out. */
let goneOn = false;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const stop = engine.subscribe(listener);
  return () => { listeners.delete(listener); stop(); };
};

type Limited = "ask" | "on" | null;
function limitedNow(): Limited {
  const state = engine.state;
  if (!state) return null;
  // The read at start is still out: the app shows as it is, and whether this start was a limited one waits for its
  // answer. Asked for here, the app is on screen: the person goes on with it whatever the answer.
  if (state.startCheck) { goneOn = true; return null; }
  startedLimited ??= !!state.limited;
  if (!state.limited) { startedLimited = false; return null; }
  // A restored copy whose turn is being checked asks nothing: there is nothing to try again, the engine reads by itself.
  if (state.restoreCheck) return "on";
  return startedLimited && !goneOn ? "ask" : "on";
}

/** Tests only: a new page. */
export function resetLimitedStart(): void { startedLimited = null; goneOn = false; }

/** Where this page stands with limited mode: asking, on after "Start anyway" (or a check while going online), or off. */
export function useLimited(): Limited {
  return useSyncExternalStore(subscribe, limitedNow);
}

/** The app, or in its place the question a limited start asks first. */
export function LimitedStartGate({ children }: { children: ReactNode }) {
  return useLimited() === "ask" ? <LimitedStart /> : <>{children}</>;
}

/** "Can't check which device is active": Try again starts the app again, Start anyway opens it offline. */
export function LimitedStart() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  const goOn = () => { goneOn = true; for (const listener of listeners) listener(); };
  return (
    <div role="alertdialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`} data-testid="limited-start" className="h-dvh w-full min-w-0 flex-1 overflow-y-auto bg-chat-bg">
      <div className="mx-auto flex min-h-full w-full max-w-md flex-col justify-center gap-5 px-4 py-8 text-center">
        <div className="space-y-2">
          <div className="text-5xl" aria-hidden="true">👻</div>
          <h1 id={`${id}-title`} data-testid="limited-start-title" className="text-lg font-semibold text-text-primary break-words">{t("devices.limited.title")}</h1>
          <p className="flex items-start justify-center gap-1.5 text-sm text-text-secondary">
            <span id={`${id}-hint`} className="min-w-0 break-words">{t("devices.limited.hint")}</span>
            <InfoButton open={open} onToggle={() => setOpen(!open)} controls={`${id}-info`} testId="limited-start-info" className="mt-px" />
          </p>
          {open && <p id={`${id}-info`} data-testid="limited-start-text" className="rounded-lg bg-surface-hover px-3 py-2 text-start text-xs leading-5 text-text-secondary">{t("devices.limited.info")}</p>}
        </div>
        <div className="flex flex-col items-stretch justify-center gap-2 sm:flex-row sm:items-center">
          <button type="button" autoFocus data-testid="limited-start-retry" onClick={() => void reloadIntoGate()} className={SCREEN_BUTTON}>{t("devices.limited.tryAgain")}</button>
          <button type="button" data-testid="limited-start-go-on" onClick={goOn} className={SCREEN_QUIET}>{t("devices.limited.startAnyway")}</button>
        </div>
      </div>
    </div>
  );
}

/** How long limited mode must last before the line shows: going online checks the turn for a moment every time. */
const BANNER_AFTER_MS = 2_000;

/**
 * Above the chat list while limited mode is on: nothing goes out until Ghostly can check which device is active. The
 * restored copy's line is said by a live region mounted before it shows, empty until then: one added with its text
 * already in it is often not read.
 */
export function LimitedBanner() {
  const restore = useSyncExternalStore(subscribe, () => (engine.state?.limited ? engine.state.restoreCheck ?? null : null));
  return (
    <>
      <p role="status" data-testid="restore-limited-said" className="sr-only">{restore && <RestoreLine check={restore} />}</p>
      {restore ? <RestoreBanner check={restore} /> : <TurnBanner />}
    </>
  );
}

/** The restored copy's title and hint. */
function RestoreLine({ check }: { check: "checking" | "removed" }) {
  const { t } = useI18n();
  return (
    <>
      <span className="font-semibold text-text-primary">{t("devices.limited.restoreBanner")}</span>
      <span className="text-text-muted"> · {check === "removed" ? t("devices.restore.tombstone") : t("devices.limited.restoreBannerHint")}</span>
    </>
  );
}

/**
 * A copy restored from a backup made before the profile had devices, whose turn could not be read (WISP 06 § A backup
 * restored where a device set exists): offline until a read says whether another device runs the profile. Why behind
 * the ⓘ. When the read found that the device set moved after a removal, the person may start it as a profile of its
 * own, by typing its name, as the restore would have asked.
 */
function RestoreBanner({ check }: { check: "checking" | "removed" }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useId();
  const name = listProfiles().find((profile) => profile.id === activeProfileId())?.name ?? "";
  const [error, setError] = useState<Problem | null>(null);
  const startOwn = () => {
    setBusy(true); setError(null);
    void engine.call("deviceRestoreStartOwn").catch((cause: unknown) => setError(problemText(cause, t))).finally(() => setBusy(false));
  };
  // Only the title and hint are said, by LimitedBanner's region: the field, the button, the ⓘ text and the refusal's own
  // alert sit outside it, so a refusal is read once and opening the ⓘ is not news. The title and hint on screen are hidden
  // from screen readers, which find the same words in that region.
  return (
    <div data-testid="restore-limited-banner" data-check={check} className="shrink-0 border-b border-border bg-surface px-4 py-2 space-y-2">
      <div className="flex items-start gap-2.5">
        <span aria-hidden="true" className="mt-1 h-2 w-2 shrink-0 rounded-full bg-yellow-500" />
        <p aria-hidden="true" data-testid="restore-limited-title" className="m-0 min-w-0 flex-1 text-xs text-text-secondary"><RestoreLine check={check} /></p>
        <InfoButton open={open} onToggle={() => setOpen(!open)} controls={`${id}-info`} testId="restore-limited-info" />
      </div>
      {open && <p id={`${id}-info`} data-testid="restore-limited-text" className="m-0 rounded-lg bg-surface-hover px-3 py-2 text-xs leading-5 text-text-secondary">{t("devices.limited.restoreInfo")}</p>}
      {check === "removed" && name && (
        <div className="flex flex-col gap-2 sm:flex-row">
          {/* The name between isolate marks (an attribute has no <bdi>): "Work (2)" keeps its bracket in an Arabic sentence. */}
          <input data-testid="restore-limited-name" className="min-h-11 min-w-0 flex-1 rounded-lg border border-border bg-chat-bg px-3 text-sm text-text-primary" autoComplete="off" spellCheck={false}
            placeholder={t("devices.restore.tombstoneConfirm", { name: `\u2068${name}\u2069` })} aria-label={t("devices.restore.tombstoneConfirm", { name: `\u2068${name}\u2069` })} value={typed} onChange={(e) => setTyped(e.target.value)} />
          <FocusSafeButton type="button" data-testid="restore-limited-own" disabled={busy || typed.trim() !== name.trim()} onClick={startOwn} className={SCREEN_QUIET}>{t("devices.restore.tombstoneGo")}</FocusSafeButton>
        </div>
      )}
      {error && <Notice problem={error} testId="restore-limited-error" />}
    </div>
  );
}

/**
 * Limited mode on an active device that could not read the turn. The line is said by a live region mounted before it
 * shows, empty until then: one added with its text already in it is often not read. The line on screen is hidden from
 * screen readers, which find the same words in the region beside it.
 */
function TurnBanner() {
  const { t } = useI18n();
  const limited = useLimited() === "on";
  // A limited start the person went on with is no moment's check: the line shows at once.
  const atStart = useSyncExternalStore(subscribe, () => limitedNow() === "on" && !!startedLimited);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!limited) { setShown(false); return; }
    const timer = setTimeout(() => setShown(true), BANNER_AFTER_MS);
    return () => clearTimeout(timer);
  }, [limited]);
  const on = limited && (shown || atStart);
  const line = (
    <>
      <span className="font-semibold text-text-primary">{t("devices.limited.banner")}</span>
      <span className="text-text-muted"> · {t("devices.limited.bannerHint")}</span>
    </>
  );
  return (
    <>
      <p role="status" data-testid="limited-banner-said" className="sr-only">{on && line}</p>
      {on && (
        <div aria-hidden="true" data-testid="limited-banner" className="shrink-0 border-b border-border bg-surface px-4 py-2 flex items-center gap-2.5">
          <span className="h-2 w-2 shrink-0 rounded-full bg-yellow-500" />
          <p className="m-0 min-w-0 text-xs text-text-secondary">{line}</p>
        </div>
      )}
    </>
  );
}
