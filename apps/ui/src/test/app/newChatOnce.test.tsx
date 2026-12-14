// covers: chat.paired.storage, invite.code, desktop.window
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { createChatInvite } from "@ghostly/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Root } from "../../Root";
import { sendAppCommand } from "../../lib/appCommands";
import { listSessions } from "../../lib/storage";
import { fakeEngine } from "../fakeEngine";

/*
 * New chat pressed again before the first press has made its chat (a double-click; the engine's warmed invite can take
 * up to 1.5 s): one chat with one invite, opened once, as Home's New chat makes, from the chat list, Home, the app's
 * menu and keys alike. Pressed once the chat is made, or after one the storage had no room for, it makes a new one.
 */

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The engine hands its warmed invite over a moment later, as it does while it is busy. */
beforeEach(() => {
  fakeEngine.on("takeInvite", async () => {
    await wait(100);
    const { mine, inviteCode } = createChatInvite();
    return { mine, inviteCode };
  });
});
afterEach(() => { vi.restoreAllMocks(); window.location.hash = ""; });

async function openApp(): Promise<HTMLElement> {
  window.location.hash = "#/";
  render(<Root />);
  return screen.findByTestId("sidebar-new-chat");
}

/** Every press has had time to make its chat; the app shows the one made, there are `count`, each with its invite. */
async function made(count: number, invites = count): Promise<string[]> {
  await waitFor(() => expect(window.location.hash).toMatch(/^#\/chat\//));
  await act(() => wait(300));
  const ids = listSessions().map((session) => session.id);
  expect(ids).toHaveLength(count);
  expect(fakeEngine.callsTo("takeInvite")).toHaveLength(invites);
  expect(ids.map((id) => `#/chat/${id}`)).toContain(window.location.hash);
  return ids;
}

/** Opened once: one Back goes home, not to the same chat again. */
async function backHome(): Promise<void> {
  act(() => window.history.back());
  await waitFor(() => expect(window.location.hash).toBe("#/"));
}

describe("New chat pressed twice", { timeout: 30_000 }, () => {
  it("in one tick makes one chat and opens it once", async () => {
    const newChat = await openApp();
    act(() => { newChat.click(); newChat.click(); });
    await made(1);
    await backHome();
  });

  it("30 ms apart makes one chat; the list's New is busy meanwhile", async () => {
    const newChat = await openApp();
    act(() => newChat.click());
    expect(newChat).toHaveAttribute("aria-busy", "true");
    await act(() => wait(30));
    act(() => newChat.click());
    await made(1);
    expect(newChat).not.toHaveAttribute("aria-busy");
    expect(newChat).toBeEnabled();
    await backHome();
  });

  it("from the app's menu or keys, Home and the list together, makes one chat", async () => {
    const newChat = await openApp();
    const homeNew = within(screen.getByTestId("home-chat-actions")).getByRole("button", { name: "New chat" });
    act(() => { sendAppCommand("new"); sendAppCommand("new"); newChat.click(); homeNew.click(); });
    await made(1);
    await backHome();
  });

  it("after the first chat is made makes a second one", async () => {
    const newChat = await openApp();
    act(() => newChat.click());
    const [first] = await made(1);
    act(() => newChat.click());
    await waitFor(() => expect(window.location.hash).not.toBe(`#/chat/${first}`));
    await made(2);
  });

  it("on a full storage makes none and says so once; pressed again with room, it makes one", async () => {
    const newChat = await openApp();
    // On the page's own localStorage: happy-dom binds its methods there the first time they are read (by the app, above).
    const full = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); });
    act(() => { newChat.click(); newChat.click(); });
    expect(await screen.findAllByTestId("chat-not-stored", undefined, { timeout: 5_000 })).toHaveLength(1);
    await act(() => wait(300));
    expect(listSessions()).toEqual([]);
    expect(fakeEngine.callsTo("takeInvite")).toHaveLength(1);
    expect(newChat).not.toHaveAttribute("aria-busy");
    full.mockRestore();
    act(() => newChat.click());
    await made(1, 2);
  });
});
