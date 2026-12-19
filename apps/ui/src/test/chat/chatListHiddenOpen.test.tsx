import { act, fireEvent, screen } from "@testing-library/react";
import { useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "../../components/Sidebar";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { rowAfter } from "../../components/GroupInvitation";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";
import { windowIs } from "../viewport";

// covers: chats.list.rows

/*
 * On a phone the chat list is hidden while a chat is open (App.tsx: one screen at a time), and stays mounted. Opening a
 * chat from a list of 300 drew all 300 rows again behind it (the open row's highlight, its unread count), ~0.4 ms a row
 * at a mid phone's speed on every tap. The hidden list keeps its rows as they were until it shows again.
 */

const drawn = vi.hoisted(() => ({ rows: 0 }));
vi.mock("../../components/ChatRow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/ChatRow")>();
  return { ...actual, ChatRow: (props: Parameters<typeof actual.ChatRow>[0]) => { drawn.rows++; return actual.ChatRow(props); } };
});

const CHATS = 300;
const NOW = Date.now();
const chat = (i: number): ChatSession => ({
  id: `c-${i}`, profile: "paired-chat/1", mySeedB64: `seed-${i}`, peerPubKeyB64: String(i).padStart(4, "0").repeat(13), encKeyB64: "enc",
  messages: [{ id: `m-${i}`, text: `hello ${i}`, sender: "peer", timestamp: NOW - i * 60_000 }], createdAt: NOW - i * 60_000, lastSyncAt: NOW - i * 60_000, nick: `Chat ${i}`,
});

/** The chat page's Back, as a phone has it. */
function Back() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate("/")}>Back</button>;
}
const back = () => fireEvent.click(screen.getByRole("button", { name: "Back" }));
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => requestAnimationFrame(() => resolve(undefined))); });
};
const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid="chat-row"][data-chat="${id}"]`)!;

describe("a phone's chat list of 300 chats", () => {
  beforeEach(() => {
    windowIs(true);
    for (let i = 0; i < CHATS; i++) saveSession(chat(i));
    fakeEngine.update({ groups: [] });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("draws no row again when a chat is opened from it, and draws them as they are now once it shows again", async () => {
    renderApp(<UpdateProvider><Back /><Sidebar /></UpdateProvider>);
    await settle();
    expect(screen.getAllByTestId("chat-row")).toHaveLength(CHATS);

    drawn.rows = 0;
    fireEvent.click(row("c-150"));
    await settle();
    expect(drawn.rows, "rows drawn again behind the open chat").toBe(0);

    back();
    await settle();
    expect(drawn.rows, "rows drawn once the list shows again").toBeGreaterThanOrEqual(CHATS);
    expect(row("c-150").querySelector('[data-testid="chat-row-open"]')).not.toHaveAttribute("aria-current");
  });

  // A group made from the list opens over it at once, and its row comes after: Leave and Delete look for the row after
  // the group's in the hidden list (LeaveGroupDialog), and found none, so the focus went to New, not to the next row.
  it("draws a row that comes while it is hidden, in its place", async () => {
    fakeEngine.update({ groups: [groupView({ id: "g-old", name: "Older club", lastMessageAt: NOW - 30 * 60_000 })] });
    renderApp(<UpdateProvider><Back /><Sidebar /></UpdateProvider>);
    await settle();
    fireEvent.click(row("c-150"));
    await settle();

    fakeEngine.update({ groups: [groupView({ id: "g-new", name: "Newer club", lastMessageAt: NOW + 60_000 }), groupView({ id: "g-old", name: "Older club", lastMessageAt: NOW - 30 * 60_000 })] });
    await settle();
    expect(rowAfter("g-new")?.closest('[data-testid="group-row"]')).toHaveTextContent("Older club");
  });

  it("a chat opened before the list was ever drawn has every row once the list shows", async () => {
    renderApp(<UpdateProvider><Back /><Sidebar /></UpdateProvider>, { route: "/chat/c-7" });
    await settle();
    expect(screen.getAllByTestId("chat-row")).toHaveLength(CHATS);
    back();
    await settle();
    expect(screen.getAllByTestId("chat-row")).toHaveLength(CHATS);
  });
});
