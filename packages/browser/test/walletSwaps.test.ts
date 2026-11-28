import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, HttpResponseError, MintOperationError, OutputData, PaymentRequest, getEncodedToken, getTokenMetadata, type Proof, type SerializedSwapPreview, type SwapPreview } from "@cashu/cashu-ts";
import { CashuWallet, SwapUnsettledError } from "../src/engine/wallet";
import { CASHU_REQUEST_TIMEOUT_MS, SWAP_SETTLED_MS } from "../src/engine/paymentAdapters/cashu";
import { isTestMint } from "../src/shared/mints";
import { fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";
import { STORES, store, transact, wrap } from "../src/shared/idb";
import { removalRisksFunds, walletRemoval } from "../src/shared/walletRemoval";
import type { PendingMelt, PendingSwap, StoredPayment, StoredProof, StoredQuote, WalletTx } from "../src/shared/types";
// covers: wallet.cashu.receive-token, wallet.cashu.receive-lightning, payments.cashu.send, wallet.cashu.pay-invoice, payments.chat.reconcile

/**
 * Every swap the wallet makes at a mint is written down before the mint is asked, and finished from what was written
 * down when the answer does not arrive: on the spot, after a restart, or not at all when the mint never made it.
 * On real IndexedDB semantics, with the mint scripted call by call.
 */
const mintApi = vi.hoisted(() => ({
  sendOffline: vi.fn(), prepareSend: vi.fn(), prepareReceive: vi.fn(), completeSwap: vi.fn(), restore: vi.fn(), getKeys: vi.fn(), checkProofsStates: vi.fn(),
  createMeltQuoteBolt11: vi.fn(), checkMeltQuoteBolt11: vi.fn(), prepareMelt: vi.fn(), completeMelt: vi.fn(),
  checkMintQuoteBolt11: vi.fn(), prepareMint: vi.fn(), completeMint: vi.fn(),
  /** Whether the mint's info says it restores (NUT-09). */
  restores: vi.fn(),
}));
vi.mock("@cashu/cashu-ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cashu/cashu-ts")>();
  return {
    ...real,
    Wallet: class {
      constructor(readonly url: string) {}
      async loadMint(): Promise<void> {}
      getMintInfo = () => ({ isSupported: () => ({ supported: mintApi.restores(), params: [] }) });
      sendOffline = (...args: unknown[]) => mintApi.sendOffline(...args);
      getFeesForProofs = () => real.Amount.zero();
      getFeesToInclude = () => real.Amount.zero();
      selectProofsToSend = (proofs: { amount: number }[]) => ({ keep: [], send: proofs.map((p) => ({ ...p, amount: real.Amount.from(p.amount) })) });
      prepareSwapToSend = (...args: unknown[]) => mintApi.prepareSend(...args);
      prepareSwapToReceive = (...args: unknown[]) => mintApi.prepareReceive(...args);
      completeSwap = (preview: unknown) => mintApi.completeSwap(preview);
      mint = { restore: (request: unknown) => mintApi.restore(request), getKeys: () => mintApi.getKeys() };
      checkProofsStates = (proofs: unknown) => mintApi.checkProofsStates(proofs);
      createMeltQuoteBolt11 = (invoice: unknown) => mintApi.createMeltQuoteBolt11(invoice);
      checkMeltQuoteBolt11 = (quote: unknown) => mintApi.checkMeltQuoteBolt11(quote);
      prepareMelt = (...args: unknown[]) => mintApi.prepareMelt(...args);
      completeMelt = (preview: unknown) => mintApi.completeMelt(preview);
      checkMintQuoteBolt11 = (quote: unknown) => mintApi.checkMintQuoteBolt11(quote);
      prepareMint = (...args: unknown[]) => mintApi.prepareMint(...args);
      completeMint = (preview: unknown) => mintApi.completeMint(preview);
    },
  };
});

const MINT = "https://mint.example";
const KEYSET = "009a1f293253e41e";
const C = `02${"ab".repeat(32)}`;
/** As long as a request may still reach the mint (its longest life and the margin after it), and a round more. */
const SETTLED_MS = CASHU_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS + 30_000;
/** As long as a swap whose inputs were given back is still asked about. */
const WATCH_MS = 3_600_000 + 600_000;
const proof = (amount: number, secret: string): Proof => ({ id: KEYSET, amount: Amount.from(amount), secret, C }) as Proof;
const stored = (amount: number, secret: string, over: Partial<StoredProof> = {}): StoredProof => ({ mint: MINT, id: KEYSET, amount, secret, C, ...over });
const all = async <T>(name: string) => wrap<T[]>((await store(name, "readonly")).getAll());
const proofs = () => all<StoredProof>(STORES.proofs);
const swaps = () => all<PendingSwap>(STORES.swaps);
const balance = async () => (await proofs()).filter((p) => !p.reserved).reduce((sum, p) => sum + p.amount, 0);
const outputs = (...amounts: number[]) => amounts.map((amount) => OutputData.createSingleRandomData(amount, KEYSET));

/** The wallet holds 64 + 8. Sending 40: the 64 goes in, 32 + 8 come out to send, 16 comes back, 8 is the mint's fee. */
const sendPreview = (): SwapPreview => ({ amount: Amount.from(40), fees: Amount.from(8), keysetId: KEYSET, inputs: [proof(64, "a")], keepOutputs: outputs(16), sendOutputs: outputs(32, 8) }) as SwapPreview;
const sendAnswer = () => ({ keep: [proof(16, "k")], send: [proof(32, "s1"), proof(8, "s2")] });
/** A token of 64 redeemed: 62 come in, 2 are the mint's fee. */
const TOKEN = getEncodedToken({ mint: MINT, unit: "sat", proofs: [proof(64, "t1")] });
const receivePreview = (): SwapPreview => ({ amount: Amount.from(62), fees: Amount.from(2), keysetId: KEYSET, inputs: [proof(64, "t1")], keepOutputs: outputs(32, 16, 8, 4, 2) }) as SwapPreview;
const receiveAnswer = () => ({ keep: [proof(32, "r1"), proof(16, "r2"), proof(8, "r3"), proof(4, "r4"), proof(2, "r5")], send: [] });
const incoming = (amount: number, mint: string): StoredPayment => ({ id: "p1", linkId: "l1", kind: "payment", direction: "in", amount, unit: "sat", state: "settled", createdAt: 9, mint });

/** The mint's NUT-09 answer for a written-down swap: it signed every output of it. */
const signed = (swap: PendingSwap) => {
  const saved = swap.swap as SerializedSwapPreview;
  const made = [...(saved.keepOutputs ?? []), ...(saved.sendOutputs ?? [])];
  return { outputs: made.map((o) => ({ B_: o.blindedMessage.B_ })), signatures: made.map((o) => ({ id: o.blindedMessage.id, amount: o.blindedMessage.amount, C_: C })) };
};
const UNSIGNED = { outputs: [], signatures: [] };
/** Unblinding is the library's (and needs the mint's real keys): each output becomes the proof it stands for. */
const unblindable = () => vi.spyOn(OutputData.prototype, "toProof").mockImplementation(function (this: OutputData) {
  return { id: KEYSET, amount: Amount.from(this.blindedMessage.amount), secret: new TextDecoder().decode(this.secret), C } as Proof;
});
const lost = () => new TypeError("Failed to fetch");
/** The database works on real turns of the event loop, which the fake clock does not make: let what is queued finish. */
const idle = async () => { for (let i = 0; i < 25; i++) await new Promise((resolve) => setImmediate(resolve)); };
/** Time passes, a round of the wallet at a time, each with the database work it starts. */
async function pass(ms: number, step = 30_000) {
  await idle();
  for (let left = ms; left > 0; left -= step) { await vi.advanceTimersByTimeAsync(Math.min(left, step)); await idle(); }
}

