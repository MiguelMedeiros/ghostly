import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJsonBytes, toBase64Url, utf8Encode, type SignedAppRevocation } from "@ghostly/core";
import { STORES, openDb, wrap } from "../src/shared/idb";
import { BUNDLE_URL, FakeNet, REPO, appRows, apps, bundle, emptyProfile, revocation } from "./appsSupport";
// covers: apps.engine.installed

/*
 * An installed app's record keeps only the revocations that stop one of its versions (WISP 1200 § Publisher keys): the
 * others its publisher serves are kept beside it (`APP_REVOCATIONS_KEY`, capped), so a file of revocations naming
 * digests that do not exist does not grow the record each app call reads.
 */

const REVOKE_URL = `${REPO}/ghostly-revoke.json`;
const MIRROR = "https://raw.githubusercontent.com/ana/chess-mirror/HEAD/app.ghostlyapp";
const OTHER = "https://raw.githubusercontent.com/ana/chess-other/HEAD/app.ghostlyapp";
const unknown = (i: number) => toBase64Url(sha256(utf8Encode(`no such bundle ${i}`)));

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});

describe("the update check and an installed app's record", () => {
  it("does not put revocations that stop none of its versions on the record", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const list: SignedAppRevocation[] = [];
    for (let i = 0; i < 64; i++) list.push(await revocation(v1.ref, [unknown(i)], "x".repeat(200)));
    net.put(REVOKE_URL, canonicalJsonBytes(list));

    await store.checkUpdates();
    expect((await appRows() as { revocations?: unknown[] }[])[0]!.revocations).toBeUndefined();
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "ok" });

    // One that stops the installed version among them: that one alone.
    const stops = await revocation(v1.ref, [v1.digest]);
    net.put(REVOKE_URL, canonicalJsonBytes([...list, stops]));
    await store.checkUpdates();
    expect((await appRows() as { revocations?: unknown[] }[])[0]!.revocations).toEqual([stops]);
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "revoked", reason: "Leaked key" });
  });

  it("a record that holds some already (an earlier version's check) drops them at the next check", async () => {
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const list: SignedAppRevocation[] = [];
    for (let i = 0; i < 8; i++) list.push(await revocation(v1.ref, [unknown(i)]));
    const [row] = await appRows() as { revocations?: SignedAppRevocation[]; checkedAt?: number }[];
    row!.revocations = list;
    delete row!.checkedAt;
    await wrap((await openDb()).transaction(STORES.apps, "readwrite").objectStore(STORES.apps).put(row));
    net.put(REVOKE_URL, canonicalJsonBytes(list));

    await store.checkUpdates();
    expect((await appRows() as { revocations?: unknown[] }[])[0]!.revocations).toBeUndefined();
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "ok" });
  });

  it("a newer version revoked beside a source it names is still not taken", async () => {
    const v1 = await bundle({ sources: [MIRROR] });
    net.put(BUNDLE_URL, v1.bytes);
    const store = apps(net);
    await store.preview({ url: BUNDLE_URL });
    await store.install({ digest: v1.digest, grant: ["chat"] });
    const v2 = await bundle({ sequence: 2, sources: [OTHER] });
    net.put(MIRROR, v2.bytes);
    net.put(OTHER.replace("app.ghostlyapp", "ghostly-revoke.json"), canonicalJsonBytes([await revocation(v2.ref, [v2.digest])]));

    await store.checkUpdates();
    expect(await appRows()).toEqual([expect.objectContaining({ digest: v1.digest })]);
    expect((await appRows() as { revocations?: unknown[]; pending?: unknown }[])[0]).not.toHaveProperty("pending");
    expect((await appRows() as { revocations?: unknown[] }[])[0]!.revocations).toBeUndefined();
    expect(await store.runCheck({ ref: v1.ref })).toEqual({ status: "ok" });
  });
});
