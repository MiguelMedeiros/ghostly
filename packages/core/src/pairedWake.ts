import { toBase64Url, utf8Encode, randomBytes } from "./bytes";
import { checkPushEndpoint, pushRequest, vapidKeysMatch, type PushRequest, type PushTarget, type VapidKeys } from "./webPush";

/**
 * Wake-up push (WISP 401 § Wake-up push): a contact whose web app is closed can be woken by this app, with no
 * server of Ghostly's. The contact's app subscribes to its browser's push service and shares, with each paired
 * contact and only on the live session, where to post and how:
 *
 *     {"t":"paired-wake","w":{"e":"https://fcm.googleapis.com/fcm/send/…","p":"<p256dh>","a":"<auth>",
 *                             "vp":"<VAPID public>","vk":"<VAPID private>","k":"<token>"}}
 *     {"t":"paired-wake","w":null}                       (stopped: forget what I shared)
 *
 * When a message to that contact cannot go live (the contact's app is closed), this app posts an encrypted push
 * of a few bytes to the endpoint: `{"wake":1,"k":"<token>"}`. It says nothing about the message: the contact's
 * app shows "New message", opens on a tap, connects and fetches the message itself. The token is the contact's
 * own name for this chat, different for every contact, so its app knows which chat (and whether it is muted)
 * without the push service learning anything: every wake-up is padded to one size (`PUSH_PAD_BYTES`), so it sees that
 * a push happened, and when; only the time to live and a call's repeats set a call, an online notice or a device
 * handoff apart (an online notice has a handoff's time to live).
 *
 * It needs `wake/1` in `paired-capabilities` on both sides. The VAPID key pair belongs to that one subscription,
 * so sharing its private half lets a contact post to that subscription and nothing else. Rotating it (a new
 * subscription, new tokens) is how the contact's app revokes everyone it no longer shares with.
 */

export { WAKE_SESSION_CAPABILITY as WAKE_CAPABILITY } from "./pairedCapabilities";
export const WAKE_FRAME = "paired-wake";

/** At most one wake-up per contact in this long. A burst of messages is one push. */
export const WAKE_INTERVAL_MS = 5 * 60_000;
/**
 * A wake-up that did not reach the push service (no network, the push relay did not forward it, the push service
 * answered 429 or 5xx) is not the contact's wake-up: the next one may go this long after it, not 5 minutes. Never a
 * retry of that one; only a pause, so a relay that is refusing is not asked again on every message.
 */
export const WAKE_RETRY_MS = 30_000;
/** A wake-up that has not reached the phone within this is no use: the push service may drop it. */
export const WAKE_TTL_SECONDS = 60 * 60;
/** The VAPID subject push services ask for: who to contact about abuse. The project, never a person. */
export const WAKE_SUBJECT = "https://ghostly.tools";

/**
 * What a contact shares: its push subscription, the key pair it was made with, and its token for this chat. `online`:
 * it wants an online notice when this side comes online while its app is closed (`o: 1`, revision 2026-10-27).
 */
export interface WakeTarget extends PushTarget {
  vapid: VapidKeys;
  token: string;
  online?: true;
}

export type WakeFrame = {
  t: typeof WAKE_FRAME;
  w: { e: string; p: string; a: string; vp: string; vk: string; k: string; o?: 1 } | null;
};

/** A fresh per-contact token: 16 random bytes, base64url. */
export function newWakeToken(): string {
  return toBase64Url(randomBytes(16));
}

export function wakeFrame(target: WakeTarget | null): WakeFrame {
  return {
    t: WAKE_FRAME,
    w: target && { e: target.endpoint, p: target.p256dh, a: target.auth, vp: target.vapid.publicKey, vk: target.vapid.privateKey, k: target.token, ...(target.online && { o: 1 as const }) },
  };
}

