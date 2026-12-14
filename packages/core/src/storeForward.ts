import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, fromBase64Url, randomBytes, toBase64Url, utf8Decode, utf8Encode } from "./bytes";
import { encrypt, tryDecrypt } from "./crypto";
import { isPublicAddress } from "./domainProofs";
import { identityFromSeed, identityFromSeedB64, publicKeyFromZ32, sign, verify, type Identity } from "./identity";
import type { LinkParams } from "./invite";
import { underLocalSuffix } from "./localNames";
import { measureRecords, MAX_DNS_PACKET_BYTES, type GhostRecord, type SignedPacket } from "./pkarr";

/**
 * Store-and-forward for an away contact (WISP 404 draft, `hold/1`).
 *
 * What a person sends while the contact is away is sealed into a *bundle* (signed by the sender's
 * participation key, then encrypted to a key only the two of them can derive), put in the sender's
 * own storage (WISP 1000), and named in a *manifest* the storage also holds. A small signed, encrypted
 * *pointer* record on a per-link Pkarr key tells the contact where the manifest is (a URL that expires)
 * and which of the contact's own bundles have been received. Storage and relays see ciphertext, sizes
 * and timing only. Nothing here promises forward secrecy or retention beyond the bounds below.
 */
export const HOLD_CAPABILITY = "hold/1" as const;
export const HOLD_LIMITS = {
  /** One bundle, ciphertext and header included: a picture, not a video. */
  maxBundleBytes: 8 * 1024 * 1024,
  /** All bundles held for one contact at once. */
  maxMailboxBytes: 64 * 1024 * 1024,
  maxMailboxBundles: 64,
  /** A bundle not picked up by then is dropped by its sender. The longest a presigned URL lives, too. */
  ttlMs: 7 * 24 * 60 * 60_000,
  maxTextBytes: 16 * 1024,
  maxPaymentRequestBytes: 64 * 1024,
  maxManifestBytes: 64 * 1024,
  /**
   * How far past one lifetime from now an expiry may reach by the reader's clock: the sender's clock may be ahead, and
   * a day covers any clock that is merely wrong. Nothing else about a pointer or a bundle is held against this clock.
   */
  clockSkewMs: 24 * 60 * 60_000,
} as const;
/**
 * How far before its own clock a sender dates its pointer and its manifest, and ends the lifetimes it gives. A reader
 * refuses nothing for those dates: `rev` orders pointers and `seq` orders items, both kept by the reader. Apps up to
 * 1.0.2 refuse a pointer or a manifest dated more than a minute past their clock, and an expiry more than a minute
 * past one lifetime from now, each without a word: the items of a sender whose clock ran two minutes fast were never
 * fetched. Dated back, a sender up to about eleven minutes ahead is read by them.
 */
export const HOLD_DATED_BACK_MS = 10 * 60_000;

/**
 * What a file takes of one bundle: its bytes and a video's poster, which rides in the header's meta (up to 12 KiB,
 * ~16 KiB as base64url). The 4 KiB a sender keeps below `maxBundleBytes` covers the header's other fields, a name and a
 * reply, not that: a video just under the limit was held, sealed past one bundle and failed.
 */
export function heldFileBytes(file: { size: number; video?: { poster?: string } }): number {
  return file.size + (file.video?.poster?.length ?? 0);
}

/** What a sender keeps below `maxBundleBytes` for a held item's header: a name, a reply and its other fields. */
export const HOLD_HEADER_ROOM = 4096;

/**
 * Whether a file fits one held bundle (`heldFileBytes`): held for an away contact, or else it waits for a live chat.
 * The sender's choice and every word said about it read this one rule.
 */
export function holdsFile(file: { size: number; video?: { poster?: string } }): boolean {
  return heldFileBytes(file) <= HOLD_LIMITS.maxBundleBytes - HOLD_HEADER_ROOM;
}

export type HoldKind = "text" | "file" | "pay-req" | "manifest";
const KINDS: readonly string[] = ["text", "file", "pay-req", "manifest"];
const WIRE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAILBOX = /^[A-Za-z0-9_-]{22}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/;
const MAGIC = utf8Encode("GHLD");
const VERSION = 1;
const NONCE = 24;
/** A bundle sealed by the chat's ratchet (WISP 4xx § Held items). */
const RATCHETED = 2;
type HoldItem = { mailbox: string; seq: number; id: string; ts: number; kind: HoldKind; meta?: unknown; expires: number };

