import { useState, useEffect, useId, useLayoutEffect, useRef } from "react";
import { useLockScreen, type LockedCall } from "../contexts/LockScreenContext";
import { useI18n } from "../contexts/I18nContext";
import { currentProfile, listProfiles } from "../lib/profiles";
import { ProfileBadge } from "./ProfileBadge";
import { useViewportHeight } from "../hooks/useViewportHeight";
import { useBackCloses } from "../hooks/useDismiss";
import { PeerAvatar } from "./Avatar";
import { GroupAvatar } from "./GroupAvatar";
import { ACCEPT, DECLINE, DeclineIcon, PhoneIcon, VideoIcon } from "./IncomingCallNotification";
import { callTime, useCallsUnderLock, type CallUnderLock } from "../lib/callUnderLock";
import { isolate } from "../lib/ownStatus";

const LockIcon = ({ className }: { className: string }) => (
  <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
      d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
  </svg>
);

const Spinner = () => (
  <svg className="animate-spin h-5 w-5" viewBox="0 0 24 24" aria-hidden="true">
    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
    <path className="opacity-75" fill="currentColor"
      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
  </svg>
);

export function LockScreen() {
  const { isLocked, covered, unlock, retryAt, ringing, callEndSaid } = useLockScreen();
  const { t } = useI18n();
  const [password, setPassword] = useState("");
  const [error, setError] = useState(false);
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();
  // A call ringing while locked (WISP 601 § Locked): who calls, Decline, and Answer, which asks for the password first.
  const call = isLocked ? ringing?.[0] ?? null : null;
  // A call on while locked (WISP 601 § Locked): whom it is with, its time, and Mute and End call, which need no
  // password. A call ringing meanwhile shows instead, as it would with none on.
  const onCalls = useCallsUnderLock();
  const onCall = isLocked && !call ? onCalls[0] ?? null : null;
  const onCallLabel = useId();
  // The kind each call last rang as. A chat that rang before the first unlock goes with the lock, its call off the list,
  // maybe before the password check ends (an older hash replaced): what it last rang as still counts.
  const rangAs = useRef(new Map<string, boolean>());
  for (const c of ringing ?? []) rangAs.current.set(c.id, c.hasVideo);
  const [answering, setAnswering] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDialogElement>(null);
  /** The element the keyboard was on when the lock came on, given the focus back at the unlock. */
  const returnTo = useRef<HTMLElement | null>(null);
  const waitSeconds = retryAt ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;

  // Counts the wait down after too many wrong passwords, and stops with it: a locked app left alone runs no timer.
  useEffect(() => {
    if (!retryAt || retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= retryAt) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [retryAt]);

  // A modal dialog, last in the browser's top layer: drawn over every layer of the app, whatever its z-index or wherever
  // it is portalled (a dialog, a sheet, the camera left open), and those are inert under it. Escape does not close it;
  // a close the page can't refuse (Back, Escape pressed again with no other input) shows it again at once. A dialog or
  // popover opened while locked goes under it the same way.
  useLayoutEffect(() => {
    const lockScreen = screenRef.current;
    if (!isLocked || !lockScreen) return;
    // Where the keyboard was as the lock came on (a message being typed when the time ran out): it goes back there once
    // unlocked. The dialog then leaves the page, it is not closed, and the browser's own return of the focus never comes.
    const before = document.activeElement;
    returnTo.current = before instanceof HTMLElement && before !== document.body && !lockScreen.contains(before) ? before : null;
    const show = () => {
      if (lockScreen.open) return;
      try {
        lockScreen.showModal();
      } catch {
        lockScreen.setAttribute("open", ""); // no modal dialog: its z-index stands
      }
    };
    // The field being typed into keeps the focus.
    const raise = () => {
      const focused = lockScreen.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
      lockScreen.close();
      show();
      if (focused?.isConnected && document.activeElement !== focused) focused.focus();
    };
    const refuse = (e: Event) => e.preventDefault();
    // A print of the page (Ctrl+P, Save as PDF) lays out the whole document, the app kept under the lock included:
    // `data-locked` leaves it the lock screen only (index.css).
    document.documentElement.setAttribute(LOCKED, "");
    const opened = new MutationObserver((records) => {
      if (records.some(({ target }) => target !== lockScreen && target instanceof HTMLDialogElement && target.open)) raise();
    });
    const toggled = (e: Event) => {
      const target = e.target as HTMLElement;
      if ((e as ToggleEvent).newState !== "open" || lockScreen.contains(target) || target.hasAttribute?.(COVER)) return;
      raise();
    };
    show();
    lockScreen.addEventListener("cancel", refuse);
    lockScreen.addEventListener("close", show);
    opened.observe(document.body, { subtree: true, attributeFilter: ["open"] });
    document.addEventListener("toggle", toggled, true);
    return () => {
      lockScreen.removeEventListener("cancel", refuse);
      lockScreen.removeEventListener("close", show);
      opened.disconnect();
      document.removeEventListener("toggle", toggled, true);
      document.documentElement.removeAttribute(LOCKED);
      lockScreen.close();
    };
  }, [isLocked]);

  // Back (Android's back gesture) is refused as Escape is: it would close the dialog left open under the lock, what was
  // typed in it lost, or move the page under it, or leave the app. The lock takes an entry again.
  useBackCloses(() => {}, isLocked);

  useEffect(() => {
    if (isLocked && inputRef.current) {
      inputRef.current.focus();
    }
  }, [isLocked]);

  useEffect(() => {
    if (!isLocked) {
      setPassword("");
      setError(false);
      // Unless it is gone (Lock Now left Settings for home), or something has the focus already (a call answered here).
      const back = returnTo.current;
      returnTo.current = null;
      const free = !document.activeElement || document.activeElement === document.body;
      if (back?.isConnected && free) back.focus({ preventScroll: true });
    }
  }, [isLocked]);

  // A call that starts ringing takes the focus to its card, not to Answer: an Enter typed into the password a moment
  // before must not answer. One that stops (hung up, missed, declined) leaves the plain lock screen, its field focused.
  // So does a newer offer that turns the call into the other kind (useWebRTC): Answer pressed for an audio call is not
  // carried over to a video one, the camera on once unlocked; the card asks again.
  const callId = call?.id;
  const callVideo = call?.hasVideo;
  const hadCall = useRef(false);
  useEffect(() => {
    setAnswering(false);
    if (callId) {
      hadCall.current = true;
      setError(false);
      cardRef.current?.focus({ preventScroll: true });
    } else if (hadCall.current) {
      hadCall.current = false;
      setError(false);
      inputRef.current?.focus();
    }
  }, [callId, callVideo]);

  // A call on that ends (End call pressed here, or hung up) takes its buttons with it: the focus they had goes back to
  // the password field. The lock stays.
  const onCallId = onCall?.id;
  const hadOnCall = useRef(false);
  useEffect(() => {
    if (onCallId) {
      hadOnCall.current = true;
      return;
    }
    if (!hadOnCall.current) return;
    hadOnCall.current = false;
    const focused = document.activeElement;
    if (!focused || focused === document.body || !focused.isConnected) inputRef.current?.focus();
  }, [onCallId]);

  // Answer asks for the password right there, in the same field.
  useEffect(() => {
    if (answering) inputRef.current?.focus();
  }, [answering]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || isUnlocking || waitSeconds > 0) return;

    setIsUnlocking(true);
    setError(false);

    // The call Answer was pressed for. It answers through its chat, so one that ended meanwhile does nothing; one that
    // turned into the other kind while the password was checked is not answered either: it rings on, asking again.
    const answer = answering ? call : null;
    const success = await unlock(password);

    if (success) {
      if (answer && rangAs.current.get(answer.id) === answer.hasVideo) answer.answer();
      else answer?.ringOn?.();
    } else {
      setError(true);
      setPassword("");
      inputRef.current?.focus();
    }

    setIsUnlocking(false);
  };

  if (!isLocked) return covered ? <AwayCover /> : null;
  // With several profiles, which one this password opens: each has its own lock.
  const profile = listProfiles().length > 1 ? currentProfile() : null;

  return (
    <>
    {/* Away while locked too: a layer the lock screen does not reach (a dialog left open) stays out of the picture. */}
    {covered && <AwayCover />}
    <dialog
      ref={screenRef}
      data-lock-screen=""
      // Over everything the lock hides, the call window included: the whole window, not the card a dialog draws
      // (`dialog:modal` in index.css shrinks card dialogs below the notch and 2rem short of `--app-height`).
      style={{ top: 0, bottom: 0, maxHeight: "none" }}
      className="fixed inset-0 z-[60] m-0 h-full w-full max-h-none max-w-none border-0 p-0 bg-app-bg text-text-primary backdrop:bg-app-bg"
      aria-label={t("lockScreen.title")}
      // On a call, the screen says so as it opens: "On a call with …".
      aria-describedby={onCall ? onCallLabel : undefined}
    >
      <LockViewport />
      {/* How a call that rang here ended ("Missed audio call"): its card goes, the focus back on the password, and the
          chat's own region is outside this modal dialog, which is all a screen reader hears. */}
      <p role="status" className="sr-only" data-testid="lock-call-end-spoken">{callEndSaid}</p>
      {/* Centred in what the keyboard leaves (`--app-height`) with `my-auto` so a short landscape screen starts at the
          top safe area instead of pushing the heading above scrollTop 0, and never clips Unlock below the dialog. */}
      <div
        className="flex flex-col items-center overflow-y-auto pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] [[data-keyboard=true]_&]:pb-4 scroll-pt-[max(1rem,env(safe-area-inset-top))] scroll-pb-[max(1rem,env(safe-area-inset-bottom))] [[data-keyboard=true]_&]:scroll-pb-4 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]"
        data-app-height
        style={{ height: "var(--app-height, 100%)" }}
      >
      <div className="my-auto w-full min-w-0 max-w-sm">
        {call ? (
          <RingingCard call={call} cardRef={cardRef} profile={profile} />
        ) : onCall ? (
          <OnCallCard call={onCall} labelId={onCallLabel} profile={profile} />
        ) : (
        <div className="text-center mb-8">
          <div className="w-20 h-20 mx-auto mb-4 rounded-full bg-surface flex items-center justify-center">
            <LockIcon className="w-10 h-10 text-accent" />
          </div>
          <h1 className="text-2xl font-semibold text-text-primary mb-2">
            {t("lockScreen.title")}
          </h1>
          <p className="text-text-secondary">{t("lockScreen.enterPassword")}</p>
          {profile && <LockProfile profile={profile} />}
        </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {(!call || answering) && (
          <div>
            {call && <label htmlFor={`${errorId}-field`} className="block mb-2 text-center text-sm text-text-secondary">{t("lockScreen.answerPassword")}</label>}
            {/* The call's card took the place of the words over the field: they go with the field. */}
            {onCall && <label htmlFor={`${errorId}-field`} className="block mb-2 text-center text-sm text-text-secondary">{t("lockScreen.enterPassword")}</label>}
            <input
              ref={inputRef}
              id={`${errorId}-field`}
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setError(false);
              }}
              placeholder={t("settings.password")}
              aria-invalid={error || undefined}
              aria-describedby={error || waitSeconds > 0 ? errorId : undefined}
              className={`w-full bg-surface text-text-primary placeholder-text-muted px-4 py-3 rounded-xl border focus:outline-none focus:ring-2 focus:ring-accent transition-all ${
                error
                  ? "border-danger animate-shake"
                  : "border-field-border"
              }`}
              autoComplete="current-password"
            />
          </div>
          )}

          {waitSeconds > 0 ? (
            <p id={errorId} className="text-danger-ink text-sm text-center animate-fade-in" role="alert">
              {t("lockScreen.tooManyAttempts", { seconds: waitSeconds })}
            </p>
          ) : (
            error && (
              <p id={errorId} data-testid="lock-error" className="text-danger-ink text-sm text-center animate-fade-in" role="alert">
                {t("lockScreen.incorrectPassword")}
              </p>
            )
          )}

          {call ? (
            <CallChoices
              call={call}
              answering={answering}
              busy={isUnlocking}
              canAnswer={!!password && !isUnlocking && waitSeconds <= 0}
              onAnswer={() => setAnswering(true)}
            />
          ) : (
          <button
            type="submit"
            disabled={!password || isUnlocking || waitSeconds > 0}
            className="w-full bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-accent py-3 px-4 rounded-xl font-medium transition-colors"
          >
            {isUnlocking ? (
              <span className="flex items-center justify-center gap-2">
                <Spinner />
              </span>
            ) : (
              t("lockScreen.unlock")
            )}
          </button>
          )}
        </form>
      </div>
      </div>

      <style>{`
        @keyframes shake {
          0%, 100% { transform: translateX(0); }
          10%, 30%, 50%, 70%, 90% { transform: translateX(-4px); }
          20%, 40%, 60%, 80% { transform: translateX(4px); }
        }
        .animate-shake {
          animation: shake 0.5s ease-in-out;
        }
      `}</style>
    </dialog>
    </>
  );
}

