// covers: payments.cashu.request, payments.chat.reconcile, groups.payments.group-request
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createBlindSignature, createNewMintKeys, getDecodedToken, getEncodedToken, hashToCurve, pointFromHex, serializeMintKeys, type Proof } from "@cashu/cashu-ts";
import { ENDPOINT } from "@ghostly/core";
import { fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";

/**
 * A Cashu request the payee closes (removing the wallet it was paid to does) while the payer's ecash for it is on its
 * way, and that ecash then redeemed anyway: after the mint answers the payee's redeem late, or at the payer's replay
 * once the chat is back. The payer's copy reads Paid, so the payee's does too, and both stay so: its replays say paid,
 * not closed. Three real engines (payee P, payers A and B), each a CashuWallet + PaymentDesk on its own IndexedDB,
 * wired by in-memory links, over an in-process Testnet mint with real BDHKE keys.
 */
const MINT = "https://testnut.cashu.space";
const json = { "content-type": "application/json" };
const answer = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: json });
const refuse = (code: number, detail: string) => new Response(JSON.stringify({ code, detail }), { status: 400, headers: json });
interface Output { id: string; amount: number; B_: string }

const made = createNewMintKeys(8, undefined, { versionByte: 0 });
const keyset = { id: made.keysetId, keys: serializeMintKeys(made.pubKeys), secret: made.privKeys };
const mint = { spent: new Set<string>(), signed: new Map<string, { id: string; amount: number; C_: string }>(), quotes: new Map<string, { amount: number; state: string }>(), lossy: false };
const Y = (secret: string) => hashToCurve(new TextEncoder().encode(secret)).toHex(true);
const sumOf = (items: { amount: unknown }[]) => items.reduce((s, i) => s + Number(i.amount), 0);
function sign(outputs: Output[]) {
  return outputs.map((o) => {
    const { C_ } = createBlindSignature(pointFromHex(o.B_), keyset.secret[String(o.amount)], o.id);
    const s = { id: o.id, amount: Number(o.amount), C_: C_.toHex(true) };
    mint.signed.set(o.B_, s);
    return s;
  });
}
function respond(path: string, body: Record<string, unknown>): Response {
  if (path === "/v1/info") {
    const bolt11 = { methods: [{ method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 }], disabled: false };
    return answer({ name: "Fake", version: "cdk-mintd/0.17.7", nuts: { 4: bolt11, 5: bolt11, 7: { supported: true }, 9: { supported: true } } });
  }
  if (path === "/v1/keysets") return answer({ keysets: [{ id: keyset.id, unit: "sat", active: true, input_fee_ppk: 0 }] });
  if (path === "/v1/keys" || path === `/v1/keys/${keyset.id}`) return answer({ keysets: [{ id: keyset.id, unit: "sat", keys: keyset.keys }] });
  if (path.startsWith("/v1/mint/quote/bolt11/")) {
    const id = path.slice("/v1/mint/quote/bolt11/".length); const q = mint.quotes.get(id)!;
    return answer({ quote: id, request: fakeInvoice(q.amount, new Uint8Array(32).fill(1)), amount: q.amount, unit: "sat", state: q.state, expiry: null });
  }
  if (path === "/v1/mint/bolt11") {
    const q = mint.quotes.get(String(body.quote))!;
    if (q.state !== "PAID") return refuse(20002, "Quote not paid");
    q.state = "ISSUED";
    return answer({ signatures: sign(body.outputs as Output[]) });
  }
  if (path === "/v1/swap") {
    const inputs = body.inputs as Proof[];
    if (inputs.some((p) => mint.spent.has(Y(p.secret)))) return refuse(11001, "Token already spent");
    if (sumOf(inputs) !== sumOf(body.outputs as Output[])) return refuse(11002, "Transaction is not balanced");
    for (const p of inputs) mint.spent.add(Y(p.secret));
    return answer({ signatures: sign(body.outputs as Output[]) });
  }
  if (path === "/v1/checkstate") return answer({ states: (body.Ys as string[]).map((y) => ({ Y: y, state: mint.spent.has(y) ? "SPENT" : "UNSPENT", witness: null })) });
  if (path === "/v1/restore") {
    const found = (body.outputs as Output[]).filter((o) => mint.signed.has(o.B_));
    return answer({ outputs: found, signatures: found.map((o) => mint.signed.get(o.B_)!) });
  }
  return new Response("not found", { status: 404 });
}
vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== new URL(MINT).origin) throw new TypeError("Failed to fetch");
  const res = respond(url.pathname, init?.body ? JSON.parse(String(init.body)) : {});
  // The mint acted, and its answer was lost on the way back: the wallet cannot learn what became of the redeem yet.
  if (mint.lossy && (url.pathname === "/v1/swap" || url.pathname === "/v1/restore" || url.pathname === "/v1/checkstate")) throw new TypeError("Failed to fetch");
  return res;
}));

