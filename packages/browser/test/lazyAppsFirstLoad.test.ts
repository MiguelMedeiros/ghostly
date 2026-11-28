import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_STORE_KEY, DEFAULT_STORE_URL } from "../src/engine/appDefaults";
import { clearProfileStores, committed, openDb, store, STORES, wrap } from "../src/shared/idb";
import { fileBytes, resetFileBytes } from "../src/shared/fileBytes";
// covers: apps.engine.installed, apps.engine.stores

const evaluated = vi.hoisted(() => [] as string[]);
vi.mock("../src/engine/apps", async (original) => {
  evaluated.push("engine/apps");
  return original();
});
vi.mock("../src/engine/appFetch", async (original) => {
  evaluated.push("engine/appFetch");
  return original();
});

describe("lazy Mini-Apps runtime in GhostlyNode", () => {
  it("starts a chat profile without evaluating engine/apps or engine/appFetch, seeds default stores, and loads on demand", async () => {
    resetFileBytes();
    await openDb();
    await clearProfileStores();

    const { GhostlyNode } = await import("../src/engine/node");
    expect(evaluated).toEqual([]);

    const node = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() },
      { automaticWallets: false, apps: true },
    );
    await node["appStore"].start();
    await expect(node["appChatRunnable"]("yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo/chess")).resolves.toBeUndefined();
    expect(evaluated).toEqual([]);

    const seeded = await wrap<{ key: string; url: string; preloaded?: boolean } | undefined>(
      (await store(STORES.appStores, "readonly")).get(DEFAULT_STORE_KEY),
    );
    expect(seeded).toMatchObject({ key: DEFAULT_STORE_KEY, url: DEFAULT_STORE_URL, preloaded: true });

    const stores = await node.appStoreList();
    expect(evaluated).toEqual(["engine/apps", "engine/appFetch"]);
    expect(stores).toMatchObject([{ key: DEFAULT_STORE_KEY, url: DEFAULT_STORE_URL, preloaded: true }]);
    await node.shutdown();
  });

  it("loads engine/apps at startup when leftover noted bundles need sweeping", async () => {
    const { FakeNet, bundle, bundleIds, emptyProfile } = await import("./appsSupport");
    await emptyProfile();
    const net = new FakeNet();
    const v1 = await bundle();
    const files = await fileBytes();
    await files.append(`app-${v1.digest}`, 0, v1.bytes);
    await openDb();
    await committed((await store(STORES.settings, "readwrite")).put([v1.digest], "appBundles"));

    const { lazyApps } = await import("../src/engine/lazyApps");
    const runtime = lazyApps({
      fetcher: net.fetcher,
      fetchOnline: () => true,
      isChat: () => false,
      online: () => true,
    });
    await runtime.start();
    expect(await bundleIds()).toEqual([]);
    runtime.stop();
  });
});
