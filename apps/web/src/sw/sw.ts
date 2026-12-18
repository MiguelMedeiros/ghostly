/**
 * Ghostly's service worker (web app only). Built on its own into `/sw.js` by `apps/web/pwa.ts`, which fills in the
 * build id and the list of files to precache.
 *
 * - The app shell comes from the cache of the version this worker was built with, so the app opens offline
 *   and a deploy never swaps the code under a running chat. A new worker installs in the background and
 *   waits; it takes over when the user presses Reload on "New version" (the page says `skip-waiting`), or
 *   once no tab of the app is left.
 * - Nothing else is stored: `policy.ts` lets only the build's own files into the cache.
 * - What another app shares into Ghostly arrives here as a POST, is held in memory (never in a cache) until
 *   the app's page asks for it, and is dropped after `SHARE_HOLD_MS` if nobody does.
 * - The same script, registered again at `/push/<profile>/`, is that profile's push worker: it controls no
 *   page and caches nothing, and only shows wake-ups (WISP 401 § Wake-up push). A scope per profile gives each
 *   profile a push subscription of its own, so contacts of two profiles cannot tell they share a browser.
 */
import { CACHE_PREFIX, SHARED_ROUTE, assetAnswer, carriedOver, classify, installList, languageFiles, precacheMode, pushNotice, pushScopeProfile, quietWakeNotice, quietWakeTag, readShare, readShareBody, TOO_LARGE_SHARE, type SharedItem } from "./policy";
import { readWakeEntry, readWakeText, type WakeText } from "./wakeStore";
import { readPushDeviceView } from "./deviceState";
import { deviceNoticeWords } from "./deviceWords";
import { takeWakeSlot } from "./wakeLimit";
import { readWake } from "../../../../packages/core/src/pairedWake";
import { MAX_HELD_SHARES, OPEN_ASK_MS, OPEN_BACK_MS, SHARE_HOLD_MS, SHARE_LOCK_LOOK_MS, type ChatTaken, type FromWorker, type ToWorker, type WindowSays } from "./messages";

declare const __SW_BUILD__: string;
declare const __SW_PRECACHE__: string[];
/** The files of each language but English, left out of `__SW_PRECACHE__`: the install takes the person's own (`installList`). */
declare const __SW_LANGUAGES__: Record<string, string[]>;
/** The build's other hashed files, kept on their first use (`asset`): the install takes them from an older cache only. */
declare const __SW_LAZY__: string[];

// The few worker APIs used here, typed locally: the web app's tsconfig has the DOM library, not WebWorker's.
interface ExtendableEvent extends Event { waitUntil(promise: Promise<unknown>): void }
interface FetchEvent extends ExtendableEvent { request: Request; respondWith(response: Promise<Response> | Response): void }
interface WindowClient { id: string; url: string; focused?: boolean; visibilityState?: string; postMessage(message: FromWorker, transfer?: Transferable[]): void; focus?(): Promise<WindowClient> }
interface PushEvent extends ExtendableEvent { data: { text(): string } | null }
interface Shown { data: unknown; close(): void }
interface NotificationEvent extends ExtendableEvent { notification: Shown }
interface MessageEvent_ extends ExtendableEvent { data: unknown; source: WindowClient | null }
interface WorkerScope {
  location: Location;
  /** Web Locks, where the browser has them in workers: who holds which lock, by window id. */
  navigator?: { locks?: { query(): Promise<{ held?: { name?: string; clientId?: string }[] }> } };
  skipWaiting(): Promise<void>;
  registration: {
    scope: string;
    /** A newer worker of this registration, installing or installed and waiting (the one activating is neither). */
    installing?: object | null;
    waiting?: object | null;
    showNotification(title: string, options: object): Promise<void>;
    getNotifications(filter?: { tag?: string }): Promise<Shown[]>;
  };
  clients: {
    claim(): Promise<void>;
    matchAll(options: { type: "window"; includeUncontrolled?: boolean }): Promise<WindowClient[]>;
    openWindow(url: string): Promise<WindowClient | null>;
  };
  addEventListener(type: "install" | "activate", listener: (event: ExtendableEvent) => void): void;
  addEventListener(type: "push", listener: (event: PushEvent) => void): void;
  addEventListener(type: "notificationclick", listener: (event: NotificationEvent) => void): void;
  addEventListener(type: "fetch", listener: (event: FetchEvent) => void): void;
  addEventListener(type: "message", listener: (event: MessageEvent_) => void): void;
}
const worker = self as unknown as WorkerScope;

