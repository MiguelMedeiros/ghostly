import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { toZ32 } from "@ghostly/core";
import { PlsEscrowStudioHost } from "../../miniapps/PlsEscrowStudioHost";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio

await loadStudioLocale("en");

describe("Protected Payment keeps its draft across Developer tools", () => {
  function seedTwoContacts() {
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        { id: "link-bob", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(11)), label: "Bob", profile: "paired-chat/1", dataLink: "open" } as never,
        { id: "link-carol", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(12)), label: "Carol", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [],
    });
  }

  it("still holds the amount, the description and the recipient after Developer tools and back", async () => {
    seedTwoContacts();
    const { user } = renderApp(<PlsEscrowStudioHost onClose={vi.fn()} />, { route: "/apps" });

    await user.click(await screen.findByTestId("pls-protected-seller-toggle"));
    await user.click(screen.getAllByTestId("pls-protected-seller-option").find((b) => b.textContent === "Carol")!);
    await user.click(screen.getByTestId("pls-protected-chip-100000"));
    await user.type(screen.getByTestId("pls-protected-description"), "Logo design");

    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(screen.getByTestId("pls-escrow-studio")).toHaveAttribute("data-studio-mode", "advanced");
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));

    expect(screen.getByTestId("pls-protected-payment")).toBeVisible();
    expect(screen.getByTestId("pls-protected-description")).toHaveValue("Logo design");
    expect(screen.getByTestId("pls-protected-chip-100000")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Carol");
    expect(screen.getByTestId("pls-protected-submit")).toBeEnabled();
  });
});
