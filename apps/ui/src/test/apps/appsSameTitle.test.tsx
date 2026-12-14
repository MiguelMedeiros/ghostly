import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { Apps } from "../../pages/Apps";
import { setAppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.page

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

/**
 * Two installed apps with one title (a copy of a known app from another publisher) draw two rows on the Apps page that
 * say whose each is, as the chat's Apps list does: each shows its publisher's fingerprint, and its Open is named with it.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const COPY = "q3kbn9s1x7w5ehd2ufc8m4tpy6ragjz0vlo3niek5bx7d1wq9s2ch";
const chess = (unknownPublisher: boolean): InstalledAppView => ({
  ref: `${KEY}/chess`, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess",
  version: "1.2.0", sequence: 7, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", permissions: ["chat"], view: "chat",
  from: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher,
});
const copy = (unknownPublisher: boolean, title = "Chess"): InstalledAppView => ({
  ...chess(unknownPublisher), ref: `${COPY}/chess`, publisher: COPY, fingerprint: "q3kb n9s1 x7w5 ehd2", title, from: "https://example.com/chess.ghostlyapp",
});

let apps: InstalledAppView[] = [];
beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  fakeEngine.on("appList", () => apps).on("appBuiltIns", () => []).on("appStoreList", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  forgetInstalledApps();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
});

const rows = async () => {
  renderApp(<Apps />, { route: "/apps" });
  await waitFor(() => expect(screen.getAllByTestId("installed-app")).toHaveLength(apps.length));
  return screen.getAllByTestId("installed-app");
};

describe("the Apps page with two installed apps of the same title", () => {
  it.each([
    ["both of known publishers", false],
    ["both of unknown publishers", true],
  ])("tells them apart (%s): each row shows its fingerprint, and its Open and details are named with it", async (_, unknown) => {
    apps = [chess(unknown), copy(unknown)];
    const [first, other] = await rows() as [HTMLElement, HTMLElement];
    expect(first.textContent).not.toBe(other.textContent);
    expect(first).toHaveTextContent("yz7m oxuc bd4u 8aqt");
    expect(other).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
    const opens = screen.getAllByTestId("installed-app-open").map((b) => b.getAttribute("aria-label"));
    expect(new Set(opens).size).toBe(2);
    expect(opens[1]).toContain("q3kb n9s1 x7w5 ehd2");
    const details = [first, other].map((row) => within(row).getAllByRole("button")[0]!.getAttribute("aria-label"));
    expect(details[0]).toContain("yz7m oxuc bd4u 8aqt");
    expect(details[1]).toContain("q3kb n9s1 x7w5 ehd2");
  });

  it("the chat picker its Open shows says whose app it opens", async () => {
    apps = [chess(false), copy(false)];
    const [, other] = await rows() as [HTMLElement, HTMLElement];
    await userEvent.click(within(other).getByTestId("installed-app-open"));
    expect(await screen.findByTestId("app-chat-picker")).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
  });

  it("a title that reads the same (full-width) is the same title", async () => {
    apps = [chess(false), copy(false, "Ｃｈｅｓｓ")];
    const [first, other] = await rows() as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent("yz7m oxuc bd4u 8aqt");
    expect(other).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
  });

  it("a title of its own shows no fingerprint, nor does its picker", async () => {
    apps = [chess(false), copy(false, "Chess 2")];
    const view = await rows();
    for (const row of view) expect(row).not.toHaveTextContent(/yz7m|q3kb/);
    expect(screen.getAllByTestId("installed-app-open")[0]).toHaveAccessibleName("Open ⁨Chess⁩");
    await userEvent.click(within(view[0]!).getByTestId("installed-app-open"));
    expect(await screen.findByTestId("app-chat-picker")).not.toHaveTextContent(/yz7m/);
  });
});
