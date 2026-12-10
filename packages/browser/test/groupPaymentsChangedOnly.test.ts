// covers: groups.payments.notes, groups.payments.member, groups.payments.group-request
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupPayments, type GroupPaymentsHost } from "../src/engine/groupPayments";
import type { GroupPayNote, PaymentView, StoredMessage } from "../src/shared/types";

/**
 * A pass says again only the records that may have changed since the last one (GroupPayments.author): what it says
 * must be what a pass over every record says, whatever changed in between.
 */

// A member key in its one canonical spelling: the last character carries four zero padding bits (WISP 02).
const key = (c: string) => c.repeat(51) + "y";
const ME = key("a");
/** A group of 11, and a small one. */
const ROSTERS: Record<string, string[]> = { g1: "bcdefghijk".split("").map(key), g2: "lmn".split("").map(key) };
const MINT = "https://testnut.cashu.space";

/** A seeded random source (mulberry32): the same sequence on every run. */
function random(seed: number) {
  let s = seed;
  const next = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! };
}

/** One device's payments, groups and edges, read by any number of GroupPayments, each with its own history and sends. */
class Device {
  payments: PaymentView[] = [];
  /** Per group I am in: who is in it, and when my membership began. */
  readonly groups = new Map<string, { members: Set<string>; since: number }>(Object.keys(ROSTERS).map(g => [g, { members: new Set([ME, ...ROSTERS[g]!]), since: 0 }]));
  /** Edge link → its group and the member at the other end. */
  readonly edges = new Map<string, { groupId: string; member: string }>(Object.entries(ROSTERS).flatMap(([g, keys]) => keys.map(k => [`${g}:${k}`, { groupId: g, member: k }] as const)));
  readonly networks = new Map<string, string>();

  side(every = false) {
    const history = new Map<string, Map<string, StoredMessage>>();
    const sent: [string, object][] = [];
    let written = 0;
    const host: GroupPaymentsHost = {
      payments: () => this.payments,
      edgeOf: linkId => this.edges.get(linkId),
      edges: groupId => new Map([...this.edges].filter(([, e]) => e.groupId === groupId).map(([linkId, e]) => [e.member, linkId])),
      // A new roster object at every ask, as the engine's (`paymentsMembership`).
      membership: groupId => { const g = this.groups.get(groupId); return g && { me: ME, members: new Set(g.members), since: g.since }; },
      send: (linkId, frame) => { sent.push([linkId, frame]); },
      messages: async groupId => [...(history.get(groupId)?.values() ?? [])],
      putMessage: async message => {
        const groupId = message.linkId.slice("group:".length);
        if (!history.has(groupId)) history.set(groupId, new Map());
        history.get(groupId)!.set(message.id, message);
        written++;
      },
      federationNetwork: federation => this.networks.get(federation),
    };
    const engine = new GroupPayments(host, every);
    const notes = () => (engine as unknown as { notes: Map<string, Map<string, GroupPayNote>> }).notes;
    return { engine, history, sent, notes, written: () => written };
  }
}

const record = (patch: Partial<PaymentView> & { id: string; linkId: string }): PaymentView => ({ kind: "payment", direction: "out", amount: 100, unit: "sat", state: "pending", createdAt: 1_000, ...patch });