const CACHE = CACHE_PREFIX + __SW_BUILD__;
const PRECACHED = new Set(__SW_PRECACHE__);
/** The profile this worker wakes, when it is a push worker (`/push/<profile>/`); null for the app's own. */
const PUSH_PROFILE = pushScopeProfile(worker.registration.scope);

worker.addEventListener("install", (event) => {
  if (PUSH_PROFILE !== null) return;
  event.waitUntil((async () => {
    // What the caches of earlier builds hold, and which holds it.
    const older = (await caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE);
    const held = new Map<string, string>();
    for (const name of older) for (const request of await (await caches.open(name)).keys()) held.set(new URL(request.url).pathname, name);
    // The languages the person reads in: the browser's, and those a page of the previous build fetched into its cache.
    const list = installList(__SW_PRECACHE__, __SW_LANGUAGES__, navigator.languages?.length ? navigator.languages : [navigator.language], [...held.keys()]);
    const cache = await caches.open(CACHE);
    // The hashed files an earlier build's cache holds, from there (`carriedOver`).
    const carried = new Set(await carryOver(cache, carriedOver(list, __SW_LAZY__, held), held));
    // The rest: the page and the files beside it past the browser's HTTP cache; the hashed files from it when it has them.
    await cache.addAll(list.filter((path) => !carried.has(path)).map((path) => new Request(path, { cache: precacheMode(path) })));
  })());
});

worker.addEventListener("activate", (event) => {
  // Only ever active on a first install, after Reload (the page reloads at once), or with no tab open. Another
  // tab of the old build, taken here with its files deleted, reloads into this one (`followNewVersion`).
  if (PUSH_PROFILE !== null) return;
  event.waitUntil((async () => {
    const names = await caches.keys();
    // A newer worker installing or waiting behind this one (a later deploy found while this one waited, and the last
    // tab closed): one of these caches is its own, maybe still filling. Deleted, its install would finish into a
    // cache that is gone, and once it took over no cache would be left: the app would not open offline until the
    // next deploy. The other builds' caches are left to its activation, which deletes all but its own. Read after
    // the names: a cache listed is one whose worker started installing before, so is installing, waiting or failed.
    if (worker.registration.installing || worker.registration.waiting) { await worker.clients.claim(); return; }
    await Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE).map((name) => caches.delete(name)));
    await worker.clients.claim();
  })());
});

/** Puts each of `paths` in `cache` from the older cache `held` names for it: the paths it could, the others to download. */
async function carryOver(cache: Cache, paths: readonly string[], held: ReadonlyMap<string, string>): Promise<string[]> {
  const done = await Promise.all(paths.map(async (path) => {
    try {
      // Gone meanwhile (another tab's new worker deleted that cache): downloaded as any other.
      const kept = await caches.match(path, { cacheName: held.get(path) });
      if (!kept) return null;
      await cache.put(path, kept);
      return path;
    } catch {
      return null;
    }
  }));
  return done.filter((path): path is string => path !== null);
}

/**
 * Keeps in this build's cache those of `paths` it does not hold yet: the files of the language a page reads in
 * (`keep-language`). One that cannot be fetched now (offline, gone) is left out; the page says it again at its next start.
 */
async function keepLanguage(paths: readonly string[]): Promise<void> {
  if (!paths.length) return;
  const cache = await caches.open(CACHE);
  await Promise.all(paths.map(async (path) => {
    try {
      if (!(await cache.match(path))) await cache.add(new Request(path, { cache: precacheMode(path) }));
    } catch { /* left for the next start */ }
  }));
}

