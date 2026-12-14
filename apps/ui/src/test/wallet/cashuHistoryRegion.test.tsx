import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TEST_MINTS } from "@ghostly/browser/shared/mints";
import { CashuWallet } from "../../components/wallet/CashuWallet";
import { networkState } from "../../components/walletCardData";
import { servicesPlatform, type WalletState } from "../../lib/platform";
import { walletView } from "../fakeEngine";
import { mint } from "../payments/fixtures";
import { renderApp } from "../render";

// covers: wallet.history, app.accessibility
describe("the Cashu card's History list is a named scroll region, and no tab stop while it is empty", () => {
  /**
   * The list scrolls past a few movements, so it takes the focus for the keys to scroll it. It was a plain <div> with an
   * aria-label: a screen reader names no element of no role, so the focus landed on a nameless box, and with nothing in
   * the history yet the Tab key still stopped on an empty one.
   */
  const TEST_MINT = TEST_MINTS[0];
  const open = async (history: WalletState["history"], language?: "pt") => {
    const state = networkState(walletView({ mints: [mint(TEST_MINT, 300)], balance: 300, history }) as WalletState, "testnet");
    const { user } = renderApp(<CashuWallet wallet={servicesPlatform!.wallet} state={state} rail="cashu" onOpenCashu={() => {}} />, language ? { language } : undefined);
    await user.click(screen.getByRole("tab", { name: language === "pt" ? "Histórico" : "History" }));
    return screen.getByTestId("wallet-history-list");
  };

  it("a history with movements is a region named History, focusable, holding its rows", async () => {
    const list = await open([{ id: "tx-1", kind: "ecash-in", amount: 100, fee: 0, timestamp: Date.now(), mint: TEST_MINT, note: "pizza" }]);
    const region = within(list).getByRole("region", { name: "History" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(within(region).getAllByTestId("wallet-tx")).toHaveLength(1);
  });

  it("in Portuguese the region's name is the language's", async () => {
    const list = await open([{ id: "tx-1", kind: "ecash-in", amount: 100, fee: 0, timestamp: Date.now(), mint: TEST_MINT }], "pt");
    expect(within(list).getByRole("region", { name: "Histórico" })).toBeInTheDocument();
  });

  it("an empty history says so and leaves nothing for the Tab key to stop on", async () => {
    const list = await open([]);
    expect(list).toHaveTextContent("Nothing yet");
    expect(within(list).queryByRole("region")).toBeNull();
    expect(list.querySelectorAll("[tabindex]")).toHaveLength(0);
  });
});
