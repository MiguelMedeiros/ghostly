import { MEMBER_KEY, RateWindow } from "@ghostly/core";
import { isWorthlessMint } from "../shared/mints";
import { groupPayLineId } from "../shared/groupPayNotes";
import { paymentWireId } from "../shared/paymentIds";
import type { GroupPayFrame, GroupPayNote, GroupPayRail, GroupView, PaymentView, StoredMessage } from "../shared/types";

/**
 * Payments in a group (WISP 902 § Payments). The money, the invoice and the receipts travel only on the edge
 * between the two members, as they would on a 1:1 chat (the PaymentDesk does that part, with the edge's link as
 * the chat). What the rest of the group learns is a `group-pay` note, sent by each side about its own part over
 * every edge: who pays whom, how much, over what, and how it stands. A note is believed only from the member it
 * is about: the payee says a request is open or paid, the payer that it sent.
 */

const RAILS: readonly GroupPayRail[] = ["cashu", "lightning", "arkade", "bark", "bitcoin", "spark", "usdt", "fedimint"];
const STATES: readonly GroupPayNote["state"][] = ["open", "sent", "paid", "closed"];
/** How settled a note is: a note only ever moves forward, and paid is final. */
const RANK: Record<GroupPayNote["state"], number> = { open: 0, sent: 1, closed: 2, paid: 3 };
const ID = /^[A-Za-z0-9_-]{8,64}$/;
/** Notes of mine sent again to a member whose edge opens. */
const RESEND = 32;
/** Notes from others still waiting for their initiator, kept per group in memory only; the oldest go first. */
export const WAITING = 256;
/** Notes taken from one member of a group per minute; those that change nothing give their room back. */
export const NOTES_PER_MINUTE = 64;
/** Notes one member describes (its requests, its payments) kept per group: each is a line of the group's history. */
export const MEMBER_NOTES = 1000;
export const NOTE_ID = groupPayLineId;

/** A `group-pay` frame, strictly: anything else is dropped. */
export function parseGroupPay(raw: unknown, groupId: string): GroupPayFrame | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  if (f.t !== "group-pay" || f.g !== groupId || typeof f.id !== "string" || !ID.test(f.id)) return null;
  if (f.k !== "req" && f.k !== "pay") return null;
  if (typeof f.f !== "string" || !(MEMBER_KEY.test(f.f) || (f.f === "*" && f.k === "req"))) return null;
  if (typeof f.to !== "string" || !MEMBER_KEY.test(f.to) || f.to === f.f) return null;
  if (typeof f.v !== "string" || !/^[1-9]\d{0,17}$/.test(f.v)) return null;
  if (typeof f.u !== "string" || !/^[a-z]{1,12}$/.test(f.u)) return null;
  if (!Number.isInteger(f.d) || (f.d as number) < 0 || (f.d as number) > 18) return null;
  if (!RAILS.includes(f.r as GroupPayRail) || !STATES.includes(f.st as GroupPayNote["state"])) return null;
  if (!Number.isSafeInteger(f.ts)) return null;
  if (f.m !== undefined && (typeof f.m !== "string" || f.m.length > 140)) return null;
  if (f.by !== undefined && (typeof f.by !== "string" || !MEMBER_KEY.test(f.by))) return null;
  if ((f.x !== undefined && f.x !== 1) || (f.a !== undefined && f.a !== 1)) return null;
  return { t: "group-pay", g: groupId, id: f.id, k: f.k, f: f.f, to: f.to, v: f.v, u: f.u, d: f.d as number, r: f.r as GroupPayRail,
    ...(f.x ? { x: 1 as const } : {}), ...(f.m ? { m: f.m as string } : {}), ...(f.a ? { a: 1 as const } : {}), ts: f.ts as number, st: f.st as GroupPayNote["state"], ...(f.by ? { by: f.by as string } : {}) };
}

/**
 * Whether `author` may say this. A request's state (open, paid, closed) is the payee's to say; a member who paid
 * it says so about itself (`sent`, `by` = itself), and takes that back (`closed`) when its payment came back. A
 * payment without a request: the payer says it sent it (or took it back), the payee that it was paid. Whoever a
 * note names must be in the group, but for the payee's `paid` naming a payer who left since: `known` (the note so
 * far) shows that payer was in the group when a note naming it was believed (its own `sent`, or the request or
 * payment made with it as the payer).
 */