/** Marks the away cover, which goes over the lock screen: the lock screen does not go back over it. */
const COVER = "data-lock-cover";
/** On `<html>` while the lock screen is up: a print shows nothing else (index.css). */
const LOCKED = "data-locked";

/**
 * Puts `el` last in the browser's top layer, over every other layer the page draws: whatever its z-index, a modal
 * dialog, a select's list. Where there is no popover API, its z-index (the highest there is) does what it can.
 */
function raiseToTop(el: HTMLElement | null) {
  if (!el?.isConnected || typeof el.showPopover !== "function") return;
  try {
    el.hidePopover();
    el.showPopover();
  } catch {
    // unsupported: the z-index stands
  }
}

/**
 * What the system's app switcher keeps of the app while it is away with the lock on: the lock screen's background and
 * its icon, nothing of the content. Taken away on return, once the lock has decided whether the time away was up.
 * Drawn over every other layer, at once (it is up before the picture is taken), and again over any opened meanwhile.
 */
function AwayCover() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const cover = ref.current;
    raiseToTop(cover);
    const again = (e: Event) => { if (e.target !== cover) raiseToTop(cover); };
    // A dialog opened modal says so by its `open`; a popover (and, in newer browsers, a dialog) by `toggle`.
    const opened = new MutationObserver(() => raiseToTop(cover));
    opened.observe(document.body, { subtree: true, attributeFilter: ["open"] });
    document.addEventListener("toggle", again, true);
    return () => {
      opened.disconnect();
      document.removeEventListener("toggle", again, true);
    };
  }, []);
  return (
    <div ref={ref} popover="manual" data-lock-cover="" className="fixed inset-0 z-[2147483647] w-full h-full bg-app-bg flex items-center justify-center" aria-hidden="true" data-testid="lock-cover">
      <div className="w-20 h-20 rounded-full bg-surface flex items-center justify-center">
        <LockIcon className="w-10 h-10 text-accent" />
      </div>
    </div>
  );
}

