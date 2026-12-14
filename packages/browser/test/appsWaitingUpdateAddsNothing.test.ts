import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { STORES, openDb, wrap } from "../src/shared/idb";
import { BUNDLE_URL, FakeNet, REPO, appRows, apps, bundle, bundleIds, emptyProfile } from "./appsSupport";
// covers: apps.engine.installed

/*
 * An update waits for the person only while it adds a permission (WISP 1200 § Updates and rollback). A version installed
 * meanwhile that already asks for those leaves it adding nothing: it is no longer one to wait for, and the check takes
 * it as any update that adds nothing.
 */

const SOURCE = `${REPO}/next/app.ghostlyapp`;
const V2_URL = `${REPO}/v2/app.ghostlyapp`;

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

/** v1 (`chat`) installed by link; its source serves v3 (adds `name`), which waits; v2 (`chat`, `name`) installed by link. */
async function passedByInstall() {
  const v1 = await bundle({ sources: [SOURCE] });
  net.put(BUNDLE_URL, v1.bytes);
  const store = apps(net);
  await store.preview({ url: BUNDLE_URL });
  await store.install({ digest: v1.digest, grant: ["chat"] });
  const v3 = await bundle({ sequence: 3, permissions: ["chat", "name"], sources: [SOURCE] });
  net.put(SOURCE, v3.bytes);
  expect((await store.checkUpdates())[0]!.outcome).toBe("ask");
  const [{ pending: waited }] = await appRows() as { pending: Record<string, unknown> }[];
  const v2 = await bundle({ sequence: 2, permissions: ["chat", "name"], sources: [SOURCE] });
  net.put(V2_URL, v2.bytes);
  const { stage } = await store.preview({ url: V2_URL });
  const installed = await store.install({ stage, digest: v2.digest, grant: ["chat", "name"] });
  return { v2, v3, store, installed, waited };
}

describe("a waiting update that adds nothing any more", () => {
  it("waits no more once a version asking for its permissions is installed, and the next check installs it", async () => {
    const { v2, v3, store, installed } = await passedByInstall();
    expect(installed).toMatchObject({ sequence: 2, digest: v2.digest });
    expect(installed.pending).toBeUndefined();
    expect(await bundleIds()).toEqual([`app-${v2.digest}`]);

    expect((await store.checkUpdates())[0]!.outcome).toBe("updated");
    expect((await store.list())[0]).toMatchObject({ sequence: 3, digest: v3.digest, permissions: ["chat", "name"] });
    expect((await store.list())[0]!.pending).toBeUndefined();
  });

  it("one an earlier version kept adding nothing is installed by the next check", async () => {
    const { v3, store, waited } = await passedByInstall();
    // The record an earlier version wrote: v3 kept waiting beside v2, with nothing to grant.
    const [row] = await appRows() as Record<string, unknown>[];
    await wrap((await openDb()).transaction(STORES.apps, "readwrite").objectStore(STORES.apps).put({ ...row, pending: { ...waited, added: [] } }));
    expect((await store.list())[0]!.pending).toMatchObject({ sequence: 3, added: [] });

    expect((await store.checkUpdates())[0]!.outcome).toBe("updated");
    expect((await store.list())[0]).toMatchObject({ sequence: 3, digest: v3.digest, permissions: ["chat", "name"] });
    expect((await store.list())[0]!.pending).toBeUndefined();
  });
});
