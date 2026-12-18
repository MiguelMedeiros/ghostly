import { beforeEach, describe, expect, it, vi } from "vitest";
import { ENDPOINT, type GhostLink, type Payment, type PaymentRequest, type PaymentResult } from "@ghostly/core";
import { authoredNote } from "../src/engine/groupPayments";
import { PaymentDesk, type DeskLightning } from "../src/engine/payments";
import type { CashuWallet } from "../src/engine/wallet";
import type { FedimintWallet } from "../src/engine/paymentAdapters/fedimintWallet";
import type { StoredMessage } from "../src/shared/types";
import { resetDb } from "./fakes";
import { invoiceFor } from "./helpers/invoice";

const GROUP_INVOICE = invoiceFor(100);
// covers: groups.payments.member, groups.payments.group-request

vi.mock("../src/shared/idb", async () => (await import("./fakes")).idbModule);
beforeEach(() => resetDb());

/**
 * Payments in a group at the desk (WISP 902 § Payments): a member's payment goes over the edge to that member
 * and nowhere else, and a request to the whole group is paid once — the first valid payment settles it, a later
 * token is refused before anything is redeemed (its payer takes it back), and every member's copy closes.
 */

const MINT = "https://testnut.cashu.space";
const OTHER_MINT = "https://mint.elsewhere";
type Frame = Record<string, unknown>;

interface Member {
  name: string;
  desk: PaymentDesk;
  wallet: { receiveToken: ReturnType<typeof vi.fn>; createToken: ReturnType<typeof vi.fn>; view: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> };
  lightning: { createInvoice: ReturnType<typeof vi.fn>; quote: ReturnType<typeof vi.fn>; pay: ReturnType<typeof vi.fn> };
  /** This member's edges: link id → the member at the other end. */
  edges: Map<string, string>;
  messages: StoredMessage[];
  sent: { linkId: string; kind: string; frame: Frame }[];
}

/**
 * Members of one group ("g") joined by edges. An edge is one link id on each side (`AB` on A's, `BA` on B's).
 * Frames are queued and delivered by `settle()`, in order; `down` edges drop them.
 */
class World {
  readonly members = new Map<string, Member>();
  readonly down = new Set<string>();
  /** Edges that are not the group's: a 1:1 chat, another group's edge. */
  readonly outside = new Set<string>();
  private queue: (() => Promise<unknown>)[] = [];

