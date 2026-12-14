// Copied from packages/core/src/bytes.ts by apps/website/scripts/sync-store-core.mjs. Edit core's file, then run npm run sync:store-core.
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function utf8Encode(str: string): Uint8Array {
  return textEncoder.encode(str);
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

type NativeToBase64 = (this: Uint8Array, options?: { alphabet?: "base64" | "base64url"; omitPadding?: boolean }) => string;
/** `Uint8Array.prototype.toBase64` (Node 25+, Chrome 140+, Firefox 133+, Safari 18.2+): ~200x the JS below. */
const nativeToBase64 = (Uint8Array.prototype as { toBase64?: NativeToBase64 }).toBase64;
type NativeFromBase64 = (str: string, options?: { alphabet?: "base64" | "base64url" }) => Uint8Array;
/** `Uint8Array.fromBase64`, same runtimes: ~15x the atob loop below on a shared app's or a file's 16 KiB chunks. */
const nativeFromBase64 = (Uint8Array as { fromBase64?: NativeFromBase64 }).fromBase64;

const tableOf = (chars: string) => Uint8Array.from(chars, (c) => c.charCodeAt(0));
const BASE64_TABLE = tableOf("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const BASE64URL_TABLE = tableOf("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_");

/**
 * Base64 where the runtime has no native encoder (Node 22 and 24, older WebViews): the characters go into bytes and
 * become one string at the end. Every file chunk is encoded (files/3 `pf-data`), so this is on a transfer's path.
 */
function encodeBase64(bytes: Uint8Array, table: Uint8Array, pad: boolean): string {
  const out = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  let o = 0, i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out[o++] = table[n >>> 18];
    out[o++] = table[(n >>> 12) & 63];
    out[o++] = table[(n >>> 6) & 63];
    out[o++] = table[n & 63];
  }
  const rest = bytes.length - i;
  if (rest) {
    const n = (bytes[i] << 16) | (rest === 2 ? bytes[i + 1] << 8 : 0);
    out[o++] = table[n >>> 18];
    out[o++] = table[(n >>> 12) & 63];
    if (rest === 2) out[o++] = table[(n >>> 6) & 63];
    else if (pad) out[o++] = 61; // "="
    if (pad) out[o++] = 61;
  }
  return textDecoder.decode(out.subarray(0, o));
}

export function toBase64(bytes: Uint8Array): string {
  return nativeToBase64 ? nativeToBase64.call(bytes) : encodeBase64(bytes, BASE64_TABLE, true);
}

/**
 * The native decoder where it takes the text; anything it refuses (the other alphabet in a base64url text, a
 * dangling "=") goes through atob as before, so what decodes and what throws do not change.
 */
function nativeDecode(str: string, alphabet: "base64" | "base64url"): Uint8Array | undefined {
  if (!nativeFromBase64) return undefined;
  try {
    return nativeFromBase64(str, { alphabet });
  } catch {
    return undefined;
  }
}

function decodeBase64(str: string): Uint8Array {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function fromBase64(str: string): Uint8Array {
  return nativeDecode(str, "base64") ?? decodeBase64(str);
}

export function toBase64Url(bytes: Uint8Array): string {
  return nativeToBase64 ? nativeToBase64.call(bytes, { alphabet: "base64url", omitPadding: true }) : encodeBase64(bytes, BASE64URL_TABLE, false);
}

/** Spaces atob skips, but only after the "=" below counted them: such a text keeps the old path (and its refusal). */
const ASCII_SPACE = /[\t\n\f\r ]/;

export function fromBase64Url(str: string): Uint8Array {
  const native = ASCII_SPACE.test(str) ? undefined : nativeDecode(str, "base64url");
  if (native) return native;
  let b = str.replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  return decodeBase64(b);
}

const Z32_ALPHABET = "ybndrfg8ejkmcpqxot1uwisza345h769";

export function toZ32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += Z32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += Z32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function fromZ32(str: string): Uint8Array {
  const out = new Uint8Array(Math.floor((str.length * 5) / 8));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of str) {
    const v = Z32_ALPHABET.indexOf(char);
    if (v < 0) throw new Error(`Invalid z-base-32 character: ${char}`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return out;
}

/**
 * A 32-byte key written as the one z-base-32 spelling `toZ32` produces: 52 characters that decode to 32 bytes and
 * encode back to the same string. The last character carries four zero padding bits, so each key has exactly one
 * spelling and keys may be compared as strings (WISP 02). Any other spelling is not a key here.
 */
export function isZ32Key(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 52) return false;
  try { return toZ32(fromZ32(value)) === value; } catch { return false; }
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export const APP_BUNDLE_MAGIC = "GHOSTLYAPP1";

/** A z-base32 Ed25519 public key: 52 characters that decode to 32 bytes and encode back to the same text. */
export function isAppKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/.test(value)) return false;
  const bytes = fromZ32(value);
  return bytes.length === 32 && toZ32(bytes) === value;
}

/** A SHA-256 in base64url without padding: 43 characters that decode to 32 bytes and encode back to the same text. */
export function isAppHash(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  return toBase64Url(fromBase64Url(value)) === value;
}

/** An app reference, `<publisher key>/<name>`. */
export const APP_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export function isAppRef(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const slash = value.indexOf("/");
  return slash === 52 && isAppKey(value.slice(0, 52)) && APP_NAME.test(value.slice(53));
}
export function appRef(publisher: string, name: string): string {
  return `${publisher}/${name}`;
}
/** The publisher key of a reference. */
export function appRefPublisher(ref: string): string {
  return ref.slice(0, 52);
}

/**
 * The publisher fingerprint people see: the first 16 z-base32 characters of the key (80 bits), in four groups.
 */
export function appFingerprint(key: string): string {
  return (key.slice(0, 16).match(/.{1,4}/g) ?? []).join(" ");
}

/**
 * Lets the thread go for one turn: what waits (input, drawing, timers, port messages, IndexedDB answers) runs, then the
 * caller goes on. A message to itself, queued behind the page's other tasks. Never `scheduler.yield()`: in Chromium its
 * continuation outranks every normal task, so a paced read of 4096 revocations held the page's timers, its apps' broker
 * ports and IndexedDB for the whole 1.8 s. Never `setTimeout(0)` but as the last resort: from the fifth nested timer on
 * the browser waits at least 4 ms (HTML's clamp), which made that read take 60% longer than the work, and a hidden tab
 * runs timers once a second.
 */
export function yieldThread(): Promise<void> {
  if (typeof MessageChannel === "function") {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A pause for a loop of short steps: `await pause()` after each step lets the thread go once `sliceMs` of work has
 * run since the last time, and answers at once otherwise.
 */
export function pacer(sliceMs: number): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < sliceMs) return undefined;
    return yieldThread().then(() => {
      since = performance.now();
    });
  };
}
