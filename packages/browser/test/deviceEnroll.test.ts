import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  DEVICE_INVITE_LIFETIME_S, ENROLL_DONE, ENROLL_GRANT, MAX_IROH_RELAYS, enrollCancelFrame, fromBase64Url, identityFromSeed, randomBytes, readTurnPacket, sign, signTurnPacket, toBase64Url, turnKeys,
  type DeviceFrame, type LinkParams, type Signer, type TurnRecord,
} from "@ghostly/core";
import {
  ENROLL_DONE_TIMEOUT_MS, EnrollCodeError, EnrollCrash, EnrollInviter, EnrollJoiner, EnrollRefusal, enrollmentUnfinished, finishEnrollment, recoverEnrollment,
  type EnrollChannel, type EnrollChannelEvents, type EnrollCrashPoint, type OpenEnrollChannel,
} from "../src/devices/enroll";
import { viewOf } from "../src/devices/gate";
import { deviceSetView } from "../src/devices/links";
import { newDeviceSecretDue } from "../src/devices/rotate";
import { openTurnKeeper } from "../src/devices/setup";
import { DEVICE_KEYS_DB, closeDeviceKeysDb, loadDeviceSigningKey } from "../src/devices/signingKey";
import { firstRecord, type DeviceRecord } from "../src/devices/state";
import { amendDevice, closeDevicesDb, readDeviceRecord, setDeviceMirror } from "../src/devices/store";
import { dropDevicesDatabase, putDeviceRecord } from "./helpers/deviceRecord";
import { FakeTurnNetwork } from "./helpers/turnNetwork";
// covers: devices.enroll, devices.enroll.session

/** Runs once the real read of the device's identity, or the real making of its key, is done: a test cancels there. */
const after = vi.hoisted(() => ({ identity: null as (() => void) | null, key: null as (() => void) | null }));
vi.mock("../src/devices/setup", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/devices/setup")>();
  return { ...real, deviceIdentity: async (...args: Parameters<typeof real.deviceIdentity>) => { const got = await real.deviceIdentity(...args); after.identity?.(); return got; } };
});
vi.mock("../src/devices/signingKey", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/devices/signingKey")>();
  return { ...real, createDeviceSigningKey: async (...args: Parameters<typeof real.createDeviceSigningKey>) => { const got = await real.createDeviceSigningKey(...args); after.key?.(); return got; } };
});

/*
 * Adding a device (WISP 06 § Adding a device), as the two state machines run it over a one-time session: here a pair
 * of pipes that authenticates as a paired session does (the inviter takes the first joiner's key and refuses any
 * other; the joiner reaches only the key its code names), on the real device state store and a fake turn network.
 * Each "device" is a profile name of its own in this one process. Every key and secret is made in the test.
 *
 * The crash matrix stops either side at each step, as a crash would, starts it again (what the next start of the
 * app does: the active device reads its turn and puts what it stored; a standby finishes its enrollment), and checks
 * that the result is no enrollment or a complete one, never a half device in the set.
 */

const A = "ghostly_a", B = "ghostly_b", C = "ghostly_c";
const dropKeys = () => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(DEVICE_KEYS_DB); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
const quick = { doneMs: 300, proofMs: 300, grantMs: 1_500, finishRounds: 100, finishEveryMs: 5 };
const shortSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 5)));
const noSleep = async () => {};

