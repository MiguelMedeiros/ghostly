import { describe, expect, it } from "vitest";
import { GroupPayments, MEMBER_NOTES, NOTES_PER_MINUTE, WAITING, authoredNote, mayAuthor, mergeGroupPay, parseGroupPay, type GroupPaymentsHost, type Placement } from "../src/engine/groupPayments";
import { paymentWireId } from "../src/shared/paymentIds";
import type { GroupPayFrame, GroupPayNote, PaymentView, StoredMessage } from "../src/shared/types";
// covers: groups.payments.member, groups.payments.group-request, groups.payments.notes

/**
 * What a group sees of payments between its members (WISP 902 § Payments): `group-pay` notes, believed only from
 * the member they are about, merged forward only, and said by each device about its own part.
 */

// A member key in its one canonical spelling: the last character carries four zero padding bits (WISP 02).
const key = (c: string) => c.repeat(51) + "y";
const A = key("a"), B = key("b"), C = key("c"), D = key("d"), X = key("x");
const members = new Set([A, B, C, D]);
const note = (patch: Partial<GroupPayFrame> = {}): GroupPayFrame => ({ t: "group-pay", g: "g1", id: "req-00001", k: "req", f: B, to: A, v: "100", u: "sat", d: 0, r: "cashu", ts: 1, st: "open", ...patch });
const pay = (patch: Partial<PaymentView> & { id: string }): PaymentView => ({ linkId: "AB", kind: "request", direction: "out", amount: 100, unit: "sat", state: "pending", createdAt: 1, ...patch });

describe("parseGroupPay: strict, or dropped", () => {
  it("keeps a well-formed note for this group", () => {
    expect(parseGroupPay(note({ m: "pizza", x: 1 }), "g1")).toEqual(note({ m: "pizza", x: 1 }));
  });
  it.each<[string, Record<string, unknown>]>([
    ["another group", { g: "g2" }], ["an unknown kind", { k: "gift" }], ["a bad id", { id: "x" }], ["a bad key", { to: "nope" }],
    ["paying oneself", { f: A }], ["everyone paying a payment", { k: "pay", f: "*" }], ["a zero amount", { v: "0" }], ["a fractional amount", { v: "1.5" }],
    ["an unknown rail", { r: "paypal" }], ["an unknown state", { st: "maybe" }], ["a long memo", { m: "x".repeat(141) }], ["a bad payer claim", { by: "x" }],
    ["too many decimals", { d: 19 }], ["no timestamp", { ts: "now" }], ["a flag that is not 1", { x: true }],
  ])("drops %s", (_, patch) => {
    expect(parseGroupPay({ ...note(), ...patch }, "g1")).toBeNull();
  });
  it("drops what is not a group-pay frame", () => {
    for (const raw of [null, "x", { t: "group-msg" }]) expect(parseGroupPay(raw, "g1")).toBeNull();
  });
});

describe("mayAuthor: a note is believed only from the member it is about", () => {
  it("a request's state is the payee's to say", () => {
    for (const st of ["open", "paid", "closed"] as const) {
      expect(mayAuthor(note({ st }), A, members), st).toBe(true);
      expect(mayAuthor(note({ st }), B, members), `${st} from the payer`).toBe(false);
      expect(mayAuthor(note({ st }), C, members), `${st} from a bystander`).toBe(false);
    }
    // The payee does not claim to have paid itself.
    expect(mayAuthor(note({ st: "sent", by: A }), A, members)).toBe(false);
  });
  it("a payer says only that it paid (or took that back), about itself", () => {
    expect(mayAuthor(note({ st: "sent", by: B }), B, members)).toBe(true);
    expect(mayAuthor(note({ st: "closed", by: B }), B, members)).toBe(true);
    expect(mayAuthor(note({ st: "sent", by: C }), C, members), "someone else's request to B").toBe(false);
    expect(mayAuthor(note({ f: "*", st: "sent", by: C }), C, members), "a request to the group").toBe(true);
    expect(mayAuthor(note({ f: "*", st: "sent", by: C }), D, members), "a claim for someone else").toBe(false);
  });
  it("a payment without a request: sent or taken back by the payer, paid by the payee", () => {
    const p = (st: GroupPayFrame["st"]) => note({ k: "pay", f: B, to: A, st });
    expect(mayAuthor(p("sent"), B, members)).toBe(true);
    expect(mayAuthor(p("closed"), B, members)).toBe(true);
    expect(mayAuthor(p("paid"), A, members)).toBe(true);
    expect(mayAuthor(p("paid"), B, members)).toBe(false);
    expect(mayAuthor(p("sent"), A, members)).toBe(false);
  });
  it("names only members, and never names the payee as its own payer", () => {
    expect(mayAuthor(note({ to: X }), X, members)).toBe(false);
    expect(mayAuthor(note({ f: X }), A, members)).toBe(false);
    expect(mayAuthor(note({ f: "*", st: "paid", by: X }), A, members)).toBe(false);
    expect(mayAuthor(note({ f: "*", st: "paid", by: A }), A, members)).toBe(false);
    expect(mayAuthor(note({ st: "paid", by: C }), A, members), "paid by someone other than the payer named").toBe(false);
  });
});

