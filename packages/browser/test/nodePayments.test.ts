import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ONCHAIN_PROVIDER, createIdentity, type PaymentReview, type PaymentTarget } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import { TEST_MINT } from "../src/shared/mints";
import { intentRepository } from "../src/engine/paymentAdapters/persistence";
import { cashuMint, CASHU_MINT_SOURCE } from "../src/engine/paymentAdapters/providers/cashuMint";
import { FakeLightningProvider, FakeOnchainProvider, fakeAddress, fakeInvoice, fakeLightning, fakeOnchain } from "../src/engine/paymentAdapters/providers/testing";
import type { StoredLink, StoredPayment, WalletTx } from "../src/shared/types";
import { REAL_MONEY_UNCONFIRMED } from "../src/engine/paymentAdapters/walletInstances";
import { CASHU_REQUEST_TIMEOUT_MS, NEVER_REACHED_MINT, SWAP_SETTLED_MS } from "../src/engine/paymentAdapters/cashu";
import type { CashuPrepared } from "../src/engine/wallet";
// covers: payments.chat.review, payments.chat.method-off, payments.chat.reconcile, wallet.mode, wallet.onchain.sources, wallet.cashu.mint.manage, wallet.cashu.export

/** A connected contact, as far as the engine's payment paths look at it. */
function stubLink(overrides: Record<string, unknown> = {}) {
  return {
    requirePaymentSupport: vi.fn(async () => {}),
    allowsPayment: vi.fn(() => true),
    paymentEnabled: vi.fn(() => true),
    supportsUsdtPayments: true, supportsArkPayments: true, supportsBarkPayments: true, supportsBitcoinPayments: true,
    isDataLinkOpen: true,
    sendPayment: vi.fn(async () => {}),
    sendPaymentRequest: vi.fn(async () => {}),
    sendPaymentAsk: vi.fn(async () => {}),
    sendPaymentResult: vi.fn(),
    stop: vi.fn(async () => {}), depart: vi.fn(), setTyping: vi.fn(),
    ...overrides,
  };
}