async function fromCache(key: string, request: Request): Promise<Response> {
  const cached = await caches.match(key, { cacheName: CACHE });
  return cached ?? fetch(request);
}

/** A build file that was not precached: kept once fetched. Only whole, same-origin answers. */
async function asset(key: string, request: Request, event: ExtendableEvent): Promise<Response> {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(key);
  if (cached) return cached;
  const response = await fetch(request);
  // Answered at once and stored behind it: `put` settles with the last byte, and these are the wasm modules (2 to
  // 12 MiB) the page compiles while they arrive. A 404 means a deploy replaced this build and the file is gone, so
  // the open pages are told to look for the new version now, instead of hours later at their next check.
  const verdict = assetAnswer(response);
  if (verdict === "store") event.waitUntil(cache.put(key, response.clone()).catch(() => {}));
  else if (verdict === "gone") event.waitUntil(tellBuildGone());
  return response;
}

/** Told once per life of this worker: a wallet's Try again asks for the same gone file, and the pages already know. */
let toldGone = false;

/** Every open page of the app is told a file of its build is gone: it checks for the new version at once. */
async function tellBuildGone(): Promise<void> {
  if (toldGone) return;
  toldGone = true;
  const all = await worker.clients.matchAll({ type: "window" });
  for (const client of all) client.postMessage({ type: "build-gone" });
}

// ---------- share target ----------

/**
 * A share held. `for`: the profile of the tab opened for it, once that tab asked to forward it (`share-forward`), or the
 * one a page gave it back for (`share-keep`: the profile it switches to); from then on only a page of that profile gets it. Null: a tab that did not say its profile. `waits`: no page of it was
 * there to forward it to (none yet, or this worker restarted and forgot them): the first that says it is there gets it.
 */
type Held = { item: SharedItem; done: () => void; kept: boolean; for?: string | null; waits?: boolean };

/**
 * The shares held for the page that asks, oldest first. Any website can post to the share target, so a share never
 * takes the place of one that waits: it waits behind it, and one past `MAX_HELD_SHARES` is dropped. Those a page gave
 * back (`kept`) waited in its picker before any posted since: they go first.
 */
let held: Held[] = [];
/** Shares dropped past `MAX_HELD_SHARES` since a page last took those held: that page is told how many. */
let dropped = 0;
/** The tabs that asked to forward the shares held now, and their profile: told once those are handed over (they say so), or dropped. */
let forwarding: { client: WindowClient; profile: string | null }[] = [];

/** Whether a page of `profile` may take `entry`: no tab said whose it is yet, or one of that profile did (or did not say its own). */
const isFor = (entry: Held, profile: string | null | undefined) => entry.for === undefined || entry.for === null || entry.for === profile;
/** Whether `entry` is one a tab of `profile` asked to forward. */
const claimed = (entry: Held, profile: string | null) => entry.for !== undefined && isFor(entry, profile);
/**
 * The app's pages that take shares (they hold the peer), by window id: their profile, when they were last in front,
 * and the holder of their peer lock as Web Locks names it (Chromium's is not the window id).
 */
const sharePages = new Map<string, { profile: string; at: number; lock?: string }>();
let inFront = 0;

/**
 * Holds a share for the page that asks for it, behind those held before; `done` once it is taken or dropped. Full, one
 * a page gives back waited before any posted since: the newest of those is dropped in its place.
 */
function hold(item: SharedItem, done: () => void, kept = false, profile?: string): void {
  if (held.length >= MAX_HELD_SHARES) {
    const newest = kept ? held.filter((other) => !other.kept).pop() : undefined;
    dropped += 1;
    if (!newest) { done(); return; }
    held = held.filter((other) => other !== newest);
    // A tab that asked to forward it, and has no other held, hears it is gone: it would say "Sharing…" for good.
    tellForwarding({ type: "share-none" });
    newest.done();
  }
  const entry: Held = { item, done, kept, ...(profile !== undefined && { for: profile }) };
  held.splice(kept ? held.filter((other) => other.kept).length : held.length, 0, entry);
  setTimeout(() => {
    if (!held.includes(entry)) return;
    held = held.filter((other) => other !== entry);
    if (!held.length) dropped = 0;
    tellForwarding({ type: "share-none" });
    done();
  }, SHARE_HOLD_MS);
}

