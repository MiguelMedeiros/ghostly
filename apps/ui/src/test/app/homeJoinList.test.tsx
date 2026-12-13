import { act, render, screen, waitFor, within } from "@testing-library/react";
import { createChatInvite } from "@ghostly/core";
import { afterEach, expect, it, vi } from "vitest";
import { Root } from "../../Root";
import { listSessions } from "../../lib/storage";
import { fakeEngine } from "../fakeEngine";

// covers: invite.code

/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

afterEach(() => { vi.restoreAllMocks(); window.location.hash = ""; });

// On a first run the home pane's Join is the way in. The chat it joins opened, but the chat list beside it stayed
// empty until its look every 3 s; the list's own Join showed the row at once.
it("a chat joined from the home pane's Join is in the chat list at once, not at the list's next look", async () => {
  render(<Root />);
  const home = await screen.findByTestId("home-chat-actions");
  act(() => within(home).getByRole("button", { name: "Join" }).click());
  fakeEngine.readClipboardText = vi.fn(async () => createChatInvite().inviteCode);
  act(() => screen.getByRole("button", { name: "Paste from clipboard" }).click());
  await waitFor(() => expect(listSessions()).toHaveLength(1));
  await waitFor(() => expect(screen.getAllByTestId("chat-row")).toHaveLength(1), { timeout: 1_000 });
  expect(window.location.hash).toBe(`#/chat/${listSessions()[0]!.id}`);
}, 30_000);
