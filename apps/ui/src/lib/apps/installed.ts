import { useEffect, useSyncExternalStore } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { appCardId, appCardUrl, statusCardText, type AppCard } from "@ghostly/core";
import { dropAppIconsExcept } from "./icons";
import { kept } from "./kept";
import { appsRunning, openApp, readingApps, runningDigest, stopTakenDown, type OpenAppOptions } from "./open";

/*
 * The apps installed in this profile, as the engine lists them (`appList`, no request), shared by every screen that
 * shows them: the Apps page, the composer's Apps, the app cards in chats ("Play" once installed). Read when the first
 * of them shows, and again after anything here changes them (install, update, uninstall) or the update check ran.
 */

let apps: readonly InstalledAppView[] | null = null;
/** The built-in apps this profile is offered (`appBuiltIns`): read with the installed ones, each time. */
let offers: readonly BuiltInAppOffer[] = [];
let loading: Promise<void> | null = null;
/** Why the last read failed (storage: a private window, a full disk), or null: the list is then no proof of none. */
let failed: unknown = null;
const listeners = new Set<() => void>();
const tell = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

// After any update check (the engine's scheduled one included), once a screen has read the list or an app runs: a
// version found removed or revoked shows as stopped, and a running one is stopped (`stopTakenDown`). The engine says
// the same after an uninstall, to every page: the app's frames stop wherever they run. A first read still on its way
// may have started before the check ended: it is read again too.
engine.onAppsChecked(() => { if (apps !== null || loading || appsRunning()) { told++; void refreshInstalledApps(); } });

/** How many reads were asked: of two on their way at once, the one asked last is what shows. */
let asked = 0;
/** How many reads the engine's tell asked (`refreshInstalledAppsAfter`). */
let told = 0;

/**
 * How many times the engine's tell had the list read: one that moved while work ran says the engine told the pages of
 * it, so what that work changed is being read already (the Apps page's stores, after a store's Add, Refresh, Remove).
 */
export const appsTold = (): number => told;

/** An app is the same app from one read to the next by its ref. */
const byRef = (app: { ref: string }) => app.ref;
/**
 * What of an installed app is compared from one read to the next: all but its `checkedAt`. An update check that found
 * nothing new still stamps it, and nothing here reads it, so the object held keeps its older stamp.
 */
const withoutStamp = <T extends object>(app: T) => ({ ...app, checkedAt: undefined });

/** Reads the list again. */
export function refreshInstalledApps(): Promise<void> {
  // An engine from before built-in apps (the extension's, another tab's) has no `appBuiltIns`: none offered.
  const builtIns = engine.call("appBuiltIns").catch((): BuiltInAppOffer[] => []);
  const mine = ++asked;
  const at = readingApps();
  // One that a later read overtook waits for that one, so what is awaited is the list as it is now.
  const read: Promise<void> = engine.call("appList").then(async (list) => {
    const offered = await builtIns;
    if (mine !== asked) return loading ?? undefined;
    offers = kept(offers, offered, byRef, withoutStamp); apps = kept(apps, list, byRef, withoutStamp); failed = null; tell(); stopTakenDown(list, at);
    dropAppIconsExcept(list.map((a) => a.ref));
  }, (e: unknown) => { if (mine !== asked) return loading ?? undefined; apps ??= []; failed = e; tell(); }).finally(() => { if (loading === read) loading = null; });
  loading = read;
  return read;
}

/**
 * Runs `work` (an install, an uninstall, an update, files fetched again) and resolves with what it gave once the list is
 * read after it, read once:
 * the engine tells every page when it made such a change, before it answers, and the read that tell asked is the one
 * awaited, not a second whole list (every installed app, its files looked for). Work the engine tells nothing of reads
 * the list itself. `alsoRefused`: work that failed reads it too (a refused Update may have dropped it), once as well:
 * the engine tells of a refusal too, before it answers.
 */
export async function refreshInstalledAppsAfter<T>(work: () => Promise<T>, alsoRefused = false): Promise<T> {
  const before = told;
  let done: T;
  try {
    done = await work();
  } catch (e) {
    if (alsoRefused && told === before) void refreshInstalledApps();
    throw e;
  }
  await readInstalledAppsSince(before);
  return done;
}

/** How many reads the engine's tell asked so far: what `readInstalledAppsSince` is given before work it may tell of. */
export function installedAppsTold(): number {
  return told;
}

/**
 * The list read after work begun when `installedAppsTold` was `since` (an Open, which fetches an app's missing files):
 * the read the engine's tell asked meanwhile, else a read of its own. Not a second whole list once the engine told.
 */
export function readInstalledAppsSince(since: number): Promise<void> {
  return told !== since ? loading ?? Promise.resolve() : refreshInstalledApps();
}

/** For tests: forget what was read. */
export function forgetInstalledApps(): void {
  apps = null;
  offers = [];
  loading = null;
  failed = null;
  asked++;
  unsent.clear();
}

