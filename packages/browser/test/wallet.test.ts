import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, HttpResponseError, MintOperationError, NetworkError, getDecodedToken, type Proof } from "@cashu/cashu-ts";
import { LIMITS } from "@ghostly/core";
import { CashuWallet, MINT_TIMEOUT_MS } from "../src/engine/wallet";
import { MELT_REQUEST_TIMEOUT_MS, SWAP_SETTLED_MS } from "../src/engine/paymentAdapters/cashu";
import type { PendingMelt, StoredPayment, StoredProof, StoredQuote, WalletTx } from "../src/shared/types";
import { bech32 } from "@scure/base";
import { FakeWallet, failures, mint, resetDb, rows, seed } from "./fakes";
import { fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";
import { BITCOIN_INVOICE_ON_TESTNET, TEST_MINT, declareTestMints, fakesLightning } from "../src/shared/mints";
// covers: wallet.cashu.receive-lightning, wallet.cashu.pay-invoice, payments.cashu.send

vi.mock("../src/shared/idb", async () => (await import("./fakes")).idbModule);
vi.mock("@cashu/cashu-ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cashu/cashu-ts")>()),
  Wallet: (await import("./fakes")).FakeWallet,
}));

const MINT = "https://mint.example";
const KEYSET = "009a1f293253e41e";
const C = `02${"ab".repeat(32)}`;

const proof = (amount: number, secret: string): Proof => ({ id: KEYSET, amount: Amount.from(amount), secret, C }) as Proof;
const stored = (amount: number, secret: string): StoredProof => ({ mint: MINT, id: KEYSET, amount, secret, C });

function setup() {
  const events = { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() };
  const wallet = new CashuWallet(() => [MINT], events);
  return { wallet, events };
}

const balance = () => rows<StoredProof>("proofs").filter((p) => !p.reserved).reduce((sum, p) => sum + p.amount, 0);

