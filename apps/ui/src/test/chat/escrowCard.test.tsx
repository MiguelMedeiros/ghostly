// covers: payments.escrow.card
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PlsEscrowError,
  buildSignedEscrowPsbtMetadata,
  derivePlsEscrowTaproot,
  escrowXonlyPubkeyFromSecret,
  readStatusCard,
  statusCardText,
  type EscrowCard as EscrowCardModel,
  type EscrowCosignFrame,
  type EscrowDisputeFrame,
} from "@ghostly/core";
import type {
  EscrowActionResult,
  EscrowSummaryView,
  EscrowView,
} from "@ghostly/browser/engine/escrowOps";
import { escrowExplorerTxUrl } from "@ghostly/browser/engine/escrowEsplora";
import { ActiveEscrowBar } from "../../components/ActiveEscrowBar";
import { ChatRow, type ChatRowProps } from "../../components/ChatRow";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import { pickFeaturedEscrow, summaryToEscrowCard } from "../../components/escrowCard/activeBarModel";
import { EscrowCard } from "../../components/EscrowCard";
import {
  escrowCardTranslatorFor,
  loadEscrowCardLocale,
  loadedEscrowCardLocale,
  type EscrowCardDict,
} from "../../components/escrowCard/i18n";
import {
  MAX_ESCROW_EVIDENCE_BYTES,
  computeTextSha256Hex,
  evaluateEscrowCardSecurity,
  formatEscrowSats,
  inspectActiveProposal,
  safeHttpsUrl,
  selectActionableProposal,
} from "../../components/escrowCard/verify";
import { MessageBubble } from "../../components/MessageBubble";
import { previewText } from "../../lib/chatList";
import { LANGUAGE_OPTIONS, type Language } from "../../lib/settings";
import { getUnreadCount, markSessionAsRead, saveSession } from "../../lib/storage";
import {
  cardLabel,
  cardLine,
  isHiddenPlsEscrowProtocolMessage,
  isPurePlsEscrowEnvelope,
  plsEscrowPreviewLine,
  showsCard,
} from "../../lib/statusCards";
import { englishT, translateWith } from "../../locales/translate";
import { linkView } from "../fakeEngine";
import { LOCALES } from "../i18n/locales";
import { renderApp } from "../render";

// Every language's card strings, loaded the way the bar and the create dialog load the app language's with their
// chunk: these tests render the card, and check its strings, in each.
await Promise.all(LANGUAGE_OPTIONS.map((o) => loadEscrowCardLocale(o.value)));
const ESCROW_CARD_LOCALES = Object.fromEntries(
  LANGUAGE_OPTIONS.map((o) => [o.value, loadedEscrowCardLocale(o.value)]),
) as Record<Language, EscrowCardDict>;

const BUYER_SK = new Uint8Array(32).fill(0x11);
const SELLER_SK = new Uint8Array(32).fill(0x22);
const ARBITRATOR_SK = new Uint8Array(32).fill(0x33);
const ATTACKER_SK = new Uint8Array(32).fill(0x44);

const BUYER_XONLY = escrowXonlyPubkeyFromSecret(BUYER_SK);
const SELLER_XONLY = escrowXonlyPubkeyFromSecret(SELLER_SK);
const ARBITRATOR_XONLY = escrowXonlyPubkeyFromSecret(ARBITRATOR_SK);
const ATTACKER_XONLY = escrowXonlyPubkeyFromSecret(ATTACKER_SK);

const TERMS_HASH = "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e";
const BUYER_PAYOUT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const SELLER_PAYOUT = "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c";

const DERIVED_SIGNET = derivePlsEscrowTaproot({
  buyerXonly: BUYER_XONLY,
  sellerXonly: SELLER_XONLY,
  arbitratorXonly: ARBITRATOR_XONLY,
  quorum: 1,
  termsHash: TERMS_HASH,
  amountSats: 85_000,
  sellerBondSats: 0,
  timelockBlocks: 0,
  collateralType: "taproot-v0",
  network: "signet",
});

const SPOOFED_SIGNET_TAPROOT = derivePlsEscrowTaproot({
  buyerXonly: BUYER_XONLY,
  sellerXonly: ATTACKER_XONLY,
  arbitratorXonly: ARBITRATOR_XONLY,
  quorum: 1,
  termsHash: TERMS_HASH,
  amountSats: 85_000,
  sellerBondSats: 0,
  timelockBlocks: 0,
  collateralType: "taproot-v0",
  network: "signet",
}).address;