  add(name: string, fedimint?: FedimintWallet): Member {
    const edges = new Map<string, string>();
    const sent: Member["sent"] = [];
    const deliver = (linkId: string, kind: string, frame: Frame, run: (peer: Member, back: string) => Promise<unknown>) => {
      sent.push({ linkId, kind, frame });
      const peer = this.members.get(edges.get(linkId)!)!;
      if (this.down.has(linkId)) return;
      this.queue.push(() => run(peer, `${peer.name}${name}`));
    };
    const link = (linkId: string) => ({
      isDataLinkOpen: true, supportsPayments: true, supportsArkPayments: false, supportsBarkPayments: false, supportsBitcoinPayments: false, supportsUsdtPayments: false,
      requirePaymentSupport: async () => {}, allowsPayment: (m: string) => m === "cashu" || m === "lightning" || m === "fedimint", paymentEnabled: (m: string) => m === "cashu" || m === "lightning",
      sendPaymentRequest: async (frame: PaymentRequest) => deliver(linkId, "req", frame as unknown as Frame, (peer, back) => peer.desk.onPaymentRequest(back, structuredClone(frame))),
      sendPayment: async (frame: Payment) => deliver(linkId, "pay", frame as unknown as Frame, (peer, back) => peer.desk.onPayment(back, structuredClone(frame))),
      sendPaymentResult: (frame: PaymentResult) => deliver(linkId, "res", frame as unknown as Frame, (peer, back) => peer.desk.onPaymentResult(back, structuredClone(frame))),
      sendPaymentAsk: async () => {},
    });
    let tokens = 0;
    const wallet = {
      // Ecash from one mint; a token redeemed twice is "spent" (taking it back after the payee redeemed it).
      receiveToken: vi.fn(async (token: string) => ({ amount: Number(token.split("|")[2] ?? 100), mint: token.split("|")[1] ?? MINT })),
      createToken: vi.fn(async (amount: number, _mints: string[], _memo: string | undefined, outbox: (token: string, mint: string) => unknown) => {
        const token = `cashu|${MINT}|${amount}|${name}${++tokens}`; outbox(token, MINT); return { token, mint: MINT };
      }),
      view: vi.fn(async () => ({ mints: [{ url: MINT }] })),
      inspect: vi.fn((token: string) => ({ kind: "token", mint: token.split("|")[1], amount: Number(token.split("|")[2]), unit: "sat", accepted: true })),
    };
    const lightning = { createInvoice: vi.fn(async () => ({ invoice: GROUP_INVOICE })), quote: vi.fn(async () => ({ quote: "q", mint: MINT, amount: 100, feeReserve: 1 })), pay: vi.fn(async () => true) };
    const messages: StoredMessage[] = [];
    const desk = new PaymentDesk(wallet as unknown as CashuWallet, {
      getLink: linkId => edges.has(linkId) ? link(linkId) as unknown as GhostLink : null,
      groupOf: linkId => edges.has(linkId) && !this.outside.has(linkId) ? "g" : undefined,
      groupLinks: group => group === "g" ? [...edges.keys()] : [],
      storeMessage: async message => { messages.push(message); },
      onChange: () => {},
      // The members try things out on the public test mint: their requests are Testnet's.
      defaultNetwork: () => "testnet",
    }, undefined, undefined, undefined, lightning as unknown as DeskLightning, undefined, fedimint);
    const member: Member = { name, desk, wallet, lightning, edges, messages, sent };
    this.members.set(name, member);
    return member;
  }

  /** Joins every two members with an edge. */
  mesh(): void {
    const names = [...this.members.keys()];
    for (const a of names) for (const b of names) if (a !== b) this.members.get(a)!.edges.set(`${a}${b}`, b);
  }

  async settle(): Promise<void> {
    while (this.queue.length) await this.queue.shift()!();
  }
}

async function group(...names: string[]) {
  return groupWith({}, ...names);
}
async function groupWith(fedimint: Record<string, FedimintWallet>, ...names: string[]) {
  const world = new World();
  const members = names.map(n => world.add(n, fedimint[n]));
  world.mesh();
  for (const m of members) await m.desk.start();
  return { world, members };
}
const view = (m: Member, id: string) => m.desk.views()[id];

