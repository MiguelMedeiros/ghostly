import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeWorld } from "./fakeChrome";
import { resetEngine } from "./fakeEngine";
import { bootExtension } from "./extension";

// covers: backup.profile.file, app.clear-data

vi.mock("@ghostly/browser/engine/server", async () => (await import("./fakeEngine")).engineServerModule);
vi.mock("@ghostly/browser/shared/idb", async (actual) => await actual());
vi.mock("../../ui/src/lib/wakePush", async (importOriginal) => ({ ...await importOriginal<object>(), pushPlatform: () => null }));

/**
 * Another tab started the peer again (its Clear all data, the device gate): every other page starts again on the new
 * peer. One restoring a backup reloaded at once: the restore was cut, its copy taken back at the next start, and nothing
 * said. As for a switch in another tab, the page now lets the restore end first.
 */

let world: FakeWorld;

beforeEach(() => {
  resetEngine();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of ["window", "location", "history", "sessionStorage"]) delete (globalThis as Record<string, unknown>)[key];
});

describe("a restore in this page while another tab starts the peer again", () => {
  async function page() {
    world = await bootExtension();
    const order: string[] = [];
    const session = new Map<string, string>();
    const location = { hash: "#/profile", reload: () => order.push("reload") };
    const history = { replaceState: () => {} };
    Object.assign(globalThis, {
      window: Object.assign(new EventTarget(), { location, history }),
      sessionStorage: { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => void session.set(key, value), removeItem: (key: string) => void session.delete(key) },
      location,
      history,
    });
    // The page as ui/main.tsx starts it.
    const loaded = await world.load("page", async () => {
      const profile = await import("../src/profile.ts");
      const { setStorageProfile } = await import("../../ui/src/lib/storage");
      const clear = await import("../../ui/src/lib/clearData");
      const backup = await import("../../ui/src/lib/profileBackup");
      const profiles = await import("../../ui/src/lib/profiles");
      setStorageProfile(profile.openPageProfile());
      profile.followProfileSwitch("", profile.startAsProfileInUse);
      profile.finishBeforeSwitching(() => clear.clearInProgress() ?? backup.restoreInProgress());
      profile.followEngineRestart(() => location.reload());
      return { backup, profiles, restartKey: profile.ENGINE_RESTART_KEY };
    });
    const opened = await loaded.backup.openProfileBackup(await loaded.backup.createProfileBackup(null));
    // The restore's last step before its copy is listed waits for the test, as a large backup's writing would.
    let written!: () => void;
    const restoring = loaded.backup.restoreOpenedBackup(opened, {}, () => new Promise<void>((resolve) => (written = resolve)));
    await vi.waitFor(() => expect(written).toBeTypeOf("function"));
    // Another tab ran Clear all data: its peer is the new one (host.ts `markEngineRestart`).
    world.page.dispatchEvent(Object.assign(new Event("storage"), { key: loaded.restartKey, newValue: String(Date.now()) }));
    return { ...loaded, order, restoring, written: () => written() };
  }
  const registry = () => JSON.parse(world.storage.get("ghostly_profiles")!) as { active: string; profiles: { id: string; restored?: true }[] };

  it("lets the restore end, then starts again on the new peer", async () => {
    const { order, restoring, written } = await page();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);

    written();
    const entry = await restoring;
    await vi.waitFor(() => expect(order).toEqual(["reload"]));
    expect(registry().profiles.find((p) => p.id === entry.id)).toMatchObject({ restored: true });
  });

  it("opens the copy when the restore ends with that, and starts again only once", async () => {
    const { order, restoring, written, profiles } = await page();
    written();
    const entry = await restoring;
    // As ProfileBackups does once the restore is done.
    profiles.switchProfile(entry.id, { route: "/profile" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(order).toEqual(["reload"]);
    expect(registry().active).toBe(entry.id);
  });
});
