/**
 * Chrome's own sign-in window (`chrome.identity.launchWebAuthFlow`), for an identity proof's sign-in. Chrome gives
 * the extension no way to close it: a sign-in stopped in Ghostly leaves it open until the person closes it, and
 * finishing there then does nothing. `signInWindowOpen` says whether one is still open, so the page can tell the
 * person to close it. Opening the provider in a window of Ghostly's own instead would need the `tabs` or
 * `webNavigation` permission to see where it redirects.
 */
let open = 0;

/** Whether a sign-in window Ghostly opened is still open (Chrome has not answered yet). */
export const signInWindowOpen = (): boolean => open > 0;

/**
 * Opens `url` in Chrome's sign-in window once `granted` (the `identity` permission, asked for from the click) and
 * resolves with the address the provider redirected to. Cancelled, it rejects at once; the window stays open.
 */
export async function launchSignIn(url: string, granted: Promise<boolean>, signal: AbortSignal): Promise<string> {
  if (!(await granted)) throw new Error("Ghostly needs the sign-in permission for this.");
  signal.throwIfAborted();
  const cancelled = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("Sign-in cancelled")), { once: true }),
  );
  open += 1;
  const flow = chrome.identity.launchWebAuthFlow({ url, interactive: true }).finally(() => { open -= 1; });
  const redirected = await Promise.race([flow, cancelled]);
  if (!redirected) throw new Error("Sign-in was cancelled.");
  return redirected;
}
