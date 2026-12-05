// covers: app.mobile-layout, app.composer.attach, payments.escrow.card, nostr.social.publish
import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  derivePlsEscrowTaproot,
  escrowXonlyPubkeyFromSecret,
  type EscrowCard as EscrowCardModel,
} from "@ghostly/core";
import type { EscrowView } from "@ghostly/browser/engine/escrowOps";
import type { NostrDraft, NostrDraftRequest } from "@ghostly/browser/nostr/types";
import { AttachmentSheet } from "../../components/composer/AttachmentSheet";
import { EscrowCard } from "../../components/EscrowCard";
import { loadEscrowCardLocale } from "../../components/escrowCard/i18n";
import { NostrPublishDialog } from "../../components/nostr/NostrPublishDialog";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Send files, the escrow card's dialogs (Fund, Confirm, Dispute and Sweep share one frame) and Nostr publish are
 * panels in a layer over the whole screen, centred. Their layer was padded 12-16px all round and their panel capped
 * at 90% of the screen: on a phone with a notch the panel reached under it and under the home bar (393x852 upright,
 * every phone on its side). Their layer is padded as Set status' and Create escrow's are (StatusPicker.tsx,
 * CreateEscrowModal.tsx): at least the safe area, less at the bottom while the keyboard is up, and the panel no taller
 * than what is left. The escrow dialogs' Copy (28px) and Remove (a 16px line) take a 44px tap on a phone, drawn as
 * before (`.tap-target`, index.css).
 * happy-dom lays nothing out: this reads the classes. The real proof is a phone's screenshots.
 */

vi.mock("../../lib/nostr", () => ({
  nostrSignerChoices: () => [{ id: "nip07", label: "Browser extension (NIP-07)" }],
  signNostrDraft: vi.fn(async () => ({ id: "signed" })),
}));

await loadEscrowCardLocale("en");

const SAFE = [
  "pt-[max(0.75rem,env(safe-area-inset-top))]",
  "pb-[max(0.75rem,env(safe-area-inset-bottom))]",
  "pl-[max(0.75rem,env(safe-area-inset-left))]",
  "pr-[max(0.75rem,env(safe-area-inset-right))]",
  "[[data-keyboard=true]_&]:pb-2",
];

function expectSafeLayer(dialog: HTMLElement) {
  const layer = dialog.parentElement!;
  expect(layer).toHaveClass("fixed", "inset-0", ...SAFE);
  expect(layer.className).not.toMatch(/(^|\s)(sm:)?p-[34](\s|$)/);
  // No taller than the layer leaves it: the notch and the home bar stay clear however long it is.
  expect(dialog.className).toMatch(/(^|\s)max-h-(full|\[min\([^\]]*,100%\)\])(\s|$)/);
}

const BUYER = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x11));
const SELLER = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x22));
const ARBITRATOR = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x33));
const TERMS_HASH = "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e";
const PAYOUT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const ADDRESS = derivePlsEscrowTaproot({
  buyerXonly: BUYER, sellerXonly: SELLER, arbitratorXonly: ARBITRATOR, quorum: 1, termsHash: TERMS_HASH,
  amountSats: 85_000, sellerBondSats: 0, timelockBlocks: 0, collateralType: "taproot-v0", network: "signet",
}).address;

