import { CLIPBOARD_GUARD_HASH, CLIPBOARD_GUARD_SCRIPT, concatBytes, fromBase64, guardViewerAnswer, toBase64, utf8Encode, viewerResponseHeaders, withViewerPolicy } from "@ghostly/core";
import { VIEWER_PORT, type EngineStatus, type HttpRequest, type HttpRequestReply, type RuntimeMessage, type ViewerAsk, type ViewerPage, type ViewerReply, type ViewerTaken } from "./messages";
import { fromOwnPage } from "./shared/sender";
import { isViewerOrigin, parseViewerUrl, viewerUrl, VIEWER_URL_PATTERN } from "./shared/viewer";
import { rememberPendingUpdate, takePagesToReopen } from "./updates";
import { disallowLocalPatterns, finishDisallowing, localOriginAllowed } from "./localAllowList";
import servicesEn from "../../ui/src/locales/en/services.json";
import { isLocalHost } from "../../ui/src/lib/localHost";

/**
 * The service worker does what only it can: keep the peer (the offscreen
 * document) alive, open the UI, and drive the viewer tabs.
 */

// -- peer lifecycle ----------------------------------------------------------

let starting: Promise<void> | null = null;

/**
 * Makes sure the peer runs, as the profile in use (WISP 04). Every caller waits on the same attempt, so
 * a switch seen by two pages at once restarts the peer once. Nothing of this lives in the worker between
 * events: the document, and the profile registry the document reads, are the state.
 */
function ensureEngine(): Promise<void> {
  if (starting) return starting;
  // Forgotten only if it is still the one in progress: a restart asked meanwhile took its place (`restartEngine`).
  const tracked: Promise<void> = startEngine().finally(() => { if (starting === tracked) starting = null; });
  starting = tracked;
  return tracked;
}

async function startEngine(): Promise<void> {
  if (!(await chrome.offscreen.hasDocument())) {
    await clearRings();
    await createEngineDocument();
  }
  const status = await waitForEngine();
  if (status.profile === status.active && !status.stopped) return await sweepAfterPeer(status);
  // A page made another profile the one in use. The running peer stops and its document closes before
  // the next one opens: never two peers, and never one peer over two profiles' data.
  // Or the peer stopped for good and nobody asked for the next one: the page that ran "Clear all data" went away
  // before it could (`restart-engine`), or a worker went away mid-restart. That document goes too, as after a switch.
  await replaceEngine(status.profile === status.active ? undefined : status.activeId);
}

/** Peers started one after another for switches made while each one started, before the pages are told to retry. */
const MAX_REPLACEMENTS = 20;

/** `next`: the id of the profile the new peer runs as, when a switch is what replaces it. */
async function replaceEngine(next?: string): Promise<void> {
  // A page that switched again while the next peer started (another tab's) waits on this start, and must get the
  // profile it named, not the one before: that peer goes too, as often as the registry moved (only a click moves it).
  // Should it never settle, the pages hear of it: none is told the peer runs while it runs another profile.
  for (let attempt = 0; attempt < MAX_REPLACEMENTS; attempt++) {
    // A contact's app open as the profile before is no page of the next one's: its tab closes before that peer answers.
    // One still opening (it waited on this start, or made its tab after it) counts this close too, and leaves no tab.
    viewersClosed++;
    await closeViewers();
    await clearNotices(next);
    await chrome.runtime.sendMessage({ target: "engine", type: "stop" } satisfies RuntimeMessage).catch(() => {});
    await chrome.offscreen.closeDocument().catch(() => {});
    await createEngineDocument();
    // Just made: one that does not answer is replaced at the next start (`waitForEngine`).
    const status = (await answerOf()) ?? notStarted();
    // Again: a tab still on the peer before posted one while that peer stopped. The next profile's pages wait on this start.
    await clearNotices(next);
    if (status.profile === status.active) return await chrome.storage.session.set({ [PEER_PROFILE]: status.profile });
    next = status.activeId;
  }
  throw new Error("Switching profiles…");
}

/**
 * The profile the last peer ran, in session storage, which outlives the worker. A document that went away (its renderer
 * crashed, it was ended from Chrome's task manager) replaces nothing when the next one opens, and that one may open as
 * another profile: a switch made meanwhile, or one it read as it loaded. Its start closes the viewers and the notices,
 * as a switch does (`replaceEngine`).
 */
const PEER_PROFILE = "peer-profile";

async function sweepAfterPeer(status: EngineStatus): Promise<void> {
  const before: unknown = (await chrome.storage.session.get(PEER_PROFILE))[PEER_PROFILE];
  if (typeof before === "string" && before !== status.profile) {
    viewersClosed++;
    await closeViewers();
    await clearNotices(status.activeId);
  }
  await chrome.storage.session.set({ [PEER_PROFILE]: status.profile });
}

/** A new peer in place of the running one, which stopped for good ("Clear all data"); after any start in progress. */
function restartEngine(): Promise<void> {
  const previous = starting ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => replaceEngine());
  const tracked: Promise<void> = next.finally(() => { if (starting === tracked) starting = null; });
  // The caller hears of a failure through `next`; this copy may have nobody else waiting on it.
  tracked.catch(() => {});
  starting = tracked;
  return next;
}

async function createEngineDocument(): Promise<void> {
  await chrome.offscreen
    .createDocument({
      url: "offscreen.html",
      reasons: [chrome.offscreen.Reason.WEB_RTC],
      justification: "Ghostly keeps WebRTC connections to your peers while the browser is open.",
    })
    // A worker stopped mid-start may have created it already; that one is the peer.
    .catch(async (error) => {
      if (!(await chrome.offscreen.hasDocument())) throw error;
    });
}

/**
 * The peer's answer. A document that never gives one (its script threw as it loaded, a chunk did not load) is no peer,
 * and nothing else closes it: every later try (a page's, a new tab's, the minute check) would wait on it again. It goes,
 * and a new one is waited on before the start fails; one that does not answer either goes at the next try.
 */
async function waitForEngine(): Promise<EngineStatus> {
  const status = await answerOf();
  if (status) return status;
  await chrome.offscreen.closeDocument().catch(() => {});
  await createEngineDocument();
  return (await answerOf()) ?? notStarted();
}

function notStarted(): never {
  throw new Error("The Ghostly peer did not start. Reopen the extension to retry.");
}

