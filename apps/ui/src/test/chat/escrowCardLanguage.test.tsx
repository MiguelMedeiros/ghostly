// covers: payments.escrow.card, app.i18n
import { screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  PlsEscrowError,
  derivePlsEscrowTaproot,
  escrowXonlyPubkeyFromSecret,
  type EscrowCard as EscrowCardModel,
} from "@ghostly/core";
import type { EscrowActionResult, EscrowView } from "@ghostly/browser/engine/escrowOps";
import { EscrowCard } from "../../components/EscrowCard";
import { escrowCardTranslatorFor, loadEscrowCardLocale } from "../../components/escrowCard/i18n";
import { formatEscrowSats } from "../../components/escrowCard/verify";
import { formatAmount } from "../../lib/amount";
import { renderApp } from "../render";

// The real formatter, watched: escrow amounts are written by the app's own one (Latin digits in every language).
vi.mock("../../lib/amount", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/amount")>();
  return { ...actual, formatAmount: vi.fn(actual.formatAmount) };
});

/**
 * The escrow card in Portuguese and Arabic: the dispute sheet's own checks and every action's error come from the
 * escrow locale files, and in Arabic only an amount or a code is held left to right, not the sentence around it.
 */

await Promise.all((["pt", "ar"] as const).map((language) => loadEscrowCardLocale(language)));

const BUYER_XONLY = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x11));
const SELLER_XONLY = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x22));
const ARB_XONLY = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x33));
const TERMS_HASH = "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e";
const BUYER_PAYOUT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const SELLER_PAYOUT = "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c";
const DERIVED = derivePlsEscrowTaproot({
  buyerXonly: BUYER_XONLY,
  sellerXonly: SELLER_XONLY,
  arbitratorXonly: ARB_XONLY,
  quorum: 1,
  termsHash: TERMS_HASH,
  amountSats: 85_000,
  sellerBondSats: 0,
  timelockBlocks: 0,
  collateralType: "taproot-v0",
  network: "signet",
});
const SCOPE = "group:grp_test";

