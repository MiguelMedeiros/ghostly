import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppStoreSummary } from "@ghostly/browser/engine/apps";
import type { AppListing } from "@ghostly/core";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.page

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

/** Each store listing row draws one 32 px icon: how many rows were drawn since the count was last zeroed. */
const drawn = vi.hoisted(() => ({ rows: 0 }));
vi.mock("../../components/apps/AppIcon", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../components/apps/AppIcon")>();
  const AppIcon: typeof real.AppIcon = (props) => {
    if (props.size === 32) drawn.rows++;
    return <real.AppIcon {...props} />;
  };
  return { ...real, AppIcon };
});

/*
 * In Ghostly Browser the Apps page's every read of the stores crosses a port as JSON: as it opens, after each update
 * check and each Refresh, Add or Remove. Each read sent every store's whole lists again, though most find no store
 * changed. The page names the lists it holds, and the engine leaves out those of a store whose lists are still those.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiego";
const listing = (store: number, n: number): AppListing => ({ ref: `ghostly:app/${KEY}${store}/app${n}`, sequence: 1, digest: `d${n}`, urls: [], title: `App ${store}.${n}`, tagline: "" } as AppListing);

/** As the engine answers: each store's lists named while they stay the same, and left out when the page named them. */
let sizes: number[];
let named: boolean;
let crossed: number;
const store = (n: number, held: readonly string[] | undefined): AppStoreSummary => {
  const lists = `lists-${n}-${sizes[n - 1]}`;
  const listsHeld = named && !!held?.includes(lists);
  return {
    key: `${KEY}${n}`, fingerprint: "yz7m oxuc bd4u 8aqt", url: `https://raw.githubusercontent.com/ana/store${n}/HEAD/ghostly-store.json`, preloaded: false,
    name: `Store ${n}`, kind: "curated", sequence: 4, expires: 4_000_000_000, expired: false, fetchedAt: Date.now(),
    apps: listsHeld ? [] : Array.from({ length: sizes[n - 1]! }, (_, i) => listing(n, i + 1)), removed: [],
    ...(named && { lists }), ...(listsHeld && { listsHeld: true as const }),
  };
};

let checked: () => void;
beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  sizes = [5, 4];
  named = true;
  crossed = 0;
  checked = () => {};
  fakeEngine.on("appList", () => []).on("appBuiltIns", () => [])
    .on("appStoreList", (params: { held?: string[] } | undefined) => {
      // A JSON copy, as a port sends it.
      const answer = JSON.stringify(sizes.map((_, i) => store(i + 1, params?.held)));
      crossed += answer.length;
      return JSON.parse(answer) as AppStoreSummary[];
    })
    // A check that checked an app (and so read every store again), found nothing new.
    .on("appCheckUpdates", () => new Promise((resolve) => { checked = () => resolve([{ ref: `${KEY}1/app1`, outcome: "none", run: { status: "ok" } }]); }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
});

/** The page open with its rows drawn, and the counts zeroed. */
const opened = async (rows: number) => {
  renderApp(<Apps />, { route: "/apps" });
  await waitFor(() => expect(screen.getAllByTestId("app-listing")).toHaveLength(rows));
  await act(async () => {});
  drawn.rows = 0;
  crossed = 0;
};

/** The update check ends, and the stores it reads again are drawn. */
const checkEnds = async () => {
  await act(async () => { checked(); });
  await waitFor(() => expect(fakeEngine.callsTo("appStoreList")).toHaveLength(2));
  await act(async () => {});
};

describe("the Apps page reads the stores without the lists it holds", () => {
  it("names the lists it holds, and a store read again without them shows them as before, none drawn again", async () => {
    await opened(9);
    expect(fakeEngine.callsTo("appStoreList")[0], "nothing held as it opens").toBeUndefined();
    await checkEnds();
    expect(fakeEngine.callsTo("appStoreList")[1]).toEqual({ held: ["lists-1-5", "lists-2-4"] });
    expect(crossed, "no listing crossed").toBeLessThan(1000);
    expect(screen.getAllByTestId("app-listing")).toHaveLength(9);
    expect(within(screen.getAllByTestId("app-store")[0]!).getAllByTestId("app-listing")).toHaveLength(5);
    expect(drawn.rows).toBe(0);
  });

  it("a store whose lists changed comes whole, and only its rows are drawn again", async () => {
    await opened(9);
    sizes = [5, 6];
    await checkEnds();
    expect(within(screen.getAllByTestId("app-store")[1]!).getAllByTestId("app-listing")).toHaveLength(6);
    expect(within(screen.getAllByTestId("app-store")[0]!).getAllByTestId("app-listing")).toHaveLength(5);
    expect(drawn.rows).toBe(6);
    // The lists it holds now are named at the next read.
    await act(async () => { fakeEngine.emit({ kind: "apps-checked" }); });
    await waitFor(() => expect(fakeEngine.callsTo("appStoreList")).toHaveLength(3));
    expect(fakeEngine.callsTo("appStoreList")[2]).toEqual({ held: ["lists-1-5", "lists-2-6"] });
  });

  it("an engine from before, which names no lists, is read whole as ever", async () => {
    named = false;
    await opened(9);
    await checkEnds();
    expect(fakeEngine.callsTo("appStoreList")).toEqual([undefined, undefined]);
    expect(screen.getAllByTestId("app-listing")).toHaveLength(9);
    expect(drawn.rows).toBe(0);
  });
});
