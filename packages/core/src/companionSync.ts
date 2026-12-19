import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { bytesEqual, concatBytes, fromBase64Url, randomBytes, toBase64Url, utf8Decode, utf8Encode } from "./bytes";
import { canonicalJson, canonicalJsonBytes, type JsonValue } from "./canonicalJson";
import { COMPANION_SYNC_CAPABILITY, deviceKeyZ32, deviceLinkSecret } from "./deviceLink";
import { verify } from "./identity";
import type { Signer } from "./signer";

/*
 * `companion-sync/1` (WISP 07): mutually authenticated forward-secret companion channel and monotonic per-scope
 * delta convergence engine for an enrolled headless CLI companion peer and interactive Desktop/Mobile/Web devices.
 *
 * Pure protocol and state machine: nothing here touches storage or sockets. Wallet Mainnet keys and spends, raw
 * secret material, and revoked or un-enrolled devices are refused at both local and wire boundaries.
 */

export { COMPANION_SYNC_CAPABILITY };
export const COMPANION_SYNC_VERSION = 1 as const;

export const COMPANION_AUTH_INIT = "companion-auth-init" as const;
export const COMPANION_AUTH_RESP = "companion-auth-resp" as const;
export const COMPANION_FRAME = "companion-frame" as const;
export const COMPANION_HELLO_MORE_BATCH_ID = "hello-more" as const;

export const COMPANION_SYNC_LIMITS = {
  version: COMPANION_SYNC_VERSION,
  maxHandshakeBytes: 4_096,
  maxFrameBytes: 131_072,
  maxBatchBytes: 65_536,
  minBatchBytes: 1_024,
  maxBatchItems: 128,
  maxItemBytes: 32_768,
  maxScopesPerHello: 1_024,
  maxCursorsPerBatch: 512,
  maxTrackedScopesPerPeer: 65_536,
  maxScopeLength: 72,
  maxItemIdLength: 128,
  maxPayloadDepth: 6,
  maxPayloadKeys: 64,
  defaultMaxEntriesPerScope: 4_096,
  maxDroppedScopes: 4_096,
  maxDevices: 5,
} as const;

export type CompanionRole = "client" | "companion";
export type CompanionScope = `chat:${string}` | `group:${string}` | "contacts" | "settings";

export type CompanionDeltaKind =
  | "chat.message" | "chat.edit" | "chat.delete" | "chat.reaction" | "chat.read" | "chat.pin"
  | "group.message" | "group.edit" | "group.delete" | "group.reaction" | "group.read" | "group.meta" | "group.checkpoint"
  | "contact.upsert" | "contact.remove" | "contact.verify"
  | "setting.set" | "setting.delete";

export type CompanionErrorCode =
  | "deviceRevoked"
  | "untrustedDevice"
  | "authFailed"
  | "aeadFailed"
  | "frameReplay"
  | "frameOutOfOrder"
  | "sessionMismatch"
  | "unsupportedVersion"
  | "frameTooLarge"
  | "invalidScope"
  | "invalidPayload"
  | "walletMainnetForbidden"
  | "secretMaterialForbidden"
  | "singleWriterProtected";

export type CompanionResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: CompanionErrorCode; detail?: string };

export interface CompanionX25519KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export interface CompanionDeviceEntry {
  /** Enrolled Ed25519 device signing public key (32 bytes). */
  key: Uint8Array;
  /** Role within the profile's device set. */
  role: CompanionRole;
  /** Optional display name. */
  name?: string;
  /** Optional pinned static X25519 public key (32 bytes). */
  x25519PublicKey?: Uint8Array;
}

export interface CompanionAuthInitFrame {
  t: typeof COMPANION_AUTH_INIT;
  v: number;
  sid: string;
  from: string;
  to: string;
  role: CompanionRole;
  eph: string;
  sx?: string;
  sig: string;
}

export interface CompanionAuthRespFrame {
  t: typeof COMPANION_AUTH_RESP;
  v: number;
  sid: string;
  from: string;
  to: string;
  role: CompanionRole;
  eph: string;
  sx?: string;
  kc: string;
  sig: string;
}

export interface CompanionEncryptedFrame {
  t: typeof COMPANION_FRAME;
  sid: string;
  seq: number;
  ct: string;
}

export type CompanionWireFrame = CompanionAuthInitFrame | CompanionAuthRespFrame | CompanionEncryptedFrame;

export interface CompanionDeltaRecord {
  scope: CompanionScope;
  seq: number;
  itemId: string;
  revision: number;
  kind: CompanionDeltaKind;
  timestamp: number;
  authorDevice: string;
  deleted?: boolean;
  payload: { [key: string]: JsonValue };
  digest: string;
}

export interface CompanionDeltaInput {
  scope: CompanionScope;
  itemId: string;
  revision: number;
  kind: CompanionDeltaKind;
  timestamp: number;
  deleted?: boolean;
  payload: { [key: string]: JsonValue };
}

export interface CompanionHelloMessage {
  type: "sync.hello";
  version: number;
  deviceId: string;
  role: CompanionRole;
  cursors: Record<string, number>;
  scopes?: CompanionScope[];
  appendCursors?: boolean;
  moreCursors?: boolean;
  maxBatchBytes?: number;
  maxBatchItems?: number;
}

export interface CompanionDeltaMessage {
  type: "sync.delta";
  batchId: string;
  items: CompanionDeltaRecord[];
  cursors: Record<string, number>;
  compactedFrom?: Record<string, number>;
  hasMore: boolean;
}

export interface CompanionAckMessage {
  type: "sync.ack";
  batchId: string;
  cursors: Record<string, number>;
}

export type CompanionSyncMessage = CompanionHelloMessage | CompanionDeltaMessage | CompanionAckMessage;

export type CompanionActionCheckInput =
  | { kind: "wallet.spend"; network: "mainnet" | "testnet"; explicitOwnerConfirm?: boolean }
  | { kind: "wallet.key-sync"; network: "mainnet" | "testnet" }
  | { kind: "group.admin-commit"; holdsTurnLease: boolean }
  | { kind: "ratchet.send"; holdsTurnLease: boolean }
  | { kind: "sync.catchup" };

const KEY_B64 = /^[A-Za-z0-9_-]{43}$/;
const SIG_B64 = /^[A-Za-z0-9_-]{86}$/;
const SID_B64 = /^[A-Za-z0-9_-]{22}$/;
const B64_URL = /^[A-Za-z0-9_-]+$/;
const TRANSCRIPT_HEX = /^[0-9a-f]{64}$/;
const DEVICE_Z32 = /^[a-z0-9]{52}$/;
const SCOPE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ITEM_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const BATCH_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_CIPHERTEXT_CHARS = Math.ceil(((COMPANION_SYNC_LIMITS.maxFrameBytes + 16) * 4) / 3) + 4;

const CHAT_KINDS = new Set<string>(["chat.message", "chat.edit", "chat.delete", "chat.reaction", "chat.read", "chat.pin"]);
const GROUP_KINDS = new Set<string>([
  "group.message", "group.edit", "group.delete", "group.reaction", "group.read", "group.meta", "group.checkpoint",
]);
const CONTACT_KINDS = new Set<string>(["contact.upsert", "contact.remove", "contact.verify"]);
const SETTING_KINDS = new Set<string>(["setting.set", "setting.delete"]);