/** The document exists before its script listens; wait until the peer answers, or 5 seconds. */
async function answerOf(): Promise<EngineStatus | undefined> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const status = (await chrome.runtime.sendMessage({ target: "engine", type: "ping" } satisfies RuntimeMessage)) as EngineStatus | undefined;
      if (status) return status;
    } catch {
      // nobody is listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

chrome.runtime.onStartup.addListener(() => void ensureEngine());

/**
 * The peer runs with no page open (it fetches mailbox texts that live minutes, answers contacts), so it comes back by
 * itself: each start of the worker makes sure it runs, as Chrome fires neither `onStartup` nor `onInstalled` when the
 * extension is turned on again, and an alarm wakes the worker once a minute, should the document go away with no tab
 * open (its renderer crashed, or it was ended from Chrome's task manager). Set once: setting it again puts it off.
 */
const PEER_CHECK = "peer-check";
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PEER_CHECK) void ensureEngine().catch(() => {});
});
void chrome.alarms.get(PEER_CHECK).then((alarm) => { if (!alarm) return chrome.alarms.create(PEER_CHECK, { periodInMinutes: 1 }); }).catch(() => {});
void ensureEngine().catch(() => {});

/**
 * A first install also opens the app in a tab: without it nothing showed, and a new user had to find the toolbar
 * button. The tab opens even when the peer does not start, so the page can say why. An update opens again the pages
 * "Update and restart" closed; one that came by itself opens nothing, as the person is somewhere else.
 */
chrome.runtime.onInstalled.addListener((details) => {
  const started = ensureEngine();
  if (details?.reason === "install") void started.catch(() => {}).then(() => showApp()).catch(() => {});
  else if (details?.reason === "update") void started.catch(() => {}).then(reopenAfterUpdate).catch(() => {});
  else void started.catch(() => {});
});

/** In the same line as the toolbar button: pressed while the new version starts, it finds the page opened again. */
function reopenAfterUpdate(): Promise<void> {
  return inTurn(async () => { for (const url of await takePagesToReopen()) await openTab(url); });
}

/**
 * Chrome has a newer version but will not swap it in while Ghostly is running,
 * and doing so would end every connection the peer holds. Remember it so the
 * UI can offer it; Chrome applies it by itself once nothing is left running.
 */
chrome.runtime.onUpdateAvailable.addListener((details) => {
  void rememberPendingUpdate(details.version);
});

// The app opens even when the peer does not start, as on a first install: the page says why.
chrome.action.onClicked.addListener(() => {
  void ensureEngine().catch(() => {}).then(() => showApp()).catch(() => {});
});

let showing: Promise<void> = Promise.resolve();

/**
 * Brings the app's tab forward, or opens one; on `route` (`/chat/…`) when given. One at a time: the toolbar button
 * pressed twice (a double-click) while the peer starts, or as a first install opens the app, asked both at once, and
 * neither found the other's tab, so each opened one.
 */
function showApp(route?: string): Promise<void> {
  return inTurn(() => showAppNow(route));
}

function inTurn(task: () => Promise<void>): Promise<void> {
  const run = showing.catch(() => {}).then(task);
  showing = run;
  return run;
}

async function showAppNow(route?: string): Promise<void> {
  const url = chrome.runtime.getURL("app.html");
  const existing = await openAppTab(url);
  if (existing) {
    // Only the fragment changes: the page stays, and its router goes there.
    await chrome.tabs.update(existing.tabId, route ? { active: true, url: `${url}#${route}` } : { active: true });
    if (existing.windowId >= 0) await chrome.windows.update(existing.windowId, { focused: true });
  } else await openTab(route ? `${url}#${route}` : url);
}