function setup() {
  const events = { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn(), onSwapSettled: vi.fn() };
  return { wallet: new CashuWallet(() => [MINT], events), events };
}
/** The app opened again: a wallet that knows nothing but what is stored. */
async function reopened() {
  const next = setup();
  next.wallet.start();
  await pass(0);
  return next;
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  // `performance` too: how long a swap's request may still land is measured on the monotonic clock.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  await transact([STORES.proofs, STORES.payments, STORES.walletTx, STORES.swaps, STORES.melts, STORES.quotes], (s) => { for (const name of Object.keys(s)) s[name].clear(); });
  await transact([STORES.proofs], (s) => { s[STORES.proofs].put(stored(64, "a")); s[STORES.proofs].put(stored(8, "b")); });
  mintApi.sendOffline.mockImplementation(() => { throw new Error("No exact coins"); });
  mintApi.prepareSend.mockImplementation(async () => sendPreview());
  mintApi.prepareReceive.mockImplementation(async () => receivePreview());
  mintApi.getKeys.mockResolvedValue({ keysets: [{ id: KEYSET, unit: "sat", keys: {} }] });
  mintApi.restore.mockResolvedValue(UNSIGNED);
  mintApi.restores.mockReturnValue(true);
  unblindable();
});
afterEach(() => { vi.useRealTimers(); });

