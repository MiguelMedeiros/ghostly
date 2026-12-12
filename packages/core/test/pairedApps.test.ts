import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { concatBytes, toZ32, utf8Encode } from "../src/bytes";
import { LIMITS, type FrameChannel } from "../src/frames";
import { GhostLink, type GhostLinkOptions } from "../src/ghostlink";
import { createIdentity, identityFromSeed } from "../src/identity";
import { createLink } from "../src/invite";
import { APPS_CAPABILITY, KNOWN_SESSION_CAPABILITIES, sessionCapabilitiesFrame } from "../src/pairedCapabilities";
import { isAppRef } from "../src/appStatements";
import {
  APP_DATA_MAX_BYTES, APP_FRAME, APP_PEER_OPEN_MAX, APP_RATE_LIMIT, APP_RESUME_GRACE_MS, APP_RATE_WINDOW_MS, APP_SEND_LIMIT, AppSessions, appCloseFrame, appDataBytes,
  appDataFrame, appOpenFrame, chatAppId, isAppVersion, isChatAppId, parseAppFrame, readAppFrame, type AppFrameEvent,
} from "../src/pairedApps";
import type { BoundChannel, NativeBinding, NativeEndpoint } from "../src/pairedTransports";
// covers: apps.chat.wire

/**
 * Mini-apps in a chat (WISP 1200 § In a chat: `apps/1`): the chat app id, the `paired-app` frames and the limits a
 * receiver enforces. `vectors/app-chat.json` is what this file builds from fixed labels, checked in: write it again
 * with `APPS_VECTORS_WRITE=1 npx vitest run test/pairedApps.test.ts`. Every key here is a test value made from a label.
 */

const FILE = fileURLToPath(new URL("./vectors/app-chat.json", import.meta.url));
const seed = (label: string) => sha256(utf8Encode(`ghostly apps vectors: ${label}`));
const key = (label: string) => identityFromSeed(seed(label)).publicKey;
const hexOf = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
/** A string whose JSON is exactly `bytes` long: the quotes and that many minus two ASCII letters. */
const jsonOf = (bytes: number) => "x".repeat(bytes - 2);

function build() {
  const ana = key("ana participation"), bob = key("bob participation"), carol = key("carol participation");
  const publisher = toZ32(key("chess publisher"));
  const chess = `${publisher}/chess`, snake = `${publisher}/snake`;
  const [low, high] = [ana, bob].sort((x, y) => { for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; });
  const id = chatAppId(ana, bob, chess);
  const frame = (fields: Record<string, unknown>) => ({ t: APP_FRAME, ...fields });
  return {
    about: {
      pins: "The chat app id and the paired-app frames of apps/1",
      wisp: "WISP 1200, In a chat: apps/1",
      test: "packages/core/test/pairedApps.test.ts (APPS_VECTORS_WRITE=1 writes it again)",
      encodings: "keys z-base32; hmacKey hex; chat app ids base64url without padding; dataBytes is d as compact UTF-8 JSON",
    },
    inputs: {
      labels: "every key is the Ed25519 public key of the seed SHA-256(\"ghostly apps vectors: <label>\")",
      ana: toZ32(ana), bob: toZ32(bob), carol: toZ32(carol), publisher,
      hmacKey: { keys: [toZ32(ana), toZ32(bob)], value: hexOf(sha256(concatBytes(utf8Encode("ghostly-apps/1"), new Uint8Array([0]), low, high))) },
    },
    ids: [
      { name: "chess, Ana and Bob", keys: [toZ32(ana), toZ32(bob)], ref: chess, id },
      { name: "chess, Bob and Ana (the same id)", keys: [toZ32(bob), toZ32(ana)], ref: chess, id: chatAppId(bob, ana, chess) },
      { name: "snake, Ana and Bob", keys: [toZ32(ana), toZ32(bob)], ref: snake, id: chatAppId(ana, bob, snake) },
      { name: "chess, Ana and Carol (another chat)", keys: [toZ32(ana), toZ32(carol)], ref: chess, id: chatAppId(ana, carol, chess) },
    ],
    valid: [
      { name: "open", frame: frame({ a: id, o: "open", v: "1.2.0" }), reads: { a: id, o: "open", v: "1.2.0" } },
      { name: "open, a prerelease with build metadata", frame: frame({ a: id, o: "open", v: "2.0.0-rc.1+build.5" }), reads: { a: id, o: "open", v: "2.0.0-rc.1+build.5" } },
      { name: "close", frame: frame({ a: id, o: "close" }), reads: { a: id, o: "close" } },
      // A data frame reads as its `a` and its `d`, unchanged; `dataBytes` is what the 32 KiB cap measures.
      { name: "data, small", frame: frame({ a: id, d: { move: "e2e4", n: 1 } }), dataBytes: 21 },
      { name: "data, null", frame: frame({ a: id, d: null }), dataBytes: 4 },
      { name: "data, exactly 32 KiB", frame: frame({ a: id, d: jsonOf(APP_DATA_MAX_BYTES) }), dataBytes: APP_DATA_MAX_BYTES },
      { name: "an unknown key is ignored", frame: frame({ a: id, o: "close", x: 1 }), reads: { a: id, o: "close" } },
    ],
    invalid: [
      { name: "d one byte past 32 KiB", refusal: "too-large", frame: frame({ a: id, d: jsonOf(APP_DATA_MAX_BYTES + 1) }) },
      { name: "an unknown o", refusal: "unknown-o", frame: frame({ a: id, o: "pause" }) },
      { name: "no a", refusal: "bad-a", frame: frame({ o: "close" }) },
      { name: "an a of 21 characters", refusal: "bad-a", frame: frame({ a: id.slice(1), o: "close" }) },
      { name: "an a of 23 characters", refusal: "bad-a", frame: frame({ a: `${id}A`, o: "close" }) },
      { name: "an a with padding", refusal: "bad-a", frame: frame({ a: `${id.slice(2)}==`, o: "close" }) },
      { name: "both o and d", refusal: "o-and-d", frame: frame({ a: id, o: "close", d: 1 }) },
      { name: "neither o nor d", refusal: "no-o-or-d", frame: frame({ a: id }) },
      { name: "open without v", refusal: "bad-v", frame: frame({ a: id, o: "open" }) },
      { name: "open with a v that is not semantic versioning", refusal: "bad-v", frame: frame({ a: id, o: "open", v: "1.2" }) },
      { name: "open with a v past 64 characters", refusal: "bad-v", frame: frame({ a: id, o: "open", v: `1.0.0-${"a".repeat(59)}` }) },
    ],
  };
}

type Vectors = ReturnType<typeof build>;

