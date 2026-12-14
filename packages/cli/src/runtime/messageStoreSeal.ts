import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { deserialize, serialize } from "node:v8";
import type { StoredMessage } from "@ghostly/browser/shared/types";

/**
 * Cryptographic sealing and HMAC blind indexing for `SqliteMessageStore` (`sealed: true`).
 *
 * Threat model and storage trade-offs:
 * - Row payloads (`messages.payload`) and chat summary labels (`chat_summaries.link_label`) are encrypted with
 *   AES-256-GCM under an HKDF-derived key, with AAD binding each ciphertext to its `(link_id, id)` or `link_id` record.
 * - `messages_fts` stays strictly empty (0 rows) so no full-text trigrams or tokens reach disk.
 * - String lookup columns (`link_id`, `scope_id`, `id`, `file_id`, `payment_id`, `wire_id`, `reply_to`, `reply_ref`,
 *   `card_kind`, `frame_t`) store deterministic HKDF-derived HMAC-SHA256 tags scoped by domain (and `linkId`), hiding
 *   the underlying strings while intentionally revealing equality among rows that share the same file, payment, wire id,
 *   reply target, or card kind so B-tree point lookups remain O(log N).
 * - Numeric timeline and boot metadata (`sort_ts`, `waiting_send`, `card_due`, and `chat_summaries` counts/timestamps)
 *   remain unencrypted in SQLite columns for indexed pagination and bounded boot reads.
 */

const SEAL_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const SEAL_KEY_BYTES = 32;
export const LOCKED_ERROR = "This profile is locked. Enter its passphrase first.";
export const KEY_CHECK_NAME = "key_check";
const KEY_CHECK_AAD = "ghostly-msg-sqlite/key-check/v1";
const KEY_CHECK_VALUE = Buffer.from("ghostly-ok", "utf8");

function deriveSubkeys(masterKey: Uint8Array): { encKey: Buffer; macKey: Buffer } {
  if (!(masterKey instanceof Uint8Array) || masterKey.byteLength !== SEAL_KEY_BYTES) {
    throw new Error(`Sealed SQLite message store requires a ${SEAL_KEY_BYTES}-byte key`);
  }
  return {
    encKey: Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), Buffer.from("ghostly-msg-sqlite/enc/v1"), SEAL_KEY_BYTES)),
    macKey: Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), Buffer.from("ghostly-msg-sqlite/mac/v1"), SEAL_KEY_BYTES)),
  };
}

/** The key a sealed profile's event journal (`EventHub`) seals its lines under, derived from the profile's storage key. */
export function eventsJournalKey(masterKey: Uint8Array): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), Buffer.from("ghostly-events/1"), SEAL_KEY_BYTES));
}

export function sealBlob(encKey: Buffer, aad: string, plain: Uint8Array): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", encKey, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const out = Buffer.allocUnsafe(1 + IV_BYTES + TAG_BYTES + ct.length);
  out[0] = SEAL_VERSION;
  iv.copy(out, 1);
  cipher.getAuthTag().copy(out, 1 + IV_BYTES);
  ct.copy(out, 1 + IV_BYTES + TAG_BYTES);
  return out;
}

export function openBlob(encKey: Buffer, aad: string, sealed: Uint8Array, failureMessage: string): Buffer {
  if (sealed.byteLength < 1 + IV_BYTES + TAG_BYTES || sealed[0] !== SEAL_VERSION) throw new Error(failureMessage);
  const buf = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  try {
    const decipher = createDecipheriv("aes-256-gcm", encKey, buf.subarray(1, 1 + IV_BYTES));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(buf.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(buf.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    throw new Error(failureMessage);
  }
}

export class MessageStoreSeal {
  private encKey: Buffer | null = null;
  private macKey: Buffer | null = null;

  constructor(readonly sealed: boolean) {}

  get locked(): boolean {
    return this.sealed && (this.encKey === null || this.macKey === null);
  }

  ensureUnlocked(): void {
    if (this.locked) throw new Error(LOCKED_ERROR);
  }

  unlock(
    masterKey: Uint8Array,
    readCheck: () => Uint8Array | undefined,
    writeCheck: (sealed: Buffer) => void,
  ): void {
    if (!this.sealed) return;
    const { encKey, macKey } = deriveSubkeys(masterKey);
    const check = readCheck();
    if (check) {
      try {
        if (!openBlob(encKey, KEY_CHECK_AAD, check, "Wrong profile key").equals(KEY_CHECK_VALUE)) {
          throw new Error("Wrong profile key");
        }
      } catch (error) {
        encKey.fill(0);
        macKey.fill(0);
        throw error;
      }
    } else {
      writeCheck(sealBlob(encKey, KEY_CHECK_AAD, KEY_CHECK_VALUE));
    }
    this.lock();
    this.encKey = encKey;
    this.macKey = macKey;
  }

  lock(): void {
    if (this.encKey) { this.encKey.fill(0); this.encKey = null; }
    if (this.macKey) { this.macKey.fill(0); this.macKey = null; }
  }

  private tag(domain: string, value: string): string {
    return createHmac("sha256", this.macKey!).update(domain).update("\0").update(value).digest("base64url");
  }

  linkCol(linkId: string): string { return this.sealed ? this.tag("link", linkId) : linkId; }
  scopeCol(scopeId: string): string { return this.sealed ? this.tag("scope", scopeId) : scopeId; }
  idCol(linkId: string, id: string): string { return this.sealed ? this.tag(`id:${linkId}`, id) : id; }

  optTag(domain: string, value: unknown): string | null {
    if (typeof value !== "string") return null;
    return this.sealed ? this.tag(domain, value) : value;
  }

  encodeRow(linkCol: string, idCol: string, message: StoredMessage): Buffer {
    const raw = serialize(message);
    return this.sealed ? sealBlob(this.encKey!, `ghostly-msg-sqlite/row/v1\n${linkCol}\n${idCol}`, raw) : raw;
  }

  decodeRow(linkCol: string, idCol: string, payload: Uint8Array): StoredMessage {
    if (!this.sealed) return deserialize(payload) as StoredMessage;
    const raw = openBlob(
      this.encKey!,
      `ghostly-msg-sqlite/row/v1\n${linkCol}\n${idCol}`,
      payload,
      "A sealed message row could not be opened: it was changed, or it belongs to another record",
    );
    return deserialize(raw) as StoredMessage;
  }

  encodeSummaryLabel(linkCol: string, linkId: string): Buffer {
    const plain = Buffer.from(linkId, "utf8");
    return this.sealed ? sealBlob(this.encKey!, `ghostly-msg-sqlite/summary/v1\n${linkCol}`, plain) : plain;
  }

  decodeSummaryLabel(linkCol: string, label: Uint8Array): string {
    return this.sealed
      ? openBlob(this.encKey!, `ghostly-msg-sqlite/summary/v1\n${linkCol}`, label, "A sealed chat summary could not be opened").toString("utf8")
      : Buffer.from(label).toString("utf8");
  }
}
