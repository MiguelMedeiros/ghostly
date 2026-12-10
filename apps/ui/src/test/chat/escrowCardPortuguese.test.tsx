// covers: payments.escrow.card, app.i18n
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  PlsEscrowError,
  derivePlsEscrowTaproot,
  escrowXonlyPubkeyFromSecret,
  type EscrowCard as EscrowCardModel,
  type EscrowErrorCode,
  type EscrowState,
} from "@ghostly/core";
import type { EscrowView } from "@ghostly/browser/engine/escrowOps";
import { EscrowCard } from "../../components/EscrowCard";
import {
  escrowCardTranslatorFor,
  loadEscrowCardLocale,
  localizeEscrowError,
  useEscrowCardI18n,
} from "../../components/escrowCard/i18n";
import enCard from "../../components/escrowCard/i18n/en.json";
import ptCard from "../../components/escrowCard/i18n/pt.json";
import { useT } from "../../contexts/I18nContext";
import { useSettings } from "../../contexts/SettingsContext";
import enStudio from "../../miniapps/plsEscrowStudio/i18n/en.json";
import ptStudio from "../../miniapps/plsEscrowStudio/i18n/pt.json";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// The escrow card and the PLS Escrow Studio in Brazilian Portuguese: what the card says in each state, its error lines,
// and a live switch from English, with no English line and no raw key left on screen.

await loadEscrowCardLocale("pt");

function flat(obj: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out.set(key, v);
    else flat(v, key, out);
  }
  return out;
}
const placeholders = (s: string) => [...new Set(s.match(/\{\{\w+\}\}/g) ?? [])].sort();

/** English phrases (two words or more) of the card's strings that Portuguese says otherwise: none may show in pt. */
const ENGLISH_ONLY = (() => {
  const en = flat(enCard);
  const pt = flat(ptCard);
  const out = new Set<string>();
  for (const [key, value] of en) {
    if (pt.get(key) === value) continue;
    for (const part of value.split(/\{\{\w+\}\}/)) {
      const phrase = part.trim();
      if (phrase.length >= 8 && /[A-Za-z]{3,}\s+[A-Za-z]{2,}/.test(phrase)) out.add(phrase);
    }
  }
  return [...out];
})();
const RAW_KEY = /\b(?:actions|bar|card|cosign|create|dispute|errors|fund|join|network|ownerApproval|roles|state|sweep)\.[a-z][A-Za-z_]+\b/;

/** Every line and label on screen, but the ones marked not to translate (addresses, hashes, an engine reason). */
function shownText(): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let n: Node | null = walker.currentNode; n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      const text = n.textContent?.trim();
      if (text && !n.parentElement?.closest("[translate=no],textarea")) out.push(text);
    } else {
      for (const attr of ["aria-label", "title", "placeholder"]) {
        const value = (n as Element).getAttribute(attr);
        if (value) out.push(value);
      }
    }
  }
  return out;
}

function expectNoEnglish(where: string) {
  for (const line of shownText()) {
    expect(line, `${where}: raw key`).not.toMatch(RAW_KEY);
    const english = ENGLISH_ONLY.find((phrase) => line.includes(phrase));
    expect(english, `${where}: "${line}"`).toBeUndefined();
  }
}

const BUYER_XONLY = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x11));
const SELLER_XONLY = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x22));
const ARBITRATOR_XONLY = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x33));
const ATTACKER_XONLY = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x44));
const ALL_KEYS = { buyerXonly: BUYER_XONLY, sellerXonly: SELLER_XONLY, arbitratorXonly: ARBITRATOR_XONLY };
const TERMS_HASH = "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e";
const SPEC = {
  ...ALL_KEYS,
  quorum: 1,
  termsHash: TERMS_HASH,
  amountSats: 85_000,
  sellerBondSats: 0,
  timelockBlocks: 0,
  collateralType: "taproot-v0" as const,
  network: "signet" as const,
};
const ADDRESS = derivePlsEscrowTaproot(SPEC).address;
const SPOOFED = derivePlsEscrowTaproot({ ...SPEC, sellerXonly: ATTACKER_XONLY }).address;