async function openTab(url: string): Promise<void> {
  const tab = await chrome.tabs.create({ url });
  // The new tab is among the extension's contexts only once its page loads (some 20-30 ms later): the next one
  // waits for that, or it opens a second tab too.
  for (let attempt = 0; attempt < 40 && tab.id !== undefined; attempt++) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
    if (contexts.some((context) => context.tabId === tab.id)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// -- notifications -------------------------------------------------------------

/**
 * A click on one of Ghostly's notifications. Chrome keeps one in the system's list after the page that showed it
 * closed or reloaded, and that page was the only one to know its chat (apps/ui/src/lib/notifications.ts): the page
 * still open opens its own, and for any other the worker shows the app, on the chat the page kept for it in session
 * storage (`notice:<id>`). Either way it leaves the list.
 */
async function openNotification(id: string): Promise<void> {
  void chrome.notifications.clear(id).catch(() => {});
  const key = `notice:${id}`;
  const chat = await inNoticeOrder(async () => {
    const kept: unknown = (await chrome.storage.session.get(key))[key];
    await chrome.storage.session.remove([key, `ring:${id}`]);
    return kept;
  });
  const owned = await chrome.runtime.sendMessage({ target: "app", type: "notification-open", id } satisfies RuntimeMessage).catch(() => false);
  if (owned === true) return;
  await ensureEngine().catch(() => {});
  await showApp(typeof chat === "string" ? chatRoute(chat) : undefined);
}

/** The app's address for a notification's chat, as the page opens it (AttentionFeedback); none for another profile's. */
function chatRoute(chat: string): string | undefined {
  if (chat.startsWith("profile:")) return undefined;
  return chat.startsWith("group:") ? `/group/${encodeURIComponent(chat.slice(6))}` : `/chat/${encodeURIComponent(chat)}`;
}

/**
 * A new peer (another profile, or the one after Clear all data): a notification the pages kept a chat for would open a
 * chat this one does not have ("This chat is gone"), so it leaves the system's list, as Desktop's and Android's do
 * (`sweepLeftOver`). Another profile's notice (`profile:<id>`) stays: that profile did not stop. One about `next`, the
 * profile now in use, goes too: its "New messages in" is read once it is open, as the pages' `clearPeek` does where a
 * notice can be taken back by its chat (useProfilePeek.ts).
 */
function clearNotices(next?: string): Promise<void> {
  return inNoticeOrder(() => clearNoticesNow(next));
}

async function clearNoticesNow(next?: string): Promise<void> {
  const kept = await chrome.storage.session.get(null).catch(() => ({}) as Record<string, unknown>);
  const gone = (chat: string) => !chat.startsWith("profile:") || (typeof next === "string" && chat === `profile:${next}`);
  const keys = Object.keys(kept).filter((key) => key.startsWith("notice:") && gone(String(kept[key])));
  if (!keys.length) return;
  await chrome.storage.session.remove([...keys, ...keys.map((key) => `ring:${key.slice("notice:".length)}`)]).catch(() => {});
  await Promise.all(keys.map((key) => chrome.notifications?.clear(key.slice("notice:".length)).catch(() => false)));
}

/**
 * The document went away (its renderer crashed, it was ended from Chrome's task manager): a call's notification it showed
 * is taken back by that document alone (`unnotify`, at hang-up or after its ring), and the next one never knew of it, so
 * it goes before that one opens. Taken before, so none the next one shows is among them.
 */
function clearRings(): Promise<void> {
  return inNoticeOrder(async () => {
    const kept = await chrome.storage.session.get(null).catch(() => ({}) as Record<string, unknown>);
    const ids = Object.keys(kept).filter((key) => key.startsWith("ring:")).map((key) => key.slice("ring:".length));
    if (!ids.length) return;
    await chrome.storage.session.remove(ids.flatMap((id) => [`notice:${id}`, `ring:${id}`])).catch(() => {});
    await Promise.all(ids.map((id) => chrome.notifications?.clear(id).catch(() => false)));
  });
}

/**
 * The worker's reads and writes of the `notice:<id>` keys, one after another: each reads the keys, then writes, and two
 * running at once would both read before either wrote (a burst's messages, asked for in the same moment, each made a
 * notification of its own). Session storage stays what says which notification is a chat's: this order lives only as long
 * as the worker, and the next worker reads the keys afresh.
 */
let noticeWork: Promise<unknown> = Promise.resolve();

function inNoticeOrder<T>(task: () => Promise<T>): Promise<T> {
  const run = noticeWork.catch(() => {}).then(task);
  noticeWork = run;
  return run;
}

/**
 * A notification the peer asked for, of a message no tab heard (attentionNotices.ts), with its chat kept as a page keeps
 * one's (`notice:<id>`), so a click opens it. A chat's next one takes the place of the one before, as a burst's do in a tab,
 * also when the burst's messages are asked for at once.
 */
function showNotice(body: string, chat?: string, own?: string, sound = false): Promise<void> {
  return inNoticeOrder(() => showNoticeNow(body, chat, own, sound));
}

/**
 * `own`: the id the peer gave it (a ringing call's), which it takes back (`unnotify`). It is marked (`ring:<id>`) so a
 * message of its chat gets a notification of its own, as in a tab, and does not take the call's place. `sound`: the
 * system's, in place of the one a tab would have played; a tab's own notification is silent, as it plays its own.
 */
async function showNoticeNow(body: string, chat?: string, own?: string, sound = false): Promise<void> {
  if (!chrome.notifications) return;
  const kept = chat && !own ? await chrome.storage.session.get(null).catch(() => ({}) as Record<string, unknown>) : {};
  const chats = (key: string) => key.startsWith("notice:") && kept[key] === chat && !(`ring:${key.slice("notice:".length)}` in kept);
  const id = own ?? Object.keys(kept).find(chats)?.slice("notice:".length) ?? crypto.randomUUID();
  if (chat) await chrome.storage.session.set({ [`notice:${id}`]: chat, ...(own && { [`ring:${id}`]: true }) });
  await chrome.notifications.create(id, { type: "basic", iconUrl: chrome.runtime.getURL("icons/128.png"), title: "Ghostly", message: body, silent: !sound });
}

/** The peer's notification `id` (a ring's, `showNotice`'s `own`) is over: it leaves the system's list, and its chat with it. */
function takeBackNotice(id: string): Promise<void> {
  return inNoticeOrder(async () => {
    await chrome.storage.session.remove([`notice:${id}`, `ring:${id}`]).catch(() => {});
    await chrome.notifications?.clear(id).catch(() => false);
  });
}

/** A notification id the peer gave (`notify`'s `id`): a random UUID, nothing else. */
const NOTICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `chrome.notifications` exists only once the optional permission is granted, maybe while the worker runs. */
function listenToNotifications(): void {
  const clicks = chrome.notifications?.onClicked;
  if (clicks && !clicks.hasListener(onNotificationClicked)) clicks.addListener(onNotificationClicked);
}
const onNotificationClicked = (id: string) => void openNotification(id).catch(() => {});
listenToNotifications();
chrome.permissions.onAdded.addListener(listenToNotifications);

/**
 * The person turned off the extension's site access to a host of this machine (`chrome://extensions`, or the puzzle
 * menu): the peer stops sharing the apps there, as "Share" turned off does, until they are turned on again. Ghostly's own
 * `permissions.remove` fires this too, once no app is left at that host: then there is nothing to turn off. Every
 * profile's allowed addresses there go first (`disallowLocalPatterns`): each needs its own Allow again.
 */
chrome.permissions.onRemoved.addListener(({ origins }) => {
  if (!origins?.length) return;
  void disallowLocalPatterns(origins)
    .catch(() => {})
    .then(() => ensureEngine())
    .then(() => chrome.runtime.sendMessage({ target: "engine", type: "local-access-removed", origins } satisfies RuntimeMessage))
    .catch(() => {});
});
// A take-back the last worker marked and stopped before writing the lists (`disallowLocalPatterns`).
void finishDisallowing().catch(() => {});

/**
 * A tab that shows the app already, on any of its pages (`app.html#/chat/…`). Asked of the extension's own contexts:
 * `chrome.tabs.query({ url })` needs the `tabs` permission, which Ghostly does not have, and finds nothing without it.
 */
async function openAppTab(url: string): Promise<{ tabId: number; windowId: number } | null> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
  const app = contexts.find((context) => context.tabId >= 0 && context.documentUrl?.split("#")[0] === url);
  return app ? { tabId: app.tabId, windowId: app.windowId } : null;
}

// Only the extension's own pages are heard (`fromOwnPage`).
chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (message?.target !== "background" || !fromOwnPage(sender)) return false;
  if (message.type === "ensure-engine") {
    void ensureEngine().then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: String(error) }),
    );
    return true;
  }
  if (message.type === "restart-engine") {
    void restartEngine().then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: String(error) }),
    );
    return true;
  }
  if (message.type === "notify") {
    if (typeof message.body !== "string" || !message.body || (message.chat !== undefined && typeof message.chat !== "string")) return false;
    if (message.id !== undefined && (typeof message.id !== "string" || !NOTICE_ID.test(message.id))) return false;
    void showNotice(message.body.slice(0, 200), message.chat, message.id, message.sound === true).catch(() => {}).then(() => sendResponse(true));
    return true;
  }
  if (message.type === "unnotify") {
    if (typeof message.id !== "string" || !NOTICE_ID.test(message.id)) return false;
    void takeBackNotice(message.id).catch(() => {}).then(() => sendResponse(true));
    return true;
  }
  if (message.type === "open-payment-link") {
    // Only a payment link, and only the characters one is made of: nothing else leaves the extension this way.
    const uri = typeof message.uri === "string" && /^(lightning|bitcoin|monero):[A-Za-z0-9?=&%.:_-]{1,4096}$/.test(message.uri) ? message.uri : null;
    if (!uri) { sendResponse({ ok: false, error: "Not a payment link" }); return false; }
    void chrome.tabs.create({ url: uri }).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  }
  if (message.type === "open-service") {
    // Hide my IP from contacts is on: a contact's app does not open in a tab (see "viewer" below).
    if (message.relayOnly === true) { sendResponse({ ok: false, error: RELAY_ONLY_REFUSED }); return false; }
    void openViewer(message.peerPubKeyZ32, message.serviceId, message.tag, message.profile, viewerPageOf(message.page), viewersClosed).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  }
  if (message.type === "forget-service") {
    void forgetViewer(message.peerPubKeyZ32, message.serviceId, message.tag).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  }
  if (message.type === "local-access-allowed") {
    if (typeof message.profile !== "string" || typeof message.origin !== "string") { sendResponse(false); return false; }
    void localOriginAllowed(message.profile, message.origin).then((allowed) => sendResponse(allowed === true), () => sendResponse(false));
    return true;
  }
  if (message.type === "close-services") {
    viewersClosed++;
    void closeViewers().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

// -- viewer --------------------------------------------------------------------
//
// A remote web application needs a real origin: relative URLs, ES modules,
// fetch/XHR, cookies and history all hang off it, and it must not share an
// origin with the extension. No such origin exists on the network, so the tab
// is pointed at a virtual one (`https://<service>.<peer>.<tag>.invalid`) and every
// request to it is answered through the DevTools protocol with the response the
// peer sent over WebRTC. Nothing else in the tab is intercepted, and no other
// tab is touched.
//
// A tab serves the one service it was opened for. The app in it is a
// contact's code: if it could reach another virtual origin, it would talk to
// another contact's app as the user. Nor may it reach the person's own
// services: every answer carries Ghostly's connection policy
// (`withViewerPolicy`), which keeps it off plain http, whatever the browser's
// own guard for local addresses allows. A top-level navigation is beyond any
// policy, and once the tab leaves the virtual origin it is no viewer any more.
//
// So no tab opens while Hide my IP from contacts is on (`RELAY_ONLY_REFUSED`):
// the app could send the tab, or a frame, to a server of the contact's, and
// Chrome connects there before any policy or DevTools refuses the page, which
// shows that server this device's address. A frame whose page's `frame-src`
// refuses it is connected to all the same (Chromium, 2026-11). Desktop's window
// never leaves the app's origin (`may_navigate` in apps/desktop/src/viewer.rs).
//
// The `debugger` permission reaches every tab, so its use is kept narrow here,
// the only place in the extension that calls `chrome.debugger`:
// - pages ask for a service (peer key and service id), never for a tab;
// - DevTools attaches only to the tab `openViewer` itself just created, and
//   every command goes to a tab with a viewer binding, which only `openViewer`
//   writes and which is forgotten once the debugger leaves the tab;
// - only the five commands the viewer needs are ever sent;
// - besides, Delete chat and the profile's clears attach it for a moment to the extension's own document, to delete
//   the cookies partitioned under that chat's site (`forgetPartitionedCookies`), and to nothing else.

const PROTOCOL_VERSION = "1.3";

/** Why a contact's app does not open while Hide my IP from contacts is on; the app says it in its language (errorText.ts). */
const RELAY_ONLY_REFUSED = "A contact's app does not open in the browser extension while Hide my IP from contacts is on";

/** The DevTools commands a viewer tab needs. Nothing else is ever sent. */
const VIEWER_COMMANDS = new Set(["Fetch.enable", "Page.enable", "Page.addScriptToEvaluateOnNewDocument", "Fetch.fulfillRequest", "Fetch.failRequest"]);

/**
 * Added to Ghostly's policy on every page a viewer serves: the app opens no window or tab of its own, which would run
 * on its origin with no DevTools and no binding, so no close (lock, profile switch, Hide my IP) would reach it. The web
 * view's frame has the same flags (apps/web/src/svc/opener.ts); Desktop's viewer opens no window either.
 */
const sandboxed = (policy: string) => `${policy}; sandbox allow-scripts allow-same-origin allow-forms`;

/**
 * The policy of Ghostly's own page in the tab (`answerFailed`): nothing loads or frames, its style its own, and an
 * origin of its own (an empty `sandbox`: no script, form or popup either; the page is static). The guards never run in
 * it, and the app can frame it and read its window by index from the moment it commits, so on the app's origin its
 * `execCommand` would copy on a timer, as no page of the app's may (`OWN_ORIGIN_CSP` in packages/core/src/viewerGuard.ts).
 * Desktop's `OWN_ANSWER_CSP` and the web runner's `ownPolicy` (apps/web/src/svc/worker.ts) load nothing either.
 */
const OWN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox";

/**
 * What each page of the app runs first, as on the web (apps/web/src/svc/worker.ts): the clipboard guard. No policy or
 * sandbox flag keeps a page off `execCommand("copy")`, which Chromium lets write for seconds after a tap. The WebRTC
 * guard is not needed: no tab opens while Hide my IP from contacts is on. DevTools also runs it in each new document of
 * the tab as that document is made (`openViewer`); the copy in the page then finds the window guarded and does nothing.
 */
const PAGE_GUARDS = [{ script: CLIPBOARD_GUARD_SCRIPT, hash: CLIPBOARD_GUARD_HASH }];

/**
 * The `destination` `guardViewerAnswer` reads, from the kind DevTools gives a request (it hands over no
 * `Sec-Fetch-Dest`): `Document` is the tab's page or a frame's. `Other` is an `<object>` or `<embed>`, a worker's own
 * script, a favicon: a page, unless its one type is a script's, which a browser never shows as one (a worker's, then).
 * Null when DevTools said nothing: a page.
 */
function destinationOf(resourceType: string | undefined, headers: [string, string][]): string | null {
  if (resourceType === undefined || resourceType === "Document") return null;
  if (resourceType !== "Other") return resourceType.toLowerCase();
  const types = headers.filter(([name]) => name.toLowerCase() === "content-type").map(([, value]) => value);
  const script = types.length === 1 && /^(text|application)\/(x-)?(java|ecma)script$/i.test(types[0].split(";")[0].trim());
  return script ? "worker" : null;
}

/** A contact's answer as the tab gets it: each page with the guards first (`guardViewerAnswer`), Ghostly's policy last. */
async function viewerAnswer(headers: [string, string][], bodyB64: string, resourceType: string | undefined): Promise<{ headers: { name: string; value: string }[]; body: string }> {
  const own = viewerResponseHeaders(headers);
  const body = (async function* () { yield fromBase64(bodyB64); })();
  const answer = await guardViewerAnswer(own, body, destinationOf(resourceType, own), PAGE_GUARDS);
  // Ghostly's policy is the header's last one, after the contact's.
  const policed = withViewerPolicy(answer.headers).map(([name, value]) => ({ name, value: name === "content-security-policy" ? sandboxed(value) : value }));
  // What passes as it was (no page, or one that runs no script) goes on as it came: a video of up to 32 MiB is not
  // decoded, copied and encoded again here.
  if (answer.body === body) return { headers: policed, body: bodyB64 };
  const parts: Uint8Array[] = [];
  for await (const part of answer.body) parts.push(part);
  return { headers: policed, body: toBase64(concatBytes(...parts)) };
}

/**
 * Least time between two links a viewer tab opens outside, and the most it opens (counted while this worker runs): as
 * the web view (`openOutside` in apps/web/src/svc/opener.ts) and Desktop's viewer window, so an app that asks on every
 * tap does not fill the browser with tabs.
 */
const LINK_SPACING_MS = 2_000;
const LINKS_PER_TAB = 20;
const linksOpened = new Map<number, { count: number; last: number }>();
/**
 * Whether the last link went out too short a while ago (`since` ms). One dated after now (the device clock went back
 * since) is long ago: kept, every link the tab opens would be dropped for as long as the clock went back.
 */
const openedJustNow = (since: number) => since >= 0 && since < LINK_SPACING_MS;

/**
 * Where a link the app opens in a new window goes, as on the web and Desktop: a plain http(s) link to another site, in
 * a tab of the browser that is no viewer. Null for anything else, a site on this machine or the local network
 * (`isLocalHost`), whose request would carry the browser's cookies there, and an app's origin (a tab there would serve
 * no app, and outlive every close).
 */
function outsideLink(url: unknown): string | null {
  if (typeof url !== "string" || url.length > 4096) return null;
  let link: URL;
  try { link = new URL(url); } catch { return null; }
  if ((link.protocol !== "http:" && link.protocol !== "https:") || link.href.length > 4096) return null;
  const name = link.hostname.toLowerCase().replace(/\.+$/, "");
  if (isLocalHost(name) || name.endsWith(".invalid")) return null;
  return link.href;
}

/**
 * A link the app opens in a new window (a `target="_blank"` link, `window.open`), which the sandbox drops with no
 * word: Chrome still tells DevTools (`Page.windowOpen`), and whether the person's tap or key in the tab asked for it,
 * which no script of the app can fake. Opened in a new tab with no opener and no referrer, only from a viewer tab.
 */
async function openOutside(tabId: number, url: unknown, userGesture: unknown): Promise<void> {
  const link = outsideLink(url);
  if (userGesture !== true || !link) return;
  const now = Date.now();
  const opened = linksOpened.get(tabId) ?? { count: 0, last: -Infinity };
  if (opened.count >= LINKS_PER_TAB || openedJustNow(now - opened.last)) return;
  // Counted before the read below, so a second ask meanwhile is spaced from this one.
  linksOpened.set(tabId, { count: opened.count + 1, last: now });
  if (!(await bindingOf(tabId))) return;
  await chrome.tabs.create({ url: link });
}

interface PausedRequest {
  requestId: string;
  resourceType?: string;
  request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    postData?: string;
    postDataEntries?: { bytes?: string }[];
  };
}

