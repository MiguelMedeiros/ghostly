// covers: apps.page
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { InstalledAppDialog } from "../../components/apps/AppInstallDialog";
import { forgetInstalledApps, refreshInstalledApps, useInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const app: InstalledAppView = {
  ref: `${KEY}/chess`, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess with a contact",
  version: "1.2.0", sequence: 7, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", permissions: ["chat"], view: "chat",
  from: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true,
};
const pending = { sequence: 8, version: "1.3.0", added: ["name" as const] };

/** The screen as the Apps page shows it: the app as the installed list has it now. */
function Shown() {
  const shown = useInstalledApps(true)?.find((a) => a.ref === app.ref);
  return shown ? <InstalledAppDialog app={shown} onClose={() => {}} onOpen={() => {}} /> : null;
}

beforeEach(() => { forgetInstalledApps(); });
afterEach(() => { vi.restoreAllMocks(); });

/*
 * Update refused because the waiting update's files are gone or its store no longer lists it: the engine drops the
 * waiting update. The next check finds it again (fetched again, listed again) while the screen is open: Update is offered
 * again, and the refusal's line goes with the update it was about.
 */
describe("an Update error on an installed app's screen", () => {
  for (const [refusal, words] of [
    ["needs-files: The update's files are gone; it is fetched again at the next check", "The update's files are gone"],
    ["unlisted: The store no longer lists this update", "This store no longer lists this update"],
  ] as const) {
    describe(refusal.split(":")[0]!, () => {
      async function refused() {
        let list: InstalledAppView[] = [{ ...app, pending }];
        fakeEngine.on("appList", () => list).on("appUpdateAccept", () => { list = [app]; throw new Error(refusal); });
        const { user } = renderApp(<Shown />);
        await user.click(await screen.findByTestId("app-update-accept"));
        expect(await screen.findByTestId("app-details-error")).toHaveTextContent(words);
        // The refusal's own read of the list: the update no longer waits, and the line is still said.
        await act(() => refreshInstalledApps());
        expect(screen.queryByTestId("app-update-accept")).not.toBeInTheDocument();
        expect(screen.getByTestId("app-details-error")).toHaveTextContent(words);
        return async (next: InstalledAppView) => { list = [next]; await act(() => refreshInstalledApps()); };
      }

      it("goes once the check finds the update waiting again", async () => {
        const read = await refused();
        await read({ ...app, pending, checkedAt: 5 });
        expect(screen.getByTestId("app-update-accept")).toBeEnabled();
        expect(screen.queryByTestId("app-details-error")).not.toBeInTheDocument();
      });

      it("goes once the check finds another update waiting", async () => {
        const read = await refused();
        await read({ ...app, pending: { sequence: 9, version: "1.4.0", added: [] }, checkedAt: 5 });
        expect(screen.getByTestId("app-update-accept")).toBeEnabled();
        expect(screen.queryByTestId("app-details-error")).not.toBeInTheDocument();
      });

      it("stays while no update waits, the list read again", async () => {
        const read = await refused();
        await read({ ...app, checkedAt: 5 });
        expect(screen.getByTestId("app-details-error")).toHaveTextContent(words);
      });
    });
  }

  it("a refusal that keeps the same update waiting (it now adds other permissions) is still said", async () => {
    let list: InstalledAppView[] = [{ ...app, pending }];
    fakeEngine.on("appList", () => list).on("appUpdateAccept", () => {
      list = [{ ...app, pending: { ...pending, added: ["name", "contacts"] } }];
      throw new Error("permissions-changed: This update now adds name, contacts; look at it again");
    });
    const { user } = renderApp(<Shown />);
    await user.click(await screen.findByTestId("app-update-accept"));
    expect(await screen.findByTestId("app-details-error")).toBeInTheDocument();
    await act(() => refreshInstalledApps());
    expect(screen.getByTestId("app-details-error")).toBeInTheDocument();
  });
});
