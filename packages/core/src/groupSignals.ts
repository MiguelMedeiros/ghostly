import { fromBase64Url, toBase64Url } from "./bytes";
import { GROUP_ID, MEMBER_KEY } from "./groupCommits";
import type { Identity } from "./identity";
import { createRelayPayload, newerPacket, parseRelayPayload, RELAY_PAYLOAD_MAX_BYTES, type GhostRecord, type SignedPacket } from "./pkarr";
import { budgetRetryMs, isDiscoveryBudgetError, type PkarrRequestOptions, type PkarrTransport } from "./transport";

/**
 * Edge signaling through members (WISP 902 · Group Mesh § Signaling through members). An edge of a private group is a
 * paired link, and its presence, offer and answer are Pkarr packets: each costs relay requests, of which an app allows
 * itself 30 a minute per relay, and each is seen at the other end's next poll. A member that joins a group of eight
 * opens seven edges at once, and the admin reads the link's knocks meanwhile: the minute was spent before the edges
 * were up, and what was left waited for it to free (40 to 75 s for a fifth member on two relays, 2026-10-01).
 *
 * Two members about to open an edge usually both have an open link to a third: the admin that just admitted one of
 * them, any member both already reach. That member **carries** the packet: the very bytes a relay would store, signed
 * by the edge's key, which only the two ends can derive. The carrier can neither read nor forge it (to it, as to a
 * relay, it is an opaque signed blob), and the receiver takes it exactly as it takes a relay's answer. The relays still
 * get the packet, a moment later and only the newest one, so an edge that opens through members costs one publish
 * where it cost three and several reads.
 */

/** The `paired-groups` version an app announces when it carries and takes edge signaling through members. */
export const GROUP_VERSION_SIGNALS = 5;
export const GROUP_SIGNAL_FRAME = "group-signal" as const;
/**
 * How long a packet handed to carriers waits before it goes to the relays too. An edge that opens meanwhile publishes
 * its settled packet instead, and this one never goes; with nothing heard from the other end by then (its app is older,
 * or no member reaches both), the relays get it and the edge goes on as before, this much later, once.
 */
export const CARRIED_DEFER_MS = 1_500;
/** Carriers a packet is handed to at most: two members down at once is rare, and every copy costs the receiver a frame. */
export const SIGNAL_CARRIERS = 2;
/** Frames of one member a carrier passes on per minute: a member joining a group of 32 sends about a hundred. */
export const SIGNALS_PER_MINUTE = 240;
/**
 * How long after a carried packet came from the other end the way through members counts as known to work: its own
 * packets then wait before going to the relays (`CARRIED_DEFER_MS`).
 */
export const SIGNAL_PROVEN_MS = 10_000;
/**
 * How long a member keeps a frame it cannot pass on yet: the edge to whom it is for is often a moment from up (the
 * member was just admitted, or its app just came back and its edges open one after the other).
 */
export const SIGNAL_HOLD_MS = 5_000;
/** After a carried packet came from a member, mine goes back the same way at most this often. */
export const SIGNAL_REPLY_MS = 30_000;
/**
 * How far from this clock a carried packet's time may be. Signaling is live: an offer is answered within seconds or
 * given up. A member that kept another's old offer cannot hand it on later as if it were new; a packet from a clock
 * further off than this is left to the relays, as before.
 */
export const SIGNAL_FRESH_MS = 2 * 60_000;
const B64 = /^[A-Za-z0-9_-]+$/;
const MAX_B64 = Math.ceil(RELAY_PAYLOAD_MAX_BYTES * 4 / 3);

/** `p`: the relay payload (signature, timestamp, DNS packet) as a relay would take it. `h`: passed on once already. */
export interface GroupSignalFrame { t: typeof GROUP_SIGNAL_FRAME; g: string; to: string; from: string; p: string; h?: 1 }

export function groupSignalFrame(g: string, from: string, to: string, payload: Uint8Array, hop = false): GroupSignalFrame {
  return { t: GROUP_SIGNAL_FRAME, g, to, from, p: toBase64Url(payload), ...(hop ? { h: 1 as const } : {}) };
}

