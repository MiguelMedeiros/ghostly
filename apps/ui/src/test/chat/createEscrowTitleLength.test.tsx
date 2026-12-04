import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ESCROW_LIMITS } from "@ghostly/core/plsEscrow";
import type { EscrowView } from "@ghostly/browser/engine/escrowOps";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import { renderApp } from "../render";

// covers: payments.escrow.card

const MAX = ESCROW_LIMITS.maxTitleChars;

async function proposedTitle(terms: string): Promise<string> {
  const titles: string[] = [];
  const onClose = vi.fn();
  const { engine, user } = renderApp(<CreateEscrowModal linkId="group:grp_1" onClose={onClose} />);
  engine.on("escrowPropose", (params) => {
    titles.push(params.title);
    return { escrow: {} as EscrowView };
  });
  fireEvent.change(screen.getByTestId("create-escrow-terms"), { target: { value: terms } });
  await user.click(screen.getByTestId("create-escrow-submit"));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  return titles[0]!;
}

describe("CreateEscrowModal: the title taken from the terms' first line is cut in characters, as the card counts it", () => {
  it("keeps a whole emoji at the cut instead of half of it", async () => {
    const title = await proposedTitle(`${"a".repeat(MAX - 1)}🎨 and the rest of the line`);
    expect(title).toBe(`${"a".repeat(MAX - 1)}🎨`);
  });

  it("fits as many emoji as the card takes, not half as many", async () => {
    const title = await proposedTitle("🎨".repeat(MAX + 10));
    expect([...title]).toHaveLength(MAX);
  });
});