describe("a request to the whole group", () => {
  it("goes to every member over their own edge, as one request on one rail", async () => {
    const { world, members: [a] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, memo: "pizza", timestamp: 1, rail: "cashu" });
    expect(a.sent.filter(s => s.kind === "req").map(s => s.linkId).sort()).toEqual(["AB", "AC"]);
    // Ecash only: no invoice rides along, so nothing else can pay it too.
    for (const s of a.sent) expect(s.frame.endpoints).toEqual([[ENDPOINT.cashu, expect.any(String)]]);
    expect(view(a, paymentId)).toMatchObject({ linkId: "group:g", group: "g", kind: "request", direction: "out", state: "pending", mints: [MINT] });
    expect(a.lightning.createInvoice).not.toHaveBeenCalled();
    await world.settle();
    for (const name of ["B", "C"]) expect(view(world.members.get(name)!, paymentId)).toMatchObject({ linkId: `${name}A`, kind: "request", direction: "in", state: "pending", memo: "pizza" });
  });

  it("a payment's copy for the pages stays the same object until that payment changes", async () => {
    const { world, members: [a, b] } = await group("A", "B", "C");
    const first = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" });
    const second = await a.desk.requestFromGroup({ groupId: "g", amount: 200, timestamp: 2, rail: "cashu" });
    await world.settle();
    const before = a.desk.views();
    await b.desk.payRequest({ linkId: "BA", paymentId: first.paymentId });
    await world.settle();
    const after = a.desk.views();
    expect(after[first.paymentId]).not.toBe(before[first.paymentId]);
    expect(after[first.paymentId]!.state).toBe("settled");
    // GroupPayments tells the payments that changed by their object: the other one is the same object.
    expect(after[second.paymentId]).toBe(before[second.paymentId]);
    // The ecash itself never reaches a page.
    expect(Object.values(after).some(p => "token" in p)).toBe(false);
  });

  it("is paid once: the first ecash settles it everywhere, a second is refused unredeemed and its payer takes it back", async () => {
    const { world, members: [a, b, c] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" });
    await world.settle();
    // Both pay at once: both tokens are on their way before A has seen either.
    await Promise.all([b.desk.payRequest({ linkId: "BA", paymentId }), c.desk.payRequest({ linkId: "CA", paymentId })]);
    await world.settle();

    expect(view(a, paymentId).state).toBe("settled");
    // A redeemed exactly one token: B's, which arrived first.
    expect(a.wallet.receiveToken).toHaveBeenCalledTimes(1);
    expect(a.wallet.receiveToken.mock.calls[0][0]).toMatch(/\|B1$/);
    const paidByB = Object.values(b.desk.views()).find(p => p.kind === "payment" && p.requestId === paymentId)!;
    const refusedC = Object.values(c.desk.views()).find(p => p.kind === "payment" && p.requestId === paymentId)!;
    expect(paidByB.state).toBe("settled");
    expect(refusedC).toMatchObject({ state: "reclaimed", error: "Already paid by another member of the group" });
    expect(c.wallet.receiveToken).toHaveBeenCalledWith(expect.stringMatching(/\|C1$/), "reclaimed", undefined, { payment: expect.any(Function) });
    // Every member's copy of the request is closed, the payer's and the others'.
    expect(view(b, paymentId).state).toBe("settled");
    expect(view(c, paymentId).state).toBe("settled");
    // The receipt that closed them went to both edges.
    expect(a.sent.filter(s => s.kind === "res" && s.frame.id === paymentId && s.frame.ok).map(s => s.linkId).sort()).toEqual(["AB", "AC"]);
  });

  it("two tokens arriving at the same moment, while the mint is slow: one is redeemed, the other refused", async () => {
    const { world, members: [a] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" });
    await world.settle();
    const slow = a.wallet.receiveToken.getMockImplementation()!;
    a.wallet.receiveToken.mockImplementation(async (token: string) => { await new Promise(r => setTimeout(r, 20)); return slow(token); });
    const token = (id: string, who: string): Payment => ({ id, timestamp: 2, requestId: paymentId, amount: { value: "100", asset: "sat" }, endpoint: [ENDPOINT.cashu, `cashu|${MINT}|100|${who}`] });
    await Promise.all([a.desk.onPayment("AB", token("pb", "B")), a.desk.onPayment("AC", token("pc", "C"))]);
    expect(a.wallet.receiveToken).toHaveBeenCalledTimes(1);
    expect(a.sent.filter(s => s.kind === "res" && (s.frame.id === "pb" || s.frame.id === "pc")).map(s => [s.frame.id, s.frame.ok]).sort())
      .toEqual([["pb", true], ["pc", false]]);
  });

  it("receipts are idempotent: B's token sent again is answered as paid, not redeemed again; the request closed stays closed", async () => {
    const { world, members: [a, b] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" });
    await world.settle();
    await b.desk.payRequest({ linkId: "BA", paymentId });
    await world.settle();
    const token = b.sent.find(s => s.kind === "pay")!.frame as unknown as Payment;
    await a.desk.onPayment("AB", token);
    await a.desk.onPayment("AB", token);
    expect(a.wallet.receiveToken).toHaveBeenCalledTimes(1);
    expect(a.sent.filter(s => s.kind === "res" && s.frame.id === token.id).map(s => s.frame.ok)).toEqual([true, true, true]);
    await a.desk.onPaymentResult("AB", { id: paymentId, ok: false });
    expect(view(a, paymentId).state).toBe("settled");
  });

  it("a token that would not settle it (too little, another mint) is refused before anything is redeemed", async () => {
    const { world, members: [a] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" });
    await world.settle();
    for (const [id, token] of [["p-short", `cashu|${MINT}|50|x`], ["p-mint", `cashu|${OTHER_MINT}|100|y`]] as const)
      await a.desk.onPayment("AC", { id, timestamp: 2, requestId: paymentId, amount: { value: "100", asset: "sat" }, endpoint: [ENDPOINT.cashu, token] });
    expect(a.wallet.receiveToken).not.toHaveBeenCalled();
    expect(a.sent.filter(s => s.kind === "res").map(s => [s.frame.id, s.frame.ok, s.frame.error])).toEqual([
      ["p-short", false, "This ecash does not pay the request: the amount or the mint differs"],
      ["p-mint", false, "This ecash does not pay the request: the amount or the mint differs"],
    ]);
    expect(view(a, paymentId).state).toBe("pending");
  });

  it("ecash naming it from outside the group is not its payment: the note names the member who paid it", async () => {
    const { world, members: [a, b] } = await group("A", "B", "C");
    // M shares another chat with A: its edge is not the group's.
    const m = world.add("M");
    await m.desk.start();
    a.edges.set("AM", "M"); m.edges.set("MA", "A");
    world.outside.add("AM"); world.outside.add("MA");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" });
    await world.settle();
    await a.desk.onPayment("AM", { id: "p-outside", timestamp: 2, requestId: paymentId, amount: { value: "1", asset: "sat" }, endpoint: [ENDPOINT.cashu, `cashu|${MINT}|1|m`] });
    expect(view(a, "p-outside")).toMatchObject({ kind: "payment", direction: "in", state: "settled", linkId: "AM" });
    expect(view(a, "p-outside").requestId).toBeUndefined();
    expect(view(a, paymentId).state).toBe("pending");
    await b.desk.payRequest({ linkId: "BA", paymentId });
    await world.settle();
    expect(view(a, paymentId).state).toBe("settled");
    const note = authoredNote(view(a, paymentId), { groupId: "g", me: "A" }, Object.values(a.desk.views()), undefined, linkId => a.edges.get(linkId));
    expect(note).toMatchObject({ st: "paid", by: "B" });
  });

  it("notes from a member naming it pay nothing towards it: the note names the member whose ecash settled it", async () => {
    // A joined a federation and allows Fedimint; any notes of it are worth what they say.
    const fedimint = { inspectNotes: async (n: string) => ({ federation: "fed1", amountMsats: Number(n.split("|")[1]) * 1000 }),
      redeemNotes: async () => ({ operationId: "op", state: "done" }), redeemState: async () => "done",
      federation: () => ({ network: "regtest" }), requestFederations: () => ["fed1"], view: { federations: [] } } as unknown as FedimintWallet;
    const { world, members: [a, b] } = await groupWith({ A: fedimint }, "A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" });
    await world.settle();
    await a.desk.onPayment("AC", { id: "p-notes", timestamp: 2, requestId: paymentId, amount: { value: "1", asset: "sat" }, endpoint: [ENDPOINT.fedimint, "fakenotes|1"] });
    // Taken in as a plain payment from C: it neither settles the request nor stands for its payer.
    expect(view(a, "p-notes")).toMatchObject({ kind: "payment", direction: "in", state: "settled", linkId: "AC" });
    expect(view(a, "p-notes").requestId).toBeUndefined();
    expect(view(a, paymentId).state).toBe("pending");
    await b.desk.payRequest({ linkId: "BA", paymentId });
    await world.settle();
    expect(view(a, paymentId).state).toBe("settled");
    const note = authoredNote(view(a, paymentId), { groupId: "g", me: "A" }, Object.values(a.desk.views()), undefined, linkId => a.edges.get(linkId));
    expect(note).toMatchObject({ st: "paid", by: "B" });
  });

  it("on Lightning: one invoice for everyone; paid once, it closes on every member and nobody can pay it again", async () => {
    const { world, members: [a, b, c] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "lightning" });
    expect(a.lightning.createInvoice).toHaveBeenCalledTimes(1);
    for (const s of a.sent) expect(s.frame.endpoints).toEqual([[ENDPOINT.bolt11, GROUP_INVOICE]]);
    await world.settle();
    await c.desk.payRequest({ linkId: "CA", paymentId, via: "lightning" });
    expect(view(c, paymentId)).toMatchObject({ state: "settled", paidHere: true });
    // A's own wallet sees its invoice paid.
    await a.desk.onLightningPaid({ paymentId, mint: MINT });
    await world.settle();
    expect(view(a, paymentId).state).toBe("settled");
    expect(view(b, paymentId).state).toBe("settled");
    await expect(b.desk.payRequest({ linkId: "BA", paymentId, via: "lightning" })).rejects.toThrow("no longer open");
    expect(b.lightning.pay).not.toHaveBeenCalled();
  });

  it("a member whose edge was down gets the request when it opens, and a request already paid is closed on their side instead", async () => {
    const { world, members: [a, b, c] } = await group("A", "B", "C");
    world.down.add("AC");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: Date.now(), rail: "cashu" });
    await world.settle();
    expect(view(c, paymentId)).toBeUndefined();
    world.down.delete("AC");
    await a.desk.replay("AC");
    await world.settle();
    expect(view(c, paymentId)).toMatchObject({ state: "pending", linkId: "CA" });

    await b.desk.payRequest({ linkId: "BA", paymentId });
    world.down.add("AC");
    await world.settle();
    expect(view(c, paymentId).state).toBe("pending");
    world.down.delete("AC");
    await a.desk.replay("AC");
    await world.settle();
    expect(view(c, paymentId).state).toBe("settled");
  });

  it("a member away when the request closed (its wallet removed) has it closed when their edge opens, not left to pay", async () => {
    const { world, members: [a, b, c] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: Date.now(), rail: "cashu" });
    await world.settle();
    world.down.add("AC");
    expect(await a.desk.close(paymentId, "you removed the Testnet Cashu wallet it was paid to")).toBe(true);
    await world.settle();
    expect(view(b, paymentId)).toMatchObject({ state: "failed", closed: true });
    expect(view(c, paymentId).state).toBe("pending");

    world.down.delete("AC");
    await a.desk.replay("AC");
    await world.settle();
    expect(view(c, paymentId)).toMatchObject({ state: "failed", closed: true, error: "your contact removed the wallet it was paid to" });
    await expect(c.desk.payRequest({ linkId: "CA", paymentId })).rejects.toThrow("no longer open");
    expect(a.sent.filter(s => s.kind === "req" && s.linkId === "AC")).toHaveLength(1);
  });

  it("a token that lands after the request closed (its wallet removed) is refused as closed, not as paid by another member", async () => {
    const { world, members: [a, b] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: Date.now(), rail: "cashu" });
    await world.settle();
    // B's token is on its way when A removes the wallet the request was paid to.
    await b.desk.payRequest({ linkId: "BA", paymentId });
    expect(await a.desk.close(paymentId, "you removed the Testnet Cashu wallet it was paid to")).toBe(true);
    await world.settle();

    expect(a.wallet.receiveToken).not.toHaveBeenCalled();
    const refusal = a.sent.find(s => s.kind === "res" && s.linkId === "AB" && s.frame.id !== paymentId)!;
    expect(refusal.frame).toEqual({ id: expect.any(String), ok: false, error: "your contact removed the wallet it was paid to" });
    // Nobody paid it: B takes its token back, and its bubble says why as its copy of the request does.
    const paidByB = Object.values(b.desk.views()).find(p => p.kind === "payment" && p.requestId === paymentId)!;
    expect(paidByB).toMatchObject({ state: "reclaimed", error: "your contact removed the wallet it was paid to" });
    expect(b.wallet.receiveToken).toHaveBeenCalledWith(expect.stringMatching(/\|B1$/), "reclaimed", undefined, { payment: expect.any(Function) });
    expect(view(b, paymentId)).toMatchObject({ state: "failed", closed: true, error: "your contact removed the wallet it was paid to" });
    expect(view(a, paymentId)).toMatchObject({ state: "failed", closed: true });
  });

  it("a token that lands after the request was paid is still refused as paid by another member", async () => {
    const { world, members: [a, b, c] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: Date.now(), rail: "cashu" });
    await world.settle();
    await b.desk.payRequest({ linkId: "BA", paymentId });
    await c.desk.payRequest({ linkId: "CA", paymentId });
    await world.settle();
    expect(view(a, paymentId)).toMatchObject({ state: "settled" });
    expect(view(a, paymentId).closed).toBeUndefined();
    const refusedC = Object.values(c.desk.views()).find(p => p.kind === "payment" && p.requestId === paymentId)!;
    expect(refusedC).toMatchObject({ state: "reclaimed", error: "Already paid by another member of the group" });
  });

  it("an edge opening says paid again only the requests under a week old, not the group's whole history", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `M${i}`);
    const { world, members: [a] } = await group(...names);
    for (const linkId of a.edges.keys()) world.down.add(linkId);
    // 200 settled requests from months ago, 100 from the last days.
    const old: string[] = [], recent: string[] = [];
    for (let i = 0; i < 300; i++) {
      const timestamp = i < 200 ? Date.now() - 90 * 86_400_000 + i : Date.now() - 86_400_000 + i;
      const { paymentId } = await a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp, rail: "cashu" });
      await a.desk.onLightningPaid({ paymentId });
      (i < 200 ? old : recent).push(paymentId);
    }
    for (const linkId of a.edges.keys()) world.down.delete(linkId);
    const before = a.sent.length;
    for (const linkId of a.edges.keys()) await a.desk.replay(linkId);
    const said = a.sent.slice(before);
    // 29 edges × 100 recent requests, every one said paid; none of the 200 old ones.
    expect(said.length).toBe(29 * 100);
    expect(said.every(s => s.kind === "res" && s.frame.ok === true && recent.includes(s.frame.id as string))).toBe(true);
    expect(said.filter(s => s.linkId === "M0M1").map(s => s.frame.id).sort()).toEqual([...recent].sort());
  });

  it("wants Cashu or Lightning, a mint for Cashu, and a whole amount", async () => {
    const { members: [a] } = await group("A", "B");
    await expect(a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "bitcoin" as never })).rejects.toThrow("Cashu or over Lightning");
    await expect(a.desk.requestFromGroup({ groupId: "g", amount: 0, timestamp: 1, rail: "cashu" })).rejects.toThrow();
    a.wallet.view.mockResolvedValue({ mints: [] });
    await expect(a.desk.requestFromGroup({ groupId: "g", amount: 100, timestamp: 1, rail: "cashu" })).rejects.toThrow("You have no Testnet Cashu wallet");
  });
});