async function until(condition: () => boolean, ms = 3_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

interface End { setup: { params: LinkParams; signer: Signer; peerKey: Uint8Array | null }; events: EnrollChannelEvents; peer: End | null; stopped: boolean }

/**
 * A one-time session between the inviter and whoever opens the joiner's end with the code's key. The inviter takes
 * the first joiner that authenticates and refuses every other one, as the paired session's trust on first use does.
 */
class Pipe {
  inviter: End | null = null;
  readonly joiners: End[] = [];
  taken: string | null = null;
  /** Frames as they cross, for tests that look. */
  readonly frames: { from: "inviter" | "joiner"; frame: DeviceFrame }[] = [];
  /** A frame the joiner sends is changed before the inviter reads it (an impostor's), or dropped (null). */
  tamper?: (frame: DeviceFrame, from: "inviter" | "joiner") => DeviceFrame | null;
  /** Frames sent while held, delivered by `release` in one task: they reach the other side back to back. */
  private held: (() => void)[] | null = null;

  hold(): void { this.held ??= []; }
  release(): void {
    const held = this.held ?? [];
    this.held = null;
    setTimeout(() => { for (const deliver of held) deliver(); }, 0);
  }

  readonly openInviter: OpenEnrollChannel = (setup, events) => {
    const end: End = { setup, events, peer: null, stopped: false };
    this.inviter = end;
    this.connect();
    return this.channel(end, "inviter");
  };

  readonly openJoiner: OpenEnrollChannel = (setup, events) => {
    const end: End = { setup, events, peer: null, stopped: false };
    this.joiners.push(end);
    this.connect();
    return this.channel(end, "joiner");
  };

  private channel(end: End, side: "inviter" | "joiner"): EnrollChannel {
    return {
      send: (frame) => {
        const peer = end.peer;
        if (!peer || peer.stopped || end.stopped) throw new Error("not connected");
        const sent = this.tamper ? this.tamper(frame, side) : frame;
        if (!sent) return;
        this.frames.push({ from: side, frame: sent });
        const deliver = () => { if (!peer.stopped) peer.events.onFrame(sent); };
        if (this.held) this.held.push(deliver);
        else setTimeout(deliver, 0);
      },
      stop: async () => { end.stopped = true; },
    };
  }

  private connect(): void {
    const inviter = this.inviter;
    if (!inviter) return;
    for (const joiner of this.joiners) {
      if (joiner.peer || joiner.stopped) continue;
      // The joiner reaches only the inviter whose key its code names.
      if (!joiner.setup.peerKey || toBase64Url(joiner.setup.peerKey) !== toBase64Url(inviter.setup.signer.publicKey)) continue;
      const key = toBase64Url(joiner.setup.signer.publicKey);
      if (this.taken && this.taken !== key) { setTimeout(() => inviter.events.onPeerRefused(), 0); continue; }
      this.taken = key;
      joiner.peer = inviter; inviter.peer = joiner;
      const hash = bytesToHex(randomBytes(32));
      setTimeout(() => {
        inviter.events.onOpen(joiner.setup.signer.publicKey, hash);
        joiner.events.onOpen(inviter.setup.signer.publicKey, hash);
      }, 0);
    }
  }

  /** The connection drops. */
  drop(): void {
    const inviter = this.inviter, joiner = inviter?.peer;
    if (inviter) inviter.peer = null;
    if (joiner) joiner.peer = null;
    inviter?.events.onClose(); joiner?.events.onClose();
  }
}

let network: FakeTurnNetwork;
let pipe: Pipe;
const didSeed = randomBytes(32);

function inviter(options: { crash?: EnrollCrashPoint; name?: string; profile?: string } = {}): EnrollInviter {
  return new EnrollInviter({
    profile: options.profile ?? A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: options.name ?? "MacBook", sleep: noSleep, timing: quick, forceSeed: true,
    ...(options.crash ? { crash: (at) => { if (at === options.crash) throw new EnrollCrash(at); } } : {}),
  });
}
function joiner(options: { crash?: EnrollCrashPoint; on?: (at: EnrollCrashPoint) => void; name?: string; profile?: string; userAgent?: string } = {}): EnrollJoiner {
  return new EnrollJoiner({
    profile: options.profile ?? B, network, open: pipe.openJoiner, about: { name: options.name ?? "Phone", kind: "web", app: "1.1.0" }, sleep: shortSleep, timing: quick, forceSeed: true,
    install: options.userAgent ? { userAgent: options.userAgent } : { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    ...(options.crash ? { crash: (at) => { if (at === options.crash) throw new EnrollCrash(at); } } : options.on ? { crash: options.on } : {}),
  });
}

/** Both sides to the digits: the code goes from the inviter's screen to the joiner. */
async function toDigits(a: EnrollInviter, b: EnrollJoiner): Promise<{ inviterDigits: string; joinerDigits: string }> {
  const waiting = await a.start();
  if (waiting.step !== "waiting") throw new Error("no code");
  await b.start(waiting.code);
  await until(() => a.current().step === "confirm" && b.current().step === "confirm");
  const av = a.current(), bv = b.current();
  return { inviterDigits: av.step === "confirm" ? av.digits : "", joinerDigits: bv.step === "confirm" ? bv.digits : "" };
}

/** The record on the network, opened under `D`. */
function published(d: string): TurnRecord | null {
  const held = network.sources[0].held;
  if (!held) return null;
  const read = readTurnPacket(turnKeys(fromBase64Url(d)), held);
  return read.kind === "valid" ? read.record : null;
}
const lists = (record: TurnRecord | null, key: string) => !!record?.slots.some((slot) => slot && toBase64Url(slot.key) === key);
const keyOf = async (profile: string) => toBase64Url((await loadDeviceSigningKey(profile))!.publicKey);

/** What the app does at its next start, after a crash: connections to the databases are new. */
async function restart(): Promise<void> {
  await closeDevicesDb(); await closeDeviceKeysDb();
}
/**
 * The active device's start (what `GhostlyNode.startDeviceSet` does): an enrollment's own record found again is taken
 * back, then it reads its turn and puts the record it stored.
 */
async function activeStarts(profile: string): Promise<void> {
  const record = await readDeviceRecord(profile);
  if (record?.state !== "active") return;
  await recoverEnrollment(profile, network);
  await (await openTurnKeeper(profile, network))!.check(false);
}

beforeEach(async () => {
  setDeviceMirror(null);
  await closeDevicesDb(); await closeDeviceKeysDb(); await dropDevicesDatabase(); await dropKeys();
  network = new FakeTurnNetwork();
  pipe = new Pipe();
});
afterEach(async () => { after.identity = null; after.key = null; await closeDevicesDb(); await closeDeviceKeysDb(); });

describe("adding a device", () => {
  it("a single profile and a new device: the same digits, a standby that finished, and a turn record that lists both", async () => {
    const a = inviter(), b = joiner();
    const { inviterDigits, joinerDigits } = await toDigits(a, b);
    expect(inviterDigits).toMatch(/^\d{6}$/);
    expect(joinerDigits).toBe(inviterDigits);
    expect(a.current()).toMatchObject({ step: "confirm", device: "Phone", kind: "web" });
    // Nothing is written before the person confirms.
    expect(await readDeviceRecord(A)).toBeNull();
    expect(await readDeviceRecord(B)).toBeNull();
    await a.confirm(true);
    await until(() => a.ended && b.ended);
    expect(a.current()).toEqual({ role: "inviter", step: "done", device: "Phone", published: true });
    expect(b.current()).toEqual({ role: "joiner", step: "done", device: "MacBook" });

    const ra = (await readDeviceRecord(A))!, rb = (await readDeviceRecord(B))!;
    expect(ra).toMatchObject({ state: "active", ownSlot: 0, activeSlot: 0, rev: 0, signingKey: "seed" });
    expect(rb).toMatchObject({ state: "standby", ownSlot: 1, activeSlot: 0, signingKey: "seed" });
    expect(rb.d).toBe(ra.d);
    expect(ra.deviceSet).toEqual([{ key: await keyOf(A), name: "MacBook" }, { key: await keyOf(B), name: "Phone" }, null, null]);
    expect(rb.deviceSet).toEqual(ra.deviceSet);
    // The joiner keeps the record it accepted: the one the inviter stored and put, byte for byte.
    expect(rb.turnPacket).toBe(ra.turnPacket);
    expect(toBase64Url(network.sources[0].held!)).toBe(ra.turnPacket);
    const record = published(ra.d!)!;
    expect(record).toMatchObject({ turn: ra.turn, rev: 0, author: 0, active: 0 });
    expect(record.turn).toBeLessThan(2 ** 29);
    expect(viewOf(rb)).toEqual({ state: "standby", activeDevice: "MacBook" });
    expect(deviceSetView(ra, [])).toMatchObject({ state: "active", devices: [{ name: "MacBook", self: true, active: true }, { name: "Phone", self: false, active: false }] });
  });

  it("an active device adds a third: the next free slot, in its own turn at the next rev", async () => {
    await (async () => { const a = inviter(), b = joiner(); await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended); })();
    const before = (await readDeviceRecord(A))!;
    pipe = new Pipe();
    const a = inviter(), c = joiner({ profile: C, name: "Firefox" });
    await toDigits(a, c);
    await a.confirm(true);
    await until(() => a.ended && c.ended);
    expect(a.current()).toMatchObject({ step: "done", device: "Firefox", published: true });
    expect(c.current()).toMatchObject({ step: "done", device: "MacBook" });
    const ra = (await readDeviceRecord(A))!, rc = (await readDeviceRecord(C))!;
    expect(ra.turn).toBe(before.turn);
    expect(ra.rev).toBe(1);
    expect(ra.deviceSet.map((slot) => slot?.name ?? null)).toEqual(["MacBook", "Phone", "Firefox", null]);
    expect(rc).toMatchObject({ state: "standby", ownSlot: 2, activeSlot: 0, d: ra.d, turnPacket: ra.turnPacket });
    expect(published(ra.d!)?.rev).toBe(1);
    // The phone's record is the older one it accepted; it reads the new one at its next look.
    expect((await readDeviceRecord(B))!.turnPacket).toBe(before.turnPacket);
  });

  it("They match answered twice at once (a double click): one grant goes out, and the second answer is refused", async () => {
    const twice = async (a: EnrollInviter, b: EnrollJoiner, device: string) => {
      await toDigits(a, b);
      const [first, second] = await Promise.allSettled([a.confirm(true), a.confirm(true)]);
      expect(first).toMatchObject({ status: "fulfilled", value: { step: "adding", device } });
      expect(second.status).toBe("rejected");
      expect((second as PromiseRejectedResult).reason).toMatchObject({ message: "There are no digits to confirm" });
      await until(() => a.ended && b.ended);
      expect(pipe.frames.filter(({ frame }) => frame.t === ENROLL_GRANT)).toHaveLength(1);
      expect(a.current()).toMatchObject({ step: "done", device });
      expect((await readDeviceRecord(A))!.unfinishedGrants ?? []).toHaveLength(0);
    };
    // A profile's first device set, then an active device that adds a third.
    await twice(inviter(), joiner(), "Phone");
    pipe = new Pipe();
    await twice(inviter(), joiner({ profile: C, name: "Firefox" }), "Firefox");
    expect((await readDeviceRecord(A))!.deviceSet.map((slot) => slot?.name ?? null)).toEqual(["MacBook", "Phone", "Firefox", null]);
  });

  it("the joiner calls itself as the person named it, cut to 16 bytes at a whole character", async () => {
    const a = inviter(), b = joiner({ name: "Miguel's phone 📱📱" });
    await toDigits(a, b);
    expect(a.current()).toMatchObject({ device: "Miguel's phone" });
  });

  it("a new device named as a device of the set already is (two of a kind) is added under a name of its own: 2, then 3", async () => {
    // The profile's first set: the joiner asks for the inviter's own name.
    const a = inviter(), b = joiner({ name: "MacBook" });
    await toDigits(a, b);
    expect(a.current()).toMatchObject({ step: "confirm", device: "MacBook 2" });
    await a.confirm(true);
    await until(() => a.ended && b.ended);
    expect(a.current()).toMatchObject({ step: "done", device: "MacBook 2" });
    // A third, named as typed another way (case, an invisible joiner): still the same name.
    pipe = new Pipe();
    const a2 = inviter(), c = joiner({ profile: C, name: "macbook‍" });
    await toDigits(a2, c);
    expect(a2.current()).toMatchObject({ step: "confirm", device: "macbook 3" });
    await a2.confirm(true);
    await until(() => a2.ended && c.ended);
    const ra = (await readDeviceRecord(A))!;
    expect(ra.deviceSet.map((slot) => slot?.name ?? null)).toEqual(["MacBook", "MacBook 2", "macbook 3", null]);
    // The new devices hold the set as the active device wrote it, their own name included.
    expect((await readDeviceRecord(C))!.deviceSet).toEqual(ra.deviceSet);
  });

  it("a device renamed to the new device's name while the digits show: the slot and its unfinished note take a name of their own", async () => {
    await (async () => { const a = inviter(), b = joiner(); await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended); })();
    pipe = new Pipe();
    const a = inviter(), c = joiner({ profile: C, name: "Firefox" });
    await toDigits(a, c);
    expect(a.current()).toMatchObject({ step: "confirm", device: "Firefox" });
    // Phone is renamed Firefox on this device meanwhile.
    const record = (await readDeviceRecord(A))!;
    await amendDevice(A, { deviceSet: record.deviceSet.map((slot) => (slot?.name === "Phone" ? { ...slot, name: "Firefox" } : slot)) });
    expect(await a.confirm(true)).toMatchObject({ step: "adding", device: "Firefox 2" });
    expect((await readDeviceRecord(A))!.unfinishedGrants?.map((grant) => grant.name)).toEqual(["Firefox 2"]);
    await until(() => a.ended && c.ended);
    expect((await readDeviceRecord(A))!.deviceSet.map((slot) => slot?.name ?? null)).toEqual(["MacBook", "Firefox", "Firefox 2", null]);
  });

  it("a taken name that fills the 16 bytes gives up its end to the number, at a whole character", async () => {
    // 16 bytes: "ã" takes 2, so the number's 2 bytes take the "ão" off.
    const a = inviter({ name: "Computador João" }), b = joiner({ name: "Computador João" });
    await toDigits(a, b);
    expect(a.current()).toMatchObject({ device: "Computador Jo 2" });
  });
});