const WALLET_SCOPE_PREFIX = /^(?:wallet|wallets|payment|payments|cashu|lightning|breez|spark|ark|bark|fedimint|bdk|bitcoind|lnd|cln|nwc|usdt|mainnet)(?:$|:|\.)/i;
const WALLET_LONG_PREFIX = /^(?:wallet|payment|cashu|lightning|breez|fedimint|bitcoind|mainnet)/i;
const WALLET_SHORT_SETTING = /^(?:spark|ark|bark|bdk|lnd|cln|nwc|usdt)(?:$|[:._-])/i;
const SHORT_RAIL_TOKENS = new Set(["spark", "ark", "bark", "bdk", "lnd", "cln", "nwc", "usdt"]);
const WALLET_CONTEXT_TOKENS = new Set([
  "wallet", "wallets", "key", "keys", "seed", "seeds", "mnemonic", "mnemonics", "proof", "proofs",
  "vtxo", "vtxos", "leaf", "leaves", "note", "notes", "token", "tokens", "mint", "rune", "macaroon",
  "descriptor", "uri", "secret", "spend", "mainnet", "source", "sources", "node", "cert",
]);
const DISCRETE_SECRET_TOKENS = new Set(["seed", "seeds", "mnemonic", "mnemonics", "xprv", "zprv", "nsec", "wif", "ratchet"]);
const FORBIDDEN_WALLET_VALUE = /^(?:cashu[AB][A-Za-z0-9_-]{16,}|xprv[1-9A-HJ-NP-Za-km-z]{80,})$/;
const FORBIDDEN_SECRET_VALUE = /^nsec1[0-9a-z]{50,}$/;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function tokenizeKey(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[-_.:/\s]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

function classifyForbiddenKey(rawKey: string): CompanionErrorCode | null {
  const tokens = tokenizeKey(rawKey);
  const joined = tokens.join("");
  if (!joined) return null;

  if (
    joined === "confirmedreal" ||
    joined === "confirmreal" ||
    joined === "autoapprovemainnet" ||
    joined === "spendkey" ||
    joined.includes("spendauthorization") ||
    joined.includes("walletseed") ||
    joined.includes("walletmnemonic") ||
    joined.startsWith("arkvtxo") ||
    joined.startsWith("barkvtxo") ||
    joined.startsWith("fedimintnote") ||
    joined.startsWith("sparkleaf") ||
    joined.startsWith("cashuproof") ||
    joined.startsWith("ecashproof") ||
    joined.startsWith("cashutoken") ||
    tokens.includes("mainnet")
  ) {
    return "walletMainnetForbidden";
  }

  if (
    (tokens.includes("wallet") || tokens.includes("wallets") || tokens.includes("cashu") || tokens.includes("ecash") || tokens.includes("lightning")) &&
    tokens.some((t) => WALLET_CONTEXT_TOKENS.has(t))
  ) {
    return "walletMainnetForbidden";
  }

  if (SHORT_RAIL_TOKENS.has(tokens[0]) && tokens.slice(1).some((t) => WALLET_CONTEXT_TOKENS.has(t))) {
    return "walletMainnetForbidden";
  }

  if (/(?:walletkey|cashuproof|cashutoken|ecashproof)/.test(joined)) return "walletMainnetForbidden";
  if (/(?:privatekey|secretkey|mnemonic|xprv|zprv)/.test(joined)) return "secretMaterialForbidden";
  if (tokens.some((t) => (t.endsWith("seed") && t !== "reseed") || t.startsWith("nsec") || t.endsWith("nsec"))) {
    return "secretMaterialForbidden";
  }

  for (const t of tokens) {
    if (DISCRETE_SECRET_TOKENS.has(t)) return "secretMaterialForbidden";
  }

  if (
    joined === "devicesigningkey" ||
    joined === "devicesetsecret" ||
    joined === "lockverifier" ||
    joined === "passwordhash" ||
    joined === "storagecredential" ||
    joined === "storagecredentials" ||
    joined.startsWith("seedphrase") ||
    joined.startsWith("mnemonic") ||
    joined.startsWith("privatekey") ||
    joined.startsWith("secretkey") ||
    joined === "masterkey"
  ) {
    return "secretMaterialForbidden";
  }

  if (
    (tokens.includes("private") || tokens.includes("secret") || tokens.includes("master")) &&
    (tokens.includes("key") || tokens.includes("keys"))
  ) {
    return "secretMaterialForbidden";
  }

  if (tokens.includes("admin") && (tokens.includes("seed") || tokens.includes("secret"))) {
    return "secretMaterialForbidden";
  }

  return null;
}

function isForbiddenWalletSettingId(itemId: string): boolean {
  if (WALLET_LONG_PREFIX.test(itemId) || WALLET_SHORT_SETTING.test(itemId)) return true;
  const tokens = tokenizeKey(itemId);
  return SHORT_RAIL_TOKENS.has(tokens[0]) && tokens.slice(1).some((t) => WALLET_CONTEXT_TOKENS.has(t));
}

const DIR_INIT_TO_RESP = 1;
const DIR_RESP_TO_INIT = 2;

const ok = <T>(value: T): CompanionResult<T> => ({ ok: true, value });
const err = <T = never>(error: CompanionErrorCode, detail?: string): CompanionResult<T> =>
  detail ? { ok: false, error, detail } : { ok: false, error };

/** Generates a fresh X25519 keypair for ephemeral or static companion key agreement. */
export function generateCompanionX25519KeyPair(secret: Uint8Array = randomBytes(32)): CompanionX25519KeyPair {
  if (secret.length !== 32) throw new Error("An X25519 secret key is 32 bytes");
  const secretKey = Uint8Array.from(secret);
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

/** Converts an enrolled Ed25519 public key to its birational Montgomery X25519 public key. */
export function companionEd25519ToX25519Public(edPublicKey: Uint8Array): Uint8Array {
  if (edPublicKey.length !== 32) throw new Error("An Ed25519 public key is 32 bytes");
  return ed25519.utils.toMontgomery(edPublicKey);
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) acc |= bytes[i];
  return acc === 0;
}

function safeX25519(secret: Uint8Array, peerPublic: Uint8Array): Uint8Array | null {
  try {
    if (secret.length !== 32 || peerPublic.length !== 32) return null;
    const shared = x25519.getSharedSecret(secret, peerPublic);
    return shared.length === 32 && !isAllZero(shared) ? shared : null;
  } catch {
    return null;
  }
}

/** Validates a sync scope (`chat:<linkId>`, `group:<groupId>`, `contacts`, `settings`). */
export function isCompanionScope(value: unknown): value is CompanionScope {
  if (typeof value !== "string" || value.length > COMPANION_SYNC_LIMITS.maxScopeLength) return false;
  if (value === "contacts" || value === "settings") return true;
  if (value.startsWith("chat:")) return SCOPE_ID.test(value.slice(5));
  if (value.startsWith("group:")) return SCOPE_ID.test(value.slice(6));
  return false;
}

function classifyScopeError(value: unknown): CompanionErrorCode {
  if (typeof value === "string" && WALLET_SCOPE_PREFIX.test(value)) return "walletMainnetForbidden";
  return "invalidScope";
}

function isKindAllowedForScope(scope: CompanionScope, kind: unknown): kind is CompanionDeltaKind {
  if (typeof kind !== "string") return false;
  if (scope === "contacts") return CONTACT_KINDS.has(kind);
  if (scope === "settings") return SETTING_KINDS.has(kind);
  if (scope.startsWith("chat:")) return CHAT_KINDS.has(kind);
  return GROUP_KINDS.has(kind);
}

/** Enforces WISP 07 single-writer and Mainnet wallet safety rules for companion runtime actions. */
export function checkCompanionActionPolicy(action: CompanionActionCheckInput): CompanionResult<true> {
  if (action.kind === "wallet.key-sync") {
    return err("walletMainnetForbidden", "Wallet keys and proofs never sync over companion-sync/1");
  }
  if (action.kind === "wallet.spend") {
    if (action.network === "mainnet") {
      return err("walletMainnetForbidden", "A companion never authorizes or executes Mainnet spends");
    }
    if (!action.explicitOwnerConfirm) {
      return err("singleWriterProtected", "A companion cannot auto-authorize wallet spends without owner confirmation");
    }
    return ok(true);
  }
  if (action.kind === "group.admin-commit" || action.kind === "ratchet.send") {
    return action.holdsTurnLease
      ? ok(true)
      : err("singleWriterProtected", "Single-writer state requires holding the active turn lease");
  }
  return ok(true);
}

function inspectJsonPayload(value: unknown, depth: number, keyState: { count: number }): CompanionErrorCode | null {
  if (depth > COMPANION_SYNC_LIMITS.maxPayloadDepth) return "invalidPayload";
  if (value === null || typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : "invalidPayload";
  if (typeof value === "string") {
    if (FORBIDDEN_WALLET_VALUE.test(value)) return "walletMainnetForbidden";
    if (FORBIDDEN_SECRET_VALUE.test(value)) return "secretMaterialForbidden";
    return null;
  }
  if (Array.isArray(value)) {
    if (value.length > COMPANION_SYNC_LIMITS.maxPayloadKeys) return "invalidPayload";
    for (const item of value) {
      const problem = inspectJsonPayload(item, depth + 1, keyState);
      if (problem) return problem;
    }
    return null;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const ownKeys = Object.getOwnPropertyNames(record);
    for (const key of ownKeys) {
      if (PROTO_KEYS.has(key)) return "invalidPayload";
      const keyProblem = classifyForbiddenKey(key);
      if (keyProblem) return keyProblem;
      const cleanKey = key.replace(/[-_.:]/g, "").toLowerCase();
      if (cleanKey === "network" && typeof record[key] === "string" && record[key].toLowerCase() === "mainnet") {
        return "walletMainnetForbidden";
      }
      keyState.count++;
      if (keyState.count > COMPANION_SYNC_LIMITS.maxPayloadKeys) return "invalidPayload";
      const val = record[key];
      if (val === undefined) return "invalidPayload";
      const problem = inspectJsonPayload(val, depth + 1, keyState);
      if (problem) return problem;
    }
    return null;
  }
  return "invalidPayload";
}

function computeDeltaDigest(entry: Omit<CompanionDeltaRecord, "seq" | "digest">): string {
  return toBase64Url(
    sha256(
      canonicalJsonBytes({
        authorDevice: entry.authorDevice,
        deleted: Boolean(entry.deleted),
        itemId: entry.itemId,
        kind: entry.kind,
        payload: entry.payload,
        revision: entry.revision,
        scope: entry.scope,
        timestamp: entry.timestamp,
      }),
    ),
  );
}

function validateDeltaFields(
  scope: unknown,
  itemId: unknown,
  revision: unknown,
  kind: unknown,
  timestamp: unknown,
  authorDevice: unknown,
  deleted: unknown,
  payload: unknown,
): CompanionResult<Omit<CompanionDeltaRecord, "seq">> {
  if (!isCompanionScope(scope)) return err(classifyScopeError(scope));
  if (typeof kind === "string" && (WALLET_SCOPE_PREFIX.test(kind) || WALLET_LONG_PREFIX.test(kind))) {
    return err("walletMainnetForbidden");
  }
  if (typeof kind === "string" && classifyForbiddenKey(kind) === "secretMaterialForbidden") {
    return err("secretMaterialForbidden");
  }
  if (!isKindAllowedForScope(scope, kind)) return err("invalidPayload", "Delta kind is not valid for scope");
  if (typeof itemId !== "string" || !ITEM_ID.test(itemId)) return err("invalidPayload", "Invalid itemId");
  if (scope === "settings") {
    if (isForbiddenWalletSettingId(itemId)) return err("walletMainnetForbidden");
    const settingKeyProblem = classifyForbiddenKey(itemId);
    if (settingKeyProblem) return err(settingKeyProblem);
  }
  if (!Number.isSafeInteger(revision) || (revision as number) < 1) return err("invalidPayload", "Revision must be >= 1");
  if (!Number.isSafeInteger(timestamp) || (timestamp as number) < 0) return err("invalidPayload", "Invalid timestamp");
  if (typeof authorDevice !== "string" || !DEVICE_Z32.test(authorDevice)) return err("invalidPayload", "Invalid authorDevice");
  if (deleted !== undefined && typeof deleted !== "boolean") return err("invalidPayload", "Invalid deleted flag");
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return err("invalidPayload", "Payload must be an object");

  const payloadProblem = inspectJsonPayload(payload, 0, { count: 0 });
  if (payloadProblem) return err(payloadProblem);

  let payloadBytes: Uint8Array;
  try {
    payloadBytes = canonicalJsonBytes(payload);
  } catch {
    return err("invalidPayload", "Payload is not canonicalizable JSON");
  }
  if (payloadBytes.length > COMPANION_SYNC_LIMITS.maxItemBytes) {
    return err("frameTooLarge", "Delta item exceeds maxItemBytes");
  }

  const normalizedPayload = JSON.parse(utf8Decode(payloadBytes)) as { [key: string]: JsonValue };
  const base: Omit<CompanionDeltaRecord, "seq" | "digest"> = {
    scope,
    itemId,
    revision: revision as number,
    kind,
    timestamp: timestamp as number,
    authorDevice,
    ...(deleted ? { deleted: true } : {}),
    payload: normalizedPayload,
  };
  return ok({ ...base, digest: computeDeltaDigest(base) });
}

function validateCursorsMap(cursors: unknown, maxEntries: number): CompanionResult<Record<string, number>> {
  if (!cursors || typeof cursors !== "object" || Array.isArray(cursors)) return err("invalidPayload", "Invalid cursors map");
  const keys = Object.getOwnPropertyNames(cursors);
  if (keys.length > maxEntries) return err("invalidPayload", "Too many cursor entries");
  const out: Record<string, number> = {};
  for (const key of keys) {
    if (PROTO_KEYS.has(key)) return err("invalidPayload");
    if (!isCompanionScope(key)) return err(classifyScopeError(key));
    const seq = (cursors as Record<string, unknown>)[key];
    if (!Number.isSafeInteger(seq) || (seq as number) < 0) return err("invalidPayload", "Cursor sequence must be >= 0");
    out[key] = seq as number;
  }
  return ok(out);
}

/** Validates an inner `companion-sync/1` protocol message (`sync.hello`, `sync.delta`, `sync.ack`). */
export function validateCompanionSyncMessage(raw: unknown): CompanionResult<CompanionSyncMessage> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return err("invalidPayload");
  const msg = raw as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(msg)) {
    if (PROTO_KEYS.has(key)) return err("invalidPayload");
  }

  if (msg.type === "sync.hello") {
    if (msg.version !== COMPANION_SYNC_VERSION) return err("unsupportedVersion");
    if (typeof msg.deviceId !== "string" || !DEVICE_Z32.test(msg.deviceId)) return err("invalidPayload");
    if (msg.role !== "client" && msg.role !== "companion") return err("invalidPayload");
    const cursors = validateCursorsMap(msg.cursors, COMPANION_SYNC_LIMITS.maxScopesPerHello);
    if (!cursors.ok) return cursors;
    let scopes: CompanionScope[] | undefined;
    if (msg.scopes !== undefined) {
      if (!Array.isArray(msg.scopes) || msg.scopes.length > COMPANION_SYNC_LIMITS.maxScopesPerHello) return err("invalidPayload");
      scopes = [];
      for (const s of msg.scopes) {
        if (!isCompanionScope(s)) return err(classifyScopeError(s));
        scopes.push(s);
      }
    }
    if (msg.appendCursors !== undefined && typeof msg.appendCursors !== "boolean") {
      return err("invalidPayload", "Invalid appendCursors");
    }
    if (msg.moreCursors !== undefined && typeof msg.moreCursors !== "boolean") {
      return err("invalidPayload", "Invalid moreCursors");
    }
    if (msg.maxBatchBytes !== undefined && (!Number.isSafeInteger(msg.maxBatchBytes) || (msg.maxBatchBytes as number) < COMPANION_SYNC_LIMITS.minBatchBytes)) {
      return err("invalidPayload", "Invalid maxBatchBytes");
    }
    if (msg.maxBatchItems !== undefined && (!Number.isSafeInteger(msg.maxBatchItems) || (msg.maxBatchItems as number) < 1)) {
      return err("invalidPayload", "Invalid maxBatchItems");
    }
    return ok({
      type: "sync.hello",
      version: COMPANION_SYNC_VERSION,
      deviceId: msg.deviceId,
      role: msg.role,
      cursors: cursors.value,
      ...(scopes ? { scopes } : {}),
      ...(msg.appendCursors ? { appendCursors: true } : {}),
      ...(msg.moreCursors ? { moreCursors: true } : {}),
      ...(msg.maxBatchBytes !== undefined ? { maxBatchBytes: Math.min(msg.maxBatchBytes as number, COMPANION_SYNC_LIMITS.maxBatchBytes) } : {}),
      ...(msg.maxBatchItems !== undefined ? { maxBatchItems: Math.min(msg.maxBatchItems as number, COMPANION_SYNC_LIMITS.maxBatchItems) } : {}),
    });
  }

  if (msg.type === "sync.delta") {
    if (typeof msg.batchId !== "string" || !BATCH_ID.test(msg.batchId)) return err("invalidPayload", "Invalid batchId");
    if (typeof msg.hasMore !== "boolean") return err("invalidPayload", "Invalid hasMore");
    if (!Array.isArray(msg.items) || msg.items.length > COMPANION_SYNC_LIMITS.maxBatchItems) {
      return err(Array.isArray(msg.items) ? "frameTooLarge" : "invalidPayload");
    }
    const cursors = validateCursorsMap(msg.cursors, COMPANION_SYNC_LIMITS.maxCursorsPerBatch);
    if (!cursors.ok) return cursors;
    let compactedFrom: Record<string, number> | undefined;
    if (msg.compactedFrom !== undefined) {
      const cf = validateCursorsMap(msg.compactedFrom, COMPANION_SYNC_LIMITS.maxCursorsPerBatch);
      if (!cf.ok) return cf;
      compactedFrom = cf.value;
    }
    const items: CompanionDeltaRecord[] = [];
    const lastSeqByScope = new Map<string, number>();
    for (const rawItem of msg.items) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return err("invalidPayload");
      const r = rawItem as Record<string, unknown>;
      if (!Number.isSafeInteger(r.seq) || (r.seq as number) < 1) return err("invalidPayload", "Item seq must be >= 1");
      if (typeof r.digest !== "string" || !KEY_B64.test(r.digest)) return err("invalidPayload", "Invalid item digest");
      const checked = validateDeltaFields(r.scope, r.itemId, r.revision, r.kind, r.timestamp, r.authorDevice, r.deleted, r.payload);
      if (!checked.ok) return checked;
      if (checked.value.digest !== r.digest) return err("invalidPayload", "Item digest mismatch");
      const prevSeq = lastSeqByScope.get(checked.value.scope) ?? 0;
      if ((r.seq as number) <= prevSeq) return err("invalidPayload", "Items within a scope must have strictly increasing seq");
      lastSeqByScope.set(checked.value.scope, r.seq as number);
      if ((cursors.value[checked.value.scope] ?? 0) < (r.seq as number)) {
        return err("invalidPayload", "Batch cursor behind item seq");
      }
      items.push({ ...checked.value, seq: r.seq as number });
    }
    return ok({
      type: "sync.delta",
      batchId: msg.batchId,
      items,
      cursors: cursors.value,
      ...(compactedFrom ? { compactedFrom } : {}),
      hasMore: msg.hasMore,
    });
  }

  if (msg.type === "sync.ack") {
    if (typeof msg.batchId !== "string" || !BATCH_ID.test(msg.batchId)) return err("invalidPayload", "Invalid batchId");
    const cursors = validateCursorsMap(msg.cursors, COMPANION_SYNC_LIMITS.maxCursorsPerBatch);
    if (!cursors.ok) return cursors;
    return ok({ type: "sync.ack", batchId: msg.batchId, cursors: cursors.value });
  }

  return err("invalidPayload", "Unknown sync message type");
}

/**
 * Tracks the profile's enrolled device set under the current device-set secret `D` (WISP 06) and enforces instant
 * revocation (`deviceRevoked`) on both device removal (`revokeDevice`) and set rotation (`rotateDeviceSet`).
 */
export class CompanionRoster {
  private secret: Uint8Array;
  private readonly devices = new Map<string, CompanionDeviceEntry>();
  private readonly revoked = new Set<string>();

