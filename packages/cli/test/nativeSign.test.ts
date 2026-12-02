import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it, vi } from "vitest";
import { nativeSign } from "../src/nativeEd25519";
// covers: headless.one-shot, headless.daemon

// noble's ed25519 is frozen: a spy cannot go on it, so the module hands out a counting sign.
const noble = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@noble/curves/ed25519.js", async (original) => {
  const mod = await original<typeof import("@noble/curves/ed25519.js")>();
  return { ...mod, ed25519: { ...mod.ed25519, sign: (message: Uint8Array, seed: Uint8Array) => { noble.calls++; return mod.ed25519.sign(message, seed); } } };
});

/**
 * A daemon's start, and each command run without one, signs two things for every chat of the profile again (its
 * capability record and its DHT envelope): noble's took 0.37-0.6 s of a 1.5 s start at 300 chats, Node's 0.08-0.11 s.
 * Ed25519 signs with no randomness, so they are the same bytes.
 */
describe("a signature in the CLI", () => {
  it("is the signature noble makes, for any seed and message", () => {
    const seeds = [new Uint8Array(32), new Uint8Array(32).fill(0xff), ...Array.from({ length: 200 }, () => randomBytes(32))];
    const messages = [new Uint8Array(0), new Uint8Array(1000).fill(7), ...Array.from({ length: 200 }, (_, i) => randomBytes(i * 13))];
    seeds.forEach((seed, i) => {
      const message = messages[i]!;
      expect(Buffer.from(nativeSign(message, seed)).toString("hex")).toBe(Buffer.from(ed25519.sign(message, seed)).toString("hex"));
    });
  });

  it("is made by Node's Ed25519 once the engine's runtime is loaded, not by noble", async () => {
    await import("../src/runtime/engine");
    const { sign, verify, identityFromSeed } = await import("@ghostly/core");
    const seed = randomBytes(32), message = randomBytes(300);
    noble.calls = 0;
    const signature = sign(message, seed);
    expect(noble.calls).toBe(0);
    expect(signature).toEqual(ed25519.sign(message, seed));
    expect(verify(signature, message, identityFromSeed(seed).publicKey)).toBe(true);
  });
});
