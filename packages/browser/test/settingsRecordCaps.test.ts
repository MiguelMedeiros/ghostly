// covers: settings.network.relays, settings.network.turn, push.wake.send, devices.gate
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ICE_SERVERS, MAX_PKARR_RELAYS, MAX_PUSH_RELAY_LENGTH, createIdentity, enrollGrantFrame, newDeviceSetSecret, readEnrollGrant } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { deviceNetworkOf, saveDeviceNetwork } from "../src/devices/network";
import { firstDeviceSet } from "../src/devices/setup";
import { DEVICE_KEYS_DB, closeDeviceKeysDb } from "../src/devices/signingKey";
import { closeDevicesDb, enrollDevice, readDeviceRecord } from "../src/devices/store";
import { pushRelayProblem } from "../src/shared/pushRelay";
import { shownAddress } from "../src/shared/shownAddress";
import type { Settings } from "../src/shared/types";
import { dropDevicesDatabase } from "./helpers/deviceRecord";

/*
 * Settings takes no more Pkarr relays, ICE servers or push relay characters than the device record's copy of the
 * network settings holds (`MAX_PKARR_RELAYS`, `MAX_ICE_SERVERS`, `MAX_PUSH_RELAY_LENGTH`): past them, adding a device
 * failed and the copy stopped following the settings. Values saved over them before load as saved.
 */

const relays = (n: number) => Array.from({ length: n }, (_, i) => `https://r${i}.example.org`);
const iceServers = (n: number) => Array.from({ length: n }, (_, i) => ({ urls: `turn:t${i}.example.org:3478`, username: "u", credential: "c" }));
const PUSH = "https://push.example.org/";
const pushRelay = (length: number) => PUSH + "a".repeat(length - PUSH.length);
const SAVED = { online: false, nick: "", relays: relays(1), iceServers: [], mints: [], mintsInitialized: true } as Settings;

const dropKeys = () => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(DEVICE_KEYS_DB); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });

describe("the network settings the device record's copy holds", () => {
  // A transport the engine tells the relays (`configure`), as the Desktop's: relays are kept as they read, each once.
  const transport = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }), configure: vi.fn() };
  let node: GhostlyNode | undefined;
  beforeEach(async () => { await closeDevicesDb(); await closeDeviceKeysDb(); await dropDevicesDatabase(); await dropKeys(); });
  afterEach(async () => { await node?.shutdown(); node = undefined; vi.unstubAllGlobals(); });
  async function started(saved: Partial<Settings> = {}) {
    await db.putSettings({ ...SAVED, ...saved });
    vi.stubGlobal("RTCPeerConnection", undefined);
    node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport: transport as never, automaticWallets: false, nativeTransports: {} });
    await node.start();
    return node;
  }

  it("Settings takes as many Pkarr relays as the copy holds, each counted once, and refuses one more", async () => {
    const engine = await started();
    await engine.updateSettings({ settings: { relays: relays(MAX_PKARR_RELAYS) } });
    expect(engine.getSettings().relays).toEqual(relays(MAX_PKARR_RELAYS));
    // A relay given twice is one relay, as it is kept.
    await engine.updateSettings({ settings: { relays: [...relays(MAX_PKARR_RELAYS), relays(1)[0]] } });
    await expect(engine.updateSettings({ settings: { relays: relays(MAX_PKARR_RELAYS + 1) } })).rejects.toThrow(`Use at most ${MAX_PKARR_RELAYS} Pkarr relays`);
    expect(engine.getSettings().relays).toEqual(relays(MAX_PKARR_RELAYS));
    expect((await db.getSettings())?.relays).toEqual(relays(MAX_PKARR_RELAYS));
  });

  it("Settings takes as many ICE servers as the copy holds, and refuses one more", async () => {
    const engine = await started();
    await engine.updateSettings({ settings: { iceServers: iceServers(MAX_ICE_SERVERS) } });
    expect(engine.getSettings().iceServers).toEqual(iceServers(MAX_ICE_SERVERS));
    await expect(engine.updateSettings({ settings: { iceServers: iceServers(MAX_ICE_SERVERS + 1) } })).rejects.toThrow(`Use at most ${MAX_ICE_SERVERS} ICE servers`);
    expect(engine.getSettings().iceServers).toEqual(iceServers(MAX_ICE_SERVERS));
  });

  it("Settings takes a push relay address as long as the copy holds, and asks for a shorter one past it", async () => {
    expect(pushRelayProblem(pushRelay(MAX_PUSH_RELAY_LENGTH))).toBeNull();
    const long = pushRelay(MAX_PUSH_RELAY_LENGTH + 1);
    // Said as every relay address is (`shownAddress`): cut at 32 characters, no login.
    expect(pushRelayProblem(long)).toBe(`Use a shorter relay address: https://push.example.org/${"a".repeat(15)}…`);
    expect(pushRelayProblem(`https://user:secret@push.example.org/${"a".repeat(MAX_PUSH_RELAY_LENGTH)}`)).toBe(`Use a shorter relay address: https://push.example.org/${"a".repeat(15)}…`);
    const engine = await started();
    await engine.updateSettings({ settings: { pushRelay: pushRelay(MAX_PUSH_RELAY_LENGTH) } });
    await expect(engine.updateSettings({ settings: { pushRelay: long } })).rejects.toThrow(`Use a shorter relay address: ${shownAddress(long)}`);
    expect(engine.getSettings().pushRelay).toBe(pushRelay(MAX_PUSH_RELAY_LENGTH));
  });

  it("loads values saved over them before as saved: none dropped", async () => {
    const saved = { relays: relays(MAX_PKARR_RELAYS + 1), iceServers: iceServers(MAX_ICE_SERVERS + 1), pushRelay: pushRelay(MAX_PUSH_RELAY_LENGTH + 1) };
    const engine = await started(saved);
    expect(engine.getSettings()).toMatchObject(saved);
  });

  it("values saved over them before, sent again as kept (in any order), are taken: Read relays and Hide my IP switch on such a profile", async () => {
    const over = { relays: relays(MAX_PKARR_RELAYS + 1), iceServers: iceServers(MAX_ICE_SERVERS + 1), pushRelay: pushRelay(MAX_PUSH_RELAY_LENGTH + 1) };
    const engine = await started(over);
    // Settings, Network's switches send the relay list as saved, nothing else of it.
    const saved = engine.getSettings().relays;
    await engine.updateSettings({ settings: { relays: saved, readRelays: true } });
    expect(engine.getSettings().readRelays).toBe(true);
    await engine.updateSettings({ settings: { relays: [...saved].reverse(), relayOnly: true } });
    expect(engine.getSettings().relayOnly).toBe(true);
    await engine.updateSettings({ settings: { relays: saved, relayOnly: false } });
    expect(engine.getSettings().relayOnly).toBeUndefined();
    // The ICE servers and the push relay as saved, too (a client that sends the whole network back).
    await engine.updateSettings({ settings: { iceServers: [...over.iceServers].reverse(), pushRelay: over.pushRelay } });
    expect((await db.getSettings())?.relays).toHaveLength(MAX_PKARR_RELAYS + 1);
    // A list over the cap that differs from the one kept (one relay changed, one added, one server changed) is new.
    const kept = engine.getSettings();
    const changed = [{ relays: [...saved.slice(1), "https://other.example.org"] }, { relays: [...saved, "https://other.example.org"] }];
    for (const settings of changed) await expect(engine.updateSettings({ settings })).rejects.toThrow(`Use at most ${MAX_PKARR_RELAYS} Pkarr relays`);
    await expect(engine.updateSettings({ settings: { iceServers: [...over.iceServers.slice(1), iceServers(MAX_ICE_SERVERS + 2)[MAX_ICE_SERVERS + 1]] } })).rejects.toThrow(`Use at most ${MAX_ICE_SERVERS} ICE servers`);
    const longer = pushRelay(MAX_PUSH_RELAY_LENGTH + 2);
    await expect(engine.updateSettings({ settings: { pushRelay: longer } })).rejects.toThrow(`Use a shorter relay address: ${shownAddress(longer)}`);
    expect(engine.getSettings()).toEqual(kept);
    expect(pushRelayProblem(over.pushRelay, over.pushRelay)).toBeNull();
  });

  it("Settings takes a Pkarr relay or TURN server address as long as the copy and a grant hold, and asks for a shorter one past it", async () => {
    const relay = (length: number) => { const base = "https://r.example.org/"; return base + "a".repeat(length - base.length); };
    const turn = (length: number) => { const base = "turn:t.example.org:3478, turn:"; return { urls: base + "a".repeat(length - base.length - ".example.org".length) + ".example.org", username: "u", credential: "c" }; };
    const engine = await started();
    await engine.updateSettings({ settings: { relays: [relay(2048)], iceServers: [turn(2048)] } });
    const long = relay(2049);
    await expect(engine.updateSettings({ settings: { relays: [long] } })).rejects.toThrow(`Use a shorter relay address: ${shownAddress(long)}`);
    await expect(engine.updateSettings({ settings: { iceServers: [turn(2049)] } })).rejects.toThrow("Use a shorter TURN server address");
    expect(engine.getSettings()).toMatchObject({ relays: [relay(2048)], iceServers: [turn(2048)] });
    // What Settings took, a new device takes from the grant: adding a device works.
    const [a, b] = [createIdentity(), createIdentity()];
    const grant = enrollGrantFrame({ d: newDeviceSetSecret(), set: [{ key: a.publicKey, name: "A" }, { key: b.publicKey, name: "B" }], turn: 1, rev: 0, network: deviceNetworkOf(engine.getSettings()) });
    expect(readEnrollGrant(JSON.parse(JSON.stringify(grant)), a.publicKey, b.publicKey)?.network).toMatchObject({ relays: [relay(2048)], iceServers: [turn(2048)] });
  });

  it("a Pkarr relay or TURN server address saved longer before, sent again as kept, is taken", async () => {
    const relay = `https://r.example.org/${"a".repeat(2100)}`, server = { urls: `turn:${"a".repeat(2100)}.example.org:3478`, username: "u", credential: "c" };
    const engine = await started({ relays: [relay], iceServers: [server] });
    await engine.updateSettings({ settings: { relays: [relay], readRelays: true } });
    await engine.updateSettings({ settings: { iceServers: [{ ...server, credential: "new" }] } });
    expect(engine.getSettings()).toMatchObject({ relays: [relay], readRelays: true, iceServers: [{ ...server, credential: "new" }] });
  });

  it("the copy holds each of them at its cap, and is refused one past it", async () => {
    await enrollDevice("ghostly", "active", await firstDeviceSet("ghostly", newDeviceSetSecret(), "MacBook"));
    const network = { relays: relays(MAX_PKARR_RELAYS), iceServers: iceServers(MAX_ICE_SERVERS), pushRelay: pushRelay(MAX_PUSH_RELAY_LENGTH) };
    expect((await saveDeviceNetwork("ghostly", { online: true, ...network }))!.network).toEqual(network);
    expect((await readDeviceRecord("ghostly"))!.network).toEqual(network);
    for (const over of [{ relays: relays(MAX_PKARR_RELAYS + 1) }, { iceServers: iceServers(MAX_ICE_SERVERS + 1) }, { pushRelay: pushRelay(MAX_PUSH_RELAY_LENGTH + 1) }]) {
      await expect(saveDeviceNetwork("ghostly", { online: true, ...network, ...over })).rejects.toThrow();
    }
    expect((await readDeviceRecord("ghostly"))!.network).toEqual(network);
  });
});