describe("app-chat vectors", () => {
  it("match the checked-in file", () => {
    const built = build();
    if (process.env.APPS_VECTORS_WRITE === "1" || !existsSync(FILE)) writeFileSync(FILE, `${JSON.stringify(built, null, 2)}\n`);
    expect(built).toEqual(JSON.parse(readFileSync(FILE, "utf8")) as Vectors);
  });

  it("are read as the file says", () => {
    const file = JSON.parse(readFileSync(FILE, "utf8")) as Vectors;
    // One pair of keys in both orders gives one id; another app or another chat gives another.
    expect(file.ids[0].id).toBe(file.ids[1].id);
    expect(new Set(file.ids.map(v => v.id)).size).toBe(3);
    for (const v of file.ids) expect(isChatAppId(v.id)).toBe(true);
    for (const v of file.valid) {
      const { a, d } = v.frame as unknown as { a: string; d: unknown };
      const reads = "reads" in v ? v.reads : { a, d };
      expect(readAppFrame(v.frame), v.name).toEqual({ ok: true, frame: { t: APP_FRAME, ...reads } });
      if ("dataBytes" in v) expect(appDataBytes(d), v.name).toBe(v.dataBytes);
    }
    for (const v of file.invalid) expect(readAppFrame(v.frame), v.name).toEqual({ ok: false, refusal: v.refusal });
  });
});

describe("the chat app id", () => {
  const ana = createIdentity().publicKey, bob = createIdentity().publicKey;
  const ref = `${toZ32(createIdentity().publicKey)}/chess`;

  it("is 22 characters, the same from both sides, and differs per app and per chat", () => {
    const id = chatAppId(ana, bob, ref);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(chatAppId(bob, ana, ref)).toBe(id);
    expect(chatAppId(ana, bob, ref.replace("/chess", "/snake"))).not.toBe(id);
    expect(chatAppId(ana, createIdentity().publicKey, ref)).not.toBe(id);
  });

  it("takes only an app reference and 32-byte keys", () => {
    expect(() => chatAppId(ana, bob, "chess")).toThrow();
    expect(() => chatAppId(ana.slice(1), bob, ref)).toThrow();
    const publisher = ref.slice(0, 52);
    for (const good of [ref, `${publisher}/a`, `${publisher}/a-${"b".repeat(29)}`]) expect(isAppRef(good), good).toBe(true);
    for (const bad of [`${publisher}/Chess`, `${publisher}/1chess`, `${publisher}/`, `${publisher}/${"a".repeat(33)}`, `${publisher.slice(1)}/chess`,
      `${publisher}x/chess`, `${publisher}/chess/x`, `${"l".repeat(52)}/chess`, 7, null])
      expect(isAppRef(bad), String(bad)).toBe(false);
    // The last character of a 32-byte key carries 4 bits: a key with the other bit set is not canonical.
    const last = publisher.at(-1)!, alphabet = "ybndrfg8ejkmcpqxot1uwisza345h769";
    const other = alphabet[alphabet.indexOf(last) ^ 1];
    expect(isAppRef(`${publisher.slice(0, 51)}${other}/chess`)).toBe(false);
  });

  it("versions are semantic versioning, at most 64 characters", () => {
    for (const good of ["0.0.1", "1.2.0", "10.20.30-alpha.1+exp.sha.5114f85"]) expect(isAppVersion(good), good).toBe(true);
    for (const bad of ["1.2", "v1.2.0", "01.2.0", "1.2.0 ", `1.0.0-${"a".repeat(59)}`, 1, undefined]) expect(isAppVersion(bad), String(bad)).toBe(false);
  });
});

