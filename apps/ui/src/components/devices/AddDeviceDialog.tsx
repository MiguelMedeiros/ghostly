import { useEffect, useId, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { EnrollView } from "@ghostly/browser/devices/enroll";
import { useI18n } from "../../contexts/I18nContext";
import { useSettings } from "../../contexts/SettingsContext";
import { DEVICE_SET_PASSWORD_MIN, defaultDeviceName, deviceLink, deviceLinkQr, enrollErrorKey, failureKey, lockPasswordProblem, timeLeft } from "../../lib/devices";
import { activeProfileId, baseProfileName, currentProfile } from "../../lib/profiles";
import { isDesktopApp } from "../../lib/externalLink";
import { appLinkOrigin } from "../../lib/url";
import { hashPassword } from "../../lib/settings";
import { tryLockPassword, waitSeconds } from "../../lib/lockAttempts";
import { QRCodeDisplay } from "../QRCode";
import { Notice } from "../wallet/ui";
import { Toast } from "../ui/Toast";
import { useToast } from "../../hooks/useToast";
import { FieldError } from "../ui/FieldError";
import { focusToRetype, keepFocusIn } from "../../lib/focus";
import { DeviceDialog, Digits, InfoLine, Status, field, primaryButton, quietButton } from "./DeviceDialog";
import { said } from "../../lib/notices";
import { fillNames } from "../../lib/fillNodes";
import { problemLine } from "../../lib/problemText";
import { FocusSafeButton } from "../ui/FocusSafeButton";
import { closedByArrival } from "../../lib/layerHistory";

/**
 * Add a device, on the active device (WISP 06 § Adding a device). First the lock password, in the same dialog: a device
 * set needs one of 8 characters or more, typed again here (or set, or made longer), the reason behind ⓘ. Then the code,
 * as a QR code and a link to copy, good for ten minutes, with where it stands under it as it changes: waiting for the
 * other device (and the time left), a device connecting, "Found <device>. Check the digits" with They match and They
 * don't, then "<device> added". An enrollment that ends says why in one line, with Try again (a new code): never a
 * code left on screen with nobody coming.
 */
export function AddDeviceDialog({ onClose }: { onClose(): void }) {
  const { t } = useI18n();
  const { settings, updateLockScreen } = useSettings();
  const stored = settings.lockScreen.passwordHash;
  const [password, setPassword] = useState(""), [again, setAgain] = useState("");
  const [step, setStep] = useState<"type" | "set" | "longer" | "enroll">(stored ? "type" : "set");
  // What went wrong, and in which field when it is a field's fault: said under it and in a floating card.
  const [error, setError] = useState<{ field?: "password" | "again"; text: string } | null>(null);
  const notice = useToast();
  const id = useId();
  const passwordInput = useRef<HTMLInputElement>(null), againInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<EnrollView | null>(null);
  const ended = useRef(true);
  /** Try again was pressed: the enrollment that ended is off the dialog until a new code is made, whatever the engine still answers. */
  const dismissed = useRef(false);
  /** What the code step draws in: it takes the focus when Try again goes away under it. */
  const body = useRef<HTMLDivElement>(null);
  /** The password typed before it had to be made longer: what proves the verifier may be replaced. */
  const previous = useRef<string | undefined>(undefined);

  // The time left on the code, a second at a time while it shows.
  const [now, setNow] = useState(() => Date.now());
  const counting = view?.role === "inviter" && view.step === "waiting";
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [counting]);
  /**
   * The profile the code adds the device to, named in its link for the new device's screen. Its name alone: the word the
   * app adds to a restored one would mark the new device's profile restored (`createProfile`), which it is not.
   */
  const [profileName] = useState(() => baseProfileName(currentProfile().id) ?? currentProfile().name);

  // While an enrollment runs, its state is read twice a second. One that ended (added or failed) changes no more, and
  // Try again's new code starts the reads again; a dialog left open on the outcome reads nothing.
  const running = step === "enroll" && !!view && view.step !== "done" && view.step !== "failed";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void engine.call("deviceEnrollView").then((next) => {
      if (!next || dismissed.current) return;
      ended.current = next.step === "done" || next.step === "failed";
      setView(next);
    }, () => {}), 500);
    return () => clearInterval(timer);
  }, [running]);
  // The password form, They match or Try again went away with its step: the focus stays in the dialog.
  useEffect(() => { if (step === "enroll") keepFocusIn(body.current); }, [step, view?.step, busy]);
  // Closed before it ended: the code is spent, and nothing was added.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => { closed.current = true; if (!ended.current) void engine.call("deviceEnrollCancel").catch(() => {}); };
  }, []);

  /** Says what went wrong; a refused field gets the focus back with its text selected, to be typed again. */
  const fail = (text: string, field?: "password" | "again") => {
    setError({ field, text });
    notice.show(text);
    if (field) focusToRetype(field === "password" ? passwordInput.current : againInput.current);
  };
  /** The error is over: the card that says it again goes with it, not over what comes next. */
  const clear = () => { setError(null); notice.dismiss(); };

  const start = async () => {
    clear(); setBusy(true);
    try {
      const first = await engine.call("deviceEnrollInvite", { name: defaultDeviceName(isDesktopApp() ? { userAgent: navigator.userAgent, desktop: true } : undefined, t) });
      // Closed while the code was being made (× and Escape close "Preparing" too): the enrollment the engine just started
      // would run its ten minutes with no page showing it, and Remove, Rename and a move refused all along. The engine
      // cancels whichever enrollment it holds: only while that is still this code, not one a dialog opened since started.
      if (closed.current) {
        const code = first.role === "inviter" && first.step === "waiting" ? first.code : null;
        if (code) void engine.call("deviceEnrollView").then((now) => {
          if (now?.role === "inviter" && now.step === "waiting" && now.code === code) return engine.call("deviceEnrollCancel");
        }).catch(() => {});
        return;
      }
      ended.current = false; dismissed.current = false;
      setView(first); setStep("enroll");
    } catch (cause) {
      const key = enrollErrorKey(cause);
      fail(key ? t(key) : problemLine(cause, t));
    } finally { setBusy(false); }
  };

  const submitPassword = async () => {
    if (busy) return;
    clear();
    if (step === "type") {
      // Paced with the lock screen's own count: being at the unlocked device gives no more guesses than its lock does.
      setBusy(true);
      const tried = stored ? await tryLockPassword(activeProfileId(), password, stored) : null;
      setBusy(false);
      if (tried?.waited) { fail(t("lockScreen.tooManyAttempts", { seconds: waitSeconds(tried.retryAt!) }), "password"); return; }
      if (!tried?.ok) { fail(t("devices.password.wrong"), "password"); return; }
      // The hash keeps no length: only the password typed now says whether it is long enough.
      if (password.length < DEVICE_SET_PASSWORD_MIN) { previous.current = password; setPassword(""); setStep("longer"); return; }
      // The verifier a pull is checked against is made now: the app has the password in hand only here (WISP 06 § Adding a device).
      setBusy(true);
      const made = await engine.call("deviceHandoffVerifier", { password, current: password }).then(() => true, () => false);
      setBusy(false);
      if (!made) { fail(t("devices.handoff.verifierFailed")); return; }
      // A password that is stored with the lock off still leaves the profile open: a device set needs the lock on.
      if (!settings.lockScreen.enabled) updateLockScreen({ enabled: true });
      // Closed while the password was checked: no code for a dialog that is gone.
      if (closed.current) return;
      await start();
      return;
    }
    const problem = lockPasswordProblem(password, again, true);
    if (problem) { fail(t(problem === "short" ? "devices.password.tooShort" : "devices.password.mismatch"), problem === "short" ? "password" : "again"); return; }
    setBusy(true);
    const made = await engine.call("deviceHandoffVerifier", { password, current: previous.current }).then(() => true, () => false);
    if (!made) { setBusy(false); fail(t("devices.handoff.verifierFailed")); return; }
    const passwordHash = await hashPassword(password);
    setBusy(false);
    updateLockScreen({ enabled: true, passwordHash });
    if (closed.current) return;
    await start();
  };

  // One answer: both buttons are off from the press until the engine has answered (a double click sends it once).
  const confirm = async (match: boolean) => {
    if (busy) return;
    setBusy(true);
    try { setView(await engine.call("deviceEnrollConfirm", { match })); } catch (cause) { fail(problemLine(cause, t)); } finally { setBusy(false); }
  };

  // The button pressed is gone while the new code is made: the focus goes to what replaces it, not to the page.
  const startAgain = () => { dismissed.current = true; setView(null); body.current?.focus(); void start(); };

  if (step !== "enroll") {
    // One line asks for it; why it is needed is behind ⓘ.
    const ask = step === "set" ? t("devices.password.setTitle") : step === "longer" ? t("devices.password.longerTitle") : t("devices.password.typeTitle");
    const why = step === "set" ? t("devices.password.setHint") : step === "longer" ? t("devices.password.longerHint") : t("devices.password.why");
    const wrong = (which: "password" | "again") => error?.field === which ? error.text : null;
    const invalid = (which: "password" | "again") => wrong(which) ? { "aria-invalid": true, "aria-describedby": `${id}-${which}-error` } : {};
    return (
      <DeviceDialog title={t("devices.add.title")} onClose={onClose} testId="device-add">
        <Toast toast={notice.toast} onDismiss={notice.dismiss} place="dialog" testId="device-add-notice" />
        <InfoLine testId="device-add-password-ask" info={why} className="text-text-primary">{ask}</InfoLine>
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submitPassword(); }}>
          <div>
            <input ref={passwordInput} type="password" autoFocus autoComplete={step === "type" ? "current-password" : "new-password"} data-testid="device-add-password" aria-label={step === "type" ? t("devices.password.current") : t("devices.password.new")} placeholder={step === "type" ? t("devices.password.current") : t("devices.password.new")}
              {...invalid("password")} value={password} onChange={(event) => { setPassword(event.target.value); if (error?.field === "password") clear(); }} className={`${field} aria-invalid:border-danger aria-invalid:focus:ring-danger`} />
            <FieldError id={`${id}-password-error`} testId="device-add-password-error">{wrong("password")}</FieldError>
          </div>
          {step !== "type" && (
            <div>
              <input ref={againInput} type="password" autoComplete="new-password" data-testid="device-add-password-again" aria-label={t("devices.password.confirm")} placeholder={t("devices.password.confirm")}
                {...invalid("again")} value={again} onChange={(event) => { setAgain(event.target.value); if (error?.field === "again") clear(); }} className={`${field} aria-invalid:border-danger aria-invalid:focus:ring-danger`} />
              <FieldError id={`${id}-again-error`} testId="device-add-password-again-error">{wrong("again")}</FieldError>
            </div>
          )}
          {error && !error.field && <p data-testid="device-add-error" className="text-danger">{error.text}</p>}
          <FocusSafeButton type="submit" data-testid="device-add-next" disabled={busy || !password} className={primaryButton}>{t("devices.password.next")}</FocusSafeButton>
        </form>
      </DeviceDialog>
    );
  }

  // The digits to check and the device added are plain lines, and the focus stays on the body: a screen reader hears them
  // from a line that is there from the code on and changes its text (one that comes with its step is often not read).
  const spoken = view?.role !== "inviter" ? ""
    // The digits one by one, as the new device says them: "482 913" would be read as two numbers, unlike over there.
    : view.step === "confirm" ? <>{fillNames(t("devices.add.found"), { device: view.device })} <span dir="ltr">{view.digits.split("").join(" ")}</span></>
    : view.step === "done" ? fillNames(t("devices.add.done"), { device: view.device }) : "";
  // Another device tried the code: the one warning of the code step, said at once from a line of its own that is there
  // from the code on, like the one above. The notice under the code shows it. Once a device is found it may be either
  // of the two, the person's own one too: the line then says to check the new device itself, not which one got nothing.
  const urgent = view?.role === "inviter" && (view.step === "waiting" || view.step === "confirm") && !!view.refused
    ? t(view.step === "confirm" ? "devices.add.refusedFound" : "devices.add.refused") : "";

  // From They match until the device is added or the enrollment failed, × and Escape do nothing: the grant may have gone
  // out, and closing would cancel it, leaving "Not finished" on both devices. The engine ends the step on its own.
  const granting = view?.role === "inviter" && (view.step === "adding" || (view.step === "confirm" && busy));
  // Nor does another page opened from outside (a notification's chat on the extension, a link put in the address): that
  // is no answer, and the code stays with the dialog over that page.
  const close = () => { if (!granting && !closedByArrival()) onClose(); };

  return (
    <DeviceDialog title={t("devices.add.title")} onClose={close} testId="device-add">
      <Toast toast={notice.toast} onDismiss={notice.dismiss} place="dialog" testId="device-add-notice" />
      <div ref={body} tabIndex={-1} className="space-y-3 focus:outline-none">
      <p role="status" className="sr-only" data-testid="device-add-spoken">{spoken}</p>
      <p role="alert" className="sr-only" data-testid="device-add-alert">{urgent}</p>
      {/* Try again, until the engine answers: a new code, or why there is none. */}
      {!view && busy && <Status testId="device-add-preparing" step="preparing">{t("devices.join.preparing")}</Status>}
      {view?.role === "inviter" && view.step === "waiting" && <>
        <InfoLine info={t("devices.add.scanInfo")}>{t("devices.add.scan")}</InfoLine>
        {/* The code's link on the web app, in the QR code and in Copy and Share: a phone's own camera, or a tap on the
            link sent to it, opens Ghostly with the code, on the one screen that names this profile. Join and "Add this
            device to another profile" read the link too. */}
        <div data-testid="device-add-code" data-code={view.code} data-link={deviceLink(view.code, appLinkOrigin(), profileName)}>
          <QRCodeDisplay value={deviceLink(view.code, appLinkOrigin(), profileName)} qr={deviceLinkQr(view.code, appLinkOrigin(), profileName)} copyLabel={t("devices.add.copy")} title={t("devices.add.codeQr")} />
        </div>
        <Status testId="device-add-status" step={view.seen ? "connecting" : "waiting"}>{view.seen ? t("devices.add.connecting") : t("devices.add.waiting")}</Status>
        <p data-testid="device-add-left" className="text-text-muted text-xs">{t("devices.add.left", { time: timeLeft(view.expires, now) })}</p>
      </>}
      {view?.role === "inviter" && view.step === "confirm" && <>
        <p data-testid="device-add-status" data-step="confirm" className="text-text-primary">{fillNames(t("devices.add.found"), { device: view.device })}</p>
        <Digits digits={view.digits} testId="device-add-digits" />
        {/* Side by side while each word fits its half; stacked once a larger text size (or a long word) would cut one. */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-3">
          <FocusSafeButton type="button" data-testid="device-add-no-match" disabled={busy} onClick={() => void confirm(false)} className={quietButton}>{t("devices.add.noMatch")}</FocusSafeButton>
          <FocusSafeButton type="button" data-testid="device-add-match" disabled={busy} onClick={() => void confirm(true)} className={primaryButton}>{t("devices.add.match")}</FocusSafeButton>
        </div>
      </>}
      {urgent && <Notice tone="warning" testId="device-add-refused">{urgent}</Notice>}
      {view?.role === "inviter" && view.step === "adding" && <Status testId="device-add-adding" step="adding">{fillNames(t("devices.add.adding"), { device: view.device })}</Status>}
      {view?.role === "inviter" && view.step === "done" && <>
        <p data-testid="device-add-done" className="text-text-primary">{fillNames(t("devices.add.done"), { device: view.device })}</p>
        {!view.published && <p className="text-text-muted text-xs">{t("devices.add.notPublished")}</p>}
        <button type="button" onClick={onClose} className={primaryButton}>{t("devices.add.finish")}</button>
      </>}
      {view?.step === "failed" && <>
        <div data-testid="device-add-failed" data-reason={view.reason}><Notice problem={said(failureKey(view.reason), t)} className="" /></div>
        <button type="button" data-testid="device-add-again" onClick={startAgain} className={primaryButton}>{t("devices.add.tryAgain")}</button>
      </>}
      {error && <p data-testid="device-add-error" className="text-danger">{error.text}</p>}
      {/* The engine refused the new code and keeps no enrollment: the way on is here, not through the password again. */}
      {!view && !busy && <button type="button" data-testid="device-add-again" onClick={startAgain} className={primaryButton}>{t("devices.add.tryAgain")}</button>}
      </div>
    </DeviceDialog>
  );
}