export function mayAuthor(frame: GroupPayFrame, author: string, members: ReadonlySet<string>, known?: GroupPayNote): boolean {
  const left = (key: string) => frame.st === "paid" && author === frame.to && !!known && (known.from === key || (key === frame.by && !!known.claims?.includes(key)));
  const named = (key: string) => members.has(key) || left(key);
  if (!members.has(author) || !members.has(frame.to) || (frame.f !== "*" && !named(frame.f)) || (frame.by && !named(frame.by))) return false;
  if (frame.by && (frame.by === frame.to || (frame.f !== "*" && frame.by !== frame.f))) return false;
  if (frame.k === "req") {
    if (author === frame.to) return frame.st !== "sent";
    return (frame.st === "sent" || frame.st === "closed") && author === frame.by && (frame.f === "*" || frame.f === author);
  }
  if (frame.st === "paid") return author === frame.to;
  return (frame.st === "sent" || frame.st === "closed") && author === frame.f;
}

const fieldsOf = (frame: GroupPayFrame): Omit<GroupPayNote, "state" | "by" | "claims" | "mine"> => ({
  id: frame.id, kind: frame.k === "req" ? "request" : "payment", from: frame.f, to: frame.to, amount: frame.v, unit: frame.u, decimals: frame.d, rail: frame.r,
  ...(frame.x ? { test: true } : {}), ...(frame.m ? { memo: frame.m } : {}), ...(frame.a ? { ask: true } : {}), createdAt: frame.ts,
});

/**
 * Whether `author`'s `frame` may count for the note kept so far: one about another payment under the same id never
 * does. Who pays is the note's too: a request made to one member is claimed by that member alone, and a member who did
 * not know a request was made to the group claims it as itself. A request nobody described yet takes any claim: the
 * payee's description keeps only those that fit (mergeGroupPay).
 */
const believed = (current: GroupPayNote | undefined, frame: GroupPayFrame, author: string, members: ReadonlySet<string>): boolean =>
  mayAuthor(frame, author, members, current) && (!current || (current.kind === (frame.k === "req" ? "request" : "payment") && current.to === frame.to
    && (current.from === frame.f || (frame.k === "req" && (!!current.undescribed || (current.from === "*" && author !== frame.to))))));

/**
 * The note after `author` said `frame`, or undefined when that changes nothing (or may not be believed). What a
 * payment is (who, how much, over what) is its initiator's to say: the payee's for a request, the payer's for a
 * payment; anyone else's description only stands in until the initiator's arrives. States only move forward.
 */
export function mergeGroupPay(current: GroupPayNote | undefined, frame: GroupPayFrame, author: string, members: ReadonlySet<string>): GroupPayNote | undefined {
  if (!believed(current, frame, author, members)) return undefined;
  const initiator = frame.k === "req" ? frame.to : frame.f;
  const fields = fieldsOf(frame);
  let next: GroupPayNote = current ? { ...current } : { ...fields, state: "open", ...(author === initiator ? {} : { undescribed: true as const }) };
  // Until the initiator's own note arrives, a claim's description stands in for it, on this device only: a note
  // still `undescribed` stays out of the group's history (GroupPayments.write), so no member is shown asking for or
  // sending what another member made up in their name.
  if (author === initiator) next = (({ undescribed: _, ...rest }) => rest)({ ...next, ...fields });
  // A request made to one member: only that member's claim, of those that came before the payee's note, stays.
  if (author === initiator && next.from !== "*" && next.claims?.some(k => k !== next.from)) {
    const claims = next.claims.filter(k => k === next.from);
    next = claims.length ? { ...next, claims } : (({ claims: _, ...rest }) => rest)(next);
  }
  if (frame.k === "req" && author !== frame.to) {
    // A payer's word about its own payment: a claim, not the request's state.
    const claims = frame.st === "sent" ? [...new Set([...(next.claims ?? []), author])].sort() : (next.claims ?? []).filter(k => k !== author);
    next = claims.length ? { ...next, claims } : (({ claims: _, ...rest }) => rest)(next);
  } else if (RANK[frame.st] > RANK[next.state]) next = { ...next, state: frame.st };
  if (frame.st === "paid" && frame.by) next = { ...next, by: frame.by };
  // An invoice does not say who paid it, so nobody's word names who did: a member's claim stays a claim, and a payee
  // that names someone (an older app took a lone claim for the payer) is not believed.
  if (next.from === "*" && next.rail === "lightning" && next.by) next = (({ by: _, ...rest }) => rest)(next);
  if (next.state === "paid" && next.from !== "*" && !next.by) next = { ...next, by: next.from };
  return JSON.stringify(next) === JSON.stringify(current) ? undefined : next;
}

