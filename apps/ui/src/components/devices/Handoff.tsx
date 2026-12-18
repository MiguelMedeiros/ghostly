import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FAILURES, dayText, handoffErrorKey, handoffProblem, sizeText, useHandoffView, walletNameOf } from "../../lib/handoff";
import { engine } from "@ghostly/browser/platform/engine";
import type { HandoffView } from "@ghostly/browser/devices/handoff";
import { meteredConnection } from "@ghostly/browser/devices/handoffHost";
import { HANDOFF_LATER_BYTES } from "@ghostly/core";
import { useI18n } from "../../contexts/I18nContext";
import { useIsMobile } from "../../hooks/useIsMobile";
import { Switch } from "../wallet/ui";
import { InfoButton } from "../layout/Section";
import { DeviceDialog, field, primaryButton, quietButton } from "./DeviceDialog";
import { type Problem, problemText } from "../../lib/problemText";
import { Notice } from "../ui/Notice";
import { nextOf } from "../../lib/notices";
import { focusToRetype } from "../../lib/focus";
import { fillNames } from "../../lib/fillNodes";

/*
 * The handoff's screens (WISP 06 § User experience, "Handoff progress", "Failures"): Use here with the password on a
 * standby, the offer of a push, the progress on both devices, and what went wrong.
 */

/** The steps a move shows, in order. Each engine step is drawn as one of them. */
const STEPS = ["connecting", "copying", "ready", "rest", "checking", "switching", "settling"] as const;
type Step = (typeof STEPS)[number];
const STEP_OF: Partial<Record<HandoffView["step"], Step>> = {
  connecting: "connecting", authorizing: "connecting", copying: "copying", paused: "copying", ready: "ready", rest: "rest",
  checking: "checking", switching: "switching", settling: "settling", finishing: "settling",
};

/**
 * The copy's bar in forced colors (Windows Contrast themes), which replace the track's and the fill's backgrounds with
 * the page's: both vanished. There only, an outlined track with a Highlight fill, as Settings' switches (wallet/ui.tsx).
 */
const FORCED_TRACK = "forced-colors:forced-color-adjust-none forced-colors:border forced-colors:border-[color:CanvasText] forced-colors:bg-[color:Canvas]";

/**
 * Where a move stands (WISP 06 § Handoff progress): the steps, the one running now in words (with the bytes and a bar
 * while files are copied), Cancel while nothing has changed yet, and what went wrong when it failed. The settle wait
 * says why it waits behind its ⓘ; on a phone, "Keep Ghostly open". What the engine refused of Cancel is said under it.
 * `afterWait` names the control that comes after that wait where the move is shown (a standby's Try again).
 */
