// covers: apps.engine.installed
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJsonBytes, signAppRevocation, type SignedAppRevocation } from "@ghostly/core";
import { FakeNet, PUBLISHER, REPO, apps, bundle, emptyProfile, keyOf } from "./appsSupport";

/*
 * A publisher's `ghostly-revoke.json` holds up to 4096 signed entries, each a signature check on the page's thread. Its
 * answer is kept by the SHA-256 of its bytes, but a file that gained one entry, or the same entries in another order at
 * another of an app's places, had every signature checked again. Each signed entry is checked once, as in store indexes.
 */

const verifies = vi.hoisted(() => ({ count: 0 }));
vi.mock("@noble/curves/ed25519.js", async (original) => {
  const real = await original<typeof import("@noble/curves/ed25519.js")>();
  const verify: typeof real.ed25519.verify = (...args) => { verifies.count++; return real.ed25519.verify(...args); };
  return { ...real, ed25519: { ...real.ed25519, verify } };
});

const N = 32;
const SOURCES = 4;
const at = (dir: string) => `${REPO}/${dir}/app.ghostlyapp`;
const revokeAt = (dir: string) => `${REPO}/${dir}/ghostly-revoke.json`;

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

async function entries(from: number, count: number): Promise<SignedAppRevocation[]> {
  const list: SignedAppRevocation[] = [];
  for (let i = from; i < from + count; i++) list.push(await signAppRevocation({ ghostlyRevoke: 1, app: `${keyOf(PUBLISHER)}/other-${i}`, upTo: 1 + i }, PUBLISHER));
  return list;
}

describe("the signed entries of a publisher's revocation files", () => {
  it("are each checked once, across places serving them in another order and a file that gains one entry", async () => {
    const dirs = ["main", ...Array.from({ length: SOURCES }, (_, i) => `src-${i}`)];
    const one = await bundle({ sources: dirs.slice(1).map(at) });
    net.put(at("main"), one.bytes);
    const list = await entries(0, N);
    const rotated = (l: SignedAppRevocation[], i: number) => canonicalJsonBytes([...l.slice(i), ...l.slice(0, i)]);
    dirs.forEach((dir, i) => net.put(revokeAt(dir), rotated(list, i)));
    const store = apps(net);

    verifies.count = 0;
    await store.preview({ url: at("main") });
    const preview = verifies.count;
    // The bundle's own signature, and each revocation once (not once per place).
    expect(preview).toBeLessThanOrEqual(N + 2);
    await store.install({ digest: one.digest, grant: ["chat"] });

    verifies.count = 0;
    await store.checkUpdates();
    const unchanged = verifies.count;
    expect(unchanged).toBeLessThanOrEqual(1);

    const more = [...list, ...await entries(N, 1)];
    dirs.forEach((dir, i) => net.put(revokeAt(dir), rotated(more, i)));
    verifies.count = 0;
    await store.checkUpdates();
    expect(verifies.count - unchanged, "only the new entry is checked").toBe(1);
    expect(await store.runCheck({ ref: one.ref })).toEqual({ status: "ok" });
  }, 120_000);

  it("still refuses a file whose new entry does not verify", async () => {
    const one = await bundle({ sources: [at("main")] });
    net.put(at("main"), one.bytes);
    const list = await entries(0, 4);
    net.put(revokeAt("main"), canonicalJsonBytes(list));
    const store = apps(net);
    await store.preview({ url: at("main") });
    await store.install({ digest: one.digest, grant: ["chat"] });
    await store.checkUpdates();

    const [bad] = await entries(4, 1);
    const forged = { ...bad!, statement: { ...bad!.statement, upTo: 99 } };
    net.put(revokeAt("main"), canonicalJsonBytes([...list, forged]));
    const read = (store as unknown as { readRevocationsFile(ref: string, bytes: Uint8Array): Promise<SignedAppRevocation[] | null> });
    expect(await read.readRevocationsFile(one.ref, canonicalJsonBytes([...list, forged]))).toBeNull();
    expect(await read.readRevocationsFile(one.ref, canonicalJsonBytes(list))).toEqual([]);
  }, 60_000);
});