interface ViewerBinding {
  peerPubKeyZ32: string;
  serviceId: string;
  tag: string;
  /** Its error page, in the language of the page that opened it. */
  page: ViewerPage;
}

/** The English page, for a request that came without one. */
const ENGLISH_PAGE: ViewerPage = { lang: "en", dir: "ltr", unreachable: servicesEn.window.unreachable, failed: servicesEn.window.failed, upload: servicesEn.window.upload };

/** What the page sent, if it is a page: short texts, a language tag and a direction; else English. An app name and upload line only if short text. */
function viewerPageOf(page: unknown): ViewerPage {
  const text = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 500;
  if (typeof page !== "object" || page === null) return ENGLISH_PAGE;
  const { lang, dir, unreachable, failed, upload, app } = page as Record<string, unknown>;
  if (typeof lang !== "string" || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(lang) || (dir !== "ltr" && dir !== "rtl") || !text(unreachable) || !text(failed)) return ENGLISH_PAGE;
  return { lang, dir, unreachable: unreachable as string, failed: failed as string, ...(text(upload) ? { upload: upload as string } : {}), ...(text(app) ? { app: app as string } : {}) };
}

// Session storage outlives the service worker, which the browser stops whenever it is idle.
const bindingKey = (tabId: number) => `viewer:${tabId}`;