describe("frames", () => {
  const id = chatAppId(createIdentity().publicKey, createIdentity().publicKey, `${toZ32(createIdentity().publicKey)}/chess`);

  it("are built as the WISP writes them, and read back", () => {
    expect(JSON.stringify(appOpenFrame(id, "1.0.0"))).toBe(`{"t":"paired-app","a":"${id}","o":"open","v":"1.0.0"}`);
    expect(JSON.stringify(appCloseFrame(id))).toBe(`{"t":"paired-app","a":"${id}","o":"close"}`);
    expect(JSON.stringify(appDataFrame(id, [1, "x"]))).toBe(`{"t":"paired-app","a":"${id}","d":[1,"x"]}`);
    for (const frame of [appOpenFrame(id, "1.0.0"), appCloseFrame(id), appDataFrame(id, { a: 1 })]) expect(parseAppFrame(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
  });

  it("refuses to build what a reader would drop", () => {
    expect(() => appOpenFrame(id, "1.0")).toThrow();
    expect(() => appOpenFrame("short", "1.0.0")).toThrow();
    expect(() => appDataFrame(id, jsonOf(APP_DATA_MAX_BYTES + 1))).toThrow();
    expect(() => appDataFrame(id, undefined)).toThrow();
    expect(appDataFrame(id, jsonOf(APP_DATA_MAX_BYTES))).toBeTruthy();
  });

  it("measures data as UTF-8, and a full frame fits under the session's 60 KiB", () => {
    expect(appDataBytes("é")).toBe(4);
    expect(appDataBytes(undefined)).toBe(Infinity);
    expect(appDataBytes(10n)).toBe(Infinity);
    expect(JSON.stringify(appDataFrame(id, jsonOf(APP_DATA_MAX_BYTES))).length).toBeLessThan(60 * 1024);
  });
});

describe("the receiver's limits", () => {
  const ids = Array.from({ length: APP_PEER_OPEN_MAX + 2 }, () => chatAppId(createIdentity().publicKey, createIdentity().publicKey, `${toZ32(createIdentity().publicKey)}/chess`));
  const [id, other] = ids;
  const wire = (frame: object) => JSON.parse(JSON.stringify(frame)) as Record<string, unknown>;
  const sessions = (clock = { now: 1_000 }) => ({ clock, apps: new AppSessions(new Map(), () => clock.now, () => clock.now) });

  it("takes data only for an app open on both sides", () => {
    const { apps } = sessions();
    expect(apps.receive(wire(appDataFrame(id, 1)))).toBeNull();
    expect(apps.receive(wire(appOpenFrame(id, "1.0.0")))).toEqual({ app: id, o: "open", v: "1.0.0" });
    // The peer is open, this side is not.
    expect(apps.receive(wire(appDataFrame(id, 1)))).toBeNull();
    apps.open.set(id, "1.0.0");
    expect(apps.receive(wire(appDataFrame(id, 1)))).toEqual({ app: id, d: 1 });
    expect(apps.receive(wire(appCloseFrame(id)))).toEqual({ app: id, o: "close" });
    expect(apps.receive(wire(appDataFrame(id, 2)))).toBeNull();
    // A close for an app the peer did not have open says nothing.
    expect(apps.receive(wire(appCloseFrame(id)))).toBeNull();
  });

  it("drops data past 32 KiB, and anything malformed", () => {
    const { apps } = sessions();
    apps.open.set(id, "1.0.0");
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    expect(apps.receive({ t: APP_FRAME, a: id, d: jsonOf(APP_DATA_MAX_BYTES + 1) })).toBeNull();
    expect(apps.receive({ t: APP_FRAME, a: id, d: jsonOf(APP_DATA_MAX_BYTES) })).toEqual({ app: id, d: jsonOf(APP_DATA_MAX_BYTES) });
    for (const bad of [{ t: APP_FRAME, a: id, o: "close", d: 1 }, { t: APP_FRAME, a: id, o: "open" }, { t: APP_FRAME, a: 7, d: 1 }, { t: APP_FRAME, a: id }])
      expect(apps.receive(bad)).toBeNull();
  });

  it("takes 50 frames a second per app, the next only once the window moves", () => {
    const { apps, clock } = sessions();
    apps.open.set(id, "1.0.0");
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    const taken = () => Array.from({ length: APP_RATE_LIMIT + 10 }, (_, n) => apps.receive(wire(appDataFrame(id, n)))).filter(Boolean).length;
    // The open counted too.
    expect(taken()).toBe(APP_RATE_LIMIT - 1);
    // Another app has its own budget.
    expect(apps.receive(wire(appOpenFrame(other, "1.0.0")))).not.toBeNull();
    clock.now += APP_RATE_WINDOW_MS - 1;
    expect(apps.receive(wire(appDataFrame(id, "late")))).toBeNull();
    clock.now += 1;
    expect(taken()).toBe(APP_RATE_LIMIT);
  });

  it("keeps each app's 50 a second, both ways, across sessions that end or are replaced", () => {
    const { apps, clock } = sessions();
    apps.open.set(id, "1.0.0");
    let taken = 0, sent = 0;
    // Before, each end or suspension gave the app a new window: 100 rounds took 4,900 frames in one second.
    for (let round = 0; round < 100; round++) {
      apps.receive(wire(appOpenFrame(id, "1.0.0")));
      for (let n = 0; n < 2 * APP_RATE_LIMIT; n++) {
        if (apps.receive(wire(appDataFrame(id, n)))) taken++;
        if (apps.canSend(id, n) === null) sent++;
      }
      if (round % 2) apps.sessionEnded(); else apps.sessionSuspended();
    }
    expect(taken).toBeLessThan(APP_RATE_LIMIT);
    expect(sent).toBe(APP_SEND_LIMIT);
    clock.now += APP_RATE_WINDOW_MS;
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    expect(apps.receive(wire(appDataFrame(id, "next")))).toEqual({ app: id, d: "next" });
    expect(apps.canSend(id, "next")).toBeNull();
  });

  it("a clock set back leaves each app its 50 a second both ways, not a window that never moves", () => {
    const { apps, clock } = sessions({ now: 3_600_000 });
    apps.open.set(id, "1.0.0");
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    for (let n = 0; n < APP_RATE_LIMIT; n++) { apps.receive(wire(appDataFrame(id, n))); apps.canSend(id, n); }
    // An hour back: what was counted lies ahead of the clock. Before, it stayed counted until the clock caught up,
    // and the app heard nothing and sent nothing for that hour.
    clock.now -= 3_600_000 - APP_RATE_WINDOW_MS;
    expect(apps.receive(wire(appDataFrame(id, "back")))).toEqual({ app: id, d: "back" });
    expect(apps.canSend(id, "back")).toBeNull();
    clock.now += APP_RATE_WINDOW_MS;
    const taken = Array.from({ length: APP_RATE_LIMIT + 10 }, (_, n) => apps.receive(wire(appDataFrame(id, n)))).filter(Boolean).length;
    expect(taken).toBe(APP_RATE_LIMIT);
    expect(Array.from({ length: APP_RATE_LIMIT }, (_, n) => apps.canSend(id, n)).filter(sent => sent === null)).toHaveLength(APP_SEND_LIMIT);
  });

  it("keeps at most 16 apps the peer has open", () => {
    const { apps } = sessions();
    for (const app of ids.slice(0, APP_PEER_OPEN_MAX)) expect(apps.receive(wire(appOpenFrame(app, "1.0.0")))).not.toBeNull();
    expect(apps.receive(wire(appOpenFrame(ids[APP_PEER_OPEN_MAX], "1.0.0")))).toBeNull();
    // A new version of one already open is taken.
    expect(apps.receive(wire(appOpenFrame(id, "1.0.1")))).toEqual({ app: id, o: "open", v: "1.0.1" });
    expect(apps.peerVersion(id)).toBe("1.0.1");
    // One closes: there is room again.
    apps.receive(wire(appCloseFrame(id)));
    expect(apps.receive(wire(appOpenFrame(ids[APP_PEER_OPEN_MAX], "1.0.0")))).not.toBeNull();
  });

  it("a session that ends closes what the peer had open, with offline; this side's apps stay", () => {
    const { apps } = sessions();
    apps.open.set(id, "1.0.0");
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    apps.receive(wire(appOpenFrame(other, "2.0.0")));
    expect(apps.sessionEnded()).toEqual([{ app: id, o: "close", offline: true }, { app: other, o: "close", offline: true }]);
    expect(apps.peerOpen.size).toBe(0);
    expect([...apps.open]).toEqual([[id, "1.0.0"]]);
    expect(apps.sessionEnded()).toEqual([]);
  });

  it("a session that ends or is replaced holds what the peer had open: an open on the next one takes it back, with no close first", () => {
    const { apps, clock } = sessions();
    apps.open.set(id, "1.0.0");
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    apps.receive(wire(appOpenFrame(other, "2.0.0")));
    apps.sessionSuspended();
    expect(apps.peerOpen.size).toBe(0);
    expect(apps.holding).toBe(true);
    // Nothing goes to a held app, and nothing from it is taken, until it says open again.
    expect(apps.canSend(id, 1)).toBe("peer-closed");
    expect(apps.receive(wire(appDataFrame(id, 1)))).toBeNull();
    expect(apps.receive(wire(appOpenFrame(id, "1.0.0")))).toEqual({ app: id, o: "open", v: "1.0.0" });
    expect(apps.canSend(id, 1)).toBeNull();
    // One the peer closed meanwhile is closed now; the grace closes the rest, with offline, once.
    apps.sessionSuspended();
    expect(apps.receive(wire(appCloseFrame(id)))).toEqual({ app: id, o: "close" });
    expect(apps.heldUntil).toBe(clock.now + APP_RESUME_GRACE_MS);
    clock.now += APP_RESUME_GRACE_MS - 1;
    expect(apps.heldExpired()).toEqual([]);
    clock.now += 1;
    expect(apps.heldExpired()).toEqual([{ app: other, o: "close", offline: true }]);
    expect(apps.heldExpired()).toEqual([]);
    expect(apps.holding).toBe(false);
    expect(apps.heldUntil).toBeUndefined();
  });

  it("counts the held apps against the 16: quick re-dials that each open new apps do not get past it", () => {
    const { apps, clock } = sessions();
    const fresh = (n: number) => String(n).padStart(22, "A");
    let taken = 0, n = 0;
    // Before, each suspension moved the 16 aside and the next session took 16 more: 800 opens taken here, 800 held.
    for (let round = 0; round < 50; round++) {
      for (let i = 0; i < 2 * APP_PEER_OPEN_MAX; i++) if (apps.receive(wire(appOpenFrame(fresh(n++), "1.0.0")))) taken++;
      apps.sessionSuspended();
      clock.now += 100;
    }
    expect(taken).toBe(APP_PEER_OPEN_MAX);
    clock.now += APP_RESUME_GRACE_MS;
    expect(apps.heldExpired()).toHaveLength(APP_PEER_OPEN_MAX);
    // The held apps said open again move back, every session: a peer that keeps its 16 open loses none of them.
    for (const app of ids.slice(0, APP_PEER_OPEN_MAX)) apps.receive(wire(appOpenFrame(app, "1.0.0")));
    for (let round = 0; round < 3; round++) {
      apps.sessionSuspended();
      expect(apps.receive(wire(appOpenFrame(ids[APP_PEER_OPEN_MAX], "1.0.0")))).toBeNull();
      for (const app of ids.slice(0, APP_PEER_OPEN_MAX)) expect(apps.receive(wire(appOpenFrame(app, "1.0.0")))).toEqual({ app, o: "open", v: "1.0.0" });
    }
    // One the peer closes while held leaves room for a new one.
    apps.sessionSuspended();
    apps.receive(wire(appCloseFrame(id)));
    expect(apps.receive(wire(appOpenFrame(ids[APP_PEER_OPEN_MAX], "1.0.0")))).not.toBeNull();
  });

  it("gives each suspension its own grace: apps said open again after an earlier one are kept for their own 10 s", () => {
    const { apps, clock } = sessions({ now: 0 });
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    apps.receive(wire(appOpenFrame(other, "1.0.0")));
    apps.sessionSuspended();
    // A new session 8 s later says open again for one; it is suspended too.
    clock.now = 8_000;
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    apps.sessionSuspended();
    expect(apps.heldUntil).toBe(10_000);
    // Before, the first suspension's grace closed both at 10 s.
    clock.now = 10_000;
    expect(apps.heldExpired()).toEqual([{ app: other, o: "close", offline: true }]);
    expect(apps.heldUntil).toBe(18_000);
    clock.now = 17_999;
    expect(apps.heldExpired()).toEqual([]);
    clock.now = 18_000;
    expect(apps.heldExpired()).toEqual([{ app: id, o: "close", offline: true }]);
  });

  it("closes held apps 10 s after the session dropped even when the device clock is set back an hour meanwhile", () => {
    const wall = { now: 1_700_000_000_000 }, steady = { now: 5_000 };
    const apps = new AppSessions(new Map(), () => wall.now, () => steady.now);
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    apps.sessionSuspended();
    expect(apps.heldLeft).toBe(APP_RESUME_GRACE_MS);
    wall.now -= 60 * 60_000;
    steady.now += APP_RESUME_GRACE_MS - 1;
    expect(apps.heldLeft).toBe(1);
    expect(apps.heldExpired()).toEqual([]);
    // Before, the grace ended on the wall clock: an hour and 10 s after the clock went back.
    steady.now += 1;
    expect(apps.heldLeft).toBe(0);
    expect(apps.heldExpired()).toEqual([{ app: id, o: "close", offline: true }]);
    expect(apps.heldLeft).toBeUndefined();
  });

  it("times the grace on a clock the device clock does not move, by default", () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      const apps = new AppSessions();
      apps.receive(wire(appOpenFrame(id, "1.0.0")));
      apps.sessionSuspended();
      vi.setSystemTime(Date.now() - 60 * 60_000);
      vi.advanceTimersByTime(APP_RESUME_GRACE_MS - 1);
      expect(apps.heldExpired()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(apps.heldExpired()).toEqual([{ app: id, o: "close", offline: true }]);
      // A clock set forward does not end the grace early either.
      apps.receive(wire(appOpenFrame(id, "1.0.0")));
      apps.sessionSuspended();
      vi.setSystemTime(Date.now() + 60 * 60_000);
      expect(apps.heldExpired()).toEqual([]);
      vi.advanceTimersByTime(APP_RESUME_GRACE_MS);
      expect(apps.heldExpired()).toEqual([{ app: id, o: "close", offline: true }]);
    } finally { vi.useRealTimers(); }
  });

  it("the sender says why a frame cannot go, and keeps under the receiver's rate", () => {
    const { apps, clock } = sessions();
    expect(apps.canSend(id, 1)).toBe("not-open");
    apps.open.set(id, "1.0.0");
    expect(apps.canSend(id, jsonOf(APP_DATA_MAX_BYTES + 1))).toBe("too-large");
    expect(apps.canSend(id, 1)).toBe("peer-closed");
    apps.receive(wire(appOpenFrame(id, "1.0.0")));
    const results = Array.from({ length: APP_RATE_LIMIT }, () => apps.canSend(id, 1));
    expect(results.filter(r => r === null)).toHaveLength(APP_SEND_LIMIT);
    expect(results.at(-1)).toBe("too-fast");
    clock.now += APP_RATE_WINDOW_MS;
    expect(apps.canSend(id, 1)).toBeNull();
  });
});

// Two GhostLinks over an in-memory stand-in for Iroh, each with a real PairedSession handshake (the harness of
// pairedTyping.test.ts).

const hex = (c: string) => c.repeat(64);

function channelPair(drop: { a?: (data: string) => boolean; b?: (data: string) => boolean } = {}, sent?: string[]): [FrameChannel, FrameChannel] {
  type End = FrameChannel & { peer?: End; closed: boolean; receive(data: string): void };
  const make = (filter?: (data: string) => boolean, log?: string[]): End => {
    let reader: FrameChannel["onMessage"] = null;
    const waiting: string[] = [];
    return {
      closed: false, bufferedAmount: 0, onClose: null, drained: () => Promise.resolve(),
      get onMessage() { return reader; },
      set onMessage(value) { reader = value; if (value) for (const data of waiting.splice(0)) value(data); },
      receive(data) { if (this.closed) return; if (reader) reader(data); else waiting.push(data); },
      send(data) {
        if (this.closed) throw new Error("Channel closed");
        if (typeof data !== "string") throw new Error("Text only");
        log?.push(data);
        if (filter?.(data)) return;
        queueMicrotask(() => this.peer?.receive(data));
      },
      close() { if (this.closed) return; this.closed = true; this.onClose?.(); this.peer?.close(); },
    };
  };
  const a = make(drop.a, sent), b = make(drop.b);
  a.peer = b; b.peer = a;
  return [a, b];
}

interface Side { link: GhostLink; endpoint: NativeEndpoint; events: AppFrameEvent[]; sent: string[]; mine: Uint8Array }

const links: GhostLink[] = [];
afterEach(async () => { await Promise.all(links.splice(0).map(link => link.stop(false))); });

function pair(options: { a?: Partial<GhostLinkOptions>; b?: Partial<GhostLinkOptions>; drop?: { a?: (data: string) => boolean; b?: (data: string) => boolean } } = {}) {
  const invitation = createLink();
  const [ia, ib] = [createIdentity(), createIdentity()];
  const binding: NativeBinding = { transport: "iroh/1", context: hex("c"), identities: [hex("a"), hex("b")] };
  const endpoints: Record<"a" | "b", NativeEndpoint> = {} as never;
  const sides: Partial<Record<"a" | "b", Side>> = {};
  const make = (name: "a" | "b", params: typeof invitation.mine, me: typeof ia, peer: typeof ia, extra: Partial<GhostLinkOptions> = {}): Side => {
    const events: AppFrameEvent[] = [], sent: string[] = [];
    const endpoint: NativeEndpoint = {
      transport: "iroh/1", descriptor: { id: name.repeat(64), relay: null, addresses: ["127.0.0.1:1"] }, onConnection: null, onDescriptor: null,
      close: async () => {},
      connect: async (): Promise<BoundChannel> => {
        // Only "a" dials: what each side sends is logged on its own end.
        const [mine, theirs] = channelPair(options.drop, sent);
        const other = endpoints[name === "a" ? "b" : "a"];
        const theirsLogged = new Proxy(theirs, { get: (target, key) => key === "send"
          ? (data: string) => { sides[name === "a" ? "b" : "a"]?.sent.push(data); target.send(data); } : Reflect.get(target, key),
          set: (target, key, value) => Reflect.set(target, key, value) });
        queueMicrotask(() => other.onConnection?.({ channel: theirsLogged, binding }));
        return { channel: mine, binding };
      },
    };
    endpoints[name] = endpoint;
    const link = new GhostLink({
      params: { ...params, profile: "paired-chat/1" },
      rtcAvailable: false,
      native: { preferred: "iroh/1", fallback: false, peerDescriptors: { "iroh/1": { id: (name === "a" ? "b" : "a").repeat(64), relay: null, addresses: ["127.0.0.1:1"] } }, peerTransports: ["iroh/1"] },
      pairing: { credentials: { seedB64: me.seedB64, peerKey: peer.pubKeyZ32, requireSignedSignals: true }, pinPeer: async () => {}, trustOnFirstUse: true },
      transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "memory", relays: [] }) },
      createPeerConnection: () => { throw new Error("The chat runs on Iroh here: no WebRTC"); },
      localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
      appsSupport: true,
      ...extra,
      events: { onAppFrame: event => { events.push(event); }, ...extra.events },
    });
    links.push(link);
    link.registerEndpoint(endpoint);
    return { link, endpoint, events, sent, mine: me.publicKey };
  };
  sides.a = make("a", invitation.mine, ia, ib, options.a);
  sides.b = make("b", invitation.invite, ib, ia, options.b);
  const ref = `${toZ32(createIdentity().publicKey)}/chess`;
  return { a: sides.a, b: sides.b, app: chatAppId(ia.publicKey, ib.publicKey, ref) };
}

