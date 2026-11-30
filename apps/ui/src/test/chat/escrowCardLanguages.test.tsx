// covers: payments.escrow.card, app.i18n
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { EscrowSummaryView } from "@ghostly/browser/engine/escrowOps";
import { EscrowBarSlot } from "../../components/chat/EscrowBarSlot";
import { useSettings } from "../../contexts/SettingsContext";
import en from "../../components/escrowCard/i18n/en.json";
import { renderApp } from "../render";

// The expected words, read past the mocks below (they would count as the card reading them).
const { default: ar } = await vi.importActual<{ default: typeof en }>("../../components/escrowCard/i18n/ar.json");
const { default: ja } = await vi.importActual<{ default: typeof en }>("../../components/escrowCard/i18n/ja.json");

// Which of the card's languages were read in: a language statically imported with the card is read with it.
const read = vi.hoisted(() => new Set<string>());
vi.mock("../../components/escrowCard/i18n/ar.json", async (importOriginal) => {
  read.add("ar");
  return importOriginal();
});
vi.mock("../../components/escrowCard/i18n/ja.json", async (importOriginal) => {
  read.add("ja");
  return importOriginal();
});

const SCOPE = "group:grp_lang";
const summary: EscrowSummaryView = {
  id: "esc_lang01abcd",
  linkId: SCOPE,
  title: "Design Milestone",
  state: "proposed",
  network: "mutinynet",
  collateralType: "taproot-v0",
  amountSats: 10_000,
  sellerBondSats: 0,
  totalCollateralSats: 10_000,
  confirmations: 0,
  minConfirmations: 1,
  timelockBlocks: 0,
  termsHash: "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e",
  addressMismatch: false,
  boundKeysCount: 1,
  roleSlots: {
    buyer: { label: "Buyer", bound: true, signed: false, open: false },
    seller: { label: "Open", bound: false, signed: false, open: true },
    arbitrator: { label: "Open", bound: false, signed: false, open: true },
  },
  updatedAt: 1_760_000_100_000,
};

function SwitchLanguage() {
  const { updateLanguage } = useSettings();
  return (
    <button type="button" data-testid="switch-to-ja" onClick={() => updateLanguage("ja")}>
      ja
    </button>
  );
}

describe("escrow card strings, one language at a time", () => {
  it("the card's strings module holds English only: no other language comes with it", async () => {
    const i18n = await import("../../components/escrowCard/i18n");
    expect(read).toEqual(new Set());
    expect(i18n.loadedEscrowCardLocale("en")).toBeDefined();
    expect(i18n.loadedEscrowCardLocale("ar")).toBeUndefined();
  });

  it("the bar opens in Arabic, never in English first, and loads Japanese when the app switches to it while it is shown", async () => {
    sessionStorage.clear();
    const { user, engine } = renderApp(
      <>
        <SwitchLanguage />
        <EscrowBarSlot linkId={SCOPE} />
      </>,
      { language: "ar" },
    );
    engine.on("escrowStatus", () => {
      throw new Error("not yet");
    });
    engine.setState({ escrows: [summary] });

    // The bar's first frame is already in Arabic: its slot waited for the strings with the chunk.
    const minimize = await screen.findByTestId("active-escrow-minimize");
    expect(minimize).toHaveAttribute("aria-label", ar.bar.minimize);
    expect(read).toEqual(new Set(["ar"]));

    // Japanese is chosen with the bar shown: Arabic stays (no English) until Japanese is here.
    await user.click(screen.getByTestId("switch-to-ja"));
    expect(screen.getByTestId("active-escrow-minimize")).not.toHaveAttribute("aria-label", en.bar.minimize);
    await waitFor(() => expect(screen.getByTestId("active-escrow-minimize")).toHaveAttribute("aria-label", ja.bar.minimize));
    expect(read).toEqual(new Set(["ar", "ja"]));
  });
});
