import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appFingerprint } from "@ghostly/core";
import { DEFAULT_STORE_KEY } from "@ghostly/browser/engine/appDefaults";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { InstalledAppDialog } from "../../components/apps/AppInstallDialog";
import { stoppedSaid } from "../../components/apps/stoppedSaid";
import { takedownText } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { LOCALES as locales } from "../i18n/locales";
import { translateWith } from "../../locales/translate";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.takedown

// The runner page's header, asked once by the real check: answered here, never fetched in a test.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

/*
 * A store's name is its own words: one the person added may call itself "Ghostly Store". Its "In <store>" line on the
 * details screen carries its fingerprint, and so does its "Removed by <store>" line, wherever it says it (the details
 * screen, what the Apps page says when the app stops, the notice where the app ran). The official store, known by its
 * key, is named alone.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const OTHER = "k5ir8khn4emft7zskr7qo7x876ntwxfiegooyz7moxucbd4u8aqt";
const en = translateWith(locales.en, "en");
const removedBy = (store: string): InstalledAppView["run"] => ({ status: "removed", by: [{ store, name: "Ghostly Store", reason: "Malware reported", at: 1 }] });

const installed = (store: string): InstalledAppView => ({
  ref: `${KEY}/chess`, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess with a contact",
  version: "1.2.0", sequence: 7, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", permissions: ["chat"], view: "chat",
  from: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run: removedBy(store), listedBy: [{ key: store, name: "Ghostly Store", kind: "curated" }], unknownPublisher: false,
});

beforeEach(() => {
  forgetAppsAvailable();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  fakeEngine.on("appStoreList", () => []).on("appBuiltIns", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a store's takedown line", () => {
  it("names a store that is not the official one with its fingerprint on the details screen, as its In line does", async () => {
    renderApp(<InstalledAppDialog app={installed(OTHER)} onClose={() => {}} onOpen={() => {}} />);
    const fingerprint = appFingerprint(OTHER);
    expect((await screen.findAllByTestId("app-store-line"))[0]).toHaveTextContent(fingerprint);
    expect(screen.getByTestId("app-run-line")).toHaveTextContent(`Removed by \u2068Ghostly Store\u2069 \u2066${fingerprint}\u2069: \u2068Malware reported\u2069`);
  });

  it("names the official store alone", async () => {
    renderApp(<InstalledAppDialog app={installed(DEFAULT_STORE_KEY)} onClose={() => {}} onOpen={() => {}} />);
    expect(await screen.findByTestId("app-run-line")).toHaveTextContent(/^Removed by \u2068Ghostly Store\u2069: \u2068Malware reported\u2069$/);
  });

  it("says the fingerprint when the Apps page tells the app stopped", () => {
    const fingerprint = appFingerprint(OTHER);
    expect(stoppedSaid("Chess", removedBy(OTHER), en)).toBe(`\u2068Chess\u2069 stopped. Removed by \u2068Ghostly Store\u2069 \u2066${fingerprint}\u2069: \u2068Malware reported\u2069`);
    expect(stoppedSaid("Chess", removedBy(DEFAULT_STORE_KEY), en)).toBe("\u2068Chess\u2069 stopped. Removed by \u2068Ghostly Store\u2069: \u2068Malware reported\u2069");
  });

  it("says the fingerprint over a running app the store stopped", () => {
    const fingerprint = appFingerprint(OTHER);
    expect(takedownText("Chess", { why: "removed", store: "Ghostly Store", key: OTHER }, en))
      .toBe(`\u2068Chess\u2069 was stopped: \u2068Ghostly Store\u2069 \u2066${fingerprint}\u2069 removed this version`);
    expect(takedownText("Chess", { why: "removed", store: "Ghostly Store", key: DEFAULT_STORE_KEY }, en))
      .toBe("\u2068Chess\u2069 was stopped: \u2068Ghostly Store\u2069 removed this version");
  });
});
