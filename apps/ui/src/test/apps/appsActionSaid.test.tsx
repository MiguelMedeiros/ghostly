// covers: apps.page
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPreview, AppStoreSummary, BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { isolate } from "../../lib/ownStatus";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// Uninstall, Remove (a built-in app or a store), Add store, Update and Install took away the control that had the focus
// and said nothing: the person heard only where the focus landed. Each now says what it did, once, while the focus goes
// where it went before.

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
const STORE_URL = "https://raw.githubusercontent.com/g/s/HEAD/ghostly-store.json";

const installed = (patch: Partial<InstalledAppView> = {}): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess with a contact",
  version: "1.2.0", sequence: 7, digest: DIGEST, permissions: ["chat"], view: "chat", from: URL_, icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true, ...patch,
});
const store = (patch: Partial<AppStoreSummary> = {}): AppStoreSummary => ({ key: "s", fingerprint: "abcd efgh ijkl mnop", url: STORE_URL, preloaded: false,
  name: "Ghostly", kind: "curated", sequence: 1, expires: 2_000_000_000, expired: false, fetchedAt: 1, apps: [], removed: [], ...patch });

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  fakeEngine.on("appBuiltIns", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
});

describe("the Apps page says what an action did", () => {
  it("Uninstall on an app's screen: the focus goes to Add, and the page says which app went", async () => {
    let apps = [installed()];
    fakeEngine.on("appList", () => apps).on("appStoreList", () => []).on("appUninstall", () => { apps = []; return undefined; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(within(await screen.findByTestId("installed-app")).getByRole("button", { name: /details$/ }));
    await user.click(screen.getByTestId("app-uninstall-open"));
    await user.click(screen.getByTestId("app-uninstall-confirm"));
    await waitFor(() => expect(screen.getByTestId("apps-add")).toHaveFocus());
    expect(screen.getByTestId("toast-text").textContent).toBe(`${isolate("Chess")} uninstalled.`);
  });

  it("Remove on a built-in app's row, confirmed: said, by name", async () => {
    let offers: BuiltInAppOffer[] = [{ ref: `${KEY}/blocks`, publisher: KEY, name: "blocks", fingerprint: "yz7m oxuc bd4u 8aqt", digest: DIGEST, url: URL_, title: "Boo Blocks", tagline: "Stack them." }];
    fakeEngine.on("appList", () => []).on("appStoreList", () => []).on("appBuiltIns", () => offers).on("appUninstall", () => { offers = []; return undefined; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(await screen.findByTestId("built-in-app-remove"));
    await user.click(screen.getByTestId("built-in-app-remove-confirm"));
    await waitFor(() => expect(screen.queryByTestId("built-in-app")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("toast-text").textContent).toBe(`${isolate("Boo Blocks")} removed.`));
  });

  it("Remove on a store's block, confirmed: said, by the store's name, in Arabic too", async () => {
    let stores = [store({ name: "Hunt!" })];
    fakeEngine.on("appList", () => []).on("appStoreList", () => stores).on("appStoreRemove", () => { stores = []; return undefined; });
    const { user } = renderApp(<Apps />, { route: "/apps", language: "ar" });
    await user.click(await screen.findByTestId("app-store-remove"));
    await user.click(screen.getByTestId("app-store-remove-confirm"));
    await waitFor(() => expect(screen.queryByTestId("app-store")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("apps-add")).toHaveFocus());
    expect(screen.getByTestId("toast-text").textContent).toBe(`تمت إزالة المتجر ${isolate("Hunt!")}.`);
  });

  it("Add store, confirmed: the dialog gives the focus back to Add, and the page says which store came", async () => {
    let stores: AppStoreSummary[] = [];
    fakeEngine.on("appList", () => []).on("appStoreList", () => stores)
      .on("appStorePreview", () => ({ key: "s", fingerprint: "abcd efgh ijkl mnop", url: STORE_URL, name: "Ghostly", kind: "curated" as const, sequence: 1, expires: 2_000_000_000, expired: false, apps: 3 }))
      .on("appStoreAdd", () => { stores = [store()]; return stores[0]!; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(await screen.findByTestId("apps-add"));
    await user.type(screen.getByTestId("apps-add-url"), STORE_URL);
    await user.click(screen.getByTestId("apps-add-check"));
    await user.click(await screen.findByTestId("apps-add-store-confirm"));
    await waitFor(() => expect(screen.queryByTestId("apps-add-dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("toast-text").textContent).toBe(`Store ${isolate("Ghostly")} added.`));
    expect(await screen.findByTestId("app-store")).toBeInTheDocument();
  });

  it("Add store: the store is said once the focus is back on Add, not as the dialog closes", async () => {
    let stores: AppStoreSummary[] = [];
    fakeEngine.on("appList", () => []).on("appStoreList", () => stores)
      .on("appStorePreview", () => ({ key: "s", fingerprint: "abcd efgh ijkl mnop", url: STORE_URL, name: "Ghostly", kind: "curated" as const, sequence: 1, expires: 2_000_000_000, expired: false, apps: 3 }))
      .on("appStoreAdd", () => { stores = [store()]; return stores[0]!; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(await screen.findByTestId("apps-add"));
    await user.type(screen.getByTestId("apps-add-url"), STORE_URL);
    await user.click(screen.getByTestId("apps-add-check"));
    const confirm = await screen.findByTestId("apps-add-store-confirm");
    // What the toast says at the moment the focus lands back on Add: a line there already is read over by that move.
    let atFocus: string | null = null;
    const add = screen.getByTestId("apps-add");
    const onFocus = () => { atFocus = screen.queryByTestId("toast-text")?.textContent ?? ""; };
    add.addEventListener("focus", onFocus);
    await user.click(confirm);
    await waitFor(() => expect(screen.getByTestId("toast-text").textContent).toBe(`Store ${isolate("Ghostly")} added.`));
    add.removeEventListener("focus", onFocus);
    expect(add).toHaveFocus();
    expect(atFocus).toBe("");
  });

  it("Update on a waiting update: the screen keeps the focus, and says the new version", async () => {
    let apps = [installed({ pending: { sequence: 8, version: "1.3.0", added: [] } })];
    fakeEngine.on("appList", () => apps).on("appStoreList", () => [])
      .on("appUpdateAccept", () => { apps = [installed({ version: "1.3.0", sequence: 8 })]; return apps[0]!; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(within(await screen.findByTestId("installed-app")).getByRole("button", { name: /details$/ }));
    (await screen.findByTestId("app-update-accept")).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByTestId("app-update")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("app-details")).toHaveFocus());
    // Said in the screen, which is modal: a line outside it may not be read while it is open.
    expect(within(screen.getByTestId("app-details")).getByTestId("app-update-said").textContent).toBe(`${isolate("Chess")} updated to \u20661.3.0\u2069.`);
  });

  it("Install from a store's listing: the focus goes to the app's Open, and the page says it was installed", async () => {
    let apps: InstalledAppView[] = [];
    const preview: AppPreview = { digest: DIGEST, ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: URL_, icon: null, install: "new", asks: ["chat"],
      run: { status: "ok" }, listedBy: [], unknownPublisher: false, stage: `${DIGEST}\nscreen`,
      manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess",
        entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] } };
    fakeEngine.on("appList", () => apps)
      .on("appStoreList", () => [store({ apps: [{ ref: REF, sequence: 7, digest: DIGEST, urls: [URL_], title: "Chess", tagline: "Play chess" }] })])
      .on("appPreview", () => preview).on("appInstall", () => { apps = [installed()]; return apps[0]!; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(within(await screen.findByTestId("app-store")).getByTestId("app-listing-install"));
    await user.click(await screen.findByTestId("app-install-confirm"));
    await waitFor(() => expect(within(screen.getByTestId("installed-app")).getByTestId("installed-app-open")).toHaveFocus());
    expect(screen.getByTestId("toast-text").textContent).toBe(`${isolate("Chess")} installed.`);
  });

  it("Update on a store's listing of a newer version: the page says the app was updated to it, not installed", async () => {
    let apps = [installed()];
    const preview: AppPreview = { digest: DIGEST, ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: URL_, icon: null, install: "update", asks: [],
      run: { status: "ok" }, listedBy: [], unknownPublisher: false, stage: `${DIGEST}\nscreen`,
      manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "1.3.0", sequence: 8, kind: "mini-app", title: "Chess", tagline: "Play chess",
        entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] } };
    fakeEngine.on("appList", () => apps)
      .on("appStoreList", () => [store({ apps: [{ ref: REF, sequence: 8, digest: DIGEST, urls: [URL_], title: "Chess", tagline: "Play chess" }] })])
      .on("appPreview", () => preview).on("appInstall", () => { apps = [installed({ version: "1.3.0", sequence: 8 })]; return apps[0]!; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(within(await screen.findByTestId("app-store")).getByTestId("app-listing-update"));
    await user.click(await screen.findByTestId("app-install-confirm"));
    await waitFor(() => expect(within(screen.getByTestId("installed-app")).getByTestId("installed-app-open")).toHaveFocus());
    expect(screen.getByTestId("toast-text").textContent).toBe(`${isolate("Chess")} updated to ⁦1.3.0⁩.`);
  });

  it("Update says the new version only once the screen has the focus, not while the list is still being read again", async () => {
    let apps = [installed({ pending: { sequence: 8, version: "1.3.0", added: [] } })];
    let release = () => {};
    let gate: Promise<void> | null = null;
    fakeEngine.on("appList", async () => { if (gate) await gate; return apps; }).on("appStoreList", () => [])
      .on("appUpdateAccept", () => { apps = [installed({ version: "1.3.0", sequence: 8 })]; gate = new Promise((r) => { release = r; }); return apps[0]!; });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(within(await screen.findByTestId("installed-app")).getByRole("button", { name: /details$/ }));
    (await screen.findByTestId("app-update-accept")).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(gate).not.toBeNull());
    await act(async () => {});
    expect(screen.getByTestId("app-update")).toBeInTheDocument();
    expect(screen.getByTestId("app-update-said").textContent).toBe("");
    act(() => release());
    await waitFor(() => expect(screen.queryByTestId("app-update")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("app-details")).toHaveFocus());
    await waitFor(() => expect(screen.getByTestId("app-update-said").textContent).toMatch(/updated to/));
  });
});

describe("the Apps page says no success when nothing of its own worked", () => {
  it("an app uninstalled in another tab while its screen is open here: the screen goes, and no 'uninstalled' is said", async () => {
    let apps = [installed()];
    fakeEngine.on("appList", () => apps).on("appStoreList", () => []);
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(within(await screen.findByTestId("installed-app")).getByRole("button", { name: /details$/ }));
    apps = [];
    act(() => fakeEngine.emit({ kind: "apps-checked" }));
    await waitFor(() => expect(screen.queryByTestId("app-details")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("apps-add")).toHaveFocus());
    await act(async () => {});
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("Remove on a store another tab removed meanwhile: why it failed is said, never 'removed'", async () => {
    let stores = [store({ name: "Hunt" })];
    fakeEngine.on("appList", () => []).on("appStoreList", () => stores)
      .on("appStoreRemove", () => { stores = []; throw new Error("no-store: No such store"); });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(await screen.findByTestId("app-store-remove"));
    await user.click(screen.getByTestId("app-store-remove-confirm"));
    await waitFor(() => expect(screen.queryByTestId("app-store")).not.toBeInTheDocument());
    await act(async () => {});
    expect(screen.getByTestId("toast")).toHaveAttribute("data-tone", "error");
    expect(screen.getByTestId("toast-text").textContent).not.toMatch(/removed/);
  });

  it("an Update that fails says no update: the screen's line stays empty", async () => {
    const apps = [installed({ pending: { sequence: 8, version: "1.3.0", added: [] } })];
    fakeEngine.on("appList", () => apps).on("appStoreList", () => [])
      .on("appUpdateAccept", () => { throw new Error("offline: You are offline"); });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(within(await screen.findByTestId("installed-app")).getByRole("button", { name: /details$/ }));
    await user.click(await screen.findByTestId("app-update-accept"));
    await waitFor(() => expect(screen.getByTestId("app-update-accept")).not.toBeDisabled());
    expect(screen.getByTestId("app-update-said").textContent).toBe("");
  });
});
