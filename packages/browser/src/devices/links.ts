import {
  DEVICES_CAPABILITY, HANDOFF_CAPABILITY, HANDOFF_TIMINGS, GhostLink, RTC_CONFIG, SET_ACK, SET_UPDATE, checkPushEndpoint, vapidKeysMatch, createIdentity, deviceEchoFrame, deviceEchoNonce, deviceLinkPairing, devicePingFrame,
  fromBase64Url, readSetUpdate, setAckFrame, toBase64Url, type DeviceFrame, type NativeEndpoint, type NativeTransport, type PairedTransport, type PkarrTransport, type PollIntervals, type PushRequest, type TurnNetwork,
  type WakeTarget,
} from "@ghostly/core";
import { DEVICE_RENEW_FRAME, DEVICE_TOKENS_FRAME, DEVICE_WAKE_FRAME, DeviceWaker, deviceWakeFrame, otherTarget, ownTargetFor, postPush, pushForSet, readDeviceTokens, readDeviceWake, withAllowed, withOtherPush, withOwnPush, withRenew } from "./push";
import type { WakeSubscription } from "../shared/types";
import { enrollmentUnfinished, finishEnrollment } from "./enroll";
import { viewOf, type DeviceGateView } from "./gate";
import { DEVICE_GATED_ERROR, type DeviceLinkEngine, type DeviceLinkHost } from "./linkOnly";
import { DeviceSetError, deviceIdentity, openTurnKeeper } from "./setup";
import { loadDeviceSigningKey, type DeviceSigningKey } from "./signingKey";
import { forkTimes, runsEngine, type DevicePatch, type DeviceRecord, type DeviceSlot, type DeviceState, type SecretOffer } from "./state";
import { amendDevice, forgetDevice, moveDevice, readDeviceRecord } from "./store";
import { acknowledged, delivered, pendingFrames } from "./remove";
import { checkSetUpdate } from "./setUpdate";
import type { TurnKeeper, TurnOutcome } from "./turn";
import { TakeoverRefusal, canTakeOver, forceTakeover, takeoverTarget } from "./takeover";
import { canStartOwnSet, resumeOwnSet, startOwnSet, supersedeOwnTombstone, type OwnSetOutcome, type OwnSetPorts } from "./ownSet";
import { peekTurn } from "./restoreGuard";
import { newDeviceSecretDue } from "./rotate";
import { handoffPakeReady, provesHandoffPassword } from "./handoffPake";
import { filesOn } from "./handoffFiles";

/**
 * What runs the handoff on this device (WISP 06 § The handoff): the giver while the engine runs, the giver and the
 * taker in device-link-only mode (`handoffStandby.ts`). It gets every `handoff-` frame and every change of a link
 * that carries `handoff/1`, and answers the pages' `deviceHandoff…` calls.
 */
export interface DeviceHandoffHandler {
  receive(from: string, frame: DeviceFrame): void;
  linkChanged(key: string, live: boolean): void;
  /** A page's call, or undefined when the method is not this handler's. */
  call?(method: string, params: unknown): Promise<unknown> | undefined;
  /** What a turn read found: a standby that released learns from it that its release was taken. */
  turnRead?(outcome: TurnOutcome): void;
  /** A forced takeover is about to write: a pull here ends, and its staging goes (`HandoffTaker.abandon`). */
  dropStaging?(): Promise<void>;
  stop(): void;
}

/*
 * The device links of one profile on this device (WISP 06 § Terms, § The gate): one paired session to each other
 * device of the set, on keys derived from the device-set secret `D` and the two device signing keys, each pinned to
 * the other device's signing key, with trust on first use off. They run over the transports a chat uses, and they
 * are what device-link-only mode runs in place of the engine: everything here comes from the device record and the
 * device signing key, so a standby holds its links without opening the profile's database.
 *
 * In this part a link carries a ping and its echo, and hands every other device frame to `onFrame`: enrollment, the
 * handoff and `set-update` (later parts) plug in there and send through `send`.
 *
 * Which links a device holds follows from its record alone, and is brought in line by `refresh()`:
 * - under the current `D`, one to every other device the set lists;
 * - under the `D` of an earlier set, one to each staying device that has not acknowledged the move yet (the list
 *   kept for it), so the new secret can reach it over the old link: the link under the secret it holds, never one
 *   per set it missed;
 * - none for a `removed` device, and none for a `single` profile: no record, no key read, nothing asked of a relay.
 * A link whose `D` or device is no longer in the record is closed. So a device that no longer holds the current `D`
 * derives none of the links the others hold, and loses the ones it had as soon as they move.
 *
 * A standby's network settings (its relays, its ICE servers) are the app's defaults: the person's own are in the
 * profile's database, which a standby does not open.
 */

/** One link, as a page may be told: names and states, never a key's secret or `D`. */
export interface DeviceLinkView {
  /** The other device's signing key (public), base64url. */
  key: string;
  name: string;
  /** Its slot in the device set; absent for a link kept under an earlier set's secret. */
  slot?: number;
  /** A link under an earlier device set's secret, kept to hand that device the new one. */
  earlier?: boolean;
  /** `live`: the session is open and both ends announced `devices/1`. */
  status: "connecting" | "live";
  transport?: PairedTransport;
}

/** The device set as a page shows it (Profile, Devices; the standby screen): names and states, never a secret. */
export interface DeviceSetView {
  state: DeviceState;
  devices: {
    key: string; name: string; slot: number; self: boolean; active: boolean; status?: DeviceLinkView["status"];
    /** On the active device: files a move left for later on that device and not fetched yet (Remove says so). */
    later?: { count: number; bytes: number };
  }[];
  /**
   * Devices this one granted the set to whose enrollment never came back: they hold `D` and are in no record. Shown
   * as "Not finished"; moving the set to a new `D` (removal, a later part) is what takes `D` from them.
   */
  unfinishedGrants?: { key: string; name: string; at: number }[];
  /** This device's enrollment did not finish (WISP 06 § Adding a device, "Not finished"). */
  unfinished?: true;
  /**
   * The set should move to a new device-set secret (`rotate.ts`): a device granted it never finished, and may hold it.
   * The active device makes the move by itself; this says it is due.
   */
  newSecretDue?: true;
  /**
   * "New device secret" is offered: this device took over from the device of signing key `key`, named `device` now,
   * which still holds the old secret. Neither when that device is not known. `lost`: the person said it was lost or stolen.
   */
  secretOffer?: { key?: string; device?: string; lost?: true };
  /** Devices that stay and have not taken the new secret yet: they get it the next time they open Ghostly. */
  waiting?: { key: string; name: string }[];
  /** Another tombstone stands where this device put its own: a device that was left behind started a set of its own, or something else closed it. */
  foreignSet?: true;
  /** After an accepted `set-update`, once: the new device list, until the person answers. */
  notice?: string[];
  /** Nothing this device can accept brings it back into the set: it is added again by enrollment. */
  reenroll?: true;
  /** Forks kept here ("Only on this device", WISP 06 § Installing the staged state), by peer database name: Discard removes one. */
  forks?: string[];
  /** When each of `forks` was kept (ms), by name; a fork an older build kept has none. */
  forkKeptAt?: Record<string, number>;
}

/** The view of a device record and the links this device holds. A profile with no record is `single`, with no devices. */
export function deviceSetView(record: DeviceRecord | null, links: DeviceLinkView[]): DeviceSetView {
  if (!record) return { state: "single", devices: [] };
  const devices = record.deviceSet.flatMap((slot, index) => {
    if (!slot) return [];
    const link = links.find((l) => l.key === slot.key && !l.earlier);
    const later = record.state === "active" ? filesOn(record, slot.key) : null;
    return [{ key: slot.key, name: slot.name, slot: index, self: index === record.ownSlot, active: index === record.activeSlot, ...(link ? { status: link.status } : {}), ...(later ? { later } : {}) }];
  });
  const listed = new Set(record.deviceSet.flatMap((slot) => (slot ? [slot.key] : [])));
  const grants = (record.unfinishedGrants ?? []).filter((grant) => !listed.has(grant.key));
  const due = newDeviceSecretDue(record);
  const waiting = pendingFrames(record).flatMap(({ key }, i, all) => {
    const slot = record.deviceSet.find((s) => s?.key === key);
    return slot && all.findIndex((other) => other.key === key) === i ? [{ key, name: slot.name }] : [];
  });
  const stopped = record.secretOffer ? offeredDevice(record, record.secretOffer) : undefined;
  return { state: record.state, devices, ...(grants.length ? { unfinishedGrants: grants } : {}), ...(enrollmentUnfinished(record) ? { unfinished: true as const } : {}),
    ...(due?.why === "unfinished-grant" ? { newSecretDue: true as const } : {}),
    ...(record.state === "active" && record.secretOffer ? { secretOffer: { ...(stopped ? { key: stopped.key, device: stopped.name } : {}), ...(record.secretOffer.lost ? { lost: true as const } : {}) } } : {}),
    ...(record.state === "active" && waiting.length ? { waiting } : {}),
    ...(record.state === "active" && record.earlierSets.some((set) => set.foreign) ? { foreignSet: true as const } : {}),
    ...(record.setNotice && !record.setNotice.seen ? { notice: record.setNotice.names } : {}),
    ...(record.reenroll ? { reenroll: true as const } : {}),
    ...(record.state === "active" && record.forks?.length ? { forks: [...record.forks], forkKeptAt: forkTimes(record) } : {}) };
}

/**
 * The device a takeover's offer is about, as the set lists it now: found by its key, never this device. An offer an older
 * build stored has only the name, which a rename there may have moved to another device: it is trusted only when the
 * set has one other device and the name is that device's.
 */
