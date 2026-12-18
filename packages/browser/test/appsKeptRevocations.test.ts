import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJsonBytes, isAppRef, readAppRevocationShape, signAppRevocation, toBase64Url, utf8Encode } from "@ghostly/core";import type * as core from "@ghostly/core";
import { APP_REVOCATIONS_KEY } from "../src/engine/apps";
import { PROFILE_SETTINGS_KEYS, STORES, store as dbStore, wrap } from "../src/shared/idb";
import { BUNDLE_URL, FakeNet, PINNED_URL, PUBLISHER, REPO, STORE_URL, apps, appRows, bundle, emptyProfile, keyOf, listing, revocation, signer, storeFiles } from "./appsSupport";
// covers: apps.engine.installed

vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof core>();
  return { ...actual, isAppRef: vi.fn(actual.isAppRef), readAppRevocationShape: vi.fn(actual.readAppRevocationShape) };
});
const shapeChecks = vi.mocked(readAppRevocationShape);
/** A digest no bundle here has. */
const appDigestOf = (label: string) => toBase64Url(sha256(utf8Encode(label)));
const refChecks = vi.mocked(isAppRef);

/*
 * A client keeps every revocation it verified (WISP 1200 § Revocation): kept by app reference beside the installed list,
 * not only on the app's record, so Uninstall does not drop them. A copy of the same bytes at another URL, with no
 * `ghostly-revoke.json` beside it (a contact's card), is still refused.
 */

const MIRROR = "https://raw.githubusercontent.com/someone/copy/HEAD";
const MIRROR_URL = `${MIRROR}/app.ghostlyapp`;

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