describe("mergeGroupPay: forward only, the initiator describes it", () => {
  const merge = (current: GroupPayNote | undefined, frame: GroupPayFrame, author: string) => mergeGroupPay(current, frame, author, members);

  it("a request opens, is claimed, and is paid; paid is final", () => {
    const open = merge(undefined, note({ f: "*" }), A)!;
    expect(open).toMatchObject({ id: "req-00001", kind: "request", from: "*", to: A, amount: "100", state: "open" });
    const claimed = merge(open, note({ f: "*", st: "sent", by: C }), C)!;
    expect(claimed).toMatchObject({ state: "open", claims: [C] });
    const paid = merge(claimed, note({ f: "*", st: "paid", by: C }), A)!;
    expect(paid).toMatchObject({ state: "paid", by: C });
    expect(merge(paid, note({ f: "*", st: "open" }), A), "never back to open").toBeUndefined();
    expect(merge(paid, note({ f: "*", st: "closed" }), A), "nor closed").toBeUndefined();
  });

  it("an invoice does not say who paid: a claim names nobody, nor does the payee's word", () => {
    const open = merge(undefined, note({ f: "*", r: "lightning" }), A)!;
    const one = merge(open, note({ f: "*", r: "lightning", st: "sent", by: C }), C)!;
    const paid = merge(one, note({ f: "*", r: "lightning", st: "paid" }), A)!;
    expect(paid).toMatchObject({ state: "paid", claims: [C] });
    expect(paid.by).toBeUndefined();
    // A claim that arrives once it is paid names nobody either.
    expect(merge(paid, note({ f: "*", r: "lightning", st: "sent", by: D }), D)!.by).toBeUndefined();
    // The payee's wallet cannot tell who paid an invoice, so a `by` it sends (an older app's) is not believed.
    expect(merge(one, note({ f: "*", r: "lightning", st: "paid", by: C }), A)!.by).toBeUndefined();
    const two = merge(one, note({ f: "*", r: "lightning", st: "sent", by: D }), D)!;
    expect(two.claims).toEqual([C, D].sort());
    expect(merge(two, note({ f: "*", r: "lightning", st: "paid" }), A)!.by).toBeUndefined();
  });

  it("a payer takes its claim back when its payment came back", () => {
    const claimed = merge(merge(undefined, note({ f: "*" }), A), note({ f: "*", st: "sent", by: C }), C)!;
    const back = merge(claimed, note({ f: "*", st: "closed", by: C }), C)!;
    expect(back.claims).toBeUndefined();
    expect(back.state).toBe("open");
  });

  it("the payee's description wins over a claim that arrived first; nobody changes who is paid", () => {
    const early = merge(undefined, note({ f: "*", st: "sent", by: C, v: "999" }), C)!;
    expect(early).toMatchObject({ amount: "999", claims: [C] });
    expect(early.undescribed).toBe(true);
    const described = merge(early, note({ f: "*", v: "100", m: "pizza" }), A)!;
    expect(described).toMatchObject({ amount: "100", memo: "pizza", claims: [C], state: "open" });
    expect(described.undescribed).toBeUndefined();
    expect(merge(described, note({ to: B, f: A }), B), "another payee for the same id").toBeUndefined();
  });

  it("a request to one member is claimed by that member alone; nobody changes who pays", () => {
    const toB = merge(undefined, note(), A)!;
    expect(merge(toB, note({ f: "*", st: "sent", by: C }), C), "a claim on a request made to B").toBeUndefined();
    expect(merge(toB, note({ f: "*" }), A), "the request made to the group later").toBeUndefined();
    expect(merge(toB, note({ f: B, st: "sent", by: B }), B)).toMatchObject({ claims: [B] });
    // A claim that arrived before the payee's note keeps waiting, but the request to B leaves only B's.
    const early = merge(merge(undefined, note({ f: "*", st: "sent", by: C }), C), note({ st: "sent", by: B }), B)!;
    expect(early.claims).toEqual([B, C].sort());
    const described = merge(early, note(), A)!;
    expect(described).toMatchObject({ from: B, claims: [B] });
    expect(described.undescribed).toBeUndefined();
    expect(merge(merge(undefined, note({ f: "*", st: "sent", by: C }), C), note(), A)!.claims, "C's claim alone").toBeUndefined();
    // A member who did not know the request was to the group says it paid it as itself.
    expect(merge(merge(undefined, note({ f: "*" }), A), note({ f: C, st: "sent", by: C }), C)).toMatchObject({ from: "*", claims: [C] });
    // A payment's payer is its own: another member does not take it over.
    const sent = merge(undefined, note({ k: "pay", f: B, to: A, st: "sent", id: "pay-00001" }), B)!;
    expect(merge(sent, note({ k: "pay", f: C, to: A, st: "sent", id: "pay-00001" }), C), "another payer for the same id").toBeUndefined();
    const paidFirst = merge(undefined, note({ k: "pay", f: B, to: A, st: "paid", id: "pay-00001" }), A)!;
    expect(merge(paidFirst, note({ k: "pay", f: C, to: A, st: "sent", id: "pay-00001" }), C), "nor before the payer's note arrives").toBeUndefined();
  });

  it("a direct payment: sent, then paid by the payee's word", () => {
    const sent = merge(undefined, note({ k: "pay", f: B, to: A, st: "sent", id: "pay-00001" }), B)!;
    expect(sent).toMatchObject({ kind: "payment", state: "sent" });
    expect(merge(sent, note({ k: "pay", f: B, to: A, st: "paid", id: "pay-00001" }), A)).toMatchObject({ state: "paid", by: B });
  });

  it("a payer who left since paying: the payee's paid still names it; nothing else naming a non-member is believed", () => {
    const left = new Set([A, B, D]);
    const leftMerge = (current: GroupPayNote | undefined, frame: GroupPayFrame, author: string) => mergeGroupPay(current, frame, author, left);
    const claimed = merge(merge(undefined, note({ f: "*" }), A), note({ f: "*", st: "sent", by: C }), C)!;
    expect(leftMerge(claimed, note({ f: "*", st: "paid", by: C }), A)).toMatchObject({ state: "paid", by: C });
    // A request to C alone, made while C was in the group.
    const toC = merge(undefined, note({ f: C }), A)!;
    expect(leftMerge(toC, note({ f: C, st: "paid", by: C }), A)).toMatchObject({ state: "paid", by: C });
    // A payment C sent without a request.
    const sent = merge(undefined, note({ k: "pay", f: C, to: A, st: "sent", id: "pay-00001" }), C)!;
    expect(leftMerge(sent, note({ k: "pay", f: C, to: A, st: "paid", id: "pay-00001" }), A)).toMatchObject({ state: "paid", by: C });
    // Still refused: anyone but the payee, a claim from the member who left, a state other than paid, a name nothing vouches for.
    expect(leftMerge(claimed, note({ f: "*", st: "paid", by: C }), D), "paid from someone other than the payee").toBeUndefined();
    expect(leftMerge(claimed, note({ f: "*", st: "sent", by: C }), C), "a claim from a non-member").toBeUndefined();
    expect(leftMerge(claimed, note({ f: "*", st: "sent", by: X }), X), "a claim from someone never in it").toBeUndefined();
    expect(leftMerge(toC, note({ f: C, st: "closed" }), A), "closed naming a non-member").toBeUndefined();
    const open = merge(undefined, note({ f: "*" }), A)!;
    expect(leftMerge(open, note({ f: "*", st: "paid", by: C }), A), "a member who never said they paid").toBeUndefined();
    expect(leftMerge(claimed, note({ f: "*", st: "paid", by: X }), A), "someone never in the group").toBeUndefined();
    expect(leftMerge(undefined, note({ f: "*", st: "paid", by: C }), A), "nothing known about it").toBeUndefined();
    expect(leftMerge(toC, note({ f: X, st: "paid", by: X }), A), "another payer than the request named").toBeUndefined();
    expect(mayAuthor(note({ f: "*", st: "paid", by: C }), A, left), "without what is known, as before").toBe(false);
  });

  it("repeating what is known changes nothing (idempotent)", () => {
    const open = merge(undefined, note(), A)!;
    expect(merge(open, note(), A)).toBeUndefined();
  });
});