function addChat(node: GhostlyNode, link: ReturnType<typeof stubLink> | null, stored: Partial<StoredLink> = {}) {
  const row: StoredLink = { id: `chat-${crypto.randomUUID().slice(0, 8)}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64, ...stored };
  node["links"].set(row.id, { stored: row, myPubKeyZ32: "me", link: link as never, status: "online", dataLink: "open",
    presence: { online: true, lastPacketAt: 0, services: null }, lastMessageAt: 0, peerAck: 0, lastSyncAt: 0,
    poll: { polling: false, nextAt: 0, interval: 0 }, files: { receivedBytes: 0, wireIds: new Set(), incoming: new Map() } });
  return row;
}

function engine(options: { lightning?: FakeLightningProvider; onchain?: FakeOnchainProvider } = {}) {
  const lightning = options.lightning ?? new FakeLightningProvider({ settleMs: 60_000 });
  const onchain = options.onchain ?? new FakeOnchainProvider();
  const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
  const node = new GhostlyNode(events, { automaticWallets: false, providers: {
    lightning: [cashuMint, { ...fakeLightning, create: async () => lightning }],
    onchain: [{ ...fakeOnchain, create: async () => onchain }],
  } });
  const view = vi.spyOn(node["wallet"], "view").mockImplementation(async () => ({ mints: [], balance: 0, history: [], feesPaid: 0 }));
  return { node, events, lightning, onchain, view };
}

/** A Testnet engine with the fake on-chain wallet as its Bitcoin source. */
async function bitcoinEngine(onchain = new FakeOnchainProvider()) {
  const setup = engine({ onchain });
  await setup.node.bitcoinSetSource({ providerId: "fake-onchain", values: { token: "chain-secret-token" }, network: "testnet" });
  return setup;
}

const bitcoinTarget = (address = fakeAddress()): PaymentTarget => ({ method: "bitcoin", network: "regtest", provider: ONCHAIN_PROVIDER, asset: "BTC", unit: "sat", address, expiresAt: Date.now() + 60_000 });

function savedReview(overrides: Partial<PaymentReview> = {}): PaymentReview {
  return { id: crypto.randomUUID(), linkId: "chat", payee: "peer", amount: 10, fee: 2, feeCap: 2, state: "pending", createdAt: Date.now(),
    expiresAt: Date.now() + 60_000, method: "cashu", network: "cashu-test", provider: TEST_MINT, address: "request", asset: "BTC", unit: "sat", ...overrides } as PaymentReview;
}

const nodes: GhostlyNode[] = [];
beforeEach(async () => {
  await transact([STORES.settings, STORES.intents, STORES.payments], (s) => { s[STORES.settings].clear(); s[STORES.intents].clear(); s[STORES.payments].clear(); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown(); vi.restoreAllMocks(); });
const track = <T extends { node: GhostlyNode }>(setup: T) => { nodes.push(setup.node); return setup; };

describe("reviewing and approving a payment", () => {
  it("spends nothing before approval, spends once however many times it is approved, and settles once confirmed", async () => {
    const { node, onchain } = track(await bitcoinEngine());
    const review = await node.preparePayment({ target: bitcoinTarget(), amount: 1_000, feeCap: 1_000, payee: "someone", memo: `  ${"m".repeat(200)}  ` });
    expect(review).toMatchObject({ state: "pending", amount: 1_000, fee: 282 });
    expect(review.memo).toHaveLength(140);
    expect(onchain.broadcasts, "a review spends nothing").toEqual([]);

    const [first, second] = await Promise.all([node.approvePayment({ id: review.id }), node.approvePayment({ id: review.id })]);
    expect(first.state).toBe("submitted");
    expect(second).toEqual(first);
    await expect(node.approvePayment({ id: review.id })).rejects.toThrow("cannot be submitted again");
    expect(onchain.broadcasts).toHaveLength(1);

    expect(await node.reconcilePayment({ id: review.id })).toMatchObject({ state: "settled", txid: first.txid });
    expect(onchain.broadcasts).toHaveLength(1);
    await vi.waitFor(() => expect(node.getState().wallet.intents?.find((r) => r.id === review.id)).toMatchObject({ state: "settled" }));
  });

  it("an answer lost on the way is unknown: it is only reconciled, never broadcast again", async () => {
    const { node, onchain } = track(await bitcoinEngine(new FakeOnchainProvider({ behaviour: "hang" })));
    const review = await node.preparePayment({ target: bitcoinTarget(), amount: 1_000, feeCap: 1_000, payee: "someone" });
    expect(await node.approvePayment({ id: review.id })).toMatchObject({ state: "unknown" });
    await expect(node.approvePayment({ id: review.id })).rejects.toThrow("cannot be submitted again");
    expect(await node.reconcilePayment({ id: review.id })).toMatchObject({ state: "settled" });
    expect(new Set(onchain.broadcasts).size).toBe(1);
  });

  it("the payment poll reconciles an unknown outcome once its wallet is there, and leaves the others alone", async () => {
    const { node, onchain } = track(await bitcoinEngine(new FakeOnchainProvider({ behaviour: "hang" })));
    const review = await node.preparePayment({ target: bitcoinTarget(), amount: 1_000, feeCap: 1_000, payee: "someone" });
    await node.approvePayment({ id: review.id });
    // An Ark payment whose wallet is not open: nothing can tell its outcome, so it is not touched.
    const ark = savedReview({ method: "arkade", state: "unknown" } as Partial<PaymentReview>);
    await intentRepository.put({ review: ark, prepared: {} });
    const reconcile = vi.spyOn(node, "reconcilePayment");
    await node["pollPaymentStatus"]();
    expect(reconcile.mock.calls.map(([p]) => p.id)).toEqual([review.id]);
    expect((await intentRepository.get(review.id))?.review.state).toBe("settled");
    expect((await intentRepository.get(ark.id))?.review.state).toBe("unknown");
    expect(onchain.broadcasts).toHaveLength(1);
  });

  it("a Testnet source stays Testnet's: only a Testnet payment goes through it", async () => {
    const { node, onchain } = track(await bitcoinEngine());
    // Mainnet has no source; the Testnet one is there, connected.
    expect(node.getState().wallet.bitcoin).toMatchObject({ status: "none", mode: "mainnet" });
    expect(node.getState().wallet.networks?.testnet.bitcoin).toMatchObject({ providerId: "fake-onchain", status: "ready", mode: "testnet" });
    expect(node.getState().wallet.wallets?.map((w) => w.id)).toEqual(["bitcoin:testnet"]);
    // A Testnet address is paid by the Testnet source: the target's chain says which, not the page.
    const review = await node.preparePayment({ target: bitcoinTarget(), amount: 1_000, feeCap: 1_000, payee: "someone" });
    expect(review).toMatchObject({ method: "bitcoin", network: "regtest" });
    // A card of the other network never pays it, and a Mainnet address has no Mainnet source to go through.
    await expect(node.preparePayment({ target: bitcoinTarget(), amount: 1_000, feeCap: 1_000, payee: "someone", network: "mainnet" })).rejects.toThrow("a Mainnet wallet never pays it");
    const mainnet: PaymentTarget = { ...bitcoinTarget(), network: "bitcoin", address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq" };
    await expect(node.preparePayment({ target: mainnet, amount: 1_000, feeCap: 1_000, payee: "someone" })).rejects.toThrow("No Bitcoin source is set up");
    expect(await node.bitcoinReceiveAddress({ network: "testnet" })).toMatch(/^bcrt1/);
    expect(onchain.broadcasts).toEqual([]);
  });

  it("the source's secret never reaches the state the pages see", async () => {
    const { node } = track(await bitcoinEngine());
    await node.lightningSetSource({ providerId: "fake-lightning", values: { token: "lightning-secret-token" }, network: "testnet" });
    const state = JSON.stringify(node.getState());
    expect(state).not.toContain("chain-secret-token");
    expect(state).not.toContain("lightning-secret-token");
    expect(node.getState().wallet.networks?.testnet.bitcoin).toMatchObject({ providerId: "fake-onchain", status: "ready" });
    await node.bitcoinRefresh({ network: "testnet" });
    await node.bitcoinClearSource({ network: "testnet" });
    expect(node.getState().wallet.networks?.testnet.bitcoin).toMatchObject({ status: "none" });
  });

  it("without its wallet, an unknown outcome stays unknown: nothing is failed and nothing is sent again", async () => {
    const { node } = track(engine());
    for (const method of ["arkade", "bark", "usdt", "cashu"] as const) {
      const review = savedReview({ method, state: "unknown" } as Partial<PaymentReview>);
      await intentRepository.put({ review, prepared: {} });
      expect(await node.reconcilePayment({ id: review.id }), method).toMatchObject({ state: "unknown", error: expect.stringContaining("No second payment was sent") });
    }
  });
});

describe("a payment in a chat", () => {
  it("refuses while the contact is offline, and each way of paying the chat or the contact does not take", async () => {
    const { node } = track(engine());
    const offline = addChat(node, null);
    await expect(node.preparePayment({ linkId: offline.id, target: bitcoinTarget(), amount: 1_000, feeCap: 1_000, payee: "x" })).rejects.toThrow("offline");
    const cases: [Record<string, unknown>, PaymentTarget["method"], string][] = [
      [{ allowsPayment: vi.fn(() => false) }, "cashu", "Cashu is off in this chat"],
      [{ supportsUsdtPayments: false }, "usdt", "does not support USDT"],
      [{ supportsArkPayments: false }, "arkade", "does not support Ark"],
      [{ supportsBarkPayments: false }, "bark", "does not support Bark"],
      [{ supportsBitcoinPayments: false }, "bitcoin", "does not take on-chain Bitcoin"],
    ];
    for (const [link, method, error] of cases) {
      const chat = addChat(node, stubLink(link));
      await expect(node.preparePayment({ linkId: chat.id, target: { ...bitcoinTarget(), method } as PaymentTarget, amount: 1_000, feeCap: 1_000, payee: "x" }), method).rejects.toThrow(error);
    }
    expect(await intentRepository.list()).toEqual([]);
  });

  it("pays only the contact the chat is with, and ecash only against one of its requests", async () => {
    const { node } = track(engine());
    const chat = addChat(node, stubLink());
    const cashu = (address: string): PaymentTarget => ({ method: "cashu", network: "cashu-test", provider: TEST_MINT, asset: "BTC", unit: "sat", address } as PaymentTarget);
    await expect(node.preparePayment({ linkId: chat.id, target: bitcoinTarget(), amount: 1_000, feeCap: 1_000, payee: "x" })).rejects.toThrow("Destination does not match");
    await expect(node.preparePayment({ linkId: chat.id, target: cashu("someone-else"), amount: 1_000, feeCap: 1_000, payee: "x" })).rejects.toThrow("Destination does not match");
    await expect(node.preparePayment({ target: cashu(chat.peerPubKeyZ32), amount: 1_000, feeCap: 1_000, payee: "x" })).rejects.toThrow("Select a Cashu chat request first");
  });

  it("a review must match the authenticated request it pays, and a request is paid once", async () => {
    const { node, onchain } = track(await bitcoinEngine());
    const link = stubLink();
    const chat = addChat(node, link);
    const target = bitcoinTarget();
    const request: StoredPayment = { id: "req-1", linkId: chat.id, kind: "request", direction: "in", amount: 1_000, unit: "sat", state: "pending", createdAt: 1, target };
    node["desk"]["payments"].set(request.id, request);
    const pay = (overrides: Record<string, unknown> = {}) => node.preparePayment({ linkId: chat.id, requestId: request.id, target, amount: 1_000, feeCap: 1_000, payee: "forged", ...overrides });

    await expect(pay({ amount: 999 })).rejects.toThrow("does not match the authenticated request");
    await expect(pay({ requestId: "unknown" })).rejects.toThrow("does not match the authenticated request");
    await expect(pay({ target: bitcoinTarget() })).rejects.toThrow("Selected method or mint does not match");
    // Refused, but its ecash not taken back yet: the contact may still redeem it.
    node["desk"]["payments"].set("paid", { id: "paid", linkId: chat.id, kind: "payment", direction: "out", amount: 1_000, unit: "sat", state: "failed", createdAt: 2, requestId: request.id, token: "cashuBkept" });
    await expect(pay()).rejects.toThrow("already has a payment");
    expect(await intentRepository.list(), "nothing prepared").toEqual([]);
    node["desk"]["payments"].delete("paid");
    const review = await pay();
    expect(review.payee, "the payee is the chat's contact, not what the page said").toBe(chat.peerPubKeyZ32);
    node["desk"]["payments"].set("paid", { id: "paid", linkId: chat.id, kind: "payment", direction: "out", amount: 1_000, unit: "sat", state: "pending", createdAt: 2, requestId: request.id });
    await expect(pay()).rejects.toThrow("already has a payment");
    node["desk"]["payments"].delete("paid");

    const approved = await node.approvePayment({ id: review.id });
    expect(approved.state).toBe("submitted");
    expect(onchain.broadcasts).toEqual([approved.txid]);
    // The contact is told which transaction paid it, and the chat shows the payment.
    expect(link.sendPayment).toHaveBeenCalledWith(expect.objectContaining({ id: review.id, requestId: request.id }));
    expect(node.getState().payments[review.id]).toMatchObject({ kind: "payment", direction: "out", txid: approved.txid });
  });

  it("a Cashu request is paid once between a review and pay-request, in either order", async () => {
    const { node } = track(engine());
    const approve = vi.spyOn(node["paymentCoordinator"], "approve").mockRejectedValue(new Error("reached the approval"));
    const chat = addChat(node, stubLink());
    const request: StoredPayment = { id: "req-c1", linkId: chat.id, kind: "request", direction: "in", amount: 10, unit: "sat", state: "pending", createdAt: 1, mints: [TEST_MINT] };
    node["desk"]["payments"].set(request.id, request);
    const sent = (): StoredPayment => ({ id: "ecash-1", linkId: chat.id, kind: "payment", direction: "out", amount: 10, unit: "sat", state: "pending", createdAt: 2, requestId: request.id, token: "cashuBsent" });
    const payRequest = vi.spyOn(node["desk"], "payRequest").mockImplementation(async () => { node["desk"]["payments"].set("ecash-1", sent()); });

    // A review is made (a Cashu review reserves no ecash), then `chat pay-request` pays: the review can no longer be approved.
    const review = savedReview({ linkId: chat.id, requestId: request.id, address: request.id });
    await intentRepository.put({ review, prepared: {} });
    await node.payRequest({ linkId: chat.id, paymentId: request.id });
    expect(payRequest).toHaveBeenCalledOnce();
    expect((await intentRepository.get(review.id))?.review.state).toBe("cancelled");
    await expect(node.approvePayment({ id: review.id })).rejects.toThrow("already has a payment");

    // A review still pending for a request paid meanwhile is not approved either (the store had not caught up, another tab).
    const late = savedReview({ linkId: chat.id, requestId: request.id, address: request.id });
    await intentRepository.put({ review: late, prepared: {} });
    await expect(node.approvePayment({ id: late.id })).rejects.toThrow("already has a payment; reconcile it instead");
    expect(approve).not.toHaveBeenCalled();
    expect((await intentRepository.get(late.id))?.review.state).toBe("pending");

    // A review already approved or sent may hold money: pay-request pays nothing beside it.
    node["desk"]["payments"].delete("ecash-1");
    await intentRepository.put({ review: { ...late, state: "submitted" }, prepared: {} });
    await expect(node.payRequest({ linkId: chat.id, paymentId: request.id })).rejects.toThrow("already has a payment. Reconcile it");
    expect(payRequest).toHaveBeenCalledOnce();

    // A request that names where to pay is paid only through its review: pay-request leaves that review alone.
    payRequest.mockRestore();
    const onchain: StoredPayment = { id: "req-btc", linkId: chat.id, kind: "request", direction: "in", amount: 1_000, unit: "sat", state: "pending", createdAt: 3, target: bitcoinTarget() };
    node["desk"]["payments"].set(onchain.id, onchain);
    const reviewed = savedReview({ linkId: chat.id, requestId: onchain.id, method: "bitcoin" } as Partial<PaymentReview>);
    await intentRepository.put({ review: reviewed, prepared: {} });
    await expect(node.payRequest({ linkId: chat.id, paymentId: onchain.id })).rejects.toThrow("Review and explicitly approve");
    expect((await intentRepository.get(reviewed.id))?.review.state).toBe("pending");
  });

  it("a Cashu review of a request is neither made nor approved while pay-request asks for its Lightning quote", async () => {
    const { node } = track(engine());
    const approve = vi.spyOn(node["paymentCoordinator"], "approve").mockRejectedValue(new Error("reached the approval"));
    const prepare = vi.spyOn(node["paymentCoordinator"], "prepare");
    const chat = addChat(node, stubLink());
    const request: StoredPayment = { id: "req-ln", linkId: chat.id, kind: "request", direction: "in", amount: 10, unit: "sat", state: "pending", createdAt: 1, mints: [TEST_MINT], invoice: fakeInvoice(10, new Uint8Array(32).fill(7)) };
    node["desk"]["payments"].set(request.id, request);
    // The mint takes its time to quote the invoice: nothing about the request is saved until it answers.
    let answer!: (quote: unknown) => void;
    const quote = vi.spyOn(node["desk"]["lightning"].testnet, "quote").mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const paying = node.payRequest({ linkId: chat.id, paymentId: request.id, via: "lightning" });
    await vi.waitFor(() => expect(quote).toHaveBeenCalledOnce());

    const target = { method: "cashu", network: "cashu-test", provider: TEST_MINT, asset: "BTC", unit: "sat", address: request.id, expiresAt: Date.now() + 60_000 } as PaymentTarget;
    await expect(node.preparePayment({ target, amount: 10, feeCap: 2, linkId: chat.id, requestId: request.id })).rejects.toThrow("already has a payment");
    expect(prepare).not.toHaveBeenCalled();
    // A review made before pay-request started is cancelled by it; one written meanwhile (another tab) is not approved.
    const late = savedReview({ linkId: chat.id, requestId: request.id, address: request.id });
    await intentRepository.put({ review: late, prepared: {} });
    await expect(node.approvePayment({ id: late.id })).rejects.toThrow("already has a payment");
    expect(approve).not.toHaveBeenCalled();

    answer({ amount: 11 });
    await expect(paying).rejects.toThrow("does not match the requested amount");
  });

  it("approval waits for the contact to be back and to still take that way of paying; the review stays", async () => {
    const { node } = track(engine());
    const approve = vi.spyOn(node["paymentCoordinator"], "approve");
    const cases: [ReturnType<typeof stubLink> | null, PaymentReview["method"], string][] = [
      [null, "cashu", "Reconnect the data link"],
      [stubLink({ supportsArkPayments: false }), "arkade", "Reconnect the data link"],
      [stubLink({ supportsUsdtPayments: false }), "usdt", "supporting USDT"],
      [stubLink({ supportsBarkPayments: false }), "bark", "supporting Bark"],
      [stubLink({ supportsBitcoinPayments: false }), "bitcoin", "taking on-chain Bitcoin"],
      [stubLink({ allowsPayment: vi.fn(() => false) }), "cashu", "Cashu is off in this chat"],
    ];
    for (const [link, method, error] of cases) {
      const chat = addChat(node, link);
      const review = savedReview({ linkId: chat.id, method } as Partial<PaymentReview>);
      await intentRepository.put({ review, prepared: {} });
      await expect(node.approvePayment({ id: review.id }), method).rejects.toThrow(error);
      expect((await intentRepository.get(review.id))?.review.state).toBe("pending");
    }
    const chat = addChat(node, stubLink());
    const unpaidRequest = savedReview({ linkId: chat.id, requestId: "gone" });
    await intentRepository.put({ review: unpaidRequest, prepared: {} });
    await expect(node.approvePayment({ id: unpaidRequest.id })).rejects.toThrow("no longer awaiting payment");
    // Closed because the contact removed its wallet, which also turned Cashu off in the chat: the request is the reason.
    const closedChat = addChat(node, stubLink({ allowsPayment: vi.fn(() => false) }));
    const closedRequest = savedReview({ linkId: closedChat.id, requestId: "closed-by-removal" });
    await intentRepository.put({ review: closedRequest, prepared: {} });
    await expect(node.approvePayment({ id: closedRequest.id })).rejects.toThrow("no longer awaiting payment");
    expect(approve).not.toHaveBeenCalled();
  });

  it("a review approved while the chat is still reconnecting (after a restart) waits for it, and is not told Cashu is off", async () => {
    const { node } = track(engine());
    const approve = vi.spyOn(node["paymentCoordinator"], "approve").mockRejectedValue(new Error("reached the approval"));
    // The data link is not open yet: the contact's ways of paying are not known until it is.
    const live = { open: false };
    const link = stubLink({ allowsPayment: vi.fn(() => live.open), requirePaymentSupport: vi.fn(async () => { live.open = true; }) });
    const chat = addChat(node, link);
    const review = savedReview({ linkId: chat.id });
    await intentRepository.put({ review, prepared: {} });
    await expect(node.approvePayment({ id: review.id })).rejects.toThrow("reached the approval");
    expect(link.requirePaymentSupport).toHaveBeenCalledBefore(link.allowsPayment);
    expect(approve).toHaveBeenCalledOnce();
  });

  it("a review left pending is cancelled once its request is paid some other way or closed, or once it expired", async () => {
    const { node } = track(engine());
    const request = (id: string, patch: Partial<StoredPayment>): StoredPayment => ({ id, linkId: "chat", kind: "request", direction: "in", amount: 10, unit: "sat", state: "pending", createdAt: 1, ...patch });
    for (const r of [request("paid", { state: "settled" }), request("closed", { state: "failed", closed: true }), request("open", {}), request("elsewhere", { state: "settled", linkId: "another chat" })]) node["desk"]["payments"].set(r.id, r);
    const reviews = { paid: savedReview({ requestId: "paid" }), closed: savedReview({ requestId: "closed" }), open: savedReview({ requestId: "open" }),
      elsewhere: savedReview({ requestId: "elsewhere" }), expired: savedReview({ expiresAt: Date.now() - 1 }), sent: savedReview({ requestId: "paid", state: "submitted" }) };
    for (const review of Object.values(reviews)) await intentRepository.put({ review, prepared: {} });
    const dropped = await node.dropStaleReviews();
    expect(dropped.map((r) => r.id).sort()).toEqual([reviews.paid.id, reviews.closed.id, reviews.expired.id].sort());
    const states = Object.fromEntries(await Promise.all(Object.entries(reviews).map(async ([name, r]) => [name, (await intentRepository.get(r.id))!.review.state])));
    expect(states).toEqual({ paid: "cancelled", closed: "cancelled", open: "pending", elsewhere: "pending", expired: "cancelled", sent: "submitted" });
  });
});

describe("a Cashu payment that never reached its mint, through the engine", () => {
  it("is saved as abandoned before its sats are released, then failed", async () => {
    const { node } = track(engine());
    const submittedAt = Date.now() - CASHU_REQUEST_TIMEOUT_MS - SWAP_SETTLED_MS - 1;
    const review = savedReview({ state: "unknown", submittedAt, createdAt: submittedAt });
    await intentRepository.put({ review, prepared: { mint: TEST_MINT, swap: {} } as unknown as CashuPrepared });
    const wallet = node["wallet"];
    vi.spyOn(wallet, "reviewedCashuSpent").mockResolvedValue(false);
    vi.spyOn(wallet, "recoverReviewedCashu").mockResolvedValue(undefined);
    vi.spyOn(wallet, "reviewedCashuNeverSwapped").mockResolvedValue(true);
    const savedWhenReleased: (boolean | undefined)[] = [];
    const release = vi.spyOn(wallet, "releaseReviewedCashu").mockImplementation(async () => {
      savedWhenReleased.push(((await intentRepository.get(review.id))!.prepared as CashuPrepared).abandoned);
    });
    expect(await node.reconcilePayment({ id: review.id })).toMatchObject({ state: "failed", error: NEVER_REACHED_MINT });
    expect(release).toHaveBeenCalledOnce();
    expect(savedWhenReleased).toEqual([true]);
    expect((await intentRepository.get(review.id))!.review.state).toBe("failed");
  });
});

describe("a reviewed Cashu payment taken back, through the engine", () => {
  // The mint reads ecash this wallet took back as spent, which a review takes for the contact being paid: the review
  // read "settled" beside a bubble saying "Taken back", and its request could not be reviewed again.
  it.each(["submitted", "settled"] as const)("ends its %s review as failed, with the sats back", async (state) => {
    const { node } = track(engine());
    const review = savedReview({ state, requestId: "request-1" });
    await intentRepository.put({ review, prepared: { mint: TEST_MINT, swap: {}, token: "cashuBtoken" } as unknown as CashuPrepared });
    const sent: StoredPayment = { id: review.id, linkId: "chat", kind: "payment", direction: "out", amount: 10, unit: "sat", state: "pending", createdAt: 1, token: "cashuBtoken", mint: TEST_MINT, requestId: "request-1", target: review };
    node["desk"]["payments"].set(sent.id, sent);
    const redeem = vi.spyOn(node["wallet"], "receiveToken").mockResolvedValue({ amount: 9, mint: TEST_MINT, fee: 0 });
    await node.reclaimPayment({ paymentId: sent.id });
    expect(redeem).toHaveBeenCalledWith("cashuBtoken", "reclaimed", undefined, { payment: expect.any(Function) });
    expect(node["desk"].payment(sent.id)).toMatchObject({ state: "reclaimed" });
    expect((await intentRepository.get(review.id))?.review).toMatchObject({ state: "failed", error: "This payment was taken back. The sats are in your wallet." });
    // Nothing reads it paid afterwards, whatever the mint says of the ecash.
    vi.spyOn(node["wallet"], "reviewedCashuSpent").mockResolvedValue(true);
    expect(await node.reconcilePayment({ id: review.id })).toMatchObject({ state: "failed" });
  });

  it("ends the review the same way when the redeem that took it back finished after its call was over", async () => {
    const { node } = track(engine());
    const review = savedReview({ state: "submitted", requestId: "request-1" });
    await intentRepository.put({ review, prepared: { mint: TEST_MINT, swap: {}, token: "cashuBtoken" } as unknown as CashuPrepared });
    const sent: StoredPayment = { id: review.id, linkId: "chat", kind: "payment", direction: "out", amount: 10, unit: "sat", state: "pending", createdAt: 1, token: "cashuBtoken", mint: TEST_MINT, requestId: "request-1", target: review };
    node["desk"]["payments"].set(sent.id, sent);
    // As the wallet says it, once the mint has answered for a swap it had written down (`CashuWallet.pollSwaps`).
    node["wallet"]["events"].onSwapSettled!({ id: "swap-1", mint: TEST_MINT, kind: "receive", swap: {}, createdAt: 1, payment: { ...sent, state: "reclaimed", token: undefined } }, true);
    await vi.waitFor(async () => expect((await intentRepository.get(review.id))?.review).toMatchObject({ state: "failed", error: "This payment was taken back. The sats are in your wallet." }));
    expect(node["desk"].payment(sent.id)).toMatchObject({ state: "reclaimed" });
  });

  it("leaves the review alone when the contact had taken the ecash first", async () => {
    const { node } = track(engine());
    const review = savedReview({ state: "submitted" });
    await intentRepository.put({ review, prepared: { mint: TEST_MINT, swap: {}, token: "cashuBtoken" } as unknown as CashuPrepared });
    const sent: StoredPayment = { id: review.id, linkId: "chat", kind: "payment", direction: "out", amount: 10, unit: "sat", state: "pending", createdAt: 1, token: "cashuBtoken", mint: TEST_MINT, target: review };
    node["desk"]["payments"].set(sent.id, sent);
    vi.spyOn(node["wallet"], "receiveToken").mockRejectedValue(new Error("Token already spent"));
    await node.reclaimPayment({ paymentId: sent.id });
    expect(node["desk"].payment(sent.id)).toMatchObject({ state: "settled" });
    expect((await intentRepository.get(review.id))?.review.state).toBe("submitted");
  });
});

describe("a pasted token redeemed through the engine", () => {
  // agents#2255: the UI and the CLI's JSON had only what arrived, never what the mint kept to take the token in.
  it("answers what arrived and what the mint kept as its fee", async () => {
    const { node } = track(engine());
    const redeem = vi.spyOn(node["wallet"], "receiveToken").mockResolvedValue({ amount: 1, mint: TEST_MINT, fee: 2 });
    expect(await node.walletReceiveToken({ token: " cashuBtoken \n" })).toEqual({ amount: 1, fee: 2 });
    expect(redeem).toHaveBeenCalledWith("cashuBtoken");
  });
});

describe("sending, requesting and asking", () => {
  it("ecash is never held for an away contact; with the contact there it goes to the desk", async () => {
    const { node } = track(engine());
    const chat = addChat(node, stubLink({ isDataLinkOpen: false }));
    const canHold = vi.spyOn(node["hold"], "canHold").mockReturnValue(true);
    const send = vi.spyOn(node["desk"], "send").mockResolvedValue({ paymentId: "p" });
    await expect(node.sendPayment({ linkId: chat.id, amount: 5, timestamp: 1 })).rejects.toThrow("not held for an away contact");
    expect(send).not.toHaveBeenCalled();
    canHold.mockReturnValue(false);
    await expect(node.sendPayment({ linkId: chat.id, amount: 5, timestamp: 1 })).resolves.toEqual({ paymentId: "p" });
  });

  it("a request passes only what the person chose: a page cannot slip in the id of an ask", async () => {
    const { node } = track(engine());
    const request = vi.spyOn(node["desk"], "request").mockResolvedValue({ paymentId: "r" });
    await node.requestPayment({ linkId: "chat", amount: 5, memo: "m", timestamp: 1, method: "bark", ask: "forged-ask" } as never);
    expect(request).toHaveBeenCalledWith({ linkId: "chat", amount: 5, memo: "m", timestamp: 1, method: "bark", network: "mainnet" });
    await node.requestPayment({ linkId: "chat", amount: 5, timestamp: 2, method: "bark", network: "testnet" });
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ timestamp: 2, network: "testnet" }));
  });

  it("only Ark, Bark, Spark, USDT, on-chain Bitcoin and Fedimint are paid by asking, and only a contact taking them is asked", async () => {
    const { node } = track(engine());
    const link = stubLink({ supportsBarkPayments: false, supportsSparkPayments: false });
    const chat = addChat(node, link);
    await expect(node.askToPay({ linkId: chat.id, amount: 5, method: "cashu" as never, timestamp: 1 })).rejects.toThrow("Only Ark, Bark, Spark, USDT, on-chain Bitcoin and Fedimint");
    await expect(node.askToPay({ linkId: chat.id, amount: 5, method: "bark", timestamp: 1 })).rejects.toThrow("does not accept Bark");
    await expect(node.askToPay({ linkId: chat.id, amount: 5, method: "spark", timestamp: 1 })).rejects.toThrow("does not accept Spark");
    expect(await node.askToPay({ linkId: chat.id, amount: 5, method: "arkade", timestamp: 1 })).toHaveProperty("askId");
    expect(link.sendPaymentAsk).toHaveBeenCalledOnce();
  });

  it("paying or reclaiming what is not there is refused", async () => {
    const { node } = track(engine());
    const chat = addChat(node, stubLink());
    await expect(node.payRequest({ linkId: chat.id, paymentId: "nope" })).rejects.toThrow("Unknown payment request");
    await expect(node.reclaimPayment({ paymentId: "nope" })).rejects.toThrow("Nothing to reclaim");
  });

  it("the ecash of a sent payment never reaches the state the pages see", async () => {
    const { node } = track(engine());
    node["desk"]["payments"].set("sent", { id: "sent", linkId: "chat", kind: "payment", direction: "out", amount: 5, unit: "sat", state: "pending", createdAt: 1, token: "cashuBsecret-bearer-token" });
    expect(node.getState().payments.sent).toMatchObject({ amount: 5 });
    expect(JSON.stringify(node.getState())).not.toContain("cashuBsecret-bearer-token");
  });

  it("a state that changed no payment carries the copy already made, and a payment that changed makes a new one", async () => {
    const { node } = track(engine());
    const sent = (id: string): StoredPayment => ({ id, linkId: "chat", kind: "payment", direction: "out", amount: 5, unit: "sat", state: "pending", createdAt: 1, token: `cashuB${id}` });
    for (let i = 0; i < 500; i++) node["desk"]["payments"].set(`p${i}`, sent(`p${i}`));
    // Each copy of a record reads its `amount` once: the copies made are counted there.
    let copies = 0;
    const counted = sent("counted");
    Object.defineProperty(counted, "amount", { enumerable: true, get: () => { copies += 1; return 5; } });
    node["desk"]["payments"].set(counted.id, counted);

    const first = node.getState().payments;
    expect(Object.keys(first)).toHaveLength(501);
    expect(copies).toBe(1);
    // Typing, a file's progress, a contact coming online: states that are not about payments.
    for (let i = 0; i < 20; i++) expect(node.getState().payments).toBe(first);
    expect(copies).toBe(1);

    // A change is seen by the next state, and the copy a page already holds is left as it was.
    node["desk"]["payments"].set("p0", { ...sent("p0"), state: "settled" });
    const second = node.getState().payments;
    expect(second).not.toBe(first);
    expect(second.p0.state).toBe("settled");
    expect(first.p0.state).toBe("pending");
    node["desk"]["payments"].delete("p1");
    expect(node.getState().payments).not.toHaveProperty("p1");
    expect(second).toHaveProperty("p1");
    expect(JSON.stringify(node.getState().payments)).not.toContain("cashuB");
  });

  it("a refused reviewed payment is marked failed with the sats back, only while it was still in flight", async () => {
    const { node } = track(engine());
    const submitted = savedReview({ state: "submitted" }), settled = savedReview({ state: "settled" });
    for (const review of [submitted, settled]) await intentRepository.put({ review, prepared: {} });
    const host = node["desk"]["host"] as { onReviewedPaymentRefused(id: string, reason: string, back?: { amount: number; fee: number }): Promise<void> };
    await host.onReviewedPaymentRefused(submitted.id, "unknown mint");
    await host.onReviewedPaymentRefused(settled.id, "unknown mint");
    expect((await intentRepository.get(submitted.id))?.review).toMatchObject({ state: "failed", error: "Refused: unknown mint. The sats came back." });
    expect((await intentRepository.get(settled.id))?.review.state).toBe("settled");
  });

  it("a refused reviewed payment says exactly what came back, and what the mint kept for taking it back", async () => {
    const { node } = track(engine());
    const lessFee = savedReview({ state: "submitted" }), whole = savedReview({ state: "submitted" });
    for (const review of [lessFee, whole]) await intentRepository.put({ review, prepared: {} });
    const host = node["desk"]["host"] as { onReviewedPaymentRefused(id: string, reason: string, back?: { amount: number; fee: number }): Promise<void> };
    await host.onReviewedPaymentRefused(lessFee.id, "Already paid by another member of the group", { amount: 98, fee: 2 });
    await host.onReviewedPaymentRefused(whole.id, "Already paid by another member of the group", { amount: 100, fee: 0 });
    expect((await intentRepository.get(lessFee.id))?.review).toMatchObject({
      state: "failed", error: "Refused: Already paid by another member of the group. 98 sats came back; the mint kept 2 as its fee.", returned: { amount: 98, fee: 2 },
    });
    expect((await intentRepository.get(whole.id))?.review).toMatchObject({ state: "failed", error: "Refused: Already paid by another member of the group. All 100 sats came back.", returned: { amount: 100, fee: 0 } });
  });
});

describe("the Cashu wallet and Lightning", () => {
  it("adds a mint once, first when asked to, and keeps the list in the saved settings", async () => {
    const { node } = track(engine());
    vi.spyOn(node["wallet"], "checkMint").mockImplementation(async (url: string) => ({ url: url.replace(/\/$/, ""), name: url }));
    await node.walletAddMint({ url: "https://a.example/" });
    await node.walletAddMint({ url: "https://b.example" });
    await node.walletAddMint({ url: "https://a.example" });
    expect(node["settings"].mints).toEqual(["https://a.example", "https://b.example"]);
    await node.walletAddMint({ url: "https://b.example", primary: true });
    expect((await db.getSettings()).mints).toEqual(["https://b.example", "https://a.example"]);
    await node.walletSetPrimaryMint({ url: "https://unknown.example" });
    expect(node["settings"].mints).toEqual(["https://b.example", "https://a.example"]);
    await node.walletSetPrimaryMint({ url: "https://a.example" });
    expect(node["settings"].mints).toEqual(["https://a.example", "https://b.example"]);
  });

  it("refuses a mint of the other network from a network's Cashu wallet: a test mint before contacting it, another once it answered as a mint", async () => {
    const { node } = track(engine());
    const check = vi.spyOn(node["wallet"], "checkMint").mockImplementation(async (url: string) => ({ url: url.replace(/\/$/, ""), name: url }));
    await expect(node.walletAddMint({ url: `${TEST_MINT}/`, network: "mainnet" })).rejects.toThrow("add it to a Testnet Cashu wallet");
    expect(check).not.toHaveBeenCalled();
    await expect(node.walletAddMint({ url: "https://a.example", network: "testnet" })).rejects.toThrow("add it to a Mainnet Cashu wallet");
    expect(check).toHaveBeenCalledWith("https://a.example");
    expect(node["settings"].mints).not.toContain(TEST_MINT);
    expect(node["settings"].mints).not.toContain("https://a.example");
    await node.walletAddMint({ url: TEST_MINT, network: "testnet" });
    await node.walletAddMint({ url: "https://a.example", network: "mainnet" });
    expect(node["settings"].mints).toEqual(expect.arrayContaining([TEST_MINT, "https://a.example"]));
  });

  it("names an address from Testnet that does not answer as unreachable, not as a mint of real sats", async () => {
    const { node } = track(engine());
    vi.spyOn(node["wallet"], "wallet" as never).mockRejectedValue(new TypeError("Failed to fetch") as never);
    const before = [...node["settings"].mints];
    await expect(node.walletAddMint({ url: "https://mint.unreachable.invalid", network: "testnet" })).rejects.toThrow(/mint\.unreachable\.invalid/);
    await expect(node.walletAddMint({ url: "https://mint.unreachable.invalid", network: "testnet" })).rejects.not.toThrow("real sats");
    expect(node["settings"].mints).toEqual(before);
  });

  it("never removes a mint that still holds sats", async () => {
    const { node } = track(engine());
    node["settings"].mints = ["https://a.example", "https://b.example"];
    const balance = vi.spyOn(node["wallet"], "balanceAt").mockResolvedValue(21);
    await expect(node.walletRemoveMint({ url: "https://a.example" })).rejects.toThrow("Move your sats out");
    expect(node["settings"].mints).toHaveLength(2);
    balance.mockResolvedValue(0);
    await node.walletRemoveMint({ url: "https://a.example" });
    expect((await db.getSettings()).mints).toEqual(["https://b.example"]);
  });

  it("never removes a network's last mint: that is removing its Cashu wallet", async () => {
    const { node } = track(engine());
    node["settings"].mints = ["https://a.example", TEST_MINT];
    vi.spyOn(node["wallet"], "balanceAt").mockResolvedValue(0);
    await expect(node.walletRemoveMint({ url: TEST_MINT })).rejects.toThrow("This is the last mint of your Testnet Cashu wallet: remove the wallet to remove it");
    await expect(node.walletRemoveMint({ url: "https://a.example", acceptLoss: true })).rejects.toThrow("last mint of your Mainnet Cashu wallet");
    expect(node["settings"].mints).toEqual(["https://a.example", TEST_MINT]);
  });

  it("a mint that still waits for money is removed only once the person accepts it, and the wallet view says what it waits for", async () => {
    const { node, view } = track(engine());
    view.mockImplementation(async () => ({ mints: ["https://a.example", "https://b.example"].map((url) => ({ url, name: url, balance: 0, info: null })), balance: 0, history: [], feesPaid: 0 }));
    node["settings"].mints = ["https://a.example", "https://b.example"];
    vi.spyOn(node["wallet"], "balanceAt").mockResolvedValue(0);
    const check = vi.spyOn(node["wallet"], "checkQuotes").mockResolvedValue(undefined as never);
    const open = { quote: "q1", mint: "https://a.example", amount: 2_500, invoice: fakeInvoice(2_500, new Uint8Array(32).fill(7)), createdAt: Date.now(), expiresAt: Date.now() + 3_600_000 };
    vi.spyOn(node["wallet"], "quotes").mockResolvedValue([open] as never);
    await node["refreshWallet"]();
    expect(node.getState().wallet.networks?.mainnet.mints.find((m) => m.url === "https://a.example")?.awaiting).toEqual([{ type: "cashu", kind: "invoice", amount: 2_500 }]);
    expect(node.getState().wallet.networks?.mainnet.mints.find((m) => m.url === "https://b.example")).not.toHaveProperty("awaiting");

    await expect(node.walletRemoveMint({ url: "https://a.example" })).rejects.toThrow("This mint still waits for money: an invoice for 2,500 sats, not paid yet. Confirm");
    // What was already paid to it was asked for first.
    expect(check).toHaveBeenCalledWith(["https://a.example"]);
    expect(node["settings"].mints).toHaveLength(2);
    await node.walletRemoveMint({ url: "https://a.example", acceptLoss: true });
    expect((await db.getSettings()).mints).toEqual(["https://b.example"]);
  });

  it("a mint whose invoice was paid meanwhile is not removed, even once the person agreed: the sats are claimed first", async () => {
    const { node } = track(engine());
    node["settings"].mints = ["https://a.example", "https://b.example"];
    const open = { quote: "q1", mint: "https://a.example", amount: 2_500, invoice: fakeInvoice(2_500, new Uint8Array(32).fill(8)), createdAt: Date.now(), expiresAt: Date.now() + 3_600_000 };
    vi.spyOn(node["wallet"], "quotes").mockResolvedValue([open] as never);
    const balance = vi.spyOn(node["wallet"], "balanceAt").mockResolvedValue(0);
    // Asking the mint claims the paid invoice: the mint holds its sats now.
    vi.spyOn(node["wallet"], "checkQuotes").mockImplementation(async () => { balance.mockResolvedValue(2_500); });
    await expect(node.walletRemoveMint({ url: "https://a.example", acceptLoss: true })).rejects.toThrow("Move your sats out");
    expect(node["settings"].mints).toHaveLength(2);
  });

  it("an invoice made on Receive is at once among what the wallet waits for, so removing the wallet lists it", async () => {
    const { node } = track(engine());
    node["settings"].mints = [TEST_MINT];
    await node["refreshWallet"]();
    expect(node["walletView"].networks?.testnet.awaiting).toEqual([]);
    const quotes: unknown[] = [];
    const invoice = fakeInvoice(30, new Uint8Array(32).fill(5));
    vi.spyOn(node["wallet"], "quotes").mockImplementation(async () => quotes as never);
    vi.spyOn(node["wallet"], "receiveLightning").mockImplementation(async () => {
      const quote = { quote: "q30", mint: TEST_MINT, amount: 30, invoice, createdAt: Date.now(), expiresAt: Date.now() + 3_600_000 };
      quotes.push(quote);
      return quote as never;
    });
    await node.walletReceiveLightning({ amount: 30, via: "cashu", network: "testnet" });
    await vi.waitFor(() => expect(node["walletView"].networks?.testnet.awaiting).toEqual([{ type: "cashu", kind: "invoice", amount: 30 }]));
  });

  it("the Cashu card goes to the mints; everything else to the Lightning source of its network", async () => {
    const { node, lightning } = track(engine());
    await node.lightningSetSource({ providerId: "fake-lightning", values: { token: "t" }, network: "testnet" });
    const invoice = fakeInvoice(9, new Uint8Array(32).fill(3));
    vi.spyOn(node["wallet"], "receiveLightning").mockResolvedValue({ quote: "q", mint: TEST_MINT, amount: 9, invoice, createdAt: 0, expiresAt: 5 } as never);
    const cashuQuote = vi.spyOn(node["wallet"], "quoteInvoice").mockResolvedValue({ quote: "melt", mint: TEST_MINT, amount: 9, feeReserve: 1 });
    const cashuPay = vi.spyOn(node["wallet"], "payQuote").mockResolvedValue(true);

    expect(await node.walletReceiveLightning({ amount: 9, via: "cashu", network: "testnet" })).toEqual({ quote: "q", invoice, expiresAt: 5, source: CASHU_MINT_SOURCE });
    expect(lightning.invoices.size).toBe(0);
    expect(await node.walletReceiveLightning({ amount: 9, network: "testnet" })).toMatchObject({ source: "fake-lightning" });
    expect(lightning.invoices.size).toBe(1);

    expect(await node.walletQuoteInvoice({ invoice, via: "cashu", network: "testnet" })).toMatchObject({ quote: "melt" });
    expect(await node.walletPayQuote({ quote: "melt", mint: TEST_MINT, network: "testnet" })).toEqual({ paid: true });
    expect(cashuQuote).toHaveBeenCalledOnce();
    expect(cashuPay).toHaveBeenCalledWith("melt", TEST_MINT, undefined);
    expect(lightning.paid).toEqual([]);

    await node.lightningRefresh({ network: "testnet" });
    await node.lightningClearSource({ network: "testnet" });
    expect(node.getState().wallet.networks?.testnet.lightning).toMatchObject({ providerId: CASHU_MINT_SOURCE });
  });

  it("an invoice paid from its card in a chat: on Testnet the chat is told it was paid, on Mainnet nothing more is said", async () => {
    const { node } = track(engine());
    const said = vi.spyOn(node["desk"], "sayInvoicePaid").mockImplementation(() => {});
    const cashuPay = vi.spyOn(node["wallet"], "payQuote").mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true);
    const invoice = fakeInvoice(25, new Uint8Array(32).fill(9));
    await node.walletPayQuote({ quote: "melt", mint: TEST_MINT, linkId: "l1", invoice });
    expect(said).toHaveBeenCalledExactlyOnceWith("l1", invoice, { pending: false });
    // Still pending at the mint: not paid yet, said once it settles.
    await node.walletPayQuote({ quote: "melt", mint: TEST_MINT, linkId: "l1", invoice });
    expect(said).toHaveBeenLastCalledWith("l1", invoice, { pending: true });
    await node.walletPayQuote({ quote: "melt", mint: "https://mint.minibits.cash/Bitcoin", confirmedReal: true, linkId: "l1", invoice });
    await node.walletPayQuote({ quote: "melt", mint: TEST_MINT });
    expect(cashuPay).toHaveBeenCalledTimes(4);
    expect(said).toHaveBeenCalledTimes(2);
  });

  it("keeps each network's history apart, counts test sats waiting while the page shows Mainnet, and chimes once per new receipt", async () => {
    const { node, view, events } = track(engine());
    node["settings"].mints = ["https://real.example", TEST_MINT];
    const tx = (id: string, mint: string, kind = "ecash-in") => ({ id, mint, kind, amount: 10, fee: 1, timestamp: Date.now() + 1_000 });
    const history = [tx("old", "https://real.example"), tx("test", TEST_MINT)];
    view.mockImplementation(async (network) => ({ mints: [], balance: network === "testnet" ? 50 : 1_000, history: [...history], feesPaid: 0 }) as never);
    await node["refreshWallet"]();
    expect(node.getState().wallet).toMatchObject({ feesPaid: 1, balance: 1_000 });
    expect(node.getState().wallet.history.map((t) => t.id)).toEqual(["old"]);
    expect(node.getState().wallet.networks?.testnet).toMatchObject({ balance: 50, feesPaid: 1 });
    expect(node.getState().wallet.networks?.testnet.history.map((t) => t.id)).toEqual(["test"]);
    expect(events.onAttention, "what was there before is not news").not.toHaveBeenCalled();

    // News from either network chimes: a test payment arriving is news too.
    history.push(tx("new", "https://real.example", "lightning-in"), tx("paid", "https://real.example", "lightning-out"), tx("test-in", TEST_MINT));
    await node["refreshWallet"]();
    await node["refreshWallet"]();
    expect(events.onAttention.mock.calls.map(([e]) => e.type).sort()).toEqual(["coin", "coin", "confirmed"]);
  });

  it("chimes for a Mainnet receipt when each network's view holds only its own history", async () => {
    const { node, view, events } = track(engine());
    node["settings"].mints = ["https://real.example", TEST_MINT];
    const tx = (id: string, mint: string) => ({ id, mint, kind: "ecash-in", amount: 10, fee: 0, timestamp: Date.now() + 1_000 });
    const history = [tx("old", "https://real.example")];
    view.mockImplementation(async (network) => ({ mints: [], balance: 0, history: history.filter((t) => (t.mint === TEST_MINT) === (network === "testnet")), feesPaid: 0 }) as never);
    await node["refreshWallet"]();
    history.push(tx("new", "https://real.example"), tx("test-in", TEST_MINT));
    await node["refreshWallet"]();
    expect(events.onAttention.mock.calls.map(([e]) => e.type)).toEqual(["coin", "coin"]);
  });

  it("plays the test-coins cue for Get test coins only, never for a contact's ecash whose memo reads like it", async () => {
    const { node, view, events } = track(engine());
    node["settings"].mints = [TEST_MINT];
    const history: WalletTx[] = [];
    view.mockImplementation(async (network) => ({ mints: [], balance: 0, history: network === "testnet" ? [...history] : [], feesPaid: 0 }) as never);
    await node["refreshWallet"]();
    const at = Date.now() + 1_000;
    history.push(
      { id: "faucet", mint: TEST_MINT, kind: "lightning-in", amount: 10_000, fee: 0, timestamp: at, note: "Test coins from the test mint" },
      { id: "contact", mint: TEST_MINT, kind: "ecash-in", amount: 21, fee: 0, timestamp: at, note: "Test coins from the test mint" },
    );
    await node["refreshWallet"]();
    expect(events.onAttention.mock.calls.map(([e]) => [e.id, e.cue])).toEqual([["coin:faucet", "testcoins"], ["coin:contact", undefined]]);
  });

  it("a wallet backup that does not restore connects nothing; one that does, connects", async () => {
    const { node } = track(engine());
    for (const [kind, restore] of [["ark", node.arkRestoreBackup], ["bark", node.barkRestoreBackup], ["usdt", node.usdtRestoreBackup]] as const) {
      const wallet = node[`${kind}Wallets` as "arkWallets"].mainnet;
      const restored = vi.spyOn(wallet, "restoreBackup").mockRejectedValueOnce(new Error("Wrong password")).mockResolvedValueOnce(undefined as never);
      const ready = vi.spyOn(wallet, "ensureReady").mockResolvedValue(undefined as never);
      await expect(restore.call(node, { text: "backup", password: "bad" }), kind).rejects.toThrow("Wrong password");
      expect(ready).not.toHaveBeenCalled();
      await restore.call(node, { text: "backup", password: "good" });
      expect(restored).toHaveBeenLastCalledWith("backup", "good");
      expect(ready).toHaveBeenCalledOnce();
    }
  });

  it("the exported ecash is handed to the caller only, never put in the state", async () => {
    const { node } = track(engine());
    vi.spyOn(node["wallet"], "exportTokens").mockResolvedValue([{ mint: TEST_MINT, token: "cashuBexported-secret", amount: 3 }]);
    expect(await node.walletExport()).toEqual([{ mint: TEST_MINT, token: "cashuBexported-secret", amount: 3 }]);
    await node["refreshWallet"]();
    expect(JSON.stringify(node.getState())).not.toContain("cashuBexported-secret");
  });
});

describe("real money goes out only once confirmed as such, whatever screen asked", () => {
  const REAL = "https://mint.minibits.cash/Bitcoin";
  const usdtTarget = (): PaymentTarget => ({ method: "usdt", network: "sepolia", provider: "https://ethereum-sepolia-rpc.publicnode.com", asset: "TEST-USDT", unit: "token-base", chainId: 11155111,
    token: "0x" + "1".repeat(40), decimals: 6, address: "0x" + "2".repeat(40), issuedAt: Date.now() - 1_000, expiresAt: Date.now() + 60_000 });

  it("approvePayment: a Mainnet review without confirmedReal is refused before the coordinator, and stays pending; Testnet needs nothing", async () => {
    const { node } = track(engine());
    const approve = vi.spyOn(node["paymentCoordinator"], "approve").mockRejectedValue(new Error("reached the coordinator"));
    const chat = addChat(node, stubLink());
    for (const review of [savedReview({ linkId: chat.id, network: "bitcoin", provider: REAL }), savedReview({ linkId: chat.id, method: "bitcoin", network: "bitcoin", provider: ONCHAIN_PROVIDER })]) {
      await intentRepository.put({ review, prepared: {} });
      await expect(node.approvePayment({ id: review.id }), review.method).rejects.toThrow(REAL_MONEY_UNCONFIRMED);
      expect((await intentRepository.get(review.id))?.review.state).toBe("pending");
      expect(approve).not.toHaveBeenCalled();
      await expect(node.approvePayment({ id: review.id, confirmedReal: true })).rejects.toThrow("reached the coordinator");
      approve.mockClear();
    }
    const test = savedReview({ linkId: chat.id });
    await intentRepository.put({ review: test, prepared: {} });
    await expect(node.approvePayment({ id: test.id })).rejects.toThrow("reached the coordinator");
  });

  it("walletPayQuote: a Mainnet mint's quote, or a Mainnet Lightning source's, is not paid without confirmedReal", async () => {
    const { node } = track(engine());
    const cashuPay = vi.spyOn(node["wallet"], "payQuote").mockResolvedValue(true);
    await expect(node.walletPayQuote({ quote: "melt", mint: REAL })).rejects.toThrow(REAL_MONEY_UNCONFIRMED);
    expect(cashuPay).not.toHaveBeenCalled();
    expect(await node.walletPayQuote({ quote: "melt", mint: REAL, confirmedReal: true })).toEqual({ paid: true });
    expect(await node.walletPayQuote({ quote: "melt", mint: TEST_MINT })).toEqual({ paid: true });
    expect(cashuPay).toHaveBeenCalledTimes(2);

    // A quote the Mainnet Lightning source made: its network decides, not the mint named with it.
    const pay = vi.fn(async () => true);
    vi.spyOn(node["lightnings"].mainnet, "withQuote").mockImplementation((quote) => (quote === "ln-quote" ? { pay } as never : undefined));
    await expect(node.walletPayQuote({ quote: "ln-quote", mint: TEST_MINT })).rejects.toThrow(REAL_MONEY_UNCONFIRMED);
    expect(pay).not.toHaveBeenCalled();
    expect(await node.walletPayQuote({ quote: "ln-quote", mint: TEST_MINT, confirmedReal: true })).toEqual({ paid: true });
  });

  it("sendPayment: Mainnet ecash without confirmedReal is refused before any ecash is made", async () => {
    const { node } = track(engine());
    const chat = addChat(node, stubLink());
    const createToken = vi.spyOn(node["wallet"], "createToken").mockRejectedValue(new Error("reached the wallet"));
    for (const network of [undefined, "mainnet"] as const) await expect(node.sendPayment({ linkId: chat.id, amount: 5, timestamp: 1, network })).rejects.toThrow(REAL_MONEY_UNCONFIRMED);
    expect(createToken).not.toHaveBeenCalled();
    await expect(node.sendPayment({ linkId: chat.id, amount: 5, timestamp: 1, confirmedReal: true })).rejects.toThrow("reached the wallet");
    await expect(node.sendPayment({ linkId: chat.id, amount: 5, timestamp: 2, network: "testnet" })).rejects.toThrow("reached the wallet");
  });

  it("preparePayment: a way this chat has off on that network (Testnet USDT) prepares nothing", async () => {
    const { node } = track(engine());
    const prepare = vi.spyOn(node["paymentCoordinator"], "prepare");
    const chat = addChat(node, stubLink(), { paymentNetworks: { usdt: ["mainnet"] } });
    await expect(node.preparePayment({ target: usdtTarget(), amount: 1_000, feeCap: 10 ** 15, payee: chat.peerPubKeyZ32, linkId: chat.id })).rejects.toThrow("Testnet USDT is off in this chat");
    expect(prepare).not.toHaveBeenCalled();
  });
});
