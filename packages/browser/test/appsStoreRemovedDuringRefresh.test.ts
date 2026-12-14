import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { STORES } from "../src/shared/idb";
import { BUNDLE_URL, FakeNet, apps, bundle, emptyProfile, revocation, rows, signer, storeFiles } from "./appsSupport";
import type { Apps } from "../src/engine/apps";
// covers: apps.engine.stores

/*
 * A refresh takes the stores one by one, each written after the one before. A store the person removes while the
 * refresh is writing an earlier one was read by the refresh as not removed: what the refresh then keeps of it is not
 * put back over the removal, in what the engine holds nor in IndexedDB.
 */

const url = (i: number) => `https://raw.githubusercontent.com/ghostly/store${i}/HEAD/ghostly-store.json`;
const by = (i: number) => signer(`store ${i}`);

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

async function add(store: Apps, i: number): Promise<void> {
  await net.putStore(await storeFiles({ sequence: 1, by: by(i), name: `Store ${i}` }), url(i));
  await store.addStore({ url: url(i) });
}

/** The engine's first write of the stores' records starts `run` (once), as the person pressing Remove then would. */
function onFirstWrite(store: Apps, run: () => Promise<void>): { done: () => Promise<void> } {
  const engine = store as unknown as { writeStores: (...args: unknown[]) => Promise<void> };
  const write = engine.writeStores.bind(store);
  let started: Promise<void> | null = null;
  engine.writeStores = (...args) => {
    const written = write(...args);
    started ??= run();
    return written;
  };
  return { done: async () => { await started; } };
}

describe("a store removed while a refresh writes an earlier one", () => {
  it.each([
    ["unchanged", false],
    ["with a newer index", true],
  ])("stays removed when its own read is %s", async (_name, changed) => {
    const store = apps(net);
    await add(store, 1);
    await add(store, 2);
    // The refresh's order: the first store has a newer index (its write is the first), the second is removed then.
    const [first, second] = (await store.listStores()).map((s) => ({ key: s.key, i: Number(s.name!.slice(-1)) }));
    await net.putStore(await storeFiles({ sequence: 2, by: by(first!.i), name: `Store ${first!.i}` }), url(first!.i));
    if (changed) await net.putStore(await storeFiles({ sequence: 2, by: by(second!.i), name: `Store ${second!.i}` }), url(second!.i));
    const remove = onFirstWrite(store, () => store.removeStore({ key: second!.key }));
    const refreshed = await store.refreshStores();
    await remove.done();
    expect(refreshed.map((s) => s.key), "a store removed meanwhile is not in what the refresh says").toEqual([first!.key]);
    expect((await store.listStores()).map((s) => s.key)).toEqual([first!.key]);
    const record = (await rows(STORES.appStores) as { key: string; removed?: true }[]).find((r) => r.key === second!.key);
    expect(record?.removed).toBe(true);
    // Once more, and in an engine started again: still removed.
    await store.refreshStores();
    expect((await store.listStores()).map((s) => s.key)).toEqual([first!.key]);
    expect((await apps(net).listStores()).map((s) => s.key)).toEqual([first!.key]);
  });

  it("keeps a revocation the refresh verified in a store removed meanwhile", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    await add(store, 1);
    await add(store, 2);
    const [first, second] = (await store.listStores()).map((s) => ({ key: s.key, i: Number(s.name!.slice(-1)) }));
    await net.putStore(await storeFiles({ sequence: 2, by: by(first!.i), name: `Store ${first!.i}` }), url(first!.i));
    await net.putStore(await storeFiles({ sequence: 2, by: by(second!.i), name: `Store ${second!.i}`, revoked: [await revocation(v1.ref, [v1.digest], "Leaked key")] }), url(second!.i));
    const remove = onFirstWrite(store, () => store.removeStore({ key: second!.key }));
    await store.refreshStores();
    await remove.done();
    expect((await store.listStores()).map((s) => s.key)).toEqual([first!.key]);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
  });
});
