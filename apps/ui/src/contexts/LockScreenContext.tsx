import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { anyCallOn, subscribeCalls } from "@ghostly/react";
import { useSettings } from "./SettingsContext";
import { hashPassword, needsRehash } from "../lib/settings";
import { lockRetryAt, tryLockPassword } from "../lib/lockAttempts";
import { activeProfileId } from "../lib/profiles";
import { takeUnlockHandover } from "../lib/lockHandover";
import { onAppInput, stopRunningApps } from "../lib/apps/open";
import { closeServiceWindows, holdUnlocked } from "../lib/serviceWindows";
import { pauseForLock } from "../lib/nowPlaying";
import { lockSecuresWindow } from "../lib/secureWindow";

interface LockScreenContextValue {
  isLocked: boolean;
  /** False until the password has been entered once since the app started: nothing of the app is rendered before that. */
  hasUnlocked: boolean;
  /** The app is away (hidden, or on a phone not the focused window) with the lock on: a plain cover hides its content. */
  covered: boolean;
  /** Whether the lock stands passed right now: open, and its time away not up even if no timer has said so yet. */
  passedNow: () => boolean;
  /** While failed attempts are being paced: when the next one is accepted. */
  retryAt: number | null;
  lock: () => void;
  unlock: (password: string) => Promise<boolean>;
  resetTimer: () => void;
  /** Calls ringing now, oldest first: while locked, the lock screen shows the first one (WISP 601 § Locked). */
  ringing: readonly LockedCall[];
  /** A chat says its call rings; the function it returns says it stopped. */
  offerCall: (call: LockedCall) => () => void;
  /** How a chat's call just ended ("Missed audio call"), said by the lock screen while it is up (`useSayOnLockScreen`). */
  callEndSaid: string;
  sayCallEnd: (text: string) => void;
}

/**
 * A call ringing in a chat, as the lock screen may show it: who calls, as the chat shows them (the contact face rules),
 * and the two things it can do. Nothing else of the chat.
 */
export interface LockedCall {
  /** The chat's session id. */
  id: string;
  name: string;
  /** False when the contact has no name: the picture is then a pattern of their key, as in the chat. */
  named: boolean;
  peerPubKey?: string;
  /** The picture of the identity the contact is shown as, when there is one. */
  photo?: string;
  hasVideo: boolean;
  /** Ends the other call first when one is on ("End and answer"). */
  onCall: boolean;
  /** Answers as the call came: with the camera for a video call. */
  answer: () => void;
  decline: () => void;
  /**
   * Once unlocked, for a call Answer was pressed for that turned into the other kind meanwhile (not answered): rings on
   * in the chat the app opens. Only a chat that goes with the lock (before the first unlock) has it; one that stays
   * loaded rings on by itself.
   */
  ringOn?: () => void;
}

const LockScreenContext = createContext<LockScreenContextValue | null>(null);

/** The longest wait between two looks at the clock while unlocked (see `checkIdle`). */
const LOCK_CHECK_MS = 30_000;
/**
 * A gap this long between two looks at the clock means the device slept meanwhile: awake, they come at most every
 * LOCK_CHECK_MS, or a minute later where a hidden page's timers are held back.
 */
const SLEPT_MS = LOCK_CHECK_MS + 60_000;
/** The channel the app's pages of one origin hear Lock Now on (`lock`). */
const LOCK_CHANNEL = "ghostly-lock";

/**
 * Away as the system's app switcher sees it: hidden, or on a phone no longer the focused window (Android's recents
 * take their picture before the page is hidden). Focus moving into a frame of this page is not away.
 */
function awayFromSwitcher(): boolean {
  if (document.visibilityState === "hidden") return true;
  if (document.hasFocus() || document.activeElement instanceof HTMLIFrameElement) return false;
  return typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}

