import { beforeEach, describe, expect, it } from "vitest";
import {
  fromBase64Url, readSetUpdate, readTurnPacket, seedSigner, setUpdateFrame, signTombstone, signTurnPacket, signTurnRelease, toBase64Url, turnKeys, verifySetUpdate,
  type DeviceFrame, type Signer, type TurnConditions, type TurnNetwork, type TurnRecord, type TurnSourceAnswer, type TurnSourcePut,
} from "@ghostly/core";
import { amend, firstRecord, transition, type DevicePatch, type DeviceRecord, type DeviceSlot, type StoredDeviceState } from "../src/devices/state";
import { TurnKeeper, type TurnStore } from "../src/devices/turn";
import { SetMoveRefusal, acknowledged, moveSet, pendingFrames, planSetMove, putTombstones, resumeSetMove, type SetMovePorts, type SetMoveStep } from "../src/devices/remove";
import { checkSetUpdate } from "../src/devices/setUpdate";
import { canStartOwnSet } from "../src/devices/ownSet";
import { newDeviceSecretDue } from "../src/devices/rotate";
import { viewOf } from "../src/devices/gate";
import { enrollmentUnfinished } from "../src/devices/enroll";
import { FakeTurnNetwork } from "./helpers/turnNetwork";
// covers: devices.remove, devices.remove.moving

/*
 * Removing a device and "New device secret" (WISP 06 § Removing a device), as the active device does them and as the
 * devices that stay take them: the one durable write before anything leaves, a crash at every step after it resumed
 * from the record alone, the frame delivered until each staying device answers, and the rule a `moving` device follows
 * (only its stored active device's signature, and only while the tombstone still lists that device). Every key and
 * secret here is made in the test.
 */

/** The sources of every turn address, one fake per address: the old address and the new one are told apart. */
class Network implements TurnNetwork {
  readonly at = new Map<string, FakeTurnNetwork>();
  down = false;
  of(z32: string): FakeTurnNetwork {
    let net = this.at.get(z32);
    if (!net) this.at.set(z32, (net = new FakeTurnNetwork()));
    return net;
  }
  held(keys: { identity: { pubKeyZ32: string } }): Uint8Array | null { return this.at.get(keys.identity.pubKeyZ32)?.source("dht").held ?? null; }
  async turnRead(z32: string): Promise<TurnSourceAnswer[]> {
    if (this.down) return [{ source: "dht", answered: false, payloads: [] }];
    return this.of(z32).turnRead(z32);
  }
  async turnPut(z32: string, payload: Uint8Array, conditions: TurnConditions): Promise<TurnSourcePut[]> { return this.of(z32).turnPut(z32, payload, conditions); }
}

const label = (n: number) => new Uint8Array(32).fill(n);
const signers: Signer[] = [1, 2, 3, 4].map((n) => seedSigner(label(60 + n)));
const NAMES = ["Desktop", "Phone", "Tablet", "Laptop"];
const OLD_D = label(0xd1);
const oldKeys = turnKeys(OLD_D);
const N = 4_242;
const slot = (i: number): DeviceSlot => ({ key: toBase64Url(signers[i].publicKey), name: NAMES[i] });
const sign = (i: number) => (bytes: Uint8Array) => signers[i].sign(bytes);

function memory(initial: DeviceRecord): TurnStore & { record: DeviceRecord } {
  const store = {
    record: initial,
    read: async () => store.record,
    amend: async (_profile: string, patch: DevicePatch) => (store.record = { ...amend(store.record, patch), saved: store.record.saved + 1 }),
    move: async (profile: string, to: StoredDeviceState, patch: DevicePatch = {}) => (store.record = { ...transition(store.record, profile, to, patch), saved: store.record.saved + 1 }),
  };
  return store;
}

/** The active device's record at turn `N` under the old secret, with `count` devices; its packet is on the network. */
async function setOf(network: Network, count = 3, patch: DevicePatch = {}) {
  const set = Array.from({ length: count }, (_, i) => slot(i));
  const packet = await signTurnPacket(oldKeys, { turn: N, rev: 2, author: 0, active: 0, slots: [0, 1, 2, 3].map((i) => (i < count ? { key: signers[i].publicKey, name: NAMES[i] } : null)), instance: label(9).slice(0, 8) }, sign(0));
  network.of(oldKeys.identity.pubKeyZ32).seed(packet);
  const record = (own: number, state: StoredDeviceState): DeviceRecord => ({
    ...firstRecord("ghostly", "standby", { turn: N, rev: 2, d: toBase64Url(OLD_D), deviceSet: set, ownSlot: own, activeSlot: 0, turnPacket: toBase64Url(packet), seenSequence: Number(readTurnPacket(oldKeys, packet).kind === "valid" ? (readTurnPacket(oldKeys, packet) as { sequence: bigint }).sequence : 0n), ...patch }),
    state, saved: 1,
  });
  return { packet, record };
}

function ports(store: ReturnType<typeof memory>, network: TurnNetwork | null, crashAt?: SetMoveStep): SetMovePorts & { refreshed: number } {
  const out = {
    refreshed: 0,
    read: () => store.read(),
    amend: (patch: DevicePatch | ((current: DeviceRecord) => DevicePatch | null)) => store.amend("ghostly", typeof patch === "function" ? (patch(store.record) ?? {}) : patch),
    signer: signers[0], network,
    refresh: async () => { out.refreshed++; },
    crash: (point: SetMoveStep) => { if (point === crashAt) throw new Error(`crash at ${point}`); },
  };
  return out;
}

const opened = (keys: ReturnType<typeof turnKeys>, payload: Uint8Array | null): TurnRecord => {
  const read = readTurnPacket(keys, payload!);
  if (read.kind !== "valid") throw new Error(`not a record: ${read.kind}`);
  return read.record;
};
const keysOf = (record: DeviceRecord) => turnKeys(fromBase64Url(record.d!));

/** A device's keeper over its own memory store, signing with its own key. */
const keeperOf = (store: ReturnType<typeof memory>, network: TurnNetwork, i: number) =>
  new TurnKeeper({ profile: "ghostly", network, store, signer: sign(i), now: () => 1_000_000, sleep: async () => {} });

/**
 * What a device that stays does with a frame (`links.ts`, without the link): the rule, then the write, then the
 * answer. Returns whether it answered `set-ack`.
 */
async function deliver(store: ReturnType<typeof memory>, frame: DeviceFrame): Promise<boolean> {
  const check = checkSetUpdate(store.record, frame, 5_000);
  if (check.kind === "known") return true;
  if (check.kind === "refuse") {
    if (check.why === "removed") await store.move("ghostly", "removed", {});
    else if (check.reenroll && store.record.state === "moving") await store.amend("ghostly", { reenroll: true });
    return false;
  }
  if (check.from === "superseded") await store.move("ghostly", "moving", {});
  if (check.from === "standby") await store.amend("ghostly", check.patch);
  else await store.move("ghostly", "standby", check.patch);
  return true;
}

