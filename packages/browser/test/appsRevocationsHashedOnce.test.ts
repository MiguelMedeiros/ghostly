// covers: apps.engine.installed
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "@ghostly/core";
import { canonicalJsonBytes, sha256Paced, signAppRevocation, toBase64Url, type SignedAppRevocation } from "@ghostly/core";
import type { Apps } from "../src/engine/apps";
import { FakeNet, PUBLISHER, REPO, apps, bundle, emptyProfile, keyOf, revocation, type Built } from "./appsSupport";

/*
 * The installed apps of one publisher kept in one folder share its `ghostly-revoke.json`: an update check downloads it
 * once for all of them, and hashes it once (the SHA-256 a file's kept answer is found by), not once per app. Up to
 * 16 MiB hashes in about 20 ms, so 20 apps paid about 0.4 s of hashing per check for one file. What each app reads
 * from it stays its own.
 */

vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof core>();
  return { ...actual, sha256Paced: vi.fn(actual.sha256Paced) };
});
const hashed = vi.mocked(sha256Paced);

const REVOKE_URL = `${REPO}/ghostly-revoke.json`;
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
/** How many times the engine hashed these bytes since the last `mockClear`. */
const hashesOf = (file: Uint8Array) => hashed.mock.calls.filter(([bytes]) => same(bytes, file)).length;

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
  hashed.mockClear();
});

/** `count` apps of one publisher, each at `<REPO>/app<i>.ghostlyapp`: one folder, one revocation file beside them. */
async function installFolder(count: number): Promise<{ store: Apps; built: Built[] }> {
  const store = apps(net);
  const built: Built[] = [];
  for (let i = 0; i < count; i++) {
    const url = `${REPO}/app${i}.ghostlyapp`;
    const one = await bundle({ name: `app${i}`, sources: [url] });
    net.put(url, one.bytes);
    await store.preview({ url });
    await store.install({ digest: one.digest, grant: ["chat"] });
    built.push(one);
  }
  return { store, built };
}

describe("a revocation file shared by the apps of one folder", () => {
  it("is fetched once and hashed once per update check, with 20 apps beside it, and hashed again at the next check", async () => {
    const { store } = await installFolder(20);
    const list: SignedAppRevocation[] = [];
    for (let i = 0; i < 40; i++) list.push(await signAppRevocation({ ghostlyRevoke: 1, app: `${keyOf(PUBLISHER)}/other-${i}`, upTo: 1 + i }, PUBLISHER));
    const file = canonicalJsonBytes(list);
    net.put(REVOKE_URL, file);

    for (const round of ["first check", "next check"]) {
      hashed.mockClear();
      const before = net.requests.filter((u) => u === REVOKE_URL).length;
      const out = await store.checkUpdates();
      expect(out, round).toHaveLength(20);
      expect(net.requests.filter((u) => u === REVOKE_URL).length - before, `${round}: downloads`).toBe(1);
      expect(hashesOf(file), `${round}: hashes`).toBe(1);
    }
    expect((store as unknown as { revocationReads: unknown }).revocationReads, "no download held past the check").toBeNull();
  }, 120_000);

  it("still gives each app its own answer", async () => {
    const { store, built } = await installFolder(4);
    const file = canonicalJsonBytes([await revocation(built[0]!.ref, [built[0]!.digest], "Leaked key"), await revocation(built[2]!.ref, [built[2]!.digest], "Lost key")]);
    net.put(REVOKE_URL, file);
    hashed.mockClear();
    await store.checkUpdates();
    expect(hashesOf(file)).toBe(1);
    expect(await store.runCheck({ ref: built[0]!.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
    expect(await store.runCheck({ ref: built[2]!.ref })).toEqual({ status: "revoked", reason: "Lost key" });
    for (const i of [1, 3]) expect(await store.runCheck({ ref: built[i]!.ref })).toEqual({ status: "ok" });

    // The file changed: the next check hashes the new bytes and reads them, nothing kept from the one before.
    const next = canonicalJsonBytes([await revocation(built[1]!.ref, [built[1]!.digest], "Stolen key")]);
    net.put(REVOKE_URL, next);
    hashed.mockClear();
    await store.checkUpdates();
    expect(hashesOf(next)).toBe(1);
    expect(await store.runCheck({ ref: built[1]!.ref })).toEqual({ status: "revoked", reason: "Stolen key" });
    expect(await store.runCheck({ ref: built[3]!.ref })).toEqual({ status: "ok" });
  }, 60_000);

  it("a hash that failed is not kept: the next read of the same bytes hashes them again", async () => {
    const store = apps(net) as unknown as { revocationsFileId(bytes: Uint8Array): Promise<string> };
    const bytes = canonicalJsonBytes([await revocation(`${keyOf(PUBLISHER)}/chess`, ["A".repeat(43)])]);
    hashed.mockRejectedValueOnce(new Error("no hash now"));
    await expect(store.revocationsFileId(bytes)).rejects.toThrow("no hash now");
    const id = toBase64Url(await core.sha256Paced(bytes));
    hashed.mockClear();
    expect(await store.revocationsFileId(bytes)).toBe(id);
    expect(await store.revocationsFileId(bytes)).toBe(id);
    expect(hashed).toHaveBeenCalledTimes(1);
  });
});
