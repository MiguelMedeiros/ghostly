import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { toZ32 } from "@ghostly/core";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio

await loadStudioLocale("en");

describe("Protected Payment's description must show something", () => {
  function render() {
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        { id: "link-bob", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(41)), label: "Bob", profile: "paired-chat/1", dataLink: "open" } as never,
        { id: "link-carol", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(42)), label: "Carol", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [],
    });
    const createGroup = vi.fn(async () => ({ groupId: "grp-new" }));
    fakeEngine.on("createGroup", createGroup);
    return { createGroup, ...renderApp(<PlsEscrowStudio chat={{ linkId: "link-bob", contactName: "Bob" }} onClose={vi.fn()} />, { route: "/chat/link-bob" }) };
  }

  // The engine refuses such a title ("title is text"), after a new group was already made and invited.
  it.each([["a zero-width joiner", "‍"], ["the Hangul filler", "ㅤ"], ["the blank Braille pattern", "⠀ ⠀"]])(
    "a description of %s keeps Protect Payment off and makes no group",
    async (_name, text) => {
      const { createGroup, user } = render();
      fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: text } });
      expect(screen.getByTestId("pls-protected-submit")).toBeDisabled();
      await user.click(screen.getByTestId("pls-protected-submit"));
      expect(createGroup).not.toHaveBeenCalled();
    },
  );

  it("a description that shows something still turns it on", () => {
    render();
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "‍Logo" } });
    expect(screen.getByTestId("pls-protected-submit")).toBeEnabled();
  });
});