describe("authoredNote: what this device says about its own payments", () => {
  const atA: Placement = { groupId: "g1", me: A, peer: B };
  it("my request to one member: open, then paid by them", () => {
    const r = pay({ id: "req-00001", mints: ["https://testnut.cashu.space"] });
    expect(authoredNote(r, atA, [r])).toMatchObject({ k: "req", f: B, to: A, st: "open", r: "cashu", x: 1 });
    expect(authoredNote({ ...r, state: "settled" }, atA, [r])).toMatchObject({ st: "paid", by: B });
  });
  it("my request to the group names who paid from the edge the ecash came on, never from a claim", () => {
    const r = pay({ id: "req-00001", linkId: "group:g1", group: "g1", mints: ["https://mint.real"], state: "settled" });
    const ecash = pay({ id: "p1", kind: "payment", direction: "in", requestId: r.id, state: "settled", linkId: "AC" });
    expect(authoredNote(r, { groupId: "g1", me: A }, [r, ecash], undefined, id => id === "AC" ? C : undefined)).toMatchObject({ f: "*", to: A, st: "paid", by: C });
    // Notes naming it (kept so by an older version), or ecash short of it, came first: neither stands for who paid it.
    const settled = { ...r, mint: "https://mint.real" };
    const notes = pay({ id: "p0", kind: "payment", direction: "in", requestId: r.id, state: "settled", linkId: "AD", amount: 1, federation: "fed1" });
    const short = pay({ id: "p0b", kind: "payment", direction: "in", requestId: r.id, state: "settled", linkId: "AD", amount: 1, mint: "https://mint.real" });
    const full = { ...ecash, mint: "https://mint.real" };
    expect(authoredNote(settled, { groupId: "g1", me: A }, [settled, notes, short, full], undefined, id => ({ AC: C, AD: D })[id])).toMatchObject({ st: "paid", by: C });
    const invoice = { ...r, invoice: "lnbc1", mints: [] };
    const paid = authoredNote(invoice, { groupId: "g1", me: A }, [invoice], { claims: [D] } as GroupPayNote);
    expect(paid).toMatchObject({ r: "lightning", st: "paid" });
    expect(paid!.by).toBeUndefined();
    expect(authoredNote(invoice, { groupId: "g1", me: A }, [invoice], { claims: [C, D] } as GroupPayNote)!.by).toBeUndefined();
    // Its invoice paid in through a Cashu mint's Lightning (`onLightningPaid` keeps the mint): still asked over Lightning.
    expect(authoredNote({ ...invoice, mint: "https://mint.real" }, { groupId: "g1", me: A }, [invoice])).toMatchObject({ r: "lightning", st: "paid" });
  });
  it("paying someone's request: nothing until paid, sent once paid, taken back when the ecash came back", () => {
    const atB: Placement = { groupId: "g1", me: B, peer: A };
    const r = pay({ id: "req-00001", direction: "in", linkId: "BA" });
    expect(authoredNote(r, atB, [r])).toBeNull();
    const out = pay({ id: "p1", kind: "payment", direction: "out", requestId: r.id, linkId: "BA", state: "pending" });
    const sent = authoredNote(r, atB, [r, out])!;
    expect(sent).toMatchObject({ k: "req", f: B, to: A, st: "sent", by: B });
    expect(authoredNote(out, atB, [r, out]), "said through the request").toBeNull();
    const current = { from: "*", mine: sent } as GroupPayNote;
    expect(authoredNote(r, atB, [r, { ...out, state: "reclaimed" }], current)).toMatchObject({ f: "*", st: "closed", by: B });
    expect(authoredNote({ ...r, paidHere: true, state: "settled" }, atB, [r])).toMatchObject({ st: "sent", by: B });
  });
  it("a payment without a request: sent by me, paid on the other side", () => {
    const out = pay({ id: "p1", kind: "payment", direction: "out", state: "pending" });
    expect(authoredNote(out, atA, [out])).toMatchObject({ k: "pay", f: A, to: B, st: "sent" });
    expect(authoredNote({ ...out, state: "reclaimed" }, atA, [out])).toMatchObject({ st: "closed" });
    const received = pay({ id: "p2", kind: "payment", direction: "in", state: "settled" });
    expect(authoredNote(received, atA, [received])).toMatchObject({ k: "pay", f: B, to: A, st: "paid" });
    expect(authoredNote({ ...received, state: "pending" }, atA, [received])).toBeNull();
  });
  it("USDT carries its decimals; on-chain says whether it is test money", () => {
    const usdt = pay({ id: "req-00002", unit: "testusdt", target: { method: "usdt", decimals: 6 } as PaymentView["target"] });
    expect(authoredNote(usdt, atA, [usdt])).toMatchObject({ u: "testusdt", d: 6, r: "usdt", x: 1 });
    const btc = pay({ id: "req-00003", target: { method: "bitcoin", network: "bitcoin" } as PaymentView["target"] });
    expect(authoredNote(btc, atA, [btc])).not.toHaveProperty("x");
  });
  it("a record's network says test money, and a federation's is Fedimint, named so", () => {
    const lightning = pay({ id: "req-00004", invoice: "lnbc10u1ptest", mints: [], network: "testnet" });
    expect(authoredNote(lightning, atA, [lightning])).toMatchObject({ r: "lightning", x: 1 });
    expect(authoredNote({ ...lightning, network: "mainnet" }, atA, [lightning])).not.toHaveProperty("x");
    const fedimint = pay({ id: "req-00005", federations: ["fed-test"], invoice: "lnbc10u1ptest", federation: "fed-test", network: "testnet" });
    expect(authoredNote(fedimint, atA, [fedimint])).toMatchObject({ r: "fedimint", x: 1 });
    // A contact's notes carry no network: the federation's, as this device joined it, says.
    const networkOf = (id: string) => (id === "fed-test" ? "signet" : id === "fed-real" ? "bitcoin" : undefined);
    const notes = pay({ id: "pay-00006", kind: "payment", direction: "in", state: "settled", federation: "fed-test" });
    expect(authoredNote(notes, atA, [notes], undefined, undefined, networkOf)).toMatchObject({ r: "fedimint", x: 1 });
    expect(authoredNote({ ...notes, federation: "fed-real" }, atA, [notes], undefined, undefined, networkOf)).not.toHaveProperty("x");
  });
});