function makeCard(
  overrides: Partial<EscrowCardModel> = {},
): EscrowCardModel {
  return {
    kind: "escrow",
    id: "esc_unit01abcdef",
    title: "Landing page copy and SVG illustrations",
    state: "joined",
    network: "signet",
    collateralType: "taproot-v0",
    amountSats: 85_000,
    termsHash: TERMS_HASH,
    address: DERIVED_SIGNET.address,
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

function makeView(
  card: EscrowCardModel,
  overrides: Partial<EscrowView> = {},
): EscrowView {
  return {
    id: card.id,
    linkId: "group:grp_test",
    title: card.title,
    state: card.state,
    network: card.network,
    collateralType: card.collateralType,
    amountSats: card.amountSats,
    sellerBondSats: card.sellerBondSats ?? 0,
    totalCollateralSats: card.amountSats + (card.sellerBondSats ?? 0),
    minConfirmations: card.minConfirmations ?? 1,
    confirmations: card.confirmations ?? 0,
    timelockBlocks: card.timelockBlocks ?? 0,
    termsHash: card.termsHash,
    recomputedAddress: DERIVED_SIGNET.address,
    addressMismatch: false,
    myRole: "buyer",
    roles: {
      buyer: {
        peer: "peer_buyer",
        xonly: BUYER_XONLY,
        payoutAddress: BUYER_PAYOUT,
        contractSig: "aa".repeat(64),
      },
      seller: {
        peer: "peer_seller",
        xonly: SELLER_XONLY,
        payoutAddress: SELLER_PAYOUT,
        contractSig: "bb".repeat(64),
      },
      arbitrator: {
        peer: "peer_arb",
        xonly: ARBITRATOR_XONLY,
        payoutAddress: BUYER_PAYOUT,
        contractSig: "cc".repeat(64),
      },
    },
    verifiedUtxos: [],
    explorerUrls: [],
    rejectedFrames: 0,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

function flattenDict(obj: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenDict(v, path).forEach((iv, ik) => out.set(ik, iv));
    } else {
      out.set(path, v);
    }
  }
  return out;
}

describe("EscrowCard status helpers and zero-spam MessageBubble filtering", () => {
  it("recognizes kind=escrow in showsCard, cardLine, and cardLabel, hides WISP 208 protocol frames from MessageBubble, and keeps human prose visible", async () => {
    const parsed = readStatusCard(makeCard({ address: undefined, state: "proposed" }));
    expect(parsed?.kind).toBe("escrow");
    expect(showsCard(parsed)).toBe(true);
    expect(cardLine(parsed as EscrowCardModel)).toBe(
      "🔒 Landing page copy and SVG illustrations",
    );
    expect(cardLabel(englishT, parsed as EscrowCardModel)).toMatch(/Landing page copy and SVG illustrations\u2069? · 85,000 sats$/);

    // 1. Pure `card.kind === "escrow"` row (matching `statusCardText`) renders nothing in scrolling timeline when ingested in `state.escrows`
    const cardMsg = {
      id: "m_esc_1",
      sender: "me" as const,
      text: statusCardText(parsed!),
      timestamp: 1_760_000_000_000,
      delivery: "sent" as const,
      card: parsed,
    };
    expect(isHiddenPlsEscrowProtocolMessage(cardMsg, new Set(["esc_unit01abcdef"]))).toBe(true);
    const cardBubble = renderApp(
      <MessageBubble linkId="link-1" peerPubKey="peer_seller" message={cardMsg} />,
    );
    cardBubble.engine.setState({
      escrows: [makeView(parsed as EscrowCardModel, { id: "esc_unit01abcdef", linkId: "link-1" })],
    });
    await waitFor(() =>
      expect(screen.queryByTestId("message-text")).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("escrow-card")).not.toBeInTheDocument();
    cardBubble.unmount();

    // 1b. Attaching `card: { kind: "escrow" }` onto arbitrary human prose NEVER hides the human prose!
    const proseWithEscrowCard = {
      id: "m_esc_prose",
      sender: "peer" as const,
      text: "Please review these custom delivery notes before joining.",
      timestamp: 1_760_000_000_500,
      card: parsed,
    };
    expect(
      isHiddenPlsEscrowProtocolMessage(proseWithEscrowCard, new Set(["esc_unit01abcdef"])),
    ).toBe(false);
    const proseBubble = renderApp(
      <MessageBubble linkId="link-1" peerPubKey="peer_seller" message={proseWithEscrowCard} />,
    );
    proseBubble.engine.setState({
      escrows: [makeView(parsed as EscrowCardModel, { id: "esc_unit01abcdef", linkId: "link-1" })],
    });
    expect(await screen.findByTestId("message-text")).toHaveTextContent(
      "Please review these custom delivery notes before joining.",
    );
    proseBubble.unmount();

    // 2. Valid `pls-escrow` and `pls-escrow-card` transport frames hide ONLY when accepted (`escrowProtocol: true`)
    const validCancelWire = JSON.stringify({
      t: "escrow",
      v: 1,
      op: "escrow.cancel",
      id: "esc_unit01abcdef",
      ts: 1_760_000_001_000,
      by: "buyer",
    });
    const rawFrameMsg = {
      id: "m_esc_frame",
      sender: "peer" as const,
      text: `🚫 Cancelled Taproot escrow esc_unit01abcdef\n\`\`\`pls-escrow\n${validCancelWire}\n\`\`\``,
      timestamp: 1_760_000_001_000,
      escrowProtocol: true,
    };
    const cliCardMsg = {
      id: "m_esc_cli_card",
      sender: "peer" as const,
      text: `[escrow esc_unit01abcdef] Landing page copy\nstate: proposed\nrole: buyer\n\`\`\`pls-escrow-card\n${JSON.stringify(parsed)}\n\`\`\``,
      timestamp: 1_760_000_002_000,
      escrowProtocol: true,
    };
    expect(isHiddenPlsEscrowProtocolMessage(rawFrameMsg)).toBe(true);
    // No client writes a `[escrow …]` head with field lines: that text is the sender's own, so it shows.
    expect(isHiddenPlsEscrowProtocolMessage(cliCardMsg)).toBe(false);
    // Unsigned / rejected frame (`escrowProtocol: false` or omitted) naming a LIVE escrow ID stays VISIBLE!
    const rejectedLiveCancel = {
      id: "m_esc_rejected_live",
      sender: "peer" as const,
      text: rawFrameMsg.text,
      timestamp: 1_760_000_001_200,
      escrowProtocol: false,
    };
    expect(
      isHiddenPlsEscrowProtocolMessage(rejectedLiveCancel, new Set(["esc_unit01abcdef"])),
    ).toBe(false);

    const frameBubble = renderApp(
      <MessageBubble linkId="group:grp_1" message={rawFrameMsg} />,
    );
    frameBubble.engine.setState({
      escrows: [makeView(parsed as EscrowCardModel, { id: "esc_unit01abcdef", linkId: "group:grp_1" })],
    });
    await waitFor(() =>
      expect(screen.queryByTestId("message-text")).not.toBeInTheDocument(),
    );
    frameBubble.unmount();

    const rejectedBubble = renderApp(
      <MessageBubble linkId="group:grp_1" message={rejectedLiveCancel} />,
    );
    rejectedBubble.engine.setState({
      escrows: [makeView(parsed as EscrowCardModel, { id: "esc_unit01abcdef", linkId: "group:grp_1" })],
    });
    expect(await screen.findByTestId("message-text")).toHaveTextContent(
      "Cancelled Taproot escrow esc_unit01abcdef",
    );
    rejectedBubble.unmount();

    // 2b. Un-ingested / unknown escrow ID stays VISIBLE in timeline so rejected frames never vanish silently!
    const unknownWire = JSON.stringify({
      t: "escrow",
      v: 1,
      op: "escrow.cancel",
      id: "esc_unknown999999",
      ts: 1_760_000_001_500,
      by: "buyer",
    });
    const uningestedMsg = {
      id: "m_esc_uningested",
      sender: "peer" as const,
      text: `⚠️ Send payment now esc_unknown999999\n\`\`\`pls-escrow\n${unknownWire}\n\`\`\``,
      timestamp: 1_760_000_001_500,
    };
    const uningestedBubble = renderApp(
      <MessageBubble linkId="group:grp_1" message={uningestedMsg} />,
    );
    uningestedBubble.engine.setState({
      escrows: [makeView(parsed as EscrowCardModel, { id: "esc_unit01abcdef", linkId: "group:grp_1" })],
    });
    expect(await screen.findByTestId("message-text")).toHaveTextContent(
      "Send payment now esc_unknown999999",
    );
    uningestedBubble.unmount();

    // 3. Human prose explaining a `pls-escrow` snippet in documentation stays visible!
    const humanDocMsg = {
      id: "m_human_doc",
      sender: "peer" as const,
      text: 'Here is an example of how WISP 208 frames look on the wire:\n```pls-escrow\n{"t":"escrow","v":1,"op":"escrow.join","id":"esc_unit01abcdef"}\n```\nLet me know if that makes sense!',
      timestamp: 1_760_000_003_000,
    };
    expect(isHiddenPlsEscrowProtocolMessage(humanDocMsg)).toBe(false);
    const docBubble = renderApp(
      <MessageBubble linkId="group:grp_1" message={humanDocMsg} />,
    );
    expect(await screen.findByTestId("message-text")).toHaveTextContent(
      "Here is an example of how WISP 208 frames look on the wire:",
    );
    docBubble.unmount();
  });

  it("renders all 8 escrow states with expected status badges and settlement txid", () => {
    const states = [
      ["proposed", "Awaiting Join"],
      ["joined", "Ready to Fund"],
      ["funded_mempool", "In Mempool"],
      ["funded_confirmed", "Funded"],
      ["settling", "Co-signing"],
      ["disputed", "Disputed"],
      ["settled", "Settled"],
      ["cancelled", "Cancelled"],
    ] as const;

    for (const [st, word] of states) {
      const card = makeCard({
        state: st,
        address: st === "proposed" ? undefined : DERIVED_SIGNET.address,
        ...(st === "settled" && { settlementTxid: "ab".repeat(32) }),
      });
      const view = renderApp(
        <EscrowCard
          card={card}
          roleKeys={
            st === "proposed"
              ? { buyerXonly: BUYER_XONLY }
              : {
                  buyerXonly: BUYER_XONLY,
                  sellerXonly: SELLER_XONLY,
                  arbitratorXonly: ARBITRATOR_XONLY,
                }
          }
          myRoleOverride="buyer"
        />,
      );
      expect(screen.getByTestId("escrow-card-state")).toHaveTextContent(word);
      if (st === "settled") {
        expect(screen.getByTestId("escrow-settlement-txid")).toHaveTextContent(
          "ab".repeat(32),
        );
      }
      view.unmount();
    }
  });
});

describe("a Protected Payment card's screen-reader label", () => {
  const label = (language: Language, amountSats: number) =>
    cardLabel(translateWith(LOCALES[language], language), makeCard({ amountSats }));
  const sats = (language: Language, count: number) => translateWith(LOCALES[language], language)("wallet.sats.mainnet", { count });

  it("groups the amount as the reader's language does, as the card shows it, never the English way", () => {
    // "85,000" in French, Portuguese, Spanish or Italian reads as 85 point zero zero zero.
    expect(label("pt", 85_000)).toMatch(/ · 85\.000 sats$/);
    expect(label("es", 85_000)).toMatch(/ · 85\.000 sats$/);
    expect(label("it", 85_000)).toMatch(/ · 85\.000 sats$/);
    expect(label("fr", 85_000)).toMatch(/ · 85[\s\u202f]000 sats$/);
    for (const language of ["fr", "pt", "es", "it"] as const) {
      expect(label(language, 1_234_567)).not.toContain("1,234,567");
      expect(label(language, 85_000)).toContain(` · ${formatEscrowSats(85_000, language)} ${sats(language, 85_000)}`);
    }
    expect(label("en", 85_000)).toMatch(/ · 85,000 sats$/);
  });

  it("says the word for the count in the reader's language: one sat, many sats", () => {
    expect(label("en", 1)).toMatch(/ · 1 sat$/);
    expect(label("en", 2)).toMatch(/ · 2 sats$/);
    for (const language of LANGUAGE_OPTIONS.map((o) => o.value)) {
      expect(label(language, 1)).toMatch(new RegExp(` · 1 ${sats(language, 1)}$`));
      expect(label(language, 1_000)).toContain(` ${sats(language, 1_000)}`);
    }
    expect(sats("pt", 1)).toBe("sat");
  });
});

describe("Hard cryptographic Taproot address verification shield", () => {
  it("blocks funding and all signing controls when card.address mismatches recomputedAddress", () => {
    const spoofedCard = makeCard({
      state: "joined",
      address: SPOOFED_SIGNET_TAPROOT,
    });

    renderApp(
      <EscrowCard
        card={spoofedCard}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
        }}
        myRoleOverride="buyer"
      />,
    );

    const banner = screen.getByTestId("escrow-mismatch-banner");
    expect(banner).toBeVisible();
    expect(banner).toHaveTextContent(
      "Taproot address mismatch - funding and signing blocked",
    );
    expect(screen.getByTestId("escrow-card")).toHaveAttribute("data-blocked", "true");
    expect(screen.queryByTestId("escrow-verified-shield")).not.toBeInTheDocument();
    expect(screen.queryByTestId("escrow-actions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("escrow-action-fund")).not.toBeInTheDocument();
  });

  it("blocks release, refund, and arbitration when Mainnet bc1 address or addressMismatch is present", () => {
    const mainnetEval = evaluateEscrowCardSecurity({
      card: makeCard({
        state: "funded_confirmed",
        address: "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",
      }),
      roleKeys: {
        buyerXonly: BUYER_XONLY,
        sellerXonly: SELLER_XONLY,
        arbitratorXonly: ARBITRATOR_XONLY,
      },
    });
    expect(mainnetEval.blocked).toBe(true);
    expect(mainnetEval.code).toBe("mainnet_disabled");

    const { unmount } = renderApp(
      <EscrowCard
        card={makeCard({
          state: "funded_confirmed",
          address: "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",
        })}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
        }}
        myRoleOverride="buyer"
      />,
    );
    expect(screen.getByTestId("escrow-mismatch-banner")).toHaveAttribute(
      "data-error-code",
      "mainnet_disabled",
    );
    expect(screen.queryByTestId("escrow-action-release")).not.toBeInTheDocument();
    expect(screen.queryByTestId("escrow-action-dispute")).not.toBeInTheDocument();
    unmount();

    renderApp(
      <EscrowCard
        card={{ ...makeCard({ state: "disputed" }), addressMismatch: true }}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
        }}
        myRoleOverride="arbitrator"
      />,
    );
    expect(screen.getByTestId("escrow-mismatch-banner")).toBeVisible();
    expect(screen.queryByTestId("escrow-action-award-seller")).not.toBeInTheDocument();
    expect(screen.queryByTestId("escrow-action-award-buyer")).not.toBeInTheDocument();
  });

  it("blocks premature Taproot address published while still in proposed state", () => {
    renderApp(
      <EscrowCard
        card={makeCard({ state: "proposed", address: DERIVED_SIGNET.address })}
        roleKeys={{ buyerXonly: BUYER_XONLY }}
      />,
    );
    expect(screen.getByTestId("escrow-mismatch-banner")).toBeVisible();
    expect(screen.queryByTestId("escrow-action-join-seller")).not.toBeInTheDocument();
  });
});

