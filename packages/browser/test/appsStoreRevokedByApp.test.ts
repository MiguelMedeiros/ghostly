// covers: apps.engine.installed
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as core from "@ghostly/core";
import { appRevocationFor, signAppRevocation, type SignedAppRevocation } from "@ghostly/core";
import type { Apps } from "../src/engine/apps";
import { FakeNet, PUBLISHER, REPO, STORE_URL, apps, bundle, emptyProfile, keyOf, revocation, storeFiles, type Built } from "./appsSupport";

/*
 * A store's `revoked` reaches 4096 entries, almost all of them naming other apps. Each installed app reads only the ones
 * that name it: the update check, a store index taken and each record write tried every entry of every store against
 * every installed app's versions (500 apps x 4096 entries = 2M checks, a quarter of a second per check).
 */

vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof core>();
  return { ...actual, appRevocationFor: vi.fn(actual.appRevocationFor) };
});
const tried = vi.mocked(appRevocationFor);

const OTHERS = 200;

let net: FakeNet;
let others: SignedAppRevocation[];
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
  others ??= await Promise.all(Array.from({ length: OTHERS }, (_, i) => signAppRevocation({ ghostlyRevoke: 1, app: `${keyOf(PUBLISHER)}/other-${i}`, upTo: 1 }, PUBLISHER)));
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

describe("a store's revoked list of other apps", () => {
  it("is not tried against every installed app: adding the store, an update check and a new index read only each app's own", async () => {
    const { store, built } = await installThree();
    const mine = await revocation(built[0]!.ref, [built[0]!.digest], "Leaked key");
    await net.putStore(await storeFiles({ revoked: [...others, mine] }));

    tried.mockClear();
    await store.addStore({ url: STORE_URL });
    expect(tried.mock.calls.length, "adding the store").toBeLessThan(OTHERS);
    expect(await store.runCheck({ ref: built[0]!.ref })).toEqual({ status: "revoked", reason: "Leaked key" });

    tried.mockClear();
    await store.checkUpdates();
    expect(tried.mock.calls.length, "update check").toBeLessThan(OTHERS);

    const theirs = await revocation(built[1]!.ref, [built[1]!.digest], "Lost key");
    await net.putStore(await storeFiles({ sequence: 2, revoked: [...others, theirs] }));
    tried.mockClear();
    await store.refreshStores();
    expect(tried.mock.calls.length, "a new index taken").toBeLessThan(OTHERS);

    // What each app's own entries say still holds, and the one the new index dropped stays kept.
    expect(await store.runCheck({ ref: built[0]!.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    expect(await store.runCheck({ ref: built[1]!.ref })).toEqual({ status: "revoked", reason: "Lost key" });
    expect(await store.runCheck({ ref: built[2]!.ref })).toEqual({ status: "ok" });
  }, 120_000);
});
