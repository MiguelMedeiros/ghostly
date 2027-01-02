import type { DiscoveryStatus } from "./relayBreaker";
import type { Identity } from "./identity";
import type { GhostRecord, SignedPacket } from "./pkarr";
import type { RelayPushCallback, WatchKeyOptions } from "./relaySubscribe";
import type { TurnConditions, TurnSourceAnswer, TurnSourcePut } from "./turnRead";

/**
 * How a Ghostly peer reaches Pkarr. Desktop talks to the Mainline DHT directly
 * through the Rust client; browsers cannot open UDP sockets, so they go through
 * Pkarr relays. Both end up in the same DHT and see each other's packets.
 */
/**
 * `background`: a request that can wait (a periodic look at a shared record, not a link's
 * signaling). A transport with a request budget spends only part of it on these, so they never
 * starve the links; one without ignores it.
 */
/**
 * `urgent`: a signal is due any moment (a link polling fast). A transport with more than one relay may
 * ask a second one when the first had nothing new: relays behind one name do not all serve a fresh
 * packet at the same moment.
 */
/**
 * `group`: a group's request (its edges' signaling, a knock, a community's shared records). A transport with a
 * request budget keeps the last part of each minute for a 1:1 chat it had to hold back; one without ignores it.
 */
/** What changed in how discovery goes: a relay tripped (left alone), or one answered again. */
export type DiscoveryChange = "tripped" | "recovered";

/**
 * `door`: a community's records that open edges: the knock bell the door reads, a hub's lobby and the beacon it reads
 * and writes, and a member's request in a hub's lobby. Background requests, but not held to the small share while a
 * link signals (`BACKGROUND_WHILE_SIGNALING`): the door admitting one person opens links that signal, and the next
 * person's knock would wait for them (2026-09-28). When a hub's app is killed, the edges to it dial it again and look
 * fast for a while, on the hub left and on its members alike: on CLI daemons the hub left got 2 of 24 beacon writes
 * through in 90 s (its entry went stale, and members it should have carried became hubs), and the members' requests
 * in its lobby went out 40 s after they asked (2026-10-03).
 * A hub's reads say `door` only while someone is coming in (`Communities.doorBusy`): otherwise they give way like any
 * background read, and an app that was a hub of several communities left its edges' signaling the share (2026-10-13).
 *
 * `signal`: a link's WebRTC signaling, what its contact waits for: the write of a new offer or answer, or a read for
 * the answer while this side's offer is out, or the reads of a DHT-only contact's mailbox once it shows it is leaving,
 * up to three while it still says DHT only (the live link waits on them). A 1:1 chat's may go a little over the relay's minute
 * (`SIGNALING_ALLOWANCE_SHARE` in relay.ts).
 */
export interface PkarrRequestOptions {
  background?: boolean; urgent?: boolean; group?: boolean; door?: boolean; signal?: boolean;
  /**
   * A community door's read of its knock bell, whether someone is coming in or not (`Communities.answerKnocks`): it goes
   * before the other background requests, within a share of each relay's minute (`KNOCK_BELL_SHARE` in relay.ts).
   */
  bell?: boolean;
  /**
   * A read for a contact that went away from a live session and has not shown itself back (`LinkSession.watchPeer`), or
   * a write while a link watches for one: what that contact, back, reads first.
   */
  watch?: boolean;
  /**
   * A 1:1 chat's read of a contact that went away from a live session within `DEPARTED_READ_MS` (link.ts): an app that
   * restarts publishes its offer then. So is a chat's read of the mailbox of a contact on DHT only, this side not, out of
   * the background (`DhtDelivery.departedRead`): its envelope saying it left is what the live link waits on. A few may go
   * over the relay's minute (`DEPARTED_READS` in relay.ts).
   */
  departed?: boolean;
  /**
   * A 1:1 chat's read of an invite this side made, while its joiner is due (`AWAITING_PEER_MS` in link.ts) and has not
   * shown: the joiner's knock is read there. A few may go over the relay's minute (`AWAITED_READS` in relay.ts).
   */
  awaited?: boolean;
  /**
   * A 1:1 chat on screen that is not live: its reads, and the write of its offer or answer. The other chats' signaling
   * leaves it part of what may go over the relay's minute (`FRONT_ALLOWANCE_SHARE` in relay.ts).
   */
  front?: boolean;
  /**
   * A read of a contact that was live when this app last ran, made before any read of it this run was answered
   * (`LinkSessionOptions.resumed`): the link's offer waits on it. A group edge's goes on the edges' floor
   * (`GROUP_SIGNALING_ALLOWANCE_SHARE` in relay.ts).
   */
  resume?: boolean;
  /**
   * A community member's way back to its group while it has no edge up there (`Communities.wayBack`): its readings of the
   * beacon and its request in a hub's lobby. Its own small allowance past the relay's minute (`WAY_BACK_SHARE` in
   * relay.ts), not the edges' signaling's.
   */
  back?: boolean;
  /**
   * `publishPayload` only: the payload was signed in this process, dated so (a group edge's, `CarriedTransport`). Its
   * signature is not checked again on the way to the relays, as `RelayTransport.putSigned`'s is not.
   */
  signedAt?: bigint;
  /**
   * `publishPayload` only, with `signedAt`: the same records signed again, dated past `after` (what a relay that answered
   * 409 holds under the key); null when a newer packet of the key took over. The relays' transport puts that one at
   * once rather than leave the relay's copy in place until the next publish (`RelayTransport.publishPayload`).
   */
  redate?: (after: bigint) => { payload: Uint8Array; signedAt: bigint } | null;
}