describe("Role-aware interactive actions, QR funding sheet, WISP 406 confirmation, and 1-of-2 co-signing", () => {
  it("lets unbound group participant join as Seller in 1 click (omitting payoutAddress) and validates optional custom payout address", async () => {
    const proposedCard = makeCard({
      state: "proposed",
      address: undefined,
      roles: {
        buyer: { label: "Buyer", signed: false },
        seller: { label: "Open", signed: false },
        arbitrator: { label: "Open", signed: false },
      },
    });
    const initialView = makeView(proposedCard, {
      state: "proposed",
      myRole: undefined,
      recomputedAddress: undefined,
      roles: {
        buyer: { peer: "peer_buyer", xonly: BUYER_XONLY },
        seller: { peer: "open:seller" },
        arbitrator: { peer: "open:arbitrator" },
      },
    });

    const joinCalls: unknown[] = [];
    const first = renderApp(
      <EscrowCard card={proposedCard} linkId="group:grp_test" />,
    );
    first.engine.on("escrowStatus", () => initialView);
    first.engine.on("escrowJoin", (params) => {
      joinCalls.push(params);
      return {
        escrow: makeView(proposedCard, { myRole: "seller" }),
        messageId: "m_join_1",
      };
    });

    // 1. Default 1-click Join as Seller immediately invokes escrowJoin without opening a modal
    const joinBtn = await screen.findByTestId("escrow-action-join-seller");
    await first.user.click(joinBtn);
    await waitFor(() => expect(joinCalls).toHaveLength(1));
    expect(joinCalls[0]).toEqual({
      id: proposedCard.id,
      linkId: "group:grp_test",
      role: "seller",
    });
    first.unmount();

    // 2. Optional collapsible custom payout disclosure rejects Mainnet `bc1...` and accepts `tb1p...`
    const customJoinCalls: unknown[] = [];
    const second = renderApp(
      <EscrowCard card={proposedCard} linkId="group:grp_test" />,
    );
    second.engine.on("escrowStatus", () => initialView);
    second.engine.on("escrowJoin", (params) => {
      customJoinCalls.push(params);
      return {
        escrow: makeView(proposedCard, { myRole: "seller" }),
        messageId: "m_join_2",
      };
    });

    await second.user.click(await screen.findByTestId("escrow-custom-payout-toggle"));
    const payoutInput = screen.getByTestId("escrow-join-payout");
    await second.user.type(payoutInput, "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    await second.user.click(screen.getByTestId("escrow-action-join-seller"));
    expect(screen.getByTestId("escrow-join-error")).toBeVisible();
    expect(customJoinCalls).toHaveLength(0);

    await second.user.clear(payoutInput);
    await second.user.type(payoutInput, SELLER_PAYOUT);
    await second.user.click(screen.getByTestId("escrow-action-join-seller"));

    await waitFor(() => expect(customJoinCalls).toHaveLength(1));
    expect(customJoinCalls[0]).toMatchObject({
      id: proposedCard.id,
      linkId: "group:grp_test",
      role: "seller",
      payoutAddress: SELLER_PAYOUT,
    });
    second.unmount();
  });

  it("opens verified Signet QR funding sheet and enforces WISP 406 human confirmation before broadcasting", async () => {
    const joinedCard = makeCard({ state: "joined" });
    const joinedView = makeView(joinedCard, { state: "joined", myRole: "buyer" });
    const fundCalls: unknown[] = [];

    const { user, engine } = renderApp(
      <EscrowCard card={joinedCard} linkId="group:grp_test" />,
    );
    engine.setState({ links: [linkView()], groups: [] });
    engine.on("escrowStatus", () => joinedView);
    engine.on("escrowFund", (params) => {
      fundCalls.push(params);
      if (!params.confirmedOwner) {
        return {
          status: "approval_required",
          escrow: joinedView,
          preview: {
            escrowId: joinedCard.id,
            action: "fund",
            network: "signet",
            amountSats: 85_000,
            feeSats: 210,
            outputs: [{ address: DERIVED_SIGNET.address, sats: 85_000 }],
          },
        } satisfies EscrowActionResult;
      }
      return {
        status: "completed",
        escrow: makeView(joinedCard, { state: "funded_mempool", confirmations: 0 }),
        txid: "11".repeat(32),
      } satisfies EscrowActionResult;
    });

    const fundBtn = await screen.findByTestId("escrow-action-fund");
    await user.click(fundBtn);

    const modal = screen.getByTestId("escrow-fund-modal");
    expect(within(modal).getByTestId("escrow-fund-qr").querySelector("svg")).not.toBeNull();
    expect(within(modal).getByTestId("escrow-fund-address")).toHaveTextContent(
      DERIVED_SIGNET.address,
    );
    expect(within(modal).getByTestId("escrow-fund-amount")).toHaveTextContent(
      "85,000 test sats",
    );
    expect(within(modal).getByTestId("escrow-fund-faucet-hint")).toHaveTextContent(
      "Signet",
    );

    await user.click(within(modal).getByTestId("escrow-fund-wallet-btn"));
    expect(await within(modal).findByTestId("escrow-wisp406-confirm")).toBeVisible();
    expect(within(modal).getByTestId("escrow-fund-preview-fee")).toHaveTextContent(
      "210 sats",
    );

    await user.click(within(modal).getByTestId("escrow-wisp406-approve"));
    await waitFor(() => expect(fundCalls).toHaveLength(2));
    expect(fundCalls[1]).toMatchObject({
      id: joinedCard.id,
      confirmedOwner: true,
    });
  });

  it("confirms a deposit up to the fee its preview showed, and shows the new fee to confirm again when the wallet now asks more", async () => {
    const joinedCard = makeCard({ state: "joined" });
    const joinedView = makeView(joinedCard, { state: "joined", myRole: "buyer" });
    const fundCalls: { confirmedOwner?: boolean; maxFeeSats?: number }[] = [];
    // What the wallet asks at each preparation: 210 for the preview, 260 at the first confirm, 250 at the second.
    const fees = [210, 260, 250];

    const { user, engine } = renderApp(<EscrowCard card={joinedCard} linkId="group:grp_test" />);
    engine.setState({ links: [linkView()], groups: [] });
    engine.on("escrowStatus", () => joinedView);
    engine.on("escrowFund", (params) => {
      fundCalls.push(params);
      const feeSats = fees.shift()!;
      if (!params.confirmedOwner || (params.maxFeeSats !== undefined && feeSats > params.maxFeeSats)) {
        return {
          status: "approval_required",
          escrow: joinedView,
          preview: {
            escrowId: joinedCard.id,
            action: "fund",
            network: "signet",
            amountSats: 85_000,
            feeSats,
            outputs: [{ address: DERIVED_SIGNET.address, sats: 85_000 }],
          },
        } satisfies EscrowActionResult;
      }
      return {
        status: "completed",
        escrow: makeView(joinedCard, { state: "funded_mempool", confirmations: 0 }),
        txid: "11".repeat(32),
      } satisfies EscrowActionResult;
    });

    await user.click(await screen.findByTestId("escrow-action-fund"));
    const modal = screen.getByTestId("escrow-fund-modal");
    await user.click(within(modal).getByTestId("escrow-fund-wallet-btn"));
    expect(await within(modal).findByTestId("escrow-fund-preview-fee")).toHaveTextContent("210 sats");

    // The confirm names the fee shown; the wallet asks more now, so the sheet shows that fee and asks again.
    await user.click(within(modal).getByTestId("escrow-wisp406-approve"));
    await waitFor(() => expect(within(modal).getByTestId("escrow-fund-preview-fee")).toHaveTextContent("260 sats"));
    expect(fundCalls[1]).toMatchObject({ confirmedOwner: true, maxFeeSats: 210 });
    expect(screen.getByTestId("escrow-fund-modal")).toBeVisible();

    // Confirmed at 260, a deposit priced at 250 goes out.
    await user.click(within(modal).getByTestId("escrow-wisp406-approve"));
    await waitFor(() => expect(screen.queryByTestId("escrow-fund-modal")).toBeNull());
    expect(fundCalls).toHaveLength(3);
    expect(fundCalls[2]).toMatchObject({ confirmedOwner: true, maxFeeSats: 260 });
    // The first ask carries no cap: nothing was shown yet.
    expect(fundCalls[0]).not.toHaveProperty("maxFeeSats");
  });

  it.each(LANGUAGE_OPTIONS.map((o) => o.value))(
    "%s: the fund button and the funding sheet of a Mutinynet escrow name Mutinynet, never Signet",
    async (lang) => {
      const mutinynet = derivePlsEscrowTaproot({
        buyerXonly: BUYER_XONLY,
        sellerXonly: SELLER_XONLY,
        arbitratorXonly: ARBITRATOR_XONLY,
        quorum: 1,
        termsHash: TERMS_HASH,
        amountSats: 85_000,
        sellerBondSats: 0,
        timelockBlocks: 0,
        collateralType: "taproot-v0",
        network: "mutinynet",
      });
      const card = makeCard({ state: "joined", network: "mutinynet", address: mutinynet.address });
      const { user, engine } = renderApp(<EscrowCard card={card} linkId="group:grp_test" />, {
        language: lang,
      });
      engine.setState({ links: [linkView()], groups: [] });
      engine.on("escrowStatus", () =>
        makeView(card, { state: "joined", myRole: "buyer", recomputedAddress: mutinynet.address }),
      );
      const network = ESCROW_CARD_LOCALES[lang].network.mutinynet;

      const fundBtn = await screen.findByTestId("escrow-action-fund");
      expect(fundBtn).toHaveTextContent(network);
      expect(fundBtn.textContent).not.toMatch(/Signet/);

      await user.click(fundBtn);
      const modal = screen.getByTestId("escrow-fund-modal");
      expect(within(modal).getByRole("heading", { level: 2 })).toHaveTextContent(network);
      expect(within(modal).getByTestId("escrow-fund-faucet-hint")).toHaveTextContent(network);
      expect(modal.textContent).not.toMatch(/Signet/);
    },
  );

  it("displays pending 1-of-2 co-sign output breakdown to Seller and co-signs cooperative release", async () => {
    const utxo = {
      txid: "aa".repeat(32),
      vout: 0,
      sats: 85_000,
      confirmations: 2,
      scriptPubKeyHex: DERIVED_SIGNET.scriptPubKeyHex,
    };
    const outputs = [{ address: SELLER_PAYOUT, sats: 84_800 }];
    const psbtsMetadata = buildSignedEscrowPsbtMetadata({
      derived: DERIVED_SIGNET,
      secretKey: BUYER_SK,
      utxos: [utxo],
      outputs,
    });
    const proposal: EscrowCosignFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: "esc_unit01abcdef",
      ts: 1_760_000_010_000,
      proposalId: "sp_release01ab",
      intent: "release",
      maxFeePercent: 10,
      outputs,
      feeSats: 200,
      psbtsMetadata,
    };

    const releaseCalls: unknown[] = [];
    const settlingCard = makeCard({ state: "settling" });
    const sellerView = makeView(settlingCard, {
      state: "settling",
      myRole: "seller",
      activeProposal: proposal,
      verifiedUtxos: [utxo],
    });

    const { user, engine } = renderApp(
      <EscrowCard card={settlingCard} linkId="group:grp_test" />,
    );
    engine.on("escrowStatus", () => sellerView);
    engine.on("escrowRelease", (params) => {
      releaseCalls.push(params);
      return {
        status: "completed",
        escrow: makeView(settlingCard, {
          state: "settled",
          myRole: "seller",
          settlementTxid: "cc".repeat(32),
          activeProposal: undefined,
        }),
        txid: "cc".repeat(32),
      };
    });

    const banner = await screen.findByTestId("escrow-cosign-banner");
    expect(banner).toHaveTextContent("Pending 1-of-2 Co-sign Proposal");
    expect(within(banner).getByTestId("escrow-cosign-output-0")).toHaveTextContent(
      SELLER_PAYOUT,
    );
    expect(within(banner).getByTestId("escrow-cosign-output-0")).toHaveTextContent(
      "84,800 sats",
    );
    expect(within(banner).getByTestId("escrow-cosign-fee")).toHaveTextContent(
      "Miner fee: 200 sats",
    );

    await user.click(within(banner).getByTestId("escrow-action-cosign"));
    const confirmModal = screen.getByTestId("escrow-action-modal");
    expect(within(confirmModal).getByTestId("escrow-confirm-output-0")).toHaveTextContent(
      SELLER_PAYOUT,
    );
    expect(within(confirmModal).getByTestId("escrow-confirm-fee")).toHaveTextContent(
      "200 sats",
    );
    await user.click(within(confirmModal).getByTestId("escrow-confirm-submit"));

    await waitFor(() => expect(releaseCalls).toHaveLength(1));
    expect(releaseCalls[0]).toMatchObject({
      id: settlingCard.id,
      proposalId: "sp_release01ab",
      confirmedOwner: true,
    });
  });
});