describe("GroupPayments: a pass says only what changed, and the same as a pass over every record", () => {
  it("after a seeded random run of payment changes, notes received, members leaving and joining and groups forgotten, every pass", async () => {
    const r = random(9902);
    const device = new Device();
    const changedOnly = device.side(), everything = device.side(true);
    const sides = [changedOnly, everything];
    let n = 0, lateLinks = 0;
    const id = () => `pay-${String(++n).padStart(5, "0")}`;
    const groupIds = Object.keys(ROSTERS);
    const linkIn = (g: string) => `${g}:${r.pick(ROSTERS[g]!)}`;
    const groupOf = (p: PaymentView) => p.group ?? device.edges.get(p.linkId)?.groupId ?? r.pick(groupIds);
    const of = (test: (p: PaymentView) => boolean) => device.payments.filter(test);
    const tally: Record<string, number> = {};

    const steps: Record<string, () => Promise<void> | void> = {
      add: () => {
        const g = r.pick(groupIds), link = linkIn(g), base = { id: id(), amount: 100 + 10 * r.int(5), createdAt: r.int(2_000), ...(r.int(3) ? { memo: `m${r.int(9)}` } : {}) };
        const requestsIn = of(p => p.kind === "request" && p.direction === "in"), requestsOut = of(p => p.kind === "request" && p.direction === "out");
        const made: Record<string, () => PaymentView> = {
          groupRequest: () => record({ ...base, linkId: `group:${g}`, group: g, kind: "request", ...(r.int(2) ? { mints: [MINT] } : { invoice: "lnbc1" }) }),
          requestToMember: () => record({ ...base, linkId: link, kind: "request", mints: [MINT] }),
          requestFromMember: () => record({ ...base, linkId: link, kind: "request", direction: "in", mints: [MINT] }),
          paying: () => { const q = requestsIn.length ? r.pick(requestsIn) : undefined; return record({ ...base, linkId: q?.linkId ?? link, ...(q ? { requestId: q.id } : {}), state: r.pick(["pending", "settled"]) }); },
          paid: () => { const q = requestsOut.length ? r.pick(requestsOut) : undefined; return record({ ...base, linkId: q ? linkIn(groupOf(q)) : link, direction: "in", ...(q ? { requestId: q.id } : {}), state: "settled", mint: MINT }); },
          payment: () => record({ ...base, linkId: link, direction: r.pick(["in", "out"] as const), state: r.pick(["pending", "settled"]), mints: [MINT] }),
          chat: () => record({ ...base, linkId: "chat-1", kind: r.pick(["request", "payment"] as const) }),
          federation: () => record({ ...base, linkId: link, federation: "fed-1" }),
          late: () => record({ ...base, linkId: `late-${++lateLinks}`, mints: [MINT] }),
          alias: () => { const p = device.payments.length ? r.pick(device.payments) : undefined; return p ? { ...p, id: `${p.id.split(".")[0]}.x${r.int(9)}`, ...(r.int(2) ? { linkId: linkIn(groupOf(p)) } : {}) } : record({ ...base, linkId: link }); },
        };
        const kind = r.pick(Object.keys(made));
        tally[`add ${kind}`] = (tally[`add ${kind}`] ?? 0) + 1;
        const p = made[kind]!();
        if (!device.payments.some(x => x.id === p.id)) device.payments = [...device.payments, p];
      },
      change: () => {
        if (!device.payments.length) return;
        const i = r.int(device.payments.length), p = device.payments[i]!;
        const patch = r.pick<Partial<PaymentView>>([{ state: "settled" }, { state: "failed" }, { state: "reclaimed" }, { state: "pending" }, { paidHere: true, lightningPending: true }, { memo: `m${r.int(9)}` }, { mint: MINT }]);
        device.payments = device.payments.map((x, j) => (j === i ? { ...p, ...patch } : x));
      },
      remove: () => { if (device.payments.length) { const i = r.int(device.payments.length); device.payments = device.payments.filter((_, j) => j !== i); } },
      roster: () => {
        const name = r.pick(groupIds), g = device.groups.get(name), member = r.pick(ROSTERS[name]!);
        if (!g) return;
        if (g.members.has(member)) g.members.delete(member); else g.members.add(member);
      },
      forget: () => {
        const g = r.pick(groupIds), again = r.int(2) === 0;
        if (device.groups.has(g)) {
          for (const side of sides) { side.history.delete(g); side.engine.forget(g); }
          // Left, or switched to another group under its id at once: the same roster, a history that starts empty.
          if (again) device.groups.get(g)!.since = r.int(2_000); else device.groups.delete(g);
        } else device.groups.set(g, { members: new Set([ME, ...ROSTERS[g]!]), since: r.int(2_000) });
      },
      receive: async () => {
        const g = r.pick(groupIds), roster = ROSTERS[g]!;
        let author = r.pick(roster), frame: Record<string, unknown>;
        const p = device.payments.length && r.int(3) ? r.pick(device.payments) : undefined, edge = p && device.edges.get(p.linkId);
        const common = { t: "group-pay", v: String(100 + 10 * r.int(5)), u: "sat", d: 0, r: r.pick(["cashu", "lightning"]), ts: r.int(2_000) };
        if (p && (edge || p.group)) {
          // What the member at the other end (or any member, about a request to the group) says of one of my records.
          const peer = edge?.member ?? r.pick(roster), id = p.id.split(".")[0];
          author = peer;
          frame = { ...common, g: edge?.groupId ?? p.group, id, ...(p.kind === "request"
            ? (p.direction === "in" ? { k: "req", f: r.pick(["*", ME]), to: peer, st: r.pick(["open", "paid", "closed"]), ...(r.int(2) ? { by: ME } : {}) }
              : { k: "req", f: p.group ? "*" : peer, to: ME, st: r.pick(["sent", "closed"]), by: peer })
            : (p.direction === "out" ? { k: "pay", f: ME, to: peer, st: "paid" } : { k: "pay", f: peer, to: ME, st: r.pick(["sent", "closed"]) })) };
        } else {
          const req = r.int(2) === 0, to = r.pick([ME, author, ...roster]);
          frame = { ...common, g, id: `fresh-${r.int(20)}xx`, k: req ? "req" : "pay", f: req && r.int(2) ? "*" : r.pick([ME, author, ...roster]), to, st: r.pick(["open", "sent", "paid", "closed"]),
            ...(r.int(2) ? { by: r.pick([author, ...roster]) } : {}) };
        }
        for (const side of sides) await side.engine.receive(frame.g as string, author, frame);
      },
      network: () => { if (r.int(3)) device.networks.set("fed-1", r.pick(["bitcoin", "mutinynet"])); else device.networks.delete("fed-1"); },
      edge: () => { if (lateLinks) device.edges.set(`late-${1 + r.int(lateLinks)}`, { groupId: r.pick(groupIds), member: r.pick(ROSTERS.g2!) }); },
    };
    const weights: [string, number][] = [["add", 30], ["change", 30], ["remove", 2], ["roster", 4], ["forget", 2], ["receive", 20], ["network", 2], ["edge", 3]];
    const total = weights.reduce((s, [, w]) => s + w, 0);
    const choose = () => { let x = r.int(total); for (const [step, w] of weights) { if (x < w) return step; x -= w; } return "add"; };

    let sent = 0;
    for (let i = 0; i < 700; i++) {
      // Changes come one at a time or in bursts; a pass follows each.
      const burst = 1 + (r.int(4) === 0 ? r.int(4) : 0), done: string[] = [];
      for (let b = 0; b < burst; b++) { const step = choose(); done.push(step); tally[step] = (tally[step] ?? 0) + 1; await steps[step]!(); }
      for (const side of sides) await side.engine.sync();
      const at = `step ${i} (${done.join(", ")})`;
      sent += changedOnly.sent.length;
      expect(changedOnly.sent.splice(0), at).toEqual(everything.sent.splice(0));
      expect(changedOnly.history, at).toEqual(everything.history);
      expect(changedOnly.notes(), at).toEqual(everything.notes());
    }
    // The run went through every kind of change, and said plenty.
    for (const step of weights.map(([s]) => s)) expect(tally[step], step).toBeGreaterThan(0);
    expect(sent).toBeGreaterThan(300);
    expect(changedOnly.written()).toBeGreaterThan(100);
    expect(changedOnly.written()).toBe(everything.written());
  });

  it("a payment that answers my request names who paid, though the request itself did not change", async () => {
    const device = new Device();
    const { engine, history } = device.side();
    const request = record({ id: "req-00001", linkId: "group:g1", group: "g1", kind: "request", state: "settled", mints: [MINT] });
    device.payments = [request];
    await engine.sync();
    expect(history.get("g1")!.get("gpay:req-00001")!.groupPay).toMatchObject({ state: "paid" });
    expect(history.get("g1")!.get("gpay:req-00001")!.groupPay!.by).toBeUndefined();
    // The ecash that paid it shows up after (its record written later): only the payment changed.
    device.payments = [request, record({ id: "pay-00001", linkId: `g1:${ROSTERS.g1![2]}`, direction: "in", requestId: "req-00001", state: "settled", mint: MINT })];
    await engine.sync();
    expect(history.get("g1")!.get("gpay:req-00001")!.groupPay).toMatchObject({ state: "paid", by: ROSTERS.g1![2] });
  });

  it("a member joining says what could not be said while they were out, with no payment of theirs changing", async () => {
    const device = new Device();
    const { engine, history, sent } = device.side();
    const newcomer = ROSTERS.g1![0]!;
    device.groups.get("g1")!.members.delete(newcomer);
    device.payments = [record({ id: "req-00001", linkId: `g1:${newcomer}`, kind: "request", mints: [MINT] })];
    await engine.sync();
    expect(history.get("g1")?.size ?? 0, "a request to someone not in the group is not said").toBe(0);
    device.groups.get("g1")!.members.add(newcomer);
    // Only a 1:1 payment changes.
    device.payments = [...device.payments, record({ id: "pay-00001", linkId: "chat-1" })];
    await engine.sync();
    expect(history.get("g1")!.get("gpay:req-00001")!.groupPay).toMatchObject({ kind: "request", from: newcomer, to: ME, state: "open" });
    expect(sent.some(([, frame]) => (frame as { id?: string }).id === "req-00001")).toBe(true);
  });
});