/** Whose note it is: the payee's for a request, the payer's for a payment. */
const initiatorOf = (note: Pick<GroupPayNote, "kind" | "from" | "to">): string => (note.kind === "request" ? note.to : note.from);

/**
 * The note `initiator` describes under `id`, and where it is kept. An id is its initiator's to choose, and any member
 * who learned it can say something else under it first; so each initiator's note under an id is its own: the first
 * kept goes by the id, another member's by `<id>.<initiator>` (a `.` is never in an id on the wire). `current` reads
 * as the id itself, as `mergeGroupPay` compares it.
 */
function noteFor(notes: ReadonlyMap<string, GroupPayNote>, id: string, initiator: string): { key: string; current: GroupPayNote | undefined } {
  const alias = `${id}.${initiator}`, held = notes.get(id);
  const key = notes.has(alias) || (held && initiatorOf(held) !== initiator) ? alias : id;
  const note = notes.get(key);
  return { key, current: note && key !== id ? { ...note, id } : note };
}

/**
 * Where a desk record sits in a group, if it does: the group, and the member at the other end (none for a request to all).
 * `since`: when my membership there began, by this device's clock (`GroupPaymentsHost.membership`), when the host says.
 */
export interface Placement { groupId: string; me: string; peer?: string; since?: number }

const federationOf = (p: PaymentView): string | undefined => p.federation ?? p.federations?.[0];
/** A request's `mint` is where its invoice was paid in (a Cashu mint's Lightning, `onLightningPaid`), not how it was asked. */
const railOf = (p: PaymentView): GroupPayRail =>
  p.target ? (p.target.method === "cashu" ? "cashu" : p.target.method) : federationOf(p) ? "fedimint"
    : p.invoice && !p.mints?.length && (p.kind === "request" || !p.mint) ? "lightning" : "cashu";
/** Test money as the chat's bubble reads it (paymentIsTest): a target's chain, else the record's network, else a Fedimint federation's network, else its mints. */
const testOf = (p: PaymentView, federationNetwork: (federation: string) => string | undefined): boolean => {
  if (p.target) return p.target.method === "cashu" ? p.target.network === "cashu-test" : p.target.method === "usdt" ? p.unit === "testusdt" : p.target.network !== "bitcoin";
  if (p.network) return p.network === "testnet";
  const federation = federationOf(p);
  if (federation) { const network = federationNetwork(federation); return !!network && network !== "bitcoin"; }
  return p.mint ? isWorthlessMint(p.mint) : p.mints?.length ? p.mints.every(isWorthlessMint) : false;
};

/**
 * Whether an invoice this device paid (`paidHere`) was paid in the membership `at` is in: a request I paid in an earlier
 * one under this id (left, and joined again by the link: the pay chat keeps its id) has no payment record of mine for
 * `placement` to date, and said now it would name my new key as its payer. When I paid it is this device's clock, as
 * the membership's date is; the request's own date is its sender's. A record paid before that was kept: paid in this
 * membership when I said so already under my key now (never taken back), else when its sender dated it in it.
 */
const paidHereNow = (p: PaymentView, at: Placement, said: boolean): boolean =>
  at.since === undefined || (p.paidHereAt !== undefined ? p.paidHereAt >= at.since : said || p.createdAt >= at.since);

/**
 * What this device says about one of its own payments in a group, or null when it says nothing (not a group's,
 * or nothing to say yet). `all` is the desk records to find a request's payments in (and whether this device paid it):
 * every record, or only that request's.
 */