let network: Network;
beforeEach(() => { network = new Network(); });

describe("planning a removal", () => {
  it("is the active device's alone, never of itself, and only of a device in the set", async () => {
    const { record } = await setOf(network);
    await expect(planSetMove(record(1, "standby"), signers[1], { remove: slot(2).key })).rejects.toThrow(SetMoveRefusal);
    await expect(planSetMove(record(0, "active"), signers[0], { remove: slot(0).key })).rejects.toThrow("remove-self");
    await expect(planSetMove(record(0, "active"), signers[0], { remove: toBase64Url(label(77)) })).rejects.toThrow("remove-device");
    await expect(planSetMove(record(0, "active"), signers[1], { remove: slot(2).key })).rejects.toThrow("remove-key");
  });

  it("makes a new secret, a tombstone that keeps the staying devices, the new set's first record and one signed frame", async () => {
    const { record } = await setOf(network);
    const active = record(0, "active");
    const plan = await planSetMove(active, signers[0], { remove: slot(2).key });
    expect(plan.removed).toEqual(slot(2));
    const d = fromBase64Url(plan.patch.d!);
    expect(plan.patch.d).not.toBe(active.d);
    expect(d).toHaveLength(32);
    expect(plan.patch.deviceSet).toEqual([slot(0), slot(1), null, null]);
    expect(plan.patch.seenSequence).toBe(0);
    // The new set's record: this device active in its slot, at its turn, rev 0, with the removed device's slot empty.
    const first = opened(turnKeys(d), fromBase64Url(plan.patch.turnPacket!));
    expect({ turn: first.turn, rev: first.rev, author: first.author, active: first.active, release: first.release }).toEqual({ turn: N, rev: 0, author: 0, active: 0, release: undefined });
    expect(first.slots[2]).toBeNull();
    // The tombstone closes the old address and lists the devices that stay; the frame carries it, signed for that address.
    const earlier = plan.patch.earlierSets!.at(-1)!;
    expect(earlier).toMatchObject({ d: active.d, pending: [slot(1).key], removed: slot(2).key });
    expect((await planSetMove(active, signers[0])).patch.earlierSets!.at(-1)!.removed, "a new secret removes nobody").toBeUndefined();
    const tomb = opened(oldKeys, fromBase64Url(earlier.tombstone));
    expect(tomb.tombstone).toBe(true);
    expect(tomb.slots.map((s) => s && toBase64Url(s.key))).toEqual([slot(0).key, slot(1).key, null, null]);
    const update = readSetUpdate(JSON.parse(earlier.setUpdate) as DeviceFrame)!;
    expect(verifySetUpdate(update, oldKeys.address)).toBe(true);
    expect(toBase64Url(update.d)).toBe(plan.patch.d);
  });
});

describe("a removal from start to end", () => {
  it("stores everything first, then the new record and the tombstone go out; the removed device reads removed, a staying one moving, then takes the frame", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), phone = memory(record(1, "standby")), tablet = memory(record(2, "standby"));
    const report = await moveSet(ports(desktop, network), { remove: slot(2).key });
    expect(report.removed).toEqual(slot(2));
    const newKeys = keysOf(desktop.record);
    expect(opened(newKeys, network.held(newKeys)).active).toBe(0);
    expect(opened(oldKeys, network.held(oldKeys)).tombstone).toBe(true);

    // The removed device reads the old address at its next turn read: removed, and no frame is for it.
    const tabletOutcome = await keeperOf(tablet, network, 2).check(false);
    expect(tabletOutcome).toMatchObject({ kind: "gated", state: "removed" });
    expect(tablet.record.state).toBe("removed");
    expect(pendingFrames(desktop.record).map((p) => p.key)).toEqual([slot(1).key]);

    // The phone was off; it reads the tombstone that still lists it: moving, with the tombstone kept, waiting for the frame.
    expect(await keeperOf(phone, network, 1).check(false)).toMatchObject({ kind: "gated", state: "moving" });
    expect(phone.record.tombstone).toBe(toBase64Url(network.held(oldKeys)!));
    expect(phone.record.reenroll).toBeUndefined();
    expect(viewOf(phone.record)).toMatchObject({ state: "moving", activeDevice: "Desktop" });

    // The frame reaches it over the old link: accepted, standby under the new secret, the list shown once.
    const [{ frame }] = pendingFrames(desktop.record);
    expect(await deliver(phone, frame)).toBe(true);
    expect(phone.record).toMatchObject({ state: "standby", d: desktop.record.d, activeSlot: 0, deviceSet: [slot(0), slot(1), null, null], setNotice: { names: ["Desktop", "Phone"] } });
    expect(phone.record.turnPacket).toBeUndefined();
    // Not an enrollment that did not finish, though it holds no packet of the new set yet.
    expect(enrollmentUnfinished(phone.record)).toBe(false);
    expect(viewOf(phone.record)).toMatchObject({ state: "standby", notice: ["Desktop", "Phone"] });
    expect(viewOf(phone.record).unfinished).toBeUndefined();
    // Its next turn read is of the new address: it keeps the remover's record there.
    expect(await keeperOf(phone, network, 1).check(false)).toMatchObject({ kind: "show", screen: "active-on", device: "Desktop" });
    expect(phone.record.turnPacket).toBe(toBase64Url(network.held(newKeys)!));
    // Acknowledged: nothing is pending any more.
    desktop.record = { ...amend(desktop.record, acknowledged(desktop.record, slot(1).key, record(0, "active").d)!), saved: desktop.record.saved + 1 };
    expect(pendingFrames(desktop.record)).toEqual([]);
  });

  it("a device that already holds the new secret only answers", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), phone = memory(record(1, "standby"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const [{ frame }] = pendingFrames(desktop.record);
    expect(await deliver(phone, frame)).toBe(true);
    const saved = phone.record.saved;
    expect(await deliver(phone, frame)).toBe(true);
    expect(phone.record.saved).toBe(saved);
  });
});