/** A well-formed `group-signal`, or null. Its packet is checked by whoever it is for (`CarriedTransport.accept`). */
export function readGroupSignal(raw: unknown): { g: string; to: string; from: string; payload: Uint8Array; hop: boolean } | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  if (f.t !== GROUP_SIGNAL_FRAME || typeof f.g !== "string" || !GROUP_ID.test(f.g)) return null;
  if (typeof f.to !== "string" || !MEMBER_KEY.test(f.to) || typeof f.from !== "string" || !MEMBER_KEY.test(f.from) || f.to === f.from) return null;
  if (typeof f.p !== "string" || f.p.length > MAX_B64 || !B64.test(f.p)) return null;
  if (f.h !== undefined && f.h !== 1) return null;
  try { return { g: f.g, to: f.to, from: f.from, payload: fromBase64Url(f.p), hop: f.h === 1 }; } catch { return null; }
}

export interface CarriedHooks {
  /**
   * Hands my packet for this edge to links that may pass it on. `taken`: how many took it (0: nobody could). `sure`:
   * one of them reaches the other end as far as anyone can tell (a link of the two of us beside the edge, or the
   * admin, which keeps an edge with everyone), so the relays can wait even before anything came back that way.
   */
  carry(payload: Uint8Array): { taken: number; sure: boolean };
  /** Whether `carry` would hand a packet to any link now (none: every member that could pass it on is away). */
  canCarry?(): boolean;
  /** The edge's own data link is open: it carries everything, and nothing is handed to anyone. */
  open(): boolean;
  /** A carried packet of the member's is here and no read is under way: look now. */
  look(): void;
  /**
   * Hands my packet to the member over this edge's own data link while it is open: false when it could not go (the
   * member's app takes no carried packets, or the link closed).
   */
  direct?(payload: Uint8Array): boolean;
  /** `CARRIED_DEFER_MS`, for tests. */
  deferMs?: number;
  /**
   * The date of the last packet an earlier transport of this edge signed (`lastDated`), before the edge started again:
   * mine are dated past it. Dated by the clock alone, the first packet of an edge started again in the same millisecond
   * (its WebRTC gave up, `edgeWithoutRtc`) was no newer than the last one, and a relay refused it (409).
   */
  after?: bigint;
}

/**
 * The Pkarr transport of one edge, with members carrying its packets beside the relays. Publishes under the edge's own
 * key and reads of the member's key go through it; anything else goes straight to the transport underneath.
 */
export class CarriedTransport implements PkarrTransport {
  /** My last packet while the edge is down: what a member that just became reachable is handed. */
  private mine: Uint8Array | null = null;
  /** The records `mine` holds, as members last took them, and when. */
  private handed: { said: string; at: number } | null = null;
  private lastTimestamp = 0n;
  /** The date each packet `stamp` signed carries: the relays' transport takes it rather than check the signature again. */
  private readonly dated = new WeakMap<Uint8Array, bigint>();
  /** My newest packet, wherever it went: what the edge hands the member over itself once it is ready (`linkReady`). */
  private newest: Uint8Array | null = null;
  /** The newest packet of the member's that came through a carrier, and the timestamp of the one a read last returned. */
  private carried: SignedPacket | null = null;
  private returned = -1n;
  /** The newest packet of the member's any read returned, from the relays or a carrier: nothing older is taken after it. */
  private seen = -1n;
  /** A read under way: resolved when a carried packet comes meanwhile. */
  private waiting: (() => void) | null = null;
  /** The records of a publish refused before they were signed, while nobody could carry them: signed when one can (`latest`). */
  private unsigned: { identity: Identity; records: GhostRecord[] } | null = null;
  /** The packet the relays have not got yet. */
  private pending: { identity: Identity; records: GhostRecord[]; payload: Uint8Array; options?: PkarrRequestOptions; timer: ReturnType<typeof setTimeout>; heardBefore: number; ended: Promise<"ended">; end: () => void } | null = null;
  /** How many carried packets of the member's came: a deferral that ends with none more says no member reaches it. */
  private heard = 0;
  /** When the last one came (`SIGNAL_PROVEN_MS`). */
  private heardAt = -Infinity;
  /** No member reached the other end: packets go to the relays at once until one does. */
  private quiet = false;
  private stopped = false;
  readonly publishPayload?: PkarrTransport["publishPayload"];
  readonly discovery?: PkarrTransport["discovery"];
  readonly subscribe?: PkarrTransport["subscribe"];
  readonly subscribeKey?: PkarrTransport["subscribeKey"];
  readonly networkChanged?: PkarrTransport["networkChanged"];
  readonly configure?: PkarrTransport["configure"];