export function authoredNote(p: PaymentView, at: Placement, all: readonly PaymentView[], current?: GroupPayNote, memberOf: (linkId: string) => string | undefined = () => undefined,
  federationNetwork: (federation: string) => string | undefined = () => undefined): GroupPayFrame | null {
  const base = { t: "group-pay" as const, g: at.groupId, id: paymentWireId(p.id), v: String(p.amount), u: p.unit, d: p.target?.method === "usdt" ? p.target.decimals ?? 6 : 0, r: railOf(p),
    ...(testOf(p, federationNetwork) ? { x: 1 as const } : {}), ...(p.memo ? { m: p.memo.slice(0, 140) } : {}), ...(p.ask ? { a: 1 as const } : {}), ts: p.createdAt };
  if (p.kind === "request" && p.direction === "out") {
    // Mine to be paid: open until paid, and who paid it when my wallet knows (ecash comes in on the payer's edge);
    // never from a member's claim, which is only its word. Only ecash that could have settled it names its payer: in full,
    // from the mint it was settled in, never notes (a group's request names no federation).
    const from = p.group ? "*" : at.peer;
    if (!from) return null;
    const payment = all.find(x => x.kind === "payment" && x.direction === "in" && x.requestId === p.id && x.state === "settled"
      && !x.federation && x.amount >= p.amount && (!p.mint || x.mint === p.mint));
    const by = !p.group ? from : payment ? memberOf(payment.linkId) : undefined;
    const st = p.state === "settled" ? "paid" : p.state === "failed" || p.state === "reclaimed" ? "closed" : "open";
    return { ...base, k: "req", f: from, to: at.me, st, ...(st === "paid" && by ? { by } : {}) };
  }
  if (!at.peer) return null;
  if (p.kind === "request" && p.direction === "in") {
    // Someone's request: I say I paid it once my payment is out (ecash sent, a reviewed payment, an invoice paid
    // here), and take that back when it came back. Nothing while I have not paid it.
    const said = current?.mine?.k === "req" && current.mine.by === at.me && current.mine.st === "sent";
    const paid = (p.paidHere && (p.lightningPending || p.state === "settled") && paidHereNow(p, at, said))
      || all.some(x => x.kind === "payment" && x.direction === "out" && x.requestId === p.id && (x.state === "pending" || x.state === "settled"));
    if (!paid && !said) return null;
    return { ...base, k: "req", f: current && current.from === "*" ? "*" : at.me, to: at.peer, st: paid ? "sent" : "closed", by: at.me };
  }
  // A payment that answers a request is said through the request, above.
  if (p.kind === "payment" && p.requestId) return null;
  if (p.kind === "payment" && p.direction === "out") return { ...base, k: "pay", f: at.me, to: at.peer, st: p.state === "failed" || p.state === "reclaimed" ? "closed" : "sent" };
  if (p.kind === "payment" && p.direction === "in" && p.state === "settled") return { ...base, k: "pay", f: at.peer, to: at.me, st: "paid" };
  return null;
}



export interface GroupPaymentsHost {
  /** Every payment record this device keeps. */
  payments(): PaymentView[];
  /** The group and member of an edge link. */
  edgeOf(linkId: string): { groupId: string; member: string } | undefined;
  /** Member key → edge link id, for the edges of a group that exist. */
  edges(groupId: string): Map<string, string>;
  /**
   * My member key in a group, and who is in it; undefined when I am not in it. `since`: when this membership began
   * here (`paymentsMembership`), so that what I made in an earlier one under the same id is not said in this one.
   */
  membership(groupId: string): { me: string; members: ReadonlySet<string>; since?: number } | undefined;
  /** Sends on an edge; throws when it is down. */
  send(linkId: string, frame: object): void;
  /** The group's history, for the notes already kept. */
  messages(groupId: string): Promise<StoredMessage[]>;
  /** Writes (or rewrites) a line of the group's history. */
  putMessage(message: StoredMessage): Promise<void>;
  /** The network of a federation this device joined ("bitcoin" for real money), for a record that names only its federation. */
  federationNetwork?(federation: string): string | undefined;
  /** This device's clock, for the pace of each member's notes; Date.now when none. */
  now?(): number;
}

/**
 * What GroupPayments needs of a group's view: my key and who is in it while I am an active member, and when this
 * membership began here (the group's row is made anew when I create it, am invited or join by its link, and goes
 * when I leave or forget it).
 */
export function paymentsMembership(view: Pick<GroupView, "status" | "myKey" | "members" | "createdAt"> | undefined): { me: string; members: ReadonlySet<string>; since: number } | undefined {
  return view?.status === "active" && view.myKey ? { me: view.myKey, members: new Set(view.members.map(m => m.key)), since: view.createdAt } : undefined;
}

/** The keys a note of mine names: one of them is mine as the member I was when I said it. */
const named = (frame: GroupPayFrame): string[] => [frame.f, frame.to, ...(frame.by ? [frame.by] : [])];

