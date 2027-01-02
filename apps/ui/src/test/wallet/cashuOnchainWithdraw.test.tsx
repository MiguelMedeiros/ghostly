import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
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
import type { MintView } from "@ghostly/browser/shared/types";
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
    boltzPairHash: "pair-reviewed",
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

/** A mint whose info says it pays out on-chain (NUT-05 `onchain`), within `bound`. */
function paysOut(m: MintView, bound: { min: number | null; max: number | null } = { min: null, max: null }): MintView {
  return { ...m, info: { inputFeePpk: 0, receive: null, send: null, onchain: bound } };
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
    mints: [paysOut(mint(mintUrl, balance))],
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
  it("recognizes standard Mainnet and Testnet Bitcoin L1 addresses and BIP-21 URIs while enforcing BIP-21 req-* and checksum rules", () => {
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

    // BIP-21 URI with amount and message (and allowed req-amount / req-label / req-message)
    const bip21 = detectCashuOnchainInput(
      `bitcoin:${TESTNET_TAPROOT}?req-amount=0.0005&req-message=Cold%20storage`,
      "testnet",
    );
    expect(bip21).toMatchObject({
      kind: "onchain",
      address: TESTNET_TAPROOT,
      amountSat: 50_000,
      note: "Cold storage",
    });

    // Mandatory req-* parameters other than req-amount/req-label/req-message are refused
    expect(detectCashuOnchainInput(`bitcoin:${TESTNET_TAPROOT}?req-ark=tark1qqqq`, "testnet")).toEqual({
      kind: "refused",
    });
    expect(detectCashuOnchainInput(`bitcoin:${TESTNET_TAPROOT}?req-lno=lno1qqqq`, "testnet")).toEqual({
      kind: "refused",
    });
    expect(detectCashuOnchainInput(`bitcoin:${TESTNET_TAPROOT}?req-pj=https://example.com`, "testnet")).toEqual({
      kind: "refused",
    });

    // Conflicting duplicate amount / req-amount parameters are refused
    expect(detectCashuOnchainInput(`bitcoin:${TESTNET_TAPROOT}?amount=0.001&amount=0.002`, "testnet")).toEqual({
      kind: "refused",
    });
    expect(detectCashuOnchainInput(`bitcoin:${TESTNET_TAPROOT}?amount=0.001&req-amount=0.002`, "testnet")).toEqual({
      kind: "refused",
    });

    // Bad checksum inside bitcoin:<bad_checksum> surfaces invalid-address
    expect(detectCashuOnchainInput("bitcoin:tb1qw508d6qejxtdg4y5r3zarvary0c5xw7k000000", "testnet").kind).toBe(
      "invalid-address",
    );
    expect(detectCashuOnchainInput("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7k000000", "testnet").kind).toBe(
      "invalid-address",
    );
    expect(detectCashuOnchainInput("lnbc-not-an-invoice", "mainnet").kind).toBe("none");
    expect(detectCashuOnchainInput("hello world", "testnet").kind).toBe("none");
  });

  it("calls a mistyped legacy base58 address of either network an invalid address, never a Lightning one", () => {
    // The last character changed: the shape of a base58 address, with a checksum that fails.
    const typo = (addr: string) => `${addr.slice(0, -1)}${addr.endsWith("2") ? "3" : "2"}`;
    for (const addr of [TESTNET_P2PKH, TESTNET_P2SH, MAINNET_P2PKH, MAINNET_P2SH]) {
      for (const mode of ["testnet", "mainnet"] as const) {
        expect(detectCashuOnchainInput(typo(addr), mode), `${addr} on ${mode}`).toMatchObject({ kind: "invalid-address" });
      }
    }
    // An `n…` test-network P2PKH address too (the fixture is an `m…` one).
    const nTypo = typo(TESTNET_P2PKH.replace(/^m/, "n"));
    expect(detectCashuOnchainInput(nTypo, "testnet")).toMatchObject({ kind: "invalid-address" });
    // The intact addresses still open the Layer 1 form.
    expect(detectCashuOnchainInput(TESTNET_P2PKH, "testnet")).toMatchObject({ kind: "onchain", address: TESTNET_P2PKH });
    expect(detectCashuOnchainInput(TESTNET_P2SH, "testnet")).toMatchObject({ kind: "onchain", address: TESTNET_P2SH });

    // What `routeSend` owns is left to it: Lightning invoices, Lightning addresses, LNURLs, ecash tokens, Nostr keys, words.
    for (const text of [
      "lntb10u1pjqqqqqpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpusp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs9qyyssq",
      "lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql",
      "LNURL1DP68GURN8GHJ7UM9WFMXJCM99E3K7MF0V9CXJ0M385EKVCENXC6R2C35XVUKXEFCV5MKVV34X5EKZD3EV56NYD3HXQURZEPEXEJXXEPNXSCRVWFNV9NXZCN9XQ6XYEFHVGCXXCMYXYMNSERXFQ5FNS",
      "lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35xvukxefcv5mkvv34x5ekzd3ev56nyd3hxqurzepexejxxepnxscrvwfnv9nxzcn9xq6xyefhvgcxxcmyxymnserxfq5fns",
      "alice@getalby.com",
      "mypayment@example.com",
      "cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8vbWludC5leGFtcGxlLmNvbSIsInByb29mcyI6W119XX0",
      "cashuBo2FteBpodHRwczovL21pbnQuZXhhbXBsZS5jb21hdWNzYXQ",
      "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6",
      "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5",
      "mypayment",
      "my payment for the coffee shop",
    ]) {
      expect(detectCashuOnchainInput(text, "testnet").kind, text).toBe("none");
      expect(detectCashuOnchainInput(text, "mainnet").kind, text).toBe("none");
    }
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
  it("shows 1-tap 'Send to my Bitcoin wallet' pill, binds withdraw destination to quoted BDK address, and withdraws on Testnet without ConfirmRealMoney", async () => {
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
          address: TESTNET_BECH32,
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

    // Testnet withdraws directly without ConfirmRealMoney, bound to the exact quoted destinationAddress
    await user.click(screen.getByTestId("cashu-onchain-submit"));
    expect(screen.queryByTestId("review-mainnet-confirm")).toBeNull();
    expect(await screen.findByTestId("cashu-onchain-settled")).toBeInTheDocument();
    expect(withdrawSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        amountSats: 40_000,
        destination: TESTNET_TAPROOT,
        boltzPairHash: "pair-reviewed",
        confirmedReal: false,
      }),
    );
    // A Boltz preview can't know the Lightning melt's fee reserve: its total is no ceiling.
    expect(withdrawSpy).not.toHaveBeenCalledWith(expect.objectContaining({ maxTotalCashuSats: expect.anything() }));
    expect(screen.getByTestId("cashu-onchain-settled-explorer")).toHaveAttribute(
      "href",
      `https://mempool.space/signet/tx/${SAMPLE_TXID}`,
    );
  });

  it("auto-quotes pasted BIP-21 URIs, requires ConfirmRealMoney on Mainnet, and expires stale quotes after 90s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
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
      expect(screen.queryByTestId("cashu-onchain-bdk-pill")).toBeNull();

      fireEvent.change(screen.getByTestId("wallet-pay-input"), {
        target: { value: `bitcoin:${MAINNET_TAPROOT}?amount=0.0003&message=Savings` },
      });

      expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
      expect(screen.getByTestId("cashu-onchain-route-badge")).toHaveTextContent("Direct mint melt (NUT-05)");

      // Clicking Withdraw on Mainnet opens ConfirmRealMoney
      await user.click(screen.getByTestId("cashu-onchain-submit"));
      expect(withdrawSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId("review-mainnet-confirm")).toBeInTheDocument();

      // Advancing 90s expires the stale quote and closes ConfirmRealMoney automatically
      act(() => {
        vi.advanceTimersByTime(90_000);
      });
      expect(screen.queryByTestId("review-mainnet-confirm")).toBeNull();
      expect(screen.queryByTestId("cashu-onchain-quote")).toBeNull();

      // Re-quote and confirm Send real money passes confirmedReal: true
      await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
      expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
      await user.click(screen.getByTestId("cashu-onchain-submit"));
      await user.click(screen.getByTestId("review-confirm-back"));
      expect(screen.queryByTestId("review-mainnet-confirm")).toBeNull();

      await user.click(screen.getByTestId("cashu-onchain-submit"));
      await user.click(screen.getByTestId("review-confirm-send"));
      await waitFor(() => expect(withdrawSpy).toHaveBeenCalledTimes(1));
      expect(withdrawSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          amountSats: 30_000,
          destination: MAINNET_TAPROOT,
          maxTotalCashuSats: 30_310,
          minPayoutSats: 30_000,
          confirmedReal: true,
          note: "Savings",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a quote that expired after 90 s went, in a live region, until the withdrawal is reviewed again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const quoteSpy = vi.fn(async () => makeBoltzQuote("testnet", TESTNET_BECH32, "explicit", 30_000));
      const { user } = renderCashuCard("testnet", { quoteCashuToOnchain: quoteSpy });
      await user.click(screen.getByRole("tab", { name: "Send" }));
      fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
      await user.type(screen.getByTestId("cashu-onchain-amount"), "30000");
      await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
      expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
      expect(screen.queryByTestId("cashu-onchain-quote-expired")).toBeNull();
      // The empty live region is already on the page and in the accessibility tree: sr-only, never display: none
      // (jsdom applies no Tailwind, so pin the classes).
      const region = screen.getByTestId("cashu-onchain-quote-expired-region");
      expect(region).toHaveAttribute("role", "status");
      expect(region).toHaveClass("sr-only");
      expect(region.className).not.toMatch(/(^|\s)(empty:)?hidden(\s|$)/);

      act(() => {
        vi.advanceTimersByTime(90_000);
      });
      expect(screen.queryByTestId("cashu-onchain-quote")).toBeNull();
      const notice = screen.getByTestId("cashu-onchain-quote-expired");
      expect(notice).toHaveTextContent("That quote expired: fees and rates move.");
      expect(notice).toHaveTextContent("Review the withdrawal again for a new one.");
      // Inside a live region that was already on the page, so a screen reader says it as it appears.
      expect(notice.closest("[role=status]")).toBe(region);
      expect(region).not.toHaveClass("sr-only");

      await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
      expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
      expect(screen.queryByTestId("cashu-onchain-quote-expired")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["typing a new amount", "cashu-onchain-amount"],
    ["pressing Max", "cashu-onchain-max"],
  ] as const)("clears the expired-quote notice on %s", async (how, testId) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const quoteSpy = vi.fn(async () => makeBoltzQuote("testnet", TESTNET_BECH32, "explicit", 30_000));
      const { user } = renderCashuCard("testnet", { quoteCashuToOnchain: quoteSpy });
      await user.click(screen.getByRole("tab", { name: "Send" }));
      fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
      await user.type(screen.getByTestId("cashu-onchain-amount"), "30000");
      await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
      expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(90_000);
      });
      expect(screen.getByTestId("cashu-onchain-quote-expired")).toBeInTheDocument();

      if (how === "typing a new amount") await user.type(screen.getByTestId(testId), "1");
      else await user.click(screen.getByTestId(testId));
      expect(screen.queryByTestId("cashu-onchain-quote-expired")).toBeNull();
      expect(screen.getByTestId("cashu-onchain-quote-expired-region")).toHaveClass("sr-only");
      expect(quoteSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says no expiry over a withdrawal that is sending past the 90 s, and keeps its quote", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const quoteSpy = vi.fn(async () => makeBoltzQuote("testnet", TESTNET_BECH32, "explicit", 30_000));
      let finish!: (swap: PendingOnchainSwapView) => void;
      const withdrawSpy = vi.fn(() => new Promise<PendingOnchainSwapView>((resolve) => (finish = resolve)));
      const { user } = renderCashuCard("testnet", {
        quoteCashuToOnchain: quoteSpy,
        withdrawCashuToOnchain: withdrawSpy,
      });
      await user.click(screen.getByRole("tab", { name: "Send" }));
      fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
      await user.type(screen.getByTestId("cashu-onchain-amount"), "30000");
      await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
      expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(89_000);
      });
      await user.click(screen.getByTestId("cashu-onchain-submit"));
      await waitFor(() => expect(withdrawSpy).toHaveBeenCalledTimes(1));
      act(() => {
        vi.advanceTimersByTime(91_000);
      });
      expect(screen.queryByTestId("cashu-onchain-quote-expired")).toBeNull();
      expect(screen.getByTestId("cashu-onchain-quote")).toBeInTheDocument();

      await act(async () => {
        finish({
          id: "boltz-sending-1",
          route: "boltz_reverse_swap",
          state: "melting",
          network: "testnet",
          bitcoinNetwork: "signet",
          mint: TEST_MINTS[0]!,
          destinationAddress: TESTNET_BECH32,
          destinationSource: "explicit",
          invoiceAmountSats: 30_000,
          expectedOnchainAmountSats: 29_400,
          totalCashuSats: 30_200,
          feeRateSatPerVb: 4,
          meltQuoteId: "mq-sending-1",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      });
      expect(await screen.findByTestId("cashu-onchain-settled")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces dust-floor, Boltz route minimum (including Max send-mode), fee_above_cap, BIP-21 bad checksum, and network mismatch guards", async () => {
    const quoteSpy = vi.fn(
      async ({ amountSats, amountMode }: { amountSats: number; amountMode?: "receive" | "send" }) => {
        if (amountSats === 33_333) {
          throw Object.assign(new Error("Total Cashu spend (33800 sats) exceeds send budget (33333 sats)"), {
            code: "fee_above_cap",
          });
        }
        const effectiveInvoice = amountMode === "send" ? amountSats - 250 : amountSats;
        if (effectiveInvoice < 25_000) {
          throw Object.assign(
            new Error(`Swap invoice amount (${effectiveInvoice} sats) is below Boltz minimum (25000 sats)`),
            { code: "amount_below_minimum" },
          );
        }
        return makeBoltzQuote("testnet", TESTNET_BECH32, "explicit", effectiveInvoice);
      },
    );

    const { user } = renderCashuCard("testnet", { quoteCashuToOnchain: quoteSpy }, {}, 25_100);
    await user.click(screen.getByRole("tab", { name: "Send" }));

    // 1. Network mismatch: pasting Mainnet bc1q... into Testnet Cashu wallet
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: MAINNET_BECH32 } });
    expect(screen.getByTestId("cashu-onchain-network-mismatch")).toHaveTextContent(
      "This is a Mainnet Bitcoin address.",
    );

    // 2. bitcoin:<bad_checksum> surfaces invalid-address notice even though routeSend returns refused
    fireEvent.change(screen.getByTestId("wallet-pay-input"), {
      target: { value: "bitcoin:tb1qw508d6qejxtdg4y5r3zarvary0c5xw7k000000" },
    });
    expect(screen.getByTestId("cashu-onchain-invalid-address")).toBeInTheDocument();

    // 2b. A legacy base58 address with its last character changed says the same, not "not a Lightning invoice"
    fireEvent.change(screen.getByTestId("wallet-pay-input"), {
      target: { value: `${TESTNET_P2PKH.slice(0, -1)}2` },
    });
    expect(screen.getByTestId("cashu-onchain-invalid-address")).toHaveTextContent("Not a valid Bitcoin on-chain address.");
    expect(screen.queryByText("That is not a Lightning invoice or a Lightning address.")).not.toBeInTheDocument();

    // 3. bitcoin:<addr>?req-ark=... is refused
    fireEvent.change(screen.getByTestId("wallet-pay-input"), {
      target: { value: `bitcoin:${TESTNET_BECH32}?req-ark=tark1qqqq` },
    });
    expect(screen.getByTestId("wallet-pay-refused")).toBeInTheDocument();

    // 4. Valid Testnet address enters L1 panel; < 546 sats triggers immediate dust guard before RPC
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
    await user.type(screen.getByTestId("cashu-onchain-amount"), "400");
    expect(screen.getByTestId("cashu-onchain-min-guard")).toHaveTextContent("546");
    expect(screen.getByTestId("cashu-onchain-quote-btn")).toBeDisabled();
    expect(quoteSpy).not.toHaveBeenCalled();

    // 5. Max (send mode) on 25,100 sats fails Boltz 25,000 minimum after fees -> surfaces visible error notice (never swallowed!)
    await user.click(screen.getByTestId("cashu-onchain-max"));
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    expect(await screen.findByTestId("cashu-onchain-error")).toHaveTextContent("25,000");

    // 6. Entering 5,000 sats in receive mode discovers 25,000 sat minimum and surfaces inline min guard
    fireEvent.change(screen.getByTestId("cashu-onchain-amount"), { target: { value: "5000" } });
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    expect(await screen.findByTestId("cashu-onchain-min-guard")).toHaveTextContent("25,000");

    // 7. fee_above_cap surfaces clear fee budget notice
    fireEvent.change(screen.getByTestId("cashu-onchain-amount"), { target: { value: "33333" } });
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    expect(await screen.findByTestId("cashu-onchain-error")).toHaveTextContent(
      "Network or mint fees exceed the budget for this withdrawal.",
    );

    // 8. Raising to 25,000 sats clears min guard and loads the quote
    fireEvent.change(screen.getByTestId("cashu-onchain-amount"), { target: { value: "25000" } });
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    expect(await screen.findByTestId("cashu-onchain-quote")).toBeInTheDocument();
  });

  it("says a mint without NUT-05 onchain can't pay out to Bitcoin directly, with Lightning as the way on", async () => {
    const quoteSpy = vi.fn(async () => {
      throw Object.assign(
        new Error(
          "This Cashu mint can't pay out to Bitcoin Layer 1 directly (no NUT-05 method=onchain), and no swap service is configured for Bitcoin network \"mutinynet\": use a mint that pays out on-chain, or send over Lightning",
        ),
        { name: "CashuOnchainSwapError", code: "unsupported_onchain_melt" },
      );
    });
    const { user } = renderCashuCard("testnet", { quoteCashuToOnchain: quoteSpy });
    await user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
    await user.type(screen.getByTestId("cashu-onchain-amount"), "5000");
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    const notice = await screen.findByTestId("cashu-onchain-error");
    expect(notice).toHaveTextContent("This mint can't pay out to Bitcoin directly.");
    expect(notice).toHaveTextContent("Use a mint that pays out on-chain, or send over Lightning.");
    expect(notice).not.toHaveTextContent("Could not prepare Bitcoin withdrawal.");
    expect(quoteSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("cashu-onchain-quote")).toBeNull();
  });

  it.each([
    ["testnet", [paysOut(mint(TEST_MINTS[0]!, 30_000)), paysOut(mint("http://127.0.0.1:3338", 40_000))], TESTNET_BECH32],
    // A Mainnet card leaves the test mint's sats out, however many it holds.
    ["mainnet", [paysOut(mint(REAL_MINT, 30_000)), paysOut(mint("https://mint.second.example", 40_000)), paysOut(mint(TEST_MINTS[0]!, 90_000))], MAINNET_BECH32],
  ] as const)("on %s, Max asks for what one mint holds: a withdrawal is paid from a single mint", async (network, mints, address) => {
    const quoteSpy = vi.fn(async () => makeNut05Quote(network, address, 39_000));
    const balance = mints.reduce((sum, m) => sum + m.balance, 0);
    const { user } = renderCashuCard(network, { quoteCashuToOnchain: quoteSpy }, { mints: [...mints], balance });
    await user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: address } });
    expect(screen.getByTestId("cashu-onchain-balance")).toHaveTextContent("70,000");

    await user.click(screen.getByTestId("cashu-onchain-max"));
    expect(screen.getByTestId("cashu-onchain-amount")).toHaveValue("40000");
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    await waitFor(() => expect(quoteSpy).toHaveBeenCalledTimes(1));
    expect(quoteSpy).toHaveBeenCalledWith(expect.objectContaining({ amountSats: 40_000, amountMode: "send" }));
  });

  it("Max asks only for what a mint that pays out on-chain can spend, not a fuller mint that can't", async () => {
    const quoteSpy = vi.fn(async () => makeNut05Quote("mainnet", MAINNET_BECH32, 39_000));
    const mints = [
      paysOut(mint(REAL_MINT, 40_000)),
      // Holds more, but doesn't pay out on-chain: a quote for its 90,000 could only fail.
      mint("https://mint.second.example", 90_000),
      // Pays out on-chain, but holds less than its own minimum.
      paysOut(mint("https://mint.third.example", 60_000), { min: 75_000, max: null }),
    ];
    const { user } = renderCashuCard("mainnet", { quoteCashuToOnchain: quoteSpy }, { mints, balance: 190_000 });
    await user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: MAINNET_BECH32 } });

    await user.click(screen.getByTestId("cashu-onchain-max"));
    expect(screen.getByTestId("cashu-onchain-amount")).toHaveValue("40000");
  });

  it("Max stays within the on-chain bound of the mint it reads, and is not offered when no mint pays out on-chain", async () => {
    const { user, unmount } = renderCashuCard("mainnet", {}, { mints: [paysOut(mint(REAL_MINT, 90_000), { min: null, max: 50_000 })], balance: 90_000 });
    await user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: MAINNET_BECH32 } });
    await user.click(screen.getByTestId("cashu-onchain-max"));
    expect(screen.getByTestId("cashu-onchain-amount")).toHaveValue("50000");
    unmount();

    const again = renderCashuCard("mainnet", {}, { mints: [mint(REAL_MINT, 90_000)], balance: 90_000 });
    await again.user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: MAINNET_BECH32 } });
    expect(screen.getByTestId("cashu-onchain-balance")).toHaveTextContent("90,000");
    expect(screen.queryByTestId("cashu-onchain-max")).toBeNull();
  });

  it.each([
    ["one mint", "Not enough spendable Cashu sats at mint-c.example (need 50620 sats, have 45000 sats)"],
    [
      "several mints",
      "No one Cashu mint that pays out on-chain holds enough for this withdrawal: the fullest has 45000 sats (mint-a.example 40000, mint-c.example 45000)",
    ],
  ])("says not enough sats at one mint (%s), naming the most one that can pay holds, instead of the generic failure", async (_case, message) => {
    const quoteSpy = vi.fn(async () => {
      throw Object.assign(
        new Error(message),
        { name: "CashuOnchainSwapError", code: "insufficient_funds" },
      );
    });
    const { user } = renderCashuCard("testnet", { quoteCashuToOnchain: quoteSpy });
    await user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
    await user.type(screen.getByTestId("cashu-onchain-amount"), "50000");
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    const notice = await screen.findByTestId("cashu-onchain-error");
    expect(notice).toHaveTextContent("Not enough sats at one mint for this withdrawal.");
    expect(notice).toHaveTextContent(/the most one that can pay it holds is 45,000 (test )?sats/i);
    expect(notice).not.toHaveTextContent("Could not prepare Bitcoin withdrawal.");
    expect(notice).not.toHaveTextContent("This mint can't pay out to Bitcoin directly.");
  });

  it("preserves continuous keyboard focus across BDK pill, Review withdrawal, Cancel, Withdraw, and Done without dropping to BODY", async () => {
    const quoteSpy = vi.fn(async () => makeBoltzQuote("testnet", TESTNET_TAPROOT, "bdk", 25_000));
    const withdrawSpy = vi.fn(
      async (): Promise<PendingOnchainSwapView> => ({
        id: "boltz-focus-1",
        route: "boltz_reverse_swap",
        state: "melting",
        network: "testnet",
        bitcoinNetwork: "signet",
        mint: TEST_MINTS[0]!,
        destinationAddress: TESTNET_TAPROOT,
        destinationSource: "bdk",
        invoiceAmountSats: 26_050,
        expectedOnchainAmountSats: 25_440,
        totalCashuSats: 26_180,
        feeRateSatPerVb: 4,
        meltQuoteId: "mq-focus-1",
        createdAt: Date.now(),
        updatedAt: Date.now(),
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

    // 1. Enter on BDK pill -> focus lands on amount input
    const pill = screen.getByTestId("cashu-onchain-bdk-pill");
    pill.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByTestId("cashu-onchain-amount"));

    // 2. Enter on Review withdrawal -> focus lands on Withdraw button
    await user.keyboard("25000");
    const reviewBtn = screen.getByTestId("cashu-onchain-quote-btn");
    reviewBtn.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("cashu-onchain-submit")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId("cashu-onchain-submit"));

    // 3. Enter on Cancel -> focus lands back on Review withdrawal button
    const cancelBtn = screen.getByTestId("cashu-onchain-cancel-quote");
    cancelBtn.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("cashu-onchain-quote")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("cashu-onchain-quote-btn"));

    // 4. Enter on Review withdrawal -> Enter on Withdraw -> in-flight settled notice shows Melting copy & focus lands on Done
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("cashu-onchain-submit")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId("cashu-onchain-submit"));
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("cashu-onchain-settled")).toBeInTheDocument();
    expect(screen.getByTestId("cashu-onchain-settled-notice")).toHaveTextContent("Melting ecash at mint…");
    expect(document.activeElement).toBe(screen.getByTestId("cashu-onchain-done"));

    // 5. Enter on Done -> focus lands back on Send's pay textarea
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByTestId("wallet-pay-input"));
  });

  it.each([
    ["claimed", "Withdrawal broadcast to Bitcoin Layer 1."],
    ["melting", "Melting ecash at mint…"],
  ] as const)("says a %s withdrawal once, in a status that was there empty before it, while Done takes the keys", async (swapState, line) => {
    const quoteSpy = vi.fn(async () => makeNut05Quote("testnet", TESTNET_BECH32, 30_000));
    const withdrawSpy = vi.fn(
      async (): Promise<PendingOnchainSwapView> => ({
        id: `nut05-said-${swapState}`,
        route: "nut05_onchain",
        state: swapState,
        network: "testnet",
        bitcoinNetwork: "signet",
        mint: TEST_MINTS[0]!,
        destinationAddress: TESTNET_BECH32,
        destinationSource: "explicit",
        invoiceAmountSats: 30_000,
        expectedOnchainAmountSats: 30_000,
        totalCashuSats: 30_310,
        feeRateSatPerVb: 2,
        meltQuoteId: `mq-said-${swapState}`,
        ...(swapState === "claimed" ? { payoutSats: 30_000, txid: SAMPLE_TXID, settledAt: Date.now() } : {}),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
    const { user } = renderCashuCard("testnet", { quoteCashuToOnchain: quoteSpy, withdrawCashuToOnchain: withdrawSpy });
    await user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_BECH32 } });
    await user.type(screen.getByTestId("cashu-onchain-amount"), "30000");
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    expect(await screen.findByTestId("cashu-onchain-submit")).toBeInTheDocument();

    // On the page, empty, before the withdrawal: a region that appears with its text is often not read.
    const status = within(screen.getByTestId("cashu-onchain-panel")).getByTestId("cashu-onchain-settled-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent(/^$/);

    screen.getByTestId("cashu-onchain-submit").focus();
    await user.keyboard("{Enter}");
    const notice = await screen.findByTestId("cashu-onchain-settled-notice");
    expect(notice).toHaveTextContent(line);
    expect(document.activeElement).toBe(screen.getByTestId("cashu-onchain-done"));

    // The same node, now holding the line; the drawn Notice is not live, so nothing says it a second time.
    expect(status.isConnected).toBe(true);
    expect(status).toHaveTextContent(line);
    const saying = [...document.querySelectorAll("[role=status], [role=alert], [aria-live]")].filter((el) =>
      el.textContent?.includes(line),
    );
    expect(saying).toEqual([status]);
    expect(notice.closest("[role=status], [role=alert], [aria-live]")).toBeNull();
  });

  it("renders live pending swap states, picks newer updatedAt across networks, supports Retry / Recover, and renders History txid links", async () => {
    const now = Date.now();
    const recoverSpy = vi.fn(
      async (): Promise<PendingOnchainSwapView[]> => [
        {
          id: "boltz-rec-1",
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
          createdAt: now - 10_000,
          updatedAt: now + 5_000,
          settledAt: now + 5_000,
        },
      ],
    );

    const pendingMainnetSwap: PendingOnchainSwapView = {
      id: "boltz-rec-1",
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
      createdAt: now - 20_000,
      updatedAt: now - 5_000,
    };

    const foreignTestnetSwap: PendingOnchainSwapView = {
      ...pendingMainnetSwap,
      id: "boltz-foreign-testnet",
      network: "testnet",
      bitcoinNetwork: "signet",
      destinationAddress: TESTNET_BECH32,
    };

    const { user, unmount } = renderCashuCard(
      "mainnet",
      { recoverPendingOnchainSwaps: recoverSpy },
      {
        pendingOnchainSwaps: [pendingMainnetSwap, foreignTestnetSwap],
        history: [
          {
            id: "onchain-hist-1",
            timestamp: now - 60_000,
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

    // Foreign testnet swap is filtered out on Mainnet card; active swap updates to Claimed when recover returns newer updatedAt
    expect(screen.getAllByTestId("cashu-onchain-swap-row")).toHaveLength(1);
    expect(screen.getByTestId("cashu-onchain-swap-status")).toHaveTextContent("Paused: ready to retry or recover");
    await user.click(screen.getByTestId("cashu-onchain-recover"));
    await waitFor(() => expect(recoverSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("cashu-onchain-swap-status")).toHaveTextContent("Claimed on Layer 1");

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

  it("drops a tracked non-terminal swap once the engine lists it and later drops it after background claim completion", async () => {
    const t0 = Date.now();
    const claimPendingSwap: PendingOnchainSwapView = {
      id: "boltz-bg-1",
      route: "boltz_reverse_swap",
      state: "claim_pending",
      network: "testnet",
      bitcoinNetwork: "mutinynet",
      mint: TEST_MINTS[0]!,
      destinationAddress: TESTNET_TAPROOT,
      destinationSource: "explicit",
      invoiceAmountSats: 26_050,
      expectedOnchainAmountSats: 25_440,
      payoutSats: 25_000,
      totalCashuSats: 26_180,
      feeRateSatPerVb: 4,
      meltQuoteId: "mq-bg-1",
      txid: SAMPLE_TXID,
      createdAt: t0,
      updatedAt: t0,
    };

    const quoteSpy = vi.fn(async () => ({
      ...makeBoltzQuote("testnet", TESTNET_TAPROOT, "explicit", 25_000),
      bitcoinNetwork: "mutinynet" as const,
    }));
    const withdrawSpy = vi.fn(async () => claimPendingSwap);
    const recoverSpy = vi.fn(async () => []);

    const makeState = (patch: Partial<WalletState>): WalletState => {
      const raw = walletView({
        mode: "testnet",
        mints: [mint(TEST_MINTS[0]!, 80_000)],
        balance: 80_000,
        ...patch,
      }) as WalletState;
      return {
        ...networkState(raw, "testnet"),
        ...(patch.pendingOnchainSwaps !== undefined ? { pendingOnchainSwaps: patch.pendingOnchainSwaps } : {}),
        ...(patch.history !== undefined ? { history: patch.history } : {}),
      };
    };

    const wallet: WalletPlatform = Object.assign(Object.create(servicesPlatform!.wallet), {
      quoteCashuToOnchain: quoteSpy,
      withdrawCashuToOnchain: withdrawSpy,
      recoverPendingOnchainSwaps: recoverSpy,
    });

    const { user, rerender } = renderApp(
      <CashuWallet wallet={wallet} state={makeState({})} rail="cashu" onOpenCashu={() => {}} />,
    );

    await user.click(screen.getByRole("tab", { name: "Send" }));
    fireEvent.change(screen.getByTestId("wallet-pay-input"), { target: { value: TESTNET_TAPROOT } });
    await user.type(screen.getByTestId("cashu-onchain-amount"), "25000");
    await user.click(screen.getByTestId("cashu-onchain-quote-btn"));
    await user.click(await screen.findByTestId("cashu-onchain-submit"));
    await user.click(await screen.findByTestId("cashu-onchain-done"));

    // Initial tracked copy shows claim_pending before and while engine reports it
    expect(screen.getByTestId("cashu-onchain-swap-status")).toHaveTextContent("Broadcasting Layer 1 claim…");
    expect(screen.getByTestId("cashu-onchain-recover")).toBeInTheDocument();

    rerender(
      <CashuWallet
        wallet={wallet}
        state={makeState({ pendingOnchainSwaps: [{ ...claimPendingSwap, updatedAt: t0 + 1 }] })}
        rail="cashu"
        onOpenCashu={() => {}}
      />,
    );
    expect(screen.getByTestId("cashu-onchain-swap-status")).toHaveTextContent("Broadcasting Layer 1 claim…");

    // Background recovery confirms the claim: listPendingOnchainSwaps omits terminal swaps (pendingOnchainSwaps: undefined)
    rerender(
      <CashuWallet
        wallet={wallet}
        state={makeState({
          pendingOnchainSwaps: undefined,
          history: [
            {
              id: "onchain-boltz-bg-1",
              timestamp: t0 + 2,
              mint: TEST_MINTS[0]!,
              kind: "onchain-out",
              amount: 25_000,
              fee: 1_180,
              quote: "mq-bg-1",
              txid: SAMPLE_TXID,
            },
          ],
        })}
        rail="cashu"
        onOpenCashu={() => {}}
      />,
    );

    // Stale claim_pending row and Retry / Recover are gone; History preserves the swap's mutinynet explorer URL
    expect(screen.queryByTestId("cashu-onchain-swap-row")).toBeNull();
    expect(screen.queryByTestId("cashu-onchain-recover")).toBeNull();

    await user.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByTestId("wallet-tx-explorer-onchain-boltz-bg-1")).toHaveAttribute(
      "href",
      `https://mutinynet.com/tx/${SAMPLE_TXID}`,
    );
  });
});
