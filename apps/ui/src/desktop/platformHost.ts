import { createBrowserPlatformHost } from "@ghostly/browser/platform/adapter";
import type { UiPlatformAdapter } from "../lib/platformHost";

/** Desktop UI platform adapter, registered at bootstrap in `apps/ui/src/main.tsx`. */
export const desktopPlatformHost: UiPlatformAdapter = createBrowserPlatformHost("desktop");