/** How many notes of `notes` `member` described: the lines of the group's history in its name. */
const described = (notes: ReadonlyMap<string, GroupPayNote>, member: string): number => {
  let count = 0;
  for (const note of notes.values()) if (!note.undescribed && initiatorOf(note) === member) count++;
  return count;
};

/** What the last pass saw of one record (`GroupPayments.author`): what it was, and where it sat. */
interface Seen {
  view: PaymentView;
  /** Its id on the wire: its note's, in the group it sits in. */
  wire: string;
  /** The federation whose network alone says whether it is test money (`testOf`), if one does. */
  federation?: string;
  /** Where it sat (`placement`): none when in no group I am in. */
  groupId?: string;
  me?: string;
  peer?: string;
  /** Its note there, as `<group> <wire id>`. */
  note?: string;
  /** The pass that last saw it in the desk. */
  pass: number;
}

const sameMembers = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every(k => b.has(k));
/** Adds `id` under `key` in `map`, or takes it out (and the key once empty). */
const index = (map: Map<string, Set<string>>, key: string | undefined, id: string, add: boolean): void => {
  if (key === undefined) return;
  const ids = map.get(key);
  if (add) { if (ids) ids.add(id); else map.set(key, new Set([id])); return; }
  if (ids?.delete(id) && !ids.size) map.delete(key);
};

export class GroupPayments {
  private readonly notes = new Map<string, Map<string, GroupPayNote>>();
  /** Per group, the ids of others' notes still `undescribed`, oldest first. */
  private readonly waiting = new Map<string, Set<string>>();
  /** Per `<group>\n<member>`, the notes taken from that member lately (`receive`). */
  private readonly paces = new Map<string, RateWindow>();
  /** Counts the groups forgotten (`forget`): a pass under way asks again whether it is still in a group. */
  private forgotten = 0;
  /** Per group, how many times it was forgotten in this run: notes read from its history before that are not kept. */
  private readonly ends = new Map<string, number>();
  private queue = Promise.resolve();
  /** A `sync` pass queued and not started yet, while nothing was queued after it. */
  private waitingPass?: Promise<void>;
  /**
   * A pass says again only what may have changed since the last one (`author`): a record that is another object now,
   * one that sits elsewhere, the requests and payments that name each other, and a note written or dropped since. Every
   * record was said again on every payment change: 30-60 ms with 5,000 group payments, to find the one that changed.
   */
  private readonly seen = new Map<string, Seen>();
  /** Per request id, the records the last pass saw answer it (`requestId`). */
  private readonly answering = new Map<string, Set<string>>();
  /** Per note (`Seen.note`), the records the last pass saw under it: one alias of a payment reads what another wrote. */
  private readonly sharing = new Map<string, Set<string>>();
  /** Per group, who was in it at the last pass: whoever joins or leaves changes what may be said of every payment in it. */
  private readonly rosters = new Map<string, ReadonlySet<string>>();
  /** Per federation a record names, its network at the last pass. */
  private readonly networks = new Map<string, string | undefined>();
  /** Notes written or dropped since the last pass began, as `<group> <wire id>`: what a record says reads its note. */
  private touched = new Set<string>();
  /** The next pass says every record: the first of this run, after a group was forgotten, or after a pass failed. */
  private everything = true;
  private passes = 0;

  /** `every`: each pass says every record again, as the first of a run does (what the tests hold the others to). */
  constructor(private readonly host: GroupPaymentsHost, private readonly every = false) {}

  /**
   * A `group-pay` frame from the member an edge is pinned to. Past `NOTES_PER_MINUTE` from one member, the rest are
   * dropped (each member says its notes again when an edge opens); one that changes nothing gives its room back. A member
   * that describes `MEMBER_NOTES` in a group already adds no more there.
   */
  receive(groupId: string, author: string, raw: unknown): Promise<void> {
    return this.run(async () => {
      const frame = parseGroupPay(raw, groupId), membership = this.host.membership(groupId);
      if (!frame || !membership) return;
      const paceKey = `${groupId}\n${author}`;
      let pace = this.paces.get(paceKey);
      if (!pace) this.paces.set(paceKey, pace = new RateWindow(NOTES_PER_MINUTE, 60_000, () => this.host.now?.() ?? Date.now()));
      if (!pace.take()) return;
      const notes = await this.load(groupId);
      const { key, current } = noteFor(notes, frame.id, frame.k === "req" ? frame.to : frame.f);
      const next = mergeGroupPay(current, frame, author, membership.members);
      if (!next) { pace.giveBack(); return; }
      // A note the member describes now for the first time: one more line of the group's history in its name.
      if (!next.undescribed && (!current || current.undescribed) && described(notes, author) >= MEMBER_NOTES) return;
      await this.write(groupId, membership.me, { ...next, id: key }, notes);
    });
  }

