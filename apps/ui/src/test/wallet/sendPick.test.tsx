import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import { bech32m } from "@scure/base";
import type { WalletView } from "@ghostly/browser/shared/types";
import { BitcoinWalletPanel } from "../../components/BitcoinWalletPanel";
import { WalletTotals } from "../../components/wallet/WalletTotals";
import { Wallet } from "../../pages/Wallet";
import { sendPick } from "../../components/sendPick";
import { walletCards } from "../../components/walletCardData";
import { servicesPlatform, type WalletPlatform, type WalletState } from "../../lib/platform";
import { walletView } from "../fakeEngine";
import { arkReady, barkReady, bitcoinSource, lightningSource, liveRegtestInvoice, mint, TEST_MINT } from "../payments/fixtures";
import { renderApp } from "../render";

// covers: wallet.send.pick-card

const REGTEST_BTC = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
const MAINNET_BTC = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
/** Arkade on a test network: version byte 0 and two 32-byte keys. */
const ARKADE = bech32m.encode("tark", bech32m.toWords(new Uint8Array(65).fill(7, 1)), 1023);

/**
 * A Testnet deck: Cashu (500), a Lightning card with its own node (2,000), Ark (5,000), Bark (3,000) and on-chain
 * Bitcoin (10,000 unless a test says otherwise).
 */
const testnet = (patch: Partial<WalletView> = {}) => walletView({
  mode: "testnet", mints: [mint(TEST_MINT, 500)], balance: 500,
  lightning: lightningSource({ mode: "testnet", network: "regtest", read: true, balance: 2_000 }),
  ark: arkReady({ read: true }), bark: barkReady({ read: true }),
  bitcoin: bitcoinSource({ mode: "testnet", network: "regtest", read: true, balance: 10_000 }),
  ...patch,
}) as WalletState;
const pick = (state: WalletState, text: string, amount?: number) => sendPick(state, "testnet", walletCards(state), text, amount);
/** Each card offered as `id ready enough`, in order. */
const offered = (p: ReturnType<typeof sendPick>) => p.choices.map((c) => `${c.id} ${c.ready ?? "?"}${c.enough === undefined ? "" : c.enough ? " enough" : " short"}`);

describe("which card pays what Send on the Bitcoin total was given", () => {
  it("an invoice: the Lightning card first (the rail it asks for), then Cashu, which pays through the mints; the one holding enough is picked", () => {
    const state = testnet();
    const small = pick(state, liveRegtestInvoice(400));
    expect(small.named).toBe(400);
    expect(offered(small)).toEqual(["lightning:testnet 2000 enough", "cashu:testnet 500 enough"]);
    expect(small.picked).toBe("lightning:testnet");
    // More than Cashu holds: only the Lightning node has enough.
    expect(offered(pick(state, liveRegtestInvoice(1_500)))).toEqual(["lightning:testnet 2000 enough", "cashu:testnet 500 short"]);
    // Neither holds enough: the first stays picked, said to be short.
    const none = pick(state, liveRegtestInvoice(5_000));
    expect(offered(none)).toEqual(["lightning:testnet 2000 short", "cashu:testnet 500 short"]);
    expect(none.picked).toBe("lightning:testnet");
    const short = pick(testnet({ lightning: lightningSource({ mode: "testnet", network: "regtest", read: true, balance: 100 }) }), liveRegtestInvoice(400));
    expect(offered(short)).toEqual(["lightning:testnet 100 short", "cashu:testnet 500 enough"]);
    expect(short.picked).toBe("cashu:testnet");
  });

  it("an on-chain address is the Bitcoin card's, an Ark address its own Ark's: the cards that would refuse it are not offered", () => {
    const state = testnet();
    expect(offered(pick(state, REGTEST_BTC, 2_000))).toEqual(["bitcoin:testnet 10000 enough"]);
    expect(offered(pick(state, REGTEST_BTC, 20_000))).toEqual(["bitcoin:testnet 10000 short"]);
    expect(pick(state, REGTEST_BTC).named).toBeUndefined();
    expect(offered(pick(state, ARKADE, 1_000))).toEqual(["arkade:testnet 5000 enough"]);
    // Another network's address, or nothing a card pays: no card, nothing picked.
    expect(pick(state, MAINNET_BTC, 1_000)).toEqual({ choices: [] });
    expect(pick(state, "hello", 1_000)).toEqual({ choices: [] });
  });

  it("a link with an address and a Lightning leg: the address first, and Lightning when the Bitcoin card does not hold enough", () => {
    const link = `bitcoin:${REGTEST_BTC}?amount=0.00001&lightning=${liveRegtestInvoice(1_000)}`;
    const both = pick(testnet(), link);
    expect(both.named).toBe(1_000);
    expect(offered(both)).toEqual(["bitcoin:testnet 10000 enough", "lightning:testnet 2000 enough", "cashu:testnet 500 short"]);
    expect(both.picked).toBe("bitcoin:testnet");
    const poor = pick(testnet({ bitcoin: bitcoinSource({ mode: "testnet", network: "regtest", read: true, balance: 300 }) }), link);
    expect(poor.picked).toBe("lightning:testnet");
  });

  it("only what is ready now counts: unconfirmed sats do not make a card hold enough, and an unread balance is not 0", () => {
    const unconfirmed = pick(testnet({ bitcoin: bitcoinSource({ mode: "testnet", network: "regtest", read: true, balance: 1_000, unconfirmed: 9_000 }) }), REGTEST_BTC, 5_000);
    expect(offered(unconfirmed)).toEqual(["bitcoin:testnet 1000 short"]);
    const unread = pick(testnet({ lightning: lightningSource({ mode: "testnet", network: "regtest", status: "connecting" }) }), liveRegtestInvoice(400));
    expect(offered(unread)).toEqual(["lightning:testnet ?", "cashu:testnet 500 enough"]);
    expect(unread.picked).toBe("cashu:testnet");
  });
});