async function bindingOf(tabId: number): Promise<ViewerBinding | null> {
  const key = bindingKey(tabId);
  return ((await chrome.storage.session.get(key))[key] as ViewerBinding | undefined) ?? null;
}

const forget = (tabId: number) => chrome.storage.session.remove(bindingKey(tabId));

/**
 * The closes of every viewer so far: the pages' `close-services` (Hide my IP turned on, the lock screen) and each new
 * peer (`replaceEngine`: a switch, Clear all data). One that comes while `openViewer` makes its tab finds no binding yet,
 * or none at all while the peer starts: that open counts it and leaves no tab.
 */
let viewersClosed = 0;

chrome.tabs.onRemoved.addListener((tabId) => {
  linksOpened.delete(tabId);
  void forget(tabId);
});

/**
 * A reload of the extension (Update and restart, chrome://extensions, turned off and on) empties session storage, but a
 * viewer tab is an ordinary tab and stays open, the contact's page and script in it. So each binding is also kept in
 * `storage.local`, as the tab's DevTools targets: a target id is the tab's for as long as it lives, whatever it shows,
 * and never comes back in a later browser run, where tab ids start over. A tab still open with no binding is one of
 * those: it closes as the next worker starts, and at the latest with the next closer (`closeViewers`).
 */
chrome.storage.session.onChanged.addListener((changes) => {
  for (const [key, { newValue }] of Object.entries(changes)) {
    const tabId = boundTab(key);
    if (tabId === null) continue;
    void (newValue === undefined ? chrome.storage.local.remove(key) : rememberTargets(tabId)).catch(() => {});
  }
});

/** The tab a binding's key names, or null for any other key. */
function boundTab(key: string): number | null {
  const match = /^viewer:(\d+)$/.exec(key);
  return match ? Number(match[1]) : null;
}

async function rememberTargets(tabId: number): Promise<void> {
  const targets = (await chrome.debugger.getTargets()).filter((target) => target.tabId === tabId).map((target) => target.id);
  if (targets.length) await chrome.storage.local.set({ [bindingKey(tabId)]: targets });
}