describe("redeeming a token", () => {
  it("is written down, with its history line and its payment, before the mint is asked", async () => {
    mintApi.completeSwap.mockImplementation(async (preview: SwapPreview) => {
      const [swap] = await swaps();
      expect(swap).toMatchObject({ mint: MINT, kind: "receive", token: TOKEN, tx: { kind: "ecash-in", amount: 62, fee: 2, note: "rent" }, payment: { id: "p1", amount: 62, state: "settled" } });
      // What is sent is what was saved: the mint signs these outputs and no others.
      expect(preview.keepOutputs?.map((o) => o.blindedMessage.B_)).toEqual((swap.swap as SerializedSwapPreview).keepOutputs?.map((o) => o.blindedMessage.B_));
      return receiveAnswer();
    });
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", "rent", { payment: incoming })).resolves.toEqual({ amount: 62, mint: MINT, fee: 2 });
    expect(await balance()).toBe(72 + 62);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "ecash-in", amount: 62, fee: 2 }]);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1", amount: 62 }]);
    expect(await swaps(), "stored and deleted in one transaction").toEqual([]);
    expect(events.onSwapSettled, "the caller has its answer").not.toHaveBeenCalled();
  });

  it("a token the mint's fee takes whole is refused before the mint is asked: the coin stays unspent, nothing is booked", async () => {
    // A 1-sat token at a mint that charges 1 sat per input: the swap had no outputs, the mint kept the coin, and the
    // wallet booked "received 0, fee 1", a chat payment of 0 too.
    const tiny = getEncodedToken({ mint: MINT, unit: "sat", proofs: [proof(1, "t0")] });
    mintApi.prepareReceive.mockImplementation(async () => ({ amount: Amount.zero(), fees: Amount.from(1), keysetId: KEYSET, inputs: [proof(1, "t0")], keepOutputs: [] }) as unknown as SwapPreview);
    // Asked, the mint takes the coin and signs nothing.
    mintApi.completeSwap.mockResolvedValue({ keep: [], send: [] });
    const { wallet } = setup();
    await expect(wallet.receiveToken(tiny, "ecash-in", undefined, { payment: incoming })).rejects.toMatchObject({ engineCode: "ecashFeeTakesAll", message: "The mint keeps all 1 sats of this ecash as its fee to take it in: nothing was redeemed, and its sender can still take it back" });
    expect(mintApi.completeSwap, "the mint is never asked to take the coin").not.toHaveBeenCalled();
    expect(await swaps()).toEqual([]);
    expect(await all<WalletTx>(STORES.walletTx)).toEqual([]);
    expect(await all<StoredPayment>(STORES.payments)).toEqual([]);
    expect(await balance()).toBe(72);
  });

  it("ecash or a request that names one of this wallet's mints in another spelling is for that mint", async () => {
    // Another Cashu wallet writes the mint as its user typed it. Before, these were refused as "Ecash from mint.example
    // is not accepted" and "You share no mint with this contact".
    mintApi.completeSwap.mockImplementation(async () => receiveAnswer());
    const { wallet } = setup();
    for (const spelling of ["HTTPS://Mint.Example", "https://mint.example:443/"]) {
      const token = getEncodedToken({ mint: spelling, unit: "sat", proofs: [proof(64, `t-${spelling}`)] });
      await expect(wallet.inspect(token)).resolves.toMatchObject({ kind: "token", mint: MINT, accepted: true });
      const request = new PaymentRequest(undefined, "r1", 5, "sat", [spelling]).toEncodedRequest();
      await expect(wallet.inspect(request)).resolves.toMatchObject({ kind: "request", mints: [MINT] });
    }
    const token = getEncodedToken({ mint: "HTTPS://Mint.Example:443/", unit: "sat", proofs: [proof(64, "t1")] });
    await expect(wallet.receiveToken(token, "ecash-in", undefined, { payment: incoming })).resolves.toEqual({ amount: 62, mint: MINT, fee: 2 });
    expect(mintApi.prepareReceive.mock.calls[0][0], "the token is redeemed as it was sent").toBe(token);
    mintApi.completeSwap.mockImplementation(async () => sendAnswer());
    await expect(wallet.createToken(40, ["HTTPS://MINT.example:443"])).resolves.toMatchObject({ mint: MINT });
    expect(isTestMint("HTTPS://TestNut.Cashu.Space:443/")).toBe(true);
  });

  it("an answer that never arrives is asked for again on the spot, and the ecash is in the wallet", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockImplementation(async () => signed((await swaps())[0]));
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).resolves.toEqual({ amount: 62, mint: MINT, fee: 2 });
    expect(await balance()).toBe(72 + 62);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1", amount: 62, state: "settled" }]);
    expect(await all<WalletTx>(STORES.walletTx)).toHaveLength(1);
    expect(await swaps()).toEqual([]);
  });

  it("with a mint that cannot be asked it stays written down, and the next start brings the ecash and its payment, once", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const first = setup();
    const failure = await first.wallet.receiveToken(TOKEN, "ecash-in", "rent", { payment: incoming }).catch((e: Error) => e);
    expect(failure).toBeInstanceOf(SwapUnsettledError);
    expect((failure as Error).message, "never read as a spent token").not.toMatch(/spent/i);
    expect(await balance()).toBe(72);
    expect(await all(STORES.payments)).toEqual([]);
    const [kept] = await swaps();
    expect(kept.attemptEndedAt).toBeTypeOf("number");

    // The mint had made the swap. The app opens again and asks.
    mintApi.restore.mockImplementation(async () => signed(kept));
    const { events } = await reopened();
    await vi.waitFor(() => expect(events.onSwapSettled).toHaveBeenCalledOnce());
    expect(events.onSwapSettled.mock.calls[0]).toMatchObject([{ id: kept.id, payment: { id: "p1" } }, true]);
    expect(await balance()).toBe(72 + 62);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1", amount: 62, state: "settled" }]);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "ecash-in", amount: 62, fee: 2, note: "rent" }]);
    expect(await swaps()).toEqual([]);
    expect(mintApi.completeSwap, "asked, never swapped again").toHaveBeenCalledOnce();

    // And again: nothing is left to finish, so nothing is credited twice.
    const again = await reopened();
    await pass(SETTLED_MS);
    expect(again.events.onSwapSettled).not.toHaveBeenCalled();
    expect(await balance()).toBe(72 + 62);
    expect(await all<WalletTx>(STORES.walletTx)).toHaveLength(1);
  });

  it("the app closed while the mint was being asked: the next start finishes the redeem", async () => {
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => { asked = resolve; });
    mintApi.completeSwap.mockImplementation(() => { asked(); return new Promise(() => {}); });
    void setup().wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming }).catch(() => {});
    await reached;
    const [kept] = await swaps();
    expect(kept.attemptEndedAt).toBeUndefined();

    mintApi.restore.mockResolvedValue(signed(kept));
    const { events } = await reopened();
    await vi.waitFor(() => expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ id: kept.id }), true));
    expect(await balance()).toBe(72 + 62);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1" }]);
  });

  it("redeeming the same token again finishes the swap that is written down, and makes no other", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN)).rejects.toBeInstanceOf(SwapUnsettledError);
    const [kept] = await swaps();

    // The second try reaches a mint that already made the swap: it refuses the inputs, and has the signatures.
    mintApi.completeSwap.mockRejectedValueOnce(new MintOperationError(11001, "Token already spent"));
    mintApi.restore.mockResolvedValue(signed(kept));
    await expect(wallet.receiveToken(TOKEN)).resolves.toEqual({ amount: 62, mint: MINT, fee: 2 });
    expect(mintApi.prepareReceive, "one set of outputs for one token").toHaveBeenCalledOnce();
    const sent = mintApi.completeSwap.mock.calls.map(([preview]) => (preview as SwapPreview).keepOutputs?.map((o) => o.blindedMessage.B_));
    expect(sent[1]).toEqual(sent[0]);
    expect(await balance()).toBe(72 + 62);
    expect(await swaps()).toEqual([]);
  });

  it("a token someone else spent is refused as it always was, and nothing stays written down", async () => {
    mintApi.completeSwap.mockRejectedValue(new MintOperationError(11001, "Token already spent"));
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN, "reclaimed")).rejects.toThrow("This ecash was already spent somewhere else");
    expect(mintApi.restore, "the mint is asked first whether it signed this wallet's outputs").toHaveBeenCalled();
    expect(await balance()).toBe(72);
    expect(await swaps()).toEqual([]);
  });

  it("a token already refused as spent is refused again from memory: the mint is not asked, under any encoding of it", async () => {
    mintApi.completeSwap.mockRejectedValue(new MintOperationError(11001, "Token already spent"));
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toThrow("This ecash was already spent somewhere else");
    const asked = () => [mintApi.completeSwap, mintApi.restore, mintApi.checkProofsStates].map((call) => call.mock.calls.length);
    const once = asked();

    const again = getEncodedToken({ mint: MINT, unit: "sat", proofs: [proof(64, "t1")], memo: "again" });
    for (const token of [TOKEN, TOKEN, again]) {
      await expect(wallet.receiveToken(token, "ecash-in", undefined, { payment: incoming })).rejects.toThrow("This ecash was already spent somewhere else");
    }
    expect(asked(), "the same proofs, sent again under any id: no swap, restore or check").toEqual(once);
    expect(await swaps(), "nothing written down for them").toEqual([]);
    expect(await balance()).toBe(72);
  });

  it("a token the mint could not be asked about is not remembered as spent", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN)).rejects.toBeInstanceOf(SwapUnsettledError);
    mintApi.completeSwap.mockResolvedValue(receiveAnswer());
    await expect(wallet.receiveToken(TOKEN)).resolves.toEqual({ amount: 62, mint: MINT, fee: 2 });
  });

  it("a redeem that never reached the mint is sent again, as it was written down, as soon as the mint answers", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(60_000);
    expect(mintApi.completeSwap, "not while the mint cannot be asked").toHaveBeenCalledOnce();
    // The mint is back, and has done nothing with it: unsigned, unspent.
    mintApi.restore.mockResolvedValue(UNSIGNED);
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    mintApi.completeSwap.mockResolvedValueOnce(receiveAnswer());
    await pass(30_000);
    const sent = mintApi.completeSwap.mock.calls.map(([preview]) => (preview as SwapPreview).keepOutputs?.map((o) => o.blindedMessage.B_));
    expect(sent).toHaveLength(2);
    expect(sent[1], "the same outputs").toEqual(sent[0]);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ payment: expect.objectContaining({ id: "p1" }) }), true);
    expect(await balance()).toBe(72 + 62);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1", state: "settled" }]);
    expect(await swaps()).toEqual([]);
  });

  it("a redeem the mint refuses when it is sent again ends there, and its contact is told", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    mintApi.completeSwap.mockRejectedValue(new MintOperationError(11002, "Transaction is not balanced"));
    await pass(30_000);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ payment: expect.objectContaining({ id: "p1" }) }), false);
    expect(await swaps()).toEqual([]);
    expect(await balance()).toBe(72);
    expect(await all(STORES.payments)).toEqual([]);
  });

  it("a token the mint refuses in plain text, with no code, is refused at once: not kept as a mint that has not answered", async () => {
    // cdk-mintd answers a malformed coin with a 422 in plain text: cashu-ts's HttpResponseError, no code. Before, it read
    // as "has not answered yet" and the token was kept, sent again every 30 s, for minutes.
    mintApi.completeSwap.mockRejectedValue(new HttpResponseError("bad response", 422));
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet, events } = setup();
    const thrown = await wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming }).catch((e: Error) => e);
    expect(thrown).not.toBeInstanceOf(SwapUnsettledError);
    expect((thrown as Error).message, "the wallet's words, not cashu-ts's").toBe("The mint did not confirm the ecash");
    expect(await swaps()).toEqual([]);
    await pass(SETTLED_MS);
    expect(mintApi.completeSwap, "never sent again").toHaveBeenCalledOnce();
    expect(events.onSwapSettled).not.toHaveBeenCalled();
    expect(await balance()).toBe(72);
    expect(await all(STORES.payments)).toEqual([]);
  });

  it("a plain 4xx to a redeem sent again says nothing of the first request: the redeem stays written down, and its ecash comes in once the mint signs that one", async () => {
    // The first request got no answer and may still reach the mint. Its copy sent again gets a page in plain text from
    // what stands in front of the mint. Before, that read as the mint's refusal: the redeem was dropped and its contact
    // told it was refused, and the ecash the first request then got signed was lost.
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    mintApi.completeSwap.mockRejectedValue(new HttpResponseError("bad response", 403));
    await pass(30_000);
    expect(mintApi.completeSwap, "sent again").toHaveBeenCalledTimes(2);
    expect(events.onSwapSettled, "not told refused").not.toHaveBeenCalled();
    const [kept] = await swaps();
    expect(kept, "still written down").toBeDefined();

    // The first request reaches the mint after all, and is signed.
    mintApi.restore.mockResolvedValue(signed(kept));
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    await pass(SETTLED_MS);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ payment: expect.objectContaining({ id: "p1" }) }), true);
    expect(await balance()).toBe(72 + 62);
    expect(await swaps()).toEqual([]);
  });

  it("a mint that times out or limits requests (408, 429) has not refused: the redeem stays written down", async () => {
    for (const status of [408, 429]) {
      await transact([STORES.swaps], (s) => s[STORES.swaps].clear());
      mintApi.completeSwap.mockRejectedValue(new HttpResponseError("bad response", status));
      mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
      await expect(setup().wallet.receiveToken(TOKEN), String(status)).rejects.toBeInstanceOf(SwapUnsettledError);
      expect(await swaps()).toHaveLength(1);
    }
  });

  it("a mint that holds the token pending is asked again", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "PENDING" }]);
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN)).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(SETTLED_MS);
    expect(await swaps(), "pending is no answer").toHaveLength(1);
    expect(events.onSwapSettled).not.toHaveBeenCalled();
    const [kept] = await swaps();
    mintApi.restore.mockResolvedValue(signed(kept));
    await pass(600_000);
    expect(await swaps()).toEqual([]);
    expect(await balance()).toBe(72 + 62);
  });

  it("a token the mint refuses because its ecash is pending is refused at once, and the mint is not asked about it again", async () => {
    mintApi.completeSwap.mockRejectedValue(new MintOperationError(11002, "Token is pending"));
    mintApi.checkProofsStates.mockResolvedValue([{ state: "PENDING" }]);
    const { wallet, events } = setup();
    const thrown = await wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming }).catch((e: Error) => e);
    expect(thrown).not.toBeInstanceOf(SwapUnsettledError);
    expect((thrown as Error).message).toBe("Token is pending");
    expect(await swaps(), "nothing of it is ours to wait for").toEqual([]);
    const asked = mintApi.checkProofsStates.mock.calls.length;
    await pass(3_600_000);
    expect(mintApi.checkProofsStates.mock.calls.length).toBe(asked);
    expect(mintApi.completeSwap).toHaveBeenCalledOnce();
    expect(events.onSwapSettled).not.toHaveBeenCalled();
    expect(await balance()).toBe(72);
  });

  it("a redeem whose ecash stays pending is asked about less and less often, and let go after its hour", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "PENDING" }]);
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(WATCH_MS);
    expect(await swaps()).toEqual([]);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ payment: expect.objectContaining({ id: "p1" }) }), false);
    expect(mintApi.checkProofsStates.mock.calls.length, "not every 30 s for an hour").toBeLessThan(25);
    const asked = mintApi.checkProofsStates.mock.calls.length;
    await pass(3_600_000);
    expect(mintApi.checkProofsStates.mock.calls.length).toBe(asked);
    expect(await balance()).toBe(72);
  });

  it("a redeem whose ecash stays pending is still let go after its hour when the device's clock is set back a day", async () => {
    // Its next ask was written down on the wall clock: set back (a time sync, a manual change), the wallet held the
    // redeem, and the request it pays, for the whole day, and its chat was never told it failed.
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "PENDING" }]);
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(SETTLED_MS + 30_000);
    expect(await swaps(), "asked now and then from here").toMatchObject([{ askAt: expect.any(Number) }]);
    vi.setSystemTime(Date.now() - 86_400_000);
    await pass(WATCH_MS);
    expect(await swaps()).toEqual([]);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ payment: expect.objectContaining({ id: "p1" }) }), false);
  });

  it("the same coins sent again in another token (another memo) are one redeem, never a second swap counted again", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "PENDING" }]);
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    for (let i = 0; i < 5; i++) {
      const again = getEncodedToken({ mint: MINT, unit: "sat", proofs: [proof(64, "t1")], memo: `m${i}` });
      await expect(wallet.receiveToken(again, "ecash-in", undefined, { payment: incoming })).rejects.toThrow("This ecash is already being received");
    }
    expect(await swaps()).toHaveLength(1);
    expect(mintApi.completeSwap).toHaveBeenCalledOnce();
    expect(await wallet.view()).toMatchObject({ openSwaps: 1, swapsAmount: 62 });
  });

  it("the same token sent again under another payment, from this chat or another, is never finished for it: the first payment gets it", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    // The mint would answer now: none of these may finish the redeem written down for p1.
    mintApi.completeSwap.mockResolvedValue(receiveAnswer());
    const another = (id: string, linkId: string) => (amount: number, mint: string): StoredPayment => ({ ...incoming(amount, mint), id, linkId, requestId: "r2" });
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: another("p2", "l1") })).rejects.toThrow("This ecash is already being received");
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: another("p1", "l2") })).rejects.toThrow("This ecash is already being received");
    await expect(wallet.receiveToken(TOKEN)).rejects.toThrow("This ecash is already being received");
    expect(mintApi.completeSwap).toHaveBeenCalledOnce();
    expect(await balance()).toBe(72);
    expect(await all(STORES.payments)).toEqual([]);
    expect(await swaps()).toMatchObject([{ payment: { id: "p1", linkId: "l1" } }]);

    // The mint can be asked again: the redeem is finished as p1's, and p1's chat is told.
    mintApi.restore.mockResolvedValue(UNSIGNED);
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    await pass(30_000);
    expect(events.onSwapSettled).toHaveBeenCalledOnce();
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ payment: expect.objectContaining({ id: "p1", linkId: "l1" }) }), true);
    expect(await balance()).toBe(72 + 62);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1", linkId: "l1", amount: 62 }]);
    expect(await all<WalletTx>(STORES.walletTx)).toHaveLength(1);
    expect(await swaps()).toEqual([]);
  });

  it("the same payment sent again finishes its own redeem written down", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    // Sent again at once (its payer's app repeats it): the mint is not asked again before the wallet's own time.
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    expect(mintApi.completeSwap).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 30_000);
    mintApi.completeSwap.mockResolvedValueOnce(receiveAnswer());
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).resolves.toEqual({ amount: 62, mint: MINT, fee: 2 });
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1", amount: 62 }]);
    expect(await swaps()).toEqual([]);
  });

  it("only an answer counts: a restore that fails says nothing, and the redeem is finished when it works again", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    const { wallet, events } = setup();
    // The mint made the swap; asked for its signatures, something in between answers with an error.
    for (const failure of [new HttpResponseError("Not Found", 404), new MintOperationError(0, "Internal error"), new HttpResponseError("Bad Gateway", 502)]) {
      mintApi.restore.mockRejectedValue(failure);
      const thrown = await wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming }).catch((e: Error) => e);
      expect(thrown, String(failure)).toBeInstanceOf(SwapUnsettledError);
      expect(await swaps(), "spent inputs and outputs not stored: never deleted").toHaveLength(1);
    }
    await pass(SETTLED_MS);
    expect(await swaps()).toHaveLength(1);
    expect(events.onSwapSettled, "nothing is said to have failed").not.toHaveBeenCalled();
    // An answer that covers only some of the outputs is no answer either.
    const [kept] = await swaps();
    const whole = signed(kept);
    // Past its overdue time a mint that only errs is asked less often: within 10 min, and a round.
    mintApi.restore.mockResolvedValue({ outputs: whole.outputs.slice(1), signatures: whole.signatures.slice(1) });
    await pass(630_000);
    expect(await swaps()).toHaveLength(1);

    mintApi.restore.mockResolvedValue(whole);
    await pass(630_000);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ id: kept.id }), true);
    expect(await balance()).toBe(72 + 62);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "p1", state: "settled" }]);
    expect(await swaps()).toEqual([]);
  });

  it("a mint that does not restore, by its own info, keeps the redeem written down while its inputs read spent", async () => {
    mintApi.restores.mockReturnValue(false);
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    const { wallet, events } = setup();
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(WATCH_MS);
    expect(mintApi.restore, "never asked for what it cannot give").not.toHaveBeenCalled();
    expect(await swaps(), "the outputs are the only way back to that ecash").toHaveLength(1);
    expect(events.onSwapSettled).not.toHaveBeenCalled();
    // Said as it is: not set aside, since it may not come back.
    expect(await wallet.view()).toMatchObject({ setAside: 0, unconfirmed: 62, openSwaps: 1, swapsAmount: 62 });
    // Asked less and less often: every ten minutes at first, then hourly, then daily.
    const asked = () => mintApi.checkProofsStates.mock.calls.length;
    const early = asked();
    expect(early).toBeLessThanOrEqual(9);
    await pass(24 * 3_600_000, 600_000);
    const day = asked() - early;
    expect(day).toBeGreaterThanOrEqual(20);
    expect(day).toBeLessThanOrEqual(26);
    await pass(72 * 3_600_000, 600_000);
    expect(asked() - early - day, "daily by now").toBeLessThanOrEqual(5);
    expect(await swaps()).toHaveLength(1);
  });

  it("the chat is told again until it took the redeem in, and the swap goes only then", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet, events } = setup();
    events.onSwapSettled.mockRejectedValueOnce(new Error("The chat could not be written")).mockRejectedValueOnce(new Error("The chat could not be written"));
    await expect(wallet.receiveToken(TOKEN, "ecash-in", undefined, { payment: incoming })).rejects.toBeInstanceOf(SwapUnsettledError);
    const [kept] = await swaps();
    mintApi.restore.mockResolvedValue(signed(kept));
    await pass(30_000);
    expect(await balance(), "stored once, whatever the chat does").toBe(72 + 62);
    expect(await swaps(), "kept until the chat has it").toMatchObject([{ id: kept.id, finished: true }]);
    await pass(30_000);
    expect(await swaps()).toHaveLength(1);
    await pass(30_000);
    expect(events.onSwapSettled).toHaveBeenCalledTimes(3);
    expect(await swaps()).toEqual([]);
    expect(await balance()).toBe(72 + 62);
    expect(await all<WalletTx>(STORES.walletTx)).toHaveLength(1);
  });

  it("a refusal says nothing while the mint cannot be asked what it did: the redeem stays, and is not called spent", async () => {
    // A first request the mint made, whose answer was lost on the way; the retry inside the same call is refused.
    mintApi.completeSwap.mockRejectedValue(new MintOperationError(11001, "Token already spent"));
    mintApi.restore.mockRejectedValue(lost());
    const { wallet } = setup();
    const thrown = await wallet.receiveToken(TOKEN, "reclaimed").catch((e: Error) => e);
    expect(thrown).toBeInstanceOf(SwapUnsettledError);
    expect((thrown as Error).message).not.toMatch(/spent/i);
    const [kept] = await swaps();
    mintApi.restore.mockResolvedValue(signed(kept));
    await pass(30_000);
    expect(await balance()).toBe(72 + 62);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "reclaimed", amount: 62 }]);
  });

  it("stored, and the app closed before its chat was told: the next start tells it, and stores nothing again", async () => {
    await transact([STORES.swaps, STORES.payments], (s) => {
      s[STORES.swaps].put({ id: "swap-told", mint: MINT, kind: "receive", swap: {}, createdAt: 1, attemptEndedAt: 2, finished: true, payment: incoming(62, MINT) } satisfies PendingSwap);
      s[STORES.payments].put(incoming(62, MINT));
    });
    const { events } = await reopened();
    await vi.waitFor(() => expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ id: "swap-told" }), true));
    await pass(0);
    expect(await swaps()).toEqual([]);
    expect(await balance()).toBe(72);
    expect(mintApi.restore).not.toHaveBeenCalled();
  });

  it("a redeem finished elsewhere meanwhile is not stored a second time", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    await expect(setup().wallet.receiveToken(TOKEN)).rejects.toBeInstanceOf(SwapUnsettledError);
    const [kept] = await swaps();
    // While this wallet asks the mint, the swap leaves the store (another window of the same profile finished it).
    mintApi.restore.mockImplementation(async () => { await transact([STORES.swaps], (s) => { s[STORES.swaps].delete(kept.id); }); return signed(kept); });
    const { events } = await reopened();
    await pass(30_000);
    expect(await balance(), "nothing of it stored here").toBe(72);
    expect(await all(STORES.walletTx)).toEqual([]);
    expect(events.onSwapSettled).not.toHaveBeenCalled();
  });

  it("a round over the open swaps at a mint lets the user's own redeem there go between two of them", async () => {
    const token = (secret: string) => getEncodedToken({ mint: MINT, unit: "sat", proofs: [proof(64, secret)] });
    // Each token its own coin: the same coin twice is one redeem (the second is refused as being received).
    const coin = new Map(["o1", "o2", "u1"].map((secret) => [token(secret), secret]));
    mintApi.prepareReceive.mockImplementation(async (sent: string) => ({ ...receivePreview(), inputs: [proof(64, coin.get(sent) ?? "t1")] }));
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet } = setup();
    for (const secret of ["o1", "o2"]) await expect(wallet.receiveToken(token(secret))).rejects.toBeInstanceOf(SwapUnsettledError);
    expect(await swaps()).toHaveLength(2);

    // A slow mint: asked about the first open swap, it answers when let; about the second, never.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => { asked = resolve; });
    mintApi.restore.mockImplementationOnce(async () => { asked(); await answered; throw lost(); }).mockImplementation(() => new Promise(() => {}));
    void wallet.settleSwaps([MINT]);
    await reached;

    // The user redeems a token at that mint while the round asks about the first one.
    mintApi.completeSwap.mockReset();
    mintApi.completeSwap.mockResolvedValue(receiveAnswer());
    let redeemed = false;
    const redeem = wallet.receiveToken(token("u1")).then((result) => { redeemed = true; return result; });
    // The mint answers once the redeem waits its turn there (it reads the token first).
    await idle();
    answer();
    await pass(0);
    expect(redeemed, "not behind the second open swap").toBe(true);
    await expect(redeem).resolves.toEqual({ amount: 62, mint: MINT, fee: 2 });
    expect(await balance()).toBe(72 + 62);
  });

  it("from a restored copy of the profile, what it brings is checked like the copy's ecash", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    await expect(setup().wallet.receiveToken(TOKEN)).rejects.toBeInstanceOf(SwapUnsettledError);
    const [kept] = await swaps();
    await transact([STORES.swaps], (s) => { s[STORES.swaps].put({ ...kept, restored: true }); });
    mintApi.restore.mockResolvedValue(signed(kept));
    // The copy's mint reads all of it unspent but one proof, spent since the copy was made.
    mintApi.checkProofsStates.mockImplementation(async (asked: unknown[]) => asked.map((_, i) => ({ state: i === 0 ? "SPENT" : "UNSPENT" })));
    await reopened();
    await pass(60_000);
    const now = await proofs();
    expect(now.some((p) => p.unchecked)).toBe(false);
    expect(await balance()).toBeLessThan(72 + 62);
    expect(await balance()).toBeGreaterThan(72);
  });
});

