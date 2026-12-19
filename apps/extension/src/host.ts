import type { BrowserHost } from "@ghostly/browser/host";
import { engine } from "@ghostly/browser/platform/engine";
import { MAX_SERVICES, viewerTag } from "@ghostly/core";
import { uiPortName, type RuntimeMessage, type ViewerPage } from "./messages";
import { extensionUpdates } from "./updates";
import { extensionOidc } from "./oidc";
import { extensionAtproto } from "./atproto";
import { signInWindowOpen } from "./webAuthWindow";
import { loadSettings } from "../../ui/src/lib/settings";
import { languageTag, textDirection } from "../../ui/src/lib/documentLanguage";
import { translatorFor } from "../../ui/src/locales";
import { activeNamespace, markEngineRestart, pageNamespace, pageProfileIsCurrent, startAsProfileInUse } from "./profile";
import { otherPageUnlocked, setServiceWindowsCloser } from "../../ui/src/lib/serviceWindows";
import { allowLocalAccess, forgetLocalAccess, localAccessPatterns, releaseUnusedLocalAccess, withLocalAccess } from "./localAccess";
import { localOriginAllowed } from "./localAllowList";
import { activeProfileId } from "../../ui/src/lib/profiles";
import { openedServices, type Opened } from "../../ui/src/lib/openedServices";
import { parseViewerUrl, viewerUrl } from "./shared/viewer";

/** A contact's app this device opened in a viewer tab, by what names its origin (`https://<service>.<peer>.<tag>.invalid`). */
interface OpenedViewer extends Opened { service: string; peer: string }
const openedViewers = openedServices<OpenedViewer>(
  (o) => {
    if (typeof o.service !== "string" || typeof o.peer !== "string") return false;
    const parsed = parseViewerUrl(viewerUrl(o.peer, o.service, o.tag as string));
    return parsed?.serviceId === o.service && parsed.peerPubKeyZ32 === o.peer && parsed.tag === o.tag;
  },
  (a, b) => a.service === b.service && a.peer === b.peer && a.tag === b.tag,
);

/**
 * Every app each chat and group member lists, noted as the list comes (`peerServices`): an app opened before the opened-apps list was
 * kept is on no list, and Delete chat, Clear all data and Delete profile no longer know the chat's apps by then.
 * Clearing an origin no app ever opened clears nothing. Each one once per page: the list comes with every state. All
 * of a state's together: one at a time, a page's first state would read the whole list once per app. Only web apps
 * (`http`), the only ones a viewer tab opens, and no more for a chat than one list holds (`MAX_SERVICES`): a contact
 * may list new apps at any time, and each entry is one origin Delete chat has Chrome clear.
 */
const listedNoted = new Set<string>();
engine.subscribe(() => {
  const state = engine.state;
  // A page left behind by a switch in another tab may still hold the other profile's chats.
  if (!state?.links || !pageProfileIsCurrent()) return;
  // A group member's apps open from their chat in the group (`linkByPeer`) as a contact's do.
  const links = [...state.links, ...(state.edges ?? [])];
  const profile = activeProfileId();
  const listed: OpenedViewer[] = [];
  for (const link of links) {
    if (!link.peerServices?.length) continue;
    // Keyed by the chat's own key, not its tag: the tag is a hash, and every state lists every chat's apps again.
    let tag: string | undefined;
    for (const { id: service, type } of link.peerServices) {
      if (type !== "http") continue;
      const key = `${profile} ${link.myPubKeyZ32} ${service} ${link.peerPubKeyZ32}`;
      if (listedNoted.has(key)) continue;
      listedNoted.add(key);
      tag ??= viewerTag(link.myPubKeyZ32);
      listed.push({ profile, tag, service, peer: link.peerPubKeyZ32 });
    }
  }
  if (listed.length) openedViewers.noteUpTo(MAX_SERVICES, ...listed);
});

/**
 * The apps of the profile's chats and groups no longer here, gone while no page saw them go (the peer runs with every
 * page closed, or one closed in between): their tabs close and their origins are cleared once the peer has loaded every
 * chat (`transfersRestored`), as the web app's `forgetServicesOfChatsGone` does at its start.
 */
const stopSweep = engine.subscribe(() => {
  const state = engine.state;
  if (!state?.transfersRestored || !pageProfileIsCurrent()) return;
  stopSweep();
  const tags = new Set([...state.links, ...(state.edges ?? [])].map((link) => viewerTag(link.myPubKeyZ32)));
  for (const tag of openedViewers.gone(activeProfileId(), tags)) void extensionHost.forgetServices?.({ tag }).catch(() => {});
});

// A contact's app tabs close when the profile locks, as Desktop's windows do: the worker serves them, page or not. A
// tab that locks alone (it started locked, or its own time away was up) leaves them to another tab still unlocked:
// that one may have opened them, and is in use.
setServiceWindowsCloser((why) => void (async () => {
  if (why === "page" && (await otherPageUnlocked())) return;
  await chrome.runtime.sendMessage({ target: "background", type: "close-services" } satisfies RuntimeMessage);
})().catch(() => {}));