describe("GroupPayments: a payment change costs the same whatever the number of group payments", () => {
  afterEach(() => vi.restoreAllMocks());

  /** One request's state flips, in a group of 11 with `size` payments: what its pass costs. */
  async function flip(size: number) {
    const device = new Device();
    const { engine, history } = device.side();
    const members = ROSTERS.g1!;
    device.payments = Array.from({ length: size }, (_, i) => record({ id: `pay-${String(i).padStart(6, "0")}`, linkId: `g1:${members[i % members.length]}`, kind: i % 3 ? "request" : "payment",
      direction: i % 2 ? "out" : "in", state: i % 3 ? "pending" : "settled", mints: [MINT], createdAt: i }));
    await engine.sync();
    // The notes that pass wrote are read once more by the next (a note another record shares may have moved): settled.
    await engine.sync();
    const i = device.payments.findIndex(p => p.kind === "request" && p.direction === "out");
    device.payments = device.payments.map((p, j) => (j === i ? { ...p, state: "settled" } : p));
    const stringify = vi.spyOn(JSON, "stringify");
    const started = performance.now();
    await engine.sync();
    const ms = performance.now() - started, calls = stringify.mock.calls.length;
    stringify.mockRestore();
    expect(history.get("g1")!.get(`gpay:${device.payments[i]!.id}`)!.groupPay).toMatchObject({ state: "paid" });
    return { calls, ms };
  }

  it("a request flipping to paid: the same work at 100, 1,000 and 5,000 group payments", async () => {
    const costs = [];
    for (const size of [100, 1_000, 5_000]) costs.push({ size, ...(await flip(size)) });
    console.info(costs.map(c => `${c.size}: ${c.calls} stringify, ${c.ms.toFixed(2)} ms`).join("; "));
    // Each record said again made two to four of them: 332, 3,332 and 16,664 before.
    for (const c of costs) expect(c.calls, `${c.size}`).toBeLessThanOrEqual(8);
    expect(new Set(costs.map(c => c.calls)).size).toBe(1);
  });
});