/**
 * The shares held that `client` may take (`takes`), handed to it in the order they came; the last says how many could
 * not be kept. False: none was.
 */
function handOver(client: WindowClient, takes: (entry: Held) => boolean): boolean {
  const taken = held.filter(takes);
  if (!taken.length) return false;
  const lost = dropped;
  held = held.filter((entry) => !taken.includes(entry));
  dropped = 0;
  taken.forEach(({ item }, at) => client.postMessage({ type: "share", item, ...(lost > 0 && at === taken.length - 1 && { dropped: lost }) } satisfies FromWorker));
  for (const { done } of taken) done();
  // The tab that asked for them took them itself (it is the app now): nothing went elsewhere to tell it about.
  forwarding = forwarding.filter((asked) => asked.client.id !== client.id);
  tellForwarding({ type: "share-forwarded" });
  return true;
}

/**
 * The holders of a profile's peer lock (`ghostly-peer`, `ghostly-peer-<ns>`): the app's live pages, as each said it is
 * named (`share-here`). The browser lets go of it by itself when a page dies or is closed, which a page that goes does
 * not always get to say. Null: this browser has no Web Locks in workers, or would not answer.
 */
async function peerHolders(): Promise<Set<string> | null> {
  const locks = worker.navigator?.locks;
  if (!locks) return null;
  const state = await locks.query().catch(() => null);
  if (!state) return null;
  const peers = (state.held ?? []).filter(({ name }) => name === "ghostly-peer" || name?.startsWith("ghostly-peer-"));
  return new Set(peers.flatMap(({ clientId }) => (clientId ? [clientId] : [])));
}

/**
 * The window a share `source` asks to forward goes to now: the app's page of the same profile that was in front last,
 * of those that hold their peer's lock. Never every window of the origin, and never another profile's: a share is the
 * person's, for the profile they opened it in.
 */
async function forwardTarget(source: WindowClient, profile: string | null): Promise<WindowClient | undefined> {
  const [all, holders] = await Promise.all([worker.clients.matchAll({ type: "window" }), peerHolders()]);
  const open = new Set(all.map((client) => client.id));
  for (const id of sharePages.keys()) if (!open.has(id)) sharePages.delete(id);
  return all
    .filter((client) => client.id !== source.id && sharePages.has(client.id))
    .filter((client) => {
      const page = sharePages.get(client.id)!;
      return (profile === null || page.profile === profile) && (holders === null || (page.lock !== undefined && holders.has(page.lock)));
    })
    .sort((a, b) => sharePages.get(b.id)!.at - sharePages.get(a.id)!.at)[0];
}

/**
 * The windows no page said `share-here` from in this worker's life are asked where they are: one that takes shares
 * says it again. The browser stops an idle worker and starts it afresh, with `sharePages` empty, while the app's page
 * stays open and says it otherwise only when it comes to the front.
 */
async function askSharePages(source: WindowClient): Promise<void> {
  const all = await worker.clients.matchAll({ type: "window" });
  for (const client of all) if (client.id !== source.id && !sharePages.has(client.id)) client.postMessage({ type: "share-where" } satisfies FromWorker);
}

/**
 * Hands the shares held to the app's page `source` asks for, once that page held its lock on two looks
 * `SHARE_LOCK_LOOK_MS` apart: a share into the same window replaced a page that holds it a moment longer as it goes.
 * None on the first look: the windows are asked where they are (`askSharePages`), and looked at again. Still none:
 * the shares stay held, for whichever page asks next (`source`, once it is the app, or one of the profile that says it
 * is there).
 */