export function LockScreenProvider({ children }: { children: ReactNode }) {
  const { settings, updateLockScreen, followStored } = useSettings();
  const lockActive = settings.lockScreen.enabled && !!settings.lockScreen.passwordHash;
  // Locked from the first render: a reload must not skip the password, unless the app handed the lock it passed across.
  const [handed] = useState(() => lockActive && takeUnlockHandover(activeProfileId(), settings.lockScreen.passwordHash));
  const [isLocked, setIsLocked] = useState(lockActive && !handed);
  const [hasUnlocked, setHasUnlocked] = useState(!lockActive || handed);
  // Wrong passwords are paced as everywhere this profile's password is checked (lib/lockAttempts.ts).
  const [retryAt, setRetryAt] = useState<number | null>(() => lockRetryAt(activeProfileId()));
  const [covered, setCovered] = useState(false);
  const [ringing, setRinging] = useState<readonly LockedCall[]>([]);
  const [callEndSaid, sayCallEnd] = useState("");
  const offerCall = useCallback((call: LockedCall) => {
    setRinging((current) => [...current.filter((c) => c.id !== call.id), call]);
    return () => setRinging((current) => current.filter((c) => c !== call));
  }, []);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  /** When `checkIdle` last looked at the clock: a long gap since says the device slept. */
  const lastLookRef = useRef<number>(Date.now());
  /** A call just ended: the time away counts from now, its end (see `checkIdle`). */
  const callEndedRef = useRef(false);
  const checkIdleRef = useRef<() => void>(() => {});

  // The apps running (Desktop's windows of their own, the web's frames under the lock) stop when it locks: their
  // brokers would go on answering behind it. So do the windows of contacts' apps (Desktop), which this page serves.
  // A voice message, audio file or video playing pauses, and the system's media controls let go of it: the app stays
  // mounted under the lock (a call goes on), and they would go on playing it aloud and driving it from the lock screen.
  // A video in picture-in-picture (a message's, a call's camera) leaves it: that window floats over the lock otherwise.
  // The extension's contact's app tabs are served for every tab: one that locks alone (it starts locked, or its own time
  // away is up) leaves them to a tab still unlocked, which this page sees by the lock it holds (`holdUnlocked`).
  const lockedEverywhere = useRef(false);
  useEffect(() => {
    if (!isLocked) {
      lockedEverywhere.current = false;
      return holdUnlocked();
    }
    stopRunningApps();
    closeServiceWindows(lockedEverywhere.current ? "profile" : "page");
    pauseForLock();
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
  }, [isLocked]);

  // Android's app switcher takes its picture of the app before the page hears it is going, so the cover below comes
  // too late for it: while the lock is on, the app keeps out of that picture altogether (the host, where it can).
  useEffect(() => lockSecuresWindow(lockActive), [lockActive]);

  // The lock as stored, not as this page last had it: a password set in another tab locks this one too.
  const lockHere = useCallback(() => {
    const { enabled, passwordHash } = followStored().lockScreen;
    if (enabled && passwordHash) {
      setIsLocked(true);
    }
  }, [followStored]);

  // The extension runs the app in several tabs at once: Lock Now in one locks them all, or the next tab would show
  // the chats to whoever clicks it. Only locking spreads; each tab is unlocked with the password on its own. The time
  // away is each tab's own (a tab left behind locks without locking the one in use).
  const lockChannel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(LOCK_CHANNEL);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data !== "lock") return;
      lockedEverywhere.current = true;
      lockHere();
    };
    lockChannel.current = channel;
    return () => {
      channel.close();
      lockChannel.current = null;
    };
  }, [lockHere]);

  const lock = useCallback(() => {
    lockedEverywhere.current = true;
    lockHere();
    lockChannel.current?.postMessage("lock");
  }, [lockHere]);

  const unlock = useCallback(
    async (password: string): Promise<boolean> => {
      const storedHash = settings.lockScreen.passwordHash;
      if (!storedHash) return true;

      const tried = await tryLockPassword(activeProfileId(), password, storedHash);
      setRetryAt(tried.retryAt);
      if (!tried.ok) return false;

      setCovered(false);
      setIsLocked(false);
      setHasUnlocked(true);
      lastActivityRef.current = Date.now();
      lastLookRef.current = lastActivityRef.current;
      // Older, weaker hashes are replaced now that the password is known.
      if (needsRehash(storedHash)) {
        updateLockScreen({ passwordHash: await hashPassword(password) });
      }
      return true;
    },
    [settings.lockScreen.passwordHash, updateLockScreen]
  );

  const timeoutMs = settings.lockScreen.timeoutMinutes * 60 * 1000;

  const lockedNow = useRef(isLocked);
  lockedNow.current = isLocked;
  const passedNow = useCallback(() => !lockedNow.current && Date.now() - lastActivityRef.current < timeoutMs, [timeoutMs]);

  // The time away is read from the clock, not left to one timer: a timer's clock stands still while the device sleeps
  // (a phone with the screen off, a suspended laptop), so a timer alone would bring the app back unlocked after hours
  // away. Locks when the time since the last activity is up; otherwise looks again when it would be, and at least
  // every LOCK_CHECK_MS, which is how long a device that woke with nobody touching it may stay unlocked.
  // A call on keeps the lock away (WISP 601 § On a call already): the person talks and touches nothing, and the time
  // counts again from the call's end. Only while the page runs: a device that slept meanwhile was not on the call, and
  // its time asleep counts as before. Lock Now still locks.
  const checkIdle = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const ended = callEndedRef.current;
    callEndedRef.current = false;
    if (!settings.lockScreen.enabled || !settings.lockScreen.passwordHash || isLocked) return;
    const now = Date.now();
    const awake = now - lastLookRef.current < SLEPT_MS;
    lastLookRef.current = now;
    // A clock set back must not make the wait longer than the chosen time.
    if (lastActivityRef.current > now) lastActivityRef.current = now;
    if (awake && (ended || anyCallOn())) lastActivityRef.current = now;
    const left = lastActivityRef.current + timeoutMs - now;
    if (!(left > 0)) {
      lockHere();
      return;
    }
    timerRef.current = setTimeout(() => checkIdleRef.current(), Math.min(left, LOCK_CHECK_MS));
  }, [settings.lockScreen.enabled, settings.lockScreen.passwordHash, timeoutMs, isLocked, lockHere]);
  checkIdleRef.current = checkIdle;

  // A call starting or ending (1:1 or a group's, `callRegistry`) looks at the clock again: its end starts the time.
  useEffect(() => {
    let on = anyCallOn();
    return subscribeCalls(() => {
      const now = anyCallOn();
      if (now === on) return;
      on = now;
      if (!now) callEndedRef.current = true;
      checkIdleRef.current();
    });
  }, []);

  const resetTimer = useCallback(() => {
    lastActivityRef.current = Date.now();
    checkIdle();
  }, [checkIdle]);

  useEffect(() => {
    if (!settings.lockScreen.enabled || !settings.lockScreen.passwordHash) {
      setIsLocked(false);
      setHasUnlocked(true);
      setCovered(false);
      return;
    }

    // The system keeps a picture of the last screen for its app switcher, and a hidden page can't draw it again when
    // the lock comes on: the cover is drawn as the app goes, at once (`flushSync`), before the picture is taken.
    const coverNow = () => flushSync(() => setCovered(true));
    const cover = () => {
      if (awayFromSwitcher()) coverNow();
    };
    // It goes only once `checkIdle` has decided, in the same render: to the lock screen, or back to the content.
    const uncover = () => {
      if (!awayFromSwitcher()) setCovered(false);
    };

    // The first touch after too long away locks; it does not start the time again with the chats on screen.
    const handleActivity = () => {
      if (isLocked) return;
      if (Date.now() - lastActivityRef.current < timeoutMs) lastActivityRef.current = Date.now();
      checkIdle();
      uncover();
    };
    // Coming back (the Android app says so through `visibilitychange`, `followAppVisibility`) is not activity.
    const handleReturn = () => {
      checkIdle();
      uncover();
    };
    const handleVisibility = () => (document.visibilityState === "hidden" ? coverNow() : handleReturn());

    const events = ["mousedown", "keydown", "touchstart", "mousemove"];
    events.forEach((event) => {
      window.addEventListener(event, handleActivity, { passive: true });
    });
    // Taps and keys in an app the person is in: its frame or window keeps them from this page.
    const stopAppInput = onAppInput(handleActivity);
    const returns = ["focus", "pageshow"];
    returns.forEach((event) => window.addEventListener(event, handleReturn));
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", coverNow);
    window.addEventListener("blur", cover);

    resetTimer();

    return () => {
      events.forEach((event) => {
        window.removeEventListener(event, handleActivity);
      });
      stopAppInput();
      returns.forEach((event) => window.removeEventListener(event, handleReturn));
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", coverNow);
      window.removeEventListener("blur", cover);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, [
    settings.lockScreen.enabled,
    settings.lockScreen.passwordHash,
    timeoutMs,
    isLocked,
    checkIdle,
    resetTimer,
  ]);

  return (
    <LockScreenContext.Provider value={{ isLocked, hasUnlocked, covered, passedNow, retryAt, lock, unlock, resetTimer, ringing, offerCall, callEndSaid, sayCallEnd }}>
      {children}
    </LockScreenContext.Provider>
  );
}

export function useLockScreen(): LockScreenContextValue {
  const context = useContext(LockScreenContext);
  if (!context) {
    throw new Error("useLockScreen must be used within a LockScreenProvider");
  }
  return context;
}

/** Whether the lock screen is up; false where there is none (a part rendered on its own). */
export function useIsLocked(): boolean {
  return useContext(LockScreenContext)?.isLocked ?? false;
}

const NOT_PASSED = () => false;

/**
 * Asks, when called, whether this page may carry the lock across a reload (`reloadIntoGate`). Read at the moment of the
 * reload, never from a render before it: a takeover's check takes half a minute. False where there is no lock screen.
 */
export function useLockPassedNow(): () => boolean {
  return useContext(LockScreenContext)?.passedNow ?? NOT_PASSED;
}

/**
 * Tells the lock screen that this chat's call rings (`call`), or that it no longer does (null). Registered again only
 * when what the screen shows changes; `answer` and `decline` are read when pressed, so a call that ended meanwhile does
 * nothing.
 */
export function useRingOnLockScreen(call: LockedCall | null): void {
  const offerCall = useContext(LockScreenContext)?.offerCall;
  const latest = useRef(call);
  latest.current = call;
  const key = call ? JSON.stringify([call.id, call.name, call.named, call.peerPubKey, call.photo, call.hasVideo, call.onCall]) : null;
  useEffect(() => {
    const shown = latest.current;
    if (!offerCall || !key || !shown) return;
    return offerCall({ ...shown, answer: () => latest.current?.answer(), decline: () => latest.current?.decline(), ringOn: () => latest.current?.ringOn?.() });
  }, [offerCall, key]);
}

/**
 * Says how this chat's call ended (`text`, the chat's own `callEndSaid`) on the lock screen while it is up (`locked`).
 * The lock screen is a modal dialog: a screen reader hears nothing outside it, the chat's region included, so a call
 * that rang there and stopped (missed, or the contact hung up) left only its card gone, the focus back on the password.
 */
export function useSayOnLockScreen(text: string, locked: boolean): void {
  const say = useContext(LockScreenContext)?.sayCallEnd;
  useEffect(() => {
    if (locked) say?.(text);
  }, [say, text, locked]);
}
