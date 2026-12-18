import { parseLocalTarget } from "@ghostly/core";
import { localAccessPattern } from "@ghostly/browser/host";
import { databaseExists } from "@ghostly/browser/backup/database";
import { listProfiles, namespaceOf } from "../../ui/src/lib/profiles";
import { databaseFor, pageNamespace } from "./profile";
import { ALLOWED_PREFIX, allowedKey, allowedOrigins, allowLocalOrigin, disallowLocalOrigin } from "./localAllowList";

/**
 * Chrome's optional host permissions for this machine's apps (`http://127.0.0.1/*`). One is granted per host, for
 * every port of it, and every profile of the extension has the same ones: a pattern goes back only once no app any
 * profile shares is at that host, whatever its port. The three loopback names go as one host (`localAccessPatterns`).
 */

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/**
 * What Allow asks Chrome for, and gives back, for `pattern`: a loopback name's comes with the other two's, same scheme.
 * An app shared at `localhost:3400` may redirect to its own base URL on `127.0.0.1:3400`; the peer follows it, and
 * without that host's permission CORS fails the hop before its answer is read. The peer still starts a request only at
 * an address on its profile's list (localAllowList.ts), and keeps a redirect's answer only for the same app.
 */
export function localAccessPatterns(pattern: string): string[] {
  const url = new URL(pattern);
  return LOOPBACK.includes(url.hostname) ? LOOPBACK.map((name) => `${url.protocol}//${name}/*`) : [pattern];
}

/** The apps one profile shares, read from its peer database (`services`, kept unsealed) without starting it. */
async function sharedTargets(dbName: string): Promise<string[]> {
  if (!(await databaseExists(dbName))) return [];
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains("services")) return [];
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction("services", "readonly").objectStore("services").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return rows.map((row) => (row as { target?: unknown } | null)?.target).filter((t): t is string => typeof t === "string");
  } finally {
    db.close();
  }
}

/** The patterns some app of some profile on the list still needs. Throws when a profile could not be read. */
async function patternsInUse(): Promise<Set<string>> {
  const used = new Set<string>();
  for (const profile of listProfiles()) {
    for (const target of await sharedTargets(databaseFor(namespaceOf(profile.id)))) {
      try {
        for (const pattern of localAccessPatterns(localAccessPattern(parseLocalTarget(target).origin))) used.add(pattern);
      } catch { /* a target that no longer parses needs nothing */ }
    }
  }
  return used;
}

/**
 * The Web Lock (the extension's origin: every page, the worker and the offscreen document share it) under which a page
 * reads the apps and gives a pattern back, and under which a share checks its pattern and adds its app. Without it,
 * a share in another tab, answered at once while the pattern is still granted, adds its app between the read and the
 * remove, and the remove takes the access that app needs. Never held over a prompt: the share asks before taking it.
 */
const LOCK = "ghostly-local-access";

async function locked<T>(task: () => Promise<T>): Promise<T> {
  // Every context of the extension has `navigator.locks` (Chrome 69); a test or a context without it runs unordered.
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? await locks.request(LOCK, task) : task();
}

/**
 * Gives back those of `patterns` (with their loopback siblings) that Chrome holds and no profile needs. A profile that
 * could not be read keeps them all: asking again costs a prompt.
 */
function release(patterns: string[]): Promise<void> {
  if (!patterns.length) return Promise.resolve();
  return locked(async () => {
    let used: Set<string>;
    try { used = await patternsInUse(); } catch { return; }
    const { origins = [] } = await chrome.permissions.getAll();
    const held = new Set(origins);
    const unused = [...new Set(patterns.flatMap(localAccessPatterns))].filter((pattern) => held.has(pattern) && !used.has(pattern));
    if (unused.length) await chrome.permissions.remove({ origins: unused });
  });
}

/** Puts `origin` on profile `ns`'s list (localAllowList.ts) while no prune of the lists runs in the middle. */
export function allowLocalAccess(ns: string, origin: string): Promise<void> {
  return locked(() => allowLocalOrigin(ns, origin));
}

/**
 * A share's `addService`, once Chrome said yes to `pattern`: run while no page can give the pattern back, and only if
 * Chrome still holds it (another tab may have given it back after the yes). False: it was not run, ask again. The
 * address goes on this page's profile's list next to its app, so a prune in another tab sees both or neither: one
 * that read the apps before the app and the list after the Allow would take it off again.
 */
export function withLocalAccess(pattern: string, origin: string, task: () => Promise<void>): Promise<boolean> {
  return locked(async () => {
    if (!(await chrome.permissions.contains({ origins: localAccessPatterns(pattern) }))) return false;
    await allowLocalOrigin(pageNamespace(), origin);
    await task();
    return true;
  });
}

/**
 * The last app of this page's profile at `origin` went (`removeService`): off its list (localAllowList.ts), and its host's
 * pattern, if nothing else is there. Under the lock a share allows and adds its app in, and only while none of the
 * profile's apps is at `origin` then: a share in another tab at the same address, between the remove and this, found it
 * still allowed, and its app would be refused to every contact. A profile that could not be read keeps it.
 */
export async function forgetLocalAccess(origin: string): Promise<void> {
  const ns = pageNamespace();
  await locked(async () => {
    const shared = await sharedTargets(databaseFor(ns)).catch(() => null);
    if (!shared || shared.some((target) => { try { return parseLocalTarget(target).origin === origin; } catch { return false; } })) return;
    await disallowLocalOrigin(ns, origin);
  });
  await release([localAccessPattern(origin)]);
}

/**
 * Each listed profile keeps only the addresses it still shares an app at; a profile gone keeps none. Under the lock a
 * share allows and adds its app in, and each list is read again right before it is written, losing only what was pruned.
 */
function pruneAllowed(): Promise<void> {
  return locked(async () => {
    const pruned = new Map<string, Set<string>>();
    for (const profile of listProfiles()) {
      const ns = namespaceOf(profile.id);
      const shared = new Set<string>();
      for (const target of await sharedTargets(databaseFor(ns))) {
        try { shared.add(parseLocalTarget(target).origin); } catch { /* a target that no longer parses is reached nowhere */ }
      }
      pruned.set(ns, new Set((await allowedOrigins(ns)).filter((origin) => !shared.has(origin))));
    }
    const kept: Record<string, string[]> = {};
    for (const [ns, drop] of pruned) {
      const list = await allowedOrigins(ns);
      if (list.some((origin) => drop.has(origin))) kept[allowedKey(ns)] = list.filter((origin) => !drop.has(origin));
    }
    const listed = new Set([...pruned.keys()].map(allowedKey));
    const gone = Object.keys(await chrome.storage.local.get(null)).filter((key) => key.startsWith(ALLOWED_PREFIX) && !listed.has(key));
    if (Object.keys(kept).length) await chrome.storage.local.set(kept);
    if (gone.length) await chrome.storage.local.remove(gone);
  });
}

/** A profile's apps all went (Clear all data, a profile deleted): every local pattern Chrome granted and nobody needs. */
export async function releaseUnusedLocalAccess(): Promise<void> {
  // A profile that could not be read loses nothing it allowed: what it keeps still needs Chrome's permission too.
  await pruneAllowed().catch(() => {});
  const local = new Set(chrome.runtime.getManifest().optional_host_permissions ?? []);
  const { origins = [] } = await chrome.permissions.getAll();
  await release(origins.filter((pattern) => local.has(pattern)));
}