  constructor(deviceSetSecret: Uint8Array, entries: readonly CompanionDeviceEntry[]) {
    if (deviceSetSecret.length !== 32) throw new Error("The device-set secret is 32 bytes");
    if (entries.length > COMPANION_SYNC_LIMITS.maxDevices) throw new Error("Device set exceeds maxDevices");
    this.secret = Uint8Array.from(deviceSetSecret);
    for (const entry of entries) this.setEntry(entry);
  }

  get deviceSetSecret(): Uint8Array {
    return this.secret.slice();
  }

  private setEntry(entry: CompanionDeviceEntry): void {
    if (entry.key.length !== 32) throw new Error("A device signing key is 32 bytes");
    if (entry.x25519PublicKey && entry.x25519PublicKey.length !== 32) throw new Error("An X25519 public key is 32 bytes");
    const id = deviceKeyZ32(entry.key);
    this.revoked.delete(id);
    this.devices.set(id, {
      key: entry.key.slice(),
      role: entry.role,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.x25519PublicKey ? { x25519PublicKey: entry.x25519PublicKey.slice() } : {}),
    });
  }

  /** Lists currently active enrolled devices. */
  listDevices(): CompanionDeviceEntry[] {
    return [...this.devices.values()].map((d) => ({
      key: d.key.slice(),
      role: d.role,
      ...(d.name ? { name: d.name } : {}),
      ...(d.x25519PublicKey ? { x25519PublicKey: d.x25519PublicKey.slice() } : {}),
    }));
  }

  /** Immediately revokes an enrolled device so it can neither authenticate, pull deltas, nor inject frames. */
  revokeDevice(key: Uint8Array | string): void {
    const id = typeof key === "string" ? key : deviceKeyZ32(key);
    this.devices.delete(id);
    this.revoked.add(id);
  }

  /** Rotates `D` to `newSecret` and updates the active device set (WISP 06 `set-update`), revoking omitted slots. */
  rotateDeviceSet(newSecret: Uint8Array, nextEntries: readonly CompanionDeviceEntry[]): void {
    if (newSecret.length !== 32) throw new Error("The device-set secret is 32 bytes");
    if (nextEntries.length > COMPANION_SYNC_LIMITS.maxDevices) throw new Error("Device set exceeds maxDevices");
    const nextIds = new Set(nextEntries.map((e) => deviceKeyZ32(e.key)));
    for (const oldId of this.devices.keys()) {
      if (!nextIds.has(oldId)) this.revoked.add(oldId);
    }
    this.secret.fill(0);
    this.secret = Uint8Array.from(newSecret);
    this.devices.clear();
    for (const entry of nextEntries) this.setEntry(entry);
  }

  /** Checks whether `key` is an active enrolled device under the current set. */
  checkDevice(key: Uint8Array | string): CompanionResult<CompanionDeviceEntry> {
    const id = typeof key === "string" ? key : key.length === 32 ? deviceKeyZ32(key) : "";
    if (!id || !DEVICE_Z32.test(id)) return err("untrustedDevice");
    if (this.revoked.has(id)) return err("deviceRevoked");
    const found = this.devices.get(id);
    if (!found) return err("untrustedDevice");
    return ok(found);
  }
}

function authInitBytes(
  transcriptHash: string,
  sid: string,
  fromB64: string,
  toB64: string,
  role: CompanionRole,
  ephB64: string,
  sxB64: string | null,
): Uint8Array {
  return canonicalJsonBytes(["ghostly-companion-auth-init/1", transcriptHash, sid, fromB64, toB64, role, ephB64, sxB64]);
}

function authRespBytes(
  transcriptHash: string,
  sid: string,
  initPubB64: string,
  respPubB64: string,
  role: CompanionRole,
  initEphB64: string,
  respEphB64: string,
  sxB64: string | null,
  kcB64: string,
): Uint8Array {
  return canonicalJsonBytes([
    "ghostly-companion-auth-resp/1",
    transcriptHash,
    sid,
    initPubB64,
    respPubB64,
    role,
    initEphB64,
    respEphB64,
    sxB64,
    kcB64,
  ]);
}

interface DerivedSessionKeys {
  initToRespKey: Uint8Array;
  respToInitKey: Uint8Array;
  initNoncePrefix: Uint8Array;
  respNoncePrefix: Uint8Array;
}

function deriveSessionKeys(
  ephShared: Uint8Array,
  staticShared: Uint8Array | null,
  linkSecret: Uint8Array,
  transcriptHash: string,
  sid: string,
  initPubB64: string,
  respPubB64: string,
  initEphB64: string,
  respEphB64: string,
): DerivedSessionKeys {
  const ikm = staticShared ? concatBytes(ephShared, staticShared, linkSecret) : concatBytes(ephShared, linkSecret);
  const salt = hexToBytes(transcriptHash);
  const info = canonicalJsonBytes(["ghostly-companion-keys/1", sid, initPubB64, respPubB64, initEphB64, respEphB64]);
  const out = hkdf(sha256, ikm, salt, info, 94);
  ikm.fill(0);
  return {
    initToRespKey: out.slice(0, 32),
    respToInitKey: out.slice(32, 64),
    initNoncePrefix: out.slice(64, 79),
    respNoncePrefix: out.slice(79, 94),
  };
}

function frameNonce(prefix15: Uint8Array, direction: number, seq: number): Uint8Array {
  const nonce = new Uint8Array(24);
  nonce.set(prefix15, 0);
  nonce[15] = direction;
  const view = new DataView(nonce.buffer);
  const hi = Math.floor(seq / 0x1_0000_0000);
  const lo = seq >>> 0;
  view.setUint32(16, hi, false);
  view.setUint32(20, lo, false);
  return nonce;
}

function frameAad(sid: string, direction: number, seq: number): Uint8Array {
  return canonicalJsonBytes(["ghostly-companion-aead/1", sid, direction, seq]);
}

export interface CompanionInitiateOptions {
  signer: Signer;
  role: CompanionRole;
  peerKey: Uint8Array;
  transcriptHash: string;
  roster: CompanionRoster;
  staticX25519?: CompanionX25519KeyPair;
  sessionId?: Uint8Array;
  ephemeralSecret?: Uint8Array;
}

export interface CompanionRespondOptions {
  signer: Signer;
  role: CompanionRole;
  transcriptHash: string;
  roster: CompanionRoster;
  staticX25519?: CompanionX25519KeyPair;
  ephemeralSecret?: Uint8Array;
}

export interface CompanionPendingInitiator {
  readonly sid: string;
  complete(respFrame: unknown): CompanionResult<CompanionChannel>;
}

/**
 * Forward-secret, mutually authenticated AEAD transport channel between two enrolled devices of the same profile.
 * Enforces monotonic 64-bit frame counters, anti-replay, anti-reorder, and live revocation checks on every frame.
 */
export class CompanionChannel {
  readonly sid: string;
  readonly ownDeviceId: string;
  readonly peerDeviceId: string;
  readonly ownRole: CompanionRole;
  readonly peerRole: CompanionRole;

  private readonly roster: CompanionRoster;
  private readonly sendKey: Uint8Array;
  private readonly recvKey: Uint8Array;
  private readonly sendNoncePrefix: Uint8Array;
  private readonly recvNoncePrefix: Uint8Array;
  private readonly sendDirection: number;
  private readonly recvDirection: number;
  private readonly boundSetSecretDigest: Uint8Array;
  private sendSeq = 0;
  private recvSeq = 0;
  private closed = false;

  private constructor(params: {
    sid: string;
    ownDeviceId: string;
    peerDeviceId: string;
    ownRole: CompanionRole;
    peerRole: CompanionRole;
    roster: CompanionRoster;
    sendKey: Uint8Array;
    recvKey: Uint8Array;
    sendNoncePrefix: Uint8Array;
    recvNoncePrefix: Uint8Array;
    sendDirection: number;
    recvDirection: number;
    boundSetSecretDigest: Uint8Array;
  }) {
    this.sid = params.sid;
    this.ownDeviceId = params.ownDeviceId;
    this.peerDeviceId = params.peerDeviceId;
    this.ownRole = params.ownRole;
    this.peerRole = params.peerRole;
    this.roster = params.roster;
    this.sendKey = params.sendKey;
    this.recvKey = params.recvKey;
    this.sendNoncePrefix = params.sendNoncePrefix;
    this.recvNoncePrefix = params.recvNoncePrefix;
    this.sendDirection = params.sendDirection;
    this.recvDirection = params.recvDirection;
    this.boundSetSecretDigest = params.boundSetSecretDigest;
  }

  /** Starts a mutually authenticated handshake pinned to `peerKey` and `roster`. */
  static async initiate(
    options: CompanionInitiateOptions,
  ): Promise<CompanionResult<{ initFrame: CompanionAuthInitFrame; pending: CompanionPendingInitiator }>> {
    if (!TRANSCRIPT_HEX.test(options.transcriptHash)) return err("authFailed", "Invalid transcriptHash");
    const selfCheck = options.roster.checkDevice(options.signer.publicKey);
    if (!selfCheck.ok) return selfCheck;
    const peerCheck = options.roster.checkDevice(options.peerKey);
    if (!peerCheck.ok) return peerCheck;
    if (bytesEqual(options.signer.publicKey, options.peerKey)) return err("authFailed", "Cannot open channel to self");
    if (selfCheck.value.x25519PublicKey) {
      if (!options.staticX25519 || !bytesEqual(options.staticX25519.publicKey, selfCheck.value.x25519PublicKey)) {
        return err("authFailed", "Static X25519 key does not match enrolled roster");
      }
    }

    const sidBytes = options.sessionId ?? randomBytes(16);
    if (sidBytes.length !== 16) return err("invalidPayload", "Session id must be 16 bytes");
    const sid = toBase64Url(sidBytes);
    const eph = generateCompanionX25519KeyPair(options.ephemeralSecret);
    const ownPubB64 = toBase64Url(options.signer.publicKey);
    const peerPubB64 = toBase64Url(options.peerKey);
    const ephB64 = toBase64Url(eph.publicKey);
    const sxB64 = options.staticX25519 ? toBase64Url(options.staticX25519.publicKey) : null;

    const sig = await options.signer.sign(
      authInitBytes(options.transcriptHash, sid, ownPubB64, peerPubB64, options.role, ephB64, sxB64),
    );
    const initFrame: CompanionAuthInitFrame = {
      t: COMPANION_AUTH_INIT,
      v: COMPANION_SYNC_VERSION,
      sid,
      from: ownPubB64,
      to: peerPubB64,
      role: options.role,
      eph: ephB64,
      ...(sxB64 ? { sx: sxB64 } : {}),
      sig: toBase64Url(sig),
    };

    let completed = false;
    const pending: CompanionPendingInitiator = {
      sid,
      complete: (rawResp: unknown): CompanionResult<CompanionChannel> => {
        if (completed) return err("sessionMismatch", "Handshake already completed");
        if (!rawResp || typeof rawResp !== "object" || Array.isArray(rawResp)) return err("invalidPayload");
        if (utf8Encode(JSON.stringify(rawResp)).length > COMPANION_SYNC_LIMITS.maxHandshakeBytes) return err("frameTooLarge");
        const resp = rawResp as Record<string, unknown>;
        if (resp.t !== COMPANION_AUTH_RESP) return err("sessionMismatch");
        if (resp.v !== COMPANION_SYNC_VERSION) return err("unsupportedVersion");
        if (resp.sid !== sid) return err("sessionMismatch");
        if (resp.from !== peerPubB64 || resp.to !== ownPubB64) return err("authFailed", "Peer identity mismatch");
        if (resp.role !== "client" && resp.role !== "companion") return err("invalidPayload");
        if (typeof resp.eph !== "string" || !KEY_B64.test(resp.eph)) return err("authFailed");
        if (typeof resp.kc !== "string" || !KEY_B64.test(resp.kc)) return err("authFailed");
        if (typeof resp.sig !== "string" || !SIG_B64.test(resp.sig)) return err("authFailed");
        if (resp.sx !== undefined && (typeof resp.sx !== "string" || !KEY_B64.test(resp.sx))) return err("authFailed");

        const liveSelf = options.roster.checkDevice(options.signer.publicKey);
        if (!liveSelf.ok) return liveSelf;
        const livePeer = options.roster.checkDevice(options.peerKey);
        if (!livePeer.ok) return livePeer;

        const respSx = typeof resp.sx === "string" ? resp.sx : null;
        if (livePeer.value.x25519PublicKey) {
          if (!respSx || !bytesEqual(fromBase64Url(respSx), livePeer.value.x25519PublicKey)) {
            return err("authFailed", "Responder static X25519 key mismatch");
          }
        }

        const signed = authRespBytes(
          options.transcriptHash,
          sid,
          ownPubB64,
          peerPubB64,
          resp.role,
          ephB64,
          resp.eph,
          respSx,
          resp.kc,
        );
        if (!verify(fromBase64Url(resp.sig), signed, options.peerKey)) {
          return err("authFailed", "Responder Ed25519 signature verification failed");
        }

        const ephShared = safeX25519(eph.secretKey, fromBase64Url(resp.eph));
        if (!ephShared) return err("authFailed", "Invalid responder ephemeral X25519 key");

        let staticShared: Uint8Array | null = null;
        if (options.staticX25519 && respSx) {
          staticShared = safeX25519(options.staticX25519.secretKey, fromBase64Url(respSx));
          if (!staticShared) {
            ephShared.fill(0);
            return err("authFailed", "Invalid responder static X25519 key");
          }
        } else if (Boolean(options.staticX25519) !== Boolean(respSx)) {
          ephShared.fill(0);
          return err("authFailed", "Static X25519 negotiation mismatch");
        }

        const setSecret = options.roster.deviceSetSecret;
        const linkSecret = deviceLinkSecret(setSecret, options.signer.publicKey, options.peerKey);
        const derived = deriveSessionKeys(
          ephShared,
          staticShared,
          linkSecret,
          options.transcriptHash,
          sid,
          ownPubB64,
          peerPubB64,
          ephB64,
          resp.eph,
        );
        ephShared.fill(0);
        staticShared?.fill(0);
        linkSecret.fill(0);

        const expectedKc = hmac(sha256, derived.respToInitKey, utf8Encode(`ghostly-companion-kc-resp/1:${sid}`));
        if (!bytesEqual(expectedKc, fromBase64Url(resp.kc))) {
          setSecret.fill(0);
          derived.initToRespKey.fill(0);
          derived.respToInitKey.fill(0);
          return err("authFailed", "Responder key confirmation failed");
        }

        completed = true;
        eph.secretKey.fill(0);
        const boundSetSecretDigest = sha256(setSecret);
        setSecret.fill(0);

        return ok(
          new CompanionChannel({
            sid,
            ownDeviceId: deviceKeyZ32(options.signer.publicKey),
            peerDeviceId: deviceKeyZ32(options.peerKey),
            ownRole: options.role,
            peerRole: resp.role,
            roster: options.roster,
            sendKey: derived.initToRespKey,
            recvKey: derived.respToInitKey,
            sendNoncePrefix: derived.initNoncePrefix,
            recvNoncePrefix: derived.respNoncePrefix,
            sendDirection: DIR_INIT_TO_RESP,
            recvDirection: DIR_RESP_TO_INIT,
            boundSetSecretDigest,
          }),
        );
      },
    };

    return ok({ initFrame, pending });
  }

