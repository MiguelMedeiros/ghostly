import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TEST_MINTS } from "@ghostly/browser/shared/mints";
import { CashuOnchainSwapsList } from "../../components/wallet/CashuOnchainWithdraw";
import {
  detectCashuOnchainInput,
  onchainExplorerTxUrl,
  type CashuOnchainSwapItem,
} from "../../components/wallet/cashuOnchainRoute";
import { CashuWallet } from "../../components/wallet/CashuWallet";
import { networkState } from "../../components/walletCardData";
import {
  servicesPlatform,
  type CashuOnchainQuoteView,
  type PendingOnchainSwapView,
  type WalletNetwork,
  type WalletPlatform,
  type WalletState,
} from "../../lib/platform";
import { walletView } from "../fakeEngine";
import { REAL_MINT, mint } from "../payments/fixtures";
import { renderApp } from "../render";

// covers: wallet.cashu.onchain-swap.ui, payments.mainnet-confirm, wallet.history

const MAINNET_BECH32 = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const MAINNET_TAPROOT = "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0";
const MAINNET_P2PKH = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const MAINNET_P2SH = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";

const TESTNET_BECH32 = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const TESTNET_TAPROOT = "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c";
const REGTEST_BECH32 = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
const TESTNET_P2PKH = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
const TESTNET_P2SH = "2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc";

const SAMPLE_TXID = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

function makeBoltzQuote(
  network: WalletNetwork,
  destinationAddress: string,
  destinationSource: "explicit" | "bdk" = "explicit",
  receiveSats = 50_000,
): CashuOnchainQuoteView {
  const mintUrl = network === "testnet" ? TEST_MINTS[0]! : REAL_MINT;
  return {
    route: "boltz_reverse_swap",
    network,
    bitcoinNetwork: network === "testnet" ? "signet" : "bitcoin",
    mint: mintUrl,
    destinationAddress,
    destinationSource,
    feeRateSatPerVb: 4,
    quote: {
      route: "boltz_reverse_swap",
      totalCashuSats: receiveSats + 1_180,
      invoiceAmountSats: receiveSats + 1_050,
      onchainLockupSats: receiveSats + 440,
      netReceiveOnchainSats: receiveSats,
      boltzServiceFeeSats: 260,
      boltzLockupMinerFeeSats: 350,
      claimMinerFeeSats: 440,
      cashuMeltFeeReserveSats: 120,
      keysetInputFeeSats: 10,
      totalFeeSats: 1_180,
      totalFeePercent: 2.31,
    },
    summary: "50,000 sats via Boltz v2",
    requiresConfirmation: network === "mainnet",
  };
}

function makeNut05Quote(
  network: WalletNetwork,
  destinationAddress: string,
  receiveSats = 30_000,
): CashuOnchainQuoteView {
  const mintUrl = network === "testnet" ? TEST_MINTS[0]! : REAL_MINT;
  return {
    route: "nut05_onchain",
    network,
    bitcoinNetwork: network === "testnet" ? "signet" : "bitcoin",
    mint: mintUrl,
    destinationAddress,
    destinationSource: "explicit",
    feeRateSatPerVb: 2,
    quote: {
      route: "nut05_onchain",
      totalCashuSats: receiveSats + 310,
      invoiceAmountSats: receiveSats,
      onchainLockupSats: receiveSats,
      netReceiveOnchainSats: receiveSats,
      boltzServiceFeeSats: 0,
      boltzLockupMinerFeeSats: 0,
      claimMinerFeeSats: 0,
      cashuMeltFeeReserveSats: 300,
      keysetInputFeeSats: 10,
      totalFeeSats: 310,
      totalFeePercent: 1.02,
    },
    summary: "30,000 sats via NUT-05",
    nut05QuoteId: "nut05-q-1",
    nut05FeeIndex: 0,
    requiresConfirmation: network === "mainnet",
  };
}

function renderCashuCard(
  network: WalletNetwork,
  methods: Partial<WalletPlatform> = {},
  statePatch: Partial<WalletState> = {},
  balance = 120_000,
) {
  const mintUrl = network === "testnet" ? TEST_MINTS[0]! : REAL_MINT;
  const raw = walletView({
    mode: network,
    mints: [mint(mintUrl, balance)],
    balance,
    ...statePatch,
  }) as WalletState;
  const state = {
    ...networkState(raw, network),
    ...(statePatch.bitcoin ? { bitcoin: statePatch.bitcoin } : {}),
    ...(statePatch.pendingOnchainSwaps ? { pendingOnchainSwaps: statePatch.pendingOnchainSwaps } : {}),
    ...(statePatch.history ? { history: statePatch.history } : {}),
  };
  const wallet: WalletPlatform = Object.assign(Object.create(servicesPlatform!.wallet), methods);
  return renderApp(<CashuWallet wallet={wallet} state={state} rail="cashu" onOpenCashu={() => {}} />);
}

