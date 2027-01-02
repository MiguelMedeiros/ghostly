import type { JsonValue } from "@ghostly/core";
import { STORES, committed, openDb, store, wrap } from "../shared/idb";
import { DEFAULT_APP_STORES, type BuiltInApp } from "./appDefaults";
import type {
  AppCheckResult,
  AppDataExport,
  AppDataExportText,
  AppFileAt,
  AppPreview,
  AppRunEntry,
  AppRunStatus,
  Apps,
  AppSource,
  AppStorePreview,
  AppStoreSummary,
  BuiltInAppOffer,
  InstalledAppView,
} from "./apps";

const APP_BUNDLES_KEY = "appBundles";

export interface LazyAppsOptions {
  fetcher?: typeof fetch;
  fetchOnline: () => boolean;
  isChat(scope: string): boolean;
  online(): boolean;
  checked?(results: AppCheckResult[], stores?: boolean): void;
  now?: () => number;
  readBuiltIn?(app: BuiltInApp): Promise<Uint8Array>;
}

async function hasStartupWork(): Promise<boolean> {
  const tx = (await openDb()).transaction([STORES.apps, STORES.settings], "readonly");
  const [count, kept] = await Promise.all([
    wrap<number>(tx.objectStore(STORES.apps).count()),
    wrap<unknown>(tx.objectStore(STORES.settings).get(APP_BUNDLES_KEY)),
  ]);
  return count > 0 || (Array.isArray(kept) && kept.length > 0);
}

/** Stopped meanwhile ("Clear all data" stops the peer, then empties the store): nothing is written after. */
async function seedDefaultStores(now: () => number, stopped: () => boolean): Promise<void> {
  for (const d of DEFAULT_APP_STORES) {
    const existing = await wrap<unknown>((await store(STORES.appStores, "readonly")).get(d.key));
    if (existing) continue;
    const records = await store(STORES.appStores, "readwrite");
    if (stopped()) return;
    await committed(records.put({ key: d.key, url: d.url, addedAt: now(), preloaded: true }));
  }
}

/**
 * Lazy wrapper around `Apps` (`engine/apps.ts` and `engine/appFetch.ts`): keeps the Mini-Apps store,
 * bundle parser, signature verifier, and revocation runtime out of the web app's first load until the
 * profile has an installed Mini-App (or leftover bundle to sweep) or a screen invokes an `app*` RPC.
 */
export function lazyApps(options: LazyAppsOptions) {
  let instance: Apps | undefined;
  let loading: Promise<Apps> | undefined;
  let started = false;
  let stopped = false;
  const forgottenScopes = new Set<string>();

  const ensure = (): Promise<Apps> => {
    if (instance) return Promise.resolve(instance);
    return loading ??= Promise.all([import("./apps"), import("./appFetch")]).then(async ([{ Apps }, { boundedAppFetch }]) => {
      const made = new Apps({
        fetch: boundedAppFetch({ fetcher: options.fetcher, online: options.fetchOnline }),
        isChat: options.isChat,
        online: options.online,
        checked: options.checked,
        ...(options.now && { now: options.now }),
        ...(options.readBuiltIn && { readBuiltIn: options.readBuiltIn }),
      });
      for (const scope of forgottenScopes) made.forgetScope(scope);
      forgottenScopes.clear();
      // Kept before it starts, as the eager one was: a stop while it starts reaches it ("Clear all data" stops the peer,
      // then empties the store, and its sweep writes nothing after), and a start that failed (a refused write) leaves
      // the installed apps answering, as when node.ts made `Apps` at once and let its start fail alone.
      instance = made;
      if (stopped) made.stop();
      else if (started) await made.start().catch((error: unknown) => console.warn("[apps] the apps runtime did not start", error));
      return made;
    }, (error: unknown) => {
      loading = undefined;
      throw error;
    });
  };

  return {
    async start(): Promise<void> {
      stopped = false;
      started = true;
      if (instance) { await instance.start(); return; }
      if (loading) { await ensure(); return; }
      if (await hasStartupWork()) {
        if (!stopped) await ensure();
        return;
      }
      if (!stopped) await seedDefaultStores(options.now ?? Date.now, () => stopped);
    },
    stop(): void {
      stopped = true;
      started = false;
      instance?.stop();
    },
    forgetScope(scope: string): void {
      if (instance) instance.forgetScope(scope);
      else if (loading) forgottenScopes.add(scope);
    },
    async chatRunnable(params: { ref: string; digest?: string }): Promise<void> {
      return (await ensure()).chatRunnable(params);
    },
    async runnable(params: { ref: string; digest?: string }): Promise<void> { return (await ensure()).runnable(params); },
    async list(): Promise<InstalledAppView[]> { return (await ensure()).list(); },
    async builtIns(): Promise<BuiltInAppOffer[]> { return (await ensure()).builtIns(); },
    async listStores(params?: { held?: unknown }): Promise<AppStoreSummary[]> { return (await ensure()).listStores(params); },
    async previewStore(params: { url: string }): Promise<AppStorePreview> { return (await ensure()).previewStore(params); },
    async addStore(params: { url: string; key?: string }): Promise<AppStoreSummary> { return (await ensure()).addStore(params); },
    async removeStore(params: { key: string }): Promise<void> { return (await ensure()).removeStore(params); },
    async refreshStores(params: { key?: string } = {}): Promise<AppStoreSummary[]> { return (await ensure()).refreshStores(params); },
    async preview(params: AppSource): Promise<AppPreview> { return (await ensure()).preview(params); },
    async install(params: { stage?: string; digest: string; grant: string[]; asks?: string[] }): Promise<InstalledAppView> { return (await ensure()).install(params); },
    async acceptUpdate(params: { ref: string; sequence?: number; added?: readonly string[] }): Promise<InstalledAppView> { return (await ensure()).acceptUpdate(params); },
    async checkUpdates(): Promise<AppCheckResult[]> { return (await ensure()).checkUpdates(); },
    async uninstall(params: { ref: string }): Promise<void> { return (await ensure()).uninstall(params); },
    async runCheck(params: { ref: string }): Promise<AppRunStatus> { return (await ensure()).runCheck(params); },
    async fetchFiles(params: { ref: string }): Promise<AppRunStatus> { return (await ensure()).fetchFiles(params); },
    async entry(params: { ref: string; runAnyway?: boolean }): Promise<AppRunEntry> { return (await ensure()).entry(params); },
    async file(params: { ref: string; path: string; digest?: string }): Promise<Uint8Array> { return (await ensure()).file(params); },
    async fileAt(params: { ref: string; path: string; digest?: string }): Promise<AppFileAt | null> { return (await ensure()).fileAt(params); },
    async storageGet(params: { ref: string; scope: string; key: string; digest?: string }): Promise<{ value: JsonValue } | null> { return (await ensure()).storageGet(params); },
    async storageSet(params: { ref: string; scope: string; key: string; value: unknown; digest?: string }): Promise<void> { return (await ensure()).storageSet(params); },
    async storageDelete(params: { ref: string; scope: string; key: string; digest?: string }): Promise<void> { return (await ensure()).storageDelete(params); },
    async storageKeys(params: { ref: string; scope: string; digest?: string }): Promise<string[]> { return (await ensure()).storageKeys(params); },
    async exportData(params: { ref: string }): Promise<AppDataExport[]> { return (await ensure()).exportData(params); },
    async exportDataText(params: { ref: string }): Promise<AppDataExportText[]> { return (await ensure()).exportDataText(params); },
  };
}

export type LazyApps = ReturnType<typeof lazyApps>;
