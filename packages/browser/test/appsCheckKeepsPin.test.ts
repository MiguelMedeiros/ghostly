import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { BUNDLE_URL, FakeNet, PINNED_URL, STORE_KEY, STORE_URL, apps, appRows, bundle, emptyProfile, keyOf, listing, revocation, storeFiles } from "./appsSupport";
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

describe("a store pin made while a store's revocations are kept on the record", () => {
  it("is kept by that write", async () => {
    // v1 started here, then v2 installed by URL over it; a store lists v2, and its next index revokes v1.
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    await store.entry({ ref: v1.ref });
    const v2 = await bundle({ sequence: 2, sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v2.bytes);
    net.put(PINNED_URL, v2.bytes);
    await store.checkUpdates();
    await net.putStore(await storeFiles({ apps: [listing(v2, [PINNED_URL])] }));
    await store.addStore({ url: STORE_URL });
    await net.putStore(await storeFiles({ sequence: 2, apps: [listing(v2, [PINNED_URL])], revoked: [await revocation(v1.ref, [v1.digest])] }));

    // The same version installed from the store's listing lands between that write's read of the record and its write.
    const engine = store as unknown as { putAppIfUnchanged: (app: InstalledApp, ...rest: unknown[]) => Promise<boolean> };
    const write = engine.putAppIfUnchanged.bind(store);
    let pinned = false;
    engine.putAppIfUnchanged = async (app, ...rest) => {
      if (!pinned && app.revocations?.length) {
        pinned = true;
        await pin(store, v2);
        expect((await record()).store).toBe(keyOf(STORE_KEY));
      }
      return write(app, ...rest);
    };
    await store.refreshStores();

    expect(pinned).toBe(true);
    const now = await record();
    expect(now.revocations).toHaveLength(1);
    expect(now.store).toBe(keyOf(STORE_KEY));
  });
});

describe("a store pin made while an Install that keeps the installed version writes the record", () => {
  /** `act` runs once, right before the first record write `when` picks: after that write read the record. */
  function before(store: ReturnType<typeof apps>, when: (app: InstalledApp) => boolean, act: () => Promise<void>) {
    const engine = store as unknown as { putAppIfUnchanged: (app: InstalledApp, ...rest: unknown[]) => Promise<boolean> };
    const write = engine.putAppIfUnchanged.bind(store);
    const state = { ran: false };
    engine.putAppIfUnchanged = async (app, ...rest) => {
      if (!state.ran && when(app)) {
        state.ran = true;
        await act();
      }
      return write(app, ...rest);
    };
    return state;
  }
  /** The pin from the listing's own screen: another screen of the same app may be open. */
  async function pinFromScreen(store: ReturnType<typeof apps>, v1: { ref: string; digest: string }) {
    const shown = await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
    await store.install({ stage: shown.stage, digest: v1.digest, grant: ["chat"] });
    expect((await record()).store).toBe(keyOf(STORE_KEY));
  }

  it("is kept by the mark of another bundle under the same sequence", async () => {
    const { v1, store } = await installed();
    const twin = await bundle({ sources: [BUNDLE_URL], entry: "<!doctype html><p>twin" });
    const TWIN_URL = `${BUNDLE_URL.replace(/app\.ghostlyapp$/, "")}twin.ghostlyapp`;
    net.put(TWIN_URL, twin.bytes);
    const shown = await store.preview({ url: TWIN_URL });
    const hook = before(store, (app) => app.equivocation !== undefined, () => pinFromScreen(store, v1));
    await expect(store.install({ stage: shown.stage, digest: twin.digest, grant: ["chat"] })).rejects.toThrow(/^equivocation/);

    expect(hook.ran).toBe(true);
    const now = await record();
    expect(now.equivocation?.digest).toBe(twin.digest);
    expect(now.store).toBe(keyOf(STORE_KEY));
  });

  it("is kept when the same version by URL brings its files back", async () => {
    const { v1, store } = await installed();
    const { fileBytes } = await import("../src/shared/fileBytes");
    await (await fileBytes()).remove(`app-${v1.digest}`);
    const shown = await store.preview({ url: BUNDLE_URL });
    const hook = before(store, (app) => app.store === undefined, () => pinFromScreen(store, v1));
    await store.install({ stage: shown.stage, digest: v1.digest, grant: ["chat"] });

    expect(hook.ran).toBe(true);
    const now = await record();
    expect(now.digest).toBe(v1.digest);
    expect(now.store).toBe(keyOf(STORE_KEY));
  });
});
