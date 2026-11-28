// covers: devices.takeover
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_POLL_INTERVALS, newDeviceSetSecret, signTurnPacket, toBase64Url, turnKeys } from "@ghostly/core";
import { FakeTurnNetwork } from "./helpers/turnNetwork";
import { resetDeviceGates, type DeviceGate } from "../src/devices/gate";
import { DeviceLinks } from "../src/devices/links";
import { DEVICE_KEYS_DB, closeDeviceKeysDb, createDeviceSigningKey } from "../src/devices/signingKey";
import { closeDevicesDb, readDeviceRecord, setDeviceMirror } from "../src/devices/store";
import { dropDevicesDatabase, putDeviceRecord } from "./helpers/deviceRecord";
import { DESKTOP_NETWORK, MemoryPkarr, closeWorld, fakePeerConnection, useFakeWorld, yieldToLoop } from "../../core/test/support/pairingWorld";

/*
 * A forced takeover (and a device set of its own) on a copy that needs the lock password, when the password proof
 * (OPAQUE, loaded on first use; the web build leaves it out of what works offline) cannot be loaded: nothing can check
 * the password, so it is not "Wrong password." and no try is used. It is said as the offline refusal, as Go online.
 */

const proof = vi.hoisted(() => ({ loads: true }));
vi.mock("../src/devices/handoffPake", async (original) => {
  const real = await original<typeof import("../src/devices/handoffPake")>();
  const failed = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));
  return {
    ...real,
    handoffPakeReady: () => (proof.loads ? Promise.resolve() : failed()),
    // As the real one does when the library cannot load: any throw is a password that does not prove.
    provesHandoffPassword: async (verifier: Parameters<typeof real.provesHandoffPassword>[0], password: string) => (proof.loads ? real.provesHandoffPassword(verifier, password) : false),
  };
});

const PASSWORD = "a long lock password";
let pkarr: MemoryPkarr;
const engines: DeviceLinks[] = [];
const dropKeys = () => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(DEVICE_KEYS_DB); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });

async function run(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 250) { await vi.advanceTimersByTimeAsync(250); await yieldToLoop(); await yieldToLoop(); }
}
async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const tracked = work.finally(() => { done = true; });
  tracked.catch(() => {});
  for (let i = 0; !done && i < 400; i++) await run(250);
  return tracked;
}

beforeEach(async () => {
  proof.loads = true;
  setDeviceMirror(null); resetDeviceGates();
  await closeDevicesDb(); await closeDeviceKeysDb(); await dropDevicesDatabase(); await dropKeys();
  useFakeWorld();
  pkarr = new MemoryPkarr(DESKTOP_NETWORK);
});
afterEach(async () => {
  const stopping = Promise.all(engines.splice(0).map((links) => links.stop()));
  if (vi.isFakeTimers()) { await settled(stopping); await closeWorld(); } else await stopping;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A tablet with a frozen copy (it gave the profile to the desktop), on standby or `moving`, and its device links. */
async function tablet(state: "standby" | "moving"): Promise<DeviceLinks> {
  const { makeHandoffVerifier } = await import("../src/devices/handoffPake");
  const verifier = await makeHandoffVerifier(PASSWORD);
  const d = newDeviceSetSecret(), keys = turnKeys(d);
  const turn = new FakeTurnNetwork();
  const desktop = await createDeviceSigningKey("ghostly_desktop", { forceSeed: true });
  const tabletKey = await createDeviceSigningKey("ghostly_tablet", { forceSeed: true });
  const slots = [{ key: desktop.publicKey, name: "Desktop" }, { key: tabletKey.publicKey, name: "Tablet" }, null, null];
  const packet = await signTurnPacket(keys, { turn: 7, rev: 0, author: 0, active: 0, slots, instance: new Uint8Array(8).fill(1) }, (bytes) => desktop.sign(bytes));
  turn.seed(packet);
  await putDeviceRecord({
    v: 1, profile: "ghostly_tablet", state, saved: 1, turn: 7, rev: 0, takeovers: 0, earlierSets: [], turnPacket: toBase64Url(packet),
    deviceSet: [{ key: toBase64Url(desktop.publicKey), name: "Desktop" }, { key: toBase64Url(tabletKey.publicKey), name: "Tablet" }], activeSlot: 0, ownSlot: 1,
    d: toBase64Url(d), signingKey: tabletKey.kind, copy: "frozen", verifier,
  });
  const links = new DeviceLinks({ profile: "ghostly_tablet", transport: pkarr.transport(), pollIntervals: RELAY_POLL_INTERVALS, createPeerConnection: () => fakePeerConnection("Tablet"), turn });
  engines.push(links);
  await settled(links.start({ gate: {} as DeviceGate, show: () => {} }));
  return links;
}

describe("Take over with the right password while the password proof cannot be loaded", () => {
  it.each(["standby", "moving"] as const)("on a %s copy: refused as offline, not as a wrong password, and no try is used", async (state) => {
    const links = await tablet(state);
    proof.loads = false;
    const refusal = await settled(links.call("deviceTakeover", { password: PASSWORD, name: "Desktop" }) as Promise<unknown>).catch((e: unknown) => e);
    expect(String((refusal as Error).message)).toMatch(/^takeover-offline:/);
    const record = await readDeviceRecord("ghostly_tablet");
    expect(record!.state).toBe(state);
    expect(record!.takeoverAttempts?.total ?? 0, "no try used").toBe(0);
    expect(record!.takeoverAttempts?.recent ?? [], "no try used").toEqual([]);
  });

  it("a wrong password with the proof loaded is still refused as one and counted", async () => {
    const links = await tablet("standby");
    const refusal = await settled(links.call("deviceTakeover", { password: "not it", name: "Desktop" }) as Promise<unknown>).catch((e: unknown) => e);
    expect(String((refusal as Error).message)).toMatch(/^takeover-password:/);
    expect((await readDeviceRecord("ghostly_tablet"))!.takeoverAttempts?.total).toBe(1);
  });
});
