// covers: apps.page
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { isolate } from "../../lib/ownStatus";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

/**
 * An installed or built-in app's row that goes from under the keyboard focus because another tab uninstalled, allowed
 * or removed its app (the engine's `apps-checked`, the lists read again) hands the focus to the same control of the
 * next row, else of the one before, else to Add: never to the page, and never taken from where it is when the row that
 * went did not have it.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const app = (title: string, patch: Partial<InstalledAppView> = {}): InstalledAppView => ({
  ref: `${KEY}/${title.toLowerCase()}`, name: title.toLowerCase(), publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title, tagline: "A game",
  version: "1.2.0", sequence: 7, digest: DIGEST, permissions: ["chat"], view: "chat", from: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp",
  icon: false, installedAt: 1, updatedAt: 1, run: { status: "ok" }, listedBy: [], unknownPublisher: false, ...patch,
});
const builtIn = (title: string): BuiltInAppOffer => ({
  ref: `${KEY}/${title.toLowerCase().replace(/ /g, "-")}`, publisher: KEY, name: title.toLowerCase().replace(/ /g, "-"), fingerprint: "yz7m oxuc bd4u 8aqt", digest: DIGEST,
  url: "https://raw.githubusercontent.com/ana/blocks/HEAD/app.ghostlyapp", title, tagline: "Comes with Ghostly",
});

let installed: InstalledAppView[] = [];
let offers: BuiltInAppOffer[] = [];
beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  installed = []; offers = [];
  fakeEngine.on("appList", () => installed).on("appBuiltIns", () => offers).on("appStoreList", () => []).on("appCheckUpdates", () => [])
    .on("appUninstall", ({ ref }: { ref: string }) => { offers = offers.filter((a) => a.ref !== ref); installed = installed.filter((a) => a.ref !== ref); });
});
afterEach(() => {
  forgetInstalledApps();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
});

const rowOf = (testId: "installed-app" | "built-in-app", title: string) => {
  const row = screen.getAllByTestId(testId).find((r) => r.getAttribute("data-ref")?.endsWith(`/${title.toLowerCase().replace(/ /g, "-")}`));
  if (!row) throw new Error(`no ${testId} row for ${title}`);
  return row;
};
const detailsOf = (title: string) => new RegExp(`^${isolate(title)} .*: details$`);

/** Another tab changed the apps: the engine tells every page, and this one reads its lists again. */
async function elsewhere(change: () => void, rows: { installed: number; builtIn: number }) {
  change();
  act(() => fakeEngine.emit({ kind: "apps-checked" }));
  await waitFor(() => {
    expect(screen.queryAllByTestId("installed-app")).toHaveLength(rows.installed);
    expect(screen.queryAllByTestId("built-in-app")).toHaveLength(rows.builtIn);
  });
  // The page's effects after that read.
  await act(async () => {});
}

/** The focus is on a real control the keyboard reaches, there and enabled, named for the app it is for. */
function expectFocusOn(name: string | RegExp, testId: string) {
  const active = document.activeElement as HTMLElement | null;
  expect(active).not.toBe(document.body);
  expect(active?.tagName).toBe("BUTTON");
  expect(active?.isConnected).toBe(true);
  expect((active as HTMLButtonElement).disabled).toBe(false);
  expect(active?.getAttribute("data-testid")).toBe(testId);
  expect(active).toHaveAccessibleName(name);
}

