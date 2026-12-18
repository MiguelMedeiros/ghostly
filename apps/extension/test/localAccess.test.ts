import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settle, type FakeWorld } from "./fakeChrome";
import { webLocalFetch, type LocalFetch } from "@ghostly/core";
import { resetEngine } from "./fakeEngine";
import { bootExtension, engine, useProfile } from "./extension";

// covers: services.add, services.stop, app.clear-data, profiles.delete

vi.mock("@ghostly/browser/engine/server", async () => (await import("./fakeEngine")).engineServerModule);
vi.mock("../../ui/src/lib/wakePush", async (importOriginal) => ({ ...await importOriginal<object>(), pushPlatform: () => null }));

/**
 * Chrome's optional host permission for a shared local app is per host (`http://127.0.0.1/*`, every port), and the
 * extension's profiles all hold the same ones. Removing the last app at a host, in every profile, gives it back. The
 * three loopback names are one host: an app at one may redirect to itself at another.
 */

const LOOPBACK = ["http://localhost/*", "http://127.0.0.1/*", "http://[::1]/*"];
const LOOPBACK_HTTPS = ["https://localhost/*", "https://127.0.0.1/*", "https://[::1]/*"];

const WORK = "work000000";
const DATABASES = ["ghostly", `ghostly_${WORK}`];

let world: FakeWorld;

/** A profile's peer database with these apps shared, as the engine keeps them (`services`, by id). */
async function shareIn(dbName: string, ...targets: string[]): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains("services")) request.result.createObjectStore("services", { keyPath: "id" }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("services", "readwrite");
    targets.forEach((target, i) => tx.objectStore("services").put({ id: `app${i}-${target}`, name: `app ${i}`, target, enabled: true, createdAt: 0 }));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

/** What the engine does on `removeService` / `clearProfileData`: the app's row goes from the profile's database. */
async function unshareIn(dbName: string, target?: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const store = db.transaction("services", "readwrite").objectStore("services");
    const all = store.getAll();
    all.onsuccess = () => {
      for (const row of all.result as { id: string; target: string }[]) if (target === undefined || row.target === target) store.delete(row.id);
    };
    store.transaction.oncomplete = () => resolve();
    store.transaction.onerror = () => reject(store.transaction.error);
  });
  db.close();
}

const drop = (name: string) => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
const host = async () => (await world.load("page", () => import("../src/host.ts"))).extensionHost;

/** Chrome's prompt said yes to these patterns, as the Services page asks for them when an app is shared. */
async function granted(...patterns: string[]): Promise<void> {
  const extensionHost = await host();
  for (const pattern of patterns) expect(await extensionHost.requestLocalAccess(pattern, pattern.replace("/*", ":3400"))).toBe(true);
}

