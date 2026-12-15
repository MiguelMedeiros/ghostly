import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageInput } from "../../components/MessageInput";
import { forgetGroupLocal } from "../../lib/groups";
import { getPrefix } from "../../lib/storage";
import { renderApp } from "../render";

// covers: groups.mentions

/**
 * A group's draft that names a member picked with @ keeps that member when the chat is left and opened again (or the
 * page reloaded): the field gets the words back from storage, and Send still names Bob, not "@Bob" as plain text.
 */
const mentions = { candidates: [{ key: "bobkey", name: "Bob", tag: "bobk" }] };
const DRAFT = "group:g1";

function composer() {
  const onSend = vi.fn(async () => null);
  const view = renderApp(<MessageInput draftId={DRAFT} mentions={mentions} onSend={onSend} />);
  return { ...view, onSend, field: screen.getByPlaceholderText<HTMLTextAreaElement>("Message…") };
}

async function pickBob() {
  const first = composer();
  await first.user.type(first.field, "@Bo");
  await first.user.click(await screen.findByTestId("mention-option"));
  await first.user.type(first.field, "look");
  expect(first.field).toHaveValue("@Bob look");
  return first;
}

describe("a group draft's picked members", () => {
  it("are still named after the chat is left and opened again", async () => {
    const first = await pickBob();
    first.unmount();

    const again = composer();
    expect(again.field).toHaveValue("@Bob look");
    await again.user.type(again.field, "{Enter}");
    expect(again.onSend).toHaveBeenCalledWith("@Bob look", [{ k: "bobkey", o: 0, l: 4 }]);
  });

  it("name nobody once the words they were picked in are changed", async () => {
    const first = await pickBob();
    first.unmount();

    const again = composer();
    await again.user.clear(again.field);
    await again.user.type(again.field, "@Bob by hand");
    await again.user.type(again.field, "{Enter}");
    expect(again.onSend).toHaveBeenCalledTimes(1);
    expect(again.onSend.mock.calls[0]).toEqual(["@Bob by hand"]);
  });

  it("are still named when a send that failed after the chat was left comes back to the draft before them", async () => {
    let fail: (error: string | null) => void = () => {};
    const slow = vi.fn(() => new Promise<string | null>((resolve) => { fail = resolve; }));
    const first = renderApp(<MessageInput draftId={DRAFT} mentions={mentions} onSend={slow} />);
    const field = screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
    // The emoji is two UTF-16 units: the picks' stored `at` counts units, so a shift counted in code points misses Bob.
    await first.user.type(field, "🎉 first{Enter}@Bo");
    await first.user.click(await screen.findByTestId("mention-option"));
    await first.user.type(field, "look");
    first.unmount();
    await act(async () => { fail("Not connected"); });

    const again = composer();
    expect(again.field).toHaveValue("🎉 first\n@Bob look");
    await again.user.type(again.field, "{Enter}");
    expect(again.onSend).toHaveBeenCalledWith("🎉 first\n@Bob look", [{ k: "bobkey", o: 8, l: 4 }]);
  });

  it("come back with the words of a send that was refused", async () => {
    const first = await pickBob();
    first.onSend.mockResolvedValueOnce("Too many messages" as never);
    await first.user.type(first.field, "{Enter}");
    await waitFor(() => expect(first.field).toHaveValue("@Bob look"));
    await first.user.type(first.field, "{Enter}");
    expect(first.onSend.mock.calls).toEqual([["@Bob look", [{ k: "bobkey", o: 0, l: 4 }]], ["@Bob look", [{ k: "bobkey", o: 0, l: 4 }]]]);
  });

  it("come back, each in its place, with the words refused before a draft typed since", async () => {
    const first = await pickBob();
    first.onSend.mockResolvedValueOnce("Too many messages" as never);
    let refuse!: () => void;
    first.onSend.mockImplementationOnce(() => new Promise(resolve => { refuse = () => resolve("Too many messages" as never); }));
    await first.user.type(first.field, "{Enter}");
    await waitFor(() => expect(first.field).toHaveValue("@Bob look"));
    // Sent again and left before it is refused, with a second draft typed in the chat meanwhile.
    await first.user.type(first.field, "{Enter}");
    first.unmount();
    const typed = composer();
    await typed.user.type(typed.field, "and @Bo");
    await typed.user.click(await screen.findByTestId("mention-option"));
    typed.unmount();
    await act(async () => { refuse(); });

    const again = composer();
    expect(again.field).toHaveValue("@Bob look\nand @Bob ");
    await again.user.type(again.field, "{Enter}");
    expect(again.onSend).toHaveBeenCalledWith("@Bob look\nand @Bob ", [{ k: "bobkey", o: 0, l: 4 }, { k: "bobkey", o: 14, l: 4 }]);
  });

  it("come back, each in its place, for two messages refused together", async () => {
    const first = await pickBob();
    let refuse!: () => void;
    first.onSend.mockImplementationOnce(() => new Promise(resolve => { refuse = () => resolve("Too many messages" as never); }));
    await first.user.type(first.field, "{Enter}");
    // The second waits behind the first, and comes back after it.
    await first.user.type(first.field, "and @Bo");
    await first.user.click(await screen.findByTestId("mention-option"));
    await first.user.type(first.field, "now{Enter}");
    await act(async () => { refuse(); });
    await waitFor(() => expect(first.field).toHaveValue("@Bob look\nand @Bob now"));
    await first.user.type(first.field, "{Enter}");
    expect(first.onSend).toHaveBeenLastCalledWith("@Bob look\nand @Bob now", [{ k: "bobkey", o: 0, l: 4 }, { k: "bobkey", o: 14, l: 4 }]);
  });

  it("come back in their place after leading spaces", async () => {
    const first = composer();
    await first.user.type(first.field, "  @Bo");
    await first.user.click(await screen.findByTestId("mention-option"));
    await first.user.type(first.field, "look");
    first.onSend.mockResolvedValueOnce("Too many messages" as never);
    await first.user.type(first.field, "{Enter}");
    await waitFor(() => expect(first.field).toHaveValue("  @Bob look"));
    await first.user.type(first.field, "{Enter}");
    const sent = ["  @Bob look", [{ k: "bobkey", o: 0, l: 4 }]];
    expect(first.onSend.mock.calls).toEqual([sent, sent]);
  });

  it("go with the draft when the group is left", async () => {
    const first = await pickBob();
    first.unmount();
    act(() => { forgetGroupLocal("g1"); });
    expect(Object.keys(localStorage).filter(key => key.startsWith(getPrefix()) && key.includes(DRAFT))).toEqual([]);
  });
});
