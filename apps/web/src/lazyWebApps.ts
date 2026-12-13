import { CHAT_CLOSED, LOCKED, chatDeletedSince, lockedSince, setAppOpener, setLinkedFiles, type AppOpener } from "../../ui/src/lib/apps/open";
import type { LinkedFilesHost } from "../../ui/src/lib/platform";
import type { Translate } from "../../ui/src/locales/translate";

/**
 * Registers lazy `LinkedFilesHost` and `AppOpener` hooks on web startup so `useAppsState()` knows
 * Mini-Apps can run here without pulling `webOpener`, `broker`, `webFiles`, `ChatAppPanel`, or
 * `apps/errors` into the first-load bundle.
 */
export function installLazyWebApps(profileTranslator: () => Translate): void {
  let loaded: { linkedFiles: LinkedFilesHost; open: AppOpener } | null = null;
  let loading: Promise<{ linkedFiles: LinkedFilesHost; open: AppOpener }> | null = null;

  const ensure = (): Promise<{ linkedFiles: LinkedFilesHost; open: AppOpener }> => {
    if (loaded) return Promise.resolve(loaded);
    return loading ??= import("./webAppsRuntime").then(
      ({ createWebAppsRuntime }) => (loaded = createWebAppsRuntime(profileTranslator)),
      (error: unknown) => {
        loading = null;
        throw error;
      },
    );
  };

  setLinkedFiles({
    pick: async (ref, title, options, signal) => (await ensure()).linkedFiles.pick(ref, title, options, signal),
    list: async (ref, title, signal, ask) => (await ensure()).linkedFiles.list(ref, title, signal, ask),
    entry: async (ref, id) => {
      const { linkedFiles } = await ensure();
      return linkedFiles.entry ? linkedFiles.entry(ref, id) : null;
    },
    read: async (ref, id, offset, length) => (await ensure()).linkedFiles.read(ref, id, offset, length),
    forget: async (ref, id) => (await ensure()).linkedFiles.forget(ref, id),
  });

  setAppOpener((ref, linkId, options) => {
    if (loaded) return loaded.open(ref, linkId, options);
    const locked = lockedSince();
    const deleted = chatDeletedSince(linkId ?? null);
    return ensure().then((rt) => {
      if (locked()) throw new Error(LOCKED);
      if (deleted()) throw new Error(CHAT_CLOSED);
      return rt.open(ref, linkId, options);
    });
  });
}