/**
 * `transport` with `extra` added to every request's options: a group's edges say `group` so. The optional methods
 * stay optional (a caller reads `configure` as "the DHT is reached directly").
 */
export function withRequestOptions(transport: PkarrTransport, extra: PkarrRequestOptions): PkarrTransport {
  const wrapped: PkarrTransport = {
    publish: (identity, records, options) => transport.publish(identity, records, { ...options, ...extra }),
    resolve: (pubKeyZ32, options) => transport.resolve(pubKeyZ32, { ...options, ...extra }),
    describe: () => transport.describe(),
  };
  if (transport.publishPayload) wrapped.publishPayload = (pubKeyZ32, payload, options) => transport.publishPayload!(pubKeyZ32, payload, { ...options, ...extra });
  if (transport.discovery) wrapped.discovery = () => transport.discovery!();
  if (transport.subscribe) wrapped.subscribe = (listener) => transport.subscribe!(listener);
  if (transport.networkChanged) wrapped.networkChanged = (params) => transport.networkChanged!(params);
  if (transport.readAnsweredAt) wrapped.readAnsweredAt = (pubKeyZ32) => transport.readAnsweredAt!(pubKeyZ32);
  if (transport.readHeldBackFor) wrapped.readHeldBackFor = (pubKeyZ32) => transport.readHeldBackFor!(pubKeyZ32);
  if (transport.publishHeld) wrapped.publishHeld = (pubKeyZ32, options) => transport.publishHeld!(pubKeyZ32, { ...options, ...extra });
  if (transport.onServerTime) wrapped.onServerTime = (listener) => transport.onServerTime!(listener);
  if (transport.configure) wrapped.configure = (options) => transport.configure!(options);
  if (transport.turnRead) wrapped.turnRead = (pubKeyZ32, options) => transport.turnRead!(pubKeyZ32, options);
  if (transport.turnPut) wrapped.turnPut = (pubKeyZ32, payload, conditions) => transport.turnPut!(pubKeyZ32, payload, conditions);
  if (transport.turnWarm) wrapped.turnWarm = () => transport.turnWarm!();
  if (transport.forget) wrapped.forget = (keys) => transport.forget!(keys);
  if (transport.subscribeKey) wrapped.subscribeKey = (pubKeyZ32, onRecord, options) => transport.subscribeKey!(pubKeyZ32, onRecord, options);
  if (transport.close) wrapped.close = () => transport.close!();
  return wrapped;
}

/**
 * A request the transport held back to stay within a request budget, its own or a relay's rate limit: nothing went
 * out, and the same request goes through once the budget frees one, in about `retryInMs`. A wait, never a failure:
 * whoever publishes tries again then, and says nothing is wrong meanwhile.
 */
export class DiscoveryBudgetError extends Error {
  declare readonly code: "discovery-budget";
  declare readonly retryInMs: number;
  constructor(retryInMs: number, message = "Discovery request budget reached; retry shortly") {
    // Made at every request the budget holds, thousands a minute with many contacts away, and never a failure: no
    // stack, which took a tenth of such a daemon's CPU. Where the engine has no such limit (Firefox), as it was.
    const errors = Error as { stackTraceLimit?: number };
    const limit = errors.stackTraceLimit;
    if (typeof limit === "number") errors.stackTraceLimit = 0;
    try { super(message); } finally { if (typeof limit === "number") errors.stackTraceLimit = limit; }
    this.code = "discovery-budget";
    this.retryInMs = retryInMs;
    this.name = "DiscoveryBudgetError";
  }
}

