// covers: devices.turn.keeper, devices.remove
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  fromBase64Url, readTurnPacket, seedSigner, signTurnPacket, toBase64Url, turnKeys,
  type Signer, type TurnConditions, type TurnSourceAnswer, type TurnSourcePut,
} from "@ghostly/core";
import { resetDeviceGates } from "../src/devices/gate";
import { amend, firstRecord, transition, type DevicePatch, type DeviceRecord, type DeviceSlot, type StoredDeviceState } from "../src/devices/state";
import { amendDevice, closeDevicesDb, moveDevice, readDeviceRecord, setDeviceMirror } from "../src/devices/store";
import { TurnKeeper, type TurnStore } from "../src/devices/turn";
import { FakeTurnNetwork } from "./helpers/turnNetwork";
import { dropDevicesDatabase, putDeviceRecord } from "./helpers/deviceRecord";

/*
 * A standby that reads the turn while a `set-update` (a Remove or New device secret on the active device) moves it to
 * a new device-set secret: the read was of the old address. Its packet must not be stored on the new record, where
 * it is no valid record and every later turn call would throw; the next check reads the new address.
 */

beforeEach(async () => { setDeviceMirror(null); resetDeviceGates(); await closeDevicesDb(); await dropDevicesDatabase(); });

/** One fake network per turn address; a read of `gate`'s address is held until its promise settles. */
class Addresses {
  readonly at = new Map<string, FakeTurnNetwork>();
  gate: { z32: string; wait: Promise<void> } | null = null;
  of(z32: string): FakeTurnNetwork { let n = this.at.get(z32); if (!n) this.at.set(z32, (n = new FakeTurnNetwork())); return n; }
  async turnRead(z32: string): Promise<TurnSourceAnswer[]> {
    const answers = await this.of(z32).turnRead(z32);
    if (this.gate?.z32 === z32) { const { wait } = this.gate; this.gate = null; await wait; }
    return answers;
  }
  turnPut(z32: string, payload: Uint8Array, conditions: TurnConditions): Promise<TurnSourcePut[]> { return this.of(z32).turnPut(z32, payload, conditions); }
}

const label = (n: number) => new Uint8Array(32).fill(n);
const NAMES = ["Desktop", "Phone", "Tablet"];

/**
 * A standby in slot 1 that holds the active device's rev 2 at the old address, where the network holds rev 3 (a
 * rename since): a read it does not know, so `show` keeps it. The new address holds the remover's record of the set
 * the `set-update` names (the tablet removed).
 */
async function setup(seed: number) {
  const signers: Signer[] = [1, 2, 3].map((n) => seedSigner(label(seed + n)));
  const slot = (i: number): DeviceSlot => ({ key: toBase64Url(signers[i].publicKey), name: NAMES[i] });
  const slots = (n: number, names = NAMES) => [0, 1, 2, 3].map((i) => (i < n ? { key: signers[i].publicKey, name: names[i] } : null));
  const oldD = label(seed), oldKeys = turnKeys(oldD);
  const newD = label(seed + 8), newKeys = turnKeys(newD);
  const sign = (keys: typeof oldKeys, rev: number, n: number, names = NAMES, instance = 9) =>
    signTurnPacket(keys, { turn: 4243, rev, author: 0, active: 0, slots: slots(n, names), instance: label(instance).slice(0, 8) }, (b) => signers[0].sign(b));
  const network = new Addresses();
  const rev2 = await sign(oldKeys, 2, 3);
  const rev3 = await sign(oldKeys, 3, 3, ["Desk", "Phone", "Tablet"], 8);
  network.of(oldKeys.identity.pubKeyZ32).seed(rev3);
  const moved = await sign(newKeys, 1, 2, NAMES, 7);
  network.of(newKeys.identity.pubKeyZ32).seed(moved);
  const seen = Number((readTurnPacket(oldKeys, rev2) as { sequence: bigint }).sequence);
  const record: DeviceRecord = {
    ...firstRecord("ghostly", "standby", { turn: 4243, rev: 2, d: toBase64Url(oldD), deviceSet: [0, 1, 2].map(slot), ownSlot: 1, activeSlot: 0, turnPacket: toBase64Url(rev2), seenSequence: seen }),
    saved: 1,
  };
  // What `setUpdate.ts` writes on an accepted frame: the new secret and set, no packet yet, the mark started again.
  const update: DevicePatch = { d: toBase64Url(newD), deviceSet: [slot(0), slot(1), null], turn: 4243, rev: 1, activeSlot: 0, turnPacket: undefined, seenSequence: 0, tombstone: undefined, settle: undefined };
  const keeper = (store?: TurnStore) => new TurnKeeper({ profile: "ghostly", network, ...(store ? { store } : {}), signer: (b) => signers[1].sign(b), now: () => 1_000_000, sleep: async () => {} });
  return { network, record, update, keeper, oldKeys, newKeys, rev3, newD };
}

