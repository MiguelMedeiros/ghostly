import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppStorePreview, AppStoreSummary, InstalledAppView } from "@ghostly/browser/engine/apps";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.page

// The runner page's header, asked once by the real check: answered here, never fetched in a test.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

/**
 * The installed apps are read once as the Apps page opens and once after its update check. The engine says a check ran
 * (`apps-checked`, to every page, before it answers the page that asked), and the list is read again for that: the page
 * reads it no second time. Each read is a list of every app with its files looked for, drawn again wherever one shows.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const installed = (n: number): InstalledAppView => ({
  ref: `${KEY}/app${n}`, name: `app${n}`, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: `App ${n}`, tagline: "An app",
  version: "1.0.0", sequence: 1, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", permissions: ["chat"], view: "chat",
  from: "https://raw.githubusercontent.com/ana/app/HEAD/app.ghostlyapp", icon: false, installedAt: n, updatedAt: n,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true,
} as unknown as InstalledAppView);

/** The engine's check: it reads the stores (a while), tells every page a check ran, then answers. */
const checkThatTells = async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  fakeEngine.emit({ kind: "apps-checked" });
  return [];
};

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36");
  fakeEngine.on("appList", () => [installed(1), installed(2)]).on("appStoreList", () => []).on("appBuiltIns", () => []);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
});

describe("the Apps page's reads of the installed apps", () => {
  it("reads them once as it opens and once after its update check", async () => {
    fakeEngine.on("appCheckUpdates", checkThatTells);
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("installed-app")).toHaveLength(2);
    await waitFor(() => expect(fakeEngine.callsTo("appCheckUpdates")).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(fakeEngine.callsTo("appList")).toHaveLength(2);
    expect(fakeEngine.callsTo("appBuiltIns")).toHaveLength(2);
  });

  it("with no app installed, reads the stores and the installed apps once: the check read nothing", async () => {
    // The engine's check with no app: it answers at once, reads no store and tells no page.
    fakeEngine.on("appList", () => []).on("appCheckUpdates", () => []);
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findByTestId("apps-none")).toBeInTheDocument();
    await waitFor(() => expect(fakeEngine.callsTo("appCheckUpdates")).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(fakeEngine.callsTo("appStoreList")).toHaveLength(1);
    expect(fakeEngine.callsTo("appList")).toHaveLength(1);
    expect(fakeEngine.callsTo("appBuiltIns")).toHaveLength(1);
  });

  it("reads the stores again after a check that checked an app: it read every store again", async () => {
    fakeEngine.on("appCheckUpdates", async () => { fakeEngine.emit({ kind: "apps-checked" }); return [{ ref: installed(1).ref, outcome: "none", run: { status: "ok" } }]; });
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("installed-app")).toHaveLength(2);
    await waitFor(() => expect(fakeEngine.callsTo("appStoreList")).toHaveLength(2));
  });

  it("still shows what the check found when it ended before the first read answered", async () => {
    let found = false;
    let answer: () => void = () => {};
    fakeEngine.on("appList", () => {
      const list: InstalledAppView[] = found ? [installed(1), { ...installed(2), run: { status: "revoked" } }] : [installed(1), installed(2)];
      // The first read is slow: the check ends (and says so) before it answers.
      return fakeEngine.callsTo("appList").length === 1 ? new Promise<InstalledAppView[]>((resolve) => { answer = () => resolve(list); }) : list;
    }).on("appCheckUpdates", async () => { found = true; fakeEngine.emit({ kind: "apps-checked" }); return []; });
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(fakeEngine.callsTo("appList")).toHaveLength(2));
    await act(async () => { answer(); });
    const rows = await screen.findAllByTestId("installed-app");
    await waitFor(() => expect(rows[1]).toHaveTextContent("Stopped"));
    expect(fakeEngine.callsTo("appList")).toHaveLength(2);
  });
});

/**
 * The stores, on a page left open: the engine's scheduled update check (or another tab's) reads every store again, and
 * another tab's Add, Refresh or Remove changes them. The engine tells every page (`apps-checked`), and the stores are read
 * again for that, as the installed apps are. The page's own Refresh is told the same way: read once for it, not twice.
 */