type ProfileEntry = NonNullable<ReturnType<typeof currentProfile>>;

/** With several profiles, which one this lock is for. */
function LockProfile({ profile }: { profile: ProfileEntry }) {
  return (
    <p data-testid="lock-profile" className="mt-4 inline-flex items-center gap-2 rounded-full bg-surface px-3 py-1.5 text-sm text-text-primary">
      <ProfileBadge entry={profile} size={22} />
      {profile.name}
    </p>
  );
}

/**
 * Who calls, as their chat shows them (name and picture, the contact face rules), and what kind of call: nothing else
 * of the chat. The app stays locked above it.
 */
function RingingCard({ call, cardRef, profile }: { call: LockedCall; cardRef: React.RefObject<HTMLDivElement | null>; profile: ProfileEntry | null }) {
  const { t } = useI18n();
  const nameId = useId(), kindId = useId();
  return (
    <div className="text-center mb-8">
      <p className="mb-6 inline-flex items-center gap-1.5 text-sm text-text-secondary">
        <LockIcon className="w-4 h-4" />
        {t("lockScreen.title")}
      </p>
      {profile && <div className="-mt-2 mb-6"><LockProfile profile={profile} /></div>}
      <div ref={cardRef} tabIndex={-1} role="alert" aria-labelledby={nameId} aria-describedby={kindId}
        data-testid="lock-call" data-video={call.hasVideo || undefined}
        className="flex flex-col items-center gap-3 rounded-2xl focus:outline-none">
        <div aria-hidden="true" className="relative w-20 h-20 rounded-full bg-surface-hover flex items-center justify-center text-2xl overflow-hidden animate-ring-pulse">
          <PeerAvatar peerPubKey={call.peerPubKey} label={call.name} named={call.named} photo={call.photo} testId="lock-call-avatar" />
        </div>
        <div className="min-w-0 max-w-full">
          <p id={nameId} data-testid="lock-call-name" dir="auto" className="text-text-primary text-lg font-medium truncate">{call.name}</p>
          <p id={kindId} data-testid="lock-call-kind" className="text-text-muted text-sm">
            {call.hasVideo ? t("calls.incomingVideo") : t("calls.incomingAudio")}
          </p>
          {call.onCall && <p className="text-text-secondary text-sm mt-1">{t("calls.endsCurrent")}</p>}
        </div>
      </div>
    </div>
  );
}

