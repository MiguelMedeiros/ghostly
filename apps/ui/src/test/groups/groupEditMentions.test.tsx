// covers: groups.edit, groups.mentions
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageInput } from "../../components/MessageInput";
import { renderApp } from "../render";

/**
 * A member picked with @ in an open edit of a group message is kept with the words typed into it (lib/keptEdits.ts),
 * as a draft's are kept with the draft: the composer gone meanwhile (another group opened, the Share to… picker) and
 * back, Save still names Carol, not "@Carol" as plain text. Only for that message's edit, and only while the words
 * still hold her name where she was picked.
 */
const mentions = { candidates: [{ key: "carolkey", name: "Carol", tag: "carol" }] };
const DRAFT = "group:g1";

function composer(edit: { key: string; text: string } = { key: "m1", text: "hello" }) {
  const onSave = vi.fn(async () => null);
  const props = (e: { key: string; text: string }) => ({ ...e, snippet: e.text, onSave, onClose: () => {} });
  const view = renderApp(<MessageInput draftId={DRAFT} mentions={mentions} onSend={vi.fn(async () => null)} edit={props(edit)} />);
  const field = screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
  const editAnother = (e: { key: string; text: string }) =>
    view.rerender(<MessageInput draftId={DRAFT} mentions={mentions} onSend={vi.fn(async () => null)} edit={props(e)} />);
  return { ...view, onSave, field, editAnother };
}

async function pickCarol() {
  const first = composer();
  expect(first.field).toHaveValue("hello");
  await first.user.type(first.field, " @Ca");
  await first.user.click(await screen.findByTestId("mention-option"));
  expect(first.field).toHaveValue("hello @Carol ");
  return first;
}

describe("a member picked in a group message's open edit", () => {
  it("is still named after the composer went and came back", async () => {
    const first = await pickCarol();
    first.unmount();

    const again = composer();
    expect(again.field).toHaveValue("hello @Carol ");
    await again.user.type(again.field, "{Enter}");
    expect(again.onSave).toHaveBeenCalledWith("hello @Carol ", { mentions: [{ k: "carolkey", o: 6, l: 6 }] });
  });

  it("keeps her place as words are typed before her name, then and after", async () => {
    const first = await pickCarol();
    await first.user.type(first.field, "x", { initialSelectionStart: 0, initialSelectionEnd: 0 });
    expect(first.field).toHaveValue("xhello @Carol ");
    first.unmount();

    const again = composer();
    await again.user.type(again.field, "oh ", { initialSelectionStart: 0, initialSelectionEnd: 0 });
    expect(again.field).toHaveValue("oh xhello @Carol ");
    await again.user.type(again.field, "{Enter}");
    expect(again.onSave).toHaveBeenCalledWith("oh xhello @Carol ", { mentions: [{ k: "carolkey", o: 10, l: 6 }] });
  });

  it("names nobody once her name was typed over", async () => {
    const first = await pickCarol();
    first.unmount();

    const again = composer();
    await again.user.clear(again.field);
    await again.user.type(again.field, "hello @Carol by hand");
    await again.user.type(again.field, "{Enter}");
    expect(again.onSave).toHaveBeenCalledTimes(1);
    expect(again.onSave.mock.calls[0]).toEqual(["hello @Carol by hand", undefined]);
  });

  it("is not named in another message's edit", async () => {
    const first = await pickCarol();
    first.unmount();

    // The composer back with another message's edit, its words the same as the first edit's.
    const other = composer({ key: "m2", text: "hello @Carol " });
    expect(other.field).toHaveValue("hello @Carol ");
    await other.user.type(other.field, "{Enter}");
    expect(other.onSave.mock.calls[0]).toEqual(["hello @Carol ", undefined]);
  });

  it("is not named when another message's edit opens over hers", async () => {
    const first = await pickCarol();
    first.editAnother({ key: "m2", text: "hello @Carol " });
    expect(first.field).toHaveValue("hello @Carol ");
    await first.user.type(first.field, "{Enter}");
    expect(first.onSave.mock.calls[0]).toEqual(["hello @Carol ", undefined]);
  });
});
