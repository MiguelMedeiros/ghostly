// covers: wallet.instances.first-run
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { WalletOffer, WalletSetupView } from "@ghostly/browser/shared/types";
import { Wallet } from "../../pages/Wallet";
import { walletView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * What a screen reader hears of a new profile's Mainnet wallets being made on the Wallet page: "Setting up…" once, from
 * a live region that was on the page, empty, before it; a failure once, by its own alert, without Try again and Skip
 * read along. The rows sat in a polite region, which read the whole row again after the alert, buttons included.
 */

const offers = (): WalletOffer[] => (["cashu", "usdt"] as const).flatMap((type) => (["mainnet", "testnet"] as const).map((network) => ({ type, network, available: true })));
const failed = (...types: ("cashu" | "usdt")[]): WalletSetupView["failed"] =>
  types.map((type) => ({ type, network: "mainnet", reason: `Could not reach ${type === "cashu" ? "mint.example" : "rpc.example"}` }));

function setup(view: WalletSetupView) {
  const rendered = renderApp(<Wallet />);
  const show = (next: WalletSetupView) => act(() => { rendered.engine.update({ wallet: walletView({ offers: offers(), setup: next }) }); });
  show(view);
  return { ...rendered, show };
}

/** A live region around `element`, other than its own role: what would read it out a second time. */
const liveAround = (element: HTMLElement) => element.parentElement?.closest("[aria-live], [role=status], [role=log], [role=alert]") ?? null;
const saying = (text: string) => screen.queryAllByRole("status").find((region) => region.textContent === text);

describe("the Wallet page's setup of a new profile's wallets", () => {
  it("says Setting up from a live region there before it runs, and the line on screen not again", async () => {
    const { show } = setup({ running: false, failed: [] });
    await screen.findByTestId("wallet-first");
    const before = screen.queryAllByRole("status");

    show({ running: true, failed: [] });
    expect(await screen.findByTestId("wallet-setup-progress")).toHaveTextContent("Setting up your Mainnet wallets…");
    const said = saying("Setting up your Mainnet wallets…");
    expect(said).toBeDefined();
    expect(before).toContain(said);
    expect(screen.getByTestId("wallet-setup-progress").closest("[aria-hidden=true]")).not.toBeNull();

    // It failed: the line is said no more, and the failure says itself.
    show({ running: false, failed: failed("cashu") });
    await screen.findByTestId("wallet-setup-error-cashu");
    expect(said).toBeInTheDocument();
    expect(said?.textContent).toBe("");
  });

  it("says a failure once, by its alert alone, without Try again and Skip", async () => {
    setup({ running: false, failed: failed("cashu", "usdt") });
    for (const type of ["cashu", "usdt"]) {
      const notice = await screen.findByTestId(`wallet-setup-error-${type}`);
      expect(notice).toHaveAttribute("role", "alert");
      expect(liveAround(notice)).toBeNull();
      expect(within(notice).queryByRole("button", { name: /Try again|Skip/ })).toBeNull();
    }
    expect(screen.getByTestId("wallet-setup")).not.toHaveAttribute("aria-live");
  });

  it("says a refused Try again once, by its alert alone", async () => {
    const { user, engine } = setup({ running: false, failed: failed("cashu") });
    engine.on("walletSetupRetry", () => { throw new Error("Could not reach mint.example"); });
    await user.click(await screen.findByTestId("wallet-setup-retry-cashu"));
    const notice = await screen.findByTestId("wallet-setup-action-error");
    expect(notice).toHaveAttribute("role", "alert");
    await waitFor(() => expect(liveAround(notice)).toBeNull());
  });
});
