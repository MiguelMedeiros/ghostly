// covers: apps.engine.installed
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { BUNDLE_URL, FakeNet, PINNED_URL, STORE_URL, apps, bundle, emptyProfile, listing, storeFiles } from "./appsSupport";

/*
 * Install and an update's Update say what they granted (`granted`): only the permissions the app's record did not hold.
 * A screen opened before another tab installed the same version, or accepted the update, grants nothing new, and the
 * page keeps the files and folders picked for the app since (a new grant of `files` starts with none).
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

describe("what an Install grants", () => {
  it("a first install grants every permission it asks for", async () => {
    const v1 = await bundle({ permissions: ["chat", "files"] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    const screen = await store.preview({ url: BUNDLE_URL });
    expect(await store.install({ digest: v1.digest, grant: ["chat", "files"], asks: screen.asks })).toMatchObject({ ref: v1.ref, granted: ["chat", "files"] });
  });

  it("Install on a screen opened before another tab installed the same version grants nothing", async () => {
    const v1 = await bundle({ permissions: ["chat", "files"] });
    net.put(BUNDLE_URL, v1.bytes);
    // Two tabs on one profile: each its own engine over the same database.
    const a = apps(net), b = apps(net);
    const screen = await a.preview({ url: BUNDLE_URL });
    expect(screen).toMatchObject({ install: "new", asks: ["chat", "files"] });
    await b.preview({ url: BUNDLE_URL });
    expect(await b.install({ digest: v1.digest, grant: ["chat", "files"] })).toMatchObject({ granted: ["chat", "files"] });
    const late = await a.install({ digest: v1.digest, grant: ["chat", "files"], asks: screen.asks });
    expect(late).toMatchObject({ ref: v1.ref, digest: v1.digest, permissions: ["chat", "files"], granted: [] });
  });

  it("Install of an update from its link grants only what is new to the version installed", async () => {
    const v1 = await bundle({ permissions: ["chat"] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const v2 = await bundle({ sequence: 2, permissions: ["chat", "files"] });
    net.put(PINNED_URL, v2.bytes);
    const screen = await store.preview({ url: PINNED_URL });
    expect(await store.install({ digest: v2.digest, grant: ["chat", "files"], asks: screen.asks })).toMatchObject({ sequence: 2, granted: ["files"] });
  });
});

describe("what an update's Update grants", () => {
  async function waiting() {
    const v1 = await bundle({ permissions: [] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: [] });
    const v2 = await bundle({ sequence: 2, permissions: ["files"] });
    net.put(PINNED_URL, v2.bytes);
    await net.putStore(await storeFiles({ apps: [listing(v2, [PINNED_URL])] }));
    await store.addStore({ url: STORE_URL });
    expect((await store.checkUpdates())[0]!.outcome).toBe("ask");
    return { store, v1, v2 };
  }

  it("Update grants what the update adds; pressed again on a screen of the update another tab installed, nothing", async () => {
    const { store, v1, v2 } = await waiting();
    const update = () => store.acceptUpdate({ ref: v1.ref, sequence: 2, added: ["files"] });
    expect(await update()).toMatchObject({ sequence: 2, digest: v2.digest, granted: ["files"] });
    expect(await update()).toMatchObject({ sequence: 2, digest: v2.digest, permissions: ["files"], granted: [] });
  });

  it("Update pressed in two tabs at once: only one of them grants", async () => {
    const { v1 } = await waiting();
    const a = apps(net), b = apps(net);
    const press = (tab: typeof a) => tab.acceptUpdate({ ref: v1.ref, sequence: 2, added: ["files"] }).then((v) => v.granted);
    const granted = await Promise.all([press(a), press(b)]);
    expect(granted.sort((x, y) => (x?.length ?? 0) - (y?.length ?? 0))).toEqual([[], ["files"]]);
  });
});