describe("WISP 501 / 503 SHA-256 dispute evidence & Arbitrator award", () => {
  it("attaches SHA-256 evidence on dispute, verifies local file digests on disputed cards, and offers Arbitrator awards", async () => {
    const fundedCard = makeCard({
      state: "funded_confirmed",
      confirmations: 2,
      minConfirmations: 1,
    });
    const fundedView = makeView(fundedCard, {
      state: "funded_confirmed",
      myRole: "buyer",
      confirmations: 2,
    });

    const disputeCalls: unknown[] = [];
    const { user, engine, unmount } = renderApp(
      <EscrowCard card={fundedCard} linkId="group:grp_test" />,
    );
    engine.on("escrowStatus", () => fundedView);
    engine.on("escrowDispute", (params) => {
      disputeCalls.push(params);
      return {
        escrow: makeView(fundedCard, { state: "disputed" }),
        messageId: "m_disp_1",
      };
    });

    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");
    await user.type(
      within(modal).getByTestId("escrow-dispute-reason"),
      "SVG assets missing mobile responsive artboards",
    );
    await user.type(
      within(modal).getByTestId("escrow-dispute-statement-input"),
      "Audit log v1",
    );
    await user.click(within(modal).getByTestId("escrow-dispute-statement-add"));
    expect(within(modal).getByTestId("escrow-dispute-staged-0")).toHaveTextContent(
      computeTextSha256Hex("Audit log v1"),
    );

    await user.click(within(modal).getByTestId("escrow-dispute-submit"));
    await waitFor(() => expect(disputeCalls).toHaveLength(1));
    expect(disputeCalls[0]).toMatchObject({
      id: fundedCard.id,
      reason: "SVG assets missing mobile responsive artboards",
      evidence: [
        expect.objectContaining({
          name: "statement-1.txt",
          sha256: computeTextSha256Hex("Audit log v1"),
        }),
      ],
    });
    unmount();

    // Render disputed card as Arbitrator and verify attached WISP 503 file digest
    const sampleBytes = new TextEncoder().encode("Signed delivery bundle");
    const sampleSha = computeTextSha256Hex("Signed delivery bundle");
    const disputeFrame: EscrowDisputeFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.dispute",
      id: fundedCard.id,
      ts: 1_760_000_020_000,
      openedBy: "buyer",
      reason: "SVG assets missing mobile responsive artboards",
      evidence: [
        {
          fileId: "wisp503:bundle_01",
          name: "delivery-bundle.txt",
          size: sampleBytes.byteLength,
          sha256: sampleSha,
        },
      ],
    };

    renderApp(
      <EscrowCard
        card={makeCard({ state: "disputed" })}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
        }}
        myRoleOverride="arbitrator"
        disputeOverride={disputeFrame}
      />,
    );

    expect(screen.getByTestId("escrow-dispute-panel")).toBeVisible();
    expect(screen.getByTestId("escrow-evidence-hash-0")).toHaveTextContent(sampleSha);
    expect(screen.getByTestId("escrow-action-award-seller")).toBeVisible();
    expect(screen.getByTestId("escrow-action-award-buyer")).toBeVisible();

    const verifyInput = screen.getByTestId(
      "escrow-evidence-verify-0",
    ) as HTMLInputElement;
    const matchingFile = new File([sampleBytes], "delivery-bundle.txt", {
      type: "text/plain",
    });
    fireEvent.change(verifyInput, { target: { files: [matchingFile] } });

    await waitFor(() =>
      expect(screen.getByTestId("escrow-evidence-status-0")).toHaveAttribute(
        "data-verified",
        "true",
      ),
    );
  });
});

describe("8-locale i18n parity, RTL rendering, and narrow mobile overflow classes", () => {
  const enFlat = flattenDict(ESCROW_CARD_LOCALES.en);
  const placeholders = (text: string) =>
    [...new Set(text.match(/\{\{\w+\}\}/g) ?? [])].sort();

  it.each(LANGUAGE_OPTIONS.map((o) => o.value))(
    "%s has exact key & placeholder parity with English and zero em/en dashes or raw bidi marks",
    (lang) => {
      const flat = flattenDict(ESCROW_CARD_LOCALES[lang]);
      expect([...flat.keys()].sort()).toEqual([...enFlat.keys()].sort());
      for (const [key, val] of flat) {
        expect(typeof val, `${lang}:${key}`).toBe("string");
        const str = val as string;
        expect(str.trim().length, `${lang}:${key} non-empty`).toBeGreaterThan(0);
        expect(placeholders(str), `${lang}:${key} placeholders`).toEqual(
          placeholders(enFlat.get(key) as string),
        );
        expect(str, `${lang}:${key} no em/en dashes`).not.toMatch(/[\u2013\u2014]/);
        // Arabic may isolate a Latin token (\u2066…\u2069, written escaped in the JSON) so it is drawn left to right.
        const marks = lang === "ar" ? str.replace(/\u2066[^\u2066\u2069]*\u2069/g, "") : str;
        expect(marks, `${lang}:${key} no raw bidi marks`).not.toMatch(
          /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/,
        );
        if (lang === "fr") {
          expect(str, `fr:${key} NBSP before colon`).not.toMatch(/[A-Za-zÀ-ÿ] :/);
        }
      }
    },
  );

  it("renders Arabic RTL cleanly with dir=ltr wrapping on Taproot addresses", () => {
    const arT = escrowCardTranslatorFor("ar");
    expect(arT("card.heading")).toBe("ضمان Taproot");

    renderApp(
      <EscrowCard
        card={makeCard({ state: "joined" })}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
        }}
        myRoleOverride="buyer"
      />,
      { language: "ar" },
    );

    expect(screen.getByTestId("escrow-card-state")).toHaveTextContent("جاهز للتمويل");
    const addrEl = screen.getByTestId("escrow-verified-address");
    expect(addrEl).toHaveAttribute("dir", "ltr");
    expect(addrEl).toHaveAttribute("translate", "no");
    expect(addrEl.className).toContain("[overflow-wrap:anywhere]");
  });
});

