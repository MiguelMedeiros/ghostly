import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { toZ32 } from "@ghostly/core";
import { PlsEscrowStudioHost } from "../../miniapps/PlsEscrowStudioHost";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio, app.accessibility

await loadStudioLocale("en");

describe("Protected Payment inline picker keyboard focus and Escape", () => {
  function seedTwoContacts() {
    const bobPub = toZ32(new Uint8Array(32).fill(11));
    const carolPub = toZ32(new Uint8Array(32).fill(12));
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        {
          id: "link-bob",
          peerPubKeyZ32: bobPub,
          label: "Bob",
          profile: "paired-chat/1",
          dataLink: "open",
        } as never,
        {
          id: "link-carol",
          peerPubKeyZ32: carolPub,
          label: "Carol",
          profile: "paired-chat/1",
          dataLink: "open",
        } as never,
      ],
      groups: [],
    });
  }

  it("returns keyboard focus to the Recipient and Arbitrator buttons when an option is chosen", async () => {
    seedTwoContacts();
    const onClose = vi.fn();
    const { user } = renderApp(<PlsEscrowStudioHost onClose={onClose} />, { route: "/apps" });

    const sellerToggle = await screen.findByTestId("pls-protected-seller-toggle");
    sellerToggle.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("pls-protected-seller-options")).toBeInTheDocument();

    await user.tab();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toHaveAttribute("data-testid", "pls-protected-seller-option");

    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("pls-protected-seller-options")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("pls-protected-seller-toggle"));
    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Carol");

    const arbPill = screen.getByTestId("pls-protected-arb-pill");
    arbPill.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("pls-protected-arb-options")).toBeInTheDocument();

    await user.tab();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toHaveAttribute("data-testid", "pls-protected-arb-option");

    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("pls-protected-arb-options")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("pls-protected-arb-pill"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes only the open inline picker on Escape and keeps the Protected Payment dialog open", async () => {
    seedTwoContacts();
    const onClose = vi.fn();
    const { user } = renderApp(<PlsEscrowStudioHost onClose={onClose} />, { route: "/apps" });

    const sellerToggle = await screen.findByTestId("pls-protected-seller-toggle");
    sellerToggle.focus();
    await user.keyboard("{Enter}");
    await user.tab();
    expect(document.activeElement).toHaveAttribute("data-testid", "pls-protected-seller-option");

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("pls-protected-seller-options")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId("pls-protected-seller-toggle"));

    const arbPill = screen.getByTestId("pls-protected-arb-pill");
    arbPill.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("pls-protected-arb-options")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("pls-protected-arb-options")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId("pls-protected-arb-pill"));

    // With no inline picker open, Escape closes the dialog as usual.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
