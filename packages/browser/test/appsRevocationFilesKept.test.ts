import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJsonBytes } from "@ghostly/core";
import { Apps } from "../src/engine/apps";
import { BUNDLE_URL, FakeNet, REPO, apps, bundle, emptyProfile, revocation } from "./appsSupport";
// covers: apps.engine.installed

/*
 * What a `ghostly-revoke.json` holds for an app is kept by the file's bytes, so an update check that reads the same file
 * again does not parse it again. A check of more such files than the 64 kept beside them (22 apps with three places
 * each) still finds every one it read the time before.
 */

/** A digest no bundle has: the version each file revokes. */
const unknownDigest = (i: number) => `${i.toString(36).padStart(6, "B")}${"A".repeat(37)}`;
const splits = () => vi.spyOn(Apps.prototype as unknown as { splitRevocations: () => Promise<unknown> }, "splitRevocations");
const filesKept = (store: Apps) => (store as unknown as { revocationFiles: Map<string, unknown> }).revocationFiles.size;

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
  vi.restoreAllMocks();
});

describe("the revocation files an update check read", () => {
  it("are not parsed again at the next check, past 64 of them", async () => {
    const store = apps(net);
    let file = 0;
    for (let i = 0; i < 22; i++) {
      const places = [0, 1, 2].map((j) => `https://raw.githubusercontent.com/ana/app${i}-${j}/HEAD/app.ghostlyapp`);
      const one = await bundle({ name: `app${i}`, sources: places });
      for (const url of places) {
        net.put(url, one.bytes);
        // Each its own bytes.
        net.put(url.replace("app.ghostlyapp", "ghostly-revoke.json"), canonicalJsonBytes([await revocation(one.ref, [unknownDigest(file++)])]));
      }
      await store.preview({ url: places[0]! });
      await store.install({ digest: one.digest, grant: ["chat"] });
    }
    await store.checkUpdates();
    const split = splits();
    await store.checkUpdates();
    await store.checkUpdates();
    expect(split.mock.calls.length, "files parsed again").toBe(0);
    expect(filesKept(store)).toBe(66);
  }, 60_000);

  it("a file that changes at every check does not pile up", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    let now = 1_790_000_000_000;
    const store = apps(net, { now: () => now });
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    for (let i = 0; i < 70; i++) {
      net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [unknownDigest(i)])]));
      now += 60_000;
      await store.checkUpdates();
    }
    expect(filesKept(store)).toBeLessThanOrEqual(64);
  }, 60_000);
});