  constructor(private readonly inner: PkarrTransport, private readonly myKey: string, private readonly peerKey: string, private readonly hooks: CarriedHooks) {
    this.lastTimestamp = hooks.after ?? 0n;
    if (inner.publishPayload) this.publishPayload = (key, payload, options) => inner.publishPayload!(key, payload, options);
    if (inner.discovery) this.discovery = () => inner.discovery!();
    if (inner.subscribe) this.subscribe = listener => inner.subscribe!(listener);
    if (inner.subscribeKey) this.subscribeKey = (key, onRecord, options) => inner.subscribeKey!(key, onRecord, options);
    if (inner.networkChanged) this.networkChanged = params => inner.networkChanged!(params);
    if (inner.configure) this.configure = options => inner.configure!(options);
    // No `publishHeld` for the link above: down, its packet goes through members whatever the relays say (`publish`).
  }

  describe(): { protocol: string; relays: string[] } { return this.inner.describe(); }

  async publish(identity: Identity, records: GhostRecord[], options?: PkarrRequestOptions): Promise<void> {
    if (this.stopped || identity.pubKeyZ32 !== this.myKey) return this.inner.publish(identity, records, options);
    this.drop();
    this.unsigned = null;
    // Up: the edge carries everything, and its packet on the relays (it is here, its offer is settled) is nothing
    // anyone waits for. It goes as a background write, behind the links that are signaling (a new offer of its own aside).
    if (this.hooks.open()) {
      const relayOptions = options?.signal ? options : { ...options, background: true };
      // No relay takes it now: refused before it is signed and dated, as a chat's (`RelayTransport.publishDated`); the
      // link tries again when the wait says. A hub at its budget signed ~450-670 edge packets a minute that never went
      // out, 8-10% of its busy CPU (agents#1573). Down, a packet is signed whatever the relays say: members carry it.
      const held = this.inner.publishHeld?.(identity.pubKeyZ32, relayOptions);
      if (held) throw held;
      this.mine = null;
      const payload = this.newest = this.stamp(identity, records);
      const published = this.toRelays(identity, records, payload, relayOptions);
      if (this.hooks.direct && this.inner.publishPayload) void published.then(() => this.handDirect(payload), () => { /* the link publishes again, and hands it then */ });
      return published;
    }
    // Down, and no member to hand it to: refused before it is signed when no relay takes it either, as when up. Its
    // records wait for a member that can carry them (`latest`). With every member away, 10 groups' 30 edges signed ~80
    // packets a minute that went nowhere.
    if (this.hooks.canCarry && !this.hooks.canCarry()) {
      const held = this.inner.publishHeld?.(identity.pubKeyZ32, options);
      if (held) { this.unsigned = { identity, records }; throw held; }
    }
    // The records members took a moment ago (`SIGNAL_REPLY_MS`), again: the link trying once more what the relays' budget
    // held back. Members have them: the relays get that very packet. Signed and handed again at each try, an edge to a
    // member who left sent two frames every few seconds that no member could pass on (35 KB a minute on an idle web app
    // with two such edges, bug hunt 2026-11-08). A member who can pass it on later is handed it then (`latest`).
    const said = JSON.stringify(records);
    if (this.mine && this.handed?.said === said && Date.now() - this.handed.at < SIGNAL_REPLY_MS) return this.toRelays(identity, records, this.mine, options);
    const payload = this.newest = this.stamp(identity, records);
    this.mine = payload;
    let carried = { taken: 0, sure: false };
    try { carried = this.hooks.carry(payload); } catch { /* nobody took it */ }
    this.handed = carried.taken ? { said, at: Date.now() } : null;
    // The relays wait only when the way through members is known to work, or as good as: a member that took the
    // packet may not reach the other end (after a restart, two members answering the same one each hold the other's
    // answer), and an answer held back for nothing is read a poll later.
    const proven = Date.now() - this.heardAt < SIGNAL_PROVEN_MS;
    if (!carried.taken || this.quiet || !(carried.sure || proven)) return this.toRelays(identity, records, payload, options);
    let end!: () => void;
    const ended = new Promise<"ended">(resolve => { end = () => resolve("ended"); });
    this.pending = { identity, records, payload, options, heardBefore: this.heard, ended, end, timer: setTimeout(() => this.flush(), this.hooks.deferMs ?? CARRIED_DEFER_MS) };
  }

