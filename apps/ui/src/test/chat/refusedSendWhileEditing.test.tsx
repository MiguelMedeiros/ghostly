import { act, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { MessageInput } from "../../components/MessageInput";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { getSessionDraft, getSessionDraftMentions } from "../../lib/storage";
import { renderApp } from "../render";

// covers: chat.edit

/**
 * A send still on its way when an edit is opened, and then refused: its words go back to the draft set aside for the
 * edit, not into the edit's field, so a save does not change the message to hold them. Cancel brings them back.
 */

const DRAFT = "chat:c1";
const mentions = { candidates: [{ key: "bobkey", name: "Bob", tag: "bobk" }] };

function setup(group = false) {
  let refuse!: (error: string | null) => void;
  const onSend = vi.fn(() => new Promise<string | null>(resolve => { refuse = resolve; }));
  const onSave = vi.fn(async () => null);
  function Composer() {
    const [editing, setEditing] = useState(false);
    return <LockScreenProvider>
      <button onClick={() => setEditing(true)}>edit it</button>
      <MessageInput draftId={DRAFT} onSend={onSend} mentions={group ? mentions : undefined}
        edit={editing ? { key: "m1", text: "old words", snippet: "old words", onSave, onClose: () => setEditing(false) } : undefined} />
    </LockScreenProvider>;
  }
  const view = renderApp(<Composer />);
  const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
  return { ...view, onSend, onSave, field, refuse: (error: string | null) => refuse(error) };
}

describe("a send refused while an edit is open", () => {
  it("leaves the edit's field as it is, and its words come back with the draft on Cancel", async () => {
    const { user, field, onSend, refuse } = setup();
    await user.type(field(), "look{Enter}");
    expect(onSend).toHaveBeenCalledWith("look");
    await user.type(field(), "and more");
    await user.click(screen.getByText("edit it"));
    expect(field()).toHaveValue("old words");

    await act(async () => refuse("Too many messages"));
    expect(field()).toHaveValue("old words");

    await user.click(screen.getByTestId("composer-edit-cancel"));
    expect(field()).toHaveValue("look\nand more");
  });

  it("is not saved with the edit, and is the draft once the edit is saved", async () => {
    const { user, field, onSave, refuse } = setup();
    await user.type(field(), "look{Enter}");
    await user.click(screen.getByText("edit it"));
    await act(async () => refuse("Too many messages"));

    await user.type(field(), "!{Enter}");
    expect(onSave).toHaveBeenCalledWith("old words!", undefined);
    expect(screen.queryByTestId("composer-edit")).not.toBeInTheDocument();
    expect(field()).toHaveValue("look");
  });

  it("is kept as the draft when the chat is left with the edit still open", async () => {
    const { user, field, refuse, unmount } = setup();
    await user.type(field(), "look{Enter}");
    await user.click(screen.getByText("edit it"));
    await act(async () => refuse("Too many messages"));
    unmount();
    expect(getSessionDraft(DRAFT)).toBe("look");
  });

  it("is not written to storage when it holds a key, as no draft holding one is", async () => {
    const NSEC = "nsec1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqstywftw";
    const { user, field, refuse, unmount } = setup();
    await user.click(field());
    await user.paste(NSEC);
    await user.keyboard("{Enter}");
    await user.click(screen.getByTestId("secret-guard-send"));
    await user.click(screen.getByText("edit it"));
    await act(async () => refuse("Too many messages"));
    unmount();
    expect(getSessionDraft(DRAFT)).toBe("");
  });

  it("moves the draft's picked members along by the words put before them", async () => {
    const { user, field, onSend, refuse, unmount } = setup(true);
    await user.type(field(), "look{Enter}");
    await user.type(field(), "@Bo");
    await user.click(await screen.findByTestId("mention-option"));
    await user.type(field(), "hi");
    await user.click(screen.getByText("edit it"));
    await act(async () => refuse("Too many messages"));
    // Kept so for a chat opened again with the edit still open.
    expect(getSessionDraft(DRAFT)).toBe("look\n@Bob hi");
    expect(getSessionDraftMentions(DRAFT)).toEqual([{ key: "bobkey", label: "Bob", at: 5 }]);

    await user.click(screen.getByTestId("composer-edit-cancel"));
    expect(field()).toHaveValue("look\n@Bob hi");
    await user.type(field(), "{Enter}");
    expect(onSend).toHaveBeenLastCalledWith("look\n@Bob hi", [{ k: "bobkey", o: 5, l: 4 }]);
    unmount();
  });

  it("comes back to the draft naming the members it named", async () => {
    const { user, field, onSend, refuse, unmount } = setup(true);
    await user.type(field(), "@Bo");
    await user.click(await screen.findByTestId("mention-option"));
    await user.type(field(), "look{Enter}");
    expect(onSend).toHaveBeenCalledWith("@Bob look", [{ k: "bobkey", o: 0, l: 4 }]);
    await user.type(field(), "@Bo");
    await user.click(await screen.findByTestId("mention-option"));
    await user.type(field(), "hi");
    await user.click(screen.getByText("edit it"));
    await act(async () => refuse("Too many messages"));
    expect(field()).toHaveValue("old words");
    expect(getSessionDraftMentions(DRAFT)).toEqual([{ key: "bobkey", label: "Bob", at: 0 }, { key: "bobkey", label: "Bob", at: 10 }]);

    await user.click(screen.getByTestId("composer-edit-cancel"));
    expect(field()).toHaveValue("@Bob look\n@Bob hi");
    await user.type(field(), "{Enter}");
    expect(onSend).toHaveBeenLastCalledWith("@Bob look\n@Bob hi", [{ k: "bobkey", o: 0, l: 4 }, { k: "bobkey", o: 10, l: 4 }]);
    unmount();
  });
});
