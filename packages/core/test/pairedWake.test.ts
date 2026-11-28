import { describe, expect, it } from "vitest";
import { p256 } from "@noble/curves/nist.js";
import { fromBase64Url, toBase64Url, utf8Decode } from "../src/bytes";
import { KNOWN_SESSION_CAPABILITIES } from "../src/pairedCapabilities";
import {
  DEVICE_WAKE_TTL_SECONDS, WAKE_CALL_TTL_SECONDS, WAKE_CAPABILITY, WAKE_ONLINE_TTL_SECONDS, WAKE_INTERVAL_MS, WAKE_RETRY_MS, WakeLimiter, deviceWakeRequest, newWakeToken, parseWakeFrame, readWake, readWakePayload, relayRequest, wakeFrame, wakeRequest, type WakeTarget,
} from "../src/pairedWake";
import { decryptPushPayload, generateVapidKeys } from "../src/webPush";

// covers: push.wake.exchange, push.wake.rate-limit, devices.push.wake

function subscription() {
  const secret = p256.utils.randomSecretKey();
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const target: WakeTarget = {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc:def", p256dh: toBase64Url(p256.getPublicKey(secret, false)), auth: toBase64Url(auth),
    vapid: generateVapidKeys(), token: newWakeToken(),
  };
  return { target, secret, auth };
}

describe("sharing a push subscription with a contact", () => {
  it("is a session capability like the others", () => {
    expect(WAKE_CAPABILITY).toBe("wake/1");
    expect(KNOWN_SESSION_CAPABILITIES).toContain("wake/1");
  });

  it("round-trips through the frame", () => {
    const { target } = subscription();
    const frame = JSON.parse(JSON.stringify(wakeFrame(target)));
    expect(frame.t).toBe("paired-wake");
    expect(parseWakeFrame(frame)).toEqual(target);
  });

  it("says whether this side wants online notices (`o`, on unless turned off); an older side's frame has none", () => {
    const { target } = subscription();
    const frame = JSON.parse(JSON.stringify(wakeFrame({ ...target, online: true })));
    expect(frame.w.o).toBe(1);
    expect(parseWakeFrame(frame)).toEqual({ ...target, online: true });
    expect(wakeFrame(target).w).not.toHaveProperty("o");
    expect(parseWakeFrame({ t: "paired-wake", w: { ...wakeFrame(target).w, o: 0 } })).toEqual(target);
    expect(parseWakeFrame({ t: "paired-wake", w: { ...wakeFrame(target).w, o: "1" } })).toEqual(target);
  });

  it("null says: forget what I shared", () => {
    expect(wakeFrame(null)).toEqual({ t: "paired-wake", w: null });
    expect(parseWakeFrame({ t: "paired-wake", w: null })).toBeNull();
  });

  it("a malformed frame says nothing (undefined), so what was shared before stands", () => {
    const { target } = subscription();
    const good = wakeFrame(target).w!;
    const bad = [
      {},
      { w: "x" },
      { w: { ...good, e: "http://fcm.googleapis.com/x" } },
      { w: { ...good, e: "https://192.168.1.1/push" } },
      { w: { ...good, e: "https://localhost/push" } },
      { w: { ...good, k: "short" } },
      { w: { ...good, vk: generateVapidKeys().privateKey } },
      { w: { ...good, p: "not base64url!" } },
    ];
    for (const frame of bad) expect(parseWakeFrame(frame as Record<string, unknown>)).toBeUndefined();
  });
});

