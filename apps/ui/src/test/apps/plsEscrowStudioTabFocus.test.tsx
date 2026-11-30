// covers: apps.pls-escrow-studio
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { renderApp } from "../render";

// A button that switches the Studio's tab sits in the panel it hides: the keyboard's focus would fall to the page.
describe("PLS Escrow Studio buttons that switch tabs", () => {
  it("Open in Inspector leaves the focus on the Inspector tab", async () => {
    const { user } = renderApp(<PlsEscrowStudio onClose={() => {}} />);
    const jump = await screen.findByTestId("pls-jump-inspector");
    jump.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByTestId("pls-tab-inspector")).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("pls-tabpanel-builder")).not.toBeVisible();
    expect(document.activeElement).toBe(screen.getByTestId("pls-tab-inspector"));
  });

  it("Use as arbitrator leaves the focus on the Builder tab", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialTab="market" onClose={() => {}} />);
    await user.click(await screen.findByTestId("pls-pub-sign"));
    const pick = await screen.findByTestId("pls-select-arbitrator-pls-arb-signet-custom");
    pick.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByTestId("pls-tab-builder")).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("pls-tabpanel-market")).not.toBeVisible();
    expect(document.activeElement).toBe(screen.getByTestId("pls-tab-builder"));
  });
});