beforeEach(async () => {
  resetEngine();
  for (const name of DATABASES) await drop(name);
  world = await bootExtension();
  useProfile(world, "", [WORK]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("removing the last app at a local address", () => {
  it("gives Chrome back the host's pattern once no app is left at that host", async () => {
    await granted("http://127.0.0.1/*");
    await shareIn("ghostly", "http://127.0.0.1:3400");
    await unshareIn("ghostly", "http://127.0.0.1:3400");
    await (await host()).forgetLocalAccess!("http://127.0.0.1:3400");
    expect(world.callsTo("permissions.remove")).toEqual([[{ origins: LOOPBACK }]]);
    expect([...world.hostAccess]).toEqual([]);
  });

  it("keeps it while another app of the profile is at the same host on another port", async () => {
    await granted("http://127.0.0.1/*");
    await shareIn("ghostly", "http://127.0.0.1:3400", "http://127.0.0.1:5000/notes");
    await unshareIn("ghostly", "http://127.0.0.1:3400");
    await (await host()).forgetLocalAccess!("http://127.0.0.1:3400");
    expect(world.callsTo("permissions.remove")).toEqual([]);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
  });

  it("keeps it while another profile shares an app at that host, which holds the same permission", async () => {
    await granted("http://127.0.0.1/*");
    await shareIn("ghostly", "http://127.0.0.1:3400");
    await shareIn(`ghostly_${WORK}`, "http://127.0.0.1:8080");
    await unshareIn("ghostly", "http://127.0.0.1:3400");
    await (await host()).forgetLocalAccess!("http://127.0.0.1:3400");
    expect([...world.hostAccess]).toEqual(LOOPBACK);
    // Once that one goes too, from the other profile, nothing needs it.
    await unshareIn(`ghostly_${WORK}`);
    await (await host()).forgetLocalAccess!("http://127.0.0.1:8080");
    expect([...world.hostAccess]).toEqual([]);
  });

  it("takes localhost, 127.0.0.1 and [::1] as one host, and http and https apart", async () => {
    await granted("http://localhost/*", "https://localhost/*");
    // An app at 127.0.0.1 keeps localhost's and [::1]'s too; one over https keeps only the https patterns.
    await shareIn("ghostly", "http://localhost:3400", "http://[::1]:3400", "https://localhost:8443", "http://127.0.0.1:3400");
    await unshareIn("ghostly", "http://localhost:3400");
    await unshareIn("ghostly", "http://[::1]:3400");
    const extensionHost = await host();
    await extensionHost.forgetLocalAccess!("http://localhost:3400");
    await extensionHost.forgetLocalAccess!("http://[::1]:3400");
    expect(world.callsTo("permissions.remove")).toEqual([]);
    await unshareIn("ghostly", "http://127.0.0.1:3400");
    await extensionHost.forgetLocalAccess!("http://127.0.0.1:3400");
    expect(world.callsTo("permissions.remove")).toEqual([[{ origins: LOOPBACK }]]);
    expect([...world.hostAccess]).toEqual(LOOPBACK_HTTPS);
  });

  it("gives back only the loopback names Chrome holds, as after an Allow that asked for one", async () => {
    world.hostAccess.add("http://localhost/*");
    await shareIn("ghostly", "http://localhost:3400");
    await unshareIn("ghostly", "http://localhost:3400");
    await (await host()).forgetLocalAccess!("http://localhost:3400");
    expect(world.callsTo("permissions.remove")).toEqual([[{ origins: ["http://localhost/*"] }]]);
    expect([...world.hostAccess]).toEqual([]);
  });

  it("keeps it when a profile's apps could not be read", async () => {
    await granted("http://127.0.0.1/*");
    vi.spyOn(indexedDB, "databases").mockRejectedValue(new Error("refused"));
    await (await host()).forgetLocalAccess!("http://127.0.0.1:3400");
    expect(world.callsTo("permissions.remove")).toEqual([]);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
  });
});

describe("a contact's request to a shared local app", () => {
  let fetched: string[];
  beforeEach(() => {
    fetched = [];
    vi.stubGlobal("fetch", async (url: string) => { fetched.push(String(url)); return new Response("ok"); });
  });

  /**
   * What the offscreen peer reaches the app with, in the offscreen document (which has `chrome.runtime` alone): the
   * `localFetch` it gave the engine, or the engine's own.
   */
  const reach = (url: string) => world.within("offscreen", () => ((engine().options as { localFetch?: LocalFetch }).localFetch ?? webLocalFetch)({ url, method: "GET", headers: [], body: null, signal: new AbortController().signal }));

  it("is refused for an app that came with a restored profile, though Chrome holds its host for another profile", async () => {
    // Another profile shares an app at localhost:8080: Chrome's permission for localhost is every port's, every profile's.
    world.hostAccess.add("http://localhost/*");
    await shareIn("ghostly", "http://localhost:9000");
    await expect(reach("http://localhost:9000/secret")).rejects.toThrow();
    await expect(reach("http://localhost:8080/")).rejects.toThrow();
    expect(fetched).toEqual([]);
  });

  it("is served once the person allows that address in this browser, and only that address", async () => {
    await shareIn("ghostly", "http://localhost:9000");
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    expect((await reach("http://localhost:9000/notes")).status).toBe(200);
    await expect(reach("http://localhost:9001/")).rejects.toThrow();
    expect(fetched).toEqual(["http://localhost:9000/notes"]);
  });

  it("is refused once Chrome's permission for the host is taken back", async () => {
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    world.hostAccess.delete("http://localhost/*");
    await expect(reach("http://localhost:9000/")).rejects.toThrow();
    expect(fetched).toEqual([]);
  });

  it("is refused in a profile other than the one that allowed it", async () => {
    useProfile(world, WORK, [WORK]);
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    useProfile(world, "", [WORK]);
    await expect(reach("http://localhost:9000/")).rejects.toThrow();
    expect(fetched).toEqual([]);
  });

  it("is refused after Clear all data, whatever comes back with a restore", async () => {
    await shareIn("ghostly", "http://localhost:9000");
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    await unshareIn("ghostly");
    await (await host()).releaseUnusedLocalAccess!();
    world.hostAccess.add("http://localhost/*");
    await shareIn("ghostly", "http://localhost:9000");
    await expect(reach("http://localhost:9000/")).rejects.toThrow();
  });
});

describe("a profile's apps all going at once", () => {
  /** The extension's host is the app's, and the peer clears its database as asked (`clearProfileData`). */
  async function page() {
    const extensionHost = await host();
    return world.load("page", async () => {
      const { setBrowserHost } = await import("@ghostly/browser/host");
      setBrowserHost(extensionHost);
      // The engine restart after a clear has nothing to do with the permissions.
      vi.spyOn(extensionHost, "restartEngine").mockResolvedValue();
      const { engine } = await import("@ghostly/browser/platform/engine");
      vi.spyOn(engine, "call").mockImplementation((async (method: string) => { if (method === "clearProfileData") await unshareIn("ghostly"); }) as never);
      vi.stubGlobal("window", { dispatchEvent: () => true });
      return { clearAllData: (await import("../../ui/src/lib/clearData")).clearAllData, deleteProfile: (await import("../../ui/src/lib/profileData")).deleteProfile };
    });
  }

  it("gives back on Clear all data every host only that profile shared an app at", async () => {
    await granted("https://127.0.0.1/*", "http://localhost/*");
    await shareIn("ghostly", "https://127.0.0.1:3400", "https://localhost:5000", "http://localhost:3400");
    // The other profile's app at [::1] keeps localhost's pattern too: the same host.
    await shareIn(`ghostly_${WORK}`, "http://[::1]:8080");
    const { clearAllData } = await page();
    await clearAllData();
    expect(world.callsTo("permissions.remove")).toEqual([[{ origins: LOOPBACK_HTTPS }]]);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
  });

  it("gives back on Delete profile the hosts no profile left shares an app at", async () => {
    await granted("https://127.0.0.1/*", "http://localhost/*");
    await shareIn(`ghostly_${WORK}`, "https://127.0.0.1:3400", "http://localhost:3400");
    await shareIn("ghostly", "http://127.0.0.1:5000");
    const { deleteProfile } = await page();
    await deleteProfile(WORK);
    expect(world.callsTo("permissions.remove")).toEqual([[{ origins: LOOPBACK_HTTPS }]]);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
  });

  it("gives back nothing Chrome never granted, nor a permission that is not a local host's", async () => {
    world.hostAccess.add("https://example.com/*");
    await shareIn("ghostly");
    const { clearAllData } = await page();
    await clearAllData();
    expect(world.callsTo("permissions.remove")).toEqual([]);
    expect([...world.hostAccess]).toEqual(["https://example.com/*"]);
  });
});

/** The apps a profile's database lists now. */
async function targetsIn(dbName: string): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains("services")) return [];
    return await new Promise<string[]>((resolve, reject) => {
      const request = db.transaction("services", "readonly").objectStore("services").getAll();
      request.onsuccess = () => resolve((request.result as { target: string }[]).map((row) => row.target).sort());
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

describe("a share in another tab while the last app at its host goes", () => {
  /** A Services page of the other profile on the extension's host; the peer adds the app's row as `addService` does. */
  async function servicesPage() {
    const extensionHost = await host();
    return world.load("page", async () => {
      const { setBrowserHost } = await import("@ghostly/browser/host");
      setBrowserHost(extensionHost);
      const { engine } = await import("@ghostly/browser/platform/engine");
      const call = vi.spyOn(engine, "call").mockImplementation((async (method: string, params: { target: string }) => {
        if (method === "addService") await shareIn(`ghostly_${WORK}`, params.target);
      }) as never);
      const { servicesPlatform } = await import("@ghostly/browser/platform/services");
      return { services: servicesPlatform!, adds: () => call.mock.calls.filter(([method]) => method === "addService").length };
    });
  }

  /** Holds Chrome's next `permissions.remove` until `open()`; `reached` resolves once it is called. */
  function holdRemove(): { reached: Promise<void>; open: () => void } {
    const remove = world.chrome.permissions.remove.bind(world.chrome.permissions) as (request: chrome.permissions.Permissions) => Promise<boolean>;
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const at = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(world.chrome.permissions, "remove").mockImplementationOnce((async (request: chrome.permissions.Permissions) => {
      reached();
      await gate;
      return remove(request);
    }) as never);
    return { reached: at, open };
  }

  it("keeps Chrome's access for the app shared between the other tab's read and its remove", async () => {
    await granted("http://127.0.0.1/*");
    await shareIn("ghostly", "http://127.0.0.1:3400");
    const { services, adds } = await servicesPage();
    // Tab A: its only app at 127.0.0.1 went, it read every profile's apps and is about to give the pattern back.
    await unshareIn("ghostly", "http://127.0.0.1:3400");
    const held = holdRemove();
    const forgetting = (await host()).forgetLocalAccess!("http://127.0.0.1:3400");
    await held.reached;
    // Tab B shares an app at the same host: Chrome says yes at once, the pattern being still granted.
    const sharing = services.shareService("notes", "http://127.0.0.1:5000");
    await settle();
    held.open();
    await Promise.all([forgetting, sharing]);
    expect(await targetsIn(`ghostly_${WORK}`)).toEqual(["http://127.0.0.1:5000"]);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
    // B's app was added once, after the give-back, with Chrome asked again for what A gave back.
    expect(adds()).toBe(1);
    expect(world.callsTo("permissions.request").slice(1)).toEqual([[{ origins: LOOPBACK }], [{ origins: LOOPBACK }]]);
  });

  it("still gives the pattern back when two tabs remove the last two apps at one host", async () => {
    await granted("http://127.0.0.1/*");
    await shareIn("ghostly", "http://127.0.0.1:3400");
    await shareIn(`ghostly_${WORK}`, "http://127.0.0.1:8080");
    await unshareIn("ghostly", "http://127.0.0.1:3400");
    const held = holdRemove();
    const extensionHost = await host();
    const first = extensionHost.forgetLocalAccess!("http://127.0.0.1:3400").catch(() => {});
    // A's read saw the other app gone already (no remove) or held its remove: either way B's ends with nothing left.
    await Promise.race([held.reached, first]);
    await unshareIn(`ghostly_${WORK}`);
    const second = extensionHost.forgetLocalAccess!("http://127.0.0.1:8080");
    await settle();
    held.open();
    await Promise.all([first, second]);
    expect([...world.hostAccess]).toEqual([]);
  });

  it("shares and gives back as before when nothing runs alongside", async () => {
    const { services, adds } = await servicesPage();
    await services.shareService("notes", "http://127.0.0.1:5000");
    expect(world.callsTo("permissions.request")).toEqual([[{ origins: LOOPBACK }]]);
    expect(adds()).toBe(1);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
    await unshareIn(`ghostly_${WORK}`);
    await (await host()).forgetLocalAccess!("http://127.0.0.1:5000");
    expect([...world.hostAccess]).toEqual([]);
    // Chrome says no: nothing is added.
    world.permissionsGranted = false;
    await expect(services.shareService("notes", "http://127.0.0.1:5000")).rejects.toThrow("Ghostly needs your permission");
    expect(adds()).toBe(1);
    expect(await targetsIn(`ghostly_${WORK}`)).toEqual([]);
  });

  it("gives a pattern back while another tab's prompt for a new host is still open", async () => {
    await granted("http://127.0.0.1/*");
    const { services, adds } = await servicesPage();
    let answer!: (yes: boolean) => void;
    const request = world.chrome.permissions.request.bind(world.chrome.permissions) as (request: chrome.permissions.Permissions) => Promise<boolean>;
    vi.spyOn(world.chrome.permissions, "request").mockImplementationOnce((async (asked: chrome.permissions.Permissions) => {
      await new Promise<boolean>((resolve) => { answer = resolve; });
      return request(asked);
    }) as never);
    const sharing = services.shareService("notes", "http://localhost:3400");
    await settle();
    // The prompt holds no lock: the other tab's give-back is not kept waiting behind the person's answer.
    await (await host()).forgetLocalAccess!("http://127.0.0.1:3400");
    expect([...world.hostAccess]).toEqual([]);
    answer(true);
    await sharing;
    expect(adds()).toBe(1);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
  });

  it("asks again when Chrome holds the shared host but not another loopback name", async () => {
    // Allowed before the loopback names went as one, or one of them turned off in chrome://extensions.
    world.hostAccess.add("http://localhost/*");
    const { services, adds } = await servicesPage();
    await services.shareService("notes", "http://localhost:3400");
    expect(world.callsTo("permissions.request")).toEqual([[{ origins: LOOPBACK }]]);
    expect(adds()).toBe(1);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
  });

  it("asks again when another loopback name is turned off between the yes and the app's row", async () => {
    const { services, adds } = await servicesPage();
    const request = world.chrome.permissions.request.bind(world.chrome.permissions) as (request: chrome.permissions.Permissions) => Promise<boolean>;
    vi.spyOn(world.chrome.permissions, "request").mockImplementationOnce((async (asked: chrome.permissions.Permissions) => {
      const yes = await request(asked);
      world.revokeHostAccess("http://127.0.0.1/*");
      return yes;
    }) as never);
    await services.shareService("notes", "http://localhost:3400");
    expect(world.callsTo("permissions.request")).toEqual([[{ origins: LOOPBACK }], [{ origins: LOOPBACK }]]);
    expect(adds()).toBe(1);
    expect([...world.hostAccess].sort()).toEqual([...LOOPBACK].sort());
  });
});

describe("a share in one tab while another prunes the allowed addresses (Delete profile, Clear all data)", () => {
  /** A Services page of the running profile; its `addService` waits for `gate` once it is called. */
  async function servicesPage(gate?: Promise<void>, reached?: () => void) {
    const extensionHost = await host();
    return world.load("page", async () => {
      const { setBrowserHost } = await import("@ghostly/browser/host");
      setBrowserHost(extensionHost);
      const { engine } = await import("@ghostly/browser/platform/engine");
      vi.spyOn(engine, "call").mockImplementation((async (method: string, params: { target: string }) => {
        if (method !== "addService") return;
        reached?.();
        await gate;
        await shareIn("ghostly", params.target);
      }) as never);
      return (await import("@ghostly/browser/platform/services")).servicesPlatform!;
    });
  }

  const allowed = async () => (await world.chrome.storage.local.get("localAccessAllowed:"))["localAccessAllowed:"];

  it("keeps the address allowed and shared while the prune was reading the profiles", async () => {
    await shareIn("ghostly", "http://localhost:9000");
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    const services = await servicesPage();
    // The prune read the running profile's apps and list, and is reading the next profile's.
    const databases = indexedDB.databases.bind(indexedDB);
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const at = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(indexedDB, "databases").mockImplementationOnce(databases).mockImplementationOnce(async () => { reached(); await gate; return databases(); });
    const releasing = (await host()).releaseUnusedLocalAccess!();
    await at;
    const sharing = services.shareService("notes", "http://localhost:7000");
    await settle();
    open();
    await Promise.all([releasing, sharing]);
    expect(await targetsIn("ghostly")).toEqual(["http://localhost:7000", "http://localhost:9000"]);
    expect(await allowed()).toEqual(["http://localhost:9000", "http://localhost:7000"]);
  });

  it("keeps the address of a share whose app was not added yet when the prune read the apps", async () => {
    await shareIn("ghostly", "http://localhost:9000");
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const at = new Promise<void>((resolve) => { reached = resolve; });
    const services = await servicesPage(gate, reached);
    // The Allow landed; the app's row has not.
    const sharing = services.shareService("notes", "http://localhost:7000");
    await at;
    const releasing = (await host()).releaseUnusedLocalAccess!();
    await settle();
    open();
    await Promise.all([releasing, sharing]);
    expect(await targetsIn("ghostly")).toEqual(["http://localhost:7000", "http://localhost:9000"]);
    expect(await allowed()).toEqual(["http://localhost:9000", "http://localhost:7000"]);
  });

  it("keeps the address of an app shared again in another tab while the last one there is taken off", async () => {
    await shareIn("ghostly", "http://localhost:9000");
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    const services = await servicesPage();
    // Tab A: its only app at that address went, and it is taking the address off the profile's list.
    await unshareIn("ghostly", "http://localhost:9000");
    const set = world.chrome.storage.local.set.bind(world.chrome.storage.local) as (items: Record<string, unknown>) => Promise<void>;
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const at = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(world.chrome.storage.local, "set").mockImplementationOnce((async (items: Record<string, unknown>) => { reached(); await gate; return set(items); }) as never);
    const forgetting = (await host()).forgetLocalAccess!("http://localhost:9000");
    await at;
    // Tab B shares an app at the same address: Chrome says yes at once, and the address is still on the list.
    const sharing = services.shareService("notes", "http://localhost:9000");
    await settle();
    open();
    await Promise.all([forgetting, sharing]);
    expect(await targetsIn("ghostly")).toEqual(["http://localhost:9000"]);
    expect(await allowed()).toEqual(["http://localhost:9000"]);
  });

  it("keeps the address when the other tab's app there was added before it was taken off", async () => {
    await shareIn("ghostly", "http://localhost:9000");
    await (await host()).requestLocalAccess("http://localhost/*", "http://localhost:9000");
    // Tab A's app went; tab B's share at the same address landed before A took the address off.
    await unshareIn("ghostly", "http://localhost:9000");
    await (await servicesPage()).shareService("notes", "http://localhost:9000");
    await (await host()).forgetLocalAccess!("http://localhost:9000");
    expect(await allowed()).toEqual(["http://localhost:9000"]);
    expect([...world.hostAccess]).toEqual(LOOPBACK);
  });

  it("keeps an address allowed at another host while Chrome's access to one host is taken back", async () => {
    await (await host()).requestLocalAccess("http://127.0.0.1/*", "http://127.0.0.1:9000");
    // The site access to http://127.0.0.1 is turned off in chrome://extensions: the worker read every profile's list,
    // and is writing them back without that host's addresses.
    const set = world.chrome.storage.local.set.bind(world.chrome.storage.local) as (items: Record<string, unknown>) => Promise<void>;
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const at = new Promise<void>((resolve) => { reached = resolve; });
    let gated = false;
    vi.spyOn(world.chrome.storage.local, "set").mockImplementation((async (items: Record<string, unknown>) => {
      if (!gated && "localAccessAllowed:" in items) { gated = true; reached(); await gate; }
      return set(items);
    }) as never);
    world.revokeHostAccess("http://127.0.0.1/*");
    await at;
    // Meanwhile the person allows an app at https://localhost in a tab.
    const allowing = (await host()).requestLocalAccess("https://localhost/*", "https://localhost:8443");
    await settle();
    open();
    expect(await allowing).toBe(true);
    await settle();
    expect(await allowed()).toEqual(["https://localhost:8443"]);
  });
});