  /** Says what changed about this device's own payments in groups. The engine calls it whenever payments change. */
  sync(): Promise<void> {
    // A pass still waiting, last in line, reads the payments when it starts: it says this change too. Twenty saves in a
    // row each queueing its own pass took 370 ms with 3,000 group payments, to say nothing new.
    if (this.waitingPass) return this.waitingPass;
    const pass = this.run(() => { if (this.waitingPass === pass) this.waitingPass = undefined; return this.author(); });
    this.waitingPass = pass;
    return pass;
  }

  /** An edge came up: the member hears again what I said lately, in case it missed it. */
  edgeReady(groupId: string, linkId: string): Promise<void> {
    return this.run(async () => {
      const me = this.host.membership(groupId)?.me;
      if (!me) return;
      // Only what I said as the member I am now: a note kept from an earlier membership under this id names my old key.
      const mine = [...(await this.load(groupId)).values()].filter(n => n.mine && named(n.mine).includes(me)).sort((a, b) => b.createdAt - a.createdAt).slice(0, RESEND);
      for (const note of mine.reverse()) { try { this.host.send(linkId, note.mine!); } catch { return; } }
    });
  }

  /**
   * A group left or forgotten here (its history went with it; switching to another group under its id forgets it
   * first): what this run kept of its notes goes too. A later membership under the same id, mine again by its link or
   * another group's, starts with none of them.
   */
  forget(groupId: string): void {
    this.notes.delete(groupId);
    this.waiting.delete(groupId);
    for (const key of this.paces.keys()) if (key.startsWith(`${groupId}\n`)) this.paces.delete(key);
    this.ends.set(groupId, (this.ends.get(groupId) ?? 0) + 1);
    this.forgotten++;
    this.everything = true;
  }

