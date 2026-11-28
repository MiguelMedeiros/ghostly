import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { setBrowserHost } from "@ghostly/browser/host";
import { browserPlatformHost } from "@ghostly/browser/platform/adapter";
import { startSessionSync } from "@ghostly/browser/platform/sync";
import { Root } from "../../ui/src/Root";
import { PeerLockUnavailable, becomeThePeer, untilAskedFor } from "@ghostly/browser/inPageHost";
import { webHost } from "./host";
import { gateSounds } from "./sounds";
import { openDeviceGate } from "@ghostly/browser/devices/gate";
import { setHandoffProfileHost } from "@ghostly/browser/devices/handoffHost";
import { handoffProfileHost, recoverHandoffPointer } from "../../ui/src/lib/handoffProfile";
import { openProfile } from "../../ui/src/lib/profileStart";
import { restartWhenRestored } from "../../ui/src/lib/restoredPage";
import { loadSettings } from "../../ui/src/lib/settings";
import { bootDetails, browserTraits, lockdownLikely, missingEssentials, type Essential } from "../../ui/src/lib/bootCheck";
import { UnsupportedBrowser } from "../../ui/src/components/UnsupportedBrowser";
import { OtherTab, type OtherTabState } from "../../ui/src/components/OtherTab";
import { dropLinks, forwardLink, linkInAddress, openInTurn, takeLinks } from "../../ui/src/lib/otherTabLink";
import { followSettingsWhileWaiting } from "../../ui/src/lib/otherTabSettings";
import { loadLocale, translatorFor } from "../../ui/src/locales";
import { countInstallVisit, watchInstallPrompt } from "../../ui/src/lib/installPrompt";
import { setPushPlatform } from "../../ui/src/lib/wakePush";
import { APPS_ENABLED } from "@ghostly/browser/shared/features";
import { servicesPlatform } from "../../ui/src/lib/platform";
import { registerPlatformHost } from "../../ui/src/lib/platformHost";
import { setAppOpener, setLinkedFiles, takedownText } from "../../ui/src/lib/apps/open";
import { appErrorText } from "../../ui/src/lib/apps/errors";
import { idbPickStore, linkedFilesDatabase, pickSheetText, webLinkedFiles } from "../../ui/src/lib/apps/webFiles";
import { webOpener } from "../../ui/src/lib/apps/webOpener";
import { profileDatabase } from "../../ui/src/lib/profileData";
import { activeProfileId } from "../../ui/src/lib/profiles";
import { nameInChat } from "../../ui/src/lib/apps/nameInChat";
import { closeOnlineWakeNotices, closeWakeNotices, currentPush, pushSupported, subscribePush, syncWakeTable, syncWakeText, unsubscribePush } from "./pwa/push";
import { SHARE_FORWARD_AFTER_MS, askForShare, followNewVersion, handShareOver, listenForShares, listenForTaps, openedForShare, registerServiceWorker } from "./pwa/serviceWorker";

// A build for the e2e suite runs mini-apps through the real runner and broker before the app has a screen for them.
if (import.meta.env.VITE_APPS_TEST === "1") void import("../../ui/src/lib/apps/testHook").then((hook) => hook.installAppsTestHook());

// The same UI and the same peer as the extension; only the host differs.
const root = createRoot(document.getElementById("root")!);

// The installable web app (apps/web/src/sw): the offer to install can come before anything renders, and the worker
// is registered in every tab, including one that waits for another below.
watchInstallPrompt();
registerServiceWorker();
/** Whether this tab holds its profile's peer: until then it waits behind another tab, or is still starting. */
let isPeer = false;
// A wake-up notification tapped: heard in every tab, so the push worker can tell one that waits from the one to open it in.
listenForTaps(() => isPeer);
// Another tab took a new version: this one reloads into it rather than run the build whose files its worker deleted.
const mayStart = followNewVersion();
// Wake-up push (WISP 401 § Wake-up push): this app can be woken while closed; Settings shows the switch.
setPushPlatform({ supported: pushSupported, subscribe: subscribePush, current: currentPush, unsubscribe: unsubscribePush, syncTable: syncWakeTable, syncText: syncWakeText, closeNotices: closeWakeNotices, closeOnlineNotices: closeOnlineWakeNotices });
// GNOME Web and other WebKitGTK browsers before 2.52 keep the sounds' output running: waking it froze the page.
gateSounds();