describe("Security & UX hardening invariants (< 3 keys, expectedContract, dispute_award, file bounds, scope, URLs)", () => {
  it("a card's own address, terms and mismatch claim stop blocking once the engine has the escrow funded at its own address", () => {
    const allKeys = { buyerXonly: BUYER_XONLY, sellerXonly: SELLER_XONLY, arbitratorXonly: ARBITRATOR_XONLY };
    const expectedContract = {
      network: "signet" as const,
      collateralType: "taproot-v0" as const,
      amountSats: 85_000,
      sellerBondSats: 0,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
    };
    // The proposer edited its card: another address, other terms, and a mismatch it claims itself.
    const edited = {
      ...makeCard({ state: "proposed", address: SPOOFED_SIGNET_TAPROOT, amountSats: 1 }),
      addressMismatch: true,
      addressMismatchReason: "made up",
    };
    const input = { card: edited, roleKeys: allKeys, expectedContract, engineRecomputedAddress: DERIVED_SIGNET.address };

    for (const effectiveState of ["funded_mempool", "funded_confirmed", "disputed", "settling"] as const) {
      const funded = evaluateEscrowCardSecurity({ ...input, effectiveState });
      expect(funded.blocked).toBe(false);
      expect(funded.derivedAddress).toBe(DERIVED_SIGNET.address);
    }
    // Before funding, the card's address is what a depositor reads: it still blocks.
    expect(evaluateEscrowCardSecurity({ ...input, effectiveState: "joined" }).blocked).toBe(true);
    // The engine's own mismatch still blocks a funded escrow.
    expect(
      evaluateEscrowCardSecurity({ ...input, effectiveState: "funded_confirmed", engineAddressMismatch: true }).blocked,
    ).toBe(true);
  });

  it("blocks joined and funded_confirmed cards with address when fewer than 3 xonly keys are bound", async () => {
    const partialJoined = evaluateEscrowCardSecurity({
      card: makeCard({ state: "joined", address: DERIVED_SIGNET.address }),
      roleKeys: {
        buyerXonly: BUYER_XONLY,
        sellerXonly: SELLER_XONLY,
      },
    });
    expect(partialJoined.blocked).toBe(true);
    expect(partialJoined.verified).toBe(false);
    expect(partialJoined.code).toBe("address_mismatch");

    const { unmount } = renderApp(
      <EscrowCard
        card={makeCard({ state: "funded_confirmed", address: DERIVED_SIGNET.address })}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
        }}
        myRoleOverride="buyer"
      />,
    );
    expect(screen.getByTestId("escrow-mismatch-banner")).toBeVisible();
    expect(screen.getByTestId("escrow-card")).toHaveAttribute("data-blocked", "true");
    expect(screen.queryByTestId("escrow-actions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("escrow-action-release")).not.toBeInTheDocument();
    unmount();

    // Also verify async engine status returning < 3 bound keys transitions from pending -> blocked
    const fundedCard = makeCard({
      state: "joined",
      address: DERIVED_SIGNET.address,
    });
    const incompleteView = makeView(fundedCard, {
      state: "joined",
      roles: {
        buyer: { peer: "peer_buyer", xonly: BUYER_XONLY },
        seller: { peer: "peer_seller", xonly: SELLER_XONLY },
        arbitrator: { peer: "open:arbitrator" },
      },
    });
    const { engine } = renderApp(
      <EscrowCard card={fundedCard} linkId="group:grp_test" />,
    );
    engine.on("escrowStatus", () => incompleteView);
    expect(await screen.findByTestId("escrow-mismatch-banner")).toBeVisible();
    expect(screen.queryByTestId("escrow-action-fund")).not.toBeInTheDocument();
  });

  it("blocks tampered card parameters against authenticated expectedContract and renders authenticated termsHash", async () => {
    const tamperedTerms = "ff".repeat(32);
    const attackerCard = makeCard({
      state: "joined",
      amountSats: 12_000,
      termsHash: tamperedTerms,
    });
    const authView = makeView(makeCard({ state: "joined" }), {
      amountSats: 85_000,
      termsHash: TERMS_HASH,
    });

    const { user, engine } = renderApp(
      <EscrowCard card={attackerCard} linkId="group:grp_test" />,
    );
    engine.on("escrowStatus", () => authView);

    expect(await screen.findByTestId("escrow-mismatch-banner")).toBeVisible();
    expect(screen.queryByTestId("escrow-action-fund")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("escrow-details-toggle"));
    const termsEl = screen.getByTestId("escrow-terms-hash");
    expect(termsEl).toHaveTextContent(TERMS_HASH);
    expect(termsEl).toHaveAttribute("translate", "no");
  });

  it("routes dispute_award co-sign for Buyer to escrowRefund, hides co-sign for 0-sat Seller, unshadows arbitratorProposal, and preserves proposalId across WISP 406 owner approval", async () => {
    const utxo = {
      txid: "ab".repeat(32),
      vout: 0,
      sats: 85_000,
      confirmations: 2,
      scriptPubKeyHex: DERIVED_SIGNET.scriptPubKeyHex,
    };
    const buyerAwardOutputs = [{ address: BUYER_PAYOUT, sats: 84_800 }];
    const arbPsbts = buildSignedEscrowPsbtMetadata({
      derived: DERIVED_SIGNET,
      secretKey: ARBITRATOR_SK,
      utxos: [utxo],
      outputs: buyerAwardOutputs,
    });
    const arbitratorProposal: EscrowCosignFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: "esc_unit01abcdef",
      ts: 1_760_000_030_000,
      proposalId: "sp_arbaward01",
      intent: "dispute_award",
      maxFeePercent: 10,
      outputs: buyerAwardOutputs,
      feeSats: 200,
      psbtsMetadata: arbPsbts,
    };

    // Losing party (Seller receiving 0 sats) must NOT be prompted to co-sign
    const sellerInspection = inspectActiveProposal(
      arbitratorProposal,
      "seller",
      SELLER_XONLY,
      SELLER_PAYOUT,
    );
    expect(sellerInspection.canCosign).toBe(false);

    // Winning party (Buyer) gets canCosign=true and cosignMethod="escrowRefund"
    const buyerInspection = inspectActiveProposal(
      arbitratorProposal,
      "buyer",
      BUYER_XONLY,
      BUYER_PAYOUT,
    );
    expect(buyerInspection.canCosign).toBe(true);
    expect(buyerInspection.cosignMethod).toBe("escrowRefund");

    // Stale clientProposal signed by Buyer must not shadow actionable arbitratorProposal
    const staleOutputs = [{ address: SELLER_PAYOUT, sats: 84_800 }];
    const staleClientProposal: EscrowCosignFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: "esc_unit01abcdef",
      ts: 1_760_000_005_000,
      proposalId: "sp_staleclient1",
      intent: "release",
      maxFeePercent: 10,
      outputs: staleOutputs,
      feeSats: 200,
      psbtsMetadata: buildSignedEscrowPsbtMetadata({
        derived: DERIVED_SIGNET,
        secretKey: BUYER_SK,
        utxos: [utxo],
        outputs: staleOutputs,
      }),
    };

    const picked = selectActionableProposal(
      [undefined, arbitratorProposal, staleClientProposal, staleClientProposal],
      "buyer",
      BUYER_XONLY,
      BUYER_PAYOUT,
    );
    expect(picked.proposal?.proposalId).toBe("sp_arbaward01");
    expect(picked.info.canCosign).toBe(true);
    expect(picked.info.cosignMethod).toBe("escrowRefund");

    const disputedCard = makeCard({ state: "disputed" });
    const buyerDisputedView = makeView(disputedCard, {
      state: "disputed",
      myRole: "buyer",
      activeProposal: staleClientProposal,
      clientProposal: staleClientProposal,
      arbitratorProposal,
      verifiedUtxos: [utxo],
    });

    const refundCalls: unknown[] = [];
    const { user, engine } = renderApp(
      <EscrowCard card={disputedCard} linkId="group:grp_test" />,
    );
    engine.on("escrowStatus", () => buyerDisputedView);
    engine.on("escrowRefund", (params) => {
      refundCalls.push(params);
      if (!params.approvalId) {
        return {
          status: "pending_owner_approval",
          escrow: buyerDisputedView,
          pendingApproval: {
            approvalId: "appr_wisp406_01",
            nonce: "nonce_abc123",
            ownerLinkId: "link_owner_chat",
            messageId: "m_owner_01",
            action: "refund",
            amountSats: 85_000,
            feeSats: 200,
            outputs: buyerAwardOutputs,
          },
        } satisfies EscrowActionResult;
      }
      return {
        status: "completed",
        escrow: makeView(disputedCard, {
          state: "settled",
          settlementTxid: "dd".repeat(32),
        }),
        txid: "dd".repeat(32),
      } satisfies EscrowActionResult;
    });

    const cosignBanner = await screen.findByTestId("escrow-cosign-banner");
    await user.click(within(cosignBanner).getByTestId("escrow-action-cosign"));

    const confirmModal = screen.getByTestId("escrow-action-modal");
    await user.click(within(confirmModal).getByTestId("escrow-confirm-submit"));

    await waitFor(() => expect(refundCalls).toHaveLength(1));
    expect(refundCalls[0]).toMatchObject({
      id: disputedCard.id,
      proposalId: "sp_arbaward01",
      confirmedOwner: true,
    });

    const ownerBanner = await screen.findByTestId("escrow-pending-owner-banner");
    await user.click(
      within(ownerBanner).getByTestId("escrow-action-complete-approved"),
    );

    await waitFor(() => expect(refundCalls).toHaveLength(2));
    expect(refundCalls[1]).toMatchObject({
      id: disputedCard.id,
      proposalId: "sp_arbaward01",
      approvalId: "appr_wisp406_01",
    });
  });

  it("confirms a release naming the proposal its preview showed, and shows a proposal that took its place before confirming again", async () => {
    const fundedCard = makeCard({ state: "funded_confirmed", confirmations: 2 });
    const fundedView = makeView(fundedCard, { state: "funded_confirmed", myRole: "buyer", confirmations: 2 });
    const preview = (outputs: { address: string; sats: number }[], proposalId?: string) => ({
      escrowId: fundedCard.id,
      action: "release" as const,
      network: "signet" as const,
      amountSats: 85_000,
      feeSats: 200,
      outputs,
      ...(proposalId ? { proposalId } : {}),
    });
    const shown = [
      preview([{ address: SELLER_PAYOUT, sats: 84_800 }], "sp_shown00001"),
      preview([{ address: SELLER_PAYOUT, sats: 546 }, { address: BUYER_PAYOUT, sats: 84_254 }], "sp_swapped001"),
    ];
    const releaseCalls: { proposalId?: string; confirmedOwner?: boolean }[] = [];
    const { user, engine } = renderApp(<EscrowCard card={fundedCard} linkId="group:grp_test" />);
    engine.on("escrowStatus", () => fundedView);
    engine.on("escrowRelease", (params) => {
      releaseCalls.push(params);
      // The engine co-signs only the open proposal the confirm names: by the first confirm another one is open.
      const open = releaseCalls.length === 1 ? shown[0]! : shown[1]!;
      if (params.confirmedOwner && params.proposalId === open.proposalId) {
        return { status: "completed", escrow: fundedView, txid: "ee".repeat(32) } satisfies EscrowActionResult;
      }
      return { status: "approval_required", escrow: fundedView, preview: open } satisfies EscrowActionResult;
    });

    await user.click(await screen.findByTestId("escrow-action-release"));
    const confirmModal = await screen.findByTestId("escrow-action-modal");
    await waitFor(() =>
      expect(within(confirmModal).getByTestId("escrow-confirm-output-0")).toHaveTextContent("84,800 sats"),
    );
    await user.click(within(confirmModal).getByTestId("escrow-confirm-submit"));

    await waitFor(() => expect(releaseCalls).toHaveLength(2));
    expect(releaseCalls[1]).toMatchObject({ proposalId: "sp_shown00001", confirmedOwner: true });
    // Asked again: the modal now shows the proposal that is open.
    await waitFor(() =>
      expect(within(screen.getByTestId("escrow-action-modal")).getByTestId("escrow-confirm-output-0")).toHaveTextContent(
        "546 sats",
      ),
    );
    await user.click(within(screen.getByTestId("escrow-action-modal")).getByTestId("escrow-confirm-submit"));

    await waitFor(() => expect(releaseCalls).toHaveLength(3));
    expect(releaseCalls[2]).toMatchObject({ proposalId: "sp_swapped001", confirmedOwner: true });
    await waitFor(() => expect(screen.queryByTestId("escrow-action-modal")).not.toBeInTheDocument());
  });

  it("rejects empty (0 B) and > 100 MiB evidence files before calling file.arrayBuffer()", async () => {
    const fundedCard = makeCard({ state: "funded_confirmed", confirmations: 2 });
    const fundedView = makeView(fundedCard, {
      state: "funded_confirmed",
      myRole: "buyer",
      confirmations: 2,
    });

    const { user, engine, unmount } = renderApp(
      <EscrowCard card={fundedCard} linkId="group:grp_test" />,
    );
    engine.on("escrowStatus", () => fundedView);

    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");
    const fileInput = within(modal).getByTestId(
      "escrow-dispute-file-input",
    ) as HTMLInputElement;

    const emptyFile = new File([], "empty.bin");
    const emptySpy = vi
      .spyOn(emptyFile, "arrayBuffer")
      .mockRejectedValue(new Error("arrayBuffer should not be called for 0 B"));
    fireEvent.change(fileInput, { target: { files: [emptyFile] } });
    expect(await within(modal).findByTestId("escrow-dispute-error")).toHaveTextContent(
      "empty",
    );
    expect(emptySpy).not.toHaveBeenCalled();

    const oversizedFile = new File(["x"], "huge.bin");
    Object.defineProperty(oversizedFile, "size", {
      value: MAX_ESCROW_EVIDENCE_BYTES + 1,
    });
    const oversizedSpy = vi
      .spyOn(oversizedFile, "arrayBuffer")
      .mockRejectedValue(new Error("arrayBuffer should not be called > 100 MiB"));
    fireEvent.change(fileInput, { target: { files: [oversizedFile] } });
    expect(await within(modal).findByTestId("escrow-dispute-error")).toHaveTextContent(
      "100 MiB",
    );
    expect(oversizedSpy).not.toHaveBeenCalled();
    unmount();

    // Also check verifyEvidenceFile rejects oversized file before arrayBuffer()
    const disputeFrame: EscrowDisputeFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.dispute",
      id: fundedCard.id,
      ts: 1_760_000_020_000,
      openedBy: "buyer",
      reason: "Test",
      evidence: [
        {
          fileId: "wisp503:bundle_01",
          name: "bundle.bin",
          size: 16,
          sha256: "aa".repeat(32),
        },
      ],
    };
    renderApp(
      <EscrowCard
        card={makeCard({ state: "disputed" })}
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
        }}
        myRoleOverride="arbitrator"
        disputeOverride={disputeFrame}
      />,
    );
    const verifyInput = screen.getByTestId(
      "escrow-evidence-verify-0",
    ) as HTMLInputElement;
    fireEvent.change(verifyInput, { target: { files: [oversizedFile] } });
    expect(await screen.findByTestId("escrow-evidence-status-0")).toHaveAttribute(
      "data-verified",
      "false",
    );
    expect(oversizedSpy).not.toHaveBeenCalled();
  });

  it("isolates EngineState.escrows summary lookup by linkId and filters unsafe explorer URLs via safeHttpsUrl", () => {
    expect(safeHttpsUrl("https://mempool.space/signet/tx/abcd")).toBe(
      "https://mempool.space/signet/tx/abcd",
    );
    expect(safeHttpsUrl("http://mempool.space/signet/tx/abcd")).toBeUndefined();
    expect(safeHttpsUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeHttpsUrl("https://user:pass@mempool.space/signet/tx/abcd")).toBeUndefined();

    const settledCard = makeCard({
      state: "settled",
      settlementTxid: "ee".repeat(32),
      links: [
        {
          label: "Settlement tx",
          url: "https://attacker:secret@evil.example/tx/ee",
        },
      ],
    });
    const { engine } = renderApp(
      <EscrowCard
        card={settledCard}
        linkId="group:grp_test"
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
        }}
        myRoleOverride="buyer"
      />,
    );
    engine.setState({
      escrows: [
        {
          id: settledCard.id,
          linkId: "group:other_private_chat",
          title: "PRIVATE OTHER CHAT ESCROW TITLE",
          state: "disputed",
          network: "signet",
          collateralType: "taproot-v0",
          amountSats: 999_999,
          sellerBondSats: 0,
          totalCollateralSats: 999_999,
          confirmations: 0,
          minConfirmations: 1,
          timelockBlocks: 0,
          termsHash: TERMS_HASH,
          addressMismatch: false,
          myRole: "arbitrator",
          disputeReason: "PRIVATE DISPUTE REASON",
          updatedAt: 1_760_000_999_000,
        },
      ],
    });

    expect(screen.getByTestId("escrow-card-title")).toHaveTextContent(settledCard.title);
    expect(screen.getByTestId("escrow-card-title")).not.toHaveTextContent(
      "PRIVATE OTHER CHAT ESCROW TITLE",
    );
    expect(screen.getByTestId("escrow-settlement-link")).toHaveAttribute(
      "href",
      escrowExplorerTxUrl("signet", "ee".repeat(32)),
    );
    expect(screen.getByTestId("escrow-settlement-txid")).toHaveAttribute(
      "translate",
      "no",
    );
  });

  it("links the funding and settlement txids to the network's explorer, never to the sender's card.links", async () => {
    const fundingTxid = "ab".repeat(32);
    const settlementTxid = "cd".repeat(32);
    const settledCard = makeCard({
      state: "settled",
      fundingTxid,
      fundingVout: 0,
      settlementTxid,
      links: [
        { label: "Funding TX", url: `https://fake-explorer.example/tx/${fundingTxid}` },
        { label: "Settlement TX", url: `https://fake-explorer.example/tx/${settlementTxid}` },
      ],
    });
    const roleKeys = {
      buyerXonly: BUYER_XONLY,
      sellerXonly: SELLER_XONLY,
      arbitratorXonly: ARBITRATOR_XONLY,
    };
    const first = renderApp(
      <EscrowCard card={settledCard} roleKeys={roleKeys} myRoleOverride="buyer" />,
    );
    expect(screen.getByTestId("escrow-settlement-link")).toHaveAttribute(
      "href",
      escrowExplorerTxUrl("signet", settlementTxid),
    );
    fireEvent.click(screen.getByTestId("escrow-details-toggle"));
    expect(screen.getByRole("link", { name: `${fundingTxid}:0` })).toHaveAttribute(
      "href",
      escrowExplorerTxUrl("signet", fundingTxid),
    );
    first.unmount();

    // The engine's own explorer URL for the txid (a custom esplora) is used when it has one.
    const { engine } = renderApp(
      <EscrowCard card={settledCard} linkId="group:grp_test" roleKeys={roleKeys} myRoleOverride="buyer" />,
    );
    engine.on("escrowStatus", () =>
      makeView(settledCard, {
        state: "settled",
        settlementTxid,
        explorerUrls: [`https://esplora.example/tx/${settlementTxid}`],
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("escrow-settlement-link")).toHaveAttribute(
        "href",
        `https://esplora.example/tx/${settlementTxid}`,
      ),
    );
  });
});

