import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { canonicalJsonBytes } from "@ghostly/core";
import { BUNDLE_URL, FakeNet, PINNED_URL, REPO, STORE_KEY, STORE_URL, apps, appRows, bundle, emptyProfile, keyOf, listing, revocation, storeFiles } from "./appsSupport";
// covers: apps.engine.installed

/*
 * A version from a store's listing is checked against its publisher's `ghostly-revoke.json` beside every URL the listing
 * names, not only beside the one it was fetched from, as the website's store reader does: a listing at a commit and at
 * the repository's HEAD, with a manifest naming no sources, is read at HEAD too, where the publisher revokes.
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

/** v1 listed at a pinned commit (fetched first) and at the raw HEAD, its manifest naming no sources. */
async function listed() {
  const v1 = await bundle();
  net.put(PINNED_URL, v1.bytes);
  net.put(BUNDLE_URL, v1.bytes);
  await net.putStore(await storeFiles({ apps: [listing(v1, [PINNED_URL, BUNDLE_URL])] }));
  const store = apps(net);
  await store.addStore({ url: STORE_URL });
  return { v1, store };
}

describe("a store's listing and its publisher's revocations", () => {
  it("a version revoked beside the listing's other URL is shown revoked and not installed", async () => {
    const { v1, store } = await listed();
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaks chats")]));

    const preview = await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref });
    expect(preview.from).toBe(PINNED_URL);
    expect(preview.run).toEqual({ status: "revoked", reason: "Leaks chats" });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
  });

  it("a version installed from it and revoked later beside the listing's other URL is stopped by the update check", async () => {
    const { v1, store } = await listed();
    expect((await store.preview({ store: keyOf(STORE_KEY), ref: v1.ref })).run).toEqual({ status: "ok" });
    await store.install({ digest: v1.digest, grant: ["chat"] });

    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaks chats")]));
    await store.checkUpdates();
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaks chats" });
  });
});
