import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJson, canonicalJsonBytes } from "@ghostly/core";
import type { SignedAppRevocation } from "@ghostly/core";
import { APP_REVOCATIONS_KEY } from "../src/engine/apps";
import { STORES, store as dbStore, wrap } from "../src/shared/idb";
import { BUNDLE_URL, FakeNet, REPO, apps, bundle, emptyProfile, revocation } from "./appsSupport";
// covers: apps.engine.installed

/*
 * The profile keeps at most 64 revocations of one app (`APP_REVOCATIONS_KEY`). A publisher's `ghostly-revoke.json` serving
 * more of it: the first update check keeps the last 64 it serves, and later checks of the same file write nothing and
 * keep the same 64. One the publisher adds later is still kept, and the app shows revoked.
 */

const REVOKE_URL = `${REPO}/ghostly-revoke.json`;
const MIRROR_URL = "https://raw.githubusercontent.com/someone/copy/HEAD/app.ghostlyapp";

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});
afterEach(() => { vi.restoreAllMocks(); });

/** Version 2 installed, and `count` revocations of version 1 (each with its own reason): none stops what runs. */
async function installed(count: number) {
  const v0 = await bundle({ sequence: 1 });
  const v1 = await bundle({ sequence: 2 });
  net.put(BUNDLE_URL, v1.bytes);
  const store = apps(net);
  await store.preview({ url: BUNDLE_URL });
  await store.install({ digest: v1.digest, grant: ["chat"] });
  const old = await Promise.all(Array.from({ length: count }, (_, n) => revocation(v0.ref, [v0.digest], `Old ${n}`)));
  net.put(REVOKE_URL, canonicalJsonBytes(old));
  return { v1, store, old };
}

/** The revocations of `ref` the profile keeps, in their kept order. */
async function keptOf(ref: string): Promise<unknown[]> {
  const kept = await wrap((await dbStore(STORES.settings, "readonly")).get(APP_REVOCATIONS_KEY)) as [string, unknown[]][] | undefined;
  return kept?.find(([r]) => r === ref)?.[1] ?? [];
}

const ids = (list: readonly unknown[]) => list.map((r) => canonicalJson(r as SignedAppRevocation));

/** How many times each update check puts the kept list. */
async function putsPerCheck(store: ReturnType<typeof apps>, checks: number): Promise<number[]> {
  const puts = vi.spyOn(IDBObjectStore.prototype, "put");
  const counts: number[] = [];
  for (let i = 0; i < checks; i++) {
    puts.mockClear();
    await store.checkUpdates();
    counts.push(puts.mock.calls.filter(([, key]) => key === APP_REVOCATIONS_KEY).length);
  }
  puts.mockRestore();
  return counts;
}

describe("a publisher serving more revocations of an app than the profile keeps", () => {
  it.each([64, 65, 100])("%i: the first check keeps its last 64, the next checks write nothing and keep the same", async (count) => {
    const { v1, store, old } = await installed(count);
    expect(await putsPerCheck(store, 4)).toEqual([1, 0, 0, 0]);
    expect(ids(await keptOf(v1.ref))).toEqual(ids(old.slice(-64)));
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "ok" });
  }, 60_000);

  it("one revoking the installed version added later: kept with one write, the app shows revoked, a copy is refused", async () => {
    const { v1, store, old } = await installed(100);
    expect(await putsPerCheck(store, 2)).toEqual([1, 0]);

    const leaked = await revocation(v1.ref, [v1.digest], "Leaked key");
    const served = [...old, leaked];
    net.put(REVOKE_URL, canonicalJsonBytes(served));
    expect(await putsPerCheck(store, 3)).toEqual([1, 0, 0]);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    const kept = ids(await keptOf(v1.ref));
    expect(kept).toEqual(ids(served.slice(-64)));
    expect(kept).toContain(canonicalJson(leaked));

    // Kept beside the record: after Uninstall, a copy of that version from elsewhere is still refused.
    await store.uninstall({ ref: v1.ref });
    net.put(MIRROR_URL, v1.bytes);
    expect((await store.preview({ url: MIRROR_URL })).run).toEqual({ status: "revoked", reason: "Leaked key" });
    await expect(store.install({ digest: v1.digest, grant: ["chat"] })).rejects.toThrow(/^revoked/);
  }, 60_000);

  it("one revoking the installed version added later at the head of the file: kept with one write, in place of the oldest kept", async () => {
    const { v1, store, old } = await installed(65);
    expect(await putsPerCheck(store, 2)).toEqual([1, 0]);

    const leaked = await revocation(v1.ref, [v1.digest], "Leaked key");
    net.put(REVOKE_URL, canonicalJsonBytes([leaked, ...old]));
    expect(await putsPerCheck(store, 3)).toEqual([1, 0, 0]);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    expect(ids(await keptOf(v1.ref))).toEqual(ids([...old.slice(-63), leaked]));
  }, 60_000);

  it("one revoking the installed version, already in the file at the first check: kept and shown revoked", async () => {
    const { v1, store, old } = await installed(70);
    const leaked = await revocation(v1.ref, [v1.digest], "Leaked key");
    net.put(REVOKE_URL, canonicalJsonBytes([...old, leaked]));
    expect(await putsPerCheck(store, 3)).toEqual([1, 0, 0]);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    expect(ids(await keptOf(v1.ref))).toContain(canonicalJson(leaked));
  }, 60_000);
});
