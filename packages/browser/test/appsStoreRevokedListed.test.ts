// covers: apps.engine.stores
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeNet, apps, bundle, emptyProfile, listing, revocation, storeFiles, STORE_URL } from "./appsSupport";

/*
 * A store's summary carries the versions its own index revokes, beside the ones it removed: the Apps page leaves them
 * out of its listing, as the website's store page does.
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

describe("a store's summary", () => {
  it("carries the revocations its index holds", async () => {
    const v1 = await bundle();
    const revoked = await revocation(v1.ref, [v1.digest]);
    await net.putStore(await storeFiles({ apps: [listing(v1)], revoked: [revoked] }));
    const store = apps(net);
    expect((await store.addStore({ url: STORE_URL })).revoked).toEqual([revoked]);
    const [listed] = await store.listStores();
    expect(listed!.apps).toEqual([listing(v1)]);
    expect(listed!.revoked).toEqual([revoked]);
  });

  it("carries none when its index revokes nothing", async () => {
    await net.putStore(await storeFiles());
    const store = apps(net);
    await store.addStore({ url: STORE_URL });
    expect((await store.listStores())[0]).not.toHaveProperty("revoked");
  });
});
