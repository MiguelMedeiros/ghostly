import { getBrowserHost } from "../host";
import type { IdentityFetch } from "./contract";
import { boundedIdentityFetch } from "./verify";

/**
 * Whether Ghostly's network is on, as the UI sees it (Settings' switch, limited mode), and, where no browser host says
 * it, how the lookups reach the network (the CLI's daemon: its engine's `identityFetch`). The UI and the CLI set them.
 * Here, not in a provider, so setting it does not load the providers. Until it is set, nothing is asked.
 */
let networkOn: () => boolean = () => false;
let ownFetch: typeof fetch | undefined;
export function setUiNetworkSource(read: () => boolean, fetcher?: typeof fetch): void { networkOn = read; ownFetch = fetcher; }

const hostFetch = (): typeof fetch | undefined => {
  if (ownFetch) return ownFetch;
  try { return getBrowserHost().identityFetch; } catch { return undefined; }
};

/**
 * The identity lookups the UI runs itself (a DID or Pubky card's Look up, the add dialog's DID preview and checks, a
 * Bluesky account looked up before signing in): as the engine's own, only while Ghostly's network is on, and through
 * the host's identity fetch where it has one (Ghostly Desktop's, from Rust: public addresses only, no proxy). The
 * profile's own Pkarr relays are read with the page's fetch, as the engine reads them.
 */
export const uiIdentityFetch: IdentityFetch = boundedIdentityFetch({
  online: () => globalThis.navigator?.onLine !== false && networkOn(),
  fetcher: (...request) => (hostFetch() ?? globalThis.fetch)(...request),
  relayFetcher: (...request) => globalThis.fetch(...request),
});