describe("restored ecash at a mint that cannot say what is spent", () => {
  for (const [what, answer] of [["does not answer", "lost"], ["holds it pending", "pending"]] as const) {
    it(`${what}: asked every minute at first, then less and less often, every 30 min at most, and checked once it says`, async () => {
      await transact([STORES.proofs], (s) => { s[STORES.proofs].put(stored(16, "u", { unchecked: true })); });
      if (answer === "lost") mintApi.checkProofsStates.mockRejectedValue(lost());
      else mintApi.checkProofsStates.mockImplementation(async (asked: unknown[]) => asked.map(() => ({ state: "PENDING" })));
      const { wallet } = setup();
      wallet.start();
      await pass(5 * 60_000, 60_000);
      const early = mintApi.checkProofsStates.mock.calls.length;
      expect(early, "asked at once on a start").toBeGreaterThanOrEqual(1);
      await pass(24 * 3_600_000, 60_000);
      // At most every 30 min: 48 a day. Every minute, it was 1,440.
      expect(mintApi.checkProofsStates.mock.calls.length - early, "not every minute for a day").toBeLessThan(60);
      expect((await proofs()).find((p) => p.secret === "u")?.unchecked).toBe(true);

      mintApi.checkProofsStates.mockReset();
      mintApi.checkProofsStates.mockImplementation(async (asked: unknown[]) => asked.map(() => ({ state: "UNSPENT" })));
      await pass(30 * 60_000 + 60_000, 60_000);
      expect((await proofs()).find((p) => p.secret === "u")?.unchecked).toBeUndefined();
      expect(await balance()).toBe(72 + 16);
      await wallet.stop();
    }, 120_000);
  }

  it("a mint asked less often is asked at once on the next start", async () => {
    await transact([STORES.proofs], (s) => { s[STORES.proofs].put(stored(16, "u", { unchecked: true })); });
    mintApi.checkProofsStates.mockRejectedValue(lost());
    const first = setup();
    first.wallet.start();
    await pass(3_600_000, 60_000);
    await first.wallet.stop();
    mintApi.checkProofsStates.mockReset();
    mintApi.checkProofsStates.mockImplementation(async (asked: unknown[]) => asked.map(() => ({ state: "SPENT" })));
    const next = await reopened();
    expect(mintApi.checkProofsStates).toHaveBeenCalledOnce();
    expect(await balance()).toBe(72);
    await next.wallet.stop();
  });
});

