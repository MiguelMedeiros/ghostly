import type { AppStoreSummary } from "@ghostly/browser/engine/apps";
import type { Translate, TranslationKey } from "../../contexts/I18nContext";
import { date } from "../identities";
import { problemLine } from "../problemText";
import { CALL_ON, LOCKED } from "./open";

/*
 * The apps calls' errors start with their code (`<code>: words`, engine/apps.ts and appFetch.ts). The ones a person can
 * meet are said in the app's language; any other in a few words, its English behind the ⓘ where there is one.
 */
const KEYS: Record<string, TranslationKey> = {
  host: "apps.errors.host",
  "github-link": "apps.errors.githubLink",
  "private-link": "apps.errors.privateLink",
  offline: "apps.errors.offline",
  runner: "apps.errors.runner",
  status: "apps.errors.status",
  network: "apps.errors.network",
  slow: "apps.errors.slow",
  "too-large": "apps.errors.tooLarge",
  "other-app": "apps.errors.otherApp",
  rollback: "apps.errors.rollback",
  // Install's clash with a version you have: Ghostly kept yours.
  equivocation: "apps.errors.equivocation",
  // A card's link holding another build under the number it named: nothing is installed, so nothing was kept.
  "other-copy": "apps.errors.otherCopy",
  expired: "apps.errors.expired",
  revoked: "apps.errors.revoked",
  removed: "apps.errors.removed",
  "not-listed": "apps.errors.notListed",
  unlisted: "apps.errors.unlistedVersion",
  "permissions-changed": "apps.errors.permissionsChanged",
  // Install would end a store's hold on the app's updates its screen did not name (the app pinned since, another tab).
  "store-changed": "apps.errors.storeChanged",
  "store-key": "apps.errors.storeKey",
  "bad-signature": "apps.errors.notSigned",
  "signature-key": "apps.errors.notSigned",
  "bad-signature-statement": "apps.errors.notSigned",
  "needs-files": "apps.errors.needsFiles",
  // Get its files found no link holding the installed version (AppInstallDialog.tsx): nothing was fetched.
  "files-not-found": "apps.errors.filesNotFound",
  // Its stored files are not what was installed: the engine dropped them, and Get its files fetches them again.
  damaged: "apps.errors.damaged",
  // Uninstalled meanwhile (another tab, the Apps page) while its Open or a read waited: nothing was refused.
  "not-installed": "apps.errors.notInstalled",
  storage: "apps.errors.storage",
  // A store removed meanwhile (another tab): its block reads the list again (Apps.tsx), and goes.
  "no-store": "apps.errors.noStore",
  // A built-in app whose copy in this client did not load as that app: nothing was refused, a reload brings this
  // build's file. Offline, the host not reached or its answer come as their own (engine/apps.ts `bundled`).
  "not-carried": "apps.errors.notCarried",
  // A built-in app installed or removed meanwhile (another tab): nothing was refused either.
  "not-offered": "apps.errors.notOffered",
};

/**
 * A store's list held older or too large: said of the store's list, not of an app's version. One dated further ahead
 * than this device's clock allows names the clock, the one thing the person can fix.
 */
const STORE_KEYS: Record<string, TranslationKey> = {
  rollback: "apps.store.rollback",
  "too-large": "apps.store.tooLarge",
  "expires-too-far": "apps.store.clockLate",
};

/**
 * A waiting update's Update refused, said of the update: on the installed app's screen there is no link, and the app
 * itself keeps its files and runs. The engine drops the update (its Update goes); the next check looks again.
 */
const UPDATE_KEYS: Record<string, TranslationKey> = {
  unlisted: "apps.errors.updateUnlisted",
  "needs-files": "apps.errors.updateFilesGone",
  // Installed or dropped meanwhile (another tab, a check): nothing was refused, the screen shows what is installed now.
  "no-update": "apps.errors.updateGone",
  // The update's own version revoked or taken down since the check found it (a revocation or a store's takedown by its
  // digest): said of the update. "This version" and "this app" under the installed version's header said that one
  // stopped, which runs; one stopped too says so in its own line.
  revoked: "apps.errors.updateRevoked",
  removed: "apps.errors.updateRemoved",
};

/** The longer story behind an ⓘ beside an error's line, for the errors that have one. */
const INFO: Record<string, TranslationKey> = {
  storage: "apps.errors.storageInfo",
};

/** The code of an apps error, or null. */
export function appErrorCode(error: unknown): string | null {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /^([a-z][a-z-]*): /.exec(text)?.[1] ?? null;
}

/** At most this many characters of a refusal's own words behind an ⓘ. */
const REFUSED_INFO_MAX = 200;

/** A refusal's words for an ⓘ: control and direction characters as spaces, cut to `REFUSED_INFO_MAX` with an ellipsis. */
function refusedInfo(words: string): string {
  // eslint-disable-next-line no-control-regex
  const line = words.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
  return line.length > REFUSED_INFO_MAX ? `${line.slice(0, REFUSED_INFO_MAX - 1)}…` : line;
}

