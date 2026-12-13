import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import type { AppCard } from "@ghostly/core";
import { Apps } from "../../pages/Apps";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { registerRunningApp, setAppOpener, type AppOpener } from "../../lib/apps/open";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps, openAppInChat, refreshInstalledApps } from "../../lib/apps/installed";
import { takeOpenRequest } from "../../lib/apps/running";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.chat.card apps.page

vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const D7 = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const D8 = "GhiaSji7DoIKh80Cu6MaB8SXWDw9tEImUgh2FSZ6mhU";
const v = (sequence: number, digest: string, version: string, from: string): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version,
  sequence, digest, permissions: ["chat"], view: "chat", from, icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: false,
});
const V7 = v(7, D7, "1.2.0", "https://cdn.jsdelivr.net/gh/ana/chess@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/app.ghostlyapp");
const V8 = v(8, D8, "2.0.0", "https://cdn.jsdelivr.net/gh/ana/chess@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/app.ghostlyapp");

let list: InstalledAppView[];
const sentCards = () => fakeEngine.callsTo("sendMessage").map((c) => (c as { card: AppCard }).card);

beforeEach(() => {
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36");
  list = [V7];
  fakeEngine.on("appList", () => list).on("appStoreList", () => []).on("appBuiltIns", () => []).on("appCheckUpdates", () => [])
    .on("sendMessage", () => ({ error: null }));
  saveSession({ id: "chat-ana", mySeedB64: "s", peerPubKeyB64: "peer-ana", encKeyB64: "e", nick: "Ana", profile: "paired-chat/1", createdAt: 1,
    messages: [{ id: "x", text: "hi", sender: "peer", timestamp: 5 }] } as unknown as ChatSession);
  fakeEngine.update({ links: [linkView({ id: "link-ana", peerPubKeyZ32: "peer-ana", profile: "paired-chat/1" })] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAppOpener(null);
  forgetAppsAvailable();
  forgetInstalledApps();
  takeOpenRequest("link-ana");
});

// The update check installs a version that asks for no new permission by itself: an "opened" card made from the app as
// its row showed it when Open was pressed named the version before it, and a contact's Join of a link pinned to a commit
// installed that one.
describe("the 'opened' card names the version that opened", () => {
  it("Apps page, chat picker: an update installed while the picker is up", async () => {
    setAppOpener(vi.fn<AppOpener>(async () => {}));
    const { user } = renderApp(<Apps />, { route: "/apps" });
    await user.click(await screen.findByTestId("installed-app-open"));
    const picker = await screen.findByTestId("app-chat-picker");
    await act(async () => { list = [V8]; await refreshInstalledApps(); });
    await user.click(within(picker).getAllByTestId("app-chat-picker-chat")[0]!);
    const request = takeOpenRequest("link-ana");
    expect(request).toBeDefined();
    // What the chat does with the request.
    await openAppInChat(request!.app, "link-ana", request!.options);
    const cards = sentCards();
    const card = cards[cards.length - 1]!;
    expect({ sequence: card.sequence, digest: card.digest, version: card.version, url: card.url }).toEqual({ sequence: 8, digest: D8, version: "2.0.0", url: V8.from });
  });

  it("+ → Apps: an update installed while Open is on its way, the list held still the version before", async () => {
    const release: (() => void)[] = [];
    setAppOpener(vi.fn<AppOpener>(async (ref, linkId) => {
      // The engine gave the entry of the version installed now; the page has not read the list again yet.
      list = [V8];
      release.push(registerRunningApp({ ref, digest: D8, runAnyway: false, linkId, takeDown: () => {}, stop: () => {} }));
    }));
    const { user } = renderApp(<ChatAppsDialog linkId="link-ana" name="Ana" onClose={() => {}} />);
    await user.click(await screen.findByTestId("chat-app-open"));
    await waitFor(() => expect(sentCards()).toHaveLength(1));
    const card = sentCards()[0]!;
    expect({ sequence: card.sequence, digest: card.digest, version: card.version }).toEqual({ sequence: 8, digest: D8, version: "2.0.0" });
    for (const r of release) r();
  });
});
