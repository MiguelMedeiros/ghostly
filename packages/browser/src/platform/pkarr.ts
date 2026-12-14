import { createIdentity, identityFromSeedB64 } from "@ghostly/core";
import type { PkarrPlatform } from "../../../../apps/ui/src/lib/pkarr";

/**
 * Browser peer `PkarrPlatform` implementation. Keys are derived locally;
 * publishing and resolving belong to the peer engine, never to a page.
 */
export const createKeypair: PkarrPlatform["createKeypair"] = async () => {
  const identity = createIdentity();
  return { seedB64: identity.seedB64, pubKeyZ32: identity.pubKeyZ32 };
};

export const getPublicKeyFromSeed: PkarrPlatform["getPublicKeyFromSeed"] = async (seedB64) =>
  identityFromSeedB64(seedB64).pubKeyZ32;

const notInPages = (): never => {
  throw new Error("Pkarr is handled by the Ghostly peer, not by the page");
};
export const publishMessages: PkarrPlatform["publishMessages"] = notInPages;
export const resolveMessages: PkarrPlatform["resolveMessages"] = notInPages;

export const pkarrPlatform: PkarrPlatform = {
  createKeypair,
  getPublicKeyFromSeed,
  publishMessages,
  resolveMessages,
};