describe("revocations an app's uninstall leaves", () => {
  it("one read beside its URL: the same version from a copy elsewhere is shown revoked and not installed", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaked key")]));
    await store.checkUpdates();
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await store.uninstall({ ref: v1.ref });

    net.put(MIRROR_URL, v1.bytes);
    const preview = await store.preview({ card: { ref: v1.ref, url: MIRROR_URL, sequence: v1.sequence, digest: v1.digest } });
    expect(preview.run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
    // A new engine (the page reloaded) reads them back.
    const again = apps(net);
    expect((await again.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
  });

  it("one the update check read, of a version it updated past, dropped from the file since: a copy of that version is refused", async () => {
    const v0 = await bundle({ sequence: 1, sources: [BUNDLE_URL] });
    const v1 = await bundle({ sequence: 2, sources: [BUNDLE_URL] });
    const v2 = await bundle({ sequence: 3, sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const r0 = await revocation(v0.ref, [v0.digest], "Old");
    const r1 = await revocation(v1.ref, [v1.digest], "Leaked key");
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([r0, r1]));
    net.put(BUNDLE_URL, v2.bytes);
    expect((await store.checkUpdates())[0]!.outcome).toBe("updated");
    // The file the next check reads holds other revocations of the app, not that one: the record no longer keeps it.
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([r0]));
    await store.checkUpdates();
    await store.uninstall({ ref: v1.ref });

    net.put(MIRROR_URL, v1.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
  });

  it("one a store's index carried, dropped by the store since: the same version from a copy is refused", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const revoked = await revocation(v1.ref, [v1.digest], "Leaked key");
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    await net.putStore(await storeFiles({ apps: [listing(v1)], revoked: [revoked] }));
    await store.addStore({ url: STORE_URL });
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await net.putStore(await storeFiles({ sequence: 2, apps: [] }));
    await store.refreshStores();
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await store.uninstall({ ref: v1.ref });

    net.put(MIRROR_URL, v1.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
  });

  it("a store's index revoking the next version of several installed apps, dropped by the store since: a copy of each is refused", async () => {
    const store = apps(net);
    const installed = await Promise.all([0, 1, 2].map((i) => bundle({ name: `app${i}` })));
    for (const [i, app] of installed.entries()) {
      net.put(`${REPO}/app${i}.ghostlyapp`, app.bytes);
      await store.preview({ url: `${REPO}/app${i}.ghostlyapp` });
      await store.install({ digest: app.digest, grant: ["chat"] });
    }
    const next = await Promise.all([0, 1, 2].map((i) => bundle({ name: `app${i}`, sequence: 2 })));
    await net.putStore(await storeFiles({ apps: [], revoked: await Promise.all(next.map((v2) => revocation(v2.ref, [v2.digest], "Leaked key"))) }));
    const puts = vi.spyOn(IDBObjectStore.prototype, "put");
    await store.addStore({ url: STORE_URL });
    // Kept with one write, not one per app.
    expect(puts.mock.calls.filter(([, key]) => key === APP_REVOCATIONS_KEY)).toHaveLength(1);
    puts.mockRestore();
    await net.putStore(await storeFiles({ sequence: 2, apps: [] }));
    await store.refreshStores();

    for (const [i, v2] of next.entries()) {
      const copy = `${MIRROR}/app${i}.ghostlyapp`;
      net.put(copy, v2.bytes);
      expect((await store.preview({ url: copy })).run).toEqual({ status: "revoked", reason: "Leaked key" });
      await expect(store.install({ digest: v2.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    }
    expect((await appRows()).map((row) => row.digest)).toEqual(installed.map((app) => app.digest));
  });

  it("a copy previewed while the app was installed, then Install after its uninstall: refused", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaked key")]));
    await store.checkUpdates();
    net.files.delete(`${REPO}/ghostly-revoke.json`);

    net.put(MIRROR_URL, v1.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    await store.uninstall({ ref: v1.ref });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
  });

  it("one read at a preview that refused it: the same version from a copy is refused too", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaked key")]));
    const store = apps(net);
    expect((await store.preview({ url: BUNDLE_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });

    net.put(MIRROR_URL, v1.bytes);
    const copy = await store.preview({ url: MIRROR_URL });
    expect(copy.run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ stage: copy.stage, digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
  });

  it("a newer version, not revoked, installs from a copy and keeps them; Clear all data drops them", async () => {
    const v1 = await bundle();
    const v2 = await bundle({ sequence: 2 });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const revoked = await revocation(v1.ref, [v1.digest]);
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([revoked]));
    await store.checkUpdates();
    await store.uninstall({ ref: v1.ref });

    net.put(MIRROR_URL, v2.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "ok" });
    await store.install({ digest: v2.digest, grant: ["chat"] });
    expect(await store.runCheck({ ref: v2.ref })).toEqual({ status: "ok" });
    expect(await appRows()).toEqual([expect.objectContaining({ digest: v2.digest, revocations: [revoked] })]);
    expect(PROFILE_SETTINGS_KEYS).toContain(APP_REVOCATIONS_KEY);
  });

  it("one kept whose signature is not its publisher's (a restored profile's): stops nothing, and is not kept on", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    // Its statement changed after it was signed: the signature is no longer its publisher's.
    const signed = await signAppRevocation({ ghostlyRevoke: 1, app: v1.ref, upTo: 1, reason: "Leaked key" }, PUBLISHER);
    const forged = { ...signed, statement: { ...signed.statement, upTo: 9 } };
    await wrap((await dbStore(STORES.settings, "readwrite")).put([[v1.ref, [forged]]], APP_REVOCATIONS_KEY));
    const store = apps(net);
    expect((await store.preview({ url: BUNDLE_URL })).run).toEqual({ status: "ok" });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "ok" });
    // Uninstall writes the kept ones again, with the record's: the forged one is not among them.
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest])]));
    await store.checkUpdates();
    await store.uninstall({ ref: v1.ref });
    const kept = await wrap((await dbStore(STORES.settings, "readonly")).get(APP_REVOCATIONS_KEY)) as [string, unknown[]][];
    expect(kept).toEqual([[v1.ref, [await revocation(v1.ref, [v1.digest])]]]);
  });
});