/** Whether `error` is a request the budget held back (`DiscoveryBudgetError`), also from another copy of this module. */
export function isDiscoveryBudgetError(error: unknown): error is DiscoveryBudgetError {
  return error instanceof DiscoveryBudgetError || (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "discovery-budget"
    && typeof (error as { retryInMs?: unknown }).retryInMs === "number");
}

/**
 * A publish no relay took (`RelayTransport`), saying whether one of them may hold the packet all the same. Not
 * `mayBeStored` only when every relay was not asked now (its budget, its rate limit, its breaker, its network
 * cooldown), answered that it did not take it (a 4xx), or could not be reached before the request went (a refused
 * connection or a name that does not resolve, where the runtime says so: Node does, a browser does not), or when there
 * is no relay at all. A relay that did not answer in time, dropped the connection, or answered with a server error
 * may have stored it. The message is the publish's usual one. `askedAgainInMs`: every relay refused it here without
 * being asked (`RelayTransport.refusedEverywhere`), and the first of them is asked again in that long; a try before
 * then is refused the same way.
 */
export class PublishFailedError extends Error {
  readonly code = "publish-failed";
  constructor(message: string, readonly mayBeStored: boolean, readonly askedAgainInMs?: number) { super(message); }
}

/** How long until a publish that every relay refused without being asked could go (`PublishFailedError.askedAgainInMs`), also from another copy of this module; 0 when unknown. */
export function publishAskedAgainIn(error: unknown): number {
  if (typeof error !== "object" || error === null || (error as { code?: unknown }).code !== "publish-failed") return 0;
  const wait = (error as { askedAgainInMs?: unknown }).askedAgainInMs;
  return typeof wait === "number" && Number.isFinite(wait) && wait > 0 ? wait : 0;
}

/**
 * Whether `error` is a publish that went nowhere (`PublishFailedError` with `mayBeStored` false), also from another
 * copy of this module. Anything else (a timeout, the DHT's own failure beside the relays', a Desktop's error in
 * words) may have left this device.
 */
export function publishedNowhere(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "publish-failed"
    && (error as { mayBeStored?: unknown }).mayBeStored === false;
}

/**
 * A publish Ghostly Desktop's Rust relay client held back, as it says it in words (`pkarr_network.rs`
 * `publish_failure`: "Publish held back on every relay…; retry in N ms: …"), as the `DiscoveryBudgetError` it is: every
 * relay held the packet back for its rate limit, or held it back beside relays left alone for failing, and nothing failed
 * now. Anything else is returned as it came.
 */
export function heldBackError(error: unknown): unknown {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  const wait = /^Publish held back [^;]*; retry in (\d+) ms/.exec(text);
  return wait ? new DiscoveryBudgetError(Number(wait[1]), text) : error;
}

/** When to try again after the budget held a request back: when it frees one, but never sooner than `min` nor later than `max`. */
export function budgetRetryMs(error: DiscoveryBudgetError, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(error.retryInMs) ? error.retryInMs : max));
}

/**
 * A server's own time: the `Date` header (ms, to the second) of its answer to a request that went out at `sent` and
 * came back at `received`, both by this device's clock. `source` names the server (a relay's origin), never a key.
 */
export interface ServerTime { source: string; date: number; sent: number; received: number }

