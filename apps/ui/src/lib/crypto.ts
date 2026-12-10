import { getPlatformHost } from "./platformHost";

export interface CryptoPlatform {
  generateEncryptionKey(): Promise<string>;
  encrypt(plaintext: string, keyB64: string): Promise<string>;
  decrypt(encoded: string, keyB64: string): Promise<string>;
  toBase64Url(bytes: Uint8Array): Promise<string>;
  fromBase64Url(str: string): Uint8Array;
}

export function generateEncryptionKey(): Promise<string> {
  return getPlatformHost().crypto.generateEncryptionKey();
}

export function encrypt(plaintext: string, keyB64: string): Promise<string> {
  return getPlatformHost().crypto.encrypt(plaintext, keyB64);
}

export function decrypt(encoded: string, keyB64: string): Promise<string> {
  return getPlatformHost().crypto.decrypt(encoded, keyB64);
}

export function toBase64Url(bytes: Uint8Array): Promise<string> {
  return getPlatformHost().crypto.toBase64Url(bytes);
}

export function fromBase64Url(str: string): Uint8Array {
  return getPlatformHost().crypto.fromBase64Url(str);
}