// Read once, as the page opened and before anything is awaited: a link that reaches it later (while it starts, or
// waits behind another tab) takes the address, the share is still this page's.
const sharing = openedForShare();

// The chosen local profile (WISP 04): its own chats, database, settings and single-peer lock. The
// default profile keeps the original names, so nothing existing moves. A profile a handoff moved whose pointer was lost
// is pointed at its state again before anything opens storage. Its language is on <html> before the first paint (the
// I18nProvider keeps it in step from then on).
const profile = await openProfile(recoverHandoffPointer);
// Its words too: only English is in the entry, every other language is loaded when a profile reads in it. The boot
// guard (public/boot-guard.js) already asked for this one beside the entry's files (localePreload.ts), so on a first
// visit this takes it from there rather than starting one more round trip now.
await loadLocale(loadSettings().language);

/** The profile's language, for what the entry draws before the app (and its providers) can. */
function profileTranslator() {
  return translatorFor(loadSettings().language);
}

/**
 * "Ghostly can't run in this browser", in the profile's language, instead of the app: said rather than a blank page
 * or an app that never connects, and that Lockdown Mode is the likely reason when what is missing matches it. Nothing else starts; the returned promise never settles, so the module stops here.
 */
function cannotRun(missing: Essential[], error?: unknown): Promise<never> {
  const t = profileTranslator();
  root.render(<UnsupportedBrowser missing={missing} details={bootDetails(missing, error)} lockdown={lockdownLikely(missing, browserTraits())} t={t} />);
  return new Promise<never>(() => {});
}

// What the app cannot run without (storage, IndexedDB, Web Crypto, Web Locks), before anything touches it.
const missing = await missingEssentials();
if (missing.length) await cannotRun(missing);

const peerLock = profile ? `ghostly-peer-${profile}` : "ghostly-peer";
/** What stops handing links on, once this tab holds the lock; it returns the links no tab answered yet, oldest first. */
let stopLink = (): string[] => [];
await becomeThePeer(peerLock, () => {
  let shown: OtherTabState = "plain";
  const draw = (state: OtherTabState) => {
    shown = state;
    root.render(<OtherTab state={state} t={profileTranslator()} />);
  };
  // The open tab's change of language or theme: this screen takes it while it waits.
  const stopFollowing = followSettingsWhileWaiting(() => draw(shown));
  // Opened for a share while the app runs in another tab: that tab gets it (after a wait, or as this tab goes), and
  // this one says it went only once the worker handed it over. Once the lock is this tab's, it asks for it itself.
  if (sharing) handShareOver(() => isPeer, draw, sharing);
  // Opened for a link (an invite, a group's, a device code's): that tab opens it, with the same wait. It leaves this
  // address (and so the tab's history) as it arrives, and is kept only here until that tab answers: taken there, this
  // tab opens nothing twice if it takes over later; unanswered by then, this tab opens it itself. A tab on standby
  // opens none: it refuses it, kept for no one.
  const pending = new Map<() => void, string>();
  const handOn = (link: string) => {
    history.replaceState(history.state, "", `${window.location.pathname}${window.location.search}#/`);
    const answered = (state: OtherTabState) => { pending.delete(stop); draw(state); };
    const stop = forwardLink(peerLock, link, () => answered("linkTaken"), SHARE_FORWARD_AFTER_MS, () => answered("plain"));
    pending.set(stop, link);
  };
  // A tab opened for a share has one there only if it came while this tab asked for the lock: handed on all the same.
  const link = linkInAddress(window.location.hash);
  if (link) handOn(link);
  // One that reaches this tab while it waits (the installed app sends a link to the window used last, or it is typed
  // into the address bar, or Back returns to one) goes the same way, rather than stay in the address and history.
  const arrived = () => {
    const next = linkInAddress(window.location.hash);
    if (!next) return;
    handOn(next);
    if (!sharing) draw("link");
  };
  addEventListener("hashchange", arrived);
  stopLink = () => {
    removeEventListener("hashchange", arrived);
    stopFollowing();
    for (const stop of pending.keys()) stop();
    return [...pending.values()];
  };
  draw(sharing ? "sharing" : link ? "link" : "plain");
  // The lock is there but the browser refuses it: the same screen as a browser without it.
}).catch((error: unknown) => (error instanceof PeerLockUnavailable ? cannotRun(["locks"], error) : Promise.reject(error)));
// A tab that waited while another took a new version reloads into it instead, once that tab asked for the lock again.
await mayStart(() => untilAskedFor(peerLock));

