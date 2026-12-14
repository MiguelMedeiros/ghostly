// covers: apps.engine.stores
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { appsListed } from "@ghostly/core";
import { FakeNet, apps, bundle, emptyProfile, listing, revocation, storeFiles, STORE_URL } from "./appsSupport";

/*
 * A store's summary carries the versions its own index revokes, beside the ones it removed: the Apps page leaves them
 * out of its listing, as the website's store page does, and Add's preview counts only what that listing will show.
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

describe("a store's preview, before Add", () => {
  it("counts the listings the Apps page will show: not one its own index revokes", async () => {
    const chess = await bundle();
    const notes = await bundle({ name: "notes" });
    await net.putStore(await storeFiles({ apps: [listing(chess), listing(notes)], revoked: [await revocation(chess.ref, [chess.digest])] }));
    const store = apps(net);
    const preview = await store.previewStore({ url: STORE_URL });
    const added = await store.addStore({ url: STORE_URL });
    expect(preview.apps).toBe(1);
    expect(appsListed(added.apps, added.revoked ?? [])).toEqual([listing(notes)]);
  });

  it("a store whose every listing its index revokes is said to list none", async () => {
    const chess = await bundle();
    await net.putStore(await storeFiles({ apps: [listing(chess)], revoked: [await revocation(chess.ref, [chess.digest])] }));
    expect((await apps(net).previewStore({ url: STORE_URL })).apps).toBe(0);
  });

  it("a revocation of another version leaves the listing counted", async () => {
    const chess = await bundle({ sequence: 2 });
    const older = await bundle({ sequence: 1 });
    await net.putStore(await storeFiles({ apps: [listing(chess)], revoked: [await revocation(chess.ref, [older.digest])] }));
    expect((await apps(net).previewStore({ url: STORE_URL })).apps).toBe(1);
  });
});