/** Why the last read of the installed apps failed, or null when it did not: the Apps page says it, not "No apps yet." */
export function useInstalledAppsFailure(enabled: boolean): unknown {
  const snapshot = () => (enabled ? failed : null);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * The installed apps, or null until read. `enabled` false (Apps not shown here): nothing is asked of the engine, and the
 * list read again draws nothing: every message and chat row calls this, and only the ones with an app card show the list.
 */
export function useInstalledApps(enabled: boolean): readonly InstalledAppView[] | null {
  const snapshot = () => (enabled ? apps : null);
  const list = useSyncExternalStore(subscribe, snapshot, snapshot);
  useFirstRead(enabled);
  return list;
}

/**
 * Reads the list when the first screen that shows it does, and again when one shows after a read that failed: storage
 * that failed once (a full disk freed since) was otherwise never asked again until an update check or Try again.
 */
function useFirstRead(enabled: boolean): void {
  useEffect(() => { if (enabled && (apps === null || failed != null) && !loading) void refreshInstalledApps(); }, [enabled]);
}

/**
 * The apps that come with Ghostly and are neither installed nor removed here (WISP 1200 § Built-in apps): shown with the
 * installed ones, opened through the install screen. Empty until the installed apps are read.
 */
export function useBuiltInApps(enabled: boolean): readonly BuiltInAppOffer[] {
  const installed = useInstalledApps(enabled);
  const list = useSyncExternalStore(subscribe, () => offers, () => offers);
  return enabled && installed !== null ? list : NONE;
}
const NONE: readonly BuiltInAppOffer[] = [];

/**
 * The app installed here under `ref`, if any: the one an app card with that ref opens (WISP 405 § An app). The card and
 * its row both name it from here, so what is read out is what is shown. No `ref` (not an app card): nothing is asked.
 * Another app's change draws no card of this one again.
 */
export function useInstalledApp(ref: string | undefined): InstalledAppView | undefined {
  const snapshot = () => (ref === undefined ? undefined : apps?.find((a) => a.ref === ref));
  const app = useSyncExternalStore(subscribe, snapshot, snapshot);
  useFirstRead(ref !== undefined);
  return app;
}

/**
 * A version found revoked or removed (WISP 1200 § Takedowns): every screen that shows the installed app (the Apps page,
 * the composer's Apps, an app card in a chat) says "Stopped" and offers no plain Open.
 */
export function appStopped(app: InstalledAppView): boolean {
  return app.run.status === "revoked" || app.run.status === "removed";
}

/** The installed apps as last read (null until a screen read them): for a line, not a hook. */
export function installedApps(): readonly InstalledAppView[] | null {
  return apps;
}

/**
 * The app card a person's app sends when they open (or share) an installed app in a 1:1 chat (WISP 405 § An app):
 * made from the app it installed and checked, never filled in by the person. Its `url` is where the installed version
 * came from, so a contact fetches the same bytes, never with its query or fragment (`appCardUrl`): an app installed
 * from a private file's link before such links were refused keeps its read token there.
 */
export function appCardFor(app: InstalledAppView, opened: boolean): AppCard {
  const url = appCardUrl(app.from);
  return {
    kind: "app", id: appCardId(app.ref), ref: app.ref, digest: app.digest, sequence: app.sequence, title: app.title,
    ...(app.version.length <= 32 && { version: app.version }), ...(url && { url }), ...(opened && { opened: true as const }),
  };
}

/** Sends the card, with its text as the fallback an older app shows (a link to the bundle). */
export async function sendAppCard(linkId: string, app: InstalledAppView, opened: boolean): Promise<string | null> {
  const card = appCardFor(app, opened);
  const result = await engine.call("sendMessage", { linkId, text: statusCardText(card), card, timestamp: Date.now() });
  return result.error;
}

/** The "opened" cards that did not go out, by chat and app: the same app shown again there sends it then. */
const unsent = new Set<string>();

/**
 * Tells the contact that `app` opened in `linkId` with the "opened" card, after `openApp` resolved `shown`: one already
 * running there, shown again, sends none, unless its card failed when it opened. One a newer open there overtook
 * (`superseded`) started nothing and sends none: its failed card waits for it to run there. Resolves the send's error, if any.
 */
export async function sendOpenedCard(linkId: string, app: InstalledAppView, shown: "shown" | "superseded" | void): Promise<string | null> {
  const key = `${linkId}\n${app.ref}`;
  if (shown === "superseded" || (shown === "shown" && !unsent.has(key))) return null;
  const failed = await sendAppCard(linkId, await openedVersion(app, linkId), true);
  if (failed) unsent.add(key); else unsent.delete(key);
  return failed;
}

/**
 * The version of `app` that opened in `linkId`, as last read: `app` is what the row showed when Open was pressed, and the
 * update check may have installed a newer one by itself since (the Apps page's chat picker left up, an open on its way).
 * Its card named the old version then, and a contact's Join of a link pinned to a commit installed that one. The version
 * running there (the digest its opener registered) when one does, else the one installed now; read again once when the
 * list held is behind what runs.
 */
async function openedVersion(app: InstalledAppView, linkId: string): Promise<InstalledAppView> {
  const ran = runningDigest(app.ref, linkId);
  const find = () => apps?.find((a) => a.ref === app.ref && (ran === undefined || a.digest === ran));
  await loading;
  let now = find();
  if (!now && ran !== undefined && ran !== app.digest) { await refreshInstalledApps(); now = find(); }
  return now ?? app;
}

/**
 * Opens `app` in the 1:1 chat `linkId` and tells the contact with the "opened" card: the chat's + → Apps, and the
 * Apps page's chat picker for an app that runs in a chat. Opened first: an app that cannot start there sends no card,
 * and one already running there, shown again, sends none either (unless its card failed: `sendOpenedCard`).
 */
export async function openAppInChat(app: InstalledAppView, linkId: string, options?: OpenAppOptions): Promise<void> {
  const failed = await sendOpenedCard(linkId, app, await openApp(app.ref, linkId, options));
  if (failed) throw new Error(failed);
}