describe("a move from a device another one took over from", () => {
  /** The tablet forced a takeover at N + 1 (no release); the desktop's record still says active at N. */
  async function takenOver() {
    const { record } = await setOf(network);
    const slots = [0, 1, 2, 3].map((i) => (i < 3 ? { key: signers[i].publicKey, name: NAMES[i] } : null));
    const taken = await signTurnPacket(oldKeys, { turn: N + 1, rev: 0, author: 2, active: 2, slots, instance: label(3).slice(0, 8) }, sign(2));
    network.of(oldKeys.identity.pubKeyZ32).seed(taken);
    const sequence = readTurnPacket(oldKeys, taken).kind === "valid" ? (readTurnPacket(oldKeys, taken) as { sequence: bigint }).sequence : 0n;
    const desktop = memory(record(0, "active"));
    const tablet = memory({ ...record(2, "active"), turn: N + 1, rev: 0, activeSlot: 2, turnPacket: toBase64Url(taken), seenSequence: Number(sequence) });
    expect(await keeperOf(tablet, network, 2).check(false)).toMatchObject({ kind: "go-on" });
    return { desktop, tablet, taken };
  }

  for (const remove of [slot(1).key, slot(2).key, undefined]) {
    it(`is refused, and does not undo the takeover (${remove === undefined ? "New device secret" : `Remove ${remove === slot(2).key ? "the device that took over" : "another device"}`})`, async () => {
      const { desktop, tablet, taken } = await takenOver();
      const before = desktop.record.d;
      await expect(moveSet({ ...ports(desktop, network), keeper: keeperOf(desktop, network, 0) }, remove === undefined ? {} : { remove })).rejects.toThrow("remove-replaced");
      // Nothing was written or put: the old address still holds the takeover's record, and the desktop learnt it was replaced.
      expect(desktop.record.d).toBe(before);
      expect(desktop.record.state).toBe("superseded");
      expect(network.held(oldKeys)).toEqual(taken);
      expect(await keeperOf(tablet, network, 2).check(false)).toMatchObject({ kind: "go-on" });
      expect(tablet.record.state).toBe("active");
    });
  }

  it("is refused when the turn cannot be read, with nothing written", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    const saved = desktop.record.saved;
    network.down = true;
    await expect(moveSet({ ...ports(desktop, network), keeper: keeperOf(desktop, network, 0) }, { remove: slot(2).key })).rejects.toThrow("remove-unreachable");
    expect(desktop.record.saved).toBe(saved);
  });

  it("goes on when the turn is still this device's", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    const report = await moveSet({ ...ports(desktop, network), keeper: keeperOf(desktop, network, 0) }, { remove: slot(2).key });
    expect(report.removed).toEqual(slot(2));
    expect(opened(oldKeys, network.held(oldKeys)).tombstone).toBe(true);
  });
});

