import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

// covers: app.single-peer-per-browser

/*
 * The web app's entry (apps/web/src/main.tsx) in a tab that waits behind another tab of its profile while that tab
 * reloads into a new version: a link that reached this tab in that window, which no tab answered (the other tab's old
 * page is gone, its new one waits for the lock), is still in the address this tab reloads on.
 */

const { reloads, lockIsOurs } = vi.hoisted(() => {
  let take = () => {};
  return {
    reloads: [] as string[],
    lockIsOurs: { promise: new Promise<void>((resolve) => { take = resolve; }), take: () => take() },
  };
});

vi.mock("@ghostly/browser/inPageHost", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@ghostly/browser/inPageHost")>()),
  // Another tab holds the lock until the test gives it to this one.
  becomeThePeer: async (_lock: string, onWaiting: () => void) => { onWaiting(); await lockIsOurs.promise; },
  // The tab that pressed Reload asks for the lock again at once.
  untilAskedFor: async () => {},
}));
vi.mock("../../lib/bootCheck", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/bootCheck")>()),
  missingEssentials: async () => [],
}));
vi.mock("../../../../web/src/pwa/serviceWorker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../web/src/pwa/serviceWorker")>();
  return {
    ...actual,
    SHARE_FORWARD_AFTER_MS: 20,
    registerServiceWorker: () => {},
    listenForTaps: () => {},
    // The real one; only the reload is noted rather than done.
    followNewVersion: () => actual.followNewVersion({ reload: () => { reloads.push(window.location.hash); } }),
  };
});

const CODE = "ghostly1p" + "q".repeat(211);

/** A worker that controls the page: the page tells it things (its language, `keepLanguageOffline`), nothing else. */
const fakeWorker = () => ({ postMessage: () => {} });

/** The page's worker, which the new version's worker replaces (`clients.claim()` in sw.ts). */
class FakeContainer extends EventTarget {
  controller: { postMessage: () => void } | null = fakeWorker();
}

describe("a tab that waits while another tab reloads into a new version", () => {
  it("reloads with the link no tab answered back in its address", async () => {
    const workers = new FakeContainer();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: workers });
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    window.history.replaceState(null, "", "/#/");
    document.body.innerHTML = `<div id="root"></div>`;
    vi.stubGlobal("__APP_VERSION__", "0.0.0");
    vi.stubGlobal("__APP_BUILD__", "test");
    void import("../../../../web/src/main");
    await screen.findByText("Ghostly is already open in another tab.", undefined, { timeout: 20_000 });

    // The other tab pressed Reload: its new worker takes every page, and its new page waits for the lock.
    workers.controller = fakeWorker();
    workers.dispatchEvent(new Event("controllerchange"));
    // A link reaches this tab then: it leaves the address, and no tab takes it.
    window.location.hash = `#/${CODE}`;
    await vi.waitFor(() => expect(window.location.hash).toBe("#/"));

    lockIsOurs.take();
    await vi.waitFor(() => expect(reloads).toHaveLength(1));
    expect(reloads[0]).toBe(`#/${CODE}`);
  }, 30_000);
});