/**
 * Decline declines and the app stays locked. Answer shows the password field first; then it is the form's submit, and
 * a right password unlocks and answers at once.
 */
function CallChoices({ call, answering, busy, canAnswer, onAnswer }: {
  call: LockedCall; answering: boolean; busy: boolean; canAnswer: boolean; onAnswer: () => void;
}) {
  const { t } = useI18n();
  const answerLabel = call.onCall ? t("calls.endAndAnswer") : t("lockScreen.answer");
  return (
    <div className="flex items-start justify-center gap-10 max-md:gap-6 pt-2">
      <div className="flex w-24 flex-col items-center gap-2">
        <button type="button" onClick={call.decline} className={DECLINE} data-testid="lock-call-decline"
          title={t("calls.decline")} aria-label={t("calls.decline")}>
          <DeclineIcon />
        </button>
        <span aria-hidden="true" className="text-text-secondary text-xs">{t("calls.decline")}</span>
      </div>
      <div className="flex w-24 flex-col items-center gap-2">
        {/* A plain button until the field is there, so pressing it never submits an empty password. */}
        <button type={answering ? "submit" : "button"} onClick={answering ? undefined : onAnswer}
          disabled={answering && !canAnswer} data-testid="lock-call-answer" data-answering={answering || undefined}
          className={`${ACCEPT} disabled:opacity-50 disabled:cursor-not-allowed`} title={answerLabel} aria-label={answerLabel}>
          {busy ? <Spinner /> : call.hasVideo ? <VideoIcon /> : <PhoneIcon />}
        </button>
        <span aria-hidden="true" className="text-text-secondary text-xs">{answerLabel}</span>
      </div>
    </div>
  );
}