async function forward(source: WindowClient, profile: string | null): Promise<void> {
  let before: string | undefined;
  let asked = false;
  let looks = 3;
  for (let look = 0; look < looks; look++) {
    if (look) await new Promise((resolve) => setTimeout(resolve, SHARE_LOCK_LOOK_MS));
    if (!held.some((entry) => claimed(entry, profile))) return;
    const to = await forwardTarget(source, profile);
    if (!held.some((entry) => claimed(entry, profile))) return;
    if (!to && !asked) {
      // The page that answers holds its lock on two looks after this one, as any other.
      asked = true;
      looks += 1;
      await askSharePages(source);
      continue;
    }
    if (!to) break;
    if (to.id === before) { handOver(to, (entry) => claimed(entry, profile)); return; }
    before = to.id;
  }
  for (const entry of held) if (claimed(entry, profile)) entry.waits = true;
}

/** The tabs that asked for a forward hear what came of it, once none they asked for is held any more. */
function tellForwarding(message: FromWorker): void {
  const told = forwarding.filter((asked) => !held.some((entry) => claimed(entry, asked.profile)));
  forwarding = forwarding.filter((asked) => !told.includes(asked));
  for (const { client } of told) client.postMessage(message);
}

function share(event: FetchEvent): void {
  let done = () => {};
  const delivered = new Promise<void>((resolve) => { done = resolve; });
  event.respondWith((async () => {
    try {
      // Read with a cap before it is parsed: `formData()` alone would hold a body of any size in memory.
      // A larger one is held all the same, as a share with nothing in it but that it was too large: the picker says so.
      const body = await readShareBody(event.request);
      const type = event.request.headers.get("content-type") ?? "";
      const item = body ? readShare(await new Response(body, { headers: { "content-type": type } }).formData()) : TOO_LARGE_SHARE;
      hold(item, done);
    } catch {
      done();
    }
    return Response.redirect(SHARED_ROUTE, 303);
  })());
  // The worker stays up while the share waits, so what is held in memory is not lost with it.
  event.waitUntil(delivered);
}

worker.addEventListener("message", (event) => {
  const message = event.data as ToWorker | null;
  if (!message || typeof message !== "object") return;
  if (message.type === "skip-waiting") { void worker.skipWaiting(); return; }
  if (message.type === "keep-language") {
    if (PUSH_PROFILE !== null) return;
    event.waitUntil(keepLanguage(languageFiles(__SW_LANGUAGES__, message.language)));
    return;
  }
  if (message.type === "open-notification") {
    if (PUSH_PROFILE === null || typeof message.tag !== "string") return;
    event.waitUntil(worker.registration.getNotifications({ tag: message.tag }).then(([shown]) => (shown ? openFrom(shown) : undefined)));
    return;
  }
  if (message.type === "share-keep") {
    if (PUSH_PROFILE !== null || !message.item || typeof message.item !== "object") return;
    // Those it counted as not kept are told to the next page all the same, with any dropped here.
    const lost = message.dropped;
    if (typeof lost === "number" && Number.isSafeInteger(lost) && lost > 0) dropped += lost;
    // Only a page of the profile it was given back for takes it: a profile switch carries it to that one, and a tab of
    // the profile left that takes over meanwhile would send it as that profile.
    const profile = typeof message.profile === "string" ? message.profile : undefined;
    // The worker stays up while it waits again, as a share just posted does.
    event.waitUntil(new Promise<void>((resolve) => hold(message.item, resolve, true, profile)));
    return;
  }
  const source = event.source;
  if (!source) return;
  if (message.type === "share-ready") {
    // Never a share a tab of another profile asked to forward: it would be sent as this page's profile.
    const profile = typeof message.profile === "string" ? message.profile : undefined;
    if (!handOver(source, (entry) => isFor(entry, profile))) source.postMessage({ type: "share-none" });
    return;
  }
  if (message.type === "share-here") {
    if (PUSH_PROFILE !== null || typeof message.profile !== "string") return;
    const { profile } = message;
    sharePages.set(source.id, { profile, at: ++inFront, ...(typeof message.lock === "string" && { lock: message.lock }) });
    handOver(source, (entry) => entry.waits === true && isFor(entry, profile));
    return;
  }
  if (message.type === "share-away") {
    // Gone before a forward could reach it (a share into its own window, which the tab opened for it waits behind):
    // the worker need not wait for its lock to go. Often never said (a phone kills the page): the lock decides then.
    sharePages.delete(source.id);
    return;
  }
  if (message.type === "share-forward") {
    const profile = typeof message.profile === "string" ? message.profile : null;
    // The shares no tab said whose they are yet are this one's, the tab opened for them: its profile's from now on.
    for (const entry of held) if (entry.for === undefined) entry.for = profile;
    if (!held.some((entry) => claimed(entry, profile))) { source.postMessage({ type: "share-none" }); return; }
    // It says "Sent" only once they are handed over: closed before, nothing would have asked for them again.
    if (!forwarding.some((asked) => asked.client.id === source.id)) forwarding.push({ client: source, profile });
    event.waitUntil(forward(source, profile));
  }
});

