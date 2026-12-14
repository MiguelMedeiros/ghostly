import { beforeEach, describe, expect, it } from "vitest";
import { fromBase64Url, identityFromSeed, readSetUpdate, readTurnPacket, seedSigner, sign, signTombstone, signTurnPacket, signTurnRelease, toBase64Url, turnInstance, turnKeys, turnStatedVerifier, turnVerifierMark, TURN_SETTLE_MS, type Identity, type TurnRecord } from "@ghostly/core";
import { amend, firstRecord, transition, type DevicePatch, type DeviceRecord, type StoredDeviceState } from "../src/devices/state";
import { TurnKeeper, takeoverTurn, type TurnStore } from "../src/devices/turn";
import { TakeoverRefusal, canTakeOver, forceTakeover, takeoverTarget, verifierStands } from "../src/devices/takeover";
import { planSetMove } from "../src/devices/remove";
import { FakeTurnNetwork } from "./helpers/turnNetwork";
// covers: devices.takeover, devices.turn.keeper

/*
 * A forced takeover (WISP 06 § Forced takeover): the lock password and the lost device's name, the turn above every turn
 * the device knows (a releaser above its own release), the settle wait, the counters raised with `active`. Two devices
 * forcing at once end with one active; the old active device coming back mid-take stops; a wrong password, a device
 * with no copy, a locked-out device: nothing is written to the turn, and the active device goes on.
 */

const D = new Uint8Array(32).fill(0xd6);
const keys = turnKeys(D);
const devices: Identity[] = [1, 2, 3].map((n) => identityFromSeed(new Uint8Array(32).fill(n + 40)));
const NAMES = ["Desktop", "Phone", "Laptop"];
const deviceSet = () => devices.map((device, i) => ({ key: toBase64Url(device.publicKey), name: NAMES[i] }));
const slots = () => [...devices.map((device, i) => ({ key: device.publicKey, name: NAMES[i] })), null];
const N = 900;
const PASSWORD = "correct horse battery";
const VERIFIER = { v: 1 as const, setup: "c2V0dXA", record: "cmVjb3Jk" };

function memoryStore(initial: DeviceRecord): TurnStore & { record: DeviceRecord; writes: number } {
  const store = {
    record: initial, writes: 0,
    read: async () => store.record,
    amend: async (_profile: string, patch: DevicePatch) => { store.writes++; return (store.record = { ...amend(store.record, patch), saved: store.record.saved + 1 }); },
    move: async (profile: string, to: StoredDeviceState, patch: DevicePatch = {}) => { store.writes++; return (store.record = { ...transition(store.record, profile, to, patch), saved: store.record.saved + 1 }); },
  };
  return store;
}

const clock = { t: 9_000_000, onSleep: undefined as (() => Promise<void>) | undefined };
beforeEach(() => { clock.t = 9_000_000; clock.onSleep = undefined; });

async function packet(turn: number, rev: number, author: number): Promise<Uint8Array> {
  return signTurnPacket(keys, { turn, rev, author, active: author, slots: slots(), instance: new Uint8Array(8).fill(author + 1) }, (bytes) => sign(bytes, devices[author].seed));
}
/** The desktop's record as an app that states the profile's verifier writes it (null: the profile has none). */
async function stating(turn: number, rev: number, author: number, verifier: typeof VERIFIER | null): Promise<Uint8Array> {
  return signTurnPacket(keys, { turn, rev, author, active: author, slots: slots(), instance: turnInstance(turnVerifierMark(verifier)) }, (bytes) => sign(bytes, devices[author].seed));
}
const CHANGED = { v: 1 as const, setup: "bmV3LXNldHVw", record: "bmV3LXJlY29yZA" };
const opened = (payload: Uint8Array | null): TurnRecord => {
  const read = readTurnPacket(keys, payload!);
  if (read.kind !== "valid") throw new Error(read.kind);
  return read.record;
};

/** A device in `slot` with the record of turn `N` (the desktop's), in `state`. */
async function device(network: FakeTurnNetwork, slot: number, state: StoredDeviceState, patch: DevicePatch = {}) {
  const stored = await packet(N, 0, 0);
  const base = firstRecord("ghostly", "standby", { turn: N, d: toBase64Url(D), deviceSet: deviceSet(), ownSlot: slot, activeSlot: 0, turnPacket: toBase64Url(stored), copy: "frozen", verifier: VERIFIER, ...patch });
  const record = state === "standby" ? base : state === "active" ? { ...base, state: "active" as const, activeSlot: slot } : { ...base, state };
  const store = memoryStore({ ...record, saved: 1 });
  const keeper = new TurnKeeper({
    profile: "ghostly", network, store, signer: (bytes) => sign(bytes, devices[slot].seed), now: () => clock.t,
    sleep: async (ms) => { await clock.onSleep?.(); clock.t += ms; },
  });
  return { keeper, store, stored };
}

const ports = (store: ReturnType<typeof memoryStore>, keeper: TurnKeeper | null, proves = async (_v: unknown, p: string) => p === PASSWORD) => ({
  read: () => store.read(), amend: (patch: DevicePatch) => store.amend("ghostly", patch), proves, keeper: async () => keeper, now: () => clock.t,
});

describe("the turn of a forced takeover", () => {
  it("is one above the highest the device knows: read, stored, or released", () => {
    expect(takeoverTurn({ turn: N, releasedTurn: undefined }, { record: null })).toBe(N + 1);
    expect(takeoverTurn({ turn: N, releasedTurn: undefined }, { record: { turn: N + 4 } as TurnRecord })).toBe(N + 5);
    // A releaser that released N + 1 and takes the profile back: N + 2, above its taker's release.
    expect(takeoverTurn({ turn: N, releasedTurn: N + 1 }, { record: { turn: N } as TurnRecord })).toBe(N + 2);
  });
});

