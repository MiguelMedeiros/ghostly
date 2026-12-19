import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, type Proof } from "@cashu/cashu-ts";
import { CashuWallet, type WalletEvents } from "../src/engine/wallet";
import { walletAwaiting } from "../src/engine/walletAwaiting";
import { fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";
import { TEST_MINT } from "../src/shared/mints";
import type { StoredProof, StoredQuote } from "../src/shared/types";
import { mint, resetDb, rows } from "./fakes";
// covers: wallet.cashu.receive-lightning

/*
 * A mint's invoice expires by the mint's clock; whether this device drops its quote was read on the device's. A device
 * clock ahead of the mint's by more than what was left of the invoice's life (a manual date change, an RTC read as UTC
 * until NTP fixes it), or stepped that far for one check, dropped the quote at its next check while the invoice could
 * still be paid: the payer paid it and the sats stayed at the mint, nothing here left to claim them. Only this device's
 * `Date` and `performance` move; the mint keeps real time.
 */

vi.mock("../src/shared/idb", async () => (await import("./fakes")).idbModule);
vi.mock("@cashu/cashu-ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cashu/cashu-ts")>()),
  Wallet: (await import("./fakes")).FakeWallet,
}));

const MINT = "https://mint.example";
const KEYSET = "009a1f293253e41e";
const C = `02${"ab".repeat(32)}`;
const HOUR = 3_600_000;
const REAL = 1_800_000_000_000;
const proof = (amount: number, secret: string): Proof => ({ id: KEYSET, amount: Amount.from(amount), secret, C }) as Proof;
const balance = () => rows<StoredProof>("proofs").reduce((sum, p) => sum + p.amount, 0);
/** The mint's invoice of an hour, made on the mint's (real) clock. */
const INVOICE = (() => { vi.useFakeTimers({ toFake: ["Date"], now: REAL }); const invoice = fakeInvoice(100, new Uint8Array(32).fill(7)); vi.useRealTimers(); return invoice; })();

function setup(mints = [MINT]) {
  const events = { onChange: vi.fn(), onTestMintNeeded: vi.fn(async () => {}), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() } satisfies WalletEvents;
  return { wallet: new CashuWallet(() => mints, events), events };
}
const pay = () => {
  mint.checkMintQuoteBolt11.mockResolvedValue({ state: "PAID" });
  mint.mintProofsBolt11.mockResolvedValue([proof(64, "a"), proof(32, "b"), proof(4, "c")]);
};

beforeEach(() => {
  resetDb();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"], now: REAL });
  mint.createMintQuoteBolt11.mockResolvedValue({ quote: "q1", request: INVOICE, expiry: REAL / 1000 + 3600, state: "UNPAID" });
  mint.checkMintQuoteBolt11.mockResolvedValue({ state: "UNPAID" });
});
afterEach(() => { vi.useRealTimers(); });

describe("an open invoice of ours on a device clock ahead of its mint's", () => {
  it("made two hours ahead: kept past its first checks, and a payment made to it is claimed", async () => {
    vi.setSystemTime(REAL + 2 * HOUR);
    const { wallet, events } = setup();
    await wallet.receiveLightning(100);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mint.checkMintQuoteBolt11).toHaveBeenCalled();
    expect(rows("quotes")).toHaveLength(1);
    pay();
    expect(await wallet.vouch(INVOICE)).toBe(true);
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
    expect(balance()).toBe(100);
    await wallet.stop();
  });

  it("made right, the clock two hours ahead for one check, then set right: kept, and claimed once paid", async () => {
    const { wallet, events } = setup();
    await wallet.receiveLightning(100);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await wallet.checkQuotes();
    vi.setSystemTime(Date.now() - 2 * HOUR);
    expect(rows("quotes")).toHaveLength(1);
    pay();
    await wallet.checkQuotes();
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
    expect(balance()).toBe(100);
    await wallet.stop();
  });

  it("made right, the app closed and opened again with the clock two hours ahead: kept, and claimed once paid", async () => {
    const first = setup();
    await first.wallet.receiveLightning(100);
    await first.wallet.stop();
    vi.setSystemTime(Date.now() + 2 * HOUR);
    const { wallet, events } = setup();
    wallet.start();
    await wallet.checkQuotes();
    expect(mint.checkMintQuoteBolt11).toHaveBeenCalled();
    expect(rows("quotes")).toHaveLength(1);
    pay();
    await wallet.checkQuotes();
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
    expect(balance()).toBe(100);
    await wallet.stop();
  });

  it("the clock only 70 minutes ahead: kept", async () => {
    const { wallet } = setup();
    await wallet.receiveLightning(100);
    vi.setSystemTime(Date.now() + 70 * 60_000);
    await wallet.checkQuotes();
    expect(rows("quotes")).toHaveLength(1);
    await wallet.stop();
  });

  it("still goes once its hour and the grace have really passed unpaid", async () => {
    vi.setSystemTime(REAL + 2 * HOUR);
    const { wallet } = setup();
    await wallet.receiveLightning(100);
    await vi.advanceTimersByTimeAsync(HOUR + 2 * 60_000);
    expect(rows("quotes")).toEqual([]);
    await wallet.stop();
  });

  it("a test mint's held one stays held, and a payer's word mints it", async () => {
    mint.checkMintQuoteBolt11.mockResolvedValue({ state: "PAID" });
    mint.mintProofsBolt11.mockResolvedValue([proof(64, "a"), proof(32, "b"), proof(4, "c")]);
    vi.setSystemTime(REAL + 2 * HOUR);
    const { wallet } = setup([TEST_MINT]);
    expect(await wallet.receiveLightning(100, undefined, "testnet")).toMatchObject({ held: true });
    await wallet.checkQuotes();
    expect(rows("quotes")).toHaveLength(1);
    expect(await wallet.vouch(INVOICE)).toBe(true);
    expect(balance()).toBe(100);
    await wallet.stop();
  });

  it("a test mint's held one from an earlier run, its life ended lately by a clock stepped ahead: kept its life again here, then goes unminted", async () => {
    const first = setup([TEST_MINT]);
    expect(await first.wallet.receiveLightning(100, undefined, "testnet")).toMatchObject({ held: true });
    await first.wallet.stop();
    vi.setSystemTime(Date.now() + 2 * HOUR);
    const { wallet } = setup([TEST_MINT]);
    await wallet.checkQuotes();
    expect(rows("quotes")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(HOUR + 2 * 60_000);
    await wallet.checkQuotes();
    expect(rows("quotes")).toEqual([]);
    expect(mint.mintProofsBolt11).not.toHaveBeenCalled();
    await wallet.stop();
  });

  it("still counts as open when its wallet is about to be removed", () => {
    const now = REAL + 2 * HOUR;
    const quote: StoredQuote = { quote: "q1", mint: MINT, amount: 100, invoice: INVOICE, createdAt: now - 60_000, expiresAt: REAL + HOUR };
    expect(walletAwaiting({ network: "mainnet", mints: [MINT], quotes: [quote], lightningOps: [], payments: [], now })).toEqual([{ type: "cashu", kind: "invoice", amount: 100 }]);
    // Its hour gone by this device's own clock, it waits for nothing.
    expect(walletAwaiting({ network: "mainnet", mints: [MINT], quotes: [quote], lightningOps: [], payments: [], now: now + HOUR })).toEqual([]);
  });
});