function escrow(state: EscrowCardModel["state"]): { card: EscrowCardModel; view: EscrowView } {
  const card: EscrowCardModel = {
    kind: "escrow", id: "esc_unit01abcdef", title: "Landing page copy", state, network: "signet",
    collateralType: "taproot-v0", amountSats: 85_000, termsHash: TERMS_HASH, address: ADDRESS,
    roles: { buyer: { label: "Buyer", signed: true }, seller: { label: "Seller", signed: true }, arbitrator: { label: "Arbitrator", signed: true } },
    confirmations: 2, minConfirmations: 1, updatedAt: 1_760_000_000_000,
  };
  const view: EscrowView = {
    id: card.id, linkId: "group:grp_test", title: card.title, state, network: "signet", collateralType: "taproot-v0",
    amountSats: 85_000, sellerBondSats: 0, totalCollateralSats: 85_000, minConfirmations: 1, confirmations: 2,
    timelockBlocks: 0, termsHash: TERMS_HASH, recomputedAddress: ADDRESS, addressMismatch: false, myRole: "buyer",
    roles: {
      buyer: { peer: "peer_buyer", xonly: BUYER, payoutAddress: PAYOUT, contractSig: "aa".repeat(64) },
      seller: { peer: "peer_seller", xonly: SELLER, payoutAddress: PAYOUT, contractSig: "bb".repeat(64) },
      arbitrator: { peer: "peer_arb", xonly: ARBITRATOR, payoutAddress: PAYOUT, contractSig: "cc".repeat(64) },
    },
    verifiedUtxos: [], explorerUrls: [], rejectedFrames: 0, updatedAt: 1_760_000_000_000,
  };
  return { card, view };
}

describe("Send files, the escrow dialogs and Nostr publish clear a phone's safe areas", () => {
  it.each(["en", "ar"] as const)("Send files: its layer clears the safe areas, the keyboard's layer kept (%s)", (language) => {
    renderApp(<AttachmentSheet files={[new File(["hi"], "notes.txt", { type: "text/plain" })]} onPaste={() => false} onRemove={() => {}} onSend={() => {}} onCancel={() => {}} />, { language });
    const dialog = screen.getByTestId("attachment-sheet");
    expectSafeLayer(dialog);
    expect(dialog.parentElement).toHaveClass("keyboard-layer");
  });

  it("Escrow Fund: its layer clears the safe areas, and Copy takes a 44px tap on a phone", async () => {
    const { card, view } = escrow("joined");
    const { user, engine } = renderApp(<EscrowCard card={card} linkId="group:grp_test" />);
    engine.setState({ links: [linkView()], groups: [] });
    engine.on("escrowStatus", () => view);
    await user.click(await screen.findByTestId("escrow-action-fund"));
    const modal = screen.getByTestId("escrow-fund-modal");
    expectSafeLayer(modal);
    expect(modal.parentElement).toHaveClass("sm:pt-[max(1rem,env(safe-area-inset-top))]", "sm:pr-[max(1rem,env(safe-area-inset-right))]");
    expect(modal).not.toHaveClass("max-h-[90vh]");
    expect(within(modal).getByTestId("escrow-fund-copy")).toHaveClass("tap-target", "min-h-7");
  });

  it("Escrow Dispute: its layer clears the safe areas, and a statement's Remove takes a 44px tap on a phone", async () => {
    const { card, view } = escrow("funded_confirmed");
    const { user, engine } = renderApp(<EscrowCard card={card} linkId="group:grp_test" />, { language: "ar" });
    engine.on("escrowStatus", () => view);
    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");
    expectSafeLayer(modal);
    await user.type(within(modal).getByTestId("escrow-dispute-statement-input"), "Audit log v1");
    await user.click(within(modal).getByTestId("escrow-dispute-statement-add"));
    const staged = within(modal).getByTestId("escrow-dispute-staged-0");
    expect(within(staged).getByRole("button")).toHaveClass("tap-target");
  });

  it("Nostr publish: its layer clears the safe areas, and it is no taller than what that leaves", () => {
    fakeEngine.on("nostrDraft", async () => ({ draftId: "d1", subject: "npub1me", template: { kind: 1, created_at: 1, tags: [], content: "hi" }, notice: "", summary: "Post a note", relays: ["wss://relay.example"] }) as NostrDraft);
    const request: NostrDraftRequest = { subject: "npub1me", action: "note", content: "hi" };
    renderApp(<NostrPublishDialog request={request} onClose={() => {}} />);
    const dialog = screen.getByTestId("nostr-publish-dialog");
    expectSafeLayer(dialog);
    expect(dialog).not.toHaveClass("max-h-[90dvh]");
  });
});