  /** Verifies an incoming `companion-auth-init` against `roster` and derives the responder's forward-secret channel. */
  static async respond(
    rawInit: unknown,
    options: CompanionRespondOptions,
  ): Promise<CompanionResult<{ respFrame: CompanionAuthRespFrame; channel: CompanionChannel }>> {
    if (!TRANSCRIPT_HEX.test(options.transcriptHash)) return err("authFailed", "Invalid transcriptHash");
    if (!rawInit || typeof rawInit !== "object" || Array.isArray(rawInit)) return err("invalidPayload");
    if (utf8Encode(JSON.stringify(rawInit)).length > COMPANION_SYNC_LIMITS.maxHandshakeBytes) return err("frameTooLarge");
    const init = rawInit as Record<string, unknown>;
    if (init.t !== COMPANION_AUTH_INIT) return err("sessionMismatch");
    if (init.v !== COMPANION_SYNC_VERSION) return err("unsupportedVersion");
    if (typeof init.sid !== "string" || !SID_B64.test(init.sid)) return err("invalidPayload");
    if (typeof init.from !== "string" || !KEY_B64.test(init.from)) return err("authFailed");
    if (typeof init.to !== "string" || !KEY_B64.test(init.to)) return err("authFailed");
    if (init.role !== "client" && init.role !== "companion") return err("invalidPayload");
    if (typeof init.eph !== "string" || !KEY_B64.test(init.eph)) return err("authFailed");
    if (typeof init.sig !== "string" || !SIG_B64.test(init.sig)) return err("authFailed");
    if (init.sx !== undefined && (typeof init.sx !== "string" || !KEY_B64.test(init.sx))) return err("authFailed");

    const selfCheck = options.roster.checkDevice(options.signer.publicKey);
    if (!selfCheck.ok) return selfCheck;
    const fromPub = fromBase64Url(init.from);
    const peerCheck = options.roster.checkDevice(fromPub);
    if (!peerCheck.ok) return peerCheck;

    const ownPubB64 = toBase64Url(options.signer.publicKey);
    if (init.to !== ownPubB64 || bytesEqual(fromPub, options.signer.publicKey)) {
      return err("authFailed", "Handshake target mismatch");
    }

    const initSx = typeof init.sx === "string" ? init.sx : null;
    if (peerCheck.value.x25519PublicKey) {
      if (!initSx || !bytesEqual(fromBase64Url(initSx), peerCheck.value.x25519PublicKey)) {
        return err("authFailed", "Initiator static X25519 key mismatch");
      }
    }
    if (selfCheck.value.x25519PublicKey) {
      if (!options.staticX25519 || !bytesEqual(options.staticX25519.publicKey, selfCheck.value.x25519PublicKey)) {
        return err("authFailed", "Responder static X25519 key mismatch");
      }
    }

    const signedInit = authInitBytes(options.transcriptHash, init.sid, init.from, init.to, init.role, init.eph, initSx);
    if (!verify(fromBase64Url(init.sig), signedInit, fromPub)) {
      return err("authFailed", "Initiator Ed25519 signature verification failed");
    }

    const eph = generateCompanionX25519KeyPair(options.ephemeralSecret);
    const ephShared = safeX25519(eph.secretKey, fromBase64Url(init.eph));
    if (!ephShared) {
      eph.secretKey.fill(0);
      return err("authFailed", "Invalid initiator ephemeral X25519 key");
    }

    let staticShared: Uint8Array | null = null;
    const respSxB64 = options.staticX25519 ? toBase64Url(options.staticX25519.publicKey) : null;
    if (options.staticX25519 && initSx) {
      staticShared = safeX25519(options.staticX25519.secretKey, fromBase64Url(initSx));
      if (!staticShared) {
        eph.secretKey.fill(0);
        ephShared.fill(0);
        return err("authFailed", "Invalid initiator static X25519 key");
      }
    } else if (Boolean(options.staticX25519) !== Boolean(initSx)) {
      eph.secretKey.fill(0);
      ephShared.fill(0);
      return err("authFailed", "Static X25519 negotiation mismatch");
    }

    const respEphB64 = toBase64Url(eph.publicKey);
    const setSecret = options.roster.deviceSetSecret;
    const linkSecret = deviceLinkSecret(setSecret, fromPub, options.signer.publicKey);
    const derived = deriveSessionKeys(
      ephShared,
      staticShared,
      linkSecret,
      options.transcriptHash,
      init.sid,
      init.from,
      ownPubB64,
      init.eph,
      respEphB64,
    );
    eph.secretKey.fill(0);
    ephShared.fill(0);
    staticShared?.fill(0);
    linkSecret.fill(0);

    const kc = hmac(sha256, derived.respToInitKey, utf8Encode(`ghostly-companion-kc-resp/1:${init.sid}`));
    const kcB64 = toBase64Url(kc);
    const sig = await options.signer.sign(
      authRespBytes(options.transcriptHash, init.sid, init.from, ownPubB64, options.role, init.eph, respEphB64, respSxB64, kcB64),
    );

    const boundSetSecretDigest = sha256(setSecret);
    setSecret.fill(0);

    const respFrame: CompanionAuthRespFrame = {
      t: COMPANION_AUTH_RESP,
      v: COMPANION_SYNC_VERSION,
      sid: init.sid,
      from: ownPubB64,
      to: init.from,
      role: options.role,
      eph: respEphB64,
      ...(respSxB64 ? { sx: respSxB64 } : {}),
      kc: kcB64,
      sig: toBase64Url(sig),
    };

    const channel = new CompanionChannel({
      sid: init.sid,
      ownDeviceId: deviceKeyZ32(options.signer.publicKey),
      peerDeviceId: deviceKeyZ32(fromPub),
      ownRole: options.role,
      peerRole: init.role,
      roster: options.roster,
      sendKey: derived.respToInitKey,
      recvKey: derived.initToRespKey,
      sendNoncePrefix: derived.respNoncePrefix,
      recvNoncePrefix: derived.initNoncePrefix,
      sendDirection: DIR_RESP_TO_INIT,
      recvDirection: DIR_INIT_TO_RESP,
      boundSetSecretDigest,
    });

    return ok({ respFrame, channel });
  }

  private checkActiveSession(): CompanionResult<true> {
    const peer = this.roster.checkDevice(this.peerDeviceId);
    if (!peer.ok) {
      this.close();
      return peer;
    }
    const self = this.roster.checkDevice(this.ownDeviceId);
    if (!self.ok) {
      this.close();
      return self;
    }
    const currentSecret = this.roster.deviceSetSecret;
    const sameSecret = bytesEqual(sha256(currentSecret), this.boundSetSecretDigest);
    currentSecret.fill(0);
    if (!sameSecret) {
      this.close();
      return err("sessionMismatch", "Device-set secret rotated; re-authentication required");
    }
    if (this.closed) return err("sessionMismatch", "Channel is closed");
    return ok(true);
  }

  /** Seals a validated inner sync message into an XChaCha20-Poly1305 frame with monotonic sequence number. */
  seal(message: CompanionSyncMessage): CompanionResult<CompanionEncryptedFrame> {
    const active = this.checkActiveSession();
    if (!active.ok) return active;
    const valid = validateCompanionSyncMessage(message);
    if (!valid.ok) return valid;

    const plaintext = canonicalJsonBytes(valid.value);
    if (plaintext.length > COMPANION_SYNC_LIMITS.maxFrameBytes) {
      return err("frameTooLarge", "Serialized sync message exceeds maxFrameBytes");
    }

    const seq = this.sendSeq;
    if (!Number.isSafeInteger(seq + 1)) return err("sessionMismatch", "Frame sequence exhausted");
    const nonce = frameNonce(this.sendNoncePrefix, this.sendDirection, seq);
    const aad = frameAad(this.sid, this.sendDirection, seq);
    const ct = xchacha20poly1305(this.sendKey, nonce, aad).encrypt(plaintext);
    this.sendSeq = seq + 1;

    return ok({
      t: COMPANION_FRAME,
      sid: this.sid,
      seq,
      ct: toBase64Url(ct),
    });
  }

  /** Opens and authenticates an encrypted frame, rejecting replays, reordered frames, tampering, and revoked peers. */
  open(rawFrame: unknown): CompanionResult<CompanionSyncMessage> {
    const active = this.checkActiveSession();
    if (!active.ok) return active;
    if (!rawFrame || typeof rawFrame !== "object" || Array.isArray(rawFrame)) return err("invalidPayload");
    const frame = rawFrame as Record<string, unknown>;
    if (frame.t !== COMPANION_FRAME) return err("sessionMismatch");
    if (frame.sid !== this.sid) return err("sessionMismatch");
    if (!Number.isSafeInteger(frame.seq) || (frame.seq as number) < 0) return err("invalidPayload", "Invalid frame seq");
    if (typeof frame.ct !== "string" || !B64_URL.test(frame.ct) || frame.ct.length > MAX_CIPHERTEXT_CHARS) {
      return err(typeof frame.ct === "string" && frame.ct.length > MAX_CIPHERTEXT_CHARS ? "frameTooLarge" : "invalidPayload");
    }

    const seq = frame.seq as number;
    if (seq < this.recvSeq) return err("frameReplay");
    if (seq > this.recvSeq) return err("frameOutOfOrder");

    let ciphertext: Uint8Array;
    try {
      ciphertext = fromBase64Url(frame.ct);
    } catch {
      return err("invalidPayload");
    }
    if (ciphertext.length < 16 || ciphertext.length > COMPANION_SYNC_LIMITS.maxFrameBytes + 16) {
      return err(ciphertext.length < 16 ? "aeadFailed" : "frameTooLarge");
    }

    const nonce = frameNonce(this.recvNoncePrefix, this.recvDirection, seq);
    const aad = frameAad(this.sid, this.recvDirection, seq);
    let plaintext: Uint8Array;
    try {
      plaintext = xchacha20poly1305(this.recvKey, nonce, aad).decrypt(ciphertext);
    } catch {
      return err("aeadFailed");
    }

    this.recvSeq = seq + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(utf8Decode(plaintext));
    } catch {
      return err("invalidPayload");
    }
    return validateCompanionSyncMessage(parsed);
  }

  /** Zeroes all session key material and closes the channel. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sendKey.fill(0);
    this.recvKey.fill(0);
    this.sendNoncePrefix.fill(0);
    this.recvNoncePrefix.fill(0);
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

function compareWinner(a: Omit<CompanionDeltaRecord, "seq">, b: Omit<CompanionDeltaRecord, "seq">): number {
  if (a.revision !== b.revision) return a.revision - b.revision;
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  if (a.authorDevice !== b.authorDevice) return a.authorDevice < b.authorDevice ? -1 : 1;
  if (a.digest !== b.digest) return a.digest < b.digest ? -1 : 1;
  return 0;
}

function upperBoundSeq(records: readonly CompanionDeltaRecord[], sinceSeq: number): number {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (records[mid].seq <= sinceSeq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function contactTargetScope(payload: { [key: string]: JsonValue }): CompanionScope | null {
  if (typeof payload.chat === "string") {
    const scope = `chat:${payload.chat}`;
    return isCompanionScope(scope) ? scope : null;
  }
  if (typeof payload.group === "string") {
    const scope = `group:${payload.group}`;
    return isCompanionScope(scope) ? scope : null;
  }
  return null;
}

interface ScopeLogState {
  headSeq: number;
  minRetainedSeq: number;
  log: CompanionDeltaRecord[];
  /** Winning records maintained in strictly ascending `seq` insertion order (`delete` before `set`). */
  items: Map<string, CompanionDeltaRecord>;
  /** Tombstone itemIds explicitly compacted via `compactScope` once acknowledged by all required peers. */
  compactedTombstones: Set<string>;
  /** Lazily built `seq`-ordered array of winning records behind `firstLogSeq`, invalidated on eviction/supersede/compaction. */
  evictedIndex: CompanionDeltaRecord[] | null;
}

/** `state.evictedIndex`, built from `state.items` when it was invalidated: the winners behind `firstLogSeq`, compacted tombstones left out. */
function evictedIndexOf(state: ScopeLogState, firstLogSeq: number): CompanionDeltaRecord[] {
  if (state.evictedIndex !== null) return state.evictedIndex;
  const built: CompanionDeltaRecord[] = [];
  for (const item of state.items.values()) {
    if (item.seq >= firstLogSeq) break;
    if (!(item.deleted && state.compactedTombstones.has(item.itemId))) built.push(item);
  }
  state.evictedIndex = built;
  return built;
}

export interface CompanionSyncEngineOptions {
  deviceKey: Uint8Array;
  role: CompanionRole;
  roster: CompanionRoster;
  maxEntriesPerScope?: number;
  defaultMaxBatchBytes?: number;
  defaultMaxBatchItems?: number;
}