beforeEach(() => {
  resetDb();
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("stopped with the engine (WISP 06: the check after a handoff's stop is final)", () => {
  it("polls nothing and schedules nothing once stopped, and waits for a swap in its lock to end", async () => {
    vi.useFakeTimers();
    try {
      seed("quotes", [{ quote: "q-open", mint: MINT, amount: 100, invoice: "lnbc1", createdAt: 0, expiresAt: Date.now() + 60 * 60_000 }]);
      mint.checkMintQuoteBolt11.mockResolvedValue({ state: "UNPAID" });
      const { wallet } = setup();
      let finish!: () => void;
      const swap = (wallet as unknown as { locked<T>(m: string, t: () => Promise<T>): Promise<T> }).locked(MINT, () => new Promise<void>((resolve) => { finish = resolve; }));
      let stopped = false;
      const stopping = wallet.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped, "a swap inside the lock ends first").toBe(false);
      finish();
      await swap;
      await stopping;
      expect(wallet.swapping).toBe(false);
      mint.checkMintQuoteBolt11.mockClear();
      await wallet["pollQuotes"]();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mint.checkMintQuoteBolt11).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});

describe("Lightning in: mint quotes", () => {
  const quote = (over: Partial<StoredQuote> = {}): StoredQuote => ({
    quote: "q1",
    mint: MINT,
    amount: 100,
    invoice: "lnbc1",
    createdAt: 0,
    expiresAt: Date.now() - 10 * 60_000,
    ...over,
  });

  it("mints an invoice that was paid after it expired, instead of dropping it", async () => {
    seed("quotes", [quote()]);
    mint.checkMintQuoteBolt11.mockResolvedValue({ state: "PAID" });
    mint.mintProofsBolt11.mockResolvedValue([proof(64, "a"), proof(32, "b"), proof(4, "c")]);
    const { wallet, events } = setup();

    await wallet["pollQuotes"]();

    expect(balance()).toBe(100);
    expect(rows("quotes")).toHaveLength(0);
    // Its quote goes with it: the invoice on the Receive screen knows it was this one, not other money of its amount.
    expect(rows<WalletTx>("walletTx")).toMatchObject([{ kind: "lightning-in", amount: 100, fee: 0, quote: "q1" }]);
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
  });

  it("drops an expired quote only once the mint says it is unpaid", async () => {
    const hour = 3_600_000, now = Date.now();
    seed("quotes", [
      quote({ createdAt: now - 72 * hour, expiresAt: now - 71 * hour }),
      quote({ quote: "fresh", expiresAt: now + 60_000 }),
      // From an earlier run, its hour gone by the wall clock only lately: that clock may have stepped forward while the
      // app was closed, so its hour starts again in this run.
      quote({ quote: "lately", createdAt: now - 2 * hour, expiresAt: now - hour }),
    ]);
    mint.checkMintQuoteBolt11.mockResolvedValue({ state: "UNPAID" });
    await setup().wallet["pollQuotes"](true);
    expect(rows<StoredQuote>("quotes").map((q) => q.quote).sort()).toEqual(["fresh", "lately"]);
  });

  it("keeps an expired quote when the mint cannot be asked", async () => {
    seed("quotes", [quote()]);
    mint.checkMintQuoteBolt11.mockRejectedValue(new Error("offline"));
    await setup().wallet["pollQuotes"]();
    expect(rows("quotes")).toHaveLength(1);
  });

  it("keeps an issued quote the wallet holds no ecash for, and stops asking about it", async () => {
    seed("quotes", [quote()]);
    mint.checkMintQuoteBolt11.mockResolvedValue({ state: "ISSUED" });
    const { wallet } = setup();
    await wallet["pollQuotes"]();
    await wallet["pollQuotes"]();
    expect(rows<StoredQuote>("quotes")).toMatchObject([{ quote: "q1", issuedUnclaimed: true }]);
    expect(mint.checkMintQuoteBolt11).toHaveBeenCalledOnce();
  });

  it("keeps the quote when the ecash could not be stored", async () => {
    seed("quotes", [quote()]);
    mint.checkMintQuoteBolt11.mockResolvedValue({ state: "PAID" });
    mint.mintProofsBolt11.mockResolvedValue([proof(64, "a")]);
    failures.nextTransact = true;
    await setup().wallet["pollQuotes"]();
    expect(rows("quotes")).toHaveLength(1);
    expect(balance()).toBe(0);
  });
});

describe("Lightning in: which mint issues the invoice", () => {
  it("skips a mint that does not answer, and the next one issues the invoice", async () => {
    vi.useFakeTimers();
    try {
      mint.createMintQuoteBolt11.mockImplementation((url: string) => url === "https://down.example" ? new Promise(() => {}) : Promise.resolve({ quote: "q", request: "lnbc100", expiry: null }));
      const wallet = new CashuWallet(() => ["https://down.example", MINT], { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() });
      const receiving = wallet.receiveLightning(100);
      await vi.advanceTimersByTimeAsync(MINT_TIMEOUT_MS + 1);
      await expect(receiving).resolves.toMatchObject({ mint: MINT, invoice: "lnbc100" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says which mint failed when none answers", async () => {
    vi.useFakeTimers();
    try {
      mint.createMintQuoteBolt11.mockImplementation(() => new Promise(() => {}));
      const { wallet } = setup();
      const receiving = wallet.receiveLightning(100);
      const settled = expect(receiving).rejects.toThrow("No mint could create an invoice: mint.example did not answer");
      await vi.advanceTimersByTimeAsync(MINT_TIMEOUT_MS + 1);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("a mint that fails the invoice (a 503, a closed socket) is named, with the next step; its own words kept last", async () => {
    const socket = "fetch failed (other side closed, UND_ERR_SOCKET) at https://mint.example";
    for (const [failure, said] of [[new HttpResponseError("down", 503), "down"], [new NetworkError(socket), socket]] as const) {
      mint.createMintQuoteBolt11.mockRejectedValueOnce(failure);
      await expect(setup().wallet.receiveLightning(100)).rejects.toMatchObject({
        engineCode: "mintFailedInvoice",
        message: `mint.example could not create an invoice right now: try again later. The mint said: ${said}`,
      });
    }
    // A refusal is the mint's word on this amount: said as it said it.
    mint.createMintQuoteBolt11.mockRejectedValueOnce(new MintOperationError(20000, "Amount too large"));
    await expect(setup().wallet.receiveLightning(100)).rejects.toThrow(/^No mint could create an invoice: Amount too large$/);
    expect(rows("quotes")).toEqual([]);
  });
});

describe("Lightning out: melts", () => {
  const INVOICE = fakeInvoice(90, new Uint8Array(32).fill(9));
  const meltQuote = (state: string, change?: unknown[]) => ({
    quote: "m1",
    request: INVOICE,
    amount: Amount.from(90),
    fee_reserve: Amount.from(10),
    unit: "sat",
    state,
    expiry: 0,
    change,
  });

  beforeEach(() => {
    // 108 sats; paying 90 + 10 reserve hands 64 + 32 + 4 to the mint and keeps 8.
    seed("proofs", [stored(64, "a"), stored(32, "b"), stored(8, "c"), stored(4, "d")]);
    mint.send.mockResolvedValue({ keep: [proof(8, "c")], send: [proof(64, "a"), proof(32, "b"), proof(4, "d")] });
    mint.createMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
  });
  // Only a quote shown to the person is paid: each payment is quoted first, as the app does.
  const pay = async (wallet: CashuWallet) => {
    const { quote, mint: at } = await wallet.quoteInvoice(INVOICE);
    return wallet.payQuote(quote, at);
  };
  /** Asks about the pending payments once no request of theirs can reach the mint any more: that long really passed. */
  const pollWhenOverdue = async (wallet: CashuWallet) => {
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(performance.now() + MELT_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + MELT_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS });
    try { await wallet["pollMelts"](); } finally { vi.useRealTimers(); monotonic.mockRestore(); }
  };

  it("reserves the proofs of a pending payment, then drops them once the mint pays it", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PENDING"));
    mint.completeMelt.mockResolvedValue({ quote: meltQuote("PENDING"), change: [], outputData: [] });
    const { wallet, events } = setup();

    expect(await pay(wallet)).toBe(false);
    expect(balance()).toBe(8);
    expect(rows<StoredProof>("proofs").filter((p) => p.reserved)).toHaveLength(3);
    expect(rows<PendingMelt>("melts")).toMatchObject([{ quote: "m1", amount: 90, outlay: 100, secrets: ["a", "b", "d"] }]);

    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PAID", []));
    await wallet["pollMelts"]();

    expect(rows<StoredProof>("proofs").map((p) => p.secret)).toEqual(["c"]);
    expect(rows("melts")).toHaveLength(0);
    expect(rows<WalletTx>("walletTx")).toMatchObject([{ kind: "lightning-out", amount: 90, fee: 10 }]);
    expect(events.onMeltResolved).toHaveBeenCalledWith(expect.objectContaining({ quote: "m1" }), true);
  });

  it("gives the proofs of a pending payment back when it fails and the mint says they are unspent", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PENDING"));
    mint.completeMelt.mockResolvedValue({ quote: meltQuote("PENDING"), change: [], outputData: [] });
    const { wallet, events } = setup();
    await pay(wallet);

    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    await pollWhenOverdue(wallet);

    expect(balance()).toBe(108);
    expect(rows("melts")).toHaveLength(0);
    expect(events.onMeltResolved).toHaveBeenCalledWith(expect.objectContaining({ quote: "m1" }), false);
  });

  it("gives the proofs of a payment the mint answered pending back at the next round once it fails, with no wait", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PENDING"));
    mint.completeMelt.mockResolvedValue({ quote: meltQuote("PENDING"), change: [], outputData: [] });
    const { wallet, events } = setup();
    expect(await pay(wallet)).toBe(false);

    // The mint answered the request itself: no other request of it can land, so its UNPAID is final at once.
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    await wallet["pollMelts"]();

    expect(balance()).toBe(108);
    expect(rows("melts")).toHaveLength(0);
    expect(events.onMeltResolved).toHaveBeenCalledWith(expect.objectContaining({ quote: "m1" }), false);
  });

  it("keeps the proofs reserved while the mint still has them pending", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PENDING"));
    mint.completeMelt.mockResolvedValue({ quote: meltQuote("UNPAID"), change: [], outputData: [] });
    mint.checkProofsStates.mockResolvedValue([{ state: "PENDING" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    const { wallet } = setup();
    // The melt came back UNPAID, but the quote itself still reads PENDING.
    expect(await pay(wallet)).toBe(false);
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    await wallet["pollMelts"]();
    expect(balance()).toBe(8);
    expect(rows("melts")).toHaveLength(1);
  });

  it("does not put spent proofs back when the mint took them and then errored", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValueOnce(meltQuote("UNPAID")).mockResolvedValue(meltQuote("PAID", []));
    mint.completeMelt.mockRejectedValue(new MintOperationError(10000, "lightning backend hiccup"));
    const { wallet } = setup();

    expect(await pay(wallet)).toBe(true);
    expect(rows<StoredProof>("proofs").map((p) => p.secret)).toEqual(["c"]);
    expect(rows("melts")).toHaveLength(0);
  });

  it("treats a dropped connection as pending, not as failed", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.completeMelt.mockRejectedValue(new TypeError("Failed to fetch"));
    const { wallet } = setup();

    expect(await pay(wallet)).toBe(false);
    expect(balance()).toBe(8);
    expect(rows("melts")).toHaveLength(1);
  });

  it("keeps a payment whose answer was lost pending when the device clock steps forward, and books it paid when the mint pays it", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.completeMelt.mockRejectedValue(new TypeError("Failed to fetch"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    const { wallet, events } = setup();
    expect(await pay(wallet)).toBe(false);

    // An hour on the device clock, a few ms in fact: the request may still reach the mint.
    const start = performance.now();
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(start);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60_000 });
    try {
      await wallet["pollMelts"]();
      expect(balance()).toBe(8);
      expect(rows("melts")).toHaveLength(1);
      expect(events.onMeltResolved).not.toHaveBeenCalled();

      // It lands, and the mint pays the invoice with those proofs: the next round books it.
      mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PAID", []));
      vi.setSystemTime(Date.now() + 30_000);
      monotonic.mockReturnValue(start + 30_000);
      await wallet["pollMelts"]();
    } finally { vi.useRealTimers(); monotonic.mockRestore(); }
    expect(rows<StoredProof>("proofs").map((p) => p.secret)).toEqual(["c"]);
    expect(rows<WalletTx>("walletTx")).toMatchObject([{ kind: "lightning-out", amount: 90 }]);
    expect(events.onMeltResolved).toHaveBeenCalledWith(expect.objectContaining({ quote: "m1" }), true);
  });

  it("settles a payment whose answer was lost once its window really passed, whatever the device clock says", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.completeMelt.mockRejectedValue(new TypeError("Failed to fetch"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    const { wallet, events } = setup();
    expect(await pay(wallet)).toBe(false);

    // The clock set back an hour, and the window passed in fact: no request of it can land any more.
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(performance.now() + MELT_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 60 * 60_000 });
    try { await wallet["pollMelts"](); } finally { vi.useRealTimers(); monotonic.mockRestore(); }
    expect(balance()).toBe(108);
    expect(rows("melts")).toHaveLength(0);
    expect(events.onMeltResolved).toHaveBeenCalledWith(expect.objectContaining({ quote: "m1" }), false);
  });

  it("gives a payment found after a restart with a time ahead of the clock its window again, not the time to that clock", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    // Written down by a run whose clock was a day ahead.
    seed("proofs", [stored(8, "c"), { ...stored(64, "a"), reserved: true }, { ...stored(32, "b"), reserved: true }, { ...stored(4, "d"), reserved: true }]);
    seed("melts", [{ quote: "m1", mint: MINT, request: INVOICE, amount: 90, secrets: ["a", "b", "d"], outlay: 100, outputs: [], createdAt: Date.now() + 86_400_000 } satisfies PendingMelt]);
    const { wallet } = setup();
    await wallet["pollMelts"]();
    expect(rows("melts")).toHaveLength(1);

    // The window passes, a day before that run's time: no request of it can land any more.
    await pollWhenOverdue(wallet);
    expect(balance()).toBe(108);
    expect(rows("melts")).toHaveLength(0);
  });

  it("gives the sats back and says so when the mint refuses the payment", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.completeMelt.mockRejectedValue(new MintOperationError(20005, "Invoice already paid"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    const { wallet } = setup();

    // In the app's words, the mint's own kept at the end: "already paid" is still read there (InvoiceBubble.tsx).
    await expect(pay(wallet)).rejects.toMatchObject({ engineCode: "lightningRefused", message: expect.stringMatching(/The mint said: Invoice already paid$/) });
    expect(balance()).toBe(108);
    expect(rows("melts")).toHaveLength(0);
  });

  it("a refusal with nothing lost says no sats left the wallet, in the app's words, the mint's reason kept (agents#2253)", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.completeMelt.mockRejectedValue(new MintOperationError(20000, "Lightning payment\u200b failed:\n no\u202e route\u2066"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    const { wallet } = setup();

    const refused = await pay(wallet).then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({
      engineCode: "lightningRefused",
      values: { reason: "Lightning payment failed: no route" },
      message: "The mint refused this Lightning payment, and no sats left your wallet: it is safe to try again. The mint said: Lightning payment failed: no route",
    });
    expect((refused as Error).cause).toBeInstanceOf(MintOperationError);
    // True of the wallet too: every sat is spendable again, and nothing is booked as a fee.
    expect(balance()).toBe(108);
    expect(rows("melts")).toHaveLength(0);
    expect(rows<WalletTx>("walletTx").filter((tx) => tx.kind === "fee")).toEqual([]);
  });

  it("a refused payment's review pays when Pay is pressed again, as its refusal says it can", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.completeMelt.mockRejectedValueOnce(new MintOperationError(20000, "Lightning payment failed: no route"))
      .mockResolvedValueOnce({ quote: meltQuote("PAID"), change: [], outputData: [] });
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    const { wallet } = setup();
    const { quote, mint: at } = await wallet.quoteInvoice(INVOICE);

    await expect(wallet.payQuote(quote, at)).rejects.toMatchObject({ engineCode: "lightningRefused" });
    // The same review, Pay again: the quote is still the invoice and amount shown, and the mint's quote is unpaid.
    expect(await wallet.payQuote(quote, at)).toBe(true);
    expect(mint.completeMelt).toHaveBeenCalledTimes(2);
  });

  it("books the fee the split before a refused payment cost, and says it", async () => {
    // The split to exact proofs cost the mint's input fee (1 sat): 108 in, 8 kept and 99 to send. The mint then refuses
    // the melt (a test mint says "Invoice already paid" to an invoice it made itself): 107 come back, 1 is gone for good.
    mint.send.mockResolvedValue({ keep: [proof(8, "c")], send: [proof(64, "a2"), proof(32, "b2"), proof(3, "e")] });
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.completeMelt.mockRejectedValue(new MintOperationError(20005, "Invoice already paid"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    const { wallet } = setup();

    await expect(pay(wallet)).rejects.toThrow("Invoice already paid The sats are back in your wallet, less 1 sat the mint kept as its fee.");
    expect(balance()).toBe(107);
    expect(rows("melts")).toHaveLength(0);
    expect(rows<WalletTx>("walletTx")).toMatchObject([{ kind: "fee", amount: 0, fee: 1, mint: MINT }]);
  });

  it("books the fee of a pending payment that ends unpaid, found by the poll", async () => {
    mint.send.mockResolvedValue({ keep: [proof(8, "c")], send: [proof(64, "a2"), proof(32, "b2"), proof(2, "e")] });
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PENDING"));
    mint.completeMelt.mockResolvedValue({ quote: meltQuote("PENDING"), change: [], outputData: [] });
    const { wallet, events } = setup();
    expect(await pay(wallet)).toBe(false);

    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
    mint.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }, { state: "UNSPENT" }, { state: "UNSPENT" }]);
    await pollWhenOverdue(wallet);

    expect(balance()).toBe(106);
    // Its melt quote: the screen that left it pending reads from it how the payment ended.
    expect(rows<WalletTx>("walletTx")).toMatchObject([{ kind: "fee", amount: 0, fee: 2, quote: "m1" }]);
    // The fee goes with the news: a Lightning card through the mints says it, as the Cashu card does from that row.
    expect(events.onMeltResolved).toHaveBeenCalledWith(expect.objectContaining({ quote: "m1" }), false, 2);
  });

  it("refuses to pay an invoice that is already in flight", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("PENDING"));
    mint.completeMelt.mockResolvedValue({ quote: meltQuote("PENDING"), change: [], outputData: [] });
    const { wallet } = setup();
    await pay(wallet);
    await expect(wallet.payQuote("m1", MINT)).rejects.toThrow(/already being paid/);
  });

  it("a mint that fails the quote (a 500, a closed socket) is named, with nothing paid and the next step; its own words kept last", async () => {
    const socket = "fetch failed (other side closed, UND_ERR_SOCKET) at https://mint.example";
    for (const [failure, said] of [[new HttpResponseError("internal error", 500), "internal error"], [new NetworkError(socket), socket]] as const) {
      mint.createMeltQuoteBolt11.mockRejectedValueOnce(failure);
      const { wallet } = setup();
      await expect(wallet.quoteInvoice(INVOICE)).rejects.toMatchObject({
        engineCode: "mintFailedQuote",
        message: `mint.example could not take this payment right now, and no sats left your wallet: try again later. The mint said: ${said}`,
      });
    }
    // A refusal is the mint's word on this invoice: said as it said it.
    mint.createMeltQuoteBolt11.mockRejectedValueOnce(new MintOperationError(20000, "Amount too large"));
    await expect(setup().wallet.quoteInvoice(INVOICE)).rejects.toThrow(/^Amount too large$/);
    expect(balance()).toBe(108);
  });

  it("the mint holding the sats that fails the quote is named, not a later mint with none as \"Not enough sats\"", async () => {
    mint.createMeltQuoteBolt11.mockImplementation((url: string) => url === MINT ? Promise.reject(new HttpResponseError("down", 503)) : Promise.resolve(meltQuote("UNPAID")));
    const wallet = new CashuWallet(() => [MINT, "https://empty.example"], { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() });
    await expect(wallet.quoteInvoice(INVOICE)).rejects.toMatchObject({
      engineCode: "mintFailedQuote",
      message: "mint.example could not take this payment right now, and no sats left your wallet: try again later. The mint said: down",
    });
    expect(mint.createMeltQuoteBolt11).toHaveBeenCalledWith("https://empty.example", INVOICE);
    expect(balance()).toBe(108);
  });

  describe("pays only the invoice and amount shown", () => {
    const nothingSpent = () => {
      expect(mint.send).not.toHaveBeenCalled();
      expect(mint.completeMelt).not.toHaveBeenCalled();
      expect(balance()).toBe(108);
      expect(rows("melts")).toEqual([]);
    };

    it("refuses a quote for another amount than the invoice's", async () => {
      const tenSats = fakeInvoice(10, new Uint8Array(32).fill(3));
      mint.createMeltQuoteBolt11.mockResolvedValue({ ...meltQuote("UNPAID"), request: tenSats });
      const { wallet } = setup();
      await expect(wallet.quoteInvoice(tenSats)).rejects.toThrow(/another amount/);
      nothingSpent();
    });

    it("refuses a quote for another invoice", async () => {
      mint.createMeltQuoteBolt11.mockResolvedValue({ ...meltQuote("UNPAID"), request: fakeInvoice(90, new Uint8Array(32).fill(4)) });
      const { wallet } = setup();
      await expect(wallet.quoteInvoice(INVOICE)).rejects.toThrow(/another amount/);
      nothingSpent();
    });

    it("refuses at pay time a quote the mint changed since it was shown", async () => {
      const changed = [
        { ...meltQuote("UNPAID"), fee_reserve: Amount.from(11) },
        { ...meltQuote("UNPAID"), amount: Amount.from(95) },
        { ...meltQuote("UNPAID"), request: fakeInvoice(90, new Uint8Array(32).fill(5)) },
      ];
      for (const quote of changed) {
        const { wallet } = setup();
        const shown = await wallet.quoteInvoice(INVOICE);
        expect(shown).toMatchObject({ amount: 90, feeReserve: 10 });
        mint.checkMeltQuoteBolt11.mockResolvedValue(quote);
        await expect(wallet.payQuote(shown.quote, shown.mint)).rejects.toThrow(/another amount/);
        nothingSpent();
      }
    });

    it("refuses a quote that was never shown", async () => {
      mint.checkMeltQuoteBolt11.mockResolvedValue(meltQuote("UNPAID"));
      const { wallet } = setup();
      await expect(wallet.payQuote("m1", MINT)).rejects.toThrow(/another amount/);
      nothingSpent();
    });
  });
});

describe("ecash out", () => {
  const payment = (token: string, mintUrl: string): StoredPayment => ({
    id: "p1",
    linkId: "l1",
    kind: "payment",
    direction: "out",
    amount: 40,
    unit: "sat",
    state: "pending",
    createdAt: 0,
    mint: mintUrl,
    token,
  });

  beforeEach(() => {
    seed("proofs", [stored(64, "a"), stored(8, "c")]);
    mint.send.mockResolvedValue({ keep: [proof(16, "k1"), proof(8, "k2")], send: [proof(32, "s1"), proof(8, "s2")] });
  });

  it("stores the token in the same transaction that spends the inputs", async () => {
    const { wallet } = setup();
    const { token } = await wallet.createToken(40, undefined, undefined, payment);
    expect(rows<StoredPayment>("payments")).toMatchObject([{ id: "p1", token }]);
    expect(rows<StoredProof>("proofs").map((p) => p.secret).sort()).toEqual(["k1", "k2"]);
  });

  it("records nothing as sent when the token could not be stored", async () => {
    failures.nextTransact = true;
    const { wallet } = setup();
    await expect(wallet.createToken(40, undefined, undefined, payment)).rejects.toThrow();
    expect(rows("payments")).toHaveLength(0);
    expect(rows<StoredProof>("proofs").map((p) => p.secret).sort()).toEqual(["a", "c"]);
  });
});

describe("ecash out from a wallet of many small coins", () => {
  // A wallet that took in hundreds of small payments: 400 coins of 1 sat, with secrets as long as real ones.
  const secret = (i: number) => i.toString(16).padStart(64, "0");
  const coins = Array.from({ length: 400 }, (_, i) => stored(1, secret(i)));
  // cashu-ts hands back the coins that add up to the amount, as proofs.
  const exactly = (amount: number, proofs: StoredProof[]) => ({ send: proofs.slice(0, amount).map((p) => proof(p.amount, p.secret)) });

  beforeEach(() => {
    seed("proofs", coins);
    vi.spyOn(FakeWallet.prototype, "sendOffline").mockImplementation((amount, proofs) => exactly(amount as number, proofs as StoredProof[]));
    mint.send.mockImplementation(async (amount: number) => ({ keep: [], send: [proof(amount, "s1")] }));
  });
  afterEach(() => { vi.mocked(FakeWallet.prototype.sendOffline).mockRestore(); mint.send.mockReset(); });

  it("sends a few exact coins as they are, with no swap", async () => {
    const { token } = await setup().wallet.createToken(3);
    expect(mint.send).not.toHaveBeenCalled();
    expect(getDecodedToken(token, [KEYSET]).proofs).toHaveLength(3);
  });

  it("swaps when the exact coins would make a token too long for a payment frame", async () => {
    // Before, the 300 coins went out as they were, one token over 32 KiB: the contact's app dropped it unread.
    const { token } = await setup().wallet.createToken(300);
    expect(mint.send).toHaveBeenCalledOnce();
    expect(token.length).toBeLessThanOrEqual(LIMITS.maxPaymentEndpointChars);
    expect(getDecodedToken(token, [KEYSET]).proofs).toHaveLength(1);
  });
});

describe("Lightning out on Testnet: a Bitcoin invoice may be real money", () => {
  const LOCAL = "http://127.0.0.1:3338";
  // Decodable invoices of each chain (checksummed, blank signature: nobody can pay them).
  const invoice = (prefix: "lnbc" | "lntb" | "lnbcrt") => {
    const regtest = fakeInvoice(25, new Uint8Array(32).fill(7));
    const { words } = bech32.decode(regtest as `${string}1${string}`, false);
    return bech32.encode(`${prefix}250n`, words, false);
  };
  const quoted = (request: string) => ({ quote: "m1", amount: Amount.from(25), fee_reserve: Amount.from(2), unit: "sat", state: "UNPAID", expiry: 0, request });
  const testnet = (mints: string[]) => {
    seed("proofs", [MINT, ...mints].map((url, i) => ({ ...stored(64, `p${i}`), mint: url })));
    mint.createMeltQuoteBolt11.mockImplementation((_url: string, request: string) => Promise.resolve(quoted(request)));
    const events = { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() };
    return new CashuWallet((network) => network === "testnet" ? mints : [MINT], events, () => [MINT, ...mints]);
  };

  it("a mint on this machine never pays one with test sats: it may be a real mint", async () => {
    const wallet = testnet([LOCAL]);
    await expect(wallet.quoteInvoice(invoice("lnbc"), "testnet")).rejects.toThrow(BITCOIN_INVOICE_ON_TESTNET);
    expect(mint.createMeltQuoteBolt11).not.toHaveBeenCalled();
    // A test chain's invoice is test money: the local mint pays it.
    for (const prefix of ["lntb", "lnbcrt"] as const) await expect(wallet.quoteInvoice(invoice(prefix), "testnet")).resolves.toMatchObject({ mint: LOCAL, amount: 25 });
  });

  it("the public test mint pays one (its Lightning is fake), and Mainnet pays one as before", async () => {
    const wallet = testnet([LOCAL, TEST_MINT]);
    await expect(wallet.quoteInvoice(invoice("lnbc"), "testnet")).resolves.toMatchObject({ mint: TEST_MINT });
    expect(mint.createMeltQuoteBolt11.mock.calls.map(([url]) => url)).toEqual([TEST_MINT]);
    await expect(wallet.quoteInvoice(invoice("lnbc"), "mainnet")).resolves.toMatchObject({ mint: MINT });
  });

  it("a local mint the operator declared a test server pays one; declaring a remote mint does nothing", async () => {
    declareTestMints([`${LOCAL}/`, "https://mint.example"]);
    const wallet = testnet([LOCAL]);
    await expect(wallet.quoteInvoice(invoice("lnbc"), "testnet")).resolves.toMatchObject({ mint: LOCAL });
    expect(fakesLightning("https://mint.example")).toBe(false);
  });
});

// A restored profile holds the ecash of the day its backup was made. What was spent since still counted in the balance,
// for good, and a payment that picked one of those proofs failed with the mint's "Token already spent".
describe("ecash a profile restore brought back", () => {
  const restored = (amount: number, secret: string): StoredProof => ({ ...stored(amount, secret), unchecked: true });
  const says = (spent: string[]) => mint.checkProofsStates.mockImplementation(async (proofs: { secret: string }[]) => proofs.map((p) => ({ state: spent.includes(p.secret) ? "SPENT" : "UNSPENT" })));

  it("is checked with its mint once: what was spent since the backup is dropped, the rest is kept", async () => {
    seed("proofs", [restored(64, "spent-since"), restored(32, "still-mine"), stored(8, "received-here"), { ...restored(4, "in-a-melt"), reserved: true }]);
    says(["spent-since"]);
    const { wallet, events } = setup();
    expect(balance(), "the backup's balance, before the mint is asked").toBe(104);
    await wallet["checkRestored"]();
    expect(balance()).toBe(40);
    expect(rows<StoredProof>("proofs").map((p) => p.secret).sort()).toEqual(["in-a-melt", "received-here", "still-mine"]);
    expect(rows<StoredProof>("proofs").find((p) => p.secret === "still-mine")).not.toHaveProperty("unchecked");
    // Only the restored ecash that is free is asked about: a reserved proof is its payment's to settle.
    expect(mint.checkProofsStates).toHaveBeenCalledOnce();
    expect((mint.checkProofsStates.mock.calls[0][0] as StoredProof[]).map((p) => p.secret).sort()).toEqual(["spent-since", "still-mine"]);
    expect(events.onChange).toHaveBeenCalled();
    await wallet["checkRestored"]();
    expect(mint.checkProofsStates, "nothing is left to ask about").toHaveBeenCalledOnce();
  });

  it("keeps everything while the mint cannot be asked or holds a proof pending, and asks again later", async () => {
    vi.useFakeTimers();
    try {
      seed("proofs", [restored(64, "a"), restored(32, "b")]);
      mint.checkProofsStates.mockRejectedValueOnce(new Error("mint offline"));
      const { wallet } = setup();
      await wallet["checkRestored"]();
      expect(balance()).toBe(96);
      expect(rows<StoredProof>("proofs").every((p) => p.unchecked)).toBe(true);

      mint.checkProofsStates.mockResolvedValueOnce([{ state: "PENDING" }, { state: "UNSPENT" }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(rows<StoredProof>("proofs").map((p) => [p.secret, !!p.unchecked])).toEqual([["a", true], ["b", false]]);

      // Still no answer for one of them: asked twice as late.
      mint.checkProofsStates.mockResolvedValueOnce([{ state: "SPENT" }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mint.checkProofsStates).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(balance()).toBe(32);
      expect(mint.checkProofsStates).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(mint.checkProofsStates, "and then no more").toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never asks a mint about ecash that was not restored", async () => {
    seed("proofs", [stored(64, "a"), stored(32, "b")]);
    const { wallet } = setup();
    await wallet["checkRestored"]();
    expect(mint.checkProofsStates).not.toHaveBeenCalled();
    expect(balance()).toBe(96);
  });
});

describe("ecash of one network", () => {
  const LOCAL = "http://127.0.0.1:3338";
  const payment = (token: string, mintUrl: string): StoredPayment => ({ id: "p1", linkId: "l", kind: "payment", direction: "out", amount: 40, unit: "sat", state: "pending", createdAt: 0, mint: mintUrl, token });
  // A real mint and a local test mint, both known and both funded.
  const both = () => {
    seed("proofs", [stored(64, "real"), { ...stored(64, "test"), mint: LOCAL }]);
    mint.send.mockResolvedValue({ keep: [proof(24, "k1")], send: [proof(32, "s1"), proof(8, "s2")] });
    const events = { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() };
    return new CashuWallet((network) => network === "testnet" ? [LOCAL] : [MINT], events, () => [MINT, LOCAL]);
  };

  it("a request naming a real mint on Testnet spends only test ecash, and never real ecash for it", async () => {
    const wallet = both();
    // The real mint first, as a contact may list it: Testnet still pays from the test mint only.
    expect((await wallet.createToken(40, [MINT, LOCAL], undefined, payment, "testnet")).mint).toBe(LOCAL);
    expect(rows<StoredProof>("proofs").map((p) => p.secret)).toContain("real");
  });

  it("with only mints of the other network, nothing is spent", async () => {
    const wallet = both();
    await expect(wallet.createToken(40, [MINT], undefined, payment, "testnet")).rejects.toThrow("You share no mint");
    await expect(wallet.createToken(40, [LOCAL], undefined, payment, "mainnet")).rejects.toThrow("You share no mint");
    expect(rows<StoredProof>("proofs").map((p) => p.secret).sort()).toEqual(["real", "test"]);
    expect(rows("payments")).toHaveLength(0);
  });
});