async function live(a: Side, b: Side): Promise<void> {
  await a.link.connect(10_000);
  await vi.waitFor(() => expect(a.link.isDataLinkOpen && b.link.isDataLinkOpen).toBe(true));
}

const appSent = (side: Side) => side.sent.filter(data => data.includes(`"t":"${APP_FRAME}"`));
const pause = () => new Promise(resolve => setTimeout(resolve, 50));

describe("apps on a paired session (apps/1)", () => {
  it("is a session capability this app knows", () => {
    expect(KNOWN_SESSION_CAPABILITIES).toContain(APPS_CAPABILITY);
    expect(APPS_CAPABILITY).toBe("apps/1");
  });

  it("A opens, B opens, they talk; a close ends it; nothing went before both offered apps/1", async () => {
    const { a, b, app } = pair();
    // Not live: the open is kept, a send fails with offline and nothing is kept to send later.
    a.link.openApp(app, "1.0.0");
    expect(a.link.sendAppData(app, { move: "e2e4" })).toBe("offline");
    expect(a.link.sendAppData(app, jsonOf(APP_DATA_MAX_BYTES + 1))).toBe("too-large");
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
    // A's open went as soon as the session agreed apps/1.
    await vi.waitFor(() => expect(b.events).toEqual([{ app, o: "open", v: "1.0.0" }]));
    expect(b.link.peerApps.get(app)).toBe("1.0.0");
    // B has not opened it: A cannot send to it yet, and what B's side gets for it would be dropped.
    expect(a.link.sendAppData(app, 1)).toBe("peer-closed");
    expect(b.link.sendAppData(app, 1)).toBe("not-open");
    b.link.openApp(app, "1.1.0");
    await vi.waitFor(() => expect(a.events).toEqual([{ app, o: "open", v: "1.1.0" }]));
    expect(a.link.sendAppData(app, { move: "e2e4" })).toBeNull();
    expect(b.link.sendAppData(app, { move: "e7e5" })).toBeNull();
    await vi.waitFor(() => expect(b.events.at(-1)).toEqual({ app, d: { move: "e2e4" } }));
    await vi.waitFor(() => expect(a.events.at(-1)).toEqual({ app, d: { move: "e7e5" } }));
    b.link.closeApp(app);
    await vi.waitFor(() => expect(a.events.at(-1)).toEqual({ app, o: "close" }));
    expect(a.link.sendAppData(app, 1)).toBe("peer-closed");
  });

  it("a contact that leaves closes its apps here with offline, once the grace is over", async () => {
    const { a, b, app } = pair({ a: { appResumeGraceMs: 300 } });
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
    a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
    await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
    await b.link.stop(false);
    await vi.waitFor(() => expect(a.link.isDataLinkOpen).toBe(false));
    expect(a.events).not.toContainEqual({ app, o: "close", offline: true });
    await vi.waitFor(() => expect(a.events.at(-1)).toEqual({ app, o: "close", offline: true }));
    expect(a.link.sendAppData(app, 1)).toBe("offline");
    expect(a.link.peerApps.size).toBe(0);
  });

  it("a contact that leaves soon after coming back keeps its apps for a full grace from then", async () => {
    const { a, b, app } = pair({ a: { appResumeGraceMs: 1_000 } });
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
    a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
    await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
    const first = Date.now();
    (a.link as unknown as { channel: FrameChannel }).channel.close();
    await vi.waitFor(() => expect(a.link.isDataLinkOpen || b.link.isDataLinkOpen).toBe(false));
    await live(a, b);
    await vi.waitFor(() => expect(a.link.peerApps.get(app)).toBe("1.0.0"));
    await new Promise(resolve => setTimeout(resolve, 600 - (Date.now() - first)));
    const left = Date.now();
    await b.link.stop(false);
    await vi.waitFor(() => expect(a.link.isDataLinkOpen).toBe(false));
    // Before, the first session's grace closed it 1 s after that one ended, 0.4 s after the contact left.
    await new Promise(resolve => setTimeout(resolve, first + 1_200 - Date.now()));
    expect(a.events).not.toContainEqual({ app, o: "close", offline: true });
    await vi.waitFor(() => expect(a.events.at(-1)).toEqual({ app, o: "close", offline: true }), { timeout: 2_000 });
    expect(Date.now() - left).toBeGreaterThanOrEqual(1_000);
  });

  it("a contact that leaves closes its apps here once the grace is over, though the device clock was set back an hour", async () => {
    // The device clock runs with real time until the test sets it back; timers and the monotonic clock stay real.
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    try {
      const { a, b, app } = pair({ a: { appResumeGraceMs: 1_000 } });
      await live(a, b);
      await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
      a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
      await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
      await b.link.stop(false);
      await vi.waitFor(() => expect(a.link.isDataLinkOpen).toBe(false));
      // The contact's apps are held now; the clock goes back an hour during their grace.
      await vi.waitFor(() => expect((a.link as unknown as { apps: AppSessions }).apps.holding).toBe(true));
      vi.setSystemTime(Date.now() - 60 * 60_000);
      // Before, the grace ended on the wall clock: the app stayed open here for the hour too.
      await vi.waitFor(() => expect(a.events.at(-1)).toEqual({ app, o: "close", offline: true }), { timeout: 3_000 });
      expect(a.link.peerApps.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("says open again when the session comes back over a new connection, and the apps never hear a close", async () => {
    const { a, b, app } = pair();
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
    a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
    await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
    const [before, beforeB] = [a.events.length, b.events.length];
    // The connection drops under both and a new session follows (a resume, a re-dial, a switch of transport). Before,
    // each app heard "closed" in between: Chess showed the contact gone and refused moves while the chat was Connected.
    (a.link as unknown as { channel: FrameChannel }).channel.close();
    await vi.waitFor(() => expect(a.link.isDataLinkOpen || b.link.isDataLinkOpen).toBe(false));
    await live(a, b);
    // Both said open again, unprompted, and can talk; each app heard that open (its cue to catch up), and no close.
    await vi.waitFor(() => expect(a.link.peerApps.get(app) && b.link.peerApps.get(app)).toBe("1.0.0"));
    await vi.waitFor(() => expect(a.events.slice(before)).toEqual([{ app, o: "open", v: "1.0.0" }]));
    await vi.waitFor(() => expect(b.events.slice(beforeB)).toEqual([{ app, o: "open", v: "1.0.0" }]));
    expect(appSent(a).filter(data => data.includes('"o":"open"'))).toHaveLength(2);
    expect(a.link.sendAppData(app, "again")).toBeNull();
    await vi.waitFor(() => expect(b.events.at(-1)).toEqual({ app, d: "again" }));
  });

  it("drops a flood past 50 a second, and data past 32 KiB, from a peer that ignores its own limits", async () => {
    const { a, b, app } = pair();
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
    a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
    await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
    const channel = (a.link as unknown as { channel: FrameChannel }).channel;
    const before = b.events.length;
    // Sent straight on the channel, past the sender's own checks.
    channel.send(JSON.stringify({ t: APP_FRAME, a: app, d: jsonOf(APP_DATA_MAX_BYTES + 1) }));
    // 60 at once: past the 50 an app may send, under the 64 frames a session queues before it gives up on its peer.
    for (let n = 0; n < 60; n++) channel.send(JSON.stringify(appDataFrame(app, n)));
    await pause();
    const data = b.events.slice(before);
    // Counted before they are read: the open and the oversized frame took two of B's 50.
    expect(data).toEqual(Array.from({ length: APP_RATE_LIMIT - 2 }, (_, n) => ({ app, d: n })));
    expect(b.link.isDataLinkOpen).toBe(true);
  });

  it("keeps an app's 50 a second while the peer turns apps/1 off and on", async () => {
    const { a, b, app } = pair();
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
    a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
    await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
    const channel = (a.link as unknown as { channel: FrameChannel }).channel;
    const before = b.events.length;
    // Sent straight on the channel: each round, apps/1 off and on again, the app open again, then 40 frames.
    for (let round = 0; round < 3; round++) {
      channel.send(JSON.stringify(sessionCapabilitiesFrame([])));
      channel.send(JSON.stringify(sessionCapabilitiesFrame([APPS_CAPABILITY])));
      channel.send(JSON.stringify(appOpenFrame(app, "1.0.0")));
      for (let n = 0; n < 40; n++) channel.send(JSON.stringify(appDataFrame(app, `${round}.${n}`)));
      await vi.waitFor(() => expect(b.link.peerApps.has(app)).toBe(true));
      await pause();
    }
    // Before, each turn gave the app a new window: all 120 were taken.
    expect(b.events.slice(before).filter(event => "d" in event).length).toBeLessThan(APP_RATE_LIMIT);
    expect(b.link.isDataLinkOpen).toBe(true);
  });

  it("refuses an app's data with too-fast while the channel holds a quarter of what it may queue", async () => {
    const { a, b, app } = pair();
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
    a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
    await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
    const channel = (a.link as unknown as { channel: { bufferedAmount: number; sendBudget?: number } }).channel;
    // A WebRTC channel queues freely: before, an app at 48 frames a second over a slower link filled it to 16 MiB, and
    // the chat's messages waited behind its data for 10 to 32 seconds.
    channel.bufferedAmount = LIMITS.sendHighWaterMark / 4;
    expect(a.link.sendAppData(app, 1)).toBe("too-fast");
    channel.bufferedAmount = LIMITS.sendHighWaterMark / 4 - 1;
    expect(a.link.sendAppData(app, 1)).toBeNull();
    // A channel with a send budget gives app data a quarter of it, as files/3 does.
    channel.sendBudget = 120 * 1024;
    channel.bufferedAmount = 30 * 1024;
    expect(a.link.sendAppData(app, 2)).toBe("too-fast");
    channel.bufferedAmount = 0;
    expect(a.link.sendAppData(app, 3)).toBeNull();
    await vi.waitFor(() => expect(b.events.filter(event => "d" in event)).toEqual([{ app, d: 1 }, { app, d: 3 }]));
    // The chat's own messages still go while an app is refused.
    channel.bufferedAmount = 30 * 1024;
    expect(await a.link.sendMessage("hello")).toBeNull();
  });

  // A link of 8 Mbit/s and 40 ms each way whose transport holds what it sends in flight, as UDX and SCTP do: the
  // channel's `bufferedAmount` stays at 0. Before, an app sending 32 KiB 48 times a second filled the queue under it,
  // and each chat text waited 0.5-2.3 s behind the app's data.
  it("keeps the chat's texts near the link's own delay while an app sends faster than the link carries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const { a, b, app } = pair();
      await live(a, b);
      await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps).toBe(true));
      a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
      await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
      const channel = (a.link as unknown as { channel: FrameChannel & { peer: { receive(data: string): void } } }).channel;
      const rate = 1_000_000, delay = 40;
      let free = 0, appBytes = 0;
      const waits: number[] = [];
      channel.send = (data) => {
        if (typeof data !== "string") throw new Error("Text only");
        const now = Date.now();
        free = Math.max(now, free) + data.length / rate * 1000;
        if (data.includes(`"t":"${APP_FRAME}"`) && data.includes('"d":')) appBytes += data.length;
        setTimeout(() => {
          if (data.includes('"m":"hello')) waits.push(Date.now() - now);
          channel.peer.receive(data);
        }, free + delay - now);
      };
      const tick = 20, texts = 8;
      for (let t = 0; t < 10_000; t += tick) {
        a.link.sendAppData(app, jsonOf(APP_DATA_MAX_BYTES));
        if (t >= 2_000 && t % 1_000 === 0) void a.link.sendMessage(`hello ${t}`).catch(() => {});
        await vi.advanceTimersByTimeAsync(tick);
      }
      await vi.advanceTimersByTimeAsync(30_000);
      expect(waits).toHaveLength(texts);
      expect(Math.max(...waits)).toBeLessThan(300);
      // The app still gets most of the link.
      expect(appBytes).toBeGreaterThan(10 * rate * 0.5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives an app's data its own quarter above what a file going in the chat holds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { a, b, app } = pair({ a: { largeFilesSupport: true }, b: { largeFilesSupport: true } });
      await live(a, b);
      await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps && a.link.supportsLargeFiles).toBe(true));
      a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
      await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
      const channel = (a.link as unknown as { channel: { bufferedAmount: number; sendBudget?: number } }).channel;
      // A file going keeps a WebRTC channel at its 1 MiB line: before, an app's frame was refused for the whole
      // transfer, and a Chess move waited for the file to end.
      expect(a.link.sendFileData("f".repeat(22), 0, new Uint8Array(16 * 1024))).toBe(true);
      channel.bufferedAmount = LIMITS.sendHighWaterMark;
      expect(a.link.sendAppData(app, 1)).toBeNull();
      channel.bufferedAmount = LIMITS.sendHighWaterMark + LIMITS.sendHighWaterMark / 4;
      expect(a.link.sendAppData(app, 2)).toBe("too-fast");
      // While files wait for room, they still hold their share however long the channel takes to drain.
      const waiting = a.link.filesWritable();
      expect(waiting).toBeDefined();
      vi.setSystemTime(Date.now() + 60_000);
      channel.bufferedAmount = LIMITS.sendHighWaterMark - 1;
      expect(a.link.sendAppData(app, 3)).toBeNull();
      channel.bufferedAmount = 0;
      await waiting;
      // A channel with a send budget: files keep to a quarter of it, an app's data to the next quarter.
      channel.sendBudget = 120 * 1024;
      expect(a.link.sendFileData("f".repeat(22), 16 * 1024, new Uint8Array(16 * 1024))).toBe(true);
      channel.bufferedAmount = 30 * 1024;
      expect(a.link.sendAppData(app, 4)).toBeNull();
      channel.bufferedAmount = 60 * 1024;
      expect(a.link.sendAppData(app, 5)).toBe("too-fast");
      // Once the file is done, an app's data is back to a quarter.
      vi.setSystemTime(Date.now() + 60_000);
      channel.bufferedAmount = 30 * 1024;
      expect(a.link.sendAppData(app, 6)).toBe("too-fast");
      await vi.waitFor(() => expect(b.events.filter(event => "d" in event)).toEqual([{ app, d: 1 }, { app, d: 3 }, { app, d: 4 }]));
    } finally {
      vi.useRealTimers();
    }
  });

  // A link that carries 512 KiB a second; an app sends 32 KiB 50 times a second (what apps/1 allows) while a file goes.
  // Before, the app refilled the room above files' line each time the channel drained to it, and the file stopped
  // moving: 32 KiB in 40 s on an iroh channel, 1 MiB in 20 s on WebRTC, where it moved 6 to 10 MiB alone.
  // A WebRTC channel's `drained()` resolves at its low water mark (`wrapDataChannel`), so a file there writes in bursts
  // of 768 KiB and then waits 1.5 s: the app had 16 KiB of each wait, 11-27 KiB/s.
  it.each([["an iroh channel", 120 * 1024], ["a WebRTC channel", undefined]])("a file keeps half of %s beside an app sending at its limit, and the app about half", async (_, sendBudget) => {
    // B is not what is measured: the bytes stop at A's end of the channel.
    const isData = (data: string) => data.includes('"t":"pf-data"') || (data.includes(`"t":"${APP_FRAME}"`) && data.includes('"d":'));
    // Simulated time from the start: an app's rate window reads the clock it was made with.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const { a, b, app } = pair({ a: { largeFilesSupport: true }, b: { largeFilesSupport: true }, drop: { a: isData } });
      await live(a, b);
      await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps && a.link.supportsLargeFiles).toBe(true));
      a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
      await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
      const channel = (a.link as unknown as { channel: { bufferedAmount: number; sendBudget?: number; drained(): Promise<void> } }).channel;
      channel.sendBudget = sendBudget;
      // A WebRTC channel tells it drained once it is down to its low water mark, as `wrapDataChannel` does.
      const drains: (() => void)[] = [];
      const drainedTo = sendBudget ? undefined : LIMITS.sendLowWaterMark;
      if (drainedTo !== undefined) channel.drained = () => channel.bufferedAmount <= drainedTo ? Promise.resolve() : new Promise<void>((resolve) => { drains.push(resolve); });
      const sent = { file: 0, app: 0 };
      // What each send put on the channel queues there until the link carries it.
      const queued = (kind: "file" | "app", from: number) => {
        const bytes = a.sent.slice(from).reduce((sum, data) => sum + data.length, 0);
        channel.bufferedAmount += bytes; sent[kind] += bytes;
      };
      let stop = false, offset = 0;
      const file = (async () => {
        while (!stop) {
          await a.link.filesWritable();
          if (stop) return;
          const from = a.sent.length;
          expect(a.link.sendFileData("f".repeat(22), offset, new Uint8Array(16 * 1024))).toBe(true);
          offset += 16 * 1024;
          queued("file", from);
        }
      })();
      const tick = 20, rate = 512 * 1024;
      for (let t = 0; t < 10_000; t += tick) {
        channel.bufferedAmount = Math.max(0, channel.bufferedAmount - rate * tick / 1000);
        if (drainedTo !== undefined && channel.bufferedAmount <= drainedTo) for (const resolve of drains.splice(0)) resolve();
        const from = a.sent.length;
        if (a.link.sendAppData(app, jsonOf(APP_DATA_MAX_BYTES)) === null) queued("app", from);
        await vi.advanceTimersByTimeAsync(tick);
      }
      stop = true; channel.bufferedAmount = 0;
      for (const resolve of drains.splice(0)) resolve();
      await vi.advanceTimersByTimeAsync(tick);
      await file;
      const carried = 10 * rate;
      expect(sent.file).toBeGreaterThan(carried * 0.4);
      // The app gets its share too: about half, not refused for most of the transfer.
      expect(sent.app).toBeGreaterThan(carried * 0.3);
    } finally {
      vi.useRealTimers();
    }
  });

  // The same link, and the contact loads an 8 MiB page from this side's shared service meanwhile. A WebRTC channel has
  // no send budget: the answer refilled it to its 1 MiB high water mark each time it drained to 256 KiB, past the app's
  // quarter, so before, a Chess move waited 2.6 to 10 s and an app streaming at its limit got 10 KiB/s.
  it.each([["a Chess move every half second goes at once", "moves"], ["an app streaming at its limit gets about half", "stream"]])(
    "beside a shared service's answer on a WebRTC channel, %s", async (_, kind) => {
      const isData = (data: string) => data.startsWith('{"t":"ph","b":') || (data.includes(`"t":"${APP_FRAME}"`) && data.includes('"d":'));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      try {
        const page = async function* () { for (let i = 0; i < 128; i++) yield new Uint8Array(64 * 1024); };
        const service = { id: "web", target: { origin: "http://localhost:3400", basePath: "" } };
        const { a, b, app } = pair({
          a: { servicesSupport: true, getHostedHttpService: id => id === "web" ? service : undefined, localFetch: async () => ({ status: 200, headers: [], body: page() }) },
          b: { servicesSupport: true }, drop: { a: isData },
        });
        await live(a, b);
        await vi.waitFor(() => expect(a.link.supportsApps && b.link.supportsApps && b.link.supportsServices).toBe(true));
        a.link.openApp(app, "1.0.0"); b.link.openApp(app, "1.0.0");
        await vi.waitFor(() => expect(a.link.peerApps.has(app) && b.link.peerApps.has(app)).toBe(true));
        const channel = (a.link as unknown as { channel: FrameChannel & { bufferedAmount: number } }).channel;
        // What A sends queues on the channel until the link carries it; it tells it drained at its low water mark.
        const sent = { body: 0, app: 0 };
        const send = channel.send.bind(channel);
        channel.send = (data) => {
          send(data);
          const bytes = typeof data === "string" ? data.length : data.byteLength;
          channel.bufferedAmount += bytes;
          if (typeof data === "string" && data.startsWith('{"t":"ph","b":')) sent.body += bytes;
          else if (typeof data === "string" && data.includes(`"t":"${APP_FRAME}"`)) sent.app += bytes;
        };
        const drains: (() => void)[] = [];
        channel.drained = () => channel.bufferedAmount <= LIMITS.sendLowWaterMark ? Promise.resolve() : new Promise<void>((resolve) => { drains.push(resolve); });
        void b.link.request("web", { method: "GET", path: "/" }).catch(() => {});
        const tick = 20, rate = 512 * 1024, waits: number[] = [];
        const due: number[] = [];
        for (let t = 0; t < 8_000; t += tick) {
          channel.bufferedAmount = Math.max(0, channel.bufferedAmount - rate * tick / 1000);
          if (channel.bufferedAmount <= LIMITS.sendLowWaterMark) for (const resolve of drains.splice(0)) resolve();
          if (kind === "moves") {
            // A move refused with too-fast is tried again every 20 ms; the next one waits behind it.
            if (t >= 300 && (t - 300) % 500 === 0) due.push(t);
            if (due.length > 0 && a.link.sendAppData(app, { from: "e2", to: "e4", note: "x".repeat(160) }) === null) waits.push(t - due.shift()!);
          } else {
            while (a.link.sendAppData(app, jsonOf(8 * 1024)) === null) { /* as fast as it is let */ }
          }
          await vi.advanceTimersByTimeAsync(tick);
        }
        channel.bufferedAmount = 0;
        for (const resolve of drains.splice(0)) resolve();
        const carried = 8 * rate;
        // The answer keeps moving all along.
        expect(sent.body).toBeGreaterThan(carried * (kind === "moves" ? 0.8 : 0.3));
        if (kind === "moves") {
          expect(waits.length).toBeGreaterThanOrEqual(15);
          expect(Math.max(...waits)).toBeLessThan(1_000);
        } else {
          expect(sent.app).toBeGreaterThan(carried * 0.3);
        }
      } finally {
        vi.useRealTimers();
      }
    });

  it("an app that does not offer apps/1 gets no frame, and what it sends is dropped", async () => {
    const { a, b, app } = pair({ b: { appsSupport: false } });
    await live(a, b);
    await vi.waitFor(() => expect(a.link.sessionOffers.peer).not.toBeNull());
    expect(a.link.supportsApps).toBe(false);
    expect(a.link.sessionOffers.mine).toContain(APPS_CAPABILITY);
    expect(b.link.sessionOffers.mine).not.toContain(APPS_CAPABILITY);
    a.link.openApp(app, "1.0.0");
    expect(a.link.sendAppData(app, 1)).toBe("peer-closed");
    a.link.closeApp(app);
    // B's side, as an attacker or a newer build without the flag: frames on the channel are dropped at A.
    b.link.openApp(app, "1.0.0");
    const channel = (b.link as unknown as { channel: FrameChannel }).channel;
    channel.send(JSON.stringify(appOpenFrame(app, "1.0.0")));
    await pause();
    expect(appSent(a)).toEqual([]);
    expect(a.events).toEqual([]);
    expect(b.events).toEqual([]);
  });

  it("an older app that never says its capabilities gets no frame", async () => {
    const { a, b, app } = pair({ drop: { b: data => data.includes('"t":"paired-capabilities"') } });
    await live(a, b);
    await vi.waitFor(() => expect(b.link.supportsApps).toBe(true));
    expect(a.link.supportsApps).toBe(false);
    a.link.openApp(app, "1.0.0");
    expect(a.link.sendAppData(app, 1)).toBe("peer-closed");
    await pause();
    expect(appSent(a)).toEqual([]);
  });

  it("is off unless asked for: no capability offered, no frame taken", async () => {
    const { a, b, app } = pair({ a: { appsSupport: undefined }, b: { appsSupport: undefined } });
    await live(a, b);
    await vi.waitFor(() => expect(a.link.sessionOffers.peer).not.toBeNull());
    expect(a.link.sessionOffers.mine).not.toContain(APPS_CAPABILITY);
    expect(a.link.sessionOffers.peer).not.toContain(APPS_CAPABILITY);
    (b.link as unknown as { channel: FrameChannel }).channel.send(JSON.stringify(appOpenFrame(app, "1.0.0")));
    await pause();
    expect(a.events).toEqual([]);
  });

  it("ignores frames from a connection that never authenticated as the pinned contact", async () => {
    const { a, app } = pair();
    const [mine, theirs] = channelPair();
    a.endpoint.onConnection?.({ channel: theirs, binding: { transport: "iroh/1", context: hex("d"), identities: [hex("a"), hex("d")] } });
    mine.send(JSON.stringify({ t: "paired-capabilities", c: [APPS_CAPABILITY] }));
    mine.send(JSON.stringify(appOpenFrame(app, "1.0.0")));
    await pause();
    expect(a.events).toEqual([]);
  });
});