export interface CompanionApplySummary {
  applied: number;
  duplicates: number;
  stale: number;
}

export interface CompanionScopeSnapshot {
  headSeq: number;
  minRetainedSeq: number;
  log: CompanionDeltaRecord[];
  /** Winning records (active or deleted) whose log slots were evicted or compacted, sorted by `seq`. */
  evicted?: CompanionDeltaRecord[];
  /** Deleted items whose log slots were evicted or compacted, retained for revision-floor protection. */
  tombstones?: CompanionDeltaRecord[];
  /** Item ids of tombstones compacted after required-peer acknowledgement. */
  compactedTombstones?: string[];
}

export interface CompanionEngineSnapshot {
  version: typeof COMPANION_SYNC_VERSION;
  scopes: Record<string, CompanionScopeSnapshot>;
  peerCursors: Record<string, Record<string, number>>;
  ackedByPeer: Record<string, Record<string, number>>;
  /** Bounded set (`<= maxDroppedScopes` newest) of purged `chat:*` / `group:*` scopes refused on sibling catch-up. */
  droppedScopes?: CompanionScope[];
}

/**
 * Append-only per-scope monotonic delta log and cursor catch-up convergence engine (`companion-sync/1`).
 * Deduplicates idempotently by `(scope, itemId, revision)` with a deterministic canonical tie-breaker, bounds batch
 * byte size and retention, and rejects revoked devices and Mainnet wallet payloads immediately.
 */
export class CompanionSyncEngine {
  readonly deviceId: string;
  private currentRole: CompanionRole;
  private readonly roster: CompanionRoster;
  private readonly maxEntriesPerScope: number;
  private readonly defaultMaxBatchBytes: number;
  private readonly defaultMaxBatchItems: number;
  private readonly scopes = new Map<CompanionScope, ScopeLogState>();
  /** Bounded insertion-ordered set of purged `chat:*` / `group:*` scopes so sibling catch-up never resurrects them. */
  private readonly droppedScopes = new Set<CompanionScope>();
  /** Highest sequence in `peerDeviceId`'s log per scope that THIS node has applied. */
  private readonly peerCursors = new Map<string, Map<CompanionScope, number>>();
  /** Highest sequence in THIS node's log per scope that `peerDeviceId` has acknowledged. */
  private readonly ackedByPeer = new Map<string, Map<CompanionScope, number>>();
  /** Active catch-up sessions requested by or pushed to peers (budgets, scope filters, and peer's known cursor map). */
  private readonly peerCatchUp = new Map<
    string,
    {
      scopes: CompanionScope[] | null;
      maxBatchBytes: number;
      maxBatchItems: number;
      cursors: Record<string, number>;
      prefix: "b-" | "p-";
      inFlight?: string;
    }
  >();
  /** Staged cursor/scope segments accumulated across multi-frame `sync.hello` handshakes (`moreCursors: true`). */
  private readonly pendingHello = new Map<
    string,
    { cursors: Record<string, number>; cursorCount: number; scopes: Set<CompanionScope> | null }
  >();
  private batchCounter = 0;
  /** Scopes whose `exportScope` may differ from when `takeChangedScopes` last ran, removed ones included. */
  private readonly changedScopes = new Set<CompanionScope>();

  constructor(options: CompanionSyncEngineOptions) {
    if (options.deviceKey.length !== 32) throw new Error("A device signing key is 32 bytes");
    this.deviceId = deviceKeyZ32(options.deviceKey);
    this.currentRole = options.role;
    this.roster = options.roster;
    this.maxEntriesPerScope = Math.max(1, options.maxEntriesPerScope ?? COMPANION_SYNC_LIMITS.defaultMaxEntriesPerScope);
    this.defaultMaxBatchBytes = Math.min(
      Math.max(COMPANION_SYNC_LIMITS.minBatchBytes, options.defaultMaxBatchBytes ?? COMPANION_SYNC_LIMITS.maxBatchBytes),
      COMPANION_SYNC_LIMITS.maxBatchBytes,
    );
    this.defaultMaxBatchItems = Math.min(
      Math.max(1, options.defaultMaxBatchItems ?? COMPANION_SYNC_LIMITS.maxBatchItems),
      COMPANION_SYNC_LIMITS.maxBatchItems,
    );
  }

  /** This device's role in the set; it only rides in the `sync.hello` frames this engine builds. */
  get role(): CompanionRole {
    return this.currentRole;
  }

  /**
   * Changes this device's role in place. Logs, cursors and catch-up state stay as they are, so sessions already bound
   * to this engine keep applying what they receive instead of feeding a replaced engine.
   */
  setRole(role: CompanionRole): void {
    if (role !== "client" && role !== "companion") throw new Error("A companion role is client or companion");
    this.currentRole = role;
  }

  private ensureScope(scope: CompanionScope): ScopeLogState {
    let state = this.scopes.get(scope);
    if (!state) {
      state = {
        headSeq: 0,
        minRetainedSeq: 1,
        log: [],
        items: new Map(),
        compactedTombstones: new Set(),
        evictedIndex: null,
      };
      this.scopes.set(scope, state);
    }
    return state;
  }

  private ingestValidated(candidate: Omit<CompanionDeltaRecord, "seq">): {
    status: "applied" | "duplicate" | "stale";
    record: CompanionDeltaRecord;
  } {
    const state = this.ensureScope(candidate.scope);
    const existing = state.items.get(candidate.itemId);
    if (existing) {
      if (existing.revision === candidate.revision && existing.digest === candidate.digest) {
        return { status: "duplicate", record: existing };
      }
      if (compareWinner(candidate, existing) <= 0) {
        return { status: "stale", record: existing };
      }
      // Compact superseded log entry in `O(log N)` by `existing.seq`, and maintain ascending `seq` order in `state.items`.
      const firstLogSeq = state.log.length ? state.log[0].seq : state.headSeq + 1;
      if (existing.seq >= firstLogSeq) {
        const prevIdx = upperBoundSeq(state.log, existing.seq - 1);
        if (prevIdx < state.log.length && state.log[prevIdx].seq === existing.seq) {
          state.log.splice(prevIdx, 1);
          if (prevIdx === 0) state.evictedIndex = null;
        }
      } else {
        state.evictedIndex = null;
      }
      state.compactedTombstones.delete(candidate.itemId);
      state.items.delete(candidate.itemId);
    }

    const seq = ++state.headSeq;
    const record: CompanionDeltaRecord = { ...candidate, seq };
    state.log.push(record);
    state.items.set(candidate.itemId, record);
    this.changedScopes.add(candidate.scope);

    while (state.log.length > this.maxEntriesPerScope) {
      const evicted = state.log.shift()!;
      state.minRetainedSeq = Math.max(state.minRetainedSeq, evicted.seq + 1);
      state.evictedIndex = null;
      // Keep `evicted` in `state.items` even when `deleted` is true: forgetting a tombstone's winning
      // revision/digest floor would let a lagging peer with an older revision resurrect the deleted item.
    }
    return { status: "applied", record };
  }

  /** Appends a new local delta to `scope` after enforcing scope, schema, and Mainnet wallet safety checks. */
  appendDelta(input: CompanionDeltaInput): CompanionResult<CompanionDeltaRecord> {
    const selfCheck = this.roster.checkDevice(this.deviceId);
    if (!selfCheck.ok) return selfCheck;
    const checked = validateDeltaFields(
      input.scope,
      input.itemId,
      input.revision,
      input.kind,
      input.timestamp,
      this.deviceId,
      input.deleted,
      input.payload,
    );
    if (!checked.ok) return checked;
    if (this.droppedScopes.has(checked.value.scope)) return err("invalidPayload", "Scope was removed");
    const res = this.ingestValidated(checked.value);
    if (res.status === "applied" && checked.value.scope === "contacts") {
      const target = contactTargetScope(checked.value.payload);
      if (target) {
        if (checked.value.deleted) this.dropScope(target);
        else this.undropScope(target);
      }
    }
    return ok(res.record);
  }

  /** Applies an array of delta entries idempotently (out-of-order and duplicate safe). */
  applyDeltas(entries: readonly CompanionDeltaRecord[]): CompanionResult<CompanionApplySummary> {
    const selfCheck = this.roster.checkDevice(this.deviceId);
    if (!selfCheck.ok) return selfCheck;
    const validated: Omit<CompanionDeltaRecord, "seq">[] = [];
    for (const raw of entries) {
      if (!raw || typeof raw !== "object") return err("invalidPayload");
      const checked = validateDeltaFields(
        raw.scope,
        raw.itemId,
        raw.revision,
        raw.kind,
        raw.timestamp,
        raw.authorDevice,
        raw.deleted,
        raw.payload,
      );
      if (!checked.ok) return checked;
      if (raw.digest !== checked.value.digest) return err("invalidPayload", "Item digest mismatch");
      validated.push(checked.value);
    }
    let applied = 0;
    let duplicates = 0;
    let stale = 0;

    // Pass 1: apply `contacts` items first so winning `contact.remove` records update `droppedScopes`
    // before `chat:*` (alphabetically ahead of `contacts`) or `group:*` records in the same batch are evaluated.
    // Remote records may only drop a scope, never un-drop one: un-dropping stays a local decision (`undropScope` / `appendDelta`).
    for (const item of validated) {
      if (item.scope !== "contacts") continue;
      const res = this.ingestValidated(item);
      if (res.status === "applied") {
        applied++;
        const target = contactTargetScope(item.payload);
        if (target && item.deleted) this.dropScope(target);
      } else if (res.status === "duplicate") {
        duplicates++;
      } else {
        stale++;
      }
    }

    // Pass 2: apply all remaining scopes, skipping any scope currently marked dropped.
    for (const item of validated) {
      if (item.scope === "contacts") continue;
      if (this.droppedScopes.has(item.scope)) {
        stale++;
        continue;
      }
      const res = this.ingestValidated(item);
      if (res.status === "applied") applied++;
      else if (res.status === "duplicate") duplicates++;
      else stale++;
    }
    return ok({ applied, duplicates, stale });
  }

  /**
   * Compacts deleted tombstone log slots in `scope` once acknowledged by all required peers (defaults to every other
   * active enrolled device in `roster`; an empty peer list compacts nothing). Keeps the tombstone's revision floor in
   * `items` so stale revisions arriving later cannot undo the delete.
   */
  compactScope(scope: CompanionScope, requiredPeerIds?: readonly string[]): number {
    const state = this.scopes.get(scope);
    if (!state || !state.log.length) return 0;
    const peers = [
      ...new Set(
        (
          requiredPeerIds ??
          this.roster
            .listDevices()
            .map((d) => deviceKeyZ32(d.key))
            .filter((id) => id !== this.deviceId)
        ).filter((id) => id !== this.deviceId),
      ),
    ];
    if (peers.length === 0) return 0;

    let minAck = state.headSeq;
    for (const peerId of peers) {
      const acked = this.ackedByPeer.get(peerId)?.get(scope) ?? 0;
      if (acked < minAck) minAck = acked;
    }
    if (minAck <= 0) return 0;

    let removed = 0;
    for (let i = state.log.length - 1; i >= 0; i--) {
      const entry = state.log[i];
      if (entry.deleted && entry.seq <= minAck) {
        state.log.splice(i, 1);
        state.compactedTombstones.add(entry.itemId);
        removed++;
      }
    }
    if (removed > 0) {
      state.evictedIndex = null;
      this.changedScopes.add(scope);
    }
    return removed;
  }

  private markScopeDropped(scope: CompanionScope): void {
    if (scope === "contacts" || scope === "settings") return;
    this.droppedScopes.delete(scope);
    this.droppedScopes.add(scope);
    while (this.droppedScopes.size > COMPANION_SYNC_LIMITS.maxDroppedScopes) {
      const oldest = this.droppedScopes.values().next().value;
      if (oldest === undefined) break;
      this.droppedScopes.delete(oldest);
    }
  }

  /** Purges `scope`, its retained log, its materialized items, and its per-peer cursors, and records it in `droppedScopes`. */
  dropScope(scope: CompanionScope): boolean {
    const existed = this.scopes.delete(scope);
    if (existed) this.changedScopes.add(scope);
    for (const [peerId, map] of this.peerCursors) {
      map.delete(scope);
      if (map.size === 0) this.peerCursors.delete(peerId);
    }
    for (const [peerId, map] of this.ackedByPeer) {
      map.delete(scope);
      if (map.size === 0) this.ackedByPeer.delete(peerId);
    }
    for (const catchUp of this.peerCatchUp.values()) {
      delete catchUp.cursors[scope];
      if (catchUp.scopes) catchUp.scopes = catchUp.scopes.filter((s) => s !== scope);
    }
    this.markScopeDropped(scope);
    return existed;
  }

  /** Clears `scope` from `droppedScopes` when a chat is locally re-added or a group is locally re-joined, resetting peer cursors for `scope`. */
  undropScope(scope: CompanionScope): boolean {
    const removed = this.droppedScopes.delete(scope);
    if (removed) {
      for (const [peerId, map] of this.peerCursors) {
        map.delete(scope);
        if (map.size === 0) this.peerCursors.delete(peerId);
      }
      for (const catchUp of this.peerCatchUp.values()) {
        delete catchUp.cursors[scope];
      }
    }
    return removed;
  }

  /** True when `scope` is currently marked purged in `droppedScopes`. */
  isScopeDropped(scope: CompanionScope): boolean {
    return this.droppedScopes.has(scope);
  }

  /** Returns the winning revision of `(scope, itemId)` including deleted tombstones, or `0` if unseen. */
  getItemRevision(scope: CompanionScope, itemId: string): number {
    return this.scopes.get(scope)?.items.get(itemId)?.revision ?? 0;
  }

  /** True when `(scope, itemId)` currently resolves to a winning deleted tombstone. */
  hasTombstone(scope: CompanionScope, itemId: string): boolean {
    return Boolean(this.scopes.get(scope)?.items.get(itemId)?.deleted);
  }

