// covers: app.attention.notifications, chats.list.delete, chats.list.delete-all, groups.leave
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "../../components/Sidebar";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { forgetGroupLocal, groupPath } from "../../lib/groups";
import { showPrivateNotification } from "../../lib/notifications";
import { loadSettings, saveSettings } from "../../lib/settings";
import { listSessions, loadSession, saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { chatPath } from "../../lib/url";
import { setPushPlatform, type PushPlatform } from "../../lib/wakePush";
import { refreshWindowAway } from "../../lib/windowAway";
import { Chat } from "../../pages/Chat";
import { Settings } from "../../pages/Settings";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { windowIs } from "../viewport";

/*
 * The Android and Linux apps keep one notification per chat, which reading the chat takes away; the installed web app
 * keeps the wake-up notices its worker showed. A chat deleted (from the list, from the chat, or all of them from
 * Settings), or a group left, declined or gone, took only the extension's away: the others stayed in the system's
 * list, by name, and a tap opened the address of a chat that is not there.
 */

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(async (command: string, _args?: unknown): Promise<unknown> => {
    if (command === "native_notification_permission") return "granted";
    if (command === "native_private_notification") return true;
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, listen: async () => () => {}, getVersion: async () => "0.4.0" }));
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const posted = () => tauri.invoke.mock.calls.filter(([command]) => command === "native_private_notification").map(([, args]) => (args as { id: string }).id);
const cleared = () => tauri.invoke.mock.calls.filter(([command]) => command === "native_clear_notification").map(([, args]) => (args as { id: string }).id);
const chat = (id: string, nick: string): ChatSession =>
  ({ id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: id.padEnd(52, "k"), encKeyB64: "enc", nick, messages: [], createdAt: Date.now() });

/** The installed web app's push side: which chats' wake-up notices were closed. */
const closeNotices = vi.fn(async (_profile: string, _path?: string) => {});
const closed = () => closeNotices.mock.calls.map(([, path]) => path);

beforeEach(() => {
  // The window away: a chat open here would take its own notification at once (as read), and nothing would be left to
  // show the delete takes it.
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  refreshWindowAway();
  (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36");
  saveSettings({ ...loadSettings(), notifications: { ...loadSettings().notifications, soundEnabled: false, systemEnabled: true } });
  setPushPlatform({
    supported: () => true, subscribe: vi.fn(), current: vi.fn(async () => null), unsubscribe: vi.fn(async () => {}), syncTable: vi.fn(async () => {}), closeNotices,
  } as unknown as PushPlatform);
  tauri.invoke.mockClear();
  closeNotices.mockClear();
});
afterEach(() => {
  setPushPlatform(null);
  delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  refreshWindowAway();
});

describe("a chat deleted takes its notifications away", () => {
  it("from the chat list: its own, not another chat's", async () => {
    saveSession(chat("chat-1", "Ana"));
    saveSession(chat("chat-2", "Bo"));
    await showPrivateNotification("e1", "Ana: hi", "chat-1", true);
    await showPrivateNotification("e2", "Bo: hi", "chat-2", true);
    const [ana, bo] = posted();
    const { user } = renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    const row = screen.getAllByTestId("chat-row").find(r => within(r).getByTestId("chat-row-name").textContent === "Ana")!;
    await user.click(within(row).getByRole("button", { name: "Delete chat" }));
    closeNotices.mockClear();
    await user.click(within(screen.getByRole("dialog", { name: "Delete chat?" })).getByRole("button", { name: "Delete chat" }));
    expect(loadSession("chat-1")).toBeNull();
    expect(cleared()).toEqual([ana]);
    expect(cleared()).not.toContain(bo);
    expect(closed()).toEqual([chatPath("chat-1")]);
  });

  it("from the chat itself (Delete chat in its menu)", async () => {
    const peer = "peer".padEnd(52, "p");
    saveSession({ ...chat("chat-a", "Ana"), peerPubKeyB64: peer });
    await showPrivateNotification("e1", "Ana: hi", "chat-a", true);
    const [tag] = posted();
    const { user, engine } = renderApp(<Chat sessionId="chat-a" visible onCallChange={() => {}} callLayer={null} />);
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ peerPubKeyZ32: peer, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
    await user.click(await screen.findByTestId("chat-options"));
    await user.click(within(screen.getByTestId("chat-options-menu")).getByText("Delete chat"));
    expect(cleared()).toEqual([]);
    closeNotices.mockClear();
    await user.click(within(screen.getByRole("dialog", { name: "Delete chat?" })).getByRole("button", { name: "Delete chat" }));
    expect(loadSession("chat-a")).toBeNull();
    expect(cleared()).toEqual([tag]);
    expect(closed()).toContain(chatPath("chat-a"));
  });

  it("all of them, from Settings", async () => {
    windowIs(false);
    saveSession(chat("a", "Ana"));
    saveSession(chat("b", "Bo"));
    await showPrivateNotification("e1", "Ana: hi", "a", true);
    await showPrivateNotification("e2", "Bo: hi", "b", true);
    const tags = posted();
    const { user } = renderApp(<LockScreenProvider><UpdateProvider><Settings /></UpdateProvider></LockScreenProvider>, { route: "/settings/storage" });
    const remove = await screen.findByTestId("delete-all-chats");
    await vi.waitFor(() => expect(remove).toBeEnabled());
    await user.click(remove);
    closeNotices.mockClear();
    await user.click(screen.getByTestId("delete-all-chats-confirm"));
    expect(listSessions()).toHaveLength(0);
    expect(cleared().sort()).toEqual([...tags].sort());
    expect(closed().sort()).toEqual([chatPath("a"), chatPath("b")].sort());
  });
});

describe("a group left, declined or gone takes its notifications away", () => {
  it("its own, not another group's", async () => {
    await showPrivateNotification("e1", "Team: hi", "group:g1", true);
    await showPrivateNotification("e2", "Club: hi", "group:g2", true);
    const [g1, g2] = posted();
    forgetGroupLocal("g1");
    await waitFor(() => expect(cleared()).toEqual([g1]));
    expect(cleared()).not.toContain(g2);
    expect(closed()).toEqual([groupPath("g1")]);
  });
});