/** The viewer tab's error page in the profile's language, as it is now, and the app's name as the chat lists it. */
export function viewerPage(app?: string): ViewerPage {
  const { language } = loadSettings();
  const t = translatorFor(language);
  return { lang: languageTag(language), dir: textDirection(language), unreachable: t("services.window.unreachable"), failed: t("services.window.failed"), upload: t("services.window.upload"), ...(app ? { app } : {}) };
}

/** Ghostly Browser: the peer lives in the offscreen document, reached through extension messaging. */
export const extensionHost: BrowserHost = {
  version: chrome.runtime.getManifest().version,
  features: { shareLocalServices: true, openServices: true, profiles: true },
  updates: extensionUpdates,
  oidc: extensionOidc,
  atproto: extensionAtproto,
  signInWindowOpen,

  async connect(onMessage, onDisconnect, since) {
    // Another tab switched profiles since this page started: it starts again as that one (ui/main.tsx)
    // rather than show one profile's pages over the other's peer.
    if (!pageProfileIsCurrent()) {
      startAsProfileInUse();
      throw new Error("Switching profiles…");
    }
    const ready = await chrome.runtime.sendMessage({ target: "background", type: "ensure-engine" } satisfies RuntimeMessage);
    if (!ready?.ok) throw new Error(ready?.error ?? "The Ghostly peer is unavailable. Reopen the extension to retry.");
    // Another switch may have come while the peer started: this page's profile is no longer the one it runs.
    if (!pageProfileIsCurrent()) {
      startAsProfileInUse();
      throw new Error("Switching profiles…");
    }
    // With the mark the extension's pages last mirrored: the peer sends no chat unchanged since.
    const port = chrome.runtime.connect({ name: uiPortName(since) });
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      onDisconnect();
    });
    return { send: (request) => port.postMessage(request) };
  },

  async restartEngine() {
    // Another tab switched while this page cleared its profile: the peer that runs now is the other profile's, just
    // started, and this page starts again as that profile once its clear is over (`finishBeforeSwitching`).
    if (!pageProfileIsCurrent()) return;
    const reply = await chrome.runtime.sendMessage({ target: "background", type: "restart-engine" } satisfies RuntimeMessage);
    if (!reply?.ok) throw new Error(reply?.error ?? "The Ghostly peer did not start again. Reopen the extension to retry.");
    // Every other tab of the extension is on the new peer now, still showing what the old one told it.
    markEngineRestart();
  },

  // Chrome's own prompt, and only from a user gesture: it comes first. The exact address goes on this page's profile's
  // list, the only addresses its peer reaches (localAllowList.ts): never on the one another tab switched to meanwhile.
  // A loopback name is asked with the other two, in one prompt: the app may redirect to itself on another (localAccess.ts).
  async requestLocalAccess(originPattern, origin) {
    const granted = await chrome.permissions.request({ origins: localAccessPatterns(originPattern) });
    if (granted) await allowLocalAccess(pageNamespace(), origin);
    return granted;
  },
  localAccessAllowed: (origin) => localOriginAllowed(pageNamespace(), origin),
  // The share's address and app are added under the lock the give-back and the prune hold, so none runs in the middle of another.
  withLocalAccess,
  // Given back once no app of any profile is at that host, on any port (localAccess.ts).
  forgetLocalAccess,
  releaseUnusedLocalAccess,

  async openPaymentLink(uri) {
    const reply = await chrome.runtime.sendMessage({ target: "background", type: "open-payment-link", uri } satisfies RuntimeMessage);
    if (!reply?.ok) throw new Error(reply?.error ?? "Could not open a wallet");
  },

  async openService(peerPubKeyZ32, serviceId, tag, relayOnly) {
    // A page of the profile before a switch: the peer runs the other one now, which must not serve this one's app.
    if (!pageProfileIsCurrent()) {
      startAsProfileInUse();
      throw new Error("Switching profiles…");
    }
    // Noted first: what the app keeps on its origin goes with the chat, its data or its profile (`forgetServices`).
    openedViewers.note({ profile: activeProfileId(), tag, service: serviceId, peer: peerPubKeyZ32 });
    const reply = await chrome.runtime.sendMessage({
      target: "background",
      type: "open-service",
      peerPubKeyZ32,
      serviceId,
      tag,
      // The page's own, as checked just above.
      profile: activeNamespace(),
      page: viewerPage(engine.linkByPeer(peerPubKeyZ32)?.peerServices?.find((s) => s.id === serviceId)?.name),
      relayOnly,
    } satisfies RuntimeMessage);
    if (!reply?.ok) throw new Error(reply?.error ?? "Could not open the service");
  },

  // The worker closes their tabs and has Chrome clear each origin; one it did not clear stays listed, for the next clear.
  forgetServices: (which) =>
    openedViewers.forget(which, async ({ peer, service, tag }) => {
      const reply = await chrome.runtime.sendMessage({ target: "background", type: "forget-service", peerPubKeyZ32: peer, serviceId: service, tag } satisfies RuntimeMessage);
      return reply?.ok === true;
    }),
};