type Gen = { idb: typeof import("../src/shared/idb"); W: typeof import("../src/engine/wallet"); P: typeof import("../src/engine/payments") };
async function generation(name: string): Promise<Gen> {
  vi.resetModules();
  const idb = await import("../src/shared/idb");
  idb.setDatabaseName(name);
  return { idb, W: await import("../src/engine/wallet"), P: await import("../src/engine/payments") };
}
type Name = "P" | "A" | "B";
/** (side:link) -> [peer, peer's link]. P: 1:1 toA, group edges gA/gB of g1. A, B: 1:1 toP, group edge gP. */
const ROUTES: Record<string, [Name, string]> = { "P:toA": ["A", "toP"], "P:gA": ["A", "gP"], "P:gB": ["B", "gP"], "A:toP": ["P", "toA"], "A:gP": ["P", "gA"], "B:gP": ["P", "gB"] };
const pair = (side: Name, linkId: string) => [`${side}:${linkId}`, ROUTES[`${side}:${linkId}`].join(":")].sort().join("|");
/** A frame on the wire, as the other side's desk reads it. */
type Wire = { id: string; ok?: boolean; closed?: boolean } & Record<string, unknown>;
interface Frame { to: Name; linkId: string; kind: "req" | "pay" | "res"; frame: Wire }
interface Side { gen: Gen; wallet: InstanceType<Gen["W"]["CashuWallet"]>; desk: InstanceType<Gen["P"]["PaymentDesk"]> }
let gens: Record<Name, Gen>;
let sides: Record<Name, Side>;
let queue: Frame[] = [];
const down = new Set<string>();
/** Every result frame each side sent, in order: what a contact is told about a request. */
let said: { from: Name; frame: Wire }[] = [];