async function closeLeftoverViewers(): Promise<void> {
  try {
    const kept = await chrome.storage.local.get(null);
    const targets = await chrome.debugger.getTargets();
    const unbound = async (tabId: number) => !(await bindingOf(tabId));
    // A tab still on a contact's app's origin with no binding is one too, recorded or not.
    const leftovers = new Set(targets.filter((target) => target.tabId !== undefined && isViewerOrigin(target.url)).map((target) => target.tabId!));
    for (const key of Object.keys(kept)) {
      const tabId = boundTab(key);
      if (tabId === null) continue;
      const ids = kept[key];
      if (Array.isArray(ids) && targets.some((target) => target.tabId === tabId && ids.includes(target.id))) leftovers.add(tabId);
      // A live viewer's record stays; any other is used up here (its tab closes, or it is long gone).
      if (!(await unbound(tabId))) continue;
      await chrome.storage.local.remove(key);
    }
    for (const tabId of leftovers) if (await unbound(tabId)) await chrome.tabs.remove(tabId).catch(() => {});
  } catch {
    // No target list now: the next start or closer tries again, and the records stay for it.
  }
}
void closeLeftoverViewers();

/**
 * Closes every viewer tab, as Desktop closes a contact's app windows (`close_service_windows`): on a profile switch,
 * a new peer, or the lock screen. Its binding goes first, so nothing it still asks for is served. `which`: only the tabs
 * of the viewers it picks.
 */
async function closeViewers(which: (binding: ViewerBinding) => boolean = () => true): Promise<void> {
  // A tab at a viewer origin with no binding (its debugger cancelled) closes too: the app in it would write again.
  await closeLeftoverViewers();
  // The bindings, read at once: not one read per tab the browser has open (hundreds, at each lock and switch).
  const kept = await chrome.storage.session.get(null);
  const viewers = Object.entries(kept).flatMap(([key, binding]) => {
    const id = boundTab(key);
    return id !== null && which(binding as ViewerBinding) ? [id] : [];
  });
  await Promise.all(
    viewers.map(async (id) => {
      await forget(id);
      await chrome.debugger.detach({ tabId: id }).catch(() => {});
      await chrome.tabs.remove(id).catch(() => {});
    }),
  );
}

/**
 * Sends one allowed command to a viewer tab; refuses any other command, and any tab without a binding. `bound`: the
 * binding the caller read for this tab, not read again. A close since then (`closeViewers`, the tab leaving the origin)
 * let go of the tab's debugger after forgetting it, and only `openViewer` attaches it to a tab: the command fails.
 */
export async function devtools(tabId: number, method: string, params?: Record<string, unknown>, bound?: ViewerBinding): Promise<void> {
  if (!VIEWER_COMMANDS.has(method)) throw new Error(`DevTools command not allowed: ${method}`);
  if (!(bound ?? (await bindingOf(tabId)))) throw new Error("Not a viewer tab");
  await chrome.debugger.sendCommand({ tabId }, method, params);
}

/**
 * `profile`: the page's (`EngineStatus.profile`); `closedAt`: `viewersClosed` when the page asked. The tab is only made,
 * and only shows the app, while the peer runs that profile and no close came since.
 */
async function openViewer(peerPubKeyZ32: string, serviceId: string, tag: string, profile: unknown, page: ViewerPage, closedAt: number): Promise<void> {
  const url = viewerUrl(peerPubKeyZ32, serviceId, tag);
  const parsed = parseViewerUrl(url);
  if (!parsed || parsed.serviceId !== serviceId || parsed.peerPubKeyZ32 !== peerPubKeyZ32 || parsed.tag !== tag || typeof profile !== "string") throw new Error("Invalid service");
  await ensureEngine();
  // The open ends as the tab would have, had it been made a moment sooner: closed with the others. So it does when the
  // peer it waited on is another profile's: a switch in another tab while it started, or one the document read as it
  // loaded (no peer was replaced, nothing closed). The tab is the page's profile's origin, and no other peer serves it.
  const running = async () => {
    const status = (await chrome.runtime.sendMessage({ target: "engine", type: "ping" } satisfies RuntimeMessage).catch(() => undefined)) as EngineStatus | undefined;
    return status && !status.stopped ? status.profile : undefined;
  };
  const closed = async () => viewersClosed !== closedAt || (await running()) !== profile;
  if (await closed()) return;

  // The one tab DevTools ever attaches to: the one created right here, for this service.
  const tab = await chrome.tabs.create({ url: "about:blank" });
  if (tab.id === undefined) throw new Error("Could not open a tab");
  await chrome.storage.session.set({ [bindingKey(tab.id)]: { peerPubKeyZ32, serviceId, tag, page } satisfies ViewerBinding });
  try {
    await chrome.debugger.attach({ tabId: tab.id }, PROTOCOL_VERSION);
    await devtools(tab.id, "Fetch.enable", {
      patterns: [{ urlPattern: VIEWER_URL_PATTERN, requestStage: "Request" }],
    });
    await devtools(tab.id, "Page.enable");
    await devtools(tab.id, "Page.addScriptToEvaluateOnNewDocument", { source: CLIPBOARD_GUARD_SCRIPT });
  } catch (error) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    // `closeViewers` took the tab while DevTools attached to it.
    if (await closed()) return;
    throw error;
  }
  // From here on the binding is written: a close that comes later finds the tab (`closeViewers`).
  if (await closed()) {
    await forget(tab.id);
    await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
    await chrome.tabs.remove(tab.id).catch(() => {});
    return;
  }
  await chrome.tabs.update(tab.id, { url });
}

/**
 * Clears what a contact's app kept on its viewer origin, as the web and Desktop clear theirs (`forgetServices`): a tab
 * still showing it closes first, or the app would write it again. Cookies go for the chat's whole site
 * (`<tag>.invalid`), Chrome's unit for them, with those partitioned under it: only ever cleared with the chat or the
 * profile, which take all of it.
 */
async function forgetViewer(peerPubKeyZ32: string, serviceId: string, tag: string): Promise<void> {
  const url = viewerUrl(peerPubKeyZ32, serviceId, tag);
  const parsed = parseViewerUrl(url);
  if (!parsed || parsed.serviceId !== serviceId || parsed.peerPubKeyZ32 !== peerPubKeyZ32 || parsed.tag !== tag) throw new Error("Invalid service");
  await closeViewers((binding) => binding.peerPubKeyZ32 === peerPubKeyZ32 && binding.serviceId === serviceId && binding.tag === tag);
  await chrome.browsingData.remove(
    { origins: [new URL(url).origin] },
    { cookies: true, localStorage: true, indexedDB: true, cacheStorage: true, serviceWorkers: true, fileSystems: true, cache: true },
  );
  await forgetPartitionedCookies(tag);
}

