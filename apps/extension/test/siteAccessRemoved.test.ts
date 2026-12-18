import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredService } from "@ghostly/browser/shared/types";
import { settle, type FakeWorld } from "./fakeChrome";
import { engineControl, resetEngine } from "./fakeEngine";
import { PEER, bootExtension, engine, restartServiceWorker } from "./extension";

// covers: services.stop

vi.mock("@ghostly/browser/engine/server", async () => (await import("./fakeEngine")).engineServerModule);

/**
 * Turning off the extension's site access to a host (`chrome://extensions` → Site access, or the puzzle menu) is how the
 * person stops it reaching their machine's apps there: those apps stop being shared, as "Share" turned off does, and
 * contacts asking for one are answered as for any app not shared.
 */

let world: FakeWorld;

const app = (id: string, target: string): StoredService => ({ id, name: id, target, enabled: true, sharedWith: [PEER], createdAt: 0 });
const shared = () => engine().node.getState().services.filter((s) => s.enabled).map((s) => s.id);

beforeEach(async () => {
  resetEngine().services = [app("atlas", "http://127.0.0.1:3400"), app("notes", "http://127.0.0.1:5000/notes"), app("wiki", "http://localhost:3400")];
  world = await bootExtension();
  world.hostAccess.add("http://127.0.0.1/*");
  world.hostAccess.add("http://localhost/*");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("site access to a local host taken back in Chrome", () => {
  it("stops sharing every app at that host, and a contact's request for one is refused", async () => {
    expect(engine().node.serves("atlas", PEER)).toBe(true);
    world.revokeHostAccess("http://127.0.0.1/*");
    await settle();
    // Every port of that host goes; an app at another host keeps its own access.
    expect(shared()).toEqual(["wiki"]);
    expect(engine().node.serves("atlas", PEER)).toBe(false);
    expect(engine().node.serves("notes", PEER)).toBe(false);
    expect(engine().node.serves("wiki", PEER)).toBe(true);
  });

  it("turns off nothing for a host no app is at, even the same name over https", async () => {
    world.hostAccess.add("https://localhost/*");
    world.revokeHostAccess("https://localhost/*");
    await settle();
    expect(shared()).toEqual(["atlas", "notes", "wiki"]);
  });

  it("reaches the peer when no document runs, starting it", async () => {
    world.endOffscreen();
    const services = engineControl().services;
    resetEngine().services = services;
    world.revokeHostAccess("http://localhost/*");
    await settle(40);
    expect(shared()).toEqual(["atlas", "notes"]);
  });
});

describe("site access to a local host taken back, for a profile not running", () => {
  const WORK = "work000000";
  const listed = (ns: string) => world.within("page", async () => (await import("../src/localAllowList.ts")).allowedOrigins(ns));
  const allowed = (ns: string, origin: string) => world.within("page", async () => (await import("../src/localAllowList.ts")).localOriginAllowed(ns, origin));

  it("takes that host's addresses off every profile's list: a grant for another profile does not bring them back", async () => {
    await world.within("page", async () => {
      const list = await import("../src/localAllowList.ts");
      await list.allowLocalOrigin("", "http://127.0.0.1:3400");
      await list.allowLocalOrigin(WORK, "http://127.0.0.1:5000");
      await list.allowLocalOrigin(WORK, "http://localhost:3400");
    });
    world.revokeHostAccess("http://127.0.0.1/*");
    await settle();
    expect(await listed(WORK), "an address at another host stays").toEqual(["http://localhost:3400"]);
    expect(await listed("")).toEqual([]);
    // The running profile's person shares an app at that host again: Chrome grants the host for every profile.
    const host = await world.load("page", async () => (await import("../src/host.ts")).extensionHost);
    expect(await host.requestLocalAccess!("http://127.0.0.1/*", "http://127.0.0.1:3400")).toBe(true);
    expect(await allowed("", "http://127.0.0.1:3400")).toBe(true);
    expect(await allowed(WORK, "http://127.0.0.1:5000"), "Work's person never allowed it again").toBe(false);
  });

  it("refuses that host's addresses at once, while a share in another tab still holds the lists", async () => {
    await world.within("page", async () => (await import("../src/localAllowList.ts")).allowLocalOrigin(WORK, "http://127.0.0.1:5000"));
    // Another tab is adding its app under the lock the lists are written under.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const holding = world.within("page", () => navigator.locks.request("ghostly-local-access", () => gate));
    world.revokeHostAccess("http://127.0.0.1/*");
    await settle();
    // The running profile's person allows an app at that host again: Chrome grants it for every profile at once.
    const host = await world.load("page", async () => (await import("../src/host.ts")).extensionHost);
    const allowing = host.requestLocalAccess!("http://127.0.0.1/*", "http://127.0.0.1:3400");
    await settle();
    expect(await allowed(WORK, "http://127.0.0.1:5000"), "Work's person never allowed it again").toBe(false);
    const offscreen = { id: world.chrome.runtime.id, url: world.chrome.runtime.getURL("offscreen.html") };
    expect(await world.sendMessageFrom(offscreen, { target: "background", type: "local-access-allowed", profile: WORK, origin: "http://127.0.0.1:5000" }), "the peer is not let reach it").toBe(false);
    open();
    await holding;
    expect(await allowing).toBe(true);
    await settle();
    expect(await listed(WORK)).toEqual([]);
    expect(await allowed("", "http://127.0.0.1:3400")).toBe(true);
    expect(await world.sendMessageFrom(offscreen, { target: "background", type: "local-access-allowed", profile: "", origin: "http://127.0.0.1:3400" })).toBe(true);
  });

  it("finishes a take-back the stopped worker had not, once it starts again", async () => {
    // The worker marked http://127.0.0.1 taken back and stopped before writing the lists; Chrome grants it again since.
    await world.chrome.storage.local.set({ [`localAccessAllowed:${WORK}`]: ["http://127.0.0.1:5000", "http://localhost:3400"], localAccessWithdrawn: ["http://127.0.0.1/*"] });
    expect(await allowed(WORK, "http://127.0.0.1:5000")).toBe(false);
    await restartServiceWorker(world);
    await settle();
    expect(await listed(WORK)).toEqual(["http://localhost:3400"]);
    expect((await world.chrome.storage.local.get("localAccessWithdrawn")).localAccessWithdrawn).toEqual([]);
    // Its person allows it again: it is reached.
    await world.within("page", async () => (await import("../src/localAllowList.ts")).allowLocalOrigin(WORK, "http://127.0.0.1:5000"));
    expect(await allowed(WORK, "http://127.0.0.1:5000")).toBe(true);
  });
});