function boot(name: Name, gen: Gen): Side {
  const host = {
    getLink: (linkId: string) => {
      if (!ROUTES[`${name}:${linkId}`] || down.has(pair(name, linkId))) return null;
      const [to, peerLink] = ROUTES[`${name}:${linkId}`];
      const push = (kind: Frame["kind"], frame: object) => {
        if (down.has(pair(name, linkId))) throw new Error("link down");
        queue.push({ to, linkId: peerLink, kind, frame: JSON.parse(JSON.stringify(frame)) as Wire });
      };
      return {
        isDataLinkOpen: true, supportsPayments: true,
        requirePaymentSupport: async () => {}, allowsPayment: (m: string) => m === "cashu", paymentEnabled: (m: string) => m === "cashu",
        sendPaymentRequest: async (f: object) => push("req", f), sendPaymentAsk: async () => {},
        sendPayment: async (f: object) => push("pay", f),
        sendPaymentResult: (f: Wire) => { said.push({ from: name, frame: f }); try { push("res", f); } catch { /* lost */ } },
      };
    },
    storeMessage: async () => {}, onChange: () => {},
    groupOf: (linkId: string) => (linkId === "gA" || linkId === "gB" || linkId === "gP" ? "g1" : undefined),
    groupLinks: (g: string) => (g === "g1" ? (name === "P" ? ["gA", "gB"] : ["gP"]) : []),
    defaultNetwork: () => "testnet" as const,
  };
  const ref: { desk?: Side["desk"] } = {};
  const events = { onChange: () => {}, onTestMintNeeded: async () => {}, onQuotePaid: () => {}, onMeltResolved: () => {}, onSwapSettled: (swap: Parameters<Side["desk"]["onSwapSettled"]>[0], done: boolean) => ref.desk?.onSwapSettled(swap, done) };
  const wallet = new gen.W.CashuWallet(() => [MINT], events as never);
  const lightning = { createInvoice: async () => { throw new Error("no ln"); }, quote: async () => { throw new Error("no ln"); }, pay: async () => false, check: async () => {} };
  const desk = ref.desk = new gen.P.PaymentDesk(wallet, host as never, undefined, undefined, undefined, lightning as never);
  return { gen, wallet, desk };
}
async function fund(side: Side, amount: number, id: string) {
  mint.quotes.set(id, { amount, state: "PAID" });
  const { idb } = side.gen;
  await idb.transact([idb.STORES.quotes], (s) => { s[idb.STORES.quotes].put({ quote: id, mint: MINT, amount, invoice: "lnbc", createdAt: Date.now(), expiresAt: null }); });
  const w = new side.gen.W.CashuWallet(() => [MINT], { onChange() {}, async onTestMintNeeded() {}, onQuotePaid() {}, onMeltResolved() {} } as never);
  await w.checkQuotes([MINT]); await w.stop();
}
async function deliver() {
  for (let n = 0; queue.length && n < 60; n++) {
    const batch = queue; queue = [];
    for (const f of batch) {
      const { desk } = sides[f.to];
      if (f.kind === "req") await desk.onPaymentRequest(f.linkId, f.frame as never);
      else if (f.kind === "pay") await desk.onPayment(f.linkId, f.frame as never);
      else await desk.onPaymentResult(f.linkId, f.frame as never);
    }
  }
}
async function restart(name: Name) {
  await sides[name].wallet.stop();
  sides[name] = boot(name, gens[name]);
  await sides[name].desk.start();
}
const rec = (name: Name, id: string, linkId?: string) => sides[name].desk.records().find((p) => p.id === id && (!linkId || p.linkId === linkId));
const outPayment = (name: Name, requestId: string) => sides[name].desk.records().filter((p) => p.kind === "payment" && p.direction === "out" && p.requestId === requestId);
const inPayments = (requestId: string) => sides.P.desk.records().filter((p) => p.kind === "payment" && p.direction === "in" && p.requestId === requestId);
async function balance(name: Name) {
  const { idb } = sides[name].gen;
  const proofs = await idb.wrap<{ secret: string; amount: number }[]>((await idb.store(idb.STORES.proofs, "readonly")).getAll());
  return proofs.filter((p) => !mint.spent.has(Y(p.secret))).reduce((s, p) => s + Number(p.amount), 0);
}

/** P asks A (1:1) for `amount`, and A's ecash for it is out of A's wallet and on its way. */
async function requestPaidByA(amount = 30): Promise<string> {
  const { paymentId } = await sides.P.desk.request({ linkId: "toA", amount, timestamp: Date.now(), rail: "cashu", network: "testnet" });
  await deliver();
  expect(rec("A", paymentId)).toMatchObject({ kind: "request", direction: "in", state: "pending" });
  await sides.A.desk.payRequest({ linkId: "toP", paymentId, network: "testnet" });
  expect(outPayment("A", paymentId)).toMatchObject([{ state: "pending" }]);
  return paymentId;
}
/** The redeem of the frame(s) in the queue reaches the mint, whose answer is lost: P's wallet waits on `settleSwaps`. */
async function redeemAnswerLost() {
  mint.lossy = true;
  await deliver();
  mint.lossy = false;
}
/** Both copies read the same: paid on both sides, nothing closed, and P's next word on it is paid, not closed. */
async function expectBothPaid(id: string, payers: [Name, string][]) {
  expect(rec("P", id)).toMatchObject({ kind: "request", direction: "out", state: "settled" });
  expect(rec("P", id)?.closed).toBeFalsy();
  expect(rec("P", id)?.error).toBeUndefined();
  for (const [name, linkId] of payers) {
    expect(rec(name, id, linkId), `${name}'s copy`).toMatchObject({ kind: "request", direction: "in", state: "settled" });
    expect(rec(name, id, linkId)?.closed).toBeFalsy();
  }
  said = [];
  for (const [name, l] of payers) await sides.P.desk.replay(ROUTES[`${name}:${l}`][1]);
  const aboutIt = said.filter((s) => s.from === "P" && s.frame.id === id);
  expect(aboutIt.length).toBeGreaterThan(0);
  expect(aboutIt.every((s) => s.frame.ok === true && !s.frame.closed)).toBe(true);
}

