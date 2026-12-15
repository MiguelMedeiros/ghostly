// covers: devices.takeover
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HANDOFF_TIMINGS, RELAY_POLL_INTERVALS, newDeviceSetSecret, signTurnPacket, toBase64Url, turnKeys } from "@ghostly/core";
import { FakeTurnNetwork } from "./helpers/turnNetwork";
import { resetDeviceGates, type DeviceGate, type DeviceGateView } from "../src/devices/gate";
import { DeviceLinks, STANDBY_TURN_EVERY_MS } from "../src/devices/links";
import { DEVICE_KEYS_DB, closeDeviceKeysDb, createDeviceSigningKey } from "../src/devices/signingKey";
import { closeDevicesDb, readDeviceRecord, setDeviceMirror } from "../src/devices/store";
import { dropDevicesDatabase, putDeviceRecord } from "./helpers/deviceRecord";
import { DESKTOP_NETWORK, MemoryPkarr, closeWorld, fakePeerConnection, useFakeWorld, yieldToLoop } from "../../core/test/support/pairingWorld";

/*
 * A forced takeover whose settle read a source that took its put never answers again (WISP 06 § Forced takeover, step
 * 2): every settle read counts as no read, so the device stays `taking`. It used to say "Checking which device is
 * active · about 30 seconds" for good, reading the turn again only at the 10-minute watch. Now it reads every 30
 * seconds, and with no settle read within the handoff's 2 minutes it says it cannot check, with Try again; the device
 * stays `taking` and its put is never undone. The settle rule itself is unchanged: a read the dark source did not
 * answer still starts nothing.
 */

let pkarr: MemoryPkarr;
const engines: DeviceLinks[] = [];
/** WISP 06 § Forced takeover: "reads again every 30 seconds" while it waits (`TAKING_TURN_EVERY_MS`). */
const EVERY_MS = 30_000;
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

/** A standby with a restored copy forces a takeover; the relay takes its put and then never answers again. */
async function stuckTakeover() {
  const d = newDeviceSetSecret(), keys = turnKeys(d);
  const turn = new FakeTurnNetwork();
  const desktop = await createDeviceSigningKey("ghostly_desktop", { forceSeed: true });
  const tablet = await createDeviceSigningKey("ghostly_tablet", { forceSeed: true });
  const slots = [{ key: desktop.publicKey, name: "Desktop" }, { key: tablet.publicKey, name: "Tablet" }, null, null];
  const packet = await signTurnPacket(keys, { turn: 7, rev: 0, author: 0, active: 0, slots, instance: new Uint8Array(8).fill(1) }, (bytes) => desktop.sign(bytes));
  turn.seed(packet);
  await putDeviceRecord({
    v: 1, profile: "ghostly_tablet", state: "standby", saved: 1, turn: 7, rev: 0, takeovers: 0, earlierSets: [], turnPacket: toBase64Url(packet),
    deviceSet: [{ key: toBase64Url(desktop.publicKey), name: "Desktop" }, { key: toBase64Url(tablet.publicKey), name: "Tablet" }], activeSlot: 0, ownSlot: 1,
    d: toBase64Url(d), signingKey: tablet.kind, copy: "restored",
  });
  const shown: DeviceGateView[] = [];
  // The standby screen's links, as device-link-only mode runs them (`peer.ts`): with the turn watch.
  const links = new DeviceLinks({ profile: "ghostly_tablet", transport: pkarr.transport(), pollIntervals: RELAY_POLL_INTERVALS, createPeerConnection: () => fakePeerConnection("Tablet"), turn, watchTurn: true });
  engines.push(links);
  await settled(links.start({ gate: {} as DeviceGate, show: (view) => { shown.push(view); } }));
  await run(5_000);

  const relay = turn.source("https://relay.test");
  relay.beforePut = () => { relay.beforePut = undefined; relay.down = true; };
  const taken = await settled(links.call("deviceTakeover", { name: "Desktop" }) as Promise<{ kind: string }>);
  const record = (await readDeviceRecord("ghostly_tablet"))!;
  return { turn, relay, links, shown, taken, record };
}

