import type { OidcHost } from "@ghostly/browser/host";
import { launchSignIn } from "./webAuthWindow";

/**
 * Sign-in for an identity proof through Chrome's own window
 * (`chrome.identity.launchWebAuthFlow`), which returns the provider's redirect
 * to `https://<extension id>.chromiumapp.org/oidc` without loading it. The
 * `identity` permission is optional and asked for on the first sign-in.
 */
export const extensionOidc: OidcHost = {
  platform: "extension",
  open() {
    // Before any await: Chrome only shows the permission prompt from a user gesture.
    const granted = chrome.permissions.request({ permissions: ["identity"] });
    return Promise.resolve({
      redirectUri: `https://${chrome.runtime.id}.chromiumapp.org/oidc`,
      authorize: (url, signal) => launchSignIn(url, granted, signal),
      // Chrome cannot close its sign-in window: the page tells the person to (BrowserHost.signInWindowOpen).
      close() {},
    });
  },
};
