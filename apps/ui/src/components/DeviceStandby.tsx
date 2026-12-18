import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { DeviceGateView } from "@ghostly/browser/devices/gate";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import { getBrowserHost } from "@ghostly/browser/host";
import { engine } from "@ghostly/browser/platform/engine";
import { useI18n } from "../contexts/I18nContext";
import { NAME, withName } from "./apps/aroundName";
import { useLockPassedNow } from "../contexts/LockScreenContext";
import { DEVICE_SET_EVERY_MS, listNamesFor, reenrollHere, reloadIntoGate, useConnectionCheck, useDeviceSet } from "../lib/devices";
import { HandoffOffer, HandoffProgress, UseHereDialog } from "./devices/Handoff";
import { TakeoverDialog } from "./devices/TakeoverDialog";
import { RemoveHereDialog } from "./devices/RemoveHereDialog";
import { DeviceGlyph } from "./devices/DeviceGlyph";
import { SCREEN_BUTTON, SCREEN_QUIET } from "./devices/DeviceDialog";
import { InfoButton } from "./layout/Section";
import { handoffProblem, useHandoffView } from "../lib/handoff";
import { activeProfileId, listProfiles, switchProfile } from "../lib/profiles";
import { deviceWakeWords, useStandbyPush } from "../lib/wakePush";
import { useComputerAwake } from "../lib/keepAwake";
import { useFocusKept } from "../hooks/useFocusKept";
import { said } from "../lib/notices";
import { fillNames } from "../lib/fillNodes";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";

const LINK = "min-h-11 px-2 text-sm text-text-muted underline underline-offset-2 hover:text-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded";
/** A part of the screen with more than a line in it: an offer, the progress of a move, the new device list. */
const PANEL = "rounded-xl border border-border bg-surface p-4 text-start text-sm";
/** A button that waits on the engine looks off, and keeps the keyboard focus: `aria-disabled`, not `disabled`. */
const BUSY = "aria-disabled:opacity-40 aria-disabled:cursor-progress";

/**
 * The standby screen (WISP 06 § User experience, "What a standby shows"): the state this device is in for the profile
 * in a title and one hint, why behind the ⓘ, then what can be done here (Use here, an offer from the active device, the
 * progress of a move, a takeover), the person's other devices and their links, and the other profiles of this device,
 * one click away. Nothing of the profile itself is on it.
 */
