import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APP_STORES } from "../src/engine/appDefaults";
import { lazyApps } from "../src/engine/lazyApps";
import { STORES, openDb } from "../src/shared/idb";
import { BUNDLE_URL, FakeNet, appRows, apps, bundle, bundleIds, emptyProfile, rows, storageRows, storeFiles } from "./appsSupport";
// covers: apps.engine.storage, apps.engine.installed

/*
 * "Clear all data" stops the peer, then empties its store. A call to the apps runtime still on its way at the stop (an
 * app's storage write, a store's refresh, the update check, the default stores' seed) writes nothing after it: what it
 * wrote would be back in the emptied profile.
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});
afterEach(() => vi.restoreAllMocks());

describe("the apps runtime once stopped", () => {
  it("an app's storage write on its way writes no row", async () => {
    const app = await bundle();
    net.put(BUNDLE_URL, app.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: app.digest, grant: ["chat"] });
    const set = store.storageSet({ ref: app.ref, scope: "chat-1", key: "game", value: { moves: ["e4"] } });
    store.stop();
    await set.catch(() => {});
    expect(await storageRows()).toEqual([]);
  });

  it("a store's refresh on its way does not write the index it read", async () => {
    const url = "https://raw.githubusercontent.com/ghostly/store/HEAD/ghostly-store.json";
    await net.putStore(await storeFiles({ sequence: 1 }), url);
    const store = apps(net);
    const { key } = await store.addStore({ url });
    await net.putStore(await storeFiles({ sequence: 2 }), url);
    const refresh = store.refreshStores();
    store.stop();
    await refresh.catch(() => {});
    const [record] = await rows(STORES.appStores) as { key: string; index?: { sequence: number } }[];
    expect(record?.key).toBe(key);
    expect(record?.index?.sequence).toBe(1);
  });

  it("the update check on its way writes neither the new version's files nor its record", async () => {
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const before = await bundleIds();
    net.put(BUNDLE_URL, (await bundle({ sequence: 2, sources: [BUNDLE_URL] })).bytes);
    const check = store.checkUpdates();
    store.stop();
    await check.catch(() => {});
    expect((await appRows() as { digest: string }[]).map((a) => a.digest)).toEqual([v1.digest]);
    expect(await bundleIds()).toEqual(before);
  });

  it("the lazy runtime's seed of the default stores writes none once stopped", async () => {
    expect(DEFAULT_APP_STORES.length).toBeGreaterThan(0);
    await openDb();
    const runtime = lazyApps({ fetcher: net.fetch, fetchOnline: () => true, isChat: () => false, online: () => true });
    // Stopped while the seed reads whether the default store is there, as "Clear all data" may.
    const get = IDBObjectStore.prototype.get;
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, query: IDBValidKey | IDBKeyRange) {
      if (this.name === STORES.appStores) runtime.stop();
      return get.call(this, query);
    });
    await runtime.start();
    expect(await rows(STORES.appStores)).toEqual([]);
  });
});