  /**
   * My next packet for this edge, signed and dated: each newer than the last, as the relays' copy keeps them, and past
   * `after` (what a relay that refused one holds).
   */
  private stamp(identity: Identity, records: GhostRecord[], after = 0n): Uint8Array {
    const now = BigInt(Date.now()) * 1000n, floor = after > this.lastTimestamp ? after : this.lastTimestamp;
    this.lastTimestamp = now > floor ? now : floor + 1n;
    const payload = createRelayPayload(identity, records, this.lastTimestamp);
    this.dated.set(payload, this.lastTimestamp);
    return payload;
  }

  /** The date of the last packet this transport signed (0 for none): an edge started again dates its own past it. */
  lastDated(): bigint { return this.lastTimestamp; }

  /**
   * The relays get the very packet members carried or the edge itself handed over, byte for byte, where the transport
   * can put a payload signed here: a copy dated again by the relays' transport was a packet the member had not seen,
   * and its first read after this app said goodbye took it for a sign that the app was back already. It dialled: two
   * writes and fast looks for an app that was gone, and an offer left on the relays that this app could answer after
   * its restart and then wait 40 s for (7 of 16 goodbyes on the admin in the member-back runs, 1 of 16 on dev, 2026-10-03).
   */
  // `publishPayload` does not move `RelayTransport.nextTimestamp` for this key: a packet the relays' transport dates
  // later (the goodbye after `stop()`) is dated by its own clock, past this one unless both fall in one millisecond.
  // Signed here, it says its date (`signedAt`): about 200 ms a minute of a hub's CPU went to checking its own packets.
  // A relay holding a copy dated at or after it (409) gets the same records signed again past that copy (`redate`),
  // while this is still my newest packet.
  private toRelays(identity: Identity, records: GhostRecord[], payload: Uint8Array, options?: PkarrRequestOptions): Promise<void> {
    const signedAt = this.dated.get(payload);
    let current = payload;
    const redate = (after: bigint) => {
      if (this.newest !== current) return null;
      const again = this.stamp(identity, records, after);
      if (this.mine === current) this.mine = again;
      this.newest = current = again;
      return { payload: again, signedAt: this.lastTimestamp };
    };
    return this.inner.publishPayload
      ? this.inner.publishPayload(identity.pubKeyZ32, payload, signedAt === undefined ? options : { ...options, signedAt, redate })
      : this.inner.publish(identity, records, options);
  }

  /**
   * The packet the relays just took, handed to the member over the edge itself while it is up. An edge up reads nothing
   * from the relays until its slow look, so the member's app would otherwise meet that packet first after a goodbye.
   */
  private handDirect(payload: Uint8Array): void {
    if (this.stopped || !this.hooks.open()) return;
    try { this.hooks.direct?.(payload); } catch { /* it closed */ }
  }

  /**
   * The edge is up and the member's app takes carried packets: my newest packet goes over it. The one that went as the
   * edge opened (before its session was ready, so to the relays, or to members) is often one the member never read.
   * A packet it has already is dropped on its side.
   */
  linkReady(): void {
    if (this.newest && this.inner.publishPayload) this.handDirect(this.newest);
  }

  /** The deferred packet goes to the relays: the edge did not open meanwhile. Tried again while it is still the newest. */
  private flush(): void {
    const pending = this.pending;
    if (!pending || this.stopped) return;
    pending.end();
    // Nothing came back through a member: none reaches the other end (or its app does not take carried packets).
    if (this.heard === pending.heardBefore) this.quiet = true;
    this.toRelays(pending.identity, pending.records, pending.payload, pending.options).then(
      () => { if (this.pending === pending) this.pending = null; },
      error => {
        if (this.pending !== pending || this.stopped) return;
        pending.heardBefore = this.heard;
        pending.timer = setTimeout(() => this.flush(), isDiscoveryBudgetError(error) ? budgetRetryMs(error, 250, 4_000) : 4_000);
      });
  }