describe("the Apps page's reads of the stores", () => {
  const store = (n: number): AppStoreSummary => ({
    key: `${KEY.slice(0, -1)}${n}`, fingerprint: "yz7m oxuc bd4u 8aqt", url: `https://raw.githubusercontent.com/ana/store${n}/HEAD/ghostly-store.json`,
    preloaded: false, name: `Store ${n}`, kind: "curated", sequence: 1, expires: 4_000_000_000, expired: false, fetchedAt: 1, apps: [], removed: [],
  } as AppStoreSummary);

  it("reads them again when the engine tells of a check or of another tab's store change", async () => {
    let held = [store(1)];
    fakeEngine.on("appStoreList", () => held).on("appCheckUpdates", () => []);
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("app-store")).toHaveLength(1);
    await waitFor(() => expect(fakeEngine.callsTo("appCheckUpdates")).toHaveLength(1));
    // Another tab added a store.
    held = [store(1), store(2)];
    await act(async () => { fakeEngine.emit({ kind: "apps-checked" }); });
    await waitFor(() => expect(screen.getAllByTestId("app-store")).toHaveLength(2));
    // And removed the first.
    held = [store(2)];
    await act(async () => { fakeEngine.emit({ kind: "apps-checked" }); });
    await waitFor(() => expect(screen.getAllByTestId("app-store")).toHaveLength(1));
    expect(screen.getByTestId("app-store")).toHaveAttribute("data-key", store(2).key);
  });

  it("reads them and the installed apps once after its own Refresh, which the engine tells of", async () => {
    fakeEngine.on("appStoreList", () => [store(1)]).on("appCheckUpdates", () => [])
      .on("appStoreRefresh", async () => { fakeEngine.emit({ kind: "apps-checked" }); return [store(1)]; });
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("app-store")).toHaveLength(1);
    await waitFor(() => expect(fakeEngine.callsTo("appCheckUpdates")).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const [stores, lists] = [fakeEngine.callsTo("appStoreList").length, fakeEngine.callsTo("appList").length];
    fireEvent.click(screen.getByTestId("app-store-refresh"));
    await waitFor(() => expect(fakeEngine.callsTo("appStoreRefresh")).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(fakeEngine.callsTo("appStoreList")).toHaveLength(stores + 1);
    expect(fakeEngine.callsTo("appList")).toHaveLength(lists + 1);
  });

  it("reads them and the installed apps once after its own Add, which the engine tells of", async () => {
    const url = store(2).url;
    const preview: AppStorePreview = { url, key: store(2).key, name: "Store 2", kind: "curated", sequence: 1, apps: 0, fingerprint: "abcd efgh", expires: 9e9, expired: false };
    let held = [store(1)];
    fakeEngine.on("appStoreList", () => held).on("appCheckUpdates", () => []).on("appStorePreview", () => preview)
      .on("appStoreAdd", async () => { held = [store(1), store(2)]; fakeEngine.emit({ kind: "apps-checked" }); return store(2); });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("app-store")).toHaveLength(1);
    await waitFor(() => expect(fakeEngine.callsTo("appCheckUpdates")).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const [stores, lists] = [fakeEngine.callsTo("appStoreList").length, fakeEngine.callsTo("appList").length];
    await user.click(screen.getByTestId("apps-add"));
    await user.type(screen.getByTestId("apps-add-url"), url);
    await user.click(screen.getByTestId("apps-add-check"));
    await user.click(await screen.findByTestId("apps-add-store-confirm"));
    await waitFor(() => expect(screen.getAllByTestId("app-store")).toHaveLength(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(fakeEngine.callsTo("appStoreList")).toHaveLength(stores + 1);
    expect(fakeEngine.callsTo("appList")).toHaveLength(lists + 1);
  });

  it("hands the focus to Add when another tab removes the store whose block has it", async () => {
    let held = [store(1), store(2), store(3)];
    fakeEngine.on("appStoreList", () => held).on("appCheckUpdates", () => []);
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("app-store")).toHaveLength(3);
    const refresh = screen.getAllByTestId("app-store-refresh")[1]!;
    act(() => refresh.focus());
    held = [store(1), store(3)];
    await act(async () => { fakeEngine.emit({ kind: "apps-checked" }); });
    await waitFor(() => expect(screen.getAllByTestId("app-store")).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("apps-add")).toHaveFocus());
  });

  it("shows the read asked last when an older one answers after it", async () => {
    const answers: ((list: AppStoreSummary[]) => void)[] = [];
    fakeEngine.on("appCheckUpdates", () => []).on("appStoreList", () => new Promise<AppStoreSummary[]>((resolve) => answers.push(resolve)));
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(answers).toHaveLength(1));
    await act(async () => { fakeEngine.emit({ kind: "apps-checked" }); });
    await waitFor(() => expect(answers).toHaveLength(2));
    // The newer read (another tab added store 2) answers first, the older one (store 1 only) after it.
    await act(async () => { answers[1]!([store(1), store(2)]); });
    await act(async () => { answers[0]!([store(1)]); });
    expect(screen.getAllByTestId("app-store")).toHaveLength(2);
  });

  it("still reads them after its own Refresh on an engine that tells nothing of it", async () => {
    fakeEngine.on("appStoreList", () => [store(1)]).on("appCheckUpdates", () => []).on("appStoreRefresh", () => [store(1)]);
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("app-store")).toHaveLength(1);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const stores = fakeEngine.callsTo("appStoreList").length;
    fireEvent.click(screen.getByTestId("app-store-refresh"));
    await waitFor(() => expect(fakeEngine.callsTo("appStoreList")).toHaveLength(stores + 1));
  });
});