function offeredDevice(record: DeviceRecord, offer: SecretOffer): DeviceSlot | undefined {
  const others = record.deviceSet.filter((slot, index): slot is DeviceSlot => !!slot && index !== record.ownSlot);
  if (offer.key) return others.find((slot) => slot.key === offer.key);
  return others.length === 1 && others[0]!.name === offer.device ? others[0] : undefined;
}

export interface DeviceLinksOptions {
  /** The profile's peer database name: the key of its device record. */
  profile: string;
  /** How to reach Pkarr: where the links' rendezvous records are published and read. */
  transport: PkarrTransport;
  /** Absent where the page has no WebRTC; the links then run on the native transports alone. */
  createPeerConnection?: () => RTCPeerConnection;
  /**
   * The native transports this app runs, as the engine runs them for a chat: the host's own, and in a browser Iroh's
   * browser build and HyperDHT through the person's relay. A function is asked each time a link starts its endpoints,
   * so a relay set after the links started is used.
   */
  nativeTransports?: NativeFactories | (() => NativeFactories);
  pollIntervals?: PollIntervals;
  /** The person turned the network off: no link is started and nothing is asked of a relay or the DHT. */
  offline?: boolean;
  /** Every device frame that is not the link's own ping or echo, with the signing key (base64url) of the device that sent it. */
  onFrame?: (from: string, frame: DeviceFrame) => void | Promise<void>;
  /** The links changed (one opened, closed, or the set changed). */
  onChange?: (links: DeviceLinkView[]) => void;
  /** The turn record's sources, for `turnKeeper()`. Default: the transport's own, where it has them. */
  turn?: TurnNetwork;
  /** A taker that lost its settle read steps back (`TurnKeeperOptions.undoStaging`). */
  undoStaging?: () => Promise<void>;
  /** Makes who runs the handoff here (device-link-only mode), once the links started. */
  handoff?: (links: DeviceLinks, host: DeviceLinkHost | null) => Promise<DeviceHandoffHandler | null>;
  /**
   * A standby reads the turn record when its screen opens, every 10 minutes while it shows and when a live link is
   * closed from the other end (WISP 06 § When a device checks, `linkLost`), and tells the pages when its state changed (a tombstone makes it `moving` or `removed`). Device-link-only mode.
   */
  watchTurn?: boolean;
  /**
   * Another device shared its push target (`push.ts`), or said it has none: kept in the record here; the active device
   * also brings the profile's target in line (`profileWakeAfter`), which is the engine's, in the profile's database.
   */
  onDeviceWake?: (from: string, target: WakeTarget | null) => void | Promise<void>;
  /**
   * The active device got another device's hint that it holds the turn (WISP 06 § When a device checks: "at once on a
   * hint"). The engine reads the turn itself, so that a read saying another device took over stops it.
   */
  onActiveHint?: () => void;
  /** How a wake-up is posted where a page may not post it itself (Desktop's command). Default: `fetch`, then the push relay. */
  pushSend?: (request: PushRequest) => Promise<number>;
  /** Tests give their own. */
  readRecord?: (profile: string) => Promise<DeviceRecord | null>;
  loadKey?: (profile: string) => Promise<DeviceSigningKey | null>;
}

/**
 * What the handoff hears when the capabilities agreed on a device link change (WISP 06 § Frames): `handoff/1` agreed
 * (true) or no longer (false). Agreed again on a new session that replaced the open one (the other device dialled in
 * again), the data link never closed and nothing else says so: the old session ended and this one opened. A frame sent
 * on the old one may be lost, and a handoff's keys are per session.
 */
export function handoffNotices(was: { handoff?: boolean; session?: string }, handoff: boolean, session: string | undefined): boolean[] {
  if (handoff !== !!was.handoff) return [handoff];
  if (handoff && session && was.session && session !== was.session) return [false, true];
  return [];
}

/** The record lists the device on this link, under the link's own secret (the current set's). */
function listedOn(record: DeviceRecord | null, running: Pick<Running, "d" | "key">): boolean {
  return !!record && record.d === running.d && record.deviceSet.some((slot) => slot?.key === running.key);
}

interface Running {
  id: string;
  /** The device-set secret the link is derived from, base64url: an earlier set's, or the current one. */
  d: string;
  key: string;
  name: string;
  slot?: number;
  earlier: boolean;
  /**
   * This device took a new secret (`setUpdate`) and the link is under the old one: it only carries the `set-ack` out
   * until it closes (`SET_ACK_FLUSH_MS`). Not live meanwhile: a ping on it would be cut off by that close.
   */
  left?: boolean;
  link: GhostLink;
  /** The devices capability is agreed on the open session. */
  agreed: boolean;
  /** `handoff/1` is agreed on the open session. */
  handoff?: boolean;
  /** The transcript hash of the session the handoff was last told of. */
  session?: string;
  /** The transport the open session runs on. */
  transport?: PairedTransport;
  /** This link runs its native endpoints (one side has no WebRTC). */
  native: boolean;
  /** The native transports whose endpoint is being made now. */
  starting: Set<NativeTransport>;
  /** Native endpoints on a relay the person changed or removed, kept while a session runs on them (`moveNative`). */
  moved: Set<NativeTransport>;
  /** A start of the native transports still missing, after one failed or went away. */
  nativeRetry?: ReturnType<typeof setTimeout>;
  /** Starts that left a transport missing since the last one that left none: the wait before the next doubles. */
  nativeMisses: number;
  /**
   * This link runs without WebRTC, which connected nothing between the two devices (`withoutRtc`). For this run only,
   * unless none of its native transports starts or no session opens over them (`withRtc`).
   */
  rtcOff: boolean;
  /** The other device's packet last signed that it has no WebRTC: a Linux Desktop, or a link that went on without it there. */
  peerRtcOff?: boolean;
  /** The other device's packet carries no `_tr` now, though it did: its link may have gone back to WebRTC. */
  peerUnsaid?: boolean;
  /** The wait for a session ran out while the other device's packet said it has no WebRTC: `withRtc` once it says nothing. */
  rtcDue?: boolean;
  /** The other device is there and no session is open: `withoutRtc` once `DEVICE_RTC_MS` passed so (`withRtc` after `DEVICE_NATIVE_MS` where `native`). */
  rtcWait?: ReturnType<typeof setTimeout>;
  waiting: Map<string, { resolve(ms: number): void; reject(error: Error): void; sentAt: number; timer: ReturnType<typeof setTimeout> }>;
}

interface Wanted { id: string; d: Uint8Array; key: string; name: string; slot?: number; earlier: boolean }

/** The native transports an app runs, each made from a seed. */
export type NativeFactories = Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>>;

/**
 * A native transport of a device link that did not start (a relay that did not answer) or went away (the relay closed
 * the connection) is started again after this long, then twice as long each time, up to `NATIVE_RETRY_MAX_MS`. A
 * device link must offer every transport both devices run: a Linux Desktop has no WebRTC, and an Iroh relay that
 * one side cannot reach leaves HyperDHT as the only way through.
 */
export const NATIVE_RETRY_MS = 10_000;
export const NATIVE_RETRY_MAX_MS = 120_000;
/** The other device is there and no session opened over WebRTC in this long: the link goes on without it (`withoutRtc`). */
export const DEVICE_RTC_MS = 20_000;
/** The other device is there and no session opened over a link's native endpoints in this long: it starts again with WebRTC (`withRtc`). */
export const DEVICE_NATIVE_MS = 60_000;
/** The longest that wait grows to, for a link that went back to WebRTC again and again (`withRtc`). */
export const DEVICE_RTC_MAX_MS = 5 * 60_000;

/** How often a standby reads the turn while its screen shows (WISP 06 § When a device checks), and the jitter on it. */
export const STANDBY_TURN_EVERY_MS = 10 * 60_000;
const STANDBY_TURN_JITTER_MS = 60_000;
/**
 * How often a forced takeover left `taking` reads the turn (WISP 06 § Forced takeover): a source that took its put did
 * not answer its settle read, and the screen says "about 30 seconds". It does so for `HANDOFF_TIMINGS.settleMs` from the
 * end of its put (or from Try again), as a handoff's take does; then the screen says it cannot check which device is
 * active, with Try again, and the reads go back to the standby's pace. Nothing is undone: the device stays `taking`.
 */
export const TAKING_TURN_EVERY_MS = 30_000;
/** A forced takeover waiting for its settle read: `taking` with no release (a handoff's take has its own bound, `handoff.ts`). */
const forcing = (record: DeviceRecord | null): record is DeviceRecord => record?.state === "taking" && !record.handoff?.release;
/** How long a device that took a new secret waits after its `set-ack` before it closes the old link the ack went out on. */
export const SET_ACK_FLUSH_MS = 1_500;
/**
 * The active device's hint on each device link that opens: "I hold the turn" (WISP 06 § When a device checks, a link
 * that says "I took the turn"). A hint is never authority: the device that gets it reads the turn record, at most once
 * in this long. So a standby learns of a handoff or a takeover while the record is still there to read, before a
 * removal's tombstone hides it.
 */
export const DEVICE_TURN_HINT = "device-turn";
export const TURN_HINT_EVERY_MS = 30_000;

/**
 * How long ago `at`, a turn read of this run, was. One later than now (the device clock went back since) is long ago:
 * a pace kept on it would hold every hint and closed link off for as long as the clock went back.
 */
const sinceRead = (at: number, now: number): number => (at > now ? Infinity : now - at);

const defaultPeerConnection = (): (() => RTCPeerConnection) | undefined =>
  (typeof RTCPeerConnection === "undefined" ? undefined : () => new RTCPeerConnection({ iceServers: RTC_CONFIG.iceServers }));