/** One clear at a time: DevTools attaches once to a document, and two pages may clear at once. */
let clearingCookies: Promise<unknown> = Promise.resolve();

/**
 * A frame from another site in a contact's app (a video player, analytics: only the app's own origin is intercepted)
 * keeps its cookies partitioned under the chat's site, `https://<tag>.invalid`, but with its own domain, and
 * `browsingData` clears a cookie by its domain: they would outlive the chat. No extension API reaches them without host
 * access to every site; DevTools does, from a document of the extension's own (the peer's, else one of its pages), with
 * the `debugger` permission it holds already. Only cookies under the chat's site go, and Chrome shows its debugging bar
 * for that moment.
 */
function forgetPartitionedCookies(tag: string): Promise<void> {
  const run = clearingCookies.catch(() => {}).then(async () => {
    const site = `https://${tag}.invalid`;
    const targets = await chrome.debugger.getTargets();
    const own = (target: chrome.debugger.TargetInfo) => target.url.startsWith(chrome.runtime.getURL(""));
    const ownDocument = targets.find((target) => own(target) && target.url === chrome.runtime.getURL("offscreen.html")) ?? targets.find(own);
    if (!ownDocument) throw new Error("No page of the extension's open to clear the app's cookies from");
    const debuggee = { targetId: ownDocument.id };
    await chrome.debugger.attach(debuggee, PROTOCOL_VERSION);
    try {
      const { cookies } = (await chrome.debugger.sendCommand(debuggee, "Storage.getCookies")) as { cookies: CdpCookie[] };
      for (const { name, domain, path, partitionKey } of cookies) {
        // Older Chrome gives the key as the site alone.
        if ((typeof partitionKey === "string" ? partitionKey : partitionKey?.topLevelSite) !== site) continue;
        await chrome.debugger.sendCommand(debuggee, "Network.deleteCookies", { name, domain, path, partitionKey });
      }
    } finally {
      await chrome.debugger.detach(debuggee).catch(() => {});
    }
  });
  clearingCookies = run;
  return run;
}

interface CdpCookie {
  name: string;
  domain: string;
  path: string;
  partitionKey?: string | { topLevelSite: string; hasCrossSiteAncestor: boolean };
}

