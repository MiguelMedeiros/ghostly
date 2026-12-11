import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { EscrowView } from "@ghostly/browser/engine/escrowOps";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import type { Language } from "../../lib/settings";
import { renderApp } from "../render";

// covers: payments.escrow.card

function openModal(language: Language) {
  const proposed: number[] = [];
  const onClose = vi.fn();
  const view = renderApp(<CreateEscrowModal linkId="group:grp_1" onClose={onClose} />, { language });
  view.engine.on("escrowPropose", (params) => {
    proposed.push(params.amountSats);
    return { escrow: {} as EscrowView };
  });
  fireEvent.change(screen.getByTestId("create-escrow-terms"), { target: { value: "Logo files" } });
  return { ...view, proposed, onClose };
}

describe("CreateEscrowModal: the amount is read the way the app's language writes it", () => {
  it("reads 600.000 typed in Portuguese as six hundred thousand sats, not 600", async () => {
    const { user, proposed, onClose } = openModal("pt");
    fireEvent.change(screen.getByTestId("create-escrow-amount"), { target: { value: "600.000" } });
    await user.click(screen.getByTestId("create-escrow-submit"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(proposed).toEqual([600_000]);
  });

  it("marks the chip of an amount typed with the language's grouping, and a chip pressed after it writes its own", async () => {
    const { user } = openModal("pt");
    const amount = screen.getByTestId("create-escrow-amount");
    expect(screen.getByTestId("create-escrow-chip-21000")).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(amount, { target: { value: "100.000" } });
    expect(screen.getByTestId("create-escrow-chip-100000")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("create-escrow-chip-21000")).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByTestId("create-escrow-chip-5000"));
    expect(amount).toHaveValue("5000");
    expect(screen.getByTestId("create-escrow-chip-5000")).toHaveAttribute("aria-pressed", "true");
  });

  it("in English, takes 600,000 as six hundred thousand and refuses 600.000 with a hint instead of proposing 600 sats", async () => {
    const { user, proposed, onClose } = openModal("en");
    const amount = screen.getByTestId("create-escrow-amount");
    fireEvent.change(amount, { target: { value: "600.000" } });
    expect(amount).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("create-escrow-amount-hint")).toBeVisible();
    expect(amount).toHaveAccessibleDescription(screen.getByTestId("create-escrow-amount-hint").textContent!);
    await user.click(screen.getByTestId("create-escrow-submit"));
    expect(await screen.findByTestId("create-escrow-error")).toBeVisible();
    expect(proposed).toEqual([]);

    fireEvent.change(amount, { target: { value: "600,000" } });
    expect(amount).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByTestId("create-escrow-amount-hint")).toBeNull();
    await user.click(screen.getByTestId("create-escrow-submit"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(proposed).toEqual([600_000]);
  });
});