export function DeviceStandby({ gate: asked }: { gate: DeviceGateView }) {
  const { t } = useI18n();
  // A view that asks for the reload (a move's copy installed, or the move done) says nothing of where the device stands:
  // the taking device read "Active on another device, on standby" until the page went. The screen stays as it was; a
  // page whose first view is a reload says that one.
  const [shown, setShown] = useState(asked);
  if (!asked.reload && shown !== asked) setShown(asked);
  const gate = asked.reload ? { ...shown, reload: asked.reload, keepUnlocked: asked.keepUnlocked } : asked;
  const lockPassedNow = useLockPassedNow();
  const [open, setOpen] = useState(false);
  const id = useId();
  const others = otherProfiles();
  const unfinished = gate.state === "standby" && !!gate.unfinished;
  const takeover = useTakeoverInfo(gate.state, gate.activeDevice);
  // A copy restored from a backup where the profile is active elsewhere (WISP 06 § A backup restored where a device set
  // exists): it starts nothing until the person takes over or removes it.
  const restored = gate.state === "standby" && takeover?.copy === "restored";
  // Out of its set for good (WISP 06 § Removing a device): nothing it can accept brings it back, or it was removed.
  const reenroll = !!gate.reenroll && (gate.state === "moving" || gate.state === "removed");
  const offersReenroll = reenroll || gate.state === "removed";
  const reenrollButton = useRef<HTMLButtonElement>(null);
  const [removingHere, setRemovingHere] = useState(false);
  // Removed while this screen was open: what had the keyboard focus (Use here, its dialog, a Check connection) went with
  // that change. The focus goes to Add this device, not to the page; a screen that opens removed leaves it where it is.
  const offered = useRef(offersReenroll);
  useEffect(() => {
    const was = offered.current;
    offered.current = offersReenroll;
    if (was || !offersReenroll) return;
    if (!document.activeElement || document.activeElement === document.body) reenrollButton.current?.focus();
  }, [offersReenroll]);
  // The new device list answered (This is right): its button went with it. The focus goes to Use here, else to the title.
  // This is wrong removes the device, and the effect above gives it to Add this device.
  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const noticed = useRef(!!gate.notice);
  useEffect(() => {
    const was = noticed.current;
    noticed.current = !!gate.notice;
    if (!was || gate.notice) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    (root.current?.querySelector<HTMLElement>('[data-testid="handoff-use-here"]') ?? heading.current)?.focus();
  }, [gate.notice]);
  const title = unfinished ? t("devices.standby.unfinished.title")
    : reenroll ? t("devices.standby.reenroll.title")
    : restored ? (gate.activeDevice ? fillNames(t("devices.restore.activeOn"), { device: gate.activeDevice }) : t("devices.restore.activeOnUnnamed"))
    : gate.state === "standby"
      ? (gate.activeDevice ? fillNames(t("devices.standby.title.standby"), { device: gate.activeDevice }) : t("devices.standby.title.standbyUnnamed"))
      : t(`devices.standby.title.${gate.state}`);
  const hint = unfinished
    ? (gate.activeDevice ? fillNames(t("devices.standby.unfinished.hint"), { device: gate.activeDevice }) : t("devices.standby.unfinished.hintUnnamed"))
    : restored ? t("devices.takeover.restoredHint")
    : reenroll ? t("devices.standby.reenroll.hint")
    : gate.state === "moving" && gate.activeDevice ? fillNames(t("devices.standby.hint.movingOn"), { device: gate.activeDevice })
    : gate.state === "removed" && gate.activeDevice ? fillNames(t("devices.standby.hint.removedFrom"), { device: gate.activeDevice })
    : gate.state === "superseded" && gate.activeDevice ? fillNames(t("devices.standby.hint.supersededBy"), { device: gate.activeDevice })
    : t(`devices.standby.hint.${gate.state}`);
  // A handoff froze this device or installed what it took: the pages start again into the gate.
  // The read at start found another device's turn just after the unlock: that unlock carries, if it still stands.
  useEffect(() => { if (gate.reload) void reloadIntoGate({ keepUnlocked: !!gate.keepUnlocked && lockPassedNow() }); }, [gate.reload, gate.keepUnlocked, lockPassedNow]);
  // The screen back in front is a screen opened again (WISP 06 § When a device checks): the turn is read once more.
  useTurnReadOnReturn(gate.state !== "unreadable");
  // What this device's push worker shows while it is not the active one, and its subscription kept (WISP 06 § Push and the phone).
  useStandbyPush({ title: "Ghostly", body: t("pwa.wakeNotice"), call: t("pwa.wakeCall"), ...deviceWakeWords(t) }, gate.state !== "unreadable" && gate.state !== "removed");
  // Desktop: a handoff that runs here (this device takes the profile, or gives it in pass 2) keeps the computer awake.
  useComputerAwake();
  return (
    <main ref={root} data-testid="device-standby" data-state={gate.state} data-unfinished={unfinished ? "true" : undefined} className="h-dvh w-full min-w-0 flex-1 overflow-y-auto bg-chat-bg">
      <div className="mx-auto flex min-h-full w-full max-w-md flex-col justify-center gap-5 px-4 py-8 text-center">
        <div className="space-y-2">
          <div className="text-5xl" aria-hidden="true">👻</div>
          {/* The state is the only thing read aloud when it changes: a live region around the whole screen read all of it again at each change of a link or of a move. */}
          <h1 ref={heading} tabIndex={-1} data-testid="device-standby-title" aria-live="polite" className="text-lg font-semibold text-text-primary break-words outline-none">{title}</h1>
          <p className="flex items-start justify-center gap-1.5 text-sm text-text-secondary">
            <span data-testid="device-standby-hint" aria-live="polite" className="min-w-0 break-words">{hint}</span>
            <InfoButton open={open} onToggle={() => setOpen(!open)} controls={id} testId="device-standby-info" className="mt-px" />
          </p>
          {open && (
            <div id={id} data-testid="device-standby-text" className="rounded-lg bg-surface-hover px-3 py-2 text-start text-xs leading-5 text-text-secondary break-words space-y-1.5">
              <p>{t(gate.state === "unreadable" ? "devices.standby.unreadableInfo" : "devices.standby.info")}</p>
              {gate.detail && <p>{t("app.profileUnavailable.detail")} <span dir="ltr" lang="en" className="font-mono">{gate.detail}</span></p>}
            </div>
          )}
        </div>
        {gate.state === "unreadable" && (
          <Actions><button type="button" data-testid="device-standby-retry" onClick={() => void tryAgain()} className={SCREEN_BUTTON}>{t("app.profileUnavailable.tryAgain")}</button></Actions>
        )}
        {unfinished && <Unfinished />}
        {gate.state === "standby" && gate.notice && <SetNotice names={gate.notice} />}
        {offersReenroll && (
          <Actions>
            <button ref={reenrollButton} type="button" data-testid="device-standby-reenroll" onClick={() => reenrollHere()} className={SCREEN_BUTTON}>{t("devices.join.addThis")}</button>
            {/* The frozen copy this device keeps is not encrypted (WISP 06 § Removing a device): it can be taken off here. */}
            <button type="button" data-testid="device-standby-remove-here" onClick={() => setRemovingHere(true)} className={SCREEN_QUIET}>{t("devices.standby.removeHere.button")}</button>
          </Actions>
        )}
        {removingHere && <RemoveHereDialog onClose={() => setRemovingHere(false)} />}
        {!unfinished && !restored && (gate.state === "standby" || gate.state === "superseded" || gate.state === "releasing" || gate.state === "taking") && <StandbyHandoff gate={gate} />}
        {!unfinished && takeover?.offered && <Takeover gate={gate} info={takeover} />}
        {/* Out of its set, the set this device kept is an old one: its Active device may not be the one in use now. */}
        {gate.state !== "unreadable" && !offersReenroll && !unfinished && <Links />}
        {others.length > 0 && (
          <nav aria-label={t("devices.standby.others")} className="space-y-2 border-t border-border pt-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">{t("devices.standby.others")}</p>
            <div className="flex flex-wrap justify-center gap-2">
              {others.map((profile) => (
                <button key={profile.id} type="button" data-testid="device-standby-switch" onClick={() => switchProfile(profile.id, { route: "/" })} className={SCREEN_QUIET}>
                  {withName(t("profileSwitcher.switchTo", { name: NAME }), profile.name)}
                </button>
              ))}
            </div>
          </nav>
        )}
      </div>
    </main>
  );
}

