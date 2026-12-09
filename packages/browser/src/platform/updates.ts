import type { UpdatePlatform } from "../../../../apps/ui/src/lib/updates";
import { RELEASES_URL } from "../../../../apps/ui/src/lib/settings";
import { getBrowserHost } from "../host";

/**
 * Browser clients: the host knows where its own new versions are published
 * and what applying one means there — a reload in the web app, a download for
 * an unpacked extension. A host that says nothing has no updater at all, and
 * the UI stays quiet.
 */
export const updatePlatform: UpdatePlatform | null = {
  get downloadUrl() {
    return getBrowserHost().updates?.downloadUrl ?? RELEASES_URL;
  },
  check: () => getBrowserHost().updates?.check() ?? Promise.resolve(null),
  install: (update, onProgress) => {
    const updates = getBrowserHost().updates;
    if (!updates) throw new Error("This client cannot install updates");
    return updates.install(update, onProgress);
  },
  onBuildGone: (listener) => getBrowserHost().updates?.onBuildGone?.(listener) ?? (() => {}),
  reload: async () => {
    const updates = getBrowserHost().updates;
    if (updates?.reload) await updates.reload();
    else location.reload();
  },
};
