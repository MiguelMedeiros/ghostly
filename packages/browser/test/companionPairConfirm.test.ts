// covers: devices.companion.app
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, newDeviceSetSecret, toBase64Url } from "@ghostly/core";
import { encodeCompanionPairingCode } from "../src/engine/companionPeer";
import { GhostlyNode } from "../src/engine/node";
import { clearProfileStores, setDatabaseName } from "../src/shared/idb";

/**
 * A pasted pairing code changes what is already paired only when the caller says so: one whose secret would replace
 * this device set's while other companions are paired, and one for a device revoked here, are refused until confirmed.
 * The name a code carries loses its direction and invisible characters.
 */
describe("pairing a code over what is already paired", () => {
  let profileSeq = 0;
  let node: GhostlyNode;
  const code = (key: Uint8Array, name: string, secret = newDeviceSetSecret()) =>
    encodeCompanionPairingCode({ deviceSetSecret: toBase64Url(secret), deviceKey: toBase64Url(key), role: "companion", name });

  beforeEach(async () => {
    setDatabaseName(`companion-pair-confirm-${++profileSeq}`);
    const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn(), onDeviceGate: vi.fn() };
    node = new GhostlyNode(events, {
      automaticWallets: false,
      singleDevice: true,
      offline: true,
      transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "mem", relays: [] }) },
    });
    await node.start();
  });

  afterEach(async () => {
    await node.shutdown();
    await clearProfileStores();
  });

  it("refuses a code that would replace the secret of a set with other companions, until asked", async () => {
    const mine = createIdentity();
    const first = await node.pairCompanion({ pairingCode: code(mine.publicKey, "Home Pi") });
    expect(first.companions.map((c) => c.name)).toEqual(["Home Pi"]);
    const secretBefore = (await node.companionStatus({ showSecret: true })).deviceSetSecret;

    const theirs = createIdentity();
    const theirCode = code(theirs.publicKey, "Home Pi 2");
    await expect(node.pairCompanion({ pairingCode: theirCode })).rejects.toThrow(/^companion-replaces-secret: /);
    const after = await node.companionStatus({ showSecret: true });
    expect(after.companions.map((c) => c.deviceId)).toEqual([mine.pubKeyZ32]);
    expect(after.deviceSetSecret).toBe(secretBefore);
    expect(after.rePairNeeded).toBeUndefined();

    const taken = await node.pairCompanion({ pairingCode: theirCode, replaceSecret: true });
    expect(taken.companions.map((c) => c.deviceId).sort()).toEqual([mine.pubKeyZ32, theirs.pubKeyZ32].sort());
    expect(taken.rePairNeeded).toEqual(["Home Pi"]);
  });

  it("re-pairing the same device with a new secret, alone in the set, needs no confirm", async () => {
    const mine = createIdentity();
    await node.pairCompanion({ pairingCode: code(mine.publicKey, "Home Pi") });
    const again = await node.pairCompanion({ pairingCode: code(mine.publicKey, "Home Pi") });
    expect(again.companions.map((c) => c.deviceId)).toEqual([mine.pubKeyZ32]);
  });

  it("does not take back a revoked device from its old code unless asked", async () => {
    const lost = createIdentity();
    const lostCode = code(lost.publicKey, "Laptop");
    await node.pairCompanion({ pairingCode: lostCode });
    await node.revokeCompanion({ device: lost.pubKeyZ32 });
    expect((await node.companionStatus()).companions).toHaveLength(0);

    await expect(node.pairCompanion({ pairingCode: lostCode })).rejects.toThrow(/^companion-revoked-device: /);
    await expect(node.pairCompanion({ peerKey: lost.pubKeyZ32 })).rejects.toThrow(/^companion-revoked-device: /);
    expect((await node.companionStatus()).companions).toHaveLength(0);

    const back = await node.pairCompanion({ pairingCode: lostCode, readmitRevoked: true });
    expect(back.companions.map((c) => c.deviceId)).toEqual([lost.pubKeyZ32]);
  });

  it("drops direction and invisible characters from the name a code or a caller gives", async () => {
    const one = createIdentity();
    const paired = await node.pairCompanion({ pairingCode: code(one.publicKey, "Home‮⁦ Pi​") });
    expect(paired.companions[0]!.name).toBe("Home Pi");
    const renamed = await node.pairCompanion({ peerKey: one.pubKeyZ32, name: "⁧Desk\u0007" });
    expect(renamed.companions[0]!.name).toBe("Desk");
    const blank = await node.pairCompanion({ peerKey: one.pubKeyZ32, name: "‮​" });
    expect(blank.companions[0]!.name).toBeNull();
  });
});
