import { afterEach, describe, expect, it, vi } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  HANDOFF_ATTEMPTS, HANDOFF_PIECE_BYTES, HANDOFF_TIMINGS, fromBase64Url, handoffAttemptAllowed, handoffDigest, handoffCancelFrame, handoffHelloFrame, randomBytes, readHandoffHave, readHandoffManifest, readTurnPacket, seedSigner,
  toBase64Url, turnReleaseMessage, verify, type DeviceFrame, type HandoffPart, type TurnRelease,
} from "@ghostly/core";
import { amend, firstRecord, transition, type DevicePatch, type DeviceRecord, type StoredDeviceState } from "../src/devices/state";
import {
  HANDOFF_LIST_MAX_ENTRIES, HandoffGiver, HandoffTaker, MAX_HELD_FILES, STOPPED_STEP, WOKEN_CONNECT_MS, type GiverPorts, type HandoffFile, type HandoffLinks, type HandoffRecords, type HandoffSelf, type HandoffSource,
  type BusyReport, type HandoffStaging, type HandoffStagingHost, type HandoffStay, type HandoffView, type LocalBusy, type QuiesceCancel, type TakerPorts,
} from "../src/devices/handoff";
import { makeHandoffVerifier, type HandoffVerifier } from "../src/devices/handoffPake";
import type { TurnOutcome } from "../src/devices/turn";
import type { HandoffTakerFacts } from "../src/devices/handoffWallets";
// covers: devices.handoff.machine, devices.push.wake

/*
 * The handoff's two sides (WISP 06 § The handoff, § States and events, § Installing the staged state), run against each
 * other through fakes of their ports: a device link that can drop and come back as a new session, device records with
 * the real rules for a change (`state.ts`), a profile in memory and a staging namespace in memory. A reload is a new
 * giver or taker made from the same record, as device-link-only mode makes one. Every key and password is a test value.
 */

const PASSWORD = "a long lock password";
const giverKey = seedSigner(sha256(new TextEncoder().encode("handoff test giver")));
const takerKey = seedSigner(sha256(new TextEncoder().encode("handoff test taker")));
const thirdKey = seedSigner(sha256(new TextEncoder().encode("handoff test third")));
const A = toBase64Url(giverKey.publicKey), B = toBase64Url(takerKey.publicKey), C = toBase64Url(thirdKey.publicKey);
const D = toBase64Url(new Uint8Array(32).fill(0xd0));
const turnAddress = new Uint8Array(32).fill(0xaa);
const N = 100;

let verifierPromise: Promise<HandoffVerifier> | null = null;
const verifier = () => (verifierPromise ??= makeHandoffVerifier(PASSWORD));

/** Random bytes of any length (the browser's source gives 64 KiB at a time). */
function bytesOf(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let at = 0; at < length; at += 65_536) out.set(randomBytes(Math.min(65_536, length - at)), at);
  return out;
}

const set = [{ key: A, name: "Desktop" }, { key: B, name: "Phone" }, { key: C, name: "Laptop" }];
const recordFor = (profile: string, own: number, state: "active" | "standby"): DeviceRecord =>
  firstRecord(profile, state, { turn: N, d: D, deviceSet: set, ownSlot: own, activeSlot: 0, turnPacket: "AAAA" });

/** A device record in memory, with the real rules for a change. */
class Records implements HandoffRecords {
  writes: { to?: StoredDeviceState; patch: DevicePatch }[] = [];
  constructor(public record: DeviceRecord) {}
  async read() { return this.record; }
  async amend(patch: DevicePatch) { this.writes.push({ patch }); return (this.record = { ...amend(this.record, patch), saved: this.record.saved + 1 }); }
  async move(to: StoredDeviceState, patch: DevicePatch = {}) { this.writes.push({ to, patch }); return (this.record = { ...transition(this.record, this.record.profile, to, patch), saved: this.record.saved + 1 }); }
}

/** The device link between two devices: frames in order, a new transcript at every session, nothing across a drop. */
class Link {
  live = true;
  transcript = bytesToHex(randomBytes(32));
  private handlers = new Map<string, { receive(from: string, frame: DeviceFrame): unknown; linkChanged(key: string, live: boolean): void }>();
  private queue: { to: string; from: string; frame: DeviceFrame; session: string }[] = [];
  sent: { from: string; frame: DeviceFrame }[] = [];
  /** Changes a frame on its way (a test's tampering), or drops it (null). */
  meddle?: (from: string, frame: DeviceFrame) => DeviceFrame | null;

  attach(key: string, handler: { receive(from: string, frame: DeviceFrame): unknown; linkChanged(key: string, live: boolean): void }): void {
    this.handlers.set(key, handler);
  }

  end(own: string, other: string): HandoffLinks {
    return {
      live: (key) => key === other && this.live,
      transcript: (key) => (key === other && this.live ? this.transcript : undefined),
      send: (key, frame) => {
        if (key !== other || !this.live) throw new Error("This device is not connected");
        this.sent.push({ from: own, frame });
        const copy = JSON.parse(JSON.stringify(frame)) as DeviceFrame;
        const changed = this.meddle ? this.meddle(own, copy) : copy;
        if (changed) this.queue.push({ to: other, from: own, frame: changed, session: this.transcript });
        queueMicrotask(() => this.flush());
      },
    };
  }

  private flushing = false;
  private flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (let item = this.queue.shift(); item; item = this.queue.shift()) {
        if (item.session !== this.transcript || !this.live) continue;
        void this.handlers.get(item.to)?.receive(item.from, item.frame);
      }
    } finally { this.flushing = false; }
  }

  drop(): void {
    this.live = false;
    this.queue = [];
    for (const [key, handler] of this.handlers) handler.linkChanged(key === A ? B : A, false);
  }

  reconnect(): void {
    this.transcript = bytesToHex(randomBytes(32));
    this.live = true;
    for (const [key, handler] of this.handlers) handler.linkChanged(key === A ? B : A, true);
  }

  count(type: string, from?: string): number {
    return this.sent.filter((s) => s.frame.t === type && (!from || s.from === from)).length;
  }
}

/** A profile in memory: files by id, and the rest as one part. */
class Profile implements HandoffSource {
  files_ = new Map<string, Uint8Array>();
  rest = bytesOf(3_000);
  reads = 0;
  add(id: string, bytes: Uint8Array): HandoffFile {
    this.files_.set(id, bytes);
    return { id, size: bytes.length, sha256: toBase64Url(sha256(bytes)) };
  }
  async files() { return [...this.files_].map(([id, bytes]) => ({ id, size: bytes.length, sha256: toBase64Url(sha256(bytes)) })); }
  async read(id: string, offset: number, length: number) { this.reads += 1; return this.files_.get(id)!.subarray(offset, offset + length); }
  async bundle() { return this.rest; }
}

/** The taker's storage: staging namespaces in memory, the frozen copy's files, and the registry pointer. */
class Storage implements HandoffStagingHost {
  frozen = new Map<string, Uint8Array>();
  spaces = new Map<string, { files: Map<string, Uint8Array>; held: Map<string, HandoffFile>; restored: { bundle: Uint8Array; files: HandoffFile[] } | null }>();
  pointer = "ghostly";
  dropped: string[] = [];
  room: number | null = null;
  /** Called as the rest is restored, before it is written. */
  restoring: (() => void) | null = null;
  /** How many files each `begin` took. */
  begun: number[] = [];
  private next = 0;
  async open(database?: string): Promise<HandoffStaging> {
    const name = database ?? `ghostly_stage${++this.next}`;
    if (!this.spaces.has(name)) this.spaces.set(name, { files: new Map(), held: new Map(), restored: null });
    const space = this.spaces.get(name)!;
    return {
      database: name,
      held: async () => [...space.held.values()],
      begin: async (ids) => { this.begun.push(ids.length); for (const id of ids) { space.files.set(id, new Uint8Array()); space.held.delete(id); } },
      append: async (id, offset, bytes) => {
        const was = space.files.get(id) ?? new Uint8Array();
        if (offset !== was.length) throw new Error(`append at ${offset}, stored ${was.length}`);
        const next = new Uint8Array(was.length + bytes.length); next.set(was); next.set(bytes, was.length);
        space.files.set(id, next);
      },
      finish: async (file) => { space.held.set(file.id, file); },
      discard: async (id) => { space.files.delete(id); space.held.delete(id); },
      // As the app's own: a file the frozen copy no longer holds is left out, and the ones after it are still copied.
      copyHeld: async (copies) => {
        for (const { fromId, file } of copies) {
          const bytes = this.frozen.get(fromId);
          if (!bytes) continue;
          space.files.set(file.id, bytes.slice()); space.held.set(file.id, file);
        }
      },
      copyStaged: async (fromId, file) => { space.files.set(file.id, space.files.get(fromId)!.slice()); space.held.set(file.id, file); },
      restore: async (bundle, files) => { this.restoring?.(); space.restored = { bundle: bundle.slice(), files }; },
      dropRest: async () => { space.restored = null; },
      room: async () => this.room,
    };
  }
  async install(old: string, staged: string) { expect(this.pointer).toBe(old); this.pointer = staged; }
  async revert(old: string, staged: string) { expect(this.pointer).toBe(staged); this.pointer = old; }
  async drop(database: string) { this.dropped.push(database); this.spaces.delete(database); }
}

const self = (extra: Partial<HandoffSelf> = {}): HandoffSelf => ({ app: "1.1.0", db: 12, pins: { ark: "0.4.76" }, kind: "web", room: -1, metered: false, ...extra });

interface World {
  link: Link; profile: Profile; storage: Storage;
  giverRecords: Records; takerRecords: Records;
  giver: HandoffGiver; taker: HandoffTaker;
  busy: { why: LocalBusy | BusyReport | null };
  /** The device set is changing on the giver (a device being added, a move of the set). */
  setChanging: boolean;
  /** Who the giver said would take, at each check of its wallets, and at quiesce. */
  asked: (HandoffTakerFacts | undefined)[]; quiescedFor: (HandoffTakerFacts | undefined)[];
  /** What the engine adds to the record at quiesce (the Breez databases of wallets that move), and what stays here. */
  quiesceExtra: DevicePatch; stays: HandoffStay[];
  /** Why the engine stops nothing at quiesce, found after the giver's last check (a call that came meanwhile). */
  quiesceRefusal: BusyReport | null;
  /** The databases the giver deleted once on standby. */
  droppedDatabases: string[][];
  quiesced: DevicePatch[]; reloads: number; activeAgain: number;
  /**
   * Quiesce as the engine runs it, held where a test says: the wallet reads before the stop, then the stop (which takes
   * the device links down), then the write of `releasing`. With none, it writes at once.
   */
  quiesceSteps?: { reads?: Promise<void>; stop?(): void; write?: Promise<void> };
  /** The engine's reloads into the gate after quiesce, and the device record's state at each. */
  gateReloads: StoredDeviceState[];
  takes: { release: TurnRelease; turn: number }[];
  takeOutcome: () => TurnOutcome | null;
  giverSelf: Partial<HandoffSelf>; takerSelf: Partial<HandoffSelf>;
  /** How far the giver's clock runs ahead of the taker's (ms). */
  giverAhead: number;
  makeGiver(phase: "active" | "gated"): HandoffGiver;
  makeTaker(): HandoffTaker;
}
const worlds: World[] = [];
afterEach(() => { for (const w of worlds.splice(0)) { w.giver.stop(); w.taker.stop(); } vi.useRealTimers(); });

function world(options: { verifier?: boolean } = {}): World {
  const w = {
    link: new Link(), profile: new Profile(), storage: new Storage(),
    giverRecords: new Records(recordFor("ghostly_a", 0, "active")), takerRecords: new Records(recordFor("ghostly", 1, "standby")),
    busy: { why: null }, setChanging: false, asked: [], quiescedFor: [], quiesceExtra: {}, quiesceRefusal: null, stays: [], droppedDatabases: [], quiesced: [], reloads: 0, activeAgain: 0, gateReloads: [], takes: [], giverSelf: {}, takerSelf: {}, giverAhead: 0,
    takeOutcome: () => ({ kind: "start", read: { result: "mine", good: true, seen: 0n, invalid: [], unsigned: [], conditions: {}, record: { sequence: (N + 1) * 2 ** 20 + 1 } } }) as unknown as TurnOutcome,
  } as unknown as World;
  w.makeGiver = (phase) => {
    const ports: GiverPorts = {
      ownKey: giverKey.publicKey, sign: async (bytes) => giverKey.sign(bytes), turnAddress, links: w.link.end(A, B), records: w.giverRecords,
      self: async () => self(w.giverSelf), source: w.profile, now: () => Date.now() + w.giverAhead,
      verifier: async () => (options.verifier === false || phase === "gated" ? null : verifier()),
      busy: async (taker) => { w.asked.push(taker); return w.busy.why; },
      setChanging: () => w.setChanging,
      staying: async () => w.stays,
      ...(phase === "active" ? {
        // As the engine does (`quiesceForHandoff`): reads, a Cancel asked meanwhile stops nothing; the stop, `releasing`,
        // the undo of a Cancel pressed while it stopped, and the reload into the gate.
        quiesce: async (patch: DevicePatch, taker?: HandoffTakerFacts, cancel?: QuiesceCancel) => {
          if (w.quiesceRefusal) return w.quiesceRefusal;
          const steps = w.quiesceSteps;
          if (steps) {
            await steps.reads;
            if (cancel?.asked()) return null;
            steps.stop?.();
            await steps.write;
          }
          w.quiesced.push(patch); w.quiescedFor.push(taker);
          await w.giverRecords.move("releasing", { ...patch, ...w.quiesceExtra });
          await cancel?.undo().catch(() => {});
          w.gateReloads.push(w.giverRecords.record.state);
        },
      } : {}),
      ...(phase === "gated" ? {
        // As device-link-only mode does (`handoffStandby.ts`): a copy that stopped leaves a note for the screen after the reload.
        backToActive: async (stopped) => {
          w.activeAgain += 1;
          if (w.giverRecords.record.state === "releasing") await w.giverRecords.move("active", { handoff: stopped ? { role: "releasing", step: `${STOPPED_STEP}${stopped.failure}`, peer: stopped.peer, at: Date.now() } : undefined });
        },
        dropDatabases: async (names: string[]) => { w.droppedDatabases.push(names); },
      } : {}),
    };
    const giver = new HandoffGiver(ports);
    w.link.attach(A, giver);
    return giver;
  };
  w.makeTaker = () => {
    const ports: TakerPorts = {
      ownKey: takerKey.publicKey, sign: async (bytes) => takerKey.sign(bytes), turnAddress, links: w.link.end(B, A), records: w.takerRecords,
      self: async () => self(w.takerSelf), staging: w.storage,
      reload: () => { w.reloads += 1; },
      take: async (release, turn) => { w.takes.push({ release, turn }); return w.takeOutcome(); },
      install: async (staged, patch) => { await w.takerRecords.amend(patch); w.takerRecords.record = { ...w.takerRecords.record, profile: staged }; },
      standbyUnder: async () => {},
      forget: async () => {},
    };
    const taker = new HandoffTaker(ports);
    w.link.attach(B, taker);
    return taker;
  };
  w.giver = w.makeGiver("active");
  w.taker = w.makeTaker();
  worlds.push(w);
  return w;
}

const settle = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
async function until(what: () => boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  while (!what()) { if (Date.now() - start > ms) throw new Error("timed out"); await new Promise((resolve) => setTimeout(resolve, 2)); }
}

/** The giver froze and reloaded into the gate: a new giver from its record, and a new session on the link. */
async function reloadGiver(w: World): Promise<void> {
  w.giver.stop();
  w.link.drop();
  w.giver = w.makeGiver("gated");
  await w.giver.resume();
  w.link.reconnect();
}

/** The taker installed and reloaded under the staged name: a new taker from its record. */
async function reloadTaker(w: World): Promise<void> {
  w.taker.stop();
  w.taker = w.makeTaker();
  await w.taker.resume();
}

async function fullPull(w: World, later = 0): Promise<void> {
  await w.taker.pull(PASSWORD, later);
  await until(() => w.quiesced.length === 1);
  await reloadGiver(w);
  await until(() => w.reloads === 1);
  await reloadTaker(w);
  await until(() => w.reloads === 2);
}

