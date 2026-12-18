import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { getBrowserHost } from "@ghostly/browser/host";
import type { EnrollView } from "@ghostly/browser/devices/enroll";
import { askPersistentStorage, isIosBrowserTab } from "@ghostly/browser/devices/install";
import { readDeviceInvite } from "@ghostly/core";
import { useI18n, type TranslationKey } from "../../contexts/I18nContext";
import { useLockPassedNow } from "../../contexts/LockScreenContext";
import {
  defaultDeviceName, deviceNoun, enrollErrorKey, enrollInUse, enrollLoading, failureKey, fitsDeviceName, joinInNewProfile, readDeviceLink, reloadIntoGate, type JoinRequest,
} from "../../lib/devices";
import { useFittedNameField } from "../../hooks/useGroupNameField";
import { isDesktopApp } from "../../lib/externalLink";
import { nameStepDone } from "../../lib/nameStep";
import { servicesPlatform } from "../../lib/platform";
import { JoinDialog } from "../JoinDialog";
import { Notice } from "../wallet/ui";
import { DeviceDialog, Digits, InfoLine, Status, field, primaryButton, quietButton } from "./DeviceDialog";
import { problemText, type Problem } from "../../lib/problemText";
import { said } from "../../lib/notices";
import { fillNames } from "../../lib/fillNodes";
import { keepFocusIn } from "../../lib/focus";
import { FocusSafeButton } from "../ui/FocusSafeButton";

/** How long a profile whose wallets are still loading is asked again before the join gives up and says why. */
const LOADING_WAIT_MS = 60_000;
/** The done screen stays this long before the standby screen opens by itself. */
const DONE_PAUSE_MS = 1_500;
/**
 * The joins this page asked of the engine, counted. The engine's cancel ends whichever enrollment it runs now: a join
 * that answers after its dialog closed cancels it only while no later join was asked, which ended this one already.
 */
let joins = 0;

/** "Add this phone to <profile>" and "Add this phone to your profile", by what this device is. */
const TITLES: Record<ReturnType<typeof deviceNoun>, { named: TranslationKey; yours: TranslationKey }> = {
  phone: { named: "devices.join.title.phone", yours: "devices.join.titleYours.phone" },
  tablet: { named: "devices.join.title.tablet", yours: "devices.join.titleYours.tablet" },
  computer: { named: "devices.join.title.computer", yours: "devices.join.titleYours.computer" },
};

type Step = "choose" | "scan" | "confirm" | "home" | "enroll";
/** Whether the code may go into this profile: here, a new profile for it, not known yet, or nowhere (an app of one profile). */
type Place = "here" | "new" | "loading" | "nowhere";

/**
 * Adding this device to a profile, on the new device (WISP 06 § User experience). Every route to a device code ends on
 * one screen: the camera opening the link, Join on the chat list, "I already use Ghostly", "Add this device to another
 * profile", a paste. That screen says which profile ("Add this phone to <profile>"), has the device's name to change,
 * and one button. When this profile holds something (`deviceEnrollReady`, and the engine's own refusal on join), the
 * button makes a new profile for the code and goes on there by itself (`start: "go"`), with the lock already passed in
 * this tab; this profile stays as it is. Then the digits, and then the standby screen.
 *
 * On an iPhone or iPad tab it says to add Ghostly to the Home Screen first, in three steps: a tab keeps other storage.
 */
