// covers: devices.remove, devices.companion.app
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, newDeviceSetSecret, toBase64Url } from "@ghostly/core";
import { encodeCompanionPairingCode } from "../src/engine/companionPeer";
import { GhostlyNode } from "../src/engine/node";
import { clearProfileStores, setDatabaseName } from "../src/shared/idb";

/*
 * A removed device (Remove, or Lost or stolen) holds a copy of the companion sync key and shared secret: they move
 * with the profile. Its removal makes this device a new companion key and a new shared secret, so that copy no longer
 * passes for this device, and every paired companion is asked to pair again.
 */
describe("removing a device rotates the companion identity", () => {
  let profileSeq = 0;
  const companion = createIdentity();
  const code = encodeCompanionPairingCode({ deviceSetSecret: toBase64Url(newDeviceSetSecret()), deviceKey: toBase64Url(companion.publicKey), role: "companion", name: "Home Pi" });
  const transport = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "mem", relays: [] }) };
  const makeNode = () => new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn(), onDeviceGate: vi.fn() }, { automaticWallets: false, singleDevice: true, offline: true, transport });
  const REMOVED = "P".repeat(43);

  beforeEach(() => {
    setDatabaseName(`companion-rotate-on-remove-${++profileSeq}`);
  });

  afterEach(async () => {
    await clearProfileStores();
  });

  it("a new companion key and secret, and every companion asked to pair again, kept across a restart", async () => {
    const node = makeNode();
    await node.start();
    let after: Awaited<ReturnType<typeof node.companionStatus>>;
    let before: Awaited<ReturnType<typeof node.companionStatus>>;
    try {
      await node.pairCompanion({ pairingCode: code });
      before = await node.companionStatus({ showSecret: true });
      expect(before.rePairNeeded).toBeUndefined();

      await (node as unknown as { afterDeviceRemoved(key: string): Promise<void> }).afterDeviceRemoved(REMOVED);

      after = await node.companionStatus({ showSecret: true });
      expect(after.deviceKey).not.toBe(before.deviceKey);
      expect(after.deviceSetSecret).not.toBe(before.deviceSetSecret);
      expect(after.rePairNeeded).toEqual(["Home Pi"]);
      expect(after.companions.map((c) => [c.name, c.needsRePair])).toEqual([["Home Pi", true]]);
    } finally {
      await node.shutdown();
    }

    const again = makeNode();
    await again.start();
    try {
      const read = await again.companionStatus({ showSecret: true });
      expect(read.deviceKey).toBe(after.deviceKey);
      expect(read.deviceSetSecret).toBe(after.deviceSetSecret);
      expect(read.rePairNeeded).toEqual(["Home Pi"]);
    } finally {
      await again.shutdown();
    }
  });

  it("a profile with no companion sync gets none", async () => {
    const node = makeNode();
    await node.start();
    try {
      await (node as unknown as { afterDeviceRemoved(key: string): Promise<void> }).afterDeviceRemoved(REMOVED);
      const status = await node.companionStatus();
      expect(status.deviceKey).toBeNull();
      expect(status.companions).toEqual([]);
    } finally {
      await node.shutdown();
    }
  });
});
