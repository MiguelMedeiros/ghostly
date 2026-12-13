import type { UiPlatformAdapter } from "../../../../apps/ui/src/lib/platformHost";
import { cryptoPlatform } from "./crypto";
import { pkarrPlatform } from "./pkarr";
import { servicesPlatform } from "./services";
import { updatePlatform } from "./updates";
import { useBackgroundPoller } from "./useBackgroundPoller";
import { useChat } from "./useChat";

/**
 * Creates a typed `UiPlatformAdapter` backed by the shared `@ghostly/browser` peer.
 * Web, Extension, Desktop, and UI tests pass this adapter to `registerPlatformHost()`.
 */
export function createBrowserPlatformHost(name = "browser-peer"): UiPlatformAdapter {
  return {
    name,
    services: servicesPlatform,
    updates: updatePlatform,
    useChat,
    useBackgroundPoller,
    pkarr: pkarrPlatform,
    crypto: cryptoPlatform,
  };
}

export const browserPlatformHost: UiPlatformAdapter = createBrowserPlatformHost();
