// covers: apps.page
import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppListing } from "@ghostly/core";
import type { AppCheckResult, AppPreview, AppStoreSummary, BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

/*
 * The install screen opened from a store listing's Install or a built-in app's Open, closed after that control went
 * while it was open (the app installed or allowed in another tab, the listing taken down by the page's own update
 * check): the focus goes where the page would put it, never to the page itself. With the control still there, it goes
 * back to it as before.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const SKEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiego1";
const REF = `${KEY}/chess`;
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";

const app = (patch: Partial<InstalledAppView> = {}): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: "1.2.0",
  sequence: 7, digest: DIGEST, permissions: ["chat"], view: "chat", from: URL_, icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: false, ...patch,
});
const other = (title: string): InstalledAppView => app({ ref: `${KEY}/${title.toLowerCase()}`, name: title.toLowerCase(), title });
const preview = (patch: Partial<AppPreview> = {}): AppPreview => ({
  digest: DIGEST, ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: URL_, icon: null, install: "new", asks: ["chat"],
  run: { status: "ok" }, listedBy: [], unknownPublisher: false, stage: "screen",
  manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess",
    entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
  ...patch,
} as AppPreview);
const offer: BuiltInAppOffer = { ref: REF, publisher: KEY, name: "chess", fingerprint: "yz7m oxuc bd4u 8aqt", digest: DIGEST, url: URL_, title: "Chess", tagline: "Play chess" };
const listing = (ref = REF, title = "Chess") => ({ ref, sequence: 7, digest: DIGEST, urls: [URL_], title, tagline: "Play" }) as unknown as AppListing;
const store = (patch: Partial<AppStoreSummary> = {}): AppStoreSummary => ({
  key: SKEY, fingerprint: "yz7m oxuc bd4u 8aqu", url: "https://raw.githubusercontent.com/ana/store/HEAD/ghostly-store.json", preloaded: false,
  name: "Ana's store", kind: "curated", sequence: 4, expires: 4_000_000_000, expired: false, fetchedAt: 1, apps: [listing()], removed: [], ...patch,
} as AppStoreSummary);

let installed: InstalledAppView[];
let offers: BuiltInAppOffer[];
let stores: AppStoreSummary[];
beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  installed = []; offers = []; stores = [];
  fakeEngine.on("appList", () => installed).on("appBuiltIns", () => offers).on("appStoreList", () => stores).on("appCheckUpdates", () => [])
    .on("appPreview", () => preview());
});
afterEach(() => {
  forgetInstalledApps();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
});

/** Another tab changed the apps: the engine tells this page, which reads them again. */
async function elsewhere(change: () => void) {
  change();
  act(() => fakeEngine.emit({ kind: "apps-checked" }));
  await new Promise((r) => setTimeout(r, 30));
  await act(async () => {});
}

async function openFrom(testId: "app-listing-install" | "built-in-app-open") {
  const rendered = renderApp(<Apps />, { route: "/apps" });
  const opener = (await screen.findAllByTestId(testId)).find((button) => button.closest("[data-ref]")?.getAttribute("data-ref") === REF)!;
  opener.focus();
  await rendered.user.keyboard("{Enter}");
  await screen.findByTestId("app-install-confirm");
  return { ...rendered, opener };
}

async function close(user: ReturnType<typeof renderApp>["user"], how: "Cancel" | "Escape") {
  if (how === "Cancel") await user.click(within(screen.getByTestId("app-install")).getByRole("button", { name: "Cancel" }));
  else await user.keyboard("{Escape}");
  await act(async () => {});
  expect(screen.queryByTestId("app-install")).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
}

/** The page's update check checked an installed app: it reads the stores again. */
const checked: AppCheckResult = { ref: other("Bravo").ref, outcome: "none", run: { status: "ok" } };

const listingRow = () => screen.getAllByTestId("app-listing").find((row) => row.getAttribute("data-ref") === REF)!;

describe("a store listing's install screen", () => {
  for (const how of ["Cancel", "Escape"] as const) {
    it(`installed in another tab meanwhile: ${how} gives the focus to the listing's row, which says Installed`, async () => {
      stores = [store()];
      const { user } = await openFrom("app-listing-install");
      await elsewhere(() => { installed = [app()]; });
      expect(screen.queryByTestId("app-listing-install")).toBeNull();
      await close(user, how);
      expect(document.activeElement).toBe(listingRow());
    });
  }

  it("taken down by the page's update check that ended after it opened: Escape gives the focus to the listing's row and its line", async () => {
    stores = [store()];
    installed = [other("Bravo")];
    let finish: () => void = () => {};
    fakeEngine.on("appCheckUpdates", () => new Promise((resolve) => { finish = () => resolve([checked]); }));
    const { user } = await openFrom("app-listing-install");
    stores = [store({ removed: [{ ref: REF, digest: DIGEST, reason: "It sends spam", at: 2 }] } as Partial<AppStoreSummary>)];
    await act(async () => { finish(); });
    await new Promise((r) => setTimeout(r, 30));
    await act(async () => {});
    expect(screen.getByTestId("app-listing-removed")).toBeTruthy();
    await close(user, "Escape");
    expect(document.activeElement).toBe(listingRow());
  });

  it("dropped from the store's list meanwhile: Escape gives the focus to the store's name", async () => {
    stores = [store({ apps: [listing(), listing(`${KEY}/notes`, "Notes")] })];
    installed = [other("Bravo")];
    let finish: () => void = () => {};
    fakeEngine.on("appCheckUpdates", () => new Promise((resolve) => { finish = () => resolve([checked]); }));
    const { user } = await openFrom("app-listing-install");
    stores = [store({ apps: [listing(`${KEY}/notes`, "Notes")] })];
    await act(async () => { finish(); });
    await new Promise((r) => setTimeout(r, 30));
    await act(async () => {});
    expect(screen.getAllByTestId("app-listing").map((row) => row.getAttribute("data-ref"))).toEqual([`${KEY}/notes`]);
    await close(user, "Escape");
    expect(document.activeElement).toBe(within(screen.getByTestId("app-store")).getAllByRole("button")[0]);
    expect(document.activeElement?.getAttribute("aria-expanded")).not.toBeNull();
  });

  it("its Install still there: Cancel gives the focus back to it", async () => {
    stores = [store()];
    const { user, opener } = await openFrom("app-listing-install");
    await close(user, "Cancel");
    expect(document.activeElement).toBe(opener);
  });
});

describe("a built-in app's first install screen", () => {
  it("allowed in another tab meanwhile: Escape gives the focus to the app's Open in the installed list", async () => {
    offers = [offer];
    fakeEngine.on("appPreview", () => preview({ carried: true } as Partial<AppPreview>));
    const { user } = await openFrom("built-in-app-open");
    await elsewhere(() => { offers = []; installed = [app()]; });
    expect(screen.queryByTestId("built-in-app")).toBeNull();
    await close(user, "Escape");
    expect(document.activeElement).toBe(screen.getByTestId("installed-app-open"));
  });

  it("removed in another tab meanwhile: Cancel gives the focus to Add", async () => {
    offers = [offer];
    installed = [other("Bravo")];
    fakeEngine.on("appPreview", () => preview({ carried: true } as Partial<AppPreview>));
    const { user } = await openFrom("built-in-app-open");
    await elsewhere(() => { offers = []; });
    expect(screen.queryByTestId("built-in-app")).toBeNull();
    await close(user, "Cancel");
    expect(document.activeElement).toBe(screen.getByTestId("apps-add"));
  });

  it("its Open still there: Escape gives the focus back to it", async () => {
    offers = [offer];
    fakeEngine.on("appPreview", () => preview({ carried: true } as Partial<AppPreview>));
    const { user, opener } = await openFrom("built-in-app-open");
    await close(user, "Escape");
    expect(document.activeElement).toBe(opener);
  });
});