export interface HoldFileMeta { name: string; size: number; mime: string }
/** One held bundle as the manifest lists it: where to get it, and what to expect. */
export type HoldManifestEntry = [seq: number, id: string, kind: Exclude<HoldKind, "manifest">, bytes: number, url: string, expires: number];
export interface HoldHeader {
  v: 1;
  /** Rendezvous keys, as the sender sees the link. */
  from: string;
  to: string;
  /** Participation keys: who signed, who may open. */
  author: string;
  recipient: string;
  mailbox: string;
  seq: number;
  id: string;
  ts: number;
  kind: HoldKind;
  meta: unknown;
  /** base64url SHA-256 of the body. */
  digest: string;
  expires: number;
}
export interface HoldPointer {
  rev: number;
  issued: number;
  /** When the manifest URL stops working. */
  expires: number;
  manifestUrl: string | null;
  /** Highest sequence the publisher has held for the reader. */
  top: number;
  /** Highest sequence the publisher received from the reader. */
  ack: number;
  count: number;
  bytes: number;
  /** Sequences of the reader's items this publisher refused (changed, oversized, not for it): at most the last 32. */
  refused: number[];
}

/** Why a bundle, manifest or pointer was refused. Never a reason to trust it a little. */
export class HoldRefusedError extends Error {
  /** The bytes the chat's ratchet opened, when it opened them before the item was refused: the caller commits them. */
  ratcheted?: Uint8Array;
  constructor(readonly reason: "size" | "format" | "tampered" | "not-for-me" | "author" | "signature" | "digest" | "limits" | "expired" | "plain", message: string) {
    super(message);
  }
}

const bodyDigest = (body: Uint8Array) => toBase64Url(sha256(body));
const newMailbox = () => toBase64Url(randomBytes(16)).slice(0, 22);
export { newMailbox as newHoldMailbox };

/**
 * Everything derived once per link for this feature: my pointer key, the contact's pointer address and
 * the key that seals bundles and pointers between the two participation keys. Needs a pinned contact.
 */
export class HoldKeys {
  readonly from: string;
  readonly to: string;
  readonly me: string;
  readonly peer: string;
  /** Publishes my pointer. */
  readonly identity: Identity;
  /** Where the contact publishes its pointer. */
  readonly peerAddress: string;
  private readonly seed: Uint8Array;
  private readonly sealKey: Uint8Array;