describe("a pull with the right password", () => {
  it("moves every file and the rest, releases, installs and takes: A ends on standby, B active, H the same on both", async () => {
    const w = world();
    const small = w.profile.add("chat-in-small", bytesOf(1_000));
    const big = w.profile.add("chat-in-big", bytesOf(HANDOFF_PIECE_BYTES * 5 + 123));
    const empty = w.profile.add("chat-out-empty", new Uint8Array());
    // Two records of one file: its bytes go once.
    const twin = w.profile.add("chat-out-twin", w.profile.files_.get("chat-in-small")!);
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    // Pass 1 is done while A is live; A wrote `releasing` with the handoff's note and its first stream key.
    expect(w.giverRecords.record.state).toBe("releasing");
    expect(w.giverRecords.record.handoff).toMatchObject({ role: "releasing", step: "pass2", peer: B, from: N });
    expect(w.giverRecords.record.handoff!.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(w.takerRecords.record.handoff).toMatchObject({ role: "taking", step: "receiving", peer: A, from: N });
    const pass1 = w.link.sent.filter((s) => s.frame.t === "handoff-manifest").map((s) => readHandoffManifest(s.frame)!);
    expect(pass1.flatMap((m) => m.parts.map((p) => p[0])).sort()).toEqual([small, big, empty].map((f) => `file/${f.sha256}`).sort());

    await reloadGiver(w);
    await until(() => w.reloads === 1);
    // A wrote standby before it sent the release, and released turn N + 1 to B with H.
    expect(w.giverRecords.record).toMatchObject({ state: "standby", releasedTurn: N + 1 });
    const release = w.giverRecords.record.handoff!.release!;
    expect(release).toMatchObject({ turn: N + 1, to: B });
    const standbyWrite = w.giverRecords.writes.findIndex((write) => write.to === "standby");
    expect(standbyWrite).toBeGreaterThan(-1);
    expect(verify(fromBase64Url(release.s), turnReleaseMessage(turnAddress, N + 1, takerKey.publicKey, fromBase64Url(release.h)), giverKey.publicKey)).toBe(true);
    // B: `taking` with the release, installed (record under the staged name), the pointer moved.
    expect(w.takerRecords.record.state).toBe("taking");
    const staged = w.takerRecords.record.handoff!.staging!;
    expect(w.storage.pointer).toBe(staged);
    expect(w.takerRecords.record.profile).toBe(staged);
    const space = w.storage.spaces.get(staged)!;
    for (const file of [small, big, empty, twin]) expect(toBase64Url(sha256(space.files.get(file.id)!))).toBe(file.sha256);
    expect(space.restored!.bundle).toEqual(w.profile.rest);
    // H over every file part and the rest, the same on both sides.
    const parts: HandoffPart[] = [...new Map([small, big, empty].map((f) => [f.sha256, [`file/${f.sha256}`, f.size, f.sha256] as HandoffPart])).values(), ["db/peer", w.profile.rest.length, toBase64Url(sha256(w.profile.rest))]];
    expect(release.h).toBe(toBase64Url(handoffDigest(N + 1, giverKey.publicKey, takerKey.publicKey, parts)));

    await reloadTaker(w);
    await until(() => w.reloads === 2);
    expect(w.takes).toHaveLength(1);
    expect(w.takes[0].turn).toBe(N + 1);
    expect(w.takes[0].release).toMatchObject({ from: 0, to: 1 });
    expect(toBase64Url(w.takes[0].release.signature)).toBe(release.s);
    // The old namespace is dropped once the turn is this device's.
    expect(w.storage.dropped).toEqual(["ghostly"]);
    await until(() => w.link.count("handoff-done", B) === 1);
    await settle();
    expect(w.giverRecords.record.handoff).toBeUndefined();
  });

  it("after its reload the giver still names the device it moves to: in pass 2, once released, and after a restart", async () => {
    const w = world();
    w.profile.add("chat-in", bytesOf(1_000));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    expect(w.giver.view()).toMatchObject({ step: "ready", device: "Phone" });
    // Device-link-only mode after the freeze: pass 2's screen, then "Moving to Phone. Waiting for it to finish."
    w.giver.stop(); w.link.drop();
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    expect(w.giver.view()).toMatchObject({ step: "rest", device: "Phone" });
    w.link.reconnect();
    await until(() => w.reloads === 1);
    expect(w.giver.view()).toMatchObject({ step: "switching", device: "Phone" });
    w.giver.stop();
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    expect(w.giver.view()).toMatchObject({ step: "switching", device: "Phone" });
  });

  it("the files of a pass begin together: one call to the staging for the whole manifest, not one round trip per file", async () => {
    const w = world();
    for (let n = 0; n < 30; n++) w.profile.add(`chat-in-${String(n).padStart(3, "0")}`, bytesOf(100 + n));
    await fullPull(w);
    expect(w.storage.begun[0]).toBe(30);
    expect(w.storage.begun.reduce((sum, files) => sum + files, 0)).toBe(30);
    expect(w.storage.spaces.get(w.storage.pointer)!.held.size).toBe(30);
  });

  it("a pull right after this device released the profile to the giver: the taker counts the turn it released", async () => {
    // B moved the profile to A a moment ago: A took turn N + 1, and B, on standby, released N + 1 but has not read the
    // turn record since (it does on A's hint when their link is up, or every 10 minutes). Its own record still says N.
    // Before, B asked for and signed N + 1 while A expected N + 2: A dropped `handoff-verified` as unreadable, and the
    // move sat at "Checking" (Omarchy 1.1.3: Use here on Linux right after the move to the web).
    const w = world();
    w.profile.add("f1", bytesOf(500));
    w.giverRecords.record = { ...w.giverRecords.record, turn: N + 1 };
    w.takerRecords.record = { ...w.takerRecords.record, releasedTurn: N + 1 };
    await fullPull(w);
    expect(w.giverRecords.record).toMatchObject({ state: "standby", releasedTurn: N + 2 });
    expect(w.takes[0].turn).toBe(N + 2);
  });

  it("the giver's count of wrong passwords goes with the release, so a device gets no fresh tries on the new active one", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    await w.giverRecords.amend({ handoffAttempts: { [C]: { recent: [], total: 9 } } });
    await fullPull(w);
    expect(w.takerRecords.record.handoffAttempts?.[C]?.total).toBe(9);
    // The giver keeps no stream key once it released.
    expect(w.giverRecords.record.handoff?.secret).toBeUndefined();
  });

  it("the giver's clock goes with the release: the taker keeps how far it ran ahead, for the deadlines it stamped", async () => {
    // The taker's clock runs 8 days ahead: the giver's is 8 days behind it.
    const w = world();
    w.giverAhead = -8 * 24 * HANDOFF_ATTEMPTS.hourMs;
    w.profile.add("f1", bytesOf(100));
    await fullPull(w);
    const [release] = w.link.sent.filter((s) => s.frame.t === "handoff-release").map((s) => s.frame);
    expect(release.c).toBeTypeOf("number");
    const ahead = w.takerRecords.record.releaseClockAhead!;
    // Less the time the frame took on the way.
    expect(ahead).toBeLessThanOrEqual(w.giverAhead);
    expect(ahead).toBeGreaterThan(w.giverAhead - 5_000);
  });

  it("a release with no clock (an older giver) leaves none kept from an earlier move", async () => {
    const w = world();
    await w.takerRecords.amend({ releaseClockAhead: 60_000 });
    w.profile.add("f1", bytesOf(100));
    // The giver's release with no `c`, as an older app sends it.
    w.link.meddle = (_from, frame) => { if (frame.t === "handoff-release") delete frame.c; return frame; };
    await fullPull(w);
    expect(w.takes).toHaveLength(1);
    expect(w.takerRecords.record.releaseClockAhead).toBeUndefined();
  });

  it("the earlier device sets move as the part `devices`, so the new active device puts their tombstones and delivers their frames", async () => {
    // A removed a device before B was added: only A holds the old set (B never took its `set-update`). Before, the part
    // was never sent: B, active, put no tombstone, and A, on standby, put none either.
    const w = world();
    w.profile.add("f1", bytesOf(100));
    const oldD = toBase64Url(new Uint8Array(32).fill(0xc0)), olderD = toBase64Url(new Uint8Array(32).fill(0xb0));
    const earlier = { d: oldD, tombstone: toBase64Url(bytesOf(200)), setUpdate: JSON.stringify({ t: "set-update", d: D }), pending: [C], removed: toBase64Url(new Uint8Array(32).fill(0xee)) };
    await w.giverRecords.amend({ earlierSets: [earlier] });
    // B's own copy of an even older set (a `set-update` it took) stays beside it.
    const own = { d: olderD, tombstone: toBase64Url(bytesOf(200)), setUpdate: "{}", pending: [] };
    await w.takerRecords.amend({ earlierSets: [own] });
    await fullPull(w);
    const manifests = w.link.sent.filter((s) => s.frame.t === "handoff-manifest").map((s) => readHandoffManifest(s.frame)!);
    const devices = manifests.flatMap((m) => m.parts).find((p) => p[0] === "devices");
    expect(devices).toBeDefined();
    expect(manifests.find((m) => m.parts.includes(devices!))!.pass).toBe(2);
    // In H on both sides: the release B took names the same digest.
    const [file] = await w.profile.files();
    const parts: HandoffPart[] = [[`file/${file.sha256}`, file.size, file.sha256], ["db/peer", w.profile.rest.length, toBase64Url(sha256(w.profile.rest))], devices!];
    expect(toBase64Url(w.takes[0].release.h)).toBe(toBase64Url(handoffDigest(N + 1, giverKey.publicKey, takerKey.publicKey, parts)));
    expect(w.takerRecords.record.earlierSets).toEqual([own, earlier]);
    // The giver keeps its copy, unused while it is on standby.
    expect(w.giverRecords.record.earlierSets).toEqual([earlier]);
  });

  it("a set both devices hold is the giver's: its list of devices still waiting is the current one", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    const oldD = toBase64Url(new Uint8Array(32).fill(0xc0));
    const giverSet = { d: oldD, tombstone: toBase64Url(bytesOf(200)), setUpdate: "{\"by\":\"A\"}", pending: [] };
    await w.giverRecords.amend({ earlierSets: [giverSet] });
    await w.takerRecords.amend({ earlierSets: [{ ...giverSet, setUpdate: "{\"by\":\"A\",\"kept\":1}", pending: [C] }] });
    await fullPull(w);
    expect(w.takerRecords.record.earlierSets).toEqual([giverSet]);
  });

  it("a profile with no earlier device set sends no part `devices`", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    await fullPull(w);
    const names = w.link.sent.filter((s) => s.frame.t === "handoff-manifest").flatMap((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(names).not.toContain("devices");
    expect(w.takerRecords.record.earlierSets).toEqual([]);
  });

  it("asks for the password once per handoff: the session after A's reload derives its key from the first one", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(5_000));
    await fullPull(w);
    expect(w.link.count("handoff-pake", B)).toBe(2);
    expect(w.link.count("handoff-pake", A)).toBe(1);
  });
});

describe("the password proof and its limits", () => {
  it("a wrong password: the taker says so, the giver counts it, nothing moves", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(5_000));
    await w.taker.pull("not the password");
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "password" });
    expect(w.giverRecords.record.handoffAttempts?.[B]?.total).toBe(1);
    expect(w.link.count("handoff-manifest")).toBe(0);
    expect(w.giverRecords.record.state).toBe("active");
    await until(() => w.giver.view()?.failure === "password");
  });

  it("Let <device> try again answers the wrong password it was offered for: the count starts again and the giver shows it no more", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(5_000));
    await w.taker.pull("not the password");
    await until(() => w.giver.view()?.failure === "password");
    await w.giver.allowAgain(B);
    expect(w.giverRecords.record.handoffAttempts?.[B]).toBeUndefined();
    expect(w.giver.view()).toBeNull();
  });

  it("the giver's wrong password says the device is refused only at the fifteenth: not at the first, nor once it is locked out", async () => {
    // WISP 06 § Authorizing a handoff, Attempts: "Let <device> try again" is for a refused device, never earlier.
    const wrong = async (before: { recent: number[]; total: number } | undefined) => {
      const w = world();
      if (before) await w.giverRecords.amend({ handoffAttempts: { [B]: before } });
      await w.taker.pull("not the password");
      await until(() => w.giver.view()?.failure === "password");
      return { view: w.giver.view(), attempts: w.giverRecords.record.handoffAttempts?.[B] };
    };
    const first = await wrong(undefined);
    expect(first.attempts?.total).toBe(1);
    expect(first.view?.refused).toBeUndefined();
    const fifth = await wrong({ recent: Array(HANDOFF_ATTEMPTS.perHour - 1).fill(Date.now()), total: HANDOFF_ATTEMPTS.perHour - 1 });
    expect(fifth.attempts?.until).toBeGreaterThan(Date.now());
    expect(fifth.view?.refused).toBeUndefined();
    const fifteenth = await wrong({ recent: [], total: HANDOFF_ATTEMPTS.total - 1 });
    expect(fifteenth.attempts?.total).toBe(HANDOFF_ATTEMPTS.total);
    expect(fifteenth.view).toMatchObject({ failure: "password", refused: true });
  });

  it("five wrong in an hour lock the device out with a retry time; a right one after the hour starts the count again", { timeout: 30_000 }, async () => {
    const w = world();
    for (let i = 0; i < HANDOFF_ATTEMPTS.perHour; i++) {
      await w.taker.pull("wrong password !!");
      await until(() => w.taker.view()?.failure === "password");
    }
    expect(w.giverRecords.record.handoffAttempts?.[B]?.until).toBeGreaterThan(Date.now());
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.failure === "locked-out");
    expect(w.taker.view()!.retry).toBeGreaterThan(3_500);
    // An hour later (the count kept by the giver says when).
    await w.giverRecords.amend({ handoffAttempts: { [B]: { ...w.giverRecords.record.handoffAttempts![B], until: Date.now() - 1 } } });
    w.profile.add("f1", bytesOf(100));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    expect(w.giverRecords.record.handoffAttempts?.[B]).toBeUndefined();
  });

  it("the counts of devices no longer in the set go at the next try: a giver holding 16 of them still hands over", async () => {
    // Before, every device that ever pulled kept an entry (a device removed and added again has a new key): with 16, the
    // record's cap, the count of the next pull could not be written, and that pull got no answer.
    const w = world();
    w.profile.add("f1", bytesOf(100));
    const gone = Array.from({ length: 16 }, (_, i) => toBase64Url(new Uint8Array(32).fill(i + 1)));
    w.giverRecords.record = { ...w.giverRecords.record, handoffAttempts: Object.fromEntries(gone.map((key) => [key, { recent: [], total: 3 }])) };
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    expect(w.giverRecords.record.handoffAttempts).toEqual({});
  });

  it("the device that takes the profile keeps the counts of the devices in the set only, its own old ones too", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    const gone = toBase64Url(new Uint8Array(32).fill(0x01));
    await w.giverRecords.amend({ handoffAttempts: { [C]: { recent: [], total: 9 }, [gone]: { recent: [], total: 4 } } });
    await w.takerRecords.amend({ handoffAttempts: { [gone]: { recent: [], total: 2 } } });
    await fullPull(w);
    expect(w.takerRecords.record.handoffAttempts).toEqual({ [C]: { recent: [], total: 9 } });
  });

  it("a count the active device started again stays started again when the profile moves back to a device that kept the old one", async () => {
    // B gave the profile away with C refused (15); on A, "Let C try again" cleared it. Moving back to B brought B's own old
    // 15 back, and C was refused again right after the person let it try.
    const w = world();
    w.profile.add("f1", bytesOf(100));
    await w.giverRecords.amend({ handoffAttempts: { [C]: { recent: [], total: HANDOFF_ATTEMPTS.total } } });
    await w.giver.allowAgain(C);
    await w.takerRecords.amend({ handoffAttempts: { [C]: { recent: [], total: HANDOFF_ATTEMPTS.total } } });
    await fullPull(w);
    expect(w.takerRecords.record.handoffAttempts?.[C]).toBeUndefined();
  });

  it("a lock-out the giver counted while its clock ran days ahead lasts at most an hour on the device that takes the profile", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    const ahead = Date.now() + 2 * 24 * HANDOFF_ATTEMPTS.hourMs;
    await w.giverRecords.amend({ handoffAttempts: { [C]: { recent: [ahead], total: 5, until: ahead + HANDOFF_ATTEMPTS.hourMs } } });
    await fullPull(w);
    const carried = w.takerRecords.record.handoffAttempts![C];
    expect(carried.total).toBe(5);
    expect(carried.until).toBeGreaterThan(Date.now());
    expect(carried.until).toBeLessThanOrEqual(Date.now() + HANDOFF_ATTEMPTS.hourMs);
    expect(handoffAttemptAllowed(carried, Date.now() + HANDOFF_ATTEMPTS.hourMs)).toBe("ok");
    expect(carried.recent.every((at) => at <= Date.now())).toBe(true);
  });

  it("a count the giver no longer holds (a right password cleared it) goes from the taker's old copy too", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    await w.takerRecords.amend({ handoffAttempts: { [C]: { recent: [], total: 9 } } });
    await fullPull(w);
    expect(w.takerRecords.record.handoffAttempts?.[C]).toBeUndefined();
  });

  it("fifteen with no success: refused until the person lets that device try again", { timeout: 30_000 }, async () => {
    const w = world();
    await w.giverRecords.amend({ handoffAttempts: { [B]: { recent: [], total: HANDOFF_ATTEMPTS.total } } });
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.failure === "refused");
    await w.giver.allowAgain(B);
    expect(w.giverRecords.record.handoffAttempts?.[B]).toBeUndefined();
    w.profile.add("f1", bytesOf(100));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
  });

  it("a device refused before this giver started (the app restarted since, or the profile moved here) asks again: Let <device> try again is offered", { timeout: 30_000 }, async () => {
    // The offer was only on the wrong password that left the device refused, kept in memory: after a restart, the refused
    // device's every ask was turned away with nothing on this screen, and nothing else lets it try again.
    const w = world();
    await w.giverRecords.amend({ handoffAttempts: { [B]: { recent: [], total: HANDOFF_ATTEMPTS.total } } });
    expect(w.giver.view()).toBeNull();
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.failure === "refused");
    await until(() => w.giver.view() !== null);
    expect(w.giver.view()).toMatchObject({ role: "giver", key: B, step: "failed", failure: "password", refused: true });
    await w.giver.allowAgain(B);
    expect(w.giver.view()).toBeNull();
    w.profile.add("f1", bytesOf(100));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
  });

  it("an attempt is counted before the second message goes out: a taker that stops there has used a try", async () => {
    const w = world();
    w.link.meddle = (from, frame) => (from === B && frame.t === "handoff-pake" && frame.n === 3 ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.link.count("handoff-pake", A) === 1);
    await settle();
    expect(w.giverRecords.record.handoffAttempts?.[B]?.total).toBe(1);
  });

  it("a profile with no verifier refuses a pull; a push still works", { timeout: 30_000 }, async () => {
    const w = world({ verifier: false });
    w.profile.add("f1", bytesOf(100));
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.failure === "refused");
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    await w.taker.accept();
    await until(() => w.quiesced.length === 1);
  });

  it("a third device's frames are not this handoff's: a request from it while one runs is told the giver is busy", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES * 3));
    const thirdLink = new Link();
    await w.taker.pull(PASSWORD);
    await until(() => w.link.count("handoff-manifest") > 0);
    // C asks over its own link: the giver has one handoff at a time.
    const sentToC: DeviceFrame[] = [];
    const giverPorts = (w.giver as unknown as { ports: GiverPorts }).ports;
    giverPorts.links = { ...giverPorts.links, live: (key) => key === C || w.link.live, send: (key, frame) => (key === C ? sentToC.push(frame) : w.link.end(A, B).send(key, frame)), transcript: (key) => (key === C ? thirdLink.transcript : w.link.transcript) };
    await w.giver.receive(C, { t: "handoff-hello", v: 1, e: toBase64Url(randomBytes(32)), app: "1.1.0", db: 12, pins: {}, kind: "web", room: -1, metered: false });
    await w.giver.receive(C, { t: "handoff-request", turn: N, id: "c".repeat(22) });
    expect(sentToC.find((frame) => frame.t === "handoff-busy")).toMatchObject({ why: "handoff" });
  });
});

