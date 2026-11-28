// covers: payments.escrow.card
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { EscrowSummaryView } from "@ghostly/browser/engine/escrowOps";
import { escrowExplorerTxUrl } from "@ghostly/browser/engine/escrowEsplora";
import { ActiveEscrowBar } from "../../components/ActiveEscrowBar";
import { summaryToEscrowCard } from "../../components/escrowCard/activeBarModel";
import { renderApp } from "../render";

const FUNDING_TXID = "a1".repeat(32);
const SETTLEMENT_TXID = "b2".repeat(32);
const OWN_EXPLORER = "https://explorer.example/signet/api";

function summary(overrides: Partial<EscrowSummaryView> = {}): EscrowSummaryView {
  return {
    id: "esc_own_explorer",
    linkId: "group:grp_explorer",
    title: "Logo files",
    state: "settled",
    network: "signet",
    collateralType: "taproot-v0",
    amountSats: 10_000,
    sellerBondSats: 0,
    totalCollateralSats: 10_000,
    confirmations: 1,
    minConfirmations: 1,
    timelockBlocks: 0,
    termsHash: "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e",
    addressMismatch: false,
    fundingTxid: FUNDING_TXID,
    fundingVout: 0,
    settlementTxid: SETTLEMENT_TXID,
    resolution: "release",
    boundKeysCount: 3,
    roleSlots: {
      buyer: { label: "Ana", bound: true, signed: true, open: false, isMe: true },
      seller: { label: "Bruno", bound: true, signed: true, open: false },
      arbitrator: { label: "Carla", bound: true, signed: true, open: false },
    },
    updatedAt: 1_760_000_100_000,
    ...overrides,
  };
}

describe("active Protected Payment bar explorer links", () => {
  it("links the deposit and the payout to the escrow's own explorer when it has one", () => {
    const card = summaryToEscrowCard(summary({ esploraUrl: OWN_EXPLORER }));
    expect(card.links?.map((l) => l.url)).toEqual([
      `https://explorer.example/signet/tx/${FUNDING_TXID}`,
      `https://explorer.example/signet/tx/${SETTLEMENT_TXID}`,
    ]);
  });

  it("links to the network's default explorer when the escrow has none", () => {
    const card = summaryToEscrowCard(summary());
    // The default explorer per network belongs to escrowEsplora (it moves with its explorer order), not this test.
    const urls = card.links?.map((l) => l.url);
    expect(urls).toEqual([
      escrowExplorerTxUrl("signet", FUNDING_TXID),
      escrowExplorerTxUrl("signet", SETTLEMENT_TXID),
    ]);
    expect(urls?.every((u) => u?.startsWith("https://") && !u.startsWith("https://explorer.example/"))).toBe(true);
  });

  it("never links to an explorer address that is not https", () => {
    for (const esploraUrl of ["javascript:alert(1)", "http://explorer.example/signet/api"]) {
      const card = summaryToEscrowCard(summary({ esploraUrl }));
      expect(card.links ?? []).toEqual([]);
    }
  });

  it("opens the escrow's own explorer from the expanded bar", async () => {
    sessionStorage.clear();
    const { engine } = renderApp(<ActiveEscrowBar linkId="group:grp_explorer" />);
    engine.on("escrowStatus", () => {
      throw new Error("not yet");
    });
    engine.setState({ escrows: [summary({ esploraUrl: OWN_EXPLORER })] });

    fireEvent.click(await screen.findByTestId("active-escrow-toggle"));
    const settlement = await screen.findByTestId("escrow-settlement-link");
    expect(settlement).toHaveAttribute("href", `https://explorer.example/signet/tx/${SETTLEMENT_TXID}`);
    fireEvent.click(screen.getByTestId("escrow-details-toggle"));
    await waitFor(() =>
      expect(screen.getByText(`${FUNDING_TXID}:0`).closest("a")).toHaveAttribute(
        "href",
        `https://explorer.example/signet/tx/${FUNDING_TXID}`,
      ),
    );
  });
});