describe("splitting ecash for a token", () => {
  const outbox = (token: string, mint: string): StoredPayment => ({ id: "out1", linkId: "l1", kind: "payment", direction: "out", amount: 40, unit: "sat", state: "pending", createdAt: 1, mint, token });

  it("reserves its inputs and writes the swap down in one transaction, before the mint is asked", async () => {
    mintApi.completeSwap.mockImplementation(async () => {
      expect(await swaps()).toMatchObject([{ mint: MINT, kind: "send" }]);
      expect((await proofs()).find((p) => p.secret === "a")?.reserved).toBe(true);
      expect(await balance(), "only the inputs of the swap are held").toBe(8);
      return sendAnswer();
    });
    const { wallet } = setup();
    const { token } = await wallet.createToken(40, undefined, "lunch", outbox);
    expect(Number(getTokenMetadata(token).amount)).toBe(40);
    expect((await proofs()).map((p) => p.secret).sort()).toEqual(["b", "k"]);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "ecash-out", amount: 40, fee: 8, note: "lunch" }]);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "out1", token }]);
    expect(await swaps()).toEqual([]);
  });

  it("coins that add up exactly go out as they are: no mint, nothing to write down", async () => {
    await transact([STORES.proofs], (s) => { s[STORES.proofs].put(stored(32, "c")); });
    mintApi.sendOffline.mockReturnValue({ keep: [proof(64, "a")], send: [proof(32, "c"), proof(8, "b")] });
    const { wallet } = setup();
    const { token } = await wallet.createToken(40, undefined, undefined, outbox);
    expect(Number(getTokenMetadata(token).amount)).toBe(40);
    expect(mintApi.prepareSend).not.toHaveBeenCalled();
    expect(mintApi.completeSwap).not.toHaveBeenCalled();
    expect((await proofs()).map((p) => p.secret)).toEqual(["a"]);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "ecash-out", amount: 40, fee: 0 }]);
  });

  it("an answer that never arrives is asked for again on the spot, and the token goes out as if it had", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockImplementation(async () => signed((await swaps())[0]));
    const { wallet } = setup();
    const { token } = await wallet.createToken(40, undefined, undefined, outbox);
    expect(Number(getTokenMetadata(token).amount)).toBe(40);
    expect(await balance()).toBe(8 + 16);
    expect((await proofs()).some((p) => p.secret === "a"), "the spent input is gone").toBe(false);
    expect(await all<StoredPayment>(STORES.payments)).toMatchObject([{ id: "out1", token }]);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "ecash-out", amount: 40, fee: 8 }]);
    expect(await swaps()).toEqual([]);
  });

  it("with a mint that cannot be asked the inputs stay held, and the next start brings back everything the swap made", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const first = setup();
    await expect(first.wallet.createToken(40, undefined, undefined, outbox)).rejects.toBeInstanceOf(SwapUnsettledError);
    expect(await balance(), "held, so no other payment picks them").toBe(8);
    expect(await all(STORES.payments)).toEqual([]);
    expect(await all(STORES.walletTx)).toEqual([]);
    const [kept] = await swaps();

    mintApi.restore.mockImplementation(async () => signed(kept));
    const { events } = await reopened();
    await vi.waitFor(() => expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ id: kept.id }), true));
    const now = await proofs();
    expect(now.some((p) => p.secret === "a"), "the spent input is gone").toBe(false);
    expect(now.every((p) => !p.reserved)).toBe(true);
    // The payment was never made: what would have been sent is the wallet's too. Only the mint's fee left.
    expect(await balance()).toBe(72 - 8);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ id: kept.id, kind: "fee", amount: 0, fee: 8 }]);
    expect(await all(STORES.payments)).toEqual([]);
    expect(await swaps()).toEqual([]);

    await reopened();
    await pass(SETTLED_MS);
    expect(await balance(), "stored once").toBe(72 - 8);
  });

  it("a second send that needs the sats the silent mint holds says the mint has not answered, not that the sats are missing", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet } = setup();
    await expect(wallet.createToken(40, undefined, undefined, outbox)).rejects.toBeInstanceOf(SwapUnsettledError);
    const [held] = await swaps();
    const again = await wallet.createToken(40, undefined, undefined, outbox).catch((error: unknown) => error);
    expect(again).toBeInstanceOf(SwapUnsettledError);
    expect((again as SwapUnsettledError).swap.id, "the swap that holds them").toBe(held.id);
    expect(await swaps(), "no second swap").toHaveLength(1);
    expect(mintApi.completeSwap).toHaveBeenCalledTimes(1);
    // More than the wallet has, held or not: that is still not enough sats.
    await expect(wallet.createToken(100, undefined, undefined, outbox)).rejects.toMatchObject({ engineCode: "notEnoughSats" });
  });

  it("a mint that stops answering is asked about less and less often, every 10 min at most, and the swap is settled once it answers", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockRejectedValue(lost());
    const { wallet, events } = setup();
    await expect(wallet.createToken(40, undefined, undefined, outbox)).rejects.toBeInstanceOf(SwapUnsettledError);
    wallet.start();
    await pass(SETTLED_MS);
    expect(mintApi.restore.mock.calls.length, "every 30 s while a request may still reach the mint").toBeGreaterThanOrEqual((CASHU_REQUEST_TIMEOUT_MS + SWAP_SETTLED_MS) / 30_000);
    const early = mintApi.restore.mock.calls.length;
    await pass(24 * 3_600_000);
    // At most every 10 min: 144 a day. Every 30 s, it was 2,880.
    expect(mintApi.restore.mock.calls.length - early, "not every 30 s for a day").toBeLessThan(160);
    expect(await swaps(), "still written down: the mint never said").toHaveLength(1);

    const [kept] = await swaps();
    mintApi.restore.mockImplementation(async () => signed(kept));
    await pass(600_000 + 30_000);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ id: kept.id }), true);
    expect(await swaps()).toEqual([]);
    expect(await balance()).toBe(72 - 8);
  }, 120_000);

  it("a mint asked less often is asked at once when its wallet is removed", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockRejectedValue(lost());
    const { wallet } = setup();
    await expect(wallet.createToken(40, undefined, undefined, outbox)).rejects.toBeInstanceOf(SwapUnsettledError);
    wallet.start();
    await pass(3_600_000);
    const [kept] = await swaps();
    mintApi.restore.mockImplementation(async () => signed(kept));
    await wallet.settleSwaps([MINT]);
    expect(await swaps()).toEqual([]);
  });

  it("the app closed while the mint was being asked: the next start settles it either way", async () => {
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => { asked = resolve; });
    mintApi.completeSwap.mockImplementation(() => { asked(); return new Promise(() => {}); });
    void setup().wallet.createToken(40).catch(() => {});
    await reached;
    expect(await balance()).toBe(8);

    // The mint never saw it: unspent, unsigned. Its inputs are free once no request can still arrive.
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet, events } = await reopened();
    expect(await balance(), "not yet").toBe(8);
    expect(await wallet.view(), "held, and said to be").toMatchObject({ balance: 8, setAside: 64, openSwaps: 1 });
    await pass(SWAP_SETTLED_MS - 30_000);
    expect(await balance(), "the mint may still act on a request for a while").toBe(8);
    await pass(SETTLED_MS);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.anything(), false);
    expect(await balance()).toBe(72);
    expect((await proofs()).every((p) => !p.reserved)).toBe(true);
    expect(await all(STORES.walletTx)).toEqual([]);
    expect(await wallet.view()).toMatchObject({ balance: 72, setAside: 0, openSwaps: 0 });
    expect(await swaps(), "watched for a while longer").toMatchObject([{ released: true }]);
  });

  it("a swap that reaches the mint after its inputs were given back is still recovered", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet, events } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(SETTLED_MS);
    expect(await balance()).toBe(72);
    const [kept] = await swaps();
    expect(kept.released).toBe(true);

    // The mint made it after all: the inputs are spent, and its signatures are there to be asked for.
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    mintApi.restore.mockResolvedValue(signed(kept));
    await pass(600_000);
    expect(events.onSwapSettled).toHaveBeenLastCalledWith(expect.objectContaining({ id: kept.id }), true);
    const now = await proofs();
    expect(now.some((p) => p.secret === "a"), "the spent input no longer counts").toBe(false);
    expect(await balance()).toBe(72 - 8);
    expect(await swaps()).toEqual([]);
  });

  it("a split whose answer was lost keeps its inputs when the device clock steps forward, until its window really passed", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet, events } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);

    // Two hours on the device clock, one round in fact: a request of it may still reach the mint.
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await pass(30_000);
    expect(await balance()).toBe(8);
    expect(await swaps()).toMatchObject([{ kind: "send" }]);
    expect((await swaps())[0].released).toBeUndefined();
    expect(events.onSwapSettled).not.toHaveBeenCalled();

    await pass(SETTLED_MS);
    expect(await balance()).toBe(72);
    expect(events.onSwapSettled).toHaveBeenCalledWith(expect.anything(), false);
  });

  it("given back, then spent by another payment: the old swap is let go", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(SETTLED_MS);
    expect(await swaps()).toMatchObject([{ released: true }]);
    mintApi.completeSwap.mockResolvedValueOnce(sendAnswer());
    await wallet.createToken(40);
    // Its inputs read spent and the mint signed none of its outputs: nothing of it is left to recover.
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    await pass(600_000);
    expect(await swaps()).toEqual([]);
    expect(await balance()).toBe(8 + 16);
  });

  it("a swap the mint refuses frees its inputs at once, less any the mint reads spent", async () => {
    mintApi.prepareSend.mockImplementation(async () => ({ ...sendPreview(), inputs: [proof(64, "a"), proof(8, "b")] }));
    mintApi.completeSwap.mockRejectedValue(new MintOperationError(11001, "Token already spent"));
    mintApi.checkProofsStates.mockResolvedValueOnce([{ state: "UNSPENT" }, { state: "SPENT" }]);
    mintApi.checkProofsStates.mockImplementation(async (asked: unknown[]) => asked.map(() => ({ state: "UNSPENT" })));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { wallet } = setup();
    await expect(wallet.createToken(40)).rejects.toThrow("This ecash was already spent somewhere else");
    await pass(0);
    // The other proof is free, and was asked about with the rest of the wallet's ecash at that mint.
    expect(await proofs(), "the spent proof no longer counts").toEqual([stored(64, "a")]);
    expect(mintApi.checkProofsStates.mock.calls.length, "the rest is checked once").toBe(2);
    expect(await swaps()).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it("one mint's swaps wait for each other: a second payment never picks held inputs", async () => {
    let release!: (answer: unknown) => void;
    mintApi.completeSwap.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const { wallet } = setup();
    const first = wallet.createToken(40);
    const second = wallet.createToken(4).catch((e: Error) => e);
    await vi.waitFor(() => expect(mintApi.completeSwap).toHaveBeenCalledOnce());
    expect(mintApi.prepareSend, "the second waits for the mint's lock").toHaveBeenCalledOnce();
    release(sendAnswer());
    await first;
    await second;
    const offered = mintApi.prepareSend.mock.calls[1][1] as StoredProof[];
    expect(offered.map((p) => p.secret).sort()).toEqual(["b", "k"]);
  });
});