describe("a device that asks and never proves", () => {
  it("each request is a try: five requests that send no first message lock that device out", async () => {
    const w = world();
    for (let i = 0; i < HANDOFF_ATTEMPTS.perHour; i++) {
      await w.giver.receive(B, { t: "handoff-hello", v: 1, e: toBase64Url(randomBytes(32)), app: "1.1.0", db: 12, pins: {}, kind: "web", room: -1, metered: false });
      await w.giver.receive(B, { t: "handoff-request", turn: N, id: `${"r".repeat(21)}${i}` });
      await w.giver.cancel();
    }
    expect(w.giverRecords.record.handoffAttempts?.[B]?.total).toBe(HANDOFF_ATTEMPTS.perHour);
    expect(w.giverRecords.record.handoffAttempts?.[B]?.until).toBeGreaterThan(Date.now());
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.failure === "locked-out");
  });

  it("the person's push on the active device takes over from a pull waiting for its proof", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    w.link.meddle = (from, frame) => (from === B && frame.t === "handoff-pake" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.step === "authorizing");
    w.link.meddle = undefined;
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    await w.taker.accept();
    await until(() => w.quiesced.length === 1);
  });

  // The taker can check its password on the giver's second message alone: one that stops there (no third, its link closed
  // or the minute out) has made a guess, and is said as a wrong password, like the one it sends (WISP 06 § Authorizing a
  // handoff: "Every failure raises a notice on the active device").
  const noticed = (w: World): string[] => {
    const notices: string[] = [];
    (w.giver as unknown as { ports: GiverPorts }).ports.notice = (kind, device) => notices.push(`${kind}:${device}`);
    return notices;
  };
  const noThird = (w: World) => { w.link.meddle = (from, frame) => (from === B && frame.t === "handoff-pake" && frame.n === 3 ? null : frame); };

  it("a wrong password the taker says: the notice, and the giver says it was a wrong password", async () => {
    const w = world();
    const notices = noticed(w);
    await w.taker.pull("not the password");
    await until(() => w.giver.view()?.failure === "password");
    expect(notices).toEqual([`wrong-password:${w.giver.view()!.device}`]);
  });

  it("a taker that closes its link after the second message: the same notice, counted once, and not said as a dropped link", async () => {
    const w = world();
    const notices = noticed(w);
    noThird(w);
    await w.taker.pull("not the password");
    await until(() => w.link.count("handoff-pake", A) === 1);
    await settle();
    w.link.drop();
    await until(() => w.giver.view()?.step === "failed");
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "password" });
    expect(w.giver.view()?.refused).toBeUndefined();
    expect(notices).toEqual([`wrong-password:${w.giver.view()!.device}`]);
    expect(w.giverRecords.record.handoffAttempts?.[B]?.total).toBe(1);
  });

  it("a taker that waits out the minute after the second message: the same notice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    const w = world();
    const notices = noticed(w);
    noThird(w);
    await w.taker.pull("not the password");
    await until(() => w.link.count("handoff-pake", A) === 1);
    await settle();
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.idleMs + 1);
    await until(() => w.giver.view()?.step === "failed");
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "password" });
    expect(notices).toEqual([`wrong-password:${w.giver.view()!.device}`]);
    expect(w.giverRecords.record.handoffAttempts?.[B]?.total).toBe(1);
  });

  it("the fifteenth guess that stops after the second message leaves the device refused, and Let <device> try again is offered with it", async () => {
    const w = world();
    await w.giverRecords.amend({ handoffAttempts: { [B]: { recent: [], total: HANDOFF_ATTEMPTS.total - 1 } } });
    const notices = noticed(w);
    noThird(w);
    await w.taker.pull("not the password");
    await until(() => w.link.count("handoff-pake", A) === 1);
    await settle();
    w.link.drop();
    await until(() => w.giver.view()?.step === "failed");
    expect(w.giver.view()).toMatchObject({ failure: "password", refused: true });
    expect(notices).toHaveLength(1);
    expect(w.giverRecords.record.handoffAttempts?.[B]?.total).toBe(HANDOFF_ATTEMPTS.total);
  });

  it("a link that drops before the second message went out: the move stopped, no notice, and the try still counted", async () => {
    const w = world();
    const notices = noticed(w);
    w.link.meddle = (from, frame) => (from === B && frame.t === "handoff-pake" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.step === "authorizing");
    w.link.drop();
    await until(() => w.giver.view()?.step === "failed");
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "dropped" });
    expect(notices).toEqual([]);
    expect(w.giverRecords.record.handoffAttempts?.[B]?.total).toBe(1);
  });
});

describe("a giver that went back to active", () => {
  it("answers what a taker holds, for a handoff it no longer runs, with a cancel: the taker stops", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    // The giver found money after its stop and starts again as active: a fresh giver, no handoff noted.
    await w.giverRecords.move("active", { handoff: undefined });
    w.giver.stop();
    w.link.drop();
    w.giver = w.makeGiver("active");
    w.link.reconnect();
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("cancelled");
    expect(w.takerRecords.record.state).toBe("standby");
  });

  it("a list of what the taker holds cut off as a move stopped is not read as part of the next move's list", async () => {
    const w = world();
    const file = w.profile.add("f1", bytesOf(1_000));
    // The taker's own lists are held back: the giver waits in pass 1 for what it holds.
    w.link.meddle = (from, frame) => (from === B && frame.t === "handoff-have" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.pass === 1);
    // The first frame of a long list says the file is there; the move stops before the list's last frame.
    await w.giver.receive(B, { t: "handoff-have", d: [file.sha256], more: true });
    await w.giver.cancel();
    await until(() => w.taker.view()?.step === "failed");
    // The next move: this taker holds nothing, so the file goes in pass 1.
    w.link.meddle = undefined;
    const before = w.link.sent.length;
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    const manifests = w.link.sent.slice(before).filter((s) => s.frame.t === "handoff-manifest").map((s) => readHandoffManifest(s.frame)!);
    expect(manifests.flatMap((m) => m.parts.map((p) => p[0]))).toContain(`file/${file.sha256}`);
  });
});

describe("lists read across frames", () => {
  // More frames of 300 than a list of `HANDOFF_LIST_MAX_ENTRIES` takes.
  const FRAMES = Math.ceil(HANDOFF_LIST_MAX_ENTRIES / 300) + 2;
  const digests = Array.from({ length: 300 }, (_, i) => toBase64Url(sha256(new TextEncoder().encode(`listed ${i}`))));

  it("a list of what the taker holds that never ends: the giver stops it as damaged, still the active device", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(1_000));
    w.link.meddle = (from, frame) => (from === B && frame.t === "handoff-have" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.pass === 1);
    for (let i = 0; i < FRAMES && w.giver.view()?.failure === undefined; i++) await w.giver.receive(B, { t: "handoff-have", d: digests, more: true });
    expect(w.giver.view()?.failure).toBe("damaged");
    await until(() => w.taker.view()?.step === "failed");
    expect(w.giverRecords.record.state).toBe("active");
  });

  it("a manifest that never ends: the taker stops it as damaged", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(1_000));
    w.link.meddle = (from, frame) => (from === A && frame.t === "handoff-manifest" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.link.sent.some((s) => s.from === A && s.frame.t === "handoff-manifest"));
    const later = digests.map((digest): HandoffPart => [`file/${digest}`, 1, digest]);
    for (let i = 0; i < FRAMES && w.taker.view()?.step !== "failed"; i++) await w.taker.receive(A, { t: "handoff-manifest", pass: 1, parts: [], later, ids: {}, more: true });
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("damaged");
    expect(w.takerRecords.record.state).toBe("standby");
  });

  it("a manifest that lists one file id under two digests: the taker stops it as damaged before it writes either", async () => {
    const w = world();
    const one = w.profile.add("f1", bytesOf(1_000));
    const two = w.profile.add("f2", bytesOf(2_000));
    w.link.meddle = (from, frame) => (from === A && frame.t === "handoff-manifest" ? { ...frame, ids: { ...(frame.ids as object), [two.sha256]: [one.id] } } : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("damaged");
    expect(w.storage.begun).toHaveLength(0);
    expect(w.link.sent.find((s) => s.from === B && s.frame.t === "handoff-cancel")?.frame).toMatchObject({ why: "damaged" });
  });
});

describe("storage that refuses a write", () => {
  it("a full disk on the taker ends the handoff at once on both devices as no room, and nothing changed", async () => {
    const w = world();
    w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 4));
    const open = w.storage.open.bind(w.storage);
    w.storage.open = async (database) => {
      const staging = await open(database);
      let writes = 0;
      return { ...staging, append: async (id, offset, bytes) => { if (++writes > 2) throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); await staging.append(id, offset, bytes); } };
    };
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.failure === "room");
    await until(() => w.giver.view()?.failure === "cancelled");
    expect(w.link.sent.find((s) => s.from === B && s.frame.t === "handoff-cancel")?.frame).toMatchObject({ why: "room" });
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.quiesced).toHaveLength(0);
  });

  it("a copy that stopped (pieces lost, no confirmation) goes on: the taker says what it holds again, and the file arrives whole", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"], shouldAdvanceTime: true });
    const w = world();
    const file = w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 30));
    let pieces = 0;
    // Pieces 4 to 30 are lost on the way, once: the giver waits for confirmations that never come.
    w.link.meddle = (from, frame) => (frame.t === "handoff-data" && ++pieces > 3 && pieces <= 30 ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => pieces > 30 || w.link.count("handoff-data") >= 18);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.idleMs * 2);
    await until(() => w.quiesced.length === 1, 10_000);
    const staged = w.takerRecords.record.handoff!.staging!;
    expect(toBase64Url(sha256(w.storage.spaces.get(staged)!.files.get("big")!))).toBe(file.sha256);
    expect(w.link.count("handoff-have", B)).toBeGreaterThanOrEqual(2);
  });
});