function makeCard(overrides: Partial<EscrowCardModel> = {}): EscrowCardModel {
  return {
    kind: "escrow",
    id: "esc_pt01abcdef",
    title: "Logo",
    state: "joined",
    network: "signet",
    collateralType: "taproot-v0",
    amountSats: 85_000,
    termsHash: TERMS_HASH,
    address: ADDRESS,
    roles: {
      buyer: { label: "Ana", signed: true },
      seller: { label: "Bia", signed: true },
      arbitrator: { label: "Caio", signed: true },
    },
    confirmations: 0,
    minConfirmations: 1,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

const STATES: readonly EscrowState[] = [
  "proposed",
  "joined",
  "funded_mempool",
  "funded_confirmed",
  "settling",
  "disputed",
  "settled",
  "cancelled",
];

// Every code the engine and the payout check throw (`EscrowErrorCode`): a new one fails to compile here until listed.
const CODES = [
  "mainnet_disabled",
  "unknown_network",
  "network_mismatch",
  "invalid_pubkey",
  "duplicate_pubkey",
  "invalid_quorum",
  "invalid_terms_hash",
  "dust_amount",
  "amount_out_of_range",
  "invalid_timelock",
  "invalid_collateral_type",
  "address_mismatch",
  "invalid_address",
  "address_in_use",
  "invalid_signature",
  "incomplete_signatures",
  "invalid_psbt_or_tx",
  "foreign_utxo",
  "mismatched_outputs",
  "fee_below_relay_floor",
  "fee_above_cap",
  "invalid_frame",
  "invalid_transition",
] as const satisfies readonly EscrowErrorCode[];
const everyCodeListed: Exclude<EscrowErrorCode, (typeof CODES)[number]> extends never ? true : false = true;

describe("escrow card and PLS Escrow Studio in Brazilian Portuguese", () => {
  it("has every English key, placeholder and plural in Portuguese", () => {
    for (const [en, pt] of [
      [flat(enCard), flat(ptCard)],
      [flat(enStudio), flat(ptStudio)],
    ] as const) {
      expect([...pt.keys()].sort()).toEqual([...en.keys()].sort());
      for (const [key, value] of en) {
        expect(placeholders(pt.get(key) ?? ""), key).toEqual(placeholders(value));
      }
    }
  });

  it("says every engine error code in Portuguese, never the engine's English reason", () => {
    expect(everyCodeListed).toBe(true);
    const pt = escrowCardTranslatorFor("pt");
    for (const code of CODES) {
      const said = localizeEscrowError(new PlsEscrowError(code, "Some engine reason in English"), pt);
      expect(said, code).toBe(pt(`errors.${code}`));
    }
  });

  it("shows every state, to each role and to an onlooker, in Portuguese only", async () => {
    for (const state of STATES) {
      for (const role of ["buyer", "seller", "arbitrator", undefined] as const) {
        const view = renderApp(
          <EscrowCard
            card={makeCard({
              state,
              address: state === "proposed" ? undefined : ADDRESS,
              ...(state === "settled" && { settlementTxid: "ab".repeat(32) }),
            })}
            roleKeys={state === "proposed" ? { buyerXonly: BUYER_XONLY } : ALL_KEYS}
            myRoleOverride={role}
          />,
          { language: "pt" },
        );
        await act(async () => {});
        expectNoEnglish(`${state} as ${role ?? "onlooker"}`);
        view.unmount();
      }
    }
  });

  it("warns of a mismatched or unverifiable address in Portuguese", () => {
    for (const [why, card, keys] of [
      ["address of other keys", makeCard({ address: SPOOFED }), ALL_KEYS],
      ["a Mainnet address", makeCard({ address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq" }), ALL_KEYS],
      ["fewer than 3 keys", makeCard({ state: "funded_confirmed" }), { buyerXonly: BUYER_XONLY }],
    ] as const) {
      const view = renderApp(<EscrowCard card={card} roleKeys={keys} myRoleOverride="buyer" />, { language: "pt" });
      expect(screen.getByTestId("escrow-mismatch-banner"), why).toHaveTextContent(ptCard.card.mismatchTitle);
      expectNoEnglish(why);
      view.unmount();
    }
  });

  it("says the dispute form's own errors in Portuguese", async () => {
    const card = makeCard({ state: "funded_confirmed", confirmations: 2 });
    const { user } = renderApp(<EscrowCard card={card} roleKeys={ALL_KEYS} myRoleOverride="buyer" />, { language: "pt" });
    await user.click(await screen.findByTestId("escrow-action-dispute"));
    const modal = screen.getByTestId("escrow-dispute-modal");

    await user.click(within(modal).getByTestId("escrow-dispute-submit"));
    expect(within(modal).getByTestId("escrow-dispute-error")).toHaveTextContent(ptCard.dispute.errorReasonRequired);

    await user.type(within(modal).getByTestId("escrow-dispute-hash-input"), "abc");
    await user.click(within(modal).getByTestId("escrow-dispute-hash-add"));
    expect(within(modal).getByTestId("escrow-dispute-error")).toHaveTextContent(ptCard.dispute.errorHashFormat);
    expectNoEnglish("dispute form");
  });

  it("says a wallet that cannot pay the deposit in Portuguese", async () => {
    const card = makeCard({ state: "joined" });
    const joined: EscrowView = {
      id: card.id,
      linkId: "group:grp_pt",
      title: card.title,
      state: "joined",
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: 85_000,
      sellerBondSats: 0,
      totalCollateralSats: 85_000,
      minConfirmations: 1,
      confirmations: 0,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      recomputedAddress: ADDRESS,
      addressMismatch: false,
      myRole: "buyer",
      roles: {
        buyer: { peer: "peer_buyer", xonly: BUYER_XONLY },
        seller: { peer: "peer_seller", xonly: SELLER_XONLY },
        arbitrator: { peer: "peer_arb", xonly: ARBITRATOR_XONLY },
      },
      verifiedUtxos: [],
      explorerUrls: [],
      rejectedFrames: 0,
      updatedAt: 1_760_000_000_000,
    };
    const { user, engine } = renderApp(<EscrowCard card={card} linkId="group:grp_pt" />, { language: "pt" });
    engine.setState({ links: [linkView()], groups: [] });
    engine.on("escrowStatus", () => joined);
    const reasons = [
      `No Testnet on-chain Bitcoin source connected and no --tx-hex provided; fund ${ADDRESS} with 85000 test sats on signet`,
      "Your Bitcoin source is on testnet4, not signet",
    ];
    engine.on("escrowFund", () => {
      throw new Error(reasons.shift());
    });

    await user.click(await screen.findByTestId("escrow-action-fund"));
    const modal = screen.getByTestId("escrow-fund-modal");
    await user.click(within(modal).getByTestId("escrow-fund-wallet-btn"));
    expect(await within(modal).findByTestId("escrow-fund-error")).toHaveTextContent(ptCard.errors.no_wallet);

    await user.click(within(modal).getByTestId("escrow-fund-wallet-btn"));
    expect(await within(modal).findByText(/Sua carteira Bitcoin conectada não está na/)).toHaveTextContent("Signet");
    expectNoEnglish("fund sheet");
  });

  it("says a wallet's own error the way the app does in Portuguese", () => {
    let said = "";
    function Probe() {
      const { e } = useEscrowCardI18n();
      said = localizeEscrowError(new Error("Not enough confirmed sats: 1000 available, 9000 needed with the fee"), e, useT());
      return null;
    }
    renderApp(<Probe />, { language: "pt" });
    expect(said).not.toMatch(/Not enough confirmed sats/);
    expect(said).toMatch(/\d/);
  });

  it("changes from English to Portuguese while shown, leaving no English behind", async () => {
    function SwitchLanguage() {
      const { updateLanguage } = useSettings();
      return (
        <button type="button" data-testid="switch-to-pt" onClick={() => updateLanguage("pt")}>
          pt
        </button>
      );
    }
    const { user } = renderApp(
      <>
        <SwitchLanguage />
        <EscrowCard card={makeCard({ state: "joined" })} roleKeys={ALL_KEYS} myRoleOverride="buyer" />
      </>,
      { language: "en" },
    );
    expect(screen.getByTestId("escrow-card-state")).toHaveTextContent(enCard.state.joined);
    await user.click(screen.getByTestId("switch-to-pt"));
    expect(await screen.findByText(ptCard.state.joined)).toBeInTheDocument();
    expectNoEnglish("after the switch to pt");
  });
});