describe("splitting ecash for a Lightning payment", () => {
  const INVOICE = fakeInvoice(38, new Uint8Array(32).fill(7));
  // Only a quote shown to the person is paid: each payment is quoted first, as the app does.
  const pay = async (wallet: CashuWallet) => {
    const { quote, mint } = await wallet.quoteInvoice(INVOICE);
    return wallet.payQuote(quote, mint);
  };
  beforeEach(() => {
    const quote = { quote: "q1", request: INVOICE, amount: Amount.from(38), fee_reserve: Amount.from(2), state: "UNPAID" };
    mintApi.createMeltQuoteBolt11.mockResolvedValue(quote);
    mintApi.checkMeltQuoteBolt11.mockResolvedValue(quote);
    mintApi.prepareMelt.mockImplementation(async (method: string, quote: unknown, inputs: unknown[]) => ({ method, inputs, outputData: [], keysetId: KEYSET, quote }));
  });

  it("the split is finished in the transaction that writes the payment down", async () => {
    mintApi.completeSwap.mockResolvedValue(sendAnswer());
    mintApi.completeMelt.mockImplementation(async () => {
      expect(await swaps(), "the split is over before the mint sees the payment").toEqual([]);
      expect(await all<PendingMelt>(STORES.melts)).toMatchObject([{ quote: "q1", secrets: ["s1", "s2"], outlay: 48 }]);
      return { quote: { state: "PAID" }, change: [] };
    });
    const { wallet } = setup();
    await expect(pay(wallet)).resolves.toBe(true);
    expect((await proofs()).map((p) => p.secret).sort()).toEqual(["b", "k"]);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "lightning-out", amount: 38, fee: 10 }]);
  });

  it("a split whose answer never arrives is recovered at the next start: nothing was paid, and the sats are in the wallet", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const first = setup();
    await expect(pay(first.wallet)).rejects.toBeInstanceOf(SwapUnsettledError);
    expect(mintApi.completeMelt).not.toHaveBeenCalled();
    expect(await all(STORES.melts)).toEqual([]);
    expect(await balance()).toBe(8);
    const [kept] = await swaps();

    mintApi.restore.mockImplementation(async () => signed(kept));
    const { events } = await reopened();
    await vi.waitFor(() => expect(events.onSwapSettled).toHaveBeenCalledWith(expect.objectContaining({ id: kept.id }), true));
    expect(await balance()).toBe(72 - 8);
    expect((await proofs()).some((p) => p.secret === "a")).toBe(false);
    expect(await swaps()).toEqual([]);
  });

  it("a split asked for again on the spot lets the payment go on", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockImplementation(async () => signed((await swaps())[0]));
    mintApi.completeMelt.mockResolvedValue({ quote: { state: "PAID" }, change: [] });
    const { wallet } = setup();
    await expect(pay(wallet)).resolves.toBe(true);
    expect(await balance()).toBe(8 + 16);
    expect(await swaps()).toEqual([]);
    expect(await all(STORES.melts)).toEqual([]);
  });
});