describe("Cashu Layer 1 Bitcoin address & BIP-21 detection", () => {
  it("recognizes standard Mainnet and Testnet Bitcoin L1 addresses and BIP-21 URIs while enforcing network isolation", () => {
    for (const addr of [MAINNET_BECH32, MAINNET_BECH32.toUpperCase(), MAINNET_TAPROOT, MAINNET_P2PKH, MAINNET_P2SH]) {
      const mainRes = detectCashuOnchainInput(addr, "mainnet");
      expect(mainRes.kind, addr).toBe("onchain");
      const testRes = detectCashuOnchainInput(addr, "testnet");
      expect(testRes, addr).toMatchObject({ kind: "network-mismatch", addressMode: "mainnet" });
    }

    for (const addr of [TESTNET_BECH32, TESTNET_BECH32.toUpperCase(), TESTNET_TAPROOT, REGTEST_BECH32, TESTNET_P2PKH, TESTNET_P2SH]) {
      const testRes = detectCashuOnchainInput(addr, "testnet");
      expect(testRes.kind, addr).toBe("onchain");
      const mainRes = detectCashuOnchainInput(addr, "mainnet");
      expect(mainRes, addr).toMatchObject({ kind: "network-mismatch", addressMode: "testnet" });
    }

    // BIP-21 URI with amount and message
    const bip21 = detectCashuOnchainInput(
      `bitcoin:${TESTNET_TAPROOT}?amount=0.0005&message=Cold%20storage`,
      "testnet",
    );
    expect(bip21).toMatchObject({
      kind: "onchain",
      address: TESTNET_TAPROOT,
      amountSat: 50_000,
      note: "Cold storage",
    });

    // Invalid bech32 checksum is flagged as invalid-address; arbitrary text stays none so Lightning/ecash error copy stays intact
    expect(detectCashuOnchainInput("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7k000000", "testnet").kind).toBe("invalid-address");
    expect(detectCashuOnchainInput("lnbc-not-an-invoice", "mainnet").kind).toBe("none");
    expect(detectCashuOnchainInput("hello world", "testnet").kind).toBe("none");
  });

  it("maps explorer URLs per Bitcoin network and omits public web links on local regtest", () => {
    expect(onchainExplorerTxUrl(SAMPLE_TXID, "mainnet", "bitcoin")).toBe(`https://mempool.space/tx/${SAMPLE_TXID}`);
    expect(onchainExplorerTxUrl(SAMPLE_TXID, "testnet", "signet")).toBe(`https://mempool.space/signet/tx/${SAMPLE_TXID}`);
    expect(onchainExplorerTxUrl(SAMPLE_TXID, "testnet", "testnet")).toBe(`https://mempool.space/testnet4/tx/${SAMPLE_TXID}`);
    expect(onchainExplorerTxUrl(SAMPLE_TXID, "testnet", "mutinynet")).toBe(`https://mutinynet.com/tx/${SAMPLE_TXID}`);
    expect(onchainExplorerTxUrl(SAMPLE_TXID, "testnet", "regtest")).toBeNull();
  });
});