  /** Returns the winning record for `(scope, itemId)`, a deleted tombstone too, or undefined when there is none. */
  getWinning(scope: CompanionScope, itemId: string): CompanionDeltaRecord | undefined {
    return this.scopes.get(scope)?.items.get(itemId);
  }

  /** Returns the current materialized non-deleted record for `(scope, itemId)`, or undefined. */
  getItem(scope: CompanionScope, itemId: string): CompanionDeltaRecord | undefined {
    const item = this.scopes.get(scope)?.items.get(itemId);
    return item && !item.deleted ? item : undefined;
  }

  /** Returns a deterministic snapshot of all non-deleted items in `scope`, sorted by `itemId`. */
  getScopeSnapshot(scope: CompanionScope): CompanionDeltaRecord[] {
    const state = this.scopes.get(scope);
    if (!state) return [];
    return [...state.items.values()]
      .filter((item) => !item.deleted)
      .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  }

  /** Returns a deterministic snapshot across every scope, keyed by scope name. */
  getAllSnapshots(): Record<string, CompanionDeltaRecord[]> {
    const out: Record<string, CompanionDeltaRecord[]> = {};
    for (const scope of [...this.scopes.keys()].sort()) {
      const items = this.getScopeSnapshot(scope);
      if (items.length) out[scope] = items;
    }
    return out;
  }

  /** Returns all currently tracked scope names in `O(scopes)` without copying or sorting items. */
  listScopes(): CompanionScope[] {
    return [...this.scopes.keys()];
  }

  /** True when `scope` holds at least one non-deleted item authored by `authorDevice`, without copying or sorting. */
  scopeHasAuthor(scope: CompanionScope, authorDevice: string): boolean {
    const state = this.scopes.get(scope);
    if (!state) return false;
    for (const item of state.items.values()) {
      if (!item.deleted && item.authorDevice === authorDevice) return true;
    }
    return false;
  }

  /** True when `scope` holds at least one non-deleted item (optionally ignoring `excludeItemId`), without sorting. */
  hasLiveItems(scope: CompanionScope, excludeItemId?: string): boolean {
    const state = this.scopes.get(scope);
    if (!state) return false;
    for (const item of state.items.values()) {
      if (!item.deleted && item.itemId !== excludeItemId) return true;
    }
    return false;
  }