// ---------- fetch ----------

worker.addEventListener("fetch", (event) => {
  if (PUSH_PROFILE !== null) return;
  const { request } = event;
  const route = classify(
    { method: request.method, url: request.url, mode: request.mode, range: request.headers.has("range") },
    worker.location.origin,
    PRECACHED,
  );
  if (route === "pass") return;
  if (route === "share") { share(event); return; }
  const key = new URL(request.url).pathname;
  if (route === "shell") event.respondWith(fromCache("/", request));
  else if (route === "precache") event.respondWith(fromCache(key, request));
  else event.respondWith(asset(key, request, event));
});

// ---------- wake-up push ----------

/** The windows showing the app (its page, any screen): they belong to the app's own worker, not to this one. */
async function appWindows(): Promise<WindowClient[]> {
  const all = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
  return all.filter((client) => { try { return ["/", "/index.html"].includes(new URL(client.url).pathname); } catch { return false; } });
}

/**
 * Whether `profile`'s app is on screen: a window in front (focused or visible) that runs this profile and holds its
 * peer, where a wake-up's message arrives by itself. A window of another profile does not count: a window runs one
 * profile, so this one runs nowhere there and its notice must show. Only the windows in front are asked what they run
 * (`open-ask`, all at once, so the push waits at most `OPEN_ASK_MS` before its notice); one that does not answer in
 * time (a page of an older build, or busy) counts as on screen, as every window in front did before.
 */
async function profileOnScreen(profile: string): Promise<boolean> {
  const inFront = (await appWindows()).filter((client) => client.focused || client.visibilityState === "visible");
  if (!inFront.length) return false;
  const said = await Promise.all(inFront.map(askWindow));
  return said.some((says) => says === null || (says.peer && says.profile === profile));
}

/** Quiet: no sound, no vibration, nothing that stays up, and one notice per tag, replaced in place. */
function showQuiet(notice: { title: string; body: string; tag: string; data: unknown }): Promise<void> {
  return worker.registration.showNotification(notice.title, { body: notice.body, tag: notice.tag, data: notice.data, icon: "/icon-192.png", badge: "/icon-192.png", silent: true, renotify: false, requireInteraction: false });
}

/**
 * A notice of the profile that says something is up: the quiet one a push with nothing to say left there goes, so the
 * system's list holds the notice that tells, not an empty "Ghostly" beside it. Never throws: the push already showed
 * its notice, and a failure here must not make it show the quiet one again.
 */
async function closeQuietNotice(profile: string): Promise<void> {
  const shown = await worker.registration.getNotifications({ tag: quietWakeTag(profile) }).catch(() => []);
  for (const notice of shown) { try { notice.close(); } catch { /* gone already */ } }
}

/**
 * What one push shows: true once a notice is up, false when this push has nothing of its own to show (not a wake-up, a
 * token this profile does not know, a muted chat, this profile's app on screen, one inside the gap after its notice was
 * dismissed).
 */