/** Holds the next read of the old address until the returned function is called. */
function holdRead(s: Awaited<ReturnType<typeof setup>>): () => void {
  let open!: () => void;
  s.network.gate = { z32: s.oldKeys.identity.pubKeyZ32, wait: new Promise<void>((r) => { open = r; }) };
  return () => open();
}

const packetKind = (record: DeviceRecord) => (record.turnPacket ? readTurnPacket(turnKeys(fromBase64Url(record.d!)), fromBase64Url(record.turnPacket)).kind : "none");

describe("a standby's turn read and a set-update", () => {
  it("a set-update taken while the read of the old address is out: no old-address packet is stored, and the next check reads the new address", async () => {
    const s = await setup(0x30);
    await putDeviceRecord(s.record);
    const open = holdRead(s);
    const checking = s.keeper().check(false);
    await new Promise((r) => setTimeout(r, 10));
    await amendDevice("ghostly", s.update);
    open();
    const outcome = await checking;
    expect(outcome.kind).toBe("wait");
    // The record is as the set-update wrote it: the new secret, no packet, the mark started again.
    let record = (await readDeviceRecord("ghostly"))!;
    expect(record.d).toBe(toBase64Url(s.newD));
    expect(record.turnPacket).toBeUndefined();
    expect(record.seenSequence).toBe(0);
    expect(record.rev).toBe(1);
    expect(record.deviceSet.filter(Boolean)).toHaveLength(2);

    const next = await s.keeper().check(false);
    expect(next).toMatchObject({ kind: "show", screen: "active-on", device: "Desktop" });
    expect(s.network.of(s.newKeys.identity.pubKeyZ32).reads()).toBe(1);
    record = (await readDeviceRecord("ghostly"))!;
    expect(packetKind(record)).toBe("valid");
    expect(record.rev).toBe(1);
    // And every turn call after it works.
    await expect(s.keeper().check(false)).resolves.toMatchObject({ kind: "show" });
    await expect(s.keeper().read()).resolves.toMatchObject({ good: true });
  });

  it("a set-update that lands after the keeper looked at the record and before its write runs: the write checks the secret itself", async () => {
    const s = await setup(0x40);
    let record = s.record;
    let pending: DevicePatch | null = s.update;
    const write = (next: DeviceRecord) => (record = { ...next, saved: record.saved + 1 });
    const store: TurnStore = {
      read: async () => record,
      amend: async (_p, patch, ifSecret) => {
        // The set-update's write was queued ahead of the one that stores the packet.
        if (pending && "turnPacket" in patch) { write(amend(record, pending)); pending = null; }
        return ifSecret !== undefined && record.d !== ifSecret ? record : write(amend(record, patch));
      },
      move: async (p, to: StoredDeviceState, patch: DevicePatch = {}) => write(transition(record, p, to, patch)),
    };
    const outcome = await s.keeper(store).check(false);
    expect(pending).toBeNull();
    expect(outcome.kind).toBe("wait");
    expect(record.d).toBe(toBase64Url(s.newD));
    expect(record.turnPacket).toBeUndefined();
    await expect(s.keeper(store).check(false)).resolves.toMatchObject({ kind: "show", screen: "active-on", device: "Desktop" });
    expect(packetKind(record)).toBe("valid");
  });

  it("a set-update that lands behind the read's look at the record and before its mark is stored: neither the mark nor the packet is kept on the new record", async () => {
    const s = await setup(0x48);
    let record = s.record;
    let pending: DevicePatch | null = s.update;
    const write = (next: DeviceRecord) => (record = { ...next, saved: record.saved + 1 });
    const store: TurnStore = {
      read: async () => record,
      amend: async (_p, patch, ifSecret) => {
        // The set-update's write was queued ahead of the one that stores the mark of the read.
        if (pending && "seenSequence" in patch) { write(amend(record, pending)); pending = null; }
        return ifSecret !== undefined && record.d !== ifSecret ? record : write(amend(record, patch));
      },
      move: async (p, to: StoredDeviceState, patch: DevicePatch = {}) => write(transition(record, p, to, patch)),
    };
    const outcome = await s.keeper(store).check(false);
    expect(pending).toBeNull();
    expect(outcome.kind).toBe("wait");
    // The record is as the set-update wrote it: the new secret, no packet, the mark started again.
    expect(record.d).toBe(toBase64Url(s.newD));
    expect(record.turnPacket).toBeUndefined();
    expect(record.seenSequence).toBe(0);
    await expect(s.keeper(store).check(false)).resolves.toMatchObject({ kind: "show", screen: "active-on", device: "Desktop" });
    expect(packetKind(record)).toBe("valid");
    await expect(s.keeper(store).read()).resolves.toMatchObject({ good: true });
  });

  it("a forced takeover whose read of the old address is out when a set-update is taken: nothing is put, it stays standby", async () => {
    const s = await setup(0x60);
    await putDeviceRecord(s.record);
    const open = holdRead(s);
    const raising = s.keeper().raise();
    await new Promise((r) => setTimeout(r, 10));
    await amendDevice("ghostly", s.update);
    open();
    const outcome = await raising;
    expect(outcome?.kind).toBe("wait");
    // No takeover record went out at the old address, and the record is as the set-update wrote it.
    expect(s.network.of(s.oldKeys.identity.pubKeyZ32).puts()).toHaveLength(0);
    const record = (await readDeviceRecord("ghostly"))!;
    expect(record.state).toBe("standby");
    expect(record.handoff).toBeUndefined();
    expect(record.d).toBe(toBase64Url(s.newD));
    expect(record.turnPacket).toBeUndefined();
    // And the next check reads the new address.
    await expect(s.keeper().check(false)).resolves.toMatchObject({ kind: "show", screen: "active-on", device: "Desktop" });
    expect(packetKind((await readDeviceRecord("ghostly"))!)).toBe("valid");
  });

  it("a forced takeover whose write runs behind a set-update: the write checks the secret, and the device is standby", async () => {
    const s = await setup(0x70);
    let record = s.record;
    let pending: DevicePatch | null = s.update;
    const write = (next: DeviceRecord) => (record = { ...next, saved: record.saved + 1 });
    const store: TurnStore = {
      read: async () => record,
      amend: async (_p, patch, ifSecret) => {
        if (pending && "turnPacket" in patch) { write(amend(record, pending)); pending = null; }
        return ifSecret !== undefined && record.d !== ifSecret ? record : write(amend(record, patch));
      },
      move: async (p, to: StoredDeviceState, patch: DevicePatch = {}) => write(transition(record, p, to, patch)),
    };
    const outcome = await s.keeper(store).raise();
    expect(pending).toBeNull();
    expect(outcome?.kind).toBe("wait");
    expect(s.network.of(s.oldKeys.identity.pubKeyZ32).puts()).toHaveLength(0);
    expect(record.state).toBe("standby");
    expect(record.handoff).toBeUndefined();
    expect(record.d).toBe(toBase64Url(s.newD));
    expect(record.turnPacket).toBeUndefined();
  });

  it("a forced takeover whose move to taking lands behind a set-update: the secret is checked on the record that move wrote", async () => {
    const s = await setup(0x90);
    let record = s.record;
    let pending: DevicePatch | null = s.update;
    const write = (next: DeviceRecord) => (record = { ...next, saved: record.saved + 1 });
    const store: TurnStore = {
      read: async () => record,
      amend: async (_p, patch, ifSecret) => (ifSecret !== undefined && record.d !== ifSecret ? record : write(amend(record, patch))),
      move: async (p, to: StoredDeviceState, patch: DevicePatch = {}) => {
        // The set-update's write was queued ahead of the move, after any read the keeper made.
        if (pending && to === "taking") { write(amend(record, pending)); pending = null; }
        return write(transition(record, p, to, patch));
      },
    };
    expect((await s.keeper(store).raise())?.kind).toBe("wait");
    expect(s.network.of(s.oldKeys.identity.pubKeyZ32).puts()).toHaveLength(0);
    expect(record.state).toBe("standby");
    expect(record.d).toBe(toBase64Url(s.newD));
    expect(record.turnPacket).toBeUndefined();
  });

  it("a replaced device's forced takeover whose read is out when a set-update is taken: it is standby in the new set, not superseded", async () => {
    const s = await setup(0x80);
    await putDeviceRecord({ ...s.record, state: "superseded" });
    const open = holdRead(s);
    const raising = s.keeper().raise();
    await new Promise((r) => setTimeout(r, 10));
    // As `links.ts` takes it on a replaced device: `moving` first, then `standby` with the new secret.
    await moveDevice("ghostly", "moving", {});
    await moveDevice("ghostly", "standby", s.update);
    open();
    expect((await raising)?.kind).toBe("wait");
    const record = (await readDeviceRecord("ghostly"))!;
    expect(record.state).toBe("standby");
    expect(record.handoff).toBeUndefined();
    expect(record.d).toBe(toBase64Url(s.newD));
    expect(s.network.of(s.oldKeys.identity.pubKeyZ32).puts()).toHaveLength(0);
  });

  it("with no set-update, a standby keeps the record it read, as before", async () => {
    const s = await setup(0x50);
    await putDeviceRecord(s.record);
    const outcome = await s.keeper().check(false);
    expect(outcome).toMatchObject({ kind: "show", screen: "active-on", device: "Desk" });
    const record = (await readDeviceRecord("ghostly"))!;
    expect(record.d).toBe(s.record.d);
    expect(record.rev).toBe(3);
    expect(record.turnPacket).toBe(toBase64Url(s.rev3));
    expect(packetKind(record)).toBe("valid");
    expect(s.network.of(s.newKeys.identity.pubKeyZ32).reads()).toBe(0);
  });
});