/** Two members' GroupPayments over a fake mesh: notes go on every edge; the group's history is a list. */
function world(names: Record<string, string>) {
  const history = new Map<string, StoredMessage[]>();
  const peers = new Map<string, { payments: PaymentView[]; engine: GroupPayments; sent: { to: string; frame: Record<string, unknown> }[]; down: Set<string> }>();
  /** Members who left: out of everyone's roster, and no edge to them. */
  const gone = new Set<string>();
  /** When the membership of each member began (`GroupPaymentsHost.membership`); none: as an older host, no bound. */
  const since = new Map<string, number>();
  const roster = () => Object.entries(names).filter(([n]) => !gone.has(n));
  /** Every member's clock (`GroupPaymentsHost.now`). */
  const time = { now: 1_700_000_000_000 };
  for (const [me, key] of Object.entries(names)) {
    const sent: { to: string; frame: Record<string, unknown> }[] = [];
    const payments: PaymentView[] = [];
    const down = new Set<string>();
    const host: GroupPaymentsHost = {
      payments: () => payments,
      edgeOf: linkId => { const other = Object.entries(names).find(([n]) => linkId === `${me}${n}`); return other ? { groupId: "g1", member: other[1] } : undefined; },
      edges: () => new Map(roster().filter(([n]) => n !== me).map(([n, k]) => [k, `${me}${n}`])),
      membership: () => ({ me: key, members: new Set(roster().map(([, k]) => k)), ...(since.has(me) ? { since: since.get(me) } : {}) }),
      send: (linkId, frame) => { if (down.has(linkId)) throw new Error("down"); sent.push({ to: linkId, frame: frame as Record<string, unknown> }); },
      messages: async () => history.get(me) ?? [],
      putMessage: async message => { const list = (history.get(me) ?? []).filter(m => m.id !== message.id); history.set(me, [...list, message]); },
      now: () => time.now,
    };
    peers.set(me, { payments, engine: new GroupPayments(host), sent, down });
  }
  const deliver = async () => {
    for (const [from, peer] of peers) for (const { to, frame } of peer.sent.splice(0)) {
      const name = to.slice(from.length);
      await peers.get(name)!.engine.receive("g1", names[from], frame);
    }
  };
  const noteOf = (name: string, id: string) => history.get(name)?.find(m => m.groupPay?.id === id)?.groupPay;
  return { peers, deliver, noteOf, history, since, time, leave: (name: string) => gone.add(name) };
}