describe("refusals", () => {
  it("a second joiner with the same code gets nothing, and the inviter says so", async () => {
    const a = inviter(), b = joiner();
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    await b.start(waiting.code);
    await until(() => a.current().step === "confirm" && b.current().step === "confirm");
    // An onlooker photographed the code and tries it now.
    const intruder = joiner({ profile: C, name: "Intruder" });
    await intruder.start(waiting.code);
    await until(() => (a.current() as { refused?: number }).refused === 1 && intruder.ended);
    expect(intruder.current()).toEqual({ role: "joiner", step: "failed", reason: "unanswered" });
    // The person's own device still confirms, and the intruder is listed nowhere.
    await a.confirm(true);
    await until(() => a.ended && b.ended);
    expect(a.current()).toMatchObject({ step: "done", device: "Phone" });
    expect((await readDeviceRecord(A))!.deviceSet.filter(Boolean)).toHaveLength(2);
    expect(await readDeviceRecord(C)).toBeNull();
  });

  it("an intruder that joined first holds the only session: the person's device gets no digits, and nothing is written", async () => {
    const a = inviter();
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    const intruder = joiner({ profile: C, name: "Intruder" });
    await intruder.start(waiting.code);
    await until(() => a.current().step === "confirm");
    const b = joiner();
    await b.start(waiting.code);
    await until(() => b.ended);
    expect(b.current()).toEqual({ role: "joiner", step: "failed", reason: "unanswered" });
    expect((a.current() as { refused?: number }).refused).toBe(1);
    // The digits on the active device are the intruder's: the person sees no match on the phone, and says so.
    await a.confirm(false);
    await until(() => intruder.ended);
    expect(intruder.current()).toMatchObject({ step: "failed", reason: "digits" });
    for (const profile of [A, B, C]) expect(await readDeviceRecord(profile)).toBeNull();
    expect(network.puts()).toHaveLength(0);
  });

  it("digits that do not match: both stop, nothing is written", async () => {
    const a = inviter(), b = joiner();
    await toDigits(a, b);
    await a.confirm(false);
    await until(() => b.ended);
    expect(a.current()).toMatchObject({ step: "failed", reason: "digits" });
    expect(b.current()).toMatchObject({ step: "failed", reason: "digits" });
    expect(await readDeviceRecord(A)).toBeNull();
    expect(await readDeviceRecord(B)).toBeNull();
  });

  it("the joiner shows no digits when the proof is not the key's in the code", async () => {
    const a = inviter(), b = joiner();
    pipe.tamper = (frame, from) => (from === "inviter" && frame.t === "enroll-proof" ? { ...frame, s: toBase64Url(randomBytes(64)) } : frame);
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    await b.start(waiting.code);
    await until(() => b.ended);
    expect(b.current()).toMatchObject({ step: "failed", reason: "proof" });
    expect(pipe.frames.some((f) => f.from === "joiner" && f.frame.t === "enroll-cancel")).toBe(true);
  });

  it("the inviter refuses a hello that is not signed by the key the session authenticated", async () => {
    const a = inviter(), b = joiner();
    pipe.tamper = (frame, from) => (from === "joiner" && frame.t === "enroll-hello" ? { ...frame, s: toBase64Url(randomBytes(64)) } : frame);
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    await b.start(waiting.code);
    await until(() => a.ended);
    expect(a.current()).toMatchObject({ step: "failed", reason: "proof" });
  });

  it("a code a day past its ten minutes, a chat invite, and a device that already has a set are refused before anything is made", async () => {
    let now = Date.now();
    const a = new EnrollInviter({ profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", now: () => now, sleep: noSleep, forceSeed: true });
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    // Only a day past: a new device's clock may run ahead of the inviter's, whose own check refuses a code past its ten minutes.
    now += (DEVICE_INVITE_LIFETIME_S + 86_400) * 1000;
    const late = new EnrollJoiner({ profile: B, network, open: pipe.openJoiner, about: { name: "Phone", kind: "web", app: "1" }, now: () => now, forceSeed: true, install: null });
    await expect(late.start(waiting.code)).rejects.toMatchObject({ reason: "expired" });
    const chat = (await import("@ghostly/core")).createChatInvite().inviteCode;
    await expect(joiner().start(chat)).rejects.toMatchObject({ reason: "chat" });
    await a.cancel();
  });

  it("the inviter reads the clock, not only its timer: past the ten minutes it takes no hello and no answer", async () => {
    // The timer did not run (the computer slept, the tab was throttled): the clock moved on without it.
    let now = Date.now();
    const late = () => new EnrollInviter({ profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", now: () => now, sleep: noSleep, timing: quick, forceSeed: true });
    const a = late();
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    now += 2 * 3_600_000;
    // A joiner whose own clock is behind reads the code as still good.
    const b = joiner();
    await b.start(waiting.code);
    await until(() => a.ended && b.ended);
    expect(a.current()).toMatchObject({ step: "failed", reason: "expired" });
    expect(b.current()).toMatchObject({ step: "failed", reason: "expired" });
    expect(await readDeviceRecord(A)).toBeNull();
    expect(await readDeviceRecord(B)).toBeNull();

    // The hello came in time, the answer did not.
    pipe = new Pipe();
    now = Date.now();
    const c = late();
    const code = await c.start();
    if (code.step !== "waiting") throw new Error("no code");
    const d = joiner();
    await d.start(code.code);
    await until(() => c.current().step === "confirm");
    now += 601_000;
    await c.confirm(true);
    await until(() => d.ended);
    expect(c.current()).toMatchObject({ step: "failed", reason: "expired" });
    expect(d.current()).toMatchObject({ step: "failed", reason: "expired" });
    expect(pipe.frames.some((f) => f.frame.t === ENROLL_GRANT)).toBe(false);
    expect(await readDeviceRecord(A)).toBeNull();
    expect(await readDeviceRecord(B)).toBeNull();
  });

  it("a tab of a browser on iPhone or iPad is told to add Ghostly to the Home Screen first; the app there may join", async () => {
    const a = inviter();
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    const tab = joiner({ userAgent: iphone });
    await expect(tab.start(waiting.code)).rejects.toBeInstanceOf(EnrollCodeError);
    await expect(tab.start(waiting.code)).rejects.toMatchObject({ reason: "home-screen" });
    // An iPad that asks for desktop pages, in a tab: the same.
    const ipad = new EnrollJoiner({ profile: B, network, open: pipe.openJoiner, about: { name: "iPad", kind: "web", app: "1" }, forceSeed: true, install: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 } });
    await expect(ipad.start(waiting.code)).rejects.toMatchObject({ reason: "home-screen" });
    expect(await readDeviceRecord(B)).toBeNull();
    const installed = new EnrollJoiner({ profile: B, network, open: pipe.openJoiner, about: { name: "iPhone", kind: "web", app: "1" }, forceSeed: true, sleep: noSleep, timing: quick, install: { userAgent: iphone, standalone: true } });
    await installed.start(waiting.code);
    await until(() => a.current().step === "confirm");
    await a.cancel();
  });

  it("a profile whose turn address already holds a record (another copy has devices) adds none; with no source answering, none either", async () => {
    // Another copy of this profile made a device set first, under the same first `D`.
    const other = inviter();
    const b = joiner();
    await toDigits(other, b); await other.confirm(true); await until(() => other.ended && b.ended);
    const kept = network.sources.map((source) => source.held);
    await restart(); await dropDevicesDatabase(); await dropKeys();
    network.sources.forEach((source, i) => { source.held = kept[i]; });
    await expect(inviter().start()).rejects.toMatchObject({ reason: "elsewhere" });
    for (const source of network.sources) source.down = true;
    await expect(inviter().start()).rejects.toBeInstanceOf(EnrollRefusal);
    expect(await readDeviceRecord(A)).toBeNull();
  });

  it("a cancel from the other side ends this one with its reason", async () => {
    const a = inviter(), b = joiner();
    await toDigits(a, b);
    pipe.inviter!.peer!.events.onFrame(enrollCancelFrame("cancelled"));
    await until(() => b.ended);
    expect(b.current()).toMatchObject({ step: "failed", reason: "cancelled" });
    await a.cancel();
  });

  it("an inviter cancelled while it starts opens no link and shows no code, at its first read or at its last", async () => {
    const a = inviter();
    const starting = a.start();
    await a.cancel();
    expect(await starting).toMatchObject({ step: "failed", reason: "cancelled" });
    // A profile with no device set yet: the cancel lands while its seed is read, after the key was made; it reads no turn.
    const seeded: EnrollInviter = new EnrollInviter({
      profile: C, network, open: pipe.openInviter, name: "MacBook", sleep: noSleep, timing: quick, forceSeed: true,
      didSeed: async () => { void seeded.cancel(); return didSeed; },
    });
    expect(await seeded.start()).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(network.reads()).toBe(0);
    // Or while its turn address is read.
    const late = new EnrollInviter({ profile: C, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", sleep: noSleep, timing: quick, forceSeed: true });
    network.afterRead = () => { void late.cancel(); };
    expect(await late.start()).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(network.reads()).toBe(1);
    expect(pipe.inviter).toBeNull();
    expect(a.current()).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(seeded.current()).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(late.current()).toMatchObject({ step: "failed", reason: "cancelled" });
  });

  it("a joiner cancelled while it starts makes no key and opens no link", async () => {
    const a = inviter();
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    const b = joiner();
    const starting = b.start(waiting.code);
    await b.cancel();
    expect(await starting).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(pipe.joiners).toHaveLength(0);
    expect(await loadDeviceSigningKey(B)).toBeNull();
    expect(b.current()).toMatchObject({ step: "failed", reason: "cancelled" });
    await a.cancel();
  });

  it("an active device's inviter cancelled while it reads its own identity opens no link and shows no code", async () => {
    const first = inviter(), b = joiner();
    await toDigits(first, b); await first.confirm(true); await until(() => first.ended && b.ended);
    pipe = new Pipe();
    const a = inviter();
    after.identity = () => { void a.cancel(); };
    expect(await a.start()).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(pipe.inviter).toBeNull();
    expect(a.current()).toMatchObject({ step: "failed", reason: "cancelled" });
  });

  it("a joiner cancelled while it makes its key opens no link", async () => {
    const a = inviter();
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    const b = joiner();
    after.key = () => { void b.cancel(); };
    expect(await b.start(waiting.code)).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(pipe.joiners).toHaveLength(0);
    expect(b.current()).toMatchObject({ step: "failed", reason: "cancelled" });
    await a.cancel();
  });

  /** They match, and the other device goes away (it cancels, its link drops, or the ten minutes end) as the answer is taken. */
  async function droppedAtAnswer(a: EnrollInviter, b: EnrollJoiner): Promise<void> {
    await toDigits(a, b);
    const answered = a.confirm(true);
    pipe.drop();
    expect(await answered).toMatchObject({ step: "failed", reason: "dropped" });
    await new Promise((resolve) => setTimeout(resolve, quick.doneMs + 50));
    expect(a.current()).toMatchObject({ step: "failed", reason: "dropped" });
    expect(pipe.frames.some(({ frame }) => frame.t === ENROLL_GRANT)).toBe(false);
  }

  it("an enrollment that ends while They match writes the first device set stays failed: no grant goes out, no Adding", async () => {
    await droppedAtAnswer(inviter(), joiner());
  });

  it("an enrollment that ends while They match reads the record again stays failed: no grant goes out, no Adding", async () => {
    await (async () => { const a = inviter(), b = joiner(); await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended); })();
    pipe = new Pipe();
    await droppedAtAnswer(inviter(), joiner({ profile: C, name: "Firefox" }));
  });

  /**
   * The other device goes away while the grant is noted (the write a Desktop's file sees first): no grant went out, so
   * the note goes too. Left there, it lists a device that got nothing as "Not finished" and moves the set to a new
   * device secret for nothing.
   */
  async function droppedWhileNoted(a: EnrollInviter, b: EnrollJoiner): Promise<void> {
    const files = new Map<string, string | null>();
    let dropped = false;
    setDeviceMirror({
      read: async (profile) => files.get(profile) ?? null,
      write: async (profile, record) => {
        files.set(profile, record);
        if (!dropped && profile === A && record?.includes('"unfinishedGrants":[{')) { dropped = true; pipe.drop(); }
      },
    });
    await toDigits(a, b);
    expect(await a.confirm(true)).toMatchObject({ step: "failed", reason: "dropped" });
    expect(dropped).toBe(true);
    expect(pipe.frames.some(({ frame }) => frame.t === ENROLL_GRANT)).toBe(false);
    const record = await readDeviceRecord(A);
    expect(record?.unfinishedGrants ?? []).toEqual([]);
    expect(newDeviceSecretDue(record)).toBeNull();
  }

  it("an enrollment that ends while it notes the grant of the first device set keeps no note: no new device secret is due", async () => {
    await droppedWhileNoted(inviter(), joiner());
  });

  it("an enrollment that ends while it notes the grant in a device set keeps no note: no new device secret is due", async () => {
    await (async () => { const a = inviter(), b = joiner(); await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended); })();
    pipe = new Pipe();
    await droppedWhileNoted(inviter(), joiner({ profile: C, name: "Firefox" }));
  });

  it("an enrollment that ends while it notes the grant again, for a device whose earlier grant went out, keeps that note: a new device secret is still due", async () => {
    // A first set with one device, so the next enrollments take the amend path.
    await (async () => { const a = inviter(), b = joiner({ profile: C, name: "Firefox" }); await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended); })();
    // The grant goes out to B, which stops holding it before it writes anything: noted, and B keeps its key.
    pipe = new Pipe();
    const a1 = inviter(), b1 = joiner({ crash: "joiner:grant-received" });
    await toDigits(a1, b1); await a1.confirm(true);
    await until(() => a1.ended, 5_000);
    expect(pipe.frames.some(({ frame }) => frame.t === ENROLL_GRANT)).toBe(true);
    const keyB = await keyOf(B);
    expect((await readDeviceRecord(A))!.unfinishedGrants?.map((grant) => grant.key)).toEqual([keyB]);
    await restart();
    // B tries again with the same key, and the link drops while A notes the grant again. Armed only after the digits:
    // A's record already holds B's key, so an earlier write would drop the link before the note.
    pipe = new Pipe();
    const files = new Map<string, string | null>();
    let dropped = false, armed = false;
    setDeviceMirror({
      read: async (profile) => files.get(profile) ?? null,
      write: async (profile, record) => {
        files.set(profile, record);
        if (armed && !dropped && profile === A && record?.includes(keyB)) { dropped = true; pipe.drop(); }
      },
    });
    const a2 = inviter(), b2 = joiner();
    await toDigits(a2, b2);
    expect(await keyOf(B)).toBe(keyB);
    armed = true;
    expect(await a2.confirm(true)).toMatchObject({ step: "failed", reason: "dropped" });
    expect(dropped).toBe(true);
    const record = await readDeviceRecord(A);
    expect(record?.unfinishedGrants?.map((grant) => grant.key)).toEqual([keyB]);
    expect(newDeviceSecretDue(record)).toMatchObject({ why: "unfinished-grant", keys: [keyB] });
  });

  /**
   * The cancel landed while the new device stored the grant: it sends no done, so the active device never lists it. Its
   * end stays the cancel's, with Scan a new code, never "Finishing…" for good; the grant it stored goes, and a new code
   * adds it.
   */
  async function cancelledWhileStored(a: EnrollInviter, b: EnrollJoiner): Promise<void> {
    await until(() => a.ended && b.ended);
    // Long past the write, and the reads a finish would make.
    await new Promise((resolve) => setTimeout(resolve, quick.finishRounds * quick.finishEveryMs + 200));
    expect(b.current()).toMatchObject({ role: "joiner", step: "failed", reason: "cancelled" });
    expect(pipe.frames.some(({ from, frame }) => from === "joiner" && frame.t === ENROLL_DONE)).toBe(false);
    expect(await readDeviceRecord(B)).toBeNull();
    expect(await loadDeviceSigningKey(B)).toBeNull();
    // The active device lists only itself and still notes the grant: its set moves to a new `D`.
    const own = await readDeviceRecord(A);
    expect(own?.deviceSet.flatMap((slot) => (slot ? [slot.name] : []))).toEqual(["MacBook"]);
    expect(own?.unfinishedGrants?.map((grant) => grant.name)).toEqual(["Phone"]);
    pipe = new Pipe();
    const again = inviter(), next = joiner();
    await toDigits(again, next);
    await again.confirm(true);
    await until(() => again.ended && next.ended);
    expect(next.current()).toMatchObject({ step: "done" });
    expect((await readDeviceRecord(B))?.state).toBe("standby");
  }

  it("the active device cancelling just after They match, as the new device stores the grant, ends the new device failed: no Finishing, nothing kept", async () => {
    const a = inviter(), b = joiner();
    await toDigits(a, b);
    // The grant and the cancel reach the new device back to back, so the cancel lands while the grant is stored. On a
    // timer each, a millisecond turning between the two sends lets the store finish first: the cancel one step later
    // (Not finished, the case below).
    pipe.hold();
    expect(await a.confirm(true)).toMatchObject({ step: "adding" });
    await a.cancel();
    pipe.release();
    await cancelledWhileStored(a, b);
  });

  it("the new device cancelled while it stores the grant ends failed: no Finishing, nothing kept", async () => {
    const a = inviter();
    const b: EnrollJoiner = joiner({ on: (at) => { if (at === "joiner:grant-received") void b.cancel(); } });
    await toDigits(a, b);
    await a.confirm(true);
    await cancelledWhileStored(a, b);
  });

  it("a cancel one step later, once the grant is stored, ends the new device Not finished; with no cancel both are done", async () => {
    const a = inviter();
    const b = joiner({ on: (at) => { if (at === "joiner:after-write") void a.cancel(); } });
    await toDigits(a, b);
    await a.confirm(true);
    await until(() => a.ended && b.ended);
    expect(a.current()).toMatchObject({ step: "failed", reason: "cancelled" });
    expect(b.current()).toMatchObject({ step: "unfinished", device: "MacBook" });
    expect(enrollmentUnfinished(await readDeviceRecord(B))).toBe(true);
    await restart(); await dropDevicesDatabase(); await dropKeys();
    network = new FakeTurnNetwork();
    pipe = new Pipe();
    const control = inviter(), plain = joiner();
    await toDigits(control, plain);
    await control.confirm(true);
    await until(() => control.ended && plain.ended);
    expect([control.current().step, plain.current().step]).toEqual(["done", "done"]);
    expect(enrollmentUnfinished(await readDeviceRecord(B))).toBe(false);
  });
});

describe("crash matrix", () => {
  type Outcome = "none" | "complete";
  type Holds = "nothing" | "unfinished" | "standby";

  /** A finished first enrollment of B, so that a crash can be tried while the active device adds a third. */
  async function firstSet(): Promise<void> {
    const a = inviter(), b = joiner();
    await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended);
    expect(a.current()).toMatchObject({ step: "done" });
    pipe = new Pipe();
  }

  /**
   * Runs one enrollment of `profile` with a crash at `at`, starts the crashed side again, lets both do what their next
   * start does, and returns what holds then. The rule: the inviter's record lists the new device only if the new device
   * stored the grant, and the network lists it only if the inviter's record does. A grant that went out and did not
   * finish stays noted on the inviter.
   */
  async function crashAt(at: EnrollCrashPoint, profile: string): Promise<{ outcome: Outcome; holds: Holds; a: DeviceRecord | null; noted: boolean }> {
    const crashInviter = at.startsWith("inviter:"), crashJoiner = at.startsWith("joiner:");
    const a = inviter(crashInviter ? { crash: at } : {}), b = joiner({ profile, name: "New", ...(crashJoiner ? { crash: at } : {}) });
    await toDigits(a, b);
    await a.confirm(true).catch((error: unknown) => { if (!(error instanceof EnrollCrash)) throw error; });
    // Each side ends, by finishing, failing, timing out, or by its crash.
    await until(() => a.ended && b.ended, 5_000);
    // The next start of both apps.
    await restart();
    await activeStarts(A);
    if (enrollmentUnfinished(await readDeviceRecord(profile))) await finishEnrollment(profile, network, { sleep: noSleep, rounds: 2 });

    const ra = await readDeviceRecord(A), rb = await readDeviceRecord(profile);
    const key = await keyOf(profile).catch(() => "");
    const aLists = !!ra?.deviceSet.some((slot) => slot?.key === key);
    const netLists = ra?.d ? lists(published(ra.d), key) : false;
    // Never a half device: listed by the inviter, or on the network, only with the grant stored on the new device.
    if (aLists || netLists) expect(rb).toMatchObject({ state: "standby", d: ra!.d });
    if (netLists) expect(aLists).toBe(true);
    // The active device is never stopped by its own enrollment.
    if (ra) expect(ra.state).toBe("active");
    const complete = aLists && netLists && !!rb?.turnPacket;
    const noted = !!ra?.unfinishedGrants?.some((grant) => grant.key === key);
    if (complete) expect(noted).toBe(false);
    else {
      expect(aLists).toBe(false);
      expect(netLists).toBe(false);
      expect(rb === null || enrollmentUnfinished(rb)).toBe(true);
      // A device that holds `D` and is in no record is noted on the active device.
      if (rb) expect(noted).toBe(true);
    }
    return { outcome: complete ? "complete" : "none", holds: rb === null ? "nothing" : enrollmentUnfinished(rb) ? "unfinished" : "standby", a: ra, noted };
  }

  const matrix: [EnrollCrashPoint, Outcome, Holds][] = [
    ["inviter:noted", "none", "nothing"],
    ["inviter:granted", "none", "unfinished"],
    ["inviter:done-received", "none", "unfinished"],
    ["inviter:before-write", "none", "unfinished"],
    ["inviter:after-write", "complete", "standby"],
    ["inviter:after-put", "complete", "standby"],
    ["joiner:grant-received", "none", "nothing"],
    ["joiner:after-write", "none", "unfinished"],
    ["joiner:after-done", "complete", "standby"],
  ];

  it.each(matrix)("first device set, a crash at %s ends with %s enrollment (the new device: %s)", async (at, outcome, holds) => {
    const result = await crashAt(at, B);
    expect(result.outcome).toBe(outcome);
    expect(result.holds).toBe(holds);
    // The inviter has its set of one with the grant noted, or both devices: never a set it half wrote.
    expect(result.a?.deviceSet.filter(Boolean)).toHaveLength(outcome === "none" ? 1 : 2);
    // Every grant that went out (or was about to) and did not finish is noted; a finished one is not.
    expect(result.noted).toBe(outcome === "none");
  });

  it.each(matrix)("a third device, a crash at %s ends with %s enrollment (the new device: %s)", async (at, outcome, holds) => {
    await firstSet();
    const before = (await readDeviceRecord(A))!;
    const result = await crashAt(at, C);
    expect(result.outcome).toBe(outcome);
    expect(result.holds).toBe(holds);
    expect(result.a?.deviceSet.filter(Boolean)).toHaveLength(outcome === "none" ? 2 : 3);
    // The set it had is untouched, the phone included.
    expect(result.a?.deviceSet.slice(0, 2)).toEqual(before.deviceSet.slice(0, 2));
    if (outcome === "complete") expect(result.a!.turn).toBe(before.turn);
  });

  it("the new device crashes between making its key and saying hello: nothing is written anywhere, and the code dies with its time", async () => {
    const a = inviter();
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    const b = joiner({ crash: "joiner:key-made" });
    await b.start(waiting.code).catch((error: unknown) => { if (!(error instanceof EnrollCrash)) throw error; });
    await restart();
    // A key with no device record: the profile is `single` and starts as before.
    expect(await loadDeviceSigningKey(B)).not.toBeNull();
    expect(await readDeviceRecord(B)).toBeNull();
    expect(await readDeviceRecord(A)).toBeNull();
    await a.cancel();
    expect(network.puts()).toHaveLength(0);
  });

  /**
   * The put was accepted and the write of the record before it was lost (a strict write that did not survive, which
   * the WISP assumes away). The network then holds a record of this device's own slot that it never stored: a turn read
   * calls that a clone, and the device would stop. Since the record is what the noted enrollment was writing, the next
   * start takes it back as its own.
   */
  it.each([["the first device set", B, false], ["a third device", C, true]] as const)("%s: the put was accepted and the write lost, and the active device takes its own record back", async (_, profile, third) => {
    if (third) await firstSet();
    let snapshot: Promise<DeviceRecord | null> | null = null;
    const a = new EnrollInviter({
      profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", sleep: noSleep, timing: quick, forceSeed: true,
      // As the grant leaves: the record as it is before the write with the new slot.
      crash: (at) => { if (at === "inviter:granted") snapshot = readDeviceRecord(A); },
    });
    const b = joiner({ profile, name: "New" });
    await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended);
    expect(a.current()).toMatchObject({ step: "done", published: true });
    const lost = (await snapshot!)!;
    expect(lost.unfinishedGrants?.length).toBe(1);
    // The write is lost: the record is what it was before it.
    await restart();
    await putDeviceRecord({ ...lost, saved: lost.saved + 10 });
    // Without taking it back, the turn read would call the record a clone and stop the device.
    const read = await (await openTurnKeeper(A, network))!.read();
    expect(read?.result).toBe("clone");
    await restart();
    expect(await recoverEnrollment(A, network)).toBe(true);
    await activeStarts(A);
    const ra = (await readDeviceRecord(A))!;
    expect(ra.state).toBe("active");
    expect(ra.unfinishedGrants ?? []).toEqual([]);
    expect(ra.deviceSet.some((slot) => slot?.key === toBase64Url(fromBase64Url(lost.unfinishedGrants![0].key)))).toBe(true);
  });

  it("an active device that crashes between storing the record with the new slot and its put: its next start puts it", async () => {
    await firstSet();
    const before = (await readDeviceRecord(A))!;
    // The crash comes as the record with the third slot is on its way out: stored, not put.
    let crashed = false;
    network.onPut = () => { if (!crashed) { crashed = true; throw new EnrollCrash("inviter:after-write"); } };
    const a = inviter(), c = joiner({ profile: C, name: "Firefox" });
    await toDigits(a, c);
    await a.confirm(true);
    await until(() => a.ended && c.ended, 5_000);
    expect(enrollmentUnfinished(await readDeviceRecord(C))).toBe(true);
    expect(published(before.d!)?.rev).toBe(0);
    network.onPut = undefined;
    await restart();
    await activeStarts(A);
    expect(await finishEnrollment(C, network, { sleep: noSleep, rounds: 2 })).toBe(true);
    const ra = (await readDeviceRecord(A))!;
    expect(ra.deviceSet.filter(Boolean)).toHaveLength(3);
    expect(lists(published(ra.d!), await keyOf(C))).toBe(true);
  });

  it("a standby that does not list itself keeps its own slot: the keeper takes no record that leaves it out", async () => {
    // The joiner stored the grant; the inviter crashed before it wrote.
    const a = inviter({ crash: "inviter:before-write" }), b = joiner();
    await toDigits(a, b); await a.confirm(true);
    await until(() => a.ended && b.ended, 5_000);
    const rb = (await readDeviceRecord(B))!;
    expect(enrollmentUnfinished(rb)).toBe(true);
    await restart();
    // A valid record of the set that does not list the joiner (what a lagging source shows of a set the joiner was
    // never added to): signed by the inviter, which lists itself alone.
    const inviterKey = (await loadDeviceSigningKey(A))!;
    const packet = await signTurnPacket(turnKeys(fromBase64Url(rb.d!)), {
      turn: 77, rev: 0, author: 0, active: 0, instance: randomBytes(8), slots: [{ key: inviterKey.publicKey, name: "MacBook" }, null, null, null],
    }, (bytes) => inviterKey.sign(bytes));
    network.seed(packet);
    const keeper = (await openTurnKeeper(B, network))!;
    const outcome = await keeper.check(false);
    expect(outcome.kind).toBe("show");
    // Nothing was there to accept: its record still holds its own slot and its key, and it is still not finished.
    const after = (await readDeviceRecord(B))!;
    expect(after.deviceSet[after.ownSlot!]?.key).toBe(await keyOf(B));
    expect(enrollmentUnfinished(after)).toBe(true);
    expect(await finishEnrollment(B, network, { sleep: noSleep, rounds: 2 })).toBe(false);
  });
});

