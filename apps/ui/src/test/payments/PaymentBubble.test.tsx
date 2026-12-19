import { act, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { decodeBolt11, type PaymentReview as Review } from "@ghostly/core";
import type { LinkView, PaymentView, WalletView } from "@ghostly/browser/shared/types";
import { PayExternally } from "../../components/PayExternally";
import { PaymentBubble } from "../../components/PaymentBubble";
import { PaymentReview } from "../../components/PaymentReview";
import { Address } from "../../components/wallet/ui";
import { paymentLine, storedPaymentLine } from "../../components/paymentWords";
import { loadLocale, translatorFor } from "../../locales";
import { fakeEngine, linkView, paymentView } from "../fakeEngine";
import { servicesPlatform, type WalletPlatform } from "../../lib/platform";
import { renderApp } from "../render";
import { lightningSource, liveMainnetInvoice, liveRegtestInvoice, MAINNET_INVOICE, mint, REAL_MINT, REGTEST_INVOICE, reviewOf, SIGNET_INVOICE, target, TEST_MINT, TESTNET_INVOICE } from "./fixtures";
import { choose, listOf, readOption } from "../select";

// covers: payments.chat.review, payments.chat.method-off, payments.cashu.request, payments.cashu.reclaim, payments.cashu.test-sats, payments.lightning.request, payments.bitcoin.send, payments.usdt.send, payments.external, payments.chat.networks

/** Invoices of open requests, not expired yet: an expired one cannot be paid any more (see "an expired request"). */
const LIVE_MAINNET = liveMainnetInvoice(2_100), LIVE_REGTEST = liveRegtestInvoice(250_000);

const ALL_ON = { cashu: true, lightning: true, arkade: true, bark: true, spark: true, bitcoin: true, usdt: true, fedimint: true };

/** The bubble of payment "pay-1" in the chat with "peer". */
function show(payment: Partial<PaymentView>, { wallet, link, arrivedAt }: { wallet?: Partial<WalletView>; link?: Partial<LinkView>; arrivedAt?: number } = {}) {
  // Unless a test says otherwise, the profile has a Cashu wallet on each network: a request of either can be paid.
  fakeEngine.setState({ links: [linkView(link)], wallet: wallet ?? { mints: [mint(REAL_MINT, 0), mint(TEST_MINT, 0)] }, payments: { "pay-1": paymentView(payment) } });
  return renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" arrivedAt={arrivedAt} />);
}
/** A request from the contact, still to be paid. */
const incomingRequest = (patch: Partial<PaymentView> = {}) => ({ kind: "request" as const, direction: "in" as const, ...patch });

const status = () => screen.getByTestId("payment-state");
const payButton = () => screen.getByRole("button", { name: "Review payment" });

it("shows the message's own text for a payment the wallet does not know", () => {
  fakeEngine.setState({ links: [linkView()] });
  renderApp(<PaymentBubble paymentId="missing" peerPubKey="peer" fallbackText="[a payment]" />);
  expect(screen.getByText("[a payment]")).toBeInTheDocument();
  expect(screen.queryByTestId("payment-bubble")).not.toBeInTheDocument();
});

// The line the app keeps with the message is English (for the CLI and older apps): before the wallet is there, or once
// its payment record is gone, the bubble says it in the app's language, as the chat list does.
it.each([
  ["⚡ Requested 1,000 test sats", true, "pt", "⚡ Você pediu 1.000 sats de teste"],
  ["⚡ 1.000 sats", false, "pt", "⚡ Enviou para você 1.000 sats"],
  // Written by a device whose own language uses other digits.
  ["⚡ ١٬٠٠٠ sats", false, "pt", "⚡ Enviou para você 1.000 sats"],
  ["⚡ Requested ২১,০০০ test sats", false, "pt", "⚡ Pediu a você 21.000 sats de teste"],
  ["⚡ Requested २१,००० test sats", false, "pt", "⚡ Pediu a você 21.000 sats de teste"],
  ["⚡ ၂၁,၀၀၀ sats", false, "pt", "⚡ Enviou para você 21.000 sats"],
  ["⚡ ༢༡,༠༠༠ sats", false, "pt", "⚡ Enviou para você 21.000 sats"],
  ["⚡ ๒๑,๐๐๐ sats", false, "pt", "⚡ Enviou para você 21.000 sats"],
  // Safari in Switzerland groups with a right single quotation mark.
  ["⚡ Requested 21’000 test sats", true, "pt", "⚡ Você pediu 21.000 sats de teste"],
  ["Requested 2100 test sats on Ark", false, "pt", "⚡ Pediu a você 2.100 sats de teste"],
  ["⚡ Requested 5,000 sats from the group", true, "es", "⚡ Pediste 5000 sats"],
  ["1 test sats on Fedimint", true, "pt", "⚡ Você enviou 1 sat de teste"],
  ["Requested 1.5 TEST-USDT", true, "pt", "⚡ Você pediu 1,5 TEST-USDT"],
  ["Token payment request", false, "pt", "⚡ Pediu a você"],
  ["[a payment]", true, "pt", "[a payment]"],
] as const)("says the stored line “%s” in the app's language when the wallet does not know the payment", (stored, mine, language, said) => {
  fakeEngine.setState({ links: [linkView()] });
  renderApp(<PaymentBubble paymentId="missing" peerPubKey="peer" fallbackText={stored} mine={mine} />, { language });
  expect(screen.getByText(said)).toBeInTheDocument();
});

// A token amount in the stored line is the engine's plain decimal ("1234.5"): said as the language writes numbers, the
// same as `paymentLine` once the wallet knows the payment, so the line does not change when the wallets load.
describe("a stored token amount", () => {
  const said = async (language: "en" | "pt" | "fr" | "ja" | "ar", stored: string, mine = true) => {
    await loadLocale(language);
    return storedPaymentLine(translatorFor(language), stored, mine);
  };

  it.each(["pt", "fr", "ja", "ar"] as const)("reads in %s as paymentLine says the same request", async (language) => {
    await loadLocale(language);
    const t = translatorFor(language);
    const known = paymentLine(t, paymentView({ kind: "request", direction: "out", amount: 1_234_500_000, target: target({ method: "usdt", network: "sepolia", asset: "TEST-USDT", unit: "token-base", decimals: 6 }) }), null);
    expect(storedPaymentLine(t, "Requested 1234.5 TEST-USDT", true)).toBe(known);
  });

  it("keeps every digit written, trailing zeros included", async () => {
    expect(await said("pt", "Requested 1.50 TEST-USDT")).toBe("⚡ Você pediu 1,50 TEST-USDT");
    expect(await said("en", "123456789012.123456789012345678 WETH", false)).toBe("⚡ Sent you 123,456,789,012.123456789012345678 WETH");
    expect(await said("pt", "123456789012.123456789012345678 WETH", false)).toBe("⚡ Enviou para você 123.456.789.012,123456789012345678 WETH");
  });

  it("leaves an amount the engine did not write this way as it is", async () => {
    expect(await said("pt", "Requested 1,500.5 TEST-USDT")).toBe("⚡ Você pediu 1,500.5 TEST-USDT");
    expect(await said("pt", "Requested 1.5.2 TEST-USDT")).toBe("⚡ Você pediu 1.5.2 TEST-USDT");
  });
});

describe("what the bubble says", () => {
  it.each([
    ["request", "out", "You requested"],
    ["request", "in", "Requests"],
    ["payment", "out", "You sent"],
    ["payment", "in", "Sent you"],
  ] as const)("titles a %s going %s “%s”", (kind, direction, title) => {
    show({ kind, direction });
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  // A bare verb ("Pede") read like an order: the contact's request says who asks whom, like "Sent you" does.
  it.each([
    ["pt", "Pediu a você"],
    ["es", "Te pidió"],
    ["it", "Ti ha chiesto"],
    ["ar", "طلب منك"],
  ] as const)("titles a contact's request in %s “%s”", (language, title) => {
    fakeEngine.setState({ links: [linkView()], wallet: { mints: [mint(REAL_MINT, 0)] }, payments: { "pay-1": paymentView(incomingRequest()) } });
    renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" />, { language });
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it.each([
    ["payment", "pending", "Waiting for your contact…"],
    ["payment", "settled", "Received"],
    ["payment", "failed", "Failed"],
    ["payment", "reclaimed", "Taken back"],
    ["request", "pending", "Waiting for payment"],
    ["request", "settled", "Paid"],
    ["request", "failed", "Failed"],
  ] as const)("says a %s that is %s is “%s”", (kind, state, label) => {
    show({ kind, state, direction: "out" });
    expect(status()).toHaveTextContent(label);
  });

  it("says a Lightning payment is in flight, and offers nothing to pay it again", () => {
    show(incomingRequest({ lightningPending: true, invoice: MAINNET_INVOICE, amount: 2_100 }));
    expect(status()).toHaveTextContent("Lightning payment pending…");
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
  });

  it("says a request its maker closed is closed, and offers nothing to pay it, not even from another wallet", () => {
    show(incomingRequest({ state: "failed", closed: true, error: "your contact removed the wallet it was paid to", invoice: MAINNET_INVOICE, amount: 2_100 }));
    expect(status()).toHaveTextContent("Closed · your contact removed the wallet it was paid to");
    expect(screen.getByTestId("payment-bubble")).toHaveAttribute("data-closed");
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("payment-external")).not.toBeInTheDocument();
  });

  it("says an on-chain payment waits for a confirmation", () => {
    show({ kind: "payment", direction: "in", state: "pending", target: target({ method: "bitcoin", network: "bitcoin", provider: "onchain" }) });
    expect(status()).toHaveTextContent("Waiting for a confirmation…");
    expect(screen.getByTestId("payment-rail")).toHaveTextContent(/^Bitcoin on-chain$/);
  });

  // The contact has paid: what is left is this wallet's check with its provider, server, chain or federation.
  it.each([
    ["Ark", { target: target({ method: "arkade", network: "mutinynet" }) }],
    ["Bark", { target: target({ method: "bark", network: "signet", address: "tark1bark" }) }],
    ["Spark", { target: target({ method: "spark", network: "regtest", address: "sparkrt1payee" }) }],
    ["USDT", { amount: 1_500_000, target: target({ method: "usdt", network: "sepolia", asset: "TEST-USDT", unit: "token-base", decimals: 6 }) }],
    ["Fedimint", { federation: "fed1test", network: "testnet" as const }],
  ] as const)("says a %s payment received and still being checked is checked here, not waited on from the contact", (_, patch) => {
    show({ kind: "payment", direction: "in", state: "pending", ...patch });
    expect(status()).toHaveTextContent(/^Checking the payment…$/);
  });

  it.each([
    ["pt", "Verificando o pagamento…"],
    ["ar", "جارٍ التحقق من الدفعة…"],
  ] as const)("says a received payment being checked in %s “%s”", (language, said) => {
    fakeEngine.setState({ links: [linkView()], wallet: { mints: [mint(TEST_MINT, 0)] }, payments: { "pay-1": paymentView({ kind: "payment", direction: "in", state: "pending", target: target({ method: "arkade", network: "mutinynet" }) }) } });
    renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" />, { language });
    expect(status()).toHaveTextContent(said);
  });

  it("still says my own ecash the contact has not taken waits for the contact", () => {
    show({ kind: "payment", direction: "out", state: "pending", federation: "fed1test", network: "testnet" });
    expect(status()).toHaveTextContent(/^Waiting for your contact…$/);
  });

  it("adds why a payment failed", () => {
    show({ kind: "payment", direction: "in", state: "failed", error: "Mint unreachable" });
    expect(status()).toHaveTextContent("Failed · Mint unreachable");
  });

  it.each([
    ["No route to the recipient within the fee limit", "Nenhuma rota até o destinatário dentro do limite de taxa"],
    ["The wallet refused the payment: Not enough sats in your wallet", "A carteira recusou o pagamento. Não há sats suficientes na sua carteira"],
    ["Insufficient token balance", "Saldo de tokens insuficiente"],
    ["The mint did not confirm the ecash", "O mint não confirmou o ecash"],
  ])("says why a payment failed in the app's language: %s", (reason, said) => {
    fakeEngine.setState({ links: [linkView()], wallet: { mints: [mint(REAL_MINT, 0)] }, payments: { "pay-1": paymentView({ kind: "payment", direction: "out", state: "failed", error: reason }) } });
    renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" />, { language: "pt" });
    expect(status()).toHaveTextContent(said);
    expect(status()).not.toHaveTextContent(reason);
  });

  it("drops an old error once the payment settled", () => {
    show({ kind: "payment", direction: "in", state: "settled", error: "Mint unreachable" });
    expect(status()).toHaveTextContent(/^Received$/);
  });

  it("shows the memo", () => {
    show({ memo: "for the pizza" });
    expect(screen.getByText("for the pizza")).toBeInTheDocument();
  });

  it("shows a USDT amount with its decimals and asset", () => {
    show({ amount: 1_500_000, target: target({ method: "usdt", network: "sepolia", asset: "TEST-USDT", unit: "token-base", decimals: 6 }) });
    expect(screen.getByText("1.5")).toBeInTheDocument();
    expect(screen.getByText("TEST-USDT")).toBeInTheDocument();
    expect(screen.getByText("USDT · Sepolia")).toBeInTheDocument();
  });
});

// A payment or request from the contact is dated by the contact's clock, ahead or behind: it is news when its message
// reached this device, not when the contact says it was made, so it is marked once, and not again each time its bubble
// is drawn as the chat opens or the row comes back into the page.
describe("a payment dated by the contact's clock", () => {
  const bubble = () => screen.getByTestId("payment-bubble");
  const kinds = [
    ["a payment", { kind: "payment", direction: "in", state: "settled" }, "animate-sats-shine"],
    ["a request", incomingRequest({ state: "pending" }), "animate-nudge"],
  ] as const;
  const dates = [["an hour ahead", 3_600_000], ["6 minutes ahead", 360_000], ["2 minutes ahead", 120_000], ["on time", 0], ["30 seconds behind", -30_000], ["an hour behind", -3_600_000]] as const;

  it.each(kinds.flatMap(([kind, patch, mark]) => dates.map(([when, by]) => [kind, when, patch, mark, by] as const)))(
    "%s dated %s that just arrived is marked as new",
    (_, _when, patch, mark, by) => {
      show({ ...patch, createdAt: Date.now() + by }, { arrivedAt: Date.now() });
      expect(bubble()).toHaveClass(mark);
    },
  );

  it.each(kinds.flatMap(([kind, patch, mark]) => dates.map(([when, by]) => [kind, when, patch, mark, by] as const)))(
    "%s dated %s that arrived a minute ago is not marked as new",
    (_, _when, patch, mark, by) => {
      show({ ...patch, createdAt: Date.now() + by }, { arrivedAt: Date.now() - 60_000 });
      expect(bubble()).not.toHaveClass(mark);
    },
  );

  it.each(kinds)("%s that arrived just past 8 seconds ago is not marked as new", (_, patch, mark) => {
    show({ ...patch, createdAt: Date.now() }, { arrivedAt: Date.now() - 8_001 });
    expect(bubble()).not.toHaveClass(mark);
  });

  it.each(kinds)("%s that arrived 7 seconds ago is still marked as new", (_, patch, mark) => {
    show({ ...patch, createdAt: Date.now() - 60_000 }, { arrivedAt: Date.now() - 7_000 });
    expect(bubble()).toHaveClass(mark);
  });
});

describe("test sats", () => {
  // The unit beside the amount: a contact must not pass test sats off as money.
  const unit = () => screen.getByText(/^(test )?sats$/);

  it.each([
    ["an Ark payment on signet", { target: target({ method: "arkade", network: "signet" }) }, "test sats"],
    ["an Ark payment on Bitcoin", { target: target({ method: "arkade", network: "bitcoin" }) }, "sats"],
    ["a Bark payment on signet", { target: target({ method: "bark", network: "signet" }) }, "test sats"],
    ["an on-chain payment on regtest", { target: target({ method: "bitcoin", network: "regtest", provider: "onchain" }) }, "test sats"],
    ["an on-chain payment on Bitcoin", { target: target({ method: "bitcoin", network: "bitcoin", provider: "onchain" }) }, "sats"],
    ["Cashu to the test network", { target: target({ method: "cashu", network: "cashu-test", provider: TEST_MINT }) }, "test sats"],
    ["Cashu on Bitcoin", { target: target({ method: "cashu", network: "bitcoin", provider: REAL_MINT }) }, "sats"],
    ["ecash from the public test mint", { mint: TEST_MINT }, "test sats"],
    ["ecash from a mint on this machine", { mint: "http://localhost:3338" }, "test sats"],
    ["ecash from a real mint", { mint: REAL_MINT }, "sats"],
    ["a request payable only at test mints", { kind: "request" as const, mints: [TEST_MINT, "http://127.0.0.1:3338"] }, "test sats"],
    ["a request payable at a real mint too", { kind: "request" as const, mints: [TEST_MINT, REAL_MINT] }, "sats"],
    ["an invoice-only request on testnet", { kind: "request" as const, invoice: TESTNET_INVOICE }, "test sats"],
    ["an invoice-only request on signet", { kind: "request" as const, invoice: SIGNET_INVOICE }, "test sats"],
    ["an invoice-only request on regtest", { kind: "request" as const, invoice: REGTEST_INVOICE }, "test sats"],
    ["an invoice-only request on Bitcoin", { kind: "request" as const, invoice: MAINNET_INVOICE }, "sats"],
  ])("counts %s in %s", (_, payment, expected) => {
    show({ direction: "out", ...payment });
    expect(unit()).toHaveTextContent(new RegExp(`^${expected}$`));
  });

  // The engine's English says "sats" on every network: its error under a test request named real-looking sats.
  it.each([
    [TEST_MINT, "Not enough test sats in your wallet: 9,998 leave room for the fee"],
    [REAL_MINT, "Not enough sats in your wallet: 9,998 leave room for the fee"],
  ])("names the request's own sats in its error (%s)", (provider, line) => {
    show(incomingRequest({ state: "failed", error: "Not enough sats in your wallet: 9998 sats leave room for the fee", target: target({ method: "cashu", network: provider === TEST_MINT ? "cashu-test" : "bitcoin", provider }) }));
    expect(status()).toHaveTextContent(line);
  });

  it("uses invoices that decode as the networks they claim", () => {
    // The fixtures are crafted (fixtures.ts): make sure they are what the tests above take them for.
    expect([TESTNET_INVOICE, SIGNET_INVOICE, REGTEST_INVOICE, MAINNET_INVOICE].map((i) => decodeBolt11(i)?.network)).toEqual(["testnet", "signet", "regtest", "bitcoin"]);
  });
});

describe("a request with a payment already on its way", () => {
  /** Bob approved a payment of this request earlier; its outcome is not known yet (the mint could not be reached). */
  const unfinished = (state: "unknown" | "submitted" | "failed") => ({
    ...reviewOf({ target: { method: "cashu", network: "bitcoin", provider: REAL_MINT, asset: "BTC", unit: "sat", address: "pay-1", expiresAt: 0 }, amount: 21, feeCap: 10, payee: "peer", linkId: "link-1", requestId: "pay-1" }),
    state, error: "Could not verify this payment yet. No second payment was sent.",
  });

  it("shows it with its state and Check, after the chat was opened again, and offers no second Review", async () => {
    const { user, engine } = show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)], intents: [unfinished("unknown")] } });
    const review = screen.getByRole("region", { name: "Payment review" });
    expect(screen.getByTestId("review-status")).toHaveTextContent(/unknown/i);
    expect(review).toHaveTextContent("No second payment was sent.");
    expect(screen.getByRole("button", { name: "Check existing payment" })).toBeInTheDocument();
    expect(payButton()).toBeDisabled();
    // Put away with Close; it comes back once it moves on.
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "Payment review" })).not.toBeInTheDocument();
    engine.update({ wallet: { mints: [mint(REAL_MINT, 900)], intents: [unfinished("submitted")] } });
    expect(await screen.findByRole("region", { name: "Payment review" })).toBeInTheDocument();
  });

  it("a review made and not yet approved comes back after the chat was opened again: Approve or Cancel, no second Review", async () => {
    const pending = { ...unfinished("unknown"), state: "pending" as const, error: undefined };
    const { user, engine } = show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)], intents: [pending] } });
    const review = screen.getByRole("region", { name: "Payment review" });
    expect(within(review).getByTestId("review-approve")).toBeEnabled();
    expect(payButton(), "the engine refuses a second review of this request").toBeDisabled();
    // Cancel gives the request back: its Review is offered again.
    engine.on("cancelPayment", ({ id }) => ({ ...pending, id, state: "cancelled" }));
    await user.click(within(review).getByRole("button", { name: "Cancel" }));
    expect(engine.callsTo("cancelPayment")).toEqual([{ id: pending.id }]);
    engine.update({ wallet: { mints: [mint(REAL_MINT, 900)], intents: [{ ...pending, state: "cancelled" }] } });
    expect(await screen.findByRole("button", { name: "Review payment" })).toBeEnabled();
    expect(screen.queryByRole("region", { name: "Payment review" })).not.toBeInTheDocument();
  });

  it("a review not approved yet goes once the request is paid some other way, or closed: nothing left to approve", async () => {
    const pending = { ...unfinished("unknown"), state: "pending" as const, error: undefined };
    for (const request of [{ state: "settled" as const }, { state: "failed" as const, closed: true }]) {
      const { unmount } = show(incomingRequest({ mints: [REAL_MINT], ...request }), { wallet: { mints: [mint(REAL_MINT, 900)], intents: [pending] } });
      expect(screen.queryByRole("region", { name: "Payment review" })).not.toBeInTheDocument();
      expect(screen.queryByTestId("review-approve")).not.toBeInTheDocument();
      unmount();
    }
    // One made here, then paid elsewhere while it waits for Approve: it goes too.
    const { user, engine } = show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    engine.on("preparePayment", reviewOf);
    await user.click(payButton());
    await screen.findByRole("region", { name: "Payment review" });
    act(() => engine.update({ payments: { "pay-1": paymentView(incomingRequest({ mints: [REAL_MINT], state: "settled" })) } }));
    expect(screen.getByTestId("payment-state")).toHaveTextContent("Paid");
    expect(screen.queryByRole("region", { name: "Payment review" })).not.toBeInTheDocument();
  });

  it("an approved payment of it stays, with Check, even once the request reads as paid", () => {
    show(incomingRequest({ mints: [REAL_MINT], state: "settled" }), { wallet: { mints: [mint(REAL_MINT, 900)], intents: [unfinished("submitted")] } });
    expect(screen.getByRole("region", { name: "Payment review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check existing payment" })).toBeInTheDocument();
  });

  it("a payment of it that failed leaves the request payable again", () => {
    show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)], intents: [unfinished("failed")] } });
    expect(screen.queryByRole("region", { name: "Payment review" })).not.toBeInTheDocument();
    expect(payButton()).toBeEnabled();
  });
});