export interface PkarrTransport {
  publish(identity: Identity, records: GhostRecord[], options?: PkarrRequestOptions): Promise<void>;
  /**
   * Puts a relay payload signed elsewhere, byte for byte (a did:dht document: its own record names and
   * a sequence number in seconds). A transport without it cannot publish one.
   */
  publishPayload?(pubKeyZ32: string, payload: Uint8Array, options?: PkarrRequestOptions): Promise<void>;
  /**
   * Most recent packet known for this key, or null when nothing is published. `keptOnFailure` false: a read nothing
   * answered throws `RelaysFailedError` with the packet known before, rather than handing it back as the answer.
   */
  resolve(pubKeyZ32: string, options?: PkarrRequestOptions, keptOnFailure?: boolean): Promise<SignedPacket | null>;
  describe(): { protocol: string; relays: string[] };
  /** How reads go and how each relay is doing, for the connection panel; absent where nothing is known. */
  discovery?(): DiscoveryStatus;
  /**
   * Called when that changes in a way worth showing (a relay trips or recovers), with `"recovered"` when a relay
   * answered again after failing: links then look and publish at once rather than at their pace. Returns the unsubscribe.
   */
  subscribe?(listener: (change?: DiscoveryChange) => void): () => void;
  /**
   * The device changed networks (back online): what was learnt about failing relays is forgotten, and links look again.
   * `returned`: the app is back in front on the same network; what is still up (a pushed stream) stays as it is.
   */
  networkChanged?(params?: { returned?: boolean }): void;
  /**
   * When the network last answered a read of this key (this clock), whatever it answered. A `resolve` may hand back a
   * copy it kept (the budget held the read, every relay was resting, the same key was read a moment ago): a caller
   * that reasons from "the record did not have this at my last read" asks this to know the read was one. Absent
   * where the transport cannot say; such a caller then takes no read for one.
   */
  readAnsweredAt?(pubKeyZ32: string): number | undefined;
  /**
   * How long the budget still holds back a read of this key, when its last read was held back and answered from a kept
   * copy (`readAnsweredAt` did not move): when to read again. Undefined once a read went out, or where it cannot say.
   */
  readHeldBackFor?(pubKeyZ32: string): number | undefined;
  /**
   * A publish of this key with these options that nothing would take now, said before anything is signed: the wait
   * (`DiscoveryBudgetError`) a put would be refused with, or null when it would go (or where the transport cannot say,
   * or it also puts packets where no budget holds them, the CLI's DHT). As `publish` checks itself before signing; a
   * caller that signs its own payloads (`CarriedTransport`) asks first. A wait said is a refusal noted, as a put's.
   */
  publishHeld?(pubKeyZ32: string, options?: PkarrRequestOptions): DiscoveryBudgetError | null;
  /**
   * Called with each time a server gave (`ServerTime`), where the transport can read one: what `ClockWatch` holds this
   * device's clock against. Returns the unsubscribe.
   */
  onServerTime?(listener: (time: ServerTime) => void): () => void;
  /**
   * Where the DHT is reached directly (Desktop): the relays from Settings, and whether reads may use them too
   * (`readRelays`, "Also use Pkarr relays"). Writes go to them either way, so browser contacts see this peer's packets.
   * `dhtDirect: false` (Hide my IP from contacts, WISP 100 § Relay only): reads and writes go through the relays alone,
   * and no UDP goes to a DHT node; absent leaves the DHT as it is.
   */
  configure?(options: { relays: string[]; readRelays: boolean; dhtDirect?: boolean }): void;
  /**
   * The turn record's own read (WISP 06 § Publishing and reading): every source is asked, in parallel, and each
   * one's answer is handed back as it came, not verified, not cached and never taken from this client's own writes.
   * Only the turn uses it; a transport without it cannot hold a profile on several devices.
   */
  turnRead?(pubKeyZ32: string, options?: { timeoutMs?: number }): Promise<TurnSourceAnswer[]>;
  /**
   * The turn record's own put: the stored bytes, to each source named in `conditions`, on that source's condition
   * (`cas` on the DHT, `If-Match` on a relay). Every source's answer is reported, and a refusal is never tried again
   * without its condition.
   */
  turnPut?(pubKeyZ32: string, payload: Uint8Array, conditions: TurnConditions): Promise<TurnSourcePut[]>;
  /** The profile has a device set: the turn's sources are made ready ahead of the first read (`TurnNetwork.turnWarm`). */
  turnWarm?(): Promise<void>;
  /**
   * Nothing will be put or read under these keys any more (a spare invite replaced unused): what the transport kept
   * per key for them (the last packet put, its dates, each relay's last put) goes. Absent where nothing is kept.
   */
  forget?(keys: Iterable<string>): void;
  /**
   * Subscribes `onRecord` to live verified push updates for `pubKeyZ32` across push-capable relays, returning an
   * unsubscribe function. Absent or a no-op where push streaming is unavailable or disabled.
   */
  subscribeKey?(pubKeyZ32: string, onRecord: RelayPushCallback, options?: WatchKeyOptions & { automatic?: boolean }): () => void;
  /** Closes persistent transport streams and background timers. */
  close?(): void;
}