describe("the wake-up itself", () => {
  it("carries only the contact's token for the chat, encrypted to its subscription", () => {
    const { target, secret, auth } = subscription();
    const request = wakeRequest(target);
    expect(request.url).toBe(target.endpoint);
    expect(request.headers.TTL).toBe("3600");
    const text = utf8Decode(decryptPushPayload(request.body, secret, auth));
    expect(JSON.parse(text)).toEqual({ wake: 1, k: target.token });
    expect(readWakePayload(text)).toBe(target.token);
  });

  it("a call says so (and nothing more), with a short time to live: a late call wake-up is no use", () => {
    const { target, secret, auth } = subscription();
    const request = wakeRequest(target, Date.now(), "call");
    expect(request.headers.TTL).toBe(String(WAKE_CALL_TTL_SECONDS));
    const text = utf8Decode(decryptPushPayload(request.body, secret, auth));
    expect(JSON.parse(text)).toEqual({ wake: 1, k: target.token, c: 1 });
    expect(readWake(text)).toEqual({ token: target.token, kind: "call" });
    expect(readWake(JSON.stringify({ wake: 1, k: target.token }))).toEqual({ token: target.token, kind: "message" });
  });

  it("a device wake-up (WISP 06 § Push and the phone) carries the token and the device flag, and lives a few minutes", () => {
    const { target, secret, auth } = subscription();
    const request = deviceWakeRequest(target);
    expect(request.url).toBe(target.endpoint);
    expect(request.headers.TTL).toBe(String(DEVICE_WAKE_TTL_SECONDS));
    const text = utf8Decode(decryptPushPayload(request.body, secret, auth));
    expect(JSON.parse(text)).toEqual({ wake: 1, k: target.token, d: 1 });
    expect(readWake(text)).toEqual({ token: target.token, kind: "device" });
    // The device flag wins over a call's: a device never rings another.
    expect(readWake(JSON.stringify({ wake: 1, k: target.token, c: 1, d: 1 }))?.kind).toBe("device");
  });

  it("an online notice (revision 2026-10-27) says so and nothing more, and lives five minutes: a stale \"online\" is worse than none", () => {
    const { target, secret, auth } = subscription();
    const request = wakeRequest(target, Date.now(), "online");
    expect(request.headers.TTL).toBe(String(WAKE_ONLINE_TTL_SECONDS));
    expect(WAKE_ONLINE_TTL_SECONDS).toBe(300);
    // Per-kind times to live (WISP 401 § Privacy): an online notice has a handoff's, so it adds no value of its own.
    expect(WAKE_ONLINE_TTL_SECONDS).toBe(DEVICE_WAKE_TTL_SECONDS);
    const text = utf8Decode(decryptPushPayload(request.body, secret, auth));
    expect(JSON.parse(text)).toEqual({ wake: 1, k: target.token, o: 1 });
    expect(readWake(text)).toEqual({ token: target.token, kind: "online" });
    // A call or a device flag wins: an online notice never hides one.
    expect(readWake(JSON.stringify({ wake: 1, k: target.token, c: 1, o: 1 }))?.kind).toBe("call");
    expect(readWake(JSON.stringify({ wake: 1, k: target.token, d: 1, o: 1 }))?.kind).toBe("device");
  });

  it("a message, a call, an online notice and a device wake-up are the same size on the wire, whatever the token's length", () => {
    for (const token of [newWakeToken(), "a".repeat(16), "b".repeat(64)]) {
      const { target, secret, auth } = subscription();
      const t = { ...target, token };
      const sizes = [wakeRequest(t), wakeRequest(t, Date.now(), "call"), wakeRequest(t, Date.now(), "online"), deviceWakeRequest(t)].map((request) => {
        readWake(utf8Decode(decryptPushPayload(request.body, secret, auth)));
        return request.body.length;
      });
      expect(new Set(sizes).size).toBe(1);
      expect(relayRequest(wakeRequest(t)).body.length).toBe(relayRequest(deviceWakeRequest(t)).body.length);
      expect(relayRequest(wakeRequest(t, Date.now(), "online")).body.length).toBe(relayRequest(wakeRequest(t)).body.length);
    }
  });

  it("the receiver reads nothing else as a wake-up", () => {
    for (const text of [null, "", "{}", '{"wake":2,"k":"aaaaaaaaaaaaaaaaaaaaaa"}', '{"wake":1,"k":"<script>"}', "not json", "x".repeat(500)]) {
      expect(readWakePayload(text)).toBeNull();
    }
  });

  it("goes through a relay as the finished request", () => {
    const { target } = subscription();
    const request = wakeRequest(target);
    const relayed = relayRequest(request);
    expect(relayed.endpoint).toBe(target.endpoint);
    expect(relayed.headers).toEqual(request.headers);
    expect(fromBase64Url(relayed.body)).toEqual(request.body);
  });
});