describe("a crash of the remover at every step", () => {
  /** Runs a removal that crashes at `point`, then what the next start does, and checks the end state is the same as with no crash. */
  async function crashedAt(point: SetMoveStep) {
    const { record } = await setOf(network);
    const before = record(0, "active");
    const desktop = memory(before);
    await expect(moveSet(ports(desktop, network, point), { remove: slot(2).key })).rejects.toThrow(`crash at ${point}`);
    return { desktop, before };
  }

  it("before the write: nothing happened, and nothing left the device", async () => {
    const { desktop, before } = await crashedAt("planned");
    expect(desktop.record).toEqual(before);
    expect(opened(oldKeys, network.held(oldKeys)).tombstone).toBe(false);
    expect(network.at.size).toBe(1);
  });

  for (const point of ["stored", "turn-put"] as const) {
    it(`after the write and before the tombstone's put (${point}): the next start puts what was stored, byte for byte`, async () => {
      const { desktop } = await crashedAt(point);
      const newKeys = keysOf(desktop.record);
      expect(opened(oldKeys, network.held(oldKeys)).tombstone).toBe(false);
      if (point === "stored") expect(network.held(newKeys)).toBeNull();
      // The write keeps who was removed: the next start clears what that device leaves in the profile (`finishRemovals`).
      expect(desktop.record.earlierSets.at(-1)!.removed).toBe(slot(2).key);
      const resumed = ports(desktop, network);
      await resumeSetMove(resumed);
      expect(toBase64Url(network.held(newKeys)!)).toBe(desktop.record.turnPacket);
      expect(toBase64Url(network.held(oldKeys)!)).toBe(desktop.record.earlierSets.at(-1)!.tombstone);
      expect(resumed.refreshed).toBe(1);
      expect(pendingFrames(desktop.record).map((p) => p.key)).toEqual([slot(1).key]);
    });
  }

  it("after the tombstone's put: running again puts the same bytes, and the frame is still pending", async () => {
    const { desktop } = await crashedAt("tombstone-put");
    const tomb = network.held(oldKeys);
    expect(opened(oldKeys, tomb).tombstone).toBe(true);
    const report = await resumeSetMove(ports(desktop, network));
    expect(report.tombstones[0].puts.every((put) => put.outcome === "stored")).toBe(true);
    expect(network.held(oldKeys)).toEqual(tomb);
    expect(pendingFrames(desktop.record)).toHaveLength(1);
  });

  it("before and after each set-update: a frame sent again is taken once, and the device is acknowledged once it answers", async () => {
    const { record } = await setOf(network, 4);
    const desktop = memory(record(0, "active"));
    const phone = memory(record(1, "standby")), laptop = memory(record(3, "standby"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const oldD = record(0, "active").d!;
    expect(pendingFrames(desktop.record).map((p) => p.key).sort()).toEqual([slot(1).key, slot(3).key].sort());
    // The remover stops before its first frame: on its next start both are still pending, as stored.
    const restarted = memory(desktop.record);
    expect(pendingFrames(restarted.record)).toHaveLength(2);
    // The phone takes it and its answer is lost (the remover stopped after sending): sent again, the phone only answers.
    const toPhone = pendingFrames(restarted.record).find((p) => p.key === slot(1).key)!.frame;
    expect(await deliver(phone, toPhone)).toBe(true);
    const savedPhone = phone.record.saved;
    expect(await deliver(phone, toPhone)).toBe(true);
    expect(phone.record.saved).toBe(savedPhone);
    restarted.record = { ...amend(restarted.record, acknowledged(restarted.record, slot(1).key, oldD)!), saved: restarted.record.saved + 1 };
    // The laptop: the remover stops after its answer was stored; nothing more is sent to it.
    const toLaptop = pendingFrames(restarted.record)[0];
    expect(toLaptop.key).toBe(slot(3).key);
    expect(await deliver(laptop, toLaptop.frame)).toBe(true);
    restarted.record = { ...amend(restarted.record, acknowledged(restarted.record, slot(3).key, oldD)!), saved: restarted.record.saved + 1 };
    expect(pendingFrames(memory(restarted.record).record)).toEqual([]);
    expect(acknowledged(restarted.record, slot(3).key, oldD)).toBeNull();
    // Both hold the new set; the removed slot is empty everywhere.
    for (const device of [phone, laptop]) expect(device.record).toMatchObject({ state: "standby", d: desktop.record.d, deviceSet: [slot(0), slot(1), null, slot(3)] });
  });

  it("a device seen on a link under the new secret is acknowledged for every earlier set", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    expect(acknowledged(desktop.record, slot(1).key)).not.toBeNull();
    desktop.record = { ...amend(desktop.record, acknowledged(desktop.record, slot(1).key)!), saved: desktop.record.saved + 1 };
    expect(pendingFrames(desktop.record)).toEqual([]);
  });
});

describe("who a moving device believes", () => {
  it("refuses a tombstone and frame the removed device made for itself, signed with its own key", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), phone = memory(record(1, "standby"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    await keeperOf(phone, network, 1).check(false);
    expect(phone.record.state).toBe("moving");
    // The removed tablet still holds the old D: its own tombstone (keeping the phone and itself) and a secret of its own.
    const forgedTomb = await signTombstone(oldKeys, 2, [null, { key: signers[1].publicKey, name: "Phone" }, { key: signers[2].publicKey, name: "Tablet" }, null], sign(2));
    const forged = await setUpdateFrame(oldKeys.address, { d: label(0xee), set: [null, { key: signers[1].publicKey, name: "Phone" }, { key: signers[2].publicKey, name: "Tablet" }], turn: N + 9, rev: 0, tomb: forgedTomb }, signers[2]);
    // The tombstone the phone read does not list the tablet: refused, and no reason to enroll anew.
    expect(checkSetUpdate(phone.record, forged, 1)).toEqual({ kind: "refuse", why: "signer", reenroll: false });
    expect(await deliver(phone, forged)).toBe(false);
    expect(phone.record).toMatchObject({ state: "moving", d: toBase64Url(OLD_D) });
    expect(phone.record.reenroll).toBeUndefined();
    // The same with the real tombstone: still the wrong signer.
    const realTomb = fromBase64Url(desktop.record.earlierSets.at(-1)!.tombstone);
    const relabelled = await setUpdateFrame(oldKeys.address, { d: label(0xee), set: [slot(0), slot(1)].map((s) => ({ key: fromBase64Url(s.key), name: s.name })), turn: N, rev: 0, tomb: realTomb }, signers[2]);
    expect(checkSetUpdate(phone.record, relabelled, 1)).toMatchObject({ kind: "refuse", why: "signer" });
    // A frame whose signature does not verify is refused as well.
    const real = pendingFrames(desktop.record)[0].frame;
    // A signature that fails says nothing about who is believed: refused, and not a reason to enroll anew.
    expect(checkSetUpdate({ ...phone.record, reenroll: undefined }, { ...real, turn: N + 1 }, 1)).toEqual({ kind: "refuse", why: "signature", reenroll: false });
    // The real one, after all that: accepted.
    expect(await deliver(phone, real)).toBe(true);
    expect(phone.record).toMatchObject({ state: "standby", d: desktop.record.d });
    expect(phone.record.reenroll).toBeUndefined();
  });

  it("is not sent to enroll anew by a device the tombstone it read does not list, and may still start a set of its own", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), phone = memory({ ...record(1, "standby"), copy: "frozen" });
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    await keeperOf(phone, network, 1).check(false);
    expect(phone.record).toMatchObject({ state: "moving" });
    expect(phone.record.reenroll).toBeUndefined();
    expect(canStartOwnSet(phone.record)).toBe(true);
    // The desktop is lost before its frame reaches the phone. The removed tablet sends the real tombstone with a set of its own.
    const realTomb = fromBase64Url(desktop.record.earlierSets.at(-1)!.tombstone);
    const tablets = await setUpdateFrame(oldKeys.address, { d: label(0xee), set: [null, { key: signers[1].publicKey, name: "Phone" }, { key: signers[2].publicKey, name: "Tablet" }], turn: N + 1, rev: 0, tomb: realTomb }, signers[2]);
    expect(checkSetUpdate(phone.record, tablets, 1)).toEqual({ kind: "refuse", why: "signer", reenroll: false });
    expect(await deliver(phone, tablets)).toBe(false);
    expect(phone.record.reenroll).toBeUndefined();
    expect(canStartOwnSet(phone.record)).toBe(true);
    // A device that tombstone lists, other than the one it believes (a takeover it missed), still sends it to enroll anew.
    const laptopSet = await setOf(new Network(), 4);
    const kept = memory({ ...laptopSet.record(1, "moving"), tombstone: toBase64Url(await signTombstone(oldKeys, 0, [0, 1, 2, 3].map((i) => ({ key: signers[i].publicKey, name: NAMES[i] })), sign(0))) });
    const byLaptop = await setUpdateFrame(oldKeys.address, { d: label(0xef), set: [0, 1, 2, 3].map((i) => ({ key: signers[i].publicKey, name: NAMES[i] })), turn: N + 1, rev: 0, tomb: fromBase64Url(kept.record.tombstone!) }, signers[3]);
    expect(checkSetUpdate(kept.record, byLaptop, 1)).toEqual({ kind: "refuse", why: "signer", reenroll: true });
  });

  it("whose stored active device is the one removed accepts nothing, and is enrolled anew", async () => {
    const { record } = await setOf(network);
    // The phone was off across a handoff: it last saw the tablet active. The desktop took the turn back and removes the tablet.
    const phone = memory({ ...record(1, "standby"), activeSlot: 2 });
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    expect(await keeperOf(phone, network, 1).check(false)).toMatchObject({ kind: "gated", state: "moving" });
    // The tombstone alone says it: its stored active device is not listed, so nothing can be accepted.
    expect(phone.record.reenroll).toBe(true);
    expect(viewOf(phone.record)).toMatchObject({ state: "moving", reenroll: true });
    const frame = pendingFrames(desktop.record)[0].frame;
    expect(checkSetUpdate(phone.record, frame, 1)).toMatchObject({ kind: "refuse", reenroll: true });
    expect(await deliver(phone, frame)).toBe(false);
    expect(phone.record.state).toBe("moving");
  });

  it("whose stored active device was stolen and then removed refuses that device's own set, against the tombstone it read", async () => {
    const { record } = await setOf(network);
    // The tablet (R) was active and was stolen; the phone (S) was off and last saw the tablet active. The desktop (A)
    // forced a takeover and removed the tablet. The phone reads A's tombstone, which does not list the tablet.
    const phone = memory({ ...record(1, "standby"), activeSlot: 2 });
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    await keeperOf(phone, network, 1).check(false);
    expect(phone.record).toMatchObject({ state: "moving", reenroll: true });
    expect(phone.record.tombstone).toBe(toBase64Url(network.held(oldKeys)!));
    // The tablet still holds the old secret and a link to the phone: its own tombstone listing itself and the phone,
    // its own secret, signed by itself, which is the key the phone's stored record names active.
    const rTomb = await signTombstone(oldKeys, 2, [null, { key: signers[1].publicKey, name: "Phone" }, { key: signers[2].publicKey, name: "Tablet" }, null], sign(2));
    const rSet = [null, { key: signers[1].publicKey, name: "Phone" }, { key: signers[2].publicKey, name: "Tablet" }];
    const forged = await setUpdateFrame(oldKeys.address, { d: label(0xab), set: rSet, turn: N + 7, rev: 0, tomb: rTomb }, signers[2]);
    expect(checkSetUpdate(phone.record, forged, 1)).toEqual({ kind: "refuse", why: "unlisted", reenroll: true });
    expect(await deliver(phone, forged)).toBe(false);
    expect(phone.record).toMatchObject({ state: "moving", d: toBase64Url(OLD_D) });
    // Without the tombstone it read, the frame's own would have let the tablet in: that is what the stored one stops.
    expect(checkSetUpdate({ ...phone.record, tombstone: undefined, reenroll: undefined }, forged, 1)).toMatchObject({ kind: "accept" });
  });

  it("an online standby that never read a handoff is added again: a record the frame carries moves nothing", async () => {
    const { record } = await setOf(network, 4);
    // The tablet was active at turn N; it handed the turn to the desktop (N + 1, a release the tablet signed). The phone
    // was on but did not read meanwhile: it still believes the tablet. The desktop then removes the laptop.
    const tabletAtN = await signTurnPacket(oldKeys, { turn: N, rev: 0, author: 2, active: 2, slots: [0, 1, 2, 3].map((i) => ({ key: signers[i].publicKey, name: NAMES[i] })), instance: label(3).slice(0, 8) }, sign(2));
    const release = await signTurnRelease(oldKeys.address, N + 1, 2, 0, signers[0].publicKey, label(4), sign(2));
    const desktopAtN1 = await signTurnPacket(oldKeys, { turn: N + 1, rev: 0, author: 0, active: 0, slots: [0, 1, 2, 3].map((i) => ({ key: signers[i].publicKey, name: NAMES[i] })), instance: label(5).slice(0, 8), release }, sign(0));
    network.of(oldKeys.identity.pubKeyZ32).seed(desktopAtN1);
    const phone = memory({ ...record(1, "standby"), activeSlot: 2, turn: N, rev: 0, turnPacket: toBase64Url(tabletAtN), seenSequence: undefined });
    const desktop = memory({ ...record(0, "active"), turn: N + 1, rev: 0, turnPacket: toBase64Url(desktopAtN1), seenSequence: undefined });
    await moveSet(ports(desktop, network), { remove: slot(3).key });
    const frame = pendingFrames(desktop.record).find((p) => p.key === slot(1).key)!.frame;
    expect(frame.rec).toBeUndefined();
    // The tombstone hides the desktop's record. A record with a release the tablet signed would show the handoff, but
    // a device the tablet handed the turn to and then removed holds one just as real: no such record moves the phone's
    // belief, as an older build's frame carries it or not. The phone is added again, as after a takeover it missed.
    expect(await keeperOf(phone, network, 1).check(false)).toMatchObject({ kind: "gated", state: "moving" });
    expect(checkSetUpdate(phone.record, { ...frame, rec: toBase64Url(desktopAtN1) }, 1)).toEqual({ kind: "refuse", why: "signer", reenroll: true });
    expect(await deliver(phone, frame)).toBe(false);
    expect(phone.record).toMatchObject({ state: "moving", d: toBase64Url(OLD_D), activeSlot: 2, reenroll: true });
  });

  it("a device the stored active device once handed the turn to, and removed since, cannot take a standby that missed both", async () => {
    const { record } = await setOf(network);
    // The desktop handed the turn to the tablet at N + 1 (a release the desktop signed), took it back and removed the
    // tablet. The phone read none of it: it holds the desktop's record at N and believes the desktop.
    const release = await signTurnRelease(oldKeys.address, N + 1, 0, 2, signers[2].publicKey, label(4), sign(0));
    const tabletAtN1 = await signTurnPacket(oldKeys, { turn: N + 1, rev: 0, author: 2, active: 2, slots: [0, 1, 2, 3].map((i) => (i < 3 ? { key: signers[i].publicKey, name: NAMES[i] } : null)), instance: label(5).slice(0, 8), release }, sign(2));
    const desktop = memory({ ...record(0, "active"), turn: N + 2 });
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    // The tablet still holds the old D: a tombstone of its own listing the phone and itself, a set of its own, and its
    // old record with the desktop's real release.
    const tSet = [null, { key: signers[1].publicKey, name: "Phone" }, { key: signers[2].publicKey, name: "Tablet" }];
    const tTomb = await signTombstone(oldKeys, 2, [...tSet, null], sign(2));
    const forged = await setUpdateFrame(oldKeys.address, { d: label(0xee), set: tSet, turn: N + 1, rev: 0, tomb: tTomb, rec: tabletAtN1 }, signers[2]);
    // A standby that read no tombstone yet, and a moving one that read the tablet's in place of the desktop's: refused.
    const phone = record(1, "standby");
    expect(checkSetUpdate(phone, forged, 1)).toMatchObject({ kind: "refuse", why: "signer" });
    const moving = memory({ ...record(1, "moving"), tombstone: toBase64Url(tTomb) });
    expect(checkSetUpdate(moving.record, forged, 1)).toEqual({ kind: "refuse", why: "signer", reenroll: true });
    expect(await deliver(moving, forged)).toBe(false);
    expect(moving.record).toMatchObject({ state: "moving", d: toBase64Url(OLD_D), activeSlot: 0, deviceSet: record(1, "standby").deviceSet });
    // The desktop's own frame still takes it.
    expect(await deliver(memory(phone), pendingFrames(desktop.record)[0].frame)).toBe(true);
  });

  it("goes to removed on a valid tombstone that no longer lists it, in a frame the device it believes signed", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), tablet = memory(record(2, "standby"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const frame = pendingFrames(desktop.record)[0].frame;
    expect(checkSetUpdate(tablet.record, frame, 1)).toMatchObject({ kind: "refuse", why: "removed" });
    await deliver(tablet, frame);
    expect(tablet.record.state).toBe("removed");
  });

  it("a device that was off is not removed by the removed device's tombstone: it waits, and takes the remover's frame", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), phone = memory(record(1, "standby"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    // The removed tablet still holds the old secret: a tombstone of its own, listing the desktop and itself, counts there.
    const rTomb = await signTombstone(oldKeys, 2, [{ key: signers[0].publicKey, name: "Desktop" }, null, { key: signers[2].publicKey, name: "Tablet" }, null], sign(2), { instance: new Uint8Array(8) });
    network.of(oldKeys.identity.pubKeyZ32).seed(rTomb);
    expect(await keeperOf(phone, network, 1).check(false)).toMatchObject({ kind: "gated", state: "moving" });
    // A tombstone it does not believe and that does not list it may be the real one of a move it missed (no frame ever
    // comes then): it is offered Add this device until the desktop's frame arrives.
    expect(phone.record.reenroll).toBe(true);
    // The tablet's frame for it (its tombstone, signed by itself) ends nothing either.
    const forged = await setUpdateFrame(oldKeys.address, { d: label(0xee), set: [slot(0), slot(2)].map((s) => ({ key: fromBase64Url(s.key), name: s.name })), turn: N + 9, rev: 0, tomb: rTomb }, signers[2]);
    expect(checkSetUpdate(phone.record, forged, 1)).toMatchObject({ kind: "refuse", why: "signer" });
    expect(await deliver(phone, forged)).toBe(false);
    expect(phone.record.state).toBe("moving");
    // The desktop's frame: accepted.
    expect(await deliver(phone, pendingFrames(desktop.record)[0].frame)).toBe(true);
    expect(phone.record).toMatchObject({ state: "standby", d: desktop.record.d, activeSlot: 0 });
    expect(phone.record.reenroll).toBeUndefined();
  });

  /**
   * The profile moved from the desktop to the phone while the tablet was off (a handoff the desktop released, or a
   * forced takeover), then the phone removed the tablet. The tablet still believes the desktop: the phone's tombstone
   * does not end it, no frame is for it, and the desktop signs nothing any more.
   */
  async function offAcrossMove(how: "handoff" | "takeover", readBetween: boolean) {
    const { record } = await setOf(network);
    const tablet = memory(record(2, "standby"));
    const release = how === "handoff" ? await signTurnRelease(oldKeys.address, N + 1, 0, 1, signers[1].publicKey, label(7), sign(0)) : undefined;
    const phoneAtN1 = await signTurnPacket(oldKeys, { turn: N + 1, rev: 0, author: 1, active: 1, slots: [0, 1, 2, 3].map((i) => (i < 3 ? { key: signers[i].publicKey, name: NAMES[i] } : null)), instance: label(8).slice(0, 8), ...(release ? { release } : {}) }, sign(1));
    network.of(oldKeys.identity.pubKeyZ32).seed(phoneAtN1);
    if (readBetween) expect(await keeperOf(tablet, network, 2).check(false)).toMatchObject({ kind: "show", screen: "active-on", device: "Phone" });
    const phone = memory({ ...record(1, "active"), activeSlot: 1, turn: N + 1, rev: 0, turnPacket: toBase64Url(phoneAtN1), seenSequence: undefined });
    await moveSet({ ...ports(phone, network), signer: signers[1] }, { remove: slot(2).key });
    expect(pendingFrames(phone.record).map((p) => p.key)).toEqual([slot(0).key]);
    return { tablet, phone };
  }

  for (const how of ["handoff", "takeover"] as const) {
    it(`a device off across a ${how} and then removed by the new active device is offered Add this device, not left moving for good`, async () => {
      const { tablet } = await offAcrossMove(how, false);
      expect(await keeperOf(tablet, network, 2).check(false)).toMatchObject({ kind: "gated", state: "moving" });
      expect(tablet.record).toMatchObject({ state: "moving", activeSlot: 0, reenroll: true });
      expect(viewOf(tablet.record)).toMatchObject({ state: "moving", reenroll: true });
      // Read again, it stays so.
      for (let i = 0; i < 2; i++) expect(await keeperOf(tablet, network, 2).check(false)).toMatchObject({ kind: "stay", awaits: "set-update" });
      expect(tablet.record).toMatchObject({ state: "moving", reenroll: true });
      // One already left moving without it (an earlier version) gets it at its next read.
      await tablet.amend("ghostly", { reenroll: undefined });
      await keeperOf(tablet, network, 2).check(false);
      expect(tablet.record).toMatchObject({ state: "moving", reenroll: true });
    });

    it(`a device that read the ${how} before it was removed reads removed`, async () => {
      const { tablet } = await offAcrossMove(how, true);
      expect(await keeperOf(tablet, network, 2).check(false)).toMatchObject({ kind: "gated", state: "removed" });
      expect(viewOf(tablet.record)).toMatchObject({ state: "removed", activeDevice: "Phone" });
    });
  }

  it("a tombstone a standby forged ends nobody: the device it does not list is offered Add this device, and the believed device's frame still takes it back", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), tablet = memory(record(2, "standby"));
    // The phone, a stolen standby, closes the old address with a tombstone listing the desktop and itself.
    const pTomb = await signTombstone(oldKeys, 1, [{ key: signers[0].publicKey, name: "Desktop" }, { key: signers[1].publicKey, name: "Phone" }, null, null], sign(1));
    network.of(oldKeys.identity.pubKeyZ32).seed(pTomb);
    expect(await keeperOf(tablet, network, 2).check(false)).toMatchObject({ kind: "gated", state: "moving" });
    expect(tablet.record).toMatchObject({ state: "moving", reenroll: true });
    // A set-update the desktop signs (it removes the phone): accepted, and the offer is gone.
    const pending = await planSetMove(desktop.record, signers[0], { remove: slot(1).key });
    const frame = JSON.parse(pending.patch.earlierSets!.at(-1)!.setUpdate) as DeviceFrame;
    expect(await deliver(tablet, frame)).toBe(true);
    expect(tablet.record).toMatchObject({ state: "standby", d: pending.patch.d });
    expect(tablet.record.reenroll).toBeUndefined();
  });

  it("the device that was active, closed by another slot's tombstone, is not ended or sent to enroll anew by that slot's frame", async () => {
    const { record } = await setOf(network);
    // The phone, a stolen standby, closes the address with a tombstone listing itself, and sends the desktop a frame.
    const desktop = memory({ ...record(0, "active"), verifier: { v: 1, setup: "c2V0dXA", record: "cmVjb3Jk" } });
    const pTomb = await signTombstone(oldKeys, 1, [null, { key: signers[1].publicKey, name: "Phone" }, null, null], sign(1));
    network.of(oldKeys.identity.pubKeyZ32).seed(pTomb);
    expect(await keeperOf(desktop, network, 0).check(true)).toMatchObject({ kind: "gated", state: "moving" });
    expect(desktop.record).toMatchObject({ state: "moving", copy: "frozen" });
    const frame = await setUpdateFrame(oldKeys.address, { d: label(0xee), set: [null, { key: signers[1].publicKey, name: "Phone" }], turn: N + 9, rev: 0, tomb: pTomb }, signers[1]);
    expect(checkSetUpdate(desktop.record, frame, 1)).toEqual({ kind: "refuse", why: "signer", reenroll: false });
    expect(await deliver(desktop, frame)).toBe(false);
    expect(desktop.record.state).toBe("moving");
    expect(desktop.record.reenroll).toBeUndefined();
  });

  it("a replaced device takes the frame through moving, and keeps its frozen copy", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active")), phone = memory({ ...record(1, "superseded"), copy: "frozen" });
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    expect(await deliver(phone, pendingFrames(desktop.record)[0].frame)).toBe(true);
    expect(phone.record).toMatchObject({ state: "standby", copy: "frozen", d: desktop.record.d });
  });

  it("refuses in any state that takes no frame, and a frame of another address", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const frame = pendingFrames(desktop.record)[0].frame;
    for (const state of ["active", "releasing", "taking", "removed"] as const) expect(checkSetUpdate(record(1, state), frame, 1)).toMatchObject({ kind: "refuse", why: "state" });
    const elsewhere = { ...record(1, "standby"), d: toBase64Url(label(0x55)) };
    expect(checkSetUpdate(elsewhere, frame, 1)).toMatchObject({ kind: "refuse", why: "tombstone" });
    expect(checkSetUpdate(record(1, "standby"), { t: "set-update" }, 1)).toMatchObject({ kind: "refuse", why: "malformed" });
  });

  it("forwards the frame it took, unchanged, to the other devices that stay", async () => {
    const { record } = await setOf(network, 4);
    const desktop = memory(record(0, "active")), phone = memory(record(1, "standby")), laptop = memory(record(3, "standby"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const frame = pendingFrames(desktop.record).find((p) => p.key === slot(1).key)!.frame;
    await deliver(phone, frame);
    // The phone keeps the frame for the laptop (never for the remover or itself), and hands it over as it was signed.
    const forwarded = pendingFrames(phone.record);
    expect(forwarded.map((p) => p.key)).toEqual([slot(3).key]);
    expect(forwarded[0].frame).toEqual(frame);
    await keeperOf(laptop, network, 3).check(false);
    expect(await deliver(laptop, forwarded[0].frame)).toBe(true);
    expect(laptop.record).toMatchObject({ state: "standby", d: desktop.record.d, activeSlot: 0 });
  });
});