describe("paying a request with Cashu", () => {
  it("reviews the payment from the mint both sides share, on that mint's network", async () => {
    const { user, engine } = show(incomingRequest({ mints: [REAL_MINT, "https://other.example"] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    engine.on("preparePayment", reviewOf);
    const picker = screen.getByRole("combobox", { name: "Cashu mint" });
    expect(picker).toHaveAttribute("data-value", REAL_MINT);
    // A mint known by its URL alone reads as its host.
    expect(picker).toHaveTextContent("mint.example.com 900 sats");
    expect(picker).not.toHaveTextContent("https://");
    await user.click(payButton());
    expect(await screen.findByRole("region", { name: "Payment review" })).toBeInTheDocument();
    expect(engine.callsTo("preparePayment")).toEqual([{
      target: { method: "cashu", network: "bitcoin", provider: REAL_MINT, asset: "BTC", unit: "sat", address: "pay-1", expiresAt: expect.any(Number) },
      amount: 21, feeCap: 10, payee: "peer", linkId: "link-1", requestId: "pay-1", network: "mainnet",
    }]);
    // One review at a time.
    expect(payButton()).toBeDisabled();
  });

  it("shows the review Review payment asked for from its top, which comes in above that button; not one the chat opens with", async () => {
    const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    // Made earlier and not approved yet: back with the chat, where the chat opens, with nothing moved to it.
    const earlier = { ...reviewOf({ target: { method: "cashu", network: "bitcoin", provider: REAL_MINT, asset: "BTC", unit: "sat", address: "pay-1", expiresAt: 0 }, amount: 21, feeCap: 10, payee: "peer", linkId: "link-1", requestId: "pay-1" }), state: "pending" as const };
    const { unmount } = show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)], intents: [earlier] } });
    expect(screen.getByRole("region", { name: "Payment review" })).toBeInTheDocument();
    expect(into).not.toHaveBeenCalled();
    unmount();
    const { user, engine } = show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    engine.on("preparePayment", reviewOf);
    await user.click(payButton());
    const review = await screen.findByRole("region", { name: "Payment review" });
    // Not in a chat's list here: the browser brings it into view.
    expect(into.mock.contexts).toEqual([review]);
    expect(into).toHaveBeenCalledWith({ block: "nearest" });
    into.mockRestore();
  });

  it("names each shared mint by its own name, and one without a name by its host, never by its URL", async () => {
    const other = "https://other.example:3338";
    const { user } = show(incomingRequest({ mints: [REAL_MINT, other] }), { wallet: { mints: [{ ...mint(REAL_MINT, 900), name: "Coinos Mint" }, { ...mint(other, 50), name: "" }] } });
    const picker = screen.getByRole("combobox", { name: "Cashu mint" });
    expect(picker).toHaveTextContent("Coinos Mint 900 sats");
    await user.click(picker);
    expect(within(listOf(picker)).getAllByRole("option").map((o) => readOption(o).label)).toEqual(["Coinos Mint", "other.example:3338"]);
  });

  it("pays from the test mint on the Cashu test network, through the Testnet wallet", async () => {
    const { user, engine } = show(incomingRequest({ mints: [TEST_MINT] }), { wallet: { mints: [mint(TEST_MINT, 900)] } });
    engine.on("preparePayment", reviewOf);
    await user.click(payButton());
    await screen.findByRole("region", { name: "Payment review" });
    expect(engine.callsTo("preparePayment")[0]).toMatchObject({ network: "testnet", target: { network: "cashu-test", provider: TEST_MINT } });
  });

  it("pays a request on the network it says, from that network's mints only", async () => {
    // Both networks have a mint the request names: the request is a Testnet one, so the test mint pays it.
    const { user, engine } = show(incomingRequest({ network: "testnet", mints: [REAL_MINT, TEST_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900), mint(TEST_MINT, 900)] } });
    engine.on("preparePayment", reviewOf);
    const picker = screen.getByRole("combobox", { name: "Cashu mint" });
    expect(picker).toHaveAttribute("data-value", TEST_MINT);
    // The test mint's balance is test sats, never plain sats.
    expect(picker).toHaveTextContent("900 test sats");
    await user.click(payButton());
    await screen.findByRole("region", { name: "Payment review" });
    expect(engine.callsTo("preparePayment")[0]).toMatchObject({ network: "testnet", target: { network: "cashu-test", provider: TEST_MINT } });
  });

  it("cannot pay a Testnet request from a Mainnet mint, even one it names: it says test money is asked for, and offers no Review", () => {
    show(incomingRequest({ network: "testnet", mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    expect(screen.getByTestId("payment-network-missing")).toHaveTextContent("You have no Testnet wallet to pay this" + "Make one in Wallets, or ask for real money.");
    expect(screen.queryByRole("combobox", { name: "Cashu mint" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
  });
  it("with a Testnet wallet that shares no mint with the request, says so on the mint list", () => {
    show(incomingRequest({ network: "testnet", mints: ["https://other-test.mint"] }), { wallet: { mints: [mint(TEST_MINT, 900)] } });
    expect(screen.getByRole("combobox", { name: "Cashu mint" })).toHaveTextContent("No shared configured mint");
    expect(payButton()).toBeDisabled();
  });

  it("pays from the mint picked, under the fee typed", async () => {
    const other = "https://other.example";
    const { user, engine } = show(incomingRequest({ mints: [REAL_MINT, other] }), { wallet: { mints: [mint(REAL_MINT, 900), mint(other, 50)] } });
    engine.on("preparePayment", reviewOf);
    await choose(user, screen.getByRole("combobox", { name: "Cashu mint" }), other);
    const fee = screen.getByRole("textbox", { name: "Maximum fee (sats)" });
    await user.clear(fee);
    await user.type(fee, "5x");
    expect(fee).toHaveValue("5");
    await user.click(payButton());
    await screen.findByRole("region", { name: "Payment review" });
    expect(engine.callsTo("preparePayment")[0]).toMatchObject({ target: { provider: other }, feeCap: 5 });
  });

  it("cannot review a request with no mint in common and no invoice", () => {
    show(incomingRequest({ mints: ["https://other.example"] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    const picker = screen.getByRole("combobox", { name: "Cashu mint" });
    expect(picker).toHaveTextContent("No shared configured mint");
    expect(picker).toBeDisabled();
    expect(payButton()).toBeDisabled();
  });

  it("shows why the payment could not be prepared", async () => {
    const { user, engine } = show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    engine.on("preparePayment", () => { throw new Error("Not enough at that mint"); });
    await user.click(payButton());
    expect(await screen.findByText("Not enough at that mint")).toBeInTheDocument();
    expect(payButton()).toBeEnabled();
  });

  it("offers a failed request to be paid again", () => {
    show(incomingRequest({ state: "failed", mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    expect(payButton()).toBeEnabled();
  });

  it("offers nothing to pay on a request that is paid, or on the requests I sent", () => {
    const { unmount } = show(incomingRequest({ state: "settled", mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
    unmount();
    show({ kind: "request", direction: "out", mints: [REAL_MINT] }, { wallet: { mints: [mint(REAL_MINT, 900)] } });
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
  });
});

describe("paying a request on other rails", () => {
  it("reviews an on-chain request under the on-chain fee ceiling, on the network of its chain", async () => {
    const onchain = target({ method: "bitcoin", network: "signet", provider: "onchain", address: "tb1qpayee" });
    const { user, engine } = show(incomingRequest({ amount: 5_000, target: onchain }));
    engine.on("preparePayment", reviewOf);
    expect(screen.queryByRole("combobox", { name: "Cashu mint" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Maximum fee (test sats)" })).toHaveValue("2000");
    await user.click(payButton());
    await screen.findByRole("region", { name: "Payment review" });
    // A signet address: the Testnet wallet pays it.
    expect(engine.callsTo("preparePayment")).toEqual([{ target: onchain, amount: 5_000, feeCap: 2_000, payee: "peer", linkId: "link-1", requestId: "pay-1", network: "testnet" }]);
  });

  it("caps a USDT payment's gas in ETH", async () => {
    const token = target({ method: "usdt", network: "sepolia", asset: "TEST-USDT", unit: "token-base", decimals: 6 });
    const { user, engine } = show(incomingRequest({ amount: 1_000_000, target: token }));
    engine.on("preparePayment", reviewOf);
    expect(screen.getByRole("textbox", { name: "Maximum gas (ETH)" })).toHaveValue("0.001");
    await user.click(payButton());
    await screen.findByRole("region", { name: "Payment review" });
    expect(engine.callsTo("preparePayment")[0]).toMatchObject({ feeCap: 10 ** 15, network: "testnet" });
  });
});

describe("a way of paying that is off in this chat", () => {
  it("keeps a Cashu request readable but offers nothing to pay it with", () => {
    show(incomingRequest({ mints: [REAL_MINT], invoice: LIVE_MAINNET }), { wallet: { mints: [mint(REAL_MINT, 900)] }, link: { paymentMethods: { ...ALL_ON, cashu: false, lightning: false } } });
    expect(screen.getByTestId("payment-off")).toHaveTextContent("This way of paying is off in this chat.");
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
  });

  it("goes by the request's own rail", () => {
    show(incomingRequest({ target: target({ method: "arkade" }) }), { link: { paymentMethods: { ...ALL_ON, arkade: false } } });
    expect(screen.getByTestId("payment-off")).toBeInTheDocument();
  });

  it("still pays when only another rail is off", () => {
    show(incomingRequest({ target: target({ method: "arkade" }) }), { link: { paymentMethods: { ...ALL_ON, bark: false } } });
    expect(screen.queryByTestId("payment-off")).not.toBeInTheDocument();
    expect(payButton()).toBeEnabled();
  });
});

describe("paying a request's invoice over Lightning", () => {
  // No mint in common: the invoice is what can be paid, through the Lightning source.
  const lightningRequest = () => incomingRequest({ amount: 2_100, invoice: LIVE_MAINNET, mints: ["https://other.example"] });
  const quote = (patch = {}) => ({ quote: "q-1", mint: "", amount: 2_100, feeReserve: 5, source: "cln-1", ...patch });

  it("shows what the Mainnet Lightning source would spend, then pays with the fee ceiling once confirmed as real money", async () => {
    const { user, engine } = show(lightningRequest(), { wallet: { lightning: lightningSource({ providerId: "cln-1", alias: "My node" }) } });
    engine.on("walletQuoteInvoice", () => quote()).on("payRequest", () => undefined);
    expect(screen.queryByRole("combobox", { name: "Cashu mint" })).not.toBeInTheDocument();
    // 3% of the amount, as the engine pays requests under.
    expect(screen.getByRole("textbox", { name: "Maximum fee (sats)" })).toHaveValue("63");
    await user.click(payButton());
    expect(engine.callsTo("walletQuoteInvoice")).toEqual([{ invoice: LIVE_MAINNET, via: undefined, network: "mainnet" }]);
    const review = await screen.findByTestId("payment-review");
    expect(review).toHaveTextContent("Pay 2,100 sats over Lightning");
    expect(review).toHaveTextContent("Through My node · fee up to 5 sats");
    expect(payButton()).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Approve payment" }));
    // Real money asks once more, in words; Back sends nothing.
    const confirm = screen.getByTestId("review-mainnet-confirm");
    expect(confirm).toHaveTextContent("Real money. This sends 2,100 sats");
    await user.click(screen.getByTestId("review-confirm-back"));
    expect(engine.callsTo("payRequest")).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Approve payment" }));
    await user.click(screen.getByTestId("review-confirm-send"));
    expect(engine.callsTo("payRequest")).toEqual([{ linkId: "link-1", paymentId: "pay-1", via: "lightning", maxFee: 63, network: "mainnet", confirmedReal: true }]);
    await expect.poll(() => screen.queryByTestId("payment-review")).toBeNull();
  });

  it("says the Cashu mints pay when the quote names no source", async () => {
    const { user, engine } = show(lightningRequest());
    engine.on("walletQuoteInvoice", () => quote({ source: undefined }));
    await user.click(payButton());
    expect(await screen.findByTestId("payment-review")).toHaveTextContent("Through the Cashu mints · fee up to 5 sats");
  });

  it("pays nothing on Cancel", async () => {
    const { user, engine } = show(lightningRequest());
    engine.on("walletQuoteInvoice", () => quote());
    await user.click(payButton());
    await screen.findByTestId("payment-review");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("payment-review")).not.toBeInTheDocument();
    expect(engine.callsTo("payRequest")).toEqual([]);
  });

  it("goes over Lightning when Cashu is off in this chat, even with a mint in common", async () => {
    const { user, engine } = show(incomingRequest({ amount: 2_100, invoice: LIVE_MAINNET, mints: [REAL_MINT] }), {
      wallet: { mints: [mint(REAL_MINT, 9_000)] }, link: { paymentMethods: { ...ALL_ON, cashu: false } },
    });
    engine.on("walletQuoteInvoice", () => quote());
    await user.click(payButton());
    expect(await screen.findByTestId("payment-review")).toHaveTextContent("over Lightning");
    expect(engine.callsTo("preparePayment")).toEqual([]);
  });

  it("says test sats for a regtest invoice, and quotes it on the Testnet wallet", async () => {
    const { user, engine } = show(incomingRequest({ amount: 250_000, invoice: LIVE_REGTEST }));
    engine.on("walletQuoteInvoice", () => quote({ amount: 250_000 }));
    await user.click(payButton());
    expect(await screen.findByTestId("payment-review")).toHaveTextContent("Pay 250,000 test sats over Lightning");
    expect(engine.callsTo("walletQuoteInvoice")).toEqual([{ invoice: LIVE_REGTEST, via: undefined, network: "testnet" }]);
  });

  it("says test sats for every fee of a Testnet request: the ceiling, the fee line and a fee above it", async () => {
    const { user, engine } = show(incomingRequest({ amount: 250_000, invoice: LIVE_REGTEST }));
    engine.on("walletQuoteInvoice", () => quote({ amount: 250_000 }));
    const fee = screen.getByRole("textbox", { name: "Maximum fee (test sats)" });
    await user.click(payButton());
    expect(await screen.findByTestId("payment-review")).toHaveTextContent(/· fee up to 5 test sats/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.clear(fee);
    await user.type(fee, "2");
    await user.click(payButton());
    expect(await screen.findByText("The Lightning fee (up to 5 test sats) is above your maximum")).toBeInTheDocument();
  });

  it("shows the Testnet Lightning source for a Testnet request, not the Mainnet one", async () => {
    // One source per network: the review names the one of the request's network.
    const { user, engine } = show(incomingRequest({ amount: 250_000, invoice: LIVE_REGTEST }), { wallet: { lightning: lightningSource({ mode: "testnet", providerId: "cln-test", alias: "Test node" }) } });
    engine.on("walletQuoteInvoice", () => quote({ amount: 250_000, source: "cln-test" })).on("payRequest", () => undefined);
    await user.click(payButton());
    expect(await screen.findByTestId("payment-review")).toHaveTextContent("Through Test node");
    await user.click(screen.getByRole("button", { name: "Approve payment" }));
    expect(engine.callsTo("payRequest")).toEqual([expect.objectContaining({ paymentId: "pay-1", via: "lightning", network: "testnet" })]);
  });

  it("refuses an invoice for another amount than the one requested", async () => {
    const { user, engine } = show(lightningRequest());
    engine.on("walletQuoteInvoice", () => quote({ amount: 2_000 }));
    await user.click(payButton());
    expect(await screen.findByText("The invoice does not match the requested amount")).toBeInTheDocument();
    expect(screen.queryByTestId("payment-review")).not.toBeInTheDocument();
  });

  it("refuses a fee above the ceiling", async () => {
    const { user, engine } = show(lightningRequest());
    engine.on("walletQuoteInvoice", () => quote({ feeReserve: 100 }));
    await user.click(payButton());
    expect(await screen.findByText("The Lightning fee (up to 100 sats) is above your maximum")).toBeInTheDocument();
  });

  it("drops the red line of a failed attempt once the request is paid", async () => {
    const { user, engine } = show(incomingRequest({ amount: 250_000, invoice: LIVE_REGTEST }), { wallet: { lightning: lightningSource({ mode: "testnet", providerId: "fake-lightning" }) } });
    engine.on("walletQuoteInvoice", () => quote({ amount: 250_000, source: "fake-lightning" })).on("payRequest", () => { throw new Error("No route"); });
    await user.click(payButton());
    await user.click(await screen.findByRole("button", { name: "Approve payment" }));
    expect(await screen.findByText("No route")).toBeInTheDocument();
    // Paid all the same (another attempt, another device, the payee's own word): the request says Paid, and only that.
    act(() => engine.update({ payments: { "pay-1": paymentView(incomingRequest({ amount: 250_000, invoice: LIVE_REGTEST, state: "settled" })) } }));
    expect(status()).toHaveTextContent(/^Paid$/);
    expect(screen.queryByText("No route")).not.toBeInTheDocument();
  });

  it("never approves more than the card says it holds, and says why", async () => {
    const { user, engine } = show(incomingRequest({ amount: 250_000, invoice: LIVE_REGTEST }), { wallet: { lightning: lightningSource({ mode: "testnet", providerId: "fake-lightning", balance: 100_000 }) } });
    engine.on("walletQuoteInvoice", () => quote({ amount: 250_000, source: "fake-lightning" })).on("payRequest", () => undefined);
    await user.click(payButton());
    const review = await screen.findByTestId("payment-review");
    expect(within(review).getByTestId("payment-lightning-over")).toHaveTextContent("More than the 100,000 test sats on this card.");
    expect(screen.getByRole("button", { name: "Approve payment" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Approve payment" }));
    expect(engine.callsTo("payRequest")).toEqual([]);
    // It took in enough meanwhile: Approve is back, with nothing to say.
    act(() => engine.update({ wallet: { lightning: lightningSource({ mode: "testnet", providerId: "fake-lightning", balance: 300_000 }) } }));
    expect(screen.queryByTestId("payment-lightning-over")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve payment" }));
    expect(engine.callsTo("payRequest")).toEqual([expect.objectContaining({ paymentId: "pay-1", via: "lightning" })]);
  });

  it("leaves Approve to the node when the card does not say what it holds", async () => {
    const { user, engine } = show(incomingRequest({ amount: 250_000, invoice: LIVE_REGTEST }), { wallet: { lightning: lightningSource({ mode: "testnet", providerId: "fake-lightning" }) } });
    engine.on("walletQuoteInvoice", () => quote({ amount: 250_000, source: "fake-lightning" })).on("payRequest", () => undefined);
    await user.click(payButton());
    await screen.findByTestId("payment-review");
    expect(screen.queryByTestId("payment-lightning-over")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve payment" }));
    expect(engine.callsTo("payRequest")).toEqual([expect.objectContaining({ paymentId: "pay-1", via: "lightning" })]);
  });
});

describe("taking ecash back", () => {
  it("takes back ecash the contact has not picked up", async () => {
    const { user, engine } = show({ kind: "payment", direction: "out", state: "pending" });
    engine.on("reclaimPayment", () => undefined);
    await user.click(screen.getByRole("button", { name: "Take it back" }));
    expect(engine.callsTo("reclaimPayment")).toEqual([{ paymentId: "pay-1" }]);
  });

  it("shows why it could not be taken back", async () => {
    const { user, engine } = show({ kind: "payment", direction: "out", state: "failed", target: target({ method: "cashu", network: "bitcoin", provider: REAL_MINT }) });
    engine.on("reclaimPayment", () => { throw new Error("Already redeemed"); });
    await user.click(screen.getByRole("button", { name: "Take it back" }));
    expect(await screen.findByText("Already redeemed")).toBeInTheDocument();
  });

  it.each([
    ["ecash that arrived", { direction: "in" as const }],
    ["ecash already picked up", { state: "settled" as const }],
    ["an Ark payment", { target: target({ method: "arkade" }) }],
  ])("offers nothing to take back for %s", (_, patch) => {
    show({ kind: "payment", direction: "out", state: "pending", ...patch });
    expect(screen.queryByRole("button", { name: "Take it back" })).not.toBeInTheDocument();
  });
});

describe("paying with another wallet", () => {
  it("shows the invoice to scan or copy, and hides it again", async () => {
    const { user } = show(incomingRequest({ amount: 2_100, invoice: LIVE_MAINNET }));
    const toggle = screen.getByRole("button", { name: "Pay with another wallet" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Hide");
    expect(screen.getByText(LIVE_MAINNET)).toBeInTheDocument();
    expect(screen.getByText(/Paid from any Lightning wallet/)).toBeInTheDocument();
    await user.click(toggle);
    expect(screen.queryByText(LIVE_MAINNET)).not.toBeInTheDocument();
  });

  it("shows an on-chain request's address, paid after a confirmation", async () => {
    const { user } = show(incomingRequest({ target: target({ method: "bitcoin", network: "signet", provider: "onchain", address: "tb1qpayee" }) }));
    await user.click(screen.getByRole("button", { name: "Pay with another wallet" }));
    expect(screen.getByText("tb1qpayee")).toBeInTheDocument();
    expect(screen.getByText(/Paid from any Bitcoin wallet.*after one confirmation/)).toBeInTheDocument();
  });

  it("hands another wallet only an invoice for the amount shown, and beside an address only of its network", async () => {
    // Kept from before the engine checked it: an invoice for another amount, or of real money beside a test address.
    const onchain = target({ method: "bitcoin", network: "signet", provider: "onchain", address: "tb1qpayee" });
    const { user, unmount } = show(incomingRequest({ amount: 1_000, target: onchain, invoice: liveMainnetInvoice(100_000) }));
    await user.click(screen.getByRole("button", { name: "Pay with another wallet" }));
    expect(screen.getByTestId("payment-external-link").getAttribute("href")).toBe("bitcoin:tb1qpayee?amount=0.00001");
    unmount();
    const same = show(incomingRequest({ amount: 1_000, target: onchain, invoice: liveMainnetInvoice(1_000) }));
    await same.user.click(screen.getByRole("button", { name: "Pay with another wallet" }));
    expect(screen.getByTestId("payment-external-link").getAttribute("href")).not.toContain("lightning=");
    same.unmount();
    show(incomingRequest({ amount: 1_000, invoice: liveMainnetInvoice(100_000) }));
    expect(screen.queryByRole("button", { name: "Pay with another wallet" })).not.toBeInTheDocument();
  });

  it("has nothing to show for an ecash-only request", () => {
    show(incomingRequest({ mints: [REAL_MINT] }), { wallet: { mints: [mint(REAL_MINT, 900)] } });
    expect(screen.queryByRole("button", { name: "Pay with another wallet" })).not.toBeInTheDocument();
  });
});

describe("an expired request", () => {
  // REGTEST_INVOICE expired in 2017: with no mint in common, its invoice was the only way to pay the request.
  const expiredInvoice = (patch: Partial<PaymentView> = {}) => ({ kind: "request" as const, amount: 250_000, invoice: REGTEST_INVOICE, ...patch });

  it("says so to the payer, and offers nothing to pay it with, not even its invoice to another wallet", () => {
    show(incomingRequest(expiredInvoice()), { wallet: { mints: [mint(TEST_MINT, 0)], lightning: lightningSource({ mode: "testnet", providerId: "fake-lightning" }) } });
    expect(status()).toHaveTextContent("Expired · ask your contact for a new request");
    expect(screen.getByTestId("payment-bubble")).toHaveAttribute("data-expired");
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pay with another wallet" })).not.toBeInTheDocument();
  });

  it("says so to the requester, who asks again", () => {
    show(expiredInvoice({ direction: "out" }));
    expect(status()).toHaveTextContent("Expired · ask again with a new request");
  });

  it("stays open while ecash of a mint in common still pays it, without handing out the dead invoice", () => {
    show(incomingRequest(expiredInvoice({ mints: [TEST_MINT] })), { wallet: { mints: [mint(TEST_MINT, 300_000)] } });
    expect(status()).toHaveTextContent("Waiting for payment");
    expect(payButton()).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Pay with another wallet" })).not.toBeInTheDocument();
  });

  it("stays open on the requester's side while it names a mint the payer may share", () => {
    show(expiredInvoice({ direction: "out", mints: [TEST_MINT] }));
    expect(status()).toHaveTextContent("Waiting for payment");
  });

  it("goes by its target's deadline on other rails: an Ark request past it reads expired on both sides", () => {
    const lapsed = target({ expiresAt: Date.now() - 1_000 });
    const { unmount } = show(incomingRequest({ target: lapsed }));
    expect(status()).toHaveTextContent("Expired · ask your contact for a new request");
    expect(screen.queryByRole("button", { name: "Review payment" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pay with another wallet" })).not.toBeInTheDocument();
    unmount();
    show({ kind: "request", direction: "out", target: lapsed });
    expect(status()).toHaveTextContent("Expired · ask again with a new request");
  });

  it("turns expired while it is shown, once its deadline passes", async () => {
    show(incomingRequest({ target: target({ expiresAt: Date.now() + 300 }) }));
    expect(status()).toHaveTextContent("Waiting for payment");
    expect(screen.getByRole("button", { name: "Pay with another wallet" })).toBeInTheDocument();
    expect(await screen.findByText("Expired · ask your contact for a new request", undefined, { timeout: 3_000 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pay with another wallet" })).not.toBeInTheDocument();
  });

  it("is not called expired while a payment of it is on its way: that one may still have gone through", () => {
    show(incomingRequest(expiredInvoice()), { wallet: { mints: [], intents: [{ ...reviewOf({ target: target(), amount: 250_000, feeCap: 10, payee: "peer", linkId: "link-1", requestId: "pay-1" }), state: "submitted" }] } });
    expect(status()).not.toHaveTextContent("Expired");
  });

  it("is not called expired on the requester's side while the contact's on-chain payment of it waits for a confirmation", () => {
    const lapsed = target({ method: "bitcoin", provider: "onchain", address: "tb1qpayee", expiresAt: Date.now() - 60_000 });
    const request = paymentView({ kind: "request", direction: "out", target: lapsed });
    const receipt = paymentView({ id: "pay-2", requestId: "pay-1", target: lapsed, txid: "ab".repeat(32) });
    fakeEngine.setState({ links: [linkView()], wallet: { mints: [] }, payments: { "pay-1": request, "pay-2": receipt } });
    const { unmount } = renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" />);
    expect(status()).not.toHaveTextContent("Expired");
    expect(screen.getByTestId("payment-bubble")).not.toHaveAttribute("data-expired");
    unmount();
    // Once that payment failed, nothing is on its way any more.
    fakeEngine.setState({ links: [linkView()], wallet: { mints: [] }, payments: { "pay-1": request, "pay-2": { ...receipt, state: "failed" } } });
    renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" />);
    expect(status()).toHaveTextContent("Expired · ask again with a new request");
  });

  // Every bubble reads the engine's state anew on each change (up to 20 a second while a file moves): looking through
  // every payment for one on its way before the deadline, when it changes nothing, took ~9 ms per state for 30 open
  // requests in a wallet of 2,000 payments.
  it("does not look for the contact's payment of a request you sent before its deadline", () => {
    const onItsWay = vi.spyOn(servicesPlatform!.wallet!, "paymentOnItsWay");
    try {
      const open = target({ method: "bitcoin", provider: "onchain", address: "tb1qpayee", expiresAt: Date.now() + 60 * 60_000 });
      show({ kind: "request", direction: "out", target: open });
      expect(status()).toHaveTextContent("Waiting for payment");
      for (let i = 0; i < 10; i++) act(() => fakeEngine.setState({ links: [linkView()], wallet: { mints: [] }, payments: { "pay-1": paymentView({ kind: "request", direction: "out", target: open }) } }));
      expect(onItsWay).not.toHaveBeenCalled();
    } finally {
      onItsWay.mockRestore();
    }
  });

  it("says it in the app's language", () => {
    fakeEngine.setState({ links: [linkView()], wallet: { mints: [] }, payments: { "pay-1": paymentView(expiredInvoice({ direction: "out" })) } });
    renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" />, { language: "pt" });
    expect(status()).toHaveTextContent("Expirado · peça de novo com um novo pedido");
  });
});

// covers: payments.chat.review, payments.cashu.request, payments.cashu.reclaim, payments.external
describe("a money card in a chat on a phone", () => {
  /**
   * A money card in a chat and its review, on a phone or any touch screen: what can be pressed is 44 px tall
   * (`touch:min-h-11`), as the app's other buttons are there. They were 28 px (Review payment, Pay with another wallet,
   * Take it back, the fee field) and 32 px (Approve, Cancel), and Payment details 16 px. The desktop keeps its sizes.
   */
  const show = (payment: Partial<PaymentView>) => {
    fakeEngine.setState({ links: [linkView()], wallet: { mints: [mint(REAL_MINT, 5_000), mint(TEST_MINT, 0)] }, payments: { "pay-1": paymentView(payment) } });
    return renderApp(<PaymentBubble paymentId="pay-1" peerPubKey="peer" fallbackText="[a payment]" />);
  };

  it("a request's Review payment, Pay with another wallet and fee field are thumb-sized", () => {
    show({ kind: "request", direction: "in", amount: 2_100, invoice: liveMainnetInvoice(2_100) });
    expect(screen.getByRole("button", { name: "Review payment" })).toHaveClass("touch:min-h-11");
    expect(screen.getByRole("button", { name: "Pay with another wallet" })).toHaveClass("touch:min-h-11");
    expect(screen.getByRole("textbox", { name: /Maximum fee/ })).toHaveClass("touch:min-h-11");
  });

  it("ecash sent has a thumb-sized Take it back", () => {
    show({ kind: "payment", direction: "out", state: "pending" });
    expect(screen.getByRole("button", { name: "Take it back" })).toHaveClass("touch:min-h-11");
  });

  it("its review's Approve, Cancel and Payment details are thumb-sized", () => {
    const review = { method: "cashu", network: "cashu-test", provider: TEST_MINT, asset: "BTC", unit: "sat", address: "pay-1", expiresAt: Date.now() + 60_000,
      id: "review-1", payee: "peer", amount: 30, fee: 2, feeCap: 10, createdAt: 0, state: "pending" } as Review;
    renderApp(<PaymentReview review={review} wallet={Object.create(servicesPlatform!.wallet) as WalletPlatform} onClose={() => {}} />);
    expect(screen.getByTestId("review-approve")).toHaveClass("touch:min-h-11");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("touch:min-h-11");
    expect(screen.getByText("Payment details")).toHaveClass("touch:min-h-11");
  });
});

// covers: payments.external, wallet.ark.boarding
describe("the QR code's name for a screen reader", () => {
  const address = "bc1pe4cr9ugwk8p252z4vetllpzmvkyu4durcua2utepf0svhyz2kepqyryua8";

  it("a wallet's own address is a receiving address", () => {
    renderApp(<Address value={address} uri={`bitcoin:${address}`} testId="ark-boarding-address" />);
    expect(screen.getByRole("img", { name: "Receiving address" })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Payment QR code" })).toBeNull();
  });

  it("someone else's invoice, paid with another wallet, is a payment", () => {
    renderApp(<PayExternally uri={`bitcoin:${address}`} value={address} testId="payment-external" onPaid={async () => undefined} />);
    expect(screen.getByRole("img", { name: "Payment QR code" })).toBeInTheDocument();
  });

  it("no QR code before there is an address", () => {
    renderApp(<Address value={undefined} testId="ark-boarding-address" />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByTestId("ark-boarding-address-pending")).toBeInTheDocument();
  });
});