describe("a copy that stops (WISP 06 § States and events)", () => {
  const FAKE = { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] as const, shouldAdvanceTime: true };

  it("nothing from the giver for 2 minutes, the link up: both fail as stalled, the giver stays active, and Try again goes on from the staged files", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    const files = Array.from({ length: 10 }, (_, i) => w.profile.add(`f${i}`, bytesOf(HANDOFF_PIECE_BYTES * 4 + i)));
    // After a few files nothing from the giver arrives any more (a link that is up on one side only); the taker's
    // frames still reach it.
    let pieces = 0, silent = false;
    w.link.meddle = (from, frame) => {
      if (from === A && frame.t === "handoff-data" && ++pieces > 12) silent = true;
      return from === A && silent ? null : frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => silent);
    expect(w.taker.view()?.step).toBe("copying");
    // The link's own traffic (an active device's turn hint every 30 s) is not the giver being there.
    for (let t = 0; t < HANDOFF_TIMINGS.stuckMs + HANDOFF_TIMINGS.stuckMs / 4; t += 30_000) {
      void w.taker.receive(A, { t: "device-turn" });
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await until(() => w.taker.view()?.step === "failed" && w.giver.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("stalled");
    // The taker told the giver, which says the same.
    expect(w.link.sent.find((s) => s.from === B && s.frame.t === "handoff-cancel")?.frame).toMatchObject({ why: "stalled" });
    expect(w.giver.view()!.failure).toBe("stalled");
    // The profile stays where it was: active on the giver, nothing quiesced; the taker on standby.
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.quiesced).toHaveLength(0);
    expect(w.takerRecords.record.state).toBe("standby");
    // Try again: the copy goes on from what the taker held, and finishes.
    w.link.meddle = undefined;
    vi.useRealTimers();
    const readsBefore = w.profile.reads;
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1, 10_000);
    const staged = w.takerRecords.record.handoff!.staging!;
    for (const file of files) expect(toBase64Url(sha256(w.storage.spaces.get(staged)!.files.get(file.id)!))).toBe(file.sha256);
    // The files staged before it stopped were not sent again.
    expect(w.profile.reads - readsBefore).toBeLessThan(50);
  });

  it("the link down for 2 minutes in pass 1: both fail as stalled on their own, and the giver is still the active device", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 40));
    let pieces = 0;
    w.link.meddle = (from, frame) => {
      if (frame.t === "handoff-data" && ++pieces === 6) queueMicrotask(() => w.link.drop());
      return frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => !w.link.live);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs + HANDOFF_TIMINGS.stuckMs / 4);
    await until(() => w.taker.view()?.step === "failed" && w.giver.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("stalled");
    expect(w.giver.view()!.failure).toBe("stalled");
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.takerRecords.record.state).toBe("standby");
  });

  it("the device clock set back an hour while the link is up and no piece is confirmed: the giver still pauses after about a minute, not an hour later", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 40));
    // After a few confirmations the taker's word no longer arrives (its "what I hold" too, which would start a new run);
    // the link stays up.
    let acks = 0, silent = false;
    w.link.meddle = (from, frame) => {
      if (from === B && frame.t === "handoff-ack" && ++acks > 3) silent = true;
      return from === B && silent && (frame.t === "handoff-ack" || frame.t === "handoff-have") ? null : frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => silent);
    await settle();
    expect(w.giver.view()?.step).toBe("copying");
    // An NTP step, or a clock that ran ahead set right by hand: the device clock goes back an hour.
    vi.setSystemTime(Date.now() - 60 * 60_000);
    // The wait counts on the monotonic clock from the last confirmation (one check every `stallMs / 4`).
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stallMs + HANDOFF_TIMINGS.stallMs / 2 + 5_000);
    await settle();
    expect(w.link.live).toBe(true);
    expect(w.giver.view()?.step).toBe("paused");
  });

  it("the device clock set back an hour while the link is up and no piece arrives: the taker still says what it holds again after about a minute", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 40));
    // After a few pieces none arrives any more; the link stays up.
    let pieces = 0;
    w.link.meddle = (from, frame) => (from === A && frame.t === "handoff-data" && ++pieces > 3 ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => pieces > 3);
    await settle();
    const haves = w.link.count("handoff-have", B);
    vi.setSystemTime(Date.now() - 60 * 60_000);
    // The wait counts on the monotonic clock from the last piece (one check every `idleMs / 2`), and ends before `stuckMs`.
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.idleMs + HANDOFF_TIMINGS.idleMs / 2 + 10_000);
    await settle();
    expect(w.link.live).toBe(true);
    expect(w.taker.view()?.step).toBe("copying");
    expect(w.link.count("handoff-have", B)).toBeGreaterThan(haves);
  });

  it("the device clock set forward an hour while the link is up and pieces stop being confirmed: the giver does not pause at the next check", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 40));
    let acks = 0, silent = false;
    w.link.meddle = (from, frame) => {
      if (from === B && frame.t === "handoff-ack" && ++acks > 3) silent = true;
      return from === B && silent && (frame.t === "handoff-ack" || frame.t === "handoff-have") ? null : frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => silent);
    await settle();
    expect(w.giver.view()?.step).toBe("copying");
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stallMs / 4 + 1_000);
    await settle();
    expect(w.giver.view()?.step).toBe("copying");
  });

  /** A bundle as the app makes it: its head says when it was made, so no two are the same bytes. */
  const freshBundles = (w: World): { made: number } => {
    const count = { made: 0 };
    w.profile.bundle = async () => { count.made += 1; const bytes = bytesOf(HANDOFF_PIECE_BYTES * 40); bytes[0] = count.made; return bytes; };
    return count;
  };

  it("a link that blinks in pass 2: the same bundle goes on from the bytes the taker holds", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    const bundles = freshBundles(w);
    let pieces = 0, blinked = false;
    w.link.meddle = (_from, frame) => {
      if (frame.t === "handoff-data" && frame.p === "db/peer" && ++pieces === 21 && !blinked) { blinked = true; queueMicrotask(() => w.link.drop()); }
      return frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => !w.link.live);
    await settle();
    w.link.reconnect();
    await until(() => w.reloads === 1);
    expect(bundles.made).toBe(1);
    // The window's 16 pieces may have been lost with the link, and no more than those go twice.
    expect(pieces).toBeLessThanOrEqual(40 + 16);
    expect(w.giverRecords.record.state).toBe("standby");
  });

  it("a giver that made another bundle after the blink (it reloaded, or an app that makes one each time): the taker starts that one from its first byte, and the move ends", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    const bundles = freshBundles(w);
    let pieces = 0, blinked = false;
    w.link.meddle = (_from, frame) => {
      if (frame.t === "handoff-data" && frame.p === "db/peer" && ++pieces === 21 && !blinked) { blinked = true; queueMicrotask(() => w.link.drop()); }
      return frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => !w.link.live);
    await settle();
    w.giver.stop();
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    w.link.reconnect();
    await until(() => w.reloads === 1);
    expect(bundles.made).toBeGreaterThan(1);
    expect(w.giverRecords.record.state).toBe("standby");
    expect(w.takerRecords.record.handoff!.h).toBe(w.giverRecords.record.handoff!.release!.h);
  });

  it("a giver that hears from the taker keeps going: only silence counts, not a slow copy", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 30));
    let pieces = 0;
    // Pieces 4 to 30 lost once: the giver pauses, the taker says what it holds after a minute, the copy goes on.
    w.link.meddle = (from, frame) => (frame.t === "handoff-data" && ++pieces > 3 && pieces <= 30 ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => pieces > 30 || w.link.count("handoff-data") >= 18);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.idleMs * 2);
    await until(() => w.quiesced.length === 1, 10_000);
    expect(w.taker.view()?.failure).toBeUndefined();
  });

  it("pass 2 with the link gone: the giver is active again by its own wait, and says why after its reload", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES * 3));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    w.giver.stop();
    w.link.drop();
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    // The link never comes back.
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs + HANDOFF_TIMINGS.stuckMs / 4);
    await until(() => w.activeAgain === 1 && w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("stalled");
    expect(w.giverRecords.record.state).toBe("active");
    w.giver.stop();
    w.giver = w.makeGiver("active");
    await w.giver.resume();
    // Its own wait for the taker and the wait for a copy that stopped end together: either says why.
    expect(w.giver.view()).toMatchObject({ step: "failed", key: B });
    expect(["dropped", "stalled"]).toContain(w.giver.view()!.failure);
    expect(w.giverRecords.record.handoff).toBeUndefined();
  });

  it("pass 2 stops: the giver is the active device again and says so after its reload; the taker says so too", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES * 3));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    // After the reload into the gate, nothing from the giver reaches the taker.
    w.link.meddle = (from, frame) => (from === A ? null : frame);
    await reloadGiver(w);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs + HANDOFF_TIMINGS.stuckMs / 4);
    await until(() => w.activeAgain === 1 && w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("stalled");
    // Never neither: the giver never signed a release, and is active.
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.takerRecords.record.state).toBe("standby");
    // Started again as the active device, its screen says the move stopped, once.
    w.giver.stop();
    w.giver = w.makeGiver("active");
    await w.giver.resume();
    expect(w.giver.view()).toMatchObject({ role: "giver", step: "failed", failure: "stalled", key: B, device: "Phone" });
    expect(w.giverRecords.record.handoff).toBeUndefined();
  });

  it("pass 2 cannot read the frozen profile: the giver cancels, goes back to active at once, and says failed after reload", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    expect(w.giverRecords.record.state).toBe("releasing");
    w.profile.bundle = async () => { throw new Error("The database could not be read"); };
    await reloadGiver(w);
    await until(() => w.activeAgain === 1 && w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("failed");
    expect(w.link.sent.find((s) => s.from === A && s.frame.t === "handoff-cancel")?.frame).toMatchObject({ why: "failed" });
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.takerRecords.record.state).toBe("standby");

    w.giver.stop();
    w.giver = w.makeGiver("active");
    await w.giver.resume();
    expect(w.giver.view()).toMatchObject({ role: "giver", step: "failed", failure: "failed", key: B, device: "Phone" });
    expect(w.giverRecords.record.handoff).toBeUndefined();
  });

  it("pass 1 cannot read a file: the giver tells the taker at once instead of leaving it to time out", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(1_000));
    w.profile.read = async () => { throw new Error("The file could not be read"); };
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.step === "failed" && w.taker.view()?.step === "failed");
    expect(w.giver.view()!.failure).toBe("failed");
    expect(w.taker.view()!.failure).toBe("failed");
    expect(w.link.sent.find((s) => s.from === A && s.frame.t === "handoff-cancel")?.frame).toMatchObject({ why: "failed" });
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.quiesced).toHaveLength(0);
  });
});

describe("a staging namespace that is not installed (WISP 06 § Installing the staged state)", () => {
  const FAKE = { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] as const, shouldAdvanceTime: true };

  /** A pull that has staged some of the files, and goes on no further. */
  async function partlyStaged(w: World): Promise<string> {
    for (let i = 0; i < 4; i++) w.profile.add(`f${i}`, bytesOf(HANDOFF_PIECE_BYTES * 2 + i));
    let pieces = 0;
    w.link.meddle = (from, frame) => (from === A && frame.t === "handoff-data" && ++pieces > 4 ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => [...w.storage.spaces.values()].some((space) => space.held.size > 0));
    return w.takerRecords.record.handoff!.staging!;
  }

  it("Cancel during the copy: the whole staging goes, files and all, and the record names none", async () => {
    const w = world();
    const staged = await partlyStaged(w);
    await w.taker.cancel();
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.storage.dropped).toEqual([staged]);
    expect(w.storage.spaces.has(staged)).toBe(false);
    expect(w.takerRecords.record.handoff?.staging).toBeUndefined();
    expect(w.takerRecords.record.state).toBe("standby");
    // Try again starts a new staging and moves the profile.
    w.link.meddle = undefined;
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    expect(w.takerRecords.record.handoff!.staging).not.toBe(staged);
  });

  it("Cancel, and the staging's files could not all be removed: the record still names it, and the next start drops it", async () => {
    const w = world();
    const staged = await partlyStaged(w);
    const drop = w.storage.drop.bind(w.storage);
    w.storage.drop = async () => { throw new Error("The file is locked"); };
    await w.taker.cancel();
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.takerRecords.record.handoff).toMatchObject({ step: "stopped", staging: staged });
    w.storage.drop = drop;
    await w.takerRecords.amend({ handoff: { ...w.takerRecords.record.handoff!, at: Date.now() - HANDOFF_TIMINGS.stagingMs - 1 } });
    await reloadTaker(w);
    expect(w.storage.dropped).toEqual([staged]);
    expect(w.takerRecords.record.handoff?.staging).toBeUndefined();
  });

  it("the giver's Cancel during the copy: the taker drops the whole staging too", async () => {
    const w = world();
    const staged = await partlyStaged(w);
    await w.giver.cancel();
    await until(() => w.taker.view()?.step === "failed");
    expect(w.storage.dropped).toEqual([staged]);
    expect(w.takerRecords.record.handoff?.staging).toBeUndefined();
  });

  it("a copy that stalled keeps its staged files for Try again", async () => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    const staged = await partlyStaged(w);
    // Nothing from the giver reaches the taker any more.
    w.link.meddle = (from, frame) => (from === A ? null : frame);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs + HANDOFF_TIMINGS.stuckMs / 4);
    await until(() => w.taker.view()?.failure === "stalled");
    expect(w.storage.dropped).toEqual([]);
    expect(w.storage.spaces.get(staged)!.held.size).toBeGreaterThan(0);
    expect(w.takerRecords.record.handoff).toMatchObject({ step: "stopped", staging: staged });
  });

  it("a forced takeover during the copy, or after it stalled: the pull ends and the whole staging goes before it writes", async () => {
    const w = world();
    const staged = await partlyStaged(w);
    await w.taker.abandon();
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.storage.dropped).toEqual([staged]);
    expect(w.storage.spaces.has(staged)).toBe(false);
    expect(w.takerRecords.record.handoff?.staging).toBeUndefined();

    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const v = world();
    const kept = await partlyStaged(v);
    v.link.meddle = (from, frame) => (from === A ? null : frame);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs + HANDOFF_TIMINGS.stuckMs / 4);
    await until(() => v.taker.view()?.failure === "stalled");
    await v.taker.abandon();
    expect(v.storage.dropped).toEqual([kept]);
    expect(v.takerRecords.record.handoff?.staging).toBeUndefined();
  });

  it("a stopped staging kept past 24 hours goes at the next start; a younger one stays", async () => {
    const w = world();
    const note = { role: "taking" as const, step: "stopped", id: "x".repeat(22), peer: A, from: N, old: "ghostly" };
    await w.storage.open("ghostly_stage8");
    await w.takerRecords.amend({ handoff: { ...note, staging: "ghostly_stage8", at: Date.now() - HANDOFF_TIMINGS.stagingMs + 60_000 } });
    await reloadTaker(w);
    expect(w.storage.dropped).toEqual([]);
    expect(w.takerRecords.record.handoff?.staging).toBe("ghostly_stage8");

    await w.takerRecords.amend({ handoff: { ...note, staging: "ghostly_stage8", at: Date.now() - HANDOFF_TIMINGS.stagingMs - 1 } });
    await reloadTaker(w);
    expect(w.storage.dropped).toEqual(["ghostly_stage8"]);
    expect(w.takerRecords.record.handoff?.staging).toBeUndefined();
    expect(w.taker.view()).toBeNull();
  });

  it("a note that stopped mid-copy and is over 24 hours old: given up at start, its staging with it", async () => {
    const w = world();
    await w.storage.open("ghostly_stage8");
    await w.takerRecords.amend({ handoff: { role: "taking", step: "receiving", id: "x".repeat(22), peer: A, from: N, old: "ghostly", staging: "ghostly_stage8", secret: toBase64Url(randomBytes(32)), at: Date.now() - HANDOFF_TIMINGS.giveUpMs - 1 } });
    await reloadTaker(w);
    expect(w.storage.dropped).toEqual(["ghostly_stage8"]);
    expect(w.takerRecords.record.handoff?.staging).toBeUndefined();
  });
});

describe("a push", () => {
  it("offers, and the taker's Use here moves the profile with no password", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(10_000));
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    expect(w.taker.view()).toMatchObject({ step: "offer", offer: 10_000, device: "Desktop" });
    await w.taker.accept();
    await until(() => w.quiesced.length === 1);
    expect(w.link.count("handoff-pake")).toBe(0);
    await reloadGiver(w);
    await until(() => w.reloads === 1);
    expect(w.giverRecords.record.state).toBe("standby");
  });

  it("Not now: the offer goes, and nothing moved", async () => {
    const w = world();
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    await w.taker.cancel();
    await until(() => w.giver.view()?.failure === "cancelled");
    expect(w.giverRecords.record.state).toBe("active");
    // The standby chose not to move: nothing failed there, so no "Stopped" and no "Try again" (a pull) on its screen.
    expect(w.taker.view()).toBeNull();
  });

  it("a request with the offer's id from another device is no answer to the offer", async () => {
    const w = world();
    await w.giver.push(B);
    const offer = w.link.sent.find((s) => s.frame.t === "handoff-offer")!.frame;
    const sentToC: DeviceFrame[] = [];
    const giverPorts = (w.giver as unknown as { ports: GiverPorts }).ports;
    giverPorts.links = { ...giverPorts.links, live: () => true, send: (key, frame) => { if (key === C) sentToC.push(frame); }, transcript: () => w.link.transcript };
    await w.giver.receive(C, { t: "handoff-hello", v: 1, e: toBase64Url(randomBytes(32)), app: "1.1.0", db: 12, pins: {}, kind: "web", room: -1, metered: false });
    await w.giver.receive(C, { t: "handoff-request", turn: N, id: offer.id });
    expect(sentToC.find((frame) => frame.t === "handoff-busy")).toBeTruthy();
    expect(w.link.count("handoff-manifest")).toBe(0);
  });
});

