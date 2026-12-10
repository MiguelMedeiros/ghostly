// covers: wallet.cashu.receive-token
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { engineText } from "@ghostly/core";
import { TEST_MINTS } from "@ghostly/browser/shared/mints";
import { CashuWallet } from "../../components/wallet/CashuWallet";
import { networkState } from "../../components/walletCardData";
import { servicesPlatform, type WalletNetwork, type WalletPlatform, type WalletState } from "../../lib/platform";
import type { Language } from "../../lib/settings";
import { walletView } from "../fakeEngine";
import { mint } from "../payments/fixtures";
import { renderApp } from "../render";

describe("a Cashu card's error is said in the card's own money", () => {
  /**
   * The engine's English says "sats" on every network. The card's amount field said "test sats" on a Testnet wallet,
   * and the error under it, from the same operation, said "sats": the card's operations never told the error its
   * network.
   */
  const REAL_MINT = "https://mint.minibits.cash/Bitcoin";
  // Any text Send reads as a token (see cashuRedeemNetwork.test.tsx).
  const TOKEN = "cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIGiYWlIAJofKTJT5B5hcIGkYWEBYXN4QDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMGFjWCECAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

  const refused = async (card: WalletNetwork, refusal: string, language: Language = "en") => {
    const own = card === "testnet" ? TEST_MINTS[0] : REAL_MINT;
    const state = networkState(walletView({ mode: card, mints: [mint(own, 5_000)], balance: 5_000 }) as WalletState, card);
    const methods: Partial<WalletPlatform> = {
      receiveToken: async () => { throw new Error(refusal); },
      inspectCashu: async () => ({ kind: "token", mint: own, amount: 8, unit: "sat", accepted: true }),
    };
    const wallet: WalletPlatform = Object.assign(Object.create(servicesPlatform!.wallet), methods);
    const { user, unmount } = renderApp(<CashuWallet wallet={wallet} state={state} rail="cashu" onOpenCashu={() => {}} />, { language });
    await user.click(screen.getByTestId("wallet-send"));
    await user.click(screen.getByTestId("wallet-pay-input"));
    await user.paste(TOKEN);
    await user.click(screen.getAllByRole("button").find((button) => button.getAttribute("type") === "submit")!);
    const text = (await screen.findByTestId("wallet-error")).textContent;
    unmount();
    return text;
  };

  it("on a Testnet card: test sats, as its amount field says", async () => {
    expect(await refused("testnet", "Amounts above 1000000 sats are not supported")).toContain("Amounts above 1,000,000 test sats are not supported");
    expect(await refused("testnet", "Not enough sats in your wallet: 9998 sats leave room for the fee")).toContain("Not enough test sats in your wallet: 9,998 leave room for the fee");
    expect(await refused("testnet", "Amounts above 1000000 sats are not supported", "pt")).toContain("1.000.000 sats de teste");
    // A token the mint's fee takes whole.
    expect(await refused("testnet", engineText("ecashFeeTakesAll", { amount: "2" }))).toContain("The mint keeps all 2 test sats of this ecash");
  });

  it("on a Mainnet card: sats, as before", async () => {
    const text = await refused("mainnet", "Amounts above 1000000 sats are not supported");
    expect(text).toContain("Amounts above 1,000,000 sats are not supported");
    expect(text).not.toContain("test sats");
  });
});
