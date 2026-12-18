import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPreview, BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { appCardId, type AppCard } from "@ghostly/core";
import { Apps } from "../../pages/Apps";
import { AppCardView } from "../../components/apps/AppCardView";
import { AppInstallDialog, InstalledAppDialog } from "../../components/apps/AppInstallDialog";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps, installedApps, refreshInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.page

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

/**
 * An install, an uninstall, files fetched again (Fetch files, or an Open that fetched them) or a built-in app removed reads the installed list once after it: the engine tells
 * every page it changed them (`apps-checked`, before it answers), and that read is the one awaited, not a second one.
 * An engine that tells nothing still gets the list read.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const installed = (n: number, extra: Partial<InstalledAppView> = {}): InstalledAppView => ({
  ref: `${KEY}/app${n}`, name: `app${n}`, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: `App ${n}`, tagline: "An app",
  version: "1.0.0", sequence: 1, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", permissions: ["chat"], view: "chat",
  from: "https://raw.githubusercontent.com/ana/app/HEAD/app.ghostlyapp", icon: false, installedAt: n, updatedAt: n,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true, ...extra,
} as unknown as InstalledAppView);
/** The install screen of `app`, as the engine shows it before Install. */
const previewOf = (app: InstalledAppView): AppPreview => ({
  digest: app.digest, ref: app.ref, publisher: KEY, fingerprint: app.fingerprint, from: app.from, icon: null, install: "new", asks: ["chat"],
  run: { status: "ok" }, listedBy: [], unknownPublisher: true, stage: `${app.digest}\nscreen`,
  manifest: { ghostlyApp: 1, publisher: KEY, name: app.name, version: app.version, sequence: app.sequence, kind: "mini-app", title: app.title, tagline: app.tagline,
    entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
} as AppPreview);
const tell = () => fakeEngine.emit({ kind: "apps-checked" });

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
});
afterEach(() => { vi.unstubAllEnvs(); setAppOpener(null); });

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const reads = () => [fakeEngine.callsTo("appList").length, fakeEngine.callsTo("appBuiltIns").length];

