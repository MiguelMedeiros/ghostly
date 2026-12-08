import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { BUNDLE_URL, FakeNet, PINNED_URL, STORE_KEY, STORE_URL, apps, appRows, bundle, bundleIds, emptyProfile, keyOf, listing, signer, storeFiles } from "./appsSupport";
import type { InstalledApp } from "../src/engine/apps";
// covers: apps.engine.installed

/*
 * A newer version's Install by URL, whose screen named no store, does not end a store pin made while its files were
 * written (the same version taken again from a store's listing in another tab): the screen is shown again first.
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

const record = async () => (await appRows())[0] as InstalledApp;

describe("a store pin made while a newer version's files are written", () => {
  it("stops that Install: the screen is shown again first, naming the store", async () => {
    // v1 installed by URL; a store the person added lists v1 at another URL.
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    net.put(PINNED_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    await net.putStore(await storeFiles({ apps: [listing(v1, [PINNED_URL])] }));
    await store.addStore({ url: STORE_URL });
    // v2 by URL, its screen drawn while the app is pinned to no store: it names none.
    const v2 = await bundle({ sequence: 2, sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v2.bytes);
    const screen = await store.preview({ url: BUNDLE_URL });
    expect(screen).toMatchObject({ install: "update" });
    expect(screen).not.toHaveProperty("leavesStore");

    // Once v2's files are written, right before its record is: v1 taken again from the store's listing (another tab).
    const engine = store as unknown as { putAppIfUnchanged: (app: InstalledApp, ...rest: unknown[]) => Promise<boolean> };
    const write = engine.putAppIfUnchanged.bind(store);
    let pinned = false;
    engine.putAppIfUnchanged = async (app, ...rest) => {
      if (!pinned && app.digest === v2.digest) {
        pinned = true;
        const listed = await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
        await store.install({ stage: listed.stage, digest: v1.digest, grant: ["chat"] });
        expect((await record()).store).toBe(keyOf(STORE_KEY));
      }
      return write(app, ...rest);
    };

    await expect(store.install({ stage: screen.stage, digest: v2.digest, grant: ["chat"] })).rejects.toThrow(/^store-changed: /);
    expect(pinned).toBe(true);
    const now = await record();
    expect(now).toMatchObject({ sequence: 1, digest: v1.digest, store: keyOf(STORE_KEY) });
    expect(await bundleIds(), "v2's files are not left").toEqual([`app-${v1.digest}`]);

    // Read again, the screen says so, and its Install ends the pin as said.
    const again = await store.preview({ url: BUNDLE_URL });
    expect(again.leavesStore).toEqual({ key: keyOf(STORE_KEY), name: "Test store" });
    await store.install({ stage: again.stage, digest: v2.digest, grant: ["chat"] });
    expect(await record()).toMatchObject({ sequence: 2, digest: v2.digest });
    expect((await record()).store).toBeUndefined();
  });

  it("is still written when the record's pin stays as it was", async () => {
    // Pinned from the start: v2 from the same store's listing keeps it, and a write nobody raced goes through at once.
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(PINNED_URL, v1.bytes);
    await net.putStore(await storeFiles({ apps: [listing(v1, [PINNED_URL])] }));
    const store = apps(net);
    await store.addStore({ url: STORE_URL });
    const first = await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
    await store.install({ stage: first.stage, digest: v1.digest, grant: ["chat"] });
    const v2 = await bundle({ sequence: 2, sources: [BUNDLE_URL] });
    const PINNED_2 = `https://cdn.jsdelivr.net/gh/ana/chess@${"b".repeat(40)}/app.ghostlyapp`;
    net.put(PINNED_2, v2.bytes);
    await net.putStore(await storeFiles({ sequence: 2, apps: [listing(v2, [PINNED_2])] }));
    await store.refreshStores();
    const engine = store as unknown as { putAppIfUnchanged: (...a: unknown[]) => Promise<boolean> };
    const write = engine.putAppIfUnchanged.bind(store);
    let writes = 0;
    engine.putAppIfUnchanged = async (...a) => { writes += 1; return write(...a); };
    const screen = await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
    await store.install({ stage: screen.stage, digest: v2.digest, grant: ["chat"] });
    expect(writes).toBe(1);
    expect(await record()).toMatchObject({ sequence: 2, digest: v2.digest, store: keyOf(STORE_KEY) });
  });
});

describe("a store pin made while the same version is taken from another store's listing", () => {
  it("is not overwritten: the screen is shown again first, naming the store pinned meanwhile", async () => {
    // v1 installed by URL, pinned to no store; two stores the person added both list it.
    const OTHER = signer("other store");
    const OTHER_URL = "https://raw.githubusercontent.com/other/store/HEAD/ghostly-store.json";
    const OTHER_PINNED = `https://cdn.jsdelivr.net/gh/ana/chess@${"c".repeat(40)}/app.ghostlyapp`;
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    net.put(PINNED_URL, v1.bytes);
    net.put(OTHER_PINNED, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    await net.putStore(await storeFiles({ apps: [listing(v1, [PINNED_URL])] }));
    await store.addStore({ url: STORE_URL });
    await net.putStore(await storeFiles({ by: OTHER, name: "Other store", apps: [listing(v1, [OTHER_PINNED])] }), OTHER_URL);
    await store.addStore({ url: OTHER_URL });
    // The first store's screen, drawn while the app is pinned to no store: it ends no store's hold.
    const screen = await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
    expect(screen).toMatchObject({ install: "same" });
    expect(screen).not.toHaveProperty("leavesStore");

    // Right before its pin is written, the other store's listing is taken (another tab): the app is pinned to it.
    const engine = store as unknown as { putAppIfUnchanged: (app: InstalledApp, ...rest: unknown[]) => Promise<boolean> };
    const write = engine.putAppIfUnchanged.bind(store);
    let pinned = false;
    engine.putAppIfUnchanged = async (app, ...rest) => {
      if (!pinned && app.store === keyOf(STORE_KEY)) {
        pinned = true;
        const listed = await store.preview({ store: keyOf(OTHER), ref: v1.ref });
        await store.install({ stage: listed.stage, digest: v1.digest, grant: ["chat"] });
        expect((await record()).store).toBe(keyOf(OTHER));
      }
      return write(app, ...rest);
    };

    await expect(store.install({ stage: screen.stage, digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^store-changed: /);
    expect(pinned).toBe(true);
    expect((await record()).store, "the pin made meanwhile stays").toBe(keyOf(OTHER));

    // Read again, the screen says it ends the other store's hold, and its Install moves the pin as said.
    const again = await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
    expect(again.leavesStore).toMatchObject({ key: keyOf(OTHER), name: "Other store", to: keyOf(STORE_KEY) });
    await store.install({ stage: again.stage, digest: v1.digest, grant: ["chat"] });
    expect(await record()).toMatchObject({ sequence: 1, digest: v1.digest, store: keyOf(STORE_KEY) });
  });
});
