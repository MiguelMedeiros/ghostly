import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.accessibility, payments.escrow.card

describe("CreateEscrowModal on phones: safe-area insets and 44 px chip spacing", () => {
  it("pads its full-screen layer for all four safe-area insets, drops bottom inset under keyboard, and caps modal height within the safe area", () => {
    renderApp(<CreateEscrowModal linkId="group:grp_1" onClose={vi.fn()} />);
    const modal = screen.getByTestId("create-escrow-modal");
    const backdrop = modal.parentElement!;

    expect(backdrop).toHaveClass(
      "fixed",
      "inset-0",
      "pt-[max(0.75rem,env(safe-area-inset-top))]",
      "pb-[max(0.75rem,env(safe-area-inset-bottom))]",
      "pl-[max(0.75rem,env(safe-area-inset-left))]",
      "pr-[max(0.75rem,env(safe-area-inset-right))]",
      "[[data-keyboard=true]_&]:pb-2",
    );
    expect(modal).toHaveClass("max-h-[min(90dvh,100%)]");
    expect(modal).not.toHaveClass("max-h-[90vh]");
  });

  it("spaces quick-amount and network .tap-target chips by at least 12 px on phones so wrapped rows keep 44 px hit areas", async () => {
    const { user } = renderApp(<CreateEscrowModal linkId="group:grp_1" onClose={vi.fn()} />);
    const chipRow = screen.getByTestId("create-escrow-chip-5000").parentElement!;
    expect(chipRow).toHaveClass("max-md:gap-x-3", "max-md:gap-y-3", "max-md:pt-1.5");

    await user.click(screen.getByTestId("create-escrow-advanced-toggle"));
    const networkRow = screen.getByTestId("create-escrow-network-signet").parentElement!;
    expect(networkRow).toHaveClass("max-md:gap-x-3", "max-md:gap-y-3", "max-md:pt-1");
  });
});