describe("at most one wake-up per contact per interval", () => {
  it("a burst of messages is one push; a new one once the interval passed or the contact came back", () => {
    const limiter = new WakeLimiter();
    const t = 1_800_000_000_000;
    expect(limiter.take("ana", t)).toBe(true);
    expect(limiter.take("ana", t + 1000)).toBe(false);
    expect(limiter.take("bo", t + 1000)).toBe(true);
    expect(limiter.take("ana", t + WAKE_INTERVAL_MS - 1)).toBe(false);
    expect(limiter.take("ana", t + WAKE_INTERVAL_MS)).toBe(true);
    limiter.reset("ana");
    expect(limiter.take("ana", t + WAKE_INTERVAL_MS + 1)).toBe(true);
  });

  it("one that did not reach the push service does not count: the next may go a short pause after it failed", () => {
    const limiter = new WakeLimiter();
    const t = 1_800_000_000_000;
    expect(limiter.take("ana", t)).toBe(true);
    limiter.missed("ana", t, WAKE_RETRY_MS, t + 5000);
    expect(limiter.take("ana", t + 5000 + WAKE_RETRY_MS - 1)).toBe(false);
    expect(limiter.take("ana", t + 5000 + WAKE_RETRY_MS)).toBe(true);
    // A miss of an older one, or after the count started over, changes nothing.
    limiter.missed("ana", t, WAKE_RETRY_MS, t + 5000 + WAKE_RETRY_MS);
    expect(limiter.take("ana", t + 5000 + 2 * WAKE_RETRY_MS)).toBe(false);
    limiter.reset("ana");
    limiter.missed("ana", t, WAKE_RETRY_MS, t);
    expect(limiter.take("ana", t + 1)).toBe(true);
    // A limit shorter than the pause (a call's) is never made longer.
    const calls = new WakeLimiter(10_000);
    expect(calls.take("ana", t)).toBe(true);
    calls.missed("ana", t, WAKE_RETRY_MS, t);
    expect(calls.take("ana", t + 10_000)).toBe(true);
  });

  it("a clock stepped back neither holds wake-ups for the step nor lets backward jitter bypass the interval", () => {
    const limiter = new WakeLimiter();
    let now = 1_800_003_600_000;
    expect(limiter.take("ana", now)).toBe(true);
    now += 120_000;
    expect(limiter.take("bo", now)).toBe(true);

    // Clock steps back by an hour: neither contact waits an hour, and neither bypasses the remaining interval.
    now -= 60 * 60_000;
    expect(limiter.take("ana", now)).toBe(false);
    expect(limiter.take("bo", now)).toBe(false);
    expect(limiter.take("ana", now + (WAKE_INTERVAL_MS - 120_000) - 1)).toBe(false);
    expect(limiter.take("ana", now + (WAKE_INTERVAL_MS - 120_000))).toBe(true);

    // An in-flight push taken before the clock step that later fails still shortens its wait to retryMs.
    const calls = new WakeLimiter(30_000);
    const takenAt = 1_800_003_600_000;
    expect(calls.take("ana", takenAt)).toBe(true);
    const stepped = takenAt - 60 * 60_000;
    calls.missed("ana", takenAt, 10_000, stepped);
    expect(calls.take("ana", stepped + 9_999)).toBe(false);
    expect(calls.take("ana", stepped + 10_000)).toBe(true);
  });

  it("a wake-up that fails after the clock stepped back still waits only the short pause when another contact was woken meanwhile", () => {
    const takenAt = 1_800_003_600_000;
    const stepped = takenAt - 60 * 60_000 + 1000;
    const failedAt = stepped + 5000;

    // Another contact's wake-up after the step moves ana's wait with the clock; her miss still counts.
    const limiter = new WakeLimiter();
    expect(limiter.take("ana", takenAt)).toBe(true);
    expect(limiter.take("bo", stepped)).toBe(true);
    limiter.missed("ana", takenAt, WAKE_RETRY_MS, failedAt);
    // The same miss told twice does not push the pause further.
    limiter.missed("ana", takenAt, WAKE_RETRY_MS, failedAt + 20_000);
    expect(limiter.take("ana", failedAt + WAKE_RETRY_MS - 1)).toBe(false);
    expect(limiter.take("ana", failedAt + WAKE_RETRY_MS)).toBe(true);

    // Without the other contact's wake-up: the same.
    const alone = new WakeLimiter();
    expect(alone.take("ana", takenAt)).toBe(true);
    alone.missed("ana", takenAt, WAKE_RETRY_MS, failedAt);
    expect(alone.take("ana", failedAt + WAKE_RETRY_MS - 1)).toBe(false);
    expect(alone.take("ana", failedAt + WAKE_RETRY_MS)).toBe(true);

    // A miss of an older wake-up, after a newer one was taken past the step, changes nothing.
    const older = new WakeLimiter();
    expect(older.take("ana", takenAt)).toBe(true);
    expect(older.take("bo", stepped)).toBe(true);
    const newer = stepped + WAKE_INTERVAL_MS;
    expect(older.take("ana", newer)).toBe(true);
    older.missed("ana", takenAt, WAKE_RETRY_MS, newer + 1000);
    expect(older.take("ana", newer + 1000 + WAKE_RETRY_MS)).toBe(false);
    expect(older.take("ana", newer + WAKE_INTERVAL_MS - 1)).toBe(false);
    expect(older.take("ana", newer + WAKE_INTERVAL_MS)).toBe(true);

    // A clock that only moves forward: another contact's wake-up in between changes nothing either.
    const forward = new WakeLimiter();
    expect(forward.take("ana", takenAt)).toBe(true);
    expect(forward.take("bo", takenAt + 60_000)).toBe(true);
    forward.missed("ana", takenAt, WAKE_RETRY_MS, takenAt + 65_000);
    expect(forward.take("ana", takenAt + 65_000 + WAKE_RETRY_MS - 1)).toBe(false);
    expect(forward.take("ana", takenAt + 65_000 + WAKE_RETRY_MS)).toBe(true);
  });
});
