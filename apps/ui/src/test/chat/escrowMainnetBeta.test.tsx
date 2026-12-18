// covers: payments.escrow.card
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  derivePlsEscrowTaproot,
  escrowXonlyPubkeyFromSecret,
  type EscrowCard as EscrowCardModel,
} from "@ghostly/core";
import type { EscrowSummaryView, EscrowView } from "@ghostly/browser/engine/escrowOps";
import { ActiveEscrowBar } from "../../components/ActiveEscrowBar";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import { EscrowCard } from "../../components/EscrowCard";
import { loadEscrowCardLocale } from "../../components/escrowCard/i18n";
import { computeTextSha256Hex } from "../../components/escrowCard/verify";
import { ProtectedPaymentsSettings } from "../../components/settings/ProtectedPaymentsSettings";
import { SETTINGS_INDEX, searchSettings } from "../../lib/settingsSections";
import { LANGUAGE_OPTIONS } from "../../lib/settings";
import enSettings from "../../locales/en/settings.json";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

await Promise.all(LANGUAGE_OPTIONS.map((o) => loadEscrowCardLocale(o.value)));

const BUYER_SEC = new Uint8Array(32).fill(0x21);
const SELLER_SEC = new Uint8Array(32).fill(0x32);
const ARB_SEC = new Uint8Array(32).fill(0x43);

const BUYER_XONLY = escrowXonlyPubkeyFromSecret(BUYER_SEC);
const SELLER_XONLY = escrowXonlyPubkeyFromSecret(SELLER_SEC);
const ARB_XONLY = escrowXonlyPubkeyFromSecret(ARB_SEC);

const TERMS = "Mainnet Beta 2-of-3 Taproot deliverable";
const TERMS_HASH = computeTextSha256Hex(TERMS);

const MAINNET_DERIVED = derivePlsEscrowTaproot(
  {
    buyerXonly: BUYER_XONLY,
    sellerXonly: SELLER_XONLY,
    arbitratorXonly: ARB_XONLY,
    quorum: 1,
    termsHash: TERMS_HASH,
    amountSats: 85_000,
    sellerBondSats: 0,
    timelockBlocks: 0,
    collateralType: "taproot-v0",
    network: "bitcoin",
  },
  { allowMainnet: true },
);

function makeMainnetCard(overrides: Partial<EscrowCardModel> = {}): EscrowCardModel {
  return {
    kind: "escrow",
    id: "esc_mainnet_beta_01",
    title: "Mainnet Beta Milestone",
    state: "joined",
    network: "bitcoin",
    collateralType: "taproot-v0",
    amountSats: 85_000,
    termsHash: TERMS_HASH,
    address: MAINNET_DERIVED.address,
    roles: {
      buyer: { label: "Buyer", signed: true },
      seller: { label: "Seller", signed: true },
      arbitrator: { label: "Arbitrator", signed: true },
    },
    confirmations: 0,
    minConfirmations: 1,
    updatedAt: 1_710_000_500_000,
    ...overrides,
  };
}

function makeMainnetView(
  card: EscrowCardModel,
  overrides: Partial<EscrowView> = {},
): EscrowView {
  return {
    id: card.id,
    linkId: "group:grp_mainnet",
    title: card.title,
    state: card.state,
    network: "bitcoin",
    collateralType: card.collateralType ?? "taproot-v0",
    amountSats: card.amountSats,
    sellerBondSats: card.sellerBondSats ?? 0,
    totalCollateralSats: card.amountSats + (card.sellerBondSats ?? 0),
    termsHash: card.termsHash,
    recomputedAddress:
      card.state === "proposed" ? undefined : MAINNET_DERIVED.address,
    addressMismatch: false,
    myRole: "buyer",
    boundKeysCount: card.state === "proposed" ? 1 : 3,
    roleSlots: {
      buyer: { label: "Buyer", signed: true, bound: true, open: false, isMe: true },
      seller: {
        label: card.state === "proposed" ? "Open" : "Seller",
        signed: card.state !== "proposed",
        bound: card.state !== "proposed",
        open: card.state === "proposed",
        isMe: false,
      },
      arbitrator: {
        label: card.state === "proposed" ? "Open" : "Arbitrator",
        signed: card.state !== "proposed",
        bound: card.state !== "proposed",
        open: card.state === "proposed",
        isMe: false,
      },
    },
    confirmations: card.confirmations ?? 0,
    minConfirmations: card.minConfirmations ?? 1,
    timelockBlocks: card.timelockBlocks ?? 0,
    fundingTxid: card.fundingTxid,
    fundingVout: card.fundingVout,
    settlementTxid: card.settlementTxid,
    updatedAt: card.updatedAt ?? 1_710_000_500_000,
    roles: {
      buyer: { peer: "peer_buyer", xonly: BUYER_XONLY },
      seller: {
        peer: card.state === "proposed" ? "*" : "peer_seller",
        ...(card.state === "proposed" ? {} : { xonly: SELLER_XONLY }),
      },
      arbitrator: {
        peer: card.state === "proposed" ? "*" : "peer_arb",
        ...(card.state === "proposed" ? {} : { xonly: ARB_XONLY }),
      },
    },
    verifiedUtxos: [],
    explorerUrls: [],
    rejectedFrames: 0,
    canSweepFallbackPayout: false,
    ...overrides,
  };
}

