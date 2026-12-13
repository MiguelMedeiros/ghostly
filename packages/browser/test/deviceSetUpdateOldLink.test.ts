// covers: devices.remove
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_POLL_INTERVALS, newDeviceSetSecret, toBase64Url } from "@ghostly/core";
import { resetDeviceGates } from "../src/devices/gate";
import { DeviceLinks, deviceSetView } from "../src/devices/links";
import { moveSet } from "../src/devices/remove";
import { DEVICE_KEYS_DB, closeDeviceKeysDb, createDeviceSigningKey, type DeviceSigningKey } from "../src/devices/signingKey";
import type { DevicePatch, DeviceRecord, DeviceSlot, StoredDeviceState } from "../src/devices/state";
import { amendDevice, closeDevicesDb, readDeviceRecord, setDeviceMirror } from "../src/devices/store";
import { dropDevicesDatabase, putDeviceRecord } from "./helpers/deviceRecord";
import { DESKTOP_NETWORK, MemoryPkarr, closeWorld, fakePeerConnection, useFakeWorld, yieldToLoop } from "../../core/test/support/pairingWorld";

/*
 * A standby that was off while the active device moved the set takes the new secret over its old link (WISP 06
 * § Removing a device). That link only carries the `set-ack` out and closes a moment later: until the link under the
 * new secret opens, the device has no link that answers, and its screen must not offer Check connection on the old one.
 */

interface TestDevice { profile: string; name: string; key: DeviceSigningKey; slot: DeviceSlot; links: DeviceLinks }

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
async function until(condition: () => boolean | Promise<boolean>, limit: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < limit) {
    if (await condition()) return true;
    await run(250);
  }
  return condition();
}

async function makeDevice(name: string): Promise<TestDevice> {
  const profile = `ghostly_${name.toLowerCase()}`;
  const key = await createDeviceSigningKey(profile, { forceSeed: true });
  const links = new DeviceLinks({ profile, transport: pkarr.transport(), pollIntervals: RELAY_POLL_INTERVALS, createPeerConnection: () => fakePeerConnection(name) });
  engines.push(links);
  return { profile, name, key, slot: { key: toBase64Url(key.publicKey), name }, links };
}

async function write(device: TestDevice, state: StoredDeviceState, d: Uint8Array, set: TestDevice[]): Promise<void> {
  await putDeviceRecord({
    v: 1, profile: device.profile, state, saved: 1, turn: 7, rev: 0, takeovers: 0, earlierSets: [],
    deviceSet: set.map((member) => member.slot), activeSlot: 0, ownSlot: set.indexOf(device), d: toBase64Url(d), signingKey: device.key.kind,
  });
}

const record = (device: TestDevice) => readDeviceRecord(device.profile) as Promise<DeviceRecord>;
const ports = (device: TestDevice) => ({ read: () => readDeviceRecord(device.profile), amend: (patch: DevicePatch) => amendDevice(device.profile, patch), signer: device.key, network: null, refresh: () => device.links.refresh() });

beforeEach(async () => {
  setDeviceMirror(null); resetDeviceGates();
  await closeDevicesDb(); await closeDeviceKeysDb(); await dropDevicesDatabase(); await dropKeys();
  useFakeWorld();
  pkarr = new MemoryPkarr(DESKTOP_NETWORK);
});
afterEach(async () => {
  const stopping = Promise.all(engines.splice(0).map((links) => links.stop()));
  if (vi.isFakeTimers()) { await settled(stopping); await closeWorld(); } else await stopping;
  vi.useRealTimers();
});

describe("a standby that takes a new secret over its old link", () => {
  it("shows that link live no longer once it took the secret, and the link under the new one answers Check connection", async () => {
    const firstD = newDeviceSetSecret();
    const desktop = await makeDevice("Desktop"), phone = await makeDevice("Phone");
    const both = [desktop, phone];
    for (const [i, device] of both.entries()) await write(device, i === 0 ? "active" : "standby", firstD, both);
    // New device secret on the desktop while the phone is off.
    await settled(moveSet(ports(desktop)));
    const moved = (await record(desktop)).d;

    await settled(desktop.links.start());
    await settled(phone.links.start());
    // The moment the phone holds the new secret, before the old link closes: what its screen reads of the desktop.
    expect(await until(async () => (await record(phone)).d === moved, 120_000)).toBe(true);
    const desktopRow = async () => deviceSetView(await record(phone), phone.links.views()).devices.find((device) => device.key === desktop.slot.key);
    expect((await desktopRow())?.status).toBe("connecting");
    expect(phone.links.live(desktop.slot.key)).toBe(false);

    // Then the link under the new secret goes live, and a ping on it is echoed.
    expect(await until(async () => (await desktopRow())?.status === "live", 120_000)).toBe(true);
    expect(await settled(phone.links.ping(desktop.slot.key))).toBeGreaterThanOrEqual(0);
  }, 300_000);
});