describe("the ecash of a paid invoice", () => {
  const quote: StoredQuote = { quote: "q1", mint: MINT, amount: 40, invoice: "lnbc400n1", createdAt: 1, expiresAt: null };
  const quotes = () => all<StoredQuote>(STORES.quotes);
  const sentOutputs = () => mintApi.completeMint.mock.calls.map(([preview]) => (preview as { outputData: OutputData[] }).outputData.map((o) => o.blindedMessage.B_));
  /** The mint's NUT-09 answer for the outputs written down with a quote. */
  const issuedFor = (saved: StoredQuote) => {
    const made = saved.outputs as { blindedMessage: { B_: string; id: string; amount: string } }[];
    return { outputs: made.map((o) => ({ B_: o.blindedMessage.B_ })), signatures: made.map((o) => ({ id: o.blindedMessage.id, amount: o.blindedMessage.amount, C_: C })) };
  };
  beforeEach(async () => {
    await transact([STORES.quotes], (s) => { s[STORES.quotes].put(quote); });
    mintApi.checkMintQuoteBolt11.mockResolvedValue({ quote: "q1", state: "PAID" });
    mintApi.prepareMint.mockImplementation(async (method: string, _amount: number, of: unknown) => ({ method, payload: { quote: "q1", outputs: [] }, outputData: outputs(32, 8), keysetId: KEYSET, quote: of }));
  });

  it("is asked for with outputs that are written down first", async () => {
    mintApi.completeMint.mockImplementation(async (preview: { outputData: OutputData[] }) => {
      const [saved] = await quotes();
      expect(saved.paid).toBe(true);
      expect((saved.outputs as { blindedMessage: { B_: string } }[]).map((o) => o.blindedMessage.B_)).toEqual(preview.outputData.map((o) => o.blindedMessage.B_));
      return [proof(32, "m1"), proof(8, "m2")];
    });
    const { wallet, events } = setup();
    await wallet.checkQuotes();
    expect(await balance()).toBe(72 + 40);
    expect(await quotes()).toEqual([]);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "lightning-in", amount: 40, fee: 0 }]);
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
  });

  it("issued with no answer: the next round asks for the signatures of the outputs it wrote down", async () => {
    mintApi.completeMint.mockRejectedValue(lost());
    const { wallet, events } = setup();
    await wallet.checkQuotes([MINT]);
    expect(await balance()).toBe(72);
    const [saved] = await quotes();
    expect(saved.outputs).toHaveLength(2);

    mintApi.checkMintQuoteBolt11.mockResolvedValue({ quote: "q1", state: "ISSUED" });
    mintApi.restore.mockResolvedValue(issuedFor(saved));
    await wallet.checkQuotes([MINT]);
    expect(await balance()).toBe(72 + 40);
    expect(await quotes()).toEqual([]);
    expect(await all<WalletTx>(STORES.walletTx)).toMatchObject([{ kind: "lightning-in", amount: 40 }]);
    expect(events.onQuotePaid).toHaveBeenCalledOnce();
    expect(mintApi.completeMint, "never minted a second time").toHaveBeenCalledOnce();
  });

  it("still only paid: the same outputs are sent again, so whichever request the mint acts on issues the same ecash", async () => {
    mintApi.completeMint.mockRejectedValueOnce(lost());
    mintApi.completeMint.mockResolvedValueOnce([proof(32, "m1"), proof(8, "m2")]);
    const { wallet } = setup();
    await wallet.checkQuotes([MINT]);
    await wallet.checkQuotes([MINT]);
    const sent = sentOutputs();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(await balance()).toBe(72 + 40);
  });

  it("outputs the mint refuses while the invoice is still only paid are replaced on the next round", async () => {
    mintApi.completeMint.mockRejectedValueOnce(lost());
    mintApi.completeMint.mockRejectedValueOnce(new MintOperationError(12002, "Keyset is inactive"));
    mintApi.completeMint.mockResolvedValueOnce([proof(32, "m1"), proof(8, "m2")]);
    const { wallet } = setup();
    await wallet.checkQuotes([MINT]);
    await wallet.checkQuotes([MINT]);
    expect((await quotes())[0], "kept as paid, with no outputs").toMatchObject({ paid: true });
    expect((await quotes())[0].outputs).toBeUndefined();
    await wallet.checkQuotes([MINT]);
    const sent = sentOutputs();
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).not.toEqual(sent[0]);
    expect(await balance()).toBe(72 + 40);
  });

  for (const [name, refusal] of [
    ["the mint's 'quote is pending'", () => new MintOperationError(20005, "Quote is pending")],
    ["a plain 4xx from what stands in front of the mint", () => new HttpResponseError("bad response", 403)],
  ] as const) {
    it(`${name} while a request with no answer is still worked on: the outputs stay, and its ecash comes in`, async () => {
      mintApi.completeMint.mockRejectedValueOnce(lost());
      mintApi.completeMint.mockRejectedValueOnce(refusal());
      const { wallet } = setup();
      await wallet.checkQuotes([MINT]);
      const [first] = await quotes();
      await wallet.checkQuotes([MINT]);
      expect((await quotes())[0].outputs, "the outputs the first request named are kept").toEqual(first.outputs);
      // The first request lands: the mint issued the quote for its outputs, and gives their signatures back (NUT-09).
      mintApi.checkMintQuoteBolt11.mockResolvedValue({ quote: "q1", state: "ISSUED" });
      mintApi.restore.mockResolvedValue(issuedFor(first));
      await wallet.checkQuotes([MINT]);
      expect(await quotes()).toEqual([]);
      expect(await balance()).toBe(72 + 40);
    });
  }

  it("issued, and the mint has no signatures to give back: the quote is kept as the trace of it, as before", async () => {
    mintApi.completeMint.mockRejectedValue(lost());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { wallet } = setup();
    await wallet.checkQuotes([MINT]);
    mintApi.checkMintQuoteBolt11.mockResolvedValue({ quote: "q1", state: "ISSUED" });
    await wallet.checkQuotes([MINT]);
    expect(await quotes()).toMatchObject([{ quote: "q1", issuedUnclaimed: true }]);
    expect(await balance()).toBe(72);
    expect(warn).toHaveBeenCalled();
  });
});

