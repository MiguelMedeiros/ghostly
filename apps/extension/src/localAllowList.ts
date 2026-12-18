import { webLocalFetch, type LocalFetch } from "@ghostly/core";
import { localAccessPattern } from "@ghostly/browser/host";
import type { RuntimeMessage } from "./messages";

/**
 * The exact addresses (`http://localhost:3400`) a profile's person allowed in this browser, by a click: the only ones
 * its peer reaches for a contact. Kept in `storage.local`, outside the profile, so neither a backup restored nor a
 * profile moved here brings any; Chrome's permission, for the whole host and every profile, is not enough alone.
 *
 * Read and written by the pages and the worker. The offscreen document, where the peer runs, has `chrome.runtime` and
 * nothing else of Chrome's: its peer asks the worker (`allowedLocalFetch`).
 */
export const ALLOWED_PREFIX = "localAccessAllowed:";
export const allowedKey = (ns: string) => `${ALLOWED_PREFIX}${ns}`;

/**
 * The Web Lock (the extension's origin: every page, the worker and the offscreen document share it) under which a page
 * reads the apps and gives a pattern back, under which a share checks its pattern and adds its app, and under which the
 * worker takes a host Chrome no longer grants off the lists. Without it, a share in another tab, answered at once while
 * the pattern is still granted, adds its app between the read and the remove, and the remove takes the access that app
 * needs. Never held over a prompt: the share asks before taking it.
 */
const LOCK = "ghostly-local-access";

export async function locked<T>(task: () => Promise<T>): Promise<T> {
  // Every context of the extension has `navigator.locks` (Chrome 69); a test or a context without it runs unordered.
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? await locks.request(LOCK, task) : task();
}

export async function allowedOrigins(ns: string): Promise<string[]> {
  const list = (await chrome.storage.local.get(allowedKey(ns)))[allowedKey(ns)];
  return Array.isArray(list) ? list.filter((o): o is string => typeof o === "string") : [];
}

/** The person allowed `origin` for profile `ns` (Chrome's prompt said yes to its host). */
export async function allowLocalOrigin(ns: string, origin: string): Promise<void> {
  const list = await allowedOrigins(ns);
  if (!list.includes(origin)) await chrome.storage.local.set({ [allowedKey(ns)]: [...list, origin] });
}

/** Takes `origin` off profile `ns`'s list. */
export async function disallowLocalOrigin(ns: string, origin: string): Promise<void> {
  const list = await allowedOrigins(ns);
  if (list.includes(origin)) await chrome.storage.local.set({ [allowedKey(ns)]: list.filter((o) => o !== origin) });
}

/**
 * The patterns Chrome took back whose addresses may still be on a list, once per take-back not finished: none of them
 * is reached meanwhile. Written by the worker alone, one change at a time (`withdrawing`).
 */
const WITHDRAWN = "localAccessWithdrawn";

async function withdrawn(): Promise<string[]> {
  const list = (await chrome.storage.local.get(WITHDRAWN))[WITHDRAWN];
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string") : [];
}

let withdrawing: Promise<unknown> = Promise.resolve();

function markWithdrawn(change: (list: string[]) => string[]): Promise<void> {
  const run = withdrawing.then(async () => { await chrome.storage.local.set({ [WITHDRAWN]: change(await withdrawn()) }); });
  withdrawing = run.catch(() => {});
  return run;
}

/** Each of `done` once off `list`: a take-back of the same pattern that came since stays. */
function without(list: string[], done: string[]): string[] {
  const left = [...list];
  for (const pattern of done) {
    const at = left.indexOf(pattern);
    if (at >= 0) left.splice(at, 1);
  }
  return left;
}

/**
 * Chrome no longer grants `patterns` (its site access taken back): every profile's addresses there go, not only the
 * running one's. Chrome grants a host for every profile at once, so one profile's later Allow would otherwise bring back
 * another's without its person's click. The patterns are marked withdrawn at once, and the lists are written under the
 * lock (an Allow in a tab between the read and the write was lost): until then no address there answers allowed, even
 * once Chrome grants the host again.
 */
export async function disallowLocalPatterns(patterns: string[]): Promise<void> {
  await markWithdrawn((list) => [...list, ...patterns]);
  try {
    await locked(async () => {
      const gone = new Set(patterns);
      const atGone = (origin: string) => { try { return gone.has(localAccessPattern(origin)); } catch { return false; } };
      const lists = await chrome.storage.local.get(null);
      const kept: Record<string, string[]> = {};
      for (const [key, list] of Object.entries(lists)) {
        if (!key.startsWith(ALLOWED_PREFIX) || !Array.isArray(list)) continue;
        if (list.some((origin) => typeof origin === "string" && atGone(origin))) kept[key] = list.filter((origin): origin is string => typeof origin === "string" && !atGone(origin));
      }
      if (Object.keys(kept).length) await chrome.storage.local.set(kept);
    });
  } finally {
    await markWithdrawn((list) => without(list, patterns));
  }
}

/** The worker started again: the take-backs the last one marked and did not finish are finished. */
export async function finishDisallowing(): Promise<void> {
  const left = await withdrawn();
  if (left.length) await disallowLocalPatterns([...new Set(left)]).finally(() => markWithdrawn((list) => without(list, left)));
}

/** May profile `ns`'s peer reach `origin` for a contact: allowed here by its person, and Chrome still grants the host. */
export async function localOriginAllowed(ns: string, origin: string): Promise<boolean> {
  if (!(await allowedOrigins(ns)).includes(origin)) return false;
  const pattern = localAccessPattern(origin);
  if ((await withdrawn()).includes(pattern)) return false;
  return chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
}

/**
 * The offscreen peer's `localFetch` for profile `ns`: the worker says whether the address is allowed (`localOriginAllowed`,
 * background.ts), and one not allowed, or no answer, is never reached.
 */
export const allowedLocalFetch = (ns: string): LocalFetch => async (request) => {
  const origin = new URL(request.url).origin;
  const allowed = await chrome.runtime.sendMessage({ target: "background", type: "local-access-allowed", profile: ns, origin } satisfies RuntimeMessage).catch(() => false);
  if (allowed !== true) throw new Error("That local address is not allowed in this browser");
  return webLocalFetch(request);
};