describe("a forced takeover whose settle read a source never answers", () => {
  it("reads every 30 seconds, then says it cannot check, with the device still taking and nothing undone", async () => {
    const { turn, links, shown, taken, record } = await stuckTakeover();
    expect(taken.kind).toBe("wait");
    expect(record.state).toBe("taking");
    expect(record.settle?.sources).toEqual(["dht", "https://relay.test"]);
    expect(shown.at(-1)).toMatchObject({ state: "taking" });
    expect(shown.at(-1)?.unsettled).toBeUndefined();

    // Sooner than the 10-minute watch: a read every 30 seconds while it waits.
    const before = turn.reads();
    await run(2 * EVERY_MS + 5_000);
    expect(turn.reads() - before, "reads in the minute after the takeover").toBeGreaterThanOrEqual(2);
    expect(shown.at(-1)?.unsettled, "still within the bound").toBeUndefined();

    // Past the handoff's 2 minutes from the end of its put: "Can't check which device is active", with Try again.
    expect(await until(() => shown.at(-1)?.unsettled === true, HANDOFF_TIMINGS.settleMs)).toBe(true);
    expect(Date.now() - record.settle!.at!).toBeGreaterThanOrEqual(HANDOFF_TIMINGS.settleMs);
    // A check now answers that, not a wait for good.
    expect(await settled(links.call("deviceTurnCheck", null) as Promise<unknown>)).toMatchObject({ kind: "show", screen: "cannot-check" });

    // Only what the screen says changed: still `taking`, its put kept, never active, never back on standby.
    const now = (await readDeviceRecord("ghostly_tablet"))!;
    expect(now.state).toBe("taking");
    expect(now.turnPacket).toBe(record.turnPacket);
    expect(now.handoff?.step).toBe(record.handoff?.step);
    expect(shown.some((view) => view.reload)).toBe(false);

    // And the reads go back to the standby's pace.
    const after = turn.reads();
    await run(STANDBY_TURN_EVERY_MS / 2);
    expect(turn.reads() - after, "no 30-second reads past the bound").toBe(0);
  }, 120_000);

  it("Try again checks for 2 minutes more, and a source that answers again settles it", async () => {
    const { turn, relay, links, shown } = await stuckTakeover();
    expect(await until(() => shown.at(-1)?.unsettled === true, HANDOFF_TIMINGS.settleMs + 2 * EVERY_MS)).toBe(true);
    await run(STANDBY_TURN_EVERY_MS / 2);

    // Try again: the screen says it is checking again at once, and the reads come every 30 seconds again.
    const count = shown.length;
    const answer = await settled(links.call("deviceTurnCheck", { again: true }) as Promise<{ kind: string }>);
    expect(answer.kind).toBe("wait");
    expect(shown.slice(count).some((view) => view.state === "taking" && !view.unsettled)).toBe(true);
    expect(shown.at(-1)?.unsettled).toBeUndefined();
    const before = turn.reads();
    await run(2 * EVERY_MS + 5_000);
    expect(turn.reads() - before).toBeGreaterThanOrEqual(2);
    expect((await readDeviceRecord("ghostly_tablet"))!.state).toBe("taking");
    // Out of time once more: Try again again.
    expect(await until(() => shown.at(-1)?.unsettled === true, HANDOFF_TIMINGS.settleMs)).toBe(true);

    // The relay answers again: Try again's read settles it, and the pages start again into the gate.
    relay.down = false;
    await settled(links.call("deviceTurnCheck", { again: true }));
    expect((await readDeviceRecord("ghostly_tablet"))!.state).toBe("active");
    expect(shown.at(-1)).toMatchObject({ reload: true });
  }, 120_000);
});
