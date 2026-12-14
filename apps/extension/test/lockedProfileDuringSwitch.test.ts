import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeWorld } from "./fakeChrome";
import { resetEngine } from "./fakeEngine";
import { bootExtension, useProfile } from "./extension";

// covers: backup.profile.file, profiles.switch, profiles.lock

vi.mock("@ghostly/browser/engine/server", async () => (await import("./fakeEngine")).engineServerModule);
vi.mock("@ghostly/browser/shared/idb", async (actual) => await actual());
// The profiles whose push subscription a clear ends.
const unsubscribed = vi.hoisted(() => [] as string[]);
vi.mock("../../ui/src/lib/wakePush", async (importOriginal) => ({
  ...await importOriginal<object>(),
  pushPlatform: () => ({ unsubscribe: async (id: string) => void unsubscribed.push(id) }),
}));

/**
 * A page that finishes a restore before it follows another tab's switch still runs as its own profile meanwhile. The
 * profile the other tab made the one in use is not this page's: its data is read from here only with its lock password.
 */

const WORK = "work000000";
const RIGHT = "the right one";
// Not a React hook: the fake world's profile in use.
const makeActive = useProfile;

let world: FakeWorld;

beforeEach(() => {
  resetEngine();
  unsubscribed.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of ["window", "location", "history", "sessionStorage"]) delete (globalThis as Record<string, unknown>)[key];
});

async function quickHash(password: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(password)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("a locked profile another tab switches to while this page finishes a restore", () => {
  async function page() {
    world = await bootExtension(undefined, (w) => makeActive(w, "", [WORK]));
    world.storage.set(`ghostly_${WORK}_app_settings`, JSON.stringify({ lockScreen: { enabled: true, passwordHash: await quickHash(RIGHT), timeoutMinutes: 5 } }));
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
    // The page as ui/main.tsx starts it, on the first profile.
    const loaded = await world.load("page", async () => {
      const profile = await import("../src/profile.ts");
      const { setStorageProfile } = await import("../../ui/src/lib/storage");
      const clear = await import("../../ui/src/lib/clearData");
      const backup = await import("../../ui/src/lib/profileBackup");
      const data = await import("../../ui/src/lib/profileData");
      const devices = await import("../../ui/src/lib/devices");
      const handover = await import("../../ui/src/lib/lockHandover");
      setStorageProfile(profile.openPageProfile());
      profile.followProfileSwitch("", profile.startAsProfileInUse);
      profile.finishBeforeSwitching(() => clear.clearInProgress() ?? backup.restoreInProgress());
      return { backup, clear, data, devices, handover };
    });
    const opened = await loaded.backup.openProfileBackup(await loaded.backup.createProfileBackup(null));
    // A large backup's restore, still writing.
    let written!: () => void;
    const restoring = loaded.backup.restoreOpenedBackup(opened, {}, () => new Promise<void>((resolve) => (written = resolve)));
    await vi.waitFor(() => expect(written).toBeTypeOf("function"));
    return { ...loaded, order, restoring, written: () => written() };
  }
  function switchElsewhere() {
    makeActive(world, WORK, [WORK]);
    world.page.dispatchEvent(Object.assign(new Event("storage"), { key: "ghostly_profiles" }));
  }

  it("asks for its lock password before backing it up", async () => {
    const { backup, data, order, restoring, written } = await page();
    await expect(data.assertUnlocked(WORK, "wrong")).rejects.toThrow("Wrong lock password for that profile");

    switchElsewhere();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Still held by its restore, as its own profile.
    expect(order).toEqual([]);
    await expect(data.assertUnlocked(WORK, "wrong")).rejects.toThrow("Wrong lock password for that profile");
    await expect(backup.createProfileBackup(null, WORK, "wrong")).rejects.toThrow();

    written();
    await restoring;
    await vi.waitFor(() => expect(order).toEqual(["reload"]));
  });

  it("clears its own profile, never the locked one, when Clear all data is pressed", async () => {
    const { clear, order, restoring, written } = await page();
    world.storage.set("ghostly_app_settings", JSON.stringify({ colorTheme: "purple" }));
    const workSettings = world.storage.get(`ghostly_${WORK}_app_settings`);

    switchElsewhere();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    await clear.clearAllData();

    expect(unsubscribed).toEqual([""]);
    expect(world.storage.get(`ghostly_${WORK}_app_settings`)).toBe(workSettings);
    expect(world.storage.has("ghostly_app_settings")).toBe(false);

    written();
    await restoring.catch(() => {});
    await vi.waitFor(() => expect(order).toEqual(["reload"]));
  });

  it("does not carry this tab's unlock over to the locked profile when it reloads into the gate", async () => {
    const { devices, handover, order, restoring, written } = await page();

    switchElsewhere();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    // As after a device join or takeover in this tab, whose lock was passed (Personal has none).
    await devices.reloadIntoGate({ keepUnlocked: true });
    expect(order).toEqual(["reload"]);

    // The reload starts as Work: it opens on Work's lock screen.
    expect(handover.takeUnlockHandover(WORK, await quickHash(RIGHT))).toBe(false);

    written();
    await restoring;
    // Then the reload that follows the switch, once the restore is written.
    await vi.waitFor(() => expect(order).toEqual(["reload", "reload"]));
  });
});