/** A row of the screen's buttons: one under the other on a phone, side by side above. */
function Actions({ children }: { children: ReactNode }) {
  return <div className="flex flex-col items-stretch justify-center gap-2 sm:flex-row sm:flex-wrap sm:items-center">{children}</div>;
}

/**
 * The handoff on a device that is not the active one (WISP 06 § The handoff): Use here and the offer of a push on a
 * standby, the progress of a pull, pass 2 of a device that is moving away, and the settle wait of one that takes over.
 */
function StandbyHandoff({ gate }: { gate: DeviceGateView }) {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  // This screen stays up for hours with no move: asked as often as the set, not twice a second. Use here's dialog closing
  // asks at once, so a pull it started shows its steps, not Use here again.
  const view = useHandoffView(!asking, DEVICE_SET_EVERY_MS);
  const device = gate.activeDevice ?? t("devices.join.otherDevice");
  // Released, and the other device's word that it took the profile not heard yet: Use here stays (WISP 06 § What a standby
  // shows), and reads the turn first. That word can be lost, and this screen would otherwise wait for it for good.
  const released = view?.role === "giver" && view.step === "switching";
  const running = !!view && view.step !== "failed" && view.step !== "offer" && !released;
  // Use here started a move: its button, which the dialog gives the focus back to, leaves while the move runs. The keyboard
  // focus goes to the move (its Cancel, else its steps), not to the page; a move that stops there says why in those steps.
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(false);
  useEffect(() => {
    if (!follow || !running) return;
    setFollow(false);
    focusMove(box.current);
  }, [follow, running]);
  // The offer answered (Use here, Not now) or taken back by the other device: its buttons go with it, and the keyboard
  // focus goes the same way (the move's Cancel, else its steps, else Use here), not to the page.
  const offered = view?.step === "offer";
  const wasOffered = useRef(offered);
  useEffect(() => {
    const was = wasOffered.current;
    wasOffered.current = offered;
    if (was && !offered) focusMove(box.current);
  }, [offered]);
  // The turn checked again (Try again after a settle that failed): its button goes once the check runs, and the keyboard
  // focus goes to the move's steps, not to the page.
  const settleFailed = gate.state === "taking" && view?.step === "failed" && view.failure === "settle";
  const wasSettleFailed = useRef(settleFailed);
  useEffect(() => {
    const was = wasSettleFailed.current;
    wasSettleFailed.current = settleFailed;
    if (was && !settleFailed) focusMove(box.current);
  }, [settleFailed]);
  // Try again on a forced takeover that could not check the turn: its button goes once the check runs, and the keyboard
  // focus goes to the line that says it is checking, not to the page. That line goes in turn when the check runs out
  // again: a focus it had goes to Try again.
  const unsettled = !view && gate.state === "taking" && !!gate.unsettled;
  const wasUnsettled = useRef(unsettled);
  useEffect(() => {
    const was = wasUnsettled.current;
    wasUnsettled.current = unsettled;
    if (was === unsettled || (document.activeElement && document.activeElement !== document.body)) return;
    if (unsettled) { box.current?.querySelector<HTMLElement>('[data-testid="takeover-settle-retry"]')?.focus(); return; }
    focusMove(box.current);
    if (document.activeElement && document.activeElement !== document.body) return;
    box.current?.querySelector<HTMLElement>('[data-testid="handoff-line"]')?.focus();
  }, [unsettled]);
  if (!view && gate.state === "releasing") return null;
  // Not while the new device list waits for an answer: "If this list looks wrong, do not use this device". A replaced
  // device takes the profile back the same way (WISP 06 § User experience): what only it holds stays, in Data and storage.
  const useHere = (gate.state === "standby" || gate.state === "superseded") && !gate.notice && !running && view?.step !== "offer";
  return (
    <div ref={box} className="space-y-3" data-testid="handoff-standby">
      {view?.step === "offer" && <div className={PANEL}><HandoffOffer view={view} /></div>}
      {/* The settle wait ended in a failure: the keyboard focus on its ⓘ goes to Try again. */}
      {view && view.step !== "offer" && <div className={PANEL}><HandoffProgress view={view} onCancel={() => engine.call("deviceHandoffCancel")}
        afterWait={() => box.current?.querySelector<HTMLElement>('[data-testid="handoff-settle-retry"], [data-testid="handoff-use-here"]')} /></div>}
      {!view && gate.state === "taking" && !unsettled && <p data-testid="handoff-line" tabIndex={-1} className="text-sm text-text-secondary outline-none">{t("devices.handoff.step.settling")}</p>}
      {/* A forced takeover whose settle read could not be made within 2 minutes: Try again checks for 2 minutes more. */}
      {unsettled && (
        <>
          <p data-testid="handoff-line" role="alert" className="text-sm text-text-secondary">{t("devices.handoff.fail.settle")}</p>
          <Actions><button type="button" data-testid="takeover-settle-retry" onClick={() => void engine.call("deviceTurnCheck", { again: true }).catch(() => {})} className={SCREEN_BUTTON}>{t("devices.handoff.tryAgain")}</button></Actions>
        </>
      )}
      {/* Installed, and the turn could not be checked within 2 minutes: Try again checks it again. */}
      {settleFailed && <SettleRetry device={device} />}
      {/* After a move that failed, the same button starts it again: the files already copied are not sent twice. */}
      {useHere && <Actions><button type="button" data-testid="handoff-use-here" onClick={() => { setFollow(false); setAsking(true); }} className={SCREEN_BUTTON}>{view?.step === "failed" ? t("devices.handoff.tryAgain") : t("devices.handoff.useHere")}</button></Actions>}
      {asking && <UseHereDialog device={device} onClose={() => setAsking(false)} onStarted={() => setFollow(true)} />}
    </div>
  );
}

