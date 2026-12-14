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
  run: { status: "needs-files" }, listedBy: [], unknownPublisher: true,
};
const NOT_FOUND = "Couldn't get its files: none of the links it came from has this version now";

/** The screen as the Apps page shows it: the app as the installed list has it now. */
function Shown() {
  const shown = useInstalledApps(true)?.find((a) => a.ref === app.ref);
  return shown ? <InstalledAppDialog app={shown} onClose={() => {}} onOpen={() => {}} /> : null;
}

beforeEach(() => { forgetInstalledApps(); });
afterEach(() => { vi.restoreAllMocks(); });

/*
 * Fetch files found no copy, and the screen said so. The files then come back elsewhere (another tab, a chat card's
 * Open) and the installed list reads the app again: the screen says what the app is now, not the old error.
 */
describe("a Fetch files error on an installed app's screen", () => {
  async function failed() {
    let list: InstalledAppView[] = [app];
    fakeEngine.on("appList", () => list).on("appFetchFiles", () => ({ status: "needs-files" as const }));
    const { user } = renderApp(<Shown />);
    await user.click(await screen.findByTestId("app-fetch-files"));
    expect(await screen.findByTestId("app-details-error")).toHaveTextContent(NOT_FOUND);
    return async (next: InstalledAppView) => { list = [next]; await act(() => refreshInstalledApps()); };
  }

  it("goes once the files are back: Open shows, and no error beside it", async () => {
    const read = await failed();
    await read({ ...app, run: { status: "ok" }, updatedAt: 2 });
    expect(screen.getByTestId("app-open")).toBeInTheDocument();
    expect(screen.queryByTestId("app-fetch-files")).not.toBeInTheDocument();
    expect(screen.queryByTestId("app-details-error")).not.toBeInTheDocument();
    expect(screen.queryByText(NOT_FOUND, { exact: false })).not.toBeInTheDocument();
  });

  it("goes once the app stops for another reason: the screen says that one instead", async () => {
    const read = await failed();
    await read({ ...app, run: { status: "revoked" } });
    expect(screen.queryByTestId("app-details-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("app-run-line")).toHaveTextContent("Its publisher revoked this version.");
    expect(screen.getByTestId("app-keep-stopped")).toBeInTheDocument();
  });

  it("stays while the app still lacks its files, the list read again", async () => {
    const read = await failed();
    await read({ ...app, updatedAt: 2 });
    expect(screen.getByTestId("app-details-error")).toHaveTextContent(NOT_FOUND);
    expect(screen.getByTestId("app-fetch-files")).toBeInTheDocument();
  });

  it("a Fetch files that fails again after the files went and came back says so again", async () => {
    const read = await failed();
    await read({ ...app, run: { status: "ok" } });
    await read(app);
    expect(screen.queryByTestId("app-details-error")).not.toBeInTheDocument();
    await act(async () => { screen.getByTestId("app-fetch-files").click(); });
    expect(await screen.findByTestId("app-details-error")).toHaveTextContent(NOT_FOUND);
  });
});