export class DeviceLinks implements DeviceLinkEngine {
  private readonly running = new Map<string, Running>();
  /** By link: the times it went back to WebRTC (`withRtc`) since a session last opened. Each doubles the wait before it goes without again. */
  private readonly rtcBacks = new Map<string, number>();
  private readonly createPeerConnection?: () => RTCPeerConnection;
  private key: DeviceSigningKey | null = null;
  private keeper: Promise<TurnKeeper | null> | null = null;
  private stopped = false;
  /** The record's push targets were checked against the set once since start (`pushForSet`). */
  private pushPruned = false;
  /** Why this device holds no links although it has a device set (a record that cannot carry one, a missing key). */
  problem: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Turn reads and new secrets one after the other: a read made under the old secret must not undo a secret just taken. */
  private turnQueue: Promise<unknown> = Promise.resolve();
  private turnTimer: ReturnType<typeof setTimeout> | null = null;
  /** The turn watch ended on a `removed` record (`watchTurn`). */
  private turnWatchEnded = false;
  /** When Try again was last pressed on a forced takeover that could not check (`takeAgain`): its bound counts from there. */
  private takingAgainAt = 0;
  /** What the pages were last told of that bound (`unsettled`). */
  private unsettledShown = false;
  private lastHintRead = 0;
  /** When a link closing by the other side's doing last made this standby read the turn (`linkLost`). */
  private lastLossRead = 0;
  /** A hint came inside `TURN_HINT_EVERY_MS` of the last read, and a read is due at its end. */
  private hintDeferred = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** When this device added each device it enrolled in this run, by signing key (`expectDevice`). */
  private readonly added = new Map<string, number>();

  constructor(private readonly options: DeviceLinksOptions) {
    this.createPeerConnection = "createPeerConnection" in options ? options.createPeerConnection : defaultPeerConnection();
  }

  /**
   * This device just added the device of signing key `key` (an enrollment's record was written): its link, opened by the
   * next `refresh`, awaits it as a chat awaits the contact of an invite just sent (`AWAITING_PEER_MS`). The new device
   * starts into its standby screen only once the person taps Continue there, after the link's first read: read at the
   * background pace from then, it went live about 30 s after it started (bug hunt, 2026-11-06).
   */
  expectDevice(key: string): void {
    this.added.set(key, Date.now());
  }

  /** `host` is the device-link-only server's: it is told when what the standby screen shows changes. */
  async start(host?: DeviceLinkHost): Promise<void> {
    this.host = host ?? null;
    await this.refresh();
    if (this.options.handoff) {
      try { const handler = await this.options.handoff(this, this.host); if (handler && !this.stopped) this.setHandoff(handler); else handler?.stop(); }
      catch { /* no handoff here: the links still run */ }
    }
    // An enrollment that a crash or a slow network left before its last step: it finishes now if it can.
    void this.finishEnrollment().catch(() => {});
    // A device set of its own that was settling when the app stopped (`ownSet.ts`): it settles now.
    if ((await this.record().catch(() => null))?.ownSet) this.settleOwnSet();
    if (this.options.watchTurn) this.watchTurn(0);
  }

  /**
   * A standby's own reads of the turn: now, then every 10 minutes (with jitter) while it runs. A read that changes the
   * device's state (a tombstone: `moving` or `removed`; a record that names another active device) tells the pages.
   * None for a `removed` device: no read can change that state, so the watch ends there (and a screen that opens on it
   * starts none); a new enrollment, which makes it `standby` again, starts it again (`reconcile`). A forced takeover
   * left `taking` reads every `TAKING_TURN_EVERY_MS` until its bound (`unsettled`).
   */
  private watchTurn(after: number): void {
    if (this.stopped) return;
    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.turnWatchEnded = false;
    this.turnTimer = setTimeout(() => {
      this.turnTimer = null;
      void (async () => {
        if (await this.removed()) return;
        await this.checkAndShow().catch(() => null);
        if (await this.removed()) return;
        const record = await this.record().catch(() => null);
        this.watchTurn(forcing(record) && !this.unsettled(record) ? TAKING_TURN_EVERY_MS : STANDBY_TURN_EVERY_MS + Math.floor(Math.random() * STANDBY_TURN_JITTER_MS));
      })();
    }, after);
  }

  /**
   * A forced takeover with no settle read within `HANDOFF_TIMINGS.settleMs` of the end of its put, or of Try again
   * (WISP 06 § Forced takeover): the screen says it cannot check which device is active, with Try again. Only what the
   * screen says changes; the device stays `taking`, and a later read can still settle it.
   */
  private unsettled(record: DeviceRecord | null): boolean {
    if (!forcing(record)) return false;
    return Date.now() - Math.max(record.settle?.at ?? Date.now(), this.takingAgainAt) >= HANDOFF_TIMINGS.settleMs;
  }

  /** What the pages are told of the record: the gate's view, and whether a forced takeover could not check (`unsettled`). */
  private gateView(record: DeviceRecord): DeviceGateView {
    this.unsettledShown = this.unsettled(record);
    return { ...viewOf(record), ...(this.unsettledShown ? { unsettled: true as const } : {}) };
  }

  /** A forced takeover left `taking`: it reads every `TAKING_TURN_EVERY_MS`, and its bound counts from the end of its put. */
  private watchTaking(): void {
    this.takingAgainAt = 0; this.unsettledShown = false;
    if (this.options.watchTurn) this.watchTurn(TAKING_TURN_EVERY_MS);
  }

  /** Try again on a forced takeover that could not check: the screen says it is checking, for the bound once more. */
  private async takeAgain(): Promise<void> {
    const record = await this.record().catch(() => null);
    if (!forcing(record)) return;
    this.takingAgainAt = Date.now();
    this.host?.show(this.gateView(record));
    if (this.options.watchTurn) this.watchTurn(TAKING_TURN_EVERY_MS);
  }

  /** The record says `removed`: the turn watch ends here. */
  private async removed(): Promise<boolean> {
    if ((await this.record().catch(() => null))?.state !== "removed") return false;
    this.turnWatchEnded = true;
    return true;
  }

  /** Reads the turn and, when the device's state, the device it believes or a name in the set changed, tells the pages. */
  private async checkAndShow(): Promise<TurnOutcome | null> {
    const before = await this.record().catch(() => null);
    const outcome = await this.checkTurn();
    const now = await this.record().catch(() => null);
    // A name is news too: the active device renamed a device (`rename.ts`), and the screen names the active device.
    const names = (record: DeviceRecord) => record.deviceSet.map((slot) => slot?.name ?? "").join("\n");
    // Active now (a forced takeover whose settle read missed a source, settled by this read): the pages start again
    // into the gate, as after a takeover that settled at once. The standby screen has nothing to show for `active`.
    if (now && before && runsEngine(now.state) && !runsEngine(before.state)) { this.host?.show({ state: "standby", reload: true }); return outcome; }
    // A forced takeover past its bound: "Can't check which device is active", with Try again, instead of a wait for good.
    const unsettled = this.unsettled(now);
    if (now && before && (now.state !== before.state || now.activeSlot !== before.activeSlot || now.d !== before.d || now.reenroll !== before.reenroll || names(now) !== names(before) || unsettled !== this.unsettledShown)) {
      this.host?.show(this.gateView(now));
      if (names(now) !== names(before)) this.changed();
    }
    return unsettled && outcome?.kind === "wait" ? { kind: "show", screen: "cannot-check", read: outcome.read } : outcome;
  }

  /** The frames still pending go again on every old link that is live now (the hourly run: a refusal for a passing reason is retried). */
  async deliverPending(): Promise<void> {
    for (const running of [...this.running.values()]) if (running.earlier && this.isLive(running)) await this.linkLive(running).catch(() => {});
  }

  private record(): Promise<DeviceRecord | null> {
    return (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
  }