/** An error as a dialog shows it: its line, and the ⓘ's text when it has one. */
export interface AppErrorView { text: string; info?: string }

export function appErrorView(error: unknown, t: Translate): AppErrorView {
  const code = appErrorCode(error);
  const info = code ? INFO[code] : undefined;
  // A refusal the app has no words for: what was refused (a bound, a hash, the format) is behind the ⓘ, as it came,
  // on one line and bounded: it is shown inside Ghostly's own box.
  const refused = code && !KEYS[code] ? refusedInfo((error instanceof Error ? error.message : String(error)).slice(code.length + 2)) : undefined;
  return { text: appErrorText(error, t), ...(info ? { info: t(info) } : refused ? { info: refused } : {}) };
}

/** An error of a waiting update's Update (`appUpdateAccept`), as the installed app's screen says it. */
export function appUpdateErrorView(error: unknown, t: Translate): AppErrorView {
  const code = appErrorCode(error);
  return code && UPDATE_KEYS[code] ? { text: t(UPDATE_KEYS[code]) } : appErrorView(error, t);
}

/**
 * An error of reading or adding a store (Add): a store refused (not JSON, a bad field, a bad signature) says the link holds
 * no valid store, its refusal as it came behind the ⓘ, rather than an app Ghostly won't install. An older or too large
 * list is said of the store.
 */
export function appStoreErrorView(error: unknown, t: Translate): AppErrorView {
  const code = appErrorCode(error);
  if (code && STORE_KEYS[code]) return { text: t(STORE_KEYS[code]) };
  if (!code || (KEYS[code] && KEYS[code] !== "apps.errors.notSigned")) return appErrorView(error, t);
  return { text: t("apps.errors.notStore"), info: error instanceof Error ? error.message : String(error) };
}

/**
 * Why a store's last read failed, as its block on the Apps page says it: the store signed two lists under one number
 * (kept marked until a newer list comes), else the read's code in the words of an error of reading it.
 */
export function appStoreProblemText(store: Pick<AppStoreSummary, "problem" | "problemStatus" | "equivocation">, t: Translate): string | null {
  if (store.equivocation) return t("apps.store.equivocation", { date: date(Math.floor(store.equivocation.at / 1000), t.language) });
  if (!store.problem) return null;
  // As the engine's fetch error says it: `status: The host answered 503`.
  return appStoreErrorView(new Error(`${store.problem}: ${store.problemStatus !== undefined ? `The host answered ${store.problemStatus}` : ""}`), t).text;
}

/** The HTTP status of a `status` error (`status: The host answered 503`), else 0. */
function hostStatus(error: unknown): number {
  return appErrorCode(error) === "status" ? Number(/\b(\d{3})\b/.exec(error instanceof Error ? error.message : String(error))?.[1]) : 0;
}

/** The host's own trouble, not a wrong link: an outage (5xx), a rate limit (429), or its own timeout (408). */
const hostTrouble = (status: number) => status >= 500 || status === 429 || status === 408;

/**
 * A read that found nothing at the link: the host answered 404, or the file there is no bundle (`magic`). Add reads such
 * a link as a store; any other refusal (too large, not signed, too slow, the host's own trouble) is the app's own.
 */
export function appNothingThere(error: unknown): boolean {
  const code = appErrorCode(error);
  return code === "magic" || hostStatus(error) === 404;
}

/**
 * A read that trying again may change: the host's own trouble (an outage, a rate limit), offline, the host not
 * reached, too slow. A wrong link, a refused bundle, a revoked or removed version stay as they are.
 */
export function appErrorRetryable(error: unknown): boolean {
  const code = appErrorCode(error);
  return code === "offline" || code === "network" || code === "slow" || hostTrouble(hostStatus(error));
}

export function appErrorText(error: unknown, t: Translate): string {
  // An Open the profile's lock overtook (open.ts): nothing failed, it opens again once unlocked.
  if ((error instanceof Error ? error.message : error) === LOCKED) return t("apps.errors.locked");
  // One opened alone with a call on screen (webOpener.ts): it would cover the call; nothing failed.
  if ((error instanceof Error ? error.message : error) === CALL_ON) return t("apps.errors.callOn");
  const code = appErrorCode(error);
  // The host's own trouble (an outage, a rate limit) is not a wrong link: trying again later may work.
  const status = hostStatus(error);
  if (hostTrouble(status)) return t("apps.errors.hostProblem", { status });
  const key = code ? KEYS[code] : undefined;
  if (key) return t(key);
  // A refusal of the bundle or the index (a bound, a hash, the format): said in a few words, its reason in the ⓘ
  // (appErrorView); any other error as a notice says it (lib/problemText.ts), never the engine's English.
  return code ? t("apps.errors.refused") : problemLine(error, t);
}
