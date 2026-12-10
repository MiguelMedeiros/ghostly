import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Apps } from "../src/engine/apps";
import { lazyApps } from "../src/engine/lazyApps";
import { clearProfileStores, committed, openDb, store, STORES, wrap } from "../src/shared/idb";
import { FakeNet, emptyProfile } from "./appsSupport";
// covers: apps.engine.installed

const INSTALLED = "a".repeat(43);
const LEFTOVER = "A".repeat(43);

/** A profile with an app installed and a bundle no record names: the runtime loads at start, and its sweep has work. */
async function profileWithApp(): Promise<void> {
  await emptyProfile();
  await openDb();
  await committed((await store(STORES.apps, "readwrite")).put({ ref: "x", digest: INSTALLED, bytes: "idb" }));
  await committed((await store(STORES.settings, "readwrite")).put([LEFTOVER], "appBundles"));
}
const noted = async () => wrap((await store(STORES.settings, "readonly")).get("appBundles"));
const runtime = () => lazyApps({ fetcher: new FakeNet().fetch, fetchOnline: () => true, isChat: () => false, online: () => true });

afterEach(() => vi.restoreAllMocks());

describe("the lazy Mini-Apps runtime's start", () => {
  it("a stop while it starts reaches it: after Clear all data, its sweep writes nothing", async () => {
    await profileWithApp();
    // The sweep held after its reads, as on a slow device with many bundles.
    let reached!: () => void;
    const at = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const proto = Apps.prototype as unknown as { removeBundle(...args: unknown[]): Promise<void> };
    const removeBundle = proto.removeBundle;
    vi.spyOn(proto, "removeBundle").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      reached();
      await gate;
      return removeBundle.apply(this, args);
    });
    const apps = runtime();
    const started = apps.start();
    await at;
    // "Clear all data": the peer stops, then the store is emptied.
    apps.stop();
    await clearProfileStores();
    release();
    await started;
    expect(await noted()).toBeUndefined();
  });

  it("a start that failed (a refused write) leaves the apps calls answering", async () => {
    await profileWithApp();
    vi.spyOn(Apps.prototype, "start").mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const apps = runtime();
    await apps.start().catch(() => {});
    // The Apps page's first read: it answers, from the runtime that failed to start, not another one started again.
    await expect(apps.listStores()).resolves.toEqual([]);
    expect(Apps.prototype.start).toHaveBeenCalledTimes(1);
    apps.stop();
  });
});