function makeCard(overrides: Partial<EscrowCardModel> = {}): EscrowCardModel {
  return {
    kind: "escrow",
    id: "esc_unit01abcdef",
    title: "Landing page copy",
    state: "joined",
    network: "signet",
    collateralType: "taproot-v0",
    amountSats: 85_000,
    termsHash: TERMS_HASH,
    address: DERIVED.address,
    roles: {
      buyer: { label: "Buyer", signed: true },
      seller: { label: "Seller", signed: true },
      arbitrator: { label: "Arbitrator", signed: true },
    },
    confirmations: 0,
    minConfirmations: 1,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

function makeView(card: EscrowCardModel, overrides: Partial<EscrowView> = {}): EscrowView {
  return {
    id: card.id,
    linkId: SCOPE,
    title: card.title,
    state: card.state,
    network: card.network,
    collateralType: card.collateralType,
    amountSats: card.amountSats,
    sellerBondSats: 0,
    totalCollateralSats: card.amountSats,
    minConfirmations: 1,
    confirmations: card.confirmations ?? 0,
    timelockBlocks: 0,
    termsHash: card.termsHash,
    recomputedAddress: DERIVED.address,
    addressMismatch: false,
    myRole: "buyer",
    roles: {
      buyer: { peer: "peer_buyer", xonly: BUYER_XONLY, payoutAddress: BUYER_PAYOUT, contractSig: "aa".repeat(64) },
      seller: { peer: "peer_seller", xonly: SELLER_XONLY, payoutAddress: SELLER_PAYOUT, contractSig: "bb".repeat(64) },
      arbitrator: { peer: "peer_arb", xonly: ARB_XONLY, payoutAddress: BUYER_PAYOUT, contractSig: "cc".repeat(64) },
    },
    verifiedUtxos: [],
    explorerUrls: [],
    rejectedFrames: 0,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

const funded = () => makeCard({ state: "funded_confirmed", confirmations: 2 });
const fundedView = () => makeView(funded(), { state: "funded_confirmed", confirmations: 2 });
const feeAboveCap = () => new PlsEscrowError("fee_above_cap", "Fee 31% is above the 10% cap");

describe.each(["pt", "ar"] as const)("the escrow card in %s", (language) => {
  const e = escrowCardTranslatorFor(language);

  it("words the dispute sheet's checks in the app's language", async () => {
    const { user, engine } = renderApp(<EscrowCard card={funded()} linkId={SCOPE} />, { language });
    engine.on("escrowStatus", fundedView);
    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");
    const error = () => within(modal).getByTestId("escrow-dispute-error");

    await user.click(within(modal).getByTestId("escrow-dispute-submit"));
    expect(error()).toHaveTextContent(e("dispute.errorReasonRequired"));

    await user.type(within(modal).getByTestId("escrow-dispute-hash-input"), "abc");
    await user.click(within(modal).getByTestId("escrow-dispute-hash-add"));
    expect(error()).toHaveTextContent(e("dispute.errorHashFormat"));

    await user.clear(within(modal).getByTestId("escrow-dispute-hash-input"));
    await user.type(within(modal).getByTestId("escrow-dispute-hash-input"), "ab".repeat(32));
    await user.type(within(modal).getByTestId("escrow-dispute-fileid-input"), "not a token");
    await user.click(within(modal).getByTestId("escrow-dispute-hash-add"));
    expect(error()).toHaveTextContent(e("dispute.errorFileId"));

    const empty = new File([], "empty.bin");
    await user.upload(within(modal).getByTestId("escrow-dispute-file-input") as HTMLInputElement, empty);
    expect(error()).toHaveTextContent(e("dispute.errorEmptyFile"));

    for (const key of [
      "dispute.errorReasonRequired",
      "dispute.errorHashFormat",
      "dispute.errorFileId",
      "dispute.errorEmptyFile",
      "dispute.errorFileTooLarge",
      "dispute.errorStatementSize",
    ] as const) {
      expect(e(key), key).not.toBe(escrowCardTranslatorFor("en")(key));
    }
  });

  it("words a refused release the way the fund sheet words the same error, in the page's direction", async () => {
    const card = funded();
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language });
    engine.on("escrowStatus", fundedView);
    engine.on("escrowRelease", () => {
      throw feeAboveCap();
    });
    await user.click(await screen.findByTestId("escrow-action-release"));
    const modal = screen.getByTestId("escrow-action-modal");
    const line = await waitFor(() => within(modal).getByTestId("escrow-confirm-error"));
    expect(line).toHaveTextContent(e("errors.fee_above_cap"));
    expect(line).not.toHaveTextContent("Fee 31%");
    // The app's own Arabic words take the page's direction (no `dir` of their own).
    if (language === "ar") expect(line).not.toHaveAttribute("dir");
  });

  it("words a refused dispute through the escrow errors", async () => {
    const card = funded();
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language });
    engine.on("escrowStatus", fundedView);
    engine.on("escrowDispute", () => {
      throw new PlsEscrowError("invalid_transition", "Cannot dispute from state settled");
    });
    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");
    await user.type(within(modal).getByTestId("escrow-dispute-reason"), "Missing files");
    await user.click(within(modal).getByTestId("escrow-dispute-submit"));
    await waitFor(() =>
      expect(within(modal).getByTestId("escrow-dispute-error")).toHaveTextContent(e("errors.invalid_transition")),
    );
  });

  it("words a refused cancel through the escrow errors", async () => {
    const card = makeCard();
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language });
    engine.on("escrowStatus", () => makeView(card));
    engine.on("escrowCancel", () => {
      throw new PlsEscrowError("invalid_transition", "Cannot cancel from state funded_confirmed");
    });
    await user.click(await screen.findByTestId("escrow-action-cancel"));
    await waitFor(() =>
      expect(screen.getByTestId("escrow-action-error")).toHaveTextContent(e("errors.invalid_transition")),
    );
  });
});

