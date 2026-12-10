import { createPrivateKey, createPublicKey, diffieHellman, sign, verify, type KeyObject } from "node:crypto";
import type { AppSignatureFastPath, PublicKeyFastPath, SharedSecretFastPath, SignFastPath } from "@ghostly/core";

/*
 * Node's Ed25519 (OpenSSL's): a signature in tens of microseconds, where the core's portable check takes most of a
 * millisecond, so a list of 4096 revocations is checked in a fraction of a second. OpenSSL verifies as RFC 8032 writes it
 * without the cofactor and compares R byte for byte, which is what the core's fast path asks (see AppSignatureFastPath).
 */

/** SubjectPublicKeyInfo of an Ed25519 key (RFC 8410), before its 32 bytes. */
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
/** PKCS #8 of an Ed25519 private key (RFC 8410), before its 32-byte seed. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
/** The key objects of the keys seen lately: a list repeats its publishers, a group its members (up to 256). */
const keys = new Map<string, KeyObject>();
const KEYS_MAX = 1024;

export const nativeEd25519: AppSignatureFastPath = (signature, message, publicKey) => {
  const id = Buffer.from(publicKey).toString("hex");
  let key = keys.get(id);
  if (!key) {
    key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: "der", type: "spki" });
    if (keys.size >= KEYS_MAX) keys.clear();
    keys.set(id, key);
  }
  return verify(null, message, key, signature);
};

/**
 * A seed's public key by Node's Ed25519: ~0.08 ms, where noble's takes ~0.3 ms in a fresh process. A one-shot command
 * derives two for each chat of the profile at its start (its own seed and its participation seed): 400 at 200 chats.
 */
export const nativePublicKey: PublicKeyFastPath = (seed) =>
  createPublicKey(privateKeyOf(seed)).export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length);

/**
 * A signature by Node's Ed25519: ~0.1 ms, where noble's takes ~0.5-0.7 ms. A daemon's start, and a one-shot's, signs
 * two for each chat again (its capability record and its DHT envelope): 600 at 300 chats, 0.4 s by noble. The key object is never kept, so neither is the seed.
 */
export const nativeSign: SignFastPath = (message, seed) => sign(null, message, privateKeyOf(seed));

const privateKeyOf = (seed: Uint8Array): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });

/** SubjectPublicKeyInfo and PKCS #8 of an X25519 key (RFC 8410), before its 32 bytes. */
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/**
 * An X25519 shared secret by Node's (OpenSSL's): ~0.15-0.2 ms, where noble's takes ~0.65-0.9 ms. A daemon's start, and
 * a one-shot's, computes one for each chat at its first DHT mailbox read: 1.3 s of a 2,000-chat start by noble. OpenSSL
 * clamps the secret and masks the key's top bit as RFC 7748 asks, so it is the secret noble computes; on a key of small
 * order it throws, and noble refuses it too. The key objects are never kept, so neither is the secret.
 */
export const nativeSharedSecret: SharedSecretFastPath = (secretKey, publicKey) => diffieHellman({
  privateKey: createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, secretKey]), format: "der", type: "pkcs8" }),
  publicKey: createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, publicKey]), format: "der", type: "spki" }),
});