describe("Send on the Bitcoin total", () => {
  it("shows the card it picked before anything is paid, lets the person change it, and hands the payment to that card", async () => {
    const state = testnet();
    const onSend = vi.fn();
    const { user } = renderApp(<WalletTotals state={state} network="testnet" cards={walletCards(state)} onSend={onSend} />);
    await user.click(screen.getByTestId("wallet-total-send-open"));
    const sheet = screen.getByTestId("wallet-total-send");
    expect(within(sheet).getByTestId("wallet-total-send-continue")).toBeDisabled();
    await user.click(within(sheet).getByTestId("wallet-total-send-to"));
    await user.paste(liveRegtestInvoice(400));
    expect(within(sheet).getByTestId("wallet-total-send-named")).toHaveTextContent("400");
    expect(within(sheet).getByTestId("wallet-total-send-card")).toHaveAttribute("data-card", "lightning:testnet");
    await user.click(within(sheet).getByTestId("wallet-total-send-pick"));
    await user.click(screen.getByRole("option", { name: /Cashu/ }));
    expect(within(sheet).getByTestId("wallet-total-send-card")).toHaveAttribute("data-card", "cashu:testnet");
    await user.click(within(sheet).getByTestId("wallet-total-send-continue"));
    expect(onSend).toHaveBeenCalledWith("cashu:testnet", { text: liveRegtestInvoice(400) });
    expect(screen.queryByTestId("wallet-total-send")).not.toBeInTheDocument();
  });

  it("asks the amount when the destination names none, warns when the picked card holds less, and says when no card pays it", async () => {
    const state = testnet();
    const onSend = vi.fn();
    const { user } = renderApp(<WalletTotals state={state} network="testnet" cards={walletCards(state)} onSend={onSend} />);
    await user.click(screen.getByTestId("wallet-total-send-open"));
    await user.click(screen.getByTestId("wallet-total-send-to"));
    await user.paste(MAINNET_BTC);
    expect(screen.getByTestId("wallet-total-send-none")).toBeInTheDocument();
    expect(screen.getByTestId("wallet-total-send-continue")).toBeDisabled();
    await user.clear(screen.getByTestId("wallet-total-send-to"));
    await user.paste(REGTEST_BTC);
    expect(screen.getByTestId("wallet-total-send-card")).toHaveAttribute("data-card", "bitcoin:testnet");
    await user.type(screen.getByTestId("wallet-total-send-amount"), "20000");
    expect(screen.getByTestId("wallet-total-send-short")).toBeInTheDocument();
    await user.clear(screen.getByTestId("wallet-total-send-amount"));
    await user.type(screen.getByTestId("wallet-total-send-amount"), "2000");
    expect(screen.queryByTestId("wallet-total-send-short")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("wallet-total-send-continue"));
    expect(onSend).toHaveBeenCalledWith("bitcoin:testnet", { text: REGTEST_BTC, amount: 2_000 });
  });

  it("on the Wallets page, Continue brings the picked card up with its Send filled in, once: coming back to it later starts empty", async () => {
    // The deck's switch plays nothing: happy-dom cancels its animations with an unhandled rejection.
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ reduceMotion: true }));
    const { user, engine } = renderApp(<Wallet />);
    engine.update({ wallet: walletView({ mode: "testnet", ark: arkReady({ read: true }), bitcoin: bitcoinSource({ mode: "testnet", network: "regtest", read: true, balance: 10_000 }) }) });
    const tab = await screen.findByTestId("wallet-network-testnet");
    if (tab.getAttribute("aria-selected") !== "true") await user.click(tab);
    await user.click(screen.getByTestId("wallet-total-send-open"));
    await user.click(screen.getByTestId("wallet-total-send-to"));
    await user.paste(REGTEST_BTC);
    await user.type(screen.getByTestId("wallet-total-send-amount"), "2000");
    await user.click(screen.getByTestId("wallet-total-send-continue"));
    const panel = await screen.findByTestId("bitcoin-wallet");
    expect(await within(panel).findByDisplayValue(REGTEST_BTC)).toBeInTheDocument();
    expect(within(panel).getByTestId("bitcoin-amount")).toHaveValue("2000");
    expect(engine.callsTo("preparePayment")).toEqual([]);
    await user.click(screen.getByTestId("wallet-card-arkade-testnet"));
    await screen.findByTestId("ark-wallet");
    await user.click(screen.getByTestId("wallet-card-bitcoin-testnet"));
    await screen.findByTestId("bitcoin-wallet");
    expect(screen.queryByDisplayValue(REGTEST_BTC)).not.toBeInTheDocument();
  });

  it("the card handed the payment opens its own Send filled in, and nothing is paid until its review", async () => {
    const state = walletView({ mode: "testnet", bitcoin: { mode: "testnet", status: "ready", network: "regtest", balance: 50_000, history: [], offered: [] } }) as WalletState;
    const { engine } = renderApp(<BitcoinWalletPanel wallet={servicesPlatform!.wallet as WalletPlatform} state={state} send={{ text: REGTEST_BTC, amount: 2_000, at: 1 }} />);
    expect(await screen.findByDisplayValue(REGTEST_BTC)).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Send" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("bitcoin-amount")).toHaveValue("2000");
    expect(engine.callsTo("preparePayment")).toEqual([]);
  });
});
