import * as core from "@ghostly/core";
import type { CryptoPlatform } from "../../../../apps/ui/src/lib/crypto";

/** Browser peer `CryptoPlatform` implementation backed by `@ghostly/core` secretbox. */
export const generateEncryptionKey: CryptoPlatform["generateEncryptionKey"] = async () =>
  core.toBase64Url(core.generateEncryptionKey());

export const encrypt: CryptoPlatform["encrypt"] = async (plaintext, keyB64) =>
  core.encrypt(plaintext, core.fromBase64Url(keyB64));

export const decrypt: CryptoPlatform["decrypt"] = async (encoded, keyB64) =>
  core.decrypt(encoded, core.fromBase64Url(keyB64));

export const toBase64Url: CryptoPlatform["toBase64Url"] = async (bytes) => core.toBase64Url(bytes);
export const fromBase64Url: CryptoPlatform["fromBase64Url"] = (str) => core.fromBase64Url(str);

export const cryptoPlatform: CryptoPlatform = {
  generateEncryptionKey,
  encrypt,
  decrypt,
  toBase64Url,
  fromBase64Url,
};
