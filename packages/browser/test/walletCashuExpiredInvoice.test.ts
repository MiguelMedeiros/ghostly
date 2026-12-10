// covers: wallet.cashu.pay-invoice
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBlindSignature, createNewMintKeys, pointFromHex, serializeMintKeys } from "@cashu/cashu-ts";
import { CashuWallet } from "../src/engine/wallet";
import { fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";
import { STORES, store, transact, wrap } from "../src/shared/idb";
import type { PendingMelt, StoredProof, StoredQuote } from "../src/shared/types";

/**
 * The Cashu wallet's Pay of a Lightning invoice never read the invoice's expiry, as a Lightning card's quote does: an
 * expired invoice was quoted at the mints and then melted, the coins set aside before the mint's node refused it. It is
 * now refused before any mint is asked, and a quote shown just before the invoice expired is refused at the payment,
 * before any coin is split or sent. Real cashu-ts in front of an in-memory mint.
 */
const MINT = "https://mint.example";
const json = { "content-type": "application/json" };
const answer = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: json });
const FEE_RESERVE = 2;

interface Output { id: string; amount: number; B_: string }

function fakeMint() {
  const made = createNewMintKeys(8, undefined, { versionByte: 0 });
  const keyset = { id: made.keysetId, keys: serializeMintKeys(made.pubKeys), secret: made.privKeys };
  const melts = new Map<string, { request: string; amount: number; fee_reserve: number; state: string }>();
  const invoices = new Map<string, number>();
  /** Every path the wallet asked the mint for, in order. */
  const asked: string[] = [];
  const sign = (outputs: Output[]) => outputs.map((output) => {
    const { C_ } = createBlindSignature(pointFromHex(output.B_), keyset.secret[String(output.amount)], output.id);
    return { id: output.id, amount: Number(output.amount), C_: C_.toHex(true) };
  });
  const meltAnswer = (id: string) => ({ quote: id, ...melts.get(id)!, unit: "sat", expiry: 4_000_000_000, change: [] });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    asked.push(path);
    if (path === "/v1/info") {
      const bolt11 = { methods: [{ method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 }], disabled: false };
      return answer({ name: "Fake", version: "nutshell/0.17.0", nuts: { 4: bolt11, 5: bolt11, 7: { supported: true }, 8: { supported: true }, 9: { supported: true } } });
    }
    if (path === "/v1/keysets") return answer({ keysets: [{ id: keyset.id, unit: "sat", active: true, input_fee_ppk: 0 }] });
    if (path === "/v1/keys" || path === `/v1/keys/${keyset.id}`) return answer({ keysets: [{ id: keyset.id, unit: "sat", keys: keyset.keys }] });
    if (path === "/v1/mint/quote/bolt11/q0") return answer({ quote: "q0", request: fakeInvoice(100, new Uint8Array(32).fill(1)), amount: 100, unit: "sat", state: "PAID", expiry: null });
    if (path === "/v1/mint/bolt11") return answer({ signatures: sign(body.outputs) });
    if (path === "/v1/swap") return answer({ signatures: sign(body.outputs) });
    if (path === "/v1/melt/quote/bolt11") {
      const id = `melt-${melts.size + 1}`;
      melts.set(id, { request: body.request, amount: invoices.get(body.request)!, fee_reserve: FEE_RESERVE, state: "UNPAID" });
      return answer(meltAnswer(id));
    }
    if (path.startsWith("/v1/melt/quote/bolt11/")) return answer(meltAnswer(path.slice("/v1/melt/quote/bolt11/".length)));
    if (path === "/v1/melt/bolt11") {
      melts.get(body.quote)!.state = "PAID";
      return answer(meltAnswer(body.quote));
    }
    if (path === "/v1/checkstate") return answer({ states: (body.Ys as string[]).map((y) => ({ Y: y, state: "UNSPENT", witness: null })) });
    if (path === "/v1/restore") return answer({ outputs: [], signatures: [] });
    return new Response("not found", { status: 404 });
  }));
  return {
    asked,
    /** An invoice for `amount` sats, made `ago` ms ago, that expires `expiry` s after it was made. */
    invoice: (amount: number, fill: number, ago = 0, expiry = 3600) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now - ago);
      const invoice = fakeInvoice(amount, new Uint8Array(32).fill(fill), "", expiry);
      clock.mockRestore();
      invoices.set(invoice, amount);
      return invoice;
    },
  };
}
let mint: ReturnType<typeof fakeMint>;

const proofs = async () => wrap<StoredProof[]>((await store(STORES.proofs, "readonly")).getAll());
const balance = async () => (await proofs()).filter((p) => !p.reserved).reduce((sum, p) => sum + p.amount, 0);
const melts = async () => wrap<PendingMelt[]>((await store(STORES.melts, "readonly")).getAll());
const events = () => ({ onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn(), onSwapSettled: vi.fn() });

const wallets: CashuWallet[] = [];
const openWallet = () => { const wallet = new CashuWallet(() => [MINT], events()); wallets.push(wallet); return wallet; };

beforeEach(async () => {
  await transact([STORES.proofs, STORES.payments, STORES.walletTx, STORES.swaps, STORES.melts, STORES.quotes, STORES.settings, STORES.intents], (s) => { for (const name of Object.keys(s)) s[name].clear(); });
  mint = fakeMint();
  const quote: StoredQuote = { quote: "q0", mint: MINT, amount: 100, invoice: "lnbc", createdAt: Date.now(), expiresAt: null };
  await transact([STORES.quotes], (s) => { s[STORES.quotes].put(quote); });
  const funding = new CashuWallet(() => [MINT], events());
  await funding.checkQuotes([MINT]);
  await funding.stop();
  expect(await balance()).toBe(100);
  mint.asked.length = 0;
});
afterEach(async () => {
  for (const wallet of wallets.splice(0)) await wallet.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Cashu wallet's Pay of a Lightning invoice that has expired", () => {
  it("is refused before any mint is asked for a quote", async () => {
    const wallet = openWallet();
    // Made two hours ago, for one hour.
    const invoice = mint.invoice(30, 9, 2 * 3_600_000, 3600);
    await expect(wallet.quoteInvoice(invoice)).rejects.toThrow("That invoice has expired");
    expect(mint.asked).not.toContain("/v1/melt/quote/bolt11");
  });

  it("is refused at the payment when it expired after its quote was shown, before any coin moves", async () => {
    const wallet = openWallet();
    // Made 50 s ago, for one minute: the quote is still shown on time.
    const invoice = mint.invoice(30, 9, 50_000, 60);
    const { quote, mint: at } = await wallet.quoteInvoice(invoice);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 20_000);
    await expect(wallet.payQuote(quote, at)).rejects.toThrow("That invoice has expired");
    expect(mint.asked).not.toContain("/v1/melt/bolt11");
    expect(mint.asked).not.toContain("/v1/swap");
    expect(await melts()).toEqual([]);
    expect(await balance()).toBe(100);
  });

  it("is still quoted and paid while it has not expired", async () => {
    const wallet = openWallet();
    const invoice = mint.invoice(30, 9, 50_000, 3600);
    const { quote, mint: at, amount } = await wallet.quoteInvoice(invoice);
    expect(amount).toBe(30);
    await expect(wallet.payQuote(quote, at)).resolves.toBe(true);
    expect(mint.asked).toContain("/v1/melt/bolt11");
  });
});