describe("a payment with one member", () => {
  it("travels only on the edge to that member", async () => {
    const { world, members: [a, b, c] } = await group("A", "B", "C");
    const { paymentId } = await a.desk.request({ linkId: "AB", amount: 100, timestamp: 1, rail: "cashu" });
    await world.settle();
    expect(a.sent.map(s => s.linkId)).toEqual(["AB"]);
    expect(view(b, paymentId)).toMatchObject({ linkId: "BA", direction: "in" });
    expect(view(c, paymentId)).toBeUndefined();
    await b.desk.payRequest({ linkId: "BA", paymentId });
    await world.settle();
    expect(view(a, paymentId).state).toBe("settled");
    expect(c.sent).toEqual([]);
    // An edge's request is not a group's: another member's token for it is not accepted as payment.
    expect(view(a, paymentId).group).toBeUndefined();
  });

  it("a request made on a card carries only that card's way of paying", async () => {
    const { members: [a] } = await group("A", "B");
    await a.desk.request({ linkId: "AB", amount: 100, timestamp: 1, rail: "cashu" });
    await a.desk.request({ linkId: "AB", amount: 100, timestamp: 2, rail: "lightning" });
    await a.desk.request({ linkId: "AB", amount: 100, timestamp: 3 });
    const endpoints = a.sent.map(s => (s.frame.endpoints as [string, string][]).map(e => e[0]));
    expect(endpoints).toEqual([[ENDPOINT.cashu], [ENDPOINT.bolt11], [ENDPOINT.bolt11, ENDPOINT.cashu]]);
  });
});
