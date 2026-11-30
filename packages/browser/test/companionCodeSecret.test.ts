// covers: devices.companion.app
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, newDeviceSetSecret, toBase64Url } from "@ghostly/core";
import { encodeCompanionPairingCode, parseCompanionPairingCode } from "../src/engine/companionPeer";
import { GhostlyNode } from "../src/engine/node";
import { clearProfileStores, setDatabaseName } from "../src/shared/idb";

/** A pairing code whose own secret is damaged is a damaged code: the Shared secret field, left empty, is not at fault. */
describe("a pairing code whose secret is damaged", () => {
  let profileSeq = 0;
  const companion = createIdentity();
  const keyB64 = toBase64Url(companion.publicKey);
  const secretB64 = toBase64Url(newDeviceSetSecret());
  const code = (secret: string) => encodeCompanionPairingCode({ deviceSetSecret: secret, deviceKey: keyB64, role: "companion", name: "Home Pi" });
  // One character changed to one base64url does not have: the code still splits into its parts.
  const damaged = code(`${secretB64.slice(0, 10)}*${secretB64.slice(11)}`);

  beforeEach(() => {
    setDatabaseName(`companion-code-secret-${++profileSeq}`);
  });

  afterEach(async () => {
    await clearProfileStores();
  });

  it("is refused as a damaged code, in the code and in the CLI's JSON alike", () => {
    expect(() => parseCompanionPairingCode(damaged)).toThrow(/^companion-bad-code: /);
    expect(() => parseCompanionPairingCode(code(secretB64.slice(0, 30)))).toThrow(/^companion-bad-code: /);
    expect(() => parseCompanionPairingCode(JSON.stringify({ deviceKey: keyB64, deviceSetSecret: `${secretB64}x` }))).toThrow(/^companion-bad-code: /);
    // A secret copied hidden still says how to reveal it, and a whole code still parses.
    expect(() => parseCompanionPairingCode(code("<hidden>"))).toThrow(/^companion-secret-hidden: /);
    expect(toBase64Url(parseCompanionPairingCode(code(secretB64)).deviceSetSecret!)).toBe(secretB64);
  });

  it("Pair companion says the code is damaged; a bad secret typed in its own field is still the field's", async () => {
    const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn(), onDeviceGate: vi.fn() };
    const node = new GhostlyNode(events, {
      automaticWallets: false,
      singleDevice: true,
      offline: true,
      transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "mem", relays: [] }) },
    });
    await node.start();
    try {
      await expect(node.pairCompanion({ pairingCode: damaged })).rejects.toThrow(/^companion-bad-code: /);
      await expect(node.pairCompanion({ pairingCode: code(secretB64), deviceSetSecret: "not a secret" })).rejects.toThrow(/^companion-bad-secret: /);
      await expect(node.pairCompanion({ peerKey: companion.pubKeyZ32, deviceSetSecret: "not a secret" })).rejects.toThrow(/^companion-bad-secret: /);
      expect((await node.companionStatus()).companions).toHaveLength(0);
    } finally {
      await node.shutdown();
    }
  });
});