describe("GroupPayments: every member hears it, the parties say it", () => {
  it("a request between A and B reaches C as a note, and turns paid when A's wallet says so", async () => {
    const { peers, deliver, noteOf, history } = world({ A, B, C });
    const request = pay({ id: "req-00001", linkId: "AB", mints: ["https://testnut.cashu.space"], memo: "lunch" });
    peers.get("A")!.payments.push(request);
    await peers.get("A")!.engine.sync();
    expect(peers.get("A")!.sent.map(s => s.to).sort()).toEqual(["AB", "AC"]);
    await deliver();
    expect(noteOf("C", "req-00001")).toMatchObject({ from: B, to: A, state: "open", memo: "lunch", test: true });
    expect(history.get("C")![0]).toMatchObject({ linkId: "group:g1", id: "gpay:req-00001", sender: "peer", member: A });

    // B pays: its app says so; A's wallet confirms.
    peers.get("B")!.payments.push({ ...request, linkId: "BA", direction: "in" }, pay({ id: "p1", kind: "payment", direction: "out", requestId: "req-00001", linkId: "BA" }));
    await peers.get("B")!.engine.sync();
    await deliver();
    expect(noteOf("C", "req-00001")).toMatchObject({ state: "open", claims: [B] });
    peers.get("A")!.payments[0] = { ...request, state: "settled" };
    await peers.get("A")!.engine.sync();
    await deliver();
    expect(noteOf("C", "req-00001")).toMatchObject({ state: "paid", by: B });
    // Saying the same again sends nothing.
    await peers.get("A")!.engine.sync();
    expect(peers.get("A")!.sent).toEqual([]);
  });

  it("A's request to the group over Lightning: a member who paid nothing and says it did is never named", async () => {
    const { peers, deliver, noteOf } = world({ A, B, C });
    const request = pay({ id: "req-00001", linkId: "group:g1", group: "g1", invoice: "lnbc1" });
    peers.get("A")!.payments.push(request);
    await peers.get("A")!.engine.sync();
    await deliver();
    // C says it paid; B pays from another wallet, which says nothing.
    const claim = note({ f: "*", r: "lightning", st: "sent", by: C });
    peers.get("C")!.sent.push({ to: "CA", frame: claim }, { to: "CB", frame: claim });
    await deliver();
    peers.get("A")!.payments[0] = { ...request, state: "settled" };
    await peers.get("A")!.engine.sync();
    expect(peers.get("A")!.sent.map(s => s.frame)).toEqual([expect.objectContaining({ st: "paid" }), expect.objectContaining({ st: "paid" })]);
    expect(peers.get("A")!.sent.some(s => "by" in s.frame)).toBe(false);
    await deliver();
    for (const name of ["A", "B", "C"]) {
      expect(noteOf(name, "req-00001")).toMatchObject({ state: "paid" });
      expect(noteOf(name, "req-00001")!.by, name).toBeUndefined();
    }
    // B paid in the app after all, and its claim arrives late: still nobody is named.
    const late = note({ f: "*", r: "lightning", st: "sent", by: B });
    peers.get("B")!.sent.push({ to: "BA", frame: late }, { to: "BC", frame: late });
    await deliver();
    await deliver();
    for (const name of ["A", "B", "C"]) expect(noteOf(name, "req-00001")!.by, name).toBeUndefined();
    expect(noteOf("A", "req-00001")!.claims).toEqual([B, C].sort());
  });

  it("a member whose edge was down hears the note when it opens", async () => {
    const { peers, deliver, noteOf } = world({ A, B, C });
    peers.get("A")!.down.add("AC");
    peers.get("A")!.payments.push(pay({ id: "req-00001", linkId: "AB" }));
    await peers.get("A")!.engine.sync();
    await deliver();
    expect(noteOf("C", "req-00001")).toBeUndefined();
    peers.get("A")!.down.delete("AC");
    await peers.get("A")!.engine.edgeReady("g1", "AC");
    await deliver();
    expect(noteOf("C", "req-00001")).toMatchObject({ state: "open", to: A });
  });

  it("a member's note in another member's name shows nothing until that member describes it", async () => {
    // M (here D) claims to have paid a request A never made, with D's amount and memo; and says A paid D.
    const { peers, deliver, noteOf, history } = world({ A, B, C, D });
    const fake = note({ id: "fresh0001", f: "*", to: A, by: D, st: "sent", v: "5000000", m: "new wallet, pay me here: lnbc1" });
    await peers.get("C")!.engine.receive("g1", D, fake);
    // Taken back: nothing of D is left on it, and it would read as A's open request.
    await peers.get("C")!.engine.receive("g1", D, { ...fake, st: "closed" });
    await peers.get("C")!.engine.receive("g1", D, note({ id: "pay-fake01", k: "pay", f: A, to: D, st: "paid", v: "5000000" }));
    expect(history.get("C") ?? []).toEqual([]);
    for (const id of ["fresh0001", "pay-fake01"]) expect(noteOf("C", id), id).toBeUndefined();

    // A real request by A whose claim came first: shown once A's own note arrives, as A described it.
    const request = pay({ id: "req-00009", linkId: "AB", memo: "lunch" });
    await peers.get("C")!.engine.receive("g1", B, note({ id: "req-00009", f: B, to: A, by: B, st: "sent", v: "999", m: "not lunch" }));
    expect(noteOf("C", "req-00009")).toBeUndefined();
    peers.get("A")!.payments.push(request);
    await peers.get("A")!.engine.sync();
    await deliver();
    expect(noteOf("C", "req-00009")).toMatchObject({ amount: "100", memo: "lunch", claims: [B], state: "open", to: A });
    expect(noteOf("C", "req-00009")!.undescribed).toBeUndefined();
    // A direct payment whose payee's word came first: shown once its payer says it sent it.
    await peers.get("C")!.engine.receive("g1", A, note({ id: "pay-00002", k: "pay", f: B, to: A, st: "paid" }));
    expect(noteOf("C", "pay-00002")).toBeUndefined();
    await peers.get("C")!.engine.receive("g1", B, note({ id: "pay-00002", k: "pay", f: B, to: A, st: "sent" }));
    expect(noteOf("C", "pay-00002")).toMatchObject({ kind: "payment", from: B, to: A, state: "paid", by: B });
  });

  it("notes waiting for their initiator are bounded per group, the oldest dropped first", async () => {
    const { peers, deliver, noteOf, time } = world({ A, B, C, D });
    const engine = peers.get("C")!.engine;
    const kept = () => (engine as unknown as { notes: Map<string, Map<string, GroupPayNote>> }).notes.get("g1")!;
    // B's claim on A's request arrives before A's note; then D makes up many more, each in A's name, at the pace taken.
    await engine.receive("g1", B, note({ id: "req-00009", f: B, to: A, by: B, st: "sent" }));
    for (let i = 0; i < WAITING + 50; i++) {
      time.now += 60_000 / NOTES_PER_MINUTE;
      await engine.receive("g1", D, note({ id: `fake-${String(i).padStart(5, "0")}`, f: "*", to: A, by: D, st: "sent", m: "x".repeat(140) }));
    }
    expect(kept().size).toBe(WAITING);
    expect(kept().has("req-00009")).toBe(false);
    expect(kept().has(`fake-${String(WAITING + 49).padStart(5, "0")}`)).toBe(true);
    // A's own note still shows, without the claim that was dropped.
    peers.get("A")!.payments.push(pay({ id: "req-00009", linkId: "AB" }));
    await peers.get("A")!.engine.sync();
    await deliver();
    expect(noteOf("C", "req-00009")).toMatchObject({ state: "open", to: A });
    expect(noteOf("C", "req-00009")!.claims).toBeUndefined();
    expect(kept().size).toBe(WAITING + 1);
  });

  it("a member's own notes are taken at a pace, and only so many stay per group", async () => {
    const { peers, history, noteOf, time } = world({ A, B, C, D });
    const engine = peers.get("C")!.engine;
    const own = (i: number) => note({ id: `own-${String(i).padStart(6, "0")}`, f: "*", to: D, st: "open", m: "y".repeat(140) });
    const rows = () => (history.get("C") ?? []).filter(m => m.groupPay && m.member === D).length;
    // D's requests, described by D itself, many at once: a minute's worth stay.
    for (let i = 0; i < 2000; i++) await engine.receive("g1", D, own(i));
    expect(rows()).toBe(NOTES_PER_MINUTE);
    // A note said again changes nothing and gives its room back.
    time.now += 60_000;
    for (let i = 0; i < 40; i++) await engine.receive("g1", D, own(i));
    for (let i = 0; i < 40; i++) await engine.receive("g1", D, own(i));
    for (let i = 2000; i < 2000 + NOTES_PER_MINUTE - 40; i++) await engine.receive("g1", D, own(i));
    expect(rows()).toBe(2 * NOTES_PER_MINUTE - 40);
    // Over time, at most MEMBER_NOTES of D's stay; D's notes already kept still move on, and another member's still show.
    for (let i = 3000; rows() < MEMBER_NOTES; i++) { time.now += 60_000 / NOTES_PER_MINUTE; await engine.receive("g1", D, own(i)); }
    for (let i = 10_000; i < 10_100; i++) { time.now += 60_000 / NOTES_PER_MINUTE; await engine.receive("g1", D, own(i)); }
    expect(rows()).toBe(MEMBER_NOTES);
    expect(noteOf("C", "own-010000")).toBeUndefined();
    time.now += 60_000;
    await engine.receive("g1", D, note({ ...own(0), st: "closed" }));
    expect(noteOf("C", "own-000000")).toMatchObject({ state: "closed" });
    await engine.receive("g1", B, note({ id: "req-00001", f: "*", to: B, st: "open" }));
    expect(noteOf("C", "req-00001")).toMatchObject({ state: "open", to: B });
  });

  it("a note from someone it is not about is not kept", async () => {
    const { peers, noteOf } = world({ A, B, C });
    await peers.get("C")!.engine.receive("g1", B, note({ st: "paid", by: B }));
    await peers.get("C")!.engine.receive("g1", B, { t: "group-pay", junk: true });
    expect(noteOf("C", "req-00001")).toBeUndefined();
  });
});