afterEach(() => {
  fakeEngine.reset();
});

describe("Protected Payments Mainnet (Beta) Settings, Create Modal, Card, and Bar", () => {
  it("keeps Mainnet (Beta) off by default in Settings and requires the seed-backup confirmation checkbox before enabling", async () => {
    const { user, engine } = renderApp(<ProtectedPaymentsSettings />);

    engine.on("updateSettings", ({ settings }) => {
      engine.setState({
        settings: { escrowMainnetBeta: settings.escrowMainnetBeta },
      });
    });

    const toggle = screen.getByTestId("settings-escrow-mainnet-beta");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByTestId("settings-escrow-mainnet-beta-badge")).toBeNull();

    // Toggling ON opens the confirmation modal without mutating settings yet.
    await user.click(toggle);
    const dialog = screen.getByTestId("escrow-mainnet-beta-confirm-dialog");
    expect(dialog).toBeInTheDocument();
    expect(engine.callsTo("updateSettings")).toHaveLength(0);

    const confirmBtn = within(dialog).getByTestId("escrow-mainnet-beta-confirm");
    expect(confirmBtn).toBeDisabled();

    const ackCheckbox = within(dialog).getByTestId("escrow-mainnet-beta-ack");
    await user.click(ackCheckbox);
    expect(confirmBtn).not.toBeDisabled();

    await user.click(confirmBtn);
    await waitFor(() => {
      expect(engine.callsTo("updateSettings")).toEqual([
        { settings: { escrowMainnetBeta: true } },
      ]);
    });
    expect(screen.queryByTestId("escrow-mainnet-beta-confirm-dialog")).toBeNull();
    expect(screen.getByTestId("settings-escrow-mainnet-beta")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByTestId("settings-escrow-mainnet-beta-badge")).toHaveTextContent(
      "MAINNET BETA",
    );

    // Toggling OFF disables immediately without a modal.
    await user.click(screen.getByTestId("settings-escrow-mainnet-beta"));
    await waitFor(() => {
      expect(engine.callsTo("updateSettings")).toEqual([
        { settings: { escrowMainnetBeta: true } },
        { settings: { escrowMainnetBeta: false } },
      ]);
    });
    expect(screen.queryByTestId("settings-escrow-mainnet-beta-badge")).toBeNull();

    // Indexed in Settings search under Security & Privacy.
    expect(
      SETTINGS_INDEX.some(
        (entry) =>
          entry.section === "privacy" && entry.label === "settings.escrowMainnetBeta",
      ),
    ).toBe(true);
    const tEn = (key: string) => {
      const stripped = key.startsWith("settings.") ? key.slice("settings.".length) : key;
      return stripped
        .split(".")
        .reduce<unknown>((at, part) => (at as Record<string, unknown>)?.[part], enSettings) as string;
    };
    expect(
      searchSettings("mainnet", tEn, () => true).map((entry) => entry.label),
    ).toContain("settings.escrowMainnetBeta");
  });

  it("says a refused turn on (in its dialog) or turn off to a screen reader, as an alert", async () => {
    const { user, engine } = renderApp(<ProtectedPaymentsSettings />);
    engine.on("updateSettings", () => { throw new Error("Could not save the settings"); });

    await user.click(screen.getByTestId("settings-escrow-mainnet-beta"));
    const dialog = screen.getByTestId("escrow-mainnet-beta-confirm-dialog");
    await user.click(within(dialog).getByTestId("escrow-mainnet-beta-ack"));
    await user.click(within(dialog).getByTestId("escrow-mainnet-beta-confirm"));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Could not save the settings");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("escrow-mainnet-beta-confirm-dialog")).toBeNull());
    engine.setState({ settings: { escrowMainnetBeta: true } });
    await waitFor(() => expect(screen.getByTestId("settings-escrow-mainnet-beta")).toHaveAttribute("aria-checked", "true"));
    await user.click(screen.getByTestId("settings-escrow-mainnet-beta"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the settings");
  });

  it("hides Bitcoin (Mainnet Beta) in CreateEscrowModal when disabled, and requires explicit Mainnet confirmation checkbox when enabled", async () => {
    const onClose = vi.fn();
    const { user, engine } = renderApp(
      <CreateEscrowModal linkId="group:grp_mainnet" onClose={onClose} />,
    );

    // Default OFF: shows Settings hint, hides Bitcoin network chip.
    expect(screen.getByTestId("create-escrow-enable-mainnet-hint")).toBeInTheDocument();
    await user.click(screen.getByTestId("create-escrow-advanced-toggle"));
    expect(screen.queryByTestId("create-escrow-network-bitcoin")).toBeNull();

    // Enable Mainnet (Beta): default network remains on Testnet until user explicitly picks Bitcoin.
    engine.setState({
      settings: { escrowMainnetBeta: true },
    });
    await waitFor(() => {
      expect(screen.getByTestId("create-escrow-network-bitcoin")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("create-escrow-enable-mainnet-hint")).toBeNull();
    expect(screen.getByTestId("create-escrow-network-badge")).toHaveTextContent(
      /Testnet/i,
    );
    expect(screen.queryByTestId("create-escrow-mainnet-warning")).toBeNull();

    // Select Bitcoin (Mainnet Beta).
    await user.click(screen.getByTestId("create-escrow-network-bitcoin"));
    expect(screen.getByTestId("create-escrow-network-badge")).toHaveTextContent(
      "MAINNET BETA",
    );
    expect(screen.getByTestId("create-escrow-mainnet-warning")).toHaveTextContent(
      "MAINNET BETA - REAL BITCOIN",
    );
    expect(screen.getByLabelText("Amount (sats)")).toBeInTheDocument();

    // Fill terms and attempt submit without checking the Mainnet confirmation box -> blocked.
    await user.type(
      screen.getByTestId("create-escrow-terms"),
      "Deliver Mainnet Taproot integration",
    );
    await user.click(screen.getByTestId("create-escrow-submit"));
    expect(screen.getByTestId("create-escrow-error")).toHaveTextContent(/Mainnet/i);
    expect(engine.callsTo("escrowPropose")).toHaveLength(0);

    // Rejects Testnet tb1... custom payout address on a Mainnet contract.
    await user.click(screen.getByTestId("create-escrow-mainnet-confirm"));
    await user.type(
      screen.getByTestId("create-escrow-payout"),
      "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    );
    await user.click(screen.getByTestId("create-escrow-submit"));
    expect(screen.getByTestId("create-escrow-error")).toBeInTheDocument();
    expect(engine.callsTo("escrowPropose")).toHaveLength(0);

    // Clear invalid custom payout and submit valid Mainnet contract.
    await user.clear(screen.getByTestId("create-escrow-payout"));
    engine.on("escrowPropose", async () => ({}) as never);
    await user.click(screen.getByTestId("create-escrow-submit"));

    await waitFor(() => {
      expect(engine.callsTo("escrowPropose")).toHaveLength(1);
    });
    expect(engine.callsTo("escrowPropose")[0]).toMatchObject({
      linkId: "group:grp_mainnet",
      network: "bitcoin",
      amountSats: 21_000,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders MAINNET BETA badges, real sats labels, zero faucet links, opt-in notice when disabled, and non-bricking controls when already funded", async () => {
    // 1. Unfunded incoming Mainnet proposal while Mainnet (Beta) is OFF:
    //    shows friendly amber opt-in notice (not red address mismatch) and blocks join/fund.
    const incomingProposed = makeMainnetCard({
      state: "proposed",
      address: undefined,
      roles: {
        buyer: { label: "PeerBuyer", signed: true },
        seller: { label: "Open", signed: false },
        arbitrator: { label: "Open", signed: false },
      },
    });
    const proposedView = makeMainnetView(incomingProposed, {
      myRole: undefined,
    });

    const { user, engine, unmount } = renderApp(
      <>
        <ActiveEscrowBar linkId="group:grp_mainnet" />
        <EscrowCard card={incomingProposed} linkId="group:grp_mainnet" />
      </>,
    );
    engine.on("escrowStatus", async () => proposedView);
    engine.setState({
      settings: { escrowMainnetBeta: false },
      escrows: [proposedView as EscrowSummaryView],
    });

    await waitFor(() => {
      expect(screen.getByTestId("escrow-mainnet-disabled-notice")).toBeInTheDocument();
    });
    expect(screen.getByTestId("escrow-mainnet-beta-badge")).toHaveTextContent(
      "MAINNET BETA",
    );
    expect(screen.getByTestId("escrow-card-amount")).toHaveTextContent("85,000 sats");
    expect(screen.getByTestId("escrow-card-amount").textContent).not.toContain(
      "test sats",
    );
    expect(screen.queryByTestId("escrow-mismatch-banner")).toBeNull();
    expect(screen.queryByTestId("escrow-action-join-seller")).toBeNull();
    expect(screen.getByTestId("active-escrow-mainnet-badge")).toHaveTextContent(
      "MAINNET BETA",
    );
    expect(screen.getByTestId("active-escrow-meta").textContent).not.toContain(
      "test sats",
    );
    expect(screen.getByTestId("active-escrow-enable-mainnet")).toBeInTheDocument();
    expect(screen.getByTestId("active-escrow-bar")).not.toHaveAttribute(
      "data-blocked",
      "true",
    );
    unmount();

    // 2. Tampered incoming Mainnet card while Mainnet (Beta) is OFF:
    //    MUST still raise the red cryptographic mismatch banner, never the amber opt-in notice!
    const tamperedMainnet = makeMainnetCard({
      state: "joined",
      address: "bc1p" + "q".repeat(58),
    });
    const tamperedRender = renderApp(
      <EscrowCard
        card={tamperedMainnet}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARB_XONLY,
        }}
      />,
    );
    expect(screen.getByTestId("escrow-mismatch-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("escrow-mainnet-disabled-notice")).toBeNull();
    tamperedRender.unmount();

    // 3. Joined Mainnet contract with Mainnet (Beta) ON:
    //    verifies bc1p... lockbox, opens Fund modal with zero faucet link and Mainnet wallet CTA.
    fakeEngine.reset();
    const joinedCard = makeMainnetCard({ state: "joined" });
    const joinedView = makeMainnetView(joinedCard);
    const joinedRender = renderApp(
      <EscrowCard card={joinedCard} linkId="group:grp_mainnet" />,
    );
    joinedRender.engine.on("escrowStatus", async () => joinedView);
    joinedRender.engine.setState({
      settings: { escrowMainnetBeta: true },
      escrows: [joinedView as EscrowSummaryView],
    });

    await waitFor(() => {
      expect(screen.getByTestId("escrow-verified-address")).toHaveTextContent(
        MAINNET_DERIVED.address,
      );
    });
    expect(MAINNET_DERIVED.address.startsWith("bc1p")).toBe(true);
    await joinedRender.user.click(screen.getByTestId("escrow-action-fund"));
    const fundModal = screen.getByTestId("escrow-fund-modal");
    expect(within(fundModal).getByTestId("escrow-fund-amount")).toHaveTextContent(
      "85,000 sats",
    );
    expect(
      within(fundModal).getByTestId("escrow-fund-amount").textContent,
    ).not.toContain("test sats");
    expect(within(fundModal).getByTestId("escrow-fund-mainnet-hint")).toBeInTheDocument();
    expect(within(fundModal).queryByTestId("escrow-fund-faucet-hint")).toBeNull();
    expect(within(fundModal).queryByTestId("escrow-fund-faucet-link")).toBeNull();
    expect(within(fundModal).getByTestId("escrow-fund-wallet-btn")).toHaveTextContent(
      "Fund from Bitcoin Wallet",
    );
    joinedRender.unmount();

    // 4. Non-bricking invariant: already-funded Mainnet contract remains spendable/releasable
    //    even if the user later turns Mainnet (Beta) OFF in Settings!
    fakeEngine.reset();
    const fundedCard = makeMainnetCard({
      state: "funded_confirmed",
      confirmations: 2,
      fundingTxid: "a".repeat(64),
      fundingVout: 0,
    });
    const fundedView = makeMainnetView(fundedCard, {
      state: "funded_confirmed",
      confirmations: 2,
      fundingTxid: "a".repeat(64),
      fundingVout: 0,
    });
    const fundedRender = renderApp(
      <>
        <ActiveEscrowBar linkId="group:grp_mainnet" />
        <EscrowCard card={fundedCard} linkId="group:grp_mainnet" />
      </>,
    );
    fundedRender.engine.on("escrowStatus", async () => fundedView);
    fundedRender.engine.setState({
      settings: { escrowMainnetBeta: false },
      escrows: [fundedView as EscrowSummaryView],
    });

    await waitFor(() => {
      expect(screen.getByTestId("escrow-action-release")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("escrow-mainnet-disabled-notice")).toBeNull();
    expect(screen.queryByTestId("escrow-mismatch-banner")).toBeNull();
    expect(screen.getByTestId("active-escrow-cta-release")).toBeInTheDocument();
    expect(user).toBeDefined();
  });

  it("asks for nothing on a cancelled Mainnet contract while Mainnet (Beta) is off: nobody can join or fund it any more", async () => {
    const cancelledCard = makeMainnetCard({
      state: "cancelled",
      address: undefined,
      roles: {
        buyer: { label: "PeerBuyer", signed: true },
        seller: { label: "Open", signed: false },
        arbitrator: { label: "Open", signed: false },
      },
    });
    const cancelledView = makeMainnetView(makeMainnetCard({ ...cancelledCard, state: "proposed" }), {
      state: "cancelled",
      myRole: undefined,
    });
    const { engine } = renderApp(
      <>
        <ActiveEscrowBar linkId="group:grp_mainnet" />
        <EscrowCard card={cancelledCard} linkId="group:grp_mainnet" />
      </>,
    );
    engine.on("escrowStatus", async () => cancelledView);
    engine.setState({
      settings: { escrowMainnetBeta: false },
      escrows: [cancelledView as EscrowSummaryView],
    });

    await waitFor(() => {
      expect(screen.getByTestId("active-escrow-bar")).toHaveAttribute("data-state", "cancelled");
    });
    expect(screen.queryByTestId("escrow-mainnet-disabled-notice")).toBeNull();
    expect(screen.queryByTestId("active-escrow-enable-mainnet")).toBeNull();
    expect(screen.queryByTestId("escrow-mismatch-banner")).toBeNull();
    expect(screen.getByTestId("active-escrow-bar")).not.toHaveAttribute("data-blocked", "true");
    expect(screen.getByTestId("escrow-card-state")).toHaveAttribute("data-state", "cancelled");
  });

  it("still asks for Mainnet (Beta) on a joined Mainnet contract while it is off, and offers no Fund", async () => {
    const joinedCard = makeMainnetCard({ state: "joined" });
    const joinedView = makeMainnetView(joinedCard);
    const { engine } = renderApp(
      <>
        <ActiveEscrowBar linkId="group:grp_mainnet" />
        <EscrowCard card={joinedCard} linkId="group:grp_mainnet" />
      </>,
    );
    engine.on("escrowStatus", async () => joinedView);
    engine.setState({
      settings: { escrowMainnetBeta: false },
      escrows: [joinedView as EscrowSummaryView],
    });

    await waitFor(() => {
      expect(screen.getByTestId("escrow-mainnet-disabled-notice")).toBeInTheDocument();
    });
    expect(screen.getByTestId("active-escrow-enable-mainnet")).toBeInTheDocument();
    expect(screen.queryByTestId("escrow-action-fund")).toBeNull();
    expect(screen.queryByTestId("active-escrow-cta-fund")).toBeNull();
  });
});
