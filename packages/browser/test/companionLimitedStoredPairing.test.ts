import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, type GhostRecord, type Identity, type PkarrTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { COMPANION_SYNC_META_KEY, STORES, store, transact, wrap } from "../src/shared/idb";
// covers: devices.companion.app, devices.turn.limited

/*
 * While the engine is limited (the active device of a device set, before a good turn read), companion sync is not
 * started, but its stored record is still the profile's pairing: Profile → Companion sync must show it, and turning
 * it on or pairing must keep that device identity and its companions instead of saving a new identity over them.
 * A read of the stored record that fails never counts as "nothing stored".
 */

const quiet = (): PkarrTransport => ({
  publish: async (_identity: Identity, _records: GhostRecord[]) => {},
  publishPayload: async () => {},
  resolve: async () => null,
  describe: () => ({ protocol: "quiet", relays: [] }),
  turnRead: async () => [],
  turnPut: async () => [],
});

const nodes: GhostlyNode[] = [];
function engine(limited: boolean): GhostlyNode {
  const node = new GhostlyNode(
    { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() },
    { transport: quiet(), limited, automaticWallets: false },
  );
  nodes.push(node);
  const inner = node as unknown as Record<string, unknown>;
  vi.spyOn(inner as unknown as { startWallets(): Promise<void> }, "startWallets").mockResolvedValue();
  vi.spyOn(inner as unknown as { openStartedWallets(fresh: boolean): void }, "openStartedWallets").mockImplementation(() => {});
  return node;
}

async function storedRecord(): Promise<unknown> {
  const s = await store(STORES.settings, "readonly");
  return wrap<unknown>(s.get(COMPANION_SYNC_META_KEY));
}

/** Node A, started properly: companion sync on and paired with one companion; returns its device id and the companion's. */
async function pairedProfile(): Promise<{ deviceId: string; companion: string }> {
  const companion = createIdentity().pubKeyZ32;
  const before = engine(false);
  await before.start();
  const paired = await before.pairCompanion({ peerKey: `${companion}:Pi` });
  expect(paired.enabled).toBe(true);
  expect(paired.deviceId).toBeTruthy();
  await before.shutdown();
  return { deviceId: paired.deviceId!, companion };
}

const companionIds = (view: { companions: readonly { deviceId: string }[] }) => view.companions.map((c) => c.deviceId).sort();

beforeEach(async () => {
  const stores = [STORES.settings, STORES.links, STORES.messages, STORES.services];
  await transact(stores, (s) => { for (const name of stores) s[name].clear(); });
  await db.putSettings({ online: false } as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const node of nodes.splice(0)) await node.shutdown().catch(() => {});
});

describe("companion sync while the engine is limited", () => {
  it("shows the stored pairing, and turning it on keeps the device identity and its companions", async () => {
    const { deviceId, companion } = await pairedProfile();
    const made = engine(true);
    await made.start();
    expect(made.limited).toBe(true);

    const status = await made.companionStatus();
    expect(status.deviceId).toBe(deviceId);
    expect(status.enabled).toBe(true);
    expect(companionIds(status)).toEqual([companion]);

    const on = await made.companionSetEnabled({ enabled: true });
    expect(on.deviceId).toBe(deviceId);
    expect(companionIds(on)).toEqual([companion]);

    await made.leaveLimited();
    const after = await made.companionStatus();
    expect(after.deviceId).toBe(deviceId);
    expect(after.enabled).toBe(true);
    expect(companionIds(after)).toEqual([companion]);
  });

  it("pairing while limited adds the companion to the stored pairing, kept after the first good read and a restart", async () => {
    const { deviceId, companion } = await pairedProfile();
    const second = createIdentity().pubKeyZ32;
    const made = engine(true);
    await made.start();

    // The first companion call (before any status) is a pair, racing a switch-on: one read, one identity.
    const [paired, on] = await Promise.all([
      made.pairCompanion({ peerKey: `${second}:Laptop` }),
      made.companionSetEnabled({ enabled: true }),
    ]);
    expect(paired.deviceId).toBe(deviceId);
    expect(on.deviceId).toBe(deviceId);
    expect(companionIds(paired)).toEqual([companion, second].sort());

    await made.leaveLimited();
    expect((await made.companionStatus()).deviceId).toBe(deviceId);
    await made.shutdown();

    const later = engine(false);
    await later.start();
    const status = await later.companionStatus();
    expect(status.deviceId).toBe(deviceId);
    expect(companionIds(status)).toEqual([companion, second].sort());
  });

  it("leaving limited mode while a limited read of the stored record is running still starts companion sync", async () => {
    const { deviceId } = await pairedProfile();
    const made = engine(true);
    await made.start();

    const { CompanionPeerManager } = await import("../src/engine/companionPeer");
    const realLoad = CompanionPeerManager.prototype.load;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let loadEntered!: () => void;
    const entered = new Promise<void>((resolve) => { loadEntered = resolve; });
    vi.spyOn(CompanionPeerManager.prototype, "load").mockImplementation(async function (this: InstanceType<typeof CompanionPeerManager>) {
      loadEntered();
      await gate;
      return realLoad.call(this);
    });
    const started = vi.spyOn(CompanionPeerManager.prototype, "start");

    // The Companion sync section asks for the status (the limited read starts), then the first good turn read lands.
    const status = made.companionStatus();
    await entered;
    const left = made.leaveLimited();
    release();
    await Promise.all([status, left]);

    expect(started).toHaveBeenCalledTimes(1);
    expect((await made.companionStatus()).deviceId).toBe(deviceId);
  });

  it("a read of the stored record that fails refuses and leaves the record as it was", async () => {
    const { deviceId, companion } = await pairedProfile();
    const saved = await storedRecord();
    expect(saved).toBeTruthy();

    const made = engine(true);
    await made.start();
    const original = IDBObjectStore.prototype.get;
    const failing = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      if (key === "companionSync" || key === COMPANION_SYNC_META_KEY) throw new DOMException("The read failed", "UnknownError");
      return original.call(this, key);
    });

    await expect(made.companionStatus()).rejects.toThrow("companion-storeUnavailable");
    await expect(made.companionSetEnabled({ enabled: true })).rejects.toThrow("companion-storeUnavailable");
    await expect(made.pairCompanion({ peerKey: `${createIdentity().pubKeyZ32}:Other` })).rejects.toThrow("companion-storeUnavailable");
    failing.mockRestore();

    expect(await storedRecord()).toEqual(saved);
    // The next call reads it again and finds the stored pairing.
    const status = await made.companionStatus();
    expect(status.deviceId).toBe(deviceId);
    expect(companionIds(status)).toEqual([companion]);
  });
});
