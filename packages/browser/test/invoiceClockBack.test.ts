import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, type Proof } from "@cashu/cashu-ts";
import { CashuWallet, type WalletEvents } from "../src/engine/wallet";
import { mint, resetDb } from "./fakes";
// covers: wallet.cashu.receive-lightning

/*
 * An open invoice of ours is asked about at a pace counted from when its mint was last asked, a clock reading. A device
 * clock set back (NTP correcting a clock that ran ahead, automatic date and time turned on, a manual change) put that
 * reading an hour ahead: the invoice was not asked about for the whole step, and a payment made to it in that hour was
 * not claimed, even with the receive screen showing it. Only `Date` moves with the step; the timers keep real time.
 */

vi.mock("../src/shared/idb", async () => (await import("./fakes")).idbModule);
vi.mock("@cashu/cashu-ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cashu/cashu-ts")>()),
  Wallet: (await import("./fakes")).FakeWallet,
}));

const MINT = "https://mint.example";
const KEYSET = "009a1f293253e41e";
const C = `02${"ab".repeat(32)}`;
const INVOICE = "lnbc1000n1pinvoiceofours";
const HOUR = 3_600_000;
const proof = (amount: number, secret: string): Proof => ({ id: KEYSET, amount: Amount.from(amount), secret, C }) as Proof;

function setup() {
  const events = { onChange: vi.fn(), onTestMintNeeded: vi.fn(async () => {}), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() } satisfies WalletEvents;
  const wallet = new CashuWallet(() => [MINT], events);
  return { wallet, events };
}
const asked = () => mint.checkMintQuoteBolt11.mock.calls.length;
const pay = () => {
  mint.checkMintQuoteBolt11.mockResolvedValue({ state: "PAID" });
  mint.mintProofsBolt11.mockResolvedValue([proof(64, "a"), proof(32, "b"), proof(4, "c")]);
};

beforeEach(() => {
  resetDb();
  vi.clearAllMocks();
  vi.useFakeTimers();
  mint.createMintQuoteBolt11.mockImplementation(async () => ({ quote: "q1", request: INVOICE, expiry: Math.floor(Date.now() / 1000) + 3600, state: "UNPAID" }));
  mint.checkMintQuoteBolt11.mockResolvedValue({ state: "UNPAID" });
});
afterEach(() => { vi.useRealTimers(); });

describe("an open invoice of ours after the device clock is set back an hour", () => {
  it("is asked about again within its pace, and a payment made to it is claimed", async () => {
    const { wallet, events } = setup();
    await wallet.receiveLightning(100);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() - HOUR);
    pay();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
    await wallet.stop();
  });

  it("is asked about at once when the receive screen shows it", async () => {
    const { wallet, events } = setup();
    await wallet.receiveLightning(100);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    vi.setSystemTime(Date.now() - HOUR);
    pay();
    expect(await wallet.watch(INVOICE)).toBe(true);
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
    await wallet.stop();
  });

  it("whose mint had stopped answering: asked again once its mint's wait ran out, not an hour later", async () => {
    const { wallet, events } = setup();
    await wallet.receiveLightning(100);
    mint.checkMintQuoteBolt11.mockRejectedValue(new TypeError("Failed to fetch"));
    // Two minutes of silence: the next ask waits a minute or two.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    vi.setSystemTime(Date.now() - HOUR);
    pay();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
    await wallet.stop();
  });

  it("keeps its pace: asked every minute, not every 4 s, while its creation lies ahead of the clock", async () => {
    const { wallet } = setup();
    await wallet.receiveLightning(100);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vi.setSystemTime(Date.now() - HOUR);
    const before = asked();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(asked() - before).toBeGreaterThanOrEqual(1);
    expect(asked() - before).toBeLessThanOrEqual(15);
    await wallet.stop();
  });

  it("watched just before the step, then left: back to its pace within a watch", async () => {
    const { wallet } = setup();
    await wallet.receiveLightning(100);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await wallet.watch(INVOICE);
    vi.setSystemTime(Date.now() - HOUR);
    await vi.advanceTimersByTimeAsync(90_000);
    const before = asked();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(asked() - before).toBeGreaterThanOrEqual(1);
    expect(asked() - before).toBeLessThanOrEqual(15);
    await wallet.stop();
  });
});