describe("Try again on the active device after a move that stopped", () => {
  const FAKE = { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] as const, shouldAdvanceTime: true };

  it.each(["dropped", "silent"] as const)("a link cut during the copy (%s) until both say it stopped: Try again on the active device, Use here on the other, and the profile moves", { timeout: 30_000 }, async (how) => {
    vi.useFakeTimers({ ...FAKE, toFake: [...FAKE.toFake] });
    const w = world();
    const files = Array.from({ length: 6 }, (_, i) => w.profile.add(`f${i}`, bytesOf(HANDOFF_PIECE_BYTES * 4 + i)));
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    let pieces = 0, cut = false;
    w.link.meddle = (_from, frame) => {
      if (frame.t === "handoff-data" && ++pieces === 6) { cut = true; if (how === "dropped") queueMicrotask(() => w.link.drop()); }
      return how === "silent" && cut ? null : frame;
    };
    await w.taker.accept();
    await until(() => cut);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs + HANDOFF_TIMINGS.stuckMs / 2);
    await until(() => w.taker.view()?.failure === "stalled" && w.giver.view()?.failure === "stalled");
    // The link is back; the person presses Try again on the active device, then Use here on the other.
    w.link.meddle = undefined;
    if (how === "dropped") w.link.reconnect();
    await settle();
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    await w.taker.accept();
    await until(() => w.quiesced.length === 1, 10_000);
    vi.useRealTimers();
    await reloadGiver(w);
    await until(() => w.reloads === 1, 10_000);
    const staged = w.takerRecords.record.handoff!.staging!;
    for (const file of files) expect(toBase64Url(sha256(w.storage.spaces.get(staged)!.files.get(file.id)!))).toBe(file.sha256);
  });

  it("reaches a taker that has not seen the earlier move end: the offer takes its place, and the profile moves", async () => {
    const w = world();
    const file = w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 8));
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    // The copy runs, then nothing gets through any more (a link that is up and carries nothing).
    let pieces = 0, silent = false;
    w.link.meddle = (_from, frame) => {
      if (frame.t === "handoff-data" && ++pieces > 3) silent = true;
      return silent ? null : frame;
    };
    await w.taker.accept();
    await until(() => silent);
    // The giver sees the move stop first (its own 2 minutes end before the taker's): back to active, Try again shown.
    // Its cancel is lost; the taker still thinks it is copying.
    await w.giver.cancel();
    expect(w.giver.view()?.step).toBe("failed");
    expect(w.taker.view()?.step).toBe("copying");
    // The link carries frames again, and the person presses Try again on the active device: the offer reaches the
    // taker, which gives the earlier attempt up (its staged files stay) and asks "Move this profile here?".
    w.link.meddle = undefined;
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    expect(w.takerRecords.record.handoff?.step).toBe("stopped");
    await w.taker.accept();
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.reloads === 1);
    expect(w.giverRecords.record.state).toBe("standby");
    const staged = w.takerRecords.record.handoff!.staging!;
    expect(toBase64Url(sha256(w.storage.spaces.get(staged)!.files.get(file.id)!))).toBe(file.sha256);
  });

  it("Use here on an offer whose request is lost as the link's session is replaced: the offer again, the request again, and the profile moves", async () => {
    // The Linux bot, 2026-10-04: after Use here the other device dialled in again, the request went out on the session
    // that was replaced and was lost; the active device kept "Connecting", the taker waited for the copy, then stalled.
    const w = world();
    const file = w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES * 3));
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    w.link.meddle = (from, frame) => (from === B && frame.t === "handoff-request" ? null : frame);
    await w.taker.accept();
    await until(() => w.link.count("handoff-have", B) > 0);
    expect(w.giver.view()?.step).toBe("connecting");
    // A new session in place of that one (the device links say so: `handoffNotices`).
    w.link.meddle = undefined;
    w.link.drop();
    w.link.reconnect();
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.reloads === 1);
    const staged = w.takerRecords.record.handoff!.staging!;
    expect(toBase64Url(sha256(w.storage.spaces.get(staged)!.files.get(file.id)!))).toBe(file.sha256);
  });

  it("a push that takes longer than a minute is not ended as dropped by the wait of a password proof it never had", { timeout: 30_000 }, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    const w = world();
    w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES * 40));
    // A slow copy: acknowledgements take their time, and the taker keeps hearing from the giver.
    let slow = true;
    w.link.meddle = (_from, frame) => (slow && frame.t === "handoff-ack" ? null : frame);
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    await w.taker.accept();
    await until(() => w.link.count("handoff-data") > 0);
    for (let t = 0; t < HANDOFF_TIMINGS.idleMs + 10_000; t += 10_000) await vi.advanceTimersByTimeAsync(10_000);
    expect(w.taker.view()?.failure).toBeUndefined();
    slow = false;
  });

  it("an offer lost as the link dropped goes again on the new session", async () => {
    const w = world();
    w.link.meddle = (_from, frame) => (frame.t === "handoff-offer" ? null : frame);
    await w.giver.push(B);
    await settle();
    expect(w.taker.view()).toBeNull();
    w.link.meddle = undefined;
    w.link.drop();
    w.link.reconnect();
    await until(() => w.taker.view()?.step === "offer");
    expect(w.link.count("handoff-offer", A)).toBe(2);
  });

  it("a taker still in an earlier attempt that says hello gets the offer again", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES * 2));
    await w.giver.push(B);
    await until(() => w.taker.view()?.step === "offer");
    // The giver's cancel and its next offer are both lost; the taker goes on with the earlier attempt.
    w.link.meddle = (from, frame) => (from === A && (frame.t === "handoff-cancel" || frame.t === "handoff-offer" || frame.t === "handoff-data") ? null : frame);
    await w.taker.accept();
    await until(() => w.link.count("handoff-manifest") > 0);
    await w.giver.cancel();
    await w.giver.push(B);
    await settle();
    expect(w.taker.view()?.step).not.toBe("offer");
    // A new session: the taker says hello with the earlier attempt's id, and the giver answers with the offer.
    w.link.meddle = undefined;
    w.link.drop();
    w.link.reconnect();
    await until(() => w.taker.view()?.step === "offer");
  });

  it("a standby that released and never heard `handoff-done` takes an offer from the device it released to as that done", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    w.link.meddle = (_from, frame) => (frame.t === "handoff-done" ? null : frame);
    await fullPull(w);
    await settle();
    expect(w.giver.view()?.step).toBe("switching");
    expect(w.giverRecords.record.handoff?.release).toBeTruthy();
    await w.giver.receive(B, { t: "handoff-offer", turn: N + 1, id: "y".repeat(22), bytes: 0 });
    expect(w.giver.view()).toBeNull();
    expect(w.giverRecords.record.handoff).toBeUndefined();
  });

  it("a standby that released and never heard `handoff-done` learns from a turn read that names the taker's record", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    w.link.meddle = (_from, frame) => (frame.t === "handoff-done" ? null : frame);
    await fullPull(w);
    await settle();
    expect(w.giver.view()?.step).toBe("switching");
    // Not past the turn the handoff started at: nothing changes.
    await w.giver.turnTaken(N);
    expect(w.giver.view()?.step).toBe("switching");
    await w.giver.turnTaken(N + 1);
    expect(w.giver.view()).toBeNull();
    expect(w.giverRecords.record.handoff).toBeUndefined();
  });

  it("a standby that released ends the release when a turn read names another device's record at the release's turn (a forced takeover won)", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    w.link.meddle = (_from, frame) => (frame.t === "handoff-done" ? null : frame);
    await fullPull(w);
    await settle();
    expect(w.giver.view()?.step).toBe("switching");
    await w.giver.turnTaken(N + 1);
    expect(w.giver.view()).toBeNull();
    expect(w.giverRecords.record.handoff).toBeUndefined();
    // After a restart it is a plain standby too.
    await w.giver.resume();
    expect(w.giver.view()).toBeNull();
  });
});

describe("refusals before a byte is copied", () => {
  it.each(["wallet", "payment", "loading"] as const)("the giver is busy (%s): the taker is told only that it is busy, and no try is used", async (why) => {
    const w = world();
    w.busy.why = why;
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("busy");
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-busy").map((s) => s.frame.why)).toEqual(["handoff"]);
    // The taker sends the first message with its request; the giver answers none.
    expect(w.link.count("handoff-pake", A)).toBe(0);
    expect(w.giverRecords.record.handoffAttempts).toBeUndefined();
  });

  it("a call on the giver: the taker is told a call is on there (WISP 06 handoff-busy \"call\"), the giver says it on its own screen, and no try is used", async () => {
    const w = world();
    w.busy.why = "call";
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-busy").map((s) => s.frame.why)).toEqual(["call"]);
    expect(w.taker.view()!.failure).toBe("call-there");
    expect(w.giver.view()).toMatchObject({ role: "giver", step: "failed", failure: "call" });
    expect(w.link.count("handoff-pake", A)).toBe(0);
    expect(w.giverRecords.record.handoffAttempts).toBeUndefined();
  });

  it("a call that came after the giver's last check, while the engine got ready to freeze: nothing is frozen, and the taker is told a call is on there", async () => {
    const w = world();
    w.quiesceRefusal = { why: "call" };
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-busy").map((s) => s.frame.why)).toEqual(["call"]);
    expect(w.taker.view()!.failure).toBe("call-there");
    expect(w.giver.view()).toMatchObject({ role: "giver", step: "failed", failure: "call" });
    expect(w.quiesced).toEqual([]);
    expect(w.giverRecords.record.state).toBe("active");
  });

  it("a push from the active device that its wallets keep here is refused on the device itself, with the reason and the wallet", async () => {
    const w = world();
    w.busy.why = "wallet";
    await expect(w.giver.push(B)).rejects.toThrow(/^handoff-wallet:/);
    w.busy.why = "loading";
    await expect(w.giver.push(B)).rejects.toThrow(/^handoff-loading:/);
    w.busy.why = { why: "mainnet", wallet: "cashu" };
    await expect(w.giver.push(B)).rejects.toThrow(/^handoff-mainnet:cashu:/);
    w.busy.why = { why: "expiry", wallet: "bark", expiresAt: 1_800_000_000_000 };
    await expect(w.giver.push(B)).rejects.toThrow(/^handoff-expiry:bark:/);
    expect(w.link.count("handoff-offer")).toBe(0);
    // Each check named the device it would give the profile to.
    expect(w.asked.every((taker) => taker?.key === B)).toBe(true);
  });

  it("a pull its wallets keep here: the taker is told only that the giver is busy; the giver's own screen says why", async () => {
    const w = world();
    w.busy.why = { why: "expiry", wallet: "bark", expiresAt: 1_800_000_000_000 };
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()).toMatchObject({ failure: "busy" });
    expect(w.taker.view()!.wallet).toBeUndefined();
    expect(w.giver.view()).toMatchObject({ role: "giver", key: B, step: "failed", failure: "expiry", wallet: "bark", expiresAt: 1_800_000_000_000 });
    // The check knew the taker from its hello: its key, its kind and its wallet SDK pins.
    expect(w.asked.at(-1)).toEqual({ key: B, kind: "web", pins: { ark: "0.4.76" } });
  });

  it("a device being added or a move of the set on the giver: the pull is told it is busy, Move to is refused, and nothing is frozen", async () => {
    const w = world();
    w.setChanging = true;
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("busy");
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-busy").map((s) => s.frame.why)).toEqual(["handoff"]);
    expect(w.link.count("handoff-pake", A)).toBe(0);
    expect(w.giverRecords.record.handoffAttempts).toBeUndefined();
    expect(w.quiesced).toEqual([]);
    expect(w.giverRecords.record.state).toBe("active");
    await expect(w.giver.push(B)).rejects.toThrow("handoff-busy: Another move is in progress.");
    expect(w.link.count("handoff-offer")).toBe(0);
    // Once the set stops changing, the profile moves.
    w.setChanging = false;
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
  });

  it("a taker with an older database: Update Ghostly on this device first", async () => {
    const w = world();
    w.takerSelf = { db: 11 };
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("older");
    expect(w.link.count("handoff-request")).toBe(0);
  });

  it("a newer taker moves, and the giver notes that it must update before it takes the profile back", async () => {
    const w = world();
    w.takerSelf = { db: 13 };
    w.profile.add("f1", bytesOf(100));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    expect(w.quiesced[0].handoff).toMatchObject({ newer: true });
  });

  it("no room for what is to come: refused, and nothing is written past the check", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(50_000));
    w.storage.room = 10_000;
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()!.failure).toBe("room");
    // Pieces already on their way are not written.
    for (const space of w.storage.spaces.values()) expect([...space.files.values()].every((bytes) => bytes.length === 0)).toBe(true);
  });

  it("no room for the copies of a file that is in several chats: it is sent once and written once per chat, so refused", async () => {
    const w = world();
    const video = bytesOf(50_000);
    for (const chat of ["a", "b", "c", "d", "e"]) w.profile.add(`chat-${chat}-video`, video);
    // Room for what is sent (one copy and the rest), not for the five copies this device writes.
    w.storage.room = 100_000;
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed" || w.quiesced.length === 1);
    expect(w.taker.view()!.failure).toBe("room");
    expect(w.quiesced).toHaveLength(0);
    for (const space of w.storage.spaces.values()) expect([...space.files.values()].every((bytes) => bytes.length === 0)).toBe(true);
  });

  it("no room for the files the frozen copy holds: they are copied in, not sent, and still take room, so refused", async () => {
    const w = world();
    const kept = w.profile.add("old-file", bytesOf(80_000));
    w.profile.add("new-file", bytesOf(2_000));
    w.storage.frozen.set("frozen-id", w.profile.files_.get("old-file")!);
    await w.takerRecords.amend({ heldFiles: [{ sha256: kept.sha256, size: kept.size, id: "frozen-id" }] });
    w.storage.room = 20_000;
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed" || w.quiesced.length === 1);
    expect(w.taker.view()!.failure).toBe("room");
    expect(w.quiesced).toHaveLength(0);
    for (const space of w.storage.spaces.values()) expect(space.files.size).toBe(0);
  });

  it("room for every copy: the move goes on, and its progress counts the bytes sent", async () => {
    const w = world();
    const video = bytesOf(50_000);
    for (const chat of ["a", "b", "c"]) w.profile.add(`chat-${chat}-video`, video);
    w.storage.room = 160_000;
    const totals: number[] = [];
    const open = w.storage.open.bind(w.storage);
    w.storage.open = async (database) => {
      const staging = await open(database);
      return { ...staging, append: async (id, offset, bytes) => { totals.push(w.taker.view()!.total); await staging.append(id, offset, bytes); } };
    };
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1 || !!w.taker.view()?.failure);
    expect(w.taker.view()?.failure).toBeUndefined();
    expect(totals.length).toBeGreaterThan(0);
    expect(totals.every((total) => total === 50_000)).toBe(true);
  });

  it("the giver does not answer within 30 seconds: Can't reach", async () => {
    vi.useFakeTimers();
    const w = world();
    w.link.live = false;
    await w.taker.pull(PASSWORD);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.connectMs + 1);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "unreachable" });
  });

  it("a giver whose link is down (a phone that suspended the app) is woken by a push, and waited for long enough to open Ghostly", async () => {
    vi.useFakeTimers();
    const w = world();
    w.link.live = false;
    const woken: string[] = [];
    const links = w.link.end(B, A);
    w.taker.stop();
    w.taker = new HandoffTaker({ ...(w.taker as unknown as { ports: TakerPorts }).ports, links: { ...links, wake: async (key) => { woken.push(key); return "sent"; } } });
    w.link.attach(B, w.taker);
    await w.taker.pull(PASSWORD);
    await vi.advanceTimersByTimeAsync(10);
    expect(woken).toEqual([A]);
    expect(w.taker.view()).toMatchObject({ step: "connecting", woken: true });
    // Past the usual 30 seconds it still waits: the person has to see the notice and open the app.
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.connectMs + 1);
    expect(w.taker.view()).toMatchObject({ step: "connecting", woken: true });
    await vi.advanceTimersByTimeAsync(WOKEN_CONNECT_MS);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "unreachable", woken: true });
  });

  it("nothing to wake the giver with: the usual 30 seconds, and no word of a push", async () => {
    vi.useFakeTimers();
    const w = world();
    w.link.live = false;
    w.taker.stop();
    w.taker = new HandoffTaker({ ...(w.taker as unknown as { ports: TakerPorts }).ports, links: { ...w.link.end(B, A), wake: async () => "none" } });
    w.link.attach(B, w.taker);
    await w.taker.pull(PASSWORD);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.connectMs + 1);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "unreachable" });
    expect(w.taker.view()!.woken).toBeUndefined();
  });

  it("Move to a device whose link is down wakes it and says to open Ghostly there; with nothing to wake it with, Can't reach", async () => {
    const w = world();
    w.link.live = false;
    const woken: string[] = [];
    let answer: "sent" | "none" = "sent";
    w.giver.stop();
    w.giver = new HandoffGiver({ ...(w.giver as unknown as { ports: GiverPorts }).ports, links: { ...w.link.end(A, B), wake: async (key) => { woken.push(key); return answer; } } });
    await expect(w.giver.push(B)).rejects.toThrow(/^handoff-woken:/);
    expect(woken).toEqual([B]);
    answer = "none";
    await expect(w.giver.push(B)).rejects.toThrow(/^handoff-unreachable:/);
  });
});

