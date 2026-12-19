import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { WalletInstanceView, WalletOffer } from "@ghostly/browser/shared/types";
import { Wallet } from "../../pages/Wallet";
import { walletView } from "../fakeEngine";
import { renderApp } from "../render";
import { mint, TEST_MINT } from "../payments/fixtures";

// covers: wallet.instances.create

/*
 * What a screen reader hears while a wallet is made: each line once, when it starts, from a live region that was on the
 * page, empty, before it. One added with its text already in it is often not read.
 */

const made = (type: WalletInstanceView["type"], network: WalletInstanceView["network"]): WalletInstanceView => ({ id: `${type}:${network}`, type, network, config: {} });
const offers = (): WalletOffer[] => (["cashu", "arkade", "usdt"] as const).flatMap((type) => (["mainnet", "testnet"] as const).map((network) => ({ type, network, available: true })));

/** A creation the test finishes itself. */
function slow(engine: ReturnType<typeof renderApp>["engine"]) {
  let settle!: (made: WalletInstanceView) => void;
  engine.on("walletCreate", () => new Promise<WalletInstanceView>((resolve) => { settle = resolve; }));
  return (outcome: WalletInstanceView) => act(async () => { settle(outcome); });
}
/** The polite live regions on the page, by the text they say now. */
const saying = (text: string) => screen.queryAllByRole("status").find((region) => region.textContent === text);

describe("New wallet's progress", () => {
  it("is said, line by line, by a live region there before it starts", async () => {
    const { user, engine } = renderApp(<Wallet />);
    engine.update({ wallet: walletView({ mints: [mint(TEST_MINT, 5)], balance: 5, offers: offers() }) });
    const finish = slow(engine);
    await user.click(await screen.findByTestId("wallet-add"));
    const before = screen.queryAllByRole("status");

    await user.click(screen.getByTestId("new-wallet-type-arkade"));
    const said = saying("Making your Testnet Ark wallet. Nothing is saved until its server answers. Creating keys…");
    expect(said).toBeDefined();
    expect(before).toContain(said);
    // The steps on screen are not a second region saying it all again.
    expect(screen.getByTestId("new-wallet-progress")).not.toHaveAttribute("role");
    expect(screen.getByTestId("new-wallet-progress")).not.toHaveAttribute("aria-live");
    // The next step: its line alone, in the same region.
    await waitFor(() => expect(said?.textContent).toBe("Reaching the Ark server…"));
    await finish(made("arkade", "testnet"));
    expect(said?.textContent).toBe("Your Testnet Ark wallet is ready.");
  });
});

describe("Start on Testnet's progress", () => {
  it("is said by a live region there before it starts, and emptied when it ends", async () => {
    const { user, engine } = renderApp(<Wallet />);
    engine.update({ wallet: walletView({ offers: offers() }) });
    const finish = slow(engine);
    await screen.findByTestId("wallet-first");
    const before = screen.queryAllByRole("status");

    await user.click(screen.getByTestId("wallet-first-testnet"));
    const said = saying("Creating your wallets and checking their servers…");
    expect(said).toBeDefined();
    expect(before).toContain(said);
    // The line on screen is hidden from screen readers: they find the same words in that region.
    expect(screen.getByTestId("wallet-first-progress").closest("[aria-hidden=true]")).not.toBeNull();
    await finish(made("cashu", "testnet"));
    await finish(made("usdt", "testnet"));
    await finish(made("arkade", "testnet"));
    await waitFor(() => expect(screen.queryByTestId("wallet-first-progress")).toBeNull());
  });
});