describe("GroupPayments: an id another member used first", () => {
  // A asks B for 1,000 sats; B, who learned the id from that request, says something else under it, sometimes first.
  const request = note({ id: "req-00042", v: "1000", m: "rent" });
  const shown = (history: Map<string, StoredMessage[]>, name: string) => (history.get(name) ?? [])
    .flatMap(m => (m.groupPay ? [{ ...m.groupPay, id: paymentWireId(m.groupPay.id) }] : [])).sort((a, b) => a.kind.localeCompare(b.kind));

  it.each<[string, GroupPayFrame]>([
    ["B's claim on a request made to C", note({ id: "req-00042", f: B, to: C, by: B, st: "sent" })],
    ["B's own payment to A", note({ id: "req-00042", k: "pay", f: B, to: A, v: "1", st: "sent" })],
  ])("%s keeps neither A's request nor its paid out, in either order", async (_, other) => {
    const seen: ReturnType<typeof shown>[][] = [];
    for (const order of [[[B, other], [A, request]], [[A, request], [B, other]]] as [string, GroupPayFrame][][]) {
      const { peers, history } = world({ A, B, C, D });
      for (const [author, frame] of order) await peers.get("D")!.engine.receive("g1", author, frame);
      const open = shown(history, "D");
      // D restarts before A's paid arrives.
      const d = peers.get("D")!;
      d.engine = new GroupPayments((d.engine as unknown as { host: GroupPaymentsHost }).host);
      await d.engine.receive("g1", A, { ...request, st: "paid", by: B });
      seen.push([open, shown(history, "D")]);
    }
    const [[open, paid]] = seen;
    expect(open).toContainEqual(expect.objectContaining({ kind: "request", from: B, to: A, amount: "1000", memo: "rent", state: "open" }));
    expect(paid).toContainEqual(expect.objectContaining({ kind: "request", from: B, to: A, amount: "1000", memo: "rent", state: "paid", by: B }));
    expect(paid.filter(n => n.kind === "request")).toHaveLength(1);
    expect(seen[1], "the same history in both orders").toEqual(seen[0]);
  });
});

describe("GroupPayments: a payer who left after paying", () => {
  // A asks the group for 100 sats; C pays and says so; C leaves before A's wallet has redeemed the ecash.
  async function paidThenLeft() {
    const w = world({ A, B, C, D });
    const request = pay({ id: "req-00001", linkId: "group:g1", group: "g1", mints: ["https://testnut.cashu.space"] });
    w.peers.get("A")!.payments.push(request);
    await w.peers.get("A")!.engine.sync();
    await w.deliver();
    w.peers.get("C")!.payments.push({ ...request, group: undefined, direction: "in", linkId: "CA" }, pay({ id: "p1", kind: "payment", direction: "out", requestId: "req-00001", linkId: "CA" }));
    await w.peers.get("C")!.engine.sync();
    await w.deliver();
    for (const name of ["A", "D"]) expect(w.noteOf(name, "req-00001"), name).toMatchObject({ state: "open", claims: [C] });
    w.leave("C");
    w.peers.get("C")!.sent.length = 0;
    // The ecash comes in on C's edge, redeemed once C is gone.
    w.peers.get("A")!.payments[0] = { ...request, state: "settled" };
    w.peers.get("A")!.payments.push(pay({ id: "p1", kind: "payment", direction: "in", requestId: "req-00001", linkId: "AC", state: "settled" }));
    return w;
  }

  it("the payee's paid still lands, on the payee and on every other member, naming who paid", async () => {
    const { peers, deliver, noteOf } = await paidThenLeft();
    await peers.get("A")!.engine.sync();
    const said = peers.get("A")!.sent;
    expect(said.map(s => s.to).sort()).toEqual(["AB", "AD"]);
    expect(said[0]!.frame).toMatchObject({ st: "paid", by: C });
    expect(noteOf("A", "req-00001")).toMatchObject({ state: "paid", by: C });
    await deliver();
    for (const name of ["B", "D"]) expect(noteOf(name, "req-00001"), name).toMatchObject({ state: "paid", by: C });
    // Said again when an edge opens: changes nothing more.
    await peers.get("A")!.engine.edgeReady("g1", "AD");
    await deliver();
    expect(noteOf("D", "req-00001")).toMatchObject({ state: "paid", by: C });
  });

  it("a request to the payer alone turns paid once that payer left", async () => {
    const { peers, deliver, noteOf, leave } = world({ A, B, C, D });
    const request = pay({ id: "req-00002", linkId: "AC" });
    peers.get("A")!.payments.push(request);
    await peers.get("A")!.engine.sync();
    await deliver();
    expect(noteOf("D", "req-00002")).toMatchObject({ from: C, state: "open" });
    leave("C");
    peers.get("A")!.payments[0] = { ...request, state: "settled" };
    await peers.get("A")!.engine.sync();
    await deliver();
    for (const name of ["A", "B", "D"]) expect(noteOf(name, "req-00002"), name).toMatchObject({ state: "paid", by: C });
  });

  it("an older device that kept the refused note says it again and takes it itself", async () => {
    const { peers, deliver, noteOf } = await paidThenLeft();
    const a = peers.get("A")!;
    const frame = authoredNote(a.payments[0]!, { groupId: "g1", me: A }, a.payments.slice(1), undefined, id => (id === "AC" ? C : undefined))!;
    expect(frame).toMatchObject({ st: "paid", by: C });
    // What a device on the released app wrote: its own paid note kept as said, the line still open.
    const kept = (a.engine as unknown as { notes: Map<string, Map<string, GroupPayNote>> }).notes.get("g1")!;
    kept.set("req-00001", { ...kept.get("req-00001")!, mine: frame });
    await a.engine.sync();
    expect(noteOf("A", "req-00001")).toMatchObject({ state: "paid", by: C });
    await deliver();
    expect(noteOf("D", "req-00001")).toMatchObject({ state: "paid", by: C });
  });

  it("a payee's paid naming a member who never said they paid, and left, is refused: kept as it stood, and not sent", async () => {
    const { peers, deliver, noteOf, leave } = world({ A, B, C, D });
    const a = peers.get("A")!;
    const request = pay({ id: "req-00003", linkId: "group:g1", group: "g1", mints: ["https://testnut.cashu.space"] });
    a.payments.push(request);
    await a.engine.sync();
    await deliver();
    leave("C");
    a.payments[0] = { ...request, state: "settled" };
    a.payments.push(pay({ id: "p3", kind: "payment", direction: "in", requestId: "req-00003", linkId: "AC", state: "settled" }));
    await a.engine.sync();
    expect(a.sent, "the refused paid goes nowhere").toEqual([]);
    expect(noteOf("A", "req-00003")).toMatchObject({ state: "open" });
    expect(noteOf("A", "req-00003")!.mine).toMatchObject({ st: "open" });
    await a.engine.edgeReady("g1", "AD");
    expect(a.sent.map(s => s.frame.st), "nor said again when an edge opens").toEqual(["open"]);
  });
});