  /** Returns non-deleted item counts per non-empty scope without copying or sorting item records. */
  getLiveItemCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const scope of [...this.scopes.keys()].sort()) {
      const state = this.scopes.get(scope)!;
      let count = 0;
      for (const item of state.items.values()) {
        if (!item.deleted) count++;
      }
      if (count > 0) out[scope] = count;
    }
    return out;
  }

  /** Returns the total number of retained delta log entries across all scopes in `O(scopes)`. */
  getBufferedLogCount(): number {
    let total = 0;
    for (const state of this.scopes.values()) total += state.log.length;
    return total;
  }

  /** Returns the local log head sequence per scope. */
  getLocalHeadCursors(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [scope, state] of this.scopes) {
      if (state.headSeq > 0) out[scope] = state.headSeq;
    }
    return out;
  }

  /** Returns the durable per-scope sequence cursors THIS node has received from `peerDeviceId`. */
  getPeerCursors(peerDeviceId: string): Record<string, number> {
    const map = this.peerCursors.get(peerDeviceId);
    if (!map) return {};
    const out: Record<string, number> = {};
    for (const [scope, seq] of [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      out[scope] = seq;
    }
    return out;
  }

  /** Returns the cursors `peerDeviceId` has acknowledged in THIS node's log. */
  getAckedCursors(peerDeviceId: string): Record<string, number> {
    const map = this.ackedByPeer.get(peerDeviceId);
    if (!map) return {};
    const out: Record<string, number> = {};
    for (const [scope, seq] of [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      out[scope] = seq;
    }
    return out;
  }

  /** Counts retained entries (including evicted winning records and uncompacted tombstones) past `peerDeviceId`'s acked cursor. */
  getPendingCountForPeer(peerDeviceId: string, scopes?: readonly CompanionScope[]): number {
    const ackMap = this.ackedByPeer.get(peerDeviceId);
    const targetScopes = scopes ? [...new Set(scopes)] : [...this.scopes.keys()];
    let count = 0;
    for (const scope of targetScopes) {
      const state = this.scopes.get(scope);
      if (!state || state.headSeq === 0) continue;
      const acked = ackMap?.get(scope) ?? 0;
      if (acked >= state.headSeq) continue;
      const firstLogSeq = state.log.length ? state.log[0].seq : state.headSeq + 1;
      // From the cached seq index, as `buildNextBatch` reads it: the browser engine asks this for every companion with
      // every state it sends, and a peer behind the log walked every evicted item of every scope each time.
      if (acked + 1 < firstLogSeq) {
        const evicted = evictedIndexOf(state, firstLogSeq);
        count += evicted.length - upperBoundSeq(evicted, acked);
      }
      count += state.log.length - upperBoundSeq(state.log, acked);
    }
    return count;
  }

  /** Exports a serializable snapshot of all retained delta logs, evicted/tombstone winners, peer cursors, and acked cursors. */
  exportSnapshot(): CompanionEngineSnapshot {
    const scopes: Record<string, CompanionScopeSnapshot> = {};
    for (const scope of [...this.scopes.keys()].sort()) {
      const exported = this.exportScope(scope);
      if (exported) scopes[scope] = exported;
    }
    return { ...this.exportSnapshotHead(), scopes };
  }

  /**
   * `exportSnapshot().scopes[scope]` alone (undefined when the snapshot has no entry for it): a store that keeps one
   * record per scope rewrites only the scopes `takeChangedScopes` names, at a cost that does not grow with the others.
   */
  exportScope(scope: CompanionScope): CompanionScopeSnapshot | undefined {
    const state = this.scopes.get(scope);
    if (!state) return undefined;
    if (state.headSeq === 0 && !state.log.length && state.items.size === 0) return undefined;
    const logIds = new Set(state.log.map((e) => e.itemId));
    const evicted = [...state.items.values()]
      .filter((item) => !logIds.has(item.itemId))
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => ({ ...entry, payload: { ...entry.payload } }));
    const compactedTombstones = [...state.compactedTombstones].sort();
    return {
      headSeq: state.headSeq,
      minRetainedSeq: state.minRetainedSeq,
      log: state.log.map((entry) => ({ ...entry, payload: { ...entry.payload } })),
      ...(evicted.length ? { evicted } : {}),
      ...(compactedTombstones.length ? { compactedTombstones } : {}),
    };
  }

  /** `exportSnapshot()` with no scopes (`scopes: {}`): the peer cursors, acked cursors and dropped scopes. */
  exportSnapshotHead(): CompanionEngineSnapshot {
    const peerCursors: Record<string, Record<string, number>> = {};
    for (const peerId of [...this.peerCursors.keys()].sort()) {
      const cursors = this.getPeerCursors(peerId);
      if (Object.keys(cursors).length) peerCursors[peerId] = cursors;
    }
    const ackedByPeer: Record<string, Record<string, number>> = {};
    for (const peerId of [...this.ackedByPeer.keys()].sort()) {
      const acked = this.getAckedCursors(peerId);
      if (Object.keys(acked).length) ackedByPeer[peerId] = acked;
    }
    return {
      version: COMPANION_SYNC_VERSION,
      scopes: {},
      peerCursors,
      ackedByPeer,
      ...(this.droppedScopes.size ? { droppedScopes: [...this.droppedScopes] } : {}),
    };
  }

  /**
   * The scopes whose `exportScope` may have changed (a removed scope included) since the last call, or since the
   * engine was made; forgotten once returned. A restored snapshot counts every scope it held or replaced as changed.
   */
  takeChangedScopes(): CompanionScope[] {
    const changed = [...this.changedScopes].sort();
    this.changedScopes.clear();
    return changed;
  }

  /** Validates and restores a serialized snapshot atomically, rejecting Mainnet wallet/secret or tampered entries. */
  restoreSnapshot(raw: unknown): CompanionResult<true> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return err("invalidPayload", "Snapshot must be an object");
    const snap = raw as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(snap)) {
      if (PROTO_KEYS.has(key)) return err("invalidPayload");
    }
    if (snap.version !== COMPANION_SYNC_VERSION) return err("unsupportedVersion");
    if (!snap.scopes || typeof snap.scopes !== "object" || Array.isArray(snap.scopes)) {
      return err("invalidPayload", "Invalid snapshot scopes");
    }
    if (!snap.peerCursors || typeof snap.peerCursors !== "object" || Array.isArray(snap.peerCursors)) {
      return err("invalidPayload", "Invalid snapshot peerCursors");
    }
    if (!snap.ackedByPeer || typeof snap.ackedByPeer !== "object" || Array.isArray(snap.ackedByPeer)) {
      return err("invalidPayload", "Invalid snapshot ackedByPeer");
    }

    const nextScopes = new Map<CompanionScope, ScopeLogState>();
    for (const scopeKey of Object.getOwnPropertyNames(snap.scopes)) {
      if (PROTO_KEYS.has(scopeKey)) return err("invalidPayload");
      if (!isCompanionScope(scopeKey)) return err(classifyScopeError(scopeKey));
      const rawScope = (snap.scopes as Record<string, unknown>)[scopeKey];
      if (!rawScope || typeof rawScope !== "object" || Array.isArray(rawScope)) return err("invalidPayload");
      const s = rawScope as Record<string, unknown>;
      if (!Number.isSafeInteger(s.headSeq) || (s.headSeq as number) < 0) return err("invalidPayload", "Invalid headSeq");
      if (!Number.isSafeInteger(s.minRetainedSeq) || (s.minRetainedSeq as number) < 1) {
        return err("invalidPayload", "Invalid minRetainedSeq");
      }
      if (!Array.isArray(s.log) || s.log.length > this.maxEntriesPerScope) return err("invalidPayload", "Invalid scope log");

      const headSeq = s.headSeq as number;
      const minRetainedSeq = s.minRetainedSeq as number;
      const log: CompanionDeltaRecord[] = [];
      const winnersByItem = new Map<string, CompanionDeltaRecord>();
      const compactedTombstones = new Set<string>();
      let prevSeq = 0;

      for (const rawEntry of s.log) {
        if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return err("invalidPayload");
        const r = rawEntry as Record<string, unknown>;
        if (r.scope !== scopeKey) return err("invalidPayload", "Entry scope mismatch");
        if (!Number.isSafeInteger(r.seq) || (r.seq as number) <= prevSeq || (r.seq as number) > headSeq) {
          return err("invalidPayload", "Invalid entry sequence");
        }
        const checked = validateDeltaFields(r.scope, r.itemId, r.revision, r.kind, r.timestamp, r.authorDevice, r.deleted, r.payload);
        if (!checked.ok) return checked;
        if (r.digest !== checked.value.digest) return err("invalidPayload", "Entry digest mismatch");
        prevSeq = r.seq as number;
        const record: CompanionDeltaRecord = { ...checked.value, seq: prevSeq };
        log.push(record);
        const existing = winnersByItem.get(record.itemId);
        if (!existing || compareWinner(record, existing) > 0) winnersByItem.set(record.itemId, record);
      }

      const validateExtraRecords = (list: unknown, requireDeleted: boolean): CompanionResult<true> => {
        if (!Array.isArray(list)) return err("invalidPayload", "Invalid scope evicted records");
        for (const rawItem of list) {
          if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return err("invalidPayload");
          const r = rawItem as Record<string, unknown>;
          if (r.scope !== scopeKey || (requireDeleted && r.deleted !== true)) {
            return err("invalidPayload", "Invalid evicted record");
          }
          if (!Number.isSafeInteger(r.seq) || (r.seq as number) < 1 || (r.seq as number) > headSeq) {
            return err("invalidPayload", "Invalid evicted sequence");
          }
          const checked = validateDeltaFields(r.scope, r.itemId, r.revision, r.kind, r.timestamp, r.authorDevice, r.deleted, r.payload);
          if (!checked.ok) return checked;
          if (r.digest !== checked.value.digest) return err("invalidPayload", "Evicted digest mismatch");
          const record: CompanionDeltaRecord = { ...checked.value, seq: r.seq as number };
          const existing = winnersByItem.get(record.itemId);
          if (!existing || compareWinner(record, existing) > 0) winnersByItem.set(record.itemId, record);
        }
        return ok(true);
      };

      if (s.evicted !== undefined) {
        const evCheck = validateExtraRecords(s.evicted, false);
        if (!evCheck.ok) return evCheck;
      }
      if (s.tombstones !== undefined) {
        const tbCheck = validateExtraRecords(s.tombstones, true);
        if (!tbCheck.ok) return tbCheck;
      }

      if (s.compactedTombstones !== undefined) {
        if (!Array.isArray(s.compactedTombstones)) return err("invalidPayload", "Invalid compactedTombstones");
        for (const id of s.compactedTombstones) {
          if (typeof id !== "string" || !ITEM_ID.test(id)) return err("invalidPayload", "Invalid compactedTombstone itemId");
          compactedTombstones.add(id);
        }
      }

      if (log.length > 0 && minRetainedSeq > log[0].seq) return err("invalidPayload", "minRetainedSeq exceeds first log entry");

      // Maintain strictly ascending `seq` insertion order in `items` so `buildNextBatch` scans evicted winners in `O(N)`.
      const items = new Map<string, CompanionDeltaRecord>();
      for (const winner of [...winnersByItem.values()].sort((a, b) => a.seq - b.seq)) {
        items.set(winner.itemId, winner);
      }
      nextScopes.set(scopeKey, { headSeq, minRetainedSeq, log, items, compactedTombstones, evictedIndex: null });
    }

    const parsePeerMap = (source: Record<string, unknown>): CompanionResult<Map<string, Map<CompanionScope, number>>> => {
      const out = new Map<string, Map<CompanionScope, number>>();
      for (const peerId of Object.getOwnPropertyNames(source)) {
        if (PROTO_KEYS.has(peerId) || !DEVICE_Z32.test(peerId)) return err("invalidPayload", "Invalid peer deviceId");
        const checked = validateCursorsMap(source[peerId], COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer);
        if (!checked.ok) return checked;
        const inner = new Map<CompanionScope, number>();
        for (const [sc, seq] of Object.entries(checked.value)) inner.set(sc as CompanionScope, seq);
        out.set(peerId, inner);
      }
      return ok(out);
    };

    const nextPeerCursors = parsePeerMap(snap.peerCursors as Record<string, unknown>);
    if (!nextPeerCursors.ok) return nextPeerCursors;
    const nextAckedByPeer = parsePeerMap(snap.ackedByPeer as Record<string, unknown>);
    if (!nextAckedByPeer.ok) return nextAckedByPeer;

    const nextDroppedScopes: CompanionScope[] = [];
    if (snap.droppedScopes !== undefined) {
      if (!Array.isArray(snap.droppedScopes) || snap.droppedScopes.length > COMPANION_SYNC_LIMITS.maxDroppedScopes) {
        return err("invalidPayload", "Invalid snapshot droppedScopes");
      }
      for (const rawDropped of snap.droppedScopes) {
        if (!isCompanionScope(rawDropped)) return err(classifyScopeError(rawDropped));
        if (rawDropped === "contacts" || rawDropped === "settings") {
          return err("invalidPayload", "Metadata scopes cannot be dropped");
        }
        if (!nextScopes.has(rawDropped)) nextDroppedScopes.push(rawDropped);
      }
    }

    for (const k of this.scopes.keys()) this.changedScopes.add(k);
    this.scopes.clear();
    for (const [k, v] of nextScopes) {
      this.scopes.set(k, v);
      this.changedScopes.add(k);
    }
    this.droppedScopes.clear();
    for (const s of nextDroppedScopes) this.markScopeDropped(s);
    this.peerCursors.clear();
    for (const [k, v] of nextPeerCursors.value) this.peerCursors.set(k, v);
    this.ackedByPeer.clear();
    for (const [k, v] of nextAckedByPeer.value) this.ackedByPeer.set(k, v);
    this.peerCatchUp.clear();
    this.pendingHello.clear();
    return ok(true);
  }

  /** Builds a single `sync.hello` message bounded by both `maxScopesPerHello` and `maxFrameBytes`. */
  createHello(
    peerDeviceId: string,
    options: {
      scopes?: CompanionScope[];
      cursors?: Record<string, number>;
      appendCursors?: boolean;
      moreCursors?: boolean;
      maxBatchBytes?: number;
      maxBatchItems?: number;
    } = {},
  ): CompanionResult<CompanionHelloMessage> {
    const selfCheck = this.roster.checkDevice(this.deviceId);
    if (!selfCheck.ok) return selfCheck;
    const peerCheck = this.roster.checkDevice(peerDeviceId);
    if (!peerCheck.ok) return peerCheck;
    let cursors: Record<string, number>;
    if (options.cursors) {
      const checkedCursors = validateCursorsMap(options.cursors, COMPANION_SYNC_LIMITS.maxScopesPerHello);
      if (!checkedCursors.ok) return checkedCursors;
      cursors = checkedCursors.value;
      if (options.scopes) {
        if (options.scopes.length > COMPANION_SYNC_LIMITS.maxScopesPerHello) {
          return err("invalidPayload", "Too many scopes in hello");
        }
        for (const s of options.scopes) if (!isCompanionScope(s)) return err(classifyScopeError(s));
      }
    } else if (options.scopes) {
      if (options.scopes.length > COMPANION_SYNC_LIMITS.maxScopesPerHello) {
        return err("invalidPayload", "Too many scopes in hello");
      }
      const peerMap = this.peerCursors.get(peerDeviceId);
      cursors = {};
      for (const s of options.scopes) {
        if (!isCompanionScope(s)) return err(classifyScopeError(s));
        const seq = peerMap?.get(s);
        if (seq !== undefined) cursors[s] = seq;
      }
    } else {
      cursors = this.getPeerCursors(peerDeviceId);
      if (Object.keys(cursors).length > COMPANION_SYNC_LIMITS.maxScopesPerHello) {
        return err("invalidPayload", "Too many cursor entries; use createHelloSequence or startSync to segment");
      }
    }
    const maxBatchBytes = Math.min(
      Math.max(COMPANION_SYNC_LIMITS.minBatchBytes, options.maxBatchBytes ?? this.defaultMaxBatchBytes),
      COMPANION_SYNC_LIMITS.maxBatchBytes,
    );
    const maxBatchItems = Math.min(
      Math.max(1, options.maxBatchItems ?? this.defaultMaxBatchItems),
      COMPANION_SYNC_LIMITS.maxBatchItems,
    );
    const hello: CompanionHelloMessage = {
      type: "sync.hello",
      version: COMPANION_SYNC_VERSION,
      deviceId: this.deviceId,
      role: this.role,
      cursors,
      ...(options.scopes ? { scopes: [...options.scopes] } : {}),
      ...(options.appendCursors ? { appendCursors: true } : {}),
      ...(options.moreCursors ? { moreCursors: true } : {}),
      maxBatchBytes,
      maxBatchItems,
    };
    if (canonicalJsonBytes(hello).length > COMPANION_SYNC_LIMITS.maxFrameBytes) {
      return err("frameTooLarge", "Serialized sync.hello exceeds maxFrameBytes");
    }
    return ok(hello);
  }

  /**
   * Builds one or more count- and byte-bounded `sync.hello` segments (`<= maxScopesPerHello` and `<= maxFrameBytes`)
   * so peers holding thousands of 52- or 64-character scope IDs can initiate catch-up without `frameTooLarge`.
   */
  createHelloSequence(
    peerDeviceId: string,
    options: { scopes?: CompanionScope[]; maxBatchBytes?: number; maxBatchItems?: number } = {},
  ): CompanionResult<CompanionHelloMessage[]> {
    const selfCheck = this.roster.checkDevice(this.deviceId);
    if (!selfCheck.ok) return selfCheck;
    const peerCheck = this.roster.checkDevice(peerDeviceId);
    if (!peerCheck.ok) return peerCheck;

    const rawChunks: { cursors: Record<string, number>; scopes?: CompanionScope[] }[] = [];
    const frameBudget = COMPANION_SYNC_LIMITS.maxFrameBytes;
    const countCap = COMPANION_SYNC_LIMITS.maxScopesPerHello;

    if (options.scopes) {
      for (const s of options.scopes) if (!isCompanionScope(s)) return err(classifyScopeError(s));
      if (options.scopes.length === 0) {
        const single = this.createHello(peerDeviceId, options);
        return single.ok ? ok([single.value]) : single;
      }
      const uniqueScopes = [...new Set(options.scopes)];
      const peerMap = this.peerCursors.get(peerDeviceId);
      let chunkCursors: Record<string, number> = {};
      let chunkScopes: CompanionScope[] = [];
      let approxBytes = 256;

      for (const scope of uniqueScopes) {
        const seq = peerMap?.get(scope);
        const addedBytes = (scope.length + 3) + (seq !== undefined ? scope.length + String(seq).length + 4 : 0);
        if (chunkScopes.length >= countCap || (chunkScopes.length > 0 && approxBytes + addedBytes > frameBudget)) {
          rawChunks.push({ cursors: chunkCursors, scopes: chunkScopes });
          chunkCursors = {};
          chunkScopes = [];
          approxBytes = 256;
        }
        chunkScopes.push(scope);
        if (seq !== undefined) chunkCursors[scope] = seq;
        approxBytes += addedBytes;
      }
      if (chunkScopes.length > 0) rawChunks.push({ cursors: chunkCursors, scopes: chunkScopes });
    } else {
      const entries = Object.entries(this.getPeerCursors(peerDeviceId));
      if (entries.length === 0) {
        const single = this.createHello(peerDeviceId, options);
        return single.ok ? ok([single.value]) : single;
      }
      let chunkCursors: Record<string, number> = {};
      let chunkCount = 0;
      let approxBytes = 256;

      for (const [scope, seq] of entries) {
        const addedBytes = scope.length + String(seq).length + 4;
        if (chunkCount >= countCap || (chunkCount > 0 && approxBytes + addedBytes > frameBudget)) {
          rawChunks.push({ cursors: chunkCursors });
          chunkCursors = {};
          chunkCount = 0;
          approxBytes = 256;
        }
        chunkCursors[scope] = seq;
        chunkCount++;
        approxBytes += addedBytes;
      }
      if (chunkCount > 0) rawChunks.push({ cursors: chunkCursors });
    }

    const out: CompanionHelloMessage[] = [];
    for (let i = 0; i < rawChunks.length; i++) {
      const built = this.createHello(peerDeviceId, {
        cursors: rawChunks[i].cursors,
        ...(rawChunks[i].scopes ? { scopes: rawChunks[i].scopes } : {}),
        ...(i > 0 ? { appendCursors: true } : {}),
        ...(i < rawChunks.length - 1 ? { moreCursors: true } : {}),
        ...(options.maxBatchBytes !== undefined ? { maxBatchBytes: options.maxBatchBytes } : {}),
        ...(options.maxBatchItems !== undefined ? { maxBatchItems: options.maxBatchItems } : {}),
      });
      if (!built.ok) return built;
      out.push(built.value);
    }
    return ok(out);
  }

  /** Builds a bounded push `sync.delta` batch past `peerDeviceId`'s acknowledged cursors, or `null` if nothing is pending. */
  createPushBatch(
    peerDeviceId: string,
    options: { scopes?: CompanionScope[]; maxBatchBytes?: number; maxBatchItems?: number } = {},
  ): CompanionResult<CompanionDeltaMessage | null> {
    const selfCheck = this.roster.checkDevice(this.deviceId);
    if (!selfCheck.ok) return selfCheck;
    const peerCheck = this.roster.checkDevice(peerDeviceId);
    if (!peerCheck.ok) return peerCheck;
    if (options.scopes) {
      for (const s of options.scopes) if (!isCompanionScope(s)) return err(classifyScopeError(s));
    }
    const maxBatchBytes = Math.min(
      Math.max(COMPANION_SYNC_LIMITS.minBatchBytes, options.maxBatchBytes ?? this.defaultMaxBatchBytes),
      this.defaultMaxBatchBytes,
    );
    const maxBatchItems = Math.min(
      Math.max(1, options.maxBatchItems ?? this.defaultMaxBatchItems),
      this.defaultMaxBatchItems,
    );
    const scopes = options.scopes ? [...options.scopes] : null;
    const knownCursors = this.getAckedCursors(peerDeviceId);
    const batch = this.buildNextBatch(knownCursors, scopes, maxBatchBytes, maxBatchItems, "p-");
    if (batch.items.length === 0) return ok(null);
    const active = this.peerCatchUp.get(peerDeviceId);
    if (active) {
      active.scopes = active.scopes && scopes ? [...new Set([...active.scopes, ...scopes])] : null;
      for (const [scope, seq] of Object.entries(knownCursors)) {
        if (seq > (active.cursors[scope] ?? 0)) active.cursors[scope] = seq;
      }
      active.inFlight = batch.batchId;
      return ok(batch);
    }
    this.peerCatchUp.set(peerDeviceId, {
      scopes,
      maxBatchBytes,
      maxBatchItems,
      cursors: knownCursors,
      prefix: "p-",
      inFlight: batch.batchId,
    });
    return ok(batch);
  }

  private buildNextBatch(
    fromCursors: Record<string, number>,
    scopeFilter: CompanionScope[] | null,
    maxBatchBytes: number,
    maxBatchItems: number,
    prefix: "b-" | "p-" = "b-",
  ): CompanionDeltaMessage {
    const batchId = `${prefix}${++this.batchCounter}`;
    const targetScopes = (scopeFilter ? [...new Set(scopeFilter)] : [...this.scopes.keys()]).sort();
    const cursors: Record<string, number> = {};
    const compactedFrom: Record<string, number> = {};
    const items: CompanionDeltaRecord[] = [];
    let cursorCount = 0;
    let hasMore = false;

    const budget = Math.min(Math.max(COMPANION_SYNC_LIMITS.minBatchBytes, maxBatchBytes), COMPANION_SYNC_LIMITS.maxBatchBytes);
    const itemCap = Math.min(Math.max(1, maxBatchItems), COMPANION_SYNC_LIMITS.maxBatchItems);
    let approxItemBytes = 0;
    let envelopeOverheadBytes = canonicalJsonBytes({
      type: "sync.delta",
      batchId,
      items: [],
      cursors,
      hasMore: true,
    }).length;

    const packSegment = (scope: CompanionScope, segment: readonly CompanionDeltaRecord[], startIdx: number): boolean => {
      for (let i = startIdx; i < segment.length; i++) {
        const entry = segment[i];
        const entryBytes = utf8Encode(canonicalJson(entry)).length + 2;
        if (items.length >= itemCap) {
          hasMore = true;
          return false;
        }
        if (items.length > 0 && approxItemBytes + entryBytes + 320 > budget) {
          hasMore = true;
          return false;
        }
        const prevCursor = cursors[scope];
        const addedOverhead =
          prevCursor === undefined ? scope.length + 24 : String(entry.seq).length - String(prevCursor).length;
        envelopeOverheadBytes += addedOverhead;
        items.push(entry);
        if (prevCursor === undefined) cursorCount++;
        cursors[scope] = entry.seq;
        approxItemBytes += entryBytes;

        if ((items.length > 1 || cursorCount > 1) && envelopeOverheadBytes + approxItemBytes + 64 > budget) {
          const candidate: CompanionDeltaMessage = {
            type: "sync.delta",
            batchId,
            items,
            cursors,
            ...(Object.keys(compactedFrom).length ? { compactedFrom } : {}),
            hasMore: true,
          };
          if (canonicalJsonBytes(candidate).length > budget) {
            items.pop();
            approxItemBytes -= entryBytes;
            envelopeOverheadBytes -= addedOverhead;
            if (prevCursor === undefined) {
              delete cursors[scope];
              cursorCount--;
            } else {
              cursors[scope] = prevCursor;
            }
            hasMore = true;
            return false;
          }
        }
      }
      return true;
    };

    for (let sIdx = 0; sIdx < targetScopes.length; sIdx++) {
      const scope = targetScopes[sIdx];
      const state = this.scopes.get(scope);
      if (!state || state.headSeq === 0) continue;
      const since = fromCursors[scope] ?? 0;
      if (since >= state.headSeq) continue;

      if (items.length >= itemCap || cursorCount >= COMPANION_SYNC_LIMITS.maxCursorsPerBatch) {
        hasMore = true;
        break;
      }

      let addedCompactedFrom = false;
      if (since + 1 < state.minRetainedSeq) {
        compactedFrom[scope] = state.minRetainedSeq;
        envelopeOverheadBytes += scope.length + 32;
        addedCompactedFrom = true;
      }

      // Lazily build and binary-search the `seq`-ordered cache of winning records behind `firstLogSeq` so
      // paginated catch-up across tens of thousands of evicted items runs in `O(N)` total instead of `O(N^2)`.
      const firstLogSeq = state.log.length ? state.log[0].seq : state.headSeq + 1;
      if (since + 1 < firstLogSeq) {
        const evicted = evictedIndexOf(state, firstLogSeq);
        const startEvicted = upperBoundSeq(evicted, since);
        if (!packSegment(scope, evicted, startEvicted)) {
          if (addedCompactedFrom && cursors[scope] === undefined) {
            delete compactedFrom[scope];
            envelopeOverheadBytes -= scope.length + 32;
          }
          break;
        }
      }

      const logFloor = Math.max(since, cursors[scope] ?? 0);
      const startLog = upperBoundSeq(state.log, logFloor);
      if (!packSegment(scope, state.log, startLog)) {
        if (addedCompactedFrom && cursors[scope] === undefined) {
          delete compactedFrom[scope];
          envelopeOverheadBytes -= scope.length + 32;
        }
        break;
      }

      // All retained entries in this scope were scanned; advance cursor to headSeq even if tail entries were compacted.
      const endPrev = cursors[scope];
      const endOverhead =
        endPrev === undefined ? scope.length + 24 : String(state.headSeq).length - String(endPrev).length;
      const hadPriorContent = items.length > 0 || (endPrev === undefined && cursorCount > 0);
      if (endPrev === undefined) cursorCount++;
      cursors[scope] = state.headSeq;
      envelopeOverheadBytes += endOverhead;

      if (hadPriorContent && envelopeOverheadBytes + approxItemBytes + 64 > budget) {
        const candidate: CompanionDeltaMessage = {
          type: "sync.delta",
          batchId,
          items,
          cursors,
          ...(Object.keys(compactedFrom).length ? { compactedFrom } : {}),
          hasMore: true,
        };
        if (canonicalJsonBytes(candidate).length > budget) {
          envelopeOverheadBytes -= endOverhead;
          if (endPrev === undefined) {
            delete cursors[scope];
            cursorCount--;
            if (addedCompactedFrom) {
              delete compactedFrom[scope];
              envelopeOverheadBytes -= scope.length + 32;
            }
          } else {
            cursors[scope] = endPrev;
          }
          hasMore = true;
          break;
        }
      }
    }

    return {
      type: "sync.delta",
      batchId,
      items,
      cursors,
      ...(Object.keys(compactedFrom).length ? { compactedFrom } : {}),
      hasMore,
    };
  }

  /** Processes an authenticated sync message from `peerDeviceId` and returns zero or more reply messages. */
  handleMessage(peerDeviceId: string, rawMessage: unknown): CompanionResult<CompanionSyncMessage[]> {
    const selfCheck = this.roster.checkDevice(this.deviceId);
    if (!selfCheck.ok) return selfCheck;
    const peerCheck = this.roster.checkDevice(peerDeviceId);
    if (!peerCheck.ok) return peerCheck;

    const checked = validateCompanionSyncMessage(rawMessage);
    if (!checked.ok) return checked;
    const message = checked.value;

    if (message.type === "sync.hello") {
      if (message.deviceId !== peerDeviceId) return err("authFailed", "Hello deviceId does not match authenticated peer");
      let ackMap = this.ackedByPeer.get(peerDeviceId);
      if (!ackMap) {
        ackMap = new Map();
        this.ackedByPeer.set(peerDeviceId, ackMap);
      }
      for (const [scope, seq] of Object.entries(message.cursors)) {
        const head = this.scopes.get(scope as CompanionScope)?.headSeq ?? 0;
        const clamped = Math.min(seq, head);
        const prev = ackMap.get(scope as CompanionScope) ?? 0;
        // Heads are not a bound (a sibling's deltas add scopes): past maxTrackedScopesPerPeer a snapshot no longer loads.
        const fits = ackMap.has(scope as CompanionScope) || ackMap.size < COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer;
        if (clamped > prev && fits) ackMap.set(scope as CompanionScope, clamped);
      }

      let staged = message.appendCursors ? this.pendingHello.get(peerDeviceId) : undefined;
      if (!message.appendCursors) {
        this.pendingHello.delete(peerDeviceId);
      }
      if (message.moreCursors || staged) {
        if (!staged) {
          staged = {
            cursors: {},
            cursorCount: 0,
            scopes: message.scopes ? new Set<CompanionScope>() : null,
          };
          this.pendingHello.set(peerDeviceId, staged);
        } else if (!message.scopes) {
          staged.scopes = null;
        }
        for (const [scope, seq] of Object.entries(message.cursors)) {
          if (staged.cursors[scope] === undefined) {
            if (staged.cursorCount >= COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer) {
              this.pendingHello.delete(peerDeviceId);
              return err("frameTooLarge", "Too many total scopes across segmented sync.hello");
            }
            staged.cursorCount++;
          }
          if (seq > (staged.cursors[scope] ?? -1)) staged.cursors[scope] = seq;
        }
        if (staged.scopes && message.scopes) {
          for (const s of message.scopes) {
            if (!staged.scopes.has(s) && staged.scopes.size >= COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer) {
              this.pendingHello.delete(peerDeviceId);
              return err("frameTooLarge", "Too many total scopes across segmented sync.hello");
            }
            staged.scopes.add(s);
          }
        }
        if (message.moreCursors) {
          return ok([{ type: "sync.ack", batchId: COMPANION_HELLO_MORE_BATCH_ID, cursors: {} }]);
        }
      }

      this.pendingHello.delete(peerDeviceId);
      const maxBatchBytes = Math.min(message.maxBatchBytes ?? this.defaultMaxBatchBytes, this.defaultMaxBatchBytes);
      const maxBatchItems = Math.min(message.maxBatchItems ?? this.defaultMaxBatchItems, this.defaultMaxBatchItems);
      const scopes = staged ? (staged.scopes ? [...staged.scopes] : null) : (message.scopes ?? null);
      const knownCursors: Record<string, number> = staged ? staged.cursors : { ...message.cursors };
      const batch = this.buildNextBatch(knownCursors, scopes, maxBatchBytes, maxBatchItems, "b-");
      this.peerCatchUp.set(peerDeviceId, {
        scopes,
        maxBatchBytes,
        maxBatchItems,
        cursors: knownCursors,
        prefix: "b-",
        inFlight: batch.batchId,
      });
      return ok([batch]);
    }

    if (message.type === "sync.delta") {
      const applied = this.applyDeltas(message.items);
      if (!applied.ok) return applied;
      let cursorMap = this.peerCursors.get(peerDeviceId);
      if (!cursorMap) {
        cursorMap = new Map();
        this.peerCursors.set(peerDeviceId, cursorMap);
      }
      const ackCursors: Record<string, number> = {};
      for (const [scope, seq] of Object.entries(message.cursors)) {
        const prev = cursorMap.get(scope as CompanionScope) ?? 0;
        const nextSeq = seq > prev ? seq : prev;
        // At most as many scopes as a snapshot restores: past that, a saved snapshot would no longer load.
        const fits = cursorMap.has(scope as CompanionScope) || cursorMap.size < COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer;
        if (seq > prev && fits) cursorMap.set(scope as CompanionScope, seq);
        ackCursors[scope] = nextSeq;
      }
      const ack: CompanionAckMessage = {
        type: "sync.ack",
        batchId: message.batchId,
        cursors: ackCursors,
      };
      return ok([ack]);
    }

    // sync.ack
    if (message.batchId === COMPANION_HELLO_MORE_BATCH_ID) return ok([]);

    let ackMap = this.ackedByPeer.get(peerDeviceId);
    if (!ackMap) {
      ackMap = new Map();
      this.ackedByPeer.set(peerDeviceId, ackMap);
    }
    // Clamped to this device's head, as a hello's cursors are: an ack names only what was sent from here. Before, every
    // scope a sibling named was kept, and past maxTrackedScopesPerPeer the saved snapshot no longer loaded.
    const acked: Array<[CompanionScope, number]> = [];
    for (const [scope, seq] of Object.entries(message.cursors)) {
      const clamped = Math.min(seq, this.scopes.get(scope as CompanionScope)?.headSeq ?? 0);
      if (clamped > 0) acked.push([scope as CompanionScope, clamped]);
    }
    for (const [scope, seq] of acked) {
      const prev = ackMap.get(scope) ?? 0;
      // As in a hello: the clamp alone doesn't bound it, since this device's scopes grow with a sibling's deltas.
      const fits = ackMap.has(scope) || ackMap.size < COMPANION_SYNC_LIMITS.maxTrackedScopesPerPeer;
      if (seq > prev && fits) ackMap.set(scope, seq);
    }

    const catchUp = this.peerCatchUp.get(peerDeviceId);
    if (!catchUp) return ok([]);

    for (const [scope, seq] of acked) {
      if (seq > (catchUp.cursors[scope] ?? 0)) catchUp.cursors[scope] = seq;
    }
    if (catchUp.inFlight !== undefined && message.batchId !== catchUp.inFlight) return ok([]);

    // Check whether more deltas remain past the peer's merged known cursors.
    const next = this.buildNextBatch(catchUp.cursors, catchUp.scopes, catchUp.maxBatchBytes, catchUp.maxBatchItems, catchUp.prefix);
    const cursorAdvanced = Object.entries(next.cursors).some(([scope, seq]) => seq > (catchUp.cursors[scope] ?? 0));
    if (!next.items.length && !cursorAdvanced) {
      this.peerCatchUp.delete(peerDeviceId);
      return ok([]);
    }
    catchUp.inFlight = next.batchId;
    return ok([next]);
  }
}