/** The keyboard focus that went to the page goes to the move in `box`: its Cancel, else its steps, else Use here. */
function focusMove(box: HTMLElement | null): void {
  if (document.activeElement && document.activeElement !== document.body) return;
  const find = (testId: string) => box?.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  (find("handoff-cancel") ?? find("handoff-progress") ?? find("handoff-use-here"))?.focus();
}

/**
 * Try again after a settle that failed: checks the turn once more. Its button keeps the keyboard focus while the engine
 * answers (`aria-disabled`, and a second press does nothing); a refusal is said under it, in this device's words.
 */
function SettleRetry({ device }: { device: string }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const retry = () => {
    if (busy) return;
    setBusy(true); setError(null);
    void engine.call("deviceHandoffSettle")
      .catch((cause: unknown) => setError(handoffProblem(cause, t, { device }) ?? problemText(cause, t)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="space-y-3">
      <Actions><button type="button" data-testid="handoff-settle-retry" aria-disabled={busy || undefined} aria-busy={busy || undefined} onClick={retry} className={`${SCREEN_BUTTON} ${BUSY}`}>{t("devices.handoff.tryAgain")}</button></Actions>
      {error && <Notice problem={error} testId="handoff-settle-error" className="text-sm" />}
    </div>
  );
}

/** How often coming back to the front may read the turn: the relays' budget is shared with everything else. */
const RETURN_READ_EVERY_MS = 30_000;

function useTurnReadOnReturn(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    let last = Date.now();
    const back = () => {
      // A last read later than now (the device clock went back since) is long ago, or no return would read for as long.
      const since = Date.now() - last;
      if (document.visibilityState !== "visible" || (since >= 0 && since < RETURN_READ_EVERY_MS)) return;
      last = Date.now();
      void engine.call("deviceTurnCheck").catch(() => {});
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => { document.removeEventListener("visibilitychange", back); window.removeEventListener("focus", back); };
  }, [on]);
}

type TakeoverInfo = { offered: boolean; device?: string; copy?: "frozen" | "restored"; password?: boolean; ownSet?: true };

/**
 * Whether this device offers a forced takeover, and how (`deviceTakeoverInfo`): read once the screen shows, and again
 * when the active device's name changes (a rename there): the name the dialog asks for is the one the engine checks. On
 * a `moving` device it is a device set of its own, for when the device that removed another is gone for good.
 */
function useTakeoverInfo(state: DeviceGateView["state"], activeDevice: string | undefined): TakeoverInfo | null {
  const [info, setInfo] = useState<TakeoverInfo | null>(null);
  useEffect(() => {
    if (state !== "standby" && state !== "superseded" && state !== "moving") { setInfo(null); return; }
    let live = true;
    void engine.call("deviceTakeoverInfo").then((next) => { if (live) setInfo(next); }, () => { if (live) setInfo(null); });
    return () => { live = false; };
  }, [state, activeDevice]);
  return info;
}

/**
 * The forced takeover (WISP 06 § Forced takeover): "It wasn't me" on a device that was replaced, "Take over" on a copy
 * restored from a backup, and "My other device is lost or broken", a link under the main action, on a standby that
 * holds a frozen copy.
 */
function Takeover({ gate, info }: { gate: DeviceGateView; info: TakeoverInfo }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const restored = info.copy === "restored";
  return (
    <div className="flex flex-col items-center gap-2">
      {gate.state === "superseded" || restored
        ? <Actions><button type="button" data-testid="takeover-open" onClick={() => setOpen(true)} className={gate.state === "superseded" ? SCREEN_QUIET : SCREEN_BUTTON}>{t(restored ? "devices.restore.takeOver" : "devices.takeover.notMe")}</button></Actions>
        : <button type="button" data-testid="takeover-open" onClick={() => setOpen(true)} className={LINK}>{t("devices.takeover.lost")}</button>}
      {open && <TakeoverDialog device={info.device ?? gate.activeDevice} password={!!info.password} restored={restored} ownSet={!!info.ownSet} onClose={() => setOpen(false)} />}
    </div>
  );
}

/**
 * After this device took a new device secret (WISP 06 § Removing a device), once: the new device list. "This is wrong"
 * keeps the device out of that set, and it is added again by enrollment.
 */
function SetNotice({ names }: { names: string[] }) {
  const { t, language } = useI18n();
  const [list, named] = listNamesFor(names, language);
  // The answer under way. Its buttons stay focusable while it runs (a disabled one drops the keyboard focus to the page).
  const [busy, setBusy] = useState<"wrong" | "ok" | null>(null);
  const [error, setError] = useState<Problem | null>(null);
  const answer = (wrong: boolean) => {
    if (busy) return;
    setBusy(wrong ? "wrong" : "ok"); setError(null);
    void engine.call("deviceSetNoticeSeen", { wrong }).catch((cause: unknown) => setError(problemText(cause, t))).finally(() => setBusy(null));
  };
  return (
    <div className={`${PANEL} space-y-3`} data-testid="device-set-notice">
      <p data-testid="device-set-notice-title" className="font-semibold text-text-primary break-words">{fillNames(t("devices.standby.notice.title", { devices: list }), named)}</p>
      <p className="text-text-secondary">{t("devices.standby.notice.hint")}</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button type="button" data-testid="device-set-notice-wrong" aria-disabled={!!busy || undefined} aria-busy={busy === "wrong" || undefined} onClick={() => answer(true)} className={`${SCREEN_QUIET} ${BUSY} sm:order-1`}>{t("devices.standby.notice.wrong")}</button>
        <button type="button" data-testid="device-set-notice-ok" aria-disabled={!!busy || undefined} aria-busy={busy === "ok" || undefined} onClick={() => answer(false)} className={`${SCREEN_BUTTON} ${BUSY} max-sm:order-first sm:order-2`}>{t("devices.standby.notice.ok")}</button>
      </div>
      {error && <Notice problem={error} testId="device-set-notice-error" className="" />}
    </div>
  );
}

/**
 * "Not finished" (WISP 06 § Adding a device): the active device never listed this one. Try again looks for its record
 * once more; Remove takes the device set off this device, which then opens the profile it had before, as it was.
 * A press that changes nothing says why under the buttons.
 */
function Unfinished() {
  const { t } = useI18n();
  // The press under way; its buttons stay focusable, so a refusal leaves the focus on the one pressed, not on the page.
  const [busy, setBusy] = useState<"finish" | "remove" | null>(null);
  // What a press that changed nothing came to: the other device has not listed this one yet, or the engine's refusal.
  const [problem, setProblem] = useState<Problem | null>(null);
  const act = (press: "finish" | "remove", work: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(press); setProblem(null);
    void work().then(
      (done) => { if (done) return tryAgain(); setProblem(said("devices.join.unfinished", t)); setBusy(null); },
      (cause: unknown) => { setProblem(problemText(cause, t)); setBusy(null); },
    );
  };
  return (
    <div className="space-y-3">
      <Actions>
        <button type="button" data-testid="device-standby-finish" aria-disabled={!!busy || undefined} aria-busy={busy === "finish" || undefined} onClick={() => act("finish", async () => (await engine.call("deviceEnrollFinish")).finished)} className={`${SCREEN_BUTTON} ${BUSY}`}>{t("devices.standby.unfinished.retry")}</button>
        <button type="button" data-testid="device-standby-remove" aria-disabled={!!busy || undefined} aria-busy={busy === "remove" || undefined} onClick={() => act("remove", async () => { await engine.call("deviceEnrollRemove"); return true; })} className={`${SCREEN_QUIET} ${BUSY}`}>{t("devices.standby.unfinished.remove")}</button>
      </Actions>
      {problem && <Notice problem={problem} testId="device-standby-unfinished-notice" className="text-sm" />}
    </div>
  );
}

/** The person's other devices as this standby sees them: each one's link, connected or not, and a check that it answers. */
function Links() {
  const { t } = useI18n();
  const view = useDeviceSet();
  const others = view?.devices.filter((device) => !device.self) ?? [];
  const { answers: answer, check } = useConnectionCheck(others);
  if (!others.length) return null;
  return (
    <section aria-label={t("devices.standby.links")} className="space-y-2 text-start">
      <p className="text-center text-xs font-semibold uppercase tracking-wide text-text-muted">{t("devices.standby.links")}</p>
      <ul className="divide-y divide-border rounded-xl bg-surface text-sm" data-testid="device-standby-links">
        {others.map((device) => <LinkRow key={device.key} device={device} answer={answer[device.key]} onCheck={() => void check(device.key)} />)}
      </ul>
    </section>
  );
}

/**
 * One of those devices. Check connection is there only while its link is connected: when the link drops under the
 * keyboard focus, the focus goes to this line, which now says Not connected, not to the page. The name keeps its
 * width: on a narrow phone the button goes to a line of its own instead, and a name longer than the row (a large text
 * size) wraps, never cut.
 */
function LinkRow({ device, answer, onCheck }: { device: DeviceSetView["devices"][number]; answer?: string; onCheck(): void }) {
  const { t } = useI18n();
  const row = useRef<HTMLLIElement>(null);
  useFocusKept(row);
  const live = device.status === "live";
  return (
    <li ref={row} data-testid="device-standby-link" data-status={device.status ?? "none"} className="flex flex-wrap items-center gap-3 px-4 py-3">
      <DeviceGlyph name={device.name} active={device.active} />
      <div className="min-w-0 max-w-full flex-auto">
        <p dir="auto" className="break-words text-text-primary">{device.name}</p>
        <p className="text-xs text-text-muted">
          {device.active ? `${t("devices.section.active")} · ` : ""}
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 rounded-full ${live ? "bg-accent" : "bg-text-muted"}`} />
            {live ? t("devices.section.live") : t("devices.section.connecting")}
          </span>
          {answer && <span data-testid="device-standby-check-result" role="status" className="block">{answer}</span>}
        </p>
      </div>
      {live && <button type="button" data-testid="device-standby-check" onClick={onCheck} className="ms-auto min-h-10 max-md:min-h-11 rounded-lg border border-border px-3 text-xs text-text-secondary hover:bg-surface-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">{t("devices.section.check")}</button>}
    </li>
  );
}

/**
 * Reads the state again. Where the peer outlives its pages (the extension's offscreen document), it is started anew
 * first: it keeps what it read when it started, and would tell the reloaded page the same.
 */
async function tryAgain(): Promise<void> {
  try { await getBrowserHost().restartEngine?.(); } catch { /* the reload says what is wrong now */ }
  window.location.reload();
}

/** The other profiles of this device: one on standby here must not keep the person out of the rest. */
function otherProfiles(): { id: string; name: string }[] {
  try {
    const current = activeProfileId();
    return listProfiles().filter((profile) => profile.id !== current);
  } catch { return []; }
}
