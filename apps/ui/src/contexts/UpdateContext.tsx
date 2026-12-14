import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useSettings } from "./SettingsContext";
import { updatePlatform, type FoundUpdate } from "../lib/updates";
import { errorText } from "../lib/errorText";
import { useT } from "./I18nContext";

/** How often a client that is allowed to ask does so on its own. */
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
/** Coming back to a tab that has been away this long is worth another look. */
const STALE_MS = 30 * 60 * 1000;
const DISMISSED_KEY = "ghostly_update_dismissed";

/** What was put aside. Not the version alone: the web app deploys the same version many times. */
function identify(update: FoundUpdate): string {
  return update.build ? `${update.version}+${update.build}` : update.version;
}

interface UpdateContextValue {
  /** Whether this client can learn about new versions at all. */
  supported: boolean;
  /** The newer version that was found, or null. */
  update: FoundUpdate | null;
  stage: "idle" | "checking" | "installing";
  /** 0 to 1 while an install that reports progress runs. */
  progress: number;
  error: string | null;
  /** What failed with `error`: a check (the update found before, if any, still stands) or the install of one. */
  failed: "check" | "install" | null;
  lastCheckedAt: number | null;
  /** Whether the user put this version aside. Settings still shows it. A file of this build found gone since undoes it. */
  dismissed: boolean;
  downloadUrl: string;
  check: () => Promise<void>;
  install: () => Promise<void>;
  dismiss: () => void;
}

const UpdateContext = createContext<UpdateContextValue | null>(null);

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

/**
 * One update check for the whole app: the banner and Settings read the same
 * state, and nothing asks the network twice. Automatic checks only happen
 * while the setting allows them; the button in Settings always works.
 */
export function UpdateProvider({ children }: { children: ReactNode }) {
  const { settings } = useSettings();
  // Read when an error comes, so a change of language does not make `check` new (it would check again).
  const t = useT(), tRef = useRef(t);
  tRef.current = t;
  const [update, setUpdate] = useState<FoundUpdate | null>(null);
  const [stage, setStage] = useState<"idle" | "checking" | "installing">("idle");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<"check" | "install" | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(readDismissed);
  // The platform said a file of this build is gone since Later was last pressed here: what runs is broken, so the
  // banner comes back even for the version put aside. Later hides it again; the next file found gone brings it back.
  const [gone, setGone] = useState(false);
  // A check in flight must not be started again by the interval or a tab coming back.
  const checking = useRef(false);
  // Read by the listeners below, which outlive the render that set it.
  const lastCheckedRef = useRef<number | null>(null);
  // The platform said this build is gone while a check was in flight. That check asked before the file went, so it
  // finds nothing; one more runs once it settles, or the word is lost until the next scheduled check, hours away.
  const goneWhileChecking = useRef(false);
  // A check was wanted while the device said it had no network (skipped, or failed out there): the next `online` runs
  // it, however recent the last answer is. Otherwise a deploy or a "build gone" waits for the next scheduled check.
  const missedOffline = useRef(false);
  // An install is on its way out (the page reloads, the app restarts): no check starts, and one that settles meanwhile
  // leaves the stage "installing", or Reload would read ready and could be pressed again.
  const installing = useRef(false);

  const check = useCallback(async () => {
    if (!updatePlatform || checking.current || installing.current) return;
    checking.current = true;
    setStage("checking");
    try {
      // Once more when the platform said the build is gone while this one was out asking: that answer is from before.
      do {
        goneWhileChecking.current = false;
        setError(null);
        setFailed(null);
        try {
          setUpdate(await updatePlatform.check());
          lastCheckedRef.current = Date.now();
          missedOffline.current = false;
          setLastCheckedAt(lastCheckedRef.current);
        } catch (e) {
          // Failed with no network (the device went off mid-way): as good as skipped, so coming back online asks again.
          if (navigator.onLine === false) missedOffline.current = true;
          setError(errorText(e, tRef.current));
          setFailed("check");
        }
      } while (goneWhileChecking.current);
    } finally {
      checking.current = false;
      if (!installing.current) setStage("idle");
    }
  }, []);

  const install = useCallback(async () => {
    if (!updatePlatform || !update || update.apply === "manual" || installing.current) return;
    installing.current = true;
    setStage("installing");
    setProgress(0);
    setError(null);
    setFailed(null);
    try {
      // On the way out: this either reloads the page or restarts the app.
      await updatePlatform.install(update, setProgress);
    } catch (e) {
      installing.current = false;
      setError(errorText(e, tRef.current));
      setFailed("install");
      setStage("idle");
    }
  }, [update]);

  const dismiss = useCallback(() => {
    if (!update) return;
    setGone(false);
    setDismissedVersion(identify(update));
    try {
      localStorage.setItem(DISMISSED_KEY, identify(update));
    } catch {
      // Storage full or unavailable: the banner comes back, which is the safe way to fail.
    }
  }, [update]);

  const allowed = settings.checkForUpdates && !!updatePlatform;

  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      // Only "no" is trusted, as `useOnline` does: a browser that doesn't say still checks.
      if (navigator.onLine === false) {
        missedOffline.current = true;
        return;
      }
      void check();
    };
    const stale = () => {
      const last = lastCheckedRef.current;
      return !last || Date.now() - last >= STALE_MS;
    };

    run();
    const interval = setInterval(run, CHECK_EVERY_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (!stale()) return;
      run();
    };
    document.addEventListener("visibilitychange", onVisible);
    // Back online: look again if a check was skipped (or failed) while offline, the "build gone" one included, or the
    // last answer is old. A network that flaps starts no second check while one is out (`check` refuses), and once
    // one has answered, the next `online` finds it fresh.
    const onOnline = () => {
      if (checking.current) return;
      if (!missedOffline.current && !stale()) return;
      run();
    };
    window.addEventListener("online", onOnline);
    // The platform found a file of this build gone from the server: a deploy replaced it, and the wallet or the
    // connection that asked for the file has already failed, so look at once, past the "checked recently" guard, and
    // the banner offers Reload now instead of hours later. A check already in flight asked before the file went:
    // `check` runs once more when it settles. Only while checks are allowed, like the rest: the setting is a promise
    // that this device asks nobody on its own. Later pressed before for the version found does not hide it now.
    const onGone = () => {
      setGone(true);
      if (checking.current) goneWhileChecking.current = true;
      else run();
    };
    const stopBuildGone = updatePlatform?.onBuildGone?.(onGone);
    return () => {
      cancelled = true;
      goneWhileChecking.current = false;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      stopBuildGone?.();
    };
  }, [allowed, check]);

  return (
    <UpdateContext.Provider
      value={{
        supported: !!updatePlatform,
        update,
        stage,
        progress,
        error,
        failed,
        lastCheckedAt,
        dismissed: !!update && !gone && identify(update) === dismissedVersion,
        downloadUrl: update?.downloadUrl ?? updatePlatform?.downloadUrl ?? "",
        check,
        install,
        dismiss,
      }}
    >
      {children}
    </UpdateContext.Provider>
  );
}

export function useUpdate(): UpdateContextValue {
  const context = useContext(UpdateContext);
  if (!context) throw new Error("useUpdate must be used within an UpdateProvider");
  return context;
}
