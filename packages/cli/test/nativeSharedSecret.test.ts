import { randomBytes } from "node:crypto";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it, vi } from "vitest";
import { nativeSharedSecret } from "../src/nativeEd25519";
// covers: headless.one-shot, headless.daemon

// noble's x25519 is frozen: a spy cannot go on it, so the module hands out a counting getSharedSecret.
const noble = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@noble/curves/ed25519.js", async (original) => {
  const mod = await original<typeof import("@noble/curves/ed25519.js")>();
  return { ...mod, x25519: { ...mod.x25519, getSharedSecret: (secretKey: Uint8Array, publicKey: Uint8Array) => { noble.calls++; return mod.x25519.getSharedSecret(secretKey, publicKey); } } };
});

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * A daemon's start, and each command run without one, computes one X25519 secret for every chat of the profile (its
 * pinned DHT mailboxes and envelope key): noble's took 1.3 s of a 2,000-chat start (~0.65-0.9 ms each), Node's ~0.15-0.2 ms.
 */
describe("an X25519 secret in the CLI", () => {
  it("is the secret noble computes, for any secret and public key, unclamped and with the key's top bit set too", () => {
    const secrets = [new Uint8Array(32).fill(0xff), ...Array.from({ length: 200 }, () => randomBytes(32))];
    const keys = [ed25519.utils.toMontgomery(ed25519.getPublicKey(randomBytes(32))), ...Array.from({ length: 200 }, () => x25519.getPublicKey(randomBytes(32)))];
    keys[7]![31]! |= 0x80;
    secrets.forEach((secret, i) => {
      const key = keys[i]!;
      expect(hex(nativeSharedSecret(secret, key))).toBe(hex(x25519.getSharedSecret(secret, key)));
    });
  });

  it("throws on a key of small order, as noble does", () => {
    const secret = randomBytes(32);
    for (const key of [new Uint8Array(32), Uint8Array.from({ length: 32 }, (_, i) => i === 0 ? 1 : 0)]) {
      expect(() => nativeSharedSecret(secret, key)).toThrow();
      expect(() => x25519.getSharedSecret(secret, key)).toThrow();
    }
  });

  it("is computed by Node's X25519 once the engine's runtime is loaded, not by noble", async () => {
    await import("../src/runtime/engine");
    const { sharedSecret, identityFromSeed } = await import("@ghostly/core");
    const mine = randomBytes(32), theirs = randomBytes(32);
    noble.calls = 0;
    const shared = sharedSecret(mine, identityFromSeed(theirs).publicKey);
    expect(noble.calls).toBe(0);
    expect(shared).toEqual(sharedSecret(theirs, identityFromSeed(mine).publicKey));
    expect(hex(shared)).toBe(hex(x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(mine), ed25519.utils.toMontgomery(identityFromSeed(theirs).publicKey))));
  });
});
