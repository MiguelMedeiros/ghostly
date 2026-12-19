import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlsEscrowStudioHost } from "../../miniapps/PlsEscrowStudioHost";
import { renderApp } from "../render";

// covers: app.mobile-layout, apps.pls-escrow-studio

afterEach(() => {
  vi.restoreAllMocks();
  delete document.documentElement.dataset.keyboard;
});

describe("PlsEscrowStudioHost phone and landscape safe-area padding", () => {
  it("pads horizontal and vertical safe areas on the backdrop and constrains dialog height within the safe area and keyboard", () => {
    renderApp(<PlsEscrowStudioHost onClose={() => {}} />);

    const backdrop = screen.getByTestId("pls-escrow-studio-backdrop");
    expect(backdrop).toHaveClass(
      "pt-[max(0.75rem,env(safe-area-inset-top))]",
      "pl-[env(safe-area-inset-left)]",
      "pr-[env(safe-area-inset-right)]",
      "sm:pt-[max(1rem,env(safe-area-inset-top))]",
      "sm:pb-[max(1rem,env(safe-area-inset-bottom))]",
      "sm:pl-[max(1rem,env(safe-area-inset-left))]",
      "sm:pr-[max(1rem,env(safe-area-inset-right))]",
      "[[data-keyboard=true]_&]:sm:pb-2",
    );
    expect(backdrop).not.toHaveClass("sm:p-4");

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass(
      "max-h-[min(100%,calc(100dvh-max(0.75rem,env(safe-area-inset-top))))]",
      "sm:max-h-[min(92dvh,100%)]",
      "pb-[max(0.75rem,env(safe-area-inset-bottom))]",
      "[[data-keyboard=true]_&]:pb-2",
    );
    expect(dialog).not.toHaveClass("sm:max-h-[92dvh]");
  });
});