const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
const B64URL = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * What a `paired-wake` frame says: the contact's target, null when it stopped sharing, or undefined when the frame
 * is malformed (then it says nothing, and what the contact said before stands). The endpoint must be an https
 * push service on a public host name, and the key pair must be a pair.
 */
export function parseWakeFrame(frame: Record<string, unknown>): WakeTarget | null | undefined {
  if (frame.w === null) return null;
  const w = frame.w as Record<string, unknown> | undefined;
  if (!w || typeof w !== "object") return undefined;
  const { e, p, a, vp, vk, k, o } = w;
  if (typeof e !== "string" || ![p, a, vp, vk].every((v) => typeof v === "string" && B64URL.test(v)) || typeof k !== "string" || !TOKEN.test(k)) return undefined;
  try { checkPushEndpoint(e); } catch { return undefined; }
  const target: WakeTarget = { endpoint: e, p256dh: p as string, auth: a as string, vapid: { publicKey: vp as string, privateKey: vk as string }, token: k, ...(o === 1 && { online: true as const }) };
  if (!vapidKeysMatch(target.vapid)) return undefined;
  return target;
}

/**
 * What a wake-up is for: a message waits, or a call does (the caller rings until the contact's app is live, then
 * calls), or this side just came online (revision 2026-10-27; only to a contact that asked, `online`). The receiving
 * app picks its own words for each; the push says nothing more.
 */
export type WakeKind = "message" | "call" | "online";

/** At most one online notice per contact in this long, whatever the message wake-ups do. Kept across restarts. */
export const WAKE_ONLINE_INTERVAL_MS = 30 * 60_000;
/** An online notice the phone gets later than this is stale: worse than none. */
export const WAKE_ONLINE_TTL_SECONDS = 5 * 60;
/** How long after this side comes online it waits for the chat to go live before it says so: a live contact needs no push. */
export const WAKE_ONLINE_DELAY_MS = 30_000;
/**
 * Most online notices that go out in `WAKE_ONLINE_BATCH_MS`; the rest wait for the next one. A page posts its wake-ups
 * through a push relay, which takes 30 a minute from one address: all at once, a profile with 30 contacts that asked
 * spent the whole minute, and a call or message wake-up right after was refused.
 */
export const WAKE_ONLINE_BATCH = 10;
export const WAKE_ONLINE_BATCH_MS = 60_000;

/** At most one call wake-up per contact in this long: a caller who tries again at once is not a new push. */
export const WAKE_CALL_INTERVAL_MS = 30_000;
/** How long a caller waits for the woken contact's app to come live before giving up. */
export const WAKE_CALL_WAIT_MS = 60_000;
/** A call wake-up is useless once the caller stopped waiting: the push service may drop it after this. */
export const WAKE_CALL_TTL_SECONDS = 60;

/** The wake-up's plaintext: the contact's token for this chat, and whether it is for a call or an online notice. Nothing else. */
export function wakePayload(token: string, kind: WakeKind = "message"): Uint8Array {
  return utf8Encode(JSON.stringify({ wake: 1, k: token, ...(kind === "call" && { c: 1 }), ...(kind === "online" && { o: 1 }) }));
}

/**
 * A wake-up as the receiving service worker reads it: the token and its kind; null for anything else. `device`: one of
 * the person's own devices asks this one to open for a handoff (WISP 06 § Push and the phone, `{"wake":1,"k":…,"d":1}`).
 * The flag alone proves nothing: the worker believes it only for a token it gave one of its own devices.
 */
export function readWake(text: string | null | undefined): { token: string; kind: WakeKind | "device" } | null {
  if (!text || text.length > 200) return null;
  try {
    const value = JSON.parse(text) as { wake?: unknown; k?: unknown; c?: unknown; d?: unknown; o?: unknown };
    if (value?.wake !== 1 || typeof value.k !== "string" || !TOKEN.test(value.k)) return null;
    return { token: value.k, kind: value.d === 1 ? "device" : value.c === 1 ? "call" : value.o === 1 ? "online" : "message" };
  } catch {
    return null;
  }
}