describe("New device secret", () => {
  it("is due by itself when a grant never finished, and moves the set with nobody removed: the grant is dropped and its slot is free", async () => {
    const stranger = seedSigner(label(99));
    const { record } = await setOf(network, 2, { unfinishedGrants: [{ key: toBase64Url(stranger.publicKey), name: "Tablet", at: 1 }] });
    const desktop = memory(record(0, "active"));
    expect(newDeviceSecretDue(desktop.record)).toEqual({ why: "unfinished-grant", keys: [toBase64Url(stranger.publicKey)] });
    await moveSet(ports(desktop, network));
    expect(desktop.record.unfinishedGrants).toBeUndefined();
    expect(newDeviceSecretDue(desktop.record)).toBeNull();
    expect(desktop.record.deviceSet).toEqual([slot(0), slot(1), null, null]);
    // The tombstone keeps every listed device; the device that never finished is not listed: it reads removed.
    const tomb = opened(oldKeys, network.held(oldKeys));
    expect(tomb.slots.map((s) => s && toBase64Url(s.key))).toEqual([slot(0).key, slot(1).key, null, null]);
    const grantee = memory({ ...firstRecord("ghostly", "standby", { turn: N, d: toBase64Url(OLD_D), deviceSet: [slot(0), slot(1), { key: toBase64Url(stranger.publicKey), name: "Tablet" }], ownSlot: 2, activeSlot: 0 }), saved: 1 });
    const outcome = await new TurnKeeper({ profile: "ghostly", network, store: grantee, signer: (bytes) => stranger.sign(bytes), sleep: async () => {} }).check(false);
    expect(outcome).toMatchObject({ kind: "gated", state: "removed" });
    // The slot the grant was given is free for the next device added, and nobody who holds the old secret can claim it.
    expect(desktop.record.deviceSet.indexOf(null)).toBe(2);
    // The phone stays: it gets the frame.
    expect(pendingFrames(desktop.record).map((p) => p.key)).toEqual([slot(1).key]);
  });

  it("is offered after a forced takeover, and making it answers the offer", async () => {
    const { record } = await setOf(network, 2, { secretOffer: { why: "takeover", at: 1, device: "Phone" } });
    const desktop = memory(record(0, "active"));
    expect(newDeviceSecretDue(desktop.record)).toEqual({ why: "takeover", keys: [] });
    await moveSet(ports(desktop, network));
    expect(desktop.record.secretOffer).toBeUndefined();
  });

  it("a device off across two moves gets the newest secret over the oldest tombstone", async () => {
    const { record } = await setOf(network, 4);
    const desktop = memory(record(0, "active")), laptop = memory(record(3, "standby"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const firstD = desktop.record.d;
    await moveSet(ports(desktop, network), { remove: slot(1).key });
    expect(desktop.record.d).not.toBe(firstD);
    // The frame waiting for the laptop under the oldest secret now carries the newest one.
    const toLaptop = pendingFrames(desktop.record).filter((p) => p.key === slot(3).key);
    expect(toLaptop.map((p) => p.d).sort()).toEqual([firstD!, record(0, "active").d!].sort());
    const oldest = toLaptop.find((p) => p.d === record(0, "active").d)!;
    expect(await deliver(laptop, oldest.frame)).toBe(true);
    expect(laptop.record).toMatchObject({ state: "standby", d: desktop.record.d, deviceSet: [slot(0), null, null, slot(3)] });
    // The phone, removed by the second move, is in no list.
    expect(pendingFrames(desktop.record).some((p) => p.key === slot(1).key)).toBe(false);
  });

  it("an ack stored while the next move signs its plan is kept", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const first = record(0, "active").d!;
    // The phone's set-ack for the first move lands after the second move read the record, before its write.
    const base = ports(desktop, network);
    let acked = false;
    await moveSet({
      ...base,
      amend: async (patch) => {
        if (!acked) { acked = true; await desktop.amend("ghostly", acknowledged(desktop.record, slot(1).key, first)!); }
        return base.amend(patch);
      },
    });
    expect(desktop.record.earlierSets.find((set) => set.d === first)!.pending).toEqual([]);
    expect(pendingFrames(desktop.record).filter((p) => p.key === slot(1).key).map((p) => p.d)).not.toContain(first);
  });

  it("a move whose plan was signed while another move was stored, or the turn was taken, writes nothing and is refused", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    const base = ports(desktop, network);
    // Another move lands between this move's read and its write: it stays, with its own earlier set.
    let raced = false;
    const stale = moveSet({ ...base, amend: async (patch) => { if (!raced) { raced = true; await moveSet(base); } return base.amend(patch); } }, { remove: slot(2).key });
    await expect(stale).rejects.toThrow(/remove-state/);
    const newer = desktop.record.d;
    expect(newer).not.toBe(record(0, "active").d);
    expect(desktop.record.deviceSet.some((s) => s?.key === slot(2).key)).toBe(true);
    expect(desktop.record.earlierSets.map((set) => set.d)).toEqual([record(0, "active").d]);
    // The turn is taken elsewhere (superseded) between the read and the write: the secret does not move.
    let taken = false;
    await expect(moveSet({ ...base, amend: async (patch) => { if (!taken) { taken = true; await desktop.move("ghostly", "superseded", {}); } return base.amend(patch); } })).rejects.toThrow(/remove-state/);
    expect(desktop.record).toMatchObject({ state: "superseded", d: newer });
  });

  it("a device off across two moves by two devices, the profile handed over between them, takes the first and is added again", async () => {
    const { record } = await setOf(network, 4);
    const desktop = memory(record(0, "active")), phone = memory(record(1, "standby")), laptop = memory(record(3, "standby"));
    // The desktop removes the tablet; the phone takes the frame, the laptop is off.
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const firstD = desktop.record.d!, d1Keys = keysOf(desktop.record);
    const desktopFrame = pendingFrames(desktop.record).find((p) => p.key === slot(3).key)!.frame;
    expect(await deliver(phone, pendingFrames(desktop.record).find((p) => p.key === slot(1).key)!.frame)).toBe(true);
    // Use here on the phone: turn N + 1 under the new secret, a release the desktop signed. The move carries the
    // desktop's earlier sets, its copy winning.
    const release = await signTurnRelease(d1Keys.address, N + 1, 0, 1, signers[1].publicKey, label(7), sign(0));
    const phoneAtN1 = await signTurnPacket(d1Keys, { turn: N + 1, rev: 0, author: 1, active: 1, slots: desktop.record.deviceSet.map((s) => s && { key: fromBase64Url(s.key), name: s.name }), instance: label(8).slice(0, 8), release }, sign(1));
    network.of(d1Keys.identity.pubKeyZ32).seed(phoneAtN1);
    phone.record = { ...phone.record, state: "active", d: firstD, activeSlot: 1, turn: N + 1, rev: 0, turnPacket: toBase64Url(phoneAtN1), earlierSets: desktop.record.earlierSets };
    // The phone removes the desktop.
    await moveSet({ ...ports(phone, network), signer: signers[1] }, { remove: slot(0).key });
    // The frame the desktop signed goes on as the desktop signed it: the laptop believes the desktop.
    const toLaptop = () => pendingFrames(phone.record).filter((p) => p.key === slot(3).key);
    expect(toLaptop().find((p) => p.d === record(0, "active").d)!.frame).toEqual(desktopFrame);
    // The laptop comes back and takes the desktop's frame: standby in the first new set, believing the desktop.
    expect(await deliver(laptop, toLaptop().find((p) => p.d === record(0, "active").d)!.frame)).toBe(true);
    expect(laptop.record).toMatchObject({ state: "standby", d: firstD, activeSlot: 0 });
    // There it finds the phone's tombstone, which no longer lists the desktop: the phone's frame cannot move it on. The
    // release the desktop signed for the phone does not either, as a device the desktop handed the turn to and later
    // removed holds one just as real. The laptop is added again.
    expect(await keeperOf(laptop, network, 3).check(false)).toMatchObject({ kind: "gated", state: "moving" });
    expect(laptop.record.reenroll).toBe(true);
    const phoneFrame = toLaptop().find((p) => p.d === firstD)!.frame;
    expect(checkSetUpdate(laptop.record, { ...phoneFrame, rec: toBase64Url(phoneAtN1) }, 1)).toEqual({ kind: "refuse", why: "signer", reenroll: true });
    expect(await deliver(laptop, phoneFrame)).toBe(false);
    expect(laptop.record).toMatchObject({ state: "moving", d: firstD });
  });

  it("a device off across two moves with a device added between them still takes the newest secret", async () => {
    const { record } = await setOf(network, 3);
    const desktop = memory(record(0, "active")), phone = memory(record(1, "standby"));
    // The tablet goes; the laptop is added in its slot; then a new device secret. The phone was off all along.
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    await desktop.amend("ghostly", { deviceSet: [slot(0), slot(1), slot(3), null] });
    await moveSet(ports(desktop, network));
    const oldest = pendingFrames(desktop.record).find((p) => p.key === slot(1).key && p.d === record(0, "active").d)!;
    // Its tombstone never listed the laptop: the frame lists only the devices it keeps, and the phone takes it. The
    // laptop is in the turn record the phone reads at the new address.
    expect(await deliver(phone, oldest.frame)).toBe(true);
    expect(phone.record).toMatchObject({ state: "standby", d: desktop.record.d, deviceSet: [slot(0), slot(1), null, null] });
  });
});