describe("the installed list read after a change", () => {
  it("Uninstall reads it once, the read the engine's tell asked", async () => {
    let list = [installed(1)];
    fakeEngine.on("appList", () => list).on("appBuiltIns", () => []).on("appUninstall", () => { list = []; tell(); });
    await refreshInstalledApps();
    const onClose = vi.fn();
    const { user } = renderApp(<InstalledAppDialog app={installed(1)} onClose={onClose} onOpen={() => {}} />);
    await settle();
    fakeEngine.calls.length = 0;
    await user.click(screen.getByTestId("app-uninstall-open"));
    await user.click(screen.getByTestId("app-uninstall-confirm"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await settle();
    expect(reads()).toEqual([1, 1]);
    expect(installedApps()).toEqual([]);
  });

  it("Install reads it once, the read the engine's tell asked", async () => {
    const app = installed(1);
    let list: InstalledAppView[] = [];
    fakeEngine.on("appList", () => list).on("appBuiltIns", () => [])
      .on("appPreview", () => previewOf(app))
      .on("appInstall", () => { list = [app]; tell(); return app; });
    await refreshInstalledApps();
    const onInstalled = vi.fn();
    const { user } = renderApp(<AppInstallDialog source={{ url: app.from }} onClose={() => {}} onInstalled={onInstalled} />);
    const confirm = await screen.findByTestId("app-install-confirm");
    await settle();
    fakeEngine.calls.length = 0;
    await user.click(confirm);
    await waitFor(() => expect(onInstalled).toHaveBeenCalledWith(app, false));
    await settle();
    expect(reads()).toEqual([1, 1]);
    expect(installedApps()).toEqual([app]);
  });

  it("an engine that tells nothing still has the list read after Install", async () => {
    const app = installed(1);
    let list: InstalledAppView[] = [];
    fakeEngine.on("appList", () => list).on("appBuiltIns", () => [])
      .on("appPreview", () => previewOf(app))
      .on("appInstall", () => { list = [app]; return app; });
    await refreshInstalledApps();
    const onInstalled = vi.fn();
    const { user } = renderApp(<AppInstallDialog source={{ url: app.from }} onClose={() => {}} onInstalled={onInstalled} />);
    await user.click(await screen.findByTestId("app-install-confirm"));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledWith(app, false));
    expect(installedApps()).toEqual([app]);
  });

  it("Fetch files reads it once", async () => {
    let list = [installed(1, { run: { status: "needs-files" } } as Partial<InstalledAppView>)];
    fakeEngine.on("appList", () => list).on("appBuiltIns", () => []).on("appFetchFiles", () => { list = [installed(1)]; tell(); return { status: "ok" }; });
    await refreshInstalledApps();
    const { user } = renderApp(<InstalledAppDialog app={list[0]!} onClose={() => {}} onOpen={() => {}} />);
    await settle();
    fakeEngine.calls.length = 0;
    await user.click(screen.getByTestId("app-fetch-files"));
    await settle();
    expect(reads()).toEqual([1, 1]);
    expect(installedApps()?.[0]?.run.status).toBe("ok");
  });

  it("removing a built-in app reads it once", async () => {
    let offers = [{ ref: `${KEY}/chess`, title: "Chess", tagline: "Play", url: "https://raw.githubusercontent.com/x/y/HEAD/app.ghostlyapp" }] as unknown as BuiltInAppOffer[];
    fakeEngine.on("appList", () => []).on("appStoreList", () => []).on("appBuiltIns", () => offers).on("appCheckUpdates", () => { tell(); return []; })
      .on("appUninstall", () => { offers = []; tell(); });
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await screen.findByTestId("built-in-app");
    await settle();
    fakeEngine.calls.length = 0;
    await user.click(screen.getByTestId("built-in-app-remove"));
    await user.click(screen.getByTestId("built-in-app-remove-confirm"));
    await waitFor(() => expect(screen.queryByTestId("built-in-app")).toBeNull());
    await settle();
    expect(reads()).toEqual([1, 1]);
  });

  // The engine tells every page after an Update, accepted or refused (a refusal may have dropped it), then answers.
  async function update(accept: () => InstalledAppView) {
    let list = [installed(1, { pending: { sequence: 2, version: "1.1.0", added: [] } } as Partial<InstalledAppView>)];
    fakeEngine.on("appList", () => list).on("appBuiltIns", () => []).on("appUpdateAccept", () => { list = [installed(1)]; return accept(); });
    await refreshInstalledApps();
    const { user } = renderApp(<InstalledAppDialog app={list[0]!} onClose={() => {}} onOpen={() => {}} />);
    await settle();
    fakeEngine.calls.length = 0;
    await user.click(screen.getByTestId("app-update-accept"));
    await settle();
  }

  it("Update reads it once", async () => {
    await update(() => { tell(); return installed(1); });
    expect(reads()).toEqual([1, 1]);
  });

  it("an Update refused reads it once too, the read the engine's tell asked", async () => {
    await update(() => { tell(); throw new Error("revoked: Its publisher revoked this version."); });
    expect(screen.getByTestId("app-details-error")).toBeInTheDocument();
    expect(reads()).toEqual([1, 1]);
    expect(installedApps()?.[0]?.pending).toBeUndefined();
  });

  it("an Update refused before the engine told anything still has the list read", async () => {
    await update(() => { throw new Error("revoked: Its publisher revoked this version."); });
    expect(screen.getByTestId("app-details-error")).toBeInTheDocument();
    expect(reads()).toEqual([1, 1]);
    expect(installedApps()?.[0]?.pending).toBeUndefined();
  });

  // An Open of an app whose files are missing (a restored profile) fetches them, and the engine tells every page then
  // (`apps-checked`): the card and the chat's Apps read the list a second time after it, every app's files looked for.
  describe("an Open that fetched the app's files", () => {
    const lacking = () => installed(1, { run: { status: "needs-files" } } as Partial<InstalledAppView>);
    let list: InstalledAppView[];
    beforeEach(() => {
      list = [lacking()];
      fakeEngine.on("appList", () => list).on("appBuiltIns", () => []).on("sendMessage", () => ({ error: null }));
    });
    const fetched = () => { list = [installed(1)]; tell(); };
    // Fetched, then refused: the version came back revoked (its publisher's file read with the stores).
    const refused = () => { list = [installed(1, { run: { status: "revoked" } } as Partial<InstalledAppView>)]; tell(); throw new Error("revoked: Its publisher revoked this version."); };
    const card = { kind: "app", id: appCardId(lacking().ref), ref: lacking().ref, digest: lacking().digest, sequence: 1, title: "App 1", url: lacking().from, opened: true } as AppCard;

    for (const [name, opener, status] of [["fetched", fetched, "ok"], ["then refused", refused, "revoked"]] as const) {
      it(`from a chat's card reads it once, the read the engine's tell asked (${name})`, async () => {
        setAppOpener(vi.fn(async () => opener()));
        await refreshInstalledApps();
        const { user } = renderApp(<AppCardView card={card} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
        const open = await screen.findByTestId("app-card-open");
        await settle();
        fakeEngine.calls.length = 0;
        await user.click(open);
        await settle();
        expect(reads()).toEqual([1, 1]);
        expect(installedApps()?.[0]?.run.status).toBe(status);
      });

      it(`from the chat's Apps reads it once, the read the engine's tell asked (${name})`, async () => {
        setAppOpener(vi.fn(async () => opener()));
        await refreshInstalledApps();
        const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
        const open = await screen.findByTestId("chat-app-open");
        await settle();
        fakeEngine.calls.length = 0;
        await user.click(open);
        await settle();
        expect(reads()).toEqual([1, 1]);
        expect(installedApps()?.[0]?.run.status).toBe(status);
      });
    }

    it("from a chat's card still has the list read with an engine that tells nothing", async () => {
      setAppOpener(vi.fn(async () => { list = [installed(1)]; }));
      await refreshInstalledApps();
      const { user } = renderApp(<AppCardView card={card} mine={false} contact="Ana" linkId="link-1" peerKey="peer" />);
      const open = await screen.findByTestId("app-card-open");
      await settle();
      fakeEngine.calls.length = 0;
      await user.click(open);
      await settle();
      expect(reads()).toEqual([1, 1]);
      expect(installedApps()?.[0]?.run.status).toBe("ok");
    });
  });

  it("an engine that tells nothing still has the list read after Uninstall", async () => {
    let list = [installed(1)];
    fakeEngine.on("appList", () => list).on("appBuiltIns", () => []).on("appUninstall", () => { list = []; });
    await refreshInstalledApps();
    const onClose = vi.fn();
    const { user } = renderApp(<InstalledAppDialog app={installed(1)} onClose={onClose} onOpen={() => {}} />);
    await settle();
    fakeEngine.calls.length = 0;
    await user.click(screen.getByTestId("app-uninstall-open"));
    await user.click(screen.getByTestId("app-uninstall-confirm"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(reads()).toEqual([1, 1]);
    expect(installedApps()).toEqual([]);
  });
});