describe("what the security review asked for", () => {
  it("the grant carries the active device's network settings, and the new standby keeps them", async () => {
    const settings = { relays: ["https://relay.person.example"], readRelays: true, irohRelays: ["https://iroh.person.example"], iceServers: [{ urls: "turn:turn.person.example", username: "u", credential: "c" }] };
    const a = new EnrollInviter({ profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", sleep: noSleep, timing: quick, forceSeed: true, networkSettings: () => settings });
    let ownSettings = 0;
    const b = new EnrollJoiner({ profile: B, network, open: pipe.openJoiner, about: { name: "Phone", kind: "web", app: "1" }, sleep: shortSleep, timing: quick, forceSeed: true, install: null, afterWrite: async () => { ownSettings++; } });
    await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended);
    expect((await readDeviceRecord(B))!.network).toEqual(settings);
    // Its own (a new install's defaults) are not written over them.
    expect(ownSettings).toBe(0);
  });

  it("a person with as many Iroh relays as Settings takes still adds a device", async () => {
    const settings = { irohRelays: Array.from({ length: MAX_IROH_RELAYS }, (_, i) => `https://iroh${i}.person.example`) };
    const a = new EnrollInviter({ profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", sleep: noSleep, timing: quick, forceSeed: true, networkSettings: () => settings });
    const b = joiner();
    await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended);
    expect(b.view.step).toBe("done");
    expect((await readDeviceRecord(B))!.network).toEqual(settings);
  });

  it("a grant whose done never came back is noted on the active device and shown as Not finished", async () => {
    const a = inviter(), b = joiner({ crash: "joiner:after-write" });
    await toDigits(a, b); await a.confirm(true);
    await until(() => a.ended && b.ended, 5_000);
    expect(a.current()).toMatchObject({ step: "failed", reason: "dropped" });
    const ra = (await readDeviceRecord(A))!;
    expect(ra.unfinishedGrants).toEqual([{ key: await keyOf(B), name: "Phone", at: expect.any(Number) }]);
    expect(deviceSetView(ra, [])).toMatchObject({ state: "active", devices: [{ name: "MacBook", self: true }], unfinishedGrants: [{ name: "Phone" }] });
    // A second try of the same device notes it once.
    pipe = new Pipe();
    const again = inviter(), b2 = joiner({ profile: C, name: "Phone 2" });
    await toDigits(again, b2); await again.confirm(true); await until(() => again.ended && b2.ended);
    const after = (await readDeviceRecord(A))!;
    expect(after.unfinishedGrants?.map((grant) => grant.name)).toEqual(["Phone"]);
    expect(after.deviceSet.filter(Boolean).map((slot) => slot!.name)).toEqual(["MacBook", "Phone 2"]);
  });

  it("once done has come back, a cancel (the person's, or the other side's) no longer stops the device being added", async () => {
    const a: EnrollInviter = new EnrollInviter({
      profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", sleep: noSleep, timing: quick, forceSeed: true,
      crash: (at) => { if (at === "inviter:done-received") { void a.cancel(); pipe.inviter?.events.onFrame(enrollCancelFrame("cancelled")); } },
    });
    const b = joiner();
    await toDigits(a, b); await a.confirm(true); await until(() => a.ended && b.ended);
    expect(a.current()).toMatchObject({ step: "done", device: "Phone", published: true });
    expect((await readDeviceRecord(A))!.deviceSet.filter(Boolean)).toHaveLength(2);
    expect(b.current()).toMatchObject({ step: "done" });
  });

  it("an enrollment that finishes on a record another slot forced takes only that slot of it, not a key swapped in elsewhere", async () => {
    // The joiner (slot 2) was granted the set with the MacBook active. A holder of `D` in the phone's slot writes a
    // record that lists the joiner and swaps a key of its own in for the MacBook's, under the MacBook's name.
    const D = randomBytes(32);
    const [mac, phone, joined, swapped] = [11, 12, 13, 14].map((n) => identityFromSeed(new Uint8Array(32).fill(n)));
    const granted = [{ key: toBase64Url(mac.publicKey), name: "MacBook" }, { key: toBase64Url(phone.publicKey), name: "Phone" }, { key: toBase64Url(joined.publicKey), name: "Firefox" }, null];
    await putDeviceRecord(firstRecord(B, "standby", { turn: 5, d: toBase64Url(D), deviceSet: granted, ownSlot: 2, activeSlot: 0 }));
    network.seed(await signTurnPacket(turnKeys(D), {
      turn: 6, rev: 0, author: 1, active: 1, instance: randomBytes(8),
      slots: [{ key: swapped.publicKey, name: "MacBook" }, { key: phone.publicKey, name: "Phone" }, { key: joined.publicKey, name: "Firefox" }, null],
    }, (bytes) => sign(bytes, phone.seed)));
    expect(await finishEnrollment(B, network, { sleep: noSleep, rounds: 2 })).toBe(true);
    expect((await readDeviceRecord(B))!).toMatchObject({ activeSlot: 1, deviceSet: granted });
  });

  it("the new device gives up when no grant comes after the digits, and holds nothing", async () => {
    const a = inviter(), b = joiner();
    await toDigits(a, b);
    // The person never answers on the active device.
    await until(() => b.ended, 5_000);
    expect(b.current()).toMatchObject({ step: "failed", reason: "unanswered" });
    expect(await readDeviceRecord(B)).toBeNull();
    await a.cancel();
  });
});

describe("a new device whose clock is off", () => {
  const DAY = 86_400_000;
  /** Both sides to the digits on fake timers, the joiner's clock `skew` ms from the inviter's, with no grant wait set. */
  async function skewedToDigits(skew: number): Promise<{ a: EnrollInviter; b: EnrollJoiner }> {
    const base = Date.now();
    const a = new EnrollInviter({ profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", now: () => base, sleep: noSleep, timing: quick, forceSeed: true });
    const b = new EnrollJoiner({
      profile: B, network, open: pipe.openJoiner, about: { name: "Phone", kind: "web", app: "1.1.0" }, now: () => base + skew, sleep: shortSleep, forceSeed: true,
      timing: { proofMs: quick.proofMs, finishRounds: quick.finishRounds, finishEveryMs: quick.finishEveryMs }, install: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    });
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    await b.start(waiting.code);
    for (let i = 0; i < 500 && b.current().step !== "confirm" && !b.ended; i++) await vi.advanceTimersByTimeAsync(5);
    expect(b.current()).toMatchObject({ role: "joiner", step: "confirm" });
    // The person never answers, and the active device's own end (its ten minutes) never reaches this one.
    pipe.tamper = (frame, from) => (from === "inviter" ? null : frame);
    return { a, b };
  }
  afterEach(() => { vi.useRealTimers(); });

  for (const days of [30, 10]) {
    it(`${days} days behind: it waits for the grant as long as a code lives, not until its own clock reaches the expiry`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { a, b } = await skewedToDigits(-days * DAY);
      const wait = DEVICE_INVITE_LIFETIME_S * 1000 + ENROLL_DONE_TIMEOUT_MS;
      // Not failed right after the digits (a timer past 2^31 - 1 ms runs at once)...
      await vi.advanceTimersByTimeAsync(1_000);
      expect(b.current()).toMatchObject({ step: "confirm" });
      await vi.advanceTimersByTimeAsync(wait - 2_000);
      expect(b.current()).toMatchObject({ step: "confirm" });
      // ...and not left waiting for days either: unanswered once a code's whole lifetime and the done wait are past.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(b.current()).toMatchObject({ step: "failed", reason: "unanswered" });
      expect(await readDeviceRecord(B)).toBeNull();
      await a.cancel();
    });
  }

  it("the same clock: it still waits for what is left of the code, and the done wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { a, b } = await skewedToDigits(0);
    await vi.advanceTimersByTimeAsync(DEVICE_INVITE_LIFETIME_S * 1000 + ENROLL_DONE_TIMEOUT_MS - 3_000);
    expect(b.current()).toMatchObject({ step: "confirm" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(b.current()).toMatchObject({ step: "failed", reason: "unanswered" });
    await a.cancel();
  });

  // Minutes ahead (a shortened wait on dev), and past the code's ten minutes (refused outright on dev).
  for (const seconds of [300, 660, 3_600]) {
    it(`${seconds} s ahead: it takes the code, and waits for the grant a code's lifetime from the moment it read it`, async () => {
      // The monotonic clock too: the wait counts on it, never on either device's wall clock.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const { a, b } = await skewedToDigits(seconds * 1000);
      await vi.advanceTimersByTimeAsync(DEVICE_INVITE_LIFETIME_S * 1000 + ENROLL_DONE_TIMEOUT_MS - 3_000);
      expect(b.current()).toMatchObject({ step: "confirm" });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(b.current()).toMatchObject({ step: "failed", reason: "unanswered" });
      expect(await readDeviceRecord(B)).toBeNull();
      await a.cancel();
    });
  }

  it("a clock ahead, past the code's expiry: the code is refused before anything is made", async () => {
    const base = Date.now();
    const a = new EnrollInviter({ profile: A, network, open: pipe.openInviter, didSeed: async () => didSeed, name: "MacBook", now: () => base, sleep: noSleep, timing: quick, forceSeed: true });
    const waiting = await a.start();
    if (waiting.step !== "waiting") throw new Error("no code");
    const ahead = new EnrollJoiner({ profile: B, network, open: pipe.openJoiner, about: { name: "Phone", kind: "web", app: "1" }, now: () => base + 30 * DAY, forceSeed: true, install: null });
    await expect(ahead.start(waiting.code)).rejects.toMatchObject({ reason: "expired" });
    expect(await readDeviceRecord(B)).toBeNull();
    await a.cancel();
  });
});