export function HandoffProgress({ view, onCancel, afterWait }: { view: HandoffView; onCancel?: () => unknown; afterWait?: () => HTMLElement | null | undefined }) {
  const { t, language } = useI18n();
  const phone = useIsMobile();
  const [why, setWhy] = useState(false);
  const whyId = useId();
  const device = view.device || t("devices.join.otherDevice");
  const [cancelling, setCancelling] = useState(false);
  const [refused, setRefused] = useState<Problem | null>(null);
  const cancel = () => {
    if (cancelling || !onCancel) return;
    setCancelling(true); setRefused(null);
    void Promise.resolve().then(onCancel).catch((cause: unknown) => setRefused(handoffProblem(cause, t, { device }) ?? problemText(cause, t))).finally(() => setCancelling(false));
  };
  const failed = view.step === "failed";
  const done = view.step === "done";
  const percent = view.total > 0 ? Math.min(100, Math.floor((view.bytes / view.total) * 100)) : 0;
  const line = failed ? fillNames(t(FAILURES[view.failure ?? "failed"], { wallet: walletNameOf(view.wallet), date: view.expiresAt !== undefined ? dayText(view.expiresAt, language) : "" }), { device })
    // A wake push went to the other device (a phone that suspended the app): the person opens Ghostly there.
    : view.step === "connecting" ? (view.woken ? fillNames(t("devices.handoff.fail.woken"), { device }) : fillNames(t("devices.handoff.step.connecting"), { device }))
      : view.step === "authorizing" ? t("devices.handoff.step.authorizing")
        : view.step === "copying" ? t("devices.handoff.step.copy")
          : view.step === "paused" ? t("devices.handoff.step.paused", { percent })
            : view.step === "ready" ? t("devices.handoff.step.ready")
              : view.step === "rest" ? t("devices.handoff.step.rest")
                : view.step === "checking" ? t("devices.handoff.step.checking")
                  : view.step === "switching" ? (view.role === "giver" ? fillNames(t("devices.handoff.movingTo"), { device }) : t("devices.handoff.step.switching"))
                    : view.step === "settling" ? t("devices.handoff.step.settling")
                      : view.step === "finishing" ? t("devices.handoff.step.finishing")
                        : done ? (view.role === "taker" ? t("devices.handoff.step.done") : fillNames(t("devices.handoff.step.doneGiver"), { device }))
                          : fillNames(t("devices.handoff.step.connecting"), { device });
  // Beside the line and not in it: the line is read aloud when it changes, and the bytes change at every read of the copy.
  const amount = view.step === "copying" ? t("devices.handoff.step.copyAmount", { done: sizeText(view.bytes, t), total: sizeText(view.total, t) }) : undefined;
  // Not at "Checking": the other device may have let the profile go already, and only it can still stop the move.
  const cancellable = !failed && ["connecting", "authorizing", "copying", "paused", "ready", "rest"].includes(view.step);
  // Cancel goes once the move stopped (or went past the point where it could): the keyboard focus that was on it goes to
  // the move's words, not to the page.
  const root = useRef<HTMLDivElement>(null);
  const focusOnCancel = useRef(false);
  useLayoutEffect(() => {
    if (cancellable || !focusOnCancel.current) return;
    focusOnCancel.current = false;
    if (!document.activeElement || document.activeElement === document.body) root.current?.focus();
  }, [cancellable]);
  const current = STEP_OF[view.step];
  // The settle wait's ⓘ goes with its step (the wait failed, or the move is done): the keyboard focus that was on it goes
  // to what comes next (Try again), else to the move's words, not to the page. Focus elsewhere is left where it is.
  const waiting = current === "settling";
  const focusOnWhy = useRef(false);
  useLayoutEffect(() => {
    if (waiting || !focusOnWhy.current) return;
    focusOnWhy.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    (afterWait?.() ?? root.current)?.focus();
  }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps -- `afterWait` is read when the wait ends, not watched
  const at = current ? STEPS.indexOf(current) : done ? STEPS.length : -1;
  const short: Record<Step, ReactNode> = {
    connecting: fillNames(t("devices.handoff.step.connecting"), { device }), copying: t("devices.handoff.step.copy"), ready: t("devices.handoff.step.ready"),
    rest: t("devices.handoff.step.rest"), checking: t("devices.handoff.step.checking"), switching: t("devices.handoff.step.switching"), settling: t("devices.handoff.step.settle"),
  };
  return (
    <div ref={root} tabIndex={-1} data-testid="handoff-progress" data-step={view.step} data-role={view.role} data-failure={view.failure} data-woken={view.woken ? "true" : undefined} className="space-y-3 text-start focus:outline-none">
      {/* The step now, and the end, said from one line there the whole move: a status that comes with its text, as each
          step's line did, is often not read. Not a failure: its notice is an alert. Mounted first (a last child would put
          the space under the one before it). */}
      <p role="status" className="sr-only" data-testid="handoff-said">{failed ? "" : line}</p>
      <p className="font-semibold text-text-primary">{t("devices.handoff.title")}</p>
      {failed || done || !current ? (
        failed ? <Notice testId="handoff-line" tone="error" className="" title={line} next={fillNames(nextOf(FAILURES[view.failure ?? "failed"], t, { wallet: walletNameOf(view.wallet), date: view.expiresAt !== undefined ? dayText(view.expiresAt, language) : "" }), { device })} />
          : <p data-testid="handoff-line" className="text-text-primary">{line}</p>
      ) : (
        <ol className="space-y-1.5" aria-label={t("devices.handoff.title")}>
          {STEPS.map((step, index) => {
            const state = index < at ? "done" : index === at ? "now" : "next";
            return (
              <li key={step} data-handoff-step={step} data-state={state} aria-current={state === "now" ? "step" : undefined} className="flex items-start gap-2.5">
                <span aria-hidden="true" className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full text-[10px] font-bold ${state === "done" ? "bg-accent text-on-accent" : state === "now" ? "border-2 border-accent" : "border border-border-bright"}`}>
                  {state === "done" ? "✓" : ""}
                </span>
                {state === "now" ? (
                  <span className="min-w-0 flex-1 space-y-1.5">
                    {/* A blur to another control, or to the page while the ⓘ stays (a click beside it), leaves the focus
                        there. Asked after the blur: a browser that blurs the ⓘ as it is removed does so in the same commit. */}
                    <span className="flex items-start gap-1.5" onFocus={() => { focusOnWhy.current = step === "settling"; }}
                      onBlur={(event) => {
                        const left = event.target;
                        if (event.relatedTarget) focusOnWhy.current = false;
                        else queueMicrotask(() => { if (left.isConnected && document.activeElement !== left) focusOnWhy.current = false; });
                      }}>
                      <span className="min-w-0 break-words text-text-primary">
                        <span data-testid="handoff-line">{line}</span>
                        {amount && <span data-testid="handoff-amount"> · {amount}</span>}
                      </span>
                      {step === "settling" && <InfoButton open={why} onToggle={() => setWhy(!why)} controls={whyId} testId="handoff-settle-info" className="mt-px" />}
                    </span>
                    {(view.step === "copying" || view.step === "rest" || view.step === "paused") && view.total > 0 && (
                      <span role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={amount} aria-label={t("devices.handoff.step.copy")} className={`block h-1.5 w-full overflow-hidden rounded-full bg-border ${FORCED_TRACK}`}>
                        <span className="block h-full bg-accent transition-[width] forced-colors:bg-[color:Highlight]" style={{ width: `${percent}%` }} />
                      </span>
                    )}
                    {why && step === "settling" && <span id={whyId} data-testid="handoff-settle-text" className="block text-xs text-text-secondary">{t("devices.handoff.step.settlingInfo")}</span>}
                  </span>
                ) : (
                  <span className={`min-w-0 break-words ${state === "done" ? "text-text-secondary" : "text-text-muted"}`}>{short[step]}</span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {view.step === "copying" && view.role === "giver" && <p className="text-xs text-text-muted">{t("devices.handoff.step.keepUsing")}</p>}
      {phone && !failed && !done && view.role === "taker" && <p data-testid="handoff-keep-open" className="text-xs text-text-muted">{t("devices.handoff.keepOpen")}</p>}
      {!!view.later && <p data-testid="handoff-later-note" className="text-xs text-text-muted">{fillNames(t("devices.handoff.laterNote", { size: sizeText(view.later, t) }), { device })}</p>}
      {view.newer && <p className="text-xs text-text-muted">{t("devices.handoff.newer")}</p>}
      {!failed && view.role === "giver" && (view.stays ?? []).map((stay) => (
        <p key={`${stay.type}:${stay.network}`} data-testid="handoff-stays" className="text-xs text-text-muted">
          {stay.expiresAt !== undefined
            ? t("devices.handoff.staysExpires", { wallet: walletNameOf(stay.type), date: dayText(stay.expiresAt, language) })
            : t("devices.handoff.stays", { wallet: walletNameOf(stay.type) })}
        </p>
      ))}
      {cancellable && onCancel && (
        <div className="space-y-1.5 pt-1">
          {/* `aria-disabled`, not `disabled`, while it runs: a disabled button drops the keyboard focus to the page. */}
          <button type="button" data-testid="handoff-cancel" aria-disabled={cancelling || undefined} aria-busy={cancelling || undefined} onClick={cancel}
            onFocus={() => { focusOnCancel.current = true; }} onBlur={(event) => { if (event.relatedTarget) focusOnCancel.current = false; }} className={quietButton}>{t("devices.handoff.cancel")}</button>
          <p className="text-center text-xs text-text-muted">{t("devices.handoff.cancelHint")}</p>
          {refused && <Notice problem={refused} testId="handoff-cancel-error" className="" />}
        </div>
      )}
    </div>
  );
}

/** "Use here" on a standby: the lock password, and on mobile data whether large files come later. */
export function UseHereDialog({ device, onClose, onStarted }: { device: string; onClose(): void; onStarted(view: HandoffView | null): void }) {
  const { t } = useI18n();
  const metered = meteredConnection();
  const [password, setPassword] = useState("");
  const [later, setLater] = useState(metered);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  // Only a refusal of the password itself marks the field wrong; that field gets the focus back, its text selected.
  const [wrongPassword, setWrongPassword] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const submit = async () => {
    if (busy || !password) return;
    setBusy(true); setError(null); setWrongPassword(false);
    try { onStarted(await engine.call("deviceHandoffPull", { password, later: later ? HANDOFF_LATER_BYTES : 0 })); onClose(); }
    catch (cause) {
      setError(handoffProblem(cause, t, { device }) ?? problemText(cause, t));
      if (handoffErrorKey(cause) === FAILURES.password) { setWrongPassword(true); focusToRetype(passwordInput.current); }
    }
    finally { setBusy(false); }
  };
  // While the pull starts × and Escape do nothing, as on Take over: closing would not stop it, and a refusal would be
  // said nowhere.
  const close = () => { if (!busy) onClose(); };
  return (
    <DeviceDialog title={t("devices.handoff.useHereTitle")} onClose={close} testId="handoff-use-here-dialog">
      <p className="text-text-secondary">{fillNames(t("devices.handoff.passwordHint"), { device })}</p>
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <input ref={passwordInput} type="password" autoFocus autoComplete="current-password" data-testid="handoff-password" aria-label={t("devices.password.current")} placeholder={t("devices.password.current")}
          aria-invalid={wrongPassword || undefined} aria-describedby={wrongPassword ? errorId : undefined} value={password} onChange={(event) => setPassword(event.target.value)} className={field} />
        {metered && <p className="text-xs text-text-muted">{t("devices.handoff.metered")}</p>}
        <label className="flex items-center justify-between gap-3 text-text-secondary">
          <span className="min-w-0">{t("devices.handoff.later")}</span>
          <Switch checked={later} onChange={setLater} label={t("devices.handoff.later")} testId="handoff-later" />
        </label>
        {error && <div id={errorId}><Notice problem={error} className="" /></div>}
        {/* `aria-disabled`, not `disabled`, while it runs: a disabled button drops the keyboard focus to the page. */}
        <button type="submit" data-testid="handoff-start" disabled={!password} aria-disabled={busy || undefined} aria-busy={busy || undefined} className={primaryButton}>{t("devices.handoff.useHere")}</button>
      </form>
    </DeviceDialog>
  );
}

/** A push from the active device: "Move this profile here from <device>?". */
export function HandoffOffer({ view }: { view: HandoffView }) {
  const { t } = useI18n();
  const device = view.device || t("devices.join.otherDevice");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  // The engine refuses when the offer is gone or the copy has nowhere to go: said under the buttons, as Use here's dialog does.
  const act = (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setError(null);
    void work().catch((cause: unknown) => { setError(handoffProblem(cause, t, { device }) ?? problemText(cause, t)); })
      .finally(() => setBusy(false));
  };
  return (
    <div data-testid="handoff-offer" className="space-y-3">
      <div className="space-y-1">
        <p className="font-semibold text-text-primary">{fillNames(t("devices.handoff.offerTitle"), { device })}</p>
        <p className="text-sm text-text-secondary">{t("devices.handoff.offerHint", { size: sizeText(view.offer ?? 0, t) })}</p>
      </div>
      {/* `aria-disabled`, not `disabled`, while it runs: a disabled button drops the keyboard focus to the page. */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button type="button" data-testid="handoff-decline" aria-disabled={busy || undefined} onClick={() => act(() => engine.call("deviceHandoffCancel"))} className={`${quietButton} max-sm:order-last`}>{t("devices.handoff.notNow")}</button>
        <button type="button" data-testid="handoff-accept" aria-disabled={busy || undefined} aria-busy={busy || undefined} onClick={() => act(() => engine.call("deviceHandoffAccept", { later: meteredConnection() ? HANDOFF_LATER_BYTES : 0 }))} className={primaryButton}>{t("devices.handoff.useHere")}</button>
      </div>
      {error && <Notice problem={error} testId="handoff-offer-error" className="" />}
    </div>
  );
}

/** "Move to <device>" on the active device, and its progress until this device reloads into the gate. */
export function MoveDialog({ device, deviceKey, onClose }: { device: string; deviceKey: string; onClose(): void }) {
  const { t } = useI18n();
  const [error, setError] = useState<Problem | null>(null);
  const [started, setStarted] = useState(false);
  const view = useHandoffView(started);
  // One push per opening: a language chosen while it is open gives a new `t`, which sent the push again, and React's
  // strict mode runs the effect twice. The refusal is said in the language shown when it comes.
  const tRef = useRef(t);
  tRef.current = t;
  const pushed = useRef(false);
  useEffect(() => {
    if (pushed.current) return;
    pushed.current = true;
    void engine.call("deviceHandoffPush", { key: deviceKey }).then(() => setStarted(true), (cause: unknown) => {
      setError(handoffProblem(cause, tRef.current, { device }) ?? problemText(cause, tRef.current));
    });
  }, [deviceKey, device]);
  // Until the other device takes or refuses the push × and Escape do nothing, as on Use here: closing would not stop
  // it, and a refusal would be said nowhere. Once the move runs, closing leaves it running in the section.
  const close = () => { if (started || error) onClose(); };
  return (
    <DeviceDialog title={fillNames(t("devices.handoff.moveTo"), { device })} onClose={close} testId="handoff-move-dialog">
      {error && <Notice problem={error} testId="handoff-move-error" className="" />}
      {!error && !view && <p role="status" className="text-text-secondary">{fillNames(t("devices.handoff.waitingOffer"), { device })}</p>}
      {view && <HandoffProgress view={view} onCancel={() => engine.call("deviceHandoffCancel")} />}
      {error && <button type="button" onClick={onClose} className={quietButton}>{t("common.close")}</button>}
    </DeviceDialog>
  );
}
