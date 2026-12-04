// covers: payments.escrow.card
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  PlsEscrowError,
  derivePlsEscrowTaproot,
  escrowXonlyPubkeyFromSecret,
  type EscrowCard as EscrowCardModel,
} from "@ghostly/core";
import type { EscrowSummaryView, EscrowView } from "@ghostly/browser/engine/escrowOps";
import { ActiveEscrowBar } from "../../components/ActiveEscrowBar";
import { EscrowCard } from "../../components/EscrowCard";
import { escrowCardTranslatorFor } from "../../components/escrowCard/i18n";
import { renderApp } from "../render";

// The escrow sheets for a screen reader and a keyboard: what Copy says, what each field is called, where the focus
// goes after a Remove, why the confirm is off, and the bar's filled buttons in forced colors.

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
const SCOPE = "group:grp_a11y";
const en = escrowCardTranslatorFor("en");

function makeCard(o: Partial<EscrowCardModel> = {}): EscrowCardModel {
  return {
    kind: "escrow",
    id: "esc_a11y01abcdef",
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
    ...o,
  };
}

function makeView(card: EscrowCardModel, o: Partial<EscrowView> = {}): EscrowView {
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
    ...o,
  } as EscrowView;
}

function makeSummary(o: Partial<EscrowSummaryView> = {}): EscrowSummaryView {
  return {
    id: "esc_a11y01abcdef",
    linkId: SCOPE,
    title: "Landing page copy",
    state: "joined",
    network: "signet",
    collateralType: "taproot-v0",
    amountSats: 85_000,
    sellerBondSats: 0,
    totalCollateralSats: 85_000,
    confirmations: 0,
    minConfirmations: 1,
    timelockBlocks: 0,
    termsHash: TERMS_HASH,
    address: DERIVED.address,
    recomputedAddress: DERIVED.address,
    addressMismatch: false,
    boundKeysCount: 3,
    myRole: "buyer",
    roleSlots: {
      buyer: { label: "You", bound: true, signed: true, open: false },
      seller: { label: "Bob", bound: true, signed: true, open: false },
      arbitrator: { label: "Carol", bound: true, signed: true, open: false },
    },
    updatedAt: 1_760_000_000_000,
    ...o,
  } as unknown as EscrowSummaryView;
}

const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const execCommandBefore = document.execCommand;
afterEach(() => {
  if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
  else Reflect.deleteProperty(navigator, "clipboard");
  document.execCommand = execCommandBefore;
});
function clipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
}

async function openFundSheet() {
  const card = makeCard();
  const r = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language: "en" });
  r.engine.on("escrowStatus", () => makeView(card));
  await r.user.click(await screen.findByTestId("escrow-action-fund"));
  return { ...r, modal: screen.getByTestId("escrow-fund-modal") };
}