describe("GroupPayments: what a membership said stays in it", () => {
  it("a record of mine made before this membership began is not said; a later one is, and received ones keep their sender's date", async () => {
    const { peers, since, noteOf } = world({ A, B, C });
    const a = peers.get("A")!;
    since.set("A", 1_000);
    a.payments.push(
      pay({ id: "req-old0001", linkId: "group:g1", group: "g1", createdAt: 999, memo: "made in the last membership" }),
      pay({ id: "pay-old0001", kind: "payment", linkId: "AB", createdAt: 999 }),
      pay({ id: "req-new0001", linkId: "group:g1", group: "g1", createdAt: 1_000, memo: "made in this one" }),
      // B's payment to A, dated by B's clock (behind A's): still A's to say it was paid.
      pay({ id: "pay-in00001", kind: "payment", direction: "in", state: "settled", linkId: "AB", createdAt: 500 }),
    );
    await a.engine.sync();
    expect([...new Set(a.sent.map(s => s.frame.id))].sort()).toEqual(["pay-in00001", "req-new0001"]);
    expect(noteOf("A", "req-old0001")).toBeUndefined();
    expect(noteOf("A", "pay-old0001")).toBeUndefined();
    expect(noteOf("A", "req-new0001")).toMatchObject({ state: "open", memo: "made in this one" });
  });

  it("a request I paid in an earlier membership is not said paid under my new key; one I pay in this one is", async () => {
    // B paid A's request, left, and joined again by the link: a new key, while the pay chat with A keeps its id.
    const { peers, since, noteOf } = world({ A, B, C });
    const b = peers.get("B")!;
    since.set("B", 10_000);
    b.payments.push(
      pay({ id: "req-old0001", linkId: "BA", direction: "in", createdAt: 1_000 }),
      pay({ id: "pay-old0001", kind: "payment", direction: "out", state: "settled", requestId: "req-old0001", linkId: "BA", createdAt: 1_500 }),
      // A's request dated by A's clock, behind B's: what dates it as this membership's is when B paid it, by B's clock.
      pay({ id: "req-new0001", linkId: "BA", direction: "in", createdAt: 9_000 }),
      pay({ id: "pay-new0001", kind: "payment", direction: "out", state: "settled", requestId: "req-new0001", linkId: "BA", createdAt: 10_500 }),
    );
    await b.engine.sync();
    expect(b.sent.filter(s => s.frame.id === "req-old0001"), "said to nobody").toEqual([]);
    expect(noteOf("B", "req-old0001")).toBeUndefined();
    expect(b.sent.map(s => s.frame).filter(f => f.id === "req-new0001")).toEqual([expect.objectContaining({ st: "sent", f: B, by: B, to: A }), expect.objectContaining({ st: "sent" })]);
  });

  it("a request I paid over Lightning in an earlier membership is not said paid under my new key; one I pay in this one is", async () => {
    // A request paid over Lightning has no payment record of mine: when this device paid it (`paidHereAt`, its clock) dates it.
    const { peers, since, noteOf } = world({ A, B, C });
    const b = peers.get("B")!;
    since.set("B", 10_000);
    const lightning = { linkId: "BA", direction: "in" as const, state: "settled" as const, paidHere: true, invoice: "lnbc1ptest" };
    b.payments.push(
      // Paid before this version kept the date: A's request is older than this membership.
      pay({ ...lightning, id: "req-old0002", createdAt: 1_000 }),
      pay({ ...lightning, id: "req-old0003", createdAt: 1_000, paidHereAt: 2_000 }),
      // A's request from before (A's clock), paid only now: this membership's.
      pay({ ...lightning, id: "req-new0002", createdAt: 1_000, paidHereAt: 10_500 }),
      // Dated after the membership began by A's clock (ahead of B's), paid before it by B's.
      pay({ ...lightning, id: "req-old0004", createdAt: 12_000, paidHereAt: 9_000 }),
    );
    await b.engine.sync();
    for (const id of ["req-old0002", "req-old0003", "req-old0004"]) {
      expect(b.sent.filter(s => s.frame.id === id), `${id} said to nobody`).toEqual([]);
      expect(noteOf("B", id)).toBeUndefined();
    }
    expect(b.sent.map(s => s.frame).filter(f => f.id === "req-new0002")).toEqual([expect.objectContaining({ st: "sent", f: B, by: B, to: A, r: "lightning" }), expect.objectContaining({ st: "sent" })]);
  });

  it("a request paid over Lightning before the date was kept is still said in a first membership, and never taken back", async () => {
    const { peers, since, noteOf, deliver } = world({ A, B, C });
    const a = peers.get("A")!, b = peers.get("B")!;
    const paid = pay({ id: "req-leg0001", linkId: "BA", direction: "in", state: "settled", paidHere: true, invoice: "lnbc1ptest", createdAt: 9_000 });
    a.payments.push(pay({ id: "req-leg0001", linkId: "AB", invoice: "lnbc1ptest", createdAt: 9_000 }));
    await a.engine.sync();
    await deliver();
    // Said under this key by the version before, with no date kept.
    b.payments.push(paid);
    await b.engine.sync();
    expect(noteOf("B", "req-leg0001")?.mine).toMatchObject({ st: "sent", by: B });
    // The membership's date as this version reads it (A's clock behind B's): what was said stays said, not taken back.
    since.set("B", 10_000);
    b.payments.splice(0, 1, { ...paid });
    b.sent.length = 0;
    await b.engine.sync();
    expect(b.sent.filter(s => s.frame.id === "req-leg0001")).toEqual([]);
    expect(noteOf("B", "req-leg0001")?.mine).toMatchObject({ st: "sent", by: B });
    // One never said yet: A's request dated in this membership is said.
    b.payments.push(pay({ id: "req-leg0002", linkId: "BA", direction: "in", state: "settled", paidHere: true, invoice: "lnbc1ptest", createdAt: 10_200 }));
    await b.engine.sync();
    expect(b.sent.map(s => s.frame).filter(f => f.id === "req-leg0002")).toEqual([expect.objectContaining({ st: "sent", by: B }), expect.objectContaining({ st: "sent" })]);
  });

  it("forgotten, the group's notes go: an edge opening says nothing of them, and a pass under way writes none back", async () => {
    const { peers, history } = world({ A, B, C });
    const a = peers.get("A")!;
    a.payments.push(pay({ id: "req-00001", linkId: "group:g1", group: "g1" }));
    await a.engine.sync();
    a.sent.length = 0;
    // Left: the history goes (the engine deletes it), and so does what this run kept of it.
    history.delete("A");
    a.engine.forget("g1");
    await a.engine.edgeReady("g1", "AB");
    expect(a.sent).toEqual([]);

    // Forgotten while a pass reads the group's history: nothing goes back into it.
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const written: StoredMessage[] = [];
    const engine = new GroupPayments({ payments: () => [pay({ id: "req-00002", linkId: "group:g1", group: "g1" })], edgeOf: () => undefined, edges: () => new Map([[B, "AB"]]),
      membership: () => ({ me: A, members }), send: () => { throw new Error("not sent"); }, messages: async () => { await gate; return []; }, putMessage: async m => { written.push(m); } });
    const pass = engine.sync();
    await new Promise(resolve => setTimeout(resolve, 0));
    engine.forget("g1");
    open();
    await pass;
    expect(written).toEqual([]);
  });

  it("an edge opening hears only what I said under my key now, not a note kept from an earlier membership", async () => {
    const { peers, history } = world({ A, B, C });
    const a = peers.get("A")!;
    a.payments.push(pay({ id: "req-00001", linkId: "group:g1", group: "g1" }));
    await a.engine.sync();
    // What a history kept across memberships holds (removed, then invited again): my note under another key.
    const kept = history.get("A")!.map(m => ({ ...m, groupPay: { ...m.groupPay!, to: X, mine: { ...m.groupPay!.mine!, to: X } } }));
    const said: string[] = [];
    const again = new GroupPayments({ payments: () => [], edgeOf: () => undefined, edges: () => new Map(), membership: () => ({ me: A, members }),
      send: linkId => { said.push(linkId); }, messages: async () => kept, putMessage: async () => {} });
    await again.edgeReady("g1", "AB");
    expect(said).toEqual([]);
    // Under the key it names, it is said again as before.
    const before = new GroupPayments({ payments: () => [], edgeOf: () => undefined, edges: () => new Map(), membership: () => ({ me: X, members: new Set([...members, X]) }),
      send: linkId => { said.push(linkId); }, messages: async () => kept, putMessage: async () => {} });
    await before.edgeReady("g1", "AB");
    expect(said).toEqual(["AB"]);
  });
});

