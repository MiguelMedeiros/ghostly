// covers: apps.page
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * A store's search finds what its rows show: the title and the tagline, or, for a listing the store took down, the
 * line that says so ("Removed by <store>: <reason>") in place of its tagline, which the row no longer shows.
 */

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";

// 60 listings, so the search is shown. App 3 is taken down and its tagline has "wizard"; App 5 is not and has "spells".
const taglines: Record<number, string> = { 3: "Cast spells as a wizard", 5: "Cast spells in duels" };
const apps = Array.from({ length: 60 }, (_, i) => ({ ref: `${KEY}/app${i}`, sequence: 1, digest: DIGEST, urls: [URL_], title: `App ${i}`, tagline: taglines[i] ?? `Tagline ${i}` }));
const store = () => ({ key: "s", fingerprint: "abcd efgh ijkl mnop", url: "https://raw.githubusercontent.com/g/s/HEAD/ghostly-store.json", preloaded: false,
  name: "Big", kind: "indexed" as const, sequence: 1, expires: 2_000_000_000, expired: false, fetchedAt: 1, apps,
  removed: [{ ref: `${KEY}/app3`, digest: DIGEST, reason: "Sends your chats away", at: 1 }] });

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(async () => {});
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36");
  fakeEngine.on("appList", () => []).on("appStoreList", () => [store()]).on("appBuiltIns", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
  forgetAppsAvailable();
  forgetInstalledApps();
});

async function search(words: string, language?: "pt") {
  const { user } = renderApp(<Apps />, { route: "/apps", language });
  const listing = await screen.findByTestId("app-store-listing");
  await user.type(screen.getByTestId("app-store-filter"), words);
  return { listing, refs: () => within(listing).queryAllByTestId("app-listing").map((r) => r.getAttribute("data-ref")) };
}

describe("a store's search finds what its rows show", () => {
  it("a taken-down listing is not found by its tagline, which its row no longer shows", async () => {
    const { listing, refs } = await search("wizard");
    expect(refs()).toEqual([]);
    expect(listing).toHaveTextContent("No app in this store matches.");
    await waitFor(() => expect(screen.getByTestId("app-store-found")).toHaveTextContent("No app in this store matches."));
  });

  it("a taken-down listing is found by the reason its row shows", async () => {
    const { refs } = await search("chats away");
    expect(refs()).toEqual([`${KEY}/app3`]);
    expect(screen.getByTestId("app-listing-removed")).toHaveTextContent("Removed by \u2068Big\u2069: \u2068Sends your chats away\u2069");
    await waitFor(() => expect(screen.getByTestId("app-store-found")).toHaveTextContent(/^1 app$/));
  });

  it("a taken-down listing is found by its row's line as read, store's name and reason together", async () => {
    const { refs } = await search("removed by big: sends");
    expect(refs()).toEqual([`${KEY}/app3`]);
    await waitFor(() => expect(screen.getByTestId("app-store-found")).toHaveTextContent(/^1 app$/));
  });

  it("a listing still on sale is found by its tagline, and the taken-down one beside it is not", async () => {
    const { refs } = await search("spells");
    expect(refs()).toEqual([`${KEY}/app5`]);
    await waitFor(() => expect(screen.getByTestId("app-store-found")).toHaveTextContent(/^1 app$/));
  });

  it("by title, a taken-down listing is found as before", async () => {
    const { refs } = await search("App 3");
    expect(refs()).toEqual([3, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39].map((i) => `${KEY}/app${i}`));
    await waitFor(() => expect(screen.getByTestId("app-store-found")).toHaveTextContent(/^11 apps$/));
  });

  it("in another language, the removed line is searched as it is shown in that language", async () => {
    const { refs } = await search("Removido por Big", "pt");
    expect(refs()).toEqual([`${KEY}/app3`]);
    expect(screen.getByTestId("app-listing-removed")).toHaveTextContent("Removido por \u2068Big\u2069: \u2068Sends your chats away\u2069");
  });

  it("in another language, the English words the row does not show find nothing", async () => {
    const { refs } = await search("Removed by", "pt");
    expect(refs()).toEqual([]);
  });
});