/**
 * A tell that changed no store (an app installed, updated or uninstalled, its files fetched or dropped, in any tab) has
 * the installed apps read again, not every store: each read is every store's listings, cloned to the page. The engine
 * says which (`stores`); one that says nothing of it is an engine from before, and the stores are read for it, as then.
 */
describe("the Apps page's reads of the stores, by what the tell changed", () => {
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const reads = () => ({ stores: fakeEngine.callsTo("appStoreList").length, lists: fakeEngine.callsTo("appList").length });

  it("reads the stores only on a tell that changed them, or one that says nothing of them", async () => {
    fakeEngine.on("appCheckUpdates", () => []);
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("installed-app")).toHaveLength(2);
    await waitFor(() => expect(fakeEngine.callsTo("appCheckUpdates")).toHaveLength(1));
    await settle();
    let was = reads();
    // An app uninstalled, updated, installed or its files fetched (here or in another tab): no store changed.
    for (let tell = 0; tell < 3; tell++) {
      await act(async () => { fakeEngine.emit({ kind: "apps-checked", stores: false }); });
      await settle();
      expect(reads()).toEqual({ stores: was.stores, lists: was.lists + 1 });
      was = reads();
    }
    // The update check, or a store added, read again or removed.
    await act(async () => { fakeEngine.emit({ kind: "apps-checked", stores: true }); });
    await settle();
    expect(reads()).toEqual({ stores: was.stores + 1, lists: was.lists + 1 });
    was = reads();
    // An engine from before the field.
    await act(async () => { fakeEngine.emit({ kind: "apps-checked" }); });
    await settle();
    expect(reads()).toEqual({ stores: was.stores + 1, lists: was.lists + 1 });
  });

  it("reads the stores once more for the tells that came while the read they asked was on its way, not once each", async () => {
    const answers: (() => void)[] = [];
    fakeEngine.on("appCheckUpdates", () => []).on("appStoreList", () => (fakeEngine.callsTo("appStoreList").length === 1 ? []
      : new Promise<AppStoreSummary[]>((resolve) => answers.push(() => resolve([])))));
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findAllByTestId("installed-app")).toHaveLength(2);
    await waitFor(() => expect(fakeEngine.callsTo("appCheckUpdates")).toHaveLength(1));
    await settle();
    await act(async () => { fakeEngine.emit({ kind: "apps-checked", stores: true }); });
    await waitFor(() => expect(answers).toHaveLength(1));
    for (let tell = 0; tell < 4; tell++) await act(async () => { fakeEngine.emit({ kind: "apps-checked", stores: true }); });
    await settle();
    expect(answers).toHaveLength(1);
    // The read on its way may have read before what they told: one more, for all of them.
    await act(async () => { answers[0]!(); });
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1]!(); });
    await settle();
    expect(fakeEngine.callsTo("appStoreList")).toHaveLength(3);
  });
});