describe("pass 1 and its resumption", () => {
  it("a link that drops mid-file resumes from the confirmed bytes, and the file arrives whole", async () => {
    const w = world();
    const file = w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 40 + 7));
    let dataFrames = 0;
    w.link.meddle = (from, frame) => {
      if (frame.t === "handoff-data" && ++dataFrames === 12) queueMicrotask(() => { w.link.drop(); queueMicrotask(() => w.link.reconnect()); });
      return frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1, 10_000);
    const staged = w.takerRecords.record.handoff!.staging!;
    expect(toBase64Url(sha256(w.storage.spaces.get(staged)!.files.get("big")!))).toBe(file.sha256);
    // It resumed rather than starting over: fewer reads than twice the file.
    expect(w.profile.reads).toBeLessThan(80);
    // The second session said what it held in part.
    const haves = w.link.sent.filter((s) => s.frame.t === "handoff-have" && s.from === B);
    expect(haves.some((s) => Object.keys((s.frame as { p?: object }).p ?? {}).length > 0)).toBe(true);
  });

  it("a piece that is not the part (it opens, its digest fails) is asked for again once, then the handoff fails as damaged", { timeout: 30_000 }, async () => {
    const w = world();
    w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES + 10));
    // The giver's own bytes change under it: every copy fails its digest.
    const original = w.profile.read.bind(w.profile);
    w.profile.read = async (id, offset, length) => { const bytes = (await original(id, offset, length)).slice(); bytes[0] ^= 0xff; return bytes; };
    await w.taker.pull(PASSWORD);
    await until(() => w.taker.view()?.step === "failed", 10_000);
    expect(w.taker.view()!.failure).toBe("damaged");
    expect(w.link.count("handoff-have", B)).toBeGreaterThanOrEqual(2);
    expect(w.giverRecords.record.state).toBe("active");
  });

  it("files the frozen copy holds are copied here, not sent; their digest is what the taker says it has", async () => {
    const w = world();
    const kept = w.profile.add("old-file", bytesOf(20_000));
    const fresh = w.profile.add("new-file", bytesOf(2_000));
    w.storage.frozen.set("frozen-id", w.profile.files_.get("old-file")!);
    await w.takerRecords.amend({ heldFiles: [{ sha256: kept.sha256, size: kept.size, id: "frozen-id" }] });
    await fullPull(w);
    const parts = w.link.sent.filter((s) => s.frame.t === "handoff-manifest").flatMap((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(parts).toContain(`file/${fresh.sha256}`);
    expect(parts).not.toContain(`file/${kept.sha256}`);
    const space = w.storage.spaces.get(w.takerRecords.record.handoff?.staging ?? w.storage.pointer)!;
    expect(toBase64Url(sha256(space.files.get("old-file")!))).toBe(kept.sha256);
  });

  it("a file this device deleted after it ran the profile again is sent, not claimed from the list of its last release", async () => {
    const w = world();
    const gone = w.profile.add("x", bytesOf(5_000));
    // 1. This device gave the profile away: its frozen copy held the file, listed at its release.
    await w.takerRecords.amend({ heldFiles: [{ sha256: gone.sha256, size: gone.size, id: "deleted-since" }], copy: "frozen" });
    // 2. The profile came back to it: it runs it again.
    await w.takerRecords.move("taking", { handoff: { role: "taking", step: "install", id: "back", peer: A, from: N, at: Date.now() } });
    await w.takerRecords.move("active", { handoff: undefined });
    expect(w.takerRecords.record.heldFiles).toBeUndefined();
    // 3. It deleted the file (nothing of it in its own copy), 4. was replaced by the other device...
    await w.takerRecords.move("superseded", { copy: "frozen" });
    // 5. ...and Use here.
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1 || !!w.taker.view()?.failure);
    await reloadGiver(w);
    await until(() => w.reloads === 1 || !!w.taker.view()?.failure || !!w.giver.view()?.failure);
    expect([w.taker.view()?.failure, w.giver.view()?.failure, w.giverRecords.record.state]).toEqual([undefined, undefined, "standby"]);
    const parts = w.link.sent.filter((s) => s.frame.t === "handoff-manifest").flatMap((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(parts).toContain(`file/${gone.sha256}`);
    // Not said to be here before it came.
    const first = w.link.sent.find((s) => s.from === B && s.frame.t === "handoff-have")!;
    expect(readHandoffHave(first.frame)!.d).not.toContain(gone.sha256);
  });

  it("a held file the frozen copy no longer has is asked for, not counted as here", async () => {
    const w = world();
    const gone = w.profile.add("x", bytesOf(5_000));
    await w.takerRecords.amend({ heldFiles: [{ sha256: gone.sha256, size: gone.size, id: "deleted-since" }] });
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1 || !!w.taker.view()?.failure);
    await reloadGiver(w);
    await until(() => w.reloads === 1 || !!w.taker.view()?.failure || !!w.giver.view()?.failure);
    expect([w.taker.view()?.failure, w.giver.view()?.failure, w.giverRecords.record.state]).toEqual([undefined, undefined, "standby"]);
    const space = w.storage.spaces.get(w.takerRecords.record.handoff!.staging!)!;
    expect(toBase64Url(sha256(space.files.get("x")!))).toBe(gone.sha256);
  });

  it("on mobile data, files over the limit stay behind: not sent, not in H, noted by the giver for later", async () => {
    const w = world();
    const small = w.profile.add("small", bytesOf(1_000));
    const large = w.profile.add("large", bytesOf(70_000));
    await fullPull(w, 50_000);
    const parts = w.link.sent.filter((s) => s.frame.t === "handoff-manifest").flatMap((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(parts).not.toContain(`file/${large.sha256}`);
    expect(w.giverRecords.record.leftFiles).toEqual([{ sha256: large.sha256, size: large.size, where: "large" }]);
    expect(w.giverRecords.record.heldFiles?.map((f) => f.id).sort()).toEqual(["large", "small"]);
    const release = w.giverRecords.record.handoff?.release ?? null;
    const h = release ? release.h : toBase64Url(handoffDigest(N + 1, giverKey.publicKey, takerKey.publicKey, [[`file/${small.sha256}`, small.size, small.sha256], ["db/peer", w.profile.rest.length, toBase64Url(sha256(w.profile.rest))]]));
    expect(h).toBe(toBase64Url(handoffDigest(N + 1, giverKey.publicKey, takerKey.publicKey, [[`file/${small.sha256}`, small.size, small.sha256], ["db/peer", w.profile.rest.length, toBase64Url(sha256(w.profile.rest))]])));
  });

  it("a giver with 36,000 files writes a standby record Desktop can keep: the largest files held, one per digest", async () => {
    const w = world();
    // File ids as the app makes them (`group-<group>-in-<12 random bytes>`).
    const group = `group-${toBase64Url(randomBytes(16))}`;
    const files = Array.from({ length: 36_000 }, (_, i) => w.profile.add(`${group}-in-${toBase64Url(randomBytes(12))}`, bytesOf(8 + (i % 97))));
    const largest = files.reduce((a, b) => (b.size > a.size ? b : a));
    w.profile.add(`${group}-in-twin`, w.profile.files_.get(largest.id)!);
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1, 60_000);
    await reloadGiver(w);
    await until(() => w.reloads === 1, 60_000);
    const record = w.giverRecords.record;
    expect(record.state).toBe("standby");
    // Desktop keeps the record in a file of at most 4 MiB (`device_state.rs`), and refuses a larger one.
    expect(JSON.stringify(record).length).toBeLessThan(4 * 1024 * 1024);
    const held = record.heldFiles!;
    expect(held).toHaveLength(MAX_HELD_FILES);
    expect(new Set(held.map((f) => f.sha256)).size).toBe(held.length);
    const smallestHeld = Math.min(...held.map((f) => f.size));
    const heldDigests = new Set(held.map((f) => f.sha256));
    expect(files.filter((f) => !heldDigests.has(f.sha256)).every((f) => f.size <= smallestHeld)).toBe(true);
  }, 120_000);
});

describe("pass 2 and the release", () => {
  it("the rest is held once while it is restored, and not at all once restored", async () => {
    const w = world();
    w.profile.rest = bytesOf(HANDOFF_PIECE_BYTES * 3 + 77);
    type Inside = { incoming: Map<string, { chunks?: Uint8Array[] }>; bundle: { bytes: Uint8Array } | null; phase: string };
    const inside = () => w.taker as unknown as Inside;
    const held: { pieces: number; bundle: number }[] = [];
    w.storage.restoring = () => held.push({ pieces: inside().incoming.get("db/peer")!.chunks!.length, bundle: inside().bundle!.bytes.length });
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => inside().phase !== "receiving");
    expect(held).toEqual([{ pieces: 0, bundle: w.profile.rest.length }]);
    expect(inside().bundle).toBeNull();
    await until(() => w.reloads === 1);
    expect(w.storage.spaces.get(w.takerRecords.record.profile!)!.restored!.bundle).toEqual(w.profile.rest);
  });

  it("files that arrived during pass 1 go in pass 2", async () => {
    const w = world();
    w.profile.add("first", bytesOf(1_000));
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    const late = w.profile.add("arrived-later", bytesOf(3_000));
    await reloadGiver(w);
    await until(() => w.reloads === 1);
    const pass2 = w.link.sent.filter((s) => s.frame.t === "handoff-manifest" && s.frame.pass === 2).flatMap((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(pass2.sort()).toEqual(["db/peer", `file/${late.sha256}`].sort());
  });

  /** The profile's file `gone` is deleted (a chat or a message deleted, here or for everyone) as the first piece of `first` is read in pass 1. */
  function deleteDuringPass1(w: World, first: string, gone: string): void {
    const read = w.profile.read.bind(w.profile);
    let deleted = false;
    w.profile.read = async (id, offset, length) => {
      if (id === first && !deleted) { deleted = true; w.profile.files_.delete(gone); }
      return read(id, offset, length);
    };
  }

  /** `fullPull`, said as soon as the giver fails instead of waiting out the pass. */
  async function pullThrough(w: World): Promise<void> {
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1 || w.giver.view()?.step === "failed");
    expect(w.giver.view()?.failure).toBeUndefined();
    await reloadGiver(w);
    await until(() => w.reloads === 1);
    await reloadTaker(w);
    await until(() => w.reloads === 2);
  }

  it("a file deleted while pass 1 runs is left out, and the move goes on", async () => {
    const w = world();
    w.profile.add("a-first", bytesOf(HANDOFF_PIECE_BYTES * 3));
    const gone = w.profile.add("b-deleted", bytesOf(2_000));
    const kept = w.profile.add("c-kept", bytesOf(2_000));
    deleteDuringPass1(w, "a-first", "b-deleted");
    // It was "That file is not on this device" from the source: the giver failed at once and said nothing, and the taker
    // was told the move was cancelled a minute later.
    await pullThrough(w);
    expect(w.link.count("handoff-cancel")).toBe(0);
    expect(w.giverRecords.record.state).toBe("standby");
    const restored = w.storage.spaces.get(w.takerRecords.record.profile!)!.restored!;
    expect(restored.files.map((file) => file.id).sort()).toEqual(["a-first", "c-kept"]);
    expect(restored.files.find((file) => file.id === "c-kept")!.sha256).toBe(kept.sha256);
    // What was begun for it here is not kept in the staged profile.
    expect(w.storage.spaces.get(w.takerRecords.record.profile!)!.files.has("b-deleted")).toBe(false);
    // Pass 2 is made from the frozen profile, which no longer has it.
    const pass2 = w.link.sent.filter((s) => s.frame.t === "handoff-manifest" && s.frame.pass === 2).flatMap((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(pass2).not.toContain(`file/${gone.sha256}`);
  });

  it("a file still in the profile that cannot be read fails the move, as before: it is not left out", async () => {
    const w = world();
    w.profile.add("a-first", bytesOf(2_000));
    w.profile.read = async () => { throw new Error("The disk did not answer"); };
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.step === "failed");
    expect(w.giver.view()?.failure).toBe("failed");
    expect(w.quiesced).toHaveLength(0);
  });

  it("a deleted record whose bytes another record still has is sent from that one", async () => {
    const w = world();
    w.profile.add("a-first", bytesOf(HANDOFF_PIECE_BYTES * 3));
    // One file in two chats: its part is read under the last record of it, and that chat is deleted.
    const bytes = bytesOf(5_000);
    const twin = w.profile.add("b-twin-kept", bytes);
    w.profile.add("c-twin-deleted", bytes);
    deleteDuringPass1(w, "a-first", "c-twin-deleted");
    const reads: string[] = [];
    const read = w.profile.read.bind(w.profile);
    w.profile.read = async (id, offset, length) => { reads.push(id); return read(id, offset, length); };
    await pullThrough(w);
    expect(reads).toContain("c-twin-deleted");
    expect(w.link.count("handoff-cancel")).toBe(0);
    const restored = w.storage.spaces.get(w.takerRecords.record.profile!)!.restored!;
    expect(restored.files.map((file) => file.id).sort()).toEqual(["a-first", "b-twin-kept"]);
    expect(w.storage.spaces.get(w.takerRecords.record.profile!)!.files.get("b-twin-kept")).toEqual(bytes);
    expect(restored.files.find((file) => file.id === "b-twin-kept")!.sha256).toBe(twin.sha256);
    // Whole by the end of pass 1: not sent again while the giver is frozen.
    const pass2 = w.link.sent.filter((s) => s.frame.t === "handoff-manifest" && s.frame.pass === 2).flatMap((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(pass2).toEqual(["db/peer"]);
  });

  it("a taker that heard no release asks again, and the giver on standby sends the same release", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    let held: DeviceFrame | null = null;
    w.link.meddle = (from, frame) => { if (frame.t === "handoff-release" && !held) { held = frame; return null; } return frame; };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.giverRecords.record.state === "standby");
    expect(w.takerRecords.record.state).toBe("standby");
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.releaseMs + 10);
    await until(() => w.reloads === 1);
    // The same release, with the giver's clock at each send (`c`): one sent again is not stale.
    const releases = w.link.sent.filter((s) => s.frame.t === "handoff-release").map((s) => { const { c, ...release } = s.frame; expect(c).toBeTypeOf("number"); return JSON.stringify(release); });
    expect(releases).toHaveLength(2);
    expect(releases[0]).toBe(releases[1]);
  });

  it("the giver cancels before the release: the taker drops its whole staging and stays on standby", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(5_000));
    w.link.meddle = (from, frame) => (frame.t === "handoff-verified" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.takerRecords.record.handoff?.step === "verified");
    const staged = w.takerRecords.record.handoff!.staging!;
    await w.giver.cancel();
    await until(() => w.taker.view()?.step === "failed");
    expect(w.activeAgain).toBe(1);
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.storage.dropped).toEqual([staged]);
    expect(w.takerRecords.record.handoff?.staging).toBeUndefined();
    expect(w.takerRecords.record.state).toBe("standby");
  });

  it("the giver's own Cancel in pass 2: after its reload the screen says the move was cancelled, not that the connection dropped", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(5_000));
    w.link.meddle = (from, frame) => (frame.t === "handoff-verified" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.takerRecords.record.handoff?.step === "verified");
    await w.giver.cancel();
    expect(w.giverRecords.record).toMatchObject({ state: "active", handoff: { step: `${STOPPED_STEP}cancelled` } });
    w.giver.stop();
    w.giver = w.makeGiver("active");
    await w.giver.resume();
    expect(w.giver.view()).toMatchObject({ role: "giver", step: "failed", failure: "cancelled", key: B });
  });

  it("no verified within ten minutes of the last part: the giver is the active device again", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    w.link.meddle = (from, frame) => (frame.t === "handoff-verified" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await reloadGiver(w);
    await until(() => w.takerRecords.record.handoff?.step === "verified");
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.verifiedMs + 10);
    await until(() => w.activeAgain === 1);
    expect(w.giverRecords.record.state).toBe("active");
  });

  it("a verified frame whose H is not the giver's: no release, and the giver is active again", { timeout: 30_000 }, async () => {
    const w = world();
    const file = w.profile.add("f1", bytesOf(100));
    // Pass 2's manifest reaches the taker without one file's ids: the taker leaves that file out of its H.
    w.link.meddle = (from, frame) => {
      if (frame.t === "handoff-manifest" && frame.pass === 2) { const { [file.sha256]: _, ...ids } = frame.ids as Record<string, string[]>; return { ...frame, ids }; }
      return frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.activeAgain === 1);
    expect(w.link.count("handoff-release")).toBe(0);
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.link.sent.find((s) => s.frame.t === "handoff-cancel" && s.from === A)?.frame).toMatchObject({ why: "damaged" });
  });
});