describe("a Cashu request closed while its ecash was on the way, redeemed anyway", () => {
  beforeAll(async () => {
    gens = { P: await generation("closed-paid-P"), A: await generation("closed-paid-A"), B: await generation("closed-paid-B") };
  });
  beforeEach(async () => {
    Object.assign(globalThis, { indexedDB: new IDBFactory() });
    mint.spent.clear(); mint.signed.clear(); mint.quotes.clear(); mint.lossy = false;
    queue = []; said = []; down.clear();
    sides = { P: boot("P", gens.P), A: boot("A", gens.A), B: boot("B", gens.B) };
    await fund(sides.A, 100, "qa"); await fund(sides.B, 100, "qb");
    for (const n of ["P", "A", "B"] as Name[]) await sides[n].desk.start();
  });
  afterEach(async () => { for (const n of ["P", "A", "B"] as Name[]) await sides[n].wallet.stop(); });

  it("the mint answers P's redeem after P closed it: paid on both sides, and still so after P restarts", async () => {
    const id = await requestPaidByA();
    await redeemAnswerLost();
    expect(inPayments(id)).toEqual([]);
    // Closed with the chat down: A never hears of it.
    down.add(pair("P", "toA"));
    expect(await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to")).toBe(true);
    await sides.P.wallet.settleSwaps([MINT]);
    expect(inPayments(id)).toMatchObject([{ state: "settled", amount: 30 }]);
    down.clear();
    await sides.A.desk.replay("toP");
    await deliver();
    expect(outPayment("A", id)).toMatchObject([{ state: "settled" }]);
    await expectBothPaid(id, [["A", "toP"]]);
    expect(await balance("P")).toBe(30);
    expect(await balance("A")).toBe(70);
    // Kept as written: a restart reads it paid, and the chat opening says paid again.
    await restart("P");
    await expectBothPaid(id, [["A", "toP"]]);
  });

  it.each([
    ["A replays first", ["A", "P"]],
    ["P replays first: A hears of the close before its ecash goes", ["P", "A"]],
  ] as const)("the chat was down, the ecash goes at the reconnect (%s): paid on both sides", async (_name, order) => {
    const id = await requestPaidByA();
    // The ecash frame is lost with the chat, and P closes the request while it is down.
    queue = [];
    down.add(pair("P", "toA"));
    await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to");
    down.clear();
    for (const n of order) { await sides[n].desk.replay(n === "P" ? "toA" : "toP"); await deliver(); }
    expect(inPayments(id)).toMatchObject([{ state: "settled", amount: 30 }]);
    expect(outPayment("A", id)).toMatchObject([{ state: "settled" }]);
    await expectBothPaid(id, [["A", "toP"]]);
  });

  it("a request to the group: every member's copy reads paid, the one closed included", async () => {
    const { paymentId: id } = await sides.P.desk.requestFromGroup({ groupId: "g1", amount: 20, timestamp: Date.now(), rail: "cashu", network: "testnet" });
    await deliver();
    expect(rec("A", id, "gP")).toMatchObject({ state: "pending" });
    expect(rec("B", id, "gP")).toMatchObject({ state: "pending" });
    await sides.A.desk.payRequest({ linkId: "gP", paymentId: id, network: "testnet" });
    await redeemAnswerLost();
    // Closed with the chat up: both members hear it before the mint answers P.
    await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to");
    await deliver();
    expect(rec("A", id, "gP")).toMatchObject({ state: "failed", closed: true });
    expect(rec("B", id, "gP")).toMatchObject({ state: "failed", closed: true });
    await sides.P.wallet.settleSwaps([MINT]);
    await deliver();
    expect(outPayment("A", id)).toMatchObject([{ state: "settled" }]);
    await expectBothPaid(id, [["A", "gP"], ["B", "gP"]]);
  });

  it("P's paid answer is lost and A presses Take it back: the mint reads it spent, and A's copy reads paid too", async () => {
    const id = await requestPaidByA();
    await redeemAnswerLost();
    // Closed with the chat up: A hears it before the mint answers P.
    await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to");
    await deliver();
    expect(rec("A", id)).toMatchObject({ state: "failed", closed: true });
    // The mint answers P's redeem with the chat down: P's paid answer never reaches A.
    down.add(pair("P", "toA"));
    await sides.P.wallet.settleSwaps([MINT]);
    expect(inPayments(id)).toMatchObject([{ state: "settled", amount: 30 }]);
    const [payment] = outPayment("A", id);
    expect(await sides.A.desk.reclaim(payment.id)).toBeUndefined();
    expect(outPayment("A", id)).toMatchObject([{ state: "settled" }]);
    expect(rec("A", id)).toMatchObject({ state: "settled" });
    expect(rec("A", id)?.closed).toBeFalsy();
    expect(rec("A", id)?.error).toBeUndefined();
    down.clear();
    await sides.A.desk.replay("toP");
    await deliver();
    await expectBothPaid(id, [["A", "toP"]]);
    expect(await balance("A")).toBe(70);
  });

  it("closed with nothing paid: closed on both sides, and said closed again", async () => {
    const { paymentId: id } = await sides.P.desk.request({ linkId: "toA", amount: 30, timestamp: Date.now(), rail: "cashu", network: "testnet" });
    await deliver();
    await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to");
    await deliver();
    await sides.P.desk.replay("toA"); await sides.A.desk.replay("toP"); await deliver();
    expect(rec("P", id)).toMatchObject({ state: "failed", closed: true });
    expect(rec("A", id)).toMatchObject({ state: "failed", closed: true });
    expect(said.filter((s) => s.from === "P").every((s) => s.frame.ok === false && s.frame.closed)).toBe(true);
  });

  /** Ecash A makes by hand for the request (not what Pay sends), and the frame naming the request that carries it. */
  async function crafted(id: string, amount: number, frameId: string) {
    const { token } = await sides.A.wallet.createToken(amount, [MINT], undefined, undefined, "testnet");
    queue.push({ to: "P", linkId: "toA", kind: "pay", frame: { id: frameId, timestamp: Date.now(), requestId: id, amount: { value: String(amount), asset: "sat" }, endpoint: [ENDPOINT.cashu, token] } });
    await deliver();
  }

  it("less than the request, to a closed one: received, and the request stays closed (as an open one stays open)", async () => {
    const { paymentId: id } = await sides.P.desk.request({ linkId: "toA", amount: 30, timestamp: Date.now(), rail: "cashu", network: "testnet" });
    await deliver();
    await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to");
    await deliver();
    await crafted(id, 29, "short");
    expect(rec("P", "short")).toMatchObject({ state: "settled", amount: 29 });
    expect(rec("P", id)).toMatchObject({ state: "failed", closed: true });
  });

  it("a closed request paid twice: the first pays it, the second is a payment like any other", async () => {
    const id = await requestPaidByA();
    queue = [];
    down.add(pair("P", "toA"));
    await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to");
    down.clear();
    await sides.A.desk.replay("toP");
    await deliver();
    await crafted(id, 30, "again");
    expect(inPayments(id).map((p) => p.amount)).toEqual([30, 30]);
    expect(rec("P", id)).toMatchObject({ state: "settled" });
    await expectBothPaid(id, [["A", "toP"]]);
  });

  it("a request failed without being closed (withdrawn) is not paid by ecash that names it", async () => {
    const { paymentId: id } = await sides.P.desk.request({ linkId: "toA", amount: 30, timestamp: Date.now(), rail: "cashu", network: "testnet" });
    await deliver();
    await sides.P.desk.withdraw(id);
    await crafted(id, 30, "unasked");
    expect(rec("P", "unasked")).toMatchObject({ state: "settled", amount: 30 });
    expect(rec("P", id)).toMatchObject({ state: "failed" });
    expect(rec("P", id)?.closed).toBeFalsy();
  });

  it("a different mint's ecash, to a closed request: refused as today, nothing settles", async () => {
    const { paymentId: id } = await sides.P.desk.request({ linkId: "toA", amount: 30, timestamp: Date.now(), rail: "cashu", network: "testnet" });
    await deliver();
    await sides.P.desk.close(id, "you removed the Testnet Cashu wallet it was paid to");
    await deliver();
    const { token } = await sides.A.wallet.createToken(30, [MINT], undefined, undefined, "testnet");
    const d = getDecodedToken(token, [keyset.id]);
    queue.push({ to: "P", linkId: "toA", kind: "pay", frame: { id: "elsewhere", timestamp: Date.now(), requestId: id, amount: { value: "30", asset: "sat" }, endpoint: [ENDPOINT.cashu, getEncodedToken({ mint: "https://mint.example.com", proofs: d.proofs, unit: "sat" })] } });
    await deliver();
    expect(rec("P", id)).toMatchObject({ state: "failed", closed: true });
  });
});