  private drop(): void {
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.end(); }
    this.pending = null;
  }

  async resolve(pubKeyZ32: string, options?: PkarrRequestOptions): Promise<SignedPacket | null> {
    if (pubKeyZ32 !== this.peerKey) return this.inner.resolve(pubKeyZ32, options);
    // One that came since the last read: that is the news, and it costs no request.
    if (this.carried && this.carried.timestampMicros > this.returned) return this.take(null);
    // Up, through packets members carried a moment ago: the relays hold nothing newer than what brought the edge up,
    // and the look a link takes right after it opens would be a request for nothing. The slow look of a connected
    // link, a minute on, asks them as before.
    if (this.carried && this.hooks.open() && Date.now() - this.heardAt < SIGNAL_PROVEN_MS) return this.take(null);
    let came!: () => void;
    const carried = new Promise<"carried">(resolve => { came = () => resolve("carried"); });
    this.waiting = came;
    try {
      // My packet is with members and not yet on the relays: the answer comes back the way it went, and a relay asked
      // now would only say it has nothing. The relays are read once that wait is over.
      if (this.pending && await Promise.race([carried, this.pending.ended]) === "carried") return this.take(null);
      const read = this.inner.resolve(pubKeyZ32, options).then(packet => ({ packet }), (error: unknown) => ({ error }));
      const first = await Promise.race([read, carried]);
      if (first === "carried") return this.take(null);
      if ("error" in first) {
        // The relays did not answer (their budget, an outage): what a member carried is what is known.
        if (this.carried) return this.take(null);
        throw first.error;
      }
      return this.take(first.packet);
    } finally {
      if (this.waiting === came) this.waiting = null;
    }
  }

  private take(read: SignedPacket | null): SignedPacket | null {
    if (this.carried) this.returned = this.carried.timestampMicros;
    const newest = newerPacket(read, this.carried);
    if (newest && newest.timestampMicros > this.seen) this.seen = newest.timestampMicros;
    return newest;
  }

  /**
   * A packet a member carried here. True when it is the member's (its signature holds under the edge's key), of now
   * (`SIGNAL_FRESH_MS`) and newer than any seen before, carried or read: the next read answers with it, at once.
   * `direct`: the member handed it over this edge itself while it was up (`CarriedHooks.direct`), which says nothing
   * about whether other members reach it.
   */
  accept(payload: Uint8Array, direct = false): boolean {
    if (this.stopped) return false;
    let packet: SignedPacket;
    try { packet = parseRelayPayload(this.peerKey, payload); } catch { return false; }
    const age = BigInt(Date.now()) * 1000n - packet.timestampMicros, fresh = BigInt(SIGNAL_FRESH_MS) * 1000n;
    if (age > fresh || age < -fresh || packet.timestampMicros <= this.seen) return false;
    if (this.carried && packet.timestampMicros <= this.carried.timestampMicros) return false;
    this.carried = packet;
    if (!direct) {
      this.heard++;
      this.heardAt = Date.now();
      this.quiet = false;
    }
    const waiting = this.waiting;
    this.waiting = null;
    if (waiting) waiting(); else this.hooks.look();
    return true;
  }

  /** My newest packet for this edge while it is down, for a member that can pass it on now; null once it is up. */
  latest(): Uint8Array | null {
    if (this.stopped || this.hooks.open()) return null;
    if (this.unsigned) {
      const { identity, records } = this.unsigned;
      this.unsigned = null;
      // Other records than the ones handed last: a publish of those must not send this packet (`handed`).
      this.handed = null;
      this.mine = this.newest = this.stamp(identity, records);
    }
    return this.mine;
  }

  /** The edge is going: nothing more is deferred or carried, and a last packet goes straight to the relays. */
  stop(): void {
    this.stopped = true;
    this.drop();
    this.mine = null;
    this.unsigned = null;
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.();
  }
}