  private run(task: () => Promise<void>): Promise<void> {
    // Anything queued after a waiting pass is not seen by it: the next change queues a pass of its own.
    this.waitingPass = undefined;
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  private async author(): Promise<void> {
    const all = this.host.payments();
    // Once per group per pass: a device may keep many payments, in few groups.
    const known = new Map<string, ReturnType<GroupPaymentsHost["membership"]>>();
    const rostersChanged = new Set<string>();
    let forgotten = this.forgotten;
    const membership = (groupId: string) => {
      // A group left while this pass ran: asked again, so nothing more is said in it.
      if (forgotten !== this.forgotten) { known.clear(); forgotten = this.forgotten; }
      if (!known.has(groupId)) {
        const m = this.host.membership(groupId), before = this.rosters.get(groupId);
        known.set(groupId, m);
        if (m && before && !sameMembers(before, m.members)) rostersChanged.add(groupId);
        if (m) this.rosters.set(groupId, m.members);
      }
      return known.get(groupId);
    };
    const every = this.every || this.everything, touched = this.touched;
    this.everything = false;
    this.touched = new Set();
    try {
      const changed = this.changed(all, membership, rostersChanged, touched);
      if (!every && !changed.size) return;
      await this.say(all, every ? undefined : changed, membership);
    } catch (error) {
      // Whatever this pass did not get to is said by the next one.
      this.everything = true;
      throw error;
    }
  }

  /**
   * The records the last pass saw otherwise, by id: another object, gone, or sitting elsewhere; in a group whose roster
   * changed; naming a federation whose network changed; whose note was written or dropped since (`touched`); and the
   * requests and payments these name, both ways (a request says who paid it from its payments).
   */
  private changed(all: readonly PaymentView[], membership: GroupPaymentsHost["membership"], rostersChanged: ReadonlySet<string>, touched: ReadonlySet<string>): Set<string> {
    const pass = ++this.passes, changed = new Set<string>();
    const edges = new Map<string, ReturnType<GroupPaymentsHost["edgeOf"]>>();
    const edgeOf = (linkId: string) => { if (!edges.has(linkId)) edges.set(linkId, this.host.edgeOf(linkId)); return edges.get(linkId); };
    const networksChanged = new Set<string>(), asked = new Set<string>();
    const answer = (requestId: string | undefined, id: string, add: boolean) => {
      if (!requestId) return;
      if (!add) changed.add(requestId);
      index(this.answering, requestId, id, add);
    };
    let present = 0;
    for (const p of all) {
      let seen = this.seen.get(p.id);
      if (seen?.view !== p) {
        if (seen) answer(seen.view.requestId, p.id, false);
        else this.seen.set(p.id, seen = { view: p, wire: paymentWireId(p.id), pass: 0 });
        seen.view = p;
        seen.federation = !p.target && !p.network ? federationOf(p) : undefined;
        answer(p.requestId, p.id, true);
        changed.add(p.id);
      }
      if (seen.pass !== pass) { seen.pass = pass; present++; }
      const at = this.placement(p, membership, edgeOf);
      if (seen.groupId !== at?.groupId || seen.me !== at?.me || seen.peer !== at?.peer) {
        const note = at && `${at.groupId} ${seen.wire}`;
        if (note !== seen.note) { index(this.sharing, seen.note, p.id, false); index(this.sharing, note, p.id, true); }
        Object.assign(seen, { groupId: at?.groupId, me: at?.me, peer: at?.peer, note });
        changed.add(p.id);
      }
      if (seen.note && touched.has(seen.note)) changed.add(p.id);
      if (seen.federation && !asked.has(seen.federation)) {
        asked.add(seen.federation);
        const network = this.host.federationNetwork?.(seen.federation);
        if (this.networks.has(seen.federation) && this.networks.get(seen.federation) !== network) networksChanged.add(seen.federation);
        this.networks.set(seen.federation, network);
      }
    }
    if (present !== this.seen.size) {
      for (const [id, seen] of this.seen) {
        if (seen.pass === pass) continue;
        this.seen.delete(id);
        answer(seen.view.requestId, id, false);
        index(this.sharing, seen.note, id, false);
      }
    }
    if (rostersChanged.size || networksChanged.size) {
      for (const [id, seen] of this.seen) {
        if ((seen.groupId && rostersChanged.has(seen.groupId)) || (seen.federation && networksChanged.has(seen.federation))) changed.add(id);
      }
    }
    for (const id of [...changed]) {
      const requestId = this.seen.get(id)?.view.requestId;
      if (requestId) changed.add(requestId);
      for (const answerId of this.answering.get(id) ?? []) changed.add(answerId);
    }
    return changed;
  }

  /** Says what this device says about `only` of its records (every one when none), in the order the desk keeps them. */
  private async say(all: readonly PaymentView[], only: ReadonlySet<string> | undefined, membership: GroupPaymentsHost["membership"]): Promise<void> {
    // Another record under the note of one said now reads it as written: said too when it was, before its turn.
    const sharing = new Set<string>();
    if (only) for (const id of only) { const note = this.seen.get(id)?.note; for (const other of (note && this.sharing.get(note)) || []) if (!only.has(other)) sharing.add(other); }
    const saidNow = (id: string) => !only || only.has(id) || sharing.has(id);
    // A request's payments, found once per pass: each request searching every record made a pass with 1,000 group
    // requests among 5,000 payments take 32 ms, on every payment change.
    const answers = new Map<string, PaymentView[]>(), saying: PaymentView[] = [];
    for (const x of all) {
      // A payment of mine pays a request in this membership only if it was made in it (`placement`): one from an earlier
      // membership under this id (left, and joined again by the link: the pay chat keeps its id) would be said as paid
      // by my new key.
      if (x.requestId && saidNow(x.requestId) && (x.direction !== "out" || this.placement(x, membership))) { const list = answers.get(x.requestId); if (list) list.push(x); else answers.set(x.requestId, [x]); }
      if (saidNow(x.id)) saying.push(x);
    }
    for (const p of saying) {
      if (sharing.has(p.id) && !this.touched.has(this.seen.get(p.id)?.note ?? "")) continue;
      const at = this.placement(p, membership);
      if (!at) continue;
      const notes = await this.load(at.groupId);
      // Mine to describe when I made it; else the member at the other end's (a request it made, a payment it sent).
      const { key, current } = noteFor(notes, paymentWireId(p.id), p.direction === "out" ? at.me : at.peer ?? at.me);
      const frame = authoredNote(p, at, answers.get(p.id) ?? [], current, linkId => this.host.edgeOf(linkId)?.member, federation => this.host.federationNetwork?.(federation));
      if (!frame) continue;
      const members = membership(at.groupId)!.members;
      // What my own merge refuses is neither kept as said nor sent: every member would refuse it too, and say it
      // again when an edge opens. Said already, it is still merged once more: an older app kept it unmerged.
      if (!believed(current, frame, at.me, members)) continue;
      const next = mergeGroupPay(current, frame, at.me, members);
      if (!next && JSON.stringify(frame) === JSON.stringify(current?.mine)) continue;
      const merged = next ?? current;
      if (!merged) continue;
      if (!(await this.write(at.groupId, at.me, { ...merged, id: key, mine: frame }, notes))) continue;
      for (const linkId of this.host.edges(at.groupId).values()) { try { this.host.send(linkId, frame); } catch { /* sent again when that edge opens */ } }
    }
  }

  private placement(p: PaymentView, membership: GroupPaymentsHost["membership"], edgeOf: GroupPaymentsHost["edgeOf"] = linkId => this.host.edgeOf(linkId)): Placement | undefined {
    // What I made before this membership began was made in an earlier one under the same id (left, forgotten, or
    // another group's): said now, it would come back under my new key, to members who never were in it. Only my own
    // records go by this: their date is this device's clock, as the membership's is; a received one bears its sender's.
    const current = (m: ReturnType<GroupPaymentsHost["membership"]>) => !!m && !(p.direction === "out" && m.since !== undefined && p.createdAt < m.since);
    const since = (m: NonNullable<ReturnType<GroupPaymentsHost["membership"]>>) => (m.since !== undefined ? { since: m.since } : {});
    if (p.group) { const m = membership(p.group); return current(m) ? { groupId: p.group, me: m!.me, ...since(m!) } : undefined; }
    const edge = edgeOf(p.linkId);
    if (!edge) return undefined;
    const m = membership(edge.groupId);
    return current(m) ? { groupId: edge.groupId, me: m!.me, peer: edge.member, ...since(m!) } : undefined;
  }

  private async load(groupId: string): Promise<Map<string, GroupPayNote>> {
    let notes = this.notes.get(groupId);
    if (!notes) {
      const ends = this.ends.get(groupId);
      notes = new Map((await this.host.messages(groupId)).filter(m => m.groupPay).map(m => [m.groupPay!.id, m.groupPay!]));
      // Forgotten while its history was read: what was read belongs to nobody now, and `write` keeps none of it.
      if (this.ends.get(groupId) === ends) this.notes.set(groupId, notes);
    }
    return notes;
  }

  /**
   * Keeps `note` in `notes` (the group's, as `load` gave them) and in the group's history; false when the group was
   * forgotten since they were loaded: nothing goes back into a history that is gone.
   */
  private async write(groupId: string, me: string, note: GroupPayNote, notes: Map<string, GroupPayNote>): Promise<boolean> {
    if (this.notes.get(groupId) !== notes) return false;
    notes.set(note.id, note);
    this.touched.add(`${groupId} ${paymentWireId(note.id)}`);
    // Nothing removes a note nobody described, and any member can make up fresh ones: at most WAITING of them stay.
    // Mine are not counted (my own payments bound them), so others' cannot push them out.
    let waiting = this.waiting.get(groupId);
    if (note.undescribed && !note.mine) {
      if (!waiting) this.waiting.set(groupId, waiting = new Set());
      waiting.add(note.id);
      for (const id of waiting) { if (waiting.size <= WAITING) break; waiting.delete(id); notes.delete(id); this.touched.add(`${groupId} ${paymentWireId(id)}`); }
    } else waiting?.delete(note.id);
    // Shown once the member it is about described it; what others said about it waits here until then.
    if (note.undescribed) return true;
    const initiator = initiatorOf(note);
    await this.host.putMessage({ linkId: `group:${groupId}`, id: NOTE_ID(note.id), text: summary(note), sender: initiator === me ? "me" : "peer", member: initiator,
      timestamp: note.createdAt, via: "datalink", groupPay: note });
    return true;
  }
}

/** A plain line for previews and old views; the group page draws the note itself. */
function summary(note: GroupPayNote): string {
  const amount = note.decimals ? `${note.amount} base units of ${note.unit}` : `${Number(note.amount).toLocaleString()} ${note.test ? "test sats" : "sats"}`;
  return note.kind === "request" ? `⚡ Requested ${amount}` : `⚡ Sent ${amount}`;
}
