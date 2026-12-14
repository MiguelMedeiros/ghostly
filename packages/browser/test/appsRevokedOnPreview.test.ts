import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJsonBytes } from "@ghostly/core";
import type { AppCheckResult } from "../src/engine/apps";
import { BUNDLE_URL, FakeNet, REPO, apps, bundle, emptyProfile, revocation } from "./appsSupport";
// covers: apps.engine.installed

/*
 * A running version found revoked outside an update check (its install screen, opened by link) is stopped as the
 * check stops it (WISP 1200 § Takedowns): its every call, linked files included, is refused with `stopped`, and the
 * pages are told, to read the apps again and close its frame.
 */

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

describe("a running version revoked on its install screen", () => {
  it("is refused with `stopped` and the pages are told", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const checked = vi.fn<(results: AppCheckResult[]) => void>();
    const store = apps(net, { checked });
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const entry = await store.entry({ ref: v1.ref });
    await expect(store.storageKeys({ ref: v1.ref, scope: "alone", digest: entry.digest })).resolves.toEqual([]);
    checked.mockClear();

    net.put(`${REPO}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(v1.ref, [v1.digest], "Leaked key")]));
    expect((await store.preview({ url: BUNDLE_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });

    expect(checked).toHaveBeenCalled();
    await expect(store.runnable({ ref: v1.ref, digest: entry.digest })).rejects.toThrow(/^stopped: /);
    await expect(store.storageKeys({ ref: v1.ref, scope: "alone", digest: entry.digest })).rejects.toThrow(/^stopped: /);
  });

  it("an install screen that stops nothing installed tells no page", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const checked = vi.fn<(results: AppCheckResult[]) => void>();
    const store = apps(net, { checked });
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    checked.mockClear();
    await store.preview({ url: BUNDLE_URL });
    expect(checked).not.toHaveBeenCalled();
  });
});