function errorPage(page: Pick<ViewerPage, "lang" | "dir">, text: string): string {
  const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="${escape(page.lang)}" dir="${page.dir}"><meta charset="utf-8"><title>Ghostly</title>
<body style="font:16px system-ui;background:#0b0b12;color:#d8d8e8;display:grid;place-items:center;height:100vh;margin:0">
<div style="max-width:32rem;padding:2rem;text-align:center">
<div style="font-size:3rem" aria-hidden="true">👻</div><h1 style="font-size:1.25rem;font-weight:500">${escape(text)}</h1></div>`;
}

const UNREACHABLE_CODES = new Set(["unreachable", "timeout", "closed", "offline", "unknown-peer"]);

/** The types a tab shows as a page; Chrome saves any other as a file. */
const SHOWN_TYPES = new Set([
  "text/html", "text/plain", "text/css", "text/javascript", "text/xml", "application/xml", "application/xhtml+xml", "application/json", "application/javascript",
  "image/svg+xml", "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon",
  "video/mp4", "video/webm", "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm", "audio/mp4", "audio/flac",
]);

/**
 * Whether Chrome would show this answer to a page's navigation, not save it as a file. The sandbox keeps a contact's
 * page from starting a download, but it comes with a document: the tab's own navigation to the app (`openViewer`, a
 * reload, back) has none, so an answer it would save is shown as the error page, as Desktop and the web view save no
 * file a contact's app sends. Fail closed: no type, an unknown one, several, or a disposition other than inline.
 */
function shownAsPage(status: number, headers: [string, string][]): boolean {
  const named = (name: string) => headers.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
  if (status === 204 || status === 205 || (status >= 300 && status < 400 && named("location").length)) return true;
  if (named("content-disposition").some((value) => value.split(";")[0].trim().toLowerCase() !== "inline")) return false;
  const types = named("content-type").flatMap((value) => value.split(","));
  return types.length === 1 && SHOWN_TYPES.has(types[0].split(";")[0].trim().toLowerCase());
}

async function fulfill(tabId: number, paused: PausedRequest): Promise<void> {
  const binding = await bindingOf(tabId);
  // Not a tab this worker opened, or not any more: no command goes to it. Chrome only sends events from a
  // tab the debugger is on, so letting go of it is all that is left, and its request goes on unanswered.
  if (!binding) {
    await chrome.debugger.detach({ tabId }).catch(() => {});
    return;
  }
  const parsed = parseViewerUrl(paused.request.url);
  if (!parsed || parsed.peerPubKeyZ32 !== binding.peerPubKeyZ32 || parsed.serviceId !== binding.serviceId || parsed.tag !== binding.tag) {
    await devtools(tabId, "Fetch.failRequest", { requestId: paused.requestId, errorReason: "BlockedByClient" }, binding);
    return;
  }

  // DevTools leaves `bytes` out of a piece it holds as a file or a stream (a FormData with a picked file, an XHR sending
  // one; an empty piece is `bytes: ""`), and has no command that reads it: sent without it, the app would get the form
  // with an empty file, or no body at all, as if it were the upload. The request fails instead, saying why and where
  // the file does go (a page of an older build has no such line: its plain failure).
  if (paused.request.postDataEntries?.some((e) => typeof e.bytes !== "string")) {
    const { page } = binding;
    await answerFailed(tabId, paused.requestId, { ...binding, page: { ...page, failed: page.upload ?? page.failed } }, { ok: false, code: "error", message: "A file or stream in the request's body cannot be sent from a browser extension tab" });
    return;
  }
  let bodyB64: string | null = null;
  const entries = paused.request.postDataEntries?.filter((e) => e.bytes);
  if (entries?.length === 1) bodyB64 = entries[0].bytes!;
  else if (entries && entries.length > 1) bodyB64 = toBase64(concatBytes(...entries.map((e) => fromBase64(e.bytes!))));
  else if (paused.request.postData !== undefined) bodyB64 = toBase64(utf8Encode(paused.request.postData));

  const request: HttpRequest = {
    peerPubKeyZ32: parsed.peerPubKeyZ32,
    serviceId: parsed.serviceId,
    method: paused.request.method,
    path: parsed.path,
    headers: Object.entries(paused.request.headers),
    bodyB64,
    ...(binding.page.app ? { app: binding.page.app } : {}),
  };

  // A start in progress may find the next peer another profile's (`sweepAfterPeer`): this tab's request waits on it.
  if (starting) {
    await starting.catch(() => {});
    if (!(await bindingOf(tabId))) return;
  }

  let reply: HttpRequestReply;
  try {
    // Straight to the peer that served the tab so far; only when no peer takes it is one started (or replaced) and asked.
    // One the peer took and lost goes again only for a GET or a HEAD: a browser never sends a form or an XHR's POST
    // twice by itself, and the contact's app may have it already (an order, a payment, a message).
    let answer = await askPeer(request);
    if (!answer || (answer === LOST && RESENDABLE.has(request.method.toUpperCase()))) {
      await ensureEngine();
      // The peer may be another profile's now, or a new one: that closed this tab (`closeViewers`) and nothing goes to it.
      if (!(await bindingOf(tabId))) return;
      answer = await askPeer(request);
    }
    reply = !answer || answer === LOST ? { ok: false, code: "error", message: "The Ghostly peer did not answer" } : answer;
  } catch (error) {
    reply = { ok: false, code: "error", message: String(error) };
  }
  if (reply.ok && paused.resourceType === "Document" && !shownAsPage(reply.status, viewerResponseHeaders(reply.headers))) {
    reply = { ok: false, code: "download", message: "The app answered a page with a file to save" };
  }

  if (reply.ok) {
    const answer = await viewerAnswer(reply.headers, reply.bodyB64, paused.resourceType);
    await devtools(tabId, "Fetch.fulfillRequest", {
      requestId: paused.requestId,
      responseCode: reply.status,
      responseHeaders: answer.headers,
      body: answer.body,
    }, binding);
    return;
  }
  await answerFailed(tabId, paused.requestId, binding, reply);
}

/** A request that got no answer from the app: its error page, in the words of the page that opened the tab. */
async function answerFailed(tabId: number, requestId: string, binding: ViewerBinding, reply: Extract<HttpRequestReply, { ok: false }>): Promise<void> {
  const { page } = binding;
  const gone = UNREACHABLE_CODES.has(reply.code);
  // As on the Desktop: the person reads a sentence in their language, the engine's English goes to the console.
  if (!gone && !reply.shown) console.warn("Service request failed:", reply.code, reply.message);
  // The contact's machine answered in place of their app: the peer said why, from this side (viewerWords.ts).
  const html = reply.shown ? errorPage(reply.shown, reply.shown.text) : errorPage(page, gone ? page.unreachable : page.failed);
  await devtools(tabId, "Fetch.fulfillRequest", {
    requestId,
    responseCode: reply.status ?? (gone ? 503 : 502),
    responseHeaders: [
      { name: "content-type", value: "text/html; charset=utf-8" },
      { name: "cache-control", value: "no-store" },
      { name: "x-ghostly-error", value: reply.code },
      { name: "content-security-policy", value: OWN_PAGE_CSP },
    ],
    body: toBase64(utf8Encode(html)),
  }, binding);
}

/** A request the document took (`ViewerTaken`) whose answer never came: its document went away meanwhile. */
const LOST = Symbol("lost");
type PeerAnswer = HttpRequestReply | null | typeof LOST;

/** A request a peer may already have sent is sent again only when sending it twice does what sending it once does. */
const RESENDABLE = new Set(["GET", "HEAD"]);

/** A waiting ask: `taken` once the document said so, then the answer once it comes (or the port closes). */
interface Waiting {
  taken: boolean;
  answer: (answer: PeerAnswer) => void;
}

/**
 * The port the requests go to the peer on, opened once per document (`VIEWER_PORT`): a `runtime.sendMessage` reaches
 * every page of the extension too, and each app tab read every request, its body included, only to drop it.
 */
let viewerPort: { port: chrome.runtime.Port; waiting: Map<number, Waiting> } | null = null;
let nextAsk = 0;

/**
 * The peer's answer; null when no peer took the request: no document, one whose script does not listen yet, one that
 * went away before taking it (a switch closes it), or one whose peer stopped for good; `LOST` when the document took
 * it and went away before the answer, so it may have reached the contact. The next ask opens the port again.
 */
function askPeer(request: HttpRequest): Promise<PeerAnswer> {
  if (!viewerPort) {
    const opened = { port: chrome.runtime.connect({ name: VIEWER_PORT }), waiting: new Map<number, Waiting>() };
    viewerPort = opened;
    opened.port.onMessage.addListener((message: ViewerReply | ViewerTaken) => {
      const ask = opened.waiting.get(message.id);
      if (!ask) return;
      if ("taken" in message) {
        ask.taken = true;
        return;
      }
      ask.answer(message.reply);
      opened.waiting.delete(message.id);
    });
    opened.port.onDisconnect.addListener(() => {
      // "Receiving end does not exist" when no document listens: what the null below says.
      void chrome.runtime.lastError;
      if (viewerPort === opened) viewerPort = null;
      for (const ask of opened.waiting.values()) ask.answer(ask.taken ? LOST : null);
      opened.waiting.clear();
    });
  }
  const { port, waiting } = viewerPort;
  const id = nextAsk++;
  return new Promise((resolve) => {
    waiting.set(id, { taken: false, answer: resolve });
    try {
      port.postMessage({ id, request } satisfies ViewerAsk);
    } catch {
      // Disconnected before its `onDisconnect` ran: the next ask opens another.
      if (viewerPort?.port === port) viewerPort = null;
      waiting.delete(id);
      resolve(null);
    }
  });
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const { tabId } = source;
  if (tabId === undefined) return;

  if (method === "Fetch.requestPaused") {
    fulfill(tabId, params as unknown as PausedRequest).catch(() => {
      // tab closed or debugger detached mid-request
    });
  } else if (method === "Page.frameNavigated") {
    // Once the tab leaves the virtual origin there is nothing left to serve, and it is no viewer any more.
    const { frame } = params as { frame: { parentId?: string; url: string } };
    if (frame.parentId || frame.url === "about:blank" || parseViewerUrl(frame.url)) return;
    // Still the app's origin at an address no closer finds (a `blob:` it made): the app goes with the tab.
    const close = isViewerOrigin(frame.url);
    void forget(tabId)
      .then(() => chrome.debugger.detach({ tabId }).catch(() => {}))
      .then(() => (close ? chrome.tabs.remove(tabId).catch(() => {}) : undefined));
  } else if (method === "Page.windowOpen") {
    const { url, userGesture } = params as { url?: unknown; userGesture?: unknown };
    openOutside(tabId, url, userGesture).catch(() => {});
  }
});

// The person cancelled Chrome's "started debugging" bar, or the tab went away: the binding goes with the debugger.
chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) void forget(source.tabId);
});