  constructor(params: LinkParams, participationSeedB64: string, peerKey: string) {
    this.from = identityFromSeedB64(params.seedB64).pubKeyZ32;
    this.to = params.peerPubKeyZ32;
    const mine = identityFromSeedB64(participationSeedB64);
    this.seed = mine.seed;
    this.me = mine.pubKeyZ32;
    this.peer = peerKey;
    const secret = fromBase64Url(params.encKeyB64);
    const context = JSON.stringify(["ghostly-hold/1", [this.from, this.to].sort()]);
    const derive = (label: string) => hkdf(sha256, secret, utf8Encode(context), utf8Encode(label), 32);
    this.identity = identityFromSeed(derive(`pointer:${this.from}`));
    this.peerAddress = identityFromSeed(derive(`pointer:${this.to}`)).pubKeyZ32;
    const shared = x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(this.seed), ed25519.utils.toMontgomery(publicKeyFromZ32(peerKey)));
    this.sealKey = hkdf(sha256, shared, derive("envelope"), utf8Encode("ghostly-hold-envelope/1"), 32);
  }

  /** Seals one item for the contact: signed with my participation key, encrypted to our shared key. */
  seal(item: HoldItem, body: Uint8Array): Uint8Array {
    const nonce = randomBytes(NONCE);
    const box = xsalsa20poly1305(this.sealKey, nonce).encrypt(this.inner(item, body));
    return concatBytes(MAGIC, new Uint8Array([VERSION]), nonce, box);
  }
  /**
   * The same item as a version-2 bundle (WISP 4xx § Held items): the same plaintext, sealed by the chat's ratchet
   * (`seal`, which saves the ratchet's state before it returns), so the bundle can be uploaded once this returns.
   */
  async sealRatcheted(item: HoldItem, body: Uint8Array, seal: (plaintext: Uint8Array) => Promise<Uint8Array>): Promise<Uint8Array> {
    return concatBytes(MAGIC, new Uint8Array([RATCHETED]), await seal(this.inner(item, body)));
  }
  /** What a bundle seals: the header's length, the signed header, the body. */
  private inner(item: HoldItem, body: Uint8Array): Uint8Array {
    const fields = [VERSION, this.from, this.to, this.me, this.peer, item.mailbox, item.seq, item.id, item.ts, item.kind, item.meta ?? null, bodyDigest(body), item.expires];
    const signature = toBase64Url(sign(utf8Encode(JSON.stringify(["ghostly-hold-bundle", fields])), this.seed));
    const header = utf8Encode(JSON.stringify([fields, signature]));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, header.length);
    return concatBytes(length, header, body);
  }

  /**
   * Opens a bundle the contact sealed for me. Everything is checked before anything is returned: the
   * authenticated encryption, the header's shape, that it names this link, this contact and me, the
   * signature, the body digest and the limits of its kind. `loopback`: see `isHoldUrl`.
   */
  /**
   * `ratchet`: opens a version-2 bundle's sealed bytes (WISP 4xx), without keeping anything; absent, one is from a newer
   * Ghostly. `refusePlain`: a ratcheted item from this contact opened here, so a version-1 item other than the manifest is
   * refused (WISP 4xx § Downgrade). `ratcheted` in the result: the bytes the ratchet opened, for the caller to commit once
   * the item is stored.
   */
  open(bytes: Uint8Array, expect: { maxBytes?: number; mailbox?: string; now?: number; loopback?: boolean; ratchet?: (sealed: Uint8Array) => Uint8Array | null; refusePlain?: boolean } = {}): { header: HoldHeader; body: Uint8Array; ratcheted?: Uint8Array } {
    const now = expect.now ?? Date.now();
    if (bytes.length > (expect.maxBytes ?? HOLD_LIMITS.maxBundleBytes)) throw new HoldRefusedError("size", "The held item is larger than allowed");
    if (bytes.length < MAGIC.length + 1 + 16 + 4 || !MAGIC.every((b, i) => bytes[i] === b)) throw new HoldRefusedError("format", "Not a held item");
    const version = bytes[MAGIC.length];
    if (version !== VERSION && (version !== RATCHETED || !expect.ratchet)) throw new HoldRefusedError("format", "Held item from a newer Ghostly");
    let plain: Uint8Array | null, ratcheted: Uint8Array | undefined;
    if (version === RATCHETED) {
      ratcheted = bytes.subarray(MAGIC.length + 1);
      try { plain = expect.ratchet!(ratcheted); } catch { plain = null; }
      if (!plain) throw new HoldRefusedError("tampered", "The held item was changed, is not for this chat, or was opened already");
    } else {
      if (bytes.length < MAGIC.length + 1 + NONCE + 16 + 4) throw new HoldRefusedError("format", "Not a held item");
      try { plain = xsalsa20poly1305(this.sealKey, bytes.subarray(MAGIC.length + 1, MAGIC.length + 1 + NONCE)).decrypt(bytes.subarray(MAGIC.length + 1 + NONCE)); }
      catch { throw new HoldRefusedError("tampered", "The held item was changed or is not for this chat"); }
    }
    try { return this.read(plain, ratcheted, expect, now); }
    catch (error) {
      // Opened, then refused: the ratchet's bytes go with the refusal, so the key is used up and the lane heard all the same.
      if (error instanceof HoldRefusedError && ratcheted) error.ratcheted = ratcheted;
      throw error;
    }
  }
  /** The checks of `open` once the bundle is decrypted. */
  private read(plain: Uint8Array, ratcheted: Uint8Array | undefined, expect: { mailbox?: string; loopback?: boolean; refusePlain?: boolean }, now: number): { header: HoldHeader; body: Uint8Array; ratcheted?: Uint8Array } {
    if (plain.length < 4) throw new HoldRefusedError("format", "Not a held item");
    const headerLength = new DataView(plain.buffer, plain.byteOffset, 4).getUint32(0);
    if (headerLength > 128 * 1024 || 4 + headerLength > plain.length) throw new HoldRefusedError("format", "Not a held item");
    let parsed: unknown;
    try { parsed = JSON.parse(utf8Decode(plain.subarray(4, 4 + headerLength))); } catch { throw new HoldRefusedError("format", "Not a held item"); }
    if (!Array.isArray(parsed) || parsed.length !== 2 || !Array.isArray(parsed[0]) || parsed[0].length !== 13 || typeof parsed[1] !== "string" || !SIG.test(parsed[1])) throw new HoldRefusedError("format", "Not a held item");
    const [fields, signature] = parsed as [unknown[], string];
    const [v, from, to, author, recipient, mailbox, seq, id, ts, kind, meta, digest, expires] = fields;
    if (v !== VERSION || typeof from !== "string" || typeof to !== "string" || typeof author !== "string" || typeof recipient !== "string" || typeof mailbox !== "string" || !MAILBOX.test(mailbox) ||
      !Number.isSafeInteger(seq) || (seq as number) < 0 || typeof id !== "string" || !WIRE_ID.test(id) || !Number.isSafeInteger(ts) || (ts as number) <= 0 ||
      typeof kind !== "string" || !KINDS.includes(kind) || typeof digest !== "string" || !Number.isSafeInteger(expires)) throw new HoldRefusedError("format", "Not a held item");
    // Both directions of this link are sealed with the same key: the header says which one this is.
    if (from !== this.to || to !== this.from || recipient !== this.me) throw new HoldRefusedError("not-for-me", "The held item is for another chat");
    if (author !== this.peer) throw new HoldRefusedError("author", "The held item was not signed by this contact");
    if (expect.mailbox && mailbox !== expect.mailbox) throw new HoldRefusedError("not-for-me", "The held item is from another mailbox");
    let valid: boolean;
    try { valid = verify(fromBase64Url(signature), utf8Encode(JSON.stringify(["ghostly-hold-bundle", fields])), publicKeyFromZ32(author)); } catch { valid = false; }
    if (!valid) throw new HoldRefusedError("signature", "The held item's signature does not check out");
    const body = plain.subarray(4 + headerLength);
    if (bodyDigest(body) !== digest) throw new HoldRefusedError("digest", "The held item's content does not match its header");
    // Its `ts` is its sender's clock, often minutes from this one: nothing is refused for it. It was, past a minute
    // ahead, and for good: the item's sequence was passed, and its sender told "could not be verified as yours, or was
    // too large". What stops an item from being taken twice is its sequence (the manifest's, the pointer's `rev`).
    // The item may be older than its upload (a retry, a message written offline); its expiry may not reach past one
    // lifetime from now, give or take what the sender's clock is ahead.
    if ((expires as number) <= (ts as number) || (expires as number) > now + HOLD_LIMITS.ttlMs + HOLD_LIMITS.clockSkewMs) throw new HoldRefusedError("limits", "The held item's lifetime is out of bounds");
    const header: HoldHeader = { v: 1, from, to, author, recipient, mailbox, seq: seq as number, id, ts: ts as number, kind: kind as HoldKind, meta, digest, expires: expires as number };
    // The manifest is always sealed as before; anything else from a contact whose items come ratcheted must be ratcheted.
    if (!ratcheted && expect.refusePlain && kind !== "manifest") throw new HoldRefusedError("plain", "The held item was sealed without forward secrecy, which this chat no longer takes");
    checkKind(header, body, expect.loopback);
    return { header, body, ...(ratcheted && { ratcheted }) };
  }

  /** My pointer, as records to publish under `identity`. Throws when it cannot fit a packet. */
  pointerRecords(pointer: HoldPointer, now = Date.now()): GhostRecord[] {
    const body = [VERSION, pointer.rev, pointer.issued, pointer.expires, pointer.manifestUrl, pointer.top, pointer.ack, pointer.count, pointer.bytes, pointer.refused.slice(-32)];
    const signature = toBase64Url(sign(utf8Encode(JSON.stringify(["ghostly-hold-pointer", this.from, this.to, body])), this.seed));
    const ttl = Math.min(24 * 3600, Math.max(60, Math.ceil((pointer.expires - now) / 1000)));
    const records = [{ label: "_hold", value: encrypt(JSON.stringify([body, signature]), this.sealKey), ttl }];
    if (measureRecords(this.identity.pubKeyZ32, records) > MAX_DNS_PACKET_BYTES) throw new Error("The storage address is too long for a DHT packet. Use a shorter endpoint or prefix.");
    return records;
  }

  /**
   * The contact's pointer out of its packet, or null when the packet is not one of its pointers. Its `issued` is the
   * contact's clock and refuses nothing: an older pointer cannot take a newer one's place because of `rev`. The
   * manifest's address is held to what an item's is (`isHoldUrl`): it is fetched as soon as the pointer is read.
   */
  readPointer(packet: SignedPacket, loopback = false): HoldPointer | null {
    if (packet.pubKeyZ32 !== this.peerAddress || measureRecords(packet.pubKeyZ32, packet.records) > MAX_DNS_PACKET_BYTES) return null;
    const records = packet.records.filter(r => r.label === "_hold");
    if (records.length !== 1) return null;
    const plain = tryDecrypt(records[0].value, this.sealKey);
    if (!plain) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(plain); } catch { return null; }
    if (!Array.isArray(parsed) || parsed.length !== 2 || !Array.isArray(parsed[0]) || (parsed[0].length !== 9 && parsed[0].length !== 10) || typeof parsed[1] !== "string" || !SIG.test(parsed[1])) return null;
    const [body, signature] = parsed as [unknown[], string];
    const [v, rev, issued, expires, manifestUrl, top, ack, count, bytes, refused = []] = body;
    if (v !== VERSION || ![rev, issued, expires, top, ack, count, bytes].every(n => Number.isSafeInteger(n) && (n as number) >= 0) ||
      (manifestUrl !== null && !isHoldUrl(manifestUrl, loopback)) ||
      !Array.isArray(refused) || refused.length > 32 || !refused.every(n => Number.isSafeInteger(n) && (n as number) > 0)) return null;
    try {
      if (!verify(fromBase64Url(signature), utf8Encode(JSON.stringify(["ghostly-hold-pointer", this.to, this.from, body])), publicKeyFromZ32(this.peer))) return null;
    } catch { return null; }
    return { rev: rev as number, issued: issued as number, expires: expires as number, manifestUrl: manifestUrl as string | null, top: top as number, ack: ack as number, count: count as number, bytes: bytes as number, refused: refused as number[] };
  }
}