describe("removing a wallet", () => {
  it("waits for a Lightning payment that is splitting its ecash, and is refused once that payment is in flight at the mint", async () => {
    // forget read the payments in flight before it waited for the split's lock: the payment went on to the mint, and
    // the removal then deleted its reserved ecash; when the mint said it failed, the 48 sats were booked as a fee.
    const INVOICE = fakeInvoice(38, new Uint8Array(32).fill(7));
    const pending = { quote: "q1", request: INVOICE, amount: Amount.from(38), fee_reserve: Amount.from(2), state: "UNPAID" };
    mintApi.createMeltQuoteBolt11.mockResolvedValue(pending);
    mintApi.checkMeltQuoteBolt11.mockResolvedValue(pending);
    mintApi.prepareMelt.mockImplementation(async (method: string, quote: unknown, inputs: unknown[]) => ({ method, inputs, outputData: [], keysetId: KEYSET, quote }));
    let release!: (answer: unknown) => void;
    mintApi.completeSwap.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    // At the mint the payment is pending: its route is being tried.
    mintApi.completeMelt.mockImplementation(async () => { mintApi.checkMeltQuoteBolt11.mockResolvedValue({ ...pending, state: "PENDING" }); return { quote: { state: "PENDING" }, change: [] }; });
    const { wallet } = setup();
    const { quote, mint } = await wallet.quoteInvoice(INVOICE);
    const paying = wallet.payQuote(quote, mint);
    await vi.waitFor(() => expect(mintApi.completeSwap).toHaveBeenCalledOnce());
    // Remove the wallet while the split is at the mint: no payment is written down yet.
    const removal = wallet.forget([MINT]).then(() => "removed", (e: Error) => e.message);
    release(sendAnswer());
    await expect(paying).resolves.toBe(false);
    await expect(removal).resolves.toMatch(/^A Lightning payment from this wallet is still in flight/);
    expect(await all<PendingMelt>(STORES.melts), "the payment is still written down").toMatchObject([{ quote: "q1", secrets: ["s1", "s2"] }]);
    expect((await proofs()).map((p) => `${p.secret}${p.reserved ? " reserved" : ""}`).sort(), "and its ecash with it").toEqual(["b", "k", "s1 reserved", "s2 reserved"]);
  });

  it("asks its mints once more about a swap still written down, and waits for it instead of cutting it off", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    const { wallet } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);
    const asked = mintApi.restore.mock.calls.length;
    await expect(wallet.forget([MINT])).rejects.toThrow("An exchange of ecash with this wallet's mint is not finished yet: wait for the mint to answer, or confirm");
    expect(mintApi.restore.mock.calls.length).toBeGreaterThan(asked);
    expect(await swaps(), "the swap and the ecash it holds are still there").toHaveLength(1);
    expect((await proofs()).map((p) => p.secret).sort()).toEqual(["a", "b"]);

    // The mint answers: what the swap made is in the wallet, and the wallet can go.
    const [kept] = await swaps();
    mintApi.restore.mockResolvedValue(signed(kept));
    await wallet.forget([MINT]);
    expect(await swaps()).toEqual([]);
    expect(await proofs()).toEqual([]);
  });

  it("counts what is set aside as held, and an open swap as a payment not finished", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.restore.mockRejectedValue(lost());
    await transact([STORES.proofs], (s) => { s[STORES.proofs].delete("b"); });
    const { wallet } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);
    const view = await wallet.view();
    expect(view).toMatchObject({ balance: 0, setAside: 64, openSwaps: 1 });
    const removal = walletRemoval("cashu", "mainnet", { ...view, awaiting: [] });
    expect(removal.held, "not an empty wallet").toMatchObject({ empty: false });
    // Named with its amount, as something the person agrees to let go: it may never settle, so it does not block.
    expect(removal.pending).toBe(0);
    expect(removal.awaiting).toEqual([{ kind: "swap", text: "64 sats in an exchange with the mint, not finished yet", amount: "64 sats" }]);
    expect(removalRisksFunds(removal)).toBe(true);
  });

  it("a redeem that can never settle is named too, and the wallet goes once the person agrees", async () => {
    mintApi.restores.mockReturnValue(false);
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    await transact([STORES.proofs], (s) => { s[STORES.proofs].clear(); });
    const { wallet } = setup();
    await expect(wallet.receiveToken(TOKEN)).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(WATCH_MS);
    const removal = walletRemoval("cashu", "mainnet", { ...(await wallet.view()), awaiting: [] });
    expect(removal.held).toMatchObject({ empty: true });
    expect(removal.awaiting).toMatchObject([{ kind: "swap", amount: "62 sats" }]);
    expect(removalRisksFunds(removal), "an empty wallet with an open swap still asks").toBe(true);
    await expect(wallet.forget([MINT])).rejects.toThrow("not finished yet");
    expect(await swaps()).toHaveLength(1);
    await wallet.forget([MINT], true);
    expect(await swaps()).toEqual([]);
  });

  it("a swap that gave its inputs back is let go after its hour, whatever the mint can or cannot say", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(SETTLED_MS);
    expect(await swaps()).toMatchObject([{ released: true }]);
    // Its inputs were spent by a later payment, at a mint that cannot say what it signed for the old swap.
    mintApi.restores.mockReturnValue(false);
    mintApi.checkProofsStates.mockResolvedValue([{ state: "SPENT" }]);
    await pass(WATCH_MS);
    expect(await swaps()).toEqual([]);
    const asked = mintApi.checkProofsStates.mock.calls.length;
    await pass(WATCH_MS);
    expect(mintApi.checkProofsStates.mock.calls.length, "and never asked about again").toBe(asked);
  });

  it("the same after its hour with a mint that no longer answers", async () => {
    mintApi.completeSwap.mockRejectedValueOnce(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(SETTLED_MS);
    mintApi.restore.mockRejectedValue(lost());
    await pass(WATCH_MS);
    expect(await swaps()).toEqual([]);
    expect(await balance()).toBe(72);
  });

  it("a swap that holds nothing any more does not keep the wallet", async () => {
    mintApi.completeSwap.mockRejectedValue(lost());
    mintApi.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);
    const { wallet } = setup();
    await expect(wallet.createToken(40)).rejects.toBeInstanceOf(SwapUnsettledError);
    await pass(SETTLED_MS);
    expect(await swaps()).toMatchObject([{ released: true }]);
    await wallet.forget([MINT]);
    expect(await swaps()).toEqual([]);
  });
});
