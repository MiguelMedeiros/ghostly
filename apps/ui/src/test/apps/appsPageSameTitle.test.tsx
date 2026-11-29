import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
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
 * Two installed apps with one title (a copy of a known app from another publisher) on the Apps page: each row says whose
 * it is, by its publisher's fingerprint, as the chat's + → Apps does. Else both rows, and their Open, read alike, and
 * nothing on the page told the copy from the app the person meant.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const COPY = "q3kbn9s1x7w5ehd2ufc8m4tpy6ragjz0vlo3niek5bx7d1wq9s2ch";
const app = (publisher: string, fingerprint: string, title = "Chess"): InstalledAppView => ({
  ref: `${publisher}/chess`, name: "chess", publisher, fingerprint, title, tagline: "Play chess",
  version: "1.0.0", sequence: 1, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", permissions: ["chat"], view: "chat",
  from: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true,
} as unknown as InstalledAppView);

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36");
  fakeEngine.on("appStoreList", () => []).on("appBuiltIns", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
});

describe("the Apps page with two installed apps of the same title", () => {
  it("tells them apart: each row shows its publisher's fingerprint, and their names differ", async () => {
    fakeEngine.on("appList", () => [app(KEY, "yz7m oxuc bd4u 8aqt"), app(COPY, "q3kb n9s1 x7w5 ehd2", "Ｃｈｅｓｓ")]);
    renderApp(<Apps />, { route: "/apps" });
    const [first, other] = await screen.findAllByTestId("installed-app") as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent("yz7m oxuc bd4u 8aqt");
    expect(other).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
    // A screen reader's row names and Opens differ too.
    const names = [first, other].map((row) => row.querySelector("button")!.getAttribute("aria-label"));
    expect(names[0]).toContain("yz7m oxuc bd4u 8aqt");
    expect(names[1]).toContain("q3kb n9s1 x7w5 ehd2");
    const opens = screen.getAllByTestId("installed-app-open").map((b) => b.getAttribute("aria-label"));
    expect(new Set(opens).size).toBe(2);
  });

  it("an installed copy with a built-in app's title shows its fingerprint", async () => {
    const offer: BuiltInAppOffer = { ref: `${KEY}/chess`, publisher: KEY, name: "chess", fingerprint: "yz7m oxuc bd4u 8aqt", digest: "d", url: "https://example.com/c.ghostlyapp", title: "Chess", tagline: "Play chess" };
    fakeEngine.on("appList", () => [app(COPY, "q3kb n9s1 x7w5 ehd2")]).on("appBuiltIns", () => [offer]);
    renderApp(<Apps />, { route: "/apps" });
    expect(await screen.findByTestId("installed-app")).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
  });

  it("an app whose title is its own shows no fingerprint, as before", async () => {
    fakeEngine.on("appList", () => [app(KEY, "yz7m oxuc bd4u 8aqt"), app(COPY, "q3kb n9s1 x7w5 ehd2", "Chess 2")]);
    renderApp(<Apps />, { route: "/apps" });
    for (const row of await screen.findAllByTestId("installed-app")) expect(row).not.toHaveTextContent(/yz7m|q3kb/);
  });
});