const MicIcon = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
    <line x1="12" y1="19" x2="12" y2="23" />
    <line x1="8" y1="23" x2="16" y2="23" />
  </svg>
);

const MicOffIcon = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <line x1="1" y1="1" x2="23" y2="23" />
    <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
    <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .76-.13 1.49-.35 2.17" />
    <line x1="12" y1="19" x2="12" y2="23" />
    <line x1="8" y1="23" x2="16" y2="23" />
  </svg>
);

/** The round Mute button, beside End call (the ringing card's Decline): red while muted, as in the call's window. */
const MUTE = "w-14 h-14 max-md:w-[72px] max-md:h-[72px] shrink-0 rounded-full flex items-center justify-center transition-colors cursor-pointer forced-colors:border forced-colors:border-[color:ButtonText]";

/**
 * How long the call has lasted, from when it connected (`startedAt`, the device's clock), counted on the monotonic
 * clock as the call's window counts it: the clock put forward or back mid-call does not change it.
 */
function useCallSeconds(startedAt: number | null): number {
  const [seconds, setSeconds] = useState(() => (startedAt === null ? 0 : Math.max(0, Math.floor((Date.now() - startedAt) / 1000))));
  useEffect(() => {
    if (startedAt === null) {
      setSeconds(0);
      return;
    }
    const from = performance.now() - Math.max(0, Date.now() - startedAt);
    const tick = () => setSeconds(Math.floor((performance.now() - from) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return seconds;
}

/**
 * The call on while locked (WISP 601 § Locked): whom it is with, by the name and picture its chat's header shows, how
 * long it has lasted, and Mute and End call, which need no password. Nothing else of the chat; the app stays locked
 * above it, and nothing here leads into it.
 */
function OnCallCard({ call, labelId, profile }: { call: CallUnderLock; labelId: string; profile: ProfileEntry | null }) {
  const { t } = useI18n();
  const seconds = useCallSeconds(call.state === "connected" ? call.startedAt : null);
  const time = call.state === "calling" ? t("calls.outgoing")
    : call.state === "connecting" ? t("calls.connecting")
    : call.state === "reconnecting" ? t("calls.reconnecting")
    : callTime(seconds);
  // Muted by the group's admin: named so and inert, as the call window's button (Unmute couldn't give it back).
  const held = !!call.mutedByAdmin;
  const muteLabel = held ? t("calls.group.mutedByAdmin") : call.muted ? t("calls.unmute") : t("calls.mute");
  const endLabel = call.group ? t("calls.group.leave") : t("calls.end");
  return (
    <div className="text-center mb-6">
      <p className="mb-6 inline-flex items-center gap-1.5 text-sm text-text-secondary">
        <LockIcon className="w-4 h-4" />
        {t("lockScreen.title")}
      </p>
      {profile && <div className="-mt-2 mb-6"><LockProfile profile={profile} /></div>}
      <section role="group" aria-labelledby={labelId} data-testid="lock-on-call" data-group={call.group || undefined}
        className="flex flex-col items-center gap-3">
        <p id={labelId} className="sr-only">{t("lockScreen.onCallWith", { name: isolate(call.name) })}</p>
        <div aria-hidden="true" className="relative w-20 h-20 rounded-full bg-surface-hover flex items-center justify-center text-2xl overflow-hidden">
          {call.group
            ? <GroupAvatar picture={call.photo} size={80} testId="lock-on-call-avatar" className="bg-accent/15" />
            : <PeerAvatar peerPubKey={call.peerPubKey} label={call.name} named={call.named} photo={call.photo} testId="lock-on-call-avatar" />}
        </div>
        <div className="min-w-0 max-w-full">
          <p data-testid="lock-on-call-name" dir="auto" className="text-text-primary text-lg font-medium truncate"><bdi>{call.name}</bdi></p>
          <p data-testid="lock-on-call-time" data-state={call.state} className="text-text-muted text-sm tabular-nums">{time}</p>
        </div>
        <div className="flex items-start justify-center gap-10 max-md:gap-6 pt-2">
          <div className="flex w-24 flex-col items-center gap-2">
            <button type="button" onClick={held ? undefined : call.toggleMute} {...(held && { "aria-disabled": true })}
              data-testid="lock-on-call-mute" data-muted={call.muted || undefined} title={muteLabel} aria-label={muteLabel}
              className={`${MUTE} aria-disabled:opacity-50 aria-disabled:cursor-not-allowed ${call.muted ? "bg-danger/15 text-danger-ink hover:bg-danger/25" : "bg-surface-hover text-text-primary hover:bg-surface"}`}>
              {call.muted ? <MicOffIcon /> : <MicIcon />}
            </button>
            <span aria-hidden="true" className="text-text-secondary text-xs">{muteLabel}</span>
          </div>
          <div className="flex w-24 flex-col items-center gap-2">
            <button type="button" onClick={call.end} className={DECLINE} data-testid="lock-on-call-end" title={endLabel} aria-label={endLabel}>
              <DeclineIcon />
            </button>
            <span aria-hidden="true" className="text-text-secondary text-xs">{endLabel}</span>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * The visible height and whether a keyboard is up (`useViewportHeight`), kept while the lock is shown: at start, the
 * app that keeps them is not there until the password has been entered.
 */
function LockViewport() {
  useViewportHeight();
  return null;
}
