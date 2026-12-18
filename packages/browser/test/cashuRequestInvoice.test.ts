// covers: wallet.lightning.cashu-mint.receive, wallet.cashu.receive-lightning, wallet.lightning.sources
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, type Proof } from "@cashu/cashu-ts";
import { STORES, store, transact, wrap } from "../src/shared/idb";
import { CashuWallet, type WalletEvents } from "../src/engine/wallet";
import { cashuMint, CASHU_MINT_SOURCE } from "../src/engine/paymentAdapters/providers/cashuMint";
import { LightningService, lightningJournalWritten, type LightningEvents } from "../src/engine/paymentAdapters/providers/lightningService";
import { fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";
import type { WalletTx } from "../src/shared/types";
import { mint } from "./fakes";

/**
 * A chat request's invoice made through the Cashu mints as the Lightning card: the request it answers reaches the mint
 * quote, as it did before Lightning had sources. The minted ecash is booked with the request's note, and the quote of a
 * request that was withdrawn is asked about at the closed pace.
 */

vi.mock("@cashu/cashu-ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cashu/cashu-ts")>()),
  Wallet: (await import("./fakes")).FakeWallet,
}));

const MINT = "https://mint.example";
const KEYSET = "009a1f293253e41e";
const C = `02${"ab".repeat(32)}`;
const HOUR = 3_600_000;
const proof = (amount: number, secret: string): Proof => ({ id: KEYSET, amount: Amount.from(amount), secret, C }) as Proof;
const asked = () => mint.checkMintQuoteBolt11.mock.calls.length;

const services: LightningService[] = [];
const wallets: CashuWallet[] = [];

/** The engine's Testnet Lightning service on the Cashu source, over a real Cashu wallet talking to a scripted mint. */
function setup() {
  const closed = new Set<string>();
  const lightningEvents = { changed: vi.fn(), received: vi.fn(), resolved: vi.fn() } satisfies LightningEvents;
  const ref: { lightning?: LightningService } = {};
  const walletEvents = {
    onChange: vi.fn(), onTestMintNeeded: vi.fn(async () => {}), onMeltResolved: vi.fn(),
    // As the engine wires them (walletOps): a minted quote is reported to the service, a closed request is asked about.
    onQuotePaid: vi.fn((quote) => void ref.lightning?.reportInvoicePaid(quote.invoice, { paymentId: quote.paymentId, mint: quote.mint })),
    requestClosed: (id: string) => closed.has(id),
  } satisfies WalletEvents;
  const wallet = new CashuWallet(() => [MINT], walletEvents);
  const lightning = ref.lightning = new LightningService("testnet", () => [cashuMint], () => ({ platform: "web", cashu: wallet }), lightningEvents, CASHU_MINT_SOURCE);
  services.push(lightning); wallets.push(wallet);
  return { wallet, lightning, walletEvents, lightningEvents, closed };
}

const history = async () => wrap<WalletTx[]>((await store(STORES.walletTx, "readonly")).getAll());

beforeEach(async () => {
  await transact([STORES.settings, STORES.quotes, STORES.walletTx, STORES.proofs], (s) => {
    s[STORES.settings].clear(); s[STORES.quotes].clear(); s[STORES.walletTx].clear(); s[STORES.proofs].clear();
  });
  lightningJournalWritten();
  vi.clearAllMocks();
  let n = 0;
  mint.createMintQuoteBolt11.mockImplementation(async (_url: string, amount: number) => ({
    quote: `q${++n}`, request: fakeInvoice(amount, new Uint8Array(32).fill(n)), expiry: Math.floor(Date.now() / 1000) + 3600, state: "UNPAID",
  }));
  mint.checkMintQuoteBolt11.mockResolvedValue({ state: "UNPAID" });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const s of services.splice(0)) await s.stop();
  for (const w of wallets.splice(0)) await w.stop();
});

describe("a chat request's invoice through the Cashu source", () => {
  it("hands the request to the mint quote; an invoice made on Receive has none", async () => {
    const { wallet, lightning } = setup();
    const receive = vi.spyOn(wallet, "receiveLightning");
    await lightning.start();
    await lightning.createInvoice(100, { paymentId: "req-1" });
    await lightning.createInvoice(50);
    expect(receive.mock.calls).toEqual([[100, "req-1", "testnet"], [50, undefined, "testnet"]]);
    expect((await wallet.quotes()).map((q) => [q.amount, q.paymentId])).toEqual([[100, "req-1"], [50, undefined]]);
  });

  it("paid, books the minted ecash with the request's note, and the request is told", async () => {
    const { lightning, lightningEvents, walletEvents, wallet } = setup();
    await lightning.start();
    await lightning.createInvoice(100, { paymentId: "req-1" });
    mint.checkMintQuoteBolt11.mockResolvedValue({ state: "PAID" });
    mint.mintProofsBolt11.mockResolvedValue([proof(64, "a"), proof(32, "b"), proof(4, "c")]);
    await wallet.checkQuotes();
    expect(walletEvents.onQuotePaid).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "req-1" }));
    expect(await history()).toMatchObject([{ kind: "lightning-in", amount: 100, note: "Request paid over Lightning" }]);
    await vi.waitFor(() => expect(lightningEvents.received).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "req-1", providerId: CASHU_MINT_SOURCE })));
  });

  it("withdrawn, its quote is asked about no more until it expired, then once", async () => {
    // Only the timers and clocks the wallet paces with: IndexedDB's own callbacks keep running.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { lightning, closed } = setup();
    await lightning.start();
    await lightning.createInvoice(100, { paymentId: "req-1" });
    await vi.advanceTimersByTimeAsync(60_000);
    closed.add("req-1");
    mint.checkMintQuoteBolt11.mockClear();
    await vi.advanceTimersByTimeAsync(HOUR + 3 * 60_000);
    // The round already set when it was withdrawn, then the one after it expired: open, it was asked 80-odd more times.
    expect(asked()).toBeLessThanOrEqual(2);
  });
});
