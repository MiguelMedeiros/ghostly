// covers: apps.engine.installed
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppListing } from "@ghostly/core";
import type { Apps } from "../src/engine/apps";
import { FakeNet, PUBLISHER, REPO, STORE_URL, apps, bundle, emptyProfile, keyOf, listing, storeFiles, type Built } from "./appsSupport";

/*
 * A store lists up to 4096 apps (`APP_STORE_LIMITS.apps`), almost all of them ones the person did not install. Each
 * installed app looks up only its own listing: the Apps list (`listedBy`) and the update check of an app installed by
 * link went through every listing of every store for each installed app (500 apps x 20 stores x 4096 listings: a list
 * took 340-500 ms).
 */

const OTHERS = 300;

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

async function installThree(): Promise<{ store: Apps; built: Built[] }> {
  const store = apps(net);
  const built: Built[] = [];
  for (let i = 0; i < 3; i++) {
    const url = `${REPO}/app${i}.ghostlyapp`;
    const one = await bundle({ name: `app${i}`, sources: [url] });
    net.put(url, one.bytes);
    await store.preview({ url });
    await store.install({ digest: one.digest, grant: ["chat"] });
    built.push(one);
  }
  return { store, built };
}

/** Counts each read of a listing in the stores' held indexes from now on. */
async function countListingReads(store: Apps): Promise<() => number> {
  let reads = 0;
  const held = await (store as unknown as { records(): Promise<Map<string, { index?: { apps: AppListing[] } }>> }).records();
  for (const record of held.values()) {
    if (!record.index) continue;
    record.index.apps = new Proxy(record.index.apps, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
  }
  return () => reads;
}

describe("a store's listings of other apps", () => {
  it("are not gone through for each installed app: the Apps list and the update check look up each app's own", async () => {
    const { store, built } = await installThree();
    const others = Array.from({ length: OTHERS }, (_, i) => ({ ...listing(built[0]!), ref: `${keyOf(PUBLISHER)}/other-${i}` }));
    // app0 listed last, at the version installed: a scan for it goes through every other listing first.
    await net.putStore(await storeFiles({ apps: [...others, listing(built[0]!, [`${REPO}/app0.ghostlyapp`])] }));
    await store.addStore({ url: STORE_URL });
    const reads = await countListingReads(store);

    const listed = await store.list();
    await store.list();
    await store.checkUpdates();
    expect(reads(), "two lists and an update check").toBeLessThanOrEqual(OTHERS + 1);

    // What each app's own listing says still holds.
    expect(listed.find((a) => a.ref === built[0]!.ref)!.listedBy.map((s) => s.name)).toEqual(["Test store"]);
    expect(listed.find((a) => a.ref === built[1]!.ref)!.listedBy).toEqual([]);
    expect(listed.find((a) => a.ref === built[2]!.ref)!.listedBy).toEqual([]);
  }, 120_000);
});
