// covers: apps.page
import { screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppStoreSummary } from "@ghostly/browser/engine/apps";
import type { SignedAppRevocation } from "@ghostly/core";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * A version a store's own index revokes is left out of the Apps page's listing, as the website's store page leaves it
 * out: listed, it showed as any other with Install, and the install screen then refused it. Another version of the
 * same app, which that revocation does not name, stays listed.
 */

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const REVOKED = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const KEPT = "Q2hlc3MgdmVyc2lvbiBlaWdodCBpcyBub3QgcmV2b2tlZA";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";

// Signed by the app's publisher (the engine verified it when it read the index): it names one digest of the app.
const revocation: SignedAppRevocation = {
  statement: { ghostlyRevoke: 1, app: REF, digests: [REVOKED], reason: "Leaked key" },
  signature: { alg: "ed25519", key: KEY, sig: "c2lnbmF0dXJl" },
};
const store = (n: number, digest: string, sequence: number): AppStoreSummary => ({
  key: `s${n}`, fingerprint: "abcd efgh ijkl mnop", url: `https://raw.githubusercontent.com/g/s${n}/HEAD/ghostly-store.json`, preloaded: false,
  name: `Store ${n}`, kind: "curated", sequence: 1, expires: 2_000_000_000, expired: false, fetchedAt: 1,
  apps: [{ ref: REF, sequence, digest, urls: [URL_], title: `Chess ${n}`, tagline: "Play chess with a contact" }],
  removed: [], revoked: [revocation],
});

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(async () => {});
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36");
  fakeEngine.on("appList", () => []).on("appBuiltIns", () => []).on("appCheckUpdates", () => [])
    .on("appStoreList", () => [store(1, REVOKED, 7), store(2, KEPT, 8)]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
  forgetAppsAvailable();
  forgetInstalledApps();
});

describe("a store listing its index revokes", () => {
  it("is left out of the page; the same app's version the revocation does not name stays, with Install", async () => {
    renderApp(<Apps />, { route: "/apps" });
    const listing = await screen.findByTestId("app-listing");
    expect(screen.getAllByTestId("app-listing")).toHaveLength(1);
    expect(listing).toHaveTextContent("Chess 2");
    expect(within(listing).getByTestId("app-listing-install")).toBeInTheDocument();
    expect(screen.queryByText("Chess 1")).not.toBeInTheDocument();
  });
});
