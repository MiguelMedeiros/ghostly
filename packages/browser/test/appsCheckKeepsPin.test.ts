import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { BUNDLE_URL, FakeNet, PINNED_URL, STORE_KEY, STORE_URL, apps, appRows, bundle, bundleIds, emptyProfile, keyOf, listing, storeFiles } from "./appsSupport";
import type { InstalledApp } from "../src/engine/apps";
// covers: apps.engine.installed

/*
 * The same version installed from a store's listing while an update check runs pins the app to that store (WISP 1200
 * § Updates and rollback): the check, once it ends, does not write the record back without the pin, nor install a
 * version from the publisher's sources the store does not list.
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

/** The next request for `url` (a whole read when `whole`) waits until `release` is called; `asked` resolves once made. */
function hold(url: string, whole = false): { asked: Promise<void>; release: () => void } {
  const real = net.fetch.getMockImplementation()!;
  let release!: () => void;
  let asked!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const seen = new Promise<void>((resolve) => { asked = resolve; });
  let held = false;
  net.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!held && String(input) === url && !(whole && ((init?.headers ?? {}) as Record<string, string>).range)) {
      held = true;
      asked();
      await gate;
    }
    return real(input, init);
  });
  return { asked: seen, release };
}

/** v1 installed by URL (its sources: that URL); a store the person added lists v1 at another URL. */
async function installed() {
  const v1 = await bundle({ sources: [BUNDLE_URL] });
  net.put(BUNDLE_URL, v1.bytes);
  net.put(PINNED_URL, v1.bytes);
  const store = apps(net);
  await store.preview({ url: BUNDLE_URL });
  await store.install({ digest: v1.digest, grant: ["chat"] });
  await net.putStore(await storeFiles({ apps: [listing(v1, [PINNED_URL])] }));
  await store.addStore({ url: STORE_URL });
  return { v1, store };
}

/** The same version installed from the store's listing: the pin. */
async function pin(store: ReturnType<typeof apps>, v1: { ref: string; digest: string }) {
  await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
  await store.install({ digest: v1.digest, grant: ["chat"] });
}

const record = async () => (await appRows())[0] as InstalledApp;

describe("a store pin made while the update check runs", () => {
  it("is kept by the check's write, and the next check takes nothing from the sources", async () => {
    const { v1, store } = await installed();
    const held = hold(BUNDLE_URL);
    const check = store.checkUpdates();
    await held.asked;
    await pin(store, v1);
    expect((await record()).store).toBe(keyOf(STORE_KEY));
    held.release();
    await check;
    expect((await record()).store).toBe(keyOf(STORE_KEY));

    net.put(BUNDLE_URL, (await bundle({ sequence: 2, sources: [BUNDLE_URL] })).bytes);
    expect((await store.checkUpdates())[0]?.outcome).toBe("none");
    expect((await record()).sequence).toBe(1);
  });

  it("stops the check from installing a version from the sources the store does not list", async () => {
    const { v1, store } = await installed();
    net.put(BUNDLE_URL, (await bundle({ sequence: 2, sources: [BUNDLE_URL] })).bytes);
    const held = hold(BUNDLE_URL, true);
    const check = store.checkUpdates();
    await held.asked;
    await pin(store, v1);
    held.release();
    await check;
    const now = await record();
    expect(now.store).toBe(keyOf(STORE_KEY));
    expect(now.sequence).toBe(1);
  });
});

/*
 * A newer version waiting is kept only under the rule it was found under (as `versionRecord` keeps one only while the
 * store is unchanged): one the check found at the publisher's sources does not wait on a record pinned meanwhile to a
 * store that never listed it (Update would only say the store no longer lists it).
 */
describe("an update waiting that the check found while the app got pinned", () => {
  /** v1 by link, its sources serving v2 that asks for one more permission (it waits for the person). */
  async function asking() {
    const { v1, store } = await installed();
    const v2 = await bundle({ sequence: 2, sources: [BUNDLE_URL], permissions: ["chat", "name"] });
    net.put(BUNDLE_URL, v2.bytes);
    return { v1, v2, store };
  }

  it("does not wait on the record pinned meanwhile, and the check's mark still lands", async () => {
    const { v1, store } = await asking();
    const held = hold(BUNDLE_URL, true);
    const check = store.checkUpdates();
    await held.asked;
    await pin(store, v1);
    const pinned = await record();
    expect(pinned.checkedAt).toBeUndefined();
    held.release();
    expect((await check)[0]?.outcome).toBe("none");
    const now = await record();
    expect(now.store).toBe(keyOf(STORE_KEY));
    expect(now.sequence).toBe(1);
    expect(now.pending).toBeUndefined();
    expect(now.checkedAt).toBeDefined();
    // v2's files, written for the update that does not wait, go.
    expect(await bundleIds()).toHaveLength(1);
  });

  it("waits when nothing pinned the app meanwhile", async () => {
    const { store } = await asking();
    const held = hold(BUNDLE_URL, true);
    const check = store.checkUpdates();
    await held.asked;
    held.release();
    expect((await check)[0]?.outcome).toBe("ask");
    const now = await record();
    expect(now.store).toBeUndefined();
    expect(now.pending?.sequence).toBe(2);
    expect(await bundleIds()).toHaveLength(2);
  });

  it("waits when the app was pinned before the check to a store that lists it", async () => {
    const { v1, store } = await installed();
    await pin(store, v1);
    const v2 = await bundle({ sequence: 2, sources: [BUNDLE_URL], permissions: ["chat", "name"] });
    const V2_URL = `${PINNED_URL}.v2`;
    net.put(V2_URL, v2.bytes);
    await net.putStore(await storeFiles({ sequence: 2, apps: [listing(v2, [V2_URL])] }));
    await store.refreshStores();
    const held = hold(V2_URL, true);
    const check = store.checkUpdates();
    await held.asked;
    held.release();
    expect((await check)[0]?.outcome).toBe("ask");
    const now = await record();
    expect(now.store).toBe(keyOf(STORE_KEY));
    expect(now.pending).toMatchObject({ sequence: 2, digest: v2.digest });
  });
});
