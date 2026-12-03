// covers: apps.chat.card
import "fake-indexeddb/auto";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { setAppOpener, type AppOpener } from "../../lib/apps/open";
import { requestOpenInChat, setChatApp, takeOpenRequest } from "../../lib/apps/running";
import { saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { hideApps, showApps } from "./showApps";

/*
 * An app picked for a chat on the Apps page opens once the chat shows, and what went wrong is said in its + → Apps. With
 * + → Apps already open while it started (its files downloading, the runner check), the dialog read that reason only
 * when it opened: a failed open said nothing, closing it cleared the reason, and the app just never opened.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const PEER = "peer".padEnd(52, "p");
const chess = (): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: "1.2.0",
  sequence: 7, digest: "d", permissions: ["chat"], view: "chat", from: "https://raw.githubusercontent.com/a/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: false,
});
const LIVE = { profile: "paired-chat/1", pairing: { status: "ready" }, dataLink: "open", sessionOffers: { mine: ["apps/1"], peer: ["apps/1"] } };
const OFFLINE = "You are offline.";

// Every open waits until the test ends it: the first is the Apps page's, opened while + → Apps is.
let opens: { fail: (why: string) => void }[];

beforeEach(() => {
  localStorage.clear();
  forgetAppsAvailable();
  forgetInstalledApps();
  showApps();
  opens = [];
  setAppOpener(vi.fn<AppOpener>(() => new Promise((_resolve, reject) => { opens.push({ fail: (why) => reject(new Error(why)) }); })));
  fakeEngine.on("appList", () => [chess()]).on("appBuiltIns", () => []).on("appStoreList", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  takeOpenRequest("link-1");
  setChatApp("link-1", null);
  setAppOpener(null);
  hideApps();
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.restoreAllMocks();
});

async function openAppsInChat() {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1 });
  const view = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
  view.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
  view.engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", ...LIVE } as never)] });
  await view.user.click(await screen.findByTestId("composer-more"));
  await view.user.click(await screen.findByTestId("composer-apps"));
  return { ...view, dialog: await screen.findByTestId("chat-apps") };
}

/** The Apps page opens Chess with Ana, and that open (the `n`th) fails offline. */
async function pickedOnAppsPageFails(n: number) {
  act(() => requestOpenInChat("link-1", { app: chess() }));
  await waitFor(() => expect(opens).toHaveLength(n));
  await act(async () => opens[n - 1].fail("offline: no network"));
}

describe("+ → Apps open while an app picked on the Apps page starts", () => {
  it("the open fails: the dialog says why, read out", async () => {
    const { dialog } = await openAppsInChat();
    await pickedOnAppsPageFails(1);
    expect(await within(dialog).findByTestId("chat-apps-error")).toHaveTextContent(OFFLINE);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(OFFLINE);
  });

  it("the same reason again, once an Open there cleared it, is another failed open: said again", async () => {
    const { dialog, user } = await openAppsInChat();
    await pickedOnAppsPageFails(1);
    expect(await within(dialog).findByTestId("chat-apps-error")).toHaveTextContent(OFFLINE);
    // Open there: its line goes while it opens.
    await user.click(within(dialog).getByTestId("chat-app-open"));
    await waitFor(() => expect(opens).toHaveLength(2));
    expect(within(dialog).queryByTestId("chat-apps-error")).toBeNull();
    // Picked again on the Apps page meanwhile, and failed for the same reason.
    await pickedOnAppsPageFails(3);
    expect(await within(dialog).findByTestId("chat-apps-error")).toHaveTextContent(OFFLINE);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(OFFLINE);
  });

  it("an error the dialog raised itself stays: the older failure from the Apps page does not come back over it", async () => {
    const { dialog, user, engine } = await openAppsInChat();
    await pickedOnAppsPageFails(1);
    expect(await within(dialog).findByTestId("chat-apps-error")).toHaveTextContent(OFFLINE);
    await user.click(within(dialog).getByTestId("chat-app-open"));
    await waitFor(() => expect(opens).toHaveLength(2));
    await act(async () => opens[1].fail("network: no answer"));
    expect(await within(dialog).findByTestId("chat-apps-error")).toHaveTextContent("Could not reach the host.");
    // The chat draws again (the link said again): the dialog keeps its own line, the only one.
    act(() => engine.update({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, label: "Ana", ...LIVE } as never)] }));
    await act(async () => {});
    expect(within(dialog).getByTestId("chat-apps-error")).toHaveTextContent("Could not reach the host.");
    expect(within(dialog).getByTestId("chat-apps-error")).not.toHaveTextContent(OFFLINE);
    expect(within(dialog).getAllByRole("alert")).toHaveLength(1);
  });
});