export function JoinProfileDialog({ request = {}, standby = false, onClose, onRestore, onHold }: {
  request?: JoinRequest; standby?: boolean; onClose(): void; onRestore(): void;
  /** Told true while the join finishes and shows its end, which nothing may put aside, and false once it lets go. */
  onHold?(held: boolean): void;
}) {
  const { t } = useI18n();
  const lockPassedNow = useLockPassedNow();
  const tab = isIosBrowserTab();
  const canMakeProfiles = !!servicesPlatform?.features.profiles;
  const [step, setStep] = useState<Step>(() => {
    if (tab) return request.code || request.start ? "home" : "choose";
    if (request.code && request.start === "go") return "enroll";
    if (request.code) return "confirm";
    return request.start === "scan" ? "scan" : "choose";
  });
  // The code, and the profile its link names: from the request, or from the scanner.
  const [code, setCode] = useState(request.code);
  const [profile, setProfile] = useState(request.profile);
  const [name, setName] = useState(() => request.name ?? defaultDeviceName(isDesktopApp() ? { userAgent: navigator.userAgent, desktop: true } : undefined, t));
  // What the set keeps of a name, 16 bytes, not 16 characters: the name typed is the name every device shows.
  const nameField = useFittedNameField(name, setName, fitsDeviceName);
  const [place, setPlace] = useState<Place | null>(null);
  const [view, setView] = useState<EnrollView | null>(null);
  // Whether the browser keeps this device's data (`askPersistentStorage`); "asking" while the browser waits on the person.
  const [kept, setKept] = useState<boolean | null | "asking">(null);
  const [preparing, setPreparing] = useState(false);
  // What went wrong before the engine had an enrollment to show: said, with a way to a new code.
  const [failure, setFailure] = useState<Problem | null>(null);
  const [error, setError] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const ended = useRef(true);
  const closed = useRef(false);
  const started = useRef(false);
  // The scanner opened from the first step goes back there; opened by itself, it closes the dialog.
  const fromChoose = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const noun = deviceNoun(isDesktopApp() ? { userAgent: "" } : undefined);

  useEffect(() => { closed.current = false; return () => { closed.current = true; }; }, []);

  // Where the code goes, asked when the one screen shows: a standby, or a profile that holds something, makes a new one.
  useEffect(() => {
    if (step !== "confirm") return;
    if (standby) { setPlace("new"); return; }
    let live = true;
    setPlace(null);
    engine.call("deviceEnrollReady").then((ready) => {
      if (!live) return;
      setPlace(ready === "ready" ? "here" : ready === "loading" ? "loading" : canMakeProfiles ? "new" : "nowhere");
    }, () => { if (live) setPlace("here"); });
    return () => { live = false; };
  }, [step, standby, canMakeProfiles]);

  // While an enrollment runs, its state is read twice a second.
  useEffect(() => {
    if (step !== "enroll" || !view || ended.current) return;
    const timer = setInterval(() => void engine.call("deviceEnrollView").then((next) => {
      if (!next) return;
      ended.current = next.step === "done" || next.step === "failed" || next.step === "unfinished";
      setView(next);
    }, () => {}), 500);
    return () => clearInterval(timer);
  }, [step, view]);
  useEffect(() => () => { if (!ended.current) void engine.call("deviceEnrollCancel").catch(() => {}); }, []);
  // From finishing on, this device is a standby already and only this dialog opens that screen: another code read
  // meanwhile (the camera opening the link again, another tab handing it over) waits instead of taking its place. Told
  // as the step commits, before a link event can come in between.
  const holds = view?.role === "joiner" && (view.step === "finishing" || view.step === "done" || view.step === "unfinished");
  useLayoutEffect(() => {
    if (!holds || !onHold) return;
    onHold(true);
    return () => onHold(false);
  }, [holds, onHold]);
  // Add, or Scan again, went away with its step: the focus stays in the dialog. So does Continue, once the browser said it
  // keeps this device's data.
  useEffect(() => { if (step === "enroll") keepFocusIn(body.current); }, [step, view?.step, failure, kept]);
  // The end: Continue, when it shows, takes the focus, the one thing left to press. Not again later: once there, the
  // focus is the person's.
  const continueButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (view?.step === "done" || view?.step === "unfinished") continueButton.current?.focus(); }, [view?.step]);

  // Done: the standby screen opens by itself, unless the browser may clear the data, which the person reads first, or
  // still asks them whether to keep it (a reload would drop its prompt): Continue, or the answer, opens it.
  // The profile is now one added from another device: a first start's "What should people call you?" is not asked.
  // The lock carries across the reload only if it stands passed then: this dialog runs on under a lock closed again.
  useEffect(() => {
    if (view?.step === "done") nameStepDone();
    if (view?.step !== "done" || kept === false || kept === "asking") return;
    const timer = setTimeout(() => void reloadIntoGate({ keepUnlocked: lockPassedNow() }), DONE_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [view?.step, kept, lockPassedNow]);

  /** A new profile for the code, which goes on to the digits by itself; this profile stays as it is. */
  const goNew = (device: string) => {
    try {
      setBusy(true);
      joinInNewProfile(profile || t("devices.join.profileName"), { code: device, start: "go", name: name.trim(), ...(profile ? { profile } : {}) });
    } catch (cause) { setBusy(false); setError(problemText(cause, t)); }
  };

  /** Joins in this profile, asking again while its wallets load; refused for this profile, the code goes to a new one. */
  const join = async (device: string) => {
    setStep("enroll"); setFailure(null); setError(null);
    // Firefox asks the person in a prompt of its own and answers only once they do: the join goes on meanwhile, so a
    // prompt not seen, or put away, leaves the code unused until it runs out.
    setKept("asking");
    void askPersistentStorage().then((answer) => { if (!closed.current) setKept(answer); });
    const until = Date.now() + LOADING_WAIT_MS;
    for (;;) {
      try {
        const mine = ++joins;
        const first = await engine.call("deviceEnrollJoin", { code: device, name: name.trim(), app: getBrowserHost().version });
        if (closed.current) { if (mine === joins) void engine.call("deviceEnrollCancel").catch(() => {}); return; }
        ended.current = false;
        setPreparing(false); setView(first);
        return;
      } catch (cause) {
        if (closed.current) return;
        if (enrollLoading(cause) && Date.now() < until) {
          setPreparing(true);
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          if (closed.current) return;
          continue;
        }
        setPreparing(false);
        if (enrollInUse(cause) && canMakeProfiles && request.start !== "go") { goNew(device); return; }
        const key = enrollErrorKey(cause);
        setFailure(key ? said(key, t) : problemText(cause, t));
        return;
      }
    }
  };

  // A profile made for the code goes on at once: the person pressed Add already.
  useEffect(() => {
    if (step !== "enroll" || started.current || !code || view) return;
    started.current = true;
    void join(code);
  // Once, on opening; later joins come from the person's button.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const add = () => {
    if (!code || !name.trim() || busy) return;
    setError(null);
    const reading = readDeviceInvite(code);
    if (!reading.ok) { setError(said(failureKey(reading.reason), t)); return; }
    if (place === "nowhere") { setError(said("devices.fail.inUse", t)); return; }
    started.current = true;
    if (place === "new") { goNew(code); return; }
    void join(code);
  };

  /** A new code, read in the scanner: the old one is spent or refused. */
  const scanAgain = () => { setView(null); setFailure(null); setError(null); setCode(undefined); ended.current = true; started.current = false; fromChoose.current = false; setStep("scan"); };

  if (step === "scan") {
    return <JoinDialog
      onDevice={async (value) => { const link = readDeviceLink(value); setCode(link.code); setProfile(link.profile); setError(null); setStep("confirm"); }}
      onClose={() => { if (fromChoose.current) setStep("choose"); else onClose(); }} />;
  }

  // While it finishes × and Escape do nothing: the grant is stored and this device is a standby already, which only this
  // dialog opens (its end reloads into the gate); closed, the page went on as the profile it was, and "Not finished" was
  // said nowhere. The engine ends the step on its own.
  const close = () => {
    if (view?.step === "finishing") return;
    if (view?.step === "done" || view?.step === "unfinished") void reloadIntoGate({ keepUnlocked: lockPassedNow() }); else onClose();
  };
  const titles = TITLES[noun];
  const title = step === "choose" ? t("devices.join.already")
    : step === "home" ? t("devices.join.homeTitle")
      : profile ? fillNames(t(titles.named), { profile }) : t(titles.yours);
  // The digits to check, and the end, are plain lines: a screen reader hears them (the digits one by one) from a line that
  // is there from the dialog's start and changes its text (one that comes with its step is often not read).
  const spoken = view?.role !== "joiner" ? ""
    : view.step === "confirm" ? <>{t("devices.join.check")} <span dir="ltr">{view.digits.split("").join(" ")}</span></>
    : view.step === "done" ? t("devices.join.done")
    : view.step === "unfinished" ? t("devices.join.unfinished") : "";
  return (
    <DeviceDialog title={title} onClose={close} testId="device-join">
      <p role="status" className="sr-only" data-testid="device-join-spoken">{spoken}</p>
      {step === "choose" && <>
        {tab ? <HomeScreenSteps code={false} />
          : <button type="button" data-testid="device-join-add" onClick={() => { fromChoose.current = true; setStep("scan"); }} className={primaryButton}>{t("devices.join.addThis")}</button>}
        <button type="button" data-testid="device-join-restore" onClick={onRestore} className={quietButton}>{t("devices.join.restore")}</button>
      </>}
      {step === "home" && <HomeScreenSteps code={!!request.code} />}
      {step === "confirm" && (
        <form className="space-y-3" data-testid="device-join-confirm" data-place={place ?? undefined} data-profile={profile || undefined} onSubmit={(event) => { event.preventDefault(); add(); }}>
          <label className="block space-y-1">
            <span className="text-text-secondary">{t("devices.join.name")}</span>
            <input data-testid="device-join-name" {...nameField} value={name} className={field} />
          </label>
          {place === "new" && <InfoLine testId="device-join-new-profile" info={t("devices.join.newProfileInfo")}>{t("devices.join.newProfile")}</InfoLine>}
          {error && <Notice problem={error} testId="device-join-error" />}
          <FocusSafeButton type="submit" autoFocus data-testid="device-join-next" disabled={!name.trim() || busy} className={primaryButton}>{t("devices.join.add")}</FocusSafeButton>
        </form>
      )}
      {/* What the enroll step shows; it takes the focus when Add goes away under it. */}
      {step === "enroll" && <div ref={body} tabIndex={-1} className="space-y-3 focus:outline-none">
        {!view && !failure && <Status testId="device-join-connecting" step={preparing ? "preparing" : "connecting"}>{preparing ? t("devices.join.preparing") : t("devices.join.connecting")}</Status>}
        {failure && <>
          <Notice problem={failure} testId="device-join-error" />
          <button type="button" data-testid="device-join-scan-again" onClick={scanAgain} className={primaryButton}>{t("devices.join.scanAgain")}</button>
        </>}
        {view?.role === "joiner" && <>
          {view.step === "connecting" && <Status testId="device-join-connecting" step="connecting">{t("devices.join.connecting")}</Status>}
          {view.step === "confirm" && <>
            <p className="text-text-primary">{t("devices.join.check")}</p>
            <Digits digits={view.digits} testId="device-join-digits" />
            <Status>{t("devices.join.confirmOn")}</Status>
          </>}
          {view.step === "finishing" && <Status>{t("devices.join.finishing")}</Status>}
          {(view.step === "done" || view.step === "unfinished") && <>
            <p data-testid="device-join-done" data-step={view.step} className="text-text-primary">{view.step === "done" ? t("devices.join.done") : t("devices.join.unfinished")}</p>
            {kept === false && <Notice tone="warning" testId="device-join-persist">{fillNames(t("devices.join.persist"), { device: view.device || t("devices.join.otherDevice") })}</Notice>}
            {view.step === "done" && kept !== false && kept !== "asking"
              ? <Status>{t("devices.join.opening")}</Status>
              : <button ref={continueButton} type="button" data-testid="device-join-continue" onClick={() => void reloadIntoGate({ keepUnlocked: lockPassedNow() })} className={primaryButton}>{t("devices.join.continue")}</button>}
          </>}
          {view.step === "failed" && <>
            <div data-testid="device-join-failed" data-reason={view.reason}><Notice problem={said(failureKey(view.reason), t)} /></div>
            <button type="button" data-testid="device-join-scan-again" onClick={scanAgain} className={primaryButton}>{t("devices.join.scanAgain")}</button>
          </>}
        </>}
      </div>}
    </DeviceDialog>
  );
}

/**
 * The Home Screen step on an iPhone or iPad tab, as three short steps. The app on the Home Screen has storage of its
 * own and opens at its start page, so the code does not go with it: it is scanned again there (`code`: one was read).
 */
function HomeScreenSteps({ code }: { code: boolean }) {
  const { t } = useI18n();
  return (
    <div data-testid="device-join-home-screen" className="space-y-3">
      <InfoLine info={t("devices.join.homeScreenInfo")}>{t("devices.join.homeScreenWhy")}</InfoLine>
      <ol className="list-decimal ps-5 space-y-1.5 text-text-primary">
        <li>{t("devices.join.homeStep1")}</li>
        <li>{t("devices.join.homeStep2")}</li>
        <li>{code ? t("devices.join.homeStep3Code") : t("devices.join.homeStep3")}</li>
      </ol>
    </div>
  );
}