describe("a forced takeover through the turn keeper", () => {
  let network: FakeTurnNetwork;
  beforeEach(() => { network = new FakeTurnNetwork(); });

  it("takes the turn above the active device's, waits T, starts, and writes active with the raise and one more takeover", async () => {
    const phone = await device(network, 1, "standby");
    network.seed(phone.stored);
    const slept: number[] = [];
    clock.onSleep = async () => { slept.push(clock.t); };
    const outcome = await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "desktop" });
    expect(outcome.kind).toBe("start");
    expect(slept).toHaveLength(1);
    const record = opened(network.source("dht").held);
    expect({ turn: record.turn, author: record.author, active: record.active, release: record.release }).toEqual({ turn: N + 1, author: 1, active: 1, release: undefined });
    expect(phone.store.record).toMatchObject({ state: "active", takeovers: 1, raise: { why: "takeover", takeovers: 1 } });
    expect(phone.store.record.copy).toBeUndefined();
    expect(phone.store.record.handoff).toBeUndefined();
    // The offer of a new device secret keeps the device that stopped by its key: names change, and two may be the same.
    expect(phone.store.record.secretOffer).toMatchObject({ why: "takeover", key: toBase64Url(devices[0].publicKey), device: "Desktop" });
  });

  it("takes the name as the person sees and types it: a character that draws nothing is not asked for", async () => {
    // A record stored by a build that kept a joiner where it joins nothing, or a filler that shows as nothing.
    for (const stored of ["Desktop‍", "‍Desktop", "Desk‌top", "Desktop️", "Desktopㅤ"]) {
      const net = new FakeTurnNetwork();
      const phone = await device(net, 1, "standby", { deviceSet: deviceSet().map((slot, i) => (i === 0 ? { ...slot, name: stored } : slot)) });
      net.seed(phone.stored);
      expect((await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" })).kind, JSON.stringify(stored)).toBe("start");
    }
    // What shows is still what is checked.
    const phone = await device(network, 1, "standby", { deviceSet: deviceSet().map((slot, i) => (i === 0 ? { ...slot, name: "می‌خوام" } : slot)) });
    await expect(forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" })).rejects.toThrow("takeover-name");
    expect(network.calls).toEqual([]);
  });

  it("a releaser whose taker never finished takes the profile back at N + 2", async () => {
    const desktop = await device(network, 0, "standby", { releasedTurn: N + 1, activeSlot: 0 });
    network.seed(desktop.stored);
    // The taker's release of N + 1 is valid, but its record never went out.
    await signTurnRelease(keys.address, N + 1, 0, 1, devices[1].publicKey, new Uint8Array(32).fill(1), (bytes) => sign(bytes, devices[0].seed));
    const outcome = await forceTakeover(ports(desktop.store, desktop.keeper), { password: PASSWORD, name: "" });
    expect(outcome.kind).toBe("start");
    expect(opened(network.source("https://relay.test").held).turn).toBe(N + 2);
  });

  it("two standbys forcing at once: the higher sequence starts, the other goes back to standby with nothing to raise", async () => {
    const phone = await device(network, 1, "standby");
    const laptop = await device(network, 2, "standby");
    network.seed(phone.stored);
    // Both read N before either put: the laptop's raise starts while the phone waits for its settle read.
    const phoneTake = phone.keeper.raise();
    let laptopTake: Promise<unknown> | null = null;
    clock.onSleep = async () => { if (!laptopTake) { laptopTake = laptop.keeper.raise(); await laptopTake; } };
    const [phoneOutcome] = await Promise.all([phoneTake]);
    const laptopOutcome = await laptopTake!;
    expect(phoneOutcome?.kind).not.toBe("start");
    expect((laptopOutcome as { kind: string }).kind).toBe("start");
    expect(laptop.store.record).toMatchObject({ state: "active", takeovers: 1 });
    expect(phone.store.record.state).toBe("standby");
    expect(phone.store.record.raise).toBeUndefined();
    expect(phone.store.record.takeovers).toBe(0);
    expect(phone.store.record.copy).toBe("frozen");
    expect(opened(network.source("dht").held).author).toBe(2);
    // The one that lost keeps the winner's record as the one it accepted: it names the laptop, and a retry asks for its name.
    const won = network.source("dht").held!;
    expect(phone.store.record).toMatchObject({ turn: opened(won).turn, rev: opened(won).rev, activeSlot: 2, turnPacket: toBase64Url(won) });
    expect(takeoverTarget(phone.store.record)).toBe("Laptop");
  });

  it("a standby that lost to a record that does not list it goes back to the record it held before", async () => {
    const phone = await device(network, 1, "standby");
    network.seed(phone.stored);
    // A third device forced the same turn with a set that leaves the phone out.
    const rival = await signTurnPacket(keys, { turn: N + 1, rev: 0, author: 2, active: 2, slots: slots().map((slot, i) => (i === 1 ? null : slot)), instance: new Uint8Array(8).fill(3) }, (bytes) => sign(bytes, devices[2].seed));
    clock.onSleep = async () => { network.seed(rival); };
    expect((await phone.keeper.raise())?.kind).not.toBe("start");
    expect(phone.store.record).toMatchObject({ state: "standby", turn: N, rev: 0, activeSlot: 0, turnPacket: toBase64Url(phone.stored) });
    expect(phone.store.record.handoff).toBeUndefined();
    expect(takeoverTarget(phone.store.record)).toBe("Desktop");
  });

  describe("a standby that lost while a set-update moved it to a new device secret", () => {
    const newD = new Uint8Array(32).fill(0xd7);
    // What `setUpdate.ts` writes on an accepted frame: the new secret and set, no packet yet, the mark started again.
    const update: DevicePatch = { d: toBase64Url(newD), deviceSet: [...deviceSet().slice(0, 2), null], turn: N, rev: 0, activeSlot: 0, turnPacket: undefined, seenSequence: 0, tombstone: undefined, settle: undefined };
    /** A record of a later turn by the laptop that lists the phone: the phone keeps it when it loses. */
    const rival = () => signTurnPacket(keys, { turn: N + 2, rev: 0, author: 2, active: 2, slots: slots(), instance: new Uint8Array(8).fill(3) }, (bytes) => sign(bytes, devices[2].seed));
    const expectStandbyOfNewSecret = async (phone: Awaited<ReturnType<typeof device>>) => {
      // No old-address packet on the new secret's record: the turn can still be read, and the takeover is over.
      expect(phone.store.record).toMatchObject({ state: "standby", d: toBase64Url(newD) });
      expect(phone.store.record.turnPacket).toBeUndefined();
      expect(phone.store.record.handoff).toBeUndefined();
      // Nor the old address's mark: above the new address's records, it would leave them all below what was seen.
      expect(phone.store.record.seenSequence).toBe(0);
      await expect(phone.keeper.read()).resolves.toBeTruthy();
    };

    it("the set-update lands before the move that keeps the winner's record: the move checks the secret, and nothing of the old address is kept", async () => {
      const phone = await device(network, 1, "standby");
      network.seed(phone.stored);
      const won = await rival();
      clock.onSleep = async () => { network.seed(won); };
      let pending: DevicePatch | null = update;
      const move = phone.store.move;
      phone.store.move = async (profile, to, patch, ifSecret) => {
        // The set-update's write was queued ahead of the move, after the keeper's own read of the record.
        if (pending && to === "standby") { await phone.store.amend(profile, pending); pending = null; }
        return ifSecret !== undefined && phone.store.record.d !== ifSecret ? phone.store.record : move(profile, to, patch);
      };
      expect((await phone.keeper.raise())?.kind).toBe("wait");
      expect(pending).toBeNull();
      await expectStandbyOfNewSecret(phone);
    });

    it("the set-update lands while it waits to settle: the record it held before is not put back on the new secret", async () => {
      const phone = await device(network, 1, "standby");
      network.seed(phone.stored);
      const won = await rival();
      clock.onSleep = async () => { network.seed(won); await phone.store.amend("ghostly", update); };
      expect((await phone.keeper.raise())?.kind).toBe("wait");
      await expectStandbyOfNewSecret(phone);
      // The next check reads the new address and stays a standby there.
      await expect(phone.keeper.check(false)).resolves.toBeTruthy();
      expect(phone.store.record).toMatchObject({ state: "standby", d: toBase64Url(newD) });
    });

    it("the set-update lands before the keeper's own settle write: the record that write hands back is of the new secret, and the old address's packet is still not kept", async () => {
      const phone = await device(network, 1, "standby");
      network.seed(phone.stored);
      const won = await rival();
      clock.onSleep = async () => { network.seed(won); };
      let pending: DevicePatch | null = update;
      const amendRecord = phone.store.amend;
      phone.store.amend = async (profile, patch) => {
        // The set-update's write was queued just ahead of the write that ends the put.
        if (pending && patch.settle && patch.settle.at !== null) { await amendRecord(profile, pending); pending = null; }
        return amendRecord(profile, patch);
      };
      expect((await phone.keeper.raise())?.kind).toBe("wait");
      expect(pending).toBeNull();
      await expectStandbyOfNewSecret(phone);
      await expect(phone.keeper.check(false)).resolves.toBeTruthy();
    });

    it("the set-update moves it to standby before the keeper's own settle write: the record its standby screen reads at the old address is not kept on the new secret", async () => {
      const phone = await device(network, 1, "standby");
      network.seed(phone.stored);
      const won = await rival();
      let pending: DevicePatch | null = update;
      const { amend: amendRecord, move: moveRecord } = phone.store;
      // The store checks the secret inside each write, as the device store does.
      phone.store.amend = async (profile, patch, ifSecret) => {
        if (pending && patch.settle && patch.settle.at !== null) {
          // While the put is out, the laptop's later record lands at the old address, and the set-update (`links.ts`)
          // moves the device to standby with the new secret, just ahead of the write that ends the put.
          network.seed(won);
          await phone.store.move(profile, "standby", pending);
          pending = null;
        }
        return ifSecret !== undefined && phone.store.record.d !== ifSecret ? phone.store.record : amendRecord(profile, patch);
      };
      phone.store.move = async (profile, to, patch, ifSecret) => (ifSecret !== undefined && phone.store.record.d !== ifSecret ? phone.store.record : moveRecord(profile, to, patch));
      expect((await phone.keeper.raise())?.kind).toBe("wait");
      expect(pending).toBeNull();
      // The laptop's record is of the old address, and lists the removed laptop as active: none of it is kept.
      expect(phone.store.record).toMatchObject({ state: "standby", d: toBase64Url(newD), activeSlot: 0, seenSequence: 0 });
      expect(phone.store.record.turnPacket).toBeUndefined();
      expect(phone.store.record.deviceSet.filter(Boolean)).toHaveLength(2);
      await expect(phone.keeper.read()).resolves.toBeTruthy();
      // The next check reads the new address, and keeps the desktop's record of the new set there.
      const newKeys = turnKeys(newD);
      const next = await signTurnPacket(newKeys, { turn: N, rev: 1, author: 0, active: 0, slots: [...slots().slice(0, 2), null, null], instance: new Uint8Array(8).fill(1) }, (bytes) => sign(bytes, devices[0].seed));
      network.seed(next);
      await expect(phone.keeper.check(false)).resolves.toMatchObject({ kind: "show", device: "Desktop" });
      expect(phone.store.record).toMatchObject({ state: "standby", d: toBase64Url(newD), turnPacket: toBase64Url(next), activeSlot: 0 });
      expect(readTurnPacket(newKeys, fromBase64Url(phone.store.record.turnPacket!)).kind).toBe("valid");
    });

    it("the set-update lands before the keeper's own settle write and the old address holds the remover's tombstone: the new address stays open to this device", async () => {
      const phone = await device(network, 1, "standby");
      network.seed(phone.stored);
      // The desktop removed the laptop: its tombstone closes the old address, and the set-update carries the new secret.
      const tomb = await signTombstone(keys, 0, [...slots().slice(0, 2), null, null], (bytes) => sign(bytes, devices[0].seed));
      clock.onSleep = async () => { network.seed(tomb); };
      let pending: DevicePatch | null = update;
      const amendRecord = phone.store.amend;
      phone.store.amend = async (profile, patch, ifSecret) => {
        if (pending && patch.settle && patch.settle.at !== null) { await amendRecord(profile, pending); pending = null; }
        return ifSecret !== undefined && phone.store.record.d !== ifSecret ? phone.store.record : amendRecord(profile, patch);
      };
      expect((await phone.keeper.raise())?.kind).toBe("wait");
      // The desktop's record of the new set, at the new address.
      const newKeys = turnKeys(newD);
      const next = await signTurnPacket(newKeys, { turn: N, rev: 1, author: 0, active: 0, slots: [...slots().slice(0, 2), null, null], instance: new Uint8Array(8).fill(1) }, (bytes) => sign(bytes, devices[0].seed));
      network.seed(next);
      expect((await phone.keeper.check(false)).kind).toBe("show");
      expect(phone.store.record).toMatchObject({ state: "standby", d: toBase64Url(newD), turnPacket: toBase64Url(next), activeSlot: 0 });
      // The old address's tombstone is no mark here: a takeover at the new address can still write above the desktop's.
      clock.onSleep = undefined;
      const outcome = await phone.keeper.raise();
      expect(outcome).toMatchObject({ kind: "start" });
      expect(readTurnPacket(newKeys, network.source("dht").held!)).toMatchObject({ kind: "valid", record: { turn: N + 1, author: 1 } });
    });
  });

  it("the old active device coming back while the taker settles reads the higher turn and stops, keeping its copy", async () => {
    const phone = await device(network, 1, "standby");
    const desktop = await device(network, 0, "active");
    // The record on the network is the desktop's own, byte for byte.
    network.seed(desktop.stored);
    let desktopOutcome: { kind: string } | null = null;
    // The desktop starts again in the middle of the phone's settle wait: its read at start shows the phone's turn.
    clock.onSleep = async () => { if (!desktopOutcome) desktopOutcome = await desktop.keeper.check(true); };
    const outcome = await phone.keeper.raise();
    expect(outcome?.kind).toBe("start");
    expect(desktopOutcome).toMatchObject({ kind: "gated", state: "superseded" });
    expect(desktop.store.record).toMatchObject({ state: "superseded", copy: "frozen" });
    expect(opened(network.source("dht").held)).toMatchObject({ turn: N + 1, author: 1 });
  });

  it("the old active device that started just before the take writes in its own turn and is replaced at its next read", async () => {
    const phone = await device(network, 1, "standby");
    const desktop = await device(network, 0, "active");
    // The record on the network is the desktop's own, byte for byte.
    network.seed(desktop.stored);
    expect((await desktop.keeper.check(true)).kind).toBe("start");
    expect((await phone.keeper.raise())?.kind).toBe("start");
    expect(await desktop.keeper.check(false)).toMatchObject({ kind: "gated", state: "superseded" });
    expect(desktop.store.record.copy).toBe("frozen");
  });

  it("a takeover that wins writes T after its put: the settle wait is never skipped", async () => {
    const phone = await device(network, 1, "standby");
    network.seed(phone.stored);
    const before = clock.t;
    await phone.keeper.raise();
    expect(clock.t - before).toBeGreaterThanOrEqual(TURN_SETTLE_MS);
  });
});

describe("what keeps a forced takeover from locking the owner out", () => {
  let network: FakeTurnNetwork;
  beforeEach(() => { network = new FakeTurnNetwork(); });

  it("a wrong password writes nothing to the turn and is counted; five in an hour lock the device out without a check", async () => {
    const phone = await device(network, 1, "standby");
    network.seed(phone.stored);
    let checks = 0;
    const counting = async (_v: unknown, p: string) => { checks++; return p === PASSWORD; };
    for (let i = 0; i < 5; i++) {
      await expect(forceTakeover(ports(phone.store, phone.keeper, counting), { password: "guess", name: "Desktop" })).rejects.toThrow("takeover-password");
    }
    expect(network.calls).toEqual([]);
    expect(phone.store.record.takeoverAttempts?.total).toBe(5);
    // The sixth is refused before the password is even checked, the right one included.
    const refusal = await forceTakeover(ports(phone.store, phone.keeper, counting), { password: PASSWORD, name: "Desktop" }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(TakeoverRefusal);
    expect((refusal as TakeoverRefusal).reason).toBe("locked-out");
    expect((refusal as TakeoverRefusal).retry).toBeGreaterThan(0);
    expect(checks).toBe(5);
    expect(network.calls).toEqual([]);
    expect(phone.store.record.state).toBe("standby");
    // An hour later it may try again, and the right password takes over.
    clock.t += 3_600_001;
    expect((await forceTakeover(ports(phone.store, phone.keeper, counting), { password: PASSWORD, name: "Desktop" })).kind).toBe("start");
    expect(phone.store.record.takeoverAttempts).toEqual({ recent: [], total: 0 });
  });

  it("five wrong passwords while this device's clock ran a day ahead do not lock it out once the clock is put right", async () => {
    const phone = await device(network, 1, "standby");
    network.seed(phone.stored);
    const right = clock.t;
    clock.t += 24 * 3_600_000;
    for (let i = 0; i < 5; i++) {
      await expect(forceTakeover(ports(phone.store, phone.keeper, async (_v: unknown, p: string) => p === PASSWORD), { password: "guess", name: "Desktop" })).rejects.toThrow("takeover-password");
    }
    clock.t = right + 2 * 3_600_000;
    expect((await forceTakeover(ports(phone.store, phone.keeper, async (_v: unknown, p: string) => p === PASSWORD), { password: PASSWORD, name: "Desktop" })).kind).toBe("start");
  });

  it("wrong passwords sent at once are each counted: no more than five are checked in the hour", async () => {
    const phone = await device(network, 1, "standby");
    let checks = 0;
    const slow = async (_v: unknown, p: string) => { checks++; await new Promise((resolve) => setTimeout(resolve, 5)); return p === PASSWORD; };
    const refusals = await Promise.all(Array.from({ length: 20 }, () => forceTakeover(ports(phone.store, phone.keeper, slow), { password: "guess", name: "Desktop" }).catch((e: unknown) => e as TakeoverRefusal)));
    expect(checks).toBe(5);
    expect(refusals.filter((r) => r.reason === "password")).toHaveLength(5);
    expect(refusals.filter((r) => r.reason === "locked-out")).toHaveLength(15);
    expect(phone.store.record.takeoverAttempts?.total).toBe(5);
    expect(network.calls).toEqual([]);
  });

  it("a try is counted before its password is checked, and taken back when it is the right one", async () => {
    const phone = await device(network, 1, "standby", { takeoverAttempts: { recent: [clock.t - 10], total: 1 } });
    let during: unknown;
    const watching = async (_v: unknown, p: string) => { during = phone.store.record.takeoverAttempts; return p === PASSWORD; };
    // The right password with a wrong name: the try is taken back, the earlier one stays.
    await expect(forceTakeover(ports(phone.store, phone.keeper, watching), { password: PASSWORD, name: "Laptop" })).rejects.toThrow("takeover-name");
    expect(during).toEqual({ recent: [clock.t - 10, clock.t], total: 2 });
    expect(phone.store.record.takeoverAttempts).toEqual({ recent: [clock.t - 10], total: 1 });
  });

  it("fifteen wrong passwords with no right one refuse the device for good", async () => {
    const phone = await device(network, 1, "standby");
    for (let i = 0; i < 15; i++) {
      await forceTakeover(ports(phone.store, phone.keeper), { password: "guess", name: "Desktop" }).catch(() => {});
      clock.t += 3_600_001;
    }
    const refusal = await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" }).catch((e: unknown) => e);
    expect((refusal as TakeoverRefusal).reason).toBe("refused");
    expect(network.calls).toEqual([]);
  });

  it("a standby with no copy of the profile never takes over: it would start an empty profile and stop the real one", async () => {
    const fresh = await device(network, 1, "standby", { copy: undefined });
    expect(canTakeOver(fresh.store.record)).toBe(false);
    await expect(forceTakeover(ports(fresh.store, fresh.keeper), { password: PASSWORD, name: "Desktop" })).rejects.toThrow("takeover-no-copy");
    expect(network.calls).toEqual([]);
  });

  it("a frozen copy with no verifier beside it cannot check a password, so it does not take over", async () => {
    const old = await device(network, 1, "standby", { verifier: undefined });
    await expect(forceTakeover(ports(old.store, old.keeper), { password: PASSWORD, name: "Desktop" })).rejects.toThrow("takeover-no-password");
    expect(network.calls).toEqual([]);
  });

  it("the lock password changed on the active device: a standby that reads so does not take over with the password it still checks", async () => {
    const phone = await device(network, 1, "standby");
    // The desktop changed the lock password after the phone last held the profile, and its record says which verifier stands.
    const now = await stating(N, 1, 0, CHANGED);
    network.seed(now);
    const refusal = await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" }).catch((error) => error);
    expect(refusal).toBeInstanceOf(TakeoverRefusal);
    expect((refusal as TakeoverRefusal).reason).toBe("changed");
    expect((refusal as TakeoverRefusal).message).toMatch(/^takeover-changed: .*Desktop/);
    // Nothing was written: the desktop's record stands, and the phone is what it was.
    expect(network.puts()).toEqual([]);
    expect(network.source("dht").held).toEqual(now);
    expect(phone.store.record.state).toBe("standby");
    expect(phone.store.record.handoff).toBeUndefined();
  });

  it("the same when the record went from every source after the standby stored it, and when the profile has no verifier any more", async () => {
    // Stored at an earlier read; nothing is on the network now.
    const stored = await stating(N, 1, 0, CHANGED);
    const phone = await device(network, 1, "standby", { rev: 1, turnPacket: toBase64Url(stored) });
    await expect(forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" })).rejects.toThrow("takeover-changed");
    expect(network.puts()).toEqual([]);
    // Making the new verifier failed on the desktop: it states that it has none, which is not the phone's either.
    const laptop = await device(network, 2, "standby");
    network.seed(await stating(N, 2, 0, null));
    await expect(forceTakeover(ports(laptop.store, laptop.keeper), { password: PASSWORD, name: "Desktop" })).rejects.toThrow("takeover-changed");
    expect(network.puts()).toEqual([]);
  });

  it("the new lock password typed on a standby whose stored record states it: told the password was changed, no try counted", async () => {
    const NEW = "the new lock password";
    const phone = await device(network, 1, "standby", { rev: 1, turnPacket: toBase64Url(await stating(N, 1, 0, CHANGED)) });
    let checks = 0;
    const proving = ports(phone.store, phone.keeper, async (_v, p) => { checks++; return p === PASSWORD; });
    for (const password of [NEW, PASSWORD, NEW]) await expect(forceTakeover(proving, { password, name: "Desktop" })).rejects.toThrow(/^takeover-changed:/);
    expect(checks).toBe(0);
    expect(phone.store.record.takeoverAttempts).toBeUndefined();
    expect(network.calls).toEqual([]);
  });

  it("a standby whose verifier is the one the record states takes over, and its own record states it too", async () => {
    const phone = await device(network, 1, "standby");
    network.seed(await stating(N, 1, 0, VERIFIER));
    const outcome = await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" });
    expect(outcome.kind).toBe("start");
    const record = opened(network.source("dht").held);
    expect({ turn: record.turn, author: record.author }).toEqual({ turn: N + 1, author: 1 });
    expect(turnStatedVerifier(record.instance)).toEqual(turnVerifierMark(VERIFIER));
  });

  it("a record that states no verifier (an app from before wrote it) leaves the standby with the one it has", async () => {
    const phone = await device(network, 1, "standby");
    const old = await packet(N, 1, 0);
    expect(turnStatedVerifier(opened(old).instance)).toBeNull();
    network.seed(old);
    expect((await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" })).kind).toBe("start");
  });

  it("a device replaced by a takeover it did not want takes the turn back, whatever the device that replaced it states", async () => {
    const desktop = await device(network, 0, "superseded", { activeSlot: 1 });
    network.seed(await stating(N + 7, 0, 1, CHANGED));
    const outcome = await forceTakeover(ports(desktop.store, desktop.keeper), { password: PASSWORD, name: "Phone" });
    expect(outcome.kind).toBe("start");
    expect(opened(network.source("dht").held)).toMatchObject({ turn: N + 8, author: 0 });
  });

  it("which record holds a standby to the stated verifier", async () => {
    const standby = (await device(network, 1, "standby")).store.record;
    const other = opened(await stating(N, 1, 0, CHANGED)), same = opened(await stating(N, 1, 0, VERIFIER)), none = opened(await stating(N, 1, 0, null));
    expect(verifierStands(standby, other)).toBe(false);
    expect(verifierStands(standby, none)).toBe(false);
    expect(verifierStands(standby, same)).toBe(true);
    expect(verifierStands(standby, opened(await packet(N, 1, 0)))).toBe(true);
    expect(verifierStands(standby, null)).toBe(true);
    // Its own last record (it released, and the taker has not written yet) says nothing new to it.
    expect(verifierStands(standby, opened(await stating(N, 3, 1, CHANGED)))).toBe(true);
    // A copy restored from a backup has no verifier to hold against anything; a replaced device is not held to it.
    expect(verifierStands({ ...standby, copy: "restored", verifier: undefined }, other)).toBe(true);
    expect(verifierStands({ ...standby, state: "superseded" }, other)).toBe(true);
    // A `moving` device makes a set of its own with the same password: held to it as a standby is.
    expect(verifierStands({ ...standby, state: "moving" }, other)).toBe(false);
    expect(verifierStands({ ...standby, state: "moving" }, same)).toBe(true);
  });

  it("the name of the device that stops must be typed", async () => {
    const phone = await device(network, 1, "standby");
    expect(takeoverTarget(phone.store.record)).toBe("Desktop");
    await expect(forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Laptop" })).rejects.toThrow("takeover-name");
    expect(network.calls).toEqual([]);
  });

  it("the active device and a device mid-handoff are refused", async () => {
    const desktop = await device(network, 0, "active");
    await expect(forceTakeover(ports(desktop.store, desktop.keeper), { password: PASSWORD, name: "" })).rejects.toThrow("takeover-state");
  });

  it("a standby mid-pull: the pull's staging goes before anything is written, and one that could not go refuses the takeover", async () => {
    const PULL = { role: "taking" as const, step: "copying", id: "aGFuZG9mZg", peer: deviceSet()[0].key, staging: "ghostly_stage1", old: "ghostly", at: clock.t };
    const phone = await device(network, 1, "standby", { handoff: PULL });
    network.seed(phone.stored);
    const order: string[] = [];
    const dropping = { ...ports(phone.store, phone.keeper), dropStaging: async () => {
      order.push(`drop after ${network.calls.length} calls`);
      await phone.store.amend("ghostly", { handoff: { ...phone.store.record.handoff!, step: "stopped", staging: undefined } });
    } };
    expect((await forceTakeover(dropping, { password: PASSWORD, name: "Desktop" })).kind).toBe("start");
    expect(order).toEqual(["drop after 0 calls"]);
    expect(phone.store.record).toMatchObject({ state: "active", takeovers: 1 });

    // The drop failed, or nothing here can drop it: the record still names the staging, and nothing goes to the turn.
    const net = new FakeTurnNetwork();
    const laptop = await device(net, 2, "standby", { handoff: PULL });
    net.seed(laptop.stored);
    await expect(forceTakeover({ ...ports(laptop.store, laptop.keeper), dropStaging: async () => { throw new Error("The file is locked"); } }, { password: PASSWORD, name: "Desktop" })).rejects.toThrow("takeover-state");
    await expect(forceTakeover(ports(laptop.store, laptop.keeper), { password: PASSWORD, name: "Desktop" })).rejects.toThrow("takeover-state");
    expect(net.calls).toEqual([]);
    expect(laptop.store.record).toMatchObject({ state: "standby", handoff: { staging: "ghostly_stage1" } });
  });

  it("a takeover that loses goes back to what it was; when the sources split, the device it lost to steps back too", async () => {
    const phone = await device(network, 1, "standby");
    // Another device already holds a higher turn than the phone will read: the laptop forces N + 1 after the phone's read.
    const laptop = await device(network, 2, "standby");
    network.seed(phone.stored);
    let laptopRaised: Promise<unknown> = Promise.resolve();
    network.afterRead = () => { network.afterRead = undefined; laptopRaised = laptop.keeper.raise(); };
    clock.onSleep = async () => {};
    const outcome = await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" });
    await laptopRaised;
    expect(outcome.kind).not.toBe("start");
    expect(phone.store.record).toMatchObject({ state: "standby", takeovers: 0, copy: "frozen" });
    expect(phone.store.record.raise).toBeUndefined();
    // Both forced N + 1: the DHT's compare-and-swap refused the laptop's put after the phone's, the relay took it (a
    // higher sequence). Each sees the other's record at its turn and yields, as WISP 06 § Record says a taking device
    // does whatever the sequences: nobody is active, never two. Take over again on one of them settles alone.
    expect(opened(network.source("dht").held)).toMatchObject({ turn: N + 1, author: 1 });
    expect(opened(network.source("https://relay.test").held)).toMatchObject({ turn: N + 1, author: 2 });
    expect(laptop.store.record.state).toBe("standby");
    await expect(forceTakeover(ports(laptop.store, laptop.keeper), { password: PASSWORD, name: "Phone" })).resolves.toMatchObject({ kind: "start" });
    expect([phone.store.record.state, laptop.store.record.state]).toEqual(["standby", "active"]);
  });

  it("two web standbys that force the same turn, the higher slot's put timing out at one relay: both step back", async () => {
    const net = new FakeTurnNetwork([{ name: "https://a.test", kind: "relay" }, { name: "https://b.test", kind: "relay" }]);
    const phone = await device(net, 1, "standby");
    const laptop = await device(net, 2, "standby");
    net.seed(phone.stored);
    let laptopRaised: Promise<unknown> = Promise.resolve();
    // The phone's put reaches both relays; the laptop's, after it, times out at the first.
    net.onPut = (payload) => { if (opened(payload).author === 2) net.source("https://a.test").putFails = true; };
    net.afterRead = () => { net.afterRead = undefined; laptopRaised = laptop.keeper.raise(); };
    clock.onSleep = async () => { net.source("https://a.test").putFails = false; };
    await forceTakeover(ports(phone.store, phone.keeper), { password: PASSWORD, name: "Desktop" });
    await laptopRaised;
    expect(opened(net.source("https://a.test").held)).toMatchObject({ turn: N + 1, author: 1 });
    expect(opened(net.source("https://b.test").held)).toMatchObject({ turn: N + 1, author: 2 });
    expect([phone.store.record.state, laptop.store.record.state]).toEqual(["standby", "standby"]);
  });

  it("a superseded device takes the turn back (It wasn't me) above the turn that replaced it", async () => {
    const desktop = await device(network, 0, "superseded", { activeSlot: 1 });
    const intruder = await packet(N + 7, 0, 1);
    network.seed(intruder);
    const outcome = await forceTakeover(ports(desktop.store, desktop.keeper), { password: PASSWORD, name: "Phone" });
    expect(outcome.kind).toBe("start");
    expect(opened(network.source("dht").held)).toMatchObject({ turn: N + 8, author: 0 });
  });

  it("a takeover's record that adds a key or swaps one in is not taken into the set: It wasn't me and Remove send the new secret to none of them", async () => {
    // The phone holds `D` and its own key, and forces N + 1 with a key of its own in the free slot and another in place
    // of the laptop's, under the laptop's name.
    const added = identityFromSeed(new Uint8Array(32).fill(77)), swapped = identityFromSeed(new Uint8Array(32).fill(78));
    const forged = [{ key: devices[0].publicKey, name: "Desktop" }, { key: devices[1].publicKey, name: "Phone" }, { key: swapped.publicKey, name: "Laptop" }, { key: added.publicKey, name: "Spare" }];
    const intruder = await signTurnPacket(keys, { turn: N + 1, rev: 0, author: 1, active: 1, slots: forged, instance: new Uint8Array(8).fill(2) }, (bytes) => sign(bytes, devices[1].seed));
    const desktop = await device(network, 0, "active");
    network.seed(intruder);
    expect(await desktop.keeper.check(false)).toMatchObject({ kind: "gated", state: "superseded" });
    // The phone took the turn and is named as the device that did; the rest of the set is the one the desktop knew.
    expect(desktop.store.record).toMatchObject({ activeSlot: 1, deviceSet: [...deviceSet(), null] });
    expect(await forceTakeover(ports(desktop.store, desktop.keeper), { password: PASSWORD, name: "Phone" })).toMatchObject({ kind: "start" });
    const written = opened(network.source("dht").held).slots.map((slot) => slot && toBase64Url(slot.key));
    expect(written).toEqual([...deviceSet().map((slot) => slot.key), null]);
    const { frame, patch } = await planSetMove(desktop.store.record, seedSigner(devices[0].seed), { remove: toBase64Url(devices[1].publicKey) });
    const sentTo = patch.earlierSets!.at(-1)!.pending;
    expect(sentTo).toEqual([toBase64Url(devices[2].publicKey)]);
    expect(readSetUpdate(frame)!.set.map((slot) => slot && toBase64Url(slot.key))).toEqual([toBase64Url(devices[0].publicKey), null, toBase64Url(devices[2].publicKey)]);
  });

  it("a device still finishing its enrollment (no record stored yet) takes from such a record only its author's slot", async () => {
    // The tablet was granted the set with the desktop active, and has read no record yet. The phone forces N + 1 with
    // the tablet in its slot and another key in place of the laptop's, under the laptop's name.
    const tablet = identityFromSeed(new Uint8Array(32).fill(80)), swapped = identityFromSeed(new Uint8Array(32).fill(78));
    const granted = [...deviceSet(), { key: toBase64Url(tablet.publicKey), name: "Tablet" }];
    const forged = [{ key: devices[0].publicKey, name: "Desktop" }, { key: devices[1].publicKey, name: "Phone" }, { key: swapped.publicKey, name: "Laptop" }, { key: tablet.publicKey, name: "Tablet" }];
    const intruder = await signTurnPacket(keys, { turn: N + 1, rev: 0, author: 1, active: 1, slots: forged, instance: new Uint8Array(8).fill(2) }, (bytes) => sign(bytes, devices[1].seed));
    const store = memoryStore({ ...firstRecord("ghostly", "standby", { turn: N, d: toBase64Url(D), deviceSet: granted, ownSlot: 3, activeSlot: 0 }), saved: 1 });
    const keeper = new TurnKeeper({ profile: "ghostly", network, store, signer: (bytes) => sign(bytes, tablet.seed), now: () => clock.t, sleep: async (ms) => { clock.t += ms; } });
    network.seed(intruder);
    await keeper.check(false);
    expect(store.record).toMatchObject({ activeSlot: 1, deviceSet: granted });
  });

  it("a takeover by a key the set never listed (a restored copy) names that device, in its own slot only", async () => {
    const restored = identityFromSeed(new Uint8Array(32).fill(79));
    const listed = [{ key: devices[0].publicKey, name: "Desktop" }, { key: devices[1].publicKey, name: "Phone" }, { key: devices[2].publicKey, name: "Laptop" }, { key: restored.publicKey, name: "Tablet" }];
    const taken = await signTurnPacket(keys, { turn: N + 1, rev: 0, author: 3, active: 3, slots: listed, instance: new Uint8Array(8).fill(4) }, (bytes) => sign(bytes, restored.seed));
    const desktop = await device(network, 0, "active");
    network.seed(taken);
    expect(await desktop.keeper.check(false)).toMatchObject({ kind: "gated", state: "superseded" });
    expect(desktop.store.record).toMatchObject({ activeSlot: 3, deviceSet: [...deviceSet(), { key: toBase64Url(restored.publicKey), name: "Tablet" }] });
  });

  it("It wasn't me after the record that replaced it expired takes the turn above the highest it saw, not inside it", async () => {
    // The desktop saw the phone's record of N + 7 (its mark) and was superseded; that record has since expired, so a read
    // finds only the desktop's own old packet of N.
    const intruder = opened(await packet(N + 7, 0, 1));
    const desktop = await device(network, 0, "superseded", { activeSlot: 1, seenSequence: Number(intruder.sequence) });
    network.seed(desktop.stored);
    const outcome = await forceTakeover(ports(desktop.store, desktop.keeper), { password: PASSWORD, name: "Phone" });
    expect(outcome.kind).toBe("start");
    const record = opened(network.source("dht").held);
    expect({ turn: record.turn, author: record.author, release: record.release }).toEqual({ turn: N + 8, author: 0, release: undefined });
    expect(takeoverTurn({ turn: N, releasedTurn: undefined, seenSequence: Number(intruder.sequence) }, { record: null })).toBe(N + 8);
    // A tombstone's mark names no turn.
    expect(takeoverTurn({ turn: N, releasedTurn: undefined, seenSequence: 2 ** 52 - 1 }, { record: null })).toBe(N + 1);
  });
});

describe("a new device-set secret after a grant that never finished (the interface left for removal)", () => {
  it("is due on the active device while a device granted the secret is in no record, and only there", async () => {
    const { newDeviceSecretDue } = await import("../src/devices/rotate");
    const network = new FakeTurnNetwork();
    const stray = toBase64Url(new Uint8Array(32).fill(9));
    const desktop = await device(network, 0, "active", { unfinishedGrants: [{ key: stray, name: "Tablet", at: 1 }] });
    expect(newDeviceSecretDue(desktop.store.record)).toEqual({ why: "unfinished-grant", keys: [stray] });
    // A grant that did finish (the device is in the set) is no reason; nor is anything on a standby.
    const listed = await device(network, 0, "active", { unfinishedGrants: [{ key: toBase64Url(devices[1].publicKey), name: "Phone", at: 1 }] });
    expect(newDeviceSecretDue(listed.store.record)).toBeNull();
    const standby = await device(network, 1, "standby", { unfinishedGrants: [{ key: stray, name: "Tablet", at: 1 }] });
    expect(newDeviceSecretDue(standby.store.record)).toBeNull();
  });
});