describe("escrow sheets: Copy says what happened", () => {
  it("a copy that landed is said through a status line", async () => {
    const { user, modal } = await openFundSheet();
    // After the render: user-event puts its own clipboard in place when it is set up.
    const copied: string[] = [];
    clipboard(async (text) => void copied.push(text));
    const statusTexts = () => within(modal).queryAllByRole("status").map((n) => n.textContent ?? "");
    expect(statusTexts().some((text) => /Copied/.test(text))).toBe(false);

    await user.click(within(modal).getByTestId("escrow-fund-copy"));

    await waitFor(() => expect(statusTexts().some((text) => /Copied/.test(text))).toBe(true));
    expect(copied).toEqual([DERIVED.address]);
    expect(within(modal).queryByTestId("escrow-fund-copy-refused")).toBeNull();
  });

  it("a refused copy says so, and never says Copied", async () => {
    const { user, modal } = await openFundSheet();
    clipboard(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    document.execCommand = () => false;

    await user.click(within(modal).getByTestId("escrow-fund-copy"));

    const refused = await within(modal).findByTestId("escrow-fund-copy-refused");
    expect(refused).toHaveAttribute("role", "alert");
    expect(refused).toHaveTextContent("Could not copy. Select the text and copy it yourself.");
    expect(within(modal).getByTestId("escrow-fund-copy")).toHaveTextContent(en("actions.copyAddress"));
    expect(
      within(modal)
        .queryAllByRole("status")
        .some((n) => /Copied/.test(n.textContent ?? "")),
    ).toBe(false);
  });
});

describe("escrow sheets: fields are named by their labels", () => {
  it("the fund sheet's raw transaction field", async () => {
    const { modal } = await openFundSheet();
    const raw = within(modal).getByTestId("escrow-fund-raw-tx") as HTMLTextAreaElement;
    expect(raw.labels?.length ?? 0).toBeGreaterThan(0);
    expect(raw).toHaveAccessibleName(en("fund.rawTxLabel"));
  });

  it("the dispute sheet's reason and evidence fields", async () => {
    const card = makeCard({ state: "funded_confirmed", confirmations: 2 });
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language: "en" });
    engine.on("escrowStatus", () => makeView(card, { state: "funded_confirmed", confirmations: 2 }));
    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");
    const expected: Record<string, string> = {
      "escrow-dispute-reason": en("dispute.reasonLabel"),
      "escrow-dispute-statement-input": en("labels.disputeStatement"),
      "escrow-dispute-fileid-input": en("labels.disputeFileId"),
      "escrow-dispute-filename-input": en("labels.disputeFileName"),
      "escrow-dispute-hash-input": en("labels.disputeHash"),
    };
    for (const [testId, name] of Object.entries(expected)) {
      const field = within(modal).getByTestId(testId) as HTMLInputElement;
      expect(field.labels?.length ?? 0, testId).toBeGreaterThan(0);
      expect(field).toHaveAccessibleName(name);
    }
  });
});

describe("escrow dispute sheet: staged evidence", () => {
  it("each Remove names its item, and a removal keeps the focus in the sheet", async () => {
    const card = makeCard({ state: "funded_confirmed", confirmations: 2 });
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language: "pt" });
    engine.on("escrowStatus", () => makeView(card, { state: "funded_confirmed", confirmations: 2 }));
    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");
    for (const text of ["Log A", "Log B", "Log C"]) {
      await user.type(within(modal).getByTestId("escrow-dispute-statement-input"), text);
      await user.click(within(modal).getByTestId("escrow-dispute-statement-add"));
    }
    const removes = () =>
      within(within(modal).getByTestId("escrow-dispute-staged-list")).getAllByRole("button");
    const names = [
      "Remover statement-1.txt",
      "Remover statement-2.txt",
      "Remover statement-3.txt",
    ];
    expect(removes()).toHaveLength(3);
    removes().forEach((button, i) => expect(button).toHaveAccessibleName(names[i]));

    // The middle one: the focus goes to the next item's Remove.
    removes()[1].focus();
    await user.keyboard("{Enter}");
    expect(removes()).toHaveLength(2);
    expect(document.activeElement).toBe(removes()[1]);
    expect(document.activeElement).toHaveAccessibleName("Remover statement-3.txt");

    // The last one: to the previous item's Remove.
    await user.keyboard("{Enter}");
    expect(removes()).toHaveLength(1);
    expect(document.activeElement).toBe(removes()[0]);

    // None left: to the Add control just before the list, never the page.
    await user.keyboard("{Enter}");
    expect(within(modal).queryByTestId("escrow-dispute-staged-list")).toBeNull();
    expect(document.activeElement).toBe(within(modal).getByTestId("escrow-dispute-hash-add"));
    expect(modal.contains(document.activeElement)).toBe(true);
  });
});