/**
 * Binds a `CompanionChannel` and a `CompanionSyncEngine` into an encrypted end-to-end peer session, turning local
 * catch-up requests and incoming wire frames into sealed `companion-frame` wire responses and automatically
 * sequencing multi-segment `sync.hello` handshakes when known scopes exceed one encrypted frame.
 */
export class CompanionSyncSession {
  private pendingHellos: CompanionHelloMessage[] = [];

  constructor(
    readonly channel: CompanionChannel,
    readonly engine: CompanionSyncEngine,
  ) {
    if (channel.ownDeviceId !== engine.deviceId) {
      throw new Error("Channel ownDeviceId must match engine deviceId");
    }
  }

  /** Initiates cursor catch-up from the remote peer by sealing the first (or only) bounded `sync.hello` frame. */
  startSync(options?: { scopes?: CompanionScope[]; maxBatchBytes?: number; maxBatchItems?: number }): CompanionResult<CompanionEncryptedFrame> {
    const sequence = this.engine.createHelloSequence(this.channel.peerDeviceId, options);
    if (!sequence.ok) return sequence;
    const first = this.channel.seal(sequence.value[0]);
    if (!first.ok) return first;
    this.pendingHellos = sequence.value.slice(1);
    return first;
  }

  /** Pushes an explicit bounded delta batch to the remote peer over the encrypted channel. */
  pushUpdates(options?: { scopes?: CompanionScope[]; maxBatchBytes?: number; maxBatchItems?: number }): CompanionResult<CompanionEncryptedFrame | null> {
    const batch = this.engine.createPushBatch(this.channel.peerDeviceId, options);
    if (!batch.ok) return batch;
    if (!batch.value) return ok(null);
    return this.channel.seal(batch.value);
  }

  /** Opens an incoming encrypted wire frame, advances any segmented `sync.hello`, runs `engine.handleMessage`, and returns the decoded message plus sealed replies. */
  receiveFrameDetailed(
    rawFrame: unknown,
  ): CompanionResult<{ message: CompanionSyncMessage; replies: CompanionEncryptedFrame[] }> {
    const opened = this.channel.open(rawFrame);
    if (!opened.ok) return opened;
    if (
      opened.value.type === "sync.ack" &&
      opened.value.batchId === COMPANION_HELLO_MORE_BATCH_ID &&
      this.pendingHellos.length > 0
    ) {
      const nextHello = this.pendingHellos.shift()!;
      const frame = this.channel.seal(nextHello);
      if (!frame.ok) return frame;
      return ok({ message: opened.value, replies: [frame.value] });
    }
    const replies = this.engine.handleMessage(this.channel.peerDeviceId, opened.value);
    if (!replies.ok) return replies;
    const sealed: CompanionEncryptedFrame[] = [];
    for (const reply of replies.value) {
      const frame = this.channel.seal(reply);
      if (!frame.ok) return frame;
      sealed.push(frame.value);
    }
    return ok({ message: opened.value, replies: sealed });
  }

  /** Opens an incoming encrypted wire frame, advances any segmented `sync.hello`, runs `engine.handleMessage`, and seals replies. */
  receiveFrame(rawFrame: unknown): CompanionResult<CompanionEncryptedFrame[]> {
    const detailed = this.receiveFrameDetailed(rawFrame);
    return detailed.ok ? ok(detailed.value.replies) : detailed;
  }
}