/**
 * A URL a bundle or manifest may be fetched from. The contact chose it and this device fetches it on its own, so it
 * is HTTPS, without a user or password, at a public name or a public IPv4 address: never this machine or its network.
 * A name with no dot or under a local suffix is a local one. A public name may still resolve to a local address:
 * where the host can resolve, its `fetch` refuses that too (the CLI's, packages/cli/src/runtime/holdFetch.ts, and
 * Desktop's, apps/desktop/src/hold_fetch.rs).
 * `loopback` adds plain HTTP to this machine, for a test against a local server; no shipped app passes it.
 */
export function isHoldUrl(value: unknown, loopback = false): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (loopback && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(host)) return true;
  if (url.protocol !== "https:" || !host.includes(".") || host.startsWith("[") || underLocalSuffix(host)) return false;
  // A URL's IPv4 host is always written as four decimal numbers, whatever form it was given in.
  return !/^\d+\.\d+\.\d+\.\d+$/.test(host) || isPublicAddress(Uint8Array.from(host.split("."), Number));
}

/** The limits of each kind, on the way in. */
function checkKind(header: HoldHeader, body: Uint8Array, loopback = false): void {
  const bad = (message: string) => new HoldRefusedError("limits", message);
  switch (header.kind) {
    case "text":
      if (body.length > HOLD_LIMITS.maxTextBytes) throw bad("The held text is too long");
      try { utf8Decode(body); } catch { throw bad("The held text is not text"); }
      return;
    case "pay-req":
      if (body.length > HOLD_LIMITS.maxPaymentRequestBytes) throw bad("The held payment request is too large");
      return;
    case "file": {
      const meta = header.meta as Partial<HoldFileMeta> | null;
      if (!meta || typeof meta !== "object" || typeof meta.name !== "string" || meta.name.length > 255 || typeof meta.mime !== "string" || meta.mime.length > 255 || meta.size !== body.length) throw bad("The held file does not match its description");
      return;
    }
    case "manifest": {
      if (body.length !== 0) throw bad("A manifest carries no body");
      readManifest(header.meta, loopback);
      return;
    }
  }
}