describe("escrow confirm sheet: a failed preview", () => {
  it("the disabled confirm points to the error line", async () => {
    const card = makeCard({ state: "funded_confirmed", confirmations: 2 });
    const { user, engine } = renderApp(<EscrowCard card={card} linkId={SCOPE} />, { language: "en" });
    engine.on("escrowStatus", () => makeView(card, { state: "funded_confirmed", confirmations: 2 }));
    engine.on("escrowRelease", () => {
      throw new PlsEscrowError("fee_above_cap", "Fee 31% is above the 10% cap");
    });
    await user.click(await screen.findByTestId("escrow-action-release"));
    const modal = screen.getByTestId("escrow-action-modal");
    const error = await within(modal).findByTestId("escrow-confirm-error");
    const submit = within(modal).getByTestId("escrow-confirm-submit");
    await waitFor(() => expect(submit).toBeDisabled());
    const describedBy = submit.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const target = document.getElementById(describedBy!);
    expect(target).not.toBeNull();
    expect(target!.contains(error)).toBe(true);
    expect(target!.textContent).toBe(error.textContent);
  });
});

describe("active escrow bar: filled buttons in forced colors", () => {
  const FORCED = [
    "forced-colors:border",
    "forced-colors:border-[color:ButtonText]",
    "forced-colors:disabled:border-[color:GrayText]",
  ];
  const expectForced = (el: Element) => {
    for (const cls of FORCED) expect(el.className.split(/\s+/), el.getAttribute("data-testid") ?? "").toContain(cls);
  };

  it("Fund, Choose role and the filled Join carry the edge", async () => {
    sessionStorage.clear();
    const card = makeCard();
    const joined = renderApp(<ActiveEscrowBar linkId={SCOPE} />);
    joined.engine.on("escrowStatus", () => makeView(card));
    joined.engine.setState({ escrows: [makeSummary()] });
    expectForced(await screen.findByTestId("active-escrow-cta-fund"));
    joined.unmount();

    sessionStorage.clear();
    const proposed = renderApp(<ActiveEscrowBar linkId={SCOPE} />);
    proposed.engine.on("escrowStatus", () => {
      throw new Error("not cached");
    });
    proposed.engine.setState({
      escrows: [
        makeSummary({
          state: "proposed",
          myRole: undefined,
          boundKeysCount: 1,
          roleSlots: {
            buyer: { label: "Alice", bound: true, signed: false, open: false },
            seller: { label: "", bound: false, signed: false, open: true },
            arbitrator: { label: "", bound: false, signed: false, open: true },
          },
        } as Partial<EscrowSummaryView>),
      ],
    });
    expectForced(await screen.findByTestId("active-escrow-choose-role"));
    // Seller is the filled Join here (no Buyer slot open); Arbitrator is the outlined one, which has a border already.
    expectForced(screen.getByTestId("active-escrow-join-seller"));
    expect(screen.getByTestId("active-escrow-join-arbitrator").className).toMatch(/(^|\s)border(\s|$)/);
    proposed.unmount();
  });

  it("every filled button of the bar carries it (Co-sign, Release, Refund, Arbitrate, Sweep included)", () => {
    const source = readFileSync(
      join(fileURLToPath(import.meta.url), "../../../components/ActiveEscrowBar.tsx"),
      "utf8",
    );
    const buttons = source.split("<button").slice(1).map((chunk) => chunk.slice(0, chunk.indexOf("</button>")));
    const filled = buttons.filter((b) => /bg-accent(\s|")/.test(b) && /text-on-accent/.test(b));
    const ids = filled.map((b) => /data-testid="([^"]+)"/.exec(b)?.[1]);
    expect(ids).toEqual(
      expect.arrayContaining([
        "active-escrow-choose-role",
        "active-escrow-join-buyer",
        "active-escrow-join-seller",
        "active-escrow-join-arbitrator",
        "active-escrow-cta-fund",
        "active-escrow-cta-cosign",
        "active-escrow-cta-release",
        "active-escrow-cta-refund",
        "active-escrow-cta-arbitrate",
        "active-escrow-cta-sweep",
      ]),
    );
    for (const b of filled) {
      const id = /data-testid="([^"]+)"/.exec(b)?.[1];
      // A conditional Join fills only one branch: the edge goes with the fill.
      for (const fill of b.match(/[`"][^`"]*bg-accent(?:\s|")[^`"]*text-on-accent[^`"]*/g) ?? []) {
        expect(fill, id).toContain("FILLED_FORCED_COLORS");
      }
    }
    expect(source).toContain(
      '"forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText]"',
    );
  });
});