async function showWake(profile: string, body: string | undefined, appVisible: boolean, text: WakeText | undefined): Promise<boolean> {
  const wake = readWake(body);
  if (!wake) return false;
  const found = await readWakeEntry(profile, wake.token).catch(() => undefined);
  const now = Date.now();
  // In a profile on several devices the worker reads the device state itself (WISP 06 § Push and the phone): a device
  // that is not the active one shows the quiet notices, and a wake-up from another of the person's devices says so.
  const device = await readPushDeviceView(text?.db).catch(() => null);
  // A device that was never active may have no words of a page yet: the browser's language, not English, until one writes them.
  const words = { ...deviceNoticeWords(navigator.languages?.length ? navigator.languages : [navigator.language]), ...text };
  const notice = pushNotice(wake, found, device, { now, appVisible, profile, text: words });
  if (!notice) return false;
  if (notice.quiet) {
    await showQuiet(notice);
    return true;
  }
  const options = { body: notice.body, tag: notice.tag, data: notice.data, icon: "/icon-192.png", badge: "/icon-192.png", requireInteraction: notice.call };
  // A device asking for a handoff may ask again soon (its own limit is one per 30 s): it is counted like a call. An
  // online notice has its own count (one per 30 minutes), apart from messages and calls.
  if (!(await takeWakeSlot(profile, wake.token, wake.kind === "online" ? "online" : notice.call || wake.kind === "device", now))) {
    // Too soon after this token's last one (`WAKE_NOTICE_GAP_MS`): no new notice and no sound. The one still on
    // screen is shown again, silently; a dismissed one stays gone.
    const [shown] = await worker.registration.getNotifications({ tag: notice.tag });
    if (!shown) return false;
    await worker.registration.showNotification(notice.title, { ...options, renotify: false, silent: true });
    await closeQuietNotice(profile);
    return true;
  }
  // A call stays until it is answered or dismissed, and buzzes again: a web app cannot ring like a phone call.
  await worker.registration.showNotification(notice.title, {
    ...options, renotify: notice.call, ...(notice.call && { vibrate: [300, 200, 300, 200, 300] }),
  });
  await closeQuietNotice(profile);
  return true;
}

worker.addEventListener("push", (event) => {
  if (PUSH_PROFILE === null) return;
  const profile = PUSH_PROFILE;
  event.waitUntil((async () => {
    const appVisible = await profileOnScreen(profile).catch(() => false);
    const text = await readWakeText(profile).catch(() => undefined);
    if (await showWake(profile, event.data?.text(), appVisible, text).catch(() => false)) return;
    // Every push shows something: one that shows nothing counts against the subscription (Safari ends it after a few,
    // Firefox once its quota is spent), and then no contact can wake this profile until the app is opened. Anyone who
    // holds it could send such pushes on purpose. So one quiet notice of the profile, replaced in place: any number of
    // them leave one on screen. With the app on screen it goes away at once (it is live: nothing to tell).
    const notice = quietWakeNotice(profile, text?.title);
    await showQuiet(notice);
    if (appVisible) for (const shown of await worker.registration.getNotifications({ tag: notice.tag })) shown.close();
  })());
});

/** What a window of the app says it runs; null when it does not answer in time (a page of an older build, or frozen). */
function askWindow(client: WindowClient): Promise<WindowSays | null> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (said: WindowSays | null) => { clearTimeout(timer); channel.port1.close(); resolve(said); };
    const timer = setTimeout(() => done(null), OPEN_ASK_MS);
    channel.port1.onmessage = ({ data }: MessageEvent<Partial<WindowSays> | null>) =>
      done(typeof data?.profile === "string" && typeof data.peer === "boolean" ? { profile: data.profile, peer: data.peer } : null);
    try { client.postMessage({ type: "open-ask" }, [channel.port2]); } catch { done(null); }
  });
}

