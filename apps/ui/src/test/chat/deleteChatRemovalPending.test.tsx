import "fake-indexeddb/auto";
import { act, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { Sidebar } from "../../components/Sidebar";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { loadSession, saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chats.list.delete

const chat = (id: string, label: string) =>
  saveSession({ id, profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: id.repeat(52), encKeyB64: "a2V5", label, messages: [], createdAt: 1_700_000_000_000 });
const rowOf = (name: string) => screen.getAllByTestId("chat-row").find(r => within(r).getByTestId("chat-row-name").textContent === name)!;
const PENDING = "A message you deleted for everyone hasn’t reached your contact yet: delete the chat now and they keep it.";
// The engine's link of the chat, found by the contact's key: its id is not the chat's.
const pending = linkView({ id: "link-a", peerPubKeyZ32: "a".repeat(52), removalsPending: 1 });

/**
 * A message deleted for everyone while the contact was away, then the chat deleted: the removal went with the chat's
 * row, and the contact kept the message for good. Nothing said so.
 */
describe("Delete chat while a delete for everyone has not reached the contact", () => {
  beforeEach(() => {
    localStorage.clear();
    chat("a", "Ana");
    chat("b", "Bo");
  });

  it("from the chat list: says the contact keeps the message, and Delete still deletes", async () => {
    fakeEngine.setState({ links: [pending] });
    const { user } = renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    await user.click(within(rowOf("Ana")).getByRole("button", { name: "Delete chat" }));
    const dialog = screen.getByRole("dialog", { name: "Delete chat?" });
    expect(dialog).toHaveAccessibleDescription(`This deletes the chat and its history from this device. Your contact’s copy is not deleted. ${PENDING}`);

    // The removal reaches the contact while the dialog is open: the line goes.
    act(() => fakeEngine.setState({ links: [{ ...pending, removalsPending: undefined }] }));
    expect(within(dialog).queryByText(PENDING)).toBeNull();
    expect(dialog).toHaveAccessibleDescription("This deletes the chat and its history from this device. Your contact’s copy is not deleted.");

    act(() => fakeEngine.setState({ links: [pending] }));
    const confirm = within(dialog).getByRole("button", { name: "Delete chat" });
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(loadSession("a")).toBeNull();
  });

  it("from the chat's menu: says so too", async () => {
    fakeEngine.setState({ links: [pending] });
    const { user } = renderApp(<UpdateProvider><Chat sessionId="a" visible onCallChange={() => {}} callLayer={null} /></UpdateProvider>, { route: "/chat/a" });
    await user.click(await screen.findByTestId("chat-options"));
    await user.click(within(screen.getByTestId("chat-options-menu")).getByText("Delete chat"));
    expect(within(screen.getByRole("dialog", { name: "Delete chat?" })).getByText(PENDING)).toBeVisible();
  });

  it("says nothing of it for a chat with no removal on its way, though another chat has one", async () => {
    fakeEngine.setState({ links: [pending, linkView({ id: "link-b", peerPubKeyZ32: "b".repeat(52) })] });
    const { user } = renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    await user.click(within(rowOf("Bo")).getByRole("button", { name: "Delete chat" }));
    const dialog = screen.getByRole("dialog", { name: "Delete chat?" });
    expect(within(dialog).queryByText(PENDING)).toBeNull();
  });
});