isPeer = true;
// Links no tab answered while this one waited are this tab's to open, unless another page is there now: the first back
// in the address, each later one once the app took the one before (`openInTurn`).
const unansweredLinks = stopLink();
const [unanswered, ...laterLinks] = window.location.hash.replace(/^#\/?/, "") === "" ? unansweredLinks : [];
if (unanswered) {
  history.replaceState(history.state, "", `${window.location.pathname}${window.location.search}#${unanswered}`);
}
/** A link this tab opens while it is the app: as if its address had changed to it, for the intakes to take. */
const openLink = (route: string) => { window.location.hash = route; };
// This tab is the app: a visit, once per tab (its reloads are the same one), for the install hint.
countInstallVisit();
// The device state, before anything of the profile starts (WISP 06 § The gate): one small local read. A profile that
// never enrolled a device is `single` and goes on exactly as before. On a device that is not the active one nothing
// below touches the profile: no session sync, no share taken in, and the host starts device-link-only mode.
const gate = await openDeviceGate();
// What a handoff reads and writes of a profile's storage (WISP 06 § The handoff), before the host starts the engine.
setHandoffProfileHost(handoffProfileHost(webHost.version, "web"));
setBrowserHost(webHost);
registerPlatformHost(browserPlatformHost);
if (gate.full) {
  startSessionSync();
  // Shares for this tab: the one it opened for, and any another tab forwards while this one is the app.
  listenForShares(peerLock);
  askForShare(sharing);
  // Links another tab of this profile opened: here, as if this tab's address had changed to them.
  takeLinks(peerLock, openLink);
} else {
  // On standby nothing takes them: a tab waiting with one drops it rather than keep it in its address.
  dropLinks(peerLock);
}
addEventListener("pagehide", () => webHost.announceDeparture());
// Shown again after that (Back, out of the back/forward cache), the page has no peer: it starts over.
restartWhenRestored();
// Mini-apps (WISP 1200) open in this server's runner, once the feature is on (or in the e2e suite's build).
if (gate.full && (APPS_ENABLED || import.meta.env.VITE_APPS_TEST === "1")) {
  // Files the person picks for an app granted `files`: the client's own sheet; where the browser can keep a picked
  // folder (Chromium), it is kept in the profile's own database, which goes with it. An uninstalled app's go with it.
  const linkedFiles = webLinkedFiles({ text: () => pickSheetText(profileTranslator()), store: idbPickStore(() => linkedFilesDatabase(profileDatabase(activeProfileId()))) });
  setLinkedFiles(linkedFiles);
  setAppOpener(webOpener({
    apps: () => servicesPlatform?.apps,
    nameIn: nameInChat,
    closeLabel: () => profileTranslator()("common.close"),
    stoppedLabel: (title, takedown) => takedownText(title, takedown, profileTranslator()),
    openAgainLabel: () => profileTranslator()("apps.view.openAgain"),
    errorText: (error) => appErrorText(error, profileTranslator()),
    // Files the person picks for an app granted `files`: the client's own sheet, links for this page's life.
    linkedFiles,
  }));
}

root.render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
// The later links no tab answered: the same way, once the app took the first (on standby none opens, as above).
if (gate.full) openInTurn(laterLinks, openLink);