describe("crash recovery (WISP 06 § Installing the staged state)", () => {
  it("A finds `releasing` with a handoff note too old to go on: it writes `active`", async () => {
    const w = world();
    await w.giverRecords.move("releasing", { handoff: { role: "releasing", step: "pass2", id: "x".repeat(22), peer: B, from: N, secret: toBase64Url(randomBytes(32)), at: Date.now() - HANDOFF_TIMINGS.verifiedMs - 1 } });
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    expect(w.activeAgain).toBe(1);
    expect(w.giverRecords.record.state).toBe("active");
  });

  it("A finds `releasing` and the taker never comes back: active again after the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const w = world();
    w.link.live = false;
    await w.giverRecords.move("releasing", { handoff: { role: "releasing", step: "pass2", id: "x".repeat(22), peer: B, from: N, secret: toBase64Url(randomBytes(32)), at: Date.now() } });
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    expect(w.giverRecords.record.state).toBe("releasing");
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.idleMs * 2 + 10);
    await until(() => w.activeAgain === 1);
  });

  it("B, `standby` with a staging namespace, after its own reload: keeps the files, drops pass 2, goes on when A is back", async () => {
    const w = world();
    const a = w.profile.add("a", bytesOf(HANDOFF_PIECE_BYTES * 2));
    const b = w.profile.add("b", bytesOf(HANDOFF_PIECE_BYTES * 2));
    let pieces = 0;
    // B stops after the first file: no more frames reach it, and it reloads.
    w.link.meddle = (from, frame) => (frame.t === "handoff-data" && ++pieces > 2 ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => [...(w.storage.spaces.values())].some((s) => s.held.size === 1));
    w.link.meddle = undefined;
    w.link.drop();
    w.taker.stop();
    w.taker = w.makeTaker();
    await w.taker.resume();
    w.link.reconnect();
    await until(() => w.quiesced.length === 1);
    const staged = w.storage.spaces.get(w.takerRecords.record.handoff!.staging!)!;
    expect([...staged.held.values()].map((f) => f.sha256).sort()).toEqual([a.sha256, b.sha256].sort());
    // The file staged before the reload was not sent again.
    const sentParts = w.link.sent.filter((s) => s.frame.t === "handoff-manifest").map((s) => readHandoffManifest(s.frame)!.parts.map((p) => p[0]));
    expect(sentParts.at(-1)).toHaveLength(1);
  });

  it("B, `taking` with the pointer not moved yet (a crash between the two writes): the install again, then the reload", async () => {
    const w = world();
    const release = { turn: N + 1, to: B, h: toBase64Url(randomBytes(32)), s: toBase64Url(randomBytes(64)) };
    await w.takerRecords.move("taking", { handoff: { role: "taking", step: "install", id: "x".repeat(22), peer: A, from: N, staging: "ghostly_stage9", old: "ghostly", release, at: Date.now() } });
    await w.storage.open("ghostly_stage9");
    await reloadTaker(w);
    await until(() => w.reloads === 1);
    expect(w.storage.pointer).toBe("ghostly_stage9");
    expect(w.takes).toHaveLength(0);
  });

  it("B, `taking` under the staged name, settling when it stopped: the take again; when it loses, the staged namespace goes", async () => {
    const w = world();
    const release = { turn: N + 1, to: B, h: toBase64Url(randomBytes(32)), s: toBase64Url(randomBytes(64)) };
    w.storage.pointer = "ghostly_stage9";
    w.takerRecords.record = { ...w.takerRecords.record, profile: "ghostly_stage9" };
    await w.takerRecords.move("taking", { handoff: { role: "taking", step: "installed", id: "x".repeat(22), peer: A, from: N, staging: "ghostly_stage9", old: "ghostly", release, at: Date.now() } });
    await w.storage.open("ghostly_stage9");
    w.takeOutcome = () => ({ kind: "gated", state: "standby", reload: false, read: {} }) as unknown as TurnOutcome;
    await reloadTaker(w);
    await until(() => w.reloads === 1);
    expect(w.takes).toHaveLength(1);
    expect(w.storage.dropped).toEqual(["ghostly_stage9"]);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "turn" });
  });

  it("B, `taking` while no source answers: it waits and takes again; it never starts without a `mine`", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const w = world();
    const release = { turn: N + 1, to: B, h: toBase64Url(randomBytes(32)), s: toBase64Url(randomBytes(64)) };
    w.storage.pointer = "ghostly_stage9";
    w.takerRecords.record = { ...w.takerRecords.record, profile: "ghostly_stage9" };
    await w.takerRecords.move("taking", { handoff: { role: "taking", step: "installed", id: "x".repeat(22), peer: A, from: N, staging: "ghostly_stage9", old: "ghostly", release, at: Date.now() } });
    let n = 0;
    const start = w.takeOutcome;
    w.takeOutcome = () => (++n < 3 ? ({ kind: "wait", read: {} } as unknown as TurnOutcome) : start());
    void reloadTaker(w);
    await vi.advanceTimersByTimeAsync(11_000);
    await until(() => w.reloads === 1);
    expect(w.takes).toHaveLength(3);
    expect(w.storage.dropped).toEqual(["ghostly"]);
  });

  /** B, `taking` under the staged name with the release, as the page that starts after the install finds it. */
  async function installedTaker(w: World): Promise<void> {
    const release = { turn: N + 1, to: B, h: toBase64Url(randomBytes(32)), s: toBase64Url(randomBytes(64)) };
    w.storage.pointer = "ghostly_stage9";
    w.takerRecords.record = { ...w.takerRecords.record, profile: "ghostly_stage9" };
    await w.takerRecords.move("taking", { handoff: { role: "taking", step: "installed", id: "x".repeat(22), peer: A, from: N, staging: "ghostly_stage9", old: "ghostly", release, at: Date.now() } });
  }

  it("B, `taking`, a take that throws: not the end of it; it takes again and starts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    const w = world();
    await installedTaker(w);
    let n = 0;
    const start = w.takeOutcome;
    w.takeOutcome = () => { if (++n < 3) throw new Error("The turn was read too long ago to raise it: read again"); return start(); };
    await reloadTaker(w);
    // The screens follow the take while it runs: the handler is not held up by it.
    expect(w.taker.view()?.step).toBe("settling");
    await vi.advanceTimersByTimeAsync(11_000);
    await until(() => w.reloads === 1);
    expect(w.takes).toHaveLength(3);
    expect(w.storage.dropped).toEqual(["ghostly"]);
  });

  it("B, `taking`, no settled turn within 2 minutes: Can't check which device is active, with Try again, which takes again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    const w = world();
    await installedTaker(w);
    const start = w.takeOutcome;
    w.takeOutcome = () => ({ kind: "wait", read: {} }) as unknown as TurnOutcome;
    await reloadTaker(w);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.settleMs + 6_000);
    await until(() => w.taker.view()?.step === "failed");
    expect(w.taker.view()).toMatchObject({ role: "taker", step: "failed", failure: "settle" });
    // It stopped asking, and is still `taking`: the release is its own.
    const asked = w.takes.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.takes).toHaveLength(asked);
    expect(w.takerRecords.record.state).toBe("taking");
    expect(w.reloads).toBe(0);
    // Not a cancel: nothing is undone.
    await w.taker.cancel();
    expect(w.taker.view()?.failure).toBe("settle");
    // Try again: the take again, and this time the turn settles.
    w.takeOutcome = start;
    await w.taker.settle();
    await until(() => w.reloads === 1);
    expect(w.storage.dropped).toEqual(["ghostly"]);
  });

  it("B, `taking`, a take that never answers: the wait still ends at 2 minutes; the take's late answer settles the device", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    const w = world();
    await installedTaker(w);
    let answer: (outcome: TurnOutcome) => void = () => {};
    const takerPorts = () => (w.taker as unknown as { ports: TakerPorts }).ports;
    w.taker.stop();
    w.taker = w.makeTaker();
    takerPorts().take = (release, turn) => { w.takes.push({ release, turn }); return new Promise<TurnOutcome>((resolve) => { answer = resolve; }); };
    await w.taker.resume();
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.settleMs + 1_000);
    await until(() => w.taker.view()?.failure === "settle");
    // Try again waits for the take the keeper is still working on: it asks no second one.
    await w.taker.settle();
    expect(w.takes).toHaveLength(1);
    answer(w.takeOutcome()!);
    await until(() => w.reloads === 1);
    expect(w.taker.view()?.step).toBe("done");
  });

  it("B verified and reloaded before any release reached it: the staged state is kept, it asks again, A sends the same release, B installs", async () => {
    const w = world();
    const file = w.profile.add("f1", bytesOf(5_000));
    w.link.meddle = (from, frame) => (frame.t === "handoff-release" ? null : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.giverRecords.record.state === "standby");
    expect(w.takerRecords.record.handoff).toMatchObject({ step: "verified" });
    expect(w.takerRecords.record.handoff!.h).toBe(w.giverRecords.record.handoff!.release!.h);
    // B reloads; the release gets through from now on.
    w.link.meddle = undefined;
    w.link.drop();
    await reloadTaker(w);
    w.link.reconnect();
    await until(() => w.reloads === 1);
    const staged = w.takerRecords.record.handoff!.staging!;
    expect(w.storage.pointer).toBe(staged);
    expect(w.storage.spaces.get(staged)!.restored).not.toBeNull();
    expect(toBase64Url(sha256(w.storage.spaces.get(staged)!.files.get("f1")!))).toBe(file.sha256);
  });

  it("B at Checking, the release lost: Cancel changes nothing, B asks again, and installs the release that comes", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(2_000));
    w.link.meddle = (_from, frame) => (frame.t === "handoff-release" ? null : frame);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.giverRecords.record.state === "standby");
    expect(w.taker.view()?.step).toBe("checking");
    // A released already: B may leave only on A's cancel or its own turn read, never on the person's Cancel.
    await w.taker.cancel();
    expect(w.taker.view()?.step).toBe("checking");
    expect(w.takerRecords.record.handoff?.step).toBe("verified");
    expect(w.link.sent.some((s) => s.from === B && s.frame.t === "handoff-cancel")).toBe(false);
    w.link.meddle = undefined;
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.releaseMs + 10);
    await until(() => w.reloads === 1);
    expect(w.takerRecords.record.state).toBe("taking");
  });

  it("a standby whose last pull stopped: a reload shows nothing more about it", async () => {
    const w = world();
    await w.taker.pull("not the password");
    await until(() => w.taker.view()?.failure === "password");
    expect(w.takerRecords.record.handoff?.step).toBe("stopped");
    await reloadTaker(w);
    expect(w.taker.view()).toBeNull();
  });

  it("A, `standby` after its release: a taker that asks again with the same handoff gets the same release, another device nothing", async () => {
    const w = world();
    const release = { turn: N + 1, to: B, h: toBase64Url(randomBytes(32)), s: toBase64Url(randomBytes(64)) };
    await w.giverRecords.move("releasing", { handoff: { role: "releasing", step: "pass2", id: "y".repeat(22), peer: B, from: N, secret: toBase64Url(randomBytes(32)), at: Date.now() } });
    await w.giverRecords.move("standby", { releasedTurn: N + 1, handoff: { ...w.giverRecords.record.handoff!, step: "released", release } });
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    await w.giver.receive(B, { t: "handoff-request", turn: N, id: "y".repeat(22) });
    await settle();
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-release").map((s) => s.frame)).toEqual([{ t: "handoff-release", ...release, c: expect.any(Number) }]);
    await w.giver.receive(B, { t: "handoff-request", turn: N, id: "z".repeat(22) });
    await settle();
    expect(w.link.count("handoff-release")).toBe(1);
  });

  it("a release that does not verify, or names another device or turn, is not taken", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(100));
    w.link.meddle = (from, frame) => (frame.t === "handoff-release" ? { ...frame, s: toBase64Url(randomBytes(64)) } : frame);
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await until(() => w.giverRecords.record.state === "standby");
    await settle();
    expect(w.takerRecords.record.state).toBe("standby");
    expect(w.storage.pointer).toBe("ghostly");
  });
});

describe("views", () => {
  it("the taker's view goes through the WISP's steps, and never shows a secret", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(HANDOFF_PIECE_BYTES * 3));
    const steps = new Set<HandoffView["step"]>();
    const timer = setInterval(() => { const v = w.taker.view(); if (v) steps.add(v.step); }, 1);
    await fullPull(w);
    clearInterval(timer);
    expect(steps.has("connecting") || steps.has("authorizing") || steps.has("copying")).toBe(true);
    expect(JSON.stringify(w.taker.view())).not.toMatch(/secret|password/i);
    expect(readTurnPacket).toBeDefined();
  });
});

describe("wallets in a handoff (WISP 06 § Wallets)", () => {
  it("the plan is made for the taker that said hello: at the pull, and again at quiesce", async () => {
    const w = world();
    w.takerSelf = { kind: "desktop", pins: { ark: "0.4.75" } };
    await fullPull(w);
    expect(w.quiescedFor).toEqual([{ key: B, kind: "desktop", pins: { ark: "0.4.75" } }]);
    expect(w.asked.filter((taker) => taker?.kind === "desktop").length).toBeGreaterThanOrEqual(2);
  });

  it("the wallets that stay on the giver show on its screen while the profile moves", async () => {
    const w = world();
    w.stays = [{ type: "bark", network: "testnet", expiresAt: 1_800_000_000_000 }];
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    expect(w.giver.view()?.stays).toEqual(w.stays);
  });

  it("the Breez databases of the wallets that moved are deleted once the giver is on standby, and the note goes", async () => {
    const w = world();
    const names = ["ghostly-breez-regtest-0123456789abcdef", "ghostly-breez-mainnet-fedcba9876543210"];
    w.quiesceExtra = { breezDatabases: names };
    await fullPull(w);
    expect(w.giverRecords.record.state).toBe("standby");
    expect(w.droppedDatabases).toEqual([names]);
    expect(w.giverRecords.record.breezDatabases).toBeUndefined();
  });

  it("a giver that went back to active deletes nothing: its wallets are its own again", async () => {
    const w = world();
    w.quiesceExtra = { breezDatabases: ["ghostly-breez-regtest-0123456789abcdef"] };
    await w.taker.pull(PASSWORD);
    await until(() => w.quiesced.length === 1);
    await reloadGiver(w);
    await w.giver.cancel();
    await until(() => w.activeAgain === 1);
    expect(w.droppedDatabases).toEqual([]);
    // Nor later: the list goes with the failed handoff, so the next release does not delete what this one meant to.
    expect(w.giverRecords.record.breezDatabases).toBeUndefined();
  });

  it("a released standby that could not delete them tries again when it starts", async () => {
    const w = world();
    const names = ["ghostly-breez-regtest-0123456789abcdef"];
    w.quiesceExtra = { breezDatabases: names };
    await fullPull(w);
    // As if the delete had failed: the note is still there at the next start.
    await w.giverRecords.amend({ breezDatabases: names });
    w.droppedDatabases.length = 0;
    w.giver.stop();
    w.giver = w.makeGiver("gated");
    await w.giver.resume();
    expect(w.droppedDatabases).toEqual([names]);
    expect(w.giverRecords.record.breezDatabases).toBeUndefined();
  });
});

describe("Use here on a replaced device (WISP 06 § States and events, superseded)", () => {
  it("pulls from the device that replaced it, at that device's turn, and keeps its own old namespace as the fork", async () => {
    const w = world();
    // The phone was replaced at turn N - 3: its own record stays there, and its mark holds the turn that replaced it.
    w.takerRecords.record = { ...w.takerRecords.record, state: "superseded", turn: N - 3, seenSequence: N * 2 ** 20 + 1, copy: "frozen" };
    const before = Date.now();
    await fullPull(w);
    expect(w.takes).toHaveLength(1);
    expect(w.takes[0].turn).toBe(N + 1);
    // What only the phone held stays: its old namespace is not dropped, and the new record lists it, with when it was kept.
    expect(w.storage.dropped).toEqual([]);
    expect(w.takerRecords.record.forks).toEqual(["ghostly"]);
    expect(Object.keys(w.takerRecords.record.forkKeptAt ?? {})).toEqual(["ghostly"]);
    expect(w.takerRecords.record.forkKeptAt!.ghostly).toBeGreaterThanOrEqual(before);
    expect(w.takerRecords.record.forkKeptAt!.ghostly).toBeLessThanOrEqual(Date.now());
    expect(w.takerRecords.record.handoff).toBeUndefined();
  });

  it("lists the old namespace as one more fork when the device already keeps 8: none is left on disk unlisted", async () => {
    const w = world();
    const earlier = Array.from({ length: 8 }, (_, i) => `ghostly_fork${i}`);
    // Two kept with their time, the rest by a build that wrote none; a time left of a fork no longer listed goes.
    const forkKeptAt = { ghostly_fork6: 1_000, ghostly_fork7: 2_000, ghostly_gone: 500 };
    w.takerRecords.record = { ...w.takerRecords.record, state: "superseded", turn: N - 3, seenSequence: N * 2 ** 20 + 1, copy: "frozen", forks: earlier, forkKeptAt };
    await fullPull(w);
    expect(w.storage.dropped).toEqual([]);
    expect(w.takerRecords.record.forks).toEqual([...earlier, "ghostly"]);
    expect(w.takerRecords.record.forkKeptAt).toEqual({ ghostly_fork6: 1_000, ghostly_fork7: 2_000, ghostly: expect.any(Number) });
    expect(w.takerRecords.record.handoff).toBeUndefined();
  });
});

/*
 * Cancel on the giver's "Ready" step (WISP 06 § States and events): quiesce runs, holding the giver's queue while the
 * engine reads the wallets, stops (its device links go with it) and writes `releasing` with the pass-2 note. A Cancel
 * accepted there must leave the giver the active device: no pass 2 after the reload, and the taker ends cancelled. No
 * release was signed, so the taker holds nothing that takes the turn.
 */