describe("CashuWallet Layer 1 withdrawal UI, BDK 1-tap target, fee breakdown, and Mainnet ConfirmRealMoney", () => {
  it("shows 1-tap 'Send to my Bitcoin wallet' pill when BDK is configured, quotes 'bdk' target, and withdraws on Testnet without ConfirmRealMoney", async () => {
    const quoteSpy = vi.fn(async () => makeBoltzQuote("testnet", TESTNET_TAPROOT, "bdk", 40_000));
    const withdrawSpy = vi.fn(
      async (): Promise<PendingOnchainSwapView> => ({
        id: "boltz-test-1",
        route: "boltz_reverse_swap",
        state: "claimed",
        network: "testnet",
        bitcoinNetwork: "signet",
        mint: TEST_MINTS[0]!,
        destinationAddress: TESTNET_TAPROOT,
        destinationSource: "bdk",
        invoiceAmountSats: 41_050,
        expectedOnchainAmountSats: 40_440,
        payoutSats: 40_000,
        totalCashuSats: 41_180,
        totalFeeSats: 1_180,
        feeRateSatPerVb: 4,
        meltQuoteId: "mq-1",
        txid: SAMPLE_TXID,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        settledAt: Date.now(),
      }),
    );

    const { user } = renderCashuCard(
      "testnet",
      { quoteCashuToOnchain: quoteSpy, withdrawCashuToOnchain: withdrawSpy },
      {
        bitcoin: {
          mode: "testnet",
          providerId: "bdk",
          label: "BDK wallet",
          status: "ready",
          network: "signet",
          address: TESTNET_TAPROOT,
          offered: [],
          history: [],
        },
      },
    );

    await user.click(screen.getByRole("tab", { name: "Send" }));
    const bdkPill = screen.getByTestId("cashu-onchain-bdk-pill");
    expect(bdkPill).toHaveTextContent("Send to my Bitcoin wallet");

    await user.click(bdkPill);
    expect(screen.getByTestId("cashu-onchain-bdk-active")).toHaveTextContent("My Bitcoin wallet");

    await user.type(screen.getByTestId("cashu-onchain-amount"), "40000");
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));

    expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
    expect(quoteSpy).toHaveBeenCalledWith({
      amountSats: 40_000,
      destination: "bdk",
      amountMode: "receive",
    });

    // Verify full transparent fee breakdown rows
    expect(screen.getByTestId("cashu-onchain-route-badge")).toHaveTextContent("Non-custodial Taproot swap (Boltz v2)");
    expect(screen.getByTestId("cashu-onchain-total-spent")).toHaveTextContent("41,180");
    expect(screen.getByTestId("cashu-onchain-mint-fee")).toHaveTextContent("130");
    expect(screen.getByTestId("cashu-onchain-network-fee")).toHaveTextContent("1,050");
    expect(screen.getByTestId("cashu-onchain-net-receive")).toHaveTextContent("40,000");

    // Testnet withdraws directly without ConfirmRealMoney
    await user.click(screen.getByTestId("cashu-onchain-submit"));
    expect(screen.queryByTestId("review-mainnet-confirm")).toBeNull();
    expect(await screen.findByTestId("cashu-onchain-settled")).toBeInTheDocument();
    expect(withdrawSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        amountSats: 40_000,
        destination: "bdk",
        confirmedReal: false,
      }),
    );
    expect(screen.getByTestId("cashu-onchain-settled-explorer")).toHaveAttribute(
      "href",
      `https://mempool.space/signet/tx/${SAMPLE_TXID}`,
    );
  });

  it("auto-quotes pasted BIP-21 URIs, renders NUT-05 Direct Mint Melt route, and requires ConfirmRealMoney on Mainnet", async () => {
    const quoteSpy = vi.fn(async () => makeNut05Quote("mainnet", MAINNET_TAPROOT, 30_000));
    const withdrawSpy = vi.fn(
      async (): Promise<PendingOnchainSwapView> => ({
        id: "nut05-main-1",
        route: "nut05_onchain",
        state: "claimed",
        network: "mainnet",
        bitcoinNetwork: "bitcoin",
        mint: REAL_MINT,
        destinationAddress: MAINNET_TAPROOT,
        destinationSource: "explicit",
        invoiceAmountSats: 30_000,
        expectedOnchainAmountSats: 30_000,
        payoutSats: 30_000,
        totalCashuSats: 30_310,
        totalFeeSats: 310,
        feeRateSatPerVb: 2,
        meltQuoteId: "nut05-q-1",
        txid: SAMPLE_TXID,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        settledAt: Date.now(),
      }),
    );

    const { user } = renderCashuCard("mainnet", {
      quoteCashuToOnchain: quoteSpy,
      withdrawCashuToOnchain: withdrawSpy,
    });

    await user.click(screen.getByRole("tab", { name: "Send" }));
    // No BDK source configured -> 1-tap pill is omitted
    expect(screen.queryByTestId("cashu-onchain-bdk-pill")).toBeNull();

    // Paste BIP-21 URI with ?amount=0.0003 (30,000 sats)
    fireEvent.change(screen.getByTestId("wallet-pay-input"), {
      target: { value: `bitcoin:${MAINNET_TAPROOT}?amount=0.0003&message=Savings` },
    });

    expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
    expect(screen.getByTestId("cashu-onchain-route-badge")).toHaveTextContent("Direct mint melt (NUT-05)");
    expect(screen.getByTestId("cashu-onchain-total-spent")).toHaveTextContent("30,310");
    expect(screen.getByTestId("cashu-onchain-mint-fee")).toHaveTextContent("310");
    expect(screen.getByTestId("cashu-onchain-network-fee")).toHaveTextContent("0");
    expect(screen.getByTestId("cashu-onchain-net-receive")).toHaveTextContent("30,000");

    // Clicking Withdraw on Mainnet opens ConfirmRealMoney instead of sending immediately
    await user.click(screen.getByTestId("cashu-onchain-submit"));
    expect(withdrawSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("review-mainnet-confirm")).toBeInTheDocument();

    // Back returns to the quote review without executing
    await user.click(screen.getByTestId("review-confirm-back"));
    expect(screen.queryByTestId("review-mainnet-confirm")).toBeNull();
    expect(withdrawSpy).not.toHaveBeenCalled();

    // Confirming Send real money passes confirmedReal: true
    await user.click(screen.getByTestId("cashu-onchain-submit"));
    await user.click(screen.getByTestId("review-confirm-send"));
    await waitFor(() => expect(withdrawSpy).toHaveBeenCalledTimes(1));
    expect(withdrawSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        amountSats: 30_000,
        destination: MAINNET_TAPROOT,
        confirmedReal: true,
        note: "Savings",
      }),
    );
  });

  it("enforces dust-floor, Boltz route minimum, and network mismatch guards cleanly", async () => {
    const quoteSpy = vi.fn(async ({ amountSats }: { amountSats: number }) => {
      if (amountSats < 25_000) {
        const err = Object.assign(
          new Error(`Swap invoice amount (${amountSats} sats) is below Boltz minimum (25000 sats)`),
          { code: "amount_below_minimum" },
        );
        throw err;
      }
      return makeBoltzQuote("testnet", TESTNET_BECH32, "explicit", amountSats);
    });

    const { user } = renderCashuCard("testnet", { quoteCashuToOnchain: quoteSpy });
    await user.click(screen.getByRole("tab", { name: "Send" }));

    // 1. Network mismatch: pasting Mainnet bc1q... into Testnet Cashu wallet
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: MAINNET_BECH32 } });
    expect(screen.getByTestId("cashu-onchain-network-mismatch")).toHaveTextContent(
      "This is a Mainnet Bitcoin address.",
    );

    // 2. Valid Testnet address enters L1 panel; < 546 sats triggers immediate dust guard before RPC
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
    await user.type(screen.getByTestId("cashu-onchain-amount"), "400");
    expect(screen.getByTestId("cashu-onchain-min-guard")).toHaveTextContent("546");
    expect(screen.getByTestId("cashu-onchain-quote-btn")).toBeDisabled();
    expect(quoteSpy).not.toHaveBeenCalled();

    // 3. Entering 5,000 sats queries Boltz, discovers 25,000 sat minimum, and surfaces inline min guard
    fireEvent.change(screen.getByTestId("cashu-onchain-amount"), { target: { value: "5000" } });
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    expect(await screen.findByTestId("cashu-onchain-min-guard")).toHaveTextContent("25,000");

    // 4. Raising to 25,000 sats clears min guard and loads the quote
    fireEvent.change(screen.getByTestId("cashu-onchain-amount"), { target: { value: "25000" } });
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
  });

  it("renders live pending swap states, manual Retry / Recover, and onchain-out txid explorer links in History", async () => {
    const recoverSpy = vi.fn(
      async (): Promise<PendingOnchainSwapView[]> => [
        {
          id: "swap-rec-1",
          route: "boltz_reverse_swap",
          state: "claimed",
          network: "mainnet",
          bitcoinNetwork: "bitcoin",
          mint: REAL_MINT,
          destinationAddress: MAINNET_BECH32,
          destinationSource: "explicit",
          invoiceAmountSats: 51_050,
          expectedOnchainAmountSats: 50_440,
          payoutSats: 50_000,
          totalCashuSats: 51_180,
          totalFeeSats: 1_180,
          feeRateSatPerVb: 4,
          meltQuoteId: "mq-rec-1",
          txid: SAMPLE_TXID,
          createdAt: Date.now() - 10_000,
          updatedAt: Date.now(),
          settledAt: Date.now(),
        },
      ],
    );

    const pendingSwap: PendingOnchainSwapView = {
      id: "swap-rec-1",
      route: "boltz_reverse_swap",
      state: "claiming",
      network: "mainnet",
      bitcoinNetwork: "bitcoin",
      mint: REAL_MINT,
      destinationAddress: MAINNET_BECH32,
      destinationSource: "explicit",
      invoiceAmountSats: 51_050,
      expectedOnchainAmountSats: 50_440,
      payoutSats: 50_000,
      totalCashuSats: 51_180,
      feeRateSatPerVb: 4,
      meltQuoteId: "mq-rec-1",
      error: "Esplora timeout while broadcasting claim tx",
      createdAt: Date.now() - 20_000,
      updatedAt: Date.now() - 5_000,
    };

    const { user, unmount } = renderCashuCard(
      "mainnet",
      { recoverPendingOnchainSwaps: recoverSpy },
      {
        pendingOnchainSwaps: [pendingSwap],
        history: [
          {
            id: "onchain-hist-1",
            timestamp: Date.now() - 60_000,
            mint: REAL_MINT,
            kind: "onchain-out",
            amount: 50_000,
            fee: 1_180,
            txid: SAMPLE_TXID,
            note: "Vault sweep",
          },
        ],
      },
    );

    // Active recoverable swap shows paused/recoverable status and Retry / Recover button
    expect(screen.getByTestId("cashu-onchain-swaps")).toBeInTheDocument();
    expect(screen.getByTestId("cashu-onchain-swap-status")).toHaveTextContent("Paused: ready to retry or recover");
    await user.click(screen.getByTestId("cashu-onchain-recover"));
    await waitFor(() => expect(recoverSpy).toHaveBeenCalledTimes(1));

    // History tab renders "Withdrawn to Bitcoin" with copyable txid and Mainnet mempool explorer link
    await user.click(screen.getByRole("tab", { name: "History" }));
    const txRow = screen.getByTestId("wallet-tx");
    expect(txRow).toHaveTextContent("Withdrawn to Bitcoin");
    expect(within(txRow).getByTestId("wallet-tx-copy-txid-onchain-hist-1")).toBeInTheDocument();
    expect(within(txRow).getByTestId("wallet-tx-explorer-onchain-hist-1")).toHaveAttribute(
      "href",
      `https://mempool.space/tx/${SAMPLE_TXID}`,
    );

    unmount();

    // Direct check of all lifecycle swap state labels (quoting, melting, htlc_locked, claim_pending, claimed, failed_recoverable)
    const baseItem = {
      route: "boltz_reverse_swap" as const,
      network: "testnet" as const,
      bitcoinNetwork: "signet" as const,
      mint: TEST_MINTS[0]!,
      destinationAddress: TESTNET_BECH32,
      destinationSource: "explicit" as const,
      invoiceAmountSats: 26_000,
      expectedOnchainAmountSats: 25_400,
      totalCashuSats: 26_100,
      feeRateSatPerVb: 2,
      meltQuoteId: "mq-s",
      createdAt: 1,
      updatedAt: 2,
    };
    const allStates: CashuOnchainSwapItem[] = [
      { ...baseItem, id: "s-1", state: "quoting" },
      { ...baseItem, id: "s-2", state: "melting" },
      { ...baseItem, id: "s-3", state: "htlc_locked" },
      { ...baseItem, id: "s-4", state: "claim_pending" },
      { ...baseItem, id: "s-5", state: "failed_recoverable" },
      { ...baseItem, id: "s-6", state: "claimed", txid: SAMPLE_TXID },
    ];
    const wallet: WalletPlatform = Object.assign(Object.create(servicesPlatform!.wallet), {
      recoverPendingOnchainSwaps: recoverSpy,
    });
    renderApp(
      <CashuOnchainSwapsList swaps={allStates} wallet={wallet} walletMode="testnet" onRecovered={() => {}} />,
    );
    const statuses = screen.getAllByTestId("cashu-onchain-swap-status").map((el) => el.textContent);
    expect(statuses).toEqual([
      "Quoting route…",
      "Melting ecash at mint…",
      "Taproot HTLC locked on-chain…",
      "Broadcasting Layer 1 claim…",
      "Paused: ready to retry or recover",
      "Claimed on Layer 1",
    ]);
  });
});