/** A device wake-up is useless once the device that asked stopped waiting for its handoff. */
export const DEVICE_WAKE_TTL_SECONDS = 5 * 60;

/**
 * The request that wakes another of the person's devices for a handoff (WISP 06 § Push and the phone): sent as a
 * wake-up to a contact is, with body `{"wake":1,"k":"<token>","d":1}`, where the token is the one that device gave this
 * one on their device link. Throws `WebPushError` when the target cannot be used.
 */
export function deviceWakeRequest(target: WakeTarget, now = Date.now()): PushRequest {
  return pushRequest(target, target.vapid, utf8Encode(JSON.stringify({ wake: 1, k: target.token, d: 1 })), {
    subject: WAKE_SUBJECT, ttlSeconds: DEVICE_WAKE_TTL_SECONDS, now,
  });
}

/** The token a wake-up carries; null for anything else. */
export function readWakePayload(text: string | null | undefined): string | null {
  return readWake(text)?.token ?? null;
}

/** The request that wakes the contact. Throws `WebPushError` when the target cannot be used. */
export function wakeRequest(target: WakeTarget, now = Date.now(), kind: WakeKind = "message"): PushRequest {
  return pushRequest(target, target.vapid, wakePayload(target.token, kind), {
    subject: WAKE_SUBJECT, ttlSeconds: kind === "call" ? WAKE_CALL_TTL_SECONDS : kind === "online" ? WAKE_ONLINE_TTL_SECONDS : WAKE_TTL_SECONDS, now,
  });
}

/** One wake-up per contact per `WAKE_INTERVAL_MS`. Kept in memory: a restart may send one more, never a flood. */
export class WakeLimiter {
  private readonly last = new Map<string, number>();
  /** When each contact's last wake-up was taken, as `take` was told: `last` moves when the clock steps back, this does not. */
  private readonly taken = new Map<string, number>();
  private latest = -Infinity;
  constructor(private readonly interval = WAKE_INTERVAL_MS) {}
  private syncClock(now: number): void {
    if (now < this.latest) {
      const step = this.latest - now;
      for (const [key, at] of this.last) this.last.set(key, Math.min(at - step, now));
    }
    this.latest = now;
  }
  /** Whether a wake-up to `contact` may go now; if so, it counts as sent. */
  take(contact: string, now = Date.now()): boolean {
    this.syncClock(now);
    const before = this.last.get(contact);
    if (before !== undefined && now - before < this.interval) return false;
    this.last.set(contact, now);
    this.taken.set(contact, now);
    return true;
  }
  /**
   * The wake-up taken at `takenAt` did not reach the push service: it does not count, and the next may go
   * `retryMs` from now. Nothing changes when another was taken since, or the count started over.
   */
  missed(contact: string, takenAt: number, retryMs = WAKE_RETRY_MS, now = Date.now()): void {
    if (this.taken.get(contact) !== takenAt) return;
    this.taken.delete(contact);
    this.syncClock(now);
    this.last.set(contact, now - this.interval + Math.min(retryMs, this.interval));
  }
  /** The contact answered (it is live again): the next time it is away, it may be woken at once. */
  reset(contact: string): void {
    this.last.delete(contact);
    this.taken.delete(contact);
  }
}

/**
 * What a push relay is asked (Settings → Network → Push relay): a browser page may not post to a push service
 * itself (the services answer without CORS), so it can hand the finished request to a relay the person chose,
 * which posts it as it is. The relay learns what the push service learns, plus this device's address.
 *
 *     POST <relay>   {"endpoint":"https://…","headers":{"Authorization":"vapid …",…},"body":"<base64url>"}
 */
export function relayRequest(request: PushRequest): { endpoint: string; headers: Record<string, string>; body: string } {
  return { endpoint: request.url, headers: request.headers, body: toBase64Url(request.body) };
}