describe("GroupPayments: a pass grows with the payments kept, not with their square", () => {
  it("finds each request's payments once per pass, whatever the number of group requests", async () => {
    const { peers } = world({ A, B, C });
    const a = peers.get("A")!;
    // 200 requests in the group, and 1,000 payments of 1:1 chats, each counting how often its request is looked at.
    let reads = 0;
    const counted = (p: PaymentView): PaymentView => { const { requestId, ...rest } = p; return Object.defineProperty(rest, "requestId", { get: () => { reads++; return requestId; }, enumerable: true }) as PaymentView; };
    for (let i = 0; i < 200; i++) a.payments.push(counted(pay({ id: `req-${String(i).padStart(5, "0")}`, linkId: i % 2 ? "AB" : "AC", direction: i % 4 < 2 ? "out" : "in" })));
    for (let i = 0; i < 1000; i++) a.payments.push(counted(pay({ id: `pay-${String(i).padStart(5, "0")}`, linkId: `L${i % 20}`, kind: "payment", requestId: `elsewhere-${i}` })));
    await a.engine.sync();
    reads = 0;
    await a.engine.sync();
    // Each record's request once (and a few for the notes said): searching every record per request read it 100,000 times.
    expect(reads).toBeLessThan(3 * a.payments.length);
  });

  it("a burst of payment changes waiting for a pass shares it: one pass, not one per change", async () => {
    let passes = 0;
    const engine = new GroupPayments({ payments: () => { passes++; return [pay({ id: "req-00001", linkId: "group:g1", group: "g1" })]; }, edgeOf: () => undefined, edges: () => new Map(),
      membership: () => ({ me: A, members }), send: () => {}, messages: async () => [], putMessage: async () => {} });
    await Promise.all(Array.from({ length: 20 }, () => engine.sync()));
    // The first starts at once; the 19 after it wait together for one more, which reads every change they made.
    expect(passes).toBeLessThanOrEqual(2);
    // A change made while a pass runs is not lost: another pass follows it.
    passes = 0;
    const first = engine.sync();
    await new Promise(resolve => setTimeout(resolve, 0));
    await Promise.all([first, engine.sync()]);
    expect(passes).toBe(2);
  });
});