describe("a store's revocation shown on the install screen of an app not installed", () => {
  // A contact's card at a pinned commit, with no `ghostly-revoke.json` beside it: the store's index is the only place read.
  async function shownRevoked() {
    const v1 = await bundle();
    net.put(PINNED_URL, v1.bytes);
    await net.putStore(await storeFiles({ apps: [], revoked: [await revocation(v1.ref, [v1.digest], "Leaked key")] }));
    const store = apps(net);
    await store.addStore({ url: STORE_URL });
    const card = { ref: v1.ref, url: PINNED_URL, sequence: v1.sequence, digest: v1.digest };
    const preview = await store.preview({ card });
    expect(preview.run).toEqual({ status: "revoked", reason: "Leaked key" });
    return { v1, store, card, preview };
  }

  it("the store removed: Install of that screen is refused", async () => {
    const { v1, store, preview } = await shownRevoked();
    await store.removeStore({ key: (await store.listStores())[0]!.key });
    await expect(store.install({ stage: preview.stage, digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
  });

  it("the store's next index without it: a new screen shows it revoked and Install is refused", async () => {
    const { v1, store, card } = await shownRevoked();
    await net.putStore(await storeFiles({ sequence: 2, apps: [] }));
    await store.refreshStores();
    const again = await store.preview({ card });
    expect(again.run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ stage: again.stage, digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
  });
});

describe("revocations kept while the app is installed", () => {
  it("of the update waiting, shown revoked on a copy's install screen: Update refuses it", async () => {
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const v2 = await bundle({ sequence: 2, permissions: ["chat", "name"], sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v2.bytes);
    expect((await store.checkUpdates())[0]!.outcome).toBe("ask");

    net.put(MIRROR_URL, v2.bytes);
    net.put(`${MIRROR}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v2.digest], "Leaked key")]));
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.acceptUpdate({ ref: v1.ref, sequence: 2, added: ["name"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([expect.objectContaining({ digest: v1.digest })]);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "ok" });
  });

  it("of the installed version, shown revoked on a copy's install screen: it no longer opens or runs", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    expect((await store.entry({ ref: v1.ref })).digest).toBe(v1.digest);

    net.put(MIRROR_URL, v1.bytes);
    net.put(`${MIRROR}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaked key")]));
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.entry({ ref: v1.ref })).rejects.toThrow(/^revoked/);
    await expect(store.storageGet({ ref: v1.ref, scope: "chat-1", key: "k" })).rejects.toThrow(/^stopped/);
    await expect(store.chatRunnable({ ref: v1.ref })).rejects.toThrow(/^stopped/);
    // A new engine (the page reloaded) and the next check, with no file answering beside its URL: still revoked.
    const again = apps(net);
    await again.checkUpdates();
    expect(await again.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
  });

  it.each([["a newer", 3], ["an older", 1]])("of the installed version, read on %s version's install screen from another place: it no longer runs, and a copy after its uninstall is refused", async (_, sequence) => {
    const v1 = await bundle({ sequence: 2, sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });

    // The publisher moved: the other version and a revocation of the installed one only, beside its new place.
    const other = await bundle({ sequence, sources: [MIRROR_URL] });
    net.put(MIRROR_URL, other.bytes);
    net.put(`${MIRROR}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaked key")]));
    expect((await store.preview({ card: { ref: other.ref, url: MIRROR_URL, sequence: other.sequence, digest: other.digest } })).run).toEqual({ status: "ok" });
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await store.checkUpdates();
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await store.uninstall({ ref: v1.ref });

    const third = "https://raw.githubusercontent.com/third/copy/HEAD/app.ghostlyapp";
    net.put(third, v1.bytes);
    expect((await store.preview({ url: third })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
  });

  it("kept by an older build, only beside the installed list: Update refuses the waiting version, and the installed one does not open", async () => {
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const v2 = await bundle({ sequence: 2, permissions: ["chat", "name"], sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v2.bytes);
    expect((await store.checkUpdates())[0]!.outcome).toBe("ask");
    const kept = [await revocation(v1.ref, [v1.digest, v2.digest], "Leaked key")];
    await wrap((await dbStore(STORES.settings, "readwrite")).put([[v1.ref, kept]], APP_REVOCATIONS_KEY));

    const again = apps(net);
    await expect(again.acceptUpdate({ ref: v1.ref, sequence: 2, added: ["name"] })).rejects.toThrow(/^revoked/);
    expect(await again.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(again.entry({ ref: v1.ref })).rejects.toThrow(/^revoked/);
  });

  it("kept by an older build, only beside the installed list: a frame of that version is cut off", async () => {
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    await store.entry({ ref: v1.ref });
    await store.storageSet({ ref: v1.ref, digest: v1.digest, scope: "chat-1", key: "game", value: [1] });
    await wrap((await dbStore(STORES.settings, "readwrite")).put([[v1.ref, [await revocation(v1.ref, [v1.digest], "Leaked key")]]], APP_REVOCATIONS_KEY));

    // The engine that starts on that profile (only one runs it: what this one holds was read before the older build wrote).
    const again = apps(net);
    await expect(again.storageGet({ ref: v1.ref, digest: v1.digest, scope: "chat-1", key: "game" })).rejects.toThrow(/^stopped: /);
    await expect(again.chatRunnable({ ref: v1.ref, digest: v1.digest })).rejects.toThrow(/^stopped: /);
  });
});

describe("a store's revocation of a later version, read before the app was installed", () => {
  // The store's index revokes v2 while v1 is not installed yet; its next index drops it, and nothing beside a copy of v2
  // (a contact's card at a mirror) or beside v1's URL revokes it.
  async function installedAfterTheRead() {
    const v1 = await bundle();
    const v2 = await bundle({ sequence: 2 });
    net.put(BUNDLE_URL, v1.bytes);
    await net.putStore(await storeFiles({ apps: [listing(v1)], revoked: [await revocation(v1.ref, [v2.digest], "Bad v2")] }));
    const store = apps(net);
    await store.addStore({ url: STORE_URL });
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    await store.refreshStores();
    await net.putStore(await storeFiles({ sequence: 2, apps: [listing(v1)] }));
    await store.refreshStores();
    return { v1, v2, store };
  }

  it("a copy of the revoked version is shown revoked and not installed", async () => {
    const { v1, v2, store } = await installedAfterTheRead();
    net.put(MIRROR_URL, v2.bytes);
    const preview = await store.preview({ card: { ref: v2.ref, url: MIRROR_URL, sequence: v2.sequence, digest: v2.digest } });
    expect(preview.run).toEqual({ status: "revoked", reason: "Bad v2" });
    await expect(store.install({ stage: preview.stage, digest: v2.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([expect.objectContaining({ digest: v1.digest })]);
  });

  it("the store's next index listing it: the update check does not install it", async () => {
    const { v1, v2, store } = await installedAfterTheRead();
    net.put(MIRROR_URL, v2.bytes);
    await net.putStore(await storeFiles({ sequence: 3, apps: [listing(v2, [MIRROR_URL])] }));
    await store.refreshStores();
    expect((await store.checkUpdates()).map((r) => r.outcome)).not.toContain("updated");
    expect(await appRows()).toEqual([expect.objectContaining({ digest: v1.digest })]);
  });
});

describe("how many are kept", () => {
  it("another publisher's install screens, revoking their own apps up to the cap, push out none of this publisher's", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaked key")]));
    const store = apps(net);
    expect((await store.preview({ url: BUNDLE_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });

    // 16 apps of another key, each shown with 64 revocations of itself beside it: 1024 kept of that publisher alone.
    const other = signer("another publisher");
    for (let i = 0; i < 16; i++) {
      const app = await bundle({ by: other, name: `app${i}` });
      const dir = `https://raw.githubusercontent.com/other/app${i}/HEAD`;
      net.put(`${dir}/app.ghostlyapp`, app.bytes);
      net.put(`${dir}/ghostly-revoke.json`, canonicalJsonBytes(await Promise.all(Array.from({ length: 64 }, (_, n) =>
        signAppRevocation({ ghostlyRevoke: 1, app: app.ref, digests: [app.digest], reason: `Reason ${n}` }, other)))));
      expect((await store.preview({ url: `${dir}/app.ghostlyapp` })).run).toEqual({ status: "revoked", reason: expect.any(String) });
    }

    net.put(MIRROR_URL, v1.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
    // Still bounded: the other publisher made room from its own.
    const kept = await wrap((await dbStore(STORES.settings, "readonly")).get(APP_REVOCATIONS_KEY)) as [string, unknown[]][];
    expect(kept.reduce((n, [, list]) => n + list.length, 0)).toBeLessThanOrEqual(1024);
  }, 60_000);

  it.each([1, 3])("install screens of many other publishers, one revocation each, push out none of the %i of this publisher", async (count) => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes(await Promise.all(Array.from({ length: count }, (_, n) => revocation(v1.ref, [v1.digest], `Leaked key ${n}`)))));
    const store = apps(net);
    expect((await store.preview({ url: BUNDLE_URL })).run).toEqual({ status: "revoked", reason: expect.stringMatching(/^Leaked key/) });

    // Up to the cap with one revocation each of other keys (as many install screens would have kept), then two more shown.
    const one = async (i: number) => {
      const by = signer(`publisher ${i}`);
      const app = await bundle({ by, name: `app${i}` });
      return { app, revoked: await signAppRevocation({ ghostlyRevoke: 1, app: app.ref, digests: [app.digest], reason: "Gone" }, by) };
    };
    const before = await wrap((await dbStore(STORES.settings, "readonly")).get(APP_REVOCATIONS_KEY)) as [string, unknown[]][];
    const others = await Promise.all(Array.from({ length: 1024 - count }, (_, i) => one(i)));
    await wrap((await dbStore(STORES.settings, "readwrite")).put([...before, ...others.map(({ app, revoked }) => [app.ref, [revoked]])], APP_REVOCATIONS_KEY));
    for (const i of [5000, 5001]) {
      const { app, revoked } = await one(i);
      const dir = `https://raw.githubusercontent.com/other/app${i}/HEAD`;
      net.put(`${dir}/app.ghostlyapp`, app.bytes);
      net.put(`${dir}/ghostly-revoke.json`, canonicalJsonBytes([revoked]));
      expect((await store.preview({ url: `${dir}/app.ghostlyapp` })).run).toEqual({ status: "revoked", reason: "Gone" });
    }

    net.put(MIRROR_URL, v1.bytes);
    const copy = await store.preview({ url: MIRROR_URL });
    expect(copy.run).toEqual({ status: "revoked", reason: expect.stringMatching(/^Leaked key/) });
    await expect(store.install({ stage: copy.stage, digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
    expect(await appRows()).toEqual([]);
    const kept = await wrap((await dbStore(STORES.settings, "readonly")).get(APP_REVOCATIONS_KEY)) as [string, unknown[]][];
    expect(kept.find(([ref]) => ref === v1.ref)?.[1]).toHaveLength(count);
    expect(kept.reduce((n, [, list]) => n + list.length, 0)).toBeLessThanOrEqual(1024);
  }, 60_000);
});

describe("kept here while this engine holds them as read", () => {
  /** An app's record as an older build left it: with `revocations` the profile's list beside it does not have. */
  async function onRecordOnly(ref: string, revocations: unknown[]): Promise<void> {
    const record = (await appRows()).find((r) => (r as { ref: string }).ref === ref) as Record<string, unknown>;
    await wrap((await dbStore(STORES.apps, "readwrite")).put({ ...record, revocations }));
  }

  it("at an uninstall, from the record: a copy previewed after it is refused", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const installer = apps(net);
    await installer.preview({ url: BUNDLE_URL });
    await installer.install({ digest: v1.digest, grant: ["chat"] });
    await onRecordOnly(v1.ref, [await revocation(v1.ref, [v1.digest], "Leaked key")]);

    const store = apps(net);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    await store.uninstall({ ref: v1.ref });
    net.put(MIRROR_URL, v1.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
  });

  it("as the update check drops a waiting update revoked on the record: a copy of it previewed after is refused", async () => {
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const installer = apps(net);
    await installer.preview({ url: BUNDLE_URL });
    await installer.install({ digest: v1.digest, grant: ["chat"] });
    const v2 = await bundle({ sequence: 2, permissions: ["chat", "name"], sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v2.bytes);
    expect((await installer.checkUpdates())[0]!.outcome).toBe("ask");
    await onRecordOnly(v1.ref, [await revocation(v1.ref, [v2.digest], "Leaked key")]);

    const store = apps(net);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "ok" });
    await store.checkUpdates();
    expect((await store.list())[0]!.pending).toBeUndefined();
    net.put(MIRROR_URL, v2.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
  });

  it("a running app's calls read them once, not at each call", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    // The page reloaded: a new engine, the app opened again.
    const again = apps(net);
    const gets = vi.spyOn(IDBObjectStore.prototype, "get");
    const { digest, ref } = v1;
    try {
      await again.entry({ ref });
      await again.storageSet({ ref, digest, scope: "chat-1", key: "game", value: [1] });
      for (let i = 0; i < 20; i++) await again.storageGet({ ref, digest, scope: "chat-1", key: "game" });
      for (let i = 0; i < 20; i++) await again.file({ ref, digest, path: "index.html" });
      for (let i = 0; i < 20; i++) await again.chatRunnable({ ref, digest });
      expect(gets.mock.calls.filter(([key]) => key === APP_REVOCATIONS_KEY)).toHaveLength(1);
    } finally { gets.mockRestore(); }
  });
});

describe("what reading them costs", () => {
  it("an install screen and Install check only the kept revocations of the app shown, not every app's", async () => {
    // Four other apps of the publisher, each revoked twice, then uninstalled: their revocations are kept.
    const others = await Promise.all([0, 1, 2, 3].map((i) => bundle({ name: `other${i}` })));
    const store = apps(net);
    for (const [i, other] of others.entries()) {
      net.put(`${REPO}/other${i}.ghostlyapp`, other.bytes);
      await store.preview({ url: `${REPO}/other${i}.ghostlyapp` });
      await store.install({ digest: other.digest, grant: ["chat"] });
    }
    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes(await Promise.all(others.flatMap((o) => [revocation(o.ref, [o.digest], "Leaked key"), revocation(o.ref, [o.digest], "Lost key")]))));
    await store.checkUpdates();
    for (const other of others) await store.uninstall({ ref: other.ref });
    net.files.delete(`${REPO}/ghostly-revoke.json`);
    expect(others.every((o) => o.ref.startsWith(`${keyOf(PUBLISHER)}/`))).toBe(true);

    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    shapeChecks.mockClear();
    expect((await store.preview({ url: BUNDLE_URL })).run).toEqual({ status: "ok" });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    expect(shapeChecks).not.toHaveBeenCalled();
    // The others' are still kept, and still refuse a copy of a version they name (checked already for the value held, by
    // the update check that judged their apps).
    net.put(`${REPO}/copy.ghostlyapp`, others[0]!.bytes);
    expect((await store.preview({ url: `${REPO}/copy.ghostlyapp` })).run).toEqual({ status: "revoked", reason: expect.stringMatching(/key$/) });
  });

  it("the installed list reads them once, not once per app", async () => {
    const store = apps(net);
    const installed = await Promise.all([0, 1, 2, 3].map((i) => bundle({ name: `app${i}` })));
    for (const [i, app] of installed.entries()) {
      net.put(`${REPO}/app${i}.ghostlyapp`, app.bytes);
      await store.preview({ url: `${REPO}/app${i}.ghostlyapp` });
      await store.install({ digest: app.digest, grant: ["chat"] });
    }
    const kept = [await revocation(installed[2]!.ref, [installed[2]!.digest], "Leaked key")];
    await wrap((await dbStore(STORES.settings, "readwrite")).put([[installed[2]!.ref, kept]], APP_REVOCATIONS_KEY));

    // Kept by an older build: the engine that starts next reads them.
    const again = apps(net);
    const gets = vi.spyOn(IDBObjectStore.prototype, "get");
    const list = await again.list();
    expect(gets.mock.calls.filter(([key]) => key === APP_REVOCATIONS_KEY)).toHaveLength(1);
    gets.mockRestore();
    // Each app is still judged with its own.
    expect(list.map((app) => app.run.status)).toEqual(["ok", "ok", "revoked", "ok"]);
  });

  it("the installed list checks each app's own once per value read, not twice per app at each list", async () => {
    const store = apps(net);
    const installed = await Promise.all([0, 1, 2, 3].map((i) => bundle({ name: `app${i}` })));
    for (const [i, app] of installed.entries()) {
      net.put(`${REPO}/app${i}.ghostlyapp`, app.bytes);
      await store.preview({ url: `${REPO}/app${i}.ghostlyapp` });
      await store.install({ digest: app.digest, grant: ["chat"] });
    }
    const kept = await Promise.all(installed.map((app, i) => revocation(app.ref, [i === 2 ? app.digest : appDigestOf(`other ${i}`)], "Leaked key")));
    await wrap((await dbStore(STORES.settings, "readwrite")).put(installed.map((app, i) => [app.ref, [kept[i]]]), APP_REVOCATIONS_KEY));

    // Kept by an older build: the engine that starts next reads them, and checks each one once.
    const again = apps(net);
    shapeChecks.mockClear();
    const list = await again.list();
    // Each app's one revocation once (4), not once for its view and once more for its run (8).
    expect(shapeChecks).toHaveBeenCalledTimes(4);
    expect(list.map((app) => app.run.status)).toEqual(["ok", "ok", "revoked", "ok"]);
    // The pages read the list again (an update check told them): the value held, nothing checked again (8 more before).
    shapeChecks.mockClear();
    expect((await again.list()).map((app) => app.run.status)).toEqual(["ok", "ok", "revoked", "ok"]);
    expect(shapeChecks).not.toHaveBeenCalled();
  });

  it("an update check after one that kept none judges every app with them as held, not read again", async () => {
    const store = apps(net);
    const installed = await Promise.all([0, 1, 2, 3].map((i) => bundle({ name: `app${i}` })));
    for (const [i, app] of installed.entries()) {
      net.put(`${REPO}/app${i}.ghostlyapp`, app.bytes);
      await store.preview({ url: `${REPO}/app${i}.ghostlyapp` });
      await store.install({ digest: app.digest, grant: ["chat"] });
    }
    const kept = [await revocation(installed[2]!.ref, [installed[2]!.digest], "Leaked key")];
    await wrap((await dbStore(STORES.settings, "readwrite")).put([[installed[2]!.ref, kept]], APP_REVOCATIONS_KEY));

    // Kept by an older build, read by the engine that starts next. The second check of an Apps page visit finds nothing
    // new and writes nothing: they are held as read, not read again once per app as its check looks for an update and
    // once more for every app's run (five here before).
    const again = apps(net);
    await again.checkUpdates();
    const gets = vi.spyOn(IDBObjectStore.prototype, "get");
    const results = await again.checkUpdates();
    expect(gets.mock.calls.filter(([key]) => key === APP_REVOCATIONS_KEY)).toHaveLength(0);
    gets.mockRestore();
    // Each app is still judged with its own.
    expect(results.map((r) => [r.ref, r.run.status])).toEqual(installed.map((app, i) => [app.ref, i === 2 ? "revoked" : "ok"]));
  });

  it("the installed list and an update check go through the kept list once, not once per app", async () => {
    const store = apps(net);
    const installed = await Promise.all([0, 1, 2, 3].map((i) => bundle({ name: `app${i}` })));
    for (const [i, app] of installed.entries()) {
      net.put(`${REPO}/app${i}.ghostlyapp`, app.bytes);
      await store.preview({ url: `${REPO}/app${i}.ghostlyapp` });
      await store.install({ digest: app.digest, grant: ["chat"] });
    }
    // 64 other apps' kept beside the installed one's (uninstalled since, or shown on an install screen only).
    const gone = Array.from({ length: 64 }, (_, i) => [`${keyOf(PUBLISHER)}/gone${i}`, [{ kept: i }]]);
    const kept = [await revocation(installed[2]!.ref, [installed[2]!.digest], "Leaked key")];
    await wrap((await dbStore(STORES.settings, "readwrite")).put([...gone, [installed[2]!.ref, kept]], APP_REVOCATIONS_KEY));

    // Kept by an older build: the engine that starts next reads them.
    const again = apps(net);
    refChecks.mockClear();
    const list = await again.list();
    // Each kept entry's reference once (65), not once for each of the 4 apps, twice (520).
    expect(refChecks).toHaveBeenCalledTimes(65);
    expect(list.map((app) => app.run.status)).toEqual(["ok", "ok", "revoked", "ok"]);
    // The check of a new engine: each app's update looked for, then each app judged, with the same value.
    const checker = apps(net);
    refChecks.mockClear();
    const results = await checker.checkUpdates();
    // Once for all its judging (12 times before), and once more in each app's write: its transaction reads them anew.
    expect(refChecks.mock.calls.length).toBeLessThanOrEqual((1 + installed.length) * 65);
    expect(results.map((r) => [r.ref, r.run.status])).toEqual(installed.map((app, i) => [app.ref, i === 2 ? "revoked" : "ok"]));
  });
});
