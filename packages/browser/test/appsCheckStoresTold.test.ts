import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_CHECK_TIMINGS } from "../src/engine/apps";
import { BUNDLE_URL, FakeNet, PINNED_URL, STORE_KEY, STORE_URL, apps, bundle, emptyProfile, keyOf, listing, storeFiles } from "./appsSupport";
// covers: apps.engine.stores

/*
 * The pages hear of every update check (`checked`), and read the stores again only when the check read one: a scheduled
 * check of only the apps due, all of them added by link, reads no store, and the stores' rows stay as they were.
 */

const OTHER = "https://raw.githubusercontent.com/ana/draughts/HEAD/app.ghostlyapp";

let net: FakeNet;
beforeEach(async () => {
  await emptyProfile();
  net = new FakeNet();
});
afterEach(() => { vi.useRealTimers(); });

/** Fake timeouts and clock only: IndexedDB (fake-indexeddb) runs on the real `setImmediate`. */
const clock = () => vi.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "clearTimeout", "Date"] });

/**
 * A store added and a link-only app checked just now; then one more app installed (by link, or from the store), not
 * checked yet: the check after start is of that app only.
 */
async function oneAppDue(fromStore: boolean) {
  const chess = await bundle({ sources: [BUNDLE_URL] });
  const draughts = await bundle({ name: "draughts", sources: [OTHER] });
  net.put(BUNDLE_URL, chess.bytes);
  net.put(OTHER, draughts.bytes);
  net.put(PINNED_URL, draughts.bytes);
  await net.putStore(await storeFiles({ apps: [listing(draughts, [PINNED_URL])] }));
  clock();
  const first = apps(net, { now: () => Date.now() });
  await first.addStore({ url: STORE_URL, key: keyOf(STORE_KEY) });
  await first.preview({ url: BUNDLE_URL });
  await first.install({ digest: chess.digest, grant: ["chat"] });
  await first.checkUpdates();
  const screen = await first.preview(fromStore ? { store: keyOf(STORE_KEY), ref: draughts.ref } : { url: OTHER });
  await first.install({ stage: screen.stage, digest: draughts.digest, grant: ["chat"] });
  net.fetch.mockClear();
  const checked = vi.fn();
  const store = apps(net, { now: () => Date.now(), checked });
  await store.start();
  await vi.advanceTimersByTimeAsync(APP_CHECK_TIMINGS.afterStartMs);
  // The check after start is over when the pages hear of it.
  await vi.waitFor(() => { expect(checked).toHaveBeenCalled(); }, { timeout: 5000, interval: 5 });
  store.stop();
  const asked = net.fetch.mock.calls.map(([u]) => String(u));
  return { checked, asked, draughts };
}

describe("a scheduled check of only some apps", () => {
  it("of link-only apps reads no store, and tells the pages of the apps without the stores", async () => {
    const { checked, asked, draughts } = await oneAppDue(false);
    expect(asked, "only the app due is checked").toContain(OTHER);
    expect(asked, "no store read").not.toContain(STORE_URL);
    expect(checked, "the pages hear of the check once").toHaveBeenCalledTimes(1);
    expect(checked.mock.calls[0]![0], "of the app due").toMatchObject([{ ref: draughts.ref }]);
    expect(checked.mock.calls[0]![1], "no store refresh").toBe(false);
  });

  it("of an app from a store reads that store, and tells the pages to read the stores again", async () => {
    const { checked, asked, draughts } = await oneAppDue(true);
    expect(asked, "its store read").toContain(STORE_URL);
    expect(checked).toHaveBeenCalledTimes(1);
    expect(checked.mock.calls[0]![0]).toMatchObject([{ ref: draughts.ref }]);
    expect(checked.mock.calls[0]![1], "the stores read again").toBe(true);
  });
});