describe("an installed app's row uninstalled in another tab with the focus in it", () => {
  beforeEach(() => { installed = [app("Alpha"), app("Bravo"), app("Charlie")]; });

  it("hands its Open's focus to the next row's Open (the middle one of three)", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(3));
    within(rowOf("installed-app", "Bravo")).getByTestId("installed-app-open").focus();
    await elsewhere(() => { installed = installed.filter((a) => a.title !== "Bravo"); }, { installed: 2, builtIn: 0 });
    expectFocusOn(`Open ${isolate("Charlie")}`, "installed-app-open");
    expect(rowOf("installed-app", "Charlie")).toContainElement(document.activeElement as HTMLElement);
  });

  it("hands its name's focus to the next row's name", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(3));
    within(rowOf("installed-app", "Bravo")).getByRole("button", { name: detailsOf("Bravo") }).focus();
    await elsewhere(() => { installed = installed.filter((a) => a.title !== "Bravo"); }, { installed: 2, builtIn: 0 });
    expectFocusOn(detailsOf("Charlie"), "installed-app-details");
  });

  it("the last row hands it to the row before it", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(3));
    within(rowOf("installed-app", "Charlie")).getByTestId("installed-app-open").focus();
    await elsewhere(() => { installed = installed.filter((a) => a.title !== "Charlie"); }, { installed: 2, builtIn: 0 });
    expectFocusOn(`Open ${isolate("Bravo")}`, "installed-app-open");
  });

  it("the row after it gone in the same read too: the next one still there takes it", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(3));
    within(rowOf("installed-app", "Alpha")).getByTestId("installed-app-open").focus();
    await elsewhere(() => { installed = [app("Charlie")]; }, { installed: 1, builtIn: 0 });
    expectFocusOn(`Open ${isolate("Charlie")}`, "installed-app-open");
  });

  it("the next row's Open gone (its app stopped): that row's first control takes it", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(3));
    within(rowOf("installed-app", "Bravo")).getByTestId("installed-app-open").focus();
    await elsewhere(() => { installed = [app("Alpha"), app("Charlie", { run: { status: "revoked" } as InstalledAppView["run"] })]; }, { installed: 2, builtIn: 0 });
    expectFocusOn(detailsOf("Charlie"), "installed-app-details");
  });

  it("the only row hands it to Add", async () => {
    installed = [app("Alpha")];
    renderApp(<Apps />, { route: "/apps" });
    within(await screen.findByTestId("installed-app")).getByTestId("installed-app-open").focus();
    await elsewhere(() => { installed = []; }, { installed: 0, builtIn: 0 });
    expectFocusOn("Add", "apps-add");
  });

  it("another row going leaves the focus where it is", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(3));
    const open = within(rowOf("installed-app", "Alpha")).getByTestId("installed-app-open");
    open.focus();
    await elsewhere(() => { installed = installed.filter((a) => a.title !== "Bravo"); }, { installed: 2, builtIn: 0 });
    expect(open).toHaveFocus();
    expectFocusOn(`Open ${isolate("Alpha")}`, "installed-app-open");
  });

  it("a row going without the focus takes nothing from where it is (Add)", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(3));
    const add = screen.getByTestId("apps-add");
    add.focus();
    await elsewhere(() => { installed = [app("Alpha")]; }, { installed: 1, builtIn: 0 });
    expect(add).toHaveFocus();
  });
});

describe("a built-in app's row allowed or removed in another tab with the focus in it", () => {
  beforeEach(() => { offers = [builtIn("Boo Blocks"), builtIn("Chess")]; });

  it("allowed there: its Open's focus goes to the next row's Open", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("built-in-app")).toHaveLength(2));
    within(rowOf("built-in-app", "Boo Blocks")).getByTestId("built-in-app-open").focus();
    // Allowed there: the same app, installed now under the same ref.
    await elsewhere(() => { offers = [builtIn("Chess")]; installed = [app("Boo Blocks", { ref: builtIn("Boo Blocks").ref, name: builtIn("Boo Blocks").name })]; }, { installed: 1, builtIn: 1 });
    expectFocusOn(`Open ${isolate("Chess")}`, "built-in-app-open");
  });

  it("removed there: its Remove's focus goes to the next row's Remove", async () => {
    renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("built-in-app")).toHaveLength(2));
    within(rowOf("built-in-app", "Boo Blocks")).getByTestId("built-in-app-remove").focus();
    await elsewhere(() => { offers = [builtIn("Chess")]; }, { installed: 0, builtIn: 1 });
    expectFocusOn(`Remove ${isolate("Chess")}`, "built-in-app-remove");
  });

  it("the last one removed there: the installed row before it takes it, else Add", async () => {
    installed = [app("Alpha")];
    offers = [builtIn("Chess")];
    renderApp(<Apps />, { route: "/apps" });
    within(await screen.findByTestId("built-in-app")).getByTestId("built-in-app-open").focus();
    await elsewhere(() => { offers = []; }, { installed: 1, builtIn: 0 });
    expectFocusOn(`Open ${isolate("Alpha")}`, "installed-app-open");
    await elsewhere(() => { installed = []; }, { installed: 0, builtIn: 0 });
    expectFocusOn("Add", "apps-add");
  });

  it("its Remove here still gives the focus to Add once the row is gone", async () => {
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await waitFor(() => expect(screen.getAllByTestId("built-in-app")).toHaveLength(2));
    await user.click(within(rowOf("built-in-app", "Boo Blocks")).getByTestId("built-in-app-remove"));
    await user.click(screen.getByTestId("built-in-app-remove-confirm"));
    await waitFor(() => expect(screen.getAllByTestId("built-in-app")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("apps-add")).toHaveFocus());
  });
});