describe("the tombstones' hourly put", () => {
  it("stops putting one where another valid tombstone stands, and says so", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    // A device that was left behind started a set of its own: its tombstone at the old address, listing only itself.
    const other = await signTombstone(oldKeys, 1, [null, { key: signers[1].publicKey, name: "Phone" }, null, null], sign(1));
    network.of(oldKeys.identity.pubKeyZ32).seed(other);
    const puts = await putTombstones(network, desktop.record, signers[0].publicKey);
    expect(puts).toEqual([{ d: record(0, "active").d, puts: [], foreign: true }]);
    const report = await resumeSetMove(ports(desktop, network));
    expect(report.record.earlierSets[0].foreign).toBe(true);
    expect(network.held(oldKeys)).toEqual(other);
    // Marked, it is skipped from then on.
    expect(await putTombstones(network, report.record, signers[0].publicKey)).toEqual([]);
  });

  it("a run that read the record before a newer move marks the foreign set without dropping that move's set", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    const other = await signTombstone(oldKeys, 1, [null, { key: signers[1].publicKey, name: "Phone" }, null, null], sign(1));
    network.of(oldKeys.identity.pubKeyZ32).seed(other);
    // The hourly run reads the record, then its read at the old address is held while a new device secret is stored.
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), atGate = new Promise<void>((resolve) => { reached = resolve; });
    let held = false;
    const slow: TurnNetwork = {
      turnRead: async (z32) => {
        if (z32 === oldKeys.identity.pubKeyZ32 && !held) { held = true; reached(); await gate; }
        return network.turnRead(z32);
      },
      turnPut: (z32, payload, conditions) => network.turnPut(z32, payload, conditions),
    };
    const hourly = resumeSetMove(ports(desktop, slow), desktop.record);
    await atGate;
    await moveSet(ports(desktop, network));
    const newer = desktop.record.earlierSets.at(-1)!;
    release();
    await hourly;
    expect(desktop.record.earlierSets).toHaveLength(2);
    expect(desktop.record.earlierSets[0].foreign).toBe(true);
    expect(newer.foreign).toBeUndefined();
    expect(desktop.record.earlierSets[1]).toEqual(newer);
    expect(pendingFrames(desktop.record).map((p) => p.key)).toContain(slot(1).key);
  });

  it("a foreign tombstone at one old address marks only that set, through the moves after it", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    await moveSet(ports(desktop, network), { remove: slot(2).key });
    network.of(oldKeys.identity.pubKeyZ32).seed(await signTombstone(oldKeys, 1, [null, { key: signers[1].publicKey, name: "Phone" }, null, null], sign(1)));
    await moveSet(ports(desktop, network));
    await moveSet(ports(desktop, network));
    await resumeSetMove(ports(desktop, network));
    expect(desktop.record.earlierSets.map((set) => !!set.foreign)).toEqual([true, false, false]);
    for (const set of desktop.record.earlierSets.slice(1)) expect(toBase64Url(network.held(turnKeys(fromBase64Url(set.d)))!)).toBe(set.tombstone);
  });

  it("puts nothing when no source answers, and the move stays stored for the next start", async () => {
    const { record } = await setOf(network);
    const desktop = memory(record(0, "active"));
    network.down = true;
    const report = await moveSet(ports(desktop, network), { remove: slot(2).key });
    expect(report.turnPut).toEqual([]);
    expect(report.tombstones[0].puts).toEqual([]);
    network.down = false;
    await resumeSetMove(ports(desktop, network));
    expect(opened(oldKeys, network.held(oldKeys)).tombstone).toBe(true);
  });
});

describe("the mark of a new address", () => {
  it("starts again with a new secret, and only rises otherwise", async () => {
    const { record } = await setOf(network);
    const active = record(0, "active");
    expect(() => amend(active, { seenSequence: 0 })).toThrow("may only rise");
    expect(amend(active, { seenSequence: 0, d: toBase64Url(label(0x77)), turnPacket: undefined }).seenSequence).toBe(0);
    expect(() => amend(active, { takeovers: -1 as never, d: toBase64Url(label(0x77)) })).toThrow();
  });
});
