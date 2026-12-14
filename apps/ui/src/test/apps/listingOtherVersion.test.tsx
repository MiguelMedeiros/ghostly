// covers: apps.page
import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPreview, AppStoreSummary, InstalledAppView } from "@ghostly/browser/engine/apps";
import type { AppListing } from "@ghostly/core";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps, refreshInstalledApps } from "../../lib/apps/installed";
import { isolate } from "../../lib/ownStatus";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * A store's listing of another version of an installed app. Installed under its ref is not that version installed: a
 * store listing a newer one than the one installed (from another store, whose hold on the app's updates keeps that one
 * from arriving) offers it, and says which version is installed; the same version, or an older one, says Installed and
 * offers nothing (Install refuses an older version).
 */

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const V7 = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const V8 = "Qm8xN2Rh_c2VxdWVuY2UtOC1idW5kbGUtZGlnZXN0LTAx";
const V6 = "Qm8xN2Rh_c2VxdWVuY2UtNi1idW5kbGUtZGlnZXN0LTAx";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";

const listing = (sequence: number, digest: string): AppListing => ({ ref: REF, sequence, digest, urls: [URL_], title: "Chess", tagline: "Play chess with a contact" });
const store = (key: string, name: string, apps: AppListing[], removed: AppStoreSummary["removed"] = []): AppStoreSummary => ({
  key, fingerprint: "abcd efgh ijkl mnop", url: `https://raw.githubusercontent.com/g/${key}/HEAD/ghostly-store.json`, preloaded: false,
  name, kind: "curated", sequence: 1, expires: 2_000_000_000, expired: false, fetchedAt: 1, apps, removed,
});
let version: { sequence: number; digest: string; version: string };
const installed = (): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: version.version,
  sequence: version.sequence, digest: version.digest, permissions: ["chat"], view: "chat", from: URL_, icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [{ key: "a", name: "Store A", kind: "curated" }], unknownPublisher: false,
});
// What the engine shows for store B's listing of version 8: an update, which ends store A's hold and pins it to B.
const preview = (): AppPreview => ({
  digest: V8, ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: URL_, icon: null,
  install: "update", asks: [], run: { status: "ok" }, listedBy: [{ key: "b", name: "Store B", kind: "curated" }], unknownPublisher: false, stage: "screen",
  leavesStore: { key: "a", name: "Store A", to: "b" },
  manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "2.0.0", sequence: 8, kind: "mini-app", title: "Chess", tagline: "Play chess with a contact",
    entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
});

function stores(b: AppListing, removed: AppStoreSummary["removed"] = []) {
  fakeEngine.on("appStoreList", () => [store("a", "Store A", [listing(7, V7)]), store("b", "Store B", [b], removed)]);
}

async function rowOf(name: string) {
  const block = (await screen.findAllByTestId("app-store")).find((s) => s.dataset.key === name)!;
  return within(block).findByTestId("app-listing");
}

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(async () => {});
  version = { sequence: 7, digest: V7, version: "1.2.0" };
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36");
  fakeEngine.on("appList", () => [installed()]).on("appBuiltIns", () => []).on("appCheckUpdates", () => []).on("appPreview", () => preview());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
  forgetAppsAvailable();
  forgetInstalledApps();
});

describe("a store's listing of another version of an installed app", () => {
  it("a newer one is not Installed: it says what is installed and its Update opens the install screen for this store's listing", async () => {
    stores(listing(8, V8));
    const { user } = renderApp(<Apps />, { route: "/apps" });
    const b = await rowOf("b");
    expect(within(b).queryByText("Installed")).not.toBeInTheDocument();
    expect(within(b).getByTestId("app-listing-have")).toHaveTextContent(`Version ${isolate("1.2.0")} installed`);
    const update = within(b).getByTestId("app-listing-update");
    expect(update).toHaveTextContent("Update");
    expect(update).toHaveAccessibleName(`Update ${isolate("Chess")}`);
    // The store the app is pinned to, listing the installed version, still says Installed.
    const a = await rowOf("a");
    expect(a).toHaveTextContent("Installed");
    expect(within(a).queryByRole("button")).not.toBeInTheDocument();

    await user.click(update);
    expect(await screen.findByTestId("app-install-confirm")).toHaveTextContent("Update");
    expect(fakeEngine.callsTo("appPreview")).toEqual([{ store: "b", ref: REF }]);
    expect(screen.getByTestId("app-install-leaves-store")).toHaveTextContent("Installing this version from here ends that: its updates then come only once this store lists them.");
  });

  it("the same version: Installed, nothing to press", async () => {
    stores(listing(7, V7));
    renderApp(<Apps />, { route: "/apps" });
    const b = await rowOf("b");
    expect(b).toHaveTextContent("Installed");
    expect(within(b).queryByTestId("app-listing-have")).not.toBeInTheDocument();
    expect(within(b).queryByRole("button")).not.toBeInTheDocument();
  });

  it("an older one: Installed (a newer one is), with no offer to go back to it", async () => {
    stores(listing(6, V6));
    renderApp(<Apps />, { route: "/apps" });
    const b = await rowOf("b");
    expect(b).toHaveTextContent("Installed");
    expect(within(b).queryByRole("button")).not.toBeInTheDocument();
  });

  it("a newer one the store took down: no Update, and not Installed", async () => {
    stores(listing(8, V8), [{ ref: REF, digest: V8, reason: "Malware", at: 1 }]);
    renderApp(<Apps />, { route: "/apps" });
    const b = await rowOf("b");
    expect(within(b).getByTestId("app-listing-removed")).toHaveTextContent(/Malware/);
    expect(b).not.toHaveTextContent("Installed");
    expect(within(b).queryByRole("button")).not.toBeInTheDocument();
  });

  it("updated in another tab while its Update has the focus: the row, now saying Installed, takes the focus", async () => {
    stores(listing(8, V8));
    renderApp(<Apps />, { route: "/apps" });
    const b = await rowOf("b");
    within(b).getByTestId("app-listing-update").focus();
    version = { sequence: 8, digest: V8, version: "2.0.0" };
    await act(() => refreshInstalledApps());
    expect(within(b).queryByTestId("app-listing-update")).not.toBeInTheDocument();
    expect(b).toHaveTextContent("Installed");
    // Focusable from script only (in a browser, a row without it never takes the focus).
    expect(b).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toBe(b);
  });
});