/** The entries of a manifest, checked: strictly increasing sequences, bounded sizes, fetchable URLs. */
export function readManifest(meta: unknown, loopback = false): HoldManifestEntry[] {
  const bad = (message: string) => new HoldRefusedError("limits", message);
  const entries = (meta as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries) || entries.length > HOLD_LIMITS.maxMailboxBundles) throw bad("The manifest lists too many items");
  let last = 0, total = 0;
  const out: HoldManifestEntry[] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 6) throw bad("The manifest is malformed");
    const [seq, id, kind, bytes, url, expires] = entry;
    if (!Number.isSafeInteger(seq) || seq <= last || typeof id !== "string" || !WIRE_ID.test(id) || typeof kind !== "string" || !KINDS.includes(kind) || kind === "manifest" ||
      !Number.isSafeInteger(bytes) || bytes < 0 || bytes > HOLD_LIMITS.maxBundleBytes || !isHoldUrl(url, loopback) || !Number.isSafeInteger(expires)) throw bad("The manifest is malformed");
    last = seq; total += bytes;
    if (total > HOLD_LIMITS.maxMailboxBytes) throw bad("The manifest lists more than a mailbox may hold");
    out.push([seq, id, kind as HoldManifestEntry[2], bytes, url, expires]);
  }
  return out;
}
