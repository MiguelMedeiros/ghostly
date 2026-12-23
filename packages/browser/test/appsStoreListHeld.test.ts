import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeNet, STORE_URL, apps, bundle, emptyProfile, listing, storeFiles } from "./appsSupport";
// covers: apps.engine.stores

/*
 * The Apps page reads every store again as it opens, after each update check and each Refresh, Add or Remove. In Ghostly
 * Browser the answer crosses a port as JSON: every store's whole lists (up to 4,096 listings, removals and revocations
 * each) went over again though most reads find no store changed. The page names the lists it holds (`lists`), and a
 * store whose lists are still those is answered without them.
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

describe("the stores read with the lists the page holds", () => {
  it("a store whose lists are the ones held is answered without them, one whose index changed with them", async () => {
    const v1 = await bundle();
    await net.putStore(await storeFiles({ apps: [listing(v1)] }));
    const store = apps(net);
    await store.addStore({ url: STORE_URL });
    const [first] = await store.listStores();
    expect(first!.lists, "the lists are named").toEqual(expect.any(String));
    expect(first!.apps).toHaveLength(1);

    const [again] = await store.listStores({ held: [first!.lists!] });
    expect(again).toMatchObject({ key: first!.key, sequence: 1, lists: first!.lists, listsHeld: true, apps: [], removed: [] });
    expect(again).not.toHaveProperty("revoked");
    expect(JSON.stringify(again).length, "none of its lists cross").toBeLessThan(JSON.stringify(first).length);

    // Lists the page does not hold (another engine's, or none): the store comes whole.
    expect(await store.listStores({ held: ["other"] })).toEqual([first]);
    expect(await store.listStores({})).toEqual([first]);

    // An index read again with nothing new keeps the lists' name; a newer one names new lists, and they come whole.
    expect((await store.refreshStores())[0], "a Refresh answers as before").not.toHaveProperty("lists");
    expect((await store.listStores({ held: [first!.lists!] }))[0]).toMatchObject({ listsHeld: true });
    await net.putStore(await storeFiles({ sequence: 2, apps: [] }));
    await store.refreshStores();
    const [newer] = await store.listStores({ held: [first!.lists!] });
    expect(newer).not.toHaveProperty("listsHeld");
    expect(newer).toMatchObject({ sequence: 2, apps: [] });
    expect(newer!.lists).not.toBe(first!.lists);
  });

  it("another engine's lists are never taken as held: the names are its own", async () => {
    await net.putStore(await storeFiles({ apps: [listing(await bundle())] }));
    await apps(net).addStore({ url: STORE_URL });
    const [one] = await apps(net).listStores();
    const [other] = await apps(net).listStores({ held: [one!.lists!] });
    expect(other).not.toHaveProperty("listsHeld");
    expect(other!.apps).toHaveLength(1);
  });

  it("what is not a list of names is read as none held", async () => {
    await net.putStore(await storeFiles({ apps: [listing(await bundle())] }));
    const store = apps(net);
    await store.addStore({ url: STORE_URL });
    const [whole] = await store.listStores();
    for (const held of [whole!.lists, { [whole!.lists!]: true }, [1], null] as never[]) {
      expect(await store.listStores({ held }), JSON.stringify(held)).toEqual([whole]);
    }
    expect(await store.listStores(null)).toEqual([whole]);
  });
});
