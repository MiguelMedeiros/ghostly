import { updatePlatform } from "./platformHost";

/**
 * Reloads the app, but only into a page the server answers for: a reload with no connection leaves the browser's own
 * error page, and no app at all. Settles with `false`, without reloading, while the server is out of reach.
 *
 * The way out once a part of the app (a file of its own) failed to load: Chromium keeps a failed import for as long as
 * the page lives, so asking for the file again there cannot bring it. Firefox and Safari ask the server again.
 *
 * `to`: the address (`#/scan`) the app comes back on, where what the reload was for is open again. Put in place of the
 * current one without the router seeing it, so nothing opens before the reload.
 *
 * Through the platform's own reload where it has one: on the web, a deploy that took the part's file away leaves the
 * old service worker answering a plain reload with the same old build, so the new one takes over first.
 */
export async function reloadIfServed(to?: string): Promise<boolean> {
  try {
    if (!(await fetch(location.pathname, { method: "HEAD", cache: "no-store" })).ok) return false;
  } catch { return false; /* no connection yet */ }
  if (to) history.replaceState(history.state, "", to);
  if (updatePlatform?.reload) await updatePlatform.reload();
  else location.reload();
  return true;
}