  private later(ms: number, run: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); if (!this.stopped) run(); }, ms);
    this.timers.add(timer);
  }

  private turnExclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turnQueue.catch(() => {}).then(work);
    this.turnQueue = run;
    return run;
  }
  private host: DeviceLinkHost | null = null;

  /**
   * The last step of this device's enrollment (`enroll.ts`), when it is not done: reads the turn record until it lists
   * this device, and then tells the pages. True once it is done (now or before).
   */
  async finishEnrollment(): Promise<boolean> {
    const record = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
    if (!enrollmentUnfinished(record)) return true;
    const network = this.turnNetwork();
    if (!network || this.options.offline) return false;
    const finished = await finishEnrollment(this.options.profile, network, { stopped: () => this.stopped });
    if (finished) {
      const now = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
      if (now) this.host?.show(viewOf(now));
      await this.refresh();
    }
    return finished;
  }

  /**
   * Reads the device record and brings the links in line with it: the ones it no longer names are closed, the ones it
   * names and this device does not hold yet are started. Called at start, and by whatever changes the record (a
   * device added, a new `D`, a state that holds no links).
   */
  refresh(): Promise<void> {
    const run = this.queue.catch(() => {}).then(() => this.reconcile());
    this.queue = run;
    return run;
  }

  private async reconcile(): Promise<void> {
    const wanted = this.stopped ? [] : await this.wanted();
    const keep = new Set(wanted.map((w) => w.id));
    const closing = [...this.running.values()].filter((r) => !keep.has(r.id));
    for (const gone of closing) this.running.delete(gone.id);
    await Promise.all(closing.map((gone) => this.close(gone)));
    for (const want of wanted) {
      const kept = this.running.get(want.id);
      if (!kept) { if (!this.stopped) this.open(want); continue; }
      // The same derived link, now kept for another reason: the set moved to a new secret and this one became an
      // earlier set's, kept to hand that device the new one. Already live, it delivers now: no new session will come.
      const became = want.earlier && !kept.earlier;
      if (kept.earlier !== want.earlier && kept.handoff) { kept.handoff = false; this.handoffLink(kept.key, false); }
      kept.earlier = want.earlier; kept.slot = want.slot; kept.name = want.name; kept.left = undefined;
      if (became && this.isLive(kept)) void this.linkLive(kept).catch(() => {});
    }
    if (closing.length || wanted.length) this.changed();
    // Added again by enrollment (`removed` to `standby`): the turn watch that ended on `removed` starts again.
    if (this.turnWatchEnded && !this.stopped && ((await this.record().catch(() => null))?.state ?? "removed") !== "removed") this.watchTurn(0);
    // A device the set no longer lists (removed) takes its push target and its token with it. Also once at start: a
    // device removed while this one was closed had no link open here to close.
    if (!this.stopped && (closing.length || !this.pushPruned)) {
      this.pushPruned = true;
      await this.pushExclusive(async () => {
        const record = await this.record();
        const patch = record && pushForSet(record);
        if (patch) await amendDevice(this.options.profile, patch);
      }).catch(() => {});
    }
  }

  /** The links the record asks for. Empty for a `single` profile, which is not even asked for its key. */
  private async wanted(): Promise<Wanted[]> {
    if (this.options.offline) return [];
    const record = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
    this.problem = null;
    if (!record) { this.key = null; this.keeper = null; return []; }
    if (record.state === "removed") return [];
    let identity;
    try { identity = await deviceIdentity(this.options.profile, { record, loadKey: this.options.loadKey ?? loadDeviceSigningKey }); }
    catch (error) {
      if (!(error instanceof DeviceSetError)) throw error;
      this.problem = error.message;
      return [];
    }
    if (!identity) return [];
    this.key = identity.key;
    const own = record.deviceSet[identity.ownSlot]!.key;
    const wanted: Wanted[] = [];
    record.deviceSet.forEach((slot, index) => {
      if (slot && index !== identity.ownSlot && slot.key !== own) wanted.push({ id: `${record.d}|${slot.key}`, d: identity.d, key: slot.key, name: slot.name, slot: index, earlier: false });
    });
    // An earlier set's secret reaches the devices that stay over the links of that set, until each acknowledged it. Only
    // a device that stays: a key the current set no longer lists gets no link, whatever the list says. A device off
    // across several moves holds one secret, the oldest set still waiting for it: that set's link is the one it opens.
    // The set's frame names the secret it takes from there, and only that set's link follows: the newest one (a frame
    // this device signed again, `remove.ts`), which the current link covers, or the next set (one another device
    // signed). A link under any other set is under a secret that device never got, and could never open. Except where a
    // frame went to the device over a live link (`delivered`): it may hold the secret that frame named then, its
    // `set-ack` lost, and the chain from that set's link follows too.
    const pendingFor = (key: string, d?: string) => record.earlierSets.find((set) => set.d !== record.d && (d === undefined || set.d === d) && set.pending.includes(key));
    for (const staying of record.deviceSet) {
      if (!staying || staying.key === own) continue;
      const key = staying.key;
      const took = record.earlierSets.flatMap((set) => (set.pending.includes(key) ? (set.delivered ?? []).filter((e) => e.key === key).map((e) => pendingFor(key, e.d)) : []));
      for (const start of [pendingFor(key), ...took]) for (let set = start; set;) {
        const id = `${set.d}|${key}`;
        if (wanted.some((w) => w.id === id)) break;
        wanted.push({ id, d: fromBase64Url(set.d), key, name: staying.name, earlier: true });
        let next: string | undefined;
        try { const update = readSetUpdate(JSON.parse(set.setUpdate) as DeviceFrame); if (update) next = toBase64Url(update.d); } catch { /* none */ }
        set = next === undefined ? undefined : pendingFor(key, next);
      }
    }
    return wanted;
  }

  private open(want: Wanted, rtcOff = false): void {
    const signer = this.key!;
    const rtc = !!this.createPeerConnection && !rtcOff;
    const running: Running = { id: want.id, d: want.id.slice(0, want.id.indexOf("|")), key: want.key, name: want.name, slot: want.slot, earlier: want.earlier, link: null as unknown as GhostLink, agreed: false, native: false, starting: new Set(), moved: new Set(), nativeMisses: 0, rtcOff, waiting: new Map() };
    running.link = new GhostLink({
      ...deviceLinkPairing(want.d, signer, fromBase64Url(want.key)),
      deviceCapabilities: [DEVICES_CAPABILITY, HANDOFF_CAPABILITY],
      rtcAvailable: rtc,
      // As a group's link does where one side has no WebRTC: each side says in its own packet what it runs and how
      // to dial it, since a device link has no capability record.
      native: { automatic: true },
      packetTransports: true,
      transport: this.options.transport,
      pollIntervals: this.options.pollIntervals,
      // Never an invite just sent: the other device is there (its packet is read at once) or away. As one, a link to a
      // device away read it every 4 s for the first ten minutes of every start, half a relay's minute each. Only a device
      // this one added just now is awaited (`expectDevice`), from when it was added.
      madeAt: want.earlier ? 0 : this.added.get(want.key) ?? 0,
      autoConnect: true,
      createPeerConnection: () => {
        if (!this.createPeerConnection) throw new ReferenceError("RTCPeerConnection is not defined");
        return this.createPeerConnection();
      },
      localFetch: async () => { throw new Error("A device link serves no local web app"); },
      getServices: () => [{ id: "chat", type: "chat" }],
      getHostedHttpService: () => undefined,
      events: {
        onPairingState: (state) => { running.transport = state.status === "ready" ? state.transport : undefined; },
        onDeviceCapabilities: (agreed) => {
          const was = running.agreed;
          running.agreed = agreed.includes(DEVICES_CAPABILITY);
          if (running.agreed && !was && this.running.get(running.id) === running) void this.linkLive(running).catch(() => {});
          const handoff = agreed.includes(HANDOFF_CAPABILITY);
          const session = handoff ? running.link.sessionTranscriptHash : undefined;
          const notices = handoffNotices(running, handoff, session);
          running.handoff = handoff; running.session = session;
          if (!running.earlier) for (const live of notices) this.handoffLink(running.key, live);
          this.changed();
        },
        onDataLinkState: (state) => {
          if (state === "open") this.rtcBacks.delete(running.id);
          if (state === "open" && running.rtcWait) { clearTimeout(running.rtcWait); running.rtcWait = undefined; }
          if (state === "open") running.rtcDue = false;
          if (state !== "open") {
            // A live link of the set closed, and not by this device (`close` forgets it first): a removal does this.
            if (running.agreed && !running.earlier && this.running.get(running.id) === running) void this.linkLost().catch(() => {});
            running.agreed = false; this.failPings(running, "The device link closed");
            if (running.handoff) { running.handoff = false; if (!running.earlier) this.handoffLink(running.key, false); }
            if (running.moved.size) void this.moveNative(running);
          }
          this.changed();
        },
        onDeviceFrame: (frame) => this.receive(running, frame),
        // What a WebRTC attempt said: no direct path between the two devices (`withoutRtc`).
        onRtcStalled: () => this.withoutRtc(running),
        onDirectEvidence: (evidence) => { if (evidence !== "open" && evidence !== "closed") this.withoutRtc(running); },
        onAnswersRefused: () => this.withoutRtc(running),
        // The other device is there and no session opens by `DEVICE_RTC_MS`: the side that answers may hear nothing of
        // an attempt that failed (it waits out its 90 s).
        // A link that runs its native endpoints, the same by `DEVICE_NATIVE_MS`: one device's endpoint may start where the
        // other's never does, so no session opens over them while WebRTC might connect now (`withRtc`).
        onPresence: (presence) => { if (presence.online) this.waitForRtc(running); },
        // The other device has no WebRTC: this one starts its native endpoints for it.
        onPacketTransports: (transports) => {
          running.peerRtcOff = !transports.includes("webrtc/1");
          if (!running.native && running.peerRtcOff) this.startNative(running);
        },
        // Its packet says nothing of its transports now: it may have gone back to WebRTC (`withRtc`), which this link,
        // native for it, would never offer again (`waitForRtc`).
        onPacketTransportsUnsaid: (unsaid) => { running.peerUnsaid = unsaid; if (unsaid && running.rtcDue) this.withRtc(running); },
        // An endpoint went away (its relay closed the connection): it is started again in a while.
        onTransportsChanged: () => { if (running.native && this.missingNative(running).length) this.retryNative(running); },
      },
    });
    this.running.set(want.id, running);
    running.link.start();
    if (!rtc) this.startNative(running);
  }

  private nativeFactories(): NativeFactories {
    const given = this.options.nativeTransports;
    return (typeof given === "function" ? given() : given) ?? {};
  }

  /** The native transports this app runs that the link has no endpoint for, and none is being made for. */
  private missingNative(running: Running): NativeTransport[] {
    return (Object.entries(this.nativeFactories()) as [NativeTransport, NativeFactories[NativeTransport]][])
      .filter(([transport, factory]) => !!factory && !running.starting.has(transport) && !running.link.availableTransports.includes(transport))
      .map(([transport]) => transport);
  }

  /**
   * The native endpoints of a link, each on a seed made for this run: its address goes out in the link's own packet.
   * Every transport this app runs, side by side (a HyperDHT relay that takes seconds to listen does not hold up Iroh),
   * and a transport that does not start is tried again (`retryNative`), as a chat's listeners are.
   */
  private startNative(running: Running): void {
    // A wait for WebRTC no longer holds: the next presence waits `DEVICE_NATIVE_MS` for these instead.
    if (!running.native && running.rtcWait) { clearTimeout(running.rtcWait); running.rtcWait = undefined; }
    running.native = true;
    const factories = this.nativeFactories();
    for (const transport of this.missingNative(running)) {
      running.starting.add(transport);
      void factories[transport]!(createIdentity().seedB64).then(async (endpoint) => {
        running.starting.delete(transport);
        if (this.stopped || this.running.get(running.id) !== running) { await endpoint.close(); return; }
        running.link.registerEndpoint(endpoint);
        if (!this.missingNative(running).length && !running.starting.size) running.nativeMisses = 0;
      }, () => {
        // Not available now; the others, and WebRTC, still are. Tried again in a while.
        running.starting.delete(transport);
        // A link that went on without WebRTC and has nothing else up: back to WebRTC rather than wait on these.
        if (running.rtcOff && !running.starting.size && !running.link.availableTransports.length) { this.withRtc(running); return; }
        this.retryNative(running);
      });
    }
  }

  private retryNative(running: Running): void {
    if (running.nativeRetry || this.stopped || this.running.get(running.id) !== running) return;
    const wait = Math.min(NATIVE_RETRY_MS * 2 ** running.nativeMisses, NATIVE_RETRY_MAX_MS);
    running.nativeMisses++;
    running.nativeRetry = setTimeout(() => {
      running.nativeRetry = undefined;
      if (!this.stopped && this.running.get(running.id) === running) this.startNative(running);
    }, wait);
  }

  /**
   * The native transports this app runs changed (the person set a HyperDHT relay, or other Iroh relays): every link
   * that runs native endpoints starts the ones it lacks now. Its endpoints of the `moved` transports, on the relay the
   * person changed or removed, go first, as a chat's do: each once no session runs on it.
   */
  nativeChanged(moved: NativeTransport[] = []): void {
    for (const running of this.running.values()) {
      if (!running.native) continue;
      running.nativeMisses = 0;
      for (const transport of moved) if (running.link.availableTransports.includes(transport)) running.moved.add(transport);
      void this.moveNative(running);
    }
  }

  /**
   * Lets go of the link's endpoints on an old relay that no session runs on, and starts the native transports it lacks
   * then: the new relay's, or none where the relay was removed. One carrying the session goes when the session ends.
   */
  private async moveNative(running: Running): Promise<void> {
    for (const transport of [...running.moved]) {
      if (!running.link.availableTransports.includes(transport)) { running.moved.delete(transport); continue; }
      if (!running.link.canReleaseEndpoint(transport)) continue;
      running.moved.delete(transport);
      // Not missing while it goes: nothing starts it again on the old relay meanwhile.
      running.starting.add(transport);
      try { await running.link.releaseEndpoint(transport); } finally { running.starting.delete(transport); }
    }
    if (!this.stopped && this.running.get(running.id) === running) this.startNative(running);
  }

  private async receive(running: Running, frame: DeviceFrame): Promise<void> {
    const echo = deviceEchoFrame(frame);
    if (echo) { try { running.link.sendDeviceFrame(echo); } catch { /* the link closed under it */ } return; }
    const nonce = deviceEchoNonce(frame);
    if (nonce) {
      const waiter = running.waiting.get(nonce);
      if (waiter) { running.waiting.delete(nonce); clearTimeout(waiter.timer); waiter.resolve(Date.now() - waiter.sentAt); }
      return;
    }
    // A link kept under an earlier set's secret carries the new secret, never a handoff.
    if (frame.t.startsWith("handoff-")) { if (!running.earlier) this.handoff?.receive(running.key, frame); return; }
    if (frame.t === SET_UPDATE) { await this.setUpdate(running, frame); return; }
    if (frame.t === SET_ACK) { if (running.earlier) await this.acked(running.key, running.d); return; }
    if (frame.t === DEVICE_TURN_HINT) { if (!running.earlier) await this.hinted(); return; }
    if (frame.t === DEVICE_WAKE_FRAME) { if (!running.earlier) await this.deviceWake(running.key, frame); return; }
    if (frame.t === DEVICE_RENEW_FRAME || frame.t === DEVICE_TOKENS_FRAME) { if (!running.earlier) await this.fromActive(running.key, frame); return; }
    await this.options.onFrame?.(running.key, frame);
  }

  /**
   * What the active device asks of the device whose subscription it hands out (`push.ts`): a new subscription
   * (`device-renew`), or the chats' tokens its push worker may show (`device-tokens`). Taken only from the device the
   * record names active, and never by the active device itself.
   */
  private async fromActive(from: string, frame: DeviceFrame): Promise<void> {
    await this.pushExclusive(async () => {
      const record = await this.record();
      if (!record || record.state === "active" || record.activeSlot === undefined || record.deviceSet[record.activeSlot]?.key !== from) return;
      let patch: DevicePatch | null = null;
      if (frame.t === DEVICE_RENEW_FRAME) patch = withRenew(record);
      else { const tokens = readDeviceTokens(frame); if (tokens) patch = withAllowed(record, tokens); }
      if (patch) await amendDevice(this.options.profile, patch);
    });
  }

  /** Asks the device with this signing key to make a new subscription. False when its link is not live (ask again later). */
  askRenew(key: string): Promise<boolean> {
    return this.sendListed(key, { t: DEVICE_RENEW_FRAME });
  }

  /** Tells the device with this signing key which chats' tokens are handed out under the profile's subscription. */
  sendTokens(key: string, tokens: string[]): Promise<boolean> {
    return this.sendListed(key, { t: DEVICE_TOKENS_FRAME, k: tokens });
  }

  /**
   * A push frame for the device on its current link, only while the record lists it under that link's secret: a
   * removal stores the record before the links follow it, and a removed device is told nothing meanwhile.
   */
  private async sendListed(key: string, frame: DeviceFrame): Promise<boolean> {
    const running = this.find(key);
    if (!running || running.earlier || !this.isLive(running)) return false;
    if (!listedOn(await this.record().catch(() => null), running)) return false;
    try { running.link.sendDeviceFrame(frame); return true; } catch { return false; }
  }

  /**
   * The active device wrote a record the other devices should read now (a rename, `rename.ts`): the turn hint goes
   * over each live link under the current secret, as at the start of every session. The number of devices told.
   */
  hintTurn(): number {
    let told = 0;
    for (const running of this.running.values()) {
      if (running.earlier || !this.isLive(running)) continue;
      try { running.link.sendDeviceFrame({ t: DEVICE_TURN_HINT }); told++; } catch { /* it reads at its next session or its own timer */ }
    }
    return told;
  }

  // ---------- push between the devices (WISP 06 § Push and the phone, `push.ts`) ----------

  private pushQueue: Promise<unknown> = Promise.resolve();
  /** The record's push fields are changed one at a time: two frames at once must not write over each other. */
  private pushExclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.pushQueue.catch(() => {}).then(work);
    this.pushQueue = run;
    return run;
  }

  /**
   * Another device shared its push target, or said it has none: kept here, and the engine told. A malformed frame says
   * nothing, and neither does a device the set does not list (one removed, whose link runs until the links follow).
   */
  private async deviceWake(from: string, frame: DeviceFrame): Promise<void> {
    const target = readDeviceWake(frame);
    if (target === undefined) return;
    const listed = await this.pushExclusive(async () => {
      const record = await this.record();
      if (!record || !record.deviceSet.some((slot) => slot?.key === from)) return false;
      const patch = withOtherPush(record, from, target);
      if (patch) await amendDevice(this.options.profile, patch);
      return true;
    });
    if (!listed) return;
    try { await this.options.onDeviceWake?.(from, target); } catch { /* the engine's own trouble */ }
  }

  /** Tells the device on this link how to wake this one (or that it cannot), under the token made for it. */
  private async shareOwnPush(running: Running): Promise<void> {
    const target = await this.pushExclusive(async () => {
      const record = await this.record();
      // A device the record no longer lists under this link's secret gets no token, and nothing goes to it.
      if (!record || !listedOn(record, running)) return undefined;
      const { target, patch } = ownTargetFor(record, running.key);
      if (patch) await amendDevice(this.options.profile, patch);
      return target;
    });
    if (target === undefined) return;
    try { running.link.sendDeviceFrame(deviceWakeFrame(target)); } catch { /* said again on the next session */ }
  }

  /**
   * This device's own push subscription for the profile (null: none any more): kept in the record, and told to every
   * device whose link is live now (the others hear it on their next session). The VAPID pair stays the one the record
   * holds when `subscription` gives only the browser's part (a standby whose browser replaced its subscription).
   */
  async setOwnPush(subscription: (Pick<WakeSubscription, "endpoint" | "p256dh" | "auth"> & { vapid?: WakeSubscription["vapid"] }) | null): Promise<void> {
    const changed = await this.pushExclusive(async () => {
      const record = await this.record();
      if (!record) return false;
      const vapid = subscription?.vapid ?? (record.push?.own ? { publicKey: record.push.own.vp, privateKey: record.push.own.vk } : undefined);
      if (subscription && !vapid) throw new Error("This device has no push key pair to go with that subscription");
      const patch = withOwnPush(record, subscription && { ...subscription, vapid: vapid! });
      if (patch) await amendDevice(this.options.profile, patch);
      return !!patch;
    });
    if (!changed) return;
    for (const running of [...this.running.values()]) if (!running.earlier && this.isLive(running)) await this.shareOwnPush(running).catch(() => {});
  }

  private waker: DeviceWaker | null = null;

  /**
   * Wakes the device with this signing key for a handoff (WISP 06 § Push and the phone): a push to the subscription it
   * shared, only when its link is down. `sent` when the push service took it; `none` when there is nothing to wake it
   * with (no target, or its link is live already); a subscription that is gone is forgotten.
   */
  async wake(key: string): Promise<"sent" | "none" | "skipped" | "failed"> {
    if (this.options.offline || this.live(key)) return "none";
    const record = await this.record().catch(() => null);
    const target = otherTarget(record, key);
    if (!target) return "none";
    this.waker ??= new DeviceWaker(async (request) => postPush(request, { pushSend: this.options.pushSend, relay: (await this.record().catch(() => null))?.network?.pushRelay }));
    const outcome = await this.waker.wake(key, target);
    if (outcome === "gone") {
      await this.pushExclusive(async () => {
        const now = await this.record();
        const patch = now && otherTarget(now, key)?.endpoint === target.endpoint ? withOtherPush(now, key, null) : null;
        if (patch) await amendDevice(this.options.profile, patch);
      }).catch(() => {});
      return "none";
    }
    return outcome;
  }

  /**
   * A link is live (both ends announced `devices/1`). Under an earlier set's secret: the frame of that set goes to the
   * device, as at every session until it answers. Under the current secret: the device holds it (only a holder of this
   * `D` with its own signing key opens this link), which acknowledges every earlier set's frame for it.
   */
  private async linkLive(running: Running): Promise<void> {
    const record = await this.record();
    if (!record) return;
    if (running.earlier) {
      for (const pending of pendingFrames(record)) {
        if (pending.d !== running.d || pending.key !== running.key) continue;
        try { running.link.sendDeviceFrame(pending.frame); } catch { continue; /* the link closed under it: the next session sends it */ }
        // The device may take it and its `set-ack` be lost: the link of the secret it names is kept after the next move.
        if (record.state === "active" && delivered(record, pending.key, pending.d)) await amendDevice(this.options.profile, (current) => delivered(current, pending.key, pending.d));
      }
      return;
    }
    if (running.d !== record.d) return;
    // The active device says it holds the turn: the other device reads the record while it is still there to read.
    if (record.state === "active") { try { running.link.sendDeviceFrame({ t: DEVICE_TURN_HINT }); } catch { /* the next session says it */ } }
    // How to wake this device (or that it cannot be), on every session: the other device may have missed a change.
    await this.shareOwnPush(running).catch(() => {});
    await this.acked(running.key);
  }

  /**
   * A hint from another device that it holds the turn: read it, at most once in `TURN_HINT_EVERY_MS`. A hint inside
   * that time is not dropped: one read follows at its end (the active device renamed a device just after this session
   * opened, and its record is news). On the active device the engine reads it (`onActiveHint`): it stops itself when
   * another device took over.
   */
  private async hinted(): Promise<void> {
    const wait = TURN_HINT_EVERY_MS - sinceRead(this.lastHintRead, Date.now());
    if (wait > 0) {
      if (!this.hintDeferred) { this.hintDeferred = true; this.later(wait, () => { this.hintDeferred = false; void this.hinted().catch(() => {}); }); }
      return;
    }
    const record = await this.record();
    if (record?.state === "active") { this.lastHintRead = Date.now(); this.options.onActiveHint?.(); return; }
    if (!record || record.state === "removed") return;
    this.lastHintRead = Date.now();
    await this.checkAndShow().catch(() => null);
  }

  /**
   * A standby's live link to another device of its set closed by that device's doing. A removal does this right after
   * it puts the tombstone, and nothing else tells a screen left in front (no focus, no visibility change) before its
   * next read, up to 10 minutes away: it would go on offering Use here, which must fail. Read once, as a hint is, at
   * most once in `TURN_HINT_EVERY_MS`: a network that drops every link at once costs one read.
   */
  private async linkLost(): Promise<void> {
    if (!this.options.watchTurn || this.stopped || sinceRead(this.lastLossRead, Date.now()) < TURN_HINT_EVERY_MS) return;
    this.lastLossRead = Date.now();
    const record = await this.record();
    if (!record || record.state === "active" || record.state === "removed") return;
    await this.checkAndShow();
  }

  /** `key` holds the set under `d` (or the current one): its pending frame is done, and the old link goes. */
  private async acked(key: string, d?: string): Promise<void> {
    if (!acknowledged(await this.record(), key, d)) return;
    // Made again inside the write: a move stored since that read keeps the earlier set it added.
    await amendDevice(this.options.profile, (current) => acknowledged(current, key, d));
    await this.refresh();
    this.changed();
  }

  /**
   * A `set-update` (WISP 06 § Removing a device): accepted only under the rule of `setUpdate.ts`. Accepted, it is
   * written durably before `set-ack` goes back; the old links close a moment later (so the ack is not cut off) and the
   * new set's record is read. One that this device already took is just answered.
   */
  private setUpdate(running: Running, frame: DeviceFrame): Promise<void> {
    return this.turnExclusive(async () => {
      const record = await this.record();
      const check = checkSetUpdate(record, frame, Date.now());
      if (check.kind === "known") { try { running.link.sendDeviceFrame(setAckFrame()); } catch { /* it asks again */ } return; }
      if (check.kind === "refuse") {
        if (check.why === "removed" && record && (record.state === "standby" || record.state === "moving" || record.state === "superseded")) {
          await moveDevice(this.options.profile, "removed", {});
          await this.afterChange();
        } else if (check.reenroll && record?.state === "moving" && !record.reenroll) {
          await amendDevice(this.options.profile, { reenroll: true });
          await this.afterChange();
        }
        return;
      }
      // A replaced device has read the tombstone the frame carries: it is `moving` first, as the table says.
      if (check.from === "superseded") await moveDevice(this.options.profile, "moving", {});
      if (check.from === "standby") await amendDevice(this.options.profile, check.patch);
      else await moveDevice(this.options.profile, "standby", check.patch);
      try { running.link.sendDeviceFrame(setAckFrame()); } catch { /* the remover sends it again; the new link acknowledges it too */ }
      // It had started a set of its own: its tombstone, which lists only itself, gives way to one that lists the
      // remover's devices, so the others still waiting at the old address are not made `removed` (`ownSet.ts`).
      if (record?.ownSet && typeof frame.tomb === "string") {
        await amendDevice(this.options.profile, { ownSet: undefined }).catch(() => {});
        await this.ownSetPorts().then((ports) => supersedeOwnTombstone(ports, record, fromBase64Url(frame.tomb as string))).catch(() => false);
      }
      const now = await this.record();
      for (const old of this.running.values()) if (now && !old.earlier && old.d !== now.d) old.left = true;
      this.changed();
      if (now) this.host?.show(viewOf(now));
      this.later(SET_ACK_FLUSH_MS, () => void this.refresh().then(() => this.restartHandoff()).then(() => this.checkTurn()).catch(() => {}));
    });
  }

  /** The handoff of this device made again: it signs and checks releases over the turn address, which moved with the secret. */
  private async restartHandoff(): Promise<void> {
    if (!this.options.handoff || this.stopped) return;
    try { const handler = await this.options.handoff(this, this.host); if (handler && !this.stopped) this.setHandoff(handler); else handler?.stop(); }
    catch { /* no handoff here: the links still run */ }
  }

  /** The record changed in a way the pages show, and the links follow it. */
  private async afterChange(): Promise<void> {
    const now = await this.record();
    if (now) this.host?.show(viewOf(now));
    await this.refresh();
  }

  private failPings(running: Running, why: string): void {
    for (const [nonce, waiter] of running.waiting) { running.waiting.delete(nonce); clearTimeout(waiter.timer); waiter.reject(new Error(why)); }
  }

  /** `announce`: the link says goodbye (false where another link on the same keys takes its place at once). */
  private async close(running: Running, announce = true): Promise<void> {
    if (running.nativeRetry) { clearTimeout(running.nativeRetry); running.nativeRetry = undefined; }
    if (running.rtcWait) { clearTimeout(running.rtcWait); running.rtcWait = undefined; }
    this.failPings(running, "The device link closed");
    running.agreed = false;
    await running.link.stop(announce).catch(() => {});
  }

  /**
   * WebRTC on both devices that connects nothing (two browsers whose host candidates the other does not resolve, a
   * router that does not hairpin, no TURN): neither packet says it has no WebRTC, so neither device starts a native
   * endpoint, and the link never went live. It starts again as on an app with no WebRTC, for this run (`withRtc` aside), as a group's edge
   * does (node.ts `edgeWithoutRtc`): its native endpoints run and its packet lists no `webrtc/1`, the other device starts
   * its own for it as for a Linux Desktop, and the two meet over Iroh's relay. Only with no session open, and only
   * where this app has a native transport to go on with: else WebRTC is tried again once the wait ran out (`rtcAgain`).
   */
  private withoutRtc(running: Running, waited = false): void {
    // A link that runs its native endpoints already (the other device has no WebRTC) has nothing more to go on with.
    if (this.stopped || running.rtcOff || running.native || !this.createPeerConnection || running.link.isDataLinkOpen) return;
    if (!Object.values(this.nativeFactories()).some(Boolean)) { if (waited) this.rtcAgain(running); return; }
    // Back from a round without WebRTC that started nothing (`withRtc`): a stalled attempt does not end this one at once,
    // the wait does, which doubles each time. Else the two would take turns every few seconds.
    if (!waited && this.rtcBacks.get(running.id)) { this.waitForRtc(running); return; }
    const run = this.queue.catch(() => {}).then(async () => {
      if (this.stopped || this.running.get(running.id) !== running || running.link.isDataLinkOpen) return;
      this.running.delete(running.id);
      // Nothing said: the new link on the same keys is there at once, and a goodbye would tell the other device it went.
      await this.close(running, false);
      if (this.stopped) return;
      this.open({ id: running.id, d: fromBase64Url(running.d), key: running.key, name: running.name, slot: running.slot, earlier: running.earlier }, true);
      this.changed();
    });
    this.queue = run;
  }

  /**
   * `withoutRtc` once `DEVICE_RTC_MS` passed with no session open, twice as long for each time it went back (`rtcBacks`).
   * A link that runs its native endpoints (`native`) waits `DEVICE_NATIVE_MS` so instead, then goes back to WebRTC
   * (`withRtc`): one device's endpoint may start where the other's never does, so nothing opens over them.
   * Not while the other device's packet still says it has no WebRTC, where this link did not go without it itself:
   * WebRTC connects nothing there, and each round only made new endpoints the other device had to read of before it
   * could dial. It goes back once that packet says nothing (`rtcDue`): a page whose own link went back to WebRTC.
   */
  private waitForRtc(running: Running): void {
    if ((running.rtcOff && !running.native) || running.rtcWait || running.rtcDue || running.link.isDataLinkOpen) return;
    const wait = (running.native ? DEVICE_NATIVE_MS : DEVICE_RTC_MS) * 2 ** (this.rtcBacks.get(running.id) ?? 0);
    running.rtcWait = setTimeout(() => {
      running.rtcWait = undefined;
      if (running.link.isDataLinkOpen) return;
      if (this.peerWithoutRtc(running)) running.rtcDue = true;
      else if (running.native) this.withRtc(running);
      else this.withoutRtc(running, true);
    }, Math.min(wait, DEVICE_RTC_MAX_MS));
  }

  /** A link that runs native for the other device, whose packet still says it has no WebRTC. */
  private peerWithoutRtc(running: Running): boolean {
    return running.native && !running.rtcOff && !!running.peerRtcOff && !running.peerUnsaid;
  }

  /**
   * The link that went on without WebRTC (`withoutRtc`) started none of its native transports: an Iroh relay neither
   * device reaches, and no HyperDHT relay. With nothing to go through it starts again with WebRTC, which may connect
   * now, or only after `DEVICE_RTC_MS` (a device that just reloaded dials at its own pace). The wait before it goes
   * without WebRTC again doubles each time (`rtcBacks`), so a native transport that comes back is still tried.
   * The same where its native transports started and no session opened over them by `DEVICE_NATIVE_MS` while the other
   * device is there (its own endpoint never started, or is on another Iroh relay), and on the other device's link
   * that runs native for it: the new link forgets the transports the other device's packet said, which a device link
   * keeps although the packet no longer says any (the other device went back to WebRTC), and offers WebRTC again.
   */
  private withRtc(running: Running): void {
    if (this.stopped || !this.createPeerConnection || !running.native || running.link.isDataLinkOpen || this.running.get(running.id) !== running) return;
    this.rtcBacks.set(running.id, (this.rtcBacks.get(running.id) ?? 0) + 1);
    this.reopen(running);
  }

  /**
   * No session opened over WebRTC by `DEVICE_RTC_MS`, and this app has no native transport to go on with (a web page
   * with no Iroh and no HyperDHT relay): the side that dials starts its link again, with a new offer. The other device
   * may have given up its answer to the first one and said nothing (its ICE gathering stalled under load), and that
   * offer stood for its whole attempt (90 s) before the next. The side that answers looks fast for that new offer: it
   * reads at the background pace after an answer it gave up (30 s). The wait before the next round doubles (`rtcBacks`).
   */
  private rtcAgain(running: Running): void {
    if (this.stopped || running.link.isDataLinkOpen || this.running.get(running.id) !== running) return;
    this.rtcBacks.set(running.id, (this.rtcBacks.get(running.id) ?? 0) + 1);
    if (running.link.dialer === "you") this.reopen(running);
    else running.link.expectPeer();
  }

  /** The link closed with nothing said, and the same one opened again with WebRTC. */
  private reopen(running: Running): void {
    const run = this.queue.catch(() => {}).then(async () => {
      if (this.stopped || this.running.get(running.id) !== running || running.link.isDataLinkOpen) return;
      this.running.delete(running.id);
      await this.close(running, false);
      if (this.stopped) return;
      this.open({ id: running.id, d: fromBase64Url(running.d), key: running.key, name: running.name, slot: running.slot, earlier: running.earlier });
      this.changed();
    });
    this.queue = run;
  }

  private find(key: string): Running | undefined {
    // A device may be reached on two links while its set moves: the one under the current secret, and one kept under
    // an earlier secret until it took the new one. The live one is used, the current one first.
    const all = [...this.running.values()].filter((r) => r.key === key);
    return all.find((r) => !r.earlier && this.isLive(r)) ?? all.find((r) => this.isLive(r)) ?? all.find((r) => !r.earlier) ?? all[0];
  }

  private isLive(running: Running): boolean {
    return !running.left && running.agreed && running.link.isDataLinkOpen && running.link.supportsDevice(DEVICES_CAPABILITY);
  }

  private handoff: DeviceHandoffHandler | null = null;

  /** Who runs the handoff here; it is told at once of the links that already carry it. */
  setHandoff(handler: DeviceHandoffHandler | null): void {
    this.handoff?.stop();
    this.handoff = handler;
    if (handler) for (const running of this.running.values()) if (running.handoff && !running.earlier) handler.linkChanged(running.key, true);
  }

  private handoffLink(key: string, live: boolean): void {
    try { this.handoff?.linkChanged(key, live); } catch { /* the handler's own trouble */ }
  }

  /** The link to that device carries `handoff/1` now. */
  handoffLive(key: string): boolean {
    const running = [...this.running.values()].find((r) => r.key === key && !r.earlier);
    return !!running && running.link.isDataLinkOpen && running.link.supportsDevice(HANDOFF_CAPABILITY);
  }

  /** The transcript hash of the session open with that device (WISP 401), lower-case hex. */
  transcript(key: string): string | undefined {
    const running = [...this.running.values()].find((r) => r.key === key && !r.earlier);
    return running?.link.sessionTranscriptHash;
  }

  /** The links this device holds now. */
  views(): DeviceLinkView[] {
    return [...this.running.values()].map((r) => {
      const live = this.isLive(r);
      const transport = live ? r.transport : undefined;
      return { key: r.key, name: r.name, ...(r.slot === undefined ? {} : { slot: r.slot }), ...(r.earlier ? { earlier: true } : {}), status: live ? "live" as const : "connecting" as const, ...(transport ? { transport } : {}) };
    });
  }

  private changed(): void {
    try { this.options.onChange?.(this.views()); } catch { /* a listener's own trouble */ }
  }

  /** Whether the link to the device with this signing key (base64url) is open and carries device frames. */
  live(key: string): boolean {
    const running = this.find(key);
    return !!running && this.isLive(running);
  }

  /** A frame to the device with this signing key, under a capability both ends announced. Throws when the link is not live. */
  send(key: string, frame: DeviceFrame): void {
    const running = this.find(key);
    if (!running) throw new Error("This device has no link to that device");
    running.link.sendDeviceFrame(frame);
  }

  /** Sends a ping over the link and waits for its echo: how long it took, in milliseconds. */
  ping(key: string, timeoutMs = 10_000): Promise<number> {
    const running = this.find(key);
    if (!running) return Promise.reject(new Error("This device has no link to that device"));
    const ping = devicePingFrame();
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => { running.waiting.delete(ping.n); reject(new Error("The other device did not answer")); }, timeoutMs);
      running.waiting.set(ping.n, { resolve, reject, sentAt: Date.now(), timer });
      try { running.link.sendDeviceFrame(ping); } catch (error) {
        running.waiting.delete(ping.n); clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * The profile's turn keeper, signing with this device's signing key and reading `D` and its slot from the device
   * record (`setup.ts`). Null for a `single` profile, and where this transport has no turn path.
   */
  turnKeeper(): Promise<TurnKeeper | null> {
    if (this.options.offline) return Promise.resolve(null);
    const network = this.turnNetwork();
    if (!network) return Promise.resolve(null);
    this.keeper ??= openTurnKeeper(this.options.profile, network, { loadKey: this.options.loadKey, ...(this.options.undoStaging ? { undoStaging: this.options.undoStaging } : {}) }).catch((error: unknown) => { this.keeper = null; throw error; });
    return this.keeper;
  }

  /** The turn record's sources: the ones given, or the transport's own where it has them. */
  private turnNetwork(): TurnNetwork | null {
    const transport = this.options.transport;
    return this.options.turn ?? (transport.turnRead && transport.turnPut
      ? { turnRead: transport.turnRead.bind(transport), turnPut: transport.turnPut.bind(transport), ...(transport.turnWarm ? { turnWarm: transport.turnWarm.bind(transport) } : {}) } as TurnNetwork : null);
  }

  /** Reads the turn and does what this device's state asks for on the result, then brings the links in line with the record. */
  checkTurn(atStart = false): Promise<TurnOutcome | null> {
    return this.turnExclusive(() => this.checkTurnNow(atStart));
  }

  private async checkTurnNow(atStart: boolean): Promise<TurnOutcome | null> {
    // A handoff that freezes this device or takes the turn reads the turn itself: the table's `releasing` row would
    // make this device active again in the middle of pass 2, and a `taking` one settles through its own take.
    const record = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
    if (record && ((record.state === "releasing" && record.handoff?.role === "releasing") || (record.state === "taking" && record.handoff?.release))) return null;
    const keeper = await this.turnKeeper();
    if (!keeper) return null;
    const outcome = await keeper.check(atStart);
    try { if (outcome) this.handoff?.turnRead?.(outcome); } catch { /* the handler's own trouble */ }
    await this.refresh();
    return outcome;
  }

  /** A call from a page (`DeviceLinkOnlyServer`): what the standby screen and the later parts ask of the links. */
  async call(method: string, params: unknown): Promise<unknown> {
    const key = (params as { key?: unknown } | null | undefined)?.key;
    switch (method) {
      case "deviceLinks": return this.views();
      case "deviceSet": return deviceSetView(await (this.options.readRecord ?? readDeviceRecord)(this.options.profile), this.views());
      case "deviceEnrollFinish": return { finished: await this.finishEnrollment() };
      case "deviceEnrollRemove": {
        // "Not finished" with Remove (WISP 06 § Adding a device): the device holds nothing usable, and its device set
        // goes. Only then: a device that finished is removed from the active device, which moves the set to a new `D`.
        const record = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
        if (!enrollmentUnfinished(record)) throw new Error("Only an enrollment that did not finish is removed here");
        await this.stop();
        await forgetDevice(this.options.profile);
        return null;
      }
      case "deviceLinksRefresh": await this.refresh(); return this.views();
      case "devicePushState": {
        // What a standby's page needs to keep its push subscription (`useStandbyPush`): the endpoint the record holds,
        // and the public half of its VAPID pair to subscribe again with. Never the private half.
        // `renew`: a new subscription is wanted (a removal, or a contact deleted or muted on the active device).
        const push = (await this.record())?.push;
        return push?.own ? { endpoint: push.own.e, vapidPublic: push.own.vp, ...(push.renew ? { renew: true } : {}) } : null;
      }
      case "devicePushSet": {
        // A standby's browser replaced its subscription (or notifications were turned off): the record follows, and the
        // other devices are told. With `vapid`: a renewal, a new key pair with the new subscription.
        const p = (params as { subscription?: unknown } | null)?.subscription as { endpoint?: unknown; p256dh?: unknown; auth?: unknown; vapid?: { publicKey?: unknown; privateKey?: unknown } } | null | undefined;
        if (p === null) { await this.setOwnPush(null); return null; }
        if (!p || typeof p.endpoint !== "string" || typeof p.p256dh !== "string" || typeof p.auth !== "string") throw new Error("Not a push subscription");
        checkPushEndpoint(p.endpoint);
        if (!/^[A-Za-z0-9_-]{80,100}$/.test(p.p256dh) || !/^[A-Za-z0-9_-]{20,24}$/.test(p.auth)) throw new Error("Not a push subscription");
        const vapid = p.vapid && typeof p.vapid.publicKey === "string" && typeof p.vapid.privateKey === "string" ? { publicKey: p.vapid.publicKey, privateKey: p.vapid.privateKey } : undefined;
        if (p.vapid !== undefined && (!vapid || !vapidKeysMatch(vapid))) throw new Error("The VAPID keys are not a pair");
        await this.setOwnPush({ endpoint: p.endpoint, p256dh: p.p256dh, auth: p.auth, ...(vapid ? { vapid } : {}) });
        return null;
      }
      case "deviceSetNoticeSeen": {
        // "Your devices are now: ..." answered. "This is wrong": the device stays out of that set and asks to be enrolled anew.
        const wrong = (params as { wrong?: unknown } | null)?.wrong === true;
        const record = await this.record();
        if (!record?.setNotice) return null;
        const seen = { ...record.setNotice, seen: true as const };
        if (wrong && record.state === "standby") await moveDevice(this.options.profile, "removed", { setNotice: seen, reenroll: true });
        else await amendDevice(this.options.profile, { setNotice: seen });
        await this.afterChange();
        return null;
      }
      case "deviceTurnPeek": {
        const d = (params as { d?: unknown } | null)?.d;
        const secret = typeof d === "string" ? fromBase64Url(d) : new Uint8Array();
        const network = this.turnNetwork();
        if (secret.length !== 32) throw new Error("Not a device-set secret");
        if (!network || this.options.offline) return { result: "unreachable" };
        return peekTurn(secret, network);
      }
      case "deviceTakeoverInfo": {
        // What the takeover screen needs: whether it is offered here, which device stops, whether a password is asked.
        const record = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
        if (!record) return { offered: false };
        const target = takeoverTarget(record);
        // A `moving` device whose remover is gone: a device set of its own (`ownSet.ts`), offered with the same screen.
        const moving = record.state === "moving";
        return { offered: moving ? canStartOwnSet(record) : canTakeOver(record), ...(moving ? { ownSet: true } : {}), ...(target ? { device: target } : {}), ...(record.copy ? { copy: record.copy } : {}), password: record.copy === "frozen" || !!record.verifier };
      }
      case "deviceTakeover": {
        const p = (params ?? {}) as { password?: unknown; name?: unknown; lost?: unknown };
        if ((await this.record())?.state === "moving") {
          const outcome = await startOwnSet(await this.ownSetPorts(), { password: typeof p.password === "string" ? p.password : "", name: typeof p.name === "string" ? p.name : "" });
          await this.afterOwnSet(outcome);
          return { kind: outcome };
        }
        const outcome = await forceTakeover({
          read: () => (this.options.readRecord ?? readDeviceRecord)(this.options.profile),
          amend: (patch) => amendDevice(this.options.profile, patch),
          proves: (verifier, password) => provesHandoffPassword(verifier, password),
          ready: () => handoffPakeReady(),
          keeper: () => this.turnKeeper(),
          dropStaging: async () => { await this.handoff?.dropStaging?.(); },
        }, { password: typeof p.password === "string" ? p.password : "", name: typeof p.name === "string" ? p.name : "" });
        // Left `taking` (a source that took its put did not answer the settle read): read again soon, within a bound.
        if (outcome.kind === "wait") this.watchTaking();
        // Lost or stolen: once the profile opens here, the money checklist comes first, then removing that device.
        if (outcome.kind === "start" && p.lost === true) {
          const now = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile);
          if (now?.secretOffer) await amendDevice(this.options.profile, { secretOffer: { ...now.secretOffer, lost: true } }).catch(() => {});
        }
        // Active now: the pages start again into the gate, where the engine raises the counters and starts.
        if (outcome.kind === "start") this.host?.show({ state: "standby", reload: true });
        else { const now = await (this.options.readRecord ?? readDeviceRecord)(this.options.profile); if (now) this.host?.show(viewOf(now)); }
        // What the dialog says: a race lost only when this device wrote; `screen` tells a turn it could not read
        // (`cannot-check`, nothing written), and `exhausted` an address that takes no further record.
        return { kind: outcome.kind, ...("screen" in outcome ? { screen: outcome.screen } : {}), ...(outcome.exhausted ? { exhausted: true } : {}),
          ...("read" in outcome ? { result: outcome.read.result } : {}), ...("state" in outcome ? { state: outcome.state } : {}) };
      }
      case "devicePing": {
        if (typeof key !== "string") throw new Error("Name the device to ping");
        return { ms: await this.ping(key) };
      }
      case "deviceTurnCheck": {
        // Try again on a forced takeover that could not check (`again`): the bound starts over, as a handoff's take does.
        if ((params as { again?: unknown } | null | undefined)?.again === true) await this.takeAgain();
        // Also what a standby screen asks when it comes back to the front: what it shows follows a changed state.
        const outcome = await this.checkAndShow();
        // What a page may know of it: the kind and what to show, never a packet or a key.
        if (!outcome) return null;
        return { kind: outcome.kind, ...("screen" in outcome ? { screen: outcome.screen } : {}), ...("device" in outcome && outcome.device ? { device: outcome.device } : {}),
          ...("state" in outcome ? { state: outcome.state } : {}), ...("read" in outcome ? { result: outcome.read.result } : {}) };
      }
      default: {
        const answer = this.handoff?.call?.(method, params);
        if (answer) return answer;
        throw new Error(`${DEVICE_GATED_ERROR} (${method} is not available yet)`);
      }
    }
  }

  // ---------- a device set of its own (WISP 06 § Removing a device, "When the remover is gone for good") ----------

  /** What `ownSet.ts` needs of this device: its record, its signing key and the turn's sources. */
  private async ownSetPorts(): Promise<OwnSetPorts> {
    const profile = this.options.profile;
    const identity = await deviceIdentity(profile, { loadKey: this.options.loadKey ?? loadDeviceSigningKey });
    if (!identity) throw new TakeoverRefusal("state", "This profile has no device set.");
    return {
      read: () => this.record(),
      amend: (patch) => amendDevice(profile, patch),
      move: (to, patch) => moveDevice(profile, to, patch),
      proves: (verifier, password) => provesHandoffPassword(verifier, password),
      ready: () => handoffPakeReady(),
      signer: (bytes) => identity.key.sign(bytes),
      network: this.options.offline ? null : this.turnNetwork(),
      // Its put and its count run alone among the turn's changes; its settle wait does not hold a `set-update` back.
      exclusive: (work) => this.turnExclusive(work),
    };
  }

  /** What the pages show after it: the app, started again into the gate as the active device, or the state it is in now. */
  private async afterOwnSet(outcome: OwnSetOutcome): Promise<void> {
    if (outcome === "start") { this.host?.show({ state: "standby", reload: true }); return; }
    const now = await this.record().catch(() => null);
    if (now) this.host?.show(viewOf(now));
    if (outcome === "removed") await this.refresh();
  }

  /** A device set of its own that was settling when the app stopped: it settles now. */
  private settleOwnSet(): void {
    void this.ownSetPorts().then(resumeOwnSet).then((outcome) => this.afterOwnSet(outcome)).catch(() => {});
  }

  /** Says goodbye on every link and stops. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.turnTimer = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.handoff?.stop();
    await this.refresh();
  }
}
