import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenForShares, reloadApp } from "../../../../web/src/pwa/serviceWorker";
import { setBrowserHost, type BrowserHost } from "../../../../../packages/browser/src/host";
import { updatePlatform } from "../../../../../packages/browser/src/platform/updates";
import { createMockPlatformHost, registerPlatformHost, resetPlatformHost } from "../../lib/platformHost";
import { reloadIfServed } from "../../lib/reloadIfServed";

// covers: app.pwa.update

/** A service worker as the page sees one. */
class FakeWorker extends EventTarget {
  posted: unknown[] = [];
  constructor(public state: string) { super(); }
  postMessage(message: unknown) { this.posted.push(message); }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active: FakeWorker | null = new FakeWorker("activated");
  update = vi.fn(async () => {});
  unregister = vi.fn(async () => true);
}

class FakeContainer extends EventTarget {
  controller: FakeWorker | null;
  constructor(public registration: FakeRegistration) { super(); this.controller = registration.active; }
  getRegistration = vi.fn(async () => this.registration);
  get ready() { return Promise.resolve(this.registration); }
  startMessages() {}
}

let registration: FakeRegistration;
let container: FakeContainer;
let reload: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  registration = new FakeRegistration();
  container = new FakeContainer(registration);
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  // The server answers: the page it would reload into is there.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
  reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  // The web app's updates, as `apps/web/src/host.ts` gives them, reaching the UI through the browser clients' platform.
  setBrowserHost({ updates: { downloadUrl: "", check: async () => null, install: async () => {}, reload: () => reloadApp() } } as Partial<BrowserHost> as BrowserHost);
  registerPlatformHost(createMockPlatformHost({ updates: updatePlatform }));
});
afterEach(() => {
  resetPlatformHost();
  reload.mockRestore();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
  Reflect.deleteProperty(window, "isSecureContext");
});

// In this order: a build once gone stays gone for the page's life.
describe("Reload where a part of the app did not load, on the web", () => {
  it("the build is still on the server: a plain reload, nothing asked of the worker", async () => {
    registration.waiting = new FakeWorker("installed");
    expect(await reloadIfServed()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(registration.update).not.toHaveBeenCalled();
    expect(registration.waiting.posted).toEqual([]);
  });

  it("a file of this build is gone (a deploy replaced it): the new worker takes over before the page reloads, so the reload loads the new build, not the old one again", async () => {
    listenForShares();
    container.dispatchEvent(Object.assign(new Event("message"), { data: { type: "build-gone" } }));
    const next = new FakeWorker("installed");
    registration.waiting = next;
    const reloading = reloadIfServed();
    await vi.waitFor(() => expect(next.posted).toEqual([{ type: "skip-waiting" }]));
    // The old worker still controls the page: reloaded now, it would answer with the old build's page.
    expect(reload).not.toHaveBeenCalled();
    container.controller = next;
    container.dispatchEvent(new Event("controllerchange"));
    expect(await reloading).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