describe("Cancel on the giver at Ready, while quiesce runs", () => {
  /** Pass 1 done and quiesce held: at the wallet reads before the stop, or at the write after it (the stop takes the device links down unless `linkUp`). */
  async function atReady(w: World, at: "reads" | "write", linkUp = false): Promise<() => void> {
    let open!: () => void;
    const held = new Promise<void>((resolve) => { open = resolve; });
    w.quiesceSteps = at === "reads" ? { reads: held } : { stop: () => { if (!linkUp) w.link.drop(); }, write: held };
    w.profile.add("f1", bytesOf(5_000));
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.step === "ready" && (at === "reads" || linkUp || !w.link.live));
    return open;
  }

  /** The page starts again from the record: as the active device when the record is active, into the gate when not. */
  async function restartGiver(w: World): Promise<void> {
    w.giver.stop();
    if (w.link.live) w.link.drop();
    w.giver = w.makeGiver(w.giverRecords.record.state === "active" ? "active" : "gated");
    await w.giver.resume();
    w.link.reconnect();
  }

  /** How every case ends: A active with no handoff left, nothing of pass 2 sent, B cancelled and on standby, nothing taken. */
  async function cancelledEverywhere(w: World): Promise<void> {
    await until(() => w.taker.view()?.step === "failed" || w.reloads > 0).catch(() => {});
    await settle();
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.giverRecords.record.handoff).toBeUndefined();
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-manifest" && s.frame.pass === 2)).toHaveLength(0);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.takerRecords.record.state).toBe("standby");
    expect(w.takes).toHaveLength(0);
    expect(w.reloads).toBe(0);
  }

  it("pressed during the wallet reads before the stop: nothing stops or is written, and the taker is told", async () => {
    const w = world();
    const open = await atReady(w, "reads");
    const cancelled = w.giver.cancel();
    await settle();
    open();
    await cancelled;
    expect(w.quiesced).toHaveLength(0);
    expect(w.gateReloads).toEqual([]);
    expect(w.giverRecords.writes.some((write) => write.to === "releasing")).toBe(false);
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.link.count("handoff-cancel", A)).toBe(1);
    // A later start of this device finds nothing to go on with.
    await restartGiver(w);
    await cancelledEverywhere(w);
  });

  for (const linkUp of [false, true]) {
    it(`pressed after the stop (device link ${linkUp ? "still up" : "down"}): \`active\` again before the reload, no pass 2 after it, the taker ends cancelled`, async () => {
      const w = world();
      const open = await atReady(w, "write", linkUp);
      const cancelled = w.giver.cancel();
      await settle();
      open();
      await cancelled;
      // The record is back before the pages start again, with the note that says why.
      expect(w.gateReloads).toEqual(["active"]);
      expect(w.giverRecords.record.handoff).toMatchObject({ role: "releasing", step: `${STOPPED_STEP}cancelled`, peer: B });
      expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled" });
      expect(w.link.count("handoff-cancel", A)).toBe(linkUp ? 1 : 0);
      // The reload: the device starts as the active one, says the move was cancelled, and the note goes.
      await restartGiver(w);
      expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled", key: B });
      await cancelledEverywhere(w);
    });
  }

  it("pressed once quiesce wrote `releasing` and asked for the reload: the record goes back before the page is gone", async () => {
    const w = world();
    w.profile.add("f1", bytesOf(5_000));
    await w.taker.pull(PASSWORD);
    await until(() => w.gateReloads.length === 1);
    expect(w.giverRecords.record.state).toBe("releasing");
    // The engine's stop took the device links down.
    w.link.drop();
    await w.giver.cancel();
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.giverRecords.record.handoff?.step).toBe(`${STOPPED_STEP}cancelled`);
    await restartGiver(w);
    await cancelledEverywhere(w);
  });
});

/*
 * Cancel on the taker at Ready ("Getting ready"), while the giver's quiesce holds its queue. The taker's cancel is heard
 * at once, as the giver's own Cancel is: the giver stops nothing, or puts its record back before the reload, and ends
 * cancelled with no wait. A giver that froze anyway (the cancel was lost) and went on with pass 2 after its reload is
 * answered with the cancel again when it says hello for that handoff, so it is the active device at once.
 */
describe("the taker's Cancel at Ready, while the giver's quiesce runs", () => {
  async function atReady(w: World, at: "reads" | "write", linkUp = false): Promise<() => void> {
    let open!: () => void;
    const held = new Promise<void>((resolve) => { open = resolve; });
    w.quiesceSteps = at === "reads" ? { reads: held } : { stop: () => { if (!linkUp) w.link.drop(); }, write: held };
    w.profile.add("f1", bytesOf(5_000));
    await w.taker.pull(PASSWORD);
    await until(() => w.giver.view()?.step === "ready" && (at === "reads" || linkUp || !w.link.live));
    return open;
  }

  it("heard during the wallet reads before the stop: the giver stops nothing, writes nothing and ends cancelled", async () => {
    const w = world();
    const open = await atReady(w, "reads");
    await w.taker.cancel();
    await settle();
    // Before the quiesce is let go: the cancel did not wait behind it.
    open();
    await until(() => w.giver.view()?.step === "failed");
    expect(w.quiesced).toHaveLength(0);
    expect(w.gateReloads).toEqual([]);
    expect(w.giverRecords.writes.some((write) => write.to === "releasing")).toBe(false);
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled", key: B });
    // The taker cancelled: it is not told back.
    expect(w.link.count("handoff-cancel", A)).toBe(0);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.takerRecords.record.state).toBe("standby");
  });

  it("a cancel from a device that is not this handoff's taker skips nothing: the quiesce goes on", async () => {
    const w = world();
    const open = await atReady(w, "reads");
    await Promise.race([w.giver.receive(C, handoffCancelFrame("cancelled")), settle()]);
    open();
    await until(() => w.gateReloads.length === 1);
    expect(w.gateReloads).toEqual(["releasing"]);
    expect(w.quiesced).toHaveLength(1);
  });

  it("heard after the stop, before `releasing` is written: the record is `active` again before the reload, and the giver says cancelled", async () => {
    const w = world();
    const open = await atReady(w, "write", true);
    await w.taker.cancel();
    await settle();
    open();
    await until(() => w.gateReloads.length === 1);
    await settle();
    expect(w.gateReloads).toEqual(["active"]);
    expect(w.giverRecords.record.handoff).toMatchObject({ role: "releasing", step: `${STOPPED_STEP}cancelled`, peer: B });
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.link.count("handoff-cancel", A)).toBe(0);
    // The reload: the device starts as the active one and says the move was cancelled; no pass 2 follows.
    w.giver.stop();
    w.giver = w.makeGiver("active");
    await w.giver.resume();
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled", key: B });
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-manifest" && s.frame.pass === 2)).toHaveLength(0);
  });

  it("lost with the link: the giver froze and says hello for pass 2, the taker answers with the cancel, and the giver is active at once", async () => {
    const w = world();
    const open = await atReady(w, "write");
    // The link is down (the giver's stop took it): the taker's cancel goes nowhere.
    await w.taker.cancel();
    expect(w.link.count("handoff-cancel", B)).toBe(0);
    open();
    await until(() => w.gateReloads.length === 1);
    expect(w.gateReloads).toEqual(["releasing"]);
    await reloadGiver(w);
    await until(() => w.giver.view()?.step === "failed", 3_000);
    // Within `until`'s few seconds, far short of the giver's own wait for the taker (twice the idle minute).
    expect(w.link.count("handoff-cancel", B)).toBe(1);
    expect(w.activeAgain).toBe(1);
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.giverRecords.record.handoff).toMatchObject({ step: `${STOPPED_STEP}cancelled`, peer: B });
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-manifest" && s.frame.pass === 2)).toHaveLength(0);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.takes).toHaveLength(0);
  });

  it("lost with the link, and the taker's page reloaded since: the record alone answers the giver's hello with the cancel", async () => {
    const w = world();
    const open = await atReady(w, "write");
    await w.taker.cancel();
    // The reload loses what the taker held in memory: its record still names the handoff, stopped.
    await reloadTaker(w);
    expect(w.takerRecords.record.handoff?.step).toBe("stopped");
    open();
    await until(() => w.gateReloads.length === 1);
    await reloadGiver(w);
    await until(() => w.giver.view()?.step === "failed", 3_000);
    expect(w.link.sent.filter((s) => s.from === B && s.frame.t === "handoff-cancel").map((s) => s.frame.why)).toEqual(["cancelled"]);
    expect(w.activeAgain).toBe(1);
    expect(w.giverRecords.record.state).toBe("active");
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "cancelled" });
    expect(w.link.sent.filter((s) => s.frame.t === "handoff-manifest" && s.frame.pass === 2)).toHaveLength(0);
    expect(w.takes).toHaveLength(0);
  });

  it("the taker answers only a hello for the handoff it gave up, from that giver, while its record holds no release", async () => {
    const w = world();
    await atReady(w, "reads");
    // The taker gives up with the link down; the giver is out of the way (only hand-made hellos reach the taker).
    w.link.drop();
    await w.taker.cancel();
    w.giver.stop();
    w.link.reconnect();
    await settle();
    const id = w.takerRecords.record.handoff?.id;
    expect(w.takerRecords.record.handoff?.step).toBe("stopped");
    expect(id).toBeTruthy();
    const hello = (helloId: string) => handoffHelloFrame({ ...self(), v: 1, e: toBase64Url(randomBytes(32)), id: helloId });
    const cancels = () => w.link.sent.filter((s) => s.from === B && s.frame.t === "handoff-cancel");
    // Another handoff's id (a different move), and one with no id: nothing.
    await w.taker.receive(A, hello(toBase64Url(randomBytes(16))));
    await w.taker.receive(A, { ...hello(id!), id: undefined } as DeviceFrame);
    // The same id from a device that is not this handoff's giver: nothing.
    await w.taker.receive(C, hello(id!));
    await settle();
    expect(cancels()).toHaveLength(0);
    // A record that holds a release (the taker took it): never a cancel.
    const kept = w.takerRecords.record;
    w.takerRecords.record = { ...kept, handoff: { ...kept.handoff!, release: { turn: N + 1, to: B, h: D, s: "AAAA" } } };
    await w.taker.receive(A, hello(id!));
    await settle();
    expect(cancels()).toHaveLength(0);
    w.takerRecords.record = kept;
    // The handoff it gave up, from its giver: the cancel, with its reason.
    await w.taker.receive(A, hello(id!));
    await settle();
    expect(cancels().map((s) => s.frame.why)).toEqual(["cancelled"]);
  });
});

/*
 * The device clock steps during a move (an NTP step, a clock that ran ahead set right by hand). `Date` is the device
 * clock; timers and `performance.now()` are the monotonic one, which a step does not move.
 */
describe("a move while the device clock steps", () => {
  const STEPS = [["not at all", 0], ["back 10 minutes", -10 * 60_000], ["back an hour", -60 * 60_000], ["forward an hour", 60 * 60_000]] as const;
  const fakeClocks = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"], shouldAdvanceTime: true });
  const stepClock = (by: number) => vi.setSystemTime(Date.now() + by);

  /** B, `taking` under the staged name with the release, as the page that starts after the install finds it. */
  async function installedTaker(w: World): Promise<void> {
    const release = { turn: N + 1, to: B, h: toBase64Url(randomBytes(32)), s: toBase64Url(randomBytes(64)) };
    w.storage.pointer = "ghostly_stage9";
    w.takerRecords.record = { ...w.takerRecords.record, profile: "ghostly_stage9" };
    await w.takerRecords.move("taking", { handoff: { role: "taking", step: "installed", id: "x".repeat(22), peer: A, from: N, staging: "ghostly_stage9", old: "ghostly", release, at: Date.now() } });
  }

  it.each(STEPS)("set %s while a payment goes through at quiesce: the giver gives up after its 30 seconds", async (_, by) => {
    fakeClocks();
    const w = world();
    w.profile.add("f1", bytesOf(5_000));
    let checks = 0, startedAt = 0;
    (w.giver as unknown as { ports: GiverPorts }).ports.busy = async (taker) => {
      w.asked.push(taker);
      // The pull's own check finds nothing; from quiesce on a payment is going through, and the clock steps at its
      // second check.
      if (++checks === 1) return null;
      if (checks === 2) startedAt = performance.now();
      if (checks === 3) stepClock(by);
      return "payment";
    };
    await w.taker.pull(PASSWORD);
    while (w.giver.view()?.step !== "failed" && performance.now() - startedAt < 5 * 60_000) await vi.advanceTimersByTimeAsync(1_000);
    expect(w.giver.view()).toMatchObject({ step: "failed", failure: "payment" });
    const waited = performance.now() - startedAt;
    expect(waited).toBeGreaterThanOrEqual(HANDOFF_TIMINGS.paymentMs);
    expect(waited).toBeLessThan(HANDOFF_TIMINGS.paymentMs + 3_000);
    expect(w.quiesced).toHaveLength(0);
  });

  it.each(STEPS)("set %s while the taker settles: Can't check which device is active comes after its 2 minutes", async (_, by) => {
    fakeClocks();
    const w = world();
    await installedTaker(w);
    let startedAt = -1;
    w.takeOutcome = () => {
      if (startedAt < 0) { startedAt = performance.now(); stepClock(by); }
      return ({ kind: "wait", read: {} }) as unknown as TurnOutcome;
    };
    await reloadTaker(w);
    expect(startedAt).toBeGreaterThanOrEqual(0);
    while (w.taker.view()?.failure !== "settle" && performance.now() - startedAt < 10 * 60_000) await vi.advanceTimersByTimeAsync(1_000);
    expect(w.taker.view()).toMatchObject({ step: "failed", failure: "settle" });
    const waited = performance.now() - startedAt;
    expect(waited).toBeGreaterThanOrEqual(HANDOFF_TIMINGS.settleMs - 1_000);
    expect(waited).toBeLessThan(HANDOFF_TIMINGS.settleMs + 3_000);
    expect(w.takerRecords.record.state).toBe("taking");
  });

  it.each(STEPS)("set %s while the link is down in pass 1: both fail as stalled after the same 2 minutes, not at once", async (_, by) => {
    fakeClocks();
    const w = world();
    w.profile.add("big", bytesOf(HANDOFF_PIECE_BYTES * 40));
    let pieces = 0;
    w.link.meddle = (from, frame) => {
      if (frame.t === "handoff-data" && ++pieces === 6) queueMicrotask(() => w.link.drop());
      return frame;
    };
    await w.taker.pull(PASSWORD);
    await until(() => !w.link.live);
    stepClock(by);
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs / 2);
    await settle();
    expect([w.taker.view()?.step, w.giver.view()?.step]).not.toContain("failed");
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMINGS.stuckMs * 3 / 4);
    await settle();
    expect([w.taker.view()?.step, w.giver.view()?.step]).toEqual(["failed", "failed"]);
    expect(w.taker.view()!.failure).toBe("stalled");
    expect(w.giver.view()!.failure).toBe("stalled");
    expect(w.giverRecords.record.state).toBe("active");
  });

  it.each(STEPS)("set %s: progress keeps coming on both sides, at most every 250 ms", async (_, by) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const w = world();
    const shown = { giver: 0, taker: 0 };
    const sides = [["giver", w.giver], ["taker", w.taker]] as const;
    for (const [key, side] of sides) {
      (side as unknown as { changed(): void }).changed();
      (side as unknown as { ports: { onChange?: (view: unknown) => void } }).ports.onChange = () => { shown[key] += 1; };
    }
    const progress = () => { for (const [, side] of sides) (side as unknown as { changedSoon(): void }).changedSoon(); };
    stepClock(by);
    for (let i = 0; i < 20; i++) { stepClock(300); progress(); }
    expect(shown).toEqual({ giver: 20, taker: 20 });
    // Still spaced after the step.
    stepClock(100);
    progress();
    expect(shown).toEqual({ giver: 20, taker: 20 });
  });

  it.each(STEPS)("set %s: the taker says again what it holds when asked, at most every 2 seconds", async (_, by) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const w = world();
    const taker = w.taker as unknown as { sayAgain(): Promise<void>; sendHave(): Promise<void> };
    let said = 0;
    taker.sendHave = async () => { said += 1; };
    await taker.sayAgain();
    stepClock(2_000);
    stepClock(by);
    await taker.sayAgain();
    expect(said).toBe(2);
    await taker.sayAgain();
    stepClock(1_000);
    await taker.sayAgain();
    expect(said).toBe(2);
    stepClock(1_000);
    await taker.sayAgain();
    expect(said).toBe(3);
  });
});
