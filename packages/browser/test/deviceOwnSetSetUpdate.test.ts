import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_POLL_INTERVALS, TURN_SETTLE_MS, newDeviceSetSecret, setUpdateFrame, signTombstone, toBase64Url, turnKeys, type DeviceFrame } from "@ghostly/core";
import { FakeTurnNetwork } from "./helpers/turnNetwork";
import { resetDeviceGates } from "../src/devices/gate";
import { DeviceLinks } from "../src/devices/links";
import { DEVICE_KEYS_DB, closeDeviceKeysDb, createDeviceSigningKey } from "../src/devices/signingKey";
import { closeDevicesDb, readDeviceRecord, setDeviceMirror } from "../src/devices/store";
import { dropDevicesDatabase, putDeviceRecord } from "./helpers/deviceRecord";
import { DESKTOP_NETWORK, MemoryPkarr, closeWorld, useFakeWorld, yieldToLoop } from "../../core/test/support/pairingWorld";
// covers: devices.remove.own-set

/*
 * "My other device is lost or broken" on a `moving` device, and then the remover comes back while the set of its own
 * settles (WISP 06 § Removing a device): its `set-update` arrives over the old link during the settle wait. The device
 * takes it (a standby of the remover's set, the plan void) and acknowledges it, rather than holding it until it has
 * made itself active alone, refusing it and leaving the profile with two active devices.
 */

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

describe("a set of its own that settles when the remover comes back", () => {
  it("takes the remover's set-update that arrives during the settle wait: a standby of its set, acknowledged, not active alone", async () => {
    const oldD = newDeviceSetSecret(), oldKeys = turnKeys(oldD);
    const desktop = await createDeviceSigningKey("ghostly_desktop", { forceSeed: true });
    const phone = await createDeviceSigningKey("ghostly_phone", { forceSeed: true });
    const tablet = await createDeviceSigningKey("ghostly_tablet", { forceSeed: true });
    const slots = [{ key: desktop.publicKey, name: "Desktop" }, { key: phone.publicKey, name: "Phone" }, { key: tablet.publicKey, name: "Tablet" }];
    // The Desktop removed the Tablet: its tombstone keeps itself and the Phone, whose set-update never came.
    const kept = [slots[0]!, slots[1]!, null, null];
    const tomb = await signTombstone(oldKeys, 0, kept, (bytes) => desktop.sign(bytes));
    const turn = new FakeTurnNetwork();
    turn.seed(tomb);
    await putDeviceRecord({
      v: 1, profile: "ghostly_phone", state: "moving", saved: 1, turn: 7, rev: 0, takeovers: 0, earlierSets: [], copy: "restored",
      deviceSet: slots.map((slot) => ({ key: toBase64Url(slot.key), name: slot.name })), activeSlot: 0, ownSlot: 1, d: toBase64Url(oldD), signingKey: phone.kind,
    });
    const links = new DeviceLinks({ profile: "ghostly_phone", transport: pkarr.transport(), pollIntervals: RELAY_POLL_INTERVALS, turn });
    engines.push(links);

    // "My other device is lost or broken": the tombstone of its own is put, and it waits the settle time.
    const taking = links.call("deviceTakeover", { password: "", name: "Desktop" }) as Promise<{ kind: string }>;
    taking.catch(() => {});
    await run(5_000);
    expect((await readDeviceRecord("ghostly_phone"))!.ownSet?.at).toEqual(expect.any(Number));

    // The Desktop is back, and its set-update comes over the old link while the Phone still waits.
    const newD = newDeviceSetSecret();
    const frame = await setUpdateFrame(oldKeys.address, { d: newD, set: kept, turn: 7, rev: 0, tomb }, desktop);
    const sent: DeviceFrame[] = [];
    const taken = (links as unknown as { setUpdate(running: unknown, frame: DeviceFrame): Promise<void> }).setUpdate({ link: { sendDeviceFrame: (f: DeviceFrame) => sent.push(f) } }, frame);
    await run(5_000);
    expect(sent.map((f) => f.t), "acknowledged at once, not after the wait").toEqual(["set-ack"]);

    await run(TURN_SETTLE_MS + 5_000);
    expect((await settled(taking)).kind).toBe("lost");
    await settled(taken);
    const after = (await readDeviceRecord("ghostly_phone"))!;
    expect(after.state).toBe("standby");
    expect(after.d).toBe(toBase64Url(newD));
    expect(after.ownSet).toBeUndefined();
  });
});