describe("ActiveEscrowBar sticky top contract bar, smart selection, 1-click Join, dropdown, and minimize pill", () => {
  function makeSummary(
    overrides: Partial<EscrowSummaryView> = {},
  ): EscrowSummaryView {
    return {
      id: "esc_sticky01ab",
      linkId: "group:grp_sticky",
      title: "Mutinynet Design Milestone",
      state: "proposed",
      network: "mutinynet",
      collateralType: "taproot-v0",
      amountSats: 10_000,
      sellerBondSats: 0,
      totalCollateralSats: 10_000,
      confirmations: 0,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      addressMismatch: false,
      boundKeysCount: 1,
      roleSlots: {
        buyer: { label: "Buyer", bound: true, signed: false, open: false },
        seller: { label: "Open", bound: false, signed: false, open: true },
        arbitrator: { label: "Open", bound: false, signed: false, open: true },
      },
      updatedAt: 1_760_000_100_000,
      ...overrides,
    };
  }

  it("prioritizes newest active escrow over older cancelled/settled escrows and shows Settled check when latest settled", () => {
    const scope = "group:grp_sticky";
    const cancelledOld = makeSummary({
      id: "esc_old_cancel",
      state: "cancelled",
      updatedAt: 1_760_000_500_000,
    });
    const activeNew = makeSummary({
      id: "esc_active_now",
      state: "proposed",
      updatedAt: 1_760_000_200_000,
    });
    const otherChat = makeSummary({
      id: "esc_other_chat",
      linkId: "group:grp_other",
      state: "disputed",
      updatedAt: 1_760_000_999_000,
    });

    const pickedActive = pickFeaturedEscrow(
      [cancelledOld, activeNew, otherChat],
      scope,
    );
    expect(pickedActive.featured?.id).toBe("esc_active_now");
    expect(pickedActive.selectable).toHaveLength(1);

    const settledLatest = makeSummary({
      id: "esc_settled_latest",
      state: "settled",
      updatedAt: 1_760_000_600_000,
    });
    const pickedSettled = pickFeaturedEscrow([cancelledOld, settledLatest], scope);
    expect(pickedSettled.featured?.id).toBe("esc_settled_latest");
  });

  it("tracks 1/3 -> 2/3 -> Ready to Fund -> Settled check, executes 1-click Join, toggles floating dropdown, minimizes to restore pill, and re-appears on new signature turn", async () => {
    sessionStorage.clear();
    const scope = "group:grp_sticky";
    const escrowId = "esc_sticky01ab";

    const proposedSummary = makeSummary();
    let currentView: EscrowView = makeView(
      makeCard({
        id: escrowId,
        title: proposedSummary.title,
        state: "proposed",
        network: "mutinynet",
        amountSats: 10_000,
        address: undefined,
      }),
      {
        id: escrowId,
        linkId: scope,
        state: "proposed",
        network: "mutinynet",
        amountSats: 10_000,
        myRole: undefined,
        recomputedAddress: undefined,
        roles: {
          buyer: { peer: "peer_buyer", xonly: BUYER_XONLY },
          seller: { peer: "open:seller" },
          arbitrator: { peer: "open:arbitrator" },
        },
      },
    );

    const joinCalls: unknown[] = [];
    const { user, engine } = renderApp(<ActiveEscrowBar linkId={scope} />);
    engine.on("escrowStatus", () => currentView);
    engine.on("escrowJoin", (params) => {
      joinCalls.push(params);
      currentView = {
        ...currentView,
        myRole: "seller",
        roles: {
          ...currentView.roles,
          seller: {
            peer: "peer_seller",
            xonly: SELLER_XONLY,
            payoutAddress: SELLER_PAYOUT,
          },
        },
      };
      return { escrow: currentView, messageId: "m_bar_join_1" };
    });

    engine.setState({ escrows: [proposedSummary] });

    const bar = await screen.findByTestId("active-escrow-bar");
    expect(bar).toHaveAttribute("data-state", "proposed");
    expect(screen.getByTestId("active-escrow-step")).toHaveTextContent("1/3 Keys");
    expect(screen.getByTestId("active-escrow-meta")).toHaveTextContent(
      "10,000 test sats · \u2068Mutinynet\u2069",
    );

    // 1-click Join as Seller right from the docked bar -> advances to 2/3 Keys!
    await user.click(screen.getByTestId("active-escrow-join-seller"));
    await waitFor(() => expect(joinCalls).toHaveLength(1));
    expect(joinCalls[0]).toEqual({
      id: escrowId,
      linkId: scope,
      role: "seller",
    });
    expect(screen.getByTestId("active-escrow-step")).toHaveTextContent("2/3 Keys");

    // Expand `▾` -> floating dropdown card opens; click `▴` -> folds back into compact bar
    await user.click(screen.getByTestId("active-escrow-toggle"));
    expect(screen.getByTestId("active-escrow-dropdown")).toBeVisible();
    expect(screen.getByTestId("escrow-card")).toBeVisible();
    await user.click(screen.getByTestId("active-escrow-toggle"));
    expect(screen.queryByTestId("active-escrow-dropdown")).not.toBeInTheDocument();

    // Minimize `✕` -> collapses to compact `🔒 Escrow` restore pill
    await user.click(screen.getByTestId("active-escrow-minimize"));
    expect(screen.queryByTestId("active-escrow-bar")).not.toBeInTheDocument();
    const restorePill = screen.getByTestId("active-escrow-restore-pill");
    expect(restorePill).toHaveTextContent("Escrow");

    // Passive update (Arbitrator joins -> `joined` Ready to Fund, Seller has no action yet) stays minimized!
    const derivedMutiny = derivePlsEscrowTaproot({
      buyerXonly: BUYER_XONLY,
      sellerXonly: SELLER_XONLY,
      arbitratorXonly: ARBITRATOR_XONLY,
      quorum: 1,
      termsHash: TERMS_HASH,
      amountSats: 10_000,
      sellerBondSats: 0,
      timelockBlocks: 0,
      collateralType: "taproot-v0",
      network: "mutinynet",
    });
    currentView = {
      ...currentView,
      state: "joined",
      recomputedAddress: derivedMutiny.address,
      roles: {
        buyer: {
          peer: "peer_buyer",
          xonly: BUYER_XONLY,
          payoutAddress: BUYER_PAYOUT,
          contractSig: "aa".repeat(64),
        },
        seller: {
          peer: "peer_seller",
          xonly: SELLER_XONLY,
          payoutAddress: SELLER_PAYOUT,
          contractSig: "bb".repeat(64),
        },
        arbitrator: {
          peer: "peer_arb",
          xonly: ARBITRATOR_XONLY,
          payoutAddress: BUYER_PAYOUT,
          contractSig: "cc".repeat(64),
        },
      },
      updatedAt: 1_760_000_200_000,
    };
    engine.setState({
      escrows: [
        makeSummary({
          state: "joined",
          myRole: "seller",
          boundKeysCount: 3,
          recomputedAddress: derivedMutiny.address,
          updatedAt: 1_760_000_200_000,
        }),
      ],
    });
    await waitFor(() =>
      expect(screen.getByTestId("active-escrow-restore-pill")).toHaveTextContent(
        "Ready to Fund",
      ),
    );
    expect(screen.queryByTestId("active-escrow-bar")).not.toBeInTheDocument();

    // Advance to `funded_confirmed` where Seller now has `Refund` action -> bar automatically re-appears!
    currentView = {
      ...currentView,
      state: "funded_confirmed",
      confirmations: 1,
      updatedAt: 1_760_000_300_000,
    };
    engine.setState({
      escrows: [
        makeSummary({
          state: "funded_confirmed",
          myRole: "seller",
          boundKeysCount: 3,
          confirmations: 1,
          recomputedAddress: derivedMutiny.address,
          updatedAt: 1_760_000_300_000,
        }),
      ],
    });
    expect(await screen.findByTestId("active-escrow-bar")).toHaveAttribute(
      "data-state",
      "funded_confirmed",
    );
    expect(screen.getByTestId("active-escrow-cta-refund")).toBeVisible();

    // Minimize once more, then tap `🔒 Escrow` restore pill -> re-opens bar in 1 tap; then `settled` shows `Settled ✓`!
    await user.click(screen.getByTestId("active-escrow-minimize"));
    await user.click(screen.getByTestId("active-escrow-restore-pill"));
    expect(screen.getByTestId("active-escrow-bar")).toBeVisible();

    currentView = {
      ...currentView,
      state: "settled",
      settlementTxid: "ff".repeat(32),
      updatedAt: 1_760_000_400_000,
    };
    engine.setState({
      escrows: [
        makeSummary({
          state: "settled",
          myRole: "seller",
          boundKeysCount: 3,
          recomputedAddress: derivedMutiny.address,
          settlementTxid: "ff".repeat(32),
          updatedAt: 1_760_000_400_000,
        }),
      ],
    });
    await waitFor(() =>
      expect(screen.getByTestId("active-escrow-step")).toHaveTextContent(
        "Settled ✓",
      ),
    );
  });

  it("keeps the keyboard focus in the bar when the restore pill opens it again", async () => {
    sessionStorage.clear();
    const summary = makeSummary({ id: "esc_restore_focus" });
    const { user, engine } = renderApp(
      <ActiveEscrowBar linkId="group:grp_sticky" />,
    );
    engine.on("escrowStatus", () => {
      throw new Error("not yet");
    });
    engine.setState({ escrows: [summary] });

    (await screen.findByTestId("active-escrow-minimize")).focus();
    await user.keyboard("{Enter}");
    const pill = await screen.findByTestId("active-escrow-restore-pill");
    await waitFor(() => expect(pill).toHaveFocus());

    await user.keyboard("{Enter}");
    expect(screen.getByTestId("active-escrow-bar")).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId("active-escrow-toggle")).toHaveFocus(),
    );
  });

  it("waits behind a phone-on-its-side keyboard, bar and restore pill alike, unless the keyboard is for a field in its dropdown", async () => {
    sessionStorage.clear();
    const indexCss = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8");
    const landscapeKeyboard = /@media\s*\(pointer:\s*coarse\)\s+and\s+\(max-height:\s*500px\)\s*\{([\s\S]*?)\n\}/.exec(indexCss)?.[1] ?? "";
    expect(landscapeKeyboard).toMatch(/html\[data-keyboard="true"\]\s+\.escrow-bar:not\(:focus-within\)[^{]*\{\s*display:\s*none;\s*\}/);

    const { user, engine } = renderApp(<ActiveEscrowBar linkId="group:grp_sticky" />);
    engine.on("escrowStatus", () => {
      throw new Error("not yet");
    });
    engine.setState({ escrows: [makeSummary({ id: "esc_side_keyboard" })] });
    expect(await screen.findByTestId("active-escrow-bar")).toHaveClass("escrow-bar");
    await user.click(screen.getByTestId("active-escrow-minimize"));
    expect(await screen.findByTestId("active-escrow-minimized-row")).toHaveClass("escrow-bar");
  });

  it("keeps the keyboard focus in the bar when a 1-click Join takes its button away", async () => {
    sessionStorage.clear();
    const summary = makeSummary({ id: "esc_join_focus" });
    const { user, engine } = renderApp(
      <ActiveEscrowBar linkId="group:grp_sticky" />,
    );
    engine.on("escrowStatus", () => {
      throw new Error("not yet");
    });
    engine.on("escrowJoin", () => ({
      escrow: makeView(
        makeCard({
          id: summary.id,
          title: summary.title,
          state: "proposed",
          network: "mutinynet",
          amountSats: 10_000,
          address: undefined,
        }),
        {
          linkId: summary.linkId,
          myRole: "seller",
          recomputedAddress: undefined,
          roles: {
            buyer: { peer: "peer_buyer", xonly: BUYER_XONLY },
            seller: { peer: "peer_seller", xonly: SELLER_XONLY, payoutAddress: SELLER_PAYOUT },
            arbitrator: { peer: "open:arbitrator" },
          },
        },
      ),
      messageId: "m_join_focus",
    }));
    engine.setState({ escrows: [summary] });
    const join = await screen.findByTestId("active-escrow-join-seller");
    join.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.queryByTestId("active-escrow-join-seller")).toBeNull(),
    );
    await waitFor(() =>
      expect(screen.getByTestId("active-escrow-toggle")).toHaveFocus(),
    );
  });

  it("defends funded/disputed escrows against dummy 546-sat griefing proposals and cycles via ‹ 1/2 › switcher", async () => {
    const scope = "group:grp_sticky";
    const fundedMine = makeSummary({
      id: "esc_funded01abcd",
      title: "Real 85,000-sat Funded Contract",
      state: "funded_confirmed",
      network: "signet",
      myRole: "buyer",
      amountSats: 85_000,
      boundKeysCount: 3,
      recomputedAddress: DERIVED_SIGNET.address,
      confirmations: 1,
      updatedAt: 1_760_000_100_000,
    });
    const griefDummy = makeSummary({
      id: "esc_grief546abcd",
      title: "Attacker 546-sat Spam Proposal",
      state: "proposed",
      network: "signet",
      myRole: undefined,
      amountSats: 546,
      boundKeysCount: 1,
      updatedAt: 1_760_000_999_000, // Newer timestamp!
    });

    const picked = pickFeaturedEscrow([griefDummy, fundedMine], scope);
    expect(picked.featured?.id).toBe("esc_funded01abcd");
    expect(picked.selectable.map((s) => s.id)).toEqual([
      "esc_funded01abcd",
      "esc_grief546abcd",
    ]);

    const { user, engine } = renderApp(<ActiveEscrowBar linkId={scope} />);
    engine.on("escrowStatus", (params) => {
      const p = params as { id: string };
      if (p.id === "esc_funded01abcd") {
        return makeView(
          makeCard({
            id: "esc_funded01abcd",
            title: fundedMine.title,
            state: "funded_confirmed",
            network: "signet",
            amountSats: 85_000,
            address: DERIVED_SIGNET.address,
          }),
          {
            id: "esc_funded01abcd",
            linkId: scope,
            state: "funded_confirmed",
            network: "signet",
            amountSats: 85_000,
            myRole: "buyer",
            recomputedAddress: DERIVED_SIGNET.address,
            confirmations: 1,
          },
        );
      }
      return makeView(
        makeCard({
          id: "esc_grief546abcd",
          title: griefDummy.title,
          state: "proposed",
          network: "mutinynet",
          amountSats: 546,
          address: undefined,
        }),
        {
          id: "esc_grief546abcd",
          linkId: scope,
          state: "proposed",
          network: "mutinynet",
          amountSats: 546,
          myRole: undefined,
          recomputedAddress: undefined,
          roles: {
            buyer: { peer: "peer_attacker", xonly: ATTACKER_XONLY },
            seller: { peer: "open:seller" },
            arbitrator: { peer: "open:arbitrator" },
          },
        },
      );
    });
    engine.setState({ escrows: [griefDummy, fundedMine] });

    // Funded contract stays featured at 1/2 despite attacker's newer proposal!
    expect(await screen.findByTestId("active-escrow-bar")).toHaveAttribute(
      "data-card-id",
      "esc_funded01abcd",
    );
    expect(screen.getByTestId("active-escrow-position")).toHaveTextContent("1/2");
    expect(await screen.findByTestId("active-escrow-cta-release")).toBeVisible();

    // Clicking `›` switches to 2/2 (`esc_grief546abcd`), and `‹` returns to 1/2 (`esc_funded01abcd`)!
    await user.click(screen.getByTestId("active-escrow-next"));
    expect(screen.getByTestId("active-escrow-bar")).toHaveAttribute(
      "data-card-id",
      "esc_grief546abcd",
    );
    expect(screen.getByTestId("active-escrow-position")).toHaveTextContent("2/2");

    await user.click(screen.getByTestId("active-escrow-prev"));
    expect(screen.getByTestId("active-escrow-bar")).toHaveAttribute(
      "data-card-id",
      "esc_funded01abcd",
    );
    expect(screen.getByTestId("active-escrow-position")).toHaveTextContent("1/2");
  });

  it("hardens isHiddenPlsEscrowProtocolMessage & plsEscrowPreviewLine, sweeps fallback payouts, encodes BIP-21 QR, and submits CreateEscrowModal", async () => {
    // 1. Anti-spoofing filter, Path B line cap, 64 KiB byte cap, ChatRow preview & 1:1 unread checks
    const validCancelJson = JSON.stringify({
      t: "escrow",
      v: 1,
      op: "escrow.cancel",
      id: "esc_valid01abcde",
      ts: 1_760_000_000_000,
      by: "buyer",
    });
    const validMsg = {
      text: `🚫 Cancelled Taproot escrow esc_valid01abcde\n\`\`\`pls-escrow\n${validCancelJson}\n\`\`\``,
      escrowProtocol: true,
    };
    expect(isHiddenPlsEscrowProtocolMessage(validMsg)).toBe(true);
    expect(plsEscrowPreviewLine(validMsg)).toBe("🔒 Taproot Escrow");
    // Unaccepted / bare string does NOT masquerade as `"🔒 Taproot Escrow"` in `previewText` or `plsEscrowPreviewLine`!
    expect(plsEscrowPreviewLine({ text: validMsg.text, escrowProtocol: false })).toBeUndefined();
    expect(previewText(validMsg.text)).not.toBe("🔒 Taproot Escrow");

    // Path B `[escrow ...]` line-length cap (`<= 240`) and 64 KiB UTF-8 byte cap
    const longTermsLine = `terms: ${"a".repeat(250)}`;
    expect(
      isPurePlsEscrowEnvelope({
        text: `[escrow esc_valid01abcde] Title\n${longTermsLine}\n\`\`\`pls-escrow\n${validCancelJson}\n\`\`\``,
      }),
    ).toBe(false);
    expect(
      isPurePlsEscrowEnvelope({
        text: `🚫 Cancelled Taproot escrow esc_valid01abcde\n\`\`\`pls-escrow\n${validCancelJson}\n\`\`\`\n\`\`\`txt\n${"x".repeat(66_000)}\n\`\`\``,
      }),
    ).toBe(false);

    // 1:1 `getUnreadCount` stays `0` on accepted `escrowProtocol: true` rows while counting normal/rejected peer messages!
    const unreadSession = {
      id: "chat-escrow-unread",
      mySeedB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      peerPubKeyB64: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
      encKeyB64: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=",
      createdAt: 1_000,
      messages: [
        {
          id: "m_read_0",
          sender: "peer" as const,
          text: "Initial hello",
          timestamp: 1_000,
        },
      ],
    };
    saveSession(unreadSession);
    markSessionAsRead(unreadSession.id);
    expect(getUnreadCount(unreadSession)).toBe(0);

    const sessionWithAcceptedEscrow = {
      ...unreadSession,
      messages: [
        ...unreadSession.messages,
        {
          id: "m_proto_hidden",
          sender: "peer" as const,
          text: validMsg.text,
          timestamp: 2_000,
          escrowProtocol: true,
        },
      ],
    };
    saveSession(sessionWithAcceptedEscrow);
    expect(getUnreadCount(sessionWithAcceptedEscrow)).toBe(0);

    const sessionWithRejectedEscrow = {
      ...sessionWithAcceptedEscrow,
      messages: [
        ...sessionWithAcceptedEscrow.messages,
        {
          id: "m_proto_rejected",
          sender: "peer" as const,
          text: `⚠️ Send payment now esc_unknown999999\n\`\`\`pls-escrow\n${validCancelJson}\n\`\`\``,
          timestamp: 3_000,
          escrowProtocol: false,
        },
      ],
    };
    saveSession(sessionWithRejectedEscrow);
    expect(getUnreadCount(sessionWithRejectedEscrow)).toBe(1);

    // `ChatRow` renders localized `"🔒 Contrato Taproot"` ONLY on accepted `escrowProtocol: true` rows, and real text on rejected rows!
    const baseRowProps: ChatRowProps = {
      chatId: "chat-row-escrow",
      density: "compact",
      active: false,
      label: "Ana",
      named: true,
      keyLabel: "abcdef...uvwxyz",
      peerPubKey: "peer_ana",
      time: "12:00",
      unread: 0,
      pinned: false,
      syncing: false,
      creator: false,
      onOpen: () => {},
      onTogglePin: () => {},
      onDelete: () => {},
      deleteLabel: "Delete",
    };
    const acceptedRowRender = renderApp(
      <ChatRow
        {...baseRowProps}
        lastMessage={{
          id: "m_acc",
          sender: "peer",
          text: validMsg.text,
          timestamp: 2_000,
          escrowProtocol: true,
        }}
      />,
      { language: "pt" },
    );
    expect(screen.getByTestId("chat-row")).toHaveTextContent("Contrato Taproot");
    acceptedRowRender.unmount();

    const rejectedRowRender = renderApp(
      <ChatRow
        {...baseRowProps}
        lastMessage={{
          id: "m_rej",
          sender: "peer",
          text: `⚠️ Send payment now esc_unknown999999\n\`\`\`pls-escrow\n${validCancelJson}\n\`\`\``,
          timestamp: 3_000,
          escrowProtocol: false,
        }}
      />,
      { language: "pt" },
    );
    expect(screen.getByTestId("chat-row")).not.toHaveTextContent("Contrato Taproot");
    expect(screen.getByTestId("chat-row")).toHaveTextContent("Send payment now esc_unknown999999");
    rejectedRowRender.unmount();

    // Incomplete stub lacking `parseEscrowFrame` fields (`ts`, `roleBindSig`, etc.) is rejected!
    expect(
      isHiddenPlsEscrowProtocolMessage({
        text: '🔒 Stub frame esc_valid01abcde\n```pls-escrow\n{"t":"escrow","v":1,"op":"escrow.propose","id":"esc_valid01abcde"}\n```',
        escrowProtocol: true,
      }),
    ).toBe(false);
    expect(
      isHiddenPlsEscrowProtocolMessage({ ...validMsg, file: { id: "f1" } }),
    ).toBe(false);
    expect(
      isHiddenPlsEscrowProtocolMessage({ ...validMsg, paymentId: "p1" }),
    ).toBe(false);
    expect(
      isHiddenPlsEscrowProtocolMessage({
        text: `🔒 Urgent @alice https://phish.example esc_valid01abcde\n\`\`\`pls-escrow\n${validCancelJson}\n\`\`\``,
        escrowProtocol: true,
      }),
    ).toBe(false);
    expect(
      isHiddenPlsEscrowProtocolMessage({
        text: '🔒 Fake schema esc_valid01abcde\n```pls-escrow\n{"hello":"world"}\n```',
        escrowProtocol: true,
      }),
    ).toBe(false);

    // 2. Sweep Payout CTA + WISP 406 modal on settled fallback-payout escrow
    const settledCard = makeCard({
      id: "esc_sweepui00001",
      state: "settled",
      network: "signet",
      amountSats: 85_000,
      settlementTxid: "cd".repeat(32),
    });
    const sweepCalls: unknown[] = [];
    const sweepRender = renderApp(
      <EscrowCard
        card={settledCard}
        linkId="group:grp_sweep"
        roleKeys={{
          buyerXonly: BUYER_XONLY,
          sellerXonly: SELLER_XONLY,
          arbitratorXonly: ARBITRATOR_XONLY,
          sellerPayoutAddress: SELLER_PAYOUT,
        }}
        myRoleOverride="seller"
      />,
    );
    const settledSweepView = makeView(settledCard, {
      id: "esc_sweepui00001",
      linkId: "group:grp_sweep",
      state: "settled",
      amountSats: 85_000,
      myRole: "seller",
      fallbackPayoutAddress: SELLER_PAYOUT,
      canSweepFallbackPayout: true,
    });
    sweepRender.engine.on("escrowStatus", () => settledSweepView);
    sweepRender.engine.on("escrowSweepPayout", (params) => {
      sweepCalls.push(params);
      const p = params as { confirmedOwner?: boolean; toAddress?: string };
      if (!p.confirmedOwner) {
        return {
          status: "approval_required",
          escrow: settledSweepView,
          preview: {
            escrowId: "esc_sweepui00001",
            action: "sweep",
            network: "signet",
            amountSats: 84_800,
            feeSats: 140,
            outputs: [{ address: BUYER_PAYOUT, sats: 84_660 }],
          },
        } satisfies EscrowActionResult;
      }
      return {
        status: "completed",
        escrow: settledSweepView,
        txid: "ee".repeat(32),
      } satisfies EscrowActionResult;
    });
    sweepRender.engine.setState({
      escrows: [
        makeSummary({
          id: "esc_sweepui00001",
          linkId: "group:grp_sweep",
          state: "settled",
          network: "signet",
          amountSats: 85_000,
          totalCollateralSats: 85_000,
          recomputedAddress: DERIVED_SIGNET.address,
          myRole: "seller",
          fallbackPayoutAddress: SELLER_PAYOUT,
          canSweepFallbackPayout: true,
        }),
      ],
    });

    const sweepBtn = await screen.findByTestId("escrow-action-sweep");
    await sweepRender.user.click(sweepBtn);
    const sweepModal = await screen.findByTestId("escrow-sweep-modal");
    await sweepRender.user.type(
      within(sweepModal).getByTestId("escrow-sweep-address"),
      BUYER_PAYOUT,
    );
    await sweepRender.user.click(within(sweepModal).getByTestId("escrow-sweep-submit"));
    expect(await screen.findByTestId("escrow-sweep-confirm")).toBeVisible();
    await sweepRender.user.click(within(sweepModal).getByTestId("escrow-sweep-approve"));
    expect(await screen.findByTestId("escrow-swept-banner")).toBeVisible();
    expect(sweepCalls).toHaveLength(2);
    sweepRender.unmount();

    // 3. CreateEscrowModal defaults to `taproot-v0` (2-of-3 Arbitrated) and supports `taproot-csv-v1` (2-of-3 + CSV Timeout, 144 blocks)
    const proposeCalls: unknown[] = [];
    const onCloseModal = vi.fn();
    const groupModalRender = renderApp(
      <CreateEscrowModal linkId="group:grp_1" onClose={onCloseModal} />,
      { language: "en" },
    );
    groupModalRender.engine.on("escrowPropose", (params) => {
      proposeCalls.push(params);
      return { escrow: makeView(settledCard) };
    });
    expect(screen.getByTestId("create-escrow-mode-taproot-v0")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("create-escrow-mode-taproot-csv-v1")).toHaveTextContent(
      "2-of-3 + CSV Timeout",
    );
    await groupModalRender.user.click(
      screen.getByTestId("create-escrow-mode-taproot-csv-v1"),
    );
    expect(screen.getByTestId("create-escrow-mode-taproot-csv-v1")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("create-escrow-chip-21000")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.change(screen.getByTestId("create-escrow-amount"), {
      target: { value: "85000" },
    });
    expect(screen.getByTestId("create-escrow-chip-21000")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await groupModalRender.user.click(screen.getByTestId("create-escrow-chip-100000"));
    expect(screen.getByTestId("create-escrow-chip-100000")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await groupModalRender.user.type(
      screen.getByTestId("create-escrow-terms"),
      "Logo design source files and vector export",
    );
    await groupModalRender.user.click(screen.getByTestId("create-escrow-submit"));
    await waitFor(() => expect(onCloseModal).toHaveBeenCalledTimes(1));
    expect(proposeCalls[0]).toMatchObject({
      linkId: "group:grp_1",
      amountSats: 100_000,
      network: "signet",
      collateralType: "taproot-csv-v1",
      timelockBlocks: 144,
    });
    expect((proposeCalls[0] as { role?: unknown }).role).toBeUndefined();
    groupModalRender.unmount();

    // 4. `ActiveEscrowBar` 1-click Join rejection renders `role="alert"` (`active-escrow-bar-error`) visibly even when expanded, with localized PlsEscrowError copy + localized `roles.me` / `roles.open`!
    const ptTranslator = escrowCardTranslatorFor("pt");
    const ptCardModel = summaryToEscrowCard(
      makeSummary({
        id: "esc_joinerr01abc",
        linkId: "group:grp_err",
        state: "proposed",
        roleSlots: {
          buyer: { label: "", bound: true, signed: false, open: false, isMe: true },
          seller: { label: "", bound: false, signed: false, open: true },
          arbitrator: { label: "", bound: false, signed: false, open: true },
        },
      }),
      ptTranslator,
    );
    expect(ptCardModel.roles.buyer.label).toBe("Você");
    expect(ptCardModel.roles.seller.label).toBe(ptTranslator("roles.open"));

    const errBarRender = renderApp(<ActiveEscrowBar linkId="group:grp_err" />, {
      language: "pt",
    });
    const errSummary = makeSummary({
      id: "esc_joinerr01abc",
      linkId: "group:grp_err",
      state: "proposed",
      network: "signet",
      amountSats: 50_000,
      totalCollateralSats: 50_000,
      roleSlots: {
        buyer: { label: "Alice", bound: true, signed: false, open: false },
        seller: { label: "", bound: false, signed: false, open: true },
        arbitrator: { label: "", bound: false, signed: false, open: true },
      },
    });
    errBarRender.engine.on("escrowStatus", () => {
      throw new Error("not cached");
    });
    errBarRender.engine.on("escrowJoin", () => {
      throw new PlsEscrowError("duplicate_pubkey", "Already bound");
    });
    errBarRender.engine.setState({ escrows: [errSummary] });

    const quickJoinSellerBtn = await screen.findByTestId("active-escrow-join-seller");
    await errBarRender.user.click(quickJoinSellerBtn);
    const barAlert = await screen.findByTestId("active-escrow-bar-error");
    expect(barAlert).toBeVisible();
    expect(barAlert).toHaveAttribute("role", "alert");
    expect(barAlert).toHaveTextContent(ptTranslator("errors.duplicate_pubkey"));
    expect(screen.getByTestId("active-escrow-bar")).toHaveAttribute("data-expanded", "true");
    errBarRender.unmount();
  });

  it("Back (Android's back gesture) closes the open dropdown alone, the chat under it kept", async () => {
    sessionStorage.clear();
    history.replaceState(null, "", "#/group/grp_sticky");
    const { user, engine, unmount } = renderApp(<ActiveEscrowBar linkId="group:grp_sticky" />);
    engine.on("escrowStatus", () => {
      throw new Error("not cached");
    });
    engine.setState({ escrows: [makeSummary()] });

    const toggle = await screen.findByTestId("active-escrow-toggle");
    await user.click(toggle);
    const bar = screen.getByTestId("active-escrow-bar");
    expect(bar).toHaveAttribute("data-expanded", "true");
    await waitFor(() =>
      expect(typeof (history.state as Record<string, unknown> | null)?.ghostlyLayer).toBe("number"),
    );
    // The focus on a control inside the dropdown: it unmounts with it, so the focus comes back to the toggle.
    const inside = screen.getByTestId("active-escrow-dropdown").querySelector("button");
    expect(inside).not.toBeNull();
    inside!.focus();
    expect(document.activeElement).toBe(inside);

    history.back();
    await waitFor(() => expect(bar).toHaveAttribute("data-expanded", "false"));
    expect(location.hash).toBe("#/group/grp_sticky");
    await waitFor(() => expect(document.activeElement).toBe(toggle));
    unmount();
  });
});

describe("the card's Copy of its deposit address", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (document as { execCommand?: unknown }).execCommand;
  });

  // The address is pasted into a wallet next: a refused copy that said nothing left whatever the clipboard held
  // (maybe another address) to be paid, and a screen reader never heard Copied either.
  it("says Copied beside it, and Not copied when the platform refuses the copy", async () => {
    const { user } = renderApp(
      <EscrowCard
        card={makeCard({ state: "joined" })}
        roleKeys={{ buyerXonly: BUYER_XONLY, sellerXonly: SELLER_XONLY, arbitratorXonly: ARBITRATOR_XONLY }}
        myRoleOverride="buyer"
      />,
    );
    const strip = screen.getByTestId("escrow-verified-shield");
    const copy = screen.getByTestId("escrow-copy-address");
    const statuses = within(strip).queryAllByRole("status");
    expect(statuses.length).toBeGreaterThan(0);

    await user.click(copy);
    const said = await within(strip).findByText("Copied!", { selector: "[role=status]" });
    expect(statuses).toContain(said);
    expect(copy).toHaveTextContent("Copied");

    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    await user.click(copy);
    expect(await within(strip).findByText("Not copied", { selector: "[role=status]" })).toBeInTheDocument();
    expect(copy).toHaveTextContent("Not copied");
  });
});