/** Tells a window it only guessed at (`silent`) to open the chat; false when it hands it back, null when it says nothing within `wait`. */
function tellSilent(client: WindowClient, message: Extract<FromWorker, { type: "open-chat" }>, wait: number): Promise<boolean | null> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (taken: boolean | null) => { clearTimeout(timer); channel.port1.close(); resolve(taken); };
    const timer = setTimeout(() => done(null), wait);
    channel.port1.onmessage = ({ data }: MessageEvent<Partial<ChatTaken> | null>) => done(typeof data?.taken === "boolean" ? data.taken : null);
    try { client.postMessage({ ...message, silent: true }, [channel.port2]); } catch { done(null); }
  });
}

/**
 * Whether a window holds `profile`'s peer lock (`ghostly-peer`, `ghostly-peer-<ns>`), named after the database its page
 * wrote in the wake text (`ghostly`, `ghostly_<ns>`): what a frozen tab cannot say. Null when the worker cannot tell (no
 * Web Locks in this browser's workers, or no page of the profile wrote its database name yet).
 */
async function profileRuns(profile: string): Promise<boolean | null> {
  const db = (await readWakeText(profile).catch(() => undefined))?.db;
  const lock = db === "ghostly" ? "ghostly-peer" : db?.startsWith("ghostly_") ? `ghostly-peer-${db.slice("ghostly_".length)}` : null;
  const locks = worker.navigator?.locks;
  if (!lock || !locks) return null;
  const state = await locks.query().catch(() => null);
  return state ? (state.held ?? []).some(({ name }) => name === lock) : null;
}

/**
 * A tap on a wake-up: the window that runs the notice's profile and holds its peer comes forward on that chat, the one
 * in front first. Never a tab waiting behind another (it opens nothing), and never another profile's window (it would
 * switch away from the profile it runs). No such window: the first window that does not say what it runs (a page of the
 * build before this one, or a frozen or busy one) gets it; none of those either, or that one turns out to run another
 * profile's peer (it hands the chat back): a new one opens there.
 */
async function openFrom(notification: Shown): Promise<void> {
  notification.close();
  const data = notification.data as { path?: unknown; profile?: unknown } | null;
  if (typeof data?.path !== "string" || typeof data.profile !== "string") return;
  const message = { type: "open-chat", path: data.path, profile: data.profile } as const satisfies FromWorker;
  const windows = await appWindows();
  const said = await Promise.all(windows.map(askWindow));
  const ours = windows.filter((_, i) => said[i]?.peer && said[i].profile === data.profile);
  const open = ours.find((client) => client.focused || client.visibilityState === "visible") ?? ours[0];
  if (open) {
    await open.focus?.().catch(() => undefined);
    open.postMessage(message);
    return;
  }
  // None says it runs the profile, but one said nothing: it may be the profile's own, frozen or busy, so it gets the chat
  // rather than a new window stuck behind its lock. It may as well be another profile's: that one hands the chat back,
  // and the chat goes to a new window. A tap lets the worker focus a window or open one, not both (Chromium refuses the
  // second), so it is told before it is focused: one that hands the chat back has not spent the tap. Only a hidden page
  // can be frozen, and it answers nothing until focusing unfreezes it (the message waits for it): that one is focused
  // after `OPEN_ASK_MS`; one on screen is busy, and has `OPEN_BACK_MS` to answer. A frozen tab of another profile would
  // say so only once focused, with the tap spent: when no window holds the profile's peer lock, it is not the profile's,
  // and the new window opens without it.
  const silent = windows.find((_, i) => !said[i]);
  if (silent && (await profileRuns(data.profile)) !== false) {
    const onScreen = silent.focused || silent.visibilityState === "visible";
    if ((await tellSilent(silent, message, onScreen ? OPEN_BACK_MS : OPEN_ASK_MS)) !== false) {
      await silent.focus?.().catch(() => undefined);
      return;
    }
  }
  // A new window of the app: it takes the chat (and the profile) from this message once it has started.
  const opened = await worker.clients.openWindow(`/#${data.path}`);
  opened?.postMessage(message);
}

worker.addEventListener("notificationclick", (event) => {
  event.waitUntil(openFrom(event.notification));
});