describe("an engine error with no translation", () => {
  it("keeps its own direction in Arabic", async () => {
    const { user, engine } = renderApp(<EscrowCard card={funded()} linkId={SCOPE} />, { language: "ar" });
    engine.on("escrowStatus", fundedView);
    engine.on("escrowRelease", () => {
      throw new Error("relay refused the frame.");
    });
    await user.click(await screen.findByTestId("escrow-action-release"));
    const line = await waitFor(() => within(screen.getByTestId("escrow-action-modal")).getByTestId("escrow-confirm-error"));
    expect(line).toHaveTextContent("relay refused the frame.");
    expect(line).toHaveAttribute("dir", "auto");
  });

  it("goes through localizeEscrowError on every action of the card", () => {
    const source = readFileSync(
      join(fileURLToPath(import.meta.url), "../../../components/EscrowCard.tsx"),
      "utf8",
    );
    // Every caught error is shown through the escrow errors, as the fund and sweep sheets always did.
    expect(source).not.toMatch(/err instanceof Error \? err\.message/);
    expect(source.match(/catch \(err\)/g)?.length).toBe(source.match(/localizeEscrowError\(err, e[,)]/g)?.length);
  });
});

describe("amounts and codes in Arabic", () => {
  const fundPreview = (card: EscrowCardModel): EscrowActionResult => ({
    status: "approval_required",
    escrow: makeView(card),
    preview: {
      escrowId: card.id,
      action: "fund",
      network: "signet",
      amountSats: 85_000,
      feeSats: 210,
      outputs: [{ address: DERIVED.address, sats: 85_000 }],
    },
  });

  it("holds only the number of an output's amount left to right, the sentence takes the page's direction", async () => {
    const card = makeCard();
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language: "ar" });
    engine.on("escrowStatus", () => makeView(card));
    engine.on("escrowFund", () => fundPreview(card));
    await user.click(await screen.findByTestId("escrow-action-fund"));
    const modal = screen.getByTestId("escrow-fund-modal");
    await user.click(within(modal).getByTestId("escrow-fund-wallet-btn"));
    const row = await waitFor(() => within(modal).getByTestId("escrow-fund-preview-output-0"));

    const number = formatAmount(85_000, "ar");
    const amount = [...row.querySelectorAll("bdi")].find((el) => el.textContent === number);
    expect(amount, "the number in its own bdi").toBeDefined();
    expect(amount).toHaveAttribute("dir", "ltr");
    const sentence = amount!.parentElement!;
    expect(sentence.textContent).toBe(escrowCardTranslatorFor("ar")("card.satsUnit", { sats: number }));
    // No ancestor up to the row forces the translated sentence left to right.
    for (let el: HTMLElement | null = sentence; el && el !== row.parentElement; el = el.parentElement) {
      expect(el.getAttribute("dir"), el.outerHTML.slice(0, 80)).not.toBe("ltr");
    }
    expect(sentence.closest("[dir]")).toHaveAttribute("dir", "rtl");
  });

  it("holds only the approval code left to right in its label", async () => {
    const card = funded();
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language: "ar" });
    engine.on("escrowStatus", fundedView);
    engine.on("escrowRelease", () => ({
      status: "pending_owner_approval",
      escrow: fundedView(),
      pendingApproval: {
        approvalId: "appr_wisp406_01",
        nonce: "nonce_abc123",
        ownerLinkId: "link_owner_chat",
        messageId: "m_owner_01",
        action: "release",
        amountSats: 85_000,
        feeSats: 200,
        outputs: [{ address: SELLER_PAYOUT, sats: 84_800 }],
      },
    }) satisfies EscrowActionResult);
    await user.click(await screen.findByTestId("escrow-action-release"));
    const banner = await screen.findByTestId("escrow-pending-owner-banner");
    const code = [...banner.querySelectorAll("bdi")].find((el) => el.textContent === "nonce_abc123");
    expect(code, "the code in its own bdi").toBeDefined();
    expect(code).toHaveAttribute("dir", "ltr");
    expect(code).toHaveAttribute("translate", "no");
    const label = code!.parentElement!;
    expect(label.textContent).toBe(escrowCardTranslatorFor("ar")("ownerApproval.nonceLabel", { nonce: "nonce_abc123" }));
    expect(label).not.toHaveAttribute("dir");
    expect(label).not.toHaveAttribute("translate");
  });
});

describe("formatEscrowSats", () => {
  it("writes sats with the app's formatAmount", () => {
    for (const language of ["ar", "pt", "fr", "en"] as const) {
      const expected = formatAmount(85_000, language);
      vi.mocked(formatAmount).mockClear();
      expect(formatEscrowSats(85_000, language)).toBe(expected);
      expect(vi.mocked(formatAmount)).toHaveBeenCalledWith(85_000, language);
    }
  });
});
